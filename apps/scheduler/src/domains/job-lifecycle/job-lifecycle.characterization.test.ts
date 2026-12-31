import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import {
  allowedSourcesForTarget,
  canTransition,
  planJobTransition,
} from "./transition-policy.js";

/**
 * Stable fixtures for the scheduler split.  These are deliberately expressed
 * as behavior (not source line snapshots) so a later registrar/context move
 * has to preserve the lifecycle contract rather than a particular layout.
 */
const transitionFixtures = [
  ["pending", "claimed"],
  ["claimed", "provisioning"],
  ["provisioning", "running"],
  ["running", "succeeded"],
  ["running", "failed"],
  ["running", "timeout"],
  ["running", "orphan"],
  ["running", "cancelled"],
  ["running", "waiting_human"],
  ["waiting_human", "pending"],
  ["failed", "pending"],
  ["timeout", "pending"],
  ["orphan", "pending"],
] as const;

test("characterization fixtures preserve claim, execution, recovery, and terminal edges", () => {
  for (const [from, to] of transitionFixtures) {
    assert.equal(canTransition(from, to), true, `${from} -> ${to} must remain legal`);
    assert.ok(allowedSourcesForTarget(to).includes(from), `${from} must be an allowed source for ${to}`);
  }

  const recoveryStatuses = ["failed", "timeout", "orphan", "waiting_human"] as const;
  for (const status of recoveryStatuses) {
    assert.deepEqual(allowedSourcesForTarget("pending").includes(status), true);
  }
});

test("Scheduler 的 Job 状态写入只属于已登记的领域", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const writers = new Set<string>();
  const assignments = /\bUPDATE\s+(?:public\.)?jobs(?:\s+(?:AS\s+)?\w+)?\s+SET\s+([\s\S]*?)(?=\bWHERE\b|\bFROM\b|\bRETURNING\b|\x60|;|$)/giu;
  for (const relative of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!relative.endsWith(".ts") || /(?:test|fixture)/iu.test(relative)) continue;
    const source = readFileSync(join(root, relative), "utf8");
    for (const [, set] of source.matchAll(assignments)) {
      if (/(?:^|,)\s*status\s*=|^\$\{(?:tx|sql|db)\(/iu.test(set!)) writers.add(relative.replaceAll("\\", "/"));
    }
  }
  // 语义终态与优先级取消、人工等待、过期且未领取的恢复请求、生命周期各有独立准入。
  assert.deepEqual([...writers].sort(), [
    "core.ts", "domains/event-ingestion/side-effects.ts", "domains/job-attempt/recovery.ts",
    "domains/job-lifecycle/application.ts",
  ], "新增直接写状态的模块需要登记归属，并提供对应的故障与竞态回归");
});

test("legacy recovery exceptions are modeled behind the lifecycle application seam", () => {
  const lifecycleSource = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
  const reaperSource = readFileSync(new URL("../../reaper.ts", import.meta.url), "utf8");
  const reconcileSource = readFileSync(new URL("../../reconcile.ts", import.meta.url), "utf8");
  const dispatcherSource = readFileSync(new URL("../../dispatcher.ts", import.meta.url), "utf8");
  const routesSource = readFileSync(new URL("../job-control/routes.ts", import.meta.url), "utf8");

  // 这些多来源 CAS 操作有意不放入纯状态矩阵：Reaper 处理三类执行超时来源，
  // 启动对账按 Attempt 效果账本区分可重排和必须 orphan 的 provision 来源。
  // 来源守卫与元数据补丁统一由 application 方法持有。
  assert.equal(canTransition("claimed", "timeout"), false);
  assert.equal(canTransition("provisioning", "timeout"), false);
  assert.match(lifecycleSource, /reapExecutionTimeout/);
  assert.match(lifecycleSource, /reapStalledExecution/);
  assert.match(lifecycleSource, /reapWaitingHumanTimeout/);
  assert.match(reaperSource, /reapStalledExecution/);
  assert.match(reaperSource, /reapWaitingHumanTimeout/);
  assert.match(reaperSource, /expireDanglingHumanNodes/);
  assert.match(reaperSource, /reapExpiredHumanNodes/);
  assert.doesNotMatch(reaperSource, /UPDATE\s+jobs\s+SET\s+status/);
  assert.match(lifecycleSource, /runtime_activity,inflight_tool/);
  assert.match(lifecycleSource, /deepsonar-chrome-fuzz/);
  assert.match(lifecycleSource, /deepsonar-chrome-fuzz/);
  assert.match(lifecycleSource, /HUB_JOB_STALL_SEC/);
  assert.match(lifecycleSource, /WHEN 'hub_reason'/);
  assert.match(lifecycleSource, /tool\.call\.started/);
  assert.match(
    lifecycleSource,
    /GREATEST\([\s\S]*\$\{platformStall\}::int[\s\S]*?\)::int\s*\*\s*interval '1 second'/,
    "stall seconds must be integer-cast before * interval; postgres.js params are text",
  );
  assert.match(lifecycleSource, /runtime_knobs,stall_sec/);
  assert.match(lifecycleSource, /status IN \('claimed','provisioning','running'\)/);
  assert.match(lifecycleSource, /started_at\s+IS\s+NOT\s+NULL/);
  assert.match(lifecycleSource, /COALESCE\(execution_deadline_at,started_at\+timeout_sec\*interval '1 second'\)\s+<\s+now\(\)/);
  assert.match(reaperSource, /createSqlJobLifecycleApplication\(\)/);
  assert.match(lifecycleSource, /reapLeaseOrphans/);
  assert.match(lifecycleSource, /COALESCE\(heartbeat_at, '-infinity'::timestamptz\) < lease_expires_at/);
  assert.match(
    lifecycleSource,
    /SELECT max\(e\.created_at\) FROM events e WHERE e\.job_id = jobs\.id/,
  );

  assert.equal(canTransition("claimed", "pending"), false);
  assert.equal(canTransition("provisioning", "pending"), false);
  assert.equal(canTransition("running", "pending"), false);
  assert.match(lifecycleSource, /retryTruncatedExecution/);
  assert.match(lifecycleSource, /retryContextWindowExceeded/);
  assert.match(lifecycleSource, /status = 'running' AND started_at IS NOT NULL/);
  assert.match(lifecycleSource, /reason: "pi_stream_truncated"/);
  assert.match(lifecycleSource, /reason: "context_window_exceeded"/);
  assert.match(lifecycleSource, /reconcileProvisioning/);
  // 允许带表别名：provision 收口只针对 claimed/provisioning（#1315）。
  assert.match(lifecycleSource, /WHERE\s+(?:j\.)?status\s+IN\s*\('claimed','provisioning'\)/);
  assert.match(lifecycleSource, /claimed_at\s*=\s*NULL/);
  assert.match(lifecycleSource, /lease_expires_at\s*=\s*NULL/);
  assert.match(reconcileSource, /createSqlJobLifecycleApplication\(\)/);
  assert.doesNotMatch(reconcileSource, /UPDATE\s+jobs\s+SET\s+status/);
  assert.match(
    dispatcherSource,
    /if \(!await lockActiveExecution\((\w+), jobId, attemptId\)\) return null;\s*if \(detVerifyEnteredProvisioning\) \{\s*const \[alreadyProvisioning\] = await \1`\s*SELECT id FROM jobs WHERE id = \$\{jobId\} AND status = 'provisioning' FOR UPDATE`;\s*return alreadyProvisioning \?\? null;\s*\}\s*return createSqlJobLifecycleApplication\(\1\)\.transitionJob\(jobId, "provisioning"\)/,
    "Dispatcher 必须在同一事务内核对当前 Attempt，再复用确定性验证已进入的 provisioning 状态或首次将 Job 转为 provisioning",
  );
  assert.doesNotMatch(dispatcherSource, /UPDATE\s+jobs\s+SET\s+status/);
  assert.match(dispatcherSource, /planAutomaticProvisionRetry/);
  assert.match(dispatcherSource, /countConsumedProvisionRetries/);
  assert.match(dispatcherSource, /planAutomaticPiStreamTruncationRetry/);
  assert.match(dispatcherSource, /countConsumedPiStreamTruncationRetries/);
  assert.match(dispatcherSource, /retryTruncatedExecution/);
  assert.match(dispatcherSource, /retryContextWindowExceeded/);
  assert.match(dispatcherSource, /planAutomaticContextWindowRetry/);
  assert.match(dispatcherSource, /countConsumedContextWindowRetries/);
  assert.match(dispatcherSource, /settleUnstartedProvisionEffect/);
  assert.match(dispatcherSource, /lateProvisionExternalUncertain/);
  assert.match(dispatcherSource, /markEffectUnknown/);
  assert.doesNotMatch(dispatcherSource, /attempt_no \?\? 0\) <= MAX_AUTOMATIC_PROVISION_RETRIES/);
  assert.doesNotMatch(dispatcherSource, /attempt_no \?\? 0\) <= MAX_AUTOMATIC_PI_STREAM_TRUNCATION_RETRIES/);
  assert.match(dispatcherSource, /lockCanvasForConvergence\(tx, canvasId\)/);
  assert.match(dispatcherSource, /lockCanvasForConvergence\(tx, locator\?\.canvas_id \?\? null\)/);
  assert.match(reaperSource, /lockCanvasForConvergence\(tx, meta\?\.canvas_id \?\? null\)/);
  assert.match(reconcileSource, /lockCanvasForConvergence\(tx, \(job\.canvas_id as string \| null\) \?\? null\)/);
  assert.match(routesSource, /createSqlJobLifecycleApplication\(\)/);
  assert.doesNotMatch(routesSource, /UPDATE\s+jobs\s+SET\s+status/);
  assert.match(routesSource, /lockCanvasForConvergence/);
});

test("characterization fixture keeps transition metadata separate from persisted status", () => {
  const plan = planJobTransition("running", {
    started_at: "fixture",
    lease_expires_at: "fixture",
  });
  assert.deepEqual(plan.allowedFrom, ["provisioning"]);
  assert.deepEqual(plan.patch, {
    started_at: "fixture",
    lease_expires_at: "fixture",
  });
  assert.throws(
    () => planJobTransition("succeeded", { status: "failed" }),
    /patch must not include status/,
  );
});

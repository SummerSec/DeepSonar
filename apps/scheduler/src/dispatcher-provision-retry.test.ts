import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DockerCommandTimeoutError,
  SHARED_ASSETS_COPY_RETRY_BACKOFF_MS,
  isRetryableCopyTimeoutError,
} from "@deepsonar/runtime-sandbox";
import { classifyDispatcherFailure, formatDispatcherFailureMessage, isRetryableProvisionFailure } from "./dispatcher.js";
import {
  appendHostDiskPressureToCopyTimeout,
  containsCopyTimeoutError,
  decorateCopyTimeoutWithHostDisk,
} from "./shared-assets-copy-diagnostic.js";
import { countConsumedProvisionRetries, planAutomaticProvisionRetry } from "./provision-retry-budget.js";
import { cleanupDispatcherSandbox } from "./dispatcher-human-wait.js";
import { classifyProvisionAdoption } from "./provision-adoption.js";

test("OpenSandbox container startup errors retain nested provider details", () => {
  const error = Object.assign(new Error("Egress sidecar container failed to start."), {
    code: "CONTAINER_START_FAILED",
    statusCode: 500,
    error: { message: "bind: An attempt was made to access a socket in a way forbidden by its access permissions" },
  });
  const message = formatDispatcherFailureMessage(error);
  assert.match(message, /CONTAINER_START_FAILED/);
  assert.match(message, /500/);
  assert.match(message, /bind:/);
  assert.equal(isRetryableProvisionFailure(error), true);
});

test("transient container startup errors are retry candidates, not proof that create never started", () => {
  assert.equal(isRetryableProvisionFailure(new Error("runtime image digest mismatch")), false);
  assert.equal(isRetryableProvisionFailure(new Error("Egress sidecar container failed to start.")), true);
  assert.equal(isRetryableProvisionFailure(new Error("provision 已取消")), false);
  assert.equal(
    isRetryableProvisionFailure(
      new Error("Sandbox health check timed out after 30s (1 attempts). Last health check error: An internal error occurred in the proxy: Server disconnected without sending a response. Connection context: domain=open"),
    ),
    true,
  );
  assert.equal(
    isRetryableProvisionFailure(
      Object.assign(new Error("Egress sidecar did not become ready within 30s for sandbox a15628b7-fb39-423b-966e-4423569a21ac: timed out"), {
        code: "DOCKER::SANDBOX_START_FAILED",
        statusCode: 500,
      }),
    ),
    true,
  );
});

test("empty Error without nested details still yields a non-empty failure message", () => {
  const error = new Error("");
  const message = formatDispatcherFailureMessage(error);
  assert.notEqual(message.trim(), "");
  assert.match(message, /exception/);
  assert.equal(isRetryableProvisionFailure(error), false);
  const classified = classifyDispatcherFailure(error);
  assert.equal(classified.reason, "exception");
  assert.equal(classified.message, "exception");
});

test("empty Error keeps nested provider code when message is blank", () => {
  const error = Object.assign(new Error(""), { code: "EPIPE" });
  const message = formatDispatcherFailureMessage(error);
  assert.match(message, /EPIPE/);
  assert.notEqual(message.trim(), "");
});

test("sidecar retry after a non-provision attempt still has budget", () => {
  const consumed = countConsumedProvisionRetries([
    { status: "failed", outcome_json: { reason: "exception" } },
  ]);
  assert.equal(consumed, 0);
  assert.equal(planAutomaticProvisionRetry(consumed).retry, true);
});

test("dispatcher provision retry budget is counted attempts, not attempt_no", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  assert.match(source, /planAutomaticProvisionRetry\(countConsumedProvisionRetries\(previous\)\)/);
  assert.match(source, /FROM job_attempts/);
  assert.doesNotMatch(source, /attempt_no\s*>\s*MAX_AUTOMATIC_PROVISION_RETRIES/);
  assert.doesNotMatch(source, /attempt_no \?\? 0\) <= MAX_AUTOMATIC_PROVISION_RETRIES/);
});

test("source contract: opaque started failure stays unknown; retry requires current owner and explicit no-create evidence", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const failure = source.slice(source.indexOf("// Once runner.provision was invoked"), source.indexOf("// Job → Attempt: settlement"));
  // #1309 评审 r2：结算保持 main 的两分支（未发起创建写 never_started，其余一律 unknown），
  // 宿主 verifyAbsent 只写带时间点的观测日志，不进入结算值。
  assert.match(failure, /if \(provisionAttempted \|\| lateProvisionExternalUncertain\) \{/);
  assert.match(failure, /await markEffectUnknown\(tx, attemptId!, provisionEffectId!, error\);/);
  assert.match(failure, /\} else \{\s*await settleUnstartedProvisionEffect\(tx, attemptId!, provisionEffectId!, error\);/);
  // 观测日志在 onHostVerifiedAbsent 回调里（不在结算切片内），因此按整份源码断言。
  assert.match(source, /provision_host_verified_absent job=\$\{jobId\} observed_at=/);
  assert.doesNotMatch(failure, /settleHostVerifiedAbsentProvisionEffect/);
  assert.match(failure, /await lockCurrentProvisioningAttempt/);
  assert.match(failure, /throw new AggregateError\(\[error, settlementError\]/);
  assert.doesNotMatch(failure, /\.catch\(\(\) => \{\}\)/);
  const retry = source.slice(source.indexOf("export async function retryProvisioningJob"), source.indexOf("async function retryTruncatedExecutionJob"));
  assert.match(retry, /owner\.latest_attempt_id !== attempt\.id/);
  assert.match(retry, /typeof current\.id !== "string" \|\| current\.id !== attempt\.id/);
  assert.match(retry, /COALESCE\(settlement_json @> '\{"result":"never_started","external_effect":false\}'::jsonb, false\)/);
  // #1309 评审：host 实查「此刻没有沙箱」不得成为自动重跑授权，仍只认 never_started。
  assert.doesNotMatch(retry, /host_verified_absent/);
  assert.match(source, /if \(!nativeStatus && !provisionAttempted && !handle && attemptId && activeAttempt &&\s*\(isRetryableProvisionFailure\(e\) \|\| e instanceof OpenSandboxCreateAdmissionExpiredError \|\| isWorkerPlaneNoCapacityError\(e\)\)\)/);
  assert.match(source, /provisionInput\.onExternalCreateStart = \(\) => \{\s*provisionAttempted = true;\s*\};/);
  assert.match(source, /if \(!runner\.supportsExternalCreateFence\) provisionAttempted = true;/);
  assert.match(source, /if \(retried && reason !== "provision_admission_deferred"\) await sql`SELECT pg_notify\('deepsonar_jobs', 'provision_retry'\)`;/);
  assert.match(source, /if \(provider === "opensandbox" && !isWorkerPlaneNoCapacityError\(error\)\)/);
  const outboundFence = source.indexOf('if (provider === "opensandbox") assertOpenSandboxCreateAdmission(createProbe)');
  assert.ok(outboundFence > source.indexOf("await sharedAssetsPreparation?.assertCurrent()"));
  assert.ok(outboundFence < source.indexOf("provisionAttempted = true"));
  assert.ok(outboundFence < source.indexOf("provisionInput.onExternalCreateStart = () => {"));
  // Behavioral proof is in shared-asset-lifecycle.integration.test.ts, not these source assertions.
});

test("dispatcher closes accepted human runs only through confirmed exact-sandbox cleanup", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const cleanup = source.slice(source.indexOf("} finally {\n    stopLease?.();"), source.indexOf("export { withProvisionTimeout }"));
  assert.match(cleanup, /cleanupDispatcherSandbox\(sql, runner, \{ jobId, attemptId, sandboxId: h\.sandboxId \}\)/);
  assert.ok(cleanup.indexOf("cleanupDispatcherSandbox") < cleanup.indexOf("cleanupSharedAssetsForJob"));
});

test("ordinary terminal finally cleanup destroys once without using the human-wait gate", async () => {
  for (const status of ["succeeded", "failed", "timeout", "cancelled", "pending"]) {
    let destroys = 0;
    const db = Object.assign(async () => [{ status }], { begin: async () => { throw new Error("ordinary cleanup must not enter the human gate"); } });
    await cleanupDispatcherSandbox(db as never, { destroy: async handle => {
      assert.equal(handle.sandboxId, "fixture-sandbox"); destroys++;
    } }, { jobId: "fixture-job", attemptId: "fixture-attempt", sandboxId: "fixture-sandbox" });
    assert.equal(destroys, 1, status);
  }
});

test("refused human-wait cleanup never falls back to ordinary destruction", async () => {
  let transactions = 0, destroys = 0;
  const db = Object.assign(async () => [{ status: "waiting_human" }], { begin: async () => { transactions++; return false; } });
  const runner = { destroy: async () => { destroys++; } };
  await cleanupDispatcherSandbox(db as never, runner,
    { jobId: "fixture-job", attemptId: "fixture-attempt", sandboxId: "fixture-sandbox" });
  assert.equal(transactions, 1); assert.equal(destroys, 0);
  await cleanupDispatcherSandbox(db as never, runner, { jobId: "fixture-job", sandboxId: "fixture-sandbox" });
  assert.equal(transactions, 1); assert.equal(destroys, 0, "missing Attempt does not authorize unfenced wait cleanup");
  await cleanupDispatcherSandbox(db as never, runner,
    { jobId: "fixture-job", attemptId: null, sandboxId: "fixture-sandbox" });
  assert.equal(transactions, 1); assert.equal(destroys, 0, "null Attempt does not authorize unfenced wait cleanup");
});

test("provision diagnostic uses the durable audit sink without serializing Job env or raw failures", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const sink = source.slice(source.indexOf("onFailure: async"), source.indexOf("} as Parameters<typeof runner.provision>"));
  assert.match(sink, /await recordProvisionFailureEvidence\(sql/);
  assert.match(sink, /attemptId: attemptId!/);
  const evidence = readFileSync(new URL("./provision-failure-evidence.ts", import.meta.url), "utf8");
  assert.match(evidence, /recordDurableSystemAudit/);
  assert.match(evidence, /action: "job.provision_failed"/);
  assert.match(evidence, /assertBoundedJson\(next/);
  assert.doesNotMatch(sink, /provisionInput\.env|platformCapability|error\.message|stack/);
  // Runtime callback/cleanup behavior is exercised by opensandbox.test.ts; this checks only Scheduler wiring.
});

test("Upload failed 500 / UNEXPECTED_RESPONSE is a transient retry candidate, not a create receipt", () => {
  assert.equal(
    isRetryableProvisionFailure(
      Object.assign(new Error("Upload failed (status=500)"), {
        statusCode: 500,
        code: "UNEXPECTED_RESPONSE",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableProvisionFailure(
      new Error("An internal error occurred in the proxy: Unexpected websocket proxy failure for sandbox=abc port=44772"),
    ),
    true,
  );
  assert.equal(isRetryableProvisionFailure(new Error("Upload failed (status=400)")), false);
});

test("dispatcher failure messages scrub NUL before classification", () => {
  const message = formatDispatcherFailureMessage(new Error("Upload failed (status=500)\0UNEXPECTED_RESPONSE"));
  assert.equal(message.includes("\0"), false);
  assert.match(message, /Upload failed \(status=500\)/);
  assert.equal(isRetryableProvisionFailure(new Error("Upload failed (status=500)\0")), true);
});

test("directory create 500 is circuit evidence without enlarging automatic replay candidacy", () => {
  assert.equal(isRetryableProvisionFailure(new Error(
    "Failed to create directory /opt/opensandbox in sandbox: 500 Server Error")), false);
});

test("#1309 边界回归：本地 not_applied、错误文本与当日 host 实查都不得触发自动重跑", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  // 1) reconcile 的 outcome=not_applied 只证明本地没记沙箱，不得替代宿主端确认进入授权。
  assert.doesNotMatch(source, /settlement_json @> '\{"outcome":"not_applied"\}'::jsonb/);
  // 2) 不得用错误文本/错误码把「已发出创建请求的失败」改记为 never_started。
  assert.doesNotMatch(source, /isDefiniteSandboxStartFailure/);
  assert.doesNotMatch(source, /provisionAttempted && !isDefiniteSandboxStartFailure\(error\)/);
  // 3) 闸 1 仍要求「未发起创建」，host_verified_absent 不得进入重试分支。
  assert.match(source, /if \(!nativeStatus && !provisionAttempted && !handle && attemptId && activeAttempt &&\s*\(isRetryableProvisionFailure\(e\) \|\| e instanceof OpenSandboxCreateAdmissionExpiredError \|\| isWorkerPlaneNoCapacityError\(e\)\)\)/);
  // 4) 重试准入仅限 never_started；host 实查只作观测，不作结算值也不作授权。
  assert.match(source, /settlement_json @> '\{"result":"never_started","external_effect":false\}'::jsonb/);
  const retrySection = source.slice(source.indexOf("export async function retryProvisioningJob"), source.indexOf("async function retryTruncatedExecutionJob"));
  assert.doesNotMatch(retrySection, /host_verified_absent/);
  assert.match(source, /provision_retry_denied reason=state_not_admissible/);
  // #1309：sidecar 启动失败要有可检索日志，且不得把原始错误文本写进日志行。
  assert.match(source, /provision_failed job=\$\{jobId\} sidecar_start=/);
  assert.doesNotMatch(source, /provision_failed[^`]*\$\{error/);
});

test("#1309 adopt only exact Job/Attempt ownership, and never guess on duplicates", () => {
  const job = "job-1", attempt = "attempt-1";
  assert.deepEqual(classifyProvisionAdoption([], job, attempt), { outcome: "absent", resourceId: null, matched: 0 });
  assert.deepEqual(
    classifyProvisionAdoption([{ resourceId: "sbx-1", jobId: job, attemptId: attempt }], job, attempt),
    { outcome: "adopted", resourceId: "sbx-1", matched: 1 },
  );
  const duplicates = classifyProvisionAdoption([
    { resourceId: "sbx-1", jobId: job, attemptId: attempt },
    { resourceId: "sbx-2", jobId: job, attemptId: attempt },
  ], job, attempt);
  assert.equal(duplicates.outcome, "duplicate", "查到多个只能上报重复");
  assert.equal(duplicates.resourceId, null, "重复时不得挑一个当成结论");
  assert.equal(duplicates.matched, 2);
  // 列出过滤条件不可单独当作归属证明：归属不符或缺失都必须当成没查到。
  for (const foreign of [
    { resourceId: "x", jobId: job, attemptId: "other" },
    { resourceId: "x", jobId: "other", attemptId: attempt },
    { resourceId: "x", jobId: "", attemptId: "" },
  ]) {
    assert.equal(classifyProvisionAdoption([foreign], job, attempt).outcome, "absent");
  }
});

test("#1618 预算回执必须在运行 IO 与自动 provision 重试建新 Attempt 之前持久落库，且不放宽多 Attempt 缺失历史门禁", () => {
  const dispatcher = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const retrySection = dispatcher.slice(
    dispatcher.indexOf("export async function retryProvisioningJob"),
    dispatcher.indexOf("async function retryTruncatedExecutionJob"),
  );
  assert.match(retrySection, /lockContinuationBudget\(tx, jobId\)/);
  assert.match(retrySection, /ensureGatewayRequestBudget\(tx, jobId, owner\.agent_snapshot_json\)/);
  assert.ok(
    retrySection.indexOf("ensureGatewayRequestBudget") < retrySection.indexOf("txLifecycle.retryProvisioning"),
    "retryProvisioningJob 必须在创建后继 Attempt 前落预算回执",
  );
  assert.match(dispatcher, /ensureDispatchGatewayRequestBudget\(sql, \{ jobId, attemptId, snapshot \}\)/);
  assert.ok(
    dispatcher.indexOf("ensureDispatchGatewayRequestBudget") < dispatcher.indexOf("runner.provision("),
    "dispatch 首个检查点必须在 provision 之前持久写预算回执",
  );
  const policy = readFileSync(new URL("./gateway-request-policy.ts", import.meta.url), "utf8");
  assert.match(policy, /if \(Number\(attempts\.count\) > 1\) throw new GatewayRequestBudgetError\("GATEWAY_REQUEST_BUDGET_HISTORY_MISSING"\)/);
});

test("dispatcher failure path destroys observed sandbox before failExecution and settles agent_run before Plan advancement", () => {
  const dispatcher = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const failPath = dispatcher.slice(
    dispatcher.indexOf("const preCleanup = !nativeStatus && handle && attemptId"),
    dispatcher.indexOf("} finally {\n    stopLease?.();"),
  );
  assert.match(failPath, /destroyObservedRuntimeBeforeFail\(sql, runner, \{ jobId, attemptId, sandboxId: handle\.sandboxId \}\)/);
  assert.match(failPath, /finishObservedRuntimeCleanupInTx\(tx, preCleanup\)/);
  assert.ok(
    failPath.indexOf("destroyObservedRuntimeBeforeFail") < failPath.indexOf("txLifecycle.failExecution"),
    "观测沙箱销毁必须在标终态前且在事务外执行",
  );
  assert.ok(
    failPath.indexOf("txLifecycle.failExecution") < failPath.indexOf("finishObservedRuntimeCleanupInTx"),
    "agent_run 结算必须在 failExecution 之后同事务执行",
  );
  assert.ok(
    failPath.indexOf("finishObservedRuntimeCleanupInTx") < failPath.indexOf("advancePlanTaskAfterTerminalJob"),
    "agent_run 结算必须在推进 Plan 之前完成，避免误判 unknown_external_effect",
  );
  // pre-launch 失败仅在 agentRunExternalStarted=false 且持活动执行锁时结清 agent_run 为 never_started
  assert.match(failPath, /if \(!nativeStatus && !agentRunExternalStarted && agentRunEffectId && attemptId\)/);
  assert.ok(
    failPath.indexOf("lockActiveExecution(tx, jobId, attemptId)") < failPath.indexOf("settleUnstartedAgentRunEffect(tx, attemptId, agentRunEffectId, msg)"),
    "结算未启动 agent_run 前必须校验并锁定活动执行所有权",
  );
  assert.ok(
    failPath.indexOf("settleUnstartedAgentRunEffect(tx, attemptId, agentRunEffectId, msg)") < failPath.indexOf("txLifecycle.failExecution"),
    "未启动 agent_run 必须在 failExecution 统一标 unknown 之前结清",
  );
  // executeReal 必须在接触外部沙箱宿主（runner.ensureHost）之前拉起外部执行围栏
  const executor = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  assert.ok(
    executor.indexOf("options?.onExternalStart?.()") > 0
      && executor.indexOf("options?.onExternalStart?.()") < executor.indexOf("runner.ensureHost("),
    "onExternalStart 必须在 runner.ensureHost 之前触发，防止已接触沙箱的失败误标 never_started",
  );
});

test("logClaimStarved includes workerAvailableSlots in signature and output", async () => {
  const { logClaimStarved, resetClaimDiagnosticsForTests } = await import("./dispatch-claim-diagnostics.js");
  resetClaimDiagnosticsForTests();
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    logClaimStarved({ totalActive: 7, activeProvisioning: 0, maxGlobalJobs: 12, maxConcurrentProvisioning: 2, workerAvailableSlots: 0, now: 1_000 });
    logClaimStarved({ totalActive: 7, activeProvisioning: 0, maxGlobalJobs: 12, maxConcurrentProvisioning: 2, workerAvailableSlots: 0, now: 2_000 });
    logClaimStarved({ totalActive: 7, activeProvisioning: 0, maxGlobalJobs: 12, maxConcurrentProvisioning: 2, workerAvailableSlots: 1, now: 3_000 });
  } finally {
    console.error = orig;
    resetClaimDiagnosticsForTests();
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /workerSlots=0/);
  assert.match(lines[1]!, /workerSlots=1/);
});

test("noteWorkerCapacityWake coalesces waits and unbindScheduleWake cancels pending timer", async () => {
  const { bindScheduleWake, noteWorkerCapacityWake, unbindScheduleWake } = await import("./schedule-wake.js");
  let kicks = 0;
  bindScheduleWake(() => { kicks += 1; });
  try {
    noteWorkerCapacityWake();
    noteWorkerCapacityWake();
    unbindScheduleWake();
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    assert.equal(kicks, 0);
  } finally {
    unbindScheduleWake();
  }
});

test("#2121 isRetryableCopyTimeoutError matches only bare docker cp timeouts", () => {
  const cpTimeout = new DockerCommandTimeoutError(["cp", "/tmp/assets/.", "cid:/assets"], 300_000);
  const rmTimeout = new DockerCommandTimeoutError(["rm", "-f", "helper"], 60_000);
  const runTimeout = new DockerCommandTimeoutError(["run", "--rm"], 60_000);
  const aggregate = new AggregateError([cpTimeout, new Error("volume remove failed")], "cleanup failed");

  assert.ok(SHARED_ASSETS_COPY_RETRY_BACKOFF_MS >= 1_000 && SHARED_ASSETS_COPY_RETRY_BACKOFF_MS <= 2_000);
  assert.equal(isRetryableCopyTimeoutError(cpTimeout), true);
  assert.equal(isRetryableCopyTimeoutError(rmTimeout), false);
  assert.equal(isRetryableCopyTimeoutError(runTimeout), false);
  assert.equal(isRetryableCopyTimeoutError(aggregate), false);

  // dispatcher 层不再通过 retryProvisioningJob 重试共享资产拷贝超时（避免吃光全局重试预算与 Reaper 竞态）。
  assert.equal(isRetryableProvisionFailure(cpTimeout), false);

  // containsCopyTimeoutError 在 AggregateError 包裹 cp 超时时仍返回 true，供磁盘诊断关联使用。
  assert.equal(containsCopyTimeoutError(cpTimeout), true);
  assert.equal(containsCopyTimeoutError(aggregate), true);
  assert.equal(containsCopyTimeoutError(rmTimeout), false);
  assert.equal(containsCopyTimeoutError(runTimeout), false);
});

test("#2121 appendHostDiskPressureToCopyTimeout and decorateCopyTimeoutWithHostDisk correlate warning and error watermarks", async () => {
  const cpTimeout = new DockerCommandTimeoutError(["cp", "/tmp/assets/.", "cid:/assets"], 300_000);
  const warningDisk = {
    level: "warning" as const,
    path: "/var/lib/docker",
    usedPercent: 87.34,
    warningPercent: 85,
    errorPercent: 95,
    checkedAt: "2027-01-02T00:00:00.000Z",
    error: null,
  };
  const errorDisk = { ...warningDisk, level: "error" as const, usedPercent: 96.2 };

  const warningDecorated = appendHostDiskPressureToCopyTimeout("docker cp timed out", cpTimeout, warningDisk);
  assert.equal(warningDecorated, "docker cp timed out (host-disk warning: 87.3% >= 85%, path=/var/lib/docker)");
  assert.equal(appendHostDiskPressureToCopyTimeout(warningDecorated, cpTimeout, warningDisk), warningDecorated);

  // 磁盘水位从 warning 升级到 error 时同样附加诊断。
  const errorDecorated = appendHostDiskPressureToCopyTimeout("docker cp timed out", cpTimeout, errorDisk);
  assert.equal(errorDecorated, "docker cp timed out (host-disk error: 96.2% >= 95%, path=/var/lib/docker)");
  assert.equal(appendHostDiskPressureToCopyTimeout(errorDecorated, cpTimeout, errorDisk), errorDecorated);

  // 清理同时失败的 AggregateError 也保留磁盘诊断。
  const aggregate = new AggregateError([cpTimeout, new Error("cleanup failed")], "prep failed");
  assert.match(
    appendHostDiskPressureToCopyTimeout("prep failed", aggregate, warningDisk),
    /host-disk warning: 87\.3% >= 85%, path=\/var\/lib\/docker/,
  );

  // ok 或非 cp 超时不附加磁盘诊断。
  assert.equal(
    appendHostDiskPressureToCopyTimeout("docker cp timed out", cpTimeout, { ...warningDisk, level: "ok", usedPercent: 42 }),
    "docker cp timed out",
  );
  assert.equal(
    appendHostDiskPressureToCopyTimeout("other failure", new Error("other failure"), errorDisk),
    "other failure",
  );

  // decorateCopyTimeoutWithHostDisk 仅在 cp 超时且 managesHostDockerRuntime 为真时按需只读探测；
  // 探测失败或返回 unknown 时保留已有 warning/error 缓存。
  let probes = 0;
  const refreshed = await decorateCopyTimeoutWithHostDisk("docker cp timed out", cpTimeout, {
    isHostDockerRuntime: true,
    getCachedStatus: () => warningDisk,
    probe: async () => {
      probes += 1;
      return errorDisk;
    },
  });
  assert.equal(probes, 1);
  assert.match(refreshed, /host-disk error: 96\.2% >= 95%/);

  const fallbackOnNull = await decorateCopyTimeoutWithHostDisk("docker cp timed out", cpTimeout, {
    isHostDockerRuntime: true,
    getCachedStatus: () => warningDisk,
    probe: async () => {
      probes += 1;
      return null;
    },
  });
  assert.equal(probes, 2);
  assert.match(fallbackOnNull, /host-disk warning: 87\.3% >= 85%/);

  const fallbackOnUnknown = await decorateCopyTimeoutWithHostDisk("docker cp timed out", cpTimeout, {
    isHostDockerRuntime: true,
    getCachedStatus: () => warningDisk,
    probe: async () => ({ ...warningDisk, level: "unknown" as const, usedPercent: null }),
  });
  assert.match(fallbackOnUnknown, /host-disk warning: 87\.3% >= 85%/);

  // 非宿主 Docker 环境不执行探测，直接沿用缓存水位。
  const nonHost = await decorateCopyTimeoutWithHostDisk("docker cp timed out", cpTimeout, {
    isHostDockerRuntime: false,
    getCachedStatus: () => warningDisk,
    probe: async () => {
      probes += 1;
      return errorDisk;
    },
  });
  assert.equal(probes, 2);
  assert.match(nonHost, /host-disk warning: 87\.3% >= 85%/);

  // 非 cp 超时不执行探测。
  await decorateCopyTimeoutWithHostDisk("other failure", new Error("other failure"), {
    isHostDockerRuntime: true,
    getCachedStatus: () => errorDisk,
    probe: async () => {
      probes += 1;
      return errorDisk;
    },
  });
  assert.equal(probes, 2);

  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  assert.match(source, /msg = await decorateCopyTimeoutWithHostDisk\(msg, e\);/);
});

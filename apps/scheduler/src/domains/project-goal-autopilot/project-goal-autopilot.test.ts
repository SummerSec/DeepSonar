import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALL_PLATFORM_TOOLS,
  ControlToolInputSchemasJson,
  CreateProjectGoalMessageBodySchema,
  CreateProjectGoalRoundBodySchema,
  DEFAULT_MAX_CONCURRENT_TASKS,
  EnterIdleSleepPayload,
  GOAL_DISPATCHER_PLATFORM_TOOLS,
  MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE,
  PatchProjectGoalStateBodySchema,
  PlatformToolName,
  ProposeNextTasksPayload,
  PutProjectGoalBodySchema,
  SupersedeBlockedTaskPayload,
  allowedPlatformTools,
} from "@deepsonar/shared-types";
import {
  buildBoundedProjectSummary,
  evaluateWaitingHumanSelfHealEligibility,
  formatGoalAutopilotFindingsSection,
  RECENT_CONFIRMED_FINDINGS_LIMIT,
} from "./evaluator.js";
import {
  buildGoalDispatcherPromptParts,
  GOAL_DISPATCHER_RESULT_CONTRACT,
} from "./runtime-bridge.js";
import {
  buildComposablePrimitiveGroups,
  checkSurfaceConnectedClusters,
  computeComposeSeedFingerprint,
  isEligibleComposablePrimitive,
  type ComposablePrimitiveCandidateRow,
} from "./findings-summary.js";
import { onGoalDispatcherJobTerminal } from "./terminal.js";
import {
  createProjectGoalMessage,
  GoalAutopilotConflictError,
  readProjectGoalAutopilotView,
  serializeGoalMessage,
  updateProjectGoalState,
} from "./store.js";
import { renderMetrics } from "../../metrics.js";
import {
  evaluateConsecutiveSameErrorCircuit,
  GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE,
  GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD,
  isAutoRecoverableGoalDispatcherError,
  normalizeGoalDispatcherErrorCode,
} from "./circuit-breaker.js";
import {
  MAX_CONSECUTIVE_NO_PROGRESS,
  clampMaxConcurrentTasks,
  classifyCanvasAutopilotSlot,
  computeAllowedDispatchCount,
  computeProjectSlotBreakdown,
  computeProjectStateFingerprint,
  deriveProjectGoalUiMode,
  detectDuplicateProposedTasks,
  evaluateAutopilotGate,
  isSleepProposalStale,
  type CanvasSlotInput,
} from "./slot-model.js";
import { DEFAULT_SWEEP_PAGE_SIZE, selectSweepBatch } from "./worker.js";
import {
  serializeDecision,
  serializeInFlightDecisionJob,
  serializeRecentDecisionJob,
} from "./store.js";
import { freezeAgentSnapshotNetworkPolicy } from "../role-runtime-snapshot/sandbox-limits.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeCanvas(id: string, overrides: Partial<CanvasSlotInput> = {}): CanvasSlotInput {
  return {
    id,
    title: `任务 ${id}`,
    canvas_status: "active",
    root_status: "active",
    report_status: null,
    paused: false,
    scheduled_start_at: null,
    job_count: 1,
    real_execution_jobs: 0,
    waiting_human_jobs: 0,
    recovery_waiting_jobs: 0,
    active_report_jobs: 0,
    last_job_status: null,
    updated_at: "2026-12-22T12:00:00.000Z",
    ...overrides,
  };
}

test("ADR-0034 10 态槽位映射：waiting_human 与 #1759 恢复等待均不占槽，paused/scheduled/archived 绝不自动重启", () => {
  const nowMs = Date.parse("2026-12-22T12:00:00.000Z");

  // 1. running & reporting 占槽且不唤醒
  const running = classifyCanvasAutopilotSlot(makeCanvas("c-run", { real_execution_jobs: 1 }), nowMs);
  assert.deepEqual(running, { lifecycle: "running", occupies_slot: true, triggers_wake: false, never_auto_restart: false });

  const reporting = classifyCanvasAutopilotSlot(makeCanvas("c-rep", { root_status: "reporting", active_report_jobs: 1 }), nowMs);
  assert.deepEqual(reporting, { lifecycle: "reporting", occupies_slot: true, triggers_wake: false, never_auto_restart: false });

  // 2. waiting_human（存在 open human_requests）：不占槽、可唤醒目标驱动
  const waitingHuman = classifyCanvasAutopilotSlot(makeCanvas("c-wh", { waiting_human_jobs: 1 }), nowMs);
  assert.deepEqual(waitingHuman, { lifecycle: "waiting_human", occupies_slot: false, triggers_wake: true, never_auto_restart: false });

  // 3. #1759 平台恢复等待（waiting_human 且 0 条 open human_requests）：不占槽、不伪造人工回复入口
  const recoveryWait = classifyCanvasAutopilotSlot(makeCanvas("c-rec", { recovery_waiting_jobs: 1 }), nowMs);
  assert.deepEqual(recoveryWait, { lifecycle: "recovery_waiting", occupies_slot: false, triggers_wake: true, never_auto_restart: false });

  // 4. completed / analysis_complete / failed / idle：不占槽、可唤醒目标驱动
  assert.equal(classifyCanvasAutopilotSlot(makeCanvas("c-done", { root_status: "succeeded" }), nowMs).lifecycle, "completed");
  assert.equal(classifyCanvasAutopilotSlot(makeCanvas("c-ac", { root_status: "analysis_complete" }), nowMs).lifecycle, "analysis_complete");
  assert.equal(classifyCanvasAutopilotSlot(makeCanvas("c-fail", { last_job_status: "failed" }), nowMs).lifecycle, "failed");
  assert.equal(classifyCanvasAutopilotSlot(makeCanvas("c-rf", { root_status: "report_failed" }), nowMs).lifecycle, "failed");
  assert.equal(classifyCanvasAutopilotSlot(makeCanvas("c-idle", { root_status: "active", last_job_status: "succeeded" }), nowMs).lifecycle, "idle");

  // 5. paused / pausing / scheduled / archived：用户受控态，绝不自动重启
  const paused = classifyCanvasAutopilotSlot(makeCanvas("c-pause", { paused: true }), nowMs);
  assert.deepEqual(paused, { lifecycle: "paused", occupies_slot: false, triggers_wake: false, never_auto_restart: true });

  const pausing = classifyCanvasAutopilotSlot(makeCanvas("c-pausing", { paused: true, real_execution_jobs: 1 }), nowMs);
  assert.deepEqual(pausing, { lifecycle: "pausing", occupies_slot: true, triggers_wake: false, never_auto_restart: true });

  const scheduled = classifyCanvasAutopilotSlot(makeCanvas("c-sched", { job_count: 0, scheduled_start_at: "2026-12-23T00:00:00.000Z" }), nowMs);
  assert.deepEqual(scheduled, { lifecycle: "scheduled", occupies_slot: false, triggers_wake: false, never_auto_restart: true });

  const archived = classifyCanvasAutopilotSlot(makeCanvas("c-arch", { canvas_status: "archived" }), nowMs);
  assert.deepEqual(archived, { lifecycle: "archived", occupies_slot: false, triggers_wake: false, never_auto_restart: true });

  // 槽位聚合验证：project_limit=3，1 running + 1 waiting_human + 1 recovery_waiting + 1 paused + 1 completed -> occupied=1, free=2, waiting_human_count=1（不含 recovery_waiting）
  const { slots } = computeProjectSlotBreakdown(3, [
    makeCanvas("c1", { real_execution_jobs: 1 }),
    makeCanvas("c2", { waiting_human_jobs: 1 }),
    makeCanvas("c3", { recovery_waiting_jobs: 1 }),
    makeCanvas("c4", { paused: true }),
    makeCanvas("c5", { root_status: "succeeded" }),
  ], nowMs);
  assert.equal(slots.project_limit, 3);
  assert.equal(slots.occupied_slots, 1);
  assert.equal(slots.free_slots, 2);
  assert.equal(slots.running_count, 1);
  assert.equal(slots.waiting_human_count, 1, "单任务恢复等待不计入需人工处理计数");
  assert.equal(slots.paused_count, 1);
  assert.equal(slots.completed_count, 1);
});

test("ADR-0034 并发任务上限默认 1、范围 1..5，按同时在途差额补派且与 maxConcurrentJobs 解耦 (#1970)", () => {
  assert.equal(DEFAULT_MAX_CONCURRENT_TASKS, 1);
  assert.equal(clampMaxConcurrentTasks(undefined), 1);
  assert.equal(clampMaxConcurrentTasks(0), 1);
  assert.equal(clampMaxConcurrentTasks(3), 3);
  assert.equal(clampMaxConcurrentTasks(99), 5);

  assert.equal(computeAllowedDispatchCount({ occupiedSlots: 0, maxConcurrentTasks: undefined }), 1);
  assert.equal(computeAllowedDispatchCount({ occupiedSlots: 0, maxConcurrentTasks: 2 }), 2);
  assert.equal(computeAllowedDispatchCount({ occupiedSlots: 1, maxConcurrentTasks: 2 }), 1);
  assert.equal(computeAllowedDispatchCount({ occupiedSlots: 2, maxConcurrentTasks: 2 }), 0);
  assert.equal(computeAllowedDispatchCount({ occupiedSlots: 3, maxConcurrentTasks: 2 }), 0);
  assert.equal(computeAllowedDispatchCount({ occupiedSlots: 0, maxConcurrentTasks: 5 }), 5);

  // 静态防线：store.ts 不得再引入 rulesForProject 将 Agent 并发上限误用为画布并发上限
  const storeSrc = readFileSync(path.join(HERE, "store.ts"), "utf8");
  assert.equal(storeSrc.includes("rulesForProject"), false, "store.ts 不得再复用 maxConcurrentJobs 作为画布槽位上限");
  assert.equal(storeSrc.includes("rules.maxConcurrentJobs"), false, "store.ts 不得读取 rules.maxConcurrentJobs");
});

test("ADR-0034 状态指纹确定性、平台阻塞零 LLM 熔断、休眠去重与连续无进展停机", () => {
  const fp1 = computeProjectStateFingerprint({
    goalRoundId: "r-1",
    goalRevision: 1,
    maxConcurrentTasks: 1,
    canvases: [
      { id: "b", lifecycle: "completed", root_status: "succeeded", updated_at: "2026-12-22T12:00:00Z" },
      { id: "a", lifecycle: "running", root_status: "active", updated_at: "2026-12-22T12:01:00Z" },
    ],
    waitingHumanJobIds: ["j2", "j1"],
    latestHumanReplyAt: null,
    latestAssetVersionAt: null,
    platformBlockerCode: null,
  });
  const fp2 = computeProjectStateFingerprint({
    goalRoundId: "r-1",
    goalRevision: 1,
    maxConcurrentTasks: 1,
    canvases: [
      { id: "a", lifecycle: "running", root_status: "active", updated_at: "2026-12-22T12:01:00Z" },
      { id: "b", lifecycle: "completed", root_status: "succeeded", updated_at: "2026-12-22T12:00:00Z" },
    ],
    waitingHumanJobIds: ["j1", "j2"],
    latestHumanReplyAt: null,
    latestAssetVersionAt: null,
    platformBlockerCode: null,
  });
  assert.equal(fp1, fp2, "指纹对画布和等待 ID 顺序不敏感");

  const fpRev2 = computeProjectStateFingerprint({
    goalRoundId: "r-1",
    goalRevision: 2,
    maxConcurrentTasks: 1,
    canvases: [
      { id: "a", lifecycle: "running", root_status: "active", updated_at: "2026-12-22T12:01:00Z" },
      { id: "b", lifecycle: "completed", root_status: "succeeded", updated_at: "2026-12-22T12:00:00Z" },
    ],
    waitingHumanJobIds: ["j1", "j2"],
    latestHumanReplyAt: null,
    latestAssetVersionAt: null,
    platformBlockerCode: null,
  });
  assert.notEqual(fp1, fpRev2, "修订递增必须刷新指纹");

  const baseRound = {
    status: "active" as const,
    autopilot_enabled: true,
    max_concurrent_tasks: 2,
    sleep_state_fingerprint: null as string | null,
    consecutive_no_progress: 0,
  };

  // 平台阻塞直接熔断（零 LLM）
  const platformGate = evaluateAutopilotGate({
    projectActive: true,
    round: baseRound,
    platformBlocker: { active: true, cause_code: "platform_claims_paused", detail: "维护暂停" },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: fp1,
    triggerSignal: "task_completed",
    lastDecisionAtMs: null,
  });
  assert.equal(platformGate.action, "suspend_platform");

  // 连续 3 轮无进展停机（零 LLM）
  const noProgressGate = evaluateAutopilotGate({
    projectActive: true,
    round: { ...baseRound, consecutive_no_progress: MAX_CONSECUTIVE_NO_PROGRESS },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: fp1,
    triggerSignal: "project_idle",
    lastDecisionAtMs: null,
  });
  assert.equal(noProgressGate.action, "halt_no_progress");

  // 在途串行锁
  const inFlightGate = evaluateAutopilotGate({
    projectActive: true,
    round: baseRound,
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: "job-1",
    occupiedSlots: 0,
    stateFingerprint: fp1,
    triggerSignal: "task_completed",
    lastDecisionAtMs: null,
  });
  assert.deepEqual(inFlightGate, { action: "skip", reason: "in_flight_decision" });

  // 在途画布达到并发任务上限 2 时，巡检与强制信号（manual_recheck / goal_updated）均直接跳过 (#1970)
  for (const sig of ["project_idle", "manual_recheck", "goal_updated"] as const) {
    const fullGate = evaluateAutopilotGate({
      projectActive: true,
      round: baseRound,
      platformBlocker: { active: false, cause_code: null, detail: null },
      inFlightDecisionJobId: null,
      occupiedSlots: 2,
      stateFingerprint: fp1,
      triggerSignal: sig,
      lastDecisionAtMs: null,
    });
    assert.deepEqual(fullGate, { action: "skip", reason: "no_free_slots" });
  }

  // 休眠指纹一致直接零 LLM 跳过；但 manual_recheck / goal_updated 可绕过
  const sleepSkip = evaluateAutopilotGate({
    projectActive: true,
    round: { ...baseRound, sleep_state_fingerprint: fp1 },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: fp1,
    triggerSignal: "project_idle",
    lastDecisionAtMs: null,
  });
  assert.deepEqual(sleepSkip, { action: "skip", reason: "sleep_fingerprint_unchanged" });

  const manualWake = evaluateAutopilotGate({
    projectActive: true,
    round: { ...baseRound, sleep_state_fingerprint: fp1 },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 1,
    stateFingerprint: fp1,
    triggerSignal: "manual_recheck",
    lastDecisionAtMs: Date.now(),
  });
  assert.deepEqual(manualWake, { action: "spawn_dispatcher", allowed_dispatch_count: 1 });
});

test("ADR-0034 重复标题检测与六态 UI 模式推导（含单任务恢复等待不误判人工等待）", () => {
  assert.equal(
    detectDuplicateProposedTasks(["审计支付回调验签"], ["登录认证审计"]),
    null,
  );
  assert.equal(
    detectDuplicateProposedTasks(["审计支付回调验签", "审计支付回调验签"], [])?.conflict,
    "within_batch",
  );
  assert.equal(
    detectDuplicateProposedTasks(["审计：支付回调验签"], ["审计 支付回调验签"])?.conflict,
    "existing_active_task",
  );

  assert.equal(deriveProjectGoalUiMode({ currentRound: null, platformBlockerActive: false, waitingHumanCount: 0, runningCount: 0 }), "unset");
  assert.equal(deriveProjectGoalUiMode({ currentRound: { status: "achieved", autopilot_enabled: false, sleep_reason_code: "goal_achieved" }, platformBlockerActive: false, waitingHumanCount: 0, runningCount: 0 }), "achieved");
  assert.equal(deriveProjectGoalUiMode({ currentRound: { status: "active", autopilot_enabled: true, sleep_reason_code: null }, platformBlockerActive: true, waitingHumanCount: 0, runningCount: 0 }), "platform_blocked");
  assert.equal(deriveProjectGoalUiMode({ currentRound: { status: "paused", autopilot_enabled: false, sleep_reason_code: "user_paused" }, platformBlockerActive: false, waitingHumanCount: 0, runningCount: 1 }), "paused");
  assert.equal(deriveProjectGoalUiMode({ currentRound: { status: "active", autopilot_enabled: true, sleep_reason_code: null }, platformBlockerActive: false, waitingHumanCount: 1, runningCount: 0 }), "waiting_human");
  // 单任务仅处于恢复等待（waitingHumanCount=0）时保持 active，不误切 waiting_human
  assert.equal(deriveProjectGoalUiMode({ currentRound: { status: "active", autopilot_enabled: true, sleep_reason_code: null }, platformBlockerActive: false, waitingHumanCount: 0, runningCount: 0 }), "active");
});

test("ADR-0034 角色工具隔离与严格契约：仅 goal_dispatcher 拥有两个调度操作，且事务内复核目标修订", () => {
  assert.ok(ALL_PLATFORM_TOOLS.includes("propose_next_tasks"));
  assert.ok(ALL_PLATFORM_TOOLS.includes("enter_idle_sleep"));

  const dispatcherTools = allowedPlatformTools("goal_dispatcher", "system");
  assert.deepEqual(dispatcherTools, [...GOAL_DISPATCHER_PLATFORM_TOOLS]);
  assert.ok(dispatcherTools.includes("propose_next_tasks"));
  assert.ok(dispatcherTools.includes("supersede_blocked_task"));
  assert.ok(dispatcherTools.includes("enter_idle_sleep"));
  assert.ok(dispatcherTools.includes("mark_job_done"));
  assert.equal(dispatcherTools.includes("submit_hub_decision"), false);

  for (const [role, kind] of [
    ["hub_reason", "hub"],
    ["explore", "role"],
    ["audit", "role"],
    ["verify", "system"],
    ["report", "system"],
  ] as const) {
    const tools = allowedPlatformTools(role, kind);
    assert.equal(tools.includes("propose_next_tasks"), false, `${role} 不得拥有 propose_next_tasks`);
    assert.equal(tools.includes("supersede_blocked_task"), false, `${role} 不得拥有 supersede_blocked_task`);
    assert.equal(tools.includes("enter_idle_sleep"), false, `${role} 不得拥有 enter_idle_sleep`);
  }

  // Zod 校验：max_concurrent_tasks 仅允许 1..5，拒绝旧字段与未知字段
  assert.equal(PutProjectGoalBodySchema.parse({ goal_text: "完成认证模块审计" }).max_concurrent_tasks, undefined);
  assert.equal(PutProjectGoalBodySchema.parse({ goal_text: "完成认证模块审计", max_concurrent_tasks: 3 }).max_concurrent_tasks, 3);
  assert.throws(() => PutProjectGoalBodySchema.parse({ goal_text: "完成认证模块审计", max_concurrent_tasks: 0 }));
  assert.throws(() => PutProjectGoalBodySchema.parse({ goal_text: "完成认证模块审计", max_concurrent_tasks: 6 }));
  assert.throws(() => PutProjectGoalBodySchema.parse({ goal_text: "完成认证模块审计", max_dispatch_per_wake: 2 }));
  assert.throws(() => CreateProjectGoalRoundBodySchema.parse({ goal_text: "", max_concurrent_tasks: 1 }));
  assert.throws(() => CreateProjectGoalRoundBodySchema.parse({ goal_text: "新一轮", max_dispatch_per_wake: 1 }));
  assert.throws(() => PatchProjectGoalStateBodySchema.parse({ action: "delete" }));
  assert.throws(() => ProposeNextTasksPayload.parse({ tasks: [], summary: "empty" }));
  assert.throws(() => EnterIdleSleepPayload.parse({ reason_code: "platform_blocked", reason_detail: "forbidden" }));

  // 静态防线：runtime-bridge 必须在行锁事务内同时校验 status/autopilot_enabled 与 goalRevision
  const bridgeSrc = readFileSync(path.join(HERE, "runtime-bridge.ts"), "utf8");
  const revisionChecks = bridgeSrc.match(/Number\(lockedRound\.revision\) !== ctx\.goalRevision/gu) ?? [];
  assert.equal(revisionChecks.length, 3, "propose_next_tasks、supersede_blocked_task 与 enter_idle_sleep 均须在行锁内复核修订号");

  // 静态防线：evaluator 不得在加锁前预构建摘要再与锁内指纹混用
  const evaluatorSrc = readFileSync(path.join(HERE, "evaluator.ts"), "utf8");
  const evalFn = evaluatorSrc.slice(evaluatorSrc.indexOf("export async function evaluateProjectGoalAutopilot"));
  const lockPos = evalFn.indexOf("pg_advisory_xact_lock");
  const summaryPos = evalFn.indexOf("buildBoundedProjectSummary(");
  assert.ok(lockPos > 0 && summaryPos > lockPos, "project_summary 必须在 pg_advisory_xact_lock 之后按锁内快照生成");
  assert.equal(evalFn.includes("buildBoundedProjectSummary(db, preSnapshot)"), false);
});

test("ADR-0034 过期休眠指纹防误写与 101+ 活跃项目定时补扫分页轮转", () => {
  const fpA = computeProjectStateFingerprint({
    goalRoundId: "r-1",
    goalRevision: 1,
    maxConcurrentTasks: 1,
    canvases: [],
    waitingHumanJobIds: [],
    latestHumanReplyAt: null,
    latestAssetVersionAt: null,
    platformBlockerCode: null,
  });
  const fpB = computeProjectStateFingerprint({
    goalRoundId: "r-1",
    goalRevision: 1,
    maxConcurrentTasks: 1,
    canvases: [],
    waitingHumanJobIds: [],
    latestHumanReplyAt: null,
    latestAssetVersionAt: "2026-12-22T15:00:00.000Z",
    platformBlockerCode: null,
  });

  // 调度在状态 A 运行期间发布了新共享资产（状态变为 B），旧休眠提案必须被识别为过期
  assert.equal(isSleepProposalStale({ observedFingerprint: fpA, liveFingerprint: fpB }), true);
  assert.equal(isSleepProposalStale({ observedFingerprint: fpA, liveFingerprint: fpA }), false);
  assert.equal(isSleepProposalStale({ observedFingerprint: null, liveFingerprint: fpB }), false);
  assert.equal(isSleepProposalStale({ observedFingerprint: fpA, liveFingerprint: null }), false);

  // 未覆盖为 B 时，状态 B 的后续唤醒必须放行而非被误判为 sleep_fingerprint_unchanged
  const wakeOnB = evaluateAutopilotGate({
    projectActive: true,
    round: {
      status: "active",
      autopilot_enabled: true,
      max_concurrent_tasks: 1,
      sleep_state_fingerprint: null,
      consecutive_no_progress: 0,
    },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: fpB,
    triggerSignal: "project_idle",
    lastDecisionAtMs: null,
  });
  assert.deepEqual(wakeOnB, { action: "spawn_dispatcher", allowed_dispatch_count: 1 });

  // 101 个活跃项目按 (updated_at, id) 分页轮转，前 100 个持续休眠不更新 updated_at 时第 101 个仍会被扫到
  assert.equal(DEFAULT_SWEEP_PAGE_SIZE, 100);
  const allRows = Array.from({ length: 101 }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    project_id: `proj-${idx + 1}`,
    updated_at: `2026-12-22 10:00:${String(Math.floor(idx / 60)).padStart(2, "0")}.${String((idx % 60) * 1000 + 456).padStart(6, "0")}+00`,
  }));

  const page1 = selectSweepBatch(allRows.slice(0, DEFAULT_SWEEP_PAGE_SIZE + 1), DEFAULT_SWEEP_PAGE_SIZE);
  assert.equal(page1.items.length, 100);
  assert.equal(page1.items[0]?.project_id, "proj-1");
  assert.equal(page1.items[99]?.project_id, "proj-100");
  assert.deepEqual(page1.nextCursor, {
    updatedAt: allRows[99]!.updated_at,
    id: allRows[99]!.id,
  });

  // 保留 PostgreSQL 微秒精度字符串，不因 JS Date 截断而重复命中第 100 项
  assert.match(page1.nextCursor!.updatedAt, /\.039456\+00$/);

  const page2 = selectSweepBatch(allRows.slice(DEFAULT_SWEEP_PAGE_SIZE), DEFAULT_SWEEP_PAGE_SIZE);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0]?.project_id, "proj-101");
  assert.equal(page2.nextCursor, null);

  // 静态防线：游标回传必须先绑定为 ::text::timestamptz，避免 postgres.js OID 1184 截断微秒
  const workerSrc = readFileSync(path.join(HERE, "worker.ts"), "utf8");
  assert.match(workerSrc, /\$\{cursor\.updatedAt\}::text::timestamptz/);
});

test("ADR-0034 无画布 goal_dispatcher 网络策略 fail-closed 冻结为禁止出网", async () => {
  const unusedDb = (() => {
    throw new Error("canvasless no-egress freeze must not query canvases");
  }) as never;

  const frozen = await freezeAgentSnapshotNetworkPolicy(
    unusedDb,
    null,
    { runtime_image: { image_key: "deepsonar-base" }, target_authorization: { forged: true } },
    { allowCanvaslessNoEgress: true },
  );
  assert.deepEqual(frozen.network_policy, { allow_egress: false });
  assert.equal("target_authorization" in frozen, false);

  // 未显式允许的普通无画布 Job 仍必须 fail-closed 拒绝
  await assert.rejects(
    () => freezeAgentSnapshotNetworkPolicy(unusedDb, null, { runtime_image: { image_key: "deepsonar-base" } }),
    /缺少 canvas_id/,
  );

  // Chrome 镜像即使声明无画布也必须被拒绝（Chrome 要求 allow_egress=true）
  await assert.rejects(
    () => freezeAgentSnapshotNetworkPolicy(
      unusedDb,
      null,
      { runtime_image: { image_key: "deepsonar-chrome-test" } },
      { allowCanvaslessNoEgress: true },
    ),
    /Chrome runtime deepsonar-chrome-test requires canvas network_policy\.allow_egress=true/,
  );
});

test("ADR-0034 目标评估在途运行态、最近运行结果与已派发任务标题序列化", () => {
  const inFlight = serializeInFlightDecisionJob({
    id: "55555555-5555-4555-8555-555555555555",
    status: "running",
    goal_round_id: "22222222-2222-4222-8222-222222222222",
    goal_revision: 3,
    trigger_signal: "goal_updated",
    agent_cli: "pi",
    model: "gpt-5.4",
    created_at: "2026-12-23T13:00:00.000Z",
    claimed_at: "2026-12-23T13:00:01.000Z",
    started_at: "2026-12-23T13:00:03.000Z",
    heartbeat_at: "2026-12-23T13:00:10.000Z",
    latest_event_type: "progress",
    latest_event_message: "正在检查未覆盖的支付回调模块",
    latest_event_at: "2026-12-23T13:00:09.000Z",
  });
  assert.equal(inFlight.status, "running");
  assert.equal(inFlight.trigger_signal, "goal_updated");
  assert.equal(inFlight.goal_revision, 3);
  assert.equal(inFlight.latest_event_message, "正在检查未覆盖的支付回调模块");

  // 非法状态与未知触发信号安全降级，超长文本截断
  const invalidInFlight = serializeInFlightDecisionJob({
    id: "55555555-5555-4555-8555-555555555556",
    status: "unknown_status",
    goal_round_id: null,
    goal_revision: null,
    trigger_signal: "non_existent_signal",
    agent_cli: "  ",
    model: null,
    created_at: "2026-12-23T13:00:00.000Z",
    claimed_at: null,
    started_at: null,
    heartbeat_at: null,
    latest_event_type: "progress",
    latest_event_message: "x".repeat(300),
    latest_event_at: null,
  });
  assert.equal(invalidInFlight.status, "pending");
  assert.equal(invalidInFlight.trigger_signal, null);
  assert.equal(invalidInFlight.agent_cli, null);
  assert.equal(invalidInFlight.latest_event_message?.length, 240);
  assert.ok(invalidInFlight.latest_event_message?.endsWith("…"));

  const recentJob = serializeRecentDecisionJob({
    id: "66666666-6666-4666-8666-666666666666",
    status: "failed",
    goal_round_id: "22222222-2222-4222-8222-222222222222",
    goal_revision: 2,
    trigger_signal: "manual_recheck",
    error: "sandbox startup failed",
    created_at: "2026-12-23T13:01:00.000Z",
    started_at: "2026-12-23T13:01:02.000Z",
    finished_at: "2026-12-23T13:01:05.000Z",
  });
  assert.equal(recentJob.status, "failed");
  assert.equal(recentJob.error, "sandbox startup failed");
  assert.equal(recentJob.finished_at, "2026-12-23T13:01:05.000Z");

  const titles = new Map([
    ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "审计支付回调签名校验"],
  ]);
  const decision = serializeDecision({
    id: "77777777-7777-4777-8777-777777777777",
    project_id: "11111111-1111-4111-8111-111111111111",
    goal_round_id: "22222222-2222-4222-8222-222222222222",
    goal_revision: 3,
    trigger_signal: "goal_updated",
    trigger_canvas_id: null,
    decision_job_id: "55555555-5555-4555-8555-555555555555",
    decision_job_status: "succeeded",
    decision_job_started_at: "2026-12-23T13:00:03.000Z",
    decision_job_finished_at: "2026-12-23T13:00:21.000Z",
    decision_job_error: null,
    outcome: "dispatched",
    reason_code: "dispatched",
    reason_detail: "派发支付回调审计任务",
    state_fingerprint: "fp",
    dispatched_canvas_ids: [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ],
    created_at: "2026-12-23T13:00:21.000Z",
  }, titles);
  assert.equal(decision.decision_job_status, "succeeded");
  assert.equal(decision.decision_job_started_at, "2026-12-23T13:00:03.000Z");
  assert.equal(decision.decision_job_finished_at, "2026-12-23T13:00:21.000Z");
  assert.deepEqual(decision.dispatched_tasks, [
    { canvas_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "审计支付回调签名校验" },
    { canvas_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", title: "任务 bbbbbbbb" },
  ]);
});

test("ADR-0034 异常终态闭环：onGoalDispatcherJobTerminal 补读 payload、行锁去重并接通全部非 finalize 终态路径", async () => {
  // 1. 行为验证：调用方只传 { id }（如 cancelJob 返回行缺 payload_json）时自动从 jobs 回读，
  //    写入 failed 决策、递增 consecutive_no_progress，缺失 state_fingerprint 回退非空 'unknown'，且二次重入幂等。
  const insertedDecisions: Array<Record<string, unknown>> = [];
  const emittedNotifications: Array<{ channel: unknown; payload: string }> = [];
  let noProgress = 0;
  let currentRoundRevision = 2;
  let lockedRoundForUpdate = false;
  const fakeTx = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = parts.join("?").replace(/\s+/gu, " ").trim();
    if (query.startsWith("SELECT project_id::text AS project_id, payload_json FROM jobs")) {
      const jobId = String(values[0]);
      return [{
        project_id: "11111111-1111-4111-8111-111111111111",
        payload_json: {
          goal_round_id: "22222222-2222-4222-8222-222222222222",
          goal_revision: jobId === "44444444-4444-4444-8444-444444444444" ? 1 : 2,
          trigger_signal: "project_idle",
          trigger_canvas_id: null,
          // 刻意省略 state_fingerprint，验证 NOT NULL 列不会因 null 抛错
        },
      }];
    }
    if (query.startsWith("SELECT id::text AS id, reason_code FROM project_autodispatch_decisions")) {
      const jobId = String(values[0]);
      const found = insertedDecisions.find((d) => String(d.decision_job_id) === jobId);
      return found ? [{ id: "dec-1", reason_code: String(found.reason_code) }] : [];
    }
    if (query.startsWith("SELECT goal_round_id::text AS goal_round_id, goal_revision, outcome, reason_code, reason_detail FROM project_autodispatch_decisions")) {
      const targetRoundId = String(values[1]);
      const targetRevision = Number(values[2]);
      const limit = Number(values[3] ?? 3);
      return [...insertedDecisions]
        .reverse()
        .filter((d) => String(d.goal_round_id) === targetRoundId && Number(d.goal_revision) === targetRevision)
        .slice(0, limit);
    }
    if (query.startsWith("SELECT id::text AS id, revision, status, autopilot_enabled FROM project_goal_rounds")) {
      if (query.includes("FOR UPDATE")) lockedRoundForUpdate = true;
      return [{
        id: "22222222-2222-4222-8222-222222222222",
        revision: currentRoundRevision,
        status: "active",
        autopilot_enabled: true,
      }];
    }
    if (query.startsWith("INSERT INTO project_autodispatch_decisions")) {
      insertedDecisions.push({
        project_id: values[0],
        goal_round_id: values[1],
        goal_revision: values[2],
        trigger_signal: values[3],
        trigger_canvas_id: values[4],
        decision_job_id: values[5],
        outcome: values[6],
        reason_code: values[7],
        reason_detail: values[8],
        state_fingerprint: values[9],
      });
      return [];
    }
    if (query.startsWith("UPDATE project_goal_rounds SET consecutive_no_progress")) {
      noProgress += 1;
      return [];
    }
    if (query === "SAVEPOINT goal_autopilot_notify" || query === "RELEASE SAVEPOINT goal_autopilot_notify") {
      return [];
    }
    if (query.startsWith("SELECT pg_notify(")) {
      emittedNotifications.push({ channel: values[0], payload: String(values[1]) });
      return [];
    }
    throw new Error(`unexpected query in onGoalDispatcherJobTerminal test: ${query}`);
  }) as never;

  await onGoalDispatcherJobTerminal(
    fakeTx,
    { id: "33333333-3333-4333-8333-333333333333" },
    "failed",
    "FROZEN_FINDING_PROTOCOL_MISSING",
  );
  assert.equal(lockedRoundForUpdate, true, "写入失败决策前必须行锁目标轮次");
  assert.equal(insertedDecisions.length, 1);
  assert.equal(insertedDecisions[0]!.outcome, "failed");
  assert.equal(insertedDecisions[0]!.reason_code, "dispatcher_job_failed");
  assert.equal(insertedDecisions[0]!.state_fingerprint, "unknown");
  assert.match(String(insertedDecisions[0]!.reason_detail), /FROZEN_FINDING_PROTOCOL_MISSING/);
  assert.equal(noProgress, 1);

  // 重复终态回调（如 cancel 与 dispatcher 竞争）不得重复插入决策或二次递增无进展计数
  await onGoalDispatcherJobTerminal(
    fakeTx,
    { id: "33333333-3333-4333-8333-333333333333" },
    "cancelled",
    "cancelled",
  );
  assert.equal(insertedDecisions.length, 1);
  assert.equal(noProgress, 1);

  // 同轮修改目标递增 revision 后，旧版在途任务超时/失败保留 stale_goal_revision 记录、唤醒新目标，且不得污染新版无进展计数
  currentRoundRevision = 2;
  noProgress = 0;
  await onGoalDispatcherJobTerminal(
    fakeTx,
    { id: "44444444-4444-4444-8444-444444444444" },
    "timeout",
    "reaper_timeout",
  );
  assert.equal(insertedDecisions.length, 2);
  assert.equal(insertedDecisions[1]!.goal_revision, 1);
  assert.equal(insertedDecisions[1]!.outcome, "skipped_no_change");
  assert.equal(insertedDecisions[1]!.reason_code, "stale_goal_revision");
  assert.match(String(insertedDecisions[1]!.reason_detail), /reaper_timeout/);
  assert.equal(noProgress, 0, "旧修订终态不得计入新版无进展计数");
  assert.equal(emittedNotifications.length, 1);
  assert.equal(JSON.parse(emittedNotifications[0]!.payload).signal, "goal_updated");

  // 旧版重复终态回调保持幂等，不重复记账也不增加计数
  await onGoalDispatcherJobTerminal(
    fakeTx,
    { id: "44444444-4444-4444-8444-444444444444" },
    "timeout",
    "reaper_timeout",
  );
  assert.equal(insertedDecisions.length, 2);
  assert.equal(noProgress, 0);

  // 2. 接线防线：全部非 finalize 终态路径均已接入 onGoalDispatcherJobTerminal
  const schedulerRoot = path.resolve(HERE, "../..");
  for (const rel of [
    "dispatcher.ts",
    "reaper.ts",
    "reconcile.ts",
    "core.ts",
    "domains/job-control/recovery.ts",
  ]) {
    const src = readFileSync(path.join(schedulerRoot, rel), "utf8");
    assert.match(src, /onGoalDispatcherJobTerminal\(/, `${rel} 必须接入 onGoalDispatcherJobTerminal`);
  }

  // 3. PlatformToolName 枚举不得存在重复工具名
  const uniqueTools = new Set(PlatformToolName.options);
  assert.equal(uniqueTools.size, PlatformToolName.options.length, "PlatformToolName 枚举不得包含重复工具名");
});

test("goal_dispatcher 连续同错熔断：同错 3 次自动暂停本轮 autopilot，异错/瞬时错不误熔断，人工恢复后重置计数", async () => {
  // 1. 错误码归一化与可自动恢复分类
  assert.equal(normalizeGoalDispatcherErrorCode("FROZEN_FINDING_PROTOCOL_MISSING", "failed"), "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(
    normalizeGoalDispatcherErrorCode("job 11111111-1111-4111-8111-111111111111 缺少冻结的 Agent 运行快照", "failed"),
    "FROZEN_SNAPSHOT_MISSING",
  );
  assert.equal(
    normalizeGoalDispatcherErrorCode("RoleConfig 绑定的凭据不可用（status=disabled）", "failed"),
    "CREDENTIAL_UNAVAILABLE",
  );
  assert.equal(normalizeGoalDispatcherErrorCode("HTTP 429 rate limit exceeded", "failed"), "TRANSIENT_RATE_LIMIT");
  assert.equal(normalizeGoalDispatcherErrorCode("reaper_timeout", "timeout"), "REAPER_TIMEOUT");
  assert.equal(isAutoRecoverableGoalDispatcherError("FROZEN_FINDING_PROTOCOL_MISSING"), false);
  assert.equal(isAutoRecoverableGoalDispatcherError("TRANSIENT_RATE_LIMIT"), true);
  assert.equal(isAutoRecoverableGoalDispatcherError("REAPER_TIMEOUT"), true);

  // 2. 纯函数评估：异错穿插与瞬时错误不触发同错熔断；相同不可恢复错误连续 3 次精确熔断
  const roundId = "22222222-2222-4222-8222-222222222222";
  const mixed = evaluateConsecutiveSameErrorCircuit([
    { goal_round_id: roundId, goal_revision: 1, outcome: "failed", reason_detail: "[error_code=FROZEN_FINDING_PROTOCOL_MISSING]" },
    { goal_round_id: roundId, goal_revision: 1, outcome: "failed", reason_detail: "[error_code=CREDENTIAL_UNAVAILABLE]" },
    { goal_round_id: roundId, goal_revision: 1, outcome: "failed", reason_detail: "[error_code=FROZEN_FINDING_PROTOCOL_MISSING]" },
  ], { goalRoundId: roundId, goalRevision: 1 });
  assert.equal(mixed.tripped, false);
  assert.equal(mixed.consecutiveFailures, 1);

  const transient = evaluateConsecutiveSameErrorCircuit([
    { goal_round_id: roundId, goal_revision: 1, outcome: "failed", reason_detail: "[error_code=TRANSIENT_RATE_LIMIT]" },
    { goal_round_id: roundId, goal_revision: 1, outcome: "failed", reason_detail: "[error_code=TRANSIENT_RATE_LIMIT]" },
    { goal_round_id: roundId, goal_revision: 1, outcome: "failed", reason_detail: "[error_code=TRANSIENT_RATE_LIMIT]" },
  ], { goalRoundId: roundId, goalRevision: 1 });
  assert.equal(transient.tripped, false);
  assert.equal(transient.autoRecoverable, true);

  // 3. 端到端状态流转：失败 1 → 失败 2 → 失败 3（自动暂停熔断）→ 后续评估拦截 → 人工 resume 重置 → 可重新调度且需重新满 3 次才再次熔断
  const projectId = "11111111-1111-4111-8111-111111111111";
  const roundState = {
    id: roundId,
    project_id: projectId,
    round_number: 1,
    revision: 1,
    goal_text: "持续审计项目暴露面",
    status: "active" as "active" | "paused",
    autopilot_enabled: true,
    max_concurrent_tasks: 2,
    sleep_reason_code: null as string | null,
    sleep_reason_detail: null as string | null,
    sleep_state_fingerprint: null as string | null,
    consecutive_no_progress: 0,
  };
  const decisions: Array<{
    project_id: string;
    goal_round_id: string;
    goal_revision: number;
    decision_job_id: string | null;
    outcome: string;
    reason_code: string | null;
    reason_detail: string | null;
  }> = [];

  const execSql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    if (query.startsWith("SELECT id::text AS id, status FROM projects")) {
      return [{ id: projectId, status: "active" }];
    }
    if (query.startsWith("SELECT * FROM project_goal_rounds")) {
      return [{ ...roundState }];
    }
    if (query.startsWith("SELECT id::text AS id, reason_code FROM project_autodispatch_decisions")) {
      const jobId = String(values[0]);
      const found = decisions.find((d) => d.decision_job_id === jobId);
      return found ? [{ id: "existing", reason_code: found.reason_code }] : [];
    }
    if (query.startsWith("SELECT id::text AS id, revision, status, autopilot_enabled FROM project_goal_rounds")) {
      return [{
        id: roundState.id,
        revision: roundState.revision,
        status: roundState.status,
        autopilot_enabled: roundState.autopilot_enabled,
      }];
    }
    if (query.startsWith("INSERT INTO project_autodispatch_decisions")) {
      if (query.includes("decision_job_id")) {
        decisions.push({
          project_id: String(values[0]),
          goal_round_id: String(values[1]),
          goal_revision: Number(values[2]),
          decision_job_id: String(values[5]),
          outcome: String(values[6]),
          reason_code: values[7] ? String(values[7]) : null,
          reason_detail: values[8] ? String(values[8]) : null,
        });
      } else {
        decisions.push({
          project_id: String(values[0]),
          goal_round_id: String(values[1]),
          goal_revision: Number(values[2]),
          decision_job_id: null,
          outcome: "skipped_no_change",
          reason_code: String(values[3]),
          reason_detail: "人工恢复自动推进，已重置同错连续熔断计数。",
        });
      }
      return [];
    }
    if (query.startsWith("SELECT goal_round_id::text AS goal_round_id, goal_revision, outcome, reason_code, reason_detail FROM project_autodispatch_decisions")) {
      const targetRoundId = String(values[1]);
      const targetRevision = Number(values[2]);
      const limit = Number(values[3] ?? GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD);
      return [...decisions]
        .reverse()
        .filter((d) => d.goal_round_id === targetRoundId && d.goal_revision === targetRevision)
        .slice(0, limit);
    }
    if (query.startsWith("UPDATE project_goal_rounds SET status = 'paused', autopilot_enabled = false, sleep_reason_code = 'no_progress_halted'")) {
      roundState.status = "paused";
      roundState.autopilot_enabled = false;
      roundState.sleep_reason_code = "no_progress_halted";
      roundState.sleep_reason_detail = String(values[0]);
      roundState.consecutive_no_progress += 1;
      return [];
    }
    if (query.startsWith("UPDATE project_goal_rounds SET consecutive_no_progress = consecutive_no_progress + 1")) {
      roundState.consecutive_no_progress += 1;
      return [];
    }
    if (query.startsWith("UPDATE project_goal_rounds SET status = 'active', autopilot_enabled = true")) {
      roundState.status = "active";
      roundState.autopilot_enabled = true;
      roundState.sleep_reason_code = null;
      roundState.sleep_reason_detail = null;
      roundState.sleep_state_fingerprint = null;
      roundState.consecutive_no_progress = 0;
      return [{ ...roundState }];
    }
    if (query === "SAVEPOINT goal_autopilot_notify" || query === "RELEASE SAVEPOINT goal_autopilot_notify" || query.startsWith("SELECT pg_notify(")) {
      return [];
    }
    throw new Error(`unexpected query in circuit breaker test: ${query}`);
  };
  const fakeDb = Object.assign(execSql, {
    begin: async <T>(fn: (tx: typeof execSql) => Promise<T>) => fn(execSql),
  }) as never;

  const jobPayload = {
    goal_round_id: roundId,
    goal_revision: 1,
    trigger_signal: "project_idle",
    state_fingerprint: "fp-1",
  };

  const readCircuitTripCount = async (errorCode: string): Promise<number> => {
    const text = await renderMetrics();
    const escaped = errorCode.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const match = new RegExp(`^deepsonar_goal_autopilot_circuit_trips_total\\{error_code="${escaped}"\\}\\s+(\\d+)$`, "mu").exec(text);
    return match ? Number(match[1]) : 0;
  };
  const metricBeforeTrips = await readCircuitTripCount("FROZEN_FINDING_PROTOCOL_MISSING");

  // 第 1、2 次同错失败：保持 active，尚未触发熔断且不递增熔断指标
  await onGoalDispatcherJobTerminal(fakeDb, { id: "aaaaaaaa-0001-4000-8000-000000000001", project_id: projectId, payload_json: jobPayload }, "failed", "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(roundState.status, "active");
  assert.equal(roundState.autopilot_enabled, true);
  assert.equal(await readCircuitTripCount("FROZEN_FINDING_PROTOCOL_MISSING"), metricBeforeTrips);

  await onGoalDispatcherJobTerminal(fakeDb, { id: "aaaaaaaa-0002-4000-8000-000000000002", project_id: projectId, payload_json: jobPayload }, "failed", "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(roundState.status, "active");
  assert.equal(roundState.autopilot_enabled, true);
  assert.equal(await readCircuitTripCount("FROZEN_FINDING_PROTOCOL_MISSING"), metricBeforeTrips);

  // 第 3 次同错失败：立即熔断、自动暂停本轮 autopilot 并递增 Prometheus 熔断指标
  await onGoalDispatcherJobTerminal(fakeDb, { id: "aaaaaaaa-0003-4000-8000-000000000003", project_id: projectId, payload_json: jobPayload }, "failed", "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(roundState.status, "paused", "连续 3 次不可自动恢复同错后必须自动暂停该轮 autopilot");
  assert.equal(roundState.autopilot_enabled, false);
  assert.equal(roundState.sleep_reason_code, "no_progress_halted");
  assert.match(roundState.sleep_reason_detail ?? "", /FROZEN_FINDING_PROTOCOL_MISSING/);
  assert.match(roundState.sleep_reason_detail ?? "", /连续失败 3 次/);
  assert.equal(
    await readCircuitTripCount("FROZEN_FINDING_PROTOCOL_MISSING"),
    metricBeforeTrips + 1,
    "主路径触发同错熔断时必须递增 deepsonar_goal_autopilot_circuit_trips_total",
  );

  // 熔断后评估门禁直接跳过（0 LLM / 0 沙箱）
  const skippedWhilePaused = evaluateAutopilotGate({
    projectActive: true,
    round: roundState,
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: "fp-new",
    triggerSignal: "project_idle",
    lastDecisionAtMs: null,
    recentDecisions: [...decisions].reverse(),
  });
  assert.deepEqual(skippedWhilePaused, { action: "skip", reason: "round_not_active" });

  // 防御纵深：即便 round 仍为 active，evaluator 门禁也会在派发前直接识别连续 3 次同错并阻断
  const defenseGate = evaluateAutopilotGate({
    projectActive: true,
    round: { ...roundState, status: "active", autopilot_enabled: true, consecutive_no_progress: 0 },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: "fp-new",
    triggerSignal: "project_idle",
    lastDecisionAtMs: null,
    recentDecisions: [...decisions].reverse(),
  });
  assert.equal(defenseGate.action, "trip_error_circuit");
  if (defenseGate.action === "trip_error_circuit") {
    assert.equal(defenseGate.error_code, "FROZEN_FINDING_PROTOCOL_MISSING");
    assert.equal(defenseGate.consecutive_failures, 3);
  }

  // 人工修复问题后执行 resume：恢复 active 并写入 circuit_breaker_reset 重置连续计数
  const resumed = await updateProjectGoalState(fakeDb, projectId, "resume", "operator");
  assert.equal(resumed.status, "active");
  assert.equal(resumed.autopilot_enabled, true);
  assert.equal(decisions.at(-1)?.reason_code, GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE);

  // 恢复后评估门禁放行派发
  const afterResumeGate = evaluateAutopilotGate({
    projectActive: true,
    round: roundState,
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: "fp-after-fix",
    triggerSignal: "manual_recheck",
    lastDecisionAtMs: null,
    recentDecisions: [...decisions].reverse(),
  });
  assert.deepEqual(afterResumeGate, { action: "spawn_dispatcher", allowed_dispatch_count: 2 });

  // 恢复后即使再发生 1 次失败也不会立刻复发熔断（需重新连续失败 3 次）
  await onGoalDispatcherJobTerminal(fakeDb, { id: "aaaaaaaa-0004-4000-8000-000000000004", project_id: projectId, payload_json: jobPayload }, "failed", "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(roundState.status, "active", "重置后第 1 次失败不得提前熔断");
});

test("项目目标补充回复：契约校验、状态指纹刷新、绕过冷却与全状态存储闭环", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const roundId = "22222222-2222-4222-8222-222222222222";
  const otherRoundId = "33333333-3333-4333-8333-333333333333";
  const msgId = "44444444-4444-4444-8444-444444444444";

  // 1. Zod 契约校验
  assert.equal(CreateProjectGoalMessageBodySchema.safeParse({ body: "已补齐测试账号，请优先测支付回调" }).success, true);
  assert.equal(CreateProjectGoalMessageBodySchema.safeParse({ body: "补充说明", message_id: msgId, goal_round_id: roundId }).success, true);
  assert.equal(CreateProjectGoalMessageBodySchema.safeParse({ body: "   " }).success, false);
  assert.equal(CreateProjectGoalMessageBodySchema.safeParse({ body: "bad\u0000text" }).success, false);
  assert.equal(CreateProjectGoalMessageBodySchema.safeParse({ body: "ok", extra: true }).success, false);

  // 2. 状态指纹纳入最新目标补充回复，human_replied 绕过 15s 冷却
  const fpBase = computeProjectStateFingerprint({
    goalRoundId: roundId,
    goalRevision: 1,
    maxConcurrentTasks: 1,
    canvases: [],
    waitingHumanJobIds: [],
    latestHumanReplyAt: null,
    latestGoalMessageId: null,
    latestGoalMessageAt: null,
    latestAssetVersionAt: null,
    platformBlockerCode: null,
  });
  const fpAfterReply = computeProjectStateFingerprint({
    goalRoundId: roundId,
    goalRevision: 1,
    maxConcurrentTasks: 1,
    canvases: [],
    waitingHumanJobIds: [],
    latestHumanReplyAt: null,
    latestGoalMessageId: msgId,
    latestGoalMessageAt: "2026-12-25T10:00:00.000Z",
    latestAssetVersionAt: null,
    platformBlockerCode: null,
  });
  assert.notEqual(fpBase, fpAfterReply, "新增目标补充回复必须刷新项目状态指纹");

  const nowMs = Date.parse("2026-12-25T10:00:05.000Z");
  const wakeDuringCooldown = evaluateAutopilotGate({
    projectActive: true,
    round: {
      id: roundId,
      revision: 1,
      status: "active",
      autopilot_enabled: true,
      max_concurrent_tasks: 1,
      sleep_state_fingerprint: fpBase,
      consecutive_no_progress: 0,
    },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: fpAfterReply,
    triggerSignal: "human_replied",
    lastDecisionAtMs: nowMs - 2_000,
    nowMs,
  });
  assert.deepEqual(wakeDuringCooldown, { action: "spawn_dispatcher", allowed_dispatch_count: 1 });

  // 3. createProjectGoalMessage 事务行为（休眠唤醒、幂等重放、冲突拒绝、暂停保留与终态拒绝）
  let projectStatus: "active" | "archived" = "active";
  const roundState = {
    id: roundId,
    project_id: projectId,
    round_number: 1,
    revision: 2,
    goal_text: "完成全模块安全审计",
    max_concurrent_tasks: 1,
    status: "active" as "active" | "paused" | "achieved" | "superseded",
    autopilot_enabled: true,
    sleep_reason_code: "insufficient_inputs" as "insufficient_inputs" | "waiting_human" | "no_progress_halted" | "user_paused" | null,
    sleep_reason_detail: "缺少测试账号凭据引用" as string | null,
    sleep_state_fingerprint: fpBase as string | null,
    consecutive_no_progress: 2,
    created_by: "admin",
    updated_by: "admin",
    created_at: new Date("2026-12-25T09:00:00.000Z"),
    updated_at: new Date("2026-12-25T09:30:00.000Z"),
  };
  const storedMessages = new Map<string, {
    id: string;
    project_id: string;
    goal_round_id: string;
    goal_revision: number;
    body: string;
    sent_by: string | null;
    created_at: Date;
  }>();
  const notifiedPayloads: string[] = [];

  const execSql = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const query = strings.join("?").replace(/\s+/gu, " ").trim();
    if (query.startsWith("SELECT id::text AS id, status FROM projects WHERE id =")) {
      return [{ id: projectId, status: projectStatus }];
    }
    if (query.startsWith("SELECT * FROM project_goal_rounds WHERE project_id =")) {
      return [{ ...roundState }];
    }
    if (query.includes("FROM project_goal_messages WHERE id =")) {
      const hit = storedMessages.get(String(values[0]));
      return hit ? [{ ...hit }] : [];
    }
    if (query.startsWith("INSERT INTO project_goal_messages ( id, project_id")) {
      const row = {
        id: String(values[0]),
        project_id: String(values[1]),
        goal_round_id: String(values[2]),
        goal_revision: Number(values[3]),
        body: String(values[4]),
        sent_by: values[5] == null ? null : String(values[5]),
        created_at: new Date("2026-12-25T10:00:00.000Z"),
      };
      storedMessages.set(row.id, row);
      return [{ ...row }];
    }
    if (query.startsWith("INSERT INTO project_goal_messages ( project_id")) {
      const row = {
        id: "55555555-5555-4555-8555-555555555555",
        project_id: String(values[0]),
        goal_round_id: String(values[1]),
        goal_revision: Number(values[2]),
        body: String(values[3]),
        sent_by: values[4] == null ? null : String(values[4]),
        created_at: new Date("2026-12-25T10:01:00.000Z"),
      };
      storedMessages.set(row.id, row);
      return [{ ...row }];
    }
    if (query.startsWith("UPDATE project_goal_rounds SET sleep_reason_code = NULL")) {
      roundState.sleep_reason_code = null;
      roundState.sleep_reason_detail = null;
      roundState.sleep_state_fingerprint = null;
      roundState.consecutive_no_progress = 0;
      roundState.updated_by = String(values[0]);
      return [{ ...roundState }];
    }
    if (query.startsWith("UPDATE project_goal_rounds SET sleep_state_fingerprint = NULL")) {
      roundState.sleep_state_fingerprint = null;
      roundState.updated_by = String(values[0]);
      return [{ ...roundState }];
    }
    if (query === "SAVEPOINT goal_autopilot_notify" || query === "RELEASE SAVEPOINT goal_autopilot_notify") {
      return [];
    }
    if (query.startsWith("SELECT pg_notify(")) {
      notifiedPayloads.push(String(values[1]));
      return [];
    }
    throw new Error(`unexpected query in goal message test: ${query}`);
  };
  const fakeDb = Object.assign(execSql, {
    begin: async <T>(fn: (tx: typeof execSql) => Promise<T>) => fn(execSql),
  }) as never;

  const first = await createProjectGoalMessage(
    fakeDb,
    projectId,
    { body: "已上传账号清单至项目共享资产，请继续推进", message_id: msgId, goal_round_id: roundId },
    "alice",
  );
  assert.equal(first.created, true);
  assert.equal(first.woke, true);
  assert.equal(roundState.sleep_reason_code, null);
  assert.equal(roundState.sleep_state_fingerprint, null);
  assert.equal(roundState.consecutive_no_progress, 0);
  assert.equal(notifiedPayloads.length, 1);
  assert.deepEqual(JSON.parse(notifiedPayloads[0]!), {
    project_id: projectId,
    signal: "human_replied",
    canvas_id: null,
  });

  const serialized = serializeGoalMessage(first.message);
  assert.equal(serialized.id, msgId);
  assert.equal(serialized.goal_revision, 2);
  assert.equal(serialized.sent_by, "alice");

  // 幂等重放：相同 message_id + body 返回 created=false 且不重复触发唤醒
  const replay = await createProjectGoalMessage(
    fakeDb,
    projectId,
    { body: "已上传账号清单至项目共享资产，请继续推进", message_id: msgId, goal_round_id: roundId },
    "alice",
  );
  assert.equal(replay.created, false);
  assert.equal(replay.woke, false);
  assert.equal(notifiedPayloads.length, 1);

  // 同 message_id 不同正文 -> 409 GOAL_MESSAGE_ID_CONFLICT
  await assert.rejects(
    createProjectGoalMessage(fakeDb, projectId, { body: "篡改内容", message_id: msgId }, "alice"),
    (err: unknown) => err instanceof GoalAutopilotConflictError && err.statusCode === 409 && err.errorCode === "GOAL_MESSAGE_ID_CONFLICT",
  );

  // 过期轮次 ID -> 409 GOAL_ROUND_CHANGED
  await assert.rejects(
    createProjectGoalMessage(fakeDb, projectId, { body: "旧轮次回复", goal_round_id: otherRoundId }, "alice"),
    (err: unknown) => err instanceof GoalAutopilotConflictError && err.statusCode === 409 && err.errorCode === "GOAL_ROUND_CHANGED",
  );

  // 暂停态下保存消息但保持暂停开关不变
  roundState.status = "paused";
  roundState.autopilot_enabled = false;
  roundState.sleep_reason_code = "user_paused";
  roundState.sleep_state_fingerprint = fpAfterReply;
  const pausedReply = await createProjectGoalMessage(fakeDb, projectId, { body: "恢复后优先测导出接口" }, "alice");
  assert.equal(pausedReply.created, true);
  assert.equal(pausedReply.woke, false);
  assert.equal(roundState.status, "paused");
  assert.equal(roundState.autopilot_enabled, false);
  assert.equal(roundState.sleep_state_fingerprint, null);
  assert.equal(notifiedPayloads.length, 1);

  // 已达成轮次拒绝追加消息
  roundState.status = "achieved";
  await assert.rejects(
    createProjectGoalMessage(fakeDb, projectId, { body: "追加说明" }, "alice"),
    (err: unknown) => err instanceof GoalAutopilotConflictError && err.statusCode === 409 && err.errorCode === "GOAL_ROUND_CLOSED",
  );

  // 已归档项目拒绝追加消息
  projectStatus = "archived";
  roundState.status = "active";
  await assert.rejects(
    createProjectGoalMessage(fakeDb, projectId, { body: "归档项目回复" }, "alice"),
    (err: unknown) => err instanceof GoalAutopilotConflictError && err.statusCode === 409 && err.errorCode === "PROJECT_ARCHIVED",
  );
});

test("P0-3a formatGoalAutopilotFindingsSection 归一化计数、截断与标题上限", () => {
  const empty = formatGoalAutopilotFindingsSection(null);
  assert.deepEqual(empty, {
    findings_summary: {
      confirmed_distinct_clusters: 0,
      confirmed_raw_count: 0,
      active_confirmed_distinct_clusters: 0,
      archived_confirmed_distinct_clusters: 0,
      active_confirmed_by_severity: {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        unset: 0,
      },
      current_round: null,
      pending_or_verifying_count: 0,
      needs_human_count: 0,
      refuted_or_false_positive_count: 0,
      inconclusive_count: 0,
      truncated: false,
    },
    recent_confirmed_findings: [],
  });

  const exactLimit = formatGoalAutopilotFindingsSection({
    counts: JSON.stringify({
      confirmed_distinct_clusters: RECENT_CONFIRMED_FINDINGS_LIMIT,
      confirmed_raw_count: 25,
      active_confirmed_distinct_clusters: 18,
      archived_confirmed_distinct_clusters: 2,
      active_confirmed_by_severity: {
        critical: 1,
        high: 3,
        medium: 12,
        low: 1,
        unset: 1,
      },
      current_round: {
        round_id: "00000000-0000-4000-8000-000000000201",
        round_number: 2,
        round_started_at: "2026-12-30T00:00:00.000Z",
        dispatched_canvas_count: 1,
        completed_canvas_count: 0,
        active_confirmed_distinct_clusters: 2,
        active_confirmed_by_severity: {
          critical: 0,
          high: 1,
          medium: 1,
          low: 0,
          unset: 0,
        },
      },
      pending_or_verifying_count: -3,
      needs_human_count: "NaN",
      refuted_or_false_positive_count: 4.9,
      inconclusive_count: 2,
    }),
    items: JSON.stringify([
      {
        id: "f-1",
        title: "x".repeat(200),
        severity: "high",
        verify_status: "pending",
        disposition: "open",
        in_current_round: true,
        canvas_id: "c-1",
        dedupe_cluster_id: "",
        cluster_confirmed_count: 0,
      },
    ]),
  });
  assert.deepEqual(exactLimit.findings_summary, {
    confirmed_distinct_clusters: RECENT_CONFIRMED_FINDINGS_LIMIT,
    confirmed_raw_count: 25,
    active_confirmed_distinct_clusters: 18,
    archived_confirmed_distinct_clusters: 2,
    active_confirmed_by_severity: {
      critical: 1,
      high: 3,
      medium: 12,
      low: 1,
      unset: 1,
    },
    current_round: {
      round_id: "00000000-0000-4000-8000-000000000201",
      round_number: 2,
      round_started_at: "2026-12-30T00:00:00.000Z",
      dispatched_canvas_count: 1,
      completed_canvas_count: 0,
      active_confirmed_distinct_clusters: 2,
      active_confirmed_by_severity: {
        critical: 0,
        high: 1,
        medium: 1,
        low: 0,
        unset: 0,
      },
    },
    pending_or_verifying_count: 0,
    needs_human_count: 0,
    refuted_or_false_positive_count: 4,
    inconclusive_count: 2,
    truncated: false,
  });
  assert.equal(exactLimit.recent_confirmed_findings.length, 1);
  assert.equal(exactLimit.recent_confirmed_findings[0]?.title.length, 140);
  assert.equal(exactLimit.recent_confirmed_findings[0]?.verify_status, "confirmed");
  assert.equal(exactLimit.recent_confirmed_findings[0]?.disposition, "open");
  assert.equal(exactLimit.recent_confirmed_findings[0]?.in_current_round, true);
  assert.equal(exactLimit.recent_confirmed_findings[0]?.dedupe_cluster_id, null);
  assert.equal(exactLimit.recent_confirmed_findings[0]?.cluster_confirmed_count, 1);

  const overLimit = formatGoalAutopilotFindingsSection({
    counts: { confirmed_distinct_clusters: RECENT_CONFIRMED_FINDINGS_LIMIT + 1, confirmed_raw_count: 30 },
    items: Array.from({ length: RECENT_CONFIRMED_FINDINGS_LIMIT + 5 }, (_, idx) => ({
      id: `f-${idx}`,
      title: `Finding ${idx}`,
      severity: "medium",
      verify_status: "confirmed",
      canvas_id: null,
      dedupe_cluster_id: null,
      cluster_confirmed_count: 1,
    })),
  });
  assert.equal(overLimit.findings_summary.truncated, true);
  assert.equal(overLimit.recent_confirmed_findings.length, RECENT_CONFIRMED_FINDINGS_LIMIT);
});

test("P0-3a buildBoundedProjectSummary 仅查询已确认且按簇去重的发现并移除旧 recent_findings 键", async () => {
  const captured: Array<{ sqlText: string; values: unknown[] }> = [];
  const fakeDb = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?");
    captured.push({ sqlText, values });
    if (sqlText.includes("WITH project_findings AS MATERIALIZED")) {
      return [
        {
          counts: {
            confirmed_distinct_clusters: 0,
            confirmed_raw_count: 0,
            pending_or_verifying_count: 153,
            needs_human_count: 2,
            refuted_or_false_positive_count: 7,
            inconclusive_count: 1,
          },
          items: [],
        },
      ];
    }
    return [];
  }) as unknown as Parameters<typeof buildBoundedProjectSummary>[0];

  const summary = await buildBoundedProjectSummary(fakeDb, {
    projectId: "00000000-0000-4000-8000-000000000101",
    projectName: "Alpha",
    projectActive: true,
    currentRound: null,
    pastRounds: [],
    decisions: [],
    currentRoundMessages: [],
    canvasTitleById: new Map(),
    slots: {
      project_limit: 2,
      occupied_slots: 0,
      free_slots: 2,
      running_count: 0,
      waiting_human_count: 0,
      paused_count: 0,
      scheduled_count: 0,
      completed_count: 0,
      failed_count: 0,
      idle_count: 0,
    },
    classifiedCanvases: [],
    inFlightDecisionJobId: null,
    inFlightDecisionJob: null,
    latestDecisionJob: null,
    platformBlocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waitingHumanTasks: [],
    waitingHumanJobIds: [],
    latestHumanReplyAt: null,
    latestAssetVersionAt: null,
    stateFingerprint: "fp-1",
    lastDecisionAtMs: null,
  });

  const findingsQuery = captured.find((q) => q.sqlText.includes("WITH project_findings AS MATERIALIZED"));
  assert.ok(findingsQuery, "必须执行单条 CTE 发现汇总查询");
  assert.match(findingsQuery.sqlText, /pf\.verify_status = 'confirmed'/);
  assert.match(findingsQuery.sqlText, /pf\.disposition <> 'rejected_fp'/);
  assert.match(findingsQuery.sqlText, /COALESCE\(pf\.duplicate_target_disposition, ''\) <> 'rejected_fp'/);
  assert.match(findingsQuery.sqlText, /LEFT JOIN finding_research fr ON fr\.finding_id = f\.id AND fr\.project_id = f\.project_id/);
  assert.match(findingsQuery.sqlText, /LEFT JOIN findings f_dup ON f_dup\.id = f\.duplicate_of AND f_dup\.project_id = f\.project_id/);
  assert.match(findingsQuery.sqlText, /COALESCE\(pf\.duplicate_target_disposition, ''\) <> 'archived'/);
  assert.match(findingsQuery.sqlText, /BOOL_OR\(cm\.is_active\) AS has_active_member/);
  assert.match(findingsQuery.sqlText, /MIN\(cm\.created_at\) AS cluster_first_at/);
  assert.match(findingsQuery.sqlText, /ROW_NUMBER\(\) OVER \(\s*PARTITION BY cm\.dedupe_key/);
  assert.doesNotMatch(findingsQuery.sqlText, /COALESCE\(fr\.is_canonical,\s*true\)\s*=\s*true/);
  assert.equal(findingsQuery.values[0], "00000000-0000-4000-8000-000000000101");
  assert.equal(findingsQuery.values[findingsQuery.values.length - 1], RECENT_CONFIRMED_FINDINGS_LIMIT);

  assert.equal("recent_findings" in summary, false, "不得保留未过滤的旧 recent_findings 键");
  assert.deepEqual(summary.findings_summary, {
    confirmed_distinct_clusters: 0,
    confirmed_raw_count: 0,
    active_confirmed_distinct_clusters: 0,
    archived_confirmed_distinct_clusters: 0,
    active_confirmed_by_severity: {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unset: 0,
    },
    current_round: null,
    pending_or_verifying_count: 153,
    needs_human_count: 2,
    refuted_or_false_positive_count: 7,
    inconclusive_count: 1,
    truncated: false,
  });
  assert.deepEqual(summary.recent_confirmed_findings, []);

  const promptParts = buildGoalDispatcherPromptParts({
    goal_round_number: 1,
    goal_revision: 1,
    goal_text: "完成认证模块审计",
    trigger_signal: "project_idle",
    allowed_dispatch_count: 1,
    project_summary: summary,
  });
  const staticText = promptParts.staticPrefix.join("\n");
  assert.match(staticText, /findings_summary\.active_confirmed_by_severity/);
  assert.match(staticText, /archived_confirmed_distinct_clusters/);
  assert.match(staticText, /achievement_basis/);
  assert.match(staticText, /pending_or_verifying_count/);
});

test("formatGoalAutopilotFindingsSection 与 readProjectGoalAutopilotView includeFindings 权限裁剪", async () => {
  const sampleItems = [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      title: "支付回调绕过验签",
      severity: "high",
      canvas_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      dedupe_cluster_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      cluster_confirmed_count: 2,
    },
  ];
  const parsed = formatGoalAutopilotFindingsSection({
    counts: {
      confirmed_distinct_clusters: 21,
      confirmed_raw_count: 25,
      pending_or_verifying_count: 4,
      needs_human_count: 1,
      refuted_or_false_positive_count: 3,
      inconclusive_count: 2,
    },
    items: sampleItems,
  });
  assert.deepEqual(parsed.findings_summary, {
    confirmed_distinct_clusters: 21,
    confirmed_raw_count: 25,
    active_confirmed_distinct_clusters: 0,
    archived_confirmed_distinct_clusters: 0,
    active_confirmed_by_severity: {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unset: 0,
    },
    current_round: null,
    pending_or_verifying_count: 4,
    needs_human_count: 1,
    refuted_or_false_positive_count: 3,
    inconclusive_count: 2,
    truncated: true,
  });
  assert.deepEqual(parsed.recent_confirmed_findings, [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      title: "支付回调绕过验签",
      severity: "high",
      verify_status: "confirmed",
      disposition: "open",
      in_current_round: false,
      canvas_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      dedupe_cluster_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      cluster_confirmed_count: 2,
    },
  ]);

  const empty = formatGoalAutopilotFindingsSection(null);
  assert.equal(empty.findings_summary.confirmed_distinct_clusters, 0);
  assert.equal(empty.findings_summary.truncated, false);
  assert.deepEqual(empty.recent_confirmed_findings, []);

  let findingsQueryCount = 0;
  const mockDb = (async (parts: TemplateStringsArray) => {
    const q = parts.join("?").replace(/\s+/gu, " ").trim();
    if (q.includes("FROM projects WHERE id =")) {
      return [{ id: "11111111-1111-4111-8111-111111111111", name: "测试项目", status: "active" }];
    }
    if (q.includes("FROM findings f")) {
      findingsQueryCount += 1;
      return [{
        counts: { confirmed_distinct_clusters: 1, confirmed_raw_count: 2, pending_or_verifying_count: 0, needs_human_count: 0, refuted_or_false_positive_count: 0, inconclusive_count: 0 },
        items: sampleItems,
      }];
    }
    return [];
  }) as unknown as typeof import("../../db.js").sql;

  const withoutFindings = await readProjectGoalAutopilotView(
    mockDb,
    "11111111-1111-4111-8111-111111111111",
    { includeFindings: false },
  );
  assert.ok(withoutFindings);
  assert.equal(withoutFindings.findings_summary, null);
  assert.deepEqual(withoutFindings.recent_confirmed_findings, []);
  assert.equal(findingsQueryCount, 0);

  const withFindings = await readProjectGoalAutopilotView(
    mockDb,
    "11111111-1111-4111-8111-111111111111",
    { includeFindings: true },
  );
  assert.ok(withFindings);
  assert.equal(findingsQueryCount, 1);
  assert.equal(withFindings.findings_summary?.confirmed_distinct_clusters, 1);
  assert.equal(withFindings.findings_summary?.confirmed_raw_count, 2);
  assert.equal(withFindings.recent_confirmed_findings?.length, 1);
});

test("#1972 开放配置字段默认值/不可逆危害披露、SupersedeBlockedTaskPayload 校验与自愈资格判定", async () => {
  // 1. JSON Schema 显式披露 propose_next_tasks / supersede_blocked_task 可选字段默认值、冻结不可变与误配危害
  const proposeSchema = ControlToolInputSchemasJson.propose_next_tasks as {
    properties?: {
      tasks?: {
        items?: {
          properties?: Record<string, { description?: string }>;
        };
      };
    };
  };
  const taskProps = proposeSchema.properties?.tasks?.items?.properties ?? {};
  assert.match(String(taskProps.allow_egress?.description ?? ""), /project_runtime_policy\.allow_egress/);
  assert.match(String(taskProps.allow_egress?.description ?? ""), /永久冻结/);
  assert.match(String(taskProps.allow_egress?.description ?? ""), /waiting_human/);
  assert.match(String(taskProps.task_contract?.description ?? ""), /冻结不可变/);
  assert.match(String(taskProps.environment?.description ?? ""), /继承项目默认环境/);
  assert.match(String(taskProps.shared_asset_inputs?.description ?? ""), /创建后不可自动补挂/);

  const supersedeSchema = ControlToolInputSchemasJson.supersede_blocked_task as {
    properties?: Record<string, { description?: string; properties?: Record<string, { description?: string }> }>;
  };
  assert.match(String(supersedeSchema.properties?.blocked_canvas_id?.description ?? ""), /goal_dispatcher/);
  assert.match(String(supersedeSchema.properties?.conflict_kind?.description ?? ""), /egress_disabled_conflict/);
  assert.match(String(supersedeSchema.properties?.reason?.description ?? ""), /审计说明/);
  assert.match(String(supersedeSchema.properties?.replacement_task?.description ?? ""), /继承项目默认规则/);
  assert.match(GOAL_DISPATCHER_RESULT_CONTRACT, /supersede_blocked_task/);
  assert.match(GOAL_DISPATCHER_RESULT_CONTRACT, /三选一/);

  // 2. SupersedeBlockedTaskPayload 严格校验
  const validSupersede = SupersedeBlockedTaskPayload.safeParse({
    blocked_canvas_id: "canvas-blocked-1",
    conflict_kind: "egress_disabled_conflict",
    reason: "误冻结 allow_egress=false 导致无法拉取目标源码，项目允许出网，省略该字段重建。",
    replacement_task: {
      title: "审计目标仓库登录模块（继承项目出网）",
      content: "在继承项目出网规则后完成目标仓库登录模块安全审计。",
      dedupe_rationale: "替换因误冻结不出网而阻塞的自身派发画布",
    },
  });
  assert.equal(validSupersede.success, true);
  assert.equal(
    SupersedeBlockedTaskPayload.safeParse({
      blocked_canvas_id: "canvas-blocked-1",
      conflict_kind: "expand_project_auth",
      reason: "非法冲突类别",
      replacement_task: { title: "t", content: "c", dedupe_rationale: "d" },
    }).success,
    false,
  );
  assert.equal(
    SupersedeBlockedTaskPayload.safeParse({
      blocked_canvas_id: "canvas-blocked-1",
      conflict_kind: "egress_disabled_conflict",
      reason: "不允许未知字段",
      extra: true,
      replacement_task: { title: "t", content: "c", dedupe_rationale: "d" },
    }).success,
    false,
  );

  // 3. evaluateWaitingHumanSelfHealEligibility 全边界
  const baseDetail = {
    canvas_id: "canvas-a",
    title: "误冻结不出网任务",
    reason: "无本地源码且禁用出网",
    subject: "需要源码或出网",
    trigger_source: "goal_autodispatch",
    dispatched_by_goal_autopilot: true,
    frozen_allow_egress: false as boolean | null,
    supersede_count: 0,
    supersede_root_canvas_id: "canvas-a",
    bound_shared_asset_version_ids: [] as string[],
    has_unsettled_effects: false,
  };
  const egressEligible = evaluateWaitingHumanSelfHealEligibility({
    detail: baseDetail,
    projectAllowEgress: true,
    activeSharedAssetVersionIds: [],
  });
  assert.equal(egressEligible.self_heal_eligible, true);
  assert.equal(egressEligible.can_self_heal_egress_conflict, true);
  assert.equal(egressEligible.has_unbound_project_assets, false);
  assert.equal(egressEligible.self_heal_ineligible_reason, null);

  const projectForbidsEgress = evaluateWaitingHumanSelfHealEligibility({
    detail: baseDetail,
    projectAllowEgress: false,
    activeSharedAssetVersionIds: [],
  });
  assert.equal(projectForbidsEgress.self_heal_eligible, false);
  assert.equal(projectForbidsEgress.can_self_heal_egress_conflict, false);
  assert.equal(projectForbidsEgress.self_heal_ineligible_reason, "no_in_scope_immutable_config_conflict");

  const assetEligible = evaluateWaitingHumanSelfHealEligibility({
    detail: { ...baseDetail, frozen_allow_egress: true },
    projectAllowEgress: false,
    activeSharedAssetVersionIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
  });
  assert.equal(assetEligible.self_heal_eligible, true);
  assert.equal(assetEligible.can_self_heal_egress_conflict, false);
  assert.equal(assetEligible.has_unbound_project_assets, true);

  const manualCanvas = evaluateWaitingHumanSelfHealEligibility({
    detail: { ...baseDetail, dispatched_by_goal_autopilot: false, trigger_source: "web_ui" },
    projectAllowEgress: true,
    activeSharedAssetVersionIds: [],
  });
  assert.equal(manualCanvas.self_heal_eligible, false);
  assert.equal(manualCanvas.self_heal_ineligible_reason, "not_goal_autopilot_canvas");

  const overLimit = evaluateWaitingHumanSelfHealEligibility({
    detail: { ...baseDetail, supersede_count: MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE },
    projectAllowEgress: true,
    activeSharedAssetVersionIds: [],
  });
  assert.equal(overLimit.self_heal_eligible, false);
  assert.equal(overLimit.self_heal_ineligible_reason, "reached_supersede_limit");

  const unsettled = evaluateWaitingHumanSelfHealEligibility({
    detail: { ...baseDetail, has_unsettled_effects: true },
    projectAllowEgress: true,
    activeSharedAssetVersionIds: [],
  });
  assert.equal(unsettled.self_heal_eligible, false);
  assert.equal(unsettled.self_heal_ineligible_reason, "unsettled_external_effects");

  // 4. buildBoundedProjectSummary 输出 project_runtime_policy 与 waiting_human_tasks 自愈资格
  const fakeDb = (async () => []) as unknown as typeof import("../../db.js").sql;
  const summary = await buildBoundedProjectSummary(fakeDb, {
    projectId: "11111111-1111-4111-8111-111111111111",
    projectName: "测试自愈项目",
    projectActive: true,
    projectAllowEgress: true,
    currentRound: null,
    pastRounds: [],
    decisions: [],
    currentRoundMessages: [],
    canvasTitleById: new Map(),
    slots: {
      project_limit: 2,
      occupied_slots: 0,
      free_slots: 2,
      running_count: 0,
      waiting_human_count: 1,
      idle_count: 0,
      completed_count: 0,
      failed_count: 0,
      paused_count: 0,
      scheduled_count: 0,
    },
    classifiedCanvases: [],
    inFlightDecisionJobId: null,
    inFlightDecisionJob: null,
    latestDecisionJob: null,
    platformBlocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waitingHumanTasks: [{ canvas_id: "canvas-a", title: "误冻结不出网任务", reason: "无本地源码且禁用出网" }],
    waitingHumanDetails: [baseDetail],
    waitingHumanJobIds: ["job-a"],
    latestHumanReplyAt: null,
    latestAssetVersionAt: null,
    stateFingerprint: "fp-1",
    lastDecisionAtMs: null,
  });
  const policy = summary.project_runtime_policy as {
    allow_egress: boolean;
    default_runtime_image_key: string;
    runtime_images_preinstall_target_source: boolean;
    egress_required_image_keys: string[];
    available_runtime_images: unknown[];
    allow_egress_guidance: string;
  };
  assert.equal(policy.allow_egress, true);
  assert.equal(policy.default_runtime_image_key, "deepsonar-base");
  assert.equal(policy.runtime_images_preinstall_target_source, false);
  assert.ok(policy.egress_required_image_keys.includes("deepsonar-chrome-audit"));
  assert.ok(Array.isArray(policy.available_runtime_images));
  assert.match(policy.allow_egress_guidance, /allow_egress=true/);
  const waiting = summary.waiting_human_tasks as Array<Record<string, unknown>>;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.self_heal_eligible, true);
  assert.equal(waiting[0]?.can_self_heal_egress_conflict, true);
  assert.equal(waiting[0]?.supersede_limit, MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE);

  // 5. evaluateAutopilotGate：task_blocked + hasSelfHealCandidate=true 绕过冷却与旧休眠指纹，无候选时保持冷却/休眠
  const round = {
    id: "r-1",
    revision: 1,
    status: "active" as const,
    autopilot_enabled: true,
    max_concurrent_tasks: 2,
    sleep_state_fingerprint: "fp-same",
    consecutive_no_progress: 0,
  };
  const bypassGate = evaluateAutopilotGate({
    projectActive: true,
    round,
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: "fp-same",
    triggerSignal: "task_blocked",
    hasSelfHealCandidate: true,
    lastDecisionAtMs: 1_000,
    nowMs: 2_000,
    cooldownMs: 15_000,
  });
  assert.deepEqual(bypassGate, { action: "spawn_dispatcher", allowed_dispatch_count: 2 });

  const normalSleepGate = evaluateAutopilotGate({
    projectActive: true,
    round,
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: "fp-same",
    triggerSignal: "task_blocked",
    hasSelfHealCandidate: false,
    lastDecisionAtMs: 1_000,
    nowMs: 2_000,
    cooldownMs: 15_000,
  });
  assert.deepEqual(normalSleepGate, { action: "skip", reason: "sleep_fingerprint_unchanged" });

  const normalCooldownGate = evaluateAutopilotGate({
    projectActive: true,
    round: { ...round, sleep_state_fingerprint: null },
    platformBlocker: { active: false, cause_code: null, detail: null },
    inFlightDecisionJobId: null,
    occupiedSlots: 0,
    stateFingerprint: "fp-new",
    triggerSignal: "task_blocked",
    hasSelfHealCandidate: false,
    lastDecisionAtMs: 1_000,
    nowMs: 2_000,
    cooldownMs: 15_000,
  });
  assert.deepEqual(normalCooldownGate, { action: "skip", reason: "cooldown" });
});

test("#2004 EnterIdleSleepPayload achievement_basis 校验与多维计数核验", async () => {
  const { EnterIdleSleepPayload } = await import("@deepsonar/shared-types");
  const { computeFindingThresholdActualCount, queryProjectFindingsSummaryWithBreakdown } = await import("./findings-summary.js");

  // 1. goal_achieved 缺少 achievement_basis 必须拒绝
  assert.equal(
    EnterIdleSleepPayload.safeParse({
      reason_code: "goal_achieved",
      reason_detail: "误报已达标",
    }).success,
    false,
  );

  // 2. waiting_human / insufficient_inputs 携带 achievement_basis 必须拒绝
  for (const reason_code of ["waiting_human", "insufficient_inputs"] as const) {
    assert.equal(
      EnterIdleSleepPayload.safeParse({
        reason_code,
        reason_detail: "等待人工输入",
        achievement_basis: {
          kind: "deliverable_completed",
          completed_canvas_ids: ["canvas-1"],
        },
      }).success,
      false,
      `${reason_code} 禁止携带 achievement_basis`,
    );
    assert.equal(
      EnterIdleSleepPayload.safeParse({
        reason_code,
        reason_detail: "等待人工输入",
      }).success,
      true,
    );
  }

  // 3. finding_threshold 重复 severities / 非正 claimed_count 必须拒绝
  assert.equal(
    EnterIdleSleepPayload.safeParse({
      reason_code: "goal_achieved",
      reason_detail: "重复严重度",
      achievement_basis: {
        kind: "finding_threshold",
        scope: "project_cumulative",
        severities: ["high", "high"],
        claimed_count: 3,
      },
    }).success,
    false,
  );
  assert.equal(
    EnterIdleSleepPayload.safeParse({
      reason_code: "goal_achieved",
      reason_detail: "非正数量",
      achievement_basis: {
        kind: "finding_threshold",
        scope: "project_cumulative",
        severities: ["high"],
        claimed_count: 0,
      },
    }).success,
    false,
  );
  assert.equal(
    EnterIdleSleepPayload.safeParse({
      reason_code: "goal_achieved",
      reason_detail: "合法高危门槛依据",
      achievement_basis: {
        kind: "finding_threshold",
        scope: "project_cumulative",
        severities: ["critical", "high"],
        include_archived: false,
        claimed_count: 3,
      },
    }).success,
    true,
  );

  // 4. deliverable_completed 空列表 / 重复 canvas_id 必须拒绝
  assert.equal(
    EnterIdleSleepPayload.safeParse({
      reason_code: "goal_achieved",
      reason_detail: "空画布列表",
      achievement_basis: { kind: "deliverable_completed", completed_canvas_ids: [] },
    }).success,
    false,
  );
  assert.equal(
    EnterIdleSleepPayload.safeParse({
      reason_code: "goal_achieved",
      reason_detail: "重复画布 ID",
      achievement_basis: { kind: "deliverable_completed", completed_canvas_ids: ["c-1", "c-1"] },
    }).success,
    false,
  );

  // 5. computeFindingThresholdActualCount：活跃/归档/本轮增量交叉核算
  const fakeDb = (async () => [{
    counts: {
      confirmed_distinct_clusters: 105,
      confirmed_raw_count: 105,
      active_confirmed_distinct_clusters: 100,
      archived_confirmed_distinct_clusters: 5,
      active_confirmed_by_severity: { critical: 0, high: 3, medium: 97, low: 0, unset: 0 },
      archived_confirmed_by_severity: { critical: 0, high: 5, medium: 0, low: 0, unset: 0 },
      current_round: {
        round_id: "00000000-0000-4000-8000-000000000202",
        round_number: 2,
        round_started_at: "2026-12-30T00:00:00.000Z",
        dispatched_canvas_count: 0,
        completed_canvas_count: 0,
        active_confirmed_distinct_clusters: 0,
        active_confirmed_by_severity: { critical: 0, high: 0, medium: 0, low: 0, unset: 0 },
      },
      current_round_archived_by_severity: { critical: 0, high: 1, medium: 0, low: 0, unset: 0 },
      pending_or_verifying_count: 0,
      needs_human_count: 0,
      refuted_or_false_positive_count: 1,
      inconclusive_count: 0,
    },
    items: [],
  }]) as unknown as typeof import("../../db.js").sql;
  const breakdown = await queryProjectFindingsSummaryWithBreakdown(
    fakeDb,
    "00000000-0000-4000-8000-000000000101",
    {
      roundId: "00000000-0000-4000-8000-000000000202",
      roundNumber: 2,
      roundStartedAt: "2026-12-30T00:00:00.000Z",
    },
  );
  // 公开摘要不泄露内部归档分桶字段
  assert.equal("archived_confirmed_by_severity" in breakdown.findings_summary, false);
  assert.equal("current_round_archived_by_severity" in breakdown.findings_summary, false);
  assert.equal(
    computeFindingThresholdActualCount(breakdown, { scope: "project_cumulative", severities: ["critical", "high"], includeArchived: false }),
    3,
  );
  assert.equal(
    computeFindingThresholdActualCount(breakdown, { scope: "project_cumulative", severities: ["critical", "high"], includeArchived: true }),
    8,
  );
  assert.equal(
    computeFindingThresholdActualCount(breakdown, { scope: "current_round", severities: ["critical", "high"], includeArchived: false }),
    0,
  );
  assert.equal(
    computeFindingThresholdActualCount(breakdown, { scope: "current_round", severities: ["critical", "high"], includeArchived: true }),
    1,
  );
});

test("#2017 propose_next_tasks compose schema、去重原语池、连通门槛与冷却护栏", () => {
  const s1 = "00000000-0000-4000-8000-000000000011";
  const s2 = "00000000-0000-4000-8000-000000000012";
  const s3 = "00000000-0000-4000-8000-000000000013";
  const s4 = "00000000-0000-4000-8000-000000000014";
  const s5 = "00000000-0000-4000-8000-000000000015";
  const s6 = "00000000-0000-4000-8000-000000000016";

  // 1. ProposeNextTasksPayload compose 契约校验（单次最多 1 个 compose、2..8 条去重 UUID）
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [{ title: "普通任务", content: "内容", dedupe_rationale: "新切面", seed_finding_ids: [s1, s2] }],
      summary: "bad",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [{ title: "单种子组合", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1] }],
      summary: "bad",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [{ title: "重复种子组合", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1, s1.toUpperCase()] }],
      summary: "bad",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [
        { title: "组合1", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1, s2] },
        { title: "组合2", content: "内容", dedupe_rationale: "新切面2", kind: "compose", seed_finding_ids: [s3, s4] },
      ],
      summary: "two compose",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [
        { title: "组合1", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1, s2] },
        { title: "普通任务", content: "内容", dedupe_rationale: "新切面2", kind: "standard" },
      ],
      summary: "mixed ok",
    }).success,
    true,
  );

  // 2. 可组合原语过滤（排除 refuted/false_positive/rejected_fp/duplicate/达标/缺失严重度）
  const baseRow = (id: string, overrides: Partial<ComposablePrimitiveCandidateRow> = {}): ComposablePrimitiveCandidateRow => ({
    id,
    title: `原语 ${id}`,
    location: "acme/api:src/auth/login.ts:10",
    severity: "low",
    verify_status: "pending",
    disposition: "open",
    duplicate_of: null,
    duplicate_target_disposition: null,
    dedupe_cluster_id: null,
    canonical_finding_id: null,
    is_canonical: false,
    canvas_id: "c-1",
    created_at: "2026-12-30T01:00:00.000Z",
    ...overrides,
  });
  assert.equal(isEligibleComposablePrimitive(baseRow(s1), "high"), true);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { severity: "medium" }), "high"), true);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { severity: "high" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { severity: null }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { verify_status: "refuted" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { verify_status: "false_positive" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { disposition: "rejected_fp" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { disposition: "duplicate" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { duplicate_target_disposition: "rejected_fp" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { disposition: "resolved" }), "high"), false);

  // 3. 按聚类簇归并每簇选 1 代表，仅保留 >=2 簇同攻击面分组
  const rows: ComposablePrimitiveCandidateRow[] = [
    baseRow(s1, { dedupe_cluster_id: "cluster-a", is_canonical: false, created_at: "2026-12-30T01:00:00.000Z" }),
    baseRow(s2, { dedupe_cluster_id: "cluster-a", is_canonical: true, created_at: "2026-12-30T02:00:00.000Z" }),
    baseRow(s3, { dedupe_cluster_id: "cluster-b", severity: "medium", location: "acme/api:src/auth/reset.ts:20", created_at: "2026-12-30T03:00:00.000Z" }),
    baseRow(s4, { location: "other/repo:src/main.ts:1", created_at: "2026-12-30T04:00:00.000Z" }),
    baseRow(s5, { verify_status: "refuted", location: "other/repo:src/main.ts:2" }),
    baseRow(s6, { disposition: "duplicate", duplicate_of: s3, location: "acme/api:src/auth/reset.ts:21" }),
  ];
  const groups = buildComposablePrimitiveGroups({ rows, minVerifySeverity: "high" });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].asset_key, "acme/api");
  assert.equal(groups[0].distinct_cluster_count, 2);
  assert.deepEqual(groups[0].suggested_seed_finding_ids, [s2, s3]);
  assert.equal(groups[0].active_canvas_id, null);
  assert.equal(groups[0].cooldown_canvas_id, null);

  // 4. 连通性检查：同簇拒绝、不相关资产拒绝、多跳相邻资产放行
  assert.equal(checkSurfaceConnectedClusters([rows[0], rows[1]]).distinctClusters, 1);
  assert.equal(checkSurfaceConnectedClusters([rows[1], rows[3]]).connected, false);
  assert.equal(checkSurfaceConnectedClusters([rows[1], rows[2]]).connected, true);

  // 5. 冷却状态：无达标 confirmed 且无新原语 -> 冷却；出现新原语 -> 解除冷却；活跃画布 -> active_canvas_id
  const cooled = buildComposablePrimitiveGroups({
    rows,
    minVerifySeverity: "high",
    composeCanvases: [{
      canvas_id: "c-compose-old",
      seed_finding_ids: [s3, s2],
      created_at: "2026-12-30T05:00:00.000Z",
      active: false,
      succeeded_with_qualified_confirmed: false,
    }],
  });
  assert.equal(cooled[0].cooldown_canvas_id, "c-compose-old");
  assert.equal(
    computeComposeSeedFingerprint([s3.toUpperCase(), s2]),
    computeComposeSeedFingerprint([s2, s3]),
  );

  const uncooledByNewPrimitive = buildComposablePrimitiveGroups({
    rows: [
      ...rows,
      baseRow("00000000-0000-4000-8000-000000000017", {
        location: "acme/api:src/auth/mfa.ts:30",
        created_at: "2026-12-30T06:00:00.000Z",
      }),
    ],
    minVerifySeverity: "high",
    composeCanvases: [{
      canvas_id: "c-compose-old",
      seed_finding_ids: [s2, s3],
      created_at: "2026-12-30T05:00:00.000Z",
      active: false,
      succeeded_with_qualified_confirmed: false,
    }],
  });
  assert.equal(uncooledByNewPrimitive[0].cooldown_canvas_id, null);

  const activeBlocked = buildComposablePrimitiveGroups({
    rows,
    minVerifySeverity: "high",
    composeCanvases: [{
      canvas_id: "c-compose-active",
      seed_finding_ids: [s2, s3],
      created_at: "2026-12-30T05:00:00.000Z",
      active: true,
      succeeded_with_qualified_confirmed: false,
    }],
  });
  assert.equal(activeBlocked[0].active_canvas_id, "c-compose-active");

  // 6. 动态提示词包含 composable_primitive_groups 与 compose 规则
  const promptParts = buildGoalDispatcherPromptParts({
    goal_text: "测试组合闭环",
    allowed_dispatch_count: 2,
    project_summary: { composable_primitive_groups: groups },
  });
  assert.match(promptParts.staticPrefix.join("\n"), /composable_primitive_groups/);
  assert.match(promptParts.staticPrefix.join("\n"), /kind="compose"/);
});

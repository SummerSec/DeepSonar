/**
 * 独立验证自动触发三分法与取消/授权边界（P1-1）：
 *
 * 1. 创建任务异常退出（`failed` / `timeout` / `orphan`）且画布活跃、目标授权有效时，
 *    自动为该任务已入库且处于 `pending` 态、无活动 `verify_finding` 的 Finding 派发独立验证轮；
 * 2. 用户主动取消（`cancelled`）或画布处于暂停/自动停止/归档状态时，严禁自动派生新验证任务
 *    （仅允许操作员显式发起 `manualOverride: true` 人工 `reverify`）；
 * 3. 目标授权等内核硬依赖失效时，严禁派发验证且不新增 Job 终态，沿用既有三层状态语义：
 *    Job 保持现有终态 `failed`/`timeout`/`orphan`、Canvas 设置 `auto_stopped: true` + `hub_paused: true`
 *    + `paused_reason`、既有 Artifact/Evidence 原样保留。
 */
import type { TaskContractFeedback } from "@deepsonar/shared-types";
import { patchCanvasConvergence, rulesForProject } from "./core.js";
import type { sql } from "./db.js";
import { canvasExecutionIsPaused } from "./task-execution-control.js";
import { frozenTaskContract, taskContractPreflight } from "./task-contract-preflight.js";
import { createVerifyRound } from "./verify.js";

type Tx = typeof sql;

const ACTIVE_VERIFY_JOB_STATUSES = [
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
] as const;

export type CreatorJobTerminalStatus = "succeeded" | "failed" | "timeout" | "orphan" | "cancelled";

export const NON_CREATOR_JOB_TYPES = new Set([
  "verify_finding",
  "report",
  "hub_reason",
  "goal_dispatcher",
  "platform_status_summary",
]);

export interface CreatorVerifyTriggerPolicyInput {
  jobType: string;
  terminalStatus: CreatorJobTerminalStatus;
  isPlatformStop?: boolean;
  canvasStatus?: string | null;
  canvasTargetJson?: unknown;
}

export type CreatorVerifyTriggerDecision =
  | { allowAutoDispatch: true; reason: "creator_abnormal_exit" }
  | {
      allowAutoDispatch: false;
      reason:
        | "platform_stop"
        | "creator_job_cancelled"
        | "not_abnormal_exit"
        | "non_creator_job_type"
        | "canvas_inactive"
        | "canvas_paused"
        | "canvas_auto_stopped"
        | "canvas_hub_paused";
    };

/** 纯函数判定：根据创建任务终态原因与画布控制状态执行独立验证派发三分法。 */
export function classifyCreatorJobVerifyTriggerPolicy(
  input: CreatorVerifyTriggerPolicyInput,
): CreatorVerifyTriggerDecision {
  if (input.isPlatformStop === true) {
    return { allowAutoDispatch: false, reason: "platform_stop" };
  }
  if (input.terminalStatus === "cancelled") {
    return { allowAutoDispatch: false, reason: "creator_job_cancelled" };
  }
  if (
    input.terminalStatus !== "failed"
    && input.terminalStatus !== "timeout"
    && input.terminalStatus !== "orphan"
  ) {
    return { allowAutoDispatch: false, reason: "not_abnormal_exit" };
  }
  if (NON_CREATOR_JOB_TYPES.has(input.jobType.trim().toLowerCase())) {
    return { allowAutoDispatch: false, reason: "non_creator_job_type" };
  }
  if (!input.canvasStatus || input.canvasStatus === "archived") {
    return { allowAutoDispatch: false, reason: "canvas_inactive" };
  }
  if (canvasExecutionIsPaused(input.canvasTargetJson)) {
    return { allowAutoDispatch: false, reason: "canvas_paused" };
  }
  const targetObj = (input.canvasTargetJson && typeof input.canvasTargetJson === "object" && !Array.isArray(input.canvasTargetJson))
    ? (input.canvasTargetJson as Record<string, unknown>)
    : {};
  const conv = (targetObj.convergence && typeof targetObj.convergence === "object" && !Array.isArray(targetObj.convergence))
    ? (targetObj.convergence as Record<string, unknown>)
    : {};
  if (conv.auto_stopped === true) {
    return { allowAutoDispatch: false, reason: "canvas_auto_stopped" };
  }
  if (conv.hub_paused === true) {
    return { allowAutoDispatch: false, reason: "canvas_hub_paused" };
  }
  return { allowAutoDispatch: true, reason: "creator_abnormal_exit" };
}

/** 从冻结快照中读取允许出网标记；缺失时保守返回 false（fail closed）。 */
function readFrozenAllowEgress(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
  const s = snapshot as Record<string, unknown>;
  if (typeof s.allow_egress === "boolean") return s.allow_egress;
  const policy = s.network_policy;
  if (policy && typeof policy === "object" && !Array.isArray(policy)) {
    return (policy as Record<string, unknown>).allow_egress === true;
  }
  return false;
}

/** 将硬依赖前置阻塞归类为画布停止原因（授权类统一归一化为既有 `target_authorization_grant_invalid`）。 */
export function classifyHardDependencyPauseReason(blockers: readonly TaskContractFeedback[]): string {
  const hasAuthBlocker = blockers.some((b) =>
    typeof b.code === "string"
    && (b.code.startsWith("target_authorization") || b.code.includes("authorization_grant")),
  );
  if (hasAuthBlocker) return "target_authorization_grant_invalid";
  const firstCode = blockers.find((b) => typeof b.code === "string" && b.code.trim())?.code;
  return firstCode ? `hard_dependency_blocked:${firstCode}` : "target_authorization_grant_invalid";
}

export interface IndependentVerifyTriggerInput {
  job: {
    id: string;
    project_id: string;
    canvas_id: string | null;
    type: string;
    priority?: number | null;
    followup_depth?: number | null;
    payload_json?: unknown;
    agent_snapshot_json?: unknown;
  };
  terminalStatus: CreatorJobTerminalStatus;
  isPlatformStop?: boolean;
}

export interface IndependentVerifyTriggerResult {
  triggered: Array<{ findingId: string; verifyJobId: string; roundId: string; attempt: number }>;
  blocked_reason: string | null;
  auth_stopped: boolean;
}

export interface IndependentVerifyTriggerDeps {
  createVerifyRound?: typeof createVerifyRound;
  taskContractPreflight?: typeof taskContractPreflight;
  rulesForProject?: typeof rulesForProject;
  patchCanvasConvergence?: typeof patchCanvasConvergence;
  now?: () => Date;
}

type SavepointCapableTx = Tx & {
  savepoint?: <T>(cb: (nested: Tx) => Promise<T>) => Promise<T>;
};

async function runInOptionalSavepoint<T>(tx: SavepointCapableTx, fn: (scoped: Tx) => Promise<T>): Promise<T> {
  if (typeof tx.savepoint === "function") return tx.savepoint(fn);
  return fn(tx);
}

/**
 * 在创建任务异常退出后按三分法安全触发独立验证：
 * - 先核对画布状态与停止权威，再在存在冻结 `task_contract` 时实时核验目标授权等硬依赖；
 * - 硬依赖失效时立即将画布收口为 `hub_paused: true, auto_stopped: true` 并写入 `paused_reason`，
 *   零新验证派发、不新增 Job 终态、不改动既有 Artifact/Evidence；
 * - 单条 Finding 创建失败通过 savepoint 隔离，避免回滚创建任务终态落盘。
 */
export async function triggerIndependentVerificationAfterCreatorExit(
  tx: Tx,
  input: IndependentVerifyTriggerInput,
  deps: IndependentVerifyTriggerDeps = {},
): Promise<IndependentVerifyTriggerResult> {
  const { job, terminalStatus, isPlatformStop } = input;
  const canvasId = job.canvas_id;
  if (!canvasId) {
    return { triggered: [], blocked_reason: "canvas_inactive", auth_stopped: false };
  }
  const initialPolicy = classifyCreatorJobVerifyTriggerPolicy({
    jobType: job.type,
    terminalStatus,
    isPlatformStop,
    canvasStatus: "active",
    canvasTargetJson: null,
  });
  if (!initialPolicy.allowAutoDispatch) {
    return { triggered: [], blocked_reason: initialPolicy.reason, auth_stopped: false };
  }

  const [canvas] = await tx`
    SELECT status, target_json
    FROM canvases
    WHERE id = ${canvasId} AND project_id = ${job.project_id}`;
  const decision = classifyCreatorJobVerifyTriggerPolicy({
    jobType: job.type,
    terminalStatus,
    isPlatformStop,
    canvasStatus: canvas ? String(canvas.status ?? "") : null,
    canvasTargetJson: canvas?.target_json,
  });
  if (!decision.allowAutoDispatch) {
    return { triggered: [], blocked_reason: decision.reason, auth_stopped: false };
  }

  const pendingFindings = await tx`
    SELECT f.*
    FROM findings f
    WHERE f.project_id = ${job.project_id}
      AND f.job_id = ${job.id}
      AND f.verify_status = 'pending'
      AND NOT EXISTS (
        SELECT 1 FROM jobs vj
        WHERE vj.finding_id = f.id
          AND vj.type = 'verify_finding'
          AND vj.status = ANY(${ACTIVE_VERIFY_JOB_STATUSES as unknown as string[]})
      )
    ORDER BY f.created_at ASC, f.id ASC`;
  if (pendingFindings.length === 0) {
    return { triggered: [], blocked_reason: null, auth_stopped: false };
  }

  const snapshot = job.agent_snapshot_json;
  let contract: ReturnType<typeof frozenTaskContract>;
  let contractInvalid = false;
  try {
    contract = frozenTaskContract(snapshot);
  } catch {
    contractInvalid = true;
    contract = undefined;
  }
  if (contractInvalid) {
    const patchConvergence = deps.patchCanvasConvergence ?? patchCanvasConvergence;
    const nowFn = deps.now ?? (() => new Date());
    const pausedReason = "hard_dependency_blocked:task_contract_invalid";
    await patchConvergence(tx as unknown as Parameters<typeof patchCanvasConvergence>[0], canvasId, {
      hub_paused: true,
      auto_stopped: true,
      paused_reason: pausedReason,
      paused_at: nowFn().toISOString(),
    });
    return { triggered: [], blocked_reason: pausedReason, auth_stopped: true };
  }
  if (contract) {
    const loadRules = deps.rulesForProject ?? rulesForProject;
    const preflight = deps.taskContractPreflight ?? taskContractPreflight;
    const patchConvergence = deps.patchCanvasConvergence ?? patchCanvasConvergence;
    const nowFn = deps.now ?? (() => new Date());
    const currentRules = await loadRules(tx as unknown as Parameters<typeof rulesForProject>[0], job.project_id);
    const snapshotObj = (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot))
      ? (snapshot as Record<string, unknown>)
      : {};
    const targetAuthorization = snapshotObj.target_authorization;
    const payload = (job.payload_json && typeof job.payload_json === "object" && !Array.isArray(job.payload_json))
      ? (job.payload_json as Record<string, unknown>)
      : {};
    const principalId = targetAuthorization && typeof targetAuthorization === "object" && !Array.isArray(targetAuthorization)
      && typeof (targetAuthorization as Record<string, unknown>).principal_id === "string"
      ? ((targetAuthorization as Record<string, unknown>).principal_id as string)
      : null;
    const blockers = await preflight(
      tx as unknown as Parameters<typeof taskContractPreflight>[0],
      job.project_id,
      contract,
      readFrozenAllowEgress(snapshot) && currentRules.allowEgress,
      {
        principalId,
        content: typeof payload.content === "string" ? payload.content : undefined,
        frozenTargetAuthorization: targetAuthorization,
        requireFrozenTargetAuthorization: true,
      },
    );
    if (blockers.length > 0) {
      const pausedReason = classifyHardDependencyPauseReason(blockers);
      await patchConvergence(tx as unknown as Parameters<typeof patchCanvasConvergence>[0], canvasId, {
        hub_paused: true,
        auto_stopped: true,
        paused_reason: pausedReason,
        paused_at: nowFn().toISOString(),
      });
      return { triggered: [], blocked_reason: pausedReason, auth_stopped: true };
    }
  }

  const createRound = deps.createVerifyRound ?? createVerifyRound;
  const triggered: IndependentVerifyTriggerResult["triggered"] = [];
  for (const finding of pendingFindings) {
    const findingId = String(finding.id);
    try {
      const created = await runInOptionalSavepoint(tx as SavepointCapableTx, (scoped) =>
        createRound(scoped, {
          projectId: job.project_id,
          canvasId,
          finding: finding as Record<string, unknown>,
          parentJobId: job.id,
          followupDepth: Number(job.followup_depth ?? 0) + 1,
          priorityBase: Number(job.priority ?? 0),
          reason: "creator_abnormal_exit",
          manualOverride: false,
        }),
      );
      if (created) {
        triggered.push({
          findingId,
          verifyJobId: created.jobId,
          roundId: created.roundId,
          attempt: created.attempt,
        });
      }
    } catch (error) {
      console.error(`[verify-trigger] failed to dispatch independent verify for finding ${findingId}:`, error);
    }
  }
  return { triggered, blocked_reason: null, auth_stopped: false };
}

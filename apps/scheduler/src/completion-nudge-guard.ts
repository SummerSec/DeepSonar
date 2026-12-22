import type { CompletionNudgeDecision } from "@deepsonar/runtime-sandbox";
import type { sql } from "./db.js";
import { readCompletionRecovery } from "./domains/job-attempt/recovery.js";
import { readCompletionExecutionState } from "./domains/platform-api/completion-state.js";

type CompletionExecutionState = Awaited<ReturnType<typeof readCompletionExecutionState>>;
type CompletionRecovery = Awaited<ReturnType<typeof readCompletionRecovery>>;
type LocalTerminal = { done: unknown; human: unknown; prepared: boolean };

/**
 * 复用与 mark_job_done 同源的只读执行态及持久化 completion_recovery 状态判定是否允许催促。
 * 当阻塞为平台未决外部效果或已持久化的平台恢复态时停止催促，不放宽完成门，也不影响真正未提交
 * 或模型可修正拒绝场景下的正常催促。
 */
export function evaluateCompletionNudgeDecision(
  state: CompletionExecutionState,
  recovery: Pick<NonNullable<CompletionRecovery>, "status"> | null,
  attemptId: string,
): CompletionNudgeDecision {
  if (!attemptId.trim()) return { allowed: false, reason: "attempt_identity_missing" };
  if (state?.accepted_terminal === "human") return { allowed: false, reason: "waiting_human" };
  if (state?.accepted_terminal === "done" || state?.blocker === "completion_already_accepted"
    || recovery?.status === "completion_accepted") {
    return { allowed: false, reason: "completion_accepted" };
  }
  if (state?.blocker === "effects_require_reconciliation" || recovery?.status === "needed") {
    return { allowed: false, reason: "unknown_external_effect" };
  }
  if (recovery?.status === "stop_requested" || recovery?.status === "closed") {
    return { allowed: false, reason: "completion_recovery_stopped" };
  }
  if (!state) return { allowed: false, reason: "inactive" };
  if (state.blocker === "repair_deadline_exhausted" || state.status === "timeout") {
    return { allowed: false, reason: "timeout" };
  }
  if (state.blocker === "repair_budget_exhausted") {
    return { allowed: false, reason: "budget_exhausted" };
  }
  if (state.status === "cancelled") return { allowed: false, reason: "cancelled" };
  if (state.active_attempt_id && state.active_attempt_id !== attemptId) {
    return { allowed: false, reason: "attempt_identity_mismatch" };
  }
  return state.active_attempt_id === attemptId
    && state.status === "running"
    && state.blocker === null
    && state.allowed_actions.includes("correct_proposal")
    ? { allowed: true }
    : { allowed: false, reason: "inactive" };
}

/** Pi 与 DSH 共用的完成门催促决策回调：只读建议，不授予任何新预算、完成权或重放权。 */
export function createCompletionNudgeDecision(
  db: typeof sql,
  jobId: string,
  attemptId: string,
  localTerminal: () => LocalTerminal,
): () => Promise<CompletionNudgeDecision> {
  const local = (): CompletionNudgeDecision | undefined => {
    const state = localTerminal();
    if (state.human) return { allowed: false, reason: "waiting_human" };
    if (state.done) return { allowed: false, reason: "completion_accepted" };
    if (state.prepared) return { allowed: false, reason: "terminal_prepared" };
    return undefined;
  };
  return async () => {
    const terminal = local();
    if (terminal) return terminal;
    if (!attemptId.trim()) return { allowed: false, reason: "attempt_identity_missing" };
    const state = await readCompletionExecutionState(db, jobId);
    const recovery = await readCompletionRecovery(db, jobId, attemptId);
    // 异步读取 SQL 投影期间，本地终态回调可能已落定，必须先复核。
    return local() ?? evaluateCompletionNudgeDecision(state, recovery, attemptId);
  };
}

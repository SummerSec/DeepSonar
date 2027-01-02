import type { JobDetail, JobEvent } from "./api";
import { splitJobUnsettledEffects } from "./components/EffectReconciliationView";
import { failureReasonLabel } from "./AttemptFailure";
import { formatTime } from "./ui";

function stopReason(detail: JobDetail) {
  switch (detail.job.status) {
    case "orphan":
    case "failed": break;
    case "timeout": return "本次运行超时";
    case "cancelled": return "本次运行已取消";
    default: return null;
  }
  const attempt = detail.attempts[0];
  const outcome = attempt && "outcome_json" in attempt ? attempt.outcome_json : null;
  if (outcome && typeof outcome === "object" && "reason" in outcome) {
    if (outcome.reason === "scheduler_restart") return "调度器重启，本次运行中断";
    if (outcome.reason === "provision_timeout") return "准备运行环境超时";
  }
  if (detail.job.status === "orphan") return "本次运行失联";
  const diagnostic = detail.gateway_stream_diagnostic;
  if (diagnostic?.match_status === "matched" && diagnostic.workload === "main" && diagnostic.attempt_id === attempt?.id) {
    if (diagnostic.category === "stream_truncated") return "运行失败，末次主请求的响应提前结束";
    if (diagnostic.category === "upstream_error") return "运行失败，末次主请求收到上游报错";
  }
  const code = attempt?.failure_reason;
  if (attempt?.status === "failed" && code && code !== "other" && code !== "exception") {
    return `运行失败，${failureReasonLabel(code)}`;
  }
  return "运行失败，现有记录不足以确认具体原因";
}

function nextStep(detail: JobDetail, allowJobRetry: boolean) {
  const { job } = detail;
  const state = job.execution_state?.authority === "scheduler" && job.execution_state.status === job.status
    ? job.execution_state : null;
  const { blocking_effects, usage_awaiting_verification, projection_available } = splitJobUnsettledEffects(detail);
  if (job.status === "cancelled") return "本次执行不能继续。任务负责人可在事件中核对取消记录。";
  if (!state) return "缺少与本次运行状态一致的调度器记录，请管理员核对后再判断能否恢复。";
  if (!projection_available) {
    return "尚未取得外部效果对账投影，请管理员核对执行回执后再判断能否恢复。";
  }
  if (blocking_effects.length) {
    return "外部操作结果尚未确认。请管理员先核对执行回执，避免重复操作。";
  }
  if (state.accepted_terminal === "done" || state.allowed_actions.includes("wait_for_settlement")) {
    return "平台已收到完成回执，请等待结算。任务进度以任务总览为准。";
  }
  switch (state.blocker) {
    case "REPAIR_USAGE_PENDING":
    case "REPAIR_USAGE_UNKNOWN": return "模型用量尚未核实，由平台管理员核对已有请求的账单。";
    case "REPAIR_PAUSED": return "任务已暂停。由操作员决定是否解除暂停。";
    case "RUNTIME_CLEANUP_PENDING": return "旧运行环境尚未确认回收，请管理员核对清理结果。";
    case "repair_deadline_exhausted":
    case "REPAIR_DEADLINE_EXHAUSTED": return "修复期限已到或无法确认，请管理员核对原执行期限。";
    case "repair_budget_exhausted":
    case "REPAIR_TOKEN_EXHAUSTED":
    case "COMPLETION_REPAIR_EXHAUSTED": return "修复预算已耗尽，请任务负责人核对已保留的结果。";
    case "REPAIR_REQUESTS_EXHAUSTED": return "模型请求额度已耗尽或无法确认，请管理员核对用量。";
  }
  if (state.allowed_actions.includes("reconcile_effects") || state.blocker === "effects_require_reconciliation"
    || state.blocker === "REPAIR_EFFECT_UNRESOLVED") {
    return usage_awaiting_verification.length
      ? "模型用量待核实，请平台管理员核对账单和执行回执。"
      : "既有执行尚未结清，请管理员先核对执行回执。";
  }
  if (!state.allowed_actions.includes("request_recovery")) return "调度器尚未允许申请恢复，请管理员核对执行状态和回执。";
  return allowJobRetry
    ? "操作员可申请恢复。调度器会重新核对权限、预算和执行条件。"
    : "未确认当前账号的操作权限，请有权限的操作员核对恢复条件。";
}

// 事件按页加载，只取归属于最近一次执行的进展，不把旧执行的输出当作当前进度。
function progressText(events: JobEvent[], attemptId?: string) {
  if (!attemptId) return "缺少执行记录，无法确认最后进展。";
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== "progress" || !("attempt_id" in event) || event.attempt_id !== attemptId) continue;
    // 只指向已有事件，避免把原始日志或自由文本复制到摘要。
    return `最近可见进展 · ${formatTime(event.created_at)}，详情见本次运行的事件记录。`;
  }
  return "已加载的事件中未见本次执行的进展记录。";
}

export function JobRecoverySummary({ detail, events, allowJobRetry, taskCompletionMissing = false }: {
  detail: JobDetail; events: JobEvent[]; allowJobRetry: boolean; taskCompletionMissing?: boolean;
}) {
  if (detail.job.status === "succeeded" && taskCompletionMissing) {
    return (
      <section aria-label="恢复说明" className="space-y-1 text-sm leading-6 text-[var(--text)] [overflow-wrap:anywhere]">
        <h3 className="font-semibold">本次运行成功，任务整体交付尚无完成记录或有效报告</h3>
        <p>请任务负责人核对任务总览、既有结果与后续收尾条件。</p>
        <p className="text-xs leading-5 text-[var(--muted)]">{progressText(events, detail.attempts[0]?.id)}</p>
      </section>
    );
  }
  const reason = stopReason(detail);
  if (!reason) return null;
  return (
    <section aria-label="恢复说明" className="space-y-1 text-sm leading-6 text-[var(--text)] [overflow-wrap:anywhere]">
      <h3 className="font-semibold">{reason}</h3>
      <p>{nextStep(detail, allowJobRetry)}</p>
      <p className="text-xs leading-5 text-[var(--muted)]">{progressText(events, detail.attempts[0]?.id)}</p>
    </section>
  );
}

/**
 * #1457 / #1498：`AGENT_COMPLETION_UNOBSERVED` 的用户可见措辞必须严格复用已核验的完成诊断状态，
 * 明确区分「未观察到持久回执」「提交已被拒绝」「已接受但未结算（done 未落地）」与「状态不可核验（unknown）」，
 * 不把四者混成同一种失败，也不凭空推定从未提交或已成功。纯函数、无依赖，便于本地单测。
 */
export type CompletionDiagnosticState =
  | "no_durable_receipt_observed"
  | "rejected"
  | "accepted_awaiting_settlement"
  | "done_event_persisted"
  | "unknown";

export interface CompletionHostRejectionSummary {
  operation: string | null;
  code: string | null;
  gateBlockers?: readonly string[];
}

export interface CompletionUnobservedInput {
  jobId: string;
  attemptId: string;
  diagnostic: string;
  /** 来自 readCompletionFailureDiagnostic 的已核验状态；缺省时按传入的已核验回执推断。 */
  completionState?: CompletionDiagnosticState;
  /** 已核验的接受回执（persisted_deferred）；无已核验接受回执时为 null。 */
  acceptedReceiptEventId: string | null;
  /** 已核验的拒绝回执（rejected）；无已核验拒绝回执时为 null。 */
  rejectedReceiptEventId?: string | null;
  /** 已核验拒绝回执中的受控错误码（已脱敏）。 */
  rejectionCode?: string | null;
  /** 结束前最近一次被宿主拒绝的控制操作摘要（已脱敏，不含业务自由文本，#1624）。 */
  lastHostRejection?: CompletionHostRejectionSummary | null;
}

export function completionUnobservedMessage(input: CompletionUnobservedInput): string {
  const head = `job=${input.jobId} attempt=${input.attemptId} diagnostic=${input.diagnostic}`;
  const state = input.completionState;
  if (state === "done_event_persisted" && input.acceptedReceiptEventId) {
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执并记录 done 事件，但执行器未观察到完成信号。 ${head}`
      + ` completion_state=done_event_persisted receipt_event=${input.acceptedReceiptEventId}。`
      + "读取该回执并核对 Job 持久终态；不得更换 key 重放或重置额度。";
  }
  if (state === "accepted_awaiting_settlement" || (!state && input.acceptedReceiptEventId)) {
    const receiptSuffix = input.acceptedReceiptEventId ? ` receipt_event=${input.acceptedReceiptEventId}` : "";
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执，但未观察到 done 事件落地。 ${head}`
      + ` completion_state=accepted_awaiting_settlement${receiptSuffix}。`
      + "读取该回执，核对 commit 阶段是否被调用、done 事件是否写入以及 Job 持久终态；不得更换 key 重放或重置额度。";
  }
  const hostRejection = input.lastHostRejection;
  const hostOp = hostRejection?.operation ?? null;
  const hostCode = hostRejection?.code ?? null;
  const gateBlockers = (hostRejection?.gateBlockers ?? []).filter((item) => /^[a-z0-9_]{1,48}$/.test(item));
  const hostRejectionSuffix = hostOp && hostCode
    ? ` last_host_rejection=${hostOp}:${hostCode}${gateBlockers.length ? ` gate_blockers=${gateBlockers.join(",")}` : ""}`
    : "";
  const hostRejectionHint = hostOp && hostCode
    ? `结束前最后一次宿主拒绝来自 ${hostOp}（${hostCode}${gateBlockers.length ? `，收口门阻塞：${gateBlockers.join(", ")}` : ""}）。`
    : "";
  if (state === "rejected" || (!state && input.rejectedReceiptEventId)) {
    const receiptSuffix = input.rejectedReceiptEventId ? ` receipt_event=${input.rejectedReceiptEventId}` : "";
    const rejectionSuffix = input.rejectionCode ? ` rejection_code=${input.rejectionCode}` : "";
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已收到完成提交但已拒绝。 ${head}`
      + ` completion_state=rejected${receiptSuffix}${rejectionSuffix}${hostRejectionSuffix}。`
      + `${hostRejectionHint}检查原完成回执中的拒绝原因和 Job 证据，确认是否满足完成门条件；不得更换 key 重放或重置额度。`;
  }
  if (state === "unknown") {
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 未能核验完成回执状态（无法证明未提交，也不能推定已接受或成功）。 ${head}`
      + " completion_state=unknown。"
      + "检查原完成回执和 Job 证据，先核实持久化状态；不得更换 key 重放或重置额度。";
  }
  const stateSuffix = state === "no_durable_receipt_observed"
    ? " completion_state=no_durable_receipt_observed（仅表示未观察到持久完成回执，不等于证明从未尝试提交）"
    : "";
  return `AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交。 ${head}${stateSuffix}${hostRejectionSuffix}。`
    + `${hostRejectionHint}检查原完成回执和 Job 证据，确认完成请求是否提交及拒绝原因。不得更换 key 重放或重置额度。`;
}

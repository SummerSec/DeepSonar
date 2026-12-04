/**
 * #1457：`AGENT_COMPLETION_UNOBSERVED` 的措辞必须区分「没有回执」与「回执已接受但 commit 未落地」，
 * 否则现场会把两种情况当成同一种失败。纯函数、无依赖，便于本地单测。
 */
export interface CompletionUnobservedInput {
  jobId: string;
  attemptId: string;
  diagnostic: string;
  /** 已接受的 mark_job_done 回执（persisted_deferred）；无回执时为 null。 */
  acceptedReceiptEventId: string | null;
}

export function completionUnobservedMessage(input: CompletionUnobservedInput): string {
  const head = `job=${input.jobId} attempt=${input.attemptId} diagnostic=${input.diagnostic}`;
  if (input.acceptedReceiptEventId) {
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执，但未观察到 done 事件落地。 ${head}`
      + ` receipt_event=${input.acceptedReceiptEventId}。`
      + "读取该回执，核对 commit 阶段是否被调用、done 事件是否写入以及 Job 持久终态；不得更换 key 重放或重置额度。";
  }
  return `AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交。 ${head}。`
    + "检查原完成回执和 Job 证据，确认完成请求是否提交及拒绝原因。不得更换 key 重放或重置额度。";
}

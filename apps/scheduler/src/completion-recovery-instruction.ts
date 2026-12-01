import { CompletionRecoveryGrant, type CompletionRecoveryDecision } from "@deepsonar/shared-types";

/**
 * #1326：完成恢复（completion recovery）的冻结授权必须由宿主注入到定向恢复 Hub 的初始输入，
 * 否则 Agent 只能看到普通 Hub 提示，拿不到 submit_hub_decision.recovery 需要的字段，
 * 提交普通 intents 会被 recovery_not_authorized 永久拒绝。
 */
/** 渲染本轮 Hub 初始输入追加段；半个或不唯一的授权一律不出可提交字段，只要求人工核对。 */
export function completionRecoveryInstruction(
  refs: unknown,
  binding: { project_id?: string; canvas_id?: string } | undefined,
): string {
  const parsed = Array.isArray(refs) && refs.length === 1 ? CompletionRecoveryGrant.safeParse(refs[0]) : null;
  const grant = parsed?.success ? parsed.data : null;
  if (!grant || !binding?.project_id || !binding?.canvas_id?.trim()
    || grant.project_id !== binding.project_id || grant.canvas_id !== binding.canvas_id) {
    return `

本轮由 **完成恢复（completion recovery）** 定向唤醒触发，但宿主没有唯一、完整且与本项目及 Canvas 匹配的冻结授权。不得推断、补齐或编造恢复目标：直接 request_human 请人工核对派发记录。不要用 intents 或 complete 代替恢复。`;
  }
  const recovery: CompletionRecoveryDecision = {
    recovery_ref: grant.recovery_ref,
    target_job_id: grant.target_job_id,
    target_attempt_id: grant.target_attempt_id,
    expected_recovery_revision: grant.recovery_revision,
    expected_evidence_sha256: grant.evidence_sha256,
    action: "reconcile_effects",
    reason: "请求 Scheduler 用已有宿主证据对账未知效果。",
  };
  return `

本轮由 **完成恢复（completion recovery）** 定向唤醒触发。以下是 submit_hub_decision 的参数示例，五个引用字段来自宿主冻结授权：

\`\`\`json
${JSON.stringify({ recovery }, null, 2)}
\`\`\`

1. 提交时逐字保留 recovery_ref、target_job_id、target_attempt_id、expected_recovery_revision、expected_evidence_sha256；按本轮情况选择 action，并填写去除首尾空白后为 1–500 字符的 reason，说明选择依据。不得添加其它字段或自造对账证据。
2. reconcile_effects 请求 Scheduler 用已有宿主证据对账；stop 请求既有生命周期停止；仅收到 recovery_stale 后用原冻结字段提交 release_stale 并正常结束当前 Hub。release_stale 不对账、不停止目标、不清除 unknown，也不取得新授权。
3. recovery 与 complete、intents、payload_file、plan_basis 互斥。普通 intents 会被 recovery_not_authorized 拒绝。不得重放外部效果、扩大预算或把 pending 当成未执行；无法确认时 request_human 说明缺少什么。

提示仅用于构造提案。服务端仍校验冻结授权、项目及 Canvas 绑定、目标 Job/Attempt、revision、证据哈希和有效期。`;
}

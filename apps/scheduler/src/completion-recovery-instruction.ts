/**
 * #1326：完成恢复（completion recovery）的冻结授权必须由宿主注入到定向恢复 Hub 的初始输入，
 * 否则 Agent 只能看到普通 Hub 提示，拿不到 submit_hub_decision.recovery 需要的字段，
 * 提交普通 intents 会被 recovery_not_authorized 永久拒绝。
 */
export interface CompletionRecoveryGrantView {
  recovery_ref: string;
  target_job_id: string;
  target_attempt_id: string;
  recovery_revision: number;
  evidence_sha256: string;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function viewOf(value: unknown): CompletionRecoveryGrantView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const recovery_ref = text(record.recovery_ref);
  const target_job_id = text(record.target_job_id);
  const target_attempt_id = text(record.target_attempt_id);
  const evidence_sha256 = text(record.evidence_sha256);
  const recovery_revision = typeof record.recovery_revision === "number" && Number.isSafeInteger(record.recovery_revision)
    ? record.recovery_revision
    : null;
  if (!recovery_ref || !target_job_id || !target_attempt_id || !evidence_sha256 || recovery_revision === null) return null;
  return { recovery_ref, target_job_id, target_attempt_id, recovery_revision, evidence_sha256 };
}

/** 渲染本轮 Hub 初始输入追加段；半个或不唯一的授权一律不出可提交字段，只要求人工核对。 */
export function completionRecoveryInstruction(refs: unknown): string {
  const list = Array.isArray(refs) ? refs : [];
  const grant = list.length === 1 ? viewOf(list[0]) : null;
  if (!grant) {
    return `

本轮由 **完成恢复（completion recovery）** 定向唤醒触发，但宿主没有可用的冻结授权（数量不为 1 或字段不完整）。你不得推断、补齐或编造恢复目标：直接 request_human 说明缺少冻结授权，请人工核对派发记录。不要用 intents 或 complete 代替恢复。`;
  }
  const fields = { ...grant, action: "reconcile_effects" as const };
  return `

本轮由 **完成恢复（completion recovery）** 定向唤醒触发。平台已为这个 Hub 冻结一份恢复授权，字段由宿主注入（不是让你推断的内容）：

${JSON.stringify(fields, null, 2)}

你只能：
1. 通过 submit_hub_decision 的 recovery 字段提交，上面六个字段逐字照抄（action 只接受 reconcile_effects）；不得改写、补齐或推测任何 id、revision 或证据哈希；
2. 提交普通 intents 会被 recovery_not_authorized 永久拒绝，不要用 intents 代替恢复；recovery 与 complete、intents、payload_file、plan_basis 互斥；
3. 恢复只做对账：不重放外部效果、不扩大预算、不把 pending 当作未执行；无法确认时 request_human 说明缺少什么。`;
}

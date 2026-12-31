/**
 * 重试前的删除保留判定（#1236）。
 *
 * 清空重试要删掉旧 Job，而 `device_leases.job_id` 是到 `jobs` 的非空外键且没有级联 ——
 * 设备使用历史一删就违反外键，硬删又会丢掉审计。所以「被设备租约历史挡住」和
 * 「被知识/治理记录挡住」必须能被调用方区分开，并用不同的错误码与引导返回。
 */

const RETENTION_GROUPS = [
  { kind: "knowledge", label: "知识治理记录", keys: ["work", "versions", "proposals", "assignments", "evaluations", "receipts"] },
  { kind: "continuation_budget", label: "续做预算记录", keys: ["continuation_budget_chain"] },
  { kind: "device_lease", label: "设备使用历史", keys: ["device_leases"] },
  { kind: "quality_observation", label: "质量观测记录", keys: ["quality_observations"] },
  { kind: "external_duplicate", label: "其他任务的重复处置记录", keys: ["external_duplicates"] },
  { kind: "external_reference", label: "其他任务的执行或报告引用", keys: ["external_jobs", "external_reports"] },
  { kind: "workspace_snapshot", label: "工作区快照", keys: ["workspace_snapshots"] },
] as const;

export type RetainedKind = typeof RETENTION_GROUPS[number]["kind"];
export const retainedKinds = RETENTION_GROUPS.map(group => group.kind);

export type RetryRetentionVerdict =
  | { blocked: false; retained: Record<string, number> }
  | { blocked: true; retained: Record<string, number>; kinds: RetainedKind[];
      code: "TASK_DELETE_KNOWLEDGE_RETAINED"; reason: "device_history" | "governance_records" };

/**
 * 只被设备租约历史挡住时给出专门的码与引导：让用户知道不是「记录不能删」这么笼统，
 * 而是设备使用记录必须原样保留，因此要么保留该任务继续，要么另建任务。
 */
export function classifyRetryRetention(retained: Record<string, number>): RetryRetentionVerdict {
  const kinds = RETENTION_GROUPS.filter(group => group.keys.some(key => retained[key] > 0)).map(group => group.kind);
  if (kinds.length === 0) return { blocked: false, retained };
  return {
    blocked: true,
    retained,
    kinds,
    // 顶层错误码保持既有 TASK_DELETE_KNOWLEDGE_RETAINED（现有调用方只认它），
    // 需要分支的客户端读 retained_kinds；设备历史单独一个原因码放在 details 里。
    code: "TASK_DELETE_KNOWLEDGE_RETAINED",
    reason: kinds.length === 1 && kinds[0] === "device_lease" ? "device_history" : "governance_records",
  };
}

/** 面向用户的引导；设备历史与知识记录的可行动作不同，不能复读同一句话。 */
export function retryRetentionGuidance(verdict: Extract<RetryRetentionVerdict, { blocked: true }>, action: "delete" | "retry" = "retry"): { error: string; next_action: string } {
  const labels = RETENTION_GROUPS.filter(group => verdict.kinds.includes(group.kind)).map(group => group.label).join("、");
  if (action === "delete") {
    return { error: `该任务需要保留${labels}，无法永久删除。`, next_action: "请保留原任务，或将任务归档。" };
  }
  if (verdict.reason === "device_history") {
    return {
      error: "该任务需要保留设备使用记录，无法清空重试。",
      next_action: "任务本来支持继续时可用「继续此任务」；如需从零开始，请通过「下达任务」另建新任务。",
    };
  }
  return {
    error: `该任务需要保留${labels}，无法清空重试。`,
    next_action: "请保留原任务，通过「下达任务」按原目标新建任务。",
  };
}

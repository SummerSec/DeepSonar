/**
 * #1321：知识版本的只读使用统计（阅读数 / 采纳数）。
 *
 * 阅读 = 本项目自己的 `project_knowledge_usages` 记录数（消费方的行不计入）；
 * 采纳 = 其中 `feedback_json.adopted = true` 的记录数——采纳必须由 Agent 显式声明，
 * 不能用「读过」「任务成功」反推。这里只做投影，不写库、不改状态。
 */
export type VersionUsage = { reads: number; adoptions: number };

export const EMPTY_VERSION_USAGE: VersionUsage = { reads: 0, adoptions: 0 };

/** 把聚合行折叠成 map；非法 id 丢弃，计数按下界 0 与整数收敛，绝不产生负数或 NaN。 */
export function versionUsageFromRows(
  rows: ReadonlyArray<{ version_id: unknown; reads: unknown; adoptions: unknown }>,
): Map<string, VersionUsage> {
  const usage = new Map<string, VersionUsage>();
  for (const row of rows) {
    const id = typeof row.version_id === "string" && row.version_id.length > 0 ? row.version_id : null;
    if (!id) continue;
    const reads = boundedCount(row.reads);
    const adoptions = Math.min(boundedCount(row.adoptions), reads);
    usage.set(id, { reads, adoptions });
  }
  return usage;
}

function boundedCount(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

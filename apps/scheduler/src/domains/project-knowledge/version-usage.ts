/**
 * #1321：知识版本的只读使用统计（阅读数 / 采纳数）。
 *
 * - reads：本项目自己的 `project_knowledge_usages` 记录数（消费方的行不计）；
 * - hits：本项目在这条精确版本上真实返回过页面的搜索命中次数（#1321 搜索命中记账），
 *   与 reads/adoptions 分列——命中不是阅读，也不是采纳；分页只记当页返回项；
 * - adoptions：其中「确认采纳」的记录数——与下架统计同源：`feedback_json.adopted` 必须是
 *   布尔 true（JSON 字符串 `"true"` 不算），且 `evidence_refs` 是非空数组。采纳不能由
 *   「读过」或「任务成功」反推。
 *
 * 统计是投影，不写库、不改状态。读取失败时用 `available: false` 表达「统计不可用」，
 * 而不是把失败报成「0 次使用」——两者对读者的含义完全不同。
 */
export type VersionUsage = {
  available: boolean;
  reads: number | null;
  adoptions: number | null;
  hits: number | null;
};

/** 统计可用且确实为零次使用。 */
export const EMPTY_VERSION_USAGE: VersionUsage = { available: true, reads: 0, adoptions: 0, hits: 0 };

/** 统计读取失败：计数未知，不是零。 */
export const UNAVAILABLE_VERSION_USAGE: VersionUsage = { available: false, reads: null, adoptions: null, hits: null };

/** 把聚合行折叠成 map；非法 id 丢弃，计数按下界 0 与整数收敛，采纳数不超过阅读数。 */
export function versionUsageFromRows(
  rows: ReadonlyArray<{ version_id: unknown; reads: unknown; adoptions: unknown; hits?: unknown }>,
): Map<string, VersionUsage> {
  const usage = new Map<string, VersionUsage>();
  for (const row of rows) {
    const id = typeof row.version_id === "string" && row.version_id.length > 0 ? row.version_id : null;
    if (!id) continue;
    const reads = boundedCount(row.reads);
    const adoptions = Math.min(boundedCount(row.adoptions), reads);
    usage.set(id, { available: true, reads, adoptions, hits: boundedCount(row.hits) });
  }
  return usage;
}

function boundedCount(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

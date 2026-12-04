import type { sql } from "../../db.js";

// #1321：搜索命中记账。只记「本次实际返回给调用方」的那一页条目，按精确版本归属
// （item_id + version_id + version）。命中不是读取、不是采纳，也不延长闲置期，
// 所以单独成表，不写 project_knowledge_usages。
// 查询原文不落库：只存 canonical 绑定的 sha256（含 catalog hash、query、kind、keywords 与可信环境）。

export interface SearchHitEntry {
  item_id: string;
  owner_project_id: string;
  version_id: string;
  version: number;
  kind: string;
}

export interface SearchHitContext {
  projectId: string;
  jobId: string;
  attemptId: string;
  querySha256: string;
  pageOffset: number;
}

export interface SearchHitRow {
  itemId: string;
  ownerProjectId: string;
  versionId: string;
  version: number;
  kind: string;
  pageOffset: number;
  ordinal: number;
}

/** 只按返回页的条目生成记账行，序号是页内位置；版本取实际返回的精确版本。 */
export function searchHitRows(entries: readonly SearchHitEntry[], pageOffset: number): SearchHitRow[] {
  return entries.map((entry, index) => ({
    itemId: entry.item_id,
    ownerProjectId: entry.owner_project_id,
    versionId: entry.version_id,
    version: entry.version,
    kind: entry.kind,
    pageOffset,
    ordinal: index,
  }));
}

/** 写入命中记账。同一 Attempt 内重试同一查询由 UNIQUE(job_id, attempt_id, query_sha256, version_id) 去重。 */
export async function recordSearchHits(
  db: typeof sql,
  context: SearchHitContext,
  entries: readonly SearchHitEntry[],
): Promise<number> {
  let written = 0;
  for (const row of searchHitRows(entries, context.pageOffset)) {
    const result = await db`
      INSERT INTO project_knowledge_search_hits
        (project_id, owner_project_id, job_id, attempt_id, item_id, version_id, version, kind, page_offset, ordinal, query_sha256)
      VALUES (${context.projectId}, ${row.ownerProjectId}, ${context.jobId}, ${context.attemptId},
        ${row.itemId}, ${row.versionId}, ${row.version}, ${row.kind}, ${row.pageOffset}, ${row.ordinal}, ${context.querySha256})
      ON CONFLICT (job_id, attempt_id, query_sha256, version_id) DO NOTHING
      RETURNING id`;
    written += result.length;
  }
  return written;
}

import { api, type FactSummary } from "../api";
import { FACT_FILTER_KEYS, updateFactPageQuery } from "../fact-page-state";
import { clearFindingQuery, updateFindingQuery } from "../finding-query-state";
import { PENDING_FINDING_STATUSES } from "./task-outcome";
import { writeTaskWorkbenchView } from "./task-workbench-tabs";
import type { OverviewStatKind } from "./TaskOverview";

/**
 * 拉取任务全量 Facts 索引（独立于 Facts 页的 URL 筛选与 50 条分页），
 * 让总览计数、冲突判定与报告过时检查始终以任务级全集为准。
 */
export async function loadFactIndex(canvasId: string): Promise<FactSummary[]> {
  const rows: FactSummary[] = [];
  const seenCursors = new Set<string>();
  let after: string | null = null;
  for (let pageNumber = 0; pageNumber < 80; pageNumber += 1) {
    const page = await api.factsPage(canvasId, { after, limit: 50 });
    rows.push(...page.items);
    if (!page.has_more || !page.next_cursor) return rows;
    if (seenCursors.has(page.next_cursor)) throw new Error("Fact 索引游标没有前进");
    seenCursors.add(page.next_cursor);
    after = page.next_cursor;
  }
  throw new Error("Fact 索引超过 4000 条安全上限");
}

/**
 * 从总览统计卡钻取到对应视图，并清理该视图上的残留筛选参数，
 * 避免上次留在 URL 的 severity/profile 或 evidence_kind/finding_id/job_id 导致空列表。
 */
export function buildOverviewStatSearchParams(
  searchParams: URLSearchParams,
  kind: OverviewStatKind,
): URLSearchParams {
  if (kind === "confirmed" || kind === "pending") {
    const cleared = clearFindingQuery(writeTaskWorkbenchView(searchParams, "findings"));
    return updateFindingQuery(
      cleared,
      "verify",
      kind === "confirmed" ? ["confirmed"] : [...PENDING_FINDING_STATUSES],
    );
  }
  let next = writeTaskWorkbenchView(searchParams, "facts");
  for (const key of FACT_FILTER_KEYS) {
    next = updateFactPageQuery(next, key, []);
  }
  return updateFactPageQuery(next, "verification_status", ["needs_human"]);
}

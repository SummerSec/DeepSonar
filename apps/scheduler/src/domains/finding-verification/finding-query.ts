import { parseListTimeRange, type ListTimeRange } from "../../list-time-range.js";
import { sql } from "../../db.js";
import type { SeverityRank } from "../../core.js";
import {
  DISMISSED_DISPOSITIONS,
  DISMISSED_VERIFY_STATUSES,
  FINDING_ATTENTION_SCOPES,
  type FindingAttentionScope,
} from "../../finding-state-matrix.js";
import { QueryParameterError } from "../../pagination.js";
import { isUuid } from "../../project-scope.js";
import {
  belowThresholdFindingSql,
  belowThresholdForSeveritySql,
  defaultHumanAttentionFindingSql,
  defaultHumanAttentionForSeveritySql,
  dismissedOrArchivedFindingSql,
  meetsMinVerifySeveritySql,
  meetsProjectMinVerifySeveritySql,
} from "./attention-scope.js";

const FILTER_KEYS = ["project_id", "canvas_id", "severity", "profile", "category", "verify_status", "disposition", "fingerprint"] as const;
type FilterKey = typeof FILTER_KEYS[number];
export type FindingQuery = Record<FilterKey, string[] | null> & {
  q: string | null;
  range?: ListTimeRange;
  group?: "fingerprint";
  attention_scope?: FindingAttentionScope;
};

/** OR within a dimension, AND across dimensions. Search is a literal substring. */
export function parseFindingQuery(query: Record<string, unknown>, endpoint: "list" | "summary" = "summary"): FindingQuery {
  const result = {} as FindingQuery;
  for (const key of FILTER_KEYS) {
    const raw = query[key];
    if (raw === undefined || raw === null || raw === "") { result[key] = null; continue; }
    if (typeof raw !== "string" || raw.length > 4000) throw new QueryParameterError(key);
    const values = [...new Set(raw.split(",").map((value) => value.trim()))];
    if (values.length > 100 || values.some((value) => !value || value.length > 200)) throw new QueryParameterError(key);
    if ((key === "project_id" || key === "canvas_id") && values.some((value) => !isUuid(value))) throw new QueryParameterError(key);
    result[key] = values;
  }
  if (query.q !== undefined && (typeof query.q !== "string" || query.q.length > 200)) throw new QueryParameterError("q");
  const text = typeof query.q === "string" ? query.q.trim() : "";
  result.q = text ? `%${text.replace(/[\\%_]/g, "\\$&")}%` : null;
  result.range = parseListTimeRange(query);
  if (query.group !== undefined && query.group !== null && query.group !== "") {
    if (endpoint !== "list" || query.group !== "fingerprint") throw new QueryParameterError("group");
    result.group = query.group;
  }
  const rawScope = query.attention_scope;
  if (rawScope !== undefined && rawScope !== null && rawScope !== "") {
    if (typeof rawScope !== "string" || !(FINDING_ATTENTION_SCOPES as readonly string[]).includes(rawScope)) {
      throw new QueryParameterError("attention_scope");
    }
    result.attention_scope = rawScope as FindingAttentionScope;
  }
  return result;
}

function explicitDismissedFilter(query: FindingQuery): boolean {
  const verifyExplicit = Boolean(
    query.verify_status?.some((value) => (DISMISSED_VERIFY_STATUSES as readonly string[]).includes(value)),
  );
  const dispositionExplicit = Boolean(
    query.disposition?.some((value) => (DISMISSED_DISPOSITIONS as readonly string[]).includes(value)),
  );
  return verifyExplicit || dispositionExplicit;
}

function attentionPredicateSql(
  query: FindingQuery,
  options?: { globalMinSeverity?: SeverityRank; projectMinSeverity?: SeverityRank },
) {
  const useSingle = options?.projectMinSeverity !== undefined;
  const projectMin = options?.projectMinSeverity;
  const globalMin = options?.globalMinSeverity;
  if (!useSingle && !globalMin) return sql`TRUE`;

  if (query.attention_scope === "all") return sql`TRUE`;
  if (query.attention_scope === "excluded_or_archived") return dismissedOrArchivedFindingSql("f");
  if (query.attention_scope === "below_threshold") {
    return useSingle
      ? belowThresholdForSeveritySql(projectMin!, "f")
      : belowThresholdFindingSql(globalMin!, "f", "p");
  }
  if (query.attention_scope === "default") {
    return useSingle
      ? defaultHumanAttentionForSeveritySql(projectMin!, "f")
      : defaultHumanAttentionFindingSql(globalMin!, "f", "p");
  }

  // 未显式指定 attention_scope 时，尊重用户显式筛选（fingerprint / severity / 已驳回 / 已归档 / 确认误报）。
  if (query.fingerprint && query.fingerprint.length > 0) return sql`TRUE`;
  const parts = [];
  if (!explicitDismissedFilter(query)) {
    parts.push(sql`NOT ${dismissedOrArchivedFindingSql("f")}`);
  }
  if (!query.severity || query.severity.length === 0) {
    parts.push(
      useSingle
        ? meetsMinVerifySeveritySql(projectMin!, "f")
        : meetsProjectMinVerifySeveritySql(globalMin!, "f", "p"),
    );
  }
  if (parts.length === 0) return sql`TRUE`;
  if (parts.length === 1) return parts[0]!;
  return sql`(${parts[0]!} AND ${parts[1]!})`;
}

/** Both callers join the same authorized source chain before aggregation/paging. */
export function findingQueryPredicate(
  query: FindingQuery,
  options?: { globalMinSeverity?: SeverityRank; projectMinSeverity?: SeverityRank },
) {
  return sql`
    (${query.project_id}::uuid[] IS NULL OR f.project_id = ANY(${query.project_id}::uuid[]))
    AND (${query.canvas_id}::text[] IS NULL OR j.canvas_id = ANY(${query.canvas_id}::text[]))
    AND (${query.severity}::text[] IS NULL OR COALESCE(NULLIF(f.severity, ''), 'unset') = ANY(${query.severity}::text[]))
    AND (${query.profile}::text[] IS NULL OR f.profile = ANY(${query.profile}::text[]))
    AND (${query.category}::text[] IS NULL OR f.category = ANY(${query.category}::text[]))
    AND (${query.verify_status}::text[] IS NULL OR f.verify_status = ANY(${query.verify_status}::text[]))
    AND (${query.disposition}::text[] IS NULL OR f.disposition = ANY(${query.disposition}::text[]))
    AND (${query.fingerprint}::text[] IS NULL OR f.fingerprint = ANY(${query.fingerprint}::text[]))
    ${query.range ? sql`AND f.created_at >= ${query.range.from}::timestamptz AND f.created_at < ${query.range.before}::timestamptz` : sql``}
    AND (${query.q}::text IS NULL OR f.title ILIKE ${query.q} OR f.location ILIKE ${query.q}
      OR f.summary ILIKE ${query.q} OR f.fingerprint ILIKE ${query.q})
    AND ${attentionPredicateSql(query, options)}`;
}

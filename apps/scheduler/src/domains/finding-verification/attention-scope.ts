import { globalRules, SEVERITY_RANK, type SeverityRank } from "../../core.js";
import { sql } from "../../db.js";
import type { SqlExecutor } from "../../db-types.js";

/**
 * 人类默认关注口径 SQL 片段构造器（#2011 阶段 1）。
 * 与 @deepsonar/shared-types 的 classifyFindingAttentionBucket 保持单一语义：
 * - excluded_or_archived：verify_status IN ('refuted', 'false_positive')
 *   OR COALESCE(disposition, 'open') IN ('archived', 'rejected_fp')
 * - below_threshold：非 excluded_or_archived 且严重度低于所属项目有效 minVerifySeverity
 *   （缺失/空串/未知严重度保守视为达标，与自动验证语义一致）
 * - default：非 excluded_or_archived 且达到所属项目有效 minVerifySeverity
 */

export async function effectiveGlobalMinVerifySeverity(
  db: typeof sql | SqlExecutor = sql,
): Promise<SeverityRank> {
  // SAFETY: globalRules 仅执行单条 SELECT rules_json 查询，compatible with SqlExecutor.
  return (await globalRules(db as typeof sql)).minVerifySeverity;
}

export function severityRankIndex(severity: SeverityRank): number {
  const index = SEVERITY_RANK.indexOf(severity);
  return index >= 0 ? index : 2;
}

const SQL_IDENT_RE = /^[a-z_][a-z0-9_]*$/i;

function assertSqlAlias(alias: string, label: string): string {
  if (!SQL_IDENT_RE.test(alias)) {
    throw new Error(`Invalid SQL alias for ${label}: ${alias}`);
  }
  return alias;
}

function severityExprSql(findingAlias: string) {
  const alias = assertSqlAlias(findingAlias, "finding");
  return sql`LOWER(COALESCE(${sql.unsafe(alias)}.severity, ''))`;
}

/** 严重度秩映射：critical=0 < high=1 < medium=2 < low=3 < info=4；缺失/未知=-1（保守达标）。 */
export function findingSeverityRankSql(findingAlias = "f") {
  const expr = severityExprSql(findingAlias);
  return sql`CASE ${expr}
    WHEN 'critical' THEN 0
    WHEN 'high' THEN 1
    WHEN 'medium' THEN 2
    WHEN 'low' THEN 3
    WHEN 'info' THEN 4
    ELSE -1
  END`;
}

/** 项目级 minVerifySeverity 秩：projects.config_json->'rules'->>'minVerifySeverity' > globalMin。 */
export function projectThresholdRankSql(globalMin: SeverityRank, projectAlias = "p") {
  const alias = assertSqlAlias(projectAlias, "project");
  const fallbackRank = severityRankIndex(globalMin);
  return sql`CASE LOWER(COALESCE(${sql.unsafe(alias)}.config_json->'rules'->>'minVerifySeverity', ''))
    WHEN 'critical' THEN 0
    WHEN 'high' THEN 1
    WHEN 'medium' THEN 2
    WHEN 'low' THEN 3
    WHEN 'info' THEN 4
    ELSE ${fallbackRank}::int
  END`;
}

/** 被驳回（refuted/false_positive）、归档（archived）或确认误报（rejected_fp）。 */
export function dismissedOrArchivedFindingSql(findingAlias = "f") {
  const alias = assertSqlAlias(findingAlias, "finding");
  return sql`(
    COALESCE(${sql.unsafe(alias)}.verify_status, 'pending') IN ('refuted', 'false_positive')
    OR COALESCE(${sql.unsafe(alias)}.disposition, 'open') IN ('archived', 'rejected_fp')
  )`;
}

/** 单项目已知有效 minVerifySeverity 时的达标判定（免 JSONB 读取）。 */
export function meetsMinVerifySeveritySql(minSeverity: SeverityRank, findingAlias = "f") {
  const thresholdRank = severityRankIndex(minSeverity);
  return sql`(${findingSeverityRankSql(findingAlias)} <= ${thresholdRank}::int)`;
}

/** 跨项目全局查询时按所属项目有效 minVerifySeverity 判定达标。 */
export function meetsProjectMinVerifySeveritySql(
  globalMin: SeverityRank,
  findingAlias = "f",
  projectAlias = "p",
) {
  return sql`(${findingSeverityRankSql(findingAlias)} <= ${projectThresholdRankSql(globalMin, projectAlias)})`;
}

/** 默认人类关注口径（已知单项目门槛）。 */
export function defaultHumanAttentionForSeveritySql(minSeverity: SeverityRank, findingAlias = "f") {
  return sql`(NOT ${dismissedOrArchivedFindingSql(findingAlias)} AND ${meetsMinVerifySeveritySql(minSeverity, findingAlias)})`;
}

/** 低于门槛原语口径（已知单项目门槛，不含被驳回/归档/确认误报）。 */
export function belowThresholdForSeveritySql(minSeverity: SeverityRank, findingAlias = "f") {
  return sql`(NOT ${dismissedOrArchivedFindingSql(findingAlias)} AND NOT ${meetsMinVerifySeveritySql(minSeverity, findingAlias)})`;
}

/** 默认人类关注口径（跨项目，按所属项目有效 minVerifySeverity）。 */
export function defaultHumanAttentionFindingSql(
  globalMin: SeverityRank,
  findingAlias = "f",
  projectAlias = "p",
) {
  return sql`(NOT ${dismissedOrArchivedFindingSql(findingAlias)} AND ${meetsProjectMinVerifySeveritySql(globalMin, findingAlias, projectAlias)})`;
}

/** 低于门槛原语口径（跨项目，不含被驳回/归档/确认误报）。 */
export function belowThresholdFindingSql(
  globalMin: SeverityRank,
  findingAlias = "f",
  projectAlias = "p",
) {
  return sql`(NOT ${dismissedOrArchivedFindingSql(findingAlias)} AND NOT ${meetsProjectMinVerifySeveritySql(globalMin, findingAlias, projectAlias)})`;
}

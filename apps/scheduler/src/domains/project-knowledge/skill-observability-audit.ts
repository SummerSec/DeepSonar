/**
 * 只读核查审计表（`audit_logs`）中 Skill 与平台调用审计的 `after_json` 格式异常。
 *
 * 硬边界：
 * - 严格只读，不改写原始历史审计，也不把字符串化 JSON 静默解析成正常对象记录；
 * - 仅返回脱敏聚合计数与时间范围，绝不泄露原始参数、凭据或跨项目明细。
 */
import type { KnowledgeDb } from "./types.js";

export interface MalformedAuditSummary {
  total_malformed_rows: number;
  platform_api_malformed_rows: number;
  skill_audit_malformed_rows: number;
  affected_job_count: number;
  earliest_at: string | null;
  latest_at: string | null;
}

export interface MalformedAuditCandidateRow {
  job_id: string | null;
  action: string;
  after_json?: unknown;
  at?: string | Date | null;
}

export function isPlainAuditObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function isMalformedAuditAfterJson(value: unknown): boolean {
  return value !== null && value !== undefined && !isPlainAuditObject(value);
}

export function readAuditRequestCount(afterJson: unknown): number | undefined {
  if (!isPlainAuditObject(afterJson)) return undefined;
  const count = afterJson.request_count;
  return typeof count === "number" && Number.isFinite(count) ? count : undefined;
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function summarizeMalformedAuditRows(
  rows: readonly MalformedAuditCandidateRow[],
  platformApiAction: string,
  skillActions: ReadonlySet<string>,
): MalformedAuditSummary {
  let platformRows = 0;
  let skillRows = 0;
  const affectedJobs = new Set<string>();
  let earliestAt: string | null = null;
  let latestAt: string | null = null;

  for (const row of rows) {
    if (!isMalformedAuditAfterJson(row.after_json)) continue;
    const isPlatform = row.action === platformApiAction;
    const isSkill = skillActions.has(row.action);
    if (!isPlatform && !isSkill) continue;
    if (isPlatform) platformRows += 1;
    if (isSkill) skillRows += 1;
    if (row.job_id) affectedJobs.add(row.job_id);
    const iso = toIsoOrNull(row.at);
    if (iso) {
      if (!earliestAt || iso < earliestAt) earliestAt = iso;
      if (!latestAt || iso > latestAt) latestAt = iso;
    }
  }

  return {
    total_malformed_rows: platformRows + skillRows,
    platform_api_malformed_rows: platformRows,
    skill_audit_malformed_rows: skillRows,
    affected_job_count: affectedJobs.size,
    earliest_at: earliestAt,
    latest_at: latestAt,
  };
}

export function formatMalformedAuditDataNote(summary: MalformedAuditSummary): string | null {
  if (summary.total_malformed_rows <= 0) return null;
  const parts: string[] = [];
  if (summary.platform_api_malformed_rows > 0) {
    parts.push(`平台调用审计 ${summary.platform_api_malformed_rows} 条`);
  }
  if (summary.skill_audit_malformed_rows > 0) {
    parts.push(`Skill 审计 ${summary.skill_audit_malformed_rows} 条`);
  }
  const jobText = summary.affected_job_count > 0 ? `，涉及 ${summary.affected_job_count} 个运行` : "";
  return `检测到历史审计详情格式异常（${parts.join("、")}${jobText}）；原始历史记录未改写，证据不完整，列表为空或 0 条时无法确认实际调用次数。`;
}

export async function readMalformedSkillAndPlatformAuditSummaryWithActions(
  db: KnowledgeDb,
  scope: { projectId?: string | null; jobId?: string | null },
  actions: { platformApiAction: string; skillActions: readonly string[] },
): Promise<MalformedAuditSummary> {
  const projectId = scope.projectId ?? null;
  const jobId = scope.jobId ?? null;
  const allActions = [actions.platformApiAction, ...actions.skillActions];
  const [row] = await db<Array<{
    platform_api_malformed_rows: number | string;
    skill_audit_malformed_rows: number | string;
    affected_job_count: number | string;
    earliest_at: string | Date | null;
    latest_at: string | Date | null;
  }>>`
    SELECT
      COUNT(*) FILTER (WHERE action = ${actions.platformApiAction})::int AS platform_api_malformed_rows,
      COUNT(*) FILTER (WHERE action = ANY(${[...actions.skillActions]}::text[]))::int AS skill_audit_malformed_rows,
      COUNT(DISTINCT resource_id)::int AS affected_job_count,
      MIN(at) AS earliest_at,
      MAX(at) AS latest_at
    FROM audit_logs
    WHERE resource_type = 'job'
      AND action = ANY(${allActions}::text[])
      AND after_json IS NOT NULL
      AND jsonb_typeof(after_json) <> 'object'
      AND (${projectId}::uuid IS NULL OR project_id = ${projectId}::uuid)
      AND (${jobId}::text IS NULL OR resource_id = ${jobId}::text)`;

  const platformRows = Number(row?.platform_api_malformed_rows ?? 0);
  const skillRows = Number(row?.skill_audit_malformed_rows ?? 0);
  return {
    total_malformed_rows: platformRows + skillRows,
    platform_api_malformed_rows: platformRows,
    skill_audit_malformed_rows: skillRows,
    affected_job_count: Number(row?.affected_job_count ?? 0),
    earliest_at: toIsoOrNull(row?.earliest_at),
    latest_at: toIsoOrNull(row?.latest_at),
  };
}

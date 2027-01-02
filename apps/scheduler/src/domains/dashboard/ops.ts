import { FINDING_DISPOSITIONS } from "../../finding-disposition.js";
import {
  HIGH_RISK_SEVERITIES,
  isOpenHighRiskFinding,
} from "../../finding-state-matrix.js";
import { globalRules } from "../../core.js";
import { sql } from "../../db.js";
import { FAILURE_STATUSES, loadAttemptFailures, type AttemptFailureBucket } from "../../attempt-failures.js";
import {
  belowThresholdFindingSql,
  defaultHumanAttentionFindingSql,
  dismissedOrArchivedFindingSql,
} from "../finding-verification/attention-scope.js";
import { FINDING_SEVERITY_KEYS, FINDING_VERIFY_KEYS, fillCountBuckets } from "../finding-verification/project-findings-summary.js";
import { DASHBOARD_CALENDAR_TIMEZONE, dashboardWindow } from "./calendar.js";
import {
  EXECUTION_SLOT_JOB_STATUSES,
  JOB_STATUS_KEYS,
  fillDistribution,
  type DashboardStatusBucket,
} from "./overview.js";

export const OPS_HIGH_RISK_LIMIT = 20;
export const OPS_ROLE_LIMIT = 16;

export const SUCCESS_JOB_STATUSES = ["succeeded"] as const;
export const OPERATIONAL_FAILURE_JOB_STATUSES = FAILURE_STATUSES;
export const CANCELLED_JOB_STATUSES = ["cancelled"] as const;
export const THROUGHPUT_JOB_STATUSES = [
  ...SUCCESS_JOB_STATUSES,
  ...OPERATIONAL_FAILURE_JOB_STATUSES,
  ...CANCELLED_JOB_STATUSES,
] as const;

export interface DashboardOpsHighRiskItem {
  id: string;
  title: string;
  severity: string;
  verify_status: string;
  disposition: string;
  project_id: string;
  project_name: string;
  canvas_id: string | null;
  created_at: string;
}

export interface DashboardOpsRoleRow {
  key: string;
  finished: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  avg_duration_ms: number | null;
}

export interface DashboardOpsDuration {
  count: number;
  avg_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
}

export interface DashboardOpsVulnologySummary {
  total: number;
  proved: number;
  rejected: number;
  deduction_only: number;
  unavailable: number;
  would_block: number;
  blocking: number;
}

export interface DashboardOps {
  generated_at: string;
  calendar_timezone: string;
  query_planes: { snapshot: "current"; throughput: "history" };
  totals: {
    projects: number;
    tasks: number;
    jobs: number;
    findings: number;
    below_threshold_findings?: number;
    excluded_or_archived_findings?: number;
  };
  findings: {
    severity: DashboardStatusBucket[];
    disposition: DashboardStatusBucket[];
    verify_status: DashboardStatusBucket[];
    open_high_risk: {
      total: number;
      truncated: boolean;
      limit: number;
      items: DashboardOpsHighRiskItem[];
    };
    coverage: {
      projects_with_findings: number;
      projects: number;
      tasks_with_findings: number;
      tasks: number;
    };
    /** 只读聚合 findings.raw_json->verification_state->vulnology 判定与拦截计数。 */
    vulnology?: DashboardOpsVulnologySummary;
  };
  jobs: {
    statuses: DashboardStatusBucket[];
    throughput: {
      window: "last_7d";
      timezone: string;
      finished: number;
      succeeded: number;
      failed: number;
      cancelled: number;
      success_rate: number | null;
    };
    duration: DashboardOpsDuration;
    by_role: DashboardOpsRoleRow[];
    concurrency: {
      active: number;
      waiting_human: number;
      global_cap: number | null;
      utilization: number | null;
    };
    failure_reasons: DashboardStatusBucket[];
    manual_recovery: { manual_rerun: number; recovered: number; ratio: number | null };
  };
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function asCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function asIso(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

function rate(part: number, whole: number): number | null {
  return whole > 0 ? Number((part / whole).toFixed(4)) : null;
}

function durationMs(startedAt: unknown, finishedAt: unknown): number | null {
  const start = startedAt instanceof Date ? startedAt.getTime() : Date.parse(String(startedAt ?? ""));
  const end = finishedAt instanceof Date ? finishedAt.getTime() : Date.parse(String(finishedAt ?? ""));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.trunc(end - start);
}

export function buildDashboardOps(input: {
  now?: Date;
  projects: number;
  tasks: number;
  jobs: Iterable<{ key: string; count: number }>;
  findingsSeverity: Iterable<{ key: string; count: number }>;
  findingsDisposition: Iterable<{ key: string; count: number }>;
  findingsVerify: Iterable<{ key: string; count: number }>;
  belowThresholdFindings?: number;
  excludedOrArchivedFindings?: number;
  vulnology?: DashboardOpsVulnologySummary;
  coverage: { projects_with_findings: number; tasks_with_findings: number };
  highRisk: readonly DashboardOpsHighRiskItem[];
  highRiskTotal: number;
  finishedJobs: readonly {
    type: string;
    status: string;
    started_at: string | null;
    finished_at: string | null;
  }[];
  attemptFailures: readonly AttemptFailureBucket[];
  waitingHuman: number;
  globalCap: number | null;
}): DashboardOps {
  const window = dashboardWindow(input.now ?? new Date());
  const jobDist = fillDistribution(JOB_STATUS_KEYS, input.jobs);
  const active = jobDist
    .filter((item) => (EXECUTION_SLOT_JOB_STATUSES as readonly string[]).includes(item.key))
    .reduce((sum, item) => sum + item.count, 0);
  const finished = input.finishedJobs.filter((job) =>
    (THROUGHPUT_JOB_STATUSES as readonly string[]).includes(job.status));
  const succeeded = finished.filter((job) => job.status === "succeeded").length;
  const failed = finished.filter((job) =>
    (OPERATIONAL_FAILURE_JOB_STATUSES as readonly string[]).includes(job.status)).length;
  const cancelled = finished.filter((job) => job.status === "cancelled").length;
  const durations = finished
    .map((job) => durationMs(job.started_at, job.finished_at))
    .filter((value): value is number => value !== null)
    .sort((left, right) => left - right);
  const roles = new Map<string, { finished: number; succeeded: number; failed: number; cancelled: number; durations: number[] }>();
  for (const job of finished) {
    const key = job.type || "unknown";
    const row = roles.get(key) ?? { finished: 0, succeeded: 0, failed: 0, cancelled: 0, durations: [] };
    row.finished += 1;
    if (job.status === "succeeded") row.succeeded += 1;
    else if ((OPERATIONAL_FAILURE_JOB_STATUSES as readonly string[]).includes(job.status)) row.failed += 1;
    else if (job.status === "cancelled") row.cancelled += 1;
    const ms = durationMs(job.started_at, job.finished_at);
    if (ms !== null) row.durations.push(ms);
    roles.set(key, row);
  }
  const failureReasons = new Map<string, number>();
  let recovered = 0, manual = 0;
  for (const { failure_code, recovery, recovered: succeeded, count } of input.attemptFailures) {
    failureReasons.set(failure_code, (failureReasons.get(failure_code) ?? 0) + count);
    if (!succeeded) continue;
    recovered += count;
    if (recovery === "manual_rerun") manual += count;
  }
  const highRisk = input.highRisk.filter((item) => isOpenHighRiskFinding(item));

  return {
    generated_at: window.now.toISOString(),
    calendar_timezone: DASHBOARD_CALENDAR_TIMEZONE,
    query_planes: { snapshot: "current", throughput: "history" },
    totals: {
      projects: input.projects,
      tasks: input.tasks,
      jobs: jobDist.reduce((sum, item) => sum + item.count, 0),
      findings: [...input.findingsVerify].reduce((sum, item) => sum + Math.max(0, Math.floor(item.count || 0)), 0),
      below_threshold_findings: Math.max(0, Math.trunc(input.belowThresholdFindings ?? 0)),
      excluded_or_archived_findings: Math.max(0, Math.trunc(input.excludedOrArchivedFindings ?? 0)),
    },
    findings: {
      severity: fillCountBuckets(FINDING_SEVERITY_KEYS, input.findingsSeverity),
      disposition: fillCountBuckets(FINDING_DISPOSITIONS, input.findingsDisposition),
      verify_status: fillCountBuckets(FINDING_VERIFY_KEYS, input.findingsVerify),
      open_high_risk: {
        total: input.highRiskTotal,
        truncated: input.highRiskTotal > OPS_HIGH_RISK_LIMIT,
        limit: OPS_HIGH_RISK_LIMIT,
        items: highRisk.slice(0, OPS_HIGH_RISK_LIMIT),
      },
      coverage: {
        projects_with_findings: input.coverage.projects_with_findings,
        projects: input.projects,
        tasks_with_findings: input.coverage.tasks_with_findings,
        tasks: input.tasks,
      },
      ...(input.vulnology ? { vulnology: input.vulnology } : {}),
    },
    jobs: {
      statuses: jobDist,
      throughput: {
        window: "last_7d",
        timezone: DASHBOARD_CALENDAR_TIMEZONE,
        finished: finished.length,
        succeeded,
        failed,
        cancelled,
        success_rate: rate(succeeded, finished.length),
      },
      duration: {
        count: durations.length,
        avg_ms: durations.length
          ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
          : null,
        p50_ms: percentile(durations, 50),
        p95_ms: percentile(durations, 95),
      },
      by_role: [...roles.entries()]
        .map(([key, row]) => ({
          key,
          finished: row.finished,
          succeeded: row.succeeded,
          failed: row.failed,
          cancelled: row.cancelled,
          avg_duration_ms: row.durations.length
            ? Math.round(row.durations.reduce((sum, value) => sum + value, 0) / row.durations.length)
            : null,
        }))
        .sort((left, right) => right.finished - left.finished || left.key.localeCompare(right.key))
        .slice(0, OPS_ROLE_LIMIT),
      concurrency: {
        active,
        waiting_human: input.waitingHuman,
        global_cap: input.globalCap,
        utilization: input.globalCap === null ? null : rate(active, input.globalCap),
      },
      failure_reasons: [...failureReasons.entries()]
        .map(([key, count]) => ({ key, count }))
        .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key)),
      manual_recovery: { manual_rerun: manual, recovered, ratio: rate(manual, recovered) },
    },
  };
}

export async function loadDashboardOps(
  projectId: string | null = null,
  now: Date = new Date(),
): Promise<DashboardOps> {
  const window = dashboardWindow(now);
  const rules = await globalRules(sql);
  const defaultFinding = defaultHumanAttentionFindingSql(rules.minVerifySeverity, "f", "p");
  const belowThresholdFinding = belowThresholdFindingSql(rules.minVerifySeverity, "f", "p");
  const dismissedFinding = dismissedOrArchivedFindingSql("f");
  const [
    projectCount,
    taskCount,
    jobRows,
    severityRows,
    dispositionRows,
    verifyRows,
    secondaryFindingCounts,
    coverageProjects,
    coverageTasks,
    highRiskRows,
    highRiskTotal,
    vulnologyRows,
    finishedRows,
    attemptFailures,
    waitingHuman,
  ] = await Promise.all([
    sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM projects
      WHERE (${projectId}::uuid IS NULL OR id = ${projectId}::uuid)`,
    sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM canvases
      WHERE (${projectId}::uuid IS NULL OR project_id = ${projectId}::uuid)`,
    sql<{ status: string; count: number }[]>`
      SELECT status, COUNT(*)::int AS count FROM jobs
      WHERE (${projectId}::uuid IS NULL OR project_id = ${projectId}::uuid)
      GROUP BY status`,
    sql<{ key: string; count: number }[]>`
      SELECT COALESCE(NULLIF(f.severity, ''), 'unset') AS key, COUNT(*)::int AS count
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}
      GROUP BY 1`,
    sql<{ key: string; count: number }[]>`
      SELECT COALESCE(NULLIF(f.disposition, ''), 'open') AS key, COUNT(*)::int AS count
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}
      GROUP BY 1`,
    sql<{ key: string; count: number }[]>`
      SELECT COALESCE(NULLIF(f.verify_status, ''), 'pending') AS key, COUNT(*)::int AS count
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}
      GROUP BY 1`,
    sql<{ below_threshold_findings: number; excluded_or_archived_findings: number }[]>`
      SELECT
        COUNT(*) FILTER (WHERE ${belowThresholdFinding})::int AS below_threshold_findings,
        COUNT(*) FILTER (WHERE ${dismissedFinding})::int AS excluded_or_archived_findings
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)`,
    sql<{ count: number }[]>`
      SELECT COUNT(DISTINCT f.project_id)::int AS count
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}`,
    sql<{ count: number }[]>`
      SELECT COUNT(DISTINCT j.canvas_id)::int AS count
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      JOIN jobs j ON j.id = f.job_id
      WHERE j.canvas_id IS NOT NULL
        AND (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}`,
    sql<Record<string, unknown>[]>`
      SELECT f.id, f.title, f.severity, f.verify_status, f.disposition, f.created_at,
             f.project_id, p.name AS project_name, j.canvas_id
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      JOIN jobs j ON j.id = f.job_id
      WHERE f.severity = ANY(${HIGH_RISK_SEVERITIES as unknown as string[]})
        AND COALESCE(f.disposition, 'open') IN ('open', 'accepted', 'human_reproducing')
        AND (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}
      ORDER BY f.created_at DESC, f.id DESC
      LIMIT ${OPS_HIGH_RISK_LIMIT}`,
    sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE f.severity = ANY(${HIGH_RISK_SEVERITIES as unknown as string[]})
        AND COALESCE(f.disposition, 'open') IN ('open', 'accepted', 'human_reproducing')
        AND (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}`,
    sql<{
      total: number;
      proved: number;
      rejected: number;
      deduction_only: number;
      unavailable: number;
      would_block: number;
      blocking: number;
    }[]>`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE f.raw_json->'verification_state'->'vulnology'->>'status' = 'proved')::int AS proved,
        COUNT(*) FILTER (WHERE f.raw_json->'verification_state'->'vulnology'->>'status' = 'rejected')::int AS rejected,
        COUNT(*) FILTER (WHERE f.raw_json->'verification_state'->'vulnology'->>'status' = 'deduction_only')::int AS deduction_only,
        COUNT(*) FILTER (WHERE f.raw_json->'verification_state'->'vulnology'->>'status' = 'unavailable')::int AS unavailable,
        COUNT(*) FILTER (
          WHERE CASE
            WHEN jsonb_typeof(f.raw_json->'verification_state'->'vulnology'->'would_block') = 'boolean'
              THEN (f.raw_json->'verification_state'->'vulnology'->>'would_block')::boolean
            ELSE false
          END
        )::int AS would_block,
        COUNT(*) FILTER (
          WHERE CASE
            WHEN jsonb_typeof(f.raw_json->'verification_state'->'vulnology'->'blocking') = 'boolean'
              THEN (f.raw_json->'verification_state'->'vulnology'->>'blocking')::boolean
            ELSE false
          END
        )::int AS blocking
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      WHERE jsonb_typeof(f.raw_json->'verification_state'->'vulnology') = 'object'
        AND (${projectId}::uuid IS NULL OR f.project_id = ${projectId}::uuid)
        AND ${defaultFinding}`,
    sql<Record<string, unknown>[]>`
      SELECT type, status, started_at, finished_at
      FROM jobs
      WHERE status = ANY(${[...THROUGHPUT_JOB_STATUSES]})
        AND finished_at IS NOT NULL
        AND finished_at >= ${window.last7Start}
        AND finished_at <= ${window.now}
        AND (${projectId}::uuid IS NULL OR project_id = ${projectId}::uuid)`,
    loadAttemptFailures(projectId, window),
    sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM jobs
      WHERE status = 'waiting_human'
        AND (${projectId}::uuid IS NULL OR project_id = ${projectId}::uuid)`,
  ]);

  return buildDashboardOps({
    now: window.now,
    projects: asCount(projectCount[0]?.count),
    tasks: asCount(taskCount[0]?.count),
    jobs: jobRows.map((row) => ({ key: asText(row.status), count: asCount(row.count) })),
    findingsSeverity: severityRows.map((row) => ({ key: asText(row.key), count: asCount(row.count) })),
    findingsDisposition: dispositionRows.map((row) => ({ key: asText(row.key), count: asCount(row.count) })),
    findingsVerify: verifyRows.map((row) => ({ key: asText(row.key), count: asCount(row.count) })),
    belowThresholdFindings: asCount(secondaryFindingCounts[0]?.below_threshold_findings),
    excludedOrArchivedFindings: asCount(secondaryFindingCounts[0]?.excluded_or_archived_findings),
    coverage: {
      projects_with_findings: asCount(coverageProjects[0]?.count),
      tasks_with_findings: asCount(coverageTasks[0]?.count),
    },
    highRisk: highRiskRows.map((row) => ({
      id: asText(row.id),
      title: asText(row.title) || "发现",
      severity: asText(row.severity),
      verify_status: asText(row.verify_status),
      disposition: asText(row.disposition) || "open",
      project_id: asText(row.project_id),
      project_name: asText(row.project_name) || "未知项目",
      canvas_id: typeof row.canvas_id === "string" ? row.canvas_id : null,
      created_at: asIso(row.created_at) ?? window.now.toISOString(),
    })),
    highRiskTotal: asCount(highRiskTotal[0]?.count),
    vulnology: {
      total: asCount(vulnologyRows[0]?.total),
      proved: asCount(vulnologyRows[0]?.proved),
      rejected: asCount(vulnologyRows[0]?.rejected),
      deduction_only: asCount(vulnologyRows[0]?.deduction_only),
      unavailable: asCount(vulnologyRows[0]?.unavailable),
      would_block: asCount(vulnologyRows[0]?.would_block),
      blocking: asCount(vulnologyRows[0]?.blocking),
    },
    finishedJobs: finishedRows.map((row) => ({
      type: asText(row.type),
      status: asText(row.status),
      started_at: asIso(row.started_at),
      finished_at: asIso(row.finished_at),
    })),
    attemptFailures,
    waitingHuman: asCount(waitingHuman[0]?.count),
    globalCap: rules.maxGlobalJobs,
  });
}

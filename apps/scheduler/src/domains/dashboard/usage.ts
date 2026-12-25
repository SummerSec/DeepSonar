import { sql } from "../../db.js";
import {
  buildTaskContextCacheTrend,
  type TaskContextCacheTrend,
} from "./context-cache-trend.js";
import {
  DASHBOARD_CALENDAR_TIMEZONE,
  dayKey,
  shanghaiStartUtc,
  shanghaiYmd,
  shiftYmd,
} from "./overview.js";

export const USAGE_PERIODS = ["day", "week", "month", "custom"] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];
export const USAGE_TOP_N = 8;
export const USAGE_MAX_DAYS = 366;
export const USAGE_WORKLOADS = ["main", "observational_memory"] as const;
export type UsageWorkload = (typeof USAGE_WORKLOADS)[number];
const PRESET_DAYS: Record<Exclude<UsagePeriod, "custom">, number> = { day: 1, week: 7, month: 30 };
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface UsageTokenTotals {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  jobs: number;
  projects: number;
  tasks: number;
  settled: number;
  unknown: number;
  not_reported: number;
}

type UsageTokenCounts = Pick<
  UsageTokenTotals,
  "requests" | "input_tokens" | "output_tokens" | "total_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens"
>;

export interface UsageSeriesDay extends UsageTokenCounts, Pick<UsageTokenTotals, "settled" | "unknown" | "not_reported"> {
  date: string;
}

export interface UsageProjectRow extends Pick<UsageTokenTotals, keyof UsageTokenCounts | "jobs" | "tasks"> {
  id: string;
  name: string;
}

export interface UsageTaskRow extends Pick<UsageTokenTotals, keyof UsageTokenCounts | "jobs"> {
  canvas_id: string | null;
  title: string;
  project_id: string;
  project_name: string;
}

export interface UsageModelRow extends UsageTokenCounts, Pick<UsageTokenTotals, "settled" | "unknown" | "not_reported"> {
  provider: string;
  model: string;
  workload: UsageWorkload;
}

export interface UsageWindow {
  period: UsagePeriod;
  now: Date;
  start: Date;
  endExclusive: Date;
  days: string[];
}

export interface UsageQueryError {
  ok: false;
  error: string;
  error_code: string;
}

export interface DashboardUsage {
  generated_at: string;
  calendar_timezone: string;
  period: UsagePeriod;
  range: { start: string; end: string; days: string[] };
  totals: UsageTokenTotals;
  workloads: Record<UsageWorkload, UsageTokenTotals>;
  series: UsageSeriesDay[];
  projects: UsageProjectRow[];
  task_details_visible: boolean;
  tasks: UsageTaskRow[];
  models: UsageModelRow[];
  unconfirmed_models: UsageModelRow[];
  reconciliation: {
    settled_zero: number;
    prior: { unknown: number; not_reported: number };
    unconfirmed_jobs: number;
    unconfirmed_tasks: number;
    affected_tasks: Array<{
      project_id: string;
      project_name: string;
      canvas_id: string | null;
      title: string;
      jobs: number;
      unknown: number;
      not_reported: number;
      last_observed_at: string;
    }>;
  };
  task_context_trend?: TaskContextCacheTrend;
}

export interface UsageLedgerRow {
  observed_at: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  adjustment_tokens: number;
  settlement_status: string;
  provider: string;
  model: string;
  job_id: string;
  project_id: string;
  project_name: string;
  canvas_id: string | null;
  canvas_title: string | null;
  /** Old ledger rows predate workload attribution and are main by definition. */
  workload?: UsageWorkload;
}

/** `null` means the caller sent a period outside USAGE_PERIODS (#490: that is a
 * 400 USAGE_PERIOD_INVALID, not a silent `week` default). */
export function parseUsagePeriod(value: unknown, hasCustomRange: boolean): UsagePeriod | null {
  if (value === undefined || value === null || value === "") return hasCustomRange ? "custom" : "week";
  return USAGE_PERIODS.includes(value as UsagePeriod) ? value as UsagePeriod : null;
}

export function isShanghaiYmd(value: string): boolean {
  if (!YMD.test(value)) return false;
  return shanghaiYmd(shanghaiStartUtc(value)) === value;
}

function parseInstant(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function daysBetween(startYmd: string, endYmd: string): string[] {
  const days = [startYmd];
  let cursor = startYmd;
  while (cursor < endYmd) {
    cursor = shiftYmd(cursor, 1);
    days.push(cursor);
    if (days.length > USAGE_MAX_DAYS) break;
  }
  return days;
}

function clampEndExclusive(endExclusive: Date, now: Date): Date {
  return endExclusive.getTime() > now.getTime() ? now : endExclusive;
}

export function resolveUsageWindow(input: {
  period?: unknown;
  from?: unknown;
  to?: unknown;
  now?: Date;
}): UsageWindow | UsageQueryError {
  const now = input.now ?? new Date();
  const fromRaw = typeof input.from === "string" ? input.from.trim() : "";
  const toRaw = typeof input.to === "string" ? input.to.trim() : "";
  const period = parseUsagePeriod(input.period, Boolean(fromRaw || toRaw));
  if (!period) {
    return { ok: false, error: "period 不是有效取值", error_code: "USAGE_PERIOD_INVALID" };
  }

  if (period !== "custom") {
    const today = shanghaiYmd(now);
    const length = PRESET_DAYS[period];
    const days = Array.from({ length }, (_, index) => shiftYmd(today, index - (length - 1)));
    return {
      period,
      now,
      start: shanghaiStartUtc(days[0]!),
      endExclusive: now,
      days,
    };
  }

  if (!fromRaw || !toRaw) {
    return { ok: false, error: "自定义时间需要 from 与 to", error_code: "USAGE_RANGE_REQUIRED" };
  }

  const start = isShanghaiYmd(fromRaw) ? shanghaiStartUtc(fromRaw) : parseInstant(fromRaw);
  const endExclusive = isShanghaiYmd(toRaw)
    ? shanghaiStartUtc(shiftYmd(toRaw, 1))
    : parseInstant(toRaw);
  if (!start || !endExclusive) {
    return { ok: false, error: "from / to 不是有效日期或时间", error_code: "USAGE_RANGE_INVALID" };
  }
  if (start.getTime() >= endExclusive.getTime()) {
    return { ok: false, error: "开始时间必须早于结束时间", error_code: "USAGE_RANGE_ORDER" };
  }
  if (start.getTime() > now.getTime()) {
    return { ok: false, error: "开始时间不能晚于当前时刻", error_code: "USAGE_RANGE_IN_FUTURE" };
  }

  const boundedEnd = clampEndExclusive(endExclusive, now);
  const firstDay = shanghaiYmd(start);
  const lastDay = shanghaiYmd(new Date(boundedEnd.getTime() - 1));
  const days = daysBetween(firstDay, lastDay);
  if (days.length > USAGE_MAX_DAYS) {
    return { ok: false, error: `自定义跨度最多 ${USAGE_MAX_DAYS} 天`, error_code: "USAGE_RANGE_TOO_LONG" };
  }
  return { period: "custom", now, start, endExclusive: boundedEnd, days };
}

function emptyTokenCounts(): UsageTokenCounts {
  return {
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

function emptyTotals(): UsageTokenTotals {
  return {
    ...emptyTokenCounts(),
    jobs: 0,
    projects: 0,
    tasks: 0,
    settled: 0,
    unknown: 0,
    not_reported: 0,
  };
}

function emptyDay(date: string): UsageSeriesDay {
  return { date, ...emptyTokenCounts(), settled: 0, unknown: 0, not_reported: 0 };
}

function asCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function asWorkload(value: unknown): UsageWorkload {
  return value === "observational_memory" ? "observational_memory" : "main";
}

function addTokens(
  target: UsageTokenCounts,
  row: Pick<UsageLedgerRow, "input_tokens" | "output_tokens" | "total_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">,
): void {
  target.requests += 1;
  target.input_tokens += asCount(row.input_tokens);
  target.output_tokens += asCount(row.output_tokens);
  target.total_tokens += asCount(row.total_tokens);
  target.cache_read_input_tokens += asCount(row.cache_read_input_tokens);
  target.cache_creation_input_tokens += asCount(row.cache_creation_input_tokens);
}

function rankByTotal<T extends { total_tokens: number; requests: number }>(rows: T[]): T[] {
  return [...rows].sort((left, right) =>
    right.total_tokens - left.total_tokens
    || right.requests - left.requests);
}

export function buildDashboardUsage(input: {
  window: UsageWindow;
  rows: readonly UsageLedgerRow[];
  canReadTasks?: boolean;
  canvasId?: string | null;
  prior?: DashboardUsage["reconciliation"]["prior"];
}): DashboardUsage {
  const { window } = input;
  const canReadTasks = input.canReadTasks === true;
  const totals = emptyTotals();
  const workloads: Record<UsageWorkload, UsageTokenTotals> = {
    main: emptyTotals(),
    observational_memory: emptyTotals(),
  };
  const series = new Map(window.days.map((date) => [date, emptyDay(date)]));
  const projects = new Map<string, UsageProjectRow & { jobIds: Set<string>; taskIds: Set<string> }>();
  const tasks = new Map<string, UsageTaskRow & { jobIds: Set<string> }>();
  const models = new Map<string, UsageModelRow>();
  type AffectedTask = DashboardUsage["reconciliation"]["affected_tasks"][number];
  const affected = new Map<string, AffectedTask & { jobIds: Set<string> }>();
  let settledZero = 0;
  const jobIds = new Set<string>();
  const projectIds = new Set<string>();
  const taskIds = new Set<string>();
  const workloadJobIds: Record<UsageWorkload, Set<string>> = {
    main: new Set<string>(),
    observational_memory: new Set<string>(),
  };
  const workloadProjectIds: Record<UsageWorkload, Set<string>> = {
    main: new Set<string>(),
    observational_memory: new Set<string>(),
  };
  const workloadTaskIds: Record<UsageWorkload, Set<string>> = {
    main: new Set<string>(),
    observational_memory: new Set<string>(),
  };

  for (const row of input.rows) {
    const workload = asWorkload(row.workload);
    addTokens(totals, row);
    addTokens(workloads[workload], row);
    jobIds.add(row.job_id);
    projectIds.add(row.project_id);
    if (row.canvas_id) taskIds.add(row.canvas_id);
    workloadJobIds[workload].add(row.job_id);
    workloadProjectIds[workload].add(row.project_id);
    if (row.canvas_id) workloadTaskIds[workload].add(row.canvas_id);
    const state = row.settlement_status === "settled" || row.settlement_status === "not_reported"
      ? row.settlement_status : "unknown";
    totals[state] += 1;
    workloads[workload][state] += 1;
    if (state === "settled") {
      if (row.total_tokens === 0 && row.input_tokens === 0 && row.output_tokens === 0
        && row.cache_read_input_tokens === 0 && row.cache_creation_input_tokens === 0
        && row.adjustment_tokens === 0) settledZero += 1;
    } else {
      const key = JSON.stringify([row.project_id, row.canvas_id]);
      const item = affected.get(key) ?? {
        project_id: row.project_id, project_name: row.project_name, canvas_id: row.canvas_id,
        title: row.canvas_title?.trim() || (row.canvas_id ? "未命名任务" : "未绑定任务"),
        jobs: 0, unknown: 0, not_reported: 0, last_observed_at: row.observed_at, jobIds: new Set<string>(),
      };
      item[state] += 1;
      item.jobIds.add(row.job_id);
      if (row.observed_at > item.last_observed_at) item.last_observed_at = row.observed_at;
      affected.set(key, item);
    }

    const date = dayKey(row.observed_at);
    const day = date ? series.get(date) : undefined;
    if (day) {
      addTokens(day, row);
      day[state] += 1;
    }

    if (workload === "main") {
      const project = projects.get(row.project_id) ?? {
        id: row.project_id,
        name: row.project_name || "未命名项目",
        ...emptyTokenCounts(),
        jobs: 0,
        tasks: 0,
        jobIds: new Set<string>(),
        taskIds: new Set<string>(),
      };
      addTokens(project, row);
      project.jobIds.add(row.job_id);
      if (row.canvas_id) project.taskIds.add(row.canvas_id);
      projects.set(row.project_id, project);

      if (canReadTasks) {
        const taskKey = row.canvas_id ?? `job:${row.job_id}`;
        const task = tasks.get(taskKey) ?? {
          canvas_id: row.canvas_id,
          title: row.canvas_title?.trim() || (row.canvas_id ? "未命名任务" : "未绑定画布"),
          project_id: row.project_id,
          project_name: row.project_name || "未命名项目",
          ...emptyTokenCounts(),
          jobs: 0,
          jobIds: new Set<string>(),
        };
        addTokens(task, row);
        task.jobIds.add(row.job_id);
        tasks.set(taskKey, task);
      }
    }

    const modelKey = JSON.stringify([workload, row.provider, row.model]);
    const model = models.get(modelKey) ?? {
      provider: row.provider || "unknown",
      model: row.model || "—",
      workload,
      ...emptyTokenCounts(),
      settled: 0,
      unknown: 0,
      not_reported: 0,
    };
    addTokens(model, row);
    model[state] += 1;
    models.set(modelKey, model);
  }

  totals.jobs = jobIds.size;
  totals.projects = projectIds.size;
  totals.tasks = taskIds.size;
  for (const workload of USAGE_WORKLOADS) {
    workloads[workload].jobs = workloadJobIds[workload].size;
    workloads[workload].projects = workloadProjectIds[workload].size;
    workloads[workload].tasks = workloadTaskIds[workload].size;
  }
  for (const project of projects.values()) {
    project.jobs = project.jobIds.size;
    project.tasks = project.taskIds.size;
  }
  for (const task of tasks.values()) task.jobs = task.jobIds.size;
  const affectedTasks = [...affected.values()]
    .map(({ jobIds, ...item }) => ({ ...item, jobs: jobIds.size }))
    .sort((a, b) => b.unknown + b.not_reported - a.unknown - a.not_reported
      || b.last_observed_at.localeCompare(a.last_observed_at)
      || a.project_id.localeCompare(b.project_id)
      || (a.canvas_id ?? "").localeCompare(b.canvas_id ?? ""));

  return {
    generated_at: window.now.toISOString(),
    calendar_timezone: DASHBOARD_CALENDAR_TIMEZONE,
    period: window.period,
    range: {
      start: window.start.toISOString(),
      end: window.endExclusive.toISOString(),
      days: window.days,
    },
    totals,
    workloads,
    reconciliation: {
      settled_zero: settledZero,
      prior: input.prior ?? { unknown: 0, not_reported: 0 },
      unconfirmed_jobs: affectedTasks.reduce((sum, task) => sum + task.jobs, 0),
      unconfirmed_tasks: affectedTasks.filter(task => task.canvas_id !== null).length,
      affected_tasks: canReadTasks ? affectedTasks : [],
    },
    series: window.days.map((date) => series.get(date)!),
    projects: rankByTotal([...projects.values()]).slice(0, USAGE_TOP_N).map(({ jobIds: _jobs, taskIds: _tasks, ...row }) => row),
    task_details_visible: canReadTasks,
    tasks: rankByTotal([...tasks.values()]).slice(0, USAGE_TOP_N).map(({ jobIds: _jobs, ...row }) => row),
    models: rankByTotal([...models.values()]).slice(0, USAGE_TOP_N),
    unconfirmed_models: [...models.values()]
      .filter((model) => model.unknown + model.not_reported > 0)
      .sort((left, right) => {
        const leftKey = JSON.stringify([left.workload, left.provider, left.model]);
        const rightKey = JSON.stringify([right.workload, right.provider, right.model]);
        return right.unknown + right.not_reported - left.unknown - left.not_reported
          || right.requests - left.requests || leftKey.localeCompare(rightKey);
      })
      .slice(0, USAGE_TOP_N),
    ...(canReadTasks && input.canvasId ? { task_context_trend: buildTaskContextCacheTrend(input.canvasId, input.rows) } : {}),
  };
}

function asIso(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

export async function loadDashboardUsage(input: {
  window: UsageWindow;
  projectId?: string | null;
  canvasId?: string | null;
  canReadTasks?: boolean;
}): Promise<DashboardUsage> {
  const projectId = input.projectId ?? null;
  const canvasId = input.canvasId ?? null;
  const canReadTasks = input.canReadTasks === true;
  if (canvasId !== null && !canReadTasks) throw new Error("任务账本需要 tasks:read 权限");
  // 期前只取仍未确认的计数，与本期明细共用权限和只读快照。
  const { rows, prior } = await sql.begin("isolation level repeatable read read only", async (tx) => {
    const scope = tx`FROM job_usage_ledger u
      JOIN jobs j ON j.id = u.job_id AND j.project_id = u.project_id
      JOIN projects p ON p.id = u.project_id
      LEFT JOIN canvases c ON c.id = j.canvas_id AND c.project_id = u.project_id
      WHERE (${projectId}::uuid IS NULL OR u.project_id = ${projectId}::uuid)
        AND (${canvasId}::text IS NULL OR c.id = ${canvasId}::text)`;
    const [prior] = await tx`
      SELECT COUNT(*) FILTER (WHERE u.settlement_status = 'unknown') AS unknown,
             COUNT(*) FILTER (WHERE u.settlement_status = 'not_reported') AS not_reported
      ${scope} AND u.observed_at < ${input.window.start} AND u.settlement_status IN ('unknown','not_reported')`;
    const rows = await tx<Record<string, unknown>[]>`
      SELECT u.observed_at, u.input_tokens, u.output_tokens, u.total_tokens,
             u.cache_read_input_tokens, u.cache_creation_input_tokens, u.adjustment_tokens,
             u.settlement_status, u.provider, u.model, u.workload, u.job_id, u.project_id,
             p.name AS project_name, c.id AS canvas_id, CASE WHEN ${canReadTasks} THEN c.title END AS canvas_title
      ${scope} AND u.observed_at >= ${input.window.start} AND u.observed_at < ${input.window.endExclusive}`;
    return { rows, prior: { unknown: asCount(prior.unknown), not_reported: asCount(prior.not_reported) } };
  });

  return buildDashboardUsage({
    window: input.window,
    canReadTasks,
    canvasId,
    prior,
    rows: rows.map((row) => ({
      observed_at: asIso(row.observed_at) ?? input.window.now.toISOString(),
      input_tokens: asCount(row.input_tokens),
      output_tokens: asCount(row.output_tokens),
      total_tokens: asCount(row.total_tokens),
      cache_read_input_tokens: asCount(row.cache_read_input_tokens),
      cache_creation_input_tokens: asCount(row.cache_creation_input_tokens),
      adjustment_tokens: Number(row.adjustment_tokens),
      settlement_status: asText(row.settlement_status),
      provider: asText(row.provider),
      model: asText(row.model),
      job_id: asText(row.job_id),
      project_id: asText(row.project_id),
      project_name: asText(row.project_name),
      canvas_id: typeof row.canvas_id === "string" && row.canvas_id ? row.canvas_id : null,
      canvas_title: typeof row.canvas_title === "string" ? row.canvas_title : null,
      workload: asWorkload(row.workload),
    })),
  });
}

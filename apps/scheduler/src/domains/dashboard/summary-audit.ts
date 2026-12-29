import { sql } from "../../db.js";
import { stableJsonStringify } from "../../prompt-prefix-stability.js";
import { dayKey, DASHBOARD_CALENDAR_TIMEZONE } from "./overview.js";
import type { UsagePeriod, UsageWindow } from "./usage.js";

export const SUMMARY_AUDIT_MAX_RUNS = 100;
export const SUMMARY_AUDIT_MAX_PROJECTS = 50;

/**
 * 与 evaluator.ts 中 buildBoundedProjectSummary 截断上限保持一致，
 * 仅用于识别已有只读记录是否达到截断上限，不改动调度器行为。
 */
const SUMMARY_CANVASES_LIMIT = 30;
const SUMMARY_WAITING_HUMAN_LIMIT = 10;
const SUMMARY_MESSAGE_BODY_CHAR_LIMIT = 1200;
const SUMMARY_DECISION_DETAIL_CHAR_LIMIT = 180;

export const SUMMARY_SECTION_KEYS = [
  "canvases",
  "waiting_human_tasks",
  "goal_messages",
  "findings_summary",
  "recent_confirmed_findings",
  "active_shared_assets",
  "recent_decisions",
] as const;

export type SummarySectionKey = (typeof SUMMARY_SECTION_KEYS)[number];

export interface SizeMeasurement {
  status: "recorded" | "unavailable";
  bytes: number | null;
  chars: number | null;
  basis: "persisted_dispatched_prompt" | "reserialized_persisted_project_summary" | "not_recorded";
}

export interface SummarySectionMetric {
  key: SummarySectionKey;
  count: number | null;
  bytes: number;
}

export interface SummarySizeMeasurement extends SizeMeasurement {
  sections: SummarySectionMetric[];
}

export interface ProviderUsageMeasurement {
  status: "complete" | "partial" | "unknown" | "unavailable";
  basis: "provider_usage_ledger" | "gateway_effect_without_ledger" | "not_recorded";
  requests: number;
  settled: number;
  unknown: number;
  not_reported: number;
  gateway_error: number;
  missing_ledger_effects: number;
  input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
}

export interface ProviderCostMeasurement {
  status: "unavailable";
  amount_usd: null;
  currency: null;
  basis: "provider_cost_not_recorded";
}

export type SummaryIntegrityCategory = "truncated" | "omitted" | "stale" | "failed";

export type SummaryIntegrityCode =
  | "summary_findings_truncated"
  | "summary_canvases_truncated"
  | "summary_waiting_human_truncated"
  | "summary_message_body_truncated"
  | "summary_decision_detail_truncated"
  | "runtime_context_truncated"
  | "summary_missing"
  | "request_input_missing"
  | "usage_not_reported"
  | "usage_unknown"
  | "usage_ledger_missing"
  | "stale_state_fingerprint"
  | "stale_goal_revision"
  | "autopilot_state_changed"
  | "job_failed"
  | "decision_failed"
  | "gateway_error";

export interface SummaryIntegrityFlag {
  category: SummaryIntegrityCategory;
  code: SummaryIntegrityCode;
}

export interface SummaryAuditRun {
  job_id: string;
  project_id: string;
  project_name: string;
  recorded_at: string;
  job_created_at: string;
  job_started_at: string | null;
  job_finished_at: string | null;
  goal_round_number: number | null;
  goal_revision: number | null;
  trigger_signal: string | null;
  job_status: string;
  decision_outcome: string | null;
  decision_reason_code: string | null;
  request_input: SizeMeasurement;
  summary_size: SummarySizeMeasurement;
  provider_usage: ProviderUsageMeasurement;
  provider_cost: ProviderCostMeasurement;
  integrity: {
    status: "complete" | "incomplete" | "stale" | "failed";
    flags: SummaryIntegrityFlag[];
  };
}

export interface SizeAggregate {
  recorded_runs: number;
  unavailable_runs: number;
  total_bytes: number | null;
  max_bytes: number | null;
}

export interface SummaryIntegrityCounts {
  complete_runs: number;
  truncated_runs: number;
  omitted_runs: number;
  stale_runs: number;
  failed_runs: number;
}

export interface SummaryAuditAggregateMetrics {
  runs: number;
  request_input: SizeAggregate;
  summary_size: SizeAggregate;
  provider_usage: ProviderUsageMeasurement;
  provider_cost: ProviderCostMeasurement;
  integrity_counts: SummaryIntegrityCounts;
}

export type SummaryIntegrityScope = "all_sections" | "visible_sections_only";

export interface SummaryAuditSeriesDay extends SummaryAuditAggregateMetrics {
  date: string;
}

export interface SummaryAuditProjectRow extends SummaryAuditAggregateMetrics {
  id: string;
  name: string;
  latest_recorded_at: string;
}

export interface DashboardSummaryAudit {
  generated_at: string;
  calendar_timezone: string;
  period: UsagePeriod;
  range: { start: string; end: string; days: string[] };
  read_only: true;
  integrity_scope: SummaryIntegrityScope;
  totals: SummaryAuditAggregateMetrics;
  series: SummaryAuditSeriesDay[];
  projects: SummaryAuditProjectRow[];
  run_details_visible: boolean;
  runs: SummaryAuditRun[];
}

export interface SummaryAuditSourceRow {
  job_id: string;
  project_id: string;
  project_name: string;
  job_status: string;
  payload_json: unknown;
  job_created_at: string;
  job_started_at: string | null;
  job_finished_at: string | null;
  decision_outcome: string | null;
  decision_reason_code: string | null;
  decision_trigger_signal: string | null;
  ledger_requests: number;
  ledger_settled: number;
  ledger_unknown: number;
  ledger_not_reported: number;
  ledger_gateway_error: number;
  ledger_settled_input_tokens: number;
  ledger_settled_cache_read_input_tokens: number;
  ledger_settled_cache_creation_input_tokens: number;
  ledger_settled_output_tokens: number;
  ledger_settled_total_tokens: number;
  ledger_first_observed_at: string | null;
  missing_ledger_effects: number;
}

const FAILED_JOB_STATUSES = new Set(["failed", "timeout", "orphan", "cancelled"]);
const FAILED_DECISION_OUTCOMES = new Set(["failed", "rejected_preflight"]);
const SLOT_COUNT_KEYS = [
  "running_count",
  "waiting_human_count",
  "idle_count",
  "completed_count",
  "failed_count",
  "paused_count",
  "scheduled_count",
] as const;

const UNAVAILABLE_PROVIDER_COST: ProviderCostMeasurement = {
  status: "unavailable",
  amount_usd: null,
  currency: null,
  basis: "provider_cost_not_recorded",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function asNonNegativeInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : 0;
}

function asOptionalPositiveInt(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asIso(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function stablePrettyJson(value: unknown): string {
  return JSON.stringify(JSON.parse(stableJsonStringify(value)), null, 2);
}

function measureRequestInput(payload: Record<string, unknown> | null): SizeMeasurement {
  const prompt = payload?.dispatched_prompt;
  if (typeof prompt === "string" && prompt.length > 0) {
    return {
      status: "recorded",
      bytes: Buffer.byteLength(prompt, "utf8"),
      chars: prompt.length,
      basis: "persisted_dispatched_prompt",
    };
  }
  return {
    status: "unavailable",
    bytes: null,
    chars: null,
    basis: "not_recorded",
  };
}

function measureSummarySize(
  payload: Record<string, unknown> | null,
  canReadFindings: boolean,
): { measurement: SummarySizeMeasurement; summaryObject: Record<string, unknown> | null } {
  const summaryObject = isPlainRecord(payload?.project_summary) ? payload.project_summary : null;
  if (!summaryObject) {
    return {
      measurement: {
        status: "unavailable",
        bytes: null,
        chars: null,
        basis: "not_recorded",
        sections: [],
      },
      summaryObject: null,
    };
  }

  let serialized: string;
  try {
    serialized = stablePrettyJson(summaryObject);
  } catch {
    return {
      measurement: {
        status: "unavailable",
        bytes: null,
        chars: null,
        basis: "not_recorded",
        sections: [],
      },
      summaryObject: null,
    };
  }

  const sections: SummarySectionMetric[] = [];
  for (const key of SUMMARY_SECTION_KEYS) {
    if (!(key in summaryObject)) continue;
    const isFindingsSection = key === "findings_summary" || key === "recent_confirmed_findings";
    if (isFindingsSection && !canReadFindings) continue;
    const sectionValue = summaryObject[key];
    let sectionSerialized = "null";
    try {
      sectionSerialized = stablePrettyJson(sectionValue ?? null);
    } catch {
      continue;
    }
    let count: number | null;
    if (Array.isArray(sectionValue)) {
      count = sectionValue.length;
    } else if (isPlainRecord(sectionValue)) {
      count = Object.keys(sectionValue).length;
    } else {
      count = null;
    }
    sections.push({
      key,
      count,
      bytes: Buffer.byteLength(sectionSerialized, "utf8"),
    });
  }

  return {
    measurement: {
      status: "recorded",
      bytes: Buffer.byteLength(serialized, "utf8"),
      chars: serialized.length,
      basis: "reserialized_persisted_project_summary",
      sections,
    },
    summaryObject,
  };
}

function buildProviderUsageMeasurement(counts: {
  requests: number;
  settled: number;
  unknown: number;
  not_reported: number;
  gateway_error: number;
  missing_ledger_effects: number;
  settled_input_tokens: number;
  settled_cache_read_input_tokens: number;
  settled_cache_creation_input_tokens: number;
  settled_output_tokens: number;
  settled_total_tokens: number;
}): ProviderUsageMeasurement {
  const { requests, settled, unknown, not_reported, gateway_error, missing_ledger_effects } = counts;
  if (requests === 0 && missing_ledger_effects === 0) {
    return {
      status: "unavailable",
      basis: "not_recorded",
      requests: 0,
      settled: 0,
      unknown: 0,
      not_reported: 0,
      gateway_error: 0,
      missing_ledger_effects: 0,
      input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      output_tokens: null,
      total_tokens: null,
    };
  }
  if (settled === 0) {
    return {
      status: "unknown",
      basis: requests > 0 ? "provider_usage_ledger" : "gateway_effect_without_ledger",
      requests,
      settled,
      unknown,
      not_reported,
      gateway_error,
      missing_ledger_effects,
      input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      output_tokens: null,
      total_tokens: null,
    };
  }
  const complete = unknown === 0 && not_reported === 0 && missing_ledger_effects === 0;
  return {
    status: complete ? "complete" : "partial",
    basis: "provider_usage_ledger",
    requests,
    settled,
    unknown,
    not_reported,
    gateway_error,
    missing_ledger_effects,
    input_tokens: counts.settled_input_tokens,
    cache_read_input_tokens: counts.settled_cache_read_input_tokens,
    cache_creation_input_tokens: counts.settled_cache_creation_input_tokens,
    output_tokens: counts.settled_output_tokens,
    total_tokens: counts.settled_total_tokens,
  };
}

function hasRuntimeContextTruncation(runtimeEvidence: unknown): boolean {
  if (!isPlainRecord(runtimeEvidence)) return false;
  if (runtimeEvidence.graph_truncated === true) return true;
  const context = isPlainRecord(runtimeEvidence.context) ? runtimeEvidence.context : null;
  const transforms = context && Array.isArray(context.transforms) ? context.transforms : [];
  for (const item of transforms) {
    if (!isPlainRecord(item)) continue;
    const omission = isPlainRecord(item.omission) ? item.omission : null;
    if (omission?.truncated === true) return true;
    if (Array.isArray(item.compactions) && item.compactions.length > 0) return true;
  }
  return false;
}

function evaluateIntegrityFlags(input: {
  payload: Record<string, unknown> | null;
  summaryObject: Record<string, unknown> | null;
  canReadFindings: boolean;
  requestInput: SizeMeasurement;
  summarySize: SummarySizeMeasurement;
  providerUsage: ProviderUsageMeasurement;
  jobStartedAt: string | null;
  jobStatus: string;
  decisionOutcome: string | null;
  decisionReasonCode: string | null;
}): SummaryIntegrityFlag[] {
  const flags: SummaryIntegrityFlag[] = [];
  const seen = new Set<SummaryIntegrityCode>();
  const add = (category: SummaryIntegrityCategory, code: SummaryIntegrityCode) => {
    if (seen.has(code)) return;
    seen.add(code);
    flags.push({ category, code });
  };

  const { summaryObject, payload } = input;
  if (summaryObject) {
    const findingsSummary = isPlainRecord(summaryObject.findings_summary) ? summaryObject.findings_summary : null;
    if (input.canReadFindings && findingsSummary?.truncated === true) {
      add("truncated", "summary_findings_truncated");
    }

    const slots = isPlainRecord(summaryObject.slots) ? summaryObject.slots : null;
    if (slots) {
      const totalCanvases = SLOT_COUNT_KEYS.reduce((sum, key) => sum + asNonNegativeInt(slots[key]), 0);
      const canvasesLen = Array.isArray(summaryObject.canvases) ? summaryObject.canvases.length : 0;
      if (totalCanvases > canvasesLen || canvasesLen > SUMMARY_CANVASES_LIMIT) {
        add("truncated", "summary_canvases_truncated");
      }

      const waitingHumanCount = asNonNegativeInt(slots.waiting_human_count);
      const waitingHumanLen = Array.isArray(summaryObject.waiting_human_tasks)
        ? summaryObject.waiting_human_tasks.length
        : 0;
      if (waitingHumanCount > waitingHumanLen || waitingHumanLen > SUMMARY_WAITING_HUMAN_LIMIT) {
        add("truncated", "summary_waiting_human_truncated");
      }
    }

    const goalMessages = Array.isArray(summaryObject.goal_messages) ? summaryObject.goal_messages : [];
    if (goalMessages.some((m) => isPlainRecord(m) && typeof m.body === "string" && m.body.length >= SUMMARY_MESSAGE_BODY_CHAR_LIMIT)) {
      add("truncated", "summary_message_body_truncated");
    }

    const recentDecisions = Array.isArray(summaryObject.recent_decisions) ? summaryObject.recent_decisions : [];
    if (
      recentDecisions.some(
        (d) => isPlainRecord(d) && typeof d.reason_detail === "string" && d.reason_detail.length >= SUMMARY_DECISION_DETAIL_CHAR_LIMIT,
      )
    ) {
      add("truncated", "summary_decision_detail_truncated");
    }
  }

  if (hasRuntimeContextTruncation(payload?.runtime_evidence)) {
    add("truncated", "runtime_context_truncated");
  }

  if (input.summarySize.status === "unavailable") {
    add("omitted", "summary_missing");
  }
  if (input.requestInput.status === "unavailable") {
    add("omitted", "request_input_missing");
  }
  if (input.providerUsage.not_reported > 0) {
    add("omitted", "usage_not_reported");
  }
  if (input.providerUsage.unknown > 0) {
    add("omitted", "usage_unknown");
  }
  if (input.providerUsage.missing_ledger_effects > 0 || (input.jobStartedAt !== null && input.providerUsage.requests === 0)) {
    add("omitted", "usage_ledger_missing");
  }

  if (input.decisionReasonCode === "stale_state_fingerprint") {
    add("stale", "stale_state_fingerprint");
  } else if (input.decisionReasonCode === "stale_goal_revision") {
    add("stale", "stale_goal_revision");
  } else if (input.decisionReasonCode === "autopilot_paused_or_closed") {
    add("stale", "autopilot_state_changed");
  }

  if (FAILED_JOB_STATUSES.has(input.jobStatus)) {
    add("failed", "job_failed");
  }
  if (input.decisionOutcome !== null && FAILED_DECISION_OUTCOMES.has(input.decisionOutcome)) {
    add("failed", "decision_failed");
  }
  if (input.providerUsage.gateway_error > 0) {
    add("failed", "gateway_error");
  }

  return flags;
}

function resolveIntegrityStatus(
  flags: readonly SummaryIntegrityFlag[],
  providerUsage: ProviderUsageMeasurement,
): "complete" | "incomplete" | "stale" | "failed" {
  if (flags.some((f) => f.category === "failed")) return "failed";
  if (flags.some((f) => f.category === "stale")) return "stale";
  if (flags.length > 0 || providerUsage.status !== "complete") return "incomplete";
  return "complete";
}

interface AggregateAccumulator {
  runs: number;
  requestRecordedRuns: number;
  requestUnavailableRuns: number;
  requestTotalBytes: number;
  requestMaxBytes: number | null;
  summaryRecordedRuns: number;
  summaryUnavailableRuns: number;
  summaryTotalBytes: number;
  summaryMaxBytes: number | null;
  requests: number;
  settled: number;
  unknown: number;
  not_reported: number;
  gateway_error: number;
  missing_ledger_effects: number;
  settled_input_tokens: number;
  settled_cache_read_input_tokens: number;
  settled_cache_creation_input_tokens: number;
  settled_output_tokens: number;
  settled_total_tokens: number;
  complete_runs: number;
  truncated_runs: number;
  omitted_runs: number;
  stale_runs: number;
  failed_runs: number;
}

function createAccumulator(): AggregateAccumulator {
  return {
    runs: 0,
    requestRecordedRuns: 0,
    requestUnavailableRuns: 0,
    requestTotalBytes: 0,
    requestMaxBytes: null,
    summaryRecordedRuns: 0,
    summaryUnavailableRuns: 0,
    summaryTotalBytes: 0,
    summaryMaxBytes: null,
    requests: 0,
    settled: 0,
    unknown: 0,
    not_reported: 0,
    gateway_error: 0,
    missing_ledger_effects: 0,
    settled_input_tokens: 0,
    settled_cache_read_input_tokens: 0,
    settled_cache_creation_input_tokens: 0,
    settled_output_tokens: 0,
    settled_total_tokens: 0,
    complete_runs: 0,
    truncated_runs: 0,
    omitted_runs: 0,
    stale_runs: 0,
    failed_runs: 0,
  };
}

function addRunToAccumulator(acc: AggregateAccumulator, run: SummaryAuditRun): void {
  acc.runs += 1;

  if (run.request_input.status === "recorded" && run.request_input.bytes !== null) {
    acc.requestRecordedRuns += 1;
    acc.requestTotalBytes += run.request_input.bytes;
    acc.requestMaxBytes = acc.requestMaxBytes === null
      ? run.request_input.bytes
      : Math.max(acc.requestMaxBytes, run.request_input.bytes);
  } else {
    acc.requestUnavailableRuns += 1;
  }

  if (run.summary_size.status === "recorded" && run.summary_size.bytes !== null) {
    acc.summaryRecordedRuns += 1;
    acc.summaryTotalBytes += run.summary_size.bytes;
    acc.summaryMaxBytes = acc.summaryMaxBytes === null
      ? run.summary_size.bytes
      : Math.max(acc.summaryMaxBytes, run.summary_size.bytes);
  } else {
    acc.summaryUnavailableRuns += 1;
  }

  acc.requests += run.provider_usage.requests;
  acc.settled += run.provider_usage.settled;
  acc.unknown += run.provider_usage.unknown;
  acc.not_reported += run.provider_usage.not_reported;
  acc.gateway_error += run.provider_usage.gateway_error;
  acc.missing_ledger_effects += run.provider_usage.missing_ledger_effects;

  if (run.provider_usage.status === "complete" || run.provider_usage.status === "partial") {
    acc.settled_input_tokens += run.provider_usage.input_tokens ?? 0;
    acc.settled_cache_read_input_tokens += run.provider_usage.cache_read_input_tokens ?? 0;
    acc.settled_cache_creation_input_tokens += run.provider_usage.cache_creation_input_tokens ?? 0;
    acc.settled_output_tokens += run.provider_usage.output_tokens ?? 0;
    acc.settled_total_tokens += run.provider_usage.total_tokens ?? 0;
  }

  const hasTruncated = run.integrity.flags.some((f) => f.category === "truncated");
  const hasOmitted = run.integrity.flags.some((f) => f.category === "omitted");
  const hasStale = run.integrity.flags.some((f) => f.category === "stale");
  const hasFailed = run.integrity.flags.some((f) => f.category === "failed");

  if (hasTruncated) acc.truncated_runs += 1;
  if (hasOmitted) acc.omitted_runs += 1;
  if (hasStale) acc.stale_runs += 1;
  if (hasFailed) acc.failed_runs += 1;
  if (run.integrity.flags.length === 0 && run.provider_usage.status === "complete") {
    acc.complete_runs += 1;
  }
}

function finalizeAccumulator(acc: AggregateAccumulator): SummaryAuditAggregateMetrics {
  return {
    runs: acc.runs,
    request_input: {
      recorded_runs: acc.requestRecordedRuns,
      unavailable_runs: acc.requestUnavailableRuns,
      total_bytes: acc.requestRecordedRuns > 0 ? acc.requestTotalBytes : null,
      max_bytes: acc.requestMaxBytes,
    },
    summary_size: {
      recorded_runs: acc.summaryRecordedRuns,
      unavailable_runs: acc.summaryUnavailableRuns,
      total_bytes: acc.summaryRecordedRuns > 0 ? acc.summaryTotalBytes : null,
      max_bytes: acc.summaryMaxBytes,
    },
    provider_usage: buildProviderUsageMeasurement({
      requests: acc.requests,
      settled: acc.settled,
      unknown: acc.unknown,
      not_reported: acc.not_reported,
      gateway_error: acc.gateway_error,
      missing_ledger_effects: acc.missing_ledger_effects,
      settled_input_tokens: acc.settled_input_tokens,
      settled_cache_read_input_tokens: acc.settled_cache_read_input_tokens,
      settled_cache_creation_input_tokens: acc.settled_cache_creation_input_tokens,
      settled_output_tokens: acc.settled_output_tokens,
      settled_total_tokens: acc.settled_total_tokens,
    }),
    provider_cost: { ...UNAVAILABLE_PROVIDER_COST },
    integrity_counts: {
      complete_runs: acc.complete_runs,
      truncated_runs: acc.truncated_runs,
      omitted_runs: acc.omitted_runs,
      stale_runs: acc.stale_runs,
      failed_runs: acc.failed_runs,
    },
  };
}

export function buildDashboardSummaryAudit(input: {
  window: UsageWindow;
  rows: readonly SummaryAuditSourceRow[];
  canReadTasks?: boolean;
  canReadFindings?: boolean;
}): DashboardSummaryAudit {
  const { window } = input;
  const canReadTasks = input.canReadTasks === true;
  const canReadFindings = input.canReadFindings === true;

  const totalsAcc = createAccumulator();
  const seriesAcc = new Map(window.days.map((date) => [date, createAccumulator()]));
  const projectAcc = new Map<string, { id: string; name: string; latest_recorded_at: string; acc: AggregateAccumulator }>();
  const allRuns: SummaryAuditRun[] = [];

  for (const row of input.rows) {
    const payload = parseJsonObject(row.payload_json);
    const recordedAt = row.ledger_first_observed_at ?? row.job_started_at ?? row.job_created_at;
    const requestInput = measureRequestInput(payload);
    const { measurement: summarySize, summaryObject } = measureSummarySize(payload, canReadFindings);
    const providerUsage = buildProviderUsageMeasurement({
      requests: asNonNegativeInt(row.ledger_requests),
      settled: asNonNegativeInt(row.ledger_settled),
      unknown: asNonNegativeInt(row.ledger_unknown),
      not_reported: asNonNegativeInt(row.ledger_not_reported),
      gateway_error: asNonNegativeInt(row.ledger_gateway_error),
      missing_ledger_effects: asNonNegativeInt(row.missing_ledger_effects),
      settled_input_tokens: asNonNegativeInt(row.ledger_settled_input_tokens),
      settled_cache_read_input_tokens: asNonNegativeInt(row.ledger_settled_cache_read_input_tokens),
      settled_cache_creation_input_tokens: asNonNegativeInt(row.ledger_settled_cache_creation_input_tokens),
      settled_output_tokens: asNonNegativeInt(row.ledger_settled_output_tokens),
      settled_total_tokens: asNonNegativeInt(row.ledger_settled_total_tokens),
    });

    const decisionOutcome = asNonEmptyString(row.decision_outcome);
    const decisionReasonCode = asNonEmptyString(row.decision_reason_code);
    const flags = evaluateIntegrityFlags({
      payload,
      summaryObject,
      canReadFindings,
      requestInput,
      summarySize,
      providerUsage,
      jobStartedAt: row.job_started_at,
      jobStatus: row.job_status,
      decisionOutcome,
      decisionReasonCode,
    });

    const run: SummaryAuditRun = {
      job_id: row.job_id,
      project_id: row.project_id,
      project_name: row.project_name,
      recorded_at: recordedAt,
      job_created_at: row.job_created_at,
      job_started_at: row.job_started_at,
      job_finished_at: row.job_finished_at,
      goal_round_number: asOptionalPositiveInt(payload?.goal_round_number),
      goal_revision: asOptionalPositiveInt(payload?.goal_revision),
      trigger_signal: asNonEmptyString(row.decision_trigger_signal) ?? asNonEmptyString(payload?.trigger_signal),
      job_status: row.job_status,
      decision_outcome: decisionOutcome,
      decision_reason_code: decisionReasonCode,
      request_input: requestInput,
      summary_size: summarySize,
      provider_usage: providerUsage,
      provider_cost: { ...UNAVAILABLE_PROVIDER_COST },
      integrity: {
        status: resolveIntegrityStatus(flags, providerUsage),
        flags,
      },
    };

    allRuns.push(run);
    addRunToAccumulator(totalsAcc, run);

    const date = dayKey(recordedAt);
    const dayBucket = date ? seriesAcc.get(date) : undefined;
    if (dayBucket) addRunToAccumulator(dayBucket, run);

    let projectBucket = projectAcc.get(row.project_id);
    if (!projectBucket) {
      projectBucket = {
        id: row.project_id,
        name: row.project_name,
        latest_recorded_at: recordedAt,
        acc: createAccumulator(),
      };
      projectAcc.set(row.project_id, projectBucket);
    } else if (recordedAt > projectBucket.latest_recorded_at) {
      projectBucket.latest_recorded_at = recordedAt;
    }
    addRunToAccumulator(projectBucket.acc, run);
  }

  allRuns.sort((left, right) =>
    right.recorded_at.localeCompare(left.recorded_at)
    || right.job_id.localeCompare(left.job_id));

  const projects: SummaryAuditProjectRow[] = [...projectAcc.values()]
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      latest_recorded_at: entry.latest_recorded_at,
      ...finalizeAccumulator(entry.acc),
    }))
    .sort((left, right) =>
      right.runs - left.runs
      || right.latest_recorded_at.localeCompare(left.latest_recorded_at)
      || left.id.localeCompare(right.id))
    .slice(0, SUMMARY_AUDIT_MAX_PROJECTS);

  return {
    generated_at: window.now.toISOString(),
    calendar_timezone: DASHBOARD_CALENDAR_TIMEZONE,
    period: window.period,
    range: {
      start: window.start.toISOString(),
      end: window.endExclusive.toISOString(),
      days: window.days,
    },
    read_only: true,
    integrity_scope: canReadFindings ? "all_sections" : "visible_sections_only",
    totals: finalizeAccumulator(totalsAcc),
    series: window.days.map((date) => ({
      date,
      ...finalizeAccumulator(seriesAcc.get(date)!),
    })),
    projects,
    run_details_visible: canReadTasks,
    runs: canReadTasks ? allRuns.slice(0, SUMMARY_AUDIT_MAX_RUNS) : [],
  };
}

export async function loadDashboardSummaryAudit(input: {
  window: UsageWindow;
  projectId?: string | null;
  canReadTasks?: boolean;
  canReadFindings?: boolean;
}): Promise<DashboardSummaryAudit> {
  const projectId = input.projectId ?? null;
  const rows = await sql.begin("isolation level repeatable read read only", async (tx) => {
    return tx<Record<string, unknown>[]>`
      SELECT
        j.id AS job_id,
        j.project_id,
        p.name AS project_name,
        j.status AS job_status,
        j.payload_json,
        j.created_at AS job_created_at,
        j.started_at AS job_started_at,
        j.finished_at AS job_finished_at,
        dec.outcome AS decision_outcome,
        dec.reason_code AS decision_reason_code,
        dec.trigger_signal AS decision_trigger_signal,
        COALESCE(ledger.requests, 0) AS ledger_requests,
        COALESCE(ledger.settled, 0) AS ledger_settled,
        COALESCE(ledger.unknown, 0) AS ledger_unknown,
        COALESCE(ledger.not_reported, 0) AS ledger_not_reported,
        COALESCE(ledger.gateway_error, 0) AS ledger_gateway_error,
        COALESCE(ledger.settled_input_tokens, 0) AS ledger_settled_input_tokens,
        COALESCE(ledger.settled_cache_read_input_tokens, 0) AS ledger_settled_cache_read_input_tokens,
        COALESCE(ledger.settled_cache_creation_input_tokens, 0) AS ledger_settled_cache_creation_input_tokens,
        COALESCE(ledger.settled_output_tokens, 0) AS ledger_settled_output_tokens,
        COALESCE(ledger.settled_total_tokens, 0) AS ledger_settled_total_tokens,
        ledger.first_observed_at AS ledger_first_observed_at,
        COALESCE(unlinked.missing_ledger_effects, 0) AS missing_ledger_effects
      FROM jobs j
      JOIN projects p ON p.id = j.project_id
      LEFT JOIN LATERAL (
        SELECT d.outcome, d.reason_code, d.trigger_signal, d.created_at
        FROM project_autodispatch_decisions d
        WHERE d.decision_job_id = j.id
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT 1
      ) dec ON true
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS requests,
          COUNT(*) FILTER (WHERE u.settlement_status = 'settled')::int AS settled,
          COUNT(*) FILTER (WHERE u.settlement_status = 'unknown')::int AS unknown,
          COUNT(*) FILTER (WHERE u.settlement_status = 'not_reported')::int AS not_reported,
          COUNT(*) FILTER (WHERE u.source = 'gateway_error')::int AS gateway_error,
          COALESCE(SUM(u.input_tokens) FILTER (WHERE u.settlement_status = 'settled'), 0)::bigint AS settled_input_tokens,
          COALESCE(SUM(u.cache_read_input_tokens) FILTER (WHERE u.settlement_status = 'settled'), 0)::bigint AS settled_cache_read_input_tokens,
          COALESCE(SUM(u.cache_creation_input_tokens) FILTER (WHERE u.settlement_status = 'settled'), 0)::bigint AS settled_cache_creation_input_tokens,
          COALESCE(SUM(u.output_tokens) FILTER (WHERE u.settlement_status = 'settled'), 0)::bigint AS settled_output_tokens,
          COALESCE(SUM(u.total_tokens) FILTER (WHERE u.settlement_status = 'settled'), 0)::bigint AS settled_total_tokens,
          MIN(u.observed_at) AS first_observed_at
        FROM job_usage_ledger u
        WHERE u.job_id = j.id
      ) ledger ON true
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS missing_ledger_effects
        FROM job_attempt_effects e
        LEFT JOIN job_usage_ledger u
          ON u.attempt_id = e.attempt_id AND u.effect_id = e.effect_id
        WHERE e.job_id = j.id
          AND e.effect_kind = 'gateway_model_request'
          AND u.id IS NULL
      ) unlinked ON true
      WHERE j.type = 'goal_dispatcher'
        AND (${projectId}::uuid IS NULL OR j.project_id = ${projectId}::uuid)
        AND COALESCE(ledger.first_observed_at, j.started_at, j.created_at) >= ${input.window.start}
        AND COALESCE(ledger.first_observed_at, j.started_at, j.created_at) < ${input.window.endExclusive}
      ORDER BY COALESCE(ledger.first_observed_at, j.started_at, j.created_at) DESC, j.id DESC`;
  });

  return buildDashboardSummaryAudit({
    window: input.window,
    canReadTasks: input.canReadTasks === true,
    canReadFindings: input.canReadFindings === true,
    rows: rows.map((row) => ({
      job_id: String(row.job_id ?? ""),
      project_id: String(row.project_id ?? ""),
      project_name: String(row.project_name ?? ""),
      job_status: String(row.job_status ?? ""),
      payload_json: row.payload_json,
      job_created_at: asIso(row.job_created_at) ?? input.window.now.toISOString(),
      job_started_at: asIso(row.job_started_at),
      job_finished_at: asIso(row.job_finished_at),
      decision_outcome: asNonEmptyString(row.decision_outcome),
      decision_reason_code: asNonEmptyString(row.decision_reason_code),
      decision_trigger_signal: asNonEmptyString(row.decision_trigger_signal),
      ledger_requests: asNonNegativeInt(row.ledger_requests),
      ledger_settled: asNonNegativeInt(row.ledger_settled),
      ledger_unknown: asNonNegativeInt(row.ledger_unknown),
      ledger_not_reported: asNonNegativeInt(row.ledger_not_reported),
      ledger_gateway_error: asNonNegativeInt(row.ledger_gateway_error),
      ledger_settled_input_tokens: asNonNegativeInt(row.ledger_settled_input_tokens),
      ledger_settled_cache_read_input_tokens: asNonNegativeInt(row.ledger_settled_cache_read_input_tokens),
      ledger_settled_cache_creation_input_tokens: asNonNegativeInt(row.ledger_settled_cache_creation_input_tokens),
      ledger_settled_output_tokens: asNonNegativeInt(row.ledger_settled_output_tokens),
      ledger_settled_total_tokens: asNonNegativeInt(row.ledger_settled_total_tokens),
      ledger_first_observed_at: asIso(row.ledger_first_observed_at),
      missing_ledger_effects: asNonNegativeInt(row.missing_ledger_effects),
    })),
  });
}

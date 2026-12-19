import { z } from "zod";
import { RuntimeProfileOverridePayload } from "./agent-runtime-profile.js";
import { TaskContract } from "./task-contract.js";

const controlChars = /[\u0000-\u001F\u007F]/;
const safeText = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(
    (value) => !controlChars.test(value),
    { message: "Text field must not contain control characters" },
  );

export const AUTOMATION_TRIGGER_KINDS = ["schedule", "event"] as const;
export type AutomationTriggerKind = typeof AUTOMATION_TRIGGER_KINDS[number];

export const AUTOMATION_EVENT_TYPES = [
  "shared_asset.version_published",
  "project_task.converged",
  "project_task.blocked",
] as const;
export type AutomationEventType = typeof AUTOMATION_EVENT_TYPES[number];

export const AUTOMATION_WORK_DEDUPE_MODES = ["per_rule", "shared_delivery_unit"] as const;
export type AutomationWorkDedupeMode = typeof AUTOMATION_WORK_DEDUPE_MODES[number];

export const AUTOMATION_RECEIPT_TRIGGER_KINDS = ["schedule", "event", "manual_override"] as const;
export type AutomationReceiptTriggerKind = typeof AUTOMATION_RECEIPT_TRIGGER_KINDS[number];

export const AUTOMATION_RECEIPT_OUTCOMES = [
  "created",
  "deduplicated",
  "skipped",
  "blocked",
  "missed_slot",
  "failed",
] as const;
export type AutomationReceiptOutcome = typeof AUTOMATION_RECEIPT_OUTCOMES[number];

export const DELIVERY_BATCH_MODES = ["static", "iso_week", "iso_date"] as const;
export type DeliveryBatchMode = typeof DELIVERY_BATCH_MODES[number];

export const DELIVERY_BASELINE_STATUSES = [
  "matched",
  "version_mismatch",
  "object_mismatch",
  "unverified_missing_version",
  "unverified_missing_baseline",
] as const;
export type DeliveryBaselineStatus = typeof DELIVERY_BASELINE_STATUSES[number];

export const DELIVERY_VERDICTS = [
  "accepted",
  "insufficient_evidence",
  "not_satisfied",
  "needs_human",
  "in_progress",
] as const;
export type DeliveryVerdict = typeof DELIVERY_VERDICTS[number];

export const AutomationEventFilterSchema = z.object({
  logical_key_prefix: safeText(1, 240).optional(),
  asset_id: z.string().uuid().optional(),
  object_key: safeText(1, 240).optional(),
  delivery_batch: safeText(1, 120).optional(),
  check_item_key: safeText(1, 120).optional(),
}).strict();
export type AutomationEventFilter = z.infer<typeof AutomationEventFilterSchema>;

export const AutomationPreconditionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("required_shared_assets"),
    logical_keys: z.array(safeText(1, 240)).max(20).default([]),
    asset_ids: z.array(z.string().uuid()).max(20).default([]),
  }).strict().superRefine((value, ctx) => {
    if (value.logical_keys.length === 0 && value.asset_ids.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "required_shared_assets precondition requires at least one logical_key or asset_id",
      });
    }
  }),
  z.object({
    kind: z.literal("external_probe"),
    probe_key: z.string().trim().min(1).max(120).regex(/^[a-z0-9][a-z0-9._:-]{0,119}$/),
    timeout_ms: z.number().int().min(100).max(15_000).default(3_000),
  }).strict(),
]);
export type AutomationPrecondition = z.infer<typeof AutomationPreconditionSchema>;

export const AutomationDeliveryDefaultsSchema = z.object({
  delivery_batch_mode: z.enum(DELIVERY_BATCH_MODES).default("static"),
  delivery_batch: safeText(1, 120).optional(),
  object_key: safeText(1, 240).optional(),
  target_asset_id: z.string().uuid().optional(),
  target_version: safeText(1, 80).optional(),
  check_item_key: safeText(1, 120).optional(),
}).strict();
export type AutomationDeliveryDefaults = z.infer<typeof AutomationDeliveryDefaultsSchema>;

export const AutomationRuleTemplateSchema = z.object({
  title_template: safeText(1, 200),
  content_template: z.string().trim().min(1).max(16_000),
  allow_egress: z.boolean().optional(),
  task_contract: TaskContract,
  environment: z.object({
    software: safeText(1, 80).optional(),
    version: safeText(1, 80).optional(),
  }).strict().optional(),
  runtime_profile: RuntimeProfileOverridePayload.optional(),
  delivery_defaults: AutomationDeliveryDefaultsSchema.optional(),
}).strict();
export type AutomationRuleTemplate = z.infer<typeof AutomationRuleTemplateSchema>;

function isValidIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const CreateAutomationRuleBodySchema = z.object({
  name: safeText(1, 120),
  description: z.string().trim().max(2_000).default(""),
  enabled: z.boolean().default(true),
  trigger_kind: z.enum(AUTOMATION_TRIGGER_KINDS),
  cron_expr: safeText(5, 100).optional(),
  timezone: safeText(1, 80).optional(),
  misfire_grace_seconds: z.number().int().min(0).max(86_400).default(300),
  event_type: z.enum(AUTOMATION_EVENT_TYPES).optional(),
  event_filter: AutomationEventFilterSchema.default({}),
  work_dedupe_mode: z.enum(AUTOMATION_WORK_DEDUPE_MODES).default("per_rule"),
  allow_automation_chain: z.boolean().default(false),
  max_chain_depth: z.number().int().min(1).max(10).default(3),
  max_dispatches_per_window: z.number().int().min(1).max(500).default(20),
  dispatch_window_seconds: z.number().int().min(60).max(2_592_000).default(86_400),
  precondition: AutomationPreconditionSchema.nullable().optional(),
  template: AutomationRuleTemplateSchema,
}).strict().superRefine((body, ctx) => {
  if (body.trigger_kind === "schedule") {
    if (!body.cron_expr) {
      ctx.addIssue({ code: "custom", path: ["cron_expr"], message: "周期触发规则必须提供 cron_expr" });
    }
    const tz = body.timezone ?? "Asia/Shanghai";
    if (!isValidIanaTimeZone(tz)) {
      ctx.addIssue({ code: "custom", path: ["timezone"], message: `不支持的时区：${tz}` });
    }
    if (body.event_type !== undefined) {
      ctx.addIssue({ code: "custom", path: ["event_type"], message: "周期触发规则不得同时设置 event_type" });
    }
  } else {
    if (!body.event_type) {
      ctx.addIssue({ code: "custom", path: ["event_type"], message: "事件触发规则必须提供 event_type" });
    }
    if (body.cron_expr !== undefined) {
      ctx.addIssue({ code: "custom", path: ["cron_expr"], message: "事件触发规则不得同时设置 cron_expr" });
    }
  }
});
export type CreateAutomationRuleBody = z.infer<typeof CreateAutomationRuleBodySchema>;

export const PatchAutomationRuleBodySchema = z.object({
  name: safeText(1, 120).optional(),
  description: z.string().trim().max(2_000).optional(),
  enabled: z.boolean().optional(),
  cron_expr: safeText(5, 100).optional(),
  timezone: safeText(1, 80).optional(),
  misfire_grace_seconds: z.number().int().min(0).max(86_400).optional(),
  event_type: z.enum(AUTOMATION_EVENT_TYPES).optional(),
  event_filter: AutomationEventFilterSchema.optional(),
  work_dedupe_mode: z.enum(AUTOMATION_WORK_DEDUPE_MODES).optional(),
  allow_automation_chain: z.boolean().optional(),
  max_chain_depth: z.number().int().min(1).max(10).optional(),
  max_dispatches_per_window: z.number().int().min(1).max(500).optional(),
  dispatch_window_seconds: z.number().int().min(60).max(2_592_000).optional(),
  precondition: AutomationPreconditionSchema.nullable().optional(),
  template: AutomationRuleTemplateSchema.optional(),
}).strict().superRefine((body, ctx) => {
  if (body.timezone !== undefined && !isValidIanaTimeZone(body.timezone)) {
    ctx.addIssue({ code: "custom", path: ["timezone"], message: `不支持的时区：${body.timezone}` });
  }
});
export type PatchAutomationRuleBody = z.infer<typeof PatchAutomationRuleBodySchema>;

export const ManualTriggerAutomationRuleBodySchema = z.object({
  reason: safeText(1, 500),
  client_override_key: safeText(1, 120).optional(),
  delivery_batch: safeText(1, 120).optional(),
  object_key: safeText(1, 240).optional(),
  target_asset_id: z.string().uuid().optional(),
  target_version: safeText(1, 80).optional(),
  check_item_key: safeText(1, 120).optional(),
}).strict();
export type ManualTriggerAutomationRuleBody = z.infer<typeof ManualTriggerAutomationRuleBodySchema>;

export interface DeliveryCitationEvidence {
  source: "report_citation" | "job_shared_asset";
  asset_id: string | null;
  logical_key: string | null;
  version: number | null;
  version_label: string | null;
  source_id: string;
  job_id: string | null;
  created_at: string | null;
}

export interface DeliverySummaryItem {
  canvas_id: string;
  project_id: string;
  project_name: string;
  title: string;
  canvas_status: string;
  created_at: string;
  delivery_batch: string | null;
  check_item_key: string | null;
  expected_baseline: {
    declared: boolean;
    target_asset_id: string | null;
    object_key: string | null;
    target_version: string | null;
    source: "task_contract_delivery" | "task_contract_baseline" | "none";
  };
  /** Self-declared baseline from task.result proposal; informational only and never used to satisfy baseline_status. */
  declared_baseline: string | null;
  /** Asset bindings from failed/running/unrelated jobs on the same canvas; background context only, never used for matching. */
  context_asset_bindings: DeliveryCitationEvidence[];
  actual_citation: {
    asset_id: string | null;
    logical_key: string | null;
    version: number | null;
    version_label: string | null;
    source: DeliveryCitationEvidence["source"] | null;
    source_id: string | null;
    citations: DeliveryCitationEvidence[];
  };
  catalog_latest: {
    asset_id: string | null;
    logical_key: string | null;
    current_version: number | null;
    newer_than_expected: boolean;
  };
  baseline_status: DeliveryBaselineStatus;
  baseline_reason: string;
  delivery_verdict: DeliveryVerdict;
  verdict_reason: string;
  verdict_sources: Array<{
    kind: "goal_review" | "task_result" | "finding_verify" | "human_wait" | "job_state";
    id: string;
    label: string;
    status: string;
  }>;
  period_compliant: boolean;
  needs_human_reason: string | null;
  latest_job_id: string | null;
  latest_job_status: string | null;
  automation_origin: {
    rule_id: string | null;
    receipt_id: string | null;
    trigger_kind: string | null;
  } | null;
}

export interface SharedBlockerTaskRef {
  canvas_id: string;
  project_id: string;
  project_name: string;
  title: string;
  job_id: string | null;
  job_status: string | null;
  detail: string;
  updated_at: string | null;
}

export interface SharedPlatformBlockerGroup {
  cause_code: string;
  cause_label: string;
  platform_status: "active" | "recovered";
  platform_evidence: string[];
  affected_total: number;
  still_blocked_count: number;
  resumed_count: number;
  still_blocked_tasks: SharedBlockerTaskRef[];
  resumed_tasks: SharedBlockerTaskRef[];
}

export interface DeliverySummarySourceAccess {
  assets_readable: boolean;
  findings_readable: boolean;
  platform_ops_readable: boolean;
}

export interface DeliverySummaryResponse {
  generated_at: string;
  scope: {
    mode: "project" | "global";
    project_id: string | null;
    delivery_batch: string | null;
  };
  source_access: DeliverySummarySourceAccess;
  counts: {
    total_tasks: number;
    period_compliant: number;
    baseline_matched: number;
    baseline_version_mismatch: number;
    baseline_object_mismatch: number;
    baseline_unverified_missing_version: number;
    baseline_unverified_missing_baseline: number;
    verdict_accepted: number;
    verdict_insufficient_evidence: number;
    verdict_not_satisfied: number;
    verdict_needs_human: number;
    verdict_in_progress: number;
    shared_blocker_still_blocked_tasks: number;
  };
  available_batches: string[];
  shared_blockers: SharedPlatformBlockerGroup[];
  items: DeliverySummaryItem[];
  truncated: boolean;
}

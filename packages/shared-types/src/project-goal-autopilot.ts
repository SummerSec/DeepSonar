import { z } from "zod";
import { TaskContract } from "./task-contract.js";

const controlChars = /[\u0000-\u001F\u007F]/;
const safeSingleLineText = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(
    (value) => !controlChars.test(value),
    { message: "Text field must not contain control characters" },
  );

const safeMultiLineText = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(
    (value) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value),
    { message: "Text field must not contain disallowed control characters" },
  );

export const DEFAULT_MAX_DISPATCH_PER_WAKE = 1;
export const MIN_MAX_DISPATCH_PER_WAKE = 1;
export const MAX_MAX_DISPATCH_PER_WAKE = 5;

export const GOAL_ROUND_STATUSES = [
  "active",
  "paused",
  "achieved",
  "superseded",
] as const;
export type GoalRoundStatus = typeof GOAL_ROUND_STATUSES[number];

export const GOAL_SLEEP_REASON_CODES = [
  "goal_achieved",
  "waiting_human",
  "platform_blocked",
  "no_progress_halted",
  "user_paused",
  "insufficient_inputs",
] as const;
export type GoalSleepReasonCode = typeof GOAL_SLEEP_REASON_CODES[number];

export const AUTODISPATCH_TRIGGER_SIGNALS = [
  "task_completed",
  "task_failed",
  "task_idle",
  "task_blocked",
  "project_idle",
  "goal_updated",
  "goal_round_started",
  "human_replied",
  "asset_published",
  "platform_recovered",
  "manual_recheck",
] as const;
export type AutodispatchTriggerSignal = typeof AUTODISPATCH_TRIGGER_SIGNALS[number];

export const AUTODISPATCH_DECISION_OUTCOMES = [
  "dispatched",
  "slept",
  "suspended_platform",
  "skipped_no_change",
  "rejected_preflight",
  "failed",
] as const;
export type AutodispatchDecisionOutcome = typeof AUTODISPATCH_DECISION_OUTCOMES[number];

export const GOAL_DISPATCHER_ROLE_NAME = "goal_dispatcher" as const;
export const GOAL_DISPATCHER_TRIGGER_SOURCE = "goal_autodispatch" as const;
export const PROPOSE_NEXT_TASKS_OPERATION = "propose_next_tasks" as const;
export const ENTER_IDLE_SLEEP_OPERATION = "enter_idle_sleep" as const;

export const PutProjectGoalBodySchema = z.object({
  goal_text: safeMultiLineText(1, 4_000),
  max_dispatch_per_wake: z
    .number()
    .int()
    .min(MIN_MAX_DISPATCH_PER_WAKE)
    .max(MAX_MAX_DISPATCH_PER_WAKE)
    .optional(),
}).strict();
export type PutProjectGoalBody = z.infer<typeof PutProjectGoalBodySchema>;

export const CreateProjectGoalRoundBodySchema = z.object({
  goal_text: safeMultiLineText(1, 4_000),
  max_dispatch_per_wake: z
    .number()
    .int()
    .min(MIN_MAX_DISPATCH_PER_WAKE)
    .max(MAX_MAX_DISPATCH_PER_WAKE)
    .optional(),
}).strict();
export type CreateProjectGoalRoundBody = z.infer<typeof CreateProjectGoalRoundBodySchema>;

export const PatchProjectGoalStateBodySchema = z.object({
  action: z.enum(["pause", "resume", "recheck"]),
}).strict();
export type PatchProjectGoalStateBody = z.infer<typeof PatchProjectGoalStateBodySchema>;

export const CreateProjectGoalMessageBodySchema = z.object({
  body: safeMultiLineText(1, 4_000),
  message_id: z.string().uuid().optional(),
  goal_round_id: z.string().uuid().optional(),
}).strict();
export type CreateProjectGoalMessageBody = z.infer<typeof CreateProjectGoalMessageBodySchema>;

export const ProposedTaskAssetInputSchema = z.object({
  version_id: z.string().uuid(),
  content_sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

export const ProposedNextTaskItemSchema = z.object({
  title: safeSingleLineText(1, 200),
  content: safeMultiLineText(1, 16_000),
  dedupe_rationale: safeSingleLineText(1, 500),
  allow_egress: z.boolean().optional(),
  task_contract: TaskContract.optional(),
  environment: z.object({
    software: safeSingleLineText(1, 80).optional(),
    version: safeSingleLineText(1, 80).optional(),
  }).strict().optional(),
  shared_asset_inputs: z.array(ProposedTaskAssetInputSchema).max(20).optional(),
}).strict();
export type ProposedNextTaskItem = z.infer<typeof ProposedNextTaskItemSchema>;

export const ProposeNextTasksPayload = z.object({
  tasks: z.array(ProposedNextTaskItemSchema).min(1).max(MAX_MAX_DISPATCH_PER_WAKE),
  summary: safeSingleLineText(1, 500),
}).strict();
export type ProposeNextTasksInput = z.infer<typeof ProposeNextTasksPayload>;

export const EnterIdleSleepPayload = z.object({
  reason_code: z.enum(["goal_achieved", "waiting_human", "insufficient_inputs"]),
  reason_detail: safeMultiLineText(1, 1_000),
}).strict();
export type EnterIdleSleepInput = z.infer<typeof EnterIdleSleepPayload>;

export interface ProjectSlotBreakdown {
  project_limit: number;
  occupied_slots: number;
  free_slots: number;
  running_count: number;
  waiting_human_count: number;
  idle_count: number;
  completed_count: number;
  failed_count: number;
  paused_count: number;
  scheduled_count: number;
}

export interface ProjectGoalRoundItem {
  id: string;
  project_id: string;
  round_number: number;
  revision: number;
  goal_text: string;
  max_dispatch_per_wake: number;
  status: GoalRoundStatus;
  autopilot_enabled: boolean;
  sleep_reason_code: GoalSleepReasonCode | null;
  sleep_reason_detail: string | null;
  consecutive_no_progress: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectGoalRevisionItem {
  id: string;
  goal_round_id: string;
  revision: number;
  goal_text: string;
  max_dispatch_per_wake: number;
  changed_by: string | null;
  created_at: string;
}

export interface ProjectGoalMessageItem {
  id: string;
  project_id: string;
  goal_round_id: string;
  goal_revision: number;
  body: string;
  sent_by: string | null;
  created_at: string;
}

export const IN_FLIGHT_DECISION_JOB_STATUSES = [
  "pending",
  "claimed",
  "provisioning",
  "running",
] as const;
export type InFlightDecisionJobStatus = typeof IN_FLIGHT_DECISION_JOB_STATUSES[number];

export interface ProjectGoalDispatchedTaskRef {
  canvas_id: string;
  title: string;
}

export interface ProjectGoalInFlightDecisionJob {
  id: string;
  status: InFlightDecisionJobStatus;
  goal_round_id: string | null;
  goal_revision: number | null;
  trigger_signal: AutodispatchTriggerSignal | null;
  agent_cli: string | null;
  model: string | null;
  created_at: string;
  claimed_at: string | null;
  started_at: string | null;
  heartbeat_at: string | null;
  latest_event_type: string | null;
  latest_event_message: string | null;
  latest_event_at: string | null;
}

export interface ProjectGoalRecentDecisionJob {
  id: string;
  status: string;
  goal_round_id: string | null;
  goal_revision: number | null;
  trigger_signal: AutodispatchTriggerSignal | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface ProjectAutodispatchDecisionItem {
  id: string;
  project_id: string;
  goal_round_id: string;
  goal_revision: number;
  trigger_signal: AutodispatchTriggerSignal;
  trigger_canvas_id: string | null;
  decision_job_id: string | null;
  decision_job_status: string | null;
  decision_job_started_at: string | null;
  decision_job_finished_at: string | null;
  decision_job_error: string | null;
  outcome: AutodispatchDecisionOutcome;
  reason_code: string | null;
  reason_detail: string | null;
  dispatched_canvas_ids: string[];
  dispatched_tasks: ProjectGoalDispatchedTaskRef[];
  created_at: string;
}

export interface ProjectGoalAutopilotBlockerRef {
  canvas_id: string;
  title: string;
  reason: string;
}

export type ProjectGoalUiMode =
  | "unset"
  | "active"
  | "paused"
  | "achieved"
  | "waiting_human"
  | "platform_blocked";

export interface GoalAutopilotFindingSummaryCounts {
  confirmed_distinct_clusters: number;
  confirmed_raw_count: number;
  pending_or_verifying_count: number;
  needs_human_count: number;
  refuted_or_false_positive_count: number;
  inconclusive_count: number;
  truncated: boolean;
}

export interface GoalAutopilotConfirmedFindingItem {
  id: string;
  title: string;
  severity: string | null;
  verify_status: "confirmed";
  canvas_id: string | null;
  dedupe_cluster_id: string | null;
  cluster_confirmed_count: number;
}

export interface ProjectGoalAutopilotResponse {
  project_id: string;
  ui_mode: ProjectGoalUiMode;
  current_round: ProjectGoalRoundItem | null;
  slots: ProjectSlotBreakdown;
  findings_summary?: GoalAutopilotFindingSummaryCounts | null;
  recent_confirmed_findings?: GoalAutopilotConfirmedFindingItem[];
  in_flight_decision_job: ProjectGoalInFlightDecisionJob | null;
  latest_decision_job: ProjectGoalRecentDecisionJob | null;
  platform_blocker: {
    active: boolean;
    cause_code: string | null;
    cause_label: string | null;
    detail: string | null;
  };
  waiting_human_tasks: ProjectGoalAutopilotBlockerRef[];
  latest_decision: ProjectAutodispatchDecisionItem | null;
  decisions: ProjectAutodispatchDecisionItem[];
  messages: ProjectGoalMessageItem[];
  past_rounds: ProjectGoalRoundItem[];
}

export interface ProjectGoalWriteReceipt {
  view_omitted: true;
  project_id: string;
  goal_round_id: string;
  round_number: number;
  revision: number;
  status: GoalRoundStatus;
  autopilot_enabled: boolean;
  action?: "pause" | "resume" | "recheck";
  message_id?: string;
  created?: boolean;
  woke?: boolean;
}

export type ProjectGoalWriteResponse = ProjectGoalAutopilotResponse | ProjectGoalWriteReceipt;

export function isProjectGoalWriteReceipt(value: unknown): value is ProjectGoalWriteReceipt {
  return typeof value === "object"
    && value !== null
    && (value as { view_omitted?: unknown }).view_omitted === true;
}

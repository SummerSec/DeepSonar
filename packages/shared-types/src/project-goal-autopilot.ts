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

export const DEFAULT_MAX_CONCURRENT_TASKS = 1;
export const MIN_MAX_CONCURRENT_TASKS = 1;
export const MAX_MAX_CONCURRENT_TASKS = 5;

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
export const SUPERSEDE_BLOCKED_TASK_OPERATION = "supersede_blocked_task" as const;
export const ENTER_IDLE_SLEEP_OPERATION = "enter_idle_sleep" as const;

export const MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE = 1;

export const SELF_HEAL_CONFLICT_KINDS = [
  "egress_disabled_conflict",
  "missing_shared_asset_binding",
  "immutable_task_contract_or_env_conflict",
] as const;
export type SelfHealConflictKind = typeof SELF_HEAL_CONFLICT_KINDS[number];

export const PutProjectGoalBodySchema = z.object({
  goal_text: safeMultiLineText(1, 4_000),
  max_concurrent_tasks: z
    .number()
    .int()
    .min(MIN_MAX_CONCURRENT_TASKS)
    .max(MAX_MAX_CONCURRENT_TASKS)
    .optional(),
}).strict();
export type PutProjectGoalBody = z.infer<typeof PutProjectGoalBodySchema>;

export const CreateProjectGoalRoundBodySchema = z.object({
  goal_text: safeMultiLineText(1, 4_000),
  max_concurrent_tasks: z
    .number()
    .int()
    .min(MIN_MAX_CONCURRENT_TASKS)
    .max(MAX_MAX_CONCURRENT_TASKS)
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
  title: safeSingleLineText(1, 200).describe(
    "任务标题（必填，单行 1..200 字符）。不得与当前活跃、等待人工、暂停或定时任务标题重复。",
  ),
  content: safeMultiLineText(1, 16_000).describe(
    "自包含的任务目标与执行说明（必填，1..16000 字符）。应写清范围、预期产出与证据要求。",
  ),
  dedupe_rationale: safeSingleLineText(1, 500).describe(
    "非重复依据（必填，单行 1..500 字符）。说明本任务与已有画布相比覆盖了哪一新切面。",
  ),
  kind: z.enum(["standard", "compose"]).optional().describe(
    "可选：任务类型，默认 standard。设为 compose 时必须同时提供 2..8 条去重 seed_finding_ids，仅用于跨中低危原语受控串链。",
  ),
  seed_finding_ids: z.array(z.string().uuid()).min(2).max(8).optional().describe(
    "仅 kind='compose' 必填：2..8 条不同去重簇且位于同组件/相邻攻击面的未否定原语 Finding UUID（来自 composable_primitive_groups）。standard 任务严禁携带。",
  ),
  allow_egress: z.boolean().optional().describe(
    "可选：是否允许新画布子作业出网。默认继承项目规则 project_runtime_policy.allow_egress——通常应省略。"
    + "画布创建时该属性会永久冻结写入画布与全部子作业快照，创建后不可中途补开或为单个 Worker 单独放行。"
    + "显式设为 false 会禁止全部子作业出网，并禁用 requires_egress=true 的专用运行时镜像（如 Chrome 审计/测试/模糊测试/ASAN 镜像）；"
    + "当运行镜像未预装目标源码且无本地源码、共享资产或工作区快照时，会导致整条画布锁死在 waiting_human。"
    + "若项目规则 allow_egress=false，严禁设为 true 越权扩网（内核会直接拒绝）。",
  ),
  task_contract: TaskContract.optional().describe(
    "可选：任务级结构化契约。省略时不附加契约；一旦传入会在创建时预检并永久冻结不可变。"
    + "误配与项目环境或出网规则不兼容的契约会导致预检拒绝或后续执行阻塞。",
  ),
  environment: z.object({
    software: safeSingleLineText(1, 80).optional().describe("目标软件名（可选，1..80 字符）。"),
    version: safeSingleLineText(1, 80).optional().describe("目标软件版本（可选，1..80 字符）。"),
  }).strict().optional().describe(
    "可选：目标软件与版本信息。省略时自动继承项目默认环境；传入后随画布冻结不可变，错填会误导分析与复现环境。",
  ),
  shared_asset_inputs: z.array(ProposedTaskAssetInputSchema).max(20).optional().describe(
    "可选：创建入口 Job 时预挂的项目活跃共享资产列表（最多 20 项，须从 active_shared_assets 成对复制 version_id 与 content_sha256）。"
    + "省略时不预挂，且创建后不可自动补挂到已有入口 Job；目标依赖共享源码包或材料且不出网时漏传会导致阻塞。",
  ),
}).strict().superRefine((item, ctx) => {
  const kind = item.kind ?? "standard";
  if (kind === "standard" && item.seed_finding_ids !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["seed_finding_ids"],
      message: "standard 任务禁止携带 seed_finding_ids。",
    });
  }
  if (kind === "compose") {
    if (!item.seed_finding_ids || item.seed_finding_ids.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["seed_finding_ids"],
        message: "compose 任务必须提供 2..8 条去重的 seed_finding_ids。",
      });
      return;
    }
    const lower = item.seed_finding_ids.map((id) => id.toLowerCase());
    if (new Set(lower).size !== lower.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["seed_finding_ids"],
        message: "seed_finding_ids 不得包含重复 UUID。",
      });
    }
  }
});
export type ProposedNextTaskItem = z.infer<typeof ProposedNextTaskItemSchema>;

export const ProposeNextTasksPayload = z.object({
  tasks: z.array(ProposedNextTaskItemSchema).min(1).max(MAX_MAX_CONCURRENT_TASKS),
  summary: safeSingleLineText(1, 500),
}).strict().superRefine((data, ctx) => {
  const composeCount = data.tasks.filter((task) => task.kind === "compose").length;
  if (composeCount > 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["tasks"],
      message: "单次唤醒最多允许派发 1 个 compose 任务。",
    });
  }
});
export type ProposeNextTasksInput = z.infer<typeof ProposeNextTasksPayload>;

export interface GoalAutopilotComposablePrimitiveItem {
  id: string;
  title: string;
  location: string | null;
  severity: string | null;
  verify_status: string;
  disposition: string;
  canvas_id: string | null;
  dedupe_cluster_key: string;
  created_at: string;
}

export interface GoalAutopilotComposablePrimitiveGroup {
  asset_key: string;
  distinct_cluster_count: number;
  suggested_seed_finding_ids: string[];
  seed_fingerprint: string;
  active_canvas_id: string | null;
  cooldown_canvas_id: string | null;
  primitives: GoalAutopilotComposablePrimitiveItem[];
}

export const SupersedeBlockedTaskPayload = z.object({
  blocked_canvas_id: safeSingleLineText(1, 128).describe(
    "仅选当前目标轮次由 goal_dispatcher 派发且 self_heal_eligible=true 的 waiting_human 画布。所有等待作业都须有开放的 platform_blocker/authorization 请求。不得替换有活跃作业、未决外部效果、人工回复或已确认发现的画布。",
  ),
  conflict_kind: z.enum(SELF_HEAL_CONFLICT_KINDS).describe(
    "结构化不可逆配置冲突类别：egress_disabled_conflict（项目允许出网但画布被误冻结为 allow_egress=false）、"
    + "missing_shared_asset_binding（漏挂项目活跃共享资产）、"
    + "immutable_task_contract_or_env_conflict（修正 task_contract 或 environment 时还须恢复已授权的出网或补挂缺失的项目活跃资产）。",
  ),
  reason: safeMultiLineText(1, 1_000).describe(
    "可核查审计说明（1..1000 字符）：说明为何属不可逆初始化误配、本次修正了哪项配置、且修正完全在项目既有授权内。",
  ),
  replacement_task: ProposedNextTaskItemSchema.describe(
    "修正后的重建任务定义。请省略 allow_egress 以继承项目默认规则，或仅在项目允许出网时显式设为 true。",
  ),
}).strict();
export type SupersedeBlockedTaskInput = z.infer<typeof SupersedeBlockedTaskPayload>;

export const GOAL_AUTOPILOT_SEVERITY_BUCKETS = [
  "critical",
  "high",
  "medium",
  "low",
  "unset",
] as const;
export type GoalAutopilotSeverityBucket = typeof GOAL_AUTOPILOT_SEVERITY_BUCKETS[number];

export interface GoalAutopilotSeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unset: number;
}

export interface GoalAutopilotRoundProgressSummary {
  round_id: string;
  round_number: number;
  round_started_at: string;
  dispatched_canvas_count: number;
  completed_canvas_count: number;
  active_confirmed_distinct_clusters: number;
  active_confirmed_by_severity: GoalAutopilotSeverityCounts;
}

export const GoalFindingThresholdBasisSchema = z.object({
  kind: z.literal("finding_threshold"),
  scope: z.enum(["project_cumulative", "current_round"]).describe(
    "计数范围：project_cumulative=全项目累计已确认簇；current_round=仅本轮开启后新增的已确认簇。",
  ),
  severities: z
    .array(z.enum(GOAL_AUTOPILOT_SEVERITY_BUCKETS))
    .min(1)
    .max(GOAL_AUTOPILOT_SEVERITY_BUCKETS.length)
    .refine(
      (items) => new Set(items).size === items.length,
      { message: "severities must not contain duplicates" },
    )
    .describe("目标要求计入的严重度分桶（非空去重，取自 critical/high/medium/low/unset）。"),
  include_archived: z.boolean().optional().describe(
    "可选：是否计入整簇均已归档（archived）的已确认簇，默认 false。",
  ),
  claimed_count: z.number().int().positive().describe(
    "模型依据 findings_summary 核对出的目标严重度去重簇总数（必须与服务端实时 SQL 核验一致）。",
  ),
}).strict();

export const GoalDeliverableCompletedBasisSchema = z.object({
  kind: z.literal("deliverable_completed"),
  completed_canvas_ids: z
    .array(safeSingleLineText(1, 128))
    .min(1)
    .max(20)
    .refine(
      (items) => new Set(items).size === items.length,
      { message: "completed_canvas_ids must not contain duplicates" },
    )
    .describe("支撑非漏洞数量类目标达成的已完成画布 ID 列表（1..20 项去重，须属于本项目且处于 completed/analysis_complete）。"),
}).strict();

export const GoalAchievementBasisSchema = z.discriminatedUnion("kind", [
  GoalFindingThresholdBasisSchema,
  GoalDeliverableCompletedBasisSchema,
]);
export type GoalAchievementBasis = z.infer<typeof GoalAchievementBasisSchema>;

export const EnterIdleSleepPayload = z.object({
  reason_code: z.enum(["goal_achieved", "waiting_human", "insufficient_inputs"]),
  reason_detail: safeMultiLineText(1, 1_000),
  achievement_basis: GoalAchievementBasisSchema.optional().describe(
    "仅 reason_code=goal_achieved 时必填且须通过服务端实时校验；waiting_human 与 insufficient_inputs 禁止提供。",
  ),
}).strict().superRefine((data, ctx) => {
  if (data.reason_code === "goal_achieved" && !data.achievement_basis) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["achievement_basis"],
      message: "reason_code=goal_achieved 时必须提供结构化 achievement_basis。",
    });
  }
  if (data.reason_code !== "goal_achieved" && data.achievement_basis !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["achievement_basis"],
      message: `reason_code=${data.reason_code} 时禁止提供 achievement_basis。`,
    });
  }
});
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
  max_concurrent_tasks: number;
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
  max_concurrent_tasks: number;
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
  active_confirmed_distinct_clusters: number;
  archived_confirmed_distinct_clusters: number;
  active_confirmed_by_severity: GoalAutopilotSeverityCounts;
  current_round: GoalAutopilotRoundProgressSummary | null;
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
  disposition: string;
  in_current_round: boolean;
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

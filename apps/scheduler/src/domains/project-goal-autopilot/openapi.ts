/**
 * OpenAPI operation and schema definitions for ADR-0034 project goal autopilot (目标驱动).
 */

import {
  AUTODISPATCH_DECISION_OUTCOMES,
  AUTODISPATCH_TRIGGER_SIGNALS,
  GOAL_ROUND_STATUSES,
  GOAL_SLEEP_REASON_CODES,
  IN_FLIGHT_DECISION_JOB_STATUSES,
  MAX_MAX_CONCURRENT_TASKS,
  MIN_MAX_CONCURRENT_TASKS,
} from "@deepsonar/shared-types";
export interface ProjectGoalAutopilotOpenApiOp {
  method: "get" | "post" | "put" | "patch" | "delete";
  path: string;
  summary: string;
  description?: string;
  scope?: string | null;
  tags: string[];
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  responses?: Record<string, unknown>;
  successStatus?: "200" | "201" | "202";
}

const UuidSchema = { type: "string", format: "uuid" };
const DateTimeSchema = { type: "string", format: "date-time" };
const ErrorRefSchema = { $ref: "#/components/schemas/Error" };
const GoalWriteResponseSchema = {
  oneOf: [
    { $ref: "#/components/schemas/ProjectGoalAutopilotResponse" },
    { $ref: "#/components/schemas/ProjectGoalWriteReceipt" },
  ],
};

const ProjectGoalRoundItemSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "project_id",
    "round_number",
    "revision",
    "goal_text",
    "max_concurrent_tasks",
    "status",
    "autopilot_enabled",
    "sleep_reason_code",
    "sleep_reason_detail",
    "consecutive_no_progress",
    "created_by",
    "updated_by",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: UuidSchema,
    project_id: UuidSchema,
    round_number: { type: "integer", minimum: 1 },
    revision: { type: "integer", minimum: 1 },
    goal_text: { type: "string", minLength: 1, maxLength: 4000 },
    max_concurrent_tasks: {
      type: "integer",
      minimum: MIN_MAX_CONCURRENT_TASKS,
      maximum: MAX_MAX_CONCURRENT_TASKS,
    },
    status: { type: "string", enum: [...GOAL_ROUND_STATUSES] },
    autopilot_enabled: { type: "boolean" },
    sleep_reason_code: { type: "string", nullable: true, enum: [...GOAL_SLEEP_REASON_CODES, null] },
    sleep_reason_detail: { type: "string", nullable: true },
    consecutive_no_progress: { type: "integer", minimum: 0 },
    created_by: { type: "string", nullable: true },
    updated_by: { type: "string", nullable: true },
    created_at: DateTimeSchema,
    updated_at: DateTimeSchema,
  },
};

const ProjectGoalMessageItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "project_id", "goal_round_id", "goal_revision", "body", "sent_by", "created_at"],
  properties: {
    id: UuidSchema,
    project_id: UuidSchema,
    goal_round_id: UuidSchema,
    goal_revision: { type: "integer", minimum: 1 },
    body: { type: "string", minLength: 1, maxLength: 4000 },
    sent_by: { type: "string", nullable: true },
    created_at: DateTimeSchema,
  },
};

const ProjectGoalSlotBreakdownSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "project_limit",
    "occupied_slots",
    "free_slots",
    "running_count",
    "waiting_human_count",
    "idle_count",
    "completed_count",
    "failed_count",
    "paused_count",
    "scheduled_count",
  ],
  properties: {
    project_limit: { type: "integer", minimum: 0 },
    occupied_slots: { type: "integer", minimum: 0 },
    free_slots: { type: "integer", minimum: 0 },
    running_count: { type: "integer", minimum: 0 },
    waiting_human_count: { type: "integer", minimum: 0 },
    idle_count: { type: "integer", minimum: 0 },
    completed_count: { type: "integer", minimum: 0 },
    failed_count: { type: "integer", minimum: 0 },
    paused_count: { type: "integer", minimum: 0 },
    scheduled_count: { type: "integer", minimum: 0 },
  },
};

const ProjectAutodispatchDecisionItemSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "project_id",
    "goal_round_id",
    "goal_revision",
    "trigger_signal",
    "trigger_canvas_id",
    "decision_job_id",
    "decision_job_status",
    "decision_job_started_at",
    "decision_job_finished_at",
    "decision_job_error",
    "outcome",
    "reason_code",
    "reason_detail",
    "dispatched_canvas_ids",
    "dispatched_tasks",
    "created_at",
  ],
  properties: {
    id: UuidSchema,
    project_id: UuidSchema,
    goal_round_id: UuidSchema,
    goal_revision: { type: "integer", minimum: 1 },
    trigger_signal: { type: "string", enum: [...AUTODISPATCH_TRIGGER_SIGNALS] },
    trigger_canvas_id: { type: "string", nullable: true },
    decision_job_id: { type: "string", format: "uuid", nullable: true },
    decision_job_status: { type: "string", nullable: true },
    decision_job_started_at: { type: "string", format: "date-time", nullable: true },
    decision_job_finished_at: { type: "string", format: "date-time", nullable: true },
    decision_job_error: { type: "string", nullable: true },
    outcome: { type: "string", enum: [...AUTODISPATCH_DECISION_OUTCOMES] },
    reason_code: { type: "string", nullable: true },
    reason_detail: { type: "string", nullable: true },
    dispatched_canvas_ids: { type: "array", items: { type: "string" } },
    dispatched_tasks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["canvas_id", "title"],
        properties: {
          canvas_id: { type: "string" },
          title: { type: "string" },
        },
      },
    },
    created_at: DateTimeSchema,
  },
};

export const PROJECT_GOAL_AUTOPILOT_OPENAPI_SCHEMAS: Record<string, unknown> = {
  GoalAutopilotSeverityCounts: {
    type: "object",
    additionalProperties: false,
    description: "按 findings.severity 对齐的分桶计数（critical/high/medium/low/unset）。",
    required: ["critical", "high", "medium", "low", "unset"],
    properties: {
      critical: { type: "integer", minimum: 0 },
      high: { type: "integer", minimum: 0 },
      medium: { type: "integer", minimum: 0 },
      low: { type: "integer", minimum: 0 },
      unset: { type: "integer", minimum: 0 },
    },
  },
  GoalAutopilotRoundProgressSummary: {
    type: "object",
    additionalProperties: false,
    description: "当前目标轮次确定性进度汇总。",
    required: [
      "round_id",
      "round_number",
      "round_started_at",
      "dispatched_canvas_count",
      "completed_canvas_count",
      "active_confirmed_distinct_clusters",
      "active_confirmed_by_severity",
    ],
    properties: {
      round_id: UuidSchema,
      round_number: { type: "integer", minimum: 1 },
      round_started_at: DateTimeSchema,
      dispatched_canvas_count: { type: "integer", minimum: 0 },
      completed_canvas_count: { type: "integer", minimum: 0 },
      active_confirmed_distinct_clusters: { type: "integer", minimum: 0 },
      active_confirmed_by_severity: { $ref: "#/components/schemas/GoalAutopilotSeverityCounts" },
    },
  },
  GoalAutopilotFindingSummaryCounts: {
    type: "object",
    additionalProperties: false,
    description: "项目 Finding 汇总计数；仅在调用方具备 findings:read 时返回。",
    required: [
      "confirmed_distinct_clusters",
      "confirmed_raw_count",
      "active_confirmed_distinct_clusters",
      "archived_confirmed_distinct_clusters",
      "active_confirmed_by_severity",
      "current_round",
      "pending_or_verifying_count",
      "needs_human_count",
      "refuted_or_false_positive_count",
      "inconclusive_count",
      "truncated",
    ],
    properties: {
      confirmed_distinct_clusters: { type: "integer", minimum: 0 },
      confirmed_raw_count: { type: "integer", minimum: 0 },
      active_confirmed_distinct_clusters: { type: "integer", minimum: 0 },
      archived_confirmed_distinct_clusters: { type: "integer", minimum: 0 },
      active_confirmed_by_severity: { $ref: "#/components/schemas/GoalAutopilotSeverityCounts" },
      current_round: {
        $ref: "#/components/schemas/GoalAutopilotRoundProgressSummary",
        nullable: true,
      },
      pending_or_verifying_count: { type: "integer", minimum: 0 },
      needs_human_count: { type: "integer", minimum: 0 },
      refuted_or_false_positive_count: { type: "integer", minimum: 0 },
      inconclusive_count: { type: "integer", minimum: 0 },
      truncated: { type: "boolean" },
    },
  },
  GoalAutopilotConfirmedFindingItem: {
    type: "object",
    additionalProperties: false,
    description: "最近确认的 Finding 摘要条目；仅在调用方具备 findings:read 时返回。",
    required: [
      "id",
      "title",
      "severity",
      "verify_status",
      "disposition",
      "in_current_round",
      "canvas_id",
      "dedupe_cluster_id",
      "cluster_confirmed_count",
    ],
    properties: {
      id: UuidSchema,
      title: { type: "string" },
      severity: { type: "string", nullable: true },
      verify_status: { type: "string", enum: ["confirmed"] },
      disposition: { type: "string" },
      in_current_round: { type: "boolean" },
      canvas_id: { type: "string", nullable: true },
      dedupe_cluster_id: { type: "string", nullable: true },
      cluster_confirmed_count: { type: "integer", minimum: 1 },
    },
  },
  PutProjectGoalBody: {
    type: "object",
    additionalProperties: false,
    required: ["goal_text"],
    properties: {
      goal_text: {
        type: "string",
        minLength: 1,
        maxLength: 4000,
        description: "项目目标正文，支持多行 Markdown/纯文本（1–4000 字符，禁止控制字符）。",
      },
      max_concurrent_tasks: {
        type: "integer",
        minimum: MIN_MAX_CONCURRENT_TASKS,
        maximum: MAX_MAX_CONCURRENT_TASKS,
        description: "同时在途任务（画布）上限（1–5）；首次创建默认 1，更新省略时保持当前值。与项目/全局 Agent 并发上限 maxConcurrentJobs / maxJobsPerProject 解耦。",
      },
    },
  },
  CreateProjectGoalRoundBody: {
    type: "object",
    additionalProperties: false,
    required: ["goal_text"],
    properties: {
      goal_text: {
        type: "string",
        minLength: 1,
        maxLength: 4000,
        description: "新一轮项目目标正文，支持多行文本（1–4000 字符）。",
      },
      max_concurrent_tasks: {
        type: "integer",
        minimum: MIN_MAX_CONCURRENT_TASKS,
        maximum: MAX_MAX_CONCURRENT_TASKS,
        description: "新一轮同时在途任务（画布）上限（1–5）；省略时默认 1。与项目/全局 Agent 并发上限 maxConcurrentJobs / maxJobsPerProject 解耦。",
      },
    },
  },
  PatchProjectGoalStateBody: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["pause", "resume", "recheck"],
        description: "pause=暂停后续目标驱动派发；resume=恢复推进；recheck=立即重新评估。",
      },
    },
  },
  CreateProjectGoalMessageBody: {
    type: "object",
    additionalProperties: false,
    required: ["body"],
    properties: {
      body: {
        type: "string",
        minLength: 1,
        maxLength: 4000,
        description: "补充回复或人工指引正文，支持多行文本（1–4000 字符）。",
      },
      message_id: {
        ...UuidSchema,
        description: "可选幂等 UUID；同 ID 同内容返回 200 且不重复创建，同 ID 异内容返回 409 GOAL_MESSAGE_ID_CONFLICT。",
      },
      goal_round_id: {
        ...UuidSchema,
        description: "可选目标轮次绑定校验；与当前轮次不一致时返回 409 GOAL_ROUND_CHANGED。",
      },
    },
  },
  ProjectGoalWriteReceipt: {
    type: "object",
    additionalProperties: false,
    description: "仅具备 tasks:write 但缺少 tasks:read 时返回的最小写回执。",
    required: [
      "view_omitted",
      "project_id",
      "goal_round_id",
      "round_number",
      "revision",
      "status",
      "autopilot_enabled",
    ],
    properties: {
      view_omitted: { type: "boolean", enum: [true] },
      project_id: UuidSchema,
      goal_round_id: UuidSchema,
      round_number: { type: "integer", minimum: 1 },
      revision: { type: "integer", minimum: 1 },
      status: { type: "string", enum: [...GOAL_ROUND_STATUSES] },
      autopilot_enabled: { type: "boolean" },
      action: { type: "string", enum: ["pause", "resume", "recheck"] },
      message_id: UuidSchema,
      created: { type: "boolean" },
      woke: { type: "boolean" },
    },
  },
  ProjectGoalAutopilotResponse: {
    type: "object",
    additionalProperties: false,
    required: [
      "project_id",
      "ui_mode",
      "current_round",
      "slots",
      "in_flight_decision_job",
      "latest_decision_job",
      "platform_blocker",
      "waiting_human_tasks",
      "latest_decision",
      "decisions",
      "messages",
      "past_rounds",
    ],
    properties: {
      project_id: UuidSchema,
      ui_mode: {
        type: "string",
        enum: ["unset", "active", "paused", "achieved", "waiting_human", "platform_blocked"],
      },
      current_round: { ...ProjectGoalRoundItemSchema, nullable: true },
      slots: ProjectGoalSlotBreakdownSchema,
      findings_summary: {
        $ref: "#/components/schemas/GoalAutopilotFindingSummaryCounts",
        nullable: true,
        description: "需要 findings:read；缺少该 scope 时为 null。",
      },
      recent_confirmed_findings: {
        type: "array",
        items: { $ref: "#/components/schemas/GoalAutopilotConfirmedFindingItem" },
        description: "需要 findings:read；缺少该 scope 时省略或返回空数组。",
      },
      in_flight_decision_job: {
        type: "object",
        nullable: true,
        additionalProperties: false,
        required: [
          "id",
          "status",
          "goal_round_id",
          "goal_revision",
          "trigger_signal",
          "agent_cli",
          "model",
          "created_at",
          "claimed_at",
          "started_at",
          "heartbeat_at",
          "latest_event_type",
          "latest_event_message",
          "latest_event_at",
        ],
        properties: {
          id: UuidSchema,
          status: { type: "string", enum: [...IN_FLIGHT_DECISION_JOB_STATUSES] },
          goal_round_id: { ...UuidSchema, nullable: true },
          goal_revision: { type: "integer", nullable: true },
          trigger_signal: { type: "string", nullable: true, enum: [...AUTODISPATCH_TRIGGER_SIGNALS, null] },
          agent_cli: { type: "string", nullable: true },
          model: { type: "string", nullable: true },
          created_at: DateTimeSchema,
          claimed_at: { type: "string", format: "date-time", nullable: true },
          started_at: { type: "string", format: "date-time", nullable: true },
          heartbeat_at: { type: "string", format: "date-time", nullable: true },
          latest_event_type: { type: "string", nullable: true },
          latest_event_message: { type: "string", nullable: true },
          latest_event_at: { type: "string", format: "date-time", nullable: true },
        },
      },
      latest_decision_job: {
        type: "object",
        nullable: true,
        additionalProperties: false,
        required: [
          "id",
          "status",
          "goal_round_id",
          "goal_revision",
          "trigger_signal",
          "error",
          "created_at",
          "started_at",
          "finished_at",
        ],
        properties: {
          id: UuidSchema,
          status: { type: "string" },
          goal_round_id: { ...UuidSchema, nullable: true },
          goal_revision: { type: "integer", nullable: true },
          trigger_signal: { type: "string", nullable: true, enum: [...AUTODISPATCH_TRIGGER_SIGNALS, null] },
          error: { type: "string", nullable: true },
          created_at: DateTimeSchema,
          started_at: { type: "string", format: "date-time", nullable: true },
          finished_at: { type: "string", format: "date-time", nullable: true },
        },
      },
      platform_blocker: {
        type: "object",
        additionalProperties: false,
        required: ["active", "cause_code", "cause_label", "detail"],
        properties: {
          active: { type: "boolean" },
          cause_code: { type: "string", nullable: true },
          cause_label: { type: "string", nullable: true },
          detail: { type: "string", nullable: true },
        },
      },
      waiting_human_tasks: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["canvas_id", "title", "reason"],
          properties: {
            canvas_id: { type: "string" },
            title: { type: "string" },
            reason: { type: "string" },
          },
        },
      },
      latest_decision: { ...ProjectAutodispatchDecisionItemSchema, nullable: true },
      decisions: { type: "array", items: ProjectAutodispatchDecisionItemSchema },
      messages: { type: "array", items: ProjectGoalMessageItemSchema },
      past_rounds: { type: "array", items: ProjectGoalRoundItemSchema },
    },
  },
};

export const PROJECT_GOAL_AUTOPILOT_OPERATIONS: ProjectGoalAutopilotOpenApiOp[] = [
  {
    method: "get",
    path: "/projects/{id}/goal-autopilot",
    summary: "读取项目目标驱动状态",
    description:
      "返回当前目标轮次、槽位统计、在途评估运行态、最近评估执行结果、平台阻塞信息、待人工任务、决策记录、人工回复与往期轮次。" +
      "需要 tasks:read；findings_summary 与 recent_confirmed_findings 仅在调用方具备 findings:read 时返回，否则为 null / 空数组。",
    scope: "tasks:read",
    tags: ["Project Goal Autopilot"],
    responses: {
      "200": { $ref: "#/components/schemas/ProjectGoalAutopilotResponse" },
    },
  },
  {
    method: "put",
    path: "/projects/{id}/goal-autopilot/goal",
    summary: "设定或修改当前轮次项目目标",
    description:
      "首次设定默认开启目标驱动与默认并发任务上限 1；修改递增修订并保留在途任务。并发任务上限仅限制同时运行的画布数，与 maxConcurrentJobs 解耦。" +
      "具备 tasks:read 时返回完整 ProjectGoalAutopilotResponse（findings_summary 与 recent_confirmed_findings 另需 findings:read）；" +
      "仅具备 tasks:write 时返回 ProjectGoalWriteReceipt（view_omitted=true）。" +
      "冲突码：409 PROJECT_ARCHIVED、409 GOAL_ROUND_ACHIEVED。",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
    body: { $ref: "#/components/schemas/PutProjectGoalBody" },
    successStatus: "200",
    responses: {
      "200": GoalWriteResponseSchema,
      "201": {
        description: "首次创建目标轮次成功",
        content: { "application/json": { schema: GoalWriteResponseSchema } },
      },
      "409": {
        description: "项目已归档（PROJECT_ARCHIVED）或当前轮次已达成（GOAL_ROUND_ACHIEVED）",
        content: { "application/json": { schema: ErrorRefSchema } },
      },
    },
  },
  {
    method: "post",
    path: "/projects/{id}/goal-autopilot/rounds",
    summary: "开启下一轮项目目标",
    description:
      "将上一轮保留为只读历史并默认开启新一轮目标驱动。" +
      "具备 tasks:read 时返回完整 ProjectGoalAutopilotResponse（findings_summary 与 recent_confirmed_findings 另需 findings:read）；" +
      "仅具备 tasks:write 时返回 ProjectGoalWriteReceipt（view_omitted=true）。" +
      "冲突码：409 PROJECT_ARCHIVED。",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
    body: { $ref: "#/components/schemas/CreateProjectGoalRoundBody" },
    successStatus: "201",
    responses: {
      "201": GoalWriteResponseSchema,
      "409": {
        description: "项目已归档（PROJECT_ARCHIVED）",
        content: { "application/json": { schema: ErrorRefSchema } },
      },
    },
  },
  {
    method: "patch",
    path: "/projects/{id}/goal-autopilot/state",
    summary: "暂停、恢复或手动重评项目目标驱动",
    description:
      "控制当前目标轮次的目标驱动状态（pause/resume/recheck），暂停不影响已在途任务的运行。" +
      "具备 tasks:read 时返回完整 ProjectGoalAutopilotResponse（findings_summary 与 recent_confirmed_findings 另需 findings:read）；" +
      "仅具备 tasks:write 时返回 ProjectGoalWriteReceipt（view_omitted=true）。" +
      "冲突码：409 PROJECT_ARCHIVED、409 GOAL_ROUND_CLOSED；未设置目标返回 404 GOAL_NOT_SET。",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
    body: { $ref: "#/components/schemas/PatchProjectGoalStateBody" },
    successStatus: "200",
    responses: {
      "200": GoalWriteResponseSchema,
      "409": {
        description: "项目已归档（PROJECT_ARCHIVED）或当前轮次已结束（GOAL_ROUND_CLOSED）",
        content: { "application/json": { schema: ErrorRefSchema } },
      },
    },
  },
  {
    method: "post",
    path: "/projects/{id}/goal-autopilot/messages",
    summary: "向当前项目目标轮次发送人工补充回复或指引",
    description:
      "目标驱动开启时刷新状态指纹并经 human_replied 唤醒新一轮 goal_dispatcher 评估；暂停态下仅持久保存不自动恢复。" +
      "具备 tasks:read 时返回完整 ProjectGoalAutopilotResponse（findings_summary 与 recent_confirmed_findings 另需 findings:read）；" +
      "仅具备 tasks:write 时返回 ProjectGoalWriteReceipt（view_omitted=true）。" +
      "首次写入返回 201，同 message_id 同内容幂等重放返回 200。" +
      "冲突码：409 PROJECT_ARCHIVED、409 GOAL_MESSAGE_ID_CONFLICT、409 GOAL_ROUND_CHANGED、409 GOAL_ROUND_CLOSED。",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
    body: { $ref: "#/components/schemas/CreateProjectGoalMessageBody" },
    successStatus: "201",
    responses: {
      "201": GoalWriteResponseSchema,
      "200": {
        description: "同 message_id 且同内容的幂等重放",
        content: { "application/json": { schema: GoalWriteResponseSchema } },
      },
      "409": {
        description: "项目已归档、message_id 冲突、轮次已切换或轮次已结束",
        content: { "application/json": { schema: ErrorRefSchema } },
      },
    },
  },
];

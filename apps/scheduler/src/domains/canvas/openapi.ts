import { CanvasLifecycleRollup, UnfinishedTaskDiagnosticKind } from "@deepsonar/shared-types";

export const LatestFinishedJobSchema = {
  type: "object",
  required: ["last_terminal_job_id", "last_terminal_job_status"],
  properties: {
    last_terminal_job_id: {
      type: "string", format: "uuid", nullable: true, readOnly: true,
      description: "优先取最近结束的工作。同刻按失联、失败、超时、取消、成功及创建时间和编号排序。无此工作时，编号和状态均为空。",
    },
    last_terminal_job_status: {
      type: "string", nullable: true, readOnly: true,
      enum: [...CanvasLifecycleRollup.shape.last_terminal_job_status.unwrap().options, null],
      description: "最近结束的工作状态。当前仍有工作或已有有效报告时，历史失败不代表任务失败。",
    },
  },
};

export const UnfinishedTaskDiagnosticSchema = {
  type: "object",
  readOnly: true,
  description: "任务级只读未收尾/中断诊断（#1822）；不构成自动重试或重放授权。",
  required: [
    "kind",
    "last_progress_source",
    "stop_reason",
    "blocker",
    "available_actions",
    "owner",
    "missing_evidence",
    "created_vs_finished_diverged",
    "last_terminal_job_id",
    "last_terminal_job_status",
    "last_created_job_id",
    "last_created_job_status",
    "read_only",
    "authorizes_retry",
  ],
  properties: {
    kind: { type: "string", enum: [...UnfinishedTaskDiagnosticKind.options] },
    last_progress_source: { type: "string" },
    stop_reason: { type: "string" },
    blocker: { type: "string", nullable: true },
    available_actions: { type: "array", items: { type: "string" } },
    owner: { type: "string" },
    missing_evidence: { type: "string", nullable: true },
    created_vs_finished_diverged: { type: "boolean" },
    last_terminal_job_id: { type: "string", format: "uuid", nullable: true },
    last_terminal_job_status: { type: "string", nullable: true },
    last_created_job_id: { type: "string", format: "uuid", nullable: true },
    last_created_job_status: { type: "string", nullable: true },
    read_only: { type: "boolean", enum: [true] },
    authorizes_retry: { type: "boolean", enum: [false] },
  },
};

export const CanvasWaitAttributionSchema = {
  type: "object",
  required: [
    "open_human_request_count",
    "answered_human_resume_count",
    "platform_recovery_wait_count",
  ],
  properties: {
    open_human_request_count: {
      type: "integer", minimum: 0, readOnly: true,
      description: "处于 waiting_human 且存在可回复开放人工请求的工作数（与 readJobHumanRequest 口径一致）。",
    },
    answered_human_resume_count: {
      type: "integer", minimum: 0, readOnly: true,
      description: "处于 waiting_human 且最新人工请求已回复、正在等待自动续接的工作数。",
    },
    platform_recovery_wait_count: {
      type: "integer", minimum: 0, readOnly: true,
      description: "处于 waiting_human、无开放/待续接人工请求且存在权威完成恢复移交回执的工作数。",
    },
  },
};

export const CanvasDetailResponseSchema = {
  type: "object",
  required: ["canvas"],
  properties: {
    canvas: {
      type: "object",
      required: [...LatestFinishedJobSchema.required, ...CanvasWaitAttributionSchema.required],
      properties: {
        ...LatestFinishedJobSchema.properties,
        ...CanvasWaitAttributionSchema.properties,
        unfinished_diagnostic: UnfinishedTaskDiagnosticSchema,
      },
    },
  },
};

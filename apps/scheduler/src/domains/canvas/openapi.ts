import { CanvasLifecycleRollup } from "@deepsonar/shared-types";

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
export const CanvasDetailResponseSchema = {
  type: "object", required: ["canvas"], properties: { canvas: LatestFinishedJobSchema },
};

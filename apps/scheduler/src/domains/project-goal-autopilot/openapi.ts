/**
 * OpenAPI operation definitions for ADR-0034 project goal autopilot.
 */

export interface ProjectGoalAutopilotOpenApiOp {
  method: "get" | "post" | "put" | "patch" | "delete";
  path: string;
  summary: string;
  scope: string | null;
  tags: string[];
}

export const PROJECT_GOAL_AUTOPILOT_OPERATIONS: ProjectGoalAutopilotOpenApiOp[] = [
  {
    method: "get",
    path: "/projects/{id}/goal-autopilot",
    summary: "读取项目目标自动补位状态（当前目标轮次、10 态槽位统计、在途评估运行态、最近评估执行结果、阻塞信息、决策记录与往期轮次）",
    scope: "tasks:read",
    tags: ["Project Goal Autopilot"],
  },
  {
    method: "put",
    path: "/projects/{id}/goal-autopilot/goal",
    summary: "设定或修改当前轮次项目目标（首次默认开启自动推进与默认任务数量 1；修改递增修订并保留在途任务）",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
  },
  {
    method: "post",
    path: "/projects/{id}/goal-autopilot/rounds",
    summary: "开启下一轮项目目标（将上一轮保留为只读历史并默认开启新一轮自动推进）",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
  },
  {
    method: "patch",
    path: "/projects/{id}/goal-autopilot/state",
    summary: "暂停、恢复或手动重评项目目标自动推进（不影响已在途任务的运行）",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
  },
  {
    method: "post",
    path: "/projects/{id}/goal-autopilot/messages",
    summary: "向当前项目目标轮次发送人工补充回复或指引（自动推进开启时刷新状态指纹并唤醒新一轮 goal_dispatcher 评估）",
    scope: "tasks:write",
    tags: ["Project Goal Autopilot"],
  },
];

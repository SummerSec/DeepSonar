/**
 * OpenAPI operation definitions for strictly read-only delivery baseline summaries (#1689 Phase 2).
 */

export interface DeliveryAutomationOpenApiOp {
  method: "get" | "post" | "put" | "patch" | "delete";
  path: string;
  summary: string;
  scope: string | null;
  tags: string[];
}

export const DELIVERY_AUTOMATION_OPERATIONS: DeliveryAutomationOpenApiOp[] = [
  {
    method: "get",
    path: "/projects/{id}/delivery-summary",
    summary: "项目确定性只读交付摘要（分离材料版本基线核对与独立交付判据、聚合共同平台阻塞；零写操作）",
    scope: "tasks:read",
    tags: ["Delivery Automation"],
  },
  {
    method: "get",
    path: "/delivery-summary",
    summary: "按调用者权限聚合的全局/单项目只读交付摘要（严格遵守 project-scope 隔离，不泄露跨项目信息）",
    scope: "tasks:read",
    tags: ["Delivery Automation"],
  },
];

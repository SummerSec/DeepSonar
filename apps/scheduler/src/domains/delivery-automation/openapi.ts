/**
 * OpenAPI operation definitions for delivery automation & read-only delivery summary (#1689).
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
    path: "/projects/{id}/automation-rules",
    summary: "列出项目服务端触发规则（含周期/事件配置、去重策略、防循环护栏与回执计数）",
    scope: "tasks:read",
    tags: ["Delivery Automation"],
  },
  {
    method: "post",
    path: "/projects/{id}/automation-rules",
    summary: "创建项目服务端周期或事件触发规则（预授权模板 + 冻结交付契约；触发时实时重验）",
    scope: "tasks:write",
    tags: ["Delivery Automation"],
  },
  {
    method: "patch",
    path: "/projects/{id}/automation-rules/{ruleId}",
    summary: "更新项目触发规则配置或启停状态（重新计算下一次定时触发槽位）",
    scope: "tasks:write",
    tags: ["Delivery Automation"],
  },
  {
    method: "delete",
    path: "/projects/{id}/automation-rules/{ruleId}",
    summary: "删除项目触发规则（保留历史不可变触发回执与已创建任务）",
    scope: "tasks:write",
    tags: ["Delivery Automation"],
  },
  {
    method: "post",
    path: "/projects/{id}/automation-rules/{ruleId}/trigger",
    summary: "人工显式放行重跑触发规则（生成递增 manual_override_seq 独立回执，不删改历史回执；支持 client_override_key 幂等查回）",
    scope: "tasks:write",
    tags: ["Delivery Automation"],
  },
  {
    method: "get",
    path: "/projects/{id}/automation-receipts",
    summary: "查询项目不可变触发回执流水（含建单、去重复用、跳过原因、循环阻断与错过槽位）",
    scope: "tasks:read",
    tags: ["Delivery Automation"],
  },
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

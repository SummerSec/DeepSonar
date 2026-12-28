/**
 * OpenAPI operation definitions for strictly read-only delivery baseline summaries (#1689 Phase 2).
 */

export interface DeliveryAutomationOpenApiOp {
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

const COMMON_DELIVERY_SUMMARY_QUERY: Record<string, unknown> = {
  delivery_batch: {
    type: "string",
    description: "按交付批次标识过滤。",
  },
  baseline_status: {
    type: "string",
    description: "按材料版本基线核对状态过滤。",
  },
  delivery_verdict: {
    type: "string",
    description: "按独立交付判据结论过滤。",
  },
  search: {
    type: "string",
    description: "按关键字搜索标题、任务或标识。",
  },
  limit: {
    type: "integer",
    minimum: 1,
    maximum: 200,
    description: "返回条目上限（1–200）。",
  },
};

export const DELIVERY_AUTOMATION_OPERATIONS: DeliveryAutomationOpenApiOp[] = [
  {
    method: "get",
    path: "/projects/{id}/delivery-summary",
    summary: "项目确定性只读交付摘要（分离材料版本基线核对与独立交付判据、聚合共同平台阻塞；零写操作）",
    description:
      "严格只读，零写操作。按源权限（projects:read / assets:read / findings:read / 全局 tasks:read / 全局 admin）前置校验并回传 source_access；" +
      "缺少对应源权限时跳过读取并裁剪字段，不暗示资源不存在。项目限定 token 访问跨项目返回 403 PROJECT_MISMATCH。",
    scope: "tasks:read",
    tags: ["Delivery Automation"],
    query: COMMON_DELIVERY_SUMMARY_QUERY,
  },
  {
    method: "get",
    path: "/delivery-summary",
    summary: "按调用者权限聚合的全局/单项目只读交付摘要（严格遵守 project-scope 隔离，不泄露跨项目信息）",
    description:
      "严格只读，零写操作。按源权限（projects:read / assets:read / findings:read / 全局 tasks:read / 全局 admin）裁剪返回数据；" +
      "项目限定 token 自动收窄到所属项目且不读取平台运维来源，显式传入跨项目 project_id 返回 403 PROJECT_MISMATCH。",
    scope: "tasks:read",
    tags: ["Delivery Automation"],
    query: {
      project_id: {
        type: "string",
        format: "uuid",
        description: "可选；仅查询指定项目的交付摘要。",
      },
      ...COMMON_DELIVERY_SUMMARY_QUERY,
    },
  },
];

/** Job 级控制 API-only 契约冒烟：验证静态 Skill、冻结权限和 OpenAPI 投影。 */
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  DEEPSONAR_CONTROL_SKILL,
  DEEPSONAR_CONTROL_SKILL_NAME,
  DEEPSONAR_CONTROL_SKILL_SHA256,
  frozenPlatformOperations,
  injectPlatformControlSkill,
  platformApiBaseUrl,
} from "../apps/scheduler/src/platform-control-skill.js";
import { platformToolGuide } from "../apps/scheduler/src/platform-tools.js";
import {
  PLATFORM_CONTROL_ROUTE_PATHS,
  PLATFORM_OPERATION_IDS,
  buildCapabilitiesProjection,
  buildPlatformOpenApiDocument,
  operationIdsFromSnapshot,
} from "../apps/scheduler/src/domains/platform-api/operations.js";
import {
  AGENT_CLI_RUNTIME_ADAPTERS,
  REQUIRED_RUNTIME_CAPABILITIES,
} from "../packages/runtime-sandbox/src/runtime-adapters.js";
import {
  ALL_PLATFORM_TOOLS,
  ControlToolInputSchemasJson,
  GOAL_DISPATCHER_PLATFORM_TOOLS,
  allowedPlatformTools,
  resolvePlatformTools,
} from "../packages/shared-types/src/index.js";

const jobId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";

const failOnLegacyControlText = (text: string, label: string): void => {
  for (const legacy of [
    "schema_validated",
    "pending_scheduler_validation",
    "isError",
    "tools/list",
    "tools/call",
    "二选一",
    "共用宿主",
  ]) {
    assert.doesNotMatch(text, new RegExp(legacy), `${label} 含已淘汰的控制通道文案: ${legacy}`);
  }
};

const skillContent = DEEPSONAR_CONTROL_SKILL.files["SKILL.md"];
assert.equal(DEEPSONAR_CONTROL_SKILL_NAME, "deepsonar-control");
// Reviewed Plan v2, complete-objective bootstrap, governed completion-recovery guidance,
// including #903 stale-grant exit, actionable human-request guidance, the #1032 P2-5
// env-dump guard, #1094 HTTP-operation bootstrap, #1774 unified control-API next-action note,
// governed sandbox control CLI (deepsonar-ctl) wrapper guidance, and #1979 vulnology evidence guidance.
const expectedSkillSha256 = "2c2465e21ffafca4192e8dd6e0c0451db12543085c7d9254d81eca6031a96655";
const canonicalSkillBytes = Buffer.from(
  `{"name":"deepsonar-control","files":{"SKILL.md":${JSON.stringify(skillContent)}}}`,
  "utf8",
);
assert.deepEqual(canonicalSkillBytes, Buffer.from(JSON.stringify(DEEPSONAR_CONTROL_SKILL), "utf8"));
// Separate byte serialization and WebCrypto, not the production hash helper.
const digestSkillBytes = async (bytes: Uint8Array): Promise<string> =>
  Buffer.from(await webcrypto.subtle.digest("SHA-256", Uint8Array.from(bytes))).toString("hex");
assert.equal(await digestSkillBytes(canonicalSkillBytes), expectedSkillSha256);
assert.equal(DEEPSONAR_CONTROL_SKILL_SHA256, expectedSkillSha256);
const corruptedSkillBytes = Buffer.from(canonicalSkillBytes);
const corruptionOffset = canonicalSkillBytes.indexOf("DeepSonar");
assert.ok(corruptionOffset >= 0, "corruption probe targets an actual Skill content byte");
corruptedSkillBytes[corruptionOffset] = corruptedSkillBytes[corruptionOffset]! ^ 1;
await assert.rejects(
  async () => assert.equal(await digestSkillBytes(corruptedSkillBytes), expectedSkillSha256),
  { code: "ERR_ASSERTION" },
  "one changed Skill byte must not satisfy the reviewed digest",
);
assert.match(skillContent, /所有 CLI 都只能使用 Job 级 HTTP 控制 API/);
assert.match(skillContent, /Agent 通过当前 CLI 可用的 HTTP 工具/);
assert.match(skillContent, /GET \$DEEPSONAR_API_BASE_URL\/agent\/capabilities_list/);
assert.match(skillContent, /GET \$DEEPSONAR_API_BASE_URL\/openapi\.json/);
assert.match(skillContent, /POST \$DEEPSONAR_API_BASE_URL\/operations\/:operationId/);
assert.match(skillContent, /DEEPSONAR_CONTROL_TOKEN_FILE[\s\S]*Authorization: Bearer/);
assert.match(skillContent, /Idempotency-Key/);
assert.match(skillContent, /不要先尝试 MCP，也不要在 API 失败后回退到 MCP/);
assert.match(skillContent, /graph_query\(\{kind:"plan_objective"\}\)/);
assert.match(skillContent, /truncated=false.*完整 tuple/);
assert.match(skillContent, /repair/);
assert.match(skillContent, /model_correctable/);
assert.match(skillContent, /X-DeepSonar-Proposal-Revision/);
assert.match(skillContent, /查询只读取持久结果，不恢复执行器本地完成门/);
assert.match(skillContent, /原 key、revision 和完全相同 payload 再 POST/);
assert.match(skillContent, /recovery_stale.*新投影不授予新权限.*原冻结 grant.*release_stale/);
assert.match(skillContent, /不对账、不停止目标、不清除 unknown，也不申请新执行权/);
assert.match(skillContent, /旧 Hub 正常结算、无阻塞未知效果、原期限\/预算\/权限仍有效/);
assert.match(skillContent, /不要用\s*`env` \/ `printenv` 批量导出/);
assert.match(skillContent, /其它 CLI 与出口不得假定自动脱敏/);
assert.match(skillContent, /credential_in_business_data/);
assert.match(skillContent, /note/);
failOnLegacyControlText(skillContent, "静态控制 Skill");

const overriddenSkills = injectPlatformControlSkill([
  { name: "review", files: { "SKILL.md": "role" } },
  { name: DEEPSONAR_CONTROL_SKILL_NAME, files: { "SKILL.md": "role override" } },
]);
assert.equal(overriddenSkills.filter((skill) => (
  skill && typeof skill === "object" && !Array.isArray(skill)
    && (skill as { name?: unknown }).name === DEEPSONAR_CONTROL_SKILL_NAME
)).length, 1);
assert.deepEqual(overriddenSkills.at(-1), DEEPSONAR_CONTROL_SKILL);

assert.equal(
  platformApiBaseUrl({ baseUrl: "http://deepsonar-gateway-proxy:3100/control/v1/", jobId }),
  `http://deepsonar-gateway-proxy:3100/control/v1/jobs/${jobId}`,
);
assert.throws(
  () => platformApiBaseUrl({ baseUrl: "http://localhost:3100/control/v1", jobId }),
  /sandbox-reachable/,
);
assert.deepEqual(
  frozenPlatformOperations(["emit_fact", "mark_job_done", "emit_fact"]),
  ["emit_fact", "mark_job_done", "emit_fact"],
);

const workerAllowedTools = allowedPlatformTools("explore", "role");
const workerTools = resolvePlatformTools("explore", "role", {});
assert.deepEqual(workerTools, workerAllowedTools);
assert.equal(workerTools.includes("propose_next_tasks"), false);
assert.equal(workerTools.includes("enter_idle_sleep"), false);
assert.deepEqual(
  resolvePlatformTools("explore", "role", {
    suggest_project_skills: false,
    record_skill_choice: false,
  }),
  workerAllowedTools.filter((tool) => tool !== "suggest_project_skills" && tool !== "record_skill_choice"),
);
assert.deepEqual(resolvePlatformTools("goal_dispatcher", "system", {}), GOAL_DISPATCHER_PLATFORM_TOOLS);
assert.deepEqual(
  resolvePlatformTools("goal_dispatcher", "system", {
    emit_finding: true,
    mark_job_done: false,
    ack_human_message: false,
  }),
  GOAL_DISPATCHER_PLATFORM_TOOLS,
);
assert.deepEqual(PLATFORM_OPERATION_IDS.filter((id: string) => id !== "read_project_memory"), ALL_PLATFORM_TOOLS);
const workerGuide = platformToolGuide(["emit_progress", "emit_fact", "mark_job_done", "request_human"]);
for (const expected of [
  "Job-scoped control API",
  "Agent 自身 HTTP 工具直接调用",
  "API 返回 `accepted`",
  "repair.category",
  "next_action",
  "不是 CLI 原生工具",
  "emit_progress",
  "emit_fact",
  "mark_job_done",
  "request_human",
  "platform_blocker",
  "subject_revision",
]) {
  assert.match(workerGuide, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `平台工具说明缺少: ${expected}`);
}
failOnLegacyControlText(workerGuide, "平台工具说明");

const restrictedTools = resolvePlatformTools("explore", "role", {
  emit_progress: false,
  request_human: false,
  mark_job_done: false,
  ack_human_message: false,
});
assert.deepEqual(restrictedTools, [
  "submit_task_knowledge_suggestion",
  "suggest_project_skills",
  "record_skill_choice",
  "request_project_knowledge",
  "search_project_knowledge",
  "read_project_knowledge",
  "read_knowledge_input",
  "propose_project_knowledge",
  "submit_knowledge_evaluation",
  "review_project_knowledge",
  "record_knowledge_feedback",
  "get_knowledge_receipt",
  "list_available_roles",
  "list_available_runtime_images",
  "submit_runtime_tool_request",
  "list_available_agent_clis",
  "list_available_providers",
  "list_available_skill_sources",
  "list_available_skills",
  "search_skills",
  "pull_skill",
  "list_capabilities",
  "search_capabilities",
  "describe_capability",
  "validate_composition",
  "preview_materialization",
  "list_shared_assets",
  "request_shared_asset",
  "graph_query",
  "list_coverage_frontier",
  "upsert_coverage_items",
  "publish_shared_asset",
  "list_workspace_snapshots",
  "publish_workspace_snapshot",
  "emit_fact",
  "emit_finding",
  "submit_hub_decision",
  "submit_plan",
  "submit_plan_result",
  "mark_job_done",
  "ack_human_message",
]);
const restrictedGuide = platformToolGuide(restrictedTools);
assert.doesNotMatch(restrictedGuide, /### `emit_progress`/);
assert.doesNotMatch(restrictedGuide, /### `request_human`/);
assert.match(restrictedGuide, /只能按静态 `deepsonar-control` Skill/);

for (const [adapterId, adapter] of Object.entries(AGENT_CLI_RUNTIME_ADAPTERS)) {
  assert.equal(adapter.capabilities.platformControlApi, true, `${adapterId} 未声明 Job 控制 API`);
  assert.equal("controlMcp" in adapter.capabilities, false, `${adapterId} 仍声明控制 MCP`);
  for (const capability of REQUIRED_RUNTIME_CAPABILITIES) {
    assert.equal(adapter.capabilities[capability], true, `${adapterId} 缺少运行能力 ${capability}`);
  }
}
assert.deepEqual(Object.keys(AGENT_CLI_RUNTIME_ADAPTERS).sort(), [
  "dsh",
  "pi",
]);

assert.deepEqual(PLATFORM_CONTROL_ROUTE_PATHS, {
  capabilities: "/control/v1/jobs/:jobId/capabilities",
  openapi: "/control/v1/jobs/:jobId/openapi.json",
  operation: "/control/v1/jobs/:jobId/operations/:operationId",
});

const snapshotOperations = operationIdsFromSnapshot({
  platform_tools: ["emit_fact", "unknown_operation", "emit_fact", "mark_job_done"],
});
assert.deepEqual(snapshotOperations, ["emit_fact", "mark_job_done"]);
assert.deepEqual(operationIdsFromSnapshot({ platform_tools: ["emit_fact", 42] }), []);

const projection = buildCapabilitiesProjection({
  jobId,
  projectId,
  canvasId: null,
  expiresAt: new Date("2030-01-01T00:00:00.000Z"),
  operationIds: ["emit_progress", "list_available_roles", "unknown_operation"],
});
assert.deepEqual(projection.operation_ids, ["emit_progress", "list_available_roles"]);
assert.equal("token" in projection, false);
assert.equal(projection.openapi_url, `/control/v1/jobs/${jobId}/openapi.json`);
for (const operation of projection.operations) {
  assert.equal(operation.input_schema.type, "object");
  assert.equal(operation.invoke_url, `/control/v1/jobs/${jobId}/operations/${operation.operation_id}`);
  assert.equal(operation.input_schema_url, operation.invoke_url);
  assert.deepEqual(
    operation.input_schema,
    ControlToolInputSchemasJson[operation.operation_id as keyof typeof ControlToolInputSchemasJson],
  );
}

const openapi = buildPlatformOpenApiDocument({
  jobId,
  operationIds: ["emit_progress", "list_available_roles", "unknown_operation"],
});
assert.equal(openapi.openapi, "3.0.3");
assert.equal(openapi["x-deepsonar-job-id"], jobId);
assert.deepEqual(openapi["x-deepsonar-allowed-operation-ids"], ["emit_progress", "list_available_roles"]);
const openapiPaths = openapi.paths as Record<string, Record<string, any>>;
const progressPath = openapiPaths[`/control/v1/jobs/{jobId}/operations/emit_progress`];
assert.ok(progressPath?.get);
assert.ok(progressPath?.post);
assert.equal(progressPath.post.operationId, "emit_progress");
assert.deepEqual(
  progressPath.post.requestBody.content["application/json"].schema,
  ControlToolInputSchemasJson.emit_progress,
);
assert.equal(progressPath.post.parameters.find((parameter: { name?: string }) => parameter.name === "Idempotency-Key").required, true);
const rejectedSchema = progressPath.post.responses["422"].content["application/json"].schema;
assert.ok(progressPath.post.responses["500"]);
assert.ok(progressPath.post.responses["503"]);
assert.ok(rejectedSchema.properties.repair);
assert.deepEqual(rejectedSchema.properties.repair.properties.category.enum, [
  "model_correctable",
  "transient_retryable",
  "unknown_external_effect",
  "permanent_failure",
]);
assert.equal(openapiPaths["/control/v1/jobs/{jobId}/operations/emit_finding"], undefined);
assert.equal(openapiPaths["/control/v1/jobs/{jobId}/operations/unknown_operation"], undefined);

console.log(JSON.stringify({
  contract: "job-scoped-control-api-only",
  adapters: Object.keys(AGENT_CLI_RUNTIME_ADAPTERS).length,
  operations: projection.operation_ids.length,
  guide: "complete",
}));

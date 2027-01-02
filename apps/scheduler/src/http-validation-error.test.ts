import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { z } from "zod";
import { issueTrafficAuditIngestToken, revokeTrafficAuditIngestToken } from "./domains/traffic-audit/ingest-auth.js";
import { INVALID_PAYLOAD, isPostgresParameterError, validationHttpError } from "./http-validation-error.js";
import { QueryParameterError } from "./pagination.js";
import { registerRoutes } from "./routes.js";

const FIXTURE_UUID = "11111111-1111-4111-8111-111111111111";

const SYNTHETIC_MARKER = "synthetic_marker_2079";
const UUID_PATTERN = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}/;
const ZOD_REGEX_LEAK = /\/\^|expected.*uuid|Invalid option/i;

function assertClientSafe400(response: { statusCode: number; body: string }, expectedPaths?: string[]) {
  assert.equal(response.statusCode, 400, response.body);
  const body = JSON.parse(response.body) as {
    error?: string;
    error_code?: string;
    issues?: Array<{ path: string; code: string }>;
    message?: string;
    statusCode?: number;
    stack?: string;
  };
  assert.equal(body.error_code, INVALID_PAYLOAD);
  assert.equal(body.error, "invalid request");
  assert.equal(body.statusCode, undefined);
  assert.equal(body.stack, undefined);
  assert.doesNotMatch(response.body, /Internal Server Error/);
  assert.doesNotMatch(response.body, UUID_PATTERN);
  assert.doesNotMatch(response.body, ZOD_REGEX_LEAK);
  assert.doesNotMatch(response.body, /"stack"/);
  if (expectedPaths) {
    const paths = (body.issues ?? []).map((issue) => issue.path);
    for (const path of expectedPaths) assert.ok(paths.includes(path), `missing path ${path} in ${response.body}`);
  }
}

test("ZodError maps to 400 invalid_payload without regex or enum leaks", () => {
  const parsed = z.object({
    name: z.string().min(1),
    project_id: z.string().uuid(),
    mode: z.enum(["inherit_global", "project_managed"]),
  }).safeParse({
    name: 123,
    project_id: "not-a-uuid",
    mode: "bogus",
  });
  assert.equal(parsed.success, false);
  const mapped = validationHttpError(parsed.error);
  assert.ok(mapped);
  assert.equal(mapped.statusCode, 400);
  assert.equal(mapped.body.error_code, INVALID_PAYLOAD);
  assert.equal(mapped.body.error, "invalid request");
  const serialized = JSON.stringify(mapped.body);
  assert.doesNotMatch(serialized, UUID_PATTERN);
  assert.doesNotMatch(serialized, /inherit_global|project_managed/);
  assert.doesNotMatch(serialized, /not-a-uuid/);
  const issues = mapped.body.issues as Array<{ path: string; code: string }>;
  assert.deepEqual(new Set(issues.map((issue) => issue.path)), new Set(["name", "project_id", "mode"]));
  assert.ok(issues.every((issue) => issue.code && !("message" in issue) && !("expected" in issue)));
});

test("#2079 校验路径只保留完整的有界字段和数组下标", () => {
  const parent = ["rules", "items", 12];
  const longPath = Array.from({ length: 100 }, () => "field");
  const error = new z.ZodError([
    { code: "custom", path: [...parent, SYNTHETIC_MARKER.repeat(20)], message: SYNTHETIC_MARKER },
    { code: "custom", path: ["input", `${SYNTHETIC_MARKER}.child`, "tail"], message: SYNTHETIC_MARKER },
    { code: "custom", path: longPath, message: SYNTHETIC_MARKER },
  ]);
  const result = validationHttpError(error);
  assert.ok(result);
  assert.doesNotMatch(JSON.stringify(result.body), new RegExp(SYNTHETIC_MARKER));
  assert.deepEqual(result.body.issues, [
    { path: "rules.items.12", code: "custom" },
    { path: "input", code: "custom" },
    { path: longPath.slice(0, 42).join("."), code: "custom" },
  ]);
});

function exposesRawIssues(source: string, file: string): boolean {
  if (/(?:\b(?:details|issues)["']?\s*:|\.send\s*\()[^,;{}]*?\.issues\b(?!\s*[.\[])/u.test(source)) return true;
  if (!file.endsWith("routes.ts") && !source.includes(".send(")) return false;
  if (/\.issues\s*(?:\?\.)?\s*\[[^\]]+\]\s*\??\.\s*message\b/u.test(source)) return true;
  // 只追踪从 issues 取出的局部变量，允许读取业务异常的 message。
  return /\b(?:const|let|var)\s+(\w+)\s*=\s*[\w?.]+\.issues\s*(?:\?\.)?\s*\[[^\]]+\][\s\S]*?\b\1\s*\??\.\s*message\b/u.test(source);
}

test("#2079 守卫拦截原始数组、直接读取和局部变量读取的原始消息，允许安全投影", () => {
  const leaks = [
    "reply.send({ details: error.issues })",
    "reply.send({ issues: parsed.error.issues })",
    "reply.send({ error: parsed.error.issues[0]?.message })",
    "const problem = error.issues[0]; return problem ? `${problem.path}: ${problem.message}` : '格式错误';",
  ];
  assert.deepEqual(leaks.filter((source) => !exposesRawIssues(source, "routes.ts")), []);
  for (const source of [
    "reply.send({ issues: error.issues.slice(0, 20).map(i => ({ path: i.path.join('.'), code: i.code })) })",
    "const first = error.issues[0]; return { path: first.path, code: first.code };",
  ]) assert.equal(exposesRawIssues(source, "routes.ts"), false, source);
});

test("#2079 管理与审计路由不得直接返回原始校验问题", () => {
  const domains = join(import.meta.dirname, "domains");
  const violations: string[] = [];
  for (const file of readdirSync(domains, { recursive: true, encoding: "utf8" })) {
    // Control API 把原始问题交给 RepairFeedback 转换，不是管理接口的响应体。
    if (!file.endsWith(".ts") || file.endsWith(".test.ts") || /^platform-api[/\\]/u.test(file)) continue;
    const source = readFileSync(join(domains, file), "utf8");
    if (exposesRawIssues(source, file)) violations.push(file);
  }
  assert.deepEqual(violations, []);
});

test("#2079 管理与审计接口只返回校验字段路径和错误码", async (t) => {
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await app.register(websocket);
  registerRoutes(app);
  const id = FIXTURE_UUID;
  const { token } = issueTrafficAuditIngestToken({
    projectId: id, canvasId: "canvas-validation", jobId: id, attemptId: id, agentInstanceId: "audit:validation", agentRole: "audit",
  });
  t.after(() => { revokeTrafficAuditIngestToken(id); });
  const internal = `/internal/traffic-audit/v1/attempts/${id}`;
  const marker = SYNTHETIC_MARKER;
  const cases: Array<["GET" | "PATCH" | "POST" | "DELETE", string, Record<string, unknown> | undefined, string, string, string?]> = [
    ["PATCH", "/global-settings", { rules: { maxGlobalJobs: 0 } }, "rules.maxGlobalJobs", "custom"],
    ["GET", "/readiness?allow_egress=bad", undefined, "allow_egress", "invalid_value"],
    ["GET", `/projects/${id}/readiness?material_source=bad`, undefined, "material_source", "invalid_value"],
    ["PATCH", `/projects/${id}/settings`, { rules: { maxConcurrentJobs: -1 } }, "rules.maxConcurrentJobs", "custom"],
    ["POST", `/role-configs/${id}/acknowledge-builtin`, { expected_builtin_sha256: "bad" }, "expected_builtin_sha256", "invalid_format"],
    ["POST", `/role-configs/${id}/reset-instructions`, { expected_version: 0 }, "expected_version", "too_small"],
    ["PATCH", "/runtime-images/registry/channel", { channel: "bad" }, "channel", "invalid_value"],
    ["POST", "/runtime-images/registry/pull", { image_keys: ["!"] }, "image_keys.0", "invalid_format"],
    ["POST", "/runtime-images/registry/reconcile", { repair: 1 }, "repair", "invalid_type"],
    ["POST", "/platform/claims/pause", { reason: "bad" }, "reason", "invalid_value"],
    ["POST", "/platform/claims/resume", { reason: "bad" }, "reason", "invalid_value"],
    ["PATCH", `/projects/${id}/traffic-audit-policy`, { retention_days: 0 }, "retention_days", "too_small"],
    ["DELETE", `/traffic-audit/${id}`, { reason: " " }, "reason", "too_small"],
    ["POST", `${internal}/attach`, { capture_mode: "bad" }, "capture_mode", "invalid_value"],
    ["POST", `${internal}/ingest`, { session_status: "bad" }, "session_status", "invalid_value"],
    ["PATCH", "/global-settings", { rules: { maxConcurrentByAgentCli: { [marker]: 1 } } }, "rules.maxConcurrentByAgentCli", "custom"],
    ["PATCH", `/projects/${id}/settings`, { rules: { maxConcurrentByAgentCli: { [marker]: 1 } } }, "rules.maxConcurrentByAgentCli", "custom"],
    ["PATCH", "/global-settings", { rules: { maxConcurrentByProvider: { [marker]: 1 } } }, "rules.maxConcurrentByProvider", "custom"],
    ["PATCH", `/projects/${id}/settings`, { rules: { maxConcurrentByProvider: { [marker]: 1 } } }, "rules.maxConcurrentByProvider", "custom"],
    ["PATCH", "/global-settings", { rules: { maxConcurrentByAgentCli: { pi: -1 } } }, "rules.maxConcurrentByAgentCli.pi", "custom"],
    ["PATCH", "/global-settings", { rules: { maxConcurrentByProvider: { openai: -1 } } }, "rules.maxConcurrentByProvider.openai", "custom"],
    ["GET", `/runtime-images/tools/observability?status=${marker}`, undefined, "status", "invalid_value", "INVALID_REQUEST"],
    ["GET", `/runtime-images/tool-requests?sort=${marker}`, undefined, "sort", "invalid_value", "INVALID_REQUEST"],
    ["POST", "/runtime-images/tool-requests", { target_image_key: marker, tool_name: "tool", reason: "合成测试" }, "target_image_key", "invalid_format", "INVALID_REQUEST"],
    ["POST", `/runtime-images/tool-requests/${id}/support`, { reason: [marker] }, "reason", "invalid_type", "INVALID_REQUEST"],
    ["POST", `/runtime-images/tool-requests/${id}/review`, { status: marker }, "status", "invalid_value", "INVALID_REQUEST"],
    ["GET", `/jobs/waiting-classification?limit=${marker}`, undefined, "limit", "invalid_type", "WAITING_CLASSIFICATION_INVALID"],
    ["GET", `/jobs/waiting-classification?project_id=${marker}`, undefined, "project_id.0", "invalid_format", "WAITING_CLASSIFICATION_INVALID"],
    ["PATCH", `/tasks/${id}`, { title: [marker] }, "title", "invalid_type", "INVALID_TASK_INTENT"],
    ["PATCH", `/tasks/${id}`, { plan_objective: {
      expected_revision: marker,
      goal: "完成本地合成测试任务",
      completion: { mode: "all_tasks", description: "所有合成任务完成", required_outputs: [] },
      budget: { max_tasks: 8, max_rounds: 4, max_no_progress_rounds: 2, max_parallel_tasks: 1 },
    } }, "plan_objective.expected_revision", "invalid_format", "INVALID_TASK_INTENT"],
  ];
  for (const [method, url, payload, path, code, errorCode = "invalid_payload"] of cases) {
    await t.test(`${method} ${url} ${path}`, async () => {
      const response = await app.inject({
        method, url, payload,
        headers: url.startsWith(internal) ? { authorization: `Bearer ${token}` } : {},
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.ok(!response.body.includes(marker), response.body);
      assert.deepEqual(response.json(), {
        error: "invalid request", error_code: errorCode, issues: [{ path, code }],
      });
    });
  }
});

test("non-validation errors are left unmapped", () => {
  assert.equal(validationHttpError(new Error("boom")), null);
  assert.equal(validationHttpError({ code: "FST_ERR_VALIDATION" })?.statusCode, 400);
});

test("Postgres parameter errors map to 400 without leaking pg code or text", () => {
  const pgError = Object.assign(new Error('invalid input syntax for type uuid: "not-a-uuid"'), { code: "22P02" });
  const mapped = validationHttpError(pgError);
  assert.ok(mapped);
  assert.equal(mapped.statusCode, 400);
  assert.equal(mapped.body.error_code, INVALID_PAYLOAD);
  const serialized = JSON.stringify(mapped.body);
  assert.doesNotMatch(serialized, /22P02/);
  assert.doesNotMatch(serialized, /invalid input syntax/);
  assert.doesNotMatch(serialized, /not-a-uuid/);
  assert.equal(isPostgresParameterError(pgError), true);
  // Unrelated pg errors (e.g. unique violation) are not reclassified here.
  assert.equal(isPostgresParameterError(Object.assign(new Error("dup"), { code: "23505" })), false);
  assert.equal(validationHttpError(Object.assign(new Error("dup"), { code: "23505" })), null);
});

// #489：非 UUID 路径/查询 id 必须在进 SQL 前返回 400，而不是 500 + pg 原文。
test("management endpoints reject malformed ids with 400 INVALID_ID and no pg detail", async () => {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  registerRoutes(app);
  await app.ready();
  const paths: Array<[string, string]> = [
    ["GET", "/projects/not-a-uuid"],
    ["GET", "/projects/not-a-uuid/canvases"],
    ["GET", "/projects/not-a-uuid/settings"],
    ["GET", "/projects/not-a-uuid/quality"],
    ["GET", "/projects/not-a-uuid/quality/replay"],
    ["GET", "/projects/not-a-uuid/exports"],
    ["GET", "/projects/not-a-uuid/readiness"],
    ["PATCH", "/projects/not-a-uuid"],
    ["POST", "/projects/not-a-uuid/archive"],
    ["PATCH", "/projects/not-a-uuid/settings"],
    ["POST", "/projects/not-a-uuid/exports"],
    ["PUT", "/projects/not-a-uuid/runtime-images/not-a-uuid"],
    ["GET", "/runtime-image-versions/not-a-uuid/usage"],
    ["POST", "/runtime-image-versions/not-a-uuid/rescan"],
    ["POST", "/runtime-image-versions/not-a-uuid/status"],
    ["POST", "/runtime-images/not-a-uuid/official-digest"],
    ["GET", "/skill-sources/not-a-uuid"],
    ["DELETE", "/skill-sources/not-a-uuid"],
    ["POST", "/skill-sources/not-a-uuid/trust"],
    ["POST", "/skill-sources/not-a-uuid/sync"],
    ["GET", "/credentials/not-a-uuid"],
    ["GET", "/credentials/not-a-uuid/impact"],
    ["GET", "/credentials/not-a-uuid/models"],
    ["DELETE", "/credentials/not-a-uuid"],
    ["POST", "/credentials/not-a-uuid/test"],
    ["POST", "/credentials/not-a-uuid/models"],
    ["POST", "/credentials/not-a-uuid/rotate"],
    ["POST", "/credentials/not-a-uuid/status"],
    ["POST", "/tokens/not-a-uuid/revoke"],
    ["GET", "/runtime-images?project_id=not-a-uuid"],
    ["GET", "/dashboard/overview?project_id=not-a-uuid"],
    ["GET", "/dashboard/ops?project_id=not-a-uuid"],
    ["GET", `/projects/${FIXTURE_UUID}/quality?canvas_id=not-a-uuid`],
  ];
  try {
    for (const [method, url] of paths) {
      const response = await app.inject({ method: method as "GET", url });
      assert.equal(response.statusCode, 400, `${method} ${url} -> ${response.statusCode} ${response.body}`);
      const body = JSON.parse(response.body) as { error_code?: string; error?: string };
      assert.equal(body.error_code, "INVALID_ID", `${method} ${url}`);
      assert.doesNotMatch(response.body, /22P02|invalid input syntax|Internal Server Error|"stack"/, `${method} ${url}`);
      assert.doesNotMatch(response.body, UUID_PATTERN, `${method} ${url}`);
    }
  } finally {
    await app.close();
  }
});

test("malformed query parameters map to 400 invalid_payload instead of a silent default", () => {
  const mapped = validationHttpError(new QueryParameterError("limit"));
  assert.ok(mapped);
  assert.equal(mapped.statusCode, 400);
  assert.equal(mapped.body.error_code, INVALID_PAYLOAD);
  assert.deepEqual(mapped.body.issues, [{ path: "limit", code: "invalid_query" }]);
});

// #490：分页与枚举参数非法必须 400，而不是静默按缺省值返回 200 的另一个结果集。
test("page-limit and shared-asset query errors use the shared client-error envelope", async () => {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  registerRoutes(app);
  await app.ready();
  const cases: Array<{ method: "GET" | "POST"; url: string }> = [
    { method: "GET", url: "/findings?limit=abc" },
    { method: "GET", url: "/audit-logs?limit=abc" },
    { method: "GET", url: `/canvases/${FIXTURE_UUID}/messages?limit=abc` },
    { method: "GET", url: "/shared-assets/not-a-uuid/content" },
    { method: "POST", url: "/shared-assets/not-a-uuid/archive" },
  ];
  try {
    for (const item of cases) {
      const response = await app.inject({ method: item.method, url: item.url });
      assertClientSafe400(response);
    }
    const limit = await app.inject({ method: "GET", url: "/findings?limit=abc" });
    assert.deepEqual((JSON.parse(limit.body) as { issues?: unknown }).issues, [{ path: "limit", code: "invalid_query" }]);
  } finally {
    await app.close();
  }
});

test("management API invalid bodies return 400 not 500", async () => {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  registerRoutes(app);
  await app.ready();
  const findingId = "11111111-1111-4111-8111-111111111111";
  const jobId = "22222222-2222-4222-8222-222222222222";
  try {
    const cases: Array<{ method: "POST" | "PATCH"; url: string; payload: Record<string, unknown>; paths?: string[] }> = [
      { method: "POST", url: "/projects", payload: {}, paths: ["name"] },
      { method: "POST", url: "/projects", payload: { name: "" }, paths: ["name"] },
      { method: "POST", url: "/projects", payload: { name: 123 }, paths: ["name"] },
      { method: "POST", url: "/jobs", payload: {}, paths: ["project_id", "type"] },
      { method: "POST", url: "/jobs", payload: { project_id: "x", type: "audit" }, paths: ["project_id"] },
      { method: "PATCH", url: `/jobs/${jobId}/priority`, payload: { priority: "high" }, paths: ["priority"] },
      { method: "PATCH", url: `/findings/${findingId}/disposition`, payload: { disposition: "bogus" }, paths: ["disposition"] },
      { method: "POST", url: "/agent-roles", payload: {}, paths: ["name"] },
      { method: "POST", url: "/auth/login", payload: {}, paths: ["username", "password"] },
      { method: "POST", url: "/tokens", payload: {}, paths: ["name"] },
    ];
    for (const item of cases) {
      const response = await app.inject({
        method: item.method,
        url: item.url,
        headers: { "content-type": "application/json" },
        payload: item.payload,
      });
      assertClientSafe400(response, item.paths);
    }
  } finally {
    await app.close();
  }
});

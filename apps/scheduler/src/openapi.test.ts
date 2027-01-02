import assert from "node:assert/strict";
import test from "node:test";
import { buildOpenApiDocument } from "./openapi.js";

test("#2067 建单和唤醒接口声明当前快照冲突诊断", () => {
  const { paths } = buildOpenApiDocument();
  for (const path of [
    "/projects/{id}/tasks", "/projects/{id}/events", "/jobs",
    "/tasks/{canvasId}/start", "/tasks/{canvasId}/resume-session", "/tasks/{canvasId}/retry",
    "/canvases/{id}/convergence/run-hub-now", "/canvases/{id}/convergence/resume",
    "/canvases/{id}/messages", "/findings/{id}/comments",
  ]) {
    assert.partialDeepStrictEqual(paths, { [path]: { post: { responses: { "409": {
      content: { "application/json": { schema: { properties: {
        error_code: path === "/jobs" ? { enum: ["SNAPSHOT_STALE"] } : { type: "string" },
        stale_fields: { type: "array" }, resolution_error: { type: "string" },
        next_action: { type: "string" }, repair: { type: "object" },
      } } } },
    } } } } }, path);
  }
});

test("#2051 硬删除、清空重试与确认前检查声明相同的保留分类和计数", () => {
  const { paths } = buildOpenApiDocument();
  const response = { content: { "application/json": { schema: { properties: {
    retained: { additionalProperties: { type: "integer", minimum: 1 } },
    retained_kinds: { items: { enum: ["knowledge", "continuation_budget", "device_lease", "quality_observation",
      "external_duplicate", "external_reference"] } },
    retained_reason: { type: "string" }, next_action: { type: "string" },
  } } } } };
  assert.partialDeepStrictEqual(paths, {
    "/tasks/{canvasId}": { delete: { responses: { "409": response } } },
    "/tasks/{canvasId}/retry": { post: { responses: { "201": {}, "409": response } } },
    "/tasks/{canvasId}/retry-availability": { get: { responses: { "200": response } } },
  });
});

test("#2042 同摘要清理结果未确认时拒绝发布，归档保留挂载历史", () => {
  const { paths } = buildOpenApiDocument();
  const base = "/projects/{id}/canvases/{canvasId}/workspace-snapshots";
  assert.partialDeepStrictEqual(paths, { [base]: { post: { responses: { "503": {} } } } });
  assert.ok(paths && typeof paths === "object");
  const routes = new Map(Object.entries(paths));
  for (const path of ["/tasks/{canvasId}/archive", base + "/{snapshotId}/archive"]) {
    assert.match(JSON.stringify(routes.get(path)), /只读审计.*无作业引用/);
  }
});

test("平台文件策略的读写使用同一整数修订号契约，沿用各自权限", () => {
  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const policy = paths["/projects/{id}/shared-assets/policy"];
  for (const method of ["get", "patch"]) {
    const op = policy[method];
    const schema = op.responses["200"].content["application/json"].schema;
    assert.deepEqual(schema.required, ["project_id", "platform_enabled", "revision"]);
    assert.equal(schema.properties.platform_enabled.type, "boolean");
    assert.equal(schema.properties.revision.type, "integer");
    assert.equal(schema.properties.revision.minimum, 0);
    assert.equal(op["x-deepsonar-scope"], method === "get" ? "assets:read" : "assets:write");
  }
});

test("报告引用和迁移预览明确来源、原件范围及实际下载权限", () => {
  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const json = (op: any) => op.responses["200"].content["application/json"].schema;
  const report = "/reports/{id}/citations";
  const refs = json(paths[report].get);
  assert.deepEqual(refs.required, ["recorded", "items"]);
  const item = refs.properties.items.items;
  assert.ok(item.required.includes("reference_only"));
  for (const source of ["source_instance_id", "source_project_id", "source_version_id"]) {
    assert.equal(item.properties[source].nullable, true);
    assert.equal(item.properties[source].format, "uuid");
  }
  const version = report + "/{versionId}";
  assert.match(paths[version + "/preview"].get.description, /assets:read/);
  assert.equal(paths[version + "/content"].get.responses["200"].content["*/*"].schema.format, "binary");
  assert.equal(paths["/findings/{id}/reports"].get["x-deepsonar-scope"], "findings:read");
  const path = "/projects/{id}/exports";
  const preview = paths[path + "/preview"].post;
  assert.deepEqual(preview.requestBody, paths[path].post.requestBody);
  assert.equal(preview.requestBody.content["application/json"].schema.properties.include_blobs.default, false);
  const history = json(preview).properties.asset_history;
  assert.deepEqual(history.properties.mode.enum, ["references_only", "with_originals"]);
  assert.ok(history.required.includes("unrecorded_reports") && history.required.includes("original_bytes"));
  assert.deepEqual(json(paths["/imports/{id}/preview"].post).properties.asset_history, history);
  assert.equal(json(paths[path].get).items.properties.download_allowed.type, "boolean");
  assert.equal(paths["/exports/{id}/download"].get.responses["200"].content["application/x-deepsonarpack"].schema.format, "binary");
});

test("平台导出声明模块白名单，只有自定义预设要求非空列表", () => {
  const { paths } = buildOpenApiDocument();
  assert.partialDeepStrictEqual(paths, { "/platform/exports": { post: {
    requestBody: { content: { "application/json": { schema: {
      properties: {
        preset: { default: "platform_full" },
        modules: { items: { enum: ["global_rules", "agent_roles", "global_role_configs", "skill_sources", "credentials"] } },
      },
      oneOf: [
        { properties: { preset: { enum: ["platform_full"] } } },
        { required: ["preset", "modules"], properties: { preset: { enum: ["custom"] }, modules: { minItems: 1 } } },
      ],
    } } } },
    responses: { "400": { content: { "application/json": { schema: { properties: { rejected: { type: "array" } } } } } } },
  } } });
});

test("消息附件契约要求双重读取权限，预览只含固定字段，下载返回文件", () => {
  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const path = "/canvases/{id}/messages/{messageId}/attachments/{versionId}";
  for (const suffix of ["/preview", "/content"]) {
    const operation = paths[path + suffix].get;
    assert.equal(operation["x-deepsonar-scope"], "tasks:read");
    assert.match(operation.description, /assets:read/);
    assert.deepEqual(operation.parameters.map((p: { name: string }) => p.name), ["id", "messageId", "versionId"]);
    assert.deepEqual(operation.parameters.map((p: { schema: { format: string } }) => p.schema.format), ["uuid", "uuid", "uuid"]);
    assert.match(operation.responses["409"].description, /SHA-256/);
    assert.match(operation.responses["503"].description, /暂时不可用/);
    assert.match(operation.responses["503"].description, /asset_read_busy/);
  }
  const preview = paths[path + "/preview"].get.responses["200"].content["application/json"].schema;
  assert.ok(preview.required.includes("version_id") && preview.required.includes("content_sha256"));
  assert.equal(preview.properties.metadata_etag, undefined);
  assert.equal(preview.additionalProperties, false);
  const download = paths[path + "/content"].get.responses["200"];
  assert.equal(download.content["*/*"].schema.format, "binary");
  assert.equal(download.headers["X-Shared-Asset-Version-Id"].schema.format, "uuid");
});

test("Job detail documents a nullable durable human request outside event paging", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const operation = paths["/jobs/{id}"].get;
  assert.equal(operation["x-deepsonar-scope"], "tasks:read");
  const detail = operation.responses["200"].content["application/json"].schema;
  assert.ok(detail.required.includes("human_request"));
  const request = detail.properties.human_request;
  assert.equal(request.nullable, true);
  assert.equal(request.additionalProperties, false);
  assert.deepEqual(request.required, ["event_id", "attempt_id", "created_at", "current", "payload"]);
  assert.equal(request.properties.attempt_id.nullable, true);
  assert.equal(request.properties.current.type, "boolean");
  assert.equal(request.properties.payload.additionalProperties, false);
  assert.deepEqual(request.properties.payload.properties.guidance.required,
    ["question", "required_action", "reply_instructions", "after_reply"]);
  assert.match(operation.description, /首批 50 条事件/);
});

test("Job detail declares the nullable per-attempt recovery values returned by the device projection", () => {
  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const detail = paths["/jobs/{id}"].get.responses["200"].content["application/json"].schema;
  const recovery = detail.properties.device_binding.properties.attempts.items.properties.recovery;
  assert.equal(recovery.nullable, true);
  assert.deepEqual(recovery.enum, ["auto_provision_retry", "auto_retry", "manual_rerun", "none", "unknown", null]);
});

test("强制释放租约要求平台释放数与逐 rig 推送数组", () => {
  const { paths } = buildOpenApiDocument();
  const path = "/device-leases/{id}/release";
  assert.ok(paths && typeof paths === "object" && path in paths);
  const schema = {
    type: "object", additionalProperties: false, required: ["released", "rig_pushes"],
    properties: {
      released: { type: "integer", minimum: 0 },
      rig_pushes: { type: "array", items: { oneOf: [
        { required: ["rig", "devices", "ok", "revision", "mode"] },
        { required: ["rig", "devices", "ok", "reason"] },
      ] } },
    },
  };
  assert.partialDeepStrictEqual(paths[path], {
    post: {
      "x-deepsonar-scope": "admin",
      responses: { "200": { content: { "application/json": { schema } } } },
    },
  });
  assert.doesNotMatch(JSON.stringify(paths[path]), /"rig_push"/);
});

test("canvas delta OpenAPI exposes a required since query parameter", () => {
  const document = buildOpenApiDocument();
  const operation = (document.paths as Record<string, Record<string, unknown>>)["/canvases/{id}/delta"]?.get as Record<string, unknown>;
  const parameters = operation.parameters as Array<Record<string, unknown>>;
  const since = parameters.find((parameter) => parameter.name === "since");
  assert.deepEqual(since, {
    name: "since",
    in: "query",
    required: true,
    schema: { type: "string", pattern: "^[0-9]+$" },
  });
  assert.equal(parameters.some((parameter) => parameter.name === "type"), false);
});

test("credential OpenAPI exposes safe metadata, health and impact/model APIs", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, unknown>>;
  assert.ok(paths["/credentials/{id}"]?.get);
  assert.ok(paths["/credentials/{id}/impact"]?.get);
  assert.ok(paths["/credentials/{id}/models"]?.get);
  assert.ok(paths["/credentials/{id}/compatibility"]?.get);
  const schemas = (document.components as Record<string, unknown>).schemas as Record<string, Record<string, unknown>>;
  assert.equal(schemas.CredentialMetadata?.additionalProperties, false);
  assert.deepEqual(schemas.CredentialHealth?.properties && (schemas.CredentialHealth.properties as Record<string, unknown>).status, {
    type: "string",
    enum: ["unknown", "ok", "error"],
  });
});

test("#2086 项目知识下架设置的 PATCH 输入可清空，GET 和 PATCH 响应子字段非空且标明来源", () => {
  const { paths } = buildOpenApiDocument();
  const knowledge_retirement = {
    type: "object", nullable: true, additionalProperties: false,
    properties: {
      idle_days: { type: "integer", nullable: true, minimum: 1, maximum: 3650 },
      negative_tasks: { type: "integer", nullable: true, minimum: 1, maximum: 1000 },
      enabled_at: { type: "string", nullable: true },
    },
  };
  const source = { enum: ["project", "project_null", "project_invalid", "global", "system_default"] };
  const knowledge_retirement_issue = {
    readOnly: true, additionalProperties: false, required: ["status", "problems", "repair"],
    properties: {
      status: { enum: ["needs_repair"] },
      problems: { items: { enum: ["idle_days", "negative_tasks", "enabled_at", "unknown_keys", "invalid_structure"] } },
      repair: { type: "string" },
    },
  };
  const threshold = { properties: { value: { type: "integer" }, source } };
  const effective_knowledge_retirement = {
    readOnly: true, additionalProperties: false, required: ["idle_days", "negative_tasks", "enabled_at"],
    properties: {
      idle_days: threshold, negative_tasks: threshold,
      enabled_at: { properties: { value: { format: "date-time" }, source, provisional: { type: "boolean" } } },
    },
  };
  const content = { "application/json": { schema: { properties: { knowledge_retirement } } } };
  const responseFields = {
    idle_days: { type: "integer", minimum: 1, maximum: 3650 },
    negative_tasks: { type: "integer", minimum: 1, maximum: 1000 },
    enabled_at: { type: "string" },
  };
  const responses = { "200": { content: { "application/json": { schema: {
    required: ["knowledge_retirement", "effective_knowledge_retirement"],
    properties: { knowledge_retirement: { ...knowledge_retirement, properties: responseFields }, effective_knowledge_retirement, knowledge_retirement_issue },
  } } } } };
  const badRequest = { content: { "application/json": { schema: { required: ["error"] } } } };
  const badPatch = { content: { "application/json": { schema: {
    required: ["error"], properties: { knowledge_retirement_issue, issues: { type: "array" }, error_code: { type: "string" } },
  } } } };
  const expected = { "/projects/{id}/settings": {
    get: { "x-deepsonar-scope": "agents:read", responses: { ...responses, "400": badRequest } },
    patch: { "x-deepsonar-scope": "agents:write", requestBody: { content }, responses: { ...responses, "400": badPatch } },
  } };
  assert.partialDeepStrictEqual(paths, expected);
  const settings = (paths as typeof expected)["/projects/{id}/settings"];
  for (const operation of [settings.get, settings.patch]) {
    const schema = operation.responses["200"].content["application/json"].schema;
    assert.deepEqual(schema.properties.knowledge_retirement.properties, responseFields);
  }
});

test("credential project-reference OpenAPI documents scoped impact and global rejection", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const schemas = (document.components as Record<string, unknown>).schemas as Record<string, Record<string, any>>;
  assert.ok(schemas.CredentialImpact.required.includes("project_references"));
  assert.match(schemas.CredentialImpact.properties.project_references.description, /actor 可见项目/);
  const preview = paths["/credentials/models/preview"].post.requestBody.content["application/json"].schema;
  assert.deepEqual(preview.required, ["provider", "secret"]);
  assert.ok(preview.properties.provider.enum.includes("gateway"));
  assert.equal(preview.properties.agent_cli.nullable, true);
  const patch = paths["/credentials/{id}"].patch;
  assert.match(patch.responses["400"].description, /CREDENTIAL_CLI_INCOMPATIBLE/);
  const conflict = patch.responses["409"].content["application/json"].schema.properties;
  assert.deepEqual(conflict.error_code.enum, ["CREDENTIAL_IN_USE_BY_RUNNING_JOBS"]);
  assert.deepEqual(conflict.affected_jobs.items.required, ["id", "status"]);
  assert.deepEqual(conflict.affected_jobs.items.properties.status.enum, ["pending", "claimed", "provisioning", "running", "waiting_human"]);
  const deletion = paths["/credentials/{id}"].delete;
  const rejection = deletion.responses["409"].content["application/json"].schema.allOf[1].properties;
  assert.ok(rejection.error_code.enum.includes("CREDENTIAL_PROJECT_REFERENCE"));
  assert.equal(rejection.next_action.type, "string");
  assert.match(deletion.description, /所有项目/);
  assert.doesNotMatch(deletion.responses["409"].description, /RoleConfig/);
  const settings = paths["/projects/{id}/settings"].patch;
  assert.match(settings.description, /provider_credential_allowlist_stale/);
  assert.ok(settings.requestBody.content["application/json"].schema.properties.fallback_model_refs);
});

test("credential batch and picker OpenAPI contracts are strict and typed", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, unknown>>;
  const providers = paths["/credentials/providers"]?.get as Record<string, any>;
  const bindable = paths["/role-configs/bindable"]?.get as Record<string, any>;
  assert.equal(providers.responses["200"].content["application/json"].schema.type, "array");
  assert.equal(bindable.responses["200"].content["application/json"].schema.type, "array");
  const schemas = (document.components as Record<string, unknown>).schemas as Record<string, Record<string, any>>;
  assert.equal(schemas.ProviderAccountCatalogItem.additionalProperties, false);
});

test("RoleConfig and role registry OpenAPI documents project-scope boundaries", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const schemas = (document.components as Record<string, unknown>).schemas as Record<string, Record<string, any>>;
  assert.ok(schemas.Error?.properties?.error_code);
  for (const [path, method] of [
    ["/role-configs/global/{roleId}", "put"],
    ["/agent-roles", "post"],
    ["/agent-roles/{id}", "patch"],
    ["/agent-roles/{id}", "delete"],
  ] as const) {
    assert.match(String(paths[path]?.[method]?.description), /PROJECT_SCOPE_FORBIDDEN/);
  }
  assert.match(String(paths["/role-configs/global"]?.get?.description), /#690/);
  assert.match(String(paths["/role-configs/bindable"]?.get?.description), /can_bind/);
  assert.match(String(paths["/role-configs/global"]?.get?.description), /凭据绑定/);
  const globalPut = paths["/role-configs/global/{roleId}"]?.put;
  const roleIdParam = (globalPut.parameters as Array<Record<string, any>>).find((parameter) => parameter.name === "roleId");
  assert.deepEqual(roleIdParam?.schema, { type: "string", format: "uuid" });
  assert.match(String(globalPut.description), /INVALID_ROLE_ID/);
  assert.match(String(globalPut.description), /不是角色名/);
  assert.match(String(paths["/role-configs/{id}/agent-cli"]?.patch?.description), /INVALID_ROLE_CONFIG_ID/);
  assert.match(String(paths["/projects/{id}/role-configs/{roleId}"]?.put?.description), /INVALID_ROLE_ID/);
  assert.match(String(paths["/projects/{id}/role-configs/{roleId}"]?.delete?.description), /INVALID_ROLE_ID/);
});

test("/health OpenAPI includes deploy version", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const health = paths["/health"]?.get as Record<string, any>;
  const schema = health.responses["200"].content["application/json"].schema;
  assert.deepEqual(schema.required, ["ok", "ready", "version"]);
  assert.deepEqual(schema.oneOf, [
    { required: ["git_revision", "runtime_images", "dispatcher", "opensandbox", "ts"] },
    { required: ["maintenance", "maintenance_ready", "upgrade_phase", "upgrade_generation", "upgrade_runtime_role", "upgrade_target_version"] },
  ]);
  assert.deepEqual(schema.properties.maintenance.enum, [true]);
  assert.equal(schema.properties.git_revision.type, "string");
  assert.deepEqual(schema.properties.opensandbox.required, ["level", "ready", "error", "checkedAt"]);
  assert.equal("domain" in schema.properties.opensandbox.properties, false);
  assert.deepEqual(schema.properties.opensandbox.properties.error.type, ["string", "null"]);
  assert.equal(schema.properties.opensandbox.properties.checkedAt.format, "date-time");
  assert.equal(schema.properties.version.type, "string");
  assert.deepEqual(schema.properties.concurrency_limits.type, ["object", "null"]);
  assert.deepEqual(schema.properties.concurrency_limits.properties.maxGlobalJobs.type, ["integer", "null"]);
});

test("#2090 镜像工具认同响应区分首次与重复认同，列表支持已合并筛选", () => {
  const { paths } = buildOpenApiDocument();
  assert.ok(paths && typeof paths === "object");
  const routes = new Map(Object.entries(paths));
  const count = { type: "integer", minimum: 0 };
  const schema = {
    type: "object", additionalProperties: false,
    required: ["action", "request_id", "support_job_count", "support_project_count", "human_support_count"],
    properties: {
      action: { enum: ["supported", "already_supported"] }, request_id: { format: "uuid" },
      support_job_count: count, support_project_count: count, human_support_count: count,
    },
  };
  assert.partialDeepStrictEqual(routes.get("/runtime-images/tool-requests/{id}/support"), {
    post: {
      "x-deepsonar-scope": "images:manage",
      responses: { "200": { content: { "application/json": { schema } } } },
    },
  });
  assert.partialDeepStrictEqual(routes.get("/runtime-images/tool-requests"), {
    get: { parameters: [{ in: "query", name: "status", schema: { enum: ["merged"] } }] },
  });
});

test("runtime registry channel OpenAPI is strict and project-scope aware", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const registry = paths["/runtime-images/registry"]?.get as Record<string, any>;
  const channel = paths["/runtime-images/registry/channel"]?.patch as Record<string, any>;
  const pull = paths["/runtime-images/registry/pull"]?.post as Record<string, any>;
  const channels = ["github", "dockerhub", "aliyun-acr"];

  assert.deepEqual(registry.responses["200"].content["application/json"].schema.required, ["schema", "images", "selected_channel"]);
  assert.deepEqual(registry.responses["200"].content["application/json"].schema.properties.selected_channel, {
    type: "string",
    enum: channels,
  });
  assert.equal(channel["x-deepsonar-scope"], "images:manage");
  assert.deepEqual(channel.requestBody.content["application/json"].schema, {
    type: "object",
    additionalProperties: false,
    required: ["channel"],
    properties: { channel: { type: "string", enum: channels } },
  });
  assert.match(String(channel.description), /PROJECT_SCOPE_FORBIDDEN/);
  assert.match(String(channel.description), /github.*dockerhub.*aliyun-acr/);
  assert.match(String(channel.description), /in-flight|pull-status|runtime_image_preparation_busy/);
  assert.equal(channel.responses["202"].content["application/json"].schema.properties.saved.enum[0], false);
  const invalid = channel.responses["400"].content["application/json"].schema;
  assert.deepEqual(invalid.properties.error_code.enum, ["invalid_payload"]);
  assert.deepEqual(invalid.required, ["error", "error_code", "issues"]);
  assert.equal(invalid.additionalProperties, false);
  assert.deepEqual(invalid.properties.issues.items.required, ["path", "code"]);
  assert.equal(invalid.properties.issues.items.properties.path.maxLength, 256);
  assert.equal(invalid.properties.issues.items.additionalProperties, false);
  assert.match(String(channel.responses["403"].content["application/json"].schema.properties.error_code.enum), /PROJECT_SCOPE_FORBIDDEN/);
  assert.match(String(channel.responses["500"].content["application/json"].schema.properties.error_code.enum), /RUNTIME_REGISTRY_CHANNEL_UPDATE_FAILED/);
  assert.match(String(pull.description), /PROJECT_SCOPE_FORBIDDEN/);
  assert.match(String(pull.description), /RUNTIME_IMAGE_CHANNEL_UNAVAILABLE/);
  assert.match(String(paths["/tokens"]?.post?.description), /SCOPE_EXCEEDS_ACTOR|PROJECT_MISMATCH/);
  assert.match(String(paths["/runtime-image-versions/{id}/usage"]?.get?.description), /自身项目/);
  assert.deepEqual(
    pull.responses["409"].content["application/json"].schema.properties.error_code.enum,
    ["RUNTIME_IMAGE_CHANNEL_UNAVAILABLE"],
  );
});

test("RoleConfigInput 支持按版本更新，不接受凭据或扩展绑定（#690 / #2041）", () => {
  const document = buildOpenApiDocument();
  const schemas = (document.components as Record<string, unknown>).schemas as Record<string, Record<string, any>>;
  const props = schemas.RoleConfigInput?.properties ?? {};
  assert.equal(props.expected_config_id.type, "string");
  assert.equal(props.expected_config_id.format, "uuid");
  assert.equal(props.expected_config_id.nullable, true);
  assert.match(props.expected_config_id.description, /null.*不存在.*409 ROLE_CONFIG_VERSION_CONFLICT/);
  assert.equal(props.expected_version.type, "integer");
  assert.equal(props.expected_version.minimum, 1);
  assert.match(props.expected_version.description, /409 ROLE_CONFIG_VERSION_CONFLICT/);
  assert.equal(props.credentials, undefined);
  assert.equal(props.pi_extensions, undefined);
  assert.equal((document.paths as Record<string, unknown>)["/credentials/batch-bind"], undefined);
  assert.equal(schemas.CredentialBatchBindingRequest, undefined);
});

test("governed quality OpenAPI keeps session authority, strict inputs and safe unknown reports", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const schemas = (document.components as Record<string, unknown>).schemas as Record<string, Record<string, any>>;
  const quality = Object.entries(paths).filter(([path]) => path.startsWith("/projects/{id}/finding-quality"));
  const operations = quality.flatMap(([, methods]) => Object.values(methods));
  assert.equal(operations.length, 9);
  for (const operation of operations) {
    assert.equal(operation["x-deepsonar-scope"], "admin");
    assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
    assert.match(operation.description, /stored user session/);
    assert.equal((operation.parameters ?? []).some((parameter: Record<string, unknown>) => parameter.in === "query"), false);
    const success = operation.responses["200"].content["application/json"].schema;
    assert.equal(success.type, "object");
    assert.equal(success.additionalProperties, false);
    assert.equal(success.content, undefined, "Response Objects must not be double-wrapped as schemas");
    assert.deepEqual(success.properties.quality_status.enum, ["not_evaluated"]);
    for (const status of ["400", "401", "403", "404", "409", "413", "500", "503"]) {
      assert.equal(operation.responses[status].content["application/json"].schema.type, "object");
    }
  }
  assert.equal(schemas.FindingQualityProtocol.additionalProperties, false);
  assert.equal(schemas.FindingQualityDataset.additionalProperties, false);
  assert.deepEqual(schemas.FindingQualityDataset.properties.kind.enum, ["synthetic", "human_labeled"]);
  assert.equal(schemas.FindingQualityVersion.properties.expected_version.type, "string");
  assert.deepEqual(schemas.FindingQualityVersion.required, ["expected_version"]);
  const report = schemas.FindingQualitySafeReport;
  assert.equal(report.additionalProperties, false);
  assert.deepEqual(report.properties.dataset_kind.enum, ["synthetic", "human_labeled"]);
  for (const raw of ["input", "pairs", "sources", "selections", "selection", "decisions", "observations"]) {
    assert.equal(report.properties[raw], undefined);
  }
  const operation = paths["/projects/{id}/finding-quality/protocols/{protocolId}/report"].get;
  assert.deepEqual(operation.responses["200"].content["application/json"].schema.properties.report, {
    $ref: "#/components/schemas/FindingQualitySafeReport",
  });
});

test("#1264 人工处置请求体把 evidence_refs 写成正式 schema", () => {
  const document = buildOpenApiDocument() as unknown as {
    paths: Record<string, { patch?: { requestBody?: { content: { "application/json": { schema: {
      additionalProperties?: boolean;
      properties: Record<string, { type?: string; maxItems?: number; items?: { type?: string; format?: string } }>;
    } } } } } }>;
  };
  const body = document.paths["/findings/{id}/disposition"]!.patch!.requestBody!
    .content["application/json"].schema;
  assert.equal(body.additionalProperties, false);
  const evidence = body.properties.evidence_refs!;
  assert.equal(evidence.type, "array");
  assert.equal(evidence.maxItems, 10);
  assert.deepEqual(evidence.items, { type: "string", format: "uuid" });
});

test("#1219 create task OpenAPI declares the optional environment object", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const body = paths["/projects/{id}/tasks"]?.post?.requestBody;
  const schema = body?.content?.["application/json"]?.schema ?? {};
  const environment = schema.properties?.environment;
  assert.ok(environment, "生成的客户端必须能拿到 environment 字段");
  assert.equal(environment.type, "object");
  assert.equal(environment.additionalProperties, false);
  assert.deepEqual(Object.keys(environment.properties ?? {}).sort(), ["software", "version"]);
  for (const key of ["software", "version"]) {
    const field = environment.properties[key];
    assert.equal(field.type, "string");
    assert.equal(field.minLength, 1);
    assert.equal(field.maxLength, 80);
  }
  assert.equal((schema.required ?? []).includes("environment"), false, "environment 必须可选");
});

test("#1725 finding-research recluster OpenAPI defaults to dry_run and requires findings:write", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const op = paths["/projects/{id}/finding-research/recluster"]?.post;
  assert.ok(op, "POST /projects/{id}/finding-research/recluster 必须在 OpenAPI 中登记");
  assert.equal(op["x-deepsonar-scope"], "findings:write");
  const reqSchema = op.requestBody?.content?.["application/json"]?.schema;
  assert.equal(reqSchema?.additionalProperties, false);
  assert.equal(reqSchema?.properties?.dry_run?.default, true);
  assert.equal(reqSchema?.properties?.include_singletons?.default, false);
  const resSchema = op.responses?.["200"]?.content?.["application/json"]?.schema;
  assert.equal(resSchema?.additionalProperties, false);
  assert.ok(resSchema?.required?.includes("duplicate_clusters"));
  assert.ok(resSchema?.required?.includes("conflicts"));
});

test("#1752 waiting-classification 与 recovery-diagnostics OpenAPI 区分身份核对与拒绝归因", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const waiting = paths["/jobs/waiting-classification"]?.get;
  const diag = paths["/jobs/{id}/recovery-diagnostics"]?.get;
  assert.ok(waiting && diag, "两个管理诊断只读接口必须在 OpenAPI 中登记");
  assert.equal(waiting["x-deepsonar-scope"], "admin");
  assert.equal(diag["x-deepsonar-scope"], "admin");
  assert.match(String(waiting.description), /回执身份核对不等于归因已确认/);
  assert.match(String(waiting.description), /model_repair_exhausted/);
  assert.match(String(waiting.description), /unconfirmed_repair_exhausted/);
  assert.match(String(diag.description), /回执身份核对不等于平台死路归因已确认/);

  const expectedCategories = [
    "unknown_effects",
    "confirmed_platform_dead_end",
    "model_repair_exhausted",
    "unconfirmed_repair_exhausted",
    "human_decision",
    "authorized_operator",
    "no_signal",
  ];
  const expectedCauses = ["platform_blocker", "model_correctable", "mixed", "unconfirmed", null];

  const waitingSchema = waiting.responses["200"].content["application/json"].schema;
  assert.equal(waitingSchema.additionalProperties, false);
  const itemSchema = waitingSchema.properties.items.items;
  assert.deepEqual(itemSchema.properties.category.enum, expectedCategories);
  const waitingSignals = itemSchema.properties.signals;
  assert.equal(waitingSignals.additionalProperties, false);
  assert.deepEqual(waitingSignals.properties.rejected_completion_cause.enum, expectedCauses);
  assert.ok(waitingSignals.required.includes("rejected_completion_cause"));
  assert.ok(waitingSignals.required.includes("rejected_completion_error_codes"));
  assert.ok(waitingSignals.required.includes("platform_recovery_failed"));

  const diagSchema = diag.responses["200"].content["application/json"].schema;
  assert.equal(diagSchema.additionalProperties, false);
  assert.deepEqual(diagSchema.properties.classification.properties.category.enum, expectedCategories);
  assert.deepEqual(
    diagSchema.properties.classification.properties.signals.properties.rejected_completion_cause.enum,
    expectedCauses,
  );
});

test("#1761 画布列表 OpenAPI 声明只读布尔字段 has_running_job 且沿用 tasks:read", () => {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, any>>;
  const listOp = paths["/projects/{id}/canvases"]?.get;
  assert.ok(listOp, "GET /projects/{id}/canvases 必须在 OpenAPI 中登记");
  assert.equal(listOp["x-deepsonar-scope"], "tasks:read");
  assert.match(String(listOp.description), /has_running_job/);
  const listSchema = listOp.responses["200"].content["application/json"].schema;
  assert.equal(listSchema.type, "array");
  assert.ok(listSchema.items.required.includes("has_running_job"));
  assert.equal(listSchema.items.properties.has_running_job.type, "boolean");
  assert.match(String(paths["/canvases/{id}"]?.get?.description), /has_running_job/);
  assert.match(String(paths["/canvases/{id}/summary"]?.get?.description), /has_running_job/);
  assert.match(String(paths["/canvases/{id}/delta"]?.get?.description), /has_running_job/);
});

test("#1821 四个画布只读接口声明同一对可空的最近结束字段", () => {
  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const schema = (path: string) => {
    const op = paths[path]?.get;
    assert.equal(op["x-deepsonar-scope"], "tasks:read");
    return op.responses["200"].content["application/json"].schema;
  };
  for (const item of [
    schema("/projects/{id}/canvases").items,
    schema("/canvases/{id}").properties.canvas,
    schema("/canvases/{id}/summary").properties.canvas,
    schema("/canvases/{id}/delta"),
  ]) {
    for (const key of ["last_terminal_job_id", "last_terminal_job_status"]) {
      assert.ok(item.required.includes(key));
      assert.equal(item.properties[key].nullable, true);
      assert.equal(item.properties[key].readOnly, true);
    }
    assert.equal(item.properties.last_terminal_job_id.format, "uuid");
    assert.deepEqual(item.properties.last_terminal_job_status.enum, ["succeeded", "failed", "timeout", "cancelled", "orphan", null]);
  }
});

test("#1918 画布列表与详情 OpenAPI 声明等待态细分计数", () => {
  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const listItem = paths["/projects/{id}/canvases"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema?.items;
  const detailCanvas = paths["/canvases/{id}"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema?.properties?.canvas;
  for (const schema of [listItem, detailCanvas]) {
    for (const key of ["open_human_request_count", "answered_human_resume_count", "platform_recovery_wait_count"]) {
      assert.ok(schema.required.includes(key), `missing required ${key}`);
      assert.equal(schema.properties[key].type, "integer");
      assert.equal(schema.properties[key].minimum, 0);
      assert.equal(schema.properties[key].readOnly, true);
    }
  }
});

test("goal-autopilot 与 delivery-summary OpenAPI 声明完整请求/响应契约、tags 与 query 参数", () => {
  const doc = buildOpenApiDocument();
  const paths = doc.paths as Record<string, Record<string, any>>;
  const schemas = (doc.components as Record<string, any>).schemas as Record<string, any>;
  const tags = (doc.tags as Array<{ name: string }>).map((tag) => tag.name);

  assert.ok(tags.includes("Project Goal Autopilot"));
  assert.ok(tags.includes("Delivery Automation"));

  for (const name of [
    "GoalAutopilotSeverityCounts",
    "GoalAutopilotRoundProgressSummary",
    "GoalAutopilotFindingSummaryCounts",
    "GoalAutopilotConfirmedFindingItem",
    "PutProjectGoalBody",
    "CreateProjectGoalRoundBody",
    "PatchProjectGoalStateBody",
    "CreateProjectGoalMessageBody",
    "ProjectGoalWriteReceipt",
    "ProjectGoalAutopilotResponse",
  ]) {
    assert.ok(schemas[name], `missing OpenAPI schema ${name}`);
  }
  assert.equal(
    schemas.GoalAutopilotFindingSummaryCounts.properties.active_confirmed_by_severity.$ref,
    "#/components/schemas/GoalAutopilotSeverityCounts",
  );
  assert.equal(
    schemas.GoalAutopilotFindingSummaryCounts.properties.current_round.$ref,
    "#/components/schemas/GoalAutopilotRoundProgressSummary",
  );
  assert.equal(schemas.GoalAutopilotFindingSummaryCounts.properties.current_round.nullable, true);
  assert.ok(schemas.GoalAutopilotConfirmedFindingItem.required.includes("disposition"));
  assert.ok(schemas.GoalAutopilotConfirmedFindingItem.required.includes("in_current_round"));

  const getGoal = paths["/projects/{id}/goal-autopilot"].get;
  assert.equal(getGoal["x-deepsonar-scope"], "tasks:read");
  assert.match(getGoal.description, /findings:read/);
  assert.equal(
    getGoal.responses["200"].content["application/json"].schema.$ref,
    "#/components/schemas/ProjectGoalAutopilotResponse",
  );
  assert.equal(
    schemas.ProjectGoalAutopilotResponse.properties.findings_summary.$ref,
    "#/components/schemas/GoalAutopilotFindingSummaryCounts",
  );
  assert.equal(schemas.ProjectGoalAutopilotResponse.properties.findings_summary.nullable, true);
  assert.equal(
    schemas.ProjectGoalAutopilotResponse.properties.recent_confirmed_findings.items.$ref,
    "#/components/schemas/GoalAutopilotConfirmedFindingItem",
  );

  for (const [pathKey, method, bodyRef, statusCode] of [
    ["/projects/{id}/goal-autopilot/goal", "put", "#/components/schemas/PutProjectGoalBody", "200"],
    ["/projects/{id}/goal-autopilot/rounds", "post", "#/components/schemas/CreateProjectGoalRoundBody", "201"],
    ["/projects/{id}/goal-autopilot/state", "patch", "#/components/schemas/PatchProjectGoalStateBody", "200"],
    ["/projects/{id}/goal-autopilot/messages", "post", "#/components/schemas/CreateProjectGoalMessageBody", "201"],
  ] as const) {
    const op = paths[pathKey][method];
    assert.equal(op["x-deepsonar-scope"], "tasks:write");
    assert.equal(op.requestBody.content["application/json"].schema.$ref, bodyRef);
    const refs = op.responses[statusCode].content["application/json"].schema.oneOf.map((s: any) => s.$ref);
    assert.deepEqual(refs, [
      "#/components/schemas/ProjectGoalAutopilotResponse",
      "#/components/schemas/ProjectGoalWriteReceipt",
    ]);
    assert.ok(op.responses["409"].description);
  }

  const projectSummaryParams = (paths["/projects/{id}/delivery-summary"].get.parameters as Array<{ name: string }>).map((p) => p.name);
  assert.ok(projectSummaryParams.includes("delivery_batch"));
  assert.ok(projectSummaryParams.includes("baseline_status"));
  assert.ok(projectSummaryParams.includes("delivery_verdict"));
  assert.ok(projectSummaryParams.includes("search"));
  assert.ok(projectSummaryParams.includes("limit"));

  const globalSummaryParams = (paths["/delivery-summary"].get.parameters as Array<{ name: string }>).map((p) => p.name);
  assert.ok(globalSummaryParams.includes("project_id"));
  assert.ok(globalSummaryParams.includes("delivery_batch"));
  assert.ok(globalSummaryParams.includes("limit"));
});

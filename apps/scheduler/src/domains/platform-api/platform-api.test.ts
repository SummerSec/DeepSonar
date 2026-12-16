import assert from "node:assert/strict";
import test from "node:test";
import { ControlToolInputSchemasJson } from "@deepsonar/shared-types";
import {
  buildCapabilitiesProjection,
  buildPlatformOpenApiDocument,
  getPlatformOperation,
  PLATFORM_CONTROL_ROUTE_PATHS,
} from "./operations.js";
import {
  capabilityExpiryForJob,
  generateCapabilityToken,
  hashJobSnapshot,
  parseCapabilityToken,
} from "./tokens.js";
import { canonicalPlatformInputHash } from "./routes.js";
import {
  PlatformRuntimeHandlerError,
  registerRuntimeHandler,
  unregisterRuntimeHandler,
  invokeRuntimeHandler,
  listRuntimeHandlers,
} from "./registry.js";

test("Platform API routes use the same-level Job-scoped contract", () => {
  assert.deepEqual(PLATFORM_CONTROL_ROUTE_PATHS, {
    capabilities: "/control/v1/jobs/:jobId/capabilities",
    openapi: "/control/v1/jobs/:jobId/openapi.json",
    operation: "/control/v1/jobs/:jobId/operations/:operationId",
  });
});

test("dynamic OpenAPI only projects allowlisted concrete operations", () => {
  const document = buildPlatformOpenApiDocument({
    jobId: "00000000-0000-4000-8000-000000000001",
    operationIds: ["emit_progress", "list_available_roles"],
  });
  const paths = document.paths as Record<string, Record<string, any>>;
  assert.ok(paths["/control/v1/jobs/{jobId}/operations/emit_progress"]?.post);
  assert.ok(paths["/control/v1/jobs/{jobId}/operations/list_available_roles"]?.post);
  assert.equal(paths["/control/v1/jobs/{jobId}/operations/emit_progress"].post.operationId, "emit_progress");
  assert.equal(paths["/control/v1/jobs/{jobId}/operations/emit_finding"], undefined);
  assert.deepEqual(
    paths["/control/v1/jobs/{jobId}/operations/emit_progress"].post.requestBody.content["application/json"].schema,
    ControlToolInputSchemasJson.emit_progress,
  );
  assert.equal(paths["/control/v1/jobs/{jobId}/operations/emit_progress"].post.parameters.find((p: any) => p.name === "Idempotency-Key").required, true);
  const rejected = paths["/control/v1/jobs/{jobId}/operations/emit_progress"].post.responses["422"].content["application/json"].schema;
  assert.ok(rejected.properties.repair);
  assert.deepEqual(rejected.properties.repair.properties.category.enum, [
    "model_correctable",
    "transient_retryable",
    "unknown_external_effect",
    "permanent_failure",
  ]);
  assert.ok(paths["/control/v1/jobs/{jobId}/operations/emit_progress"].post.responses["500"]);
  assert.ok(paths["/control/v1/jobs/{jobId}/operations/emit_progress"].post.responses["503"].content["application/json"].schema.properties.repair);
});

test("request_human OpenAPI requires the strict four-field actionable guidance contract", () => {
  const document = buildPlatformOpenApiDocument({
    jobId: "00000000-0000-4000-8000-000000000001",
    operationIds: ["request_human"],
  });
  const operation = (document.paths as Record<string, Record<string, any>>)
    ["/control/v1/jobs/{jobId}/operations/request_human"].post;
  const schema = operation.requestBody.content["application/json"].schema;
  assert.deepEqual(schema.required, ["reason", "guidance", "subject"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.guidance.required, ["question", "required_action", "reply_instructions", "after_reply"]);
  assert.equal(schema.properties.guidance.additionalProperties, false);
  assert.match(operation.description, /guidance/);
  assert.match(operation.description, /reply/);
  assert.deepEqual(schema, ControlToolInputSchemasJson.request_human);
});

test("capability discovery operations are registered read-only Job control APIs", () => {
  for (const operationId of [
    "list_capabilities",
    "search_capabilities",
    "describe_capability",
    "validate_composition",
    "preview_materialization",
  ]) {
    const document = buildPlatformOpenApiDocument({
      jobId: "00000000-0000-4000-8000-000000000001",
      operationIds: [operationId],
    });
    const paths = document.paths as Record<string, Record<string, any>>;
    const operation = paths[`/control/v1/jobs/{jobId}/operations/${operationId}`]?.post;
    assert.ok(operation, `${operationId} must be projectable`);
    assert.equal(operation.operationId, operationId);
    const schema = ControlToolInputSchemasJson[operationId as keyof typeof ControlToolInputSchemasJson] as Record<string, unknown>;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    const projection = buildCapabilitiesProjection({
      jobId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      canvasId: null,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      operationIds: [operationId],
    });
    assert.equal(projection.operations[0]?.read_only, true);
    assert.equal(projection.operations[0]?.event_type, null);
  }
});

test("graph_query is a registered read-only Job control API", () => {
  const document = buildPlatformOpenApiDocument({
    jobId: "00000000-0000-4000-8000-000000000001",
    operationIds: ["graph_query"],
  });
  const paths = document.paths as Record<string, Record<string, any>>;
  const operation = paths["/control/v1/jobs/{jobId}/operations/graph_query"]?.post;
  assert.ok(operation, "graph_query must be projectable into the Job-scoped OpenAPI");
  assert.equal(operation.operationId, "graph_query");
  const schema = ControlToolInputSchemasJson.graph_query as Record<string, unknown>;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.equal(Array.isArray(schema.anyOf), false);
  assert.equal(Array.isArray(schema.oneOf), false);
  const projection = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["graph_query"],
  });
  assert.equal(projection.operations[0]?.read_only, true);
  assert.equal(projection.operations[0]?.event_type, null);
});

test("list_available_runtime_images is a registered read-only operation with a strict empty payload", () => {
  const document = buildPlatformOpenApiDocument({
    jobId: "00000000-0000-4000-8000-000000000001",
    operationIds: ["list_available_runtime_images"],
  });
  const paths = document.paths as Record<string, Record<string, any>>;
  const operation = paths["/control/v1/jobs/{jobId}/operations/list_available_runtime_images"]?.post;
  assert.ok(operation, "operation must be projectable into the Job-scoped OpenAPI");
  assert.equal(operation.operationId, "list_available_runtime_images");
  const schema = ControlToolInputSchemasJson.list_available_runtime_images as Record<string, unknown>;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  const projection = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: null,
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["list_available_runtime_images"],
  });
  assert.equal(projection.operations[0]?.read_only, true);
  assert.equal(projection.operations[0]?.event_type, null);
});

test("list_available_agent_clis / providers / skill_sources are registered read-only Hub composition ops", () => {
  for (const operationId of ["list_available_agent_clis", "list_available_providers", "list_available_skill_sources"] as const) {
    const document = buildPlatformOpenApiDocument({
      jobId: "00000000-0000-4000-8000-000000000001",
      operationIds: [operationId],
    });
    const paths = document.paths as Record<string, Record<string, any>>;
    const operation = paths[`/control/v1/jobs/{jobId}/operations/${operationId}`]?.post;
    assert.ok(operation, `${operationId} must be projectable into the Job-scoped OpenAPI`);
    assert.equal(operation.operationId, operationId);
    const schema = ControlToolInputSchemasJson[operationId] as Record<string, unknown>;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    const projection = buildCapabilitiesProjection({
      jobId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      canvasId: null,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      operationIds: [operationId],
    });
    assert.equal(projection.operations[0]?.read_only, true);
    assert.equal(projection.operations[0]?.event_type, null);
  }
});

test("capabilities projection does not expose a token and points to same-level operation URLs", () => {
  const projection = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: null,
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["emit_fact"],
  });
  assert.equal(projection.openapi_url, "/control/v1/jobs/00000000-0000-4000-8000-000000000001/openapi.json");
  assert.equal(projection.operations[0]?.invoke_url, "/control/v1/jobs/00000000-0000-4000-8000-000000000001/operations/emit_fact");
  assert.deepEqual(projection.operations[0]?.input_schema, ControlToolInputSchemasJson.emit_fact);
  assert.equal("token" in projection, false);
});

test("capability token generation stores only a safe prefix/hash representation", () => {
  const generated = generateCapabilityToken();
  assert.match(generated.plaintext, /^deepsonarcap_[0-9a-f]{8}_[A-Za-z0-9_-]{32,}$/);
  assert.equal(parseCapabilityToken(generated.plaintext)?.prefix, generated.prefix);
  assert.equal(parseCapabilityToken("deepsonar_test_secret"), null);
  assert.equal(hashJobSnapshot({ b: 2, a: 1 }), hashJobSnapshot({ a: 1, b: 2 }));
  assert.notEqual(generated.hash, generated.plaintext);
});

test("capability expiry covers the Job deadline but explicit TTL can only shorten it", () => {
  const now = new Date("2030-01-01T00:00:00.000Z");
  const deadline = capabilityExpiryForJob({ now, startedAt: now, timeoutSec: 7200 });
  assert.equal(deadline.toISOString(), "2030-01-01T02:00:00.000Z");
  const shortened = capabilityExpiryForJob({ now, startedAt: now, timeoutSec: 7200, ttlSec: 600 });
  assert.equal(shortened.toISOString(), "2030-01-01T00:10:00.000Z");
  const capped = capabilityExpiryForJob({ now, startedAt: now, timeoutSec: 600, ttlSec: 7200 });
  assert.equal(capped.toISOString(), "2030-01-01T00:10:00.000Z");
  const continuation=capabilityExpiryForJob({now,startedAt:now,timeoutSec:7200,
    executionDeadlineAt:new Date('2030-01-01T00:02:00Z')});
  assert.equal(continuation.toISOString(),'2030-01-01T00:02:00.000Z');
});

test("canonical input hashing distinguishes changed idempotent payloads", () => {
  assert.equal(canonicalPlatformInputHash({ b: 2, a: 1 }), canonicalPlatformInputHash({ a: 1, b: 2 }));
  assert.notEqual(canonicalPlatformInputHash({ message: "one" }), canonicalPlatformInputHash({ message: "two" }));
});

test("runtime handler registry supports JSON read results and lifecycle operations", async () => {
  const jobId = "00000000-0000-4000-8000-000000000003";
  unregisterRuntimeHandler(jobId);
  let calls = 0;
  registerRuntimeHandler(jobId, async (context) => {
    calls += 1;
    return { operation: context.operationId, event_id: context.eventId, input: context.input };
  });
  assert.deepEqual(listRuntimeHandlers(jobId), ["*"]);
  const result = await invokeRuntimeHandler({
    jobId,
    projectId: "00000000-0000-4000-8000-000000000004",
    canvasId: null,
    operationId: "list_available_roles",
    input: {},
    eventId: "00000000-0000-4000-8000-000000000005",
    tokenId: "00000000-0000-4000-8000-000000000006",
    idempotencyKey: "00000000-0000-4000-8000-000000000007",
  });
  assert.deepEqual(result, {
    operation: "list_available_roles",
    event_id: "00000000-0000-4000-8000-000000000005",
    input: {},
  });
  assert.equal(calls, 1);
  assert.equal(unregisterRuntimeHandler(jobId), true);
  await assert.rejects(
    () => invokeRuntimeHandler({
      jobId,
      projectId: "00000000-0000-4000-8000-000000000004",
      canvasId: null,
      operationId: "list_shared_assets",
      input: {},
      eventId: "00000000-0000-4000-8000-000000000005",
      tokenId: "00000000-0000-4000-8000-000000000006",
      idempotencyKey: null,
    }),
    (error: unknown) => error instanceof PlatformRuntimeHandlerError && error.code === "HANDLER_NOT_REGISTERED",
  );
});

test("runtime handler registry preserves safe semantic rejection metadata", async () => {
  const jobId = "00000000-0000-4000-8000-000000000013";
  registerRuntimeHandler(jobId, async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "rejected", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
      path: "message",
    });
  });
  await assert.rejects(
    () => invokeRuntimeHandler({
      jobId,
      projectId: "00000000-0000-4000-8000-000000000014",
      canvasId: null,
      operationId: "emit_progress",
      input: {},
      eventId: "00000000-0000-4000-8000-000000000015",
      tokenId: "00000000-0000-4000-8000-000000000016",
      idempotencyKey: "00000000-0000-4000-8000-000000000017",
    }),
    (error: unknown) => error instanceof PlatformRuntimeHandlerError
      && error.code === "OPERATION_REJECTED"
      && error.rejection?.errorCode === "invalid_payload",
  );
  unregisterRuntimeHandler(jobId);
});


test("only completion requires revision; completion and Plan operations offer receipt lookup", () => {
  const document = buildPlatformOpenApiDocument({ jobId: "00000000-0000-4000-8000-000000000001", operationIds: ["mark_job_done", "emit_progress", "submit_hub_decision", "request_human"] });
  const paths = document.paths as Record<string, any>;
  const done = paths["/control/v1/jobs/{jobId}/operations/mark_job_done"];
  const progress = paths["/control/v1/jobs/{jobId}/operations/emit_progress"];
  assert.equal(done.post.parameters.find((p: any) => p.name === "X-DeepSonar-Proposal-Revision").required, true);
  assert.equal(done.get.parameters.find((p: any) => p.name === "receipt_key").required, false);
  assert.equal(progress.post.parameters.some((p: any) => p.name === "X-DeepSonar-Proposal-Revision"), false);
  assert.equal(progress.get.parameters.some((p: any) => p.name === "receipt_key"), false);
  for(const operation of ["submit_hub_decision", "request_human"]) {
    const path=paths[`/control/v1/jobs/{jobId}/operations/${operation}`];
    const receiptParam = path.get.parameters.find((p:any)=>p.name==="receipt_key");
    assert.equal(receiptParam.required,false);
    assert.match(receiptParam.description, /404.*never authorizes replaying with a new Idempotency-Key/i);
    assert.equal(path.post.parameters.some((p:any)=>p.name==="X-DeepSonar-Proposal-Revision"),false);
  }
  const hubPost = paths["/control/v1/jobs/{jobId}/operations/submit_hub_decision"].post;
  assert.match(hubPost.description, /payload_file must be the only top-level field/i);
  assert.match(hubPost.description, /expected_revision/i);
});


test("reference refresh hints do not change other operations, error classes or codes", async () => {
  const { controlRuntimeRejection, withScopedReferenceRefresh } = await import("./repair.js");
  const principal = { jobId: "00000000-0000-4000-8000-000000000001", canvasId: "canvas", operationIds: ["graph_query"] };
  for (const input of [
    { operation: "mark_job_done", code: "invalid_node_ref", retryable: true },
    { operation: "submit_hub_decision", code: "invalid_payload", retryable: true },
    { operation: "submit_hub_decision", code: "invalid_node_ref", retryable: false },
  ]) {
    const body = controlRuntimeRejection({ ...input, message: "rejected" });
    assert.equal(withScopedReferenceRefresh(body, principal), body);
  }
});

test("mark_job_done projection prunes verdict and missing_evidence for non-verify jobs", () => {
  const jobId = "00000000-0000-4000-8000-000000000001";
  const projectId = "00000000-0000-4000-8000-000000000002";
  for (const jobType of ["audit", "explore", "hub_reason", "review", "test", "report", undefined]) {
    const projection = buildCapabilitiesProjection({
      jobId,
      jobType,
      projectId,
      canvasId: null,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      operationIds: ["mark_job_done"],
    });
    const op = projection.operations[0]!;
    const props = op.input_schema.properties as Record<string, unknown>;
    const expected = jobType === "report" ? ["summary", "report_citations"] : ["summary"];
    const usage = jobType === "report" ? /shared_asset_sources/ : /only summary is accepted/i;
    assert.deepEqual(Object.keys(props), expected);
    assert.equal("verdict" in props, false);
    assert.equal("missing_evidence" in props, false);
    assert.deepEqual(op.input_schema.required, ["summary"]);
    assert.equal(op.input_schema.additionalProperties, false);
    assert.match(op.description, usage);
    assert.doesNotMatch(op.description, /optional verification verdict/i);

    const openapi = buildPlatformOpenApiDocument({
      jobId,
      jobType,
      operationIds: ["mark_job_done"],
    });
    const postOp = (openapi.paths as Record<string, any>)["/control/v1/jobs/{jobId}/operations/mark_job_done"].post;
    const postSchema = postOp.requestBody.content["application/json"].schema;
    const compSchema = (openapi.components as any).schemas.mark_job_done;
    assert.deepEqual(Object.keys(postSchema.properties), expected);
    assert.deepEqual(Object.keys(compSchema.properties), expected);
    assert.deepEqual(postSchema.required, ["summary"]);
    assert.equal(postSchema.additionalProperties, false);
    assert.match(postOp.description, usage);

    const single = getPlatformOperation("mark_job_done", { jobType });
    assert.ok(single);
    assert.deepEqual(Object.keys(single.inputSchema.properties as Record<string, unknown>), expected);
    assert.equal(single.inputSchema.additionalProperties, false);
  }
});

test("mark_job_done projection keeps required verdict and rework-only missing_evidence for verify jobs without mutating shared schema", () => {
  const jobId = "00000000-0000-4000-8000-000000000001";
  const projectId = "00000000-0000-4000-8000-000000000002";
  // Project non-verify first to prove it cannot mutate the shared base schema.
  buildCapabilitiesProjection({
    jobId,
    jobType: "audit",
    projectId,
    canvasId: null,
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["mark_job_done"],
  });

  for (const jobType of ["verify_finding", "verify"]) {
    const projection = buildCapabilitiesProjection({
      jobId,
      jobType,
      projectId,
      canvasId: null,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      operationIds: ["mark_job_done"],
    });
    const op = projection.operations[0]!;
    const props = op.input_schema.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(props).sort(), ["missing_evidence", "summary", "verdict"]);
    assert.deepEqual(op.input_schema.required, ["summary", "verdict"]);
    assert.equal(op.input_schema.additionalProperties, false);
    assert.equal(props.missing_evidence?.minItems, 1);
    assert.match(String(props.missing_evidence?.description), /rework/i);
    assert.match(op.description, /required verdict/i);
    assert.match(op.description, /rework/i);

    const openapi = buildPlatformOpenApiDocument({
      jobId,
      jobType,
      operationIds: ["mark_job_done"],
    });
    const postOp = (openapi.paths as Record<string, any>)["/control/v1/jobs/{jobId}/operations/mark_job_done"].post;
    const postSchema = postOp.requestBody.content["application/json"].schema;
    const compSchema = (openapi.components as any).schemas.mark_job_done;
    assert.deepEqual(Object.keys(postSchema.properties).sort(), ["missing_evidence", "summary", "verdict"]);
    assert.deepEqual(postSchema.required, ["summary", "verdict"]);
    assert.deepEqual(compSchema.required, ["summary", "verdict"]);
    assert.equal(postSchema.properties.missing_evidence.minItems, 1);

    const single = getPlatformOperation("mark_job_done", { jobType });
    assert.ok(single);
    assert.deepEqual(Object.keys(single.inputSchema.properties as Record<string, unknown>).sort(), ["missing_evidence", "summary", "verdict"]);
    assert.deepEqual(single.inputSchema.required, ["summary", "verdict"]);
  }

  const sharedProps = (ControlToolInputSchemasJson.mark_job_done as Record<string, any>).properties;
  assert.deepEqual(Object.keys(sharedProps).sort(), ["missing_evidence", "report_citations", "summary", "verdict"]);
});

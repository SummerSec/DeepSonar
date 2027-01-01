import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ControlToolInputSchemasJson, ReadProjectKnowledgePayload } from "@deepsonar/shared-types";
import type { sql } from "../../db.js";
import { platformToolGuide } from "../../platform-tools.js";
import { isActiveInflightPendingEffect } from "../job-attempt/active-inflight-effect.js";
import { completionInputDigest, completionReceiptId } from "../event-ingestion/completion-receipt.js";
import {
  AGENT_OPERATION_NEXT_ACTION_NOTES,
  attachAgentResponseNote,
  buildAgentOperationNote,
  buildCapabilitiesNote,
  buildControlErrorNote,
  buildKnowledgeSearchNote,
  buildOpenApiNote,
  buildOperationContractNote,
} from "./agent-note.js";
import {
  buildCapabilitiesProjection,
  buildPlatformOpenApiDocument,
  getPlatformOperation,
  parseCapabilitiesView,
  PLATFORM_CONTROL_ROUTE_PATHS,
  PLATFORM_OPERATION_IDS,
} from "./operations.js";
import {
  readCompletionExecutionState,
  repairBudgetRequiresReconciliation,
} from "./completion-state.js";
import {
  evaluateCompletionCommitGate,
  invokeDurableCompletion,
  type CompletionCommitGateRow,
} from "./completion.js";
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
  const description = projection.operations[0]?.description;
  assert.ok(description);
  assert.equal(operation.description, description);
  for (const guide of [description, platformToolGuide(["graph_query"])]) {
    const rule = guide.split(/[.。\n]/).find((sentence) => sentence.includes("422"));
    assert.ok(rule);
    assert.match(rule, /findings.*finding_detail.*project/);
    assert.match(rule, /\bverify\b.*\breview\b.*independent_review/);
    assert.match(rule, /拒绝|fail closed/);
  }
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
    const expected = jobType === "report" ? ["summary", "report_citations", "openui"] : ["summary"];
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
    assert.deepEqual(Object.keys(props).sort(), ["category", "missing_evidence", "single_decision", "summary", "verdict"]);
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
    assert.deepEqual(Object.keys(postSchema.properties).sort(), ["category", "missing_evidence", "single_decision", "summary", "verdict"]);
    assert.deepEqual(postSchema.required, ["summary", "verdict"]);
    assert.deepEqual(compSchema.required, ["summary", "verdict"]);
    assert.equal(postSchema.properties.missing_evidence.minItems, 1);

    const single = getPlatformOperation("mark_job_done", { jobType });
    assert.ok(single);
    assert.deepEqual(Object.keys(single.inputSchema.properties as Record<string, unknown>).sort(), ["category", "missing_evidence", "single_decision", "summary", "verdict"]);
    assert.deepEqual(single.inputSchema.required, ["summary", "verdict"]);
  }

  const sharedProps = (ControlToolInputSchemasJson.mark_job_done as Record<string, any>).properties;
  assert.deepEqual(Object.keys(sharedProps).sort(), ["category", "missing_evidence", "openui", "report_citations", "single_decision", "summary", "verdict"]);
});

test("#1753 repairBudgetRequiresReconciliation only exempts current active-attempt pending repair usage", () => {
  assert.equal(repairBudgetRequiresReconciliation({ budget: null, activeRunningAttempt: false, hasForeignPendingRepairEffect: true }), false);
  assert.equal(repairBudgetRequiresReconciliation({ budget: { usage_status: "known" }, activeRunningAttempt: false, hasForeignPendingRepairEffect: true }), false);
  assert.equal(repairBudgetRequiresReconciliation({ budget: { usage_status: "unknown" }, activeRunningAttempt: true, hasForeignPendingRepairEffect: false }), true);
  assert.equal(repairBudgetRequiresReconciliation({ budget: { usage_status: "pending" }, activeRunningAttempt: true, hasForeignPendingRepairEffect: false }), false);
  assert.equal(repairBudgetRequiresReconciliation({ budget: { usage_status: "pending" }, activeRunningAttempt: false, hasForeignPendingRepairEffect: false }), true);
  assert.equal(repairBudgetRequiresReconciliation({ budget: { usage_status: "pending" }, activeRunningAttempt: true, hasForeignPendingRepairEffect: true }), true);
});

test("#1753 readCompletionExecutionState exempts active running gateway_model_request and blocks cancelled/prior/terminal/non-exempt effects", async () => {
  type MockEffect = {
    job_id: string;
    attempt_id: string;
    effect_kind: string;
    status: "effect_pending" | "unknown" | "settled";
    repair_receipt_ref?: string;
    ledger_settlement_status?: "settled" | "unknown" | null;
  };
  const runScenario = async (input: {
    jobStatus: string;
    attempt: { id: string; status: string; cancel_requested: boolean } | null;
    effects: MockEffect[];
    rejectedReceiptRef?: string;
    memberJobIds?: string[];
  }) => {
    const jobId = randomUUID();
    const projectId = randomUUID();
    const members = input.memberJobIds ?? [jobId];
    const effects = input.effects.map(effect => ({ ...effect, job_id: effect.job_id || jobId }));
    let lastAttemptPredArgs: unknown[] | null = null;
    registerRuntimeHandler(jobId, async () => ({}), ["mark_job_done"]);
    try {
      const db = Object.assign(async (strings: TemplateStringsArray, ...parameters: unknown[]) => {
        const query = strings.join("?").replace(/\s+/g, " ");
        if (query.includes("COALESCE(budget_owner_job_id,id) AS root")) return [{ root: members[0] }];
        if (query.includes("SELECT id FROM jobs WHERE id=")) return members.map(id => ({ id }));
        if (query.includes("FROM job_continuations")) return [];
        if (query.includes("FROM human_requests")) return [];
        if (query.includes("FROM jobs j LEFT JOIN canvases c ON c.id=j.canvas_id")) {
          return [{ started_at: new Date(), timeout_sec: 3600, execution_deadline_at: null, agent_snapshot_json: {}, target_json: {} }];
        }
        if (query.includes("host_process_audits")) return [];
        if (query.includes("FROM job_attempt_effects WHERE job_id=ANY") && query.includes("status<>'settled'")) {
          return effects.some(e => e.status !== "settled") ? [{ id: randomUUID() }] : [];
        }
        if (query.includes("SELECT id,project_id,status,lease_expires_at")) {
          return [{ id: jobId, project_id: projectId, status: input.jobStatus, leased: true, within_time: true }];
        }
        if (query.includes("SELECT id,status,cancel_requested FROM job_attempts")) {
          return input.attempt ? [input.attempt] : [];
        }
        if (query.includes("AND payload_json->>'status'='rejected'")) {
          return input.rejectedReceiptRef
            ? [{ event_id: input.rejectedReceiptRef, payload_json: { repair_token_limit: 0, attempt_id: input.attempt?.id } }]
            : [];
        }
        if (query.includes("subtype'='repair_generation'")) return [];
        if (query.includes("e.intent_json->>'repair_receipt_ref'=") && query.includes("AS reservation_bound_tokens")) {
          return effects
            .filter(e => e.effect_kind === "gateway_model_request" && e.repair_receipt_ref === input.rejectedReceiptRef)
            .map(e => ({
              status: e.status,
              settlement_status: e.ledger_settlement_status ?? null,
              total_tokens: e.ledger_settlement_status === "settled" ? 10 : null,
              accounting_pending: false,
              reservation_bound_tokens: null,
            }));
        }
        if (query.includes("AND e.job_id<>?") && query.includes("repair_receipt_ref")) {
          const hasForeign = effects.some(e =>
            e.job_id !== jobId
            && e.effect_kind === "gateway_model_request"
            && e.repair_receipt_ref === input.rejectedReceiptRef
            && e.status === "effect_pending"
            && (e.ledger_settlement_status ?? null) === null);
          return hasForeign ? [{ "?column?": 1 }] : [];
        }
        if (query.includes("AS revision")) {
          return [{ count: input.rejectedReceiptRef ? 1 : 0, revision: input.rejectedReceiptRef ? 0 : null }];
        }
        if (query.includes("FROM events")) return [];
        if (query.includes("COALESCE(e.status='unknown'")) return { kind: "awaiting_usage" };
        if (query.includes("e.effect_kind IN ('agent_run','agent_resume','gateway_model_request')")) {
          lastAttemptPredArgs = parameters;
          return { kind: "active_inflight", activeRunningAttempt: Boolean(parameters[0]), attemptId: parameters[1] ?? null };
        }
        if (query.includes("SELECT COUNT(*)::int AS count FROM job_attempt_effects")) {
          const resolvedParams = await Promise.all(parameters);
          const pred = resolvedParams.find(p => p && typeof p === "object" && (p as { kind?: string }).kind === "active_inflight") as
            | { activeRunningAttempt: boolean; attemptId: string | null }
            | undefined;
          assert.ok(pred, "effects query must use activeInflightPendingEffectForAttemptSql");
          const count = effects.filter(e => {
            if (e.job_id !== jobId) return false;
            if (e.status === "unknown") return true;
            if (e.status === "effect_pending") {
              const exempt = pred.activeRunningAttempt && isActiveInflightPendingEffect({
                effectStatus: e.status,
                effectKind: e.effect_kind,
                effectAttemptId: e.attempt_id,
                jobStatus: input.jobStatus,
                attemptId: pred.attemptId,
                attemptStatus: input.attempt?.status,
                attemptCancelRequested: input.attempt?.cancel_requested,
              });
              return !exempt;
            }
            return false;
          }).length;
          return [{ count }];
        }
        throw new Error(`unexpected query: ${query}`);
      }, { begin: async (callback: (tx: unknown) => Promise<unknown>) => callback(db) }) as unknown as typeof sql;
      const state = await readCompletionExecutionState(db, jobId);
      return { state, lastAttemptPredArgs };
    } finally {
      unregisterRuntimeHandler(jobId);
    }
  };

  const currentAttemptId = randomUUID();
  const priorAttemptId = randomUUID();
  const receiptRef = randomUUID();

  // 1. 正常在途 gateway_model_request（活动未取消运行态 Attempt）不误报 effects_require_reconciliation
  const activeInflight = await runScenario({
    jobStatus: "running",
    attempt: { id: currentAttemptId, status: "active", cancel_requested: false },
    effects: [{ job_id: "", attempt_id: currentAttemptId, effect_kind: "gateway_model_request", status: "effect_pending" }],
  });
  assert.deepEqual(activeInflight.lastAttemptPredArgs, [true, currentAttemptId]);
  assert.equal(activeInflight.state?.blocker, null);
  assert.deepEqual(activeInflight.state?.allowed_actions, ["correct_proposal"]);

  // 2. 修复窗口内同 Attempt 在途 gateway_model_request（usage_status=pending）同样不误报 effects_require_reconciliation
  const activeRepairInflight = await runScenario({
    jobStatus: "running",
    attempt: { id: currentAttemptId, status: "active", cancel_requested: false },
    rejectedReceiptRef: receiptRef,
    effects: [{
      job_id: "", attempt_id: currentAttemptId, effect_kind: "gateway_model_request",
      status: "effect_pending", repair_receipt_ref: receiptRef,
    }],
  });
  assert.equal(activeRepairInflight.state?.blocker, null);
  assert.deepEqual(activeRepairInflight.state?.allowed_actions, ["correct_proposal"]);

  // 3. 反例：已取消 Attempt 的 pending gateway_model_request 必须阻塞
  const cancelled = await runScenario({
    jobStatus: "running",
    attempt: { id: currentAttemptId, status: "active", cancel_requested: true },
    effects: [{ job_id: "", attempt_id: currentAttemptId, effect_kind: "gateway_model_request", status: "effect_pending" }],
  });
  assert.deepEqual(cancelled.lastAttemptPredArgs, [false, currentAttemptId]);
  assert.equal(cancelled.state?.blocker, "effects_require_reconciliation");
  assert.deepEqual(cancelled.state?.allowed_actions, ["reconcile_effects"]);

  // 4. 反例：已换代（历史 Attempt）的 pending gateway_model_request 必须阻塞
  const superseded = await runScenario({
    jobStatus: "running",
    attempt: { id: currentAttemptId, status: "active", cancel_requested: false },
    effects: [{ job_id: "", attempt_id: priorAttemptId, effect_kind: "gateway_model_request", status: "effect_pending" }],
  });
  assert.equal(superseded.state?.blocker, "effects_require_reconciliation");
  assert.deepEqual(superseded.state?.allowed_actions, ["reconcile_effects"]);

  // 5. 反例：非活动最新 Attempt 或终态 Job 的 pending gateway_model_request 必须阻塞
  for (const bad of [
    { jobStatus: "running", attempt: { id: currentAttemptId, status: "interrupted", cancel_requested: false } },
    { jobStatus: "failed", attempt: { id: currentAttemptId, status: "active", cancel_requested: false } },
    { jobStatus: "cancelled", attempt: { id: currentAttemptId, status: "active", cancel_requested: false } },
  ]) {
    const res = await runScenario({
      ...bad,
      effects: [{ job_id: "", attempt_id: currentAttemptId, effect_kind: "gateway_model_request", status: "effect_pending" }],
    });
    assert.equal(res.state?.blocker, "effects_require_reconciliation");
    assert.deepEqual(res.state?.allowed_actions, ["reconcile_effects"]);
  }

  // 6. 反例：provision / shared_asset_deliver / unknown 绝不豁免
  for (const effect of [
    { job_id: "", attempt_id: currentAttemptId, effect_kind: "provision", status: "effect_pending" as const },
    { job_id: "", attempt_id: currentAttemptId, effect_kind: "shared_asset_deliver", status: "effect_pending" as const },
    { job_id: "", attempt_id: currentAttemptId, effect_kind: "gateway_model_request", status: "unknown" as const },
  ]) {
    const res = await runScenario({
      jobStatus: "running",
      attempt: { id: currentAttemptId, status: "active", cancel_requested: false },
      effects: [effect],
    });
    assert.equal(res.state?.blocker, "effects_require_reconciliation", `${effect.effect_kind}:${effect.status} must block`);
    assert.deepEqual(res.state?.allowed_actions, ["reconcile_effects"]);
  }

  // 7. 反例：连续预算链上祖先 Job 遗留 pending 修正请求，即使当前 Job 无阻塞效果仍须报 effects_require_reconciliation
  const rootJobId = randomUUID();
  const childJobId = randomUUID();
  const foreignRepair = await runScenario({
    jobStatus: "running",
    attempt: { id: currentAttemptId, status: "active", cancel_requested: false },
    rejectedReceiptRef: receiptRef,
    memberJobIds: [rootJobId, childJobId],
    effects: [{
      job_id: rootJobId, attempt_id: priorAttemptId, effect_kind: "gateway_model_request",
      status: "effect_pending", repair_receipt_ref: receiptRef,
    }],
  });
  assert.equal(foreignRepair.state?.blocker, "effects_require_reconciliation");
  assert.deepEqual(foreignRepair.state?.allowed_actions, ["reconcile_effects"]);
});

test("#1753 evaluateCompletionCommitGate classifies all pass/defer branches and fails closed on missing fields", () => {
  const attemptId = randomUUID();
  const okRow: CompletionCommitGateRow = {
    id: attemptId,
    attempt_active: true,
    job_running: true,
    leased: true,
    within_time: true,
    has_blocking_effect: false,
  };
  assert.deepEqual(evaluateCompletionCommitGate(okRow), { allowed: true, attemptId });
  assert.deepEqual(evaluateCompletionCommitGate(undefined), { allowed: false, reason: "attempt_not_found" });
  assert.deepEqual(evaluateCompletionCommitGate(null), { allowed: false, reason: "attempt_not_found" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, id: "" }), { allowed: false, reason: "attempt_not_found" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, attempt_active: false }), { allowed: false, reason: "attempt_inactive" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, job_running: false }), { allowed: false, reason: "job_not_running" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, leased: null }), { allowed: false, reason: "lease_expired" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, within_time: false }), { allowed: false, reason: "deadline_expired" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, has_blocking_effect: true }), { allowed: false, reason: "blocking_effect" });
  assert.deepEqual(evaluateCompletionCommitGate({ ...okRow, has_blocking_effect: null }), { allowed: false, reason: "blocking_effect" });
});

test("#1753 invokeDurableCompletion runs commit for concurrent active-attempt gateway_model_request and logs observable deferral diagnostics on real blockers", async (t) => {
  const snapshot = { name: "audit", platform_tools: ["mark_job_done"] };
  const snapshotSha256 = completionInputDigest(snapshot);
  const payload = { summary: "Post-acceptance commit gate verification." };

  const runCommitCase = async (options: {
    gateRow: CompletionCommitGateRow;
    throwOnCommit?: boolean;
  }) => {
    const jobId = randomUUID();
    const projectId = randomUUID();
    const attemptId = String(options.gateRow.id);
    const key = randomUUID();
    const receiptRef = completionReceiptId(jobId, key);
    const persistedReceipt = {
      v: 1,
      operation: "mark_job_done",
      idempotency_key: key,
      input_digest: completionInputDigest(payload),
      proposal_revision: 0,
      attempt_id: attemptId,
      snapshot_digest: snapshotSha256,
      status: "persisted_deferred",
      result: {
        statusCode: 200,
        body: {
          accepted: true,
          operation: "mark_job_done",
          receipt_ref: receiptRef,
          receipt_status: "persisted_deferred",
          proposal_revision: 0,
        },
      },
      repair_token_limit: null,
    };
    let commitCalls = 0;
    let sawUnifiedCommitPredicate = false;
    registerRuntimeHandler(jobId, async context => {
      if (context.completionPhase === "commit") {
        commitCalls++;
        if (options.throwOnCommit) throw new Error("synthetic commit delivery failure");
        return {};
      }
      assert.fail(`unexpected phase ${String(context.completionPhase)}`);
    }, ["mark_job_done"]);
    const warnings: Array<unknown[]> = [];
    const warnMock = t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
    try {
      const db = Object.assign(async (strings: TemplateStringsArray, ...parameters: unknown[]) => {
        const query = strings.join("?").replace(/\s+/g, " ");
        if (query.includes("COALESCE(budget_owner_job_id,id) AS root")) return [{ root: jobId }];
        if (query.includes("SELECT id FROM jobs WHERE id=? FOR UPDATE")) return [{ id: jobId }];
        if (query.includes("SELECT id FROM jobs WHERE id=ANY")) return [{ id: jobId }];
        if (query.includes("SELECT id,project_id,canvas_id,status,agent_snapshot_json")) {
          return [{
            id: jobId, project_id: projectId, canvas_id: null, status: "running",
            agent_snapshot_json: snapshot, started_at: new Date(), timeout_sec: 3600,
            execution_deadline_at: null, leased: true, within_time: true,
          }];
        }
        if (query.includes("SELECT payload_json FROM events WHERE job_id=?")) {
          return [{ payload_json: persistedReceipt }];
        }
        if (query.includes("COALESCE(e.status='unknown'")) return { kind: "awaiting_usage" };
        if (query.includes("j.status='running' AND a.status='active' AND NOT a.cancel_requested")
          && query.includes("e.effect_kind IN ('agent_run','agent_resume','gateway_model_request')")) {
          sawUnifiedCommitPredicate = true;
          return { kind: "active_inflight_joined" };
        }
        if (query.includes("AS has_blocking_effect")) {
          assert.equal(parameters.at(-2), attemptId);
          assert.equal(parameters.at(-1), jobId);
          return [options.gateRow];
        }
        throw new Error(`unexpected query: ${query}`);
      }, { begin: async (callback: (tx: unknown) => Promise<unknown>) => callback(db) }) as unknown as typeof sql;

      const res = await invokeDurableCompletion({
        principal: {
          tokenId: randomUUID(),
          tokenPrefix: "deepsonarcap_test",
          jobId,
          jobType: "audit",
          projectId,
          canvasId: null,
          roleName: "audit",
          roleConfigId: null,
          roleConfigVersion: null,
          snapshotSha256,
          operationIds: ["mark_job_done"],
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        key,
        revision: 0,
        payload,
      }, db);
      return { res, commitCalls, sawUnifiedCommitPredicate, warnings, receiptRef, expectedBody: persistedReceipt.result.body };
    } finally {
      warnMock.mock.restore();
      unregisterRuntimeHandler(jobId);
    }
  };

  // 1. 活动 Attempt 在途 gateway_model_request 经统一谓词放行 commit，无告警
  const allowed = await runCommitCase({
    gateRow: { id: randomUUID(), attempt_active: true, job_running: true, leased: true, within_time: true, has_blocking_effect: false },
  });
  assert.equal(allowed.sawUnifiedCommitPredicate, true, "commit gate must reuse activeInflightPendingEffectForJoinedAttemptSql");
  assert.equal(allowed.res.statusCode, 200);
  assert.deepEqual(allowed.res.body, allowed.expectedBody);
  assert.equal(allowed.commitCalls, 1);
  assert.equal(allowed.warnings.length, 0);

  // 2. 真实阻塞效果（provision / shared_asset_deliver / unknown / 历史 Attempt）禁止 commit 且留下可观察脱敏告警
  const blocked = await runCommitCase({
    gateRow: { id: randomUUID(), attempt_active: true, job_running: true, leased: true, within_time: true, has_blocking_effect: true },
  });
  assert.equal(blocked.res.statusCode, 200);
  assert.deepEqual(blocked.res.body, blocked.expectedBody, "persisted receipt response stays immutable");
  assert.equal(blocked.commitCalls, 0);
  assert.equal(blocked.warnings.length, 1);
  assert.equal((blocked.warnings[0]?.[1] as Record<string, unknown>)?.reason, "blocking_effect");
  assert.equal((blocked.warnings[0]?.[1] as Record<string, unknown>)?.receipt_ref, blocked.receiptRef);
  assert.equal(JSON.stringify(blocked.warnings).includes(payload.summary), false, "warning must not echo free business text");

  // 3. 已取消 Attempt 禁止 commit 且记录 attempt_inactive
  const inactive = await runCommitCase({
    gateRow: { id: randomUUID(), attempt_active: false, job_running: true, leased: true, within_time: true, has_blocking_effect: false },
  });
  assert.equal(inactive.commitCalls, 0);
  assert.equal((inactive.warnings[0]?.[1] as Record<string, unknown>)?.reason, "attempt_inactive");

  // 4. 运行时 handler 投递失败时保留回执并记录 handler_delivery_failed
  const deliveryFailed = await runCommitCase({
    gateRow: { id: randomUUID(), attempt_active: true, job_running: true, leased: true, within_time: true, has_blocking_effect: false },
    throwOnCommit: true,
  });
  assert.equal(deliveryFailed.res.statusCode, 200);
  assert.deepEqual(deliveryFailed.res.body, deliveryFailed.expectedBody);
  assert.equal(deliveryFailed.commitCalls, 1);
  assert.equal((deliveryFailed.warnings[0]?.[1] as Record<string, unknown>)?.reason, "handler_delivery_failed");
});

test("#1774 全部 44 个 Agent 控制面 operation 与发现/错误接口都返回非空下一步 note，且不越权、不与 repair.next_action 冲突", () => {
  const registeredIds = [...PLATFORM_OPERATION_IDS].sort();
  const notedIds = Object.keys(AGENT_OPERATION_NEXT_ACTION_NOTES).sort();
  assert.deepEqual(notedIds, registeredIds, "每个已注册的 Agent 控制面 operation 都必须定义下一步 note");

  const capabilities = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    jobType: "verify_finding",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: null,
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["emit_progress", "mark_job_done"],
  });
  assert.match(capabilities.note, /input_schema/);
  assert.match(capabilities.note, /verdict/);
  assert.match(buildCapabilitiesNote([]), /未开放/);

  const openApi = buildPlatformOpenApiDocument({
    jobId: "00000000-0000-4000-8000-000000000001",
    operationIds: ["emit_fact", "mark_job_done"],
  });
  assert.equal(openApi["x-deepsonar-note"], buildOpenApiNote(["emit_fact", "mark_job_done"]));
  assert.match(String((openApi.info as Record<string, unknown>).description), /Idempotency-Key/);

  const doneContractNote = buildOperationContractNote(
    { operationId: "mark_job_done" },
    { executionState: { allowed_actions: ["correct_proposal"], next_proposal_revision: 2 } },
  );
  assert.match(doneContractNote, /correct_proposal/);
  assert.match(doneContractNote, /X-DeepSonar-Proposal-Revision: 2/);

  for (const opId of registeredIds) {
    const withAll = buildAgentOperationNote({
      operationId: opId,
      statusCode: 200,
      body: { accepted: true, operation: opId, usage_ref: "11111111-1111-4111-8111-111111111111" },
      allowedOperationIds: registeredIds,
    });
    assert.equal(typeof withAll, "string");
    assert.ok(withAll.trim().length > 0, `${opId} 必须返回非空 note`);

    const withSelfOnly = buildAgentOperationNote({
      operationId: opId,
      statusCode: 200,
      body: { accepted: true, operation: opId, usage_ref: "11111111-1111-4111-8111-111111111111" },
      allowedOperationIds: [opId],
    });
    assert.ok(withSelfOnly.trim().length > 0, `${opId} 仅授权自身时也必须返回非空 note`);
  }

  // 权限收窄不诱导未授权操作
  const readNoFeedback = buildAgentOperationNote({
    operationId: "read_project_knowledge",
    statusCode: 200,
    body: { accepted: true, usage_ref: "11111111-1111-4111-8111-111111111111" },
    allowedOperationIds: ["read_project_knowledge"],
  });
  assert.match(readNoFeedback, /无需提交 record_knowledge_feedback/);

  const listAssetsNoRequest = buildAgentOperationNote({
    operationId: "list_shared_assets",
    statusCode: 200,
    body: { accepted: true, can_request_assets: false },
    allowedOperationIds: ["list_shared_assets"],
  });
  assert.match(listAssetsNoRequest, /未授权按需补取/);

  // 状态感知分支：graph_query、request_shared_asset、emit_finding、mark_job_done
  assert.match(
    buildAgentOperationNote({ operationId: "graph_query", statusCode: 200, body: { resync_required: true }, allowedOperationIds: ["graph_query"] }),
    /overview/,
  );
  assert.match(
    buildAgentOperationNote({ operationId: "graph_query", statusCode: 200, body: { has_more: true }, allowedOperationIds: ["graph_query"] }),
    /next_cursor/,
  );
  assert.match(
    buildAgentOperationNote({ operationId: "request_shared_asset", statusCode: 200, body: { status: "unknown" }, allowedOperationIds: ["request_shared_asset"] }),
    /严禁换新 Idempotency-Key 自动重放/,
  );
  assert.match(
    buildAgentOperationNote({ operationId: "emit_finding", statusCode: 200, body: { duplicate_candidates: [{ id: "dup" }] }, allowedOperationIds: ["emit_finding", "mark_job_done"] }),
    /duplicate_candidates/,
  );
  assert.match(
    buildAgentOperationNote({ operationId: "mark_job_done", statusCode: 200, body: { receipt_status: "persisted_deferred" }, allowedOperationIds: ["mark_job_done"] }),
    /不等于 Job 已成功/,
  );
  const publishReusableNote = buildAgentOperationNote({
    operationId: "publish_shared_asset",
    statusCode: 200,
    body: { accepted: true, lifecycle: "project_reusable" },
    allowedOperationIds: ["publish_shared_asset", "mark_job_done"],
  });
  assert.match(publishReusableNote, /lifecycle=project_reusable/);
  assert.doesNotMatch(publishReusableNote, /canvas_artifact/);
  assert.match(
    buildAgentOperationNote({
      operationId: "publish_shared_asset",
      statusCode: 200,
      body: { accepted: true, lifecycle: "canvas_artifact" },
      allowedOperationIds: ["publish_shared_asset", "mark_job_done"],
    }),
    /lifecycle=canvas_artifact/,
  );
  const publishDefaultNote = buildAgentOperationNote({
    operationId: "publish_shared_asset",
    statusCode: 200,
    body: { accepted: true },
    allowedOperationIds: ["publish_shared_asset", "mark_job_done"],
  });
  assert.match(publishDefaultNote, /scope=project/);
  assert.match(publishDefaultNote, /finding/);

  // 4xx/5xx 含 repair.next_action 时直接复用，确保单一真相
  const repairText = "先读取当前状态并修正 summary 后用新 Idempotency-Key 重提。";
  assert.equal(
    buildAgentOperationNote({
      operationId: "mark_job_done",
      statusCode: 422,
      body: { accepted: false, error_code: "invalid_done", repair: { next_action: repairText } },
      allowedOperationIds: ["mark_job_done"],
    }),
    repairText,
  );
  assert.match(buildControlErrorNote("CAPABILITY_TOKEN_REQUIRED", 401), /DEEPSONAR_CONTROL_TOKEN_FILE/);
  assert.match(buildControlErrorNote("OPERATION_NOT_ALLOWED", 403), /capabilities_list/);

  // attachAgentResponseNote 不覆盖既有非空 note，且不原地修改原对象
  const original = { accepted: true };
  const attached = attachAgentResponseNote(original, "继续任务");
  assert.equal("note" in original, false);
  assert.equal((attached as Record<string, unknown>).note, "继续任务");
  assert.equal(attachAgentResponseNote({ accepted: true, note: "已有说明" }, "不应覆盖").note, "已有说明");
});

test("A-T1: capabilities projection supports compact index view while preserving full default contract", () => {
  assert.equal(parseCapabilitiesView(undefined), "full");
  assert.equal(parseCapabilitiesView({}), "full");
  assert.equal(parseCapabilitiesView({ view: "full" }), "full");
  assert.equal(parseCapabilitiesView({ view: "compact" }), "compact");
  assert.equal(parseCapabilitiesView({ compact: "true" }), "compact");
  assert.equal(parseCapabilitiesView({ compact: "1" }), "compact");
  assert.equal(parseCapabilitiesView({ compact: "false" }), "full");
  assert.equal(parseCapabilitiesView({ view: "invalid" }), null);
  assert.equal(parseCapabilitiesView({ compact: "maybe" }), null);

  const opIds = ["graph_query", "emit_fact", "emit_finding", "submit_hub_decision", "mark_job_done"];
  const full = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    jobType: "hub_reason",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: opIds,
  });
  const compact = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    jobType: "hub_reason",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: opIds,
    view: "compact",
  });

  assert.equal(full.view, "full");
  assert.equal(compact.view, "compact");
  assert.equal(
    compact.operation_url_template,
    "/control/v1/jobs/00000000-0000-4000-8000-000000000001/operations/{operation_id}",
  );
  assert.deepEqual(compact.operation_ids, full.operation_ids);
  assert.equal(compact.operations.length, full.operations.length);
  for (const op of compact.operations) {
    assert.equal("input_schema" in op, false, "compact view must omit inline input_schema");
    assert.equal("description" in op, false, "compact view must omit long description");
    assert.equal("input_schema_url" in op, false, "compact view must omit per-item input_schema_url");
    assert.equal("invoke_url" in op, false, "compact view must omit per-item invoke_url");
    assert.ok(Array.isArray(op.required_fields));
  }
  const doneCompact = compact.operations.find((op) => op.operation_id === "mark_job_done");
  assert.ok(doneCompact?.required_fields.includes("summary"));

  // full 视图保持完整字段不变
  assert.ok(full.operations[0]?.input_schema_url.includes(`/operations/${full.operations[0].operation_id}`));
  assert.ok(full.operations[0]?.invoke_url.includes(`/operations/${full.operations[0].operation_id}`));

  // verify 角色的 compact 视图同样反映 verdict 必填字段
  const verifyCompact = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000009",
    jobType: "verify_finding",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["mark_job_done"],
    view: "compact",
  });
  assert.ok(verifyCompact.operations[0]?.required_fields.includes("verdict"));

  // 体积显著下降（精简索引应至少压缩 60%）
  const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
  const compactBytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
  assert.ok(
    compactBytes < fullBytes * 0.4,
    `compact capabilities (${compactBytes}B) should be <40% of full (${fullBytes}B)`,
  );
  assert.match(compact.note, /operation_url_template/);
  assert.doesNotMatch(compact.note, /input_schema_url|invoke_url/);

  // 典型 audit 全量操作集回归：compact 体积远小于 full 且远低于 18,936 字符基线
  const auditOpIds = [
    "search_project_knowledge",
    "read_project_knowledge",
    "record_knowledge_feedback",
    "submit_task_knowledge_suggestion",
    "suggest_project_skills",
    "record_skill_choice",
    "list_available_skills",
    "search_skills",
    "pull_skill",
    "list_capabilities",
    "search_capabilities",
    "describe_capability",
    "list_shared_assets",
    "request_shared_asset",
    "publish_shared_asset",
    "list_workspace_snapshots",
    "publish_workspace_snapshot",
    "graph_query",
    "list_coverage_frontier",
    "upsert_coverage_items",
    "emit_progress",
    "emit_fact",
    "emit_finding",
    "request_human",
    "ack_human_message",
    "mark_job_done",
  ];
  const auditFull = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    jobType: "audit",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: auditOpIds,
  });
  const auditCompact = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    jobType: "audit",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: auditOpIds,
    view: "compact",
  });
  const auditFullChars = JSON.stringify(auditFull).length;
  const auditCompactChars = JSON.stringify(auditCompact).length;
  assert.ok(
    auditCompactChars < 10_000,
    `audit compact capabilities (${auditCompactChars} chars) should stay well below 18,936 baseline`,
  );
  assert.ok(
    auditCompactChars < auditFullChars * 0.25,
    `audit compact capabilities (${auditCompactChars} chars) should be <25% of full (${auditFullChars} chars)`,
  );
});

test("A-T2: list_workspace_snapshots is registered as a read-only strict Job control operation", () => {
  const document = buildPlatformOpenApiDocument({
    jobId: "00000000-0000-4000-8000-000000000001",
    operationIds: ["list_workspace_snapshots"],
  });
  const paths = document.paths as Record<string, Record<string, any>>;
  const operation = paths["/control/v1/jobs/{jobId}/operations/list_workspace_snapshots"]?.post;
  assert.ok(operation, "list_workspace_snapshots must be projectable into OpenAPI");
  assert.equal(operation.operationId, "list_workspace_snapshots");
  const schema = ControlToolInputSchemasJson.list_workspace_snapshots as Record<string, unknown>;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  const projection = buildCapabilitiesProjection({
    jobId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    canvasId: "00000000-0000-4000-8000-000000000003",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    operationIds: ["list_workspace_snapshots"],
  });
  assert.equal(projection.operations[0]?.read_only, true);
  assert.equal(projection.operations[0]?.event_type, null);
});

test("#1790 buildKnowledgeSearchNote 字段指引与 ReadProjectKnowledgePayload 严格契约完全对齐", () => {
  const schemaFields = Object.keys(ReadProjectKnowledgePayload.shape).sort();
  assert.deepEqual(schemaFields, ["expected_hash", "item_ref", "version"]);

  for (const op of ["read_project_knowledge", "read_project_memory"] as const) {
    const note = buildKnowledgeSearchNote(["search_project_knowledge", op]);
    assert.match(note, new RegExp(op));
    for (const field of schemaFields) {
      assert.ok(note.includes(field), `${op} note 必须包含 ReadProjectKnowledgePayload 字段 ${field}`);
    }
    assert.match(note, /item_id→item_ref/);
    assert.match(note, /hash→expected_hash/);
    assert.match(note, /省略 query 分页浏览/);
    assert.doesNotMatch(note, /\bversion_id\b|\bcontent_hash\b/, `${op} note 严禁再出现触发 422 的旧错配字段`);
  }

  // 按指引映射后的载荷必须通过 strict schema；旧错配字段必须被拒绝
  const item = {
    item_id: "11111111-1111-4111-8111-111111111111",
    version_id: "22222222-2222-4222-8222-222222222222",
    version: 2,
    hash: "a".repeat(64),
  };
  assert.equal(
    ReadProjectKnowledgePayload.safeParse({
      item_ref: item.item_id,
      version: item.version,
      expected_hash: item.hash,
    }).success,
    true,
  );
  assert.equal(
    ReadProjectKnowledgePayload.safeParse({
      version_id: item.version_id,
      content_hash: item.hash,
    }).success,
    false,
  );

  // #2015 单轨分类与软排序下，list_shared_assets note 明确按任务上下文与复用热度软排序并指导按需补取
  const listWithRequest = buildAgentOperationNote({
    operationId: "list_shared_assets",
    statusCode: 200,
    body: { accepted: true, can_request_assets: true, total: 0 },
    allowedOperationIds: ["list_shared_assets", "request_shared_asset"],
  });
  assert.match(listWithRequest, /任务上下文与复用热度软排序/);
  assert.match(listWithRequest, /request_shared_asset/);
  assert.doesNotMatch(listWithRequest, /未分类历史资产/);

  const listReadOnly = buildAgentOperationNote({
    operationId: "list_shared_assets",
    statusCode: 200,
    body: { accepted: true, can_request_assets: false, total: 0 },
    allowedOperationIds: ["list_shared_assets"],
  });
  assert.match(listReadOnly, /任务上下文与复用热度软排序/);
  assert.match(listReadOnly, /未授权按需补取/);
});

test("#1938 logPlatformHandlerFailure 脱敏记录根因、栈帧与连续失败告警，且 invokeRuntimeHandler 保留 cause", async () => {
  const {
    extractSanitizedStackFrames,
    logPlatformHandlerFailure,
    resetConsecutiveHandlerFailure,
  } = await import("./handler-failure-log.js");
  const jobId = `job-1938-${randomUUID()}`;
  const attemptId = randomUUID();
  registerRuntimeHandler(jobId, async () => {
    const boom = new TypeError("boom with sk-live-secret-1234567890 and Bearer abcdefghijklmnop");
    Object.assign(boom, { code: "ERR_BAD_STATE" });
    throw boom;
  }, ["submit_hub_decision"]);

  let wrappedError: unknown = null;
  try {
    await invokeRuntimeHandler({
      jobId,
      projectId: "proj-1938",
      canvasId: "canvas-1938",
      operationId: "submit_hub_decision",
      input: {},
      eventId: randomUUID(),
      tokenId: randomUUID(),
      idempotencyKey: randomUUID(),
    });
  } catch (err) {
    wrappedError = err;
  }
  assert.ok(wrappedError instanceof PlatformRuntimeHandlerError);
  assert.equal(wrappedError.code, "HANDLER_FAILED");
  assert.ok(wrappedError.cause instanceof TypeError);
  assert.ok(extractSanitizedStackFrames(wrappedError).length >= 1);
  assert.equal(
    extractSanitizedStackFrames(wrappedError).some((line) => line.includes("sk-live-secret-1234567890")),
    false,
  );

  const logs: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((item) => String(item)).join(" "));
  };
  try {
    const first = logPlatformHandlerFailure({
      jobId,
      attemptId,
      operation: "submit_hub_decision",
      eventId: randomUUID(),
      idempotencyKey: randomUUID(),
      error: wrappedError,
    });
    const second = logPlatformHandlerFailure({
      jobId,
      attemptId,
      operation: "submit_hub_decision",
      eventId: randomUUID(),
      idempotencyKey: randomUUID(),
      error: wrappedError,
    });
    assert.equal(first.error_name, "TypeError");
    assert.equal(first.cause_code, "ERR_BAD_STATE");
    assert.equal(first.consecutive_count, 1);
    assert.equal(second.consecutive_count, 2);
  } finally {
    console.error = origError;
  }
  assert.equal(logs.length, 2);
  assert.match(logs[0]!, /^\[platform-api\] HANDLER_FAILED /);
  const firstJson = JSON.parse(logs[0]!.replace(/^\[platform-api\] HANDLER_FAILED /, ""));
  const secondJson = JSON.parse(logs[1]!.replace(/^\[platform-api\] HANDLER_FAILED /, ""));
  assert.equal(firstJson.job_id, jobId);
  assert.equal(firstJson.attempt_id, attemptId);
  assert.equal(firstJson.operation, "submit_hub_decision");
  assert.equal(firstJson.error_name, "TypeError");
  assert.equal(firstJson.error_code, "ERR_BAD_STATE");
  assert.equal(firstJson.alert, undefined);
  assert.equal(secondJson.consecutive_count, 2);
  assert.equal(secondJson.alert, "repeated_handler_failed");
  assert.equal(logs.join("\n").includes("sk-live-secret-1234567890"), false);
  assert.equal(logs.join("\n").includes("abcdefghijklmnop"), false);

  // unregisterRuntimeHandler 清理连续失败计数
  assert.equal(unregisterRuntimeHandler(jobId), true);
  resetConsecutiveHandlerFailure(jobId);
});

test("#1938 invokeDurablePlanDecision 在 prepare 失败时仅当 abort 确认成功才返回 retryable HANDLER_UNAVAILABLE，否则 fail-closed 为 PLAN_RECEIPT_UNCERTAIN", async () => {
  const { invokeDurablePlanDecision } = await import("./plan-receipt.js");
  const { resetConsecutiveHandlerFailure } = await import("./handler-failure-log.js");
  const runScenario = async (abortShouldFail: boolean) => {
    const jobId = `job-1938-plan-${randomUUID()}`;
    const projectId = `proj-1938-${randomUUID()}`;
    const canvasId = `canvas-1938-${randomUUID()}`;
    const attemptId = `attempt-1938-${randomUUID()}`;
    const tokenId = `token-1938-${randomUUID()}`;
    const key = `idem-1938-${randomUUID()}`;
    const payload = { complete: { from: [], description: "All scoped checks completed." } };
    const jobRow = {
      id: jobId,
      project_id: projectId,
      canvas_id: canvasId,
      agent_snapshot_json: { name: "hub_reason", role_kind: "hub" },
    };
    const snapshotSha256 = completionInputDigest(jobRow.agent_snapshot_json);

    const mockQuery = async (strings: TemplateStringsArray) => {
      const q = strings.join("?").replace(/\s+/g, " ");
      if (q.includes("FROM events") && q.includes("control_receipt") && q.includes("idempotency_key")) return [];
      if (q.includes("FROM job_attempts") && q.includes("status='active'") && q.includes("FOR UPDATE")) return [{ id: attemptId }];
      if (q.includes("FROM job_attempts") && q.includes("status='active'")) return [{ id: attemptId }];
      if (q.includes("SELECT id FROM canvases")) return [{ id: canvasId }];
      if (q.includes("SELECT * FROM jobs WHERE id=")) return [jobRow];
      if (q.includes("SELECT id FROM jobs WHERE id=")) return [{ id: jobId }];
      if (q.includes("FROM project_knowledge_receipts")) return [];
      if (q.includes("FROM event_dedup")) return [];
      if (q.includes("FROM events") && q.includes("persisted_deferred")) return [];
      if (q.includes("SELECT a.id FROM job_attempts a JOIN jobs j")) return [{ id: attemptId }];
      return [];
    };
    const mockDb = Object.assign(mockQuery, {
      begin: async (fn: (tx: typeof mockQuery) => Promise<unknown>) => fn(mockQuery),
      json: (value: unknown) => value,
    }) as unknown as typeof sql;

    const phases: string[] = [];
    registerRuntimeHandler(jobId, async (context) => {
      if (context.planPhase) phases.push(context.planPhase);
      if (context.planPhase === "validate") return {};
      if (context.planPhase === "prepare") {
        throw new Error("prepare boom with secret-token-abcdef1234567890");
      }
      if (context.planPhase === "abort" && abortShouldFail) {
        throw new Error("abort failed with secret-token-abcdef1234567890");
      }
      return {};
    }, ["submit_hub_decision"]);

    const handlerLogs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      if (args[0] === "[platform-api] HANDLER_FAILED" && typeof args[1] === "string") {
        handlerLogs.push(args[1]);
      }
    };
    try {
      const result = await invokeDurablePlanDecision({
        principal: {
          tokenId,
          tokenPrefix: "deepsonarcap_1938test",
          jobId,
          jobType: "hub_reason",
          projectId,
          canvasId,
          roleName: "hub_reason",
          roleConfigId: null,
          roleConfigVersion: null,
          snapshotSha256,
          operationIds: ["submit_hub_decision"],
          issuedAt: "2026-12-28T00:00:00.000Z",
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
        operation: "submit_hub_decision",
        key,
        payload,
      }, mockDb);
      return { result, phases, handlerLogs };
    } finally {
      console.error = origError;
      unregisterRuntimeHandler(jobId);
      resetConsecutiveHandlerFailure(jobId);
    }
  };

  const aborted = await runScenario(false);
  assert.deepEqual(aborted.phases, ["validate", "prepare", "abort"]);
  assert.equal(aborted.result.statusCode, 503);
  assert.equal(aborted.result.body.error_code, "HANDLER_UNAVAILABLE");
  assert.equal(aborted.result.body.retryable, true);
  assert.equal((aborted.result.body.repair as { category?: string })?.category, "transient_retryable");
  assert.equal(JSON.stringify(aborted.result.body).includes("secret-token-abcdef1234567890"), false);
  assert.ok(aborted.handlerLogs.some((line) => JSON.parse(line).phase === "plan_prepare_aborted"));

  const abortFailed = await runScenario(true);
  assert.deepEqual(abortFailed.phases, ["validate", "prepare", "abort"]);
  assert.equal(abortFailed.result.statusCode, 503);
  assert.equal(abortFailed.result.body.error_code, "PLAN_RECEIPT_UNCERTAIN");
  assert.equal(abortFailed.result.body.retryable, false);
  assert.equal(JSON.stringify(abortFailed.result.body).includes("secret-token-abcdef1234567890"), false);
  assert.ok(abortFailed.handlerLogs.some((line) => JSON.parse(line).phase === "plan_prepare_abort_unconfirmed"));
});

test("#1938 registry.ts remains free of eager config/db/metrics imports", () => {
  const schedulerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      [
        "process.env.BLOB_DIR = '/sentinel-before';",
        "await import('./src/domains/platform-api/registry.ts');",
        "process.env.BLOB_DIR = '/sentinel-after';",
        "const { config } = await import('./src/config.ts');",
        "const { resolve } = await import('node:path');",
        "if (config.storage.blobDir !== resolve('/sentinel-after')) {",
        "  throw new Error('config.storage.blobDir locked early: ' + config.storage.blobDir);",
        "}",
      ].join("\n"),
    ],
    {
      cwd: schedulerRoot,
      env: { ...process.env, BLOB_DIR: "/sentinel-before" },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("#1946 Fastify Control API 路由将白名单快照拒绝映射为 422/503/409 并保持未知 40P01 为脱敏 500 HANDLER_FAILED", () => {
  const schedulerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const script = `
    import assert from "node:assert/strict";
    import { randomUUID } from "node:crypto";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    import { mock } from "node:test";
    import { buildRepairFeedback } from "@deepsonar/shared-types";
    import Fastify from "fastify";
    import { classifyHubSnapshotControlError } from "./src/control-input.ts";
    import { ModelCatalogMismatchError } from "./src/provider-effective-model.ts";
    import { ProviderCredentialResolveError } from "./src/domains/provider-adapter/resolve-credential.ts";
    import { SnapshotUnresolvableError } from "./src/domains/role-runtime-snapshot/index.ts";

    const jobId = randomUUID();
    const projectId = randomUUID();
    const canvasId = randomUUID();
    const attemptId = randomUUID();
    const tokenId = randomUUID();
    const principal = {
      tokenId,
      tokenPrefix: "deepsonarcap_1946test",
      jobId,
      jobType: "hub_reason",
      projectId,
      canvasId,
      roleName: "hub_reason",
      roleConfigId: null,
      roleConfigVersion: null,
      snapshotSha256: "a".repeat(64),
      operationIds: ["submit_hub_decision"],
      issuedAt: "2026-12-28T00:00:00.000Z",
      expiresAt: "2030-01-01T00:00:00.000Z",
    };

    const fakeSql = Object.assign(async () => [], {
      begin: async (fn) => fn(fakeSql),
      json: (v) => v,
    });
    const dbUrl = pathToFileURL(path.resolve(process.cwd(), "src/db.js")).href;
    const dbMod = await import("./src/db.ts");
    mock.module(dbUrl, { namedExports: { ...dbMod, sql: fakeSql } });
    const tokensUrl = pathToFileURL(path.resolve(process.cwd(), "src/domains/platform-api/tokens.js")).href;
    const tokensMod = await import("./src/domains/platform-api/tokens.ts");
    mock.module(tokensUrl, {
      namedExports: {
        ...tokensMod,
        authenticateJobCapabilityToken: async () => principal,
      },
    });

    const { registerPlatformControlRoutes, clearPlatformApiIdempotencyCache } = await import("./src/domains/platform-api/routes.ts");
    const { registerRuntimeHandler, registerRuntimeTerminalState, unregisterRuntimeHandler } = await import("./src/domains/platform-api/registry.ts");
    const { resetConsecutiveHandlerFailure } = await import("./src/domains/platform-api/handler-failure-log.ts");
    const { controlInputRuntimeRejection } = await import("./src/executor-real.ts");

    clearPlatformApiIdempotencyCache();
    registerRuntimeTerminalState(jobId, attemptId, () => null);
    const app = Fastify();
    registerPlatformControlRoutes(app);
    await app.ready();

    const makeBody = () => ({ complete: { from: [], description: "test decision" } });
    const invoke = async (errorToThrow, key) => {
      registerRuntimeTerminalState(jobId, attemptId, () => null);
      registerRuntimeHandler(jobId, async () => {
        const classified = classifyHubSnapshotControlError(errorToThrow, {
          intentPathPrefix: "intents.0",
          allowedProviders: ["openai"],
        });
        if (classified) throw controlInputRuntimeRejection(classified);
        throw errorToThrow;
      }, ["submit_hub_decision"]);
      const res = await app.inject({
        method: "POST",
        url: \`/control/v1/jobs/\${jobId}/operations/submit_hub_decision\`,
        headers: {
          authorization: "Bearer deepsonarcap_1946test_abcdefghijklmnopqrstuvwxyz012345",
          "idempotency-key": key,
          "content-type": "application/json",
        },
        payload: makeBody(),
      });
      unregisterRuntimeHandler(jobId);
      return { status: res.statusCode, body: res.json(), raw: res.body };
    };

    const handlerLogs = [];
    const origError = console.error;
    console.error = (...args) => {
      if (args[0] === "[platform-api] HANDLER_FAILED" && typeof args[1] === "string") {
        handlerLogs.push(JSON.parse(args[1]));
      }
    };
    try {
      // 1) ModelCatalogMismatchError -> 422 invalid_model
      const modelErr = new SnapshotUnresolvableError(new ModelCatalogMismatchError(
        "model missing sk-live-secret-1234567890",
        "bad-model",
        ["gpt-5"],
        buildRepairFeedback({
          category: "model_correctable",
          code: "model_not_in_catalog",
          operation: "resolve_model",
          path: "model_ref",
          message: "model missing sk-live-secret-1234567890",
          next_action: "pick_catalog_model",
        }),
        "model_not_in_catalog",
      ));
      const rModel = await invoke(modelErr, randomUUID());
      assert.equal(rModel.status, 422);
      assert.equal(rModel.body.error_code, "invalid_model");
      assert.equal(rModel.body.repair.category, "model_correctable");
      assert.equal(rModel.raw.includes("sk-live-secret-1234567890"), false);

      // 2) ProviderCredentialResolveError(model_correctable / transient_retryable / permanent_failure)
      const credCorrectable = new SnapshotUnresolvableError(new ProviderCredentialResolveError(
        "provider_credential_no_match",
        buildRepairFeedback({
          category: "model_correctable",
          code: "provider_credential_no_match",
          operation: "resolve_provider_credential",
          path: "provider",
          message: "no match sk-live-secret-1234567890",
          next_action: "choose_other_provider",
        }),
      ));
      const rCred1 = await invoke(credCorrectable, randomUUID());
      assert.equal(rCred1.status, 422);
      assert.equal(rCred1.body.error_code, "invalid_credential");
      assert.equal(rCred1.body.repair.category, "model_correctable");
      assert.equal(rCred1.body.retryable, true);
      assert.equal(rCred1.raw.includes("sk-live-secret-1234567890"), false);

      const credTransient = new SnapshotUnresolvableError(new ProviderCredentialResolveError(
        "provider_credential_health_unavailable",
        buildRepairFeedback({
          category: "transient_retryable",
          code: "provider_credential_health_unavailable",
          operation: "resolve_provider_credential",
          path: "credential",
          message: "unhealthy Bearer secret-token-9999999999",
          next_action: "check_provider_health_and_retry",
        }),
      ));
      const rCred2 = await invoke(credTransient, randomUUID());
      assert.equal(rCred2.status, 503);
      assert.equal(rCred2.body.error_code, "invalid_credential");
      assert.equal(rCred2.body.repair.category, "transient_retryable");
      assert.equal(rCred2.body.retryable, true);
      assert.equal(rCred2.raw.includes("secret-token-9999999999"), false);

      const credPermanent = new SnapshotUnresolvableError(new ProviderCredentialResolveError(
        "provider_credential_cli_mismatch",
        buildRepairFeedback({
          category: "permanent_failure",
          code: "provider_credential_cli_mismatch",
          operation: "resolve_provider_credential",
          path: "agent_cli",
          message: "cli mismatch",
          next_action: "enable_compatible_credential",
        }),
      ));
      const rCred3 = await invoke(credPermanent, randomUUID());
      assert.equal(rCred3.status, 409);
      assert.equal(rCred3.body.error_code, "invalid_agent_cli");
      assert.equal(rCred3.body.repair.category, "permanent_failure");
      assert.equal(rCred3.body.retryable, false);

      assert.equal(handlerLogs.length, 0, "受控拒绝不得记为 HANDLER_FAILED");

      // 3) Unexpected Postgres 40P01 wrapped in SnapshotUnresolvableError -> 500 HANDLER_FAILED + sanitized diagnostic log
      const deadlockKey = randomUUID();
      const pgDeadlock = Object.assign(new Error("deadlock detected with Bearer deadlock-secret-123456"), { code: "40P01" });
      const { status: res500, body: body500, raw: raw500 } = await invoke(new SnapshotUnresolvableError(pgDeadlock), deadlockKey);
      assert.equal(res500, 500);
      assert.equal(body500.error_code, "HANDLER_FAILED");
      assert.equal(body500.repair.category, "unknown_external_effect");
      assert.equal(raw500.includes("deadlock detected"), false);
      assert.equal(raw500.includes("deadlock-secret-123456"), false);
      assert.equal(handlerLogs.length, 1);
      const log = handlerLogs[0];
      assert.equal(log.job_id, jobId);
      assert.equal(log.attempt_id, attemptId);
      assert.equal(log.operation, "submit_hub_decision");
      assert.equal(log.idempotency_key, deadlockKey);
      assert.ok(typeof log.event_id === "string" && log.event_id.length > 0);
      assert.ok(Array.isArray(log.stack_frames) && log.stack_frames.length >= 1);
      assert.equal(log.error_code, "40P01");
      assert.equal(JSON.stringify(log).includes("deadlock-secret-123456"), false);
    } finally {
      console.error = origError;
      unregisterRuntimeHandler(jobId);
      resetConsecutiveHandlerFailure(jobId);
      await app.close();
    }
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-test-module-mocks", "--input-type=module", "--import", "tsx", "-e", script],
    {
      cwd: schedulerRoot,
      env: { ...process.env },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("invokeDurableCompletion logs redacted warning before returning 503 COMPLETION_RECEIPT_UNCERTAIN", async () => {
  const jobId = randomUUID();
  const projectId = randomUUID();
  const canvasId = randomUUID();
  const tokenId = randomUUID();
  const key = randomUUID();
  const secretMarker = "sk-secret-value-1234567890";
  const mockDb = Object.assign(
    async () => [],
    {
      begin: async () => {
        throw new Error(`boom authorization: Bearer ${secretMarker}`);
      },
    },
  ) as unknown as typeof sql;

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  try {
    const result = await invokeDurableCompletion({
      principal: {
        tokenId,
        tokenPrefix: "deepsonarcap_test",
        jobId,
        jobType: "report",
        projectId,
        canvasId,
        roleName: "report",
        roleConfigId: null,
        roleConfigVersion: null,
        snapshotSha256: "a".repeat(64),
        operationIds: ["mark_job_done"],
        issuedAt: "2026-12-28T00:00:00.000Z",
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
      key,
      revision: 1,
      payload: { summary: "done" },
    }, mockDb);

    assert.equal(result.statusCode, 503);
    assert.equal(result.body.error_code, "COMPLETION_RECEIPT_UNCERTAIN");
    assert.equal(result.body.retryable, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /platform-api-completion/);
    assert.match(warnings[0]!, /completion_receipt_uncertain/);
    assert.match(warnings[0]!, new RegExp(jobId));
    assert.match(warnings[0]!, new RegExp(projectId));
    assert.equal(warnings[0]!.includes(secretMarker), false);
    assert.equal(JSON.stringify(result.body).includes(secretMarker), false);
  } finally {
    console.warn = origWarn;
  }
});

test("#2147 请求已归档或已清理的冻结版本时，真实拒绝反馈指示停止补取且不泄露路径", async () => {
  const { executeRequestSharedAsset, SharedAssetDeliveryRejectionError } = await import("../shared-assets/on-demand-delivery.js");
  const projectId = randomUUID();
  const version_id = randomUUID();
  const sha256 = "a".repeat(64);
  const candidate = { asset_id: randomUUID(), version_id, sha256, project_id: projectId, scope: "project", bytes: 7 };
  const generation = randomUUID();
  for (const archived of [true, false]) {
    let checked = false;
    // SAFETY: 请求在只读核验阶段拒绝，夹具只提供作业和版本两条查询。
    const db = (async (parts: TemplateStringsArray) => {
      const query = parts.join(" ");
      if (query.includes("FROM jobs j")) return [{ job_status: "running", leased: true, attempt_status: "active",
        cancel_requested: false, recorded_generation: generation }];
      assert.match(query, /FROM shared_asset_versions v/);
      checked = true;
      return archived ? [{ ...candidate, content_sha256: sha256, scope_type: "project", asset_status: "archived",
        blob_uri: "/data/shared-assets/sha256/private" }] : [];
    }) as unknown as typeof sql;
    await assert.rejects(executeRequestSharedAsset({
      jobId: randomUUID(), attemptId: randomUUID(), projectId, db, jobType: "audit",
      volumeGeneration: generation, runtime: null, materializeBlob: async () => assert.fail("禁止读取原件"),
      // SAFETY: 只读核验只消费冻结的角色、工具和候选字段。
      snapshot: { name: "audit", role_kind: "role", platform_tools: ["list_shared_assets", "request_shared_asset"],
        shared_assets: [candidate] } as Parameters<typeof executeRequestSharedAsset>[0]["snapshot"],
    }, { idempotencyKey: randomUUID(), rawPayload: { version_id, content_sha256: sha256 } }), (error: unknown) => {
      assert.ok(error instanceof SharedAssetDeliveryRejectionError);
      const rejection = error.rejection;
      assert.equal(rejection.errorCode, "shared_asset_unavailable");
      assert.equal(rejection.retryable, false);
      const note = buildAgentOperationNote({
        operationId: "request_shared_asset", statusCode: rejection.statusCode,
        body: { accepted: false, error_code: rejection.errorCode, repair: { next_action: rejection.next_action } },
        allowedOperationIds: ["list_shared_assets", "request_shared_asset"],
      });
      assert.ok(note);
      assert.equal(note, rejection.next_action);
      assert.match(note, /不要重复请求/);
      assert.doesNotMatch(JSON.stringify({ rejection, note }), /blob_uri|shared-assets\/sha256|\/var\/|\/data\/|BLOB_DIR/i);
      return true;
    });
    assert.equal(checked, true);
  }
});

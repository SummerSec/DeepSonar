import { planRevisionReceipt, isPlanRevisionKey } from "./plan-revision-receipt.js";
import { invokeDurablePlanDecision, readPlanReceipt, PLAN_RECEIPT_OPERATIONS, type PlanReceiptOperation } from "./plan-receipt.js";
import { readCompletionRecoveryProjection } from "../job-attempt/recovery.js";
import { readControlReceiptByKey, controlInputDigest } from "../event-ingestion/control-receipt.js";
import { insertAuditLog } from "../../audit.js";
import { sql } from "../../db.js";
import { findDatabaseConflictExhaustedError } from "../../db-conflict-retry.js";
import { invokeDurableCompletion } from "./completion.js";
import { readCompletionExecutionState } from "./completion-state.js";
import { readCompletionReceipt } from "../event-ingestion/completion-receipt.js";
import { createHash, randomUUID } from "node:crypto";
import { errorCodes, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { CONTROL_REQUEST_BODY_MAX_BYTES, ControlToolPayloadSchemas, KNOWLEDGE_OPERATION_IDS, REQUEST_SHARED_ASSET_OPERATION, SUBMIT_RUNTIME_TOOL_REQUEST_OPERATION, TASK_KNOWLEDGE_SUGGESTION_OPERATION } from "@deepsonar/shared-types";
import { readSharedAssetDeliveryReceipt, type SharedAssetDeliveryRuntime } from "../shared-assets/on-demand-delivery.js";
import {
  authenticateJobCapabilityToken,
  CapabilityTokenError,
  type CapabilityPrincipal,
} from "./tokens.js";
import {
  buildCapabilitiesProjection,
  buildPlatformOpenApiDocument,
  getPlatformOperation,
  parseCapabilitiesView,
  PLATFORM_OPERATION_IDS,
  type PlatformOperationDefinition,
} from "./operations.js";
import {
  getSharedAssetDeliveryRuntime,
  invokeRuntimeHandler,
  PlatformRuntimeHandlerError,
  readRuntimeAttemptId,
  type PlatformRuntimeHandlerContext,
} from "./registry.js";
import {
  logPlatformHandlerFailure,
  resetConsecutiveHandlerFailure,
  type PlatformHandlerFailureAuditDetail,
} from "./handler-failure-log.js";
import { controlInputCodeForOperation } from "../../control-input.js";
import { controlDatabaseConflict, controlPlatformFailure, controlRuntimeRejection, controlSchemaRejection, withScopedReferenceRefresh } from "./repair.js";
import {
  attachAgentResponseNote,
  buildAgentOperationNote,
  buildControlErrorNote,
  buildOperationContractNote,
} from "./agent-note.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CapabilityRequest extends FastifyRequest {
  params: { jobId: string; operationId?: string };
}

interface StoredInvocationResult {
  statusCode: number;
  body: unknown;
  cacheable: boolean;
  auditFailure?: PlatformHandlerFailureAuditDetail;
}

interface StoredInvocation {
  operationId: string;
  inputHash: string;
  result: Promise<StoredInvocationResult>;
}

/**
 * API idempotency is intentionally process-local for this first slice. A
 * restart loses the cache, while the durable event/fingerprint gates remain
 * owned by the runtime handler's existing Scheduler path.
 */
const idempotencyCache = new Map<string, StoredInvocation>();

export function clearPlatformApiIdempotencyCache(): void {
  idempotencyCache.clear();
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function headerValue(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return typeof value === "string" ? value : undefined;
}

function sendError(reply: FastifyReply, statusCode: number, errorCode: string, error: string) {
  return reply.code(statusCode).send({
    error,
    error_code: errorCode,
    note: buildControlErrorNote(errorCode, statusCode),
  });
}

function withOperationNote(
  operationId: string,
  statusCode: number,
  body: unknown,
  principal: Pick<CapabilityPrincipal, "operationIds" | "jobType">,
  input?: unknown,
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const note = buildAgentOperationNote({
    operationId,
    statusCode,
    body: record,
    allowedOperationIds: principal.operationIds,
    jobType: principal.jobType,
    input,
  });
  return attachAgentResponseNote(record, note);
}

function genericCapabilityError(error: CapabilityTokenError): { statusCode: number; errorCode: string; message: string } {
  if (error.code === "CAPABILITY_JOB_NOT_ACTIVE") {
    return { statusCode: 409, errorCode: error.code, message: "Job is no longer active" };
  }
  if (error.code === "CAPABILITY_TOKEN_EXPIRED") {
    return { statusCode: 401, errorCode: error.code, message: "Capability token is expired" };
  }
  if (error.code === "CAPABILITY_TOKEN_REVOKED") {
    return { statusCode: 401, errorCode: error.code, message: "Capability token is revoked" };
  }
  if (error.code === "CAPABILITY_JOB_NOT_FOUND") {
    return { statusCode: 404, errorCode: error.code, message: "Job not found" };
  }
  return { statusCode: error.statusCode === 409 ? 409 : 401, errorCode: "CAPABILITY_TOKEN_INVALID", message: "Capability token is invalid" };
}

async function authenticateRequest(req: CapabilityRequest, reply: FastifyReply): Promise<CapabilityPrincipal | null> {
  const jobId = req.params?.jobId;
  if (!isUuid(jobId)) {
    sendError(reply, 400, "INVALID_JOB_ID", "Invalid Job id");
    return null;
  }
  const authorization = headerValue(req, "authorization") ?? "";
  if (!authorization.startsWith("Bearer ") || authorization.slice(7).trim().length === 0) {
    sendError(reply, 401, "CAPABILITY_TOKEN_REQUIRED", "Capability token is required");
    return null;
  }
  try {
    return await authenticateJobCapabilityToken(jobId, authorization.slice(7).trim());
  } catch (error) {
    const safe = error instanceof CapabilityTokenError
      ? genericCapabilityError(error)
      : { statusCode: 401, errorCode: "CAPABILITY_TOKEN_INVALID", message: "Capability token is invalid" };
    sendError(reply, safe.statusCode, safe.errorCode, safe.message);
    return null;
  }
}

function operationForRequest(req: CapabilityRequest, jobType?: string | null): PlatformOperationDefinition | null {
  const operationId = req.params?.operationId;
  return typeof operationId === "string" ? getPlatformOperation(operationId, { jobType }) : null;
}

function isAllowed(principal: CapabilityPrincipal, operationId: string): boolean {
  return principal.operationIds.includes(operationId);
}

function operationDescription(definition: PlatformOperationDefinition): Record<string, unknown> {
  return {
    operation_id: definition.operationId,
    summary: definition.summary,
    description: definition.description,
    read_only: definition.readOnly,
    event_type: definition.eventType,
    input_schema: definition.inputSchema,
  };
}

function parseOperationInput(req: CapabilityRequest, definition: PlatformOperationDefinition, fallbackEventId?: string): {
  input: unknown;
  eventId: string;
  error?: { statusCode: number; errorCode: string; message: string; retryable?: boolean; path?: string; body?: unknown };
} {
  const raw = req.body;
  let input: unknown = raw === undefined ? {} : raw;
  let eventId = headerValue(req, "x-deepsonar-event-id") ?? headerValue(req, "x-event-id");
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const object = raw as Record<string, unknown>;
    const hasInputWrapper = Object.prototype.hasOwnProperty.call(object, "input") || Object.prototype.hasOwnProperty.call(object, "arguments");
    if (hasInputWrapper) {
      input = Object.prototype.hasOwnProperty.call(object, "input") ? object.input : object.arguments;
      if (!eventId && typeof object.event_id === "string") eventId = object.event_id;
    }
  }
  eventId ??= fallbackEventId ?? randomUUID();
  if (!isUuid(eventId)) {
    return {
      input,
      eventId,
      error: { statusCode: 400, errorCode: "INVALID_EVENT_ID", message: "Event id must be a UUID" },
    };
  }
  const schema = ControlToolPayloadSchemas[definition.operationId as keyof typeof ControlToolPayloadSchemas];
  if (!schema) {
    return {
      input,
      eventId,
      error: { statusCode: 400, errorCode: "UNKNOWN_OPERATION", message: "Operation is not registered" },
    };
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const body = controlSchemaRejection({
      operation: definition.operationId,
      code: controlInputCodeForOperation(definition.operationId),
      issues: parsed.error.issues,
      rawInput: definition.operationId === TASK_KNOWLEDGE_SUGGESTION_OPERATION ? undefined : input,
      idempotencyKey: fallbackEventId,
    });
    return {
      input,
      eventId,
      error: {
        statusCode: 422,
        errorCode: body.error_code,
        message: body.error,
        retryable: true,
        ...(body.path ? { path: body.path } : {}),
        body,
      },
    };
  }
  return { input: parsed.data, eventId };
}

function idempotencyKey(req: CapabilityRequest): string | undefined {
  return headerValue(req, "idempotency-key");
}

function idempotencyCacheKey(jobId: string, key: string): string {
  // A Job-scoped key must remain stable across short-lived capability token
  // rotation and process-local token re-minting. The durable event_id is the
  // idempotency key for mutation calls.
  return `${jobId}:${key}`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
}

function inputHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export const canonicalPlatformInputHash = inputHash;

// 并发调用先预留键；只释放本次预留，不能删掉同键重试的新请求。
async function trackInvocation(cacheKey: string, stored: StoredInvocation): Promise<StoredInvocationResult> {
  idempotencyCache.set(cacheKey, stored);
  const result = await stored.result;
  if (!result.cacheable && idempotencyCache.get(cacheKey) === stored) idempotencyCache.delete(cacheKey);
  return result;
}

async function executeInvocation(
  principal: CapabilityPrincipal,
  jobId: string,
  operationId: string,
  input: unknown,
  eventId: string,
  key: string | null,
): Promise<StoredInvocationResult> {
  const context: PlatformRuntimeHandlerContext = {
    jobId,
    projectId: principal.projectId,
    canvasId: principal.canvasId,
    operationId,
    input,
    eventId,
    tokenId: principal.tokenId,
    idempotencyKey: key,
  };
  try {
    const requestInput=input;
    if(key && operationId==='submit_hub_decision' && input && typeof input==='object' && 'payload_file' in input) {
      try {
        const resolved=await invokeRuntimeHandler({...context,planPhase:'resolve'}) as {resolved_plan_input:unknown};
        const parsed=ControlToolPayloadSchemas.submit_hub_decision.safeParse(resolved.resolved_plan_input);
        if(!parsed.success) return {statusCode:422,cacheable:false,body:controlSchemaRejection({operation:operationId,code:controlInputCodeForOperation(operationId),issues:parsed.error.issues,rawInput:resolved.resolved_plan_input,idempotencyKey:key})};
        if('payload_file' in parsed.data) return {statusCode:422,cacheable:false,body:controlRuntimeRejection({operation:operationId,code:controlInputCodeForOperation(operationId),message:'payload_file 内容不得再嵌套 payload_file',retryable:true,statusCode:422,path:'payload_file',idempotencyKey:key})};
        input=parsed.data;
      }catch(error) {
        if(error instanceof PlatformRuntimeHandlerError && error.code==='HANDLER_NOT_REGISTERED') {
          const receipt=await readPlanReceipt(sql,jobId,key);
          if(receipt && receipt.operation===operationId && receipt.input_digest===controlInputDigest(requestInput)
            && receipt.snapshot_digest===principal.snapshotSha256) return {...receipt.result,cacheable:false};
          if(receipt) return {statusCode:409,cacheable:false,body:{accepted:false,error_code:'IDEMPOTENCY_KEY_CONFLICT',error:'Key belongs to a different input or snapshot',retryable:false}};
        }
        throw error;
      }
      const owner=await readControlReceiptByKey(sql,jobId,key);
      if(owner && !(input && typeof input==='object' && ('plan_basis' in input || 'recovery' in input))) return {statusCode:409,cacheable:false,body:{accepted:false,error_code:'IDEMPOTENCY_KEY_CONFLICT',error:'Key already belongs to a durable Plan input',retryable:false}};
    }
    if (key && PLAN_RECEIPT_OPERATIONS.includes(operationId as PlanReceiptOperation)
      && input && typeof input === "object" && ("plan_basis" in input || "recovery" in input)) {
      const result = await invokeDurablePlanDecision({principal,operation:operationId as PlanReceiptOperation,key,payload:input,requestInput});
      return {...result,cacheable:false};
    }
    if (key && operationId === "submit_plan" && input && typeof input === "object" && "revision" in input) {
      const prior = await planRevisionReceipt(jobId, key, input);
      if (prior) return {...prior,cacheable:false};
      await invokeRuntimeHandler({...context,input});
      const settled = await planRevisionReceipt(jobId, key, input);
      return settled ? {...settled,cacheable:false} : {statusCode:503,cacheable:false,
        body:{accepted:false,error_code:"PLAN_SETTLEMENT_UNAVAILABLE",error:"No committed revision found; reconcile the same key",retryable:true}};
    }
    const result = await invokeRuntimeHandler({...context,input});
    resetConsecutiveHandlerFailure(jobId, operationId);
    return { statusCode: 200, body: result === undefined ? null : result, cacheable: true };
  } catch (error) {
    const conflict = findDatabaseConflictExhaustedError(error);
    if (conflict) return { ...controlDatabaseConflict(conflict, context), cacheable: false };
    if (error instanceof PlatformRuntimeHandlerError) {
      if (error.code === "HANDLER_NOT_REGISTERED" || error.code === "OPERATION_HANDLER_NOT_REGISTERED") {
        return {
          statusCode: 503,
          body: controlPlatformFailure({
            operation: operationId,
            code: "HANDLER_UNAVAILABLE",
            message: "Runtime handler is not registered",
            idempotencyKey: key,
          }),
          cacheable: false,
        };
      }
      if (error.code === "OPERATION_REJECTED" && error.rejection) {
        const body = withScopedReferenceRefresh(controlRuntimeRejection({
          operation: operationId,
          code: error.rejection.errorCode,
          message: error.message,
          retryable: error.rejection.retryable,
          category: error.rejection.category,
          next_action: error.rejection.next_action,
          statusCode: error.rejection.statusCode,
          path: error.rejection.path,
          details: error.rejection.details,
          rawInput: operationId === TASK_KNOWLEDGE_SUGGESTION_OPERATION ? undefined : input,
          idempotencyKey: key,
        }), principal);
        return {
          statusCode: error.rejection.statusCode,
          body,
          // Rate-limit or transient storage rejection happens before durable delivery and
          // must not be permanently pinned in process-local cache.
          cacheable: error.rejection.statusCode !== 429 && error.rejection.statusCode !== 503,
        };
      }
    }
    // Do not return handler messages: they may contain input, credentials, or
    // a capability token accidentally included by a downstream adapter.
    const auditFailure = logPlatformHandlerFailure({
      jobId,
      attemptId: readRuntimeAttemptId(jobId),
      operation: operationId,
      eventId,
      idempotencyKey: key,
      error,
    });
    return {
      statusCode: 500,
      body: controlPlatformFailure({
        operation: operationId,
        code: "HANDLER_FAILED",
        message: "Platform operation failed",
        idempotencyKey: key,
      }),
      // A missing durable receipt or a later input error cannot authorize another execution.
      cacheable: operationId === "submit_hub_decision",
      auditFailure,
    };
  }
}

const PLATFORM_API_CALLED_ACTION = "platform_api.operation_called";

/** 尽力记录无敏感词的平台 API 调用审计，DB 不可用或异常时静默降级，绝不阻塞主调用。 */
async function recordPlatformApiCallAudit(entry: {
  projectId: string;
  jobId: string;
  operation: string;
  readOnly: boolean;
  statusCode: number;
  errorCode?: string | null;
  durationMs: number;
  failureDetail?: PlatformHandlerFailureAuditDetail;
}): Promise<void> {
  try {
    const result = entry.statusCode >= 200 && entry.statusCode < 300
      ? "ok"
      : entry.statusCode === 403
        ? "denied"
        : "error";
    const afterPayload = {
      operation: entry.operation,
      status_code: entry.statusCode,
      read_only: entry.readOnly,
      duration_ms: Math.max(0, Math.round(entry.durationMs)),
      ...(entry.failureDetail ? { failure_detail: entry.failureDetail } : {}),
    };
    await insertAuditLog(sql, {
      actorType: "system",
      actorId: "scheduler",
      action: PLATFORM_API_CALLED_ACTION,
      projectId: entry.projectId,
      resourceType: "job",
      resourceId: entry.jobId,
      after: afterPayload,
      result,
      errorCode: entry.errorCode ?? null,
      bestEffort: true,
      onError: () => {},
    });
  } catch {
    // 审计写入失败不影响主 API 响应，也不破坏无 DB 的单元测试。
  }
}

function extractErrorCode(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const code = (body as { error_code?: unknown }).error_code;
  return typeof code === "string" && code.length > 0 ? code.slice(0, 128) : null;
}

async function invokeOperation(req: CapabilityRequest, reply: FastifyReply, principal: CapabilityPrincipal, definition: PlatformOperationDefinition) {
  const jobId = req.params.jobId;
  const startedAt = Date.now();
  const auditAndSend = (statusCode: number, body: unknown, failureDetail?: PlatformHandlerFailureAuditDetail) => {
    void recordPlatformApiCallAudit({
      projectId: principal.projectId,
      jobId,
      operation: definition.operationId,
      readOnly: Boolean(definition.readOnly),
      statusCode,
      errorCode: extractErrorCode(body),
      durationMs: Date.now() - startedAt,
      ...(failureDetail ? { failureDetail } : {}),
    });
    return reply.code(statusCode).send(body);
  };
  const sendInputError = (statusCode: number, code: string, message: string) => {
    const conflict = code === "IDEMPOTENCY_KEY_CONFLICT";
    const correctable = statusCode === 400 && !conflict;
    const inputActions: Record<string, string> = {
      IDEMPOTENCY_KEY_REQUIRED: "此请求尚未接受；补充 UUID Idempotency-Key。先读取当前状态；后续传输重试保持原 key/payload。",
      IDEMPOTENCY_KEY_INVALID: "此请求尚未接受；将 Idempotency-Key 修正为 UUID，再读取当前状态并提交。",
      COMPLETION_REVISION_REQUIRED: "此请求尚未接受；读取当前状态的 next_proposal_revision，补充 X-DeepSonar-Proposal-Revision；不要猜测归零。",
      COMPLETION_EVENT_ID_CONFLICT: "event_id 必须等于 Idempotency-Key；保留已选 key 并修正 event_id，不自动创建第二笔操作。",
      PLAN_EVENT_ID_CONFLICT: "event_id 必须等于 Idempotency-Key；保留已选 key 并修正 event_id，不自动创建第二笔操作。",
    };
    const body = controlRuntimeRejection({ operation: definition.operationId, code, message,
      statusCode, retryable: correctable, category: correctable ? "model_correctable" : "permanent_failure",
      idempotencyKey: isUuid(idempotencyKey(req)) ? idempotencyKey(req) : undefined,
      next_action: conflict
        ? "先查询原 key 的回执及当前状态；不能因冲突自动换 key 重放。确认是新的语义提案且当前执行仍获准后，才使用新 key/revision。"
        : correctable ? inputActions[code] ?? "补齐或修正指出的请求头/字段；先读取当前状态。未接受的请求保持原 key，传输重试保持原 payload/revision。"
          : "停止提交；读取当前状态和授权，按宿主允许动作处理。",
    });
    body.repair.current_state_ref = `/control/v1/jobs/${jobId}/operations/${definition.operationId}`;
    body.repair.remaining_budget = {};
    return auditAndSend(statusCode, withOperationNote(definition.operationId, statusCode, body, principal));
  };
  if (!isAllowed(principal, definition.operationId)) {
    return sendInputError(403, "OPERATION_NOT_ALLOWED", "Operation is not allowed for this Job");
  }
  const key = idempotencyKey(req);
  if (!key) return sendInputError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key is required");
  if (!isUuid(key)) return sendInputError(400, "IDEMPOTENCY_KEY_INVALID", "Idempotency-Key must be a UUID");
  const parsed = parseOperationInput(req, definition, key);
  if (await isPlanRevisionKey(jobId, key) && (definition.operationId !== "submit_plan"
    || !parsed.input || typeof parsed.input !== "object" || !("revision" in parsed.input))) {
    return sendInputError(409,"IDEMPOTENCY_KEY_CONFLICT","Key belongs to a committed Plan revision");
  }
  const cacheKey = idempotencyCacheKey(jobId, key);
  if (definition.operationId === "mark_job_done") {
    const existing = idempotencyCache.get(cacheKey);
    if (existing && existing.operationId !== "mark_job_done") return sendInputError(409, "IDEMPOTENCY_KEY_CONFLICT", "Idempotency-Key belongs to another operation");
    const revision = headerValue(req, "x-deepsonar-proposal-revision");
    if (!revision || !/^(0|[1-9][0-9]{0,3})$/.test(revision)) {
      return sendInputError(400, "COMPLETION_REVISION_REQUIRED", "mark_job_done requires X-DeepSonar-Proposal-Revision (initial 0)");
    }
    if (parsed.eventId !== key) return sendInputError(400, "COMPLETION_EVENT_ID_CONFLICT", "Completion event id must equal Idempotency-Key");
    if (parsed.error && !parsed.error.body) return sendInputError(parsed.error.statusCode, parsed.error.errorCode, parsed.error.message);
    const invocation = invokeDurableCompletion({ principal, key, revision: Number(revision), payload: parsed.input,
      ...(parsed.error ? { schemaFailure: { statusCode: parsed.error.statusCode, body: parsed.error.body as Record<string, unknown> } } : {}) });
    const result = await trackInvocation(cacheKey, {
      operationId: "mark_job_done", inputHash: inputHash(parsed.input),
      result: invocation.then(result => ({ ...result, cacheable: result.body.error_code !== "DATABASE_CONFLICT_EXHAUSTED" })),
    });
    return auditAndSend(result.statusCode, withOperationNote("mark_job_done", result.statusCode, result.body, principal));
  }
  const owned = await readControlReceiptByKey(sql, jobId, key);
  const planRequest = PLAN_RECEIPT_OPERATIONS.includes(definition.operationId as PlanReceiptOperation)
    && parsed.input && typeof parsed.input === "object" && ("plan_basis" in parsed.input || "payload_file" in parsed.input || "recovery" in parsed.input);
  if (owned && (!planRequest || owned.operation !== definition.operationId)) {
    return sendInputError(409, "IDEMPOTENCY_KEY_CONFLICT", "Idempotency-Key already belongs to a durable control receipt");
  }
  if (parsed.error) {
    if (parsed.error.retryable) {
      const errorBody = parsed.error.body ?? {
        accepted: false,
        error: parsed.error.message,
        error_code: parsed.error.errorCode,
        retryable: true,
        ...(parsed.error.path ? { path: parsed.error.path } : {}),
      };
      return auditAndSend(parsed.error.statusCode, withOperationNote(definition.operationId, parsed.error.statusCode, errorBody, principal));
    }
    return sendInputError(parsed.error.statusCode, parsed.error.errorCode, parsed.error.message);
  }

  if (definition.operationId === "submit_plan" && parsed.input && typeof parsed.input === "object" && "revision" in parsed.input) {
    if (parsed.eventId !== key) return sendInputError(400,"PLAN_EVENT_ID_CONFLICT","Plan event id must equal Idempotency-Key");
    const previous = idempotencyCache.get(cacheKey);
    if (previous && (previous.operationId !== definition.operationId || previous.inputHash !== inputHash(parsed.input))) {
      return sendInputError(409,"IDEMPOTENCY_KEY_CONFLICT","Key belongs to another input or operation");
    }
    const result=await executeInvocation(principal,jobId,definition.operationId,parsed.input,parsed.eventId,key);
    return auditAndSend(result.statusCode, withOperationNote(definition.operationId, result.statusCode, result.body, principal, parsed.input), result.auditFailure);
  }
  if (planRequest) {
    if (parsed.eventId !== key) return sendInputError(400,"PLAN_EVENT_ID_CONFLICT","Plan event id must equal Idempotency-Key");
    // A durable receipt takes precedence. Otherwise join the in-flight invocation
    // below, before a duplicate can resolve a workspace file or execute a decision.
    if (owned) {
      const result = await executeInvocation(principal, jobId, definition.operationId, parsed.input, parsed.eventId, key);
      return auditAndSend(result.statusCode, withOperationNote(definition.operationId, result.statusCode, result.body, principal, parsed.input), result.auditFailure);
    }
  }

  // Read authorization can shrink after a successful request. Knowledge mutations
  // and request_shared_asset use durable PostgreSQL receipts/effects (surviving restarts).
  if (
    definition.readOnly
    || (KNOWLEDGE_OPERATION_IDS as readonly string[]).includes(definition.operationId)
    || definition.operationId === REQUEST_SHARED_ASSET_OPERATION
    || definition.operationId === SUBMIT_RUNTIME_TOOL_REQUEST_OPERATION
  ) {
    const result = await executeInvocation(principal, jobId, definition.operationId, parsed.input, parsed.eventId, key);
    return auditAndSend(result.statusCode, withOperationNote(definition.operationId, result.statusCode, result.body, principal, parsed.input), result.auditFailure);
  }
  const requestHash = inputHash(parsed.input);
  const previous = idempotencyCache.get(cacheKey);
  if (previous) {
    if (previous.operationId !== definition.operationId) {
      return sendInputError(409, "IDEMPOTENCY_KEY_CONFLICT", "Idempotency-Key was already used for another operation");
    }
    if (previous.inputHash !== requestHash) {
      return sendInputError(409, "IDEMPOTENCY_KEY_CONFLICT", "Idempotency-Key was already used with different input");
    }
    const result = await previous.result;
    return auditAndSend(result.statusCode, withOperationNote(definition.operationId, result.statusCode, result.body, principal, parsed.input), result.auditFailure);
  }
  const result = await trackInvocation(cacheKey, {
    operationId: definition.operationId, inputHash: requestHash,
    result: executeInvocation(principal, jobId, definition.operationId, parsed.input, parsed.eventId, key),
  });
  return auditAndSend(result.statusCode, withOperationNote(definition.operationId, result.statusCode, result.body, principal, parsed.input), result.auditFailure);
}

export function registerPlatformControlRoutes(
  app: FastifyInstance,
  options?: { sharedAssetDeliveryRuntime?: SharedAssetDeliveryRuntime | null },
): void {
  const sendCapabilities = async (req: FastifyRequest, reply: FastifyReply) => {
    const principal = await authenticateRequest(req as CapabilityRequest, reply);
    if (!principal) return;
    const view = parseCapabilitiesView(req.query);
    if (!view) {
      return sendError(reply, 400, "INVALID_CAPABILITIES_VIEW", "Capabilities view must be 'full' or 'compact'");
    }
    return reply.header("cache-control", "no-store").send(buildCapabilitiesProjection({
      jobId: principal.jobId,
      jobType: principal.jobType,
      projectId: principal.projectId,
      canvasId: principal.canvasId,
      expiresAt: principal.expiresAt,
      operationIds: principal.operationIds,
      view,
    }));
  };

  void app.register(async (rateLimited) => {
    await rateLimited.register(rateLimit, { global: false });
    rateLimited.setErrorHandler<unknown, { Params: CapabilityRequest["params"] }>((error, req, reply) => {
      if (!(error instanceof errorCodes.FST_ERR_CTP_BODY_TOO_LARGE)) throw error;
      // 解析早于鉴权和幂等预留，只回显已注册的操作名，不推断历史请求的执行结果。
      const nextAction = "缩短内联 payload，或按操作支持的方式改用 payload_file、拆分事件。旧请求结果未知时先对账，否则修正后用新的 Idempotency-Key 重新提交。";
      const body = controlRuntimeRejection({
        operation: PLATFORM_OPERATION_IDS.find(id => id === req.params.operationId) ?? "control",
        code: "CONTROL_BODY_TOO_LARGE",
        category: "model_correctable",
        retryable: false,
        message: `请求体超过 ${CONTROL_REQUEST_BODY_MAX_BYTES} 字节，本次操作未执行。`,
        path: "body",
        details: { expected: { kind: "utf8_bytes_max", max: CONTROL_REQUEST_BODY_MAX_BYTES } },
        next_action: nextAction,
      });
      body.repair.remaining_budget = {};
      return reply.code(413).send(attachAgentResponseNote(body, nextAction));
    });
    const controlRateLimit = { config: { rateLimit: { max: 1_200, timeWindow: "1 minute" } } };
    rateLimited.get("/control/v1/jobs/:jobId/capabilities", controlRateLimit, sendCapabilities);
    rateLimited.get("/control/v1/jobs/:jobId/agent/capabilities_list", controlRateLimit, sendCapabilities);

    rateLimited.get("/control/v1/jobs/:jobId/openapi.json", controlRateLimit, async (req, reply) => {
    const principal = await authenticateRequest(req as CapabilityRequest, reply);
    if (!principal) return;
    return reply.header("cache-control", "no-store").type("application/json; charset=utf-8").send(buildPlatformOpenApiDocument({
      jobId: principal.jobId,
      jobType: principal.jobType,
      operationIds: principal.operationIds,
    }));
  });

  rateLimited.get("/control/v1/jobs/:jobId/operations/:operationId", controlRateLimit, async (req, reply) => {
    const typed = req as CapabilityRequest;
    const principal = await authenticateRequest(typed, reply);
    if (!principal) return;
    const definition = operationForRequest(typed, principal.jobType);
    if (!definition) return sendError(reply, 404, "OPERATION_NOT_FOUND", "Operation is not registered");
    if (!isAllowed(principal, definition.operationId)) return sendError(reply, 403, "OPERATION_NOT_ALLOWED", "Operation is not allowed for this Job");
    const receiptKey = (typed.query as { receipt_key?: unknown })?.receipt_key;
    if (receiptKey !== undefined) {
      const sendPlanReceiptNotFound = (message: string) => {
        const body = controlRuntimeRejection({
          operation: definition.operationId,
          code: "PLAN_RECEIPT_NOT_FOUND",
          message,
          statusCode: 404,
          retryable: false,
          category: "unknown_external_effect",
          idempotencyKey: isUuid(receiptKey) ? receiptKey : undefined,
          next_action: "未查到该 receipt_key 的持久回执不代表未产生外部效果，不要因 404 换新 Idempotency-Key 重放或假设预算已重置。仅查看画布或后续输入被拒都不能证明先前请求未执行。结果未知时停止自动重试，保留原 key 并对账。",
        });
        body.repair.remaining_budget = {};
        return reply.header("cache-control", "no-store").code(404).send(withOperationNote(definition.operationId, 404, body, principal));
      };
      if (definition.operationId === "submit_plan" && isUuid(receiptKey)) {
        const receipt=await planRevisionReceipt(principal.jobId,receiptKey);
        if (!receipt) return sendPlanReceiptNotFound("Committed route revision not found; 404 does not prove the operation had no side effects");
        return reply.header("cache-control","no-store").code(receipt.statusCode).send(withOperationNote("submit_plan", receipt.statusCode, receipt.body, principal));
      }
      if (PLAN_RECEIPT_OPERATIONS.includes(definition.operationId as PlanReceiptOperation) && isUuid(receiptKey)) {
        const receipt=await readPlanReceipt(sql,principal.jobId,receiptKey);
        if(!receipt || receipt.operation!==definition.operationId) return sendPlanReceiptNotFound("Plan receipt not found; 404 does not prove the operation had no side effects");
        if(receipt.snapshot_digest!==principal.snapshotSha256) return sendError(reply,409,"PLAN_RECEIPT_SCOPE_INVALID","Plan snapshot changed");
        return reply.header("cache-control","no-store").send(withOperationNote(definition.operationId, receipt.result.statusCode, receipt.result.body, principal));
      }
      if (definition.operationId === REQUEST_SHARED_ASSET_OPERATION && isUuid(receiptKey)) {
        const deliveryRuntime = options?.sharedAssetDeliveryRuntime !== undefined
          ? options.sharedAssetDeliveryRuntime
          : getSharedAssetDeliveryRuntime();
        const lookup = await readSharedAssetDeliveryReceipt({
          db: sql,
          jobId: principal.jobId,
          receiptKey,
          runtime: deliveryRuntime,
        });
        if (!lookup.found) {
          const body = controlRuntimeRejection({
            operation: definition.operationId,
            code: lookup.errorCode,
            message: lookup.message,
            statusCode: 404,
            retryable: false,
            category: "unknown_external_effect",
            idempotencyKey: receiptKey,
            next_action: "未查到该 receipt_key 的共享资产交付回执不代表未产生外部效果，严禁因 404 换新 Idempotency-Key 自动重放；请核对当前目录状态或等待宿主对账。",
          });
          body.repair.remaining_budget = {};
          return reply.header("cache-control", "no-store").code(404).send(withOperationNote(definition.operationId, 404, body, principal));
        }
        return reply.header("cache-control", "no-store").code(200).send(withOperationNote(definition.operationId, 200, lookup.body, principal));
      }
      if (definition.operationId !== "mark_job_done" || !isUuid(receiptKey)) return sendError(reply, 400, "INVALID_RECEIPT_KEY", "Receipt lookup requires mark_job_done, request_shared_asset, or a Plan operation with a UUID receipt_key");
      const receipt = await readCompletionReceipt(sql, principal.jobId, receiptKey);
      if (!receipt) return sendError(reply, 404, "COMPLETION_RECEIPT_NOT_FOUND", "Completion receipt not found");
      const recoveryCurrent = await readCompletionRecoveryProjection(sql, principal.jobId, receipt.attempt_id);
      const receiptBody = { ...receipt.result.body, ...(recoveryCurrent ? { recovery_current: recoveryCurrent } : {}) };
      return reply.header("cache-control", "no-store").send(withOperationNote("mark_job_done", receipt.result.statusCode, receiptBody, principal));
    }
    const executionState = definition.operationId === "mark_job_done"
      ? await readCompletionExecutionState(sql, principal.jobId)
      : undefined;
    return reply.header("cache-control", "no-store").send({
      ...operationDescription(definition),
      ...(executionState !== undefined ? { execution_state: executionState } : {}),
      note: buildOperationContractNote(definition, {
        executionState: executionState && typeof executionState === "object" ? (executionState as unknown as Record<string, unknown>) : null,
      }),
    });
  });

  rateLimited.post("/control/v1/jobs/:jobId/operations/:operationId", { ...controlRateLimit, bodyLimit: CONTROL_REQUEST_BODY_MAX_BYTES }, async (req, reply) => {
    const typed = req as CapabilityRequest;
    const principal = await authenticateRequest(typed, reply);
    if (!principal) return;
    const definition = operationForRequest(typed, principal.jobType);
    if (!definition) return sendError(reply, 404, "OPERATION_NOT_FOUND", "Operation is not registered");
    return invokeOperation(typed, reply, principal, definition);
  });
  });
}

export const registerPlatformApiRoutes = registerPlatformControlRoutes;

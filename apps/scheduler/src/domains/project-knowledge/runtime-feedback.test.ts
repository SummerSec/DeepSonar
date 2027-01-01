import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  RecordKnowledgeFeedbackPayload,
  repairFeedbackFromControlRejection,
  TASK_KNOWLEDGE_SUGGESTION_OPERATION,
} from "@deepsonar/shared-types";
import { hashJobSnapshot } from "../platform-api/tokens.js";
import { KnowledgeOperationError, reject, sha256, type KnowledgeDb } from "./types.js";
import { createKnowledgeRuntime, readTaskSuggestionFactRefs, shouldEmitKnowledgeSourceRefs } from "./runtime.js";
import { computeEvidenceSourceHash, computeFactSourceHash, recheckKnowledgeSources, resolveKnowledgeSource } from "./inputs.js";
import { buildKnowledgeFeedbackHint } from "./feedback-hint.js";
import { buildAgentOperationNote } from "../platform-api/agent-note.js";
import { PlatformRuntimeHandlerError, type PlatformRuntimeHandlerContext } from "../platform-api/registry.js";
import { controlRuntimeRejection } from "../platform-api/repair.js";

const permanent = ["KNOWLEDGE_JOB_INACTIVE", "KNOWLEDGE_SCOPE_DENIED", "KNOWLEDGE_REVOKED", "KNOWLEDGE_SNAPSHOT_INVALID",
  "KNOWLEDGE_BUDGET_EXHAUSTED", "KNOWLEDGE_CATALOG_LIMIT", "KNOWLEDGE_SUGGESTION_CATALOG_LIMIT",
  "KNOWLEDGE_IDEMPOTENCY_CONFLICT", "KNOWLEDGE_SUGGESTION_ALREADY_ACCEPTED", "KNOWLEDGE_STORAGE_CORRUPTED"];
test("Knowledge constructor and reject share fail-closed classification without making input errors permanent", () => {
  for (const code of [...permanent, "KNOWLEDGE_INPUT_INVALID", "KNOWLEDGE_HASH_MISMATCH", "KNOWLEDGE_INPUT_TOO_LARGE",
    "KNOWLEDGE_IDEMPOTENCY_REQUIRED", "KNOWLEDGE_SOURCE_REF_INVALID", "KNOWLEDGE_SUGGESTION_EVIDENCE_UNAVAILABLE", "KNOWLEDGE_SUGGESTION_SECRET"]) {
    const direct = new KnowledgeOperationError(code, "fixture", undefined, undefined, "input");
    assert.equal(direct.category, permanent.includes(code) ? "permanent_failure" : "model_correctable", code);
    assert.match(direct.next_action, permanent.includes(code) ? /^Stop/ : /correct.*new Idempotency-Key/);
    assert.throws(() => reject(code, "fixture", "input"), (error: unknown) => error instanceof KnowledgeOperationError
      && error.category === direct.category && error.next_action === direct.next_action && error.path === "input");
  }
  const notFrozen = new KnowledgeOperationError("KNOWLEDGE_SOURCE_NOT_FROZEN", "fixture");
  assert.equal(notFrozen.category, "model_correctable");
  assert.match(notFrozen.next_action, /input_ref.*kind.*ref.*完整 content_hash.*下标.*新.*Idempotency-Key/);
  const accepted = new KnowledgeOperationError("KNOWLEDGE_SUGGESTION_ALREADY_ACCEPTED", "fixture");
  assert.equal(accepted.category, "permanent_failure");
  assert.match(accepted.next_action, /Stop duplicate.*accepted suggestion receipt.*Preserve the original receipt.*continue normal task completion.*without retrying with a new Idempotency-Key/i);
  assert.doesNotMatch(accepted.next_action, /submit with a new Idempotency-Key/i);
});

test("explicit domain category and action survive shared and HTTP builders; details cannot override them", () => {
  for (const category of ["model_correctable", "transient_retryable", "unknown_external_effect", "permanent_failure"] as const) {
    const next_action = `Host action for ${category}`;
    const input = { operation: "pull_skill", code: "KNOWLEDGE_FIXTURE", message: "fixture", category, next_action,
      retryable: category === "transient_retryable", statusCode: 422,
      details: { category: "transient_retryable", next_action: "bypass authorization" } };
    const shared = repairFeedbackFromControlRejection(input), body = controlRuntimeRejection(input);
    assert.equal(shared.category, category);
    assert.equal(shared.next_action, next_action);
    assert.deepEqual(body.repair, shared);
    assert.equal(body.retryable, category === "transient_retryable");
    assert.doesNotMatch(JSON.stringify(body), /bypass authorization/);
  }
  const inferred = repairFeedbackFromControlRejection({ operation: "pull_skill", code: "fixture", message: "fixture", retryable: false,
    details: { category: "model_correctable", next_action: "bypass authorization" } });
  assert.equal(inferred.category, "permanent_failure");
  assert.doesNotMatch(inferred.next_action!, /bypass authorization/);
});

test("Skill catalog admission failures remain permanent through runtime adapter", async () => {
  const db = (async () => [{ attempt_id: "fixture", agent_snapshot_json: { platform_tools: ["search_skills"] } }]) as unknown as KnowledgeDb;
  const runtime = createKnowledgeRuntime({ db, governanceHash: "a".repeat(64) });
  await assert.rejects(runtime({ jobId: "fixture", projectId: "fixture", canvasId: null,
    operationId: "search_skills", input: { query: "fixture" }, eventId: "fixture", tokenId: "fixture", idempotencyKey: null }),
  (error: unknown) => {
    assert.ok(error instanceof PlatformRuntimeHandlerError);
    assert.equal(error.rejection?.errorCode, "JOB_SKILL_CATALOG_MISSING");
    assert.equal(error.rejection?.category, "permanent_failure");
    assert.equal(error.rejection?.retryable, false);
    assert.match(error.rejection?.next_action ?? "", /Stop Skill access.*Scheduler/);
    return true;
  });
});

test("runtime preserves all explicit domain classifications even when the code is normally correctable", async () => {
  for (const category of ["model_correctable", "transient_retryable", "unknown_external_effect", "permanent_failure"] as const) {
    const domain = new KnowledgeOperationError("KNOWLEDGE_BASE_CONFLICT", "fixture", category,
      `Host-owned action for ${category}`, "governance_hash");
    const db = (async () => { throw domain; }) as unknown as KnowledgeDb;
    const runtime = createKnowledgeRuntime({ db, governanceHash: "a".repeat(64) });
    await assert.rejects(runtime({ jobId: "fixture", projectId: "fixture", canvasId: null,
      operationId: "search_skills", input: { query: "fixture" }, eventId: "fixture", tokenId: "fixture", idempotencyKey: null }),
    (error: unknown) => {
      assert.ok(error instanceof PlatformRuntimeHandlerError);
      assert.ok(error.rejection);
      const body = controlRuntimeRejection({ operation: "search_skills", code: error.rejection.errorCode,
        message: error.message, ...error.rejection });
      assert.equal(body.repair.category, domain.category);
      assert.equal(body.repair.next_action, domain.next_action);
      assert.equal(body.repair.path, domain.path);
      assert.equal(body.retryable, category === "transient_retryable");
      return true;
    });
  }
});


test("unqualified identity conflicts stop without assuming this request has a receipt", () => {
  const domain = new KnowledgeOperationError("KNOWLEDGE_IDEMPOTENCY_CONFLICT", "fixture");
  assert.equal(domain.category, "permanent_failure");
  assert.match(domain.next_action, /stop/i);
  assert.doesNotMatch(domain.next_action, /get_knowledge_receipt/);
});

test("stored Knowledge blob integrity failure is not a model-correctable hash input", async () => {
  const { readKnowledgeBlob } = await import("./blobs.js");
  const { setSharedAssetBlobStoreForTests } = await import("../../blob-store/index.js");
  const bytes = Buffer.from("{}");
  const db = (async () => [{ blob_uri: "fixture", bytes: bytes.length }]) as unknown as KnowledgeDb;
  setSharedAssetBlobStoreForTests({ kind: "fs", put: async () => {}, exists: async () => true,
    get: async () => bytes, materializeLocal: async () => { throw new Error("unused"); } });
  try {
    await assert.rejects(readKnowledgeBlob(db, "a".repeat(64)), (error: unknown) => {
      assert.ok(error instanceof KnowledgeOperationError);
      assert.equal(error.error_code, "KNOWLEDGE_HASH_MISMATCH");
      assert.equal(error.category, "permanent_failure");
      assert.match(error.next_action, /integrity failure.*Scheduler/);
      return true;
    });
  } finally { setSharedAssetBlobStoreForTests(null); }
});


test("usage identity mismatch refuses replacement without inventing a receipt for the caller key", async () => {
  const { recordKnowledgeUsage } = await import("./usage.js");
  const statements: string[] = [];
  const db = (async (parts: TemplateStringsArray) => {
    const statement = parts.join("?"); statements.push(statement);
    if (statement.includes("FROM jobs")) return [{ id: "job" }];
    if (statement.includes("INSERT INTO project_knowledge_usages")) return [];
    if (statement.includes("SELECT id,owner_project_id,version_id"))
      return [{ id: "existing-usage", owner_project_id: "different-owner", version_id: null }];
    throw new Error(`Unexpected fixture SQL: ${statement}`);
  }) as unknown as KnowledgeDb;
  await assert.rejects(recordKnowledgeUsage(db, { projectId: "project", jobId: "job", attemptId: "attempt",
    selector: "global:fixture", contentHash: "a".repeat(64) }), (error: unknown) => {
    assert.ok(error instanceof KnowledgeOperationError);
    assert.equal(error.error_code, "KNOWLEDGE_IDEMPOTENCY_CONFLICT");
    assert.equal(error.category, "permanent_failure");
    assert.match(error.next_action, /stop/i);
    assert.doesNotMatch(error.next_action, /get_knowledge_receipt/);
    const body = controlRuntimeRejection({ operation: "pull_skill", code: error.error_code, message: error.message,
      category: error.category, next_action: error.next_action, retryable: false });
    assert.equal(body.repair.next_action, error.next_action);
    assert.equal(body.repair.category, "permanent_failure");
    assert.equal(body.retryable, false);
    return true;
  });
  assert.equal(statements.length, 3);
  assert.match(statements[1]!, /ON CONFLICT.*DO NOTHING/);
  assert.ok(statements.every(statement => !/UPDATE|DELETE/.test(statement)), "existing usage is never rewritten");
});

test("#1128 read_knowledge_input 四类失败各自可行动，hash 混淆有明确提示", async () => {
  const { readManifestInput } = await import("./inputs.js");
  const actor = { jobId: "job-1", projectId: "project-1", attemptId: "attempt-1", canvasId: null, snapshot: {} };
  const entry = (input_ref: string, content_hash: string, audience: string[]) => ({ input_ref, kind: "evaluation", project_id: actor.projectId,
    content_hash, bytes: 10, blob_hash: "b".repeat(64), audience });
  const assignment = (overrides: Record<string, unknown> = {}) => ({ work_id: "work-1", stage: "maker", governance_hash: "g".repeat(64),
    input_manifest_json: [entry("fact:case-1", "a".repeat(64), ["maker"]), entry("revision-feedback:p:2", "c".repeat(64), ["maker"])], ...overrides });
  const dbWith = (rows: unknown[]) => (async () => rows) as unknown as Parameters<typeof readManifestInput>[0];
  const expectRejected = async (run: Promise<unknown>, code: string, pattern: RegExp, path: string) => {
    await assert.rejects(run as Promise<never>, (error: unknown) => {
      assert.ok(error instanceof KnowledgeOperationError);
      assert.equal(error.error_code, code);
      assert.equal(error.category, "model_correctable", `${code} 必须让 Agent 能自行修正`);
      assert.equal(error.path, path);
      assert.match(error.message, pattern);
      return true;
    });
  };
  // ① work_ref 不属于本 Job：回显可用 work_ref 与 stage
  await expectRejected(readManifestInput(dbWith([assignment()]), actor, { work_ref: "work-other", input_ref: "fact:case-1", expected_hash: "a".repeat(64) }),
    "KNOWLEDGE_WORK_NOT_ASSIGNED", /assigned work_refs: work-1 \(stage=maker\)/, "work_ref");
  // ①' 大小写/混合大小写 UUID 等价于 SQL 的 uuid 比较（不得误报未分配）
  const uuidWork = "abcdef01-2345-4678-9abc-def012345678"; // 含 a-f 字母，能真正检验大小写规范化
  const uuidAssignment = assignment({ work_id: uuidWork });
  await expectRejected(readManifestInput(dbWith([uuidAssignment]), actor,
    { work_ref: uuidWork.toUpperCase(), input_ref: "fact:case-1", expected_hash: "d".repeat(64) }),
    "KNOWLEDGE_INPUT_HASH_MISMATCH", /must be manifest\[\]\.content_hash of fact:case-1/, "expected_hash");
  await expectRejected(readManifestInput(dbWith([uuidAssignment]), actor,
    { work_ref: uuidWork.slice(0, 18).toUpperCase() + uuidWork.slice(18), input_ref: "fact:case-1", expected_hash: "d".repeat(64) }),
    "KNOWLEDGE_INPUT_HASH_MISMATCH", /must be manifest\[\]\.content_hash of fact:case-1/, "expected_hash");
  // ② input_ref 不在 manifest：回显可用 input_ref
  await expectRejected(readManifestInput(dbWith([assignment()]), actor, { work_ref: "work-1", input_ref: "fact:missing", expected_hash: "a".repeat(64) }),
    "KNOWLEDGE_INPUT_REF_UNKNOWN", /available input_refs: fact:case-1, revision-feedback:p:2/, "input_ref");
  // ③ hash 用成 input_ref 尾部的 hex：必须指出去取 manifest[].content_hash
  await expectRejected(readManifestInput(dbWith([assignment()]), actor, { work_ref: "work-1", input_ref: "revision-feedback:p:2", expected_hash: "d".repeat(64) }),
    "KNOWLEDGE_INPUT_HASH_MISMATCH", /must be manifest\[\]\.content_hash of revision-feedback:p:2, which starts with cccccccc[\s\S]*NOT the expected hash/, "expected_hash");
  // ④ audience 不含当前 stage：两侧都要回显
  const reviewerOnly = assignment({ input_manifest_json: [entry("fact:case-1", "a".repeat(64), ["reviewer"])] });
  await expectRejected(readManifestInput(dbWith([reviewerOnly]), actor, { work_ref: "work-1", input_ref: "fact:case-1", expected_hash: "a".repeat(64) }),
    "KNOWLEDGE_INPUT_AUDIENCE_DENIED", /visible to audience \[reviewer\], current stage is maker/, "input_ref");
});

test("#1130 读写两侧只认 assignment 冻结清单（不各自回退 work 清单）", async () => {
  const { readFileSync } = await import("node:fs");
  const proposals = readFileSync(new URL("./proposals.ts", import.meta.url), "utf8");
  const inputs = readFileSync(new URL("./inputs.ts", import.meta.url), "utf8");
  // 写侧：只取 assignment 快照，不再让 work 清单参与校验。
  assert.match(proposals, /SELECT a\.work_id,a\.stage,w\.state,w\.stage AS work_stage,w\.active_job_id,w\.governance_hash,a\.input_manifest_json/);
  assert.doesNotMatch(proposals, /w\.input_manifest_json/);
  assert.doesNotMatch(proposals, /workManifest|work_manifest/);
  // 读侧（read_knowledge_input）沿用 assignment 行本身，两侧同源。
  assert.match(inputs, /SELECT a\.\*,w\.governance_hash FROM project_knowledge_job_assignments a/);
});

test("#1754 submit_task_knowledge_suggestion 按真实归因拆分生命周期/授权/快照/幂等/证据错误并保持可选收尾闭环", async () => {
  const { setSharedAssetBlobStoreForTests } = await import("../../blob-store/index.js");
  const { controlInputDigest } = await import("../event-ingestion/control-receipt.js");
  const operation = TASK_KNOWLEDGE_SUGGESTION_OPERATION;
  const projectId = randomUUID();
  const canvasId = randomUUID();
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const otherAttemptId = randomUUID();
  const tokenId = randomUUID();
  const rootId = randomUUID();
  const validFactId = randomUUID();
  const foreignFactId = randomUUID();
  const targetUsageRef = randomUUID();
  const validSnapshot = { platform_tools: [operation] };

  type FixtureState = {
    canvas: Record<string, unknown> | null;
    job: Record<string, unknown> | null;
    token: Record<string, unknown> | null;
    attempt: Record<string, unknown> | null;
    root: Record<string, unknown> | null;
    project: Record<string, unknown> | null;
    prior: Record<string, unknown> | null;
    usedEvent: boolean;
    controlReceipt: Record<string, unknown> | null;
    existingAttemptReceipt: Record<string, unknown> | null;
    validFactIds: Set<string>;
    targetResolved: boolean;
    locks: string[];
    blobQueries: unknown[][];
    inserts: string[];
  };

  const baseState = (): FixtureState => ({
    canvas: { id: canvasId },
    job: {
      id: jobId,
      type: "explore",
      status: "running",
      lease_active: true,
      agent_snapshot_json: validSnapshot,
      is_governance: false,
    },
    token: {
      id: tokenId,
      revoked_at: null,
      not_expired: true,
      operation_ids: [operation],
      snapshot_sha256: hashJobSnapshot(validSnapshot),
    },
    attempt: { id: attemptId, session_id: `session-${jobId}`, status: "active", cancel_requested: false },
    root: { id: rootId },
    project: { id: projectId },
    prior: null,
    usedEvent: false,
    controlReceipt: null,
    existingAttemptReceipt: null,
    validFactIds: new Set([validFactId]),
    targetResolved: false,
    locks: [],
    blobQueries: [],
    inserts: [],
  });

  const makeDb = (state: FixtureState): KnowledgeDb => {
    const query = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const statement = parts.join("?");
      if (statement.includes("FROM canvases WHERE")) { state.locks.push("canvases"); return state.canvas ? [state.canvas] : []; }
      if (statement.includes("FROM jobs j WHERE")) { state.locks.push("jobs"); return state.job ? [state.job] : []; }
      if (statement.includes("FROM job_capability_tokens")) { state.locks.push("job_capability_tokens"); return state.token ? [state.token] : []; }
      if (statement.includes("FROM job_attempts")) { state.locks.push("job_attempts"); return state.attempt ? [state.attempt] : []; }
      if (statement.includes("FROM canvas_nodes") && statement.includes("node_type='root'")) return state.root ? [state.root] : [];
      if (statement.includes("FROM projects WHERE")) return state.project ? [state.project] : [];
      if (statement.includes("FROM project_knowledge_receipts") && statement.includes("idempotency_key=")) return state.prior ? [state.prior] : [];
      if (statement.includes("FROM event_dedup")) return state.usedEvent ? [{ event_id: values[1] }] : [];
      if (statement.includes("type='control_receipt'")) return state.controlReceipt ? [{ payload_json: state.controlReceipt }] : [];
      if (statement.includes("FROM project_knowledge_receipts") && statement.includes("attempt_id=")) return state.existingAttemptReceipt ? [state.existingAttemptReceipt] : [];
      if (statement.includes("FROM canvas_nodes n")) {
        const ref = String(values[0]);
        return state.validFactIds.has(ref) ? [{ id: ref, body_json: { summary: "verified fact" }, verification_status: "unverified" }] : [];
      }
      if (statement.includes("FROM project_knowledge_usages u")) {
        return state.targetResolved
          ? [{ item_ref: randomUUID(), version_ref: randomUUID(), logical_key: "task/fixture", generation: "1", content_hash: "a".repeat(64) }]
          : [];
      }
      if (statement.includes("INTO job_event_rate_limits")) return [];
      if (statement.includes("FROM job_event_rate_limits")) {
        return [{ job_id: jobId, window_started_at: new Date(), progress_count: 0, standard_count: 0, terminal_count: 0 }];
      }
      if (statement.includes("UPDATE job_event_rate_limits")) return [];
      if (statement === "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))") {
        state.blobQueries.push(["lock", ...values]);
        return [];
      }
      if (statement === "SELECT 1 FROM shared_asset_blobs WHERE content_sha256 = ? AND gc_pending") {
        state.blobQueries.push(["check", ...values]);
        return [];
      }
      if (statement === "UPDATE shared_asset_blobs SET created_at = clock_timestamp() WHERE content_sha256 = ?") {
        state.blobQueries.push(["refresh", ...values]);
        return [];
      }
      if (statement.includes("INTO shared_asset_blobs")) {
        state.blobQueries.push(["register", values[0]]);
        state.inserts.push("shared_asset_blobs");
        return [];
      }
      if (statement.includes("SELECT COALESCE(MAX(job_seq),0)+1")) return [{ next: 1 }];
      if (statement.includes("INSERT INTO event_dedup")) { state.inserts.push("event_dedup"); return []; }
      if (statement.includes("INSERT INTO events")) { state.inserts.push("events"); return []; }
      if (statement.includes("INSERT INTO project_knowledge_receipts")) { state.inserts.push("project_knowledge_receipts"); return []; }
      throw new Error(`Unexpected fixture SQL: ${statement}`);
    });
    const fake = Object.assign(query, {
      begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(fake),
      json: (value: unknown) => value,
    });
    return fake as unknown as KnowledgeDb;
  };

  const baseItem = {
    kind: "skill" as const,
    title: "Reusable procedure",
    scope: "Known scope",
    content: "Validated observation",
    evidence_refs: [{ kind: "fact" as const, ref: validFactId }],
  };
  const baseContext: PlatformRuntimeHandlerContext = {
    jobId,
    projectId,
    canvasId,
    operationId: operation,
    input: { result: "suggestions", items: [baseItem] },
    eventId: randomUUID(),
    tokenId,
    idempotencyKey: randomUUID(),
  };

  const invoke = (
    state: FixtureState,
    ctxOverride: Partial<PlatformRuntimeHandlerContext> = {},
    origin: { attemptId: string | null | undefined; secrets: readonly string[] } = { attemptId, secrets: ["fixture-secret-value"] },
  ) => {
    const runtime = createKnowledgeRuntime({
      db: makeDb(state),
      governanceHash: "a".repeat(64),
      taskSuggestionContext: () => origin,
    });
    return runtime({ ...baseContext, ...ctxOverride });
  };

  const expectRejection = async (
    promise: Promise<unknown>,
    expected: {
      code: string;
      category: "permanent_failure" | "model_correctable";
      path?: string;
      actionMatch: RegExp;
      actionReject?: RegExp;
    },
  ) => {
    let body!: ReturnType<typeof controlRuntimeRejection>;
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof PlatformRuntimeHandlerError, String(error));
      assert.ok(error.rejection);
      assert.equal(error.rejection.errorCode, expected.code);
      assert.equal(error.rejection.category, expected.category);
      assert.equal(error.rejection.retryable, false);
      assert.equal(error.rejection.path, expected.path);
      body = controlRuntimeRejection({
        operation,
        code: error.rejection.errorCode,
        message: error.message,
        ...error.rejection,
      });
      assert.equal(body.error_code, expected.code);
      assert.equal(body.repair.category, expected.category);
      assert.equal(body.repair.path, expected.path);
      assert.match(body.repair.next_action ?? "", expected.actionMatch);
      if (expected.actionReject) assert.doesNotMatch(body.repair.next_action ?? "", expected.actionReject);
      return true;
    });
    return body;
  };

  // 1. 生命周期失效 -> KNOWLEDGE_JOB_INACTIVE (permanent_failure)
  await expectRejection(invoke(baseState(), {}, { attemptId: null, secrets: ["fixture-secret-value"] }), {
    code: "KNOWLEDGE_JOB_INACTIVE", category: "permanent_failure", actionMatch: /^Stop.*runtime is unavailable/i,
  });
  await expectRejection(invoke(baseState(), {}, { attemptId, secrets: [] }), {
    code: "KNOWLEDGE_JOB_INACTIVE", category: "permanent_failure", actionMatch: /^Stop.*runtime is unavailable/i,
  });
  await expectRejection(invoke(baseState(), { canvasId: null }), {
    code: "KNOWLEDGE_JOB_INACTIVE", category: "permanent_failure", actionMatch: /^Stop.*no active Canvas/i, actionReject: /Report the scope blocker/i,
  });
  for (const mutate of [
    (s: FixtureState) => { s.canvas = null; },
    (s: FixtureState) => { s.job = null; },
    (s: FixtureState) => { s.job!.status = "cancelled"; },
    (s: FixtureState) => { s.job!.lease_active = false; },
    (s: FixtureState) => { s.project = null; },
    (s: FixtureState) => { s.root = null; },
    (s: FixtureState) => { s.attempt = null; },
    (s: FixtureState) => { s.attempt!.id = otherAttemptId; },
    (s: FixtureState) => { s.attempt!.status = "interrupted"; },
    (s: FixtureState) => { s.attempt!.cancel_requested = true; },
    (s: FixtureState) => { s.token = null; },
    (s: FixtureState) => { s.token!.revoked_at = new Date().toISOString(); },
    (s: FixtureState) => { s.token!.not_expired = false; },
  ]) {
    const state = baseState();
    mutate(state);
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_JOB_INACTIVE", category: "permanent_failure", actionMatch: /^Stop.*optional suggestion/i,
      actionReject: /Report the scope blocker/i,
    });
  }

  // 2. 授权范围拒绝 -> KNOWLEDGE_SCOPE_DENIED (permanent_failure, 不把可选建议报成任务完成阻塞)
  for (const mutate of [
    (s: FixtureState) => { s.job!.agent_snapshot_json = { platform_tools: ["emit_fact"] }; },
    (s: FixtureState) => { s.token!.operation_ids = ["emit_fact"]; },
    (s: FixtureState) => { s.job!.type = "hub_reason"; },
    (s: FixtureState) => { s.job!.type = "report"; },
    (s: FixtureState) => { s.job!.is_governance = true; },
  ]) {
    const state = baseState();
    mutate(state);
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_SCOPE_DENIED",
      category: "permanent_failure",
      actionMatch: /^Stop this optional suggestion.*continue normal task completion/i,
      actionReject: /Report the scope blocker/i,
    });
    assert.deepEqual(state.locks, ["canvases", "jobs", "job_capability_tokens", "job_attempts"], "锁序必须保持不变");
  }

  // 3. 冻结快照摘要漂移（仍含 operation 但与 token 绑定摘要不一致）-> KNOWLEDGE_SNAPSHOT_INVALID
  {
    const state = baseState();
    state.token!.snapshot_sha256 = "0".repeat(64);
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_SNAPSHOT_INVALID", category: "permanent_failure", actionMatch: /^Stop.*frozen snapshot/i,
    });
  }

  // 4. 幂等键缺失 / 冲突 / 当前 Attempt 已接受后换新 key 重复提交
  await expectRejection(invoke(baseState(), { idempotencyKey: null }), {
    code: "KNOWLEDGE_IDEMPOTENCY_REQUIRED", category: "model_correctable", path: "idempotency_key",
    actionMatch: /Idempotency-Key.*continue normal task completion/i,
  });
  {
    const state = baseState();
    state.prior = { operation, input_digest: controlInputDigest(baseContext.input), attempt_id: otherAttemptId, result_json: {} };
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_IDEMPOTENCY_CONFLICT", category: "permanent_failure", path: "idempotency_key",
      actionMatch: /^Stop.*prior Attempt.*does not block normal task completion/i,
      actionReject: /submit with a new Idempotency-Key/i,
    });
  }
  {
    const state = baseState();
    state.prior = { operation, input_digest: "f".repeat(64), attempt_id: attemptId, result_json: {} };
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_IDEMPOTENCY_CONFLICT", category: "permanent_failure", path: "idempotency_key",
      actionMatch: /^Stop.*different knowledge submission.*does not block normal task completion/i,
    });
  }
  {
    const state = baseState();
    state.controlReceipt = { operation: "mark_job_done" };
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_IDEMPOTENCY_CONFLICT", category: "permanent_failure", path: "idempotency_key",
      actionMatch: /^Stop.*another control operation.*does not block normal task completion/i,
    });
  }
  {
    const state = baseState();
    state.existingAttemptReceipt = { id: randomUUID() };
    await expectRejection(invoke(state), {
      code: "KNOWLEDGE_SUGGESTION_ALREADY_ACCEPTED",
      category: "permanent_failure",
      actionMatch: /^Stop duplicate.*accepted suggestion receipt.*Preserve the original receipt.*continue normal task completion/i,
      actionReject: /submit with a new Idempotency-Key/i,
    });
  }

  // 5. 凭据命中 & 修订目标不可用
  {
    const secretBody = await expectRejection(invoke(baseState(), {
      input: { result: "suggestions", items: [{ ...baseItem, content: "leak fixture-secret-value here" }] },
    }), {
      code: "KNOWLEDGE_SUGGESTION_SECRET", category: "model_correctable", path: "items.0.content",
      actionMatch: /Remove credential.*new Idempotency-Key.*continue normal task completion/i,
    });
    assert.ok(!JSON.stringify(secretBody).includes("fixture-secret-value"), "凭据原文不得回显到拒绝反馈");
  }
  {
    const state = baseState();
    await expectRejection(invoke(state, {
      input: { result: "suggestions", items: [{ ...baseItem, target: { usage_ref: targetUsageRef } }] },
    }), {
      code: "KNOWLEDGE_REVOKED", category: "permanent_failure", path: "items.0.target",
      actionMatch: /^Stop targeting this version.*continue normal task completion/i,
    });
  }

  // 6. 证据引用越界 -> 精确字段路径可修正反馈 -> 修正后换新 key 成功接受（完整闭环）
  const blobs = new Map<string, Buffer>();
  setSharedAssetBlobStoreForTests({
    kind: "fs",
    put: async (key, bytes) => { blobs.set(key, Buffer.from(bytes)); },
    exists: async (key) => blobs.has(key),
    get: async (key) => blobs.get(key)!,
    materializeLocal: async () => { throw new Error("unused"); },
  });
  try {
    const state = baseState();
    const evidenceBody = await expectRejection(invoke(state, {
      input: {
        result: "suggestions",
        items: [{
          ...baseItem,
          evidence_refs: [{ kind: "fact", ref: validFactId }, { kind: "fact", ref: foreignFactId }],
        }],
      },
    }), {
      code: "KNOWLEDGE_SUGGESTION_EVIDENCE_UNAVAILABLE",
      category: "model_correctable",
      path: "items.0.evidence_refs.1",
      actionMatch: /emit_fact knowledge_source_refs.*new Idempotency-Key.*continue normal task completion/i,
    });
    assert.ok(!JSON.stringify(evidenceBody).includes(foreignFactId), "越界引用 UUID 不得回显");
    assert.equal(state.inserts.length, 0, "被拒提交不得写入事件或回执");
    assert.deepEqual(state.blobQueries, [], "证据越界时不得操作 Blob");

    // 按反馈修正为本 Attempt 合法 Fact 引用并换新 key 重新提交 -> 接受
    const accepted = await invoke(state, {
      idempotencyKey: randomUUID(),
      input: { result: "suggestions", items: [baseItem] },
    });
    assert.equal(accepted?.accepted, true);
    assert.equal(accepted?.operation, operation);
    assert.equal(accepted?.receipt_status, "settled");
    assert.equal(blobs.size, 1);
    const [content] = blobs.values();
    assert.ok(content);
    const hash = sha256(content);
    const lock = ["lock", `shared-asset-blob:${hash}`];
    assert.deepEqual(state.blobQueries, [
      lock, ["check", hash], ["refresh", hash],
      lock, ["check", hash], ["register", hash],
    ], "准备和登记必须分别持锁检查同一摘要，确认未回收后才续期或登记");
    assert.deepEqual(state.inserts, ["shared_asset_blobs", "event_dedup", "events", "project_knowledge_receipts"]);
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1917 shouldEmitKnowledgeSourceRefs, hash helpers, error paths, storage corruption, and no-leak denials", async () => {
  const { setSharedAssetBlobStoreForTests } = await import("../../blob-store/index.js");

  // 1. shouldEmitKnowledgeSourceRefs gates emit_fact knowledge_source_refs on all three consumers.
  assert.equal(shouldEmitKnowledgeSourceRefs(["emit_fact", "mark_job_done"]), false);
  assert.equal(shouldEmitKnowledgeSourceRefs(["emit_fact", "submit_task_knowledge_suggestion"]), true);
  assert.equal(shouldEmitKnowledgeSourceRefs(["emit_fact", "record_knowledge_feedback"]), true);
  assert.equal(shouldEmitKnowledgeSourceRefs(["emit_fact", "request_project_knowledge"]), true);

  // 2. readTaskSuggestionFactRefs emits exact content_hash matching computeFactSourceHash / computeEvidenceSourceHash.
  const jobId = randomUUID();
  const projectId = randomUUID();
  const canvasId = randomUUID();
  const attemptId = randomUUID();
  const eventId = randomUUID();
  const artifactId = randomUUID();
  const factId = randomUUID();
  const evidenceId = randomUUID();
  const factRow = {
    artifact_id: artifactId,
    node_id: factId,
    body_json: { observation: "verified check" },
    verification_status: "unverified",
  };
  const evidenceRow = {
    id: evidenceId,
    statement: "Command output confirmed behavior",
    payload_json: { exit_code: 0 },
    sha256: "b".repeat(64),
  };
  const expectedFactHash = computeFactSourceHash({ id: factRow.node_id, body_json: factRow.body_json, verification_status: factRow.verification_status });
  const expectedEvidenceHash = computeEvidenceSourceHash(evidenceRow);

  const refsDb = (async (parts: TemplateStringsArray) => {
    const query = parts.join("?");
    if (query.includes("FROM artifacts a")) return [factRow];
    if (query.includes("FROM artifact_evidence ae")) return [evidenceRow];
    return [];
  }) as unknown as KnowledgeDb;
  const emitted = await readTaskSuggestionFactRefs(refsDb, { jobId, projectId, canvasId, attemptId, eventId });
  assert.deepEqual(emitted, {
    knowledge_source_refs: [
      { kind: "fact", ref: factId, content_hash: expectedFactHash },
      { kind: "evidence", ref: evidenceId, content_hash: expectedEvidenceHash },
    ],
  });
  const missingDb = (async () => []) as unknown as KnowledgeDb;
  assert.equal(await readTaskSuggestionFactRefs(missingDb, { jobId, projectId, canvasId, attemptId, eventId }), undefined);

  // 3. resolveKnowledgeSource & recheckKnowledgeSources error paths and zero-leak boundaries.
  const actor = { jobId, projectId, attemptId, canvasId, snapshot: {} };
  const blobs = new Map<string, Buffer>();
  setSharedAssetBlobStoreForTests({
    kind: "fs",
    put: async (uri, bytes) => { blobs.set(uri, Buffer.from(bytes)); },
    exists: async (uri) => blobs.has(uri),
    get: async (uri) => blobs.get(uri)!,
    materializeLocal: async () => { throw new Error("unused"); },
  });
  try {
    const corruptedAssetId = randomUUID();
    const resolveDb = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const query = parts.join("?");
      if (query.includes("FROM canvas_nodes")) {
        return values[0] === factId
          ? [{ id: factId, body_json: factRow.body_json, verification_status: factRow.verification_status }]
          : [];
      }
      if (query.includes("FROM artifact_evidence")) {
        return values[0] === evidenceId ? [evidenceRow] : [];
      }
      if (query.includes("FROM shared_asset_versions")) {
        return values.includes(corruptedAssetId)
          ? [{ content_sha256: "c".repeat(64), bytes: 4, blob_uri: "asset://corrupted" }]
          : [];
      }
      return [];
    }) as unknown as KnowledgeDb;

    // 2nd ref hash mismatch in record_knowledge_feedback -> evidence_refs[1].content_hash (never leaks expected hash)
    const staleHash = "0".repeat(64);
    await assert.rejects(
      resolveKnowledgeSource(resolveDb, actor, { kind: "fact", ref: factId, content_hash: staleHash }, { fieldName: "evidence_refs", index: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_HASH_MISMATCH");
        assert.equal(err.category, "model_correctable");
        assert.equal(err.path, "evidence_refs[1].content_hash");
        assert.equal(err.message.includes(expectedFactHash), false);
        return true;
      },
    );

    // request_project_knowledge ref mismatch -> source_refs[2].content_hash
    await assert.rejects(
      resolveKnowledgeSource(resolveDb, actor, { kind: "evidence", ref: evidenceId, content_hash: staleHash }, { fieldName: "source_refs", index: 2 }),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_HASH_MISMATCH");
        assert.equal(err.category, "model_correctable");
        assert.equal(err.path, "source_refs[2].content_hash");
        assert.equal(err.message.includes(expectedEvidenceHash), false);
        return true;
      },
    );

    // Valid ref from emit_fact.knowledge_source_refs succeeds verbatim
    const resolvedFact = await resolveKnowledgeSource(
      resolveDb,
      actor,
      emitted!.knowledge_source_refs[0]!,
      { fieldName: "evidence_refs", index: 0 },
    );
    assert.equal(resolvedFact.content_hash, expectedFactHash);

    // Foreign scope denial -> KNOWLEDGE_SCOPE_DENIED at itemPath, zero leak
    const foreignFactId = randomUUID();
    await assert.rejects(
      resolveKnowledgeSource(resolveDb, actor, { kind: "fact", ref: foreignFactId, content_hash: staleHash }, { fieldName: "evidence_refs", index: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_SCOPE_DENIED");
        assert.equal(err.category, "permanent_failure");
        assert.equal(err.path, "evidence_refs[1]");
        assert.equal(err.message.includes(foreignFactId), false);
        assert.equal(err.message.includes(expectedFactHash), false);
        return true;
      },
    );

    // Storage corruption -> KNOWLEDGE_STORAGE_CORRUPTED, permanent_failure at itemPath
    blobs.set("asset://corrupted", Buffer.from("bad!"));
    await assert.rejects(
      resolveKnowledgeSource(resolveDb, actor, { kind: "asset", ref: corruptedAssetId, content_hash: "c".repeat(64) }, { fieldName: "evidence_refs", index: 0 }),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_STORAGE_CORRUPTED");
        assert.equal(err.category, "permanent_failure");
        assert.equal(err.path, "evidence_refs[0]");
        return true;
      },
    );

    // Non-UUID workspace path ref is rejected before hitting DB (never triggers PG 22P02 / 500 HANDLER_FAILED)
    const parsedBadFeedback = RecordKnowledgeFeedbackPayload.safeParse({
      usage_ref: randomUUID(),
      outcome: "success",
      next_action: "reuse",
      reason: "verified locally",
      evidence_refs: [{ kind: "evidence", ref: "evidence/qst-up-1.json", content_hash: staleHash }],
    });
    assert.equal(parsedBadFeedback.success, false);
    assert.deepEqual(parsedBadFeedback.error.issues[0]?.path, ["evidence_refs", 0, "ref"]);

    let dbCalledForInvalidRef = false;
    const guardDb = (async () => {
      dbCalledForInvalidRef = true;
      return [];
    }) as unknown as KnowledgeDb;
    await assert.rejects(
      resolveKnowledgeSource(
        guardDb,
        actor,
        { kind: "evidence", ref: "evidence/qst-up-1.json", content_hash: staleHash },
        { fieldName: "evidence_refs", index: 0 },
      ),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_SOURCE_REF_INVALID");
        assert.equal(err.category, "model_correctable");
        assert.equal(err.path, "evidence_refs[0].ref");
        return true;
      },
    );
    await assert.rejects(
      recheckKnowledgeSources(
        guardDb,
        actor,
        [{ kind: "evidence", ref: "evidence/qst-up-1.json", content_hash: staleHash }],
        { fieldName: "evidence_refs" },
      ),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_SOURCE_REF_INVALID");
        assert.equal(err.category, "model_correctable");
        assert.equal(err.path, "evidence_refs[0].ref");
        return true;
      },
    );
    assert.equal(dbCalledForInvalidRef, false);

    // recheckKnowledgeSources distinguishes scope denial vs hash mismatch with exact index
    await assert.rejects(
      recheckKnowledgeSources(
        resolveDb,
        actor,
        [
          { kind: "fact", ref: factId, content_hash: expectedFactHash },
          { kind: "evidence", ref: evidenceId, content_hash: staleHash },
        ],
        { fieldName: "evidence_refs" },
      ),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_HASH_MISMATCH");
        assert.equal(err.path, "evidence_refs[1].content_hash");
        return true;
      },
    );
    await assert.rejects(
      recheckKnowledgeSources(
        resolveDb,
        actor,
        [
          { kind: "fact", ref: factId, content_hash: expectedFactHash },
          { kind: "fact", ref: foreignFactId, content_hash: staleHash },
        ],
        { fieldName: "source_refs" },
      ),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeOperationError);
        assert.equal(err.error_code, "KNOWLEDGE_SCOPE_DENIED");
        assert.equal(err.path, "source_refs[1]");
        return true;
      },
    );
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }

  // 4. feedback-hint and emit_fact agent-note guide exact ref reuse and no-evidence skip
  const hint = buildKnowledgeFeedbackHint(randomUUID(), ["record_knowledge_feedback"]);
  assert.ok(hint);
  assert.match(hint.note, /emit_fact\.knowledge_source_refs/);
  assert.match(hint.note, /\{kind, ref, content_hash\}/);
  assert.match(hint.note, /no verifiable evidence exists.*skip/i);

  const note = buildAgentOperationNote({
    operationId: "emit_fact",
    statusCode: 200,
    body: { accepted: true, knowledge_source_refs: emitted!.knowledge_source_refs },
    allowedOperationIds: ["emit_fact", "record_knowledge_feedback", "request_project_knowledge", "submit_task_knowledge_suggestion", "mark_job_done"],
  });
  assert.match(note, /record_knowledge_feedback.*\{kind,ref,content_hash\}.*evidence_refs/);
  assert.match(note, /无证据或效果不明则跳过/);
  assert.match(note, /request_project_knowledge.*\{kind,ref,content_hash\}.*source_refs/);
  assert.match(note, /submit_task_knowledge_suggestion.*不要附带 content_hash/);
});

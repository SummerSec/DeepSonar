import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import postgres from "postgres";
import type { HumanPayload as HumanPayloadType } from "@deepsonar/shared-types";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
type InjectResponse = { statusCode: number; payload: string; json(): any };

if (!testDatabaseUrl) {
  test("Platform API integration requires TEST_DATABASE_URL", {
    skip: "TEST_DATABASE_URL 未设置",
  }, () => {});
} else {
  test("Job capability token 驱动 Platform API 完成闭环并保持幂等", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_platform_api_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const jobId = randomUUID();
    const operations = ["emit_progress", "emit_fact", "emit_finding", "submit_hub_decision", "mark_job_done", "request_human", "submit_task_knowledge_suggestion"];

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.AGENT_MODE = "fake";

      const [{ default: Fastify }, dbModule, platformApi] = await Promise.all([
        import("fastify"),
        import("../../db.js"),
        import("./index.js"),
      ]);
      const { sql, migrate } = dbModule;
      const {
        clearPlatformApiIdempotencyCache,
        activateProvisionedJobCapabilityTokens,
        mintJobCapabilityToken,
        registerPlatformControlRoutes,
        registerRuntimeHandler,
        unregisterRuntimeHandler,
        PlatformRuntimeHandlerError,
      } = platformApi;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      app.post("/management-json", async () => ({ accepted: true }));
      registerPlatformControlRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const snapshot = { name: "audit", platform_tools: operations };
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'Platform API 集成测试')`;
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'Platform API 集成测试')`;
      await sql`
        INSERT INTO jobs (
          id, project_id, canvas_id, type, status, agent_snapshot_json,
          started_at, timeout_sec, lease_expires_at
        ) VALUES (
          ${jobId}, ${projectId}, ${canvasId}, 'audit', 'provisioning', ${sql.json(snapshot)},
          now(), 3600, now() + interval '1 hour'
        )`;

      const { createAttempt } = await import("../job-attempt/application.js");
      await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
      const grant = await mintJobCapabilityToken(jobId);
      const auth = { authorization: `Bearer ${grant.token}` };
      const base = `/control/v1/jobs/${jobId}`;
      const beforeRunning = await app.inject({ method: "GET", url: `${base}/agent/capabilities_list`, headers: auth });
      assert.equal(beforeRunning.statusCode, 409, beforeRunning.payload);
      assert.equal(beforeRunning.json().error_code, "CAPABILITY_JOB_NOT_ACTIVE");
      assert.equal(typeof beforeRunning.json().note, "string");
      assert.ok(beforeRunning.json().note.length > 0);
      await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${jobId}`;
      assert.equal(await activateProvisionedJobCapabilityTokens(jobId), 1);
      const { readTaskSuggestionFactRefs } = await import("../project-knowledge/runtime.js");
      const [{ id: attemptId }] = await sql<{ id: string }[]>`SELECT id FROM job_attempts WHERE job_id=${jobId}`;
      const calls: Array<{ operationId: string; eventId: string; input: unknown }> = [];
      const handler = async (context: { operationId: string; eventId: string; input: unknown; completionPhase?: string }) => {
        if (context.completionPhase === "prepare") return { completion_prepared: true };
        calls.push(context);
        const refs = context.operationId === "emit_fact"
          ? await readTaskSuggestionFactRefs(sql, { jobId, projectId, canvasId, attemptId, eventId: context.eventId })
          : undefined;
        return { accepted: true, operation_id: context.operationId, event_id: context.eventId, ...refs };
      };
      registerRuntimeHandler(jobId, handler, operations);

      const capabilities = await app.inject({ method: "GET", url: `${base}/agent/capabilities_list`, headers: auth });
      assert.equal(capabilities.statusCode, 200, capabilities.payload);
      const projection = capabilities.json();
      assert.equal(typeof projection.note, "string");
      assert.ok(projection.note.length > 0);
      assert.deepEqual(projection.operation_ids, operations);
      assert.equal(projection.operations.length, operations.length);
      for (const operation of projection.operations) {
        assert.equal(operation.input_schema.type, "object");
      }
      assert.equal("token" in projection, false);
      const auditDoneCap = projection.operations.find((op: { operation_id: string }) => op.operation_id === "mark_job_done");
      assert.ok(auditDoneCap);
      assert.deepEqual(Object.keys(auditDoneCap.input_schema.properties), ["summary"]);
      assert.deepEqual(auditDoneCap.input_schema.required, ["summary"]);
      assert.equal(auditDoneCap.input_schema.additionalProperties, false);
      assert.doesNotMatch(String(auditDoneCap.description), /optional verification verdict/i);

      const auditOpenApi = await app.inject({ method: "GET", url: `${base}/openapi.json`, headers: auth });
      assert.equal(auditOpenApi.statusCode, 200, auditOpenApi.payload);
      const auditOpenApiBody = auditOpenApi.json();
      assert.equal(typeof auditOpenApiBody["x-deepsonar-note"], "string");
      assert.ok(auditOpenApiBody["x-deepsonar-note"].length > 0);
      const factResponses = auditOpenApiBody.paths["/control/v1/jobs/{jobId}/operations/emit_fact"].post.responses;
      assert.match(factResponses["503"].description, /DATABASE_CONFLICT_EXHAUSTED.*transient_retryable.*Idempotency-Key/);
      const auditDoneOpenApiSchema = auditOpenApiBody.paths["/control/v1/jobs/{jobId}/operations/mark_job_done"].post.requestBody.content["application/json"].schema;
      assert.deepEqual(Object.keys(auditDoneOpenApiSchema.properties), ["summary"]);
      assert.deepEqual(Object.keys(auditOpenApiBody.components.schemas.mark_job_done.properties), ["summary"]);
      assert.equal(auditDoneOpenApiSchema.additionalProperties, false);

      const auditDoneDescribe = await app.inject({ method: "GET", url: `${base}/operations/mark_job_done`, headers: auth });
      assert.equal(auditDoneDescribe.statusCode, 200, auditDoneDescribe.payload);
      assert.equal(typeof auditDoneDescribe.json().note, "string");
      assert.ok(auditDoneDescribe.json().note.length > 0);
      assert.deepEqual(Object.keys(auditDoneDescribe.json().input_schema.properties), ["summary"]);
      assert.equal(auditDoneDescribe.json().input_schema.additionalProperties, false);

      // Verify Job must retain verdict (required) and missing_evidence (rework-only non-empty) across all discovery endpoints.
      const verifyJobId = randomUUID();
      await sql`
        INSERT INTO jobs (
          id, project_id, canvas_id, type, status, agent_snapshot_json,
          started_at, timeout_sec, lease_expires_at
        ) VALUES (
          ${verifyJobId}, ${projectId}, ${canvasId}, 'verify_finding', 'running',
          ${sql.json({ name: "verify", platform_tools: ["emit_progress", "mark_job_done"] })},
          now(), 3600, now() + interval '1 hour'
        )`;
      const verifyGrant = await mintJobCapabilityToken(verifyJobId);
      const verifyAuth = { authorization: `Bearer ${verifyGrant.token}` };
      const verifyBase = `/control/v1/jobs/${verifyJobId}`;
      const verifyCaps = await app.inject({ method: "GET", url: `${verifyBase}/agent/capabilities_list`, headers: verifyAuth });
      assert.equal(verifyCaps.statusCode, 200, verifyCaps.payload);
      const verifyDoneCap = verifyCaps.json().operations.find((op: { operation_id: string }) => op.operation_id === "mark_job_done");
      assert.deepEqual(Object.keys(verifyDoneCap.input_schema.properties).sort(), ["category", "missing_evidence", "single_decision", "summary", "verdict"]);
      assert.deepEqual(verifyDoneCap.input_schema.required, ["summary", "verdict"]);
      assert.equal(verifyDoneCap.input_schema.properties.missing_evidence.minItems, 1);
      assert.equal(verifyDoneCap.input_schema.additionalProperties, false);

      const verifyOpenApi = await app.inject({ method: "GET", url: `${verifyBase}/openapi.json`, headers: verifyAuth });
      assert.equal(verifyOpenApi.statusCode, 200, verifyOpenApi.payload);
      const verifyOpenApiBody = verifyOpenApi.json();
      const verifyDoneOpenApiSchema = verifyOpenApiBody.paths["/control/v1/jobs/{jobId}/operations/mark_job_done"].post.requestBody.content["application/json"].schema;
      assert.deepEqual(Object.keys(verifyDoneOpenApiSchema.properties).sort(), ["category", "missing_evidence", "single_decision", "summary", "verdict"]);
      assert.deepEqual(verifyDoneOpenApiSchema.required, ["summary", "verdict"]);
      assert.deepEqual(verifyOpenApiBody.components.schemas.mark_job_done.required, ["summary", "verdict"]);

      const verifyDoneDescribe = await app.inject({ method: "GET", url: `${verifyBase}/operations/mark_job_done`, headers: verifyAuth });
      assert.equal(verifyDoneDescribe.statusCode, 200, verifyDoneDescribe.payload);
      assert.deepEqual(Object.keys(verifyDoneDescribe.json().input_schema.properties).sort(), ["category", "missing_evidence", "single_decision", "summary", "verdict"]);
      assert.deepEqual(verifyDoneDescribe.json().input_schema.required, ["summary", "verdict"]);

      let completionRevision = 0;
      const invoke = (operationId: string, key: string, payload: unknown) => app.inject({
        method: "POST",
        url: `${base}/operations/${operationId}`,
        headers: { ...auth, "idempotency-key": key, ...(operationId === "mark_job_done" ? { "x-deepsonar-proposal-revision": String(completionRevision++) } : {}) },
        payload,
      } as never) as unknown as Promise<InjectResponse>;
      const oversizedDone = await invoke("mark_job_done", randomUUID(), {
        summary: `${"界".repeat(2730)}ab界`,
      });
      assert.equal(oversizedDone.statusCode, 422, oversizedDone.payload);
      const oversizedBody = oversizedDone.json();
      assert.equal(oversizedBody.accepted, false);
      assert.equal(oversizedBody.error_code, "invalid_done");
      assert.equal(oversizedBody.retryable, true);
      assert.equal(oversizedBody.path, "summary");
      assert.notEqual(oversizedBody.error, "Platform operation was rejected");
      assert.equal(oversizedBody.repair.category, "model_correctable");
      assert.equal(oversizedBody.repair.operation, "mark_job_done");
      assert.deepEqual(oversizedBody.repair.expected, { kind: "utf8_bytes_max", max: 8192 });
      assert.equal(oversizedBody.repair.observed_shape.type, "string");
      assert.ok(oversizedBody.repair.observed_shape.utf8_bytes > 8192);
      assert.match(String(oversizedBody.repair.next_action), /Idempotency-Key/);
      assert.equal(oversizedBody.note, oversizedBody.repair.next_action);
      assert.equal(JSON.stringify(oversizedBody).includes("界".repeat(8)), false);
      assert.equal(calls.length, 0, "oversized done must be rejected before the runtime handler");
      const [stillRunning] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${jobId}`;
      assert.equal(stillRunning?.status, "running");
      for (const [operation, payload, errorCode] of [
        ["emit_progress", { message: "" }, "invalid_progress"],
        ["emit_fact", { title: "missing description" }, "invalid_payload"],
        ["emit_finding", { title: "short", summary: "short" }, "invalid_payload"],
        ["submit_hub_decision", {}, "invalid_payload"],
        ["request_human", {
          reason: "missing subject",
          guidance: {
            question: "Which concrete decision is needed for this request?",
            required_action: "Review the scoped request and select an available outcome.",
            reply_instructions: "Reply with the selected outcome and its subject reference.",
            after_reply: "The Scheduler rechecks the original scope; a reply does not grant access or complete the Job.",
          },
        }, "invalid_human"],
      ] as const) {
        const rejected = await invoke(operation, randomUUID(), payload);
        assert.equal(rejected.statusCode, 422, rejected.payload);
        assert.equal(rejected.json().accepted, false);
        assert.equal(rejected.json().error_code, errorCode);
        assert.equal(rejected.json().retryable, true);
      }
      const suggestionOperation = "submit_task_knowledge_suggestion";
      const rawMarker = "fixture-private-value";
      const rejectedSuggestion = await invoke(suggestionOperation, randomUUID(), { result: "no_new", items: [], [rawMarker]: rawMarker });
      assert.equal(rejectedSuggestion.statusCode, 422, rejectedSuggestion.payload);
      assert.equal(rejectedSuggestion.json().repair.operation, suggestionOperation);
      assert.ok(!rejectedSuggestion.payload.includes(rawMarker));
      assert.ok(!calls.some(call => call.operationId === suggestionOperation));
      const noNew = { result: "no_new", items: [] };
      const acceptedSuggestion = await invoke(suggestionOperation, randomUUID(), noNew);
      assert.equal(acceptedSuggestion.statusCode, 200, acceptedSuggestion.payload);
      assert.deepEqual(calls.find(call => call.operationId === suggestionOperation)?.input, noNew);

      const factKey = randomUUID();
      const fact = {
        title: "控制 API 事实",
        description: "通过真实 Job token 和 HTTP 路由提交的集成测试事实。",
      };
      const { DatabaseConflictExhaustedError } = await import("../../db-conflict-retry.js");
      const { assertSemanticEventPayloadSize, createEventIngestionApplication } = await import("../event-ingestion/application.js");
      const { recordConsecutiveHandlerFailure } = await import("./registry.js");
      await t.test("#2075 操作请求先受 4 MiB 限制，语义事件仍受 256 KiB 限制，修正后可继续提交", async () => {
        const { ControlInputError } = await import("../../control-input.js");
        const { controlInputRuntimeRejection } = await import("../../executor-real.js");
        const { RepairFeedback } = await import("@deepsonar/shared-types");
        const largeFact = (chars: number) => ({ ...fact, artifact: { extensions: { sample: { data: "界".repeat(chars) } } } });
        const attempts: string[] = [];
        registerRuntimeHandler(jobId, ({ input, eventId }) => {
          attempts.push(eventId);
          try {
            assertSemanticEventPayloadSize("fact", input);
          } catch (error) {
            if (error instanceof ControlInputError) throw controlInputRuntimeRejection(error);
            throw error;
          }
          return { accepted: true };
        }, ["emit_fact"]);
        try {
          const middle = largeFact(512 * 1024);
          const management = await app.inject({ method: "POST", url: "/management-json", payload: middle });
          assert.equal(management.statusCode, 413);
          assert.equal(management.json().code, "FST_ERR_CTP_BODY_TOO_LARGE");

          const boundary = await app.inject({
            method: "POST", url: `${base}/operations/emit_fact`, headers: { "content-type": "application/json" },
            payload: "{}".padEnd(4 * 1024 * 1024),
          });
          assert.equal(boundary.statusCode, 401, "恰好 4 MiB 的请求应进入鉴权");
          const oversizedKey = randomUUID();
          const semanticKey = randomUUID();
          assert.equal(recordConsecutiveHandlerFailure(jobId, "emit_fact"), 1);
          for (const [key, payload, status, code, max] of [
            [oversizedKey, largeFact(1_470_000), 413, "CONTROL_BODY_TOO_LARGE", 4 * 1024 * 1024],
            [semanticKey, middle, 422, "invalid_payload", 256 * 1024],
          ] as const) {
            const rejected = await invoke("emit_fact", key, payload);
            assert.equal(rejected.statusCode, status, rejected.payload);
            const body = rejected.json();
            assert.equal(body.accepted, false);
            assert.equal(body.error_code, code);
            if (status === 413) assert.equal(body.retryable, false);
            const repair = RepairFeedback.parse(body.repair);
            assert.equal(repair.category, "model_correctable");
            assert.equal(repair.code, code);
            assert.equal(repair.operation, "emit_fact");
            assert.deepEqual(repair.expected, { kind: "utf8_bytes_max", max });
            assert.ok(repair.next_action);
            assert.match(repair.next_action, /缩短.*payload_file.*拆分事件.*新的 Idempotency-Key/);
            assert.equal(body.note, repair.next_action);
            assert.equal(rejected.payload.includes(grant.token), false);
            assert.doesNotMatch(rejected.payload, /FST_ERR|stack|Bearer|界{8}/i);
          }
          assert.deepEqual(attempts, [semanticKey]);
          assert.equal(recordConsecutiveHandlerFailure(jobId, "emit_fact"), 2, "超限拒绝既不累计也不清空连续失败");
          const correctedKey = randomUUID();
          for (const key of [correctedKey, oversizedKey]) {
            const accepted = await invoke("emit_fact", key, fact);
            assert.equal(accepted.statusCode, 200, accepted.payload);
            assert.equal(accepted.json().accepted, true);
          }
          assert.deepEqual(attempts, [semanticKey, correctedKey, oversizedKey]);
          assert.match(factResponses["413"].description, /CONTROL_BODY_TOO_LARGE.*model_correctable.*Idempotency-Key/);
        } finally {
          unregisterRuntimeHandler(jobId);
          registerRuntimeHandler(jobId, handler, operations);
        }
      });
      const assertConflict = (response: InjectResponse, key: string) => {
        assert.equal(response.statusCode, 503, response.payload);
        const body = response.json();
        assert.equal(body.error_code, "DATABASE_CONFLICT_EXHAUSTED");
        assert.equal(body.accepted, false);
        assert.equal(body.retryable, true);
        assert.equal(body.repair.category, "transient_retryable");
        assert.equal(body.repair.code, body.error_code);
        assert.equal(body.repair.idempotency_key, key);
        assert.match(body.error, /事务.*回滚.*未产生外部副作用/);
        assert.match(body.repair.next_action, /原 Idempotency-Key.*重试/);
        assert.equal(body.note, body.repair.next_action);
        assert.doesNotMatch(response.payload, /unknown_external_effect|效果未知|private-conflict/);
      };
      for (const [operation, input] of [
        ["emit_fact", fact],
        ["submit_hub_decision", { complete: { from: [], description: "本次任务已完成全部检查。" } }],
      ] as const) {
        await t.test(`#2066 ${operation} 事务冲突不累计故障，同键重试成功后才缓存`, async () => {
          const key = randomUUID();
          let attempts = 0;
          const ingestion = createEventIngestionApplication(sql, async () => {
            // 事件与去重行已插入；在同一事务的副作用阶段模拟锁冲突。
            if (attempts <= 3) throw Object.assign(new Error("private-conflict"), { code: "40P01" });
          }, { conflictSleep: async () => {} });
          registerRuntimeHandler(jobId, async ({ eventId }) => {
            if (eventId !== key) {
              const unknown = Object.assign(new Error("内部异常"), { code: "DATABASE_CONFLICT_EXHAUSTED" });
              unknown.cause = unknown;
              throw unknown;
            }
            attempts++;
            if (operation === "emit_fact") {
              await ingestion.ingestEvent(jobId, { v: 1, event_id: eventId, type: "fact", payload: { ...fact, intent_node_id: null } });
            } else if (attempts <= 3) {
              const conflict = new DatabaseConflictExhaustedError(3, { code: "55P03" });
              throw new PlatformRuntimeHandlerError("HANDLER_FAILED", "private-conflict", undefined, {
                cause: new Error("预检失败", { cause: conflict }),
              });
            }
            return { accepted: true };
          }, [operation]);
          try {
            for (let i = 0; i < 3; i++) assertConflict(await invoke(operation, key, input), key);
            assert.equal(attempts, 3);
            const pending = await sql`SELECT event_id FROM event_dedup WHERE job_id=${jobId} AND event_id=${key}`;
            assert.equal(pending.length, 0);
            const unknown = await invoke(operation, randomUUID(), input);
            assert.equal(unknown.statusCode, 500, unknown.payload);
            assert.equal(unknown.json().error_code, "HANDLER_FAILED");
            assert.equal(unknown.json().repair.category, "unknown_external_effect");
            assert.equal(unknown.json().retryable, false);
            assert.equal(recordConsecutiveHandlerFailure(jobId, operation), 2, "仅未知异常计入一次，探针计入第二次");
            for (let i = 0; i < 2; i++) {
              const accepted = await invoke(operation, key, input);
              assert.equal(accepted.statusCode, 200, accepted.payload);
              assert.equal(accepted.json().accepted, true);
            }
            assert.equal(attempts, 4);
            if (operation === "emit_fact") {
              const events = await sql`SELECT id FROM events WHERE job_id=${jobId} AND event_id=${key}`;
              assert.equal(events.length, 1);
            }
          } finally {
            unregisterRuntimeHandler(jobId);
            registerRuntimeHandler(jobId, handler, operations);
          }
        });
      }
      await t.test("#2066 完成预检冲突不占用幂等键或消耗提案版本", async () => {
        const key = randomUUID();
        registerRuntimeHandler(jobId, () => { throw new DatabaseConflictExhaustedError(3, { code: "40001" }); }, ["mark_job_done"]);
        try {
          const response = await app.inject({ method: "POST", url: `${base}/operations/mark_job_done`,
            headers: { ...auth, "idempotency-key": key, "x-deepsonar-proposal-revision": String(completionRevision) },
            payload: { summary: "完成提案冲突测试" } });
          assertConflict(response, key);
          // 完成提案同键重试不读进程缓存；用另一操作验证失败后确实释放了预留。
          registerRuntimeHandler(jobId, () => ({ accepted: true }), ["emit_progress"]);
          const progress = await invoke("emit_progress", key, { message: "检查幂等键预留" });
          assert.equal(progress.statusCode, 200, progress.payload);
        } finally {
          unregisterRuntimeHandler(jobId);
          registerRuntimeHandler(jobId, handler, operations);
        }
      });
      const factId = randomUUID();
      const evidenceId = randomUUID();
      await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,verification_status)
        VALUES(${factId},${canvasId},${jobId},'fact','Published fact','unverified')`;
      await sql`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type)
        SELECT ${jobId}::uuid,${factKey}::text,COALESCE(MAX(job_seq),0)+1,${attemptId}::uuid,'fact'
        FROM events WHERE job_id=${jobId}`;
      const [{ id: artifactId }] = await sql<{ id: string }[]>`INSERT INTO artifacts(project_id,canvas_id,job_id,node_id,artifact_key,kind,source_event_id,source_operation)
        VALUES(${projectId},${canvasId},${jobId},${factId},'sample-fact','fact',${factKey},'emit_fact') RETURNING id`;
      await sql`INSERT INTO artifact_evidence(id,artifact_id,statement) VALUES(${evidenceId},${artifactId},'Published evidence')`;
      const submittedFact = await invoke("emit_fact", factKey, fact);
      assert.equal(submittedFact.statusCode, 200, submittedFact.payload);
      assert.equal(typeof submittedFact.json().note, "string");
      assert.match(submittedFact.json().note, /knowledge_source_refs|mark_job_done/);
      const { computeEvidenceSourceHash, computeFactSourceHash } = await import("../project-knowledge/inputs.js");
      assert.deepEqual(submittedFact.json().knowledge_source_refs, [
        { kind: "fact", ref: factId, content_hash: computeFactSourceHash({ id: factId, body_json: {}, verification_status: "unverified" }) },
        { kind: "evidence", ref: evidenceId, content_hash: computeEvidenceSourceHash({ id: evidenceId, statement: "Published evidence", payload_json: {}, sha256: null }) },
      ]);
      const replayedFact = await invoke("emit_fact", factKey, fact);
      assert.equal(replayedFact.statusCode, 200, replayedFact.payload);
      assert.deepEqual(replayedFact.json().knowledge_source_refs, submittedFact.json().knowledge_source_refs);
      assert.equal(await readTaskSuggestionFactRefs(sql, { jobId, projectId, canvasId, attemptId: randomUUID(), eventId: factKey }), undefined);
      assert.equal(calls.filter((call) => call.operationId === "emit_fact").length, 1, "幂等重放不得重复调用 handler");
      const conflict = await invoke("emit_fact", factKey, { ...fact, title: "冲突事实" });
      assert.equal(conflict.statusCode, 409, conflict.payload);
      assert.equal(conflict.json().error_code, "IDEMPOTENCY_KEY_CONFLICT");

      unregisterRuntimeHandler(jobId);
      const findingKey = randomUUID();
      const finding = {
        title: "Platform API 集成验证发现",
        severity: "high",
        summary: "该发现用于验证控制 API 在运行时 handler 暂时不可用后可使用同一幂等键安全恢复。",
      };
      const unavailable = await invoke("emit_finding", findingKey, finding);
      assert.equal(unavailable.statusCode, 503, unavailable.payload);
      assert.equal(unavailable.json().error_code, "HANDLER_UNAVAILABLE");
      assert.equal(unavailable.json().accepted, false);
      assert.equal(unavailable.json().retryable, true);
      assert.equal(unavailable.json().repair.category, "transient_retryable");
      assert.equal(unavailable.json().repair.operation, "emit_finding");
      assert.match(String(unavailable.json().repair.next_action), /Idempotency-Key/);
      let sideEffects = 0;
      registerRuntimeHandler(jobId, async () => {
        sideEffects++; // Models an effect accepted before the response path fails.
        throw new Error("secret-handler-boom");
      }, ["emit_progress"]);
      const crashed = await invoke("emit_progress", randomUUID(), { message: "handler crash probe" });
      assert.equal(crashed.statusCode, 500, crashed.payload);
      assert.equal(crashed.json().error_code, "HANDLER_FAILED");
      assert.equal(crashed.json().repair.category, "unknown_external_effect");
      assert.equal(crashed.json().retryable, false);
      assert.equal(sideEffects, 1);
      assert.match(crashed.json().repair.next_action, /不得自动重试/);
      assert.equal(JSON.stringify(crashed.json()).includes("secret-handler-boom"), false);
      registerRuntimeHandler(jobId, async () => {
        throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "字段不符合契约。", {
          statusCode: 422,
          errorCode: "invalid_payload",
          retryable: true,
          details: {
            error_code: "provider_internal",
            error: "sk-live-should-not-leak",
            retryable: false,
            accepted: true,
            repair: { category: "permanent_failure" },
          },
        });
      }, operations);
      const hostile = await invoke("emit_progress", randomUUID(), { message: "hostile details probe" });
      assert.equal(hostile.statusCode, 422, hostile.payload);
      assert.equal(hostile.json().error_code, "invalid_payload");
      assert.equal(hostile.json().retryable, true);
      assert.equal(hostile.json().accepted, false);
      assert.equal(hostile.json().repair.category, "model_correctable");
      assert.equal(hostile.json().details?.error_code, undefined);
      assert.equal(JSON.stringify(hostile.json()).includes("sk-live-should-not-leak"), false);
      // #776: exercise the frozen baseline through the real route argument wiring.
      // OPERATION_REJECTED carries rawInput; HANDLER_FAILED deliberately does not.
      const baseline = JSON.parse(readFileSync(new URL("../../fixtures/repair-feedback/baseline.json", import.meta.url), "utf8"));
      for (const sample of baseline.cases) {
        const fixtureJob = randomUUID();
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
          VALUES(${fixtureJob},${projectId},${canvasId},'audit','running',${sql.json(snapshot)},now(),3600,now()+interval '1 hour')`;
        await sql.begin(tx => createAttempt(tx as unknown as typeof sql, fixtureJob));
        const fixtureGrant = await mintJobCapabilityToken(fixtureJob);
        let acceptedEffects = 0;
        registerRuntimeHandler(fixtureJob, async (context) => {
          assert.notEqual(sample.source, "schema", "invalid schema must not reach handler");
          if (sample.source === "platform_failure") {
            if (context.completionPhase === "prepare") throw new Error("fixture-private-marker");
            assert.equal(context.completionPhase, undefined);
            acceptedEffects++; // Synthetic effect accepted before the response fails.
            throw new Error("fixture-private-marker");
          }
          throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", sample.message, {
            statusCode: 422, errorCode: sample.code, retryable: sample.retryable,
            path: sample.path ?? undefined,
          });
        }, operations);
        // The frozen constructor baseline predates durable completion preparation.
        // Its generic HANDLER_FAILED projection must now be exercised through an
        // ordinary handler; completion prepare itself accepts no external effect.
        if (sample.source === "platform_failure") {
          const preparation = await app.inject({ method: "POST", url: `/control/v1/jobs/${fixtureJob}/operations/mark_job_done`,
            headers: { authorization: `Bearer ${fixtureGrant.token}`, "idempotency-key": randomUUID(), "x-deepsonar-proposal-revision": "0" },
            payload: { summary: "fixture-private-marker" } });
          assert.equal(preparation.statusCode, 503);
          assert.equal(preparation.json().error_code, "HANDLER_UNAVAILABLE");
          assert.equal(preparation.json().accepted, false);
          assert.equal(preparation.json().retryable, true);
          assert.equal(preparation.json().repair.category, "transient_retryable");
          assert.equal(acceptedEffects, 0, "completion preparation has not accepted an external effect");
        }
        const operation = sample.source === "platform_failure" ? "emit_progress" : sample.operation;
        const key = randomUUID();
        const replay = await app.inject({ method: "POST", url: `/control/v1/jobs/${fixtureJob}/operations/${operation}`,
          headers: { authorization: `Bearer ${fixtureGrant.token}`, "idempotency-key": key, "x-deepsonar-proposal-revision": "0" },
          payload: sample.source === "platform_failure" ? { message: "fixture-private-marker" } : sample.payload ?? { summary: "fixture-private-marker" } });
        assert.equal(replay.statusCode, sample.source === "platform_failure" ? 500 : 422, sample.id);
        const body = replay.json();
        assert.equal(body.accepted, false, sample.id);
        assert.equal(body.repair.operation, operation, sample.id);
        if (sample.source === "platform_failure") {
          assert.equal(body.error_code, "HANDLER_FAILED");
          assert.equal(body.retryable, false);
          assert.equal(acceptedEffects, 1);
          assert.match(body.repair.next_action, /不得自动重试/);
        }
        assert.equal(body.repair.category, sample.category, sample.id);
        assert.equal(body.repair.idempotency_key, key, sample.id);
        assert.deepEqual(body.repair.observed_shape, sample.observed_shape, sample.id);
        assert.deepEqual(body.repair.expected, sample.expected, sample.id);
        assert.equal(JSON.stringify(body).includes("fixture-private-marker"), false, sample.id);
        unregisterRuntimeHandler(fixtureJob);
      }
      registerRuntimeHandler(jobId, handler, operations);
      assert.equal((await invoke("emit_finding", findingKey, finding)).statusCode, 200, "503 不得污染幂等缓存");

      assert.equal((await invoke("submit_hub_decision", randomUUID(), {
        complete: { from: [], description: "所有验证步骤已经完成并可以收敛。" },
      })).statusCode, 200);
      assert.equal((await invoke("mark_job_done", randomUUID(), {
        summary: "Platform API 集成闭环已经完成。",
      })).statusCode, 200);
      assert.deepEqual(calls.map((call) => call.operationId), [suggestionOperation, "emit_fact", "emit_finding", "submit_hub_decision", "mark_job_done"]);

      const humanJobId = randomUUID();
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, timeout_sec, lease_expires_at)
        VALUES (${humanJobId}, ${projectId}, ${canvasId}, 'audit', 'provisioning', ${sql.json({ name: "audit", platform_tools: ["request_human"] })},
          now(), 3600, now() + interval '1 hour')`;
      const [humanJobNode] = await sql<{ id: string }[]>`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
        VALUES (${canvasId}, ${humanJobId}, 'job', 'Actionable human request integration', 'running', ${sql.json({ type: "audit" })}) RETURNING id`;
      await sql.begin(tx => createAttempt(tx as unknown as typeof sql, humanJobId));
      const humanGrant = await mintJobCapabilityToken(humanJobId);
      await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${humanJobId}`;
      assert.equal(await activateProvisionedJobCapabilityTokens(humanJobId), 1);
      const { ingestEvent } = await import("../../core.js");
      let acceptedHumanCalls = 0;
      registerRuntimeHandler(humanJobId, async context => {
        acceptedHumanCalls++;
        await ingestEvent(humanJobId, {
          v: 1,
          event_id: context.eventId,
          type: "human",
          payload: context.input,
        });
        return { accepted: true, event_id: context.eventId };
      }, ["request_human"]);
      const humanBase = `/control/v1/jobs/${humanJobId}`;
      const humanInvoke = (key: string, payload: Record<string, unknown>) => app.inject({
        method: "POST",
        url: `${humanBase}/operations/request_human`,
        headers: { authorization: `Bearer ${humanGrant.token}`, "idempotency-key": key },
        payload,
      }) as unknown as Promise<InjectResponse>;
      const humanReason = "缺少隔离测试环境凭据，无法继续当前授权范围内的动态复现。";
      const humanSubject = { type: "platform_blocker", kind: "credential" };
      const missingGuidance = await humanInvoke(randomUUID(), { reason: humanReason, subject: humanSubject });
      assert.equal(missingGuidance.statusCode, 422, missingGuidance.payload);
      assert.equal(missingGuidance.json().error_code, "invalid_human");
      assert.equal(missingGuidance.json().repair.category, "model_correctable");
      assert.equal(missingGuidance.json().repair.operation, "request_human");
      assert.equal(missingGuidance.json().repair.path, "guidance");
      assert.equal(acceptedHumanCalls, 0, "missing guidance must be rejected before the runtime handler");
      const lateInstruction = "逐项确认目标主机、端口、用途、授权范围和凭据有效期；继续使用当前 Job 的既有权限边界。".repeat(20);
      const humanGuidance = {
        question: "请确认是否能通过已配置的治理凭据引用访问隔离测试环境？",
        required_action: `请在当前已知且受治理的凭据配置中准备只读凭据引用；不要粘贴秘密。${lateInstruction}`,
        reply_instructions: "请回复已配置的非秘密凭据引用；若未配置，请明确回复未配置。",
        after_reply: "收到后将复核原 Job 权限并决定能否继续；回复不扩权、不构成 ACK 或任务完成。",
      };
      assert.ok(humanGuidance.required_action.length > 500, "fixture guidance must extend past the old short summary area");
      const acceptedHuman = await humanInvoke(randomUUID(), { reason: humanReason, subject: humanSubject, guidance: humanGuidance });
      assert.equal(acceptedHuman.statusCode, 200, acceptedHuman.payload);
      assert.equal(acceptedHuman.json().accepted, true);
      assert.equal(acceptedHumanCalls, 1);
      const [persistedHuman] = await sql<{ status: string; body_json: HumanPayloadType; payload_json: HumanPayloadType }[]>`
        SELECT j.status, n.body_json, e.payload_json
        FROM jobs j
        JOIN canvas_nodes n ON n.job_id = j.id AND n.node_type = 'human'
        JOIN events e ON e.job_id = j.id AND e.type = 'human'
        WHERE j.id = ${humanJobId}`;
      assert.equal(persistedHuman.status, "waiting_human");
      assert.deepEqual(persistedHuman.body_json, { reason: humanReason, subject: humanSubject, guidance: humanGuidance });
      assert.deepEqual(persistedHuman.payload_json, { reason: humanReason, subject: humanSubject, guidance: humanGuidance });
      assert.equal(persistedHuman.body_json.guidance.required_action, humanGuidance.required_action);
      assert.ok(humanJobNode.id);
      unregisterRuntimeHandler(humanJobId);

      // #1659: submit_hub_decision payload_file + expected_revision entry rejection, valid file mode,
      // resolve-phase 422, revision mismatch, and unknown_external_effect + 404 receipt non-replay.
      const hubJobId = randomUUID();
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, timeout_sec, lease_expires_at)
        VALUES (${hubJobId}, ${projectId}, ${canvasId}, 'hub_reason', 'provisioning',
          ${sql.json({ name: "hub_reason", role_kind: "hub", platform_tools: ["submit_hub_decision", "graph_query", "mark_job_done"] })},
          now(), 3600, now() + interval '1 hour')`;
      await sql.begin(tx => createAttempt(tx as unknown as typeof sql, hubJobId));
      const hubGrant = await mintJobCapabilityToken(hubJobId);
      await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${hubJobId}`;
      assert.equal(await activateProvisionedJobCapabilityTokens(hubJobId), 1);
      const { expandWorkspacePayloadFile, controlInputRuntimeRejection } = await import("../../executor-real.js");
      const { ControlInputError } = await import("../../control-input.js");
      let fileReads = 0;
      let decisionExecutions = 0;
      let nextFileContent: string | null = null;
      let pauseNextRead: (() => Promise<void>) | undefined;
      let nextExecutionMode: "accept" | "revision_conflict" | "unknown_crash" = "accept";
      const seenDecisions: unknown[] = [];
      registerRuntimeHandler(hubJobId, async (context) => {
        if (context.planPhase === "resolve" && context.operationId === "submit_hub_decision") {
          try {
            return {
              resolved_plan_input: await expandWorkspacePayloadFile("submit_hub_decision", context.input, {
                async readWorkspaceFile() {
                  fileReads++;
                  const pause = pauseNextRead;
                  pauseNextRead = undefined;
                  await pause?.();
                  if (nextFileContent === null) throw new Error("ENOENT: /workspace/private-secret.json");
                  return Buffer.from(nextFileContent);
                },
              }),
            };
          } catch (error) {
            if (error instanceof ControlInputError) throw controlInputRuntimeRejection(error);
            throw error;
          }
        }
        decisionExecutions++;
        seenDecisions.push(context.input);
        if (nextExecutionMode === "revision_conflict") {
          throw controlInputRuntimeRejection(new ControlInputError(
            "hub_decision_revision_conflict",
            "画布决策态已变更，expected_revision 与当前语义版本不一致。",
            "expected_revision",
            { expected_revision: "hrev:0000000000000000", current_revision: "hrev:1111111111111111" },
          ));
        }
        if (nextExecutionMode === "unknown_crash") {
          throw new Error("downstream-internal-secret-marker: socket closed after write");
        }
        return { accepted: true, event_id: context.eventId };
      }, ["submit_hub_decision", "mark_job_done"]);

      const hubBase = `/control/v1/jobs/${hubJobId}`;
      const hubAuth = { authorization: `Bearer ${hubGrant.token}` };
      const hubPost = (key: string, payload: Record<string, unknown>) => app.inject({
        method: "POST",
        url: `${hubBase}/operations/submit_hub_decision`,
        headers: { ...hubAuth, "idempotency-key": key },
        payload,
      }) as unknown as Promise<InjectResponse>;

      // Security assertion (1): outer payload_file + expected_revision rejected at ingress with 422, 0 reads, 0 executions, 0 completion receipts.
      const mixedRes = await hubPost(randomUUID(), {
        payload_file: "example.json",
        expected_revision: "hrev:0000000000000000",
      });
      assert.equal(mixedRes.statusCode, 422, mixedRes.payload);
      const mixedBody = mixedRes.json();
      assert.equal(mixedBody.accepted, false);
      assert.equal(mixedBody.error_code, "invalid_payload");
      assert.equal(mixedBody.retryable, true);
      assert.equal(mixedBody.path, "expected_revision");
      assert.equal(mixedBody.repair.category, "model_correctable");
      assert.equal(mixedBody.repair.expected.kind, "payload_file_exclusive");
      assert.equal(fileReads, 0, "entry rejection must not read workspace files");
      assert.equal(decisionExecutions, 0, "entry rejection must not execute decision handler");
      const hubDoneEvents = await sql`SELECT id FROM events WHERE job_id = ${hubJobId} AND type IN ('done', 'control_receipt')`;
      assert.equal(hubDoneEvents.length, 0, "entry rejection must not write completion or control receipts");

      // Resolve-phase missing file returns 422 model_correctable (not 500 HANDLER_FAILED) without leaking downstream error text.
      nextFileContent = null;
      const missingFileRes = await hubPost(randomUUID(), { payload_file: "missing.json" });
      assert.equal(missingFileRes.statusCode, 422, missingFileRes.payload);
      assert.equal(missingFileRes.json().error_code, "invalid_payload");
      assert.equal(missingFileRes.json().path, "payload_file");
      assert.equal(missingFileRes.json().repair.category, "model_correctable");
      assert.equal(missingFileRes.payload.includes("private-secret"), false);
      assert.equal(fileReads, 1);
      assert.equal(decisionExecutions, 0);

      // Valid payload_file with expected_revision inside file preserves expected_revision and surfaces revision conflict as 422.
      nextFileContent = JSON.stringify({
        expected_revision: "hrev:0000000000000000",
        complete: { from: [], description: "All scoped checks completed cleanly." },
      });
      nextExecutionMode = "revision_conflict";
      const staleFileRes = await hubPost(randomUUID(), { payload_file: "decision.json" });
      assert.equal(staleFileRes.statusCode, 422, staleFileRes.payload);
      assert.equal(staleFileRes.json().error_code, "hub_decision_revision_conflict");
      assert.equal(staleFileRes.json().path, "expected_revision");
      assert.equal(staleFileRes.json().repair.category, "model_correctable");
      assert.equal((seenDecisions.at(-1) as { expected_revision?: string })?.expected_revision, "hrev:0000000000000000");

      // Valid payload_file with refreshed expected_revision succeeds.
      nextFileContent = JSON.stringify({
        expected_revision: "hrev:1111111111111111",
        complete: { from: [], description: "All scoped checks completed cleanly." },
      });
      nextExecutionMode = "accept";
      const okFileRes = await hubPost(randomUUID(), { payload_file: "decision.json" });
      assert.equal(okFileRes.statusCode, 200, okFileRes.payload);
      assert.equal(okFileRes.json().accepted, true);

      // Security assertion (2): unknown execution failure returns 500 without raw error echo,
      // logs redacted server-side evidence, persists failure_detail in audit_logs,
      // and subsequent 404 receipt lookup stays unknown_external_effect with no replay inducement or budget reset.
      const unknownKey = randomUUID();
      nextExecutionMode = "unknown_crash";
      const unknownInput = {
        expected_revision: "hrev:1111111111111111",
        complete: { from: [], description: "All scoped checks completed cleanly." },
      };
      const beforeCrash = decisionExecutions;
      const capturedHandlerLogs: string[] = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        if (args[0] === "[platform-api] HANDLER_FAILED" && typeof args[1] === "string") {
          capturedHandlerLogs.push(args[1]);
        }
        originalConsoleError(...args);
      };
      let crashRes: InjectResponse;
      try {
        crashRes = await hubPost(unknownKey, unknownInput);
      } finally {
        console.error = originalConsoleError;
      }
      assert.equal(decisionExecutions, beforeCrash + 1);
      assert.equal(crashRes.statusCode, 500, crashRes.payload);
      const crashBody = crashRes.json();
      assert.equal(crashBody.accepted, false);
      assert.equal(crashBody.error_code, "HANDLER_FAILED");
      assert.equal(crashBody.retryable, false);
      assert.equal(crashBody.repair.category, "unknown_external_effect");
      assert.equal(crashBody.note, crashBody.repair.next_action);
      assert.equal(crashRes.payload.includes("downstream-internal-secret-marker"), false);
      assert.equal(capturedHandlerLogs.length, 1, "500 HANDLER_FAILED must emit structured server-side log");
      const crashLog = JSON.parse(capturedHandlerLogs[0]!) as Record<string, unknown>;
      assert.equal(crashLog.operation, "submit_hub_decision");
      assert.equal(crashLog.job_id, hubJobId);
      assert.equal(crashLog.error_name, "Error");
      assert.ok(Array.isArray(crashLog.stack_frames));
      assert.equal(crashLog.consecutive_count, 1);

      let hubAuditRows: Array<{
        error_code: string | null;
        failure_detail: { error_name?: string; stack_top?: string | null; consecutive_count?: number } | null;
      }> = [];
      for (let attempt = 0; attempt < 25; attempt += 1) {
        hubAuditRows = await sql<typeof hubAuditRows>`
          SELECT error_code, after_json->'failure_detail' AS failure_detail
          FROM audit_logs
          WHERE project_id = ${projectId}
            AND resource_type = 'job'
            AND resource_id = ${hubJobId}
            AND action = 'platform_api.operation_called'
            AND error_code = 'HANDLER_FAILED'`;
        if (hubAuditRows.length >= 1) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.ok(hubAuditRows.length >= 1, `expected HANDLER_FAILED audit row for hub job, got ${JSON.stringify(hubAuditRows)}`);
      assert.equal(hubAuditRows[0]!.failure_detail?.error_name, "Error");
      assert.equal(typeof hubAuditRows[0]!.failure_detail?.consecutive_count, "number");
      assert.ok((hubAuditRows[0]!.failure_detail?.consecutive_count ?? 0) >= 1);

      const receiptRes = await app.inject({
        method: "GET",
        url: `${hubBase}/operations/submit_hub_decision?receipt_key=${unknownKey}`,
        headers: hubAuth,
      }) as unknown as InjectResponse;
      assert.equal(receiptRes.statusCode, 404, receiptRes.payload);
      const receiptBody = receiptRes.json();
      assert.equal(receiptBody.accepted, false);
      assert.equal(receiptBody.error_code, "PLAN_RECEIPT_NOT_FOUND");
      assert.equal(receiptBody.retryable, false);
      assert.equal(receiptBody.repair.category, "unknown_external_effect");
      assert.deepEqual(receiptBody.repair.remaining_budget, {});
      assert.match(String(receiptBody.repair.next_action), /不代表未产生外部效果/);
      assert.match(String(receiptBody.repair.next_action), /不要因 404 换新 Idempotency-Key 重放/);
      assert.match(String(receiptBody.repair.next_action), /画布.*不能证明/);
      assert.equal(receiptBody.note, receiptBody.repair.next_action);

      // A later malformed request cannot clear the uncertainty of the original decision.
      const readsBeforeRejection = fileReads;
      nextExecutionMode = "accept";
      const subsequent = await hubPost(randomUUID(), {
        payload_file: "example.json", expected_revision: unknownInput.expected_revision,
      });
      assert.equal(subsequent.statusCode, 422, subsequent.payload);
      assert.match(subsequent.json().repair.next_action, /先前.*未知.*停止.*重放/);
      assert.equal(fileReads, readsBeforeRejection);
      const duplicate = await hubPost(unknownKey, unknownInput);
      assert.equal(duplicate.statusCode, 500, duplicate.payload);
      assert.deepEqual(duplicate.json(), crashBody);
      assert.equal(decisionExecutions, beforeCrash + 1, "404 and 422 must not unlock a second execution");

      // Hold the first file expansion open. Its key must already be reserved before any I/O.
      const fileKey = randomUUID();
      const fileInput = { payload_file: "decision.json" };
      let signalRead!: () => void, releaseRead!: () => void;
      const entered = new Promise<void>(resolve => { signalRead = resolve; });
      const released = new Promise<void>(resolve => { releaseRead = resolve; });
      const readsBefore = fileReads, executionsBefore = decisionExecutions;
      nextExecutionMode = "unknown_crash";
      pauseNextRead = () => { signalRead(); return released; };
      const original = hubPost(fileKey, fileInput);
      await Promise.race([entered, original.then(() => assert.fail("expected file expansion"))]);
      const concurrent = hubPost(fileKey, fileInput);
      try {
        const conflict = await hubPost(fileKey, { payload_file: "different.json" });
        assert.equal(conflict.statusCode, 409, conflict.payload);
        assert.equal(conflict.json().error_code, "IDEMPOTENCY_KEY_CONFLICT");
        assert.equal(fileReads, readsBefore + 1);
        assert.equal(decisionExecutions, executionsBefore);
      } finally {
        releaseRead();
      }
      const [initial, joined] = await Promise.all([original, concurrent]);
      assert.equal(initial.statusCode, 500, initial.payload);
      assert.equal(initial.json().repair.category, "unknown_external_effect");
      assert.equal(joined.statusCode, 500);
      assert.deepEqual(joined.json(), initial.json());
      nextExecutionMode = "accept";
      const afterUnknown = await hubPost(fileKey, fileInput);
      assert.equal(afterUnknown.statusCode, 500);
      assert.deepEqual(afterUnknown.json(), initial.json());
      assert.equal(fileReads, readsBefore + 1);
      assert.equal(decisionExecutions, executionsBefore + 1);
      unregisterRuntimeHandler(hubJobId);

      const planInput = {
        plan_basis: {
          v: 1,
          plan_job_id: hubJobId,
          plan_sha256: "a".repeat(64),
          criterion_id: "completion",
          expected_revision: "1",
          expected_task_input_sha256: "a".repeat(64),
          expected_projection_sha256: "a".repeat(64),
          source_refs: [],
          outcome: "complete",
          rationale: "Validate-phase transient handler crash regression test.",
        },
        complete: { from: [], description: "All scoped checks completed cleanly." },
      };
      await t.test("#2066 Plan 和恢复决策在校验或确认撤销后可重试，撤销未确认时仍须对账", async () => {
        const key = randomUUID();
        const recoveryInput = { recovery: {
          recovery_ref: randomUUID(), target_job_id: jobId, target_attempt_id: attemptId,
          expected_recovery_revision: 1, expected_evidence_sha256: "a".repeat(64),
          action: "reconcile_effects", reason: "核对目标任务的执行结果。",
        } };
        for (const phase of ["validate", "prepare"]) {
          registerRuntimeHandler(hubJobId, ({ planPhase }) => {
            if (planPhase === phase) throw new DatabaseConflictExhaustedError(3, { code: "40001" });
            return {};
          }, ["submit_hub_decision"]);
          assertConflict(await hubPost(key, planInput), key);
          if (phase === "validate") {
            const recoveryKey = randomUUID();
            assertConflict(await hubPost(recoveryKey, recoveryInput), recoveryKey);
          }
        }
        registerRuntimeHandler(hubJobId, ({ planPhase }) => {
          if (planPhase === "prepare") throw new DatabaseConflictExhaustedError(3, { code: "55P03" });
          if (planPhase === "abort") throw new Error("撤销未确认");
          return {};
        }, ["submit_hub_decision"]);
        const uncertain = await hubPost(key, planInput);
        assert.equal(uncertain.statusCode, 503);
        assert.equal(uncertain.json().error_code, "PLAN_RECEIPT_UNCERTAIN");
        assert.equal(uncertain.json().retryable, false);
        assert.equal(recordConsecutiveHandlerFailure(hubJobId, "submit_hub_decision"), 1);
        unregisterRuntimeHandler(hubJobId);
      });

      // #1938: plan_basis validate-phase unhandled crash returns 503 HANDLER_UNAVAILABLE (transient_retryable), not 500 unknown_external_effect.
      registerRuntimeHandler(hubJobId, async (context) => {
        if (context.planPhase === "validate" && context.operationId === "submit_hub_decision") {
          throw new Error("downstream-validate-secret-marker: transient validate crash");
        }
        return { accepted: true, event_id: context.eventId };
      }, ["submit_hub_decision", "mark_job_done"]);
      const validateCrashLogs: string[] = [];
      const origValidateError = console.error;
      console.error = (...args: unknown[]) => {
        if (args[0] === "[platform-api] HANDLER_FAILED" && typeof args[1] === "string") {
          validateCrashLogs.push(args[1]);
        }
        origValidateError(...args);
      };
      let validateCrashRes: InjectResponse;
      try {
        validateCrashRes = await hubPost(randomUUID(), planInput);
      } finally {
        console.error = origValidateError;
      }
      assert.equal(validateCrashRes.statusCode, 503, validateCrashRes.payload);
      const validateCrashBody = validateCrashRes.json();
      assert.equal(validateCrashBody.accepted, false);
      assert.equal(validateCrashBody.error_code, "HANDLER_UNAVAILABLE");
      assert.equal(validateCrashBody.retryable, true);
      assert.equal(validateCrashBody.repair.category, "transient_retryable");
      assert.equal(validateCrashRes.payload.includes("downstream-validate-secret-marker"), false);
      assert.ok(validateCrashLogs.some((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parsed.operation === "submit_hub_decision" && parsed.phase === "plan_validate";
      }));
      unregisterRuntimeHandler(hubJobId);

      const narrowGrant = await mintJobCapabilityToken(jobId, { operationIds: ["emit_fact"] });
      const denied = await app.inject({
        method: "POST",
        url: `${base}/operations/emit_finding`,
        headers: { authorization: `Bearer ${narrowGrant.token}`, "idempotency-key": randomUUID() },
        payload: finding,
      });
      assert.equal(denied.statusCode, 403, denied.payload);
      assert.equal(denied.json().error_code, "OPERATION_NOT_ALLOWED");
      assert.equal(typeof denied.json().note, "string");
      assert.ok(denied.json().note.length > 0);

      // #1915：经真实路由完成成功与受控拒绝后，验证 platform_api.operation_called 以 JSONB object 入库且可被单 Job 查询统计。
      let auditRows: Array<{
        result: string;
        error_code: string | null;
        typeof_after: string;
        operation: string | null;
        status_code: string | null;
      }> = [];
      for (let attempt = 0; attempt < 25; attempt += 1) {
        auditRows = await sql<typeof auditRows>`
          SELECT
            result,
            error_code,
            jsonb_typeof(after_json) AS typeof_after,
            after_json->>'operation' AS operation,
            after_json->>'status_code' AS status_code
          FROM audit_logs
          WHERE project_id = ${projectId}
            AND resource_type = 'job'
            AND resource_id = ${jobId}
            AND action = 'platform_api.operation_called'`;
        if (auditRows.some((r) => r.result === "ok") && auditRows.some((r) => r.error_code === "OPERATION_NOT_ALLOWED")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.ok(auditRows.some((r) => r.result === "ok"), `expected ok platform_api audit row, got ${JSON.stringify(auditRows)}`);
      assert.ok(
        auditRows.some((r) => r.error_code === "OPERATION_NOT_ALLOWED" && r.status_code === "403"),
        `expected 403 OPERATION_NOT_ALLOWED platform_api audit row, got ${JSON.stringify(auditRows)}`,
      );
      for (const row of auditRows) {
        assert.equal(row.typeof_after, "object");
        assert.ok(row.operation && row.operation.length > 0);
      }
      const { readJobSkillObservability } = await import("../project-knowledge/skill-observability.js");
      const jobObs = await readJobSkillObservability(
        sql,
        { id: jobId, type: "audit", transcript_uri: null, agent_snapshot_json: snapshot },
        projectId,
      );
      assert.ok(jobObs.platform_api_calls.length >= 2);
      assert.ok(jobObs.platform_api_summary.some((item) => item.operation === "emit_finding" && item.denied_calls >= 1));

      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${jobId}`;
      const terminal = await app.inject({ method: "GET", url: `${base}/capabilities`, headers: auth });
      assert.equal(terminal.statusCode, 409, terminal.payload);
      assert.equal(terminal.json().error_code, "CAPABILITY_JOB_NOT_ACTIVE");
      clearPlatformApiIdempotencyCache();
      unregisterRuntimeHandler(jobId);
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
    }
  });
}

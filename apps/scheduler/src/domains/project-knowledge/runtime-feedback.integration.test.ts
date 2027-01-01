import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { KNOWLEDGE_CASE_KINDS } from "@deepsonar/shared-types";
import { KNOWLEDGE_FIXED_CASES } from "./case-policy.js";

// The governed CLI uses HTTP directly (deepsonar-control); these are the actual
// JSON tool responses, not a model-understanding or live-CLI acceptance test.
test("Knowledge feedback survives domain, runtime registry and real Control HTTP responses", async (t) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl, "TEST_DATABASE_URL is required; refusing a business database");
  const url = new URL(databaseUrl); url.pathname = "/postgres";
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
  const name = `knowledge_feedback_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString(); process.env.AGENT_MODE = "fake";
  const [{ default: Fastify }, { sql, migrate }, api, { createKnowledgeRuntime, readTaskSuggestionFactRefs }, support, catalog, blobs, store, types] = await Promise.all([
    import("fastify"), import("../../db.js"), import("../platform-api/index.js"), import("./runtime.js"),
    import("./test-support.js"), import("./catalog-snapshot.js"), import("./blobs.js"),
    import("../../blob-store/index.js"), import("./types.js"),
  ]);
  const app = Fastify(), registered: string[] = [];
  const bytes = new Map<string, Buffer>();
  store.setSharedAssetBlobStoreForTests({ kind: "fs",
    put: async (key, value) => { bytes.set(key, Buffer.from(value)); },
    exists: async key => bytes.has(key), get: async key => bytes.get(key)!,
    materializeLocal: async () => { throw new Error("unused"); },
  });
  try {
    await migrate(); api.registerPlatformControlRoutes(app); await app.ready();
    const owner = await support.seedKnowledgeJob(sql);
    const consumer = await support.seedKnowledgeJob(sql, undefined, ["pull_skill", "search_project_knowledge", "record_knowledge_feedback", "request_project_knowledge", "get_knowledge_receipt"]);
    const item = randomUUID(), version = randomUUID();
    const blob = await blobs.writeKnowledgeBlob(sql, { kind: "skill", logical_key: "feedback", title: "Feedback fixture",
      keywords: [], files: { "SKILL.md": "Use assigned inputs only." } });
    await blobs.registerKnowledgeBlob(sql, blob.hash, blob.bytes);
    await sql`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${item},${owner.projectId},'skill','feedback','Feedback fixture')`;
    await sql`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${version},${owner.projectId},${item},1,${blob.hash},${owner.jobId},${owner.attemptId},'[]',${blob.hash})`;
    await sql`UPDATE project_knowledge_items SET active_version_id=${version},status='active' WHERE id=${item}`;
    const [grant] = await sql`INSERT INTO project_knowledge_grants(owner_project_id,item_id,version_id,grantee_project_id,granted_by)
      VALUES(${owner.projectId},${item},${version},${consumer.projectId},'fixture') RETURNING id`;
    const frozen = await catalog.freezeProjectKnowledgeCatalog(sql, consumer.projectId);
    await sql`UPDATE jobs SET agent_snapshot_json=${sql.json({ platform_tools: ["pull_skill", "search_project_knowledge", "record_knowledge_feedback", "request_project_knowledge", "get_knowledge_receipt"], project_knowledge_catalog: frozen } as never)} WHERE id=${consumer.jobId}`;
    const token = await api.mintJobCapabilityToken(consumer.jobId);
    const runtime = createKnowledgeRuntime({ db: sql, governanceHash: blob.hash });
    let calls = 0;
    api.registerRuntimeHandler(consumer.jobId, context => { calls++; return runtime(context); }, ["pull_skill", "search_project_knowledge", "record_knowledge_feedback", "request_project_knowledge", "get_knowledge_receipt"]);
    registered.push(consumer.jobId);
    const post = (operation: string, input: unknown, key = randomUUID()) => app.inject({ method: "POST",
      url: `/control/v1/jobs/${consumer.jobId}/operations/${operation}`,
      headers: { authorization: `Bearer ${token.token}`, "idempotency-key": key, "content-type": "application/json" },
      payload: JSON.stringify(input),
    });
    const input = { selector: catalog.projectSkillSelector(frozen.entries[0]!), expected_content_hash: blob.hash };
    const check = (response: Awaited<ReturnType<typeof post>>, code: string, operation = "pull_skill") => {
      const body = response.json();
      const domain = new types.KnowledgeOperationError(code, "fixture");
      assert.equal(body.accepted, false, response.body);
      assert.equal(body.error_code, code, response.body);
      assert.equal(body.retryable, false, response.body);
      assert.equal(body.repair.code, code);
      assert.equal(body.repair.operation, operation);
      assert.equal(body.repair.category, domain.category);
      assert.equal(body.repair.next_action, domain.next_action, "domain action must not be replaced by a generic HTTP hint");
      return body;
    };
    for (const field of ["source_refs", "task_inputs"]) {
      await t.test(`#2087 ${field} 仅回显同类冻结来源，修正后用新键提交成功`, async () => {
        const operation = "propose_project_knowledge";
        const maker = await support.seedKnowledgeJob(sql, undefined, [operation]);
        const makerToken = await api.mintJobCapabilityToken(maker.jobId);
        api.registerRuntimeHandler(maker.jobId, runtime, [operation]);
        registered.push(maker.jobId);
        const propose = (payload: unknown, key = randomUUID()) => app.inject({ method: "POST",
          url: `/control/v1/jobs/${maker.jobId}/operations/${operation}`,
          headers: { authorization: `Bearer ${makerToken.token}`, "idempotency-key": key, "content-type": "application/json" },
          payload: JSON.stringify(payload),
        });
        const facts = Array.from({ length: 6 }, (_, i) => ({ kind: "fact", ref: randomUUID(), content_hash: types.sha256(String(i)) }));
        const selected = field === "source_refs" ? facts[0]! : facts[5]!;
        const evidence = { kind: "evidence", ref: randomUUID(), content_hash: types.sha256("evidence") };
        const hidden = { kind: "fact", ref: randomUUID(), content_hash: types.sha256("hidden") };
        const manifest = [evidence, ...facts].map(({ kind, ref, content_hash }) => ({ kind, input_ref: `${kind}:${ref}`,
          content_hash, blob_hash: blob.hash, bytes: 1, project_id: maker.projectId, audience: ["maker"] }));
        manifest.unshift({ ...manifest[1]!, input_ref: `fact:${hidden.ref}`, content_hash: hidden.content_hash,
          ...(field === "source_refs" ? { project_id: owner.projectId } : { audience: ["reviewer"] }) });
        const work = randomUUID();
        await sql`INSERT INTO project_knowledge_work(id,project_id,origin_job_id,canvas_id,trigger_key,state,stage,active_job_id,governance_hash)
          VALUES(${work},${maker.projectId},${maker.jobId},${maker.canvasId},${randomUUID()},'running','maker',${maker.jobId},${blob.hash})`;
        const plan = (source: typeof evidence) => KNOWLEDGE_CASE_KINDS.map(kind => ({ id: kind, kind,
          ...(kind === "target" ? { prompt: "使用任务材料", expected: "通过", task_inputs: [evidence, source] } : KNOWLEDGE_FIXED_CASES[kind]),
        })).reverse();
        const input = { work_ref: work, action: "create", revision: 1, base_refs: [], reason: "记录项目经验",
          candidate: { kind: "memory", logical_key: "fixture/method", title: "方法", content: "使用已分配的输入" },
          source_refs: [evidence, selected], evaluation_plan: plan(selected) };
        const denied = check(await propose(input), "KNOWLEDGE_SCOPE_DENIED", operation);
        assert.equal(denied.repair.category, "permanent_failure");
        assert.ok(!denied.repair.message.includes(facts[0]!.ref));
        await sql`INSERT INTO project_knowledge_job_assignments(job_id,project_id,work_id,stage,input_manifest_json)
          VALUES(${maker.jobId},${maker.projectId},${work},'maker',${sql.json(manifest)})`;

        const forbidden = check(await propose({ ...input, source_refs: [hidden] }), "KNOWLEDGE_SCOPE_DENIED", operation);
        assert.equal(forbidden.repair.category, "permanent_failure");
        assert.ok(!forbidden.repair.message.includes(selected.ref));
        const missingKind = check(await propose({ ...input, source_refs: [{ ...evidence, kind: "asset" }] }),
          "KNOWLEDGE_SOURCE_NOT_FROZEN", operation);
        assert.equal(missingKind.repair.category, "model_correctable");
        assert.match(missingKind.repair.message, /候选.*0.*kind.*evidence.*fact/);
        assert.ok(!missingKind.repair.message.includes(facts[0]!.ref));
        const bad = field === "source_refs" ? { ...selected, ref: randomUUID() } : { ...selected, content_hash: "f".repeat(64) };
        const path = field === "source_refs" ? "source_refs[1]" : "evaluation_plan[5].task_inputs[1]";
        const rejected = await propose(field === "source_refs" ? { ...input, source_refs: [evidence, bad] }
          : { ...input, evaluation_plan: plan(bad) });
        assert.equal(rejected.statusCode, 422, rejected.body);
        const { repair } = check(rejected, "KNOWLEDGE_SOURCE_NOT_FROZEN", operation);
        assert.equal(repair.category, "model_correctable");
        assert.equal(repair.path, path);
        assert.ok(repair.message.includes(path) && repair.message.includes(bad.ref) && repair.message.includes(bad.content_hash.slice(0, 8)));
        assert.match(repair.next_action, /完整.*content_hash.*新.*Idempotency-Key/);
        const omitted = field === "source_refs" ? facts[5]! : facts[4]!;
        for (const fact of facts.filter(item => item !== omitted)) {
          assert.ok(repair.message.includes(`fact:${fact.ref}`) && repair.message.includes(fact.content_hash.slice(0, 8)));
        }
        for (const secret of [omitted.ref, hidden.ref, hidden.content_hash.slice(0, 8), evidence.ref, blob.hash, bad.content_hash, ...facts.map(fact => fact.content_hash)]) {
          assert.ok(!rejected.body.includes(secret), `拒绝反馈不应回显 ${secret}`);
        }
        const key = randomUUID();
        const accepted = await propose(input, key);
        assert.equal(accepted.statusCode, 200, accepted.body);
        assert.equal(accepted.json().accepted, true);
        const receipts = await sql`SELECT idempotency_key FROM project_knowledge_receipts WHERE job_id=${maker.jobId}`;
        assert.deepEqual(receipts.map(row => row.idempotency_key), [key]);
      });
    }
    const cursor = await post("search_project_knowledge", { cursor: "invalid-cursor" });
    assert.equal(cursor.statusCode, 422, cursor.body);
    assert.equal(check(cursor, "KNOWLEDGE_CURSOR_INVALID", "search_project_knowledge").repair.category, "model_correctable");
    const correctedSearch = await post("search_project_knowledge", {});
    assert.equal(correctedSearch.statusCode, 200, correctedSearch.body);
    assert.equal(correctedSearch.json().accepted, true);
    const invalid = await post("pull_skill", { ...input, expected_content_hash: "f".repeat(64) });
    assert.equal(invalid.statusCode, 422, invalid.body);
    assert.equal(check(invalid, "KNOWLEDGE_HASH_MISMATCH").repair.category, "model_correctable");
    assert.equal((await sql`SELECT count(*)::int AS n FROM project_knowledge_usages WHERE job_id=${consumer.jobId}`)[0].n, 0);
    const corrected = await post("pull_skill", input);
    assert.equal(corrected.statusCode, 200, corrected.body);
    assert.equal(corrected.json().accepted, true);
    assert.equal((await sql`SELECT count(*)::int AS n FROM project_knowledge_usages WHERE job_id=${consumer.jobId}`)[0].n, 1);

    // A different request key does not authorize replacing feedback on one usage.
    const factId = randomUUID(), factBody = { observation: "needs clarification" };
    const factEventId = randomUUID(), evidenceId = randomUUID();
    await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,body_json,verification_status)
      VALUES(${factId},${consumer.canvasId},${consumer.jobId},'fact','feedback evidence',${sql.json(factBody)},'unverified')`;
    await sql`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type)
      SELECT ${consumer.jobId}::uuid,${factEventId}::text,COALESCE(MAX(job_seq),0)+1,${consumer.attemptId}::uuid,'fact'
      FROM events WHERE job_id=${consumer.jobId}`;
    const [{ id: artifactId }] = await sql<{ id: string }[]>`INSERT INTO artifacts(project_id,canvas_id,job_id,node_id,artifact_key,kind,source_event_id,source_operation)
      VALUES(${consumer.projectId},${consumer.canvasId},${consumer.jobId},${factId},'feedback-fact','fact',${factEventId},'emit_fact') RETURNING id`;
    await sql`INSERT INTO artifact_evidence(id,artifact_id,statement) VALUES(${evidenceId},${artifactId},'feedback artifact evidence')`;
    const emittedRefs = await readTaskSuggestionFactRefs(sql, {
      jobId: consumer.jobId,
      projectId: consumer.projectId,
      canvasId: consumer.canvasId!,
      attemptId: consumer.attemptId,
      eventId: factEventId,
    });
    assert.ok(emittedRefs && emittedRefs.knowledge_source_refs.length === 2, "emit_fact refs must include fact and evidence with content_hash");
    const [factRef, evidenceRef] = emittedRefs.knowledge_source_refs;

    // #1917: 2nd ref hash mismatch in record_knowledge_feedback points to evidence_refs[1].content_hash,
    // without leaking the expected hash; fixing with emittedRefs succeeds (RepairFeedback round-trip).
    const staleHash = "0".repeat(64);
    const workspacePathFeedback = await post("record_knowledge_feedback", {
      usage_ref: corrected.json().usage_ref,
      outcome: "success",
      evidence_refs: [{ kind: "evidence", ref: "evidence/qst-up-1.json", content_hash: staleHash }],
      next_action: "reuse",
      reason: "verified locally",
    });
    assert.equal(workspacePathFeedback.statusCode, 422, workspacePathFeedback.body);
    assert.notEqual(workspacePathFeedback.json().error_code, "HANDLER_FAILED");
    assert.equal(workspacePathFeedback.json().repair.category, "model_correctable");
    assert.match(String(workspacePathFeedback.json().repair.path ?? ""), /evidence_refs.*ref/);

    const badFeedback = await post("record_knowledge_feedback", {
      usage_ref: corrected.json().usage_ref,
      outcome: "failure",
      evidence_refs: [factRef!, { ...evidenceRef!, content_hash: staleHash }],
      next_action: "revise",
      reason: "clarify the method",
    });
    assert.equal(badFeedback.statusCode, 422, badFeedback.body);
    assert.equal(badFeedback.json().error_code, "KNOWLEDGE_HASH_MISMATCH");
    assert.equal(badFeedback.json().repair.category, "model_correctable");
    assert.equal(badFeedback.json().repair.path, "evidence_refs[1].content_hash");
    assert.equal(badFeedback.body.includes(evidenceRef!.content_hash), false);

    // #1917: request_project_knowledge 2nd ref mismatch preserves source_refs[1].content_hash.
    const badRequest = await post("request_project_knowledge", {
      source_refs: [factRef!, { ...evidenceRef!, content_hash: staleHash }],
      reason: "retain observation",
    });
    assert.equal(badRequest.statusCode, 422, badRequest.body);
    assert.equal(badRequest.json().error_code, "KNOWLEDGE_HASH_MISMATCH");
    assert.equal(badRequest.json().repair.path, "source_refs[1].content_hash");

    // #1917: foreign fact ref is denied at evidence_refs[1] without leaking foreign content/hash/existence.
    const foreign = await support.seedKnowledgeJob(sql);
    const foreignFactId = randomUUID();
    await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,body_json,verification_status)
      VALUES(${foreignFactId},${foreign.canvasId},${foreign.jobId},'fact','SECRET_FOREIGN_TITLE',${sql.json({ secret: "FOREIGN_BODY" })},'unverified')`;
    const foreignFeedback = await post("record_knowledge_feedback", {
      usage_ref: corrected.json().usage_ref,
      outcome: "failure",
      evidence_refs: [factRef!, { kind: "fact", ref: foreignFactId, content_hash: staleHash }],
      next_action: "revise",
      reason: "clarify the method",
    });
    assert.equal(foreignFeedback.statusCode, 422, foreignFeedback.body);
    assert.equal(foreignFeedback.json().error_code, "KNOWLEDGE_SCOPE_DENIED");
    assert.equal(foreignFeedback.json().repair.category, "permanent_failure");
    assert.equal(foreignFeedback.json().repair.path, "evidence_refs[1]");
    assert.equal(foreignFeedback.body.includes("FOREIGN_BODY"), false);
    assert.equal(foreignFeedback.body.includes("SECRET_FOREIGN_TITLE"), false);

    // #1917: corrupted stored asset blob returns KNOWLEDGE_STORAGE_CORRUPTED (permanent_failure).
    const assetBytes = Buffer.from("expected-bytes");
    const assetHash = types.sha256(assetBytes);
    const assetUri = store.sharedAssetBlobUri(assetHash);
    await sql`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri) VALUES(${assetHash},${assetBytes.length},'text/plain',${assetUri}) ON CONFLICT DO NOTHING`;
    const [asset] = await sql`INSERT INTO shared_assets(scope_type,project_id,logical_key,origin) VALUES('project',${consumer.projectId},'corrupt-input','system') RETURNING id`;
    const [assetVersion] = await sql`INSERT INTO shared_asset_versions(asset_id,version,content_sha256,bytes,content_type,origin)
      VALUES(${asset!.id},1,${assetHash},${assetBytes.length},'text/plain','system') RETURNING id`;
    await sql`INSERT INTO job_shared_asset_versions(job_id,version_id,mount_path,content_sha256)
      VALUES(${consumer.jobId},${assetVersion!.id},'/workspace/.deepsonar/shared/project/corrupt-input',${assetHash})`;
    bytes.set(assetUri, Buffer.from("tampered-bytes"));
    const corruptFeedback = await post("record_knowledge_feedback", {
      usage_ref: corrected.json().usage_ref,
      outcome: "failure",
      evidence_refs: [{ kind: "asset", ref: String(assetVersion!.id), content_hash: assetHash }],
      next_action: "revise",
      reason: "clarify the method",
    });
    assert.equal(corruptFeedback.statusCode, 422, corruptFeedback.body);
    assert.equal(corruptFeedback.json().error_code, "KNOWLEDGE_STORAGE_CORRUPTED");
    assert.equal(corruptFeedback.json().repair.category, "permanent_failure");
    assert.equal(corruptFeedback.json().repair.path, "evidence_refs[0]");

    // No-evidence skip: usage remains feedback_json IS NULL (unknown) while not blocking subsequent valid feedback.
    const [beforeFeedbackUsage] = await sql`SELECT feedback_json FROM project_knowledge_usages WHERE id=${corrected.json().usage_ref}`;
    assert.equal(beforeFeedbackUsage?.feedback_json, null);

    // Valid feedback using exact knowledge_source_refs from emit_fact succeeds.
    const feedback = { usage_ref: corrected.json().usage_ref, outcome: "failure",
      evidence_refs: [factRef!, evidenceRef!], next_action: "revise", reason: "clarify the method" };
    const keyA = randomUUID(), keyB = randomUUID();
    const acceptedFeedback = await post("record_knowledge_feedback", feedback, keyA);
    assert.equal(acceptedFeedback.statusCode, 200, acceptedFeedback.body);
    assert.equal(acceptedFeedback.json().accepted, true);
    assert.equal(acceptedFeedback.json().state, "recorded");
    assert.equal(Object.hasOwn(acceptedFeedback.json(), "work_ref"), false);
    const [originalUsage] = await sql`SELECT feedback_json FROM project_knowledge_usages WHERE id=${feedback.usage_ref}`;
    const originalWork = await sql`SELECT id,trigger_key,input_manifest_json,reason FROM project_knowledge_work WHERE origin_job_id=${consumer.jobId} ORDER BY id`;
    assert.equal(originalWork.length, 0, "accepted feedback must not create work outside project collection");
    // #1321 r3：同内容重试用新 key 时，不得因为服务端写入时间不同而被判成冲突。
    const retryKey = randomUUID();
    const retriedSameContent = await post("record_knowledge_feedback", feedback, retryKey);
    assert.equal(retriedSameContent.statusCode, 200, retriedSameContent.body);
    assert.equal(retriedSameContent.json().accepted, true, "同业务内容的重试必须被接受");
    // 新记录重试不得改写已接受的写入时间（评审 r4）。
    const afterRetry = (await sql`SELECT feedback_json FROM project_knowledge_usages WHERE id=${feedback.usage_ref}`)[0] as
      { feedback_json: Record<string, unknown> };
    assert.equal(afterRetry.feedback_json.recorded_at, (originalUsage.feedback_json as Record<string, unknown>).recorded_at,
      "同内容重试不得改写已接受反馈的写入时间");
    // 历史记录（feedback_json 里没有 recorded_at）与同内容请求等价，同样不得判冲突。
    await sql`UPDATE project_knowledge_usages
      SET feedback_json = ${sql.json({ outcome: "failure", next_action: "revise", reason: "clarify the method",
        evidence_refs: feedback.evidence_refs } as never)}
      WHERE id = ${feedback.usage_ref}`;
    const legacyKey = randomUUID();
    const legacyRetry = await post("record_knowledge_feedback", feedback, legacyKey);
    assert.equal(legacyRetry.statusCode, 200, legacyRetry.body);
    assert.equal(legacyRetry.json().accepted, true, "没有服务端写入时间的旧记录不得被当成冲突");
    // 旧记录重试不得补造写入时间（未真正写入时 UPDATE 不生效），并以此作为后续「冲突不写库」的比较基准。
    const legacyShape = (await sql`SELECT feedback_json FROM project_knowledge_usages WHERE id=${feedback.usage_ref}`)[0] as
      { feedback_json: Record<string, unknown> };
    assert.equal(Object.hasOwn(legacyShape.feedback_json, "recorded_at"), false,
      "旧记录重试不得补造服务端写入时间");
    const conflictingFeedback = await post("record_knowledge_feedback", { ...feedback, reason: "replace the prior reason" }, keyB);
    assert.equal(conflictingFeedback.statusCode, 422, conflictingFeedback.body);
    const refusal = conflictingFeedback.json();
    assert.equal(refusal.error_code, "KNOWLEDGE_IDEMPOTENCY_CONFLICT");
    assert.equal(refusal.retryable, false);
    assert.equal(refusal.repair.category, "permanent_failure");
    assert.match(refusal.repair.next_action, /stop/i);
    assert.doesNotMatch(refusal.repair.next_action, /get_knowledge_receipt/,
      "the rejected new key has no knowledge receipt to retrieve");
    assert.equal((await sql`SELECT id FROM project_knowledge_receipts WHERE job_id=${consumer.jobId} AND idempotency_key=${keyB}`).length, 0);
    assert.equal((await sql`SELECT id FROM events WHERE job_id=${consumer.jobId} AND event_id=${types.knowledgeEventId(consumer.jobId, keyB)}`).length, 0,
      "rejected feedback rolls back its event as well as the receipt");
    assert.deepEqual((await sql`SELECT feedback_json FROM project_knowledge_usages WHERE id=${feedback.usage_ref}`)[0], legacyShape,
      "冲突提交不得改写已有反馈（以模拟旧记录后的快照为基准）");
    assert.deepEqual(await sql`SELECT id,trigger_key,input_manifest_json,reason FROM project_knowledge_work WHERE origin_job_id=${consumer.jobId} ORDER BY id`, originalWork);
    const conflictingKeyA = await post("record_knowledge_feedback", { ...feedback, reason: "replace the prior reason" }, keyA);
    assert.equal(conflictingKeyA.statusCode, 422, conflictingKeyA.body);
    assert.equal(conflictingKeyA.json().error_code, "KNOWLEDGE_IDEMPOTENCY_CONFLICT");
    assert.equal(conflictingKeyA.json().retryable, false);
    assert.equal(conflictingKeyA.json().repair.category, "model_correctable");
    assert.match(conflictingKeyA.json().repair.next_action, /get_knowledge_receipt.*original idempotency_key/);
    const receiptA = await post("get_knowledge_receipt", { idempotency_key: keyA });
    assert.equal(receiptA.statusCode, 200, receiptA.body);
    assert.deepEqual(receiptA.json().result, acceptedFeedback.json(), "key A retains its original accepted result");
    const missingReceiptB = await post("get_knowledge_receipt", { idempotency_key: keyB });
    assert.equal(missingReceiptB.statusCode, 422, missingReceiptB.body);
    assert.equal(missingReceiptB.json().error_code, "KNOWLEDGE_SCOPE_DENIED");

    await sql`UPDATE project_knowledge_grants SET revoked_at=now() WHERE id=${grant.id}`;
    const revoked = await post("pull_skill", input);
    assert.equal(check(revoked, "KNOWLEDGE_REVOKED").repair.category, "permanent_failure");
    assert.equal((await sql`SELECT count(*)::int AS n FROM project_knowledge_usages WHERE job_id=${consumer.jobId}`)[0].n, 1,
      "revoked pull cannot add usage or erase prior evidence");

    // Token admission currently checks Job status, not Attempt status/lease.
    // Both Knowledge application and Skill runtime must reject these reachable requests.
    for (const operation of ["pull_skill", "search_project_knowledge"]) {
      await sql`UPDATE job_attempts SET cancel_requested=true,cancel_requested_at=now() WHERE id=${consumer.attemptId}`;
      assert.equal(check(await post(operation, operation === "pull_skill" ? input : {}), "KNOWLEDGE_JOB_INACTIVE", operation).repair.category, "permanent_failure");
      await sql`UPDATE job_attempts SET cancel_requested=false,status='interrupted' WHERE id=${consumer.attemptId}`;
      check(await post(operation, operation === "pull_skill" ? input : {}), "KNOWLEDGE_JOB_INACTIVE", operation);
      await sql`UPDATE job_attempts SET status='active' WHERE id=${consumer.attemptId}`;
      await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=${consumer.jobId}`;
      check(await post(operation, operation === "pull_skill" ? input : {}), "KNOWLEDGE_JOB_INACTIVE", operation);
      await sql`UPDATE jobs SET lease_expires_at=now()+interval '1 hour' WHERE id=${consumer.jobId}`;
    }

    // Outer admission wins: these are not domain-to-runtime reachability claims.
    const before = calls;
    await api.revokeJobCapabilityTokens(consumer.jobId);
    const tokenRevoked = await post("pull_skill", input);
    assert.equal(tokenRevoked.statusCode, 401, tokenRevoked.body);
    assert.equal(tokenRevoked.json().error_code, "CAPABILITY_TOKEN_REVOKED");
    assert.equal(calls, before);

    const cancelledConsumer = await support.seedKnowledgeJob(sql, undefined, ["pull_skill"]);
    const cancelledToken = await api.mintJobCapabilityToken(cancelledConsumer.jobId);
    api.registerRuntimeHandler(cancelledConsumer.jobId, context => { calls++; return runtime(context); }, ["pull_skill"]);
    registered.push(cancelledConsumer.jobId);
    await sql`UPDATE jobs SET status='cancelled' WHERE id=${cancelledConsumer.jobId}`;
    const terminal = await app.inject({ method: "POST",
      url: `/control/v1/jobs/${cancelledConsumer.jobId}/operations/pull_skill`,
      headers: { authorization: `Bearer ${cancelledToken.token}`, "idempotency-key": randomUUID(), "content-type": "application/json" },
      payload: JSON.stringify(input),
    });
    assert.equal(terminal.statusCode, 409, terminal.body);
    assert.equal(terminal.json().error_code, "CAPABILITY_JOB_NOT_ACTIVE");
    assert.equal(calls, before);
  } finally {
    for (const id of registered) api.unregisterRuntimeHandler(id);
    store.setSharedAssetBlobStoreForTests(null);
    await app.close(); await sql.end({ timeout: 5 });
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 });
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MigrationConnection } from "./migration-runner.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
test("repair tokens use durable Gateway accounting across rejection, restart, concurrency and unknown outcomes", { skip: !databaseUrl }, async () => {
  const adminUrl = new URL(databaseUrl!); adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const name = `repair_budget_${process.pid}_${Date.now()}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(databaseUrl!); url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString(); process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
  process.env.DEEPSONAR_REPAIR_MAX_TOKENS = "10";
  const [{ default: Fastify }, { sql, migrate }, api, gateway, { config }, { encryptSecret }, { createAttempt }, budgetApi] = await Promise.all([
    import("fastify"), import("./db.js"), import("./domains/platform-api/index.js"), import("./gateway.js"),
    import("./config.js"), import("./credentials.js"), import("./domains/job-attempt/application.js"),
    import("./domains/event-ingestion/repair-token-budget.js"),
  ]);
  const { freezeGatewayProviderBinding } = await import("./gateway-provider-binding.js");
  const upstream = Fastify(), app = Fastify();
  let calls = 0, responseTokens = 6, responseStatus = 200, malformed = false;
  let disconnect = false;
  let lastOutputLimit: unknown;
  let entered: (() => void) | undefined, release: Promise<void> | undefined;
  upstream.post("/v1/chat/completions", async (req, reply) => {
    lastOutputLimit = (req.body as Record<string, unknown>).max_completion_tokens;
    reply.code(responseStatus);
    calls++; entered?.(); await release;
    if (disconnect) {
      reply.hijack();
      reply.raw.destroy();
      return;
    }
    return malformed ? { choices: [{ message: { content: '{"usage":{"total_tokens":0}}' } }] }
      : { object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { content: "fixture" } }],
        usage: { prompt_tokens: responseTokens, completion_tokens: 0, total_tokens: responseTokens } };
  });
  try {
    await migrate(); await upstream.listen({ port: 0, host: "127.0.0.1" });
    gateway.registerGateway(app); api.registerPlatformControlRoutes(app); await app.ready();
    const address = upstream.server.address(); assert.ok(address && typeof address !== "string");
    const projectId = randomUUID(), credentialId = randomUUID(), encrypted = encryptSecret("offline-fixture-only");
    await sql`INSERT INTO projects(id,name) VALUES(${projectId},'repair token fixture')`;
    await sql`INSERT INTO credentials(id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,public_metadata_json)
      VALUES(${credentialId},'offline','llm_provider','openai',${encrypted.ciphertext},${encrypted.nonce},${encrypted.auth_tag},
      'offline','only',${sql.json({ base_url: `http://127.0.0.1:${address.port}` })})`;
    const [boundCredential] = await sql`SELECT * FROM credentials WHERE id=${credentialId}`;
    const binding = freezeGatewayProviderBinding(boundCredential as never);
    const setup = async (cap = 10, maxTokens?: number, maxRequests = 100) => {
      Object.assign(config.gateway, { repairMaxTokens: cap });
      const jobId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${jobId},${projectId},'audit','running',${sql.json({ name: "audit", agent_cli: "claude-code", runtime_knobs: { job_token_max_requests: 0, stall_sec: 600, timeout_sec: 3600, provision_timeout_sec: 600, sources: {} }, platform_tools: ["mark_job_done"], credential_id: credentialId, credential_provider: "openai", settings_config_json: {}, gateway_provider_binding: binding })},now(),3600,now()+interval '1 hour')`;
      const attempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
      const grant = await api.mintJobCapabilityToken(jobId);
      const mint = () => gateway.mintJobToken({ jobId, projectId, credentialId, maxRequests, maxTokens });
      let token = await mint();
      api.registerRuntimeHandler(jobId, () => ({ completion_prepared: true }), ["mark_job_done"]);
      const propose = (revision: number, summary: string, key = randomUUID()) => app.inject({ method: "POST",
        url: `/control/v1/jobs/${jobId}/operations/mark_job_done`, headers: { authorization: `Bearer ${grant.token}`,
          "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) }, payload: { summary } });
      const state = async () => (await app.inject({ method: "GET", url: `/control/v1/jobs/${jobId}/operations/mark_job_done`,
        headers: { authorization: `Bearer ${grant.token}` } })).json().execution_state;
      const request = (extra: Record<string, unknown> = {}, path = "v1/chat/completions") => app.inject({ method: "POST", url: `/gateway/${path}`,
        headers: { authorization: `Bearer ${token.plaintext}` }, payload: { model: "offline", messages: [], repair_tokens: 0, max_completion_tokens: 1, ...extra } });
      const read = () => sql.begin(tx => budgetApi.readRepairTokenBudget(tx as unknown as typeof sql, jobId));
      const settle = async (count: number) => {
        for (let i = 0; i < 100; i++) {
          const [row] = await sql`SELECT count(*)::int AS n FROM job_usage_ledger WHERE job_id=${jobId}`;
          if (row.n === count) return;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail("Gateway ledger settlement did not complete within the bounded fixture wait");
      };
      return { jobId, attempt, propose, state, request, read, settle, rotate: async () => { token = await mint(); return token.plaintext; } };
    };
    const validation = { jobId: randomUUID(), projectId, credentialId };
    for (const value of [-1, 0.5, NaN, Infinity]) {
      await assert.rejects(gateway.mintJobToken({ ...validation, maxRequests: value }), /maxRequests/);
      await assert.rejects(gateway.mintJobToken({ ...validation, maxTokens: value }), /maxTokens/);
    }
    const unlimitedRequests = await setup(0, 0, 0);
    await sql`UPDATE job_tokens SET used_requests=500 WHERE job_id=${unlimitedRequests.jobId}`;
    assert.equal((await unlimitedRequests.request()).statusCode, 200); await unlimitedRequests.settle(1);
    const [unlimitedCounter] = await sql`SELECT used_requests,status FROM job_tokens WHERE job_id=${unlimitedRequests.jobId}`;
    assert.equal(unlimitedCounter.used_requests, 501); assert.equal(unlimitedCounter.status, "active");

    const ordinaryCap = await setup(0, 10); responseTokens = 4;
    const beforePolicyDenials = calls;
    for (const extra of [{ max_completion_tokens: undefined }, { max_completion_tokens: 11 },
      { max_completion_tokens: 10, stream: true }]) {
      const denied = await ordinaryCap.request(extra);
      assert.equal(denied.statusCode, 409, denied.body);
      assert.equal(denied.json().error.type, "GATEWAY_OUTPUT_BUDGET_REQUIRED");
    }
    assert.equal(calls, beforePolicyDenials, "missing/excess output limits and unobservable streams never reach upstream");
    const [beforePolicyCounter] = await sql`SELECT used_requests FROM job_tokens WHERE job_id=${ordinaryCap.jobId}`;
    assert.equal(beforePolicyCounter.used_requests, 0, "policy rejection rolls back quota reservation");
    assert.equal((await ordinaryCap.request({ max_completion_tokens: 10 })).statusCode, 200); await ordinaryCap.settle(1);
    assert.equal(lastOutputLimit, 10);
    responseTokens = 6;
    await ordinaryCap.rotate();
    assert.equal((await ordinaryCap.request({ max_completion_tokens: 6 })).statusCode, 200); await ordinaryCap.settle(2);
    assert.equal(lastOutputLimit, 6, "ordinary Job cap survives token rotation and includes prior usage");
    const beforeCapDenial = calls;
    assert.equal((await ordinaryCap.request()).json().error.type, "JOB_TOKEN_EXHAUSTED");
    assert.equal(calls, beforeCapDenial);
    const ordinaryUnknown = await setup(0, 10); malformed = true;
    await ordinaryUnknown.request(); await ordinaryUnknown.settle(1); malformed = false;
    assert.equal((await ordinaryUnknown.request()).json().error.type, "JOB_TOKEN_USAGE_UNKNOWN");
    const oldZeroCap = await setup(0);
    await sql`UPDATE job_tokens SET max_tokens=0 WHERE job_id=${oldZeroCap.jobId}`;
    assert.equal((await oldZeroCap.request()).json().error.type, "JOB_TOKEN_EXHAUSTED", "historical frozen zero remains closed");
    responseTokens = 6;
    const first = await setup();
    for (const cap of [undefined, 0, 7]) {
      const minted = await gateway.mintJobToken({ jobId: first.jobId, projectId, credentialId, maxRequests: cap, maxTokens: cap });
      const [stored] = await sql`SELECT max_requests,max_tokens FROM job_tokens WHERE id=${minted.id}`;
      assert.equal(stored.max_requests, Math.min(100, (cap ?? config.gateway.maxRequests) || 100),
        "mint retains the existing finite Job request cap when the requested cap is unlimited");
      assert.equal(stored.max_tokens, cap ? String(cap) : null);
      // These mint fixtures must not introduce a Job-wide ceiling into the repair scenarios below.
      await sql`DELETE FROM job_tokens WHERE id=${minted.id}`;
    }
    assert.equal((await first.request()).statusCode, 200); await first.settle(1);
    assert.equal(await first.read(), null, "normal first model request has no repair charge");
    const rejectionKey = randomUUID();
    assert.equal((await first.propose(0, "x".repeat(8193), rejectionKey)).statusCode, 422);
    assert.equal((await first.read())?.known_tokens, 0);
    Object.assign(config.gateway, { repairMaxTokens: 1000 });
    assert.equal((await first.read())?.limit_tokens, 10, "policy is frozen, not reread from current config");
    assert.equal((await first.request({ max_completion_tokens: 10 })).statusCode, 200); await first.settle(2);
    assert.equal(lastOutputLimit, 10, "explicit client output limit reaches upstream unchanged; self-reported repair cost is ignored");
    assert.equal((await first.read())?.known_tokens, 6);
    assert.equal((await first.propose(0, "x".repeat(8193), rejectionKey)).statusCode, 422);
    const rotatedToken = await first.rotate();
    const restarted = postgres(url.toString(), { max: 1 });
    assert.equal((await budgetApi.readRepairTokenBudget(restarted as unknown as typeof sql, first.jobId))?.remaining_tokens, 4);
    await restarted.end();
    responseTokens = 4;
    // A fresh Gateway process has no previous module state or pooled connections.
    const restartedGateway = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import Fastify from 'fastify';
      const {registerGateway}=await import(process.env.REPAIR_FIXTURE_GATEWAY);
      const {sql}=await import(process.env.REPAIR_FIXTURE_DB);
      const app=Fastify(); registerGateway(app);
      const result=await app.inject({method:'POST',url:'/gateway/v1/chat/completions',
        headers:{authorization:'Bearer '+process.env.REPAIR_FIXTURE_TOKEN},payload:{model:'offline',messages:[],max_completion_tokens:4}});
      console.log(JSON.stringify({status:result.statusCode}));
      await app.close(); await sql.end({timeout:5});
    `], { timeout: 10000, cwd: new URL("../", import.meta.url), env: { ...process.env, REPAIR_FIXTURE_TOKEN: rotatedToken,
      REPAIR_FIXTURE_GATEWAY: new URL("./gateway.ts", import.meta.url).href,
      REPAIR_FIXTURE_DB: new URL("./db.ts", import.meta.url).href } });
    assert.equal(JSON.parse(restartedGateway.stdout).status, 200); await first.settle(3);
    assert.equal(lastOutputLimit, 4);
    const before = calls;
    const exhausted = await first.request();
    assert.equal(exhausted.statusCode, 409); assert.equal(exhausted.json().error.type, "REPAIR_TOKEN_EXHAUSTED");
    assert.equal(calls, before, "denied request never reaches upstream");
    assert.equal((await first.propose(1, "valid completion")).json().error_code, "REPAIR_TOKEN_EXHAUSTED");
    assert.equal((await first.read())?.known_tokens, 10, "same-key replay and a new token do not reset cost");

    const concurrent = await setup(); await concurrent.propose(0, "x".repeat(8193));
    let unblock!: () => void;
    release = new Promise(resolve => { unblock = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const active = concurrent.request();
    try {
      await reached;
      const competing = await concurrent.request();
      assert.equal(competing.json().error.type, "REPAIR_USAGE_PENDING");
      assert.equal((await concurrent.read())?.remaining_tokens, null, "in-flight is not zero usage");
      const pendingKey = randomUUID(), summary = "valid completion";
      const pendingProposal = await concurrent.propose(1, summary, pendingKey);
      assert.equal(pendingProposal.statusCode, 409, pendingProposal.body);
      assert.equal(pendingProposal.json().error_code, "REPAIR_USAGE_PENDING");
      assert.equal(pendingProposal.json().repair.proposal_revision, 1);
      unblock(); await active; await concurrent.settle(1);
      const settledBudget = await concurrent.read();
      assert.equal(settledBudget?.known_tokens, 4);
      assert.equal(settledBudget?.remaining_tokens, 6);
      const replay = await concurrent.propose(1, summary, pendingKey);
      assert.equal(replay.statusCode, 409, replay.body);
      assert.deepEqual(replay.json(), pendingProposal.json(), "settlement never rewrites the original negative receipt");
      const staleRevision = await concurrent.propose(1, summary);
      assert.equal(staleRevision.statusCode, 409, staleRevision.body);
      assert.equal(staleRevision.json().error_code, "COMPLETION_REVISION_CONFLICT", staleRevision.body);
      assert.deepEqual(await concurrent.read(), settledBudget, "receipt replay and revision conflict do not reset repair cost");
      const completed = await concurrent.propose(2, summary);
      assert.equal(completed.statusCode, 200, completed.body);
      assert.equal(completed.json().receipt_status, "persisted_deferred");
      assert.equal((await concurrent.request()).json().error.type, "COMPLETION_ALREADY_ACCEPTED");
    } finally {
      unblock();
      try { await active; } finally { entered = undefined; release = undefined; }
    }

    const unknown = await setup(); await unknown.propose(0, "x".repeat(8193)); malformed = true;
    await unknown.request(); await unknown.settle(1); malformed = false;
    assert.equal((await unknown.read())?.usage_status, "unknown");
    assert.equal((await unknown.read())?.remaining_tokens, null);
    assert.equal((await unknown.request()).json().error.type, "REPAIR_USAGE_UNKNOWN");
    assert.equal((await unknown.propose(1, "valid completion")).json().error_code, "REPAIR_USAGE_UNKNOWN");

    const zero = await setup(); await zero.propose(0, "x".repeat(8193)); responseTokens = 0;
    const beforeAmplification = calls;
    for (const extra of [{ n: 8 }, { best_of: 8 }, { max_tokens: -1 }]) {
      assert.equal((await zero.request(extra)).json().error.type, "REPAIR_PROTOCOL_UNSUPPORTED");
    }
    assert.equal((await zero.request({ prompt: ["first", "second"] }, "v1/completions")).json().error.type, "REPAIR_PROTOCOL_UNSUPPORTED");
    assert.equal(calls, beforeAmplification, "output amplification and batch requests never reach upstream");
    await zero.request(); await zero.settle(1);
    assert.equal((await zero.read())?.usage_status, "known"); assert.equal((await zero.read())?.remaining_tokens, 10);

    const unconfigured = await setup(0);
    const unlimitedRejection = await unconfigured.propose(0, "x".repeat(8193));
    assert.equal(unlimitedRejection.json().repair.remaining_budget.tokens, undefined, "unlimited feedback does not advertise exhausted tokens");
    responseTokens = 2_000_001;
    for (let count = 1; count <= 2; count++) {
      assert.equal((await unconfigured.request({ max_completion_tokens: undefined })).statusCode, 200); await unconfigured.settle(count);
      assert.equal(lastOutputLimit, undefined, "unlimited repair does not inject a zero or finite output cap");
    }
    assert.equal((await unconfigured.read())?.limit_tokens, 0);
    assert.equal((await unconfigured.read())?.remaining_tokens, null);
    assert.equal((await unconfigured.read())?.known_tokens, 4_000_002, "unlimited still records authoritative usage");
    Object.assign(config.gateway, { repairMaxTokens: 1 });
    assert.equal((await unconfigured.read())?.limit_tokens, 0, "unlimited receipt remains frozen after policy changes");
    assert.equal((await unconfigured.propose(1, "correction after unlimited model usage")).statusCode, 200);

    // Historical receipts remain immutable and retain their original closed policy.
    for (const historicalLimit of [null, undefined]) {
      const historical = await setup(0); await historical.propose(0, "x".repeat(8193));
      if (historicalLimit === null) await sql`UPDATE events SET payload_json=jsonb_set(payload_json,'{repair_token_limit}','null'::jsonb)
        WHERE job_id=${historical.jobId} AND type='control_receipt'`;
      else await sql`UPDATE events SET payload_json=payload_json-'repair_token_limit'
        WHERE job_id=${historical.jobId} AND type='control_receipt'`;
      const beforeHistorical = calls;
      assert.equal((await historical.request()).json().error.type, "REPAIR_TOKEN_LIMIT_UNCONFIGURED");
      assert.equal(calls, beforeHistorical);
      assert.equal((await historical.propose(1, "local correction without model cost")).statusCode, 200);
    }

    const totalOnly = await setup(0, 10); responseTokens = 4;
    await totalOnly.request(); await totalOnly.settle(1); await totalOnly.propose(0, "x".repeat(8193));
    responseTokens = 6;
    assert.equal((await totalOnly.request({ max_completion_tokens: 6 })).statusCode, 200); await totalOnly.settle(2);
    assert.equal(lastOutputLimit, 6, "client output limit within the finite Job ceiling is forwarded unchanged");
    assert.equal((await totalOnly.request()).json().error.type, "JOB_TOKEN_EXHAUSTED");

    const total = await setup(10, 3); responseTokens = 3;
    await total.request(); await total.settle(1); await total.propose(0, "x".repeat(8193));
    assert.equal((await total.request()).json().error.type, "JOB_TOKEN_EXHAUSTED");
    const overrun = await setup(10); await overrun.propose(0, "x".repeat(8193)); responseTokens = 11;
    await overrun.request(); await overrun.settle(1);
    assert.equal((await overrun.read())?.known_tokens, 11, "retain actual upstream overrun, never clamp cost");
    assert.equal((await overrun.request()).json().error.type, "REPAIR_TOKEN_EXHAUSTED");

    const failed = await setup(); await failed.propose(0, "x".repeat(8193)); responseStatus = 503;
    const beforeFailure = calls; await failed.request(); await failed.settle(1); responseStatus = 200;
    assert.equal(calls, beforeFailure + 1, "repair performs one upstream attempt, not hidden potentially billable retries");
    assert.equal((await failed.read())?.usage_status, "unknown");
    assert.equal((await failed.request()).json().error.type, "REPAIR_USAGE_UNKNOWN");
    assert.equal((await failed.propose(1, "valid completion after upstream error")).statusCode, 200);
    assert.equal((await failed.read())?.usage_status, "unknown");

    const unlimitedRepair = await setup(0); await unlimitedRepair.propose(0, "x".repeat(8193));
    responseStatus = 503;
    assert.equal((await unlimitedRepair.request()).statusCode, 503);
    await unlimitedRepair.settle(1); responseStatus = 200;
    assert.equal((await unlimitedRepair.read())?.usage_status, "unknown");
    const beforeUnlimitedDenial = calls;
    assert.equal((await unlimitedRepair.request()).json().error.type, "REPAIR_USAGE_UNKNOWN");
    assert.equal(calls, beforeUnlimitedDenial, "不限额修正也不得绕过原有调用准入");

    const { readCompletionRecoveryEvidence } = await import("./domains/job-attempt/recovery.js");
    const readRecovery = async (fixture: typeof unlimitedRepair) => {
      const [job] = await sql`SELECT * FROM jobs WHERE id=${fixture.jobId}`;
      return readCompletionRecoveryEvidence(sql, job, String(fixture.attempt.id));
    };
    const pendingAccounting = await readRecovery(unlimitedRepair);
    assert.equal(pendingAccounting.repairUsageStatus, "unknown");
    assert.deepEqual(pendingAccounting.blocking, { unknown: 1, pending: 0 });
    assert.deepEqual((await unlimitedRepair.state()).allowed_actions, ["correct_proposal"]);
    const { createPiRuntimeRecoveryGuard } = await import("./pi-runtime-recovery-guard.js");
    const recover = createPiRuntimeRecoveryGuard(sql, unlimitedRepair.jobId, String(unlimitedRepair.attempt.id),
      () => ({ done: null, human: null, prepared: false }));
    assert.deepEqual(await recover(), { allowed: false, reason: "unknown_external_effect" });
    assert.equal((await unlimitedRepair.propose(1, "用量待核实，提交有效结果")).statusCode, 200);

    const finiteOrdinary = await setup(0, 10); responseStatus = 503;
    const beforeFiniteFailure = calls;
    assert.equal((await finiteOrdinary.request()).statusCode, 503);
    await finiteOrdinary.settle(1); responseStatus = 200;
    assert.equal(calls, beforeFiniteFailure + 1, "finite ordinary quota prohibits potentially billable hidden retries");
    assert.equal((await finiteOrdinary.request()).json().error.type, "JOB_TOKEN_USAGE_UNKNOWN");
    assert.equal(calls, beforeFiniteFailure + 1, "unknown finite usage blocks further upstream calls");

    const disconnected = await setup();
    const beforeDisconnect = calls;
    disconnect = true;
    try {
      for (let n = 1; n <= 4; n++) {
        assert.equal((await disconnected.request()).statusCode, 502);
        await disconnected.settle(n);
      }
    } finally { disconnect = false; }
    assert.equal(calls, beforeDisconnect + 4, "每笔断线请求只出网一次");
    assert.equal((await disconnected.request()).statusCode, 200);
    await disconnected.settle(5);
    const readCost = () => sql`SELECT l.total_tokens,l.settlement_status,e.status AS effect_status
      FROM job_usage_ledger l JOIN job_attempt_effects e ON e.attempt_id=l.attempt_id AND e.effect_id=l.effect_id
      WHERE l.job_id=${disconnected.jobId} ORDER BY l.request_no`;
    const cost = await readCost();
    assert.equal(cost.length, 5);
    assert.ok(cost.slice(0, 4).every(row => row.settlement_status === "unknown" && row.effect_status === "unknown"));
    assert.equal(cost[4].settlement_status, "settled");
    const summary = "后续模型请求成功，提交有效结果";
    const key = randomUUID();
    await sql`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status)
      VALUES(${String(disconnected.attempt.id)},${disconnected.jobId},'fixture:delivery','canvas_delivery','unknown')`;
    assert.equal((await disconnected.state()).blocker, "effects_require_reconciliation");
    const mixed = await disconnected.propose(0, summary);
    assert.equal(mixed.statusCode, 409, mixed.body);
    assert.equal(mixed.json().error_code, "COMPLETION_EFFECT_UNKNOWN");
    const mixedEvidence = await readRecovery(disconnected);
    assert.deepEqual(mixedEvidence.blocking, { unknown: 5, pending: 0 });
    assert.deepEqual(mixedEvidence.effects.map(effect => effect.effect_kind).sort(), ["canvas_delivery", ...Array(4).fill("gateway_model_request")]);
    await sql`UPDATE job_attempt_effects SET status='settled' WHERE job_id=${disconnected.jobId} AND effect_id='fixture:delivery'`;
    const { ingestEvent } = await import("./core.js");
    const deferred: Parameters<typeof ingestEvent>[1][] = [];
    api.registerRuntimeHandler(disconnected.jobId, context => {
      if (context.completionPhase === "prepare") return { completion_prepared: true };
      if (context.completionPhase === "commit") {
        deferred.push({ v: 1, type: "done", event_id: context.eventId, payload: context.input });
      }
      return {};
    }, ["mark_job_done"]);
    const completed = await disconnected.propose(1, summary, key);
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().receipt_status, "persisted_deferred");
    assert.equal(deferred.length, 1, "首次接受必须送达原执行器");
    // 接受后证据可能改变。同键读取仍返回原回执，但不能交付身份不符的效果。
    await sql`UPDATE job_usage_ledger SET request_no=6 WHERE job_id=${disconnected.jobId} AND request_no=1`;
    assert.equal((await disconnected.state()).blocker, "effects_require_reconciliation");
    assert.deepEqual((await disconnected.propose(1, summary, key)).json(), completed.json());
    assert.equal(deferred.length, 1);
    await sql`UPDATE job_usage_ledger SET request_no=1 WHERE job_id=${disconnected.jobId} AND request_no=6`;
    assert.deepEqual((await disconnected.propose(1, summary, key)).json(), completed.json());
    assert.equal(deferred.length, 2, "原证据恢复一致后，同键重试须再次把原完成交给当前执行器");
    assert.deepEqual(deferred[1], deferred[0]);
    assert.deepEqual((await disconnected.state()).allowed_actions, ["read_receipt", "wait_for_settlement"]);
    assert.equal((await ingestEvent(disconnected.jobId, deferred[0], String(disconnected.attempt.id))).deduped, false);
    assert.equal((await ingestEvent(disconnected.jobId, deferred[1], String(disconnected.attempt.id))).deduped, true);
    const [terminal] = await sql`SELECT j.status AS job, a.status AS attempt,
      (SELECT count(*)::int FROM events WHERE job_id=j.id AND attempt_id=a.id AND type='done') AS done
      FROM jobs j JOIN job_attempts a ON a.job_id=j.id WHERE a.id=${String(disconnected.attempt.id)}`;
    assert.deepEqual({ ...terminal }, { job: "succeeded", attempt: "succeeded", done: 1 });
    const { reconcileJobEffects, runEffectReconcile } = await import("./domains/job-attempt/reconcile-effects-runner.js");
    const migration = sql as unknown as MigrationConnection;
    const reconcile = await reconcileJobEffects(migration, disconnected.jobId, "fixture:job");
    assert.equal(reconcile.applied, 0);
    assert.deepEqual(reconcile.remainingKinds, ["gateway_model_request"]);
    await runEffectReconcile(migration, { action: "apply", operation_id: "fixture:global" });
    assert.deepEqual(await readCost(), cost, "完成和后台对账均保留缺少证据的账目");
    assert.equal(calls, beforeDisconnect + 5, "完成提交不会重发模型请求");

    const ordinaryZero = await setup(); responseTokens = 0;
    assert.equal((await ordinaryZero.request()).statusCode, 200); await ordinaryZero.settle(1);
    const [knownZero] = await sql`SELECT total_tokens,settlement_status FROM job_usage_ledger WHERE job_id=${ordinaryZero.jobId}`;
    assert.equal(knownZero.total_tokens, "0"); assert.equal(knownZero.settlement_status, "settled");
    assert.equal((await ordinaryZero.propose(0, "single successful request with authoritative zero usage")).statusCode, 200);
    const [unlimitedUsage] = await sql`SELECT count(*)::int AS n FROM job_usage_ledger WHERE job_id=${unconfigured.jobId}`;
    assert.equal(unlimitedUsage.n, 2, "unlimited repair uses the existing ledger");

    const replacedAttempt = await setup(); await replacedAttempt.propose(0, "x".repeat(8193));
    await sql`UPDATE job_attempts SET status='interrupted',finished_at=now() WHERE job_id=${replacedAttempt.jobId}`;
    await sql.begin(tx => createAttempt(tx as unknown as typeof sql, replacedAttempt.jobId));
    const beforeReplacement = calls;
    assert.equal((await replacedAttempt.request()).json().error.type, "REPAIR_ATTEMPT_CHANGED");
    assert.equal(calls, beforeReplacement, "another Attempt cannot incur costs against an unresumable completion chain");

    for (const kind of ["cancel", "lease", "timeout"]) {
      const stopped = await setup(); await stopped.propose(0, "x".repeat(8193));
      if (kind === "cancel") await sql`UPDATE job_attempts SET cancel_requested=true,cancel_requested_at=now() WHERE job_id=${stopped.jobId}`;
      if (kind === "lease") await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 minute' WHERE id=${stopped.jobId}`;
      if (kind === "timeout") await sql`UPDATE jobs SET started_at=now()-interval '2 hours' WHERE id=${stopped.jobId}`;
      assert.equal((await stopped.request()).json().error.type, "REPAIR_JOB_INACTIVE");
    }
    const lostSettlement = await setup(); await lostSettlement.propose(0, "x".repeat(8193));
    await sql.unsafe("CREATE FUNCTION reject_usage_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'offline settlement failure'; END $$");
    await sql.unsafe("CREATE TRIGGER reject_usage_fixture BEFORE INSERT ON job_usage_ledger FOR EACH ROW EXECUTE FUNCTION reject_usage_fixture()");
    const originalError = console.error;
    let sawFailure!: () => void;
    const failure = new Promise<void>(resolve => { sawFailure = resolve; });
    console.error = (...args: unknown[]) => {
      if (String(args[0]).startsWith("[gateway] 模型请求结算失败")) sawFailure();
      else originalError(...args);
    };
    try { await lostSettlement.request(); await Promise.race([failure,
      new Promise((_, reject) => setTimeout(() => reject(new Error("missing settlement failure")), 2000))]); }
    finally { console.error = originalError; }
    await sql.unsafe("DROP TRIGGER reject_usage_fixture ON job_usage_ledger");
    assert.equal((await lostSettlement.request()).json().error.type, "REPAIR_USAGE_PENDING", "failed ledger write retains durable reservation");
  } finally {
    await app.close(); await upstream.close(); await sql.end({ timeout: 5 });
    await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 });
  }
});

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
  const [{ default: Fastify }, { sql, migrate }, api, gateway, { config }, { encryptSecret }, { createAttempt }, { admitRepairGeneration }, budgetApi] = await Promise.all([
    import("fastify"), import("./db.js"), import("./domains/platform-api/index.js"), import("./gateway.js"),
    import("./config.js"), import("./credentials.js"), import("./domains/job-attempt/application.js"),
    import("./domains/job-attempt/repair-generation.js"),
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
  upstream.post("/v1/messages", async (_req, reply) => {
    calls++; entered?.(); await release;
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    reply.raw.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_creation_input_tokens":4,"cache_read_input_tokens":3,"output_tokens":1}}}\n\n', () => {
      setTimeout(() => reply.raw.destroy(), 30);
    });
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
    const setup = async (cap = 10, maxTokens?: number, maxRequests = 100, snapshotExtra: Record<string, unknown> = {}) => {
      Object.assign(config.gateway, { repairMaxTokens: cap });
      const jobId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${jobId},${projectId},'audit','running',${sql.json({ name: "audit", agent_cli: "pi", pi_extensions: [], runtime_knobs: { job_token_max_requests: 0, gateway_model_retries: 1, stall_sec: 600, timeout_sec: 3600, provision_timeout_sec: 600, sources: {} }, platform_tools: ["mark_job_done"], credential_id: credentialId, credential_provider: "openai", settings_config_json: {}, gateway_provider_binding: binding, ...snapshotExtra })},now(),3600,now()+interval '1 hour')`;
      const attempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
      const grant = await api.mintJobCapabilityToken(jobId);
      const mint = () => gateway.mintJobToken({ jobId, projectId, credentialId, maxRequests, maxTokens });
      let token = await mint();
      api.registerRuntimeHandler(jobId, () => ({ completion_prepared: true }), ["mark_job_done"]);
      const propose = (revision: number, summary: string, key = randomUUID()) => app.inject({ method: "POST",
        url: `/control/v1/jobs/${jobId}/operations/mark_job_done`, headers: { authorization: `Bearer ${grant.token}`,
          "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) }, payload: { summary } });
      const request = (extra: Record<string, unknown> = {}, path = "v1/chat/completions", extraHeaders: Record<string, string> = {}) => app.inject({ method: "POST", url: `/gateway/${path}`,
        headers: { authorization: `Bearer ${token.plaintext}`, ...extraHeaders }, payload: { model: "offline", messages: [], repair_tokens: 0, max_completion_tokens: 1, ...extra } });
      const allowance = () => app.inject({ method: "GET", url: "/gateway/_allowance", headers: { authorization: `Bearer ${token.plaintext}` } });
      const read = () => sql.begin(tx => budgetApi.readRepairTokenBudget(tx as unknown as typeof sql, jobId));
      const settle = async (count: number) => {
        for (let i = 0; i < 100; i++) {
          const [row] = await sql`SELECT count(*)::int AS n FROM job_usage_ledger WHERE job_id=${jobId}`;
          if (row.n === count) return;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail("Gateway ledger settlement did not complete within the bounded fixture wait");
      };
      return { jobId, attempt, propose, request, allowance, read, settle, rotate: async () => { token = await mint(); return token.plaintext; } };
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
      const pendingAllowance = await concurrent.allowance();
      assert.equal(pendingAllowance.statusCode, 409, pendingAllowance.body);
      assert.equal(pendingAllowance.json().error.type, "REPAIR_USAGE_PENDING");
      assert.equal((await concurrent.read())?.remaining_tokens, null, "in-flight is not zero usage");
      const pendingKey = randomUUID(), summary = "valid completion";
      const pendingProposal = await concurrent.propose(1, summary, pendingKey);
      assert.equal(pendingProposal.statusCode, 409, pendingProposal.body);
      assert.equal(pendingProposal.json().error_code, "COMPLETION_GATEWAY_REQUEST_INFLIGHT");
      assert.equal(pendingProposal.json().retryable, true);
      assert.equal(pendingProposal.json().repair.category, "transient_retryable");
      unblock(); await active; await concurrent.settle(1);
      const settledBudget = await concurrent.read();
      assert.equal(settledBudget?.known_tokens, 4);
      assert.equal(settledBudget?.remaining_tokens, 6);
      const completed = await concurrent.propose(1, summary, pendingKey);
      assert.equal(completed.statusCode, 200, completed.body);
      assert.equal(completed.json().receipt_status, "persisted_deferred");
      assert.deepEqual((await concurrent.propose(1, summary, pendingKey)).json(), completed.json());
      assert.deepEqual(await concurrent.read(), settledBudget, "completion retry and replay do not reset repair cost");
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
    const unknownKey = randomUUID(), unknownSummary = "valid completion";
    const unknownProposal = await unknown.propose(1, unknownSummary, unknownKey);
    assert.equal(unknownProposal.statusCode, 409, unknownProposal.body);
    assert.equal(unknownProposal.json().error_code, "REPAIR_USAGE_UNKNOWN");
    assert.equal(unknownProposal.json().repair.proposal_revision, 1);
    await sql`UPDATE job_attempt_effects SET status='settled', settlement_json=jsonb_build_object('result','settled','backfilled',true)
      WHERE job_id=${unknown.jobId} AND status!='settled'`;
    await sql`UPDATE job_usage_ledger SET settlement_status='settled', total_tokens=4
      WHERE job_id=${unknown.jobId} AND settlement_status!='settled'`;
    const unknownSettledBudget = await unknown.read();
    assert.equal(unknownSettledBudget?.known_tokens, 4);
    assert.equal(unknownSettledBudget?.remaining_tokens, 6);
    const replay = await unknown.propose(1, unknownSummary, unknownKey);
    assert.equal(replay.statusCode, 409, replay.body);
    assert.deepEqual(replay.json(), unknownProposal.json(), "settlement never rewrites the original negative receipt");
    const staleRevision = await unknown.propose(1, unknownSummary);
    assert.equal(staleRevision.statusCode, 409, staleRevision.body);
    assert.equal(staleRevision.json().error_code, "COMPLETION_REVISION_CONFLICT", staleRevision.body);
    assert.deepEqual(await unknown.read(), unknownSettledBudget, "receipt replay and revision conflict do not reset repair cost");
    const unknownCompleted = await unknown.propose(2, unknownSummary);
    assert.equal(unknownCompleted.statusCode, 200, unknownCompleted.body);
    assert.equal(unknownCompleted.json().receipt_status, "persisted_deferred");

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

    // Bucket 3 (ADR 0027 Option A): explicit 0 (unlimited) permits a new request after accounting-pending unknown,
    // while keeping the original request unknown, unreplayable, and preserving non-accounting / historical-null / deadline gates.
    const unlimitedRepair = await setup(0); await unlimitedRepair.propose(0, "x".repeat(8193));
    const unknownReqId = randomUUID();
    responseStatus = 503;
    assert.equal((await unlimitedRepair.request({}, "v1/chat/completions", { "x-deepsonar-request-id": unknownReqId })).statusCode, 503);
    await unlimitedRepair.settle(1); responseStatus = 200;
    assert.equal((await unlimitedRepair.read())?.usage_status, "unknown");
    const beforeReplayDenial = calls;
    const dupReplay = await unlimitedRepair.request({}, "v1/chat/completions", { "x-deepsonar-request-id": unknownReqId });
    assert.equal(dupReplay.statusCode, 403);
    assert.equal(dupReplay.json().error.type, "duplicate_gateway_request_id");
    const recoveryReplay = await unlimitedRepair.request({}, "v1/chat/completions", {
      "x-deepsonar-request-id": randomUUID(), "x-deepsonar-retry-of": unknownReqId,
    });
    assert.equal(recoveryReplay.statusCode, 403);
    assert.equal(recoveryReplay.json().error.type, "gateway_recovery_effect_unresolved");
    assert.equal(calls, beforeReplayDenial, "原未知请求不得被重放或走无启动恢复通道");
    responseTokens = 7;
    assert.equal((await unlimitedRepair.request({}, "v1/chat/completions", { "x-deepsonar-request-id": randomUUID() })).statusCode, 200);
    await unlimitedRepair.settle(2);
    assert.equal((await unlimitedRepair.read())?.usage_status, "unknown", "新请求成功不得把原未知用量改写成 known");
    assert.equal((await unlimitedRepair.read())?.known_tokens, 7);
    const unlimitedRows = await sql`SELECT e.status AS effect_status, l.settlement_status
      FROM job_attempt_effects e JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
      WHERE e.job_id=${unlimitedRepair.jobId} ORDER BY l.request_no`;
    assert.equal(unlimitedRows[0].effect_status, "unknown");
    assert.equal(unlimitedRows[0].settlement_status, "unknown");
    assert.equal(unlimitedRows[1].effect_status, "settled");
    assert.equal(unlimitedRows[1].settlement_status, "settled");

    // Explicit 0 still rejects non-accounting unknown (e.g. 200 without usage) and historical null stays closed even on unknown.
    const unlimitedNotReported = await setup(0); await unlimitedNotReported.propose(0, "x".repeat(8193));
    malformed = true;
    await unlimitedNotReported.request(); await unlimitedNotReported.settle(1); malformed = false;
    assert.equal((await unlimitedNotReported.request()).json().error.type, "REPAIR_USAGE_UNKNOWN");
    const historicalUnknown = await setup(0); await historicalUnknown.propose(0, "x".repeat(8193));
    responseStatus = 503; await historicalUnknown.request(); await historicalUnknown.settle(1); responseStatus = 200;
    await sql`UPDATE events SET payload_json=jsonb_set(payload_json,'{repair_token_limit}','null'::jsonb)
      WHERE job_id=${historicalUnknown.jobId} AND type='control_receipt'`;
    assert.equal((await historicalUnknown.request()).json().error.type, "REPAIR_TOKEN_LIMIT_UNCONFIGURED");

    // Bucket 1 (ADR 0027 Option A): finite cap + verified endpoint/model/protocol upper bound reserves atomically
    // without settling, prevents concurrent double-spend, exhausts conservatively, and releases cleanly on late backfill.
    const verifiedBoundSnapshot = (protocol: "chat/completions" | "messages") => ({
      provider_model: { passthrough: false, health_status: "verified" },
      model_budget: {
        context_window_tokens: { configured: null, declared: 1024, effective: 1024, source: "provider_declared" },
        max_output_tokens: { configured: null, declared: 1024, effective: 1024, source: "provider_declared" },
        catalog_revision: "2026-12-09T00:00:00Z",
      },
      repair_billing_upper_bound: {
        schema: "deepsonar.verified-billing-upper-bound/v1",
        verification_source: "platform_verified_endpoint_contract",
        provider: "openai",
        model: "offline",
        protocol,
        endpoint_origin: `http://127.0.0.1:${address.port}`,
        max_input_and_cache_tokens: 1024,
      },
    });
    const frozenBudgetSnapshot = verifiedBoundSnapshot("chat/completions");
    const bounded = await setup(3000, undefined, 100, frozenBudgetSnapshot);
    await bounded.propose(0, "x".repeat(8193));
    disconnect = true;
    try { assert.equal((await bounded.request({ max_completion_tokens: 100 })).statusCode, 502); }
    finally { disconnect = false; }
    await bounded.settle(1);
    const afterFirstDisconnect = await bounded.read();
    assert.equal(afterFirstDisconnect?.usage_status, "unknown");
    assert.equal(afterFirstDisconnect?.known_tokens, 0);
    assert.equal(afterFirstDisconnect?.reserved_tokens, 1124);
    assert.equal(afterFirstDisconnect?.remaining_tokens, 1876);
    assert.deepEqual((await budgetApi.readRepairTokenBudgets(sql, [bounded.jobId])).get(bounded.jobId), afterFirstDisconnect);
    const allowanceAfterDisconnect = await bounded.allowance();
    assert.equal(allowanceAfterDisconnect.statusCode, 200);
    assert.deepEqual(allowanceAfterDisconnect.json(), { remaining_tokens: 1876, policy_required: true });

    // Concurrent requests under bounded reservation cannot double-spend the remaining allowance.
    let unblockBounded!: () => void;
    release = new Promise(resolve => { unblockBounded = resolve; });
    const reachedBounded = new Promise<void>(resolve => { entered = resolve; });
    responseTokens = 200;
    const inFlightBounded = bounded.request({ max_completion_tokens: 100 });
    try {
      await reachedBounded;
      assert.equal((await bounded.request({ max_completion_tokens: 100 })).json().error.type, "REPAIR_USAGE_PENDING");
      unblockBounded();
      assert.equal((await inFlightBounded).statusCode, 200);
      await bounded.settle(2);
    } finally {
      unblockBounded();
      try { await inFlightBounded; } finally { entered = undefined; release = undefined; }
    }
    const afterSettledSecond = await bounded.read();
    assert.equal(afterSettledSecond?.usage_status, "unknown");
    assert.equal(afterSettledSecond?.known_tokens, 200);
    assert.equal(afterSettledSecond?.reserved_tokens, 1124);
    assert.equal(afterSettledSecond?.remaining_tokens, 1676);

    // Pre-flight bound check under finite cap + unknown usage:
    // remaining (1676) < incoming bound (1024 + 653 = 1677) -> REPAIR_TOKEN_EXHAUSTED before incrementing quota, writing effect, or calling upstream.
    const beforeOverBoundCalls = calls;
    const [beforeOverBoundCounter] = await sql`SELECT used_requests FROM job_tokens WHERE job_id=${bounded.jobId}`;
    const [beforeOverBoundEffects] = await sql`SELECT count(*)::int AS n FROM job_attempt_effects WHERE job_id=${bounded.jobId}`;
    const overBound = await bounded.request({ max_completion_tokens: 653 });
    assert.equal(overBound.statusCode, 409);
    assert.equal(overBound.json().error.type, "REPAIR_TOKEN_EXHAUSTED");
    assert.equal(calls, beforeOverBoundCalls, "remaining < bound must reject before upstream");
    const [afterOverBoundCounter] = await sql`SELECT used_requests FROM job_tokens WHERE job_id=${bounded.jobId}`;
    const [afterOverBoundEffects] = await sql`SELECT count(*)::int AS n FROM job_attempt_effects WHERE job_id=${bounded.jobId}`;
    assert.equal(afterOverBoundCounter.used_requests, beforeOverBoundCounter.used_requests);
    assert.equal(afterOverBoundEffects.n, beforeOverBoundEffects.n);
    // Unbounded incoming request (e.g. server tool) under finite cap + unknown usage -> REPAIR_USAGE_UNKNOWN before upstream.
    const unboundedIncoming = await bounded.request({ max_completion_tokens: 100, tools: [{ type: "web_search" }] });
    assert.equal(unboundedIncoming.statusCode, 409);
    assert.equal(unboundedIncoming.json().error.type, "REPAIR_USAGE_UNKNOWN");
    assert.equal(calls, beforeOverBoundCalls, "unbounded incoming request must reject before upstream");

    // Exact boundary: remaining (1676) === incoming bound (1024 + 652 = 1676) is admitted; disconnect exhausts cap exactly at 3000.
    disconnect = true;
    try { assert.equal((await bounded.request({ max_completion_tokens: 652 })).statusCode, 502); }
    finally { disconnect = false; }
    await bounded.settle(3);
    assert.equal(calls, beforeOverBoundCalls + 1, "remaining === bound is admitted exactly once");
    const afterExhaustion = await bounded.read();
    assert.equal(afterExhaustion?.usage_status, "unknown");
    assert.equal(afterExhaustion?.reserved_tokens, 2800);
    assert.equal(afterExhaustion?.remaining_tokens, 0);
    const beforeBoundedExhaust = calls;
    assert.equal((await bounded.request({ max_completion_tokens: 1 })).json().error.type, "REPAIR_TOKEN_EXHAUSTED");
    assert.equal(calls, beforeBoundedExhaust);

    // Late authoritative backfill replaces conservative reservations with actual tokens (no double-counting).
    await sql`UPDATE job_attempt_effects SET status='settled', settlement_json=jsonb_build_object('result','settled','backfilled',true)
      WHERE job_id=${bounded.jobId} AND status='unknown'`;
    await sql`UPDATE job_usage_ledger SET settlement_status='settled', total_tokens=CASE WHEN request_no=1 THEN 50 ELSE 150 END
      WHERE job_id=${bounded.jobId} AND settlement_status='unknown'`;
    const afterBackfill = await bounded.read();
    assert.equal(afterBackfill?.usage_status, "known");
    assert.equal(afterBackfill?.known_tokens, 400);
    assert.equal(afterBackfill?.reserved_tokens, undefined);
    assert.equal(afterBackfill?.remaining_tokens, 2600);
    responseTokens = 10;
    assert.equal((await bounded.request({ max_completion_tokens: 100 })).statusCode, 200);
    await bounded.settle(4);

    // Non-passthrough /models catalog declaration ONLY (without verified endpoint/model/protocol upper bound)
    // MUST stay REPAIR_USAGE_UNKNOWN under finite cap without incrementing used_requests, writing effect, or calling upstream.
    const modelsDeclaredOnly = await setup(3000, undefined, 100, {
      provider_model: { passthrough: false, health_status: "verified" },
      model_budget: {
        context_window_tokens: { configured: null, declared: 1024, effective: 1024, source: "provider_declared" },
        max_output_tokens: { configured: null, declared: 1024, effective: 1024, source: "provider_declared" },
        catalog_revision: "2026-12-09T00:00:00Z",
      },
    });
    await modelsDeclaredOnly.propose(0, "x".repeat(8193));
    disconnect = true;
    try { assert.equal((await modelsDeclaredOnly.request({ max_completion_tokens: 100 })).statusCode, 502); }
    finally { disconnect = false; }
    await modelsDeclaredOnly.settle(1);
    const afterModelsOnlyDisconnect = await modelsDeclaredOnly.read();
    assert.equal(afterModelsOnlyDisconnect?.usage_status, "unknown");
    assert.equal(afterModelsOnlyDisconnect?.reserved_tokens, undefined);
    assert.equal(afterModelsOnlyDisconnect?.remaining_tokens, null);
    const beforeModelsOnlyCalls = calls;
    const [beforeModelsOnlyCounter] = await sql`SELECT used_requests FROM job_tokens WHERE job_id=${modelsDeclaredOnly.jobId}`;
    const [beforeModelsOnlyEffects] = await sql`SELECT count(*)::int AS n FROM job_attempt_effects WHERE job_id=${modelsDeclaredOnly.jobId}`;
    const modelsOnlyDenied = await modelsDeclaredOnly.request({ max_completion_tokens: 100 });
    assert.equal(modelsOnlyDenied.statusCode, 409);
    assert.equal(modelsOnlyDenied.json().error.type, "REPAIR_USAGE_UNKNOWN");
    const [afterModelsOnlyCounter] = await sql`SELECT used_requests FROM job_tokens WHERE job_id=${modelsDeclaredOnly.jobId}`;
    const [afterModelsOnlyEffects] = await sql`SELECT count(*)::int AS n FROM job_attempt_effects WHERE job_id=${modelsDeclaredOnly.jobId}`;
    assert.equal(afterModelsOnlyCounter.used_requests, beforeModelsOnlyCounter.used_requests, "/models declaration only must not increment request counter");
    assert.equal(afterModelsOnlyEffects.n, beforeModelsOnlyEffects.n, "/models declaration only must not create a new effect");
    assert.equal(calls, beforeModelsOnlyCalls, "/models declaration only must not issue a follow-up upstream request");

    // Pure client-configured context_window_tokens (declared === null) is NOT an upstream bound -> REPAIR_USAGE_UNKNOWN.
    const clientOnlyBudget = await setup(3000, undefined, 100, {
      model_budget: {
        context_window_tokens: { configured: 1024, declared: null, effective: 1024, source: "role_config" },
        max_output_tokens: { configured: 1024, declared: null, effective: 1024, source: "role_config" },
        catalog_revision: null,
      },
    });
    await clientOnlyBudget.propose(0, "x".repeat(8193));
    disconnect = true;
    try { assert.equal((await clientOnlyBudget.request({ max_completion_tokens: 100 })).statusCode, 502); }
    finally { disconnect = false; }
    await clientOnlyBudget.settle(1);
    const beforeClientOnlyDenial = calls;
    assert.equal((await clientOnlyBudget.request({ max_completion_tokens: 100 })).json().error.type, "REPAIR_USAGE_UNKNOWN");
    assert.equal(calls, beforeClientOnlyDenial, "client-only configured window cannot authorize conservative reservation");

    // Finite Job-wide ceiling (job_tokens.max_tokens) remains independent and never widened by repair reservation.
    const finiteJobWithBoundedRepair = await setup(3000, 2000, 100, frozenBudgetSnapshot);
    await finiteJobWithBoundedRepair.propose(0, "x".repeat(8193));
    disconnect = true;
    try { assert.equal((await finiteJobWithBoundedRepair.request({ max_completion_tokens: 100 })).statusCode, 502); }
    finally { disconnect = false; }
    await finiteJobWithBoundedRepair.settle(1);
    const beforeFiniteJobDenial = calls;
    assert.equal((await finiteJobWithBoundedRepair.request({ max_completion_tokens: 100 })).json().error.type, "JOB_TOKEN_USAGE_UNKNOWN");
    assert.equal(calls, beforeFiniteJobDenial, "finite job_tokens.max_tokens stays closed on unknown usage");

    // Bucket 2 (ADR 0027 Option A): Anthropic message_start disconnect counterexample (remaining 28, max_tokens 8)
    // MUST NEVER trust partial message_start usage (17 + 8 = 25 < 28) to admit a follow-up request.
    const msgStartNoModelBudget = await setup(28);
    await msgStartNoModelBudget.propose(0, "x".repeat(8193));
    await msgStartNoModelBudget.request({ max_completion_tokens: undefined, max_tokens: 8 }, "v1/messages").catch(() => undefined);
    await msgStartNoModelBudget.settle(1);
    const [msgStartNoBudgetRow] = await sql`SELECT e.status AS effect_status, l.settlement_status, l.source
      FROM job_attempt_effects e JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
      WHERE e.job_id=${msgStartNoModelBudget.jobId}`;
    assert.deepEqual(msgStartNoBudgetRow, { effect_status: "unknown", settlement_status: "unknown", source: "gateway_stream" });
    assert.equal((await msgStartNoModelBudget.read())?.usage_status, "unknown");
    assert.equal((await msgStartNoModelBudget.request({ max_completion_tokens: undefined, max_tokens: 8 }, "v1/messages")).json().error.type, "REPAIR_USAGE_UNKNOWN");

    const msgStartWithModelBudget = await setup(28, undefined, 100, verifiedBoundSnapshot("messages"));
    await msgStartWithModelBudget.propose(0, "x".repeat(8193));
    await msgStartWithModelBudget.request({ max_completion_tokens: undefined, max_tokens: 8 }, "v1/messages").catch(() => undefined);
    await msgStartWithModelBudget.settle(1);
    const [msgStartWithBudgetRow] = await sql`SELECT e.status AS effect_status, l.settlement_status, l.source
      FROM job_attempt_effects e JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
      WHERE e.job_id=${msgStartWithModelBudget.jobId}`;
    assert.deepEqual(msgStartWithBudgetRow, { effect_status: "unknown", settlement_status: "unknown", source: "gateway_stream" });
    assert.equal((await msgStartWithModelBudget.read())?.usage_status, "unknown");
    assert.equal((await msgStartWithModelBudget.read())?.remaining_tokens, 0);
    assert.equal((await msgStartWithModelBudget.request({ max_completion_tokens: undefined, max_tokens: 8 }, "v1/messages")).json().error.type, "REPAIR_TOKEN_EXHAUSTED");

    const { readCompletionRecoveryEvidence } = await import("./domains/job-attempt/recovery.js");
    const readRecovery = async (fixture: typeof unlimitedRepair) => {
      const [job] = await sql`SELECT * FROM jobs WHERE id=${fixture.jobId}`;
      return readCompletionRecoveryEvidence(sql, job, String(fixture.attempt.id));
    };
    const pendingAccounting = await readRecovery(unlimitedRepair);
    assert.equal(pendingAccounting.repairUsageStatus, "unknown");
    assert.deepEqual(pendingAccounting.blocking, { unknown: 1, pending: 0 });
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
    try { assert.equal((await disconnected.request()).statusCode, 502); }
    finally { disconnect = false; }
    await disconnected.settle(1);
    assert.equal(calls, beforeDisconnect + 1, "网关不重发断线请求");
    assert.equal((await disconnected.request()).statusCode, 200);
    await disconnected.settle(2);
    const readCost = () => sql`SELECT l.total_tokens,l.settlement_status,e.status AS effect_status
      FROM job_usage_ledger l JOIN job_attempt_effects e ON e.attempt_id=l.attempt_id AND e.effect_id=l.effect_id
      WHERE l.job_id=${disconnected.jobId} ORDER BY l.request_no`;
    const cost = await readCost();
    assert.equal(cost[0].settlement_status, "unknown");
    assert.equal(cost[0].effect_status, "unknown");
    assert.equal(cost[1].settlement_status, "settled");
    const summary = "后续模型请求成功，提交有效结果";
    const key = randomUUID();
    await sql`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status)
      VALUES(${String(disconnected.attempt.id)},${disconnected.jobId},'fixture:delivery','canvas_delivery','unknown')`;
    const mixed = await disconnected.propose(0, summary);
    assert.equal(mixed.statusCode, 409, mixed.body);
    assert.equal(mixed.json().error_code, "COMPLETION_EFFECT_UNKNOWN");
    const mixedEvidence = await readRecovery(disconnected);
    assert.deepEqual(mixedEvidence.blocking, { unknown: 2, pending: 0 });
    assert.deepEqual(mixedEvidence.effects.map(effect => effect.effect_kind).sort(), ["canvas_delivery", "gateway_model_request"]);
    await sql`UPDATE job_attempt_effects SET status='settled' WHERE job_id=${disconnected.jobId} AND effect_id='fixture:delivery'`;
    const completed = await disconnected.propose(1, summary, key);
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().receipt_status, "persisted_deferred");
    assert.deepEqual((await disconnected.propose(1, summary, key)).json(), completed.json());
    const { completionDoneEventId } = await import("./domains/event-ingestion/completion-receipt.js");
    const { createEventIngestionApplication } = await import("./domains/event-ingestion/application.js");
    const ingestion = createEventIngestionApplication(sql, async () => {});
    const done = { v: 1 as const, type: "done" as const, event_id: completionDoneEventId(disconnected.jobId, key), payload: { summary } };
    assert.equal((await ingestion.ingestEvent(disconnected.jobId, done)).deduped, false);
    assert.equal((await ingestion.ingestEvent(disconnected.jobId, done)).deduped, true);
    const { settleAttemptTerminal } = await import("./domains/job-attempt/application.js");
    await sql.begin(tx => settleAttemptTerminal(tx as unknown as typeof sql, disconnected.jobId, "succeeded", {}, "完成回归"));
    const { reconcileJobEffects, runEffectReconcile } = await import("./domains/job-attempt/reconcile-effects-runner.js");
    const migration = sql as unknown as MigrationConnection;
    const reconcile = await reconcileJobEffects(migration, disconnected.jobId, "fixture:job");
    assert.equal(reconcile.applied, 0);
    assert.deepEqual(reconcile.remainingKinds, ["gateway_model_request"]);
    await runEffectReconcile(migration, { action: "apply", operation_id: "fixture:global" });
    assert.deepEqual(await readCost(), cost, "完成和后台对账均保留缺少证据的账目");
    assert.equal(calls, beforeDisconnect + 2, "完成提交不会重发模型请求");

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

    // #1674: first-try accepted mark_job_done (no prior rejected completion receipt / no repair budget)
    // must still block subsequent main Gateway requests and allowance probes with 0 upstream calls and 0 new cost.
    const firstTryAccepted = await setup(0, 100);
    const firstAccept = await firstTryAccepted.propose(0, "valid first-try completion without prior rejection");
    assert.equal(firstAccept.statusCode, 200, firstAccept.body);
    assert.equal(firstAccept.json().receipt_status, "persisted_deferred");
    assert.equal(await firstTryAccepted.read(), null, "no prior rejection means no repair token budget");
    const callsBeforePostCompletion = calls;
    const prevStatus = responseStatus;
    responseStatus = 406;
    try {
      const postAllowance = await firstTryAccepted.allowance();
      assert.equal(postAllowance.statusCode, 409, postAllowance.body);
      assert.equal(postAllowance.json().error.type, "COMPLETION_ALREADY_ACCEPTED");
      const postReq = await firstTryAccepted.request();
      assert.equal(postReq.statusCode, 409, postReq.body);
      assert.equal(postReq.json().error.type, "COMPLETION_ALREADY_ACCEPTED");
      assert.equal(postReq.json().retryable, false);
    } finally {
      responseStatus = prevStatus;
    }
    assert.equal(calls, callsBeforePostCompletion, "accepted completion must block before upstream (0 upstream calls)");
    const [postTokenRow] = await sql`SELECT used_requests FROM job_tokens WHERE job_id=${firstTryAccepted.jobId}`;
    assert.equal(Number(postTokenRow.used_requests), 0, "blocked post-completion request must not increment used_requests");
    const [postEffectCount] = await sql`SELECT count(*)::int AS n FROM job_attempt_effects WHERE job_id=${firstTryAccepted.jobId} AND effect_kind='gateway_model_request'`;
    assert.equal(postEffectCount.n, 0, "blocked post-completion request must not record a gateway_model_request effect");
    const [postLedgerCount] = await sql`SELECT count(*)::int AS n FROM job_usage_ledger WHERE job_id=${firstTryAccepted.jobId}`;
    assert.equal(postLedgerCount.n, 0, "blocked post-completion request must not incur ledger cost");

    // #1674: a historical Attempt's accepted receipt must not match a different Attempt in admitGatewayRepair.
    await sql`UPDATE job_attempts SET status='interrupted',finished_at=now() WHERE id=${String(firstTryAccepted.attempt.id)}`;
    const secondAttempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, firstTryAccepted.jobId));
    assert.equal(
      await budgetApi.admitGatewayRepair(sql, firstTryAccepted.jobId, String(secondAttempt.id), { lock: false }),
      null,
      "historical Attempt's accepted completion receipt must not match a new Attempt",
    );

    // #1674: 已有修复预算时，即使 Attempt 变化并伴随 repair_generation 移交，同 Job 已接受的完成回执仍保守拒绝，
    // 不产生新的上游调用、effect 或账本费用，且不改写原回执与 Job 状态。
    const budgetedAccepted = await setup(100, 100);
    const rejectedForBudget = await budgetedAccepted.propose(0, "x".repeat(8193));
    assert.equal(rejectedForBudget.statusCode, 422, rejectedForBudget.body);
    const budgetBeforeAccept = await budgetedAccepted.read();
    assert.ok(budgetBeforeAccept?.receipt_ref);
    const acceptedUnderBudget = await budgetedAccepted.propose(1, "valid completion under repair budget");
    assert.equal(acceptedUnderBudget.statusCode, 200, acceptedUnderBudget.body);
    assert.equal(acceptedUnderBudget.json().receipt_status, "persisted_deferred");

    await sql`UPDATE job_attempts SET status='interrupted',finished_at=now() WHERE id=${String(budgetedAccepted.attempt.id)}`;
    await sql.begin(tx => admitRepairGeneration(tx as unknown as typeof sql, budgetedAccepted.jobId, budgetBeforeAccept.receipt_ref, new Date(Date.now() + 60_000).toISOString(), "resume-frozen"));
    const budgetedAttempt2 = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, budgetedAccepted.jobId));
    await budgetedAccepted.rotate();

    const callsBeforeCrossAttemptBudget = calls;
    await assert.rejects(
      budgetApi.admitGatewayRepair(sql, budgetedAccepted.jobId, String(budgetedAttempt2.id), { lock: false }),
      { code: "COMPLETION_ALREADY_ACCEPTED" },
    );
    await assert.rejects(
      sql.begin(tx => budgetApi.admitGatewayRepair(tx as unknown as typeof sql, budgetedAccepted.jobId, String(budgetedAttempt2.id), { lock: true })),
      { code: "COMPLETION_ALREADY_ACCEPTED" },
    );
    const crossAllowance = await budgetedAccepted.allowance();
    assert.equal(crossAllowance.statusCode, 409, crossAllowance.body);
    assert.equal(crossAllowance.json().error.type, "COMPLETION_ALREADY_ACCEPTED");
    const crossReq = await budgetedAccepted.request();
    assert.equal(crossReq.statusCode, 409, crossReq.body);
    assert.equal(crossReq.json().error.type, "COMPLETION_ALREADY_ACCEPTED");
    assert.equal(calls, callsBeforeCrossAttemptBudget, "已有修复预算且 Job 已接受完成时，跨 Attempt 不得产生新上游调用");
    const [crossUsage] = await sql`SELECT COALESCE(SUM(used_requests),0)::int AS used FROM job_tokens WHERE job_id=${budgetedAccepted.jobId}`;
    assert.equal(crossUsage.used, 0);
    const [crossEffects] = await sql`SELECT count(*)::int AS n FROM job_attempt_effects WHERE job_id=${budgetedAccepted.jobId} AND effect_kind='gateway_model_request'`;
    assert.equal(crossEffects.n, 0);
    const [crossLedger] = await sql`SELECT count(*)::int AS n FROM job_usage_ledger WHERE job_id=${budgetedAccepted.jobId}`;
    assert.equal(crossLedger.n, 0);
    const [preservedJob] = await sql`SELECT status FROM jobs WHERE id=${budgetedAccepted.jobId}`;
    assert.equal(preservedJob.status, "running", "拒绝新请求不得自动改写 Job 状态");
    const [preservedReceipts] = await sql`SELECT count(*)::int AS n FROM events WHERE job_id=${budgetedAccepted.jobId} AND type='control_receipt' AND payload_json->>'operation'='mark_job_done' AND payload_json->>'status'='persisted_deferred'`;
    assert.equal(preservedReceipts.n, 1, "原有已接受完成回执必须原样保留");
  } finally {
    await app.close(); await upstream.close(); await sql.end({ timeout: 5 });
    await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 });
  }
});

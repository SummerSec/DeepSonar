import { privateJobFixture } from "./private-job.fixture.js";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

// Real Gateway, SQL, connection failure and generated Pi extension. The SDK
// delegate is controlled; this does not claim a native Pi process/vendor run.
const streamDouble = `
export function createAssistantMessageEventStream() {
  const queue=[]; let ended=false,wake;
  return { push(v){queue.push(v);wake?.();},end(){ended=true;wake?.();},
    async *[Symbol.asyncIterator](){while(!ended||queue.length){
      if(queue.length)yield queue.shift();else await new Promise(r=>{wake=r;});}} };
}
export function streamSimple(){throw new Error('controlled SDK delegate required');}
`;
const databaseUrl = process.env.TEST_DATABASE_URL;

test("Job-scoped model recovery uses durable no-start proof without replaying the session or resetting budgets",
  { skip: !databaseUrl, timeout: 120_000 }, async () => {
  const adminUrl = new URL(databaseUrl!); adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const name = `model_recovery_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const isolated = new URL(databaseUrl!); isolated.pathname = `/${name}`;
  process.env.DATABASE_URL = isolated.toString();
  process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
  let close = async () => {};
  try {
    const [{ default: Fastify }, db, gateway, credentials, attempts, binding, knobs] = await Promise.all([
      import("fastify"), import("./db.js"), import("./gateway.js"), import("./credentials.js"),
      import("./domains/job-attempt/application.js"), import("./gateway-provider-binding.js"), import("./runtime-knobs.js"),
    ]);
    const { sql } = db;
    const app = Fastify();
    let upstreamCalls = 0, spoof = false;
    const upstream = http.createServer((req, res) => {
      upstreamCalls++;
      assert.equal(req.headers["x-deepsonar-request-id"], undefined);
      assert.equal(req.headers["x-deepsonar-retry-of"], undefined);
      req.resume();
      res.writeHead(spoof ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify(spoof
        ? { error: { type: "gateway_transient", effect_status: "not_started" } }
        : { object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
    const listen = (server: http.Server, port = 0) => new Promise<void>((resolve, reject) => {
      server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const stop = async (server: http.Server) => {
      if (server.listening) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
    };
    close = async () => { await stop(upstream); await app.close(); await sql.end({ timeout: 5 }); };
    await db.migrate();
    await listen(upstream);
    const port = (upstream.address() as AddressInfo).port;
    await stop(upstream);
    const projectId = randomUUID(), credentialId = randomUUID();
    const settings = { providers: { openai: { api: "openai-completions", models: [{ id: "main-model" }] } } };
    const encrypted = credentials.encryptSecret("synthetic-model-recovery-key");
    await sql`INSERT INTO projects(id,name) VALUES(${projectId},'model recovery')`;
    await sql`INSERT INTO credentials(id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,public_metadata_json,settings_config_json)
      VALUES(${credentialId},'model recovery','llm_provider','openai',${encrypted.ciphertext},${encrypted.nonce},${encrypted.auth_tag},
      'fixture','only',${sql.json({ base_url: `http://127.0.0.1:${port}` })},${sql.json(settings)})`;
    const [credential] = await sql`SELECT * FROM credentials WHERE id=${credentialId}`;
    const snapshot = { agent_cli: "pi", name: "audit", model: "main-model", pi_provider: "openai", credential_id: credentialId,
      settings_config_json: settings, config_files: [], pi_extensions: [], gateway_provider_binding: binding.freezeGatewayProviderBinding(credential as never),
      runtime_knobs: knobs.freezeRuntimeKnobs(knobs.resolveRuntimeKnobs({ jobType: "audit", job: { jobTokenMaxRequests: 100, timeoutSec: 3600 } })) };
    const createJob = async (frozenSnapshot: Record<string, unknown> = snapshot) => {
      const id = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${id},${projectId},'audit','running',${sql.json(JSON.parse(JSON.stringify(frozenSnapshot)))},now(),3600,now()+interval '1 hour')`;
      const a = await sql.begin(tx => attempts.createAttempt(tx as unknown as typeof sql, id));
      return { id, attemptId: String(a.id) };
    };
    const issue = (jobId: string) => gateway.mintJobToken({ jobId, projectId, credentialId, workload: "main", maxRequests: 100, ttlSec: 3600 });
    gateway.registerGateway(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/gateway`;
    const sourceModule = await import(new URL("../../../packages/runtime-sandbox/src/pi-main-request-budget.ts", import.meta.url).href);
    const sdk = `data:text/javascript;base64,${Buffer.from(streamDouble).toString("base64")}`;
    const source = sourceModule.PI_MAIN_REQUEST_BUDGET_SOURCE.replace("'@earendil-works/pi-ai/compat'", JSON.stringify(sdk));
    const extension = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    const payload = { model: "main-model", messages: [], max_tokens: 1 };
    const send = (token: string, id: string, retryOf?: string) => app.inject({ method: "POST", url: "/gateway/v1/chat/completions",
      headers: { authorization: `Bearer ${token}`, "x-deepsonar-request-id": id, ...(retryOf ? { "x-deepsonar-retry-of": retryOf } : {}) }, payload });
    const run = async (token: string, restore = false, maxAttemptsEnv = "3", restoreOnAttempt = 1) => {
      const model = { api: "openai-completions", provider: "openai", id: "main-model", baseUrl: base, maxTokens: 16, compat: {} };
      const hooks = new Map<string, (...args: any[]) => void>(); let stream: any;
      const ids: string[] = [];
      const context = { messages: [] };
      let sdkContext: unknown;
      const privateAuth = privateJobFixture({ gateway: token });
      try {
      extension.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: base, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: maxAttemptsEnv, ...privateAuth.environment },
        async function* (_model: unknown, ctx: unknown, options: any) {
          assert.deepEqual(ctx, context, "the safe projection preserves non-secret context");
          if (ids.length) assert.equal(ctx, sdkContext, "recovery reuses the same projection without restarting/replaying the session");
          else sdkContext = ctx;
          assert.equal(options.maxRetries, 0);
          const id = options.headers["x-deepsonar-request-id"]; ids.push(id);
          assert.equal(options.headers["x-deepsonar-retry-of"], ids.length === 1 ? undefined : ids.at(-2));
          yield { type: "start", partial: { content: [] } };
          const response = await send(token, id, options.headers["x-deepsonar-retry-of"]);
          if (response.statusCode !== 200) {
            if (restore && ids.length === restoreOnAttempt) await listen(upstream, port);
            yield { type: "error", reason: "error", error: { role: "assistant", content: [], stopReason: "error", errorMessage: `model request failed (${response.statusCode})` } };
          } else yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } };
        })({ on: (event: string, callback: any) => hooks.set(event, callback), registerProvider: (_name: string, config: any) => { stream = config.streamSimple; } });
      hooks.get("session_start")!({}, { model, modelRegistry: { getAll: () => [] } });
      const events: any[] = [];
      for await (const event of stream(model, context, { maxTokens: 1 })) events.push(event);
      return { ids, events };
      } finally { privateAuth.close(); }
    };
    const readEffects = (jobId: string) => sql`SELECT * FROM job_attempt_effects WHERE job_id=${jobId} ORDER BY created_at,effect_id`;
    const job = await createJob(), token = await issue(job.id);
    const recovered = await run(token.plaintext, true);
    assert.equal(recovered.ids.length, 2);
    assert.equal(recovered.events.filter(e => e.type === "error").length, 0, "the rejected model call never becomes terminal Agent failure");
    assert.equal(recovered.events.filter(e => e.type === "done").length, 1);
    assert.equal(recovered.events.filter(e => e.type === "start").length, 1, "the consumer gets no extra empty assistant message");
    assert.equal(upstreamCalls, 1, "the failed connection did not execute a model request");
    const effects = await readEffects(job.id);
    assert.equal(effects.length, 2);
    assert.equal(effects[0]!.settlement_json.external_effect, false);
    assert.equal(effects[0]!.settlement_json.result, "never_started");
    assert.equal(effects[0]!.replay_policy, "never", "the original effect is not made replayable");
    assert.equal(effects[1]!.intent_json.gateway_retry_of, recovered.ids[0]);
    const ledger = await sql`SELECT total_tokens,settlement_status FROM job_usage_ledger WHERE job_id=${job.id} ORDER BY request_no`;
    assert.deepEqual(ledger.map(l => Number(l.total_tokens)), [0,2]);
    assert.equal(ledger.every(l => l.settlement_status === "settled"), true);
    const [used] = await sql`SELECT used_requests,used_tokens FROM job_tokens WHERE id=${token.id}`;
    assert.equal(used!.used_requests, 2, "no request allowance is refunded");
    assert.equal(Number(used!.used_tokens), 2);
    const [after] = await sql`SELECT status,agent_snapshot_json FROM jobs WHERE id=${job.id}`;
    assert.equal(after!.status, "running"); assert.deepEqual(after!.agent_snapshot_json, snapshot);
    const owners = await sql`SELECT id,status FROM job_attempts WHERE job_id=${job.id}`;
    assert.deepEqual(owners.map(a => [String(a.id),a.status]), [[job.attemptId,"active"]]);
    const consumed = await send(token.plaintext, randomUUID(), recovered.ids[0]);
    assert.equal(consumed.statusCode, 403); assert.equal(consumed.json().error.type, "gateway_recovery_already_consumed");
    assert.equal((await readEffects(job.id)).length, 2);

    await stop(upstream);
    assert.equal(snapshot.runtime_knobs.gateway_model_retries, 29, "default 30 attempts freezes 29 retries");
    assert.equal(knobs.resolveSandboxModelRetryMaxAttempts(snapshot.runtime_knobs.gateway_model_retries), "30");
    // #1846: default frozen budget allows 3+ consecutive never_started recoveries without 403.
    const multiRecoverJob = await createJob(), multiRecoverToken = await issue(multiRecoverJob.id);
    const multiRecovered = await run(multiRecoverToken.plaintext, true, knobs.resolveSandboxModelRetryMaxAttempts(snapshot.runtime_knobs.gateway_model_retries), 4);
    assert.equal(multiRecovered.ids.length, 5);
    assert.equal(multiRecovered.events.filter(e => e.type === "error").length, 0);
    assert.equal(multiRecovered.events.filter(e => e.type === "done").length, 1);

    await stop(upstream);
    const boundedSnapshot = { ...snapshot, runtime_knobs: { ...snapshot.runtime_knobs, gateway_model_retries: 2 } };
    const boundedJob = await createJob(boundedSnapshot), boundedToken = await issue(boundedJob.id);
    const exhausted = await run(boundedToken.plaintext, false, "10");
    assert.equal(exhausted.ids.length, 3, "settlement returns recovery_budget_exhausted so client stops after 3rd attempt (2 retries)");
    assert.equal(exhausted.events.filter(e => e.type === "error").length, 1);
    assert.match(String(exhausted.events.find(e => e.type === "error")?.error?.errorMessage ?? ""), /503/);
    const settledExhaustedProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${exhausted.ids.at(-1)}`,
      headers: { authorization: `Bearer ${boundedToken.plaintext}` } });
    assert.equal(settledExhaustedProbe.statusCode, 200);
    assert.deepEqual(settledExhaustedProbe.json(), { status: "not_started", reason: "recovery_budget_exhausted" });
    // noEffect receipt path must also report recovery_budget_exhausted once main budget is spent.
    const { persistNoEffectReceipt } = await import("./gateway-admission-receipt.js");
    const noEffectId = randomUUID();
    await persistNoEffectReceipt(sql, { jobId: boundedJob.id, attemptId: boundedJob.attemptId,
      tokenId: String(boundedToken.id), workload: "main", requestId: noEffectId, reason: "gateway_transient" });
    const noEffectExhaustedProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${noEffectId}`,
      headers: { authorization: `Bearer ${boundedToken.plaintext}` } });
    assert.equal(noEffectExhaustedProbe.statusCode, 200);
    assert.deepEqual(noEffectExhaustedProbe.json(), { status: "not_started", reason: "recovery_budget_exhausted" });
    // observational_memory must not be affected by main's exhausted gateway_model_retries.
    const { PI_EXTENSION_REGISTRY } = await import("@deepsonar/shared-types");
    const { freezePiExtensions } = await import("./pi-extensions.js");
    const [baseOmExtension] = freezePiExtensions(
      ["pi-observational-memory"],
      "pi",
      "deepsonar-base",
      { provider: "openai", model: "main-model", thinking: "low" },
      PI_EXTENSION_REGISTRY["pi-observational-memory"].min_runtime_image_version,
    );
    if (!baseOmExtension?.observational_memory) throw new Error("OM extension fixture missing");
    const omSnapshot = {
      ...snapshot,
      credential_provider: "openai",
      runtime_knobs: { ...snapshot.runtime_knobs, job_token_max_requests: 4, gateway_model_retries: 0 },
      pi_extensions: [{
        ...baseOmExtension,
        observational_memory: {
          ...baseOmExtension.observational_memory,
          source_provider: "openai",
          request_budget: { total_requests: 4, main_requests: 2, background_requests: 2 },
          background_limits: { max_requests: 2, max_tokens: 20 },
        },
      }],
    };
    const omJob = await createJob(omSnapshot);
    const omMainToken = await gateway.mintJobToken({ jobId: omJob.id, projectId, credentialId, workload: "main", maxRequests: 2, ttlSec: 3600 });
    const omMainNoEffectId = randomUUID();
    await persistNoEffectReceipt(sql, { jobId: omJob.id, attemptId: omJob.attemptId,
      tokenId: String(omMainToken.id), workload: "main", requestId: omMainNoEffectId, reason: "gateway_transient" });
    const omMainProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${omMainNoEffectId}`,
      headers: { authorization: `Bearer ${omMainToken.plaintext}` } });
    assert.equal(omMainProbe.statusCode, 200);
    assert.deepEqual(omMainProbe.json(), { status: "not_started", reason: "recovery_budget_exhausted" });
    const omToken = await gateway.mintJobToken({ jobId: omJob.id, projectId, credentialId, workload: "observational_memory", maxRequests: 2, ttlSec: 3600 });
    const omNoEffectId = randomUUID();
    await persistNoEffectReceipt(sql, { jobId: omJob.id, attemptId: omJob.attemptId,
      tokenId: String(omToken.id), workload: "observational_memory", requestId: omNoEffectId, reason: "gateway_transient" });
    const omProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${omNoEffectId}`,
      headers: { authorization: `Bearer ${omToken.plaintext}` } });
    assert.equal(omProbe.statusCode, 200);
    assert.deepEqual(omProbe.json(), { status: "not_started", reason: "gateway_transient" });
    const history = await readEffects(boundedJob.id);
    assert.equal(history.filter(e => e.intent_json.gateway_retry_of).length, 2);
    const nextToken = await issue(boundedJob.id);
    const limit = await send(nextToken.plaintext, randomUUID(), exhausted.ids.at(-1));
    assert.equal(limit.statusCode, 403); assert.equal(limit.json().error.type, "gateway_recovery_budget_exhausted");
    assert.match(String(limit.json().error.message ?? ""), /2\/2/);
    assert.equal((await readEffects(boundedJob.id)).length, 3, "token generation/key changes cannot reset the Job-wide recovery cap");

    await sql.begin(async tx => {
      const database = tx as unknown as typeof sql;
      await database`SELECT id FROM jobs WHERE id=${boundedJob.id} FOR UPDATE`;
      await attempts.settleAttemptTerminal(database, boundedJob.id, "failed");
      await attempts.createAttempt(database, boundedJob.id);
    });
    const restartedToken = await issue(boundedJob.id);
    const restarted = await send(restartedToken.plaintext, randomUUID(), exhausted.ids.at(-1));
    assert.equal(restarted.statusCode, 403); assert.equal(restarted.json().error.type, "gateway_recovery_budget_exhausted");
    assert.match(String(restarted.json().error.message ?? ""), /2\/2/);
    assert.equal((await readEffects(boundedJob.id)).length, 3, "a new owner/Attempt cannot reset spent recovery allowance");

    for (const refusal of ["cancel", "lease", "deadline", "history", "missing_grant"]) {
      const { gateway_model_retries: _grant, ...withoutGrant } = snapshot.runtime_knobs;
      const deniedJob = await createJob(refusal === "missing_grant"
        ? { ...snapshot, runtime_knobs: withoutGrant } : snapshot);
      const deniedToken = await issue(deniedJob.id), originalId = randomUUID();
      assert.equal((await send(deniedToken.plaintext, originalId)).statusCode, 503);
      if (refusal === "cancel") await sql.begin(async tx => {
        const database = tx as unknown as typeof sql;
        await database`SELECT id FROM jobs WHERE id=${deniedJob.id} FOR UPDATE`;
        await attempts.requestAttemptCancel(database, deniedJob.id, "fixture cancellation");
      });
      if (refusal === "lease") await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=${deniedJob.id}`;
      if (refusal === "deadline") await sql`UPDATE jobs SET started_at=now()-interval '2 hours' WHERE id=${deniedJob.id}`;
      if (refusal === "history") await sql`UPDATE job_attempt_effects SET intent_json=intent_json-'recovery_policy_version'
        WHERE job_id=${deniedJob.id}`;
      const rejected = await send(deniedToken.plaintext, randomUUID(), originalId);
      assert.equal(rejected.statusCode, 403, `${refusal}: ${rejected.body}`);
      if (refusal === "missing_grant") {
        assert.equal(rejected.json().error.type, "gateway_recovery_budget_missing");
        assert.equal(knobs.resolveSandboxModelRetryMaxAttempts(undefined), "1");
        const legacyProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${originalId}`,
          headers: { authorization: `Bearer ${deniedToken.plaintext}` } });
        assert.deepEqual(legacyProbe.json(), { status: "not_started", reason: "recovery_budget_exhausted" });
      }
      if (refusal === "history") assert.equal(rejected.json().error.type, "gateway_recovery_history_unproven");
      if (["cancel", "lease", "deadline"].includes(refusal)) assert.equal(rejected.json().error.type, "gateway_recovery_owner_inactive");
      assert.equal((await readEffects(deniedJob.id)).length, 1, "refusal creates no new effect");
      const [remaining] = await sql`SELECT used_requests FROM job_tokens WHERE id=${deniedToken.id}`;
      assert.equal(remaining!.used_requests, 1, "refusal neither charges nor refunds an admission");
    }

    const isolatedJob = await createJob(), isolatedToken = await issue(isolatedJob.id);
    const foreign = await send(isolatedToken.plaintext, randomUUID(), exhausted.ids[0]);
    assert.equal(foreign.statusCode, 403); assert.equal(foreign.json().error.type, "gateway_recovery_no_start_unproven");
    assert.equal((await readEffects(isolatedJob.id)).length, 0);
    const noStartId = randomUUID(); await send(isolatedToken.plaintext, noStartId);
    await listen(upstream, port); spoof = true;
    const unknownId = randomUUID(); const unknown = await send(isolatedToken.plaintext, unknownId);
    assert.equal(unknown.statusCode, 503);
    const receipt = await app.inject({ method: "GET", url: `/gateway/_settlement/${unknownId}`, headers: { authorization: `Bearer ${isolatedToken.plaintext}` } });
    assert.equal(receipt.json().status, "unknown", "a provider's no-start claim is not Kernel proof");
    const unresolved = await send(isolatedToken.plaintext, randomUUID(), noStartId);
    assert.ok([403,409].includes(unresolved.statusCode));
    const unresolvedHistory = await readEffects(isolatedJob.id);
    assert.equal(unresolvedHistory.length, 2);
    assert.equal(unresolvedHistory.some(e => e.status === "unknown"), true);

    // #1987: /gateway/_settlement/:id must share the exact same unresolved-effect check as
    // assertGatewayRecoveryAllowed so the Pi client stops on the original 503 instead of issuing
    // a doomed retry that turns into a 403 gateway_recovery_effect_unresolved.
    await stop(upstream);
    spoof = false;
    const afterUnknown = await run(isolatedToken.plaintext, false, "3");
    assert.equal(afterUnknown.ids.length, 1, "unresolved unknown effect stops retry before sending x-deepsonar-retry-of");
    const afterUnknownErr = afterUnknown.events.find(e => e.type === "error")?.error?.errorMessage ?? "";
    assert.match(afterUnknownErr, /model request failed \(503\)/);
    assert.doesNotMatch(afterUnknownErr, /403|gateway_recovery_effect_unresolved/);
    const afterUnknownProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${afterUnknown.ids[0]}`,
      headers: { authorization: `Bearer ${isolatedToken.plaintext}` } });
    assert.equal(afterUnknownProbe.statusCode, 200);
    assert.deepEqual(afterUnknownProbe.json(), { status: "not_started", reason: "unresolved_effect" });
    // noEffect path also checks unresolved effects.
    const unknownNoEffectId = randomUUID();
    await persistNoEffectReceipt(sql, { jobId: isolatedJob.id, attemptId: isolatedJob.attemptId,
      tokenId: String(isolatedToken.id), workload: "main", requestId: unknownNoEffectId, reason: "gateway_transient" });
    const unknownNoEffectProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${unknownNoEffectId}`,
      headers: { authorization: `Bearer ${isolatedToken.plaintext}` } });
    assert.equal(unknownNoEffectProbe.statusCode, 200);
    assert.deepEqual(unknownNoEffectProbe.json(), { status: "not_started", reason: "unresolved_effect" });
    assert.equal((await readEffects(isolatedJob.id)).length, 3, "no doomed retry effect is created after unknown");

    // Non-current-attempt agent_run or non-agent_run effect_pending also returns unresolved_effect,
    // while the active Attempt's own agent_run effect_pending remains retryable.
    const pendingJob = await createJob(), pendingToken = await issue(pendingJob.id);
    const pendingOtherId = `gateway_model_request:${randomUUID()}`;
    await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, status,
        resource_identity_json, intent_json, replay_policy)
      VALUES (${pendingJob.attemptId}, ${pendingJob.id}, ${pendingOtherId}, 'gateway_model_request', 1, 'effect_pending',
        ${sql.json({ job_token_id: String(pendingToken.id) })},
        ${sql.json({ workload: "main", recovery_policy_version: "1" })}, 'never')`;
    const blockedByPending = await run(pendingToken.plaintext, false, "3");
    assert.equal(blockedByPending.ids.length, 1, "non-agent_run effect_pending stops automatic retry");
    const blockedByPendingErr = blockedByPending.events.find(e => e.type === "error")?.error?.errorMessage ?? "";
    assert.match(blockedByPendingErr, /model request failed \(503\)/);
    assert.doesNotMatch(blockedByPendingErr, /403|gateway_recovery_effect_unresolved/);
    const blockedPendingProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${blockedByPending.ids[0]}`,
      headers: { authorization: `Bearer ${pendingToken.plaintext}` } });
    assert.equal(blockedPendingProbe.statusCode, 200);
    assert.deepEqual(blockedPendingProbe.json(), { status: "not_started", reason: "unresolved_effect" });

    await sql`DELETE FROM job_attempt_effects WHERE job_id=${pendingJob.id} AND effect_id=${pendingOtherId}`;
    await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, status,
        resource_identity_json, intent_json, replay_policy)
      VALUES (${pendingJob.attemptId}, ${pendingJob.id}, ${`agent_run:${pendingJob.attemptId}`}, 'agent_run', 1, 'effect_pending',
        ${sql.json({})}, ${sql.json({})}, 'never')`;
    const ownAgentRunProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${blockedByPending.ids[0]}`,
      headers: { authorization: `Bearer ${pendingToken.plaintext}` } });
    assert.equal(ownAgentRunProbe.statusCode, 200);
    assert.deepEqual(ownAgentRunProbe.json(), { status: "not_started", reason: "gateway_transient" },
      "active Attempt's own agent_run effect_pending does not block recovery");
    const recoveredWithOwnRun = await run(pendingToken.plaintext, true, "3", 1);
    assert.equal(recoveredWithOwnRun.ids.length, 2, "active Attempt's own agent_run effect_pending allows recovery");
    assert.equal(recoveredWithOwnRun.events.at(-1)?.type, "done");

    // Current Attempt's own agent_resume effect_pending also remains retryable (#1975/#1987 alignment).
    await stop(upstream);
    const resumeJob = await createJob(), resumeToken = await issue(resumeJob.id);
    await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, status,
        resource_identity_json, intent_json, replay_policy)
      VALUES (${resumeJob.attemptId}, ${resumeJob.id}, ${`agent_resume:${resumeJob.attemptId}`}, 'agent_resume', 1, 'effect_pending',
        ${sql.json({})}, ${sql.json({})}, 'never')`;
    const ownAgentResumeRun = await run(resumeToken.plaintext, true, "3", 1);
    assert.equal(ownAgentResumeRun.ids.length, 2, "active Attempt's own agent_resume effect_pending allows recovery");
    assert.equal(ownAgentResumeRun.events.at(-1)?.type, "done");
    const ownAgentResumeProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${ownAgentResumeRun.ids[0]}`,
      headers: { authorization: `Bearer ${resumeToken.plaintext}` } });
    assert.equal(ownAgentResumeProbe.statusCode, 200);
    assert.deepEqual(ownAgentResumeProbe.json(), { status: "not_started", reason: "gateway_transient" },
      "active Attempt's own agent_resume effect_pending does not block settlement probe");

    // #1230: the settlement probe must stay answerable while the owning Attempt is terminal,
    // because the Job can still be running (and the client is inside the same request).
    spoof = false;
    const terminalJob = await createJob(), terminalToken = await issue(terminalJob.id);
    const settledId = randomUUID();
    assert.equal((await send(terminalToken.plaintext, settledId)).statusCode, 200);
    await stop(upstream);
    for (const terminalStatus of ["failed", "succeeded"]) {
      await sql`UPDATE job_attempts SET status=${terminalStatus}, phase='terminal', finished_at=now() WHERE id=${terminalJob.attemptId}`;
      const settledProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
        headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
      assert.equal(settledProbe.statusCode, 200, `settled receipt after ${terminalStatus} Attempt: ${settledProbe.body}`);
      assert.deepEqual(settledProbe.json(), { status: "settled" });
      assert.equal(settledProbe.headers["cache-control"], "no-store");
    }
    const unknownProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${randomUUID()}`,
      headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
    assert.equal(unknownProbe.statusCode, 404, "an unknown request id is still not found");
    // A later Attempt must not hide the original receipt either: the durable request identity
    // (Job + original token + request id + workload) is what the probe is scoped to.
    await sql.begin(async tx => {
      const database = tx as unknown as typeof sql;
      await database`SELECT id FROM jobs WHERE id=${terminalJob.id} FOR UPDATE`;
      await attempts.createAttempt(database, terminalJob.id);
    });
    const nextAttemptProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
      headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
    assert.equal(nextAttemptProbe.statusCode, 200, `settled receipt with a newer Attempt: ${nextAttemptProbe.body}`);
    assert.equal(nextAttemptProbe.json().status, "settled");
    const otherToken = await issue(terminalJob.id);
    for (const deniedToken of [otherToken.plaintext, isolatedToken.plaintext]) {
      const isolatedProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
        headers: { authorization: `Bearer ${deniedToken}` } });
      assert.equal(isolatedProbe.statusCode, 404, "another token or Job cannot read the original receipt");
    }
    // Historical no-start evidence is read while the durable identity is still unique.
    await sql`UPDATE job_attempt_effects SET settlement_json = ${sql.json({ result: "never_started", external_effect: false,
        response_status: "not_started", total_tokens: 0, source: "gateway_error" })}
      WHERE job_id=${terminalJob.id} AND intent_json->>'gateway_request_id'=${settledId}`;
    await sql`UPDATE job_usage_ledger SET source='gateway_error', total_tokens=0
      WHERE job_id=${terminalJob.id} AND effect_id LIKE ${`gateway_model_request:%`}`;
    const historicalErrorProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
      headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
    assert.equal(historicalErrorProbe.statusCode, 200, historicalErrorProbe.body);
    assert.deepEqual(historicalErrorProbe.json(), { status: "settled" },
      "a historical Attempt's gateway_error row never becomes a fresh not_started proof");
    for (const workload of ["observational_memory", "main"]) {
      await sql`UPDATE job_attempt_effects SET intent_json=jsonb_set(intent_json,'{workload}',${sql.json(workload)})
        WHERE job_id=${terminalJob.id} AND intent_json->>'gateway_request_id'=${settledId}`;
      const workloadProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
        headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
      assert.equal(workloadProbe.statusCode, workload === "main" ? 200 : 404, "receipt workload must match the token");
    }
    // Two effects claiming the same durable identity are ambiguous, never resolved by recency,
    // and that holds whether or not an active Attempt exists.
    await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, status,
        resource_identity_json, intent_json, replay_policy)
      SELECT attempt_id, job_id, effect_id || ':duplicate', effect_kind, step + 1, status,
        resource_identity_json, intent_json, replay_policy
      FROM job_attempt_effects WHERE job_id=${terminalJob.id} AND intent_json->>'gateway_request_id'=${settledId}`;
    const ambiguous = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
      headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
    assert.equal(ambiguous.statusCode, 200, ambiguous.body);
    assert.equal(ambiguous.json().status, "unknown", "duplicate durable identities are never resolved by recency");
    // A token that is no longer usable keeps its existing refusal.
    await sql`UPDATE job_tokens SET status='revoked', revoked_at=now() WHERE id=${terminalToken.id}`;
    const revokedProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
      headers: { authorization: `Bearer ${terminalToken.plaintext}` } });
    assert.equal(revokedProbe.statusCode, 401, "a revoked token is refused");
    assert.equal(revokedProbe.json().error.type, "token_inactive");
    await sql`UPDATE job_tokens SET expires_at=now()-interval '1 second' WHERE id=${otherToken.id}`;
    const expiredProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
      headers: { authorization: `Bearer ${otherToken.plaintext}` } });
    assert.equal(expiredProbe.statusCode, 401, "an expired token is refused");
    assert.equal(expiredProbe.json().error.type, "token_expired");
    const closedJobToken = await issue(terminalJob.id);
    await sql`UPDATE jobs SET status='failed' WHERE id=${terminalJob.id}`;
    const closedJobProbe = await app.inject({ method: "GET", url: `/gateway/_settlement/${settledId}`,
      headers: { authorization: `Bearer ${closedJobToken.plaintext}` } });
    assert.equal(closedJobProbe.statusCode, 401, "a terminal Job is refused");
    assert.equal(closedJobProbe.json().error.type, "job_inactive");
  } finally {
    try { await close(); } finally { await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 }); }
  }
});

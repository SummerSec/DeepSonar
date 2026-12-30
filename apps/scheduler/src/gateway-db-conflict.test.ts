import { PI_EXTENSION_REGISTRY } from "@deepsonar/shared-types";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { mock, type TestContext } from "node:test";
import Fastify from "fastify";
import { Readable } from "node:stream";
import type { GatewayWorkload } from "./gateway-om-budget.js";

process.env.AGENT_MODE = "fake";
process.env.DEEPSONAR_MASTER_KEY_FILE = "";
process.env.DEEPSONAR_MASTER_KEY = randomBytes(32).toString("hex");

// Keep the HTTP route, admission, retry, effect/usage writers and wrapper real.
// This transactional SQL double faults at commit, after the quota/effect writes,
// so a retry must discard both before attempting admission again.
type Row = Record<string, unknown>;
type Store = { usedRequests: number; usedTokens: number; effects: Row[]; ledger: Row[]; receipts: Row[]; receiptsWriteFailure?: boolean };
const emptyStore = (): Store => ({ usedRequests: 0, usedTokens: 0, effects: [], ledger: [], receipts: [] });
let store = emptyStore();
let workload: GatewayWorkload = "main";
let admissionAttempts = 0;
let settlementAttempts = 0;
let failuresRemaining = 0;
let databaseError: Error;
let settlementError: Error | undefined;
let settlementFailuresRemaining = 0;
let rollbacks: Store[] = [];
const jobId = randomUUID(), projectId = randomUUID(), tokenId = randomUUID(), credentialId = randomUUID(), attemptId = randomUUID();
const token = `deepsonarjob_abcd1234_${randomBytes(24).toString("base64url")}`;
const model = "om-rpc-model";
const attempt = { id: attemptId, job_id: jobId, status: "active",
  state_json: { version: 1, attempt_id: attemptId, job_id: jobId, cancel_requested: false } };

function tokenRow(state: Store) {
  return { id: tokenId, job_id: jobId, project_id: projectId, credential_id: credentialId,
    token_hash: hashJobToken(token), workload, status: "active", job_status: "running", unexpired: true,
    expires_at: new Date(Date.now() + 60_000), started_at: null, timeout_sec: 600,
    max_requests: 0, request_total_limit: 0, used_requests: state.usedRequests, used_tokens: state.usedTokens,
    workload_max_tokens: null, max_tokens: null, allowed_models: [model],
    expected_provider: "openai", expected_model: model, expected_route: "v1/chat/completions",
    agent_snapshot_json: snapshot, attempt_id: attemptId, attempt_no: 1 };
}

const seenQueries: string[] = [];

function makeSql(current: () => Store, onAdmission = () => {}) {
  return Object.assign((input: TemplateStringsArray | Row, ...values: unknown[]) => {
    if (!Array.isArray(input)) return input;
    const query = input.join("?").replace(/\s+/gu, " ").trim();
    const state = current();
    const rows = (): Row[] => {
      seenQueries.push(query);
      // This fixture has one Job, which owns and executes its entire budget scope.
      if (query === "SELECT COALESCE(budget_owner_job_id,id) AS root FROM jobs WHERE id=?") {
        assert.deepEqual(values, [jobId]);
        return [{ root: jobId }];
      }
      if (query === "SELECT id FROM jobs WHERE id=? OR budget_owner_job_id=? ORDER BY created_at,id") {
        assert.deepEqual(values, [jobId, jobId]);
        return [{ id: jobId }];
      }
      if (query === "SELECT id,budget_execution_job_id FROM jobs WHERE id=? FOR NO KEY UPDATE") {
        assert.deepEqual(values, [jobId]);
        return [{ id: jobId, budget_execution_job_id: jobId }];
      }
      if (query === "SELECT root.id FROM jobs j JOIN jobs root ON root.id=COALESCE(j.budget_owner_job_id,j.id) WHERE j.id=? AND COALESCE(root.budget_execution_job_id,root.id)=j.id") {
        assert.deepEqual(values, [jobId]);
        return [{ id: jobId }];
      }
      if (query === "SELECT job_id,event_id,payload_json FROM events WHERE job_id=ANY(?::uuid[]) AND type='control_receipt' AND payload_json->>'operation'='gateway_request_budget' ORDER BY job_seq") {
        assert.deepEqual(values, [[jobId]]);
        return [];
      }
      if (query.startsWith("SELECT effect_id FROM job_attempt_effects")) return state.effects.filter((effect) =>
        (effect.resource_identity_json as Row)?.job_token_id === values[2] && (effect.intent_json as Row)?.gateway_request_id === values[3]);
      if (query.startsWith("SELECT status FROM jobs")) return [{ status: "running" }];
      if (query.startsWith("SELECT id FROM job_tokens")) return values[0] === tokenId ? [{ id: tokenId }] : [];
      if (query.startsWith("SELECT id FROM job_attempts")) return values[0] === attemptId ? [{ id: attemptId }] : [];
      if (query.startsWith("SELECT payload_json FROM events")) return state.receipts.filter((row) => row.event_id === values[2]);
      if (query.startsWith("SELECT COALESCE(MAX(job_seq)")) return [{ next: state.receipts.length + 1 }];
      if (query.startsWith("INSERT INTO event_dedup")) return [];
      if (query.startsWith("INSERT INTO events(")) {
        if (state.receiptsWriteFailure) throw new Error("offline receipt write failure");
        state.receipts.push({ event_id: values[1], payload_json: values[4] }); return [];
      }
      if (query.startsWith("INSERT INTO job_event_rate_limits") || query.startsWith("UPDATE job_event_rate_limits")) return [];
      if (query.includes("FROM job_event_rate_limits")) return [{ job_id: jobId, window_started_at: new Date(),
        progress_count: 0, standard_count: 0, terminal_count: 0 }];
      if (query.startsWith("SELECT e.status, e.settlement_json, l.settlement_status, l.source, e.attempt_id")) {
        // Match the production receipt identity and original Attempt/effect ledger join.
        return state.effects.filter((entry) => entry.effect_kind === "gateway_model_request"
          && entry.job_id === values[0]
          && (entry.resource_identity_json as Row)?.job_token_id === values[1]
          && (entry.intent_json as Row)?.gateway_request_id === values[2]
          && (entry.intent_json as Row)?.workload === values[3]).slice(0, 2).map((effect) => {
          const ledger = state.ledger.find((entry) => entry.attempt_id === effect.attempt_id && entry.effect_id === effect.effect_id);
          return { ...effect, settlement_status: ledger?.settlement_status, source: ledger?.source };
        });
      }
      // #1260 / #1997：allowance 入口按路径做快照投影并 LEFT JOIN credentials（`jsonb_exists` 还原键的是否存在）。
      if (query.startsWith("SELECT jt.*") && query.includes("has_runtime_knobs")) {
        const source = snapshot as Row;
        return [{ ...tokenRow(state), binding_snapshot: source.gateway_provider_binding ?? null,
          has_runtime_knobs: "runtime_knobs" in source, runtime_knobs: source.runtime_knobs,
          has_agent_cli: "agent_cli" in source, agent_cli: source.agent_cli,
          has_pi_extensions: "pi_extensions" in source, pi_extensions: source.pi_extensions,
          cred_id: credential.id, cred_status: credential.status, cred_provider: credential.provider,
          cred_agent_cli: credential.agent_cli, cred_settings_config_json: credential.settings_config_json,
          cred_public_metadata_json: credential.public_metadata_json }];
      }
      if (query.startsWith("SELECT jt.*")) return [tokenRow(state)];
      if (query.startsWith("SELECT * FROM credentials")) return [credential];
      if (query.startsWith("SELECT status, project_id, agent_snapshot_json, type FROM jobs")) {
        onAdmission();
        return [{ status: "running", project_id: projectId, agent_snapshot_json: snapshot }];
      }
      if (query.startsWith("SELECT status, agent_snapshot_json FROM jobs")) {
        return [{ status: "running", agent_snapshot_json: snapshot }];
      }
      if (query.startsWith("SELECT id, workload, used_requests")) return [tokenRow(state)];
      if (query.startsWith("SELECT workload,max_requests,request_total_limit FROM job_tokens")) return [tokenRow(state)];
      if (query.startsWith("SELECT workload, used_requests, max_requests, request_total_limit FROM job_tokens")) return [tokenRow(state)];
      if (query.startsWith("SELECT count(*)::int AS count FROM job_attempts")) return [{ count: 1 }];
      if (query.startsWith("SELECT status,lease_expires_at")) return [{ status: "running", leased: true, within_time: true, agent_snapshot_json: snapshot }];
      if (query.startsWith("SELECT event_id,payload_json FROM events")) return [];
      if (query.startsWith("SELECT MIN(")) return [{ cap: null }];
      if (query.startsWith("SELECT COALESCE(SUM(l.total_tokens)")) return [{ total: state.usedTokens,
        pending: state.effects.filter((effect) => effect.status === "effect_pending").length,
        unresolved: state.effects.filter((effect) => effect.status === "unknown").length }];
      if (query.startsWith("UPDATE job_tokens SET used_requests = used_requests + 1")) {
        assert.equal(values[0], tokenId);
        return [{ used_requests: ++state.usedRequests }];
      }
      if (query.startsWith("SELECT * FROM job_attempts")) return [attempt];
      if (query.startsWith("INSERT INTO job_attempt_effects")) {
        state.effects.push({ ...values[0] as Row });
        return [{ id: randomUUID() }];
      }
      if (query.startsWith("SELECT id FROM jobs")) return [{ id: jobId }];
      if (query.startsWith("SELECT job_id, effect_kind, status FROM job_attempt_effects")
        || query.startsWith("SELECT status, settlement_json FROM job_attempt_effects")) {
        return state.effects.filter((effect) => effect.attempt_id === values[0] && effect.effect_id === values[1]);
      }
      if (query.startsWith("SELECT id FROM job_usage_ledger")
        || query.startsWith("SELECT job_id, project_id, attempt_id, job_token_id")) {
        return state.ledger.filter((entry) => entry.attempt_id === values[0] && entry.effect_id === values[1]);
      }
      if (query.startsWith("INSERT INTO job_usage_ledger")) {
        state.ledger.push({ ...values[0] as Row });
        return [{ id: randomUUID() }];
      }
      if (query.startsWith("UPDATE job_attempt_effects SET")) {
        const effect = state.effects.find((row) => row.effect_id === values[5]);
        assert.ok(effect, "settlement must use its admitted effect");
        effect.status = values[0];
        effect.settlement_json = values[1];
        return [{ effect_kind: "gateway_model_request" }];
      }
      if (query.startsWith("UPDATE job_attempt_effects e SET status='settled'")) return [];
      if (query.startsWith("SELECT job_id FROM job_attempts")) return [{ job_id: jobId }];
      if (query.startsWith("UPDATE job_tokens SET used_tokens")) { state.usedTokens += Number(values[0]); return []; }
      if (query.startsWith("SELECT COUNT(*)::int AS n")) return [{ n: 0 }];
      if (query.startsWith("SELECT claims_paused AS paused")) return [{ paused: false }];
      throw new Error(`Unexpected Gateway database access: ${query}`);
    };
    return Promise.resolve(rows());
  }, { json: (value: unknown) => value });
}
const fakeSql = Object.assign(makeSql(() => store), {
  async begin<T>(run: (tx: ReturnType<typeof makeSql>) => Promise<T>): Promise<T> {
    const pending = structuredClone(store);
    let admission = false;
    const tx = makeSql(() => pending, () => { admission = true; admissionAttempts += 1; });
    try {
      const result = await run(tx);
      if (admission && failuresRemaining > 0) { failuresRemaining -= 1; throw databaseError; }
      if (!admission) {
        settlementAttempts += 1;
        if (settlementError && settlementFailuresRemaining > 0) {
          settlementFailuresRemaining -= 1;
          throw settlementError;
        }
      }
      store = pending;
      return result;
    } catch (error) {
      rollbacks.push(pending);
      throw error;
    }
  },
});
const database = await import("./db.js");
mock.module(new URL("./db.js", import.meta.url), { namedExports: { ...database, sql: fakeSql } });
const transport = await import("./gateway-transparent-http.js");
let upstreamImpl: typeof transport.requestGatewayHttp;
mock.module(new URL("./gateway-transparent-http.js", import.meta.url), { namedExports: {
  ...transport, requestGatewayHttp: (input: Parameters<typeof transport.requestGatewayHttp>[0]) => upstreamImpl(input),
} });
const { registerGateway, hashJobToken } = await import("./gateway.js");
const { encryptSecret } = await import("./credentials.js");
const { freezeGatewayProviderBinding } = await import("./gateway-provider-binding.js");
const { freezePiExtensions } = await import("./pi-extensions.js");
const { renderMetrics } = await import("./metrics.js");
const { createFailureBoundary } = await import(new URL("../../../agent-harness/fixtures/pi-om-boundary-unit.mjs", import.meta.url).href);
const { PI_RPC_TRANSPORT_TRANSIENT_RESPONSE } = await import(new URL("../../../agent-harness/fixtures/pi-om-real-rpc.mjs", import.meta.url).href);
const conflictFixture = JSON.parse(readFileSync(new URL("../../../agent-harness/fixtures/pi-om-db-conflict.json", import.meta.url), "utf8"));
const encrypted = encryptSecret("offline-fixture-only");
const credential = { id: credentialId, ...encrypted, provider: "openai", kind: "llm_provider", status: "active",
  agent_cli: "pi", public_metadata_json: { base_url: "http://127.0.0.1:14100" }, model_catalog_json: [],
  settings_config_json: { providers: { openai: { api: "openai-completions", models: [{ id: model }] } } } };
const snapshot = { agent_cli: "pi", model, upstream_model: model, pi_provider: "openai", credential_id: credentialId,
  credential_provider: "openai", runtime_knobs: { job_token_max_requests: 0, stall_sec: 600, timeout_sec: 3600, provision_timeout_sec: 600, sources: {} }, config_files: [],
  settings_config_json: credential.settings_config_json, gateway_provider_binding: freezeGatewayProviderBinding(credential),
  pi_extensions: freezePiExtensions(["pi-observational-memory"], "pi", "deepsonar-base", { provider: "openai", model }, PI_EXTENSION_REGISTRY["pi-observational-memory"].min_runtime_image_version) };

function setup(t: TestContext, selected: GatewayWorkload, code: string, failures: number, upstreamStatus = 200,
  upstreamBody?: unknown, upstreamError?: Error) {
  store = emptyStore(); workload = selected; admissionAttempts = 0; settlementAttempts = 0; rollbacks = [];
  failuresRemaining = failures; settlementError = undefined; settlementFailuresRemaining = 0;
  databaseError = Object.assign(new Error("offline database conflict"), { code });
  const errors: unknown[] = [];
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => { errors.push(error); return reply.code(500).send({ error: "unhandled_database_error" }); });
  registerGateway(app);
  t.after(() => app.close());
  const upstream = t.mock.fn(async (input: Parameters<typeof transport.requestGatewayHttp>[0]) => {
    assert.equal(input.url, "http://127.0.0.1:14100/v1/chat/completions");
    assert.equal(store.usedRequests, 1, "admission must commit before sending upstream");
    assert.equal(store.effects.length, 1);
    if (upstreamError) throw upstreamError;
    const body = JSON.stringify(upstreamBody ?? { object: "chat.completion", model,
      choices: [{ index: 0, finish_reason: "stop", message: { content: "offline" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    return Object.assign(Readable.from([Buffer.from(body)], { objectMode: false }), { statusCode: upstreamStatus, statusMessage: "Fixture",
      headers: { "content-type": "application/json" }, rawHeaders: ["content-type", "application/json"], rawTrailers: [] }) as unknown as Awaited<ReturnType<typeof transport.requestGatewayHttp>>;
  });
  upstreamImpl = upstream;
  const requestId = randomUUID();
  return { errors, upstream,
    inject: (input: { method: "GET" | "POST"; url: string; headers?: Record<string, string>; payload?: unknown }) =>
      app.inject(input as unknown as { method: "GET" | "POST"; url: string; headers?: Record<string, string>; payload?: object }),
    receipt: async () => (await app.inject({ method: "GET", url: `/gateway/_settlement/${requestId}`,
    headers: { authorization: `Bearer ${token}` } })).json(),
    request: () => app.inject({ method: "POST", url: "/gateway/v1/chat/completions",
    headers: { authorization: `Bearer ${token}`, "x-deepsonar-request-id": requestId },
    payload: { model, messages: [{ role: "user", content: "offline" }] } }) };
}

test("#1260 allowance 入口只投影需要的快照键，不整列搬运冻结快照", async (t) => {
  const f = setup(t, "main", "40P01", 0);
  seenQueries.length = 0;
  const response = await f.inject({ method: "GET", url: "/gateway/_allowance",
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.statusCode, 200, response.body);
  const tokenQueries = seenQueries.filter((query) => query.startsWith("SELECT jt.*"));
  assert.ok(tokenQueries.length >= 1, "allowance 必须走 token 查询");
  for (const query of tokenQueries) {
    assert.match(query, /jsonb_exists/u, "allowance 入口必须用投影查询取快照键");
    // 整列选择的长相是「j.agent_snapshot_json, a.id AS attempt_id」；投影查询里
    // jsonb_exists(...) 后面也会跟逗号，所以按这条形状判定，而不是按列名。
    assert.doesNotMatch(query, /j\.agent_snapshot_json, a\.id AS attempt_id/u,
      "allowance 入口不得整列搬运冻结快照");
  }
});

async function counterValue(name: string, labels = ""): Promise<number> {
  const prefix = `${name}${labels} `;
  const line = (await renderMetrics()).split("\n").find((entry) => entry.startsWith(prefix));
  return line ? Number(line.slice(prefix.length)) : 0;
}

test("#1262 settlement 查不到回执时计入 not_found 指标", async (t) => {
  const f = setup(t, "main", "40P01", 0);
  const labels = '{result="not_found"}';
  const before = await counterValue("deepsonar_gateway_settlement_total", labels);
  const response = await f.inject({ method: "GET", url: `/gateway/_settlement/${randomUUID()}`,
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.statusCode, 404, response.body);
  assert.deepEqual(JSON.parse(response.body), { status: "not_found" });
  const after = await counterValue("deepsonar_gateway_settlement_total", labels);
  assert.equal(after, before + 1, "not_found 必须落指标");
});

async function conflictCount(code: string, exhausted = false): Promise<number> {
  const metric = exhausted ? "exhausted" : "retries";
  const prefix = `deepsonar_gateway_db_conflict_${metric}_total{workload="${workload}",code="${code}"} `;
  const line = (await renderMetrics()).split("\n").find((entry) => entry.startsWith(prefix));
  return line ? Number(line.slice(prefix.length)) : 0;
}

async function assertConsumer(response: { statusCode: number; body: string }, degraded: boolean, receipt = { status: "unknown" } as Row) {
  const body = JSON.parse(response.body);
  // Exercise both the full HTTP envelope and the SDK's message-only error text.
  for (const error of [`${response.statusCode} ${response.body}`, `${response.statusCode}: ${body.error?.message ?? "upstream response"}`]) {
    const boundary = await createFailureBoundary(error, receipt);
    try {
      if (degraded) {
        await boundary.event("agent_start");
        await boundary.event("agent_before_settle");
        assert.equal(boundary.messages[0]?.customType, "deepsonar.om.status");
        assert.equal(boundary.messages[0]?.details.code, "PI_OM_WORKER_TRANSIENT");
        assert.equal(boundary.messages[0]?.details.fallback, "native_compaction");
        assert.equal(await boundary.event("session_before_compact"), undefined);
        assert.equal(boundary.messages.length, 1, "the safe fallback must be reported exactly once");
      } else {
        await boundary.event("agent_start").catch(() => {});
        await assert.rejects(boundary.event("agent_before_settle"), /PI_OM_(?:UNKNOWN_EFFECT|PROTOCOL_WORKER_FAILURE)/u);
        await assert.rejects(boundary.event("session_before_compact"), /PI_OM_(?:UNKNOWN_EFFECT|PROTOCOL_WORKER_FAILURE)/u);
        assert.equal(boundary.messages.length, 0);
      }
      assert.equal(boundary.entries.length, 0, "failed OM work must not publish a memory entry");
    } finally { boundary.close(); }
  }
}

for (const selected of ["main", "observational_memory"] as const) {
  for (const code of ["40P01", "40001", "55P03"]) {
    test(`${selected} admission retries ${code} with one committed effect and one upstream request`, async (t) => {
      const fixture = setup(t, selected, code, 2);
      const before = await conflictCount(code);
      const exhaustedBefore = await conflictCount(code, true);
      const response = await fixture.request();
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(fixture.errors, []);
      assert.equal(admissionAttempts, 3);
      assert.equal(fixture.upstream.mock.callCount(), 1);
      assert.deepEqual(rollbacks.map((state) => [state.usedRequests, state.effects.length]), [[1, 1], [1, 1]]);
      assert.equal(store.usedRequests, 1);
      assert.equal(store.effects.length, 1);
      assert.equal(store.effects[0]?.status, "settled");
      assert.equal(store.ledger.length, 1);
      assert.equal(store.ledger[0]?.workload, selected);
      assert.equal(store.usedTokens, 2);
      assert.equal(await conflictCount(code), before + 2);
      assert.equal(await conflictCount(code, true), exhaustedBefore);
    });

    test(`${selected} exhausted ${code} rolls back admission and exposes the exact consumer envelope`, async (t) => {
      const fixture = setup(t, selected, code, 3);
      const before = await conflictCount(code);
      const exhaustedBefore = await conflictCount(code, true);
      const response = await fixture.request();
      assert.equal(response.statusCode, 503, response.body);
      assert.deepEqual(fixture.errors, []);
      assert.equal(admissionAttempts, 3);
      assert.equal(fixture.upstream.mock.callCount(), 0);
      assert.deepEqual({ ...store, receipts: [] }, emptyStore());
      assert.equal(store.receipts.length, 1, "a separate durable no-effect receipt survives the rolled-back admission");
      assert.deepEqual(rollbacks.map((state) => [state.usedRequests, state.effects.length]), [[1, 1], [1, 1], [1, 1]]);
      const body = response.json();
      assert.equal(body.error_code, "database_conflict");
      assert.equal(body.retryable, true);
      assert.equal(body.attempts, 3);
      if (selected === "observational_memory") assert.deepEqual(body, conflictFixture);
      else { assert.equal(body.error.type, "database_conflict"); assert.equal(body.error.effect_status, undefined); }
      assert.equal(await conflictCount(code), before + 3);
      assert.equal(await conflictCount(code, true), exhaustedBefore + 1);
      await assertConsumer(response, selected === "observational_memory", selected === "observational_memory" ? await fixture.receipt() : { status: "unknown" });
    });
  }

  test(`${selected} wrapped conflict labels use the recognized cause, not arbitrary outer codes`, async (t) => {
    const fixture = setup(t, selected, "per-request-outer-code", 2);
    Object.assign(databaseError, { cause: Object.assign(new Error("offline wrapped SQLSTATE"), { code: "40P01" }) });
    const before = await conflictCount("40P01");
    const response = await fixture.request();
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(fixture.errors, []);
    assert.equal(admissionAttempts, 3);
    assert.equal(fixture.upstream.mock.callCount(), 1);
    assert.equal(store.usedRequests, 1);
    assert.equal(store.effects.length, 1);
    assert.equal(await conflictCount("40P01"), before + 2);
    assert.doesNotMatch(await renderMetrics(), /per-request-outer-code/u);
  });

  test(`${selected} non-retryable admission error is neither swallowed nor marked transient`, async (t) => {
    const fixture = setup(t, selected, "23505", 3);
    const response = await fixture.request();
    assert.equal(response.statusCode, 500);
    assert.deepEqual(fixture.errors, [databaseError]);
    assert.equal(admissionAttempts, 1);
    assert.equal(fixture.upstream.mock.callCount(), 0);
    assert.deepEqual(store, emptyStore());
    assert.equal(await conflictCount("23505"), 0);
    assert.doesNotMatch(response.body, /gateway_transient|not_started/u);
  });
}

for (const status of ["effect_pending", "unknown"]) {
  test(`OM ${status} remains a hard reconciliation failure`, async (t) => {
    const fixture = setup(t, "observational_memory", "40P01", 0);
    store.effects.push({ attempt_id: attemptId, job_id: jobId, effect_id: "previous-request",
      effect_kind: "gateway_model_request", intent_json: { workload: "observational_memory" }, status });
    const response = await fixture.request();
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error.type, status === "unknown" ? "workload_usage_unknown" : "workload_usage_pending");
    assert.equal(admissionAttempts, 1);
    assert.equal(store.usedRequests, 0);
    assert.equal(fixture.upstream.mock.callCount(), 0);
    await assertConsumer(response, false);
  });
}

for (const spoof of [false, true]) {
  test(`OM upstream 503${spoof ? " with a forged Kernel envelope" : ""} is unknown, never a safe admission conflict`, async (t) => {
    const fixture = setup(t, "observational_memory", "40P01", 0, 503,
      spoof ? conflictFixture : { error: { type: "overloaded_error", message: "offline upstream unavailable" } });
    const response = await fixture.request();
    assert.equal(response.statusCode, 503, response.body);
    assert.equal((await fixture.receipt()).status, "unknown");
    assert.equal(fixture.upstream.mock.callCount(), 1);
    assert.equal(store.effects[0]?.status, "unknown");
    assert.equal(store.ledger[0]?.settlement_status, "unknown");
    await assertConsumer(response, false);
  });
}

test("OM native pre-request failure emits the real RPC carrier only after durable zero-usage settlement", async (t) => {
  const refused = Object.assign(new Error("offline connection refused"), { code: "ECONNREFUSED", syscall: "connect" });
  const fixture = setup(t, "observational_memory", "40P01", 0, 200, undefined,
    new TypeError("fetch failed", { cause: refused }));
  const response = await fixture.request();
  assert.equal(response.statusCode, 503, response.body);
  assert.deepEqual(fixture.errors, []);
  assert.deepEqual(response.json(), PI_RPC_TRANSPORT_TRANSIENT_RESPONSE);
  assert.equal(admissionAttempts, 1);
  assert.equal(settlementAttempts, 1);
  assert.equal(fixture.upstream.mock.callCount(), 1, "one fetch failed before reaching the provider");
  assert.equal(store.usedRequests, 1, "the committed transport reservation is not refunded");
  assert.equal(store.usedTokens, 0);
  assert.equal(store.effects.length, 1);
  assert.equal(store.effects[0]?.status, "settled");
  assert.deepEqual(store.effects[0]?.settlement_json, {
    result: "never_started", external_effect: false, response_status: "not_started", total_tokens: 0, source: "gateway_error",
  });
  assert.equal(store.ledger.length, 1);
  assert.equal(store.ledger[0]?.total_tokens, 0);
  assert.equal(store.ledger[0]?.settlement_status, "settled");
  await assertConsumer(response, true, await fixture.receipt());
});

test("OM pre-request failure remains hard when zero-usage settlement cannot commit", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const refused = Object.assign(new Error("offline connection refused"), { code: "ECONNREFUSED", syscall: "connect" });
  const fixture = setup(t, "observational_memory", "40P01", 0, 200, undefined,
    new TypeError("fetch failed", { cause: refused }));
  settlementError = Object.assign(new Error("offline no-effect settlement conflict"), { code: "40001" });
  settlementFailuresRemaining = 3;
  const response = await fixture.request();
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.type, "workload_usage_unknown");
  assert.doesNotMatch(response.body, /gateway_transient|not_started/u);
  assert.deepEqual(fixture.errors, []);
  assert.equal(admissionAttempts, 1);
  assert.equal(settlementAttempts, 3);
  assert.equal(fixture.upstream.mock.callCount(), 1);
  assert.equal(store.usedRequests, 1);
  assert.equal(store.effects[0]?.status, "effect_pending");
  assert.equal(store.ledger.length, 0);
  await assertConsumer(response, false);
});

test("OM settlement retries transient 40P01 DB conflict without replaying upstream", async (t) => {
  t.mock.method(console, "warn", () => {});
  const fixture = setup(t, "observational_memory", "40P01", 0);
  settlementError = databaseError;
  settlementFailuresRemaining = 2;
  const before = await counterValue("deepsonar_database_conflict_retries_total", '{operation="gateway_usage_settlement",code="40P01"}');
  const response = await fixture.request();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(admissionAttempts, 1);
  assert.equal(settlementAttempts, 3);
  assert.equal(fixture.upstream.mock.callCount(), 1);
  assert.equal(store.effects[0]?.status, "settled");
  assert.equal(store.ledger.length, 1);
  const after = await counterValue("deepsonar_database_conflict_retries_total", '{operation="gateway_usage_settlement",code="40P01"}');
  assert.equal(after, before + 2);
});

test("OM settlement conflict stays fail-closed after bounded DB retries exhaust", async (t) => {
  const fixture = setup(t, "observational_memory", "40P01", 0);
  settlementError = databaseError;
  settlementFailuresRemaining = 3;
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const response = await fixture.request();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal((await fixture.receipt()).status, "pending");
  assert.equal(admissionAttempts, 1);
  assert.equal(settlementAttempts, 3);
  assert.equal(fixture.upstream.mock.callCount(), 1);
  assert.equal(store.effects[0]?.status, "effect_pending");
  assert.equal(store.ledger.length, 0);
  await assertConsumer(response, false);
});

// Real Gateway↔wrapper bridge over the rolled-back admission: each fresh
// wrapper instance must degrade only on the durable, scoped no-effect receipt
// it reads back over the real settlement endpoint — never on the 503 prose.
for (const stage of ["fresh", "reinstantiated"] as const) {
  test(`OM rollback leaves a durable receipt the ${stage === "fresh" ? "first" : "re-instantiated"} wrapper reads over the real bridge`, async (t) => {
    const fixture = setup(t, "observational_memory", "40P01", 3);
    const posts: string[] = [];
    const spawnBridge = async () => await createFailureBoundary("unused SDK fallback", undefined, {
      token, api: "openai-completions",
      controlRequest: async (input: { path: string; headers: Record<string, string> }) => {
        assert.equal(input.headers.authorization, `Bearer ${token}`);
        const path = input.path.replace(/^\/om(?=\/)/u, "/gateway");
        const response = await fixture.inject({ method: "GET", url: path, headers: input.headers });
        return { statusCode: response.statusCode, body: response.body };
      },
      modelRequest: async (input: { options: Record<string, unknown> }) => {
        const headers = input.options.headers as Record<string, string>;
        const requestId = headers["x-deepsonar-request-id"]!;
        assert.match(requestId, /^[a-f0-9-]{36}$/u);
        posts.push(requestId);
        const response = await fixture.inject({ method: "POST", url: "/gateway/v1/chat/completions",
          headers: { ...headers, authorization: `Bearer ${token}` },
          payload: { model, messages: [{ role: "user", content: "offline" }] } });
        assert.equal(response.statusCode, 503, response.body);
        assert.deepEqual(JSON.parse(response.body), conflictFixture);
        return { statusCode: response.statusCode, body: response.body };
      },
    });
    const boundary = await spawnBridge();
    try {
      await boundary.event("agent_start");
      await boundary.event("agent_before_settle");
      assert.deepEqual(boundary.bridgeErrors, []);
      assert.equal(boundary.messages[0]?.customType, "deepsonar.om.status");
      assert.equal(boundary.messages[0]?.details.code, "PI_OM_WORKER_TRANSIENT");
      assert.equal(boundary.messages[0]?.details.fallback, "native_compaction");
      assert.equal(boundary.messages.length, 1, "the safe fallback must be reported exactly once");
      assert.equal(boundary.entries.length, 0);
      assert.deepEqual({ usedRequests: store.usedRequests, effects: store.effects.length,
        ledger: store.ledger.length, receipts: store.receipts.length },
        { usedRequests: 0, effects: 0, ledger: 0, receipts: posts.length },
        "the rollback must leave no admission effect and exactly one durable receipt per wrapper request");
      assert.equal(admissionAttempts, 3);
      assert.equal(fixture.upstream.mock.callCount(), 0, "an admission that exhausts retries never reaches upstream");

      if (stage === "reinstantiated") {
        // A fully re-created wrapper (same token, fresh process state) must read
        // its own freshly persisted proof the same way.
        failuresRemaining = 3;
        const wrapper = await spawnBridge();
        try {
          await wrapper.event("agent_start");
          await wrapper.event("agent_before_settle");
          assert.equal(wrapper.messages[0]?.details.code, "PI_OM_WORKER_TRANSIENT");
          assert.equal(wrapper.entries.length, 0);
        } finally { wrapper.close(); }
      }

      // Restart read-back over the real settlement endpoint: the persisted
      // receipts stay recoverable for every scope they were written for.
      const restarted = Fastify();
      registerGateway(restarted);
      try {
        for (const requestId of posts) {
          const reread = await restarted.inject({ method: "GET", url: `/gateway/_settlement/${requestId}`,
            headers: { authorization: `Bearer ${token}` } });
          assert.equal(reread.statusCode, 200, reread.body);
          assert.deepEqual(reread.json(), { status: "not_started", reason: "gateway_transient" });
        }
      } finally { await restarted.close(); }
    } finally { boundary.close(); }
  });
}

test("OM rollback without a persisted no-effect receipt stays a hard unknown for the wrapper", async (t) => {
  t.mock.method(console, "error", () => {});
  const fixture = setup(t, "observational_memory", "40P01", 3);
  store.receiptsWriteFailure = true;
  let rejected = false;
  const boundary = await createFailureBoundary("unused SDK fallback", undefined, {
    token, api: "openai-completions",
    controlRequest: async (input: { path: string; headers: Record<string, string> }) => {
      const path = input.path.replace(/^\/om(?=\/)/u, "/gateway");
      const response = await fixture.inject({ method: "GET", url: path, headers: input.headers });
      return { statusCode: response.statusCode, body: response.body };
    },
    modelRequest: async (input: { options: Record<string, unknown> }) => {
      const headers = input.options.headers as Record<string, string>;
      assert.match(headers["x-deepsonar-request-id"]!, /^[a-f0-9-]{36}$/u);
      const response = await fixture.inject({ method: "POST", url: "/gateway/v1/chat/completions",
        headers: { ...headers, authorization: `Bearer ${token}` },
        payload: { model, messages: [{ role: "user", content: "offline" }] } });
      rejected = response.statusCode === 503;
      return { statusCode: response.statusCode, body: response.body };
    },
  });
  try {
    await boundary.event("agent_start").catch(() => {});
    await assert.rejects(boundary.event("agent_before_settle"), /PI_OM_UNKNOWN_EFFECT/u);
    await assert.rejects(boundary.event("session_before_compact"), /PI_OM_UNKNOWN_EFFECT/u);
    assert.ok(rejected, "the wrapper request was still rejected by the gateway");
    assert.equal(boundary.messages.length, 0, "missing durable proof never announces a safe fallback");
    assert.equal(boundary.entries.length, 0);
    assert.equal(store.receipts.length, 0, "the failed receipt write must not leave a receipt behind");
    assert.deepEqual({ usedRequests: store.usedRequests, effects: store.effects.length, ledger: store.ledger.length },
      { usedRequests: 0, effects: 0, ledger: 0 });
  } finally { boundary.close(); }
});

test("#1230 历史 Attempt 的 gateway_error 回执只回答已结算，绝不升级成新的 not_started", async (t) => {
  const fixture = setup(t, "main", "40P01", 0);
  const requestId = randomUUID();
  const historicalAttempt = randomUUID();
  const effectId = `gateway_model_request:${tokenId}:1`;
  store.effects.push({ attempt_id: historicalAttempt, job_id: jobId, effect_id: effectId,
    effect_kind: "gateway_model_request", status: "settled",
    resource_identity_json: { job_token_id: tokenId },
    intent_json: { gateway_request_id: requestId, workload: "main" },
    settlement_json: { result: "never_started", external_effect: false, source: "gateway_error" } });
  store.ledger.push({ attempt_id: historicalAttempt, job_id: jobId, effect_id: effectId,
    settlement_status: "settled", source: "gateway_error", total_tokens: 0 });
  const probe = await fixture.inject({ method: "GET", url: `/gateway/_settlement/${requestId}`,
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(probe.statusCode, 200, probe.body);
  assert.deepEqual(probe.json(), { status: "settled" },
    "only the active Attempt's own no-start settlement may answer not_started");
});

test("#1230 同用途但不同 effect_kind 的记录不会被当成结算回执", async (t) => {
  const fixture = setup(t, "main", "40P01", 0);
  const requestId = randomUUID();
  const attemptKey = `gateway_model_request:${tokenId}:1`;
  store.effects.push({ attempt_id: attemptId, job_id: jobId, effect_id: attemptKey, effect_kind: "agent_run",
    status: "settled", resource_identity_json: { job_token_id: tokenId },
    intent_json: { gateway_request_id: requestId, workload: "main" },
    settlement_json: { result: "never_started", external_effect: false, source: "gateway_error" } });
  store.ledger.push({ attempt_id: attemptId, job_id: jobId, effect_id: attemptKey,
    settlement_status: "settled", source: "gateway_error", total_tokens: 0 });
  const probe = await fixture.inject({ method: "GET", url: `/gateway/_settlement/${requestId}`,
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(probe.statusCode, 404, probe.body);
  assert.deepEqual(probe.json(), { status: "not_found" });
});

test("#1260 allowance 咨询记耗时分布", async (t) => {
  const metricValue = async (name: string, labels = "") => {
    const prefix = `${name}${labels} `;
    const line = (await renderMetrics()).split("\n").find((entry) => entry.startsWith(prefix));
    return line ? Number(line.slice(prefix.length)) : 0;
  };
  const f = setup(t, "main", "40P01", 0);
  const queriesBefore = seenQueries.length;
  const before = await metricValue("deepsonar_gateway_allowance_duration_seconds_count", '{result="ok"}');
  const beforeLookup = await metricValue("deepsonar_gateway_allowance_stage_duration_seconds_count", '{stage="lookup"}');
  const beforeBudget = await metricValue("deepsonar_gateway_allowance_stage_duration_seconds_count", '{stage="budget"}');
  const response = await f.inject({ method: "GET", url: "/gateway/_allowance",
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.statusCode, 200, response.body);
  const allowanceQueries = seenQueries.slice(queriesBefore);
  assert.equal(allowanceQueries.some((q) => q.startsWith("SELECT * FROM credentials")), false, "allowance 不得再冗余查询 credentials");
  assert.equal(allowanceQueries.some((q) => q.startsWith("SELECT status FROM jobs")), false, "allowance 不得再冗余查询 jobs.status");
  const after = await metricValue("deepsonar_gateway_allowance_duration_seconds_count", '{result="ok"}');
  const afterLookup = await metricValue("deepsonar_gateway_allowance_stage_duration_seconds_count", '{stage="lookup"}');
  const afterBudget = await metricValue("deepsonar_gateway_allowance_stage_duration_seconds_count", '{stage="budget"}');
  assert.equal(after, before + 1, "成功的 allowance 咨询必须计入耗时分布");
  assert.equal(afterLookup, beforeLookup + 1, "lookup 阶段必须计入分阶段耗时分布");
  assert.equal(afterBudget, beforeBudget + 1, "budget 阶段必须计入分阶段耗时分布");
  const metrics = await renderMetrics();
  assert.match(metrics, /# HELP deepsonar_gateway_allowance_duration_seconds /u);
  assert.match(metrics, /# HELP deepsonar_gateway_allowance_stage_duration_seconds /u);
});

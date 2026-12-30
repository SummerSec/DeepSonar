import { DSH_PRIVATE_CREDENTIALS_SOURCE, PRIVATE_CREDENTIAL_READER_SOURCE } from "./private-credential-reader.js";
import { readModelRetryPolicy } from "./model-retry-policy.js";
import { privateJobFixture } from "./private-job-fixture.js";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { DSH_REQUEST_BUDGET_SOURCE, DSH_REQUEST_BUDGET_VENDOR_SHA256 } from "./dsh-request-budget.js";
import { DSH_REQUEST_BUDGET_ARTIFACT_SHA256, DSH_REQUEST_BUDGET_IMAGE_GUARD_SOURCE } from "./dsh-runtime-image-guard.js";

test("pinned Node 24 canonical printing accepts transform and rejects invalid API options", () => {
  const source = "function project<T>(value: T): T { return value; }";
  const canonical = stripTypeScriptTypes(source, { mode: "transform" });
  assert.equal(canonical, stripTypeScriptTypes(stripTypeScriptTypes(source), { mode: "transform" }));
  assert.doesNotMatch(canonical, /<T>|: T/u);
  assert.throws(() => {
    // @ts-expect-error Node 24 permits only strip and transform modes.
    stripTypeScriptTypes(source, { mode: "invalid" });
  }, { code: "ERR_INVALID_ARG_VALUE" });
  assert.throws(() => {
    // @ts-expect-error Node 24 permits source maps only in transform mode.
    stripTypeScriptTypes(source, { mode: "strip", sourceMap: true });
  }, { code: "ERR_INVALID_ARG_VALUE" });
});

test("DSH image preflight rejects old, incomplete and mismatched governed plugin content", () => {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const root = "/opt/deepsonar/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai";
  const vendor = "synthetic pinned vendor";
  const artifact = "synthetic governed artifact";
  const manifestPath = root + "/lib/deepsonar-request-budget.manifest.json";
  const manifest = { version: 1, vendorVersion: "0.2.2-rc.1", sdkVersion: "1.5.2",
    vendorSha256: hash(vendor), artifactSha256: hash(artifact), helperSha256: hash(DSH_REQUEST_BUDGET_SOURCE) };
  const valid = new Map([
    ["/opt/deepsonar/dsh/node_modules/@deepseek-ai/dsh-credentials/deepsonar-job-credentials.mjs", DSH_PRIVATE_CREDENTIALS_SOURCE],
    [root + "/package.json", JSON.stringify({ name: "@deepseek-ai/dsh-llm-pi-ai", version: "0.2.2-rc.1" })],
    [manifestPath, JSON.stringify(manifest)],
    [root + "/lib/index.js", vendor], [root + "/lib/deepsonar-index.js", artifact],
    [root + "/lib/deepsonar-request-budget.mjs", DSH_REQUEST_BUDGET_SOURCE],
    ["/opt/deepsonar/dsh/node_modules/@earendil-works/pi-ai/package.json", JSON.stringify({ name: "@earendil-works/pi-ai", version: "1.5.2" })],
  ]);
  const check = (files: Map<string, string>) => {
    const output = { stdout: "", stderr: "", exitCode: 0 };
    const guard = DSH_REQUEST_BUDGET_IMAGE_GUARD_SOURCE
      .replace(DSH_REQUEST_BUDGET_VENDOR_SHA256, hash(vendor))
      .replace(DSH_REQUEST_BUDGET_ARTIFACT_SHA256, hash(artifact));
    runInNewContext(guard, {
      require: (name: string) => {
        if (name === "node:crypto") return { createHash };
        assert.equal(name, "node:fs");
        return { readFileSync: (file: string) => {
          if (!files.has(file)) throw new Error("ENOENT");
          return files.get(file);
        } };
      },
      process: { stdout: { write: (value: string) => { output.stdout += value; } },
        stderr: { write: (value: string) => { output.stderr += value; } },
        set exitCode(value: number) { output.exitCode = value; } },
    });
    return output;
  };
  assert.deepEqual(check(valid), { stdout: "DSH_REQUEST_BUDGET_IMAGE_READY\n", stderr: "", exitCode: 0 });
  for (const missing of valid.keys()) {
    const files = new Map(valid); files.delete(missing);
    assert.equal(check(files).exitCode, 78, missing);
  }
  for (const field of ["version", "vendorVersion", "sdkVersion", "vendorSha256", "helperSha256", "artifactSha256"]) {
    const files = new Map(valid); files.set(manifestPath, JSON.stringify({ ...manifest, [field]: "stale" }));
    assert.equal(check(files).exitCode, 78, field);
  }
  for (const file of ["index.js", "deepsonar-index.js", "deepsonar-request-budget.mjs"]) {
    const files = new Map(valid); files.set(root + "/lib/" + file, "changed bytes");
    assert.equal(check(files).exitCode, 78, file);
  }
  // A self-consistent image manifest is not authority to choose executable code.
  for (const replacement of [vendor, "arbitrary ungoverned entrypoint"]) {
    const files = new Map(valid);
    files.set(root + "/lib/deepsonar-index.js", replacement);
    files.set(manifestPath, JSON.stringify({ ...manifest, artifactSha256: hash(replacement) }));
    assert.deepEqual(check(files), { stdout: "", stderr: "DSH_REQUEST_BUDGET_IMAGE_CONTENT_INVALID\n", exitCode: 78 });
  }
  // Even a self-consistent old manifest cannot opt into the current helper policy.
  const stale = new Map(valid);
  stale.set(root + "/lib/deepsonar-request-budget.mjs", "old helper");
  stale.set(manifestPath, JSON.stringify({ ...manifest, helperSha256: hash("old helper") }));
  assert.equal(check(stale).exitCode, 78);
  const oldImage = new Map([[root + "/package.json", valid.get(root + "/package.json")!], [root + "/lib/index.js", vendor]]);
  assert.deepEqual(check(oldImage), { stdout: "", stderr: "DSH_REQUEST_BUDGET_IMAGE_CONTENT_INVALID\n", exitCode: 78 });
});

async function retryFixture(raw?: string, remainingMs = 10_000, api = "openai-completions") {
  const now = 1_800_000_000_000;
  const source = DSH_REQUEST_BUDGET_SOURCE
    .replace(DSH_RETRY_DELAY_IMPORT, `
      export const fixture = { now: ${now}, allowances: [], requests: [], settlements: [], waits: [],
        failures: [], remaining: 64, receipt: 'not_started', duringWait: undefined, secondDenial: undefined,
        pendingCount: 0, pendingType: 'REPAIR_USAGE_PENDING' };
      const Date = { now: () => fixture.now, parse: globalThis.Date.parse };
      const delay = async (ms, _value, { signal } = {}) => {
        fixture.waits.push(ms);
        await fixture.duringWait?.(signal);
        signal?.throwIfAborted();
      };
      const fetch = async (url, { headers, signal } = {}) => {
        if (url.endsWith('/_allowance')) {
          fixture.allowances.push(url);
          if (fixture.pendingCount > 0) {
            fixture.pendingCount -= 1;
            return Response.json({ error: { type: fixture.pendingType } }, { status: 409 });
          }
          if (fixture.allowances.length === 2 && fixture.secondDenial) return Response.json({
            error: { type: fixture.secondDenial },
          }, { status: fixture.secondDenial.endsWith('_USAGE_UNKNOWN') ? 409 : 429 });
          return Response.json({ remaining_tokens: fixture.allowances.length === 1 ? 64 : fixture.remaining, policy_required: true });
        }
        if (url.includes('/_settlement/')) {
          fixture.settlements.push(url.split('/').at(-1));
          return Response.json({ status: fixture.receipt, reason: 'gateway_transient' });
        }
        fixture.requests.push(headers);
        const outcome = fixture.failures.shift();
        if (outcome?.sdkTimeout) signal.throwIfAborted();
        if (outcome instanceof Error) throw outcome;
        return Response.json({ error: { type: outcome?.code } }, { status: outcome?.status ?? 200 });
      };
    `)
    .replace(PRIVATE_CREDENTIAL_READER_SOURCE, "const readPrivateCredential = () => 'synthetic-token';")
    + `\n// fixture ${randomUUID()}`;
  const policy = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const model = { provider: "fixture", id: "model", api, maxTokens: 256,
    baseUrl: "http://127.0.0.1:3100/gateway" };
  const env = { DEEPSONAR_DSH_FROZEN_IDENTITY: JSON.stringify(model), DEEPSONAR_REQUEST_POLICY_UPSTREAM: model.baseUrl,
    DEEPSONAR_JOB_DEADLINE_AT: new Date(now + remainingMs).toISOString(), DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: raw };
  const frozenIdentity = policy.frozenDshIdentity(env);
  const controller = new AbortController();
  const events: Array<{ type: string; error?: { errorMessage: string } }> = [];
  const limits: number[] = [];
  const run = async () => {
    async function* delegate(_model: unknown, _context: unknown, options: {
      maxTokens: number; maxRetries: number; fetch: typeof fetch; headers: Record<string, string>;
    }) {
      limits.push(options.maxTokens);
      assert.equal(options.maxRetries, 0);
      try {
        const sdkTimeout = policy.fixture.failures[0]?.sdkTimeout;
        const response = await options.fetch(model.baseUrl + "/chat/completions", {
          headers: options.headers, ...(sdkTimeout ? { signal: AbortSignal.abort() } : {}),
        });
        if (response.ok) { yield { type: "done" }; return; }
        const { error } = await response.json() as { error: { type?: string } };
        yield { type: "error", reason: "error", error: { errorMessage: error.type ?? String(response.status) } };
      } catch (error) {
        yield { type: "error", reason: "error", error: { errorMessage: String(error) } };
      }
    }
    for await (const event of policy.streamDshSdkCall({ model, context: { messages: [] }, delegate,
      options: { apiKey: frozenIdentity.token, signal: controller.signal }, frozenIdentity })) events.push(event);
  };
  return { ...policy, frozenIdentity, env, now, run, events, controller, limits };
}

const DSH_RETRY_DELAY_IMPORT = "import { setTimeout as delay } from 'node:timers/promises';";

test("#1476 DSH 冻结与 Pi 同源的配置和绝对截止时间，非法值只告警一次", async context => {
  const warn = context.mock.method(console, "warn", () => {});
  for (const raw of [undefined, "-1", "2.5", "101", "0", "1", "4"]) {
    const f = await retryFixture(raw);
    const expected = readModelRetryPolicy(f.env, () => {});
    assert.equal(f.frozenIdentity.maxAttempts, Math.max(1, expected.maxAttempts));
    assert.equal(f.frozenIdentity.deadlineMs, f.now + 10_000);
    f.env.DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS = "99";
    f.env.DEEPSONAR_JOB_DEADLINE_AT = new Date(f.now + 1).toISOString();
    assert.strictEqual(f.frozenDshIdentity(f.env), f.frozenIdentity);
  }
  assert.equal(warn.mock.callCount(), 3);
  assert.ok(warn.mock.calls.every(call => String(call.arguments[0]).includes("DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS")));
});

test("#1476 连接失败、超时和网关瞬态状态在逐次准入后重试", async () => {
  for (const failure of [{ status: 502 }, { status: 503 }, { status: 504 },
    new Error("连接故障", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) }),
    new DOMException("超时", "TimeoutError"), { sdkTimeout: true }]) {
    const f = await retryFixture("2");
    f.fixture.failures.push(failure);
    f.fixture.remaining = 32;
    await f.run();
    assert.deepEqual(f.events, [{ type: "done" }]);
    assert.deepEqual(f.fixture.waits, [100]);
    assert.deepEqual(f.limits, [64, 32]);
    assert.equal(f.fixture.allowances.length, 2);
    const [first, second] = f.fixture.requests;
    assert.deepEqual(f.fixture.settlements, [first["x-deepsonar-request-id"]]);
    assert.equal(second["x-deepsonar-retry-of"], first["x-deepsonar-request-id"]);
    assert.notEqual(second["x-deepsonar-request-id"], first["x-deepsonar-request-id"]);
  }
});

test("#1476 DSH 停在冻结的总尝试上限", async () => {
  for (const [raw, attempts] of [["0", 1], ["1", 1], ["2", 2]] as const) {
    const f = await retryFixture(raw);
    f.fixture.failures.push(...Array.from({ length: 3 }, () => ({ status: 502 })));
    await f.run();
    assert.equal(f.fixture.requests.length, attempts);
    assert.equal(f.fixture.allowances.length, attempts);
    assert.equal(f.fixture.waits.length, attempts - 1);
    assert.equal(f.events.length, 1);
    assert.equal(f.events[0]?.error?.errorMessage, "502");
  }
});

test("#1476 DSH 对永久错误或缺少未开始凭证的请求停手", async () => {
  const failures = [401, 403, 404, 408, 429, 500].map(status => ({ status }));
  for (const failure of [...failures, { status: 502, code: "JOB_TOKEN_EXHAUSTED" },
    { status: 502, code: "REPAIR_USAGE_UNKNOWN" }]) {
    const f = await retryFixture("2");
    f.fixture.failures.push(failure);
    await f.run();
    assert.equal(f.events[0]?.type, "error");
    assert.equal(f.events.length, 1);
    assert.equal(f.fixture.requests.length, 1);
    assert.equal(f.fixture.allowances.length, 1);
    assert.deepEqual(f.fixture.waits, []);
    assert.deepEqual(f.fixture.settlements, []);
  }
  const f = await retryFixture("2");
  f.fixture.failures.push({ status: 502 });
  f.fixture.receipt = "unknown";
  await f.run();
  assert.equal(f.events[0]?.error?.errorMessage, "502");
  assert.equal(f.fixture.requests.length, 1);
  assert.equal(f.fixture.allowances.length, 1);
  assert.equal(f.fixture.settlements.length, 1);
  assert.deepEqual(f.fixture.waits, []);
});

test("#1476 协议不受支持时不发送模型请求", async () => {
  const f = await retryFixture("2", 10_000, "unsupported");
  await assert.rejects(f.run(), /PI_MAIN_BUDGET_PROTOCOL_UNSUPPORTED/u);
  assert.deepEqual(f.fixture.requests, []);
});

test("#1476 第二次请求或 token 准入被拒后停止发送", async () => {
  for (const denial of ["JOB_REQUEST_EXHAUSTED", "JOB_TOKEN_EXHAUSTED", "REPAIR_USAGE_UNKNOWN", undefined]) {
    const f = await retryFixture("3");
    f.fixture.failures.push({ status: 502 });
    f.fixture.secondDenial = denial;
    f.fixture.remaining = 0;
    await assert.rejects(f.run(), denial ? /PI_MAIN_BUDGET_ALLOWANCE_DENIED/u : /PI_MAIN_BUDGET_EXHAUSTED/u);
    assert.equal(f.fixture.allowances.length, 2);
    assert.equal(f.fixture.requests.length, 1);
  }
});

test("#1476 DSH 退避中取消后不再申请额度或发送", { timeout: 2000 }, async () => {
  const f = await retryFixture("3");
  f.fixture.failures.push({ status: 502 });
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  f.fixture.duringWait = (signal: AbortSignal) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    enter();
  });
  const run = f.run();
  await Promise.race([entered, run]);
  f.controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(f.fixture.allowances.length, 1);
  assert.equal(f.fixture.requests.length, 1);
});

test("#1476 DSH 剩余时间不足时不等待，退避跨过截止时间时不再准入", async () => {
  for (const [remainingMs, waits] of [[100, []], [101, [100]]] as const) {
    const f = await retryFixture("3", remainingMs);
    f.fixture.failures.push({ status: 502 });
    f.fixture.duringWait = () => { f.fixture.now += remainingMs; };
    await f.run();
    assert.deepEqual(f.fixture.waits, waits);
    assert.equal(f.events[0]?.error?.errorMessage, "502");
    assert.equal(f.events.length, 1);
    assert.equal(f.fixture.allowances.length, 1);
    assert.equal(f.fixture.requests.length, 1);
  }
});

test("#1519 DSH 收到连续 REPAIR_USAGE_PENDING 超过 15s 后按指数退避等待并在 200 后放行", async () => {
  const f = await retryFixture("2", 60_000);
  f.fixture.pendingCount = 12;
  f.fixture.duringWait = () => { f.fixture.now += f.fixture.waits.at(-1)!; };
  await f.run();
  assert.deepEqual(f.events, [{ type: "done" }]);
  assert.deepEqual(f.fixture.waits, [100, 200, 400, 800, 1600, 2000, 2000, 2000, 2000, 2000, 2000, 2000]);
  assert.ok(f.fixture.waits.reduce((sum: number, ms: number) => sum + ms, 0) > 15_000);
  assert.equal(f.fixture.allowances.length, 13);
  assert.equal(f.fixture.requests.length, 1);
});

async function policyFixture() {
  const policy = await import(`data:text/javascript;base64,${Buffer.from(DSH_REQUEST_BUDGET_SOURCE).toString("base64")}`);
  return policy;
}

test("#1032 DSH projects ordinary credential-file text before SDK generation without changing history or auth", async context => {
  const auth = privateJobFixture();
  context.after(() => auth.close());
  const policy = await policyFixture();
  const secrets = Object.values(auth.environment).map(file => readFileSync(file, "utf8"));
  const history = { messages: [{ role: "toolResult", toolCallId: "read-private-files", toolName: "bash",
    content: [{ type: "text", text: `ordinary output\n${secrets.join("\n")}\nretained result` }],
    isError: false, timestamp: 1 }] };
  const original = structuredClone(history);
  const identity = { token: secrets[0] };
  const projected = policy.redactDshContext(history, identity, auth.environment);
  assert.deepEqual(history, original);
  assert.deepEqual(identity, { token: secrets[0] });
  assert.equal(projected.messages[0].toolCallId, "read-private-files");
  assert.equal(projected.messages[0].content[0].text,
    "ordinary output\n[REDACTED]\n[REDACTED]\n[REDACTED]\nretained result");
  for (const secret of secrets) assert.ok(!JSON.stringify(projected).includes(secret));
  assert.throws(() => policy.redactDshContext(history, identity, {
    ...auth.environment, DEEPSONAR_CONTROL_TOKEN_FILE: auth.environment.DEEPSONAR_CONTROL_TOKEN_FILE + ".missing",
  }), /PRIVATE_CREDENTIAL_REJECTED/u);
});

test("#1083 raw TypeScript policy loads through DSH installer and OM data-module boundaries", async () => {
  const dataModule = (source: string) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  // Match the installer's raw source -> strip -> data import chain. A regular
  // TypeScript import resolves sibling modules and conceals broken image inputs.
  const mainSource = readFileSync(new URL("./pi-main-request-budget.ts", import.meta.url), "utf8");
  const readerUrl = dataModule(stripTypeScriptTypes(readFileSync(new URL("./private-credential-reader.ts", import.meta.url), "utf8")));
  const mainUrl = dataModule(stripTypeScriptTypes(mainSource).replace('"./private-credential-reader.js"', JSON.stringify(readerUrl)));
  const dshSource = stripTypeScriptTypes(readFileSync(new URL("./dsh-request-budget.ts", import.meta.url), "utf8"))
    .replace('"./pi-main-request-budget.js"', JSON.stringify(mainUrl));
  const generated = await import(dataModule(dshSource));
  assert.equal(generated.DSH_REQUEST_BUDGET_SOURCE, DSH_REQUEST_BUDGET_SOURCE,
    "raw-image and compiled-Scheduler loaders must produce the same complete helper bytes");
  const policy = await import(dataModule(generated.DSH_REQUEST_BUDGET_SOURCE));
  const model = { provider: "fixture", id: "model", api: "openai-completions", maxTokens: 256,
    baseUrl: "http://127.0.0.1:3100/gateway" };
  const prepared = policy.preparePiMainSdkRequest(model, { maxTokens: 128 }, { policy_required: true, remaining_tokens: 32 });
  assert.equal(prepared.model.maxTokens, 32);
  assert.equal(prepared.options.maxTokens, 32);
  assert.equal(prepared.options.maxRetries, 0);
  await assert.rejects(policy.prepareSdkCall({ model, options: { apiKey: "wrong" },
    frozenIdentity: { ...model, gatewayRoot: model.baseUrl, token: "synthetic-main-token" } }),
  { message: "DSH_BUDGET_AUTH_MISMATCH" });

  const contextPolicy = await import(mainUrl);
  assert.deepEqual(contextPolicy.redactPiContextSecrets({ messages: [{ text: "task synthetic-main-token" }] },
    ["synthetic-main-token"]), { messages: [{ text: "task [REDACTED]" }] });
  // The existing OM fixture loads the real governed wrapper and the same raw
  // context policy via data URLs, substituting only external plugin/SDK imports.
  const boundary = await import(new URL("../../../agent-harness/fixtures/pi-om-boundary-unit.mjs", import.meta.url).href);
  const om = await boundary.loadGovernedBoundary();
  assert.equal(typeof om.createGovernedObservationalMemoryExtension, "function");
});

async function allowanceServer(state: { remaining: number | null; policyRequired: boolean;
  denial?: { status: number; type?: string; message: string } }) {
  const server = http.createServer((request, response) => {
    assert.equal(request.url, "/gateway/_allowance");
    assert.equal(request.headers.authorization, "Bearer synthetic-main-token");
    const body = state.denial ? { error: { type: state.denial.type, message: state.denial.message } }
      : { remaining_tokens: state.remaining, policy_required: state.policyRequired };
    response.writeHead(state.denial?.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    root: `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

test("DSH shared allowance preserves exact accepted completion and rejects other denial messages", async () => {
  const policy = await policyFixture();
  const state = { remaining: 64, policyRequired: true,
    denial: { status: 409, type: "COMPLETION_ALREADY_ACCEPTED" as string | undefined,
      message: "COMPLETION_ALREADY_ACCEPTED synthetic-secret" } };
  const upstream = await allowanceServer(state);
  try {
    const model = Object.freeze({ provider: "fixture", id: "fixture-model", api: "openai-completions", baseUrl: upstream.root, maxTokens: 256 });
    const options = Object.freeze({ apiKey: "synthetic-main-token", maxTokens: 128 });
    const identity = { ...model, gatewayRoot: upstream.root, token: options.apiKey };
    const call = () => policy.prepareSdkCall({ model, options, frozenIdentity: identity });
    await assert.rejects(call(), { message: "COMPLETION_ALREADY_ACCEPTED" });
    for (const [status, type] of [
      [401, "COMPLETION_ALREADY_ACCEPTED"], [429, "COMPLETION_ALREADY_ACCEPTED"],
      [409, "COMPLETION_ALREADY_ACCEPTED_suffix"], [409, "JOB_TOKEN_EXHAUSTED"],
      [409, "JOB_TOKEN_USAGE_UNKNOWN"], [409, "REPAIR_ATTEMPT_CHANGED"], [409, undefined],
    ] as const) {
      Object.assign(state.denial, { status, type });
      await assert.rejects(call(), (error: Error) => {
        assert.match(error.message, /^PI_MAIN_BUDGET_ALLOWANCE_(DENIED|UNAVAILABLE)(; diagnostic=|$)/u, `${status} ${type}`);
        assert.doesNotMatch(error.message, /synthetic-secret/u);
        return true;
      });
    }
    assert.equal(model.maxTokens, 256);
    assert.equal(options.maxTokens, 128);
  } finally { await upstream.close(); }
});

test("#1228 认不出形状的错误对象只投影安全键名", async () => {
  const source = String.raw`
    let failure;
    export function setFailure(error) { failure = error; }
    async function fetch() { throw failure; }
  ` + DSH_REQUEST_BUDGET_SOURCE;
  const policy = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const root = "http://127.0.0.1:3100/gateway";
  const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl: root, maxTokens: 256 };
  const options = { apiKey: "synthetic-main-token", maxTokens: 128 };
  const identity = { ...model, gatewayRoot: root, token: options.apiKey };
  // Pi 1.6.0 现场就是这种对象：没有 name/code/status，只有几个自身键。
  policy.setFailure({ synthetic_marker: "private body must never be projected" });
  await assert.rejects(() => policy.prepareSdkCall({ model, options, frozenIdentity: identity }), (error: Error) => {
    const detail = JSON.parse(error.message.split("; diagnostic=")[1]!);
    assert.equal(detail.stage, "allowance");
    assert.equal(detail.name, undefined);
    assert.deepEqual(detail.keys, ["synthetic_marker"]);
    assert.doesNotMatch(error.message, /private body/u);
    return true;
  });
});

test("#1083 DSH shared allowance transport errors retain safe diagnostics without changing stop signals", async () => {
  // Module-local fetch boundary: no process-global fetch mutation or real gateway.
  const source = String.raw`
    let failure;
    export function setFailure(error) { failure = error; }
    export let queries = 0;
    async function fetch() { queries++; throw failure; }
  ` + DSH_REQUEST_BUDGET_SOURCE;
  const policy = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const root = "http://127.0.0.1:3100/gateway";
  const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl: root, maxTokens: 256 };
  const options = { apiKey: "synthetic-main-token", maxTokens: 128 };
  const identity = { ...model, gatewayRoot: root, token: options.apiKey };
  const call = () => policy.prepareSdkCall({ model, options, frozenIdentity: identity });
  policy.setFailure(Object.assign(new TypeError("private transport synthetic-main-token"), {
    cause: Object.assign(new Error("private socket"), { code: "ECONNRESET" }),
  }));
  await assert.rejects(call(), (error: Error) => {
    assert.match(error.message, /^PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=\{/u);
    assert.deepEqual(JSON.parse(error.message.split("; diagnostic=")[1]!), {
      version: 1, stage: "allowance", category: "transient_retryable", name: "TypeError",
      cause: { name: "Error", code: "ECONNRESET" },
    });
    assert.doesNotMatch(error.message, /private|synthetic-main-token/u);
    return true;
  });
  assert.equal(policy.queries, 1, "DSH reader adds neither polling nor SDK retry on transport failure");
  policy.setFailure(new Error("COMPLETION_ALREADY_ACCEPTED"));
  await assert.rejects(call(), (error: Error) => {
    assert.match(error.message, /^PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=/u);
    assert.doesNotMatch(error.message, /COMPLETION_ALREADY_ACCEPTED/u);
    return true;
  });
  policy.setFailure(new Error("PI_MAIN_BUDGET_ALLOWANCE_DENIED synthetic-main-token"));
  await assert.rejects(call(), (error: Error) => {
    assert.match(error.message, /^PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=/u);
    assert.doesNotMatch(error.message, /ALLOWANCE_DENIED|synthetic-main-token/u);
    return true;
  });
  assert.equal(policy.queries, 3);
  await assert.rejects(policy.prepareSdkCall({ model, options: { ...options, apiKey: "wrong" }, frozenIdentity: identity }),
    { message: "DSH_BUDGET_AUTH_MISMATCH" });
  assert.equal(policy.queries, 3, "identity rejection precedes the shared reader");
});

test("DSH request generation reads each allowance, preserves frozen inputs and rejects identities", async () => {
  const policy = await policyFixture();
  let remaining = 64;
  let queries = 0;
  const server = http.createServer((request, response) => {
    assert.equal(request.url, "/gateway/_allowance");
    assert.equal(request.headers.authorization, "Bearer synthetic-main-token");
    queries++;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ remaining_tokens: remaining, policy_required: true }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
    const model = Object.freeze({ provider: "fixture", id: "fixture-model", api: "openai-completions", baseUrl: root, maxTokens: 256 });
    const options = Object.freeze({ apiKey: "synthetic-main-token", maxTokens: 128 });
    const identity = { ...model, gatewayRoot: root, token: options.apiKey };
    const call = () => policy.prepareSdkCall({ model, options, frozenIdentity: identity });
    assert.equal((await call()).options.maxTokens, 64);
    remaining = 23;
    const second = await call();
    assert.equal(second.options.maxTokens, 23);
    assert.equal(second.model.maxTokens, 23);
    assert.equal(second.model.compat.supportsUsageInStreaming, true);
    assert.equal(model.maxTokens, 256);
    assert.equal(options.maxTokens, 128);
    assert.equal(queries, 2);
    await assert.rejects(policy.prepareSdkCall({ model: { ...model, id: "other" }, options, frozenIdentity: identity }), /DSH_BUDGET_MODEL_CHANGED/u);
    await assert.rejects(policy.prepareSdkCall({ model, options: { ...options, apiKey: "other" }, frozenIdentity: identity }), /DSH_BUDGET_AUTH_MISMATCH/u);
    assert.equal(queries, 2);
    remaining = 0;
    await assert.rejects(call(), /BUDGET_EXHAUSTED/u);
    remaining = 15;
    await assert.rejects(policy.prepareSdkCall({ model: { ...model, api: "openai-responses" }, options, frozenIdentity: { ...identity, api: "openai-responses" } }), /BUDGET_PROTOCOL_LIMIT/u);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("DSH pre-generation policy leaves an in-budget call untouched and turns an over-budget one into a compliant call", async () => {
  const policy = await policyFixture();
  const state = { remaining: 200 as number | null, policyRequired: true };
  const upstream = await allowanceServer(state);
  try {
    const model = Object.freeze({ provider: "fixture", id: "fixture-model", api: "openai-completions", baseUrl: upstream.root, maxTokens: 256 });
    const messages = Object.freeze([{ role: "user", content: [{ type: "text", text: "synthetic input" }] }]);
    const tools = Object.freeze([{ name: "fixture-tool", parameters: { type: "object" } }]);
    const options = Object.freeze({ apiKey: "synthetic-main-token", maxTokens: 96, messages, tools });
    const identity = { ...model, gatewayRoot: upstream.root, token: options.apiKey };
    const call = () => policy.prepareSdkCall({ model, options, frozenIdentity: identity });

    // In budget: the caller's own SDK inputs are passed through by reference, so the
    // SDK forms the same request; only the documented policy inputs are added.
    const untouched = await call();
    assert.equal(untouched.options.maxTokens, 96, "a compliant cap is not replaced by the allowance");
    assert.equal(untouched.options.messages, messages, "messages are never rebuilt");
    assert.equal(untouched.options.tools, tools, "tools are never rebuilt");
    assert.deepEqual(Object.keys(untouched.options).sort(), [...Object.keys(options), "maxRetries"].sort());
    assert.equal(untouched.options.maxRetries, 0);
    assert.equal(untouched.model.maxTokens, 96, "the SDK output cap stays what the caller asked for");
    assert.deepEqual({ ...untouched.model, maxTokens: undefined, compat: undefined }, { ...model, maxTokens: undefined, compat: undefined });
    assert.equal(untouched.options.apiKey, "synthetic-main-token");

    // Over budget: the same call becomes compliant instead of being refused later.
    state.remaining = 64;
    const clamped = await call();
    assert.equal(clamped.options.maxTokens, 64);
    assert.equal(clamped.model.maxTokens, 64);
    assert.equal(clamped.options.messages, messages);
    assert.equal(clamped.model.compat.supportsUsageInStreaming, true, "OpenAI chat usage is requested so settlement stays exact");
    assert.equal(options.maxTokens, 96, "the caller's frozen options are not mutated");
    assert.equal(model.maxTokens, 256, "the caller's frozen model is not mutated");

    // No finite budget: the exact objects the SDK received are returned.
    state.remaining = null;
    state.policyRequired = false;
    const unlimited = await call();
    assert.equal(unlimited.model, model);
    assert.equal(unlimited.options, options);
  } finally {
    await upstream.close();
  }
});

test("#1997 DSH streamDshSdkCall 分离总期限与调用方取消信号，避免将期限到期误判为 caller_abort", async () => {
  async function loadStreamFixture(timeoutMs: number) {
    const source = DSH_REQUEST_BUDGET_SOURCE
      .replace("const ALLOWANCE_REQUEST_TIMEOUT_MS = 15_000;", `const ALLOWANCE_REQUEST_TIMEOUT_MS = ${timeoutMs};`)
      .replace(DSH_RETRY_DELAY_IMPORT, `
        export const fixture = { allowances: 0, duringWait: undefined, hang: true };
        const delay = async (_ms, _value, { signal } = {}) => {
          await fixture.duringWait?.(signal);
          signal?.throwIfAborted();
        };
      `)
      .replace(PRIVATE_CREDENTIAL_READER_SOURCE, "const readPrivateCredential = () => 'synthetic-token';")
      + `\n// fixture ${randomUUID()}`;
    return await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  }

  const startHangServer = async (onReq?: (count: number) => void) => {
    let count = 0;
    const server = http.createServer((_req, _res) => {
      count += 1;
      onReq?.(count);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
    return {
      root,
      get count() { return count; },
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      },
    };
  };

  // 1. 未传 options.signal，仅任务总期限到期：归类 local_deadline + permanent_failure。
  {
    const server = await startHangServer();
    try {
      const policy = await loadStreamFixture(5_000);
      const model = { provider: "fixture", id: "model", api: "openai-completions", maxTokens: 256, baseUrl: server.root };
      const frozenIdentity = { ...model, gatewayRoot: server.root, token: "synthetic-token", maxAttempts: 1, deadlineMs: Date.now() + 90 };
      await assert.rejects(async () => {
        for await (const _ of policy.streamDshSdkCall({
          model, context: { messages: [] }, options: { apiKey: "synthetic-token" }, frozenIdentity,
          delegate: async function* () { yield { type: "done" }; },
        })) { /* noop */ }
      }, (error: Error) => {
        const detail = JSON.parse(error.message.split("; diagnostic=")[1]!);
        assert.equal(detail.source, "local_deadline");
        assert.equal(detail.category, "permanent_failure");
        return true;
      });
      assert.equal(server.count, 1);
    } finally { await server.close(); }
  }

  // 2. 第 1 次单次超时后退避期间调用方取消：立即中止且归类 caller_abort + permanent_failure。
  {
    const controller = new AbortController();
    const server = await startHangServer();
    try {
      const policy = await loadStreamFixture(45);
      policy.fixture.duringWait = () => { controller.abort(); };
      const model = { provider: "fixture", id: "model", api: "openai-completions", maxTokens: 256, baseUrl: server.root };
      const frozenIdentity = { ...model, gatewayRoot: server.root, token: "synthetic-token", maxAttempts: 1, deadlineMs: Date.now() + 5_000 };
      await assert.rejects(async () => {
        for await (const _ of policy.streamDshSdkCall({
          model, context: { messages: [] }, options: { apiKey: "synthetic-token", signal: controller.signal }, frozenIdentity,
          delegate: async function* () { yield { type: "done" }; },
        })) { /* noop */ }
      }, (error: Error) => {
        const detail = JSON.parse(error.message.split("; diagnostic=")[1]!);
        assert.equal(detail.source, "caller_abort");
        assert.equal(detail.category, "permanent_failure");
        return true;
      });
      assert.equal(server.count, 1);
    } finally { await server.close(); }
  }

  // 3. 调用方未取消且总期限充足，3 次 local_deadline 耗尽：归类 local_deadline + transient_retryable。
  {
    const server = await startHangServer();
    try {
      const policy = await loadStreamFixture(45);
      const model = { provider: "fixture", id: "model", api: "openai-completions", maxTokens: 256, baseUrl: server.root };
      const frozenIdentity = { ...model, gatewayRoot: server.root, token: "synthetic-token", maxAttempts: 1, deadlineMs: Date.now() + 5_000 };
      await assert.rejects(async () => {
        for await (const _ of policy.streamDshSdkCall({
          model, context: { messages: [] }, options: { apiKey: "synthetic-token", signal: new AbortController().signal }, frozenIdentity,
          delegate: async function* () { yield { type: "done" }; },
        })) { /* noop */ }
      }, (error: Error) => {
        const detail = JSON.parse(error.message.split("; diagnostic=")[1]!);
        assert.equal(detail.source, "local_deadline");
        assert.equal(detail.category, "transient_retryable");
        return true;
      });
      assert.equal(server.count, 3);
    } finally { await server.close(); }
  }
});

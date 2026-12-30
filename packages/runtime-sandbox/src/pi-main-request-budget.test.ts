import { after } from "node:test";
import { privateJobFixture } from "./private-job-fixture.js";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { PI_MAIN_REQUEST_BUDGET_SOURCE, redactPiContextSecrets } from "./pi-main-request-budget.js";
import { PRIVATE_CREDENTIAL_READER_SOURCE } from "./private-credential-reader.js";
import { modelRetryDelayMs, MODEL_RETRY_MAX_DELAY_MS } from "./model-retry-policy.js";

const privateAuth = privateJobFixture();
after(() => privateAuth.close());
// This is an SDK-boundary double, not evidence of a real Pi process or provider run.
const streamDouble = `
export function createAssistantMessageEventStream() {
  const queue = []; let ended = false, wake;
  return { push(value) { queue.push(value); wake?.(); }, end() { ended = true; wake?.(); },
    async *[Symbol.asyncIterator]() { while (!ended || queue.length) {
      if (queue.length) yield queue.shift(); else await new Promise(resolve => { wake = resolve; });
    } } };
}
export function streamSimple() { throw new Error('test must supply a pre-generation SDK delegate'); }
`;

// #1476：只替换生成源码里的定时器 import，用来记录退避等待的毫秒数（生产扩展签名不动）。
const retryWaits: number[] = [];
const timersDouble = `
export function setTimeout(ms, value, options) {
  globalThis.__deepsonarRetryWaits?.push(ms);
  const signal = options?.signal;
  const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
  if (signal?.aborted) return Promise.reject(aborted());
  // 默认立刻完成；测试可以装一个闸门，把「等待中取消」的时序控制住。
  const gate = globalThis.__deepsonarRetryGate;
  return new Promise((resolve, reject) => {
    signal?.addEventListener?.('abort', () => reject(aborted()), { once: true });
    const done = () => resolve(value);
    if (gate) gate(done); else queueMicrotask(done);
  });
}
`;

async function load(cacheKey?: string) {
  const sdkUrl = `data:text/javascript;base64,${Buffer.from(streamDouble).toString("base64")}`;
  const timersUrl = `data:text/javascript;base64,${Buffer.from(timersDouble).toString("base64")}`;
  const source = PI_MAIN_REQUEST_BUDGET_SOURCE
    .replace("'@earendil-works/pi-ai/compat'", JSON.stringify(sdkUrl))
    .replace("'node:timers/promises'", JSON.stringify(timersUrl))
    + (cacheKey ? `\n// instance:${cacheKey}\n` : "");
  (globalThis as any).__deepsonarRetryWaits = retryWaits;
  return await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

async function fixture(api = "openai-completions", delegateFailure?: Error, cacheKey?: string) {
  const module = await load(cacheKey);
  const queries: string[] = [];
  const delegates: Array<{ model: any; context: any; options: any }> = [];
  const replies: Array<{ status: number; body: unknown }> = [];
  let remaining: number | null = 100;
  let required = true;
  const server = http.createServer((req, res) => {
    queries.push(req.url!);
    assert.equal(req.url, "/gateway/_allowance");
    assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
    const next = replies.shift() ?? { status: 200, body: { remaining_tokens: remaining, policy_required: required } };
    res.writeHead(next.status, { "content-type": "application/json" }).end(JSON.stringify(next.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
  const model = { provider: "synthetic-main-provider", id: "synthetic-model", api, baseUrl: url,
    maxTokens: 256, contextWindow: 1000000, compat: {} };
  const hooks = new Map<string, (...args: any[]) => unknown>();
  const registrations: Array<{ provider: string; config: any }> = [];
  const pi = { on: (event: string, handler: (...args: any[]) => unknown) => hooks.set(event, handler),
    registerProvider: (provider: string, config: any) => registrations.push({ provider, config }) };
  const ctx = { model, modelRegistry: { getRegisteredProviderConfig: () => registrations.at(-1)?.config,
    getAll: () => [{ ...model, provider: "__deepsonar_observational_memory" }],
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "synthetic-om-token" }) } };
  // #1476：重试次数可配置，这里钉成 3 次，避免默认 30 次把失败用例拖长。
  module.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: url, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "3", ...privateAuth.environment },
    async function* (selected: any, context: any, options: any) {
      delegates.push({ model: selected, context, options });
      if (delegateFailure) throw delegateFailure;
      yield { type: "done", message: { provider: selected.provider, model: selected.id } };
    })(pi);
  hooks.get("session_start")!({}, ctx);
  return { module, hooks, registrations, ctx, model, delegates, queries, replies,
    allowance(value: number | null, policy = true) { remaining = value; required = policy; },
    async request(options: any = {}, selected = model, context: any = { messages: [] }) {
      const events = [];
      for await (const event of registrations.at(-1)!.config.streamSimple(selected, context, options)) events.push(event);
      return events;
    },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

test("Pi public provider override negotiates every main SDK request before HTTP generation", async () => {
  const f = await fixture();
  try {
    assert.deepEqual([...f.hooks.keys()], ["session_start"], "no serialized-payload or HTTP interception hook");
    assert.equal(f.registrations[0]!.provider, f.model.provider);
    assert.deepEqual(Object.keys(f.registrations[0]!.config).sort(), ["api", "streamSimple"]);
    const onPayload = () => undefined;
    const options = { maxTokens: 128, apiKey: "synthetic-main-token", onPayload };
    assert.equal((await f.request(options))[0].type, "done");
    assert.equal(f.delegates[0]!.options.maxTokens, 100);
    assert.equal(f.delegates[0]!.model.maxTokens, 100);
    assert.equal(f.delegates[0]!.model.compat.supportsUsageInStreaming, true);
    assert.equal(f.delegates[0]!.options.onPayload, onPayload, "the SDK's existing callback is passed through, never replaced");
    f.allowance(40);
    await f.request(options);
    assert.equal(f.delegates[1]!.options.maxTokens, 40);
    assert.equal(f.delegates[1]!.model.maxTokens, 40);
    assert.equal(f.delegates[1]!.options.maxRetries, 0);
    assert.equal(f.model.maxTokens, 256, "a request cap does not permanently lower the frozen model catalog");
    assert.equal(options.maxTokens, 128);
    f.allowance(null, false);
    await f.request(options);
    assert.equal(f.delegates[2]!.model, f.model);
    assert.equal(f.delegates[2]!.options.maxTokens, 128);
    assert.equal(f.queries.length, 3);
    const registered = f.registrations[0]!.config.streamSimple;
    f.hooks.get("session_start")!({}, f.ctx);
    assert.equal(f.registrations.at(-1)!.config.streamSimple, registered, "session start does not stack wrappers");
  } finally { await f.close(); }
});

test("#1032 exact replacement preserves shape, Unicode, non-secrets and overlapping token suffixes", () => {
  const input = { content: "界🙂 key.prefix.long key.prefix key.prefix.long", null: null, bool: true, n: 1,
    nested: [{ error: 'quoted "key.prefix.long"', ordinary: "token-like-but-not-a-secret" }] };
  assert.deepEqual(redactPiContextSecrets(input, ["", "key.prefix", "key.prefix.long"]), {
    ...input, content: "界🙂 [REDACTED] [REDACTED] [REDACTED]",
    nested: [{ error: 'quoted "[REDACTED]"', ordinary: "token-like-but-not-a-secret" }],
  });
  assert.equal(input.nested[0]!.error, 'quoted "key.prefix.long"');
  assert.deepEqual(redactPiContextSecrets(input, []), input);
});

test("#1032 main SDK context redacts env, auth-file, tool errors and memory without changing auth or history", async () => {
  for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
    const f = await fixture(api);
    try {
      const context = { systemPrompt: "ordinary instruction", messages: [
        { role: "toolResult", toolCallId: "env-read", toolName: "bash", isError: false, content: [{ type: "text",
          text: "DEEPSONAR_GATEWAY_TOKEN=synthetic-main-token\nDEEPSONAR_API_TOKEN=synthetic-control-token" }] },
        { role: "toolResult", toolCallId: "auth-read", toolName: "read", isError: true, content: [{ type: "text",
          text: '{"key":"synthetic-main-token","background":{"key":"synthetic-om-token"}}' }] },
        { role: "user", content: "memory included synthetic-control-token; ordinary text 界🙂" },
      ] };
      const before = structuredClone(context);
      for (const policy of [true, false]) {
        f.allowance(null, policy);
        assert.equal((await f.request({}, f.model, context)).at(-1).type, "done");
        const call = f.delegates.at(-1)!;
        assert.doesNotMatch(JSON.stringify(call.context), /synthetic-(?:main|control|om)-token/u);
        assert.match(JSON.stringify(call.context), /\[REDACTED\]/u);
        assert.match(JSON.stringify(call.context), /ordinary text 界🙂/u);
        assert.equal(call.context.messages[1].isError, true);
        assert.equal(call.context.messages[1].toolCallId, "auth-read");
        assert.equal(call.options.apiKey, "synthetic-main-token");
        assert.deepEqual(context, before, "projection must not rewrite accepted session history");
      }
    } finally { await f.close(); }
  }
});

test("#1032 unavailable OM auth rejects before main input generation without leaking auth details", async () => {
  const f = await fixture();
  try {
    f.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, apiKey: "synthetic-om-token" });
    const events = await f.request();
    assert.equal(events.at(-1).error.errorMessage, "PI_MAIN_BUDGET_OM_AUTH_INVALID");
    assert.equal(f.delegates.length, 0);
    assert.equal(f.queries.length, 0);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-om-token/u);
  } finally { await f.close(); }
});

test("pending settlement polls only allowance; unknown usage and mismatched identities invoke no SDK request", async () => {
  const f = await fixture();
  try {
    f.replies.push({ status: 409, body: { error: { type: "JOB_TOKEN_USAGE_PENDING" } } },
      { status: 409, body: { error: { type: "REPAIR_USAGE_PENDING" } } });
    assert.equal((await f.request())[0].type, "done");
    assert.equal(f.queries.length, 3); assert.equal(f.delegates.length, 1);
    f.replies.push({ status: 409, body: { error: { type: "JOB_TOKEN_USAGE_UNKNOWN" } } });
    const unknown = await f.request();
    assert.match(unknown[0].error.errorMessage, /PI_MAIN_BUDGET_ALLOWANCE_DENIED/u);
    assert.equal(f.queries.length, 4); assert.equal(f.delegates.length, 1);
    for (const selected of [{ ...f.model, provider: "__deepsonar_observational_memory" }, { ...f.model, baseUrl: "http://127.0.0.1:1/gateway" }]) {
      assert.equal((await f.request({}, selected))[0].type, "error");
    }
    assert.equal((await f.request({ apiKey: "synthetic-background-token" }))[0].type, "error");
    assert.equal(f.queries.length, 4); assert.equal(f.delegates.length, 1);
  } finally { await f.close(); }
});

test("accepted completion allowance preserves the fixed stop code without generating an SDK request", async () => {
  const f = await fixture();
  try {
    f.replies.push({ status: 409, body: { error: {
      type: "COMPLETION_ALREADY_ACCEPTED", message: "untrusted provider detail synthetic-secret",
    } } });
    const events = await f.request();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "error");
    assert.equal(events[0].error.stopReason, "error");
    assert.equal(events[0].error.errorMessage, "COMPLETION_ALREADY_ACCEPTED");
    assert.equal(f.queries.length, 1);
    assert.equal(f.delegates.length, 0);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-secret/u);

    f.replies.push({ status: 409, body: { error: { type: "JOB_TOKEN_USAGE_UNKNOWN" } } });
    assert.match(String((await f.request())[0].error.errorMessage), /^PI_MAIN_BUDGET_ALLOWANCE_DENIED(; diagnostic=|$)/u);
    assert.equal(f.delegates.length, 0, "a later unknown effect retains its failure semantics");
    assert.equal((await f.request())[0].type, "done");
    assert.equal(f.delegates.length, 1, "the completion signal does not persist into later requests");
  } finally { await f.close(); }
});

test("allowance errors require the exact completion status and type and never expose untrusted messages", async () => {
  const f = await fixture();
  try {
    for (const [status, type] of [
      [400, "COMPLETION_ALREADY_ACCEPTED"],
      [401, "COMPLETION_ALREADY_ACCEPTED"],
      [429, "COMPLETION_ALREADY_ACCEPTED"],
      [502, "COMPLETION_ALREADY_ACCEPTED"],
      [409, "COMPLETION_ALREADY_ACCEPTED_suffix"],
      [409, "JOB_TOKEN_EXHAUSTED"],
      [409, "REPAIR_ATTEMPT_CHANGED"],
      [429, "JOB_REQUEST_EXHAUSTED"],
      [409, "REPAIR_USAGE_UNKNOWN"],
      [409, undefined],
    ] as const) {
      f.replies.push({ status, body: { error: { type,
        message: "COMPLETION_ALREADY_ACCEPTED PI_MAIN_BUDGET_COMPLETION_ALREADY_ACCEPTED synthetic-secret",
      } } });
      const events = await f.request();
      // 状态先于正文：408/429/5xx 属瞬态，但已声明的明确拒绝（如 JOB_REQUEST_EXHAUSTED）
      // 即使伴随 429/502 也保持终态。
      const transient = [408, 429, 500, 502, 503, 504].includes(status);
      // 用字符串集合判断，避免与字面量联合类型直接比较触发 TS2367。
      const permanentType = new Set<string>([
        "JOB_REQUEST_EXHAUSTED", "JOB_TOKEN_USAGE_EXHAUSTED",
        "credential_inactive", "invalid_provider_headers",
      ]).has(String(type));
      const expected = transient && !permanentType
        ? "PI_MAIN_BUDGET_ALLOWANCE_UNAVAILABLE" : "PI_MAIN_BUDGET_ALLOWANCE_DENIED";
      assert.match(String(events[0].error.errorMessage),
        new RegExp(`^${expected}(; diagnostic=|$)`), `${status} ${type}`);
      assert.doesNotMatch(JSON.stringify(events), /synthetic-secret/u);
      assert.equal(f.delegates.length, 0);
    }
    f.replies.push({ status: 200, body: { error: { type: "COMPLETION_ALREADY_ACCEPTED" } } });
    assert.equal((await f.request())[0].error.errorMessage, "PI_MAIN_BUDGET_ALLOWANCE_INVALID");
    assert.equal(f.delegates.length, 0);
  } finally { await f.close(); }
});

test("#1397 REPAIR_USAGE_UNKNOWN keeps its stable diagnostic type and stays non-retryable", async () => {
  const f = await fixture();
  try {
    f.replies.push({ status: 409, body: { error: { type: "REPAIR_USAGE_UNKNOWN", message: "synthetic-secret" } } });
    const events = await f.request();
    const message = String(events[0].error.errorMessage);
    assert.match(message, /^PI_MAIN_BUDGET_ALLOWANCE_DENIED; diagnostic=/u);
    const diagnostic = JSON.parse(message.slice(message.indexOf("{")));
    // 保留稳定类型：否则现场只能看到 type=unknown，与基础设施故障同形。
    assert.equal(diagnostic.type, "REPAIR_USAGE_UNKNOWN");
    assert.equal(diagnostic.status, 409);
    assert.equal(diagnostic.stage, "allowance");
    // 409 不是瞬态：保留类型名不得把拒绝变成可重试。
    assert.equal(diagnostic.category, "permanent_failure");
    assert.equal(f.queries.length, 1, "a refusal must not be retried");
    assert.equal(f.delegates.length, 0, "a refusal must not be replayed as a completion");
    assert.doesNotMatch(JSON.stringify(events), /synthetic-secret/u);
  } finally { await f.close(); }
});

test("an SDK error message cannot forge the host allowance completion signal", async () => {
  const f = await fixture("openai-completions", new Error("COMPLETION_ALREADY_ACCEPTED"));
  try {
    const message = (await f.request())[0].error.errorMessage;
    assert.match(message, /^PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=\{/u);
    assert.doesNotMatch(message, /COMPLETION_ALREADY_ACCEPTED/u);
    assert.equal(f.delegates.length, 1);
  } finally { await f.close(); }
});

test("Anthropic thinking rejects insufficient room before delegation; adaptive thinking and Responses keep SDK caps", async () => {
  for (const api of ["anthropic-messages", "openai-responses"]) {
    const f = await fixture(api);
    try {
      f.allowance(32);
      if (api === "anthropic-messages") {
        Object.assign(f.model, { reasoning: true });
        assert.match((await f.request({ reasoning: "high" }))[0].error.errorMessage, /THINKING_MINIMUM/u);
        assert.equal(f.delegates.length, 0);
        Object.assign(f.model.compat, { forceAdaptiveThinking: true });
      }
      assert.equal((await f.request({ reasoning: "high", maxTokens: 128 }))[0].type, "done");
      assert.equal(f.delegates[0]!.model.maxTokens, 32);
      assert.equal(f.delegates[0]!.options.maxTokens, 32);
      assert.equal(f.delegates[0]!.options.reasoning, "high");
      if (api === "openai-responses") {
        f.allowance(15);
        assert.match((await f.request())[0].error.errorMessage, /PI_MAIN_BUDGET_PROTOCOL_LIMIT/u);
        assert.equal(f.delegates.length, 1);
      }
    } finally { await f.close(); }
  }
});

test("sampling overrides and unsupported providers cannot bypass the explicit SDK budget contract", async () => {
  const f = await fixture();
  try {
    const before = structuredClone(f.model);
    assert.match((await f.request({ samplingParams: { max_tokens: 9999 } }))[0].error.errorMessage, /PI_MAIN_BUDGET_SAMPLING_CONFLICT/u);
    assert.equal(f.delegates.length, 0); assert.deepEqual(f.model, before);
    assert.match((await f.request({}, { ...f.model, compat: { supportsUsageInStreaming: false } }))[0].error.errorMessage,
      /PI_MAIN_BUDGET_STREAM_USAGE_UNSUPPORTED/u);
    assert.equal(f.delegates.length, 0);
    f.allowance(0);
    assert.match((await f.request())[0].error.errorMessage, /PI_MAIN_BUDGET_EXHAUSTED/u);
    assert.equal(f.delegates.length, 0);
    assert.throws(() => f.hooks.get("session_start")!({}, { ...f.ctx, model: { ...f.model, provider: "__deepsonar_observational_memory" } }));
    assert.throws(() => f.hooks.get("session_start")!({}, { ...f.ctx, modelRegistry: { getRegisteredProviderConfig: () => ({ streamSimple: () => undefined }) } }));
  } finally { await f.close(); }
});


test("nonadaptive Anthropic thinking validates the exact pinned SDK minimum and custom budgets", async () => {
  const { assertPiAnthropicThinkingBudget: check } = await load();
  const model = { api: "anthropic-messages", reasoning: true, compat: {} };
  for (const cap of [1, 32, 1024, 1025, 2047]) assert.throws(() => check(model, { reasoning: "high" }, cap), /THINKING_MINIMUM/u);
  check(model, { reasoning: "high" }, 2048);
  check(model, { reasoning: "xhigh", thinkingBudgets: { high: 1024 } }, 2048);
  for (const budget of [0, 1, 1023, null, NaN]) assert.throws(() => check(model, { reasoning: "high", thinkingBudgets: { high: budget } }, 2048), /THINKING_MINIMUM/u);
  check({ ...model, compat: { forceAdaptiveThinking: true } }, { reasoning: "high" }, 32);
  check({ ...model, compat: { supportsMidConvoEffort: true } }, { reasoning: "high" }, 32);
  assert.throws(() => check({ ...model, compat: { supportsAdaptiveThinking: true } }, { reasoning: "high" }, 32), /THINKING_MINIMUM/u);
  check(model, {}, 32);
});

test("main recovery buffers only an empty failed generation and requires the authenticated no-start receipt", async () => {
  for (const mode of ["safe", "unknown", "quota", "unresolved_effect", "partial", "embedded_content"]) {
    const module = await load();
    const server = http.createServer((req, res) => {
      assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
      const value = req.url === "/gateway/_allowance" ? { remaining_tokens: 100, policy_required: true }
        : mode === "unknown" ? { status: "unknown" }
        : { status: "not_started", reason: mode === "quota" ? "quota_exhausted" : mode === "unresolved_effect" ? "unresolved_effect" : "gateway_transient" };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
      const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl, maxTokens: 256, compat: {} };
      const headers = { "X-Deepsonar-Request-Id": "cannot-override", "x-custom": "preserved" };
      const calls: any[] = []; const context = { messages: [] };
      const before = retryWaits.length;
      const originalErrorMessage = mode === "unresolved_effect"
        ? "model request failed (503): upstream temporarily unavailable"
        : "provider-controlled gateway_transient";
      let start: any, stream: any, sdkContext: unknown;
      module.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: baseUrl, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "3", ...privateAuth.environment },
        async function* (_model: any, ctx: any, options: any) {
          assert.deepEqual(ctx, context);
          if (calls.length) assert.equal(ctx, sdkContext, "recovery reuses the same safe context projection");
          else sdkContext = ctx;
          calls.push(options);
          yield { type: "start", partial: { content: [] } };
          if (calls.length === 1) {
            if (mode === "partial") yield { type: "text_delta", delta: "already-visible" };
            yield { type: "error", reason: "error", error: { errorMessage: originalErrorMessage,
              content: mode === "embedded_content" ? [{ type: "text", text: "already-visible" }] : [] } };
          } else yield { type: "done", message: { stopReason: "stop" } };
        })({ on: (_event: string, callback: any) => { start = callback; }, registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
      start({}, { model, modelRegistry: { getAll: () => [] } });
      const events: any[] = [];
      for await (const event of stream(model, context, { headers })) events.push(event);
      assert.equal(calls.length, mode === "safe" ? 2 : 1);
      const errorEvents = events.filter(e => e.type === "error");
      assert.equal(errorEvents.length, mode === "safe" ? 0 : 1);
      if (mode === "unresolved_effect") {
        assert.equal(errorEvents[0].error.errorMessage, originalErrorMessage, "unresolved_effect 停止重试时必须保留原始 503 错误及诊断内容");
      }
      assert.equal(events.filter(e => e.type === "start").length, 1, "no ghost assistant message from a failed unstarted generation");
      assert.equal(calls[0].maxRetries, 0);
      assert.equal(calls[0].headers["x-custom"], "preserved");
      assert.match(calls[0].headers["x-deepsonar-request-id"], /^[0-9a-f-]{36}$/u);
      assert.equal(calls[0].headers["X-Deepsonar-Request-Id"], undefined);
      assert.deepEqual(headers, { "X-Deepsonar-Request-Id": "cannot-override", "x-custom": "preserved" });
      const waits = retryWaits.slice(before);
      if (mode === "safe") {
        assert.notEqual(calls[1].headers["x-deepsonar-request-id"], calls[0].headers["x-deepsonar-request-id"]);
        assert.equal(calls[1].headers["x-deepsonar-retry-of"], calls[0].headers["x-deepsonar-request-id"]);
        // #1476：这次重试前的等待必须是封顶后的间隔（第一次重试 100ms），不是零等待。
        assert.deepEqual(waits, [modelRetryDelayMs(0)], "重试前要走封顶后的退避");
        assert.ok(Math.max(...waits) <= MODEL_RETRY_MAX_DELAY_MS);
      } else {
        assert.deepEqual(waits, [], "不重试就没有退避等待");
      }
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
});
test("#1476 第二次失败后拿不到「原请求未开始」的证据就停手，不发第三次", async () => {
  const module = await load();
  const allowanceCalls: string[] = [];
  const settlementIds: string[] = [];
  let settlementRounds = 0;
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
    if (req.url === "/gateway/_allowance") {
      allowanceCalls.push(req.url);
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ remaining_tokens: 100, policy_required: true }));
      return;
    }
    const match = /^\/gateway\/_settlement\/([0-9a-f-]{36})$/u.exec(req.url ?? "");
    assert.ok(match, `结算探测必须带前一个请求 ID，实际 ${req.url}`);
    settlementIds.push(match![1]!);
    settlementRounds += 1;
    // 第 1 次：网关证明原请求没开始 → 允许重试；第 2 次：没有证据 → 必须停手。
    const transient = settlementRounds === 1;
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(transient ? { status: "not_started", reason: "gateway_transient" } : { status: "unknown" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
    const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl, maxTokens: 256, compat: {} };
    const calls: any[] = []; const context = { messages: [] };
    const before = retryWaits.length;
    let start: any, stream: any;
    module.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: baseUrl, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "5", ...privateAuth.environment },
      async function* (_model: any, _ctx: any, options: any) {
        calls.push(options);
        yield { type: "start", partial: { content: [] } };
        yield { type: "error", reason: "error", error: { errorMessage: "upstream 502 unreachable", content: [] } };
      })({ on: (_event: string, callback: any) => { start = callback; }, registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
    start({}, { model, modelRegistry: { getAll: () => [] } });
    const events: any[] = [];
    for await (const event of stream(model, context, { headers: {} })) events.push(event);

    assert.equal(calls.length, 2, "第二次结算拿不到「原请求未开始」就必须停手，不能发第三次");
    assert.equal(allowanceCalls.length, 2, "两次发送各自申请一次额度");
    assert.equal(settlementIds.length, 2, "两次失败各做一次结算探测");
    assert.equal(settlementIds[0], calls[0]!.headers["x-deepsonar-request-id"], "第一次探测盯住第一次发送");
    assert.equal(settlementIds[1], calls[1]!.headers["x-deepsonar-request-id"], "第二次探测必须盯住第二次发送，不能沿用上一轮");
    assert.equal(retryWaits.slice(before).length, 1, "只有第一次失败后允许退避");
    assert.equal(events.filter((event: any) => event.type === "error").length, 1, "只上报一个终态错误");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("#1476 退避等待期间取消就不再发下一次请求", async () => {
  const module = await load();
  const allowanceCalls: string[] = [];
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
    if (req.url === "/gateway/_allowance") {
      allowanceCalls.push(req.url);
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ remaining_tokens: 100, policy_required: true }));
      return;
    }
    assert.match(req.url ?? "", /^\/gateway\/_settlement\//u);
    // 网关证明原请求没开始：允许重试，于是会进入退避等待。
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ status: "not_started", reason: "gateway_transient" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const gates: Array<() => void> = [];
  (globalThis as any).__deepsonarRetryGate = (done: () => void) => gates.push(done);
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
    const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl, maxTokens: 256, compat: {} };
    const calls: any[] = []; const context = { messages: [] };
    const before = retryWaits.length;
    const controller = new AbortController();
    let start: any, stream: any;
    module.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: baseUrl, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "5", ...privateAuth.environment },
      async function* (_model: any, _ctx: any, options: any) {
        calls.push(options);
        yield { type: "start", partial: { content: [] } };
        yield { type: "error", reason: "error", error: { errorMessage: "upstream 502 unreachable", content: [] } };
      })({ on: (_event: string, callback: any) => { start = callback; }, registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
    start({}, { model, modelRegistry: { getAll: () => [] } });
    const events: any[] = [];
    const request = (async () => {
      for await (const event of stream(model, context, { headers: {}, signal: controller.signal })) events.push(event);
    })();
    // 等到真的进入退避等待（假定时器已被调用且还没放行）。
    for (let i = 0; i < 50 && retryWaits.length - before === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(retryWaits.length - before, 1, "第一次失败后应进入一次退避等待");
    // 闸门保持关闭时取消：只有生产代码把 signal 传进等待，流才会自己结束。
    controller.abort();
    const settled = await Promise.race([
      request.then(() => "ended" as const),
      new Promise((resolve) => setTimeout(resolve, 2000)).then(() => "hung" as const),
    ]);
    assert.equal(settled, "ended", "取消必须真的打断退避等待，而不是等闸门放行");

    assert.equal(calls.length, 1, "等待期间取消，不得再发第二次请求");
    assert.equal(allowanceCalls.length, 1, "也不该再申请一次额度");
    assert.equal(events.filter((event: any) => event.type === "error").length, 1, "只上报一个终态错误");
  } finally {
    delete (globalThis as any).__deepsonarRetryGate;
    // 残留闸门必须放行，否则 pending 的等待会让用例进程挂着不退出。
    for (const done of gates.splice(0)) done();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("#1476 固定时钟对照：剩 99/100ms 停手，剩 101ms 退避重试，等待后超时不再查额度", async (t) => {
  const module = await load();
  const baseNow = Date.parse("2026-12-09T12:00:00.000Z");
  let now = baseNow;
  t.mock.method(Date, "now", () => now);
  // #1997 首轮即强制 remainingMs 期限，而固定时钟边界用例 runCase(101, 100) 醒来后仅剩 1ms 会与真实 loopback HTTP 竞态；
  // remainingMs <= 0 仍由 mock Date.now() 同步拦截。
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const runCase = async (remainingMs: number, sleepAdvanceMs: number) => {
    now = baseNow;
    const allowanceCalls: string[] = [];
    const settlementCalls: string[] = [];
    const server = http.createServer((req, res) => {
      assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
      if (req.url === "/gateway/_allowance") {
        allowanceCalls.push(req.url);
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ remaining_tokens: 100, policy_required: true }));
        return;
      }
      assert.match(req.url ?? "", /^\/gateway\/_settlement\//u);
      settlementCalls.push(req.url!);
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: "not_started", reason: "gateway_transient" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const prevGate = (globalThis as any).__deepsonarRetryGate;
    (globalThis as any).__deepsonarRetryGate = (done: () => void) => {
      now += sleepAdvanceMs;
      queueMicrotask(done);
    };
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
      const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl, maxTokens: 256, compat: {} };
      const calls: any[] = []; const context = { messages: [] };
      const before = retryWaits.length;
      let start: any, stream: any;
      module.createPiMainRequestBudgetExtension({
        DEEPSONAR_REQUEST_POLICY_UPSTREAM: baseUrl,
        DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "5",
        DEEPSONAR_JOB_DEADLINE_AT: new Date(baseNow + remainingMs).toISOString(),
        ...privateAuth.environment,
      }, async function* (_model: any, _ctx: any, options: any) {
        calls.push(options);
        if (calls.length === 1) {
          yield { type: "start", partial: { content: [] } };
          yield { type: "error", reason: "error", error: { errorMessage: "upstream 502 unreachable", content: [] } };
          return;
        }
        yield { type: "done", reason: "stop", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } };
      })({ on: (_event: string, callback: any) => { start = callback; }, registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
      start({}, { model, modelRegistry: { getAll: () => [] } });
      const events: any[] = [];
      for await (const event of stream(model, context, { headers: {} })) events.push(event);
      return {
        waits: retryWaits.slice(before),
        calls: calls.length,
        allowanceCalls: allowanceCalls.length,
        settlementCalls: settlementCalls.length,
        events,
      };
    } finally {
      (globalThis as any).__deepsonarRetryGate = prevGate;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };

  for (const remainingMs of [99, 100]) {
    const stopped = await runCase(remainingMs, 100);
    assert.equal(stopped.settlementCalls, 1, `剩 ${remainingMs}ms 必须实际核对到 not_started 回执`);
    assert.deepEqual(stopped.waits, [], `剩 ${remainingMs}ms 不够 100ms 退避时不得等待`);
    assert.equal(stopped.calls, 1, `剩 ${remainingMs}ms 不得再发下一次请求`);
    assert.equal(stopped.allowanceCalls, 1, `剩 ${remainingMs}ms 不得再查额度`);
    const errors = stopped.events.filter((event: any) => event.type === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error.errorMessage, "upstream 502 unreachable");
  }

  const retried = await runCase(101, 100);
  assert.equal(retried.settlementCalls, 1);
  assert.deepEqual(retried.waits, [100], "剩 101ms 来得及完成 100ms 退避");
  assert.equal(retried.allowanceCalls, 2);
  assert.equal(retried.calls, 2);
  assert.equal(retried.events.some((event: any) => event.type === "done"), true);

  const expiredDuringSleep = await runCase(101, 105);
  assert.equal(expiredDuringSleep.settlementCalls, 1);
  assert.deepEqual(expiredDuringSleep.waits, [100]);
  assert.equal(expiredDuringSleep.allowanceCalls, 1, "等待超时醒来后不得再查下轮 _allowance");
  assert.equal(expiredDuringSleep.calls, 1, "等待超时醒来后不得再发下一次请求");
  const expiredErrors = expiredDuringSleep.events.filter((event: any) => event.type === "error");
  assert.equal(expiredErrors.length, 1);
  assert.equal(expiredErrors[0].error.errorMessage, "upstream 502 unreachable");
});

test("#1476 第二次准入被拒时不再发出第二次请求", async () => {
  const module = await load();
  let allowanceCalls = 0;
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
    if (req.url === "/gateway/_allowance") {
      allowanceCalls += 1;
      if (allowanceCalls === 1) {
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ remaining_tokens: 100, policy_required: true }));
        return;
      }
      // 第二次准入：额度已耗尽，属终态拒绝。
      res.writeHead(429, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { type: "JOB_TOKEN_EXHAUSTED" } }));
      return;
    }
    assert.match(req.url ?? "", /^\/gateway\/_settlement\//u);
    // 第一次失败后网关证明原请求没开始，因此允许尝试重试；重试卡在准入门。
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ status: "not_started", reason: "gateway_transient" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
    const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl, maxTokens: 256, compat: {} };
    const calls: any[] = []; const context = { messages: [] };
    const before = retryWaits.length;
    let start: any, stream: any;
    module.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: baseUrl, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "5", ...privateAuth.environment },
      async function* (_model: any, _ctx: any, options: any) {
        calls.push(options);
        yield { type: "start", partial: { content: [] } };
        yield { type: "error", reason: "error", error: { errorMessage: "upstream 502 unreachable", content: [] } };
      })({ on: (_event: string, callback: any) => { start = callback; }, registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
    start({}, { model, modelRegistry: { getAll: () => [] } });
    const events: any[] = [];
    for await (const event of stream(model, context, { headers: {} })) events.push(event);

    assert.equal(calls.length, 1, "第二次准入被拒，SDK 只发送过一次");
    assert.equal(allowanceCalls, 2, "第一次发送前申请一次，重试前再申请一次");
    assert.equal(retryWaits.length - before, 1, "第一次失败后进入过一次退避");
    assert.equal(events.filter((event: any) => event.type === "error").length, 1, "只上报一个终态错误");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("#1476 显式配置 30 次总尝试：退避封顶、逐次准入、结算请求 ID 全链唯一且逐次指向前一次", async () => {
  const module = await load();
  const allowanceCalls: string[] = [];
  const settlementIds: string[] = [];
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-main-token");
    if (req.url === "/gateway/_allowance") {
      allowanceCalls.push(req.url);
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ remaining_tokens: 100, policy_required: true }));
      return;
    }
    const match = /^\/gateway\/_settlement\/([0-9a-f-]{36})$/u.exec(req.url ?? "");
    assert.ok(match, `结算探测必须带前一个请求 ID，实际 ${req.url}`);
    settlementIds.push(match![1]!);
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ status: "not_started", reason: "gateway_transient" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
    const model = { provider: "fixture", id: "model", api: "openai-completions", baseUrl, maxTokens: 256, compat: {} };
    const calls: any[] = []; const context = { messages: [] };
    const before = retryWaits.length;
    let start: any, stream: any;
    module.createPiMainRequestBudgetExtension({ DEEPSONAR_REQUEST_POLICY_UPSTREAM: baseUrl, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "30", ...privateAuth.environment },
      // 显式配置 30 次总尝试（不是「未配置即默认」——该口径由 model-retry-policy.test.ts 单测覆盖）。
      async function* (_model: any, _ctx: any, options: any) {
        calls.push(options);
        yield { type: "start", partial: { content: [] } };
        yield { type: "error", reason: "error", error: { errorMessage: "upstream 502 unreachable", content: [] } };
      })({ on: (_event: string, callback: any) => { start = callback; }, registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
    start({}, { model, modelRegistry: { getAll: () => [] } });
    const events: any[] = [];
    for await (const event of stream(model, context, { headers: {} })) events.push(event);

    const waits = retryWaits.slice(before);
    assert.equal(calls.length, 30, "配置 30 次尝试就发 30 次请求");
    assert.equal(allowanceCalls.length, 30, "每次重试都重新申请额度");
    assert.equal(settlementIds.length, 29, "每次重试前都向网关确认原请求没开始");
    assert.equal(waits.length, 29);
    for (let index = 0; index < waits.length; index += 1) {
      assert.equal(waits[index], modelRetryDelayMs(index), `第 ${index + 1} 次等待必须是该次的封顶间隔：${waits[index]}`);
    }
    assert.ok(Math.max(...waits) > waits[8], "后期等待必须明显大于早期（指数增长存在）");
    assert.equal(Math.max(...waits), MODEL_RETRY_MAX_DELAY_MS, "封顶真的生效");
    for (let index = 1; index < calls.length; index += 1) {
      assert.equal(calls[index].headers["x-deepsonar-retry-of"], calls[index - 1].headers["x-deepsonar-request-id"],
        "每次重试都指向它替代的那次请求");
    }
    // 全链唯一：A→B→A 在相邻比较里会漏掉。
    const requestIds = new Set(calls.map((call: any) => call.headers["x-deepsonar-request-id"]));
    assert.equal(requestIds.size, calls.length, "每个请求的 ID 必须全链唯一");
    for (let index = 0; index < settlementIds.length; index += 1) {
      assert.equal(settlementIds[index], calls[index].headers["x-deepsonar-request-id"],
        "结算探测必须盯住刚刚失败的那次请求");
    }
    assert.equal(events.filter(event => event.type === "error").length, 1, "最终只上报一个终态错误");
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("clamp 解析按镜像布局选择 pi-ai 根：kali 嵌套优先、base 平铺兜底（#1069 评审 P1）", async () => {
  const source = PI_MAIN_REQUEST_BUDGET_SOURCE;
  const snippet = source.slice(source.indexOf("// Resolve the SDK's declared public export"), source.indexOf("let contextClamp;"));
  assert.ok(snippet.includes("piAiCandidateRoots") && (snippet.includes("'1.6.0'") || snippet.includes("['1.6.0', '1.5.2']") || snippet.includes('SDK_VERSIONS')), "clamp 源码必须包含候选解析与 1.6.0 身份校验");
  const moduleSource = [
    "import { existsSync, realpathSync } from 'node:fs';",
    "import { readFile } from 'node:fs/promises';",
    "import { pathToFileURL } from 'node:url';",
    "function fail(code) { throw new Error(code); }",
    snippet.replace("import { existsSync, realpathSync } from 'node:fs';", ""),
  ].join("\n");
  const mod = await import(`data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`);
  const nested = "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai";
  assert.deepEqual(
    mod.piAiCandidateRoots("/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    [nested, "/usr/local/lib/node_modules/@earendil-works/pi-ai"],
    "kali 的嵌套传递依赖必须在平铺根之前",
  );
  assert.deepEqual(mod.piAiCandidateRoots("/bare/path"), ["/usr/local/lib/node_modules/@earendil-works/pi-ai"]);
  assert.deepEqual(mod.piAiCandidateRoots(""), ["/usr/local/lib/node_modules/@earendil-works/pi-ai"]);
  // 全局安装的 /usr/local/bin/pi 是符号链接：argv[1] 保留链接路径，必须先 realpath 再推导。
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const fake = mkdtempSync(path.join(tmpdir(), "pi-cli-link-"));
  try {
    const nestedDir = path.join(fake, "lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-ai", version: "9.9.9" }));
    const bundle = path.join(fake, "lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(path.join(bundle, "cli.js"), "// stub");
    const bin = path.join(fake, "bin/pi");
    mkdirSync(path.dirname(bin), { recursive: true });
    symlinkSync(path.join(bundle, "cli.js"), bin);
    const roots = mod.piAiCandidateRoots(bin);
    assert.deepEqual(
      (await import("node:fs")).realpathSync(roots[0]),
      (await import("node:fs")).realpathSync(nestedDir),
      "符号链接启动路径必须解析到嵌套 SDK",
    );
  } finally {
    rmSync(fake, { recursive: true, force: true });
  }
  // 两个候选都不存在时必须结构化失败，而不是静默使用错误 SDK。
  const original = process.argv[1];
  process.argv[1] = "/nonexistent/prefix/bin/pi";
  try {
    // 模板内的错误码在 1.6.0 适配后更具体：没有候选根时给 CLAMP_NO_CANDIDATE。
    await assert.rejects(mod.loadPiContextClamp(), /PI_MAIN_BUDGET_(SDK_VERSION|CLAMP_NO_CANDIDATE)/u);
  } finally {
    process.argv[1] = original;
  }
});

test("#1262 a settlement 404 is treated as no evidence, not as a failure", () => {
  const source = PI_MAIN_REQUEST_BUDGET_SOURCE;
  assert.ok(source.includes("await settlementBodyHint(response).catch(() => undefined);\n      return false;"),
    "404 必须在探针内部按「没有证据」返回 false");
  assert.ok(!source.includes("throw { status: response.status, bodyHint, endpoint };"),
    "404 不能再抛出成终态错误");
});

test("#1338 allowance 非 200 保留 status 与 error.type，5xx 归类可重试", () => {
  // 生成模板里的拒绝分支必须：保留 status/type、按 transientStatuses 选码、不再裸 fail。
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("PI_MAIN_BUDGET_ALLOWANCE_REJECTED"),
    "拒绝对象必须带独立标识，便于区分策略拒绝与基础设施故障");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("transientStatuses.has(response.status)"),
    "5xx/429 必须走可重试分支，不能一律终态");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("PI_MAIN_BUDGET_ALLOWANCE_UNAVAILABLE"),
    "可重试分支需要独立宿主码");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("rejection.status = response.status"),
    "status 必须保留进诊断");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("rejection.type = type"),
    "error.type 必须保留进诊断");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("/^[A-Za-z0-9_.:-]{1,64}$/u.test(rejectionType)"),
    "type 只按标识符形状投影");
  assert.ok(!PI_MAIN_REQUEST_BUDGET_SOURCE.includes("response.status !== 200) fail('PI_MAIN_BUDGET_ALLOWANCE_DENIED')"),
    "不得再把非 200 压成裸码");
});

test("#1338 拒绝分类先看状态，error.type 只认本地枚举", () => {
  const source = PI_MAIN_REQUEST_BUDGET_SOURCE;
  // 状态先于正文：JSON 解析失败不再直接判 INVALID，非 200 分支必须保留 status。
  assert.match(source, /let parsed = true;/u);
  assert.match(source, /const rawType = parsed && typeof value\?\.error\?\.type === 'string'/u);
  // 未知 type 归一化，且明确拒绝不因 429/502 被当瞬态。
  assert.match(source, /ALLOWANCE_REFUSAL_TYPES\.has\(rawType\) \? rawType : 'unknown'/u);
  assert.match(source, /PERMANENT_ALLOWANCE_REFUSALS\.has\(type\)/u);
  assert.match(source, /!permanentRefusal && transientStatuses\.has\(response\.status\)/u);
  assert.match(source, /if \(!parsed\) \{[\s\S]{0,400}PI_MAIN_BUDGET_ALLOWANCE_INVALID/u,
    "200 但正文不可解析必须保留状态与稳定码");
  // 旧实现（先解析再统一 fail）必须消失。
  assert.doesNotMatch(source, /catch \{ fail\('PI_MAIN_BUDGET_ALLOWANCE_INVALID'\); \}/u);
});

test("#1262 无 HTTP 状态时只投影有明确证据的来源枚举", () => {
  const source = PI_MAIN_REQUEST_BUDGET_SOURCE;
  for (const value of ["caller_abort", "local_deadline"]) {
    assert.ok(source.includes(`source = '${value}'`), `必须能区分 ${value}`);
  }
  assert.ok(source.includes("if (detail.status === undefined)"), "有 HTTP 状态时不得追加来源字段");
  // 证据不足时不给确定归因：不得按错误名/错误码猜期限或传输层。
  assert.ok(!source.includes("detail.name === 'AbortError'"), "不得按错误名猜本地期限");
  assert.ok(!source.includes("transientCodes.has(detail.code)) source"), "不得按错误码猜传输层");
  assert.ok(!source.includes("'transport'") && !source.includes("'body'"), "不得凭空给出传输/正文归因");
  assert.ok(source.includes("flags.firstAbort === 'local'"), "本地期限只能由先触发的信号标志给出");
  assert.ok(source.includes("flags.firstAbort === 'caller'"), "调用方取消同样只看先触发");
  // #1260：responses 计「收到响应」的次数，缺席代表一次也没收到；不设上限以免与缺席同形。
  assert.ok(source.includes("Number.isSafeInteger(flags.responses)"), "responses 必须做整数校验");
  assert.ok(source.includes("flags.responses >= 1"), "没有真实响应时不得写 0");
  assert.equal(/flags\.responses <= /u.test(source), false, "计数字段不设上限，避免截断与缺席混淆");
  assert.ok(/const response = await fetch\([\s\S]{0,400}?responses \+= 1;/u.test(source), "计数必须在收到响应之后");
  assert.ok(!source.includes("signal.aborted) source"), "不得按抓到的 aborted 快照猜来源");
});

test("#1609 Pi clamp 块异常保留专属宿主码与安全投影，保留 thinking-minimum 原码且不误标无关 prepare", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");

  async function withFakePiAiClamp(clampBody: string, run: () => Promise<void>) {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-clamp-diag-"));
    const originalArgv1 = process.argv[1];
    try {
      const piAiRoot = path.join(dir, "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai");
      const cliEntry = path.join(dir, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
      mkdirSync(path.join(piAiRoot, "api"), { recursive: true });
      mkdirSync(path.dirname(cliEntry), { recursive: true });
      writeFileSync(cliEntry, "// synthetic cli entry\n");
      writeFileSync(path.join(piAiRoot, "package.json"), JSON.stringify({
        name: "@earendil-works/pi-ai",
        version: "1.12.0",
        type: "module",
        exports: { "./api/*": { import: "./api/*.js" } },
      }));
      writeFileSync(path.join(piAiRoot, "api/simple-options.js"), `export function clampMaxTokensToContext(model, context, maxTokens) {\n${clampBody}\n}\n`);
      process.argv[1] = cliEntry;
      await run();
    } finally {
      process.argv[1] = originalArgv1;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 1. 普通错误对象与冻结只读对象：序列化投影必须保留 PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED，
  //    且不得泄漏错误正文或外部 reason，也不得调用 Provider delegate。
  await withFakePiAiClamp(
    `const err = new TypeError("clamp-secret-body-123"); err.reason = "external-secret-reason"; throw Object.freeze(err);`,
    async () => {
      const f = await fixture("anthropic-messages", undefined, "1609-clamp-object");
      try {
        Object.assign(f.model, { reasoning: true, maxTokens: 4096 });
        f.allowance(4096);
        const events = await f.request({ reasoning: "high", maxTokens: 4096 });
        const message = String(events[0]?.error?.errorMessage ?? "");
        assert.match(message, /^PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED; diagnostic=\{/u);
        const detail = JSON.parse(message.slice(message.indexOf("{")));
        assert.equal(detail.stage, "prepare");
        assert.equal(detail.phase, "clamp-call");
        assert.equal(detail.category, "permanent_failure");
        assert.equal(detail.name, "TypeError");
        assert.equal("reason" in detail, false, "不得扩大诊断投影字段白名单");
        assert.doesNotMatch(message, /clamp-secret-body-123|external-secret-reason/u, "不得扩大日志中的错误正文");
        assert.equal(f.delegates.length, 0, "clamp 失败不得调用 Provider");
      } finally { await f.close(); }
    },
  );

  // 2. 非对象原始抛出：产出专属宿主码，不泄漏原始字符串内容。
  await withFakePiAiClamp(`throw "raw-clamp-secret-text";`, async () => {
    const f = await fixture("anthropic-messages", undefined, "1609-clamp-primitive");
    try {
      Object.assign(f.model, { reasoning: true, maxTokens: 4096 });
      f.allowance(4096);
      const events = await f.request({ reasoning: "high", maxTokens: 4096 });
      const message = String(events[0]?.error?.errorMessage ?? "");
      assert.equal(message, "PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED");
      assert.doesNotMatch(message, /raw-clamp-secret-text/u);
      assert.equal(f.delegates.length, 0);
    } finally { await f.close(); }
  });

  // 3. clamp 缩紧后触发原有 thinking-minimum：保留 PI_MAIN_BUDGET_THINKING_MINIMUM 原码。
  await withFakePiAiClamp(`return 1024;`, async () => {
    const f = await fixture("anthropic-messages", undefined, "1609-clamp-thinking-min");
    try {
      Object.assign(f.model, { reasoning: true, maxTokens: 4096 });
      f.allowance(4096);
      const events = await f.request({ reasoning: "high", maxTokens: 4096 });
      const message = String(events[0]?.error?.errorMessage ?? "");
      assert.equal(message, "PI_MAIN_BUDGET_THINKING_MINIMUM");
      assert.doesNotMatch(message, /PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED/u);
      assert.equal(f.delegates.length, 0);
    } finally { await f.close(); }
  });

  // 4. 无关 prepare 异常（om-auth 失败与 sampling 冲突）不得误标为 clamp 失败，且不泄漏正文。
  {
    const f = await fixture("anthropic-messages", undefined, "1609-clamp-unrelated-prepare");
    try {
      Object.assign(f.model, { reasoning: true, maxTokens: 4096 });
      f.allowance(4096);
      const samplingMsg = String((await f.request({ reasoning: "high", samplingParams: { max_tokens: 9999 } }))[0]?.error?.errorMessage ?? "");
      assert.equal(samplingMsg, "PI_MAIN_BUDGET_SAMPLING_CONFLICT");
      assert.doesNotMatch(samplingMsg, /PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED/u);

      f.ctx.modelRegistry.getApiKeyAndHeaders = async () => { throw new RangeError("om-auth-secret-body"); };
      const omMsg = String((await f.request({ reasoning: "high" }))[0]?.error?.errorMessage ?? "");
      assert.match(omMsg, /^PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=\{/u);
      assert.doesNotMatch(omMsg, /PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED|om-auth-secret-body/u);
      const detail = JSON.parse(omMsg.slice(omMsg.indexOf("{")));
      assert.equal(detail.stage, "prepare");
      assert.equal(detail.phase, "om-auth");
      assert.equal(detail.name, "RangeError");
      assert.equal(f.delegates.length, 0);
    } finally { await f.close(); }
  }
});

test("#1997 allowance 首次请求遵守剩余总时间、按尝试追踪取消来源并有界重试 local_deadline", async () => {
  async function loadShortTimeout(timeoutMs: number, cacheKey: string) {
    const sdkUrl = `data:text/javascript;base64,${Buffer.from(streamDouble).toString("base64")}`;
    const timersUrl = `data:text/javascript;base64,${Buffer.from(timersDouble).toString("base64")}`;
    const source = PI_MAIN_REQUEST_BUDGET_SOURCE
      .replace("'@earendil-works/pi-ai/compat'", JSON.stringify(sdkUrl))
      .replace("'node:timers/promises'", JSON.stringify(timersUrl))
      .replace(PRIVATE_CREDENTIAL_READER_SOURCE, "const readPrivateCredential = () => 'synthetic-main-token';")
      .replace("const ALLOWANCE_REQUEST_TIMEOUT_MS = 15_000;", `const ALLOWANCE_REQUEST_TIMEOUT_MS = ${timeoutMs};`)
      + `\n// instance:${cacheKey}\n`;
    (globalThis as any).__deepsonarRetryWaits = retryWaits;
    return await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  }

  async function shortFixture(
    handler: (attempt: number, req: http.IncomingMessage, res: http.ServerResponse) => void,
    options: { timeoutMs?: number; deadlineOffsetMs?: number; cacheKey: string },
  ) {
    const module = await loadShortTimeout(options.timeoutMs ?? 45, options.cacheKey);
    let attempts = 0;
    const delegates: number[] = [];
    const server = http.createServer((req, res) => {
      attempts += 1;
      handler(attempts, req, res);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const closeServer = async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    };
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
      const model = { provider: "synthetic-main-provider", id: "synthetic-model", api: "openai-completions", baseUrl: url,
        maxTokens: 256, contextWindow: 1000000, compat: {} };
      const hooks = new Map<string, (...args: any[]) => unknown>();
      const registrations: Array<{ provider: string; config: any }> = [];
      const pi = { on: (event: string, handlerFn: (...args: any[]) => unknown) => hooks.set(event, handlerFn),
        registerProvider: (provider: string, config: any) => registrations.push({ provider, config }) };
      const ctx = { model, modelRegistry: { getRegisteredProviderConfig: () => registrations.at(-1)?.config,
        getAll: () => [], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "synthetic-om-token" }) } };
      const env: Record<string, string | undefined> = {
        DEEPSONAR_REQUEST_POLICY_UPSTREAM: url,
        DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "1",
        DEEPSONAR_GATEWAY_TOKEN_FILE: "/unused/synthetic",
      };
      if (options.deadlineOffsetMs !== undefined) {
        env.DEEPSONAR_JOB_DEADLINE_AT = new Date(Date.now() + options.deadlineOffsetMs).toISOString();
      }
      module.createPiMainRequestBudgetExtension(env, async function* () {
        delegates.push(1);
        yield { type: "done", message: { provider: model.provider, model: model.id } };
      })(pi);
      hooks.get("session_start")!({}, ctx);
      return {
        get attempts() { return attempts; },
        get delegates() { return delegates; },
        async request(reqOptions: any = {}) {
          const events = [];
          for await (const event of registrations.at(-1)!.config.streamSimple(model, { messages: [] }, reqOptions)) {
            events.push(event);
          }
          return events;
        },
        close: closeServer,
      };
    } catch (error) {
      await closeServer();
      throw error;
    }
  }

  const parseDiag = (events: any[]) => {
    const msg = String(events[0]?.error?.errorMessage ?? "");
    return { msg, detail: JSON.parse(msg.slice(msg.indexOf("{"))) };
  };

  // 1. 首次请求即遵守剩余总预算（剩余 80ms < 单次上限 5000ms），立即中止且归为 permanent_failure + local_deadline。
  {
    const f = await shortFixture((_n, _req, _res) => { /* intentionally hang */ }, {
      timeoutMs: 5_000,
      deadlineOffsetMs: 90,
      cacheKey: "1997-first-request-remaining-deadline",
    });
    try {
      const start = Date.now();
      const { detail } = parseDiag(await f.request());
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 1_000, `应在剩余总时间内中止，实际耗时 ${elapsed}ms`);
      assert.equal(f.attempts, 1);
      assert.equal(f.delegates.length, 0);
      assert.equal(detail.stage, "allowance");
      assert.equal(detail.source, "local_deadline");
      assert.equal(detail.category, "permanent_failure");
    } finally { await f.close(); }
  }

  // 2. 第 1 次单次超时后退避重试成功。
  {
    const waitsBefore = retryWaits.length;
    const f = await shortFixture((n, _req, res) => {
      if (n === 1) return;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ remaining_tokens: 64, policy_required: true }));
    }, { timeoutMs: 45, deadlineOffsetMs: 5_000, cacheKey: "1997-local-deadline-retry-ok" });
    try {
      const events = await f.request();
      assert.equal(events[0]?.type, "done");
      assert.equal(f.attempts, 2);
      assert.equal(f.delegates.length, 1);
      assert.equal(retryWaits.length - waitsBefore, 1);
    } finally { await f.close(); }
  }

  // 3. 第 1 次 local_deadline 后，退避期间调用方取消：立即停止并归类 caller_abort + permanent_failure。
  {
    const controller = new AbortController();
    (globalThis as any).__deepsonarRetryGate = (done: () => void) => {
      controller.abort();
      queueMicrotask(done);
    };
    const f = await shortFixture((_n, _req, _res) => { /* hang */ }, {
      timeoutMs: 45,
      deadlineOffsetMs: 5_000,
      cacheKey: "1997-caller-abort-during-backoff",
    });
    try {
      const { detail } = parseDiag(await f.request({ signal: controller.signal }));
      assert.equal(f.attempts, 1);
      assert.equal(f.delegates.length, 0);
      assert.equal(detail.source, "caller_abort");
      assert.equal(detail.category, "permanent_failure");
    } finally {
      delete (globalThis as any).__deepsonarRetryGate;
      await f.close();
    }
  }

  // 4. 第 1 次 local_deadline 后，第 2 次尝试期间调用方取消：归类 caller_abort + permanent_failure。
  {
    const controller = new AbortController();
    const f = await shortFixture((n, _req, _res) => {
      if (n === 2) controller.abort();
    }, { timeoutMs: 45, deadlineOffsetMs: 5_000, cacheKey: "1997-caller-abort-second-attempt" });
    try {
      const { detail } = parseDiag(await f.request({ signal: controller.signal }));
      assert.equal(f.attempts, 2);
      assert.equal(f.delegates.length, 0);
      assert.equal(detail.source, "caller_abort");
      assert.equal(detail.category, "permanent_failure");
    } finally { await f.close(); }
  }

  // 5. 连续 3 次 local_deadline 且调用方未取消、总预算充足：归类 local_deadline + transient_retryable。
  {
    const f = await shortFixture((_n, _req, _res) => { /* hang */ }, {
      timeoutMs: 45,
      deadlineOffsetMs: 5_000,
      cacheKey: "1997-local-deadline-exhausted",
    });
    try {
      const { detail } = parseDiag(await f.request());
      assert.equal(f.attempts, 3);
      assert.equal(f.delegates.length, 0);
      assert.equal(detail.stage, "allowance");
      assert.equal(detail.source, "local_deadline");
      assert.equal(detail.category, "transient_retryable");
    } finally { await f.close(); }
  }

  // 6. 总预算已过期：0 次请求，permanent_failure + local_deadline。
  {
    const f = await shortFixture((_n, _req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ remaining_tokens: 64, policy_required: true }));
    }, { timeoutMs: 45, deadlineOffsetMs: -10, cacheKey: "1997-deadline-pre-expired" });
    try {
      const { detail } = parseDiag(await f.request());
      assert.equal(f.attempts, 0);
      assert.equal(f.delegates.length, 0);
      assert.equal(detail.source, "local_deadline");
      assert.equal(detail.category, "permanent_failure");
    } finally { await f.close(); }
  }
});

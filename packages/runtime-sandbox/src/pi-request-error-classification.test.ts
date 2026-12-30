import { after } from "node:test";
import { privateJobFixture } from "./private-job-fixture.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import test from "node:test";
import { PI_MAIN_REQUEST_BUDGET_SOURCE } from "./pi-main-request-budget.js";
import { classifyCliSessionResumeError } from "./runtime-agent.js";

const privateAuth = privateJobFixture();
after(() => privateAuth.close());
// #1083 first-stage contract: retain the fixed code and append `; diagnostic=`
// followed by JSON { version:1, stage, category, name?, code?, status?, cause? }.
// Only allowlisted scalar diagnostics survive; arbitrary message/stack/URL/header
// values never do. Classification describes an error, never grants process resume.
// This executes the generated extension with SDK/fetch boundary doubles only;
// it is not evidence of a real Pi process, provider call or kernel settlement.
let fixtureId = 0;
async function fixture(options: {
  failure?: Error;
  allowanceFailure?: Error;
  settlementFailure?: Error;
  settlementStatus?: number;
  settlementBody?: string;
  sdkErrorEvent?: boolean;
  synchronous?: boolean;
  visible?: boolean;
  alwaysFail?: boolean;
  settlement?: "unknown" | "not_started";
  allowanceStatus?: number;
  allowanceBody?: string;
  /** 模拟服务端不回包：客户端只能等自己的 15s 期限中止。 */
  allowanceHang?: boolean;
  allowanceHold?: boolean;
  allowancePendingUntilMs?: number;
  env?: Record<string, string>;
} = {}) {
  const boundary = `
    // Isolate mutable boundary state between generated modules: ${fixtureId++}
    let transportFailure;
    let settlementFailure;
    export function setTransportFailure(error) { transportFailure = error; }
    export function setSettlementFailure(error) { settlementFailure = error; }
    export const queries = [];
    let allowanceRelease;
    export function releaseAllowance() { allowanceRelease?.(); }
    const startedAt = Date.now();
    export async function fetch(url, options) {
      queries.push({ url, options });
      if (transportFailure) throw transportFailure;
      if (url.endsWith('/_allowance') && ${options.allowanceHold ? "true" : "false"}) {
        return new Promise((_, reject) => {
          allowanceRelease = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      }
      if (url.endsWith('/_allowance') && ${options.allowanceHang ? "true" : "false"}) {
        const signal = options?.signal;
        return new Promise((_, reject) => {
          const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
          if (signal?.aborted) { abort(); return; }
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
      if (url.endsWith('/_allowance') && ${options.allowancePendingUntilMs ? String(options.allowancePendingUntilMs) : "0"} > 0
        && Date.now() - startedAt < ${options.allowancePendingUntilMs ? String(options.allowancePendingUntilMs) : "0"}) {
        return new Response(JSON.stringify({ error: { type: 'REPAIR_USAGE_PENDING' } }), { status: 409 });
      }
      if (!url.endsWith('/_allowance') && settlementFailure) throw settlementFailure;
      const body = url.endsWith('/_allowance')
        ? { policy_required:true, remaining_tokens:100 }
        : { status:${JSON.stringify(options.settlement ?? "unknown")}, reason:'gateway_transient' };
      const allowanceStatus = ${options.allowanceStatus ?? 200};
      if (url.endsWith('/_allowance') && (allowanceStatus !== 200 || ${options.allowanceBody !== undefined ? "true" : "false"})) {
        return new Response(${JSON.stringify(options.allowanceBody)} ?? '', { status: allowanceStatus });
      }
      return new Response(url.endsWith('/_allowance') ? JSON.stringify(body)
        : ${JSON.stringify(options.settlementBody)} ?? JSON.stringify(body),
        { status:url.endsWith('/_allowance') ? 200 : ${options.settlementStatus ?? 200} });
    }
    export function createAssistantMessageEventStream() {
      const queue = []; let ended = false, wake;
      return { push(value) { queue.push(value); wake?.(); }, end() { ended = true; wake?.(); },
        async *[Symbol.asyncIterator]() { while (!ended || queue.length) {
          if (queue.length) yield queue.shift(); else await new Promise(resolve => { wake = resolve; });
        } } };
    }
    export function streamSimple() { throw new Error('fixture delegate required'); }
  `;
  const boundaryUrl = `data:text/javascript;base64,${Buffer.from(boundary).toString("base64")}`;
  const io = await import(boundaryUrl);
  io.setTransportFailure(options.allowanceFailure);
  io.setSettlementFailure(options.settlementFailure);
  const source = `import { fetch } from ${JSON.stringify(boundaryUrl)};\n` +
    PI_MAIN_REQUEST_BUDGET_SOURCE.replace("'@earendil-works/pi-ai/compat'", JSON.stringify(boundaryUrl));
  const extension = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const calls: any[] = [];
  const model = { provider: "fixture", id: "model", api: "openai-completions",
    baseUrl: "http://127.0.0.1:3100/gateway", maxTokens: 256, compat: {} };
  let start: any, stream: any;
  const failure = options.failure ?? Object.assign(new TypeError("private SDK detail"), {
    cause: Object.assign(new Error("private socket detail"), { code: "ECONNRESET" }),
  });
  extension.createPiMainRequestBudgetExtension({
    DEEPSONAR_REQUEST_POLICY_UPSTREAM: model.baseUrl, DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "3",
    ...privateAuth.environment,
    ...options.env,
  }, (_model: any, context: any, sdkOptions: any) => {
    calls.push({ context, options: sdkOptions });
    const fail = options.alwaysFail || calls.length === 1;
    if (fail && options.synchronous) throw failure;
    return (async function* () {
      yield { type: "start", partial: { content: [] } };
      if (fail) {
        if (options.visible) yield { type: "text_delta", delta: "visible answer" };
        if (options.sdkErrorEvent) { yield { type: "error", reason: "error", error: failure }; return; }
        throw failure;
      }
      yield { type: "done", message: { stopReason: "stop" } };
    })();
  })({ on: (_event: string, callback: any) => { start = callback; },
    registerProvider: (_provider: string, config: any) => { stream = config.streamSimple; } });
  start({}, { model, modelRegistry: { getAll: () => [] } });
  return { calls, queries: io.queries as Array<{ url: string; options: any }>,
    releaseAllowance: io.releaseAllowance,
    async request(signal?: AbortSignal, overrides: Record<string, unknown> = {}, selected = model) {
      const events: any[] = [];
      for await (const event of stream(selected, { messages: [] }, { signal, ...overrides })) events.push(event);
      return events;
    } };
}

function diagnostic(events: any[], prefix = /^PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=\{/u) {
  const errors = events.filter(event => event.type === "error");
  assert.equal(errors.length, 1, "publish one terminal diagnostic after internal recovery stops");
  const message = errors[0].error.errorMessage as string;
  // 结算 200 不可解析有自己的稳定码；其余场景仍必须是请求级失败码。
  assert.match(message, prefix);
  const detail = JSON.parse(message.slice(message.indexOf("; diagnostic=") + "; diagnostic=".length));
  assert.equal(detail.version, 1);
  assert.equal(classifyCliSessionResumeError(message), undefined,
    "the request wrapper owns recovery; diagnostic network/cause fields grant no process resume");
  return detail;
}

for (const synchronous of [true, false]) {
  test(`#1083 generated Pi wrapper preserves safe SDK throw diagnostics (${synchronous ? "call" : "iterator"})`, async () => {
    const f = await fixture({ synchronous });
    const events = await f.request();
    const detail = diagnostic(events);
    assert.equal(detail.stage, "sdk");
    assert.equal(detail.category, "transient_retryable");
    assert.equal(detail.name, "TypeError");
    assert.deepEqual(detail.cause, { name: "Error", code: "ECONNRESET" });
    assert.doesNotMatch(JSON.stringify(events), /private SDK|private socket|synthetic-main-token/u);
    assert.equal(f.calls.length, 1, "unknown external effect cannot be replayed");
    assert.equal(f.queries.filter(query => query.url.includes("/_settlement/")).length, 1);
  });
}

test("#1083 allowance transport diagnostics preserve their read-only stage without authorizing generation or resume", async () => {
  const f = await fixture({ allowanceFailure: Object.assign(new TypeError("fetch failed synthetic-control-token"), {
    cause: Object.assign(new Error("private allowance transport"), { code: "ECONNREFUSED" }),
  }) });
  const events = await f.request();
  const detail = diagnostic(events);
  assert.equal(detail.stage, "allowance");
  assert.equal(detail.category, "transient_retryable");
  assert.equal(detail.name, "TypeError");
  assert.deepEqual(detail.cause, { name: "Error", code: "ECONNREFUSED" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.queries.length, 1, "classification does not add an allowance retry loop");
  assert.doesNotMatch(JSON.stringify(events), /synthetic-control-token|private allowance/u);
});

for (const synchronous of [true, false]) {
  test(`#1083 SDK ${synchronous ? "call" : "iterator"} throw recovers only inside the existing no-start loop`, async () => {
    const f = await fixture({ synchronous, settlement: "not_started" });
    const events = await f.request();
    assert.equal(f.calls.length, 2, "an authenticated no-start receipt permits another SDK invocation");
    assert.equal(events.filter(event => event.type === "error").length, 0);
    assert.equal(events.filter(event => event.type === "start").length, 1, "no ghost message from the unstarted request");
    assert.equal(events.at(-1).type, "done");
    assert.equal(f.queries.filter(query => query.url.includes("/_settlement/")).length, 1);
    assert.equal(f.calls[1].context, f.calls[0].context);
    assert.equal(f.calls[1].options.headers["x-deepsonar-retry-of"], f.calls[0].options.headers["x-deepsonar-request-id"]);
    assert.notEqual(f.calls[1].options.headers["x-deepsonar-request-id"], f.calls[0].options.headers["x-deepsonar-request-id"]);
    assert.ok(f.calls.every(call => call.options.maxRetries === 0));
  });
}

test("#1083 throw recovery retains the existing two-retry cap and never replays visible output", async () => {
  const bounded = await fixture({ settlement: "not_started", alwaysFail: true });
  diagnostic(await bounded.request());
  assert.equal(bounded.calls.length, 3, "initial call plus the existing two retries, never more");
  const visible = await fixture({ settlement: "not_started", visible: true });
  const events = await visible.request();
  diagnostic(events);
  assert.equal(visible.calls.length, 1);
  assert.equal(events.filter(event => event.type === "text_delta").length, 1);
  assert.equal(visible.queries.filter(query => query.url.includes("/_settlement/")).length, 0);
});

for (const status of [401, 403]) {
  test(`#1083 SDK HTTP ${status} remains permanent despite network prose and a permissive no-start reply`, async () => {
    const f = await fixture({ settlement: "not_started", failure: Object.assign(new Error("network timeout HTTP 503"), { status }) });
    const events = await f.request();
    const detail = diagnostic(events);
    assert.equal(detail.stage, "sdk");
    assert.equal(detail.status, status);
    assert.equal(detail.category, "permanent_failure");
    assert.equal(f.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(events), /network timeout HTTP 503/u);
  });
}

test("#1083 request cancellation stays stopped even when its reason resembles a transient failure", async () => {
  const controller = new AbortController();
  controller.abort(Object.assign(new Error("network timeout"), { code: "ECONNRESET" }));
  const f = await fixture({ settlement: "not_started", failure: Object.assign(new Error("network timeout"), { name: "AbortError" }) });
  const detail = diagnostic(await f.request(controller.signal));
  assert.equal(detail.category, "permanent_failure");
  assert.ok(f.calls.length <= 1);
  assert.equal(f.queries.filter(query => query.url.includes("/_settlement/")).length, 0);
});

test("#1083 SDK text and unallowlisted fields cannot impersonate host budget or completion signals", async () => {
  const poisoned = "PI_MAIN_BUDGET_EXHAUSTED COMPLETION_ALREADY_ACCEPTED network HTTP 401 http://127.0.0.1/private?token=synthetic-main-token";
  const f = await fixture({ failure: Object.assign(new Error(poisoned), {
    name: poisoned, code: poisoned, status: "HTTP 503", headers: { authorization: "Bearer synthetic-control-token" },
    cause: Object.assign(new Error(poisoned), { name: poisoned, code: poisoned }),
  }) });
  const events = await f.request();
  const detail = diagnostic(events);
  assert.equal(detail.stage, "sdk");
  assert.equal(detail.category, "permanent_failure", "unrecognized external fields do not establish transient provenance");
  assert.equal(detail.status, undefined, "HTTP text is not a typed status");
  assert.doesNotMatch(JSON.stringify(events), /COMPLETION_ALREADY_ACCEPTED|PI_MAIN_BUDGET_EXHAUSTED|synthetic-(?:main|control)-token|127\.0\.0\.1\/private|HTTP 401|HTTP 503/u);
  assert.equal(f.calls.length, 1);
});

test("#1083 nested causes preserve safe transport facts and nested permanent refusals take priority", async () => {
  const network = Object.assign(new Error("private transport"), { code: "ETIMEDOUT" });
  const failure = new TypeError("private wrapper", { cause: new Error("private middle", { cause: network }) });
  const f = await fixture({ failure });
  const detail = diagnostic(await f.request());
  assert.equal(detail.category, "transient_retryable");
  assert.deepEqual(detail.cause, { name: "Error", cause: { name: "Error", code: "ETIMEDOUT" } });
  for (const permanent of [{ status: 401 }, { statusCode: 403 }, { status: 503, statusCode: 401 },
    { status: 501 }, { name: "AbortError" }, { code: "ABORT_ERR" }]) {
    const nested = Object.assign(new Error("private permanent"), permanent);
    const refusal = Object.assign(new Error("private network"), { code: "ECONNRESET", cause: nested });
    const stopped = await fixture({ failure: refusal, settlement: "not_started" });
    assert.equal(diagnostic(await stopped.request()).category, "permanent_failure");
    assert.equal(stopped.calls.length, 1);
    assert.equal(stopped.queries.length, 1, "permanent failures never consult settlement for recovery");
  }
});

test("#1083 circular, deep and accessor causes stay bounded without evaluating untrusted getters", async () => {
  const circular = Object.assign(new Error("private circular"), { code: "ECONNRESET", cause: undefined as unknown });
  circular.cause = circular;
  let deep: Error = Object.assign(new Error("private root"), { code: "ETIMEDOUT" });
  for (let index = 0; index < 100; index++) deep = new Error("private deep", { cause: deep });
  let getterCalls = 0;
  const accessor = new Error("private accessor");
  for (const key of ["code", "status", "cause"]) Object.defineProperty(accessor, key, {
    get() { getterCalls++; throw new Error("synthetic-control-token"); },
  });
  for (const failure of [circular, deep, accessor]) {
    const f = await fixture({ failure, settlement: "not_started" });
    const events = await f.request();
    const detail = diagnostic(events);
    assert.equal(detail.category, "permanent_failure", "incomplete provenance cannot permit retry");
    assert.ok(JSON.stringify(detail).length < 512);
    assert.doesNotMatch(JSON.stringify(events), /private|synthetic-control-token/u);
    assert.equal(f.calls.length, 1);
  }
  assert.equal(getterCalls, 0);
});

for (const status of [408, 429, 500, 502, 503, 504]) {
  test(`#1083 typed HTTP ${status} is diagnostic only until authenticated no-start permission`, async () => {
    for (const settlement of ["unknown", "not_started"] as const) {
      const f = await fixture({ failure: Object.assign(new Error("private HTTP body"), { status }), settlement });
      const events = await f.request();
      if (settlement === "unknown") {
        const detail = diagnostic(events);
        assert.equal(detail.status, status);
        assert.equal(detail.category, "transient_retryable");
      } else assert.equal(events.at(-1).type, "done");
      assert.equal(f.calls.length, settlement === "not_started" ? 2 : 1);
    }
  });
}

for (const status of [418, 501, 599, 0, 600, NaN, Infinity, 503.5, "503"]) {
  test(`#1083 unknown or invalid HTTP status ${status} cannot authorize SDK recovery`, async () => {
    const f = await fixture({ failure: Object.assign(new Error("network timeout 503"), { status }), settlement: "not_started" });
    const detail = diagnostic(await f.request());
    assert.equal(detail.category, "permanent_failure");
    assert.equal(detail.status, typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined);
    assert.equal(f.calls.length, 1);
  });
}

test("#1083 settlement transport, HTTP and parsing failures retain their own safe stage and stop", async () => {
  for (const scenario of [
    { settlementFailure: Object.assign(new TypeError("private URL synthetic-main-token"), {
      cause: Object.assign(new Error("private cause"), { code: "ECONNREFUSED" }),
    }), category: "transient_retryable", name: "TypeError", status: undefined },
    { settlementStatus: 503, category: "transient_retryable", name: undefined, status: 503 },
    { settlementStatus: 403, category: "permanent_failure", name: undefined, status: 403 },
    { settlementBody: "private malformed body synthetic-control-token", category: "permanent_failure", name: "Error", status: 200 },
  ]) {
    const f = await fixture(scenario);
    const events = await f.request();
    const detail = scenario.settlementBody
      ? diagnostic(events, /^PI_MAIN_BUDGET_SETTLEMENT_INVALID; diagnostic=\{/u)
      : diagnostic(events);
    assert.equal(detail.stage, "settlement");
    assert.equal(detail.category, scenario.category);
    assert.equal(detail.name, scenario.name);
    assert.equal(detail.status, scenario.status);
    assert.equal(f.calls.length, 1);
    assert.equal(f.queries.length, 2, "failed settlement query is not polled or replayed");
    assert.doesNotMatch(JSON.stringify(events), /private|synthetic-(?:main|control)-token/u);
  }
});

// #1262: the same 404 can come from the gateway itself or from something in
// front of it, and neither proves the request never ran. It therefore must not
// become the Job's terminal error and must not license a retry; the original SDK
// failure stays the terminal diagnostic and no body/URL/token text leaks.
test("#1262 settlement 404 never replaces the terminal failure or licenses a retry", async () => {
  for (const scenario of [
    { settlementStatus: 404, settlementBody: '{"status":"not_found"}' },
    { settlementStatus: 404, settlementBody: '<html>proxy default page</html>' },
    { settlementStatus: 404, settlementBody: "   " },
  ]) {
    const f = await fixture(scenario);
    const events = await f.request();
    const detail = diagnostic(events);
    assert.notEqual(detail.stage, "settlement", "404 不得成为终态错误");
    assert.equal(detail.stage, "sdk", "保留原始 SDK 失败作为终态诊断");
    assert.equal(f.calls.length, 1, "404 不构成「没落地」证明，不能重试");
    assert.equal(f.queries.length, 2, "failed settlement query is not polled or replayed");
    assert.doesNotMatch(JSON.stringify(events), /not_found|proxy default page|private|synthetic-(?:main|control)-token/u);
  }
});


test("#1083 genuine host identity failures keep fixed codes before any allowance or SDK generation", async () => {
  const f = await fixture();
  const auth = await f.request(undefined, { apiKey: "synthetic-wrong-key" });
  assert.equal(auth[0].error.errorMessage, "PI_MAIN_BUDGET_AUTH_MISMATCH");
  const changed = await f.request(undefined, {}, { provider: "other", id: "model", api: "openai-completions",
    baseUrl: "http://127.0.0.1:3100/gateway", maxTokens: 256, compat: {} });
  assert.equal(changed[0].error.errorMessage, "PI_MAIN_BUDGET_MODEL_CHANGED");
  assert.equal(f.calls.length, 0);
  assert.equal(f.queries.length, 0);
});

test("#1083 SDK error-event permanent status beats a network cause and permissive no-start reply", async () => {
  const f = await fixture({ sdkErrorEvent: true, settlement: "not_started", failure: Object.assign(new Error("private"), {
    status: 401, cause: Object.assign(new Error("private socket"), { code: "ECONNRESET" }),
  }) });
  const events = await f.request();
  assert.equal(events.filter(event => event.type === "error").length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.queries.length, 1);
});

// #1338: the allowance refusal must be classified by STATUS first (so an empty
// 500 and an HTML 502 still carry their status), while a declared refusal type
// keeps the call terminal even when it arrives with 429/502.
test("#1338 allowance 拒绝按状态分级，声明拒绝不被 429/502 拉成瞬态", async () => {
  const scenarios = [
    { allowanceStatus: 500, allowanceBody: "", expect: "PI_MAIN_BUDGET_ALLOWANCE_UNAVAILABLE", status: 500, category: "transient_retryable" },
    { allowanceStatus: 502, allowanceBody: "<html>bad gateway</html>", expect: "PI_MAIN_BUDGET_ALLOWANCE_UNAVAILABLE", status: 502, category: "transient_retryable" },
    { allowanceStatus: 429, allowanceBody: '{"error":{"type":"JOB_REQUEST_EXHAUSTED"}}', expect: "PI_MAIN_BUDGET_ALLOWANCE_DENIED", status: 429, category: "permanent_failure" },
    { allowanceStatus: 502, allowanceBody: '{"error":{"type":"credential_inactive"}}', expect: "PI_MAIN_BUDGET_ALLOWANCE_DENIED", status: 502, category: "permanent_failure" },
    // 额度耗尽：网关按 429 返回，但不是瞬态抖动。
    { allowanceStatus: 429, allowanceBody: '{"error":{"type":"REPAIR_TOKEN_EXHAUSTED"}}', expect: "PI_MAIN_BUDGET_ALLOWANCE_DENIED", status: 429, category: "permanent_failure" },
    // 修复期限到期：同样是 429 的终态，不是瞬态。
    { allowanceStatus: 429, allowanceBody: '{"error":{"type":"REPAIR_DEADLINE_EXHAUSTED"}}', expect: "PI_MAIN_BUDGET_ALLOWANCE_DENIED", status: 429, category: "permanent_failure" },
  ];
  for (const scenario of scenarios) {
    const f = await fixture({ allowanceStatus: scenario.allowanceStatus, allowanceBody: scenario.allowanceBody });
    const events = await f.request();
    const message = String(events[0]?.error?.errorMessage ?? "");
    assert.match(message, new RegExp(scenario.expect, "u"), `拒绝码应为 ${scenario.expect}`);
    const payload = JSON.parse(message.slice(message.indexOf("diagnostic=") + "diagnostic=".length));
    assert.equal(payload.stage, "allowance");
    assert.equal(payload.status, scenario.status, "空体/HTML 响应也必须保留 HTTP 状态");
    assert.equal(payload.category, scenario.category, `类别必须与拒绝语义一致：${scenario.expect}`);
    assert.doesNotMatch(message, /bad gateway/iu, "拒绝正文原文不得外泄（枚举 type 允许保留）");
    // #1260：非 200 也是一次真实响应，计数按收到响应计。
    assert.equal((payload as any).responses, 1, "一次真实响应即计一次，不因拒绝而丢失");
    assert.equal(f.calls.length, 0, "allowance 失败时不得进入 SDK 生成");
  }
});

test("#1260 allowance 客户端 15s 期限到点即中止，诊断停在 allowance 且没有 HTTP 状态",
  { timeout: 45_000 }, async () => {
    // 精确判据：单次请求期限仍是 15s 且按剩余总预算截断，改成 30s 必须红。
    const source = readFileSync(new URL("./pi-main-request-budget.ts", import.meta.url), "utf8");
    assert.match(source, /const ALLOWANCE_REQUEST_TIMEOUT_MS = 15_000;/u, "单次 allowance 期限常量必须是 15s");
    assert.match(source, /const ALLOWANCE_LOCAL_DEADLINE_MAX_RETRIES = 2;/u, "local_deadline 必须保持有界重试上限");
    assert.match(source, /const perRequestMs = Math\.min\(ALLOWANCE_REQUEST_TIMEOUT_MS, remainingMs\);/u, "单次请求超时必须取 15s 与剩余总预算的最小值");
    assert.match(source, /const requestDeadline = AbortSignal\.timeout\(perRequestMs\);/u, "真实中止机制必须使用 perRequestMs");
    const f = await fixture({
      allowanceHang: true,
      env: { DEEPSONAR_JOB_DEADLINE_AT: new Date(Date.now() + 15_050).toISOString() },
    });
    // 单调计时；上界 20s 留 CI 余量，但足以拒绝「期限被改成 30s」的退化。
    const startedAt = performance.now();
    const events = await f.request();
    const elapsed = performance.now() - startedAt;
    const detail = diagnostic(events);
    assert.ok(elapsed >= 14_000, `必须在 15s 期限附近中止（实测 ${elapsed.toFixed(0)}ms）`);
    assert.ok(elapsed < 20_000, `期限不得被改大（实测 ${elapsed.toFixed(0)}ms，上界 20s）`);
    assert.equal(detail.stage, "allowance");
    assert.equal("status" in detail, false, "本机期限中止不带 HTTP 状态，不能读成服务端拒绝");
    // #1262：只有「本地期限真的触发」这一条证据才给 local_deadline。
    assert.equal((detail as any).source, "local_deadline", "本地期限到期必须归类为 local_deadline");
    // #1260：一次响应都没收到时字段必须缺席，而不是 0。
    assert.equal("responses" in (detail as any), false, "未收到响应时不得写入 responses");
    assert.equal(events.some((e: any) => e.type === "done"), false, "不得把中止当成功");
    // 「没有 done」只能说明没成功；必须同时证明中止发生在调用模型之前。
    assert.equal(f.calls.length, 0, "客户端期限中止必须发生在调用模型之前");
    const allowanceQueries = f.queries.filter(q => String(q.url).endsWith("/_allowance"));
    const modelQueries = f.queries.filter(q => !String(q.url).endsWith("/_allowance"));
    assert.equal(allowanceQueries.length, 1, "只允许一次 allowance 查询，不得重试");
    assert.equal(modelQueries.length, 0, "不得发出任何模型请求");
  });

test("#1262 传输层失败不猜来源，保留未知", async () => {
  const f = await fixture({ allowanceFailure: new TypeError("fetch failed") });
  const events = await f.request();
  const detail = diagnostic(events);
  assert.equal(detail.stage, "allowance");
  assert.equal("source" in (detail as any), false, "没有期限或取消证据时不得给出确定归因");
});

test("#1262 200 但正文不可解析时保留 HTTP 状态", async () => {
  const f = await fixture({ allowanceStatus: 200, allowanceBody: "not-json{" } as any);
  const events = await f.request();
  const message = String((events[0] as any)?.error?.errorMessage ?? "");
  assert.match(message, /PI_MAIN_BUDGET_ALLOWANCE_INVALID/u, "解析失败必须有自己的稳定码");
  assert.match(message, /"status":200/u, "200 但不可解析也必须保留 HTTP 状态");
  assert.equal(/"source"/u.test(message), false, "解析失败不等于期限或取消，不得写来源");
});

test("#1260 409 等待期间本地期限到期：多次响应如实计数", { timeout: 20_000 }, async () => {
  const f = await fixture({
    allowanceStatus: 409,
    allowanceBody: '{"error":{"type":"JOB_TOKEN_USAGE_PENDING"}}',
    env: { DEEPSONAR_JOB_DEADLINE_AT: new Date(Date.now() + 1_500).toISOString() },
  });
  const events = await f.request();
  const detail = diagnostic(events) as any;
  assert.equal(detail.stage, "allowance");
  assert.equal(detail.source, "local_deadline", "等待期间到期同样归因为本地期限");
  // 409 会被重查到整轮期限：多次响应必须如实计数，且不能被截断成缺席。
  assert.ok(Number.isSafeInteger(detail.responses) && detail.responses >= 2, "多次响应必须如实计数");
  assert.equal("deadline_hits" in detail, false, "期限命中由 source 表达，不再重复计数");
  assert.equal("status" in detail, false, "本地期限中止不带 HTTP 状态");
});

test("#1519 409 REPAIR_USAGE_PENDING 持续超过 15s 后结算返回 200，不误判永久失败且使用退避",
  { timeout: 30_000 }, async () => {
    const f = await fixture({
      allowancePendingUntilMs: 16_000,
      alwaysFail: false,
      settlement: "not_started",
    });
    const startedAt = performance.now();
    const events = await f.request();
    const elapsed = performance.now() - startedAt;
    assert.ok(elapsed >= 15_500, `必须真实跨过 15s（实测 ${elapsed.toFixed(0)}ms）`);
    assert.equal(events.some((e: any) => e.type === "done"), true, "结算后返回 200 应继续完成模型调用");
    const allowanceQueries = f.queries.filter(q => String(q.url).endsWith("/_allowance"));
    assert.ok(allowanceQueries.length >= 6 && allowanceQueries.length <= 25,
      `退避轮询应显著少于 100ms 密扫（实测 ${allowanceQueries.length} 次）`);
  });

test("#1519 DEEPSONAR_JOB_DEADLINE_AT 已过期时不发出任何 /_allowance 请求并归因 local_deadline", async () => {
  const f = await fixture({
    allowanceStatus: 200,
    env: { DEEPSONAR_JOB_DEADLINE_AT: new Date(Date.now() - 1_000).toISOString() },
  });
  const events = await f.request();
  const detail = diagnostic(events) as any;
  assert.equal(detail.stage, "allowance");
  assert.equal(detail.source, "local_deadline");
  assert.equal("status" in detail, false);
  assert.equal("responses" in detail, false, "未发出请求时不得写入 responses");
  assert.equal(f.queries.filter(q => String(q.url).endsWith("/_allowance")).length, 0,
    "期限已过期必须短路，不得发出 /_allowance 请求");
  assert.equal(f.calls.length, 0);
});

test("#1519 409 退避等待期间调用方取消立即归因 caller_abort 且无监听残留", { timeout: 10_000 }, async () => {
  const f = await fixture({
    allowanceStatus: 409,
    allowanceBody: '{"error":{"type":"REPAIR_USAGE_PENDING"}}',
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const startedAt = performance.now();
    const events = await f.request(controller.signal);
    const elapsed = performance.now() - startedAt;
    const detail = diagnostic(events) as any;
    assert.equal(detail.stage, "allowance");
    assert.equal(detail.source, "caller_abort");
    assert.equal("status" in detail, false);
    assert.ok(Number.isSafeInteger(detail.responses) && detail.responses >= 1);
    assert.ok(elapsed < 3_000, `调用方取消应立即返回（实测 ${elapsed.toFixed(0)}ms）`);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "结束后不得残留 abort 监听");
    assert.equal(f.calls.length, 0);
  } finally {
    clearTimeout(timer);
  }
});

test("#1262 预先取消的信号一个请求都不发，也归因为 caller_abort", { timeout: 20_000 }, async () => {
  const f = await fixture({ allowanceHang: true });
  const controller = new AbortController();
  controller.abort();
  const events = await f.request(controller.signal);
  const detail = diagnostic(events) as any;
  assert.equal(detail.stage, "allowance");
  assert.equal(detail.source, "caller_abort", "已取消的调用方必须归因为 caller_abort");
  assert.equal("status" in detail, false, "没有发出请求时不得带 HTTP 状态");
  // 预取消短路：模板不该尝试任何 fetch，否则「没发出」会被写成一次尝试。
  assert.equal(f.queries.filter((q: any) => String(q.url).endsWith("/_allowance")).length, 0,
    "预取消必须短路，不得发出 /_allowance 请求");
});

test("#1262 调用方中途取消归因为 caller_abort，且不必等满本地期限", { timeout: 20_000 }, async () => {
  const f = await fixture({ allowanceHang: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 200);
  try {
    const startedAt = performance.now();
    const events = await f.request(controller.signal);
    const elapsed = performance.now() - startedAt;
    const detail = diagnostic(events);
    assert.equal(detail.stage, "allowance");
    assert.equal((detail as any).source, "caller_abort", "调用方取消必须归因为 caller_abort");
    assert.equal("status" in detail, false, "调用方取消不带 HTTP 状态");
    assert.ok(elapsed < 5_000, `调用方取消应立即返回（实测 ${elapsed.toFixed(0)}ms），不得等满 15s 期限`);
  } finally {
    clearTimeout(timer);
  }
});

test("#1262 结算 200 但正文不可解析时保留 HTTP 状态", async () => {
  const f = await fixture({ settlementStatus: 200, settlementBody: "not-json{" } as any);
  const events = await f.request();
  const message = String((events[0] as any)?.error?.errorMessage ?? "");
  assert.match(message, /PI_MAIN_BUDGET_SETTLEMENT_INVALID/u, "解析失败必须有自己的稳定码");
  assert.match(message, /"status":200/u, "200 但不可解析也必须保留 HTTP 状态");
  assert.equal(/"source"/u.test(message), false, "没有先触发的信号证据时不得写来源");
});

test("#1262 同一信号连续请求后不残留中止监听", async () => {
  const f = await fixture({ allowanceStatus: 500, allowanceBody: "" });
  const controller = new AbortController();
  for (let round = 1; round <= 3; round += 1) {
    await f.request(controller.signal);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0,
      `第 ${round} 次请求结束后不得残留 abort 监听`);
  }
});

test("#1262 本地期限先到、调用方随后才取消、最后才放行：两者都发生且仍归因本地期限",
  { timeout: 60_000 }, async () => {
    // 夹具忽略 abort，只有显式 releaseAllowance 才让 fetch 失败——这样「本地期限」
    // 与「调用方取消」都能真实发生，最后才返回异常，先后顺序才被真正验证。
    const f = await fixture({ allowanceHold: true });
    const controller = new AbortController();
    const started = performance.now();
    const pending = f.request(controller.signal);
    await new Promise(resolve => setTimeout(resolve, 15_600));
    assert.ok(performance.now() - started >= 15_000, "本地期限必须已经到期");
    assert.equal(controller.signal.aborted, false, "此刻调用方尚未取消");
    controller.abort();
    assert.equal(controller.signal.aborted, true, "调用方取消必须真的发生");
    f.releaseAllowance();
    const events = await pending;
    const detail = diagnostic(events) as any;
    assert.equal(detail.stage, "allowance");
    assert.equal(detail.source, "local_deadline", "两者都发生过，结论必须仍是本地期限");
    assert.equal("status" in detail, false, "本地期限中止不带 HTTP 状态");
  });

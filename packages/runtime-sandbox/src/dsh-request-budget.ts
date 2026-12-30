import { PI_MAIN_REQUEST_BUDGET_SOURCE, redactPiContextSecrets } from "./pi-main-request-budget.js";
import { stripTypeScriptTypes } from "node:module";

// CI and runtime images use Node 24, whose transform API is absent from @types/node 26.
// https://nodejs.org/download/release/v24.22.3/docs/api/module.html#modulestriptypescripttypescode-options
declare module "node:module" {
  function stripTypeScriptTypes(code: string, options: {
    mode: "transform";
    sourceMap?: boolean;
    sourceUrl?: string;
  }): string;
}

export const DSH_REQUEST_BUDGET_PLUGIN = "/opt/deepsonar/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/deepsonar-index.js";
export const DSH_REQUEST_BUDGET_VENDOR_SHA256 = "1a3ae58f9b4493e15459cc5000ec80f21b5d3f4a9dea6ffb6bc28e5b8817ae8a";

// Share the actual SDK input policy with Pi. The extension registration is Pi-only;
// DSH calls these same functions immediately before its official SDK invocation.
const shared = PI_MAIN_REQUEST_BUDGET_SOURCE
  .replace(/^import .* from '@earendil-works\/pi-ai\/compat';\n/mu, "")
  .split("export function createPiMainRequestBudgetExtension")[0];
// The image installer strips raw TS while Scheduler imports compiled JS.
// Print the shared function consistently before hashing the generated helper.
const contextProjection = stripTypeScriptTypes(redactPiContextSecrets.toString(), { mode: "transform" });
export const DSH_REQUEST_BUDGET_SOURCE = shared + "\n" + contextProjection + String.raw`
let launchIdentity;
export function redactDshContext(context, identity, env = process.env) {
  const secrets = [identity.token, readPrivateCredential(env.DEEPSONAR_CONTROL_TOKEN_FILE, true),
    readPrivateCredential(env.DEEPSONAR_OM_GATEWAY_TOKEN_FILE, true)].filter(Boolean);
  return redactPiContextSecrets(context, secrets);
}
export function frozenDshIdentity(env = process.env) {
  if (launchIdentity) return launchIdentity;
  let identity;
  try { identity = JSON.parse(env.DEEPSONAR_DSH_FROZEN_IDENTITY); } catch { fail('DSH_BUDGET_IDENTITY_MISSING'); }
  if (!identity || !['provider','id','api','baseUrl'].every(key => typeof identity[key] === 'string' && identity[key])) fail('DSH_BUDGET_IDENTITY_INVALID');
  return launchIdentity = Object.freeze({ ...identity, baseUrl: endpoint(identity.baseUrl),
    gatewayRoot: endpoint(env.DEEPSONAR_REQUEST_POLICY_UPSTREAM), token: readPrivateCredential(env.DEEPSONAR_GATEWAY_TOKEN_FILE),
    maxAttempts: Math.max(1, readModelRetryPolicy(env).maxAttempts), deadlineMs: readJobDeadlineMs(env) });
}
export function assertDshSdkIdentity(model, options, identity) {
  if (!identity || model.provider !== identity.provider || model.id !== identity.id || model.api !== identity.api
    || endpoint(model.baseUrl) !== endpoint(identity.baseUrl)) fail('DSH_BUDGET_MODEL_CHANGED');
  if (!identity.token || options?.apiKey !== identity.token) fail('DSH_BUDGET_AUTH_MISMATCH');
}
export async function prepareSdkCall({ model, options, context, signal, frozenIdentity, piAiRoot }) {
  const identity = frozenIdentity;
  assertDshSdkIdentity(model, options, identity);
  const pendingTimeoutMs = identity.deadlineMs === null || identity.deadlineMs === undefined
    ? ALLOWANCE_PENDING_TIMEOUT_MS
    : Math.min(ALLOWANCE_PENDING_TIMEOUT_MS, identity.deadlineMs - Date.now());
  const allowance = await readMainAllowance(identity.gatewayRoot, identity.token, signal, pendingTimeoutMs);
  const prepared = preparePiMainSdkRequest(model, options, allowance);
  if (allowance.policy_required && model.api === 'anthropic-messages' && model.reasoning && options?.reasoning
    && model.compat?.forceAdaptiveThinking !== true && model.compat?.supportsMidConvoEffort !== true) {
    const clamp = await loadPiContextClamp(piAiRoot);
    assertPiAnthropicThinkingBudget(prepared.model, prepared.options, clamp(prepared.model, context, prepared.options.maxTokens));
  }
  return prepared;
}

export async function* streamDshSdkCall({ model, context, options, frozenIdentity, piAiRoot, delegate }) {
  const { deadlineMs, maxAttempts, gatewayRoot, token } = frozenIdentity;
  const remainingMs = deadlineMs === null ? Infinity : deadlineMs - Date.now();
  if (remainingMs <= 0) fail('DSH_BUDGET_DEADLINE_EXHAUSTED');
  const deadlineSignal = remainingMs <= 2_147_483_647 ? AbortSignal.timeout(remainingMs) : undefined;
  const signal = deadlineSignal && options?.signal ? AbortSignal.any([deadlineSignal, options.signal]) : deadlineSignal ?? options?.signal;
  const expired = () => deadlineMs !== null && Date.now() >= deadlineMs;
  let retryOf;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    if (expired()) fail('DSH_BUDGET_DEADLINE_EXHAUSTED');
    // Pass only the caller signal to readMainAllowance; pendingTimeoutMs enforces deadlineMs as local_deadline.
    const prepared = await prepareSdkCall({ model, context, options, signal: options?.signal, frozenIdentity, piAiRoot });
    const requestId = randomUUID();
    const headers = Object.fromEntries(Object.entries(prepared.options?.headers ?? {})
      .filter(([name]) => !['x-deepsonar-request-id','x-deepsonar-retry-of'].includes(name.toLowerCase())));
    headers['x-deepsonar-request-id'] = requestId;
    if (retryOf) headers['x-deepsonar-retry-of'] = retryOf;
    let transient = false;
    let visible = false;
    let failure;
    // 锁定的 SDK 只在终态事件中给出错误文本。用公开 fetch 入口观察状态和连接错误，保留原始响应。
    const observeFetch = async (input, init) => {
      signal?.throwIfAborted();
      if (expired()) fail('DSH_BUDGET_DEADLINE_EXHAUSTED');
      try {
        const response = await fetch(input, init);
        transient = [502, 503, 504].includes(response.status);
        return response;
      } catch (error) {
        const diagnostic = requestDiagnostic(error, 'sdk', signal);
        // SDK 单次请求超时会取消其 fetch 信号，但不会取消 Job 或调用方信号。
        transient = error instanceof DOMException && (error.name === 'TimeoutError'
          || error.name === 'AbortError' && init?.signal?.aborted && !signal?.aborted);
        if (diagnostic.category === 'transient_retryable') {
          for (let cause = diagnostic; cause; cause = cause.cause) {
            if (transientCodes.has(cause.code) || ['TimeoutError', 'APIConnectionError', 'APIConnectionTimeoutError'].includes(cause.name)) {
              transient = true;
              break;
            }
          }
        }
        throw error;
      }
    };
    signal?.throwIfAborted();
    if (expired()) fail('DSH_BUDGET_DEADLINE_EXHAUSTED');
    for await (const event of delegate(prepared.model, context,
      { ...prepared.options, signal, headers, maxRetries: 0, fetch: observeFetch })) {
      if (event.type === 'error' && !visible && !failure) {
        failure = event;
        continue;
      }
      if (failure) { yield failure; failure = undefined; }
      if (event.type !== 'start' || event.partial?.content?.length) visible = true;
      yield event;
    }
    if (!failure) return;
    const waitMs = modelRetryDelayMs(attempt);
    const cannotWait = () => deadlineMs !== null && deadlineMs - Date.now() <= waitMs;
    // 文本只能阻止重试。允许重试仍须由网关证明本次请求未开始。
    const refusal = /\b(?:[a-z0-9_]+_(?:exhausted|usage_unknown|budget_exceeded|quota_exceeded)|credential_inactive|invalid_provider_headers|protocol_unsupported)\b/iu;
    if (!transient || visible || failure.error?.content?.length || attempt >= maxAttempts - 1
      || signal?.aborted || failure.reason === 'aborted' || failure.error?.stopReason === 'aborted'
      || refusal.test(failure.error?.errorMessage ?? '') || cannotWait()) {
      yield failure;
      return;
    }
    try {
      if (!await readGatewayNoStart(gatewayRoot, token, requestId, signal) || cannotWait()) {
        yield failure;
        return;
      }
      await delay(waitMs, undefined, { signal });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      yield failure;
      return;
    }
    if (expired()) { yield failure; return; }
    retryOf = requestId;
  }
}
`;

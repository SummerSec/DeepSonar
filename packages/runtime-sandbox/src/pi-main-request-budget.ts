import { PRIVATE_CREDENTIAL_READER_SOURCE } from "./private-credential-reader.js";

/** Embedded in both generated Pi and DSH policies; never serializes error prose. */
const PI_REQUEST_ERROR_DIAGNOSTIC_SOURCE = String.raw`
const hostFailures = new WeakMap();
// #1228: 已核验的 pi-ai 版本集合必须定义在模板内部；引用模板外的常量会在生成的
// 运行时模块里变成 ReferenceError（1.6.0 的 clamp 路径就是这样炸的）。
const SDK_VERSIONS = Object.freeze(['1.12.0', '1.10.0', '1.6.1', '1.6.0', '1.5.2']);
function fail(code) {
  const error = new Error(code);
  hostFailures.set(error, code);
  throw error;
}
const diagnosticNames = new Set(['Error','TypeError','RangeError','SyntaxError','AbortError','TimeoutError',
  'APIError','APIConnectionError','APIConnectionTimeoutError','APIUserAbortError','AuthenticationError',
  'PermissionDeniedError','BadRequestError','NotFoundError','ConflictError','UnprocessableEntityError',
  'RateLimitError','InternalServerError']);
const transientCodes = new Set(['ECONNRESET','ECONNREFUSED','ECONNABORTED','ENETUNREACH','EHOSTUNREACH',
  'EAI_AGAIN','ETIMEDOUT','EPIPE','ERR_NETWORK','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']);
const cancellationCodes = new Set(['ABORT_ERR','ERR_CANCELED']);
const transientStatuses = new Set([408,429,500,502,503,504]);
// Read only data properties. Untrusted accessors/proxies must not break error reporting.
function diagnosticField(value, key) {
  try {
    for (let depth = 0; value && (typeof value === 'object' || typeof value === 'function') && depth < 4; depth++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      // #1083：只读 data property。访问器可能来自不可信对象，求值会执行任意代码，
      // 所以这里刻意不调用 getter（#1228 曾尝试读访问器，被既有回归挡住并已回退）。
      if (descriptor) return 'value' in descriptor ? descriptor.value : undefined;
      value = Object.getPrototypeOf(value);
    }
  } catch {}
}
function permanentRequestDiagnostic(detail, signal) {
  if (signal?.aborted) return true;
  for (let current = detail; current; current = current.cause) {
    if (['AbortError','APIUserAbortError','AuthenticationError','PermissionDeniedError'].includes(current.name)
      || cancellationCodes.has(current.code)
      || current.status !== undefined && !transientStatuses.has(current.status)) return true;
  }
  return false;
}
function requestDiagnostic(error, stage, signal, phase, flags) {
  const seen = new Set();
  let incomplete = false;
  function project(value, depth) {
    if (!value || typeof value !== 'object') return undefined;
    if (depth >= 4 || seen.has(value)) { incomplete = true; return undefined; }
    seen.add(value);
    const result = {};
    const name = diagnosticField(value, 'name');
    const code = diagnosticField(value, 'code');
    // #1228: 错误类型名本身是标识符，不是正文；按形状白名单投影，能看见 ZodError 之类
    // 我们没预置的类型名，同时不放松对 message/stack 的丢弃。
    if (typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(name)) result.name = name;
    // #1262: 结算 404 需要知道「打到了哪个 origin」，否则无法判断是自己人还是中间层。
    // 只保留 origin（scheme+host+port），不含路径、查询、凭据或用户名。
    const origin = diagnosticField(value, 'endpoint');
    if (typeof origin === 'string' && /^https?:\/\/[^\s/?#@]{1,255}$/u.test(origin)) result.endpoint = origin;
    if (transientCodes.has(code) || cancellationCodes.has(code)) result.code = code;
    const status = diagnosticField(value, 'status');
    const statusCode = diagnosticField(value, 'statusCode');
    const validStatus = value => Number.isInteger(value) && value >= 100 && value <= 599;
    const statuses = [status, statusCode].filter(validStatus);
    const selectedStatus = statuses.find(value => !transientStatuses.has(value)) ?? statuses[0];
    if (selectedStatus !== undefined) result.status = selectedStatus;
    // #1262: allowlisted enum only. Distinguishes the gateway's own
    // {status:"not_found"} from a proxy default page / empty body, without
    // ever recording URL, header or body text.
    // #1338: allowance 拒绝的 error.type 是标识符（策略拒绝 vs 基础设施故障），
    // 只按形状白名单投影，不记录正文。
    const rejectionType = diagnosticField(value, 'type');
    if (typeof rejectionType === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/u.test(rejectionType)) result.type = rejectionType;
    const bodyHint = diagnosticField(value, 'bodyHint');
    if (bodyHint === 'not_found' || bodyHint === 'other' || bodyHint === 'empty') result.bodyHint = bodyHint;
    // #1228: 只有「什么都认不出来」时才追加安全形状（仅键名、不含取值）。判断放在
    // status / bodyHint 投影之后，否则带 status 的错误会被误判成认不出来。
    const unidentified = result.name === undefined && result.code === undefined
      && result.status === undefined && result.bodyHint === undefined;
    if (unidentified) {
      const keys = Object.keys(value).filter(key => /^[a-z_]{1,24}$/i.test(key)).slice(0, 6);
      if (keys.length > 0) result.keys = keys;
    }
    const cause = project(diagnosticField(value, 'cause'), depth + 1);
    if (cause && Object.keys(cause).length) result.cause = cause;
    return result;
  }
  const detail = project(error, 0) ?? {};
  // #1262: 只有拿到「这一层确实失败」的明确证据才归类，否则保留未知。
  // caller_abort 来自调用方自己的 signal；local_deadline 由调用方在本地期限真的
  // 到期时显式传入。不按错误名/错误码猜连接层，也不猜测响应体解析（证据不足即不写）。
  let source;
  if (detail.status === undefined) {
    // 只看"本次请求里谁先触发"：本地期限先到记 local_deadline，调用方先取消记 caller_abort；
    // 没有记录或先后不明时保留未知，不按抓到的 aborted 快照猜。
    if (flags && flags.firstAbort === 'caller') source = 'caller_abort';
    else if (flags && flags.firstAbort === 'local') source = 'local_deadline';
  }
  const detailWithSource = source ? { ...detail, source } : detail;
  // #1260: responses 计「本轮实际收到几次 /_allowance 响应」，不是发出次数——预取消与
  // 连接失败没有响应，因此字段缺席；一旦 >=1 就写真实值，不设上限（15s 期限内天然有界），
  // 避免「确认过多次响应」被截断成与「无响应」同形。
  const counted = { ...detailWithSource };
  if (flags && Number.isSafeInteger(flags.responses) && flags.responses >= 1) {
    counted.responses = flags.responses;
  }
  let transient = false;
  for (let current = detail; current; current = current.cause) {
    if (transientCodes.has(current.code) || ['TimeoutError','APIConnectionError','APIConnectionTimeoutError',
      'RateLimitError','InternalServerError'].includes(current.name)
      || transientStatuses.has(current.status)) transient = true;
  }
  const prepared = ['identity','om-auth','prepare','clamp-load','clamp-call','thinking','headers','delegate'];
  const detailWithPhase = stage === 'prepare' && prepared.includes(phase) ? { ...counted, phase } : counted;
  // #1997: only an exhausted /gateway/_allowance local_deadline retry (caller not cancelled)
  // is transient_retryable; caller_abort, job deadline expiry, and other stages stay permanent.
  const allowanceLocalDeadlineExhausted = stage === 'allowance'
    && !signal?.aborted
    && source === 'local_deadline'
    && flags?.localDeadlineExhausted === true;
  if (allowanceLocalDeadlineExhausted) transient = true;
  const isPermanent = !allowanceLocalDeadlineExhausted && permanentRequestDiagnostic(detail, signal);
  return { version:1, stage, category:!incomplete && !isPermanent && transient
    ? 'transient_retryable' : 'permanent_failure', ...detailWithPhase };
}
function requestFailureMessage(error, stage, signal, phase, flags) {
  if (error === completionAlreadyAccepted) return 'COMPLETION_ALREADY_ACCEPTED';
  const hostCode = error && typeof error === 'object' ? hostFailures.get(error) : undefined;
  return hostCode ?? 'PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic=' + JSON.stringify(requestDiagnostic(error, stage, signal, phase, flags));
}
function failRequest(error, stage, signal, flags) {
  // Host identities and already projected diagnostics survive shared-reader catches.
  if (error === completionAlreadyAccepted || error && typeof error === 'object' && hostFailures.has(error)) throw error;
  fail(requestFailureMessage(error, stage, signal, undefined, flags));
}
`;

export const PI_MAIN_REQUEST_BUDGET_PATH = "/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-main-request-budget.mjs";

/** SDK context projection only; never mutate stored history or authentication options.
 * Kept self-contained so the runtime-generated main extension and image OM use the same code.
 */
export function redactPiContextSecrets<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") {
    let text: string = value;
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      if (secret) text = text.split(secret).join("[REDACTED]");
    }
    return text as T;
  }
  if (Array.isArray(value)) return value.map(entry => redactPiContextSecrets(entry, secrets)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactPiContextSecrets(entry, secrets)])) as T;
  }
  return value;
}

/** Shared by SDK request generators; these fields are the pinned SDK's actual branches. */
export const PI_ANTHROPIC_THINKING_POLICY_SOURCE = String.raw`
export function assertPiAnthropicThinkingBudget(model, options, effectiveMaxTokens) {
  if (model.api !== 'anthropic-messages' || !model.reasoning || !options?.reasoning
    || model.compat?.forceAdaptiveThinking === true || model.compat?.supportsMidConvoEffort === true) return;
  const level = ['xhigh','max'].includes(options.reasoning) ? 'high' : options.reasoning;
  const budget = Object.prototype.hasOwnProperty.call(options.thinkingBudgets ?? {}, level)
    ? options.thinkingBudgets[level] : ({ minimal:1024, low:2048, medium:8192, high:16384 })[level];
  // The SDK reserves 1024 answer tokens, then uses budget || 1024 in the payload.
  // Reject before generation rather than disabling thinking or repairing its payload.
  if (!Number.isSafeInteger(budget) || budget < 1024 || effectiveMaxTokens < 2048)
    fail('PI_MAIN_BUDGET_THINKING_MINIMUM');
}
`;

/**
 * 同一份预算扩展会挂在两个运行时上：Pi 1.12.0 自带平铺/嵌套的 pi-ai 1.12.0，
 * DSH 的锁版本 vendor bundle 仍是 pi-ai 1.5.2。只接受已核对的版本集合。
 */
export const PI_MAIN_BUDGET_SDK_VERSIONS = Object.freeze(['1.12.0', '1.10.0', '1.6.1', '1.6.0', '1.5.2']);

/**
 * #1476：模型请求重试次数（含第一次）。默认 30；非法值回落默认并告警一次。
 *
 * 实现在这个文件里而不是独立模块：镜像把本文件原样复制进 runtime 并内联成 data 模块，
 * 任何相对导入在运行时都解析不了。model-retry-policy.ts 只把它转出去给 DSH 和测试用，
 * 两边永远是同一份实现。
 */
export const MODEL_RETRY_DEFAULT_ATTEMPTS = 30;
export const MODEL_RETRY_MAX_ATTEMPTS_CAP = 100;

export function readModelRetryPolicy(
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): { maxAttempts: number; invalid: boolean } {
  const raw = env.DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS;
  if (raw === undefined || raw.trim() === "") return { maxAttempts: MODEL_RETRY_DEFAULT_ATTEMPTS, invalid: false };
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MODEL_RETRY_MAX_ATTEMPTS_CAP) {
    // 不用模板字符串：这个文件被 String.raw 模板自包含，反引号会截断外层模板。
    const value = String(JSON.stringify(raw));
    warn('[model-retry] DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS=' + value
      + ' 不是 0-' + String(MODEL_RETRY_MAX_ATTEMPTS_CAP) + ' 的整数，按默认 '
      + String(MODEL_RETRY_DEFAULT_ATTEMPTS) + ' 次处理');
    return { maxAttempts: MODEL_RETRY_DEFAULT_ATTEMPTS, invalid: true };
  }
  return { maxAttempts: parsed, invalid: false };
}

/**
 * #1476：退避间隔要有单次上限。指数退避不封顶时，第 20 次重试要等约 29 小时，
 * 已经远超 Job 截止时间——重试就变成静默挂起。上限取 60 秒，与本机 CLI 的退避一致。
 */
export const MODEL_RETRY_MAX_DELAY_MS = 60_000;
/** 第 `retries` 次重试前的等待（0 基），指数退避且单次封顶。 */
export function modelRetryDelayMs(retries: number): number {
  const attempt = Number.isFinite(retries) ? Math.max(0, Math.trunc(retries)) : 0;
  return Math.min(MODEL_RETRY_MAX_DELAY_MS, 100 * (2 ** attempt));
}

/**
 * #1476：Job 的绝对执行截止时间（`jobs.execution_deadline_at`，由 Scheduler 注入）。
 * 用它判断「还来不来得及再等一次退避」；不按 Attempt 启动时间重算，也不为退避再发额度请求。
 */
export function readJobDeadlineMs(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.DEEPSONAR_JOB_DEADLINE_AT;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/** DSH 的 retryPolicy.maxRetries 是「重试次数」，不含第一次。 */
export function retriesForAttempts(maxAttempts: number): number {
  return Math.max(0, Math.trunc(maxAttempts) - 1);
}

/** Pi 1.12.0's public provider streamSimple extension runs before SDK HTTP generation. */
export const PI_MAIN_REQUEST_BUDGET_SOURCE = String.raw`
import { createAssistantMessageEventStream, streamSimple as sdkStreamSimple } from '@earendil-works/pi-ai/compat';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

${PRIVATE_CREDENTIAL_READER_SOURCE}
${PI_ANTHROPIC_THINKING_POLICY_SOURCE}
${PI_REQUEST_ERROR_DIAGNOSTIC_SOURCE}
// #1476：重试次数读取。模板必须字面包含这段实现，不能用函数源码插值注入：
// 镜像用 stripTypeScriptTypes 取原始源码，编译产物由 tsc 转译，两者拼出来的字节不一致。
// 与模块顶层导出的 readModelRetryPolicy 保持同步（单测同时覆盖两份行为）。
const MODEL_RETRY_DEFAULT_ATTEMPTS = 30;
const MODEL_RETRY_MAX_ATTEMPTS_CAP = 100;
// #1476：退避单次上限，与模块顶层的 modelRetryDelayMs 保持一致（镜像复制这段源码）。
const MODEL_RETRY_MAX_DELAY_MS = 60_000;
// #1476：Job 绝对截止时间；读不到就不设限，读到才算。
function readJobDeadlineMs(env) {
  const raw = env && env.DEEPSONAR_JOB_DEADLINE_AT;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}
function modelRetryDelayMs(retries) {
  const attempt = Number.isFinite(retries) ? Math.max(0, Math.trunc(retries)) : 0;
  return Math.min(MODEL_RETRY_MAX_DELAY_MS, 100 * (2 ** attempt));
}
function readModelRetryPolicy(env = process.env, warn = (message) => console.warn(message)) {
  const raw = env.DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS;
  if (raw === undefined || raw.trim() === '') return { maxAttempts: MODEL_RETRY_DEFAULT_ATTEMPTS, invalid: false };
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MODEL_RETRY_MAX_ATTEMPTS_CAP) {
    const value = String(JSON.stringify(raw));
    warn('[model-retry] DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS=' + value
      + ' 不是 0-' + String(MODEL_RETRY_MAX_ATTEMPTS_CAP) + ' 的整数，按默认 '
      + String(MODEL_RETRY_DEFAULT_ATTEMPTS) + ' 次处理');
    return { maxAttempts: MODEL_RETRY_DEFAULT_ATTEMPTS, invalid: true };
  }
  return { maxAttempts: parsed, invalid: false };
}

// Resolve the SDK's declared public export from the fixed, lockfile-installed runtime.
// createRequire.resolve cannot resolve this package's import-only export conditions.
// base 镜像把依赖平铺进 npm 全局根；kali-minimal 只全局安装 CLI，pi-ai 嵌在其包目录下。
// 先从运行中的 pi bundle 反推嵌套根，再回退平铺根；两者都要过 PI_MAIN_BUDGET_SDK_VERSIONS 身份校验。
import { existsSync, realpathSync } from 'node:fs';
export function piAiCandidateRoots(cliEntry = process.argv[1] ?? '') {
  const roots = [];
  const marker = '/node_modules/@earendil-works/pi-coding-agent/';
  // 全局安装把 pi 暴露为符号链接（Kali 为 /usr/local/bin/pi），argv[1] 保留链接路径；
  // 先解析 realpath 才能看到真实的 bundle 位置。
  let entry = cliEntry;
  try { entry = realpathSync(cliEntry); } catch {}
  const cut = entry.indexOf(marker);
  if (cut > 0) roots.push(entry.slice(0, cut + marker.length - 1) + '/node_modules/@earendil-works/pi-ai');
  roots.push('/usr/local/lib/node_modules/@earendil-works/pi-ai');
  return roots;
}
export async function loadPiContextClamp(root) {
  // #1228: 每一步映射成稳定宿主错误码，外部对象没有 name/code 也不会丢诊断。
  const candidates = root ? [root] : piAiCandidateRoots().filter((candidate) => existsSync(candidate + '/package.json'));
  const resolved = candidates[0];
  if (!resolved) fail('PI_MAIN_BUDGET_CLAMP_NO_CANDIDATE');
  let raw;
  try { raw = await readFile(resolved + '/package.json', 'utf8'); }
  catch { fail('PI_MAIN_BUDGET_CLAMP_MANIFEST_READ_FAILED'); }
  let manifest;
  try { manifest = JSON.parse(raw); }
  catch { fail('PI_MAIN_BUDGET_CLAMP_MANIFEST_PARSE_FAILED'); }
  if (manifest?.name !== '@earendil-works/pi-ai' || !SDK_VERSIONS.includes(manifest.version)) fail('PI_MAIN_BUDGET_SDK_VERSION');
  const entry = manifest.exports?.['./api/*']?.import;
  if (typeof entry !== 'string' || !entry.startsWith('./') || entry.includes('..')) fail('PI_MAIN_BUDGET_SDK_EXPORT');
  let sdk;
  try { sdk = await import(pathToFileURL(resolved + '/' + entry.replace('*','simple-options')).href); }
  catch { fail('PI_MAIN_BUDGET_CLAMP_IMPORT_FAILED'); }
  if (typeof sdk.clampMaxTokensToContext !== 'function') fail('PI_MAIN_BUDGET_SDK_EXPORT');
  return sdk.clampMaxTokensToContext;
}
let contextClamp;


const SUPPORTED = new Set(['anthropic-messages','openai-completions','openai-responses']);
const OM_PROVIDER = '__deepsonar_observational_memory';
// Only the host allowance response can create this signal; SDK error text cannot.
const completionAlreadyAccepted = new Error('COMPLETION_ALREADY_ACCEPTED');
function endpoint(value) {
  const url = new URL(value);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('PI_MAIN_BUDGET_ROUTE_INVALID');
  return url.href.replace(/\/+$/, '');
}

export // #1338 评审：type 只记录本地枚举，未知值归一为 unknown，字符形状不是白名单。
const ALLOWANCE_REFUSAL_TYPES = new Set([
  'JOB_REQUEST_EXHAUSTED', 'JOB_TOKEN_USAGE_EXHAUSTED', 'JOB_TOKEN_USAGE_PENDING',
  'REPAIR_USAGE_PENDING', 'COMPLETION_ALREADY_ACCEPTED', 'credential_inactive',
  'invalid_provider_headers',
  // repair-token-budget.ts 在 usage_status=unknown 时返回 409 REPAIR_USAGE_UNKNOWN。
  // 这是稳定的策略拒绝类型，必须保留诊断名，否则与基础设施故障无法区分（#1397）。
  // 刻意不进 PERMANENT_ALLOWANCE_REFUSALS：409 本身不是瞬态，判定语义不变。
  'REPAIR_USAGE_UNKNOWN',
  // gateway.ts:1419 对任何以 EXHAUSTED 结尾的 RepairTokenBudgetError 返回 429；
  // 额度已耗尽不是瞬态抖动，必须按终态处理（#1338 评审 r7）。
  'JOB_TOKEN_EXHAUSTED', 'REPAIR_TOKEN_EXHAUSTED',
  // 修复期限到期同样返回 429（repair-token-budget.ts 的 REPAIR_DEADLINE_EXHAUSTED）。
  'REPAIR_DEADLINE_EXHAUSTED',
]);
// 这些 type 即使伴随 429/502 也属明确拒绝，不得按瞬态处理。
const PERMANENT_ALLOWANCE_REFUSALS = new Set([
  'JOB_REQUEST_EXHAUSTED', 'JOB_TOKEN_USAGE_EXHAUSTED', 'credential_inactive',
  'invalid_provider_headers', 'JOB_TOKEN_EXHAUSTED', 'REPAIR_TOKEN_EXHAUSTED',
  'REPAIR_DEADLINE_EXHAUSTED',
]);

// #1519 / #1997：单次 /_allowance HTTP 超时（15s，防网关卡死，#1260）与总等待上限分离；
// 调用方未取消且剩余总预算足够时，对单次 local_deadline 做有界指数退避+抖动重试（最多 2 次，共 3 次尝试）。
const ALLOWANCE_REQUEST_TIMEOUT_MS = 15_000;
const ALLOWANCE_LOCAL_DEADLINE_MAX_RETRIES = 2;
const ALLOWANCE_PENDING_TIMEOUT_MS = 300_000;
const ALLOWANCE_PENDING_MIN_DELAY_MS = 100;
const ALLOWANCE_PENDING_MAX_DELAY_MS = 2_000;
function allowancePendingDelayMs(attempt) {
  const step = Number.isFinite(attempt) ? Math.max(0, Math.trunc(attempt)) : 0;
  return Math.min(ALLOWANCE_PENDING_MAX_DELAY_MS, ALLOWANCE_PENDING_MIN_DELAY_MS * (2 ** Math.min(step, 5)));
}
function allowanceLocalDeadlineDelayMs(attempt) {
  const base = allowancePendingDelayMs(attempt);
  const jitter = Math.floor(Math.random() * Math.min(250, Math.max(1, Math.floor(base * 0.5))));
  return Math.min(ALLOWANCE_PENDING_MAX_DELAY_MS, base + jitter);
}

async function readMainAllowance(baseUrl, token, requestSignal, pendingTimeoutMs = ALLOWANCE_PENDING_TIMEOUT_MS) {
  // #1997：从首次请求起就约束总期限；abort 来源按每次尝试独立记录，避免跨轮污染。
  let pendingDeadline;
  let callerAborted = Boolean(requestSignal?.aborted);
  let attemptFirstAbort;
  let localDeadlineExhausted = false;
  const onLocalAbort = () => { if (!attemptFirstAbort) attemptFirstAbort = 'local'; };
  const onCallerAbort = () => { callerAborted = true; if (!attemptFirstAbort) attemptFirstAbort = 'caller'; };
  if (requestSignal) requestSignal.addEventListener('abort', onCallerAbort, { once: true });
  // 请求方的 signal 可能长期存活：结束时必须摘掉监听器，避免重试/复用累积。
  const releaseAbortListeners = () => {
    if (pendingDeadline) pendingDeadline.removeEventListener('abort', onLocalAbort);
    if (requestSignal) requestSignal.removeEventListener('abort', onCallerAbort);
  };
  // #1260: 计数只服务失败诊断，不参与任何判定；计「收到响应」的次数。
  let responses = 0;
  const allowanceFlags = () => ({
    firstAbort: attemptFirstAbort ?? ((callerAborted || requestSignal?.aborted) ? 'caller' : undefined),
    responses,
    localDeadlineExhausted: !(callerAborted || requestSignal?.aborted) && localDeadlineExhausted,
  });
  const abortLocalDeadline = () => {
    attemptFirstAbort = 'local';
    localDeadlineExhausted = false;
    const expired = new Error('PI_MAIN_BUDGET_ALLOWANCE_DEADLINE_EXHAUSTED');
    expired.name = 'AbortError';
    throw expired;
  };
  const abortCallerCancelled = () => {
    callerAborted = true;
    attemptFirstAbort = 'caller';
    localDeadlineExhausted = false;
    const cancelled = new Error('PI_MAIN_BUDGET_ALLOWANCE_ABORTED');
    cancelled.name = 'AbortError';
    throw cancelled;
  };
  try {
    // 预先取消：一个请求都不发，也不把「没发出」写成有响应。
    if (requestSignal?.aborted) abortCallerCancelled();
    // #1519：期限已耗尽时 fail closed，不发出任何 /_allowance 请求。
    if (!Number.isFinite(pendingTimeoutMs) || pendingTimeoutMs <= 0) abortLocalDeadline();
    const waitBudgetMs = Math.min(2_147_483_647, Math.trunc(pendingTimeoutMs));
    const pendingDeadlineAt = Date.now() + waitBudgetMs;
    pendingDeadline = AbortSignal.timeout(waitBudgetMs);
    pendingDeadline.addEventListener('abort', onLocalAbort, { once: true });
    let localDeadlineRetries = 0;
    for (let pendingAttempt = 0; ; ) {
      if (requestSignal?.aborted || callerAborted) abortCallerCancelled();
      const remainingMs = pendingDeadlineAt - Date.now();
      if (remainingMs <= 0) abortLocalDeadline();
      attemptFirstAbort = undefined;
      localDeadlineExhausted = false;
      const perRequestMs = Math.min(ALLOWANCE_REQUEST_TIMEOUT_MS, remainingMs);
      const requestDeadline = AbortSignal.timeout(perRequestMs);
      requestDeadline.addEventListener('abort', onLocalAbort, { once: true });
      const signal = AbortSignal.any([
        ...(requestSignal ? [requestSignal] : []),
        pendingDeadline,
        requestDeadline,
      ]);
      let retryPending = false;
      let retryLocalDelayMs = null;
      try {
        const response = await fetch(endpoint(baseUrl) + '/_allowance', {
          headers: { authorization: 'Bearer ' + token }, redirect: 'manual', signal,
        });
        // 收到响应才算一次：预取消、连接失败都不加一。
        responses += 1;
        const chunks = []; let size = 0;
        if (response.body) for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 65536) { await response.body.cancel().catch(() => {}); fail('PI_MAIN_BUDGET_ALLOWANCE_INVALID'); }
          chunks.push(chunk);
        }
        let value;
        let parsed = true;
        try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = false; }
        if (parsed && response.status === 409 && ['JOB_TOKEN_USAGE_PENDING','REPAIR_USAGE_PENDING'].includes(value?.error?.type)) {
          retryPending = true;
        } else if (parsed && response.status === 409 && value?.error?.type === 'COMPLETION_ALREADY_ACCEPTED') {
          throw completionAlreadyAccepted;
        } else if (response.status !== 200) {
          // #1338: 状态先于正文分类。空体 500 与 HTML 502 也必须保留 status，
          // 不能被当成 ALLOWANCE_INVALID；error.type 只取本地枚举，未知归一为 unknown。
          const rawType = parsed && typeof value?.error?.type === 'string' ? value.error.type : undefined;
          const type = rawType === undefined ? undefined
            : (ALLOWANCE_REFUSAL_TYPES.has(rawType) ? rawType : 'unknown');
          const rejection = new Error('PI_MAIN_BUDGET_ALLOWANCE_REJECTED');
          rejection.status = response.status;
          if (type !== undefined) rejection.type = type;
          const permanentRefusal = type !== undefined && PERMANENT_ALLOWANCE_REFUSALS.has(type);
          const detail = requestDiagnostic(rejection, 'allowance', undefined, undefined, allowanceFlags());
          // 明确拒绝不因 429/502 被记成瞬态：category 必须与 code 一致。
          if (permanentRefusal) detail.category = 'permanent_failure';
          const code = !permanentRefusal && transientStatuses.has(response.status)
            ? 'PI_MAIN_BUDGET_ALLOWANCE_UNAVAILABLE' : 'PI_MAIN_BUDGET_ALLOWANCE_DENIED';
          // failRequest 会把已登记的错误对象原样抛出，所以消息必须自带 code 与诊断，
          // 否则外部只能看到 PI_MAIN_BUDGET_ALLOWANCE_REJECTED（丢失 status）。
          rejection.message = code + '; diagnostic=' + JSON.stringify(detail);
          hostFailures.set(rejection, rejection.message);
          throw rejection;
        } else if (!parsed) {
          // #1262: 200 但正文不可解析也必须保留 HTTP 状态；来源只写「有明确证据」的那个，
          // 这里没有期限/取消证据，因此不写 source。
          const rejection = new Error('PI_MAIN_BUDGET_ALLOWANCE_INVALID');
          rejection.status = response.status;
          const detail = requestDiagnostic(rejection, 'allowance', undefined, undefined, allowanceFlags());
          hostFailures.set(rejection, 'PI_MAIN_BUDGET_ALLOWANCE_INVALID; diagnostic=' + JSON.stringify(detail));
          throw rejection;
        } else {
          if (typeof value?.policy_required !== 'boolean' || (value.remaining_tokens !== null
            && (!Number.isSafeInteger(value.remaining_tokens) || value.remaining_tokens < 0))) fail('PI_MAIN_BUDGET_ALLOWANCE_INVALID');
          return value;
        }
      } catch (error) {
        if (attemptFirstAbort === 'caller' || (!attemptFirstAbort && (requestSignal?.aborted || callerAborted))) {
          attemptFirstAbort = 'caller';
          localDeadlineExhausted = false;
          throw error;
        }
        if (attemptFirstAbort === 'local' && (requestSignal?.aborted || callerAborted)) {
          localDeadlineExhausted = false;
          throw error;
        }
        const isLocalDeadline = attemptFirstAbort === 'local'
          && error && typeof error === 'object'
          && (error.name === 'AbortError' || error.name === 'TimeoutError');
        if (!isLocalDeadline) throw error;
        const remainingWaitMs = pendingDeadlineAt - Date.now();
        if (remainingWaitMs <= 0) {
          localDeadlineExhausted = false;
          throw error;
        }
        if (localDeadlineRetries >= ALLOWANCE_LOCAL_DEADLINE_MAX_RETRIES) {
          localDeadlineExhausted = true;
          throw error;
        }
        const sleepMs = allowanceLocalDeadlineDelayMs(localDeadlineRetries);
        if (remainingWaitMs <= sleepMs) {
          localDeadlineExhausted = false;
          throw error;
        }
        retryLocalDelayMs = sleepMs;
      } finally {
        requestDeadline.removeEventListener('abort', onLocalAbort);
      }
      if (retryLocalDelayMs !== null) {
        localDeadlineRetries += 1;
        attemptFirstAbort = undefined;
        const waitSignal = AbortSignal.any([...(requestSignal ? [requestSignal] : []), pendingDeadline]);
        await delay(retryLocalDelayMs, undefined, { signal: waitSignal });
        if (requestSignal?.aborted || callerAborted) abortCallerCancelled();
        if (pendingDeadlineAt - Date.now() <= 0) abortLocalDeadline();
        continue;
      }
      if (retryPending) {
        const sleepMs = allowancePendingDelayMs(pendingAttempt++);
        const remainingWaitMs = pendingDeadlineAt - Date.now();
        if (remainingWaitMs <= 0 || remainingWaitMs <= sleepMs) abortLocalDeadline();
        attemptFirstAbort = undefined;
        const waitSignal = AbortSignal.any([...(requestSignal ? [requestSignal] : []), pendingDeadline]);
        await delay(sleepMs, undefined, { signal: waitSignal });
        if (requestSignal?.aborted || callerAborted) abortCallerCancelled();
      }
    }
  } catch (error) { failRequest(error, 'allowance', requestSignal, allowanceFlags()); } finally { releaseAbortListeners(); }
}

// This authenticated, host-owned route never forwards a provider response. Error
// prose/status and provider-supplied headers are not no-start evidence.
/** #1262: bounded, allowlisted classifier for a non-200 settlement response.
 * The reply shape tells us which layer answered - the gateway's own
 * {"status":"not_found"} versus some other body (proxy default page, empty,
 * non-JSON). Only the enum leaves this function; no URL, header or prose is
 * retained, so credentials and internal topology cannot reach a Job.
 * Samples a CUMULATIVE byte budget (not per chunk) under a short deadline so a
 * slow body can never delay an already-received error, and always releases the
 * stream afterwards.
 */
const SETTLEMENT_HINT_BYTES = 512;
const SETTLEMENT_HINT_DEADLINE_MS = 250;

function classifySettlementBody(text, complete) {
  // 只有「完整的、短小的 JSON」才能给出 not_found；截断或非 JSON 一律 other，
  // 避免浏览器/代理的默认页面里恰好出现同样的片段。
  if (!complete) return 'other';
  try {
    const value = JSON.parse(text);
    return value && value.status === 'not_found' ? 'not_found' : 'other';
  } catch { return 'other'; }
}

async function settlementBodyHint(response) {
  if (!response.body) return 'empty';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let complete = true;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), SETTLEMENT_HINT_DEADLINE_MS);
  });
  try {
    for (;;) {
      const step = await Promise.race([reader.read(), deadline]);
      if (step.timedOut) { complete = false; break; }
      if (step.done) break;
      const chunk = Buffer.from(step.value);
      const room = SETTLEMENT_HINT_BYTES - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size += room;
        complete = false;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } catch { complete = false; }
  finally {
    if (timer) clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return 'empty';
  return classifySettlementBody(text, complete);
}

export async function readGatewayNoStart(baseUrl, token, requestId, requestSignal) {
  const deadline = AbortSignal.timeout(15_000);
  let firstAbort;
  const onLocalAbort = () => { if (!firstAbort) firstAbort = 'local'; };
  const onCallerAbort = () => { if (!firstAbort) firstAbort = 'caller'; };
  deadline.addEventListener('abort', onLocalAbort, { once: true });
  if (requestSignal) requestSignal.addEventListener('abort', onCallerAbort, { once: true });
  // 请求方的 signal 可能长期存活：结束时必须摘掉监听器，避免重试/复用累积。
  const releaseAbortListeners = () => {
    deadline.removeEventListener('abort', onLocalAbort);
    if (requestSignal) requestSignal.removeEventListener('abort', onCallerAbort);
  };
  const signal = AbortSignal.any([...(requestSignal ? [requestSignal] : []), deadline]);
  try {
    // 预先取消：结算探测一个请求都不发。
    if (requestSignal?.aborted) {
      if (!firstAbort) firstAbort = 'caller';
      const cancelled = new Error('PI_MAIN_BUDGET_SETTLEMENT_ABORTED');
      cancelled.name = 'AbortError';
      throw cancelled;
    }
    const response = await fetch(endpoint(baseUrl) + '/_settlement/' + requestId, {
      headers: { authorization: 'Bearer ' + token }, redirect: 'manual', signal,
    });
    if (response.status !== 200) {
      // #1262: only a 404 is ambiguous between the gateway and an intermediary.
      // Other statuses keep their existing diagnostic shape exactly, but must
      // still release the body so a cleanup failure can never mask the status.
      if (response.status !== 404) {
        await response.body?.cancel().catch(() => undefined);
        throw { status: response.status };
      }
      // #1262: 404 既可能是 Scheduler 的 not_found，也可能是代理/路由的默认 404 页，
      // 两者都无法证明「这次请求没有落地」，所以按「没有证据」处理：既不重试，
      // 也不把 404 变成任务终态错误（原 SDK 失败继续作为终态诊断）。
      await settlementBodyHint(response).catch(() => undefined);
      return false;
    }
    const chunks = []; let size = 0;
    if (response.body) for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) { await response.body.cancel().catch(() => {}); throw new RangeError(); }
      chunks.push(chunk);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
      // #1262: 200 但正文不可解析时保留已收到的 HTTP 状态，来源仍按先触发的信号判定。
      const rejection = new Error('PI_MAIN_BUDGET_SETTLEMENT_INVALID');
      rejection.status = response.status;
      const detail = requestDiagnostic(rejection, 'settlement', signal, undefined, { firstAbort });
      hostFailures.set(rejection, 'PI_MAIN_BUDGET_SETTLEMENT_INVALID; diagnostic=' + JSON.stringify(detail));
      throw rejection;
    }
    return value?.status === 'not_started' && value.reason === 'gateway_transient';
  } catch (error) { failRequest(error, 'settlement', requestSignal, { firstAbort }); } finally { releaseAbortListeners(); }
}

/** SDK inputs only: no onPayload callback, fetch interception or serialized body editing. */
export function preparePiMainSdkRequest(model, options, allowance) {
  if (!SUPPORTED.has(model.api)) fail('PI_MAIN_BUDGET_PROTOCOL_UNSUPPORTED');
  if (!allowance.policy_required) return { model, options };
  const remaining = allowance.remaining_tokens;
  if (remaining === 0) fail('PI_MAIN_BUDGET_EXHAUSTED');
  const requested = options?.maxTokens ?? model.maxTokens;
  if (!Number.isSafeInteger(requested) || requested <= 0 || !Number.isSafeInteger(model.maxTokens) || model.maxTokens <= 0) fail('PI_MAIN_BUDGET_OUTPUT_INVALID');
  const limit = Math.min(requested, model.maxTokens, remaining ?? Infinity);
  assertPiAnthropicThinkingBudget(model, options, limit);
  if (model.api === 'openai-responses' && (limit < 16 || model.compat?.supportsMaxOutputTokens === false)) fail('PI_MAIN_BUDGET_PROTOCOL_LIMIT');
  if (model.api === 'openai-completions' && model.compat?.supportsUsageInStreaming === false) fail('PI_MAIN_BUDGET_STREAM_USAGE_UNSUPPORTED');
  // These optional SDK sampling maps are merged after maxTokens by the pinned SDK.
  // Conflicting overrides require an explicit configuration change, never body rewriting.
  const sampling = [model.samplingParams, options?.samplingParams, ...Object.values(model.samplingParamsByThinkingLevel ?? {})];
  for (const params of sampling) if (params && ['max_tokens','max_completion_tokens','max_output_tokens','stream_options','n','best_of']
    .some(key => Object.prototype.hasOwnProperty.call(params,key))) fail('PI_MAIN_BUDGET_SAMPLING_CONFLICT');
  const selected = { ...model, maxTokens: limit };
  if (model.api === 'openai-completions') selected.compat = { ...model.compat, supportsUsageInStreaming: true };
  return { model: selected, options: { ...options, maxTokens: limit, maxRetries: 0 } };
}


export function createPiMainRequestBudgetExtension(env = process.env, delegate = sdkStreamSimple) {
  // #1476：次数只从唯一配置读；SDK 自身的重试保持关闭，让每次尝试都重新走 /_allowance 计费。
  const maxAttempts = Math.max(1, readModelRetryPolicy(env).maxAttempts);
  const gateway = endpoint(env.DEEPSONAR_REQUEST_POLICY_UPSTREAM);
  const token = readPrivateCredential(env.DEEPSONAR_GATEWAY_TOKEN_FILE);
  if (typeof token !== 'string' || !token) fail('PI_MAIN_BUDGET_TOKEN_MISSING');
  const secrets = [token, readPrivateCredential(env.DEEPSONAR_CONTROL_TOKEN_FILE, true)]
    .filter(value => typeof value === 'string' && value.length > 0);
  return function install(pi) {
    let identity;
    let registered;
    pi.on('session_start', (_event, ctx) => {
      const model = ctx.model;
      if (!model || model.provider === OM_PROVIDER || !SUPPORTED.has(model.api)) fail('PI_MAIN_BUDGET_PROTOCOL_UNSUPPORTED');
      const next = { provider: model.provider, id: model.id, api: model.api, baseUrl: endpoint(model.baseUrl) };
      if (identity && JSON.stringify(identity) !== JSON.stringify(next)) fail('PI_MAIN_BUDGET_MODEL_CHANGED');
      identity = next;
      const previous = ctx.modelRegistry.getRegisteredProviderConfig?.(identity.provider);
      if (previous?.streamSimple && previous.streamSimple !== registered) fail('PI_MAIN_BUDGET_PROVIDER_CONFLICT');
      registered ??= (requestedModel, context, options) => {
        const output = createAssistantMessageEventStream();
        void (async () => {
          let stage = 'prepare';
          // #1228: prepare 窗口里有多个检查点，用 phase 区分到底是哪一步失败。
          let phase = 'identity';
          const failureEvent = error => ({ type: 'error', reason: 'error', error: {
            role: 'assistant', content: [], api: requestedModel.api, provider: requestedModel.provider, model: requestedModel.id,
            usage: { input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0} },
            stopReason:'error', errorMessage:requestFailureMessage(error, stage, options?.signal, phase), timestamp:Date.now(),
          } });
          try {
            if (requestedModel.provider !== identity.provider || requestedModel.id !== identity.id
              || requestedModel.api !== identity.api || endpoint(requestedModel.baseUrl) !== identity.baseUrl) fail('PI_MAIN_BUDGET_MODEL_CHANGED');
            if (options?.apiKey !== undefined && options.apiKey !== token) fail('PI_MAIN_BUDGET_AUTH_MISMATCH');
            const requestSecrets = [...secrets];
            // OM credentials are stored in Pi auth.json, not inherited env.
            // Resolve through the existing registry before projecting any input.
            const omModel = ctx.modelRegistry.getAll().find(entry => entry.provider === OM_PROVIDER);
            if (omModel) {
              phase = 'om-auth';
              const auth = await ctx.modelRegistry.getApiKeyAndHeaders(omModel);
              if (auth?.ok !== true || typeof auth.apiKey !== 'string' || !auth.apiKey) fail('PI_MAIN_BUDGET_OM_AUTH_INVALID');
              requestSecrets.push(auth.apiKey);
            }
            const safeContext = redactPiContextSecrets(context, requestSecrets);
            let retryOf;
            // Local loop bound is not a grant: admission enforces the original
            // frozen Job-wide cap across requests, tokens and Attempts.
            // #1476：重试次数来自 DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS（默认 30，含第一次）。
            for (let retries = 0; retries < maxAttempts; retries++) {
              stage = 'allowance';
              const jobDeadlineMs = readJobDeadlineMs(env);
              const pendingTimeoutMs = jobDeadlineMs === null
                ? ALLOWANCE_PENDING_TIMEOUT_MS
                : Math.min(ALLOWANCE_PENDING_TIMEOUT_MS, jobDeadlineMs - Date.now());
              const allowance = await readMainAllowance(gateway, token, options?.signal, pendingTimeoutMs);
              stage = 'prepare';
              phase = 'prepare';
              const prepared = preparePiMainSdkRequest(requestedModel, options, allowance);
              if (allowance.policy_required && requestedModel.api === 'anthropic-messages' && requestedModel.reasoning && options?.reasoning
                && requestedModel.compat?.forceAdaptiveThinking !== true && requestedModel.compat?.supportsMidConvoEffort !== true) {
                phase = 'clamp-load';
                try {
                  contextClamp ??= loadPiContextClamp();
                  const clamp = await contextClamp;
                  phase = 'clamp-call';
                  const clamped = clamp(prepared.model, safeContext, prepared.options.maxTokens);
                  phase = 'thinking';
                  assertPiAnthropicThinkingBudget(prepared.model, prepared.options, clamped);
                } catch (error) {
                  // #1228 / #1609: 内层已标宿主码（如 PI_MAIN_BUDGET_THINKING_MINIMUM、
                  // PI_MAIN_BUDGET_CLAMP_NO_CANDIDATE）原样透传；其余异常用宿主码包装
                  // 同一白名单诊断投影，确保 PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED 进入序列化
                  // errorMessage（只读/冻结对象同样生效），且不扩大日志错误内容。
                  if (error && typeof error === 'object' && hostFailures.has(error)) throw error;
                  if (error && typeof error === 'object') {
                    const detail = requestDiagnostic(error, stage, options?.signal, phase);
                    hostFailures.set(error, 'PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED; diagnostic=' + JSON.stringify(detail));
                    throw error;
                  }
                  fail('PI_MAIN_BUDGET_CLAMP_BLOCK_FAILED');
                }
              }
              phase = 'headers';
              const requestId = randomUUID();
              const headers = Object.fromEntries(Object.entries(prepared.options?.headers ?? {})
                .filter(([name]) => !['x-deepsonar-request-id','x-deepsonar-retry-of'].includes(name.toLowerCase())));
              headers['x-deepsonar-request-id'] = requestId;
              if (retryOf) headers['x-deepsonar-retry-of'] = retryOf;
              let failure, pendingStart, thrownDiagnostic, visible = false;
              phase = 'delegate';
              stage = 'sdk';
              try {
                options?.signal?.throwIfAborted();
                for await (const event of delegate(prepared.model, safeContext,
                  { ...prepared.options, headers, maxRetries: 0, apiKey: token })) {
                  if (event.type === 'error') {
                    if (event.error?.content?.length) visible = true;
                    if (failure) {
                      if (pendingStart) { output.push(pendingStart); pendingStart = undefined; }
                      visible = true; output.push(failure);
                    }
                    failure = event; continue;
                  }
                  if (event.type === 'start' && !visible && !failure && !pendingStart && !event.partial?.content?.length) {
                    pendingStart = event; continue;
                  }
                  if (pendingStart) { output.push(pendingStart); pendingStart = undefined; }
                  if (failure) { output.push(failure); failure = undefined; visible = true; }
                  if (event.type !== 'start' || event.partial?.content?.length) visible = true;
                  output.push(event);
                }
              } catch (error) {
                // Throws join the same visibility/settlement loop as SDK error events.
                // A prior failure is already observable and cannot be replayed.
                if (failure) {
                  if (pendingStart) { output.push(pendingStart); pendingStart = undefined; }
                  output.push(failure); visible = true;
                }
                thrownDiagnostic = requestDiagnostic(error, 'sdk', options?.signal);
                failure = failureEvent(error);
              }
              if (!failure) { if (pendingStart) output.push(pendingStart); break; }
              if (visible || retries >= maxAttempts - 1 || options?.signal?.aborted
                || thrownDiagnostic && thrownDiagnostic.category !== 'transient_retryable'
                || failure.reason === 'aborted' || failure.error?.stopReason === 'aborted'
                || permanentRequestDiagnostic(requestDiagnostic(failure.error, 'sdk', options?.signal), options?.signal)
                || !await readGatewayNoStart(gateway, token, requestId, options?.signal)) {
                if (pendingStart) output.push(pendingStart);
                output.push(failure); break;
              }
              // #1476：剩下的时间不够这次退避就停手——不等待、不再申请额度、不发下一次。
              const waitMs = modelRetryDelayMs(retries);
              const deadlineMs = readJobDeadlineMs(env);
              if (deadlineMs !== null && deadlineMs - Date.now() <= waitMs) {
                if (pendingStart) output.push(pendingStart);
                output.push(failure); break;
              }
              // Do not publish a second message_start for a generation that never ran.
              retryOf = requestId;
              await delay(waitMs, undefined, { signal: options?.signal });
              // 等待醒来后若已到达/超过绝对截止时间，立即按原失败结束，不再进入下一轮 _allowance。
              if (deadlineMs !== null && Date.now() >= deadlineMs) {
                if (pendingStart) output.push(pendingStart);
                output.push(failure); break;
              }
            }
          } catch (error) {
            output.push(failureEvent(error));
          } finally { output.end(); }
        })();
        return output;
      };
      // Public per-provider override. Existing catalog/auth/headers remain on this
      // provider; OM has its own provider and never enters this main-workload wrapper.
      pi.registerProvider(identity.provider, { api: identity.api, streamSimple: registered });
    });
  };
}
// Pi-only context projection stays outside the prefix reused by the DSH installer.
${redactPiContextSecrets.toString()}

export default function mainRequestBudget(pi) { return createPiMainRequestBudgetExtension()(pi); }
`;

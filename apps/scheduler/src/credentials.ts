import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { parseCredentialMasterKey, decryptCredentialWithKey } from "./credential-crypto.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  CONTEXT_WINDOW_TOKENS_MAX,
  CONTEXT_WINDOW_TOKENS_MIN,
  LEFTOVER_AGENT_CLIS,
  isCurrentAgentCli,
  isReasoningValue,
  rejectNonCurrentAgentCli,
  ModelDescriptor,
  type CurrentAgentCli,
} from "@deepsonar/shared-types";
import { config } from "./config.js";

/**
 * Provider Credential 加密（§6.2 存储要求）：
 * - AES-256-GCM；nonce 每次随机；密文/nonce/tag base64 落库
 * - 主密钥 32 字节，来自 DEEPSONAR_MASTER_KEY_FILE（优先）或 DEEPSONAR_MASTER_KEY（hex/base64）
 * - 明文永不进日志/快照/API 响应；fingerprint=sha256(明文)[:16] 只做识别
 * - 未配置主密钥时：加解密直接报错（加密功能不可用），不影响其余系统
 */

let cachedKey: Buffer | null | undefined;

function masterKey(): Buffer {
  if (cachedKey !== undefined) {
    if (!cachedKey) throw new Error("未配置主密钥（DEEPSONAR_MASTER_KEY_FILE），凭据功能不可用");
    return cachedKey;
  }
  let raw = "";
  if (config.credentials.masterKeyFile) {
    // 相对路径按 .env 同款候选解析（cwd 或仓库根）
    const p = config.credentials.masterKeyFile;
    const file = path.isAbsolute(p)
      ? p
      : [path.resolve(process.cwd(), p), path.resolve(process.cwd(), "../..", p)].find(existsSync);
    if (!file) throw new Error(`主密钥文件不存在: ${p}`);
    raw = readFileSync(file, "utf8").trim();
  } else if (config.credentials.masterKey) {
    raw = config.credentials.masterKey.trim();
  }
  if (!raw) {
    cachedKey = null;
    throw new Error("未配置主密钥（DEEPSONAR_MASTER_KEY_FILE），凭据功能不可用");
  }
  let buf: Buffer;
  try {buf = parseCredentialMasterKey(raw);} catch {throw new Error("主密钥必须是 32 字节（64 hex 或 base64）");}
  cachedKey = buf;
  return buf;
}

export interface Encrypted {
  ciphertext: string;
  nonce: string;
  auth_tag: string;
}

export function encryptSecret(plaintext: string): Encrypted {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), nonce);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: ct.toString("base64"),
    nonce: nonce.toString("base64"),
    auth_tag: cipher.getAuthTag().toString("base64"),
  };
}

export function decryptSecret(e: Pick<Encrypted, "ciphertext" | "nonce" | "auth_tag">): string {
  return decryptCredentialWithKey(masterKey(), e);
}

export function fingerprintOf(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex").slice(0, 16);
}

export function last4Of(plaintext: string): string {
  return plaintext.slice(-4);
}

/**
 * Credential metadata is public by design, but it is not an arbitrary JSON
 * extension point.  Keep this allowlist in the scheduler so API, transfer and
 * runtime consumers all apply the same projection.  Values are deliberately
 * validated by type/length/control characters only; model identifiers and
 * registry account names are user data and must not be filtered by token-like
 * heuristics.
 */
export type CredentialKind = "llm_provider" | "git" | "oci_registry";
export type CredentialMetadataMode = "reject" | "drop";

export const CREDENTIAL_MODEL_CATALOG_MAX = 200;
export const CREDENTIAL_MODEL_ID_MAX_LENGTH = 200;
export const CREDENTIAL_METADATA_STRING_MAX_LENGTH = 500;

const SECRET_LIKE_METADATA_KEY = /(password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|access[_-]?key|credential|bearer)/i;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const LLM_METADATA_KEYS = new Set([
  "base_url",
  "model_concurrency",
  "max_concurrent",
  "model_selection_mode",
  "enabled_models",
  "default_model",
  "gateway_vendor",
  "gateway_version",
  "wire_protocol",
  "reasoning",
  "context_window_tokens",
]);
const LLM_METADATA_KEYS_NO_BASE_URL = new Set([
  "model_concurrency",
  "max_concurrent",
  "model_selection_mode",
  "enabled_models",
  "default_model",
  "wire_protocol",
  "reasoning",
  "context_window_tokens",
]);
const MODEL_SELECTION_MODES = new Set(["all_discovered", "allowlist"]);
const GATEWAY_VENDORS = new Set(["magpie", "generic"]);
const WIRE_PROTOCOL_PREFERENCES = new Set(["openai-responses", "openai-completions", "anthropic-messages"]);
const OCI_METADATA_KEYS = new Set(["registry", "username"]);

export class CredentialMetadataError extends Error {
  constructor(message: string, public readonly key?: string) {
    super(message);
    this.name = "CredentialMetadataError";
  }
}

/** Provider failures are intentionally generic: provider is user-controlled
 * input and must not be copied into API error text or error metadata. */
export const UNKNOWN_PROVIDER_ERROR = "未知 provider（固定映射表外的 provider 不允许登记）";

/** Scheduler-owned Provider catalog. Keep capability flags beside the runtime
 * mapping so API/UI choices cannot drift from credential-test behavior. */
export const PROVIDER_CATALOG = [
  { provider: "gateway", label: "统一网关（Magpie / 多协议）", kind: "llm_provider", auth_methods: ["api_key"], compatible_agent_cli: ["pi", "dsh"], supports_base_url: true },
  { provider: "anthropic", label: "Anthropic Messages", kind: "llm_provider", auth_methods: ["api_key"], compatible_agent_cli: ["pi", "dsh"], supports_base_url: true },
  { provider: "openai", label: "OpenAI-compatible", kind: "llm_provider", auth_methods: ["api_key"], compatible_agent_cli: ["pi", "dsh"], supports_base_url: true },
  { provider: "git", label: "Git repository", kind: "git", auth_methods: ["api_key"], compatible_agent_cli: [], supports_base_url: false },
  { provider: "docker", label: "OCI Registry", kind: "oci_registry", auth_methods: ["api_key"], compatible_agent_cli: [], supports_base_url: false },
] as const;

export function compatibleAgentClisForCredential(
  provider: string,
  credentialAgentCli: string | null | undefined,
): CurrentAgentCli[] {
  const entry = providerCatalogEntry("llm_provider", provider);
  if (!entry) return [];
  const supported = entry.compatible_agent_cli.filter(isCurrentAgentCli);
  const pinned = typeof credentialAgentCli === "string" ? credentialAgentCli.trim() : "";
  if (!pinned) return supported;
  return isCurrentAgentCli(pinned) && supported.includes(pinned) ? [pinned] : [];
}

export function providerCatalogEntry(kind: string, provider: string): (typeof PROVIDER_CATALOG)[number] | null {
  return PROVIDER_CATALOG.find((entry) => entry.kind === kind && entry.provider === provider) ?? null;
}

export function providerSupportsBaseUrl(kind: string, provider: string): boolean {
  return providerCatalogEntry(kind, provider)?.supports_base_url === true;
}

/** Public metadata keys supported for a Credential kind/provider pair. */
export function credentialMetadataKeys(kind: string, provider: string): ReadonlySet<string> {
  if (kind === "llm_provider" && providerCatalogEntry(kind, provider)) {
    return providerSupportsBaseUrl(kind, provider) ? LLM_METADATA_KEYS : LLM_METADATA_KEYS_NO_BASE_URL;
  }
  if (kind === "oci_registry") return OCI_METADATA_KEYS;
  // Git credentials currently carry no provider-specific public fields.
  // Keeping the set explicit means future fields must be reviewed here first.
  return new Set<string>();
}

/** Provider/kind pairs accepted by Credential routes. */
export function isProviderAllowedForKind(kind: string, provider: string): boolean {
  if (kind === "llm_provider") return providerCatalogEntry(kind, provider) !== null;
  if (kind === "git") return provider === "git";
  // OCI provider is the registry host itself and is checked against the
  // configured registry allowlist by the route.
  return kind === "oci_registry";
}

function metadataRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CredentialMetadataError("metadata 必须是对象");
  }
  return input as Record<string, unknown>;
}

function cleanMetadataString(value: unknown, key: string, maxLength = CREDENTIAL_METADATA_STRING_MAX_LENGTH): string {
  if (typeof value !== "string") throw new CredentialMetadataError(`metadata.${key} 必须是字符串`, key);
  const result = value.trim();
  if (!result) throw new CredentialMetadataError(`metadata.${key} 不能为空`, key);
  if (result.length > maxLength) throw new CredentialMetadataError(`metadata.${key} 超过长度限制`, key);
  if (CONTROL_CHARACTER.test(result)) throw new CredentialMetadataError(`metadata.${key} 含控制字符`, key);
  return result;
}

function normalizeBaseUrl(value: unknown): string {
  const raw = cleanMetadataString(value, "base_url");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CredentialMetadataError("metadata.base_url 必须是有效 URL", "base_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CredentialMetadataError("metadata.base_url 只允许 http/https", "base_url");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CredentialMetadataError("metadata.base_url 不得包含 userinfo、query 或 fragment", "base_url");
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  // URL#origin/host is normalized by the WHATWG parser and contains no query
  // or credentials.  Preserve a provider path (for example /coding/v1).
  return `${parsed.origin}${pathname}`;
}

function normalizeConcurrency(value: unknown, key: string, mode: CredentialMetadataMode): number {
  if (mode === "reject" && typeof value !== "number") {
    throw new CredentialMetadataError(`metadata.${key} 必须是 JSON number`, key);
  }
  if (typeof value !== "number") {
    throw new CredentialMetadataError(`metadata.${key} 必须是 JSON number`, key);
  }
  const number = value;
  if (!Number.isInteger(number) || number < 0 || number > 1000) {
    throw new CredentialMetadataError(`metadata.${key} 必须是 0..1000 的整数`, key);
  }
  return number;
}

/**
 * Normalize new/API metadata (`mode=reject`) or project old rows/transfers
 * (`mode=drop`).  Drop mode is intentionally lossy: unknown or malformed
 * legacy values are removed rather than copied to another plaintext field.
 */
export function sanitizeCredentialMetadata(
  input: unknown,
  options: { kind: string; provider: string; mode?: CredentialMetadataMode },
): Record<string, unknown> {
  const mode = options.mode ?? "reject";
  const record = metadataRecord(input);
  const allowed = credentialMetadataKeys(options.kind, options.provider);
  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (SECRET_LIKE_METADATA_KEY.test(key) || !allowed.has(key)) {
      if (mode === "reject") {
        // Do not echo attacker-controlled key text in an API error: callers
        // should learn only that the server-owned allowlist was violated.
        throw new CredentialMetadataError("metadata key 不在服务器允许列表");
      }
      continue;
    }
    try {
      if (key === "base_url") {
        output.base_url = normalizeBaseUrl(value);
      } else if (key === "max_concurrent") {
        if (value !== null && value !== "") {
          try {
            output.max_concurrent = normalizeConcurrency(value, key, mode);
          } catch (error) {
            if (mode === "reject") throw error;
            // Drop malformed legacy values without coercing strings/booleans.
          }
        }
      } else if (key === "model_concurrency") {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new CredentialMetadataError("metadata.model_concurrency 必须是对象", key);
        }
        const configured = value as Record<string, unknown>;
        if (Object.keys(configured).length > CREDENTIAL_MODEL_CATALOG_MAX) {
          throw new CredentialMetadataError("metadata.model_concurrency 数量超限", key);
        }
        const normalized: Record<string, number> = {};
        for (const [model, limit] of Object.entries(configured)) {
          try {
            const normalizedModel = cleanMetadataString(model, "model_concurrency", CREDENTIAL_MODEL_ID_MAX_LENGTH);
            normalized[normalizedModel] = normalizeConcurrency(limit, "model_concurrency", mode);
          } catch (error) {
            if (mode === "reject") throw error;
            // Drop only the malformed legacy entry, retaining valid limits.
          }
        }
        if (mode === "reject" || Object.keys(normalized).length > 0) {
          output.model_concurrency = normalized;
        }
      } else if (key === "model_selection_mode") {
        const selectedMode = cleanMetadataString(value, key, 32);
        if (!MODEL_SELECTION_MODES.has(selectedMode)) {
          throw new CredentialMetadataError("metadata.model_selection_mode 必须是 all_discovered 或 allowlist", key);
        }
        output.model_selection_mode = selectedMode;
      } else if (key === "enabled_models") {
        if (!Array.isArray(value)) {
          throw new CredentialMetadataError("metadata.enabled_models 必须是字符串数组", key);
        }
        if (value.length > CREDENTIAL_MODEL_CATALOG_MAX) {
          throw new CredentialMetadataError("metadata.enabled_models 数量超限", key);
        }
        const normalized: string[] = [];
        for (const item of value) {
          try {
            const id = cleanMetadataString(item, "enabled_models", CREDENTIAL_MODEL_ID_MAX_LENGTH);
            if (!normalized.includes(id)) normalized.push(id);
          } catch (error) {
            if (mode === "reject") throw error;
          }
        }
        output.enabled_models = normalized;
      } else if (key === "default_model") {
        if (value !== null && value !== "") {
          output.default_model = cleanMetadataString(value, key, CREDENTIAL_MODEL_ID_MAX_LENGTH);
        }
      } else if (key === "gateway_vendor") {
        if (value !== null && value !== "") {
          const vendor = cleanMetadataString(value, key, 32).toLowerCase();
          if (!GATEWAY_VENDORS.has(vendor)) {
            throw new CredentialMetadataError("metadata.gateway_vendor 必须是 magpie 或 generic", key);
          }
          output.gateway_vendor = vendor;
        }
      } else if (key === "gateway_version") {
        if (value !== null && value !== "") {
          const version = cleanMetadataString(value, key, 64);
          if (!/^[A-Za-z0-9._+-]{1,64}$/u.test(version)) {
            throw new CredentialMetadataError("metadata.gateway_version 格式非法", key);
          }
          output.gateway_version = version;
        }
      } else if (key === "wire_protocol") {
        if (value !== null && value !== "") {
          const protocol = cleanMetadataString(value, key, 40);
          if (!WIRE_PROTOCOL_PREFERENCES.has(protocol)) {
            throw new CredentialMetadataError("metadata.wire_protocol 不受支持", key);
          }
          output.wire_protocol = protocol;
        }
      } else if (key === "reasoning") {
        if (value !== null && value !== "") {
          const effort = cleanMetadataString(value, key, 64);
          if (!isReasoningValue(effort)) {
            throw new CredentialMetadataError("metadata.reasoning 格式非法", key);
          }
          output.reasoning = effort;
        }
      } else if (key === "context_window_tokens") {
        if (value !== null && value !== "") {
          if (typeof value !== "number" || !Number.isSafeInteger(value)
            || value < CONTEXT_WINDOW_TOKENS_MIN || value > CONTEXT_WINDOW_TOKENS_MAX) {
            throw new CredentialMetadataError(
              `metadata.context_window_tokens 必须是 ${CONTEXT_WINDOW_TOKENS_MIN}..${CONTEXT_WINDOW_TOKENS_MAX} 的整数`,
              key,
            );
          }
          output.context_window_tokens = value;
        }
      } else if (key === "registry") {
        const registry = cleanMetadataString(value, key).toLowerCase();
        if (registry.includes("://") || registry.includes("@") || registry.includes("?") || registry.includes("#")) {
          throw new CredentialMetadataError("metadata.registry 不得包含 scheme、userinfo、query 或 fragment", key);
        }
        if (!/^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9._-]+)*$/iu.test(registry)) {
          throw new CredentialMetadataError("metadata.registry 格式非法", key);
        }
        output.registry = registry.replace(/\/+$/u, "");
      } else if (key === "username") {
        output.username = cleanMetadataString(value, key, 200);
      }
    } catch (error) {
      if (mode === "reject") throw error;
      // Existing rows are sanitized by dropping malformed fields, never by
      // preserving their original value.
    }
  }

  return output;
}

/** Safe projection for DB rows/transfers; never throws for legacy garbage. */
export function projectCredentialMetadata(kind: string, provider: string, input: unknown): Record<string, unknown> {
  try {
    return sanitizeCredentialMetadata(input ?? {}, { kind, provider, mode: "drop" });
  } catch {
    return {};
  }
}

/** Bound and normalize model IDs persisted from a Provider response. */
const LEFTOVER_AGENT_CLI_SET: ReadonlySet<string> = new Set(LEFTOVER_AGENT_CLIS);

/**
 * Persisted-cache read boundary only (#1598): strip retired historical CLIs
 * (`claude-code` / `codex` / `open-code`) from cached ModelDescriptor objects.
 * Mixed entries retain remaining supported CLIs; retired-only entries become `[]`
 * (never broadened to "any CLI"); unknown non-retired strings stay untouched so
 * strict Zod parsing still rejects malformed entries.
 */
export function normalizePersistedModelDescriptorRow(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.compatible_agent_clis)) return value;
  let changed = false;
  const filtered: unknown[] = [];
  for (const entry of record.compatible_agent_clis) {
    if (typeof entry === "string" && LEFTOVER_AGENT_CLI_SET.has(entry)) {
      changed = true;
      continue;
    }
    if (!filtered.includes(entry)) filtered.push(entry);
    else changed = true;
  }
  return changed ? { ...record, compatible_agent_clis: filtered } : value;
}

export function normalizeModelCatalog(
  input: unknown,
  options?: { agentCli?: CurrentAgentCli | null },
): string[] {
  if (!Array.isArray(input)) return [];
  const targetCli = options?.agentCli ?? null;
  const output: string[] = [];
  for (const value of input) {
    const normalized = typeof value === "string" ? null : normalizePersistedModelDescriptorRow(value);
    const descriptor = normalized === null ? null : ModelDescriptor.safeParse(normalized);
    const id = typeof value === "string"
      ? value
      : descriptor?.success
        && descriptor.data.compatible_agent_clis.length > 0
        && (!targetCli || descriptor.data.compatible_agent_clis.includes(targetCli))
        ? descriptor.data.model_id
        : null;
    if (id === null) continue;
    const model = id.trim();
    if (!model || model.length > CREDENTIAL_MODEL_ID_MAX_LENGTH || CONTROL_CHARACTER.test(model)) continue;
    if (!output.includes(model)) output.push(model);
    if (output.length >= CREDENTIAL_MODEL_CATALOG_MAX) break;
  }
  return output.sort((left, right) => left.localeCompare(right));
}

export type CredentialHealthStatus = "unknown" | "ok" | "error";
/**
 * 与 database/schema.sql `credentials_health_error_category_check` 同一集合。
 * `model_unavailable`：凭据可用但当前模型无权限 / 不在目录；`quota_exhausted`：额度或预算耗尽（#748）。
 */
export const CREDENTIAL_HEALTH_ERROR_CATEGORIES = [
  "configuration",
  "authentication",
  "authorization",
  "model_unavailable",
  "quota_exhausted",
  "rate_limited",
  "timeout",
  "network",
  "upstream",
  "invalid_response",
  "unknown",
] as const;
export type CredentialHealthErrorCategory = typeof CREDENTIAL_HEALTH_ERROR_CATEGORIES[number];

/**
 * Scheduler-owned model catalog capability (CC Switch style probe).
 * Probe failure soft-degrades to an empty catalog and must not block credential
 * or RoleConfig saves. When the catalog is non-empty, Job snapshot freeze
 * fail-closed-checks the resolved model unless allow_model_catalog_passthrough /
 * DEEPSONAR_ALLOW_MODEL_CATALOG_PASSTHROUGH (#570).
 */
export type CredentialModelCatalogCapability = "required" | "unsupported";

const MODEL_CATALOG_CAPABILITY: Record<string, CredentialModelCatalogCapability> = {
  gateway: "required",
  anthropic: "required",
  openai: "required",
};

export function credentialModelCatalogCapability(kind: string, provider: string): CredentialModelCatalogCapability {
  if (kind !== "llm_provider") return "unsupported";
  return MODEL_CATALOG_CAPABILITY[provider] ?? "unsupported";
}

export interface CredentialConcurrencyPolicy {
  /** Credential 下所有模型共享的总并发；null 表示不单独限制。 */
  maxConcurrent: number | null;
  /** Credential 内单个已启用模型的并发；缺省模型按 1 处理。 */
  modelConcurrency: Record<string, number>;
}

function concurrencyLimit(value: unknown): number | null {
  if (typeof value !== "number") return null;
  const n = value;
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : null;
}

/** Credential 运行配额。逐模型上限只认显式 model_concurrency，不再由模型白名单派生。 */
export function credentialConcurrencyPolicy(metadata: unknown): CredentialConcurrencyPolicy {
  const meta = (metadata ?? {}) as Record<string, unknown>;
  const rawModels = meta.model_concurrency;
  const configured = rawModels && typeof rawModels === "object" && !Array.isArray(rawModels)
    ? rawModels as Record<string, unknown>
    : {};
  const modelConcurrency: Record<string, number> = {};
  for (const [model, limit] of Object.entries(configured)) {
    const n = concurrencyLimit(limit);
    if (n !== null) modelConcurrency[model] = n;
  }
  return {
    maxConcurrent: concurrencyLimit(meta.max_concurrent),
    modelConcurrency,
  };
}

/** Shared normalization for the global Provider quota map, including explicit zero. */
export function providerConcurrencyLimits(value: unknown, fallback: Record<string, number>): Record<string, number> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback;
  const limits: Record<string, number> = {};
  for (const [provider, limit] of Object.entries(value as Record<string, unknown>)) {
    if (!isProviderKnown(provider) || typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit > 1000) return fallback;
    limits[provider] = limit;
  }
  return limits;
}

/**
 * 固定 Provider → 环境变量映射（§6.2：用户不能自由填写变量名，取代 env_keys）。
 * 值来自 Credential 解密结果；base_url 等非密钥项走 public_metadata_json。
 */
export const PROVIDER_ENV_MAP: Record<string, { secretKeys: string[]; baseUrlKey?: string; defaultBaseUrl?: string }> = {
  gateway: {
    secretKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY"],
    baseUrlKey: "ANTHROPIC_BASE_URL",
  },
  anthropic: {
    secretKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    baseUrlKey: "ANTHROPIC_BASE_URL",
    defaultBaseUrl: "https://api.anthropic.com",
  },
  openai: { secretKeys: ["OPENAI_API_KEY"], baseUrlKey: "OPENAI_BASE_URL", defaultBaseUrl: "https://api.openai.com" },
  git: { secretKeys: ["GIT_TOKEN"] },
};

export function isProviderKnown(provider: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROVIDER_ENV_MAP, provider);
}

export const UNKNOWN_PROVIDER_SENTINEL = "unknown";

export interface CredentialProviderProjection {
  provider: string;
  provider_valid: boolean;
}

/**
 * Project only the provider errors emitted by older Scheduler versions.  A
 * persisted Job error is otherwise user/target data and must be returned
 * verbatim; broad token/provider replacement would destroy useful evidence.
 *
 * These templates are the exact server-owned messages that used to interpolate
 * an unknown provider before the public provider projection was introduced.
 */
export function projectCredentialProviderError(value: unknown): unknown {
  if (typeof value !== "string" || value === UNKNOWN_PROVIDER_ERROR) return value;

  const unknownProvider = (provider: string): boolean => !isProviderKnown(provider.trim());
  const unknownProviderMessage = /^未知 Credential provider: ([^\r\n]+)$/u.exec(value);
  if (unknownProviderMessage && unknownProvider(unknownProviderMessage[1])) return UNKNOWN_PROVIDER_ERROR;

  const legacyProviderMessage = /^未知 provider: ([^\r\n]+)$/u.exec(value);
  if (legacyProviderMessage && unknownProvider(legacyProviderMessage[1])) return UNKNOWN_PROVIDER_ERROR;

  const staleSnapshotMessage = /^Credential provider 已从 ([^\r\n]+) 变更为 ([^\r\n]+)，Job 快照已过期，请刷新 pending Job 或 retry$/u.exec(value);
  if (staleSnapshotMessage && (unknownProvider(staleSnapshotMessage[1]) || unknownProvider(staleSnapshotMessage[2]))) {
    return UNKNOWN_PROVIDER_ERROR;
  }

  const incompatibleCliMessage = /^agent_cli claude-code 仅兼容 (?:gateway\/)?anthropic，不能使用 provider ([^\r\n]+)$/u.exec(value);
  if (incompatibleCliMessage && unknownProvider(incompatibleCliMessage[1])) return UNKNOWN_PROVIDER_ERROR;

  return value;
}

/** Project the Scheduler-owned runtime evidence nested in a Job payload. */
export function projectJobPayload(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const payload = { ...(value as Record<string, unknown>) };
  const evidence = payload.runtime_evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return payload;

  const runtimeEvidence = { ...(evidence as Record<string, unknown>) };
  const rawProvider = runtimeEvidence.credential_provider;
  if (rawProvider !== null && rawProvider !== undefined && rawProvider !== "") {
    const projection = projectCredentialProvider("llm_provider", rawProvider);
    runtimeEvidence.credential_provider = projection.provider;
    runtimeEvidence.credential_provider_valid = projection.provider_valid;
  }
  payload.runtime_evidence = runtimeEvidence;
  return payload;
}

/** Project only the top-level Scheduler-owned provider field in an event. */
export function projectJobEventPayload(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const payload = { ...(value as Record<string, unknown>) };
  const rawProvider = payload.credential_provider;
  if (rawProvider !== null && rawProvider !== undefined && rawProvider !== "") {
    const projection = projectCredentialProvider("llm_provider", rawProvider);
    payload.credential_provider = projection.provider;
    payload.credential_provider_valid = projection.provider_valid;
  }
  return payload;
}

/**
 * Project a persisted provider into an outward/runtime-safe value.  Fixed
 * kinds use the scheduler-owned provider map.  OCI credentials intentionally
 * use a registry host, so only an exact host in the configured registry
 * allowlist is considered safe to expose.  Legacy/unknown values become a
 * stable sentinel and never cross an API, transfer, metric, or runtime error
 * boundary.
 */
export function projectCredentialProvider(kind: unknown, provider: unknown): CredentialProviderProjection {
  const kindValue = typeof kind === "string" ? kind : "";
  const raw = typeof provider === "string" ? provider.trim() : "";
  const configuredRegistries = config.images.allowedRegistries
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const valid = kindValue === "oci_registry"
    // The UI's OCI credential kind uses the logical provider "docker" while
    // metadata.registry carries the governed host.  Older imports may instead
    // store the host in provider; accept either representation only when it is
    // a configured registry.
    ? raw === "docker" || configuredRegistries.includes(raw.toLowerCase())
    : isProviderKnown(raw) && isProviderAllowedForKind(kindValue, raw);
  return valid
    ? { provider: raw, provider_valid: true }
    : { provider: UNKNOWN_PROVIDER_SENTINEL, provider_valid: false };
}

/** 校验 Agent CLI 与 Credential Provider 的已知兼容关系。返回 null 表示兼容。 */
export function validateCredentialCompatibility(agentCli: string, provider: string): string | null {
  if (!isProviderKnown(provider)) return UNKNOWN_PROVIDER_ERROR;
  const leftover = rejectNonCurrentAgentCli(agentCli);
  if (leftover) return leftover;
  if (agentCli === "pi" && provider !== "gateway" && provider !== "anthropic" && provider !== "openai") {
    return `agent_cli pi 仅兼容 gateway/anthropic/openai，不能使用 provider ${provider}`;
  }
  if (agentCli === "dsh" && provider !== "gateway" && provider !== "anthropic" && provider !== "openai") {
    return `agent_cli dsh 仅兼容 gateway/anthropic/openai 网关协议，不能使用 provider ${provider}`;
  }
  return null;
}

export type CredentialAgentCliFollow =
  | { action: "keep" }
  | { action: "follow"; from: string; to: string }
  | { action: "reject"; error: string };

/**
 * #1554：Credential.agent_cli 默认为 null（CLI 无关共享凭据，按 Provider 兼容矩阵服务全部 CLI）。
 * 当凭据显式声明了 agent_cli 时，仍校验其为当前 CLI 且与角色 agent_cli 一致。
 */
export function validateCredentialAgentCliExclusive(
  roleAgentCli: string,
  credentialAgentCli: string | null | undefined,
): string | null {
  if (credentialAgentCli === null || credentialAgentCli === undefined || credentialAgentCli === "") {
    return null;
  }
  if (!isCurrentAgentCli(credentialAgentCli)) {
    return "Credential.agent_cli 非法或已退役：请清除 CLI 绑定以共享给所有兼容 CLI，或改为当前支持的 Agent CLI";
  }
  if (credentialAgentCli !== roleAgentCli) {
    return `Credential.agent_cli=${credentialAgentCli} 独占绑定，不能用于角色 agent_cli=${roleAgentCli}`;
  }
  return null;
}

export function planCredentialAgentCliFollow(input: {
  roleAgentCli: string;
  credentialAgentCli: string | null | undefined;
  provider: string;
}): CredentialAgentCliFollow {
  const compatibilityError = validateCredentialCompatibility(input.roleAgentCli, input.provider);
  if (compatibilityError) return { action: "reject", error: compatibilityError };
  const exclusiveError = validateCredentialAgentCliExclusive(input.roleAgentCli, input.credentialAgentCli);
  if (exclusiveError) return { action: "reject", error: exclusiveError };
  return { action: "keep" };
}

export interface CredentialRuntimeConsumer {
  source: string;
  agentCli: string;
  model: string | null;
  projectId: string | null;
}

export interface CredentialRoleConfigBinding {
  source: string;
  purpose: string;
  agentCli: string;
  model: string | null;
  credentialProjectId: string | null;
  roleConfigProjectId: string | null;
  provider: string;
  metadata: unknown;
  settingsConfig?: unknown;
  credentialAgentCli?: string | null;
}

/** 校验 Credential 运行语义变更不会破坏既有 RoleConfig 或活动/待运行 Job。 */
export function validateCredentialRuntimeMutation(input: {
  provider: string;
  projectId: string | null;
  metadata: unknown;
  settingsConfig?: unknown;
  credentialAgentCli?: string | null;
  consumers: CredentialRuntimeConsumer[];
}): string | null {
  if (!isProviderKnown(input.provider)) return UNKNOWN_PROVIDER_ERROR;
  for (const consumer of input.consumers) {
    // #658: credential.agent_cli is an exclusive pin when present on the mutation.
    const compatibilityError = validateCredentialCompatibility(consumer.agentCli, input.provider);
    if (compatibilityError) return `${consumer.source} 不兼容：${compatibilityError}`;
    if (input.credentialAgentCli !== undefined) {
      const exclusiveError = validateCredentialAgentCliExclusive(consumer.agentCli, input.credentialAgentCli);
      if (exclusiveError) return `${consumer.source} 不兼容：${exclusiveError}`;
    }
    if (input.projectId && consumer.projectId !== input.projectId) {
      return `${consumer.source} 属于${consumer.projectId ? `项目 ${consumer.projectId}` : "全局配置"}，不能使用项目 ${input.projectId} 的 Credential`;
    }
  }
  return null;
}

/** Validate one imported/API RoleConfig binding against a Credential snapshot. */
export function validateCredentialRoleConfigBinding(input: CredentialRoleConfigBinding): string | null {
  if (input.credentialProjectId && input.credentialProjectId !== input.roleConfigProjectId) {
    if (!input.roleConfigProjectId) return `全局 RoleConfig 只能绑定全局 Credential（${input.source}）`;
    return `${input.source} 属于项目 ${input.credentialProjectId}，不能绑定到项目 ${input.roleConfigProjectId}`;
  }
  if (input.purpose !== "llm") return null;
  return validateCredentialRuntimeMutation({
    provider: input.provider,
    projectId: input.credentialProjectId,
    metadata: input.metadata,
    settingsConfig: input.settingsConfig,
    // Always present for LLM binds so exclusive pin is enforced (null → fail-closed).
    credentialAgentCli: input.credentialAgentCli ?? null,
    consumers: [{
      source: input.source,
      agentCli: input.agentCli,
      model: input.model,
      projectId: input.roleConfigProjectId,
    }],
  });
}

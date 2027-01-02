import {
  isCurrentAgentCli,
  isReasoningValue,
  type CurrentAgentCli,
  type FrozenProviderModelSnapshot,
} from "@deepsonar/shared-types";
import { defaultDshPiAiSettings, readOfficialLlmPiAiSettings } from "@deepsonar/runtime-sandbox";
import {
  compatibleAgentClisForCredential,
  normalizeModelCatalog,
  PROVIDER_ENV_MAP,
} from "../../credentials.js";
import {
  extractModelsFromSettings,
  extractReasoningFromSettings,
  splitPiModelRef,
  type InferenceWireProtocol,
} from "../../provider-settings.js";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function pushUnique(target: string[], value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed && !target.includes(trimmed)) target.push(trimmed);
}

/** Whether a model ID belongs to Anthropic Messages natively on a multi-protocol gateway. */
export function isAnthropicNativeModelId(modelId: string | null | undefined): boolean {
  const id = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (!id) return false;
  return id.startsWith("anthropic/") || id.startsWith("claude-") || id.includes("/claude-");
}

/** Deterministic wire protocol for a Job given provider, target CLI, model, and metadata. */
export function resolveWireProtocolForJob(input: {
  provider: string;
  agentCli: CurrentAgentCli;
  model?: string | null;
  publicMetadata?: unknown;
}): InferenceWireProtocol {
  const meta = asRecord(input.publicMetadata);
  const preferred = typeof meta.wire_protocol === "string" ? meta.wire_protocol.trim() : "";
  if (input.provider === "anthropic") return "anthropic-messages";
  if (input.provider === "openai") {
    if (preferred === "openai-responses" || preferred === "openai-completions") return preferred;
    return input.agentCli === "dsh" ? "openai-completions" : "openai-responses";
  }
  // Unified multi-protocol gateway (e.g. Magpie): Anthropic models use Messages natively,
  // other models use Responses (Pi) or Chat Completions (DSH).
  if (isAnthropicNativeModelId(input.model)) return "anthropic-messages";
  if (preferred === "openai-responses" || preferred === "openai-completions" || preferred === "anthropic-messages") {
    return preferred;
  }
  return input.agentCli === "dsh" ? "openai-completions" : "openai-responses";
}

export function wireProtocolToRouteStyle(
  protocol: InferenceWireProtocol,
): FrozenProviderModelSnapshot["route_style"] {
  if (protocol === "anthropic-messages") return "anthropic_messages";
  if (protocol === "openai-responses") return "openai_responses";
  return "openai_chat_completions";
}

/**
 * Authoritative list of selectable model IDs for a Credential (#1554).
 * - `model_selection_mode === "allowlist"`: explicit `enabled_models` (+ `default_model`).
 * - `model_selection_mode === "all_discovered"` or CLI-agnostic / gateway without manual
 *   dialect models: `/v1/models` discovered catalog + any explicit `default_model`/`enabled_models`.
 * - Legacy pinned credentials with native `settings_config_json` models keep those models.
 */
export function resolveCredentialSelectableModels(input: {
  provider: string;
  agentCli?: string | null;
  effectiveAgentCli?: CurrentAgentCli | null;
  publicMetadata?: unknown;
  settingsConfig?: unknown;
  modelCatalog?: unknown;
  /** 仅原生配置中的 Pi 引用带路由前缀，元数据和目录中的斜杠属于上游模型名。 */
  modelFormat?: "configured" | "upstream";
}): string[] {
  const meta = asRecord(input.publicMetadata);
  const mode = typeof meta.model_selection_mode === "string" ? meta.model_selection_mode.trim() : "";
  const defaultModel = typeof meta.default_model === "string" ? meta.default_model.trim() : "";
  const enabledModels = Array.isArray(meta.enabled_models)
    ? meta.enabled_models.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const pinnedCli = typeof input.agentCli === "string" && input.agentCli.trim() ? input.agentCli.trim() : null;
  const effectiveCli = input.effectiveAgentCli ?? (isCurrentAgentCli(pinnedCli) ? pinnedCli : null);
  const discoveredModels = normalizeModelCatalog(input.modelCatalog, { agentCli: effectiveCli });
  const settingsModels = extractModelsFromSettings(input.settingsConfig, pinnedCli);

  const out: string[] = [];
  if (mode === "allowlist") {
    pushUnique(out, defaultModel);
    for (const id of enabledModels) pushUnique(out, id);
    return out;
  }
  if (mode === "all_discovered") {
    pushUnique(out, defaultModel);
    for (const id of enabledModels) pushUnique(out, id);
    for (const id of discoveredModels) pushUnique(out, id);
    return out;
  }
  if (settingsModels.length > 0) {
    for (const id of settingsModels) pushUnique(out, input.modelFormat === "upstream" ? splitPiModelRef(id).modelId : id);
    return out;
  }
  pushUnique(out, defaultModel);
  for (const id of enabledModels) pushUnique(out, id);
  if (input.provider === "gateway" || !pinnedCli) {
    for (const id of discoveredModels) pushUnique(out, id);
  }
  return out;
}

/** Pick the concrete CLI to run for a credential under project/Hub constraints. */
export function resolveEffectiveAgentCliForCredential(input: {
  provider: string;
  credentialAgentCli: string | null | undefined;
  enabledClis: readonly CurrentAgentCli[];
  explicitCli?: string | null;
  preferredCli?: string | null;
}): CurrentAgentCli | null {
  const compatible = compatibleAgentClisForCredential(input.provider, input.credentialAgentCli)
    .filter((cli) => input.enabledClis.includes(cli));
  if (compatible.length === 0) return null;
  const explicit = typeof input.explicitCli === "string" ? input.explicitCli.trim() : "";
  if (explicit) {
    return isCurrentAgentCli(explicit) && compatible.includes(explicit) ? explicit : null;
  }
  const preferred = typeof input.preferredCli === "string" ? input.preferredCli.trim() : "";
  if (preferred && isCurrentAgentCli(preferred) && compatible.includes(preferred)) {
    return preferred;
  }
  return compatible[0] ?? null;
}

export function hasNativeDialectForCli(agentCli: CurrentAgentCli, settingsConfig: unknown): boolean {
  const settings = asRecord(settingsConfig);
  if (Object.keys(settings).length === 0) return false;
  if (agentCli === "pi") {
    if (readOfficialLlmPiAiSettings(settings)) return true;
    const providers = asRecord(settings.providers);
    if (Object.keys(providers).length > 0) return true;
    return typeof settings.api === "string" || Array.isArray(settings.models);
  }
  return Boolean(readOfficialLlmPiAiSettings(settings) || typeof settings.config === "string");
}

function preservedSharedFields(settingsConfig: unknown, publicMetadata: unknown): {
  headers?: Record<string, string>;
  reasoning?: string;
  contextWindowTokens?: number;
} {
  const settings = asRecord(settingsConfig);
  const meta = asRecord(publicMetadata);
  const headersRaw = asRecord(settings.headers);
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(headersRaw)) {
    if (typeof value === "string" && value.trim()) headers[key] = value.trim();
  }
  const reasoningCandidate = typeof meta.reasoning === "string" && isReasoningValue(meta.reasoning.trim())
    ? meta.reasoning.trim()
    : typeof settings.reasoning === "string" && isReasoningValue(settings.reasoning.trim())
      ? settings.reasoning.trim()
      : undefined;
  const contextWindowTokens = typeof meta.context_window_tokens === "number" && Number.isSafeInteger(meta.context_window_tokens)
    ? meta.context_window_tokens
    : typeof settings.context_window_tokens === "number" && Number.isSafeInteger(settings.context_window_tokens)
      ? settings.context_window_tokens
      : undefined;
  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(reasoningCandidate ? { reasoning: reasoningCandidate } : {}),
    ...(contextWindowTokens != null ? { contextWindowTokens } : {}),
  };
}

/**
 * Synthesize a clean CLI-specific settingsConfig when a credential is CLI-agnostic
 * (e.g. unified `gateway` or shared `anthropic`/`openai`) and lacks a native dialect
 * for the resolved `agentCli`. Preserves custom headers, reasoning, and context budget.
 */
export function synthesizeCliSettingsForCredential(input: {
  provider: string;
  agentCli: CurrentAgentCli;
  model: string | null;
  publicMetadata?: unknown;
  settingsConfig?: unknown;
  modelCatalog?: unknown;
}): Record<string, unknown> {
  if (hasNativeDialectForCli(input.agentCli, input.settingsConfig)) {
    const existing = asRecord(input.settingsConfig);
    const meta = asRecord(input.publicMetadata);
    const merged: Record<string, unknown> = { ...existing };
    if (merged.context_window_tokens === undefined && typeof meta.context_window_tokens === "number") {
      merged.context_window_tokens = meta.context_window_tokens;
    }
    if (!extractReasoningFromSettings(input.agentCli, merged) && typeof meta.reasoning === "string" && meta.reasoning.trim()) {
      merged.reasoning = meta.reasoning.trim();
    }
    return merged;
  }

  const meta = asRecord(input.publicMetadata);
  const shared = preservedSharedFields(input.settingsConfig, input.publicMetadata);
  const selectableModels = resolveCredentialSelectableModels({
    provider: input.provider,
    agentCli: null,
    effectiveAgentCli: input.agentCli,
    publicMetadata: input.publicMetadata,
    settingsConfig: input.settingsConfig,
    modelCatalog: input.modelCatalog,
  });
  const explicitOrCatalogModel = input.model?.trim()
    || (typeof meta.default_model === "string" && meta.default_model.trim() ? meta.default_model.trim() : "")
    || selectableModels[0]
    || "";
  const hasExplicitMetaConfig = (typeof meta.base_url === "string" && meta.base_url.trim().length > 0)
    || (typeof meta.wire_protocol === "string" && meta.wire_protocol.trim().length > 0)
    || Boolean(shared.headers || shared.reasoning || shared.contextWindowTokens != null);
  // Preserve bare legacy non-gateway credentials (`settings_config_json = {}`, empty catalog,
  // no gateway metadata) so `projectProviderRuntimeSnapshot` keeps `cli-default:*` semantics.
  if (input.provider !== "gateway" && !explicitOrCatalogModel && !hasExplicitMetaConfig) {
    return {};
  }

  const baseUrl = (typeof meta.base_url === "string" && meta.base_url.trim()
    ? meta.base_url.trim().replace(/\/+$/u, "")
    : PROVIDER_ENV_MAP[input.provider]?.defaultBaseUrl) || "https://gateway.invalid";
  const protocol = resolveWireProtocolForJob({
    provider: input.provider,
    agentCli: input.agentCli,
    model: input.model,
    publicMetadata: input.publicMetadata,
  });
  const selectedModel = explicitOrCatalogModel
    || (protocol === "anthropic-messages" ? "claude-sonnet-4-5" : "gpt-5");

  if (input.agentCli === "pi") {
    return {
      providers: {
        deepsonar: {
          baseUrl,
          api: protocol,
          ...(shared.headers ? { headers: shared.headers } : {}),
          models: [{ id: selectedModel }],
        },
      },
      ...(shared.reasoning ? { reasoning: shared.reasoning } : {}),
      ...(shared.contextWindowTokens != null ? { context_window_tokens: shared.contextWindowTokens } : {}),
    };
  }

  // DSH
  const route = input.provider === "gateway" ? "gateway" : protocol === "anthropic-messages" ? "anthropic" : "openai";
  return {
    ...defaultDshPiAiSettings({
      route,
      protocol,
      baseURL: baseUrl,
      model: selectedModel,
      contextWindow: shared.contextWindowTokens ?? (protocol === "anthropic-messages" ? 200_000 : 128_000),
    }),
    ...(shared.headers ? { headers: shared.headers } : {}),
    ...(shared.reasoning ? { reasoning: shared.reasoning } : {}),
    ...(shared.contextWindowTokens != null ? { context_window_tokens: shared.contextWindowTokens } : {}),
  };
}

export interface GatewayIdentityProbeResult {
  vendor: "magpie" | "generic";
  version: string | null;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function isBlockedMetadataHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return host === "metadata"
    || host === "metadata.google.internal"
    || host === "metadata.goog"
    || host === "100.100.100.200"
    || host === "fd00:ec2::254"
    || host.startsWith("169.254.")
    || host.startsWith("fe80:")
    || host.startsWith("::ffff:169.254.")
    || host.startsWith("::ffff:a9fe:")
    || host === "::ffff:100.100.100.200"
    || host === "::ffff:6464:64c8";
}

/**
 * Bounded, fail-safe identification of a Magpie gateway via `GET <root>/api/hello`.
 * Never throws and never leaks untrusted body content.
 */
export async function probeGatewayIdentity(
  baseUrl: string,
  timeoutMs = 3_000,
): Promise<GatewayIdentityProbeResult> {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { vendor: "generic", version: null };
    }
    if (isBlockedMetadataHostname(parsed.hostname)) {
      return { vendor: "generic", version: null };
    }
    const strippedPath = trimTrailingSlashes(trimTrailingSlashes(parsed.pathname).replace(/\/v\d+$/iu, ""));
    const helloUrl = `${parsed.origin}${strippedPath}/api/hello`;
    const response = await fetch(helloUrl, {
      redirect: "manual",
      headers: { "user-agent": "DeepSonar", accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { vendor: "generic", version: null };
    }
    const contentLength = response.headers.get("content-length");
    if (contentLength && /^\d+$/u.test(contentLength.trim()) && Number(contentLength) > 16_384) {
      await response.body?.cancel().catch(() => undefined);
      return { vendor: "generic", version: null };
    }
    const text = (await response.text()).slice(0, 16_384);
    const body = JSON.parse(text) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const name = typeof (body as { name?: unknown }).name === "string"
        ? (body as { name: string }).name.trim().toLowerCase()
        : "";
      if (name === "magpie") {
        const rawVersion = typeof (body as { version?: unknown }).version === "string"
          ? (body as { version: string }).version.trim()
          : "";
        const version = /^[A-Za-z0-9._+-]{1,64}$/u.test(rawVersion) ? rawVersion : null;
        return { vendor: "magpie", version };
      }
    }
  } catch {
    // Non-Magpie gateways or unreachable /api/hello gracefully fall back to generic.
  }
  return { vendor: "generic", version: null };
}

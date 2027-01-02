import {
  CURRENT_AGENT_CLIS,
  isCurrentAgentCli,
  type CurrentAgentCli,
  type ModelDescriptor,
} from "@deepsonar/shared-types";
import { PROVIDER_CATALOG, compatibleAgentClisForCredential, credentialConcurrencyPolicy } from "../../credentials.js";
import { resolveCredentialSelectableModels, resolvePersistedModelDescriptorCatalog } from "../provider-adapter/index.js";
import { catalogHealth, modelCoolingDown } from "../provider-adapter/model-catalog-health.js";

export interface ProjectAgentAllowlist {
  /** Whether either optional allowlist has been explicitly configured. */
  configured: boolean;
  /** Credential restrictions are independent from the CLI allowlist. */
  credential_ids_configured: boolean;
  enabled_agent_clis: CurrentAgentCli[];
  enabled_credential_ids: string[];
  /** Hub 省略时的软缺省；必须 ∈ 白名单。 */
  default_agent_cli: CurrentAgentCli | null;
  default_credential_id: string | null;
  /** Optional model selector paired with default_credential_id. */
  default_model_ref: string | null;
  /** Explicit project opt-in for non-catalog model passthrough. */
  allow_model_catalog_passthrough: boolean;
  /** Ordered fallback model refs used by Hub/Scheduler selection. */
  fallback_model_refs: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseCliList(value: unknown): CurrentAgentCli[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return [];
  const out: CurrentAgentCli[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isCurrentAgentCli(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseCredentialIdList(value: unknown): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !UUID_RE.test(item)) continue;
    const id = item.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseOptionalCli(value: unknown): CurrentAgentCli | null {
  return isCurrentAgentCli(value) ? value : null;
}

function parseOptionalCredentialId(value: unknown): string | null {
  return typeof value === "string" && UUID_RE.test(value) ? value.toLowerCase() : null;
}

function parseOptionalModelRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ref = value.trim();
  return ref && ref.length <= 200 && /^\S+$/u.test(ref) ? ref : null;
}

function parseModelRefList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const ref = parseOptionalModelRef(item);
    if (ref && !out.includes(ref)) out.push(ref);
  }
  return out.slice(0, 16);
}

/**
 * 读取项目 config_json 中的 CLI/Provider 白名单。
 * 缺键 = 不收紧该维度；显式空凭据集合拒绝所有凭据，不在读取时种子化。
 */
export function parseProjectAgentAllowlist(value: unknown): ProjectAgentAllowlist {
  const cfg = asRecord(value);
  const clis = parseCliList(cfg.enabled_agent_clis);
  const creds = parseCredentialIdList(cfg.enabled_credential_ids);
  const configured = clis !== null || creds !== null;
  const enabled_agent_clis = clis ?? [...CURRENT_AGENT_CLIS];
  const enabled_credential_ids = creds ?? [];
  let default_agent_cli = parseOptionalCli(cfg.default_agent_cli);
  let default_credential_id = parseOptionalCredentialId(cfg.default_credential_id);
  let default_model_ref = parseOptionalModelRef(cfg.default_model_ref);
  if (default_agent_cli && !enabled_agent_clis.includes(default_agent_cli)) default_agent_cli = null;
  if (creds !== null && default_credential_id && !enabled_credential_ids.includes(default_credential_id)) {
    default_credential_id = null;
  }
  const fallback_model_refs = parseModelRefList(cfg.fallback_model_refs);
  if (!default_credential_id) {
    default_model_ref = null;
  }
  return {
    configured,
    credential_ids_configured: creds !== null,
    enabled_agent_clis,
    enabled_credential_ids,
    default_agent_cli,
    default_credential_id,
    default_model_ref,
    allow_model_catalog_passthrough: cfg.allow_model_catalog_passthrough === true,
    fallback_model_refs: default_credential_id ? fallback_model_refs : [],
  };
}

/** PATCH 校验并写回；缺省必须来自白名单。 */
export function applyProjectAgentAllowlistPatch(
  cfg: Record<string, unknown>,
  patch: {
    enabled_agent_clis?: string[];
    enabled_credential_ids?: string[];
    default_agent_cli?: string | null;
    default_credential_id?: string | null;
    default_model_ref?: string | null;
    allow_model_catalog_passthrough?: boolean;
    fallback_model_refs?: string[];
  },
): ProjectAgentAllowlist {
  if (patch.enabled_agent_clis !== undefined) {
    const clis = parseCliList(patch.enabled_agent_clis) ?? [];
    if (clis.length === 0) throw new Error("至少启用一种 Agent CLI（pi / dsh）");
    cfg.enabled_agent_clis = clis;
  }
  if (patch.enabled_credential_ids !== undefined) {
    cfg.enabled_credential_ids = parseCredentialIdList(patch.enabled_credential_ids) ?? [];
  }
  if (patch.default_agent_cli !== undefined) {
    if (patch.default_agent_cli === null) delete cfg.default_agent_cli;
    else if (!isCurrentAgentCli(patch.default_agent_cli)) {
      throw new Error(`缺省 Agent CLI 非法: ${patch.default_agent_cli}`);
    } else cfg.default_agent_cli = patch.default_agent_cli;
  }
  if (patch.default_credential_id !== undefined) {
    if (patch.default_credential_id === null) delete cfg.default_credential_id;
    else if (!UUID_RE.test(patch.default_credential_id)) {
      throw new Error("缺省 Provider credential_id 必须是 UUID");
    } else cfg.default_credential_id = patch.default_credential_id.toLowerCase();
  }
  if (patch.default_model_ref !== undefined) {
    if (patch.default_model_ref === null) delete cfg.default_model_ref;
    else {
      const ref = parseOptionalModelRef(patch.default_model_ref);
      if (!ref) throw new Error("缺省模型引用格式非法");
      cfg.default_model_ref = ref;
    }
  }
  if (patch.allow_model_catalog_passthrough !== undefined) {
    cfg.allow_model_catalog_passthrough = patch.allow_model_catalog_passthrough === true;
  }
  if (patch.fallback_model_refs !== undefined) {
    const refs = parseModelRefList(patch.fallback_model_refs);
    if (patch.fallback_model_refs.length > 16 || refs.length !== patch.fallback_model_refs.length) {
      throw new Error("fallback_model_refs 包含非法或重复模型引用");
    }
    cfg.fallback_model_refs = refs;
  }

  const enabledClis = parseCliList(cfg.enabled_agent_clis) ?? [...CURRENT_AGENT_CLIS];
  const enabledCreds = parseCredentialIdList(cfg.enabled_credential_ids);
  const requestedCli = parseOptionalCli(cfg.default_agent_cli);
  const requestedCred = parseOptionalCredentialId(cfg.default_credential_id);
  const requestedModel = parseOptionalModelRef(cfg.default_model_ref);
  // 显式 PATCH 缺省到白名单外 → 硬拒绝；仅当启用集合收缩时才静默清除旧缺省。
  if (patch.default_agent_cli !== undefined && patch.default_agent_cli !== null) {
    if (!requestedCli || !enabledClis.includes(requestedCli)) {
      throw new Error("缺省 Agent CLI 必须属于已启用白名单");
    }
  }
  if (patch.default_credential_id !== undefined && patch.default_credential_id !== null) {
    if (!requestedCred || (enabledCreds !== null && !enabledCreds.includes(requestedCred))) {
      throw new Error("缺省 Provider 必须属于已启用白名单");
    }
  }
  if (requestedCli && !enabledClis.includes(requestedCli)) delete cfg.default_agent_cli;
  if (requestedCred && enabledCreds !== null && !enabledCreds.includes(requestedCred)) delete cfg.default_credential_id;
  const effectiveCred = parseOptionalCredentialId(cfg.default_credential_id);
  if (!effectiveCred) {
    if (patch.default_model_ref != null || (patch.fallback_model_refs?.length ?? 0) > 0) {
      throw new Error("缺省/回退模型必须绑定缺省 Provider");
    }
    delete cfg.default_model_ref;
    delete cfg.fallback_model_refs;
  } else if (!requestedModel) {
    delete cfg.default_model_ref;
  }
  return parseProjectAgentAllowlist(cfg);
}

export function assertAgentCliAllowlisted(
  allowlist: ProjectAgentAllowlist,
  agentCli: string,
): void {
  if (!isCurrentAgentCli(agentCli)) {
    throw new Error(`未知 agent_cli，当前仅支持 ${CURRENT_AGENT_CLIS.join(" / ")}`);
  }
  if (!allowlist.configured) return;
  if (!allowlist.enabled_agent_clis.includes(agentCli)) {
    throw new Error(`agent_cli=${agentCli} 不在本项目已启用白名单内`);
  }
}

export function assertCredentialAllowlisted(
  allowlist: ProjectAgentAllowlist,
  credentialId: string | null | undefined,
): void {
  if (!credentialId) return;
  if (!allowlist.credential_ids_configured) return;
  if (!allowlist.enabled_credential_ids.includes(credentialId)) {
    throw new Error(`credential_id=${credentialId} 不在本项目已启用 Provider 白名单内`);
  }
}

export function compatibleAgentClisForProvider(provider: string): CurrentAgentCli[] {
  const entry = PROVIDER_CATALOG.find((item) => item.provider === provider && item.kind === "llm_provider");
  if (!entry) return [];
  return entry.compatible_agent_cli.filter(isCurrentAgentCli);
}

export interface HubAgentCliCatalogEntry {
  agent_cli: CurrentAgentCli;
  is_default: boolean;
}

export interface HubProviderCatalogEntry {
  credential_id: string;
  name: string;
  provider: string;
  status: string;
  compatible_agent_clis: CurrentAgentCli[];
  max_concurrent: number | null;
  model_concurrency: Record<string, number>;
  models: ModelDescriptor[];
  model_catalog_revision: string | null;
  passthrough_allowed: boolean;
  default_model_ref: string | null;
  fallback_model_refs: string[];
  allow_model_catalog_passthrough: boolean;
  is_default: boolean;
}

export function toHubAgentCliCatalog(
  allowlist: ProjectAgentAllowlist,
): HubAgentCliCatalogEntry[] {
  const clis = allowlist.configured
    ? allowlist.enabled_agent_clis
    : [...CURRENT_AGENT_CLIS];
  return clis.map((agent_cli) => ({
    agent_cli,
    is_default: allowlist.default_agent_cli === agent_cli,
  }));
}

export function toHubProviderCatalogEntry(
  row: {
    id: string;
    name: string;
    provider: string;
    status: string;
    agent_cli?: string | null;
    public_metadata_json?: unknown;
    settings_config_json?: unknown;
    model_catalog_json?: unknown;
    model_catalog_fetched_at?: unknown;
    health_status?: string | null;
  },
  allowlist: ProjectAgentAllowlist,
): HubProviderCatalogEntry | null {
  if (allowlist.credential_ids_configured && !allowlist.enabled_credential_ids.includes(row.id)) return null;
  // #1554: CLI-agnostic credentials (`agent_cli = null`) serve all CLIs supported by their provider protocol;
  // an explicit `agent_cli` still narrows to that CLI.
  const supported = compatibleAgentClisForCredential(row.provider, row.agent_cli);
  const compatible = supported
    .filter((cli) => !allowlist.configured || allowlist.enabled_agent_clis.includes(cli));
  if (compatible.length === 0) return null;
  if (row.status !== "active") return null;
  const policy = credentialConcurrencyPolicy(row.public_metadata_json);
  const declared = new Set(resolveCredentialSelectableModels({
    provider: row.provider, agentCli: row.agent_cli, publicMetadata: row.public_metadata_json, settingsConfig: row.settings_config_json,
  }));
  const restricted = asRecord(row.public_metadata_json).model_selection_mode === "allowlist";
  const descriptorSource = {
    provider: row.provider,
    catalogRevision: typeof row.model_catalog_fetched_at === "string" ? row.model_catalog_fetched_at : `credential:${row.id}`,
    compatibleAgentClis: compatible,
  };
  const discovered = resolvePersistedModelDescriptorCatalog({ ...descriptorSource, catalogJson: row.model_catalog_json });
  if (row.health_status === "ok") {
    const present = new Set(discovered.map(model => model.model_id));
    const missing = [...declared].filter(id => !present.has(id));
    discovered.push(...resolvePersistedModelDescriptorCatalog({ ...descriptorSource, catalogJson: missing }));
  }
  const models = discovered.filter(model => (!restricted || declared.has(model.model_id)) && !modelCoolingDown(row.id, model.model_id));
  for (const model of models) {
    model.health_status = catalogHealth(row.health_status, row.model_catalog_fetched_at, declared.has(model.model_id));
  }
  const revision = typeof row.model_catalog_fetched_at === "string"
    ? row.model_catalog_fetched_at
    : models[0]?.catalog_revision ?? null;
  return {
    credential_id: row.id,
    name: row.name,
    provider: row.provider,
    status: row.status,
    compatible_agent_clis: compatible,
    max_concurrent: policy.maxConcurrent,
    model_concurrency: policy.modelConcurrency,
    models,
    model_catalog_revision: revision,
    passthrough_allowed: allowlist.allow_model_catalog_passthrough,
    default_model_ref: allowlist.default_credential_id === row.id ? allowlist.default_model_ref : null,
    fallback_model_refs: allowlist.default_credential_id === row.id ? allowlist.fallback_model_refs : [],
    allow_model_catalog_passthrough: allowlist.allow_model_catalog_passthrough,
    is_default: allowlist.default_credential_id === row.id,
  };
}

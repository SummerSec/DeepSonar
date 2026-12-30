/** 环境变量 / 文本 Secret 扫描（导出红线） */
import {
  rejectNonCurrentAgentCli,
  validateModuleSelectors,
  type CurrentAgentCli,
} from "@deepsonar/shared-types";
import { projectCredentialProvider } from "../credentials.js";

const SENSITIVE_KEY =
  /(password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|access[_-]?key|credential)/i;

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** 过滤 env_vars：敏感 key 不进普通数据包 */
export function filterEnvVars(env: Record<string, unknown> | null | undefined): {
  safe: Record<string, string>;
  redacted_keys: string[];
} {
  const safe: Record<string, string> = {};
  const redacted_keys: string[] = [];
  if (!env || typeof env !== "object") return { safe, redacted_keys };
  for (const [k, v] of Object.entries(env)) {
    if (v == null) continue;
    const s = String(v);
    if (isSensitiveEnvKey(k) || looksLikeSecretValue(s)) {
      redacted_keys.push(k);
      continue;
    }
    safe[k] = s;
  }
  return { safe, redacted_keys };
}

function looksLikeSecretValue(s: string): boolean {
  if (s.length >= 32 && /^[A-Za-z0-9_\-./+=]{32,}$/.test(s)) return true;
  if (/^sk-[A-Za-z0-9]{10,}/.test(s)) return true;
  if (/^Bearer\s+/i.test(s)) return true;
  return false;
}

const CATALOG_SUMMARY_KEYS = [
  "total_count",
  "initial_delivery_count",
  "explicit_count",
  "unclassified_count",
  "unclassified_agent_count",
] as const;

const FROZEN_CATALOG_ENTRY_STRING_KEYS = [
  "asset_id",
  "version_id",
  "sha256",
  "mount_path",
  "scope",
  "key",
  "origin",
  "lifecycle",
  "source_canvas_id",
  "artifact_role",
  "selection_reason",
] as const;

/** 跨实例迁移的外置冻结目录条目净化：仅保留历史范围证据，剥离 blob_uri、labels、classification 与宿主路径。 */
export function sanitizeFrozenSharedAssetCatalogItems(items: unknown): Array<Record<string, unknown>> {
  return sanitizeFrozenSharedAssetCatalogItemsStrict(items).items;
}

export function sanitizeFrozenSharedAssetCatalogItemsStrict(
  items: unknown,
  declaredCount?: unknown,
): { items: Array<Record<string, unknown>>; valid: boolean; reason?: string } {
  if (!Array.isArray(items)) {
    return { items: [], valid: false, reason: "items_not_array" };
  }
  const out: Array<Record<string, unknown>> = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { items: out, valid: false, reason: "malformed_item" };
    }
    const item = raw as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const key of FROZEN_CATALOG_ENTRY_STRING_KEYS) {
      if (typeof item[key] === "string" && item[key]) clean[key] = item[key];
      else if (key === "source_canvas_id" && item[key] === null) clean[key] = null;
    }
    if (typeof item.version === "number" && Number.isFinite(item.version)) clean.version = item.version;
    if (typeof item.bytes === "number" && Number.isFinite(item.bytes)) clean.bytes = item.bytes;
    if (typeof item.initial_delivery === "boolean") clean.initial_delivery = item.initial_delivery;
    if (item.delivery_mode === "delivered" || item.delivery_mode === "candidate") clean.delivery_mode = item.delivery_mode;
    if (Array.isArray(item.domain_tags)) {
      clean.domain_tags = item.domain_tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0).slice(0, 16);
    }
    if (Array.isArray(item.selection_basis)) {
      clean.selection_basis = item.selection_basis.filter((basis): basis is string => typeof basis === "string" && basis.length > 0);
    }
    if (!clean.version_id && !clean.asset_id) {
      return { items: out, valid: false, reason: "missing_item_identity" };
    }
    out.push(clean);
  }
  if (declaredCount !== undefined && declaredCount !== null) {
    const expected = typeof declaredCount === "number" ? declaredCount : Number(declaredCount);
    if (!Number.isInteger(expected) || expected < 0 || expected !== out.length) {
      return { items: out, valid: false, reason: "item_count_mismatch" };
    }
  }
  return { items: out, valid: true };
}

/** 历史 snapshot 净化：去掉 sandbox / 运行态，credential 改逻辑引用 */
export function sanitizeAgentSnapshot(snap: unknown): Record<string, unknown> {
  if (!snap || typeof snap !== "object") return {};
  const s = { ...(snap as Record<string, unknown>) };
  if (s.module_selectors !== undefined) {
    s.module_selectors = validateModuleSelectors(s.module_selectors, "Job.module_selectors");
  }
  if (s.modules !== undefined) {
    s.modules = validateModuleSelectors(s.modules, "Job.modules");
  }
  delete s.sandbox_id;
  // 历史作业的清单只证明冻结/提供范围。源实例存储路径与分类不作为目标实例可执行输入。
  if (Array.isArray(s.shared_assets)) {
    s.shared_assets = s.shared_assets.map(({ version_id, sha256, mount_path, version, bytes, initial_delivery, delivery_mode }) => ({
      version_id,
      sha256,
      mount_path,
      version,
      bytes,
      ...(typeof initial_delivery === "boolean" ? { initial_delivery } : {}),
      ...(delivery_mode === "delivered" || delivery_mode === "candidate" ? { delivery_mode } : {}),
    }));
  }
  if (typeof s.shared_assets_catalog_ref === "string" && s.shared_assets_catalog_ref.trim()) {
    s.shared_assets_catalog_ref = s.shared_assets_catalog_ref.trim();
  } else if (s.shared_assets_catalog_ref === null) {
    s.shared_assets_catalog_ref = null;
  } else {
    delete s.shared_assets_catalog_ref;
  }
  if (s.shared_assets_catalog_summary && typeof s.shared_assets_catalog_summary === "object" && !Array.isArray(s.shared_assets_catalog_summary)) {
    const rawSummary = s.shared_assets_catalog_summary as Record<string, unknown>;
    const cleanSummary: Record<string, number> = {};
    for (const key of CATALOG_SUMMARY_KEYS) {
      const value = rawSummary[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        cleanSummary[key] = Math.trunc(value);
      }
    }
    if (Object.keys(cleanSummary).length > 0) s.shared_assets_catalog_summary = cleanSummary;
    else delete s.shared_assets_catalog_summary;
  }
  if (s.shared_assets_catalog_resolution === "unavailable") {
    s.shared_assets_catalog_resolution = "unavailable";
  } else {
    delete s.shared_assets_catalog_resolution;
  }
  if (s.credential_provider !== undefined && s.credential_provider !== null && s.credential_provider !== "") {
    const projection = projectCredentialProvider("llm_provider", s.credential_provider);
    s.credential_provider = projection.provider;
    s.credential_provider_valid = projection.provider_valid;
  }
  // credential 只保留可映射的逻辑字段
  if (s.credential_id) {
    const providerProjection = s.credential_provider === undefined
      || s.credential_provider === null
      || s.credential_provider === ""
      ? { provider: s.credential_provider ?? null }
      : projectCredentialProvider("llm_provider", s.credential_provider);
    s.credential_ref = {
      source_id: s.credential_id,
      name: s.credential_name ?? null,
      ...providerProjection,
    };
  }
  delete s.credential_id;
  delete s.credential_name;
  if (s.env_vars && typeof s.env_vars === "object") {
    const { safe, redacted_keys } = filterEnvVars(s.env_vars as Record<string, unknown>);
    s.env_vars = safe;
    if (redacted_keys.length) s.env_vars_redacted = redacted_keys;
  }
  return s;
}

export function parseTransferredDshTaskMode(value: unknown, label: string): "standard" | "ptc" {
  if (value === undefined || value === null) return "standard";
  if (value === "standard" || value === "ptc") return value;
  throw new Error(`${label}.dsh_task_mode 非法`);
}

/** RoleConfig 导入是写路径：未指定偏好为 NULL，leftover / 未知 fail closed。历史 Job 快照不走这里。 */
export function parseTransferredAgentCli(value: unknown, label: string): CurrentAgentCli | null {
  if (value === undefined || value === null || value === "") return null;
  const leftover = rejectNonCurrentAgentCli(value);
  if (leftover) throw new Error(`${label}.agent_cli: ${leftover}`);
  return value as CurrentAgentCli;
}

/** Project RoleConfig import has the same identity-free contract as its API. */
export function assertProjectRoleIdentityAbsent(value: Record<string, unknown>): void {
  if (Object.hasOwn(value, "agent_cli") || Object.hasOwn(value, "model")) {
    throw new Error("项目 RoleConfig 不接受 agent_cli / model；请使用项目 Agent 偏好");
  }
}

export const ACTIVE_JOB_STATUSES = [
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
] as const;

export function archiveJobStatus(status: string): {
  status: string;
  original_status: string;
} {
  if ((ACTIVE_JOB_STATUSES as readonly string[]).includes(status)) {
    return { status: "cancelled", original_status: status };
  }
  return { status, original_status: status };
}

import { createHash } from "node:crypto";
import type { FrozenSharedAssetsCatalogSummary } from "@deepsonar/shared-types";
import type { sql } from "../../db.js";
import type { SharedAssetSelection } from "./application.js";

const COMPACT_RETAIN_BASES = new Set([
  "explicit_user_input",
  "contract_required",
  "report_bound_source",
]);

function isCompactRetainedEntry(entry: Record<string, unknown>): boolean {
  if (entry.initial_delivery === true) return true;
  const reason = typeof entry.selection_reason === "string" ? entry.selection_reason : "";
  if (COMPACT_RETAIN_BASES.has(reason)) return true;
  return Array.isArray(entry.selection_basis)
    && entry.selection_basis.some((basis) => typeof basis === "string" && COMPACT_RETAIN_BASES.has(basis));
}

function isUnclassifiedEntry(entry: Record<string, unknown>): boolean {
  const cls = entry.classification && typeof entry.classification === "object" && !Array.isArray(entry.classification)
    ? entry.classification as Record<string, unknown>
    : null;
  if (!cls) return true;
  const hasFacet = (key: "domains" | "kinds" | "platforms") =>
    Array.isArray(cls[key]) && (cls[key] as unknown[]).length > 0;
  return !hasFacet("domains") && !hasFacet("kinds") && !hasFacet("platforms");
}

function stripHostFields(asset: SharedAssetSelection): SharedAssetSelection {
  const { blob_uri: _blobUri, ...safe } = asset;
  return safe;
}

/**
 * 基于基础选择摘要与完整规范化冻结条目元数据（生命周期、来源画布、工件角色、领域标签）
 * 计算外置冻结目录键，确保工件提升或元数据变更后新作业生成新目录而不复用旧条目。
 */
export function computeFrozenCatalogRevision(
  baseRevision: string,
  assets: readonly SharedAssetSelection[],
): string {
  if (!baseRevision || assets.length === 0) return baseRevision;
  const meta = assets
    .map((asset) => ({
      version_id: asset.version_id,
      lifecycle: asset.lifecycle ?? "project_reusable",
      source_canvas_id: asset.source_canvas_id ?? null,
      artifact_role: asset.artifact_role ?? "other",
      domain_tags: [...new Set((asset.domain_tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))].sort(),
      initial_delivery: Boolean(asset.initial_delivery),
      delivery_mode: asset.delivery_mode ?? "candidate",
      selection_reason: asset.selection_reason ?? "scope_candidate",
      selection_basis: [...new Set((asset.selection_basis ?? []).map((b) => String(b).trim()).filter(Boolean))].sort(),
    }))
    .sort((a, b) => (a.version_id < b.version_id ? -1 : a.version_id > b.version_id ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify({ base_revision: baseRevision, meta }))
    .digest("hex");
}

export function buildCompactSnapshotSharedAssets(
  assets: readonly SharedAssetSelection[],
  revision: string,
): {
  compactAssets: SharedAssetSelection[];
  catalogRef: string | null;
  catalogSummary: FrozenSharedAssetsCatalogSummary;
} {
  let initialDeliveryCount = 0;
  let explicitCount = 0;
  let unclassifiedCount = 0;
  let unclassifiedAgentCount = 0;
  const compactAssets: SharedAssetSelection[] = [];

  for (const asset of assets) {
    const record = asset as unknown as Record<string, unknown>;
    if (asset.initial_delivery === true) initialDeliveryCount += 1;
    const isExplicit = isCompactRetainedEntry(record);
    if (isExplicit) {
      explicitCount += 1;
      compactAssets.push(stripHostFields(asset));
    }
    if (isUnclassifiedEntry(record)) {
      unclassifiedCount += 1;
      if (asset.origin === "agent") unclassifiedAgentCount += 1;
    }
  }

  return {
    compactAssets,
    catalogRef: assets.length > 0 && revision ? revision : null,
    catalogSummary: {
      total_count: assets.length,
      initial_delivery_count: initialDeliveryCount,
      explicit_count: explicitCount,
      unclassified_count: unclassifiedCount,
      unclassified_agent_count: unclassifiedAgentCount,
    },
  };
}

/** 幂等写入内容寻址外置冻结目录；按 (project_id, selection_revision) 去重，严格剥离 blob_uri。 */
export async function upsertSharedAssetFrozenCatalog(
  db: typeof sql | import("postgres").ISql,
  projectId: string,
  selectionRevision: string,
  assets: readonly SharedAssetSelection[],
): Promise<void> {
  if (!selectionRevision || assets.length === 0) return;
  const sanitized = assets.map(stripHostFields);
  const exec = db as typeof sql;
  await exec`
    INSERT INTO shared_asset_frozen_catalogs (project_id, selection_revision, item_count, items_json)
    VALUES (${projectId}, ${selectionRevision}, ${sanitized.length}, ${exec.json(sanitized as unknown as import("postgres").JSONValue)})
    ON CONFLICT (project_id, selection_revision) DO NOTHING`;
}

export type LoadedFrozenCatalogResult =
  | { readonly found: true; readonly items: SharedAssetSelection[] }
  | { readonly found: false; readonly items: null };

export async function loadSharedAssetFrozenCatalog(
  db: typeof sql | import("postgres").ISql,
  projectId: string,
  selectionRevision: string,
): Promise<LoadedFrozenCatalogResult> {
  const exec = db as typeof sql;
  const [row] = await exec<Array<{ items_json: unknown }>>`
    SELECT items_json
    FROM shared_asset_frozen_catalogs
    WHERE project_id = ${projectId}
      AND selection_revision = ${selectionRevision}`;
  if (!row || !Array.isArray(row.items_json)) {
    return { found: false, items: null };
  }
  return { found: true, items: row.items_json as SharedAssetSelection[] };
}

export class SharedAssetFrozenCatalogUnavailableError extends Error {
  constructor(readonly selectionRevision: string) {
    super(`shared_asset_frozen_catalog_unavailable:${selectionRevision}`);
    this.name = "SharedAssetFrozenCatalogUnavailableError";
  }
}

/**
 * 统一还原作业快照的完整冻结候选清单：
 * - 含 `shared_assets_catalog_ref` 的新作业：查外置表；缺失时 fail-closed，绝不回退实时目录或伪装空数组。
 * - 无 `shared_assets_catalog_ref` 的历史旧作业：原样只读返回内联 `shared_assets`。
 */
export async function hydrateSnapshotSharedAssets(
  db: typeof sql | import("postgres").ISql,
  projectId: string,
  snapshot: {
    readonly shared_assets?: readonly SharedAssetSelection[] | readonly Record<string, unknown>[];
    readonly shared_assets_catalog_ref?: string | null;
  },
): Promise<Array<SharedAssetSelection | Record<string, unknown>>> {
  const ref = typeof snapshot.shared_assets_catalog_ref === "string" && snapshot.shared_assets_catalog_ref.trim()
    ? snapshot.shared_assets_catalog_ref.trim()
    : null;
  if (!ref) {
    return Array.isArray(snapshot.shared_assets)
      ? snapshot.shared_assets.filter((item): item is SharedAssetSelection | Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
      : [];
  }
  const loaded = await loadSharedAssetFrozenCatalog(db, projectId, ref);
  if (!loaded.found) {
    throw new SharedAssetFrozenCatalogUnavailableError(ref);
  }
  return loaded.items;
}

/**
 * Job-facing shared-asset catalog (mounted + workspace fallback copy).
 * Bytes are never embedded: Agent reads mount_path with normal file tools.
 * Scheduler materializes CAS blobs (local BlobStore or S3-compatible) before mount.
 */

export const SHARED_ASSETS_READONLY_ROOT = "/workspace/.deepsonar/shared";
export const SHARED_ASSETS_WORKSPACE_CATALOG = "/workspace/.deepsonar/shared-assets-catalog.json";
export const SHARED_ASSETS_MOUNT_CATALOG = `${SHARED_ASSETS_READONLY_ROOT}/catalog.json`;

export const SHARED_ASSET_ACCESS_GUIDE = {
  mode: "readonly_mount" as const,
  how: "read_mount_path",
  note:
    "This static catalog lists only initially delivered read-only files materialized at startup (never the full candidate set). Call list_shared_assets to browse authorized candidates with classification/preference ranking; only confirmed delivered items include read_path. Open read_path with normal Read/cat tools, or copy into /workspace for edits.",
  copy_hint: "cp <read_path> /workspace/<name>",
  forbid: [
    `Do not modify files under ${SHARED_ASSETS_READONLY_ROOT}`,
    "Do not publish_shared_asset from paths under .deepsonar/shared",
    "Do not call HTTP/S3/curl to fetch assets — Agent has no blob credentials",
  ],
};

export interface JobSharedAssetCatalogEntry {
  asset_id?: string;
  version_id?: string;
  version?: number;
  scope?: string;
  project_id?: string | null;
  finding_id?: string | null;
  key: string;
  sha256?: string;
  bytes?: number;
  content_type?: string;
  origin?: string;
  summary?: string | null;
  labels?: Record<string, string>;
  updated_at?: string | null;
  classification?: Record<string, unknown>;
  initial_delivery?: boolean;
  delivery_mode?: "delivered";
  mount_path: string;
  /** Alias of mount_path for agents that look for a "read" path. */
  read_path: string;
  [key: string]: unknown;
}

export interface JobSharedAssetCatalog {
  version: 1;
  scope: "initial_delivery_only";
  generated_at: string;
  revision: string | null;
  readonly: true;
  readonly_root: string;
  access: typeof SHARED_ASSET_ACCESS_GUIDE;
  assets: JobSharedAssetCatalogEntry[];
}

/**
 * 构造静态只读目录副本：严格剥离宿主私有字段（blob_uri 等），
 * 且仅保留初始已交付文件，绝不向沙箱静态目录写入未交付候选全集（ADR-0033 §3.2）。
 */
export function buildJobSharedAssetCatalog(input: {
  revision?: string | null;
  assets: Array<Record<string, unknown>>;
  generatedAt?: string;
  /** 默认 true：自动剔除 initial_delivery===false 或 delivery_mode==='candidate' 的未交付候选。 */
  initialDeliveryOnly?: boolean;
}): JobSharedAssetCatalog {
  const initialOnly = input.initialDeliveryOnly !== false;
  const filtered = initialOnly
    ? input.assets.filter((raw) => raw.initial_delivery !== false && raw.delivery_mode !== "candidate")
    : input.assets;
  const assets: JobSharedAssetCatalogEntry[] = filtered.map((raw) => {
    const {
      blob_uri: _blobUri,
      storage_path: _storagePath,
      host_path: _hostPath,
      credentials: _credentials,
      ...rest
    } = raw;
    const mountPath = typeof rest.mount_path === "string" && rest.mount_path
      ? rest.mount_path
      : `${SHARED_ASSETS_READONLY_ROOT}/unknown`;
    const labels = (rest.labels && typeof rest.labels === "object" && !Array.isArray(rest.labels))
      ? rest.labels as Record<string, string>
      : undefined;
    const summary = typeof rest.summary === "string" && rest.summary.trim()
      ? rest.summary.trim()
      : typeof labels?.summary === "string" && labels.summary.trim()
        ? labels.summary.trim()
        : undefined;
    const updatedAt = rest.updated_at instanceof Date
      ? rest.updated_at.toISOString()
      : typeof rest.updated_at === "string" && rest.updated_at.trim()
        ? rest.updated_at
        : undefined;
    return {
      ...rest,
      key: typeof rest.key === "string" ? rest.key : "unknown",
      ...(summary ? { summary } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
      initial_delivery: true,
      delivery_mode: "delivered" as const,
      mount_path: mountPath,
      read_path: mountPath,
    } as JobSharedAssetCatalogEntry;
  });
  return {
    version: 1,
    scope: "initial_delivery_only",
    generated_at: input.generatedAt ?? new Date().toISOString(),
    revision: input.revision ?? null,
    readonly: true,
    readonly_root: SHARED_ASSETS_READONLY_ROOT,
    access: SHARED_ASSET_ACCESS_GUIDE,
    assets,
  };
}

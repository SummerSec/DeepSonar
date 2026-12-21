/**
 * Job-facing shared-asset catalog (initial delivered snapshot only).
 * Static catalog files NEVER include undelivered candidates or fabricated read paths;
 * live candidate discovery and on-demand delivery go through governed Control APIs.
 */

export const SHARED_ASSETS_READONLY_ROOT = "/workspace/.deepsonar/shared";
export const SHARED_ASSETS_WORKSPACE_CATALOG = "/workspace/.deepsonar/shared-assets-catalog.json";
export const SHARED_ASSETS_MOUNT_CATALOG = `${SHARED_ASSETS_READONLY_ROOT}/catalog.json`;

export const SHARED_ASSET_ACCESS_GUIDE = {
  mode: "on_demand_readonly" as const,
  how: "list_then_request_or_read_delivered",
  note:
    "Static catalog.json lists ONLY initial delivered files at generated_at. Call list_shared_assets for the full authorized candidate list and live delivery status. When authorized, call request_shared_asset with exact (version_id, content_sha256) to deliver a candidate into the read-only mount; open read_path only for confirmed delivered entries, or copy into /workspace for edits.",
  copy_hint: "cp <read_path> /workspace/<name>",
  forbid: [
    `Do not modify files under ${SHARED_ASSETS_READONLY_ROOT}`,
    "Do not publish_shared_asset from paths under .deepsonar/shared",
    "Do not guess paths for undelivered candidates or call HTTP/S3/curl to fetch assets — Agent has no blob credentials",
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
  content_sha256?: string;
  bytes?: number;
  content_type?: string;
  origin?: string;
  summary?: string | null;
  labels?: Record<string, string>;
  updated_at?: string | null;
  delivered: true;
  mount_path: string;
  /** Alias of mount_path for confirmed delivered entries only. */
  read_path: string;
  [key: string]: unknown;
}

export interface JobSharedAssetCatalog {
  version: 1;
  delivery_mode: "on_demand_readonly";
  generated_at: string;
  revision: string | null;
  readonly: true;
  readonly_root: string;
  candidate_count: number;
  initial_delivered_count: number;
  on_demand_enabled: boolean;
  access: typeof SHARED_ASSET_ACCESS_GUIDE;
  assets: JobSharedAssetCatalogEntry[];
}

/** Strip host-only fields (blob_uri) and emit ONLY initial delivered entries with explicit generated_at. */
export function buildJobSharedAssetCatalog(input: {
  revision?: string | null;
  /** Initial delivered files ONLY — never pass undelivered candidates. */
  assets: Array<Record<string, unknown>>;
  candidateCount?: number;
  generatedAt?: string;
  onDemandEnabled?: boolean;
}): JobSharedAssetCatalog {
  const deliveredAssets = input.assets.filter((raw) => raw.delivered !== false);
  const assets: JobSharedAssetCatalogEntry[] = deliveredAssets.map((raw) => {
    const { blob_uri: _blobUri, ...rest } = raw;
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
    const contentSha256 = typeof rest.content_sha256 === "string"
      ? rest.content_sha256
      : typeof rest.sha256 === "string"
        ? rest.sha256
        : undefined;
    return {
      ...rest,
      key: typeof rest.key === "string" ? rest.key : "unknown",
      ...(contentSha256 ? { content_sha256: contentSha256 } : {}),
      ...(summary ? { summary } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
      delivered: true as const,
      mount_path: mountPath,
      read_path: mountPath,
    } as JobSharedAssetCatalogEntry;
  });
  const candidateCount = typeof input.candidateCount === "number" && Number.isSafeInteger(input.candidateCount) && input.candidateCount >= assets.length
    ? input.candidateCount
    : assets.length;
  return {
    version: 1,
    delivery_mode: "on_demand_readonly",
    generated_at: input.generatedAt ?? new Date().toISOString(),
    revision: input.revision ?? null,
    readonly: true,
    readonly_root: SHARED_ASSETS_READONLY_ROOT,
    candidate_count: candidateCount,
    initial_delivered_count: assets.length,
    on_demand_enabled: input.onDemandEnabled === true,
    access: SHARED_ASSET_ACCESS_GUIDE,
    assets,
  };
}

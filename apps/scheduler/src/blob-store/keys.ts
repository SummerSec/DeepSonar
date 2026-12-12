/**
 * Managed CAS blob keys are logical paths, independent of the backend.
 * DB `blob_uri` uses the same form for fs and S3-compatible stores.
 */

const SHARED_ASSET_BLOB_URI_RE = /^shared-assets\/sha256\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const WORKSPACE_SNAPSHOT_BLOB_URI_RE = /^workspace-snapshots\/sha256\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const TRAFFIC_EVIDENCE_BLOB_URI_RE =
  /^traffic-evidence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const UUID_LOWER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function sharedAssetBlobUri(sha256: string): string {
  const hex = sha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("invalid_asset_blob_sha256");
  return `shared-assets/sha256/${hex.slice(0, 2)}/${hex}`;
}

export function workspaceSnapshotBlobUri(sha256: string): string {
  const hex = sha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("invalid_workspace_snapshot_blob_sha256");
  return `workspace-snapshots/sha256/${hex.slice(0, 2)}/${hex}`;
}

export function trafficEvidenceBlobUri(projectId: string, attemptId: string, sha256: string): string {
  const pid = projectId.trim().toLowerCase();
  const aid = attemptId.trim().toLowerCase();
  const hex = sha256.trim().toLowerCase();
  if (!UUID_LOWER_RE.test(pid) || !UUID_LOWER_RE.test(aid)) throw new Error("invalid_traffic_blob_scope");
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("invalid_traffic_blob_sha256");
  return `traffic-evidence/${pid}/${aid}/${hex.slice(0, 2)}/${hex}`;
}

export function assertSharedAssetBlobUri(blobUri: string): string {
  const normalized = blobUri.replaceAll("\\", "/").replace(/^\/+/, "");
  const match = SHARED_ASSET_BLOB_URI_RE.exec(normalized);
  if (!match) throw new Error("invalid_asset_blob_uri");
  if (match[1] !== match[2]!.slice(0, 2)) throw new Error("invalid_asset_blob_uri");
  return normalized;
}

export function assertWorkspaceSnapshotBlobUri(blobUri: string): string {
  const normalized = blobUri.replaceAll("\\", "/").replace(/^\/+/, "");
  const match = WORKSPACE_SNAPSHOT_BLOB_URI_RE.exec(normalized);
  if (!match) throw new Error("invalid_workspace_snapshot_blob_uri");
  if (match[1] !== match[2]!.slice(0, 2)) throw new Error("invalid_workspace_snapshot_blob_uri");
  return normalized;
}

export function assertTrafficEvidenceBlobUri(blobUri: string): string {
  const normalized = blobUri.replaceAll("\\", "/").replace(/^\/+/, "");
  const match = TRAFFIC_EVIDENCE_BLOB_URI_RE.exec(normalized);
  if (!match) throw new Error("invalid_traffic_blob_uri");
  if (match[3] !== match[4]!.slice(0, 2)) throw new Error("invalid_traffic_blob_uri");
  return normalized;
}

export function assertManagedBlobUri(blobUri: string): string {
  const normalized = blobUri.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.startsWith("workspace-snapshots/")) return assertWorkspaceSnapshotBlobUri(normalized);
  if (normalized.startsWith("traffic-evidence/")) return assertTrafficEvidenceBlobUri(normalized);
  return assertSharedAssetBlobUri(normalized);
}

export function objectKeyFor(prefix: string, blobUri: string): string {
  const key = assertManagedBlobUri(blobUri);
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  return trimmed ? `${trimmed}/${key}` : key;
}

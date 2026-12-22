import type { WorkspaceSnapshotKind, WorkspaceSnapshotOrigin, WorkspaceSnapshotStatus } from "@deepsonar/shared-types";
import { apiFetch, getLocalToken } from "./api";

export interface WorkspaceSnapshotItem {
  id: string;
  project_id: string;
  canvas_id: string;
  kind: WorkspaceSnapshotKind;
  snapshot_version: number;
  content_sha256: string;
  manifest_sha256: string;
  archive_bytes: number;
  unpacked_bytes: number;
  file_count: number;
  mount_path: string;
  source_meta_json: Record<string, unknown>;
  labels_json: Record<string, string>;
  origin: WorkspaceSnapshotOrigin;
  status: WorkspaceSnapshotStatus;
  revoked_at: string | null;
  revoked_reason: string | null;
  archived_at: string | null;
  created_by: string;
  created_by_job_id: string | null;
  created_at: string;
  active_ref_count: number;
  total_ref_count: number;
  authoritative_truth: false;
  is_finding: false;
}

export interface WorkspaceSnapshotListResponse {
  items: WorkspaceSnapshotItem[];
  limit: number;
  offset: number;
}

export interface WorkspaceSnapshotRevokeResult {
  snapshot: WorkspaceSnapshotItem;
  active_ref_count: number;
  new_delivery_blocked: boolean;
  existing_running_jobs_not_recalled: boolean;
}

export interface WorkspaceSnapshotArchiveResult {
  snapshot: WorkspaceSnapshotItem;
  active_ref_count: number;
}

export const WORKSPACE_SNAPSHOT_KIND_LABEL: Record<WorkspaceSnapshotKind, string> = {
  source_baseline: "源码基线",
  build_and_index_cache: "构建与索引缓存",
  analysis_context: "深度分析上下文",
};

export const WORKSPACE_SNAPSHOT_STATUS_LABEL: Record<WorkspaceSnapshotStatus, string> = {
  active: "生效中",
  archived: "已归档",
  revoked: "已撤销",
};

export const WORKSPACE_SNAPSHOT_ORIGIN_LABEL: Record<WorkspaceSnapshotOrigin, string> = {
  human: "人工上传",
  agent: "Worker 发布",
  system: "系统预处理",
};

export function formatSnapshotBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const token = getLocalToken();
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(extra ?? {}),
  };
}

async function parseErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { message?: string; error?: string };
    return body.message || body.error || fallback;
  } catch {
    return fallback;
  }
}

export const workspaceSnapshotsApi = {
  async list(
    projectId: string,
    canvasId: string,
    params: { kind?: WorkspaceSnapshotKind; includeInactive?: boolean; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<WorkspaceSnapshotListResponse> {
    const query = new URLSearchParams();
    if (params.kind) query.set("kind", params.kind);
    if (params.includeInactive) query.set("include_inactive", "true");
    if (params.limit != null) query.set("limit", String(params.limit));
    if (params.offset != null) query.set("offset", String(params.offset));
    const qs = query.toString();
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots${qs ? `?${qs}` : ""}`;
    const response = await apiFetch(url, { headers: authHeaders(), signal });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, "工作区快照列表读取失败"));
    }
    return response.json() as Promise<WorkspaceSnapshotListResponse>;
  },

  async archive(projectId: string, canvasId: string, snapshotId: string): Promise<WorkspaceSnapshotArchiveResult> {
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots/${encodeURIComponent(snapshotId)}/archive`;
    const response = await apiFetch(url, { method: "POST", headers: authHeaders() });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, "工作区快照归档失败"));
    }
    return response.json() as Promise<WorkspaceSnapshotArchiveResult>;
  },

  async revoke(
    projectId: string,
    canvasId: string,
    snapshotId: string,
    reason?: string,
  ): Promise<WorkspaceSnapshotRevokeResult> {
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots/${encodeURIComponent(snapshotId)}/revoke`;
    const response = await apiFetch(url, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(reason?.trim() ? { reason: reason.trim() } : {}),
    });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, "工作区快照撤销失败"));
    }
    return response.json() as Promise<WorkspaceSnapshotRevokeResult>;
  },

  async downloadArchive(projectId: string, canvasId: string, item: WorkspaceSnapshotItem): Promise<void> {
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots/${encodeURIComponent(item.id)}/archive`;
    const response = await apiFetch(url, { headers: authHeaders() });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, "工作区快照归档下载失败"));
    }
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `${item.kind.replaceAll("_", "-")}-v${item.snapshot_version}-${item.content_sha256.slice(0, 12)}.tar.gz`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  },
};

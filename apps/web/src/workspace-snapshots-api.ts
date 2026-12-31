import type { WorkspaceSnapshotKind, WorkspaceSnapshotOrigin, WorkspaceSnapshotStatus } from "@deepsonar/shared-types";
import { authFetch } from "./auth-session";
import {
  extractJsonErrorDetail,
  isProjectWorkspaceSnapshotListShape,
  isWorkspaceSnapshotListShape,
  parseValidatedJsonRecord,
  readOptionalJsonRecord,
} from "./api-response-guard";

export class WorkspaceSnapshotHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "WorkspaceSnapshotHttpError";
    this.status = status;
  }
}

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

export interface ProjectWorkspaceSnapshotItem extends WorkspaceSnapshotItem {
  canvas_title: string | null;
}

export interface ProjectWorkspaceSnapshotListResponse {
  project_id: string;
  items: ProjectWorkspaceSnapshotItem[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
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

export function snapshotRetentionLabel(item: Pick<WorkspaceSnapshotItem, "total_ref_count">): string {
  return item.total_ref_count > 0 ? "只读审计" : "宽限期后清理";
}

export function snapshotArchivePrompt(item: WorkspaceSnapshotItem) {
  const retention = item.total_ref_count > 0
    ? "已有作业挂载记录，快照和内容将保留供只读审计。"
    : "没有作业引用，宽限期后将永久清理快照和未共享的内容。";
  return {
    title: `归档${WORKSPACE_SNAPSHOT_KIND_LABEL[item.kind]} v${item.snapshot_version}？`,
    description: `归档后无法恢复。系统将释放配额并回收只读卷。${retention}`,
    confirmLabel: "归档快照",
    tone: item.total_ref_count === 0 ? "danger" as const : "default" as const,
  };
}

export function formatSnapshotBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

async function throwResponseError(response: Response, fallback: string): Promise<never> {
  const { message } = extractJsonErrorDetail(await readOptionalJsonRecord(response));
  throw new WorkspaceSnapshotHttpError(message || fallback, response.status);
}

export const workspaceSnapshotsApi = {
  async listByProject(
    projectId: string,
    params: {
      kind?: WorkspaceSnapshotKind;
      status?: WorkspaceSnapshotStatus;
      canvasId?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ProjectWorkspaceSnapshotListResponse> {
    const query = new URLSearchParams();
    if (params.kind) query.set("kind", params.kind);
    if (params.status) query.set("status", params.status);
    if (params.canvasId) query.set("canvas_id", params.canvasId);
    if (params.limit != null) query.set("limit", String(params.limit));
    if (params.offset != null) query.set("offset", String(params.offset));
    const qs = query.toString();
    const url = `/api/projects/${encodeURIComponent(projectId)}/workspace-snapshots${qs ? `?${qs}` : ""}`;
    const response = await authFetch(url, { signal });
    if (!response.ok) {
      await throwResponseError(response, "项目工作区快照列表读取失败");
    }
    return parseValidatedJsonRecord<ProjectWorkspaceSnapshotListResponse>(
      response,
      url,
      isProjectWorkspaceSnapshotListShape,
      "项目工作区快照列表",
    );
  },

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
    const response = await authFetch(url, { signal });
    if (!response.ok) {
      await throwResponseError(response, "工作区快照列表读取失败");
    }
    return parseValidatedJsonRecord<WorkspaceSnapshotListResponse>(response, url, isWorkspaceSnapshotListShape, "工作区快照列表");
  },

  async archive(projectId: string, canvasId: string, snapshotId: string): Promise<WorkspaceSnapshotArchiveResult> {
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots/${encodeURIComponent(snapshotId)}/archive`;
    const response = await authFetch(url, { method: "POST" });
    if (!response.ok) {
      await throwResponseError(response, "工作区快照归档失败");
    }
    return parseValidatedJsonRecord<WorkspaceSnapshotArchiveResult>(response, url, undefined, "工作区快照归档结果");
  },

  async revoke(
    projectId: string,
    canvasId: string,
    snapshotId: string,
    reason?: string,
  ): Promise<WorkspaceSnapshotRevokeResult> {
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots/${encodeURIComponent(snapshotId)}/revoke`;
    const response = await authFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reason?.trim() ? { reason: reason.trim() } : {}),
    });
    if (!response.ok) {
      await throwResponseError(response, "工作区快照撤销失败");
    }
    return parseValidatedJsonRecord<WorkspaceSnapshotRevokeResult>(response, url, undefined, "工作区快照撤销结果");
  },

  async downloadArchive(
    projectId: string,
    canvasId: string,
    item: Pick<WorkspaceSnapshotItem, "id" | "kind" | "snapshot_version" | "content_sha256">,
  ): Promise<void> {
    const url = `/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/workspace-snapshots/${encodeURIComponent(item.id)}/archive`;
    const response = await authFetch(url);
    if (!response.ok) {
      await throwResponseError(response, "工作区快照归档下载失败");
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

import { SupportToolRequestResponse } from "@deepsonar/shared-types";
import type {
  CreateHumanToolRequestBody,
  ReviewToolRequestBody,
  RuntimeImageToolRequestsResponse,
  RuntimeImageToolsObservabilityResponse,
  RuntimeToolKind,
  RuntimeToolObservationStatus,
  RuntimeToolRequestStatus,
  SupportToolRequestBody,
} from "@deepsonar/shared-types";
import {
  extractJsonErrorDetail,
  parseValidatedJsonRecord,
  readOptionalJsonRecord,
} from "../../api-response-guard";
import { authFetch } from "../../auth-session";

export class RuntimeImageToolsHttpError extends Error {
  readonly status: number;
  readonly errorCode: string | null;

  constructor(status: number, message: string, errorCode: string | null = null) {
    super(message);
    this.name = "RuntimeImageToolsHttpError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

async function readJsonOrThrow<T extends object>(
  res: Response,
  path: string,
  fallbackMessage: string,
  validate?: (value: Record<string, unknown>) => boolean,
): Promise<T> {
  if (!res.ok) {
    const body = await readOptionalJsonRecord(res);
    const detail = extractJsonErrorDetail(body);
    throw new RuntimeImageToolsHttpError(
      res.status,
      detail.message ?? fallbackMessage,
      detail.errorCode,
    );
  }
  return parseValidatedJsonRecord<T>(res, path, validate);
}

export interface FetchRuntimeImageToolsObservabilityParams {
  projectId?: string;
  imageKey?: string;
  versionId?: string;
  status?: RuntimeToolObservationStatus;
  search?: string;
  includeHistorical?: boolean;
  signal?: AbortSignal;
}

export async function fetchRuntimeImageToolsObservability(
  params: FetchRuntimeImageToolsObservabilityParams = {},
): Promise<RuntimeImageToolsObservabilityResponse> {
  const qs = new URLSearchParams();
  if (params.projectId) qs.set("project_id", params.projectId);
  if (params.imageKey) qs.set("image_key", params.imageKey);
  if (params.versionId) qs.set("version_id", params.versionId);
  if (params.status) qs.set("status", params.status);
  if (params.search?.trim()) qs.set("search", params.search.trim());
  if (params.includeHistorical) qs.set("include_historical", "true");
  const query = qs.toString();
  const path = `/runtime-images/tools/observability${query ? `?${query}` : ""}`;
  const res = await authFetch(path, {
    signal: params.signal,
  });
  return readJsonOrThrow<RuntimeImageToolsObservabilityResponse>(res, path, `获取镜像工具观测失败（HTTP ${res.status}）`);
}

export interface FetchRuntimeImageToolRequestsParams {
  projectId?: string;
  targetImageKey?: string;
  status?: RuntimeToolRequestStatus;
  toolKind?: RuntimeToolKind;
  search?: string;
  sort?: "jobs" | "projects" | "newest";
  signal?: AbortSignal;
}

export async function fetchRuntimeImageToolRequests(
  params: FetchRuntimeImageToolRequestsParams = {},
): Promise<RuntimeImageToolRequestsResponse> {
  const qs = new URLSearchParams();
  if (params.projectId) qs.set("project_id", params.projectId);
  if (params.targetImageKey) qs.set("target_image_key", params.targetImageKey);
  if (params.status) qs.set("status", params.status);
  if (params.toolKind) qs.set("tool_kind", params.toolKind);
  if (params.search?.trim()) qs.set("search", params.search.trim());
  if (params.sort) qs.set("sort", params.sort);
  const query = qs.toString();
  const path = `/runtime-images/tool-requests${query ? `?${query}` : ""}`;
  const res = await authFetch(path, {
    signal: params.signal,
  });
  return readJsonOrThrow<RuntimeImageToolRequestsResponse>(res, path, `获取镜像工具需求列表失败（HTTP ${res.status}）`);
}

export async function createRuntimeImageToolRequest(
  body: CreateHumanToolRequestBody,
): Promise<{ ok: boolean; action: string; request_id: string; status: string }> {
  const path = "/runtime-images/tool-requests";
  const res = await authFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return readJsonOrThrow(res, path, `提交镜像工具需求失败（HTTP ${res.status}）`);
}

export async function supportRuntimeImageToolRequest(
  id: string,
  body: SupportToolRequestBody = {},
): Promise<SupportToolRequestResponse> {
  const path = `/runtime-images/tool-requests/${encodeURIComponent(id)}/support`;
  const res = await authFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return readJsonOrThrow(res, path, `认同镜像工具需求失败（HTTP ${res.status}）`,
    (value) => SupportToolRequestResponse.safeParse(value).success,
  );
}

export async function reviewRuntimeImageToolRequest(
  id: string,
  body: ReviewToolRequestBody,
): Promise<{ ok: boolean; request_id: string; status: string; merged_into_id: string | null }> {
  const path = `/runtime-images/tool-requests/${encodeURIComponent(id)}/review`;
  const res = await authFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return readJsonOrThrow(res, path, `审议镜像工具需求失败（HTTP ${res.status}）`);
}

/**
 * #1698 暴露面树（Surface Tree）只读 API 封装与细粒度权限判定。
 *
 * 设计边界：
 * - 独立于 `apps/web/src/api.ts`，避免大文件冲突；
 * - 全部请求支持 `AbortSignal`，遇 401/403 抛出带状态码的 `ApiRequestError`；
 * - 仅调用只读查询端点，绝不写入 `canvas_coverage_items`。
 */
import type { CoverageItemStatus, CoverageSurfaceKind } from "@deepsonar/shared-types";
import {
  apiFetch,
  getLocalToken,
  type AuthMe,
  type FindingSummary,
  type PageEnvelope,
} from "../api";
import type { TrafficQueryResponse } from "../traffic-audit-api";
import { ApiRequestError, parseRetryAfterSec, type ApiErrorBody } from "../login-error";

export type TaskTrafficCaptureState = TrafficQueryResponse["capture_state"];

export interface CoverageFrontierSummary {
  untested: number;
  in_progress: number;
  tested: number;
  blocked: number;
  ruled_out: number;
  total: number;
}

export interface CoverageFrontierItem {
  id: string;
  project_id: string;
  canvas_id: string;
  item_key: string;
  surface_kind: CoverageSurfaceKind;
  title: string;
  status: CoverageItemStatus;
  source_job_id: string | null;
  last_job_id: string | null;
  evidence_fact_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface CanvasCoverageResponse {
  canvas_id: string;
  items: CoverageFrontierItem[];
  summary: CoverageFrontierSummary;
  filtered_total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}

export type SurfaceTrafficStatusClass = "1xx" | "2xx" | "3xx" | "4xx" | "5xx" | "other";

export type SurfaceTrafficMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS"
  | "TRACE"
  | "CONNECT"
  | "OTHER";

export interface SurfaceTrafficObservation {
  host: string;
  normalized_path: string;
  observation_count: number;
  methods: SurfaceTrafficMethod[];
  status_classes: SurfaceTrafficStatusClass[];
  status_counts: Partial<Record<SurfaceTrafficStatusClass, number>>;
  last_observed_at: string;
}

export interface SurfaceTrafficUnmatchedSummary {
  observation_count: number;
  methods: SurfaceTrafficMethod[];
  status_classes: SurfaceTrafficStatusClass[];
  status_counts: Partial<Record<SurfaceTrafficStatusClass, number>>;
  last_observed_at: string;
}

export interface CanvasSurfaceTrafficResponse {
  canvas_id: string;
  readonly: true;
  source: "traffic_audit_target";
  capture_state: TaskTrafficCaptureState;
  items: SurfaceTrafficObservation[];
  total_paths: number;
  total_observations: number;
  matched_observations?: number;
  unmatched_observations?: number;
  unmatched_summary?: SurfaceTrafficUnmatchedSummary;
  scanned_records: number;
  truncated: boolean;
}

export interface SurfaceFindingsResult {
  items: FindingSummary[];
  truncated: boolean;
}

export interface SurfacePermissions {
  canReadTasks: boolean;
  canReadFindings: boolean;
  /** 用于触发权限变化重置的稳定签名 */
  signature: string;
}

/**
 * 解析当前主体在暴露面树上的细粒度读取权限：
 * - 显式区分 `tasks:read` 与 `findings:read`；
 * - 同项目细粒度权限分裂（仅有 `tasks:read`、无 `findings:read`）时，仅放行覆盖树与流量观测，隐藏 Finding 层。
 */
export function resolveSurfacePermissions(me: AuthMe | null | undefined): SurfacePermissions {
  if (!me) {
    return { canReadTasks: true, canReadFindings: true, signature: "unknown" };
  }
  if (!me.auth_required) {
    return { canReadTasks: true, canReadFindings: true, signature: "auth_disabled" };
  }
  if (!me.authenticated || !me.actor) {
    return { canReadTasks: false, canReadFindings: false, signature: "unauthenticated" };
  }
  const scopes = Array.isArray(me.actor.scopes) ? me.actor.scopes : [];
  if (scopes.length === 0) {
    // 用户刚登录瞬间的过渡态（authMe 尚未返回 scopes）；由后端权威裁决，401/403 会立即清空
    if (me.actor.type === "user" && me.actor.role) {
      return {
        canReadTasks: true,
        canReadFindings: true,
        signature: `user:${me.actor.name}:${me.actor.role}:pending`,
      };
    }
    return {
      canReadTasks: false,
      canReadFindings: false,
      signature: `${me.actor.type}:${me.actor.name}:none`,
    };
  }
  const hasScope = (scope: string) => scopes.includes("admin") || scopes.includes(scope);
  const canReadTasks = hasScope("tasks:read");
  const canReadFindings = hasScope("findings:read");
  const sortedScopes = [...new Set(scopes)].sort().join(",");
  return {
    canReadTasks,
    canReadFindings,
    signature: `${me.actor.type}:${me.actor.name}:${me.actor.project_id ?? "*"}:${sortedScopes}`,
  };
}

export function isAuthRejectedError(error: unknown): boolean {
  if (error instanceof ApiRequestError) {
    return error.status === 401 || error.status === 403;
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

function buildAuthHeaders(): Record<string, string> {
  const token = getLocalToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(`/api${path}`, {
    method: "GET",
    headers: buildAuthHeaders(),
    signal,
  });
  if (!response.ok) {
    let errorBody: ApiErrorBody | null = null;
    try {
      errorBody = (await response.json()) as ApiErrorBody;
    } catch {
      /* 忽略非 JSON 错误体 */
    }
    throw new ApiRequestError({
      method: "GET",
      path,
      status: response.status,
      errorCode: errorBody?.error_code ?? null,
      serverMessage: errorBody?.error ?? errorBody?.message ?? null,
      retryAfterSec: parseRetryAfterSec(errorBody, response.headers.get("retry-after")),
    });
  }
  return response.json() as Promise<T>;
}

const MAX_FINDING_PAGES = 4;
const FINDING_PAGE_LIMIT = 50;

export const surfaceTreeApi = {
  async getCoverage(
    canvasId: string,
    params: {
      status?: CoverageItemStatus;
      surface_kind?: CoverageSurfaceKind;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<CanvasCoverageResponse> {
    const query = new URLSearchParams();
    if (params.status) query.set("status", params.status);
    if (params.surface_kind) query.set("surface_kind", params.surface_kind);
    if (params.limit != null) query.set("limit", String(params.limit));
    if (params.offset != null) query.set("offset", String(params.offset));
    const qs = query.toString();
    return requestJson<CanvasCoverageResponse>(
      `/canvases/${encodeURIComponent(canvasId)}/coverage${qs ? `?${qs}` : ""}`,
      signal,
    );
  },

  async getSurfaceTraffic(
    canvasId: string,
    params: { limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<CanvasSurfaceTrafficResponse> {
    const query = new URLSearchParams();
    if (params.limit != null) query.set("limit", String(params.limit));
    const qs = query.toString();
    return requestJson<CanvasSurfaceTrafficResponse>(
      `/canvases/${encodeURIComponent(canvasId)}/surface-traffic${qs ? `?${qs}` : ""}`,
      signal,
    );
  },

  async listCanvasFindings(
    canvasId: string,
    signal?: AbortSignal,
  ): Promise<SurfaceFindingsResult> {
    const items: FindingSummary[] = [];
    const seenCursors = new Set<string>();
    let after: string | null = null;
    let truncated = false;

    for (let pageIndex = 0; pageIndex < MAX_FINDING_PAGES; pageIndex += 1) {
      const query = new URLSearchParams({
        canvas_id: canvasId,
        limit: String(FINDING_PAGE_LIMIT),
      });
      if (after) query.set("after", after);
      const page = await requestJson<PageEnvelope<FindingSummary>>(
        `/findings?${query.toString()}`,
        signal,
      );
      items.push(...page.items);
      if (!page.has_more || !page.next_cursor) {
        return { items, truncated: false };
      }
      if (seenCursors.has(page.next_cursor)) {
        return { items, truncated: true };
      }
      seenCursors.add(page.next_cursor);
      after = page.next_cursor;
      truncated = true;
    }

    return { items, truncated };
  },
};

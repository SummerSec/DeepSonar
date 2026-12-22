/**
 * Standalone read-only API client for delivery baseline summaries.
 * Kept separate from apps/web/src/api.ts to avoid bloating the main contract file.
 */

import type {
  DeliveryBaselineStatus,
  DeliverySummaryResponse,
  DeliveryVerdict,
} from "@deepsonar/shared-types";
import { getLocalToken } from "./api";
import { ApiRequestError } from "./login-error";

export interface DeliverySummaryFilters {
  delivery_batch?: string;
  baseline_status?: DeliveryBaselineStatus | "";
  delivery_verdict?: DeliveryVerdict | "";
  search?: string;
  limit?: number;
}

function buildHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = getLocalToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

async function requestJson<T>(
  path: string,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: "GET",
    headers: buildHeaders(),
    signal: options.signal,
  });
  if (!response.ok) {
    let payload: Record<string, unknown> = {};
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const message = typeof payload.error === "string" && payload.error.trim()
      ? payload.error
      : `请求失败（HTTP ${response.status}）`;
    throw new ApiRequestError({
      method: "GET",
      path,
      status: response.status,
      errorCode: typeof payload.error_code === "string" ? payload.error_code : null,
      serverMessage: message,
    });
  }
  return (await response.json()) as T;
}

export const deliveryAutomationApi = {
  getProjectDeliverySummary(
    projectId: string,
    filters: DeliverySummaryFilters = {},
    signal?: AbortSignal,
  ): Promise<DeliverySummaryResponse> {
    const q = buildQuery({
      delivery_batch: filters.delivery_batch,
      baseline_status: filters.baseline_status,
      delivery_verdict: filters.delivery_verdict,
      search: filters.search,
      limit: filters.limit,
    });
    return requestJson(`/projects/${encodeURIComponent(projectId)}/delivery-summary${q}`, { signal });
  },

  getGlobalDeliverySummary(
    filters: DeliverySummaryFilters & { project_id?: string } = {},
    signal?: AbortSignal,
  ): Promise<DeliverySummaryResponse> {
    const q = buildQuery({
      project_id: filters.project_id,
      delivery_batch: filters.delivery_batch,
      baseline_status: filters.baseline_status,
      delivery_verdict: filters.delivery_verdict,
      search: filters.search,
      limit: filters.limit,
    });
    return requestJson(`/delivery-summary${q}`, { signal });
  },
};

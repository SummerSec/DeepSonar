/**
 * Standalone API client for project delivery automation rules, immutable receipts,
 * and strictly read-only delivery baseline summaries.
 * Kept separate from apps/web/src/api.ts to avoid bloating the main contract file.
 */

import type {
  AutomationEventType,
  AutomationPrecondition,
  AutomationReceiptOutcome,
  AutomationReceiptTriggerKind,
  AutomationRuleTemplate,
  AutomationTriggerKind,
  AutomationWorkDedupeMode,
  CreateAutomationRuleBody,
  DeliveryBaselineStatus,
  DeliverySummaryResponse,
  DeliveryVerdict,
  ManualTriggerAutomationRuleBody,
  PatchAutomationRuleBody,
} from "@deepsonar/shared-types";
import { apiFetch, getLocalToken } from "./api";
import { ApiRequestError } from "./login-error";

export interface AutomationRuleItem {
  id: string;
  project_id: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger_kind: AutomationTriggerKind;
  cron_expr: string | null;
  timezone: string | null;
  misfire_grace_seconds: number;
  next_fire_at: string | null;
  last_evaluated_slot_at: string | null;
  event_type: AutomationEventType | null;
  event_filter: {
    logical_key_prefix?: string;
    asset_id?: string;
    object_key?: string;
    delivery_batch?: string;
    check_item_key?: string;
  };
  work_dedupe_mode: AutomationWorkDedupeMode;
  allow_automation_chain: boolean;
  max_chain_depth: number;
  max_dispatches_per_window: number;
  dispatch_window_seconds: number;
  precondition: AutomationPrecondition | null;
  template: AutomationRuleTemplate;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  stats: {
    created: number;
    deduplicated: number;
    skipped: number;
    blocked: number;
    last_receipt_at: string | null;
  };
}

export interface AutomationReceiptItem {
  id: string;
  project_id: string;
  rule_id: string | null;
  rule_name_snapshot: string;
  trigger_kind: AutomationReceiptTriggerKind;
  outcome: AutomationReceiptOutcome;
  reason_code: string | null;
  reason_detail: string | null;
  schedule_slot: string | null;
  source_event_key: string | null;
  delivery_batch: string | null;
  object_key: string | null;
  target_asset_id: string | null;
  target_version: string | null;
  check_item_key: string | null;
  work_dedupe_key: string | null;
  manual_override_seq: number;
  manual_override_reason: string | null;
  triggered_by: string;
  root_trigger_id: string;
  parent_receipt_id: string | null;
  trigger_depth: number;
  ancestor_rule_ids: string[];
  canvas_id: string | null;
  job_id: string | null;
  reused_receipt_id: string | null;
  source_payload_json: Record<string, unknown>;
  created_at: string;
}

export interface ManualTriggerResponse {
  receipt: AutomationReceiptItem;
  canvas_id: string | null;
  job_id: string | null;
  idempotent_replay: boolean;
}

export interface DeliverySummaryFilters {
  delivery_batch?: string;
  baseline_status?: DeliveryBaselineStatus | "";
  delivery_verdict?: DeliveryVerdict | "";
  search?: string;
  limit?: number;
}

export interface AutomationReceiptsFilters {
  rule_id?: string;
  outcome?: AutomationReceiptOutcome | "";
  trigger_kind?: AutomationReceiptTriggerKind | "";
  delivery_batch?: string;
  limit?: number;
}

function buildHeaders(hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = getLocalToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (hasBody) headers["Content-Type"] = "application/json";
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
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const hasBody = options.body !== undefined;
  const response = await apiFetch(`/api${path}`, {
    method: options.method ?? "GET",
    headers: buildHeaders(hasBody),
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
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
      method: options.method ?? "GET",
      path,
      status: response.status,
      errorCode: typeof payload.error_code === "string" ? payload.error_code : null,
      serverMessage: message,
    });
  }
  return (await response.json()) as T;
}

export const deliveryAutomationApi = {
  listRules(projectId: string, signal?: AbortSignal): Promise<{ items: AutomationRuleItem[] }> {
    return requestJson(`/projects/${encodeURIComponent(projectId)}/automation-rules`, { signal });
  },

  createRule(projectId: string, body: CreateAutomationRuleBody): Promise<AutomationRuleItem> {
    return requestJson(`/projects/${encodeURIComponent(projectId)}/automation-rules`, {
      method: "POST",
      body,
    });
  },

  updateRule(projectId: string, ruleId: string, body: PatchAutomationRuleBody): Promise<AutomationRuleItem> {
    return requestJson(
      `/projects/${encodeURIComponent(projectId)}/automation-rules/${encodeURIComponent(ruleId)}`,
      { method: "PATCH", body },
    );
  },

  deleteRule(projectId: string, ruleId: string): Promise<{ deleted: true; id: string; receipts_preserved: boolean }> {
    return requestJson(
      `/projects/${encodeURIComponent(projectId)}/automation-rules/${encodeURIComponent(ruleId)}`,
      { method: "DELETE" },
    );
  },

  triggerManual(
    projectId: string,
    ruleId: string,
    body: ManualTriggerAutomationRuleBody,
  ): Promise<ManualTriggerResponse> {
    return requestJson(
      `/projects/${encodeURIComponent(projectId)}/automation-rules/${encodeURIComponent(ruleId)}/trigger`,
      { method: "POST", body },
    );
  },

  listReceipts(
    projectId: string,
    filters: AutomationReceiptsFilters = {},
    signal?: AbortSignal,
  ): Promise<{ items: AutomationReceiptItem[]; truncated: boolean }> {
    const q = buildQuery({
      rule_id: filters.rule_id,
      outcome: filters.outcome,
      trigger_kind: filters.trigger_kind,
      delivery_batch: filters.delivery_batch,
      limit: filters.limit,
    });
    return requestJson(`/projects/${encodeURIComponent(projectId)}/automation-receipts${q}`, { signal });
  },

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

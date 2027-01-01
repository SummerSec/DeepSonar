import { OPEN_DISPOSITIONS } from "@deepsonar/shared-types";
import { useEffect, useState } from "react";
import { api, type CanvasFactsSummary, type ProjectFindingsSummary } from "../api";
import { ApiRequestError } from "../login-error";
import { isAbortError, startSequentialPolling } from "../polling";
import { FACT_FILTER_KEYS, updateFactPageQuery } from "../fact-page-state";
import { clearFindingQuery, updateFindingQuery } from "../finding-query-state";
import { PENDING_FINDING_STATUSES } from "./task-outcome";
import { writeTaskWorkbenchView } from "./task-workbench-tabs";
import type { OverviewStatKind } from "./TaskOverview";

function validStatusCounts(value: unknown) {
  return Array.isArray(value) && value.every(bucket =>
    typeof bucket?.key === "string" && Number.isSafeInteger(bucket.count) && bucket.count >= 0);
}

function isFactsSummaryPayload(value: unknown): value is CanvasFactsSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return validStatusCounts(record.verification_status) && typeof record.conflict_count === "number";
}

function isFindingsSummaryPayload(value: unknown): value is ProjectFindingsSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const count = record.open_needs_human_count;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && validStatusCounts(record.verify_status);
}

function isAuthError(error: unknown): boolean {
  if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) return true;
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b40[13]\b|forbidden|unauthorized/i.test(message);
}

/**
 * 任务总览独立聚合刷新（服务端统计，不受 50 条分页或列表筛选影响）。
 * 查询失败、无权或响应结构畸形时返回 error 且置空旧统计（仅瞬时非鉴权错误保留既有有效统计），由总览卡片显示「暂不可用」而非假 0 或崩溃。
 */
export function useTaskOverviewStats(projectId: string | undefined, canvasId: string | undefined, identity = "") {
  const scope = JSON.stringify([projectId, canvasId, identity]);
  const [state, setState] = useState<{
    scope: string;
    factsRefreshFailed?: boolean;
    findingsRefreshFailed?: boolean;
    findingsAccessDenied?: boolean;
    factsSummary: CanvasFactsSummary | null;
    findingsSummary: ProjectFindingsSummary | null;
    factsSummaryError: string | null;
    findingsSummaryError: string | null;
  }>({
    scope,
    factsSummary: null,
    findingsSummary: null,
    factsSummaryError: null,
    findingsSummaryError: null,
  });

  useEffect(() => {
    if (!projectId || !canvasId) return;
    let alive = true;
    let hasFactsSummary = false;
    let hasFindingsSummary = false;
    setState({
      scope,
      factsSummary: null,
      findingsSummary: null,
      factsSummaryError: null,
      findingsSummaryError: null,
    });
    const fetchFacts = async (signal: AbortSignal) => {
      try {
        const summary = await api.factsSummary(canvasId, signal);
        if (!alive || signal.aborted) return;
        if (!isFactsSummaryPayload(summary)) {
          hasFactsSummary = false;
          setState((prev) => ({
            ...(prev.scope === scope ? prev : { scope, findingsSummary: null, findingsSummaryError: null }),
            scope,
            factsSummary: null,
            factsSummaryError: "invalid_facts_summary_payload",
          }));
          return;
        }
        hasFactsSummary = true;
        setState((prev) => ({
          ...(prev.scope === scope ? prev : { scope, findingsSummary: null, findingsSummaryError: null }),
          scope,
          factsSummary: summary,
          factsRefreshFailed: false,
          factsSummaryError: null,
        }));
      } catch (e) {
        if (!alive || isAbortError(e, signal)) return;
        const message = e instanceof Error ? e.message : String(e);
        if (isAuthError(e)) {
          hasFactsSummary = false;
          setState((prev) => ({
            ...(prev.scope === scope ? prev : { scope, findingsSummary: null, findingsSummaryError: null }),
            scope,
            factsSummary: null,
            factsSummaryError: message,
          }));
          return;
        }
        if (!hasFactsSummary) {
          setState((prev) => ({
            ...(prev.scope === scope ? prev : { scope, findingsSummary: null, findingsSummaryError: null, factsSummary: null }),
            scope,
            factsSummaryError: message,
          }));
        } else {
          setState(prev => prev.scope === scope ? { ...prev, factsRefreshFailed: true } : prev);
        }
      }
    };
    const fetchFindings = async (signal: AbortSignal) => {
      try {
        const summary = await api.projectFindingsSummary(projectId, { canvas_id: canvasId }, signal);
        if (!alive || signal.aborted) return;
        if (!isFindingsSummaryPayload(summary)) {
          hasFindingsSummary = false;
          setState((prev) => ({
            ...(prev.scope === scope ? prev : { scope, factsSummary: null, factsSummaryError: null }),
            scope,
            findingsSummary: null,
            findingsSummaryError: "invalid_findings_summary_payload",
          }));
          return;
        }
        hasFindingsSummary = true;
        setState((prev) => ({
          ...(prev.scope === scope ? prev : { scope, factsSummary: null, factsSummaryError: null }),
          scope,
          findingsSummary: summary,
          findingsRefreshFailed: false,
          findingsAccessDenied: false,
          findingsSummaryError: null,
        }));
      } catch (e) {
        if (!alive || isAbortError(e, signal)) return;
        const message = e instanceof Error ? e.message : String(e);
        if (isAuthError(e)) {
          hasFindingsSummary = false;
          setState((prev) => ({
            ...(prev.scope === scope ? prev : { scope, factsSummary: null, factsSummaryError: null }),
            scope,
            findingsSummary: null,
            findingsAccessDenied: true,
            findingsSummaryError: message,
          }));
          return;
        }
        if (!hasFindingsSummary) {
          setState((prev) => ({
            ...(prev.scope === scope ? prev : { scope, factsSummary: null, factsSummaryError: null, findingsSummary: null }),
            scope,
            findingsSummaryError: message,
          }));
        } else {
          setState(prev => prev.scope === scope ? { ...prev, findingsRefreshFailed: true } : prev);
        }
      }
    };
    const stop = startSequentialPolling(
      (signal) => Promise.allSettled([fetchFacts(signal), fetchFindings(signal)]),
      5_000,
      { pauseWhenHidden: true },
    );
    return () => {
      alive = false;
      stop();
    };
  }, [projectId, canvasId, scope]);

  if (state.scope !== scope) {
    return {
      factsSummary: null,
      findingsSummary: null,
      factsSummaryError: null,
      findingsSummaryError: null,
    };
  }
  return {
    findingsAccessDenied: state.findingsAccessDenied,
    statsRefreshFailed: Boolean(state.factsRefreshFailed || state.findingsRefreshFailed),
    factsSummary: state.factsSummary,
    findingsSummary: state.findingsSummary,
    factsSummaryError: state.factsSummaryError,
    findingsSummaryError: state.findingsSummaryError,
  };
}

/**
 * 从总览统计卡钻取到对应视图，并清理该视图上的残留筛选参数，
 * 避免上次留在 URL 的 severity/profile 或 evidence_kind/finding_id/job_id 导致空列表。
 */
export function buildOverviewStatSearchParams(
  searchParams: URLSearchParams,
  kind: OverviewStatKind,
): URLSearchParams {
  if (kind !== "needs_human") {
    const cleared = clearFindingQuery(writeTaskWorkbenchView(searchParams, "findings"));
    if (kind === "human_findings") {
      const pending = updateFindingQuery(cleared, "verify", ["needs_human"]);
      return updateFindingQuery(pending, "disposition", OPEN_DISPOSITIONS);
    }
    return updateFindingQuery(cleared, "verify", kind === "pending" ? [...PENDING_FINDING_STATUSES] : ["confirmed"]);
  }
  let next = writeTaskWorkbenchView(searchParams, "facts");
  for (const key of FACT_FILTER_KEYS) {
    next = updateFactPageQuery(next, key, []);
  }
  return updateFactPageQuery(next, "verification_status", ["needs_human"]);
}

import { useEffect, useState } from "react";
import { api, type CanvasFactsSummary, type ProjectFindingsSummary } from "../api";
import { FACT_FILTER_KEYS, updateFactPageQuery } from "../fact-page-state";
import { clearFindingQuery, updateFindingQuery } from "../finding-query-state";
import { PENDING_FINDING_STATUSES } from "./task-outcome";
import { writeTaskWorkbenchView } from "./task-workbench-tabs";
import type { OverviewStatKind } from "./TaskOverview";

function isFactsSummaryPayload(value: unknown): value is CanvasFactsSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.verification_status) && typeof record.conflict_count === "number";
}

function isFindingsSummaryPayload(value: unknown): value is ProjectFindingsSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.verify_status);
}

/**
 * 任务总览独立聚合刷新（服务端统计，不受 50 条分页或列表筛选影响）。
 * 查询失败、无权或响应结构畸形时返回 error 且置空旧统计，由总览卡片显示「暂不可用」而非假 0 或崩溃。
 */
export function useTaskOverviewStats(projectId: string | undefined, canvasId: string | undefined) {
  const [factsSummary, setFactsSummary] = useState<CanvasFactsSummary | null>(null);
  const [findingsSummary, setFindingsSummary] = useState<ProjectFindingsSummary | null>(null);
  const [factsSummaryError, setFactsSummaryError] = useState<string | null>(null);
  const [findingsSummaryError, setFindingsSummaryError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId || !canvasId) return;
    let stop = false;
    let factsSeq = 0;
    let findingsSeq = 0;
    setFactsSummary(null);
    setFactsSummaryError(null);
    setFindingsSummary(null);
    setFindingsSummaryError(null);
    const tick = () => {
      const fSeq = ++factsSeq;
      api.factsSummary(canvasId)
        .then((summary) => {
          if (stop || fSeq !== factsSeq) return;
          if (!isFactsSummaryPayload(summary)) {
            setFactsSummary(null);
            setFactsSummaryError("invalid_facts_summary_payload");
            return;
          }
          setFactsSummary(summary);
          setFactsSummaryError(null);
        })
        .catch((e) => {
          if (stop || fSeq !== factsSeq) return;
          setFactsSummary(null);
          setFactsSummaryError(e instanceof Error ? e.message : String(e));
        });
      const dSeq = ++findingsSeq;
      api.projectFindingsSummary(projectId, { canvas_id: canvasId })
        .then((summary) => {
          if (stop || dSeq !== findingsSeq) return;
          if (!isFindingsSummaryPayload(summary)) {
            setFindingsSummary(null);
            setFindingsSummaryError("invalid_findings_summary_payload");
            return;
          }
          setFindingsSummary(summary);
          setFindingsSummaryError(null);
        })
        .catch((e) => {
          if (stop || dSeq !== findingsSeq) return;
          setFindingsSummary(null);
          setFindingsSummaryError(e instanceof Error ? e.message : String(e));
        });
    };
    tick();
    const timer = window.setInterval(tick, 5000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [projectId, canvasId]);

  return { factsSummary, findingsSummary, factsSummaryError, findingsSummaryError };
}

/**
 * 从总览统计卡钻取到对应视图，并清理该视图上的残留筛选参数，
 * 避免上次留在 URL 的 severity/profile 或 evidence_kind/finding_id/job_id 导致空列表。
 */
export function buildOverviewStatSearchParams(
  searchParams: URLSearchParams,
  kind: OverviewStatKind,
): URLSearchParams {
  if (kind === "confirmed" || kind === "pending") {
    const cleared = clearFindingQuery(writeTaskWorkbenchView(searchParams, "findings"));
    return updateFindingQuery(
      cleared,
      "verify",
      kind === "confirmed" ? ["confirmed"] : [...PENDING_FINDING_STATUSES],
    );
  }
  let next = writeTaskWorkbenchView(searchParams, "facts");
  for (const key of FACT_FILTER_KEYS) {
    next = updateFactPageQuery(next, key, []);
  }
  return updateFactPageQuery(next, "verification_status", ["needs_human"]);
}

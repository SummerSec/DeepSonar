/**
 * #1698 画布暴露面树（Surface Tree）只读流量观测查询。
 *
 * 安全与只读边界：
 * - 强制限定单个已鉴权 `projectId` 与 `canvasId`（含同项目子 Job）；
 * - 仅读取 `traffic_class = 'target'` 且未软删除记录的最小脱敏所需列；
 * - 绝不读取 raw blob / headers / cookies / body，绝不回写 `canvas_coverage_items`。
 */
import { sql as defaultSql } from "../../db.js";
import { mapSessionRow, type TaskTrafficCaptureState, type TrafficCaptureSessionRecord } from "./mappers.js";
import {
  aggregateSurfaceTrafficRecords,
  type SurfaceTrafficObservation,
  type SurfaceTrafficSourceRow,
  type SurfaceTrafficUnmatchedSummary,
} from "./surface-projection.js";

type Db = typeof defaultSql;

export const SURFACE_TRAFFIC_SCAN_LIMIT = 5000;
export const SURFACE_TRAFFIC_DEFAULT_LIMIT = 500;
export const SURFACE_TRAFFIC_MAX_LIMIT = 1000;

export interface CanvasSurfaceTrafficResponse {
  canvas_id: string;
  readonly: true;
  source: "traffic_audit_target";
  capture_state: TaskTrafficCaptureState;
  items: SurfaceTrafficObservation[];
  total_paths: number;
  total_observations: number;
  matched_observations: number;
  unmatched_observations: number;
  unmatched_summary: SurfaceTrafficUnmatchedSummary;
  scanned_records: number;
  truncated: boolean;
}

function resolveCaptureState(
  totalTargetRecords: number,
  sessions: readonly TrafficCaptureSessionRecord[],
): TaskTrafficCaptureState {
  if (sessions.some((s) => s.status === "failed")) return "failed";
  if (
    sessions.some(
      (s) =>
        s.status === "storage_full"
        || s.status === "incomplete"
        || s.status === "restarted"
        || s.records_dropped > 0,
    )
  ) {
    return "incomplete";
  }
  if (totalTargetRecords > 0) return "observed";
  if (
    sessions.length === 0
    || sessions.every(
      (s) =>
        s.status === "not_attached"
        || s.capture_mode === "disabled"
        || s.capture_mode === "unavailable",
    )
  ) {
    return "not_attached";
  }
  return "no_traffic_observed";
}

export async function queryCanvasSurfaceTraffic(
  canvasId: string,
  projectId: string,
  options: { limit?: number } = {},
  db: Db = defaultSql,
): Promise<CanvasSurfaceTrafficResponse> {
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? SURFACE_TRAFFIC_DEFAULT_LIMIT)),
    SURFACE_TRAFFIC_MAX_LIMIT,
  );

  const [rows, countRows, sessionRows, coverageTemplateRows] = await Promise.all([
    db<Array<SurfaceTrafficSourceRow>>`
      SELECT
        r.traffic_class,
        r.deleted_at,
        r.target_host,
        r.target_port,
        r.scheme,
        r.method,
        r.path_query,
        r.status_code,
        r.observed_at
      FROM traffic_evidence_records r
      WHERE r.project_id = ${projectId}
        AND r.traffic_class = 'target'
        AND r.deleted_at IS NULL
        AND (
          r.canvas_id = ${canvasId}
          OR r.job_id IN (
            SELECT child.id
            FROM jobs child
            JOIN jobs parent ON parent.id = child.parent_job_id
            WHERE parent.canvas_id = ${canvasId}
              AND parent.project_id = ${projectId}
              AND child.project_id = ${projectId}
          )
        )
      ORDER BY r.observed_at DESC, r.seq DESC, r.id DESC
      LIMIT ${SURFACE_TRAFFIC_SCAN_LIMIT}`,
    db<Array<{ total: number }>>`
      SELECT COUNT(*)::int AS total
      FROM traffic_evidence_records r
      WHERE r.project_id = ${projectId}
        AND r.traffic_class = 'target'
        AND r.deleted_at IS NULL
        AND (
          r.canvas_id = ${canvasId}
          OR r.job_id IN (
            SELECT child.id
            FROM jobs child
            JOIN jobs parent ON parent.id = child.parent_job_id
            WHERE parent.canvas_id = ${canvasId}
              AND parent.project_id = ${projectId}
              AND child.project_id = ${projectId}
          )
        )`,
    db<Array<Record<string, unknown>>>`
      SELECT *
      FROM traffic_capture_sessions s
      WHERE s.project_id = ${projectId}
        AND (
          s.canvas_id = ${canvasId}
          OR s.job_id IN (
            SELECT child.id
            FROM jobs child
            JOIN jobs parent ON parent.id = child.parent_job_id
            WHERE parent.canvas_id = ${canvasId}
              AND parent.project_id = ${projectId}
              AND child.project_id = ${projectId}
          )
        )
      ORDER BY s.started_at DESC
      LIMIT 100`,
    db<Array<{ item_key: string }>>`
      SELECT item_key
      FROM canvas_coverage_items
      WHERE project_id = ${projectId}
        AND canvas_id = ${canvasId}
      LIMIT 2000`,
  ]);

  const totalTargetRecords = Number(countRows[0]?.total ?? rows.length);
  const sessions = sessionRows.map((row) => mapSessionRow(row));
  const knownTemplatePaths = coverageTemplateRows.map((row) => String(row.item_key ?? ""));
  const aggregated = aggregateSurfaceTrafficRecords(rows, { limit, knownTemplatePaths });
  const scanTruncated = totalTargetRecords > rows.length;

  return {
    canvas_id: canvasId,
    readonly: true,
    source: "traffic_audit_target",
    capture_state: resolveCaptureState(totalTargetRecords, sessions),
    items: aggregated.items,
    total_paths: aggregated.total_paths,
    total_observations: aggregated.total_observations,
    matched_observations: aggregated.matched_observations,
    unmatched_observations: aggregated.unmatched_observations,
    unmatched_summary: aggregated.unmatched_summary,
    scanned_records: rows.length,
    truncated: aggregated.truncated || scanTruncated,
  };
}

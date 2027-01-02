import { createHash } from "node:crypto";
import type { sql } from "../../db.js";
import { ControlInputError } from "../../control-input.js";

export type HubDecisionRevisionQueryTx = typeof sql;

export interface HubDecisionRevisionJobRow {
  id: string;
  type: string;
  status: string;
  finished_at: Date | string | null;
}

export interface HubDecisionRevisionNodeRow {
  id: string;
  node_type: string;
  status: string | null;
  verification_status: string | null;
  updated_at: Date | string | null;
}

export interface HubDecisionRevisionFindingRow {
  id: string;
  verify_status: string;
  disposition: string;
  updated_at: Date | string | null;
}

export interface HubDecisionRevisionHumanRequestRow {
  id: string;
  status: string;
  revision: number;
  answered_at: Date | string | null;
  resumed_at: Date | string | null;
  closed_at: Date | string | null;
}

export interface HubDecisionRevisionSnapshotRow {
  id: string;
  kind: string;
  snapshot_version: number;
  status: string;
  revoked_at: Date | string | null;
  archived_at: Date | string | null;
}

export interface HubDecisionRevisionCoverageRow {
  id: string;
  item_key: string;
  status: string;
  evidence_fact_id: string | null;
  updated_at: Date | string | null;
}

export interface HubDecisionRevisionState {
  jobs: readonly HubDecisionRevisionJobRow[];
  nodes: readonly HubDecisionRevisionNodeRow[];
  findings: readonly HubDecisionRevisionFindingRow[];
  humanRequests: readonly HubDecisionRevisionHumanRequestRow[];
  workspaceSnapshots: readonly HubDecisionRevisionSnapshotRow[];
  coverageItems?: readonly HubDecisionRevisionCoverageRow[];
}

export type HubDecisionRevisionLookup = (
  tx: HubDecisionRevisionQueryTx,
  canvasId: string,
  excludeJobId?: string | null,
) => Promise<string>;

function isoOrEmpty(value: Date | string | null | undefined): string {
  if (value == null) return "";
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : "";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : String(value);
}

/**
 * #1543：Hub 决策态语义版本号。
 *
 * 只摘要影响 Hub 编排决策的事实集合（非 report Job 状态、root/fact/finding 节点、
 * Finding 验证与处置态、人工请求、工作区快照），刻意排除常规进度日志（events）、
 * 节点排版坐标（x/y）与当前正在执行的 Hub Job 自身，避免无关高频写入导致活锁。
 */
export function hubDecisionRevisionFromState(state: HubDecisionRevisionState): string {
  const canonical = {
    jobs: [...state.jobs]
      .map((row) => [String(row.id), String(row.type), String(row.status), isoOrEmpty(row.finished_at)])
      .sort((a, b) => a[0].localeCompare(b[0])),
    nodes: [...state.nodes]
      .map((row) => [
        String(row.id),
        String(row.node_type),
        String(row.status ?? ""),
        String(row.verification_status ?? ""),
        isoOrEmpty(row.updated_at),
      ])
      .sort((a, b) => a[0].localeCompare(b[0])),
    findings: [...state.findings]
      .map((row) => [
        String(row.id),
        String(row.verify_status),
        String(row.disposition),
        isoOrEmpty(row.updated_at),
      ])
      .sort((a, b) => a[0].localeCompare(b[0])),
    human_requests: [...state.humanRequests]
      .map((row) => [
        String(row.id),
        String(row.status),
        Number(row.revision ?? 0),
        isoOrEmpty(row.answered_at),
        isoOrEmpty(row.resumed_at),
        isoOrEmpty(row.closed_at),
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    workspace_snapshots: [...state.workspaceSnapshots]
      .map((row) => [
        String(row.id),
        String(row.kind),
        Number(row.snapshot_version ?? 0),
        String(row.status),
        isoOrEmpty(row.revoked_at),
        isoOrEmpty(row.archived_at),
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    coverage_items: [...(state.coverageItems ?? [])]
      .map((row) => [
        String(row.id),
        String(row.item_key),
        String(row.status),
        String(row.evidence_fact_id ?? ""),
        isoOrEmpty(row.updated_at),
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  };
  const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
  return `hrev:${digest}`;
}

export function hubDecisionRevisionConflict(expected: string, current: string): ControlInputError | null {
  if (expected === current) return null;
  return new ControlInputError(
    "hub_decision_revision_conflict",
    "画布决策态已变更，expected_revision 与当前语义版本不一致；请先调用 graph_query 读取最新状态与 hub_decision_revision 后重新评估并重提。",
    "expected_revision",
    { expected_revision: expected, current_revision: current, expected: { kind: "hub_decision_revision", current_revision: current } },
  );
}

export async function computeHubDecisionRevision(
  tx: HubDecisionRevisionQueryTx,
  canvasId: string,
  excludeJobId?: string | null,
): Promise<string> {
  const self = excludeJobId ?? null;
  const jobs = await tx<HubDecisionRevisionJobRow[]>`
    SELECT id, type, status, finished_at FROM jobs
    WHERE canvas_id = ${canvasId} AND id IS DISTINCT FROM ${self} AND type <> 'report'
    ORDER BY id ASC`;

  // 创建者不一定是最后写入者。保留无归属记录、后续验证和人工处置；消息只计入到达，不计本轮 ACK。
  const nodes = await tx<HubDecisionRevisionNodeRow[]>`
    SELECT id, node_type, status, verification_status, updated_at
    FROM canvas_nodes
    WHERE canvas_id = ${canvasId}
      AND node_type IN ('root', 'fact', 'finding')
      AND (job_id IS NULL OR job_id IS DISTINCT FROM ${self} OR node_type = 'root'
        OR updated_at <> created_at OR status <> 'open' OR verification_status <> 'unverified')
    UNION ALL
    SELECT human_node_id, 'human', NULL, NULL, created_at FROM human_messages WHERE canvas_id = ${canvasId}
    ORDER BY id ASC`;

  const findings = await tx<HubDecisionRevisionFindingRow[]>`
    SELECT f.id, f.verify_status, f.disposition, f.updated_at
    FROM findings f
    JOIN jobs j ON j.id = f.job_id
    WHERE j.canvas_id = ${canvasId}
      AND (f.job_id IS DISTINCT FROM ${self} OR f.verify_status <> 'pending' OR f.disposition <> 'open'
        OR f.updated_at <> f.created_at)
    ORDER BY f.id ASC`;

  const humanRequests = await tx<HubDecisionRevisionHumanRequestRow[]>`
    SELECT id, status, revision, answered_at, resumed_at, closed_at
    FROM human_requests
    WHERE canvas_id = ${canvasId}
      AND (job_id IS DISTINCT FROM ${self} OR revision > 0 OR status <> 'open')
    ORDER BY id ASC`;

  const workspaceSnapshots = await tx<HubDecisionRevisionSnapshotRow[]>`
    SELECT id, kind, snapshot_version, status, revoked_at, archived_at
    FROM canvas_workspace_snapshots
    WHERE canvas_id = ${canvasId}
      AND (created_by_job_id IS NULL OR created_by_job_id IS DISTINCT FROM ${self} OR origin <> 'agent' OR status <> 'active')
    ORDER BY id ASC`;

  const coverageItems = await tx<HubDecisionRevisionCoverageRow[]>`
    SELECT id, item_key, status, evidence_fact_id, updated_at
    FROM canvas_coverage_items
    WHERE canvas_id = ${canvasId} AND (last_job_id IS NULL OR last_job_id IS DISTINCT FROM ${self})
    UNION ALL
    (SELECT DISTINCT ON (c.id) c.id, c.item_key, p.status, p.evidence_fact_id, p.updated_at
     FROM events e CROSS JOIN LATERAL jsonb_to_recordset(e.payload_json->'prior_coverage')
       AS p(id uuid, status text, evidence_fact_id uuid, updated_at timestamptz)
     JOIN canvas_coverage_items c ON c.id=p.id AND c.last_job_id=e.job_id
     WHERE e.job_id=${self} AND e.type='coverage' AND c.canvas_id=${canvasId}
     ORDER BY c.id, e.job_seq DESC)
    ORDER BY id ASC`;

  return hubDecisionRevisionFromState({
    jobs,
    nodes,
    findings,
    humanRequests,
    workspaceSnapshots,
    coverageItems,
  });
}

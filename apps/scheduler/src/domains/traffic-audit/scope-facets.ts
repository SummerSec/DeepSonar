import type { sql as defaultSql } from "../../db.js";

type Db = typeof defaultSql;

export interface TrafficScopeProjectFacet {
  id: string;
  name: string;
  record_count: number;
}

export interface TrafficScopeCanvasFacet {
  id: string;
  project_id: string;
  project_name: string;
  title: string;
  record_count: number;
}

export interface TrafficScopeJobFacet {
  id: string;
  project_id: string;
  canvas_id: string;
  canvas_title: string;
  type: string;
  role_name: string | null;
  status: string | null;
  created_at: string | null;
  record_count: number;
}

export interface TrafficScopeAttemptFacet {
  id: string;
  project_id: string;
  canvas_id: string;
  job_id: string;
  attempt_no: number | null;
  status: string | null;
  started_at: string | null;
  record_count: number;
}

export interface TrafficScopeFacetsResult {
  projects: TrafficScopeProjectFacet[];
  canvases: TrafficScopeCanvasFacet[];
  jobs: TrafficScopeJobFacet[];
  attempts: TrafficScopeAttemptFacet[];
}

export interface ResolvedTrafficScope {
  baseProjectIds: string[] | null;
  projectIds: string[] | null;
  baseCanvasIds: string[] | null;
  canvasIds: string[] | null;
  jobIds: string[] | null;
  attemptIds: string[] | null;
}

export function normalizeScopeIdList(
  single?: string | null,
  list?: readonly string[] | null,
): string[] | null {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  push(single);
  if (list) {
    for (const item of list) push(item);
  }
  return out.length > 0 ? out : null;
}

export function resolveTrafficScope(input: {
  actorProjectId?: string | null;
  lockedProjectId?: string;
  lockedCanvasId?: string;
  projectId?: string;
  projectIds?: readonly string[];
  canvasId?: string;
  canvasIds?: readonly string[];
  jobId?: string;
  jobIds?: readonly string[];
  attemptId?: string;
  attemptIds?: readonly string[];
}): ResolvedTrafficScope {
  const actorProject = input.actorProjectId?.trim() || null;
  const lockedProject = input.lockedProjectId?.trim() || null;
  const lockedCanvas = input.lockedCanvasId?.trim() || null;

  const baseProjectIds = actorProject
    ? [actorProject]
    : lockedProject
      ? [lockedProject]
      : null;

  const projectIds = actorProject
    ? [actorProject]
    : lockedProject
      ? [lockedProject]
      : normalizeScopeIdList(input.projectId, input.projectIds);

  const baseCanvasIds = lockedCanvas ? [lockedCanvas] : null;
  const canvasIds = lockedCanvas
    ? [lockedCanvas]
    : normalizeScopeIdList(input.canvasId, input.canvasIds);

  const jobIds = normalizeScopeIdList(input.jobId, input.jobIds);
  const attemptIds = normalizeScopeIdList(input.attemptId, input.attemptIds);

  return {
    baseProjectIds,
    projectIds,
    baseCanvasIds,
    canvasIds,
    jobIds,
    attemptIds,
  };
}

export async function queryTrafficScopeFacets(
  db: Db,
  scope: ResolvedTrafficScope,
): Promise<TrafficScopeFacetsResult> {
  const [projectRows, canvasRows, jobRows, attemptRows] = await Promise.all([
    db`
      WITH record_counts AS (
        SELECT project_id, COUNT(*)::int AS record_count
        FROM traffic_evidence_records
        WHERE (${scope.baseProjectIds}::uuid[] IS NULL OR project_id = ANY(${scope.baseProjectIds}::uuid[]))
        GROUP BY project_id
      ),
      session_projects AS (
        SELECT DISTINCT project_id
        FROM traffic_capture_sessions
        WHERE (${scope.baseProjectIds}::uuid[] IS NULL OR project_id = ANY(${scope.baseProjectIds}::uuid[]))
      )
      SELECT
        p.id::text AS id,
        p.name AS name,
        COALESCE(rc.record_count, 0)::int AS record_count
      FROM projects p
      LEFT JOIN record_counts rc ON rc.project_id = p.id
      LEFT JOIN session_projects sp ON sp.project_id = p.id
      WHERE (${scope.baseProjectIds}::uuid[] IS NULL OR p.id = ANY(${scope.baseProjectIds}::uuid[]))
        AND (p.status = 'active' OR rc.project_id IS NOT NULL OR sp.project_id IS NOT NULL)
      ORDER BY COALESCE(rc.record_count, 0) DESC, p.name ASC
      LIMIT 200`,

    db`
      WITH record_counts AS (
        SELECT canvas_id, COUNT(*)::int AS record_count
        FROM traffic_evidence_records
        WHERE (${scope.projectIds}::uuid[] IS NULL OR project_id = ANY(${scope.projectIds}::uuid[]))
          AND (${scope.baseCanvasIds}::text[] IS NULL OR canvas_id = ANY(${scope.baseCanvasIds}::text[]))
        GROUP BY canvas_id
      ),
      session_canvases AS (
        SELECT DISTINCT canvas_id
        FROM traffic_capture_sessions
        WHERE (${scope.projectIds}::uuid[] IS NULL OR project_id = ANY(${scope.projectIds}::uuid[]))
          AND (${scope.baseCanvasIds}::text[] IS NULL OR canvas_id = ANY(${scope.baseCanvasIds}::text[]))
      )
      SELECT
        c.id AS id,
        c.project_id::text AS project_id,
        p.name AS project_name,
        c.title AS title,
        COALESCE(rc.record_count, 0)::int AS record_count
      FROM canvases c
      JOIN projects p ON p.id = c.project_id
      LEFT JOIN record_counts rc ON rc.canvas_id = c.id
      LEFT JOIN session_canvases sc ON sc.canvas_id = c.id
      WHERE (${scope.projectIds}::uuid[] IS NULL OR c.project_id = ANY(${scope.projectIds}::uuid[]))
        AND (${scope.baseCanvasIds}::text[] IS NULL OR c.id = ANY(${scope.baseCanvasIds}::text[]))
        AND (
          rc.canvas_id IS NOT NULL
          OR sc.canvas_id IS NOT NULL
          OR (${scope.projectIds}::uuid[] IS NOT NULL AND c.status = 'active')
        )
      ORDER BY COALESCE(rc.record_count, 0) DESC, c.created_at DESC
      LIMIT 300`,

    db`
      WITH scoped_records AS (
        SELECT r.job_id, COUNT(*)::int AS record_count
        FROM traffic_evidence_records r
        WHERE (${scope.projectIds}::uuid[] IS NULL OR r.project_id = ANY(${scope.projectIds}::uuid[]))
          AND (
            ${scope.canvasIds}::text[] IS NULL
            OR r.canvas_id = ANY(${scope.canvasIds}::text[])
            OR r.job_id IN (
              SELECT child.id FROM jobs child
              JOIN jobs parent ON parent.id = child.parent_job_id
              WHERE parent.canvas_id = ANY(${scope.canvasIds}::text[])
            )
          )
        GROUP BY r.job_id
      ),
      scoped_sessions AS (
        SELECT DISTINCT s.job_id
        FROM traffic_capture_sessions s
        WHERE (${scope.projectIds}::uuid[] IS NULL OR s.project_id = ANY(${scope.projectIds}::uuid[]))
          AND (
            ${scope.canvasIds}::text[] IS NULL
            OR s.canvas_id = ANY(${scope.canvasIds}::text[])
            OR s.job_id IN (
              SELECT child.id FROM jobs child
              JOIN jobs parent ON parent.id = child.parent_job_id
              WHERE parent.canvas_id = ANY(${scope.canvasIds}::text[])
            )
          )
      ),
      scoped_job_ids AS (
        SELECT job_id FROM scoped_records
        UNION
        SELECT job_id FROM scoped_sessions
      )
      SELECT
        j.id::text AS id,
        j.project_id::text AS project_id,
        COALESCE(j.canvas_id, parent_j.canvas_id, '') AS canvas_id,
        COALESCE(c.title, '') AS canvas_title,
        j.type AS type,
        NULLIF(j.agent_snapshot_json->>'name', '') AS role_name,
        j.status AS status,
        j.created_at AS created_at,
        COALESCE(sr.record_count, 0)::int AS record_count
      FROM scoped_job_ids sj
      JOIN jobs j ON j.id = sj.job_id
      LEFT JOIN jobs parent_j ON parent_j.id = j.parent_job_id
      LEFT JOIN canvases c ON c.id = COALESCE(j.canvas_id, parent_j.canvas_id)
      LEFT JOIN scoped_records sr ON sr.job_id = j.id
      ORDER BY j.created_at DESC, j.id DESC
      LIMIT 300`,

    db`
      WITH scoped_records AS (
        SELECT r.attempt_id, r.job_id, r.project_id, r.canvas_id, COUNT(*)::int AS record_count
        FROM traffic_evidence_records r
        WHERE (${scope.projectIds}::uuid[] IS NULL OR r.project_id = ANY(${scope.projectIds}::uuid[]))
          AND (
            ${scope.canvasIds}::text[] IS NULL
            OR r.canvas_id = ANY(${scope.canvasIds}::text[])
            OR r.job_id IN (
              SELECT child.id FROM jobs child
              JOIN jobs parent ON parent.id = child.parent_job_id
              WHERE parent.canvas_id = ANY(${scope.canvasIds}::text[])
            )
          )
          AND (${scope.jobIds}::uuid[] IS NULL OR r.job_id = ANY(${scope.jobIds}::uuid[]))
        GROUP BY r.attempt_id, r.job_id, r.project_id, r.canvas_id
      ),
      scoped_sessions AS (
        SELECT DISTINCT s.attempt_id, s.job_id, s.project_id, s.canvas_id
        FROM traffic_capture_sessions s
        WHERE (${scope.projectIds}::uuid[] IS NULL OR s.project_id = ANY(${scope.projectIds}::uuid[]))
          AND (
            ${scope.canvasIds}::text[] IS NULL
            OR s.canvas_id = ANY(${scope.canvasIds}::text[])
            OR s.job_id IN (
              SELECT child.id FROM jobs child
              JOIN jobs parent ON parent.id = child.parent_job_id
              WHERE parent.canvas_id = ANY(${scope.canvasIds}::text[])
            )
          )
          AND (${scope.jobIds}::uuid[] IS NULL OR s.job_id = ANY(${scope.jobIds}::uuid[]))
      ),
      scoped_attempts AS (
        SELECT attempt_id, job_id, project_id, canvas_id FROM scoped_records
        UNION
        SELECT attempt_id, job_id, project_id, canvas_id FROM scoped_sessions
      )
      SELECT
        sa.attempt_id::text AS id,
        sa.project_id::text AS project_id,
        sa.canvas_id AS canvas_id,
        sa.job_id::text AS job_id,
        a.attempt_no AS attempt_no,
        a.status AS status,
        COALESCE(a.started_at, a.created_at) AS started_at,
        COALESCE(sr.record_count, 0)::int AS record_count
      FROM scoped_attempts sa
      LEFT JOIN job_attempts a ON a.id = sa.attempt_id
      LEFT JOIN scoped_records sr ON sr.attempt_id = sa.attempt_id AND sr.job_id = sa.job_id
      ORDER BY COALESCE(a.started_at, a.created_at) DESC NULLS LAST, a.attempt_no DESC NULLS LAST
      LIMIT 300`,
  ]);

  return {
    projects: projectRows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      record_count: Number(row.record_count ?? 0),
    })),
    canvases: canvasRows.map((row) => ({
      id: String(row.id),
      project_id: String(row.project_id),
      project_name: String(row.project_name),
      title: String(row.title),
      record_count: Number(row.record_count ?? 0),
    })),
    jobs: jobRows.map((row) => ({
      id: String(row.id),
      project_id: String(row.project_id),
      canvas_id: String(row.canvas_id ?? ""),
      canvas_title: String(row.canvas_title ?? ""),
      type: String(row.type),
      role_name: row.role_name ? String(row.role_name) : null,
      status: row.status ? String(row.status) : null,
      created_at: row.created_at ? new Date(String(row.created_at)).toISOString() : null,
      record_count: Number(row.record_count ?? 0),
    })),
    attempts: attemptRows.map((row) => ({
      id: String(row.id),
      project_id: String(row.project_id),
      canvas_id: String(row.canvas_id ?? ""),
      job_id: String(row.job_id),
      attempt_no: row.attempt_no === null || row.attempt_no === undefined ? null : Number(row.attempt_no),
      status: row.status ? String(row.status) : null,
      started_at: row.started_at ? new Date(String(row.started_at)).toISOString() : null,
      record_count: Number(row.record_count ?? 0),
    })),
  };
}

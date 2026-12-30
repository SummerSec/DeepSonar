import { createHash } from "node:crypto";
import type { EventIngestionDatabase, EventIngestionTransaction } from "./application.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) sorted[key] = canonicalizeJson(entry);
    }
    return sorted;
  }
  return value;
}

/** Deterministic SHA-256 over recursively key-sorted JSON. */
export function sha256CanonicalJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalizeJson(value ?? null))).digest("hex");
}

export interface PlanPreflightStamp {
  canvasTargetSha256: string;
  canvasChangeRevision: string;
  canvasStatus: string;
  ownerStatus: string;
  ownerSnapshotSha256: string;
  projectUpdatedAt: string;
  rolesWatermark: string;
  trustedImagesWatermark: string;
  credentialsWatermark: string;
}

export interface PreflightedPlan<TPrepared = unknown> {
  eventId: string;
  jobId: string;
  canvasId: string;
  projectId: string;
  planJobId: string;
  objectiveId: string;
  objectiveRevision: string;
  taskIds: string[];
  runtimeImageVersionIds: string[];
  stamp: PlanPreflightStamp;
  preparedByTaskId: Map<string, TPrepared>;
}

interface ConfigWatermarks {
  projectUpdatedAt: string;
  rolesWatermark: string;
  trustedImagesWatermark: string;
  credentialsWatermark: string;
  trustedSelectedCount: number;
}

interface WatermarkRow {
  project_updated_at: string | null;
  roles_watermark: string | null;
  trusted_images_watermark: string | null;
  credentials_watermark: string | null;
  trusted_selected_count: number | null;
}

export function normalizeRuntimeImageVersionIds(ids: readonly (string | null | undefined)[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && UUID_PATTERN.test(id)) unique.add(id.toLowerCase());
  }
  return [...unique].sort();
}

/**
 * Single lock-free aggregate read covering every config table that affects
 * Plan v2 Worker snapshot resolution. Includes column hashes so in-place
 * updates without bumping `updated_at` (e.g. `role_configs.runtime_knobs_json`
 * or `credentials` lacking `updated_at`) still invalidate the stamp.
 */
async function readConfigWatermarks(
  db: EventIngestionDatabase | EventIngestionTransaction,
  projectId: string,
  runtimeImageVersionIds: readonly string[],
): Promise<ConfigWatermarks | null> {
  const hasSelected = runtimeImageVersionIds.length > 0;
  const [row] = await db<WatermarkRow[]>`
    SELECT
      (SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         FROM projects WHERE id = ${projectId}::uuid) AS project_updated_at,
      (SELECT count(*)::text || ':' || md5(COALESCE(string_agg(
         id::text || ':' || name || ':' || kind || ':' || COALESCE(project_id::text, '') || ':' ||
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         '|' ORDER BY id), ''))
         FROM agent_roles) || '/' ||
      (SELECT count(*)::text || ':' || md5(COALESCE(string_agg(
         id::text || ':' || role_id::text || ':' || COALESCE(project_id::text, '') || ':' || version::text || ':' ||
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || ':' ||
         md5(COALESCE(agent_cli, '') || ':' || COALESCE(model, '') || ':' || COALESCE(runtime_image_key, '') || ':' ||
           runtime_knobs_json::text || ':' || platform_tools_json::text || ':' || sandbox_limits_json::text || ':' ||
           env_vars_json::text || ':' || skills_json::text || ':' || mcps_json::text || ':' ||
           commands_json::text || ':' || modules_json::text || ':' || subagents_json::text || ':' ||
           COALESCE(instructions_mode, '') || ':' || COALESCE(instructions_markdown, '')),
         '|' ORDER BY id), ''))
         FROM role_configs
         WHERE project_id IS NULL OR project_id = ${projectId}::uuid) AS roles_watermark,
      (SELECT count(*)::text || ':' ||
         COALESCE(to_char(max(promoted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') || ':' ||
         md5(COALESCE(string_agg(
           id::text || ':' || trust_status || ':' || COALESCE(digest, '') || ':' ||
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           '|' ORDER BY id), ''))
         FROM runtime_image_versions
         WHERE trust_status = 'trusted') AS trusted_images_watermark,
      (SELECT count(*)::text || ':' || COALESCE(sum(key_version)::text, '0') || ':' ||
         md5(COALESCE(string_agg(
           id::text || ':' || status || ':' || key_version::text || ':' || COALESCE(project_id::text, '') || ':' ||
           provider || ':' || COALESCE(agent_cli, '') || ':' || settings_config_json::text || ':' ||
           model_catalog_json::text || ':' || public_metadata_json::text,
           '|' ORDER BY id), ''))
         FROM credentials
         WHERE status = 'active' AND (project_id IS NULL OR project_id = ${projectId}::uuid)) AS credentials_watermark,
      CASE WHEN ${hasSelected}
        THEN (SELECT count(*)::int FROM runtime_image_versions
                WHERE id = ANY(${runtimeImageVersionIds}::uuid[]) AND trust_status = 'trusted')
        ELSE 0
      END AS trusted_selected_count`;
  if (
    !row
    || row.project_updated_at === null
    || row.roles_watermark === null
    || row.trusted_images_watermark === null
    || row.credentials_watermark === null
  ) {
    return null;
  }
  return {
    projectUpdatedAt: row.project_updated_at,
    rolesWatermark: row.roles_watermark,
    trustedImagesWatermark: row.trusted_images_watermark,
    credentialsWatermark: row.credentials_watermark,
    trustedSelectedCount: Number(row.trusted_selected_count ?? 0),
  };
}

/**
 * Capture the baseline freshness stamp BEFORE preparing any task outside the
 * write transaction so concurrent changes during or after preparation are
 * guaranteed to invalidate reuse inside the transaction.
 */
export async function capturePlanPreflightStamp(
  db: EventIngestionDatabase,
  params: {
    canvasId: string;
    projectId: string;
    planJobId: string;
    canvas?: { target_json: unknown; change_revision: unknown; status: unknown };
  },
): Promise<PlanPreflightStamp | null> {
  const canvas = params.canvas ?? (await db<{ target_json: unknown; change_revision: unknown; status: unknown }[]>`
    SELECT target_json, change_revision, status FROM canvases WHERE id = ${params.canvasId}`)[0];
  const [owner] = await db<{ status: unknown; agent_snapshot_json: unknown }[]>`
    SELECT status, agent_snapshot_json FROM jobs
    WHERE id = ${params.planJobId} AND project_id = ${params.projectId} AND canvas_id = ${params.canvasId}
      AND type = 'hub_reason' AND agent_snapshot_json->>'role_kind' = 'hub'`;
  if (!canvas || !owner) return null;
  const watermarks = await readConfigWatermarks(db, params.projectId, []);
  if (!watermarks) return null;
  return {
    canvasTargetSha256: sha256CanonicalJson(canvas.target_json),
    canvasChangeRevision: String(canvas.change_revision),
    canvasStatus: String(canvas.status),
    ownerStatus: String(owner.status),
    ownerSnapshotSha256: sha256CanonicalJson(owner.agent_snapshot_json),
    projectUpdatedAt: watermarks.projectUpdatedAt,
    rolesWatermark: watermarks.rolesWatermark,
    trustedImagesWatermark: watermarks.trustedImagesWatermark,
    credentialsWatermark: watermarks.credentialsWatermark,
  };
}

function sameTaskIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Verify inside the write transaction that the preflighted plan and every
 * dependency captured in its stamp remain unchanged. Performs exactly one
 * lightweight aggregate SQL query plus in-memory comparisons against already
 * locked `canvas` and `owner` rows.
 */
export async function isPreflightedPlanFresh(
  tx: EventIngestionTransaction,
  preflighted: PreflightedPlan<unknown>,
  current: {
    eventId?: string;
    jobId: string;
    canvasId: string;
    projectId: string;
    planJobId: string;
    objectiveId: string;
    objectiveRevision: string;
    taskIds: readonly string[];
    canvas: { target_json: unknown; change_revision: unknown; status: unknown };
    owner: { status: unknown; agent_snapshot_json: unknown };
  },
): Promise<boolean> {
  if (
    !current.eventId
    || preflighted.eventId !== current.eventId
    || preflighted.jobId !== current.jobId
    || preflighted.canvasId !== current.canvasId
    || preflighted.projectId !== current.projectId
    || preflighted.planJobId !== current.planJobId
    || preflighted.objectiveId !== current.objectiveId
    || preflighted.objectiveRevision !== current.objectiveRevision
    || !sameTaskIds(preflighted.taskIds, current.taskIds)
    || preflighted.preparedByTaskId.size !== current.taskIds.length
  ) {
    return false;
  }
  const { stamp } = preflighted;
  if (
    sha256CanonicalJson(current.canvas.target_json) !== stamp.canvasTargetSha256
    || String(current.canvas.change_revision) !== stamp.canvasChangeRevision
    || String(current.canvas.status) !== stamp.canvasStatus
    || String(current.owner.status) !== stamp.ownerStatus
    || sha256CanonicalJson(current.owner.agent_snapshot_json) !== stamp.ownerSnapshotSha256
  ) {
    return false;
  }
  const watermarks = await readConfigWatermarks(tx, current.projectId, preflighted.runtimeImageVersionIds);
  if (!watermarks) return false;
  if (
    watermarks.projectUpdatedAt !== stamp.projectUpdatedAt
    || watermarks.rolesWatermark !== stamp.rolesWatermark
    || watermarks.trustedImagesWatermark !== stamp.trustedImagesWatermark
    || watermarks.credentialsWatermark !== stamp.credentialsWatermark
  ) {
    return false;
  }
  return watermarks.trustedSelectedCount === preflighted.runtimeImageVersionIds.length;
}

export async function runPlanPreflight<TPrepared>(
  db: EventIngestionDatabase,
  params: {
    eventId: string;
    jobId: string;
    canvasId: string;
    projectId: string;
    planJobId: string;
    objectiveId: string;
    objectiveRevision: string;
    tasks: readonly { id: string }[];
    canvas: { target_json: unknown; change_revision: unknown; status: unknown };
    prepareTask: (index: number) => Promise<{ entry: TPrepared; runtimeImageVersionId: string | null | undefined }>;
  },
): Promise<PreflightedPlan<TPrepared> | null> {
  // Capture stamp BEFORE preparing tasks so concurrent changes during or after preflight invalidate reuse.
  const stamp = await capturePlanPreflightStamp(db, {
    canvasId: params.canvasId,
    projectId: params.projectId,
    planJobId: params.planJobId,
    canvas: params.canvas,
  });
  if (!stamp) return null;
  const preparedByTaskId = new Map<string, TPrepared>();
  const imageVersionIds: (string | null | undefined)[] = [];
  for (let i = 0; i < params.tasks.length; i += 1) {
    const task = params.tasks[i]!;
    const { entry, runtimeImageVersionId } = await params.prepareTask(i);
    preparedByTaskId.set(task.id, entry);
    imageVersionIds.push(runtimeImageVersionId);
  }
  return {
    eventId: params.eventId,
    jobId: params.jobId,
    canvasId: params.canvasId,
    projectId: params.projectId,
    planJobId: params.planJobId,
    objectiveId: params.objectiveId,
    objectiveRevision: params.objectiveRevision,
    taskIds: params.tasks.map((task) => task.id),
    runtimeImageVersionIds: normalizeRuntimeImageVersionIds(imageVersionIds),
    stamp,
    preparedByTaskId,
  };
}

export async function resolvePreparedPlanTasks<TPrepared extends { owner: unknown }>(
  tx: EventIngestionTransaction,
  params: {
    eventId?: string;
    jobId: string;
    canvasId: string;
    projectId: string;
    planJobId: string;
    objectiveId: string;
    objectiveRevision: string;
    tasks: readonly { id: string }[];
    canvas: { target_json: unknown; change_revision: unknown; status: unknown } | undefined;
    preflightedPlan?: PreflightedPlan<TPrepared>;
    prepareTask: (index: number) => Promise<TPrepared>;
  },
): Promise<Map<string, TPrepared>> {
  const candidate = params.preflightedPlan;
  if (candidate && params.canvas) {
    const [owner] = await tx<{ status: unknown; agent_snapshot_json: unknown }[]>`
      SELECT * FROM jobs
      WHERE id = ${params.planJobId} AND project_id = ${params.projectId} AND canvas_id = ${params.canvasId}
        AND type = 'hub_reason' AND agent_snapshot_json->>'role_kind' = 'hub'
      FOR SHARE`;
    if (owner && await isPreflightedPlanFresh(tx, candidate, {
      eventId: params.eventId,
      jobId: params.jobId,
      canvasId: params.canvasId,
      projectId: params.projectId,
      planJobId: params.planJobId,
      objectiveId: params.objectiveId,
      objectiveRevision: params.objectiveRevision,
      taskIds: params.tasks.map((task) => task.id),
      canvas: params.canvas,
      owner,
    })) {
      const reused = new Map<string, TPrepared>();
      for (const [taskId, entry] of candidate.preparedByTaskId) {
        reused.set(taskId, { ...entry, owner });
      }
      return reused;
    }
  }
  const preparedByTaskId = new Map<string, TPrepared>();
  for (let i = 0; i < params.tasks.length; i += 1) {
    preparedByTaskId.set(params.tasks[i]!.id, await params.prepareTask(i));
  }
  return preparedByTaskId;
}

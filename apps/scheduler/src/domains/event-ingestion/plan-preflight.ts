import { createHash } from "node:crypto";
import { planModelUnavailable } from "../../control-input.js";
import { snapshotUpstreamModel } from "../../provider-effective-model.js";
import { modelCoolingDown } from "../provider-adapter/model-catalog-health.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import { projectKnowledgeCatalogRows } from "../project-knowledge/catalog-snapshot.js";
import { extractCanvasExplicitSharedAssetInputs } from "../shared-assets/job-selection.js";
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
  configWatermark: string;
}

type PlanModel = Pick<AgentRuntimeSnapshot, "credential_id" | "credential_provider" | "agent_cli" | "pi_provider"
  | "model" | "upstream_model" | "credential_selection">;

type PreparedEntry = { owner: unknown; prepared: { snapshot: PlanModel } };

export function coolingSnapshotModel(snapshot: PlanModel): string | null {
  const model = snapshotUpstreamModel(snapshot);
  return snapshot.credential_id && model && modelCoolingDown(snapshot.credential_id, model) ? model : null;
}

export interface PreflightedPlan<TPrepared extends PreparedEntry = PreparedEntry> {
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

export function normalizeRuntimeImageVersionIds(ids: readonly (string | null | undefined)[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && UUID_PATTERN.test(id)) unique.add(id.toLowerCase());
  }
  return [...unique].sort();
}

/**
 * 前后各读一次，按主键排序后在库内汇总。大目录只取 PostgreSQL 行版本：
 * 同一请求内，原地更新也会产生新的 (xmin, ctid)，不依赖业务时间戳或版本自增。
 * 调度游标、心跳等高频字段不参与准入，热表只比较实际投影。
 */
async function readConfigWatermarks(
  db: EventIngestionDatabase | EventIngestionTransaction,
  { projectId, canvasId, planJobId }: Pick<PreflightedPlan, "projectId" | "canvasId" | "planJobId">,
  target: unknown,
  runtimeImageVersionIds: readonly string[],
) {
  const inputs = extractCanvasExplicitSharedAssetInputs(target).map((input) => input.version_id);
  const [row] = await db<{ config_watermark: string; trusted_selected_count: number }[]>`
    WITH providers AS (
      SELECT id, name, provider, project_id, key_version, agent_cli, settings_config_json, public_metadata_json,
             meta_json, model_catalog_json, model_catalog_fetched_at, health_status, health_error_category
      FROM credentials
      WHERE kind = 'llm_provider' AND status = 'active' AND (project_id IS NULL OR project_id = ${projectId})
    ), asset_policy AS (
      SELECT platform_enabled FROM shared_asset_project_policies WHERE project_id = ${projectId}
    ), owner_trigger AS (
      SELECT payload_json->'trigger' AS trigger FROM jobs WHERE id = ${planJobId}
    )
    SELECT encode(sha256(convert_to(ROW(
      p.updated_at, p.config_json, g.rules_json, g.runtime_registry_channel,
      (SELECT trigger FROM owner_trigger),
      (SELECT (id, after_json) FROM audit_logs
        WHERE actor_type = 'system' AND actor_id = 'target-authorization' AND action = 'task.target_authorization'
          AND project_id = p.id AND resource_type = 'canvas' AND resource_id = ${canvasId}
        ORDER BY id DESC LIMIT 1),
      ARRAY(SELECT (id, xmin, ctid) FROM agent_roles WHERE project_id IS NULL OR project_id = p.id ORDER BY id),
      ARRAY(SELECT (id, xmin, ctid) FROM role_configs WHERE project_id IS NULL OR project_id = p.id ORDER BY id),
      ARRAY(SELECT (f.id, f.role_config_id, f.path, f.content_sha256, sha256(convert_to(f.content, 'UTF8')))
        FROM role_config_files f JOIN role_configs c ON c.id = f.role_config_id
        WHERE c.project_id IS NULL OR c.project_id = p.id ORDER BY f.id),
      ARRAY(SELECT (id, xmin, ctid, image_key, name, description, source_kind, official, enabled, project_opt_in, visible_project_ids)
        FROM runtime_images ORDER BY id),
      ARRAY(SELECT (runtime_image_id, xmin, ctid, enabled) FROM project_runtime_images WHERE project_id = p.id ORDER BY runtime_image_id),
      ARRAY(SELECT (id, xmin, ctid) FROM runtime_image_versions WHERE trust_status = 'trusted' ORDER BY id),
      ARRAY(SELECT (id, xmin, ctid, version_id, channel, image_ref, resolved_ref, digest) FROM runtime_image_version_refs ORDER BY id),
      ARRAY(SELECT (id, runtime_image_version_id, finished_at) FROM runtime_image_scans WHERE status = 'succeeded' ORDER BY id),
      ARRAY(SELECT (id, xmin, ctid) FROM skill_sources ORDER BY id),
      ARRAY(SELECT (skill_source_id, xmin, ctid, enabled, revocation_epoch) FROM project_skill_sources WHERE project_id = p.id ORDER BY skill_source_id),
      ARRAY(SELECT c FROM providers c ORDER BY id),
      CASE WHEN EXISTS (SELECT 1 FROM providers) THEN ARRAY(
        SELECT (id, agent_snapshot_json->>'credential_id', agent_snapshot_json->>'credential_provider',
                agent_snapshot_json->>'upstream_model', agent_snapshot_json->>'model')
        FROM jobs WHERE status IN ('claimed','provisioning','running')
          AND (agent_snapshot_json->>'credential_id' IN (SELECT id::text FROM providers)
            OR agent_snapshot_json->>'credential_provider' IN (SELECT provider FROM providers)) ORDER BY id)
      END,
      CASE WHEN (SELECT count(*) FROM providers) > 1 THEN ARRAY(
        SELECT (agent_snapshot_json->>'credential_id', count(*),
                count(*) FILTER (WHERE status IN ('pending','claimed','provisioning','running','waiting_human')))
        FROM jobs WHERE project_id = p.id AND agent_snapshot_json->>'credential_id' IN (SELECT id::text FROM providers)
        GROUP BY agent_snapshot_json->>'credential_id' ORDER BY agent_snapshot_json->>'credential_id')
      END,
      ARRAY(SELECT (f.id, f.node_id, f.job_id, f.severity, f.location, j.canvas_id, j.project_id)
        FROM findings f LEFT JOIN jobs j ON j.id = f.job_id
        WHERE f.project_id = p.id AND (j.canvas_id = ${canvasId}
          OR f.id::text = (SELECT trigger->>'finding_id' FROM owner_trigger)
          OR f.id::text IN (SELECT lower(body_json->>'finding_id') FROM canvas_nodes
            WHERE canvas_id = ${canvasId} AND node_type = 'finding'))
        ORDER BY f.id),
      (SELECT platform_enabled FROM asset_policy),
      ARRAY(SELECT (a.id, a.xmin, a.ctid, v.id, v.xmin, v.ctid, c.xmin, c.ctid, heat.uses, heat.last_used)
        FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id = a.id
          AND (v.version = a.current_version OR v.id = ANY(${inputs}::uuid[]))
        LEFT JOIN shared_asset_version_classifications c ON c.version_id = v.id
        LEFT JOIN LATERAL (
          SELECT count(*) AS uses, max(u.created_at) AS last_used FROM shared_asset_usages u
          WHERE u.asset_id = a.id AND u.kind IN ('delivered','cited') AND u.result = 'ok'
        ) heat ON true
        WHERE a.status = 'active' AND (a.project_id = p.id OR (a.scope_type = 'platform' AND (SELECT platform_enabled FROM asset_policy)))
        ORDER BY a.id, v.id),
      ARRAY(SELECT k FROM (${projectKnowledgeCatalogRows(db, projectId)}) k ORDER BY item_id, version_id, grant_id)
    )::text, 'UTF8')), 'hex') AS config_watermark,
    (SELECT count(*)::int FROM runtime_image_versions
      WHERE id = ANY(${runtimeImageVersionIds}::uuid[]) AND trust_status = 'trusted') AS trusted_selected_count
    FROM projects p CROSS JOIN global_settings g WHERE p.id = ${projectId} AND g.id = 'global'`;
  return row;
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
  const watermarks = await readConfigWatermarks(db, params, canvas.target_json, []);
  if (!watermarks?.config_watermark) return null;
  return {
    canvasTargetSha256: sha256CanonicalJson(canvas.target_json),
    canvasChangeRevision: String(canvas.change_revision),
    canvasStatus: String(canvas.status),
    ownerStatus: String(owner.status),
    ownerSnapshotSha256: sha256CanonicalJson(owner.agent_snapshot_json),
    configWatermark: watermarks.config_watermark,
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
export async function planPreflightStatus(
  tx: EventIngestionTransaction,
  preflighted: PreflightedPlan,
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
): Promise<"fresh" | "cooled" | "stale"> {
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
    return "stale";
  }
  const { stamp } = preflighted;
  if (
    sha256CanonicalJson(current.canvas.target_json) !== stamp.canvasTargetSha256
    || String(current.canvas.change_revision) !== stamp.canvasChangeRevision
    || String(current.canvas.status) !== stamp.canvasStatus
    || String(current.owner.status) !== stamp.ownerStatus
    || sha256CanonicalJson(current.owner.agent_snapshot_json) !== stamp.ownerSnapshotSha256
  ) {
    return "stale";
  }
  const watermarks = await readConfigWatermarks(tx, current, current.canvas.target_json, preflighted.runtimeImageVersionIds);
  if (!watermarks || watermarks.config_watermark !== stamp.configWatermark
    || watermarks.trusted_selected_count !== preflighted.runtimeImageVersionIds.length) return "stale";
  // 网关冷却只在进程内生效。每次写事务重试都要在水印查询之后复查本批实际选中的模型。
  for (const { prepared } of preflighted.preparedByTaskId.values()) {
    if (coolingSnapshotModel(prepared.snapshot)) return "cooled";
  }
  return "fresh";
}

export async function runPlanPreflight<TPrepared extends PreparedEntry>(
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

// 只承认原同模型池中本轮重新通过授权和容量检查的账号，不能借冷却切换路由或模型。
function admittedPeer(prior: PlanModel, next: PlanModel): boolean {
  const peer = prior.credential_selection?.candidates.find(c => c.credential_id === next.credential_id);
  return peer !== undefined && (peer.skipped === null || peer.skipped === "at_capacity")
    && next.credential_selection?.error_code === null && !coolingSnapshotModel(next)
    && next.credential_provider === prior.credential_provider && next.agent_cli === prior.agent_cli
    && next.pi_provider === prior.pi_provider && snapshotUpstreamModel(next) === snapshotUpstreamModel(prior);
}

export async function resolvePreparedPlanTasks<TPrepared extends PreparedEntry>(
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
    prepareTask: (index: number, preflightModel?: string | null) => Promise<TPrepared>;
  },
): Promise<Map<string, TPrepared>> {
  const candidate = params.preflightedPlan;
  let cooledTasks: ReadonlyMap<string, TPrepared> | undefined;
  if (candidate && params.canvas) {
    const [owner] = await tx<{ status: unknown; agent_snapshot_json: unknown }[]>`
      SELECT * FROM jobs
      WHERE id = ${params.planJobId} AND project_id = ${params.projectId} AND canvas_id = ${params.canvasId}
        AND type = 'hub_reason' AND agent_snapshot_json->>'role_kind' = 'hub'
      FOR SHARE`;
    const status = owner ? await planPreflightStatus(tx, candidate, {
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
    }) : "stale";
    if (status === "fresh") {
      const reused = new Map<string, TPrepared>();
      for (const [taskId, entry] of candidate.preparedByTaskId) {
        reused.set(taskId, { ...entry, owner });
      }
      return reused;
    }
    // 版本失效时，旧模型和候选账号都不能约束本次准入。
    if (status === "cooled") cooledTasks = candidate.preparedByTaskId;
  }
  const preparedByTaskId = new Map<string, TPrepared>();
  for (let i = 0; i < params.tasks.length; i += 1) {
    const taskId = params.tasks[i]!.id;
    const prior = cooledTasks?.get(taskId)?.prepared.snapshot;
    const cooledModel = prior && coolingSnapshotModel(prior);
    const entry = cooledModel ? await params.prepareTask(i, cooledModel) : await params.prepareTask(i);
    if (prior && (cooledModel || coolingSnapshotModel(prior)) && !admittedPeer(prior, entry.prepared.snapshot)) {
      throw planModelUnavailable(`plan.tasks.${i}`);
    }
    preparedByTaskId.set(taskId, entry);
  }
  return preparedByTaskId;
}

import type { ISql } from "postgres";
import type {
  SharedAssetRetentionAction,
  SharedAssetRetentionHoldReason,
  SharedAssetRetentionProjection,
  SharedAssetRetentionSweepItem,
  SharedAssetRetentionSweepResult,
  SharedAssetUsageKind,
  SharedAssetUsageResult,
  SharedAssetUsageSummary,
  SharedAssetVersionUsageSummary,
} from "@deepsonar/shared-types";
import { config } from "../../config.js";
import { insertAuditLog } from "../../audit.js";
import { sql } from "../../db.js";
import { warnSwallowedError } from "../../safe-error-log.js";

const DAY_MS = 86_400_000;
const RETENTION_SWEEP_BATCH_LIMIT = 100;

/** 项目共享资产保留与自动归档默认开关（未写入策略行时默认开启）。 */
export const DEFAULT_SHARED_ASSET_RETENTION_ENABLED = true;
/** 项目共享资产默认保留天数（90 天无使用记录后可恢复归档）。 */
export const DEFAULT_SHARED_ASSET_RETENTION_DAYS = 90;

/** 与 database/schema.sql jobs.status 保持一致的 5 种活跃作业状态（被任一活跃作业引用时禁止归档）。 */
export const ACTIVE_JOB_STATUSES_FOR_RETENTION = [
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
] as const;

export interface SharedAssetProjectRetentionPolicy {
  project_id: string;
  platform_enabled: boolean;
  retention_enabled: boolean;
  retention_days: number | null;
  retention_action: SharedAssetRetentionAction;
  revision: number;
  updated_by?: string | null;
  updated_at?: string;
}

export interface AssetVersionUsageRaw {
  version_id: string;
  asset_id: string;
  version: number;
  bytes: number;
  created_at: Date;
  candidate_count: number;
  active_job_candidate_count: number;
  delivered_count: number;
  cited_count: number;
  message_attachment_count: number;
  preview_ok_count: number;
  download_ok_count: number;
  access_failed_count: number;
  last_used_at: Date | null;
  last_accessed_at: Date | null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function maxDate(...values: Array<Date | null | undefined>): Date | null {
  let latest: Date | null = null;
  for (const item of values) {
    if (!item) continue;
    if (!latest || item.getTime() > latest.getTime()) latest = item;
  }
  return latest;
}

export function buildSharedAssetUsageSummary(input: {
  candidate_count: number;
  delivered_count: number;
  cited_count: number;
  preview_ok_count: number;
  download_ok_count: number;
  access_failed_count: number;
  last_used_at: Date | string | null;
  last_accessed_at: Date | string | null;
}): SharedAssetUsageSummary {
  const observed =
    input.delivered_count > 0 ||
    input.cited_count > 0 ||
    input.preview_ok_count > 0 ||
    input.download_ok_count > 0;
  return {
    observation_state: observed ? "observed" : "no_recorded_usage",
    candidate_count: input.candidate_count,
    delivered_count: input.delivered_count,
    cited_count: input.cited_count,
    preview_ok_count: input.preview_ok_count,
    download_ok_count: input.download_ok_count,
    access_failed_count: input.access_failed_count,
    last_used_at: toIso(input.last_used_at),
    last_accessed_at: toIso(input.last_accessed_at),
  };
}

export function emptySharedAssetUsageSummary(): SharedAssetUsageSummary {
  return {
    observation_state: "no_recorded_usage",
    candidate_count: 0,
    delivered_count: 0,
    cited_count: 0,
    preview_ok_count: 0,
    download_ok_count: 0,
    access_failed_count: 0,
    last_used_at: null,
    last_accessed_at: null,
  };
}

/**
 * 整项资产级别的保留资格评估（纯函数）。
 * 严禁因为旧版本 v1 未使用而把已有新版本 v2 或已被交付/引用的整项资产归档。
 */
export function evaluateSharedAssetRetention(input: {
  scopeType: "platform" | "project" | "finding";
  status: "active" | "archived" | "quarantined";
  policy: {
    retention_enabled: boolean;
    retention_days: number | null;
    retention_action?: SharedAssetRetentionAction;
  };
  latestVersionCreatedAt: Date;
  restoredAt?: Date | null;
  now?: Date;
  assetFacts: {
    deliveredCount: number;
    citedCount: number;
    messageAttachmentCount: number;
    activeJobCandidateCount: number;
    lastOkAccessAt: Date | null;
  };
}): SharedAssetRetentionProjection {
  const now = input.now ?? new Date();
  const action: SharedAssetRetentionAction = input.policy.retention_action ?? "archive";
  const retentionDays = input.policy.retention_days ?? null;
  const enabled = Boolean(input.policy.retention_enabled);
  const holds: SharedAssetRetentionHoldReason[] = [];

  if (input.status === "quarantined") holds.push("quarantined");
  if (input.scopeType !== "project") holds.push("non_project_scope");
  if (!enabled) holds.push("retention_disabled");
  else if (!retentionDays || retentionDays < 1) holds.push("policy_not_configured");

  if (input.assetFacts.citedCount > 0) holds.push("cited_by_report");
  if (input.assetFacts.messageAttachmentCount > 0) holds.push("attached_to_message");
  if (input.assetFacts.activeJobCandidateCount > 0) holds.push("active_job_candidate");
  if (input.assetFacts.deliveredCount > 0) holds.push("version_delivered");

  const hasPermanentHold = holds.some((reason) =>
    reason === "quarantined" ||
    reason === "non_project_scope" ||
    reason === "cited_by_report" ||
    reason === "attached_to_message" ||
    reason === "active_job_candidate" ||
    reason === "version_delivered",
  );

  let expiresAt: string | null = null;
  if (enabled && retentionDays && retentionDays >= 1) {
    const retentionMs = retentionDays * DAY_MS;
    const latestDeadline = new Date(input.latestVersionCreatedAt.getTime() + retentionMs);
    const restoredDeadline = input.restoredAt
      ? new Date(input.restoredAt.getTime() + retentionMs)
      : null;
    const accessDeadline = input.assetFacts.lastOkAccessAt
      ? new Date(input.assetFacts.lastOkAccessAt.getTime() + retentionMs)
      : null;
    const windowDeadline = restoredDeadline && restoredDeadline.getTime() > latestDeadline.getTime()
      ? restoredDeadline
      : latestDeadline;
    if (now.getTime() < windowDeadline.getTime()) {
      holds.push("within_retention_window");
    } else if (accessDeadline && now.getTime() < accessDeadline.getTime()) {
      holds.push("recent_access_observed");
    }
    if (!hasPermanentHold) {
      const effectiveDeadline = accessDeadline && accessDeadline.getTime() > windowDeadline.getTime()
        ? accessDeadline
        : windowDeadline;
      expiresAt = effectiveDeadline.toISOString();
    }
  }

  return {
    enabled,
    retention_days: retentionDays,
    action,
    eligible: input.status === "active" && holds.length === 0,
    expires_at: expiresAt,
    hold_reasons: holds,
  };
}

export async function recordSharedAssetUsage(
  db: typeof sql | ISql,
  input: {
    assetId: string;
    versionId: string;
    projectId?: string | null;
    jobId?: string | null;
    attemptId?: string | null;
    kind: SharedAssetUsageKind;
    result?: SharedAssetUsageResult;
    actorId?: string | null;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  const exec = db as typeof sql;
  await exec`
    INSERT INTO shared_asset_usages (
      asset_id, version_id, project_id, job_id, attempt_id, kind, result, actor_id, detail_json
    ) VALUES (
      ${input.assetId},
      ${input.versionId},
      ${input.projectId ?? null},
      ${input.jobId ?? null},
      ${input.attemptId ?? null},
      ${input.kind},
      ${input.result ?? "ok"},
      ${input.actorId ?? null},
      ${exec.json((input.detail ?? {}) as never)}
    )`;
}

export async function recordSharedAssetUsageBestEffort(
  input: Parameters<typeof recordSharedAssetUsage>[1],
): Promise<void> {
  try {
    await recordSharedAssetUsage(sql, input);
  } catch (error) {
    warnSwallowedError("shared-assets", "usage_record", error, {
      asset_id: input.assetId,
      version_id: input.versionId,
      kind: input.kind,
    });
  }
}

async function queryAssetVersionsUsage(
  db: typeof sql | ISql,
  assetIds: string[],
): Promise<AssetVersionUsageRaw[]> {
  if (!assetIds.length) return [];
  const exec = db as typeof sql;
  const activeStatuses = [...ACTIVE_JOB_STATUSES_FOR_RETENTION];
  // 只展开目标项目的活跃快照。快照与绑定按作业、版本去重，快照本身不追加历史候选次数。
  const rows = await exec`
    WITH target_versions AS (
      SELECT v.id AS version_id, v.asset_id, v.version, v.bytes, v.created_at,
             CASE WHEN a.scope_type = 'project' THEN a.project_id END AS project_id
        FROM shared_asset_versions v
        JOIN shared_assets a ON a.id = v.asset_id
       WHERE v.asset_id = ANY(${assetIds}::uuid[])
    ),
    active_frozen AS MATERIALIZED (
      SELECT j.id AS job_id, j.project_id, item->>'version_id' AS version_id
        FROM jobs j
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(j.agent_snapshot_json->'shared_assets') = 'array'
               THEN j.agent_snapshot_json->'shared_assets' ELSE '[]'::jsonb END
        ) AS item
       WHERE j.project_id IN (SELECT project_id FROM target_versions WHERE project_id IS NOT NULL)
         AND j.status = ANY(${activeStatuses}::text[])
      UNION ALL
      SELECT j.id AS job_id, j.project_id, item->>'version_id' AS version_id
        FROM jobs j
        JOIN shared_asset_frozen_catalogs c
          ON c.project_id = j.project_id
         AND c.selection_revision = j.agent_snapshot_json->>'shared_assets_catalog_ref'
        CROSS JOIN LATERAL jsonb_array_elements(c.items_json) AS item
       WHERE j.project_id IN (SELECT project_id FROM target_versions WHERE project_id IS NOT NULL)
         AND j.status = ANY(${activeStatuses}::text[])
         AND j.agent_snapshot_json->>'shared_assets_catalog_ref' IS NOT NULL
    ),
    candidates AS (
      SELECT jv.version_id, jv.job_id, true AS bound, j.status = ANY(${activeStatuses}::text[]) AS active
        FROM job_shared_asset_versions jv
        JOIN target_versions tv ON tv.version_id = jv.version_id
        JOIN jobs j ON j.id = jv.job_id
      UNION ALL
      SELECT tv.version_id, f.job_id, false, true
        FROM active_frozen f
        JOIN target_versions tv ON tv.project_id = f.project_id AND tv.version_id::text = f.version_id
    ),
    candidate_agg AS (
      SELECT version_id,
             count(*) FILTER (WHERE bound)::int AS candidate_count,
             count(DISTINCT job_id) FILTER (WHERE active)::int AS active_job_candidate_count
        FROM candidates
       GROUP BY version_id
    ),
    effect_delivery_agg AS (
      SELECT (e.settlement_json->>'version_id')::uuid AS version_id,
             count(*)::int AS delivered_count,
             max(COALESCE(e.settled_at, e.updated_at)) AS last_delivered_at
        FROM job_attempt_effects e
       WHERE e.effect_kind = 'shared_asset_deliver'
         AND e.status = 'settled'
         AND e.settlement_json->>'outcome' = 'delivered'
         AND e.settlement_json->>'version_id' IS NOT NULL
         AND (e.settlement_json->>'version_id')::uuid IN (SELECT version_id FROM target_versions)
       GROUP BY (e.settlement_json->>'version_id')::uuid
    ),
    citation_agg AS (
      SELECT r.version_id,
             count(*)::int AS cited_count,
             max(COALESCE(tr.created_at, fr.created_at)) AS last_cited_at
        FROM report_asset_citations r
        JOIN target_versions tv ON tv.version_id = r.version_id
        LEFT JOIN task_reports tr ON tr.id = r.task_report_id
        LEFT JOIN finding_reports fr ON fr.id = r.finding_report_id
       GROUP BY r.version_id
    ),
    attachment_agg AS (
      SELECT ha.version_id, count(*)::int AS attachment_count
        FROM human_message_attachments ha
        JOIN target_versions tv ON tv.version_id = ha.version_id
       GROUP BY ha.version_id
    ),
    usage_agg AS (
      SELECT u.version_id,
             count(*) FILTER (WHERE u.kind = 'candidate')::int AS usage_candidate_count,
             count(*) FILTER (WHERE u.kind = 'delivered' AND u.result = 'ok')::int AS usage_delivered_count,
             count(*) FILTER (WHERE u.kind = 'cited' AND u.result = 'ok')::int AS usage_cited_count,
             count(*) FILTER (WHERE u.kind = 'preview' AND u.result = 'ok')::int AS preview_ok_count,
             count(*) FILTER (WHERE u.kind = 'download' AND u.result = 'ok')::int AS download_ok_count,
             count(*) FILTER (WHERE u.kind IN ('preview', 'download') AND u.result <> 'ok')::int AS access_failed_count,
             max(u.created_at) FILTER (WHERE u.kind IN ('delivered', 'cited') AND u.result = 'ok') AS last_usage_used_at,
             max(u.created_at) FILTER (WHERE u.kind IN ('preview', 'download') AND u.result = 'ok') AS last_accessed_at
        FROM shared_asset_usages u
        JOIN target_versions tv ON tv.version_id = u.version_id
       GROUP BY u.version_id
    )
    SELECT tv.version_id,
           tv.asset_id,
           tv.version,
           tv.bytes,
           tv.created_at,
           GREATEST(COALESCE(ca.candidate_count, 0), COALESCE(ua.usage_candidate_count, 0))::int AS candidate_count,
           COALESCE(ca.active_job_candidate_count, 0)::int AS active_job_candidate_count,
           GREATEST(COALESCE(ed.delivered_count, 0), COALESCE(ua.usage_delivered_count, 0))::int AS delivered_count,
           GREATEST(COALESCE(ci.cited_count, 0), COALESCE(ua.usage_cited_count, 0))::int AS cited_count,
           COALESCE(aa.attachment_count, 0)::int AS message_attachment_count,
           COALESCE(ua.preview_ok_count, 0)::int AS preview_ok_count,
           COALESCE(ua.download_ok_count, 0)::int AS download_ok_count,
           COALESCE(ua.access_failed_count, 0)::int AS access_failed_count,
           GREATEST(ed.last_delivered_at, ci.last_cited_at, ua.last_usage_used_at) AS last_used_at,
           ua.last_accessed_at
      FROM target_versions tv
      LEFT JOIN candidate_agg ca ON ca.version_id = tv.version_id
      LEFT JOIN effect_delivery_agg ed ON ed.version_id = tv.version_id
      LEFT JOIN citation_agg ci ON ci.version_id = tv.version_id
      LEFT JOIN attachment_agg aa ON aa.version_id = tv.version_id
      LEFT JOIN usage_agg ua ON ua.version_id = tv.version_id
     ORDER BY tv.asset_id, tv.version DESC`;

  return rows.map((row) => ({
    version_id: String(row.version_id),
    asset_id: String(row.asset_id),
    version: Number(row.version),
    bytes: Number(row.bytes),
    created_at: toDate(row.created_at as Date | string) ?? new Date(0),
    candidate_count: Number(row.candidate_count ?? 0),
    active_job_candidate_count: Number(row.active_job_candidate_count ?? 0),
    delivered_count: Number(row.delivered_count ?? 0),
    cited_count: Number(row.cited_count ?? 0),
    message_attachment_count: Number(row.message_attachment_count ?? 0),
    preview_ok_count: Number(row.preview_ok_count ?? 0),
    download_ok_count: Number(row.download_ok_count ?? 0),
    access_failed_count: Number(row.access_failed_count ?? 0),
    last_used_at: toDate(row.last_used_at as Date | string | null),
    last_accessed_at: toDate(row.last_accessed_at as Date | string | null),
  }));
}

function summarizeAssetVersions(
  versions: AssetVersionUsageRaw[],
  meta: {
    scopeType: "platform" | "project" | "finding";
    status: "active" | "archived" | "quarantined";
    policy: { retention_enabled: boolean; retention_days: number | null; retention_action: SharedAssetRetentionAction };
    restoredAt?: Date | null;
    now?: Date;
  },
): {
  usage: SharedAssetUsageSummary;
  versions_usage: SharedAssetVersionUsageSummary[];
  retention: SharedAssetRetentionProjection;
  latestVersionCreatedAt: Date;
} {
  let candidateCount = 0;
  let activeJobCandidateCount = 0;
  let deliveredCount = 0;
  let citedCount = 0;
  let messageAttachmentCount = 0;
  let previewOkCount = 0;
  let downloadOkCount = 0;
  let accessFailedCount = 0;
  let lastUsedAt: Date | null = null;
  let lastAccessedAt: Date | null = null;
  let latestVersionCreatedAt = new Date(0);

  const versionsUsage: SharedAssetVersionUsageSummary[] = versions.map((v) => {
    candidateCount += v.candidate_count;
    activeJobCandidateCount += v.active_job_candidate_count;
    deliveredCount += v.delivered_count;
    citedCount += v.cited_count;
    messageAttachmentCount += v.message_attachment_count;
    previewOkCount += v.preview_ok_count;
    downloadOkCount += v.download_ok_count;
    accessFailedCount += v.access_failed_count;
    lastUsedAt = maxDate(lastUsedAt, v.last_used_at);
    lastAccessedAt = maxDate(lastAccessedAt, v.last_accessed_at);
    if (v.created_at.getTime() > latestVersionCreatedAt.getTime()) latestVersionCreatedAt = v.created_at;
    return {
      version_id: v.version_id,
      version: v.version,
      bytes: v.bytes,
      created_at: v.created_at.toISOString(),
      ...buildSharedAssetUsageSummary(v),
    };
  });

  const usage = buildSharedAssetUsageSummary({
    candidate_count: candidateCount,
    delivered_count: deliveredCount,
    cited_count: citedCount,
    preview_ok_count: previewOkCount,
    download_ok_count: downloadOkCount,
    access_failed_count: accessFailedCount,
    last_used_at: lastUsedAt,
    last_accessed_at: lastAccessedAt,
  });

  const retention = evaluateSharedAssetRetention({
    scopeType: meta.scopeType,
    status: meta.status,
    policy: meta.policy,
    latestVersionCreatedAt,
    restoredAt: meta.restoredAt ?? null,
    now: meta.now,
    assetFacts: {
      deliveredCount,
      citedCount,
      messageAttachmentCount,
      activeJobCandidateCount,
      lastOkAccessAt: lastAccessedAt,
    },
  });

  return { usage, versions_usage: versionsUsage, retention, latestVersionCreatedAt };
}

export async function readSharedAssetProjectPolicy(
  db: typeof sql | ISql,
  projectId: string,
): Promise<SharedAssetProjectRetentionPolicy> {
  const exec = db as typeof sql;
  const [policy] = await exec`
    SELECT project_id, platform_enabled, retention_enabled, retention_days, retention_action, revision, updated_by, updated_at
      FROM shared_asset_project_policies
     WHERE project_id = ${projectId}`;
  if (!policy) {
    return {
      project_id: projectId,
      platform_enabled: false,
      retention_enabled: DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
      retention_days: DEFAULT_SHARED_ASSET_RETENTION_DAYS,
      retention_action: "archive",
      revision: 0,
    };
  }
  return {
    project_id: String(policy.project_id),
    platform_enabled: Boolean(policy.platform_enabled),
    retention_enabled: Boolean(policy.retention_enabled),
    retention_days: policy.retention_days == null ? null : Number(policy.retention_days),
    retention_action: (policy.retention_action === "archive" ? "archive" : "archive"),
    revision: Number(policy.revision),
    updated_by: policy.updated_by == null ? null : String(policy.updated_by),
    updated_at: toIso(policy.updated_at as Date | string | null) ?? undefined,
  };
}

export async function loadSharedAssetUsageProjections(
  db: typeof sql | ISql,
  items: Array<{
    id: string;
    scope_type: "platform" | "project" | "finding";
    project_id: string | null;
    status: "active" | "archived" | "quarantined";
    restored_at?: Date | string | null;
  }>,
  now?: Date,
): Promise<Map<string, {
  usage: SharedAssetUsageSummary;
  versions_usage: SharedAssetVersionUsageSummary[];
  retention: SharedAssetRetentionProjection;
}>> {
  const result = new Map<string, {
    usage: SharedAssetUsageSummary;
    versions_usage: SharedAssetVersionUsageSummary[];
    retention: SharedAssetRetentionProjection;
  }>();
  if (!items.length) return result;

  const assetIds = items.map((item) => item.id);
  const projectIds = [...new Set(items.map((item) => item.project_id).filter((id): id is string => Boolean(id)))];
  const exec = db as typeof sql;

  const [versionRows, policyRows] = await Promise.all([
    queryAssetVersionsUsage(exec, assetIds),
    projectIds.length
      ? exec`
          SELECT project_id, retention_enabled, retention_days, retention_action
            FROM shared_asset_project_policies
           WHERE project_id = ANY(${projectIds}::uuid[])`
      : Promise.resolve([]),
  ]);

  const byAsset = new Map<string, AssetVersionUsageRaw[]>();
  for (const row of versionRows) {
    const list = byAsset.get(row.asset_id) ?? [];
    list.push(row);
    byAsset.set(row.asset_id, list);
  }
  const policies = new Map<string, { retention_enabled: boolean; retention_days: number | null; retention_action: SharedAssetRetentionAction }>();
  for (const row of policyRows) {
    policies.set(String(row.project_id), {
      retention_enabled: Boolean(row.retention_enabled),
      retention_days: row.retention_days == null ? null : Number(row.retention_days),
      retention_action: "archive",
    });
  }

  for (const item of items) {
    const policy = (item.scope_type === "project" && item.project_id ? policies.get(item.project_id) : undefined) ?? (
      item.scope_type === "project"
        ? {
            retention_enabled: DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
            retention_days: DEFAULT_SHARED_ASSET_RETENTION_DAYS,
            retention_action: "archive" as const,
          }
        : {
            retention_enabled: false,
            retention_days: null,
            retention_action: "archive" as const,
          }
    );
    const versions = byAsset.get(item.id) ?? [];
    const summary = summarizeAssetVersions(versions, {
      scopeType: item.scope_type,
      status: item.status,
      policy,
      restoredAt: toDate(item.restored_at),
      now,
    });
    result.set(item.id, {
      usage: summary.usage,
      versions_usage: summary.versions_usage,
      retention: summary.retention,
    });
  }
  return result;
}

/**
 * 项目级共享资产保留期巡检/归档。
 * 默认 dryRun=true；当项目默认开启或显式开启 retention_enabled 且干跑关闭时，才在资产行锁内二次核验全部保留条件后归档（可恢复，不物理删，不改冻结报告引用）。
 */
export async function sweepProjectSharedAssetRetention(input: {
  projectId: string;
  dryRun?: boolean;
  actorType?: "user" | "internal";
  actorId?: string;
  now?: Date;
  limit?: number;
}): Promise<SharedAssetRetentionSweepResult> {
  const dryRun = input.dryRun !== false;
  const now = input.now ?? new Date();
  const limit = Math.min(Math.max(input.limit ?? RETENTION_SWEEP_BATCH_LIMIT, 1), 200);
  const policy = await readSharedAssetProjectPolicy(sql, input.projectId);

  const assets = await sql`
    SELECT id, scope_type, project_id, logical_key, status, current_version, restored_at
      FROM shared_assets
     WHERE scope_type = 'project'
       AND project_id = ${input.projectId}
       AND status = 'active'
     ORDER BY created_at ASC, id ASC`;

  const assetIds = assets.map((row) => String(row.id));
  const versionRows = await queryAssetVersionsUsage(sql, assetIds);
  const byAsset = new Map<string, AssetVersionUsageRaw[]>();
  for (const row of versionRows) {
    const list = byAsset.get(row.asset_id) ?? [];
    list.push(row);
    byAsset.set(row.asset_id, list);
  }

  const protectedCounts: Partial<Record<SharedAssetRetentionHoldReason, number>> = {};
  const candidates: SharedAssetRetentionSweepItem[] = [];

  for (const asset of assets) {
    const id = String(asset.id);
    const summary = summarizeAssetVersions(byAsset.get(id) ?? [], {
      scopeType: "project",
      status: "active",
      policy,
      restoredAt: toDate(asset.restored_at as Date | string | null),
      now,
    });
    if (!summary.retention.eligible) {
      for (const reason of summary.retention.hold_reasons) {
        protectedCounts[reason] = (protectedCounts[reason] ?? 0) + 1;
      }
      continue;
    }
    if (summary.retention.expires_at) {
      candidates.push({
        asset_id: id,
        logical_key: String(asset.logical_key),
        current_version: Number(asset.current_version),
        latest_version_created_at: summary.latestVersionCreatedAt.toISOString(),
        expires_at: summary.retention.expires_at,
      });
    }
  }

  let archivedCount = 0;
  if (!dryRun && policy.retention_enabled && policy.retention_days && candidates.length > 0) {
    const batch = candidates.slice(0, limit);
    for (const candidate of batch) {
      const archived = await sql.begin(async (tx) => {
        // 统一锁顺序：projects → shared_assets → shared_asset_project_policies，避免死锁；
        // FOR SHARE 与 PATCH /policy 的 FOR NO KEY UPDATE 互斥，保证管理员关闭策略确认后不会再提交归档。
        const [projectRow] = await tx`
          SELECT id
            FROM projects
           WHERE id = ${input.projectId}
           FOR SHARE`;
        if (!projectRow) return false;
        const [locked] = await tx`
          SELECT id, scope_type, project_id, logical_key, status, current_version, restored_at
            FROM shared_assets
           WHERE id = ${candidate.asset_id}
             AND scope_type = 'project'
             AND project_id = ${input.projectId}
             AND status = 'active'
             FOR UPDATE`;
        if (!locked) return false;
        const freshPolicy = await readSharedAssetProjectPolicy(tx, input.projectId);
        const freshVersions = await queryAssetVersionsUsage(tx, [candidate.asset_id]);
        const freshSummary = summarizeAssetVersions(freshVersions, {
          scopeType: "project",
          status: "active",
          policy: freshPolicy,
          restoredAt: toDate(locked.restored_at as Date | string | null),
          now,
        });
        if (!freshSummary.retention.eligible) return false;
        await tx`
          UPDATE shared_assets
             SET status = 'archived', archived_at = COALESCE(archived_at, now())
           WHERE id = ${candidate.asset_id}`;
        await insertAuditLog(tx, {
          actorType: input.actorType ?? "internal",
          actorId: input.actorId ?? "retention_sweeper",
          action: "shared_asset.retention.archive",
          projectId: input.projectId,
          resourceType: "shared_asset",
          resourceId: candidate.asset_id,
          before: { status: "active", current_version: Number(locked.current_version) },
          after: {
            status: "archived",
            logical_key: String(locked.logical_key),
            retention_days: freshPolicy.retention_days,
            expires_at: freshSummary.retention.expires_at,
          },
          result: "ok",
        });
        return true;
      });
      if (archived) archivedCount += 1;
    }
  }

  return {
    project_id: input.projectId,
    dry_run: dryRun,
    retention_enabled: policy.retention_enabled,
    retention_days: policy.retention_days,
    action: policy.retention_action,
    scanned: assets.length,
    eligible_count: candidates.length,
    archived_count: archivedCount,
    protected_counts: protectedCounts,
    candidates: candidates.slice(0, limit),
  };
}

/**
 * 后台按项目策略巡检共享资产保留期。
 * 扫描未显式关闭的活跃项目（无策略行按默认开启 90 天处理，有策略行须 retention_enabled=true 且 retention_days 非空），
 * 且绝不在此巡检中执行物理 CAS Blob 删除（保护项目知识、技能目录与可恢复归档的共享对象）。
 */
export async function runSharedAssetRetentionCleanupPass(options: {
  signal?: AbortSignal;
  now?: Date;
} = {}): Promise<{ projectsScanned: number; archivedCount: number }> {
  const optedIn = await sql`
    SELECT pr.id AS project_id
      FROM projects pr
      LEFT JOIN shared_asset_project_policies p ON p.project_id = pr.id
     WHERE pr.status = 'active'
       AND (
         p.project_id IS NULL
         OR (p.retention_enabled = true AND p.retention_days IS NOT NULL)
       )`;

  let archivedCount = 0;
  for (const row of optedIn) {
    if (options.signal?.aborted) break;
    const result = await sweepProjectSharedAssetRetention({
      projectId: String(row.project_id),
      dryRun: false,
      actorType: "internal",
      actorId: "retention_sweeper",
      now: options.now,
    });
    archivedCount += result.archived_count;
  }

  return {
    projectsScanned: optedIn.length,
    archivedCount,
  };
}

export function startSharedAssetRetentionCleanup(options: {
  intervalSec?: number;
  runPass?: (signal: AbortSignal) => Promise<{ projectsScanned: number; archivedCount: number }>;
  onError?: (error: unknown) => void;
} = {}): () => void {
  const intervalSec = options.intervalSec ?? config.sharedAssets.retentionCleanupIntervalSec;
  if (intervalSec <= 0) return () => {};

  const controller = new AbortController();
  const runPass = options.runPass ?? ((signal) => runSharedAssetRetentionCleanupPass({ signal }));
  const onError = options.onError ?? ((error) => console.error("[shared-asset-retention]", error));
  let running = false;

  const tick = () => {
    if (controller.signal.aborted || running) return;
    running = true;
    void runPass(controller.signal)
      .then((res) => {
        if (res.archivedCount > 0) {
          console.log(
            `[shared-asset-retention] projects=${res.projectsScanned} archived=${res.archivedCount}`,
          );
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) onError(error);
      })
      .finally(() => {
        running = false;
      });
  };

  const timer = setInterval(tick, intervalSec * 1000);
  timer.unref();
  return () => {
    controller.abort();
    clearInterval(timer);
  };
}

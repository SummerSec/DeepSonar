import type { ISql } from "postgres";
import {
  DEFAULT_ARCHIVED_PURGE_DAYS,
  DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS,
  DEFAULT_SHARED_ASSET_RETENTION_DAYS,
  type SharedAssetLifecycle,
  type SharedAssetRetentionAction,
  type SharedAssetRetentionHoldReason,
  type SharedAssetRetentionProjection,
  type SharedAssetRetentionSweepItem,
  type SharedAssetRetentionSweepResult,
  type SharedAssetUsageKind,
  type SharedAssetUsageResult,
  type SharedAssetUsageSummary,
  type SharedAssetVersionUsageSummary,
} from "@deepsonar/shared-types";
import { config } from "../../config.js";
import { insertAuditLog } from "../../audit.js";
import { sql } from "../../db.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { reclaimOrphanSharedAssetBlobs, type BlobGcResult } from "./blob-gc.js";

const DAY_MS = 86_400_000;
const RETENTION_SWEEP_BATCH_LIMIT = 100;

/** 项目共享资产保留与自动归档默认开关（未写入策略行时默认开启）。 */
export const DEFAULT_SHARED_ASSET_RETENTION_ENABLED = true;
export {
  DEFAULT_ARCHIVED_PURGE_DAYS,
  DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS,
  DEFAULT_SHARED_ASSET_RETENTION_DAYS,
};

/** 与 database/schema.sql jobs.status 保持一致的 5 种活跃作业状态（被任一活跃作业引用时禁止归档或物理删除）。 */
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
  canvas_artifact_retention_days: number;
  archived_purge_days: number;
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
 * 整项资产级别的逻辑归档资格评估（纯函数，两段式清理 Stage 1）。
 * 解耦「逻辑归档」与「物理删除」：历史交付、报告引用与消息附件不再永久阻断逻辑归档，
 * 而是按滑动活跃窗口（创建/恢复/交付/引用/附件/访问）判断是否移出活跃目录；
 * 归档后历史报告引用与消息附件继续按 ADR-0032 只读访问原件。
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
    lastUsedAt?: Date | null;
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
  if (input.assetFacts.activeJobCandidateCount > 0) holds.push("active_job_candidate");

  const hasHardHold = holds.some((reason) =>
    reason === "quarantined" ||
    reason === "non_project_scope" ||
    reason === "active_job_candidate",
  );

  let expiresAt: string | null = null;
  if (enabled && retentionDays && retentionDays >= 1) {
    const retentionMs = retentionDays * DAY_MS;
    const latestDeadline = new Date(input.latestVersionCreatedAt.getTime() + retentionMs);
    const restoredDeadline = input.restoredAt
      ? new Date(input.restoredAt.getTime() + retentionMs)
      : null;
    const usageDeadline = input.assetFacts.lastUsedAt
      ? new Date(input.assetFacts.lastUsedAt.getTime() + retentionMs)
      : null;
    const accessDeadline = input.assetFacts.lastOkAccessAt
      ? new Date(input.assetFacts.lastOkAccessAt.getTime() + retentionMs)
      : null;
    const windowDeadline = maxDate(latestDeadline, restoredDeadline)!;
    if (now.getTime() < windowDeadline.getTime()) {
      holds.push("within_retention_window");
    } else if (usageDeadline && now.getTime() < usageDeadline.getTime()) {
      holds.push("recent_usage_observed");
    } else if (accessDeadline && now.getTime() < accessDeadline.getTime()) {
      holds.push("recent_access_observed");
    }
    if (!hasHardHold) {
      expiresAt = maxDate(windowDeadline, usageDeadline, accessDeadline)!.toISOString();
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

/**
 * 归档态资产物理删除资格评估（纯函数，两段式清理 Stage 2）。
 * 归档静置满宽限期（默认 30 天无人恢复）且无现存报告引用、消息附件或在途作业引用时才允许删除元数据行；
 * 不因陈旧已完成普通作业永久锁死存储。
 */
export function evaluateArchivedAssetPurge(input: {
  scopeType: "platform" | "project" | "finding";
  status: "active" | "archived" | "quarantined";
  archivedAt: Date | null;
  policy: {
    retention_enabled: boolean;
    archived_purge_days: number;
  };
  now?: Date;
  assetFacts: {
    citedCount: number;
    messageAttachmentCount: number;
    activeJobCandidateCount: number;
  };
}): { eligible: boolean; purge_at: string | null; hold_reasons: SharedAssetRetentionHoldReason[] } {
  const now = input.now ?? new Date();
  const holds: SharedAssetRetentionHoldReason[] = [];
  const purgeDays = input.policy.archived_purge_days;

  if (input.status === "quarantined") holds.push("quarantined");
  if (input.scopeType !== "project") holds.push("non_project_scope");
  if (!input.policy.retention_enabled) holds.push("retention_disabled");
  else if (!purgeDays || purgeDays < 1) holds.push("policy_not_configured");

  if (input.assetFacts.citedCount > 0) holds.push("cited_by_report");
  if (input.assetFacts.messageAttachmentCount > 0) holds.push("attached_to_message");
  if (input.assetFacts.activeJobCandidateCount > 0) holds.push("active_job_candidate");

  const hasHardHold = holds.some((reason) =>
    reason === "quarantined" ||
    reason === "non_project_scope" ||
    reason === "cited_by_report" ||
    reason === "attached_to_message" ||
    reason === "active_job_candidate",
  );

  let purgeAt: string | null = null;
  if (input.policy.retention_enabled && purgeDays >= 1) {
    if (!input.archivedAt) {
      holds.push("within_archive_grace_window");
    } else {
      const deadline = new Date(input.archivedAt.getTime() + purgeDays * DAY_MS);
      if (now.getTime() < deadline.getTime()) {
        holds.push("within_archive_grace_window");
      }
      if (!hasHardHold) {
        purgeAt = deadline.toISOString();
      }
    }
  }

  return {
    eligible: input.status === "archived" && holds.length === 0,
    purge_at: purgeAt,
    hold_reasons: holds,
  };
}

/**
 * 任务交接产物（canvas_artifact）短周期物理删除资格评估（纯函数）。
 * 正常任务结束或画布归档满默认 7 天且无报告引用、消息附件或活跃作业引用时自动物理删除。
 */
export function evaluateCanvasArtifactPurge(input: {
  scopeType: "platform" | "project" | "finding";
  lifecycle: SharedAssetLifecycle;
  status: "active" | "archived" | "quarantined";
  policy: {
    retention_enabled: boolean;
    canvas_artifact_retention_days: number;
  };
  latestVersionCreatedAt: Date;
  restoredAt?: Date | null;
  canvasCompletedAt?: Date | null;
  canvasHasActiveJob: boolean;
  now?: Date;
  assetFacts: {
    citedCount: number;
    messageAttachmentCount: number;
    activeJobCandidateCount: number;
  };
}): { eligible: boolean; purge_at: string | null; hold_reasons: SharedAssetRetentionHoldReason[] } {
  const now = input.now ?? new Date();
  const holds: SharedAssetRetentionHoldReason[] = [];
  const retentionDays = input.policy.canvas_artifact_retention_days;

  if (input.lifecycle !== "canvas_artifact") return { eligible: false, purge_at: null, hold_reasons: [] };
  if (input.status === "quarantined") holds.push("quarantined");
  if (input.scopeType !== "project") holds.push("non_project_scope");
  if (!input.policy.retention_enabled) holds.push("retention_disabled");
  else if (!retentionDays || retentionDays < 1) holds.push("policy_not_configured");

  if (input.assetFacts.citedCount > 0) holds.push("cited_by_report");
  if (input.assetFacts.messageAttachmentCount > 0) holds.push("attached_to_message");
  if (input.canvasHasActiveJob || input.assetFacts.activeJobCandidateCount > 0) {
    holds.push("active_job_candidate");
  }

  const hasHardHold = holds.some((reason) =>
    reason === "quarantined" ||
    reason === "non_project_scope" ||
    reason === "cited_by_report" ||
    reason === "attached_to_message" ||
    reason === "active_job_candidate",
  );

  let purgeAt: string | null = null;
  if (input.policy.retention_enabled && retentionDays >= 1) {
    const anchor = maxDate(input.canvasCompletedAt, input.latestVersionCreatedAt, input.restoredAt) ?? input.latestVersionCreatedAt;
    const deadline = new Date(anchor.getTime() + retentionDays * DAY_MS);
    if (now.getTime() < deadline.getTime()) {
      holds.push("within_retention_window");
    }
    if (!hasHardHold) {
      purgeAt = deadline.toISOString();
    }
  }

  return {
    eligible: input.status !== "quarantined" && holds.length === 0,
    purge_at: purgeAt,
    hold_reasons: holds,
  };
}

/**
 * 画布重置（wipeCanvasRuntimeData）或删除任务时，同事务内立即物理删除该画布下
 * 未提升为 project_reusable、无报告引用、无消息附件且不被其他画布活跃作业引用的 canvas_artifact。
 * 必须在删除 task_reports / jobs 之前调用，确保引用检查真实可见。
 */
export async function purgeCanvasArtifactsForCanvas(
  tx: typeof sql | ISql,
  canvasId: string,
): Promise<number> {
  const exec = tx as typeof sql;
  const activeStatuses = [...ACTIVE_JOB_STATUSES_FOR_RETENTION];
  const deleted = await exec`
    DELETE FROM shared_assets a
     WHERE a.scope_type = 'project'
       AND a.lifecycle = 'canvas_artifact'
       AND a.source_canvas_id = ${canvasId}
       AND a.status <> 'quarantined'
       AND NOT EXISTS (
         SELECT 1
           FROM shared_asset_versions v
          WHERE v.asset_id = a.id
            AND (
              EXISTS (SELECT 1 FROM report_asset_citations r WHERE r.version_id = v.id)
              OR EXISTS (SELECT 1 FROM human_message_attachments ha WHERE ha.version_id = v.id)
              OR EXISTS (
                SELECT 1
                  FROM job_shared_asset_versions jv
                  JOIN jobs j ON j.id = jv.job_id
                 WHERE jv.version_id = v.id
                   AND j.canvas_id IS DISTINCT FROM ${canvasId}
                   AND j.status = ANY(${activeStatuses}::text[])
              )
              OR EXISTS (
                SELECT 1
                  FROM jobs j
                 WHERE j.project_id = a.project_id
                   AND j.canvas_id IS DISTINCT FROM ${canvasId}
                   AND j.status = ANY(${activeStatuses}::text[])
                   AND (
                     (jsonb_typeof(j.agent_snapshot_json->'shared_assets') = 'array'
                      AND j.agent_snapshot_json->'shared_assets' @> jsonb_build_array(jsonb_build_object('version_id', v.id::text)))
                     OR EXISTS (
                       SELECT 1
                         FROM shared_asset_frozen_catalogs c
                        WHERE c.project_id = j.project_id
                          AND c.selection_revision = j.agent_snapshot_json->>'shared_assets_catalog_ref'
                          AND c.items_json @> jsonb_build_array(jsonb_build_object('version_id', v.id::text))
                     )
                   )
              )
            )
       )
     RETURNING a.id`;
  return deleted.length;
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
      SELECT ha.version_id,
             count(*)::int AS attachment_count,
             max(m.created_at) AS last_attached_at
        FROM human_message_attachments ha
        JOIN target_versions tv ON tv.version_id = ha.version_id
        LEFT JOIN human_messages m ON m.id = ha.message_id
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
           GREATEST(ed.last_delivered_at, ci.last_cited_at, aa.last_attached_at, ua.last_usage_used_at) AS last_used_at,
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

function aggregateVersionFacts(versions: AssetVersionUsageRaw[]) {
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

  return {
    usage,
    versions_usage: versionsUsage,
    latestVersionCreatedAt,
    facts: {
      deliveredCount,
      citedCount,
      messageAttachmentCount,
      activeJobCandidateCount,
      lastUsedAt,
      lastOkAccessAt: lastAccessedAt,
    },
  };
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
  facts: ReturnType<typeof aggregateVersionFacts>["facts"];
} {
  const agg = aggregateVersionFacts(versions);
  const retention = evaluateSharedAssetRetention({
    scopeType: meta.scopeType,
    status: meta.status,
    policy: meta.policy,
    latestVersionCreatedAt: agg.latestVersionCreatedAt,
    restoredAt: meta.restoredAt ?? null,
    now: meta.now,
    assetFacts: agg.facts,
  });
  return { ...agg, retention };
}

export async function readSharedAssetProjectPolicy(
  db: typeof sql | ISql,
  projectId: string,
): Promise<SharedAssetProjectRetentionPolicy> {
  const exec = db as typeof sql;
  const [policy] = await exec`
    SELECT project_id, platform_enabled, retention_enabled, retention_days,
           canvas_artifact_retention_days, archived_purge_days, retention_action,
           revision, updated_by, updated_at
      FROM shared_asset_project_policies
     WHERE project_id = ${projectId}`;
  if (!policy) {
    return {
      project_id: projectId,
      platform_enabled: false,
      retention_enabled: DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
      retention_days: DEFAULT_SHARED_ASSET_RETENTION_DAYS,
      canvas_artifact_retention_days: DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS,
      archived_purge_days: DEFAULT_ARCHIVED_PURGE_DAYS,
      retention_action: "archive",
      revision: 0,
    };
  }
  return {
    project_id: String(policy.project_id),
    platform_enabled: Boolean(policy.platform_enabled),
    retention_enabled: Boolean(policy.retention_enabled),
    retention_days: policy.retention_days == null ? null : Number(policy.retention_days),
    canvas_artifact_retention_days: Number(policy.canvas_artifact_retention_days ?? DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS),
    archived_purge_days: Number(policy.archived_purge_days ?? DEFAULT_ARCHIVED_PURGE_DAYS),
    retention_action: "archive",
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

async function queryCanvasStates(
  db: typeof sql | ISql,
  canvasIds: string[],
): Promise<Map<string, { hasActiveJob: boolean; completedAt: Date | null }>> {
  const result = new Map<string, { hasActiveJob: boolean; completedAt: Date | null }>();
  if (!canvasIds.length) return result;
  const exec = db as typeof sql;
  const activeStatuses = [...ACTIVE_JOB_STATUSES_FOR_RETENTION];
  const rows = await exec`
    SELECT c.id AS canvas_id,
           c.archived_at,
           EXISTS (
             SELECT 1 FROM jobs j
              WHERE j.canvas_id = c.id
                AND j.status = ANY(${activeStatuses}::text[])
           ) AS has_active_job,
           (
             SELECT max(COALESCE(j.finished_at, j.created_at))
               FROM jobs j
              WHERE j.canvas_id = c.id
           ) AS last_job_finished_at
      FROM canvases c
     WHERE c.id = ANY(${canvasIds}::text[])`;
  for (const row of rows) {
    const completedAt = maxDate(
      toDate(row.archived_at as Date | string | null),
      toDate(row.last_job_finished_at as Date | string | null),
    );
    result.set(String(row.canvas_id), {
      hasActiveJob: Boolean(row.has_active_job),
      completedAt,
    });
  }
  return result;
}

/**
 * 项目级共享资产两段式清理巡检：
 * 1. project_reusable 满不活跃窗口（默认 90 天）逻辑归档（历史报告/消息仍按 ADR-0032 可读）；
 * 2. archived 资产静置满宽限期（默认 30 天）且无报告引用/消息附件/活跃作业引用后物理删除元数据行；
 * 3. canvas_artifact 在任务结束或画布归档满默认 7 天且无引用后物理删除元数据行。
 * 默认 dryRun=true；实际执行时统一按 projects FOR SHARE → shared_assets FOR UPDATE 锁序二次核验。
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
    SELECT id, scope_type, project_id, logical_key, status, lifecycle, source_canvas_id,
           current_version, archived_at, restored_at
      FROM shared_assets
     WHERE scope_type = 'project'
       AND project_id = ${input.projectId}
       AND status IN ('active', 'archived')
     ORDER BY created_at ASC, id ASC`;

  const assetIds = assets.map((row) => String(row.id));
  const canvasIds = [
    ...new Set(
      assets
        .filter((row) => row.lifecycle === "canvas_artifact" && row.source_canvas_id)
        .map((row) => String(row.source_canvas_id)),
    ),
  ];

  const [versionRows, canvasStates] = await Promise.all([
    queryAssetVersionsUsage(sql, assetIds),
    queryCanvasStates(sql, canvasIds),
  ]);
  const byAsset = new Map<string, AssetVersionUsageRaw[]>();
  for (const row of versionRows) {
    const list = byAsset.get(row.asset_id) ?? [];
    list.push(row);
    byAsset.set(row.asset_id, list);
  }

  const protectedCounts: Partial<Record<SharedAssetRetentionHoldReason, number>> = {};
  const archivedPurgeProtectedCounts: Partial<Record<SharedAssetRetentionHoldReason, number>> = {};
  const archiveCandidates: SharedAssetRetentionSweepItem[] = [];
  const archivedPurgeCandidates: Array<{ asset_id: string; logical_key: string; current_version: number; purge_at: string }> = [];
  const canvasPurgeCandidates: Array<{ asset_id: string; logical_key: string; current_version: number; purge_at: string }> = [];
  let activeReusableScanned = 0;

  for (const asset of assets) {
    const id = String(asset.id);
    const status = asset.status as "active" | "archived";
    const lifecycle = (asset.lifecycle === "canvas_artifact" ? "canvas_artifact" : "project_reusable") as SharedAssetLifecycle;
    const versions = byAsset.get(id) ?? [];
    const agg = aggregateVersionFacts(versions);

    if (lifecycle === "canvas_artifact") {
      const cState = asset.source_canvas_id ? canvasStates.get(String(asset.source_canvas_id)) : undefined;
      const purge = evaluateCanvasArtifactPurge({
        scopeType: "project",
        lifecycle,
        status,
        policy,
        latestVersionCreatedAt: agg.latestVersionCreatedAt,
        restoredAt: toDate(asset.restored_at as Date | string | null),
        canvasCompletedAt: cState?.completedAt ?? null,
        canvasHasActiveJob: cState?.hasActiveJob ?? false,
        now,
        assetFacts: agg.facts,
      });
      if (purge.eligible && purge.purge_at) {
        canvasPurgeCandidates.push({
          asset_id: id,
          logical_key: String(asset.logical_key),
          current_version: Number(asset.current_version),
          purge_at: purge.purge_at,
        });
      }
      continue;
    }

    if (status === "active") {
      activeReusableScanned += 1;
      const retention = evaluateSharedAssetRetention({
        scopeType: "project",
        status,
        policy,
        latestVersionCreatedAt: agg.latestVersionCreatedAt,
        restoredAt: toDate(asset.restored_at as Date | string | null),
        now,
        assetFacts: agg.facts,
      });
      if (!retention.eligible) {
        for (const reason of retention.hold_reasons) {
          protectedCounts[reason] = (protectedCounts[reason] ?? 0) + 1;
        }
        continue;
      }
      if (retention.expires_at) {
        archiveCandidates.push({
          asset_id: id,
          logical_key: String(asset.logical_key),
          current_version: Number(asset.current_version),
          latest_version_created_at: agg.latestVersionCreatedAt.toISOString(),
          expires_at: retention.expires_at,
        });
      }
      continue;
    }

    if (status === "archived") {
      const purge = evaluateArchivedAssetPurge({
        scopeType: "project",
        status,
        archivedAt: toDate(asset.archived_at as Date | string | null),
        policy,
        now,
        assetFacts: agg.facts,
      });
      if (!purge.eligible) {
        for (const reason of purge.hold_reasons) {
          archivedPurgeProtectedCounts[reason] = (archivedPurgeProtectedCounts[reason] ?? 0) + 1;
        }
        continue;
      }
      if (purge.purge_at) {
        archivedPurgeCandidates.push({
          asset_id: id,
          logical_key: String(asset.logical_key),
          current_version: Number(asset.current_version),
          purge_at: purge.purge_at,
        });
      }
    }
  }

  let archivedCount = 0;
  let archivedPurgedCount = 0;
  let canvasArtifactsPurgedCount = 0;

  if (!dryRun && policy.retention_enabled) {
    // Stage 1: project_reusable 逻辑归档
    if (policy.retention_days && archiveCandidates.length > 0) {
      for (const candidate of archiveCandidates.slice(0, limit)) {
        const archived = await sql.begin(async (tx) => {
          const [projectRow] = await tx`SELECT id FROM projects WHERE id = ${input.projectId} FOR SHARE`;
          if (!projectRow) return false;
          const [locked] = await tx`
            SELECT id, scope_type, project_id, logical_key, status, lifecycle, current_version, restored_at
              FROM shared_assets
             WHERE id = ${candidate.asset_id}
               AND scope_type = 'project'
               AND project_id = ${input.projectId}
               AND status = 'active'
               AND lifecycle = 'project_reusable'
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
               SET status = 'archived', archived_at = COALESCE(archived_at, ${now})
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

    // Stage 2: archived 资产满宽限期且无引用后物理删除元数据行（Blob 由全库零引用 GC 安全回收）
    for (const candidate of archivedPurgeCandidates.slice(0, limit)) {
      const purged = await sql.begin(async (tx) => {
        const [projectRow] = await tx`SELECT id FROM projects WHERE id = ${input.projectId} FOR SHARE`;
        if (!projectRow) return false;
        const [locked] = await tx`
          SELECT id, scope_type, project_id, logical_key, status, lifecycle, current_version, archived_at
            FROM shared_assets
           WHERE id = ${candidate.asset_id}
             AND scope_type = 'project'
             AND project_id = ${input.projectId}
             AND status = 'archived'
             FOR UPDATE`;
        if (!locked) return false;
        const freshPolicy = await readSharedAssetProjectPolicy(tx, input.projectId);
        const freshVersions = await queryAssetVersionsUsage(tx, [candidate.asset_id]);
        const freshAgg = aggregateVersionFacts(freshVersions);
        const check = evaluateArchivedAssetPurge({
          scopeType: "project",
          status: "archived",
          archivedAt: toDate(locked.archived_at as Date | string | null),
          policy: freshPolicy,
          now,
          assetFacts: freshAgg.facts,
        });
        if (!check.eligible) return false;
        await tx`DELETE FROM shared_assets WHERE id = ${candidate.asset_id}`;
        await insertAuditLog(tx, {
          actorType: input.actorType ?? "internal",
          actorId: input.actorId ?? "retention_sweeper",
          action: "shared_asset.retention.purge",
          projectId: input.projectId,
          resourceType: "shared_asset",
          resourceId: candidate.asset_id,
          before: { status: "archived", current_version: Number(locked.current_version) },
          after: {
            deleted: true,
            logical_key: String(locked.logical_key),
            archived_purge_days: freshPolicy.archived_purge_days,
            purge_at: check.purge_at,
          },
          result: "ok",
        });
        return true;
      });
      if (purged) archivedPurgedCount += 1;
    }

    // Short-cycle: canvas_artifact 到期且无引用后物理删除元数据行
    for (const candidate of canvasPurgeCandidates.slice(0, limit)) {
      const purged = await sql.begin(async (tx) => {
        const [projectRow] = await tx`SELECT id FROM projects WHERE id = ${input.projectId} FOR SHARE`;
        if (!projectRow) return false;
        const [locked] = await tx`
          SELECT id, scope_type, project_id, logical_key, status, lifecycle, source_canvas_id,
                 current_version, restored_at
            FROM shared_assets
           WHERE id = ${candidate.asset_id}
             AND scope_type = 'project'
             AND project_id = ${input.projectId}
             AND lifecycle = 'canvas_artifact'
             AND status <> 'quarantined'
             FOR UPDATE`;
        if (!locked) return false;
        const freshPolicy = await readSharedAssetProjectPolicy(tx, input.projectId);
        const [freshVersions, freshCanvasStates] = await Promise.all([
          queryAssetVersionsUsage(tx, [candidate.asset_id]),
          locked.source_canvas_id ? queryCanvasStates(tx, [String(locked.source_canvas_id)]) : Promise.resolve(new Map()),
        ]);
        const freshAgg = aggregateVersionFacts(freshVersions);
        const cState = locked.source_canvas_id ? freshCanvasStates.get(String(locked.source_canvas_id)) : undefined;
        const check = evaluateCanvasArtifactPurge({
          scopeType: "project",
          lifecycle: "canvas_artifact",
          status: locked.status as "active" | "archived",
          policy: freshPolicy,
          latestVersionCreatedAt: freshAgg.latestVersionCreatedAt,
          restoredAt: toDate(locked.restored_at as Date | string | null),
          canvasCompletedAt: cState?.completedAt ?? null,
          canvasHasActiveJob: cState?.hasActiveJob ?? false,
          now,
          assetFacts: freshAgg.facts,
        });
        if (!check.eligible) return false;
        await tx`DELETE FROM shared_assets WHERE id = ${candidate.asset_id}`;
        await insertAuditLog(tx, {
          actorType: input.actorType ?? "internal",
          actorId: input.actorId ?? "retention_sweeper",
          action: "shared_asset.retention.purge_canvas_artifact",
          projectId: input.projectId,
          resourceType: "shared_asset",
          resourceId: candidate.asset_id,
          before: { status: String(locked.status), lifecycle: "canvas_artifact", current_version: Number(locked.current_version) },
          after: {
            deleted: true,
            logical_key: String(locked.logical_key),
            canvas_artifact_retention_days: freshPolicy.canvas_artifact_retention_days,
            purge_at: check.purge_at,
          },
          result: "ok",
        });
        return true;
      });
      if (purged) canvasArtifactsPurgedCount += 1;
    }
  }

  return {
    project_id: input.projectId,
    dry_run: dryRun,
    retention_enabled: policy.retention_enabled,
    retention_days: policy.retention_days,
    canvas_artifact_retention_days: policy.canvas_artifact_retention_days,
    archived_purge_days: policy.archived_purge_days,
    action: policy.retention_action,
    scanned: activeReusableScanned,
    eligible_count: archiveCandidates.length,
    archived_count: archivedCount,
    canvas_artifacts_eligible_count: canvasPurgeCandidates.length,
    canvas_artifacts_purged_count: canvasArtifactsPurgedCount,
    archived_purge_eligible_count: archivedPurgeCandidates.length,
    archived_purged_count: archivedPurgedCount,
    protected_counts: protectedCounts,
    archived_purge_protected_counts: archivedPurgeProtectedCounts,
    candidates: archiveCandidates.slice(0, limit),
  };
}

/**
 * 后台按项目策略执行两段式清理，并在结束后运行全库零引用安全 Blob GC。
 */
export async function runSharedAssetRetentionCleanupPass(options: {
  signal?: AbortSignal;
  now?: Date;
  runBlobGc?: boolean;
  minBlobAgeMs?: number;
} = {}): Promise<{
  projectsScanned: number;
  archivedCount: number;
  purgedCount: number;
  canvasArtifactsPurgedCount: number;
  blobGc: BlobGcResult | null;
}> {
  const optedIn = await sql`
    SELECT pr.id AS project_id
      FROM projects pr
      LEFT JOIN shared_asset_project_policies p ON p.project_id = pr.id
     WHERE pr.status = 'active'
       AND (p.project_id IS NULL OR p.retention_enabled = true)`;

  let archivedCount = 0;
  let purgedCount = 0;
  let canvasArtifactsPurgedCount = 0;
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
    purgedCount += result.archived_purged_count;
    canvasArtifactsPurgedCount += result.canvas_artifacts_purged_count;
  }

  let blobGc: BlobGcResult | null = null;
  if (!options.signal?.aborted && options.runBlobGc !== false) {
    blobGc = await reclaimOrphanSharedAssetBlobs({
      signal: options.signal,
      now: options.now,
      minBlobAgeMs: options.minBlobAgeMs,
    });
  }

  return {
    projectsScanned: optedIn.length,
    archivedCount,
    purgedCount,
    canvasArtifactsPurgedCount,
    blobGc,
  };
}

export function startSharedAssetRetentionCleanup(options: {
  intervalSec?: number;
  runPass?: (signal: AbortSignal) => Promise<{
    projectsScanned: number;
    archivedCount: number;
    purgedCount?: number;
    canvasArtifactsPurgedCount?: number;
    blobGc?: BlobGcResult | null;
  }>;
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
        const blobs = res.blobGc?.deletedCount ?? 0;
        if (res.archivedCount > 0 || (res.purgedCount ?? 0) > 0 || (res.canvasArtifactsPurgedCount ?? 0) > 0 || blobs > 0) {
          console.log(
            `[shared-asset-retention] projects=${res.projectsScanned} archived=${res.archivedCount} purged=${res.purgedCount ?? 0} canvas_purged=${res.canvasArtifactsPurgedCount ?? 0} blobs_deleted=${blobs}`,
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

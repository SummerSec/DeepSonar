import {
  ANALYSIS_CONTEXT_MOUNT_PATH,
  BUILD_AND_INDEX_CACHE_MOUNT_PATH,
  SOURCE_BASELINE_MOUNT_PATH,
  WORKSPACE_SNAPSHOT_MOUNT_PATHS,
  WORKSPACE_SNAPSHOT_MOUNT_ROOT,
  WorkspaceSnapshotFrozenRef,
  type ProjectWorkspaceSnapshotListResponse,
  type WorkspaceSnapshotKind,
  type WorkspaceSnapshotOrigin,
  type WorkspaceSnapshotStatus,
} from "@deepsonar/shared-types";
import {
  assertWorkspaceSnapshotBlobUri,
  getSharedAssetBlobStore,
  workspaceSnapshotBlobUri,
} from "../../blob-store/index.js";
import { config } from "../../config.js";
import { insertAuditLog } from "../../audit.js";
import { sql } from "../../db.js";
import {
  inspectAndNormalizeWorkspaceSnapshotArchive,
  packDirectoryToWorkspaceSnapshotArchive,
  type InspectedWorkspaceSnapshotArchive,
} from "./archive.js";
import { countActiveWorkspaceSnapshotRefs, lockWorkspaceSnapshotBlob } from "./lifecycle.js";
import {
  assertSnapshotAccessAllowed,
  assertWorkspaceSnapshotAllowedForRole,
  mountPathForWorkspaceSnapshot,
  WorkspaceSnapshotError,
  type SnapshotAccessMode,
  type WorkspaceSnapshotLimits,
} from "./policy.js";

type DbHandle = typeof sql;

export interface WorkspaceSnapshotRecord {
  id: string;
  project_id: string;
  canvas_id: string;
  kind: WorkspaceSnapshotKind;
  snapshot_version: number;
  content_sha256: string;
  manifest_sha256: string;
  archive_bytes: number;
  unpacked_bytes: number;
  file_count: number;
  blob_uri: string;
  source_meta_json: Record<string, unknown>;
  labels_json: Record<string, string>;
  origin: WorkspaceSnapshotOrigin;
  status: WorkspaceSnapshotStatus;
  revoked_at: string | null;
  revoked_reason: string | null;
  archived_at: string | null;
  created_by: string;
  created_by_job_id: string | null;
  created_at: string;
}

export function workspaceSnapshotLimitsForKind(kind: WorkspaceSnapshotKind = "source_baseline"): WorkspaceSnapshotLimits {
  if (kind === "build_and_index_cache") {
    return {
      maxArchiveBytes: config.workspaceSnapshots.cacheMaxArchiveBytes,
      maxUnpackedBytes: config.workspaceSnapshots.cacheMaxUnpackedBytes,
      maxFileCount: config.workspaceSnapshots.cacheMaxFileCount,
      maxPathDepth: config.workspaceSnapshots.maxPathDepth,
      maxCompressionRatio: config.workspaceSnapshots.maxCompressionRatio,
    };
  }
  if (kind === "analysis_context") {
    return {
      maxArchiveBytes: config.workspaceSnapshots.contextMaxArchiveBytes,
      maxUnpackedBytes: config.workspaceSnapshots.contextMaxUnpackedBytes,
      maxFileCount: config.workspaceSnapshots.contextMaxFileCount,
      maxPathDepth: config.workspaceSnapshots.maxPathDepth,
      maxCompressionRatio: config.workspaceSnapshots.maxCompressionRatio,
    };
  }
  return {
    maxArchiveBytes: config.workspaceSnapshots.maxArchiveBytes,
    maxUnpackedBytes: config.workspaceSnapshots.maxUnpackedBytes,
    maxFileCount: config.workspaceSnapshots.maxFileCount,
    maxPathDepth: config.workspaceSnapshots.maxPathDepth,
    maxCompressionRatio: config.workspaceSnapshots.maxCompressionRatio,
  };
}

export function workspaceSnapshotLimitsFromConfig(kind: WorkspaceSnapshotKind = "source_baseline"): WorkspaceSnapshotLimits {
  return workspaceSnapshotLimitsForKind(kind);
}

function toRecord(row: Record<string, unknown>): WorkspaceSnapshotRecord {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    canvas_id: String(row.canvas_id),
    kind: String(row.kind) as WorkspaceSnapshotKind,
    snapshot_version: Number(row.snapshot_version),
    content_sha256: String(row.content_sha256),
    manifest_sha256: String(row.manifest_sha256),
    archive_bytes: Number(row.archive_bytes),
    unpacked_bytes: Number(row.unpacked_bytes),
    file_count: Number(row.file_count),
    blob_uri: String(row.blob_uri),
    source_meta_json: (row.source_meta_json ?? {}) as Record<string, unknown>,
    labels_json: (row.labels_json ?? {}) as Record<string, string>,
    origin: String(row.origin) as WorkspaceSnapshotOrigin,
    status: String(row.status) as WorkspaceSnapshotStatus,
    revoked_at: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
    revoked_reason: row.revoked_reason ? String(row.revoked_reason) : null,
    archived_at: row.archived_at ? new Date(String(row.archived_at)).toISOString() : null,
    created_by: String(row.created_by),
    created_by_job_id: row.created_by_job_id ? String(row.created_by_job_id) : null,
    created_at: new Date(String(row.created_at)).toISOString(),
  };
}

/** 剥离宿主机/存储内部字段，供 API 返回与审计使用。 */
export function publicWorkspaceSnapshotView(record: WorkspaceSnapshotRecord) {
  const { blob_uri: _blobUri, ...rest } = record;
  return {
    ...rest,
    mount_path: mountPathForWorkspaceSnapshot(record.kind),
    authoritative_truth: false as const,
    is_finding: false as const,
  };
}

export type PublishWorkspaceSnapshotInput = {
  projectId: string;
  canvasId: string;
  kind?: string;
  actor: string;
  sourceRevision?: string;
  repoRef?: string;
  toolchainDigest?: string;
  toolVersion?: string;
  labels?: Record<string, string>;
  managedSecrets?: readonly string[];
  limits?: WorkspaceSnapshotLimits;
  canvasQuotaBytes?: number;
  maxVersionsPerKind?: number;
} & (
  | { origin: "agent"; jobId: string; attemptId: string; sandboxId: string }
  | { origin: "human" | "system"; jobId?: string | null; attemptId?: never; sandboxId?: never }
) & (
  | { rawArchive: Buffer; sourceDir?: never }
  | { sourceDir: string; rawArchive?: never }
);

async function persistInspectedWorkspaceSnapshot(
  input: Omit<PublishWorkspaceSnapshotInput, "rawArchive" | "sourceDir">,
  inspected: InspectedWorkspaceSnapshotArchive,
  kind: WorkspaceSnapshotKind,
): Promise<WorkspaceSnapshotRecord> {
  const blobUri = workspaceSnapshotBlobUri(inspected.contentSha256);
  const store = getSharedAssetBlobStore();
  const canvasQuota = input.canvasQuotaBytes ?? config.workspaceSnapshots.canvasQuotaBytes;

  // 先在事务内校验作用域、租约、配额与版本号，并在确认合法后再写入 CAS 字节，
  // 确保权限失败或配额超限时零字节落盘。
  const saved = await sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as DbHandle;
    const [canvas] = await tx`
      SELECT id, project_id, status FROM canvases
       WHERE id = ${input.canvasId} AND project_id = ${input.projectId}
       FOR UPDATE`;
    if (!canvas) {
      throw new WorkspaceSnapshotError("workspace_snapshot_canvas_not_found", "目标 Canvas 不存在或不属于该项目。", {
        statusCode: 404,
      });
    }
    if (canvas.status !== "active") {
      throw new WorkspaceSnapshotError("workspace_snapshot_canvas_inactive", "已归档 Canvas 不允许发布新工作区快照。", {
        statusCode: 409,
      });
    }

    if (input.origin === "agent") {
      const agentJobId = input.jobId;
      const agentSandboxId = input.sandboxId;
      if (!agentJobId || !agentSandboxId) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_publish_job_not_running",
          "发布工作区快照的 Job 缺少运行身份。",
          { statusCode: 409 },
        );
      }
      const [job] = await tx`
        SELECT id, project_id, canvas_id FROM jobs
         WHERE id = ${agentJobId}
           AND project_id = ${input.projectId}
           AND canvas_id = ${input.canvasId}
           AND status = 'running'
           AND lease_expires_at > clock_timestamp()
           AND sandbox_id = ${agentSandboxId}
           AND sandbox_id IS NOT NULL
         FOR UPDATE`;
      if (!job) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_publish_job_not_running",
          "发布工作区快照的 Job 已不在有效运行租约内或不属于当前 Canvas。",
          { statusCode: 409 },
        );
      }
      const [attempt] = await tx`
        SELECT id, status, cancel_requested FROM job_attempts
         WHERE job_id = ${agentJobId}
         ORDER BY attempt_no DESC LIMIT 1
         FOR UPDATE`;
      if (!attempt || attempt.id !== input.attemptId || attempt.status !== "active" || attempt.cancel_requested !== false) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_publish_attempt_changed",
          "发布工作区快照的 Attempt 已变更或被取消。",
          { statusCode: 409 },
        );
      }
    }

    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`workspace-snapshots:${input.canvasId}`}, 0))`;

    const [canvasUsage] = await tx`
      SELECT COALESCE(SUM(b.archive_bytes), 0)::bigint AS bytes
        FROM canvas_workspace_snapshots s
        JOIN workspace_snapshot_blobs b ON b.content_sha256 = s.content_sha256
       WHERE s.canvas_id = ${input.canvasId} AND s.status = 'active'`;
    // 旧清理审计没有版本号，只能追溯到成功落库的发布或上传审计。
    const [kindUsage] = await tx`
      SELECT COUNT(*) FILTER (WHERE s.status = 'active')::int AS version_count,
             GREATEST(MAX(s.snapshot_version), 0, (
               SELECT MAX(CASE WHEN jsonb_typeof(after_json->'snapshot_version') = 'number'
                                   AND pg_input_is_valid(after_json->>'snapshot_version', 'integer')
                               THEN (after_json->>'snapshot_version')::int END)
                 FROM audit_logs
                WHERE project_id = ${input.projectId} AND resource_type = 'workspace_snapshot' AND result = 'ok'
                  AND action IN ('workspace_snapshot.publish', 'workspace_snapshot.upload', 'workspace_snapshot.purge_metadata')
                  AND after_json->>'canvas_id' = ${input.canvasId} AND after_json->>'kind' = ${kind}
             )) AS max_version
        FROM canvas_workspace_snapshots s
       WHERE s.canvas_id = ${input.canvasId}
         AND s.kind = ${kind}`;
    const usedBytes = Number(canvasUsage?.bytes ?? 0);
    if (usedBytes + inspected.archiveBytes.byteLength > canvasQuota) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_canvas_quota_exceeded",
        `Canvas 工作区快照配额超限（上限 ${canvasQuota} 字节）。`,
        { statusCode: 413, retryable: true, path: "source_dir" },
      );
    }
    const maxVersions = input.maxVersionsPerKind ?? config.workspaceSnapshots.maxVersionsPerKind;
    if (Number(kindUsage?.version_count ?? 0) >= maxVersions) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_version_limit_exceeded",
        `Canvas 类别 ${kind} 工作区快照版本数已达上限（${maxVersions}），请先归档或清理历史快照。`,
        { statusCode: 413, retryable: true, path: "kind" },
      );
    }

    await lockWorkspaceSnapshotBlob(tx, inspected.contentSha256);
    const [pending] = await tx`SELECT 1 FROM workspace_snapshot_blobs
      WHERE content_sha256 = ${inspected.contentSha256} AND gc_pending`;
    if (pending) {
      throw new WorkspaceSnapshotError("workspace_snapshot_blob_gc_pending",
        "该内容的清理结果尚未确认。请保留本地文件，待平台核清后再发布。", { statusCode: 503 });
    }
    if (!(await store.exists(blobUri))) {
      await store.put(blobUri, inspected.archiveBytes, { contentType: "application/gzip" });
    }

    await tx`
      INSERT INTO workspace_snapshot_blobs (
        content_sha256, archive_bytes, unpacked_bytes, file_count, archive_format, blob_uri
      ) VALUES (
        ${inspected.contentSha256},
        ${inspected.archiveBytes.byteLength},
        ${inspected.unpackedBytes},
        ${inspected.fileCount},
        'tar.gz',
        ${blobUri}
      ) ON CONFLICT (content_sha256) DO NOTHING`;

    const nextVersion = Number(kindUsage?.max_version ?? 0) + 1;
    const sourceMeta = {
      ...(input.sourceRevision ? { source_revision: input.sourceRevision } : {}),
      ...(input.repoRef ? { repo_ref: input.repoRef } : {}),
      ...(input.toolchainDigest ? { toolchain_digest: input.toolchainDigest } : {}),
      ...(input.toolVersion ? { tool_version: input.toolVersion } : {}),
      ...(input.origin === "agent" ? { published_by_attempt_id: input.attemptId } : {}),
    };

    const [inserted] = await tx`
      INSERT INTO canvas_workspace_snapshots (
        project_id, canvas_id, kind, snapshot_version, content_sha256, manifest_sha256,
        source_meta_json, labels_json, origin, created_by, created_by_job_id
      ) VALUES (
        ${input.projectId},
        ${input.canvasId},
        ${kind},
        ${nextVersion},
        ${inspected.contentSha256},
        ${inspected.manifestSha256},
        ${tx.json(sourceMeta as never)},
        ${tx.json((input.labels ?? {}) as never)},
        ${input.origin},
        ${input.actor},
        ${input.jobId ?? null}
      ) RETURNING *`;

    return toRecord({
      ...inserted,
      archive_bytes: inspected.archiveBytes.byteLength,
      unpacked_bytes: inspected.unpackedBytes,
      file_count: inspected.fileCount,
      blob_uri: blobUri,
    });
  });

  if (input.origin === "agent" && input.jobId) {
    await insertAuditLog(sql, {
      actorType: "internal",
      actorId: `job:${input.jobId}`,
      action: "workspace_snapshot.publish",
      projectId: input.projectId,
      resourceType: "workspace_snapshot",
      resourceId: saved.id,
      after: {
        canvas_id: input.canvasId,
        kind,
        snapshot_version: saved.snapshot_version,
        content_sha256: saved.content_sha256,
        archive_bytes: saved.archive_bytes,
      },
      result: "ok",
      bestEffort: true,
      onError: () => {},
    });
  }
  return saved;
}

export async function publishWorkspaceSnapshot(input: PublishWorkspaceSnapshotInput): Promise<WorkspaceSnapshotRecord> {
  const kind = assertWorkspaceSnapshotAllowedForRole("role", "publisher", input.kind ?? "source_baseline", input.origin);
  const limits = input.limits ?? workspaceSnapshotLimitsForKind(kind);
  const inspected = "rawArchive" in input && input.rawArchive !== undefined
    ? await inspectAndNormalizeWorkspaceSnapshotArchive(input.rawArchive, limits, {
        managedSecrets: input.managedSecrets,
      })
    : await packDirectoryToWorkspaceSnapshotArchive(input.sourceDir!, limits, input.managedSecrets);
  return persistInspectedWorkspaceSnapshot(input, inspected, kind);
}

/**
 * 统一访问判定（清单详情、正文下载、冻结、provision 唯一入口）。
 */
export async function authorizeCanvasWorkspaceSnapshotAccess(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string;
    snapshotId: string;
    mode: SnapshotAccessMode;
    expectedSha256?: string | null;
    actorProjectScope?: string | null;
  },
): Promise<WorkspaceSnapshotRecord> {
  const [row] = await db`
    SELECT s.*, b.archive_bytes, b.unpacked_bytes, b.file_count, b.blob_uri
      FROM canvas_workspace_snapshots s
      JOIN workspace_snapshot_blobs b ON b.content_sha256 = s.content_sha256
     WHERE s.id = ${input.snapshotId}`;
  const record = row ? toRecord(row as Record<string, unknown>) : null;
  assertSnapshotAccessAllowed({
    snapshot: record,
    expectedProjectId: input.projectId,
    expectedCanvasId: input.canvasId,
    mode: input.mode,
    expectedSha256: input.expectedSha256,
    actorProjectScope: input.actorProjectScope,
  });
  return record!;
}

export async function listCanvasWorkspaceSnapshots(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string;
    kind?: WorkspaceSnapshotKind;
    includeInactive?: boolean;
    actorProjectScope?: string | null;
    limit?: number;
    offset?: number;
  },
) {
  if (input.actorProjectScope && input.actorProjectScope !== input.projectId) {
    throw new WorkspaceSnapshotError("workspace_snapshot_project_scope_forbidden", "无权访问目标项目的工作区快照。", {
      statusCode: 403,
    });
  }
  const [canvas] = await db`SELECT id FROM canvases WHERE id = ${input.canvasId} AND project_id = ${input.projectId}`;
  if (!canvas) {
    throw new WorkspaceSnapshotError("workspace_snapshot_canvas_not_found", "目标 Canvas 不存在或不属于该项目。", {
      statusCode: 404,
    });
  }
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  const kindFilter = input.kind ?? null;
  const rows = await db`
    SELECT s.*, b.archive_bytes, b.unpacked_bytes, b.file_count, b.blob_uri,
           COALESCE(ref_stats.total_ref_count, 0)::int AS total_ref_count,
           COALESCE(ref_stats.active_ref_count, 0)::int AS active_ref_count
      FROM canvas_workspace_snapshots s
      JOIN workspace_snapshot_blobs b ON b.content_sha256 = s.content_sha256
      LEFT JOIN LATERAL (
        SELECT COUNT(DISTINCT r.job_id)::int AS total_ref_count,
               COUNT(DISTINCT r.job_id) FILTER (
                 WHERE j.status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')
                    OR EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = j.id AND a.status = 'active')
               )::int AS active_ref_count
          FROM job_workspace_snapshots r
          JOIN jobs j ON j.id = r.job_id
         WHERE r.snapshot_id = s.id
      ) ref_stats ON TRUE
     WHERE s.project_id = ${input.projectId}
       AND s.canvas_id = ${input.canvasId}
       AND (${kindFilter}::text IS NULL OR s.kind = ${kindFilter})
       AND (${Boolean(input.includeInactive)}::boolean OR s.status = 'active')
     ORDER BY s.created_at DESC, s.snapshot_version DESC, s.id DESC
     LIMIT ${limit} OFFSET ${offset}`;
  return {
    items: rows.map((row) => ({
      ...publicWorkspaceSnapshotView(toRecord(row as Record<string, unknown>)),
      active_ref_count: Number(row.active_ref_count ?? 0),
      total_ref_count: Number(row.total_ref_count ?? 0),
    })),
    limit,
    offset,
  };
}

/**
 * 项目级只读工作区快照分页清单（#2016）。
 * 复用 `canvas_workspace_snapshots_canvas_idx` 的 `project_id` 前导列，零 Schema 变更。
 */
export async function listProjectWorkspaceSnapshots(
  db: DbHandle,
  input: {
    projectId: string;
    kind?: WorkspaceSnapshotKind;
    status?: WorkspaceSnapshotStatus;
    canvasId?: string;
    actorProjectScope?: string | null;
    limit?: number;
    offset?: number;
  },
): Promise<ProjectWorkspaceSnapshotListResponse> {
  if (input.actorProjectScope && input.actorProjectScope !== input.projectId) {
    throw new WorkspaceSnapshotError("workspace_snapshot_project_scope_forbidden", "无权访问目标项目的工作区快照。", {
      statusCode: 403,
    });
  }
  const [project] = await db`SELECT id FROM projects WHERE id = ${input.projectId}`;
  if (!project) {
    throw new WorkspaceSnapshotError("workspace_snapshot_project_not_found", "目标项目不存在。", {
      statusCode: 404,
    });
  }
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const offset = Math.max(Math.trunc(input.offset ?? 0), 0);
  const kindFilter = input.kind ?? null;
  const statusFilter = input.status ?? null;
  const canvasFilter = input.canvasId?.trim() || null;

  const [countRow] = await db`
    SELECT COUNT(*)::int AS total
      FROM canvas_workspace_snapshots s
     WHERE s.project_id = ${input.projectId}
       AND (${kindFilter}::text IS NULL OR s.kind = ${kindFilter})
       AND (${statusFilter}::text IS NULL OR s.status = ${statusFilter})
       AND (${canvasFilter}::text IS NULL OR s.canvas_id = ${canvasFilter})`;

  const rows = await db`
    SELECT s.*, b.archive_bytes, b.unpacked_bytes, b.file_count, b.blob_uri,
           c.title AS canvas_title,
           COALESCE(ref_stats.total_ref_count, 0)::int AS total_ref_count,
           COALESCE(ref_stats.active_ref_count, 0)::int AS active_ref_count
      FROM canvas_workspace_snapshots s
      JOIN workspace_snapshot_blobs b ON b.content_sha256 = s.content_sha256
      LEFT JOIN canvases c ON c.id = s.canvas_id AND c.project_id = s.project_id
      LEFT JOIN LATERAL (
        SELECT COUNT(DISTINCT r.job_id)::int AS total_ref_count,
               COUNT(DISTINCT r.job_id) FILTER (
                 WHERE j.status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')
                    OR EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = j.id AND a.status = 'active')
               )::int AS active_ref_count
          FROM job_workspace_snapshots r
          JOIN jobs j ON j.id = r.job_id
         WHERE r.snapshot_id = s.id
      ) ref_stats ON TRUE
     WHERE s.project_id = ${input.projectId}
       AND (${kindFilter}::text IS NULL OR s.kind = ${kindFilter})
       AND (${statusFilter}::text IS NULL OR s.status = ${statusFilter})
       AND (${canvasFilter}::text IS NULL OR s.canvas_id = ${canvasFilter})
     ORDER BY s.created_at DESC, s.snapshot_version DESC, s.id DESC
     LIMIT ${limit} OFFSET ${offset}`;

  const total = Number((countRow as Record<string, unknown> | undefined)?.total ?? 0);
  const items = rows.map((row) => ({
    ...publicWorkspaceSnapshotView(toRecord(row as Record<string, unknown>)),
    canvas_title: row.canvas_title == null ? null : String(row.canvas_title),
    active_ref_count: Number(row.active_ref_count ?? 0),
    total_ref_count: Number(row.total_ref_count ?? 0),
  }));
  return {
    project_id: input.projectId,
    items,
    total,
    limit,
    offset,
    has_more: offset + items.length < total,
  };
}

export async function downloadCanvasWorkspaceSnapshotArchive(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string;
    snapshotId: string;
    actorProjectScope?: string | null;
  },
): Promise<{ record: WorkspaceSnapshotRecord; bytes: Buffer }> {
  const record = await authorizeCanvasWorkspaceSnapshotAccess(db, { ...input, mode: "content" });
  const key = assertWorkspaceSnapshotBlobUri(record.blob_uri);
  const bytes = await getSharedAssetBlobStore().get(key);
  return { record, bytes };
}

export async function revokeCanvasWorkspaceSnapshot(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string;
    snapshotId: string;
    reason?: string;
    actorProjectScope?: string | null;
  },
) {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as DbHandle;
    const record = await authorizeCanvasWorkspaceSnapshotAccess(tx, { ...input, mode: "metadata" });
    if (record.status === "revoked") {
      throw new WorkspaceSnapshotError("workspace_snapshot_already_revoked", "该工作区快照已撤销。", {
        statusCode: 409,
      });
    }
    const [updated] = await tx`
      UPDATE canvas_workspace_snapshots
         SET status = 'revoked',
             revoked_at = now(),
             revoked_reason = ${input.reason?.trim() || "operator_revoked"},
             archived_at = NULL
       WHERE id = ${record.id}
         AND project_id = ${input.projectId}
         AND canvas_id = ${input.canvasId}
       RETURNING *`;
    const activeRefs = await countActiveWorkspaceSnapshotRefs(tx, record.id);
    return {
      snapshot: publicWorkspaceSnapshotView(
        toRecord({
          ...updated,
          archive_bytes: record.archive_bytes,
          unpacked_bytes: record.unpacked_bytes,
          file_count: record.file_count,
          blob_uri: record.blob_uri,
        }),
      ),
      active_ref_count: activeRefs,
      new_delivery_blocked: true,
      existing_running_jobs_not_recalled: true,
    };
  });
}

export async function archiveCanvasWorkspaceSnapshot(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string;
    snapshotId: string;
    actorProjectScope?: string | null;
  },
) {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as DbHandle;
    const record = await authorizeCanvasWorkspaceSnapshotAccess(tx, { ...input, mode: "metadata" });
    if (record.status === "revoked") {
      throw new WorkspaceSnapshotError("workspace_snapshot_revoked", "已撤销快照不可改写为归档状态。", {
        statusCode: 409,
      });
    }
    if (record.status === "archived") {
      throw new WorkspaceSnapshotError("workspace_snapshot_already_archived", "该工作区快照已归档。", {
        statusCode: 409,
      });
    }
    const activeRefs = await countActiveWorkspaceSnapshotRefs(tx, record.id);
    if (activeRefs > 0) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_active_refs",
        `仍有 ${activeRefs} 个活跃 Job 或 Attempt 引用该快照，禁止归档回收。`,
        { statusCode: 409, details: { active_ref_count: activeRefs } },
      );
    }
    const [updated] = await tx`
      UPDATE canvas_workspace_snapshots
         SET status = 'archived',
             archived_at = now()
       WHERE id = ${record.id}
         AND project_id = ${input.projectId}
         AND canvas_id = ${input.canvasId}
         AND status = 'active'
       RETURNING *`;
    return {
      snapshot: publicWorkspaceSnapshotView(
        toRecord({
          ...updated,
          archive_bytes: record.archive_bytes,
          unpacked_bytes: record.unpacked_bytes,
          file_count: record.file_count,
          blob_uri: record.blob_uri,
        }),
      ),
      active_ref_count: 0,
    };
  });
}

/**
 * Job 创建期显式冻结指定快照版本（绝不自动选最新版）。
 */
export async function resolveAndFreezeWorkspaceSnapshotForJob(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string | null | undefined;
    snapshotId: string;
    expectedSha256?: string | null;
    roleKind: string;
    roleName: string;
  },
): Promise<WorkspaceSnapshotFrozenRef> {
  if (!input.canvasId) {
    throw new WorkspaceSnapshotError("workspace_snapshot_canvas_required", "冻结工作区快照必须绑定明确 Canvas。", {
      statusCode: 400,
    });
  }
  const record = await authorizeCanvasWorkspaceSnapshotAccess(db, {
    projectId: input.projectId,
    canvasId: input.canvasId,
    snapshotId: input.snapshotId,
    mode: "freeze",
    expectedSha256: input.expectedSha256,
  });
  const kind = assertWorkspaceSnapshotAllowedForRole(input.roleKind, input.roleName, record.kind, record.origin);
  const sourceRevision = typeof record.source_meta_json.source_revision === "string"
    ? record.source_meta_json.source_revision
    : undefined;
  const toolchainDigest = typeof record.source_meta_json.toolchain_digest === "string"
    ? record.source_meta_json.toolchain_digest
    : undefined;
  const toolVersion = typeof record.source_meta_json.tool_version === "string"
    ? record.source_meta_json.tool_version
    : undefined;
  return WorkspaceSnapshotFrozenRef.parse({
    snapshot_id: record.id,
    project_id: record.project_id,
    canvas_id: record.canvas_id,
    kind,
    snapshot_version: record.snapshot_version,
    content_sha256: record.content_sha256,
    manifest_sha256: record.manifest_sha256,
    archive_bytes: record.archive_bytes,
    unpacked_bytes: record.unpacked_bytes,
    file_count: record.file_count,
    mount_path: mountPathForWorkspaceSnapshot(kind),
    origin: record.origin,
    ...(sourceRevision ? { source_revision: sourceRevision } : {}),
    ...(toolchainDigest ? { toolchain_digest: toolchainDigest } : {}),
    ...(toolVersion ? { tool_version: toolVersion } : {}),
  });
}

/** 批量显式冻结多个工作区快照（同类最多 1 个，禁止重复类别，绝不自动选最新版）。 */
export async function resolveAndFreezeWorkspaceSnapshotsForJob(
  db: DbHandle,
  input: {
    projectId: string;
    canvasId: string | null | undefined;
    snapshotIds: readonly string[];
    expectedSha256ById?: Readonly<Record<string, string | null | undefined>>;
    roleKind: string;
    roleName: string;
  },
): Promise<WorkspaceSnapshotFrozenRef[]> {
  const uniqueIds = [...new Set(input.snapshotIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const frozen: WorkspaceSnapshotFrozenRef[] = [];
  const seenKinds = new Set<WorkspaceSnapshotKind>();
  for (const snapshotId of uniqueIds) {
    const ref = await resolveAndFreezeWorkspaceSnapshotForJob(db, {
      projectId: input.projectId,
      canvasId: input.canvasId,
      snapshotId,
      expectedSha256: input.expectedSha256ById?.[snapshotId] ?? null,
      roleKind: input.roleKind,
      roleName: input.roleName,
    });
    if (seenKinds.has(ref.kind)) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_duplicate_kind",
        `单个 Job 同一快照类别（${ref.kind}）最多冻结一个精确版本。`,
        { statusCode: 400, retryable: true, path: "workspace_snapshot_ids" },
      );
    }
    seenKinds.add(ref.kind);
    frozen.push(ref);
  }
  return frozen;
}

export async function recordJobWorkspaceSnapshots(
  db: DbHandle,
  jobId: string,
  refs: readonly WorkspaceSnapshotFrozenRef[],
): Promise<void> {
  for (const ref of refs) {
    await db`
      INSERT INTO job_workspace_snapshots (
        job_id, snapshot_id, project_id, canvas_id, kind, snapshot_version, content_sha256, mount_path
      ) VALUES (
        ${jobId}, ${ref.snapshot_id}, ${ref.project_id}, ${ref.canvas_id},
        ${ref.kind}, ${ref.snapshot_version}, ${ref.content_sha256}, ${ref.mount_path}
      ) ON CONFLICT (job_id, kind) DO NOTHING`;
  }
}

export async function materializeWorkspaceSnapshotArchiveLocal(blobUri: string): Promise<string> {
  const key = assertWorkspaceSnapshotBlobUri(blobUri);
  return getSharedAssetBlobStore().materializeLocal(key);
}

/** 注入沙箱的无密钥工作区快照目录清单（明确非权威真相，不替代 Fact/Artifact/Finding）。 */
export function buildJobWorkspaceSnapshotCatalog(refs: readonly WorkspaceSnapshotFrozenRef[]) {
  return {
    version: 1 as const,
    readonly: true as const,
    readonly_root: WORKSPACE_SNAPSHOT_MOUNT_ROOT,
    source_baseline_mount: SOURCE_BASELINE_MOUNT_PATH,
    build_and_index_cache_mount: BUILD_AND_INDEX_CACHE_MOUNT_PATH,
    analysis_context_mount: ANALYSIS_CONTEXT_MOUNT_PATH,
    mount_paths: WORKSPACE_SNAPSHOT_MOUNT_PATHS,
    authoritative_truth: false as const,
    is_finding: false as const,
    note: "工作区快照以只读模式挂载，仅作输入基线、分析缓存或工作笔记复用。禁止修改挂载目录；快照不构成 Fact/Artifact/Finding，也不替代 Verify 硬门。",
    snapshots: refs.map((ref) => ({ ...ref, read_path: ref.mount_path })),
  };
}

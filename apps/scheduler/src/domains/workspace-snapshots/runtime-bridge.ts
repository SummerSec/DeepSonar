import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ListWorkspaceSnapshotsPayload,
  PublishWorkspaceSnapshotPayload,
  WORKSPACE_SNAPSHOT_CATALOG_PATH,
  WorkspaceSnapshotFrozenRef,
  type WorkspaceSnapshotFrozenRef as FrozenRef,
  type WorkspaceSnapshotKind,
  type WorkspaceSnapshotOrigin,
} from "@deepsonar/shared-types";
import type {
  RuntimeHost,
  WorkspaceSnapshotMount,
  WorkspaceSnapshotVolumeManager,
} from "@deepsonar/runtime-sandbox";
import { ControlInputError } from "../../control-input.js";
import { sql } from "../../db.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { inspectAndNormalizeWorkspaceSnapshotArchive, packFilesToWorkspaceSnapshotArchive } from "./archive.js";
import {
  authorizeCanvasWorkspaceSnapshotAccess,
  buildJobWorkspaceSnapshotCatalog,
  listCanvasWorkspaceSnapshots,
  materializeWorkspaceSnapshotArchiveLocal,
  publicWorkspaceSnapshotView,
  publishWorkspaceSnapshot,
  workspaceSnapshotLimitsForKind,
} from "./application.js";
import {
  cleanupWorkspaceSnapshotVolume,
  reapInactiveWorkspaceSnapshotsAndBlobs,
  type WorkspaceSnapshotCleanupTarget,
  withWorkspaceSnapshotMountLock,
} from "./lifecycle.js";
import { assertWorkspaceSnapshotAllowedForRole, mountPathForWorkspaceSnapshot, WorkspaceSnapshotError } from "./policy.js";

/** 从冻结 Job 快照解析只读 source_baseline 引用（不读取可变数据库最新列表）。 */
export function frozenWorkspaceSnapshotsFromSnapshot(snapshot: unknown): FrozenRef[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
  const raw = (snapshot as { workspace_snapshots?: unknown }).workspace_snapshots;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.map((item) => WorkspaceSnapshotFrozenRef.parse(item));
}

/**
 * Provision 期物化所有冻结的只读工作区快照卷（最多每类 1 卷：source_baseline / build_and_index_cache / analysis_context）：
 * - 对每个快照持独立 PG session advisory lock 重验 status === 'active' 与 content_sha256；
 * - 复用或安全解包构建只读卷，撤销后的快照立即 fail closed，不交付新字节。
 */
export async function prepareWorkspaceSnapshotMountsForJob(input: {
  projectId: string;
  canvasId: string | null;
  snapshot: unknown;
  volumeManager: WorkspaceSnapshotVolumeManager;
}): Promise<WorkspaceSnapshotMount[]> {
  const refs = frozenWorkspaceSnapshotsFromSnapshot(input.snapshot);
  if (refs.length === 0) return [];
  const mounts: WorkspaceSnapshotMount[] = [];

  for (const ref of refs) {
    if (!input.canvasId || ref.project_id !== input.projectId || ref.canvas_id !== input.canvasId) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_canvas_scope_forbidden",
        "Job 冻结的工作区快照与当前项目或 Canvas 不一致。",
        { statusCode: 403 },
      );
    }
    const record = await authorizeCanvasWorkspaceSnapshotAccess(sql, {
      projectId: input.projectId,
      canvasId: input.canvasId,
      snapshotId: ref.snapshot_id,
      mode: "provision",
      expectedSha256: ref.content_sha256,
    });
    const limits = workspaceSnapshotLimitsForKind(ref.kind);

    const prepared = await withWorkspaceSnapshotMountLock(
      ref.snapshot_id,
      ref.content_sha256,
      async ({ assertActive, recordAllocation }) =>
        input.volumeManager.ensurePrepared({
          snapshotId: ref.snapshot_id,
          contentSha256: ref.content_sha256,
          assertActive,
          recordAllocation,
          prepareStagingDir: async () => {
            const localArchivePath = await materializeWorkspaceSnapshotArchiveLocal(record.blob_uri);
            const { readFile } = await import("node:fs/promises");
            const archiveBytes = await readFile(localArchivePath);
            const stagingDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-snap-stage-"));
            try {
              await inspectAndNormalizeWorkspaceSnapshotArchive(archiveBytes, limits, {
                expectedContentSha256: ref.content_sha256,
                extractToDir: stagingDir,
              });
              return stagingDir;
            } catch (error) {
              await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
              throw error;
            }
          },
        }),
    );

    mounts.push({
      volumeName: prepared.volumeName,
      snapshotId: ref.snapshot_id,
      kind: ref.kind,
      contentSha256: ref.content_sha256,
      mountPath: mountPathForWorkspaceSnapshot(ref.kind),
    });
  }

  return mounts;
}

/** 构造注入沙箱的无密钥清单文件与只读提示（保持 executor-real.ts 简洁）。 */
export function buildWorkspaceSnapshotSandboxExtras(snapshot: unknown): {
  files: Record<string, string>;
  promptSuffix: string;
} {
  const refs = frozenWorkspaceSnapshotsFromSnapshot(snapshot);
  if (refs.length === 0) return { files: {}, promptSuffix: "" };
  const catalog = buildJobWorkspaceSnapshotCatalog(refs);
  const summaryLines = refs
    .map((ref) => `- ${ref.kind} v${ref.snapshot_version}（sha256=${ref.content_sha256.slice(0, 16)}…）→ ${ref.mount_path}`)
    .join("\n");
  return {
    files: {
      [WORKSPACE_SNAPSHOT_CATALOG_PATH]: `${JSON.stringify(catalog, null, 2)}\n`,
    },
    promptSuffix:
      `\n\n本 Job 已冻结以下只读工作区快照（只读挂载，不含对象存储凭据，完整清单见 ${WORKSPACE_SNAPSHOT_CATALOG_PATH}）：\n${summaryLines}\n请优先直接读取已挂载的基线、构建缓存或分析笔记（需要修改时复制到 /workspace），禁止修改只读挂载目录；所有快照仅作工作上下文，不构成 Fact/Artifact/Finding，也不替代 Verify 硬门。`,
  };
}

/** 将 WorkspaceSnapshotError 映射为脱敏 ControlInputError（可修正失败走 RepairFeedback）。 */
export function workspaceSnapshotControlError(error: unknown): ControlInputError {
  if (error instanceof WorkspaceSnapshotError) {
    if (error.statusCode === 503 && error.code === "workspace_snapshot_blob_gc_pending") {
      return new ControlInputError(error.code, error.message, undefined, undefined, {
        repairCategory: "transient_retryable",
        retryable: true,
        nextAction: "保留原文件，稍后使用相同的幂等键重试发布。",
      });
    }
    return new ControlInputError(
      error.statusCode === 403 ? "tool_not_allowed" : "invalid_payload",
      error.message,
      error.options.path ?? "source_dir",
      {
        ...(error.options.details ?? {}),
        snapshot_error_code: error.code,
        retryable: error.retryable,
      },
    );
  }
  return new ControlInputError(
    "invalid_payload",
    "工作区快照发布失败，请确认 source_dir 是 /workspace 下不含符号链接或凭据的普通目录。",
    "source_dir",
  );
}

/**
 * 受控 Agent Control API `publish_workspace_snapshot`：
 * 在沙箱内以只读 find 枚举普通文件并校验无 symlink/特殊文件，再由宿主读取并走确定性安全打包。
 */
export async function executeAgentPublishWorkspaceSnapshot(input: {
  jobId: string;
  attemptId: string;
  sandboxId: string;
  projectId: string;
  canvasId: string | null;
  rawPayload: unknown;
  host: RuntimeHost;
  readWorkspaceFile: (filePath: string, maxBytes: number) => Promise<Buffer>;
  managedSecrets?: readonly string[];
}): Promise<Record<string, unknown>> {
  if (!input.canvasId) {
    throw workspaceSnapshotControlError(
      new WorkspaceSnapshotError("workspace_snapshot_canvas_required", "当前 Job 未绑定 Canvas，不能发布工作区快照。"),
    );
  }
  const parsed = PublishWorkspaceSnapshotPayload.safeParse(input.rawPayload);
  if (!parsed.success) {
    throw new ControlInputError(
      "invalid_payload",
      `publish_workspace_snapshot 参数不合法：${parsed.error.issues[0]?.message ?? "invalid payload"}`,
      parsed.error.issues[0]?.path.join(".") || "source_dir",
    );
  }
  const payload = parsed.data;
  const relDir = payload.source_dir.replace(/^\/+|\/+$/gu, "");
  const absDir = `/workspace/${relDir}`;
  const limits = workspaceSnapshotLimitsForKind(payload.kind);

  // 先在沙箱只读枚举目录内全部条目类型（-H/-L 均不启用，绝不跟随 symlink）。
  const escapedDir = `'${absDir.replaceAll("'", "'\\''")}'`;
  const probe = await input.host.run(
    `if [ ! -d ${escapedDir} ] || [ -L ${escapedDir} ]; then echo "__NOT_DIR__"; exit 2; fi; find ${escapedDir} -mindepth 1 -printf '%y\\t%n\\t%m\\t%P\\0'`,
    { timeoutMs: 30_000 },
  );
  if (probe.exitCode !== 0 || probe.stdout.includes("__NOT_DIR__")) {
    throw workspaceSnapshotControlError(
      new WorkspaceSnapshotError("workspace_snapshot_source_not_directory", "source_dir 不存在或不是 /workspace 下的普通目录。", {
        retryable: true,
        path: "source_dir",
      }),
    );
  }

  const filePaths: string[] = [];
  for (const record of probe.stdout.split("\0")) {
    if (!record) continue;
    const [type, nlinkRaw, modeRaw, relPath] = record.split("\t");
    if (!relPath) continue;
    if (type === "l") {
      throw workspaceSnapshotControlError(
        new WorkspaceSnapshotError("workspace_snapshot_symlink_forbidden", `快照禁止包含符号链接：${relPath}`, {
          retryable: true,
          path: "source_dir",
        }),
      );
    }
    const modeOctal = Number.parseInt(modeRaw ?? "0", 8);
    if ((modeOctal & 0o7000) !== 0) {
      throw workspaceSnapshotControlError(
        new WorkspaceSnapshotError("workspace_snapshot_special_mode_forbidden", `快照禁止包含特殊权限位文件：${relPath}`, {
          retryable: true,
          path: "source_dir",
        }),
      );
    }
    if (type === "d") continue;
    if (type !== "f") {
      throw workspaceSnapshotControlError(
        new WorkspaceSnapshotError("workspace_snapshot_special_file_forbidden", `快照仅允许普通文件，拒绝特殊条目：${relPath}`, {
          retryable: true,
          path: "source_dir",
        }),
      );
    }
    if (Number(nlinkRaw ?? "1") > 1) {
      throw workspaceSnapshotControlError(
        new WorkspaceSnapshotError("workspace_snapshot_hardlink_forbidden", `快照禁止包含硬链接：${relPath}`, {
          retryable: true,
          path: "source_dir",
        }),
      );
    }
    filePaths.push(relPath);
    if (filePaths.length > limits.maxFileCount) {
      throw workspaceSnapshotControlError(
        new WorkspaceSnapshotError("workspace_snapshot_file_limit_exceeded", `快照文件数量超过上限（${limits.maxFileCount}）。`, {
          statusCode: 413,
          retryable: true,
          path: "source_dir",
        }),
      );
    }
  }

  const collected: Array<{ path: string; bytes: Buffer }> = [];
  let totalBytes = 0;
  for (const relPath of filePaths.sort((a, b) => a.localeCompare(b))) {
    const remaining = limits.maxUnpackedBytes - totalBytes;
    if (remaining < 0) {
      throw workspaceSnapshotControlError(
        new WorkspaceSnapshotError("workspace_snapshot_unpacked_quota_exceeded", "快照解压总大小超过上限。", {
          statusCode: 413,
          retryable: true,
          path: "source_dir",
        }),
      );
    }
    const bytes = await input.readWorkspaceFile(`${absDir}/${relPath}`, remaining);
    totalBytes += bytes.byteLength;
    collected.push({ path: relPath, bytes });
  }

  try {
    const inspected = packFilesToWorkspaceSnapshotArchive(collected, limits, input.managedSecrets);
    const saved = await publishWorkspaceSnapshot({
      projectId: input.projectId,
      canvasId: input.canvasId,
      kind: payload.kind,
      rawArchive: inspected.archiveBytes,
      origin: "agent",
      actor: `job:${input.jobId}`,
      jobId: input.jobId,
      attemptId: input.attemptId,
      sandboxId: input.sandboxId,
      sourceRevision: payload.source_revision,
      repoRef: payload.repo_ref,
      toolchainDigest: payload.toolchain_digest,
      toolVersion: payload.tool_version,
      labels: payload.labels,
      managedSecrets: input.managedSecrets,
      limits,
    });
    return { snapshot: publicWorkspaceSnapshotView(saved) };
  } catch (error) {
    throw workspaceSnapshotControlError(error);
  }
}

export interface AgentWorkspaceSnapshotListItem {
  snapshot_id: string;
  kind: WorkspaceSnapshotKind;
  snapshot_version: number;
  content_sha256: string;
  mount_path: string;
  origin: WorkspaceSnapshotOrigin;
  file_count: number;
  archive_bytes: number;
  unpacked_bytes: number;
  source_revision?: string;
  tool_version?: string;
  labels: Record<string, string>;
  created_at: string;
  authoritative_truth: false;
  is_finding: false;
}

export interface WorkspaceSnapshotFilterRow {
  id: string;
  kind: WorkspaceSnapshotKind;
  snapshot_version: number;
  content_sha256: string;
  mount_path: string;
  origin: WorkspaceSnapshotOrigin;
  status?: string;
  file_count: number;
  archive_bytes: number;
  unpacked_bytes: number;
  source_meta_json?: Record<string, unknown>;
  labels_json?: Record<string, string>;
  created_at: string;
}

/** 按角色独立复核边界过滤工作区快照列表，并剥离存储内部字段（不含 blob_uri）。 */
export function filterWorkspaceSnapshotsForRole(
  items: ReadonlyArray<WorkspaceSnapshotFilterRow>,
  role: { roleKind: string; roleName: string },
): { items: AgentWorkspaceSnapshotListItem[]; omittedByRoleBoundary: number } {
  const allowed: AgentWorkspaceSnapshotListItem[] = [];
  let omittedByRoleBoundary = 0;
  for (const item of items) {
    if (item.status && item.status !== "active") continue;
    try {
      assertWorkspaceSnapshotAllowedForRole(role.roleKind, role.roleName, item.kind, item.origin);
    } catch (error) {
      if (error instanceof WorkspaceSnapshotError) {
        omittedByRoleBoundary += 1;
        continue;
      }
      throw error;
    }
    const meta = item.source_meta_json ?? {};
    allowed.push({
      snapshot_id: item.id,
      kind: item.kind,
      snapshot_version: item.snapshot_version,
      content_sha256: item.content_sha256,
      mount_path: item.mount_path,
      origin: item.origin,
      file_count: item.file_count,
      archive_bytes: item.archive_bytes,
      unpacked_bytes: item.unpacked_bytes,
      ...(typeof meta.source_revision === "string" && meta.source_revision.trim()
        ? { source_revision: meta.source_revision.trim().slice(0, 120) }
        : {}),
      ...(typeof meta.tool_version === "string" && meta.tool_version.trim()
        ? { tool_version: meta.tool_version.trim().slice(0, 120) }
        : {}),
      labels: item.labels_json ?? {},
      created_at: item.created_at,
      authoritative_truth: false,
      is_finding: false,
    });
  }
  return { items: allowed, omittedByRoleBoundary };
}

const LIST_WORKSPACE_SNAPSHOTS_BATCH_SIZE = 100;
/** 单次控制面查询硬扫描上限，避免深翻页或高过滤比场景无界全表扫描。 */
const LIST_WORKSPACE_SNAPSHOTS_MAX_SCAN_ROWS = 2_000;

/**
 * 按批次顺扫底层快照并实时套用角色可见性过滤，直至凑满 `offset + limit + 1` 条角色可见项、
 * 底层耗尽或命中硬扫描上限。`hasMore` 仅在真实观察到下一条角色可见项时为 true，彻底杜绝空页死循环。
 */
export async function collectRoleVisibleWorkspaceSnapshotsPage(input: {
  fetchBatch: (batchOffset: number, batchLimit: number) => Promise<ReadonlyArray<WorkspaceSnapshotFilterRow>>;
  role: { roleKind: string; roleName: string };
  offset: number;
  limit: number;
  batchSize?: number;
  maxScanRows?: number;
}): Promise<{
  items: AgentWorkspaceSnapshotListItem[];
  hasMore: boolean;
  omittedByRoleBoundary: number;
  scanTruncated: boolean;
}> {
  const offset = Math.max(0, Math.trunc(input.offset));
  const limit = Math.max(1, Math.trunc(input.limit));
  const batchSize = Math.max(1, Math.min(Math.trunc(input.batchSize ?? LIST_WORKSPACE_SNAPSHOTS_BATCH_SIZE), 100));
  const maxScanRows = Math.max(batchSize, Math.trunc(input.maxScanRows ?? LIST_WORKSPACE_SNAPSHOTS_MAX_SCAN_ROWS));
  const targetVisibleCount = offset + limit + 1;

  const visible: AgentWorkspaceSnapshotListItem[] = [];
  let omittedByRoleBoundary = 0;
  let batchOffset = 0;
  let scanned = 0;
  let exhausted = false;

  while (visible.length < targetVisibleCount && scanned < maxScanRows) {
    const requestLimit = Math.min(batchSize, maxScanRows - scanned);
    const batch = await input.fetchBatch(batchOffset, requestLimit);
    scanned += batch.length;
    batchOffset += batch.length;
    if (batch.length > 0) {
      const filtered = filterWorkspaceSnapshotsForRole(batch, input.role);
      visible.push(...filtered.items);
      omittedByRoleBoundary += filtered.omittedByRoleBoundary;
    }
    if (batch.length < requestLimit) {
      exhausted = true;
      break;
    }
  }

  const items = visible.slice(offset, offset + limit);
  const hasMore = visible.length > offset + limit;
  const scanTruncated = !hasMore && !exhausted && scanned >= maxScanRows;
  return { items, hasMore, omittedByRoleBoundary, scanTruncated };
}

/** 受控 Agent Control API `list_workspace_snapshots`（有界只读，严格绑定当前 Job 画布与角色边界）。 */
export async function executeAgentListWorkspaceSnapshots(input: {
  projectId: string;
  canvasId: string | null;
  roleKind: string;
  roleName: string;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  if (!input.canvasId) {
    throw workspaceSnapshotControlError(
      new WorkspaceSnapshotError("workspace_snapshot_canvas_required", "当前 Job 未绑定 Canvas，无法查询工作区快照。"),
    );
  }
  const parsed = ListWorkspaceSnapshotsPayload.safeParse(input.rawPayload ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      "invalid_payload",
      `list_workspace_snapshots 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || "payload",
    );
  }
  const limit = parsed.data.limit ?? 20;
  const offset = parsed.data.offset ?? 0;
  try {
    const pageResult = await collectRoleVisibleWorkspaceSnapshotsPage({
      fetchBatch: async (batchOffset, batchLimit) => {
        const fetched = await listCanvasWorkspaceSnapshots(sql, {
          projectId: input.projectId,
          canvasId: input.canvasId!,
          kind: parsed.data.kind,
          includeInactive: false,
          limit: batchLimit,
          offset: batchOffset,
        });
        return fetched.items;
      },
      role: {
        roleKind: input.roleKind,
        roleName: input.roleName,
      },
      offset,
      limit,
    });
    return {
      items: pageResult.items,
      total_returned: pageResult.items.length,
      limit,
      offset,
      has_more: pageResult.hasMore,
      ...(pageResult.omittedByRoleBoundary > 0
        ? { omitted_by_role_boundary: pageResult.omittedByRoleBoundary }
        : {}),
      ...(pageResult.scanTruncated ? { scan_truncated: true } : {}),
    };
  } catch (error) {
    throw workspaceSnapshotControlError(error);
  }
}

/** 事务提交后释放运行缓存，清理失败不改变已提交的归档或删除结果。 */
export async function settleWorkspaceSnapshots(
  volumeManager: WorkspaceSnapshotVolumeManager,
  canvasId: string,
  snapshots: WorkspaceSnapshotCleanupTarget[],
): Promise<void> {
  if (!snapshots.length) return;
  await reapOrphanWorkspaceSnapshotVolumes(volumeManager, snapshots)
    .catch(err => warnSwallowedError("workspace-snapshots", "cleanup_workspace_snapshots", err, { canvasId }));
}

/** Reaper / 启动对账：按双门规则清扫非活跃只读卷，并执行无引用元数据与 CAS blob GC。 */
export async function reapOrphanWorkspaceSnapshotVolumes(
  volumeManager: WorkspaceSnapshotVolumeManager,
  targets?: readonly WorkspaceSnapshotCleanupTarget[],
): Promise<{
  removed: number;
  skippedActive: number;
  skippedConflict: number;
  volumeCleanupFailures: number;
  untracked: number;
  purgedSnapshots: number;
  reclaimedBlobs: number;
  blobDeleteFailures: number;
}> {
  const ids = targets && new Set(targets.map(t => t.id.toLowerCase()));
  const liveVolumeSnapshotIds = new Set<string>();
  let volumeCleanupFailures = 0;
  const volumes = await volumeManager.listManaged().catch(error => {
    if (!targets) throw error;
    // 已硬删除任务的孤儿内容可独立回收。
    volumeCleanupFailures += 1;
    warnSwallowedError("workspace-snapshots", "list_volumes", error);
    return [];
  });
  let removed = 0;
  let skippedActive = 0;
  let skippedConflict = 0;
  let untracked = 0;

  for (const vol of volumes) {
    if (ids && !ids.has(vol.snapshotId.toLowerCase())) continue;
    const [row] = await sql`SELECT 1 FROM canvas_workspace_snapshots s
      JOIN canvases c ON c.id = s.canvas_id AND c.project_id = s.project_id
      WHERE s.id = ${vol.snapshotId} AND s.status = 'active' AND c.status = 'active'`;
    if (row) {
      liveVolumeSnapshotIds.add(vol.snapshotId.toLowerCase());
      continue;
    }
    const outcome = await cleanupWorkspaceSnapshotVolume(vol, (assertPermitted) =>
      volumeManager.removeVolume(vol, assertPermitted),
    ).catch(error => {
      volumeCleanupFailures += 1;
      warnSwallowedError("workspace-snapshots", "remove_volume", error, { volumeName: vol.volumeName });
    });
    if (outcome === "removed") {
      removed += 1;
    } else {
      liveVolumeSnapshotIds.add(vol.snapshotId.toLowerCase());
      if (outcome === "skipped_active_refs") skippedActive += 1;
      else if (outcome === "skipped_conflict") skippedConflict += 1;
      else if (outcome === "untracked") untracked += 1;
    }
  }
  // 旧画布的归档状态仅决定是否回收运行卷，不能代替用户归档快照。
  const gc = await reapInactiveWorkspaceSnapshotsAndBlobs({ liveVolumeSnapshotIds, targets });
  return { removed, skippedActive, skippedConflict, volumeCleanupFailures, untracked, ...gc };
}

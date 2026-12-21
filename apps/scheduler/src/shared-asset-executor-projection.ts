import { sql } from "./db.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";
import {
  buildJobSharedAssetCatalog,
  canSnapshotListSharedAssets,
  canSnapshotRequestSharedAssets,
  listLiveDeliverableSharedAssetVersionIds,
  listSettledDeliveredSharedAssets,
  resolveSnapshotSharedAssetIsolationMode,
  selectInitialDeliveredSharedAssets,
  SHARED_ASSETS_READONLY_ROOT,
  SHARED_ASSETS_WORKSPACE_CATALOG,
} from "./domains/shared-assets/index.js";
import { filterFrozenSharedAssets } from "./platform-control-skill.js";

export interface SharedAssetExecutorProjection {
  candidateCount: number;
  initialDeliveredCount: number;
  canListCatalog: boolean;
  onDemandRequestEnabled: boolean;
  promptHint: string | null;
  manifestSection: Record<string, unknown>;
  workspaceCatalog: ReturnType<typeof buildJobSharedAssetCatalog> | null;
  runtimeEvidenceFields: {
    shared_assets_revision: string | null;
    shared_asset_candidate_count: number;
    shared_asset_initial_delivered_count: number;
    shared_asset_count: number;
  };
}

/**
 * 为 `executor-real` 构建诚实的共享资产提示词、运行时清单、初始目录与运行证据。
 * 区分「冻结候选数」与「本次初始已交付数」，不再把候选全集误报为已挂载文件；隔离作业不暴露目录提示。
 */
export function buildSharedAssetExecutorProjection(
  snapshot: AgentRuntimeSnapshot,
  job?: { type?: string | null; payload_json?: unknown },
): SharedAssetExecutorProjection {
  const candidates = snapshot.shared_assets ?? [];
  const isolationMode = resolveSnapshotSharedAssetIsolationMode(snapshot, job?.type);
  const canListCatalog = canSnapshotListSharedAssets(snapshot, job?.type);
  const onDemandRequestEnabled = canSnapshotRequestSharedAssets(snapshot, job?.type);
  const initialAssets = selectInitialDeliveredSharedAssets(snapshot, job ?? {});
  const candidateCount = canListCatalog ? candidates.length : 0;
  const initialDeliveredCount = canListCatalog ? initialAssets.length : 0;

  let promptHint: string | null = null;
  if (canListCatalog && candidateCount > 0) {
    if (onDemandRequestEnabled) {
      promptHint =
        `本 Job 已冻结 ${candidateCount} 个共享资产候选（当前已初始交付 ${initialDeliveredCount} 个至 ${SHARED_ASSETS_READONLY_ROOT}，其余采用按需只读交付；Agent 无下载工具/无对象存储凭据）。`
        + "先调用 list_shared_assets 浏览候选元数据（未交付项无 read_path），仅对真正需要的条目使用返回的 (version_id, content_sha256) 调用 request_shared_asset 获取只读 read_path 后再读取；可 cp 到 /workspace 普通目录使用，禁止修改共享目录，禁止从共享目录 publish。";
    } else if (initialDeliveredCount > 0) {
      promptHint =
        `本 Job 已冻结 ${candidateCount} 个共享资产候选，其中 ${initialDeliveredCount} 个已按必需输入只读交付至 ${SHARED_ASSETS_READONLY_ROOT}（只读模式，不可调用 request_shared_asset）。先调用 list_shared_assets 核对已交付条目的 read_path 再读取，禁止修改共享目录。`;
    } else {
      promptHint =
        `本 Job 已冻结 ${candidateCount} 个共享资产候选（仅目录元数据只读可见，未挂载原件字节，不可调用 request_shared_asset）。可调用 list_shared_assets 浏览候选清单。`;
    }
  }

  const workspaceCatalog = canListCatalog && candidateCount > 0
    ? buildJobSharedAssetCatalog({
        revision: snapshot.shared_assets_revision,
        assets: initialAssets as unknown as Array<Record<string, unknown>>,
        candidateCount,
        onDemandEnabled: onDemandRequestEnabled,
      })
    : null;

  return {
    candidateCount,
    initialDeliveredCount,
    canListCatalog,
    onDemandRequestEnabled,
    promptHint,
    manifestSection: {
      revision: snapshot.shared_assets_revision ?? null,
      isolation_mode: isolationMode,
      candidate_count: candidateCount,
      initial_delivered_count: initialDeliveredCount,
      count: initialDeliveredCount,
      on_demand_request_enabled: onDemandRequestEnabled,
      readonly_mount: SHARED_ASSETS_READONLY_ROOT,
      access: "on_demand_readonly",
      workspace_catalog: SHARED_ASSETS_WORKSPACE_CATALOG,
      note: "Candidates stay metadata-only until delivered; call list_shared_assets and request_shared_asset (when allowed) to materialize read-only files.",
    },
    workspaceCatalog,
    runtimeEvidenceFields: {
      shared_assets_revision: snapshot.shared_assets_revision ?? null,
      shared_asset_candidate_count: candidateCount,
      shared_asset_initial_delivered_count: initialDeliveredCount,
      shared_asset_count: initialDeliveredCount,
    },
  };
}

/**
 * 执行运行期 `list_shared_assets`：
 * 1. 隔离作业或未授权快照一律拒绝；
 * 2. 结合本 Attempt 的 `job_attempt_effects` 已确认交付集与当前数据库实时授权状态，
 *    隐藏已撤权/隔离/归档/禁用平台策略的未交付候选（不披露存在或隔离状态）；
 * 3. 仅已确认交付条目携带 `read_path` / `mount_path`，并明确区分 `candidate_count` 与 `delivered_count`。
 */
export async function handleListSharedAssetsOperation(input: {
  db?: typeof sql;
  jobId: string;
  jobType?: string | null;
  attemptId: string | null;
  projectId: string;
  snapshot: AgentRuntimeSnapshot;
  rawInput: unknown;
}): Promise<Record<string, unknown>> {
  if (!canSnapshotListSharedAssets(input.snapshot, input.jobType)) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "当前作业处于隔离模式，不允许浏览共享资产目录。", {
      statusCode: 403,
      errorCode: "shared_asset_request_forbidden",
      retryable: false,
      category: "permanent_failure",
    });
  }
  const db = input.db ?? sql;
  const candidates = input.snapshot.shared_assets ?? [];
  const deliveredMap = input.attemptId
    ? await listSettledDeliveredSharedAssets(db, input.jobId, input.attemptId)
    : new Map();
  const liveDeliverableIds = candidates.length > 0
    ? await listLiveDeliverableSharedAssetVersionIds(db, input.projectId, candidates)
    : new Set<string>();

  const visibleCandidates = candidates.filter((candidate) => liveDeliverableIds.has(candidate.version_id));
  const catalog = buildJobSharedAssetCatalog({
    revision: input.snapshot.shared_assets_revision,
    assets: visibleCandidates as unknown as Array<Record<string, unknown>>,
    candidateCount: visibleCandidates.length,
    onDemandEnabled: canSnapshotRequestSharedAssets(input.snapshot, input.jobType),
  });
  const deliveredVersionIds = new Set<string>();
  const deliveredReadPaths = new Map<string, string>();
  for (const [versionId, item] of deliveredMap) {
    deliveredVersionIds.add(versionId);
    deliveredReadPaths.set(versionId, item.read_path);
  }
  const filterInput = input.rawInput && typeof input.rawInput === "object" && !Array.isArray(input.rawInput)
    ? input.rawInput as Record<string, unknown>
    : {};
  return filterFrozenSharedAssets(catalog as unknown as Record<string, unknown>, filterInput, {
    deliveredVersionIds,
    deliveredReadPaths,
    canRequestAssets: canSnapshotRequestSharedAssets(input.snapshot, input.jobType),
  });
}

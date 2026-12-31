import {
  evaluateOnDemandVolumeNeed,
  type SharedAssetsVolumeManager,
  type SharedAssetVolumeFile,
} from "@deepsonar/runtime-sandbox";
import { ControlInputError } from "./control-input.js";
import { sql } from "./db.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";
import {
  buildJobSharedAssetCatalog,
  canSnapshotRequestSharedAssets,
  executeRequestSharedAsset,
  materializeSharedAssetBlob,
  readAttemptSharedAssetsVolumeBinding,
  resolveSnapshotSharedAssetIsolationMode,
  selectInitialDeliveredSharedAssets,
  settleInitialSharedAssetDeliveries,
  SharedAssetDeliveryRejectionError,
  type SharedAssetDeliveryRuntime,
  type SharedAssetDeliverySuccess,
  type SharedAssetIsolationMode,
  type SharedAssetSelection,
} from "./domains/shared-assets/index.js";

/** 将双运行时共享资产卷管理器适配为控制面按需交付与只读对账运行时端口。 */
export function createVolumeManagerDeliveryRuntime(
  manager: SharedAssetsVolumeManager,
): SharedAssetDeliveryRuntime {
  return {
    publish: (input) => manager.publishOnDemand(input),
    reconcile: (input) => manager.reconcileOnDemand(input),
  };
}

export type SharedAssetVolumeSkipReason =
  | "none"
  | "asset_free_isolation"
  | "catalog_readonly_no_mount"
  | "report_without_explicit_sources"
  | "no_candidates"
  | "no_initial_and_on_demand_disabled";

export interface AttemptSharedAssetsPreparationPlan {
  createVolume: boolean;
  isolationMode: SharedAssetIsolationMode;
  skipReason: SharedAssetVolumeSkipReason;
  candidateCount: number;
  onDemandEnabled: boolean;
  initialAssets: SharedAssetSelection[];
  catalog: ReturnType<typeof buildJobSharedAssetCatalog>;
}

/**
 * 计算单次 Attempt 的共享资产卷准备计划（ADR-0033 阶段 C + Target B 零冗余挂载）：
 * - 已删除旧全量预挂载分支，仅初始必需交付项进入 `initialAssets`；
 * - `system_asset_free` / `knowledge_isolated` / `trial_arm_asset_free` 与 `catalog_readonly`（含 `hub_reason`）
 *   一律短路返回 `createVolume = false`（零卷、零 busybox 拷贝）；
 * - `report` 未显式声明匹配冻结 `shared_asset_sources` 时短路返回 `createVolume = false`（零空卷、零 busybox 拷贝）；
 * - 无候选且无初始文件时 `createVolume = false`；有候选且允许运行期按需补取时 `createVolume = true`。
 */
export function planAttemptSharedAssetsPreparation(
  snapshot: AgentRuntimeSnapshot,
  job?: { type?: string | null; payload_json?: unknown },
): AttemptSharedAssetsPreparationPlan {
  const candidates = snapshot.shared_assets ?? [];
  const totalCandidateCount = snapshot.shared_assets_catalog_summary?.total_count ?? candidates.length;
  const isolationMode = resolveSnapshotSharedAssetIsolationMode(snapshot, job?.type);
  if (
    isolationMode === "knowledge_isolated"
    || isolationMode === "trial_arm_asset_free"
    || isolationMode === "system_asset_free"
  ) {
    return {
      createVolume: false,
      isolationMode,
      skipReason: "asset_free_isolation",
      candidateCount: 0,
      onDemandEnabled: false,
      initialAssets: [],
      catalog: buildJobSharedAssetCatalog({
        revision: snapshot.shared_assets_revision,
        assets: [],
        candidateCount: 0,
        onDemandEnabled: false,
      }),
    };
  }
  if (isolationMode === "catalog_readonly") {
    return {
      createVolume: false,
      isolationMode,
      skipReason: "catalog_readonly_no_mount",
      candidateCount: totalCandidateCount,
      onDemandEnabled: false,
      initialAssets: [],
      catalog: buildJobSharedAssetCatalog({
        revision: snapshot.shared_assets_revision,
        assets: [],
        candidateCount: totalCandidateCount,
        onDemandEnabled: false,
      }),
    };
  }

  const onDemandEnabled = canSnapshotRequestSharedAssets(snapshot, job?.type);
  const initialAssets = selectInitialDeliveredSharedAssets(snapshot, job ?? {});
  if (isolationMode === "report" && initialAssets.length === 0) {
    return {
      createVolume: false,
      isolationMode,
      skipReason: "report_without_explicit_sources",
      candidateCount: totalCandidateCount,
      onDemandEnabled: false,
      initialAssets: [],
      catalog: buildJobSharedAssetCatalog({
        revision: snapshot.shared_assets_revision,
        assets: [],
        candidateCount: totalCandidateCount,
        onDemandEnabled: false,
      }),
    };
  }

  const decision = evaluateOnDemandVolumeNeed({
    candidateCount: totalCandidateCount,
    initialFileCount: initialAssets.length,
    onDemandEnabled,
  });
  const skipReason: SharedAssetVolumeSkipReason = decision.createVolume
    ? "none"
    : totalCandidateCount === 0 && initialAssets.length === 0
      ? "no_candidates"
      : "no_initial_and_on_demand_disabled";
  return {
    createVolume: decision.createVolume,
    isolationMode,
    skipReason,
    candidateCount: totalCandidateCount,
    onDemandEnabled,
    initialAssets,
    catalog: buildJobSharedAssetCatalog({
      revision: snapshot.shared_assets_revision,
      assets: initialAssets as unknown as Array<Record<string, unknown>>,
      candidateCount: totalCandidateCount,
      onDemandEnabled,
    }),
  };
}

/** 将已预留的初始必需共享资产从 BlobStore 物化为本地只读源文件清单（不持有 SQL 事务/资产锁）。 */
export async function materializeReservedInitialAssets(
  reserved: ReadonlyArray<{ asset: SharedAssetSelection; blobUri: string; relativePath: string }>,
): Promise<SharedAssetVolumeFile[]> {
  const files: SharedAssetVolumeFile[] = [];
  for (const item of reserved) {
    files.push({
      sourcePath: await materializeSharedAssetBlob(item.blobUri),
      relativePath: item.relativePath,
      versionId: item.asset.version_id,
      sha256: item.asset.sha256,
      byteLength: item.asset.bytes,
    });
  }
  return files;
}

/**
 * 判定初始共享资产卷准备失败后的权威结算语义：
 * - `copyStarted === false`（零字节写入目标卷）：可安全结算 `not_delivered`；
 * - `copyStarted === true` 后发生任意错误（含 Docker 清理失败或 Kubernetes 删 PVC 失败）：
 *   仅当非 `AggregateError` 且外部运行时权威只读核验明确证实该代际卷已不存在（`volume_absent`）时，
 *   才允许结算 `not_delivered`；其余一律结算 `unknown` 且严禁自动重放。
 */
export async function resolveInitialPrepareFailureOutcome(input: {
  copyStarted: boolean;
  prepareError: unknown;
  confirmVolumeAbsent?: () => Promise<boolean>;
}): Promise<"not_delivered" | "unknown"> {
  if (!input.copyStarted) return "not_delivered";
  if (input.prepareError instanceof AggregateError) return "unknown";
  if (!input.confirmVolumeAbsent) return "unknown";
  try {
    return (await input.confirmVolumeAbsent()) === true ? "not_delivered" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function settleFailedInitialSharedAssetsPreparation(input: {
  db?: typeof sql;
  jobId: string;
  attemptId: string;
  volumeGeneration: string;
  allocationReceipt?: string;
  casPreparation: boolean;
  items: ReadonlyArray<{ asset: SharedAssetSelection; relativePath: string; effectId: string }>;
  copyStarted: boolean;
  prepareError: unknown;
  volumeManager?: Pick<SharedAssetsVolumeManager, "reconcileOnDemand">;
  confirmVolumeAbsent?: () => Promise<boolean>;
}): Promise<"not_delivered" | "unknown"> {
  const first = input.items[0];
  const confirmVolumeAbsent = input.confirmVolumeAbsent ?? (
    input.volumeManager && first
      ? async () => {
          const checked = await input.volumeManager!.reconcileOnDemand({
            jobId: input.jobId,
            attemptId: input.attemptId,
            generation: input.volumeGeneration,
            allocationReceipt: input.allocationReceipt,
            versionId: first.asset.version_id,
            relativePath: first.relativePath,
            expectedSha256: first.asset.sha256,
            expectedByteLength: first.asset.bytes,
          });
          return checked.status === "not_visible" && checked.reason === "volume_absent";
        }
      : undefined
  );
  // CAS 可直接复用已有内容，没有复制标记也不能证明未交付。
  const outcome = input.casPreparation ? "unknown" : await resolveInitialPrepareFailureOutcome({
    copyStarted: input.copyStarted,
    prepareError: input.prepareError,
    confirmVolumeAbsent,
  });
  if (input.items.length > 0) {
    await settleInitialSharedAssetDeliveries({
      db: input.db ?? sql,
      jobId: input.jobId,
      attemptId: input.attemptId,
      volumeGeneration: input.volumeGeneration,
      items: input.items,
      outcome,
      reason: input.prepareError instanceof Error ? input.prepareError.message.slice(0, 200) : "prepare_failed",
    });
  }
  return outcome;
}

/**
 * 单个活跃 Attempt 的 `request_shared_asset` 宿主控制器。
 * 统一绑定同进程单飞合并表，并将 `SharedAssetDeliveryRejectionError` 转为标准 Control API 拒绝。
 */
export function createSharedAssetRequester(scope: {
  db?: typeof sql;
  jobId: string;
  jobType?: string | null;
  attemptId: string;
  projectId: string;
  snapshot: AgentRuntimeSnapshot;
  runtime: SharedAssetDeliveryRuntime | null;
  materializeBlob?: (blobUri: string) => Promise<string>;
}) {
  const inFlight = new Map<string, Promise<SharedAssetDeliverySuccess>>();
  return async (rawPayload: unknown, idempotencyKey: string | null | undefined): Promise<SharedAssetDeliverySuccess> => {
    const db = scope.db ?? sql;
    const binding = await readAttemptSharedAssetsVolumeBinding(db, scope.jobId, scope.attemptId);
    try {
      return await executeRequestSharedAsset(
        {
          db,
          jobId: scope.jobId,
          jobType: scope.jobType,
          attemptId: scope.attemptId,
          projectId: scope.projectId,
          snapshot: scope.snapshot,
          volumeGeneration: binding.generation,
          allocationReceipt: binding.allocationReceipt ?? undefined,
          runtime: scope.runtime,
          materializeBlob: scope.materializeBlob ?? materializeSharedAssetBlob,
          inFlight,
        },
        { rawPayload, idempotencyKey },
      );
    } catch (error) {
      if (error instanceof SharedAssetDeliveryRejectionError) {
        const { rejection } = error;
        throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", rejection.message, {
          statusCode: rejection.statusCode,
          errorCode: rejection.errorCode,
          retryable: rejection.retryable,
          category: rejection.category,
          next_action: rejection.next_action,
          path: rejection.path,
          details: rejection.details,
        });
      }
      if (error instanceof ControlInputError) {
        throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
          statusCode: error.retryable ? 422 : 409,
          errorCode: error.code,
          retryable: error.retryable,
          category: error.retryable ? "model_correctable" : "permanent_failure",
          ...(error.path ? { path: error.path } : {}),
          ...(error.details ? { details: error.details } : {}),
        });
      }
      throw error;
    }
  };
}

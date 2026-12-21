import {
  evaluateOnDemandVolumeNeed,
  type SharedAssetsVolumeManager,
  type SharedAssetVolumeFile,
} from "@deepsonar/runtime-sandbox";
import { sql } from "./db.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";
import {
  buildJobSharedAssetCatalog,
  canSnapshotRequestSharedAssets,
  executeRequestSharedAsset,
  materializeSharedAssetBlob,
  readAttemptSharedAssetsVolumeBinding,
  selectInitialDeliveredSharedAssets,
  SharedAssetDeliveryRejectionError,
  type SharedAssetDeliveryRuntime,
  type SharedAssetDeliverySuccess,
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

export interface AttemptSharedAssetsPreparationPlan {
  createVolume: boolean;
  candidateCount: number;
  onDemandEnabled: boolean;
  initialAssets: SharedAssetSelection[];
  catalog: ReturnType<typeof buildJobSharedAssetCatalog>;
}

/**
 * 计算单次 Attempt 的共享资产卷准备计划（ADR-0033 阶段 C）：
 * - 已删除旧全量预挂载分支，仅初始必需交付项进入 `initialAssets`；
 * - 无候选且无初始文件时 `createVolume = false`（不建空卷）；
 * - 有候选且允许运行期按需补取时 `createVolume = true`，允许初始 0 文件建隔离发布子树卷。
 */
export function planAttemptSharedAssetsPreparation(
  snapshot: AgentRuntimeSnapshot,
  job?: { type?: string | null; payload_json?: unknown },
): AttemptSharedAssetsPreparationPlan {
  const candidates = snapshot.shared_assets ?? [];
  const onDemandEnabled = canSnapshotRequestSharedAssets(snapshot, job?.type);
  const initialAssets = selectInitialDeliveredSharedAssets(snapshot, job ?? {});
  const decision = evaluateOnDemandVolumeNeed({
    candidateCount: candidates.length,
    initialFileCount: initialAssets.length,
    onDemandEnabled,
  });
  return {
    createVolume: decision.createVolume,
    candidateCount: candidates.length,
    onDemandEnabled,
    initialAssets,
    catalog: buildJobSharedAssetCatalog({
      revision: snapshot.shared_assets_revision,
      assets: initialAssets as unknown as Array<Record<string, unknown>>,
      candidateCount: candidates.length,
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
      throw error;
    }
  };
}

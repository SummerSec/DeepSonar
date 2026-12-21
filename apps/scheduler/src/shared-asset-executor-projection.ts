import { sql } from "./db.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import {
  buildSharedAssetsRuntimeArtifacts,
  executeListSharedAssetsForJob,
  type buildJobSharedAssetCatalog,
} from "./domains/shared-assets/index.js";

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
 * 复用 `buildSharedAssetsRuntimeArtifacts` 构造统一的共享资产提示词、运行时清单、初始目录与运行证据。
 * 区分「冻结候选数」与「本次初始已交付数」，不再把候选全集误报为已挂载文件；隔离作业不暴露目录提示。
 */
export function buildSharedAssetExecutorProjection(
  snapshot: AgentRuntimeSnapshot,
  job?: { type?: string | null; payload_json?: unknown },
): SharedAssetExecutorProjection {
  const runtime = buildSharedAssetsRuntimeArtifacts(snapshot, snapshot.platform_tools ?? [], job);
  return {
    candidateCount: runtime.candidateCount,
    initialDeliveredCount: runtime.initialDeliveredCount,
    canListCatalog: runtime.canListCatalog,
    onDemandRequestEnabled: runtime.canRequestAssets,
    promptHint: runtime.promptSuffix,
    manifestSection: runtime.componentManifestSharedAssets,
    workspaceCatalog: runtime.workspaceCatalog,
    runtimeEvidenceFields: runtime.runtimeEvidenceFields,
  };
}

/**
 * 复用 `executeListSharedAssetsForJob` 执行运行期 `list_shared_assets`：
 * 1. 隔离作业一律 403 拒绝；
 * 2. 结合实时数据库权限与本 Attempt `job_attempt_effects` 已确认交付记录筛选、排序、分页；
 * 3. 仅已确认交付条目携带 `read_path` / `mount_path`，并明确区分 `candidate_count` 与 `delivered_count`。
 */
export async function handleListSharedAssetsOperation(input: {
  db?: typeof sql;
  jobId: string;
  jobType?: string | null;
  attemptId: string | null;
  projectId: string;
  findingIds?: readonly string[];
  snapshot: AgentRuntimeSnapshot;
  rawInput: unknown;
}): Promise<Record<string, unknown>> {
  const candidates = input.snapshot.shared_assets ?? [];
  const derivedFindingIds = input.findingIds?.length
    ? [...input.findingIds]
    : [...new Set(
        candidates
          .filter((item) => item.scope === "finding" && typeof item.finding_id === "string" && item.finding_id)
          .map((item) => item.finding_id as string),
      )];
  const filterInput = input.rawInput && typeof input.rawInput === "object" && !Array.isArray(input.rawInput)
    ? input.rawInput as Record<string, unknown>
    : {};
  return (await executeListSharedAssetsForJob(input.db ?? sql, {
    jobId: input.jobId,
    jobType: input.jobType,
    attemptId: input.attemptId,
    projectId: input.projectId,
    findingIds: derivedFindingIds,
    snapshot: input.snapshot,
    rawInput: filterInput,
  })) as unknown as Record<string, unknown>;
}

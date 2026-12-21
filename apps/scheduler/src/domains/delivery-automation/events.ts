/**
 * Durable event outbox emitters for project delivery automation (#1689).
 * Written inside the originating PostgreSQL transaction (protected by SAVEPOINT)
 * so domain state changes and event visibility commit atomically, then trigger
 * pg_notify('deepsonar_automation') via database trigger.
 */

import type { sql } from "../../db.js";

type SqlLike = typeof sql;

async function withSavepoint(tx: SqlLike, fn: (sp: SqlLike) => Promise<void>): Promise<void> {
  const txWithSavepoint = tx as SqlLike & {
    savepoint?: (cb: (sp: unknown) => Promise<void>) => Promise<void>;
  };
  if (typeof txWithSavepoint.savepoint === "function") {
    await txWithSavepoint.savepoint(async (spRaw) => fn(spRaw as unknown as SqlLike));
    return;
  }
  await fn(tx);
}

function extractDeliveryMeta(targetJson: unknown): {
  deliveryBatch: string | null;
  objectKey: string | null;
  targetAssetId: string | null;
  targetVersion: string | null;
  checkItemKey: string | null;
} {
  if (!targetJson || typeof targetJson !== "object" || Array.isArray(targetJson)) {
    return { deliveryBatch: null, objectKey: null, targetAssetId: null, targetVersion: null, checkItemKey: null };
  }
  const target = targetJson as Record<string, unknown>;
  const contract = target.task_contract;
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    return { deliveryBatch: null, objectKey: null, targetAssetId: null, targetVersion: null, checkItemKey: null };
  }
  const delivery = (contract as Record<string, unknown>).delivery;
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) {
    return { deliveryBatch: null, objectKey: null, targetAssetId: null, targetVersion: null, checkItemKey: null };
  }
  const d = delivery as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
  return {
    deliveryBatch: str(d.delivery_batch),
    objectKey: str(d.object_key),
    targetAssetId: str(d.target_asset_id)?.toLowerCase() ?? null,
    targetVersion: str(d.target_version),
    checkItemKey: str(d.check_item_key),
  };
}

export async function emitSharedAssetVersionPublishedInTx(
  tx: SqlLike,
  input: {
    projectId: string | null | undefined;
    assetId: string;
    logicalKey: string;
    version: number;
    origin: string;
    actor: string;
    jobId?: string | null;
  },
): Promise<void> {
  if (!input.projectId) return;
  const eventKey = `shared_asset.version_published:${input.assetId}:v${input.version}`;
  try {
    await withSavepoint(tx, async (sp) => {
      let sourceCanvasId: string | null = null;
      if (input.jobId) {
        const [jobRow] = await sp`SELECT canvas_id FROM jobs WHERE id = ${input.jobId}`;
        sourceCanvasId = (jobRow?.canvas_id as string | null) ?? null;
      }
      await sp`
        INSERT INTO project_automation_events (
          project_id, event_type, event_key, object_key, target_asset_id, target_version,
          source_canvas_id, source_job_id, payload_json
        ) VALUES (
          ${input.projectId!},
          'shared_asset.version_published',
          ${eventKey},
          ${input.logicalKey},
          ${input.assetId}::uuid,
          ${`v${input.version}`},
          ${sourceCanvasId},
          ${input.jobId ?? null},
          ${sp.json({
            asset_id: input.assetId,
            logical_key: input.logicalKey,
            version: input.version,
            origin: input.origin,
            actor: input.actor,
          } as never)}
        )
        ON CONFLICT (project_id, event_key) DO NOTHING`;
    });
  } catch (error) {
    console.error("[delivery-automation] 写入共享资产版本发布事件失败", error);
  }
}

export async function emitProjectTaskStateEventInTx(
  tx: SqlLike,
  input: {
    projectId: string;
    canvasId: string;
    jobId: string;
    eventType: "project_task.converged" | "project_task.blocked";
    reason?: string | null;
    targetJson?: unknown;
  },
): Promise<void> {
  const delivery = extractDeliveryMeta(input.targetJson);
  const eventKey = `${input.eventType}:${input.canvasId}:${input.jobId}`;
  try {
    await withSavepoint(tx, async (sp) => {
      await sp`
        INSERT INTO project_automation_events (
          project_id, event_type, event_key, object_key, target_asset_id, target_version,
          source_canvas_id, source_job_id, payload_json
        ) VALUES (
          ${input.projectId},
          ${input.eventType},
          ${eventKey},
          ${delivery.objectKey},
          ${delivery.targetAssetId},
          ${delivery.targetVersion},
          ${input.canvasId},
          ${input.jobId},
          ${sp.json({
            canvas_id: input.canvasId,
            job_id: input.jobId,
            reason: input.reason ?? null,
            delivery_batch: delivery.deliveryBatch,
            check_item_key: delivery.checkItemKey,
          } as never)}
        )
        ON CONFLICT (project_id, event_key) DO NOTHING`;
    });
  } catch (error) {
    console.error("[delivery-automation] 写入任务状态变更事件失败", error);
  }
}

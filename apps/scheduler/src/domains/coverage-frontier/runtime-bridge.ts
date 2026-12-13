/**
 * #1579 受治理 Agent Control API 桥接：
 * - `upsert_coverage_items`：写入/迁移当前 Job 所属 Canvas 的覆盖前沿条目；
 * - `list_coverage_frontier`：只读分页查询当前 Canvas 的覆盖前沿与五态统计。
 */
import {
  ListCoverageFrontierPayload,
  UpsertCoverageItemsPayload,
} from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { ControlInputError } from "../../control-input.js";
import { listCoverageFrontier, upsertCoverageItemsTx } from "./store.js";

export async function executeAgentUpsertCoverageItems(input: {
  jobId: string;
  attemptId?: string | null;
  projectId: string;
  canvasId: string | null;
  eventId?: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  if (!input.canvasId) {
    throw new ControlInputError("invalid_payload", "当前 Job 未绑定 Canvas，不能写入覆盖前沿。", "canvas_id");
  }
  const parsed = UpsertCoverageItemsPayload.safeParse(input.rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      "invalid_payload",
      `upsert_coverage_items 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || "items",
    );
  }
  const result = await sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    return upsertCoverageItemsTx(tx, {
      projectId: input.projectId,
      canvasId: input.canvasId!,
      jobId: input.jobId,
      attemptId: input.attemptId ?? null,
      eventId: input.eventId ?? null,
      items: parsed.data.items,
    });
  });
  return {
    items: result.items,
    summary: result.summary,
  };
}

export async function executeAgentListCoverageFrontier(input: {
  canvasId: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  if (!input.canvasId) {
    throw new ControlInputError("invalid_payload", "当前 Job 未绑定 Canvas，不能读取覆盖前沿。", "canvas_id");
  }
  const parsed = ListCoverageFrontierPayload.safeParse(input.rawPayload ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      "invalid_payload",
      `list_coverage_frontier 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || undefined,
    );
  }
  const page = await listCoverageFrontier(sql, {
    canvasId: input.canvasId,
    status: parsed.data.status,
    surfaceKind: parsed.data.surface_kind,
    limit: parsed.data.limit,
    offset: parsed.data.offset,
  });
  return page;
}

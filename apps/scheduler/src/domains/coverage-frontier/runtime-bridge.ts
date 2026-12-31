/**
 * #1579 / #1849 P2-2 受治理 Agent Control API 桥接：
 * - `upsert_coverage_items`：写入/迁移当前 Job 所属 Canvas 的覆盖前沿条目；
 * - `list_coverage_frontier`：只读分页查询当前 Canvas 或（非盲审）Project 级覆盖前沿与跨画布去重提示。
 */
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import {
  ListCoverageFrontierPayload,
  UpsertCoverageItemsPayload,
} from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { ControlInputError } from "../../control-input.js";
import {
  listCoverageFrontier,
  listProjectCoverageFrontier,
  upsertCoverageItemsTx,
  type CoverageDb,
  type ProjectCoverageFrontierResult,
} from "./store.js";

/** 判定当前 Job 是否处于独立盲审作用域（禁止跨画布/项目级覆盖前沿读取）。 */
export function isBlindCoverageScope(input: {
  jobType?: string | null;
  graphScope?: string | null;
  roleName?: string | null;
  isolationMode?: string | null;
}): boolean {
  return (
    input.jobType === "verify_finding" ||
    input.jobType === "verify" ||
    input.jobType === "review" ||
    input.graphScope === "verify" ||
    input.roleName === "verify" ||
    input.roleName === "review" ||
    input.isolationMode === "independent_review"
  );
}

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
  projectId?: string | null;
  jobType?: string | null;
  graphScope?: string | null;
  roleName?: string | null;
  isolationMode?: string | null;
  rawPayload: unknown;
  db?: CoverageDb;
}): Promise<Record<string, unknown>> {
  const parsed = ListCoverageFrontierPayload.safeParse(input.rawPayload ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const fieldPath = issue?.path.join(".") || undefined;
    throw new ControlInputError(
      "invalid_payload",
      `list_coverage_frontier 参数不合法${fieldPath ? `（${fieldPath}）` : ""}：${issue?.message ?? "invalid payload"}`,
      fieldPath,
    );
  }
  const db = input.db ?? sql;
  if (parsed.data.scope === "project") {
    if (isBlindCoverageScope(input)) {
      throw new PlatformRuntimeHandlerError(
        "OPERATION_REJECTED",
        "verify blind scope does not permit project coverage frontier lookup",
        {
          statusCode: 422,
          errorCode: "invalid_payload",
          retryable: false,
          path: "scope",
        },
      );
    }
    if (!input.projectId) {
      throw new ControlInputError("invalid_payload", "当前 Job 未绑定 Project，不能读取项目级覆盖前沿。", "project_id");
    }
    const page: ProjectCoverageFrontierResult = await listProjectCoverageFrontier(db, input.projectId, {
      status: parsed.data.status,
      surface_kind: parsed.data.surface_kind,
      q: parsed.data.q,
      limit: parsed.data.limit,
      offset: parsed.data.offset,
    });
    return {
      scope: "project",
      project_id: input.projectId,
      ...page,
    };
  }
  if (!input.canvasId) {
    throw new ControlInputError("invalid_payload", "当前 Job 未绑定 Canvas，不能读取覆盖前沿。", "canvas_id");
  }
  const page = await listCoverageFrontier(db, {
    canvasId: input.canvasId,
    status: parsed.data.status,
    surfaceKind: parsed.data.surface_kind,
    limit: parsed.data.limit,
    offset: parsed.data.offset,
  });
  return page;
}

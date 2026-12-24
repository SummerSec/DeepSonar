/**
 * #1579 受治理 Agent Control API 桥接：
 * - `upsert_coverage_items`：写入/迁移当前 Job 所属 Canvas 的覆盖前沿条目；
 * - `list_coverage_frontier`：只读分页查询当前 Canvas 或项目级跨画布（`scope: "project"`）的覆盖前沿与统计。
 */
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
} from "./store.js";

const BLIND_PROJECT_COVERAGE_ROLES = new Set([
  "verify",
  "verify_finding",
  "review",
  "independent_review",
  "report",
  "goal_dispatcher",
]);

const BLIND_PROJECT_COVERAGE_ISOLATION_MODES = new Set([
  "independent_review",
  "report",
  "system_asset_free",
]);

function isBlindProjectCoverageCaller(input: {
  roleKind?: string | null;
  roleName?: string | null;
  graphScope?: string | null;
  sharedAssetsIsolationMode?: string | null;
}): boolean {
  if (input.graphScope === "verify" || input.graphScope === "report") return true;
  if (input.roleKind === "system") return true;
  const isolationMode = input.sharedAssetsIsolationMode?.trim().toLowerCase() ?? "";
  if (BLIND_PROJECT_COVERAGE_ISOLATION_MODES.has(isolationMode)) return true;
  const roleName = input.roleName?.trim().toLowerCase() ?? "";
  return BLIND_PROJECT_COVERAGE_ROLES.has(roleName);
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
  projectId?: string | null;
  canvasId: string | null;
  roleKind?: string | null;
  roleName?: string | null;
  graphScope?: string | null;
  sharedAssetsIsolationMode?: string | null;
  rawPayload: unknown;
  db?: CoverageDb;
}): Promise<Record<string, unknown>> {
  const parsed = ListCoverageFrontierPayload.safeParse(input.rawPayload ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      "invalid_payload",
      `list_coverage_frontier 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || undefined,
    );
  }
  const db = input.db ?? sql;
  const scope = parsed.data.scope ?? "canvas";
  if (scope === "project") {
    if (isBlindProjectCoverageCaller(input)) {
      throw new ControlInputError(
        "invalid_payload",
        "独立验证、报告或系统盲审角色禁止跨画布查询项目级覆盖前沿（scope=project）。",
        "scope",
      );
    }
    if (!input.projectId) {
      throw new ControlInputError("invalid_payload", "当前 Job 缺少绑定的项目上下文，不能查询项目级覆盖前沿。", "project_id");
    }
    return listProjectCoverageFrontier(db, {
      projectId: input.projectId,
      excludeCanvasId: input.canvasId,
      status: parsed.data.status,
      surfaceKind: parsed.data.surface_kind,
      limit: parsed.data.limit,
      offset: parsed.data.offset,
    });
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
  return {
    scope: "canvas",
    ...page,
  };
}

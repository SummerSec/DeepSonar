import { z } from "zod";

const nonEmptyText = (max: number) => z.string().min(1).max(max).regex(/\S/u);

/** 覆盖前沿暴露面分类（#1579 定列骨架）。 */
export const CoverageSurfaceKind = z.enum([
  "endpoint",
  "module",
  "boundary",
  "role_matrix",
  "asset",
  "other",
]);
export type CoverageSurfaceKind = z.infer<typeof CoverageSurfaceKind>;

/** 覆盖前沿单条状态机。 */
export const CoverageItemStatus = z.enum([
  "untested",
  "in_progress",
  "tested",
  "blocked",
  "ruled_out",
]);
export type CoverageItemStatus = z.infer<typeof CoverageItemStatus>;

/** 覆盖前沿规范唯一键：单行无控制字符，最大 256 字符。 */
export const CoverageItemKey = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u)
  .refine((value) => value.trim().length > 0, "item_key 不能为空白");

export const COVERAGE_UPSERT_MAX_ITEMS = 50;
export const COVERAGE_LIST_MAX_LIMIT = 100;
export const COVERAGE_PROJECT_LIST_MAX_LIMIT = 200;

/** 覆盖前沿查询作用域（默认 canvas；project 仅限非盲审只读查询）。 */
export const CoverageQueryScope = z.enum(["canvas", "project"]);
export type CoverageQueryScope = z.infer<typeof CoverageQueryScope>;

/** 负向/受阻观察的结构化前提边界，避免压缩后误导后续 Worker 跳过未测维度（#1579）。 */
export const FactPreconditions = z
  .object({
    identity: nonEmptyText(200).optional(),
    role: nonEmptyText(120).optional(),
    environment: nonEmptyText(400).optional(),
    request_context: nonEmptyText(800).optional(),
    blocking_reason: nonEmptyText(400).optional(),
    untested_dimensions: z.array(nonEmptyText(200)).max(16).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasAny =
      value.identity !== undefined ||
      value.role !== undefined ||
      value.environment !== undefined ||
      value.request_context !== undefined ||
      value.blocking_reason !== undefined ||
      value.untested_dimensions.length > 0;
    if (!hasAny) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "preconditions 至少须声明一项身份、角色、环境、请求上下文、阻塞原因或未测维度",
      });
    }
  });
export type FactPreconditions = z.infer<typeof FactPreconditions>;

/** 单条覆盖前沿条目写入提案。 */
export const CoverageItemUpsertInput = z
  .object({
    item_key: CoverageItemKey,
    surface_kind: CoverageSurfaceKind,
    title: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\p{Cc}]+$/u)
      .optional(),
    status: CoverageItemStatus.default("untested"),
    evidence_fact_id: z.string().uuid().nullable().optional(),
    details: z.record(z.string().min(1).max(64), z.unknown()).optional(),
  })
  .strict();
export type CoverageItemUpsertInput = z.infer<typeof CoverageItemUpsertInput>;

/** Control API `upsert_coverage_items` 负载（禁止自带 canvas_id / project_id）。 */
export const UpsertCoverageItemsPayload = z
  .object({
    items: z.array(CoverageItemUpsertInput).min(1).max(COVERAGE_UPSERT_MAX_ITEMS),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      const normalized = item.item_key.trim();
      if (seen.has(normalized)) {
        ctx.addIssue({
          code: "custom",
          path: ["items", index, "item_key"],
          message: `同批次内存在重复的 item_key: ${normalized}`,
        });
      }
      seen.add(normalized);
    }
  });
export type UpsertCoverageItemsPayload = z.infer<typeof UpsertCoverageItemsPayload>;

/** Control API `list_coverage_frontier` 只读查询负载（禁止自带 canvas_id / project_id）。 */
export const ListCoverageFrontierPayload = z
  .object({
    scope: CoverageQueryScope.optional(),
    status: CoverageItemStatus.optional(),
    surface_kind: CoverageSurfaceKind.optional(),
    q: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(COVERAGE_PROJECT_LIST_MAX_LIMIT).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const scope = value.scope ?? "canvas";
    if (scope !== "project" && value.limit !== undefined && value.limit > COVERAGE_LIST_MAX_LIMIT) {
      ctx.addIssue({
        code: "custom",
        path: ["limit"],
        message: `scope="canvas" 时 limit 不能超过 ${COVERAGE_LIST_MAX_LIMIT}`,
      });
    }
    if (scope !== "project" && value.q !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["q"],
        message: `q 仅在 scope="project" 时支持`,
      });
    }
  });
export type ListCoverageFrontierPayload = z.infer<typeof ListCoverageFrontierPayload>;

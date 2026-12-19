import { z } from "zod";

/** 复合 Finding 引用来源发现的条数上下限（与 compose 种子上限保持一致）。 */
export const DERIVED_FROM_FINDING_IDS_MIN = 1;
export const DERIVED_FROM_FINDING_IDS_MAX = 8;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 复合 Finding 显式关联的来源 Finding UUID 列表（1–8 个去重 UUID，拒绝空数组与重复项）。
 * 独立存放于本模块，降低共享入口合并冲突面。
 */
export const DerivedFromFindingIds = z
  .array(z.string().uuid())
  .min(DERIVED_FROM_FINDING_IDS_MIN, `derived_from_finding_ids 至少包含 ${DERIVED_FROM_FINDING_IDS_MIN} 条来源 Finding UUID`)
  .max(DERIVED_FROM_FINDING_IDS_MAX, `derived_from_finding_ids 最多包含 ${DERIVED_FROM_FINDING_IDS_MAX} 条来源 Finding UUID`)
  .superRefine((ids, ctx) => {
    const seen = new Set<string>();
    for (const [index, rawId] of ids.entries()) {
      const normalized = rawId.toLowerCase();
      if (seen.has(normalized)) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: "derived_from_finding_ids 不允许重复 UUID",
          params: {
            kind: "duplicate_derived_from_finding_id",
            min: DERIVED_FROM_FINDING_IDS_MIN,
            max: DERIVED_FROM_FINDING_IDS_MAX,
          },
        });
        return;
      }
      seen.add(normalized);
    }
  });
export type DerivedFromFindingIds = z.infer<typeof DerivedFromFindingIds>;

/** 规范化来源 Finding UUID 列表（小写、保序去重），忽略非 UUID 脏值（仅用于只读回放/存储规范化）。 */
export function normalizeDerivedFromFindingIds(ids: readonly unknown[] | undefined | null): string[] {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of ids) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!UUID_PATTERN.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

/** GET /findings/:id 返回的只读来源 Finding 摘要（同项目作用域，不含跨项目或敏感正文）。 */
export const DerivedFromFindingSummary = z
  .object({
    id: z.string().uuid(),
    title: z.string(),
    severity: z.string().nullable(),
    verify_status: z.string(),
    disposition: z.string(),
    canvas_id: z.string().nullable(),
  })
  .strict();
export type DerivedFromFindingSummary = z.infer<typeof DerivedFromFindingSummary>;

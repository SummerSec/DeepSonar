import { z } from "zod";

const nonEmptyText = (max: number) => z.string().min(1).max(max).regex(/\S/u);

/** DeepSonar-Vulnology 证据载荷有界上限（防深层嵌套、大对象与提示词膨胀）。 */
export const VULNOLOGY_EVIDENCE_MAX_KEYS = 64;
export const VULNOLOGY_EVIDENCE_MAX_DEPTH = 4;
export const VULNOLOGY_EVIDENCE_MAX_ARRAY_ITEMS = 64;
export const VULNOLOGY_EVIDENCE_MAX_STRING_CHARS = 2000;
export const VULNOLOGY_EVIDENCE_MAX_NODES = 256;
export const VULNOLOGY_EVIDENCE_MAX_BYTES = 16 * 1024;

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function validateEvidenceValue(
  value: unknown,
  path: Array<string | number>,
  depth: number,
  state: { nodes: number; limitHit: boolean },
  ctx: z.RefinementCtx,
): void {
  if (state.limitHit) return;
  state.nodes += 1;
  if (state.nodes > VULNOLOGY_EVIDENCE_MAX_NODES) {
    state.limitHit = true;
    ctx.addIssue({
      code: "custom",
      path,
      message: `vulnology.evidence 节点总数超过上限 ${VULNOLOGY_EVIDENCE_MAX_NODES}`,
    });
    return;
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      ctx.addIssue({
        code: "custom",
        path,
        message: "vulnology.evidence 中的数值必须为有限实数",
      });
    }
    return;
  }
  if (typeof value === "string") {
    if (value.length > VULNOLOGY_EVIDENCE_MAX_STRING_CHARS) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `vulnology.evidence 字符串长度超过上限 ${VULNOLOGY_EVIDENCE_MAX_STRING_CHARS}`,
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    if (depth >= VULNOLOGY_EVIDENCE_MAX_DEPTH) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `vulnology.evidence 嵌套深度超过上限 ${VULNOLOGY_EVIDENCE_MAX_DEPTH}`,
      });
      return;
    }
    if (value.length > VULNOLOGY_EVIDENCE_MAX_ARRAY_ITEMS) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `vulnology.evidence 数组元素数超过上限 ${VULNOLOGY_EVIDENCE_MAX_ARRAY_ITEMS}`,
      });
      return;
    }
    for (let i = 0; i < value.length; i += 1) {
      validateEvidenceValue(value[i], [...path, i], depth + 1, state, ctx);
    }
    return;
  }
  if (typeof value === "object") {
    if (depth >= VULNOLOGY_EVIDENCE_MAX_DEPTH) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `vulnology.evidence 嵌套深度超过上限 ${VULNOLOGY_EVIDENCE_MAX_DEPTH}`,
      });
      return;
    }
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > VULNOLOGY_EVIDENCE_MAX_KEYS) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `vulnology.evidence 对象键数超过上限 ${VULNOLOGY_EVIDENCE_MAX_KEYS}`,
      });
      return;
    }
    for (const [key, nested] of entries) {
      if (key.length === 0 || key.length > 128) {
        ctx.addIssue({
          code: "custom",
          path: [...path, key],
          message: "vulnology.evidence 对象键长度必须为 1–128",
        });
        continue;
      }
      validateEvidenceValue(nested, [...path, key], depth + 1, state, ctx);
    }
    return;
  }
  ctx.addIssue({
    code: "custom",
    path,
    message: "vulnology.evidence 仅允许 JSON 标量、数组或对象值",
  });
}

/**
 * DeepSonar-Vulnology 源码区间锚定（#1553 / #1581）。
 * 仅允许安全相对路径与 64 位十六进制 SHA-256，防止绝对路径或目录穿越。
 */
export const VulnologySourceBinding = z
  .object({
    path: z
      .string()
      .min(1)
      .max(1000)
      .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\p{Cc}]+$/u, "sources[].path 必须为不含控制字符和路径穿越的相对路径")
      .refine((value) => value.trim().length > 0, "sources[].path 不能为空白"),
    sha256: z.string().regex(/^[0-9a-f]{64}$/iu, "sources[].sha256 必须为 64 位十六进制 SHA-256"),
    start_byte: z.number().int().min(0).max(1_000_000_000).optional(),
    end_byte: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.start_byte !== undefined &&
      value.end_byte !== undefined &&
      value.end_byte < value.start_byte
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["end_byte"],
        message: "sources[].end_byte 必须大于或等于 start_byte",
      });
    }
  });
export type VulnologySourceBinding = z.infer<typeof VulnologySourceBinding>;

/**
 * Control API 显式提交的 DeepSonar-Vulnology Lean 4 形式化验证请求块。
 * 供 `emit_fact.verification.vulnology` 与 `emit_finding.vulnology` 共用；
 * 仅接受有界结构化证据，绝不由调度器伪造布尔前提。
 */
export const VulnologyEvidenceRequest = z
  .object({
    rule: nonEmptyText(200).optional(),
    cwe: nonEmptyText(64).optional(),
    expect: z.enum(["vulnerable", "safe"]).optional(),
    sources: z.array(VulnologySourceBinding).max(32).optional(),
    evidence: z.record(z.string().min(1).max(128), z.unknown()),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.rule && !value.cwe) {
      ctx.addIssue({
        code: "custom",
        path: ["rule"],
        message: "vulnology 至少须提供 rule 或 cwe 之一",
      });
    }
    const entries = Object.entries(value.evidence);
    if (entries.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence"],
        message: "vulnology.evidence 不能为空对象，须填写已核实证据前提",
      });
      return;
    }
    if (entries.length > VULNOLOGY_EVIDENCE_MAX_KEYS) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence"],
        message: `vulnology.evidence 顶层键数超过上限 ${VULNOLOGY_EVIDENCE_MAX_KEYS}`,
      });
      return;
    }
    const state = { nodes: 1, limitHit: false };
    for (const [key, nested] of entries) {
      validateEvidenceValue(nested, ["evidence", key], 1, state, ctx);
    }
    if (!state.limitHit) {
      try {
        const serialized = JSON.stringify(value.evidence);
        if (!serialized || utf8Bytes(serialized) > VULNOLOGY_EVIDENCE_MAX_BYTES) {
          ctx.addIssue({
            code: "custom",
            path: ["evidence"],
            message: `vulnology.evidence 序列化体积超过上限 ${VULNOLOGY_EVIDENCE_MAX_BYTES} 字节`,
          });
        }
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["evidence"],
          message: "vulnology.evidence 必须为可序列化的有界 JSON 对象",
        });
      }
    }
  });
export type VulnologyEvidenceRequest = z.infer<typeof VulnologyEvidenceRequest>;

/** 管理员记录 Vulnology 形式化验证复核备注的显式请求体（#1809）。必填具体原因与当前对象修订版，仅写不可变审计与复核备注，绝不解除或绕过自动形式化/完整性门禁，也不改写 formal_verified。 */
export const VulnologyOverrideBody = z
  .object({
    reason: nonEmptyText(2000),
    subject_revision: nonEmptyText(128),
  })
  .strict();
export type VulnologyOverrideBody = z.infer<typeof VulnologyOverrideBody>;

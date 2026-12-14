import { z } from "zod";

const nonEmptyText = (max: number) => z.string().min(1).max(max).regex(/\S/u);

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
 * 仅接受显式结构化证据，绝不由调度器伪造布尔前提。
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
    if (Object.keys(value.evidence).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence"],
        message: "vulnology.evidence 不能为空对象，须填写已核实证据前提",
      });
    }
  });
export type VulnologyEvidenceRequest = z.infer<typeof VulnologyEvidenceRequest>;

import {
  getBuiltinRoleInstructions,
  normalizeInstructionText,
  sha256InstructionText,
} from "./builtin-instructions.js";

export type InstructionsMode = "append" | "replace";
export type BuiltinBaselineStatus = "current" | "updated" | "unacknowledged";

export interface RoleInstructionLayer {
  instructions_mode?: string | null;
  instructions_markdown?: string | null;
}

export function parseInstructionsMode(value: unknown): InstructionsMode {
  return value === "replace" ? "replace" : "append";
}

function normalizeOrNull(value: string | null | undefined): string | null {
  const normalized = normalizeInstructionText(value);
  return normalized.length > 0 ? normalized : null;
}

/**
 * 判断该层是否存在用户自定义提示词：
 * - replace 模式恒视为自定义；
 * - append 模式仅当附加正文非空时视为自定义。
 */
export function hasCustomInstructions(
  mode: InstructionsMode,
  markdown: string | null | undefined,
): boolean {
  if (mode === "replace") return true;
  return normalizeInstructionText(markdown).length > 0;
}

/**
 * 解析内置基线确认状态：
 * - 非内置角色、无平台基线或未自定义（append 且附加层为空）："current"（零打扰）；
 * - 存在用户自定义但缺少已确认 SHA-256："unacknowledged"（历史基线未确认，绝不断言已更新）；
 * - 存在用户自定义且已知已确认 SHA-256 与当前基线不同："updated"；
 * - 否则："current"。
 */
export function resolveBuiltinBaselineStatus(input: {
  isBuiltin: boolean;
  roleName: string;
  instructionsMode: InstructionsMode;
  instructionsMarkdown: string | null | undefined;
  acknowledgedBuiltinSha256: string | null | undefined;
}): BuiltinBaselineStatus {
  const builtin = getBuiltinRoleInstructions(input.roleName, input.isBuiltin);
  if (!builtin) return "current";
  if (!hasCustomInstructions(input.instructionsMode, input.instructionsMarkdown)) {
    return "current";
  }
  const ackSha = typeof input.acknowledgedBuiltinSha256 === "string"
    ? input.acknowledgedBuiltinSha256.trim()
    : "";
  if (!ackSha) return "unacknowledged";
  return ackSha !== builtin.sha256 ? "updated" : "current";
}

/**
 * 是否确已发生「内置基线有更新」：仅在存在已知历史确认 SHA 且与当前基线不同时返回 true；
 * 缺少确认记录（NULL）归入 "unacknowledged"，不得误报为已更新。
 */
export function hasBuiltinInstructionsUpdate(input: {
  isBuiltin: boolean;
  roleName: string;
  instructionsMode: InstructionsMode;
  instructionsMarkdown: string | null | undefined;
  acknowledgedBuiltinSha256: string | null | undefined;
}): boolean {
  return resolveBuiltinBaselineStatus(input) === "updated";
}

/**
 * fail-closed 校验导入包中的 acknowledged_builtin_sha256 与 acknowledged_builtin_markdown：
 * 要么两者均为空，要么两者同时为字符串且 SHA-256 精确匹配归一化后的正文摘要。
 */
export function validateImportedAcknowledgedBuiltin(
  roleName: string,
  sha256: unknown,
  markdown: unknown,
): { sha256: string | null; markdown: string | null } {
  const shaAbsent = sha256 === null || sha256 === undefined;
  const mdAbsent = markdown === null || markdown === undefined;
  if (shaAbsent && mdAbsent) {
    return { sha256: null, markdown: null };
  }
  if (shaAbsent || mdAbsent) {
    throw new Error(`RoleConfig ${roleName} 的 acknowledged_builtin_sha256 与 acknowledged_builtin_markdown 必须同时存在或同时为空`);
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) {
    throw new Error(`RoleConfig ${roleName} 的 acknowledged_builtin_sha256 必须是 64 位小写十六进制 SHA-256`);
  }
  if (typeof markdown !== "string") {
    throw new Error(`RoleConfig ${roleName} 的 acknowledged_builtin_markdown 必须是字符串`);
  }
  const actual = sha256InstructionText(markdown);
  if (actual !== sha256) {
    throw new Error(`RoleConfig ${roleName} 的 acknowledged_builtin_sha256 与 acknowledged_builtin_markdown 摘要不一致`);
  }
  return { sha256, markdown };
}

/** 将单层配置（全局或项目）叠加在基准正文之上。 */
export function composeLayerInstructions(
  base: string | null,
  layer: RoleInstructionLayer | null | undefined,
): string | null {
  const normalizedBase = normalizeOrNull(base);
  if (!layer) return normalizedBase;
  const mode = parseInstructionsMode(layer.instructions_mode);
  const custom = normalizeOrNull(layer.instructions_markdown);
  if (mode === "replace") {
    return custom;
  }
  if (!custom) return normalizedBase;
  if (!normalizedBase) return custom;
  return `${normalizedBase}\n\n${custom}`;
}

export interface ResolvedRoleInstructions {
  builtinMarkdown: string | null;
  builtinSha256: string | null;
  globalEffective: string | null;
  effective: string | null;
}

/**
 * 按「项目 > 全局 > 平台内置基线」解析角色最终生效指令。
 * 非内置角色（isBuiltin = false）无平台基线，仅组合全局与项目用户层。
 */
export function resolveRoleEffectiveInstructions(input: {
  roleName: string;
  isBuiltin: boolean;
  globalConfig?: RoleInstructionLayer | null;
  projectConfig?: RoleInstructionLayer | null;
}): ResolvedRoleInstructions {
  const builtin = getBuiltinRoleInstructions(input.roleName, input.isBuiltin);
  const builtinMarkdown = builtin?.markdown ?? null;
  const builtinSha256 = builtin?.sha256 ?? null;
  const globalEffective = composeLayerInstructions(builtinMarkdown, input.globalConfig);
  const effective = composeLayerInstructions(globalEffective, input.projectConfig);
  return {
    builtinMarkdown,
    builtinSha256,
    globalEffective,
    effective,
  };
}

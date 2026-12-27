import {
  getBuiltinRoleInstructions,
  normalizeInstructionText,
} from "./builtin-instructions.js";

export type InstructionsMode = "append" | "replace";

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
 * 是否需要向管理员提示「内置基线有更新」：
 * - 非内置角色或无平台基线：恒为 false；
 * - append 且附加层为空（未自定义）：恒为 false（零打扰）；
 * - 存在用户自定义且最近确认的内置 SHA-256 与当前基线不同：true。
 */
export function hasBuiltinInstructionsUpdate(input: {
  isBuiltin: boolean;
  roleName: string;
  instructionsMode: InstructionsMode;
  instructionsMarkdown: string | null | undefined;
  acknowledgedBuiltinSha256: string | null | undefined;
}): boolean {
  const builtin = getBuiltinRoleInstructions(input.roleName, input.isBuiltin);
  if (!builtin) return false;
  if (!hasCustomInstructions(input.instructionsMode, input.instructionsMarkdown)) {
    return false;
  }
  return (input.acknowledgedBuiltinSha256 ?? null) !== builtin.sha256;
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

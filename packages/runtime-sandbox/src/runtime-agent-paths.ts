import path from "node:path";

// 仅类型依赖：运行时不引用 runtime-agent.js，避免循环加载。
import type { RealAgentSpec } from "./runtime-agent.js";

/**
 * #1345 之后 runtime-agent.ts 越过 2000 行硬上限（ratchet 只允许拆分，不允许抬上限），
 * 这里承接「组件/技能落盘路径」这一组纯计算：只做规范化、去重与路径推导，不碰沙箱 IO。
 */

export const RUNTIME_DIR = "/workspace/.deepsonar";
export const RUNTIME_HOME = "/workspace/.deepsonar-home";
export const CLAUDE_DIR = `${RUNTIME_HOME}/.claude`;

export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function safeComponentName(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`拒绝 ${label}：名称不能为空`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`拒绝 ${label}：名称含 NUL/control 字符`);
  }
  const slashed = value.replaceAll("\\", "/");
  if (
    slashed.startsWith("/") ||
    path.posix.isAbsolute(slashed) ||
    /^[A-Za-z]:/.test(slashed)
  ) {
    throw new Error(`拒绝 ${label}：名称不能是绝对路径`);
  }
  if (slashed.includes("/")) {
    throw new Error(`拒绝 ${label}：名称不能包含路径分隔符`);
  }
  if (slashed === "." || slashed === "..") {
    throw new Error(`拒绝 ${label}：名称不能是 . 或 ..`);
  }
  return slashed;
}

export function safeRelativeSkillFile(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`拒绝 ${label}：文件路径不能为空`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`拒绝 ${label}：文件路径含 NUL/control 字符`);
  }
  const slashed = value.replaceAll("\\", "/");
  if (slashed.startsWith("/") || path.posix.isAbsolute(slashed) || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`拒绝 ${label}：文件路径不能是绝对路径`);
  }
  const segments = slashed.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new Error(`拒绝 ${label}：文件路径不得包含 ..`);
  }
  if (slashed.endsWith("/")) {
    throw new Error(`拒绝 ${label}：文件路径不能指向目录`);
  }
  const normalized = path.posix.normalize(slashed);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`拒绝 ${label}：文件路径归一化后越界`);
  }
  return normalized;
}

export function strictChildPath(parent: string, child: string, label: string): string {
  const root = path.posix.resolve(parent);
  const resolved = path.posix.resolve(child);
  if (resolved === root || !resolved.startsWith(`${root}/`)) {
    throw new Error(`拒绝 ${label}：归一化后不在 ${root} 子树内`);
  }
  return resolved;
}

export function commandMaterializationPath(name: unknown): string {
  const safeName = safeComponentName(name, "command.name");
  return strictChildPath(
    `${CLAUDE_DIR}/commands`,
    path.posix.join(`${CLAUDE_DIR}/commands`, `${safeName}.md`),
    "command.name",
  );
}

export function subAgentMaterializationPath(name: unknown): string {
  const safeName = safeComponentName(name, "subAgent.name");
  return strictChildPath(
    `${CLAUDE_DIR}/agents`,
    path.posix.join(`${CLAUDE_DIR}/agents`, `${safeName}.md`),
    "subAgent.name",
  );
}

export function skillMaterializationPath(
  name: unknown,
  rel: unknown,
  provider: RealAgentSpec["provider"] = "claude-code",
): string {
  const safeName = safeComponentName(name, "embedded skill.name");
  const skillsRoot = provider === "dsh"
    ? `${RUNTIME_HOME}/.dsh/skills`
    : provider === "pi"
      ? `${RUNTIME_HOME}/.pi/agent/skills`
      : `${CLAUDE_DIR}/skills`;
  const root = strictChildPath(
    skillsRoot,
    path.posix.join(skillsRoot, safeName),
    "embedded skill.name",
  );
  const safeRel = safeRelativeSkillFile(rel, "embedded skill file");
  return strictChildPath(root, path.posix.join(root, safeRel), "embedded skill file");
}

export function materializationPaths(
  spec: Pick<RealAgentSpec, "commands" | "subAgents" | "skills"> &
    Partial<Pick<RealAgentSpec, "provider">>,
): string[] {
  const provider = spec.provider ?? "claude-code";
  const paths: string[] = [];
  for (const command of spec.commands ?? []) {
    paths.push(commandMaterializationPath(command.name));
  }
  for (const sub of spec.subAgents ?? []) {
    paths.push(subAgentMaterializationPath(sub.name));
  }
  for (const skill of spec.skills ?? []) {
    const safeName = safeComponentName(skill.name, "skill.name");
    if (!("files" in skill)) continue; // repo skill is refused at materialize (#615)
    if (!skill.files || typeof skill.files !== "object" || Array.isArray(skill.files)) {
      throw new Error(`拒绝 embedded skill ${safeName}：files 必须是对象`);
    }
    for (const rel of Object.keys(skill.files)) {
      paths.push(skillMaterializationPath(safeName, rel, provider));
    }
  }
  return paths;
}

export function duplicatePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const collisions = new Set<string>();
  for (const target of paths) {
    if (seen.has(target)) collisions.add(target);
    seen.add(target);
  }
  return [...collisions].sort();
}

/** Return duplicate normalized local component paths before any upload happens. */
export function materializationPathCollisions(
  spec: Pick<RealAgentSpec, "commands" | "subAgents" | "skills"> &
    Partial<Pick<RealAgentSpec, "provider">>,
): string[] {
  return duplicatePaths(materializationPaths(spec));
}

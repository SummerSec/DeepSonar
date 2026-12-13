/**
 * #1569：参考 yetone/magpie 的三态按源自动更新策略（default / on / off）。
 *
 * - 隔离（quarantined）或禁用（disabled）源绝不自动发布；
 * - default：官方内置目录（DeepSonar-Builtin）与官方业务仓库（DeepSonar-Skills）默认开启自动更新，其他自定义 Git 模块源保持「待审批候选」安全默认；
 * - on：受信任且启用的源在启动、周期或手动同步时自动校验并发布新不可变 CAS 快照，纳入上游新增模块；
 * - off：跳过后台自动检查与自动发布（人工点击同步仍可检查候选）。
 */
import { isOfficialSkillSource, isOfficialSkillsRepoSource } from "./official-catalog.js";

export const SKILL_SOURCE_AUTO_UPDATE_MODES = ["default", "on", "off"] as const;
export type SkillSourceAutoUpdateMode = (typeof SKILL_SOURCE_AUTO_UPDATE_MODES)[number];

export interface SkillSourceAutoUpdateTarget {
  id?: unknown;
  repo_url?: unknown;
  branch?: unknown;
  trust_status?: unknown;
  enabled?: unknown;
  auto_update?: unknown;
}

export function normalizeSkillSourceAutoUpdate(value: unknown): SkillSourceAutoUpdateMode {
  if (value === "on" || value === "off" || value === "default") return value;
  return "default";
}

export function shouldAutoPublishSkillSourceUpdate(source: SkillSourceAutoUpdateTarget): boolean {
  if (source.enabled !== true || source.trust_status !== "trusted") return false;
  const mode = normalizeSkillSourceAutoUpdate(source.auto_update);
  if (mode === "off") return false;
  if (mode === "on") return true;
  return isOfficialSkillSource(source) || isOfficialSkillsRepoSource(source);
}

export function shouldAutoCheckSkillSource(source: SkillSourceAutoUpdateTarget): boolean {
  if (source.enabled !== true || source.trust_status !== "trusted") return false;
  return normalizeSkillSourceAutoUpdate(source.auto_update) !== "off";
}

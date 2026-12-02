import type { AuthMe } from "./api";
import { canAccessAnyScope } from "./permissions";

export const TASK_INTENT_SAVED_IDLE =
  "已更新意图；后续 Hub 读图、新派生 Job 与显式重试将使用新文案";
export const TASK_INTENT_SAVED_RUNNING =
  "已更新意图；进行中的 Job 仍按旧快照执行";

export function canEditTaskIntent(me: AuthMe | null, archived: boolean): boolean {
  return !archived && canAccessAnyScope(me, ["tasks:write"]);
}

export function taskIntentSavedMessage(hasActiveJobs: boolean): string {
  return hasActiveJobs ? TASK_INTENT_SAVED_RUNNING : TASK_INTENT_SAVED_IDLE;
}

export function taskIntentContentFromTarget(target: Record<string, unknown> | undefined): string {
  if (!target) return "";
  if (typeof target.content === "string" && target.content.trim()) return target.content;
  const intent = target.intent;
  if (intent && typeof intent === "object" && !Array.isArray(intent)) {
    const content = (intent as Record<string, unknown>).content;
    if (typeof content === "string" && content.trim()) return content;
  }
  if (typeof target.goal === "string" && target.goal.trim()) return target.goal;
  return "";
}

const INTERNAL_SCOPE_KEYS = new Set([
  "convergence",
  "effective_finding_protocol",
  "finding_protocol",
  "network_policy",
  "device_requirement",
  "task_contract",
  "schedule",
  "seed_finding_ids",
  "intent",
  "content",
  "goal",
  "title",
]);

function formatTargetEnvironment(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const software = typeof record.software === "string" ? record.software.trim() : "";
  const version = typeof record.version === "string" ? record.version.trim() : "";
  const label = [software, version].filter(Boolean).join(" ");
  return label || null;
}

function formatScalarScopeValue(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => (typeof entry === "string" ? entry.trim() : typeof entry === "number" || typeof entry === "boolean" ? String(entry) : ""))
      .filter(Boolean);
    return items.length ? items.join("、") : null;
  }
  return null;
}

/** 将 target_json 折叠为可读的任务范围条目，避免顶层预览条直接裸露嵌套 JSON。 */
export function taskScopeEntriesFromTarget(target: Record<string, unknown> | undefined): [string, string][] {
  if (!target) return [];
  const entries: [string, string][] = [];
  if (typeof target.content === "string" && target.content.trim()) {
    entries.push(["内容", target.content]);
  } else {
    const intent = target.intent;
    if (intent && typeof intent === "object" && !Array.isArray(intent)) {
      const record = intent as Record<string, unknown>;
      const content = typeof record.content === "string" ? record.content.trim() : "";
      const title = typeof record.title === "string" ? record.title.trim() : "";
      if (content) entries.push(["内容", content]);
      else if (title) entries.push(["内容", title]);
    }
    if (!entries.length && typeof target.goal === "string" && target.goal.trim()) {
      entries.push(["内容", target.goal.trim()]);
    }
  }
  if (entries.length) return entries;

  const envLabel = formatTargetEnvironment(target.target_environment) ?? formatTargetEnvironment(target.environment);
  if (envLabel) entries.push(["目标环境", envLabel]);

  for (const [key, value] of Object.entries(target)) {
    if (INTERNAL_SCOPE_KEYS.has(key) || key === "target_environment" || key === "environment") continue;
    const formatted = formatScalarScopeValue(value);
    if (formatted) entries.push([key, formatted]);
  }
  return entries;
}

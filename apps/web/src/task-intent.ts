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
  if (typeof target.goal === "string") return target.goal;
  return "";
}

/** 将 target_json 折叠为可读的任务范围条目，避免顶层预览条直接裸露嵌套 JSON。 */
export function taskScopeEntriesFromTarget(target: Record<string, unknown> | undefined): [string, unknown][] {
  if (!target) return [];
  if (typeof target.content === "string" && target.content.trim()) {
    return [["内容", target.content]];
  }
  const intent = target.intent;
  if (intent && typeof intent === "object" && !Array.isArray(intent)) {
    const record = intent as Record<string, unknown>;
    const content = typeof record.content === "string" ? record.content.trim() : "";
    const title = typeof record.title === "string" ? record.title.trim() : "";
    if (content) return [["内容", content]];
    if (title) return [["内容", title]];
  }
  return Object.entries(target).filter(
    ([k, v]) => k !== "convergence" && v !== null && v !== undefined && String(v).length > 0,
  );
}

import { PLATFORM_TOOL_META } from "../../platform-tool-groups";
import type {
  SkillObservabilityCountOrUnknown,
  SkillObservabilityFunnel,
  SkillObservabilitySkillItem,
  SkillObservabilitySummary,
  SkillOptimizationSignal,
  SkillSourceKind,
} from "../../ProjectKnowledgeApi";

export const LOW_SAMPLE_THRESHOLD = 5;

export function isLowSample(denominator: number | null | undefined): boolean {
  return denominator == null || denominator < LOW_SAMPLE_THRESHOLD;
}

export function resolveCohortStats(jobs: SkillObservabilitySummary["job_counts"]) {
  const { observed_group_jobs: total, observed_group_pulled_jobs: pulled, business_skill_pulled_jobs: allPulled } = jobs;
  if (![total, pulled, allPulled].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  if (pulled > total || pulled > allPulled) return null;

  // 服务端直接返回同一对整数的商，零分母只接受 null。
  const rate = total > 0 ? pulled / total : null;
  if (jobs.observed_group_pull_rate !== rate) return null;
  return { total, pulled, rate, outside: allPulled - pulled };
}

export function formatPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  const pct = rate * 100;
  if (pct === 0) return "0%";
  if (pct < 0.1) return `${pct.toFixed(2)}%`;
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

export function formatRate(numerator: number | null | undefined, denominator: number): string {
  if (numerator === null || numerator === undefined || denominator <= 0) return "—";
  return formatPct(numerator / denominator);
}

export function formatCountOrUnknown(value: SkillObservabilityCountOrUnknown): string {
  return value === "unknown" ? "未知" : String(value);
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const SIGNAL_META: Record<
  SkillOptimizationSignal,
  { label: string; tone: "danger" | "warn" | "insufficient" | "ok" | "muted" }
> = {
  pull_errors: { label: "拉取异常", tone: "danger" },
  unhelpful_feedback: { label: "反馈无用", tone: "warn" },
  high_drop_off: { label: "高流失", tone: "warn" },
  evidence_insufficient: { label: "证据不足", tone: "insufficient" },
  healthy: { label: "使用健康", tone: "ok" },
  unused_in_catalog: { label: "未启用", tone: "muted" },
};

export const ATTENTION_SIGNALS = new Set<SkillOptimizationSignal>([
  "pull_errors",
  "unhelpful_feedback",
  "high_drop_off",
]);

export const SOURCE_KIND_META: Record<SkillSourceKind, { label: string; className: string }> = {
  builtin: { label: "内置", className: "is-builtin" },
  external: { label: "外部", className: "is-external" },
  project: { label: "项目", className: "is-project" },
};

const EXTRA_PLATFORM_OP_LABELS: Readonly<Record<string, string>> = {
  search_skills: "关键词搜索",
  list_available_skills: "浏览目录",
  pull_skill: "拉取技能",
  record_knowledge_feedback: "记录反馈",
  search_knowledge: "检索知识",
  read_knowledge: "读取知识",
  submit_task_knowledge_suggestion: "提交沉淀建议",
  emit_progress: "汇报进度",
  emit_finding: "上报发现",
  emit_fact: "记录事实",
  emit_done: "完成任务",
  ask_human: "请求人工",
};

export function platformOpLabel(operation: string): string {
  const fromExtra = EXTRA_PLATFORM_OP_LABELS[operation];
  if (fromExtra) return fromExtra;
  const meta = (PLATFORM_TOOL_META as Record<string, { title: string } | undefined>)[operation];
  return meta?.title ?? operation;
}

export function skillDisplayName(item: SkillObservabilitySkillItem): string {
  if (item.display_name && item.display_name.trim()) return item.display_name.trim();
  const stripped = item.selector.replace(/^project(?:-skill)?:/u, "");
  const colonIdx = stripped.indexOf(":");
  if (colonIdx > 0 && colonIdx < stripped.length - 1) {
    const prefix = stripped.slice(0, colonIdx);
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(prefix)) {
      return stripped.slice(colonIdx + 1);
    }
  }
  return stripped.replace(/@\d+$/u, "");
}

export function deriveFunnel(
  summary: Pick<SkillObservabilitySummary, "funnel" | "job_counts" | "usage_counts">,
): SkillObservabilityFunnel {
  if (summary.funnel) return summary.funnel;
  return {
    authorized_jobs: summary.job_counts.authorized_jobs,
    discovered_jobs: null,
    searched_jobs: null,
    browsed_jobs: null,
    pulled_jobs: summary.job_counts.business_skill_pulled_jobs,
    feedback_jobs: summary.usage_counts.business_skill_feedback_recorded,
    adopted_jobs: summary.usage_counts.business_skill_adopted_confirmed,
    unhelpful_jobs: 0,
  };
}

export type TimeWindowKey = "7d" | "30d" | "all";

export const TIME_WINDOW_OPTIONS: ReadonlyArray<{ key: TimeWindowKey; label: string }> = [
  { key: "7d", label: "近 7 天" },
  { key: "30d", label: "近 30 天" },
  { key: "all", label: "全部" },
];

export function sinceIsoForWindow(windowKey: TimeWindowKey, nowMs = Date.now()): string | undefined {
  if (windowKey === "all") return undefined;
  const days = windowKey === "7d" ? 7 : 30;
  return new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
}

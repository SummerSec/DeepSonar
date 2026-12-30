import type { ProjectFindingsSummary } from "../../api";
import type { FindingView } from "../../finding-query-state";
import { FINDING_VERIFY_LABELS as VERIFY_LABELS } from "../../finding-verification";
import { DISPOSITION_OPTIONS } from "../../ui";

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
const DISPOSITION_LABELS = Object.fromEntries(DISPOSITION_OPTIONS.map((option) => [option.value, option.label]));

function toggleChip(current: readonly string[], value: string): string[] {
  return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

export function FindingAttentionViewTabs({
  activeView,
  summary,
  onChange,
}: {
  activeView: FindingView;
  summary: ProjectFindingsSummary | null;
  onChange: (view: FindingView) => void;
}) {
  const items: Array<{ id: FindingView; label: string; count?: number }> = [
    { id: "active", label: "活跃风险", count: summary?.project_total },
    { id: "below_threshold", label: "低于门槛的原语", count: summary?.below_threshold_count },
    { id: "excluded", label: "已驳回 / 归档 / 误报", count: summary?.excluded_or_archived_count },
  ];
  return (
    <div
      role="tablist"
      aria-label="风险展示范围"
      className="mb-3 inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-[var(--line)] bg-[var(--panel-raised)] p-1"
    >
      {items.map((item) => {
        const selected = activeView === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(item.id)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors ${
              selected
                ? "bg-[var(--panel)] text-[var(--text-strong)] shadow-sm ring-1 ring-[var(--line)]"
                : "text-[var(--text-muted)] hover:text-[var(--text)]"
            }`}
          >
            <span>{item.label}</span>
            {typeof item.count === "number" && (
              <span className="font-mono text-[10px] tabular-nums opacity-80">{item.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function ProjectRiskSummary({
  summary,
  activeView,
  severities,
  verifyStatuses,
  dispositions,
  onSeverity,
  onVerify,
  onDisposition,
}: {
  summary: ProjectFindingsSummary;
  activeView: FindingView;
  severities: readonly string[];
  verifyStatuses: readonly string[];
  dispositions: readonly string[];
  onSeverity: (values: string[]) => void;
  onVerify: (values: string[]) => void;
  onDisposition: (values: string[]) => void;
}) {
  const bucketLabel = activeView === "below_threshold"
    ? "低于门槛的原语"
    : activeView === "excluded"
      ? "已驳回 / 归档 / 误报"
      : "活跃风险";
  const bucketTotal = activeView === "below_threshold"
    ? (summary.below_threshold_count ?? summary.total)
    : activeView === "excluded"
      ? (summary.excluded_or_archived_count ?? summary.total)
      : summary.project_total;
  const explicitCrossScopeFilter = activeView === "active"
    && (severities.length > 0 || verifyStatuses.length > 0 || dispositions.length > 0);
  return (
    <section className="findings-risk-summary mb-4 rounded-2xl border border-[var(--line)] bg-[var(--panel-raised)] px-3.5 py-3 sm:px-5 sm:py-3.5" aria-label="项目风险汇总">
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">
        <span>
          {explicitCrossScopeFilter || summary.total > bucketTotal
            ? `当前匹配 ${summary.total} 条 · 默认活跃 ${bucketTotal} 条`
            : `当前筛选 ${summary.total} 条 · ${bucketLabel} ${bucketTotal} 条`}
        </span>
        {summary.min_verify_severity && (
          <span className="tabular-nums">· 门槛 {summary.min_verify_severity}+</span>
        )}
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <SummaryChipRow
          label="严重度"
          items={summary.severity}
          labels={Object.fromEntries(SEVERITIES.map((value) => [value, value]))}
          selected={severities}
          onToggle={(value) => onSeverity(toggleChip(severities, value))}
        />
        <SummaryChipRow
          label="验证"
          items={summary.verify_status}
          labels={VERIFY_LABELS}
          selected={verifyStatuses}
          onToggle={(value) => onVerify(toggleChip(verifyStatuses, value))}
        />
        <SummaryChipRow
          label="处置"
          items={summary.disposition}
          labels={DISPOSITION_LABELS}
          selected={dispositions}
          onToggle={(value) => onDisposition(toggleChip(dispositions, value))}
        />
      </div>
    </section>
  );
}

function SummaryChipRow({
  label,
  items,
  labels,
  selected,
  onToggle,
}: {
  label: string;
  items: Array<{ key: string; count: number }>;
  labels: Record<string, string>;
  selected: readonly string[];
  onToggle: (value: string) => void;
}) {
  return (
    <div>
      <div className="mb-1.5 font-mono text-[10px] text-zinc-500">{label}</div>
      <div className="flex flex-wrap gap-1.5">
        {items.filter((item) => item.count > 0 || selected.includes(item.key)).map((item) => {
          const active = selected.includes(item.key);
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onToggle(item.key)}
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                active
                  ? "border-acc-400/40 bg-acc-500/[.12] text-acc-200"
                  : "border-white/[.08] bg-white/[.03] text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {labels[item.key] ?? (item.key === "unset" ? "未评级" : item.key)} {item.count}
            </button>
          );
        })}
        {items.every((item) => item.count === 0) && (
          <span className="font-mono text-[10px] text-zinc-600">无</span>
        )}
      </div>
    </div>
  );
}

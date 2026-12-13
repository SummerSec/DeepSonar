import type { ContextDiagnostics } from "../../api";
import { SegmentedBar } from "./SegmentedBar";

export function ContextBudgetPanel({ diagnostics }: { diagnostics: ContextDiagnostics }) {
  const latestWithBudget = [...diagnostics.transforms]
    .reverse()
    .find((transform) => transform.budget && transform.budget.limit > 0);
  const budget = latestWithBudget?.budget ?? null;
  const observed = budget?.observed ?? 0;
  const limit = budget?.limit ?? 0;
  const remaining = Math.max(0, limit - observed);

  return (
    <div className="space-y-3">
      {budget && (
        <SegmentedBar
          title={`上下文窗口预算（${latestWithBudget?.stage ?? "最新变换"}）`}
          summary={
            budget.observed == null
              ? `已观测未知 / 上限 ${limit.toLocaleString()} ${budget.unit}`
              : `${observed.toLocaleString()} / ${limit.toLocaleString()} ${budget.unit}`
          }
          total={limit}
          warningNote={budget.observed == null ? "当前阶段观测值未知" : observed > limit * 0.85 ? "接近上下文上限" : null}
          segments={[
            {
              key: "observed",
              label: "已占用",
              value: observed,
              displayValue: budget.observed == null ? "未知" : `${observed.toLocaleString()} ${budget.unit}`,
              color: observed > limit * 0.85 ? "var(--badge-warn)" : "var(--accent)",
            },
            {
              key: "remaining",
              label: "剩余余量",
              value: remaining,
              displayValue: `${remaining.toLocaleString()} ${budget.unit}`,
              color: "var(--badge-pending)",
            },
          ]}
        />
      )}
      <ol className="space-y-1.5 font-mono text-[10px] text-zinc-500">
        {diagnostics.transforms.map((transform) => (
          <li key={`${transform.revision}:${transform.stage}`} className="flex flex-wrap gap-x-2 gap-y-1 border-l border-white/[.08] pl-3">
            <span className="text-zinc-300">r{transform.revision} {transform.stage}</span>
            <span>{transform.source}</span>
            {transform.budget && <span>预算 {transform.budget.observed ?? "?"}/{transform.budget.limit} {transform.budget.unit}</span>}
            {transform.omission && <span className="text-amber-300">省略 {transform.omission.count ?? "?"}：{transform.omission.reason}</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}

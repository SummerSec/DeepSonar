import { useState } from "react";

export interface SegmentedBarItem {
  key: string;
  label: string;
  value: number;
  displayValue: string;
  color: string;
  detail?: string;
}

export interface SegmentedBarProps {
  title: string;
  summary: string;
  segments: readonly SegmentedBarItem[];
  total?: number;
  warningNote?: string | null;
  ariaLabel?: string;
}

/** 分段占比条：用于上下文预算与 Token/存储分量分层可视化，悬停或聚焦读精确值。 */
export function SegmentedBar({
  title,
  summary,
  segments,
  total,
  warningNote,
  ariaLabel,
}: SegmentedBarProps) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const nonZero = segments.filter((segment) => segment.value > 0);
  const sum = nonZero.reduce((acc, segment) => acc + segment.value, 0);
  const denominator = total && total > 0 ? Math.max(total, sum) : sum;
  const active = nonZero.find((segment) => segment.key === activeKey) ?? null;

  return (
    <div className="ds-segbar" aria-label={ariaLabel ?? title}>
      <div className="ds-segbar-head">
        <span className="ds-segbar-title">{title}</span>
        <span className="ds-segbar-summary">
          {active
            ? `${active.label}：${active.displayValue}（${denominator > 0 ? Math.round((active.value / denominator) * 1000) / 10 : 0}%）${active.detail ? ` · ${active.detail}` : ""}`
            : summary}
        </span>
      </div>
      <div className="ds-segbar-track" role="group" aria-label={`${title}分段条`}>
        {denominator > 0 ? (
          nonZero.map((segment) => {
            const pct = (segment.value / denominator) * 100;
            const isActive = activeKey === segment.key;
            const isDimmed = activeKey !== null && !isActive;
            return (
              <button
                key={segment.key}
                type="button"
                className={`ds-segbar-slice${isActive ? " is-active" : ""}${isDimmed ? " is-dimmed" : ""}`}
                style={{ width: `${Math.max(1.2, pct)}%`, background: segment.color }}
                aria-label={`${segment.label} ${segment.displayValue}`}
                title={`${segment.label}：${segment.displayValue}`}
                onMouseEnter={() => setActiveKey(segment.key)}
                onMouseLeave={() => setActiveKey(null)}
                onFocus={() => setActiveKey(segment.key)}
                onBlur={() => setActiveKey(null)}
              />
            );
          })
        ) : (
          <span className="h-full w-full rounded-full bg-[var(--line)]" aria-hidden="true" />
        )}
      </div>
      <div className="ds-segbar-legend">
        {segments.map((segment) => {
          const pct = denominator > 0 ? Math.round((segment.value / denominator) * 100) : 0;
          const isActive = activeKey === segment.key;
          return (
            <button
              key={segment.key}
              type="button"
              className={`ds-segbar-legend-item${isActive ? " is-active" : ""}`}
              onMouseEnter={() => setActiveKey(segment.key)}
              onMouseLeave={() => setActiveKey(null)}
              onFocus={() => setActiveKey(segment.key)}
              onBlur={() => setActiveKey(null)}
            >
              <span className="ds-segbar-dot" style={{ background: segment.color }} aria-hidden="true" />
              <span>{segment.label}</span>
              <strong className="text-[var(--text)]">{segment.displayValue}</strong>
              <span>{pct}%</span>
            </button>
          );
        })}
        {warningNote && (
          <span className="ml-auto text-[11px] text-[var(--badge-warn)]">{warningNote}</span>
        )}
      </div>
    </div>
  );
}

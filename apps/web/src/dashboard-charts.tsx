import { useState } from "react";
import { motion } from "motion/react";
import type { DashboardOverview, DashboardTrendDay } from "./api";
import {
  donutSegments,
  formatTrendDay,
  stackedPercents,
  trendPeak,
  trendBarHeight,
  type DashboardSlice,
} from "./dashboard-overview";

const DONUT_SIZE = 132;
const DONUT_RADIUS = 46;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;

function Legend({
  slices,
  total,
  activeSliceKey,
  onSelectSlice,
}: {
  slices: readonly DashboardSlice[];
  total: number;
  activeSliceKey?: string | null;
  onSelectSlice?: (slice: DashboardSlice) => void;
}) {
  if (!slices.length) {
    return <p className="dashboard-chart-empty">暂无分布</p>;
  }
  return (
    <ul className="dashboard-chart-legend">
      {slices.map((slice) => {
        const active = activeSliceKey === slice.key;
        if (onSelectSlice) {
          return (
            <li key={slice.key} className="is-interactive">
              <button
                type="button"
                aria-pressed={active}
                className={`dashboard-chart-legend-btn${active ? " is-active" : ""}`}
                onClick={() => onSelectSlice(slice)}
              >
                <span className="dashboard-swatch" style={{ background: slice.color }} />
                <span>{slice.label}</span>
                <strong>{slice.count}</strong>
                <small>{total ? Math.round((slice.count / total) * 100) : 0}%</small>
              </button>
            </li>
          );
        }
        return (
          <li key={slice.key}>
            <span className="dashboard-swatch" style={{ background: slice.color }} />
            <span>{slice.label}</span>
            <strong>{slice.count}</strong>
            <small>{total ? Math.round((slice.count / total) * 100) : 0}%</small>
          </li>
        );
      })}
    </ul>
  );
}

export function DistributionChart({
  title,
  totalCount,
  slices,
  activeSliceKey,
  onSelectSlice,
  hint,
}: {
  title: string;
  totalCount: number;
  slices: readonly DashboardSlice[];
  activeSliceKey?: string | null;
  onSelectSlice?: (slice: DashboardSlice) => void;
  hint?: string;
}) {
  const total = slices.reduce((sum, slice) => sum + slice.count, 0);
  const segments = donutSegments(slices, DONUT_CIRCUMFERENCE);
  const stacked = stackedPercents(slices);
  return (
    <article className={`dashboard-chart${activeSliceKey ? " is-filtered" : ""}`}>
      <div className="dashboard-chart-head">
        <h3>{title}</h3>
        {hint && <span className="dashboard-chart-hint">{hint}</span>}
      </div>
      <div className="dashboard-chart-body">
        <svg className="dashboard-donut" viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`} role="img" aria-label={`${title} ${totalCount}`}>
          <circle className="dashboard-donut-track" cx={DONUT_SIZE / 2} cy={DONUT_SIZE / 2} r={DONUT_RADIUS} />
          {segments.map((segment) => (
            <circle
              key={segment.key}
              cx={DONUT_SIZE / 2}
              cy={DONUT_SIZE / 2}
              r={DONUT_RADIUS}
              stroke={segment.color}
              strokeOpacity={activeSliceKey && activeSliceKey !== segment.key ? 0.3 : 1}
              strokeDasharray={`${segment.dash} ${DONUT_CIRCUMFERENCE - segment.dash}`}
              strokeDashoffset={segment.offset}
            />
          ))}
          <text x="50%" y="48%" textAnchor="middle">{totalCount}</text>
          <text className="dashboard-donut-caption" x="50%" y="62%" textAnchor="middle">合计</text>
        </svg>
        <div className="dashboard-chart-side">
          <div className="dashboard-stacked" aria-hidden={stacked.length === 0}>
            {stacked.map((slice) => (
              <span
                key={slice.key}
                style={{
                  width: `${slice.percent}%`,
                  background: slice.color,
                  opacity: activeSliceKey && activeSliceKey !== slice.key ? 0.35 : 1,
                }}
                title={`${slice.label} ${slice.count}`}
              />
            ))}
          </div>
          <Legend
            slices={slices}
            total={total}
            activeSliceKey={activeSliceKey}
            onSelectSlice={onSelectSlice}
          />
        </div>
      </div>
    </article>
  );
}

const series = [
  ["new_tasks", "新建任务"], ["completed_tasks", "完成任务"], ["new_findings", "新增发现"],
] as const;

export function TrendChart({ days, periods }: { days: readonly DashboardTrendDay[]; periods: DashboardOverview["periods"] }) {
  const [metric, setMetric] = useState<typeof series[number][0]>("new_tasks");
  const [cursor, setCursor] = useState<string>();
  const peak = trendPeak(days, metric);
  const points = days.map((day, i) => ({
    x: days.length === 1 ? 50 : 100 * i / (days.length - 1),
    y: 92 - trendBarHeight(day[metric], peak, 80),
    day,
  }));
  const current = points.find(point => point.day.date === cursor) ?? points.at(-1);
  const path = points.map(({ x, y }, i) => {
    if (!i) return `M ${x} ${y}`;
    const previous = points[i - 1];
    const mid = (previous.x + x) / 2;
    return `C ${mid} ${previous.y}, ${mid} ${y}, ${x} ${y}`;
  }).join(" ");
  return <>
    <h2>近 7 日趋势</h2>
    <fieldset className="trend-measures" aria-label="趋势指标">
      {series.map(([key, label]) => <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>
        {metric === key && <motion.span className="selection-bed" layoutId="trend-mark" />}
        <span>{label}</span><strong>{periods.last_7d[key]}</strong><small>今日 {periods.today[key]}</small>
      </button>)}
    </fieldset>
    {current ? <div className="trend-plot">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="trend-fill" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".25" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient></defs>
        <path d={`${path} L100 100 L0 100 Z`} fill="url(#trend-fill)" />
        <path d={path} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeWidth="2.5" />
      </svg>
      {points.map(({ day, x, y }) => <button type="button" key={day.date}
        style={{ left: `${x}%`, top: `${y}%` }} aria-label={`${day.date}，${series.map(([key, label]) => label + day[key]).join("，")}`}
        onBlur={() => setCursor(undefined)} onPointerLeave={() => setCursor(undefined)}
        onFocus={() => setCursor(day.date)} onPointerEnter={() => setCursor(day.date)} onClick={() => setCursor(day.date)}
        className={day === current.day ? "is-current" : ""}>
        {day === current.day && <strong>{day[metric]}</strong>}
      </button>)}
      <div className="trend-dates">{days.map(day => <span key={day.date}>{formatTrendDay(day.date)}</span>)}</div>
    </div> : <p>暂无趋势数据</p>}
  </>;
}

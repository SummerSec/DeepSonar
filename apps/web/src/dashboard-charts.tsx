import { useState } from "react";
import type { DashboardOps, DashboardOverview, DashboardTrendDay } from "./api";
import {
  THROUGHPUT_MIN_SAMPLE,
  THROUGHPUT_TARGET_RATIO,
  formatDurationMs,
  formatSharePercent,
  formatTrendDay,
  niceIntegerTicks,
  type DashboardSlice,
} from "./dashboard-overview";

const TREND_SERIES = [
  ["new_tasks", "新建任务"],
  ["completed_tasks", "完成任务"],
  ["new_findings", "新增发现"],
] as const;

type TrendMetricKey = (typeof TREND_SERIES)[number][0];

function weekdayShort(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return "";
  const utcDay = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
  return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][utcDay] ?? "";
}

/** 7 日趋势主图：整数 Y 轴、实顶淡柱、今日虚线未收口、悬停或方向键切换主标题数字。 */
export function TrendChart({
  days,
  periods,
}: {
  days: readonly DashboardTrendDay[];
  periods: DashboardOverview["periods"];
}) {
  const [metric, setMetric] = useState<TrendMetricKey>("new_tasks");
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  const labelMap = Object.fromEntries(TREND_SERIES) as Record<TrendMetricKey, string>;
  const total7d = periods.last_7d[metric];
  const todayVal = periods.today[metric];
  const avgVal = days.length > 0 ? (days.reduce((sum, day) => sum + day[metric], 0) / days.length).toFixed(1) : "0";
  const peakDay = days.reduce<DashboardTrendDay | null>(
    (best, day) => (!best || day[metric] > best[metric] ? day : best),
    null,
  );
  const scrubbed = scrubIndex !== null ? days[scrubIndex] ?? null : null;

  const maxVal = Math.max(1, ...days.map((day) => day[metric]));
  const ticks = niceIntegerTicks(maxVal, 4);
  const yMax = ticks[ticks.length - 1] ?? 1;
  const W = 560;
  const H = 256;
  const padL = 30;
  const padR = 12;
  const padT = 18;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const slotW = days.length > 0 ? plotW / days.length : plotW;
  const barW = Math.min(44, slotW * 0.54);

  return (
    <article className="ds-sb-card ds-sb-trend-card" aria-label="近 7 日趋势">
      <div className="ds-sb-card-head">
        <div className="ds-sb-card-title">
          <h2>近 7 日趋势</h2>
        </div>
        <div className="ds-sb-seg-tabs is-3" role="group" aria-label="趋势指标">
          {TREND_SERIES.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="ds-sb-seg-tab"
              aria-pressed={metric === key}
              onClick={() => {
                setMetric(key);
                setScrubIndex(null);
              }}
            >
              <span className="ds-sb-tlabel">{label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="ds-sb-trend-headline" aria-live="polite">
        <strong>{scrubbed ? scrubbed[metric] : total7d}</strong>
        <span className="ds-sb-trend-lab">
          {scrubbed
            ? `${scrubIndex === days.length - 1 ? "今日" : formatTrendDay(scrubbed.date)}（${weekdayShort(scrubbed.date)}）${scrubIndex === days.length - 1 ? "· 未收口" : ""}`
            : `${labelMap[metric]} · 7 日合计`}
        </span>
        <span className="ds-sb-trend-today">今日 {todayVal}</span>
      </div>

      {days.length > 0 ? (
        <div className="ds-sb-trend-plot" onPointerLeave={() => setScrubIndex(null)}>
          <svg
            className="ds-sb-trend-svg"
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={`近 7 日${labelMap[metric]}趋势，合计 ${total7d}${peakDay ? `，峰值 ${formatTrendDay(peakDay.date)} ${peakDay[metric]}` : ""}`}
          >
            {ticks.map((tick) => {
              const y = padT + plotH - (tick / yMax) * plotH;
              return (
                <g key={tick}>
                  <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="var(--line)" strokeWidth="1" />
                  <text
                    x={padL - 7}
                    y={y + 4}
                    textAnchor="end"
                    fontSize="11"
                    fill="var(--text-muted)"
                    fontFamily="var(--font-mono)"
                  >
                    {tick}
                  </text>
                </g>
              );
            })}

            {days.map((day, idx) => {
              const isToday = idx === days.length - 1;
              const cx = padL + slotW * (idx + 0.5);
              const value = day[metric];
              const barH = value > 0 ? Math.max(4, (value / yMax) * plotH) : 2;
              const barY = padT + plotH - barH;
              const isPeak = peakDay?.date === day.date && value > 0;
              const isLit = scrubIndex === idx || (scrubIndex === null && isPeak);
              const isDim = scrubIndex !== null && scrubIndex !== idx;
              const xLabel = isToday ? "今日" : formatTrendDay(day.date);
              const tip = `${day.date}（${weekdayShort(day.date)}）：新建 ${day.new_tasks} · 完成 ${day.completed_tasks} · 发现 ${day.new_findings}`;

              return (
                <g
                  key={day.date}
                  tabIndex={0}
                  role="button"
                  aria-label={`${xLabel}，${labelMap[metric]} ${value}`}
                  className="ds-sb-trend-col"
                  onPointerEnter={() => setScrubIndex(idx)}
                  onFocus={() => setScrubIndex(idx)}
                  onBlur={() => setScrubIndex(null)}
                  onClick={() => setScrubIndex((cur) => (cur === idx ? null : idx))}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      const next = Math.min(days.length - 1, idx + 1);
                      setScrubIndex(next);
                      const sibling = event.currentTarget.parentElement?.querySelectorAll<SVGGElement>(".ds-sb-trend-col")[next];
                      sibling?.focus();
                    } else if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      const prev = Math.max(0, idx - 1);
                      setScrubIndex(prev);
                      const sibling = event.currentTarget.parentElement?.querySelectorAll<SVGGElement>(".ds-sb-trend-col")[prev];
                      sibling?.focus();
                    }
                  }}
                >
                  <title>{tip}</title>
                  <rect x={cx - slotW / 2} y={padT} width={slotW} height={plotH} fill="transparent" />
                  {isToday ? (
                    <rect
                      className="ds-sb-trend-rect"
                      x={cx - barW / 2}
                      y={barY}
                      width={barW}
                      height={barH}
                      rx="6"
                      fill="color-mix(in srgb, var(--accent) 12%, transparent)"
                      stroke="var(--accent)"
                      strokeWidth="1.5"
                      strokeDasharray="4 3"
                      opacity={isDim ? 0.35 : 1}
                    />
                  ) : (
                    <>
                      <rect
                        className="ds-sb-trend-rect"
                        x={cx - barW / 2}
                        y={barY}
                        width={barW}
                        height={barH}
                        rx="6"
                        fill={
                          isLit
                            ? "color-mix(in srgb, var(--accent) 34%, transparent)"
                            : "color-mix(in srgb, var(--accent) 17%, transparent)"
                        }
                        opacity={isDim ? 0.32 : 1}
                      />
                      {value > 0 && (
                        <rect
                          className="ds-sb-trend-cap"
                          x={cx - barW / 2}
                          y={barY}
                          width={barW}
                          height="5"
                          rx="2.5"
                          fill="var(--accent)"
                          opacity={isDim ? 0.35 : isLit ? 1 : 0.72}
                        />
                      )}
                    </>
                  )}
                  <text
                    x={cx}
                    y={H - 7}
                    textAnchor="middle"
                    fontSize="11"
                    fill={isToday || isLit ? "var(--accent)" : "var(--text-muted)"}
                    fontWeight={isToday || isLit ? 600 : 400}
                    fontFamily="var(--font-mono)"
                  >
                    {xLabel}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      ) : (
        <p className="py-10 text-center text-[13px] text-[var(--text-muted)]">暂无趋势数据</p>
      )}

      <div className="ds-sb-trend-chips">
        <span className="ds-sb-sum-chip">日均 <b>{avgVal}</b></span>
        {peakDay && <span className="ds-sb-sum-chip">峰值 <b>{formatTrendDay(peakDay.date)} · {peakDay[metric]}</b></span>}
        <span className="ds-sb-sum-chip">今日 <b>{todayVal}</b>（未收口）</span>
      </div>
    </article>
  );
}

export interface SegmentedDistributionGroup {
  groupKey: string;
  title: string;
  total: number;
  slices: readonly DashboardSlice[];
  activeSliceKey?: string | null;
  onSelectSlice?: (slice: DashboardSlice) => void;
}

/** 分段占比分布卡（替代多张甜甜圈图，保留 dashboard-chart 与 slice.color 语义契约）。 */
export function DistributionBreakdownCard({
  title,
  subtitle,
  groups,
}: {
  title: string;
  subtitle?: string;
  groups: readonly SegmentedDistributionGroup[];
}) {
  return (
    <article className="dashboard-chart ds-sb-card" aria-label={title}>
      <div className="ds-sb-card-head">
        <div className="ds-sb-card-title">
          <h2>{title}</h2>
        </div>
        {subtitle && <span className="ds-sb-card-sub">{subtitle}</span>}
      </div>

      {groups.map((group) => {
        const sum = group.slices.reduce((acc, slice) => acc + slice.count, 0);
        const denom = sum > 0 ? sum : group.total;
        return (
          <div key={group.groupKey} className="ds-sb-seg-block">
            <div className="ds-sb-seg-block-head">
              <span>{group.title}</span>
              <small>共 {group.total}</small>
            </div>
            {group.slices.length > 0 ? (
              <>
                <div className="ds-sb-sbar-track" role="group" aria-label={`${group.title}分布`}>
                  {group.slices.map((slice) => {
                    const pct = denom > 0 ? (slice.count / denom) * 100 : 0;
                    const active = group.activeSliceKey === slice.key;
                    const dimmed = Boolean(group.activeSliceKey) && !active;
                    const titleText = `${slice.label}：${slice.count}（${formatSharePercent(pct)}）`;
                    if (group.onSelectSlice) {
                      return (
                        <button
                          key={slice.key}
                          type="button"
                          className={`ds-sb-sbar-seg${dimmed ? " is-dim" : ""}`}
                          style={{ flex: slice.count, background: slice.color }}
                          aria-pressed={active}
                          aria-label={titleText}
                          title={titleText}
                          onClick={() => group.onSelectSlice?.(slice)}
                        />
                      );
                    }
                    return (
                      <span
                        key={slice.key}
                        className="ds-sb-sbar-seg is-static"
                        style={{ flex: slice.count, background: slice.color }}
                        title={titleText}
                      />
                    );
                  })}
                </div>
                <div className="ds-sb-sbar-legend">
                  {group.slices.map((slice) => {
                    const pct = denom > 0 ? (slice.count / denom) * 100 : 0;
                    const active = group.activeSliceKey === slice.key;
                    if (group.onSelectSlice) {
                      return (
                        <button
                          key={slice.key}
                          type="button"
                          className="ds-sb-sbar-pill"
                          aria-pressed={active}
                          onClick={() => group.onSelectSlice?.(slice)}
                        >
                          <i className="ds-sb-swatch" style={{ background: slice.color }} aria-hidden="true" />
                          <span>{slice.label}</span>
                          <b>{slice.count}</b>
                          <small>{formatSharePercent(pct)}</small>
                        </button>
                      );
                    }
                    return (
                      <span key={slice.key} className="ds-sb-sbar-pill is-static">
                        <i className="ds-sb-swatch" style={{ background: slice.color }} aria-hidden="true" />
                        <span>{slice.label}</span>
                        <b>{slice.count}</b>
                        <small>{formatSharePercent(pct)}</small>
                      </span>
                    );
                  })}
                </div>
              </>
            ) : (
              <p className="text-[12px] text-[var(--text-muted)]">暂无记录</p>
            )}
          </div>
        );
      })}
    </article>
  );
}

/** 角色执行排行 / 降级运行状态排行（底边 3px 占比条）。 */
export function RoleExecutionLeaderboard({
  roles,
  totalFinished,
  activeRoleKey,
  onSelectRole,
  fallbackSlices,
  fallbackTitle,
  fallbackTotal,
  activeFallbackKey,
  onSelectFallback,
}: {
  roles: readonly DashboardOps["jobs"]["by_role"][number][];
  totalFinished: number;
  activeRoleKey?: string | null;
  onSelectRole: (roleKey: string) => void;
  fallbackSlices: readonly DashboardSlice[];
  fallbackTitle: string;
  fallbackTotal: number;
  activeFallbackKey?: string | null;
  onSelectFallback?: (slice: DashboardSlice) => void;
}) {
  if (roles.length > 0) {
    const visible = roles.slice(0, 6);
    const maxFinished = Math.max(1, ...visible.map((role) => role.finished));
    return (
      <article className="ds-sb-card" aria-label="角色执行排行">
        <div className="ds-sb-card-head">
          <div className="ds-sb-card-title">
            <h2>角色执行排行</h2>
          </div>
          <span className="ds-sb-card-sub">近 7 日 · {totalFinished} 次终态</span>
        </div>
        <ul className="ds-sb-rk-list">
          {visible.map((role) => {
            const rateNum = role.finished > 0 ? role.succeeded / role.finished : null;
            const ratePct = rateNum != null ? Math.round(rateNum * 100) : null;
            const lowBase = role.finished < THROUGHPUT_MIN_SAMPLE;
            const isBelow = !lowBase && rateNum != null && rateNum < THROUGHPUT_TARGET_RATIO;
            const isSevere = !lowBase && ratePct != null && ratePct < 70;
            const active = activeRoleKey === role.key;
            const widthPct = Math.max(4, (role.finished / maxFinished) * 100);
            return (
              <li key={role.key}>
                <button
                  type="button"
                  className="ds-sb-rk-row"
                  aria-pressed={active}
                  title={`${role.key}：成 ${role.succeeded} · 败 ${role.failed}${role.avg_duration_ms != null ? ` · 均耗 ${formatDurationMs(role.avg_duration_ms)}` : ""}`}
                  onClick={() => onSelectRole(role.key)}
                >
                  <span className="ds-sb-rk-track" aria-hidden="true">
                    <span
                      className={`ds-sb-rk-fill${isBelow ? " is-warn" : ""}`}
                      style={{ width: `${widthPct}%` }}
                    />
                  </span>
                  <span className="ds-sb-rk-av" aria-hidden="true">{role.key.slice(0, 2).toUpperCase()}</span>
                  <span className="ds-sb-rk-name">
                    <b>{role.key}</b>
                    {role.avg_duration_ms != null && <span>{formatDurationMs(role.avg_duration_ms)}</span>}
                  </span>
                  <span className="ds-sb-rk-stat">{role.succeeded}/{role.finished}</span>
                  <span className={`ds-sb-rk-rate${isSevere ? " is-down" : isBelow ? " is-warn" : ""}`}>
                    {lowBase || ratePct == null ? `${role.succeeded}/${role.finished}` : `${ratePct}%`}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </article>
    );
  }

  const maxCount = Math.max(1, ...fallbackSlices.map((slice) => slice.count));
  return (
    <article className="ds-sb-card" aria-label={fallbackTitle}>
      <div className="ds-sb-card-head">
        <div className="ds-sb-card-title">
          <h2>{fallbackTitle}</h2>
        </div>
        <span className="ds-sb-card-sub">共 {fallbackTotal}</span>
      </div>
      {fallbackSlices.length > 0 ? (
        <ul className="ds-sb-rk-list">
          {fallbackSlices.slice(0, 6).map((slice) => {
            const active = activeFallbackKey === slice.key;
            const pct = fallbackTotal > 0 ? (slice.count / fallbackTotal) * 100 : 0;
            return (
              <li key={slice.key}>
                <button
                  type="button"
                  className="ds-sb-rk-row"
                  aria-pressed={active}
                  onClick={() => onSelectFallback?.(slice)}
                >
                  <span className="ds-sb-rk-track" aria-hidden="true">
                    <span
                      className="ds-sb-rk-fill"
                      style={{ width: `${Math.max(4, (slice.count / maxCount) * 100)}%`, background: slice.color }}
                    />
                  </span>
                  <span className="ds-sb-rk-av" aria-hidden="true">
                    <i className="ds-sb-swatch" style={{ background: slice.color }} />
                  </span>
                  <span className="ds-sb-rk-name"><b>{slice.label}</b></span>
                  <span className="ds-sb-rk-stat">{slice.count}</span>
                  <span className="ds-sb-rk-rate">{formatSharePercent(pct)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[12px] text-[var(--text-muted)]">暂无执行记录</p>
      )}
    </article>
  );
}

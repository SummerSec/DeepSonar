import { SecondaryButton } from "../ui";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { datePresets, presetDates, readDates, writeDates, type DateKey, type DateRange } from "../project-dates";

const labels = { task_date: "创建时间", report_date: "生成时间", risk_date: "首次发现时间" };

export function ClearDateFilter({ dateKey }: { dateKey: DateKey }) {
  const [, setParams] = useSearchParams();
  return (
    <SecondaryButton type="button" onClick={() => setParams(prev => writeDates(prev, dateKey, null), { replace: true })}>
      清除时间筛选
    </SecondaryButton>
  );
}

export function ProjectDateFilter({ dateKey, compact = false }: { dateKey: DateKey; compact?: boolean }) {
  const [params, setParams] = useSearchParams();
  const range = readDates(params.get(dateKey));
  const [draft, setDraft] = useState<DateRange | null>(null);
  const label = labels[dateKey];
  const presets = (Object.keys(datePresets) as (keyof typeof datePresets)[]);
  const active = presets.find((key) => {
    const dates = presetDates(key);
    return range?.start === dates.start && range.end === dates.end;
  });
  const reversed = draft && draft.end && draft.start > draft.end;
  const apply = (dates: DateRange | null) => {
    setDraft(null);
    setParams(prev => writeDates(prev, dateKey, dates), { replace: true });
  };

  return (
    <fieldset className={compact ? "m-0 min-w-0" : "mb-4 min-w-0"} aria-label={label}>
      <legend className={compact ? "sr-only" : "mb-1.5 text-[13px] font-medium text-[var(--text-muted)]"}>
        {label}
        {!compact && range && <span className="ml-3 tabular-nums text-[var(--accent)]">{range.start} 至 {range.end}</span>}
      </legend>
      <div className={compact ? "flex flex-wrap items-center gap-2" : undefined}>
        <div className="ds-segmented max-sm:rounded-2xl">
          <button type="button" className="ds-segmented-btn" aria-pressed={!range} onClick={() => apply(null)}>全部时间</button>
          {presets.map(key => (
            <button key={key} type="button" className="ds-segmented-btn" aria-pressed={active === key}
              onClick={() => apply(presetDates(key))}>{datePresets[key]}</button>
          ))}
          <button type="button" className="ds-segmented-btn" aria-pressed={Boolean(range && !active)}
            aria-expanded={Boolean(draft)} onClick={() => setDraft(draft ? null : range ?? presetDates("today"))}>自定义</button>
        </div>
        {compact && range && (
          <span className="text-[12px] tabular-nums text-[var(--accent)] whitespace-nowrap">{range.start} 至 {range.end}</span>
        )}
      </div>
      {draft && (
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (!reversed && draft.start && draft.end) apply(draft);
        }} onKeyDown={event => { if (event.key === "Escape") setDraft(null); }}>
          {(["start", "end"] as const).map(key => (
            <label key={key} className="flex min-w-0 flex-col gap-1 text-[13px] text-[var(--text-muted)]">
              {key === "start" ? "开始日期" : "结束日期"}
              <input type="date" required min="0001-01-01" max="9999-12-30" className="ds-input min-h-11"
                value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
            </label>
          ))}
          <button type="submit" disabled={Boolean(reversed) || !draft.start || !draft.end}
            className="min-h-11 px-2 text-sm font-medium text-[var(--accent)] disabled:opacity-40">应用日期</button>
          <button type="button" onClick={() => setDraft(null)} className="min-h-11 px-2 text-sm">取消</button>
          {reversed && <span role="alert" className="text-sm text-[var(--badge-failed)]">结束日期不能早于开始日期</span>}
        </form>
      )}
    </fieldset>
  );
}

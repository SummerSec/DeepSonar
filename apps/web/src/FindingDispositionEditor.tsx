import { useEffect, useRef, useState } from "react";
import { api, type FindingDispositionChange, type FindingSummary } from "./api";
import { SearchableSelect } from "./SearchableSelect";
import type { SelectOption } from "./searchable-select-model";
import { DISPOSITION_OPTIONS } from "./ui";
import { isAccessDeniedError } from "./workbench-report-polling";

function dispositionActiveStyle(value: string): string {
  if (value === "confirmed_vuln" || value === "resolved") {
    return "border-[color-mix(in_srgb,var(--badge-success)_48%,var(--line))] bg-[color-mix(in_srgb,var(--badge-success)_14%,var(--panel))] text-[var(--badge-success)] font-medium";
  }
  if (value === "rejected_fp") {
    return "border-[color-mix(in_srgb,var(--badge-failed)_48%,var(--line))] bg-[color-mix(in_srgb,var(--badge-failed)_14%,var(--panel))] text-[var(--badge-failed)] font-medium";
  }
  if (value === "open" || value === "human_reproducing") {
    return "border-[color-mix(in_srgb,var(--badge-warn)_48%,var(--line))] bg-[color-mix(in_srgb,var(--badge-warn)_14%,var(--panel))] text-[var(--badge-warn)] font-medium";
  }
  if (value === "accepted") {
    return "border-[color-mix(in_srgb,var(--badge-running)_48%,var(--line))] bg-[color-mix(in_srgb,var(--badge-running)_14%,var(--panel))] text-[var(--badge-running)] font-medium";
  }
  return "border-[var(--line-strong)] bg-[var(--surface-selected)] text-[var(--text-strong)] font-medium";
}

type DispositionProps = {
  finding: FindingSummary;
  busy: boolean;
  onChange: (change: FindingDispositionChange) => Promise<string | null>;
  onReadDenied: () => void;
};

function DuplicatePicker({ finding, busy, onChange, onReadDenied, onClose, onRetry }: DispositionProps & {
  onClose: () => void;
  onRetry: () => void;
}) {
  const [options, setOptions] = useState<SelectOption[] | "error" | null>(null);
  const [target, setTarget] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api.findingDuplicates(finding.id, controller.signal).then(({ items }) => {
      if (controller.signal.aborted) return;
      setOptions(items.filter(item => item.project_id === finding.project_id && item.id !== finding.id)
        .map(item => ({ value: item.id, label: item.title, hint: [item.canvas_title, item.id.slice(0, 8)].filter(Boolean).join(" · ") })));
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (isAccessDeniedError(error)) onReadDenied();
      else setOptions("error");
    });
    return () => controller.abort();
  }, [finding.id, finding.project_id, onReadDenied]);

  const saveDuplicate = async () => {
    if (!target || busy) return;
    setSaveError(null);
    const error = await onChange({ disposition: "duplicate", duplicate_of: target });
    if (error) setSaveError(error);
    else onClose();
  };
  return <div className="mt-2 space-y-2 text-[12px]">
    {options === null && <p role="status">正在加载关联记录…</p>}
    {options === "error" && <p role="alert">关联记录加载失败。<button type="button" className="underline" onClick={onRetry}>重新加载</button></p>}
    {Array.isArray(options) && (options.length === 0 ? <p role="status">当前项目没有相似记录</p>
      : <fieldset disabled={busy} className="min-w-0">
        <SearchableSelect className="flex w-full min-w-0 flex-col gap-1" label="关联原记录" placeholder="选择原记录" options={options} value={target}
          onChange={value => { setTarget(value); setSaveError(null); }} />
      </fieldset>)}
    {saveError && <p role="alert" className="text-[var(--badge-failed)]">{saveError}</p>}
    <div className="flex items-center gap-3">
      {Array.isArray(options) && options.length > 0 && <button type="button" disabled={!target} aria-disabled={!target || busy}
        className="rounded-lg bg-[var(--surface-selected)] px-2.5 py-1.5 text-[var(--text-strong)] disabled:opacity-50"
        onClick={() => void saveDuplicate()}>{busy ? "正在保存…" : "确认标记重复"}</button>}
      <button type="button" disabled={busy} onClick={onClose}>取消</button>
    </div>
  </div>;
}

export function FindingDispositionEditor({ finding, busy, note, onNoteChange, onChange, onReadDenied }: DispositionProps & {
  note: string;
  onNoteChange: (note: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [pickerAttempt, setPickerAttempt] = useState<number | null>(null);
  useEffect(() => {
    if (busy) return;
    // 禁用或卸载按钮会让焦点回到页面，用户已移到其他控件时不抢焦点。
    if (document.activeElement === document.body) trigger.current?.focus();
    if (pickerAttempt === null) trigger.current = null;
  }, [busy, pickerAttempt]);
  // #1264：人工确认漏洞存在不再以系统技术验证为前提；两者是分开记录的事实。
  const confirmationHint = "人工确认与平台技术验证分开记录，确认后仍按 Verify 自己的结论展示";
  return <>
    <div className="flex flex-col gap-1.5">
      {DISPOSITION_OPTIONS.map(option => {
        const active = (finding.disposition ?? "open") === option.value;
        const duplicate = option.value === "duplicate";
        return <button
          key={option.value}
          aria-expanded={duplicate ? pickerAttempt !== null : undefined}
          type="button"
          disabled={busy}
          aria-pressed={active}
          title={option.value === "confirmed_vuln" ? confirmationHint : undefined}
          onClick={event => {
            trigger.current = event.currentTarget;
            if (option.value === "duplicate") setPickerAttempt(pickerAttempt === null ? 0 : null);
            else {
              setPickerAttempt(null);
              void onChange({ disposition: option.value });
            }
          }}
          className={`flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:opacity-50 ${
            active
              ? dispositionActiveStyle(option.value)
              : "theme-surface border-[var(--line)] text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-strong)]"
          }`}
        >
          <span>{option.label}</span>
          {active && <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />}
        </button>;
      })}
    </div>
    {pickerAttempt !== null && <DuplicatePicker key={pickerAttempt} finding={finding} busy={busy} onChange={onChange}
      onReadDenied={onReadDenied} onRetry={() => setPickerAttempt(pickerAttempt + 1)} onClose={() => setPickerAttempt(null)} />}
    <textarea
      disabled={busy}
      value={note}
      onChange={event => onNoteChange(event.target.value)}
      placeholder="状态备注（切换时一并保存）"
      rows={2}
      className="theme-input-surface mt-2 w-full rounded-lg border px-2.5 py-1.5 text-[12px] outline-none focus:border-acc-500"
    />
  </>;
}

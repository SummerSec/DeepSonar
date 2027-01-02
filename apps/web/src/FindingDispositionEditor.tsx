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

export type DuplicateDraft = {
  target: string;
  keyword: string;
  search: { q?: string; after?: string };
};

type DispositionProps = {
  finding: FindingSummary;
  busy: boolean;
  onChange: (change: FindingDispositionChange) => Promise<string | null>;
  onReadDenied: () => void;
};

function DuplicatePicker({ finding, busy, onChange, onReadDenied, onClose, onRetry, draft, onDraft }: DispositionProps & {
  draft: DuplicateDraft;
  onDraft: (value: DuplicateDraft) => void;
  onClose: () => void;
  onRetry: () => void;
}) {
  const { keyword, search } = draft;
  const [options, setOptions] = useState<SelectOption[] | "error" | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // 恢复草稿后，目标必须仍在本次获准读取的选项中。
  const target = Array.isArray(options) && options.some(option => option.value === draft.target) ? draft.target : "";
  const [next, setNext] = useState<string | null>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  // 仅预填展开时的关联，保存回包不应再次触发候选查询。
  const [original] = useState(finding.duplicate_of);

  useEffect(() => {
    const controller = new AbortController();
    setOptions(null);
    setNext(null);
    setSaveError(null);
    const request = search.q === undefined
      ? api.findingDuplicates(finding.id, controller.signal)
      : api.findingsPage({ project_id: finding.project_id, attention_scope: "all", ...search, limit: 50 }, controller.signal);
    request.then(page => {
      if (controller.signal.aborted) return;
      const choices = page.items.filter(item => item.project_id === finding.project_id && item.id !== finding.id)
        .map(item => ({ value: item.id, label: item.title, hint: [item.canvas_title, item.id.slice(0, 8)].filter(Boolean).join(" · ") }));
      // 既有关联由同项目外键保证，原记录可能不在推荐窗口内。
      if (search.q === undefined && original && original !== finding.id && !choices.some(item => item.value === original)) {
        choices.unshift({ value: original, label: "当前原记录", hint: original });
      }
      setOptions(choices);
      if ("next_cursor" in page && typeof page.next_cursor === "string") setNext(page.next_cursor);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (isAccessDeniedError(error)) onReadDenied();
      else setOptions("error");
    });
    return () => controller.abort();
  }, [finding.id, finding.project_id, original, search, onReadDenied]);

  useEffect(() => {
    if (saveError && document.activeElement === document.body) confirm.current?.focus();
  }, [saveError]);

  const saveDuplicate = async () => {
    if (!target || busy) return;
    setSaveError(null);
    const error = await onChange({ disposition: "duplicate", duplicate_of: target });
    if (error) setSaveError(error);
  };
  return <div className="mt-2 space-y-2 text-[12px]">
    <form className="flex gap-2" onSubmit={event => {
      event.preventDefault();
      if (!busy) onDraft({ keyword, search: { q: keyword.trim() }, target: "" });
    }}>
      <input ref={searchInput} type="search" aria-label="在项目中查找原记录" placeholder="标题、位置或指纹" maxLength={200}
        className="theme-input-surface min-w-0 flex-1 rounded-lg border px-2 py-1.5" value={keyword} disabled={busy}
        onChange={event => onDraft({ ...draft, keyword: event.target.value })} />
      <button type="submit" disabled={busy} className="secondary-button">查找</button>
    </form>
    {options === null && <p role="status">正在加载关联记录…</p>}
    {options === "error" && <p role="alert">关联记录加载失败。<button type="button" className="underline" onClick={() => {
      onDraft({ ...draft, search: { ...search } });
      onRetry();
    }}>重新加载</button></p>}
    {Array.isArray(options) && (options.length === 0 ? <p role="status">{search.q === undefined ? "暂无推荐，可在项目中查找" : "本页没有可关联的记录"}</p>
      : <fieldset disabled={busy} className="min-w-0">
        <SearchableSelect className="flex w-full min-w-0 flex-col gap-1" label="关联原记录" placeholder="选择原记录" options={options} value={target}
          onChange={value => { onDraft({ ...draft, target: value }); setSaveError(null); }} />
      </fieldset>)}
    {search.q !== undefined && <div className="flex justify-between">
      <button type="button" disabled={busy} onClick={() => {
        onDraft({ keyword: "", search: {}, target: original ?? "" });
        searchInput.current?.focus();
      }}>返回推荐</button>
      {next && <button type="button" disabled={busy} onClick={() => {
        onDraft({ keyword, search: { q: search.q, after: next }, target: "" });
        searchInput.current?.focus();
      }}>下一页</button>}
    </div>}
    {saveError && <p role="alert" className="text-[var(--badge-failed)]">{saveError}</p>}
    <div className="flex items-center gap-3">
      <button ref={confirm} type="button" disabled={!target || busy}
        className="rounded-lg bg-[var(--surface-selected)] px-2.5 py-1.5 text-[var(--text-strong)] disabled:opacity-50"
        onClick={() => void saveDuplicate()}>{busy ? "正在保存…" : "确认标记重复"}</button>
      <button type="button" disabled={busy} onClick={onClose}>取消</button>
    </div>
  </div>;
}

export function FindingDispositionEditor({ finding, busy, note, onNoteChange, picker, onPickerChange, onChange, onReadDenied }: DispositionProps & {
  note: string;
  onNoteChange: (note: string) => void;
  picker?: DuplicateDraft;
  onPickerChange: (value: DuplicateDraft | undefined) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const choosing = Boolean(picker);
  useEffect(() => {
    if (busy) return;
    // 禁用或卸载按钮会让焦点回到页面，用户已移到其他控件时不抢焦点。
    if (document.activeElement === document.body) trigger.current?.focus();
    if (!choosing) trigger.current = null;
  }, [busy, choosing]);
  // #1264：人工确认漏洞存在不再以系统技术验证为前提；两者是分开记录的事实。
  const confirmationHint = "人工确认与平台技术验证分开记录，确认后仍按 Verify 自己的结论展示";
  return <>
    <div className="flex flex-col gap-1.5">
      {DISPOSITION_OPTIONS.map(option => {
        const active = (finding.disposition ?? "open") === option.value;
        const duplicate = option.value === "duplicate";
        return <button
          key={option.value}
          aria-expanded={duplicate ? choosing : undefined}
          type="button"
          disabled={busy}
          aria-pressed={active}
          title={option.value === "confirmed_vuln" ? confirmationHint : undefined}
          onClick={event => {
            trigger.current = event.currentTarget;
            if (option.value === "duplicate") {
              onPickerChange(choosing ? undefined : { keyword: "", target: finding.duplicate_of ?? "", search: {} });
            } else {
              onPickerChange(undefined);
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
    {picker && <DuplicatePicker finding={finding} busy={busy} onChange={onChange} draft={picker} onDraft={onPickerChange}
      onReadDenied={onReadDenied} onRetry={() => trigger.current?.focus()} onClose={() => onPickerChange(undefined)} />}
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

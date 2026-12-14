import type { FindingDisposition } from "./api";
import { DISPOSITION_OPTIONS } from "./ui";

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

export function FindingDispositionEditor({ disposition, verifyStatus, busy, note, onNoteChange, onChange }: {
  disposition: string;
  verifyStatus: string;
  busy: boolean;
  note: string;
  onNoteChange: (note: string) => void;
  onChange: (disposition: FindingDisposition) => Promise<void>;
}) {
  // #1264：人工确认漏洞存在不再以系统技术验证为前提；两者是分开记录的事实。
  const confirmationHint = "人工确认与平台技术验证分开记录，确认后仍按 Verify 自己的结论展示";
  return <>
    <div className="flex flex-col gap-1.5">
      {DISPOSITION_OPTIONS.map(option => {
        const active = disposition === option.value;
        return <button
          key={option.value}
          type="button"
          disabled={busy}
          aria-pressed={active}
          title={option.value === "confirmed_vuln" ? confirmationHint : undefined}
          onClick={() => void onChange(option.value as FindingDisposition)}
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
    {verifyStatus !== "confirmed" && <p className="mt-2 text-[11px] leading-4 text-zinc-500">{confirmationHint}</p>}
    <textarea
      value={note}
      onChange={event => onNoteChange(event.target.value)}
      placeholder="状态备注（切换时一并保存）"
      rows={2}
      className="theme-input-surface mt-2 w-full rounded-lg border px-2.5 py-1.5 text-[12px] outline-none focus:border-acc-500"
    />
  </>;
}

import { X } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export interface BulkSelectBarProps {
  count: number;
  max?: number;
  unit?: string;
  onClear: () => void;
  actions: ReactNode;
}

/** 批量多选底部操作浮条：勾选至少 1 项时从底部浮出，减少长表上下滚动往返。 */
export function BulkSelectBar({ count, max, unit = "项", onClear, actions }: BulkSelectBarProps) {
  if (typeof document === "undefined" || count <= 0) return null;

  return createPortal(
    <div className="ds-bulk-bar-wrap" aria-live="polite">
      <div
        role="region"
        aria-label="批量操作栏"
        data-glass="regular"
        className="ds-bulk-bar"
      >
        <span className="ds-bulk-count">
          <span className="ds-bulk-dot" aria-hidden="true" />
          已选 {count}
          {max !== undefined ? ` / ${max}` : ""} {unit}
        </span>
        <span className="ds-bulk-divider" aria-hidden="true" />
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
        <button
          type="button"
          onClick={onClear}
          aria-label="清空选择"
          className="inline-flex items-center gap-1 rounded-full border border-[var(--line)] px-2.5 py-1 text-[11px] text-[var(--muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
        >
          <X size={12} />
          清空选择
        </button>
      </div>
    </div>,
    document.body,
  );
}

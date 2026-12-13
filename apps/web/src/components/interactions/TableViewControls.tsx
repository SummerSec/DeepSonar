import { Columns, Rows } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";

export type TableDensity = "comfortable" | "compact";

export interface ViewPresetOption {
  id: string;
  label: string;
  count?: number;
}

export interface TableColumnToggleOption {
  key: string;
  label: string;
  required?: boolean;
}

export function SavedViewPresetTabs({
  layoutId,
  presets,
  activeId,
  onSelect,
  ariaLabel = "视图预设",
}: {
  layoutId: string;
  presets: readonly ViewPresetOption[];
  activeId: string;
  onSelect: (id: string) => void;
  ariaLabel?: string;
}) {
  return (
    <div className="ds-preset-tabs" role="tablist" aria-label={ariaLabel}>
      {presets.map((preset) => {
        const active = preset.id === activeId;
        return (
          <button
            key={preset.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelect(preset.id)}
            className={`ds-preset-tab${active ? " is-active" : ""}`}
          >
            {active && <motion.span layoutId={layoutId} className="ds-preset-tab-bg" aria-hidden="true" />}
            <span>{preset.label}</span>
            {preset.count !== undefined && (
              <span className="font-mono text-[10px] opacity-75">{preset.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function RowDensityToggle({
  density,
  onChange,
}: {
  density: TableDensity;
  onChange: (next: TableDensity) => void;
}) {
  return (
    <div className="ds-split-snap-bar" role="group" aria-label="表格行高密度">
      <button
        type="button"
        aria-pressed={density === "comfortable"}
        onClick={() => onChange("comfortable")}
        className={`ds-split-snap-btn inline-flex items-center gap-1${density === "comfortable" ? " is-active" : ""}`}
        title="舒适行高"
      >
        <Rows size={12} /> 舒适
      </button>
      <button
        type="button"
        aria-pressed={density === "compact"}
        onClick={() => onChange("compact")}
        className={`ds-split-snap-btn inline-flex items-center gap-1${density === "compact" ? " is-active" : ""}`}
        title="紧凑行高"
      >
        紧凑
      </button>
    </div>
  );
}

export function ColumnToggleMenu({
  columns,
  hiddenKeys,
  onToggle,
  onReset,
}: {
  columns: readonly TableColumnToggleOption[];
  hiddenKeys: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const visibleCount = columns.length - hiddenKeys.size;

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((current) => !current)}
        className="inline-flex min-h-7 items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface-control)] px-2.5 text-[11px] text-[var(--muted)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--text)]"
      >
        <Columns size={13} />
        <span>列显示 {visibleCount}/{columns.length}</span>
      </button>
      {open && (
        <div role="menu" aria-label="数据列显隐" data-glass="regular" className="ds-col-popover">
          <div className="mb-1.5 flex items-center justify-between px-1.5">
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--muted)]">显示列</span>
            {hiddenKeys.size > 0 && (
              <button
                type="button"
                onClick={onReset}
                className="font-mono text-[10px] text-[var(--accent)] hover:underline"
              >
                全部显示
              </button>
            )}
          </div>
          <div className="flex flex-col gap-0.5">
            {columns.map((col) => {
              const checked = !hiddenKeys.has(col.key);
              return (
                <label
                  key={col.key}
                  className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] ${
                    col.required ? "opacity-60" : "cursor-pointer hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={col.required}
                    onChange={() => onToggle(col.key)}
                    className="accent-[var(--accent)]"
                  />
                  <span className="text-[var(--text)]">{col.label}</span>
                </label>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

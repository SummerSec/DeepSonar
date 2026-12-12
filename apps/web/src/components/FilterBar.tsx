import { useRef, type ReactNode } from "react";

/** 筛选条件和计数范围由页面管理，清空时只重置本组。 */
export function FilterBar({ label, summary, onClear, children }: {
  label: string;
  summary: ReactNode;
  onClear?: () => void;
  children: ReactNode;
}) {
  const fields = useRef<HTMLDivElement>(null);
  return (
    <fieldset className="filter-bar" aria-label={label}>
      <div className="filter-bar-fields" ref={fields}>{children}</div>
      <div className="filter-bar-result">
        <output aria-live="polite" aria-atomic="true">{summary}</output>
        {onClear && <button type="button" onClick={() => {
          fields.current?.querySelector<HTMLElement>("[role=combobox], input")?.focus({ preventScroll: true });
          onClear();
        }}>清空筛选</button>}
      </div>
    </fieldset>
  );
}

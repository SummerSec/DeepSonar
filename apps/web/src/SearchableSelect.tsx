import { CaretDown, Check, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  filterSelectOptions,
  invertVisibleValues,
  optionTitle,
  selectAllVisibleValues,
  selectKeyAction,
  toggleMultiValue,
  type SelectOption,
} from "./searchable-select-model";

interface BaseProps {
  options: readonly SelectOption[];
  placeholder: string;
  label?: string;
  ariaLabel?: string;
  className?: string;
  emptyText?: string;
  clearable?: boolean;
  optionIcon?: (value: string) => ReactNode;
  /** 选项少时直接列出，不显示搜索框。 */
  searchable?: boolean;
}

interface SearchableSelectProps extends BaseProps {
  value: string;
  onChange: (value: string) => void;
}

interface SearchableMultiSelectProps extends BaseProps {
  value: readonly string[];
  onChange: (value: string[]) => void;
}

const TAB_FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

function tabFocusable(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(TAB_FOCUSABLE)].filter((element) =>
    !element.hasAttribute("disabled")
    // 隐藏区域里的控件不能成为焦点目标：元素本身或任一祖先被隐藏都跳过。
    && element.closest("[hidden], [aria-hidden='true'], [inert]") === null
    && element.getAttribute("tabindex") !== "-1"
    // 只用样式隐藏（display:none 等）的区域同样要跳过；浏览器用 checkVisibility，
    // jsdom 没有这个方法，退回到上面的属性判断。
    && (typeof element.checkVisibility !== "function"
      || element.checkVisibility({ checkVisibilityCSS: true })));
}

/** Move focus to the control after (or before) the trigger in document order. */
function moveFocusFrom(anchor: HTMLElement, direction: 1 | -1): void {
  const targets = tabFocusable();
  const index = targets.indexOf(anchor);
  const next = index >= 0 ? targets[index + direction] : undefined;
  (next ?? anchor).focus();
}

function SelectPopup({ options, optionIcon, selected, multiple, clearable, searchable, onSelect, onReplace, onClear, onClose, anchor, popupId, emptyText }: {
  options: readonly SelectOption[];
  optionIcon?: BaseProps["optionIcon"];
  selected: readonly string[];
  multiple: boolean;
  clearable: boolean;
  searchable: boolean;
  onSelect: (value: string) => void;
  onReplace?: (values: string[]) => void;
  onClear: () => void;
  onClose: () => void;
  anchor: HTMLElement;
  popupId: string;
  emptyText: string;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(() => {
    const index = options.findIndex((option) => selected.includes(option.value));
    return index >= 0 ? index : 0;
  });
  const [position, setPosition] = useState({ inset: 0, left: 0, width: 260, above: false });
  const visible = searchable ? filterSelectOptions(options, query) : options;

  useEffect(() => setActiveIndex(0), [query]);

  const updatePosition = useCallback(() => {
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(rect.width, Math.max(0, window.innerWidth - 24));
    const below = window.innerHeight - rect.bottom;
    const above = below < Math.min(378, (searchable ? 130 : 82) + options.length * 44) && rect.top > below;
    const next = {
      inset: above ? window.innerHeight - rect.top + 6 : rect.bottom + 6,
      left: Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - width - 12)),
      width,
      above,
    };
    setPosition((current) => current.inset === next.inset && current.left === next.left && current.width === next.width && current.above === next.above ? current : next);
  }, [anchor, options.length, searchable]);

  // 单选选中后弹层会被卸载，焦点必须回到触发按钮；否则键盘用户停在已消失的弹层上，无法继续 Tab。
  const select = (value: string) => {
    onSelect(value);
    if (!multiple) anchor.focus();
  };

  const onOptionKey = (event: { key: string; preventDefault: () => void }) => {
    const action = selectKeyAction(event.key, visible, activeIndex);
    if (!action) return;
    event.preventDefault();
    if (action.type === "move") setActiveIndex(action.index);
    else select(action.value);
  };

  useLayoutEffect(() => {
    updatePosition();
    if (searchable) searchRef.current?.focus();
    else popupRef.current?.focus();
    // 只在打开时定位一次。updatePosition 每次渲染都是新函数，放进依赖会一直重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const reposition = () => updatePosition();
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!popupRef.current?.contains(target) && !anchor.contains(target)) onClose();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        anchor.focus();
        return;
      }
      // Tab 关闭弹层并接着走页面的焦点顺序：弹层是 body 末尾的 portal，
      // 交给浏览器默认行为会把焦点带到文档开头。
      if (event.key === "Tab") {
        event.preventDefault();
        onClose();
        moveFocusFrom(anchor, event.shiftKey ? -1 : 1);
      }
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reposition);
    observer?.observe(anchor);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", keydown);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", keydown);
    };
  }, [anchor, onClose, updatePosition]);

  const maxHeight = `min(360px, calc(100dvh - ${position.inset + 12}px))`;
  return createPortal(
    <div ref={popupRef} id={popupId} role="listbox" aria-multiselectable={multiple || undefined}
      tabIndex={searchable ? undefined : -1} onKeyDown={searchable ? undefined : onOptionKey}
      aria-activedescendant={searchable || !visible[activeIndex] ? undefined : `${popupId}-option-${activeIndex}`}
      data-glass="thick"
      className="searchable-select-popup theme-drawer fixed z-[140] flex flex-col overflow-y-auto rounded-2xl border shadow-2xl"
      style={{ [position.above ? "bottom" : "top"]: position.inset, left: position.left, width: position.width, maxHeight }}>
      {searchable && <div className="searchable-select-popup-search shrink-0 border-b p-2">
        <label className="flex h-9 items-center gap-2 rounded-md border px-2.5 focus-within:border-acc-400/35">
          <MagnifyingGlass size={14} className="theme-muted shrink-0" aria-hidden="true" />
          <input ref={searchRef} value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onOptionKey}
            aria-activedescendant={visible[activeIndex] ? `${popupId}-option-${activeIndex}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text)] outline-none placeholder:text-[var(--muted)]"
            placeholder="搜索选项…" aria-label="搜索选项" />
          {query && <button type="button" onClick={() => setQuery("")} className="theme-muted hover:text-[var(--text)]" aria-label="清空搜索"><X size={13} /></button>}
        </label>
      </div>}
      <div className="max-h-[250px] min-h-12 overflow-y-auto p-1.5 [overflow-wrap:anywhere]">
        {visible.length ? visible.map((option, index) => {
          const checked = selected.includes(option.value);
          const highlighted = index === activeIndex;
          let rowTone = "text-[var(--muted)] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]";
          if (highlighted) rowTone = "bg-[var(--surface-tint-strong)] text-[var(--text)]";
          if (checked) rowTone = "bg-acc-500/[.12] text-acc-400";
          const rowClass = `flex min-h-8 w-full items-start gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:opacity-35 ${rowTone}`;
          const shape = multiple ? "rounded" : "rounded-full";
          const markTone = checked ? "border-acc-400/50 bg-acc-500/20 text-acc-400" : "border-[var(--line-strong)] text-transparent";
          const markClass = `grid size-4 shrink-0 place-items-center border mt-0.5 ${shape} ${markTone}`;
          return <button id={`${popupId}-option-${index}`} key={option.value} type="button" role="option" aria-selected={checked} disabled={option.disabled} title={optionTitle(option)} onMouseEnter={() => setActiveIndex(index)} onClick={() => select(option.value)} className={rowClass}>
            <span className={markClass}><Check size={10} weight="bold" /></span>
            {optionIcon && <span className="shrink-0" aria-hidden="true">{optionIcon(option.value)}</span>}
            <span className="min-w-0 flex-1">
              <span className="block whitespace-normal break-words">{option.label}</span>
              {option.hint ? <span className="theme-muted mt-0.5 block text-[10px] leading-4">{option.hint}</span> : null}
            </span>
          </button>;
        }) : <div className="theme-muted px-3 py-8 text-center text-[11px]">{emptyText}</div>}
      </div>
      {(multiple || (clearable && selected.length > 0)) && <div className="theme-divider flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t px-2.5 py-2">
        <span className="theme-muted font-mono text-[10px]">{multiple ? `已选 ${selected.length} / ${options.length}` : "单选"}</span>
        <div className="flex flex-wrap items-center gap-1">
          {multiple && onReplace && visible.some((o) => !o.disabled) && <>
            <button type="button" onClick={() => onReplace(selectAllVisibleValues(selected, visible))} className="theme-muted rounded px-2 py-1 text-[11px] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]">{query.trim() ? "全选匹配" : "全选"}</button>
            <button type="button" onClick={() => onReplace(invertVisibleValues(selected, visible))} className="theme-muted rounded px-2 py-1 text-[11px] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]">反选</button>
          </>}
          {clearable && selected.length > 0 && <button type="button" onClick={onClear} className="theme-muted rounded px-2 py-1 text-[11px] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]">{multiple ? "全不选" : "清空"}</button>}
          {multiple && <button type="button" onClick={() => { onClose(); anchor.focus(); }} className="rounded bg-acc-500/[.14] px-2.5 py-1 text-[11px] font-medium text-acc-400 ring-1 ring-acc-400/25">完成</button>}
        </div>
      </div>}
    </div>, document.body,
  );
}

function Trigger({ selectedOptions, selectionCount = selectedOptions.length, placeholder, label, ariaLabel, open, popupId, triggerRef, onToggle, className }: {
  selectedOptions: readonly SelectOption[];
  selectionCount?: number;
  placeholder: string;
  label?: string;
  ariaLabel?: string;
  open: boolean;
  popupId: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onToggle: () => void;
  className?: string;
}) {
  const title = selectedOptions.map(optionTitle).join("；") || undefined;
  let content: ReactNode = <span className="searchable-select-trigger-primary">{selectedOptions[0]?.label} <span className="text-acc-300">+{selectedOptions.length - 1}</span></span>;
  if (selectedOptions.length === 0) content = <span className="theme-muted">{placeholder}</span>;
  if (selectedOptions.length === 1) content = <>
    <span className="searchable-select-trigger-primary">{selectedOptions[0].label}</span>
    {selectedOptions[0].hint ? <span className="searchable-select-trigger-hint">{selectedOptions[0].hint}</span> : null}
  </>;
  if (selectionCount > selectedOptions.length) content = <span>已选 {selectionCount} 项</span>;
  return <div className={className ?? "filter-control"}>
    {label && <span>{label}</span>}
    <button ref={triggerRef} type="button" role="combobox" aria-label={ariaLabel ?? label ?? placeholder}
      title={title}
      data-selected={selectionCount > 0 || undefined}
      aria-expanded={open} aria-controls={open ? popupId : undefined} aria-haspopup="listbox" onClick={onToggle}
      className="searchable-select-trigger flex min-h-8 min-w-[9rem] items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-[11px] outline-none transition-colors hover:border-[var(--line-strong)] focus:border-acc-400/35">
      <span className="searchable-select-trigger-copy min-w-0 flex-1">{content}</span>
      <CaretDown size={12} className={`theme-muted shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
    </button>
  </div>;
}

export function SearchableSelect({ value, onChange, options, optionIcon, placeholder, label, ariaLabel, className, emptyText = "没有匹配选项", clearable = true, searchable = true }: SearchableSelectProps) {
  const popupId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const selectedOptions = options.filter((option) => option.value === value);
  return <>
    <Trigger selectedOptions={selectedOptions} placeholder={placeholder} label={label} ariaLabel={ariaLabel} open={open} popupId={popupId} triggerRef={triggerRef} onToggle={() => setOpen((current) => !current)} className={className} />
    {open && triggerRef.current && <SelectPopup options={options} optionIcon={optionIcon} selected={value ? [value] : []} multiple={false} clearable={clearable} searchable={searchable}
      onSelect={(next) => { onChange(next); setOpen(false); }} onClear={() => { onChange(""); setOpen(false); }} onClose={() => setOpen(false)} anchor={triggerRef.current} popupId={popupId} emptyText={emptyText} />}
  </>;
}

export function SearchableMultiSelect({ value, onChange, options, optionIcon, placeholder, label, ariaLabel, className, emptyText = "没有匹配选项" }: SearchableMultiSelectProps) {
  const popupId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const selectedOptions = options.filter((option) => value.includes(option.value));
  return <>
    <Trigger selectedOptions={selectedOptions} selectionCount={value.length} placeholder={placeholder} label={label} ariaLabel={ariaLabel} open={open} popupId={popupId} triggerRef={triggerRef} onToggle={() => setOpen((current) => !current)} className={className} />
    {open && triggerRef.current && <SelectPopup options={options} optionIcon={optionIcon} selected={value} multiple clearable searchable
      onSelect={(next) => onChange(toggleMultiValue(value, next))} onReplace={onChange} onClear={() => onChange([])} onClose={() => setOpen(false)} anchor={triggerRef.current} popupId={popupId} emptyText={emptyText} />}
  </>;
}

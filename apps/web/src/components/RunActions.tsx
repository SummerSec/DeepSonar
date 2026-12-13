import { MoreHorizontal } from "kubai-icons-react";
import { Children, useId, useRef, type ReactNode } from "react";

export function RunActions({ primary, children }: { primary?: ReactNode; children: ReactNode }) {
  const id = useId();
  const menu = useRef<HTMLFieldSetElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const hasActions = Children.toArray(children).length > 0;
  if (!primary && !hasActions) return <span className="theme-muted">—</span>;

  return <div className="run-actions">
    {primary}
    {hasActions && <>
      <button ref={trigger} type="button" className="run-action-trigger" aria-label="更多运行操作" title="更多运行操作" popoverTarget={id} onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        const popup = menu.current;
        if (!popup) return;
        const below = window.innerHeight - rect.bottom;
        const above = below < 180 && rect.top > below;
        const menuWidth = Math.min(224, window.innerWidth - 16);
        popup.style.right = `${Math.max(8, Math.min(window.innerWidth - menuWidth - 8, window.innerWidth - rect.right))}px`;
        popup.style.top = above ? "auto" : `${rect.bottom + 6}px`;
        popup.style.bottom = above ? `${window.innerHeight - rect.top + 6}px` : "auto";
        popup.style.maxHeight = `${Math.max(0, (above ? rect.top : below) - 14)}px`;
      }}>
        <MoreHorizontal size={21} trigger="auto" aria-hidden="true" />
      </button>
      <fieldset id={id} ref={menu} className="run-action-popover" popover="auto" data-glass="thick" aria-label="运行操作"
        onClickCapture={event => {
          if (!(event.target instanceof Element) || !event.target.closest("button:not(:disabled)")) return;
          menu.current?.hidePopover();
          trigger.current?.focus({ preventScroll: true });
        }}>
        {children}
      </fieldset>
    </>}
  </div>;
}

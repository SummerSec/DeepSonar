import { ArrowUpRight } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

export interface CitationChipProps {
  indexLabel: string;
  kindLabel: string;
  title: string;
  summary?: string;
  meta?: string;
  permissionNote?: string;
  to?: string;
  onInspect?: () => void;
}

/** 引用溯源悬浮预览芯片：行内标记引用编号，悬停或聚焦就地浮出摘要卡而不打断阅读。 */
export function CitationChip({
  indexLabel,
  kindLabel,
  title,
  summary,
  meta,
  permissionNote,
  to,
  onInspect,
}: CitationChipProps) {
  const tipId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number; above: boolean }>({
    top: 0,
    left: 0,
    above: true,
  });

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), 120);
  };

  useEffect(() => () => cancelClose(), []);

  const reposition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const above = rect.top > 180;
    const width = Math.min(340, window.innerWidth - 24);
    const left = Math.min(Math.max(12, rect.left), window.innerWidth - width - 12);
    const top = above ? rect.top - 8 : rect.bottom + 8;
    setCoords({ top, left, above });
  }, []);

  useLayoutEffect(() => {
    if (open) reposition();
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const onMove = () => reposition();
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open, reposition]);

  const show = () => {
    cancelClose();
    reposition();
    setOpen(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      cancelClose();
      setOpen(false);
    }
  };

  return (
    <span className="ds-citation-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="ds-citation-chip"
        aria-expanded={open}
        aria-controls={open ? tipId : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onMouseEnter={show}
        onMouseLeave={scheduleClose}
        onFocus={show}
        onBlur={scheduleClose}
        onKeyDown={onKeyDown}
      >
        <span>{indexLabel}</span>
        <span className="opacity-75">{kindLabel}</span>
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div
          id={tipId}
          role="region"
          aria-label={`引用来源 ${indexLabel}`}
          data-glass="regular"
          className="ds-citation-popover"
          style={{
            left: coords.left,
            top: coords.top,
            transform: coords.above ? "translateY(-100%)" : "none",
          }}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="rounded-full border border-[var(--line)] bg-[var(--surface-control)] px-2 py-0.5 font-mono text-[10px] text-[var(--accent)]">
              {indexLabel} · {kindLabel}
            </span>
            {meta && <span className="truncate font-mono text-[10px] text-[var(--muted)]">{meta}</span>}
          </div>
          <div className="mt-2 break-all text-[12px] font-medium text-[var(--text)]">{title}</div>
          {summary && <p className="mt-1 line-clamp-3 text-[11px] leading-5 text-[var(--muted)]">{summary}</p>}
          {permissionNote && <p className="mt-1.5 text-[10px] text-[var(--muted)]">{permissionNote}</p>}
          {(to || onInspect) && (
            <div className="mt-2.5 flex justify-end border-t border-[var(--line)] pt-2">
              {to ? (
                <Link
                  to={to}
                  onClick={() => setOpen(false)}
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--accent)] hover:underline"
                >
                  查看完整证据 <ArrowUpRight size={12} />
                </Link>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onInspect?.();
                  }}
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--accent)] hover:underline"
                >
                  查看完整证据 <ArrowUpRight size={12} />
                </button>
              )}
            </div>
          )}
        </div>,
        document.body,
      )}
    </span>
  );
}

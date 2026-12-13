import { Check, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";

export interface UndoBarProps {
  open: boolean;
  message: string;
  undoLabel?: string;
  durationMs?: number;
  onUndo: () => void | Promise<void>;
  onDismiss: () => void;
}

const RING_RADIUS = 8;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 拖拽吸附撤销操作条：仅用于真正可逆操作（隐藏历史项、清空筛选、可撤回下架）。
 * 不可逆操作严禁使用本组件伪造撤销。
 */
export function UndoBar({
  open,
  message,
  undoLabel = "撤销",
  durationMs = 6000,
  onUndo,
  onDismiss,
}: UndoBarProps) {
  const [remaining, setRemaining] = useState(durationMs);
  const [paused, setPaused] = useState(false);
  const [undone, setUndone] = useState(false);
  const [dragX, setDragX] = useState(0);
  const dragStartRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(Date.now());
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    setDragX(0);
    setUndone(false);
    setRemaining(durationMs);
    lastTickRef.current = Date.now();
  }, [open, message, durationMs]);

  useEffect(() => {
    if (!open || paused || undone) return;
    lastTickRef.current = Date.now();
    const interval = window.setInterval(() => {
      const now = Date.now();
      const delta = now - lastTickRef.current;
      lastTickRef.current = now;
      setRemaining((current) => {
        const next = Math.max(0, current - delta);
        if (next === 0) {
          window.clearInterval(interval);
          onDismissRef.current();
        }
        return next;
      });
    }, 100);
    return () => window.clearInterval(interval);
  }, [open, paused, undone]);

  if (typeof document === "undefined" || !open) return null;

  const ratio = durationMs > 0 ? Math.min(1, Math.max(0, remaining / durationMs)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - ratio);

  const handleUndo = async () => {
    if (undone) return;
    setUndone(true);
    try {
      await onUndo();
    } finally {
      window.setTimeout(() => onDismissRef.current(), 650);
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest?.("button")) return;
    dragStartRef.current = event.clientX;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current === null) return;
    setDragX((event.clientX - dragStartRef.current) * 0.72);
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current === null) return;
    const offset = event.clientX - dragStartRef.current;
    dragStartRef.current = null;
    if (Math.abs(offset) > 84) onDismiss();
    else setDragX(0);
  };

  return createPortal(
    <div className="ds-undo-wrap" aria-live="polite">
      <div
        role="status"
        data-glass="regular"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (typeof Node !== "undefined" && next instanceof Node && event.currentTarget.contains(next)) return;
          setPaused(false);
        }}
        style={{
          transform: dragX !== 0 ? `translate3d(${Math.round(dragX)}px, 0, 0)` : undefined,
          transition: dragStartRef.current === null ? "transform 200ms var(--ease-snap)" : "none",
        }}
        className="ds-undo-pill"
      >
        <svg className="ds-undo-ring" viewBox="0 0 20 20" aria-hidden="true">
          <circle className="ds-undo-ring-track" cx="10" cy="10" r={RING_RADIUS} />
          <circle
            className="ds-undo-ring-bar"
            cx="10"
            cy="10"
            r={RING_RADIUS}
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
          />
        </svg>
        <span className="ds-undo-message">{undone ? "已恢复上次状态" : message}</span>
        <button
          type="button"
          onClick={() => void handleUndo()}
          className={`ds-undo-btn${undone ? " is-done" : ""}`}
        >
          {undone ? (
            <span className="inline-flex items-center gap-1">
              <Check size={11} weight="bold" /> 已撤销
            </span>
          ) : undoLabel}
        </button>
        <button
          type="button"
          aria-label="关闭撤销提示"
          onClick={onDismiss}
          className="ds-undo-close"
        >
          <X size={12} />
        </button>
      </div>
    </div>,
    document.body,
  );
}

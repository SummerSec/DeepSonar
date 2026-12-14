import { Check, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";

export interface UndoBarProps {
  open: boolean;
  message: string;
  undoLabel?: string;
  durationMs?: number;
  /** 区分同一文案下的多次可逆操作（如再次下架同一条目），变化时重置状态与倒计时。 */
  receiptKey?: string;
  onUndo: () => void | Promise<void>;
  onDismiss: () => void;
}

const RING_RADIUS = 8;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type UndoBarStatus = "idle" | "pending" | "done" | "error";

/**
 * 拖拽吸附撤销操作条：仅用于真正可逆操作（隐藏历史项、清空筛选、可撤回下架）。
 * 不可逆操作严禁使用本组件伪造撤销。
 */
export function UndoBar({
  open,
  message,
  undoLabel = "撤销",
  durationMs = 6000,
  receiptKey,
  onUndo,
  onDismiss,
}: UndoBarProps) {
  const [remaining, setRemaining] = useState(durationMs);
  const remainingRef = useRef(durationMs);
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState<UndoBarStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dragX, setDragX] = useState(0);
  const dragStartRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(Date.now());
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const dismissTimerRef = useRef<number | null>(null);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    attemptRef.current += 1;
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    setDragX(0);
    setStatus("idle");
    setErrorMessage(null);
    remainingRef.current = durationMs;
    setRemaining(durationMs);
    lastTickRef.current = Date.now();
  }, [open, message, durationMs, receiptKey]);

  useEffect(() => {
    if (!open || paused || status !== "idle") return;
    lastTickRef.current = Date.now();
    const interval = window.setInterval(() => {
      const now = Date.now();
      const delta = now - lastTickRef.current;
      lastTickRef.current = now;
      const next = Math.max(0, remainingRef.current - delta);
      remainingRef.current = next;
      setRemaining(next);
      if (next === 0) {
        window.clearInterval(interval);
        onDismissRef.current();
      }
    }, 100);
    return () => window.clearInterval(interval);
  }, [open, paused, status]);

  if (typeof document === "undefined" || !open) return null;

  const ratio = durationMs > 0 ? Math.min(1, Math.max(0, remaining / durationMs)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - ratio);

  const handleUndo = async () => {
    if (status === "pending" || status === "done") return;
    const attempt = ++attemptRef.current;
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    setStatus("pending");
    setErrorMessage(null);
    try {
      await onUndo();
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      setStatus("done");
      dismissTimerRef.current = window.setTimeout(() => {
        dismissTimerRef.current = null;
        if (mountedRef.current && attempt === attemptRef.current) onDismissRef.current();
      }, 650);
    } catch (cause) {
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      const detail = cause instanceof Error && cause.message.trim() ? cause.message.trim() : "请稍后重试";
      setStatus("error");
      setErrorMessage(detail);
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest?.("button")) return;
    if (status === "pending") return;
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
    if (status !== "pending" && Math.abs(offset) > 84) onDismiss();
    else setDragX(0);
  };

  const displayMessage = status === "pending"
    ? "正在撤销…"
    : status === "done"
      ? "已恢复上次状态"
      : status === "error"
        ? (errorMessage && errorMessage.startsWith("撤销失败") ? errorMessage : `撤销失败：${errorMessage ?? "请稍后重试"}`)
        : message;

  return createPortal(
    <div className="ds-undo-wrap" aria-live={status === "error" ? "assertive" : "polite"}>
      <div
        role={status === "error" ? "alert" : "status"}
        data-glass="regular"
        data-undo-status={status}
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
        className={`ds-undo-pill${status === "error" ? " is-error" : ""}`}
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
        <span className="ds-undo-message">{displayMessage}</span>
        <button
          type="button"
          disabled={status === "pending" || status === "done"}
          onClick={() => void handleUndo()}
          className={`ds-undo-btn${status === "done" ? " is-done" : status === "error" ? " is-error" : ""}`}
        >
          {status === "pending" ? "撤销中…" : status === "done" ? (
            <span className="inline-flex items-center gap-1">
              <Check size={11} weight="bold" /> 已撤销
            </span>
          ) : status === "error" ? "重试" : undoLabel}
        </button>
        <button
          type="button"
          aria-label="关闭撤销提示"
          disabled={status === "pending"}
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

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface GlideTipState {
  label: string;
  sub?: string;
  x: number;
  y: number;
  side: "right" | "top";
}

interface GlidingTooltipContextValue {
  show: (el: HTMLElement, label: string, sub?: string, side?: "right" | "top") => void;
  hide: (el: HTMLElement) => void;
}

const GlidingTooltipContext = createContext<GlidingTooltipContextValue | null>(null);

/** 连续跟随气泡提示条：同组图标共享唯一悬浮胶囊，移动焦点或指针时无闪烁滑行。 */
export function GlidingTooltipScope({
  enabled = true,
  children,
}: {
  enabled?: boolean;
  children: ReactNode;
}) {
  const [tip, setTip] = useState<GlideTipState | null>(null);
  const activeElRef = useRef<HTMLElement | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (hideTimer.current !== null) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  useEffect(() => () => clearTimer(), []);

  useEffect(() => {
    if (!enabled) {
      clearTimer();
      activeElRef.current = null;
      setTip(null);
    }
  }, [enabled]);

  const show = useCallback(
    (el: HTMLElement, label: string, sub?: string, side: "right" | "top" = "right") => {
      if (!enabled) return;
      clearTimer();
      activeElRef.current = el;
      const rect = el.getBoundingClientRect();
      if (side === "top") {
        setTip({ label, sub, x: rect.left + rect.width / 2, y: rect.top - 10, side });
      } else {
        setTip({ label, sub, x: rect.right + 10, y: rect.top + rect.height / 2, side });
      }
    },
    [enabled],
  );

  const hide = useCallback((el: HTMLElement) => {
    if (activeElRef.current !== el) return;
    clearTimer();
    hideTimer.current = setTimeout(() => {
      if (activeElRef.current === el) {
        activeElRef.current = null;
        setTip(null);
      }
    }, 90);
  }, []);

  return (
    <GlidingTooltipContext.Provider value={{ show, hide }}>
      {children}
      {typeof document !== "undefined" && tip && createPortal(
        <div
          role="tooltip"
          data-glass="thin"
          className="ds-glide-tooltip"
          style={{
            left: 0,
            top: 0,
            transform: tip.side === "top"
              ? `translate3d(${Math.round(tip.x)}px, ${Math.round(tip.y)}px, 0) translate(-50%, -100%)`
              : `translate3d(${Math.round(tip.x)}px, ${Math.round(tip.y)}px, 0) translateY(-50%)`,
          }}
        >
          <span>{tip.label}</span>
          {tip.sub && <span className="ds-glide-tooltip-sub">{tip.sub}</span>}
        </div>,
        document.body,
      )}
    </GlidingTooltipContext.Provider>
  );
}

export function useGlidingTooltip(label: string, sub?: string, side: "right" | "top" = "right") {
  const ctx = useContext(GlidingTooltipContext);
  return {
    onMouseEnter: (event: { currentTarget: HTMLElement }) => ctx?.show(event.currentTarget, label, sub, side),
    onMouseLeave: (event: { currentTarget: HTMLElement }) => ctx?.hide(event.currentTarget),
    onFocus: (event: { currentTarget: HTMLElement }) => ctx?.show(event.currentTarget, label, sub, side),
    onBlur: (event: { currentTarget: HTMLElement }) => ctx?.hide(event.currentTarget),
  };
}

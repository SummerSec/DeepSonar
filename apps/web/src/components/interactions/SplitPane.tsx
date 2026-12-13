import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

const SNAP_POINTS = [30, 50, 70] as const;
const SNAP_THRESHOLD = 3.2;
const MIN_RATIO = 25;
const MAX_RATIO = 75;

function clampRatio(value: number): number {
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, Math.round(value * 10) / 10));
}

function snapRatio(value: number): number {
  const clamped = clampRatio(value);
  for (const snap of SNAP_POINTS) {
    if (Math.abs(clamped - snap) <= SNAP_THRESHOLD) return snap;
  }
  return clamped;
}

function readStoredRatio(storageKey: string | undefined, fallback: number): number {
  if (!storageKey || typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw ? Number(raw) : Number.NaN;
    return Number.isFinite(parsed) ? clampRatio(parsed) : fallback;
  } catch {
    return fallback;
  }
}

export interface SplitPaneProps {
  primary: ReactNode;
  secondary: ReactNode | null;
  direction?: "horizontal" | "vertical";
  defaultRatio?: number;
  storageKey?: string;
  minDesktopWidth?: number;
  dividerLabel?: string;
  className?: string;
}

/** 视口拖拽分屏器：支持左右 / 上下（Burp 风格）分屏、30% / 50% / 70% 磁吸档位、键盘微调与窄屏堆叠。 */
export function SplitPane({
  primary,
  secondary,
  direction = "horizontal",
  defaultRatio = 50,
  storageKey,
  minDesktopWidth = 960,
  dividerLabel = "调整分屏比例",
  className = "",
}: SplitPaneProps) {
  const isVertical = direction === "vertical";
  const containerRef = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState<number>(() => readStoredRatio(storageKey, defaultRatio));
  const [dragging, setDragging] = useState(false);
  const [stacked, setStacked] = useState(false);

  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const sync = () => setStacked(node.clientWidth > 0 && node.clientWidth < minDesktopWidth);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, [minDesktopWidth]);

  useEffect(() => {
    if (!storageKey || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(storageKey, String(ratio));
    } catch {
      // ignore quota errors
    }
  }, [ratio, storageKey]);

  const updateFromPointer = useCallback((clientX: number, clientY: number) => {
    const node = containerRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (isVertical) {
      if (rect.height <= 0) return;
      const raw = ((clientY - rect.top) / rect.height) * 100;
      setRatio(snapRatio(raw));
      return;
    }
    if (rect.width <= 0) return;
    const raw = ((clientX - rect.left) / rect.width) * 100;
    setRatio(snapRatio(raw));
  }, [isVertical]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    updateFromPointer(event.clientX, event.clientY);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    updateFromPointer(event.clientX, event.clientY);
  };

  const stopDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const decKey = isVertical ? "ArrowUp" : "ArrowLeft";
    const incKey = isVertical ? "ArrowDown" : "ArrowRight";
    if (event.key === decKey) {
      event.preventDefault();
      setRatio((current) => clampRatio(current - 5));
    } else if (event.key === incKey) {
      event.preventDefault();
      setRatio((current) => clampRatio(current + 5));
    } else if (event.key === "Home") {
      event.preventDefault();
      setRatio(30);
    } else if (event.key === "End") {
      event.preventDefault();
      setRatio(70);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setRatio((current) => {
        const next = SNAP_POINTS.find((point) => point > current + 1);
        return next ?? SNAP_POINTS[0];
      });
    }
  };

  const showSplit = Boolean(secondary) && !stacked;
  const rounded = Math.round(ratio);

  return (
    <div className={`flex min-h-0 min-w-0 flex-col gap-2${className ? ` ${className}` : ""}`}>
      {showSplit ? (
        <div className="flex items-center justify-end gap-2">
          <span className="font-mono text-[10px] text-[var(--muted)]">{isVertical ? "上下比例" : "分屏比例"}</span>
          <div className="ds-split-snap-bar" role="group" aria-label={isVertical ? "快捷上下分屏比例" : "快捷分屏比例"}>
            {SNAP_POINTS.map((point) => (
              <button
                key={point}
                type="button"
                onClick={() => setRatio(point)}
                className={`ds-split-snap-btn${Math.abs(rounded - point) <= 1 ? " is-active" : ""}`}
              >
                {point}/{100 - point}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div
        ref={containerRef}
        className={
          !secondary
            ? "min-w-0"
            : stacked
              ? "ds-split-pane is-stacked"
              : `ds-split-pane${isVertical ? " is-vertical" : " flex-1"}`
        }
        style={
          showSplit
            ? isVertical
              ? { gridTemplateRows: `minmax(150px, ${ratio}fr) 14px minmax(220px, ${100 - ratio}fr)` }
              : { gridTemplateColumns: `minmax(0, ${ratio}fr) 14px minmax(0, ${100 - ratio}fr)` }
            : undefined
        }
      >
        <div className="ds-split-primary">{primary}</div>
        {showSplit ? (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation={isVertical ? "horizontal" : "vertical"}
            aria-label={dividerLabel}
            aria-valuemin={MIN_RATIO}
            aria-valuemax={MAX_RATIO}
            aria-valuenow={rounded}
            title={isVertical
              ? "上下拖拽调整列表与报文高度（支持 30 / 50 / 70 磁吸，双击重置为 50/50）"
              : "拖拽调整分屏比例（支持 30 / 50 / 70 磁吸，双击重置为 50/50）"}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={stopDrag}
            onPointerCancel={stopDrag}
            onDoubleClick={() => setRatio(50)}
            onKeyDown={onKeyDown}
            className={`ds-split-divider${isVertical ? " is-horizontal" : ""}${dragging ? " is-dragging" : ""}`}
          >
            <span className="ds-split-grip" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            {dragging && <span className="ds-split-readout">{rounded}%</span>}
          </div>
        ) : null}
        {secondary ? <div className="ds-split-secondary">{secondary}</div> : null}
      </div>
    </div>
  );
}

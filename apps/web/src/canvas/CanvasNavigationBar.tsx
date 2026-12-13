import { ArrowDown, ArrowUp, CaretRight, Crosshair, Funnel, Pulse, WarningCircle, X } from "@phosphor-icons/react";
import type { BreadcrumbItem } from "./canvas-navigation";

export function CanvasNavigationBar({
  runningCount,
  humanCount,
  onJumpRunning,
  onJumpHuman,
  breadcrumb,
  onClickBreadcrumb,
  locateActive,
  locateIndex,
  locateTotal,
  onPrevLocate,
  onNextLocate,
  onSwitchToIsolate,
  onClearLocate,
}: {
  runningCount: number;
  humanCount: number;
  onJumpRunning: () => void;
  onJumpHuman: () => void;
  breadcrumb: readonly BreadcrumbItem[];
  onClickBreadcrumb: (nodeId: string) => void;
  locateActive: boolean;
  locateIndex: number;
  locateTotal: number;
  onPrevLocate: () => void;
  onNextLocate: () => void;
  onSwitchToIsolate: () => void;
  onClearLocate: () => void;
}) {
  const hasAttention = runningCount > 0 || humanCount > 0;
  const hasBreadcrumb = breadcrumb.length > 0;
  if (!hasAttention && !hasBreadcrumb && !locateActive) return null;

  return (
    <div className="canvas-nav-bar nopan nodrag nowheel pointer-events-auto flex max-w-full flex-wrap items-center gap-1.5">
      {hasAttention && (
        <div className="surface-shell inline-flex items-center rounded-full p-0.5">
          <div className="surface-core inline-flex items-center gap-1 rounded-full px-1.5 py-0.5">
            {runningCount > 0 && (
              <button
                type="button"
                onClick={onJumpRunning}
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10px] text-emerald-400 transition-colors hover:bg-emerald-500/12"
                title="点击依次定位到运行中的节点"
              >
                <Pulse size={12} className="shrink-0" />
                <span>运行中 {runningCount}</span>
              </button>
            )}
            {humanCount > 0 && (
              <button
                type="button"
                onClick={onJumpHuman}
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10px] text-amber-400 transition-colors hover:bg-amber-500/12"
                title="点击依次定位到等待人工介入的节点"
              >
                <WarningCircle size={12} className="shrink-0" />
                <span>待人工 {humanCount}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {locateActive && (
        <div className="surface-shell inline-flex items-center rounded-full p-0.5">
          <div className="surface-core inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] text-[var(--text)]">
            <Crosshair size={12} className="shrink-0 text-acc-400" />
            <span className="tabular-nums text-acc-400">
              {locateTotal > 0 ? `定位 ${locateIndex + 1} / ${locateTotal}` : "无命中"}
            </span>
            <button
              type="button"
              disabled={locateTotal === 0}
              onClick={onPrevLocate}
              className="inline-flex size-5 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)] disabled:opacity-35"
              title="上一条命中（Shift+Enter）"
              aria-label="上一条命中"
            >
              <ArrowUp size={11} />
            </button>
            <button
              type="button"
              disabled={locateTotal === 0}
              onClick={onNextLocate}
              className="inline-flex size-5 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)] disabled:opacity-35"
              title="下一条命中（Enter）"
              aria-label="下一条命中"
            >
              <ArrowDown size={11} />
            </button>
            <button
              type="button"
              onClick={onSwitchToIsolate}
              className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[var(--muted)] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]"
              title="切换为隔离模式，仅保留命中节点"
            >
              <Funnel size={10} /> 隔离
            </button>
            <button
              type="button"
              onClick={onClearLocate}
              className="inline-flex size-5 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]"
              title="清除筛选定位"
              aria-label="清除筛选定位"
            >
              <X size={10} />
            </button>
          </div>
        </div>
      )}

      {hasBreadcrumb && (
        <nav
          aria-label="节点因果路径"
          className="canvas-breadcrumb surface-shell inline-flex max-w-[min(560px,calc(100vw-3rem))] items-center rounded-full p-0.5"
        >
          <ol className="surface-core flex items-center gap-0.5 overflow-x-auto rounded-full px-2 py-0.5">
            {breadcrumb.map((item, idx) => {
              const isLast = idx === breadcrumb.length - 1;
              return (
                <li key={item.id} className="inline-flex shrink-0 items-center gap-0.5">
                  {idx > 0 && <CaretRight size={10} className="shrink-0 text-[var(--muted)] opacity-60" />}
                  <button
                    type="button"
                    onClick={() => onClickBreadcrumb(item.id)}
                    aria-current={isLast ? "location" : undefined}
                    title={item.title}
                    className={`max-w-[132px] truncate rounded-full px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                      isLast
                        ? "bg-acc-400/15 font-medium text-acc-300"
                        : "text-[var(--muted)] hover:bg-[var(--surface-tint-strong)] hover:text-[var(--text)]"
                    }`}
                  >
                    {item.title}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      )}
    </div>
  );
}

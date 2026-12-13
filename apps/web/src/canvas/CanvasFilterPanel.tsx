import type { RefObject } from "react";
import { CaretDown, CaretUp, Crosshair, DownloadSimple, Eye, EyeSlash, Funnel, TreeStructure, X } from "@phosphor-icons/react";
import { CANVAS_FILTER_TOGGLE_LABEL } from "../canvas-process-chrome";
import type { TraceFocusMode } from "../finding-trace-focus";
import {
  DEFAULT_CHILD_LIMIT,
  DEFAULT_MAX_DEPTH,
  DEFAULT_VISIBLE_NODE_BUDGET,
  MAX_RENDERED_NODES,
  VISIBLE_NODE_REVEAL_STEP,
} from "../graph-depth";
import { SEMANTIC_STYLE } from "../nodes";
import { SearchableMultiSelect } from "../SearchableSelect";
import type { CanvasFilterDisplayMode } from "./canvas-navigation";

export function CanvasFilterPanel({
  traceActive,
  traceNodeCount,
  traceEdgeCount,
  traceMode,
  onChangeTraceMode,
  onExitTrace,
  filtersOpen,
  onSetFiltersOpen,
  filterActive,
  matchedCount,
  visibleNodeCount,
  totalNodeCount,
  depthHiddenCount,
  layeredHiddenCount,
  renderTruncated,
  clusterCount,
  clusteredNodeCount,
  onExpandAllClusters,
  fullProjectionRequested,
  manualOverrideCount,
  expandedCount,
  collapsedCount,
  manualOverrideHint,
  hiddenEdgesLabel,
  elkSkipped,
  depthSummary,
  maxDepth,
  graphMaxDepth,
  onChangeMaxDepth,
  onBlurMaxDepth,
  isFullyOpen,
  isDefaultCollapsed,
  onExpandAll,
  onCollapseToDefault,
  canRevealMoreProjection,
  onRevealMoreProjection,
  kindFilter,
  onChangeKindFilter,
  severityFilter,
  onChangeSeverityFilter,
  roleFilter,
  roleOptions,
  onChangeRoleFilter,
  statusFilter,
  statusOptions,
  onChangeStatusFilter,
  query,
  onChangeQuery,
  searchInputRef,
  filterDisplayMode,
  onChangeFilterDisplayMode,
  onStepSearchMatch,
  showContext,
  onChangeShowContext,
  onClearFilters,
  exportingImage,
  onExportImage,
}: {
  traceActive: boolean;
  traceNodeCount: number;
  traceEdgeCount: number;
  traceMode: TraceFocusMode;
  onChangeTraceMode: (mode: TraceFocusMode) => void;
  onExitTrace?: () => void;
  filtersOpen: boolean;
  onSetFiltersOpen: (open: boolean) => void;
  filterActive: boolean;
  matchedCount: number;
  visibleNodeCount: number;
  totalNodeCount: number;
  depthHiddenCount: number;
  layeredHiddenCount: number;
  renderTruncated: number;
  clusterCount: number;
  clusteredNodeCount: number;
  onExpandAllClusters: () => void;
  fullProjectionRequested: boolean;
  manualOverrideCount: number;
  expandedCount: number;
  collapsedCount: number;
  manualOverrideHint: string;
  hiddenEdgesLabel: string | null;
  elkSkipped: boolean;
  depthSummary: string;
  maxDepth: number;
  graphMaxDepth: number;
  onChangeMaxDepth: (value: number) => void;
  onBlurMaxDepth: () => void;
  isFullyOpen: boolean;
  isDefaultCollapsed: boolean;
  onExpandAll: () => void;
  onCollapseToDefault: () => void;
  canRevealMoreProjection: boolean;
  onRevealMoreProjection: () => void;
  kindFilter: string[];
  onChangeKindFilter: (value: string[]) => void;
  severityFilter: string[];
  onChangeSeverityFilter: (value: string[]) => void;
  roleFilter: string[];
  roleOptions: string[];
  onChangeRoleFilter: (value: string[]) => void;
  statusFilter: string[];
  statusOptions: string[];
  onChangeStatusFilter: (value: string[]) => void;
  query: string;
  onChangeQuery: (value: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  filterDisplayMode: CanvasFilterDisplayMode;
  onChangeFilterDisplayMode: (mode: CanvasFilterDisplayMode) => void;
  onStepSearchMatch?: (delta: 1 | -1) => void;
  showContext: boolean;
  onChangeShowContext: (value: boolean) => void;
  onClearFilters: () => void;
  exportingImage: boolean;
  onExportImage: () => void;
}) {
  return (
    <div className="pointer-events-auto flex max-w-full flex-col gap-2">
      {traceActive && (
        <div className="surface-shell max-w-[calc(100%-0.5rem)] rounded-[14px] p-1">
          <div className="surface-core flex flex-wrap items-center gap-2 rounded-[10px] px-3 py-2">
            <TreeStructure size={15} className="text-acc-400" />
            <span className="text-[12px] font-medium text-zinc-200">Finding 验证链路</span>
            <span className="hidden font-mono text-[10px] text-zinc-500 sm:inline">
              {traceNodeCount} 节点 · {traceEdgeCount} 边
            </span>
            <div className="ml-auto inline-flex rounded-lg theme-surface p-0.5 ring-1">
              <button
                type="button"
                onClick={() => onChangeTraceMode("dim")}
                aria-pressed={traceMode === "dim"}
                title="淡化非链路节点"
                className={`inline-flex size-7 items-center justify-center rounded-md ${traceMode === "dim" ? "bg-white/[.1] text-acc-300" : "text-zinc-500"}`}
              >
                <Eye size={14} />
              </button>
              <button
                type="button"
                onClick={() => onChangeTraceMode("hide")}
                aria-pressed={traceMode === "hide"}
                title="隐藏非链路节点"
                className={`inline-flex size-7 items-center justify-center rounded-md ${traceMode === "hide" ? "bg-white/[.1] text-acc-300" : "text-zinc-500"}`}
              >
                <EyeSlash size={14} />
              </button>
            </div>
            <button
              type="button"
              onClick={onExitTrace}
              className="inline-flex size-7 items-center justify-center rounded-md text-zinc-500 ring-1 ring-white/[.08] hover:text-white"
              title="退出链路聚焦"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}
      <div
        className={`canvas-filter-panel nopan nodrag nowheel surface-shell rounded-[20px] p-1 ${filtersOpen ? "is-open" : "is-collapsed"}`}
      >
        {filtersOpen ? (
          <div className="surface-core rounded-[16px] px-4 py-3">
            <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-[var(--line)] pb-2.5">
              <Funnel size={15} className="shrink-0 text-acc-400" />
              <span className="shrink-0 whitespace-nowrap text-[12px] font-medium text-[var(--text)]">筛选过程节点</span>
              <span className="min-w-0 font-mono text-[10px] text-[var(--muted)]">
                {filterActive
                  ? `命中 ${matchedCount} / ${totalNodeCount}`
                  : `显示 ${visibleNodeCount} / ${totalNodeCount}`}
                {clusterCount > 0 ? ` · 收拢 ${clusterCount} 组（${clusteredNodeCount} 个）` : ""}
                {depthHiddenCount > 0 ? ` · 深度藏 ${depthHiddenCount}` : ""}
                {layeredHiddenCount > 0 ? ` · 首批隐藏 ${layeredHiddenCount}` : ""}
                {renderTruncated > 0
                  ? ` · ${fullProjectionRequested || filterActive ? "常规上限截断" : "默认批次隐藏"} ${renderTruncated}`
                  : ""}
                {manualOverrideHint}
              </span>
              {hiddenEdgesLabel && (
                <span className="canvas-hidden-edge-hint">{hiddenEdgesLabel}</span>
              )}
              {elkSkipped && (
                <span className="font-mono text-[10px] text-amber-300">大图列布局（跳过 ELK）</span>
              )}
              {filterActive && (
                <button
                  type="button"
                  onClick={onClearFilters}
                  className="ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[10px] text-[var(--muted)] ring-1 ring-[var(--line)] hover:text-[var(--text)]"
                >
                  <X size={11} /> 清除
                </button>
              )}
              <button
                type="button"
                onClick={onExportImage}
                disabled={exportingImage || visibleNodeCount === 0}
                className={`${filterActive ? "" : "ml-auto"} canvas-export-button`}
                title={exportingImage ? "正在导出 PNG" : "导出当前可见投影为 PNG"}
                aria-label={exportingImage ? "正在导出当前可见投影" : "导出当前可见投影图片"}
              >
                <DownloadSimple size={13} />
              </button>
              <button
                type="button"
                onClick={() => onSetFiltersOpen(false)}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[10px] text-[var(--muted)] ring-1 ring-[var(--line)] hover:text-[var(--text)]"
              >
                <CaretUp size={11} /> 收起
              </button>
            </div>

            {/* 深度：可手动输入上限（默认 3）；展开全部深度 / 回到默认；单节点展开在卡片上操作 */}
            <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl theme-surface px-3 py-2.5 ring-1">
              <TreeStructure size={14} className="shrink-0 text-acc-400" />
              <label className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                深度 ≤
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={graphMaxDepth}
                  step={1}
                  value={maxDepth}
                  aria-label="显示深度上限"
                  title={`显示 depth ≤ N 的节点，范围 1–${graphMaxDepth}，默认 ${DEFAULT_MAX_DEPTH}`}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === "") return;
                    const n = Number.parseInt(raw, 10);
                    if (!Number.isFinite(n)) return;
                    // 输入时夹到 [1, graphMaxDepth]；清空后不写，避免受控框被锁死
                    onChangeMaxDepth(Math.max(1, Math.min(graphMaxDepth, Math.trunc(n))));
                  }}
                  onBlur={onBlurMaxDepth}
                  className="theme-input-surface h-7 w-12 rounded-md px-1.5 text-center font-mono text-[12px] tabular-nums text-zinc-200 ring-1 outline-none focus:ring-acc-400/40 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
                <span className="tabular-nums text-zinc-600">/ {graphMaxDepth}</span>
              </label>
              <span className="mx-0.5 h-3 w-px bg-white/[.08]" />
              <button
                type="button"
                disabled={isFullyOpen || graphMaxDepth <= 1}
                onClick={onExpandAll}
                className="rounded-full px-2.5 py-1 font-mono text-[10px] text-acc-400 ring-1 ring-acc-400/25 transition-colors hover:bg-acc-400/[.08] disabled:opacity-35"
                title="展开全部深度"
              >
                展开全部深度
              </button>
              <button
                type="button"
                disabled={isDefaultCollapsed}
                onClick={onCollapseToDefault}
                className="rounded-full px-2.5 py-1 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.08] transition-colors hover:bg-white/[.05] hover:text-zinc-200 disabled:opacity-35"
                title={`回到默认：只展示前 ${DEFAULT_MAX_DEPTH} 层，并清除手动展开/收起`}
              >
                回到默认
              </button>
              {canRevealMoreProjection && (
                <button
                  type="button"
                  onClick={onRevealMoreProjection}
                  className="rounded-full px-2.5 py-1 font-mono text-[10px] text-cyan-300 ring-1 ring-cyan-300/25 transition-colors hover:bg-cyan-300/[.08]"
                  title={`按稳定顺序继续显示最多 ${Math.min(renderTruncated, VISIBLE_NODE_REVEAL_STEP)} 个节点`}
                >
                  继续显示 {Math.min(renderTruncated, VISIBLE_NODE_REVEAL_STEP)} 个
                </button>
              )}
              {clusterCount > 0 && (
                <button
                  type="button"
                  onClick={onExpandAllClusters}
                  className="rounded-full px-2.5 py-1 font-mono text-[10px] text-acc-400 ring-1 ring-acc-400/25 transition-colors hover:bg-acc-400/[.08]"
                  title={`展开当前收拢的 ${clusterCount} 个语义分组（共 ${clusteredNodeCount} 个节点）`}
                >
                  展开收拢分组 · {clusterCount}
                </button>
              )}
              {depthHiddenCount > 0 && (
                <span className="font-mono text-[10px] text-[var(--muted)]">藏 {depthHiddenCount} 个节点</span>
              )}
              {hiddenEdgesLabel && (
                <span className="canvas-hidden-edge-hint">{hiddenEdgesLabel}</span>
              )}
              {manualOverrideCount > 0 && (
                <span className="font-mono text-[10px] text-zinc-500">
                  手调 {manualOverrideCount}
                  {expandedCount > 0 ? ` · 展 ${expandedCount}` : ""}
                  {collapsedCount > 0 ? ` · 收 ${collapsedCount}` : ""}
                </span>
              )}
              <span className="w-full font-mono text-[9px] leading-relaxed text-zinc-600 sm:ml-auto sm:w-auto">
                默认深度 {DEFAULT_MAX_DEPTH}；首批总计 {DEFAULT_VISIBLE_NODE_BUDGET} 个节点；每个父节点首批 {DEFAULT_CHILD_LIMIT} 个后继；常规上限 {MAX_RENDERED_NODES}
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <SearchableMultiSelect
                label="节点类型"
                ariaLabel="节点类型"
                value={kindFilter}
                onChange={onChangeKindFilter}
                options={Object.entries(SEMANTIC_STYLE).map(([value, meta]) => ({ value, label: meta.label }))}
                placeholder="全部类型"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <SearchableMultiSelect
                label="Severity"
                ariaLabel="画布 Severity"
                value={severityFilter}
                onChange={onChangeSeverityFilter}
                options={["critical", "high", "medium", "low"].map((value) => ({ value, label: value }))}
                placeholder="全部级别"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <SearchableMultiSelect
                label="角色"
                ariaLabel="画布角色"
                value={roleFilter}
                onChange={onChangeRoleFilter}
                options={roleOptions.map((value) => ({ value, label: value }))}
                placeholder="全部角色"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <SearchableMultiSelect
                label="状态"
                ariaLabel="画布状态"
                value={statusFilter}
                onChange={onChangeStatusFilter}
                options={statusOptions.map((value) => ({ value, label: value }))}
                placeholder="全部状态"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <label className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)]">
                搜索
                <input
                  ref={searchInputRef}
                  aria-label="搜索画布节点"
                  value={query}
                  onChange={(e) => onChangeQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && filterDisplayMode === "locate" && onStepSearchMatch) {
                      e.preventDefault();
                      onStepSearchMatch(e.shiftKey ? -1 : 1);
                    }
                  }}
                  placeholder="标题 / 角色 / 内容（Enter 跳转）"
                  className="theme-input-surface min-h-10 rounded-lg px-3 py-2 text-[12px] normal-case text-[var(--text)] ring-1 placeholder:text-[var(--muted)]"
                />
              </label>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <div className="inline-flex items-center gap-1 rounded-lg theme-surface p-0.5 ring-1">
                <button
                  type="button"
                  onClick={() => onChangeFilterDisplayMode("locate")}
                  aria-pressed={filterDisplayMode === "locate"}
                  title="定位模式：高亮命中节点并飞跃定位，保持当前布局不动"
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-mono text-[10px] transition-colors ${
                    filterDisplayMode === "locate"
                      ? "bg-white/[.1] text-acc-300"
                      : "text-[var(--muted)] hover:text-[var(--text)]"
                  }`}
                >
                  <Crosshair size={12} /> 定位高亮
                </button>
                <button
                  type="button"
                  onClick={() => onChangeFilterDisplayMode("isolate")}
                  aria-pressed={filterDisplayMode === "isolate"}
                  title="隔离模式：隐藏非命中节点并重新排版"
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-mono text-[10px] transition-colors ${
                    filterDisplayMode === "isolate"
                      ? "bg-white/[.1] text-acc-300"
                      : "text-[var(--muted)] hover:text-[var(--text)]"
                  }`}
                >
                  <EyeSlash size={12} /> 仅看命中
                </button>
              </div>
              {filterDisplayMode === "isolate" && (
                <label className="flex w-fit items-center gap-2 font-mono text-[10px] text-zinc-500">
                  <input
                    type="checkbox"
                    checked={showContext}
                    onChange={(e) => onChangeShowContext(e.target.checked)}
                    className="size-4 accent-emerald-500"
                  />{" "}
                  保留命中节点的一跳上下文与任务根（仍受深度限制）
                </label>
              )}
            </div>
          </div>
        ) : (
          <div className="surface-core flex w-full items-stretch rounded-[16px]">
            <button
              type="button"
              onClick={() => onSetFiltersOpen(true)}
              className="canvas-filter-toggle flex flex-1 items-center gap-2 rounded-l-[16px] px-4 py-3 text-left text-[12px]"
              aria-expanded="false"
              aria-label={CANVAS_FILTER_TOGGLE_LABEL}
            >
              <Funnel size={15} className="shrink-0 text-acc-400" />
              <span className="canvas-filter-toggle-label">{CANVAS_FILTER_TOGGLE_LABEL}</span>
              {filterActive && (
                <span className="truncate font-mono text-[10px] text-acc-400">
                  命中 {matchedCount} / {totalNodeCount}
                </span>
              )}
              <span className="truncate font-mono text-[10px] text-[var(--muted)]">
                {depthSummary}
                {manualOverrideHint}
              </span>
              {hiddenEdgesLabel && (
                <span className="canvas-hidden-edge-hint truncate">{hiddenEdgesLabel}</span>
              )}
              <CaretDown size={12} className="ml-auto shrink-0 text-[var(--muted)]" />
            </button>
            <button
              type="button"
              onClick={onExportImage}
              disabled={exportingImage || visibleNodeCount === 0}
              className="canvas-export-button m-2 ml-0"
              title={exportingImage ? "正在导出 PNG" : "导出当前可见投影为 PNG"}
              aria-label={exportingImage ? "正在导出当前可见投影" : "导出当前可见投影图片"}
            >
              <DownloadSimple size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

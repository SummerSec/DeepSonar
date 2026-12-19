/**
 * #1698 暴露面树（Surface Tree）顶部工具与五态/三计数摘要栏。
 */
import type { CoverageItemStatus, CoverageSurfaceKind } from "@deepsonar/shared-types";
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Lock,
  RotateCw,
  Search,
  TriangleAlert,
} from "kubai-icons-react";
import { SearchableSelect } from "../SearchableSelect";
import type {
  CanvasCoverageResponse,
  CanvasSurfaceTrafficResponse,
  CoverageFrontierSummary,
} from "./surface-tree-api";
import {
  COVERAGE_STATUS_LABELS,
  COVERAGE_STATUS_ORDER,
  COVERAGE_SURFACE_KIND_LABELS,
  TRAFFIC_CAPTURE_STATE_LABELS,
  describeCoverageFiveStateSummary,
  formatSurfaceTrafficMethods,
  type SurfaceFindingsAccess,
} from "./surface-tree-model";

const SURFACE_KIND_OPTIONS: readonly CoverageSurfaceKind[] = [
  "endpoint",
  "module",
  "boundary",
  "role_matrix",
  "asset",
  "other",
];

const SURFACE_KIND_SELECT_OPTIONS = SURFACE_KIND_OPTIONS.map((kind) => ({
  value: kind,
  label: COVERAGE_SURFACE_KIND_LABELS[kind],
}));

export interface SurfaceTreeToolbarProps {
  coverageData: CanvasCoverageResponse | null;
  trafficData: CanvasSurfaceTrafficResponse | null;
  effectiveSummary: CoverageFrontierSummary;
  statusFilter: CoverageItemStatus | "";
  kindFilter: CoverageSurfaceKind | "";
  searchQuery: string;
  showTrafficOnly: boolean;
  showFindings: boolean;
  findingsAccess: SurfaceFindingsAccess;
  findingsCount: number;
  findingsTruncated: boolean;
  loading: boolean;
  hasFilters: boolean;
  hasFocus: boolean;
  canPrevPage: boolean;
  canNextPage: boolean;
  onToggleStatus: (status: CoverageItemStatus) => void;
  onKindChange: (kind: CoverageSurfaceKind | "") => void;
  onSearchChange: (value: string) => void;
  onToggleTrafficOnly: (checked: boolean) => void;
  onToggleFindings: (checked: boolean) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onClearFilters: () => void;
  onClearFocus: () => void;
  onFitView: () => void;
  onRefresh: () => void;
}

export function SurfaceTreeToolbar({
  coverageData,
  trafficData,
  effectiveSummary,
  statusFilter,
  kindFilter,
  searchQuery,
  showTrafficOnly,
  showFindings,
  findingsAccess,
  findingsCount,
  findingsTruncated,
  loading,
  hasFilters,
  hasFocus,
  canPrevPage,
  canNextPage,
  onToggleStatus,
  onKindChange,
  onSearchChange,
  onToggleTrafficOnly,
  onToggleFindings,
  onPrevPage,
  onNextPage,
  onClearFilters,
  onClearFocus,
  onFitView,
  onRefresh,
}: SurfaceTreeToolbarProps) {
  const canvasTotal = coverageData?.summary.total ?? 0;
  const filteredTotal = coverageData?.filtered_total ?? 0;
  const currentPageCount = coverageData?.items.length ?? 0;

  return (
    <div className="st-toolbar">
      <div className="st-summary-row">
        <div className="st-five-state-group" role="group" aria-label="覆盖前沿五态统计">
          {COVERAGE_STATUS_ORDER.map((status) => {
            const count = effectiveSummary[status];
            const selected = statusFilter === status;
            return (
              <button
                key={status}
                type="button"
                aria-pressed={selected}
                onClick={() => onToggleStatus(status)}
                className={`st-state-pill${selected ? " is-active" : ""}`}
                data-testid={`coverage-status-pill-${status}`}
              >
                <span className={`st-state-dot is-${status}`} aria-hidden="true" />
                <span>{COVERAGE_STATUS_LABELS[status]}</span>
                <strong>{coverageData ? count : "—"}</strong>
              </button>
            );
          })}
        </div>

        <div className="st-count-trio" data-testid="surface-count-trio">
          <span>
            画布总数 <strong>{coverageData ? canvasTotal : "—"}</strong>
          </span>
          <span>
            筛选结果 <strong>{coverageData ? filteredTotal : "—"}</strong>
          </span>
          <span>
            当前页 <strong>{coverageData ? currentPageCount : "—"}</strong> 条
          </span>
          {coverageData && (canPrevPage || canNextPage) && (
            <span className="inline-flex items-center gap-1">
              <button
                type="button"
                className="st-btn"
                disabled={!canPrevPage || loading}
                onClick={onPrevPage}
                aria-label="上一页覆盖条目"
              >
                <ChevronLeft size={13} trigger="auto" />
                上一页
              </button>
              <button
                type="button"
                className="st-btn"
                disabled={!canNextPage || loading}
                onClick={onNextPage}
                aria-label="下一页覆盖条目"
              >
                下一页
                <ChevronRight size={13} trigger="auto" />
              </button>
            </span>
          )}
        </div>
      </div>

      {/* 五态保真收口状态一行明示（不把受阻/已排除合并为已测） */}
      {coverageData && (
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--muted)]"
          data-testid="surface-five-state-caption"
        >
          <span>覆盖前沿：{describeCoverageFiveStateSummary(effectiveSummary)}</span>
          {trafficData && (() => {
            const unmatchedMethodsText = formatSurfaceTrafficMethods(trafficData.unmatched_summary?.methods);
            const unmatchedCount = trafficData.unmatched_observations ?? 0;
            const captureSuffix = `${TRAFFIC_CAPTURE_STATE_LABELS[trafficData.capture_state]}${trafficData.truncated ? "，已按上限截断" : ""}`;
            if (trafficData.total_paths === 0 && trafficData.total_observations > 0) {
              return (
                <span>
                  流量观测（只读合计）：共 {trafficData.total_observations} 次（无公开模板来源，不展开路径
                  {unmatchedMethodsText ? `；方法 ${unmatchedMethodsText}` : ""}；{captureSuffix}）
                </span>
              );
            }
            return (
              <span>
                流量观测（只读）：已匹配公开模板 {trafficData.total_paths} 条 · {trafficData.matched_observations ?? trafficData.total_observations} 次
                {unmatchedCount > 0
                  ? `；未定列未知路径合计 ${unmatchedCount} 次${unmatchedMethodsText ? `（方法 ${unmatchedMethodsText}，不展开原始路径）` : "（不展开原始路径）"}`
                  : ""}
                （{captureSuffix}）
              </span>
            );
          })()}
        </div>
      )}

      {/* 筛选、分层开关与视口操作 */}
      <div className="st-controls-row">
        <label className="st-search-wrap">
          <Search size={13} trigger="none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="按路径、主机或标题筛选"
            aria-label="筛选暴露面节点"
            className="st-search-input"
          />
        </label>

        <SearchableSelect
          value={kindFilter}
          onChange={(next) => onKindChange(next as CoverageSurfaceKind | "")}
          options={SURFACE_KIND_SELECT_OPTIONS}
          placeholder="全部分类"
          ariaLabel="按暴露面分类筛选"
          searchable={false}
          clearable
          className="st-select"
        />

        <label className="st-toggle-label">
          <input
            type="checkbox"
            checked={showTrafficOnly}
            onChange={(event) => onToggleTrafficOnly(event.target.checked)}
          />
          显示仅流量观测路径
        </label>

        {findingsAccess === "allowed" ? (
          <label className="st-toggle-label">
            <input
              type="checkbox"
              checked={showFindings}
              onChange={(event) => onToggleFindings(event.target.checked)}
            />
            显示发现（{findingsCount}{findingsTruncated ? "+" : ""}）
          </label>
        ) : findingsAccess === "forbidden" ? (
          <span className="st-restricted-chip" data-testid="surface-findings-forbidden">
            <Lock size={12} trigger="none" />
            发现：无权限查看
          </span>
        ) : (
          <span className="st-restricted-chip" data-testid="surface-findings-unavailable">
            <TriangleAlert size={12} trigger="none" />
            发现关联暂不可用
          </span>
        )}

        <div className="st-actions-group">
          {hasFilters && (
            <button type="button" className="st-btn" onClick={onClearFilters}>
              清空筛选
            </button>
          )}
          {hasFocus && (
            <button type="button" className="st-btn" onClick={onClearFocus}>
              清除高亮
            </button>
          )}
          <button
            type="button"
            className="st-btn"
            onClick={onFitView}
            aria-label="适配全图"
          >
            <Compass size={13} trigger="auto" />
            适配全图
          </button>
          <button
            type="button"
            className="st-btn"
            disabled={loading}
            onClick={onRefresh}
            aria-label="刷新暴露面树"
          >
            <RotateCw size={13} trigger="auto" />
            {loading ? "加载中…" : "刷新"}
          </button>
        </div>
      </div>
    </div>
  );
}

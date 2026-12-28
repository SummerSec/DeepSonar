import type { TrafficQueryResponse, TrafficSearchWindowMeta } from "../traffic-audit-api";

export function formatTrafficSearchWindowNotice(window: TrafficSearchWindowMeta): string {
  const unscanned = Math.max(0, window.total_candidates - window.scanned_records);
  return `搜索范围不完整：仅检查了最新的 ${window.scanned_records} / ${window.total_candidates} 条记录（固定按最新窗口扫描，切换排序不改变检查范围），尚有 ${unscanned} 条更早记录未扫描；请缩小时间或范围筛选。`;
}

export function formatTrafficEmptyStateMessage(
  data: Pick<TrafficQueryResponse, "items" | "search_window"> | null,
  stateMeta: { label: string; hint: string } | null,
): string {
  const win = data?.search_window;
  if (win?.truncated) {
    const unscanned = Math.max(0, win.total_candidates - win.scanned_records);
    return `在最新的 ${win.scanned_records} / ${win.total_candidates} 条记录中未命中（尚有 ${unscanned} 条更早记录未扫描），请缩小时间、主机或任务范围后重试。`;
  }
  if (win && win.scanned_records > 0) {
    return `在当前范围全部 ${win.scanned_records} 条候选记录中未找到匹配该筛选条件的流量。`;
  }
  return stateMeta ? `${stateMeta.label}：${stateMeta.hint}` : "当前筛选下没有流量记录";
}

export function TrafficSearchWindowNotice({ window: win }: { window?: TrafficSearchWindowMeta }) {
  if (!win?.truncated) return null;
  return (
    <div role="status" className="traffic-alert-banner is-warn" data-search-truncated="true">
      <span>{formatTrafficSearchWindowNotice(win)}</span>
    </div>
  );
}

export function TrafficPaginationDriftNotice({
  baselineTotal,
  currentTotal,
  loadedCount,
  onRefresh,
}: {
  baselineTotal: number | null;
  currentTotal: number | null;
  loadedCount: number;
  onRefresh: () => void;
}) {
  if (baselineTotal === null || currentTotal === null || baselineTotal === currentTotal) return null;
  return (
    <div role="status" className="traffic-alert-banner is-warn flex flex-wrap items-center justify-between gap-2" data-pagination-drift="true">
      <span>
        浏览期间实时列表总数已变化（首屏 {baselineTotal} → 当前 {currentTotal}，已载 {loadedCount} 条）；后续翻页已按稳定游标衔接（未因页间删除或过期跳漏），但已加载页不自动同步新增或删除，完整核对请刷新重查。
      </span>
      <button type="button" className="traffic-btn" onClick={onRefresh}>
        刷新重查
      </button>
    </div>
  );
}

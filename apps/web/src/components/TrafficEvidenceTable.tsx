import { Fragment, type MutableRefObject, type RefObject } from "react";
import { Link } from "react-router-dom";
import {
  TRAFFIC_CAPTURE_STATUS_LABEL,
  TRAFFIC_CLASS_LABEL,
  TRAFFIC_MATCH_LOCATION_LABEL,
  buildTrafficEvidenceTaskLink,
  trafficStatusBadgeTone,
  type TrafficEvidenceRecord,
  type TrafficRawPayloadResponse,
} from "../traffic-audit-api";
import { TrafficEvidenceDetailPane } from "./TrafficEvidenceDetailPane";
import type { TableDensity } from "./interactions/TableViewControls";

export interface TrafficEvidenceTableProps {
  scope: "task" | "project" | "global";
  items: readonly TrafficEvidenceRecord[];
  showCol: (key: string) => boolean;
  visibleColCount: number;
  density: TableDensity;
  sortDir: "asc" | "desc";
  renderedSortDir: "asc" | "desc";
  onToggleSortDir: () => void;
  selectedId: string | null;
  detailLayout: "inline" | "split";
  detailPanelId: string;
  detailSectionRef: RefObject<HTMLElement | null>;
  detailHeadingRef: RefObject<HTMLHeadingElement | null>;
  triggerRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
  detail: TrafficEvidenceRecord | null;
  detailLoading: boolean;
  rawPayload: TrafficRawPayloadResponse | null;
  rawLoading: boolean;
  rawError: string | null;
  onOpenDetail: (id: string) => void;
  onCloseDetail: (options: { restoreFocus: boolean }) => void;
  onReloadList: () => void;
  loadMoreError: string | null;
  hasMore: boolean;
  hasNextCursor: boolean;
  loadingMore: boolean;
  effectiveTotal: number | null;
  loadedPages: number;
  loadMoreSentinelRef: (node: HTMLDivElement | null) => void;
  onLoadMore: () => void;
}

export function TrafficEvidenceTable({
  scope,
  items,
  showCol,
  visibleColCount,
  density,
  sortDir,
  renderedSortDir,
  onToggleSortDir,
  selectedId,
  detailLayout,
  detailPanelId,
  detailSectionRef,
  detailHeadingRef,
  triggerRefs,
  detail,
  detailLoading,
  rawPayload,
  rawLoading,
  rawError,
  onOpenDetail,
  onCloseDetail,
  onReloadList,
  loadMoreError,
  hasMore,
  hasNextCursor,
  loadingMore,
  effectiveTotal,
  loadedPages,
  loadMoreSentinelRef,
  onLoadMore,
}: TrafficEvidenceTableProps) {
  return (
    <div className={`flex flex-col gap-3${density === "compact" ? " ds-density-compact" : ""}`}>
      <div className="traffic-table-wrap">
        <div className="traffic-table-scroll">
          <table className="traffic-table">
            <thead>
              <tr>
                <th aria-sort={renderedSortDir === "asc" ? "ascending" : "descending"}>
                  <button
                    type="button"
                    className="traffic-sort-btn"
                    onClick={onToggleSortDir}
                    aria-label={sortDir === "desc" ? "按时间降序排列，点击切换升序" : "按时间升序排列，点击切换降序"}
                    title={sortDir === "desc" ? "当前按时间倒序（最新在前），点击切为升序" : "当前按时间升序（最早在前），点击切为倒序"}
                  >
                    <span>时间</span>
                    <span aria-hidden="true" className="font-mono text-[11px]">{sortDir === "desc" ? "↓" : "↑"}</span>
                  </button>
                </th>
                {showCol("protocol") && <th>协议</th>}
                <th>请求目标</th>
                {showCol("status") && <th>状态</th>}
                {scope !== "task" && showCol("source") && <th>{scope === "global" ? "来源" : "来源任务"}</th>}
                {showCol("attribution") && <th>归属</th>}
                {showCol("capture") && <th>采集</th>}
                {showCol("path") && <th>路径（目标 → 出口）</th>}
                <th className="traffic-col-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const active = selectedId === item.id;
                const targetDisplay = `${item.method ? `${item.method} ` : ""}${item.target_host ?? "—"}${item.target_port ? `:${item.target_port}` : ""}${item.path_query ?? ""}`;
                const pathDisplay = `${item.observed_target_ip} → ${item.observed_egress_ip}`;
                return (
                  <Fragment key={item.id}>
                    <tr
                      onClick={() => {
                        if (typeof window !== "undefined" && window.getSelection?.()?.toString()) return;
                        if (active) onCloseDetail({ restoreFocus: true });
                        else onOpenDetail(item.id);
                      }}
                      aria-selected={active}
                      className={`traffic-table-row ${active ? "is-selected" : ""}`}
                    >
                      <td title={item.observed_at} className="whitespace-nowrap font-mono text-[12px] text-[var(--muted)]">
                        {item.observed_at.slice(11, 19)}
                      </td>
                      {showCol("protocol") && (
                        <td className="whitespace-nowrap">
                          <span className="traffic-badge">{item.protocol.toUpperCase()}</span>
                          <div className="mt-1 text-[11px] text-[var(--muted)]">
                            {TRAFFIC_CLASS_LABEL[item.traffic_class] ?? item.traffic_class}
                          </div>
                        </td>
                      )}
                      <td title={targetDisplay} className="traffic-col-target">
                        <div className="truncate font-mono text-[12px] text-[var(--text)]">
                          {item.method && <span className="mr-1.5 font-semibold text-[var(--accent)]">{item.method}</span>}
                          {item.target_host ?? "—"}
                          {item.target_port ? `:${item.target_port}` : ""}
                          {item.path_query ?? ""}
                        </div>
                        {item.matched_in && item.matched_in.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {item.matched_in.map((loc) => (
                              <span key={loc} className="traffic-badge is-info text-[10px]">
                                命中 {TRAFFIC_MATCH_LOCATION_LABEL[loc] ?? loc}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      {showCol("status") && (
                        <td className="whitespace-nowrap">
                          <span className={`traffic-badge ${trafficStatusBadgeTone(item.status_code)}`}>
                            {item.status_code ?? (item.dns_evidence ? String(item.dns_evidence.rcode ?? "—") : "—")}
                          </span>
                        </td>
                      )}
                      {scope !== "task" && showCol("source") && (
                        <td className="traffic-col-source" onClick={(e) => e.stopPropagation()}>
                          {scope === "global" && (
                            <div className="truncate text-[12px] font-medium text-[var(--text)]" title={item.project_name ?? item.project_id}>
                              {item.project_name ?? item.project_id.slice(0, 8)}
                            </div>
                          )}
                          <Link
                            to={buildTrafficEvidenceTaskLink(item.project_id, item.canvas_id, item.id)}
                            className="block truncate text-[11px] text-[var(--muted)] hover:text-[var(--accent)]"
                            title={item.canvas_title ?? item.canvas_id}
                          >
                            {item.canvas_title ?? item.canvas_id.slice(0, 8)}
                          </Link>
                        </td>
                      )}
                      {showCol("attribution") && (
                        <td
                          className="whitespace-nowrap"
                          title={`Job ${item.job_id} / Attempt ${item.attempt_id}`}
                        >
                          <div className={`font-mono text-[12px] ${item.attribution_status === "unknown" ? "text-[var(--badge-warn)]" : "text-[var(--text)]"}`}>
                            {item.agent_instance_id ?? "归属未知"}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
                            {item.job_role_name ?? item.job_type ?? item.job_id.slice(0, 8)}
                            {" · "}
                            {item.attempt_no != null ? `#${item.attempt_no}` : item.attempt_id.slice(0, 6)}
                          </div>
                        </td>
                      )}
                      {showCol("capture") && (
                        <td className="whitespace-nowrap" title={item.capture_status}>
                          <span className={`traffic-badge ${item.capture_status === "complete" ? "is-ok" : "is-warn"}`}>
                            {TRAFFIC_CAPTURE_STATUS_LABEL[item.capture_status] ?? item.capture_status}
                          </span>
                          {item.visibility_reason && (
                            <div className="mt-0.5 max-w-[120px] truncate text-[11px] text-[var(--muted)]" title={item.visibility_reason}>
                              {item.visibility_reason}
                            </div>
                          )}
                        </td>
                      )}
                      {showCol("path") && (
                        <td title={pathDisplay} className="traffic-col-path whitespace-nowrap font-mono text-[12px] text-[var(--muted)]">
                          <div className="truncate">
                            <span className={item.observed_target_ip === "unknown" ? "text-[var(--badge-warn)]" : "text-[var(--text)]"}>
                              {item.observed_target_ip}
                            </span>
                            {" → "}
                            <span>{item.observed_egress_ip}</span>
                          </div>
                        </td>
                      )}
                      <td className="traffic-col-actions" onClick={(e) => e.stopPropagation()}>
                        <div className="traffic-row-actions">
                          <button
                            type="button"
                            ref={(el) => {
                              if (el) triggerRefs.current.set(item.id, el);
                              else triggerRefs.current.delete(item.id);
                            }}
                            aria-expanded={active}
                            aria-controls={active ? detailPanelId : undefined}
                            aria-label={`${active ? "收起" : "查看"}流量详情：${targetDisplay}`}
                            onClick={() => {
                              if (active) onCloseDetail({ restoreFocus: false });
                              else onOpenDetail(item.id);
                            }}
                            className={`traffic-row-detail-btn ${active ? "is-active" : ""}`}
                          >
                            {active ? "收起" : "详情"}
                          </button>
                          <Link
                            to={buildTrafficEvidenceTaskLink(item.project_id, item.canvas_id, item.id)}
                            className="ds-field-link text-[12px]"
                            title="跳转到来源任务"
                          >
                            任务
                          </Link>
                        </div>
                      </td>
                    </tr>
                    {active && detailLayout === "inline" && (
                      <tr className="traffic-detail-row">
                        <td colSpan={visibleColCount} className="traffic-detail-cell">
                          <div className="traffic-detail-inline-frame">
                            <TrafficEvidenceDetailPane
                              id={detailPanelId}
                              sectionRef={detailSectionRef}
                              headingRef={detailHeadingRef}
                              detail={detail}
                              loading={detailLoading}
                              rawPayload={rawPayload}
                              rawLoading={rawLoading}
                              rawError={rawError}
                              onClose={() => onCloseDetail({ restoreFocus: true })}
                              onDeleted={onReloadList}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {loadMoreError && (
        <div role="alert" className="ds-inline-alert">
          加载更多流量失败：{loadMoreError}
        </div>
      )}

      {hasMore && hasNextCursor && (
        <div ref={loadMoreSentinelRef} data-infinite-sentinel="traffic" className="flex justify-center">
          <button
            type="button"
            disabled={loadingMore}
            onClick={onLoadMore}
            className="traffic-btn"
          >
            {loadingMore
              ? "加载中…"
              : effectiveTotal !== null
                ? `加载更多（${items.length} / ${effectiveTotal}）`
                : `加载更多（已载 ${items.length} 条）`}
          </button>
        </div>
      )}

      {loadedPages > 1 && (
        <p className="text-center text-[12px] text-[var(--muted)]" data-live-pagination-note="true">
          按稳定游标加载的实时列表（非冻结全量证据快照），如需最新全量视图请点击刷新。
        </p>
      )}
    </div>
  );
}

import { ArrowRight, ChevronDown, ChevronRight, Download } from "kubai-icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, type ProjectFindingReportItem } from "./api";
import { partitionFindingReportsByDisposition } from "./report-attention-view";
import {
  DELIVERABLE_STATUS_LABEL,
  FINDING_REPORT_LIST_EMPTY,
  findingItemDeliverableStatus,
  findingReportRowKey,
  reportEvidenceSnapshotAt,
} from "./report-views";
import { SEVERITY_COLOR } from "./semantics";
import { EmptyState, StatusBadge, formatTime } from "./ui";

export function FindingReportList({
  items,
  onOpenFinding,
  findingHref,
}: {
  items: ProjectFindingReportItem[];
  onOpenFinding?: (findingId: string) => void;
  findingHref?: (findingId: string) => string;
}) {
  const [showDisposed, setShowDisposed] = useState(false);

  if (items.length === 0) {
    return <EmptyState title={FINDING_REPORT_LIST_EMPTY.title} hint={FINDING_REPORT_LIST_EMPTY.hint} />;
  }

  const { active, disposed } = partitionFindingReportsByDisposition(items);
  const renderList = (list: ProjectFindingReportItem[]) => (
    <ul className="rpt-list">
      {list.map((item) => {
        const report = item.report;
        const href = findingHref?.(item.finding_id);
        const status = findingItemDeliverableStatus(item);
        return (
          <li key={findingReportRowKey(item)} className="rpt-row">
            <div className="rpt-row-main">
              <div className="rpt-row-leading">
                <span
                  className="font-mono text-[11px] font-medium uppercase"
                  style={{ color: SEVERITY_COLOR[item.severity ?? ""] ?? "var(--muted)" }}
                >
                  {item.severity ?? "未评分"}
                </span>
              </div>
              <div className="rpt-row-body">
                <div className="rpt-row-title">{item.title}</div>
                {report && (
                  <div className="rpt-row-meta">
                    v{report.version} · {formatTime(reportEvidenceSnapshotAt(report))}
                  </div>
                )}
              </div>
              <div className="rpt-row-trailing">
                <StatusBadge status={item.verify_status} compact />
                <StatusBadge status={status} />
                {!report && (
                  <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                    {DELIVERABLE_STATUS_LABEL.not_yet_generated}
                  </span>
                )}
                {report && status === "readable" && (
                  <button
                    type="button"
                    onClick={() => void api.downloadReport(report.id, "markdown")}
                    className="rpt-action-btn"
                  >
                    <Download size={13} trigger="auto" /> 下载
                  </button>
                )}
                {report && status === "failed" && (
                  <span className="text-[11px]" style={{ color: "var(--badge-failed)" }}>生成失败</span>
                )}
                {href ? (
                  <Link to={href} className="rpt-action-btn">
                    打开 <ArrowRight size={13} trigger="auto" />
                  </Link>
                ) : onOpenFinding ? (
                  <button type="button" onClick={() => onOpenFinding(item.finding_id)} className="rpt-action-btn">
                    打开 <ArrowRight size={13} trigger="auto" />
                  </button>
                ) : null}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className="flex flex-col gap-3">
      {active.length > 0 ? (
        renderList(active)
      ) : (
        <EmptyState
          title="当前没有待跟进漏洞报告"
          hint={`共 ${disposed.length} 条已归档或标记为误报的漏洞报告已收敛到下方，内容与下载保持完整。`}
        />
      )}
      {disposed.length > 0 && (
        <section className="attn-bucket" aria-label="已处置漏洞报告">
          <button
            type="button"
            className="attn-bucket-toggle"
            aria-expanded={showDisposed}
            onClick={() => setShowDisposed((prev) => !prev)}
          >
            {showDisposed ? <ChevronDown size={14} trigger="none" /> : <ChevronRight size={14} trigger="none" />}
            <span className="attn-bucket-title">已处置漏洞报告</span>
            <span className="rpt-section-count tabular-nums">{disposed.length}</span>
            <span className="attn-bucket-hint">已归档或标记为误报的漏洞报告</span>
          </button>
          {showDisposed && <div className="attn-bucket-body">{renderList(disposed)}</div>}
        </section>
      )}
    </div>
  );
}

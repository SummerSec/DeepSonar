import { ArrowRight, Download } from "kubai-icons-react";
import { Link } from "react-router-dom";
import { api, type ProjectFindingReportItem } from "./api";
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
  if (items.length === 0) {
    return <EmptyState title={FINDING_REPORT_LIST_EMPTY.title} hint={FINDING_REPORT_LIST_EMPTY.hint} />;
  }

  return (
    <ul className="rpt-list">
      {items.map((item) => {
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
}

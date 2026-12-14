import { CaretRight } from "@phosphor-icons/react";
import { useId, useMemo, useState } from "react";
import type { TrafficCaptureSessionItem } from "../traffic-audit-api";

export interface TrafficAlertReasonGroup {
  reason: string;
  count: number;
  dropped: number;
}

export interface TrafficAlertSummary {
  sessionCount: number;
  totalDropped: number;
  reasonGroups: TrafficAlertReasonGroup[];
}

export function summarizeTrafficSessionAlerts(
  sessions: readonly TrafficCaptureSessionItem[],
): TrafficAlertSummary {
  const byReason = new Map<string, TrafficAlertReasonGroup>();
  let totalDropped = 0;
  for (const session of sessions) {
    const dropped = Math.max(0, Number(session.records_dropped) || 0);
    totalDropped += dropped;
    const reason = (session.alert_message ?? session.alert_code ?? session.status).trim() || session.status;
    const current = byReason.get(reason);
    if (current) {
      current.count += 1;
      current.dropped += dropped;
    } else {
      byReason.set(reason, { reason, count: 1, dropped });
    }
  }
  const reasonGroups = [...byReason.values()].sort(
    (a, b) => b.count - a.count || b.dropped - a.dropped || a.reason.localeCompare(b.reason),
  );
  return {
    sessionCount: sessions.length,
    totalDropped,
    reasonGroups,
  };
}

export function TrafficSessionAlertBanner({
  sessions,
}: {
  sessions: readonly TrafficCaptureSessionItem[];
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const summary = useMemo(() => summarizeTrafficSessionAlerts(sessions), [sessions]);

  if (summary.sessionCount === 0) return null;

  const topReasons = summary.reasonGroups.slice(0, 3);
  const extraReasonCount = Math.max(0, summary.reasonGroups.length - topReasons.length);

  return (
    <div role="status" className="ds-inline-warn traffic-alert-banner">
      <div className="traffic-alert-head">
        <div className="traffic-alert-summary">
          <span className="traffic-alert-title">
            {summary.sessionCount} 个采集会话告警
            {summary.totalDropped > 0 ? ` · 共丢弃 ${summary.totalDropped} 条` : ""}
          </span>
          <div className="traffic-alert-chips">
            {topReasons.map((group) => (
              <span
                key={group.reason}
                className="traffic-alert-chip"
                title={`${group.reason}（${group.count} 会话，丢弃 ${group.dropped} 条）`}
              >
                <span className="traffic-alert-chip-text">{group.reason}</span>
                <span className="traffic-alert-chip-count">×{group.count}</span>
              </span>
            ))}
            {extraReasonCount > 0 && (
              <span className="traffic-alert-chip is-more">+{extraReasonCount} 类</span>
            )}
          </div>
        </div>
        <button
          type="button"
          className="traffic-alert-toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((current) => !current)}
        >
          <CaretRight
            size={13}
            weight="bold"
            aria-hidden="true"
            className={`traffic-alert-caret${expanded ? " is-open" : ""}`}
          />
          <span>{expanded ? "收起明细" : `查看明细（${summary.sessionCount}）`}</span>
        </button>
      </div>

      {expanded && (
        <div id={listId} className="traffic-alert-list" role="list" aria-label="采集会话告警明细">
          {sessions.map((session) => {
            const detailText = session.alert_message ?? session.alert_code ?? session.status;
            return (
              <div key={session.id} role="listitem" className="traffic-alert-row">
                <span className="traffic-alert-status">[{session.status}]</span>
                <span
                  className="traffic-alert-ids"
                  title={`Job ${session.job_id} / Attempt ${session.attempt_id}`}
                >
                  job:{session.job_id.slice(0, 8)} / att:{session.attempt_id.slice(0, 8)}
                </span>
                <span className="traffic-alert-msg">{detailText}</span>
                <span className="traffic-alert-dropped">丢弃 {session.records_dropped} 条</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

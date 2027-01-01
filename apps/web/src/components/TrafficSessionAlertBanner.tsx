import { CaretRight } from "@phosphor-icons/react";
import { useId, useMemo, useState } from "react";
import type { TrafficCaptureSessionItem } from "../traffic-audit-api";

/** 与调度器 queryTrafficEvidence 的 traffic_capture_sessions LIMIT 100 保持一致。 */
export const TRAFFIC_SESSION_SAMPLE_LIMIT = 100;

export interface TrafficAlertReasonGroup {
  reason: string;
  count: number;
  dropped: number;
}

const ALERT_CODE_LABELS: Readonly<Record<string, string>> = {
  reaper_terminated: "任务终止后由清理器补结",
  boot_reconcile_orphan: "调度器重启后补结",
  shipper_dropped: "采集传输丢弃记录",
};

const RECONCILE_SUFFIX_RE = /\s*\(ended_at=([^;)]+)(?:;\s*reconciled_at=([^)]+))?\)\s*$/u;
const END_SOURCES: Readonly<Record<string, string>> = {
  session_existing: "会话原结束时间",
  attempt_finished_at: "本次执行结束时间",
  job_finished_at: "作业结束时间",
  reconcile_time: "补结时间",
};
const SHIPPER_DROPPED_FALLBACK_RE = /^sidecar (?:dropped \d+ traffic|shipper dropped \d+) record\(s\)$/u;

function resolveAlertGroupLabel(session: TrafficCaptureSessionItem): string {
  const code = (session.alert_code ?? "").trim();
  if (code === "reaper_terminated" || code === "boot_reconcile_orphan") {
    return ALERT_CODE_LABELS[code]!;
  }
  const rawMessage = (session.alert_message ?? "").trim();
  const stripped = rawMessage.replace(RECONCILE_SUFFIX_RE, "").trim();
  if (stripped) {
    if (stripped === "closed by reaper after job/attempt termination") {
      return ALERT_CODE_LABELS.reaper_terminated!;
    }
    if (stripped === "closed by boot reconcile after job/attempt termination") {
      return ALERT_CODE_LABELS.boot_reconcile_orphan!;
    }
    if (SHIPPER_DROPPED_FALLBACK_RE.test(stripped)) {
      return ALERT_CODE_LABELS.shipper_dropped!;
    }
    return stripped;
  }
  if (code && ALERT_CODE_LABELS[code]) return ALERT_CODE_LABELS[code]!;
  return code || session.status;
}

function alertDetail(session: TrafficCaptureSessionItem): string {
  const message = session.alert_message?.trim() ?? "";
  const suffix = RECONCILE_SUFFIX_RE.exec(message);
  const reason = message.replace(RECONCILE_SUFFIX_RE, "").trim();
  const label = reason && !SHIPPER_DROPPED_FALLBACK_RE.test(reason)
    && reason !== "closed by reaper after job/attempt termination"
    && reason !== "closed by boot reconcile after job/attempt termination"
    ? reason : resolveAlertGroupLabel(session);
  if (!suffix) return label;
  const source = END_SOURCES[suffix[1]!] ?? "未知";
  return [label, `结束时间来源：${source}`, suffix[2] && `补结时间：${suffix[2]}`].filter(Boolean).join(" · ");
}

export interface TrafficAlertSummary {
  loadedSessionCount: number;
  sampleLimit: number;
  windowMayBeTruncated: boolean;
  alertedSessions: TrafficCaptureSessionItem[];
  sessionCount: number;
  totalDropped: number;
  reasonGroups: TrafficAlertReasonGroup[];
}

export function isAlertedTrafficSession(session: TrafficCaptureSessionItem): boolean {
  return Boolean(session.alert_code) || session.records_dropped > 0;
}

export function summarizeTrafficSessionAlerts(
  allSessions: readonly TrafficCaptureSessionItem[],
  sampleLimit = TRAFFIC_SESSION_SAMPLE_LIMIT,
): TrafficAlertSummary {
  const alertedSessions = allSessions.filter(isAlertedTrafficSession);
  const byReason = new Map<string, TrafficAlertReasonGroup>();
  let totalDropped = 0;
  for (const session of alertedSessions) {
    const dropped = Math.max(0, Number(session.records_dropped) || 0);
    totalDropped += dropped;
    const reason = resolveAlertGroupLabel(session);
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
    loadedSessionCount: allSessions.length,
    sampleLimit,
    windowMayBeTruncated: allSessions.length >= sampleLimit,
    alertedSessions,
    sessionCount: alertedSessions.length,
    totalDropped,
    reasonGroups,
  };
}

export function TrafficSessionAlertBanner({
  sessions,
  sampleLimit = TRAFFIC_SESSION_SAMPLE_LIMIT,
}: {
  sessions: readonly TrafficCaptureSessionItem[];
  sampleLimit?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const summary = useMemo(
    () => summarizeTrafficSessionAlerts(sessions, sampleLimit),
    [sessions, sampleLimit],
  );

  if (summary.sessionCount === 0 && !summary.windowMayBeTruncated) return null;

  if (summary.sessionCount === 0 && summary.windowMayBeTruncated) {
    return (
      <section className="traffic-alert-banner is-window-note" aria-label="采集会话窗口说明">
        <div className="traffic-alert-head">
          <div className="traffic-alert-summary">
            <span role="status" className="traffic-alert-title">
              最近 {summary.loadedSessionCount} 个采集会话无告警（更早会话未统计）
            </span>
          </div>
        </div>
      </section>
    );
  }

  const topReasons = summary.reasonGroups.slice(0, 3);
  const extraReasonCount = Math.max(0, summary.reasonGroups.length - topReasons.length);
  const droppedText = summary.totalDropped > 0
    ? summary.windowMayBeTruncated
      ? ` · 窗口内丢弃 ${summary.totalDropped} 条`
      : ` · 丢弃 ${summary.totalDropped} 条`
    : "";
  const windowSuffix = summary.windowMayBeTruncated ? "（更早会话未统计）" : "";
  const headline = `最近 ${summary.loadedSessionCount} 个采集会话中有 ${summary.sessionCount} 个告警${droppedText}${windowSuffix}`;

  return (
    <section className="ds-inline-warn traffic-alert-banner" aria-label="采集会话告警">
      <div className="traffic-alert-head">
        <div className="traffic-alert-summary">
          <span role="status" className="traffic-alert-title">{headline}</span>
          <div className="traffic-alert-chips">
            {topReasons.map((group) => (
              <span
                key={group.reason}
                className="traffic-alert-chip"
                title={`${group.reason}（窗口内 ${group.count} 会话，丢弃 ${group.dropped} 条）`}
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
        <div
          id={listId}
          tabIndex={0}
          role="region"
          aria-label="采集会话告警明细（可聚焦后使用方向键或 Page Down 滚动）"
          className="traffic-alert-list"
        >
          <div role="list">
            {summary.alertedSessions.map((session) => {
              const detailText = alertDetail(session);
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
        </div>
      )}
    </section>
  );
}

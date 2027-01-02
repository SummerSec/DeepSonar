import { Link } from "react-router-dom";
import type { DispositionHistoryEntry } from "./api";
import { AuditTimelineList } from "./components/interactions/AuditTimelineList";
import { DISPOSITION_OPTIONS, formatTime } from "./ui";

/**
 * #1264：逐次人工处置与各自追加的证据。
 *
 * 数据来自 `GET /findings/:id` 的 `disposition_history`（后端按 `finding.disposition`
 * 审计记录逐条汇总）。没有该字段（无 tasks:read）时整段不渲染。
 */
export function FindingDispositionHistory({ history, projectId }: {
  history?: DispositionHistoryEntry[];
  projectId: string;
}) {
  if (!history || history.length === 0) return null;
  return (
    <div className="mt-3 space-y-2 border-t border-[var(--line)] pt-3 text-[11px] leading-4">
      <p className="font-medium text-[var(--muted)]">逐次人工处置</p>
      <AuditTimelineList
        ariaLabel="人工处置审计时间轴"
        items={history.map((entry, index) => {
          const label = DISPOSITION_OPTIONS.find((option) => option.value === entry.disposition)?.label ?? entry.disposition;
          const original = entry.disposition === "duplicate" ? entry.duplicate_of : null;
          const hasDetails = Boolean(original || entry.note || entry.evidence.length > 0);
          return {
            id: `${entry.at ?? index}-${index}`,
            title: label,
            actor: entry.by ?? undefined,
            timestamp: entry.at ? formatTime(entry.at) : undefined,
            summary: entry.note?.trim() || (original ? `原记录 ${original.slice(0, 8)}`
              : entry.evidence.length > 0 ? `附加 ${entry.evidence.length} 条证据` : undefined),
            dotColor: entry.disposition === "confirmed_vuln" ? "var(--badge-failed)" : entry.disposition === "rejected_fp" ? "var(--badge-pending)" : "var(--accent)",
            defaultOpen: index === 0 && hasDetails,
            details: hasDetails ? (
              <div className="space-y-2">
                {original && <Link to={`/projects/${projectId}/findings?finding=${original}`} className="text-[var(--accent)] underline">
                  原记录 {original.slice(0, 8)}
                </Link>}
                {entry.note && <p className="whitespace-pre-wrap text-[12px] text-[var(--text)]">{entry.note}</p>}
                {entry.evidence.length > 0 && (
                  <ul className="space-y-1">
                    {entry.evidence.map((item) => (
                      <li key={item.evidence_id} className="text-[var(--muted)]">
                        {item.canvas_id ? (
                          <Link to={`/projects/${projectId}/tasks/${item.canvas_id}`} className="text-[var(--accent)] underline">
                            {item.statement ?? item.evidence_id}
                          </Link>
                        ) : (item.statement ?? item.evidence_id)}
                        <span className="opacity-75"> · {item.kind}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : undefined,
          };
        })}
      />
    </div>
  );
}

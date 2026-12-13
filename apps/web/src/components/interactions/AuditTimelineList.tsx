import { CaretDown } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";

export interface AuditTimelineItem {
  id: string;
  title: string;
  badge?: ReactNode;
  actor?: string;
  timestamp?: string;
  summary?: string;
  dotColor?: string;
  details?: ReactNode;
  defaultOpen?: boolean;
}

export interface AuditTimelineListProps {
  items: readonly AuditTimelineItem[];
  emptyText?: string;
  ariaLabel?: string;
}

/** 审计日志时间轴展开卡：首行收敛为时间/主体/动作/状态，点击就地展开完整细节。 */
export function AuditTimelineList({ items, emptyText = "暂无记录", ariaLabel = "时间轴" }: AuditTimelineListProps) {
  const [openIds, setOpenIds] = useState<Set<string>>(
    () => new Set(items.filter((item) => item.defaultOpen).map((item) => item.id)),
  );

  if (items.length === 0) {
    return <p className="py-4 text-center font-mono text-[12px] text-[var(--muted)]">{emptyText}</p>;
  }

  const toggle = (id: string) => {
    setOpenIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <ol className="ds-timeline" aria-label={ariaLabel}>
      {items.map((item) => {
        const hasDetails = Boolean(item.details);
        const open = hasDetails && openIds.has(item.id);
        return (
          <li key={item.id} className={`ds-timeline-row${open ? " is-open" : ""}`}>
            <span
              className="ds-timeline-dot"
              style={{ background: item.dotColor ?? "var(--accent)" }}
              aria-hidden="true"
            />
            {hasDetails ? (
              <button
                type="button"
                aria-expanded={open}
                onClick={() => toggle(item.id)}
                className="ds-timeline-trigger"
              >
                <span className="min-w-0 flex-1 text-[12px] font-medium text-[var(--text)]">{item.title}</span>
                {item.badge}
                {item.actor && <span className="font-mono text-[10px] text-[var(--muted)]">{item.actor}</span>}
                {item.timestamp && (
                  <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{item.timestamp}</span>
                )}
                <CaretDown
                  size={12}
                  className={`shrink-0 text-[var(--muted)] transition-transform ${open ? "rotate-180" : ""}`}
                />
                {!open && item.summary && (
                  <span className="basis-full truncate font-mono text-[11px] text-[var(--muted)]">{item.summary}</span>
                )}
              </button>
            ) : (
              <div className="ds-timeline-trigger cursor-default">
                <span className="min-w-0 flex-1 text-[12px] font-medium text-[var(--text)]">{item.title}</span>
                {item.badge}
                {item.actor && <span className="font-mono text-[10px] text-[var(--muted)]">{item.actor}</span>}
                {item.timestamp && (
                  <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{item.timestamp}</span>
                )}
                {item.summary && (
                  <span className="basis-full font-mono text-[11px] text-[var(--muted)]">{item.summary}</span>
                )}
              </div>
            )}
            {open && item.details && <div className="ds-timeline-body">{item.details}</div>}
          </li>
        );
      })}
    </ol>
  );
}

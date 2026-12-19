import { ArrowSquareOut } from "@phosphor-icons/react";
import { GitMerge } from "kubai-icons-react";
import { Link } from "react-router-dom";
import type { DerivedFromFindingSummary } from "../api";
import { derivedFromFindingHref } from "../composeTaskModel";
import { FINDING_VERIFY_LABELS } from "../finding-verification";
import { DISPOSITION_OPTIONS, SeverityBadge, StatusBadge } from "../ui";

const DISPOSITION_LABELS = Object.fromEntries(DISPOSITION_OPTIONS.map((option) => [option.value, option.label]));

/**
 * 复合 Finding 只读来源区块（derived_from）：
 * - 当 derived_from_findings 非空时渲染，空列表不占界面注意力；
 * - 展示同项目来源 Finding 的标题、严重度、验证状态、处置状态与跳转链接；
 * - 明确声明独立验证边界，不改写任何来源发现状态。
 */
export function DerivedFromFindingsSection({
  projectId,
  items,
}: {
  projectId: string;
  items?: readonly DerivedFromFindingSummary[] | null;
}) {
  if (!items || items.length === 0) return null;

  return (
    <section
      className="theme-surface mt-4 rounded-xl px-4 py-4 ring-1"
      aria-label="组合来源发现"
    >
      <div className="flex flex-wrap items-center gap-2">
        <GitMerge size={15} trigger="none" />
        <h2 className="text-[14px] font-medium text-[var(--text)]">
          组合来源发现（derived_from）
        </h2>
        <span className="ds-pill font-mono text-[10px] tabular-nums">
          {items.length} 条
        </span>
      </div>
      <p className="mt-1.5 text-[12px] leading-5 text-[var(--muted)]">
        独立验证，不改写来源发现状态。本复合发现仅按只读引用溯源以下同项目发现，并独立走 Fact-first 验证门禁。
      </p>
      <ul className="mt-3 space-y-2">
        {items.map((item) => (
          <li
            key={item.id}
            className="theme-input-surface rounded-lg border px-3 py-2.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={derivedFromFindingHref(projectId, item)}
                className="inline-flex min-w-0 items-center gap-1 break-words text-[13px] font-medium text-[var(--accent)] hover:underline"
              >
                <span className="break-words [overflow-wrap:anywhere]">{item.title}</span>
                <ArrowSquareOut size={12} className="shrink-0" aria-hidden="true" />
              </Link>
              <SeverityBadge severity={item.severity} />
              <StatusBadge
                status={item.verify_status}
                label={FINDING_VERIFY_LABELS[item.verify_status] ?? item.verify_status}
                live={false}
              />
              <StatusBadge
                status={item.disposition}
                label={DISPOSITION_LABELS[item.disposition] ?? item.disposition}
                live={false}
              />
            </div>
            <div className="mt-1 font-mono text-[10px] text-[var(--muted)]">
              ID {item.id.slice(0, 8)}
              {item.canvas_id ? ` · 来源任务 ${item.canvas_id.slice(0, 8)}` : ""}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

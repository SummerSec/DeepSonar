import type { ReactNode } from "react";
import type { FindingSummary, JobSummary } from "../api";
import { CliBadge } from "../components/CliBadge";
import { FINDING_VERIFY_LABELS } from "../finding-verification";
import { SeverityBadge, StatusBadge, formatTime, relativeTime } from "../ui";

export function TaskFindingMobileCards({
  findings,
  onOpenFinding,
  selectable = false,
  selectedIds,
  maxSelect = 8,
  isSelectable,
  onToggleSelect,
}: {
  findings: readonly FindingSummary[];
  onOpenFinding: (id: string) => void;
  selectable?: boolean;
  selectedIds?: ReadonlySet<string>;
  maxSelect?: number;
  isSelectable?: (finding: FindingSummary) => boolean;
  onToggleSelect?: (id: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-3 md:hidden">
      {findings.map((f) => {
        const checked = Boolean(selectedIds?.has(f.id));
        const eligible = isSelectable ? isSelectable(f) : true;
        const atLimit = Boolean(selectedIds && !checked && selectedIds.size >= maxSelect);
        return (
          <article key={f.id} className="surface-shell min-w-0 text-left">
            <div className="surface-core space-y-2 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {selectable && onToggleSelect && (
                    <input
                      type="checkbox"
                      aria-label={`选择 ${f.title}`}
                      checked={checked}
                      disabled={!eligible || atLimit}
                      onChange={() => onToggleSelect(f.id)}
                      className="accent-[var(--accent)] disabled:opacity-30"
                    />
                  )}
                  <SeverityBadge severity={f.severity} />
                </div>
                <span className="font-mono text-[10px] text-[var(--muted)]" title={formatTime(f.created_at)}>
                  {relativeTime(f.created_at)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenFinding(f.id)}
                className="block max-w-full break-words text-left text-[14px] font-medium leading-6 text-[var(--text)] hover:text-[var(--accent)]"
              >
                {f.title}
              </button>
              <div className="flex flex-wrap gap-2 font-mono text-[10px] text-[var(--muted)]">
                <span>{f.profile}</span>
                <span>
                  {f.scoring_json?.base_score == null
                    ? "未评分"
                    : `${String(f.scoring_json.standard)} ${String(f.scoring_json.version)} · ${String(f.scoring_json.base_score)} · ${String(f.scoring_json.exploitability_label ?? "难度未知")}`}
                </span>
              </div>
              {f.summary && <p className="line-clamp-2 break-words text-[12px] leading-5 text-[var(--muted)]">{f.summary}</p>}
              <div className="theme-divider flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-[11px] text-[var(--muted)]">
                <span className="min-w-0 truncate font-mono">{f.location || "—"}</span>
                <StatusBadge status={f.verify_status} label={FINDING_VERIFY_LABELS[f.verify_status] ?? f.verify_status} live={false} />
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function TaskJobMobileCards({
  jobs,
  elapsedOf,
  onOpenJob,
  renderActions,
}: {
  jobs: readonly JobSummary[];
  elapsedOf: (job: JobSummary) => string;
  onOpenJob: (id: string) => void;
  renderActions?: (job: JobSummary) => ReactNode;
}) {
  return (
    <div className="grid grid-cols-1 gap-3 md:hidden">
      {jobs.map((j) => (
        <article key={j.id} className="surface-shell min-w-0 text-left">
          <div className="surface-core space-y-2 p-3.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => onOpenJob(j.id)}
                  className="block max-w-full break-words text-left font-mono text-[13px] font-medium text-zinc-100 hover:text-acc-400"
                >
                  {j.type}
                </button>
                {j.role_name && j.role_name !== j.type && (
                  <div className="mt-0.5 font-mono text-[11px] text-zinc-600">角色 {j.role_name}</div>
                )}
              </div>
              <StatusBadge status={j.status} />
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-zinc-500">
              <CliBadge cli={j.agent_cli} />
              <span className="min-w-0 truncate">{j.model ?? "—"}</span>
              {j.runtime_image_key && <span className="min-w-0 truncate text-zinc-400">{j.runtime_image_key}</span>}
            </div>
            {j.error && (
              <p className="line-clamp-2 break-words rounded-lg bg-red-400/[.06] px-2.5 py-1.5 font-mono text-[11px] leading-4 text-red-400">
                {j.error}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2 border-t border-white/[.05] pt-2 font-mono text-[11px] text-zinc-500">
              <span>{formatTime(j.started_at)}</span>
              <span>· {elapsedOf(j)}</span>
              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenJob(j.id)}
                  className="secondary-button min-h-8 px-2.5 py-1 text-[11px]"
                >
                  详情
                </button>
                {renderActions?.(j)}
              </div>
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}

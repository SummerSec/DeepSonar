import { useMemo, useState } from "react";
import type { JobSummary } from "../../api";
import { formatDurationMs } from "../../dashboard-overview";
import { STATUS_LABEL, relativeTime } from "../../ui";

type BarState = "empty" | "ok" | "running" | "pending" | "warn" | "failed";

function barState(status: string): BarState {
  if (status === "succeeded" || status === "completed") return "ok";
  if (status === "running" || status === "claimed" || status === "provisioning") return "running";
  if (status === "pending") return "pending";
  if (status === "waiting_human") return "warn";
  if (status === "failed" || status === "timeout" || status === "orphan" || status === "cancelled") return "failed";
  return "empty";
}

function jobDurationMs(job: JobSummary): number | null {
  if (!job.started_at) return null;
  const start = Date.parse(job.started_at);
  const end = job.finished_at ? Date.parse(job.finished_at) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

/** 近 24 次运行状态条（Status board 紧凑条，替代重复的 24 柱+24 格双视图）。 */
export function DashboardUptimeStrip({
  jobs,
  freshClock,
  selectedJobId,
  onSelectJob,
}: {
  jobs: readonly JobSummary[];
  freshClock: string;
  selectedJobId?: string | null;
  onSelectJob: (job: JobSummary) => void;
}) {
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  const slots = useMemo(() => {
    const ordered = [...jobs]
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      .slice(-24);
    const pad = Math.max(0, 24 - ordered.length);
    return [
      ...Array.from({ length: pad }, (_, idx) => ({
        index: idx,
        state: "empty" as BarState,
        job: null as JobSummary | null,
      })),
      ...ordered.map((job, idx) => ({
        index: pad + idx,
        state: barState(job.status),
        job,
      })),
    ];
  }, [jobs]);

  const counts = useMemo(() => {
    let ok = 0;
    let running = 0;
    let pending = 0;
    let warn = 0;
    let failed = 0;
    for (const slot of slots) {
      if (slot.state === "ok") ok += 1;
      else if (slot.state === "running") running += 1;
      else if (slot.state === "pending") pending += 1;
      else if (slot.state === "warn") warn += 1;
      else if (slot.state === "failed") failed += 1;
    }
    return { ok, running, pending, warn, failed };
  }, [slots]);

  const scrubbed = scrubIndex !== null ? slots[scrubIndex]?.job ?? null : null;

  return (
    <section className="ds-sb-card ds-sb-uptime" aria-label="近 24 次运行状态">
      <div className="ds-sb-uptime-head">
        <div className="ds-sb-card-title">
          <h2>近 24 次运行状态</h2>
          <span className="ds-sb-uptime-scrub" aria-live="polite">
            {scrubbed ? (
              <>
                <strong>#{scrubbed.id.slice(0, 8)}</strong>
                <span>
                  {scrubbed.project_name || scrubbed.project_id.slice(0, 8)} · {scrubbed.role_name || scrubbed.type} · {STATUS_LABEL[scrubbed.status] ?? scrubbed.status} · {relativeTime(scrubbed.finished_at ?? scrubbed.started_at ?? scrubbed.created_at)}
                </span>
              </>
            ) : (
              <span>运行 {counts.running} · 排队 {counts.pending} · 待人工 {counts.warn} · 异常 {counts.failed}</span>
            )}
          </span>
        </div>
        <div className="ds-sb-legend" aria-hidden="true">
          <span className="ds-sb-legend-item"><i className="is-ok" />正常 {counts.ok}</span>
          <span className="ds-sb-legend-item"><i className="is-running" />运行 {counts.running + counts.pending}</span>
          <span className="ds-sb-legend-item"><i className="is-warn" />待人工 {counts.warn}</span>
          <span className="ds-sb-legend-item"><i className="is-failed" />异常 {counts.failed}</span>
        </div>
      </div>

      <div
        className={`ds-sb-ubars${scrubIndex !== null ? " is-scrubbing" : ""}`}
        role="group"
        aria-label="近 24 次运行柱条"
        onPointerLeave={() => setScrubIndex(null)}
      >
        {slots.map((slot) => {
          const job = slot.job;
          const isSelected = Boolean(job && selectedJobId && job.id === selectedJobId);
          const statusLabel = job ? (STATUS_LABEL[job.status] ?? job.status) : "无记录";
          const tip = job
            ? `#${job.id.slice(0, 8)} · ${job.canvas_title || job.role_name || job.type} · ${statusLabel} · ${formatDurationMs(jobDurationMs(job))}`
            : "该槽位无运行记录";
          return (
            <button
              key={slot.index}
              type="button"
              disabled={!job}
              data-state={slot.state}
              aria-pressed={isSelected}
              aria-label={job ? `${job.project_name || job.project_id.slice(0, 8)} ${job.role_name || job.type} ${statusLabel}` : "无运行记录"}
              title={tip}
              className={`ds-sb-ubar${scrubIndex === slot.index || isSelected ? " is-active" : ""}`}
              onPointerEnter={() => job && setScrubIndex(slot.index)}
              onFocus={() => job && setScrubIndex(slot.index)}
              onBlur={() => setScrubIndex(null)}
              onClick={() => job && onSelectJob(job)}
            >
              <span className="ds-sb-ubar-fill" />
            </button>
          );
        })}
      </div>

      <div className="ds-sb-uptime-axis">
        <span>24 次前</span>
        <span>最新 · {freshClock}</span>
      </div>
    </section>
  );
}

import { useLayoutEffect, useMemo, useRef, useState } from "react";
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

/** 近 24 次运行状态条（按稳定 Job ID 绑定焦点与检查状态，防止轮询静默换目标）。 */
export function DashboardUptimeStrip({
  jobs,
  freshClock,
  selectedJobId,
  onSelectJob,
  loading = false,
  error = null,
  onRetry,
}: {
  jobs: readonly JobSummary[];
  freshClock: string;
  selectedJobId?: string | null;
  onSelectJob: (job: JobSummary) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  const [scrubJobId, setScrubJobId] = useState<string | null>(null);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const focusedJobIdRef = useRef<string | null>(null);
  const focusedOrderIndexRef = useRef<number>(0);
  const handoffInFlightRef = useRef(false);
  const buttonMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const groupRef = useRef<HTMLDivElement | null>(null);

  const orderedJobs = useMemo(
    () =>
      [...jobs]
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id))
        .slice(-24),
    [jobs],
  );

  const slots = useMemo(() => {
    const pad = Math.max(0, 24 - orderedJobs.length);
    return [
      ...Array.from({ length: pad }, (_, idx) => ({
        key: `empty-${idx}`,
        orderIndex: -1,
        state: "empty" as BarState,
        job: null as JobSummary | null,
      })),
      ...orderedJobs.map((job, idx) => ({
        key: job.id,
        orderIndex: idx,
        state: barState(job.status),
        job,
      })),
    ];
  }, [orderedJobs]);

  useLayoutEffect(() => {
    const focusedId = focusedJobIdRef.current;
    if (!focusedId) return;

    const currentIndex = orderedJobs.findIndex((job) => job.id === focusedId);
    if (currentIndex >= 0) {
      focusedOrderIndexRef.current = currentIndex;
      const targetButton = buttonMapRef.current.get(focusedId);
      if (targetButton && document.activeElement !== targetButton) {
        handoffInFlightRef.current = true;
        targetButton.focus({ preventScroll: true });
        handoffInFlightRef.current = false;
      }
      return;
    }

    // 原聚焦运行已离开近 24 次窗口：显式将焦点移交到最近邻运行或容器，并播报目标变更。
    if (orderedJobs.length > 0) {
      const nextIndex = Math.min(Math.max(0, focusedOrderIndexRef.current), orderedJobs.length - 1);
      const nextJob = orderedJobs[nextIndex]!;
      focusedJobIdRef.current = nextJob.id;
      focusedOrderIndexRef.current = nextIndex;
      setScrubJobId(nextJob.id);
      setHandoffNotice(`原聚焦运行 #${focusedId.slice(0, 8)} 已移出近 24 次窗口，焦点已移至 #${nextJob.id.slice(0, 8)}`);
      const nextButton = buttonMapRef.current.get(nextJob.id);
      if (nextButton) {
        handoffInFlightRef.current = true;
        nextButton.focus({ preventScroll: true });
        handoffInFlightRef.current = false;
      }
      return;
    }

    focusedJobIdRef.current = null;
    setScrubJobId(null);
    setHandoffNotice(`原聚焦运行 #${focusedId.slice(0, 8)} 已移出近 24 次窗口，当前无近期运行`);
    groupRef.current?.focus({ preventScroll: true });
  }, [orderedJobs]);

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

  const scrubbed = useMemo(
    () => (scrubJobId ? orderedJobs.find((job) => job.id === scrubJobId) ?? null : null),
    [orderedJobs, scrubJobId],
  );

  return (
    <section className="ds-sb-card ds-sb-uptime" aria-label="近 24 次运行状态">
      <div className="ds-sb-uptime-head">
        <div className="ds-sb-card-title">
          <h2>近 24 次运行状态</h2>
          <span className="ds-sb-uptime-scrub" aria-live="polite">
            {error && jobs.length === 0 ? (
              <span>
                近期运行读取失败{" "}
                {onRetry && <button type="button" className="ds-sb-inline-link" onClick={onRetry}>重试</button>}
              </span>
            ) : loading && jobs.length === 0 ? (
              <span>正在加载近期运行…</span>
            ) : handoffNotice ? (
              <span>{handoffNotice}</span>
            ) : scrubbed ? (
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
        {!(loading && jobs.length === 0) && !(error && jobs.length === 0) && (
          <div className="ds-sb-legend" aria-hidden="true">
            <span className="ds-sb-legend-item"><i className="is-ok" />正常 {counts.ok}</span>
            <span className="ds-sb-legend-item"><i className="is-running" />运行 {counts.running + counts.pending}</span>
            <span className="ds-sb-legend-item"><i className="is-warn" />待人工 {counts.warn}</span>
            <span className="ds-sb-legend-item"><i className="is-failed" />异常 {counts.failed}</span>
          </div>
        )}
      </div>

      <div
        ref={groupRef}
        tabIndex={-1}
        className={`ds-sb-ubars${scrubbed !== null ? " is-scrubbing" : ""}`}
        role="group"
        aria-label="近 24 次运行柱条"
        onPointerLeave={() => setScrubJobId(focusedJobIdRef.current)}
      >
        {slots.map((slot) => {
          const job = slot.job;
          const isSelected = Boolean(job && selectedJobId && job.id === selectedJobId);
          const isScrubbed = Boolean(job && scrubJobId === job.id);
          const statusLabel = job ? (STATUS_LABEL[job.status] ?? job.status) : "无记录";
          const tip = job
            ? `#${job.id.slice(0, 8)} · ${job.canvas_title || job.role_name || job.type} · ${statusLabel} · ${formatDurationMs(jobDurationMs(job))}`
            : "该槽位无运行记录";
          return (
            <button
              key={slot.key}
              ref={(node) => {
                if (!job) return;
                if (node) buttonMapRef.current.set(job.id, node);
                else buttonMapRef.current.delete(job.id);
              }}
              type="button"
              disabled={!job}
              data-job-id={job?.id}
              data-state={slot.state}
              aria-pressed={isSelected}
              aria-label={job ? `${job.project_name || job.project_id.slice(0, 8)} ${job.role_name || job.type} ${statusLabel}` : "无运行记录"}
              title={tip}
              className={`ds-sb-ubar${isScrubbed || isSelected ? " is-active" : ""}`}
              onPointerEnter={() => {
                if (!job) return;
                setHandoffNotice(null);
                setScrubJobId(job.id);
              }}
              onFocus={() => {
                if (!job) return;
                focusedJobIdRef.current = job.id;
                focusedOrderIndexRef.current = slot.orderIndex;
                setScrubJobId(job.id);
                if (!handoffInFlightRef.current) setHandoffNotice(null);
              }}
              onBlur={(event) => {
                if (!job || !event.currentTarget.isConnected || buttonMapRef.current.get(job.id) !== event.currentTarget) return;
                const next = event.relatedTarget as Node | null;
                if (next instanceof HTMLButtonElement && next.dataset.jobId && groupRef.current?.contains(next)) return;
                focusedJobIdRef.current = null;
                setScrubJobId(null);
                setHandoffNotice(null);
              }}
              onClick={() => {
                if (!job) return;
                setHandoffNotice(null);
                onSelectJob(job);
              }}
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

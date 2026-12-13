import { useMemo, useState } from "react";
import type { JobSummary } from "../../api";
import { STATUS_LABEL, relativeTime } from "../../ui";

type SlotTone = "empty" | "ok" | "running" | "warn" | "failed";

function jobTone(status: string): SlotTone {
  if (["succeeded", "completed"].includes(status)) return "ok";
  if (["running", "claimed", "provisioning"].includes(status)) return "running";
  if (["waiting_human", "pending"].includes(status)) return "warn";
  if (["failed", "timeout", "orphan", "cancelled"].includes(status)) return "failed";
  return "empty";
}

/** 服务可用性 24 柱状条 + 容器/运行健康网格：完全基于真实 Job 快照渲染，空槽如实标注无记录。 */
export function HealthTelemetryStrip({ jobs }: { jobs: readonly JobSummary[] }) {
  const [activeSlot, setActiveSlot] = useState<number | null>(null);
  const [activePod, setActivePod] = useState<string | null>(null);

  const slots = useMemo(() => {
    const ordered = [...jobs]
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      .slice(-24);
    const pad = Math.max(0, 24 - ordered.length);
    return [
      ...Array.from({ length: pad }, (_, idx) => ({
        index: idx,
        tone: "empty" as SlotTone,
        job: null as JobSummary | null,
      })),
      ...ordered.map((job, idx) => ({
        index: pad + idx,
        tone: jobTone(job.status),
        job,
      })),
    ];
  }, [jobs]);

  const stats = useMemo(() => {
    const settled = jobs.filter((job) => ["succeeded", "completed", "failed", "timeout", "orphan", "cancelled"].includes(job.status));
    const ok = settled.filter((job) => ["succeeded", "completed"].includes(job.status)).length;
    const active = jobs.filter((job) => ["running", "claimed", "provisioning", "waiting_human"].includes(job.status)).length;
    const failed = jobs.filter((job) => ["failed", "timeout", "orphan"].includes(job.status)).length;
    return {
      rate: settled.length > 0 ? `${Math.round((ok / settled.length) * 100)}%` : "暂无终态",
      settledCount: settled.length,
      active,
      failed,
    };
  }, [jobs]);

  const recentPods = useMemo(() => jobs.slice(0, 24), [jobs]);
  const hoveredSlot = activeSlot !== null ? slots[activeSlot] : null;
  const hoveredPod = activePod ? recentPods.find((job) => job.id === activePod) ?? null : null;

  return (
    <section className="ds-telemetry-grid" aria-label="运行可用性与节点状态">
      <article className="ds-telemetry-card">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold text-[var(--text)]">近 24 次运行稳定性</h3>
            <p className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
              {hoveredSlot
                ? hoveredSlot.job
                  ? `${hoveredSlot.job.role_name} · ${STATUS_LABEL[hoveredSlot.job.status] ?? hoveredSlot.job.status} · ${relativeTime(hoveredSlot.job.finished_at ?? hoveredSlot.job.started_at ?? hoveredSlot.job.created_at)}`
                  : "该时间槽无运行记录"
                : `终态通过率 ${stats.rate}（样本 ${stats.settledCount} 次）`}
            </p>
          </div>
          <span className="font-mono text-[11px] text-[var(--muted)]">
            运行中 {stats.active} · 异常 {stats.failed}
          </span>
        </div>
        <div className="ds-uptime-bars" role="group" aria-label="近 24 次运行柱状条">
          {slots.map((slot) => (
            <button
              key={slot.index}
              type="button"
              className={`ds-uptime-bar${slot.tone !== "empty" ? ` is-${slot.tone}` : ""}${activeSlot === slot.index ? " is-active" : ""}`}
              style={{
                height: slot.tone === "empty" ? "38%" : slot.tone === "running" ? "82%" : slot.tone === "warn" ? "70%" : "100%",
              }}
              aria-label={slot.job ? `${slot.job.role_name} ${STATUS_LABEL[slot.job.status] ?? slot.job.status}` : "无运行记录"}
              onMouseEnter={() => setActiveSlot(slot.index)}
              onMouseLeave={() => setActiveSlot(null)}
              onFocus={() => setActiveSlot(slot.index)}
              onBlur={() => setActiveSlot(null)}
            />
          ))}
        </div>
      </article>

      <article className="ds-telemetry-card">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold text-[var(--text)]">沙箱与任务执行网格</h3>
            <p className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
              {hoveredPod
                ? `#${hoveredPod.id.slice(0, 8)} · ${hoveredPod.role_name} · ${STATUS_LABEL[hoveredPod.status] ?? hoveredPod.status}`
                : recentPods.length > 0
                  ? `最近 ${recentPods.length} 个执行单元（悬停格点查看详情）`
                  : "当前无执行单元"}
            </p>
          </div>
          <span className="font-mono text-[10px] text-[var(--muted)]">每格 = 1 次 Job</span>
        </div>
        <div className="ds-pod-grid" role="group" aria-label="执行单元状态网格">
          {recentPods.length > 0
            ? recentPods.map((job) => {
                const tone = jobTone(job.status);
                return (
                  <button
                    key={job.id}
                    type="button"
                    className={`ds-pod-cell${tone !== "empty" ? ` is-${tone}` : ""}${activePod === job.id ? " is-active" : ""}`}
                    aria-label={`${job.role_name} ${STATUS_LABEL[job.status] ?? job.status}`}
                    onMouseEnter={() => setActivePod(job.id)}
                    onMouseLeave={() => setActivePod(null)}
                    onFocus={() => setActivePod(job.id)}
                    onBlur={() => setActivePod(null)}
                  />
                );
              })
            : Array.from({ length: 12 }, (_, idx) => (
                <span key={idx} className="ds-pod-cell opacity-40" aria-hidden="true" />
              ))}
        </div>
      </article>
    </section>
  );
}

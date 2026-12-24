import { X } from "@phosphor-icons/react";
import { ArrowUpRight, TriangleAlert } from "kubai-icons-react";
import { useEffect } from "react";
import { Link } from "react-router-dom";
import type { DashboardOpsHighRiskItem, FindingSummary, JobSummary } from "../../api";
import { formatDurationMs } from "../../dashboard-overview";
import {
  FINDING_DISPOSITION_LABELS,
  FINDING_SEVERITY_LABELS,
  FINDING_VERIFY_LABELS,
  normalizeFindingDispositionKey,
  normalizeFindingSeverityKey,
  normalizeFindingVerifyKey,
} from "../../finding-verification";
import { StatusBadge, relativeTime } from "../../ui";
import { ActionButton, MotionDrawerShell, SemanticChip, type SemanticTone } from "../interactions/ActionPrimitives";

export type InspectedFinding = {
  id: string;
  title: string;
  severity: string | null;
  verify_status: string;
  disposition?: string;
  project_id: string;
  project_name?: string;
  canvas_id?: string | null;
  canvas_title?: string | null;
  location?: string | null;
  summary?: string | null;
  evidence_count?: number;
  created_at: string;
};

export type DashboardInspectedItem =
  | { kind: "finding"; item: InspectedFinding }
  | { kind: "job"; item: JobSummary };

const SEVERITY_TONE: Record<string, SemanticTone> = {
  critical: "danger",
  high: "danger",
  medium: "warn",
  low: "neutral",
  info: "neutral",
  unset: "neutral",
};

const VERIFY_TONE: Record<string, SemanticTone> = {
  confirmed: "success",
  verifying: "running",
  pending: "neutral",
  needs_human: "warn",
  inconclusive: "warn",
  refuted: "danger",
  false_positive: "neutral",
};

export function toInspectedFinding(
  source: FindingSummary | DashboardOpsHighRiskItem,
  full?: FindingSummary,
): InspectedFinding {
  const merged = full ?? ("summary" in source ? source : undefined);
  return {
    id: source.id,
    title: source.title,
    severity: source.severity,
    verify_status: source.verify_status,
    disposition: source.disposition ?? merged?.disposition,
    project_id: source.project_id,
    project_name: source.project_name ?? merged?.project_name,
    canvas_id: source.canvas_id ?? merged?.canvas_id ?? null,
    canvas_title: merged?.canvas_title ?? null,
    location: merged?.location ?? null,
    summary: merged?.summary ?? null,
    evidence_count: merged?.evidence_refs_json?.length,
    created_at: source.created_at,
  };
}

function jobDurationMs(job: JobSummary): number | null {
  if (!job.started_at) return null;
  const start = Date.parse(job.started_at);
  const end = job.finished_at ? Date.parse(job.finished_at) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

export function DashboardSignalDrawer({
  inspected,
  onClose,
}: {
  inspected: DashboardInspectedItem | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!inspected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspected, onClose]);

  if (!inspected) return null;

  if (inspected.kind === "finding") {
    const f = inspected.item;
    const severityKey = normalizeFindingSeverityKey(f.severity);
    const severityMeta = {
      label: FINDING_SEVERITY_LABELS[severityKey] ?? (f.severity || FINDING_SEVERITY_LABELS.unset),
      tone: SEVERITY_TONE[severityKey] ?? ("neutral" as SemanticTone),
    };
    const verifyKey = normalizeFindingVerifyKey(f.verify_status);
    const verifyMeta = {
      label: FINDING_VERIFY_LABELS[verifyKey] ?? f.verify_status,
      tone: VERIFY_TONE[verifyKey] ?? ("neutral" as SemanticTone),
    };
    const dispositionKey = f.disposition ? normalizeFindingDispositionKey(f.disposition) : null;
    const taskHref = f.canvas_id ? `/projects/${f.project_id}/tasks/${f.canvas_id}` : null;
    const findingsHref = `/projects/${f.project_id}/findings`;
    return (
      <MotionDrawerShell aria-label="风险发现速览" maxWidthClass="max-w-[540px]" onClose={onClose}>
        <header className="flex items-start justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <SemanticChip tone={severityMeta.tone} compact value={severityMeta.label} />
              <SemanticChip tone={verifyMeta.tone} compact value={verifyMeta.label} />
              {dispositionKey && (
                <SemanticChip
                  tone={dispositionKey === "open" ? "warn" : "neutral"}
                  compact
                  value={FINDING_DISPOSITION_LABELS[dispositionKey] ?? f.disposition ?? dispositionKey}
                />
              )}
            </div>
            <h2 className="text-[16px] font-semibold leading-snug text-[var(--text-strong)]">{f.title}</h2>
          </div>
          <ActionButton variant="ghost" size="xs" aria-label="关闭速览" onClick={onClose}>
            <X size={15} />
          </ActionButton>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-[13px]">
          <dl className="grid grid-cols-2 gap-3 rounded-xl border border-[var(--line)] bg-[var(--panel-raised)] p-3.5 text-[12px]">
            <div>
              <dt className="text-[11px] text-[var(--text-muted)]">所属项目</dt>
              <dd className="mt-0.5 truncate font-medium text-[var(--text-strong)]">{f.project_name || f.project_id.slice(0, 8)}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-[var(--text-muted)]">发现时间</dt>
              <dd className="mt-0.5 font-mono text-[var(--text-strong)]">{relativeTime(f.created_at)}</dd>
            </div>
            {f.canvas_title && (
              <div className="col-span-2">
                <dt className="text-[11px] text-[var(--text-muted)]">来源任务</dt>
                <dd className="mt-0.5 truncate text-[var(--text-strong)]">{f.canvas_title}</dd>
              </div>
            )}
            {f.location && (
              <div className="col-span-2">
                <dt className="text-[11px] text-[var(--text-muted)]">定位位置</dt>
                <dd className="mt-1 overflow-x-auto rounded-lg border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-strong)]">
                  {f.location}
                </dd>
              </div>
            )}
            {typeof f.evidence_count === "number" && (
              <div>
                <dt className="text-[11px] text-[var(--text-muted)]">关联证据</dt>
                <dd className="mt-0.5 font-mono text-[var(--text-strong)]">{f.evidence_count} 条</dd>
              </div>
            )}
          </dl>

          {f.summary ? (
            <section className="space-y-1.5">
              <h3 className="text-[12px] font-semibold text-[var(--text-muted)]">发现摘要</h3>
              <p className="whitespace-pre-wrap rounded-xl border border-[var(--line)] bg-[var(--panel)] p-3.5 leading-relaxed text-[var(--text)]">
                {f.summary}
              </p>
            </section>
          ) : (
            <p className="text-[12px] text-[var(--text-muted)]">
              完整复现路径、证据链与处置记录可在所属任务或项目发现页中查看。
            </p>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--line)] px-5 py-3.5">
          <Link to={findingsHref} className="no-underline" onClick={onClose}>
            <ActionButton variant="secondary" size="sm">项目发现列表</ActionButton>
          </Link>
          {taskHref && (
            <Link to={taskHref} className="no-underline" onClick={onClose}>
              <ActionButton variant="primary" size="sm" iconRight={<ArrowUpRight size={13} trigger="none" />}>
                前往所属任务查看
              </ActionButton>
            </Link>
          )}
        </footer>
      </MotionDrawerShell>
    );
  }

  const job = inspected.item;
  const duration = jobDurationMs(job);
  const taskHref = job.canvas_id ? `/projects/${job.project_id}/tasks/${job.canvas_id}` : `/projects/${job.project_id}/tasks`;

  return (
    <MotionDrawerShell aria-label="运行详情速览" maxWidthClass="max-w-[540px]" onClose={onClose}>
      <header className="flex items-start justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={job.status} />
            <SemanticChip tone="neutral" compact value={job.role_name || job.type} />
            <span className="font-mono text-[11px] text-[var(--text-muted)]">#{job.id.slice(0, 8)}</span>
          </div>
          <h2 className="text-[16px] font-semibold leading-snug text-[var(--text-strong)]">
            {job.canvas_title || `${job.role_name || job.type} 执行单元`}
          </h2>
        </div>
        <ActionButton variant="ghost" size="xs" aria-label="关闭速览" onClick={onClose}>
          <X size={15} />
        </ActionButton>
      </header>

      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-[13px]">
        {job.error && (
          <section className="rounded-xl border border-[var(--badge-failed)]/40 bg-[var(--badge-failed)]/10 p-3.5" role="alert">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--badge-failed)]">
              <TriangleAlert size={14} trigger="none" />
              <span>异常信息</span>
            </div>
            <p className="mt-1.5 whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-[var(--text-strong)]">
              {job.error}
            </p>
          </section>
        )}

        <dl className="grid grid-cols-2 gap-3 rounded-xl border border-[var(--line)] bg-[var(--panel-raised)] p-3.5 text-[12px]">
          <div>
            <dt className="text-[11px] text-[var(--text-muted)]">所属项目</dt>
            <dd className="mt-0.5 truncate font-medium text-[var(--text-strong)]">{job.project_name || job.project_id.slice(0, 8)}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-[var(--text-muted)]">运行时长</dt>
            <dd className="mt-0.5 font-mono text-[var(--text-strong)]">{formatDurationMs(duration)}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-[var(--text-muted)]">Agent CLI / 模型</dt>
            <dd className="mt-0.5 truncate font-mono text-[var(--text-strong)]">
              {[job.agent_cli, job.model].filter(Boolean).join(" · ") || "—"}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-[var(--text-muted)]">运行镜像</dt>
            <dd className="mt-0.5 truncate font-mono text-[var(--text-strong)]">{job.runtime_image_key || "—"}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-[var(--text-muted)]">创建时间</dt>
            <dd className="mt-0.5 font-mono text-[var(--text-strong)]">{relativeTime(job.created_at)}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-[var(--text-muted)]">最近状态更新</dt>
            <dd className="mt-0.5 font-mono text-[var(--text-strong)]">
              {relativeTime(job.finished_at ?? job.started_at ?? job.created_at)}
            </dd>
          </div>
        </dl>
      </div>

      <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--line)] px-5 py-3.5">
        <Link to="/jobs" className="no-underline" onClick={onClose}>
          <ActionButton variant="secondary" size="sm">全部运行列表</ActionButton>
        </Link>
        <Link to={taskHref} className="no-underline" onClick={onClose}>
          <ActionButton variant="primary" size="sm" iconRight={<ArrowUpRight size={13} trigger="none" />}>
            进入所属任务查看
          </ActionButton>
        </Link>
      </footer>
    </MotionDrawerShell>
  );
}

import { DownloadSimple, FileText } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, type ProjectReportAggregation, type ListTimeRange } from "../api";
import { ProjectDateFilter } from "../components/ProjectDateFilter";
import { ReportContent } from "../components/ReportContent";
import { readDates, timeQuery } from "../project-dates";
import {
  DELIVERABLE_KIND_LABEL,
  DELIVERABLE_NEXT_ACTION_LABEL,
  DELIVERABLE_STATUS_LABEL,
  PROJECT_REPORTS_EMPTY,
  countReportDeliverables,
  defaultExpandedTaskIds,
  projectReportDeliverables,
  projectReportsWorkbenchKind,
  projectTaskContexts,
  sortHistoricalReportDeliverables,
  sortReportDeliverables,
  type ReportDeliverable,
  type ReportDeliverableNextAction,
  type ReportDeliverableStatus,
} from "../report-views";
import { EmptyState, PageHeader, SeverityBadge, StatusBadge, formatTime } from "../ui";

const SUMMARY_ORDER: ReportDeliverableStatus[] = [
  "readable",
  "generating",
  "failed",
  "not_yet_generated",
  "stale",
];

function DeliverableActions({
  row,
  busy,
  onRead,
  reading,
  onAction,
}: {
  row: ReportDeliverable;
  busy: boolean;
  onRead?: () => void;
  reading: boolean;
  onAction: (row: ReportDeliverable, action: ReportDeliverableNextAction) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
      {row.nextActions.map((action) => {
        if (action === "read" && onRead) {
          return <button type="button" key={action} onClick={onRead} aria-expanded={reading} className="text-[12px] text-[var(--accent)]">{reading ? "收起正文" : "查看此版本"}</button>;
        }
        if (action === "read" || action === "view_finding") {
          return (
            <Link
              key={action}
              to={row.href}
              className="font-mono text-[11px] text-acc-300 hover:text-acc-200"
            >
              {DELIVERABLE_NEXT_ACTION_LABEL[action]}
            </Link>
          );
        }
        return (
          <button
            key={action}
            type="button"
            disabled={busy}
            onClick={() => onAction(row, action)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-mono text-[10px] text-acc-300 ring-1 ring-acc-400/20 hover:bg-acc-500/[.07] disabled:opacity-50"
          >
            {action === "download" && <DownloadSimple size={12} />}
            {DELIVERABLE_NEXT_ACTION_LABEL[action]}
          </button>
        );
      })}
    </div>
  );
}

export function ProjectReportsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { projectId } = useParams<{ projectId: string }>();
  const [params] = useSearchParams();
  const dateValue = params.get("report_date");
  const range = useMemo(() => timeQuery(readDates(dateValue)), [dateValue]);
  if (!projectId) return null;
  const body = (
    <>
      {!embedded && <PageHeader title="项目报告" eyebrow="交付物" />}
      <ProjectDateFilter dateKey="report_date" />
      <ReportResults key={projectId + ":" + dateValue} projectId={projectId} range={range} />
    </>
  );
  return embedded ? body : <div className="page-scroll">{body}</div>;
}

function ReportResults({ projectId, range }: { projectId: string; range?: ListTimeRange }) {
  const [readingId, setReadingId] = useState<string | null>(null);
  const [data, setData] = useState<ProjectReportAggregation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const expandedTaskIds = defaultExpandedTaskIds(data?.tasks ?? []);

  useEffect(() => {
    let stop = false;
    let inFlight = false;
    const tick = () => {
      if (inFlight) return;
      inFlight = true;
      api.projectReports(projectId, { range })
        .then((next) => {
          if (stop) return;
          setData(next);
          setError(null);
          setLoading(false);
        })
        .catch((e) => {
          if (stop) return;
          setError(String(e));
          setData(null);
          setLoading(false);
        })
        .finally(() => { inFlight = false; });
    };
    tick();
    const timer = window.setInterval(tick, 8000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [projectId, range]);

  const deliverables = useMemo(
    () => {
      const rows = projectReportDeliverables(projectId, data?.tasks ?? []);
      return range
        ? sortHistoricalReportDeliverables(rows.filter((row) => row.reportId))
        : sortReportDeliverables(rows);
    },
    [data, projectId, range],
  );
  const counts = useMemo(() => countReportDeliverables(deliverables), [deliverables]);
  const taskContexts = useMemo(
    () => projectTaskContexts(projectId, data?.tasks ?? [], deliverables),
    [data, deliverables, projectId],
  );
  const workbench = projectReportsWorkbenchKind({
    loading,
    error,
    taskCount: data?.tasks.length ?? 0,
    deliverableCount: deliverables.length,
  });
  const latestAt = deliverables.reduce<string | null>((latest, row) => {
    const stamp = row.updatedAt ?? row.evidenceSnapshotAt;
    if (!stamp) return latest;
    if (!latest || Date.parse(stamp) > Date.parse(latest)) return stamp;
    return latest;
  }, null);

  const runAction = async (row: ReportDeliverable, action: ReportDeliverableNextAction) => {
    setActionError(null);
    setBusyId(row.id);
    try {
      if (action === "download" && row.reportId) {
        await api.downloadReport(row.reportId, "markdown");
        return;
      }
      if (action === "retry" && row.kind === "task_report") {
        await api.retryReport(row.task.canvasId);
        return;
      }
      if ((action === "retry" || action === "generate") && row.findingId) {
        await api.createFindingReport(row.findingId);
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      {data && range && (
        <p className="mb-4 text-sm text-[var(--muted)]" aria-label="交付物摘要">
          共 {counts.total} 份报告，每项展示区间内最新生成的版本。缺少生成时间的报告可在「全部时间」查看。
        </p>
      )}
      {data && !range && <div className="mb-5 flex flex-wrap gap-2" aria-label="交付物摘要">
        {SUMMARY_ORDER.map((status) => (
          <span
            key={status}
            className="rounded-full bg-white/[.025] px-3 py-2 font-mono text-[9px] text-zinc-600 ring-1 ring-white/[.045]"
          >
            <strong className="mr-2 text-zinc-300">{counts[status]}</strong>
            {DELIVERABLE_STATUS_LABEL[status]}
          </span>
        ))}
        {latestAt && (
          <span className="rounded-full bg-white/[.025] px-3 py-2 font-mono text-[9px] text-zinc-600 ring-1 ring-white/[.045]">
            更新 {formatTime(latestAt)}
          </span>
        )}
      </div>}
      {error && <div className="mb-4 rounded-2xl bg-red-950/20 px-4 py-3 text-[12px] text-red-300 ring-1 ring-red-500/20">{error}</div>}
      {actionError && <div className="mb-4 rounded-2xl bg-red-950/20 px-4 py-3 text-[12px] text-red-300 ring-1 ring-red-500/20">{actionError}</div>}
      {workbench === "loading" ? (
        <EmptyState title={PROJECT_REPORTS_EMPTY.loading.title} />
      ) : range && !error && !deliverables.length ? (
        <EmptyState title="当前时间范围内没有生成的报告" hint="选择「全部时间」可查看所有生成状态。" />
      ) : workbench === "no_tasks" ? (
        <EmptyState title={PROJECT_REPORTS_EMPTY.no_tasks.title} hint={PROJECT_REPORTS_EMPTY.no_tasks.hint} />
      ) : workbench === "no_confirmed_finding" ? (
        <EmptyState
          title={PROJECT_REPORTS_EMPTY.no_confirmed_finding.title}
          hint={PROJECT_REPORTS_EMPTY.no_confirmed_finding.hint}
        />
      ) : workbench === "ready" ? (
        <div className="flex flex-col gap-6">
          <section aria-label="交付物队列">
            <h2 className="mb-2 text-[13px] font-medium text-zinc-300">{range ? "历史报告" : "交付物队列"}</h2>
            <ul className="divide-y divide-white/[.06] rounded-[16px] border border-white/[.06]">
              {deliverables.map((row) => (
                <li key={row.id}>
                <div className="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <FileText size={14} className="shrink-0 text-acc-400" />
                    <span className="font-mono text-[10px] text-zinc-500">{DELIVERABLE_KIND_LABEL[row.kind]}</span>
                    {row.severity && <SeverityBadge severity={row.severity} />}
                    {!range && <span className="ml-auto sm:hidden"><StatusBadge status={row.status} /></span>}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="break-words text-[13px] font-medium text-zinc-200 sm:truncate">{row.title}</div>
                    <div className="mt-1 break-words font-mono text-[10px] leading-relaxed text-zinc-600">
                      {row.task.title}
                      {row.summary ? ` · ${row.summary}` : ""}
                      {row.version != null ? ` · v${row.version}` : ""}
                      {range && row.generatedAt ? ` · 生成 ${formatTime(row.generatedAt)}` : ""}
                      {!range && row.evidenceSnapshotAt ? ` · 证据 ${formatTime(row.evidenceSnapshotAt)}` : ""}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                    {!range && <span className="hidden sm:inline-flex"><StatusBadge status={row.status} /></span>}
                    <DeliverableActions row={row} busy={busyId === row.id} reading={readingId === row.reportId}
                      onRead={range ? () => setReadingId(readingId === row.reportId ? null : row.reportId) : undefined}
                      onAction={(item, action) => void runAction(item, action)} />
                  </div>
                </div>
                {readingId && readingId === row.reportId && (
                  <div className="min-w-0 overflow-auto px-4 pb-4"><ReportContent reportId={readingId} /></div>
                )}
                </li>
              ))}
            </ul>
          </section>
          <section aria-label="任务上下文" data-expanded-count={expandedTaskIds.length}>
            <h2 className="mb-1 text-[13px] font-medium text-zinc-300">任务上下文</h2>
            <p className="mb-2 font-mono text-[11px] text-zinc-600">
              默认折叠。点击任务只进入该任务报告页，不在此展开全部正文。
            </p>
            <ul className="divide-y divide-white/[.06] rounded-[16px] border border-white/[.06]">
              {taskContexts.map((task) => (
                <li key={task.canvasId} className="flex flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-center sm:gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="break-words text-[13px] font-medium text-zinc-200 sm:truncate">{task.title}</div>
                    <div className="mt-1 break-words font-mono text-[10px] leading-relaxed text-zinc-600">
                      {task.kind} · {task.taskReportCount} 个总报告版本 · {task.confirmedFindingCount} 条 Finding 报告
                      {!range && task.pendingCount > 0 ? ` · ${task.pendingCount} 项待处理` : ""}
                      {!task.hasOutput ? " · 无产出" : ""}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {task.archived && (
                      <span className="rounded-full bg-white/[.04] px-2 py-0.5 font-mono text-[9px] text-zinc-500">已归档</span>
                    )}
                    <Link to={task.href} className="font-mono text-[11px] text-acc-300 hover:text-acc-200">
                      任务报告页
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      ) : null}
    </>
  );
}

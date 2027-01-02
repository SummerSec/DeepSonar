import { FileText, RotateCw } from "kubai-icons-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, TaskReportUnavailableError, type ProjectFindingReportItem, type TaskReport, type TaskReportAvailability } from "./api";
import { useOptionalAuth } from "./auth";
import { getAuthGeneration } from "./auth-session";
import { humanInterventionUiPrefUserKey } from "./human-messages";
import { canAccessAnyScope } from "./permissions";
import { startSequentialPolling } from "./polling";
import {
  WORKBENCH_POLL_INTERVAL_MS,
  accessDeniedMessage,
  fetchSharedProjectReports,
  isAbortError,
  isAccessDeniedError,
  notifyProjectReportAccessDenied,
  registerProjectReportConsumer,
  reportPollScopeKey,
} from "./workbench-report-polling";
import { FindingReportList } from "./FindingReportList";
import { TaskKnowledgeSection } from "./components/TaskKnowledgeSection";
import { MarkdownView } from "./MarkdownView";
import { CitationChip } from "./components/interactions/CitationChip";
import { ReportContent, ReportDownloads } from "./components/ReportContent";
import { ReportPanelAsyncGuard, resetReportPanelState, taskReportAvailabilityLabel } from "./report-panel-state";
import { EffectReconciliationView } from "./components/EffectReconciliationView";
import { resolveSelectedTaskReport } from "./report-views";
import { SEVERITY_COLOR } from "./semantics";
import { SearchableSelect } from "./SearchableSelect";
import { EmptyState, formatTime, STATUS_LABEL } from "./ui";

/**
 * 任务级报告聚合（#408）：上方任务总报告（可切换版本），下方本任务 confirmed Finding 独立报告。
 */
export function ReportPanel({
  canvasId,
  projectId,
  onOpenFinding,
  onOpenFact,
}: {
  canvasId: string;
  projectId: string;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
}) {
  const [report, setReport] = useState<TaskReport | null>(null);
  const [versions, setVersions] = useState<TaskReport[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [findingReports, setFindingReports] = useState<ProjectFindingReportItem[]>([]);
  const [missing, setMissing] = useState<TaskReportAvailability | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [adminAllowed, setAdminAllowed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const selectedVersionIdRef = useRef<string | null>(null);
  selectedVersionIdRef.current = selectedVersionId;
  const auth = useOptionalAuth();
  const authScopeKey = `${humanInterventionUiPrefUserKey(auth?.me)}:${getAuthGeneration()}`;
  const scopeKey = reportPollScopeKey(projectId, canvasId, authScopeKey);
  const guardRef = useRef<ReportPanelAsyncGuard | null>(null);
  if (guardRef.current === null) guardRef.current = new ReportPanelAsyncGuard(scopeKey);
  const guard = guardRef.current;
  guard.update(scopeKey, report?.id ?? null, report?.status ?? null);

  useLayoutEffect(() => {
    guard.reactivate(scopeKey, report?.id ?? null, report?.status ?? null);
    return () => guard.dispose();
  }, [guard]);

  useLayoutEffect(() => {
    const reset = resetReportPanelState();
    setReport(reset.report);
    setMissing(reset.missing);
    setLoading(reset.loading);
    setError(reset.error);
    setRetrying(reset.retrying);
    setRefreshing(false);
    setVersions([]);
    setSelectedVersionId(null);
    selectedVersionIdRef.current = null;
    setFindingReports([]);
  }, [projectId, canvasId, authScopeKey]);

  useEffect(() => {
    let alive = true;
    api.authMe()
      .then((me) => {
        if (alive) setAdminAllowed(canAccessAnyScope(me, ["admin"]));
      })
      .catch(() => {
        if (alive) setAdminAllowed(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let stop = false;
    let denied = false;
    let activeController: AbortController | null = null;
    let stopPolling = () => {};

    const stopAll = () => {
      if (stop) return;
      stop = true;
      stopPolling();
      activeController?.abort();
      activeController = null;
    };

    const clearForAccessDenied = () => {
      if (denied) return;
      denied = true;
      stopAll();
      selectedVersionIdRef.current = null;
      setReport(null);
      setVersions([]);
      setSelectedVersionId(null);
      setFindingReports([]);
      setMissing(null);
      setLoading(false);
      setError(accessDeniedMessage("report"));
    };

    const releaseScope = registerProjectReportConsumer(scopeKey, clearForAccessDenied);

    stopPolling = startSequentialPolling(async () => {
      if (stop) return;
      const controller = new AbortController();
      activeController = controller;
      const token = guard.beginPoll();
      try {
        const aggregation = await fetchSharedProjectReports({
          projectId,
          canvasId,
          authScopeKey,
          signal: controller.signal,
          fetcher: (sharedSignal) => api.projectReports(projectId, { canvas_id: canvasId }, sharedSignal),
        });
        if (stop || controller.signal.aborted || !guard.isCurrentPoll(token)) return;
        const task = aggregation.tasks[0];
        const nextVersions = task?.task_reports ?? [];
        const nextFindingReports = task?.finding_reports ?? [];
        const selected = resolveSelectedTaskReport(nextVersions, selectedVersionIdRef.current);
        if (selected) {
          setVersions(nextVersions);
          setFindingReports(nextFindingReports);
          setReport(selected);
          setMissing(null);
          setSelectedVersionId(selected.id);
          setError(null);
          setLoading(false);
        } else {
          let nextMissing: TaskReportAvailability | null | "keep" = null;
          let nextError: string | null = null;
          try {
            await api.canvasReport(canvasId, controller.signal);
            if (stop || controller.signal.aborted) return;
          } catch (e) {
            if (stop || controller.signal.aborted || isAbortError(e)) return;
            if (isAccessDeniedError(e)) {
              notifyProjectReportAccessDenied(scopeKey, e);
              clearForAccessDenied();
              return;
            }
            if (e instanceof TaskReportUnavailableError) {
              nextMissing = e.availability;
            } else {
              nextMissing = "keep";
              nextError = e instanceof Error ? e.message : String(e);
            }
          }
          if (!guard.isCurrentPoll(token)) return;
          setVersions(nextVersions);
          setFindingReports(nextFindingReports);
          setReport(null);
          if (nextMissing !== "keep") setMissing(nextMissing);
          setError(nextError);
          setLoading(false);
        }
      } catch (e) {
        if (stop || controller.signal.aborted || isAbortError(e) || !guard.isCurrentPoll(token)) return;
        if (isAccessDeniedError(e)) {
          clearForAccessDenied();
          return;
        }
        setLoading(false);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (activeController === controller) activeController = null;
      }
    }, WORKBENCH_POLL_INTERVAL_MS);

    return () => {
      stopAll();
      releaseScope();
    };
  }, [canvasId, projectId, authScopeKey, scopeKey, guard, reloadNonce]);

  useEffect(() => {
    setReport(resolveSelectedTaskReport(versions, selectedVersionId));
  }, [versions, selectedVersionId]);

  const findingDispositions = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const item of findingReports) {
      map.set(item.finding_id, item.disposition ?? null);
    }
    return map;
  }, [findingReports]);

  const versionSwitcher = versions.length > 0 && (
    <SearchableSelect
      label="版本"
      ariaLabel="任务报告版本"
      value={report?.id ?? ""}
      onChange={(value) => setSelectedVersionId(value || null)}
      options={versions.map((item) => ({ value: item.id, label: `第 ${item.version} 版 · ${STATUS_LABEL[item.status]}` }))}
      placeholder="选择版本"
      clearable={false}
      className="min-w-[12rem]"
    />
  );

  const taskSection = () => {
    if (error && !report && findingReports.length === 0) {
      return (
        <div className="rpt-alert is-danger">
          报告加载失败：{error}
        </div>
      );
    }

    if (loading) {
      return <EmptyState title="正在读取任务报告状态" />;
    }

    if (missing || !report) {
      return missing ? (
        <div className="rpt-pending-card">
          <div className="rpt-pending-head">
            <span className="rpt-pending-icon">
              <FileText size={16} trigger="none" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold" style={{ color: "var(--text)" }}>任务报告尚未生成</div>
              <div className="mt-0.5 text-[13px]" style={{ color: "var(--muted)" }}>
                {taskReportAvailabilityLabel(missing.reason)}
              </div>
            </div>
            {missing.min_verify_severity && (
              <span className="rpt-mini-badge">
                阈值 {missing.min_verify_severity}
              </span>
            )}
          </div>
          {missing.blocking_findings.length > 0 && (
            <div className="mt-4">
              <div className="rpt-sub-label">阻塞 Finding</div>
              <ul className="rpt-list mt-2">
                {missing.blocking_findings.map((finding) => (
                  <li key={finding.finding_id} className="rpt-row">
                    <div className="rpt-row-main">
                      <div className="rpt-row-body">
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px]" style={{ color: "var(--text)" }}>
                          <span
                            className="font-mono text-[11px] uppercase"
                            style={{ color: SEVERITY_COLOR[finding.severity ?? ""] ?? "var(--muted)" }}
                          >
                            {finding.severity ?? "未评分"}
                          </span>
                          <span className="break-words">{finding.title || finding.finding_id}</span>
                          <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>{finding.verify_status}</span>
                        </div>
                        <div className="mt-1 break-words text-[12px]" style={{ color: "var(--muted)" }}>{finding.issue}</div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {((missing.blocking_effects?.length ?? 0) > 0 || (missing.usage_awaiting_verification?.length ?? 0) > 0) && (
            <div className="mt-4">
              <EffectReconciliationView
                blockingEffects={missing.blocking_effects ?? []}
                blockingEffectsTruncated={missing.blocking_effects_truncated === true}
                usageAwaitingVerification={missing.usage_awaiting_verification ?? []}
                usageAwaitingVerificationTruncated={missing.usage_awaiting_verification_truncated === true}
                showJobMeta
                canAdminSettle={adminAllowed}
                onSettled={() => setReloadNonce((n) => n + 1)}
              />
            </div>
          )}
        </div>
      ) : (
        <EmptyState title="暂无任务报告" hint="调度器尚未返回任务报告状态。" />
      );
    }

    if (report.status === "pending" || report.status === "generating") {
      return (
        <div className="rpt-pending-card flex items-center gap-3 text-[14px]" style={{ color: "var(--muted)" }}>
          <RotateCw size={16} trigger="none" className="animate-spin text-[var(--accent)]" />
          任务报告 v{report.version} 生成中…
        </div>
      );
    }

    if (report.status === "failed") {
      return (
        <div className="rpt-alert is-danger max-w-2xl">
          <div className="flex items-center gap-2 text-[15px] font-medium">
            <FileText size={16} trigger="none" /> 任务报告 v{report.version} 生成失败
          </div>
          {report.error && (
            <div className="mt-3 break-words"><MarkdownView markdown={report.error} scrollable={false} /></div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={async () => {
                const expectedCanvas = guard.currentContext;
                setRetrying(true);
                try {
                  await api.retryReport(canvasId);
                } catch {
                  // 失败由下一轮轮询呈现
                } finally {
                  if (guard.isCurrentCanvas(expectedCanvas)) setRetrying(false);
                }
              }}
              disabled={retrying}
              className="rpt-action-btn is-primary"
            >
              <RotateCw size={13} trigger="auto" className={retrying ? "animate-spin" : ""} />
              {retrying ? "重试中…" : "重试生成"}
            </button>
            <span className="font-mono text-[12px]" style={{ color: "var(--muted)" }}>
              上次更新 {formatTime(report.updated_at)}
            </span>
          </div>
        </div>
      );
    }

    const s = report.summary_json ?? {};
    const bySev = s.confirmed_by_severity ?? {};
    const hasOpenUI = Boolean(report.openui_uri && report.openui_sha256);
    return (
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 font-mono text-[12px]" style={{ color: "var(--muted)" }}>
          <span>任务报告 v{report.version} · 输入 {report.input_sha256.slice(0, 12)}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              title="检查新版本"
              aria-label="检查新版本"
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await api.refreshReport(canvasId);
                  setError(null);
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                } finally {
                  setRefreshing(false);
                }
              }}
              className="rpt-action-btn"
            >
              <RotateCw size={14} trigger="auto" className={refreshing ? "animate-spin" : ""} />
              检查更新
            </button>
          </div>
        </div>
        {!hasOpenUI && (
        <div className="rpt-kpi-strip is-static">
          <div className="rpt-kpi-card is-static">
            <span className="rpt-kpi-label">已确认漏洞</span>
            <span className="rpt-kpi-value tabular-nums">{s.confirmed_count ?? "—"}</span>
          </div>
          <div className="rpt-kpi-card is-static">
            <span className="rpt-kpi-label">按级别</span>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              {Object.keys(bySev).length === 0 && <span className="text-[14px]" style={{ color: "var(--muted)" }}>—</span>}
              {Object.entries(bySev).map(([sev, n]) => (
                <span
                  key={sev}
                  className="font-mono text-[14px] tabular-nums"
                  style={{ color: SEVERITY_COLOR[sev] ?? "var(--muted)" }}
                >
                  {sev}×{n}
                </span>
              ))}
            </div>
          </div>
          <div className="rpt-kpi-card is-static">
            <span className="rpt-kpi-label">未自动验证</span>
            <span className="rpt-kpi-value tabular-nums">{s.excluded_count ?? "—"}</span>
          </div>
          <div className="rpt-kpi-card is-static">
            <span className="rpt-kpi-label">生成时间</span>
            <span className="mt-1 text-[13px] font-medium leading-snug" style={{ color: "var(--text)" }}>
              {s.generated_at ? formatTime(s.generated_at) : "未记录"}
            </span>
          </div>
        </div>
        )}

        <div className="openui-report-toolbar flex flex-wrap items-center gap-2 rounded-2xl border px-4 py-3">
          <ReportDownloads key={report.id} reportId={report.id} hasSarif={!!report.sarif_uri && !!report.sarif_sha256} hasOpenUI={hasOpenUI} hasHtml={hasOpenUI} />
          {report.markdown_sha256 && (
            <span
              className="ml-auto truncate font-mono text-[11px]"
              style={{ color: "var(--muted)" }}
              title={`Markdown SHA256: ${report.markdown_sha256}${report.sarif_sha256 ? `\nSARIF SHA256: ${report.sarif_sha256}` : ""}${report.openui_sha256 ? `\nOpenUI SHA256: ${report.openui_sha256}` : ""}`}
            >
              sha256 {report.markdown_sha256.slice(0, 16)}…
            </span>
          )}
        </div>

        {findingReports.length > 0 && (
          <div className="flex flex-wrap items-center gap-2" aria-label="报告关联漏洞引用">
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--muted)]">证据引用</span>
            {findingReports.slice(0, 12).map((item, idx) => (
              <CitationChip
                key={item.finding_id}
                indexLabel={`[${idx + 1}]`}
                kindLabel={item.severity ?? "Finding"}
                title={item.title || item.finding_id}
                meta={`#${item.finding_id.slice(0, 8)}`}
                summary={`状态：${item.verify_status} · 报告版本 v${item.report?.version ?? "—"}`}
                onInspect={onOpenFinding ? () => onOpenFinding(item.finding_id) : undefined}
              />
            ))}
          </div>
        )}

        <ReportContent
          reportId={report.id}
          scrollContainer={scrollContainerRef.current}
          hasOpenUI={hasOpenUI}
          openuiSourceKind={s.openui_source ?? null}
          reportKind="task_report"
          taskReport={report}
          snapshotAt={s.generated_at ?? report.updated_at}
          findingDispositions={findingDispositions}
          onOpenFinding={onOpenFinding}
          onOpenFact={onOpenFact}
        />
      </div>
    );
  };

  return (
    <div ref={scrollContainerRef} className="h-full min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain p-5">
      <div className="openui-report-stage mx-auto flex min-w-0 max-w-6xl flex-col gap-6">
        <section className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold" style={{ color: "var(--text)" }}>任务总报告</h2>
            {versionSwitcher}
          </div>
          {error && (report || findingReports.length > 0) && (
            <div className="rpt-alert is-danger mb-3">
              {error}
            </div>
          )}
          {taskSection()}
        </section>
        <section className="min-w-0" aria-label="Finding 独立报告">
          <h2 className="mb-3 text-[15px] font-semibold" style={{ color: "var(--text)" }}>本任务 Finding 独立报告</h2>
          {loading
            ? <EmptyState title="正在读取 Finding 报告" />
            : <FindingReportList items={findingReports} onOpenFinding={onOpenFinding} />}
        </section>
        <TaskKnowledgeSection key={`${projectId}:${canvasId}`} projectId={projectId} canvasId={canvasId} />
      </div>
    </div>
  );
}

import { useJobRerun, CredentialRepairNotice } from "../useJobRerun";
import { useOperationFeedback } from "../use-operation-feedback";
import { FeedbackNotice } from "../FeedbackNotice";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import {
  CaretDown,
  DotsThree,
  PaperPlaneTilt,
  Pause,
  Play,
  Target,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import {
  api,
  type CanvasConvergence,
  type CanvasData,
  type CanvasNode,
  type FactSummary,
  type FindingTrace,
  type FindingSummary,
  type EffectiveFindingProtocol,
  type JobSummary,
  type TaskReport,
} from "../api";
import { useAuth } from "../auth";
import { canEditTaskIntent, taskIntentContentFromTarget, taskScopeEntriesFromTarget } from "../task-intent";
import { CanvasView } from "../CanvasView";
import { ResearchMapModeBar, SurfaceTreeView, readResearchMapMode, writeResearchMapMode, type ResearchMapMode } from "../canvas/SurfaceTreeView";
import { appendUniqueRows, initializePageProgress, loadNextPageWithCursorRecovery, mergeRefreshedPage, type PageProgress } from "../canvas-page-sync";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { composeRetryErrorMessage } from "../composeTaskModel";
import { useTaskRetry } from "../use-task-retry";
import { FindingDetailPanel } from "../FindingDetailPanel";
import { FactEvidenceTable } from "../FactEvidenceTable";
import { FactDetailPanel } from "../FactDetailPanel";
import { VERIFICATION_META } from "../semantics";
import { RunActions } from "../components/RunActions";
import { CliBadge } from "../components/CliBadge";
import { FilterBar } from "../components/FilterBar";
import { TaskFindingMobileCards, TaskJobMobileCards } from "../task-workbench/TaskWorkbenchMobileCards";
import { FACT_FILTER_KEYS, factPageFilterKey, readFactPageFilters, updateFactPageQuery, type FactFilterKey } from "../fact-page-state";
import { HumanInterventionBanner } from "../HumanInterventionBanner";
import { HumanFactCard } from "../HumanFactCard";
import { HumanMessageComposer } from "../HumanMessageComposer";
import {
  humanInterventionUiPrefUserKey,
  countPendingHumanInterventions,
  humanInterventionKindLabel,
  humanInterventionSubjectKind,
  humanMessageTargetNodeForJobId,
  humanMessageTargetNodeFromContext,
  jobCanReceiveHumanReply,
  listHumanInterventions,
  readHumanInterventionPrefs,
  writeHumanInterventionPrefs,
  type HumanInterventionItem,
  type HumanInterventionPrefs,
} from "../human-messages";
import { isCurrentHumanTaskCallback, mergeHumanInterventionDetails, useHumanInterventionDetails } from "../human-intervention-details";
import { JobDetailPanel } from "../JobDetailPanel";
import { UsageLedgerBoard } from "../UsageLedgerBoard";
import { MarkdownView } from "../MarkdownView";
import { ReportPanel } from "../ReportPanel";
import { taskWorkbenchCanvasLayerClass, taskWorkbenchListPaneClass } from "../task-workbench-layers";
import { SearchableMultiSelect } from "../SearchableSelect";
import { readMultiSearchParam } from "../searchable-select-model";
import { taskFindingQueryFilters, updateFindingQuery } from "../finding-query-state";
import { FINDING_VERIFY_OPTIONS, FINDING_VERIFY_LABELS } from "../finding-verification";
import { useFindingsQuery } from "../useFindingsQuery";
import { useCursorPageLoad } from "../useCursorPageLoad";
import { CursorPageControls } from "../components/CursorPageControls";
import { TaskOverview, type OverviewStatKind } from "../task-workbench/TaskOverview";
import { TaskJobsSubTabs, WorkspaceSnapshotsPanel } from "../task-workbench/WorkspaceSnapshotsPanel";
import { ActionButton, SmoothCollapse } from "../components/interactions/ActionPrimitives";
import { TaskWorkbenchHeader, useTaskHeaderCollapsed } from "../task-workbench/TaskWorkbenchHeader";
import { Activity, ActivitySearch, Clipboard, FileText, LayoutDashboard, MessagesSquare, Network, ShieldAlert } from "kubai-icons-react";
import { TaskGroupChat } from "../task-workbench/TaskGroupChat";
import { TaskWorkbenchShell } from "../task-workbench/TaskWorkbenchShell";
import { formatHubDecisionLabel } from "../task-workbench/hub-decision-label";
import { projectTaskActions } from "../task-workbench/task-actions";
import { buildOverviewStatSearchParams, useTaskOverviewStats } from "../task-workbench/overview-projection";
import {
  REFUTED_FINDING_STATUSES,
  projectCognitionStatus,
  projectDeliveryStatus,
  projectTaskOutcomeSummary,
  projectTaskStatusLines,
} from "../task-workbench/task-outcome";
import { projectTaskTrace } from "../task-workbench/task-trace";
import { normalizeLegacyTaskWorkbenchSearchParams, readTaskWorkbenchView, taskWorkbenchTabCountLabel, writeTaskWorkbenchView, type TaskWorkbenchView } from "../task-workbench/task-workbench-tabs";
import { ACTIVE_TASK_JOB_STATUSES, deriveTaskLifecycle, readScheduledStartAt } from "../task-lifecycle";
import {
  DataTable,
  EmptyState,
  SeverityBadge,
  StatusBadge,
  formatElapsed,
  formatTime,
  relativeTime,
  tdCls,
  thCls,
} from "../ui";

// Human-gated work is still active; current running elapsed therefore continues
// from the first actual start while a Job is waiting_human.
const ACTIVE_JOB = ACTIVE_TASK_JOB_STATUSES;
const RESUMABLE_JOB = new Set(["waiting_human", "orphan", "failed", "timeout"]);

function parseConvergenceFromTarget(target: Record<string, unknown> | undefined): CanvasConvergence | null {
  if (!target || typeof target !== "object") return null;
  const conv = target.convergence as Record<string, unknown> | undefined;
  if (!conv || typeof conv !== "object") return null;
  return {
    hub_paused: Boolean(conv.hub_paused),
    paused_reason: typeof conv.paused_reason === "string" ? conv.paused_reason : undefined,
    paused_at: typeof conv.paused_at === "string" ? conv.paused_at : undefined,
    auto_stopped: Boolean(conv.auto_stopped),
  };
}

async function loadFindingIndex(canvasId: string): Promise<FindingSummary[]> {
  const rows: FindingSummary[] = [];
  const seenCursors = new Set<string>();
  let after: string | null = null;
  for (let pageNumber = 0; pageNumber < 80; pageNumber += 1) {
    const page = await api.findingsPage({ canvas_id: canvasId, after, limit: 50 });
    rows.push(...page.items);
    if (!page.has_more || !page.next_cursor) return rows;
    if (seenCursors.has(page.next_cursor)) throw new Error("Finding 索引游标没有前进");
    seenCursors.add(page.next_cursor);
    after = page.next_cursor;
  }
  throw new Error("Finding 索引超过 4000 条安全上限");
}

/** 任务详情：只展示本任务范围 / 本任务发现 / 本任务过程画布（不混其它任务） */
export function TaskCanvasPage() {
  const confirm = useConfirmDialog();
  const { me } = useAuth();
  const { projectId, canvasId } = useParams<{ projectId: string; canvasId: string }>();
  const retryAction = useTaskRetry(`${projectId}:${canvasId}`, confirm);
  const activeCanvasIdRef = useRef<string | null>(canvasId ?? null);
  activeCanvasIdRef.current = canvasId ?? null;
  const taskGenerationRef = useRef({ canvasId, generation: 0 });
  if (taskGenerationRef.current.canvasId !== canvasId) {
    taskGenerationRef.current = { canvasId, generation: taskGenerationRef.current.generation + 1 };
  }
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTaskWorkbenchView(searchParams);
  const mapMode = readResearchMapMode(searchParams);
  const setMapMode = (next: ResearchMapMode) => setSearchParams((p) => writeResearchMapMode(p, next));
  useEffect(() => {
    const normalized = normalizeLegacyTaskWorkbenchSearchParams(searchParams);
    if (normalized) setSearchParams(normalized, { replace: true });
  }, [searchParams, setSearchParams]);
  const severities = readMultiSearchParam(searchParams, "severity");
  const profiles = readMultiSearchParam(searchParams, "profile");
  const verifyStatuses = readMultiSearchParam(searchParams, "verify");
  const findingFilters = taskFindingQueryFilters(searchParams, canvasId);
  const findingCursor = searchParams.get("cursor");
  const hasFindingQuery = Boolean(findingFilters.severity || findingFilters.profile || findingFilters.verify_status || findingCursor);
  const findingHead = useFindingsQuery(
    "global", undefined, { canvas_id: canvasId }, null, Boolean(projectId && canvasId),
  );
  const filteredFindings = useFindingsQuery(
    "global", undefined, findingFilters, findingCursor,
    Boolean(projectId && canvasId && tab === "findings" && hasFindingQuery),
    () => setSearchParams((prev) => updateFindingQuery(prev, "cursor", null), { replace: true }),
  );
  const findingList = hasFindingQuery ? filteredFindings : findingHead;
  const findings = findingHead.rows;
  const findingsHasMore = Boolean(findingHead.nextCursor);
  const factFilterKey = factPageFilterKey(readFactPageFilters(searchParams));
  const factFilters = useMemo(
    () => readFactPageFilters(searchParams),
    [factFilterKey],
  );
  const selectedFact = searchParams.get("fact");
  const selectedFinding = searchParams.get("finding");
  const selectedJob = searchParams.get("job");
  const traceFinding = searchParams.get("traceFinding");
  const focusNode = searchParams.get("focusNode");

  const [meta, setMeta] = useState<CanvasData["canvas"] | null>(null);
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [nodesCanvasId, setNodesCanvasId] = useState<string | null>(null);
  const [facts, setFacts] = useState<FactSummary[]>([]);
  const { factsSummary, findingsSummary, factsSummaryError, findingsSummaryError } = useTaskOverviewStats(projectId, canvasId);
  const [findingIndex, setFindingIndex] = useState<FindingSummary[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [findingIndexError, setFindingIndexError] = useState<string | null>(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [jobsCursor, setJobsCursor] = useState<string | null>(null);
  const [jobsHasMore, setJobsHasMore] = useState(false);
  const [jobsPageError, setJobsPageError] = useState<string | null>(null);
  const [factsCursor, setFactsCursor] = useState<string | null>(null);
  const [factsHasMore, setFactsHasMore] = useState(false);
  const [factsLoadingMore, setFactsLoadingMore] = useState(false);
  const [factsLoading, setFactsLoading] = useState(true);
  const [factsError, setFactsError] = useState<string | null>(null);
  const [factsRefresh, setFactsRefresh] = useState(0);
  const [jobStatusFilters, setJobStatusFilters] = useState<string[]>([]);
  const [jobRoleTypeFilters, setJobRoleTypeFilters] = useState<string[]>([]);
  const [jobKeyword, setJobKeyword] = useState("");
  const [convergence, setConvergence] = useState<CanvasConvergence | null>(null);
  const [convergenceBusy, setConvBusy] = useState(false);
  const rerunAction = useJobRerun(`${projectId}:${canvasId}`);
  const convBusy = convergenceBusy || rerunAction.busy !== null || retryAction.busy;
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const paginationRef = useRef<{ jobs: PageProgress | null; facts: PageProgress | null }>({
    jobs: null,
    facts: null,
  });
  const factsGenRef = useRef(0);
  const [clock, setClock] = useState(() => Date.now());
  /** 任务内容 / 审计范围：默认折叠，避免挤占画布 */
  const [scopeOpen, setScopeOpen] = useState(false);
  const [headerCollapsed, toggleHeaderCollapsed] = useTaskHeaderCollapsed();
  const [intentTitle, setIntentTitle] = useState("");
  const [intentContent, setIntentContent] = useState("");
  const [intentDirty, setIntentDirty] = useState(false);
  const [intentSaving, setIntentSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { message, kind, flash, clear } = useOperationFeedback(`${projectId}:${canvasId}`);
  const [taskReport, setTaskReport] = useState<TaskReport | null>(null);
  const [findingTrace, setFindingTrace] = useState<FindingTrace | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerNode, setComposerNode] = useState<CanvasNode | null>(null);
  const [composerInterventionId, setComposerInterventionId] = useState<string | null>(null);
  const [composerCanvasId, setComposerCanvasId] = useState<string | null>(null);
  const [ignoreBusyId, setIgnoreBusyId] = useState<string | null>(null);
  const prefUserKey = humanInterventionUiPrefUserKey(me);
  const jobsPage = useCursorPageLoad(JSON.stringify([projectId, canvasId, prefUserKey]));
  const refreshJobsRef = useRef<() => void>(() => {});
  const scopedNodes = useMemo(() => nodesCanvasId === canvasId ? nodes : [], [canvasId, nodes, nodesCanvasId]);
  const humanInterventionSources = useMemo(() => listHumanInterventions(scopedNodes), [scopedNodes]);
  const humanDetailNodes = useMemo(() => humanInterventionSources.map((item) => item.node), [humanInterventionSources]);
  const composerRequestNode = composerOpen && composerCanvasId === canvasId
    ? scopedNodes.find(node => node.id === composerInterventionId) ?? null : null;
  const { entries: humanDetailEntries, retry: retryHumanDetail } = useHumanInterventionDetails(canvasId ?? "", humanDetailNodes, composerRequestNode);
  const humanInterventions = useMemo(
    () => mergeHumanInterventionDetails(humanInterventionSources, humanDetailEntries),
    [humanDetailEntries, humanInterventionSources],
  );
  const undisplayedPendingInterventions = Math.max(
    0,
    countPendingHumanInterventions(scopedNodes) - humanInterventionSources.filter((item) => item.pending).length,
  );
  const composerIntervention = composerRequestNode
    ? mergeHumanInterventionDetails(listHumanInterventions([composerRequestNode]), humanDetailEntries)[0] ?? null : null;
  const [interventionPrefs, setInterventionPrefs] = useState<HumanInterventionPrefs>(() =>
    readHumanInterventionPrefs(prefUserKey, canvasId ?? ""),
  );

  // Lifecycle counters remain live while the task is open, independent of API polling.
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!canvasId || !projectId) return;
    let stop = false;
    setFindingIndex([]);
    setFindingIndexError(null);
    setJobsError(null);
    setJobsPageError(null);
    setJobs([]);
    setJobsCursor(null);
    setJobsHasMore(false);
    paginationRef.current = { jobs: null, facts: null };
    setMeta(null);
    setNodes([]);
    setNodesCanvasId(null);
    setTaskReport(null);
    setConvergence(null);
    setError(null);
    setComposerOpen(false);
    setComposerNode(null);
    setComposerInterventionId(null);
    setComposerCanvasId(null);
    setIgnoreBusyId(null);
    setInterventionPrefs(readHumanInterventionPrefs(prefUserKey, canvasId));
    loadFindingIndex(canvasId)
      .then((rows) => { if (!stop) setFindingIndex((before) => mergeRefreshedPage(before, rows)); })
      .catch((e) => { if (!stop) setFindingIndexError(String(e)); });
    let jobsReqSeq = 0, latestAppliedJobsSeq = 0;
    const tick = () => {
      api.jobsPage({ canvas_id: canvasId, limit: 50 }).then(((seq) => (js) => {
        if (stop || seq < latestAppliedJobsSeq) return;
        latestAppliedJobsSeq = seq;
        setJobs((before) => mergeRefreshedPage(js.items, before));
        if (!paginationRef.current.jobs) {
          paginationRef.current.jobs = initializePageProgress(null, js);
          setJobsCursor(paginationRef.current.jobs.cursor);
          setJobsHasMore(paginationRef.current.jobs.hasMore);
        }
        setJobsError(null);
      })(++jobsReqSeq), ((seq) => (e) => { if (!stop && seq >= latestAppliedJobsSeq) setJobsError(String(e)); })(jobsReqSeq));
    };
    refreshJobsRef.current = tick;
    tick();
    const t = setInterval(tick, 5000);
    return () => { stop = true; refreshJobsRef.current = () => {}; clearInterval(t); };
  }, [canvasId, projectId, prefUserKey]);

  useEffect(() => {
    if (findingHead.rows.length) {
      setFindingIndex((before) => mergeRefreshedPage(findingHead.rows, before));
    }
  }, [findingHead.rows]);

  useEffect(() => {
    if (!projectId || !canvasId) return;
    let stop = false;
    const tick = () => {
      api.projectReports(projectId, { canvas_id: canvasId })
        .then((aggregation) => {
          if (!stop) setTaskReport(aggregation.tasks[0]?.task_reports[0] ?? null);
        })
        .catch(() => {
          if (!stop) setTaskReport(null);
        });
    };
    tick();
    const timer = window.setInterval(tick, 5000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [projectId, canvasId]);

  useEffect(() => {
    if (!canvasId) return;
    let stop = false;
    factsGenRef.current += 1;
    setFacts([]);
    setFactsCursor(null);
    setFactsHasMore(false);
    setFactsLoadingMore(false);
    setFactsLoading(true);
    setFactsError(null);
    paginationRef.current.facts = null;
    const tick = async () => {
      try {
        const page = await api.factsPage(canvasId, {
          verification_status: factFilters.verification_status || undefined,
          evidence_kind: factFilters.evidence_kind || undefined,
          finding_id: factFilters.finding_id || undefined,
          job_id: factFilters.job_id || undefined,
          limit: 50,
        });
        if (stop) return;
        setFacts((before) => mergeRefreshedPage(page.items, before));
        setFactsLoading(false);
        setFactsError(null);
        if (!paginationRef.current.facts) {
          paginationRef.current.facts = initializePageProgress(null, page);
          setFactsCursor(paginationRef.current.facts.cursor);
          setFactsHasMore(paginationRef.current.facts.hasMore);
        }
      } catch (cause) {
        if (!stop) {
          setFactsLoading(false);
          setFactsError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 5000);
    return () => {
      stop = true;
      factsGenRef.current += 1;
      window.clearInterval(timer);
    };
  }, [canvasId, factFilterKey, factsRefresh]);

  useEffect(() => {
    if (!traceFinding || !canvasId) {
      setFindingTrace(null);
      return;
    }
    let alive = true;
    let requestSequence = 0;
    setFindingTrace(null);
    const loadTrace = () => {
      const request = ++requestSequence;
      api.finding(traceFinding)
        .then((detail) => {
          if (!alive || request !== requestSequence) return;
          if (detail.trace.source.canvas_id !== canvasId) {
            setError("Finding 不属于当前任务画布");
            return;
          }
          setFindingTrace(detail.trace);
          setError(null);
        })
        .catch((e) => {
          if (alive && request === requestSequence) setError(String(e));
        });
    };
    loadTrace();
    const timer = window.setInterval(loadTrace, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [canvasId, traceFinding]);

  const onCanvasData = useCallback((canvas: CanvasData) => {
    setMeta(canvas.canvas ?? null);
    setNodes(canvas.nodes ?? []);
    setConvergence(canvas.convergence ?? parseConvergenceFromTarget(canvas.canvas?.target_json));
    setNodesCanvasId(canvasId ?? null);
  }, [canvasId]);

  const loadMoreFacts = async () => {
    if (!canvasId || !factsHasMore || !factsCursor || factsLoadingMore) return;
    const generation = factsGenRef.current;
    const filters = { verification_status: factFilters.verification_status || undefined, evidence_kind: factFilters.evidence_kind || undefined, finding_id: factFilters.finding_id || undefined, job_id: factFilters.job_id || undefined, limit: 50 };
    const applyFactsPage = (page: { next_cursor: string | null; has_more: boolean }) => {
      paginationRef.current.facts = { cursor: page.next_cursor, hasMore: page.has_more };
      setFactsCursor(page.next_cursor); setFactsHasMore(page.has_more); setFactsError(null);
    };
    setFactsLoadingMore(true);
    try {
      await loadNextPageWithCursorRecovery({
        after: factsCursor, isCurrent: () => factsGenRef.current === generation,
        fetchPage: (after) => api.factsPage(canvasId, after ? { ...filters, after } : filters),
        onAppend: (next) => { setFacts((before) => appendUniqueRows(before, next.items)); applyFactsPage(next); },
        onReplace: (first) => { setFacts(first.items); applyFactsPage(first); },
        onClearCursor: () => { paginationRef.current.facts = null; setFactsCursor(null); setFactsHasMore(false); },
        onError: (cause) => setFactsError(cause instanceof Error ? cause.message : String(cause)),
      });
    } finally {
      if (factsGenRef.current === generation) setFactsLoadingMore(false);
    }
  };

  const loadMoreJobs = async () => {
    if (!canvasId || !jobsHasMore) return;
    const applyJobsPage = (page: { next_cursor: string | null; has_more: boolean }) => {
      paginationRef.current.jobs = { cursor: page.next_cursor, hasMore: page.has_more };
      setJobsCursor(page.next_cursor);
      setJobsHasMore(page.has_more);
      setJobsPageError(null);
    };
    await jobsPage.run((isCurrent) => loadNextPageWithCursorRecovery({
      after: jobsCursor, isCurrent,
      fetchPage: (after) => api.jobsPage({ canvas_id: canvasId, after, limit: 50 }),
      onAppend: (next) => { setJobs((before) => appendUniqueRows(before, next.items)); applyJobsPage(next); },
      onReplace: (first) => { setJobs(first.items); applyJobsPage(first); setJobsError(null); },
      onClearCursor: () => { paginationRef.current.jobs = { cursor: null, hasMore: true }; setJobsCursor(null); },
      onError: (e) => setJobsPageError(e instanceof Error ? e.message : String(e)),
    }));
  };

  const runConvergence = async (action: "pause" | "resume" | "drain" | "hub-now") => {
    if (!canvasId) return;
    setConvBusy(true);
    setMoreOpen(false);
    try {
      if (action === "pause") {
        const r = await api.pauseCanvasDecision(canvasId, "manual_pause");
        setConvergence(r.convergence);
        flash("已暂停");
      } else if (action === "resume") {
        const r = await api.resumeCanvasDecision(canvasId, false);
        setConvergence(r.convergence);
        flash("已继续");
      } else if (action === "drain") {
        const r = await api.drainCanvasPriority(canvasId);
        flash(`已清理 ${r.cancelled} 个低优先级 verify`);
      } else {
        await api.runCanvasHubNow(canvasId);
        flash("已请求一轮 Hub");
      }
    } catch (e) {
      flash(`操作失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setConvBusy(false);
    }
  };

  const toggleTaskExecution = async () => {
    if (!canvasId || !meta || meta.execution_state === "pausing") return;
    setConvBusy(true);
    try {
      const result = meta.execution_state === "paused"
        ? await api.startTask(canvasId)
        : await api.pauseTask(canvasId);
      setMeta((current) => current ? {
        ...current,
        execution_state: result.execution_state,
        execution_active_count: result.active_count,
        pending_count: result.pending_count,
      } : current);
      if (result.execution_state === "pausing") {
        flash(`暂停中，尚有 ${result.active_count} 个 Job 安全收尾`, "warn");
      } else if (result.execution_state === "paused") {
        flash(result.changed ? "任务已暂停" : "任务已经暂停");
      } else {
        flash(result.changed ? "任务已开始" : "任务已经处于开始状态");
      }
    } catch (e) {
      flash(`任务控制失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setConvBusy(false);
    }
  };

  const hasActiveJob = jobs.some((j) => ACTIVE_JOB.has(j.status));
  const canResumeSession = !hasActiveJob && jobs.length > 0;
  const canHardRetry = !hasActiveJob && jobs.length > 0;
  const activeJobs = jobs.filter((j) => ACTIVE_JOB.has(j.status));
  const rootNode = nodes.find((n) => n.node_type === "root");
  const rootStatus = rootNode?.status ?? meta?.root_status ?? null;
  const reportStatus = nodes.find((n) => n.node_type === "report")?.status ?? meta?.report_status ?? null;
  // Keep the scheduler-governed phase fields as a fallback while the L0 node
  // projection is still loading; the node values win once they are present.
  const canvasStatus = (meta as ({ status?: string } | null))?.status;
  const scheduledStartAt = readScheduledStartAt(meta?.target_json);
  const taskLifecycle = deriveTaskLifecycle({
    status: canvasStatus,
    activeCount: meta?.active_count,
    jobs,
    jobCount: meta?.job_count,
    rootStatus,
    reportStatus,
    endedAt: meta?.ended_at,
    startedAt: meta?.started_at,
    scheduledStartAt,
    executionState: meta?.execution_state,
    executionActiveCount: meta?.execution_active_count,
    pendingCount: meta?.pending_count,
    nowMs: clock,
  });
  const lifecycleActive = taskLifecycle.isActive;
  const isScheduled = taskLifecycle.status === "scheduled";
  const executionState = meta?.execution_state ?? "running";
  const executionPausing = executionState === "pausing";
  const executionPaused = executionState === "paused";
  const taskArchived = canvasStatus === "archived";
  const canEditIntent = canEditTaskIntent(me, taskArchived);
  useEffect(() => {
    if (intentDirty) return;
    setIntentTitle(meta?.title ?? "");
    setIntentContent(taskIntentContentFromTarget(meta?.target_json));
  }, [intentDirty, meta?.title, meta?.target_json]);
  // 生命周期从实际开始执行起算；定时排队阶段不算进生命周期。
  const executionElapsed = meta?.started_at
    ? formatElapsed(meta.started_at, lifecycleActive ? null : taskLifecycle.endedAt, clock)
    : "未开始";
  const startExecValue = meta?.started_at
    ? relativeTime(meta.started_at)
    : isScheduled && scheduledStartAt
      ? new Date(scheduledStartAt).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }) + "（北京）"
      : lifecycleActive
        ? "等待启动"
        : "—";
  const startExecTitle = meta?.started_at
    ? `实际开始 ${formatTime(meta.started_at)}`
    : isScheduled && scheduledStartAt
      ? `计划开始 ${new Date(scheduledStartAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}（北京时间）`
      : "尚未有 Job 实际开始";

  /** 强制退出画布上全部活动 Job（含 running） */
  const forceExitActive = async () => {
    if (!canvasId || activeJobs.length === 0) return;
    if (!await confirm({
      title: `强制退出 ${activeJobs.length} 个活动 Job？`,
      description: "将立即取消调度并回收沙箱，相关节点会标记为 cancelled，当前执行不可恢复。",
      confirmLabel: "全部强制退出",
      tone: "danger",
    })) return;
    setConvBusy(true);
    setMoreOpen(false);
    let cancelled = false;
    try {
      const r = await api.cancelCanvasActiveJobs(canvasId, "强制退出全部活动 Job");
      cancelled = true;
      flash(r.cancelled > 0 ? `已强制退出 ${r.cancelled} 个活动 Job` : "没有可退出的活动 Job");
      // 立即刷新列表
      const js = await api.jobsPage({ canvas_id: canvasId, limit: 50 });
      setJobs(js.items);
      setJobsCursor(js.next_cursor);
      setJobsHasMore(js.has_more);
    } catch (e) {
      if (cancelled) flash(`退出请求已完成，但刷新 Job 列表失败：${e instanceof Error ? e.message : e}`, "warn");
      else flash(`强制退出失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setConvBusy(false);
    }
  };

  /** 继续执行：默认旧冻结快照；身份漂移时要求逐 Job 按当前配置重跑。 */
  const resumeSession = async () => {
    if (!canvasId) return;
    setConvBusy(true);
    setMoreOpen(false);
    try {
      const r = await api.resumeTaskSession(canvasId);
      if (r.action === "already_running") flash(r.message ?? "任务已在执行");
      else if (r.action === "rerun_interrupted_jobs") {
        flash(r.message ?? `已重新入队 ${r.jobs?.length ?? 0} 个中断 Worker（同 Job ID、新 Attempt）`);
      }
      else if (r.action === "resume_job") flash(r.message ?? "已使用旧冻结快照重新执行单个 Job");
      else if (r.action === "start_now") flash(r.message ?? "已清除定时门禁，任务立即进入调度");
      else flash("没有中断 Worker；已唤醒 Hub 继续决策");
    } catch (e) {
      flash(`继续执行失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setConvBusy(false);
    }
  };

  const rerunOneJob = async (job: { id: string; type: string }, mode: "resume" | "current") => {
    if (!projectId || !canvasId || convergenceBusy) return;
    await rerunAction.run({ jobId: job.id, projectId, mode, onSuccess: async (isCurrent) => {
      const js = await api.jobsPage({ canvas_id: canvasId, limit: 50 });
      if (!isCurrent()) return;
      setJobs(js.items);
      setJobsCursor(js.next_cursor);
      setJobsHasMore(js.has_more);
    } });
  };

  /** 重试任务 = 清空本画布历史后从意图重新执行 */
  const saveTaskIntent = async () => {
    if (!canvasId || !canEditIntent) return;
    const title = intentTitle.trim();
    const content = intentContent.trim();
    if (!title) return flash("请写明希望得到的结果", "error");
    if (!content) return flash("请补充必要背景或边界", "error");
    setIntentSaving(true);
    try {
      const result = await api.updateTask(canvasId, { title, content });
      setMeta((prev) => prev
        ? { ...prev, title: result.title, target_json: result.target_json }
        : prev);
      setIntentTitle(result.title);
      setIntentContent(taskIntentContentFromTarget(result.target_json));
      setIntentDirty(false);
      flash(result.message);
    } catch (e) {
      flash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setIntentSaving(false);
    }
  };

  const retryTaskHard = async () => {
    if (!canvasId) return;
    try {
      const ok = await retryAction.run(canvasId, {
        title: `清空「${meta?.title ?? canvasId}」的历史并重新执行？`,
        description: meta?.target_json?.kind === "compose"
          ? "将清空本画布的运行数据，并按冻结种子重新投影后执行。项目历史 Finding 库存不会删除；若种子已失效，系统会拒绝重试。"
          : "将删除本任务的全部运行历史（Job、画布节点、本轮 Finding、报告），并按原意图从零重新执行。此操作不可撤销。",
        confirmLabel: "清空并重试",
        tone: "danger",
      });
      if (!ok) return;
      setMoreOpen(false);
      flash("已清空历史并重新开始执行");
      setScopeOpen(false);
    } catch (e) {
      flash(composeRetryErrorMessage(e), "error");
    }
  };

  useEffect(() => {
    if (!moreOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [moreOpen]);

  const scopeEntries = useMemo(() => taskScopeEntriesFromTarget(meta?.target_json), [meta]);

  /** 决策态文案：并入副标题，不用彩色 badge */
  const decisionLabel = useMemo(() => formatHubDecisionLabel(convergence), [convergence]);

  const findingsForProjection = findingIndex.length ? findingIndex : findings;
  const factsForProjection = factFilterKey === "|||" ? facts : [];
  const outcome = useMemo(() => projectTaskOutcomeSummary({
    objective: taskIntentContentFromTarget(meta?.target_json) || meta?.title || "",
    lifecycle: taskLifecycle,
    findings: findingsForProjection,
    facts: factsForProjection,
    findingsSummary,
    factsSummary,
    findingsStatsUnavailable: Boolean(findingsSummaryError),
    factsStatsUnavailable: Boolean(factsSummaryError),
    report: taskReport
      ? {
        version: taskReport.version,
        status: taskReport.status,
        generated_at: taskReport.summary_json?.generated_at ?? null,
        updated_at: taskReport.updated_at,
        created_at: taskReport.created_at,
      }
      : null,
    canvasUpdatedAt: meta?.created_at ?? null,
  }), [factsForProjection, factsSummary, factsSummaryError, findingsForProjection, findingsSummary, findingsSummaryError, meta?.created_at, meta?.target_json, meta?.title, taskLifecycle, taskReport]);
  const statusLines = useMemo(() => {
    const refutedSet = new Set<string>(REFUTED_FINDING_STATUSES);
    const refutedCount = findingsSummary
      ? findingsSummary.verify_status
        .filter((bucket) => refutedSet.has(bucket.key.trim().toLowerCase()))
        .reduce((sum, bucket) => sum + bucket.count, 0)
      : findingsForProjection.filter((finding) => refutedSet.has((finding.verify_status ?? "").trim().toLowerCase())).length;
    return projectTaskStatusLines(
      outcome.lifecycle,
      projectCognitionStatus({
        confirmed_count: outcome.confirmed_count,
        pending_verification_count: outcome.pending_verification_count,
        needs_human_count: outcome.needs_human_count,
        conflict_count: outcome.conflict_count,
        refuted_count: refutedCount,
      }),
      projectDeliveryStatus(taskReport, outcome.report_stale),
    );
  }, [findingsForProjection, findingsSummary, outcome, taskReport]);
  const pendingActions = useMemo(() => projectTaskActions({
    findings: findingsForProjection,
    facts: factsForProjection,
    jobs,
    interventions: humanInterventions.map((item) => ({
      id: item.node.id,
      reason: item.reason,
      findingId: item.findingId,
      jobId: item.jobId,
      pending: item.pending,
      guidance: item.guidance,
      guidanceStatus: item.guidanceStatus,
      detailStatus: item.detailStatus,
      detailVersionMatches: item.detailVersionMatches,
      detailError: item.detailError,
      subjectKind: humanInterventionSubjectKind(item.node),
      subjectLabel: humanInterventionKindLabel(item.node),
    })),
    reportStale: outcome.report_stale,
  }), [factsForProjection, findingsForProjection, humanInterventions, jobs, outcome.report_stale]);
  const trace = useMemo(() => projectTaskTrace({
    objective: outcome.objective,
    createdAt: meta?.created_at ?? outcome.last_updated_at,
    jobs, targetJson: meta?.target_json,
    facts: factsForProjection,
    findings: findingsForProjection,
    report: taskReport,
    lifecycleLabel: taskLifecycle.label,
    lifecycleReason: outcome.lifecycle_reason,
  }), [factsForProjection, findingsForProjection, jobs, meta?.created_at, meta?.target_json, outcome.last_updated_at, outcome.lifecycle_reason, outcome.objective, taskLifecycle.label, taskReport]);

  const setTab = (next: TaskWorkbenchView) => {
    setSearchParams(writeTaskWorkbenchView(searchParams, next), { replace: true });
  };

  const openOverviewStat = (kind: OverviewStatKind) => {
    setSearchParams(buildOverviewStatSearchParams(searchParams, kind), { replace: true });
  };

  const setQuery = (key: "finding" | "job" | "traceFinding" | "focusNode", value: string | null) => {
    const sp = new URLSearchParams(searchParams);
    if (value) sp.set(key, value);
    else sp.delete(key);
    setSearchParams(sp, { replace: true });
  };

  const clearFilters = (keys: readonly string[]) => {
    const next = new URLSearchParams(searchParams);
    for (const key of keys) next.delete(key);
    setSearchParams(next, { replace: true });
  };
  const setMultiQuery = (key: "severity" | "profile" | "verify", values: string[]) => {
    setSearchParams(updateFindingQuery(searchParams, key, values), { replace: true });
  };

  const setFactQuery = (key: FactFilterKey | "fact", value: string | readonly string[] | null) => {
    const next = updateFactPageQuery(searchParams, key, value);
    if (key === "fact" && typeof value === "string" && value) {
      next.delete("finding");
      next.delete("job");
    }
    setSearchParams(next, { replace: true });
  };

  const openFromFact = (kind: "finding" | "job", id: string) => {
    const next = updateFactPageQuery(searchParams, "fact", null);
    next.set(kind, id);
    setSearchParams(next, { replace: true });
  };

  const focusFindingTrace = (findingId: string) => {
    const sp = writeTaskWorkbenchView(searchParams, "canvas");
    sp.delete("finding");
    sp.delete("focusNode");
    sp.set("traceFinding", findingId);
    setSearchParams(sp, { replace: true });
  };

  if (!projectId || !canvasId) return null;

  // 待人工处理事实（needs_human 的 fact 节点）
  const humanFacts = nodes.filter(
    (n) => n.node_type === "fact" && n.verification_status === "needs_human",
  );
  const updateInterventionPrefs = (prefs: HumanInterventionPrefs) => {
    setInterventionPrefs(prefs);
    if (canvasId) writeHumanInterventionPrefs(prefUserKey, canvasId, prefs);
  };
  const openHumanReply = (target: CanvasNode | null, requested?: HumanInterventionItem) => {
    const targetJobId = target?.job_id ?? (typeof target?.body_json?.job_id === "string" ? target.body_json.job_id : null);
    const intervention = requested ?? listHumanInterventions(scopedNodes, scopedNodes.length).find((item) => item.jobId === targetJobId && item.pending);
    setComposerNode(target);
    setComposerInterventionId(intervention?.node.id ?? null);
    setComposerCanvasId(canvasId ?? null);
    setComposerOpen(true);
  };
  const openAction = (action: { recommended_action: string; evidence_refs: string[] }) => {
    if (action.recommended_action === "review_report") {
      setTab("report");
      return;
    }
    const findingId = action.evidence_refs.find((ref) => ref.startsWith("finding:"))?.slice("finding:".length);
    const jobId = action.evidence_refs.find((ref) => ref.startsWith("job:"))?.slice("job:".length);
    const factId = action.evidence_refs.find((ref) => ref.startsWith("fact:"))?.slice("fact:".length);
    if (action.recommended_action === "reply_to_agent" && jobId) {
      openHumanReply(humanMessageTargetNodeForJobId(jobId, nodes, jobs));
      return;
    }
    if (findingId) setQuery("finding", findingId);
    else if (factId) setFactQuery("fact", factId);
    else if (jobId) setQuery("job", jobId);
    else {
      const humanId = action.evidence_refs.find((ref) => ref.startsWith("human:"))?.slice("human:".length);
      if (humanId) { setTab("canvas"); setQuery("focusNode", humanId); }
    }
  };
  const ignoreIntervention = async (item: HumanInterventionItem) => {
    if (!canvasId) return;
    const requestCanvasId = canvasId;
    const requestGeneration = taskGenerationRef.current.generation;
    const isCurrent = () => requestGeneration === taskGenerationRef.current.generation && isCurrentHumanTaskCallback(requestCanvasId, activeCanvasIdRef.current);
    setIgnoreBusyId(item.node.id);
    let ignored = false;
    try {
      const result = await api.ignoreHumanIntervention(requestCanvasId, item.node.id);
      ignored = true;
      if (!isCurrent()) return;
      setNodes((current) => current.map((node) => (
        node.id === item.node.id
          ? { ...node, status: "ignored", body_json: { ...node.body_json, resolution: "ignored" } }
          : result.job_resumed && result.job_id && node.job_id === result.job_id && (node.node_type === "job" || node.node_type === "intent" || node.node_type === "report")
            ? { ...node, status: "pending" }
            : node
      )));
      const js = await api.jobsPage({ canvas_id: requestCanvasId, limit: 50 });
      if (!isCurrent()) return;
      setJobs(js.items);
      flash(result.job_resumed ? "已忽略并继续推进" : "已忽略");
    } catch (error) {
      if (!isCurrent()) return;
      if (ignored) flash(`已忽略，但刷新 Job 列表失败：${error instanceof Error ? error.message : error}`, "warn");
      else flash(`忽略失败：${error instanceof Error ? error.message : error}`, "error");
    } finally {
      if (isCurrent()) setIgnoreBusyId(null);
    }
  };
  const visibleFindings = findingList.rows;
  const pageError = [error, findingIndexError, jobsError, tab === "findings" ? null : findingHead.error].filter(Boolean).join("\n");
  const profileOptions = Array.from(new Set([
    ...profiles,
    ...[...findingIndex, ...findings, ...visibleFindings].map(finding => finding.profile),
  ])).sort().map(value => ({ value, label: value }));
  const findingProtocol = (meta?.target_json?.effective_finding_protocol ?? null) as EffectiveFindingProtocol | null;
  const findingIdByNodeId = useMemo(
    () => new Map(
      [...findingIndex, ...findings]
        .filter((finding) => finding.node_id)
        .map((finding) => [finding.node_id as string, finding.id]),
    ),
    [findingIndex, findings],
  );
  const factFindingFilterOptions = useMemo(
    () => Array.from(new Map(
      [...findingIndex, ...findings].map((finding) => [
        finding.id,
        { value: finding.id, label: `${finding.title} · ${finding.id.slice(0, 8)}` },
      ]),
    ).values()),
    [findingIndex, findings],
  );
  const factJobFilterOptions = useMemo(
    () => jobs.map((job) => ({ value: job.id, label: `${job.role_name ?? job.type} · ${job.id.slice(0, 8)}` })),
    [jobs],
  );
  const jobRoleTypeOptions = useMemo(
    () => Array.from(new Set(jobs.flatMap((job) => [job.role_name, job.type].filter((value): value is string => Boolean(value))))).sort(),
    [jobs],
  );
  const visibleJobs = useMemo(() => {
    const keyword = jobKeyword.trim().toLowerCase();
    return jobs.filter((job) => {
      const matchesStatus = !jobStatusFilters.length || jobStatusFilters.includes(job.status);
      const matchesRoleType = !jobRoleTypeFilters.length || jobRoleTypeFilters.some((value) => job.role_name === value || job.type === value);
      const searchable = [job.id, job.type, job.role_name, job.agent_cli, job.model, job.runtime_image_key, job.credential_provider, job.error]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return matchesStatus && matchesRoleType && (!keyword || searchable.includes(keyword));
    });
  }, [jobKeyword, jobRoleTypeFilters, jobStatusFilters, jobs]);
  const hasJobFilters = Boolean(jobStatusFilters.length || jobRoleTypeFilters.length || jobKeyword);
  // 操作列的按钮只在可回复 / 有待处理介入 / Job 活动时出现；整列没有动作时不占宽度。
  const jobRowHasActions = visibleJobs.some(
    (job) =>
      jobCanReceiveHumanReply(job) ||
      humanInterventions.some((row) => row.jobId === job.id && row.pending) ||
      ACTIVE_JOB.has(job.status) ||
      RESUMABLE_JOB.has(job.status),
  );

  const jobElapsed = (job: JobSummary) => {
    if (!job.started_at) return "—";
    if (!job.finished_at && !ACTIVE_JOB.has(job.status)) return "—";
    return formatElapsed(job.started_at, job.finished_at, clock);
  };

  const tabs: { key: TaskWorkbenchView; countLabel?: string; icon: typeof LayoutDashboard }[] = [
    { key: "overview", icon: LayoutDashboard },
    { key: "chat", icon: MessagesSquare },
    { key: "canvas", icon: Network },
    { key: "facts", countLabel: taskWorkbenchTabCountLabel(facts.length, factsHasMore), icon: Clipboard },
    { key: "findings", countLabel: taskWorkbenchTabCountLabel(findings.length, findingsHasMore), icon: ShieldAlert },
    { key: "jobs", countLabel: taskWorkbenchTabCountLabel(jobs.length, jobsHasMore), icon: Activity },
    { key: "traffic", icon: ActivitySearch },
    { key: "report", icon: FileText },
  ];

  return (
    <TaskWorkbenchShell
      view={tab}
      tabs={tabs}
      onViewChange={setTab}
      tabBarExtra={tab === "canvas" ? <ResearchMapModeBar mode={mapMode} onChange={setMapMode} /> : null}
      header={(
        <TaskWorkbenchHeader
          projectId={projectId}
          title={meta?.title ?? "加载任务…"}
          outcome={outcome}
          statusLines={statusLines}
          findingProtocol={findingProtocol}
          decisionLabel={decisionLabel}
          createdAt={meta?.created_at}
          startExecValue={startExecValue}
          startExecTitle={startExecTitle}
          lifecycleActive={lifecycleActive}
          executionElapsed={executionElapsed}
          startedAt={meta?.started_at}
          endValue={isScheduled ? "定时等待" : lifecycleActive ? "进行中" : taskLifecycle.endedAt ? formatTime(taskLifecycle.endedAt) : "—"}
          endTitle={taskLifecycle.endedAt && !lifecycleActive ? formatTime(taskLifecycle.endedAt) : undefined}
          countsReady={Boolean(meta)}
          onOpenStat={openOverviewStat}
          onOpenReport={() => setTab("report")}
          collapsed={headerCollapsed}
          onToggleCollapsed={toggleHeaderCollapsed}
          actions={(
            <>
          {!taskArchived && (
            <ActionButton
              variant={executionPaused ? "primary" : "warn"}
              size="sm"
              disabled={convBusy || executionPausing || !meta}
              onClick={() => void toggleTaskExecution()}
              icon={executionPaused ? <Play size={12} /> : <Pause size={12} />}
              title={executionPausing
                ? `暂停中，尚有 ${meta?.execution_active_count ?? 0} 个 Job 安全收尾`
                : executionPaused
                  ? "解除任务执行门禁；不会清除定时计划或重试失败 Job"
                  : "阻止领取新 Job；已运行 Job 会安全收尾"}
            >
              {executionPausing
                ? `暂停中 · ${meta?.execution_active_count ?? 0} 个收尾`
                : executionPaused
                  ? "开始"
                  : "暂停"}
            </ActionButton>
          )}
          <div className="relative" ref={moreRef}>
            <button
              type="button"
              disabled={convBusy}
              onClick={() => setMoreOpen((v) => !v)}
              aria-label="更多"
              className="flex size-8 items-center justify-center rounded-full text-zinc-400 ring-1 ring-[var(--line)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-strong)] disabled:opacity-40"
            >
              <DotsThree size={16} weight="bold" />
            </button>
            {moreOpen && (
              <div className="theme-drawer absolute right-0 top-full z-20 mt-1 min-w-[13.5rem] overflow-hidden rounded-xl py-1 shadow-xl ring-1 ring-[var(--line-strong)]">
                <button
                  type="button"
                  disabled={convBusy || !convergence}
                  onClick={() => runConvergence(convergence?.hub_paused ? "resume" : "pause")}
                  className="block w-full px-3 py-2 text-left text-[12px] text-[var(--text)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {convergence?.hub_paused ? "继续 Hub 自动决策" : "暂停 Hub 自动决策"}
                </button>
                <button
                  type="button"
                  disabled={convBusy || (!canResumeSession && !hasActiveJob)}
                  title={
                    hasActiveJob
                      ? "任务已在执行"
                      : canResumeSession
                        ? "优先使用旧冻结快照重新执行全部启动中断 Worker（同 Job ID、新 Attempt）；身份漂移时会返回 SNAPSHOT_STALE"
                        : "还没有执行记录"
                  }
                  onClick={() => void resumeSession()}
                  className="block w-full px-3 py-2 text-left text-[12px] text-[var(--text)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  旧快照继续执行
                </button>
                <button
                  type="button"
                  disabled={convBusy}
                  onClick={() => runConvergence("hub-now")}
                  className="block w-full px-3 py-2 text-left text-[12px] text-[var(--text)] hover:bg-[var(--surface-hover)]"
                >
                  立即跑一轮 Hub
                </button>
                <button
                  type="button"
                  disabled={convBusy}
                  onClick={() => runConvergence("drain")}
                  className="block w-full px-3 py-2 text-left text-[12px] text-[var(--text)] hover:bg-[var(--surface-hover)]"
                >
                  清理低优先级 verify
                </button>
                <div className="ds-menu-divider" role="separator" />
                <button
                  type="button"
                  disabled={convBusy || !hasActiveJob}
                  title={
                    hasActiveJob
                      ? `强制退出 ${activeJobs.length} 个活动 Job（含 running）`
                      : "当前没有活动 Job"
                  }
                  onClick={() => void forceExitActive()}
                  className="block w-full px-3 py-2 text-left text-[12px] text-[var(--badge-failed)] hover:bg-red-500/[.08] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  强制退出活动 Job{hasActiveJob ? ` (${activeJobs.length})` : ""}
                </button>
                <button
                  type="button"
                  disabled={convBusy || !canHardRetry}
                  title={
                    hasActiveJob
                      ? "仍有活动 Job，请先取消"
                      : jobs.length === 0
                        ? "还没有执行记录"
                        : "清空本任务全部历史后从意图重跑"
                  }
                  onClick={() => void retryTaskHard()}
                  className="block w-full px-3 py-2 text-left text-[12px] text-[var(--badge-failed)] hover:bg-red-500/[.08] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  重试任务
                </button>
              </div>
            )}
          </div>
            </>
          )}
        />
      )}
      belowHeader={!headerCollapsed && (scopeEntries.length > 0 || canEditIntent) ? (
        <div className="task-workbench-scope mx-3 mt-2 shrink-0 rounded-2xl bg-white/[.018] ring-1 ring-white/[.04]">
          <button
            type="button"
            onClick={() => setScopeOpen((v) => !v)}
            aria-expanded={scopeOpen}
            className="flex w-full items-center gap-1.5 px-4 py-2.5 text-left transition-colors hover:bg-white/[.02]"
          >
            <Target size={13} className="shrink-0 text-acc-500" />
            <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-zinc-600">
              {scopeEntries[0]?.[0] === "内容" ? "任务内容" : "本次审计范围"}
            </span>
            {!scopeOpen && (
              <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
                {scopeEntries
                  .map(([, v]) => v)
                  .join(" · ")
                  .replace(/\s+/g, " ")}
              </span>
            )}
            {scopeOpen && <span className="flex-1" />}
            <CaretDown
              size={14}
              className={`shrink-0 text-zinc-600 transition-transform ${scopeOpen ? "rotate-180" : ""}`}
            />
          </button>
          <SmoothCollapse open={scopeOpen}>
            <div className="flex flex-wrap gap-2 border-t border-white/[.04] px-4 py-2.5">
              {canEditIntent ? (
                <form
                  className="flex w-full flex-col gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveTaskIntent();
                  }}
                >
                  <label className="block">
                    <span className="mb-1.5 block font-mono text-[10px] uppercase tracking-[0.14em] text-zinc-500">
                      希望得到什么结果
                    </span>
                    <input
                      value={intentTitle}
                      maxLength={200}
                      onChange={(event) => {
                        setIntentTitle(event.target.value);
                        setIntentDirty(true);
                      }}
                      className="theme-input-surface w-full border px-3.5 py-2.5 text-[13px] leading-6 text-zinc-200 outline-none transition-colors placeholder:text-zinc-600"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1.5 block font-mono text-[10px] uppercase tracking-[0.14em] text-zinc-500">
                      必要背景、边界与完成标准
                    </span>
                    <textarea
                      value={intentContent}
                      maxLength={20_000}
                      rows={5}
                      onChange={(event) => {
                        setIntentContent(event.target.value);
                        setIntentDirty(true);
                      }}
                      className="theme-input-surface min-h-36 w-full resize-y border px-3.5 py-2.5 text-[13px] leading-6 text-zinc-200 outline-none transition-colors placeholder:text-zinc-600"
                    />
                  </label>
                  <p className="text-[11px] leading-5 text-zinc-600">
                    保存后只影响后续 Hub 读图、新派生 Job 与显式重试；不会改写已在跑或已结束 Job 的冻结快照。
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={intentSaving || !intentDirty || !intentTitle.trim() || !intentContent.trim()}
                      className="rounded-full bg-white/[.06] px-3 py-1.5 text-[11px] text-zinc-200 ring-1 ring-white/[.08] transition-colors hover:bg-white/[.1] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {intentSaving ? "保存中…" : "保存"}
                    </button>
                  </div>
                </form>
              ) : (
                scopeEntries.map(([k, v]) =>
                  typeof v === "string" && k === "内容" ? (
                    <div key={k} className="theme-surface w-full rounded-xl px-4 py-3 ring-1">
                      <MarkdownView markdown={v} />
                    </div>
                  ) : (
                    <span
                      key={k}
                      className="theme-chip inline-flex max-w-full items-baseline gap-1.5 rounded-full px-2.5 py-1 ring-1"
                    >
                      <span className="shrink-0 font-mono text-[9px] text-zinc-600">{k}</span>
                      <span className="truncate text-[10px] text-zinc-300">{v}</span>
                    </span>
                  ),
                )
              )}
            </div>
          </SmoothCollapse>
        </div>
      ) : null}
      notices={(
        <>
      <CredentialRepairNotice message={rerunAction.message} repair={rerunAction.repair} />
      {pageError && (
        <div role="alert" className="mx-3 mb-2 whitespace-pre-line rounded-2xl bg-red-950/25 px-4 py-3 text-[11px] text-red-300 ring-1 ring-red-400/20">
          {pageError}
        </div>
      )}
      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />

      {humanInterventions.length > 0 && (
        <HumanInterventionBanner
          items={humanInterventions}
          undisplayedPendingCount={undisplayedPendingInterventions}
          prefs={interventionPrefs}
          ignoreBusyId={ignoreBusyId}
          onPrefsChange={updateInterventionPrefs}
          onReply={(item) => openHumanReply(humanMessageTargetNodeFromContext(item.node, scopedNodes, jobs), item)}
          onIgnore={(item) => void ignoreIntervention(item)}
          onOpenFinding={(findingId) => setQuery("finding", findingId)}
          onOpenJob={(jobId) => setQuery("job", jobId)}
          onRetryDetail={(item) => retryHumanDetail(item.node)}
        />
      )}
        </>
      )}
    >
        <div className={taskWorkbenchCanvasLayerClass(tab === "canvas")} aria-hidden={tab !== "canvas"}>
          <div className="relative h-full min-h-0 flex-1">
            <CanvasView
              canvasId={canvasId}
              active={tab === "canvas"}
              onData={onCanvasData}
              trace={findingTrace}
              focusNodeId={focusNode}
              findingIdByNodeId={findingIdByNodeId}
              onOpenFact={(factId) => setFactQuery("fact", factId)}
              onTraceFinding={focusFindingTrace}
              onExitTrace={() => {
                const sp = new URLSearchParams(searchParams);
                sp.delete("traceFinding");
                sp.delete("focusNode");
                setSearchParams(sp, { replace: true });
              }}
              onSendHumanMessage={(node) => openHumanReply(humanMessageTargetNodeFromContext(node, nodes, jobs))}
              humanMessagePanelCollapsed={interventionPrefs.messagesCollapsed}
              onToggleHumanMessagePanel={() => updateInterventionPrefs({
                ...interventionPrefs,
                messagesCollapsed: !interventionPrefs.messagesCollapsed,
              })}
            />
            {tab === "canvas" && mapMode === "surface" && (
              <div className="absolute inset-0 z-20"><SurfaceTreeView canvasId={canvasId} projectId={projectId} taskTitle={meta?.title} active onOpenFinding={(id) => setQuery("finding", id)} /></div>
            )}
          </div>
        </div>

        {tab === "overview" && (
          <div className={`${taskWorkbenchListPaneClass()} min-h-0 overflow-hidden`}>
            <TaskOverview
              outcome={outcome}
              actions={pendingActions}
              trace={trace}
              confirmedFindings={findingsForProjection.filter((finding) => finding.verify_status === "confirmed")}
              onOpenFinding={(findingId) => setQuery("finding", findingId)}
              onOpenAction={openAction}
              onOpenView={setTab}
              onOpenStat={openOverviewStat}
            />
          </div>
        )}

        {tab === "chat" && (<div className={`${taskWorkbenchListPaneClass()} min-h-0 min-w-0 w-full overflow-hidden`}><TaskGroupChat canvasId={canvasId} projectId={projectId ?? null} jobs={jobs} nodes={nodes} findingIdByNodeId={findingIdByNodeId} executionPaused={executionPaused} hasMoreJobs={jobsHasMore} loadingMoreJobs={jobsPage.loading} loadMoreJobsError={jobsPageError} onLoadMoreJobs={() => void loadMoreJobs()} onOpenJob={(id) => setQuery("job", id)} onOpenFinding={(id) => setQuery("finding", id)} onOpenFact={(id) => setFactQuery("fact", id)} onMessageCreated={(msg) => { refreshJobsRef.current(); flash(msg?.canvas_paused || executionPaused ? "消息已写入投递账本（当前任务处于暂停状态，实际投递以账本为准）" : "消息已写入投递账本"); }} /></div>)}
        {tab === "report" && (
          <div className={`${taskWorkbenchListPaneClass()} min-h-0 overflow-hidden`}>
            <ReportPanel canvasId={canvasId} projectId={projectId} onOpenFinding={(findingId) => setQuery("finding", findingId)} />
          </div>
        )}

        {tab === "traffic" && (
          <div className={`${taskWorkbenchListPaneClass()} overflow-y-auto p-4 sm:p-6`}>
            <TrafficAuditExplorer scope="task" projectId={projectId} canvasId={canvasId} initialEvidenceId={searchParams.get("evidence")} />
          </div>
        )}

        {tab === "facts" && (
          <div className={`${taskWorkbenchListPaneClass()} overflow-y-auto p-4 sm:p-6`}>
            <FilterBar label="事实证据筛选" summary={!factsLoading && !factsError && `已加载 ${facts.length} 条`}
              onClear={FACT_FILTER_KEYS.some(key => factFilters[key].length) ? () => clearFilters(FACT_FILTER_KEYS) : undefined}>
              <SearchableMultiSelect label="人工信任状态" value={factFilters.verification_status} onChange={(values) => setFactQuery("verification_status", values)} placeholder="全部状态" options={["unverified", "verifying", "verified", "rejected", "needs_human"].map((value) => ({ value, label: VERIFICATION_META[value].label }))} />
              <SearchableMultiSelect label="证据类型" value={factFilters.evidence_kind} onChange={(values) => setFactQuery("evidence_kind", values)} placeholder="全部类型" options={[{ value: "review", label: "独立复核" }, { value: "test", label: "运行测试" }]} />
              <SearchableMultiSelect label="关联 Finding" value={factFilters.finding_id} onChange={(values) => setFactQuery("finding_id", values)} placeholder="全部 Finding" options={factFindingFilterOptions} />
              <SearchableMultiSelect label="产出 Job" value={factFilters.job_id} onChange={(values) => setFactQuery("job_id", values)} placeholder="全部 Job" options={factJobFilterOptions} />
            </FilterBar>

            {factsError ? (
              <EmptyState title="事实加载失败" hint={factsError} action={<button type="button" onClick={() => setFactsRefresh((value) => value + 1)} className="rounded-md bg-white/[.06] px-3 py-1.5 text-[11px] text-zinc-300 ring-1 ring-white/[.1]">重新加载</button>} />
            ) : factsLoading ? (
              <div className="p-8 text-center font-mono text-[12px] text-zinc-600">正在加载事实…</div>
            ) : facts.length === 0 ? (
              <EmptyState title="没有匹配的事实" />
            ) : (
              <>
                <FactEvidenceTable facts={facts} onOpenFact={(id) => setFactQuery("fact", id)}
                  onOpenFinding={(id) => setQuery("finding", id)} onOpenJob={(id) => setQuery("job", id)} />
                {factsHasMore && (
                  <button type="button" disabled={factsLoadingMore} onClick={() => void loadMoreFacts()} className="mt-3 rounded-full px-3 py-1.5 font-mono text-[10px] text-acc-300 ring-1 ring-acc-400/25 hover:bg-acc-400/[.08] disabled:opacity-50">
                    {factsLoadingMore ? "加载中…" : "加载更多事实"}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {tab === "findings" && (
          <div className={`${taskWorkbenchListPaneClass()} overflow-y-auto p-4 sm:p-6`}>
            <FilterBar label="任务发现筛选" summary={!findingList.loading && !findingList.error && `当前页 ${visibleFindings.length} 条`}
              onClear={profiles.length || severities.length || verifyStatuses.length ? () => clearFilters(["profile", "severity", "verify", "cursor"]) : undefined}>
              <SearchableMultiSelect label="审计方向" value={profiles} onChange={(values) => setMultiQuery("profile", values)} placeholder="全部方向" options={profileOptions} />
              <SearchableMultiSelect label="风险等级" value={severities} onChange={(values) => setMultiQuery("severity", values)} placeholder="全部等级" options={["critical", "high", "medium", "low", "info"].map((value) => ({ value, label: value }))} />
              <SearchableMultiSelect label="验证状态" value={verifyStatuses} onChange={(values) => setMultiQuery("verify", values)} placeholder="全部验证状态" options={FINDING_VERIFY_OPTIONS} />
            </FilterBar>
            <p className="theme-muted mb-3 text-[12px]">筛选覆盖本任务的全部发现。</p>

            {/* 待人工处理事实：hub 无法自动裁决的 fact，人工确认/排除后才会推进报告 */}
            {humanFacts.length > 0 && (
              <div className="mb-4">
                <div className="mb-2 font-mono text-[9px] uppercase tracking-[0.16em] text-amber-300">
                  待人工处理事实（{humanFacts.length}）
                </div>
                <div className="flex max-w-3xl flex-col gap-2">
                  {humanFacts.map((n) => (
                    <HumanFactCard
                      key={n.id}
                      canvasId={canvasId}
                      node={n}
                      onDone={flash}
                    />
                  ))}
                </div>
              </div>
            )}

            {findingList.error ? (
              <p role="alert" className="text-[13px] text-red-300">发现加载失败：{findingList.error}</p>
            ) : findingList.loading ? (
              <p role="status" className="text-[13px] text-zinc-500">正在加载发现…</p>
            ) : visibleFindings.length === 0 ? (
              <EmptyState title="当前筛选暂无发现" hint="可以清空筛选或返回第一页，查看本任务的其他发现。" />
            ) : (
              <>
              <div className="hidden min-w-0 md:block"><DataTable>
                <table className="w-full min-w-[780px] table-fixed">
                  <thead>
                    <tr>
                      <th className={`${thCls} w-[136px] whitespace-nowrap`}>风险等级</th>
                      <th className={thCls}>标题</th>
                      <th className={`${thCls} w-[22%] whitespace-nowrap`}>位置</th>
                      <th className={`${thCls} w-[104px] whitespace-nowrap`}>验证</th>
                      <th className={`${thCls} w-[108px] whitespace-nowrap`}>时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleFindings.map((f) => (
                      <tr key={f.id} onClick={() => setQuery("finding", f.id)} className="cursor-pointer transition-colors hover:bg-ink-850/80">
                        <td className={`${tdCls} align-top whitespace-nowrap`}><SeverityBadge severity={f.severity} /></td>
                        <td className={`${tdCls} align-top min-w-0`}>
                          <button type="button" title={f.title} className="block w-full text-left font-medium leading-snug text-zinc-100 hover:text-acc-400">
                            <span className="line-clamp-2 break-words [overflow-wrap:anywhere]">{f.title}</span>
                          </button>
                          {f.summary && <div className="mt-1 line-clamp-2 break-words [overflow-wrap:anywhere] text-[12px] leading-5 text-zinc-500">{f.summary}</div>}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-zinc-500">
                            <span className="max-w-full truncate text-zinc-400" title={f.profile}>{f.profile}</span>
                            <span>
                              {f.scoring_json?.base_score == null
                                ? "未评分"
                                : `${String(f.scoring_json.standard)} ${String(f.scoring_json.version)} · ${String(f.scoring_json.base_score)} · ${String(f.scoring_json.exploitability_label ?? "难度未知")}`}
                            </span>
                          </div>
                        </td>
                        <td className={`${tdCls} align-top truncate font-mono text-[12px] text-zinc-500`} title={f.location || undefined}>{f.location || "—"}</td>
                        <td className={`${tdCls} align-top whitespace-nowrap`}>
                          <StatusBadge status={f.verify_status} label={FINDING_VERIFY_LABELS[f.verify_status] ?? f.verify_status} live={false} />
                        </td>
                        <td className={`${tdCls} align-top whitespace-nowrap font-mono text-[12px] text-zinc-500`} title={formatTime(f.created_at)}>{relativeTime(f.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </DataTable></div>
              <TaskFindingMobileCards findings={visibleFindings} onOpenFinding={(id) => setQuery("finding", id)} />
              </>
            )}
            <nav aria-label="任务发现分页" className="mt-3 flex gap-2">
              {searchParams.has("cursor") && (
                <button type="button" disabled={findingList.loading}
                  onClick={() => setSearchParams(updateFindingQuery(searchParams, "cursor", null))}
                  className="rounded-full px-3 py-1.5 text-[12px] text-acc-300 disabled:opacity-50">
                  返回第一页
                </button>
              )}
              {findingList.nextCursor && (
                <button type="button" disabled={findingList.loading}
                  onClick={() => setSearchParams(updateFindingQuery(searchParams, "cursor", findingList.nextCursor))}
                  className="rounded-full px-3 py-1.5 text-[12px] text-acc-300 disabled:opacity-50">
                  下一页发现
                </button>
              )}
            </nav>
          </div>
        )}

        {tab === "jobs" && (
          <div className={`${taskWorkbenchListPaneClass()} overflow-y-auto p-4 sm:p-6`}>
            <TaskJobsSubTabs active={searchParams.get("sub") === "snapshots" ? "snapshots" : "runs"} onChange={(next) => setSearchParams((p) => { const n = new URLSearchParams(p); if (next === "snapshots") n.set("sub", "snapshots"); else n.delete("sub"); return n; })} />
            {searchParams.get("sub") === "snapshots" ? (
              <WorkspaceSnapshotsPanel projectId={projectId} canvasId={canvasId} onOpenJob={(id) => setQuery("job", id)} />
            ) : (<>
            <div className="mb-5">
              <UsageLedgerBoard scope="task" projectId={projectId} canvasId={canvasId} />
            </div>
            <FilterBar label="任务运行筛选" summary={!jobsError && meta && `显示 ${visibleJobs.length} / ${jobs.length} 条`}
              onClear={hasJobFilters ? () => { setJobStatusFilters([]); setJobRoleTypeFilters([]); setJobKeyword(""); } : undefined}>
              <SearchableMultiSelect value={jobStatusFilters} onChange={setJobStatusFilters} placeholder="全部状态" options={Array.from(new Set(jobs.map((job) => job.status))).sort().map((value) => ({ value, label: value }))} label="状态" />
              <SearchableMultiSelect value={jobRoleTypeFilters} onChange={setJobRoleTypeFilters} placeholder="全部角色 / 类型" options={jobRoleTypeOptions.map((value) => ({ value, label: value }))} label="角色 / Job 类型" />
              <label className="filter-control">
                <span>关键词</span>
                <input value={jobKeyword} onChange={(event) => setJobKeyword(event.target.value)} placeholder="ID、模型、镜像、凭据等" className="theme-input-surface w-full border px-3 py-1.5 text-[12px] text-zinc-200 outline-none placeholder:text-zinc-600" />
              </label>
            </FilterBar>
            <p className="mb-4 text-[11px] leading-5 text-zinc-600">
              只列出挂在本任务画布上的 Job（审计 / 验证等），不含其它任务。
            </p>
            {jobs.length === 0 ? (
              <EmptyState title="本任务暂无运行记录" hint="调度领取后会出现在这里" />
            ) : visibleJobs.length === 0 ? (
              <EmptyState title="没有匹配的运行记录" hint="调整或清空上方筛选条件后重试。" />
            ) : (
              <>
              <div className="hidden min-w-0 md:block"><DataTable>
                <table className="w-full min-w-[780px]">
                  <thead>
                    <tr className="[&>th]:whitespace-nowrap">
                      <th className={thCls}>状态</th>
                      <th className={thCls}>类型</th>
                      <th className={thCls}>CLI 工具</th>
                      <th className={thCls}>模型</th>
                      <th className={thCls}>镜像</th>
                      <th className={thCls}>开始</th>
                      <th className={thCls}>耗时</th>
                      {jobRowHasActions && <th className={thCls}>操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleJobs.map((j) => (
                      <tr key={j.id} onClick={event => {
                        if (!(event.target instanceof Element) || !event.target.closest(".run-actions")) setQuery("job", j.id);
                      }} className="cursor-pointer transition-colors hover:bg-ink-850/80">
                        <td className={tdCls}>
                          <StatusBadge status={j.status} />
                          {j.error && (
                            <div
                              className="mt-0.5 max-w-[240px] line-clamp-2 font-mono text-[12px] leading-4 text-red-400"
                              title={j.error}
                            >
                              {j.error}
                            </div>
                          )}
                        </td>
                        <td className={`${tdCls} font-mono text-[13px]`}>
                          <div>{j.type}</div>
                          {j.role_name && j.role_name !== j.type && (
                            <div className="mt-0.5 font-mono text-[11px] text-zinc-600">角色 {j.role_name}</div>
                          )}
                        </td>
                        <td className={`${tdCls} font-mono text-[12px]`}>
                          <CliBadge cli={j.agent_cli} />
                        </td>
                        <td className={`${tdCls} max-w-[180px] truncate font-mono text-[12px] text-zinc-300`} title={j.model ?? undefined}>
                          {j.model ?? "—"}
                        </td>
                        <td className={`${tdCls} max-w-[180px] truncate font-mono text-[12px] text-zinc-400`} title={j.runtime_image_key ?? undefined}>
                          {j.runtime_image_key ?? "—"}
                        </td>
                        <td className={`${tdCls} font-mono text-[13px] text-zinc-500`}>
                          {formatTime(j.started_at)}
                        </td>
                        <td
                          className={`${tdCls} whitespace-nowrap font-mono text-[13px] text-zinc-500`}
                          title={j.started_at ? `开始 ${formatTime(j.started_at)}${j.finished_at ? ` · 结束 ${formatTime(j.finished_at)}` : " · 仍在运行"}` : "尚未开始运行"}
                        >
                          {jobElapsed(j)}
                        </td>
                        {jobRowHasActions && (
                        <td className={tdCls}>
                          <RunActions primary={jobCanReceiveHumanReply(j) ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openHumanReply(humanMessageTargetNodeForJobId(j.id, nodes, jobs));
                              }}
                              className="run-primary-action"
                            >
                              <PaperPlaneTilt size={12} /> 回复
                            </button>
                          ) : undefined}>
                          {humanInterventions.some((row) => row.jobId === j.id && row.pending) && (
                            <button
                              type="button"
                              disabled={ignoreBusyId !== null}
                              onClick={(e) => {
                                e.stopPropagation();
                                const item = humanInterventions.find((row) => row.jobId === j.id && row.pending);
                                if (item) void ignoreIntervention(item);
                              }}
                              className="run-action-item"
                            >
                              忽略
                            </button>
                          )}
                          {ACTIVE_JOB.has(j.status) && (
                            <button
                              type="button"
                              disabled={convBusy}
                              onClick={async () => {
                                if (!await confirm({
                                  title: `强制退出 Job「${j.type}」？`,
                                  description: "将立即取消调度并回收沙箱，当前执行不可恢复。",
                                  confirmLabel: "强制退出",
                                  tone: "danger",
                                })) return;
                                setConvBusy(true);
                                let cancelled = false;
                                try {
                                  await api.cancelJob(j.id, { force: true, reason: "强制退出" });
                                  cancelled = true;
                                  flash("已强制退出");
                                  const js = await api.jobsPage({ canvas_id: canvasId, limit: 50 });
                                  setJobs(js.items);
                                  setJobsCursor(js.next_cursor);
                                  setJobsHasMore(js.has_more);
                                } catch (e) {
                                  if (cancelled) flash(`已强制退出，但刷新 Job 列表失败：${e instanceof Error ? e.message : e}`, "warn");
                                  else flash(`强制退出失败：${e instanceof Error ? e.message : e}`, "error");
                                } finally {
                                  setConvBusy(false);
                                }
                              }}
                              className="run-action-item is-danger"
                            >
                              强制退出
                            </button>
                          )}
                          {RESUMABLE_JOB.has(j.status) && (
                            <>
                              <button
                                type="button"
                                disabled={convBusy}
                                onClick={() => void rerunOneJob(j, "resume")}
                                title="使用该 Job 创建时的旧冻结快照；身份漂移时拒绝"
                                className="run-action-item"
                              >
                                旧快照重跑
                              </button>
                              <button
                                type="button"
                                disabled={convBusy}
                                onClick={() => void rerunOneJob(j, "current")}
                                title="按当前 RoleConfig、凭据与运行镜像重冻快照"
                                className="run-action-item"
                              >
                                当前配置重跑
                              </button>
                            </>
                          )}
                          </RunActions>
                        </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </DataTable></div>
              <TaskJobMobileCards jobs={visibleJobs} elapsedOf={jobElapsed} onOpenJob={(id) => setQuery("job", id)} />
              </>
            )}
            <CursorPageControls kind="运行" hasMore={jobsHasMore} loading={jobsPage.loading} error={jobsPageError} onLoad={() => void loadMoreJobs()} />
            </>)}
          </div>
        )}
      {selectedFact && (
        <FactDetailPanel
          canvasId={canvasId}
          factId={selectedFact}
          onClose={() => setFactQuery("fact", null)}
          onOpenFinding={(findingId) => openFromFact("finding", findingId)}
          onOpenJob={(jobId) => openFromFact("job", jobId)}
        />
      )}
      {!selectedFact && selectedFinding && <FindingDetailPanel findingId={selectedFinding} onClose={() => setQuery("finding", null)} />}
      {!selectedFact && selectedJob && <JobDetailPanel jobId={selectedJob} targetNodeId={humanMessageTargetNodeForJobId(selectedJob, nodes, jobs)?.id ?? null} onClose={() => setQuery("job", null)} onSendMessage={() => openHumanReply(humanMessageTargetNodeForJobId(selectedJob, nodes, jobs))} onMessageSent={() => flash("消息已写入投递账本")} />}
      {composerOpen && composerCanvasId === canvasId && (
        <HumanMessageComposer
          key={`${canvasId}:${composerNode?.id ?? "unresolved"}`}
          canvasId={canvasId}
          projectId={projectId ?? null}
          selectedNode={composerNode}
          intervention={composerIntervention}
          jobs={jobs}
          onRetryIntervention={() => { if (composerIntervention) retryHumanDetail(composerIntervention.node); }}
          onClose={() => { setComposerOpen(false); setComposerNode(null); setComposerInterventionId(null); setComposerCanvasId(null); }}
          onSent={() => {
            if (!isCurrentHumanTaskCallback(canvasId ?? null, activeCanvasIdRef.current)) return;
            if (composerInterventionId) {
              updateInterventionPrefs({
                ...interventionPrefs,
                repliedIds: [...new Set([...interventionPrefs.repliedIds, composerInterventionId])].slice(-100),
              });
            }
            setComposerOpen(false);
            setComposerNode(null);
            setComposerInterventionId(null);
            setComposerCanvasId(null);
            flash("消息已写入投递账本");
          }}
        />
      )}
    </TaskWorkbenchShell>
  );
}

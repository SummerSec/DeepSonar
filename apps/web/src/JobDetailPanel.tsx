import { useStreamScope } from "./use-stream-scope";
import { RuntimeProcessEvidenceView } from "./RuntimeProcessEvidence";
import { GatewayStreamDiagnosticView } from "./GatewayStreamDiagnosticView";
import { DeviceBindingView } from "./DeviceBindingView";
import { AttemptFailureList } from "./AttemptFailure";
import { CliBadge } from "./components/CliBadge";
import { useJobRerun, CredentialRepairNotice } from "./useJobRerun";
import { ArrowClockwise, PaperPlaneTilt, Stop, X } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type CanvasHumanMessage, type ContextDiagnostics, type JobDetail, type JobEvidence, type JobEvent, type JobSession, type ProviderCredential } from "./api";
import { formatSnapshotModelField } from "./snapshot-model-label";
import { FrozenProviderModelHealthSection } from "./FrozenProviderModelHealth";
import { StreamView, recordsToStreamBlocks } from "./LiveStream";
import { describeProcessStreamPage, mergeStreamRecords } from "./live-stream-model";
import { InlineJobMessageComposer } from "./components/InlineJobMessageComposer";
import { LiveTerminalWorkspace } from "./LiveTerminalWorkspace";
import { JobUsageLedgerView } from "./UsageLedgerBoard";
import { appendUniqueRows, loadNextPageWithCursorRecovery, mergeRefreshedPage } from "./canvas-page-sync";
import { useCursorPageLoad } from "./useCursorPageLoad";
import { CursorPageControls } from "./components/CursorPageControls";
import { JobComponents } from "./components/JobComponents";
import { useConfirmDialog } from "./components/ConfirmDialog";
import { MarkdownView } from "./MarkdownView";
import { HumanEventSummary } from "./HumanEventSummary";
import { SearchableMultiSelect } from "./SearchableSelect";
import { HumanMessageList } from "./HumanMessageList";
import { JobHumanRequestSection } from "./JobHumanRequestPanel";
import { JobRecoverySummary } from "./JobRecoverySummary";
import { SEVERITY_COLOR, STATUS_COLOR } from "./semantics";
import { SessionViewer } from "./session-viewer/SessionViewer";
import { extractDispatchPrompt } from "./job-dispatch-prompt";
import { RepairFeedbackPanel } from "./task-workbench/RepairFeedbackPanel";
import { isAbortError, startSequentialPolling } from "./polling";
import { TaskActionCard } from "./task-workbench/TaskActionCard";
import { projectJobActions } from "./task-workbench/task-actions";
import { canAccessAnyScope } from "./permissions";
import { SeverityBadge, StatusBadge, formatTime } from "./ui";
import { AuditTimelineList } from "./components/interactions/AuditTimelineList";
import { ActionButton, MotionDrawerShell, SlidingTabPill } from "./components/interactions/ActionPrimitives";
import { ContextBudgetPanel } from "./components/interactions/ContextBudgetPanel";
import { JobSkillObservabilitySection } from "./components/knowledge/SkillObservabilityPanel";
import { EffectReconciliationView, splitJobUnsettledEffects } from "./components/EffectReconciliationView";

/**
 * 运行详情（画布节点 / 运行列表共用）：
 * - 结果：下发 prompt + 运行摘要 + 产出（已结束默认）
 * - 实时流 / 事件 / Session（时间线/用量/统计/原始 + 下载）/ 产出发现 / 运行配置
 */
type DetailTab = "result" | "live" | "events" | "session" | "findings" | "config";
const ACTIVE = new Set(["claimed", "provisioning", "running", "waiting_human"]);
const RESUMABLE = new Set(["waiting_human", "orphan", "failed", "timeout"]);

const EVENT_COLOR: Record<string, string> = {
  progress: "#38bdf8",
  finding: "#f97316",
  done: "#34d399",
  human: "#fbbf24",
  error: "#f87171",
};

function summarizePayload(p: Record<string, unknown>): string {
  const s =
    (p.message as string) ??
    (p.title as string) ??
    (p.summary as string) ??
    (p.text as string) ??
    JSON.stringify(p);
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
}

function snapStr(snap: Record<string, unknown> | null | undefined, key: string): string {
  const v = snap?.[key];
  if (v == null || v === "") return "—";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function snapRuntimeImageKey(snap: Record<string, unknown> | null | undefined): string {
  const runtimeImage = snap?.runtime_image;
  if (runtimeImage && typeof runtimeImage === "object" && !Array.isArray(runtimeImage)) {
    const key = (runtimeImage as Record<string, unknown>).image_key;
    if (typeof key === "string" && key.trim()) return key;
  }
  return snapStr(snap, "runtime_image_key");
}

function ConfigField({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="theme-surface min-w-0 rounded-xl px-3 py-2.5 ring-1">
      <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-zinc-600">{label}</div>
      <div className="mt-1 break-all font-mono text-[12px] text-zinc-200" title={title ?? value}>
        {value}
      </div>
    </div>
  );
}

function ContextDiagnosticsView({ diagnostics }: { diagnostics: ContextDiagnostics | null }) {
  if (!diagnostics) {
    return <p className="font-mono text-[12px] text-zinc-600">该运行尚未记录上下文生命周期摘要。</p>;
  }
  const observationLabel = diagnostics.compaction.observation === "observed"
    ? "已观测"
    : diagnostics.compaction.observation === "unsupported"
      ? "适配器不支持"
      : "未知";
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <ConfigField label="上下文 ID" value={diagnostics.context_id} />
        <ConfigField label="版本" value={String(diagnostics.context_revision)} />
        <ConfigField label="Attempt ID" value={diagnostics.attempt_id ?? "—"} />
        <ConfigField label="适配器" value={`${diagnostics.adapter_id} ${diagnostics.adapter_version}`} />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <ConfigField label="运行身份摘要" value={diagnostics.runtime_identity} />
        <ConfigField label="变换链摘要" value={diagnostics.transform_chain_digest} />
      </div>
      <div className="font-mono text-[11px] text-zinc-400">
        <span className="text-zinc-600">压缩观测：</span>{observationLabel}
        <span className="ml-3 text-zinc-600">策略：</span>{diagnostics.compaction.policy}
        {diagnostics.compaction.reason && <span className="ml-3 text-zinc-500">{diagnostics.compaction.reason}</span>}
      </div>
      <ContextBudgetPanel diagnostics={diagnostics} />
    </div>
  );
}

function ExecutionLedgerView({ detail, canAdminSettle = false, onSettled }: { detail: JobDetail; canAdminSettle?: boolean; onSettled?: () => void }) {
  const latestAttempt = detail.attempts[0] ?? null;
  const { blocking_effects, usage_awaiting_verification, projection_available } = splitJobUnsettledEffects(detail);
  const deliveryCounts = detail.broadcasts.reduce<Record<string, number>>((counts, d) => ((counts[d.delivery_status] = (counts[d.delivery_status] ?? 0) + 1), counts), {});
  if (!latestAttempt && detail.effects.length === 0 && detail.broadcasts.length === 0 && detail.usage.length === 0) {
    return <p className="font-mono text-[12px] text-zinc-600">该运行尚未记录执行账本。</p>;
  }
  const phase = latestAttempt?.phase;
  const phaseLabel = phase === "preparing" ? "准备运行环境" : phase === "provision.effect_pending" ? "沙箱准备中"
    : phase === "agent.effect_pending" ? "Agent 执行中" : phase ?? "—";
  const effectSummary = !projection_available ? `${detail.effects.length} · 待取得对账投影`
    : usage_awaiting_verification.length > 0 ? `${detail.effects.length} · 阻塞 ${blocking_effects.length} · 待核实用量 ${usage_awaiting_verification.length}`
      : `${detail.effects.length} · 未决 ${blocking_effects.length}`;
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <ConfigField label="最新 Attempt" value={latestAttempt ? `#${latestAttempt.attempt_no} · ${latestAttempt.status}` : "—"} />
        <ConfigField label="执行阶段" value={phaseLabel} />
        <ConfigField label="外部效果" value={effectSummary} />
        <ConfigField label="用量记录" value={detail.usage.length ? `最近 ${detail.usage.length} 条` : "—"} />
      </div>
      <AttemptFailureList attempts={detail.attempts} />
      <JobUsageLedgerView usage={detail.usage} />
      <div className="font-mono text-[11px] text-zinc-400">
        <span className="text-zinc-600">增量投递：</span>
        injected {deliveryCounts.injected ?? 0}
        <span className="ml-3">planned {deliveryCounts.planned ?? 0}</span>
        <span className="ml-3">failed {deliveryCounts.failed ?? 0}</span>
        <span className="ml-3">unknown {deliveryCounts.unknown ?? 0}</span>
      </div>
      <EffectReconciliationView blockingEffects={blocking_effects} usageAwaitingVerification={usage_awaiting_verification} canAdminSettle={canAdminSettle} onSettled={onSettled} />
    </div>
  );
}

export function JobDetailPanel(props: Parameters<typeof ScopedJobDetailPanel>[0]) {
  return <ScopedJobDetailPanel key={useStreamScope()} {...props} />;
}

function ScopedJobDetailPanel({ jobId, onClose, messages = [], targetNodeId, onSendMessage, onMessageSent, taskCompletionMissing = false }: { jobId: string; onClose: () => void; messages?: readonly CanvasHumanMessage[]; targetNodeId?: string | null; onSendMessage?: () => void; onMessageSent?: (message: CanvasHumanMessage) => void; taskCompletionMissing?: boolean }) {
  const [localMessages, setLocalMessages] = useState<CanvasHumanMessage[]>([]);
  const confirm = useConfirmDialog();
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [evidence, setEvidence] = useState<JobEvidence | null>(null);
  const [stream, setStream] = useState<Array<Record<string, unknown>>>([]);
  const [streamCursor, setStreamCursor] = useState<string | null>(null);
  const [streamHasMore, setStreamHasMore] = useState(false);
  const [streamTruncated, setStreamTruncated] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const streamCursorRef = useRef<string | null>(null);
  const [jobEvents, setJobEvents] = useState<JobEvent[]>([]);
  const [eventsCursor, setEventsCursor] = useState<string | null>(null);
  const [eventsHasMore, setEventsHasMore] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const eventsPage = useCursorPageLoad(jobId);
  const [session, setSession] = useState<JobSession | null>(null);
  const [sessionLoad, setSessionLoad] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [tab, setTab] = useState<DetailTab>("live");
  const [expandedMessageIds, setExpandedMessageIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const sessionSelectReq = useRef(0);
  const [eventTypeFilter, setEventTypeFilter] = useState<string[]>([]);
  const [eventQuery, setEventQuery] = useState("");
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [forceBusy, setForceBusy] = useState(false);
  const [forceMsg, setForceMsg] = useState<string | null>(null);
  const rerunAction = useJobRerun(jobId);
  const rerunBusy = rerunAction.busy;
  const [terminalAllowed, setTerminalAllowed] = useState(false);
  const [adminAllowed, setAdminAllowed] = useState(false);

  // 初次加载 + 运行中轮询：与调度器账本保持同步
  useEffect(() => {
    let alive = true;
    setDetail(null);
    setEvidence(null);
    setStream([]);
    setStreamCursor(null);
    streamCursorRef.current = null;
    setStreamHasMore(false);
    setStreamTruncated(false);
    setStreamError(null);
    setJobEvents([]);
    setEventsCursor(null);
    setEventsHasMore(false);
    setEventsError(null);
    setSession(null);
    setSessionLoad("loading");
    setSessionError(null);
    setError(null);
    setDownloadError(null);
    setEventTypeFilter([]);
    setEventQuery("");
    setExpandedMessageIds([]);
    setTerminalAllowed(false);
    setAdminAllowed(false);
    api.credentials().then((list) => alive && setCredentials(list)).catch(() => {});
    api.authMe().then((me) => {
      if (!alive) return;
      setTerminalAllowed(canAccessAnyScope(me, ["jobs:control"]));
      setAdminAllowed(canAccessAnyScope(me, ["admin"]));
    }).catch(() => {
      if (!alive) return;
      setTerminalAllowed(false);
      setAdminAllowed(false);
    });

    let wasActive = false;
    const appendStreamPage = (s: { items: Array<Record<string, unknown>>; next_cursor: string | null; has_more: boolean; truncated?: boolean; gap?: boolean; visibility?: "local" | "unavailable"; unpersisted?: boolean }) => {
      if (s.items.length > 0) setStream((before) => mergeStreamRecords(before, s.items));
      if (s.next_cursor) { streamCursorRef.current = s.next_cursor; setStreamCursor(s.next_cursor); }
      setStreamHasMore(s.has_more);
      setStreamTruncated((before) => before || Boolean(s.truncated || s.gap || s.visibility === "unavailable" || s.unpersisted));
      const notice = describeProcessStreamPage(s);
      if (notice) setStreamError(notice);
    };

    const loadCore = () =>
      api
        .job(jobId)
        .then((v) => {
          if (!alive) return;
          wasActive = ACTIVE.has(v.job.status);
          setDetail(v);
          setJobEvents((before) => before.length > 0 ? before : v.events);
          setError(null);
          // 运行中或排队中默认实时流；已结束默认「结果」（prompt + 摘要 + 产出）
          setTab(wasActive || v.job.status === "pending" ? "live" : "result");
        })
        .catch((e) => alive && setError(String(e)));

    const loadEvidenceBundle = () => {
      api.jobEvidence(jobId).then((v) => alive && setEvidence(v)).catch(() => {});
      api.jobStreamPage(jobId, { limit: 50 }).then((v) => {
        if (!alive) return;
        setStream(v.items);
        setStreamCursor(v.next_cursor);
        streamCursorRef.current = v.next_cursor;
        setStreamHasMore(v.has_more);
        setStreamTruncated(Boolean(v.truncated || v.gap || v.visibility === "unavailable" || v.unpersisted));
        if (v.visibility === "unavailable") setStreamError("本副本看不到已确认的过程证据（未共享 BLOB_DIR，或 Job 在其他 Scheduler）");
        else if (v.unpersisted) setStreamError("仍有未落盘窗口，不保证零丢失");
      }).catch((e) => alive && setStreamError(String(e)));
      api.jobEventsPage(jobId, { limit: 50 }).then((v) => {
        if (!alive) return;
        setJobEvents(v.items);
        setEventsCursor(v.next_cursor);
        setEventsHasMore(v.has_more);
      }).catch(() => {});
      api
        .jobSession(jobId)
        .then((v) => {
          if (!alive) return;
          setSession(v);
          setSessionLoad("ready");
          setSessionError(null);
        })
        .catch((e) => {
          if (!alive) return;
          setSession(null);
          const msg = String(e);
          // 404 / not found：无归档；其它错误显式展示，避免静默成空页
          if (/\b404\b/i.test(msg) || /not found|无.*session|session.*missing/i.test(msg)) {
            setSessionLoad("missing");
            setSessionError(null);
          } else {
            setSessionLoad("error");
            setSessionError(msg);
          }
        });
    };

    loadCore().then(() => {
      if (!alive) return;
      loadEvidenceBundle();
    });

    const stopPolling = startSequentialPolling(async (signal) => {
      try {
        const v = await api.job(jobId, signal);
        if (!alive || signal.aborted) return false;
        setDetail(v);
        setJobEvents((before) => before.length > 0 ? before : v.events);
        if (ACTIVE.has(v.job.status)) {
          wasActive = true;
          const after = streamCursorRef.current;
          const [sRes, eRes] = await Promise.allSettled([
            api.jobStreamPage(jobId, { after, limit: 50, tail: after === null }, signal),
            api.jobEventsPage(jobId, { limit: 50 }, signal),
          ]);
          if (!alive || signal.aborted) return false;
          if (sRes.status === "fulfilled" && (after === streamCursorRef.current || after === null)) appendStreamPage(sRes.value);
          else if (sRes.status === "rejected" && !isAbortError(sRes.reason, signal)) setStreamError(String(sRes.reason));
          if (eRes.status === "fulfilled") setJobEvents((before) => mergeRefreshedPage(eRes.value.items, before));
          return true;
        }
        if (wasActive) {
          wasActive = false;
          try {
            for (let pageNo = 0; pageNo < 10; pageNo += 1) {
              const after = streamCursorRef.current;
              const s = await api.jobStreamPage(jobId, { after, limit: 50 }, signal);
              if (!alive || signal.aborted) return false;
              if (after === streamCursorRef.current || after === null) appendStreamPage(s);
              if (!s.has_more || !s.next_cursor || s.next_cursor === after) break;
            }
          } catch (e) { if (alive && !isAbortError(e, signal)) setStreamError(String(e)); }
          const s = await api.jobEventsPage(jobId, { limit: 50 }, signal).catch(() => null);
          if (s && alive && !signal.aborted) setJobEvents((before) => mergeRefreshedPage(s.items, before));
        }
        return false;
      } catch { return true; }
    }, 4_000, { immediate: false, pauseWhenHidden: true });
    return () => { alive = false; stopPolling(); };
  }, [jobId]);

  const active = detail ? ACTIVE.has(detail.job.status) : false;
  const pending = detail?.job.status === "pending";
  const jobProjection = detail
    ? projectJobActions({
      job: {
        id: jobId,
        type: detail.job.type,
        status: detail.job.status,
        error: detail.job.error,
        execution_state: detail.job.execution_state,
        project_id: "",
        canvas_id: null,
      },
      effects: detail.effects, attempts: detail.attempts, blockingEffects: detail.effect_reconciliation?.blocking_effects,
      usageAwaitingVerification: detail.effect_reconciliation?.usage_awaiting_verification,
      gatewayDiagnostic: detail.gateway_stream_diagnostic,
    })
    : { actions: [], repair: null };
  const allowJobRetry = terminalAllowed && detail?.job.execution_state?.authority === "scheduler"
    && detail.job.execution_state.status === detail.job.status
    && detail.job.execution_state.allowed_actions.includes("request_recovery") === true
    && detail.effect_reconciliation?.blocking_effects.length === 0;
  const archivedBlocks = useMemo(() => recordsToStreamBlocks(stream), [stream]);

  const loadMoreStream = async () => {
    if (!streamCursor || !streamHasMore) return;
    try {
      const next = await api.jobStreamPage(jobId, { after: streamCursor, limit: 50 });
      setStream((before) => mergeStreamRecords(before, next.items));
      setStreamCursor(next.next_cursor);
      streamCursorRef.current = next.next_cursor;
      setStreamHasMore(next.has_more);
      setStreamTruncated((before) => before || Boolean(next.truncated || next.gap || next.visibility === "unavailable" || next.unpersisted));
      setStreamError(describeProcessStreamPage(next));
    } catch (e) {
      setStreamError(String(e));
    }
  };

  const eventTypes = useMemo(() => {
    if (!detail) return [] as string[];
    return Array.from(new Set(jobEvents.map((e) => e.type).filter(Boolean))).sort();
  }, [jobEvents]);

  const filteredEvents = useMemo(() => {
    if (!detail) return [] as JobEvent[];
    const needle = eventQuery.trim().toLowerCase();
    return jobEvents.filter((e) => {
      if (eventTypeFilter.length > 0 && !eventTypeFilter.includes(e.type)) return false;
      if (!needle) return true;
      const blob = `${e.type} ${JSON.stringify(e.payload_json ?? {})}`.toLowerCase();
      return blob.includes(needle);
    });
  }, [detail, eventQuery, eventTypeFilter, jobEvents]);

  const snapshot = (detail?.job.agent_snapshot_json ?? null) as Record<string, unknown> | null;
  const terminalSupported = (() => {
    const runtime = snapshot?.agent_runtime;
    if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) return false;
    const capabilities = (runtime as { capabilities?: { interactiveTerminal?: boolean } }).capabilities;
    return capabilities?.interactiveTerminal === true;
  })();
  const agentCli = snapStr(snapshot, "agent_cli");
  const dshTaskMode = snapStr(snapshot, "dsh_task_mode");
  const model = snapStr(snapshot, "model");
  const upstreamModel = snapStr(snapshot, "upstream_model");
  const modelFields = formatSnapshotModelField(model, upstreamModel);
  const contextWindowTokens = snapStr(snapshot, "context_window_tokens");
  const roleName = snapStr(snapshot, "name");
  const credentialId = snapStr(snapshot, "credential_id");
  const runtimeImageKey = snapRuntimeImageKey(snapshot);
  const missingModules = Array.isArray(snapshot?.missing_modules)
    ? snapshot.missing_modules
    : detail?.missing_modules ?? [];
  const forceExit = async () => {
    if (!detail || !ACTIVE.has(detail.job.status)) return;
    if (!await confirm({
      title: `强制退出 Job「${detail.job.type}」？`,
      description: "将立即取消调度、回收沙箱并标记为 cancelled，当前执行不可恢复。",
      confirmLabel: "强制退出",
      tone: "danger",
    })) return;
    setForceBusy(true);
    setForceMsg(null);
    try {
      await api.cancelJob(jobId, { force: true, reason: "强制退出" });
      setForceMsg("已强制退出");
      const v = await api.job(jobId);
      setDetail(v);
    } catch (e) {
      setForceMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setForceBusy(false);
    }
  };
  const rerun = async (mode: "resume" | "current") => {
    if (!detail || !RESUMABLE.has(detail.job.status) || !allowJobRetry || forceBusy) return;
    setForceMsg(null);
    await rerunAction.run({ jobId, projectId: detail.job.project_id ?? null, mode, onSuccess: async (isCurrent) => {
      const next = await api.job(jobId);
      if (isCurrent()) setDetail(next);
    } });
  };
  const resumable = Boolean(detail && RESUMABLE.has(detail.job.status));
  const repairRecoveryActions = resumable && allowJobRetry
    ? [
      {
        id: "resume",
        label: rerunBusy === "resume" ? "入队中…" : "使用原配置重新执行",
        title: "确认未决效果后，使用该 Job 创建时的旧冻结快照；身份漂移时拒绝",
        busy: rerunBusy !== null,
        disabled: rerunBusy !== null,
        onClick: () => void rerun("resume"),
      },
      {
        id: "current",
        label: rerunBusy === "current" ? "入队中…" : "使用当前配置重新执行",
        title: "确认未决效果后，按当前 RoleConfig、凭据和运行镜像重冻快照",
        busy: rerunBusy !== null,
        disabled: rerunBusy !== null,
        onClick: () => void rerun("current"),
      },
    ]
    : undefined;
  const loadMoreEvents = async () => {
    if (!eventsHasMore) return;
    const applyPage = (page: { next_cursor: string | null; has_more: boolean }) => {
      setEventsCursor(page.next_cursor);
      setEventsHasMore(page.has_more);
      setEventsError(null);
    };
    await eventsPage.run((isCurrent) => loadNextPageWithCursorRecovery({
      after: eventsCursor, isCurrent,
      fetchPage: (after) => api.jobEventsPage(jobId, { after, limit: 50 }),
      onAppend: (next) => { setJobEvents((before) => appendUniqueRows(before, next.items)); applyPage(next); },
      onReplace: (first) => { setJobEvents(first.items); applyPage(first); },
      onClearCursor: () => setEventsCursor(null),
      onError: (e) => setEventsError(e instanceof Error ? e.message : String(e)),
    }));
  };
  const credentialLabel = useMemo(() => {
    if (!snapshot) return "—";
    const frozenName = snapStr(snapshot, "credential_name");
    if (frozenName !== "—") return frozenName;
    const id = snapStr(snapshot, "credential_id");
    if (id === "—") return "—";
    const hit = credentials.find((c) => c.id === id);
    return hit?.name?.trim() || id;
  }, [snapshot, credentials]);

  /** 下发 prompt：优先 API 冻结/回填结果，再读 payload.intent */
  const dispatchPrompt = useMemo(() => {
    if (!detail) return "";
    const fromApi = typeof detail.dispatched_prompt === "string" ? detail.dispatched_prompt.trim() : "";
    if (fromApi) return fromApi;
    return extractDispatchPrompt(detail.job.type, detail.job.payload_json);
  }, [detail]);

  const intentDescription = useMemo(() => {
    if (!detail) return "";
    const payload = (detail.job.payload_json ?? {}) as Record<string, unknown>;
    const intent = (payload.intent ?? null) as Record<string, unknown> | null;
    return typeof intent?.description === "string" ? intent.description.trim() : "";
  }, [detail]);

  const runSummary = useMemo(() => {
    if (!detail) return "";
    const events = jobEvents.length > 0 ? jobEvents : detail.events;
    // done 事件 summary 优先
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.type !== "done" && e.type !== "mark_job_done") continue;
      const p = e.payload_json ?? {};
      const s = typeof p.summary === "string" ? p.summary.trim() : "";
      if (s) return s;
    }
    // progress 最后一条有时也带结论
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.type !== "progress") continue;
      const p = e.payload_json ?? {};
      const s =
        (typeof p.summary === "string" && p.summary.trim()) ||
        (typeof p.message === "string" && p.message.trim()) ||
        "";
      if (s && s.length > 40) return s; // 避免过短的心跳
    }
    return "";
  }, [detail, jobEvents]);

  const tabs: Array<[DetailTab, string, number | null, boolean]> = [
    ["result", "结果", runSummary || detail?.findings.length ? 1 : 0, true],
    ["live", "实时流", null, true],
    ["events", "事件", jobEvents.length || detail?.events.length || null, true],
    [
      "session",
      "Session",
      evidence?.manifest.files.filter((f) => f.kind === "main" || f.kind === "subagent" || f.kind === "vendor_export").length ?? null,
      true,
    ],
    ["findings", "产出发现", detail?.findings.length ?? null, true],
    ["config", "运行配置", snapshot ? 1 : 0, true],
  ];

  useEffect(() => { setLocalMessages([]); }, [jobId]);
  const mergedMessages = useMemo(() => {
    const byId = new Map<string, CanvasHumanMessage>();
    for (const msg of localMessages) byId.set(msg.id, msg);
    for (const msg of messages) byId.set(msg.id, msg);
    return [...byId.values()];
  }, [localMessages, messages]);
  const agentLabel = roleName !== "—" ? `${agentCli} · ${roleName}` : `${agentCli} · ${detail?.job.type ?? "Agent"}`;
  const inlineComposer = detail ? (
    <InlineJobMessageComposer
      canvasId={detail.job.canvas_id}
      projectId={detail.job.project_id}
      jobId={jobId}
      jobType={detail.job.type}
      jobStatus={detail.job.status}
      goalRoundId={typeof (detail.job.payload_json as Record<string, unknown> | null)?.goal_round_id === "string" ? String((detail.job.payload_json as Record<string, unknown>).goal_round_id) : null}
      targetNodeId={targetNodeId}
      targetLabel={roleName !== "—" ? roleName : detail.job.type}
      onSent={(msg) => { setLocalMessages((prev) => [...prev, msg]); onMessageSent?.(msg); }}
    />
  ) : null;

  const drawer = (
    <MotionDrawerShell aria-label="运行详情" maxWidthClass="max-w-[1320px]" onClose={onClose}>
        <header className="theme-drawer-header theme-divider flex shrink-0 flex-wrap items-start gap-3 border-b px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="font-mono text-[10px] uppercase tracking-[.18em] text-zinc-600">
              运行详情
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="font-mono text-[13px] font-medium text-[var(--text-strong)]">
                {detail?.job.type ?? "加载运行…"}
              </span>
              {detail && <StatusBadge status={detail.job.status} />}
            </div>
            {detail && (
              <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[10px]">
                <CliBadge cli={agentCli} />
                <span className="rounded-full bg-white/[.06] px-2 py-0.5 text-zinc-300 ring-1 ring-white/[.08]">
                  模型 {model}
                </span>
                {roleName !== "—" && (
                  <span className="rounded-full bg-white/[.04] px-2 py-0.5 text-zinc-500 ring-1 ring-white/[.06]">
                    角色 {roleName}
                  </span>
                )}
              </div>
            )}
            {onSendMessage && active && (
              <button type="button" onClick={onSendMessage} className="human-message-inline-action">
                <PaperPlaneTilt size={14} /> 发消息
              </button>
            )}
          </div>
          <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
            {detail && RESUMABLE.has(detail.job.status) && allowJobRetry && (
              <>
                <ActionButton
                  variant="secondary"
                  size="sm"
                  busy={rerunBusy === "resume"}
                  busyLabel="入队中…"
                  disabled={rerunBusy !== null}
                  onClick={() => void rerun("resume")}
                  title="使用该 Job 创建时的旧冻结快照；身份漂移时拒绝"
                  icon={<ArrowClockwise size={14} />}
                >
                  旧快照重跑
                </ActionButton>
                <ActionButton
                  variant="primary"
                  size="sm"
                  busy={rerunBusy === "current"}
                  busyLabel="入队中…"
                  disabled={rerunBusy !== null}
                  onClick={() => void rerun("current")}
                  title="按当前 RoleConfig、凭据和运行镜像重冻快照"
                  icon={<ArrowClockwise size={14} weight="bold" />}
                >
                  当前配置重跑
                </ActionButton>
              </>
            )}
            {detail && ACTIVE.has(detail.job.status) && (
              <ActionButton
                variant="danger"
                size="sm"
                busy={forceBusy}
                busyLabel="退出中…"
                onClick={() => void forceExit()}
                title="强制退出：取消 Job 并回收沙箱"
                icon={<Stop size={14} weight="fill" />}
              >
                强制退出
              </ActionButton>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭运行详情"
              className="theme-surface flex size-9 items-center justify-center rounded-full text-zinc-500 ring-1 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc-400"
            >
              <X size={16} />
            </button>
          </div>
        </header>
        <CredentialRepairNotice message={rerunAction.message} repair={rerunAction.repair} />
        {forceMsg && (
          <div
            className={`theme-divider shrink-0 border-b px-5 py-2 font-mono text-[11px] ${
              forceMsg.startsWith("已") ? "text-acc-300" : "text-red-300"
            }`}
          >
            {forceMsg}
          </div>
        )}

        {detail && (
          <div className="theme-divider grid shrink-0 grid-cols-2 gap-px border-b bg-[var(--line)] sm:grid-cols-3 lg:grid-cols-6">
            {(
              [
                ["JOB ID", jobId],
                ["CLI 工具", agentCli],
                ["模型", model],
                ["开始", formatTime(detail.job.started_at)],
                ["结束", formatTime(detail.job.finished_at)],
                [
                  "证据",
                  evidence
                    ? evidence.manifest.synthetic
                      ? `${evidence.manifest.files.length} inflight files`
                      : `${evidence.manifest.files.length} files`
                    : pending
                      ? "待开始"
                      : active
                        ? "采集中"
                        : "无归档",
                ],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="min-w-0 bg-[var(--panel-raised)] px-4 py-3">
                <div className="font-mono text-[8px] tracking-[.15em] text-zinc-700">{k}</div>
                <div className="mt-1 break-all font-mono text-[10px] text-zinc-400" title={v}>
                  {v}
                </div>
              </div>
            ))}
          </div>
        )}

        <nav className="theme-divider flex min-w-0 shrink-0 gap-1 overflow-x-auto border-b p-2">
          {tabs.map(([key, label, count]) => {
            const selected = tab === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`relative shrink-0 whitespace-nowrap rounded-full px-3 py-2 text-[11px] transition-colors ${
                  selected ? "text-[var(--text-strong)]" : "text-zinc-500 hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                }`}
              >
                {selected && <SlidingTabPill layoutId="job-detail-tab-selection" />}
                <span className="relative z-[1] inline-flex items-center">
                  {label}
                  {key === "live" && active && (
                    <span className="ml-1.5 inline-block size-1.5 rounded-full bg-[var(--badge-running)] deepsonar-live-dot" />
                  )}
                  {count !== null ? (
                    <span className="ml-1.5 font-mono text-[9px] text-zinc-500">{count}</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </nav>

        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
          {error && (
            <div className="m-5 rounded-xl bg-red-950/30 px-4 py-3 text-sm text-red-300 ring-1 ring-red-400/20">
              {error}
            </div>
          )}
          {!error && !detail && (
            <div className="p-8 font-mono text-sm text-zinc-600">正在读取运行账本…</div>
          )}
          {detail && <JobHumanRequestSection detail={detail} onSendMessage={onSendMessage} canControl={terminalAllowed} />}
          {/* 非「结果」页：顶栏展示一次 Job 终态错误；结果页内已有带标题的错误卡片，避免双份 */}
          {detail && (jobProjection.actions.length > 0 || jobProjection.repair) && tab !== "result" && (
            <div className="m-4 space-y-2">
              {jobProjection.actions.length > 0 && <details>
                <summary className="cursor-pointer py-2 text-[12px] text-zinc-400">执行状态详情（维护者）</summary>
                {jobProjection.actions.map((action) => <TaskActionCard key={action.id} action={action} />)}
              </details>}
              {jobProjection.repair && (
                <RepairFeedbackPanel feedback={jobProjection.repair} recoveryActions={repairRecoveryActions} />
              )}
            </div>
          )}

          {/* 结果：下发 prompt + 已运行输出摘要 + 产出发现 */}
          {detail && tab === "result" && (
            <div className="min-h-full min-w-0 space-y-4 p-4">
              {!error && detail.job.id === jobId && <JobRecoverySummary detail={detail}
                events={jobEvents.length ? jobEvents : detail.events} allowJobRetry={allowJobRetry} taskCompletionMissing={taskCompletionMissing} />}
              {(jobProjection.actions.length > 0 || jobProjection.repair || detail.job.error || detail.gateway_stream_diagnostic) && (
                <div className="space-y-2">
                  {jobProjection.actions.length > 0 && <details>
                    <summary className="cursor-pointer py-2 text-[12px] text-zinc-400">执行状态详情（维护者）</summary>
                    {jobProjection.actions.map((action) => <TaskActionCard key={action.id} action={action} />)}
                  </details>}
                  {jobProjection.repair
                    ? <RepairFeedbackPanel feedback={jobProjection.repair} recoveryActions={repairRecoveryActions} />
                    : detail.job.error && (
                      <div className="rounded-xl bg-red-950/25 px-4 py-3 text-red-300 ring-1 ring-red-400/20">
                        <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-red-400/80">
                          错误
                        </div>
                        <MarkdownView markdown={detail.job.error} scrollable={false} />
                      </div>
                    )}
                  <GatewayStreamDiagnosticView diagnostic={detail.gateway_stream_diagnostic} />
                </div>
              )}

              <HumanMessageList
                messages={messages}
                heading="人工消息"
                expandedIds={expandedMessageIds}
                onExpandedIdsChange={setExpandedMessageIds}
              />
              {!active && detail.job.type === "goal_dispatcher" && !detail.job.canvas_id && inlineComposer}
              <section className="theme-surface rounded-2xl p-4 ring-1">
                <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-acc-400/90">
                  下发 Prompt
                </div>
                {intentDescription && (
                  <p className="mb-2 text-[12px] leading-relaxed text-zinc-500">{intentDescription}</p>
                )}
                {dispatchPrompt ? (
                  <div className="theme-input-surface rounded-xl px-3 py-3 ring-1">
                    <MarkdownView markdown={dispatchPrompt} scrollable={false} />
                  </div>
                ) : (
                  <p className="font-mono text-[12px] text-zinc-600">
                    没有可展示的下发 prompt。Hub 后续轮次只存 trigger，新运行会把去掉画布 YAML 的完整输入冻结到 payload.dispatched_prompt。
                  </p>
                )}
              </section>

              <section className="theme-surface rounded-2xl p-4 ring-1">
                <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-emerald-400/90">
                  运行输出摘要
                </div>
                {runSummary ? (
                  <div className="theme-input-surface rounded-xl px-3 py-3 ring-1">
                    <MarkdownView markdown={runSummary} scrollable={false} />
                  </div>
                ) : pending ? (
                  <p className="font-mono text-[12px] text-zinc-600">
                    排队等待调度，开始执行后可切到「实时流」查看输出。
                  </p>
                ) : active ? (
                  <p className="font-mono text-[12px] text-zinc-600">
                    仍在运行，尚无终态摘要。可切到「实时流」查看输出。
                  </p>
                ) : (
                  <p className="font-mono text-[12px] text-zinc-600">
                    没有 mark_job_done 摘要。可查看「实时流」归档内容或「事件」时间线。
                  </p>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setTab("live")}
                    className="rounded-full px-3 py-1 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.08] hover:text-zinc-200"
                  >
                    查看完整实时流{stream.length ? ` · ${stream.length}` : ""}
                  </button>
                  {(jobEvents.length > 0 || detail.events.length > 0) && (
                    <button
                      type="button"
                      onClick={() => setTab("events")}
                      className="rounded-full px-3 py-1 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.08] hover:text-zinc-200"
                    >
                      查看事件 · {jobEvents.length || detail.events.length}
                    </button>
                  )}
                </div>
              </section>

              <section className="theme-surface rounded-2xl p-4 ring-1">
                <div className="mb-2 flex items-center justify-between">
                  <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                    产出发现
                  </div>
                  {detail.findings.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTab("findings")}
                      className="font-mono text-[10px] text-acc-400 hover:text-acc-300"
                    >
                      全部 {detail.findings.length} →
                    </button>
                  )}
                </div>
                {detail.findings.length === 0 ? (
                  <p className="font-mono text-[12px] text-zinc-600">该运行没有产出 Finding。</p>
                ) : (
                  <div className="space-y-2">
                    {detail.findings.slice(0, 8).map((f) => (
                      <div
                        key={f.id}
                        className="theme-surface flex items-center gap-3 rounded-xl px-3 py-2.5 ring-1"
                      >
                        <SeverityBadge severity={f.severity} />
                        <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{f.title}</span>
                        <StatusBadge status={f.verify_status} />
                      </div>
                    ))}
                    {detail.findings.length > 8 && (
                      <p className="font-mono text-[10px] text-zinc-600">
                        另有 {detail.findings.length - 8} 条，见「产出发现」
                      </p>
                    )}
                  </div>
                )}
              </section>

              <section className="theme-surface rounded-2xl p-4 ring-1">
                <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                  执行账本
                </div>
                <ExecutionLedgerView
                  detail={detail}
                  canAdminSettle={adminAllowed}
                  onSettled={() => {
                    void api.job(jobId).then((next) => setDetail(next)).catch(() => {});
                  }}
                />
                <DeviceBindingView binding={detail.device_binding} />
                <RuntimeProcessEvidenceView rows={detail.process_diagnostics} />
              </section>

              <section className="theme-surface rounded-2xl p-4 ring-1">
                <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                  上下文生命周期
                </div>
                <ContextDiagnosticsView diagnostics={detail.context_diagnostics} />
              </section>

              <JobSkillObservabilitySection summary={detail.skill_observability} />

              {stream.length > 0 && (
                <section className="theme-surface overflow-hidden rounded-2xl ring-1">
                  <div className="flex items-center justify-between border-b border-white/[.06] px-4 py-2.5">
                    <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                      过程流预览
                    </div>
                    <button
                      type="button"
                      onClick={() => setTab("live")}
                      className="font-mono text-[10px] text-acc-400 hover:text-acc-300"
                    >
                      展开完整过程 →
                    </button>
                  </div>
                  <div className="max-h-[280px] overflow-hidden">
                    <StreamView blocks={archivedBlocks.slice(-40)} runEnded={!active} hasMore={streamHasMore} agentLabel={agentLabel} modelLabel={model !== "—" ? model : undefined} humanMessages={mergedMessages} emptyHint="无过程流" />
                  </div>
                </section>
              )}
            </div>
          )}

          {/* 实时流常驻挂载：切换结果/事件 tab 只隐藏，不销毁 WS。 */}
          {detail && active && (
            <div className={`relative flex h-full min-h-0 flex-col overflow-hidden ${tab === "live" ? "" : "hidden"}`}>
              <LiveTerminalWorkspace jobId={jobId} jobStatus={detail.job.status} terminalAllowed={terminalAllowed} terminalSupported={terminalSupported} agentLabel={agentLabel} modelLabel={model !== "—" ? model : undefined} dispatchedPrompt={dispatchPrompt} humanMessages={mergedMessages} composer={inlineComposer} />
            </div>
          )}
          {detail && !active && tab === "live" && (
            <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
              <div className="border-b border-white/[.06] px-3 py-1.5 font-mono text-[10px] text-zinc-600">
                {pending ? "排队等待调度 · 开始执行后自动接入实时流" : "运行已结束 · 显示归档过程"}
              </div>
              <div className="min-h-0 flex-1">
                <StreamView blocks={archivedBlocks} runEnded={!active && !pending} hasMore={streamHasMore} agentLabel={agentLabel} modelLabel={model !== "—" ? model : undefined} dispatchedPrompt={dispatchPrompt} humanMessages={mergedMessages} composer={inlineComposer} emptyHint={pending ? "任务正在排队等待调度，尚无过程输出" : "此运行没有归档过程记录"} />
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-white/[.06] px-3 py-2">
                {streamHasMore && (
                  <button
                    type="button"
                    onClick={() => void loadMoreStream()}
                    className="rounded-full px-3 py-1.5 font-mono text-[10px] text-acc-300 ring-1 ring-acc-400/25 hover:bg-acc-400/[.08]"
                  >
                    加载更多
                  </button>
                )}
                <span className="font-mono text-[10px] text-zinc-600">已加载 {stream.length} 条</span>
                {streamTruncated && <span className="font-mono text-[10px] text-amber-300">归档已截断，可能存在游标缺口</span>}
                {streamError && <span className="font-mono text-[10px] text-red-300">{streamError}</span>}
              </div>
            </div>
          )}

          {/* 事件：调度器 events 表（emit_progress / finding / done…） */}
          {detail && tab === "events" && (
            <div className="flex h-full min-h-0 flex-col overflow-hidden">
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/[.06] px-3 py-2">
                <SearchableMultiSelect
                  ariaLabel="事件类型筛选"
                  value={eventTypeFilter}
                  onChange={setEventTypeFilter}
                  options={eventTypes.map((type) => ({ value: type, label: type }))}
                  placeholder="全部类型"
                  className="contents"
                />
                <input
                  aria-label="搜索事件"
                  value={eventQuery}
                  onChange={(e) => setEventQuery(e.target.value)}
                  placeholder="搜索事件内容…"
                  className="theme-input-surface min-h-8 min-w-[8rem] flex-1 rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-zinc-300 ring-1 placeholder:text-zinc-700"
                />
                <span className="font-mono text-[10px] text-zinc-600">
                  {filteredEvents.length}/{jobEvents.length || detail.events.length}
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                {filteredEvents.length === 0 ? (
                  <div className="py-8 text-center text-[13px] text-zinc-600">
                    {jobEvents.length || detail.events.length ? "没有匹配当前筛选的事件" : "没有语义事件"}
                  </div>
                ) : (
                  <AuditTimelineList
                    ariaLabel="运行语义事件时间轴"
                    items={filteredEvents.map((e) => {
                      const summary = summarizePayload(e.payload_json ?? {});
                      return {
                        id: e.id,
                        title: `#${e.job_seq} · ${e.type}`,
                        timestamp: formatTime(e.created_at),
                        summary,
                        dotColor: EVENT_COLOR[e.type] ?? STATUS_COLOR[e.type] ?? "var(--badge-pending)",
                        defaultOpen: true,
                        details: e.type === "human"
                          ? <HumanEventSummary text={summary} />
                          : <MarkdownView markdown={summary} controls={false} className="text-[13px] text-zinc-400" />,
                      };
                    })}
                  />
                )}
                <CursorPageControls kind="事件" hasMore={eventsHasMore} loading={eventsPage.loading} error={eventsError} onLoad={() => void loadMoreEvents()} />
              </div>
            </div>
          )}

          {detail && tab === "session" && (
            <div className="min-h-0 space-y-3 p-4">
              {sessionLoad === "loading" && (
                <div className="theme-surface rounded-2xl p-8 text-center text-[13px] text-zinc-500 ring-1">
                  正在加载 Session 归档…
                </div>
              )}
              {sessionLoad === "error" && (
                <div className="rounded-2xl bg-red-950/20 p-6 text-[13px] text-red-300 ring-1 ring-red-400/20">
                  <p className="font-medium">Session 归档读取失败</p>
                  <p className="mt-2 font-mono text-[11px] text-red-200/80">{sessionError}</p>
                </div>
              )}
              {sessionLoad === "ready" && session && (
                <SessionViewer
                  text={session.text}
                  truncated={session.truncated}
                  cli={evidence?.manifest.cli}
                  sessionId={evidence?.manifest.session_id}
                  sourceLabel={session.projection ? "CLI Session 脱敏归档" : "CLI Session 归档"}
                  artifacts={session.artifacts ?? [session.meta]}
                  selectedPath={session.meta.path}
                  gatewayUsage={detail.usage}
                  downloadError={downloadError}
                  onSelectArtifact={(path) => {
                    const req = ++sessionSelectReq.current;
                    setDownloadError(null);
                    api.jobSession(jobId, { path })
                      .then((next) => {
                        if (req !== sessionSelectReq.current) return;
                        setSession(next);
                        setSessionError(null);
                      })
                      .catch((cause) => {
                        if (req !== sessionSelectReq.current) return;
                        setDownloadError(String(cause));
                      });
                  }}
                  onDownload={() =>
                    api.downloadJobSession(jobId, {
                      path: session.meta.path,
                      filename: session.meta.name,
                    }).catch((e) => setDownloadError(String(e)))
                  }
                />
              )}
              {sessionLoad === "missing" && stream.length > 0 && (
                <>
                  <p className="text-[11px] text-amber-300/90">
                    {evidence?.manifest.capture_error
                      ? `Session 归档不可用：${evidence.manifest.capture_error} 以下仅展示中断前过程流，不可下载原始 Session。`
                      : "无 CLI 原始 Session 文件；以下为过程流（normalized stream）回退视图，不可下载原始 Session。"}
                  </p>
                  <SessionViewer
                    text={stream.map((row) => JSON.stringify(row)).join("\n")}
                    cli={evidence?.manifest.cli ?? agentCli}
                    sourceLabel="过程流回退"
                    gatewayUsage={detail.usage}
                  />
                </>
              )}
              {sessionLoad === "missing" && stream.length === 0 && detail.usage.length > 0 && (
                <SessionViewer
                  text=""
                  cli={evidence?.manifest.cli ?? agentCli}
                  sourceLabel="Gateway 用量账本"
                  gatewayUsage={detail.usage}
                />
              )}
              {sessionLoad === "missing" && stream.length === 0 && detail.usage.length === 0 && (
                <div className="theme-surface space-y-2 rounded-2xl p-8 text-center text-[13px] text-zinc-500 ring-1">
                  <p>
                    {active
                      ? "Session 将在运行终态前归档（Pi / DSH；历史归档只读可看）。"
                      : evidence?.manifest.capture_error
                        ? `Session 归档失败：${evidence.manifest.capture_error}`
                        : "该 Job 没有可归档的 CLI Session。"}
                  </p>
                  <p className="font-mono text-[11px] leading-5 text-zinc-600">
                    常见原因：AGENT_MODE=fake（不会落盘 Session）、运行中尚未 finalize、
                    或该 CLI 未成功捕获 session_id。有归档时标签会显示文件数，并出现账本 / 用量 / 统计 / 会话文本。
                  </p>
                </div>
              )}
            </div>
          )}

          {detail && tab === "findings" && (
            <div className="h-full min-h-0 space-y-2 overflow-y-auto p-4">
              {detail.findings.length ? (
                detail.findings.map((f) => (
                  <div
                    key={f.id}
                    className="theme-surface flex items-center gap-3 rounded-xl px-4 py-3 ring-1"
                  >
                    <SeverityBadge severity={f.severity} />
                    <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{f.title}</span>
                    <span
                      className="shrink-0 font-mono text-[10px] uppercase"
                      style={{ color: SEVERITY_COLOR[f.severity] ?? undefined }}
                    >
                      {f.severity}
                    </span>
                    <StatusBadge status={f.verify_status} />
                  </div>
                ))
              ) : (
                <div className="p-8 text-center text-[13px] text-zinc-600">该运行没有产出 Finding。</div>
              )}
            </div>
          )}

          {/* 运行配置：createJob 时冻结的 agent_snapshot_json */}
          {detail && tab === "config" && (
            <div className="h-full min-h-0 space-y-4 overflow-y-auto p-4">
              {!snapshot || Object.keys(snapshot).length === 0 ? (
                <div className="p-8 text-center text-[13px] text-zinc-600">
                  该 Job 没有冻结运行快照（旧数据或创建时未写入 agent_snapshot_json）。
                </div>
              ) : (
                <>
                  <div>
                    <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                      运行时身份
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <ConfigField label="CLI 工具 (agent_cli)" value={agentCli} />
                      {agentCli === "dsh" && <ConfigField label="DSH 任务模式" value={dshTaskMode} />}
                      <ConfigField label="模型 (model)" value={modelFields.modelLabel} title={modelFields.title} />
                      <ConfigField label="上游模型 (upstream_model)" value={modelFields.upstreamLabel} title={modelFields.title} />
                      <FrozenProviderModelHealthSection snapshot={snapshot} />
                      <ConfigField
                        label="CLI 客户端上下文预算"
                        value={contextWindowTokens === "—" ? "Provider / CLI 默认" : `${contextWindowTokens} tokens`}
                        title="创建 Job 时冻结的客户端预算。"
                      />
                      <ConfigField label="角色 (name)" value={roleName} />
                      <ConfigField label="角色类型 (role_kind)" value={snapStr(snapshot, "role_kind")} />
                      <ConfigField
                        label="凭据 Provider"
                        value={snapStr(snapshot, "credential_provider")}
                      />
                      <ConfigField
                        label="凭据"
                        value={credentialLabel}
                        title={credentialId !== "—" ? `ID: ${credentialId}` : undefined}
                      />
                      <ConfigField label="RoleConfig 版本" value={snapStr(snapshot, "role_config_version")} />
                      <ConfigField label="RoleConfig ID" value={snapStr(snapshot, "role_config_id")} />
                    </div>
                  </div>
                  <div>
                    <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                      运行镜像与推理
                    </div>
                    <JobComponents pack={snapshot?.component_materialization_pack}
                      evidence={(detail.job.payload_json as Record<string, unknown> | null)?.runtime_evidence} />
                    <div className="grid gap-2 sm:grid-cols-2">
                      <ConfigField
                        label="冻结运行镜像 key"
                        value={runtimeImageKey}
                      />
                      <ConfigField label="推理 (reasoning)" value={snapStr(snapshot, "reasoning")} />
                      <ConfigField
                        label="镜像 digest"
                        value={
                          snapshot.runtime_image &&
                          typeof snapshot.runtime_image === "object" &&
                          snapshot.runtime_image !== null
                            ? String(
                                (snapshot.runtime_image as Record<string, unknown>).image_digest ??
                                  (snapshot.runtime_image as Record<string, unknown>).image_ref ??
                                  "—",
                              )
                            : "—"
                        }
                      />
                    </div>
                  </div>
                  <div>
                    <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                      工具与扩展
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <ConfigField
                        label="Skills"
                        value={
                          Array.isArray(snapshot.skills)
                            ? `${snapshot.skills.length} 项`
                            : snapStr(snapshot, "skills")
                        }
                      />
                      <ConfigField
                        label="Commands"
                        value={
                          Array.isArray(snapshot.commands)
                            ? `${snapshot.commands.length} 项`
                            : snapStr(snapshot, "commands")
                        }
                      />
                      <ConfigField
                        label="MCP"
                        value={
                          Array.isArray(snapshot.mcps)
                            ? `${snapshot.mcps.length} 项`
                            : snapStr(snapshot, "mcps")
                        }
                      />
                      <ConfigField
                        label="Subagents"
                        value={
                          Array.isArray(snapshot.subagents)
                            ? `${snapshot.subagents.length} 项`
                            : snapStr(snapshot, "subagents")
                        }
                      />
                      <ConfigField label="模块缺失" value={`${missingModules.length} 项`} />
                    </div>
                    {missingModules.length > 0 && (
                      <pre className="theme-input-surface mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-xl border p-3 font-mono text-[11px] leading-5 text-amber-200">
                        {JSON.stringify(missingModules, null, 2)}
                      </pre>
                    )}
                  </div>
                  {typeof snapshot.instructions_markdown === "string" &&
                    snapshot.instructions_markdown.trim() && (
                      <div>
                        <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                          角色指令
                        </div>
                        <div className="theme-surface rounded-xl p-4 ring-1">
                          <MarkdownView markdown={snapshot.instructions_markdown} />
                        </div>
                      </div>
                    )}
                  <div>
                    <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                      完整冻结快照 (agent_snapshot_json)
                    </div>
                    <pre className="theme-input-surface max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-2xl border p-4 font-mono text-[11px] leading-5 text-zinc-400">
                      {JSON.stringify(snapshot, null, 2)}
                    </pre>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
    </MotionDrawerShell>
  );
  return typeof document !== "undefined" ? createPortal(drawer, document.body) : drawer;
}

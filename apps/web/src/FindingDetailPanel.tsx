import { KnownIssueBadge } from "./components/KnownIssueBadge";
import { ArrowsClockwise, ArrowRight, ArrowSquareOut, ChatCircle, FileText, HandPalm, Link as LinkIcon, Trash, TreeStructure, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import {
  api,
  type FindingComment,
  type FindingDetail,
  type FindingDispositionChange,
  type FindingLink,
} from "./api";
import { FindingLocation } from "./FindingLocation";
import { MarkdownView } from "./MarkdownView";
import { ReportContent, ReportDownloads } from "./components/ReportContent";
import { FindingTraceSection } from "./FindingTraceSection";
import { FindingVerificationClose, type VerificationDraft } from "./FindingVerificationClose";
import { FindingDispositionEditor, type DuplicateDraft } from "./FindingDispositionEditor";
import { FINDING_VERIFY_LABELS } from "./finding-verification";
import { useFlashMessage } from "./use-flash-message";
import { isAbortError, startSequentialPolling } from "./polling";
import { isAccessDeniedError } from "./workbench-report-polling";
import { FindingCandidates } from "./FindingCandidates";
import { FindingIdCopy } from "./FindingIdCopy";
import { FindingHandoffCopy, FindingHandoffFallback, type HandoffFallbackState } from "./FindingHandoffCopy";
import { FindingLexicalSearch } from "./FindingLexicalSearch";
import { SearchableSelect } from "./SearchableSelect";
import { SeverityBadge, StatusBadge, formatTime } from "./ui";
import { useAuth } from "./auth";
import { ApiRequestError } from "./login-error";
import { canAccessAnyScope } from "./permissions";
import { FindingDispositionHistory } from "./FindingDispositionHistory";
import { FindingVulnologyPanel } from "./FindingVulnologyPanel";
import { DerivedFromFindingsSection } from "./components/DerivedFromFindingsSection";
import { FindingControlCheckPanel } from "./ControlCheckDiagnosisPanel";
import { FindingSharedAssets } from "./SharedAssetsPanel";
import { useConfirmDialog } from "./components/ConfirmDialog";
import { MotionDrawerShell } from "./components/interactions/ActionPrimitives";
import { RepairFeedbackPanel } from "./task-workbench/RepairFeedbackPanel";
import { TaskActionCard } from "./task-workbench/TaskActionCard";
import {
  selectLatestVerificationRepairJob,
  selectLatestVerificationRound,
} from "./task-workbench/finding-verification-result";
import { projectFindingActions } from "./task-workbench/task-actions";
import { projectRepairFeedback } from "./task-workbench/repair-feedback";
const LINK_TYPES: { value: FindingLink["link_type"]; label: string }[] = [
  { value: "related", label: "相关" },
  { value: "ticket", label: "工单" },
  { value: "pr", label: "PR" },
  { value: "doc", label: "文档" },
  { value: "evidence", label: "证据" },
];
const LINK_TYPE_LABEL: Record<string, string> = Object.fromEntries(
  LINK_TYPES.map((t) => [t.value, t.label]),
);
function shortId(id: string) {
  return id.slice(0, 8);
}
function ProtocolDatum({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="font-mono text-[9px] uppercase text-zinc-600">{label}</div>
      <div className="mt-1 break-words font-mono text-[11px] text-zinc-300">{value}</div>
    </div>
  );
}

function SidebarField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="theme-divider border-b py-3 last:border-0">
      <div className="mb-1.5 font-mono text-[10px] uppercase tracking-[.14em] text-zinc-600">{label}</div>
      <div className="text-[13px] leading-5 text-zinc-300">{children}</div>
    </div>
  );
}

type WriteResult =
  | { kind: "posted"; message: string }
  | { kind: "saved"; finding: Awaited<ReturnType<typeof api.setFindingDisposition>> }
  | { kind: "failed"; message: string; checkAccess: boolean; inline?: AbortSignal };

type ReadReason = "read" | "saved" | "posted" | "checkAccess";

type FindingDraft = {
  scope: { findingId: string; permissionRevision: number | null };
  projectId: string;
  note?: string;
  picker?: DuplicateDraft;
  comment?: string;
  verifyReason?: string;
  link?: { open: boolean; url: string; title: string; type: FindingLink["link_type"] };
  verification?: VerificationDraft;
  write?: { kind: "comment" | "disposition"; result?: WriteResult };
};

export function FindingDetailPanel({ findingId, onClose }: { findingId: string; onClose: () => void }) {
  const { me, permissionRevision, loading, statusError, refresh } = useAuth();
  const scope = useMemo(() => ({ findingId, permissionRevision }), [findingId, permissionRevision]);
  const [denied, setDenied] = useState<{ scope: typeof scope; reason: ReadReason } | null>(null);
  const onReadDenied = useCallback((reason: ReadReason = "read") => setDenied({ scope, reason }), [scope]);
  const checking = loading || (permissionRevision === null && me?.authenticated);
  const forbidden = isAccessDeniedError(statusError) || denied?.scope === scope || (!checking && !canAccessAnyScope(me, ["findings:read"]));
  const unavailable = Boolean(statusError) && !isAccessDeniedError(statusError);
  // 仅在当前抽屉内暂存输入和提交结果。短暂断网时卸载私有内容，切换范围或撤权则丢弃输入。
  const [draft, setDraft] = useState<FindingDraft>();
  useEffect(() => setDraft(undefined), [scope, forbidden]);
  const drawer = (
    <MotionDrawerShell aria-label="Finding 详情" maxWidthClass="max-w-[1040px]" onClose={onClose}>
      {checking || forbidden || unavailable ? (
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          {unavailable ? <p role="alert">暂时无法确认查看权限 <button type="button" className="underline" onClick={() => void refresh()}>重新确认</button></p>
            : forbidden ? <p role="alert">{denied?.scope === scope && savedPrefix(denied.reason)}当前无权查看此记录</p>
            : <p role="status">正在确认查看权限…</p>}
          <button type="button" autoFocus className="secondary-button" onClick={onClose}>关闭</button>
        </div>
      ) : <FindingDetailContent key={permissionRevision} scope={scope} onClose={onClose} onReadDenied={onReadDenied}
        draft={draft?.scope === scope ? draft : undefined} setDraft={setDraft} canWrite={canAccessAnyScope(me, ["findings:write"])} />}
    </MotionDrawerShell>
  );
  return typeof document !== "undefined" ? createPortal(drawer, document.body) : drawer;
}

function savedPrefix(reason: ReadReason | null) {
  return reason === "saved" ? "处置已保存，" : reason === "posted" ? "评论已发布，" : "";
}

function commentError(error: unknown) {
  if (isAccessDeniedError(error)) return "当前无权发表评论";
  if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500 && error.status !== 408) {
    if (error.status === 404) return "评论未发布，记录不存在，请刷新列表";
    if (error.status === 429) return "评论未发布，操作过于频繁，请稍后重试";
    return "评论未发布，请检查内容和长度后重试";
  }
  return "未能确认评论提交结果，请刷新后核对";
}

function dispositionError(error: unknown): string {
  if (isAccessDeniedError(error)) return "当前无权修改处置";
  if (!(error instanceof ApiRequestError)) return "保存结果未确认，请重新读取详情";
  switch (error.errorCode) {
    case "DUPLICATE_TARGET_NOT_FOUND": return "原记录不可用，请重新选择";
    case "DUPLICATE_TARGET_SELF": return "不能关联自身，请选择其他记录";
    case "DUPLICATE_TARGET_REQUIRED": return "请选择要关联的原记录";
    case "DUPLICATE_TARGET_NOT_ALLOWED": return "仅标记重复时可关联原记录";
    case "EVIDENCE_REF_NOT_FOUND": return "关联证据不可用，请检查证据引用";
  }
  if (error.status === 404) return "记录不存在，请刷新列表";
  if (error.status === 409) return "处置状态有冲突，请重新读取详情";
  if (error.status === 429) return "操作过于频繁，请稍后重试";
  if (error.status >= 500) return "服务暂时不可用，请稍后核对保存结果";
  return "未能保存处置，请检查输入后重试";
}

function FindingDetailContent({ scope, onClose, onReadDenied, canWrite, draft, setDraft }: {
  draft: FindingDraft | undefined;
  setDraft: React.Dispatch<React.SetStateAction<FindingDraft | undefined>>;
  scope: FindingDraft["scope"];
  onClose: () => void;
  onReadDenied: (reason?: ReadReason) => void;
  canWrite: boolean;
}) {
  const { findingId } = scope;
  const confirm = useConfirmDialog();
  const detailSignal = useRef<AbortSignal | null>(null);
  const readSequence = useRef(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const [readFailure, setReadFailure] = useState<ReadReason | null>(null);
  const [loaded, setDetail] = useState<FindingDetail | null>(null);
  const detail = loaded?.finding.id.toLowerCase() === findingId.toLowerCase() ? loaded : null;
  const [error, setError] = useState<string | null>(null);
  const [working, setBusy] = useState(false);
  const [verificationAction, setVerificationAction] = useState<"needs_human" | "verify" | "review" | "test" | null>(null);
  const { message, flash, clear } = useFlashMessage(2800);
  const currentDraft = draft?.projectId === detail?.finding.project_id ? draft : undefined;
  const note = currentDraft?.note ?? detail?.finding.disposition_note ?? "";
  const verifyReason = currentDraft?.verifyReason ?? "";
  const comment = currentDraft?.comment ?? "";
  const busy = working || Boolean(currentDraft?.write);
  const posting = useRef<AbortSignal | null>(null);
  const link = currentDraft?.link ?? { open: false, url: "", title: "", type: "related" };
  const updateDraft = (patch: Partial<FindingDraft>) => {
    setDraft(previous => previous && { ...previous, ...patch });
  };
  const updateVerification = useCallback((verification: VerificationDraft | undefined) => {
    setDraft(previous => previous && { ...previous, verification });
  }, [setDraft]);
  const [reportVersions, setReportVersions] = useState<Awaited<ReturnType<typeof api.findingReports>> | null>(null);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const reportActionScopeRef = useRef({ busy: false });
  const [reportPollEpoch, setReportPollEpoch] = useState(0);
  const latestReport = reportVersions?.[0];
  const findingReport = reportVersions?.find(r => r.id === selectedReportId) ?? latestReport;
  const [reportBusy, setReportBusy] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [handoffFallback, setHandoffFallback] = useState<HandoffFallbackState | null>(null);
  const msg = message ?? (handoffFallback && "无法自动写入剪贴板，请在下方手动选择并复制交接摘要");

  const reload = useCallback(async (reason: ReadReason = "read") => {
    const signal = detailSignal.current;
    if (!signal || signal.aborted) return false;
    const sequence = ++readSequence.current;
    setError(null);
    setReadFailure(null);
    try {
      const value = await api.finding(findingId, signal);
      if (signal.aborted || sequence !== readSequence.current) return false;
      const projectId = value.finding.project_id;
      setDraft(previous => previous?.scope === scope && previous.projectId === projectId ? previous : { scope, projectId });
      setDetail(value);
      return projectId;
    } catch (error) {
      if (isAbortError(error, signal)) return false;
      if (isAccessDeniedError(error)) onReadDenied(reason);
      else if (sequence === readSequence.current) setReadFailure(reason);
      return false;
    }
  }, [scope, findingId, onReadDenied, setDraft]);

  useEffect(() => {
    const controller = new AbortController();
    detailSignal.current = controller.signal;
    if (document.activeElement === document.body) titleRef.current?.focus({ preventScroll: true });
    setDetail(null);
    setBusy(false);
    setHandoffFallback(null);
    clear();
    readSequence.current = 0;
    return () => controller.abort();
  }, [reload, clear]);

  // 写入归抽屉所有。只有当前获准展示的正文能读回结果，重挂时复用首次读取。
  const result = draft?.write?.result;
  useEffect(() => {
    const signal = detailSignal.current;
    if (!signal || signal.aborted) return;
    const initial = readSequence.current === 0;
    if (!result) {
      if (initial) void reload();
      return;
    }
    const settle = async () => {
      if (result.kind === "failed") {
        if (initial || result.checkAccess) await reload("checkAccess");
        if (!signal.aborted && result.inline !== signal) setError(result.message);
      } else {
        if (result.kind === "saved") {
          setDetail(current => current && { ...current, finding: { ...current.finding, ...result.finding } });
        }
        const project = await reload(result.kind);
        if (!signal.aborted && project === draft?.projectId) {
          flash(result.kind === "posted" ? result.message : "状态已更新");
        }
      }
      if (!signal.aborted) setDraft(previous => previous?.write?.result === result ? { ...previous, write: undefined } : previous);
    };
    void settle();
  }, [result, draft?.projectId, reload, flash, setDraft]);

  const reportEligible = detail?.finding.id === findingId && detail.finding.verify_status === "confirmed";
  const isActiveFindingReportStatus = (status: string) =>
    status === "pending" || status === "generating";
  useEffect(() => {
    setReportVersions(null);
    setSelectedReportId(null);
    setReportError(null);
    setReportBusy(false);
    if (!reportEligible) return;
    let alive = true;
    const stopPolling = startSequentialPolling(async (signal) => {
      try {
        const versions = await api.findingReports(findingId, signal);
        if (!alive || signal.aborted) return;
        setReportVersions(versions);
        setReportError(null);
        if (versions.length > 0 && !versions.some((v) => isActiveFindingReportStatus(v.status))) {
          return false;
        }
      } catch (err) {
        if (alive && !isAbortError(err, signal)) setReportError("报告版本暂时无法读取，稍后自动重试。");
      }
    }, 5_000, { pauseWhenHidden: true });
    return () => {
      alive = false;
      reportActionScopeRef.current = { busy: false };
      stopPolling();
    };
  }, [findingId, reportEligible, reportPollEpoch]);

  const f = detail?.finding;
  const comments: FindingComment[] = detail?.comments ?? [];
  const links: FindingLink[] = detail?.links ?? [];
  const isConfirmed =
    f?.verify_status === "confirmed" || f?.disposition === "confirmed_vuln";

  const beginWrite = (kind: "comment" | "disposition") => {
    const signal = detailSignal.current;
    if (!canWrite || !currentDraft || busy || !signal || signal.aborted || posting.current === signal) return;
    posting.current = signal;
    const pending = { kind };
    updateDraft({ write: pending });
    setError(null);
    clear();
    return (result: WriteResult) => {
      if (posting.current === signal) posting.current = null;
      setDraft(previous => {
        if (previous?.write !== pending) return previous;
        const cleared = result.kind === "posted" ? { comment: undefined }
          : result.kind === "saved" ? { note: undefined, picker: undefined } : {};
        return { ...previous, ...cleared, write: { kind, result } };
      });
    };
  };

  const setDisposition = async (change: FindingDispositionChange) => {
    const finish = beginWrite("disposition");
    if (!finish) return "暂时无法保存处置";
    try {
      const finding = await api.setFindingDisposition(findingId, { ...change, note: note.trim() || undefined });
      finish({ kind: "saved", finding });
      return null;
    } catch (e) {
      const message = dispositionError(e);
      // 原选择器仍在时就地报错，重挂后改由当前正文提示。
      const inline = change.disposition === "duplicate" ? detailSignal.current ?? undefined : undefined;
      finish({ kind: "failed", message, checkAccess: isAccessDeniedError(e), inline });
      return message;
    }
  };

  const setNeedsHuman = async () => {
    if (!await confirm({
      title: "将 Finding 转人工并恢复 Hub？",
      description: "将此发现转为人工收口并恢复等待中的 Hub。",
      confirmLabel: "转人工并恢复 Hub",
    })) return;
    setVerificationAction("needs_human");
    setError(null);
    try {
      await api.setFindingNeedsHuman(findingId, {
        verify_status: "needs_human",
        reason: verifyReason.trim() || undefined,
      });
      flash("已交由人工收口");
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setVerificationAction(null);
    }
  };

  const forceVerify = async () => {
    if (!await confirm({
      title: "立即创建 Scheduler Verify？",
      description: "将创建新的技术验证轮次。",
      confirmLabel: "强制验证",
    })) return;
    setVerificationAction("verify");
    setError(null);
    try {
      await api.forceFindingVerify(findingId, { reason: verifyReason.trim() || undefined });
      flash("已创建技术验证轮次");
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setVerificationAction(null);
    }
  };

  const dispatchEvidenceJob = async (role: "review" | "test") => {
    const label = role === "review" ? "独立复核" : "运行测试";
    if (!await confirm({
      title: `派发${label} Job？`,
      description: `将派发${label}任务并关联到当前发现。`,
      confirmLabel: `派发${label}`,
    })) return;
    setVerificationAction(role);
    setError(null);
    try {
      await api.createFindingEvidenceJob(findingId, role);
      flash(`已派发${label}`);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setVerificationAction(null);
    }
  };

  const submitComment = async () => {
    if (!comment.trim()) return;
    const finish = beginWrite("comment");
    if (!finish) return;
    commentRef.current?.focus({ preventScroll: true });
    try {
      const { hub } = await api.addFindingComment(findingId, comment.trim(), true);
      let message = "评论已发布";
      if (hub?.hub_queued) message += "，已唤醒 Hub";
      else if (isConfirmed && hub?.reason === "hub_paused") message += "；画布已暂停，Hub 未启动";
      else if (isConfirmed) message += `；Hub 未入队（${hub?.reason ?? "unknown"}）`;
      finish({ kind: "posted", message });
    } catch (e) {
      finish({ kind: "failed", message: commentError(e), checkAccess: isAccessDeniedError(e) });
    }
  };

  const submitLink = async () => {
    if (!link.url.trim()) return;
    setBusy(true);
    try {
      await api.addFindingLink(findingId, {
        url: link.url.trim(),
        title: link.title.trim() || undefined,
        link_type: link.type,
      });
      setDraft(previous => previous?.link === link ? { ...previous, link: undefined } : previous);
      if (detailSignal.current?.aborted) return;
      flash("链接已关联");
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const generateFindingReport = async () => {
    const scope = reportActionScopeRef.current;
    if (scope.busy) return;
    scope.busy = true;
    setReportBusy(true);
    setReportError(null);
    try {
      const result = await api.createFindingReport(findingId);
      if (scope !== reportActionScopeRef.current) return;
      setSelectedReportId(null);
      if (result.dispatched) flash(findingReport ? "已创建新的报告版本" : "报告已开始生成");
      else flash(result.reason === "report_in_flight" ? "已有报告正在生成" : "当前报告已生成");
      const versions = await api.findingReports(findingId);
      if (scope === reportActionScopeRef.current) {
        setReportVersions(versions);
        setReportPollEpoch((n) => n + 1);
      }
    } catch (error) {
      if (scope === reportActionScopeRef.current) setReportError(error instanceof Error ? error.message : String(error));
    } finally {
      scope.busy = false;
      if (scope === reportActionScopeRef.current) setReportBusy(false);
    }
  };

  return <>
        {/* Issue header */}
        <header className="theme-drawer-header theme-divider shrink-0 border-b px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-500">
                <span className="text-zinc-600">Finding</span>
                <FindingIdCopy findingId={findingId} onResult={flash} />
                {detail && (
                  <FindingHandoffCopy
                    detail={detail}
                    onResult={flash}
                    onFallback={fallback => {
                      if (fallback?.trigger === document.activeElement) clear();
                      setHandoffFallback(fallback);
                    }}
                  />
                )}
                {f && (
                  <>
                    <span className="text-zinc-700">·</span>
                    <SeverityBadge severity={f.severity} />
                    <KnownIssueBadge tags={f.tags_json} />
                    <StatusBadge status={f.verify_status} label={FINDING_VERIFY_LABELS[f.verify_status]} />
                    <StatusBadge status={f.disposition ?? "open"} />
                    {f.disposition === "duplicate" && f.duplicate_of && (
                      <Link to={`/projects/${f.project_id}/findings?finding=${f.duplicate_of}`} className="text-[var(--accent)] hover:underline">
                        原记录 {f.duplicate_of.slice(0, 8)}
                      </Link>
                    )}
                  </>
                )}
              </div>
              <h1 ref={titleRef} tabIndex={-1} className="mt-2 break-words text-[20px] font-semibold leading-7 tracking-tight text-zinc-50">
                {f?.title ?? (readFailure ? "记录详情" : "加载中…")}
              </h1>
              {f && (
                <p className="mt-1.5 break-words font-mono text-[11px] text-zinc-600">
                  开于 {formatTime(f.created_at)}
                  {f.disposition_by
                    ? ` · 状态由 ${f.disposition_by}${f.disposition_at ? ` 于 ${formatTime(f.disposition_at)}` : ""} 更新`
                    : ""}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="theme-surface flex size-9 shrink-0 items-center justify-center rounded-full text-zinc-500 ring-1 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc-400"
            >
              <X size={16} />
            </button>
          </div>
          <div role="status">
            {msg && <div className="mt-3 break-words font-mono text-[12px] text-acc-400">{msg}</div>}
          </div>
          {detail && handoffFallback && (
            <FindingHandoffFallback
              fallback={handoffFallback}
              onClose={() => setHandoffFallback(null)}
            />
          )}
          {readFailure && (
            <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              {savedPrefix(readFailure) ? `${savedPrefix(readFailure)}详情刷新失败` : "暂时无法读取详情"}
              <button type="button" className="underline" onClick={() => {
                titleRef.current?.focus({ preventScroll: true });
                void reload(readFailure);
              }}>重新读取</button>
            </div>
          )}
          {error && (
            <div role="alert" className="mt-3 break-words rounded-xl bg-red-950/30 px-4 py-2.5 text-sm text-red-300 ring-1 ring-red-400/20">
              {error}
            </div>
          )}
        </header>

        {!error && !readFailure && !f && (
          <div className="p-8 font-mono text-sm text-zinc-600">正在读取 Finding…</div>
        )}

        {f && detail && (
          <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
            <div className="grid gap-0 lg:grid-cols-[minmax(0,1fr)_280px]">
              {/* ── Main: body + activity ── */}
              <div className="theme-divider min-w-0 px-5 py-5 sm:px-6 lg:border-r">
                {(() => {
                  const latestRound = selectLatestVerificationRound(detail.verification_rounds);
                  const failedVerify = selectLatestVerificationRepairJob(detail.verification_jobs);
                  const findingActions = projectFindingActions({
                    finding: f,
                    missing: latestRound?.missing,
                    jobError: failedVerify?.error,
                    jobStatus: failedVerify?.status,
                  });
                  const repair = failedVerify ? projectRepairFeedback({ status: failedVerify.status, error: failedVerify.error }) : null;
                  if (findingActions.length === 0 && !repair) return null;
                  return (
                    <section className="mb-4 space-y-2" aria-label="需要处理">
                      {findingActions.map((action) => <TaskActionCard key={action.id} action={action} />)}
                      {repair && <RepairFeedbackPanel feedback={repair} />}
                    </section>
                  );
                })()}
                {/* Description */}
                <section className="theme-surface rounded-xl ring-1">
                  <div className="theme-divider flex items-center gap-2 border-b px-4 py-2.5">
                    <span className="theme-chip flex size-7 items-center justify-center rounded-full font-mono text-[10px] text-zinc-400">
                      AI
                    </span>
                    <span className="text-[13px] text-zinc-300">描述</span>
                    <span className="ml-auto font-mono text-[10px] text-zinc-600">
                      {formatTime(f.created_at)}
                    </span>
                  </div>
                  <div className="px-4 py-4">
                    {f.summary ? (
                      <MarkdownView markdown={f.summary} scrollable={false} />
                    ) : (
                      <p className="text-[13px] text-zinc-600">无描述内容。</p>
                    )}
                    {f.location?.trim() && <FindingLocation key={f.location} location={f.location} />}
                  </div>
                </section>

                <section className="theme-surface mt-4 rounded-xl px-4 py-4 ring-1" aria-label="Finding 协议与评分">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all rounded-full bg-acc-500/[.08] px-2.5 py-1 font-mono text-[10px] text-acc-300 ring-1 ring-acc-400/20">{f.profile}</span>
                    {f.category && <span className="break-words rounded-full bg-white/[.035] px-2.5 py-1 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.07]">{f.category}</span>}
                  </div>
                  {f.scoring_json && Object.keys(f.scoring_json).length > 0 && (
                    <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <ProtocolDatum label="标准" value={`${String(f.scoring_json.standard)} ${String(f.scoring_json.version)}`} />
                      <ProtocolDatum label="基础分" value={f.scoring_json.base_score == null ? "不支持" : String(f.scoring_json.base_score)} />
                      <ProtocolDatum label="定性" value={String(f.scoring_json.base_severity ?? "未评分")} />
                      <ProtocolDatum label="利用难度" value={String(f.scoring_json.exploitability_label ?? "未知")} />
                      <div className="col-span-2 sm:col-span-4">
                        <div className="font-mono text-[9px] uppercase text-zinc-600">Vector</div>
                        <code className="theme-input-surface mt-1 block break-all rounded px-2.5 py-2 font-mono text-[10px] leading-5 text-zinc-400">{String(f.scoring_json.vector ?? "未提供")}</code>
                      </div>
                      {Boolean(f.scoring_json.metrics) && Object.keys(f.scoring_json.metrics as Record<string, unknown>).length > 0 && (
                        <div className="col-span-2 sm:col-span-4">
                          <div className="font-mono text-[9px] uppercase text-zinc-600">Metrics</div>
                          <pre className="theme-input-surface mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded px-2.5 py-2 font-mono text-[10px] leading-5 text-zinc-400">
                            {JSON.stringify(f.scoring_json.metrics, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                <DerivedFromFindingsSection projectId={f.project_id} items={detail.derived_from_findings} />

                {(detail.cluster_members?.length ?? 0) > 1 && (
                  <section className="theme-surface mt-4 rounded-xl px-4 py-4 ring-1" aria-label="语义去重与研究优先级">
                    <h2 className="text-[14px] font-medium text-zinc-200">语义去重</h2>
                    <div className="mt-3 space-y-2">
                      {(detail.cluster_members ?? []).map((member) => (
                        <div key={member.finding_id} className="theme-input-surface rounded-lg border px-3 py-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[13px] text-zinc-200">{member.title}</span>
                            <span className="font-mono text-[10px] text-zinc-500">
                              {member.is_canonical ? "主发现" : "重复项"}
                            </span>
                            <StatusBadge status={member.verify_status} label={FINDING_VERIFY_LABELS[member.verify_status]} />
                            <SeverityBadge severity={member.severity} />
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {f.id.toLowerCase() === findingId.toLowerCase() && <FindingCandidates key={`candidates:${f.id}`} findingId={f.id} />}
                {f.id.toLowerCase() === findingId.toLowerCase() && <FindingLexicalSearch key={`lexical:${f.id}`} findingId={f.id} />}
                {reportEligible && (
                  <section className="theme-surface mt-6 rounded-xl ring-1" aria-label="Finding 报告">
                    <div className="theme-divider flex flex-wrap items-center gap-2 border-b px-4 py-3">
                      <FileText size={15} className="text-acc-400" />
                      <h2 className="text-[14px] font-medium text-zinc-200">独立报告</h2>
                      {findingReport && (
                        <>
                          <StatusBadge status={findingReport.status} />
                          {reportVersions && reportVersions.length > 1 ? (
                            <SearchableSelect label="版本" ariaLabel="单项报告版本" placeholder="选择版本" value={findingReport.id}
                              options={reportVersions.map(r => ({ value: r.id, label: `第 ${r.version} 版` }))}
                              clearable={false} onChange={setSelectedReportId} />
                          ) : <span className="font-mono text-[10px] text-zinc-600">v{findingReport.version}</span>}
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => void generateFindingReport()}
                        disabled={!reportVersions || reportBusy || latestReport?.status === "pending" || latestReport?.status === "generating"}
                        className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-acc-500 px-3 py-1.5 text-[11px] font-medium text-ink-950 disabled:opacity-40"
                      >
                        <ArrowsClockwise size={12} className={reportBusy ? "animate-spin" : ""} />
                        {findingReport ? "刷新报告" : "生成报告"}
                      </button>
                    </div>
                    <div className="px-4 py-4">
                      {reportError && <p role="alert" className="mb-3 break-words text-[12px] text-red-300">{reportError}</p>}
                      {!reportError && !reportVersions && <p role="status" className="ds-field-hint">正在读取报告版本…</p>}
                      {!reportError && reportVersions?.length === 0 && <p className="ds-field-hint">尚无报告，可立即生成。</p>}
                      {(findingReport?.status === "pending" || findingReport?.status === "generating") && (
                        <div className="flex items-center gap-2 text-[12px] text-zinc-400">
                          <ArrowsClockwise size={13} className="animate-spin text-acc-400" />
                          正在基于冻结证据生成报告
                        </div>
                      )}
                      {findingReport?.status === "failed" && (
                        <div className="break-words text-[12px] text-red-300">
                          生成失败{findingReport.error ? `：${findingReport.error}` : ""}
                        </div>
                      )}
                      {findingReport?.status === "succeeded" && (
                        <>
                          <div className="mb-4 flex flex-wrap items-center gap-3 border-b border-white/[.06] pb-3">
                            <span className="font-mono text-[10px] text-zinc-600">
                              {findingReport.summary_json.frozen_at ? "冻结 " + formatTime(findingReport.summary_json.frozen_at) : "创建 " + formatTime(findingReport.created_at)}
                            </span>
                            <span className="font-mono text-[10px] text-zinc-600">
                              {findingReport.summary_json.verification_attempts != null && "验证 " + findingReport.summary_json.verification_attempts + " 轮"}
                            </span>
                            <ReportDownloads key={findingReport.id} reportId={findingReport.id} hasOpenUI={Boolean(findingReport.openui_uri && findingReport.openui_sha256)} hasHtml={Boolean(findingReport.openui_uri && findingReport.openui_sha256)} />
                          </div>
                          <ReportContent reportId={findingReport.id} hasOpenUI={Boolean(findingReport.openui_uri && findingReport.openui_sha256)} openuiSourceKind={findingReport.summary_json.openui_source ?? null} />
                        </>
                      )}
                    </div>
                  </section>
                )}

                <FindingVulnologyPanel detail={detail} confirm={confirm} onNoteRecorded={() => { flash("已记录形式化验证管理员复核备注"); void reload(); }} />
                <FindingControlCheckPanel detail={detail} />
                <FindingTraceSection findingId={findingId} detail={detail} />

                <FindingSharedAssets findingId={findingId} />

                {/* Activity / comments timeline */}
                <section className="mt-6">
                  <div className="mb-3 flex items-center gap-2">
                    <ChatCircle size={15} className="text-zinc-500" />
                    <h2 className="text-[14px] font-medium text-zinc-200">
                      活动
                      <span className="ml-1.5 font-mono text-[12px] font-normal text-zinc-600">
                        {comments.length}
                      </span>
                    </h2>
                  </div>

                  {canWrite && isConfirmed && (
                    <p className="mb-3 rounded-lg bg-acc-500/[.06] px-3 py-2 text-[11px] leading-5 text-zinc-500 ring-1 ring-acc-400/15">
                      评论将同步至画布并唤醒 Hub
                    </p>
                  )}

                  <div className="relative space-y-0">
                    {comments.length === 0 && (
                      <p className="rounded-xl border border-dashed border-white/[.08] px-4 py-6 text-center text-[12px] text-zinc-600">
                        暂无评论
                      </p>
                    )}
                    {comments.map((c, i) => (
                      <div key={c.id} className="relative flex gap-3 pb-4">
                        {i < comments.length - 1 && (
                          <span
                            className="absolute left-[13px] top-8 bottom-0 w-px bg-white/[.06]"
                            aria-hidden
                          />
                        )}
                        <span className="relative z-[1] flex size-7 shrink-0 items-center justify-center rounded-full bg-white/[.07] font-mono text-[10px] uppercase text-zinc-400 ring-1 ring-white/[.06]">
                          {(c.author_name || "?").slice(0, 1)}
                        </span>
                        <div className="theme-surface min-w-0 flex-1 rounded-xl ring-1">
                          <div className="theme-divider theme-surface flex flex-wrap items-center gap-2 border-b px-3 py-2">
                            <span className="text-[13px] font-medium text-zinc-200">
                              {c.author_name || "anonymous"}
                            </span>
                            <span className="font-mono text-[10px] text-zinc-600">
                              {formatTime(c.created_at)}
                            </span>
                            {canWrite && <button
                              type="button"
                              className="ml-auto rounded p-1 text-zinc-600 hover:text-red-300"
                              disabled={busy}
                              title="删除评论"
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await api.deleteFindingComment(findingId, c.id);
                                  await reload();
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              <Trash size={12} />
                            </button>}
                          </div>
                          <div className="px-3 py-3">
                            <MarkdownView markdown={c.body} scrollable={false} />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>

                  {canWrite && <div className="mt-2 flex gap-3">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-acc-500/15 font-mono text-[10px] text-acc-300 ring-1 ring-acc-400/20">
                      me
                    </span>
                    <div className="theme-surface min-w-0 flex-1 rounded-xl ring-1">
                      <div className="theme-divider border-b px-3 py-2 font-mono text-[10px] uppercase tracking-[.12em] text-zinc-600">
                        写评论
                      </div>
                      <textarea
                        ref={commentRef}
                        aria-label="写评论"
                        aria-busy={currentDraft?.write?.kind === "comment"}
                        readOnly={currentDraft?.write?.kind === "comment" && !result}
                        value={comment}
                        onChange={event => updateDraft({ comment: event.target.value })}
                        placeholder="讨论处置、复现、修复方案… 支持 Markdown"
                        rows={4}
                        className="w-full resize-y bg-transparent px-3 py-3 text-[13px] leading-6 text-zinc-200 outline-none placeholder:text-zinc-600"
                      />
                      <div className="theme-divider flex items-center justify-end gap-2 border-t px-3 py-2">
                        <button
                          type="button"
                          disabled={busy || !comment.trim()}
                          onClick={submitComment}
                          className="rounded-lg bg-acc-500 px-3.5 py-1.5 text-[12px] font-medium text-ink-950 disabled:opacity-40"
                        >
                          发表评论
                        </button>
                      </div>
                    </div>
                  </div>}
                </section>

                {/* Collapsed technical */}
                <details className="theme-surface mt-8 rounded-xl ring-1">
                  <summary className="cursor-pointer px-4 py-3 font-mono text-[11px] text-zinc-500 hover:text-zinc-300">
                    技术细节 · 验证运行 ({detail.verification_jobs.length}) · 原始 JSON · 语义事件 (
                    {detail.source_events.length})
                  </summary>
                  <div className="theme-divider space-y-4 border-t px-4 py-4">
                    {(detail.last_research_run || f.priority_model || f.priority_prompt_revision || f.dedupe_reason || (detail.cluster_members?.some((m) => m.dedupe_reason))) && (
                      <div>
                        <div className="mb-2 font-mono text-[10px] uppercase tracking-[.14em] text-zinc-600">
                          研究与去重元数据
                        </div>
                        <div className="theme-input-surface space-y-1.5 rounded-lg border p-3 font-mono text-[11px] text-zinc-400">
                          <div>模型：{detail.last_research_run?.model ?? f.priority_model ?? "—"}</div>
                          <div>Prompt：{detail.last_research_run?.prompt_revision ?? f.priority_prompt_revision ?? "—"}</div>
                          {f.dedupe_reason && <div className="break-words">判定说明：{f.dedupe_reason}</div>}
                          {(detail.cluster_members ?? []).filter((m) => m.dedupe_reason && m.dedupe_reason !== f.dedupe_reason).map((m) => (
                            <div key={m.finding_id} className="break-words">{m.finding_id.slice(0, 8)}：{m.dedupe_reason}</div>
                          ))}
                        </div>
                      </div>
                    )}
                    <div>
                      <div className="mb-2 font-mono text-[10px] uppercase tracking-[.14em] text-zinc-600">
                        验证运行
                      </div>
                      {detail.verification_jobs.length ? (
                        <div className="space-y-2">
                          {detail.verification_jobs.map((job) => (
                            <div
                              key={job.id}
                              className="theme-input-surface flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2"
                            >
                              <StatusBadge status={job.status} />
                              <span className="font-mono text-[11px] text-zinc-400">{job.type}</span>
                              <span className="ml-auto font-mono text-[10px] text-zinc-600">
                                {formatTime(job.started_at ?? job.created_at)}
                              </span>
                              {job.error && (
                                <MarkdownView markdown={job.error} scrollable={false} className="w-full text-red-300" />
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[12px] text-zinc-600">尚未派生验证运行。</p>
                      )}
                    </div>
                    <div>
                      <div className="mb-2 font-mono text-[10px] uppercase tracking-[.14em] text-zinc-600">
                        原始 Finding JSON
                      </div>
                      <pre className="theme-input-surface max-h-64 overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-5 text-zinc-500">
                        {JSON.stringify(f.raw_json, null, 2)}
                      </pre>
                    </div>
                    <div>
                      <div className="mb-2 font-mono text-[10px] uppercase tracking-[.14em] text-zinc-600">
                        来源语义事件
                      </div>
                      <pre className="theme-input-surface max-h-64 overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-5 text-zinc-500">
                        {detail.source_events.length
                          ? detail.source_events.map((event) => JSON.stringify(event)).join("\n")
                          : "无"}
                      </pre>
                    </div>
                  </div>
                </details>
              </div>

              {/* ── Sidebar: like GH issue meta ── */}
              <aside className="min-w-0 px-5 py-5 sm:px-6 lg:px-4">
                <SidebarField label="状态">
                  {canWrite ? <FindingDispositionEditor key={f.id} finding={f} busy={busy}
                    note={note} onNoteChange={note => updateDraft({ note })}
                    picker={currentDraft?.picker} onPickerChange={picker => updateDraft({ picker })}
                    onChange={setDisposition} onReadDenied={onReadDenied} />
                    : <StatusBadge status={f.disposition ?? "open"} />}
                  {/* #1264：只有 confirmed_vuln 才是「人工确认」，其余处置只是最近一次人工处置；
                      技术验证照旧由 Verify 记录，两者不互相改写。 */}
                  {f.disposition_by && (
                    <div className="mt-2 space-y-1 text-[11px] leading-4 text-zinc-500">
                      <p>
                        {f.disposition === "confirmed_vuln" ? "人工确认：" : "最近人工处置："}
                        {f.disposition_by}
                        {f.disposition_at ? ` 于 ${formatTime(f.disposition_at)}` : ""}
                      </p>
                      {f.disposition === "confirmed_vuln" && (
                        <p>关联证据 {f.evidence_refs_json?.length ?? 0} 条</p>
                      )}
                      {f.disposition_note && (
                        <p className="whitespace-pre-wrap text-zinc-600">{f.disposition_note}</p>
                      )}
                    </div>
                  )}
                  <FindingDispositionHistory history={detail?.disposition_history} projectId={f.project_id} />
                </SidebarField>

                <SidebarField label="技术验证">
                  <StatusBadge status={f.verify_status} label={FINDING_VERIFY_LABELS[f.verify_status]} />
                  {canWrite && <FindingVerificationClose findingId={findingId} control={detail.verification_control} onChanged={reload}
                    draft={currentDraft?.verification} onDraftChange={updateVerification} />}
                  {f.verify_status !== "confirmed" && f.verify_status !== "needs_human" && f.verify_status !== "refuted" && f.verify_status !== "inconclusive" && (
                    <div className="mt-3 space-y-2">
                      <textarea
                        value={verifyReason}
                        onChange={(e) => updateDraft({ verifyReason: e.target.value })}
                        placeholder="强制验证 / 人工收口原因（可选）"
                        rows={2}
                        maxLength={2000}
                        className="theme-input-surface w-full rounded-lg border px-2.5 py-1.5 text-[12px] outline-none focus:border-acc-500"
                      />
                      <button
                        type="button"
                        disabled={busy || verificationAction !== null}
                        onClick={() => void forceVerify()}
                        title="立即创建新的 Scheduler Verify 轮次"
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-acc-500 px-3 py-2 text-[12px] font-medium text-ink-950 disabled:opacity-40"
                      >
                        <ArrowsClockwise size={14} />
                        {verificationAction === "verify" ? "创建中…" : "强制验证"}
                      </button>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={busy || verificationAction !== null}
                          onClick={() => void dispatchEvidenceJob("review")}
                          title="派发与当前 Finding 结构化绑定的独立复核 Job"
                          className="theme-surface inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[11px] text-zinc-300 ring-1 disabled:opacity-40"
                        >
                          <TreeStructure size={13} />
                          {verificationAction === "review" ? "派发中…" : "派发独立复核"}
                        </button>
                        <button
                          type="button"
                          disabled={busy || verificationAction !== null}
                          onClick={() => void dispatchEvidenceJob("test")}
                          title="派发与当前 Finding 结构化绑定的运行测试 Job"
                          className="theme-surface inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[11px] text-zinc-300 ring-1 disabled:opacity-40"
                        >
                          <ArrowRight size={13} />
                          {verificationAction === "test" ? "派发中…" : "派发运行测试"}
                        </button>
                      </div>
                      {f.has_waiting_human && (
                        <button
                          type="button"
                          disabled={busy || verificationAction !== null}
                          onClick={() => void setNeedsHuman()}
                          title="将当前 Finding 收口为 needs_human"
                          className="theme-surface inline-flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12px] text-amber-300 ring-1 disabled:opacity-40"
                        >
                          <HandPalm size={14} />
                          {verificationAction === "needs_human" ? "处理中…" : "转人工并恢复 Hub"}
                        </button>
                      )}
                    </div>
                  )}
                </SidebarField>

                <SidebarField label="严重度">
                  <SeverityBadge severity={f.severity} />
                </SidebarField>

                <SidebarField label="研究排序">
                  <div className="space-y-1.5 text-[12px] leading-5 text-zinc-300">
                    <div>优先级 {f.priority_score == null ? "未排序" : Math.round(Number(f.priority_score))}</div>
                    <div className="text-[11px] text-zinc-500">
                      {f.is_canonical === false && f.canonical_finding_id
                        ? `语义重复 → ${f.canonical_finding_id.slice(0, 8)}`
                        : f.is_canonical && f.dedupe_cluster_id
                          ? "主发现"
                          : "尚未聚类"}
                    </div>
                    {f.priority_reason && <p className="text-[11px] leading-4 text-zinc-500">{f.priority_reason}</p>}
                    {detail.last_research_run?.status === "failed" && (
                      <p className="text-[11px] text-red-300">
                        研究失败：{detail.last_research_run.error || "已保留候选，未自动确认"}
                      </p>
                    )}
                  </div>
                </SidebarField>

                <SidebarField label="项目">
                  <span className="break-all text-[12px] text-zinc-300">
                    {f.project_name ?? f.project_id}
                  </span>
                </SidebarField>

                <SidebarField label="代码位置">
                  <span className="break-all font-mono text-[11px] text-zinc-400">
                    {f.location || "—"}
                  </span>
                </SidebarField>

                <SidebarField label="指纹">
                  <span className="break-all font-mono text-[11px] text-zinc-500">{f.fingerprint}</span>
                </SidebarField>

                <SidebarField label="来源运行">
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] text-zinc-400">{f.source_job_type}</span>
                      <StatusBadge status={f.source_job_status} compact />
                    </div>
                    {f.canvas_id && (
                      <Link
                        to={`/projects/${f.project_id}/tasks/${f.canvas_id}?tab=jobs&job=${f.job_id}`}
                        className="inline-flex items-center gap-1 text-[12px] text-acc-300 hover:underline"
                      >
                        查看来源执行 <ArrowSquareOut size={12} />
                      </Link>
                    )}
                  </div>
                </SidebarField>

                <SidebarField label="关联链接">
                  <div className="space-y-2">
                    {links.length === 0 && (
                      <p className="text-[11px] text-zinc-600">无关联 issue / PR / 工单</p>
                    )}
                    {links.map((l) => (
                      <div
                        key={l.id}
                        className="theme-surface group flex items-start gap-1.5 rounded-lg px-2 py-1.5 ring-1"
                      >
                        <LinkIcon size={12} className="mt-0.5 shrink-0 text-zinc-600" />
                        <div className="min-w-0 flex-1">
                          <a
                            href={l.url}
                            target="_blank"
                            rel="noreferrer"
                            className="block truncate text-[12px] text-acc-300 hover:underline"
                            title={l.url}
                          >
                            {l.title || l.url}
                          </a>
                          <div className="font-mono text-[9px] text-zinc-600">
                            {LINK_TYPE_LABEL[l.link_type] ?? l.link_type}
                            {l.created_by ? ` · ${l.created_by}` : ""}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          className="shrink-0 rounded p-0.5 text-zinc-700 opacity-0 hover:text-red-300 group-hover:opacity-100"
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await api.deleteFindingLink(findingId, l.id);
                              await reload();
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <Trash size={11} />
                        </button>
                      </div>
                    ))}
                    {!link.open ? (
                      <button
                        type="button"
                        onClick={() => updateDraft({ link: { ...link, open: true } })}
                        className="text-[12px] text-zinc-500 hover:text-zinc-300"
                      >
                        + 添加链接
                      </button>
                    ) : (
                      <div className="theme-input-surface space-y-1.5 rounded-lg border p-2">
                        <input
                          value={link.url}
                          onChange={e => updateDraft({ link: { ...link, url: e.target.value } })}
                          placeholder="https://…"
                          className="theme-input-surface w-full rounded-md border px-2 py-1.5 font-mono text-[11px] outline-none focus:border-acc-500"
                        />
                        <input
                          value={link.title}
                          onChange={e => updateDraft({ link: { ...link, title: e.target.value } })}
                          placeholder="标题（可选）"
                          className="theme-input-surface w-full rounded-md border px-2 py-1.5 text-[11px] outline-none focus:border-acc-500"
                        />
                        <SearchableSelect
                          value={link.type}
                          onChange={type => updateDraft({ link: { ...link, type } })}
                          options={LINK_TYPES}
                          placeholder="选择链接类型…"
                          ariaLabel="链接类型"
                          className="w-full"
                          clearable={false}
                        />
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            disabled={busy || !link.url.trim()}
                            onClick={submitLink}
                            className="rounded-md bg-acc-500 px-2.5 py-1 text-[11px] font-medium text-ink-950 disabled:opacity-40"
                          >
                            添加
                          </button>
                          <button
                            type="button"
                            onClick={() => updateDraft({ link: { ...link, open: false } })}
                            className="rounded-md px-2.5 py-1 text-[11px] text-zinc-500 hover:text-zinc-300"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </SidebarField>
              </aside>
            </div>
          </div>
        )}
  </>;
}

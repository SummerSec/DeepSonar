import { ArrowSquareOut, Briefcase, FileText, Link as LinkIcon, Prohibit, SealCheck, Warning, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type FactDetail } from "./api";
import { factHumanActions, type HumanFactVerificationStatus } from "./fact-verification";
import { VERIFICATION_META } from "./semantics";
import { FactUsagePanel } from "./FactUsagePanel";
import { ControlCheckDiagnosisPanel } from "./ControlCheckDiagnosisPanel";
import { MarkdownView } from "./MarkdownView";
import { SeverityBadge, StatusBadge, formatTime } from "./ui";
import { ActionButton, MotionDrawerShell } from "./components/interactions/ActionPrimitives";
import { useConfirmDialog } from "./components/ConfirmDialog";

function shortId(id: string): string {
  return id.slice(0, 8);
}

function EvidenceDatum({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="min-w-0">
      <div className="font-mono text-[9px] uppercase text-zinc-600">{label}</div>
      <div className="mt-1 break-all font-mono text-[11px] leading-5 text-zinc-300">{value || "—"}</div>
    </div>
  );
}

export function FactDetailPanel({
  canvasId,
  factId,
  onClose,
  onOpenFinding,
  onOpenJob,
}: {
  canvasId: string;
  factId: string;
  onClose: () => void;
  onOpenFinding: (findingId: string) => void;
  onOpenJob: (jobId: string) => void;
}) {
  const confirm = useConfirmDialog();
  const [detail, setDetail] = useState<FactDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [verificationAction, setVerificationAction] = useState<HumanFactVerificationStatus | null>(null);
  const [notFound, setNotFound] = useState(false);
  const loadSeqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++loadSeqRef.current;
    setError(null);
    setActionError(null);
    setNotFound(false);
    try {
      const next = await api.fact(canvasId, factId, controller.signal);
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setDetail(next);
    } catch (cause) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (/-> 404(?:\D|$)/.test(message)) setNotFound(true);
      else setError(message);
      setDetail(null);
    }
  }, [canvasId, factId]);

  useEffect(() => {
    setDetail(null);
    void load();
    return () => {
      loadSeqRef.current += 1;
      controllerRef.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const fact = detail?.fact;
  const finding = detail?.finding ?? null;
  const job = detail?.job ?? null;
  const humanActions = fact ? factHumanActions(fact.verification_status) : [];

  const resolveFact = async (status: HumanFactVerificationStatus) => {
    const copy = {
      verified: {
        title: "确认该事实？",
        description: "确认后该 Fact 成为 verified 证据；数量口径可进入报告门禁。此操作不会把关联 Finding 标为 confirmed。",
        confirmLabel: "确认事实",
        tone: undefined as "danger" | undefined,
      },
      rejected: {
        title: "排除该事实？",
        description: "排除后该 Fact 不再参与报告数量门禁；此操作不会改写关联 Finding 的技术验证状态。",
        confirmLabel: "排除事实",
        tone: "danger" as const,
      },
      needs_human: {
        title: "标记为待人工？",
        description: "Fact 进入 needs_human，等待再次确认或排除。不会改写 Finding verify_status。",
        confirmLabel: "标记待人工",
        tone: undefined as "danger" | undefined,
      },
    }[status];
    if (!await confirm(copy)) return;
    setVerificationAction(status);
    setActionError(null);
    try {
      await api.setFactVerification(canvasId, factId, status);
      await load();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setVerificationAction(null);
    }
  };

  const drawer = (
    <MotionDrawerShell aria-label="Fact 详情" maxWidthClass="sm:max-w-[760px]" onClose={onClose}>
        <header className="theme-drawer-header theme-divider shrink-0 border-b px-4 py-4 sm:px-6">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-500">
                <span>Fact</span>
                <span className="text-zinc-400">#{shortId(factId)}</span>
                {fact && <StatusBadge status={fact.verification_status} label={VERIFICATION_META[fact.verification_status]?.label} live={false} />}
              </div>
              <h1 className="mt-2 break-words text-[19px] font-semibold leading-7 text-zinc-50">
                {fact?.title ?? (notFound ? "Fact 不存在" : "加载中…")}
              </h1>
              {fact && (
                <p className="mt-1 break-all font-mono text-[10px] text-zinc-600">
                  创建于 {formatTime(fact.created_at)} · 更新于 {formatTime(fact.updated_at)}
                </p>
              )}
              {humanActions.length > 0 && (
                <div id="fact-trust-actions" className="mt-3 flex flex-wrap gap-2">
                  {humanActions.includes("verified") && (
                    <ActionButton
                      variant="success"
                      size="sm"
                      busy={verificationAction === "verified"}
                      busyLabel="处理中…"
                      disabled={verificationAction !== null}
                      onClick={() => void resolveFact("verified")}
                      icon={<SealCheck size={13} />}
                    >
                      确认事实
                    </ActionButton>
                  )}
                  {humanActions.includes("needs_human") && (
                    <ActionButton
                      variant="warn"
                      size="sm"
                      busy={verificationAction === "needs_human"}
                      busyLabel="处理中…"
                      disabled={verificationAction !== null}
                      onClick={() => void resolveFact("needs_human")}
                      icon={<Warning size={13} />}
                    >
                      标记待人工
                    </ActionButton>
                  )}
                  {humanActions.includes("rejected") && (
                    <ActionButton
                      variant="danger"
                      size="sm"
                      busy={verificationAction === "rejected"}
                      busyLabel="处理中…"
                      disabled={verificationAction !== null}
                      onClick={() => void resolveFact("rejected")}
                      icon={<Prohibit size={13} />}
                    >
                      排除事实
                    </ActionButton>
                  )}
                </div>
              )}
              {actionError && <p className="mt-3 break-words text-[12px] text-red-300">操作失败：{actionError}</p>}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="theme-surface flex size-9 shrink-0 items-center justify-center rounded-full text-zinc-500 ring-1 hover:opacity-90"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {!fact && !notFound && !error && (
          <div className="flex flex-1 items-center justify-center p-8 font-mono text-sm text-zinc-600">
            正在读取 Fact…
          </div>
        )}

        {(notFound || error) && (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
            <p className="max-w-lg break-words text-sm text-red-300">
              {notFound ? "Fact 不存在或已从当前画布删除。" : `Fact 加载失败：${error}`}
            </p>
            {!notFound && (
              <button type="button" onClick={() => void load()} className="rounded-md bg-white/[.06] px-3 py-1.5 text-[12px] text-zinc-300 ring-1 ring-white/[.1]">
                重新加载
              </button>
            )}
          </div>
        )}

        {fact && detail && (
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
            <FactUsagePanel usage={fact.usage} findingId={finding?.id} jobId={job?.id} onOpenFinding={onOpenFinding} onOpenJob={onOpenJob} />
            <section aria-labelledby="fact-detail-heading">
              <div className="flex items-center gap-2">
                <FileText size={15} className="text-acc-400" />
                <h2 id="fact-detail-heading" className="text-[14px] font-medium text-zinc-200">详情</h2>
              </div>
              <div className="theme-surface mt-3 min-w-0 rounded-lg px-4 py-4 ring-1">
                {fact.description ? (
                  <MarkdownView markdown={fact.description} scrollable={false} />
                ) : (
                  <p className="text-[12px] text-zinc-600">无描述内容。</p>
                )}
              </div>
            </section>

            <section className="theme-divider mt-6 border-t pt-5" aria-labelledby="fact-evidence-heading">
              <div className="flex items-center gap-2">
                <LinkIcon size={15} className="text-acc-400" />
                <h2 id="fact-evidence-heading" className="text-[14px] font-medium text-zinc-200">结构化证据</h2>
              </div>
              {fact.verification ? (
                <div className="mt-3 grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
                  <EvidenceDatum label="证据类型" value={fact.verification.evidence_kind} />
                  <EvidenceDatum label="结论" value={fact.verification.outcome} />
                  <EvidenceDatum label="关联 Finding" value={fact.verification.finding_id} />
                  <EvidenceDatum label="主题版本" value={fact.verification.subject_revision} />
                </div>
              ) : (
                <p className="mt-3 text-[12px] text-zinc-600">该 Fact 没有结构化验证证据。</p>
              )}

              <div className="mt-4 grid gap-2 sm:grid-cols-2">
                {finding && (
                  <button
                    type="button"
                    onClick={() => onOpenFinding(finding.id)}
                    className="theme-surface flex min-w-0 items-center gap-3 rounded-lg px-3 py-3 text-left ring-1 hover:opacity-90"
                  >
                    <ArrowSquareOut size={15} className="shrink-0 text-acc-400" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] text-zinc-200">{finding.title}</span>
                      <span className="mt-1 flex items-center gap-2"><SeverityBadge severity={finding.severity} /><StatusBadge status={finding.verify_status} /></span>
                    </span>
                  </button>
                )}
                {job && (
                  <button
                    type="button"
                    onClick={() => onOpenJob(job.id)}
                    className="theme-surface flex min-w-0 items-center gap-3 rounded-lg px-3 py-3 text-left ring-1 hover:opacity-90"
                  >
                    <Briefcase size={15} className="shrink-0 text-acc-400" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[11px] text-zinc-300">{job.type} · {shortId(job.id)}</span>
                      <span className="mt-1 block"><StatusBadge status={job.status} /></span>
                    </span>
                  </button>
                )}
              </div>
            </section>

            <ControlCheckDiagnosisPanel diagnosis={detail.control_check_diagnosis} />

            <section className="theme-divider mt-6 border-t pt-5" aria-labelledby="fact-trace-heading">
              <h2 id="fact-trace-heading" className="text-[14px] font-medium text-zinc-200">证据链路</h2>
              {detail.trace.nodes.length > 0 ? (
                <div className="mt-3 space-y-2">
                  {detail.trace.nodes.map((node) => (
                    <div key={node.id} className="theme-surface min-w-0 rounded-lg px-3 py-2.5 ring-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono text-[10px] uppercase text-zinc-500">{node.node_type}</span>
                        {node.node_type === "fact" ? (() => {
                          const rawFactStatus = node.verification_status ?? node.status ?? "unverified";
                          const factStatus = Object.hasOwn(VERIFICATION_META, rawFactStatus) ? rawFactStatus : "unverified";
                          return (
                            <StatusBadge
                              status={factStatus}
                              label={VERIFICATION_META[factStatus].label}
                              live={false}
                            />
                          );
                        })() : (
                          node.status && <StatusBadge status={node.status} />
                        )}
                        <span className="min-w-0 flex-1 break-words text-[12px] text-zinc-300">{node.title}</span>
                        {node.job_id && (
                          <button type="button" onClick={() => onOpenJob(node.job_id as string)} className="font-mono text-[10px] text-acc-400 hover:text-acc-300">
                            查看 Job
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  <p className="break-words font-mono text-[10px] leading-5 text-zinc-600">
                    {detail.trace.edges.length} 条结构化边
                  </p>
                </div>
              ) : (
                <p className="mt-3 text-[12px] text-zinc-600">当前没有可展示的结构化证据链路。</p>
              )}
            </section>
          </div>
        )}
    </MotionDrawerShell>
  );
  return typeof document !== "undefined" ? createPortal(drawer, document.body) : drawer;
}

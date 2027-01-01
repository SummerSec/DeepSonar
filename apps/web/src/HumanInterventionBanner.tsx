import { useState } from "react";
import { validateHumanOpenUIFormSource } from "@deepsonar/shared-types";
import { CaretDown, CaretRight, Eye, EyeSlash, HandPalm, PaperPlaneTilt, Prohibit } from "@phosphor-icons/react";
import { ActionButton, SemanticChip, SmoothCollapse } from "./components/interactions/ActionPrimitives";
import { UndoBar } from "./components/interactions/UndoBar";
import { OpenUIHumanFormRenderer } from "./components/openui-human/OpenUIHumanFormRenderer";
import type { HumanInterventionItem, HumanInterventionPrefs } from "./human-messages";
import {
  canIgnoreHumanIntervention,
  type HumanMessageJobRef,
  countVisiblePendingHumanInterventions,
  humanInterventionKindLabel,
  humanInterventionSubjectKind,
  toggleExpandedId,
  visibleHumanInterventions,
} from "./human-messages";
import { HumanRequestDetails } from "./HumanRequestDetails";

export function HumanInterventionBanner({
  items,
  jobs = [],
  undisplayedPendingCount = 0,
  prefs,
  ignoreBusyId,
  onPrefsChange,
  onReply,
  onIgnore,
  onOpenFinding,
  onOpenJob,
  onRetryDetail,
}: {
  items: readonly HumanInterventionItem[];
  jobs?: readonly HumanMessageJobRef[];
  undisplayedPendingCount?: number;
  prefs: HumanInterventionPrefs;
  ignoreBusyId?: string | null;
  onPrefsChange: (prefs: HumanInterventionPrefs) => void;
  onReply: (item: HumanInterventionItem) => void;
  onIgnore: (item: HumanInterventionItem) => void;
  onOpenFinding: (findingId: string) => void;
  onOpenJob: (jobId: string) => void;
  onRetryDetail?: (item: HumanInterventionItem) => void;
}) {
  const replied = new Set(prefs.repliedIds);
  const hidden = new Set(prefs.hiddenIds);
  const pendingCount = countVisiblePendingHumanInterventions(items, prefs.repliedIds, prefs.hiddenIds);
  const visible = visibleHumanInterventions(items, prefs.hideProcessed, prefs.repliedIds, prefs.hiddenIds);
  const hiddenCount = items.length - visible.length;
  // 只有历史、没有待处理项时不该继续占用一条端到端琥珀横幅抢注意力：降级为一行轻量状态。
  const needsAttention = pendingCount > 0 || undisplayedPendingCount > 0;
  // 0 待处理时只是「默认收起」，不是「禁止展开」：历史请求的详情与 Finding/Job
  // 链接仍必须可达；有待处理项时继续尊重用户的 bannerCollapsed 偏好。
  const [historyOpen, setHistoryOpen] = useState(false);
  const [undoPrefs, setUndoPrefs] = useState<{ prev: HumanInterventionPrefs; label: string } | null>(null);
  const collapsed = needsAttention ? prefs.bannerCollapsed : !historyOpen;
  const toggleCollapsed = () => {
    if (needsAttention) {
      onPrefsChange({ ...prefs, bannerCollapsed: !prefs.bannerCollapsed });
      return;
    }
    // 历史降噪模式的展开就是「看历史」：把被隐藏的历史一并显示出来。
    if (!historyOpen && prefs.hideProcessed) onPrefsChange({ ...prefs, hideProcessed: false });
    setHistoryOpen((value) => !value);
  };

  if (items.length === 0) return null;

  return (
    <section
      className={`openui-human-banner relative z-20 mx-3 mb-2 rounded-2xl border px-3 sm:px-4 ${
        needsAttention ? "is-attention py-2" : "py-1.5"
      }`}
      aria-label="人工介入"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-2 text-left"
          aria-expanded={!collapsed}
          onClick={toggleCollapsed}
        >
          {collapsed
            ? <CaretRight size={12} className={needsAttention ? "text-[var(--badge-warn)]" : "text-[var(--text-muted)]"} />
            : <CaretDown size={12} className={needsAttention ? "text-[var(--badge-warn)]" : "text-[var(--text-muted)]"} />}
          <HandPalm size={14} className={needsAttention ? "text-[var(--badge-warn)]" : "text-zinc-500"} />
          <h2 className={`text-[12px] font-semibold ${needsAttention ? "text-[var(--text-strong)]" : "text-zinc-500"}`}>人工介入</h2>
        </button>
        <SemanticChip
          tone={needsAttention ? "warn" : "neutral"}
          dot={needsAttention}
          live={needsAttention}
          compact
          value={`${pendingCount} 条待处理`}
        />
        {(undisplayedPendingCount > 0 || hiddenCount > 0 || items.length > pendingCount) && (
          <span className="font-mono text-[10px] text-zinc-500">
            {undisplayedPendingCount > 0
              ? `另有 ${undisplayedPendingCount} 条待处理未展示`
              : hiddenCount > 0
                ? `已隐藏 ${hiddenCount} 条历史`
                : `共 ${items.length} 条`}
          </span>
        )}
        <ActionButton
          variant="ghost"
          size="xs"
          className="ml-auto font-mono"
          aria-pressed={prefs.hideProcessed}
          onClick={() => onPrefsChange({ ...prefs, hideProcessed: !prefs.hideProcessed })}
        >
          {prefs.hideProcessed ? "显示历史" : "隐藏已处理"}
        </ActionButton>
      </div>
      <SmoothCollapse open={!collapsed}>
        <div className="mt-2.5 flex gap-2.5 overflow-x-auto pb-1">
          {visible.length === 0 ? (
            <p className="px-1 py-2 font-mono text-[11px] text-zinc-500">介入项已隐藏，可显示历史恢复查看。</p>
          ) : visible.map((item) => {
            const expanded = prefs.expandedIds.includes(item.node.id);
            const hasReplied = replied.has(item.node.id);
            const isHidden = hidden.has(item.node.id);
            const canReply = item.detailStatus === "loaded" && item.detailVersionMatches === true;
            const hasValidForm = Boolean(item.openuiForm && validateHumanOpenUIFormSource(item.openuiForm).ok);
            const isSingleVisible = visible.length === 1;
            return (
              <div
                key={item.node.id}
                className={`openui-human-card flex flex-1 flex-col gap-2.5 rounded-xl border ${
                  isSingleVisible
                    ? "min-w-0 w-full max-w-[960px] px-4 py-3"
                    : "min-w-[300px] sm:min-w-[380px] max-w-[600px] px-3.5 py-2.5"
                } ${item.pending ? "border-l-[3px] border-l-[var(--badge-warn)]" : ""}`}
              >
                <div className="min-w-0">
                  <button
                    type="button"
                    className="flex w-full items-start gap-1.5 text-left"
                    aria-expanded={expanded}
                    onClick={() => onPrefsChange({ ...prefs, expandedIds: toggleExpandedId(prefs.expandedIds, item.node.id) })}
                  >
                    {expanded ? <CaretDown size={12} className="mt-0.5 shrink-0 text-zinc-500" /> : <CaretRight size={12} className="mt-0.5 shrink-0 text-zinc-500" />}
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12px] font-medium text-[var(--text-strong)]">{humanInterventionKindLabel(item.node)} · 查看请求</span>
                        {hasValidForm && <SemanticChip tone="neutral" compact value="结构化表单" />}
                        {hasReplied && <SemanticChip tone="running" compact value="已发送消息" />}
                        {!item.pending && !hasReplied && (
                          <SemanticChip tone="neutral" compact value={item.node.status === "ignored" ? "已忽略" : "已处理"} />
                        )}
                      </span>
                      {item.detailStatus === "loading" && <span className="mt-1 block text-[10px] text-zinc-500">正在读取完整请求内容…</span>}
                      {item.detailStatus === "loaded" && item.detailVersionMatches === false && <span className="mt-1 block text-[10px] text-[var(--badge-warn)]">请求已更新，正在等画布同步最新状态。</span>}
                    </span>
                  </button>
                  {item.detailStatus === "error" && (
                    <p role="alert" className="mt-1.5 text-[11px] text-[var(--badge-warn)]">
                      完整请求读取失败；当前仅显示 500 字摘要。{" "}
                      <button type="button" className="underline underline-offset-2" onClick={() => onRetryDetail?.(item)}>重试</button>
                    </p>
                  )}
                  <SmoothCollapse open={expanded}>
                    <div className="mt-2 max-h-[min(56vh,520px)] space-y-3 overflow-y-auto pr-1">
                      {hasValidForm && item.openuiForm ? (
                        <>
                          <OpenUIHumanFormRenderer source={item.openuiForm} readOnly />
                          <HumanRequestDetails
                            reason={item.reason}
                            guidance={item.guidance ?? null}
                            guidanceStatus={item.guidanceStatus ?? "loading"}
                            detailStatus={item.detailStatus ?? "loading"}
                            detailVersionMatches={item.detailVersionMatches === true}
                            detailError={item.detailError}
                            subjectKind={humanInterventionSubjectKind(item.node)}
                            defaultOpen={false}
                            onRetry={() => onRetryDetail?.(item)}
                          />
                        </>
                      ) : (
                        <HumanRequestDetails
                          reason={item.reason}
                          guidance={item.guidance ?? null}
                          guidanceStatus={item.guidanceStatus ?? "loading"}
                          detailStatus={item.detailStatus ?? "loading"}
                          detailVersionMatches={item.detailVersionMatches === true}
                          detailError={item.detailError}
                          subjectKind={humanInterventionSubjectKind(item.node)}
                          defaultOpen={true}
                          onRetry={() => onRetryDetail?.(item)}
                        />
                      )}
                    </div>
                  </SmoothCollapse>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--line)] pt-2">
                  {item.pending && item.jobId && (
                    <ActionButton
                      variant="warn"
                      size="xs"
                      disabled={!canReply}
                      onClick={() => onReply(item)}
                      icon={<PaperPlaneTilt size={12} />}
                    >
                      {canReply ? "回复" : "读取完整内容后回复"}
                    </ActionButton>
                  )}
                  {item.pending && canIgnoreHumanIntervention(item.node, jobs) && (
                    <ActionButton
                      variant="secondary"
                      disabled={ignoreBusyId != null}
                      size="xs"
                      busy={ignoreBusyId === item.node.id}
                      busyLabel="忽略中…"
                      onClick={() => onIgnore(item)}
                      icon={<Prohibit size={12} />}
                    >
                      忽略
                    </ActionButton>
                  )}
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const nextPrefs: HumanInterventionPrefs = {
                        ...prefs,
                        hideProcessed: isHidden ? prefs.hideProcessed : true,
                        hiddenIds: isHidden
                          ? prefs.hiddenIds.filter((id) => id !== item.node.id)
                          : [...new Set([...prefs.hiddenIds, item.node.id])].slice(-100),
                      };
                      if (!isHidden) setUndoPrefs({ prev: prefs, label: "已隐藏该条介入记录" });
                      onPrefsChange(nextPrefs);
                    }}
                    icon={isHidden ? <Eye size={12} /> : <EyeSlash size={12} />}
                  >
                    {isHidden ? "取消隐藏" : "隐藏"}
                  </ActionButton>
                  <div className="ml-auto flex items-center gap-1">
                    {item.findingId && (
                      <ActionButton variant="ghost" size="xs" className="font-mono text-[var(--accent)]" onClick={() => onOpenFinding(item.findingId!)}>
                        Finding
                      </ActionButton>
                    )}
                    {item.jobId && (
                      <ActionButton variant="ghost" size="xs" className="font-mono text-[var(--accent)]" onClick={() => onOpenJob(item.jobId!)}>
                        Job
                      </ActionButton>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SmoothCollapse>
      <UndoBar
        open={undoPrefs !== null}
        message={undoPrefs?.label ?? ""}
        onUndo={() => {
          if (undoPrefs) onPrefsChange(undoPrefs.prev);
        }}
        onDismiss={() => setUndoPrefs(null)}
      />
    </section>
  );
}

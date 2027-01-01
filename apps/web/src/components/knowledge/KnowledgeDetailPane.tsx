import { SkillBundleEditor } from "./SkillBundleEditor";
import {
  Archive,
  ArrowLeft,
  ChevronRight,
  History,
  Pencil,
  RotateCcw,
  Tag,
  TriangleAlert,
} from "kubai-icons-react";
import { useEffect, useState } from "react";
import { SearchableSelect } from "../../SearchableSelect";
import { KnowledgeEditForm } from "./KnowledgeForms";
import { KnowledgeHumanReviewBar, KnowledgeHumanReviewDisclosure } from "./KnowledgeHumanReviewPanel";
import { KnowledgeVersionContent } from "./KnowledgeVersionContent";
import type { HumanReviewsState } from "./useKnowledgeHumanReviews";
import type { EditDraft } from "../../pages/useProjectKnowledgeMaintenance";
import {
  eligibilityHint,
  feedbackLine,
  feedbackOutcomeLabel,
  formatKnowledgeKeywords,
  knowledgeKindLabel,
  knowledgeStatusLabel,
  knowledgeStatusToneClass,
  proposalActionLabel,
  proposalStateLabel,
  retiredSummary,
  usageLine,
} from "../../project-knowledge-card.js";
import type {
  KnowledgeDetail,
  KnowledgeFeedbackCounts,
  KnowledgeFeedbackItem,
  KnowledgeFeedbackOutcome,
  KnowledgeGrant,
  KnowledgeHumanVote,
  KnowledgeUsage,
  KnowledgeVersion,
  KnowledgeVersionDetail,
} from "../../ProjectKnowledgeApi";

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const FEEDBACK_OUTCOME_FILTERS: ReadonlyArray<{ value: KnowledgeFeedbackOutcome | ""; label: string }> = [
  { value: "", label: "全部" },
  { value: "success", label: "有用" },
  { value: "inapplicable", label: "不适用" },
  { value: "failure", label: "无用" },
  { value: "unrated", label: "未评价" },
];

export interface VersionFeedbackState {
  versionId: string;
  status: "loading" | "ready" | "error";
  counts: KnowledgeFeedbackCounts | null;
  items: KnowledgeFeedbackItem[];
  nextOffset: number | null;
}

export interface KnowledgeDetailPaneProps {
  scope: "project" | "global";
  projectName?: string | null;
  detail: KnowledgeDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  versions: readonly KnowledgeVersion[];
  nextVersionOffset: number | null;
  versionId: string | null;
  version: KnowledgeVersionDetail | null;
  selectedVersionUsage: KnowledgeUsage | null;
  feedbackState: VersionFeedbackState | null;
  feedbackOutcome: KnowledgeFeedbackOutcome | "";
  onChangeFeedbackOutcome: (outcome: KnowledgeFeedbackOutcome | "") => void;
  onLoadMoreFeedback: () => void;
  humanReviewsState: HumanReviewsState;
  onToggleHumanVote: (vote: KnowledgeHumanVote) => void;
  onSaveHumanReview: (vote: KnowledgeHumanVote, comment: string | null) => Promise<boolean | undefined>;
  onRetractHumanReview: () => void;
  onLoadMoreHumanReviews: () => void;
  grants: readonly KnowledgeGrant[];
  granteeOptions: ReadonlyArray<{ value: string; label: string; hint?: string }>;
  canWrite: boolean;
  editDraft: EditDraft | null;
  editActive: boolean;
  editBusy: boolean;
  editNotice: string | null;
  editError: string | null;
  createError: string | null;
  createOpen: boolean;
  canUndoCurrent: boolean;
  undoBusy: boolean;
  itemActionNotice: string | null;
  itemActionError: string | null;
  actionBusy: boolean;
  actionError: string | null;
  onCloseItem: () => void;
  onRetry: () => void;
  onSelectVersion: (id: string) => void;
  onLoadMoreVersions: () => void;
  onOpenEdit: (draft: EditDraft) => void;
  onChangeEditDraft: (draft: EditDraft | null) => void;
  onSubmitEdit: () => void;
  onArchive: (itemId: string, title: string) => void;
  onRestore: (itemId: string, projectId?: string) => void;
  onGrant: (granteeProjectId: string) => void;
  onRevokeGrant: (grantId: string) => void;
  onRevokeVersion: (reason: string) => void;
}

function versionAuthor(value: KnowledgeVersion): string {
  if (value.created_by_type !== "human") return "Job";
  const name = value.created_by && !UUID_LIKE.test(value.created_by) ? value.created_by : null;
  return name ? `人工维护 ${name}` : "人工维护";
}

function formatDateTime(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString("zh-CN") : "—";
}

function shortRef(value: string | null | undefined): string {
  return value ? `${value.slice(0, 8)}…` : "—";
}

function feedbackText(state: VersionFeedbackState | null): string {
  if (state?.status === "loading") return "评价加载中";
  if (state?.status === "error") return "评价暂时无法读取";
  return feedbackLine(state?.counts ?? null);
}

function statSegmentTone(segment: string): "is-info" | "is-ok" | "is-warn" | "is-danger" | "is-muted" {
  const numMatch = /\d+/.exec(segment);
  const count = numMatch ? Number(numMatch[0]) : null;
  if (segment.includes("暂不可用") || segment.includes("无法读取")) return "is-warn";
  if (segment.startsWith("有用")) return count && count > 0 ? "is-ok" : "is-muted";
  if (segment.startsWith("不适用")) return count && count > 0 ? "is-warn" : "is-muted";
  if (segment.startsWith("无用")) return count && count > 0 ? "is-danger" : "is-muted";
  if (segment.startsWith("确认采纳")) return count && count > 0 ? "is-ok" : "is-muted";
  if (segment.startsWith("读取") || segment.startsWith("搜索命中") || segment.startsWith("检索命中")) {
    return count && count > 0 ? "is-info" : "is-muted";
  }
  return "is-muted";
}

function splitStatSegments(usageText: string, feedbackSummary: string): string[] {
  return [usageText, feedbackSummary]
    .filter(Boolean)
    .flatMap((part) => part.split(" · "))
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function outcomeTone(outcome: string | null | undefined): "is-ok" | "is-warn" | "is-danger" | "is-muted" {
  if (outcome === "success") return "is-ok";
  if (outcome === "inapplicable") return "is-warn";
  if (outcome === "failure") return "is-danger";
  return "is-muted";
}

export function KnowledgeDetailPane({
  scope,
  projectName,
  detail,
  detailLoading,
  detailError,
  versions,
  nextVersionOffset,
  versionId,
  version,
  selectedVersionUsage,
  feedbackState,
  feedbackOutcome,
  onChangeFeedbackOutcome,
  onLoadMoreFeedback,
  humanReviewsState,
  onToggleHumanVote,
  onSaveHumanReview,
  onRetractHumanReview,
  onLoadMoreHumanReviews,
  grants,
  granteeOptions,
  canWrite,
  editDraft,
  editActive,
  editBusy,
  editNotice,
  editError,
  createError,
  createOpen,
  canUndoCurrent,
  undoBusy,
  itemActionNotice,
  itemActionError,
  actionBusy,
  actionError,
  onCloseItem,
  onRetry,
  onSelectVersion,
  onLoadMoreVersions,
  onOpenEdit,
  onChangeEditDraft,
  onSubmitEdit,
  onArchive,
  onRestore,
  onGrant,
  onRevokeGrant,
  onRevokeVersion,
}: KnowledgeDetailPaneProps) {
  const [granteeId, setGranteeId] = useState("");
  const [revokeReason, setRevokeReason] = useState("");

  useEffect(() => {
    setGranteeId("");
    setRevokeReason("");
  }, [detail?.id, versionId]);

  const retiredInfo = detail?.status === "retired"
    ? retiredSummary(detail.retirement, detail.retired_reason)
    : null;
  const riskInfo = detail?.status === "active" ? eligibilityHint(detail.eligibility) : null;
  const keywords = detail && Array.isArray(detail.keywords_json) ? detail.keywords_json : [];

  const canEditCurrent = Boolean(
    canWrite
    && detail
    && detail.status === "active"
    && version
    && version.id === detail.active_version_id
    && version.candidate.kind === "memory"
    && (!editActive || editDraft?.versionId !== version.id),
  );
  const viewingHistorical = Boolean(
    detail && version && detail.active_version_id && version.id !== detail.active_version_id,
  );
  const statSegments = version
    ? splitStatSegments(usageLine(selectedVersionUsage), feedbackText(feedbackState))
    : [];

  return (
    <section aria-label="知识详情" className="kb-detail-scroll">
      {detailLoading && !detail && (
        <div className="ds-surface p-6 text-sm text-[var(--muted)]">正在加载知识详情…</div>
      )}

      {detailError && (
        <div role="alert" className="ds-inline-alert justify-between">
          <span>{detailError}</span>
          <button type="button" onClick={onRetry} className="shrink-0 underline">重试</button>
        </div>
      )}

      {detail && (
        <>
          <article className="ds-surface">
            <div className="kb-detail-toolbar">
              <div className="kb-detail-toolbar-left">
                <button type="button" className="kb-btn is-compact" onClick={onCloseItem}>
                  <ArrowLeft size={14} trigger="auto" />
                  <span>返回目录</span>
                </button>
                {scope === "global" && projectName && (
                  <span className="kb-meta-chip">项目：{projectName}</span>
                )}
              </div>

              <div className="kb-detail-toolbar-right">
                {canEditCurrent && version && (
                  <button
                    type="button"
                    className="kb-btn is-compact is-accent"
                    onClick={() => onOpenEdit({
                      itemId: detail.id,
                      versionId: version.id,
                      expectedVersion: version.version,
                      title: version.item.title ?? "",
                      keywords: formatKnowledgeKeywords(detail.keywords_json),
                      initialKeywords: formatKnowledgeKeywords(detail.keywords_json),
                      content: version.candidate.content ?? "",
                    })}
                  >
                    <Pencil size={13} trigger="auto" />
                    <span>编辑正文（基于 v{version.version}）</span>
                  </button>
                )}

                {viewingHistorical && detail.active_version_id && (
                  <button
                    type="button"
                    className="kb-btn is-compact is-accent"
                    onClick={() => onSelectVersion(detail.active_version_id!)}
                  >
                    切到当前版本
                  </button>
                )}

                {canWrite && editActive && (
                  <button
                    type="button"
                    className="kb-btn is-compact"
                    onClick={() => onChangeEditDraft(null)}
                  >
                    取消编辑
                  </button>
                )}

                {canWrite && detail.status !== "retired" && detail.status !== "revoked" && !canUndoCurrent && (
                  <button
                    type="button"
                    className="kb-btn is-compact is-danger"
                    disabled={undoBusy}
                    onClick={() => onArchive(detail.id, detail.title)}
                  >
                    <Archive size={13} trigger="auto" />
                    <span>下架知识</span>
                  </button>
                )}

                {canWrite && canUndoCurrent && (
                  <button
                    type="button"
                    className="kb-btn is-compact is-accent"
                    disabled={undoBusy}
                    onClick={() => onRestore(detail.id, detail.project_id)}
                  >
                    <RotateCcw size={13} trigger="auto" />
                    <span>撤销下架</span>
                  </button>
                )}

                {canWrite && !canUndoCurrent && detail.status === "retired" && detail.retirement?.restorable !== false && (
                  <button
                    type="button"
                    className="kb-btn is-compact is-accent"
                    disabled={undoBusy}
                    onClick={() => onRestore(detail.id, detail.project_id)}
                  >
                    <RotateCcw size={13} trigger="auto" />
                    <span>恢复生效</span>
                  </button>
                )}
              </div>
            </div>

            <div className="kb-detail-head-body">
              <div className="kb-detail-title-row">
                {scope === "project" ? (
                  <h1 className="kb-detail-title">{detail.title}</h1>
                ) : (
                  <h2 className="kb-detail-title">{detail.title}</h2>
                )}
                <span className={`kb-status-chip ${knowledgeStatusToneClass(detail.status)}`}>
                  <span className="kb-status-dot" aria-hidden="true" />
                  {knowledgeStatusLabel(detail.status)}
                </span>
              </div>

              <div className="kb-detail-submeta">
                <span>{knowledgeKindLabel(detail.kind)} · 世代 {detail.generation}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-xs">{detail.logical_key}</span>
              </div>

              {keywords.length > 0 && (
                <div className="kb-tag-list" aria-label="条目标签">
                  {keywords.map((tag) => (
                    <span key={tag} className={`kb-tag ${tag.startsWith("sw:") ? "is-env" : ""}`}>
                      <Tag size={11} trigger="none" />
                      <span>{tag}</span>
                    </span>
                  ))}
                </div>
              )}

              {retiredInfo && (
                <div className="ds-inline-warn" role="status">
                  <div className="flex items-center gap-1.5 font-medium">
                    <TriangleAlert size={14} trigger="none" />
                    <span>{retiredInfo.headline}</span>
                  </div>
                  {retiredInfo.detail && <span>{retiredInfo.detail}</span>}
                </div>
              )}

              {riskInfo && (
                <div className="ds-inline-warn" role="status">
                  <div className="flex items-center gap-1.5">
                    <TriangleAlert size={14} trigger="none" />
                    <span>{riskInfo}</span>
                  </div>
                </div>
              )}

              {viewingHistorical && version && (
                <p className="ds-field-hint">
                  正在查看历史版本 v{version.version}（编辑仅基于当前生效版本）。
                </p>
              )}

              {editNotice && <p role="status" className="ds-inline-success">{editNotice}</p>}
              {editError && <p role="alert" className="ds-inline-alert">{editError}</p>}
              {itemActionNotice && <p role="status" className="ds-inline-success">{itemActionNotice}</p>}
              {itemActionError && <p role="alert" className="ds-inline-alert">{itemActionError}</p>}
              {createError && !createOpen && <p role="alert" className="ds-inline-alert">{createError}</p>}

              {canWrite && editActive && editDraft && (
                <KnowledgeEditForm
                  draft={editDraft}
                  busy={editBusy}
                  onChange={(next) => onChangeEditDraft(next)}
                  onSubmit={onSubmitEdit}
                  onCancel={() => onChangeEditDraft(null)}
                />
              )}

              {version && (
                <p className="ds-stat-strip">
                  <span>本版本：</span>
                  {statSegments.map((segment, index) => (
                    <span key={`${segment}-${index}`} className="inline-flex items-center">
                      {index > 0 && <span className="sr-only"> · </span>}
                      <span className={`ds-stat-pill ${statSegmentTone(segment)}`}>{segment}</span>
                    </span>
                  ))}
                </p>
              )}

              <KnowledgeHumanReviewBar
                itemId={detail.id}
                state={humanReviewsState}
                canWrite={canWrite}
                onToggleVote={onToggleHumanVote}
                onSaveReview={onSaveHumanReview}
                onRetractReview={onRetractHumanReview}
              />
            </div>

            <div className="kb-version-bar">
              <div className="kb-version-bar-top" role="group" aria-label="版本切换">
                <span className="kb-version-label">
                  <History size={13} trigger="none" />
                  <span>版本</span>
                </span>
                {versions.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => onSelectVersion(entry.id)}
                    aria-pressed={versionId === entry.id}
                    className={`kb-version-btn ${versionId === entry.id ? "is-current" : ""}`}
                  >
                    v{entry.version} · {versionAuthor(entry)}{entry.revoked_at ? " · 已撤销" : ""}
                  </button>
                ))}
                {nextVersionOffset !== null && (
                  <button type="button" className="kb-version-btn" onClick={onLoadMoreVersions}>
                    加载更多版本
                  </button>
                )}
              </div>

              {version && (
                <p className="kb-version-provenance">
                  作者：{versionAuthor(version)} · {formatDateTime(version.created_at)}
                  {version.revision_reason ? ` · 修订原因：${version.revision_reason}` : ""}
                </p>
              )}
            </div>
          </article>

          {version && <KnowledgeVersionContent key={version.id} value={version} />}
          {canWrite && detail?.status === "active" && version && version.id === detail.active_version_id
            && !version.revoked_at && version.candidate.kind === "skill" && version.candidate.files && (
            <details className="ds-surface p-3" key={version.id + "-edit"}>
              <summary className="cursor-pointer">修订 Skill（基于 v{version.version}）</summary>
              <SkillBundleEditor projectId={detail.project_id} onReadLost={onRetry}
                current={{ id: detail.id, versionId: version.id, version: version.version, title: detail.title, files: version.candidate.files }}
                onSaved={result => { onSelectVersion(result.version_ref); onRetry(); }} />
            </details>
          )}

          <section className="ds-surface">
            <KnowledgeHumanReviewDisclosure
              state={humanReviewsState}
              onLoadMore={onLoadMoreHumanReviews}
            />

            <details className="ds-disclosure">
              <summary>
                <span className="ds-disclosure-lead">
                  <ChevronRight size={14} trigger="none" className="ds-disclosure-caret" />
                  <span>Agent 使用反馈</span>
                </span>
                <span className="ds-disclosure-summary-meta">
                  {feedbackState?.status === "ready" && feedbackState.counts
                    ? `${feedbackState.counts.total} 条记录`
                    : `${detail.usages.length} 条记录`}
                </span>
              </summary>
              <div className="ds-disclosure-body">
                {version && (
                  <div className="kb-feedback-filter-row" role="group" aria-label="筛选评价结果">
                    {FEEDBACK_OUTCOME_FILTERS.map((opt) => (
                      <button
                        key={opt.value || "all"}
                        type="button"
                        className={`kb-version-btn ${feedbackOutcome === opt.value ? "is-current" : ""}`}
                        onClick={() => onChangeFeedbackOutcome(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}

                {feedbackState?.status === "loading" && (
                  <p className="text-xs text-[var(--muted)]">正在读取本版本评价明细…</p>
                )}
                {feedbackState?.status === "error" && (
                  <p className="text-xs text-[var(--badge-warn)]">评价明细暂时无法读取。</p>
                )}

                {feedbackState?.status === "ready" && feedbackState.items.length > 0 ? (
                  <div>
                    {feedbackState.items.map((entry) => (
                      <div key={entry.id} className="kb-feedback-item">
                        <div className="kb-feedback-item-head">
                          <span className={`kb-status-chip ${outcomeTone(entry.outcome)}`}>
                            {feedbackOutcomeLabel(entry.outcome)}
                          </span>
                          <span className="text-xs text-[var(--muted)]">
                            {entry.job_id ? `Job ${shortRef(entry.job_id)} · ` : ""}
                            {formatDateTime(entry.created_at)}
                          </span>
                        </div>
                        {entry.reason ? (
                          <p className="kb-feedback-reason">{entry.reason}</p>
                        ) : (
                          <p className="text-xs text-[var(--muted)]">未附带理由或当前角色无任务读取权限</p>
                        )}
                      </div>
                    ))}
                    {feedbackState.nextOffset !== null && (
                      <div className="pt-2">
                        <button type="button" className="kb-btn is-compact" onClick={onLoadMoreFeedback}>
                          加载更多评价
                        </button>
                      </div>
                    )}
                  </div>
                ) : detail.usages.length > 0 && !feedbackOutcome ? (
                  <div>
                    {detail.usages.map((entry) => {
                      const rawOutcome = typeof entry.feedback_json?.outcome === "string"
                        ? entry.feedback_json.outcome
                        : null;
                      const rawReason = typeof entry.feedback_json?.reason === "string"
                        ? entry.feedback_json.reason
                        : null;
                      return (
                        <div key={entry.id} className="kb-feedback-item">
                          <div className="kb-feedback-item-head">
                            <span className="inline-flex items-center gap-2">
                              <span className={`kb-status-chip ${outcomeTone(rawOutcome)}`}>
                                {feedbackOutcomeLabel(rawOutcome)}
                              </span>
                              <span className="font-mono text-xs text-[var(--text)]">
                                {entry.selector} · Job {shortRef(entry.job_id)}
                              </span>
                            </span>
                            <span className="text-xs text-[var(--muted)]">{formatDateTime(entry.created_at)}</span>
                          </div>
                          {rawReason && <p className="kb-feedback-reason">{rawReason}</p>}
                        </div>
                      );
                    })}
                  </div>
                ) : feedbackState?.status !== "loading" ? (
                  <p className="text-xs text-[var(--muted)]">暂无使用反馈记录</p>
                ) : null}
              </div>
            </details>

            <details className="ds-disclosure">
              <summary>
                <span className="ds-disclosure-lead">
                  <ChevronRight size={14} trigger="none" className="ds-disclosure-caret" />
                  <span>提案与审查</span>
                </span>
                <span className="ds-disclosure-summary-meta">
                  {detail.proposals.length} 条提案 · {detail.evaluations.length} 条评测
                </span>
              </summary>
              <div className="ds-disclosure-body">
                {detail.proposals.length === 0 && detail.evaluations.length === 0 && (
                  <p className="text-xs text-[var(--muted)]">暂无提案记录</p>
                )}
                {detail.proposals.map((entry) => (
                  <div key={entry.id} className="kb-feedback-item">
                    <div className="kb-feedback-item-head">
                      <span className="font-medium text-[var(--text)]">
                        {proposalActionLabel(entry.action)} · {proposalStateLabel(entry.state)} · 第 {entry.revision} 轮
                      </span>
                      <span className="text-xs text-[var(--muted)]">{formatDateTime(entry.created_at)}</span>
                    </div>
                    <p className="kb-feedback-reason">{entry.reason}</p>
                  </div>
                ))}
                {detail.evaluations.map((entry) => (
                  <div key={entry.id} className="kb-feedback-item">
                    <div className="kb-feedback-item-head">
                      <span className="text-[var(--text)]">评测 / 审查 · {entry.kind}</span>
                      <span className="text-xs text-[var(--muted)]">{formatDateTime(entry.created_at)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </details>

            {version && detail.kind === "skill" && (
              <details className="ds-disclosure">
                <summary>
                  <span className="ds-disclosure-lead">
                    <ChevronRight size={14} trigger="none" className="ds-disclosure-caret" />
                    <span>精确版本授权</span>
                  </span>
                  <span className="ds-disclosure-summary-meta">
                    {grants.filter((g) => !g.revoked_at).length} 项有效授权
                  </span>
                </summary>
                <div className="ds-disclosure-body">
                  {grants.length === 0 && (
                    <p className="text-xs text-[var(--muted)]">此版本没有跨项目授权；默认仅来源项目可见。</p>
                  )}
                  {grants.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2.5 text-xs text-[var(--text)] first:border-t-0 first:pt-0"
                    >
                      <span className="break-all font-mono">
                        {entry.grantee_project_id} · {entry.revoked_at ? "已撤销" : "有效"}
                      </span>
                      {canWrite && !entry.revoked_at && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          className="kb-btn is-compact is-danger"
                          onClick={() => onRevokeGrant(entry.id)}
                        >
                          撤销授权
                        </button>
                      )}
                    </div>
                  ))}
                  {canWrite && !version.revoked_at && (
                    <div className="flex flex-wrap items-end gap-2 border-t border-[var(--line)] pt-3">
                      <div className="min-w-56 flex-1 space-y-2">
                        <SearchableSelect
                          ariaLabel="授权项目"
                          value={granteeId}
                          onChange={setGranteeId}
                          placeholder="选择受权项目"
                          options={granteeOptions}
                        />
                        <input
                          aria-label="受权项目 UUID"
                          value={granteeId}
                          onChange={(event) => setGranteeId(event.target.value.trim())}
                          placeholder="或输入受权项目 UUID"
                          className="ds-input"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={actionBusy || !UUID_LIKE.test(granteeId)}
                        className="kb-btn is-accent"
                        onClick={() => {
                          onGrant(granteeId);
                          setGranteeId("");
                        }}
                      >
                        授权此版本
                      </button>
                    </div>
                  )}
                  {canWrite && !version.revoked_at && (
                    <div className="flex flex-wrap gap-2 border-t border-[var(--line)] pt-3">
                      <input
                        aria-label="版本撤销原因"
                        value={revokeReason}
                        onChange={(event) => setRevokeReason(event.target.value)}
                        placeholder="撤销此版本的原因"
                        className="ds-input min-w-56 flex-1"
                      />
                      <button
                        type="button"
                        disabled={actionBusy || !revokeReason.trim()}
                        className="kb-btn is-danger"
                        onClick={() => {
                          onRevokeVersion(revokeReason.trim());
                          setRevokeReason("");
                        }}
                      >
                        撤销版本
                      </button>
                    </div>
                  )}
                  {actionError && <p role="alert" className="ds-field-error">{actionError}</p>}
                </div>
              </details>
            )}
          </section>
        </>
      )}
    </section>
  );
}

import { ChevronRight, Pencil, RotateCcw, ThumbsDown, ThumbsUp } from "kubai-icons-react";
import { useEffect, useRef, useState } from "react";
import type { KnowledgeHumanVote } from "../../ProjectKnowledgeApi";
import type { HumanReviewsState } from "./useKnowledgeHumanReviews";

function formatDateTime(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString("zh-CN") : "—";
}

export interface KnowledgeHumanReviewBarProps {
  itemId: string;
  state: HumanReviewsState;
  canWrite: boolean;
  onToggleVote: (vote: KnowledgeHumanVote) => void;
  onSaveReview: (vote: KnowledgeHumanVote, comment: string | null) => Promise<boolean | undefined>;
  onRetractReview: () => void;
}

export function KnowledgeHumanReviewBar({
  itemId,
  state,
  canWrite,
  onToggleVote,
  onSaveReview,
  onRetractReview,
}: KnowledgeHumanReviewBarProps) {
  const { summary, saving, error, notice } = state;
  const activeItemIdRef = useRef(itemId);
  activeItemIdRef.current = itemId;
  const [editorOpen, setEditorOpen] = useState(false);
  const [draftVote, setDraftVote] = useState<KnowledgeHumanVote>(summary.my_vote ?? "up");
  const [draftComment, setDraftComment] = useState(summary.my_comment ?? "");

  useEffect(() => {
    setEditorOpen(false);
    setDraftVote(summary.my_vote ?? "up");
    setDraftComment(summary.my_comment ?? "");
  }, [itemId]);

  useEffect(() => {
    if (!editorOpen) {
      setDraftVote(summary.my_vote ?? "up");
      setDraftComment(summary.my_comment ?? "");
    }
  }, [summary.my_vote, summary.my_comment, editorOpen]);

  const openEditor = () => {
    setDraftVote(summary.my_vote ?? "up");
    setDraftComment(summary.my_comment ?? "");
    setEditorOpen(true);
  };

  const handleSave = async () => {
    const submittedItemId = itemId;
    const trimmed = draftComment.trim();
    const ok = await onSaveReview(draftVote, trimmed.length > 0 ? trimmed : null);
    if (ok && activeItemIdRef.current === submittedItemId) setEditorOpen(false);
  };

  return (
    <div className="kb-human-bar" aria-label="人工评价区">
      <div className="kb-human-bar-row">
        <div className="kb-human-actions">
          <span className="kb-human-label">人工评价</span>
          {canWrite ? (
            <>
              <button
                type="button"
                className={`kb-vote-btn is-up ${summary.my_vote === "up" ? "is-active" : ""}`}
                aria-label={`人工点赞（当前 ${summary.up} 次）`}
                aria-pressed={summary.my_vote === "up"}
                disabled={saving}
                onClick={() => onToggleVote("up")}
              >
                <ThumbsUp size={13} trigger="auto" />
                <span>赞</span>
                <span className="kb-vote-count">{summary.up}</span>
              </button>

              <button
                type="button"
                className={`kb-vote-btn is-down ${summary.my_vote === "down" ? "is-active" : ""}`}
                aria-label={`人工点踩（当前 ${summary.down} 次）`}
                aria-pressed={summary.my_vote === "down"}
                disabled={saving}
                onClick={() => onToggleVote("down")}
              >
                <ThumbsDown size={13} trigger="auto" />
                <span>踩</span>
                <span className="kb-vote-count">{summary.down}</span>
              </button>

              <button
                type="button"
                className="kb-btn is-compact"
                disabled={saving}
                onClick={() => (editorOpen ? setEditorOpen(false) : openEditor())}
              >
                <Pencil size={12} trigger="auto" />
                <span>{summary.my_comment ? "编辑评语" : "写评语"}</span>
              </button>

              {summary.my_vote && (
                <button
                  type="button"
                  className="kb-btn is-compact"
                  disabled={saving}
                  onClick={onRetractReview}
                >
                  <RotateCcw size={12} trigger="auto" />
                  <span>撤回评价</span>
                </button>
              )}
            </>
          ) : (
            <div className="kb-human-readonly">
              <span className="kb-metric is-human-up">
                <ThumbsUp size={12} trigger="none" />
                <span>赞 {summary.up}</span>
              </span>
              <span className="kb-metric">
                <ThumbsDown size={12} trigger="none" />
                <span>踩 {summary.down}</span>
              </span>
              <span className="kb-meta-chip">只读</span>
            </div>
          )}
        </div>

        <span className="kb-human-note">不影响 Agent 采纳与自动淘汰</span>
      </div>

      {!editorOpen && summary.my_comment && (
        <div className="kb-human-my-comment">
          <span className="kb-meta-chip">我的评语</span>
          <span>{summary.my_comment}</span>
        </div>
      )}

      {canWrite && editorOpen && (
        <div className="kb-human-editor">
          <div className="kb-human-editor-top" role="group" aria-label="选择人工评价立场">
            <span className="text-xs text-[var(--muted)]">评价立场</span>
            <button
              type="button"
              className={`kb-vote-btn is-up ${draftVote === "up" ? "is-active" : ""}`}
              aria-pressed={draftVote === "up"}
              onClick={() => setDraftVote("up")}
            >
              <ThumbsUp size={12} trigger="none" />
              <span>赞</span>
            </button>
            <button
              type="button"
              className={`kb-vote-btn is-down ${draftVote === "down" ? "is-active" : ""}`}
              aria-pressed={draftVote === "down"}
              onClick={() => setDraftVote("down")}
            >
              <ThumbsDown size={12} trigger="none" />
              <span>踩</span>
            </button>
            <span className="kb-form-label-hint ml-auto">{draftComment.trim().length} / 1000</span>
          </div>

          <textarea
            aria-label="人工评语"
            rows={2}
            maxLength={1000}
            value={draftComment}
            onChange={(event) => setDraftComment(event.target.value)}
            placeholder="补充适用边界、复现背景或改进建议（可选，留空仅保留投票）"
            className="ds-input"
          />

          <div className="kb-human-editor-actions">
            <button type="button" className="kb-btn is-compact" disabled={saving} onClick={() => setEditorOpen(false)}>
              取消
            </button>
            <button type="button" className="kb-btn is-compact is-accent" disabled={saving} onClick={() => { void handleSave(); }}>
              {saving ? "正在保存…" : "保存评价"}
            </button>
          </div>
        </div>
      )}

      {notice && <p role="status" className="ds-inline-success">{notice}</p>}
      {error && <p role="alert" className="ds-inline-alert">{error}</p>}
    </div>
  );
}

export interface KnowledgeHumanReviewDisclosureProps {
  state: HumanReviewsState;
  onLoadMore: () => void;
}

export function KnowledgeHumanReviewDisclosure({ state, onLoadMore }: KnowledgeHumanReviewDisclosureProps) {
  const { summary, items, status, nextOffset } = state;
  const totalVotes = summary.up + summary.down;
  const metaText = totalVotes > 0
    ? `赞 ${summary.up} · 踩 ${summary.down}${summary.comment_count > 0 ? ` · ${summary.comment_count} 条评语` : ""}`
    : "暂无人工评价";

  return (
    <details className="ds-disclosure" style={{ borderTop: 0 }}>
      <summary>
        <span className="ds-disclosure-lead">
          <ChevronRight size={14} trigger="none" className="ds-disclosure-caret" />
          <span>人工评价明细</span>
        </span>
        <span className="ds-disclosure-summary-meta">{metaText}</span>
      </summary>
      <div className="ds-disclosure-body">
        {status === "loading" && items.length === 0 && (
          <p className="text-xs text-[var(--muted)]">正在读取人工评价明细…</p>
        )}
        {status === "error" && (
          <p className="text-xs text-[var(--badge-warn)]">人工评价明细暂时无法读取。</p>
        )}
        {items.length > 0 ? (
          <div>
            {items.map((entry) => (
              <div key={entry.id} className="kb-feedback-item">
                <div className="kb-feedback-item-head">
                  <span className="inline-flex items-center gap-2">
                    <span className={`kb-status-chip ${entry.vote === "up" ? "is-ok" : "is-danger"}`}>
                      {entry.vote === "up" ? "赞" : "踩"}
                    </span>
                    <span className="font-medium text-[var(--text)]">{entry.actor_name}</span>
                    {entry.is_mine && <span className="kb-meta-chip">我</span>}
                  </span>
                  <span className="text-xs text-[var(--muted)]">{formatDateTime(entry.updated_at)}</span>
                </div>
                {entry.comment ? (
                  <p className="kb-feedback-reason">{entry.comment}</p>
                ) : (
                  <p className="text-xs text-[var(--muted)]">仅投票，未附带评语</p>
                )}
              </div>
            ))}
            {nextOffset !== null && (
              <div className="pt-2">
                <button type="button" className="kb-btn is-compact" onClick={onLoadMore}>
                  加载更多人工评价
                </button>
              </div>
            )}
          </div>
        ) : status !== "loading" && status !== "error" ? (
          <p className="text-xs text-[var(--muted)]">暂无人工点赞或评语记录</p>
        ) : null}
      </div>
    </details>
  );
}

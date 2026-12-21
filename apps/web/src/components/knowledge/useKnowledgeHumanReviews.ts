import { useCallback, useEffect, useState } from "react";
import { formatKnowledgeError } from "../../project-knowledge-card.js";
import {
  projectKnowledgeApi,
  type KnowledgeHumanReviewItem,
  type KnowledgeHumanReviewSummary,
  type KnowledgeHumanVote,
} from "../../ProjectKnowledgeApi";

export const EMPTY_HUMAN_REVIEW_SUMMARY: KnowledgeHumanReviewSummary = {
  up: 0,
  down: 0,
  comment_count: 0,
  my_vote: null,
  my_comment: null,
};

export interface HumanReviewsState {
  status: "idle" | "loading" | "ready" | "error";
  summary: KnowledgeHumanReviewSummary;
  items: KnowledgeHumanReviewItem[];
  nextOffset: number | null;
  saving: boolean;
  error: string | null;
  notice: string | null;
}

export interface UseKnowledgeHumanReviewsInput {
  projectId: string | null;
  itemId: string | null;
  initialSummary?: KnowledgeHumanReviewSummary | null;
  canRead: boolean;
  refreshKey: number;
  onSummarySynced: (projectId: string, itemId: string, summary: KnowledgeHumanReviewSummary) => void;
}

export function useKnowledgeHumanReviews({
  projectId,
  itemId,
  initialSummary,
  canRead,
  refreshKey,
  onSummarySynced,
}: UseKnowledgeHumanReviewsInput) {
  const [state, setState] = useState<HumanReviewsState>({
    status: "idle",
    summary: initialSummary ?? EMPTY_HUMAN_REVIEW_SUMMARY,
    items: [],
    nextOffset: null,
    saving: false,
    error: null,
    notice: null,
  });

  useEffect(() => {
    if (!canRead || !projectId || !itemId) {
      setState({
        status: "idle",
        summary: EMPTY_HUMAN_REVIEW_SUMMARY,
        items: [],
        nextOffset: null,
        saving: false,
        error: null,
        notice: null,
      });
      return;
    }
    if (typeof projectKnowledgeApi.humanReviews !== "function") {
      setState({
        status: "ready",
        summary: initialSummary ?? EMPTY_HUMAN_REVIEW_SUMMARY,
        items: [],
        nextOffset: null,
        saving: false,
        error: null,
        notice: null,
      });
      return;
    }
    let active = true;
    setState((current) => ({
      ...current,
      status: "loading",
      summary: initialSummary ?? current.summary,
      error: null,
      notice: null,
    }));
    projectKnowledgeApi.humanReviews(projectId, itemId, { limit: 20, offset: 0 })
      .then((page) => {
        if (!active) return;
        setState({
          status: "ready",
          summary: page.summary,
          items: Array.isArray(page.items) ? page.items : [],
          nextOffset: page.next_offset ?? null,
          saving: false,
          error: null,
          notice: null,
        });
      })
      .catch(() => {
        if (!active) return;
        setState((current) => ({
          ...current,
          status: "error",
          summary: initialSummary ?? current.summary,
          items: [],
          nextOffset: null,
          saving: false,
        }));
      });
    return () => { active = false; };
  }, [canRead, projectId, itemId, refreshKey]);

  useEffect(() => {
    if (!initialSummary) return;
    setState((current) => (current.status === "loading" ? { ...current, summary: initialSummary } : current));
  }, [initialSummary]);

  const reloadFirstPage = useCallback(async (pid: string, iid: string, fallbackSummary: KnowledgeHumanReviewSummary) => {
    if (typeof projectKnowledgeApi.humanReviews !== "function") return;
    try {
      const page = await projectKnowledgeApi.humanReviews(pid, iid, { limit: 20, offset: 0 });
      setState((current) => ({
        ...current,
        status: "ready",
        summary: page.summary,
        items: Array.isArray(page.items) ? page.items : [],
        nextOffset: page.next_offset ?? null,
      }));
    } catch {
      setState((current) => ({ ...current, summary: fallbackSummary }));
    }
  }, []);

  const toggleVote = useCallback(async (vote: KnowledgeHumanVote) => {
    if (!projectId || !itemId) return;
    const retracting = state.summary.my_vote === vote;
    setState((current) => ({ ...current, saving: true, error: null, notice: null }));
    try {
      if (retracting) {
        const result = await projectKnowledgeApi.deleteHumanReview(projectId, itemId);
        onSummarySynced(projectId, itemId, result.summary);
        setState((current) => ({
          ...current,
          saving: false,
          summary: result.summary,
          notice: "已撤回你的人工评价。",
        }));
        await reloadFirstPage(projectId, itemId, result.summary);
      } else {
        const result = await projectKnowledgeApi.upsertHumanReview(projectId, itemId, { vote });
        onSummarySynced(projectId, itemId, result.summary);
        setState((current) => ({
          ...current,
          saving: false,
          summary: result.summary,
          notice: vote === "up" ? "已点赞该知识条目。" : "已标记踩该知识条目。",
        }));
        await reloadFirstPage(projectId, itemId, result.summary);
      }
    } catch (error) {
      setState((current) => ({ ...current, saving: false, error: formatKnowledgeError(error) }));
    }
  }, [projectId, itemId, state.summary.my_vote, onSummarySynced, reloadFirstPage]);

  const saveReview = useCallback(async (vote: KnowledgeHumanVote, comment: string | null) => {
    if (!projectId || !itemId) return;
    setState((current) => ({ ...current, saving: true, error: null, notice: null }));
    try {
      const result = await projectKnowledgeApi.upsertHumanReview(projectId, itemId, { vote, comment });
      onSummarySynced(projectId, itemId, result.summary);
      setState((current) => ({
        ...current,
        saving: false,
        summary: result.summary,
        notice: comment ? "已保存人工评价与评语。" : "已保存人工评价。",
      }));
      await reloadFirstPage(projectId, itemId, result.summary);
      return true;
    } catch (error) {
      setState((current) => ({ ...current, saving: false, error: formatKnowledgeError(error) }));
      return false;
    }
  }, [projectId, itemId, onSummarySynced, reloadFirstPage]);

  const retractReview = useCallback(async () => {
    if (!projectId || !itemId) return;
    setState((current) => ({ ...current, saving: true, error: null, notice: null }));
    try {
      const result = await projectKnowledgeApi.deleteHumanReview(projectId, itemId);
      onSummarySynced(projectId, itemId, result.summary);
      setState((current) => ({
        ...current,
        saving: false,
        summary: result.summary,
        notice: "已撤回你的人工评价。",
      }));
      await reloadFirstPage(projectId, itemId, result.summary);
    } catch (error) {
      setState((current) => ({ ...current, saving: false, error: formatKnowledgeError(error) }));
    }
  }, [projectId, itemId, onSummarySynced, reloadFirstPage]);

  const loadMore = useCallback(async () => {
    if (!projectId || !itemId || state.nextOffset === null) return;
    try {
      const page = await projectKnowledgeApi.humanReviews(projectId, itemId, {
        limit: 20,
        offset: state.nextOffset,
      });
      setState((current) => ({
        ...current,
        summary: page.summary,
        items: [
          ...current.items,
          ...(Array.isArray(page.items) ? page.items : []).filter(
            (entry) => !current.items.some((prior) => prior.id === entry.id),
          ),
        ],
        nextOffset: page.next_offset ?? null,
      }));
    } catch {
      // 保留已有列表
    }
  }, [projectId, itemId, state.nextOffset]);

  return { state, toggleVote, saveReview, retractReview, loadMore };
}

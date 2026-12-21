import { useCallback, useEffect, useRef, useState } from "react";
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

function makeIdleState(): HumanReviewsState {
  return {
    status: "idle",
    summary: EMPTY_HUMAN_REVIEW_SUMMARY,
    items: [],
    nextOffset: null,
    saving: false,
    error: null,
    notice: null,
  };
}

export function useKnowledgeHumanReviews({
  projectId,
  itemId,
  initialSummary,
  canRead,
  refreshKey,
  onSummarySynced,
}: UseKnowledgeHumanReviewsInput) {
  const scopeKey = canRead && projectId && itemId ? `${projectId}:${itemId}` : null;
  const activeScopeRef = useRef<string | null>(null);
  const viewEpochRef = useRef(0);
  const listEpochRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const latestMutationByScopeRef = useRef<Map<string, number>>(new Map());
  const loadingMoreRef = useRef(false);
  const initialSummaryRef = useRef(initialSummary);
  initialSummaryRef.current = initialSummary;

  const [state, setState] = useState<HumanReviewsState>(() => ({
    ...makeIdleState(),
    summary: initialSummary ?? EMPTY_HUMAN_REVIEW_SUMMARY,
  }));

  useEffect(() => {
    const previousScope = activeScopeRef.current;
    const sameScope = previousScope !== null && previousScope === scopeKey;
    activeScopeRef.current = scopeKey;
    const viewEpoch = ++viewEpochRef.current;
    const listEpoch = ++listEpochRef.current;
    mutationSeqRef.current += 1;
    loadingMoreRef.current = false;

    const invalidate = () => {
      viewEpochRef.current += 1;
      listEpochRef.current += 1;
      mutationSeqRef.current += 1;
      loadingMoreRef.current = false;
    };

    if (!canRead || !projectId || !itemId || !scopeKey) {
      setState(makeIdleState());
      return invalidate;
    }

    if (typeof projectKnowledgeApi.humanReviews !== "function") {
      setState({
        status: "ready",
        summary: initialSummaryRef.current ?? EMPTY_HUMAN_REVIEW_SUMMARY,
        items: [],
        nextOffset: null,
        saving: false,
        error: null,
        notice: null,
      });
      return invalidate;
    }

    const expectedScope = scopeKey;
    if (!sameScope) {
      setState({
        status: "loading",
        summary: initialSummaryRef.current ?? EMPTY_HUMAN_REVIEW_SUMMARY,
        items: [],
        nextOffset: null,
        saving: false,
        error: null,
        notice: null,
      });
    } else {
      setState((current) => ({
        ...current,
        status: "loading",
        summary: initialSummaryRef.current ?? current.summary,
        saving: false,
        error: null,
        notice: null,
      }));
    }

    projectKnowledgeApi.humanReviews(projectId, itemId, { limit: 20, offset: 0 })
      .then((page) => {
        if (
          viewEpochRef.current !== viewEpoch
          || listEpochRef.current !== listEpoch
          || activeScopeRef.current !== expectedScope
        ) {
          return;
        }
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
        if (
          viewEpochRef.current !== viewEpoch
          || listEpochRef.current !== listEpoch
          || activeScopeRef.current !== expectedScope
        ) {
          return;
        }
        setState((current) => ({
          ...current,
          status: "error",
          summary: initialSummaryRef.current ?? current.summary,
          items: [],
          nextOffset: null,
          saving: false,
        }));
      });

    return invalidate;
  }, [canRead, projectId, itemId, scopeKey, refreshKey]);

  useEffect(() => {
    if (!initialSummary) return;
    setState((current) => (current.status === "loading" ? { ...current, summary: initialSummary } : current));
  }, [initialSummary]);

  const reloadFirstPage = useCallback(async (
    pid: string,
    iid: string,
    expectedViewEpoch: number,
    fallbackSummary: KnowledgeHumanReviewSummary,
  ) => {
    if (typeof projectKnowledgeApi.humanReviews !== "function") return;
    const expectedScope = `${pid}:${iid}`;
    if (viewEpochRef.current !== expectedViewEpoch || activeScopeRef.current !== expectedScope) return;
    const reloadListEpoch = ++listEpochRef.current;
    loadingMoreRef.current = false;
    const isStillCurrent = () =>
      viewEpochRef.current === expectedViewEpoch
      && listEpochRef.current === reloadListEpoch
      && activeScopeRef.current === expectedScope;
    try {
      const page = await projectKnowledgeApi.humanReviews(pid, iid, { limit: 20, offset: 0 });
      if (!isStillCurrent()) return;
      setState((current) => ({
        ...current,
        status: "ready",
        summary: page.summary,
        items: Array.isArray(page.items) ? page.items : [],
        nextOffset: page.next_offset ?? null,
      }));
    } catch {
      if (!isStillCurrent()) return;
      setState((current) => ({ ...current, summary: fallbackSummary }));
    }
  }, []);

  const beginMutation = useCallback((pid: string, iid: string) => {
    const targetScope = `${pid}:${iid}`;
    const reqViewEpoch = viewEpochRef.current;
    const reqMutationSeq = ++mutationSeqRef.current;
    const scopeMutationSeq = (latestMutationByScopeRef.current.get(targetScope) ?? 0) + 1;
    latestMutationByScopeRef.current.set(targetScope, scopeMutationSeq);
    // 发起新变更后，旧页码上的在途 loadMore 响应一律作废。
    listEpochRef.current += 1;
    loadingMoreRef.current = false;
    const isStillCurrent = () =>
      viewEpochRef.current === reqViewEpoch
      && mutationSeqRef.current === reqMutationSeq
      && activeScopeRef.current === targetScope;
    const isLatestForScope = () =>
      latestMutationByScopeRef.current.get(targetScope) === scopeMutationSeq;
    return { reqViewEpoch, isStillCurrent, isLatestForScope };
  }, []);

  const toggleVote = useCallback(async (vote: KnowledgeHumanVote) => {
    if (!projectId || !itemId) return;
    const targetProjectId = projectId;
    const targetItemId = itemId;
    const retracting = state.summary.my_vote === vote;
    const { reqViewEpoch, isStillCurrent, isLatestForScope } = beginMutation(targetProjectId, targetItemId);
    setState((current) => ({ ...current, saving: true, error: null, notice: null }));
    try {
      if (retracting) {
        const result = await projectKnowledgeApi.deleteHumanReview(targetProjectId, targetItemId);
        if (isLatestForScope()) onSummarySynced(targetProjectId, targetItemId, result.summary);
        if (!isStillCurrent()) return;
        setState((current) => ({
          ...current,
          saving: false,
          summary: result.summary,
          notice: "已撤回你的人工评价。",
        }));
        await reloadFirstPage(targetProjectId, targetItemId, reqViewEpoch, result.summary);
      } else {
        const result = await projectKnowledgeApi.upsertHumanReview(targetProjectId, targetItemId, { vote });
        if (isLatestForScope()) onSummarySynced(targetProjectId, targetItemId, result.summary);
        if (!isStillCurrent()) return;
        setState((current) => ({
          ...current,
          saving: false,
          summary: result.summary,
          notice: vote === "up" ? "已点赞该知识条目。" : "已标记踩该知识条目。",
        }));
        await reloadFirstPage(targetProjectId, targetItemId, reqViewEpoch, result.summary);
      }
    } catch (error) {
      if (!isStillCurrent()) return;
      setState((current) => ({ ...current, saving: false, error: formatKnowledgeError(error) }));
    }
  }, [projectId, itemId, state.summary.my_vote, beginMutation, onSummarySynced, reloadFirstPage]);

  const saveReview = useCallback(async (vote: KnowledgeHumanVote, comment: string | null) => {
    if (!projectId || !itemId) return false;
    const targetProjectId = projectId;
    const targetItemId = itemId;
    const { reqViewEpoch, isStillCurrent, isLatestForScope } = beginMutation(targetProjectId, targetItemId);
    setState((current) => ({ ...current, saving: true, error: null, notice: null }));
    try {
      const result = await projectKnowledgeApi.upsertHumanReview(targetProjectId, targetItemId, { vote, comment });
      if (isLatestForScope()) onSummarySynced(targetProjectId, targetItemId, result.summary);
      if (!isStillCurrent()) return false;
      setState((current) => ({
        ...current,
        saving: false,
        summary: result.summary,
        notice: comment ? "已保存人工评价与评语。" : "已保存人工评价。",
      }));
      await reloadFirstPage(targetProjectId, targetItemId, reqViewEpoch, result.summary);
      return isStillCurrent();
    } catch (error) {
      if (!isStillCurrent()) return false;
      setState((current) => ({ ...current, saving: false, error: formatKnowledgeError(error) }));
      return false;
    }
  }, [projectId, itemId, beginMutation, onSummarySynced, reloadFirstPage]);

  const retractReview = useCallback(async () => {
    if (!projectId || !itemId) return;
    const targetProjectId = projectId;
    const targetItemId = itemId;
    const { reqViewEpoch, isStillCurrent, isLatestForScope } = beginMutation(targetProjectId, targetItemId);
    setState((current) => ({ ...current, saving: true, error: null, notice: null }));
    try {
      const result = await projectKnowledgeApi.deleteHumanReview(targetProjectId, targetItemId);
      if (isLatestForScope()) onSummarySynced(targetProjectId, targetItemId, result.summary);
      if (!isStillCurrent()) return;
      setState((current) => ({
        ...current,
        saving: false,
        summary: result.summary,
        notice: "已撤回你的人工评价。",
      }));
      await reloadFirstPage(targetProjectId, targetItemId, reqViewEpoch, result.summary);
    } catch (error) {
      if (!isStillCurrent()) return;
      setState((current) => ({ ...current, saving: false, error: formatKnowledgeError(error) }));
    }
  }, [projectId, itemId, beginMutation, onSummarySynced, reloadFirstPage]);

  const loadMore = useCallback(async () => {
    if (!canRead || !projectId || !itemId || state.nextOffset === null || loadingMoreRef.current) return;
    const targetProjectId = projectId;
    const targetItemId = itemId;
    const expectedScope = `${targetProjectId}:${targetItemId}`;
    const reqViewEpoch = viewEpochRef.current;
    const reqListEpoch = listEpochRef.current;
    const offset = state.nextOffset;
    const isStillCurrent = () =>
      viewEpochRef.current === reqViewEpoch
      && listEpochRef.current === reqListEpoch
      && activeScopeRef.current === expectedScope;
    loadingMoreRef.current = true;
    try {
      const page = await projectKnowledgeApi.humanReviews(targetProjectId, targetItemId, {
        limit: 20,
        offset,
      });
      if (!isStillCurrent()) return;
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
      if (!isStillCurrent()) return;
      // 仅保留当前条目的已有列表；切走或刷新后的失败不得修改当前状态。
    } finally {
      if (isStillCurrent()) {
        loadingMoreRef.current = false;
      }
    }
  }, [canRead, projectId, itemId, state.nextOffset]);

  return { state, toggleVote, saveReview, retractReview, loadMore };
}

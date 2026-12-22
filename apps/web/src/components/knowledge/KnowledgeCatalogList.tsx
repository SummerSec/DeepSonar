import {
  CircleCheck,
  CircleHelp,
  CircleMinus,
  CircleX,
  Eye,
  Sparkles,
  Tag,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
} from "kubai-icons-react";
import { ArrowDown, ArrowUp, Search } from "kubai-icons-react/line";
import { useCallback, useState, type MutableRefObject, type RefObject } from "react";
import { useInfiniteScrollTrigger } from "../../hooks/useInfiniteScrollTrigger";
import {
  eligibilityHint,
  knowledgeKindLabel,
  knowledgeOrderLabel,
  knowledgeSortLabel,
  knowledgeStatusLabel,
  knowledgeStatusToneClass,
} from "../../project-knowledge-card.js";
import type { KnowledgeItem, KnowledgeListOrder, KnowledgeListSort } from "../../ProjectKnowledgeApi";

export type KnowledgeCatalogItem = KnowledgeItem & { project_name?: string };

export interface KnowledgeCatalogListProps {
  scope: "project" | "global";
  items: readonly KnowledgeCatalogItem[];
  selectedKey: string | null;
  seenKey: string | null;
  seenRowRef: RefObject<HTMLButtonElement | null>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  sort: KnowledgeListSort;
  order: KnowledgeListOrder;
  onToggleOrder: () => void;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMoreError: string | null;
  nextOffset: number | null;
  hasActiveFilters: boolean;
  onOpenItem: (item: KnowledgeCatalogItem) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onClearFilters?: () => void;
}

function formatShortDate(value: string | null | undefined): string {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function itemKey(scope: "project" | "global", item: KnowledgeCatalogItem): string {
  return scope === "global" ? `${item.project_id}:${item.id}` : item.id;
}

export function KnowledgeCatalogList({
  scope,
  items,
  selectedKey,
  seenKey,
  seenRowRef,
  scrollerRef,
  sort,
  order,
  onToggleOrder,
  loading,
  loadingMore,
  error,
  loadMoreError,
  nextOffset,
  hasActiveFilters,
  onOpenItem,
  onLoadMore,
  onRetry,
  onClearFilters,
}: KnowledgeCatalogListProps) {
  const [scrollerEl, setScrollerEl] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    (scrollerRef as MutableRefObject<HTMLDivElement | null>).current = node;
    setScrollerEl(node);
  }, [scrollerRef]);

  const loadMoreSentinelRef = useInfiniteScrollTrigger({
    enabled: Boolean(nextOffset !== null && !loading && !loadingMore && !loadMoreError),
    onLoadMore,
    root: scrollerEl,
  });

  return (
    <section
      aria-label={scope === "global" ? "全局知识目录" : "知识目录"}
      className="ds-surface kb-catalog-surface"
    >
      <div className="kb-catalog-head">
        <span className="kb-catalog-head-title">
          {scope === "global" ? "跨项目目录" : "知识目录"}
        </span>
        <button
          type="button"
          className="kb-sort-pill-btn"
          title={order === "desc" ? "点击切换为升序" : "点击切换为降序"}
          onClick={onToggleOrder}
        >
          {order === "desc" ? <ArrowDown size={13} trigger="none" /> : <ArrowUp size={13} trigger="none" />}
          <span>按{knowledgeSortLabel(sort)} · {knowledgeOrderLabel(order)}</span>
        </button>
      </div>

      <div ref={attachScroller} data-knowledge-scroller="true" className="kb-catalog-scroll">
        {error && (
          <div className="p-3">
            <div role="alert" className="ds-inline-alert justify-between">
              <span>{error}</span>
              <button type="button" onClick={onRetry} className="shrink-0 underline">
                重试
              </button>
            </div>
          </div>
        )}

        {loading && items.length === 0 && (
          <p className="px-4 py-8 text-sm text-[var(--muted)]">
            {scope === "global" ? "正在加载跨项目知识…" : "正在加载知识目录…"}
          </p>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="flex flex-col items-start gap-3 px-5 py-8">
            <p className="text-sm text-[var(--muted)]">
              {scope === "global" ? "当前筛选条件下没有跨项目知识。" : "当前筛选条件下没有项目知识。"}
            </p>
            {hasActiveFilters && onClearFilters && (
              <button type="button" className="kb-btn is-compact" onClick={onClearFilters}>
                清空筛选
              </button>
            )}
          </div>
        )}

        {items.map((item) => {
          const key = itemKey(scope, item);
          const isCurrent = key === selectedKey || key === seenKey;
          const humanUp = item.human_reviews?.up ?? 0;
          const humanDown = item.human_reviews?.down ?? 0;
          const myVote = item.human_reviews?.my_vote ?? null;
          const helpful = item.feedback?.success ?? 0;
          const inapplicable = item.feedback?.inapplicable ?? 0;
          const failure = item.feedback?.failure ?? 0;
          const unrated = item.feedback?.unrated ?? 0;
          const adoptions = item.usage?.available ? (item.usage.adoptions ?? 0) : null;
          const hits = item.usage?.available && typeof item.usage.hits === "number" ? item.usage.hits : null;
          const reads = item.usage?.available ? (item.usage.reads ?? 0) : null;
          const keywords = Array.isArray(item.keywords_json) ? item.keywords_json : [];
          const visibleTags = keywords.slice(0, 3);
          const extraTagCount = Math.max(0, keywords.length - visibleTags.length);
          const riskNotice = item.status === "active" ? eligibilityHint(item.eligibility) : null;

          return (
            <button
              key={key}
              type="button"
              onClick={() => onOpenItem(item)}
              ref={key === seenKey ? seenRowRef : undefined}
              aria-current={isCurrent ? "true" : undefined}
              className={`kb-row ${isCurrent ? "is-active" : ""}`}
            >
              <span className="kb-row-top">
                <strong className="kb-row-title">{item.title}</strong>
                <span className="kb-row-badges">
                  {scope === "global" && item.project_name && (
                    <span className="kb-meta-chip">{item.project_name}</span>
                  )}
                  <span className={`kb-status-chip ${knowledgeStatusToneClass(item.status)}`}>
                    <span className="kb-status-dot" aria-hidden="true" />
                    {knowledgeStatusLabel(item.status)}
                  </span>
                  <span className="kb-meta-chip">{knowledgeKindLabel(item.kind)}</span>
                  <span className="kb-meta-chip is-mono">v{item.version ?? "—"}</span>
                </span>
              </span>

              {item.summary ? (
                <span className="kb-row-summary">{item.summary}</span>
              ) : null}

              <span className="kb-row-footer">
                <span className="kb-tag-list">
                  {visibleTags.map((tag) => (
                    <span
                      key={tag}
                      className={`kb-tag ${tag.startsWith("sw:") ? "is-env" : ""}`}
                    >
                      <Tag size={12} trigger="none" />
                      <span className="truncate">{tag}</span>
                    </span>
                  ))}
                  {extraTagCount > 0 && (
                    <span className="kb-tag">+{extraTagCount}</span>
                  )}
                  {riskNotice && (
                    <span className="kb-tag is-risk" title={riskNotice}>
                      <TriangleAlert size={12} trigger="none" />
                      <span>淘汰提醒</span>
                    </span>
                  )}
                </span>

                <span className="kb-row-metrics">
                  <span
                    className={`kb-metric ${humanUp > 0 ? "is-human-up" : ""} ${myVote === "up" ? "is-mine" : ""} ${sort === "human_up" ? "is-sorted" : ""}`}
                    title={`人工点赞 ${humanUp} 次${myVote === "up" ? "（我已赞）" : ""}`}
                  >
                    <ThumbsUp size={13} trigger="none" />
                    <span>{humanUp}</span>
                  </span>

                  {(sort === "human_down" || myVote === "down") && (
                    <span
                      className={`kb-metric ${humanDown > 0 ? "is-negative" : ""} ${sort === "human_down" ? "is-sorted" : ""}`}
                      title={`人工点踩 ${humanDown} 次${myVote === "down" ? "（我已踩）" : ""}`}
                    >
                      <ThumbsDown size={13} trigger="none" />
                      <span>{humanDown}</span>
                    </span>
                  )}

                  {(helpful > 0 || sort === "helpful") && (
                    <span
                      className={`kb-metric ${helpful > 0 ? "is-helpful" : ""} ${sort === "helpful" ? "is-sorted" : ""}`}
                      title={`Agent 有用评价 ${helpful} 次`}
                    >
                      <Sparkles size={13} trigger="none" />
                      <span>{helpful}</span>
                    </span>
                  )}

                  {adoptions !== null && (adoptions > 0 || sort === "adoptions") && (
                    <span
                      className={`kb-metric ${adoptions > 0 ? "is-adopted" : ""} ${sort === "adoptions" ? "is-sorted" : ""}`}
                      title={`确认采纳 ${adoptions} 次`}
                    >
                      <CircleCheck size={13} trigger="none" />
                      <span>{adoptions}</span>
                    </span>
                  )}

                  {hits !== null && sort === "hits" && (
                    <span
                      className="kb-metric is-reads is-sorted"
                      title={`搜索命中 ${hits} 次`}
                    >
                      <Search size={13} trigger="none" />
                      <span>{hits}</span>
                    </span>
                  )}

                  {reads !== null && sort === "reads" && (
                    <span
                      className="kb-metric is-reads is-sorted"
                      title={`Agent 读取 ${reads} 次`}
                    >
                      <Eye size={13} trigger="none" />
                      <span>{reads}</span>
                    </span>
                  )}

                  {sort === "inapplicable" && (
                    <span
                      className={`kb-metric ${inapplicable > 0 ? "is-warn" : ""} is-sorted`}
                      title={`Agent 不适用评价 ${inapplicable} 次`}
                    >
                      <CircleMinus size={13} trigger="none" />
                      <span>{inapplicable}</span>
                    </span>
                  )}

                  {(failure > 0 || sort === "failure") && (
                    <span
                      className={`kb-metric ${failure > 0 ? "is-negative" : ""} ${sort === "failure" ? "is-sorted" : ""}`}
                      title={`Agent 无用评价 ${failure} 次`}
                    >
                      <CircleX size={13} trigger="none" />
                      <span>{failure}</span>
                    </span>
                  )}

                  {sort === "unrated" && (
                    <span
                      className="kb-metric is-reads is-sorted"
                      title={`Agent 未评价 ${unrated} 次`}
                    >
                      <CircleHelp size={13} trigger="none" />
                      <span>{unrated}</span>
                    </span>
                  )}

                  <span
                    className={`kb-row-time ${sort === "updated" ? "is-sorted" : ""}`}
                    title={item.updated_at ? new Date(item.updated_at).toLocaleString("zh-CN") : ""}
                  >
                    {formatShortDate(item.updated_at)}
                  </span>
                </span>
              </span>
            </button>
          );
        })}

        {loadMoreError && (
          <div className="p-3">
            <div role="alert" className="ds-inline-alert justify-between">
              <span>加载更多失败：{loadMoreError}</span>
              <button type="button" onClick={onLoadMore} className="shrink-0 underline">
                重试
              </button>
            </div>
          </div>
        )}

        {nextOffset !== null && items.length > 0 && (
          <div ref={loadMoreSentinelRef} data-infinite-sentinel="knowledge" className="kb-catalog-pager justify-center">
            <button
              type="button"
              className="kb-btn is-compact"
              disabled={loadingMore}
              onClick={onLoadMore}
            >
              {loadingMore ? "加载中…" : `加载更多（已载 ${items.length} 条）`}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

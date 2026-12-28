import { ChevronDown, ChevronRight } from "kubai-icons-react";
import type { ReactNode } from "react";
import type { CanvasSummary } from "../api";
import {
  TASK_FOLD_BUCKET_LABEL,
  type TaskAttentionPartition,
  type TaskAttentionViewMode,
  type TaskFoldBucketId,
} from "../task-attention-view";
import { EmptyState, SecondaryButton } from "../ui";

export function TaskAttentionSection({
  viewMode,
  bypassed,
  partition,
  expandedBuckets,
  onViewModeChange,
  onToggleBucket,
  onExpandAll,
  renderGrid,
}: {
  viewMode: TaskAttentionViewMode;
  bypassed: boolean;
  partition: TaskAttentionPartition;
  expandedBuckets: ReadonlySet<TaskFoldBucketId>;
  onViewModeChange: (next: TaskAttentionViewMode) => void;
  onToggleBucket: (bucketId: TaskFoldBucketId) => void;
  onExpandAll: () => void;
  renderGrid: (items: readonly CanvasSummary[], offset?: number) => ReactNode;
}) {
  const details: string[] = [];
  if (partition.recentNoFindings.length > 0) details.push(`无发现 ${partition.recentNoFindings.length}`);
  if (partition.recentPendingOnly.length > 0) details.push(`仅待验证 ${partition.recentPendingOnly.length}`);
  if (partition.olderHistory.length > 0) details.push(`7 天前历史 ${partition.olderHistory.length}`);

  const isFocusActive = !bypassed && viewMode === "focus";
  const showFoldHint = isFocusActive && partition.foldedCount > 0;

  const buckets: Array<{ id: TaskFoldBucketId; items: CanvasSummary[]; hint: string }> = [];
  if (partition.recentNoFindings.length > 0) {
    buckets.push({
      id: "recent_no_findings",
      items: partition.recentNoFindings,
      hint: "近 7 天已结束、无异常且暂无发现或报告的任务",
    });
  }
  if (partition.recentPendingOnly.length > 0) {
    buckets.push({
      id: "recent_pending_only",
      items: partition.recentPendingOnly,
      hint: "近 7 天已结束、仅含待验证或未确认发现的任务",
    });
  }
  if (partition.olderHistory.length > 0) {
    buckets.push({
      id: "older_history",
      items: partition.olderHistory,
      hint: "早于 7 天且已结束、无运行/人工/异常待办的任务",
    });
  }

  return (
    <div className="flex flex-col gap-3">
      {!bypassed && partition.total > 0 && (
        <div className="attn-bar" role="region" aria-label="任务注意力视图">
          <div className="ds-segmented" role="group" aria-label="任务关注范围">
            <button
              type="button"
              className="ds-segmented-btn"
              aria-pressed={viewMode === "focus"}
              onClick={() => onViewModeChange("focus")}
            >
              重点关注
            </button>
            <button
              type="button"
              className="ds-segmented-btn"
              aria-pressed={viewMode === "all"}
              onClick={() => onViewModeChange("all")}
            >
              全部任务
            </button>
          </div>
          <div className="attn-summary tabular-nums">
            {isFocusActive ? (
              <>
                <span>
                  共 <strong>{partition.total}</strong> 项 · 重点 <strong>{partition.primary.length}</strong> 项
                  {partition.urgentCount > 0 ? `（进行中/待办 ${partition.urgentCount}）` : ""}
                </span>
                {showFoldHint && (
                  <span className="attn-summary-muted">
                    已收敛 <strong>{partition.foldedCount}</strong> 项
                    {details.length > 0 ? `（${details.join(" · ")}）` : ""}
                  </span>
                )}
              </>
            ) : (
              <span>
                全部任务 <strong>{partition.total}</strong> 项
                {partition.foldedCount > 0 ? `（含历史与低优 ${partition.foldedCount}）` : ""}
              </span>
            )}
          </div>
          {showFoldHint && (
            <button type="button" className="rpt-clear-btn attn-expand-all" onClick={onExpandAll}>
              查看全部（{partition.total}）
            </button>
          )}
        </div>
      )}

      {isFocusActive ? (
        <>
          {partition.primary.length > 0 ? (
            renderGrid(partition.primary, 0)
          ) : (
            <EmptyState
              title="当前没有需要重点关注的任务"
              hint={`已收敛 ${partition.foldedCount} 项低优先级或历史任务${details.length > 0 ? `（${details.join(" · ")}）` : ""}。`}
              action={<SecondaryButton type="button" onClick={onExpandAll}>查看全部任务</SecondaryButton>}
            />
          )}
          {buckets.length > 0 && (
            <div className="attn-buckets">
              {buckets.map((bucket) => {
                const expanded = expandedBuckets.has(bucket.id);
                return (
                  <section key={bucket.id} className="attn-bucket" aria-label={TASK_FOLD_BUCKET_LABEL[bucket.id]}>
                    <button
                      type="button"
                      className="attn-bucket-toggle"
                      aria-expanded={expanded}
                      onClick={() => onToggleBucket(bucket.id)}
                    >
                      {expanded ? <ChevronDown size={14} trigger="none" /> : <ChevronRight size={14} trigger="none" />}
                      <span className="attn-bucket-title">{TASK_FOLD_BUCKET_LABEL[bucket.id]}</span>
                      <span className="rpt-section-count tabular-nums">{bucket.items.length}</span>
                      <span className="attn-bucket-hint">{bucket.hint}</span>
                    </button>
                    {expanded && <div className="attn-bucket-body">{renderGrid(bucket.items, partition.primary.length)}</div>}
                  </section>
                );
              })}
            </div>
          )}
        </>
      ) : (
        renderGrid([...partition.primary, ...partition.recentNoFindings, ...partition.recentPendingOnly, ...partition.olderHistory], 0)
      )}
    </div>
  );
}

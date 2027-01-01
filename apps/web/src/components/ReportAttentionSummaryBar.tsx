import { ChevronDown, ChevronRight } from "kubai-icons-react";
import type { ReactNode } from "react";
import {
  REPORT_FOLD_BUCKET_LABEL,
  type ReportAttentionPartition,
  type ReportAttentionViewMode,
  type ReportFoldBucketId,
} from "../report-attention-view";
import type { ReportDeliverable } from "../report-views";

export function ReportAttentionToolbar({
  viewMode,
  bypassed,
  partition,
  onViewModeChange,
  onExpandAll,
}: {
  viewMode: ReportAttentionViewMode;
  bypassed: boolean;
  partition: ReportAttentionPartition;
  onViewModeChange: (next: ReportAttentionViewMode) => void;
  onExpandAll: () => void;
}) {
  if (partition.total === 0) return null;
  const details: string[] = [];
  if (partition.disposedFindings.length > 0) {
    details.push(`已处置 ${partition.disposedFindings.length}`);
  }
  if (partition.olderHistory.length > 0) {
    details.push(`7 天前历史 ${partition.olderHistory.length}`);
  }
  const showFoldHint = !bypassed && viewMode === "focus" && partition.foldedCount > 0;

  return (
    <div className="attn-bar" role="region" aria-label="报告注意力视图">
      <div className="ds-segmented" role="group" aria-label="报告关注范围">
        <button
          type="button"
          className="ds-segmented-btn"
          aria-pressed={viewMode === "focus" && !bypassed}
          title={bypassed ? "清除报告筛选并返回重点关注" : undefined}
          onClick={() => onViewModeChange("focus")}
        >
          重点关注
        </button>
        <button
          type="button"
          className="ds-segmented-btn"
          aria-pressed={viewMode === "all" || bypassed}
          onClick={() => onViewModeChange("all")}
        >
          全部报告
        </button>
      </div>
      <div className="attn-summary tabular-nums">
        {bypassed ? (
          <span>已按当前筛选展示全部匹配项（共 {partition.total} 项）</span>
        ) : viewMode === "focus" ? (
          <>
            <span>
              共 <strong>{partition.total}</strong> 项 · 重点 <strong>{partition.primary.length}</strong> 项
              {partition.actionableCount > 0 ? `（待处理 ${partition.actionableCount}）` : ""}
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
            全部报告 <strong>{partition.total}</strong> 项
            {partition.actionableCount > 0 ? `（含待处理 ${partition.actionableCount}）` : ""}
          </span>
        )}
      </div>
      {showFoldHint && (
        <button type="button" className="rpt-clear-btn attn-expand-all" onClick={onExpandAll}>
          展开全部（{partition.foldedCount}）
        </button>
      )}
    </div>
  );
}

export function ReportFoldedBuckets({
  partition,
  expandedBuckets,
  onToggleBucket,
  renderRows,
}: {
  partition: ReportAttentionPartition;
  expandedBuckets: ReadonlySet<ReportFoldBucketId>;
  onToggleBucket: (bucketId: ReportFoldBucketId) => void;
  renderRows: (rows: readonly ReportDeliverable[]) => ReactNode;
}) {
  const buckets: Array<{ id: ReportFoldBucketId; items: ReportDeliverable[]; hint: string }> = [];
  if (partition.disposedFindings.length > 0) {
    buckets.push({
      id: "disposed_findings",
      items: partition.disposedFindings,
      hint: "已归档或标记为误报的可阅读报告，正文与导出保持完整",
    });
  }
  if (partition.olderHistory.length > 0) {
    buckets.push({
      id: "older_history",
      items: partition.olderHistory,
      hint: "超过 7 天且无异常待办的任务总报告",
    });
  }
  if (buckets.length === 0) return null;

  return (
    <div className="attn-buckets">
      {buckets.map((bucket) => {
        const expanded = expandedBuckets.has(bucket.id);
        return (
          <section key={bucket.id} className="attn-bucket" aria-label={REPORT_FOLD_BUCKET_LABEL[bucket.id]}>
            <button
              type="button"
              className="attn-bucket-toggle"
              aria-expanded={expanded}
              onClick={() => onToggleBucket(bucket.id)}
            >
              {expanded ? <ChevronDown size={14} trigger="none" /> : <ChevronRight size={14} trigger="none" />}
              <span className="attn-bucket-title">{REPORT_FOLD_BUCKET_LABEL[bucket.id]}</span>
              <span className="rpt-section-count tabular-nums">{bucket.items.length}</span>
              <span className="attn-bucket-hint">{bucket.hint}</span>
            </button>
            {expanded && <div className="attn-bucket-body">{renderRows(bucket.items)}</div>}
          </section>
        );
      })}
    </div>
  );
}

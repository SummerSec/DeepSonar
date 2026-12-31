import type { SharedAssetRetentionSweepResult } from "@deepsonar/shared-types";
import { useEffect, useRef, useState } from "react";
import { api, type SharedAssetPolicy } from "../api";
import { retentionHoldReasonLabels } from "../shared-asset-display";

type SharedAssetRetentionPanelProps = {
  projectId: string;
  policy: SharedAssetPolicy;
  writable: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setPolicy: (policy: SharedAssetPolicy) => void;
  setError: (error: { message: string; id?: string } | null) => void;
  setNotice: (notice: string | null) => void;
  onRefresh: () => void;
};

export function SharedAssetRetentionPanel({
  projectId,
  policy,
  writable,
  busy,
  setBusy,
  setPolicy,
  setError,
  setNotice,
  onRefresh,
}: SharedAssetRetentionPanelProps) {
  const [retentionDraft, setRetentionDraft] = useState<{
    enabled: boolean;
    days: string;
    canvasDays: string;
    purgeDays: string;
  } | null>(null);
  const savedEnabled = policy.retention_enabled ?? true;
  const savedDays = policy.retention_days ?? 90;
  const savedCanvasDays = policy.canvas_artifact_retention_days ?? 7;
  const savedPurgeDays = policy.archived_purge_days ?? 30;
  const retention = retentionDraft ?? {
    enabled: savedEnabled,
    days: String(savedDays),
    canvasDays: String(savedCanvasDays),
    purgeDays: String(savedPurgeDays),
  };
  const days = Number(retention.days);
  const canvasDays = Number(retention.canvasDays);
  const purgeDays = Number(retention.purgeDays);
  const validDays = Number.isInteger(days) && days >= 1 && days <= 3650;
  const validCanvasDays = Number.isInteger(canvasDays) && canvasDays >= 1 && canvasDays <= 365;
  const validPurgeDays = Number.isInteger(purgeDays) && purgeDays >= 1 && purgeDays <= 3650;
  const allRetentionValid = validDays && validCanvasDays && validPurgeDays;
  const retentionChanged = retention.enabled !== savedEnabled
    || days !== savedDays
    || canvasDays !== savedCanvasDays
    || purgeDays !== savedPurgeDays;
  const retentionInput = useRef<HTMLInputElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const [sweepPreview, setSweepPreview] = useState<SharedAssetRetentionSweepResult | null>(null);
  const [sweepAction, setSweepAction] = useState<"preview" | "archive" | null>(null);
  const sweepBusy = sweepAction !== null;
  const batchSize = sweepPreview?.candidates.length ?? 0;
  const canSaveRetention = retentionChanged && allRetentionValid && !busy && !sweepBusy;

  useEffect(() => {
    setSweepPreview(null);
  }, [policy]);

  async function sweepRetention(action: "preview" | "archive", trigger: HTMLButtonElement) {
    if (busy || sweepBusy || retentionChanged) return;
    setSweepAction(action); setError(null); setNotice(null);
    let preview: SharedAssetRetentionSweepResult | null = null;
    try {
      if (action === "preview") {
        preview = await api.sweepSharedAssetRetention(projectId, { dry_run: true });
        return;
      }
      const applied = await api.sweepSharedAssetRetention(projectId, { dry_run: false, limit: batchSize || 100 });
      const parts = [`归档 ${applied.archived_count} 项`];
      if (applied.archived_purged_count > 0) parts.push(`清理归档 ${applied.archived_purged_count} 项`);
      if (applied.canvas_artifacts_purged_count > 0) parts.push(`清理画布工件 ${applied.canvas_artifacts_purged_count} 项`);
      setNotice(`本次${parts.join("，")}。`);
      onRefresh();
    } catch {
      setError({ message: action === "preview" ? "预览归档影响失败，请稍后重试。" : "无法确认归档结果，请重新预览归档影响。" });
    } finally {
      if (action === "archive" && document.activeElement === trigger) previewButton.current?.focus({ preventScroll: true });
      setSweepPreview(preview);
      setSweepAction(null);
    }
  }

  const retentionSummary = `保留与两阶段清理策略 · ${savedEnabled
    ? `已开启（活跃 ${savedDays} 天归档 · 归档 ${savedPurgeDays} 天清理 · 画布工件 ${savedCanvasDays} 天清理）`
    : "已关闭"}`;
  if (!writable) {
    return (
      <div className="mb-3 rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] px-3.5 py-2.5 text-[12px] font-medium text-[var(--text)]">
        {retentionSummary}
      </div>
    );
  }
  return (
    <details className="mb-3 rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] px-3.5 py-2.5 text-[12px]">
      <summary className="cursor-pointer select-none font-medium text-[var(--text)]">
        {retentionSummary}
      </summary>
      <div className="mt-3 space-y-2.5 text-[var(--muted)]">
        <div className="flex flex-wrap items-center gap-3">
          <label className="ds-check-label text-[12px] text-[var(--text)]">
            <input type="checkbox" checked={retention.enabled} disabled={busy || sweepBusy}
              onChange={event => {
                setRetentionDraft({ ...retention, enabled: event.target.checked });
                setSweepPreview(null);
              }} />
            启用自动归档与清理
          </label>
          <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text)]">
            <span className="whitespace-nowrap">活跃保留天数</span>
            <input ref={retentionInput} type="number" min={1} max={3650} value={retention.days} aria-invalid={!validDays}
              disabled={busy || sweepBusy}
              onChange={event => {
                setRetentionDraft({ ...retention, days: event.target.value });
                setSweepPreview(null);
              }}
              className="theme-input-surface ds-input w-20 py-1 text-[12px]" />
          </label>
          <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text)]">
            <span className="whitespace-nowrap">归档宽限天数</span>
            <input type="number" min={1} max={3650} value={retention.purgeDays} aria-invalid={!validPurgeDays}
              disabled={busy || sweepBusy}
              onChange={event => {
                setRetentionDraft({ ...retention, purgeDays: event.target.value });
                setSweepPreview(null);
              }}
              className="theme-input-surface ds-input w-20 py-1 text-[12px]" />
          </label>
          <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text)]">
            <span className="whitespace-nowrap">画布工件保留天数</span>
            <input type="number" min={1} max={365} value={retention.canvasDays} aria-invalid={!validCanvasDays}
              disabled={busy || sweepBusy}
              onChange={event => {
                setRetentionDraft({ ...retention, canvasDays: event.target.value });
                setSweepPreview(null);
              }}
              className="theme-input-surface ds-input w-20 py-1 text-[12px]" />
          </label>
          <button type="button" disabled={!allRetentionValid} aria-disabled={!canSaveRetention}
            className="ds-chip-btn min-h-9 text-[12px] aria-disabled:opacity-50"
            onClick={async () => {
              if (!canSaveRetention) return;
              setBusy(true); setError(null); setNotice(null);
              try {
                const savedPolicy = await api.updateSharedAssetPolicy(projectId, {
                  retention_enabled: retention.enabled,
                  retention_days: days,
                  archived_purge_days: purgeDays,
                  canvas_artifact_retention_days: canvasDays,
                });
                setPolicy(savedPolicy);
                setRetentionDraft(null);
                setSweepPreview(null);
                setNotice(savedPolicy.retention_enabled
                  ? `已保存清理策略（活跃 ${savedPolicy.retention_days} 天归档、归档 ${savedPolicy.archived_purge_days ?? purgeDays} 天清理、画布工件 ${savedPolicy.canvas_artifact_retention_days ?? canvasDays} 天清理）。`
                  : "已关闭自动归档与清理策略。");
                onRefresh();
              } catch {
                setError({ message: "保存保留策略失败，请检查输入后重试。" });
              } finally { setBusy(false); }
            }}
          >
            保存保留策略
          </button>
          {retentionChanged && <>
            <button type="button" className="ds-chip-btn min-h-9 text-[12px]" disabled={busy || sweepBusy}
              onClick={() => {
                setRetentionDraft(null);
                retentionInput.current?.focus({ preventScroll: true });
              }}>撤销修改</button>
            <span role="status">
              {!validDays || !validPurgeDays
                ? "保留与归档宽限天数须为 1 至 3650 的整数。"
                : !validCanvasDays
                  ? "画布工件保留天数须为 1 至 365 的整数。"
                  : "请先保存或撤销修改，再预览清理影响。"}
            </span>
          </>}
          <button ref={previewButton} type="button" disabled={retentionChanged} aria-disabled={retentionChanged || busy || sweepBusy}
            className="ds-chip-btn min-h-9 text-[12px]"
            onClick={event => sweepRetention("preview", event.currentTarget)}
          >
            {sweepAction === "preview" ? "评估中…" : "预览归档影响"}
          </button>
          {!retentionChanged && savedEnabled && (batchSize > 0 || (sweepPreview?.archived_purge_eligible_count ?? 0) > 0 || (sweepPreview?.canvas_artifacts_eligible_count ?? 0) > 0) && (
            <button type="button" aria-disabled={busy || sweepBusy}
              className="ds-primary-btn min-h-9 text-[12px]"
              onClick={event => sweepRetention("archive", event.currentTarget)}
            >
              {sweepAction === "archive" ? "执行中…" : batchSize > 0 ? `本次最多归档 ${batchSize} 项` : "立即执行清理"}
            </button>
          )}
        </div>
        {sweepPreview && !sweepBusy && (
          <div role="status" className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 text-[12px] space-y-1">
            <p className="text-[var(--text)]">
              扫描活跃资产 {sweepPreview.scanned} 项，待归档 {sweepPreview.eligible_count} 项，待清理归档 {sweepPreview.archived_purge_eligible_count} 项，待清理画布工件 {sweepPreview.canvas_artifacts_eligible_count} 项。
            </p>
            {Object.keys(sweepPreview.protected_counts).length > 0 && (
              <p>
                保留原因：
                {Object.entries(sweepPreview.protected_counts)
                  .map(([reason, count]) => `${retentionHoldReasonLabels[reason as keyof typeof retentionHoldReasonLabels] ?? reason} ${count}`)
                  .join(" · ")}
              </p>
            )}
            {Object.keys(sweepPreview.archived_purge_protected_counts ?? {}).length > 0 && (
              <p>
                归档保留原因：
                {Object.entries(sweepPreview.archived_purge_protected_counts)
                  .map(([reason, count]) => `${retentionHoldReasonLabels[reason as keyof typeof retentionHoldReasonLabels] ?? reason} ${count}`)
                  .join(" · ")}
              </p>
            )}
          </div>
        )}
      </div>
    </details>
  );
}

import type { SharedAssetRetentionSweepResult } from "@deepsonar/shared-types";
import { useEffect, useRef, useState } from "react";
import { api, type SharedAssetPolicy } from "../api";
import { retentionHoldReasonLabels } from "../shared-asset-display";
import { useConfirmDialog } from "./ConfirmDialog";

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

export function SharedAssetRetentionPanel(props: SharedAssetRetentionPanelProps) {
  return <RetentionEditor key={props.projectId} {...props} />;
}

function RetentionEditor({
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
  const confirm = useConfirmDialog();
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const [retentionDraft, setRetentionDraft] = useState<{
    purge: boolean;
    enabled: boolean;
    days: string;
    canvasDays: string;
    purgeDays: string;
  } | null>(null);
  const savedPurge = policy.purge_enabled === true;
  const savedEnabled = policy.retention_enabled ?? true;
  const savedDays = policy.retention_days ?? 90;
  const savedCanvasDays = policy.canvas_artifact_retention_days ?? 7;
  const savedPurgeDays = policy.archived_purge_days ?? 30;
  const retention = retentionDraft ?? {
    enabled: savedEnabled,
    purge: savedPurge,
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
    || retention.purge !== savedPurge
    || days !== savedDays
    || canvasDays !== savedCanvasDays
    || purgeDays !== savedPurgeDays;
  const retentionInput = useRef<HTMLInputElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const [sweepPreview, setSweepPreview] = useState<SharedAssetRetentionSweepResult | null>(null);
  const [sweepAction, setSweepAction] = useState<"preview" | "archive" | null>(null);
  const sweepBusy = sweepAction !== null;
  const batchSize = sweepPreview?.candidates.length ?? 0;
  const purgeBatch = sweepPreview?.purge_candidates ?? [];
  const totalBatch = batchSize + purgeBatch.length;
  const canSaveRetention = retentionChanged && allRetentionValid && !busy && !sweepBusy;

  useEffect(() => {
    setSweepPreview(null);
  }, [policy]);

  async function sweepRetention(action: "preview" | "archive", trigger: HTMLButtonElement) {
    if (busy || sweepBusy || retentionChanged) return;
    if (action === "archive" && purgeBatch.length && !await confirm({
      title: `永久删除清单中的 ${purgeBatch.length} 项？`, tone: "danger",
      description: `将删除「${purgeBatch[0]!.logical_key}」${purgeBatch.length > 1 ? "等 " + purgeBatch.length + " 项" : ""}的所有版本，无法恢复。`,
      confirmLabel: "永久删除", requireTwoStep: true, signal: lifetime.current.signal,
    })) return;
    if (lifetime.current.signal.aborted) return;
    setSweepAction(action); setError(null); setNotice(null);
    let preview: SharedAssetRetentionSweepResult | null = null;
    try {
      if (action === "preview") {
        preview = await api.sweepSharedAssetRetention(projectId, { dry_run: true });
        return;
      }
      const applied = await api.sweepSharedAssetRetention(projectId, {
        dry_run: false, limit: totalBatch,
        confirm_archive: sweepPreview?.candidates.map(({ asset_id, current_version }) => ({ asset_id, current_version })),
        ...(purgeBatch.length ? { confirm_purge: purgeBatch } : {}),
      });
      if (lifetime.current.signal.aborted) return;
      const parts = [`归档 ${applied.archived_count} 项`];
      if (applied.archived_purged_count > 0) parts.push(`永久删除归档资产 ${applied.archived_purged_count} 项`);
      if (applied.canvas_artifacts_purged_count > 0) parts.push(`永久删除画布工件 ${applied.canvas_artifacts_purged_count} 项`);
      setNotice(`本次${parts.join("，")}。`);
      onRefresh();
    } catch {
      if (!lifetime.current.signal.aborted) setError({ message: action === "preview"
        ? "预览清理影响失败，请稍后重试。" : "无法确认清理结果，请重新预览。" });
    } finally {
      if (action === "archive" && document.activeElement === trigger) previewButton.current?.focus({ preventScroll: true });
      setSweepPreview(preview);
      setSweepAction(null);
    }
  }

  const retentionSummary = savedEnabled
    ? `活跃资产 ${savedDays} 天后归档 · ${savedPurge ? `永久删除：归档满 ${savedPurgeDays} 天，画布结束满 ${savedCanvasDays} 天` : "未授权永久删除"}`
    : "自动归档与永久删除已关闭";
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
                setRetentionDraft({ ...retention, enabled: event.target.checked, purge: event.target.checked && retention.purge });
                setSweepPreview(null);
              }} />
            启用自动归档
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
          <label className="ds-check-label text-[12px] text-[var(--text)]">
            <input type="checkbox" checked={retention.purge} disabled={!retention.enabled || busy || sweepBusy}
              onChange={event => {
                setRetentionDraft({ ...retention, purge: event.target.checked });
                setSweepPreview(null);
              }} />
            授权自动永久删除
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
              if (retention.purge && !await confirm({
                title: "授权自动永久删除？", tone: "danger", confirmLabel: "授权永久删除", requireTwoStep: true,
                description: `本项目已有和新增的归档资产满 ${purgeDays} 天、任务结束后的画布工件满 ${canvasDays} 天将自动永久删除。重试或删除任务会立即清除未受保护的工件。所有版本均无法恢复。`,
                signal: lifetime.current.signal,
              })) return;
              if (lifetime.current.signal.aborted) return;
              setBusy(true); setError(null); setNotice(null);
              try {
                const savedPolicy = await api.updateSharedAssetPolicy(projectId, {
                  retention_enabled: retention.enabled,
                  purge_enabled: retention.purge,
                  retention_days: days,
                  archived_purge_days: purgeDays,
                  canvas_artifact_retention_days: canvasDays,
                });
                if (lifetime.current.signal.aborted) return;
                setPolicy(savedPolicy);
                setRetentionDraft(null);
                setSweepPreview(null);
                setNotice(savedPolicy.purge_enabled ? "已授权自动永久删除。" : "已保存保留策略，未授权永久删除。");
                onRefresh();
              } catch {
                if (!lifetime.current.signal.aborted) setError({ message: "保存保留策略失败，请检查输入后重试。" });
              } finally {
                if (!lifetime.current.signal.aborted) setBusy(false);
              }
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
            {sweepAction === "preview" ? "评估中…" : "预览清理影响"}
          </button>
          {!retentionChanged && savedEnabled && totalBatch > 0 && (
            <button type="button" aria-disabled={busy || sweepBusy}
              className="ds-primary-btn min-h-9 text-[12px]"
              onClick={event => sweepRetention("archive", event.currentTarget)}
            >
              {sweepAction === "archive" ? "执行中…" : purgeBatch.length
                ? `${batchSize ? "归档 " + batchSize + " 项，" : ""}永久删除 ${purgeBatch.length} 项`
                : `本次最多归档 ${batchSize} 项`}
            </button>
          )}
        </div>
        {sweepPreview && !sweepBusy && (
          <div role="status" className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 text-[12px] space-y-1">
            <p className="text-[var(--text)]">
              待归档 {sweepPreview.eligible_count} 项，待永久删除归档资产 {sweepPreview.archived_purge_eligible_count} 项、画布工件 {sweepPreview.canvas_artifacts_eligible_count} 项。每批合计最多 {sweepPreview.limit} 项，先归档。
            </p>
            {purgeBatch.length > 0 && <>
              <p className="text-[var(--text)]">本批永久删除清单（所有版本，无法恢复）</p>
              <ul className="max-h-48 overflow-y-auto break-all">
                {purgeBatch.map(item => <li key={item.asset_id}>
                  {item.lifecycle === "canvas_artifact" ? "画布工件" : "归档资产"} · {item.logical_key} · v{item.current_version}
                </li>)}
              </ul>
            </>}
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
                暂不删除原因：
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

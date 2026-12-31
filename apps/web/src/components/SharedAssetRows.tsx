import { DownloadSimple, Eye, File, PencilSimple, Trash } from "@phosphor-icons/react";
import { assetFacets } from "@deepsonar/shared-types";
import { RotateCw, Target } from "kubai-icons-react";
import { memo, useId, useState } from "react";
import { AssetReadError, AssetUnavailableError, type SharedAsset } from "../api";
import {
  artifactRoleLabels, classificationSourceLabels, facetText, formatBytes, usageStatusLabel, retentionHoldReasonLabels,
} from "../shared-asset-display";
import { formatDate } from "../ui";

// 图标不依赖文件状态。切换一行时，其他行直接沿用已有图标。
const rowIcons = {
  file: <File size={16} className="shrink-0 text-[var(--muted)]" />,
  preview: <Eye size={15} />,
  edit: <PencilSimple size={15} />,
  download: <DownloadSimple size={15} />,
  remove: <Trash size={15} />,
};

const FileSummary = memo(function FileSummary({ asset, archivedView = false }: { asset: SharedAsset; archivedView?: boolean }) {
  const summary = asset.labels_json?.summary;
  const c = asset.classification;
  const roleLabel = asset.artifact_role && asset.artifact_role !== "other" ? artifactRoleLabels[asset.artifact_role] : "";
  const categoryLabels = assetFacets.map((key) => facetText(c[key], c[key].length > 2)).filter(Boolean);
  const tagLabels = (asset.domain_tags ?? []).slice(0, 3).map((tag) => `#${tag}`);
  const heatLabel = (asset.reuse_heat ?? 0) > 0 ? `复用 ${asset.reuse_heat}` : "";
  const sourceLabel = classificationSourceLabels[c.source];
  const labels = [roleLabel, ...categoryLabels, sourceLabel, ...tagLabels, heatLabel].filter(Boolean).join(" · ");
  const usage = asset.usage;
  const retention = asset.retention;
  const purge = retention?.action === "purge";
  const purgeLine = purge
    ? [retention.expires_at ? `预计永久删除 ${formatDate(retention.expires_at)}` : "暂不删除",
      ...retention.hold_reasons.map(reason => retentionHoldReasonLabels[reason])].join(" · ")
    : "";
  const usageLine = archivedView
    ? [asset.archived_at ? `归档于 ${formatDate(asset.archived_at)}` : "已归档", purgeLine].filter(Boolean).join(" · ")
    : usage
      ? [
          usageStatusLabel(usage),
          usage.last_used_at
            ? `最后使用 ${formatDate(usage.last_used_at)}`
            : usage.last_accessed_at
              ? `最后访问 ${formatDate(usage.last_accessed_at)}`
              : "",
          purge ? purgeLine : retention?.enabled && retention.expires_at ? `预计归档 ${formatDate(retention.expires_at)}` : "",
        ].filter(Boolean).join(" · ")
      : "";
  return <>
    {summary && (
      <p className="mt-1 truncate text-[12px] text-[var(--text-secondary,var(--muted))]" title={summary}>
        {summary}
      </p>
    )}
    <div className="mt-1 flex min-w-0 items-center gap-3 text-[12px] text-[var(--muted)]">
      <span className="shrink-0">{formatBytes(Number(asset.bytes))}</span>
      <span className="truncate" title={labels}>{labels}</span>
    </div>
    {usageLine && (
      <div className="mt-0.5 truncate text-[11px] text-[var(--muted)]" title={usageLine}>
        {usageLine}
      </div>
    )}
  </>;
});

export function AssetRows({
  assets,
  writable,
  archivedView = false,
  pendingDelete,
  busy,
  onInspect,
  onDownload,
  rowError,
  staleVersions,
  onRefresh,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onUseInTask,
  onPromote,
  onRestore,
  onReviewHold,
}: {
  assets: SharedAsset[];
  rowError?: { id: string; content: React.ReactNode; below?: boolean };
  staleVersions?: string[];
  writable: boolean;
  archivedView?: boolean;
  pendingDelete: Pick<SharedAsset, "id" | "version_id"> | null;
  busy: boolean;
  onInspect: (asset: SharedAsset, preview?: boolean) => void;
  onDownload: (asset: SharedAsset) => Promise<void>;
  onRefresh: (unavailable?: AssetUnavailableError, assetId?: string) => void;
  onEdit?: (asset: SharedAsset) => void;
  onRequestDelete?: (asset: SharedAsset) => void;
  onConfirmDelete?: (asset: SharedAsset) => void;
  onCancelDelete?: () => void;
  onUseInTask?: (asset: SharedAsset) => void;
  onPromote?: (asset: SharedAsset) => void;
  onRestore?: (asset: SharedAsset) => void;
  onReviewHold?: (asset: SharedAsset) => void;
}) {
  const [downloading, setDownloading] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<{ versionId: string; error: AssetReadError } | null>(null);
  async function download(asset: SharedAsset) {
    if (downloading) return;
    setDownloading(asset.id);
    setDownloadError(null);
    try {
      await onDownload(asset);
    } catch (err) {
      if (err instanceof AssetUnavailableError) onRefresh(err, asset.id);
      else setDownloadError({ versionId: asset.version_id, error: AssetReadError.from(err) });
    } finally {
      setDownloading(null);
    }
  }
  function focusFile(button: HTMLElement) {
    button.closest("[data-asset-row]")?.querySelector<HTMLButtonElement>("[data-asset-id]")?.focus({ preventScroll: true });
  }

  const warning = useId();
  if (!assets.length) return null;
  return (
    <div className="divide-y divide-[var(--line)]">
      {assets.map((asset) => {
        const issue = rowError?.id === asset.id ? rowError : undefined;
        const stale = staleVersions?.includes(asset.version_id);
        const confirming = pendingDelete?.id === asset.id && pendingDelete.version_id === asset.version_id;
        return (
          <div key={asset.id} data-asset-row={asset.id} className="scroll-my-1 py-3 space-y-2">
            <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
              {archivedView ? (
                <div className="min-w-0 text-left">
                  <div className="flex min-w-0 items-center gap-2">
                    {rowIcons.file}
                    <span className="truncate font-mono text-[13px] text-[var(--text)]" title={asset.logical_key}>
                      {asset.logical_key}
                    </span>
                    <span className="ds-pill shrink-0 font-mono">v{asset.version}</span>
                    <span className="ds-pill shrink-0">已归档</span>
                  </div>
                  <FileSummary asset={asset} archivedView />
                </div>
              ) : (
                <button
                  type="button"
                  data-asset-id={asset.id}
                  onClick={() => onInspect(asset)}
                  className="min-w-0 text-left group"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {rowIcons.file}
                    <span className={`${confirming ? "break-all" : "truncate"} font-mono text-[13px] text-[var(--text)] group-hover:underline`} title={asset.logical_key}>
                      {asset.logical_key}
                    </span>
                    <span className="ds-pill shrink-0 font-mono">v{asset.version}</span>
                  </div>
                  {confirming ? <div className="grid">
                    <div className="invisible col-start-1 row-start-1 min-w-0"><FileSummary asset={asset} /></div>
                    <span id={warning} className="col-start-1 row-start-1 mt-1 text-[12px] text-[var(--badge-failed)]">
                      有引用则归档，否则永久删除，无法撤销
                    </span>
                  </div> : <FileSummary asset={asset} />}
                </button>
              )}
              <div className="flex flex-wrap items-center gap-1">
                {!issue?.below && issue?.content}
                {writable && onReviewHold && asset.scope_type === "project" && !confirming && (
                  <button type="button" disabled={busy} className="ds-chip-btn min-h-11 px-2.5 text-[12px]"
                    onClick={() => onReviewHold(asset)} aria-pressed={Boolean(asset.review_hold)}>
                    {asset.review_hold ? "解除保留" : "审核保留"}
                  </button>
                )}
                {archivedView ? (
                  writable && onRestore ? (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`恢复 ${asset.logical_key}`}
                      onClick={() => onRestore(asset)}
                      className="ds-chip-btn min-h-11 px-2.5 text-[12px]"
                    >
                      <RotateCw size={13} trigger="auto" />恢复
                    </button>
                  ) : null
                ) : confirming && onConfirmDelete && onCancelDelete ? (
                  // 保留原来四个操作和三处间隔的宽度，原位再点一次落在“取消”。
                  <div role="group" data-delete-version={asset.version_id} aria-label={`删除「${asset.logical_key}」`} aria-describedby={warning}
                    className="flex w-[11.75rem] max-w-full flex-wrap items-center justify-end gap-1.5" onKeyDown={event => {
                      if (busy || event.key !== "Escape") return;
                      event.preventDefault();
                      event.stopPropagation();
                      focusFile(event.currentTarget);
                      onCancelDelete();
                    }}>
                    <button type="button" disabled={busy} onClick={event => {
                      focusFile(event.currentTarget);
                      onConfirmDelete(asset);
                    }} className="ds-primary-btn px-2.5 text-[12px] bg-red-600 hover:bg-red-500">
                      确认删除
                    </button>
                    <button type="button" autoFocus disabled={busy} onClick={event => {
                      focusFile(event.currentTarget);
                      onCancelDelete();
                    }} className="ds-chip-btn px-2.5 text-[12px]">
                      取消
                    </button>
                  </div>
                ) : <>
                  {writable && onPromote && asset.scope_type === "project" && asset.lifecycle === "canvas_artifact" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onPromote(asset)}
                      className="ds-chip-btn min-h-11 px-2.5 text-[11px]"
                    >
                      提升为复用
                    </button>
                  )}
                  {onUseInTask && (
                    <button
                      type="button"
                      onClick={() => onUseInTask(asset)}
                      className="ds-chip-btn min-h-11 px-2.5 text-[11px]"
                    >
                      <Target size={13} trigger="auto" />用于任务
                    </button>
                  )}
                  <button
                    type="button"
                    title="预览正文"
                    aria-label={`预览 ${asset.logical_key}`}
                    onClick={() => onInspect(asset, true)}
                    className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                  >
                    {rowIcons.preview}
                  </button>
                  {writable && onEdit && (
                    <button
                      type="button"
                      title="编辑数据"
                      aria-label={`编辑 ${asset.logical_key}`}
                      onClick={() => onEdit(asset)}
                      className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                    >
                      {rowIcons.edit}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-disabled={!!downloading}
                    title="下载文件"
                    aria-label={`下载 ${asset.logical_key}`}
                    onClick={() => void download(asset)}
                    className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                  >
                    {downloading === asset.id ? <span role="status">下载中…</span> : rowIcons.download}
                  </button>
                  {writable && !asset.review_hold && onRequestDelete && (
                    <button
                      type="button"
                      disabled={stale}
                      title={stale ? "请先刷新目录" : "删除数据"}
                      aria-label={`删除 ${asset.logical_key}`}
                      onClick={() => onRequestDelete(asset)}
                      className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-red-400/10 hover:text-[var(--badge-failed)]"
                    >
                      {rowIcons.remove}
                    </button>
                  )}
                </>}
              </div>
            </div>
            {issue?.below && issue.content}
            {downloadError?.versionId === asset.version_id && (
              <div role="alert" className="ds-inline-alert">
                {downloadError.error.message}
                {downloadError.error.action === "refresh" && (
                  <button type="button" className="ds-chip-btn" onClick={() => { setDownloadError(null); onRefresh(); }}>刷新目录</button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

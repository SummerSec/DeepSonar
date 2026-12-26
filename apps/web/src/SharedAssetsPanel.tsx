import { DownloadSimple, Eye, File, PencilSimple, Trash, X } from "@phosphor-icons/react";
import { assetFacets, type SharedAssetRetentionSweepResult } from "@deepsonar/shared-types";
import { Target } from "kubai-icons-react";
import { memo, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, AssetReadError, AssetUnavailableError, type SharedAsset, type SharedAssetDeleteResult, type SharedAssetPolicy, type SharedAssetFilter } from "./api";
import { AssetDirectoryFilters, BUSINESS_LABEL_KEYS } from "./components/AssetDirectoryFilters";
import { SharedAssetUpload } from "./components/SharedAssetUpload";
import { PAGE_SIZE, readAssetWindow, type AssetWindow, type PageAction } from "./shared-asset-directory";
import { AssetWriteError, facetText, formatBytes, retentionHoldReasonLabels, usageStatusLabel } from "./shared-asset-display";
import { formatDate } from "./ui";
import { useAuth } from "./auth";
import { SharedAssetDetailDrawer } from "./components/SharedAssetDetailDrawer";
import { usePendingClassification } from "./usePendingClassification";
import { useInfiniteScrollTrigger } from "./hooks/useInfiniteScrollTrigger";
import { canAccessAnyScope } from "./permissions";
import { buildUseAssetInTaskUrl, draftFromSharedAsset } from "./task-shared-asset-inputs";

// 图标不依赖文件状态。切换一行时，其他行直接沿用已有图标。
const rowIcons = {
  file: <File size={16} className="shrink-0 text-[var(--muted)]" />,
  preview: <Eye size={15} />,
  edit: <PencilSimple size={15} />,
  download: <DownloadSimple size={15} />,
  remove: <Trash size={15} />,
};

const FileSummary = memo(function FileSummary({ asset }: { asset: SharedAsset }) {
  const summary = asset.labels_json?.summary;
  const c = asset.classification;
  const confirmed = assetFacets.map(key => facetText(c[key], c[key].length > 2)).filter(Boolean);
  const suggestions = assetFacets.map(key => facetText(c.suggestions[key], c.suggestions[key].length > 2)).filter(Boolean);
  const status = c.pending ? "待识别" : !c.domains.length && !c.suggestions.domains.length ? "领域未确定" : "";
  const labels = [...confirmed, ...(suggestions.length ? ["建议", ...suggestions] : []), status].filter(Boolean).join(" · ");
  const usage = asset.usage;
  const retention = asset.retention;
  const usageLine = usage
    ? [
        usageStatusLabel(usage),
        usage.last_used_at
          ? `最后使用 ${formatDate(usage.last_used_at)}`
          : usage.last_accessed_at
            ? `最后访问 ${formatDate(usage.last_accessed_at)}`
            : "",
        retention?.enabled && retention.expires_at ? `预计归档 ${formatDate(retention.expires_at)}` : "",
      ].filter(Boolean).join(" · ")
    : "";
  return <>
    {summary && (
      <p className="mt-1 truncate text-[12px] text-[var(--text-secondary,var(--muted))]" title={summary}>
        {summary}
      </p>
    )}
    {/* 补算完成时只换同一行的分类，避免把下方操作按钮推走。 */}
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

function AssetRows({
  assets,
  writable,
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
}: {
  assets: SharedAsset[];
  rowError?: { id: string; content: React.ReactNode; below?: boolean };
  staleVersions?: string[];
  writable: boolean;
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
              <div className="flex flex-wrap items-center gap-1">
                {!issue?.below && issue?.content}
                {confirming && onConfirmDelete && onCancelDelete ? (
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
                  {writable && onRequestDelete && (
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

const deleteVersionChanged = "文件已更新，未删除。请核对新版本后重新确认。";

type DirectoryProps = { projectId: string | null; findingId?: string; writable: boolean; onUseInTask?: (asset: SharedAsset) => void };

function AssetDirectory({ projectId, findingId, writable, onUseInTask }: DirectoryProps) {
  const platform = projectId === null && !findingId;
  const [directory, setDirectory] = useState<(AssetWindow & { rangeChanged: boolean; awaitingCounts?: boolean; staleVersions?: string[] }) | null>(null);
  const { items: assets = [], offset = 0 } = directory ?? {};
  const counts = directory?.awaitingCounts ? null : directory?.counts ?? null;
  const [policy, setPolicy] = useState<SharedAssetPolicy | null>(null);
  const [policyError, setPolicyError] = useState(false);
  const [retentionDraft, setRetentionDraft] = useState<{ enabled: boolean; days: string } | null>(null);
  const savedEnabled = policy?.retention_enabled ?? true;
  const savedDays = policy?.retention_days ?? 90;
  const retention = retentionDraft ?? { enabled: savedEnabled, days: String(savedDays) };
  const days = Number(retention.days);
  const validDays = Number.isInteger(days) && days >= 1 && days <= 3650;
  const retentionChanged = retention.enabled !== savedEnabled || days !== savedDays;
  const retentionInput = useRef<HTMLInputElement>(null);
  const [sweepPreview, setSweepPreview] = useState<SharedAssetRetentionSweepResult | null>(null);
  const [sweepAction, setSweepAction] = useState<"preview" | "archive" | null>(null);
  const sweepBusy = sweepAction !== null;
  const batchSize = sweepPreview?.candidates.length ?? 0;
  const previewButton = useRef<HTMLButtonElement>(null);
  const [filter, setFilter] = useState<SharedAssetFilter>({});
  const [busy, setBusy] = useState(false);
  const canSaveRetention = retentionChanged && validDays && !busy && !sweepBusy;
  const [loading, setLoading] = useState(true);
  const [retryPage, setRetryPage] = useState<PageAction | null>(null);
  const section = useRef<HTMLElement>(null);
  const focusNext = useRef<{ from: Element; id?: string; revealRow?: boolean } | null>(null);
  const [loadError, setLoadError] = useState<AssetReadError | null>(null);
  const [error, setError] = useState<{ message: string; id?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ asset: SharedAsset; editing: boolean; preview?: boolean } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Pick<SharedAsset, "id" | "version_id"> | null>(null);
  // 目录请求可能早于确认发出，返回时要核对屏幕上正在确认的版本。
  useLayoutEffect(() => {
    if (!pendingDelete) return;
    const current = assets.find(item => item.id === pendingDelete.id);
    if (current?.version_id === pendingDelete.version_id) return;
    setPendingDelete(null);
    if (current && !busy) setError({ id: current.id, message: deleteVersionChanged });
  }, [assets, pendingDelete, busy]);
  const [reload, setReload] = useState<{ assetId?: string }>({});
  const directoryError = useRef<HTMLDivElement>(null);
  const previousFilter = useRef(filter);
  const request = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  // 写入本身无法撤回。目录失权后，旧回执即使晚于重新授权到达，也不得更新页面。
  const [access, setAccess] = useState<AbortController | null>(() => new AbortController());
  const canUpdate = () => access && !access.signal.aborted;
  function revokeAccess() {
    access?.abort();
    setAccess(null);
  }

  // 关闭抽屉不取消已发起的下载。离开目录、失权或文件下架时，由目录按范围中止。
  const downloads = useRef(new Map<AbortController, string>());
  const forgetUploadTarget = useRef<((assetId: string) => void) | null>(null);

  function cancelDownloads(assetId?: string) {
    for (const [controller, id] of downloads.current) {
      if (assetId === undefined || assetId === id) controller.abort();
    }
  }

  function invalidateFile(assetId: string) {
    cancelDownloads(assetId);
    forgetUploadTarget.current?.(assetId);
  }

  useLayoutEffect(() => () => cancelDownloads(), []);

  async function downloadFile(asset: SharedAsset) {
    if (!access) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([access.signal, controller.signal]);
    downloads.current.set(controller, asset.id);
    try {
      await api.downloadSharedAsset(asset, signal);
    } catch (err) {
      if (!signal.aborted) throw err;
    } finally {
      downloads.current.delete(controller);
    }
  }

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    api.sharedAssetPolicy(projectId)
      .then((value) => {
        if (!active) return;
        setPolicy(value);
        setSweepPreview(null);
        setPolicyError(false);
      })
      .catch(() => { if (active) setPolicyError(true); });
    return () => { active = false; };
  }, [projectId, reload]);

  async function loadPage(action: PageAction, signal?: AbortSignal) {
    const id = ++request.current;
    let foregroundController: AbortController | null = null;
    if (!signal) {
      fetchAbortRef.current?.abort();
      foregroundController = new AbortController();
      fetchAbortRef.current = foregroundController;
    }
    const activeSignal = signal ?? foregroundController?.signal;
    const changed = previousFilter.current !== filter;
    previousFilter.current = filter;
    if (changed) {
      setDirectory(null);
      setPendingDelete(null);
    }
    if (!signal) { setLoadError(null); setLoading(true); }
    try {
      const next = await readAssetWindow(changed ? null : directory, action, filter.match ?? "exact", async offset => {
        const params = { ...filter, limit: PAGE_SIZE, offset };
        const page = findingId ? await api.findingSharedAssets(findingId, params, activeSignal)
          : projectId ? await api.projectSharedAssets(projectId, params, activeSignal) : await api.platformSharedAssets(params, activeSignal);
        return request.current === id && !activeSignal?.aborted ? page : undefined;
      });
      if (!next || request.current !== id || activeSignal?.aborted) return;
      const paging = action === "next" || action === "previous";
      const rangeChanged = paging && assets.length > 0 && next.items.length > 0 &&
        directory?.result_revision !== next.result_revision &&
        !next.items.some(item => item.version_id === assets[0].version_id || item.version_id === assets.at(-1)?.version_id);
      const active = document.activeElement;
      const row = active?.closest<HTMLElement>("[data-asset-row]");
      const pager = active instanceof HTMLElement && section.current?.contains(active) && active.dataset.assetPage;
      if (active && pager) {
        const atEnd = next.offset + next.items.length >= next.counts[filter.match ?? "exact"];
        if (rangeChanged) {
          focusNext.current = { from: active, id: next.items[0].id, revealRow: true };
        } else if (paging) {
          // 从原末行之后或原首行之前继续阅读。即使并发换版或裁掉远页，也不依赖旧行号。
          const seen = new Map(assets.map(item => [item.id, item.version_id]));
          const forward = action === "next";
          const rows = forward ? next.items : [...next.items].reverse();
          let index = rows.length;
          while (index && seen.get(rows[index - 1].id) !== rows[index - 1].version_id) index--;
          focusNext.current = { from: active, id: (rows[index] ?? rows.at(-1))?.id, revealRow: true };
        } else if (action === "first" || (pager === "next" ? atEnd : pager === "first" ? next.offset <= PAGE_SIZE : !next.offset)) {
          focusNext.current = { from: active, id: (pager === "next" ? next.items.at(-1) : next.items[0])?.id };
        }
      } else if (active && row && section.current?.contains(row)) {
        const current = next.items.find(item => item.id === row.dataset.assetRow);
        const confirming = active.closest<HTMLElement>("[data-delete-version]")?.dataset.deleteVersion;
        if (!current) {
          const index = Array.from(row.parentElement!.children).indexOf(row);
          focusNext.current = { from: active, id: next.items[Math.min(index, next.items.length - 1)]?.id };
        } else if (confirming && current.version_id !== confirming) {
          focusNext.current = { from: active, id: current.id };
        }
      }
      if (!access) setAccess(new AbortController());
      setDirectory({ ...next, rangeChanged });
    } catch (err) {
      if (request.current !== id || activeSignal?.aborted) return;
      const failure = err instanceof AssetReadError ? err : new AssetReadError("目录暂时无法加载。", "retry");
      setLoadError(failure);
      const retry = action !== "refresh" && failure.action ? action : null;
      setRetryPage(retry);
      const active = document.activeElement;
      const losingPager = active instanceof HTMLElement && active.dataset.assetPage && active.dataset.assetPage !== retry && section.current?.contains(active);
      const losingRow = !failure.action && active?.closest("[data-asset-row]") && section.current?.contains(active);
      if (active && (losingPager || losingRow)) focusNext.current = { from: active };
      if (failure instanceof AssetUnavailableError) revokeAccess();
      if (!failure.action) clearDirectory();
    } finally {
      if (foregroundController && fetchAbortRef.current === foregroundController) fetchAbortRef.current = null;
      if (request.current === id) setLoading(false);
    }
  }

  const readCurrent = useEffectEvent(() => loadPage("refresh"));
  useEffect(() => {
    void readCurrent();
    return () => {
      request.current++;
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
  }, [projectId, findingId, filter, reload]);

  useLayoutEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    // 只在焦点随旧内容消失时接管。主动翻页需按版本接续到目标行。
    if (!next || (document.activeElement !== document.body && (!next.id || document.activeElement !== next.from))) return;
    const target = next.id ? section.current?.querySelector<HTMLButtonElement>(`[data-asset-id="${next.id}"]`) : null;
    (target ?? directoryError.current ?? section.current?.querySelector<HTMLInputElement>(".asset-search input"))?.focus({ preventScroll: true });
    // 只有主动翻页才滚动。原位置消失时同时露出新范围说明和第一行。
    if (next.revealRow) {
      const range = section.current?.querySelector("[data-asset-range]");
      if (range) range.scrollIntoView?.({ block: "start", inline: "nearest" });
      else target?.closest("[data-asset-row]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [assets, loadError]);

  function clearDirectory(removedId?: string) {
    setDirectory(null);
    setSelected(current => removedId && current?.asset.id !== removedId ? current : null);
    setPendingDelete(null);
    setError(null);
    setNotice(null);
  }

  function refresh() { setReload({}); }
  async function sweepRetention(action: "preview" | "archive", trigger: HTMLButtonElement) {
    if (!projectId || busy || sweepBusy || retentionChanged) return;
    setSweepAction(action); setError(null); setNotice(null);
    let preview: SharedAssetRetentionSweepResult | null = null;
    try {
      if (action === "preview") {
        preview = await api.sweepSharedAssetRetention(projectId, { dry_run: true });
        return;
      }
      const applied = await api.sweepSharedAssetRetention(projectId, { dry_run: false, limit: batchSize });
      setNotice(`本次归档 ${applied.archived_count} 项资产，可恢复。`);
      refresh();
    } catch {
      setError({ message: action === "preview" ? "预览归档影响失败，请稍后重试。" : "无法确认归档结果，请重新预览归档影响。" });
    } finally {
      if (action === "archive" && document.activeElement === trigger) previewButton.current?.focus({ preventScroll: true });
      setSweepPreview(preview);
      setSweepAction(null);
    }
  }
  function refreshFile(unavailable?: AssetReadError, assetId?: string) {
    if (!canUpdate()) return;
    if (!unavailable) return refresh();
    // 旧分页即使稍后成功，也不能把已失权的内容放回页面。
    request.current++;
    const denied = unavailable instanceof AssetUnavailableError && unavailable.scope === "directory";
    const active = document.activeElement;
    if (active) focusNext.current = { from: active };
    if (denied) revokeAccess();
    else if (unavailable instanceof AssetUnavailableError && assetId) invalidateFile(assetId);
    clearDirectory(denied ? undefined : assetId);
    setRetryPage(null);
    if (denied) {
      setLoadError(unavailable);
      setLoading(false);
    } else {
      setError({ message: unavailable.message });
      refresh();
    }
  }
  function saved(message: string) {
    if (!canUpdate()) return;
    setNotice(message);
    setError(null);
    setPendingDelete(null);
    refresh();
  }
  function deleted(asset: SharedAsset, res: SharedAssetDeleteResult) {
    if (!canUpdate()) return;
    // 删除已确认。即使随后刷新失败，也不能再展示旧行或用旧统计数描述剩下的文件。
    request.current++;
    invalidateFile(asset.id);
    const active = document.activeElement;
    const row = active?.closest<HTMLElement>("[data-asset-row]");
    if (active && row?.dataset.assetRow === asset.id && section.current?.contains(row)) {
      const neighbor = row.nextElementSibling ?? row.previousElementSibling;
      focusNext.current = { from: active, id: neighbor?.getAttribute("data-asset-row") ?? undefined };
    }
    setSelected(current => current?.asset.id === asset.id ? null : current);
    setDirectory(current => current && { ...current, items: current.items.filter(item => item.id !== asset.id),
      rangeChanged: false, awaitingCounts: true });
    setRetryPage(null);
    setLoading(true);
    saved(res.mode === "archived" ? "已移出目录，原引用仍可复查。" : `已删除 ${asset.logical_key}。`);
  }
  async function remove(asset: SharedAsset) {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try { deleted(asset, await api.deleteSharedAsset(asset)); }
    catch (err) {
      if (!canUpdate()) return;
      setPendingDelete(null);
      if (err instanceof AssetUnavailableError) return refreshFile(err, asset.id);
      setSelected(current => current?.asset.id === asset.id ? null : current);
      const changed = err instanceof AssetWriteError && err.versionConflict;
      if (changed) {
        // 失效的是本次目录中的旧版本。操作别行或关闭提示都不能让旧确认重新生效。
        request.current++;
        setDirectory(current => current && { ...current, staleVersions: [...(current.staleVersions ?? []), asset.version_id] });
      }
      setError({ id: asset.id, message: changed ? deleteVersionChanged : "删除结果尚未确认。请核对当前目录，避免重复删除。" });
      refresh();
    } finally { setBusy(false); }
  }

  const filtered = !!(filter.query || filter.unclassified || assetFacets.some((key) => filter[key]?.length) || Object.keys(filter.labels ?? {}).length);
  const labelOptions: Partial<Record<typeof BUSINESS_LABEL_KEYS[number], string[]>> = {};
  for (const key of BUSINESS_LABEL_KEYS) {
    const values = Array.from(new Set(assets.map(item => item.labels_json?.[key]).filter((v): v is string => Boolean(v)))).sort();
    if (values.length) labelOptions[key] = values;
  }
  const hasFacet = assetFacets.some((key) => filter[key]?.length);
  // 有筛选时，待识别文件尚未进入建议结果，即使空页也要检查。长列表不在后台反复重读多页。
  // 翻页时后端可能已完成补算。新页的待识别数归零也不能遗留首屏旧行。
  const pending = assets.some(item => item.classification.pending) || (hasFacet && !!counts?.pending);
  const canCheck = pending && !selected && !loading && !loadError && !busy && !pendingDelete;
  const longList = assets.length > 2 * PAGE_SIZE;
  const paused = usePendingClassification(canCheck && !longList, signal => loadPage("refresh", signal));
  const retryAt = loadError?.action && !retryPage && assets.some(asset => asset.id === reload.assetId) ? reload.assetId : undefined;
  const errorAt = !retryAt && error?.id && assets.some(item => item.id === error.id) ? error.id : undefined;
  const message = error && <div role="alert" className="ds-inline-alert">{error.message}</div>;
  const failure = loadError && !retryPage && (
    <div ref={directoryError} role="alert" tabIndex={-1}
      className={retryAt ? "order-last flex min-w-0 items-center gap-1 text-[12px] text-[var(--badge-failed)] sm:order-first" : "ds-inline-alert"}>
      {retryAt ? <span className="shrink-0 leading-4" title={loadError.message}>
        <span className="block text-[var(--muted)]">已保存</span>刷新失败<span className="sr-only">，仍显示上次加载的结果。</span>
      </span>
        : <span>{loadError.message}{(counts || assets.length > 0) && " 仍显示上次加载的结果。"}</span>}
      {loadError.action && <button type="button" className="ds-chip-btn shrink-0" onClick={event => {
        const row = event.currentTarget.closest("[data-asset-row]");
        (row?.querySelector<HTMLButtonElement>("[data-asset-id]") ?? section.current?.querySelector<HTMLInputElement>(".asset-search input"))?.focus({ preventScroll: true });
        void loadPage("refresh");
      }}>重试</button>}
    </div>
  );
  const total = counts?.[filter.match ?? "exact"];
  const hasMore = total !== undefined && offset + assets.length < total;
  const loadMoreAssetsSentinel = useInfiniteScrollTrigger({
    enabled: Boolean(hasMore && assets.length > 0 && !loading && !busy && !loadError && !pendingDelete),
    onLoadMore: () => { void loadPage("next"); },
  });
  const result = loading ? "正在加载…" : total === undefined || (hasFacet && total === 0) ? "" :
    offset ? `第 ${offset + 1}–${offset + assets.length} 个，共 ${total} 个文件` :
    assets.length === total ? `共 ${total} 个文件` : `已加载 ${assets.length} / ${total} 个文件`;
  function pageButton(action: Exclude<PageAction, "refresh">, label: string) {
    if (loadError && retryPage !== action) return null;
    return <>
      <button type="button" data-asset-page={action} aria-disabled={loading || busy}
        onClick={event => {
          if (loading || busy) return;
          event.currentTarget.focus({ preventScroll: true });
          void loadPage(action);
        }} className="ds-chip-btn min-h-11">
        {loading ? "加载中…" : loadError ? "重试" : label}
      </button>
      {loadError && <span role="alert" className="ds-inline-alert flex-1">{loadError.message} 仍显示上次加载的结果。</span>}
    </>;
  }
  return (
    <section ref={section} className={findingId ? "asset-directory mt-6" : "asset-directory ds-surface"} aria-label={findingId ? "Finding 只读工作包" : undefined}>
      <div className={findingId ? "mb-2" : "ds-surface-head"}>
        <h2 className="ds-surface-title">{findingId ? "只读工作包" : platform ? "平台共享数据" : "共享文件"}</h2>
        {projectId && policy && !policyError && <label className="ds-check-label text-[13px]">
          <input type="checkbox" checked={policy.platform_enabled} disabled={!writable || busy}
            onChange={async (event) => {
              setBusy(true); setError(null);
              try { setPolicy(await api.updateSharedAssetPolicy(projectId, event.target.checked)); }
              catch { setPolicyError(true); }
              finally { setBusy(false); }
            }} />
          启用平台共享数据
        </label>}
      </div>
      <div className={findingId ? "min-w-0" : "ds-surface-body"}>
        {policyError && <div role="alert" className="ds-inline-alert">
          暂时无法确认平台共享数据是否启用。<button type="button" className="ds-chip-btn" onClick={refresh}>重新加载</button>
        </div>}
        {projectId && policy && !policyError && (() => {
          const retentionSummary = `保留与自动归档策略 · ${savedEnabled
            ? `已开启（${savedDays} 天无使用记录后可恢复归档）`
            : "已关闭（不自动归档）"}`;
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
                    启用自动归档
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text)]">
                    <span className="whitespace-nowrap">保留天数</span>
                    <input ref={retentionInput} type="number" min={1} max={3650} value={retention.days} aria-invalid={!validDays}
                      disabled={busy || sweepBusy}
                      onChange={event => {
                        setRetentionDraft({ ...retention, days: event.target.value });
                        setSweepPreview(null);
                      }}
                      className="theme-input-surface ds-input w-24 py-1 text-[12px]" />
                  </label>
                  <button type="button" disabled={!validDays} aria-disabled={!canSaveRetention}
                    className="ds-chip-btn min-h-9 text-[12px] aria-disabled:opacity-50"
                    onClick={async () => {
                      if (!canSaveRetention) return;
                      setBusy(true); setError(null); setNotice(null);
                      try {
                        const savedPolicy = await api.updateSharedAssetPolicy(projectId, {
                          retention_enabled: retention.enabled, retention_days: days,
                        });
                        setPolicy(savedPolicy);
                        setRetentionDraft(null);
                        setSweepPreview(null);
                        setNotice(savedPolicy.retention_enabled
                          ? `已开启自动归档策略（保留 ${savedPolicy.retention_days} 天）。`
                          : "已关闭自动归档策略。");
                        refresh();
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
                    <span role="status">{validDays ? "请先保存或撤销修改，再预览归档影响。" : "保留天数须为 1 至 3650 的整数。"}</span>
                  </>}
                  <button ref={previewButton} type="button" disabled={retentionChanged} aria-disabled={retentionChanged || busy || sweepBusy}
                    className="ds-chip-btn min-h-9 text-[12px]"
                    onClick={event => sweepRetention("preview", event.currentTarget)}
                  >
                    {sweepAction === "preview" ? "评估中…" : "预览归档影响"}
                  </button>
                  {!retentionChanged && savedEnabled && batchSize > 0 && (
                    <button type="button" aria-disabled={busy || sweepBusy}
                      className="ds-primary-btn min-h-9 text-[12px]"
                      onClick={event => sweepRetention("archive", event.currentTarget)}
                    >
                      {sweepAction === "archive" ? "归档中…" : `本次最多归档 ${batchSize} 项`}
                    </button>
                  )}
                </div>
                {sweepPreview && !sweepBusy && (
                  <div role="status" className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 text-[12px] space-y-1">
                    <p className="text-[var(--text)]">
                      扫描活跃项目资产 {sweepPreview.scanned} 项，符合可恢复归档条件 {sweepPreview.eligible_count} 项（仅预览，未改动资产）。
                    </p>
                    {Object.keys(sweepPreview.protected_counts).length > 0 && (
                      <p>
                        受保护原因：
                        {Object.entries(sweepPreview.protected_counts)
                          .map(([reason, count]) => `${retentionHoldReasonLabels[reason as keyof typeof retentionHoldReasonLabels] ?? reason} ${count}`)
                          .join(" · ")}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </details>
          );
        })()}
        {writable && access && <SharedAssetUpload ref={forgetUploadTarget} projectId={projectId} busy={busy} setBusy={setBusy} onSaved={saved}
          onReviewed={refreshFile} onStart={() => { setNotice(null); setError(null); }} />}
        {!errorAt && message}
        {notice && <div role="status" className="flex items-center justify-between gap-2 break-all text-[13px]">
          {notice}<button type="button" aria-label="关闭提示" className="ds-chip-btn" onClick={() => setNotice(null)}><X size={14} /></button>
        </div>}
        <AssetDirectoryFilters value={filter} onChange={setFilter} counts={counts} result={result} labelOptions={labelOptions} />
        {!retryAt && !errorAt && failure}
        {!loading && !loadError && !assets.length && <p className="py-6 text-center text-[13px] text-[var(--muted)]">
          {hasFacet && counts?.pending && (filter.match || !counts.suggested) ? "清空筛选后可按名称查找。"
            : filter.match ? "没有其他建议匹配。" : hasFacet && counts?.suggested ? `没有精确匹配，可查看 ${counts.suggested} 个建议匹配的文件。`
            : filtered ? "没有符合条件的文件，请调整或清空筛选。" : "暂时没有共享文件。"}
        </p>}
        {offset > 0 && <div className="flex flex-wrap items-center gap-2">
          {pageButton("previous", `查看前 ${PAGE_SIZE} 个`)}
          {offset > PAGE_SIZE && pageButton("first", "回到开头")}
        </div>}
        {directory?.rangeChanged && <p role="status" data-asset-range="" className="text-[13px] text-[var(--muted)]">
          目录已变化，原位置已不在当前范围。现显示第 {offset + 1}–{offset + assets.length} 个文件。
        </p>}
        <AssetRows assets={assets} writable={writable} pendingDelete={pendingDelete} busy={busy}
          staleVersions={directory?.staleVersions}
          rowError={retryAt ? { id: retryAt, content: failure } : errorAt
            ? { id: errorAt, below: true, content: <>{message}{failure}</> }
            : undefined}
          onRefresh={refreshFile} onDownload={downloadFile}
          onInspect={(asset, preview) => { setPendingDelete(null); setSelected({ asset, editing: false, preview }); }}
          onEdit={asset => { setPendingDelete(null); setSelected({ asset, editing: true }); }}
          onRequestDelete={({ id, version_id }) => {
            setError(current => current?.id === id ? null : current);
            setPendingDelete({ id, version_id });
          }}
          onConfirmDelete={(asset) => void remove(asset)} onCancelDelete={() => setPendingDelete(null)}
          onUseInTask={onUseInTask} />
        {hasMore && assets.length > 0 && <div ref={loadMoreAssetsSentinel} data-infinite-sentinel="shared-assets" className="flex flex-wrap items-center gap-2">
          {pageButton("next", "加载更多")}
        </div>}
        {canCheck && (paused || longList) && <button type="button" className="ds-chip-btn min-h-11" onClick={event => {
          if (event.currentTarget === document.activeElement) {
            const last = section.current?.querySelector<HTMLButtonElement>("[data-asset-row]:last-child [data-asset-id]");
            (last ?? section.current?.querySelector<HTMLInputElement>(".asset-search input"))?.focus({ preventScroll: true });
          }
          refresh();
        }}>刷新分类</button>}
      </div>
      {selected && <SharedAssetDetailDrawer
        asset={selected.asset} writable={writable} initialEditing={selected.editing} initialPreview={selected.preview}
        onDownload={downloadFile} onRefresh={failure => refreshFile(failure, selected.asset.id)}
        listedAsset={assets.find(item => item.id === selected.asset.id)}
        onClose={reason => {
          setSelected(null);
          if (reason === "version_changed") setError({ id: selected.asset.id, message: deleteVersionChanged });
        }}
        onUpdated={updated => {
          if (!canUpdate()) return;
          setSelected({ asset: updated, editing: false });
          setReload({ assetId: updated.id });
        }}
        onUseInTask={onUseInTask}
        onDelete={busy ? undefined : remove} />}
    </section>
  );
}

function ProjectAssetDirectory({ projectId, writable }: { projectId: string; writable: boolean }) {
  const navigate = useNavigate();
  const handleUseInTask = (asset: SharedAsset) => navigate(buildUseAssetInTaskUrl(projectId, asset), {
    state: { sharedAssetInputs: [draftFromSharedAsset(asset)] },
  });
  return <AssetDirectory projectId={projectId} writable={writable} onUseInTask={handleUseInTask} />;
}

export function SharedAssetsPanel({ projectId }: { projectId: string | null }) {
  const { me } = useAuth();
  const writable = canAccessAnyScope(me, ["assets:read"]) && canAccessAnyScope(me, [projectId ? "assets:write" : "assets:manage"]) &&
    (!!projectId || !me?.auth_required || me.actor?.role === "admin" || me.actor?.scopes.includes("admin") === true);
  return <div className="ds-settings-column">
    {projectId
      ? <ProjectAssetDirectory key={projectId} projectId={projectId} writable={writable} />
      : <AssetDirectory key="platform" projectId={null} writable={writable} />}
  </div>;
}

export function FindingSharedAssets({ findingId }: { findingId: string }) {
  return <AssetDirectory key={findingId} projectId={null} findingId={findingId} writable={false} />;
}

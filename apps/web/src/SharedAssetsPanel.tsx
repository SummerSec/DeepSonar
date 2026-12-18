import { DownloadSimple, Eye, File, PencilSimple, Trash, X } from "@phosphor-icons/react";
import { assetFacets } from "@deepsonar/shared-types";
import { AssetDirectoryFilters } from "./components/AssetDirectoryFilters";
import { SharedAssetUpload } from "./components/SharedAssetUpload";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, AssetReadError, type SharedAsset, type SharedAssetDeleteResult, type SharedAssetPolicy, type SharedAssetFilter, type SharedAssetCounts } from "./api";
import { facetText, formatBytes } from "./shared-asset-display";
import { useAuth } from "./auth";
import { SharedAssetDetailDrawer } from "./components/SharedAssetDetailDrawer";
import { usePendingClassification } from "./usePendingClassification";
import { canAccessAnyScope } from "./permissions";

const PAGE_SIZE = 50;

function AssetRows({
  assets,
  writable,
  pendingDeleteId,
  busy,
  onInspect,
  rowError,
  onRefresh,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: {
  assets: SharedAsset[];
  rowError?: { id: string; content: React.ReactNode };
  writable: boolean;
  pendingDeleteId: string | null;
  busy: boolean;
  onInspect: (asset: SharedAsset, preview?: boolean) => void;
  onRefresh: () => void;
  onEdit?: (asset: SharedAsset) => void;
  onRequestDelete?: (asset: SharedAsset) => void;
  onConfirmDelete?: (asset: SharedAsset) => void;
  onCancelDelete?: () => void;
}) {
  const [downloading, setDownloading] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<{ versionId: string; error: AssetReadError } | null>(null);
  async function download(asset: SharedAsset) {
    if (downloading) return;
    setDownloading(asset.id);
    setDownloadError(null);
    try {
      await api.downloadSharedAsset(asset);
    } catch (err) {
      setDownloadError({ versionId: asset.version_id, error: AssetReadError.from(err) });
    } finally {
      setDownloading(null);
    }
  }
  if (!assets.length) return null;
  return (
    <div className="divide-y divide-[var(--line)]">
      {assets.map((asset) => {
        const summary = asset.labels_json?.summary;
        const c = asset.classification;
        const confirmed = assetFacets.map(key => facetText(c[key], c[key].length > 2)).filter(Boolean);
        const suggestions = assetFacets.map(key => facetText(c.suggestions[key], c.suggestions[key].length > 2)).filter(Boolean);
        const status = c.pending ? "待识别" : !c.domains.length && !c.suggestions.domains.length ? "领域未确定" : "";
        const labels = [...confirmed, ...(suggestions.length ? ["建议", ...suggestions] : []), status].filter(Boolean).join(" · ");
        const confirming = pendingDeleteId === asset.id;
        return (
          <div key={asset.id} data-asset-row={asset.id} className="py-3 space-y-2">
            <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
              <button
                type="button"
                data-asset-id={asset.id}
                onClick={() => onInspect(asset)}
                className="min-w-0 text-left group"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <File size={16} className="shrink-0 text-[var(--muted)]" />
                  <span className="truncate font-mono text-[13px] text-[var(--text)] group-hover:underline" title={asset.logical_key}>
                    {asset.logical_key}
                  </span>
                  <span className="ds-pill shrink-0 font-mono">v{asset.version}</span>
                </div>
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
              </button>
              <div className="flex flex-wrap items-center gap-1">
                {rowError?.id === asset.id && rowError.content}
                <button
                  type="button"
                  title="预览正文"
                  aria-label={`预览 ${asset.logical_key}`}
                  onClick={() => onInspect(asset, true)}
                  className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                >
                  <Eye size={15} />
                </button>
                {writable && onEdit && (
                  <button
                    type="button"
                    title="编辑数据"
                    aria-label={`编辑 ${asset.logical_key}`}
                    onClick={() => onEdit(asset)}
                    className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                  >
                    <PencilSimple size={15} />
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
                  {downloading === asset.id ? <span role="status">下载中…</span> : <DownloadSimple size={15} />}
                </button>
                {writable && onRequestDelete && (
                  <button
                    type="button"
                    title="删除数据"
                    aria-label={`删除 ${asset.logical_key}`}
                    onClick={() => onRequestDelete(asset)}
                    className="inline-grid min-h-11 min-w-11 place-items-center rounded-md p-2 text-[var(--muted)] hover:bg-red-400/10 hover:text-[var(--badge-failed)]"
                  >
                    <Trash size={15} />
                  </button>
                )}
              </div>
            </div>
            {downloadError?.versionId === asset.version_id && (
              <div role="alert" className="ds-inline-alert">
                {downloadError.error.message}
                {downloadError.error.action === "refresh" && (
                  <button type="button" className="ds-chip-btn" onClick={() => { setDownloadError(null); onRefresh(); }}>刷新目录</button>
                )}
              </div>
            )}
            {confirming && onConfirmDelete && onCancelDelete && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-400/30 bg-red-400/10 px-3 py-2 text-[12px]">
                <span className="text-[var(--text)]">
                  确认删除「{asset.logical_key}」？有历史引用时转为归档，否则永久删除，无法撤销。
                </span>
                <div className="flex items-center gap-1.5">
                  <button type="button" disabled={busy} onClick={() => onConfirmDelete(asset)} className="ds-primary-btn h-7 px-2.5 text-[11px] bg-red-600 hover:bg-red-500">
                    确认删除
                  </button>
                  <button type="button" disabled={busy} onClick={onCancelDelete} className="ds-chip-btn h-7 px-2.5 text-[11px]">
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

type DirectoryProps = { projectId: string | null; findingId?: string; writable: boolean };

function AssetDirectory({ projectId, findingId, writable }: DirectoryProps) {
  const platform = projectId === null && !findingId;
  const [assets, setAssets] = useState<SharedAsset[]>([]);
  const [policy, setPolicy] = useState<SharedAssetPolicy | null>(null);
  const [policyError, setPolicyError] = useState(false);
  const [filter, setFilter] = useState<SharedAssetFilter>({});
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [counts, setCounts] = useState<SharedAssetCounts | null>(null);
  const [retryMore, setRetryMore] = useState(false);
  const section = useRef<HTMLElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<{ from: Element; id?: string; revealRow?: boolean } | null>(null);
  const [loadError, setLoadError] = useState<AssetReadError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ asset: SharedAsset; editing: boolean; preview?: boolean } | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [reload, setReload] = useState<{ assetId?: string }>({});
  const directoryError = useRef<HTMLDivElement>(null);
  const previousFilter = useRef(filter);
  const loaded = useRef<{ items: SharedAsset[]; revision: string } | null>(null);
  const request = useRef(0);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    api.sharedAssetPolicy(projectId)
      .then((value) => { if (active) { setPolicy(value); setPolicyError(false); } })
      .catch(() => { if (active) setPolicyError(true); });
    return () => { active = false; };
  }, [projectId, reload]);

  const loadPage = useCallback(async (more: boolean, signal?: AbortSignal) => {
    const id = ++request.current;
    const changed = previousFilter.current !== filter;
    previousFilter.current = filter;
    if (changed) {
      loaded.current = null;
      setAssets([]);
      setCounts(null);
      setPendingDeleteId(null);
    }
    if (!signal) { setLoadError(null); setLoading(true); }
    try {
      // 只拼接同一组有序版本。遇到并发增删或换版，丢弃本次读到的页，按原条件重读一次。
      const previous = loaded.current;
      const visible = previous?.items.length ?? 0;
      const wanted = more ? visible + PAGE_SIZE : Math.max(PAGE_SIZE, visible);
      const items = more && previous ? [...previous.items] : [];
      let revision = more ? previous?.revision : undefined;
      let restarted = false;
      let nextCounts: SharedAssetCounts;
      for (;;) {
        const params = { ...filter, limit: PAGE_SIZE, offset: items.length };
        const page = findingId ? await api.findingSharedAssets(findingId, params, signal)
          : projectId ? await api.projectSharedAssets(projectId, params, signal) : await api.platformSharedAssets(params, signal);
        if (request.current !== id || signal?.aborted) return;
        if (revision !== undefined && revision !== page.result_revision) {
          if (restarted) throw new AssetReadError("目录仍在变化，请重试。", "retry");
          restarted = true;
          revision = undefined;
          items.length = 0;
          continue;
        }
        revision = page.result_revision;
        nextCounts = page.counts;
        items.push(...page.items);
        if (!page.items.length || items.length >= Math.min(wanted, nextCounts[filter.match ?? "exact"])) break;
      }
      const active = document.activeElement;
      const row = active?.closest<HTMLElement>("[data-asset-row]");
      if (active && moreButton.current === active) {
        // 页首有增删时，原行号会偏移。从最后一份仍可见的旧版本之后继续。
        let firstNew = visible;
        if (more && restarted && previous) {
          const seen = new Set(previous.items.map(item => item.version_id));
          firstNew = items.length;
          while (firstNew && !seen.has(items[firstNew - 1].version_id)) firstNew--;
        }
        if (more && items[firstNew]) {
          focusNext.current = { from: active, id: items[firstNew].id, revealRow: true };
        } else if (items.length >= nextCounts[filter.match ?? "exact"]) {
          // 重读后可能只剩一页。按钮即将移除，接续到末行，空列表回到搜索框。
          focusNext.current = { from: active, id: items.at(-1)?.id };
        }
      } else if (active && row && section.current?.contains(row) && !items.some(item => item.id === row.dataset.assetRow)) {
        // 抽屉可能早已关闭。只在当前焦点所在行将被移除时，接续到同一位置或本目录搜索框。
        const index = Array.from(row.parentElement!.children).indexOf(row);
        focusNext.current = { from: active, id: items[Math.min(index, items.length - 1)]?.id };
      }
      loaded.current = { items, revision };
      setAssets(items);
      setCounts(nextCounts);
    } catch (err) {
      if (request.current !== id || signal?.aborted) return;
      const failure = err instanceof AssetReadError ? err : new AssetReadError("目录暂时无法加载。", "retry");
      setLoadError(failure);
      setRetryMore(more && !!failure.action);
      const active = document.activeElement;
      const losingMore = active === moreButton.current && !(more && failure.action);
      const losingRow = !failure.action && active?.closest("[data-asset-row]") && section.current?.contains(active);
      if (active && (losingMore || losingRow)) focusNext.current = { from: active };
      if (!failure.action) {
        setAssets([]); setCounts(null); loaded.current = null;
        setSelected(null); setPendingDeleteId(null); setError(null); setNotice(null);
      }
    } finally { if (request.current === id) setLoading(false); }
  }, [projectId, findingId, filter]);

  useEffect(() => {
    void loadPage(false);
    return () => { request.current++; };
  }, [loadPage, reload]);

  useLayoutEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    if (!next || (document.activeElement !== document.body && document.activeElement !== next.from)) return;
    const target = next.id ? section.current?.querySelector<HTMLButtonElement>(`[data-asset-id="${next.id}"]`) : null;
    (target ?? directoryError.current ?? section.current?.querySelector<HTMLInputElement>(".asset-search input"))?.focus({ preventScroll: true });
    // 只在主动翻页时露出第一份新增文件及其按钮，后台刷新不滚动。
    if (next.revealRow) target?.closest("[data-asset-row]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [assets, loadError]);

  function refresh() { setReload({}); }
  function saved(message: string) {
    setNotice(message);
    setError(null);
    setPendingDeleteId(null);
    refresh();
  }
  function deleted(asset: SharedAsset, res: SharedAssetDeleteResult) {
    setSelected(null);
    saved(res.mode === "archived" ? "已移出目录，原引用仍可复查。" : `已删除 ${asset.logical_key}。`);
  }
  async function remove(asset: SharedAsset) {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try { deleted(asset, await api.deleteSharedAsset(asset.id)); }
    catch (err) {
      setPendingDeleteId(null);
      if (err instanceof AssetReadError) refresh();
      setError(err instanceof AssetReadError ? err.message : "删除结果尚未确认，请刷新目录。");
    } finally { setBusy(false); }
  }

  const filtered = !!(filter.query || filter.unclassified || assetFacets.some((key) => filter[key]?.length));
  const hasFacet = assetFacets.some((key) => filter[key]?.length);
  // 有筛选时，待识别文件尚未进入建议结果，即使空页也要检查。长列表不在后台反复重读多页。
  // 翻页时后端可能已完成补算。新页的待识别数归零也不能遗留首屏旧行。
  const pending = assets.some(item => item.classification.pending) || (hasFacet && !!counts?.pending);
  const canCheck = pending && !selected && !loading && !loadError && !busy && !pendingDeleteId;
  const longList = assets.length > 2 * PAGE_SIZE;
  const paused = usePendingClassification(canCheck && !longList, signal => loadPage(false, signal));
  const retryAt = loadError?.action && !retryMore && assets.some(asset => asset.id === reload.assetId) ? reload.assetId : undefined;
  const failure = loadError && !retryMore && (
    <div ref={directoryError} role="alert" tabIndex={-1}
      className={retryAt ? "order-last flex min-w-0 items-center gap-1 text-[12px] text-[var(--badge-failed)] sm:order-first" : "ds-inline-alert"}>
      {retryAt ? <span className="shrink-0 leading-4" title={loadError.message}>
        <span className="block text-[var(--muted)]">已保存</span>刷新失败<span className="sr-only">，仍显示上次加载的结果。</span>
      </span>
        : <span>{loadError.message}{counts && " 仍显示上次加载的结果。"}</span>}
      {loadError.action && <button type="button" className="ds-chip-btn shrink-0" onClick={event => {
        const row = event.currentTarget.closest("[data-asset-row]");
        (row?.querySelector<HTMLButtonElement>("[data-asset-id]") ?? section.current?.querySelector<HTMLInputElement>(".asset-search input"))?.focus({ preventScroll: true });
        void loadPage(false);
      }}>重试</button>}
    </div>
  );
  const total = counts?.[filter.match ?? "exact"];
  const hasMore = total !== undefined && assets.length < total;
  const result = loading ? "正在加载…" : total === undefined || (hasFacet && total === 0) ? "" :
    assets.length === total ? `共 ${total} 个文件` : `已加载 ${assets.length} / ${total} 个文件`;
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
        {writable && <SharedAssetUpload projectId={projectId} busy={busy} setBusy={setBusy} onSaved={saved}
          onReviewed={refresh} onStart={() => { setNotice(null); setError(null); }} />}
        {error && <div role="alert" className="ds-inline-alert">{error}</div>}
        {notice && <div role="status" className="flex items-center justify-between gap-2 break-all text-[13px]">
          {notice}<button type="button" aria-label="关闭提示" className="ds-chip-btn" onClick={() => setNotice(null)}><X size={14} /></button>
        </div>}
        <AssetDirectoryFilters value={filter} onChange={setFilter} counts={counts} result={result} />
        {!retryAt && failure}
        {!loading && !loadError && !assets.length && <p className="py-6 text-center text-[13px] text-[var(--muted)]">
          {pending && hasFacet && (filter.match || !counts?.suggested) ? "有文件待识别，建议匹配可能更新。"
            : filter.match ? "没有其他建议匹配。" : hasFacet && counts?.suggested ? `没有精确匹配，可查看 ${counts.suggested} 个建议匹配的文件。`
            : filtered ? "没有符合条件的文件，请调整或清空筛选。" : "暂时没有共享文件。"}
        </p>}
        <AssetRows assets={assets} writable={writable} pendingDeleteId={pendingDeleteId} busy={busy}
          rowError={retryAt ? { id: retryAt, content: failure } : undefined}
          onRefresh={refresh} onInspect={(asset, preview) => setSelected({ asset, editing: false, preview })}
          onEdit={(asset) => setSelected({ asset, editing: true })}
          onRequestDelete={(asset) => setPendingDeleteId((cur) => cur === asset.id ? null : asset.id)}
          onConfirmDelete={(asset) => void remove(asset)} onCancelDelete={() => setPendingDeleteId(null)} />
        {hasMore && (!loadError || retryMore) && assets.length > 0 && <div className="flex flex-wrap items-center gap-2">
          <button ref={moreButton} type="button" aria-disabled={loading || busy}
            onClick={() => { if (!loading && !busy) void loadPage(true); }} className="ds-chip-btn min-h-11">
            {loading ? "加载中…" : loadError ? "重试" : "加载更多"}
          </button>
          {loadError && <span role="alert" className="ds-inline-alert flex-1">{loadError.message} 仍显示上次加载的结果。</span>}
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
        onRefresh={(clear) => {
          if (clear) { setAssets([]); setCounts(null); loaded.current = null; setPendingDeleteId(null); setNotice(null); }
          refresh();
        }}
        onClose={() => setSelected(null)}
        onUpdated={(updated) => { setSelected({ asset: updated, editing: false }); setReload({ assetId: updated.id }); }}
        onDeleted={(res) => deleted(selected.asset, res)} />}
    </section>
  );
}

export function SharedAssetsPanel({ projectId }: { projectId: string | null }) {
  const { me } = useAuth();
  const writable = canAccessAnyScope(me, ["assets:read"]) && canAccessAnyScope(me, [projectId ? "assets:write" : "assets:manage"]) &&
    (!!projectId || !me?.auth_required || me.actor?.role === "admin" || me.actor?.scopes.includes("admin") === true);
  return <div className="ds-settings-column">
    <AssetDirectory key={projectId ?? "platform"} projectId={projectId} writable={writable} />
  </div>;
}

export function FindingSharedAssets({ findingId }: { findingId: string }) {
  return <AssetDirectory key={findingId} projectId={null} findingId={findingId} writable={false} />;
}

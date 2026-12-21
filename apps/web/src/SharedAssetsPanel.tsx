import { DownloadSimple, Eye, FileArrowUp, LockSimple, MagnifyingGlass, PencilSimple, SpinnerGap, Trash, X } from "@phosphor-icons/react";
import { Target } from "kubai-icons-react";
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, AssetReadError, type SharedAsset, type SharedAssetDeleteResult, type SharedAssetPolicy } from "./api";
import { formatBytes } from "./shared-asset-display";
import { useAuth } from "./auth";
import { SharedAssetDetailDrawer } from "./components/SharedAssetDetailDrawer";
import { canAccessAnyScope } from "./permissions";
import { buildUseAssetInTaskUrl, draftFromSharedAsset } from "./task-shared-asset-inputs";

const PAGE_SIZE = 50;

function AssetRows({
  assets,
  writable,
  pendingDeleteId,
  busy,
  onInspect,
  onRefresh,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onUseInTask,
}: {
  assets: SharedAsset[];
  writable: boolean;
  pendingDeleteId: string | null;
  busy: boolean;
  onInspect: (asset: SharedAsset) => void;
  onRefresh: () => void;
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
      await api.downloadSharedAsset(asset);
    } catch (err) {
      setDownloadError({ versionId: asset.version_id, error: AssetReadError.from(err) });
    } finally {
      setDownloading(null);
    }
  }
  if (!assets.length) return <p className="py-6 text-center text-[13px] text-[var(--muted)]">暂无数据文件</p>;
  return (
    <div className="divide-y divide-[var(--line)]">
      {assets.map((asset) => {
        const summary = asset.labels_json?.summary;
        const confirming = pendingDeleteId === asset.id;
        return (
          <div key={asset.id} className="py-3 space-y-2">
            <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
              <button
                type="button"
                onClick={() => onInspect(asset)}
                className="min-w-0 text-left group"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <LockSimple size={13} className="shrink-0 text-[var(--muted)]" />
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
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-[var(--muted)]">
                  <span>{asset.scope_type}</span><span>{asset.origin}</span><span>{formatBytes(Number(asset.bytes))}</span>
                  <span title={asset.content_sha256}>sha256:{asset.content_sha256.slice(0, 10)}</span>
                  {asset.created_by_job_id && <span title={asset.created_by_job_id}>job:{asset.created_by_job_id.slice(0, 8)}</span>}
                </div>
              </button>
              <div className="flex items-center gap-1">
                {onUseInTask && (
                  <button
                    type="button"
                    onClick={() => onUseInTask(asset)}
                    className="ds-chip-btn h-8 px-2.5 text-[11px]"
                  >
                    <Target size={13} trigger="auto" />用于任务
                  </button>
                )}
                <button
                  type="button"
                  title="预览与查看"
                  aria-label={`预览 ${asset.logical_key}`}
                  onClick={() => onInspect(asset)}
                  className="rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                >
                  <Eye size={15} />
                </button>
                {writable && onEdit && (
                  <button
                    type="button"
                    title="编辑数据"
                    aria-label={`编辑 ${asset.logical_key}`}
                    onClick={() => onEdit(asset)}
                    className="rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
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
                  className="rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                >
                  {downloading === asset.id ? <span role="status">下载中…</span> : <DownloadSimple size={15} />}
                </button>
                {writable && onRequestDelete && (
                  <button
                    type="button"
                    title="删除数据"
                    aria-label={`删除 ${asset.logical_key}`}
                    onClick={() => onRequestDelete(asset)}
                    className="rounded-md p-2 text-[var(--muted)] hover:bg-red-400/10 hover:text-[var(--badge-failed)]"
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
                  确认删除「{asset.logical_key}」？活跃列表与后续任务不再挂载；已有历史引用时自动转为归档。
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

export function SharedAssetsPanel({ projectId }: { projectId: string | null }) {
  const { me } = useAuth();
  const navigate = useNavigate();
  const platform = projectId === null;
  const handleUseInTask = projectId
    ? (asset: SharedAsset) => navigate(buildUseAssetInTaskUrl(projectId, asset), {
        state: { sharedAssetInputs: [draftFromSharedAsset(asset)] },
      })
    : undefined;
  const writable = canAccessAnyScope(me, [platform ? "assets:manage" : "assets:write"]);
  const [assets, setAssets] = useState<SharedAsset[]>([]);
  const [policy, setPolicy] = useState<SharedAssetPolicy | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState("");
  const [summary, setSummary] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ asset: SharedAsset; editing: boolean } | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const loadPage = useCallback(async (offset: number, replace: boolean, searchQuery: string) => {
    setError(null);
    try {
      const params = { limit: PAGE_SIZE, offset, ...(searchQuery ? { query: searchQuery } : {}) };
      const page = platform
        ? await api.platformSharedAssets(params)
        : await api.projectSharedAssets(projectId, params);
      setAssets((current) => replace ? page.items : [...current, ...page.items]);
      setHasMore(page.items.length === PAGE_SIZE);
      if (projectId && replace && !searchQuery) setPolicy(await api.sharedAssetPolicy(projectId));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [platform, projectId]);

  useEffect(() => { void loadPage(0, true, appliedQuery); }, [loadPage, appliedQuery]);

  const submit = async () => {
    if (!file || !key.trim()) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const labels = summary.trim() ? { summary: summary.trim() } : undefined;
      if (platform) await api.uploadPlatformSharedAsset(file, key.trim(), labels);
      else await api.uploadProjectSharedAsset(projectId, file, key.trim(), labels);
      setFile(null); setKey(""); setSummary("");
      setNotice("已上传数据文件。");
      await loadPage(0, true, appliedQuery);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };

  const handleDeleteAsset = async (asset: SharedAsset) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const res: SharedAssetDeleteResult = await api.deleteSharedAsset(asset.id);
      setPendingDeleteId(null);
      if (selected?.asset.id === asset.id) setSelected(null);
      setNotice(res.mode === "archived" ? (res.reason ?? "已转为归档并移出活跃列表。") : `已删除 ${asset.logical_key}。`);
      await loadPage(0, true, appliedQuery);
    } catch (e) {
      if (e instanceof AssetReadError) {
        setPendingDeleteId(null);
        await loadPage(0, true, appliedQuery);
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };

  const refresh = () => { setSelected(null); void loadPage(0, true, appliedQuery); };
  return (
    <div className="ds-settings-column">
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h2 className="ds-surface-title">{platform ? "平台共享数据" : "项目数据"}</h2>
          {projectId && policy && (
            <label className="ds-check-label text-[13px]">
              <input
                type="checkbox"
                checked={policy.platform_enabled}
                disabled={!writable || busy}
                onChange={async (event) => {
                  setBusy(true);
                  try { setPolicy(await api.updateSharedAssetPolicy(projectId, event.target.checked)); }
                  catch (e) { setError(e instanceof Error ? e.message : String(e)); }
                  finally { setBusy(false); }
                }}
              />
              启用平台共享数据
            </label>
          )}
        </div>
        <div className="ds-surface-body">
          {error && <div role="alert" className="ds-inline-alert">{error}</div>}
          {notice && <div role="status" className="rounded-lg border border-[var(--line)] bg-[var(--surface-tint)] px-3 py-2 text-[12px] text-[var(--text)]">{notice}</div>}
          {writable && (
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
              <label className="ds-field">
                <span className="ds-field-label">文件</span>
                <input
                  type="file"
                  disabled={busy}
                  onChange={(event) => {
                    const selectedFile = event.target.files?.[0] ?? null;
                    setFile(selectedFile);
                    if (selectedFile && !key) setKey(selectedFile.name);
                  }}
                  className="theme-input-surface ds-input text-[12px] file:mr-3 file:rounded-md file:border-0 file:bg-[var(--surface-tint-strong)] file:px-2.5 file:py-1 file:text-[var(--text)]"
                />
              </label>
              <label className="ds-field">
                <span className="ds-field-label">逻辑路径</span>
                <input
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  placeholder="scripts/reproduce.sh"
                  className="theme-input-surface ds-input ds-input-mono"
                />
              </label>
              <label className="ds-field">
                <span className="ds-field-label">摘要（非必填）</span>
                <input
                  value={summary}
                  maxLength={200}
                  onChange={(event) => setSummary(event.target.value)}
                  placeholder="用途或内容简述，便于检索"
                  className="theme-input-surface ds-input"
                />
              </label>
              <button
                type="button"
                disabled={!file || !key.trim() || busy}
                onClick={() => void submit()}
                className="ds-primary-btn h-10"
              >
                {busy ? <SpinnerGap size={15} className="animate-spin" /> : <FileArrowUp size={15} />}上传
              </button>
            </div>
          )}

          <form
            className={`flex flex-wrap items-center gap-2 ${writable ? "ds-divider-top pt-3" : ""}`}
            onSubmit={(event) => { event.preventDefault(); setAppliedQuery(queryInput.trim()); }}
          >
            <div className="relative flex-1 min-w-[200px]">
              <MagnifyingGlass size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
              <input
                value={queryInput}
                onChange={(event) => setQueryInput(event.target.value)}
                placeholder="按路径、摘要或标签搜索数据文件"
                className="theme-input-surface ds-input pl-8 pr-8"
              />
              {queryInput && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => { setQueryInput(""); setAppliedQuery(""); }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)] hover:text-[var(--text)]"
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <button type="submit" disabled={busy} className="ds-chip-btn h-9">搜索</button>
          </form>

          <AssetRows
            assets={assets}
            writable={writable}
            pendingDeleteId={pendingDeleteId}
            busy={busy}
            onRefresh={refresh}
            onInspect={(asset) => setSelected({ asset, editing: false })}
            onEdit={(asset) => setSelected({ asset, editing: true })}
            onRequestDelete={(asset) => setPendingDeleteId((cur) => cur === asset.id ? null : asset.id)}
            onConfirmDelete={(asset) => void handleDeleteAsset(asset)}
            onCancelDelete={() => setPendingDeleteId(null)}
            onUseInTask={handleUseInTask}
          />

          {hasMore && (
            <div>
              <button
                type="button"
                disabled={busy}
                onClick={() => { setBusy(true); void loadPage(assets.length, false, appliedQuery).finally(() => setBusy(false)); }}
                className="ds-chip-btn"
              >
                加载更多
              </button>
            </div>
          )}
        </div>
      </section>

      {selected && (
        <SharedAssetDetailDrawer
          asset={selected.asset}
          writable={writable}
          initialEditing={selected.editing}
          onRefresh={refresh}
          onClose={() => setSelected(null)}
          onUseInTask={handleUseInTask}
          onUpdated={(updated) => {
            setSelected({ asset: updated, editing: false });
            setNotice(`已保存 ${updated.logical_key}（v${updated.version}）。`);
            void loadPage(0, true, appliedQuery);
          }}
          onDeleted={(res) => {
            const keyLabel = selected.asset.logical_key;
            setSelected(null);
            setNotice(res.mode === "archived" ? (res.reason ?? "已转为归档并移出活跃列表。") : `已删除 ${keyLabel}。`);
            void loadPage(0, true, appliedQuery);
          }}
        />
      )}
    </div>
  );
}

export function FindingSharedAssets({ findingId }: { findingId: string }) {
  const [assets, setAssets] = useState<SharedAsset[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SharedAsset | null>(null);
  const loadPage = useCallback(async (offset: number, replace: boolean, isLive: () => boolean = () => true) => {
    setBusy(true); setError(null);
    try {
      const page = await api.findingSharedAssets(findingId, { limit: PAGE_SIZE, offset });
      if (!isLive()) return;
      setAssets((current) => replace ? page.items : [...current, ...page.items]);
      setHasMore(page.items.length === PAGE_SIZE);
    } catch (e) { if (isLive()) setError(String(e)); } finally { if (isLive()) setBusy(false); }
  }, [findingId]);
  const refresh = () => { setSelected(null); void loadPage(0, true); };
  useEffect(() => { let live = true; void loadPage(0, true, () => live); return () => { live = false; }; }, [loadPage]);
  return (
    <section className="mt-6" aria-label="Finding 只读工作包">
      <div className="mb-2 flex items-center gap-2">
        <LockSimple size={14} className="text-zinc-500" />
        <h3 className="text-[13px] font-medium text-zinc-200">只读工作包</h3>
        <span className="font-mono text-[10px] text-zinc-600">{assets.length}</span>
      </div>
      {error ? (
        <p role="alert" className="text-[11px] text-red-300">{error}</p>
      ) : (
        <>
          <AssetRows
            assets={assets}
            writable={false}
            pendingDeleteId={null}
            busy={false}
            onRefresh={refresh}
            onInspect={(asset) => setSelected(asset)}
          />
          {hasMore && (
            <button type="button" disabled={busy} onClick={() => void loadPage(assets.length, false)} className="mt-2 inline-flex h-8 items-center rounded-md border border-ink-700 px-3 text-[11px] text-zinc-400 disabled:opacity-40">
              {busy ? "加载中" : "加载更多"}
            </button>
          )}
        </>
      )}
      {selected && (
        <SharedAssetDetailDrawer
          asset={selected}
          writable={false}
          onRefresh={refresh}
          onClose={() => setSelected(null)}
          onUpdated={() => {}}
          onDeleted={() => {}}
        />
      )}
    </section>
  );
}

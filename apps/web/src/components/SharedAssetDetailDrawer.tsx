import { Check, DownloadSimple, PencilSimple, SpinnerGap, Trash, X } from "@phosphor-icons/react";
import { Target } from "kubai-icons-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api, AssetReadError, type SharedAsset, type SharedAssetDeleteResult, type SharedAssetPreview } from "../api";
import { formatBytes } from "../shared-asset-display";
import { MarkdownView } from "../MarkdownView";

function formatJsonPreview(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function SharedAssetDetailDrawer({
  asset,
  writable,
  initialEditing = false,
  onClose,
  onRefresh,
  onUpdated,
  onDeleted,
  onUseInTask,
}: {
  asset: SharedAsset;
  writable: boolean;
  initialEditing?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onUpdated: (updated: SharedAsset) => void;
  onDeleted: (result: SharedAssetDeleteResult) => void;
  onUseInTask?: (asset: SharedAsset) => void;
}) {
  const [preview, setPreview] = useState<SharedAssetPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [readError, setReadError] = useState<AssetReadError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawMarkdown, setRawMarkdown] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftSummary, setDraftSummary] = useState(asset.labels_json?.summary ?? "");
  const [draftContent, setDraftContent] = useState("");
  const [downloading, setDownloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setPreview(null);
    setReadError(null);
    setError(null);
    setConfirmDelete(false);
    setDraftSummary(asset.labels_json?.summary ?? "");
    api.previewSharedAsset(asset)
      .then((res) => {
        if (!active) return;
        setPreview(res);
        setDraftContent(res.content ?? "");
        setEditing(Boolean(initialEditing && writable));
      })
      .catch((err) => { if (active) setReadError(AssetReadError.from(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [asset, initialEditing, writable, retry]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const canEditContent = Boolean(writable && preview?.previewable && !preview.truncated);

  async function download() {
    if (downloading) return;
    setDownloading(true);
    setReadError(null);
    try {
      await api.downloadSharedAsset(asset);
    } catch (err) {
      const failure = AssetReadError.from(err);
      if (failure.action !== "retry") setPreview(null);
      setReadError(failure);
    } finally {
      setDownloading(false);
    }
  }

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateSharedAsset(asset.id, {
        expected_version: asset.version,
        expected_metadata_etag: asset.metadata_etag,
        summary: draftSummary.trim() || null,
        ...(canEditContent ? { content: draftContent } : {}),
      });
      setEditing(false);
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      const result = await api.deleteSharedAsset(asset.id);
      onDeleted(result);
    } catch (err) {
      if (err instanceof AssetReadError) {
        setConfirmDelete(false);
        setPreview(null);
        setReadError(err);
      } else setError(err instanceof Error ? err.message : String(err));
      setDeleting(false);
    }
  };

  const extraLabels = Object.entries(asset.labels_json ?? {}).filter(([key]) => key !== "summary");

  return createPortal(
    <div
      className="theme-overlay fixed inset-0 z-50 flex justify-end backdrop-blur-[2px]"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`数据详情 ${asset.logical_key}`}
        className="theme-drawer flex h-full w-full max-w-[820px] flex-col border-l border-[var(--line)] text-[var(--text)] shadow-2xl"
      >
        <div className="theme-drawer-header flex items-start justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="break-all font-mono text-[14px] font-semibold text-[var(--text)]">{asset.logical_key}</h3>
              <span className="ds-pill font-mono">v{asset.version}</span>
              <span className="ds-pill font-mono">{asset.scope_type}</span>
              <span className="ds-pill font-mono">{asset.origin}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-[var(--muted)]">
              <span>{asset.content_type}</span>
              <span>{formatBytes(Number(asset.bytes))}</span>
              <span title={asset.content_sha256}>sha256:{asset.content_sha256.slice(0, 12)}</span>
              {asset.created_by_job_id && <span title={asset.created_by_job_id}>job:{asset.created_by_job_id.slice(0, 8)}</span>}
              {(asset.updated_at ?? asset.created_at) && (
                <span>更新：{new Date(asset.updated_at ?? asset.created_at).toLocaleString()}</span>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onUseInTask && !editing && (
              <button type="button" onClick={() => onUseInTask(asset)} className="ds-chip-btn">
                <Target size={14} trigger="auto" />用于任务
              </button>
            )}
            {writable && preview && !editing && (
              <button type="button" onClick={() => setEditing(true)} className="ds-chip-btn">
                <PencilSimple size={14} />编辑
              </button>
            )}
            {preview && (
              <button type="button" aria-disabled={downloading} onClick={() => void download()} className="ds-chip-btn">
                <DownloadSimple size={14} />{downloading ? "下载中…" : readError?.action === "retry" ? "重试下载" : "下载"}
              </button>
            )}
            {writable && preview && (
              <button
                type="button"
                onClick={() => setConfirmDelete((current) => !current)}
                className="ds-chip-btn text-[var(--badge-failed)]"
              >
                <Trash size={14} />删除
              </button>
            )}
            <button
              type="button"
              aria-label="关闭抽屉"
              onClick={onClose}
              className="rounded-md p-2 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {error && <div role="alert" className="ds-inline-alert">{error}</div>}

          {readError && <div role="alert" className="ds-inline-alert">{readError.message}</div>}
          {confirmDelete && preview && (
            <div className="rounded-xl border border-red-400/30 bg-red-400/10 p-3.5 text-[13px]">
              <p className="font-medium text-[var(--text)]">确认删除「{asset.logical_key}」？</p>
              <p className="mt-1 text-[12px] text-[var(--muted)]">
                删除后会移出活跃数据列表，后续任务不再挂载；若该文件已被历史任务或人工消息引用，将转为归档以保留追溯记录。
              </p>
              <div className="mt-3 flex items-center gap-2">
                <button type="button" disabled={deleting} onClick={() => void handleDelete()} className="ds-primary-btn bg-red-600 hover:bg-red-500">
                  {deleting ? <SpinnerGap size={14} className="animate-spin" /> : <Trash size={14} />}确认删除
                </button>
                <button type="button" disabled={deleting} onClick={() => setConfirmDelete(false)} className="ds-chip-btn">取消</button>
              </div>
            </div>
          )}

          {preview && !editing && (asset.labels_json?.summary || extraLabels.length > 0) && (
            <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-3 text-[12px] space-y-1.5">
              {asset.labels_json?.summary && (
                <div>
                  <span className="text-[var(--muted)]">摘要：</span>
                  <span className="text-[var(--text)]">{asset.labels_json.summary}</span>
                </div>
              )}
              {extraLabels.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {extraLabels.map(([k, v]) => (
                    <span key={k} className="ds-pill font-mono">{k}={v}</span>
                  ))}
                </div>
              )}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-[var(--muted)]">
              <SpinnerGap size={16} className="animate-spin" />正在加载预览…
            </div>
          ) : !preview ? (
            readError?.action === "refresh" ? <button type="button" className="ds-chip-btn" onClick={onRefresh}>刷新目录</button>
              : readError?.action === "retry" && <button type="button" className="ds-chip-btn" onClick={() => setRetry(n => n + 1)}>重新查阅</button>
          ) : editing ? (
            <div className="space-y-3">
              <label className="ds-field">
                <span className="ds-field-label">摘要（非必填，最多 200 字，便于 Agent 与人工检索）</span>
                <input
                  value={draftSummary}
                  maxLength={200}
                  disabled={saving}
                  onChange={(event) => setDraftSummary(event.target.value)}
                  placeholder="简述文件用途、范围或关键内容"
                  className="theme-input-surface ds-input"
                />
              </label>
              {canEditContent ? (
                <label className="ds-field">
                  <span className="ds-field-label">文件内容（保存后追加新版本 v{asset.version + 1}，旧版本保留不可变）</span>
                  <textarea
                    value={draftContent}
                    disabled={saving}
                    rows={18}
                    onChange={(event) => setDraftContent(event.target.value)}
                    className="theme-input-surface ds-input ds-input-mono min-h-[320px] leading-relaxed"
                  />
                </label>
              ) : (
                <p className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-3 text-[12px] text-[var(--muted)]">
                  {preview?.truncated
                    ? "该文件超过 128 KB 预览上限，在线编辑仅支持更新摘要；如需修改正文请下载后重新上传。"
                    : "该文件为二进制或压缩包，在线编辑仅支持更新摘要。"}
                </p>
              )}
              <div className="flex items-center gap-2">
                <button type="button" disabled={saving} onClick={() => void handleSave()} className="ds-primary-btn">
                  {saving ? <SpinnerGap size={14} className="animate-spin" /> : <Check size={14} />}保存修改
                </button>
                <button type="button" disabled={saving} onClick={() => { setEditing(false); setError(null); }} className="ds-chip-btn">
                  取消
                </button>
              </div>
            </div>
          ) : preview?.previewable ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--muted)]">
                <span>
                  {preview.truncated
                    ? `仅预览前 ${formatBytes(preview.preview_bytes)}（总计 ${formatBytes(preview.total_bytes)}），完整内容请下载查看`
                    : `完整文本预览（${formatBytes(preview.preview_bytes)}）`}
                </span>
                {preview.format === "markdown" && (
                  <button type="button" onClick={() => setRawMarkdown((value) => !value)} className="ds-chip-btn text-[11px]">
                    {rawMarkdown ? "切换渲染视图" : "查看 Markdown 原文"}
                  </button>
                )}
              </div>
              {preview.format === "markdown" && !rawMarkdown ? (
                <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-4">
                  <MarkdownView markdown={preview.content ?? ""} />
                </div>
              ) : (
                <pre className="max-h-[68vh] overflow-auto rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-4 font-mono text-[12px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words">
                  {preview.format === "json" && !preview.truncated
                    ? formatJsonPreview(preview.content ?? "")
                    : (preview.content ?? "")}
                </pre>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-6 text-center space-y-3">
              <p className="text-[13px] text-[var(--muted)]">{preview?.reason ?? "该文件不支持在线预览，请下载查看。"}</p>
              <button type="button" aria-disabled={downloading} onClick={() => void download()} className="ds-primary-btn">
                <DownloadSimple size={15} />下载完整文件（{formatBytes(Number(asset.bytes))}）
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

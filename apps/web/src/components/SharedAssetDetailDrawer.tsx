import { Check, DownloadSimple, FileArrowUp, PencilSimple, SpinnerGap, Trash, X } from "@phosphor-icons/react";
import { Target } from "kubai-icons-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, AssetReadError, AssetUnavailableError, type SavedAsset, type SharedAsset, type SharedAssetPreview } from "../api";
import {
  artifactRoleLabels, classificationSourceLabels, facetText, formatBytes, needsAssetReview,
  originLabels, retentionHoldReasonLabels, usageStatusLabel, versionResult, writeFailure,
} from "../shared-asset-display";
import { formatDate } from "../ui";
import { AssetClassificationView } from "./AssetClassificationView";
import { MarkdownView } from "../MarkdownView";

function formatJsonPreview(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function SharedAssetDetailDrawer({
  asset: row,
  listedAsset,
  writable,
  initialEditing = false,
  initialPreview = false,
  onClose,
  onDownload,
  onRefresh,
  onUpdated,
  onDelete,
  onUseInTask,
}: {
  asset: SharedAsset;
  listedAsset?: SharedAsset;
  writable: boolean;
  initialEditing?: boolean;
  initialPreview?: boolean;
  onClose: (reason?: "version_changed") => void;
  onDownload: (asset: SharedAsset) => Promise<void>;
  onRefresh: (unavailable?: AssetReadError) => void;
  onUpdated: (updated: SharedAsset) => void;
  onDelete: ((asset: SharedAsset) => Promise<void>) | undefined;
  onUseInTask?: (asset: SharedAsset) => void;
}) {
  const [details, setDetails] = useState<SavedAsset | null>(null);
  const [preview, setPreview] = useState<SharedAssetPreview | null>(null);
  const [wantBody, setWantBody] = useState(initialPreview);
  const [bodyError, setBodyError] = useState<AssetReadError | null>(null);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [readError, setReadError] = useState<AssetReadError | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rawMarkdown, setRawMarkdown] = useState(false);
  const [mode, setMode] = useState<"view" | "text" | "classification" | "file" | { deleting: SharedAsset }>(
    initialEditing && writable ? "text" : "view",
  );
  const [draftSummary, setDraftSummary] = useState(row.labels_json?.summary ?? "");
  const [draftContent, setDraftContent] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editing = mode === "text";
  const asset = details ?? row;
  const reviewHeld = Boolean(asset.review_hold || listedAsset?.review_hold);
  const deleteDisabled = saving || !onDelete || reviewHeld;
  const deleting = typeof mode === "object" ? mode.deleting : null;
  // 详情可能比目录新。已发出的删除由事务裁定，未提交的旧确认立即撤销。
  const staleDelete = deleting && (deleting.version_id !== asset.version_id ||
    listedAsset && listedAsset.version >= deleting.version && listedAsset.version_id !== deleting.version_id);
  useLayoutEffect(() => {
    if (!deleting || saving) return;
    if (staleDelete) onClose("version_changed");
    else if (reviewHeld) {
      setMode("view");
      heading.current?.focus({ preventScroll: true });
    }
  }, [deleting, staleDelete, reviewHeld, saving, onClose]);
  const canEditContent = Boolean(writable && preview?.previewable && !preview.truncated);
  const changedText = draftContent !== (preview?.content ?? "");
  const changedSummary = draftSummary.trim() !== (asset.labels_json?.summary ?? "");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setReadError(null);
    const controller = new AbortController();
    api.sharedAssetDetails(row.id, controller.signal)
      .then((res) => {
        if (!active) return;
        setDetails(res);
        setDraftSummary(res.labels_json.summary ?? "");
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof AssetUnavailableError) onRefresh(err);
        else setReadError(AssetReadError.from(err));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [row.id, retry]);

  useEffect(() => {
    if (!details || !wantBody || preview?.version_id === details.version_id) return;
    let active = true;
    const controller = new AbortController();
    api.previewSharedAsset(details, controller.signal)
      .then((res) => {
        if (!active) return;
        setPreview(res);
        setDraftContent(res.content ?? "");
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof AssetUnavailableError) return onRefresh(err);
        setWantBody(false);
        setBodyError(AssetReadError.from(err));
      });
    return () => { active = false; controller.abort(); };
  }, [details, wantBody, preview?.version_id]);

  useEffect(() => {
    const previous = document.activeElement;
    const directory = previous?.closest(".asset-directory");
    heading.current?.focus({ preventScroll: true });
    return () => {
      // 采纳建议后，原来的文件可能已移出筛选结果。
      if (document.activeElement !== document.body) return;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      else directory?.querySelector<HTMLInputElement>(".asset-search input")?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (saving) heading.current?.focus({ preventScroll: true });
    else if (error) panel.current?.querySelector<HTMLElement>("[role=alert]")?.focus();
  }, [saving, error]);

  useEffect(() => {
    // 请求期间若已移到摘要或其他操作，不抢走焦点。
    if (document.activeElement !== heading.current) return;
    if (bodyError) panel.current?.querySelector<HTMLElement>("[role=alert][tabindex]")?.focus();
    else if (preview && editing) panel.current?.querySelector("textarea")?.focus();
  }, [preview, editing, bodyError]);

  function selectMode(next: typeof mode) {
    setError(""); setNotice(""); setConflict(false); setReviewing(false);
    setMode(next);
    if (next !== "text") setWantBody(false);
    if (next !== "view") setBodyError(null);
    setFile(null);
    setDraftContent(preview?.content ?? "");
    setDraftSummary(asset.labels_json?.summary ?? "");
    heading.current?.focus({ preventScroll: true });
  }

  function close() {
    if (saving) return;
    if (mode === "view") onClose();
    else selectMode("view");
  }

  function onKey(event: React.KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if ((editing && (changedText || changedSummary)) || file || mode === "classification") {
        setNotice("修改仍保留。选择“取消”可放弃修改。");
      } else close();
    }
    if (event.key !== "Tab") return;
    const targets = panel.current?.querySelectorAll<HTMLElement>(
      "button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),summary",
    );
    if (!targets?.length) { event.preventDefault(); heading.current?.focus(); return; }
    const first = targets[0], last = targets[targets.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === heading.current)) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  async function reviewLatest(readBody = false) {
    if (saving) return;
    setSaving(true);
    try {
      const latest = await api.sharedAssetDetails(row.id);
      const body = changedText || readBody ? await api.previewSharedAsset(latest)
        : preview?.version_id === latest.version_id ? preview : null;
      if (!changedText) setDraftContent(body?.content ?? "");
      if (!changedSummary) setDraftSummary(latest.labels_json?.summary ?? "");
      setDetails(latest);
      setPreview(body);
      setWantBody(false);
      setBodyError(null);
      setError(""); setReadError(null); setConflict(false); setReviewing(mode !== "view" && (!readBody || changedSummary));
      onRefresh();
    } catch (err) {
      if (err instanceof AssetUnavailableError) onRefresh(err);
      else setError(AssetReadError.from(err).message);
    } finally { setSaving(false); }
  }

  async function save(write: () => Promise<SavedAsset>, message: string) {
    if (!writable || !details || saving || conflict) return;
    setSaving(true);
    setError(""); setNotice("");
    try {
      const updated = await write();
      if (!panel.current) return;
      selectMode("view");
      setDetails(updated);
      if (updated.version_id !== details.version_id) {
        setPreview(null);
        setDraftContent("");
      }
      setNotice(message || versionResult(asset.version, updated.version));
      onUpdated(updated);
      return updated;
    } catch (err) {
      if (err instanceof AssetUnavailableError) { onRefresh(err); return; }
      setError(writeFailure(err));
      setConflict(needsAssetReview(err));
    } finally { setSaving(false); }
  }

  function handleSave() {
    void save(() => api.updateSharedAsset(asset.id, {
      expected_version: asset.version, expected_metadata_etag: asset.metadata_etag,
      ...(changedSummary ? { summary: draftSummary.trim() || null } : {}),
      ...(canEditContent && changedText ? { content: draftContent } : {}),
    }), changedText ? "" : "摘要已保存，文件版本不变。");
  }

  async function download() {
    if (downloading) return;
    setDownloading(true);
    setReadError(null);
    try { await onDownload(asset); }
    catch (err) {
      if (err instanceof AssetUnavailableError) return onRefresh(err);
      const failure = AssetReadError.from(err);
      if (failure.action !== "retry") {
        setWantBody(false);
        setPreview(null);
        setDraftContent("");
      }
      setReadError(failure);
    } finally { setDownloading(false); }
  }

  async function handleDelete() {
    if (deleteDisabled || !deleting || staleDelete) return;
    setSaving(true); setError("");
    try { await onDelete(deleting); }
    finally { setSaving(false); }
  }

  const bodyAction = wantBody ? (
    <p className="flex flex-wrap items-center gap-2 text-[13px]">
      <span role="status">正在加载正文…</span>
      <button type="button" className="ds-chip-btn min-h-11" onClick={() => {
        heading.current?.focus({ preventScroll: true });
        setWantBody(false);
      }}>{editing ? "取消读取" : "取消预览"}</button>
    </p>
  ) :
    bodyError?.action === "refresh" ? (
      <button type="button" className="ds-chip-btn min-h-11" disabled={saving || conflict} onClick={() => void reviewLatest(true)}>
        {saving ? "读取中…" : "刷新并读取正文"}
      </button>
    ) : bodyError && !bodyError.action ? null :
    <button type="button" className="ds-chip-btn min-h-11" disabled={saving || conflict}
      onClick={() => { heading.current?.focus({ preventScroll: true }); setBodyError(null); setWantBody(true); }}>
      {bodyError ? "重新读取正文" : editing ? "编辑正文" : "预览正文"}
    </button>;
  const bodyView = mode !== "view" ? null : !preview ? bodyAction : preview.previewable ? (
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
  );

  // 直接预览时，先等正文或错误就位，避免把正在阅读的分类推到屏幕外。
  const showInfo = details && mode === "view" && (!initialPreview || !wantBody || !!preview);
  const actionsDisabled = !details || saving || downloading;
  const canPromote = writable && asset.scope_type === "project" && asset.lifecycle === "canvas_artifact" && asset.status === "active";
  const extraLabels = Object.entries(asset.labels_json ?? {}).filter(([key]) => key !== "summary");

  return createPortal(
    <div
      className="theme-overlay fixed inset-0 z-50 flex justify-end backdrop-blur-[2px]"
      onClick={(event) => { if (event.target === event.currentTarget && mode === "view") close(); }}
    >
      <div
        ref={panel}
        onKeyDown={onKey}
        role="dialog"
        aria-modal="true"
        aria-label={`数据详情 ${asset.logical_key}`}
        className="asset-directory theme-drawer flex h-full w-full max-w-[820px] flex-col border-l border-[var(--line)] text-[var(--text)] shadow-2xl"
      >
        <div className="theme-drawer-header border-b border-[var(--line)] px-5 py-4">
          <div className="flex min-w-0 items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 ref={heading} tabIndex={-1} className="break-all text-[16px] font-semibold outline-none">{asset.logical_key}</h3>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-[var(--muted)]">
                <span>第 {asset.version} 版</span>
                <span>{formatBytes(Number(asset.bytes))}</span>
                <span>{{ project: "项目文件", platform: "平台文件", finding: "只读工作包" }[asset.scope_type]}</span>
                {asset.lifecycle && <span>{asset.lifecycle === "canvas_artifact" ? "画布工件" : "复用资产"}</span>}
                {asset.artifact_role && asset.artifact_role !== "other" && <span>{artifactRoleLabels[asset.artifact_role]}</span>}
                <span>{classificationSourceLabels[asset.classification.source]}分类</span>
                {(asset.reuse_heat ?? 0) > 0 && <span className="tabular-nums">复用 {asset.reuse_heat}</span>}
              </div>
            </div>
            <button type="button" disabled={saving} aria-label={mode === "view" ? "关闭抽屉" : "取消操作"} onClick={close}
              className="grid min-h-11 min-w-11 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--surface-hover)]">
              <X size={18} />
            </button>
          </div>
          {/* 加载时按真实按钮和窗口宽度留位，避免按钮换行把内容推走。 */}
          {mode === "view" && (details || loading) && <div
            className={`mt-3 flex flex-wrap items-center gap-2${details ? "" : " invisible"}`} aria-hidden={!details}>
            {onUseInTask && <button type="button" disabled={actionsDisabled} onClick={() => onUseInTask(asset)} className="ds-chip-btn min-h-11">
              <Target size={14} trigger="auto" />用于任务
            </button>}
            {canPromote && <button type="button" disabled={actionsDisabled}
              onClick={() => void save(async () => {
                await api.promoteSharedAsset(asset.id);
                return api.sharedAssetDetails(asset.id);
              }, "已提升为项目复用资产。")}
              className="ds-chip-btn min-h-11">
              提升为复用
            </button>}
            {writable && <button type="button" disabled={actionsDisabled} onClick={() => selectMode("text")} className="ds-chip-btn min-h-11">
              <PencilSimple size={15} />编辑
            </button>}
            {writable && <button type="button" disabled={actionsDisabled} onClick={() => selectMode("file")} className="ds-chip-btn min-h-11">
              <FileArrowUp size={15} />上传新版本
            </button>}
            <button type="button" disabled={!details || saving} aria-disabled={downloading} onClick={() => void download()} className="ds-chip-btn min-h-11">
              <DownloadSimple size={15} />{downloading ? "下载中…" : readError?.action === "retry" ? "重试下载" : "下载"}
            </button>
            {writable && <button type="button" disabled={actionsDisabled || deleteDisabled} onClick={() => selectMode({ deleting: asset })}
              className="ds-chip-btn ml-auto min-h-11 text-[var(--badge-failed)]">
              <Trash size={15} />删除
            </button>}
          </div>}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {notice && <p role="status" className="text-[13px]">{notice}</p>}
          {error && <div role="alert" tabIndex={-1} className="ds-inline-alert">
            {error}
            {conflict && <button type="button" className="ds-chip-btn min-h-11" disabled={saving} onClick={() => void reviewLatest()}>
              {saving ? "读取中…" : "查看最新内容"}
            </button>}
          </div>}
          {readError && <div role="alert" className="ds-inline-alert">{readError.message}
            {details && mode === "view" && readError.action === "refresh" &&
              <button type="button" className="ds-chip-btn min-h-11" disabled={saving} onClick={() => void reviewLatest()}>查看当前版本</button>}
          </div>}
          {bodyError && <p role="alert" tabIndex={-1} className="ds-inline-alert">{bodyError.message}</p>}
          {reviewing && details && <div role="status" className="space-y-2 border-l-2 border-[var(--line-strong)] pl-3 text-[13px]">
            <p>当前为第 {details.version} 版。{editing && !changedText && !changedSummary
              ? "当前内容和草稿一致，无需再次保存。" : "已保留本次修改，请核对当前内容。"}</p>
            {mode === "classification" && <p>已保存的分类为{facetText([...details.classification.kinds, ...details.classification.platforms]) || "未归类"}。</p>}
            <p>当前摘要为{details.labels_json?.summary || "空"}。</p>
            {preview?.previewable && <details open={editing && changedText}>
              <summary className="cursor-pointer">查看当前正文{preview.truncated && "（节选）"}</summary>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words">{preview.content}</pre>
            </details>}
          </div>}
          {deleting && (
            <div className="rounded-xl border border-red-400/30 bg-red-400/10 p-3.5 text-[13px]">
              <p className="break-all font-medium text-[var(--text)]">确认删除「{deleting.logical_key}」（当前第 {deleting.version} 版）？</p>
              <p className="mt-1 text-[12px] text-[var(--muted)]">
                文件会移出目录。有历史引用时转为归档，否则永久删除，无法撤销。
              </p>
              <div className="mt-3 flex items-center gap-2">
                <button type="button" disabled={deleteDisabled || Boolean(staleDelete)} onClick={() => void handleDelete()} className="ds-primary-btn min-h-11 bg-red-600 hover:bg-red-500">
                  {saving ? <SpinnerGap size={14} className="animate-spin" /> : <Trash size={14} />}确认删除
                </button>
                <button type="button" disabled={saving} onClick={close} className="ds-chip-btn min-h-11">取消</button>
              </div>
            </div>
          )}
          {mode === "file" && details && <section className="space-y-3 text-[13px]">
            <label className="ds-field">
              <span className="ds-field-label">选择新版本文件</span>
              <input type="file" className="theme-input-surface ds-input min-h-11 max-w-full file:mr-3" disabled={saving}
                onChange={(event) => { setFile(event.target.files?.[0] ?? null); if (!conflict) setError(""); }} />
            </label>
            <p className="text-[var(--muted)]">保留文件路径、摘要和历史版本。内容变化后会重新识别分类。</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="ds-primary-btn min-h-11" disabled={!file || saving || conflict}
                onClick={() => file && void save(() => api.uploadSharedAssetVersion(asset, file), "")}>
                {saving ? "处理中…" : "提交新版本"}
              </button>
              <button type="button" className="ds-chip-btn min-h-11" disabled={saving} onClick={close}>取消</button>
            </div>
          </section>}
          {initialPreview && details && bodyView}
          {details && (mode === "classification" || showInfo) && <AssetClassificationView
            asset={details} writable={writable} editing={mode === "classification"} busy={saving || downloading}
            blocked={conflict} onEdit={(open) => selectMode(open ? "classification" : "view")} onSave={save} />}

          {showInfo && (details.usage || details.retention) && (
            <section className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-3.5 text-[12px] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--text)]">使用记录与保留状态</span>
                {details.usage && (
                  <span className="ds-pill">
                    {details.usage.observation_state === "observed" ? "已观察到记录" : "未观察到使用记录"}
                  </span>
                )}
              </div>
              {details.usage && (
                <div className="space-y-1 text-[var(--muted)]">
                  <p>
                    候选绑定记录 {details.usage.candidate_count} · 已交付 {details.usage.delivered_count} · 被引用 {details.usage.cited_count} · 预览成功 {details.usage.preview_ok_count} · 下载成功 {details.usage.download_ok_count}
                    {details.usage.access_failed_count > 0 ? ` · 访问失败或不可预览 ${details.usage.access_failed_count}` : ""}
                  </p>
                  <p>
                    {details.usage.last_used_at ? `最后交付或引用：${formatDate(details.usage.last_used_at)}` : "暂无交付或报告引用记录"}
                    {details.usage.last_accessed_at ? ` · 最后服务端访问：${formatDate(details.usage.last_accessed_at)}` : ""}
                  </p>
                  {details.usage.observation_state === "no_recorded_usage" && (
                    <p>暂无历史访问记录。</p>
                  )}
                </div>
              )}
              {details.versions_usage && details.versions_usage.length > 1 && (
                <details className="text-[12px] text-[var(--muted)]">
                  <summary className="cursor-pointer">按版本查看使用情况（共 {details.versions_usage.length} 个版本）</summary>
                  <ul className="mt-1.5 space-y-1">
                    {details.versions_usage.map((ver) => (
                      <li key={ver.version_id} className="font-mono text-[11px]">
                        v{ver.version} · {usageStatusLabel(ver)} · {formatDate(ver.created_at)}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {details.retention && (
                <div className="space-y-1 border-t border-[var(--line)] pt-2 text-[var(--muted)]">
                  <p>
                    保留策略：{details.retention.enabled && details.retention.retention_days
                      ? `已开启（${details.retention.retention_days} 天，到期${details.retention.action === "purge" ? "永久删除" : "可恢复归档"}）`
                      : details.retention.action === "purge" ? "未授权永久删除" : "未开启自动归档"}
                    {details.retention.expires_at ? ` · 预计${details.retention.action === "purge" ? "永久删除" : "归档"} ${formatDate(details.retention.expires_at)}` : ""}
                  </p>
                  {details.retention.hold_reasons.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {details.retention.hold_reasons.map((reason) =>
                        reason === "active_job_candidate" && details.usage?.candidate_count === 0 ? (
                          <p key={reason}>进行中的任务仍在候选目录中保留此资产的某个版本。即使没有绑定记录，也不会{details.retention?.action === "purge" ? "永久删除" : "自动归档"}。</p>
                        ) : (
                          <span key={reason} className="ds-pill">
                            {retentionHoldReasonLabels[reason] ?? reason}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {showInfo && <details className="break-all text-[12px] text-[var(--muted)]">
            <summary className="cursor-pointer">文件信息</summary>
            <p className="mt-2">{asset.content_type} · {originLabels[details.version_origin]}</p>
            <p className="font-mono">SHA-256 {asset.content_sha256}</p>
            {asset.created_by_job_id && <p>来源作业 {asset.created_by_job_id}</p>}
            {row.version_id === asset.version_id && (asset.updated_at || asset.created_at) && <p>
              上传于 {new Date(asset.updated_at ?? asset.created_at).toLocaleString()}</p>}
          </details>}

          {showInfo && (asset.labels_json?.summary || extraLabels.length > 0 || (asset.domain_tags?.length ?? 0) > 0) && (
            <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-3 text-[12px] space-y-1.5">
              {asset.labels_json?.summary && (
                <div>
                  <span className="mr-2 text-[var(--muted)]">摘要</span>
                  <span className="text-[var(--text)]">{asset.labels_json.summary}</span>
                </div>
              )}
              {(asset.domain_tags?.length ?? 0) > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {asset.domain_tags!.map((tag) => (
                    <span key={tag} className="ds-pill">#{tag}</span>
                  ))}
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
              <SpinnerGap size={16} className="animate-spin" />正在加载文件信息…
            </div>
          ) : !details ? (
            readError?.action === "refresh" ? <button type="button" className="ds-chip-btn" onClick={() => { onClose(); onRefresh(); }}>刷新目录</button>
              : readError?.action === "retry" && <button type="button" className="ds-chip-btn"
                onClick={() => { heading.current?.focus({ preventScroll: true }); setRetry(n => n + 1); }}>重新查阅</button>
          ) : mode === "file" || deleting || mode === "classification" ? null : editing ? (
            <div className="space-y-3">
              <label className="ds-field">
                <span className="ds-field-label">摘要（选填，最多 200 字）</span>
                <input
                  value={draftSummary}
                  maxLength={200}
                  disabled={saving}
                  onChange={(event) => setDraftSummary(event.target.value)}
                  placeholder="简述文件用途、范围或关键内容"
                  className="theme-input-surface ds-input"
                />
              </label>
              {!preview ? bodyAction : canEditContent || changedText ? (
                <label className="ds-field">
                  <span className="ds-field-label">文件内容（修改正文会保存为第 {asset.version + 1} 版）</span>
                  <textarea
                    value={draftContent}
                    readOnly={!canEditContent}
                    disabled={saving}
                    rows={18}
                    onChange={(event) => setDraftContent(event.target.value)}
                    className="theme-input-surface ds-input ds-input-mono min-h-[320px] leading-relaxed"
                  />
                </label>
              ) : (
                <p className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-3 text-[12px] text-[var(--muted)]">
                  {preview?.truncated
                    ? "文件较大，只能在线编辑摘要。要修改内容，请返回详情选择“上传新版本”。"
                    : "此文件只能在线编辑摘要。要修改内容，请返回详情选择“上传新版本”。"}
                </p>
              )}
              <div className="flex items-center gap-2">
                {changedText && !canEditContent && <p role="alert">新版无法在线编辑，请复制草稿后再取消。</p>}
                <button type="button" disabled={saving || conflict || (!changedText && !changedSummary) || (changedText && !canEditContent)}
                  onClick={handleSave} className="ds-primary-btn min-h-11">
                  {saving ? <SpinnerGap size={14} className="animate-spin" /> : <Check size={14} />}保存修改
                </button>
                <button type="button" disabled={saving} onClick={close} className="ds-chip-btn min-h-11">
                  取消
                </button>
              </div>
            </div>
          ) : !initialPreview && bodyView}
        </div>
      </div>
    </div>,
    document.body,
  );
}

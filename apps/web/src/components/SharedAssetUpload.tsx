import { useLayoutEffect, useRef, useState } from "react";
import { FileArrowUp } from "@phosphor-icons/react";
import { api, AssetReadError, AssetUnavailableError, type AssetVersionGuard, type SavedAsset } from "../api";
import { AssetWriteError, formatBytes, needsAssetReview, versionResult, writeFailure } from "../shared-asset-display";

export function SharedAssetUpload({ projectId, busy, setBusy, onStart, onSaved, onReviewed }: {
  onStart: () => void; onReviewed: (unavailable?: AssetUnavailableError, assetId?: string) => void;
  projectId: string | null; busy: boolean; setBusy: (value: boolean) => void; onSaved: (message: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const pathInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState("");
  const [summary, setSummary] = useState("");
  const [existing, setExisting] = useState<AssetVersionGuard>();
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<SavedAsset>();
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    if (restoreFocus.current && !busy && !file) {
      restoreFocus.current = false;
      if (document.activeElement === document.body) picker.current?.focus({ preventScroll: true });
    }
  }, [busy, file]);

  function resetTarget() {
    setConflict(false);
    setLatest(undefined);
    setExisting(undefined);
    setError("");
  }

  function choose(next: File | null) {
    if (next) onStart();
    else restoreFocus.current = true;
    setFile(next);
    if (!next || !file || !key || key === file.name) setKey(next?.name ?? "");
    if (!next) setSummary("");
    resetTarget();
  }

  async function review(target: AssetVersionGuard) {
    setBusy(true);
    try {
      const current = await api.sharedAssetDetails(target.id);
      setExisting({ id: current.id, version: current.version, metadata_etag: current.metadata_etag });
      setLatest(current);
      onReviewed();
      setConflict(false);
      setError("");
    } catch (err) {
      if (err instanceof AssetUnavailableError) {
        resetTarget();
        onReviewed(err, target.id);
      } else setError(AssetReadError.from(err).message);
    } finally { setBusy(false); }
  }

  async function submit(target?: AssetVersionGuard) {
    if (busy || !file || !key.trim()) return;
    setBusy(true);
    setError("");
    try {
      const labels = summary.trim() ? { summary: summary.trim() } : undefined;
      const saved = target ? await api.uploadSharedAssetVersion(target, file)
        : projectId ? await api.uploadProjectSharedAsset(projectId, file, key.trim(), labels)
          : await api.uploadPlatformSharedAsset(file, key.trim(), labels);
      choose(null);
      onSaved(`${saved.logical_key} · ${target ? versionResult(target.version, saved.version) : "已上传"}`);
    } catch (err) {
      if (err instanceof AssetUnavailableError) {
        resetTarget();
        return onReviewed(err, target?.id);
      }
      if (err instanceof AssetWriteError && err.existing) setExisting(err.existing);
      else {
        if (needsAssetReview(err)) {
          if (target) { setLatest(undefined); setConflict(true); }
          else onReviewed();
        }
        setError(writeFailure(err));
      }
    } finally { setBusy(false); }
  }

  return <div className="min-w-0 space-y-3">
    <div className="flex min-w-0 flex-wrap items-center gap-3">
      <label className="ds-chip-btn min-h-11 cursor-pointer focus-within:ring-2 focus-within:ring-[var(--accent)]">
        <FileArrowUp size={17} />{file ? "重新选择" : "上传文件"}
        <input ref={picker} type="file" className="sr-only" disabled={busy} onChange={(event) => {
          const picked = event.target.files?.[0];
          if (picked) choose(picked);
          event.target.value = "";
        }} />
      </label>
      {file && <span className="min-w-0 truncate text-[13px]" title={file.name}>{file.name} · {formatBytes(file.size)}</span>}
    </div>
    {file && <>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <label className="ds-field">
          <span className="ds-field-label">文件路径</span>
          <input ref={pathInput} value={key} maxLength={240} disabled={busy}
            onChange={(event) => { setKey(event.target.value); resetTarget(); }}
            placeholder="例如 资料/说明.pdf" className="theme-input-surface ds-input ds-input-mono" />
        </label>
        <label className="ds-field">
          <span className="ds-field-label">摘要（选填）</span>
          <input value={summary} maxLength={200} disabled={busy || !!existing}
            onChange={(event) => setSummary(event.target.value)} placeholder="简述用途或内容" className="theme-input-surface ds-input" />
        </label>
        <div className="flex gap-2">
          {!existing && <button type="button" className="ds-primary-btn min-h-11" disabled={!key.trim() || busy}
            onClick={() => void submit()}>{busy ? "上传中…" : "上传"}</button>}
          <button type="button" className="ds-chip-btn min-h-11" disabled={busy} onClick={() => choose(null)}>取消</button>
        </div>
      </div>
      {existing && <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span role="status">同名文件已有第 {existing.version} 版。更新时保留原路径和原摘要。</span>
        {conflict ? <button type="button" disabled={busy} className="ds-chip-btn" onClick={() => void review(existing)}>
          {busy ? "读取中…" : "查看最新内容"}
        </button> : <button type="button" className="ds-primary-btn min-h-11" disabled={busy}
          onClick={() => void submit(existing)}>{busy ? "上传中…" : "作为新版本上传"}</button>}
        <button type="button" className="ds-chip-btn min-h-11" disabled={busy} onClick={() => {
          resetTarget(); pathInput.current?.select();
        }}>改名另存</button>
      </div>}
      {latest && <div className="space-y-2 break-all text-[13px]">
        <p>当前文件为 {latest.logical_key}，大小为 {formatBytes(latest.bytes)}。摘要为{latest.labels_json.summary || "空"}。</p>
        <p>当前为第 {latest.version} 版。请核对后提交，或在目录中打开文件查看正文。</p>
      </div>}
      {error && <div role="alert" className="ds-inline-alert">{error}</div>}
    </>}
  </div>;
}

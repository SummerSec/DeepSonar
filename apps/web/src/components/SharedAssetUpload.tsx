import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { FileArrowUp, X } from "@phosphor-icons/react";
import {
  MAX_SHARED_ASSET_DOMAIN_TAGS, SHARED_ASSET_DOMAIN_TAG_RE, sharedAssetArtifactRoles,
  type SharedAssetArtifactRole,
} from "@deepsonar/shared-types";
import { api, AssetReadError, AssetUnavailableError, type AssetVersionGuard, type SavedAsset } from "../api";
import { artifactRoleLabels, AssetWriteError, formatBytes, needsAssetReview, versionResult, writeFailure } from "../shared-asset-display";
import { SearchableSelect } from "../SearchableSelect";

const QUICK_DOMAIN_TAGS = ["web", "api", "mobile", "android", "ios", "harmony", "firmware", "cloud", "auth", "crypto"] as const;

export function SharedAssetUpload({ ref, projectId, busy, setBusy, onStart, onSaved, onReviewed }: {
  ref: Ref<(assetId: string) => void>;
  onStart: () => void; onReviewed: (unavailable?: AssetUnavailableError, assetId?: string) => void;
  projectId: string | null; busy: boolean; setBusy: (value: boolean) => void; onSaved: (message: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const conflictNote = useRef<HTMLSpanElement>(null);
  const failure = useRef<HTMLDivElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState("");
  const [summary, setSummary] = useState("");
  const [artifactRole, setArtifactRole] = useState<SharedAssetArtifactRole | "">("");
  const [domainTags, setDomainTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [{ existing, conflict, latest, error }, setResult] = useState<{
    existing?: AssetVersionGuard; conflict?: boolean; latest?: SavedAsset; error?: string;
  }>({});
  // 服务器返回重名响应时才知道目标标识。只记下这一笔请求期间退出目录的文件。
  const removed = useRef<Set<string> | null>(null);
  useImperativeHandle(ref, () => id => {
    removed.current?.add(id);
    setResult(result => result.existing?.id === id ? {} : result);
  }, []);

  useLayoutEffect(() => {
    if (!restoreFocus.current || busy) return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    // 提交按钮在重名时消失。把焦点交给说明，连续回车不能直接提交新版本。
    if (file) (conflictNote.current ?? failure.current)?.focus();
    else picker.current?.focus({ preventScroll: true });
  }, [busy, file, existing, error]);

  function resetTarget() {
    setResult({});
  }

  function choose(next: File | null) {
    if (next) onStart();
    else restoreFocus.current = true;
    setFile(next);
    if (!next || !file || !key || key === file.name) setKey(next?.name ?? "");
    if (!next) {
      setSummary("");
      setArtifactRole("");
      setDomainTags([]);
      setTagDraft("");
    }
    resetTarget();
  }

  function toggleTag(tag: string) {
    const normalized = tag.trim().toLowerCase();
    if (!normalized || !SHARED_ASSET_DOMAIN_TAG_RE.test(normalized)) return;
    setDomainTags((prev) => {
      if (prev.includes(normalized)) return prev.filter((item) => item !== normalized);
      if (prev.length >= MAX_SHARED_ASSET_DOMAIN_TAGS) return prev;
      return [...prev, normalized];
    });
  }

  function addDraftTag() {
    const parts = tagDraft.split(/[\s,，]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return;
    setDomainTags((prev) => {
      const next = [...prev];
      for (const part of parts) {
        if (next.length >= MAX_SHARED_ASSET_DOMAIN_TAGS) break;
        if (SHARED_ASSET_DOMAIN_TAG_RE.test(part) && !next.includes(part)) next.push(part);
      }
      return next;
    });
    setTagDraft("");
  }

  function startRequest() {
    const excluded = new Set<string>();
    removed.current = excluded;
    restoreFocus.current = true;
    setBusy(true);
    return excluded;
  }

  async function review(target: AssetVersionGuard) {
    const excluded = startRequest();
    try {
      const current = await api.sharedAssetDetails(target.id);
      if (excluded.has(target.id)) return;
      const { id, version, metadata_etag } = current;
      setResult({ existing: { id, version, metadata_etag }, latest: current });
      onReviewed();
    } catch (err) {
      if (err instanceof AssetUnavailableError) {
        resetTarget();
        onReviewed(err, target.id);
      } else if (!excluded.has(target.id)) {
        setResult(result => ({ ...result, error: AssetReadError.from(err).message }));
      }
    } finally { removed.current = null; setBusy(false); }
  }

  async function submit(target?: AssetVersionGuard) {
    if (busy || !file || !key.trim()) return;
    const excluded = startRequest();
    setResult(result => ({ ...result, error: undefined }));
    try {
      const labels = summary.trim() ? { summary: summary.trim() } : undefined;
      const metadata = artifactRole || domainTags.length
        ? {
            ...(artifactRole ? { artifactRole } : {}),
            ...(domainTags.length ? { domainTags } : {}),
          }
        : undefined;
      const saved = target ? await api.uploadSharedAssetVersion(target, file)
        : projectId ? await api.uploadProjectSharedAsset(projectId, file, key.trim(), labels, metadata)
          : await api.uploadPlatformSharedAsset(file, key.trim(), labels, metadata);
      if (excluded.has(saved.id)) return;
      choose(null);
      onSaved(`${saved.logical_key} · ${target ? versionResult(target.version, saved.version) : "已上传"}`);
    } catch (err) {
      if (err instanceof AssetUnavailableError) {
        resetTarget();
        return onReviewed(err, target?.id);
      }
      if (target && excluded.has(target.id)) return;
      if (err instanceof AssetWriteError && err.existing) {
        if (!excluded.has(err.existing.id)) setResult({ existing: err.existing });
      } else if (needsAssetReview(err) && target) {
        setResult({ existing: target, conflict: true, error: writeFailure(err) });
      } else {
        if (needsAssetReview(err)) onReviewed();
        setResult(result => ({ ...result, error: writeFailure(err) }));
      }
    } finally { removed.current = null; setBusy(false); }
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
      {!existing && (
        <div className="grid gap-3 sm:grid-cols-[12rem_minmax(0,1fr)] sm:items-start">
          <SearchableSelect
            label="工件角色（选填）"
            placeholder="自动判断"
            searchable={false}
            value={artifactRole}
            options={sharedAssetArtifactRoles.map((role) => ({ value: role, label: artifactRoleLabels[role] }))}
            onChange={(selected) => {
              if (busy) return;
              const role = sharedAssetArtifactRoles.find((item) => item === selected);
              setArtifactRole(role ?? "");
            }}
          />
          <div className="space-y-1.5">
            <span className="ds-field-label block">领域标签（选填）</span>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_DOMAIN_TAGS.map((tag) => {
                const selected = domainTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    disabled={busy}
                    aria-pressed={selected}
                    onClick={() => toggleTag(tag)}
                    className="ds-chip-btn min-h-8 px-2.5 text-[12px]"
                  >
                    {selected && <span aria-hidden="true">✓</span>}
                    {tag}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                aria-label="自定义领域标签"
                value={tagDraft}
                maxLength={48}
                disabled={busy}
                placeholder="输入标签，回车添加（如 java、oauth）"
                onChange={(event) => setTagDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && tagDraft.trim()) {
                    event.preventDefault();
                    addDraftTag();
                  }
                }}
                className="theme-input-surface ds-input min-h-9 min-w-[180px] flex-1 text-[12px]"
              />
              <button type="button" className="ds-chip-btn min-h-9 text-[12px]" disabled={busy || !tagDraft.trim()} onClick={addDraftTag}>
                添加标签
              </button>
            </div>
            {domainTags.some((tag) => !(QUICK_DOMAIN_TAGS as readonly string[]).includes(tag)) && (
              <div className="flex flex-wrap gap-1.5">
                {domainTags.filter((tag) => !(QUICK_DOMAIN_TAGS as readonly string[]).includes(tag)).map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    disabled={busy}
                    aria-label={`移除标签 ${tag}`}
                    onClick={() => toggleTag(tag)}
                    className="ds-pill inline-flex items-center gap-1 text-[11px]"
                  >
                    {tag}<X size={11} />
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {existing && <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span ref={conflictNote} role="status" tabIndex={-1}>同名文件已有第 {existing.version} 版。更新时保留原路径和原摘要。</span>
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
      {error && <div ref={failure} role="alert" tabIndex={-1} className="ds-inline-alert">{error}</div>}
    </>}
  </div>;
}

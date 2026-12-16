import { File } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  api, AssetReadError, attachmentPath, type AttachmentOwner, type CanvasHumanMessage,
  type HistoricalFile, type MessageAttachmentPreview,
} from "../api";
import { formatBytes } from "../shared-asset-display";

export function MessageAttachments({ message }: { message: CanvasHumanMessage }) {
  return <HistoricalFiles key={message.id} owner={{ canvasId: message.canvas_id, messageId: message.id }} files={message.attachments} />;
}

export function HistoricalFiles({ owner, files }: { owner: AttachmentOwner; files: HistoricalFile[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!files.length) return null;
  const current = files.find((file) => file.version_id === selected);
  return (
    <div className="mt-2 min-w-0">
      <div className="flex flex-wrap gap-1.5">
        {files.map((file) => (
          <button
            key={file.version_id}
            ref={file === current ? trigger : undefined}
            type="button"
            aria-expanded={file === current}
            aria-label={`${file === current ? "收起" : "查看"}附件 ${file.filename}，${formatBytes(file.bytes)}${file.reference_only ? "，仅保留引用" : ""}`}
            className="ds-pi-file-chip ds-attachment-toggle"
            onClick={() => setSelected(file === current ? null : file.version_id)}
          >
            <File size={14} className="shrink-0" />
            <span className="truncate" title={file.filename}>{file.filename}</span>
            <span className="shrink-0 text-[var(--muted)]">{file.reference_only ? "仅保留引用" : formatBytes(file.bytes)}</span>
          </button>
        ))}
      </div>
      {current && (
        <AttachmentPreview key={attachmentPath(owner, current.version_id)}
          path={attachmentPath(owner, current.version_id)} file={current} isReport={"reportId" in owner}
          trigger={trigger} onClose={() => {
            trigger.current?.focus();
            setSelected(null);
          }} />
      )}
    </div>
  );
}

function SourceDetails({ file }: { file: HistoricalFile }) {
  return (
    <details>
      <summary>版本和校验信息</summary>
      <div>文件名 <code>{file.filename}</code></div>
      {!file.reference_only && <div>版本标识 <code>{file.version_id}</code></div>}
      {file.source_version_id && <>
        <div>来源实例 <code>{file.source_instance_id}</code></div>
        <div>来源项目 <code>{file.source_project_id}</code></div>
        <div>来源版本 <code>{file.source_version_id}</code></div>
      </>}
      <div>SHA-256 <code>{file.content_sha256}</code></div>
    </details>
  );
}

function AttachmentPreview({ path, file, isReport, trigger, onClose }: {
  path: string; file: HistoricalFile; isReport: boolean;
  trigger: RefObject<HTMLButtonElement | null>; onClose: () => void;
}) {
  const [preview, setPreview] = useState<MessageAttachmentPreview | null>(null);
  const [error, setError] = useState<AssetReadError | null>(null);
  const [retry, setRetry] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const active = useRef<AbortController | null>(null);
  const downloadButton = useRef<HTMLButtonElement>(null);
  const result = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (document.activeElement === trigger.current) {
      result.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [preview, error, trigger]);

  function fail(reason: unknown) {
    setPreview(null);
    setError(AssetReadError.from(reason));
  }

  useEffect(() => {
    if (file.reference_only) return;
    const controller = new AbortController();
    active.current = controller;
    setError(null);
    api.previewAttachment(path, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setPreview(result); })
      .catch((reason) => { if (!controller.signal.aborted) fail(reason); });
    return () => controller.abort();
  }, [path, file.reference_only, retry]);

  async function download() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || downloading) return;
    setDownloadFailed(false);
    setDownloading(true);
    try {
      await api.downloadAttachment(path, signal);
    } catch (reason) {
      if (signal.aborted) return;
      if (AssetReadError.from(reason).action === "retry") setDownloadFailed(true);
      else {
        if (document.activeElement === downloadButton.current) trigger.current?.focus({ preventScroll: true });
        fail(reason);
      }
    } finally {
      if (!signal.aborted) setDownloading(false);
    }
  }

  if (file.reference_only) return (
    <div ref={result} className="ds-attachment-preview" role="region" aria-label={`附件引用 ${file.filename}`}>
      <div className="flex flex-wrap items-center gap-2">
        <strong className="min-w-0 flex-1 truncate" title={file.filename}>{file.filename}</strong>
        <span>第 {file.version} 版 · {formatBytes(file.bytes)}</span>
        <button type="button" className="ds-chip-btn" onClick={onClose}>收起</button>
      </div>
      <div>仅保留引用。导入的数据包未携带原件。</div>
      <SourceDetails file={file} />
    </div>
  );
  if (error) return (
    <div ref={result} role="alert" className="ds-attachment-alert mt-2 flex flex-wrap items-center gap-2 text-[13px]">
      {error.message}
      {error.action === "retry" && <button type="button" className="ds-chip-btn" onClick={() => { trigger.current?.focus({ preventScroll: true }); setRetry(n => n + 1); }}>重试</button>}
    </div>
  );
  if (!preview) return <div className="mt-2 text-[13px]" role="status">正在核对原件…</div>;
  return (
    <div ref={result} className="ds-attachment-preview" role="region" aria-label={`附件预览 ${preview.filename}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">
          <strong className="block truncate" title={preview.filename}>{preview.filename}</strong>
          <span>{isReport ? "引用" : "发送"}时的第 {preview.version} 版</span>
        </span>
        <button ref={downloadButton} type="button" className="ds-chip-btn" aria-disabled={downloading} onClick={() => void download()}>
          {downloading ? "正在下载…" : downloadFailed ? "重试下载" : "下载原件"}
        </button>
        <button type="button" className="ds-chip-btn" onClick={onClose} aria-label="收起预览">收起</button>
      </div>
      {downloadFailed && <div role="alert">下载中断，已保留预览。</div>}
      {preview.truncated && <div>仅显示前 {formatBytes(preview.preview_bytes)}，下载可查看完整内容。</div>}
      {preview.previewable
        ? <pre tabIndex={0}>{preview.content || "文件内容为空"}</pre>
        : <div>{preview.reason}</div>}
      <SourceDetails file={file} />
    </div>
  );
}

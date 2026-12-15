import { File } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api, AssetReadError, type CanvasHumanMessage, type MessageAttachmentPreview } from "../api";
import { formatBytes } from "../shared-asset-display";

export function MessageAttachments({ message }: { message: CanvasHumanMessage }) {
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!message.attachments.length) return null;
  const current = message.attachments.find((file) => file.version_id === selected);
  return (
    <div className="mt-2 min-w-0">
      <div className="flex flex-wrap gap-1.5">
        {message.attachments.map((file) => (
          <button
            key={file.version_id}
            ref={file === current ? trigger : undefined}
            type="button"
            aria-expanded={file === current}
            aria-label={`${file === current ? "收起" : "查看"}附件 ${file.filename}，${formatBytes(file.bytes)}`}
            className="ds-pi-file-chip ds-attachment-toggle"
            onClick={() => setSelected(file === current ? null : file.version_id)}
          >
            <File size={14} className="shrink-0" />
            <span className="truncate" title={file.filename}>{file.filename}</span>
            <span className="shrink-0 text-[var(--muted)]">{formatBytes(file.bytes)}</span>
          </button>
        ))}
      </div>
      {current && (
        <AttachmentPreview key={`${message.canvas_id}/${message.id}/${current.version_id}`}
          canvasId={message.canvas_id} messageId={message.id} versionId={current.version_id}
          trigger={trigger} onClose={() => {
            trigger.current?.focus();
            setSelected(null);
          }} />
      )}
    </div>
  );
}

function AttachmentPreview({ canvasId, messageId, versionId, trigger, onClose }: {
  canvasId: string; messageId: string; versionId: string;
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
    const controller = new AbortController();
    active.current = controller;
    setError(null);
    api.previewMessageAttachment(canvasId, messageId, versionId, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setPreview(result); })
      .catch((reason) => { if (!controller.signal.aborted) fail(reason); });
    return () => controller.abort();
  }, [canvasId, messageId, versionId, retry]);

  async function download() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || downloading) return;
    setDownloadFailed(false);
    setDownloading(true);
    try {
      await api.downloadMessageAttachment(canvasId, messageId, versionId, signal);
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
          <span>发送时的第 {preview.version} 版</span>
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
      <details>
        <summary>版本和校验信息</summary>
        <div>文件名 <code>{preview.filename}</code></div>
        <div>版本标识 <code>{preview.version_id}</code></div>
        <div>SHA-256 <code>{preview.content_sha256}</code></div>
      </details>
    </div>
  );
}

import { File, UploadSimple, X } from "@phosphor-icons/react";
import { Send } from "kubai-icons-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, type CanvasHumanMessage, type CreateCanvasHumanMessage } from "../api";
import { createClientUuid } from "../client-uuid";
import {
  ACTIVE_ATTEMPT_JOB_STATUSES,
  formatHumanMessageSubmitFeedback,
  HUMAN_MESSAGE_ACTIVE_STATUSES,
  HUMAN_MESSAGE_MAX_LENGTH,
  humanMessageAssetKey,
} from "../human-messages";
import { useHumanMessageRequest } from "../use-human-message-request";
import { ActionButton } from "./interactions/ActionPrimitives";

const MAX_ATTACHMENTS = 20;

export interface InlineJobMessageComposerProps {
  canvasId?: string | null;
  projectId?: string | null;
  jobId: string;
  jobType?: string | null;
  jobStatus?: string | null;
  targetNodeId?: string | null;
  targetLabel?: string;
  /** 允许对 Hub 即使在终态也直接发消息（后端自动唤醒新 Hub）。 */
  allowWakeHub?: boolean;
  /** 终态普通 Worker 无法直接注入时，提供带上下文一键转交 Hub 的快捷入口。 */
  onHandoffToHub?: () => void;
  onSent?: (message: CanvasHumanMessage) => void;
}

/**
 * 嵌入过程流底部的类 Pi 客户端消息输入框：
 * - 复用 POST /canvases/:id/messages 与项目共享资产原子上传
 * - waiting_human 自动绑定当前人工请求与 revision
 * - 不将「等待注入 / 已注入」伪装成「Agent 已确认」
 */
export function InlineJobMessageComposer({
  canvasId,
  projectId,
  jobId,
  jobType,
  jobStatus,
  targetNodeId,
  targetLabel,
  allowWakeHub = false,
  onHandoffToHub,
  onSent,
}: InlineJobMessageComposerProps) {
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [resolvedNodeId, setResolvedNodeId] = useState<string | null>(targetNodeId ?? null);
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "ok" | "error"; text: string } | null>(null);

  const isHub = jobType === "hub_reason";
  const isWaitingHuman = jobStatus === "waiting_human";
  const isActive = Boolean(jobStatus && HUMAN_MESSAGE_ACTIVE_STATUSES.has(jobStatus));

  useEffect(() => {
    setResolvedNodeId(targetNodeId ?? null);
  }, [targetNodeId, jobId]);

  useEffect(() => {
    if (targetNodeId || !canvasId || !isActive || isHub || isWaitingHuman) return;
    let alive = true;
    void api.canvas(canvasId).then((canvas) => {
      if (!alive) return;
      const found = canvas.nodes.find(
        (node) => node.job_id === jobId && (node.node_type === "intent" || node.node_type === "job" || node.node_type === "report"),
      );
      if (found) setResolvedNodeId(found.id);
    }).catch(() => {});
    return () => { alive = false; };
  }, [canvasId, isActive, isHub, isWaitingHuman, jobId, targetNodeId]);

  const request = useHumanMessageRequest(canvasId ?? "", isWaitingHuman && canvasId ? jobId : null);
  const target: CreateCanvasHumanMessage["target"] | null = useMemo(() => {
    if (!canvasId || !projectId) return null;
    if (isWaitingHuman) return request.target;
    if (isHub && (isActive || allowWakeHub)) return { kind: "hub" };
    if (isActive && resolvedNodeId) return { kind: "job", node_id: resolvedNodeId };
    return null;
  }, [allowWakeHub, canvasId, isActive, isHub, isWaitingHuman, projectId, request.target, resolvedNodeId]);

  const trimmed = body.trim();
  const canSubmit = Boolean(
    target && projectId && canvasId && trimmed.length >= 1 && trimmed.length <= HUMAN_MESSAGE_MAX_LENGTH && !busy,
  );
  const displayTarget = targetLabel || (isHub ? "Hub" : "当前运行");

  const addFiles = (incoming: FileList | null) => {
    if (!incoming) return;
    setFeedback(null);
    setFiles((current) => [...current, ...Array.from(incoming)].slice(0, MAX_ATTACHMENTS));
    if (fileRef.current) fileRef.current.value = "";
  };

  const submit = async () => {
    if (!canSubmit || !canvasId || !projectId || !target) return;
    setBusy(true);
    setFeedback({ tone: "info", text: files.length ? `正在上传 0 / ${files.length} 个附件…` : "正在写入消息账本…" });
    let messageId: string;
    try {
      messageId = createClientUuid();
    } catch (cause) {
      if (!mountedRef.current) return;
      setFeedback({ tone: "error", text: `消息编号生成失败：${cause instanceof Error ? cause.message : String(cause)}` });
      setBusy(false);
      return;
    }
    const versionIds: string[] = [];
    for (let index = 0; index < files.length; index += 1) {
      try {
        const file = files[index]!;
        const asset = await api.uploadProjectSharedAsset(
          projectId,
          file,
          humanMessageAssetKey(messageId, file.name, index),
          { purpose: "human-message", message_id: messageId },
        );
        versionIds.push(asset.version_id);
        if (mountedRef.current) {
          setFeedback({ tone: "info", text: `正在上传 ${index + 1} / ${files.length} 个附件…` });
        }
      } catch (cause) {
        if (!mountedRef.current) return;
        setFeedback({
          tone: "error",
          text: `附件上传失败（${index + 1}/${files.length}）：${cause instanceof Error ? cause.message : String(cause)}。消息未发送。`,
        });
        setBusy(false);
        return;
      }
    }
    try {
      const created = await api.createCanvasMessage(canvasId, {
        message_id: messageId,
        target,
        body: trimmed,
        attachment_version_ids: versionIds,
      });
      if (!mountedRef.current) return;
      const normalized: CanvasHumanMessage = {
        ...created,
        status: created.status ?? created.delivery_status ?? "planned",
        attachments: created.attachments ?? [],
      };
      setBody("");
      setFiles([]);
      setFeedback({
        tone: "ok",
        text: formatHumanMessageSubmitFeedback({
          targetKind: isWaitingHuman ? "request" : target.kind,
          targetLabel: displayTarget,
          status: normalized.status,
          canvasPaused: Boolean(created.canvas_paused),
          hasActiveAttempt: Boolean(jobStatus && ACTIVE_ATTEMPT_JOB_STATUSES.has(jobStatus)),
        }),
      });
      onSent?.(normalized);
    } catch (cause) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: "error",
        text: `发送失败：${cause instanceof Error ? cause.message : String(cause)}。不会自动重发，请核对状态后重试。`,
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  if (!canvasId || !projectId) return null;

  if (!isActive && !(isHub && allowWakeHub)) {
    return (
      <div className="ds-pi-composer ds-pi-composer--readonly flex-row flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 font-mono text-[11px] text-[var(--muted)]">
          当前运行已结束，沙箱已回收且无法直接注入；可转交 Hub 统筹或挂载已有工作区快照派发新运行。
        </span>
        {onHandoffToHub && (
          <ActionButton variant="secondary" size="xs" onClick={onHandoffToHub}>
            带此成员上下文转交 Hub
          </ActionButton>
        )}
      </div>
    );
  }

  return (
    <div className="ds-pi-composer" aria-label="向当前运行发送消息">
      {isWaitingHuman && (
        <div className="ds-pi-composer-request">
          <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-amber-400">待回复人工请求</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text)]">
            {request.status === "loading"
              ? "正在核对当前人工请求版本…"
              : request.error
                ? `读取请求失败：${request.error}`
                : request.request?.payload.reason ?? "请回复此人工请求以恢复运行"}
          </span>
          {request.error && (
            <button type="button" onClick={request.retry} className="font-mono text-[10px] text-acc-300 hover:underline">
              重试
            </button>
          )}
        </div>
      )}

      {files.length > 0 && (
        <div className="ds-pi-composer-files">
          {files.map((file, index) => (
            <span key={`${file.name}:${file.lastModified}:${index}`} className="ds-pi-file-chip">
              <File size={12} />
              <span className="max-w-[14rem] truncate">{file.name}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`移除 ${file.name}`}
                onClick={() => setFiles((current) => current.filter((_, i) => i !== index))}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="ds-pi-composer-row">
        <span className="ds-pi-prompt-sigil" aria-hidden="true">›</span>
        <textarea
          id={inputId}
          aria-label={`发消息给 ${displayTarget}`}
          value={body}
          disabled={busy || (isWaitingHuman && !request.target)}
          maxLength={HUMAN_MESSAGE_MAX_LENGTH}
          rows={2}
          onChange={(event) => {
            setBody(event.target.value);
            if (feedback?.tone === "ok") setFeedback(null);
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={
            isWaitingHuman
              ? `回复 ${displayTarget} 的人工请求（⌘/Ctrl + Enter 发送）…`
              : `向 ${displayTarget} 发送实时消息或纠偏（⌘/Ctrl + Enter 发送）…`
          }
          className="ds-pi-composer-input"
        />
        <div className="ds-pi-composer-actions">
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            disabled={busy || files.length >= MAX_ATTACHMENTS}
            onChange={(event) => addFiles(event.target.files)}
            aria-label="添加消息附件"
          />
          <button
            type="button"
            disabled={busy || files.length >= MAX_ATTACHMENTS}
            onClick={() => fileRef.current?.click()}
            title="添加附件（先上传至项目共享资产）"
            aria-label="添加附件"
            className="ds-pi-composer-icon-btn"
          >
            <UploadSimple size={14} />
          </button>
          <ActionButton
            variant="primary"
            size="xs"
            busy={busy}
            busyLabel="发送中…"
            disabled={!canSubmit}
            onClick={() => void submit()}
            icon={<Send size={13} trigger="auto" />}
            className="ds-pi-composer-send"
          >
            发送
          </ActionButton>
        </div>
      </div>

      <div className="ds-pi-composer-meta">
        <span>
          目标：{displayTarget}
          {!target && isActive && !isWaitingHuman && !isHub ? "（正在解析节点…）" : ""}
        </span>
        <span className={trimmed.length > HUMAN_MESSAGE_MAX_LENGTH ? "text-red-400" : ""}>
          {body.length}/{HUMAN_MESSAGE_MAX_LENGTH}
        </span>
      </div>

      {feedback && (
        <div
          role={feedback.tone === "error" ? "alert" : "status"}
          className={`ds-pi-composer-feedback is-${feedback.tone}`}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}

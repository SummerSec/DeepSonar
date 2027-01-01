import { File, UploadSimple, X } from "@phosphor-icons/react";
import { Send } from "kubai-icons-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ProjectGoalWriteResponse } from "@deepsonar/shared-types";
import { api, type CanvasHumanMessage, type CreateCanvasHumanMessage } from "../api";
import { createClientUuid } from "../client-uuid";
import { goalAutopilotApi } from "./goal-autopilot/goal-autopilot-api";
import { formatGoalReplyFeedback, isAccessDeniedError } from "./goal-autopilot/goal-autopilot-view-model";
import {
  ACTIVE_ATTEMPT_JOB_STATUSES,
  formatHumanMessageSubmitFeedback,
  HUMAN_MESSAGE_ACTIVE_STATUSES,
  HUMAN_MESSAGE_MAX_LENGTH,
  humanMessageAssetKey,
} from "../human-messages";
import { useHumanMessageRequest } from "../use-human-message-request";
import { ActionButton } from "./interactions/ActionPrimitives";
import {
  InlineOpenUIHumanFormBody,
  InlineOpenUIHumanFormSwitch,
  useInlineOpenUIHumanForm,
} from "./openui-human/InlineOpenUIHumanFormSlot";
import {
  describeHubResumeHint,
  formatHubResumeFeedback,
  resolveHubMessageTarget,
  type HubWakeSelectionMode,
} from "../task-workbench/task-group-chat-model";

const MAX_ATTACHMENTS = 20;

export interface InlineJobMessageComposerProps {
  canvasId?: string | null;
  projectId?: string | null;
  jobId: string;
  jobType?: string | null;
  jobStatus?: string | null;
  agentCli?: string | null;
  targetNodeId?: string | null;
  targetLabel?: string;
  /** 允许对 Hub 即使在终态也直接发消息（后端自动唤醒新 Hub）。 */
  allowWakeHub?: boolean;
  /** 画布是否存在活跃 Worker 且无活跃 Hub，用于决定是否提供显式并行增派开关（默认关闭）。 */
  offerParallelDispatch?: boolean;
  /** 无画布 goal_dispatcher 所属的目标轮次 ID，用于校验回复目标轮次。 */
  goalRoundId?: string | null;
  /** 终态普通 Worker 无法直接注入时，提供带上下文一键转交 Hub 的快捷入口。 */
  onHandoffToHub?: () => void;
  onSent?: (message: CanvasHumanMessage) => void;
  onGoalMessageSent?: (updated: ProjectGoalWriteResponse) => void;
}

const GOAL_MESSAGE_MAX_LENGTH = 4_000;

function GoalDispatcherInlineComposer({
  projectId,
  goalRoundId,
  onGoalMessageSent,
}: {
  projectId: string;
  goalRoundId?: string | null;
  onGoalMessageSent?: (updated: ProjectGoalWriteResponse) => void;
}) {
  const inputId = useId();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "ok" | "error"; text: string } | null>(null);
  const submissionRef = useRef<{ id: string; body: string } | null>(null);

  const trimmed = body.trim();
  const canSubmit = Boolean(trimmed.length >= 1 && trimmed.length <= GOAL_MESSAGE_MAX_LENGTH && !busy);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setFeedback({ tone: "info", text: "正在写入项目目标补充回复…" });
    try {
      if (!submissionRef.current || submissionRef.current.body !== trimmed) {
        submissionRef.current = { id: createClientUuid(), body: trimmed };
      }
      const updated = await goalAutopilotApi.sendMessage(projectId, {
        body: trimmed,
        message_id: submissionRef.current.id,
        ...(goalRoundId ? { goal_round_id: goalRoundId } : {}),
      });
      if (!mountedRef.current) return;
      setBody("");
      submissionRef.current = null;
      setFeedback({ tone: "ok", text: formatGoalReplyFeedback(updated) });
      onGoalMessageSent?.(updated);
    } catch (cause) {
      if (!mountedRef.current) return;
      if (isAccessDeniedError(cause)) {
        submissionRef.current = null;
        setFeedback({
          tone: "error",
          text: "权限受限：无权向当前项目目标调度器发送补充回复，请重新登录或核对项目权限。",
        });
        return;
      }
      setFeedback({
        tone: "error",
        text: `发送失败：${cause instanceof Error ? cause.message : String(cause)}。不会自动重发，请核对状态后重试。`,
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div className="ds-pi-composer" aria-label="向项目目标调度器发送补充回复">
      <div className="ds-pi-composer-row">
        <span className="ds-pi-prompt-sigil" aria-hidden="true">›</span>
        <textarea
          id={inputId}
          aria-label="发消息给 goal_dispatcher"
          value={body}
          disabled={busy}
          maxLength={GOAL_MESSAGE_MAX_LENGTH}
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
          placeholder="向项目目标调度器补充说明或下一步指引（⌘/Ctrl + Enter 发送，将触发新一轮评估）…"
          className="ds-pi-composer-input"
        />
        <div className="ds-pi-composer-actions">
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
        <span>目标：项目目标调度器（goal_dispatcher）· 写入当前目标轮次并唤醒新评估</span>
        <span className={trimmed.length > GOAL_MESSAGE_MAX_LENGTH ? "text-red-400" : ""}>
          {body.length}/{GOAL_MESSAGE_MAX_LENGTH}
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
  agentCli,
  targetNodeId,
  targetLabel,
  allowWakeHub = false,
  offerParallelDispatch = false,
  goalRoundId,
  onHandoffToHub,
  onSent,
  onGoalMessageSent,
}: InlineJobMessageComposerProps) {
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [resolvedNodeId, setResolvedNodeId] = useState<string | null>(targetNodeId ?? null);
  const [hubWakeMode, setHubWakeMode] = useState<HubWakeSelectionMode>("resume");
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [parallelDispatch, setParallelDispatch] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "ok" | "error"; text: string } | null>(null);

  const isHub = jobType === "hub_reason";
  const isWaitingHuman = jobStatus === "waiting_human";
  const isActive = Boolean(jobStatus && HUMAN_MESSAGE_ACTIVE_STATUSES.has(jobStatus));
  const showArchivedHubModeSwitch = isHub && !isActive && allowWakeHub;
  const showParallelToggle = Boolean(isHub && !isActive && allowWakeHub && offerParallelDispatch);

  useEffect(() => {
    if (!showParallelToggle) setParallelDispatch(false);
  }, [showParallelToggle]);

  useEffect(() => {
    setResolvedNodeId(targetNodeId ?? null);
    setHubWakeMode("resume");
  }, [targetNodeId, jobId]);

  useEffect(() => {
    if (targetNodeId || !canvasId || !isActive || isHub || isWaitingHuman) return;
    let alive = true;
    const controller = new AbortController();
    void api.canvasSummary(canvasId, controller.signal).then((canvas) => {
      if (!alive) return;
      const found = canvas.nodes.find(
        (node) => node.job_id === jobId && (node.node_type === "intent" || node.node_type === "job" || node.node_type === "report"),
      );
      if (found) setResolvedNodeId(found.id);
    }).catch(() => {});
    return () => { alive = false; controller.abort(); };
  }, [canvasId, isActive, isHub, isWaitingHuman, jobId, targetNodeId]);

  const request = useHumanMessageRequest(canvasId ?? "", isWaitingHuman && canvasId ? jobId : null);
  const rawOpenUIForm = isWaitingHuman && request.status === "loaded"
    ? (request.request?.payload.openui_form ?? null)
    : null;
  const openuiForm = useInlineOpenUIHumanForm(rawOpenUIForm, `${canvasId ?? ""}:${jobId}`);
  const target: CreateCanvasHumanMessage["target"] | null = useMemo(() => {
    if (!canvasId || !projectId) return null;
    if (isWaitingHuman) return request.target;
    if (isHub && isActive) return { kind: "hub" };
    if (isHub && allowWakeHub) {
      return resolveHubMessageTarget({
        hasActiveHub: false,
        mode: hubWakeMode,
        resumeFromJobId: jobId,
        parallelDispatch: showParallelToggle && parallelDispatch,
      });
    }
    if (isActive && resolvedNodeId) return { kind: "job", node_id: resolvedNodeId };
    return null;
  }, [allowWakeHub, canvasId, hubWakeMode, isActive, isHub, isWaitingHuman, jobId, parallelDispatch, projectId, request.target, resolvedNodeId, showParallelToggle]);

  const trimmed = openuiForm.activeComposerMode === "form"
    ? openuiForm.formDraft.formattedBody.trim()
    : body.trim();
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
    if (openuiForm.activeComposerMode === "form" && openuiForm.formDraft.missingRequired.length > 0) {
      openuiForm.setShowFormValidation(true);
      setFeedback({
        tone: "error",
        text: `请先完成必填项：${openuiForm.formDraft.missingRequired.map((f) => f.label).join("、")}`,
      });
      return;
    }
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
      setParallelDispatch(false);
      openuiForm.resetForm();
      const baseFeedback = formatHumanMessageSubmitFeedback({
        targetKind: isWaitingHuman ? "request" : target.kind,
        targetLabel: displayTarget,
        status: normalized.status,
        canvasPaused: Boolean(created.canvas_paused),
        hasActiveAttempt: Boolean(jobStatus && ACTIVE_ATTEMPT_JOB_STATUSES.has(jobStatus)),
        parallelDispatch: Boolean(created.parallel_dispatch),
      });
      const resumeFeedback = formatHubResumeFeedback(normalized.hub_resume);
      setFeedback({
        tone: "ok",
        text: resumeFeedback ? `${baseFeedback}${resumeFeedback}` : baseFeedback,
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

  if (!canvasId && jobType === "goal_dispatcher" && projectId) {
    return (
      <GoalDispatcherInlineComposer
        projectId={projectId}
        goalRoundId={goalRoundId}
        onGoalMessageSent={onGoalMessageSent}
      />
    );
  }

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

      {showArchivedHubModeSwitch && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px]" role="group" aria-label="终态 Hub 唤醒模式">
          <span className="text-[var(--muted)]">唤醒方式：</span>
          <button
            type="button"
            aria-pressed={hubWakeMode === "resume"}
            onClick={() => setHubWakeMode("resume")}
            className={`rounded-full px-2 py-0.5 transition-colors ${
              hubWakeMode === "resume"
                ? "bg-white/[.12] text-[var(--text)] ring-1 ring-[var(--line-strong)]"
                : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
            }`}
          >
            续接此 Hub（{jobId.slice(0, 8)}）
          </button>
          <button
            type="button"
            aria-pressed={hubWakeMode === "fresh"}
            onClick={() => setHubWakeMode("fresh")}
            className={`rounded-full px-2 py-0.5 transition-colors ${
              hubWakeMode === "fresh"
                ? "bg-white/[.12] text-[var(--text)] ring-1 ring-[var(--line-strong)]"
                : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
            }`}
          >
            新开干净 Hub
          </button>
          <span className="w-full text-[var(--muted)]">
            {hubWakeMode === "resume"
              ? describeHubResumeHint(agentCli)
              : "新开干净 Hub：基于当前最新画布状态重起一轮，不携带此历史 Hub 对话包袱。"}
          </span>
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

      {showParallelToggle && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--line)] bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-[10px]">
          <button
            type="button"
            role="switch"
            aria-checked={parallelDispatch}
            disabled={busy}
            onClick={() => setParallelDispatch((prev) => !prev)}
            className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 transition-colors ${
              parallelDispatch
                ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40"
                : "text-[var(--muted)] hover:text-[var(--text)] ring-1 ring-[var(--line)]"
            }`}
          >
            <span>{parallelDispatch ? "已授权并行增派（单次生效）" : "授权并行增派给 Hub"}</span>
          </button>
        </div>
      )}

      {openuiForm.hasValidOpenUIForm && (
        <div className="mb-1.5">
          <InlineOpenUIHumanFormSwitch
            mode={openuiForm.activeComposerMode}
            disabled={busy}
            onSelectForm={() => openuiForm.setComposerMode("form")}
            onSelectText={() => {
              if (openuiForm.formDraft.formattedBody && !body.trim()) {
                setBody(openuiForm.formDraft.formattedBody);
              }
              openuiForm.setComposerMode("text");
            }}
          />
        </div>
      )}

      {(() => {
        const composerActions = (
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
        );
        return openuiForm.activeComposerMode === "form" && openuiForm.validOpenUIForm ? (
          <>
            <InlineOpenUIHumanFormBody
              source={openuiForm.validOpenUIForm}
              disabled={busy || (isWaitingHuman && !request.target)}
              showValidation={openuiForm.showFormValidation}
              values={openuiForm.formValues}
              onValuesChange={openuiForm.setFormValues}
              onDraftChange={openuiForm.handleFormDraftChange}
              onInvalid={openuiForm.handleFormInvalid}
            />
            <div className="ds-pi-composer-row justify-end">{composerActions}</div>
          </>
        ) : (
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
            {composerActions}
          </div>
        );
      })()}

      <div className="ds-pi-composer-meta">
        <span>
          目标：{displayTarget}
          {!target && isActive && !isWaitingHuman && !isHub ? "（正在解析节点…）" : ""}
        </span>
        <span className={trimmed.length > HUMAN_MESSAGE_MAX_LENGTH ? "text-red-400" : ""}>
          {openuiForm.activeComposerMode === "form" ? trimmed.length : body.length}/{HUMAN_MESSAGE_MAX_LENGTH}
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

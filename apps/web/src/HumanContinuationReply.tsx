import { validateHumanOpenUIFormSource, type HumanOpenUIFormValues } from "@deepsonar/shared-types";
import { useCallback, useMemo, useRef, useState } from "react";
import { api, type HumanContinuation } from "./api";
import { createClientUuid } from "./client-uuid";
import {
  OpenUIHumanFormRenderer,
  type HumanFormDraftState,
} from "./components/openui-human/OpenUIHumanFormRenderer";

const checkpointReasons = new Map<string, string>([
  ["HUMAN_CHECKPOINT_SECRET_DETECTED", "保存现场时命中凭据保护规则，平台已停止保存。"],
  ["HUMAN_CHECKPOINT_UNAVAILABLE", "运行资源已释放，没有可供续做的现场记录。"],
  ["HUMAN_CHECKPOINT_EXPIRED", "保存的现场已过期。"],
  ["HUMAN_CHECKPOINT_FILE_COUNT_LIMIT", "现场文件数量超过保存上限。"],
  ["HUMAN_CHECKPOINT_SIZE_LIMIT", "现场文件大小超过保存上限。"],
  ["HUMAN_CHECKPOINT_UNSAFE_FILE", "工作区包含不支持保存的文件类型或链接，平台已停止保存。"],
  ["HUMAN_CHECKPOINT_PROCESS_CHANGED", "保存现场前进程状态发生变化，平台已停止保存。"],
  ["HUMAN_CHECKPOINT_PROCESS_NOT_QUIESCENT", "保存现场前工作区进程未能静止，平台已停止保存。"],
  ["HUMAN_CHECKPOINT_TIMEOUT", "保存现场超时。"],
  ["HUMAN_CHECKPOINT_CAPTURE_FAILED", "平台未能保存现场。"],
  ["HUMAN_CHECKPOINT_SCAN_FAILED", "平台未能完成现场文件检查，具体原因无法从该错误码细分。"],
  ["HUMAN_CHECKPOINT_FILE_CHANGED", "现场文件在保存期间发生了变化。"],
  ["HUMAN_CHECKPOINT_WORKSPACE_CHANGED", "工作区在保存期间发生了变化。"],
  ["HUMAN_CHECKPOINT_HASH_MISMATCH", "现场文件未通过完整性校验。"],
  ["HUMAN_CHECKPOINT_PROCESS_BASELINE_UNAVAILABLE", "平台无法核对保存前的进程状态。"],
  ["HUMAN_CHECKPOINT_GUARD_UNAVAILABLE", "平台无法确认工作区在保存期间保持稳定。"],
  ["HUMAN_CHECKPOINT_GUARD_TIMEOUT", "等待工作区稳定时超时。"],
  ["HUMAN_CHECKPOINT_NOT_READY", "现场尚未准备好，稍后可再查看运行详情。"],
  ["HUMAN_CHECKPOINT_OWNER_CHANGED", "当前运行与断点记录的执行轮次不一致。"],
  ["HUMAN_CHECKPOINT_IDENTITY_CHANGED", "当前运行与断点记录的身份不一致。"],
  ["HUMAN_CONTINUATION_RESOURCES_PENDING", "原运行的资源仍在回收，稍后可再查看运行详情。"],
  ["HUMAN_CONTINUATION_USAGE_UNKNOWN", "原运行的用量尚未结清，请联系管理员核对用量记录。"],
  ["HUMAN_CONTINUATION_DELIVERY_UNRESOLVED", "上次回复的投递结果待核对，请联系管理员查看消息记录。"],
  ["EXECUTION_TIME_EXHAUSTED", "原运行的可用时间已耗尽或无法确认，请联系管理员核对。"],
  ["REPAIR_PAUSED", "任务已暂停，可到任务工作台核对暂停状态。"],
  ["SNAPSHOT_STALE", "原运行的配置已失效，请联系管理员核对。"],
]);

export function HumanContinuationReply({ continuation, canvasId, canReply, openuiForm }: {
  continuation: HumanContinuation; canvasId?: string | null; canReply: boolean; openuiForm?: string | null;
}) {
  const validFormSource = useMemo(() => {
    if (!openuiForm) return null;
    return validateHumanOpenUIFormSource(openuiForm).ok ? openuiForm : null;
  }, [openuiForm]);
  const [formInvalid, setFormInvalid] = useState(false);
  const hasValidForm = Boolean(validFormSource && !formInvalid);
  const [mode, setMode] = useState<"form" | "text">(validFormSource ? "form" : "text");
  const activeMode = hasValidForm ? mode : "text";
  const [formValues, setFormValues] = useState<HumanOpenUIFormValues>({});
  const [formDraft, setFormDraft] = useState<HumanFormDraftState>({
    formattedBody: "",
    missingRequired: [],
    hasInput: false,
  });
  const [showValidation, setShowValidation] = useState(false);
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submission = useRef<{ id: string; body: string } | null>(null);
  const sendingRef = useRef(false);
  const answered = continuation.status === "answered" || saved;
  const showReplyForm = !answered && continuation.status === "open" && canReply && Boolean(canvasId);
  const blocked = continuation.checkpoint_status === "blocked";
  const blocker = blocked ? continuation.checkpoint_error_code : continuation.resume_error_code;
  const reason = checkpointReasons.get(blocker ?? "");

  const handleDraftChange = useCallback((draft: HumanFormDraftState) => {
    setFormDraft(draft);
    if (draft.formattedBody) setBody(draft.formattedBody);
  }, []);

  const handleInvalidForm = useCallback(() => {
    setFormInvalid(true);
    setMode("text");
  }, []);

  const effectiveBody = activeMode === "form" ? formDraft.formattedBody : body;
  const canSubmit = activeMode === "form"
    ? Boolean(formDraft.hasInput && formDraft.missingRequired.length === 0 && effectiveBody.trim())
    : Boolean(effectiveBody.trim());

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canvasId || sendingRef.current || answered) return;
    if (activeMode === "form" && formDraft.missingRequired.length > 0) {
      setShowValidation(true);
      setError(`请先完成必填项：${formDraft.missingRequired.map((f) => f.label).join("、")}`);
      return;
    }
    const payloadBody = effectiveBody.trim();
    if (!payloadBody) return;
    sendingRef.current = true;
    setSending(true); setError(null);
    try {
      // A transport retry retains its exact payload and ID. Editing creates a new proposal.
      if (!submission.current || submission.current.body !== payloadBody) {
        submission.current = { id: createClientUuid(), body: payloadBody };
      }
      await api.createCanvasMessage(canvasId, { message_id: submission.current.id,
        target: { kind: "request", request_id: continuation.id, expected_revision: continuation.revision },
        body: submission.current.body, attachment_version_ids: [] });
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "回复未确认保存，请重试读取当前请求。");
    } finally { sendingRef.current = false; setSending(false); }
  }
  return <div className="mt-3 text-[12px] leading-5 text-zinc-400">
    {continuation.overdue_at && !answered && !blocked && continuation.status === "open" && (
      <p>回复时间已超过提醒阈值。{showReplyForm && "仍可回复此请求。"}</p>
    )}
    {answered && <p role="status">回复已保存，无需再次回复。</p>}
    {blocked ? <div role="status" className="text-amber-300 [overflow-wrap:anywhere]">
      <p>断点不可用。{reason ?? "当前运行无法从这个现场继续。"}
        {reason && <>（{blocker}）</>}</p>
    </div> : <>
      <p>{continuation.checkpoint_status === "preparing" ? "正在保存进度和释放运行资源。"
        : "进度已保存。"}</p>
      {blocker && <p role="status">续做暂受阻。{reason ? <>{reason}（{blocker}）</> : "请联系管理员核对本次运行记录。"}</p>}
    </>}
    {showReplyForm && <form onSubmit={submit} className="mt-3 space-y-2.5">
        {hasValidForm && (
          <div className="inline-flex rounded-full p-0.5" role="tablist" aria-label="回复模式" data-glass="thin">
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "form"}
              disabled={sending}
              onClick={() => setMode("form")}
              className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                activeMode === "form" ? "text-[var(--accent)]" : "text-[var(--muted)]"
              }`}
              style={activeMode === "form" ? { background: "var(--glass-input-focus-bg)" } : undefined}
            >
              结构化表单
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "text"}
              disabled={sending}
              onClick={() => {
                if (formDraft.formattedBody && !body.trim()) setBody(formDraft.formattedBody);
                setMode("text");
              }}
              className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                activeMode === "text" ? "text-[var(--accent)]" : "text-[var(--muted)]"
              }`}
              style={activeMode === "text" ? { background: "var(--glass-input-focus-bg)" } : undefined}
            >
              自由文本
            </button>
          </div>
        )}
        {activeMode === "form" && validFormSource ? (
          <OpenUIHumanFormRenderer
            source={validFormSource}
            disabled={sending}
            showValidation={showValidation}
            values={formValues}
            onValuesChange={setFormValues}
            onDraftChange={handleDraftChange}
            onInvalid={handleInvalidForm}
          />
        ) : (
          <label className="block">回复人工请求
            <textarea value={body} maxLength={8000} disabled={sending} onChange={event => setBody(event.target.value)}
              className="openui-human-option mt-1 block min-h-24 w-full rounded-xl border p-3 text-[var(--text)]"
              placeholder="说明核对结果或配置引用，请勿粘贴密钥。" />
          </label>
        )}
        <button type="submit" disabled={sending || (activeMode === "text" && !canSubmit)} className="human-message-inline-action mt-2 min-h-11 disabled:opacity-50">
          {sending ? "正在保存回复…" : blocked ? "仅保存回复" : "回复并继续"}
        </button>
        {error && <p role="alert">{error}</p>}
      </form>}
  </div>;
}

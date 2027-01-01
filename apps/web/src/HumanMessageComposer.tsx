import { ownsDrawerEscape } from "./components/interactions/drawer-escape";
import { validateHumanOpenUIFormSource, type HumanOpenUIFormValues } from "@deepsonar/shared-types";
import { CheckCircle, File, PaperPlaneTilt, UploadSimple, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, type CanvasHumanMessage, type CanvasNode, type CreateCanvasHumanMessage } from "./api";
import { createClientUuid } from "./client-uuid";
import {
  OpenUIHumanFormRenderer,
  type HumanFormDraftState,
} from "./components/openui-human/OpenUIHumanFormRenderer";
import { EMPTY_HUMAN_FORM_DRAFT, ordinaryDraftBody } from "./components/openui-human/InlineOpenUIHumanFormSlot";
import { HumanRequestDetails } from "./HumanRequestDetails";
import { useHumanMessageRequest } from "./use-human-message-request";
import {
  HUMAN_MESSAGE_MAX_LENGTH,
  humanMessageAssetKey,
  humanMessageTargetForNode,
  isReplyableHumanMessageTarget,
  humanInterventionKindLabel,
  humanInterventionSubjectKind,
  waitingHumanHubJob,
  type HumanInterventionItem,
  type HumanMessageJobRef,
} from "./human-messages";

const MAX_ATTACHMENTS = 20;

export function HumanMessageComposer({
  canvasId,
  projectId,
  selectedNode,
  intervention,
  jobs,
  onRetryIntervention,
  onClose,
  onSent,
}: {
  canvasId: string;
  projectId: string | null;
  selectedNode: CanvasNode | null;
  intervention?: HumanInterventionItem | null;
  jobs?: readonly HumanMessageJobRef[];
  onRetryIntervention?: () => void;
  onClose: () => void;
  onSent: (message: CanvasHumanMessage) => void;
}) {
  const inputId = useId();
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const dialogRef = useRef<HTMLElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nodeEligible = isReplyableHumanMessageTarget(selectedNode, jobs);
  const [targetKind, setTargetKind] = useState<"hub" | "job" | null>(nodeEligible ? "job" : null);
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [draftRequests, setDraftRequests] = useState<Partial<Record<"job" | "hub", Extract<CreateCanvasHumanMessage["target"], { kind: "request" }>>>>({});
  const trimmed = body.trim();
  const jobId = selectedNode?.job_id ?? (typeof selectedNode?.body_json.job_id === "string" ? selectedNode.body_json.job_id : null);
  const waitingJob = selectedNode?.status === "waiting_human"
    || jobs?.some(job => job.id === jobId && job.status === "waiting_human");
  const waitingHubJob = useMemo(() => waitingHumanHubJob(jobs), [jobs]);
  const waitingHub = Boolean(waitingHubJob);
  const [replyPurposes, setReplyPurposes] = useState<{ job: boolean; hub: boolean }>({
    job: Boolean(waitingJob),
    hub: false,
  });
  useEffect(() => {
    if (targetKind === "job" && waitingJob) setReplyPurposes((cur) => (cur.job ? cur : { ...cur, job: true }));
    if (targetKind === "hub" && waitingHub) setReplyPurposes((cur) => (cur.hub ? cur : { ...cur, hub: true }));
  }, [targetKind, waitingHub, waitingJob]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsDrawerEscape(event, dialogRef.current)) return;
      event.preventDefault();
      if (!busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);
  const activeWaiting = targetKind === "job" ? Boolean(waitingJob) : targetKind === "hub" ? waitingHub : false;
  const activeReplyPurpose = targetKind === "job" ? replyPurposes.job : targetKind === "hub" ? replyPurposes.hub : false;
  const activeRequestJobId = targetKind === "job" && waitingJob ? jobId : targetKind === "hub" && waitingHubJob ? waitingHubJob.id : null;
  const matchingIntervention = targetKind === "hub"
    ? (intervention && waitingHubJob && intervention.node.job_id === waitingHubJob.id ? intervention : null)
    : (intervention ?? null);
  const request = useHumanMessageRequest(canvasId, activeRequestJobId, matchingIntervention?.node.updated_at);
  const draftRequest = targetKind ? draftRequests[targetKind] ?? null : null;
  useEffect(() => {
    if (targetKind && !draftRequests[targetKind] && request.target) {
      setDraftRequests((cur) => (cur[targetKind] ? cur : { ...cur, [targetKind]: request.target! }));
    }
  }, [draftRequests, request.target, targetKind]);
  const requestChanged = Boolean(request.target && draftRequest && (request.target.request_id !== draftRequest.request_id
    || request.target.expected_revision !== draftRequest.expected_revision));
  const jobTarget = nodeEligible ? waitingJob || replyPurposes.job ? request.target : humanMessageTargetForNode(selectedNode, jobs) : null;
  const hubTarget = waitingHub || replyPurposes.hub ? request.target : { kind: "hub" as const };
  const target = targetKind === "job" ? jobTarget : targetKind === "hub" ? hubTarget : null;
  const waitingForCurrentRequest = Boolean(targetKind) && (Boolean(activeReplyPurpose && !activeWaiting)
    || Boolean(activeWaiting && (!request.target || !draftRequest || requestChanged))
    || Boolean(matchingIntervention?.pending && (matchingIntervention.detailStatus !== "loaded" || matchingIntervention.detailVersionMatches !== true)));
  const targetTitle = targetKind === "hub" ? "Hub" : targetKind === "job" ? selectedNode?.title ?? "当前运行" : "未选择";
  const currentPayload = activeWaiting ? request.request?.payload : null;
  const rawOpenUIForm = currentPayload?.openui_form ?? matchingIntervention?.openuiForm ?? null;
  const validOpenUIForm = useMemo(() => {
    if (!rawOpenUIForm) return null;
    return validateHumanOpenUIFormSource(rawOpenUIForm).ok ? rawOpenUIForm : null;
  }, [rawOpenUIForm]);
  const [formInvalid, setFormInvalid] = useState(false);
  const [composerMode, setComposerMode] = useState<"form" | "text">("form");
  const [formValues, setFormValues] = useState<HumanOpenUIFormValues>({});
  const [formDraft, setFormDraft] = useState<HumanFormDraftState>({
    formattedBody: "",
    missingRequired: [],
    hasInput: false,
  });
  const [showFormValidation, setShowFormValidation] = useState(false);
  const hasValidOpenUIForm = Boolean(validOpenUIForm && !formInvalid);
  const activeComposerMode = hasValidOpenUIForm ? composerMode : "text";
  const effectiveBody = activeComposerMode === "form" ? formDraft.formattedBody : body;
  const effectiveTrimmed = effectiveBody.trim();
  const canSubmit = Boolean(
    projectId
    && target
    && effectiveTrimmed.length >= 1
    && effectiveTrimmed.length <= HUMAN_MESSAGE_MAX_LENGTH
    && !busy
    && !waitingForCurrentRequest,
  );
  const handleFormDraftChange = useCallback((draft: HumanFormDraftState) => {
    setFormDraft(draft);
  }, []);
  const handleFormInvalid = useCallback(() => {
    setFormInvalid(true);
    setComposerMode("text");
  }, []);
  useEffect(() => {
    setFormInvalid(false);
  }, [rawOpenUIForm]);
  const showCurrentRequest = activeWaiting;
  const confirmOrdinary = () => {
    if (!targetKind || activeWaiting || !activeReplyPurpose || busy) return;
    setBody(ordinaryDraftBody(body, formDraft.formattedBody));
    setFormDraft(EMPTY_HUMAN_FORM_DRAFT);
    setFormValues({});
    setShowFormValidation(false);
    setError("");
    setReplyPurposes(current => ({ ...current, [targetKind]: false }));
    setDraftRequests(current => {
      const next = { ...current };
      delete next[targetKind];
      return next;
    });
  };
  const canvasDetailFailed = matchingIntervention?.pending && matchingIntervention.detailStatus === "error";
  const retryRequest = () => { request.retry(); onRetryIntervention?.(); setError(""); };
  const totalBytes = useMemo(() => files.reduce((sum, file) => sum + file.size, 0), [files]);

  const addFiles = (incoming: FileList | null) => {
    if (!incoming) return;
    setError("");
    setFiles((current) => [...current, ...Array.from(incoming)].slice(0, MAX_ATTACHMENTS));
    if (fileRef.current) fileRef.current.value = "";
  };

  const submit = async () => {
    if (activeComposerMode === "form" && formDraft.missingRequired.length > 0) {
      setShowFormValidation(true);
      setError(`请先完成必填项：${formDraft.missingRequired.map((f) => f.label).join("、")}`);
      return;
    }
    if (!canSubmit || !projectId || !target) return;
    setBusy(true);
    setError("");
    let messageId: string;
    try {
      messageId = createClientUuid();
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(`消息编号生成失败：${cause instanceof Error ? cause.message : String(cause)}。消息未发送。`);
      setProgress("");
      setBusy(false);
      return;
    }
    setProgress(files.length ? `正在上传 0 / ${files.length} 个附件` : "正在建立消息账本");
    const versionIds: string[] = [];
    for (let index = 0; index < files.length; index += 1) {
      try {
        const file = files[index];
        const asset = await api.uploadProjectSharedAsset(
          projectId,
          file,
          humanMessageAssetKey(messageId, file.name, index),
          { purpose: "human-message", message_id: messageId },
        );
        versionIds.push(asset.version_id);
        if (mountedRef.current) setProgress(`正在上传 ${index + 1} / ${files.length} 个附件`);
      } catch (cause) {
        if (!mountedRef.current) return;
        setError(`附件上传失败（${index + 1}/${files.length}）：${cause instanceof Error ? cause.message : String(cause)}。消息未发送；已上传的资产仍保留在项目共享资产中。`);
        setProgress("");
        setBusy(false);
        return;
      }
    }
    try {
      if (mountedRef.current) setProgress("附件完整，正在发送消息");
      const created = await api.createCanvasMessage(canvasId, {
        message_id: messageId,
        target,
        body: effectiveTrimmed,
        attachment_version_ids: versionIds,
      });
      if (!mountedRef.current) return;
      onSent({ ...created, status: created.status ?? created.delivery_status ?? "planned", attachments: created.attachments ?? [] });
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(`消息发送失败：${cause instanceof Error ? cause.message : String(cause)}。系统不会自动重发；请确认目标状态后手动重新发送。`);
      setProgress("");
      setBusy(false);
    }
  };

  return (
    <div className="theme-overlay human-message-layer" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <section ref={dialogRef} className="theme-drawer human-message-composer" role="dialog" aria-modal="true" aria-labelledby={`${inputId}-title`}>
        <header>
          <div>
            <h2 id={`${inputId}-title`}>发送人工消息</h2>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="关闭发消息面板"><X size={17} /></button>
        </header>

        <div className="human-message-composer-body">
          {(matchingIntervention || showCurrentRequest) && (
            <section className="rounded-xl bg-amber-400/[.04] p-3 ring-1 ring-amber-300/15" aria-label="关联人工请求">
              <div className="font-mono text-[10px] text-amber-300">关联请求 · {matchingIntervention ? humanInterventionKindLabel(matchingIntervention.node) : "当前人工请求"}</div>
              <HumanRequestDetails
                reason={currentPayload?.reason ?? matchingIntervention?.reason ?? ""}
                guidance={currentPayload ? currentPayload.guidance ?? null : matchingIntervention?.guidance ?? null}
                guidanceStatus={showCurrentRequest ? request.status === "loaded" ? currentPayload?.guidance ? "available" : "missing" : request.status : matchingIntervention?.guidanceStatus ?? "loading"}
                detailStatus={canvasDetailFailed ? "error" : showCurrentRequest ? request.status : matchingIntervention?.detailStatus ?? "loading"}
                detailVersionMatches={showCurrentRequest ? request.status === "loaded" && (!matchingIntervention || matchingIntervention.detailVersionMatches === true) : matchingIntervention?.detailVersionMatches === true}
                detailError={canvasDetailFailed ? matchingIntervention.detailError : showCurrentRequest ? request.error : matchingIntervention?.detailError}
                subjectKind={currentPayload ? (currentPayload.subject?.type === "platform_blocker" ? currentPayload.subject.kind : null)
                  : matchingIntervention ? humanInterventionSubjectKind(matchingIntervention.node) : null}
                defaultOpen={!hasValidOpenUIForm}
                onRetry={showCurrentRequest ? retryRequest : onRetryIntervention}
              />
            </section>
          )}
          {Boolean(targetKind) && activeReplyPurpose && !activeWaiting && <div className="human-message-feedback" role="alert">
            当前运行已不再等待人工回复，已暂停发送。草稿和附件已保留。
            {(targetKind === "hub" || nodeEligible) && (
              <button type="button" disabled={busy} onClick={confirmOrdinary}>确认改作普通消息</button>
            )}
          </div>}
          {showCurrentRequest && requestChanged && <div className="human-message-feedback" role="alert">
            人工问题或版本已变化。草稿和附件已保留，请核对上方当前问题，确认后再发送。
            <button type="button" disabled={busy || !request.target || Boolean(matchingIntervention?.pending && (matchingIntervention.detailStatus !== "loaded" || !matchingIntervention.detailVersionMatches))}
              onClick={() => targetKind && request.target && setDraftRequests((cur) => ({ ...cur, [targetKind]: request.target! }))}>确认用此草稿回复当前问题</button>
          </div>}
          <fieldset disabled={busy}>
            <legend>发送目标</legend>
            {!nodeEligible && (
              <p className="human-message-target-hint">当前上下文没有可投递的活动 intent / job / report。human 节点不能投递；若要发给 Hub，请显式选择。</p>
            )}
            <label className={targetKind === "hub" ? "is-selected" : ""}>
              <input type="radio" name={`${inputId}-target`} checked={targetKind === "hub"} onChange={() => setTargetKind("hub")} />
              <span><strong>Hub</strong><small>发送给当前任务的活跃 Hub；没有活跃 Hub 时由系统唤醒</small></span>
            </label>
            <label className={`${targetKind === "job" ? "is-selected" : ""} ${nodeEligible ? "" : "is-disabled"}`}>
              <input type="radio" name={`${inputId}-target`} checked={targetKind === "job"} disabled={!nodeEligible} onChange={() => setTargetKind("job")} />
              <span><strong>{nodeEligible ? selectedNode.title : "当前选中的运行节点"}</strong><small>{nodeEligible ? `${selectedNode.node_type} · ${selectedNode.status} · 直接投递此运行会话` : "仅活动运行或 Job 仍为 waiting_human 的 intent / job / report 可发送"}</small></span>
            </label>
          </fieldset>

          {hasValidOpenUIForm && (
            <div className="inline-flex self-start rounded-full p-0.5" role="tablist" aria-label="回复编辑模式" data-glass="thin">
              <button
                type="button"
                role="tab"
                aria-selected={activeComposerMode === "form"}
                disabled={busy}
                onClick={() => setComposerMode("form")}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  activeComposerMode === "form" ? "text-[var(--accent)]" : "text-[var(--muted)]"
                }`}
                style={activeComposerMode === "form" ? { background: "var(--glass-input-focus-bg)" } : undefined}
              >
                结构化表单
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeComposerMode === "text"}
                disabled={busy}
                onClick={() => {
                  if (formDraft.formattedBody && !body.trim()) setBody(formDraft.formattedBody);
                  setComposerMode("text");
                }}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  activeComposerMode === "text" ? "text-[var(--accent)]" : "text-[var(--muted)]"
                }`}
                style={activeComposerMode === "text" ? { background: "var(--glass-input-focus-bg)" } : undefined}
              >
                自由文本
              </button>
            </div>
          )}

          {activeComposerMode === "form" && validOpenUIForm && (
            <OpenUIHumanFormRenderer
              source={validOpenUIForm}
              disabled={busy}
              showValidation={showFormValidation}
              values={formValues}
              onValuesChange={setFormValues}
              onDraftChange={handleFormDraftChange}
              onInvalid={handleFormInvalid}
            />
          )}

          {activeComposerMode === "text" && (
            <label className="human-message-body-field" htmlFor={`${inputId}-body`}>
              <span><strong>消息正文</strong><small className={trimmed.length > HUMAN_MESSAGE_MAX_LENGTH ? "is-error" : ""}>{body.length} / {HUMAN_MESSAGE_MAX_LENGTH}</small></span>
              <textarea id={`${inputId}-body`} value={body} disabled={busy} maxLength={HUMAN_MESSAGE_MAX_LENGTH} rows={8} onChange={(event) => setBody(event.target.value)} placeholder={`写给 ${targetTitle} 的明确上下文、要求或更正…`} />
            </label>
          )}

          <div className="human-message-files">
            <div><strong>附件</strong><small>{files.length} / {MAX_ATTACHMENTS}{files.length ? ` · ${totalBytes.toLocaleString()} bytes` : ""}</small></div>
            <input ref={fileRef} type="file" multiple disabled={busy || files.length >= MAX_ATTACHMENTS} onChange={(event) => addFiles(event.target.files)} aria-label="选择消息附件" />
            <button type="button" disabled={busy || files.length >= MAX_ATTACHMENTS} onClick={() => fileRef.current?.click()}><UploadSimple size={15} /> 选择文件</button>
            {files.length > 0 && <ul>{files.map((file, index) => <li key={`${file.name}:${file.lastModified}:${index}`}><File size={14} /><span><strong>{file.name}</strong><small>{file.size.toLocaleString()} bytes · {file.type || "未知类型"}</small></span><button type="button" disabled={busy} aria-label={`移除 ${file.name}`} onClick={() => setFiles((current) => current.filter((_, fileIndex) => fileIndex !== index))}><X size={13} /></button></li>)}</ul>}
          </div>

          {error && <div className="human-message-feedback is-error" role="alert">{error}
            {showCurrentRequest && <button type="button" disabled={busy} onClick={retryRequest}>重新读取当前请求</button>}
          </div>}
          {progress && <div className="human-message-feedback" aria-live="polite"><CheckCircle size={14} /> {progress}</div>}
        </div>

        <footer>
          <span>{waitingForCurrentRequest ? "正在核对请求版本，暂不能按旧上下文发送" : "发送失败不静默重试"} · 目标 {targetTitle}</span>
          <div><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="button" className="is-primary" disabled={!canSubmit} onClick={() => void submit()}><PaperPlaneTilt size={15} /> {busy ? "发送中…" : "发送消息"}</button></div>
        </footer>
      </section>
    </div>
  );
}

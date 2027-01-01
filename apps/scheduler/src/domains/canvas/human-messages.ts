import { DISPATCH_CLAIM_ADVISORY_KEY, maybeTriggerHub, rulesForProject } from "../../core.js";
import { isStdinClosedBeforeWriteError } from "@deepsonar/runtime-sandbox";
import { lockContinuationBudget } from "../job-control/continuation-budget.js";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { sql } from "../../db.js";
import { inc } from "../../metrics.js";
import { canvasExecutionIsPaused } from "../../task-execution-control.js";
import { hubRoundLimitLabel, isHubRoundWithinBudget } from "../hub-orchestration/policy.js";
import { previewHubResumeForTarget, type HubResumePreview } from "../hub-orchestration/hub-session-resume.js";
import { beginEffect, markEffectUnknown, settleEffect } from "../job-attempt/index.js";
import { readCanvasEffectCloseSummary, type CanvasEffectVisibilityItem } from "../hub-orchestration/close-gate.js";
import { readSharedAssetBlob } from "../shared-assets/index.js";
import { pumpHumanContinuations } from "../job-control/human-continuation-pump.js";
import { notifyProjectGoalAutopilotInTx } from "../project-goal-autopilot/store.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { fitPostgresText } from "../event-ingestion/pg-text-safety.js";

const HUB_WAKE_FINISHED_ROOT_STATUSES = new Set(["analysis_complete", "reporting", "succeeded"]);

export function classifyHubWakeBlocker(input: {
  canvasStatus?: string | null;
  rootStatus?: string | null;
  succeededHubRounds: number;
  maxHubRounds: number;
}): { code: string; message: string } {
  if (String(input.canvasStatus ?? "") === "archived") {
    return {
      code: "HUB_WAKE_CANVAS_ARCHIVED",
      message: "该任务已归档，无法自动唤醒 Hub；请先恢复归档或新建任务。",
    };
  }
  if (HUB_WAKE_FINISHED_ROOT_STATUSES.has(String(input.rootStatus ?? ""))) {
    return {
      code: "HUB_WAKE_TASK_FINISHED",
      message: "该任务已完成分析或已进入交付阶段，无法再唤醒 Hub；如需补充排查，请新建任务或显式重试。",
    };
  }
  if (!isHubRoundWithinBudget(input.succeededHubRounds, input.maxHubRounds)) {
    const limitLabel = hubRoundLimitLabel(input.maxHubRounds);
    return {
      code: "HUB_WAKE_BUDGET_EXHAUSTED",
      message: `该任务 Hub 决策轮次已达上限（${limitLabel}），无法自动唤醒新 Hub；请调整项目轮次上限或新建任务。`,
    };
  }
  return {
    code: "HUB_WAKE_UNAVAILABLE",
    message: "当前任务状态不允许自动唤醒 Hub，请核对任务执行与决策状态后重试。",
  };
}

export type HumanMessageStatus = "planned" | "injected" | "acknowledged" | "unknown" | "failed";

export interface HumanMessageAttachment {
  version_id: string;
  filename: string;
  workspace_path: string;
  content_sha256: string;
  bytes: number;
  blob_uri: string;
}

export interface HumanMessageRuntimeControl {
  sendMessage(content: string): Promise<void>;
  writeWorkspaceFile(filePath: string, bytes: Buffer): Promise<void>;
}

const ACTIVE_STATUSES = ["pending", "claimed", "provisioning", "running", "waiting_human"];
const runtimeControls = new Map<string, {control:HumanMessageRuntimeControl;attemptId:string}>();

export function safeHumanMessageFilename(value: string): string {
  const base = path.posix.basename(value.replaceAll("\\", "/"));
  const safe = base.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^\.+/u, "").slice(0, 180);
  return safe || "attachment";
}

export function humanMessageWorkspacePath(messageId: string, filename: string): string {
  return `/workspace/.deepsonar/inbox/${messageId}/${safeHumanMessageFilename(filename)}`;
}

function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 500);
}

function deliveryText(
  message: Record<string, unknown>,
  attachments: HumanMessageAttachment[],
  blockingEffects: readonly CanvasEffectVisibilityItem[] = [],
  blockingTruncated = false,
): string {
  const attachmentLines = attachments.length === 0
    ? "无"
    : attachments.map((item) => `- ${item.workspace_path} (sha256=${item.content_sha256}, bytes=${item.bytes})`).join("\n");
  const effectStatusBlock = blockingEffects.length === 0
    ? ""
    : `\n\n[Scheduler 效果对账状态]\n同画布仍有 ${blockingEffects.length}${blockingTruncated ? "+" : ""} 条无法自动对账的阻塞外部效果（undecided，不会自动重放或结算）：\n`
      + blockingEffects.map((item) => `- job=${item.job_id} (${item.job_type}/${item.job_status}) effect=${item.effect_row_id} kind=${item.effect_kind} status=${item.status} replay=${item.replay_policy} missing=${item.missing_evidence} settlement_path=${item.settlement_path ?? "none"}`).join("\n")
      + "\n上述条目无法通过人工回复 reconcile 或 Hub 重提 complete 自动结清，须由管理员核实宿主证据后通过上述单条见证结清路径处理；在未结清前勿重复空转提交 complete。";
  return `[DeepSonar 人工消息]\nmessage_id: ${String(message.id)}\n\n${String(message.body)}\n\n不可变附件：\n${attachmentLines}${effectStatusBlock}\n\n请明确处理这条人工消息；完成阅读与纳入工作后，必须调用 ack_human_message({ message_id: \"${String(message.id)}\" })。普通文本回复不会被视为确认。`;
}

async function loadAttachments(messageId: string): Promise<HumanMessageAttachment[]> {
  const rows = await sql`
    SELECT a.version_id, a.filename, a.workspace_path, a.content_sha256, a.bytes, b.blob_uri
    FROM human_message_attachments a
    JOIN shared_asset_versions v ON v.id = a.version_id
    JOIN shared_asset_blobs b ON b.content_sha256 = v.content_sha256
    WHERE a.message_id = ${messageId}
    ORDER BY a.workspace_path`;
  return rows.map((row) => ({ ...row, bytes: Number(row.bytes) })) as unknown as HumanMessageAttachment[];
}

/**
 * 仅当未写入任何工作区附件、尚未完成 sendMessage、且捕获到宿主不可伪造的写前 stdin 关闭证明时，
 * 才允许将已建账的 `human_message` 投递结算为无外部副作用的 `failed / settled(external_effect=false)`。
 */
export function canSettleHumanMessageNotSent(input: {
  sendingAttemptId: string | undefined;
  sent: boolean;
  attachmentCount: number;
  workspaceAttachmentWriteStarted: boolean;
  error: unknown;
}): boolean {
  return Boolean(
    input.sendingAttemptId
    && !input.sent
    && input.attachmentCount === 0
    && !input.workspaceAttachmentWriteStarted
    && isStdinClosedBeforeWriteError(input.error),
  );
}

/**
 * 任何已建账或已开始向运行工作区写入附件的投递在失败时都不得降级为普通 `failed`，
 * 仅在满足 `canSettleHumanMessageNotSent` 时才允许结算为无外部副作用的 `failed`。
 */
export function resolveHumanMessageFailureStatus(input: {
  sendingAttemptId: string | undefined;
  sent: boolean;
  attachmentCount: number;
  workspaceAttachmentWriteStarted: boolean;
  error: unknown;
}): { status: "unknown" | "failed"; preWriteClosed: boolean } {
  const preWriteClosed = canSettleHumanMessageNotSent(input);
  const status = (input.sendingAttemptId || input.workspaceAttachmentWriteStarted) && !preWriteClosed
    ? "unknown"
    : "failed";
  return { status, preWriteClosed };
}

type BlockedReason = "no_active_attempt" | "runtime_unavailable" | "resume_pending";

async function recordBlockedDelivery(id: string, reason: BlockedReason): Promise<HumanMessageStatus> {
  const [changed] = await sql`UPDATE human_messages SET error=${reason}, updated_at=now()
    WHERE id=${id} AND import_origin IS NULL AND delivery_status='planned' AND delivery_started_at IS NULL
      AND error IS DISTINCT FROM ${reason} RETURNING id`;
  if (changed) inc("deepsonar_human_delivery_blocked_total", { reason });
  return "planned";
}

/** 仅收口从未开始投递的消息。已认领的消息仍走效果对账，不能据此重放。 */
export async function expirePlannedDeliveries(): Promise<number> {
  const rows = await sql`
    WITH due AS (
      SELECT id FROM human_messages
      WHERE delivery_status='planned' AND delivery_started_at IS NULL AND import_origin IS NULL
        AND planned_at <= now() - interval '10 minutes'
      ORDER BY planned_at, id LIMIT 200 FOR UPDATE SKIP LOCKED
    ), expired AS (
      UPDATE human_messages m SET delivery_status='failed', error='投递超时，10 分钟内未能开始投递', updated_at=now()
      FROM due WHERE m.id=due.id AND m.delivery_status='planned' AND m.delivery_started_at IS NULL
      RETURNING m.human_node_id
    )
    UPDATE canvas_nodes n SET status='failed', updated_at=now(),
      body_json=n.body_json || '{"delivery_blocked_reason":"planned_timeout"}'::jsonb
    FROM expired WHERE n.id=expired.human_node_id AND n.node_type='human' RETURNING n.id`;
  if (rows.length) {
    inc("deepsonar_human_delivery_blocked_total", { reason: "planned_timeout" }, rows.length);
    console.warn(`[human-message] ${rows.length} 条消息投递超时`);
  }
  return rows.length;
}

export async function deliverHumanMessage(messageId: string, control?: HumanMessageRuntimeControl): Promise<HumanMessageStatus> {
  const effectId = `human_message:${messageId}`;
  let sendingAttemptId: string | undefined;
  let sent = false;
  let attachmentCount = 0;
  let workspaceAttachmentWriteStarted = false;
  try {
    const [message] = await sql`
      SELECT m.*, j.type AS target_job_type, a.id AS active_attempt_id,a.attempt_no,r.target_attempt_no,r.resumed_at
      FROM human_messages m
      JOIN jobs j ON j.id = m.target_job_id
      LEFT JOIN job_attempts a ON a.job_id = j.id AND a.status = 'active'
      LEFT JOIN human_requests r ON r.id=m.request_id
      WHERE m.id = ${messageId}`;
    if (!message || message.import_origin || message.delivery_status !== "planned") return (message?.delivery_status ?? "failed") as HumanMessageStatus;
    if (message.delivery_started_at) {
      return await sql.begin(async tx => {
        const [changed] = await tx`UPDATE human_messages SET delivery_status='unknown',
          error='delivery settlement missing; never replayed', updated_at=now()
          WHERE id=${messageId} AND delivery_status='planned' RETURNING human_node_id`;
        if (changed) {
          await tx`UPDATE canvas_nodes SET status='unknown', updated_at=now() WHERE id=${changed.human_node_id}`;
          return "unknown" as const;
        }
        const [current] = await tx<{ delivery_status: HumanMessageStatus }[]>`
          SELECT delivery_status FROM human_messages WHERE id=${messageId}`;
        return current?.delivery_status ?? "unknown";
      });
    }
    const attemptId = message.active_attempt_id;
    if (typeof attemptId !== "string" || !attemptId) return recordBlockedDelivery(messageId, "no_active_attempt");
    const registered = runtimeControls.get(String(message.target_job_id));
    const activeControl = control ?? registered?.control;
    if (!activeControl || ((!control || message.request_id) && registered?.attemptId !== attemptId)) return recordBlockedDelivery(messageId, "runtime_unavailable");
    if(message.request_id&&(!message.resumed_at||message.attempt_no!==message.target_attempt_no)) return recordBlockedDelivery(messageId, "resume_pending");
    const attachments = await loadAttachments(messageId);
    attachmentCount = attachments.length;
    const inputDigest = createHash("sha256")
      .update(JSON.stringify({ id: messageId, body: message.body, attachments: attachments.map(({ version_id, content_sha256, bytes }) => ({ version_id, content_sha256, bytes })) }))
      .digest("hex");

    const attachmentBytes: Array<{ attachment: HumanMessageAttachment; bytes: Buffer }> = [];
    for (const attachment of attachments) {
      const bytes = await readSharedAssetBlob(attachment.blob_uri);
      if (bytes.byteLength !== attachment.bytes || createHash("sha256").update(bytes).digest("hex") !== attachment.content_sha256) {
        throw new Error("human_message_attachment_integrity_failed");
      }
      attachmentBytes.push({ attachment, bytes });
    }

    // 先认领投递并写入 effect_pending 账本，再执行任何工作区附件写入或 stdin 投递，
    // 确保附件写入中途失败时始终保留 durable unknown 效果且禁止自动重放。
    const started = await sql.begin(async (tx) => {
      const claimed = await tx`
        UPDATE human_messages SET delivery_started_at=now(), error=NULL, updated_at=now()
        WHERE id=${messageId} AND delivery_status='planned' AND delivery_started_at IS NULL
        RETURNING id`;
      if (claimed.length === 0) return false;
      const attempt = await beginEffect(tx as unknown as typeof sql, attemptId, {
        effectId,
        kind: "canvas_delivery",
        replayPolicy: "never",
        inputDigest,
        resourceIdentity: { canvas_id: String(message.canvas_id), message_id: messageId, target_job_id: String(message.target_job_id) },
        intent: { kind: "human_message", attachment_count: attachments.length },
      });
      if (!attempt) throw new Error("目标 Job 的活动 Attempt 已结束");
      return true;
    });
    if (!started) return "planned";

    sendingAttemptId = attemptId;
    for (const { attachment, bytes } of attachmentBytes) {
      workspaceAttachmentWriteStarted = true;
      await activeControl.writeWorkspaceFile(attachment.workspace_path, bytes);
    }
    let blockingEffects: CanvasEffectVisibilityItem[] = [];
    let blockingTruncated = false;
    if (message.target_job_type === "hub_reason" && message.canvas_id) {
      try {
        const effectSummary = await readCanvasEffectCloseSummary(sql, String(message.canvas_id), {
          excludeJobId: String(message.target_job_id),
          limit: 5,
        });
        blockingEffects = effectSummary.blocking_effects;
        blockingTruncated = effectSummary.blocking_effects_truncated;
      } catch { /* Read-only enrichment must never block human message delivery. */ }
    }
    await activeControl.sendMessage(deliveryText(message, attachments, blockingEffects, blockingTruncated));
    sent = true;
    return await sql.begin(async (tx) => {
      const [receipt] = await tx`UPDATE human_messages SET delivery_status='injected', delivered_at=now(),
        attempt_id=${attemptId}::uuid, updated_at=now() WHERE id=${messageId} AND delivery_status='planned'
        AND (attempt_id IS NULL OR attempt_id=${attemptId}::uuid) RETURNING human_node_id`;
      if (!receipt) {
        await markEffectUnknown(tx as unknown as typeof sql, attemptId, effectId, "delivery receipt unavailable for sending attempt");
        return "unknown" as const;
      }
      await tx`UPDATE canvas_nodes SET status='injected', updated_at=now() WHERE id=${receipt.human_node_id}`;
      await settleEffect(tx as unknown as typeof sql, attemptId, effectId, { status: "settled", outcome: { delivery_status: "injected" } });
      return "injected" as const;
    });
  } catch (error) {
    const safeError = boundedError(error);
    const { status, preWriteClosed } = resolveHumanMessageFailureStatus({
      sendingAttemptId,
      sent,
      attachmentCount,
      workspaceAttachmentWriteStarted,
      error,
    });
    try {
      await sql.begin(async (tx) => {
        const [current] = await tx`SELECT human_node_id FROM human_messages WHERE id=${messageId} AND delivery_status='planned' FOR UPDATE`;
        if (current) {
          await tx`UPDATE human_messages SET delivery_status=${status}, error=${safeError}, updated_at=now() WHERE id=${messageId} AND delivery_status='planned'`;
          await tx`UPDATE canvas_nodes SET status=${status}, updated_at=now() WHERE id=${String(current.human_node_id)}`;
        }
        if (preWriteClosed && sendingAttemptId) {
          await settleEffect(tx as unknown as typeof sql, sendingAttemptId, effectId, {
            status: "settled",
            error: safeError,
            outcome: { delivery_status: "not_sent", external_effect: false, reason: "stdin_closed_before_write" },
          });
        } else if (sendingAttemptId) {
          await markEffectUnknown(tx as unknown as typeof sql, sendingAttemptId, effectId, safeError);
        }
      });
    } catch (settlementError) {
      console.error("[human-message] delivery settlement failed message=%s:", messageId, boundedError(settlementError));
    }
    console.error("[human-message] delivery failed message=%s status=%s:", messageId, status, safeError);
    return status;
  }
}

export async function registerHumanMessageRuntime(jobId: string, control: HumanMessageRuntimeControl, expectedAttemptId?:string): Promise<() => void> {
  const [attempt]=await sql`SELECT id FROM job_attempts WHERE job_id=${jobId} AND status='active'`;
  if(!attempt||(expectedAttemptId&&attempt.id!==expectedAttemptId)) throw new Error("HUMAN_MESSAGE_ATTEMPT_NOT_ACTIVE");
  const registration={control,attemptId:String(attempt.id)};
  runtimeControls.set(jobId, registration);
  const planned = await sql`
    SELECT id FROM human_messages
    WHERE target_job_id=${jobId} AND delivery_status='planned'
    ORDER BY planned_at, id`;
  for (const message of planned) await deliverHumanMessage(String(message.id), control);
  return () => {
    if (runtimeControls.get(jobId) === registration) runtimeControls.delete(jobId);
  };
}

export async function createHumanMessage(input: {
  id: string;
  canvasId: string;
  target:
    | { kind: "hub"; hub_mode?: "auto" | "fresh" | "resume"; resume_from_job_id?: string; parallel_dispatch?: boolean }
    | { kind: "job"; node_id: string }
    | { kind: "request"; request_id: string; expected_revision: number };
  body: string;
  attachmentVersionIds: string[];
  historicalContinuation?: boolean;
}): Promise<Record<string, unknown>> {
  const attachmentVersionIds = [...new Set(input.attachmentVersionIds)].sort();
  const requestedResumeJobId = input.target.kind === "hub" ? (input.target.resume_from_job_id ?? null) : null;
  const requestedHubMode = input.target.kind === "hub"
    ? (input.target.hub_mode ?? (requestedResumeJobId ? "resume" : "auto"))
    : null;
  const parallelDispatch = input.target.kind === "hub" && input.target.parallel_dispatch === true;
  if (input.target.kind === "hub" && requestedHubMode === "resume" && !requestedResumeJobId) {
    throw new HumanInterventionError(400, "HUB_RESUME_SOURCE_REQUIRED", "续接旧 Hub 必须提供 resume_from_job_id。");
  }
  if (input.target.kind === "hub" && requestedHubMode === "fresh" && requestedResumeJobId) {
    throw new HumanInterventionError(400, "HUB_RESUME_MODE_CONFLICT", "新开干净 Hub 不得携带 resume_from_job_id。");
  }
  const result = await sql.begin(async (tx) => {
    if (input.target.kind === "request") await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
    const [canvas] = await tx`SELECT id, project_id, status, target_json FROM canvases WHERE id=${input.canvasId} FOR UPDATE`;
    if (!canvas) throw Object.assign(new Error("canvas not found"), { statusCode: 404 });
    const canvasPaused = canvasExecutionIsPaused(canvas.target_json);
    const [existing] = await tx`SELECT * FROM human_messages WHERE id=${input.id}`;
    if (existing) {
      let existingResumeJobId: string | null = null;
      let existingHubMode: string | null = null;
      let existingHubResume: HubResumePreview | null = null;
      let existingParallelDispatch = false;
      if (existing.human_node_id) {
        const [existingNode] = await tx`SELECT body_json FROM canvas_nodes WHERE id=${existing.human_node_id}`;
        const bodyObj = existingNode?.body_json as {
          hub_mode?: unknown;
          resume_from_job_id?: unknown;
          hub_resume?: unknown;
          parallel_dispatch?: unknown;
        } | undefined;
        existingParallelDispatch = Boolean(bodyObj?.parallel_dispatch);
        if (existing.target_kind === "hub") {
          existingResumeJobId = typeof bodyObj?.resume_from_job_id === "string" ? bodyObj.resume_from_job_id : null;
          existingHubMode = typeof bodyObj?.hub_mode === "string" ? bodyObj.hub_mode : (existingResumeJobId ? "resume" : "auto");
          if (bodyObj?.hub_resume && typeof bodyObj.hub_resume === "object" && !Array.isArray(bodyObj.hub_resume)) {
            existingHubResume = bodyObj.hub_resume as HubResumePreview;
          }
        }
      }
      const sameTarget = input.target.kind==='request'
        ? existing.request_id===input.target.request_id&&Number(existing.request_revision)===input.target.expected_revision
        : !existing.request_id && existing.target_kind === input.target.kind &&
          (input.target.kind === "hub"
            ? existingResumeJobId === requestedResumeJobId && existingHubMode === requestedHubMode && existingParallelDispatch === parallelDispatch
            : String(existing.target_node_id ?? "") === input.target.node_id);
      if (String(existing.canvas_id) !== input.canvasId || String(existing.body) !== input.body || !sameTarget) {
        throw Object.assign(new Error("message_id 已用于不同消息"), { statusCode: 409 });
      }
      const attached = await tx`SELECT version_id FROM human_message_attachments WHERE message_id=${input.id} ORDER BY version_id`;
      const existingVersionIds = attached.map((row) => String(row.version_id)).sort();
      if (existingVersionIds.length !== attachmentVersionIds.length || existingVersionIds.some((id, index) => id !== attachmentVersionIds[index])) {
        throw Object.assign(new Error("message_id 已用于不同附件集合"), { statusCode: 409 });
      }
      return { message: existing, created: false, canvasPaused, hubResume: existingHubResume, parallelDispatch: existingParallelDispatch };
    }
    let targetNode: Record<string, unknown> | undefined;
    let targetJob: Record<string, unknown> | undefined;
    let request:Record<string,unknown>|undefined;
    if(input.target.kind==='request') {
      const [locator]=await tx`SELECT job_id FROM human_requests WHERE id=${input.target.request_id} AND canvas_id=${input.canvasId}`;
      if(!locator) throw new HumanInterventionError(404,"HUMAN_REQUEST_NOT_FOUND","人工请求不存在或不属于当前任务。");
      await lockContinuationBudget(tx as unknown as typeof sql, String(locator.job_id), false);
      [targetJob]=await tx`SELECT id,status FROM jobs WHERE id=${locator.job_id} AND canvas_id=${input.canvasId} FOR UPDATE`;
      const attempts=await tx`SELECT id,cancel_requested FROM job_attempts WHERE job_id=${locator.job_id} ORDER BY attempt_no FOR UPDATE`;
      [request]=await tx`SELECT * FROM human_requests WHERE id=${input.target.request_id} FOR UPDATE`;
      const historical = targetJob?.status === 'failed' && request?.status === 'closed' && request.close_reason === 'failed';
      if (input.historicalContinuation && !historical) {
        throw new HumanInterventionError(409, "CONTINUATION_SOURCE_NOT_FAILED", "历史续做只接受已失败并关闭的原人工请求。");
      }
      if(!targetJob||(!historical && targetJob.status!=='waiting_human')||!request||(!historical && request.status!=='open')
        ||Number(request.revision)!==input.target.expected_revision||request.resumed_at
        ||(historical && request.reply_message_id)
        ||attempts.at(-1)?.id!==request.attempt_id||attempts.at(-1)?.cancel_requested)
        throw new HumanInterventionError(409,"HUMAN_REQUEST_CHANGED","请求已处理或状态已变化，请读取最新请求后再回复。");
      [targetNode]=await tx`SELECT id FROM canvas_nodes WHERE job_id=${locator.job_id} AND node_type IN ('job','intent') ORDER BY created_at DESC LIMIT 1`;
    } else if (input.target.kind === "job") {
      [targetNode] = await tx`
        SELECT n.id, n.job_id, n.title, n.node_type
        FROM canvas_nodes n JOIN jobs j ON j.id=n.job_id
        WHERE n.id=${input.target.node_id} AND n.canvas_id=${input.canvasId}
          AND n.node_type IN ('intent','job','report') AND j.status=ANY(${ACTIVE_STATUSES})
        FOR UPDATE OF j`;
      if (!targetNode?.job_id) throw Object.assign(new Error("目标节点不是该画布的活动运行节点"), { statusCode: 409 });
      [targetJob] = await tx`SELECT id, status FROM jobs WHERE id=${String(targetNode.job_id)}`;
    } else {
      [targetJob] = await tx`
        SELECT id, status, agent_snapshot_json FROM jobs WHERE canvas_id=${input.canvasId} AND type='hub_reason'
          AND status=ANY(${ACTIVE_STATUSES}) ORDER BY created_at DESC LIMIT 1 FOR UPDATE`;
      if (requestedResumeJobId) {
        if (targetJob) {
          throw new HumanInterventionError(
            409,
            "HUB_RESUME_CONFLICT_ACTIVE_HUB",
            "当前画布已有活跃 Hub，无法同时唤起旧 Hub；请直接发给当前活跃 Hub，或待其结束后再续接旧 Hub。",
          );
        }
        const [sourceHub] = await tx`
          SELECT id, status FROM jobs
          WHERE id=${requestedResumeJobId} AND canvas_id=${input.canvasId} AND type='hub_reason'
          LIMIT 1`;
        if (!sourceHub || ACTIVE_STATUSES.includes(String(sourceHub.status))) {
          throw new HumanInterventionError(
            409,
            "HUB_RESUME_SOURCE_INVALID",
            "指定的历史 Hub 不存在、不属于当前任务或仍在运行中，无法续接。",
          );
        }
      }
    }

    const triggeredNewHub = !targetJob && input.target.kind === "hub";
    if (triggeredNewHub && String(canvas.status ?? "") === "archived") {
      const blocker = classifyHubWakeBlocker({
        canvasStatus: String(canvas.status),
        rootStatus: null,
        succeededHubRounds: 0,
        maxHubRounds: 1,
      });
      throw new HumanInterventionError(409, blocker.code, blocker.message);
    }
    const humanNodeId = randomUUID();
    const [humanNode] = await tx`
      INSERT INTO canvas_nodes ${tx({
        id: humanNodeId,
        canvas_id: input.canvasId,
        node_type: "human",
        title: input.body.slice(0, 120),
        body_json: {
          message_id: input.id,
          target_kind: input.target.kind,
          ...(requestedHubMode ? { hub_mode: requestedHubMode } : {}),
          ...(requestedResumeJobId ? { resume_from_job_id: requestedResumeJobId } : {}),
          ...(parallelDispatch ? { parallel_dispatch: true } : {}),
        } as never,
        status: "planned",
      })} RETURNING id`;

    let hubResume: HubResumePreview | null = null;
    if (triggeredNewHub) {
      await maybeTriggerHub(tx as unknown as typeof sql, {
        id: null,
        project_id: canvas.project_id,
        canvas_id: input.canvasId,
        type: "human_message",
      }, {
        force: true,
        manual: true,
        sourceNodeIds: [humanNodeId],
        trigger: {
          kind: "human_message",
          message_id: input.id,
          ...(requestedHubMode ? { hub_mode: requestedHubMode } : {}),
          ...(requestedResumeJobId ? { resume_from_job_id: requestedResumeJobId } : {}),
          ...(parallelDispatch ? { parallel_dispatch: true } : {}),
        },
      });
      [targetJob] = await tx`
        SELECT id, status, agent_snapshot_json FROM jobs WHERE canvas_id=${input.canvasId} AND type='hub_reason'
          AND status IN ('pending','claimed','provisioning','running') ORDER BY created_at DESC LIMIT 1`;
      if (targetJob && requestedResumeJobId) {
        hubResume = await previewHubResumeForTarget(tx as unknown as typeof sql, {
          canvasId: input.canvasId,
          sourceJobId: requestedResumeJobId,
          targetSnapshot: targetJob.agent_snapshot_json,
        });
        await tx`
          UPDATE canvas_nodes
          SET body_json = body_json || ${tx.json({ hub_resume: hubResume } as never)}, updated_at = now()
          WHERE id = ${humanNodeId}`;
      }
    }
    if (!targetJob) {
      if (input.target.kind === "hub") {
        const [root] = await tx`SELECT status FROM canvas_nodes WHERE canvas_id=${input.canvasId} AND node_type='root' LIMIT 1`;
        const [hubRounds] = await tx<[{ count: number }]>`
          SELECT COUNT(*)::int AS count FROM jobs
          WHERE canvas_id=${input.canvasId} AND type='hub_reason' AND status='succeeded'`;
        const rules = await rulesForProject(tx as unknown as typeof sql, String(canvas.project_id));
        const blocker = classifyHubWakeBlocker({
          canvasStatus: String(canvas.status ?? ""),
          rootStatus: root ? String(root.status ?? "") : null,
          succeededHubRounds: Number(hubRounds?.count ?? 0),
          maxHubRounds: rules.maxHubRounds,
        });
        throw new HumanInterventionError(409, blocker.code, blocker.message);
      }
      throw new HumanInterventionError(409, "TARGET_NOT_ACTIVE", "无法建立人类消息目标 Job。");
    }

    // 保证人工消息节点在研究地图拓扑中有入边，不被 BFS 判为不可达孤岛
    let incomingSourceId = targetNode?.id ? String(targetNode.id) : null;
    if (!incomingSourceId && !triggeredNewHub) {
      const [activeJobNode] = await tx<{ id: string }[]>`
        SELECT id FROM canvas_nodes
        WHERE canvas_id = ${input.canvasId} AND job_id = ${String(targetJob.id)} AND node_type IN ('job', 'intent')
        ORDER BY created_at DESC LIMIT 1`;
      incomingSourceId = activeJobNode?.id ?? null;
    }
    if (!incomingSourceId) {
      const [rootNode] = await tx<{ id: string }[]>`
        SELECT id FROM canvas_nodes WHERE canvas_id = ${input.canvasId} AND node_type = 'root' LIMIT 1`;
      incomingSourceId = rootNode?.id ?? null;
    }
    if (incomingSourceId) {
      await tx`
        INSERT INTO canvas_edges (canvas_id, from_node_id, to_node_id, edge_type)
        SELECT ${input.canvasId}, ${incomingSourceId}, ${humanNodeId}, 'next'
        WHERE NOT EXISTS (
          SELECT 1 FROM canvas_edges
          WHERE canvas_id = ${input.canvasId} AND from_node_id = ${incomingSourceId}
            AND to_node_id = ${humanNodeId} AND edge_type = 'next'
        )`;
    }

    const versions = attachmentVersionIds.length === 0 ? [] : await tx`
      SELECT v.id, v.content_sha256, v.bytes, a.logical_key
      FROM shared_asset_versions v JOIN shared_assets a ON a.id=v.asset_id
      WHERE v.id=ANY(${attachmentVersionIds}::uuid[]) AND a.project_id=${canvas.project_id}
        AND a.scope_type='project' AND a.status='active'`;
    if (versions.length !== attachmentVersionIds.length) {
      throw Object.assign(new Error("attachment_version_ids 仅允许本项目 active project 资产版本"), { statusCode: 400 });
    }

    const [message] = await tx`
      INSERT INTO human_messages
        (id, canvas_id, human_node_id, target_kind, target_node_id, target_job_id, body,request_id,request_revision)
      VALUES
        (${input.id}, ${input.canvasId}, ${String(humanNode.id)}, ${input.target.kind==='request'?'job':input.target.kind},
         ${targetNode?.id ? String(targetNode.id) : null}, ${String(targetJob.id)}, ${input.body},
         ${request?String(request.id):null},${input.target.kind==='request'?input.target.expected_revision:null})
      RETURNING *`;
    for (const version of versions) {
      const filename = safeHumanMessageFilename(String(version.logical_key));
      const workspaceFilename = `${String(version.id).slice(0, 8)}-${filename}`;
      await tx`
        INSERT INTO human_message_attachments
          (message_id, version_id, filename, workspace_path, content_sha256, bytes)
        VALUES
          (${input.id}, ${String(version.id)}, ${filename}, ${humanMessageWorkspacePath(input.id, workspaceFilename)},
           ${String(version.content_sha256)}, ${Number(version.bytes)})`;
    }
    if(request) {
      await tx`UPDATE human_requests SET status=CASE WHEN status='closed' THEN 'closed' ELSE 'answered' END,revision=revision+1,reply_message_id=${input.id},answered_at=clock_timestamp()
        WHERE id=${String(request.id)} AND status IN ('open','closed')`;
      await tx`UPDATE canvas_nodes SET status='answered',updated_at=now() WHERE job_id=${String(targetJob.id)}
        AND node_type='human' AND body_json->>'message_id' IS NULL AND status='open'`;
    } else if (String(targetJob.status) === "waiting_human") {
      throw new HumanInterventionError(409,"HUMAN_REQUEST_REFERENCE_REQUIRED","请在对应人工请求中回复，携带请求引用和版本；消息尚未保存。");
    }
    // 仅当调用方显式授权 parallel_dispatch=true 时，标记 pending Hub 可豁免 canvas_busy 并立即通知认领；
    // 普通人工消息保持 canvas_busy 与 waiting_human 门禁不变，不得隐式启动并发派发。
    if (parallelDispatch && String(targetJob.status) === "pending") {
      if (!triggeredNewHub) {
        await tx`UPDATE jobs SET payload_json = COALESCE(payload_json, '{}'::jsonb) || '{"parallel_dispatch_authorized":true}'::jsonb WHERE id = ${String(targetJob.id)} AND status = 'pending'`;
      }
      await tx`SELECT pg_notify('deepsonar_jobs', 'human_message')`;
    }
    await notifyProjectGoalAutopilotInTx(tx as unknown as typeof sql, {
      projectId: String(canvas.project_id),
      signal: "human_replied",
      canvasId: input.canvasId,
    });
    return { message, created: true, canvasPaused, hubResume, parallelDispatch };
  });
  if (result.created) {
    if(result.message.request_id) void pumpHumanContinuations(1,String(result.message.request_id)).catch((err) => warnSwallowedError("human-messages", "pump_human_continuations", err, { requestId: String(result.message.request_id) }));
    void deliverHumanMessage(input.id).catch((error) => {
      console.error("[human-message] unexpected delivery rejection message=%s:", input.id, boundedError(error));
    });
  }
  const payload = result.message.request_id
    ? { ...result.message, reply_state: "reply_saved" }
    : { ...result.message };
  return {
    ...payload,
    ...(result.canvasPaused ? { canvas_paused: true } : {}),
    ...(result.hubResume ? { hub_resume: result.hubResume } : {}),
    ...(result.parallelDispatch ? { parallel_dispatch: true } : {}),
  };
}

export async function acknowledgeHumanMessage(jobId: string, messageId: string, summary?: string): Promise<Record<string, unknown>> {
  // 严格遵守 Canvas -> Job -> Attempt 锁序（#1772）：先只读查 canvas_id，事务内先锁 canvases 再锁 jobs/job_attempts，
  // 避免先锁 jobs FOR UPDATE 再 UPDATE canvas_nodes 触发 canvases FOR UPDATE，与并发 traffic_evidence_records 外键 FOR KEY SHARE 形成 40P01 死锁环。
  for (let pass = 0; pass < 3; pass += 1) {
    const [hint] = await sql<{ canvas_id: string | null }[]>`SELECT canvas_id FROM jobs WHERE id=${jobId}`;
    const hintCanvasId = hint?.canvas_id ? String(hint.canvas_id) : null;
    let canvasChanged = false;
    const result = await sql.begin(async (tx) => {
      if (hintCanvasId) {
        await tx`SELECT id FROM canvases WHERE id=${hintCanvasId} FOR NO KEY UPDATE`;
      }
      const [job] = await tx`SELECT id, status, canvas_id FROM jobs WHERE id=${jobId} FOR NO KEY UPDATE`;
      const actualCanvasId = job?.canvas_id ? String(job.canvas_id) : null;
      if (job && actualCanvasId !== hintCanvasId) {
        canvasChanged = true;
        return null;
      }
      const [message] = await tx`SELECT * FROM human_messages WHERE id=${messageId} FOR NO KEY UPDATE`;
      if (!message || message.import_origin || String(message.target_job_id) !== jobId) throw Object.assign(new Error("消息不属于当前 Job"), { code: "HUMAN_MESSAGE_NOT_TARGET" });
      if (message.delivery_status === "acknowledged") return message;
      if (!job || !["running", "waiting_human"].includes(String(job.status))) {
        throw Object.assign(new Error("目标 Job 已非可确认状态"), { code: "HUMAN_MESSAGE_JOB_NOT_ACTIVE" });
      }
      const [attempt] = await tx`SELECT id FROM job_attempts WHERE job_id=${jobId} AND status='active' FOR NO KEY UPDATE`;
      if (!attempt) throw Object.assign(new Error("目标 Job 没有活动 Attempt"), { code: "HUMAN_MESSAGE_ATTEMPT_NOT_ACTIVE" });
      if (message.delivery_status !== "injected") throw Object.assign(new Error("消息尚未注入，不能确认"), { code: "HUMAN_MESSAGE_NOT_INJECTED" });
      const storedSummary = summary === undefined ? null : fitPostgresText(summary, 500);
      const [eventSeq] = await tx`SELECT COALESCE(MAX(job_seq),0)+1 AS next FROM events WHERE job_id=${jobId}`;
      await tx`INSERT INTO events ${tx({
        job_id: jobId,
        event_id: randomUUID(),
        job_seq: Number(eventSeq.next),
        type: "human_message_acknowledged",
        payload_json: { message_id: messageId, summary: storedSummary } as never,
      })}`;
      const [updated] = await tx`
        UPDATE human_messages SET delivery_status='acknowledged', acknowledged_at=now(), ack_summary=${storedSummary}, updated_at=now()
        WHERE id=${messageId} RETURNING *`;
      await tx`UPDATE canvas_nodes SET status='acknowledged', updated_at=now() WHERE id=${message.human_node_id}`;
      return updated;
    });
    if (!canvasChanged && result) return result;
  }
  throw Object.assign(new Error("目标 Job 画布归属在确认期间发生变化，请重试"), { code: "HUMAN_MESSAGE_CANVAS_CHANGED" });
}

export const HUMAN_IGNORE_CONTINUE_HINT =
  "用户已忽略此次人工介入。请在没有额外人工授权的情况下继续推进，不要再次为同一事项调用 request_human。";

export class HumanInterventionError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
  }
}

export function isAlreadyIgnoredHumanNode(node: { status?: unknown; body_json?: unknown }): boolean {
  const body = (node.body_json ?? {}) as Record<string, unknown>;
  return String(node.status ?? "") === "ignored" || body.resolution === "ignored";
}

export function canIgnoreHumanNode(node: { node_type?: unknown; status?: unknown; body_json?: unknown }): boolean {
  if (node.node_type !== "human") return false;
  if (isAlreadyIgnoredHumanNode(node)) return false;
  const body = (node.body_json ?? {}) as Record<string, unknown>;
  if (String(node.status ?? "") === "expired" || body.resolution === "expired") return false;
  const status = String(node.status ?? "open");
  return status === "open" || status === "";
}

export function humanIgnoreBodyPatch(ignoredAt: string, actorName: string | null): {
  resolution: "ignored";
  ignored_at: string;
  ignored_by: string | null;
  instruction: string;
} {
  return {
    resolution: "ignored",
    ignored_at: ignoredAt,
    ignored_by: actorName,
    instruction: HUMAN_IGNORE_CONTINUE_HINT,
  };
}

export async function ignoreHumanIntervention(input: {
  canvasId: string;
  nodeId: string;
  actorName: string | null;
}): Promise<{
  node_id: string;
  status: "ignored";
  job_id: string | null;
  job_resumed: boolean;
  already_ignored: boolean;
}> {
  return sql.begin(async (tx) => {
    const [canvas] = await tx`SELECT id FROM canvases WHERE id=${input.canvasId} FOR UPDATE`;
    if (!canvas) throw new HumanInterventionError(404, "CANVAS_NOT_FOUND", "canvas not found");
    const [node] = await tx`
      SELECT id, node_type, status, job_id, body_json
      FROM canvas_nodes WHERE id=${input.nodeId} AND canvas_id=${input.canvasId}
      FOR UPDATE`;
    if (!node) throw new HumanInterventionError(404, "HUMAN_NODE_NOT_FOUND", "human node not found");
    if (node.node_type !== "human") {
      throw new HumanInterventionError(409, "NOT_HUMAN_NODE", "节点不是人工介入请求");
    }
    const jobId = node.job_id ? String(node.job_id) : null;
    if (isAlreadyIgnoredHumanNode(node)) {
      return { node_id: String(node.id), status: "ignored" as const, job_id: jobId, job_resumed: false, already_ignored: true };
    }
    if (!canIgnoreHumanNode(node)) {
      throw new HumanInterventionError(409, "HUMAN_NOT_IGNORABLE", "只有未处理的人工介入可以忽略");
    }
    await tx`
      UPDATE canvas_nodes
      SET status='ignored', body_json = body_json || ${tx.json(humanIgnoreBodyPatch(new Date().toISOString(), input.actorName))}, updated_at=now()
      WHERE id=${input.nodeId}`;
    let jobResumed = false;
    if (jobId) {
      const [job] = await tx`SELECT id, status FROM jobs WHERE id=${jobId} AND canvas_id=${input.canvasId} FOR UPDATE`;
      if (job && String(job.status) === "waiting_human") {
        throw new HumanInterventionError(409,"HUMAN_REPLY_REQUIRED","请回复对应人工请求或取消任务；忽略节点不授权重新执行。");
      }
    }
    return { node_id: String(node.id), status: "ignored" as const, job_id: jobId, job_resumed: jobResumed, already_ignored: false };
  });
}

export async function listHumanMessages(canvasId: string, limit: number): Promise<{ items: unknown[]; total: number; truncated: boolean }> {
  const [count] = await sql`SELECT COUNT(*)::int AS total FROM human_messages WHERE canvas_id=${canvasId}`;
  const items = await sql`
    SELECT m.*, COALESCE(jsonb_agg(jsonb_build_object(
      'version_id', COALESCE(a.version_id,a.source_version_id), 'filename', a.filename, 'workspace_path', a.workspace_path,
      'content_sha256', a.content_sha256, 'bytes', a.bytes
    ) || CASE WHEN a.source_version_id IS NOT NULL THEN jsonb_build_object(
      'reference_only', a.version_id IS NULL, 'source_instance_id', a.source_instance_id, 'source_project_id', a.source_project_id,
      'source_version_id', a.source_version_id, 'version', a.source_version
    ) ELSE '{}'::jsonb END ORDER BY a.workspace_path) FILTER (WHERE a.id IS NOT NULL), '[]'::jsonb) AS attachments
    FROM human_messages m LEFT JOIN human_message_attachments a ON a.message_id=m.id
    WHERE m.canvas_id=${canvasId} GROUP BY m.id ORDER BY m.planned_at DESC, m.id DESC LIMIT ${limit}`;
  const total = Number(count?.total ?? 0);
  const projected = items.map(row => {
    if (row.delivery_status === "planned" && ["no_active_attempt", "runtime_unavailable", "resume_pending"].includes(row.error)) {
      return { ...row, delivery_blocked_reason: row.error, error: null };
    }
    if (row.delivery_status === "failed" && row.error === "投递超时，10 分钟内未能开始投递") {
      return { ...row, delivery_blocked_reason: "planned_timeout" };
    }
    return row;
  });
  return { items: projected, total, truncated: total > items.length };
}

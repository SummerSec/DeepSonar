import type { sql } from "../../db.js";
import { readPersistedPlanObjective } from "../plan-protocol/objective.js";

const ACTIVE_WORK_STATUSES = ["pending", "claimed", "provisioning", "running", "waiting_human"];

export interface ActiveWorkerSummary {
  id: string;
  type: string;
  role: string;
  status: string;
  title: string;
}

export interface HumanMessageHubContext {
  hasHumanMessages: boolean;
  activeWorkers: ActiveWorkerSummary[];
  activePlan: boolean;
}

/** Decode JSONB or legacy JSON-string Job payload safely without throwing. */
export function parseJobPayloadObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed/legacy payloads fall back to empty object.
    }
  }
  return {};
}

/** True when a hub_reason Job was triggered by or explicitly attached a human message. */
export function isHumanMessageHubTrigger(payloadJson: unknown): boolean {
  const payload = parseJobPayloadObject(payloadJson);
  if (payload.human_message_attached === true) return true;
  const trigger = payload.trigger;
  return Boolean(
    trigger &&
    typeof trigger === "object" &&
    !Array.isArray(trigger) &&
    (trigger as { kind?: unknown }).kind === "human_message",
  );
}

/** True when the canvas has an active Plan v2 objective not yet completed or stopped. */
export function hasActivePlanObjective(targetJson: unknown): boolean {
  const objective = readPersistedPlanObjective(targetJson);
  return Boolean(objective && objective.status !== "completed" && objective.status !== "stopped");
}

/** Load concurrent active workers, active Plan flag, and bound human messages for a Hub job. */
export async function loadHumanMessageHubContext(
  db: typeof sql,
  canvasId: string | null,
  jobId: string,
): Promise<HumanMessageHubContext> {
  if (!canvasId) {
    return { hasHumanMessages: false, activeWorkers: [], activePlan: false };
  }
  const [workerRows, canvasRows, messageRows] = await Promise.all([
    db`
      SELECT j.id, j.type, j.status,
             COALESCE(NULLIF(BTRIM(j.agent_snapshot_json->>'name'), ''), j.type) AS role_name,
             COALESCE(n.title, '') AS title
      FROM jobs j
      LEFT JOIN LATERAL (
        SELECT title FROM canvas_nodes
        WHERE job_id = j.id AND node_type IN ('job', 'intent')
        ORDER BY created_at DESC LIMIT 1
      ) n ON true
      WHERE j.canvas_id = ${canvasId}
        AND j.id <> ${jobId}
        AND j.type NOT IN ('hub_reason', 'report')
        AND j.status = ANY(${ACTIVE_WORK_STATUSES})
      ORDER BY j.created_at ASC
      LIMIT 20`,
    db`SELECT target_json FROM canvases WHERE id = ${canvasId} LIMIT 1`,
    db`SELECT 1 FROM human_messages WHERE target_job_id = ${jobId} LIMIT 1`,
  ]);
  return {
    hasHumanMessages: messageRows.length > 0,
    activePlan: hasActivePlanObjective(canvasRows[0]?.target_json),
    activeWorkers: workerRows.map((row) => ({
      id: String(row.id),
      type: String(row.type),
      role: String(row.role_name ?? row.type),
      status: String(row.status),
      title: String(row.title ?? "").replace(/\s+/gu, " ").trim().slice(0, 120),
    })),
  };
}

/** Build the dedicated prompt guidance for human-message-triggered or human-message-carrying Hub rounds. */
export function buildHumanMessageHubInstruction(context: HumanMessageHubContext): string {
  const lines: string[] = [
    "",
    "本轮携带**人类实时消息**（将在运行就绪后注入对话并附带 `message_id`）。",
    "你必须：",
    "1. 先阅读并响应注入的人类消息，并在纳入处理后显式调用 `ack_human_message({ message_id, summary })`（普通自然语言回复不算确认）；",
  ];
  if (context.activeWorkers.length > 0) {
    const workerList = context.activeWorkers
      .map((w) => `- [${w.status}] ${w.role}${w.title ? `：${w.title}` : ""} (${w.id.slice(0, 8)})`)
      .join("\n");
    lines.push(
      `2. 当前画布仍有以下活跃工作正在并发执行（请勿重复派发同类工作）：\n${workerList}`,
      context.activePlan
        ? "3. 当前任务处于活动 Plan v2 期间：若人类要求新增或调整探索/测试方向，须先读取最新 `plan_objective` 并用 `submit_plan` 修订路线，不得用普通 `submit_hub_decision.intents` 绕过 Plan 依赖；不得在活跃工作存在时提交 `complete`；"
        : "3. 若人类指引了新的探索、验证或测试方向，可直接调用 `submit_hub_decision({ intents })` 立即并行增派新 Worker，无需等待当前活跃 Worker 结束；但不得在仍有活跃工作时提交 `complete`；",
      "4. 若人类只是询问当前进度、补充背景信息或无需新增派发，调用 `ack_human_message` 后可直接调用 `mark_job_done` 结束本轮，等待现有活跃工作自然推进，不要强行派发无用 Worker。",
    );
  } else if (context.activePlan) {
    lines.push(
      "2. 当前任务处于活动 Plan v2 期间：若人类要求新增或调整路线，请用 `submit_plan` 修订；若只需回复确认并继续等待现有计划推进，调用 `ack_human_message` 后可直接 `mark_job_done`。",
    );
  } else {
    lines.push(
      "2. 当前画布无其他活跃工作：处理完人类消息并调用 `ack_human_message` 后，仍须按常规提交 `submit_hub_decision`（`intents` 或满足收敛门时的 `complete`）或 `request_human`，再调用 `mark_job_done`。",
    );
  }
  return lines.join("\n");
}

/**
 * Authoritative gate for allowing a human-message Hub to finish via mark_job_done
 * without calling submit_hub_decision. Allowed ONLY when:
 * 1. The Hub is handling a human message (trigger or bound human_messages row);
 * 2. At least one human message targeting this Hub has been explicitly acknowledged;
 * 3. The canvas still has other active work or an active Plan v2 (preventing idleWake loops).
 */
export async function evaluateHumanMessageHubDoneWithoutDecision(
  db: typeof sql,
  input: {
    jobId: string;
    canvasId: string | null;
    payloadJson: unknown;
    acknowledgedInSession: number;
  },
): Promise<{ allowed: boolean; reason?: string }> {
  if (!input.canvasId) return { allowed: false };
  const byTrigger = isHumanMessageHubTrigger(input.payloadJson);
  if (!byTrigger && input.acknowledgedInSession <= 0) return { allowed: false };
  const [messageRows, otherActiveRows, canvasRows] = await Promise.all([
    db`
      SELECT
        COUNT(*)::int AS total_count,
        COUNT(*) FILTER (WHERE delivery_status = 'acknowledged')::int AS ack_count
      FROM human_messages
      WHERE target_job_id = ${input.jobId}`,
    db`
      SELECT 1 FROM jobs
      WHERE canvas_id = ${input.canvasId}
        AND id <> ${input.jobId}
        AND type NOT IN ('hub_reason', 'report')
        AND status = ANY(${ACTIVE_WORK_STATUSES})
      LIMIT 1`,
    db`SELECT target_json FROM canvases WHERE id = ${input.canvasId} LIMIT 1`,
  ]);
  const totalMessages = Number(messageRows[0]?.total_count ?? 0);
  const ackMessages = Math.max(input.acknowledgedInSession, Number(messageRows[0]?.ack_count ?? 0));
  if (!byTrigger && totalMessages === 0) return { allowed: false };
  if (ackMessages <= 0) {
    return {
      allowed: false,
      reason: "本轮由人工消息唤醒；请先调用 ack_human_message 显式确认已处理该消息，再决定是否提交 submit_hub_decision 或调用 mark_job_done。",
    };
  }
  const hasOtherActiveWork = otherActiveRows.length > 0 || hasActivePlanObjective(canvasRows[0]?.target_json);
  if (!hasOtherActiveWork) {
    return {
      allowed: false,
      reason: "当前画布已无其他活跃工作或活动计划，不能省略决策直接结束；请先通过 submit_hub_decision 提交合法决策（intents 或 complete）或 request_human，再调用 mark_job_done。",
    };
  }
  return { allowed: true };
}

/** Return the human-message Hub prompt suffix when triggered by or attached a human message. */
export async function humanMessageHubPromptSuffix(
  db: typeof sql,
  canvasId: string | null,
  jobId: string,
  payloadJson: unknown,
): Promise<string> {
  if (!isHumanMessageHubTrigger(payloadJson)) return "";
  const ctx = await loadHumanMessageHubContext(db, canvasId, jobId);
  return buildHumanMessageHubInstruction(ctx);
}

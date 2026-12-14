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
  parallelDispatchAuthorized: boolean;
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

/** True when a hub_reason Job was triggered by a human message (ordinary or parallel-dispatch). */
export function isHumanMessageHubTrigger(payloadJson: unknown): boolean {
  const payload = parseJobPayloadObject(payloadJson);
  const trigger = payload.trigger;
  return Boolean(
    trigger &&
    typeof trigger === "object" &&
    !Array.isArray(trigger) &&
    (trigger as { kind?: unknown }).kind === "human_message",
  );
}

/**
 * True ONLY when a hub_reason Job carries explicit human parallel-dispatch authorization
 * (`target: { kind: "hub", parallel_dispatch: true }`). Ordinary human messages return false
 * so they remain subject to canvas_busy and waiting_human gates.
 */
export function isParallelDispatchAuthorizedHub(payloadJson: unknown): boolean {
  const payload = parseJobPayloadObject(payloadJson);
  if (payload.parallel_dispatch_authorized === true) return true;
  const trigger = payload.trigger;
  return Boolean(
    trigger &&
    typeof trigger === "object" &&
    !Array.isArray(trigger) &&
    (trigger as { kind?: unknown }).kind === "human_message" &&
    (trigger as { parallel_dispatch?: unknown }).parallel_dispatch === true,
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
  parallelDispatchAuthorized = false,
): Promise<HumanMessageHubContext> {
  if (!canvasId) {
    return { hasHumanMessages: false, parallelDispatchAuthorized, activeWorkers: [], activePlan: false };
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
    parallelDispatchAuthorized,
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

/** Build the dedicated prompt guidance for human-message Hub rounds (ordinary vs explicit parallel-dispatch). */
export function buildHumanMessageHubInstruction(context: HumanMessageHubContext): string {
  const lines: string[] = [
    "",
    context.parallelDispatchAuthorized
      ? "本轮携带**显式授权并行增派的人类消息**（将在运行就绪后注入对话并附带 `message_id`）。"
      : "本轮携带**人类消息**（将在运行就绪后注入对话并附带 `message_id`）。",
    "你必须：",
    "1. 先阅读并响应注入的人类消息，并在纳入处理后显式调用 `ack_human_message({ message_id, summary })`（普通自然语言回复不算确认）；",
  ];
  if (context.parallelDispatchAuthorized && context.activeWorkers.length > 0) {
    const workerList = context.activeWorkers
      .map((w) => `- [${w.status}] ${w.role}${w.title ? `：${w.title}` : ""} (${w.id.slice(0, 8)})`)
      .join("\n");
    lines.push(
      `2. 当前画布仍有以下活跃工作正在并发执行（请勿重复派发同类工作）：\n${workerList}`,
      context.activePlan
        ? "3. 当前任务处于活动 Plan v2 期间：若人类要求新增或调整探索/测试方向，须先读取最新 `plan_objective` 并用 `submit_plan` 修订路线，不得用普通 `submit_hub_decision.intents` 绕过 Plan 依赖；不得在活跃工作存在时提交 `complete`；"
        : "3. 人类已显式授权并行增派：可直接调用 `submit_hub_decision({ intents })` 立即并行增派新 Worker，无需等待当前活跃 Worker 结束；但不得在仍有活跃工作时提交 `complete`；",
      "4. 若核对后无需新增派发，调用 `ack_human_message` 后可直接调用 `mark_job_done` 结束本轮，等待现有活跃工作自然推进，不要强行派发无用 Worker。",
    );
  } else if (context.parallelDispatchAuthorized && context.activePlan) {
    lines.push(
      "2. 当前任务处于活动 Plan v2 期间：若人类要求新增或调整路线，请用 `submit_plan` 修订；若只需回复确认并继续等待现有计划推进，调用 `ack_human_message` 后可直接 `mark_job_done`。",
    );
  } else {
    lines.push(
      "2. 当前画布无并发活跃工作或未处于并行增派模式：处理完人类消息并调用 `ack_human_message` 后，仍须按常规提交 `submit_hub_decision`（`intents` 或满足收敛门时的 `complete`）或 `request_human`，再调用 `mark_job_done`。",
    );
  }
  return lines.join("\n");
}

/**
 * Authoritative gate for allowing an explicitly parallel-dispatch-authorized Hub to finish via
 * mark_job_done without calling submit_hub_decision. Allowed ONLY when:
 * 1. The Hub carries explicit parallel_dispatch authorization (`isParallelDispatchAuthorizedHub`);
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
  if (!isParallelDispatchAuthorizedHub(input.payloadJson)) return { allowed: false };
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
  const ackMessages = Math.max(input.acknowledgedInSession, Number(messageRows[0]?.ack_count ?? 0));
  if (ackMessages <= 0) {
    return {
      allowed: false,
      reason: "本轮由显式并行增派人工消息唤醒；请先调用 ack_human_message 显式确认已处理该消息，再决定是否提交 submit_hub_decision 或调用 mark_job_done。",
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

/** Return the human-message Hub prompt suffix when triggered by a human message or authorized for parallel dispatch. */
export async function humanMessageHubPromptSuffix(
  db: typeof sql,
  canvasId: string | null,
  jobId: string,
  payloadJson: unknown,
): Promise<string> {
  const parallelAuthorized = isParallelDispatchAuthorizedHub(payloadJson);
  if (!parallelAuthorized && !isHumanMessageHubTrigger(payloadJson)) return "";
  const ctx = await loadHumanMessageHubContext(db, canvasId, jobId, parallelAuthorized);
  return buildHumanMessageHubInstruction(ctx);
}

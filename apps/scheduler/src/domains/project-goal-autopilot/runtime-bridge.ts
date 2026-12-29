/**
 * ADR-0034: Governed Control API handlers for `goal_dispatcher` system Jobs:
 * - `propose_next_tasks`: validates task count <= allowed_dispatch_count, dedupes
 *   titles, runs TaskContract preflight + shared asset validation, and atomically
 *   creates Canvas + entry `hub_reason` Jobs + decision audit row inside one tx.
 * - `enter_idle_sleep`: persists sleep reason + state fingerprint (or marks the
 *   goal round `achieved` when `reason_code === 'goal_achieved'`).
 *
 * Every correctable validation error throws `ControlInputError` so the runtime
 * returns structured `RepairFeedback` without aborting the session.
 */

import { randomUUID } from "node:crypto";
import {
  EnterIdleSleepPayload,
  GOAL_DISPATCHER_ROLE_NAME,
  GOAL_DISPATCHER_TRIGGER_SOURCE,
  ProposeNextTasksPayload,
  normalizeTaskContract,
  type AutodispatchTriggerSignal,
} from "@deepsonar/shared-types";
import {
  CONTROL_INPUT_ERROR_CODES,
  ControlInputError,
} from "../../control-input.js";
import {
  createJobInTransaction,
  ensureCanvasForTaskInTransaction,
  rulesForProject,
} from "../../core.js";
import { sql } from "../../db.js";
import { readProjectEnvironment } from "../project-task/project-environment.js";
import {
  SharedAssetInputValidationError,
} from "../shared-assets/job-selection.js";
import { taskContractPreflight } from "../../task-contract-preflight.js";
import { composeStablePrompt, stableJsonStringify } from "../../prompt-prefix-stability.js";
import {
  computeAllowedDispatchCount,
  detectDuplicateProposedTasks,
  isSleepProposalStale,
} from "./slot-model.js";
import {
  readProjectAutopilotSnapshot,
  type GoalRoundRow,
} from "./store.js";

interface FrozenDispatcherContext {
  goalRoundId: string;
  goalRevision: number;
  allowedDispatchCount: number;
  triggerSignal: AutodispatchTriggerSignal;
  triggerCanvasId: string | null;
  stateFingerprint: string | null;
}

function readFrozenDispatcherContext(
  job: { type?: unknown; payload_json?: unknown },
): FrozenDispatcherContext {
  if (String(job.type ?? "") !== GOAL_DISPATCHER_ROLE_NAME) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.toolNotAllowed,
      "仅 goal_dispatcher 系统角色允许调用此操作。",
      "operation",
    );
  }
  const payload = (job.payload_json && typeof job.payload_json === "object" && !Array.isArray(job.payload_json))
    ? (job.payload_json as Record<string, unknown>)
    : {};
  const goalRoundId = typeof payload.goal_round_id === "string" ? payload.goal_round_id : "";
  if (!goalRoundId) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      "当前 goal_dispatcher Job 缺少冻结的 goal_round_id 上下文。",
      "goal_round_id",
    );
  }
  const allowedDispatchCount = Math.max(0, Math.trunc(Number(payload.allowed_dispatch_count ?? 1)));
  return {
    goalRoundId,
    goalRevision: Math.max(1, Math.trunc(Number(payload.goal_revision ?? 1))),
    allowedDispatchCount,
    triggerSignal: (typeof payload.trigger_signal === "string"
      ? payload.trigger_signal
      : "project_idle") as AutodispatchTriggerSignal,
    triggerCanvasId: typeof payload.trigger_canvas_id === "string" ? payload.trigger_canvas_id : null,
    stateFingerprint: typeof payload.state_fingerprint === "string" ? payload.state_fingerprint : null,
  };
}

export const GOAL_DISPATCHER_RESULT_CONTRACT =
  "先通读项目目标与确定性项目状态摘要，严格二选一：若存在尚未覆盖、互不重复且可独立推进的工作，调用一次 propose_next_tasks（任务数不超过 allowed_dispatch_count，不得重复已有活跃/等待/暂停/定时任务，不得重启暂停或定时任务）；若本轮目标已达成、全部剩余工作都在等待人工或缺少必要前置输入，调用一次 enter_idle_sleep。决策被接受后再调用 mark_job_done 提交简短摘要。遇到可修正拒绝按 RepairFeedback 修正后重提；只在文本里写建议不等于提交。";

export function buildGoalDispatcherPromptParts(payload: Record<string, unknown>): {
  staticPrefix: string[];
  dynamicSuffix: string[];
} {
  const goalText = typeof payload.goal_text === "string" ? payload.goal_text : "（未提供项目目标）";
  const maxConcurrentTasks = Math.max(1, Math.trunc(Number(payload.max_concurrent_tasks ?? payload.allowed_dispatch_count ?? 1)));
  const allowedDispatchCount = Math.max(1, Math.trunc(Number(payload.allowed_dispatch_count ?? 1)));
  const summaryJson = JSON.stringify(
    JSON.parse(stableJsonStringify(payload.project_summary ?? {})),
    null,
    2,
  );
  return {
    staticPrefix: [
      "你是当前项目的只读目标驱动调度角色（goal_dispatcher）。",
      `## 决策纪律
1. 只能从「当前项目目标」和下方只读状态摘要（含本轮 \`goal_messages\` 人工补充回复与指引）出发做判断；禁止重启 \`paused\`、\`pausing\`、\`scheduled\` 或 \`archived\` 的画布，也禁止重复已有 \`running\` / \`reporting\` / \`waiting_human\` / \`paused\` / \`scheduled\` 任务的工作。
2. 若存在明确未覆盖且可独立推进的新任务：调用一次 \`propose_next_tasks\`，任务数量不得超过本轮 \`allowed_dispatch_count\`，每项提供清晰的 \`title\`、自包含的 \`content\` 和非重复依据 \`dedupe_rationale\`。
3. 若本轮目标已被已完成任务与已确认发现（见摘要中 \`findings_summary.confirmed_distinct_clusters\` 与去重后的 \`recent_confirmed_findings\`；未验证的 \`pending_or_verifying_count\` 不计入已确认成果）充分达成：调用 \`enter_idle_sleep\`，\`reason_code="goal_achieved"\`。
4. 若当前全部剩余推进都依赖未回复的人工请求或缺少前置输入：调用 \`enter_idle_sleep\`，\`reason_code="waiting_human"\` 或 \`"insufficient_inputs"\`，并在 \`reason_detail\` 中写清缺失项、具体问题与预期回复内容，便于用户在项目目标条直接补充回复。
5. 完成上述二选一调用后，再调用 \`mark_job_done\` 结束本轮。`,
      `## 当前项目目标（第 ${payload.goal_round_number ?? 1} 轮 · 修订 v${payload.goal_revision ?? 1}）\n${goalText}`,
    ],
    dynamicSuffix: [
      `## 本次唤醒上下文\n- 触发信号：${String(payload.trigger_signal ?? "project_idle")}\n- 并发任务上限（max_concurrent_tasks）：${maxConcurrentTasks}\n- 本次最多可补派任务数量（allowed_dispatch_count）：${allowedDispatchCount}`,
      `## 确定性项目只读状态摘要\n以下 JSON 由 Scheduler 从数据库实时组装，是项目现状的唯一权威输入：\n\`\`\`json\n${summaryJson}\n\`\`\``,
    ],
  };
}

export function buildGoalDispatcherInitialInput(payload: Record<string, unknown>): string {
  return composeStablePrompt(buildGoalDispatcherPromptParts(payload)).prompt;
}

export async function executeAgentGoalAutopilotOp(input: {
  operation: "propose_next_tasks" | "enter_idle_sleep";
  jobId: string;
  attemptId?: string | null;
  projectId: string;
  eventId?: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  return input.operation === "propose_next_tasks"
    ? executeAgentProposeNextTasks(input)
    : executeAgentEnterIdleSleep(input);
}

export async function executeAgentProposeNextTasks(input: {
  jobId: string;
  attemptId?: string | null;
  projectId: string;
  eventId?: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  const parsed = ProposeNextTasksPayload.safeParse(input.rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      `propose_next_tasks 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || "tasks",
    );
  }

  const [job] = await sql<{ id: string; project_id: string; type: string; status: string; payload_json: unknown }[]>`
    SELECT id::text AS id, project_id::text AS project_id, type, status, payload_json
    FROM jobs
    WHERE id = ${input.jobId}::uuid`;
  if (!job || job.project_id !== input.projectId) {
    throw new ControlInputError(CONTROL_INPUT_ERROR_CODES.jobNotRunning, "Job 不存在或归属不匹配。");
  }
  if (job.status !== "running") {
    throw new ControlInputError(CONTROL_INPUT_ERROR_CODES.jobNotRunning, "当前 Job 未处于 running 状态。");
  }

  const ctx = readFrozenDispatcherContext(job);
  const { tasks, summary } = parsed.data;

  if (tasks.length > ctx.allowedDispatchCount) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
      `本次最多允许派发 ${ctx.allowedDispatchCount} 个任务，但收到 ${tasks.length} 个。请缩减 tasks 数组长度后重新提交。`,
      "tasks",
      { allowed_dispatch_count: ctx.allowedDispatchCount, submitted_count: tasks.length },
    );
  }

  // Preflight task contracts & project environment outside transaction.
  const [inheritedEnvironment, projectRules] = await Promise.all([
    readProjectEnvironment(sql, input.projectId).catch(() => null),
    rulesForProject(sql, input.projectId),
  ]);
  const preflightedContracts: Array<ReturnType<typeof normalizeTaskContract> | undefined> = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const item = tasks[i];
    if (!item.task_contract) {
      preflightedContracts.push(undefined);
      continue;
    }
    const normalized = normalizeTaskContract(item.task_contract);
    const effectiveAllowEgress = typeof item.allow_egress === "boolean"
      ? item.allow_egress
      : projectRules.allowEgress;
    const feedback = await taskContractPreflight(sql, input.projectId, normalized, effectiveAllowEgress);
    if (feedback.length > 0) {
      const first = feedback[0];
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `第 ${i + 1} 项任务契约未通过预检（${first.code}）：${first.message}。建议：${first.suggestion}`,
        `tasks.${i}.task_contract.${first.path}`,
      );
    }
    preflightedContracts.push(normalized);
  }

  return sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [existingDecision] = await tx<{ id: string; outcome: string; dispatched_canvas_ids: string[] | null }[]>`
      SELECT id::text AS id, outcome, dispatched_canvas_ids
      FROM project_autodispatch_decisions
      WHERE decision_job_id = ${input.jobId}::uuid
      LIMIT 1`;
    if (existingDecision) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `当前调度 Job 已提交过决策（${existingDecision.outcome}），请直接调用 mark_job_done 结束本轮。`,
        "tasks",
      );
    }

    const [lockedRound] = await tx<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE id = ${ctx.goalRoundId}::uuid AND project_id = ${input.projectId}::uuid
      FOR UPDATE`;
    if (!lockedRound) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        "当前项目目标轮次不存在，不得继续派发任务。",
        "goal_round_id",
      );
    }

    // Re-validate round status, autopilot switch, AND exact goal revision under row lock
    // so a stale proposal generated before a pause / goal edit / new round creates 0 canvases.
    const staleReason = lockedRound.status !== "active" || !lockedRound.autopilot_enabled
      ? { code: "autopilot_paused_or_closed", detail: "派发提案返回时目标轮次已暂停或已切换，已忽略旧提案（新增任务 0）。" }
      : Number(lockedRound.revision) !== ctx.goalRevision
        ? { code: "stale_goal_revision", detail: `派发提案基于目标修订 v${ctx.goalRevision}，当前已更新至 v${lockedRound.revision}，已忽略旧提案（新增任务 0）。` }
        : null;
    if (staleReason) {
      const decisionId = randomUUID();
      await tx`
        INSERT INTO project_autodispatch_decisions (
          id, project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
          decision_job_id, outcome, reason_code, reason_detail, state_fingerprint, dispatched_canvas_ids
        ) VALUES (
          ${decisionId}::uuid, ${input.projectId}::uuid, ${lockedRound.id}::uuid, ${ctx.goalRevision},
          ${ctx.triggerSignal}, ${ctx.triggerCanvasId}, ${input.jobId}::uuid,
          'skipped_no_change', ${staleReason.code}, ${staleReason.detail}, ${ctx.stateFingerprint}, ${[]}
        )`;
      return {
        decision_id: decisionId,
        stale: true,
        reason_code: staleReason.code,
        reason_detail: staleReason.detail,
        dispatched_canvas_ids: [],
        dispatched_job_ids: [],
        dispatched_count: 0,
      };
    }

    const snapshot = await readProjectAutopilotSnapshot(tx, input.projectId);
    if (!snapshot || !snapshot.projectActive) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        "项目当前未处于活跃状态，不得派发新任务。",
        "project_id",
      );
    }
    if (snapshot.platformBlocker.active) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `平台当前处于阻塞状态（${snapshot.platformBlocker.cause_label ?? "platform_blocked"}），不得派发任务，请改为 enter_idle_sleep 或结束本轮。`,
        "tasks",
      );
    }

    const liveAllowed = computeAllowedDispatchCount({
      occupiedSlots: snapshot.slots.occupied_slots,
      maxConcurrentTasks: Number(lockedRound.max_concurrent_tasks),
    });
    if (liveAllowed <= 0) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
        "当前项目已无空闲并发槽位，请勿派发新任务，改为调用 enter_idle_sleep 或 mark_job_done。",
        "tasks",
        { live_free_slots: snapshot.slots.free_slots },
      );
    }
    if (tasks.length > liveAllowed) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
        `当前项目实时剩余可派发数量为 ${liveAllowed}，超过上限（收到 ${tasks.length}）；请缩减 tasks 后重试。`,
        "tasks",
        { live_allowed_dispatch_count: liveAllowed, submitted_count: tasks.length },
      );
    }

    const existingProtectedTitles = snapshot.classifiedCanvases
      .filter(({ classification }) =>
        classification.lifecycle === "running"
        || classification.lifecycle === "reporting"
        || classification.lifecycle === "waiting_human"
        || classification.lifecycle === "paused"
        || classification.lifecycle === "pausing"
        || classification.lifecycle === "scheduled")
      .map(({ canvas }) => canvas.title);

    const dup = detectDuplicateProposedTasks(
      tasks.map((t) => t.title),
      existingProtectedTitles,
    );
    if (dup) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        dup.conflict === "within_batch"
          ? `第 ${dup.duplicateIndex + 1} 项任务标题「${dup.title}」与本批其他任务重复，请去重后重新提交。`
          : `第 ${dup.duplicateIndex + 1} 项任务标题「${dup.title}」与项目中已有活跃/等待/暂停任务重复，请避开已有任务或改选新切面后重提。`,
        `tasks.${dup.duplicateIndex}.title`,
      );
    }

    const decisionId = randomUUID();
    const dispatchedCanvasIds: string[] = [];
    const dispatchedJobIds: string[] = [];

    try {
      await txRaw.savepoint(async (spRaw) => {
        const sp = spRaw as unknown as typeof sql;
        const spSql = sp;
        for (let i = 0; i < tasks.length; i += 1) {
          const item = tasks[i];
          const frozenContract = preflightedContracts[i];
          const provenance = {
            kind: GOAL_DISPATCHER_TRIGGER_SOURCE,
            decision_id: decisionId,
            decision_job_id: input.jobId,
            goal_round_id: lockedRound.id,
            goal_round_number: Number(lockedRound.round_number),
            goal_revision: Number(lockedRound.revision),
            trigger_signal: ctx.triggerSignal,
            trigger_canvas_id: ctx.triggerCanvasId,
            dedupe_rationale: item.dedupe_rationale,
          };

          const target: Record<string, unknown> = {
            title: item.title,
            content: item.content,
            goal: item.content,
            kind: "standard",
            ...(frozenContract ? { task_contract: frozenContract } : {}),
            ...(item.allow_egress !== undefined ? { network_policy: { allow_egress: item.allow_egress } } : {}),
            ...(item.environment !== undefined
              ? { target_environment: item.environment }
              : inheritedEnvironment
                ? { target_environment: inheritedEnvironment }
                : {}),
            goal_autopilot_origin: provenance,
          };

          const canvasId = await ensureCanvasForTaskInTransaction(sp, {
            projectId: input.projectId,
            title: item.title,
            target,
            triggerSource: GOAL_DISPATCHER_TRIGGER_SOURCE,
            triggerEventId: `${decisionId}:${i}`,
            triggerPayload: provenance,
          });

          const sharedAssetInputs = item.shared_asset_inputs?.map((ref) => ({
            version_id: ref.version_id,
            content_sha256: ref.content_sha256,
            source: "contract_required" as const,
          }));

          const prepared = await createJobInTransaction(sp, {
            projectId: input.projectId,
            canvasId,
            type: "hub_reason",
            ingressKey: `goal_autodispatch:${decisionId}:${i}`,
            ...(sharedAssetInputs && sharedAssetInputs.length > 0 ? { sharedAssetInputs } : {}),
            payload: {
              title: item.title,
              content: item.content,
              goal: item.content,
              trigger: { kind: "user_task", goal_autopilot: provenance },
            },
          });

          dispatchedCanvasIds.push(canvasId);
          dispatchedJobIds.push(String(prepared.created.id));
        }

        await spSql`
          INSERT INTO project_autodispatch_decisions (
            id, project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            decision_job_id, outcome, reason_code, reason_detail, state_fingerprint, dispatched_canvas_ids
          ) VALUES (
            ${decisionId}::uuid, ${input.projectId}::uuid, ${lockedRound.id}::uuid, ${lockedRound.revision},
            ${ctx.triggerSignal}, ${ctx.triggerCanvasId}, ${input.jobId}::uuid,
            'dispatched', 'dispatched', ${summary}, ${ctx.stateFingerprint}, ${dispatchedCanvasIds}
          )`;

        await spSql`
          UPDATE project_goal_rounds
          SET sleep_reason_code = NULL,
              sleep_reason_detail = NULL,
              sleep_state_fingerprint = NULL,
              consecutive_no_progress = 0,
              updated_at = now()
          WHERE id = ${lockedRound.id}::uuid`;

        await spSql`SELECT pg_notify('deepsonar_jobs', 'goal_autodispatch')`;
      });
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidSharedAssetRef,
          `共享资产输入引用无效：${error.message}。请核对项目活跃资产列表中的 version_id 与 content_sha256 后重试。`,
          "tasks.shared_asset_inputs",
        );
      }
      if (error instanceof ControlInputError) throw error;
      throw error;
    }

    return {
      decision_id: decisionId,
      dispatched_canvas_ids: dispatchedCanvasIds,
      dispatched_job_ids: dispatchedJobIds,
      dispatched_count: dispatchedCanvasIds.length,
    };
  });
}

export async function executeAgentEnterIdleSleep(input: {
  jobId: string;
  attemptId?: string | null;
  projectId: string;
  eventId?: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  const parsed = EnterIdleSleepPayload.safeParse(input.rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      `enter_idle_sleep 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || "reason_code",
    );
  }

  const [job] = await sql<{ id: string; project_id: string; type: string; status: string; payload_json: unknown }[]>`
    SELECT id::text AS id, project_id::text AS project_id, type, status, payload_json
    FROM jobs
    WHERE id = ${input.jobId}::uuid`;
  if (!job || job.project_id !== input.projectId) {
    throw new ControlInputError(CONTROL_INPUT_ERROR_CODES.jobNotRunning, "Job 不存在或归属不匹配。");
  }
  if (job.status !== "running") {
    throw new ControlInputError(CONTROL_INPUT_ERROR_CODES.jobNotRunning, "当前 Job 未处于 running 状态。");
  }

  const ctx = readFrozenDispatcherContext(job);
  const { reason_code, reason_detail } = parsed.data;

  return sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [existingDecision] = await tx<{ id: string; outcome: string }[]>`
      SELECT id::text AS id, outcome
      FROM project_autodispatch_decisions
      WHERE decision_job_id = ${input.jobId}::uuid
      LIMIT 1`;
    if (existingDecision) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `当前调度 Job 已提交过决策（${existingDecision.outcome}），请直接调用 mark_job_done 结束本轮。`,
        "reason_code",
      );
    }

    const [lockedRound] = await tx<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE id = ${ctx.goalRoundId}::uuid AND project_id = ${input.projectId}::uuid
      FOR UPDATE`;
    if (!lockedRound) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        "目标轮次不存在，请直接结束本轮。",
        "goal_round_id",
      );
    }

    // Never allow a stale revision or paused round's late enter_idle_sleep call
    // to put the newer goal revision to sleep or falsely mark it achieved.
    const staleSleepReason = lockedRound.status !== "active" || !lockedRound.autopilot_enabled
      ? { code: "autopilot_paused_or_closed", detail: "休眠提案返回时目标轮次已暂停或已切换，未覆写当前目标状态。" }
      : Number(lockedRound.revision) !== ctx.goalRevision
        ? { code: "stale_goal_revision", detail: `休眠提案基于目标修订 v${ctx.goalRevision}，当前已更新至 v${lockedRound.revision}，未让新目标休眠。` }
        : null;
    if (staleSleepReason) {
      const decisionId = randomUUID();
      await tx`
        INSERT INTO project_autodispatch_decisions (
          id, project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
          decision_job_id, outcome, reason_code, reason_detail, state_fingerprint
        ) VALUES (
          ${decisionId}::uuid, ${input.projectId}::uuid, ${lockedRound.id}::uuid, ${ctx.goalRevision},
          ${ctx.triggerSignal}, ${ctx.triggerCanvasId}, ${input.jobId}::uuid,
          'skipped_no_change', ${staleSleepReason.code}, ${staleSleepReason.detail}, ${ctx.stateFingerprint}
        )`;
      return {
        decision_id: decisionId,
        stale: true,
        applied: false,
        reason_code: staleSleepReason.code,
        reason_detail: staleSleepReason.detail,
      };
    }

    const snapshot = await readProjectAutopilotSnapshot(tx, input.projectId);
    const liveFingerprint = snapshot?.stateFingerprint ?? ctx.stateFingerprint;

    // If project state changed (e.g. new shared asset published, human replied, or
    // another task transitioned) while this goal_dispatcher was running on observed
    // fingerprint A, discard the stale sleep conclusion instead of writing live
    // fingerprint B into sleep_state_fingerprint.
    if (isSleepProposalStale({ observedFingerprint: ctx.stateFingerprint, liveFingerprint })) {
      const decisionId = randomUUID();
      const staleDetail = "休眠提案基于旧项目状态，期间已有新状态变化（如新共享资产、人工回复或任务变更），已丢弃过期休眠并安排重新评估。";
      await tx`
        INSERT INTO project_autodispatch_decisions (
          id, project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
          decision_job_id, outcome, reason_code, reason_detail, state_fingerprint
        ) VALUES (
          ${decisionId}::uuid, ${input.projectId}::uuid, ${lockedRound.id}::uuid, ${ctx.goalRevision},
          ${ctx.triggerSignal}, ${ctx.triggerCanvasId}, ${input.jobId}::uuid,
          'skipped_no_change', 'stale_state_fingerprint', ${staleDetail}, ${ctx.stateFingerprint}
        )`;
      return {
        decision_id: decisionId,
        stale: true,
        applied: false,
        reason_code: "stale_state_fingerprint",
        reason_detail: staleDetail,
      };
    }

    const decisionId = randomUUID();
    const persistedFingerprint = ctx.stateFingerprint ?? liveFingerprint;
    const nextStatus = reason_code === "goal_achieved" ? "achieved" : lockedRound.status;
    const nextAutopilotEnabled = reason_code === "goal_achieved" ? false : lockedRound.autopilot_enabled;

    await tx`
      INSERT INTO project_autodispatch_decisions (
        id, project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
        decision_job_id, outcome, reason_code, reason_detail, state_fingerprint
      ) VALUES (
        ${decisionId}::uuid, ${input.projectId}::uuid, ${lockedRound.id}::uuid, ${lockedRound.revision},
        ${ctx.triggerSignal}, ${ctx.triggerCanvasId}, ${input.jobId}::uuid,
        'slept', ${reason_code}, ${reason_detail}, ${persistedFingerprint}
      )`;

    await tx`
      UPDATE project_goal_rounds
      SET status = ${nextStatus},
          autopilot_enabled = ${nextAutopilotEnabled},
          sleep_reason_code = ${reason_code},
          sleep_reason_detail = ${reason_detail},
          sleep_state_fingerprint = ${persistedFingerprint},
          consecutive_no_progress = CASE WHEN ${reason_code} = 'goal_achieved' THEN 0 ELSE consecutive_no_progress + 1 END,
          updated_at = now()
      WHERE id = ${lockedRound.id}::uuid`;

    return {
      decision_id: decisionId,
      status: nextStatus,
      sleep_reason_code: reason_code,
      state_fingerprint: persistedFingerprint,
    };
  });
}

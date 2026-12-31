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
  type SupersedeBlockedTaskInput,
  ProposeNextTasksPayload,
  SupersedeBlockedTaskPayload,
  normalizeTaskContract,
  type AutodispatchTriggerSignal,
} from "@deepsonar/shared-types";
import {
  CONTROL_INPUT_ERROR_CODES,
  ControlInputError,
  type ControlInputErrorCode,
} from "../../control-input.js";
import { insertAuditLog } from "../../audit.js";
import {
  DISPATCH_CLAIM_ADVISORY_KEY,
  createJobInTransaction,
  ensureCanvasForTaskInTransaction,
  patchCanvasConvergence,
  rulesForProject,
} from "../../core.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { readTaskExecutionControl } from "../../task-execution-control.js";
import { normalizeEnvironment } from "../../target-environment-merge.js";
import { interruptProvision } from "../job-attempt/provision-cancellation.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/index.js";
import type { JobLifecycleRow } from "../job-lifecycle/index.js";
import { readProjectEnvironment } from "../project-task/project-environment.js";
import { evaluateWaitingHumanSelfHealEligibility, listActiveProjectSharedAssetVersionIds } from "./evaluator.js";
import {
  SharedAssetInputValidationError,
} from "../shared-assets/job-selection.js";
import { composeAssetKeys } from "../../compose-scope.js";
import { COMPOSE_SEED_DISPOSITIONS } from "../../finding-disposition.js";
import { TaskSeedInputError } from "../../task-compose.js";
import { taskContractPreflight } from "../../task-contract-preflight.js";
import { composeStablePrompt, stableJsonStringify } from "../../prompt-prefix-stability.js";
import {
  checkSurfaceConnectedClusters,
  computeComposeSeedFingerprint,
  computeFindingThresholdActualCount,
  findComposeSeedCooldownState,
  isEligibleComposablePrimitive,
  loadComposeCanvasStates,
  queryProjectFindingsSummaryWithBreakdown,
  type ComposablePrimitiveCandidateRow,
} from "./findings-summary.js";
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
  "先通读项目目标与确定性项目状态摘要（含 project_runtime_policy、waiting_human_tasks 与多维 findings_summary），严格三选一：若存在自身派发且 self_heal_eligible=true 的不可逆误配阻塞画布，调用一次 supersede_blocked_task 在项目既有授权内归档并重建；若存在尚未覆盖、互不重复且可独立推进的工作，调用一次 propose_next_tasks（任务数不超过 allowed_dispatch_count；通常省略 allow_egress 以继承项目默认规则）；若本轮目标已达成、全部剩余工作都在等待人工或缺少必要前置输入，调用一次 enter_idle_sleep（goal_achieved 必须附结构化 achievement_basis 并按活跃严重度分桶或本轮交付画布核对，严禁拿跨严重度总数 confirmed_distinct_clusters 或已归档项充数）。决策被接受后再调用 mark_job_done 提交简短摘要。遇到可修正拒绝按 RepairFeedback 修正或改派新任务；只在文本里写建议不等于提交。";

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
1. 只能从「当前项目目标」和下方只读状态摘要（含 \`project_runtime_policy\` 与本轮 \`goal_messages\` 人工补充回复与指引）出发做判断；禁止重启 \`paused\`、\`pausing\`、\`scheduled\` 或 \`archived\` 的画布，也禁止重复已有 \`running\` / \`reporting\` / \`waiting_human\` / \`paused\` / \`scheduled\` 任务的工作。
2. 开放配置默认值与不可逆危害：\`allow_egress\` 省略时自动继承项目规则，创建后永久冻结不可中途补开；显式设为 \`false\` 会禁用要求出网的专用运行时镜像，并在镜像未预装目标源码且无本地源码/共享资产/工作区快照时锁死画布。项目 \`allow_egress=false\` 时严禁请求 \`true\` 越权扩网。\`task_contract\`、\`environment\` 与入口 \`shared_asset_inputs\` 同样在创建后冻结，通常应按需准确填写或省略。
3. 若 \`waiting_human_tasks\` 中存在 \`self_heal_eligible=true\` 的自身派发画布（不可逆初始化误配引发阻塞且修正处于项目既有授权内）：优先调用一次 \`supersede_blocked_task\`，归档原阻塞画布并重建修正后的任务；达到单条任务替换上限、存在未决外部效果、或需要扩权/人工材料时不得强行替换，改走 \`enter_idle_sleep\` 升级人工。
4. 若存在明确未覆盖且可独立推进的新任务：调用一次 \`propose_next_tasks\`，任务数量不得超过本轮 \`allowed_dispatch_count\`，每项提供清晰的 \`title\`、自包含的 \`content\` 和非重复依据 \`dedupe_rationale\`。当摘要 \`composable_primitive_groups\` 存在未活跃且未冷却（\`active_canvas_id=null\` 且 \`cooldown_canvas_id=null\`）的同攻击面多簇原语组时，可以提案 1 个 \`kind="compose"\` 任务并填入 \`suggested_seed_finding_ids\`（2..8 条去重 UUID）；单次唤醒最多 1 个 \`compose\`，不得包含已否定、误报或重复副本。
5. **严禁误判达标（硬规则）**：禁止用跨严重度扁平总数 \`findings_summary.confirmed_distinct_clusters\` 替代目标指定的严重度子集；核对数量与严重度门槛时只能引用 \`findings_summary.active_confirmed_by_severity\`（全项目有效活跃累计）或 \`findings_summary.current_round.active_confirmed_by_severity\`（本轮新增活跃簇），不得计入 \`archived_confirmed_distinct_clusters\`、低于目标要求的严重度或未验证的 \`pending_or_verifying_count\`。当目标包含确定性分桶无法直接判定的定性排除条件（如排除特定类型或 n-day）且 \`findings_summary.truncated === true\` 时，不得仅凭总数推断达标；目标严重度对应活跃分桶本身低于门槛时，必须继续调用 \`propose_next_tasks\` 派发未覆盖任务（或按真实阻塞进入 \`waiting_human\` / \`insufficient_inputs\`）。确已达标时调用 \`enter_idle_sleep(reason_code="goal_achieved")\`，在 \`reason_detail\` 逐项写明核对口径与具体计数，并附带结构化 \`achievement_basis\`（\`finding_threshold\` 或 \`deliverable_completed\`），服务端将实时 SQL 交叉核验。
6. 若当前全部剩余推进都依赖未回复的人工请求、需要人工扩权或缺少前置输入：调用 \`enter_idle_sleep\`，\`reason_code="waiting_human"\` 或 \`"insufficient_inputs"\`（禁止附带 \`achievement_basis\`），并在 \`reason_detail\` 中写清缺失项、具体问题与预期回复内容，便于用户在项目目标条直接补充回复。
7. 完成上述三选一调用后，再调用 \`mark_job_done\` 结束本轮。`,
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
  operation: "propose_next_tasks" | "supersede_blocked_task" | "enter_idle_sleep";
  jobId: string;
  attemptId?: string | null;
  projectId: string;
  eventId?: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  if (input.operation === "propose_next_tasks") {
    return executeAgentProposeNextTasks(input);
  }
  if (input.operation === "supersede_blocked_task") {
    return executeAgentSupersedeBlockedTask(input);
  }
  return executeAgentEnterIdleSleep(input);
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
    if (item.allow_egress === true && !projectRules.allowEgress) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `第 ${i + 1} 项任务显式要求 allow_egress=true，但当前项目规则 allow_egress=false，严禁越权扩网。请省略 allow_egress 以继承项目规则或保持 false；如确实需要出网，请改用 enter_idle_sleep(reason_code="waiting_human") 请求人工调整项目权限。`,
        `tasks.${i}.allow_egress`,
      );
    }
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
    // SAFETY: postgres.js 事务复用连接池的查询模板接口，派发只使用当前事务句柄。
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

    const composeIndex = tasks.findIndex((t) => t.kind === "compose");
    if (tasks.filter((t) => t.kind === "compose").length > 1) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
        "单次唤醒最多允许派发 1 个 compose 任务，请保留最有价值的 1 条组合链后重提。",
        "tasks",
      );
    }
    const composeSeedFingerprintByIndex = new Map<number, string>();
    if (composeIndex >= 0) {
      const composeTask = tasks[composeIndex];
      const seedIds = [...new Set((composeTask.seed_finding_ids ?? []).map((id) => id.toLowerCase()))].sort();
      const seedRows = await tx<ComposablePrimitiveCandidateRow[]>`
        SELECT
          f.id::text AS id,
          f.title,
          f.location,
          f.severity,
          f.verify_status,
          f.disposition,
          f.duplicate_of::text AS duplicate_of,
          f_dup.disposition AS duplicate_target_disposition,
          COALESCE(fr.dedupe_cluster_id, fr_dup.dedupe_cluster_id)::text AS dedupe_cluster_id,
          COALESCE(fr.canonical_finding_id, fr_dup.canonical_finding_id)::text AS canonical_finding_id,
          COALESCE(fr.is_canonical, false) AS is_canonical,
          j.canvas_id::text AS canvas_id,
          f.created_at
        FROM findings f
        LEFT JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
        LEFT JOIN finding_research fr ON fr.finding_id = f.id AND fr.project_id = f.project_id
        LEFT JOIN findings f_dup ON f_dup.id = f.duplicate_of AND f_dup.project_id = f.project_id
        LEFT JOIN finding_research fr_dup ON fr_dup.finding_id = f.duplicate_of AND fr_dup.project_id = f.project_id
        WHERE f.project_id = ${input.projectId}::uuid
          AND f.id = ANY(${seedIds}::uuid[])`;
      if (seedRows.length !== seedIds.length) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          "compose 种子必须全部属于当前项目；存在不存在或跨项目的 Finding UUID，请仅从 composable_primitive_groups 选取后重提。",
          `tasks.${composeIndex}.seed_finding_ids`,
        );
      }
      for (const seed of seedRows) {
        const verifyStatus = String(seed.verify_status ?? "pending").toLowerCase();
        const disposition = String(seed.disposition ?? "open").toLowerCase();
        const dupDisposition = String(seed.duplicate_target_disposition ?? "").toLowerCase();
        const allowedDisp = new Set<string>(COMPOSE_SEED_DISPOSITIONS);
        if (
          verifyStatus === "refuted"
          || verifyStatus === "false_positive"
          || disposition === "rejected_fp"
          || disposition === "duplicate"
          || dupDisposition === "rejected_fp"
          || !allowedDisp.has(disposition)
        ) {
          throw new ControlInputError(
            CONTROL_INPUT_ERROR_CODES.invalidPayload,
            `compose 种子 ${seed.id} 处置态或验证态不可用（verify_status=${verifyStatus}，disposition=${disposition}），不得包含已否定、误报或重复副本。请从 composable_primitive_groups 重选。`,
            `tasks.${composeIndex}.seed_finding_ids`,
          );
        }
      }
      const connectivity = checkSurfaceConnectedClusters(seedRows);
      if (connectivity.distinctClusters < 2 || !connectivity.connected) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          `compose 任务未通过同攻击面多簇准入（distinct_clusters=${connectivity.distinctClusters}，connected=${connectivity.connected}）。必须选择至少 2 个不同去重簇且位于同组件或相邻攻击面的原语后重提。`,
          `tasks.${composeIndex}.seed_finding_ids`,
        );
      }
      const seedFingerprint = computeComposeSeedFingerprint(seedIds);
      const [composeCanvases, projectPrimitives] = await Promise.all([
        loadComposeCanvasStates(tx, input.projectId, projectRules.minVerifySeverity),
        tx<Array<Pick<ComposablePrimitiveCandidateRow, "location" | "created_at" | "severity" | "verify_status" | "disposition" | "duplicate_target_disposition">>>`
          SELECT
            f.location,
            f.created_at,
            f.severity,
            f.verify_status,
            f.disposition,
            f_dup.disposition AS duplicate_target_disposition
          FROM findings f
          LEFT JOIN findings f_dup ON f_dup.id = f.duplicate_of AND f_dup.project_id = f.project_id
          WHERE f.project_id = ${input.projectId}::uuid
            AND f.verify_status NOT IN ('refuted', 'false_positive')
            AND f.disposition = ANY(${[...COMPOSE_SEED_DISPOSITIONS]}::text[])
            AND COALESCE(f_dup.disposition, '') <> 'rejected_fp'
          ORDER BY f.created_at DESC
          LIMIT 500`,
      ]);
      const surfaceKeys = new Set<string>(seedRows.flatMap((row) => composeAssetKeys(row.location)));
      const eligiblePrimitives = projectPrimitives.filter((row) =>
        isEligibleComposablePrimitive(row, projectRules.minVerifySeverity),
      );
      const cooldown = findComposeSeedCooldownState({
        seedFingerprint,
        assetKeys: surfaceKeys,
        composeCanvases,
        primitives: eligiblePrimitives,
      });
      if (cooldown.activeCanvasId) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          `相同种子组合已存在活跃/等待/暂停的 compose 画布（${cooldown.activeCanvasId}），不得重复派发。请改选其他组合或调用 enter_idle_sleep。`,
          `tasks.${composeIndex}.seed_finding_ids`,
        );
      }
      if (cooldown.cooldownCanvasId) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          `相同种子组合处于冷却期（上一轮画布 ${cooldown.cooldownCanvasId} 未形成达标 confirmed 结论，且同攻击面暂无新原语）。请改选新组合、派发 standard 任务或调用 enter_idle_sleep。`,
          `tasks.${composeIndex}.seed_finding_ids`,
        );
      }
      composeSeedFingerprintByIndex.set(composeIndex, seedFingerprint);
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
          const isCompose = item.kind === "compose";
          const normalizedSeedIds = isCompose
            ? [...new Set((item.seed_finding_ids ?? []).map((id) => id.toLowerCase()))].sort()
            : undefined;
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
            ...(isCompose ? { compose_seed_fingerprint: composeSeedFingerprintByIndex.get(i) ?? null } : {}),
          };

          const target: Record<string, unknown> = {
            title: item.title,
            content: item.content,
            goal: item.content,
            kind: isCompose ? "compose" : "standard",
            ...(isCompose && normalizedSeedIds ? { seed_finding_ids: normalizedSeedIds } : {}),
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
            allowComposeSeeds: isCompose,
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
      if (error instanceof TaskSeedInputError) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          `compose 任务种子冻结失败：${error.message}。请从 composable_primitive_groups 重新核对种子后重提。`,
          "tasks.seed_finding_ids",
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function supersedeRefusal(code: ControlInputErrorCode, message: string, path = "blocked_canvas_id") {
  return new ControlInputError(code, message, path, undefined, {
    repairCategory: "model_correctable",
    nextAction: '只选择本轮摘要中 self_heal_eligible=true 的画布，修正实际冲突后用新 Idempotency-Key 重提；没有合规方案时改调 enter_idle_sleep(reason_code="waiting_human")。',
  });
}

async function guardSupersedeBlockedTask(tx: typeof sql, input: {
  projectId: string;
  lockedRound: GoalRoundRow;
  dispatcherPayload: unknown;
  proposal: SupersedeBlockedTaskInput;
  frozenContract: ReturnType<typeof normalizeTaskContract> | undefined;
  environment: SupersedeBlockedTaskInput["replacement_task"]["environment"] | null;
}) {
  const { blocked_canvas_id, conflict_kind, replacement_task } = input.proposal;
  // 与人工取消保持相同锁序；先锁父行，防止复核后新增作业、请求、消息和发现。
  await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
  const [blockedCanvas] = await tx<Array<{
    id: string;
    status: string;
    trigger_source: string | null;
    target_json: Record<string, unknown> | null;
  }>>`
    SELECT id::text AS id, status, trigger_source, target_json
    FROM canvases
    WHERE id = ${blocked_canvas_id} AND project_id = ${input.projectId}::uuid
    FOR UPDATE`;
  if (!blockedCanvas || blockedCanvas.status !== "active") {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "请指定当前项目的活跃画布。");
  }
  const blockedTarget = blockedCanvas.target_json ?? {};
  if (readTaskExecutionControl(blockedTarget).paused) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "原画布已暂停，不能自动替换或重启。");
  }
  const scheduleObj = asRecord(blockedTarget.schedule);
  const scheduledStartAt = typeof scheduleObj?.start_at === "string" ? Date.parse(scheduleObj.start_at) : NaN;
  const origin = asRecord(blockedTarget.goal_autopilot_origin);
  if (blockedCanvas.trigger_source !== GOAL_DISPATCHER_TRIGGER_SOURCE || origin?.kind !== GOAL_DISPATCHER_TRIGGER_SOURCE) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "仅允许替换 goal_dispatcher 自身派发的阻塞画布。");
  }
  if (origin.goal_round_id !== input.lockedRound.id) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeRoundMismatch, "原画布不属于当前目标轮次。");
  }
  if (Number.isFinite(scheduledStartAt) && scheduledStartAt > Date.now()) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "未来定时任务不得提前替换。");
  }

  const jobs = await tx<{ status: string }[]>`
    SELECT status FROM jobs WHERE canvas_id = ${blockedCanvas.id} ORDER BY id FOR UPDATE`;
  if (jobs.some(({ status }) => ["pending", "claimed", "provisioning", "running"].includes(status))) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "原画布仍有活跃作业，不能自动替换。");
  }
  const requests = await tx<{ id: string }[]>`
    SELECT hr.id FROM human_requests hr JOIN jobs j ON j.id = hr.job_id
    WHERE j.canvas_id = ${blockedCanvas.id} AND j.status = 'waiting_human' AND hr.status IN ('open', 'answered')
    ORDER BY hr.id FOR UPDATE OF hr`;
  // 已有发现可原地改为 confirmed；锁住所有状态再读取资格，避免只锁到已确认的行。
  await tx`SELECT f.id FROM findings f JOIN jobs j ON j.id = f.job_id
    WHERE j.canvas_id = ${blockedCanvas.id} ORDER BY f.id FOR SHARE OF f`;
  await tx`SELECT id FROM projects WHERE id = ${input.projectId} FOR SHARE`;
  await tx`SELECT id FROM global_settings WHERE id = 'global' FOR SHARE`;
  const snapshot = await readProjectAutopilotSnapshot(tx, input.projectId);
  if (!snapshot?.projectActive) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "项目当前未处于活跃状态。", "project_id");
  }
  const detail = snapshot.waitingHumanDetails?.find((item) => item.canvas_id === blockedCanvas.id);
  if (!detail || requests.length === 0) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedePlatformBlockerRequired, "当前没有可替换的开放平台阻塞请求。");
  }
  const liveRules = await rulesForProject(tx, input.projectId);
  const nextAllowEgress = replacement_task.allow_egress ?? liveRules.allowEgress;
  if (nextAllowEgress && !liveRules.allowEgress) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "当前项目禁止出网，不得扩权。", "replacement_task.allow_egress");
  }
  const activeSharedAssetVersionIds = await listActiveProjectSharedAssetVersionIds(tx, input.projectId);
  const eligibility = evaluateWaitingHumanSelfHealEligibility({
    detail, projectAllowEgress: liveRules.allowEgress, activeSharedAssetVersionIds,
  });
  if (!eligibility.self_heal_eligible) {
    const reason = eligibility.self_heal_ineligible_reason;
    if (reason === "reached_supersede_limit") {
      throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget, eligibility.self_heal_hints[0]);
    }
    const code = reason === "supersede_round_mismatch" || reason === "supersede_platform_blocker_required"
      || reason === "supersede_human_reply" || reason === "supersede_confirmed_finding"
      ? reason : CONTROL_INPUT_ERROR_CODES.supersedeNotEligible;
    throw supersedeRefusal(code, eligibility.self_heal_hints[0] ?? "未发现项目既有授权内可修正的配置自锁。");
  }
  const candidates = asRecord(asRecord(input.dispatcherPayload)?.project_summary)?.waiting_human_tasks;
  if (!Array.isArray(candidates) || !candidates.some((item: unknown) => {
    const task = asRecord(item);
    return task?.canvas_id === blockedCanvas.id && task.self_heal_eligible === true;
  })) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible, "本次调度的冻结摘要未确认该画布可以自愈。");
  }

  const restoresEgress = eligibility.can_self_heal_egress_conflict && nextAllowEgress;
  const bindsMissingAsset = replacement_task.shared_asset_inputs?.some(({ version_id }) =>
    activeSharedAssetVersionIds.includes(version_id) && !detail.bound_shared_asset_version_ids.includes(version_id)) ?? false;
  if (conflict_kind === "egress_disabled_conflict" && !restoresEgress) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeConflictUnresolved,
      "仅原画布禁用出网且项目允许时，才可省略 allow_egress 继承项目出网授权。", "replacement_task.allow_egress");
  }
  if (conflict_kind === "missing_shared_asset_binding" && !bindsMissingAsset) {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeConflictUnresolved,
      "请绑定原画布未挂载的项目活跃共享资产版本。", "replacement_task.shared_asset_inputs");
  }
  if (conflict_kind === "immutable_task_contract_or_env_conflict") {
    if (!restoresEgress && !bindsMissingAsset) {
      throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeConflictUnresolved,
        "仅改契约或环境不能解除阻塞。请同时恢复已授权的出网或补挂缺失的项目活跃资产。", "replacement_task");
    }
    let oldContractNorm: string | null = null;
    if (blockedTarget.task_contract) {
      try {
        oldContractNorm = stableJsonStringify(normalizeTaskContract(blockedTarget.task_contract));
      } catch {
        oldContractNorm = stableJsonStringify(blockedTarget.task_contract);
      }
    }
    const newContractNorm = input.frozenContract ? stableJsonStringify(input.frozenContract) : null;
    const oldEnv = normalizeEnvironment(blockedTarget.target_environment);
    if (oldContractNorm === newContractNorm && stableJsonStringify(oldEnv) === stableJsonStringify(input.environment)) {
      throw supersedeRefusal(
        CONTROL_INPUT_ERROR_CODES.supersedeConflictUnresolved,
        "conflict_kind=immutable_task_contract_or_env_conflict 要求重建任务的 task_contract 或 environment 与原阻塞画布存在实质差异。",
        "replacement_task",
      );
    }
  }

  return {
    blockedCanvas,
    snapshot,
    rootCanvasId: detail.supersede_root_canvas_id,
    effectiveSupersedeCount: detail.supersede_count,
    nextAllowEgress,
    requestIds: requests.map(({ id }) => id),
    detail,
    eligibility,
    restoresEgress,
    bindsMissingAsset,
  };
}

export async function executeAgentSupersedeBlockedTask(input: {
  jobId: string;
  attemptId?: string | null;
  projectId: string;
  eventId?: string | null;
  rawPayload: unknown;
}): Promise<Record<string, unknown>> {
  const parsed = SupersedeBlockedTaskPayload.safeParse(input.rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      `supersede_blocked_task 参数不合法：${issue?.message ?? "invalid payload"}`,
      issue?.path.join(".") || "blocked_canvas_id",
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
  const { conflict_kind, reason, replacement_task } = parsed.data;
  if (replacement_task.kind === "compose") {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      "supersede_blocked_task 不允许直接创建 compose 任务；请重建 standard 任务或通过 propose_next_tasks 走 compose 护栏。",
      "replacement_task.kind",
    );
  }

  const [projectEnvironment, projectRules] = await Promise.all([
    readProjectEnvironment(sql, input.projectId),
    rulesForProject(sql, input.projectId),
  ]);
  if (replacement_task.environment === undefined && projectEnvironment.state === "unavailable") {
    throw supersedeRefusal(CONTROL_INPUT_ERROR_CODES.supersedeNotEligible,
      "无法核对项目默认环境，请明确提供重建环境。", "replacement_task.environment");
  }
  const environment = normalizeEnvironment(replacement_task.environment
    ?? (projectEnvironment.state === "configured" ? projectEnvironment.value : null));

  const nextAllowEgress = typeof replacement_task.allow_egress === "boolean"
    ? replacement_task.allow_egress
    : projectRules.allowEgress;
  if (nextAllowEgress && !projectRules.allowEgress) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      "当前项目规则 allow_egress=false，不得通过 supersede_blocked_task 越权扩网。请改用 enter_idle_sleep(reason_code=\"waiting_human\") 升级人工调整项目授权。",
      "replacement_task.allow_egress",
    );
  }

  let frozenContract: ReturnType<typeof normalizeTaskContract> | undefined;
  if (replacement_task.task_contract) {
    frozenContract = normalizeTaskContract(replacement_task.task_contract);
    const feedback = await taskContractPreflight(sql, input.projectId, frozenContract, nextAllowEgress);
    if (feedback.length > 0) {
      const first = feedback[0];
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `替换任务契约未通过预检（${first.code}）：${first.message}。建议：${first.suggestion}`,
        `replacement_task.task_contract.${first.path}`,
      );
    }
  }

  let cancelledJobs: JobLifecycleRow[] = [];
  const txResult = await sql.begin(async (txRaw) => {
    // SAFETY: postgres.js 事务和连接池共用查询模板接口，守卫只在当前事务内查询。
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
        "blocked_canvas_id",
      );
    }

    const [lockedRound] = await tx<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE id = ${ctx.goalRoundId}::uuid AND project_id = ${input.projectId}::uuid
      FOR UPDATE`;
    if (!lockedRound) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        "当前项目目标轮次不存在，不得替换阻塞任务。",
        "goal_round_id",
      );
    }

    const staleReason = lockedRound.status !== "active" || !lockedRound.autopilot_enabled
      ? { code: "autopilot_paused_or_closed", detail: "替换提案返回时目标轮次已暂停或已切换，已忽略旧提案。" }
      : Number(lockedRound.revision) !== ctx.goalRevision
        ? { code: "stale_goal_revision", detail: `替换提案基于目标修订 v${ctx.goalRevision}，当前已更新至 v${lockedRound.revision}，已忽略旧提案。` }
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
        applied: false,
        reason_code: staleReason.code,
        reason_detail: staleReason.detail,
        superseded_canvas_id: null,
        dispatched_canvas_ids: [],
        dispatched_job_ids: [],
        dispatched_count: 0,
      };
    }

    const guard = await guardSupersedeBlockedTask(tx, {
      projectId: input.projectId, lockedRound, dispatcherPayload: job.payload_json,
      proposal: parsed.data, frozenContract, environment,
    });
    const { blockedCanvas, snapshot, rootCanvasId, effectiveSupersedeCount } = guard;
    if (snapshot.platformBlocker.active) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `平台当前处于阻塞状态（${snapshot.platformBlocker.cause_label ?? "platform_blocked"}），不得派发重建任务，请改为 enter_idle_sleep。`,
        "blocked_canvas_id",
      );
    }

    const liveAllowed = computeAllowedDispatchCount({
      occupiedSlots: snapshot.slots.occupied_slots,
      maxConcurrentTasks: Number(lockedRound.max_concurrent_tasks),
    });
    if (liveAllowed < 1) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
        "当前项目已无空闲并发槽位，暂不可创建重建任务；请改用 enter_idle_sleep 或等待槽位空出。",
        "blocked_canvas_id",
        { live_free_slots: snapshot.slots.free_slots },
      );
    }

    const existingOtherProtectedTitles = snapshot.classifiedCanvases
      .filter(({ canvas, classification }) =>
        canvas.id !== blockedCanvas.id
        && (
          classification.lifecycle === "running"
          || classification.lifecycle === "reporting"
          || classification.lifecycle === "waiting_human"
          || classification.lifecycle === "paused"
          || classification.lifecycle === "pausing"
          || classification.lifecycle === "scheduled"
        ))
      .map(({ canvas }) => canvas.title);
    const dup = detectDuplicateProposedTasks([replacement_task.title], existingOtherProtectedTitles);
    if (dup) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.invalidPayload,
        `重建任务标题「${dup.title}」与项目中其他活跃/等待/暂停任务重复，请调整标题后重试。`,
        "replacement_task.title",
      );
    }

    const decisionId = randomUUID();
    const cancelReason = `goal_autopilot_superseded:${conflict_kind}:${decisionId}`;
    let newCanvasId = "";
    let newJobId = "";

    try {
      await txRaw.savepoint(async (spRaw) => {
        // SAFETY: 保存点句柄复用 postgres.js 查询模板接口，所有写入都使用同一保存点。
        const sp = spRaw as unknown as typeof sql;
        const spExec = asSqlExecutor(spRaw);

        // Cancel jobs through JobLifecycle so PG trigger `jobs_close_human_requests`
        // closes open human_requests automatically without direct status SQL.
        cancelledJobs = await createSqlJobLifecycleApplication(spExec, {
          deferProvisionInterruption: true,
        }).cancelJobsOnCanvas(blockedCanvas.id, cancelReason, false, true);

        for (const cancelledJob of cancelledJobs) {
          await sp`
            UPDATE canvas_nodes
            SET status = 'cancelled', updated_at = now()
            WHERE job_id = ${String(cancelledJob.id)}::uuid
              AND node_type = ANY(${["job", "intent", "report"]})`;
        }

        await sp`
          UPDATE canvases
          SET status = 'archived', archived_at = now()
          WHERE id = ${blockedCanvas.id}`;

        const provenance = {
          kind: GOAL_DISPATCHER_TRIGGER_SOURCE,
          decision_id: decisionId,
          decision_job_id: input.jobId,
          goal_round_id: lockedRound.id,
          goal_round_number: Number(lockedRound.round_number),
          goal_revision: Number(lockedRound.revision),
          trigger_signal: ctx.triggerSignal,
          trigger_canvas_id: ctx.triggerCanvasId,
          dedupe_rationale: replacement_task.dedupe_rationale,
          supersedes_canvas_id: blockedCanvas.id,
          supersede_root_canvas_id: rootCanvasId,
          supersede_count: effectiveSupersedeCount + 1,
          supersede_conflict_kind: conflict_kind,
          supersede_reason: reason,
        };

        const target: Record<string, unknown> = {
          title: replacement_task.title,
          content: replacement_task.content,
          goal: replacement_task.content,
          kind: "standard",
          ...(frozenContract ? { task_contract: frozenContract } : {}),
          network_policy: { allow_egress: guard.nextAllowEgress },
          ...(environment ? { target_environment: environment } : {}),
          goal_autopilot_origin: provenance,
        };

        newCanvasId = await ensureCanvasForTaskInTransaction(sp, {
          projectId: input.projectId,
          title: replacement_task.title,
          target,
          triggerSource: GOAL_DISPATCHER_TRIGGER_SOURCE,
          triggerEventId: `${decisionId}:supersede`,
          triggerPayload: provenance,
        });

        await sp`
          UPDATE canvases
          SET target_json = COALESCE(target_json, '{}'::jsonb) || ${sp.json({
            goal_autopilot_superseded: {
              superseded_by_canvas_id: newCanvasId,
              conflict_kind,
              reason,
              decision_id: decisionId,
              superseded_at: new Date().toISOString(),
            },
          })}
          WHERE id = ${blockedCanvas.id}`;

        const sharedAssetInputs = replacement_task.shared_asset_inputs?.map((ref) => ({
          version_id: ref.version_id,
          content_sha256: ref.content_sha256,
          source: "contract_required" as const,
        }));

        const prepared = await createJobInTransaction(sp, {
          projectId: input.projectId,
          canvasId: newCanvasId,
          type: "hub_reason",
          ingressKey: `goal_autodispatch_supersede:${decisionId}`,
          ...(sharedAssetInputs && sharedAssetInputs.length > 0 ? { sharedAssetInputs } : {}),
          payload: {
            title: replacement_task.title,
            content: replacement_task.content,
            goal: replacement_task.content,
            trigger: { kind: "user_task", goal_autopilot: provenance },
          },
        });
        newJobId = String(prepared.created.id);

        await sp`
          INSERT INTO project_autodispatch_decisions (
            id, project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            decision_job_id, outcome, reason_code, reason_detail, state_fingerprint, dispatched_canvas_ids
          ) VALUES (
            ${decisionId}::uuid, ${input.projectId}::uuid, ${lockedRound.id}::uuid, ${lockedRound.revision},
            ${ctx.triggerSignal}, ${ctx.triggerCanvasId ?? blockedCanvas.id}, ${input.jobId}::uuid,
            'dispatched', 'superseded_blocked_task', ${reason}, ${ctx.stateFingerprint}, ${[newCanvasId]}
          )`;

        const audit = await insertAuditLog(sp, {
          actorType: "job",
          actorId: input.jobId,
          requestId: input.eventId,
          action: "goal_autopilot.supersede_blocked_task",
          projectId: input.projectId,
          resourceType: "canvas",
          resourceId: blockedCanvas.id,
          before: {
            canvas_id: blockedCanvas.id,
            job_ids: cancelledJobs.map(({ id }) => String(id)),
            human_request_ids: guard.requestIds,
            subject: { type: "platform_blocker", kind: "authorization" },
            allow_egress: guard.detail.frozen_allow_egress,
            shared_asset_version_ids: guard.detail.bound_shared_asset_version_ids,
          },
          after: {
            canvas_id: newCanvasId,
            job_id: newJobId,
            goal_round_id: lockedRound.id,
            goal_revision: lockedRound.revision,
            decision_id: decisionId,
            conflict_kind,
            reason,
            self_heal_eligible: guard.eligibility.self_heal_eligible,
            restored_egress: guard.restoresEgress,
            bound_missing_asset: guard.bindsMissingAsset,
            allow_egress: guard.nextAllowEgress,
            shared_asset_version_ids: sharedAssetInputs?.map(({ version_id }) => version_id) ?? [],
          },
        });
        if (!audit.id) throw new Error("替换阻塞任务的审计未落库，回滚本次替换。");

        await sp`
          UPDATE project_goal_rounds
          SET sleep_reason_code = NULL,
              sleep_reason_detail = NULL,
              sleep_state_fingerprint = NULL,
              consecutive_no_progress = 0,
              updated_at = now()
          WHERE id = ${lockedRound.id}::uuid`;

        await sp`SELECT pg_notify('deepsonar_jobs', 'goal_autodispatch')`;
      });
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidSharedAssetRef,
          `共享资产输入引用无效：${error.message}。请核对项目活跃资产列表中的 version_id 与 content_sha256 后重试。`,
          "replacement_task.shared_asset_inputs",
        );
      }
      if (error instanceof ControlInputError) throw error;
      throw error;
    }

    return {
      decision_id: decisionId,
      superseded_canvas_id: blockedCanvas.id,
      supersede_root_canvas_id: rootCanvasId,
      supersede_count: effectiveSupersedeCount + 1,
      conflict_kind,
      dispatched_canvas_ids: [newCanvasId],
      dispatched_job_ids: [newJobId],
      dispatched_count: 1,
    };
  });

  if (cancelledJobs.length > 0 && txResult.superseded_canvas_id) {
    await Promise.all(
      cancelledJobs.map((row) =>
        interruptProvision(String(row.id)).catch((err) =>
          warnSwallowedError("goal-autopilot", "supersede_interrupt_provision", err, { jobId: String(row.id) })),
      ),
    );
    await patchCanvasConvergence(sql, txResult.superseded_canvas_id, {
      hub_paused: true,
      paused_reason: "goal_autopilot_superseded",
    }).catch((err) =>
      warnSwallowedError("goal-autopilot", "supersede_patch_convergence", err, {
        canvasId: txResult.superseded_canvas_id,
      }));
  }

  return txResult;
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
  const { reason_code, reason_detail, achievement_basis } = parsed.data;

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

    if (reason_code === "goal_achieved") {
      if (!achievement_basis) {
        throw new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          "reason_code=goal_achieved 时必须提供结构化 achievement_basis（finding_threshold 或 deliverable_completed）。",
          "achievement_basis",
        );
      }

      const roundScope = {
        roundId: lockedRound.id,
        roundNumber: Number(lockedRound.round_number),
        roundStartedAt: lockedRound.created_at,
      };
      const breakdown = await queryProjectFindingsSummaryWithBreakdown(tx, input.projectId, roundScope);
      const fs = breakdown.findings_summary;

      switch (achievement_basis.kind) {
        case "finding_threshold": {
          const includeArchived = achievement_basis.include_archived === true;
          const actualCount = computeFindingThresholdActualCount(breakdown, {
            scope: achievement_basis.scope,
            severities: achievement_basis.severities,
            includeArchived,
          });
          if (achievement_basis.claimed_count !== actualCount) {
            const severitiesLabel = achievement_basis.severities.join("/");
            const scopeLabel = achievement_basis.scope === "current_round" ? "本轮新增" : "全项目累计";
            const archivedLabel = includeArchived ? "含已归档簇" : "不含已归档簇";
            const sev = fs.active_confirmed_by_severity;
            throw new ControlInputError(
              CONTROL_INPUT_ERROR_CODES.invalidPayload,
              `goal_achieved 确定性核验未通过：申报 ${scopeLabel} [${severitiesLabel}]（${archivedLabel}）数量为 ${achievement_basis.claimed_count}，但服务端实时 SQL 核验真实数量为 ${actualCount}。当前有效活跃分桶 critical=${sev.critical}、high=${sev.high}、medium=${sev.medium}、low=${sev.low}、unset=${sev.unset}，已归档确认簇=${fs.archived_confirmed_distinct_clusters}，本轮新增有效簇=${fs.current_round?.active_confirmed_distinct_clusters ?? 0}。禁止用跨严重度总数 confirmed_distinct_clusters 充数；若真实数量未达目标门槛，请立即改调 propose_next_tasks 派发新任务（或按真实阻塞进入 waiting_human / insufficient_inputs）。`,
              "achievement_basis.claimed_count",
              {
                scope: achievement_basis.scope,
                severities: achievement_basis.severities,
                include_archived: includeArchived,
                claimed_count: achievement_basis.claimed_count,
                actual_count: actualCount,
                active_confirmed_distinct_clusters: fs.active_confirmed_distinct_clusters,
                archived_confirmed_distinct_clusters: fs.archived_confirmed_distinct_clusters,
                active_confirmed_by_severity: fs.active_confirmed_by_severity,
                current_round: fs.current_round,
              },
            );
          }
          break;
        }
        case "deliverable_completed": {
          if (!snapshot) {
            throw new ControlInputError(
              CONTROL_INPUT_ERROR_CODES.invalidPayload,
              "无法读取项目画布快照以核验 deliverable_completed 依据，请改用 waiting_human 或稍后重试。",
              "achievement_basis.completed_canvas_ids",
            );
          }
          const canvasById = new Map(
            snapshot.classifiedCanvases.map((entry) => [entry.canvas.id, entry]),
          );
          const invalidCanvases: Array<{ canvas_id: string; status: string }> = [];
          const completedEntries: Array<(typeof snapshot.classifiedCanvases)[number]> = [];
          for (const canvasId of achievement_basis.completed_canvas_ids) {
            const entry = canvasById.get(canvasId);
            if (!entry) {
              invalidCanvases.push({ canvas_id: canvasId, status: "not_found_in_project" });
              continue;
            }
            if (
              entry.classification.lifecycle !== "completed"
              && entry.classification.lifecycle !== "analysis_complete"
            ) {
              invalidCanvases.push({
                canvas_id: canvasId,
                status: entry.classification.lifecycle,
              });
              continue;
            }
            completedEntries.push(entry);
          }
          if (invalidCanvases.length > 0) {
            throw new ControlInputError(
              CONTROL_INPUT_ERROR_CODES.invalidPayload,
              `goal_achieved 确定性核验未通过：以下画布不属于当前项目或尚未处于 completed/analysis_complete：${invalidCanvases.map((c) => `${c.canvas_id}(${c.status})`).join("、")}。请核对画布状态后重提，或改调 propose_next_tasks 继续推进。`,
              "achievement_basis.completed_canvas_ids",
              { invalid_canvases: invalidCanvases },
            );
          }

          const roundNumber = Number(lockedRound.round_number);
          const roundDispatchedCount = fs.current_round?.dispatched_canvas_count ?? 0;
          const roundStartedAtMs = new Date(lockedRound.created_at).getTime();
          if (roundNumber > 1 && roundDispatchedCount === 0) {
            const hasCurrentRoundCompletion = completedEntries.some((entry) => {
              const updatedAtMs = Date.parse(entry.canvas.updated_at);
              return Number.isFinite(updatedAtMs) && updatedAtMs >= roundStartedAtMs;
            });
            if (!hasCurrentRoundCompletion) {
              throw new ControlInputError(
                CONTROL_INPUT_ERROR_CODES.invalidPayload,
                `goal_achieved 确定性核验未通过：第 ${roundNumber} 轮本轮尚未派发任何新任务（dispatched_canvas_count=0），且所引用的已完成画布均早于本轮开启时间（${new Date(lockedRound.created_at).toISOString()}），不得仅复用历史轮次成果直接秒结。请立即改调 propose_next_tasks 派发本轮新任务（或按真实阻塞进入 waiting_human / insufficient_inputs）。`,
                "achievement_basis.completed_canvas_ids",
                {
                  round_number: roundNumber,
                  round_started_at: new Date(lockedRound.created_at).toISOString(),
                  dispatched_canvas_count: roundDispatchedCount,
                  cited_canvas_ids: achievement_basis.completed_canvas_ids,
                },
              );
            }
          }
          break;
        }
        default: {
          const _exhaustive: never = achievement_basis;
          throw new ControlInputError(
            CONTROL_INPUT_ERROR_CODES.invalidPayload,
            `不支持的 achievement_basis.kind：${String(_exhaustive)}`,
            "achievement_basis.kind",
          );
        }
      }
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

/**
 * ADR-0034: Deterministic project goal autopilot evaluator.
 *
 * Enforces:
 * - Zero LLM calls when platform blockers are active, project is paused,
 *   concurrency slots are full, no-progress limit is reached, or state
 *   fingerprint has not changed since sleep.
 * - Spawns at most 1 serial `goal_dispatcher` system Job (`canvas_id = NULL`)
 *   via `createJobInTransaction` with a bounded read-only project summary.
 * - Handles `goal_dispatcher` terminal status cleanly without triggering Canvas
 *   convergence or self-retrigger loops.
 */

import {
  GOAL_DISPATCHER_ROLE_NAME,
  MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE,
  type AutodispatchTriggerSignal,
} from "@deepsonar/shared-types";
import { createJobInTransaction, rulesForProject } from "../../core.js";
import { sql } from "../../db.js";
import { inc } from "../../metrics.js";
import { CHROME_RUNTIME_IMAGE_KEYS } from "../role-runtime-snapshot/sandbox-limits.js";
import {
  listHubRuntimeImageCatalog,
  PLATFORM_BASE_RUNTIME_IMAGE_KEY,
} from "../../runtime-images.js";
import { GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE } from "./circuit-breaker.js";
import { evaluateAutopilotGate } from "./slot-model.js";
import {
  readProjectAutopilotSnapshot,
  type ProjectAutopilotSnapshot,
  type WaitingHumanTaskDetail,
} from "./store.js";
export { onGoalDispatcherJobTerminal } from "./terminal.js";

export interface EvaluateAutopilotResult {
  action: "skipped" | "suspended_platform" | "tripped_error_circuit" | "halted_no_progress" | "spawned";
  reason?: string;
  jobId?: string;
  allowedDispatchCount?: number;
}

const GOAL_AUTOPILOT_LOCK_NAMESPACE = 883401;

import {
  formatGoalAutopilotFindingsSection,
  queryComposablePrimitiveGroups,
  queryProjectFindingsSummary,
  RECENT_CONFIRMED_FINDINGS_LIMIT,
  type GoalAutopilotConfirmedFindingItem,
  type GoalAutopilotFindingSummaryCounts,
} from "./findings-summary.js";
export {
  formatGoalAutopilotFindingsSection,
  RECENT_CONFIRMED_FINDINGS_LIMIT,
  type GoalAutopilotConfirmedFindingItem,
  type GoalAutopilotFindingSummaryCounts,
};

export type WaitingHumanSelfHealIneligibleReason =
  | "not_goal_autopilot_canvas"
  | "supersede_round_mismatch"
  | "supersede_platform_blocker_required"
  | "supersede_human_reply"
  | "supersede_confirmed_finding"
  | "reached_supersede_limit"
  | "unsettled_external_effects"
  | "no_in_scope_immutable_config_conflict";

export interface WaitingHumanSelfHealEligibility {
  self_heal_eligible: boolean;
  can_self_heal_egress_conflict: boolean;
  has_unbound_project_assets: boolean;
  self_heal_hints: string[];
  self_heal_ineligible_reason: WaitingHumanSelfHealIneligibleReason | null;
}

export function evaluateWaitingHumanSelfHealEligibility(input: {
  detail: WaitingHumanTaskDetail;
  projectAllowEgress: boolean;
  activeSharedAssetVersionIds: readonly string[];
}): WaitingHumanSelfHealEligibility {
  const { detail, projectAllowEgress, activeSharedAssetVersionIds } = input;
  const boundSet = new Set(detail.bound_shared_asset_version_ids);
  const canSelfHealEgressConflict = projectAllowEgress && detail.frozen_allow_egress === false;
  const hasUnboundProjectAssets = activeSharedAssetVersionIds.some((id) => !boundSet.has(id));
  const hints: string[] = [];

  if (!detail.dispatched_by_goal_autopilot) {
    return {
      self_heal_eligible: false,
      can_self_heal_egress_conflict: false,
      has_unbound_project_assets: hasUnboundProjectAssets,
      self_heal_hints: hints,
      self_heal_ineligible_reason: "not_goal_autopilot_canvas",
    };
  }
  const deny = (reason: WaitingHumanSelfHealIneligibleReason, hint: string): WaitingHumanSelfHealEligibility => ({
    self_heal_eligible: false,
    can_self_heal_egress_conflict: canSelfHealEgressConflict,
    has_unbound_project_assets: hasUnboundProjectAssets,
    self_heal_hints: [hint],
    self_heal_ineligible_reason: reason,
  });
  if (!detail.same_goal_round) {
    return deny("supersede_round_mismatch", "原画布不属于当前目标轮次，不能跨轮次替换。");
  }
  if (!detail.only_authorization_blockers) {
    return deny("supersede_platform_blocker_required", "仅能替换全部等待作业都因开放的授权类平台阻塞而暂停的画布。保留人工复核、凭据、材料和业务决策请求。");
  }
  if (detail.has_human_messages) {
    return deny("supersede_human_reply", "原画布已有人工回复，不能自动归档。");
  }
  if (detail.has_confirmed_findings) {
    return deny("supersede_confirmed_finding", "原画布已有确认的发现，不能自动归档。");
  }
  if (detail.supersede_count >= MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE) {
    return deny("reached_supersede_limit", "已达到单条任务自愈替换上限，必须交由人工处理。");
  }
  if (detail.has_unsettled_effects) {
    return deny("unsettled_external_effects", "画布存在未决外部效果（effect_pending/unknown），严禁自动替换或重放。");
  }

  if (canSelfHealEgressConflict) {
    hints.push("项目规则允许出网，但该画布创建时被冻结为 allow_egress=false；若因禁用出网锁死，可调用 supersede_blocked_task(conflict_kind=\"egress_disabled_conflict\") 替换。");
  }
  if (hasUnboundProjectAssets) {
    hints.push("项目中存在未挂载到该画布入口 Job 的活跃共享资产；若因漏挂材料阻塞，可调用 supersede_blocked_task(conflict_kind=\"missing_shared_asset_binding\") 替换。");
  }

  if (!canSelfHealEgressConflict && !hasUnboundProjectAssets) {
    return {
      self_heal_eligible: false,
      can_self_heal_egress_conflict: false,
      has_unbound_project_assets: false,
      self_heal_hints: hints,
      self_heal_ineligible_reason: "no_in_scope_immutable_config_conflict",
    };
  }

  return {
    self_heal_eligible: true,
    can_self_heal_egress_conflict: canSelfHealEgressConflict,
    has_unbound_project_assets: hasUnboundProjectAssets,
    self_heal_hints: hints,
    self_heal_ineligible_reason: null,
  };
}

export async function listActiveProjectSharedAssetVersionIds(
  db: typeof sql,
  projectId: string,
): Promise<string[]> {
  try {
    const rows = await db<Array<{ version_id: string }>>`
      SELECT v.id::text AS version_id
      FROM shared_assets a
      JOIN shared_asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
      WHERE a.project_id = ${projectId}::uuid
        AND a.scope_type = 'project'
        AND a.lifecycle = 'project_reusable'
        AND a.status = 'active'
      ORDER BY v.created_at DESC
      LIMIT 20`;
    return rows.map((r) => r.version_id).filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

async function snapshotHasSelfHealCandidate(
  db: typeof sql,
  snapshot: ProjectAutopilotSnapshot,
  triggerSignal: AutodispatchTriggerSignal,
): Promise<boolean> {
  if (triggerSignal !== "task_blocked") return false;
  const details = snapshot.waitingHumanDetails;
  if (!details || details.length === 0) return false;
  if (!details.some((d) => d.dispatched_by_goal_autopilot)) return false;
  const projectRules = await rulesForProject(db, snapshot.projectId).catch(() => null);
  const projectAllowEgress = typeof snapshot.projectAllowEgress === "boolean"
    ? snapshot.projectAllowEgress
    : Boolean(projectRules?.allowEgress);
  const minVerifySeverity = projectRules?.minVerifySeverity ?? "medium";
  const composablePrimitiveGroups = await queryComposablePrimitiveGroups(db, snapshot.projectId, minVerifySeverity)
    .catch(() => []);
  const activeAssetVersionIds = await listActiveProjectSharedAssetVersionIds(db, snapshot.projectId);
  return details.some((detail) =>
    evaluateWaitingHumanSelfHealEligibility({
      detail,
      projectAllowEgress,
      activeSharedAssetVersionIds: activeAssetVersionIds,
    }).self_heal_eligible);
}

export async function buildBoundedProjectSummary(
  db: typeof sql,
  snapshot: ProjectAutopilotSnapshot,
): Promise<Record<string, unknown>> {
  const roundScope = snapshot.currentRound
    ? {
        roundId: snapshot.currentRound.id,
        roundNumber: Number(snapshot.currentRound.round_number),
        roundStartedAt: snapshot.currentRound.created_at,
      }
    : null;
  const findingsSection = await queryProjectFindingsSummary(db, snapshot.projectId, roundScope);

  const recentAssets = await db<Array<{
    asset_id: string;
    logical_key: string;
    current_version: number;
    version_id: string;
    content_sha256: string;
  }>>`
    SELECT
      a.id::text AS asset_id,
      a.logical_key,
      a.current_version,
      v.id::text AS version_id,
      v.content_sha256
    FROM shared_assets a
    JOIN shared_asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
    WHERE a.project_id = ${snapshot.projectId}::uuid
      AND a.scope_type = 'project'
      AND a.lifecycle = 'project_reusable'
      AND a.status = 'active'
    ORDER BY v.created_at DESC
    LIMIT 20`;

  const projectRules = await rulesForProject(db, snapshot.projectId).catch(() => null);
  const projectAllowEgress = typeof snapshot.projectAllowEgress === "boolean"
    ? snapshot.projectAllowEgress
    : Boolean(projectRules?.allowEgress);
  const minVerifySeverity = projectRules?.minVerifySeverity ?? "medium";
  const composablePrimitiveGroups = await queryComposablePrimitiveGroups(db, snapshot.projectId, minVerifySeverity)
    .catch(() => []);

  const availableRuntimeImages = await listHubRuntimeImageCatalog(db, snapshot.projectId)
    .then((entries) => entries.slice(0, 20).map((img) => ({
      image_key: img.image_key,
      name: img.name,
      readiness: img.readiness,
      requires_egress: CHROME_RUNTIME_IMAGE_KEYS.has(img.image_key),
    })))
    .catch(() => []);

  const activeAssetVersionIds = recentAssets
    .map((a) => a.version_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  const waitingHumanTasks = snapshot.waitingHumanDetails
    ? snapshot.waitingHumanDetails.slice(0, 10).map((detail) => {
        const eligibility = evaluateWaitingHumanSelfHealEligibility({
          detail,
          projectAllowEgress,
          activeSharedAssetVersionIds: activeAssetVersionIds,
        });
        return {
          canvas_id: detail.canvas_id,
          title: detail.title,
          reason: detail.reason,
          subject: detail.subject,
          dispatched_by_goal_autopilot: detail.dispatched_by_goal_autopilot,
          frozen_allow_egress: detail.frozen_allow_egress,
          supersede_count: detail.supersede_count,
          supersede_limit: MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE,
          bound_shared_asset_version_ids: detail.bound_shared_asset_version_ids,
          has_unsettled_effects: detail.has_unsettled_effects,
          ...eligibility,
        };
      })
    : snapshot.waitingHumanTasks.slice(0, 10);

  const canvases = snapshot.classifiedCanvases.slice(0, 30).map(({ canvas, classification }) => ({
    canvas_id: canvas.id,
    title: canvas.title,
    lifecycle: classification.lifecycle,
    occupies_slot: classification.occupies_slot,
    never_auto_restart: classification.never_auto_restart,
    root_status: canvas.root_status,
    last_job_status: canvas.last_job_status,
    updated_at: canvas.updated_at,
  }));

  return {
    project_id: snapshot.projectId,
    project_name: snapshot.projectName,
    project_runtime_policy: {
      allow_egress: projectAllowEgress,
      default_runtime_image_key: PLATFORM_BASE_RUNTIME_IMAGE_KEY,
      runtime_images_preinstall_target_source: false,
      egress_required_image_keys: Array.from(CHROME_RUNTIME_IMAGE_KEYS),
      available_runtime_images: availableRuntimeImages,
      allow_egress_guidance: `省略 allow_egress 时继承项目规则（allow_egress=${projectAllowEgress}）；该属性在画布创建时永久冻结不可中途补开。显式设为 false 会禁用 requires_egress=true 的专用镜像，且在无本地源码/共享资产/工作区快照时锁死画布。`,
    },
    slots: snapshot.slots,
    canvases,
    waiting_human_tasks: waitingHumanTasks,
    goal_messages: snapshot.currentRoundMessages
      .slice(0, 10)
      .reverse()
      .map((m) => ({
        id: m.id,
        goal_revision: Number(m.goal_revision),
        sent_by: m.sent_by,
        body: m.body.slice(0, 1200),
        created_at: new Date(m.created_at).toISOString(),
      })),
    findings_summary: findingsSection.findings_summary,
    recent_confirmed_findings: findingsSection.recent_confirmed_findings,
    min_verify_severity: minVerifySeverity,
    composable_primitive_groups: composablePrimitiveGroups,
    active_shared_assets: recentAssets.map((a) => ({
      logical_key: a.logical_key,
      version: Number(a.current_version),
      version_id: a.version_id,
      content_sha256: a.content_sha256,
    })),
    recent_decisions: snapshot.decisions.slice(0, 5).map((d) => ({
      outcome: d.outcome,
      trigger_signal: d.trigger_signal,
      reason_code: d.reason_code,
      reason_detail: d.reason_detail ? d.reason_detail.slice(0, 180) : null,
      dispatched_count: Array.isArray(d.dispatched_canvas_ids) ? d.dispatched_canvas_ids.length : 0,
      created_at: new Date(d.created_at).toISOString(),
    })),
  };
}

export async function evaluateProjectGoalAutopilot(
  db: typeof sql,
  projectId: string,
  triggerSignal: AutodispatchTriggerSignal,
  triggerCanvasId?: string | null,
): Promise<EvaluateAutopilotResult> {
  // Fast pre-check outside lock to avoid contention on projects without goals.
  const preSnapshot = await readProjectAutopilotSnapshot(db, projectId);
  if (!preSnapshot || !preSnapshot.currentRound || !preSnapshot.stateFingerprint) {
    return { action: "skipped", reason: "no_round" };
  }

  const preHasSelfHealCandidate = await snapshotHasSelfHealCandidate(db, preSnapshot, triggerSignal);
  const preGate = evaluateAutopilotGate({
    projectActive: preSnapshot.projectActive,
    round: preSnapshot.currentRound,
    platformBlocker: preSnapshot.platformBlocker,
    inFlightDecisionJobId: preSnapshot.inFlightDecisionJobId,
    occupiedSlots: preSnapshot.slots.occupied_slots,
    stateFingerprint: preSnapshot.stateFingerprint,
    triggerSignal,
    hasSelfHealCandidate: preHasSelfHealCandidate,
    lastDecisionAtMs: preSnapshot.lastDecisionAtMs,
    recentDecisions: preSnapshot.decisions,
  });

  if (preGate.action === "skip") {
    return { action: "skipped", reason: preGate.reason };
  }

  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    await tx`SELECT pg_advisory_xact_lock(${GOAL_AUTOPILOT_LOCK_NAMESPACE}, hashtext(${projectId}))`;

    const snapshot = await readProjectAutopilotSnapshot(tx, projectId);
    if (!snapshot || !snapshot.currentRound || !snapshot.stateFingerprint) {
      return { action: "skipped" as const, reason: "no_round" };
    }

    const round = snapshot.currentRound;
    const hasSelfHealCandidate = await snapshotHasSelfHealCandidate(tx, snapshot, triggerSignal);
    const gate = evaluateAutopilotGate({
      projectActive: snapshot.projectActive,
      round,
      platformBlocker: snapshot.platformBlocker,
      inFlightDecisionJobId: snapshot.inFlightDecisionJobId,
      occupiedSlots: snapshot.slots.occupied_slots,
      stateFingerprint: snapshot.stateFingerprint,
      triggerSignal,
      hasSelfHealCandidate,
      lastDecisionAtMs: snapshot.lastDecisionAtMs,
      recentDecisions: snapshot.decisions,
    });

    if (gate.action === "skip") {
      return { action: "skipped" as const, reason: gate.reason };
    }

    if (gate.action === "trip_error_circuit") {
      await tx`
        UPDATE project_goal_rounds
        SET status = 'paused',
            autopilot_enabled = false,
            sleep_reason_code = 'no_progress_halted',
            sleep_reason_detail = ${gate.detail},
            sleep_state_fingerprint = ${snapshot.stateFingerprint},
            updated_at = now()
        WHERE id = ${round.id}::uuid AND status = 'active' AND revision = ${round.revision}`;
      await tx`
        INSERT INTO project_autodispatch_decisions (
          project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
          outcome, reason_code, reason_detail, state_fingerprint
        ) VALUES (
          ${projectId}::uuid, ${round.id}::uuid, ${round.revision}, ${triggerSignal},
          ${triggerCanvasId ?? null}, 'slept', ${GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE},
          ${gate.detail}, ${snapshot.stateFingerprint}
        )`;
      inc("deepsonar_goal_autopilot_circuit_trips_total", { error_code: gate.error_code });
      return { action: "tripped_error_circuit" as const, reason: GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE };
    }

    if (gate.action === "suspend_platform") {
      const alreadySuspendedSameCause = round.sleep_reason_code === "platform_blocked"
        && round.sleep_state_fingerprint === snapshot.stateFingerprint;
      if (!alreadySuspendedSameCause) {
        await tx`
          UPDATE project_goal_rounds
          SET sleep_reason_code = 'platform_blocked',
              sleep_reason_detail = ${gate.detail},
              sleep_state_fingerprint = ${snapshot.stateFingerprint},
              updated_at = now()
          WHERE id = ${round.id}::uuid`;
        await tx`
          INSERT INTO project_autodispatch_decisions (
            project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            outcome, reason_code, reason_detail, state_fingerprint
          ) VALUES (
            ${projectId}::uuid, ${round.id}::uuid, ${round.revision}, ${triggerSignal},
            ${triggerCanvasId ?? null}, 'suspended_platform', ${gate.cause_code},
            ${gate.detail}, ${snapshot.stateFingerprint}
          )`;
      }
      return { action: "suspended_platform" as const, reason: gate.cause_code };
    }

    if (gate.action === "halt_no_progress") {
      const detail = `连续 ${gate.consecutive_no_progress} 轮未产生有效新进展，目标驱动已休眠等待状态变化或人工调整目标。`;
      if (round.sleep_reason_code !== "no_progress_halted" || round.sleep_state_fingerprint !== snapshot.stateFingerprint) {
        await tx`
          UPDATE project_goal_rounds
          SET sleep_reason_code = 'no_progress_halted',
              sleep_reason_detail = ${detail},
              sleep_state_fingerprint = ${snapshot.stateFingerprint},
              updated_at = now()
          WHERE id = ${round.id}::uuid`;
        await tx`
          INSERT INTO project_autodispatch_decisions (
            project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            outcome, reason_code, reason_detail, state_fingerprint
          ) VALUES (
            ${projectId}::uuid, ${round.id}::uuid, ${round.revision}, ${triggerSignal},
            ${triggerCanvasId ?? null}, 'slept', 'no_progress_halted',
            ${detail}, ${snapshot.stateFingerprint}
          )`;
      }
      return { action: "halted_no_progress" as const, reason: "no_progress_halted" };
    }

    // Always build the bounded summary inside the advisory-locked transaction from the
    // exact locked snapshot so project_summary can never be older than state_fingerprint.
    const summary = await buildBoundedProjectSummary(tx, snapshot);
    const prepared = await createJobInTransaction(tx, {
      projectId,
      type: GOAL_DISPATCHER_ROLE_NAME,
      payload: {
        kind: "goal_autodispatch",
        goal_round_id: round.id,
        goal_round_number: Number(round.round_number),
        goal_revision: Number(round.revision),
        goal_text: round.goal_text,
        max_concurrent_tasks: Number(round.max_concurrent_tasks),
        allowed_dispatch_count: gate.allowed_dispatch_count,
        trigger_signal: triggerSignal,
        trigger_canvas_id: triggerCanvasId ?? null,
        state_fingerprint: snapshot.stateFingerprint,
        project_summary: summary,
      },
    });
    await tx`SELECT pg_notify('deepsonar_jobs', 'goal_dispatcher')`;
    return {
      action: "spawned" as const,
      jobId: String(prepared.created.id),
      allowedDispatchCount: gate.allowed_dispatch_count,
    };
  });
}

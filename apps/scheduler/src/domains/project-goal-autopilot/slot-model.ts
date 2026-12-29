/**
 * ADR-0034: Deterministic slot model, 10-state task lifecycle classification,
 * state fingerprint computation, autopilot admission gate, and title dedupe.
 *
 * Pure module (zero DB I/O) so every edge case can be exhaustively verified
 * in unit tests without needing a live Postgres instance.
 */

import { createHash } from "node:crypto";
import {
  DEFAULT_MAX_DISPATCH_PER_WAKE,
  MAX_MAX_DISPATCH_PER_WAKE,
  MIN_MAX_DISPATCH_PER_WAKE,
  type AutodispatchTriggerSignal,
  type GoalRoundStatus,
  type GoalSleepReasonCode,
  type ProjectGoalUiMode,
  type ProjectSlotBreakdown,
} from "@deepsonar/shared-types";

export const MAX_CONSECUTIVE_NO_PROGRESS = 3;
export const DEFAULT_WAKE_COOLDOWN_MS = 15_000;
export const DEFAULT_UNBOUNDED_PROJECT_SLOTS = MAX_MAX_DISPATCH_PER_WAKE;

export type CanvasAutopilotLifecycle =
  | "running"
  | "reporting"
  | "waiting_human"
  | "recovery_waiting"
  | "completed"
  | "analysis_complete"
  | "failed"
  | "idle"
  | "paused"
  | "pausing"
  | "scheduled"
  | "archived";

export interface CanvasSlotInput {
  id: string;
  title: string;
  canvas_status: string;
  root_status: string | null;
  report_status: string | null;
  paused: boolean;
  scheduled_start_at: string | null;
  job_count: number;
  /** Jobs in pending / claimed / provisioning / running (explicitly excludes waiting_human). */
  real_execution_jobs: number;
  /** Jobs in waiting_human backed by an open human_requests row (true human wait). */
  waiting_human_jobs: number;
  /** Jobs in waiting_human with zero open human_requests (#1759 platform recovery handoff). */
  recovery_waiting_jobs?: number;
  /** Active report job running/pending. */
  active_report_jobs: number;
  last_job_status: string | null;
  updated_at: string;
}

export interface CanvasAutopilotClassification {
  lifecycle: CanvasAutopilotLifecycle;
  /** True ONLY when this task genuinely occupies a project concurrency slot. */
  occupies_slot: boolean;
  /** True when transitioning into this state is a valid wake signal for goal autopilot. */
  triggers_wake: boolean;
  /** True for user-governed states (paused/pausing/scheduled/archived) that autopilot must never restart. */
  never_auto_restart: boolean;
}

const FAILED_JOB_STATUSES = new Set(["failed", "timeout", "orphan", "cancelled"]);

/**
 * Classifies a Canvas into ADR-0034's exact 10-state autopilot model.
 *
 * Key invariant: `waiting_human` does NOT occupy a concurrency slot, because
 * the blocked task is waiting for human input while the rest of the project
 * can still advance independent work.
 */
export function classifyCanvasAutopilotSlot(
  canvas: CanvasSlotInput,
  nowMs = Date.now(),
): CanvasAutopilotClassification {
  if (canvas.canvas_status === "archived") {
    return {
      lifecycle: "archived",
      occupies_slot: false,
      triggers_wake: false,
      never_auto_restart: true,
    };
  }

  const hasRealExec = canvas.real_execution_jobs > 0;
  const hasWaitingHuman = canvas.waiting_human_jobs > 0;
  const hasRecoveryWaiting = (canvas.recovery_waiting_jobs ?? 0) > 0;

  if (canvas.paused) {
    if (hasRealExec || hasWaitingHuman || hasRecoveryWaiting) {
      return {
        lifecycle: "pausing",
        occupies_slot: hasRealExec,
        triggers_wake: false,
        never_auto_restart: true,
      };
    }
    return {
      lifecycle: "paused",
      occupies_slot: false,
      triggers_wake: false,
      never_auto_restart: true,
    };
  }

  if (canvas.scheduled_start_at && canvas.job_count === 0) {
    const scheduledMs = Date.parse(canvas.scheduled_start_at);
    if (Number.isFinite(scheduledMs) && scheduledMs > nowMs) {
      return {
        lifecycle: "scheduled",
        occupies_slot: false,
        triggers_wake: false,
        never_auto_restart: true,
      };
    }
  }

  if (canvas.root_status === "reporting" || canvas.active_report_jobs > 0) {
    return {
      lifecycle: "reporting",
      occupies_slot: true,
      triggers_wake: false,
      never_auto_restart: false,
    };
  }

  if (hasRealExec) {
    return {
      lifecycle: "running",
      occupies_slot: true,
      triggers_wake: false,
      never_auto_restart: false,
    };
  }

  if (hasWaitingHuman) {
    return {
      lifecycle: "waiting_human",
      occupies_slot: false,
      triggers_wake: true,
      never_auto_restart: false,
    };
  }

  // #1759: Single-task platform recovery handoff has status='waiting_human' with
  // 0 open human_requests. It neither occupies a concurrency slot nor asks the
  // user for a non-existent human reply; independent project work may continue.
  if (hasRecoveryWaiting) {
    return {
      lifecycle: "recovery_waiting",
      occupies_slot: false,
      triggers_wake: true,
      never_auto_restart: false,
    };
  }

  if (canvas.root_status === "succeeded") {
    return {
      lifecycle: "completed",
      occupies_slot: false,
      triggers_wake: true,
      never_auto_restart: false,
    };
  }

  if (canvas.root_status === "analysis_complete") {
    return {
      lifecycle: "analysis_complete",
      occupies_slot: false,
      triggers_wake: true,
      never_auto_restart: false,
    };
  }

  if (
    canvas.root_status === "report_failed"
    || (canvas.last_job_status && FAILED_JOB_STATUSES.has(canvas.last_job_status))
  ) {
    return {
      lifecycle: "failed",
      occupies_slot: false,
      triggers_wake: true,
      never_auto_restart: false,
    };
  }

  return {
    lifecycle: "idle",
    occupies_slot: false,
    triggers_wake: true,
    never_auto_restart: false,
  };
}

export function clampMaxDispatchPerWake(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_DISPATCH_PER_WAKE;
  }
  const intVal = Math.trunc(value);
  return Math.max(MIN_MAX_DISPATCH_PER_WAKE, Math.min(MAX_MAX_DISPATCH_PER_WAKE, intVal));
}

export function computeProjectSlotBreakdown(
  projectLimit: number | null | undefined,
  canvases: readonly CanvasSlotInput[],
  nowMs = Date.now(),
): {
  slots: ProjectSlotBreakdown;
  classified: Array<{ canvas: CanvasSlotInput; classification: CanvasAutopilotClassification }>;
} {
  const effectiveLimit = typeof projectLimit === "number" && Number.isFinite(projectLimit) && projectLimit > 0
    ? Math.trunc(projectLimit)
    : DEFAULT_UNBOUNDED_PROJECT_SLOTS;

  let occupiedSlots = 0;
  let runningCount = 0;
  let waitingHumanCount = 0;
  let idleCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let pausedCount = 0;
  let scheduledCount = 0;

  const classified = canvases.map((canvas) => {
    const classification = classifyCanvasAutopilotSlot(canvas, nowMs);
    if (classification.occupies_slot) occupiedSlots += 1;
    switch (classification.lifecycle) {
      case "running":
      case "reporting":
        runningCount += 1;
        break;
      case "waiting_human":
        waitingHumanCount += 1;
        break;
      case "recovery_waiting":
        // Single-task platform recovery handoff: excluded from human-wait UI
        // prompts and does not occupy a concurrency slot.
        break;
      case "idle":
        idleCount += 1;
        break;
      case "completed":
      case "analysis_complete":
        completedCount += 1;
        break;
      case "failed":
        failedCount += 1;
        break;
      case "paused":
      case "pausing":
        pausedCount += 1;
        break;
      case "scheduled":
        scheduledCount += 1;
        break;
      case "archived":
        break;
    }
    return { canvas, classification };
  });

  const freeSlots = Math.max(0, effectiveLimit - occupiedSlots);
  return {
    slots: {
      project_limit: effectiveLimit,
      occupied_slots: occupiedSlots,
      free_slots: freeSlots,
      running_count: runningCount,
      waiting_human_count: waitingHumanCount,
      idle_count: idleCount,
      completed_count: completedCount,
      failed_count: failedCount,
      paused_count: pausedCount,
      scheduled_count: scheduledCount,
    },
    classified,
  };
}

export function computeAllowedDispatchCount(input: {
  freeSlots: number;
  maxDispatchPerWake: number | null | undefined;
  kernelHardCap?: number;
}): number {
  const free = Math.max(0, Math.trunc(input.freeSlots));
  const perWake = clampMaxDispatchPerWake(input.maxDispatchPerWake);
  const hardCap = Math.max(1, Math.trunc(input.kernelHardCap ?? MAX_MAX_DISPATCH_PER_WAKE));
  return Math.max(0, Math.min(free, perWake, hardCap));
}

export interface ProjectStateFingerprintInput {
  goalRoundId: string;
  goalRevision: number;
  maxDispatchPerWake: number;
  canvases: ReadonlyArray<{
    id: string;
    lifecycle: CanvasAutopilotLifecycle;
    root_status: string | null;
    updated_at: string;
  }>;
  waitingHumanJobIds: readonly string[];
  latestHumanReplyAt: string | null;
  latestGoalMessageId?: string | null;
  latestGoalMessageAt?: string | null;
  latestAssetVersionAt: string | null;
  platformBlockerCode: string | null;
}

export function computeProjectStateFingerprint(input: ProjectStateFingerprintInput): string {
  const canonical = {
    goal_round_id: input.goalRoundId,
    goal_revision: input.goalRevision,
    max_dispatch_per_wake: clampMaxDispatchPerWake(input.maxDispatchPerWake),
    canvases: [...input.canvases]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((c) => `${c.id}:${c.lifecycle}:${c.root_status ?? ""}:${c.updated_at}`),
    waiting_human_job_ids: [...input.waitingHumanJobIds].sort(),
    latest_human_reply_at: input.latestHumanReplyAt ?? null,
    latest_goal_message_id: input.latestGoalMessageId ?? null,
    latest_goal_message_at: input.latestGoalMessageAt ?? null,
    latest_asset_version_at: input.latestAssetVersionAt ?? null,
    platform_blocker_code: input.platformBlockerCode ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

import {
  evaluateConsecutiveSameErrorCircuit,
  type GoalDispatcherCircuitDecisionSample,
} from "./circuit-breaker.js";

export type AutopilotGateDecision =
  | { action: "skip"; reason: "project_inactive" | "no_round" | "round_not_active" | "autopilot_paused" | "in_flight_decision" | "no_free_slots" | "sleep_fingerprint_unchanged" | "cooldown" }
  | { action: "suspend_platform"; cause_code: string; detail: string }
  | { action: "trip_error_circuit"; error_code: string; consecutive_failures: number; detail: string }
  | { action: "halt_no_progress"; consecutive_no_progress: number }
  | { action: "spawn_dispatcher"; allowed_dispatch_count: number };

const BYPASS_COOLDOWN_AND_SLEEP_SIGNALS = new Set<AutodispatchTriggerSignal>([
  "goal_updated",
  "goal_round_started",
  "human_replied",
  "manual_recheck",
]);

export function evaluateAutopilotGate(input: {
  projectActive: boolean;
  round: {
    id?: string;
    revision?: number;
    status: GoalRoundStatus;
    autopilot_enabled: boolean;
    max_dispatch_per_wake: number;
    sleep_state_fingerprint: string | null;
    consecutive_no_progress: number;
  } | null;
  platformBlocker: { active: boolean; cause_code: string | null; detail: string | null };
  inFlightDecisionJobId: string | null;
  freeSlots: number;
  stateFingerprint: string;
  triggerSignal: AutodispatchTriggerSignal;
  hasSelfHealCandidate?: boolean;
  lastDecisionAtMs: number | null;
  recentDecisions?: readonly GoalDispatcherCircuitDecisionSample[];
  nowMs?: number;
  cooldownMs?: number;
}): AutopilotGateDecision {
  if (!input.projectActive) return { action: "skip", reason: "project_inactive" };
  if (!input.round) return { action: "skip", reason: "no_round" };
  if (input.round.status !== "active") return { action: "skip", reason: "round_not_active" };
  if (!input.round.autopilot_enabled) return { action: "skip", reason: "autopilot_paused" };

  if (input.platformBlocker.active) {
    return {
      action: "suspend_platform",
      cause_code: input.platformBlocker.cause_code ?? "platform_blocked",
      detail: input.platformBlocker.detail ?? "平台处于阻塞或维护状态，已熔断目标驱动。",
    };
  }

  if (input.recentDecisions && input.recentDecisions.length > 0) {
    const circuit = evaluateConsecutiveSameErrorCircuit(input.recentDecisions, {
      goalRoundId: input.round.id ?? null,
      goalRevision: typeof input.round.revision === "number" ? input.round.revision : null,
    });
    if (circuit.tripped && circuit.errorCode && circuit.detail) {
      return {
        action: "trip_error_circuit",
        error_code: circuit.errorCode,
        consecutive_failures: circuit.consecutiveFailures,
        detail: circuit.detail,
      };
    }
  }

  if (input.round.consecutive_no_progress >= MAX_CONSECUTIVE_NO_PROGRESS) {
    return {
      action: "halt_no_progress",
      consecutive_no_progress: input.round.consecutive_no_progress,
    };
  }

  if (input.inFlightDecisionJobId) {
    return { action: "skip", reason: "in_flight_decision" };
  }

  const allowedDispatchCount = computeAllowedDispatchCount({
    freeSlots: input.freeSlots,
    maxDispatchPerWake: input.round.max_dispatch_per_wake,
  });
  if (allowedDispatchCount <= 0) {
    return { action: "skip", reason: "no_free_slots" };
  }

  const forceWake = BYPASS_COOLDOWN_AND_SLEEP_SIGNALS.has(input.triggerSignal)
    || (input.triggerSignal === "task_blocked" && input.hasSelfHealCandidate === true);
  if (!forceWake && input.round.sleep_state_fingerprint && input.round.sleep_state_fingerprint === input.stateFingerprint) {
    return { action: "skip", reason: "sleep_fingerprint_unchanged" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const cooldownMs = input.cooldownMs ?? DEFAULT_WAKE_COOLDOWN_MS;
  if (!forceWake && input.lastDecisionAtMs !== null && nowMs - input.lastDecisionAtMs < cooldownMs) {
    return { action: "skip", reason: "cooldown" };
  }

  return { action: "spawn_dispatcher", allowed_dispatch_count: allowedDispatchCount };
}

export function normalizeTaskTitleForDedupe(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[\s\-_/:：，,。.;；()（）[\]【】]+/gu, " ")
    .trim();
}

export function detectDuplicateProposedTasks(
  proposedTitles: readonly string[],
  existingActiveTitles: readonly string[],
): { duplicateIndex: number; title: string; conflict: "within_batch" | "existing_active_task" } | null {
  const existingSet = new Set(existingActiveTitles.map(normalizeTaskTitleForDedupe).filter(Boolean));
  const seenBatch = new Set<string>();
  for (let i = 0; i < proposedTitles.length; i += 1) {
    const raw = proposedTitles[i] ?? "";
    const norm = normalizeTaskTitleForDedupe(raw);
    if (!norm) continue;
    if (seenBatch.has(norm)) {
      return { duplicateIndex: i, title: raw, conflict: "within_batch" };
    }
    if (existingSet.has(norm)) {
      return { duplicateIndex: i, title: raw, conflict: "existing_active_task" };
    }
    seenBatch.add(norm);
  }
  return null;
}

export function isSleepProposalStale(input: {
  observedFingerprint: string | null | undefined;
  liveFingerprint: string | null | undefined;
}): boolean {
  if (!input.observedFingerprint || !input.liveFingerprint) return false;
  return input.observedFingerprint !== input.liveFingerprint;
}

export function deriveProjectGoalUiMode(input: {
  currentRound: {
    status: GoalRoundStatus;
    autopilot_enabled: boolean;
    sleep_reason_code: GoalSleepReasonCode | null;
  } | null;
  platformBlockerActive: boolean;
  waitingHumanCount: number;
  runningCount: number;
}): ProjectGoalUiMode {
  if (!input.currentRound) return "unset";
  if (input.currentRound.status === "achieved") return "achieved";
  if (input.platformBlockerActive || input.currentRound.sleep_reason_code === "platform_blocked") {
    return "platform_blocked";
  }
  if (input.currentRound.status === "paused" || !input.currentRound.autopilot_enabled) {
    return "paused";
  }
  if (
    input.currentRound.sleep_reason_code === "waiting_human"
    || input.currentRound.sleep_reason_code === "no_progress_halted"
    || input.currentRound.sleep_reason_code === "insufficient_inputs"
    || (input.waitingHumanCount > 0 && input.runningCount === 0)
  ) {
    return "waiting_human";
  }
  return "active";
}

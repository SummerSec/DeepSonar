export { registerProjectGoalAutopilotRoutes } from "./routes.js";
export { PROJECT_GOAL_AUTOPILOT_OPERATIONS } from "./openapi.js";
export {
  DEFAULT_SWEEP_PAGE_SIZE,
  selectSweepBatch,
  startProjectGoalAutopilotWorker,
  sweepActiveProjectGoalAutopilot,
  type GoalAutopilotSweepCursor,
  type SweepBatchItem,
} from "./worker.js";
export {
  evaluateProjectGoalAutopilot,
  evaluateWaitingHumanSelfHealEligibility,
  onGoalDispatcherJobTerminal,
  type EvaluateAutopilotResult,
  type WaitingHumanSelfHealEligibility,
  type WaitingHumanSelfHealIneligibleReason,
} from "./evaluator.js";
export {
  executeAgentProposeNextTasks,
  executeAgentSupersedeBlockedTask,
  executeAgentEnterIdleSleep,
} from "./runtime-bridge.js";
export {
  GOAL_AUTOPILOT_NOTIFY_CHANNEL,
  GoalAutopilotConflictError,
  notifyProjectGoalAutopilot,
  notifyProjectGoalAutopilotInTx,
  notifyAllActiveAutopilotProjects,
  readProjectGoalAutopilotView,
  readProjectAutopilotSnapshot,
  serializeDecision,
  serializeGoalMessage,
  serializeInFlightDecisionJob,
  serializeRecentDecisionJob,
  upsertProjectGoal,
  startNextGoalRound,
  updateProjectGoalState,
  createProjectGoalMessage,
  type WaitingHumanTaskDetail,
} from "./store.js";
export {
  GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD,
  GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE,
  GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE,
  normalizeGoalDispatcherErrorCode,
  isAutoRecoverableGoalDispatcherError,
  evaluateConsecutiveSameErrorCircuit,
  type GoalDispatcherCircuitDecisionSample,
  type GoalDispatcherCircuitEvaluation,
} from "./circuit-breaker.js";
export {
  MAX_CONSECUTIVE_NO_PROGRESS,
  DEFAULT_WAKE_COOLDOWN_MS,
  classifyCanvasAutopilotSlot,
  clampMaxConcurrentTasks,
  computeProjectSlotBreakdown,
  computeAllowedDispatchCount,
  computeProjectStateFingerprint,
  isSleepProposalStale,
  evaluateAutopilotGate,
  normalizeTaskTitleForDedupe,
  detectDuplicateProposedTasks,
  deriveProjectGoalUiMode,
  type CanvasAutopilotLifecycle,
  type CanvasSlotInput,
  type CanvasAutopilotClassification,
  type AutopilotGateDecision,
} from "./slot-model.js";

export { registerProjectGoalAutopilotRoutes } from "./routes.js";
export { PROJECT_GOAL_AUTOPILOT_OPERATIONS } from "./openapi.js";
export {
  startProjectGoalAutopilotWorker,
  sweepActiveProjectGoalAutopilot,
} from "./worker.js";
export {
  evaluateProjectGoalAutopilot,
  onGoalDispatcherJobTerminal,
  type EvaluateAutopilotResult,
} from "./evaluator.js";
export {
  executeAgentProposeNextTasks,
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
  upsertProjectGoal,
  startNextGoalRound,
  updateProjectGoalState,
} from "./store.js";
export {
  MAX_CONSECUTIVE_NO_PROGRESS,
  DEFAULT_WAKE_COOLDOWN_MS,
  classifyCanvasAutopilotSlot,
  clampMaxDispatchPerWake,
  computeProjectSlotBreakdown,
  computeAllowedDispatchCount,
  computeProjectStateFingerprint,
  evaluateAutopilotGate,
  normalizeTaskTitleForDedupe,
  detectDuplicateProposedTasks,
  deriveProjectGoalUiMode,
  type CanvasAutopilotLifecycle,
  type CanvasSlotInput,
  type CanvasAutopilotClassification,
  type AutopilotGateDecision,
} from "./slot-model.js";

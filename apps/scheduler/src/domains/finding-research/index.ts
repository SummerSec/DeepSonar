export {
  extractUpstreamAnchors,
  hasConflictingUpstreamAnchors,
  matchUpstreamAnchors,
  stripLocationDecorations,
  type UpstreamAnchor,
  type UpstreamAnchorKind,
} from "./anchors.js";
export {
  FINDING_RESEARCH_ANCHOR_MATCH_SCORE,
  FINDING_RESEARCH_BATCH_LIMIT,
  FINDING_RESEARCH_MODEL,
  FINDING_RESEARCH_PROMPT_REVISION,
  FINDING_RESEARCH_SUMMARY_LEAD_CHARS,
  FindingResearchJudgeError,
  ResearchAnchorIndex,
  clusterCandidates,
  heuristicCompare,
  locationParts,
  matchFindingAgainstCanonicals,
  precomputeResearchFeatures,
  rankCanonicalSet,
  reclusterAllCandidates,
  runResearchPipeline,
  semanticSimilarity,
  type PrecomputedResearchFeatures,
  type ReclusterAllResult,
  type ResearchCandidate,
  type SemanticJudge,
} from "./policy.js";
export {
  projectFindingResearch,
  runFindingResearch,
  runFindingResearchBestEffort,
  type FindingResearchRunResult,
} from "./application.js";
export {
  buildReclusterPlan,
  reclusterProjectFindings,
  type ExistingResearchRow,
  type ReclusterChangeView,
  type ReclusterClusterMemberView,
  type ReclusterClusterView,
  type ReclusterConflictDimension,
  type ReclusterConflictView,
  type ReclusterFindingRecord,
  type ReclusterProjectOptions,
  type ReclusterReport,
} from "./recluster.js";
export {
  EMIT_FINDING_DUPLICATE_CANDIDATES_LIMIT,
  PROJECT_FINDING_LOOKUP_SCAN_LIMIT,
  filterAndRankProjectFindings,
  projectProjectFindingDetail,
  queryProjectFindingDetailForAgent,
  queryProjectFindingsForAgent,
  readEmitFindingDuplicateReceipt,
  selectDuplicateCandidatesForFinding,
  stripFindingDetailSecrets,
  type EmitFindingDuplicateReceipt,
  type ProjectFindingDetailItem,
  type ProjectFindingLookupRecord,
  type ProjectFindingSummaryItem,
} from "./lookup.js";
export { registerFindingResearchRoutes } from "./routes.js";


// Bounded counter-evidence / hypothesis revision (#579) — Verify stays Fact-only.
export {
  RESEARCH_HYPOTHESIS_STRATEGY_ID, RESEARCH_HYPOTHESIS_STRATEGY_VERSION, researchInputFingerprint, argumentsByKind, evaluateResearchStance, deriveHypothesisAfterRefute, projectResearchDecisionToHub, frozenResearchHypothesisMeta
} from "../../research-hypothesis-loop.js";
export type {
  ResearchCitation, ResearchArgumentKind, ResearchArgument, HypothesisStatus, ResearchHypothesis, ResearchNextAction, ResearchStanceDecision
} from "../../research-hypothesis-loop.js";

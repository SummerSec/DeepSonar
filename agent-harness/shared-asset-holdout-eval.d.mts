export const SYNTHETIC_DISCLAIMER: string;

export const PROPOSAL_QUALITY_THRESHOLDS: Readonly<{
  baselineDate: string;
  minDeterministicPrecision: number;
  minClearSampleRecall: number;
  minTop5RelevantHitRate: number;
  maxRequiredMissingOrMisrouted: number;
}>;

export interface SyntheticEvalSample {
  id: string;
  split: "calibration" | "holdout";
  project: string;
  productFamily: string;
  bytes: Buffer;
  expected: {
    domains: readonly string[] | null;
    kinds: readonly string[] | null;
    platforms: readonly string[] | null;
  };
}

export interface EvaluatedAssetPrediction {
  effective: {
    domains: readonly string[];
    kinds: readonly string[];
    platforms: readonly string[];
  };
  suggestions: {
    domains: readonly string[];
    kinds: readonly string[];
    platforms: readonly string[];
  };
}

export interface FacetValueScore {
  value: string;
  knownSamples: number;
  positiveSamples: number;
  tp: number;
  fp: number;
  fn: number;
  abstainOnPositive: number;
  precision: number | null;
  recall: number | null;
  abstainRate: number | null;
}

export interface HoldoutEvaluationReport {
  schema: "deepsonar.shared-asset-holdout-eval/v1";
  dataset_kind: "synthetic_fixture_only" | "independent_human_annotated";
  synthetic_only: boolean;
  is_independent_human_annotation: boolean;
  effective_rule_mode: "suggestion_only";
  deterministic_promotion_allowed: boolean;
  release_gate_verdict:
    | "blocked_missing_human_holdout"
    | "blocked_deterministic_leak_detected"
    | "blocked_threshold_not_met"
    | "eligible_for_human_review";
  disclaimer: string;
  frozen_dataset_sha256: string;
  split_counts: {
    calibration: number;
    holdout: number;
  };
  deterministic_layer_leaks: string[];
  suggestion_scores: {
    domains: FacetValueScore[];
    kinds: FacetValueScore[];
    platforms: FacetValueScore[];
  };
  deterministic_scores: {
    domains: FacetValueScore[];
    kinds: FacetValueScore[];
    platforms: FacetValueScore[];
  };
  thresholds: typeof PROPOSAL_QUALITY_THRESHOLDS;
}

export function assertIsolatedHoldoutSplit(samples: readonly SyntheticEvalSample[]): {
  frozenSha256: string;
  calibrationCount: number;
  holdoutCount: number;
};

export function buildSyntheticHoldoutFixtures(): SyntheticEvalSample[];

export function evaluateSyntheticHoldout(input: {
  samples: readonly SyntheticEvalSample[];
  predict: (bytes: Buffer) => Promise<EvaluatedAssetPrediction> | EvaluatedAssetPrediction;
  isIndependentHumanAnnotation?: boolean;
}): Promise<HoldoutEvaluationReport>;

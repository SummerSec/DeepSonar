export interface BenchmarkAssetSpec {
  id: string;
  relativePath: string;
  byteLength: number;
  seedText: string;
  domains: readonly string[];
  kinds: readonly string[];
}

export interface BenchmarkScenarioSpec {
  name: string;
  description: string;
  candidateIds: readonly string[];
  requiredIds: readonly string[];
  onDemandRequestIds: readonly string[];
  duplicateRequestIds?: readonly string[];
}

export interface StrategyByteMetrics {
  volumeCreated: boolean;
  initialFilesDelivered: number;
  initialBytesCopied: number;
  onDemandFilesDelivered: number;
  onDemandBytesCopied: number;
  duplicateRequestIncrementalBytes: number;
  totalFilesDelivered: number;
  totalBytesCopied: number;
  requiredFilesMatched: number;
  requiredFilesExpected: number;
  unusedCandidateBytesExposed: number;
  stagingResidualFiles: number;
}

export interface ScenarioBenchmarkComparison {
  name: string;
  description: string;
  candidateCount: number;
  candidateTotalBytes: number;
  v089Baseline: StrategyByteMetrics;
  phaseCOnDemand: StrategyByteMetrics;
  initialBytesDelta: number;
  totalBytesDelta: number;
}

export interface DeliveryByteBenchmarkReport {
  schema: "deepsonar.shared-asset-delivery-benchmark/v1";
  evidence_scope: "synthetic_local_fs_benchmark";
  production_saving_ratio_claimed: false;
  disclaimer: string;
  generated_at: string;
  scenarios: ScenarioBenchmarkComparison[];
}

export const DEFAULT_BENCHMARK_ASSETS: readonly BenchmarkAssetSpec[];
export const DEFAULT_BENCHMARK_SCENARIOS: readonly BenchmarkScenarioSpec[];

export function runDeliveryByteBenchmark(options?: {
  assets?: readonly BenchmarkAssetSpec[];
  scenarios?: readonly BenchmarkScenarioSpec[];
}): Promise<DeliveryByteBenchmarkReport>;

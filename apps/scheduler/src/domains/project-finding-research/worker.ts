import { processFeatureBatch } from './store.js';
import { processCandidateBatch } from './candidate-store.js';
import { processStrongRelationBatch } from './relation-store.js';
import { warnSwallowedError } from '../../safe-error-log.js';

export const FINDING_FEATURE_WORKER_IDLE_DELAY_MS = 2000;

export interface FindingFeatureWorkerOptions {
  processFeatureBatch?: (enabled: () => boolean) => Promise<number>;
  processCandidateBatch?: (enabled: () => boolean) => Promise<number>;
  processStrongRelationBatch?: (enabled: () => boolean) => Promise<number>;
  idleDelayMs?: number;
}

/** Registered with the existing Scheduler maintenance gate; no model or external effects. */
export function startFindingFeatureWorker(options?: FindingFeatureWorkerOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let immediate: ReturnType<typeof setImmediate> | undefined;
  const runFeatures = options?.processFeatureBatch ?? ((enabled) => processFeatureBatch(undefined, enabled));
  const runCandidates = options?.processCandidateBatch ?? ((enabled) => processCandidateBatch(undefined, enabled));
  const runRelations = options?.processStrongRelationBatch ?? ((enabled) => processStrongRelationBatch(undefined, enabled));
  const idleDelayMs = options?.idleDelayMs ?? FINDING_FEATURE_WORKER_IDLE_DELAY_MS;
  const isEnabled = () => !stopped;

  const tick = async () => {
    if (stopped) return;
    let processed = 0;
    try {
      const count = await runFeatures(isEnabled);
      if (count > 0) processed += count;
    }
    catch (err) {
      // DB unavailability leaves checkpoint intact; retry after bounded delay.
      warnSwallowedError("finding-research-worker", "process_feature_batch", err);
    }
    if (!stopped) {
      try {
        const count = await runCandidates(isEnabled);
        if (count > 0) processed += count;
      }
      catch (err) {
        // Independent durable queue: feature failures do not prevent candidate work.
        warnSwallowedError("finding-research-worker", "process_candidate_batch", err);
      }
    }
    if (!stopped) {
      try {
        const count = await runRelations(isEnabled);
        if (count > 0) processed += count;
      }
      catch (err) {
        // Strong relations have an independent durable queue and quality gate.
        warnSwallowedError("finding-research-worker", "process_strong_relation_batch", err);
      }
    }
    if (stopped) return;
    // 有积压产出时立即让出事件循环连续 drain，仅空闲时回退 2s 退避。
    if (processed > 0) {
      immediate = setImmediate(() => {
        immediate = undefined;
        void tick();
      });
    } else {
      timer = setTimeout(() => {
        timer = undefined;
        void tick();
      }, idleDelayMs);
    }
  };
  void tick();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (immediate !== undefined) clearImmediate(immediate);
  };
}

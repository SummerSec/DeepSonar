import { sql } from '../../db.js';
import { maintenanceIdentityMatches, type PlatformUpgradeState } from '../../platform-maintenance.js';
import { processFeatureBatch } from './store.js';
import { CANDIDATE_PROJECT_SCAN_SIZE } from './candidate-source.js';
import { processCandidateBatch, pruneInactiveCandidateBatch } from './candidate-store.js';
import { processStrongRelationBatch, pruneInactiveRelationBatch } from './relation-store.js';
import { warnSwallowedError } from '../../safe-error-log.js';

export const FINDING_FEATURE_WORKER_IDLE_DELAY_MS = 2000;

export interface FindingFeatureWorkerOptions {
  processFeatureBatch?: (enabled: () => boolean) => Promise<number>;
  processCandidateBatch?: (enabled: () => boolean) => Promise<number>;
  processStrongRelationBatch?: (enabled: () => boolean) => Promise<number>;
  idleDelayMs?: number;
}

// 主键以 (project_id, generation) 开头。分段探测避免空闲时扫完整个活动代。
function hasInactiveRows(table: string, work: 'c' | 'r') {
  const low = sql`least(${sql(work)}.generation, ${sql(work)}.active_generation)`;
  const high = sql`greatest(${sql(work)}.generation, ${sql(work)}.active_generation)`;
  return sql`EXISTS (
    SELECT FROM ${sql(table)} WHERE project_id = p.id AND generation < ${low}
    UNION ALL SELECT FROM ${sql(table)} WHERE project_id = p.id AND generation > ${high}
    UNION ALL SELECT FROM ${sql(table)} WHERE project_id = p.id AND generation > ${low} AND generation < ${high}
  )`;
}

async function pruneProject(id: string, prune: typeof pruneInactiveCandidateBatch, enabled: () => boolean) {
  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '3000ms'`;
      await tx`SET LOCAL lock_timeout = '100ms'`;
      const [state] = await tx<PlatformUpgradeState[]>`SELECT phase, generation, runtime_role, target_version,
        CURRENT_USER AS current_role FROM platform_upgrade_state WHERE id = 'global' FOR SHARE`;
      if (!enabled() || state?.phase !== 'active' || !maintenanceIdentityMatches(state, {
        generation: process.env.DEEPSONAR_UPGRADE_GENERATION ?? '', version: process.env.DEEPSONAR_VERSION ?? '',
      })) return;
      // 探测结果只用于调度。删除前必须在 work 行锁下重读两个受保护的代。
      await prune(id, tx);
      if (!enabled()) throw new Error('maintenance_stopped');
    });
  } catch (error) {
    if (enabled()) warnSwallowedError('finding-research-worker', prune.name, error, { project_id: id });
  }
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
  // 独立轮转，发布事务不等清理；重启后从头扫描也不会漏掉积压的旧代。
  let pruneCursor: string | null = null;
  const prune = async () => {
    try {
      const projects = await sql<{ id: string; candidates: boolean; relations: boolean }[]>`
        WITH page AS MATERIALIZED (SELECT id FROM projects
          ${pruneCursor ? sql`WHERE id > ${pruneCursor}::uuid` : sql``}
          ORDER BY id LIMIT ${CANDIDATE_PROJECT_SCAN_SIZE})
        SELECT p.id,
          ${hasInactiveRows('project_finding_candidate_edges', 'c')} OR
          ${hasInactiveRows('project_finding_candidate_sources', 'c')} AS candidates,
          ${hasInactiveRows('project_finding_relations', 'r')} OR
          ${hasInactiveRows('project_finding_relation_sources', 'r')} AS relations
        FROM page p LEFT JOIN project_finding_candidate_work c ON c.project_id = p.id
        LEFT JOIN project_finding_relation_work r ON r.project_id = p.id ORDER BY p.id`;
      for (const { id, candidates, relations } of projects) {
        if (stopped) return;
        if (candidates) await pruneProject(id, pruneInactiveCandidateBatch, isEnabled);
        if (relations && !stopped) await pruneProject(id, pruneInactiveRelationBatch, isEnabled);
      }
      pruneCursor = projects.length === CANDIDATE_PROJECT_SCAN_SIZE ? projects.at(-1)?.id ?? null : null;
    } catch (error) {
      warnSwallowedError('finding-research-worker', 'scan_inactive_generations', error);
    }
    if (!stopped) pruneTimer = setTimeout(prune, idleDelayMs);
  };
  let pruneTimer = setTimeout(prune, idleDelayMs);
  void tick();
  return () => {
    stopped = true;
    clearTimeout(pruneTimer);
    if (timer !== undefined) clearTimeout(timer);
    if (immediate !== undefined) clearImmediate(immediate);
  };
}

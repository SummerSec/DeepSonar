/**
 * Verify 主路径的 Vulnology 事务外预评估与观察期提交后异步补齐编排（#1809）。
 * - 事务外只读预评估在 `sql.begin` 前完成平台权威摘要查询与 Lean 4 IPC；
 * - 事务内仅同步复用匹配的预评估快照；观察模式未命中时绝不持行锁阻塞外部子进程，
 *   也绝不在事务内部直接 `setTimeout`，而是登记到 `withPrecomputedVulnologyScope` 中，
 *   仅在外层事务提交成功后才触发异步观察，并在回写前于行锁内重新核对 `subjectRevision` 与 `evidenceSignature`。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "./config.js";
import { sql } from "./db.js";
import { collectEvidenceSnapshot, evaluateFindingFactGate } from "./verify.js";
import { evidenceSignature, type EvidenceSnapshot } from "./verify-evidence-state.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import {
  applyPrecomputedVulnologyAuditToConfirm,
  applyVulnologyGateToConfirm,
  createAuthoritativeVulnologyDigestResolver,
  preEvaluateVulnologyOutsideTx,
  resolveVulnologyEnforceMode,
  type VulnologyGateAudit,
} from "./vulnology-gate.js";

type Tx = Parameters<typeof collectEvidenceSnapshot>[0];

export type PrecomputedVulnologySnapshot = {
  findingId: string;
  evidenceSignature: string;
  subjectRevision: string | null;
  audit: VulnologyGateAudit;
};

export type PendingObservationTarget = {
  findingId: string;
  evidenceSignature: string;
  subjectRevision: string | null;
};

type VulnologyTxScope = {
  precomputed: PrecomputedVulnologySnapshot | null;
  deferredObservations: PendingObservationTarget[];
  onFlush?: (target: PendingObservationTarget) => void;
};

const precomputedVulnologyScope = new AsyncLocalStorage<VulnologyTxScope>();

/**
 * 包装事务执行边界：向事务内传递预评估快照，并收集观察期延迟补跑目标；
 * 仅当 `fn()` 成功返回（即外层事务已提交）时才触发提交后异步观察，回滚或抛错绝不调度。
 */
export async function withPrecomputedVulnologyScope<T>(
  snapshot: PrecomputedVulnologySnapshot | null,
  fn: () => Promise<T>,
  onFlush?: (target: PendingObservationTarget) => void,
): Promise<T> {
  const scope: VulnologyTxScope = {
    precomputed: snapshot,
    deferredObservations: [],
    onFlush,
  };
  const result = await precomputedVulnologyScope.run(scope, fn);
  const flush = scope.onFlush ?? schedulePostCommitVulnologyObservation;
  for (const target of scope.deferredObservations) {
    flush(target);
  }
  return result;
}

/** 在当前已激活的事务提交作用域中登记提交后观察目标（不直接启动定时器）。 */
export function enqueuePostCommitVulnologyObservation(target: PendingObservationTarget): boolean {
  const scope = precomputedVulnologyScope.getStore();
  if (!scope || !target.findingId) return false;
  if (scope.deferredObservations.some((item) => item.findingId === target.findingId)) return true;
  scope.deferredObservations.push(target);
  return true;
}

/** 仅在同一非空 subjectRevision 匹配时保留既有管理员复核备注，绝不继承旧修订版备注或清除 blocking。 */
export function mergeObservationOverrideForSameRevision(
  audit: VulnologyGateAudit,
  prevOverride: unknown,
  snapshotSubjectRevision: string | null,
): VulnologyGateAudit {
  if (audit.override || !snapshotSubjectRevision || !prevOverride || typeof prevOverride !== "object" || Array.isArray(prevOverride)) {
    return audit;
  }
  const rec = prevOverride as Record<string, unknown>;
  const overrideRev = typeof rec.subject_revision === "string" ? rec.subject_revision.trim() : "";
  if (!overrideRev || overrideRev !== snapshotSubjectRevision) return audit;
  if (typeof rec.actor_id !== "string" || typeof rec.reason !== "string" || typeof rec.overridden_at !== "string") {
    return audit;
  }
  return {
    ...audit,
    override: {
      actor_id: rec.actor_id,
      actor_type: typeof rec.actor_type === "string" && rec.actor_type.trim() ? rec.actor_type.trim() : "user",
      reason: rec.reason,
      overridden_at: rec.overridden_at,
      subject_revision: overrideRev,
      prior_status: (typeof rec.prior_status === "string" && rec.prior_status.trim()
        ? rec.prior_status.trim()
        : null) as VulnologyGateAudit["status"] | null,
    },
  };
}

/** 事务外只读预评估 Vulnology 形式化门禁（必须在 `sql.begin` 之前调用）。 */
export async function precomputeVulnologyAuditOutsideTx(
  db: typeof sql,
  findingId: string,
  opts: {
    proposedVerdict?: string | null;
    requireProposedConfirmed?: boolean;
  } = {},
): Promise<PrecomputedVulnologySnapshot | null> {
  if (!config.vulnology.enabled) return null;
  if (opts.requireProposedConfirmed && String(opts.proposedVerdict ?? "").toLowerCase() !== "confirmed") {
    return null;
  }
  const [finding] = await db`SELECT * FROM findings WHERE id = ${findingId}`;
  if (!finding) return null;
  const originJobId = (finding.job_id as string) ?? null;
  const evidence = await collectEvidenceSnapshot(db as unknown as Tx, findingId, originJobId);
  const { gate, subjectRevision, strategy } = evaluateFindingFactGate(
    finding as Record<string, unknown>,
    evidence,
    originJobId,
  );
  if (!strategy.ok) return null;
  const rows = [
    ...(Array.isArray(evidence.facts) ? (evidence.facts as Record<string, unknown>[]) : []),
    ...evidence.review,
    ...evidence.test,
  ];
  const audit = await preEvaluateVulnologyOutsideTx(db, {
    projectId: String(finding.project_id ?? ""),
    finding: finding as Record<string, unknown>,
    rows,
    subjectRevision,
    originJobId,
    qualifiedFactIds: gate.used_fact_ids,
  });
  return {
    findingId,
    evidenceSignature: evidenceSignature(evidence),
    subjectRevision,
    audit,
  };
}

const pendingPostCommitVulnology = new Set<string>();

/** 提交后异步补齐观察模式 Vulnology 审计，回写前在行锁内严格校验 subjectRevision 与 evidenceSignature。 */
export function schedulePostCommitVulnologyObservation(target: PendingObservationTarget): void {
  const { findingId } = target;
  if (!config.vulnology.enabled || !findingId) return;
  if (pendingPostCommitVulnology.has(findingId)) return;
  pendingPostCommitVulnology.add(findingId);
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const snapshot = await precomputeVulnologyAuditOutsideTx(sql, findingId);
        if (!snapshot || snapshot.audit.status === "disabled") return;
        if (
          snapshot.subjectRevision !== target.subjectRevision ||
          snapshot.evidenceSignature !== target.evidenceSignature
        ) {
          return;
        }
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as Tx;
          const [finding] = await tx`SELECT * FROM findings WHERE id = ${findingId} FOR UPDATE`;
          if (!finding) return;
          const originJobId = (finding.job_id as string) ?? null;
          const liveEvidence = await collectEvidenceSnapshot(tx, findingId, originJobId);
          const { subjectRevision: liveRevision } = evaluateFindingFactGate(
            finding as Record<string, unknown>,
            liveEvidence,
            originJobId,
          );
          const liveSignature = evidenceSignature(liveEvidence);
          if (liveRevision !== snapshot.subjectRevision || liveSignature !== snapshot.evidenceSignature) {
            return;
          }
          const rawJson = (finding.raw_json && typeof finding.raw_json === "object" && !Array.isArray(finding.raw_json)
            ? finding.raw_json
            : {}) as Record<string, unknown>;
          const prevState = (rawJson.verification_state && typeof rawJson.verification_state === "object" && !Array.isArray(rawJson.verification_state)
            ? rawJson.verification_state
            : {}) as Record<string, unknown>;
          const prevVuln = (prevState.vulnology && typeof prevState.vulnology === "object"
            ? prevState.vulnology
            : null) as Record<string, unknown> | null;
          const existingOverride = prevState.vulnology_override ?? prevVuln?.override ?? null;
          const mergedAudit = mergeObservationOverrideForSameRevision(
            snapshot.audit,
            existingOverride,
            snapshot.subjectRevision,
          );
          const nextState = { ...prevState, vulnology: mergedAudit };
          await tx`
            UPDATE findings
               SET raw_json = raw_json || ${tx.json({ verification_state: nextState } as never)},
                   updated_at = now()
             WHERE id = ${findingId}`;
        });
      } catch (err) {
        console.warn("[vulnology] 事务外异步补跑观察审计失败:", err instanceof Error ? err.message : String(err));
      } finally {
        pendingPostCommitVulnology.delete(findingId);
      }
    })();
  }, 0);
  timer.unref();
}

export async function applyVulnologyInVerifyTx(
  tx: Tx,
  input: {
    projectId: string;
    finding: Record<string, unknown>;
    evidence: EvidenceSnapshot;
    gate: FactFirstGateResult;
    strategy: VerificationStrategyDecision;
    subjectRevision: string | null;
    originJobId: string | null;
    precomputedVulnology?: PrecomputedVulnologySnapshot | null;
    scheduleObservationOnMiss?: boolean;
  },
): Promise<void> {
  const findingId = String(input.finding.id ?? "");
  const sig = evidenceSignature(input.evidence);
  const scope = precomputedVulnologyScope.getStore() ?? null;
  const pre = input.precomputedVulnology ?? scope?.precomputed ?? null;
  if (
    pre &&
    pre.findingId === findingId &&
    pre.evidenceSignature === sig &&
    pre.subjectRevision === input.subjectRevision
  ) {
    applyPrecomputedVulnologyAuditToConfirm(pre.audit, input.evidence, input.gate, input.strategy);
    return;
  }
  const profile = typeof input.finding.profile === "string" ? input.finding.profile : null;
  const effectiveEnforce = resolveVulnologyEnforceMode(
    profile,
    config.vulnology.enforce,
    config.vulnology.enforceProfiles,
  );
  if (!effectiveEnforce) {
    if (config.vulnology.enabled && findingId && input.scheduleObservationOnMiss) {
      enqueuePostCommitVulnologyObservation({
        findingId,
        evidenceSignature: sig,
        subjectRevision: input.subjectRevision,
      });
    }
    return;
  }
  await applyVulnologyGateToConfirm(input.finding, input.evidence, input.gate, input.strategy, {
    projectId: input.projectId,
    subjectRevision: input.subjectRevision,
    originJobId: input.originJobId,
    resolveAuthoritativeDigests: createAuthoritativeVulnologyDigestResolver(tx, input.projectId),
  });
}

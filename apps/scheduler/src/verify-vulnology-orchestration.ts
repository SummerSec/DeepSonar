/**
 * Verify 主路径的 Vulnology 事务外预评估与观察期异步补齐编排（#1809）。
 * - 事务外只读预评估在 `sql.begin` 前完成平台权威摘要查询与 Lean 4 IPC；
 * - 事务内仅同步复用匹配的预评估快照；观察模式未命中时绝不持行锁阻塞外部子进程，
 *   改为提交后异步补跑观察审计并保留人工 override 与终态 `verify_status`。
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
  type VulnologyGateAudit,
} from "./vulnology-gate.js";

type Tx = Parameters<typeof collectEvidenceSnapshot>[0];

export type PrecomputedVulnologySnapshot = {
  findingId: string;
  evidenceSignature: string;
  subjectRevision: string | null;
  audit: VulnologyGateAudit;
};

const precomputedVulnologyScope = new AsyncLocalStorage<PrecomputedVulnologySnapshot | null>();

export function withPrecomputedVulnologyScope<T>(
  snapshot: PrecomputedVulnologySnapshot | null,
  fn: () => Promise<T>,
): Promise<T> {
  return precomputedVulnologyScope.run(snapshot, fn);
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

/** 事务外异步补齐观察模式 Vulnology 审计，确保事务内永不持锁阻塞外部 Lean 4 IPC。 */
export function schedulePostCommitVulnologyObservation(findingId: string): void {
  if (!config.vulnology.enabled || !findingId) return;
  if (pendingPostCommitVulnology.has(findingId)) return;
  pendingPostCommitVulnology.add(findingId);
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const snapshot = await precomputeVulnologyAuditOutsideTx(sql, findingId);
        if (!snapshot || snapshot.audit.status === "disabled") return;
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as Tx;
          const [finding] = await tx`SELECT id, raw_json FROM findings WHERE id = ${findingId} FOR UPDATE`;
          if (!finding) return;
          const rawJson = (finding.raw_json && typeof finding.raw_json === "object" && !Array.isArray(finding.raw_json)
            ? finding.raw_json
            : {}) as Record<string, unknown>;
          const prevState = (rawJson.verification_state && typeof rawJson.verification_state === "object" && !Array.isArray(rawJson.verification_state)
            ? rawJson.verification_state
            : {}) as Record<string, unknown>;
          const prevVuln = (prevState.vulnology && typeof prevState.vulnology === "object"
            ? prevState.vulnology
            : null) as Record<string, unknown> | null;
          const mergedAudit = prevVuln?.override && !snapshot.audit.override
            ? { ...snapshot.audit, override: prevVuln.override, blocking: false }
            : snapshot.audit;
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
  const pre = input.precomputedVulnology ?? precomputedVulnologyScope.getStore() ?? null;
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
  const effectiveEnforce =
    config.vulnology.enforceProfiles.length > 0
      ? Boolean(profile && config.vulnology.enforceProfiles.includes(profile))
      : config.vulnology.enforce;
  if (!effectiveEnforce) {
    if (config.vulnology.enabled && findingId && input.scheduleObservationOnMiss) {
      schedulePostCommitVulnologyObservation(findingId);
    }
    return;
  }
  await applyVulnologyGateToConfirm(input.finding, input.evidence, input.gate, input.strategy, {
    subjectRevision: input.subjectRevision,
    originJobId: input.originJobId,
    resolveAuthoritativeDigests: createAuthoritativeVulnologyDigestResolver(tx, input.projectId),
  });
}

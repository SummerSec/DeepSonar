/**
 * Verify 多 Finding 批量并发 `waiting_evidence` 调度辅助模块（Target A-V4）。
 * - 单批硬上限 `K <= 5`（`MAX_WAITING_EVIDENCE_BATCH_SIZE = 5`），按 FIFO 顺序去重选出待补证 Finding；
 * - 严格保留独立盲审边界：每条 intent 仍由调度器强绑定单条 Finding 与单一角色（`review` 或 `test`），
 *   `review` 与 `test` 各自生成独立 `job_id` 且满足 `source_job_id !== originJobId`；
 * - 对单条 Finding 场景 100% 向后兼容原 `trigger.finding_id` / `trigger.missing_evidence` 字段结构。
 */
import { shouldEscalateUnclosedVerify, shouldWakeEvidenceHub } from "./policy.js";

/** 单次 Hub 补证唤醒最多并发携带的待证 Finding 数量硬上限。 */
export const MAX_WAITING_EVIDENCE_BATCH_SIZE = 5;

export interface WaitingEvidenceRawRow {
  id?: unknown;
  finding_id?: unknown;
  requirements_json?: unknown;
  evidence_snapshot_json?: unknown;
  origin_job_id?: unknown;
  node_id?: unknown;
}

export interface WaitingEvidenceCandidate {
  id: string;
  finding_id: string;
  origin_job_id: string | null;
  missing: string[];
  evidence_signature: string;
  hub_evidence_signature: string | null;
  gate_fingerprint: string | null;
  hub_gate_fingerprint: string | null;
  hub_wake_attempts: number;
  never_verified: boolean;
  node_id: string | null;
}

export interface WaitingEvidenceBatchEntry {
  finding_id: string;
  missing_evidence: string[];
  evidence_signature: string;
  gate_fingerprint: string | null;
  summary: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 从 FIFO 排序的 `waiting_evidence` 轮次中筛选最多 `K <= 5` 条可唤醒 Finding（按 finding_id 去重），
 * 完整复用既有 `shouldWakeEvidenceHub` 与 `shouldEscalateUnclosedVerify` 门禁。
 */
export function selectWaitingEvidenceBatch(
  rows: readonly WaitingEvidenceRawRow[],
  maxBatchSize: number = MAX_WAITING_EVIDENCE_BATCH_SIZE,
): WaitingEvidenceCandidate[] {
  const cap = Math.max(1, Math.min(Math.trunc(maxBatchSize || MAX_WAITING_EVIDENCE_BATCH_SIZE), MAX_WAITING_EVIDENCE_BATCH_SIZE));
  const selected: WaitingEvidenceCandidate[] = [];
  const seenFindingIds = new Set<string>();

  for (const row of rows) {
    const findingId = String(row.finding_id ?? "").trim();
    if (!findingId || seenFindingIds.has(findingId)) continue;

    const req = asRecord(row.requirements_json);
    const snap = asRecord(row.evidence_snapshot_json);
    const ids = (key: string) =>
      Array.isArray(snap[key])
        ? (snap[key] as Array<Record<string, unknown>>)
            .map((item) => String(item.node_id ?? ""))
            .filter(Boolean)
            .sort()
        : [];
    const missing = Array.isArray(req.missing)
      ? (req.missing as unknown[]).map(String).filter(Boolean).sort()
      : [];
    const reviewIds = ids("review");
    const testIds = ids("test");
    const never_verified = reviewIds.length === 0 && testIds.length === 0;
    const hub_wake_attempts = Math.max(0, Number(req.hub_wake_attempts ?? 0) || 0);
    const evidence_signature = JSON.stringify({ review: reviewIds, test: testIds, missing });
    const hub_evidence_signature =
      typeof req.hub_evidence_signature === "string" && req.hub_evidence_signature.length > 0
        ? req.hub_evidence_signature
        : null;
    const gate_fingerprint =
      typeof req.gate_fingerprint === "string" && req.gate_fingerprint.trim().length > 0
        ? req.gate_fingerprint
        : null;
    const hub_gate_fingerprint =
      typeof req.hub_gate_fingerprint === "string" && req.hub_gate_fingerprint.trim().length > 0
        ? req.hub_gate_fingerprint
        : null;

    const allowNeverVerifiedWake =
      never_verified && !shouldEscalateUnclosedVerify(hub_wake_attempts);
    if (
      !shouldWakeEvidenceHub(hub_evidence_signature, evidence_signature, {
        lastGateFingerprint: hub_gate_fingerprint,
        gateFingerprint: gate_fingerprint,
        neverVerified: allowNeverVerifiedWake,
      })
    ) {
      continue;
    }

    seenFindingIds.add(findingId);
    selected.push({
      id: String(row.id),
      finding_id: findingId,
      origin_job_id: row.origin_job_id ? String(row.origin_job_id) : null,
      missing,
      evidence_signature,
      hub_evidence_signature,
      gate_fingerprint,
      hub_gate_fingerprint,
      hub_wake_attempts,
      never_verified,
      node_id: row.node_id ? String(row.node_id) : null,
    });
    if (selected.length >= cap) break;
  }

  return selected;
}

/** 构造 `verify_rework` Hub 触发负载；单条保持原扁平契约，多条附带上限 5 条的 `batch_findings` / `batch_finding_ids`。 */
export function buildWaitingEvidenceBatchTrigger(
  batch: readonly WaitingEvidenceCandidate[],
): Record<string, unknown> {
  const bounded = batch.slice(0, MAX_WAITING_EVIDENCE_BATCH_SIZE);
  const primary = bounded[0];
  if (!primary) {
    return { kind: "canvas_idle" };
  }
  const base: Record<string, unknown> = {
    kind: "verify_rework",
    finding_id: primary.finding_id,
    missing_evidence: primary.missing,
    summary:
      bounded.length > 1
        ? `Verify 有 ${bounded.length} 条待证 Finding 缺少独立 review/test 证据（单批上限 ${MAX_WAITING_EVIDENCE_BATCH_SIZE} 条），请按 Finding 分别派发独立 review 与 test 补证 Job`
        : "Verify 缺少独立 review/test 证据，先派发补证工作",
    evidence_signature: primary.evidence_signature,
    gate_fingerprint: primary.gate_fingerprint,
  };
  if (bounded.length > 1) {
    const entries: WaitingEvidenceBatchEntry[] = bounded.map((item) => ({
      finding_id: item.finding_id,
      missing_evidence: item.missing,
      evidence_signature: item.evidence_signature,
      gate_fingerprint: item.gate_fingerprint,
      summary: `缺少证据：${item.missing.join(", ") || "independent_review, runtime_test"}`,
    }));
    base.batch_finding_ids = bounded.map((item) => item.finding_id);
    base.batch_findings = entries;
  }
  return base;
}

/** 提取 `verify_rework` / `verify_failed` 触发器授权的 Finding ID 集合（硬上限 K <= 5）。 */
export function allowedVerifyTriggerFindingIds(
  trigger: Record<string, unknown> | null | undefined,
): Set<string> {
  const allowed = new Set<string>();
  if (!trigger) return allowed;
  const add = (value: unknown) => {
    if (allowed.size >= MAX_WAITING_EVIDENCE_BATCH_SIZE) return;
    if (typeof value === "string" && value.trim()) {
      allowed.add(value.trim());
    }
  };
  add(trigger.finding_id);
  if (Array.isArray(trigger.batch_finding_ids)) {
    for (const id of trigger.batch_finding_ids) add(id);
  }
  if (Array.isArray(trigger.batch_findings)) {
    for (const entry of trigger.batch_findings) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        add((entry as Record<string, unknown>).finding_id);
      }
    }
  }
  return allowed;
}

/** 按指定 finding_id 从单条或批量 trigger 中解析该 Finding 精确缺失的证据清单。 */
export function resolveVerifyFollowupMissingEvidence(
  trigger: Record<string, unknown> | undefined,
  findingId: string,
): string[] {
  if (trigger && Array.isArray(trigger.batch_findings)) {
    for (const entry of trigger.batch_findings) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        if (record.finding_id === findingId && Array.isArray(record.missing_evidence)) {
          const items = record.missing_evidence.map(String).filter(Boolean);
          if (items.length > 0) return items;
        }
      }
    }
  }
  if (trigger && Array.isArray(trigger.missing_evidence)) {
    const items = trigger.missing_evidence.map(String).filter(Boolean);
    if (items.length > 0) return items;
  }
  return ["independent_review", "runtime_test"];
}

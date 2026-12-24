import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildVerificationFollowupPayload } from "../../verify.js";
import { buildHubTriggerPromptSuffix } from "../../role-prompt-prefix.js";
import {
  allowedVerifyTriggerFindingIds,
  buildWaitingEvidenceBatchTrigger,
  MAX_WAITING_EVIDENCE_BATCH_SIZE,
  resolveVerifyFollowupMissingEvidence,
  selectWaitingEvidenceBatch,
  type WaitingEvidenceRawRow,
} from "./waiting-evidence-batch.js";

function makeWaitingRow(
  idx: number,
  overrides: {
    findingId?: string;
    missing?: string[];
    hubWakeAttempts?: number;
    hubEvidenceSignature?: string | null;
    gateFingerprint?: string | null;
    hubGateFingerprint?: string | null;
    reviewNodeIds?: string[];
    testNodeIds?: string[];
  } = {},
): WaitingEvidenceRawRow {
  const findingId = overrides.findingId ?? `00000000-0000-4000-8000-00000000000${idx}`;
  const review = (overrides.reviewNodeIds ?? []).map((node_id) => ({ node_id }));
  const testNodes = (overrides.testNodeIds ?? []).map((node_id) => ({ node_id }));
  return {
    id: `round-${idx}`,
    finding_id: findingId,
    origin_job_id: `origin-job-${idx}`,
    node_id: `node-${idx}`,
    requirements_json: {
      eligibility: "waiting_evidence",
      missing: overrides.missing ?? ["independent_review", "runtime_test"],
      hub_wake_attempts: overrides.hubWakeAttempts ?? 0,
      ...(overrides.hubEvidenceSignature !== undefined
        ? { hub_evidence_signature: overrides.hubEvidenceSignature }
        : {}),
      ...(overrides.gateFingerprint !== undefined
        ? { gate_fingerprint: overrides.gateFingerprint }
        : {}),
      ...(overrides.hubGateFingerprint !== undefined
        ? { hub_gate_fingerprint: overrides.hubGateFingerprint }
        : {}),
    },
    evidence_snapshot_json: {
      review,
      test: testNodes,
    },
  };
}

test("A-V4: selectWaitingEvidenceBatch enforces FIFO order, deduplicates findings, and hard-caps batch size at K <= 5", () => {
  assert.equal(MAX_WAITING_EVIDENCE_BATCH_SIZE, 5);
  const rows: WaitingEvidenceRawRow[] = [
    makeWaitingRow(1),
    makeWaitingRow(2),
    // 同一 finding_id 的重复行必须去重
    makeWaitingRow(2, { findingId: "00000000-0000-4000-8000-000000000002" }),
    makeWaitingRow(3),
    makeWaitingRow(4),
    makeWaitingRow(5),
    makeWaitingRow(6),
    makeWaitingRow(7),
  ];
  // 即使外部要求更大批量，也必须严格钳制在 K <= 5
  const batch = selectWaitingEvidenceBatch(rows, 20);
  assert.equal(batch.length, 5);
  assert.deepEqual(
    batch.map((item) => item.finding_id),
    [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
      "00000000-0000-4000-8000-000000000005",
    ],
  );
});

test("A-V4: stalled or signature-unchanged findings do not starve wakeable rounds in the batch", () => {
  const staleSig = JSON.stringify({
    review: ["rev-1"],
    test: [],
    missing: ["runtime_test"],
  });
  const rows: WaitingEvidenceRawRow[] = [
    // 已消耗相同签名且已有 review（非 never_verified）→ 不可唤醒
    makeWaitingRow(1, {
      reviewNodeIds: ["rev-1"],
      missing: ["runtime_test"],
      hubEvidenceSignature: staleSig,
    }),
    // never_verified 但已达升级上限（hub_wake_attempts=2）→ 不可唤醒
    makeWaitingRow(2, {
      hubWakeAttempts: 2,
      hubEvidenceSignature: JSON.stringify({
        review: [],
        test: [],
        missing: ["independent_review", "runtime_test"],
      }),
    }),
    // 两条可唤醒 Finding → 正常进入批次
    makeWaitingRow(3, { missing: ["independent_review"] }),
    makeWaitingRow(4, { missing: ["runtime_test"] }),
  ];
  const batch = selectWaitingEvidenceBatch(rows);
  assert.deepEqual(
    batch.map((item) => item.finding_id),
    [
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
    ],
  );
});

test("A-V4: trigger preserves single-finding backward compatibility, caps allowed findings at 5, and isolates per-finding review/test followups", () => {
  const singleBatch = selectWaitingEvidenceBatch([makeWaitingRow(1, { missing: ["runtime_test"] })]);
  const singleTrigger = buildWaitingEvidenceBatchTrigger(singleBatch);
  assert.equal(singleTrigger.kind, "verify_rework");
  assert.equal(singleTrigger.finding_id, "00000000-0000-4000-8000-000000000001");
  assert.equal("batch_findings" in singleTrigger, false);

  const multiBatch = selectWaitingEvidenceBatch([
    makeWaitingRow(1, { missing: ["independent_review"] }),
    makeWaitingRow(2, { missing: ["runtime_test"] }),
    makeWaitingRow(3, { missing: ["independent_review", "runtime_test"] }),
  ]);
  const multiTrigger = buildWaitingEvidenceBatchTrigger(multiBatch);
  assert.equal(multiTrigger.kind, "verify_rework");
  assert.equal(multiTrigger.finding_id, "00000000-0000-4000-8000-000000000001");
  assert.deepEqual(multiTrigger.batch_finding_ids, [
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002",
    "00000000-0000-4000-8000-000000000003",
  ]);
  assert.equal(allowedVerifyTriggerFindingIds(multiTrigger).size, 3);

  // 伪造超过 5 条的 trigger 仍被强硬截断为 5 条
  const forged = {
    kind: "verify_rework",
    finding_id: "f-1",
    batch_finding_ids: ["f-1", "f-2", "f-3", "f-4", "f-5", "f-6", "f-7"],
  };
  assert.equal(allowedVerifyTriggerFindingIds(forged).size, 5);
  assert.equal(allowedVerifyTriggerFindingIds(forged).has("f-6"), false);

  // 每条 Finding 的补证 payload 仍精确绑定单条 Finding 与单一角色（review / test 独立边界）
  assert.deepEqual(
    resolveVerifyFollowupMissingEvidence(multiTrigger, "00000000-0000-4000-8000-000000000002"),
    ["runtime_test"],
  );
  const reviewFollowup = buildVerificationFollowupPayload(
    { ...multiTrigger, finding_id: "00000000-0000-4000-8000-000000000001" },
    ["node-1"],
    "review",
  );
  const testFollowup = buildVerificationFollowupPayload(
    { ...multiTrigger, finding_id: "00000000-0000-4000-8000-000000000002" },
    ["node-2"],
    "test",
  );
  assert.deepEqual(reviewFollowup?.required_evidence, ["review"]);
  assert.deepEqual(reviewFollowup?.missing_evidence, ["independent_review"]);
  assert.deepEqual(testFollowup?.required_evidence, ["test"]);
  assert.deepEqual(testFollowup?.missing_evidence, ["runtime_test"]);

  // 批量提示词保留「只能派发 review 或 test」盲审约束
  const promptText = buildHubTriggerPromptSuffix({
    trigger: multiTrigger,
    projectId: "p-1",
    canvasId: "c-1",
    verifyReworkRoleRule: "只能派发 review 或 test；不得派发 audit/explore。",
  });
  assert.ok(promptText);
  assert.match(promptText, /Verify 批量回弹/);
  assert.match(promptText, /共 3 条待证 Finding/);
  assert.match(promptText, /只能派发 review 或 test/);
  assert.match(promptText, /不得派发 audit\/explore/);

  // side-effects 仍保持严格 review/test 角色白名单与 allowedVerifyTriggerFindingIds 校验
  const sideEffects = readFileSync(new URL("../event-ingestion/side-effects.ts", import.meta.url), "utf8");
  assert.match(sideEffects, /allowedVerifyTriggerFindingIds\(decisionTrigger\)\.has\(finding\.id\)/);
  assert.match(sideEffects, /if \(intent\.role !== "review" && intent\.role !== "test"\)/);
});

test("A-V4: selectWaitingEvidenceBatch safely ignores null or non-object evidence entries and non-finite wake counts", () => {
  const malformed: WaitingEvidenceRawRow = {
    id: "round-malformed",
    finding_id: "00000000-0000-4000-8000-000000000099",
    origin_job_id: "origin-99",
    node_id: null,
    requirements_json: {
      eligibility: "waiting_evidence",
      missing: ["independent_review"],
      hub_wake_attempts: "not-a-number",
    },
    evidence_snapshot_json: {
      review: [null, "bad-entry", { node_id: "rev-valid" }],
      test: [undefined, 42],
    },
  };
  const selected = selectWaitingEvidenceBatch([malformed]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.hub_wake_attempts, 0);
  assert.equal(selected[0]!.never_verified, false);
  assert.equal(
    selected[0]!.evidence_signature,
    JSON.stringify({ review: ["rev-valid"], test: [], missing: ["independent_review"] }),
  );
});

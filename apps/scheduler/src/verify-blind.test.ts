import assert from "node:assert/strict";
import test from "node:test";
import { projectVerifyFinding } from "./graph.js";
import {
  buildEvidenceSnapshot,
  evaluateConfirmGate,
  freezeVerifyFindingSubject,
  hasMachineCheckableEvidence,
} from "./verify.js";
import { buildVerifyJobPrompt } from "./verify-prompt.js";
import {
  SHARED_ASSETS_READONLY_ROOT,
  applyIndependentVerifySharedAssetPolicy,
  canSnapshotRequestSharedAssets,
  extractVerifyEvidenceAssetApprovals,
  selectInitialDeliveredSharedAssets,
} from "./domains/shared-assets/index.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";

function reviewRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "review-node",
    job_id: "review-job",
    job_type: "review",
    job_status: "succeeded",
    title: "maker-echo title",
    body_json: {
      description: "maker-echo description",
      verification: { evidence_kind: "review", outcome: "supports" },
    },
    ...overrides,
  };
}

function testRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "test-node",
    job_id: "test-job",
    job_type: "test",
    job_status: "succeeded",
    title: "runtime",
    body_json: {
      verification: {
        evidence_kind: "test",
        outcome: "supports",
        subject_revision: "rev-1",
        steps: ["run"],
        expected: "blocked",
        actual: "allowed",
      },
    },
    ...overrides,
  };
}

test("freezeVerifyFindingSubject keeps subject/location/refs and drops maker conclusions", () => {
  const frozen = freezeVerifyFindingSubject({
    id: "00000000-0000-4000-8000-000000000001",
    fingerprint: "fp-maker",
    title: "SQL 注入可接管会话",
    summary: "登录接口拼接查询，攻击者可读取任意用户。",
    severity: "critical",
    location: "src/auth/login.ts:42",
    evidence_refs_json: ["shared://poc.http", { uri: "file://trace.bin", sha256: "abc" }],
  });
  assert.deepEqual(frozen, {
    id: "00000000-0000-4000-8000-000000000001",
    location: "src/auth/login.ts:42",
    artifact_refs: [{ uri: "shared://poc.http" }, { uri: "file://trace.bin", sha256: "abc" }],
  });
  assert.equal("title" in frozen, false);
  assert.equal("summary" in frozen, false);
  assert.equal("severity" in frozen, false);
  assert.equal("fingerprint" in frozen, false);
});

test("verify GraphScope projection hides maker conclusion body", () => {
  const projected = projectVerifyFinding({
    id: "finding-1",
    node_id: "node-1",
    location: "app.c:9",
    verify_status: "verifying",
    artifact_refs: [{ uri: "shared://bytes.bin" }],
    verification: {
      eligibility: "eligible",
      verification_attempt: 2,
      latest_outcome: null,
      missing_evidence: [],
      review_evidence_ids: ["r1"],
      test_evidence_ids: ["t1"],
      conflicting_evidence_ids: [],
      summary: "maker-echo round summary",
      proposed_verdict: "confirmed",
    },
  });
  const yaml = JSON.stringify(projected);
  assert.equal(projected.id, "finding-1");
  assert.equal(projected.location, "app.c:9");
  assert.deepEqual(projected.artifact_refs, [{ uri: "shared://bytes.bin" }]);
  assert.doesNotMatch(yaml, /title/);
  assert.doesNotMatch(yaml, /severity/);
  assert.doesNotMatch(yaml, /maker-echo/);
  assert.doesNotMatch(yaml, /confirmed/);
  const verification = projected.verification as Record<string, unknown>;
  assert.deepEqual(verification.review_evidence_ids, ["r1"]);
  assert.equal("summary" in verification, false);
});

test("confirm gate is Fact-first and does not require a second review path", () => {
  const qualified = buildEvidenceSnapshot([reviewRow(), testRow()], "origin-job");
  assert.equal(qualified.qualified, true);
  assert.equal(hasMachineCheckableEvidence(qualified), true);
  assert.equal(evaluateConfirmGate(qualified).ok, true);

  const artifactOnly = buildEvidenceSnapshot(
    [
      reviewRow(),
      testRow({
        body_json: {
          verification: {
            evidence_kind: "test",
            outcome: "supports",
            subject_revision: "rev-1",
            steps: ["run"],
            expected: "blocked",
            artifact_refs: [{ uri: "shared://out.bin" }],
          },
        },
      }),
    ],
    null,
  );
  assert.equal(artifactOnly.qualified, true);
  assert.equal(hasMachineCheckableEvidence(artifactOnly), false);
  const blocked = evaluateConfirmGate(artifactOnly);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.missing.includes("structured_supporting_fact") || blocked.missing.includes("machine_checkable_expected_actual"));

  const forked = buildEvidenceSnapshot(
    [
      reviewRow({
        body_json: { verification: { evidence_kind: "review", outcome: "refutes" } },
      }),
      testRow(),
    ],
    null,
  );
  const forkGate = evaluateConfirmGate(forked);
  assert.equal(forkGate.ok, false);
  assert.ok(forkGate.missing.includes("path_fork"));
  assert.ok(forkGate.missing.includes("unresolved_conflict"));
});

test("verify prompt is Fact-only close proposal and does not ask for a second review", () => {
  const prompt = buildVerifyJobPrompt({
    attempt: 1,
    subject: {
      id: "00000000-0000-4000-8000-000000000002",
      location: "cmd.c:8",
      artifact_refs: [{ uri: "shared://raw.bin" }],
    },
    evidenceJson: JSON.stringify({ qualified: true, review: [], test: [] }),
    taskGoal: "审计目标二进制",
    graphYaml: "scope: verify\nfinding:\n  id: x",
  });
  assert.match(prompt, /结构化 Fact/);
  assert.match(prompt, /收口提案/);
  assert.match(prompt, /expected\/actual/);
  assert.match(prompt, /outcome=supports/);
  assert.match(prompt, /cmd.c:8/);
  assert.doesNotMatch(prompt, /先对原始物证独立推导/);
  assert.doesNotMatch(prompt, /标题：/);
  assert.doesNotMatch(prompt, /严重度：/);
  assert.doesNotMatch(prompt, /描述：/);
});

test("blind-verify shared-asset freeze mounts ONLY approved objective archives and blocks unapproved catalog + request_shared_asset", () => {
  const findingId = "00000000-0000-4000-8000-000000000001";
  const subject = freezeVerifyFindingSubject({
    id: findingId,
    fingerprint: "fp-maker",
    title: "secret-maker-title-never-approve",
    summary: "maker prose mentioning internal/unapproved.md",
    severity: "critical",
    location: "src/auth/login.ts:42",
    evidence_refs_json: [{ uri: "shared://project/rea-e2e/observation.json", sha256: "a".repeat(64) }],
  });
  const approvals = extractVerifyEvidenceAssetApprovals(subject.artifact_refs, {
    review: [reviewRow()],
    test: [testRow()],
  });
  const approvedArchive = {
    asset_id: "11111111-1111-4111-8111-111111111101",
    version_id: "22222222-2222-4222-8222-222222222101",
    scope: "project" as const,
    project_id: "00000000-0000-4000-8000-000000000010",
    key: "rea-e2e/observation.json",
    version: 1,
    sha256: "a".repeat(64),
    bytes: 512,
    content_type: "application/json",
    labels: {},
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/rea-e2e/observation.json`,
    finding_id: null,
    origin: "agent" as const,
  };
  const unapprovedDoc = {
    ...approvedArchive,
    asset_id: "11111111-1111-4111-8111-111111111102",
    version_id: "22222222-2222-4222-8222-222222222102",
    key: "internal/unapproved.md",
    sha256: "b".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/internal/unapproved.md`,
  };
  const snapshot = applyIndependentVerifySharedAssetPolicy(
    {
      name: "verify",
      role_kind: "system",
      platform_tools: ["emit_progress", "mark_job_done"],
      shared_assets: [approvedArchive, unapprovedDoc],
    } as AgentRuntimeSnapshot,
    {
      findingId,
      artifactRefs: approvals.artifactRefs,
      observedDigests: approvals.observedDigests,
    },
  );
  assert.deepEqual(
    selectInitialDeliveredSharedAssets(snapshot, { type: "verify_finding" }).map((item) => item.version_id),
    [approvedArchive.version_id],
  );
  assert.equal((snapshot.shared_assets ?? []).some((item) => item.version_id === unapprovedDoc.version_id), false);
  assert.equal(canSnapshotRequestSharedAssets(snapshot, "verify_finding"), false);
  assert.equal(snapshot.shared_assets_policy?.can_request_assets, false);
});

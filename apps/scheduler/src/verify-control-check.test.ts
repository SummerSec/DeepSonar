import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EmitFactDirectPayload,
  EmitFactPayload,
  FactPayload,
  VerificationControlCheck,
  VerificationEvidence,
} from "@deepsonar/shared-types";
import { controlSchemaRejection } from "./domains/platform-api/repair.js";
import { factProposalToArtifact } from "./domains/artifacts/model.js";
import { criterionEvidenceBudget } from "./domains/plan-protocol/criterion-evidence.js";
import { runtimeEvidencePolicy } from "./domains/role-runtime-snapshot/application.js";
import { inspectFactRetainedEvidence } from "./fact-evidence-retained.js";
import { platformToolGuide } from "./platform-tools.js";
import { evaluateConfirmGate } from "./verify-confirm-gate.js";
import {
  diagnoseControlCheck,
  inspectFactControlCheckRetainedEvidence,
  normalizeControlArtifactSha256,
  normalizeControlArtifactUri,
  verificationIdentityWithControlCheck,
} from "./verify-control-check.js";
import { projectVerifyEvidenceForPrompt } from "./verify-evidence-projection.js";
import { buildEvidenceSnapshot } from "./verify.js";

const FINDING_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_ID = "33333333-3333-4333-8333-333333333333";

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function setupRetainedFiles(files: Record<string, string>) {
  const blobDir = await mkdtemp(path.join(os.tmpdir(), "control-check-"));
  const jobDir = path.join(blobDir, "jobs", JOB_ID);
  const manifestFiles: Array<{ path: string; name: string; bytes: number; sha256: string }> = [];
  const digests: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    const relative = `attempts/${ATTEMPT_ID}/${name}`;
    const abs = path.join(jobDir, relative);
    await mkdir(path.dirname(abs), { recursive: true });
    const bytes = Buffer.from(content, "utf8");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await writeFile(abs, bytes);
    manifestFiles.push({ path: relative, name, bytes: bytes.length, sha256: hash });
    digests[name] = hash;
  }
  await writeFile(
    path.join(jobDir, "manifest.json"),
    JSON.stringify({
      v: 1,
      job_id: JOB_ID,
      finalized_at: new Date().toISOString(),
      files: manifestFiles,
    }),
  );
  return {
    blobDir,
    uri: (name: string) => `jobs/${JOB_ID}/attempts/${ATTEMPT_ID}/${name}`,
    relativeUri: (name: string) => `attempts/${ATTEMPT_ID}/${name}`,
    digest: (name: string) => digests[name]!,
    cleanup: () => rm(blobDir, { recursive: true, force: true }),
  };
}

test("反例 5：非法 control_check 触发字段级可修正 RepairFeedback，同会话修正后接受并透传至 Artifact", () => {
  const invalidPayload = {
    title: "实测复现跨租户读取",
    description: "对目标接口执行主测试与阴性对照，观察租户边界行为差异。",
    verification: {
      finding_id: FINDING_ID,
      evidence_kind: "test" as const,
      outcome: "supports" as const,
      subject_revision: "app@rev-1",
      steps: ["使用租户 A 令牌读取租户 B 记录"],
      expected: "返回 HTTP 403",
      actual: "返回 HTTP 200 并暴露租户 B 记录",
      control_check: {
        subject_revision: "app@rev-1",
        outcome: "supports" as const,
        steps: [], // 非法：不能为空数组
        expected: "阴性对照返回 HTTP 403",
        actual: "返回 HTTP 403",
      },
    },
  };

  const rejected = EmitFactPayload.safeParse(invalidPayload);
  assert.equal(rejected.success, false);
  const feedback = controlSchemaRejection({
    operation: "emit_fact",
    code: "invalid_payload",
    issues: rejected.error.issues,
    rawInput: invalidPayload,
    idempotencyKey: "key-1",
  });
  assert.equal(feedback.accepted, false);
  assert.equal(feedback.retryable, true);
  assert.equal(feedback.repair.category, "model_correctable");
  assert.equal(feedback.repair.operation, "emit_fact");
  assert.equal(feedback.repair.path, "verification.control_check.steps");
  assert.ok(feedback.repair.next_action && feedback.repair.next_action.includes("verification.control_check.steps"));

  // proof_path 不属于 VerificationEvidence.control_check，严格契约必须拒绝
  const withProofPath = VerificationControlCheck.safeParse({
    subject_revision: "app@rev-1",
    outcome: "supports",
    steps: ["使用无权限令牌请求同一接口"],
    expected: "返回 HTTP 403",
    actual: "返回 HTTP 403",
    proof_path: "dynamic",
  });
  assert.equal(withProofPath.success, false);

  // 非法 sha256 同样被契约拒绝
  const badSha = VerificationControlCheck.safeParse({
    subject_revision: "app@rev-1",
    outcome: "supports",
    steps: ["运行阴性对照"],
    expected: "返回 HTTP 403",
    actual: "返回 HTTP 403",
    artifact_refs: [{ uri: "attempts/a/ctrl.txt", sha256: "not-hex" }],
  });
  assert.equal(badSha.success, false);

  // 同会话修正后全部共享契约均接受并透传至 Artifact
  const ctrlSha = sha256Hex("control-output");
  const fixedPayload = {
    ...invalidPayload,
    verification: {
      ...invalidPayload.verification,
      control_check: {
        subject_revision: "app@rev-1",
        outcome: "supports" as const,
        steps: ["使用租户 A 令牌读取受保护管理员接口作为阴性对照"],
        expected: "返回 HTTP 403",
        actual: "返回 HTTP 403，未泄露数据",
        exit_code: 0,
        expected_exit_code: 0,
        artifact_refs: [{ uri: `jobs/${JOB_ID}/attempts/${ATTEMPT_ID}/ctrl.txt`, sha256: `sha256:${ctrlSha}` }],
      },
    },
  };
  for (const schema of [EmitFactPayload, EmitFactDirectPayload, FactPayload]) {
    assert.equal(schema.safeParse(fixedPayload).success, true);
  }
  const artifact = factProposalToArtifact(FactPayload.parse(fixedPayload));
  assert.ok(artifact.extensions["verification.control_check"]);
  assert.equal(
    (artifact.extensions["verification.control_check"] as { subject_revision?: string }).subject_revision,
    "app@rev-1",
  );
  assert.ok(artifact.evidence.some((item) => item.kind === "control_check" && item.polarity === "supports"));
});

test("正例 + 反例 5 共存断言：真实留存字节核验通过时 retained_bytes_verified=true 与 execution_assurance=not_attested 共存", async () => {
  const fsFixture = await setupRetainedFiles({
    "primary.txt": "HTTP/1.1 200 OK\ntenant_b_secret=leak\n",
    "control.txt": "HTTP/1.1 403 Forbidden\naccess_denied\n",
  });
  try {
    const budget = criterionEvidenceBudget();
    const verification = {
      finding_id: FINDING_ID,
      evidence_kind: "test",
      outcome: "supports",
      subject_revision: "app@rev-42",
      steps: ["使用租户 A 令牌访问租户 B 订单"],
      expected: "拒绝访问（HTTP 403）",
      actual: "返回 HTTP 200 并泄露租户 B 数据",
      exit_code: 0,
      artifact_refs: [{ uri: fsFixture.uri("primary.txt"), sha256: fsFixture.digest("primary.txt") }],
      control_check: {
        subject_revision: "app@rev-42",
        outcome: "supports",
        environment: "isolated-sandbox",
        steps: ["使用租户 A 令牌访问带显式归属校验的对照端点"],
        expected: "返回 HTTP 403 且 exit_code=0",
        actual: "返回 HTTP 403 Forbidden，未泄露数据",
        exit_code: 0,
        expected_exit_code: 0,
        runtime_digest: "runtime-digest-abc",
        artifact_refs: [
          { uri: fsFixture.uri("control.txt"), sha256: `SHA256:${fsFixture.digest("control.txt").toUpperCase()}` },
        ],
      },
    };
    const parsedVerification = VerificationEvidence.safeParse(verification);
    assert.equal(parsedVerification.success, true, parsedVerification.success ? "" : JSON.stringify(parsedVerification.error.issues));

    const primaryRetained = await inspectFactRetainedEvidence(
      JOB_ID,
      ATTEMPT_ID,
      verification.artifact_refs,
      budget,
      fsFixture.blobDir,
    );
    assert.equal(primaryRetained.readable, true);

    const controlRetained = await inspectFactControlCheckRetainedEvidence(
      JOB_ID,
      ATTEMPT_ID,
      verification.control_check,
      primaryRetained,
      budget,
      fsFixture.blobDir,
    );
    assert.ok(controlRetained);
    assert.equal(controlRetained.readable, true);

    const diagnosis = diagnoseControlCheck({
      factExists: true,
      verification,
      expectedSubjectRevision: "app@rev-42",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primaryRetained.observed,
      controlRetained,
    });
    assert.equal(diagnosis.mode, "observation");
    // 严格遵守评审边界：没有独立结论来源时，即使字节核验通过且自述自洽，也不升格为 control_supports，保持 insufficient_evidence
    assert.equal(diagnosis.status, "insufficient_evidence");
    assert.equal(diagnosis.material_claim.recorded, true);
    assert.equal(diagnosis.material_claim.claimed_outcome, "supports");
    assert.equal(diagnosis.material_claim.exit_code, 0);
    assert.equal(diagnosis.retained_integrity.retained_bytes_verified, true);
    assert.equal(diagnosis.retained_integrity.revision_matched, true);
    assert.equal(diagnosis.retained_integrity.distinct_from_primary, true);
    assert.equal(diagnosis.retained_integrity.observed_content_distinct_from_primary, true);
    assert.equal(diagnosis.retained_integrity.observed_byte_coverage, "all");
    assert.equal(diagnosis.retained_integrity.claim_consistent, true);
    assert.deepEqual(diagnosis.retained_integrity.error_codes, []);
    // 关键边界：字节核验通过且退出码/摘要齐全，仍必须保持 execution_assurance=not_attested 且不升格独立结论
    assert.equal(diagnosis.execution_assurance, "not_attested");
    assert.match(diagnosis.summary, /缺少独立结论来源/);

    // 独立性边界：若 Fact 来源 Job 与 Finding originJobId 相同（Maker 自证），拒绝标记 control_supports
    const sameOriginDiagnosis = diagnoseControlCheck({
      factExists: true,
      verification,
      expectedSubjectRevision: "app@rev-42",
      jobId: JOB_ID,
      originJobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primaryRetained.observed,
      controlRetained,
    });
    assert.equal(sameOriginDiagnosis.status, "insufficient_evidence");
    assert.equal(sameOriginDiagnosis.retained_integrity.retained_bytes_verified, false);
    assert.ok(sameOriginDiagnosis.retained_integrity.error_codes.includes("control_source_invalid"));
    assert.equal(sameOriginDiagnosis.execution_assurance, "not_attested");
  } finally {
    await fsFixture.cleanup();
  }
});

test("反例 1：主测试与对照复用同一留存附件（同 URI、前缀变体 URI 或同归一化 SHA-256）严格拦截", async () => {
  const sharedBytes = "identical retained log payload\n";
  const fsFixture = await setupRetainedFiles({
    "primary.txt": sharedBytes,
    "control-copy.txt": sharedBytes, // 不同文件名但字节完全相同
  });
  try {
    const hash = fsFixture.digest("primary.txt");
    assert.equal(hash, fsFixture.digest("control-copy.txt"));
    assert.equal(normalizeControlArtifactUri(fsFixture.uri("primary.txt"), JOB_ID), fsFixture.relativeUri("primary.txt"));
    assert.equal(normalizeControlArtifactSha256(`SHA256:${hash.toUpperCase()}`), hash);

    // 1a. 同 URI 复用
    const budget1 = criterionEvidenceBudget();
    const sameUriVerification = {
      finding_id: FINDING_ID,
      evidence_kind: "test",
      outcome: "supports",
      subject_revision: "app@rev-1",
      steps: ["执行主测试"],
      expected: "HTTP 403",
      actual: "HTTP 200",
      artifact_refs: [{ uri: fsFixture.uri("primary.txt"), sha256: hash }],
      control_check: {
        subject_revision: "app@rev-1",
        outcome: "supports",
        steps: ["执行阴性对照"],
        expected: "HTTP 403",
        actual: "HTTP 403",
        artifact_refs: [{ uri: fsFixture.uri("primary.txt"), sha256: hash }],
      },
    };
    const primary1 = await inspectFactRetainedEvidence(JOB_ID, ATTEMPT_ID, sameUriVerification.artifact_refs, budget1, fsFixture.blobDir);
    const control1 = await inspectFactControlCheckRetainedEvidence(JOB_ID, ATTEMPT_ID, sameUriVerification.control_check, primary1, budget1, fsFixture.blobDir);
    const diag1 = diagnoseControlCheck({
      verification: sameUriVerification,
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primary1.observed,
      controlRetained: control1,
    });
    assert.equal(diag1.status, "insufficient_evidence");
    assert.equal(diag1.retained_integrity.distinct_from_primary, false);
    assert.ok(diag1.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
    assert.equal(diag1.retained_integrity.reused_artifact_uris.length, 1);
    assert.equal(diag1.execution_assurance, "not_attested");

    // 1b. 前缀变体 URI（jobs/<id>/attempts/... vs attempts/...）
    const diagPrefix = diagnoseControlCheck({
      verification: {
        ...sameUriVerification,
        control_check: {
          ...sameUriVerification.control_check,
          artifact_refs: [{ uri: fsFixture.relativeUri("primary.txt"), sha256: hash }],
        },
      },
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primary1.observed,
      controlRetained: { observed: { [fsFixture.relativeUri("primary.txt")]: hash }, readable: true, reason: null },
    });
    assert.equal(diagPrefix.status, "insufficient_evidence");
    assert.equal(diagPrefix.retained_integrity.distinct_from_primary, false);
    assert.ok(diagPrefix.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));

    // 1c. 独立合成记录：不同 URI 但双方宿主实测字节相同 → distinct_from_primary=true（非同一记录），
    //     observed_content_distinct_from_primary=false，仅返回 control_artifact_content_identical（不误报复用同一记录）
    const budget2 = criterionEvidenceBudget();
    const sameShaVerification = {
      ...sameUriVerification,
      control_check: {
        ...sameUriVerification.control_check,
        artifact_refs: [{ uri: fsFixture.uri("control-copy.txt"), sha256: `sha256:${hash.toUpperCase()}` }],
      },
    };
    const primary2 = await inspectFactRetainedEvidence(JOB_ID, ATTEMPT_ID, sameShaVerification.artifact_refs, budget2, fsFixture.blobDir);
    const control2 = await inspectFactControlCheckRetainedEvidence(JOB_ID, ATTEMPT_ID, sameShaVerification.control_check, primary2, budget2, fsFixture.blobDir);
    const diag2 = diagnoseControlCheck({
      verification: sameShaVerification,
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primary2.observed,
      controlRetained: control2,
    });
    assert.equal(diag2.retained_integrity.retained_bytes_verified, true);
    assert.equal(diag2.retained_integrity.distinct_from_primary, true);
    assert.equal(diag2.retained_integrity.observed_content_distinct_from_primary, false);
    assert.equal(diag2.status, "insufficient_evidence");
    assert.deepEqual(diag2.retained_integrity.reused_artifact_uris, []);
    assert.deepEqual(diag2.retained_integrity.identical_observed_sha256s, [hash]);
    assert.ok(diag2.retained_integrity.error_codes.includes("control_artifact_content_identical"));
    assert.ok(!diag2.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
    assert.match(diag2.summary, /不同记录.*内容相同不证明独立执行/);
    assert.equal(diag2.execution_assurance, "not_attested");

    // 1d. 独立合成记录：声明 SHA-256 相同但任一侧未实测 →
    //     distinct_from_primary=null（缺可定位记录不得显示「不同记录」），observed_content_distinct_from_primary=null（未知），
    //     observed_byte_coverage='partial'（仅测到子集），绝不误报复用或实测字节一致
    const diagDeclaredOnlyPrimaryMissing = diagnoseControlCheck({
      verification: sameShaVerification,
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: {},
      controlRetained: control2,
    });
    assert.equal(diagDeclaredOnlyPrimaryMissing.status, "insufficient_evidence");
    assert.equal(diagDeclaredOnlyPrimaryMissing.retained_integrity.distinct_from_primary, null);
    assert.equal(diagDeclaredOnlyPrimaryMissing.retained_integrity.observed_content_distinct_from_primary, null);
    assert.equal(diagDeclaredOnlyPrimaryMissing.retained_integrity.observed_byte_coverage, "partial");
    assert.deepEqual(diagDeclaredOnlyPrimaryMissing.retained_integrity.reused_artifact_uris, []);
    assert.deepEqual(diagDeclaredOnlyPrimaryMissing.retained_integrity.identical_observed_sha256s, []);
    assert.ok(!diagDeclaredOnlyPrimaryMissing.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
    assert.ok(!diagDeclaredOnlyPrimaryMissing.retained_integrity.error_codes.includes("control_artifact_content_identical"));
    assert.doesNotMatch(diagDeclaredOnlyPrimaryMissing.retained_integrity.reasons.join(" "), /实测字节摘要/);

    const diagDeclaredOnlyControlMissing = diagnoseControlCheck({
      verification: sameShaVerification,
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primary2.observed,
      controlRetained: { observed: {}, readable: false, reason: "evidence_unavailable" },
    });
    assert.equal(diagDeclaredOnlyControlMissing.status, "insufficient_evidence");
    assert.equal(diagDeclaredOnlyControlMissing.retained_integrity.distinct_from_primary, null);
    assert.equal(diagDeclaredOnlyControlMissing.retained_integrity.observed_content_distinct_from_primary, null);
    assert.equal(diagDeclaredOnlyControlMissing.retained_integrity.observed_byte_coverage, "partial");
    assert.deepEqual(diagDeclaredOnlyControlMissing.retained_integrity.reused_artifact_uris, []);
    assert.deepEqual(diagDeclaredOnlyControlMissing.retained_integrity.identical_observed_sha256s, []);
    assert.ok(diagDeclaredOnlyControlMissing.retained_integrity.error_codes.includes("control_evidence_unreadable"));
    assert.ok(!diagDeclaredOnlyControlMissing.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
    assert.ok(!diagDeclaredOnlyControlMissing.retained_integrity.error_codes.includes("control_artifact_content_identical"));
    assert.doesNotMatch(diagDeclaredOnlyControlMissing.retained_integrity.reasons.join(" "), /实测字节摘要/);

    // 1e. 主附件为空：空集合不是「不同记录」，distinct_from_primary 与 observed_content_distinct_from_primary 均为 null，coverage 为 partial
    const diagEmptyPrimary = diagnoseControlCheck({
      verification: {
        ...sameShaVerification,
        artifact_refs: [],
      },
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: {},
      controlRetained: control2,
    });
    assert.equal(diagEmptyPrimary.status, "insufficient_evidence");
    assert.equal(diagEmptyPrimary.retained_integrity.distinct_from_primary, null);
    assert.equal(diagEmptyPrimary.retained_integrity.observed_content_distinct_from_primary, null);
    assert.equal(diagEmptyPrimary.retained_integrity.observed_byte_coverage, "partial");
    assert.deepEqual(diagEmptyPrimary.retained_integrity.error_codes, []);

    // 1f. 仅已测子集（主测试声明 2 个附件但宿主仅实测到 1 个，且与对照不同）：区分已测子集与全部字节均有记录
    const diagPartialSubset = diagnoseControlCheck({
      verification: {
        ...sameUriVerification,
        artifact_refs: [
          { uri: fsFixture.uri("primary.txt"), sha256: hash },
          { uri: `jobs/${JOB_ID}/attempts/${ATTEMPT_ID}/primary-second-missing.txt`, sha256: sha256Hex("unobserved-second") },
        ],
        control_check: {
          ...sameUriVerification.control_check,
          artifact_refs: [{ uri: fsFixture.uri("control-copy.txt"), sha256: sha256Hex("distinct-control") }],
        },
      },
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primary2.observed,
      controlRetained: { observed: { [fsFixture.uri("control-copy.txt")]: sha256Hex("distinct-control") }, readable: true, reason: null },
    });
    assert.equal(diagPartialSubset.status, "insufficient_evidence");
    assert.equal(diagPartialSubset.retained_integrity.distinct_from_primary, null);
    assert.equal(diagPartialSubset.retained_integrity.observed_content_distinct_from_primary, null);
    assert.equal(diagPartialSubset.retained_integrity.observed_byte_coverage, "partial");

    // 1g. 来源不可解析（sourceValid=false）：即使声明 URI 不同也不得返回 distinct_from_primary=true
    const diagSourceInvalid = diagnoseControlCheck({
      verification: sameShaVerification,
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: false,
      primaryObservedDigests: primary2.observed,
      controlRetained: control2,
    });
    assert.equal(diagSourceInvalid.retained_integrity.distinct_from_primary, null);
    assert.equal(diagSourceInvalid.retained_integrity.observed_content_distinct_from_primary, null);
    assert.equal(diagSourceInvalid.retained_integrity.observed_byte_coverage, "none");

    // 1h. 反向误报防护：空留存（两边文件均不存在/未定位）但声明同一不存在 URI →
    //     仅报 control_declared_uri_duplicated（声明引用重复），记录关系仍为 null（未知），绝不误报 control_artifact_reused_from_primary
    const phantomUri = `jobs/${JOB_ID}/attempts/${ATTEMPT_ID}/nonexistent-phantom.txt`;
    const diagPhantomSameUri = diagnoseControlCheck({
      verification: {
        ...sameUriVerification,
        artifact_refs: [{ uri: phantomUri, sha256: hash }],
        control_check: {
          ...sameUriVerification.control_check,
          artifact_refs: [{ uri: phantomUri, sha256: hash }],
        },
      },
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: {},
      controlRetained: { observed: {}, readable: false, reason: "evidence_unavailable" },
    });
    assert.equal(diagPhantomSameUri.status, "insufficient_evidence");
    assert.equal(diagPhantomSameUri.retained_integrity.distinct_from_primary, null);
    assert.deepEqual(diagPhantomSameUri.retained_integrity.reused_artifact_uris, []);
    assert.deepEqual(diagPhantomSameUri.retained_integrity.duplicate_declared_uris, [phantomUri]);
    assert.ok(diagPhantomSameUri.retained_integrity.error_codes.includes("control_declared_uri_duplicated"));
    assert.ok(!diagPhantomSameUri.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));

    // 1i. 反向误报防护：来源未核验（sourceValid=false）且声明同一 URI →
    //     同样只记声明引用重复，记录关系保持 null，绝不误报已证实复用
    const diagInvalidSourceSameUri = diagnoseControlCheck({
      verification: sameUriVerification,
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: false,
      primaryObservedDigests: primary1.observed,
      controlRetained: control1,
    });
    assert.equal(diagInvalidSourceSameUri.retained_integrity.distinct_from_primary, null);
    assert.deepEqual(diagInvalidSourceSameUri.retained_integrity.reused_artifact_uris, []);
    assert.equal(diagInvalidSourceSameUri.retained_integrity.duplicate_declared_uris.length, 1);
    assert.ok(diagInvalidSourceSameUri.retained_integrity.error_codes.includes("control_declared_uri_duplicated"));
    assert.ok(!diagInvalidSourceSameUri.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
  } finally {
    await fsFixture.cleanup();
  }
});

test("反例 2：对照附件字节完整且与主测试独立，但来自错误 subject_revision", async () => {
  const fsFixture = await setupRetainedFiles({
    "primary.txt": "primary output on new revision\n",
    "control.txt": "control output captured on stale revision\n",
  });
  try {
    const budget = criterionEvidenceBudget();
    const verification = {
      finding_id: FINDING_ID,
      evidence_kind: "test",
      outcome: "supports",
      subject_revision: "app@rev-new",
      steps: ["在 rev-new 执行主测试"],
      expected: "HTTP 403",
      actual: "HTTP 200",
      artifact_refs: [{ uri: fsFixture.uri("primary.txt"), sha256: fsFixture.digest("primary.txt") }],
      control_check: {
        subject_revision: "app@rev-old",
        outcome: "supports",
        steps: ["在旧版本 rev-old 执行对照"],
        expected: "HTTP 403",
        actual: "HTTP 403",
        artifact_refs: [{ uri: fsFixture.uri("control.txt"), sha256: fsFixture.digest("control.txt") }],
      },
    };
    const primary = await inspectFactRetainedEvidence(JOB_ID, ATTEMPT_ID, verification.artifact_refs, budget, fsFixture.blobDir);
    const control = await inspectFactControlCheckRetainedEvidence(JOB_ID, ATTEMPT_ID, verification.control_check, primary, budget, fsFixture.blobDir);
    const diag = diagnoseControlCheck({
      verification,
      expectedSubjectRevision: "app@rev-new",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: primary.observed,
      controlRetained: control,
    });
    assert.equal(diag.retained_integrity.retained_bytes_verified, true);
    assert.equal(diag.retained_integrity.distinct_from_primary, true);
    assert.equal(diag.retained_integrity.revision_matched, false);
    assert.equal(diag.status, "insufficient_evidence");
    assert.ok(diag.retained_integrity.error_codes.includes("control_revision_mismatch"));
    assert.equal(diag.execution_assurance, "not_attested");
  } finally {
    await fsFixture.cleanup();
  }
});

test("反例 3：声明与对照实际结果矛盾（退出码、HTTP 状态码、否定预期、主/对照结论冲突与逐字照搬）", () => {
  const primarySha = sha256Hex("primary-bytes");
  const controlSha = sha256Hex("control-bytes");
  const primaryUri = `jobs/${JOB_ID}/attempts/${ATTEMPT_ID}/primary.txt`;
  const controlUri = `jobs/${JOB_ID}/attempts/${ATTEMPT_ID}/control.txt`;

  const run = (controlOverride: Record<string, unknown>, primaryOverride: Record<string, unknown> = {}) =>
    diagnoseControlCheck({
      verification: {
        finding_id: FINDING_ID,
        evidence_kind: "test",
        outcome: "supports",
        subject_revision: "app@rev-1",
        steps: ["使用攻击载荷访问接口"],
        expected: "返回 HTTP 403",
        actual: "返回 HTTP 200 并泄露数据",
        artifact_refs: [{ uri: primaryUri, sha256: primarySha }],
        ...primaryOverride,
        control_check: {
          subject_revision: "app@rev-1",
          outcome: "supports",
          steps: ["使用阴性对照输入访问接口"],
          expected: "返回 HTTP 403",
          actual: "返回 HTTP 403，未泄露数据",
          artifact_refs: [{ uri: controlUri, sha256: controlSha }],
          ...controlOverride,
        },
      },
      expectedSubjectRevision: "app@rev-1",
      jobId: JOB_ID,
      sourceValid: true,
      primaryObservedDigests: { [primaryUri]: primarySha },
      controlRetained: { observed: { [controlUri]: controlSha }, readable: true, reason: null },
    });

  // 3a. expected_exit_code 与实际 exit_code 冲突
  const exitMismatch = run({ expected_exit_code: 0, exit_code: 2 });
  assert.equal(exitMismatch.retained_integrity.claim_consistent, false);
  assert.equal(exitMismatch.status, "insufficient_evidence");
  assert.ok(exitMismatch.retained_integrity.error_codes.includes("control_claim_contradicted"));

  // 3b. HTTP 状态码预期 403 但实际 200
  const httpMismatch = run({ expected: "阴性对照应返回 HTTP 403", actual: "实际返回 HTTP 200 OK" });
  assert.equal(httpMismatch.retained_integrity.claim_consistent, false);
  assert.equal(httpMismatch.status, "insufficient_evidence");
  assert.ok(httpMismatch.retained_integrity.error_codes.includes("control_claim_contradicted"));

  // 3c. 禁止状态码（不得返回 HTTP 200）但实际返回 HTTP 200
  const forbiddenStatus = run({ expected: "阴性对照不得返回 HTTP 200", actual: "实际返回 HTTP 200" });
  assert.equal(forbiddenStatus.retained_integrity.claim_consistent, false);
  assert.equal(forbiddenStatus.status, "insufficient_evidence");

  // 3d. 预期不应触发但实际同样触发
  const oppositeText = run({ expected: "正常用户输入不应触发崩溃", actual: "正常用户输入同样触发崩溃" });
  assert.equal(oppositeText.retained_integrity.claim_consistent, false);
  assert.equal(oppositeText.status, "insufficient_evidence");

  // 3e. 对照步骤与实际返回逐字照搬主测试
  const copiedPrimary = run({
    steps: ["使用攻击载荷访问接口"],
    actual: "返回 HTTP 200 并泄露数据",
  });
  assert.equal(copiedPrimary.retained_integrity.claim_consistent, false);
  assert.equal(copiedPrimary.status, "insufficient_evidence");

  // 3f. 主测试声称 supports，但对照检查声称 refutes → 仍保持 insufficient_evidence（绝不凭自述升格 control_refutes）并记录矛盾
  const refutesControl = run({ outcome: "refutes", actual: "对照组同样返回 200，原现象属环境基线行为" });
  assert.equal(refutesControl.status, "insufficient_evidence");
  assert.equal(refutesControl.retained_integrity.claim_consistent, false);
  assert.ok(refutesControl.retained_integrity.error_codes.includes("control_claim_contradicted"));
  assert.equal(refutesControl.execution_assurance, "not_attested");

  // 3g. 正常阳性对照（不同步骤，预期并实际返回 HTTP 200）声明自洽但无独立结论来源时仍保持 insufficient_evidence
  const validPositiveControl = run({
    steps: ["使用租户 B 本人令牌访问租户 B 订单"],
    expected: "本人访问应返回 HTTP 200",
    actual: "返回 HTTP 200",
  });
  assert.equal(validPositiveControl.retained_integrity.claim_consistent, true);
  assert.equal(validPositiveControl.status, "insufficient_evidence");
});

test("反例 4：历史记录与新省略记录无可靠旧契约版本证据统一标 unrecorded，仅可靠旧版本标 legacy_unrecorded，且历史 Fact 不改写", () => {
  const historicalFact = Object.freeze({
    finding_id: FINDING_ID,
    evidence_kind: "test",
    outcome: "supports",
    subject_revision: "app@rev-1",
    expected: "HTTP 403",
    actual: "HTTP 200",
  });
  const snapshotBefore = JSON.stringify(historicalFact);

  // 无旧契约版本证据：统一 unrecorded（不按猜测伪造 legacy_unrecorded）
  const unrecorded = diagnoseControlCheck({
    verification: historicalFact,
    expectedSubjectRevision: "app@rev-1",
    sourceValid: true,
  });
  assert.equal(unrecorded.status, "unrecorded");
  assert.equal(unrecorded.legacy_contract_version, null);
  assert.equal(unrecorded.material_claim.recorded, false);
  assert.equal(unrecorded.execution_assurance, "not_attested");
  assert.equal(JSON.stringify(historicalFact), snapshotBefore, "历史 Fact 不得被改写");

  // 显式新版本（2）省略 control_check 同样标 unrecorded
  const newOmitted = diagnoseControlCheck({
    verification: { ...historicalFact, contract_version: "2" },
    expectedSubjectRevision: "app@rev-1",
    sourceValid: true,
  });
  assert.equal(newOmitted.status, "unrecorded");
  assert.equal(newOmitted.legacy_contract_version, null);

  // 仅当存在可靠旧契约版本证据时返回 legacy_unrecorded
  const legacyRecorded = diagnoseControlCheck({
    verification: { ...historicalFact, contract_version: "1" },
    expectedSubjectRevision: "app@rev-1",
    sourceValid: true,
  });
  assert.equal(legacyRecorded.status, "legacy_unrecorded");
  assert.equal(legacyRecorded.legacy_contract_version, "1");
  assert.equal(legacyRecorded.material_claim.recorded, false);
  assert.equal(legacyRecorded.execution_assurance, "not_attested");
});

test("观察模式不阻断 evaluateConfirmGate，不读取 proof_path，且 Prompt 投影与角色提示对齐", () => {
  const primarySha = sha256Hex("primary");
  const reviewRow = {
    id: randomUUID(),
    job_id: "review-job",
    job_type: "review",
    job_status: "succeeded",
    title: "独立复核",
    body_json: {
      description: "独立复核确认权限边界缺陷。",
      verification: {
        finding_id: FINDING_ID,
        evidence_kind: "review",
        outcome: "supports",
        subject_revision: "app@rev-1",
        expected: "应校验租户归属",
        actual: "未校验租户归属",
        attempted_refutation: ["核查中间件与控制器，均未发现租户归属断言"],
      },
    },
  };
  const testRowWithReusedControl = {
    id: randomUUID(),
    job_id: "test-job",
    job_type: "test",
    job_status: "succeeded",
    title: "动态复现（含观察模式未通过的对照检查）",
    body_json: {
      description: "动态实测跨租户读取成功。",
      verification: {
        finding_id: FINDING_ID,
        evidence_kind: "test",
        outcome: "supports",
        subject_revision: "app@rev-1",
        steps: ["发起跨租户请求"],
        expected: "HTTP 403",
        actual: "HTTP 200",
        artifact_refs: [{ uri: `jobs/test-job/attempts/a1/primary.txt`, sha256: primarySha }],
        attempted_refutation: ["以本人身份请求正常返回"],
        // 故意复用主测试附件，验证观察模式不阻断既有确认硬门
        control_check: {
          subject_revision: "app@rev-1",
          outcome: "supports",
          steps: ["发起对照请求"],
          expected: "HTTP 403",
          actual: "HTTP 403",
          artifact_refs: [{ uri: `jobs/test-job/attempts/a1/primary.txt`, sha256: primarySha }],
        },
      },
    },
  };

  const snapshot = buildEvidenceSnapshot([reviewRow, testRowWithReusedControl], "origin-job");
  const confirm = evaluateConfirmGate(snapshot, {
    findingId: FINDING_ID,
    subjectRevision: "app@rev-1",
    originJobId: "origin-job",
    findingProfile: "security.vulnerability",
    impact: {
      attacker_entry: "普通已登录租户 A",
      victim_resource: "租户 B 订单记录",
      impact_flow: "修改路径参数直接读取租户 B 敏感订单",
    },
  });
  assert.equal(confirm.ok, true, "观察模式下 control_check 不得阻断既有 evaluateConfirmGate 确认");

  // 纯人工只读边界：Verify Prompt 投影、角色策略与工具指南不把提交方 control_check 送入模型上下文，也不诱导新测试请求
  const projected = projectVerifyEvidenceForPrompt(snapshot);
  const testProjected = (projected.test as Array<Record<string, unknown>>)[0];
  assert.ok(testProjected);
  assert.equal("control_check" in testProjected, false);
  assert.equal("proof_path" in testProjected, false);

  // verificationIdentityWithControlCheck 保持省略与历史兼容，并能发现 control_check 篡改
  const baseVer = { finding_id: FINDING_ID, evidence_kind: "test", outcome: "supports", subject_revision: "app@rev-1" };
  assert.equal(
    verificationIdentityWithControlCheck(baseVer),
    verificationIdentityWithControlCheck({ ...baseVer, control_check: undefined }),
  );
  assert.notEqual(
    verificationIdentityWithControlCheck({
      ...baseVer,
      control_check: { subject_revision: "app@rev-1", outcome: "supports", steps: ["a"], expected: "e", actual: "a" },
    }),
    verificationIdentityWithControlCheck({
      ...baseVer,
      control_check: { subject_revision: "app@rev-1", outcome: "refutes", steps: ["a"], expected: "e", actual: "a" },
    }),
  );

  // 首期纯人工只读：角色策略与工具指南不增加提交引导，不改变确认与执行链路
  assert.doesNotMatch(runtimeEvidencePolicy("test"), /control_check/);
  assert.doesNotMatch(runtimeEvidencePolicy("verify"), /control_check/);
  assert.doesNotMatch(platformToolGuide(["emit_fact"]), /control_check/);
});

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PLATFORM_VERIFIER_SOURCE_ROLE, VulnologyEvidenceRequest } from "@deepsonar/shared-types";
import {
  extractQualifiedPlatformVerifierEvidence,
  isCasBlobSourcePath,
  mergeVulnologySources,
  splitVulnologySources,
  validateCasBlobBindingsForProject,
  verifyCasBlobSourcesAgainstAuthoritative,
} from "./vulnology-cas-anchor.js";
import type { VulnologyRequest } from "./vulnology-client.js";
import {
  applyVulnologyGateToConfirm,
  buildHostAutoVulnologyCandidate,
  evaluateVulnologyGate,
  resolveAuthoritativeVulnologyDigests,
} from "./vulnology-gate.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";

const PROJECT_ID = "00000000-0000-4000-8000-000000000101";
const FINDING_ID = "00000000-0000-4000-8000-000000000102";
const ORIGIN_JOB_ID = "00000000-0000-4000-8000-000000000103";
const VERIFIER_JOB_ID = "00000000-0000-4000-8000-000000000104";
const FACT_ID = "00000000-0000-4000-8000-000000000105";
const REV = "rev-cas-1";

const ATTACK_SHA = "a".repeat(64);
const CONTROL_SHA = "b".repeat(64);
const LOCAL_SHA = "c".repeat(64);
const FORGED_SHA = "f".repeat(64);

function makePassingGate(): {
  gate: FactFirstGateResult;
  strategy: VerificationStrategyDecision;
} {
  const gate: FactFirstGateResult = {
    ok: true,
    result: "passed",
    missing: [],
    reasons: [],
    used_fact_ids: [FACT_ID],
  };
  const strategy: VerificationStrategyDecision = {
    strategy_id: "fact_first",
    strategy_version: 1,
    ok: true,
    result: "passed",
    required_missing: [],
    advisory_missing: [],
    reasons: [],
    used_fact_ids: [FACT_ID],
    confirm_reason: "fact_first_v1_passed",
    require_evidence_pair: false,
    gate,
  };
  return { gate, strategy };
}

function makeQualifiedPlatformVerifierRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    node_id: FACT_ID,
    finding_id: FINDING_ID,
    job_id: VERIFIER_JOB_ID,
    job_type: PLATFORM_VERIFIER_SOURCE_ROLE,
    job_status: "succeeded",
    source_job_id: VERIFIER_JOB_ID,
    source_role: PLATFORM_VERIFIER_SOURCE_ROLE,
    evidence_kind: "test",
    outcome: "supports",
    subject_revision: REV,
    expected: "attack triggers differential response; control does not",
    actual: "attack_status=200, control_status=403, digest_diff=true",
    content_readable: true,
    artifact_refs: [
      { uri: `cas://sha256/${ATTACK_SHA}`, sha256: ATTACK_SHA },
      { uri: `cas://sha256/${CONTROL_SHA}`, sha256: CONTROL_SHA },
    ],
    observed_content_digests: {
      [`cas://sha256/${ATTACK_SHA}`]: ATTACK_SHA,
      [`cas://sha256/${CONTROL_SHA}`]: CONTROL_SHA,
    },
    deterministic_verification: {
      v: 1,
      verifier: PLATFORM_VERIFIER_SOURCE_ROLE,
      oracle_kind: "differential_response",
      runtime_image_key: "deepsonar-kali-minimal",
      spec_sha256: "d".repeat(64),
      attack_exit_code: 0,
      control_exit_code: 0,
      attack_sha256: ATTACK_SHA,
      control_sha256: CONTROL_SHA,
      differential_digest: "0123456789abcdef0123456789abcdef",
      control_baseline_verified: true,
      authorization_verified: true,
      passed: true,
      error_codes: [],
    },
    ...overrides,
  };
}

test("shared-types VulnologyEvidenceRequest: 放行合法 cas://sha256/<64hex> 且严格拒绝路径穿越", () => {
  assert.equal(
    VulnologyEvidenceRequest.safeParse({
      rule: "finding.gate",
      sources: [
        { path: `cas://sha256/${ATTACK_SHA}`, sha256: ATTACK_SHA },
        { path: `cas-blob://sha256/${CONTROL_SHA}`, sha256: CONTROL_SHA },
      ],
      evidence: { in_scope: true },
    }).success,
    true,
  );
  for (const badPath of ["cas://sha256/../etc/passwd", "cas-blob://../secret", "../src/a.c", "/etc/passwd"]) {
    assert.equal(
      VulnologyEvidenceRequest.safeParse({
        rule: "finding.gate",
        sources: [{ path: badPath, sha256: ATTACK_SHA }],
        evidence: { in_scope: true },
      }).success,
      false,
      `必须拒绝非法路径: ${badPath}`,
    );
  }
});

test("CAS Blob 路径识别、拆分与权威摘要校验覆盖全部状态分支", () => {
  assert.equal(isCasBlobSourcePath(`cas://sha256/${ATTACK_SHA}`), true);
  assert.equal(isCasBlobSourcePath(`cas-blob://sha256/${CONTROL_SHA}`), true);
  assert.equal(isCasBlobSourcePath("cas-blob://artifacts/http.bin"), true);
  assert.equal(isCasBlobSourcePath("src/app.ts"), false);

  const { localSources, casSources } = splitVulnologySources([
    { path: "src/app.ts", sha256: LOCAL_SHA, start_byte: 0, end_byte: 64 },
    { path: `cas://sha256/${ATTACK_SHA}`, sha256: ATTACK_SHA },
    { path: `cas-blob://sha256/${CONTROL_SHA}`, sha256: CONTROL_SHA },
  ]);
  assert.equal(localSources.length, 1);
  assert.equal(casSources.length, 2);

  assert.equal(verifyCasBlobSourcesAgainstAuthoritative([], new Set([ATTACK_SHA])).status, "none");
  assert.equal(
    verifyCasBlobSourcesAgainstAuthoritative(casSources, new Set()).status,
    "authoritative_unavailable",
  );
  assert.equal(
    verifyCasBlobSourcesAgainstAuthoritative(casSources, new Set([ATTACK_SHA])).status,
    "digest_mismatch",
  );
  // 路径内嵌摘要与 sha256 字段不一致必须 fail closed
  assert.equal(
    verifyCasBlobSourcesAgainstAuthoritative(
      [{ path: `cas://sha256/${ATTACK_SHA}`, sha256: CONTROL_SHA }],
      new Set([ATTACK_SHA, CONTROL_SHA]),
    ).status,
    "digest_mismatch",
  );
  const anchored = verifyCasBlobSourcesAgainstAuthoritative(
    casSources,
    new Set([ATTACK_SHA, CONTROL_SHA]),
  );
  assert.equal(anchored.status, "anchored");
  assert.equal(anchored.verified_sources.length, 2);
  assert.equal(anchored.verified_sources[0]?.sha256, ATTACK_SHA);
  assert.equal(anchored.verified_sources[1]?.sha256, CONTROL_SHA);
});

test("黑盒 platform_verifier Fact + cas://sha256/... + 匹配权威清单 -> proved 且调用 Lean 时省略 sources 键", async () => {
  const row = makeQualifiedPlatformVerifierRow();
  const built = buildHostAutoVulnologyCandidate(
    { id: FINDING_ID, job_id: ORIGIN_JOB_ID, profile: "security.vulnerability", severity: "medium", summary: "diff confirmed" },
    [row],
    { originJobId: ORIGIN_JOB_ID, subjectRevision: REV, qualifiedFactIds: [FACT_ID] },
  );
  assert.ok(built.candidate);
  assert.equal(built.candidate.request_source, "host_auto_policy");
  assert.equal(built.candidate.request?.evidence.platform_verifier_passed, true);
  assert.equal(built.candidate.request?.evidence.oracle_kind, "differential_response");
  assert.equal(built.candidate.request?.evidence.control_baseline_verified, true);
  assert.equal(built.candidate.request?.evidence.authorization_verified, true);
  assert.equal(built.candidate.request?.evidence.attack_sha256, ATTACK_SHA);
  assert.equal(built.candidate.request?.evidence.control_sha256, CONTROL_SHA);
  assert.deepEqual(
    built.candidate.request?.sources?.map((s) => ("path" in s ? s.path : s.blob_uri)),
    [`cas://sha256/${ATTACK_SHA}`, `cas://sha256/${CONTROL_SHA}`],
  );

  let capturedReq: VulnologyRequest | null = null;
  const { gate, strategy } = makePassingGate();
  const audit = await applyVulnologyGateToConfirm(
    { id: FINDING_ID, job_id: ORIGIN_JOB_ID, profile: "security.vulnerability", severity: "medium", summary: "diff confirmed" },
    { review: [], test: [row], facts: [row] },
    gate,
    strategy,
    {
      enabled: true,
      enforce: true,
      autoRequest: true,
      subjectRevision: REV,
      originJobId: ORIGIN_JOB_ID,
      authoritativeFrozenDigests: [ATTACK_SHA, CONTROL_SHA],
      client: {
        async verify(req) {
          capturedReq = req;
          return {
            verdict: "proved",
            rule: "finding.gate",
            reportable: true,
            lifted_parents: [],
            failed_gates: [],
            axioms: ["propext"],
            verified_sources: [],
            elapsed_ms: 1.5,
          };
        },
      },
    },
  );
  assert.ok(capturedReq);
  assert.equal("sources" in (capturedReq as Record<string, unknown>), false, "仅含 CAS 来源时必须省略 sources 键");
  assert.equal(audit.status, "proved");
  assert.equal(audit.formal_verified, true);
  assert.equal(audit.sources_anchored, true);
  assert.equal(audit.artifact_anchored, true);
  assert.equal(audit.blocking, false);
  assert.equal(audit.verified_sources.length, 2);
  assert.deepEqual(
    audit.verified_sources.map((s) => s.path),
    [`cas://sha256/${ATTACK_SHA}`, `cas://sha256/${CONTROL_SHA}`],
  );
  assert.equal(strategy.ok, true);
});

test("混合本地源码 + CAS Blob 双锚定：全匹配 proved，任一不匹配 rejected", async () => {
  const mixedSources = [
    { path: "src/vuln.c", sha256: LOCAL_SHA, start_byte: 0, end_byte: 32 },
    { path: `cas://sha256/${ATTACK_SHA}`, sha256: ATTACK_SHA },
  ];
  const makeRow = () => ({
    node_id: FACT_ID,
    finding_id: FINDING_ID,
    job_id: VERIFIER_JOB_ID,
    job_type: "review",
    job_status: "succeeded",
    source_job_id: VERIFIER_JOB_ID,
    outcome: "supports",
    subject_revision: REV,
    vulnology: {
      rule: "CWE-125",
      sources: mixedSources,
      evidence: { in_scope: true, extent: 16, offset: 20, op: "read" },
    },
  });

  // 1. 全匹配 -> proved 且合并本地与 CAS verified_sources
  {
    let seenSources: unknown = null;
    const audit = await evaluateVulnologyGate(
      { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
      [makeRow()],
      {
        enabled: true,
        enforce: true,
        subjectRevision: REV,
        originJobId: ORIGIN_JOB_ID,
        authoritativeFrozenDigests: [LOCAL_SHA, ATTACK_SHA],
        client: {
          async verify(req) {
            seenSources = req.sources;
            return {
              verdict: "proved",
              rule: "CWE-125",
              reportable: true,
              lifted_parents: ["CWE-119"],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [{ path: "src/vuln.c", sha256: LOCAL_SHA, start_byte: 0, end_byte: 32, byte_count: 32 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    );
    assert.deepEqual(seenSources, [mixedSources[0]], "只向 Lean 4 传递本地工作区文件来源");
    assert.equal(audit.status, "proved");
    assert.equal(audit.formal_verified, true);
    assert.equal(audit.sources_anchored, true);
    assert.equal(audit.artifact_anchored, true);
    assert.equal(audit.verified_sources.length, 2);
  }

  // 2. CAS 不匹配 -> rejected (Vulnology.unfrozen_source_digest)
  {
    const audit = await evaluateVulnologyGate(
      { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
      [makeRow()],
      {
        enabled: true,
        enforce: true,
        subjectRevision: REV,
        originJobId: ORIGIN_JOB_ID,
        authoritativeFrozenDigests: [LOCAL_SHA],
        client: {
          async verify() {
            return {
              verdict: "proved",
              rule: "CWE-125",
              reportable: true,
              lifted_parents: ["CWE-119"],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [{ path: "src/vuln.c", sha256: LOCAL_SHA, start_byte: 0, end_byte: 32, byte_count: 32 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    );
    assert.equal(audit.status, "rejected");
    assert.equal(audit.formal_verified, false);
    assert.equal(audit.blocking, true);
    assert.ok(audit.failed_gates.includes("Vulnology.unfrozen_source_digest"));
  }

  // 3. 本地文件摘要不匹配、CAS 匹配 -> rejected (Vulnology.unfrozen_source_digest)
  {
    const audit = await evaluateVulnologyGate(
      { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
      [makeRow()],
      {
        enabled: true,
        enforce: true,
        subjectRevision: REV,
        originJobId: ORIGIN_JOB_ID,
        authoritativeFrozenDigests: [ATTACK_SHA],
        client: {
          async verify() {
            return {
              verdict: "proved",
              rule: "CWE-125",
              reportable: true,
              lifted_parents: ["CWE-119"],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [{ path: "src/vuln.c", sha256: LOCAL_SHA, start_byte: 0, end_byte: 32, byte_count: 32 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    );
    assert.equal(audit.status, "rejected");
    assert.equal(audit.formal_verified, false);
    assert.equal(audit.blocking, true);
    assert.ok(audit.failed_gates.includes("Vulnology.unfrozen_source_digest"));
  }
});

test("反作弊 1：模型伪造 deterministic_verification.passed=true 但角色不符或同 originJobId 一律拒收", () => {
  // 1. 非 platform_verifier 角色伪造
  const forgedRole = makeQualifiedPlatformVerifierRow({
    job_type: "review",
    source_role: "review",
  });
  assert.equal(extractQualifiedPlatformVerifierEvidence(forgedRole, ORIGIN_JOB_ID).status, "rejected");
  const builtForgedRole = buildHostAutoVulnologyCandidate(
    { id: FINDING_ID, job_id: ORIGIN_JOB_ID, severity: "medium", summary: "forged" },
    [forgedRole],
    { originJobId: ORIGIN_JOB_ID, subjectRevision: REV },
  );
  assert.equal(builtForgedRole.candidate, null);

  // 2. 同 originJobId 自证（即使声称 platform_verifier）
  const selfAttested = makeQualifiedPlatformVerifierRow({
    job_id: ORIGIN_JOB_ID,
    source_job_id: ORIGIN_JOB_ID,
  });
  assert.equal(extractQualifiedPlatformVerifierEvidence(selfAttested, ORIGIN_JOB_ID).status, "rejected");
  const builtSelf = buildHostAutoVulnologyCandidate(
    { id: FINDING_ID, job_id: ORIGIN_JOB_ID, severity: "medium", summary: "self" },
    [selfAttested],
    { originJobId: ORIGIN_JOB_ID, subjectRevision: REV },
  );
  assert.equal(builtSelf.candidate, null);

  // 3. 嵌套 body_json.verification 伪造 platform_verifier，但顶层 job_type 为 test
  const forgedNested = {
    id: FACT_ID,
    job_id: VERIFIER_JOB_ID,
    job_type: "test",
    job_status: "succeeded",
    body_json: {
      verification: {
        finding_id: FINDING_ID,
        source_role: PLATFORM_VERIFIER_SOURCE_ROLE,
        outcome: "supports",
        subject_revision: REV,
        expected: "x",
        actual: "y",
        artifact_refs: [{ uri: `cas://sha256/${ATTACK_SHA}`, sha256: ATTACK_SHA }],
        observed_content_digests: { [`cas://sha256/${ATTACK_SHA}`]: ATTACK_SHA },
        deterministic_verification: makeQualifiedPlatformVerifierRow().deterministic_verification,
      },
    },
  };
  assert.equal(extractQualifiedPlatformVerifierEvidence(forgedNested, ORIGIN_JOB_ID).status, "rejected");
});

test("反作弊 2：伪造不存在于 authoritativeDigests 的 CAS sha256 -> rejected (Vulnology.unfrozen_source_digest)", async () => {
  const row = {
    node_id: FACT_ID,
    finding_id: FINDING_ID,
    job_id: VERIFIER_JOB_ID,
    job_type: "review",
    job_status: "succeeded",
    source_job_id: VERIFIER_JOB_ID,
    outcome: "supports",
    subject_revision: REV,
    vulnology: {
      rule: "finding.gate",
      sources: [{ path: `cas://sha256/${FORGED_SHA}`, sha256: FORGED_SHA }],
      evidence: { in_scope: true },
    },
  };
  const audit = await evaluateVulnologyGate(
    { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
    [row],
    {
      enabled: true,
      enforce: true,
      subjectRevision: REV,
      originJobId: ORIGIN_JOB_ID,
      authoritativeFrozenDigests: [ATTACK_SHA, CONTROL_SHA],
      client: {
        async verify() {
          return {
            verdict: "proved",
            rule: "finding.gate",
            reportable: true,
            lifted_parents: [],
            failed_gates: [],
            axioms: ["propext"],
            verified_sources: [],
            elapsed_ms: 0.8,
          };
        },
      },
    },
  );
  assert.equal(audit.status, "rejected");
  assert.equal(audit.formal_verified, false);
  assert.equal(audit.blocking, true);
  assert.ok(audit.failed_gates.includes("Vulnology.unfrozen_source_digest"));
});

test("缺少权威清单时诚实落 deduction_only 且不伪造 formal_verified", async () => {
  const row = makeQualifiedPlatformVerifierRow();
  const audit = await evaluateVulnologyGate(
    { id: FINDING_ID, job_id: ORIGIN_JOB_ID, severity: "medium", summary: "diff confirmed" },
    [row],
    {
      enabled: true,
      enforce: true,
      autoRequest: true,
      subjectRevision: REV,
      originJobId: ORIGIN_JOB_ID,
      authoritativeFrozenDigests: [],
      client: {
        async verify() {
          return {
            verdict: "proved",
            rule: "finding.gate",
            reportable: true,
            lifted_parents: [],
            failed_gates: [],
            axioms: ["propext"],
            verified_sources: [],
            elapsed_ms: 0.7,
          };
        },
      },
    },
  );
  assert.equal(audit.status, "deduction_only");
  assert.equal(audit.formal_verified, false);
  assert.equal(audit.blocking, false);
  assert.ok(audit.failed_gates.includes("Vulnology.authoritative_anchor_unavailable"));
});

test("resolveAuthoritativeVulnologyDigests 追加严格限定 platform_verifier 实测摘要查询并合并去重", async () => {
  const queries: string[] = [];
  const mockTx = async (parts: TemplateStringsArray) => {
    queries.push(parts.join("?"));
    if (queries.length === 1) {
      return [{ content_sha256: LOCAL_SHA }];
    }
    return [{ content_sha256: ATTACK_SHA.toUpperCase() }, { content_sha256: LOCAL_SHA }, { content_sha256: "invalid" }];
  };
  const digests = await resolveAuthoritativeVulnologyDigests(mockTx, PROJECT_ID, {
    findingId: FINDING_ID,
    factId: FACT_ID,
    sourceJobId: VERIFIER_JOB_ID,
    subjectRevision: REV,
  });
  assert.equal(queries.length, 2);
  assert.match(queries[1]!, /n\.id = \?::uuid/);
  assert.match(queries[1]!, /n\.node_type = 'fact'/);
  assert.match(queries[1]!, /n\.job_id = \?::uuid/);
  assert.match(queries[1]!, /j\.status = 'succeeded'/);
  assert.match(queries[1]!, /source_role' = 'platform_verifier'/);
  assert.match(queries[1]!, /verifier' = 'platform_verifier'/);
  assert.match(queries[1]!, /passed'\)::boolean = true/);
  assert.match(queries[1]!, /control_baseline_verified'\)::boolean = true/);
  assert.match(queries[1]!, /authorization_verified'\)::boolean = true/);
  assert.match(queries[1]!, /jsonb_typeof\(.*observed_content_digests'\) = 'object'/);
  assert.deepEqual(digests, [LOCAL_SHA, ATTACK_SHA]);
});

test("#1865 cas_blob 隔离：跨项目、未授权/已撤销摘要、非法 URI/暂存后缀与符号链接均在 IPC 前拒绝且不泄漏存在性", async () => {
  const otherProjectId = "00000000-0000-4000-8000-000000000999";
  const assetId = "00000000-0000-4000-8000-000000000222";
  const trafficSameProjectUri = `traffic-evidence/${PROJECT_ID}/${assetId}/${ATTACK_SHA.slice(0, 2)}/${ATTACK_SHA}`;
  const trafficOtherProjectUri = `traffic-evidence/${otherProjectId}/${assetId}/${ATTACK_SHA.slice(0, 2)}/${ATTACK_SHA}`;
  const sharedAssetUri = `shared-assets/sha256/${CONTROL_SHA.slice(0, 2)}/${CONTROL_SHA}`;

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "ds-cas-isolation-"));
  const blobDir = path.join(tmpRoot, "blobs");
  const outsideDir = path.join(tmpRoot, "outside");
  try {
    mkdirSync(path.dirname(path.join(blobDir, sharedAssetUri)), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "secret.bin");
    writeFileSync(outsideFile, "secret");
    symlinkSync(outsideFile, path.join(blobDir, sharedAssetUri));

    // splitVulnologySources 与 mergeVulnologySources 兼容 cas_blob（无 .path）
    const split = splitVulnologySources([
      { path: "src/app.ts", sha256: LOCAL_SHA },
      { path: `cas://sha256/${ATTACK_SHA}`, sha256: ATTACK_SHA },
      { kind: "cas_blob", blob_uri: trafficSameProjectUri, sha256: ATTACK_SHA },
    ]);
    assert.equal(split.localSources.length, 1);
    assert.equal(split.casSources.length, 1);
    assert.equal(split.casBlobSources.length, 1);
    const merged = mergeVulnologySources(split.casBlobSources, split.casBlobSources);
    assert.equal(merged?.length, 1);

    const makeCasBlobRow = (sources: Array<Record<string, unknown>>) => ({
      node_id: FACT_ID,
      finding_id: FINDING_ID,
      job_id: VERIFIER_JOB_ID,
      job_type: "review",
      job_status: "succeeded",
      source_job_id: VERIFIER_JOB_ID,
      outcome: "supports",
      subject_revision: REV,
      vulnology: {
        rule: "platform.oracle",
        sources,
        evidence: { in_scope: true },
      },
    });

    const cases: Array<{
      name: string;
      projectId: string | null;
      sources: Array<Record<string, unknown>>;
      authoritative: string[];
      expectedGate: string;
    }> = [
      {
        name: "跨项目 traffic-evidence 拒绝",
        projectId: PROJECT_ID,
        sources: [{ kind: "cas_blob", blob_uri: trafficOtherProjectUri, sha256: ATTACK_SHA }],
        authoritative: [ATTACK_SHA],
        expectedGate: "SourceBinding.verification_failed",
      },
      {
        name: "缺少 projectId 访问 traffic-evidence 拒绝",
        projectId: null,
        sources: [{ kind: "cas_blob", blob_uri: trafficSameProjectUri, sha256: ATTACK_SHA }],
        authoritative: [ATTACK_SHA],
        expectedGate: "SourceBinding.verification_failed",
      },
      {
        name: "未授权或已撤销摘要（不在权威清单）拒绝",
        projectId: PROJECT_ID,
        sources: [{ kind: "cas_blob", blob_uri: trafficSameProjectUri, sha256: ATTACK_SHA }],
        authoritative: [CONTROL_SHA],
        expectedGate: "Vulnology.unfrozen_source_digest",
      },
      {
        name: "blobDir 下符号链接拒绝",
        projectId: PROJECT_ID,
        sources: [{ kind: "cas_blob", blob_uri: sharedAssetUri, sha256: CONTROL_SHA }],
        authoritative: [CONTROL_SHA],
        expectedGate: "SourceBinding.verification_failed",
      },
    ];

    // 纵深防御：即使绕过 Zod schema，内核 validateCasBlobBindingsForProject 也必须拒绝路径穿越、反斜杠与暂存后缀
    for (const badUri of [
      `shared-assets/sha256/../${ATTACK_SHA}`,
      `shared-assets\\sha256\\${ATTACK_SHA.slice(0, 2)}\\${ATTACK_SHA}`,
      `${trafficSameProjectUri}.${ASSET_UUID_STAGING}`,
    ]) {
      const rejected = validateCasBlobBindingsForProject(
        [{ kind: "cas_blob", blob_uri: badUri, sha256: ATTACK_SHA }],
        { projectId: PROJECT_ID, authoritativeDigests: new Set([ATTACK_SHA]), blobDir },
      );
      assert.equal(rejected.status, "security_rejected", badUri);
      assert.equal(rejected.failed_gate, "SourceBinding.verification_failed", badUri);
    }

    // 经由 evaluateVulnologyGate（关闭 autoRequest 避免回退到无来源推导）时，非法 URI 被 schema 拒收且 0 次 IPC
    for (const badUri of [
      `shared-assets/sha256/../${ATTACK_SHA}`,
      `${trafficSameProjectUri}.${ASSET_UUID_STAGING}`,
    ]) {
      let badIpcCalls = 0;
      const audit = await evaluateVulnologyGate(
        { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
        [makeCasBlobRow([{ kind: "cas_blob", blob_uri: badUri, sha256: ATTACK_SHA }])],
        {
          enabled: true,
          autoRequest: false,
          enforce: true,
          projectId: PROJECT_ID,
          blobDir,
          subjectRevision: REV,
          originJobId: ORIGIN_JOB_ID,
          authoritativeFrozenDigests: [ATTACK_SHA],
          client: {
            async verify() {
              badIpcCalls += 1;
              return {
                verdict: "proved",
                rule: "platform.oracle",
                lifted_parents: [],
                failed_gates: [],
                axioms: ["propext"],
                verified_sources: [],
                elapsed_ms: 0.1,
              };
            },
          },
        },
      );
      assert.equal(badIpcCalls, 0, `${badUri}: 不得进入 IPC`);
      assert.equal(audit.formal_verified, false, badUri);
      assert.equal(audit.status, "skipped_no_request", badUri);
    }

    for (const c of cases) {
      let ipcCalls = 0;
      const audit = await evaluateVulnologyGate(
        { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
        [makeCasBlobRow(c.sources)],
        {
          enabled: true,
          enforce: true,
          projectId: c.projectId,
          blobDir,
          subjectRevision: REV,
          originJobId: ORIGIN_JOB_ID,
          authoritativeFrozenDigests: c.authoritative,
          client: {
            async verify() {
              ipcCalls += 1;
              return {
                verdict: "proved",
                rule: "platform.oracle",
                lifted_parents: [],
                failed_gates: [],
                axioms: ["propext"],
                verified_sources: [],
                elapsed_ms: 0.1,
              };
            },
          },
        },
      );
      assert.equal(ipcCalls, 0, `${c.name}: 必须在 IPC 前拦截`);
      assert.equal(audit.status, "rejected", c.name);
      assert.equal(audit.formal_verified, false, c.name);
      assert.equal(audit.blocking, true, c.name);
      assert.ok(audit.failed_gates.includes(c.expectedGate), `${c.name}: 期望 gate=${c.expectedGate}, 实际=${audit.failed_gates.join(",")}`);
      // 不泄漏跨项目/外部路径或具体存在性
      assert.doesNotMatch(audit.error ?? "", new RegExp(otherProjectId));
      assert.doesNotMatch(audit.error ?? "", /ENOENT|exists|secret\.bin/i);
    }

    // 缺少权威清单时：剥离 cas_blob（不向 Lean 4 透传磁盘路径），并诚实落 deduction_only
    let seenEmptyAuthReq: VulnologyRequest | null = null;
    const emptyAuthAudit = await evaluateVulnologyGate(
      { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
      [makeCasBlobRow([{ kind: "cas_blob", blob_uri: trafficSameProjectUri, sha256: ATTACK_SHA }])],
      {
        enabled: true,
        enforce: true,
        projectId: PROJECT_ID,
        blobDir,
        subjectRevision: REV,
        originJobId: ORIGIN_JOB_ID,
        authoritativeFrozenDigests: [],
        client: {
          async verify(req) {
            seenEmptyAuthReq = req;
            return {
              verdict: "proved",
              rule: "platform.oracle",
              lifted_parents: [],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [],
              elapsed_ms: 0.2,
            };
          },
        },
      },
    );
    assert.ok(seenEmptyAuthReq);
    assert.equal("sources" in (seenEmptyAuthReq as Record<string, unknown>), false);
    assert.equal(emptyAuthAudit.status, "deduction_only");
    assert.equal(emptyAuthAudit.formal_verified, false);
    assert.ok(emptyAuthAudit.failed_gates.includes("Vulnology.authoritative_anchor_unavailable"));

    // 独立直接测试 validateCasBlobBindingsForProject 正常同项目命中
    const ok = validateCasBlobBindingsForProject(
      [{ kind: "cas_blob", blob_uri: trafficSameProjectUri, sha256: ATTACK_SHA }],
      { projectId: PROJECT_ID, authoritativeDigests: new Set([ATTACK_SHA]), blobDir },
    );
    assert.equal(ok.status, "anchored");
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const ASSET_UUID_STAGING = "00000000-0000-4000-8000-000000000333";

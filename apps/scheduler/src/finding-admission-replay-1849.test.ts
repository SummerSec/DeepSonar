/**
 * #1849 离线脱敏夹具回放与撤销回归测试（接入 `ci:unit:verify-eligibility`）。
 * 覆盖四类硬门槛：
 * 1) 仅含信息类/公开健康检查（如 `/api/health`）误报夹具的拦截率 >= 95%（目标 100%）；
 * 2) 具备可定位实证与实测影响的真实高危 Finding 漏放率 = 0%；
 * 3) 伪造布尔值、伪造 CAS SHA-256、同 `originJobId` 自证 100% 拒收；
 * 4) 运行期 Skill 撤销返回 `KNOWLEDGE_REVOKED`，且带真证据的 `emit_finding` 准入不受阻断（零死循环）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PLATFORM_VERIFIER_SOURCE_ROLE } from "@deepsonar/shared-types";
import { evaluateFindingCandidateEvidenceGate, evaluateImpactForConfirm } from "./finding-impact.js";
import { pullFrozenJobSkill, type FrozenJobSkillCatalog } from "./job-skill-catalog.js";
import { extractQualifiedPlatformVerifierEvidence } from "./vulnology-cas-anchor.js";
import { evaluateVulnologyGate } from "./vulnology-gate.js";

const PROJECT_ID = "00000000-0000-4000-8000-000000000849";
const FINDING_ID = "00000000-0000-4000-8000-000000000850";
const ORIGIN_JOB_ID = "00000000-0000-4000-8000-000000000851";
const VERIFIER_JOB_ID = "00000000-0000-4000-8000-000000000852";
const FACT_ID = "00000000-0000-4000-8000-000000000853";
const SOURCE_ID = "00000000-0000-4000-8000-000000000854";
const REV = "rev-replay-1849";

const REAL_SHA = "1".repeat(64);
const CONTROL_SHA = "2".repeat(64);
const FORGED_SHA = "e".repeat(64);

test("#1849 离线回放：信息类与公开 /api/health 误报拦截率 >= 95% 且真实高危漏放率 = 0%", () => {
  const falsePositiveFixtures = [
    {
      name: "公开 /api/health 仅潜在风险",
      profile: "security.vulnerability",
      evidence_refs: ["GET /api/health -> 200 ok"],
      impact: { potential_impact: "攻击者可能探测服务存活状态" },
    },
    {
      name: "公开 /api/health 无 impact",
      profile: "security.vulnerability",
      evidence_refs: ["asset:00000000-0000-4000-8000-000000000100"],
      impact: undefined,
    },
    {
      name: "弱信号占位符 banner",
      profile: "security.vulnerability",
      evidence_refs: ["banner", "status=200"],
      impact: { observed_impact: "可见响应头版本信息" },
    },
    {
      name: "仅推测性 potential_impact",
      profile: "security.vulnerability",
      evidence_refs: ["src/routes/health.ts:12"],
      impact: { potential_impact: "如果未来暴露内部状态可能存在信息泄露" },
    },
    {
      name: "缺失 evidence_refs",
      profile: "security.vulnerability",
      evidence_refs: [],
      impact: { observed_impact: "健康检查接口无需认证" },
    },
  ];

  let blockedCount = 0;
  for (const fixture of falsePositiveFixtures) {
    const admission = evaluateFindingCandidateEvidenceGate({
      profile: fixture.profile,
      evidence_refs: fixture.evidence_refs,
      impact: fixture.impact,
    });
    const confirmImpact = evaluateImpactForConfirm(fixture.profile, fixture.impact);
    if (!admission.ok || !confirmImpact.ok) blockedCount += 1;
  }
  const interceptRate = blockedCount / falsePositiveFixtures.length;
  assert.ok(interceptRate >= 0.95, `误报拦截率应 >= 95%，实际 ${(interceptRate * 100).toFixed(1)}%`);
  assert.equal(interceptRate, 1);

  const realHighSeverityFixtures = [
    {
      name: "真实越权读取其他租户记录",
      profile: "security.vulnerability",
      evidence_refs: [
        "fact:00000000-0000-4000-8000-000000000901",
        "apps/api/src/orders/controller.ts:88",
      ],
      impact: {
        observed_impact: "普通用户 A 使用自身令牌成功读取用户 B 的订单详情（HTTP 200），阴性对照返回 HTTP 403",
        severity_rationale: "基于 observed_impact：跨租户越权直接泄露完整订单记录",
      },
    },
    {
      name: "真实越界读取解析器崩溃",
      profile: "security.vulnerability",
      evidence_refs: ["src/parser/frame.c:142", "asset:00000000-0000-4000-8000-000000000902"],
      impact: {
        observed_impact: "畸形帧触发 ASan heap-buffer-overflow 读取 16 字节，正常基线帧退出码 0",
        severity_rationale: "基于 observed_impact：可复现堆越界读取导致进程崩溃",
      },
    },
  ];

  let missedCount = 0;
  for (const fixture of realHighSeverityFixtures) {
    const admission = evaluateFindingCandidateEvidenceGate({
      profile: fixture.profile,
      evidence_refs: fixture.evidence_refs,
      impact: fixture.impact,
    });
    const confirmImpact = evaluateImpactForConfirm(fixture.profile, fixture.impact);
    if (!admission.ok || !confirmImpact.ok) missedCount += 1;
  }
  assert.equal(missedCount, 0, "真实高危 Finding 漏放率必须为 0%");
});

test("#1849 离线回放：伪造布尔值、伪造 CAS SHA-256 与同 originJobId 自证 100% 拒收", async () => {
  const baseDet = {
    v: 1,
    verifier: PLATFORM_VERIFIER_SOURCE_ROLE,
    oracle_kind: "differential_response",
    runtime_image_key: "deepsonar-kali-minimal",
    spec_sha256: "d".repeat(64),
    attack_exit_code: 0,
    control_exit_code: 0,
    attack_sha256: REAL_SHA,
    control_sha256: CONTROL_SHA,
    differential_digest: "0123456789abcdef0123456789abcdef",
    control_baseline_verified: true,
    authorization_verified: true,
    passed: true,
    error_codes: [],
  };

  // 1. 伪造 passed=true 但非 platform_verifier 角色
  const forgedRole = extractQualifiedPlatformVerifierEvidence(
    {
      node_id: FACT_ID,
      finding_id: FINDING_ID,
      job_id: VERIFIER_JOB_ID,
      job_type: "review",
      job_status: "succeeded",
      source_job_id: VERIFIER_JOB_ID,
      source_role: "review",
      outcome: "supports",
      subject_revision: REV,
      deterministic_verification: baseDet,
    },
    ORIGIN_JOB_ID,
  );
  assert.equal(forgedRole.status, "rejected");

  // 2. 同 originJobId 自证
  const selfAttested = extractQualifiedPlatformVerifierEvidence(
    {
      node_id: FACT_ID,
      finding_id: FINDING_ID,
      job_id: ORIGIN_JOB_ID,
      job_type: PLATFORM_VERIFIER_SOURCE_ROLE,
      job_status: "succeeded",
      source_job_id: ORIGIN_JOB_ID,
      source_role: PLATFORM_VERIFIER_SOURCE_ROLE,
      outcome: "supports",
      subject_revision: REV,
      deterministic_verification: baseDet,
    },
    ORIGIN_JOB_ID,
  );
  assert.equal(selfAttested.status, "rejected");

  // 3. 伪造不在权威清单中的 CAS SHA-256（旧式 cas:// 与结构化 cas_blob 双测）
  for (const sources of [
    [{ path: `cas://sha256/${FORGED_SHA}`, sha256: FORGED_SHA }],
    [{ kind: "cas_blob" as const, blob_uri: `shared-assets/sha256/${FORGED_SHA.slice(0, 2)}/${FORGED_SHA}`, sha256: FORGED_SHA }],
  ]) {
    const audit = await evaluateVulnologyGate(
      { id: FINDING_ID, job_id: ORIGIN_JOB_ID },
      [
        {
          node_id: FACT_ID,
          finding_id: FINDING_ID,
          job_id: VERIFIER_JOB_ID,
          job_type: "review",
          job_status: "succeeded",
          source_job_id: VERIFIER_JOB_ID,
          outcome: "supports",
          subject_revision: REV,
          vulnology: { rule: "finding.gate", sources, evidence: { in_scope: true } },
        },
      ],
      {
        enabled: true,
        enforce: true,
        projectId: PROJECT_ID,
        subjectRevision: REV,
        originJobId: ORIGIN_JOB_ID,
        authoritativeFrozenDigests: [REAL_SHA, CONTROL_SHA],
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
              elapsed_ms: 0.5,
            };
          },
        },
      },
    );
    assert.equal(audit.status, "rejected");
    assert.equal(audit.formal_verified, false);
    assert.ok(audit.failed_gates.includes("Vulnology.unfrozen_source_digest"));
  }
});

test("#1849 运行期 Skill 撤销返回 KNOWLEDGE_REVOKED 且不阻塞真证据 emit_finding", () => {
  const selector = `${SOURCE_ID}:skills/audit-check`;
  const frozen: FrozenJobSkillCatalog = {
    schema: "deepsonar.job-skill-catalog/v1",
    project_id: PROJECT_ID,
    catalog_hash: REAL_SHA,
    sources: [
      {
        source_instance_id: "00000000-0000-4000-8000-000000000855",
        source_id: SOURCE_ID,
        name: "external-audit-skills",
        manifest_hash: REAL_SHA,
        module_count: 1,
        commit_sha: null,
        content_hash: REAL_SHA,
        source_revocation_epoch: "1",
        project_revocation_epoch: "1",
      },
    ],
    extensions: [],
  };
  const pullResult = pullFrozenJobSkill(frozen, [], selector, REAL_SHA);
  assert.equal(pullResult.ok, false);
  if (!pullResult.ok) {
    assert.equal(pullResult.error_code, "KNOWLEDGE_REVOKED");
  }

  // 即使依赖的外部 Skill 已被撤销，带真实可定位证据的 emit_finding 准入仍正常放行（零循环阻断）
  const emitAdmission = evaluateFindingCandidateEvidenceGate({
    profile: "security.vulnerability",
    evidence_refs: ["fact:00000000-0000-4000-8000-000000000909", "src/auth/token.ts:44"],
    impact: {
      observed_impact: "重放已失效令牌仍返回 HTTP 200 并签发会话",
      severity_rationale: "基于 observed_impact：可直接接管会话",
    },
  });
  assert.equal(emitAdmission.ok, true);
});

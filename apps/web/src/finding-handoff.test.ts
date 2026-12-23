import assert from "node:assert/strict";
import test from "node:test";
import type { FindingDetail } from "./api";
import {
  assessFindingHandoffEvidence,
  buildSanitizedFindingDetailUrl,
  formatFindingHandoffSummary,
  sanitizeHandoffText,
} from "./finding-handoff";

function makeBaseDetail(overrides: Partial<FindingDetail> = {}): FindingDetail {
  const base: FindingDetail = {
    verification_control: null,
    finding: {
      id: "151fc2c7-5823-44d0-bb8b-3e2d059aa4ac",
      project_id: "proj-alpha",
      job_id: "job-source-1",
      node_id: "node-finding-1",
      fingerprint: "fp-1",
      title: "后台导出接口未校验租户归属",
      severity: "high",
      profile: "web-authz",
      category: "idor",
      tags_json: ["authz"],
      evidence_refs_json: ["fact-source-1"],
      scoring_json: {},
      location: "apps/api/src/export.ts:88",
      summary: "分析显示 exportHandler 直接按 query.tenant_id 查询数据库，未校验当前会话所属租户。",
      verify_status: "pending",
      disposition: "open",
      disposition_note: null,
      disposition_by: null,
      disposition_at: null,
      created_at: "2026-12-20T10:00:00.000Z",
      raw_json: {},
      source_job_type: "analyze",
      source_job_status: "succeeded",
    },
    verification_jobs: [],
    source_events: [
      {
        id: "evt-secret-1",
        job_id: "job-source-1",
        type: "debug.raw_log",
        payload: { raw_transcript: "RAW_TRANSCRIPT_DO_NOT_LEAK", cookie: "session=supersecret" },
        created_at: "2026-12-20T10:00:00.000Z",
      } as unknown as FindingDetail["source_events"][number],
    ],
    verification_rounds: [],
    trace: {
      source: {
        job_id: "job-source-1",
        job_type: "analyze",
        job_status: "succeeded",
        node_id: "node-finding-1",
        job_node_id: "node-job-1",
        canvas_id: "canvas-1",
        at: "2026-12-20T10:00:00.000Z",
      },
      evidence: { review: [], test: [] },
      rounds: [],
      intents: [],
      hubs: [],
      flow: { nodes: [], edges: [] },
      gaps: [],
      node_ids: ["node-finding-1"],
      edge_ids: [],
    },
    comments: [
      {
        id: "comment-1",
        finding_id: "151fc2c7-5823-44d0-bb8b-3e2d059aa4ac",
        body: "PRIVATE_COMMENT_RAW_LOG_DO_NOT_LEAK",
        author_type: "human",
        author_id: "u1",
        author_name: "alice",
        created_at: "2026-12-20T11:00:00.000Z",
      },
    ],
  };

  return {
    ...base,
    ...overrides,
    finding: {
      ...base.finding,
      ...(overrides.finding ?? {}),
    },
    trace: {
      ...base.trace,
      ...(overrides.trace ?? {}),
      evidence: {
        ...base.trace.evidence,
        ...(overrides.trace?.evidence ?? {}),
      },
    },
  };
}

test("#1775 仅有分析、已有实测、证据冲突三类记录生成明确差异，且缺独立报告不阻塞", () => {
  // 1) 仅有分析（无运行实测、无独立报告、无环境/版本记录）
  const analysisOnly = makeBaseDetail({
    trace: {
      ...makeBaseDetail().trace,
      evidence: {
        review: [
          {
            node_id: "node-rev-1",
            job_id: "job-rev-1",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            title: "独立复核确认 exportHandler 缺少租户过滤",
            at: "2026-12-20T10:15:00.000Z",
          },
        ],
        test: [],
      },
      gaps: ["missing_test"],
    },
  });

  const analysisAssessment = assessFindingHandoffEvidence(analysisOnly);
  assert.equal(analysisAssessment.posture, "analysis_only");
  const analysisMd = formatFindingHandoffSummary(analysisOnly, { origin: "http://127.0.0.1:5173" });
  assert.match(analysisMd, /## 已知什么/);
  assert.match(analysisMd, /## 依据是什么/);
  assert.match(analysisMd, /## 还有什么未确认/);
  assert.match(analysisMd, /151fc2c7-5823-44d0-bb8b-3e2d059aa4ac/);
  assert.match(analysisMd, /http:\/\/127\.0\.0\.1:5173\/projects\/proj-alpha\/findings\?finding=151fc2c7-5823-44d0-bb8b-3e2d059aa4ac/);
  assert.match(analysisMd, /仅有源码\/静态分析（无平台运行实测记录/);
  assert.match(analysisMd, /\[独立复核\] 支持结论 · 独立复核确认 exportHandler 缺少租户过滤/);
  assert.match(analysisMd, /\*\*运行实测证据\*\*：未记录/);
  assert.match(analysisMd, /\*\*记录的目标修订版\*\*：未记录/);
  assert.match(analysisMd, /\*\*记录的目标\/软件版本\*\*：未记录/);
  assert.match(analysisMd, /\*\*记录的测试环境\*\*：未记录/);
  assert.match(analysisMd, /缺少运行实测证据/);
  assert.match(analysisMd, /不代表接手人本地环境状态/);

  // 2) 已有实测（含记录的修订版、版本、环境与 Verify 轮次）
  const runtimeTested = makeBaseDetail({
    verification_control: {
      verify_status: "confirmed",
      subject_revision: "git:deadbeef1234",
      latest_round_id: "round-1",
    },
    finding: {
      ...makeBaseDetail().finding,
      verify_status: "confirmed",
      raw_json: {
        target_version: "2.4.1",
        target_environment: "staging-linux-arm64",
        internal_secret_dump: "SHOULD_NEVER_BE_COPIED",
      },
    },
    verification_rounds: [
      {
        attempt: 1,
        status: "succeeded",
        outcome: "confirmed",
        verify_job_id: "job-verify-1",
        missing: [],
        summary: "独立复核与运行实测均复现跨租户导出。",
        proposed_verdict: "confirmed",
        at: "2026-12-20T10:30:00.000Z",
        finished_at: "2026-12-20T10:35:00.000Z",
      },
    ],
    trace: {
      ...makeBaseDetail().trace,
      evidence: {
        review: [
          {
            node_id: "node-rev-2",
            job_id: "job-rev-2",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            title: "复核确认鉴权中间件未绑定 tenant_id",
            at: "2026-12-20T10:20:00.000Z",
          },
        ],
        test: [
          {
            node_id: "node-test-2",
            job_id: "job-test-2",
            job_type: "test",
            job_status: "succeeded",
            outcome: "supports",
            title: "沙箱内使用租户 B 会话成功导出租户 A 数据",
            at: "2026-12-20T10:25:00.000Z",
          },
        ],
      },
      gaps: [],
    },
  });

  const testedAssessment = assessFindingHandoffEvidence(runtimeTested);
  assert.equal(testedAssessment.posture, "runtime_tested");
  const testedMd = formatFindingHandoffSummary(runtimeTested);
  assert.match(testedMd, /已有运行实测（验证追踪已记录运行测试证据/);
  assert.match(testedMd, /\[运行实测\] 支持结论 · 沙箱内使用租户 B 会话成功导出租户 A 数据/);
  assert.match(testedMd, /Verify Job `job-verify-1`/);
  assert.match(testedMd, /\*\*记录的目标修订版\*\*：`git:deadbeef1234`/);
  assert.match(testedMd, /\*\*记录的目标\/软件版本\*\*：`2\.4\.1`/);
  assert.match(testedMd, /\*\*记录的测试环境\*\*：staging-linux-arm64/);
  assert.doesNotMatch(testedMd, /SHOULD_NEVER_BE_COPIED/);

  // 3) 证据冲突（复核支持但运行实测反驳，且存在 unresolved_conflict）
  const conflicting = makeBaseDetail({
    finding: {
      ...makeBaseDetail().finding,
      verify_status: "needs_human",
    },
    verification_rounds: [
      {
        attempt: 2,
        status: "succeeded",
        outcome: "needs_human",
        verify_job_id: "job-verify-conflict",
        missing: ["需确认线上网关是否启用了租户前置校验"],
        summary: "静态分析支持，但测试环境网关拦截导致未复现。",
        proposed_verdict: "needs_human",
        at: "2026-12-20T10:40:00.000Z",
        finished_at: "2026-12-20T10:45:00.000Z",
      },
    ],
    trace: {
      ...makeBaseDetail().trace,
      evidence: {
        review: [
          {
            node_id: "node-rev-3",
            job_id: "job-rev-3",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            title: "源码缺少租户校验",
            at: "2026-12-20T10:36:00.000Z",
          },
        ],
        test: [
          {
            node_id: "node-test-3",
            job_id: "job-test-3",
            job_type: "test",
            job_status: "succeeded",
            outcome: "refutes",
            title: "实测请求被前置网关 403 拦截",
            at: "2026-12-20T10:38:00.000Z",
          },
        ],
      },
      gaps: ["unresolved_conflict"],
    },
  });

  const conflictAssessment = assessFindingHandoffEvidence(conflicting);
  assert.equal(conflictAssessment.posture, "conflicting");
  const conflictMd = formatFindingHandoffSummary(conflicting);
  assert.match(conflictMd, /证据冲突（存在矛盾或分歧记录/);
  assert.match(conflictMd, /unresolved_conflict/);
  assert.match(conflictMd, /同时存在支持与反驳结论/);
  assert.match(conflictMd, /需确认线上网关是否启用了租户前置校验/);
});

test("#1775 详情链接与正文脱敏：剔除临时授权参数、凭据、代码块，且不泄露 source_events 与 comments", () => {
  const cleanUrl = buildSanitizedFindingDetailUrl(
    { id: "abc-123", project_id: "proj-1" },
    "https://user:pass@127.0.0.1:8443/projects/proj-1/findings?finding=abc-123&token=secret-jwt&ticket=ws-99#frag",
  );
  assert.equal(cleanUrl, "https://127.0.0.1:8443/projects/proj-1/findings?finding=abc-123");
  assert.doesNotMatch(cleanUrl, /user|pass|token|ticket|frag/);

  const fallbackPath = buildSanitizedFindingDetailUrl({ id: "abc-123", project_id: "proj-1" }, "javascript:alert(1)");
  assert.equal(fallbackPath, "/projects/proj-1/findings?finding=abc-123");

  const sanitized = sanitizeHandoffText(
    [
      "请求带 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig 与 api_key=sk-proj-1234567890abcdef123456",
      "访问 https://admin:topsecret@127.0.0.1:8080/dl?ticket=temp123&sig=xyz",
      "```log\nline1\nline2\nfull raw trace log\n```",
    ].join("\n"),
    500,
  );
  assert.doesNotMatch(sanitized, /eyJhbGciOi|sk-proj-|topsecret|temp123|full raw trace log/);
  assert.match(sanitized, /\[已脱敏\]/);
  assert.match(sanitized, /\[已省略代码块，详见原记录\]/);

  const detail = makeBaseDetail({
    finding: {
      ...makeBaseDetail().finding,
      summary: "触发时使用了 Bearer secretTokenValue9999 与 https://127.0.0.1/api?token=temp999。",
    },
  });
  const md = formatFindingHandoffSummary(detail, {
    origin: "http://127.0.0.1:5173/projects/proj-alpha/findings?finding=151fc2c7&token=leakme",
  });
  assert.doesNotMatch(md, /secretTokenValue9999|temp999|leakme|RAW_TRANSCRIPT_DO_NOT_LEAK|PRIVATE_COMMENT_RAW_LOG_DO_NOT_LEAK|supersecret/);
});

test("#1775 区分未纳入验证追踪的测试来源 Fact，并排除不可读 Fact 避免前后矛盾", () => {
  // 1) 不可读 test Fact 不得计入运行实测，且在缺口区明确提示不可读
  const unreadableOnly = makeBaseDetail({
    fact_evidence_trace: {
      finding_id: "151fc2c7-5823-44d0-bb8b-3e2d059aa4ac",
      subject_revision: "git:rev-unreadable",
      used_fact_ids: ["fact-unreadable-1"],
      facts: [
        {
          ref_id: "fact-unreadable-1",
          ref_kind: "fact",
          exists: true,
          source: { job_id: "job-test-x", job_status: "succeeded", role: "test" },
          subject_revision: "git:rev-unreadable",
          readable: false,
          error_code: "OBJECT_MISSING",
          error_message: "artifact unreadable",
          execution_assurance: "not_attested",
          runtime_claim_structured: true,
          retained_bytes_verified: false,
        },
      ],
      replay: { kind: "evidence_integrity_check", ok: false, steps: [], blockers: ["artifact_missing"] },
    },
    trace: {
      ...makeBaseDetail().trace,
      evidence: { review: [], test: [] },
      gaps: ["missing_test"],
    },
  });
  const unreadableAssessment = assessFindingHandoffEvidence(unreadableOnly);
  assert.equal(unreadableAssessment.posture, "analysis_only");
  assert.equal(unreadableAssessment.hasQualifiedTraceTest, false);
  assert.equal(unreadableAssessment.hasTestSourcedFact, false);
  const unreadableMd = formatFindingHandoffSummary(unreadableOnly);
  assert.match(unreadableMd, /仅有源码\/静态分析/);
  assert.match(unreadableMd, /存在 1 条引用证据不可读或缺失/);
  assert.doesNotMatch(unreadableMd, /已有运行实测/);

  // 2) 存在且可读的 test Fact，但 trace.evidence.test 为空且 gaps 含 missing_test：
  //    明确区分「测试来源 Fact」与「验证追踪尚无合格运行实测记录」，绝不同时写出「已有运行实测」与「缺少运行实测证据」
  const factWithoutTraceTest = makeBaseDetail({
    fact_evidence_trace: {
      finding_id: "151fc2c7-5823-44d0-bb8b-3e2d059aa4ac",
      subject_revision: "git:rev-fact-1",
      used_fact_ids: ["fact-test-readable-1"],
      facts: [
        {
          ref_id: "fact-test-readable-1",
          ref_kind: "fact",
          exists: true,
          source: { job_id: "job-test-1", job_status: "succeeded", role: "test" },
          subject_revision: "git:rev-fact-1",
          readable: true,
          error_code: null,
          error_message: null,
          execution_assurance: "not_attested",
          runtime_claim_structured: true,
          retained_bytes_verified: true,
        },
      ],
      replay: { kind: "evidence_integrity_check", ok: true, steps: [], blockers: [] },
    },
    trace: {
      ...makeBaseDetail().trace,
      evidence: { review: [], test: [] },
      gaps: ["missing_test"],
    },
  });
  const factOnlyAssessment = assessFindingHandoffEvidence(factWithoutTraceTest);
  assert.equal(factOnlyAssessment.posture, "test_fact_unqualified");
  assert.equal(factOnlyAssessment.hasQualifiedTraceTest, false);
  assert.equal(factOnlyAssessment.hasTestSourcedFact, true);
  const factOnlyMd = formatFindingHandoffSummary(factWithoutTraceTest);
  assert.match(factOnlyMd, /仅见测试来源 Fact（验证追踪尚无合格运行实测记录/);
  assert.match(factOnlyMd, /\[测试来源 Fact（未纳入验证追踪）\] `fact-test-readable-1`/);
  assert.match(factOnlyMd, /验证追踪尚无合格运行实测记录（仅见测试来源 Fact，尚未纳入验证追踪）/);
  assert.doesNotMatch(factOnlyMd, /已有运行实测（/);
});

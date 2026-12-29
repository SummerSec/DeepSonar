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
  assert.deepEqual(analysisMd.match(/^## .+$/gm), [
    "## 基本信息", "## 已确认事实", "## 待确认结论", "## 证据与定位", "## 交接说明",
  ]);
  assert.match(analysisMd, /151fc2c7-5823-44d0-bb8b-3e2d059aa4ac/);
  assert.match(analysisMd, /http:\/\/127\.0\.0\.1:5173\/projects\/proj-alpha\/findings\?finding=151fc2c7-5823-44d0-bb8b-3e2d059aa4ac/);
  assert.match(analysisMd, /仅有源码\/静态分析/);
  assert.match(analysisMd, /\[独立复核\] 支持结论 · 独立复核确认 exportHandler 缺少租户过滤/);
  assert.match(analysisMd, /未记录：目标修订版、目标版本、测试环境、合格的运行实测结果/);
  assert.equal(analysisMd.match(/未记录/g)?.length, 1);
  assert.match(analysisMd, /勿将原始分析当作本地实测结果/);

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
  assert.match(testedMd, /已有运行实测（仅限记录中的条件）/);
  assert.match(testedMd, /\[运行实测\] 支持结论 · 沙箱内使用租户 B 会话成功导出租户 A 数据/);
  assert.match(testedMd, /任务 `job-verify-1`/);
  assert.match(testedMd, /修订版：`git:deadbeef1234`/);
  assert.match(testedMd, /目标版本：`2\.4\.1`/);
  assert.match(testedMd, /记录环境：staging-linux-arm64/);
  assert.match(testedMd, /平台验证：已确认/);
  assert.match(testedMd, /不能据此认定本地已复现/);
  assert.doesNotMatch(testedMd, /SHOULD_NEVER_BE_COPIED|尚未得到平台确认/);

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
  assert.match(conflictMd, /证据冲突/);
  assert.match(conflictMd, /请先核对冲突记录/);
  assert.doesNotMatch(conflictMd, /unresolved_conflict|验证记录中仍有分歧/);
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
      subject_revision: null,
      used_fact_ids: ["fact-unreadable-1"],
      facts: [
        {
          ref_id: "fact-unreadable-1",
          ref_kind: "fact",
          exists: true,
          source: { job_id: "job-test-x", job_status: "succeeded", role: "test" },
          subject_revision: "不可见的修订版",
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
  unreadableOnly.finding.evidence_refs_json = ["fact-unreadable-1", "sample-readable"];
  unreadableOnly.trace.evidence.test.push({
    job_id: "sample-hidden-job", node_id: "fact-unreadable-1", job_type: "test", job_status: "succeeded",
    outcome: "supports", title: "不可读记录的标题", at: "2026-12-20T10:00:00Z",
  });
  const unreadableAssessment = assessFindingHandoffEvidence(unreadableOnly);
  assert.equal(unreadableAssessment.posture, "analysis_only");
  assert.equal(unreadableAssessment.hasQualifiedTraceTest, false);
  assert.equal(unreadableAssessment.hasTestSourcedFact, false);
  const unreadableMd = formatFindingHandoffSummary(unreadableOnly);
  assert.match(unreadableMd, /仅有源码\/静态分析/);
  assert.match(unreadableMd, /存在 1 条引用证据不可读或缺失/);
  assert.match(unreadableMd, /sample-readable/);
  assert.doesNotMatch(unreadableMd, /已有运行实测|不可见的修订版|artifact_missing|不可读记录的标题|sample-hidden-job|fact-unreadable-1/);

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
  assert.match(factOnlyMd, /仅有未经验证的测试来源记录/);
  assert.match(factOnlyMd, /未纳入验证追踪/);
  assert.match(factOnlyMd, /执行情况未经平台认证/);
  assert.equal(factOnlyMd.match(/fact-test-readable-1/g)?.length, 1);
  assert.doesNotMatch(factOnlyMd, /已有运行实测|not_attested/);
});

test("#1820 保留长定位和末尾组件版本，来源判断与事实分列，缺口只出现一次", () => {
  const detail = makeBaseDetail();
  const location = "src/module/".repeat(17) + "example.cpp:1284 CheckOwner (demo_component 4.0.2)";
  detail.finding.location = location;
  detail.finding.summary = "导出功能会漏掉最后一条记录。";
  detail.finding.disposition = "human_reproducing";
  detail.finding.evidence_refs_json = [];
  detail.trace.gaps = ["missing_review", "missing_test", "hub_unlinked", "future_gap"];
  detail.fact_evidence_trace = {
    finding_id: detail.finding.id, subject_revision: null, used_fact_ids: [], facts: [],
    replay: { kind: "evidence_integrity_check", ok: false, steps: [], blockers: ["no_used_fact_ids"] },
  };
  const md = formatFindingHandoffSummary(detail, { origin: "http://127.0.0.1:5173" });
  assert.ok(md.includes(location));
  assert.match(md, /组件版本（来自定位）：demo_component 4\.0\.2/);
  assert.match(md, /未记录：目标修订版、目标版本、测试环境、合格的运行实测结果/);
  assert.match(md, /平台验证：待验证。人工处置：人工复现中/);
  assert.match(md, /来源分析未列出所用证据/);
  assert.match(md, /未找到与本条发现关联的决策记录/);
  assert.match(md, /缺少独立复核证据/);
  assert.doesNotMatch(md, /Hub|Node|Job|no_used_fact_ids|human_reproducing|future_gap|完整内容见原记录/);
  const [facts, rest] = md.split("## 待确认结论");
  assert.ok(!facts.includes(detail.finding.summary));
  assert.ok(rest.split("## 证据与定位")[0].includes(detail.finding.summary));
  assert.match(rest, /尚未得到平台确认/);
  assert.ok(md.length <= 800, `普通样例过长：${md.length}`);
});

test("#1820 组件版本与目标版本并存，定位尾部仍脱敏，不扫描自由文本", () => {
  const detail = makeBaseDetail();
  detail.finding.location = "src/".repeat(50) + "a.ts:99（demo v4.0.2） https://127.0.0.1/?ticket=example_value";
  detail.finding.raw_json = { target_version: "1.2.3" };
  const md = formatFindingHandoffSummary(detail);
  assert.match(md, /组件版本（来自定位）：demo v4\.0\.2/);
  assert.match(md, /目标版本：`1\.2\.3`/);
  assert.doesNotMatch(md, /example_value/);
  const fullLocation = "src/".repeat(248) + "a.ts:123";
  detail.finding.location = fullLocation;
  assert.ok(formatFindingHandoffSummary(detail).includes(fullLocation));
  detail.finding.location = "src/4.0.2/a.ts:99";
  detail.finding.summary = "（demo v4.0.2）";
  assert.doesNotMatch(formatFindingHandoffSummary(detail), /组件版本/);
});

test("#1820 实测记录和未采纳的建议不能替代平台判定，跨来源缺口去重", () => {
  const detail = makeBaseDetail();
  detail.trace.evidence.test.push({
    job_id: "test-1", job_type: "test", job_status: "succeeded", node_id: "evidence-1",
    outcome: "inconclusive", title: "记录结果", at: "2026-12-20T10:20:00.000Z",
  });
  detail.trace.gaps = ["missing_review"];
  detail.trace.rounds.push({
    attempt: 2, outcome: null, proposed_verdict: "confirmed", status: "running", summary: null,
    verify_job_id: null, missing: ["independent_review"], at: "2026-12-20T10:30:00.000Z", finished_at: null,
  });
  const md = formatFindingHandoffSummary(detail);
  assert.match(md, /平台验证：待验证/);
  assert.match(md, /已有运行实测/);
  assert.match(md, /建议判定为「已确认」，尚无最终结果/);
  assert.match(md, /来源判断尚未得到平台确认/);
  assert.equal(md.match(/缺少独立复核证据/g)?.length, 1);
  assert.doesNotMatch(md, /independent_review|合格的运行实测结果/);

  detail.trace.rounds.push({ ...detail.trace.rounds[0], attempt: 1, outcome: "refuted" });
  assert.doesNotMatch(formatFindingHandoffSummary(detail), /证据冲突/);
  detail.trace.rounds[0].missing.push("unresolved_conflict");
  assert.match(formatFindingHandoffSummary(detail), /证据冲突/);
});

test("#1823 未采纳建议、轮次摘录和人工备注不列为已确认事实", () => {
  const detail = makeBaseDetail();
  Object.assign(detail.finding, {
    title: "标题换行", summary: "标题会换行。", disposition_note: "我认为标题不会换行。",
  });
  detail.verification_rounds.push({
    attempt: 2, status: "running", outcome: null, proposed_verdict: "confirmed",
    verify_job_id: "sample-round", summary: "标题必然换行。", missing: [],
    at: "2026-12-20T10:00:00Z", finished_at: null,
  });
  const md = formatFindingHandoffSummary(detail);
  const [facts, pending] = md.split("## 待确认结论");
  assert.match(facts, /平台验证：待验证/);
  assert.match(facts, /第 2 轮验证：尚无最终结果（任务 `sample-round`）/);
  assert.doesNotMatch(facts, /建议判定|必然换行|不会换行/);
  assert.match(pending.split("## 证据与定位")[0], /第 2 轮建议判定为「已确认」，尚无最终结果/);
  const notes = md.split("## 交接说明")[1];
  assert.match(notes, /第 2 轮摘要摘录：标题必然换行/);
  assert.match(notes, /人工处置备注：我认为标题不会换行/);
  detail.verification_rounds[0].outcome = "refuted";
  detail.finding.verify_status = "refuted";
  const settled = formatFindingHandoffSummary(detail);
  assert.match(settled, /第 2 轮验证：已反驳/);
  assert.doesNotMatch(settled.split("## 待确认结论")[0], /建议判定|必然换行|不会换行/);
  assert.match(settled, /第 2 轮摘要摘录：标题必然换行/);
});

test("#1823 没有可读记录时不推定做过静态分析", () => {
  const detail = makeBaseDetail();
  Object.assign(detail.finding, { title: "标题换行", summary: "", job_id: "", evidence_refs_json: [] });
  detail.trace.source.job_id = "";
  assert.equal(assessFindingHandoffEvidence(detail).posture, "unrecorded");
  const md = formatFindingHandoffSummary(detail);
  assert.match(md, /暂无可读的分析或运行记录/);
  assert.doesNotMatch(md, /仅有源码|来源判断尚未得到平台确认/);
});

test("#1823 长定位只延展普通代码位置和组件标注，省略附带的其他文字", () => {
  const detail = makeBaseDetail();
  const path = "modules/sample/".repeat(16) + "src/`demo`/example.cpp:1284 FormatTitle (demo_component 4.0.2)";
  Object.assign(detail.finding, { title: "标题换行", summary: "标题可能换行。", location: path + " 内部备注仅供小组查看 (extra 9.5.2)" });
  const md = formatFindingHandoffSummary(detail);
  assert.ok(md.includes("`` " + path + " ``"));
  assert.match(md, /组件版本（来自定位）：demo_component 4\.0\.2/);
  assert.doesNotMatch(md, /内部备注|extra 9\.5\.2/);
  detail.finding.location = "演示备注".repeat(50) + "超出原上限的自由文本";
  assert.doesNotMatch(formatFindingHandoffSummary(detail), /超出原上限的自由文本/);
});

test("#1823 定位中的连续空格属于文件名，短路径和长路径都保留", () => {
  const detail = makeBaseDetail();
  detail.finding.title = "月报排版";
  detail.finding.summary = "两个  空格";
  for (const prefix of ["src/", "modules/sample/".repeat(16)]) {
    const path = prefix + "May  Sales/report.ts:44 (demo 1.2.3)";
    detail.finding.location = path;
    const double = formatFindingHandoffSummary(detail);
    detail.finding.location = path.replace("  ", " ");
    const single = formatFindingHandoffSummary(detail);
    assert.notEqual(double, single);
    assert.ok(double.includes(path));
    assert.ok(single.includes(detail.finding.location));
    assert.match(double, /原始分析摘录：两个 空格/);
  }
  detail.finding.location = "src/May  Sales/report.ts:44\r\n## 注释 ?ticket=sample-private-value";
  const md = formatFindingHandoffSummary(detail);
  assert.match(md, /May  Sales\/report\.ts:44 注释 \?ticket=\[已脱敏\]/);
  assert.doesNotMatch(md, /sample-private-value|## 注释/);
});

test("#1978 复制摘要首行直接为处理后的漏洞标题，无前缀且保留后续结构与空标题兜底", () => {
  const detail = makeBaseDetail();
  detail.finding.title = "附件预览权限校验缺失";
  const md = formatFindingHandoffSummary(detail, { origin: "http://127.0.0.1:5173" });
  const lines = md.split("\n");
  assert.equal(lines[0], "附件预览权限校验缺失");
  assert.equal(lines[1], "");
  assert.equal(lines[2], "## 基本信息");
  assert.deepEqual(md.match(/^## .+$/gm), [
    "## 基本信息", "## 已确认事实", "## 待确认结论", "## 证据与定位", "## 交接说明",
  ]);
  assert.doesNotMatch(lines[0], /^(\s|#|Finding 交接摘要|标题：)/);

  for (const emptyTitle of ["", "   \r\n\t  "]) {
    detail.finding.title = emptyTitle;
    const emptyMd = formatFindingHandoffSummary(detail);
    assert.equal(emptyMd.split("\n")[0], "未命名 Finding");
  }

  detail.finding.title = "\n# 附件预览权限校验缺失\r\n  含   Bearer secretToken12345678  ";
  const sanitizedMd = formatFindingHandoffSummary(detail);
  const expectedTitle = sanitizeHandoffText(detail.finding.title);
  assert.equal(expectedTitle, "附件预览权限校验缺失 含 Bearer [已脱敏]");
  assert.equal(sanitizedMd.split("\n")[0], expectedTitle);
  assert.doesNotMatch(sanitizedMd.split("\n")[0], /^(\s|#|Finding 交接摘要|标题：)|secretToken12345678/);
});

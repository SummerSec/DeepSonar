import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ControlInputError } from "./control-input.js";
import type { sql } from "./db.js";
import {
  buildDeterministicFindingReportOpenUI,
  buildDeterministicTaskReportOpenUI,
  finalizeFindingReportOpenUI,
  finalizeTaskReportOpenUI,
  renderOfflineInteractiveReportHtml,
  resolveReportOpenUI,
} from "./report-openui.js";
import type { FindingReportInput, ReportInput } from "./report.js";
import { validateOpenUIReportSource } from "@deepsonar/shared-types";

function fakeDb(jobType: string | null) {
  return (async () => (jobType ? [{ id: "job-1", type: jobType }] : [])) as unknown as typeof sql;
}

const SAMPLE_TASK_INPUT: ReportInput = {
  task: {
    canvas_id: "canvas-demo",
    title: "支付网关安全审计",
    goal: "识别并验证出站与鉴权风险",
    project_id: "proj-1",
    kind: "standard",
    effective_finding_protocol: null,
  },
  statistics: {
    findings_total: 2,
    confirmed_count: 1,
    needs_human_count: 0,
    refuted_count: 0,
    inconclusive_count: 0,
    excluded_count: 1,
    confirmed_by_severity: { critical: 1 },
  },
  findings: [],
  confirmed_findings: [
    {
      id: "f-crit-1",
      title: 'Webhook "SSRF" 越权探测内网元数据',
      severity: "critical",
      profile: "web",
      category: "ssrf",
      tags: ["ssrf"],
      evidence_refs: ["ev-1"],
      scoring: { standard: "CVSS", version: "3.1", base_score: 9.8 },
      location: "POST /api/webhooks/test",
      summary: "未校验目标 IP，可直连云元数据地址。",
      verify_status: "confirmed",
      final_verification_round: null,
      review_evidence: [{ id: "r1" }],
      test_evidence: [{ id: "t1" }],
      limitations: [],
      verification_policy: null,
      quantities: [{ value: 27, unit: "个端点", basis: "实测响应" }],
    },
  ],
  needs_human_findings: [],
  refuted_findings: [],
  inconclusive_findings: [],
  excluded_findings: [
    {
      id: "f-low-1",
      title: "响应头暴露框架版本",
      severity: "low",
      profile: "web",
      category: "info-leak",
      tags: [],
      evidence_refs: [],
      scoring: null,
      location: "GET /health",
      summary: "低于自动验证阈值。",
      verify_status: "pending",
      final_verification_round: null,
      review_evidence: [],
      test_evidence: [],
      limitations: [],
      verification_policy: { eligibility: "below_min_verify_severity", min_verify_severity: "medium" },
    },
  ],
  seed_findings: [],
  scope_and_coverage: { endpoints: 12 },
  evidence: [],
  facts: [
    {
      id: "fact-1",
      title: "出站探测范围",
      verification_status: "verified",
      quantities: [{ value: 12, unit: "个接口", basis: "网关路由扫描" }],
    },
  ],
};

const SAMPLE_FINDING_INPUT: FindingReportInput = {
  scope: "finding",
  report_version: 2,
  frozen_at: "2026-12-27T12:00:00.000Z",
  input_budget_chars: 20000,
  input_truncated: false,
  project: { id: "proj-1", name: "支付网关" },
  task: { canvas_id: "canvas-demo", title: "支付网关安全审计", effective_finding_protocol: null },
  finding: {
    id: "f-crit-1",
    fingerprint: "fp-1",
    title: "Webhook SSRF 漏洞",
    severity: "critical",
    profile: "web",
    category: "ssrf",
    tags: [],
    evidence_refs: [],
    scoring: { standard: "CVSS", version: "3.1", base_score: 9.8 },
    location: "POST /api/webhooks/test",
    summary: "可访问内网元数据服务。",
    verify_status: "confirmed",
    source_job_id: "job-source",
    details: { remediation: "在建连阶段拦截私有网段与链路本地 IP。" },
  },
  verification_rounds: [
    {
      attempt: 1,
      status: "succeeded",
      proposed_verdict: "confirmed",
      final_outcome: "confirmed",
      summary: "独立复现成功",
      error: null,
      created_at: "2026-12-27T11:50:00.000Z",
      finished_at: "2026-12-27T11:55:00.000Z",
    },
  ],
  evidence: { review: [{}], test: [{}], missing: [], omitted: { review: 0, test: 0, rounds: 0 } },
  limitations: [],
};

test("resolveReportOpenUI implements reject -> feedback -> repair -> accept loop", async () => {
  await assert.rejects(
    resolveReportOpenUI(fakeDb("audit"), "job-1", 'root = ReportDocument("t", "s", "low", "ok", [m])\nm = MetricGrid([{label:"a",value:"1"}])'),
    (err) => err instanceof ControlInputError && err.path === "openui" && /仅报告作业/.test(err.message),
  );

  await assert.rejects(
    resolveReportOpenUI(fakeDb("report"), "job-1", 'root = ReportDocument("t", "s", "low", "ok", [bad])\nbad = EvilScript("x")'),
    (err) => err instanceof ControlInputError && err.path === "openui" && /unknown-component/.test(err.message) && /ReportDocument/.test(err.message),
  );

  const repaired = buildDeterministicTaskReportOpenUI(SAMPLE_TASK_INPUT);
  const accepted = await resolveReportOpenUI(fakeDb("report"), "job-1", repaired);
  assert.equal(accepted, repaired.trim());
});

test("deterministic generators always emit valid OpenUI Lang escaping quotes", () => {
  const taskSource = buildDeterministicTaskReportOpenUI(SAMPLE_TASK_INPUT);
  assert.deepEqual(validateOpenUIReportSource(taskSource), { ok: true, rootName: "ReportDocument" });
  const findingSource = buildDeterministicFindingReportOpenUI(SAMPLE_FINDING_INPUT);
  assert.deepEqual(validateOpenUIReportSource(findingSource), { ok: true, rootName: "ReportDocument" });
});

test("finalizeTaskReportOpenUI and finalizeFindingReportOpenUI accept valid agent output and fall back on tamper", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ds-openui-test-"));
  try {
    const valid = buildDeterministicTaskReportOpenUI(SAMPLE_TASK_INPUT);
    assert.match(valid, /"27"/);
    assert.match(valid, /"个端点"/);
    const adopted = await finalizeTaskReportOpenUI({
      dir,
      safeCanvasId: "canvas-demo",
      version: 1,
      input: SAMPLE_TASK_INPUT,
      agentOpenUI: valid,
      usedDefaultMarkdown: null,
      declaredQuantities: [
        { source: "finding", source_id: "f-crit-1", value: 27, unit: "个端点", basis: "实测响应" },
        { source: "fact", source_id: "fact-1", value: 12, unit: "个接口", basis: "网关路由扫描" },
      ],
    });
    assert.equal(adopted.openuiSource, "agent");
    assert.equal(await readFile(path.join(dir, "report.openui"), "utf8"), valid);

    const tampered = valid.replace('"27", "个端点"', '"99", "个端点"');
    assert.notEqual(tampered, valid);
    const fallbackNumeric = await finalizeTaskReportOpenUI({
      dir,
      safeCanvasId: "canvas-demo",
      version: 1,
      input: SAMPLE_TASK_INPUT,
      agentOpenUI: tampered,
      usedDefaultMarkdown: null,
      declaredQuantities: [
        { source: "finding", source_id: "f-crit-1", value: 27, unit: "个端点", basis: "实测响应" },
        { source: "fact", source_id: "fact-1", value: 12, unit: "个接口", basis: "网关路由扫描" },
      ],
    });
    assert.equal(fallbackNumeric.openuiSource, "deterministic");

    const fallbackCoverage = await finalizeTaskReportOpenUI({
      dir,
      safeCanvasId: "canvas-demo",
      version: 1,
      input: SAMPLE_TASK_INPUT,
      agentOpenUI: valid,
      usedDefaultMarkdown: "coverage",
      declaredQuantities: [],
    });
    assert.equal(fallbackCoverage.openuiSource, "deterministic");

    const findingRes = await finalizeFindingReportOpenUI({
      dir,
      input: SAMPLE_FINDING_INPUT,
      agentOpenUI: "not valid openui",
      usedDefaultMarkdown: null,
      declaredQuantities: [],
    });
    assert.equal(findingRes.openuiSource, "deterministic");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("renderOfflineInteractiveReportHtml escapes script tags and uses zero external CDNs", () => {
  const html = renderOfflineInteractiveReportHtml({
    reportId: "rep-1",
    title: "测试报告 <script>alert(1)</script>",
    version: 2,
    generatedAt: "2026-12-27T12:00:00Z",
    markdown: "# 标题\n</script><script>evil()</script>",
    openuiSource: 'root = ReportDocument("t", "s", "low", "ok", [m])\nm = MetricGrid([{label:"x",value:"1"}])',
    markdownSha256: "a".repeat(64),
    openuiSha256: "b".repeat(64),
  });
  assert.doesNotMatch(html, /https?:\/\/(?:cdn\.|unpkg\.|fonts\.)/i);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /\\u003c\/script\\u003e/);
  assert.match(html, /"parsedRoot":\{"type":"element","typeName":"ReportDocument"/);
  assert.match(html, /data-tab="interactive"/);
  assert.match(html, /data-tab="md"/);
  assert.match(html, /data-tab="openui"/);
});

test("task OpenUI renders collapsed appendix tables with secondary IDs and offline HTML reachability", () => {
  const withDismissed: ReportInput = {
    ...SAMPLE_TASK_INPUT,
    excluded_or_archived_findings: [
      {
        id: "f-fp-2",
        title: "已确认误报接口",
        severity: "medium",
        profile: "web",
        category: "auth",
        tags: [],
        evidence_refs: [],
        scoring: null,
        location: "POST /api/login",
        summary: "人工确认误报。",
        verify_status: "refuted",
        disposition: "rejected_fp",
        final_verification_round: null,
        review_evidence: [],
        test_evidence: [],
        limitations: [],
        verification_policy: null,
      },
    ],
    statistics: {
      ...SAMPLE_TASK_INPUT.statistics,
      excluded_count: 1,
      excluded_or_archived_count: 1,
    },
  };
  const src = buildDeterministicTaskReportOpenUI(withDismissed);
  assert.deepEqual(validateOpenUIReportSource(src), { ok: true, rootName: "ReportDocument" });
  assert.match(src, /appendixSec = Section\("附录：未展开记录汇总", "2 项", false, \[belowTbl, dismissedTbl\]\)/);
  assert.match(src, /f-low-1/);
  assert.match(src, /f-fp-2/);
  assert.doesNotMatch(src, /详见文末附录/);

  const html = renderOfflineInteractiveReportHtml({
    reportId: "rep-appendix",
    title: "附录可达性测试",
    version: 1,
    generatedAt: "2026-12-30T10:00:00Z",
    markdown: "# 报告",
    openuiSource: src,
    markdownSha256: "a".repeat(64),
    openuiSha256: "b".repeat(64),
  });
  assert.match(html, /f-low-1/);
  assert.match(html, /f-fp-2/);

  // 超大次级清单触发字节/条数截断保护并保持校验通过
  const manyLow = Array.from({ length: 120 }, (_, i) => ({
    ...SAMPLE_TASK_INPUT.excluded_findings[0]!,
    id: `f-low-bulk-${i + 1}`,
    title: `批量低危原语 ${i + 1} ${"说明".repeat(30)}`,
  }));
  const bulkSrc = buildDeterministicTaskReportOpenUI({
    ...withDismissed,
    excluded_findings: manyLow,
    statistics: {
      ...withDismissed.statistics,
      excluded_count: manyLow.length,
    },
  });
  assert.deepEqual(validateOpenUIReportSource(bulkSrc), { ok: true, rootName: "ReportDocument" });
  assert.ok(Buffer.byteLength(bulkSrc, "utf8") <= 32_768);
  assert.match(bulkSrc, /appendixTruncated = Callout\("info", "附录清单已按体积截断"/);
});

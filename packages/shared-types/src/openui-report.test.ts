import assert from "node:assert/strict";
import test from "node:test";
import {
  buildOpenUIReportPrompt,
  DonePayload,
  OPENUI_REPORT_MAX_BYTES,
  validateOpenUIReportSource,
} from "./index.js";

const VALID_PROGRAM = `root = ReportDocument("支付网关安全审计", "v1 · 测试", "high", "确认 1 项高危 SSRF。", [metrics, sec])
metrics = MetricGrid([{label: "已确认漏洞", value: "1", tone: "danger"}])
sec = Section("漏洞清单", "1 项", true, [tbl])
tbl = FindingTable("全量漏洞", [{id: "f-1", title: "Webhook SSRF", severity: "high", verifyStatus: "confirmed", location: "POST /webhook"}])`;

test("validateOpenUIReportSource accepts valid ReportDocument program", () => {
  const result = validateOpenUIReportSource(VALID_PROGRAM);
  assert.deepEqual(result, { ok: true, rootName: "ReportDocument" });
});

test("validateOpenUIReportSource rejects empty, oversized, wrong root, and unknown components", () => {
  assert.equal(validateOpenUIReportSource("   ").ok, false);

  const oversized = `root = ReportDocument("${"a".repeat(OPENUI_REPORT_MAX_BYTES + 10)}", "v1", "low", "summary", [])`;
  const sizeRes = validateOpenUIReportSource(oversized);
  assert.equal(sizeRes.ok, false);
  if (!sizeRes.ok) assert.ok(sizeRes.errors.some((err) => err.code === "size-limit"));

  const wrongRoot = `root = MetricGrid([{label: "x", value: "1"}])`;
  const rootRes = validateOpenUIReportSource(wrongRoot);
  assert.equal(rootRes.ok, false);
  if (!rootRes.ok) assert.ok(rootRes.errors.some((err) => err.code === "invalid-root" || err.code === "no-root"));

  const unknownComp = `root = ReportDocument("标题", "v1", "low", "结论", [evil])
evil = ArbitraryScript("alert(1)")`;
  const unkRes = validateOpenUIReportSource(unknownComp);
  assert.equal(unkRes.ok, false);
  if (!unkRes.ok) assert.ok(unkRes.errors.some((err) => err.code === "unknown-component"));

  const unresolved = `root = ReportDocument("标题", "v1", "low", "结论", [missingRef])`;
  const unresRes = validateOpenUIReportSource(unresolved);
  assert.equal(unresRes.ok, false);
  if (!unresRes.ok) assert.ok(unresRes.errors.some((err) => err.code === "unresolved-ref"));
});

test("buildOpenUIReportPrompt generates valid examples for both report kinds", () => {
  for (const kind of ["task_report", "finding_report"] as const) {
    const prompt = buildOpenUIReportPrompt(kind);
    assert.match(prompt, /ReportDocument/);
    assert.match(prompt, /FindingTable/);
    assert.match(prompt, /AttackPath/);
    assert.match(prompt, /RemediationChecklist/);
  }
});

test("DonePayload accepts optional openui within byte budget and rejects oversized", () => {
  assert.equal(DonePayload.safeParse({ summary: "valid summary text", openui: VALID_PROGRAM }).success, true);
  assert.equal(
    DonePayload.safeParse({ summary: "valid summary text", openui: "x".repeat(OPENUI_REPORT_MAX_BYTES + 1) }).success,
    false,
  );
});

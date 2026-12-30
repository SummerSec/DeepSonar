import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { taskReportCoverageOk } from "./report-coverage.js";
import {
  buildSarifFromConfirmed,
  finalizeTaskReportMarkdown,
  type ReportInput,
  type ReportInputFinding,
} from "./report.js";
import {
  checkReportNumericFidelity,
  declaredQuantitiesFromPayloads,
  factQuantityParticipatesInGate,
  formatQuantityLine,
  NUMERIC_INCONSISTENT,
  numericInconsistentError,
  REPORT_QUANTITY_VERBATIM_NOTE,
} from "./report-numeric-fidelity.js";

const quantity = {
  value: 774,
  unit: "Ghidra records after 37 LDDW fold",
  basis: "811 8-byte ELF slots minus folded LDDW aliases",
};

const finding: ReportInputFinding = {
  id: "finding-1",
  title: "ELF slot inventory drifted",
  severity: "high",
  profile: "generic",
  category: "integrity",
  tags: [],
  evidence_refs: [],
  scoring: null,
  location: "obj/target.o",
  summary: "Inventory counted 811 8-byte ELF slots before Ghidra folding.",
  verify_status: "confirmed",
  final_verification_round: null,
  review_evidence: [],
  test_evidence: [],
  limitations: [],
  verification_policy: null,
  quantities: [quantity],
};

function reportInput(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    task: {
      canvas_id: "canvas-1",
      title: "task",
      goal: "goal",
      project_id: "project-1",
      kind: "standard",
      effective_finding_protocol: null,
    },
    statistics: {
      findings_total: 1,
      confirmed_count: 1,
      needs_human_count: 0,
      refuted_count: 0,
      inconclusive_count: 0,
      excluded_count: 0,
      confirmed_by_severity: { high: 1 },
    },
    findings: [finding],
    confirmed_findings: [finding],
    needs_human_findings: [],
    refuted_findings: [],
    inconclusive_findings: [],
    excluded_findings: [],
    seed_findings: [],
    scope_and_coverage: {},
    evidence: [],
    facts: [{
      id: "fact-1",
      title: "ELF slots",
      verification_status: "unverified",
      quantities: [{
        value: 811,
        unit: "8-byte ELF slots = sum(section sizes)/8",
        basis: "raw section sizes before Ghidra fold",
      }],
    }],
    ...overrides,
  };
}

test("declared quantities keep confirmed findings and verified facts only", () => {
  const declared = declaredQuantitiesFromPayloads(
    [
      { id: "pending", verify_status: "pending", quantities: [quantity] },
      { id: "confirmed", verify_status: "confirmed", quantities: [quantity] },
    ],
    [
      { id: "unverified", verification_status: "unverified", quantities: [quantity] },
      { id: "verifying", verification_status: "verifying", quantities: [quantity] },
      { id: "needs_human", verification_status: "needs_human", quantities: [quantity] },
      { id: "rejected", verification_status: "rejected", quantities: [quantity] },
      { id: "verified", verification_status: "verified", quantities: [quantity] },
      { id: "confirmed-fact", verification_status: "confirmed", quantities: [quantity] },
    ],
  );
  assert.deepEqual(declared.map((item) => item.source_id), ["confirmed", "verified"]);
});

test("unverified fact statuses do not participate in the report gate", () => {
  for (const status of ["unverified", "verifying", "needs_human", "rejected", "confirmed", undefined]) {
    assert.equal(factQuantityParticipatesInGate(status), false);
  }
  assert.equal(factQuantityParticipatesInGate("verified"), true);
});

test("numeric check passes when markdown and SARIF keep value plus unit and basis", () => {
  const input = reportInput();
  const declared = declaredQuantitiesFromPayloads(input.confirmed_findings, input.facts ?? []);
  const line = formatQuantityLine(quantity);
  const markdown = `# report\n${line}\n811 8-byte ELF slots = sum(section sizes)/8 (basis: raw section sizes before Ghidra fold)`;
  const sarif = JSON.stringify(buildSarifFromConfirmed(input));
  const result = checkReportNumericFidelity(declared, { markdown, sarif });
  assert.equal(result.ok, true);
  assert.equal(result.failures.length, 0);
});

test("folded markdown fails even when scheduler SARIF still has quantities", () => {
  const input = reportInput({ facts: [] });
  const declared = declaredQuantitiesFromPayloads(input.confirmed_findings, []);
  const result = checkReportNumericFidelity(declared, {
    markdown: "Inventory folded to 774.",
    sarif: JSON.stringify(buildSarifFromConfirmed(input)),
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.reason, "folded");
});

test("numeric check marks folded counts that drop unit or basis", () => {
  const declared = declaredQuantitiesFromPayloads([finding], []);
  const result = checkReportNumericFidelity(declared, {
    markdown: "The inventory collapsed to 774 records.",
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, NUMERIC_INCONSISTENT);
  assert.equal(result.failures[0]?.reason, "folded");
  assert.match(numericInconsistentError(result), /^numeric_inconsistent:/);
});

test("numeric check marks missing declared values", () => {
  const declared = declaredQuantitiesFromPayloads([finding], []);
  const result = checkReportNumericFidelity(declared, {
    markdown: "No numeric inventory was restated.",
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.reason, "missing");
});

test("undeclared prose numbers are not checked", () => {
  const result = checkReportNumericFidelity([], { markdown: "There were 70 helper calls." });
  assert.equal(result.ok, true);
});

test("SARIF properties carry declared quantities for confirmed findings", () => {
  const sarif = buildSarifFromConfirmed(reportInput()) as {
    runs: Array<{ results: Array<{ properties?: { quantities?: Array<{ value: number }> } }> }>;
  };
  assert.equal(sarif.runs[0]?.results[0]?.properties?.quantities?.[0]?.value, 774);
});

test("a 774 token does not satisfy a nearby 7740", () => {
  const declared = declaredQuantitiesFromPayloads([finding], []);
  const result = checkReportNumericFidelity(declared, {
    markdown: `counted 7740 ${quantity.unit} (basis: ${quantity.basis})`,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.reason, "missing");
});

test("unverified fact quantities do not gate a coverage-ok Agent report", () => {
  const input = reportInput();
  const markdown = `# 任务报告\n已确认 ${finding.title} (${finding.id})\n${formatQuantityLine(quantity)}`;
  const declared = declaredQuantitiesFromPayloads(input.confirmed_findings, input.facts ?? []);
  assert.deepEqual(declared.map((item) => item.source_id), ["finding-1"]);
  const result = checkReportNumericFidelity(declared, { markdown });
  assert.equal(result.ok, true);
});

test("verified fact quantities are still enforced", () => {
  const input = reportInput({
    facts: [{
      id: "fact-1",
      title: "ELF slots",
      verification_status: "verified",
      quantities: [{
        value: 12345,
        unit: "8-byte ELF slots = sum(section sizes)/8",
        basis: "raw section sizes before Ghidra fold",
      }],
    }],
  });
  const declared = declaredQuantitiesFromPayloads(input.confirmed_findings, input.facts ?? []);
  const result = checkReportNumericFidelity(declared, {
    markdown: `# 任务报告\n已确认 ${finding.title}\n${formatQuantityLine(quantity)}`,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.source, "fact");
  assert.equal(result.failures[0]?.reason, "missing");
});

test("Agent rephrase with coverage falls back to the deterministic template", () => {
  const input = reportInput({ facts: [] });
  const agentMarkdown = [
    `# 任务报告：${input.task.title}`,
    "",
    "## 已确认问题",
    `${finding.title}（${finding.id}）`,
    "Inventory counted 774 slots after ÷8 folding.",
  ].join("\n");
  const gate = checkReportNumericFidelity(
    declaredQuantitiesFromPayloads(input.confirmed_findings, []),
    { markdown: agentMarkdown },
  );
  assert.equal(gate.ok, false);
  assert.equal(gate.failures[0]?.reason, "folded");

  const resolved = finalizeTaskReportMarkdown(input, agentMarkdown);
  assert.equal(resolved.coverageOk, true);
  assert.equal(resolved.usedDefault, "numeric");
  assert.equal(resolved.numeric.ok, true);
  assert.match(resolved.markdown, /Ghidra records after 37 LDDW fold/);
  assert.match(resolved.markdown, /811 8-byte ELF slots minus folded LDDW aliases/);
});

test("coverage fallback still embeds declared quantities", () => {
  const input = reportInput({ facts: [] });
  const resolved = finalizeTaskReportMarkdown(input, "too short");
  assert.equal(resolved.usedDefault, "coverage");
  assert.equal(resolved.numeric.ok, true);
  assert.match(resolved.markdown, /Ghidra records after 37 LDDW fold/);
});

test("report prompt and graph inject require verbatim quantities", () => {
  const graph = readFileSync(new URL("./graph.ts", import.meta.url), "utf8");
  const executor = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  assert.match(graph, /REPORT_QUANTITY_VERBATIM_NOTE/);
  assert.match(executor, /REPORT_QUANTITY_VERBATIM_NOTE/);
  assert.match(REPORT_QUANTITY_VERBATIM_NOTE, /value、unit、basis/);
});

test("task report chapters split refuted/inconclusive and SARIF stays confirmed-only", () => {
  const refutedFinding: ReportInputFinding = {
    ...finding,
    id: "finding-refuted",
    title: "Not a vuln",
    verify_status: "refuted",
    quantities: undefined,
  };
  const inconclusiveFinding: ReportInputFinding = {
    ...finding,
    id: "finding-inconclusive",
    title: "Budget exhausted",
    verify_status: "inconclusive",
    quantities: undefined,
  };
  const input = reportInput({
    statistics: {
      findings_total: 3,
      confirmed_count: 1,
      needs_human_count: 0,
      refuted_count: 1,
      inconclusive_count: 1,
      excluded_count: 0,
      confirmed_by_severity: { high: 1 },
    },
    findings: [finding, refutedFinding, inconclusiveFinding],
    confirmed_findings: [finding],
    needs_human_findings: [],
    refuted_findings: [refutedFinding],
    inconclusive_findings: [inconclusiveFinding],
    facts: [],
  });
  const resolved = finalizeTaskReportMarkdown(input, "too short");
  assert.equal(resolved.usedDefault, "coverage");
  assert.match(resolved.markdown, /## 已确认问题/);
  assert.match(resolved.markdown, /## 未证实/);
  assert.match(resolved.markdown, /## 待人工确认 \/ 验证限制/);
  assert.doesNotMatch(resolved.markdown, /## 已排除/);
  assert.match(resolved.markdown, /## 附录：未展开记录汇总/);
  assert.match(resolved.markdown, /已驳回 \/ 归档 \/ 确认误报（1 条）/);
  assert.match(resolved.markdown, /Not a vuln/);
  assert.match(resolved.markdown, /Budget exhausted/);
  const mainBody = resolved.markdown.split("## 附录：未展开记录汇总")[0] ?? "";
  assert.doesNotMatch(mainBody, /finding-refuted/);
  const sarif = buildSarifFromConfirmed(input) as {
    runs: Array<{ results: Array<{ ruleId: string }> }>;
  };
  assert.deepEqual(sarif.runs[0]?.results.map((row) => row.ruleId), ["finding-1"]);
  const archivedConfirmed: ReportInputFinding = {
    ...finding,
    id: "finding-confirmed-archived",
    verify_status: "confirmed",
    disposition: "archived",
  };
  const includeAllInput = reportInput({
    ...input,
    findings: [finding, archivedConfirmed],
    confirmed_findings: [finding],
    excluded_or_archived_findings: [archivedConfirmed],
  });
  const defaultSarif = buildSarifFromConfirmed(includeAllInput) as { runs: Array<{ results: Array<{ ruleId: string }> }> };
  assert.deepEqual(defaultSarif.runs[0]?.results.map((row) => row.ruleId), ["finding-1"]);
  const fullSarif = buildSarifFromConfirmed(includeAllInput, { includeAll: true }) as { runs: Array<{ results: Array<{ ruleId: string }> }> };
  assert.deepEqual(fullSarif.runs[0]?.results.map((row) => row.ruleId), ["finding-1", "finding-confirmed-archived"]);
});


test("status words and duplicate titles cannot cover fifty distinct Findings", () => {
  const findings = Array.from({ length: 50 }, (_, i) => ({
    ...finding, id: `finding-human-${i}`, title: "同名 Finding", verify_status: "needs_human",
    summary: "冻结输入中的具体证据与限制。".repeat(20), quantities: undefined,
  }));
  const input = reportInput({ findings, confirmed_findings: [], needs_human_findings: findings, facts: [] });
  const source = JSON.stringify(input);
  for (const text of ["等待进一步处理。".repeat(20), "## 待人工确认\n同名 Finding\n".repeat(50)]) {
    const resolved = finalizeTaskReportMarkdown(input, text);
    assert.equal(resolved.coverageOk, false);
    assert.equal(resolved.usedDefault, "coverage");
    assert.equal(taskReportCoverageOk(input, resolved.markdown), true);
    assert.equal(resolved.numeric.ok, true);
    assert.ok(Buffer.byteLength(resolved.markdown) > 8192, "Scheduler output is not limited by model summary bytes");
    for (const item of findings) {
      assert.ok(resolved.markdown.includes(`Finding ID：${item.id}\n`));
      assert.ok(resolved.markdown.includes(item.summary));
    }
    assert.equal(JSON.stringify(input), source, "projection must not mutate frozen inputs");
  }
});

test("coverage requires exact, unique IDs in the correct status chapter", () => {
  const input = reportInput({ facts: [] });
  for (const text of [
    `## 已确认\n${finding.title}`,
    `## 已确认\n${finding.id}0`,
    `## 已确认\n${finding.id}-suffix`,
    `## 已确认\n${finding.id}后缀`,
    `## 待人工确认\n${finding.id}`,
    `${finding.id}\n## 已确认\n${finding.title}`,
    `## 已确认\n${finding.id}\n${finding.id}`,
    `## 已确认\n\`\`\`text\n${finding.id}\n\`\`\``,
  ]) assert.equal(taskReportCoverageOk(input, text), false, text);
  assert.equal(taskReportCoverageOk(input, `## 已确认\n- Finding ID：\`${finding.id}\``), true);
  assert.equal(taskReportCoverageOk(input, finalizeTaskReportMarkdown(input, "").markdown), true);
});

test("all status buckets retain their source IDs and use their own chapters", () => {
  const statuses = ["confirmed", "refuted", "inconclusive", "needs_human", "pending"];
  const findings = statuses.map((status) => ({
    ...finding, id: `finding-${status}`, verify_status: status, quantities: undefined,
    verification_policy: status === "pending"
      ? { eligibility: "below_min_verify_severity" as const, min_verify_severity: "high" } : null,
  }));
  const input = reportInput({
    findings, confirmed_findings: [findings[0]!], refuted_findings: [findings[1]!],
    inconclusive_findings: [findings[2]!], needs_human_findings: [findings[3]!],
    excluded_findings: [findings[4]!], facts: [],
  });
  const result = finalizeTaskReportMarkdown(input, "等待");
  assert.equal(taskReportCoverageOk(input, result.markdown), true);
  const misplaced = result.markdown.replace("## 待人工确认 / 验证限制", "## 已确认");
  assert.equal(taskReportCoverageOk(input, misplaced), false);
});


test("equivalent English status headings enforce the same per-ID coverage", () => {
  const input = reportInput({ facts: [] });
  const text = `# Report\n## Confirmed Findings\n${finding.id}\n${formatQuantityLine(quantity)}`;
  const result = finalizeTaskReportMarkdown(input, text);
  assert.equal(result.usedDefault, null);
  assert.equal(result.coverageOk, true);
  assert.equal(taskReportCoverageOk(input, text.replace("Confirmed Findings", "Refuted Findings")), false);
});


test("scheduler prepends frozen plan gaps to both accepted and fallback markdown", () => {
  const input = reportInput({ plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [], truncated: false, limit: 32 } });
  const fallback = finalizeTaskReportMarkdown(input, "");
  assert.match(fallback.markdown, /目标与缺口/);
  assert.match(fallback.markdown, /unknown/);
  const accepted = finalizeTaskReportMarkdown(input, fallback.markdown.slice(fallback.markdown.indexOf("# 任务报告")));
  assert.match(accepted.markdown, /目标与缺口/);
  assert.equal(accepted.usedDefault, null);
});


test("#1251 有审计数据时整篇报告顺序为结果→审计摘要→原始投影→模型正文（下载文件同源）", async () => {
  const { projectPlanGaps } = await import("./domains/plan-protocol/gap-projection.js");
  const { PlanAuditRecord } = await import("@deepsonar/shared-types");
  const plan = { v: 1 as const, goal: "确认当前鉴权边界的实际范围", assumptions: [], tasks: [{ id: "collect", title: "收集当前鉴权边界证据并留档", role: "test",
    description: "收集当前鉴权边界的证据", prompt: "收集已授权的边界证据，保留原始输出与来源记录，供后续独立评审使用并复核。", from: [], depends_on: [], inputs: [],
    expected_outputs: ["boundary-evidence"] }],
    completion: { mode: "explicit_result" as const, description: "边界证据已经过独立评审并保留记录", required_outputs: ["boundary-evidence"] },
    budget: { max_tasks: 2 }, open_questions: [] };
  const audit = PlanAuditRecord.parse({ v: 1, source: "submit_plan", raw: plan, trimmed: null, trim_reasons: [], result: null,
    termination_reason: null, updated_at: "2026-11-24T00:00:00.000Z" });
  const entry = projectPlanGaps("job-gap", { plan_protocol: audit });
  const input = reportInput({ plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [entry], truncated: false, limit: 32 } });
  const body = "# 任务报告\n\n## 已确认问题\n\nfinding-1\n";
  const result = finalizeTaskReportMarkdown(input, body);
  const markdown = result.markdown;
  const reportHead = markdown.indexOf("# 任务报告");
  const summary = markdown.indexOf("## 目标与缺口");
  const detail = markdown.indexOf("### 详细审计数据");
  assert.ok(reportHead >= 0 && reportHead < summary && summary < detail,
    `顺序应为 可信结果→审计摘要→原始投影，实际 ${reportHead}/${summary}/${detail}`);
  assert.match(markdown.slice(detail), /"job_id":\s*"job-gap"/u, "原始投影保留在产品投影里");
});

test("coverage-valid model tails cannot swallow the mandatory leading gap section", () => {
  const input = reportInput({ plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [], truncated: false, limit: 32 } });
  const baseline = finalizeTaskReportMarkdown(input, "").markdown;
  const body = baseline.slice(baseline.indexOf("# 任务报告"));
  for (const tail of ["<!--", "```", "````json", "~~~html", "<div hidden>"]) {
    const candidate = `${body}\n\n${tail}`;
    assert.equal(taskReportCoverageOk(input, candidate), true, "reproduce accepted malformed tail");
    const final = finalizeTaskReportMarkdown(input, candidate);
    assert.equal(final.usedDefault, null);
    // #1251 复核：可信区块整体前置，但第一段必须是平台结论，而不是审计。
    assert.ok(final.markdown.trimStart().startsWith("## 结论（调度器生成）"));
    assert.ok(final.markdown.indexOf("## 结论（调度器生成）") < final.markdown.indexOf("## 目标与缺口"));
    assert.ok(!final.markdown.includes("### 详细审计数据"), "空审计不输出机器数据");
    assert.ok(final.markdown.includes("整体完成仍为 unknown"), "空审计仍说明完成度为未知");
    assert.ok(final.markdown.endsWith(tail));
  }
});

test("#1251 非强制目标报告：结论→审计→原始投影→保留的模型正文（模型正文不被默认报告替换）", async () => {
  const { projectPlanGaps } = await import("./domains/plan-protocol/gap-projection.js");
  const { PlanAuditRecord } = await import("@deepsonar/shared-types");
  const plan = { v: 1 as const, goal: "确认当前鉴权边界的实际范围", assumptions: [], tasks: [{ id: "collect", title: "收集当前鉴权边界证据并留档", role: "test",
    description: "收集当前鉴权边界的证据", prompt: "收集已授权的边界证据，保留原始输出与来源记录，供后续独立评审使用并复核。", from: [], depends_on: [], inputs: [],
    expected_outputs: ["boundary-evidence"] }],
    completion: { mode: "explicit_result" as const, description: "边界证据已经过独立评审并保留记录", required_outputs: ["boundary-evidence"] },
    budget: { max_tasks: 2 }, open_questions: [] };
  const audit = PlanAuditRecord.parse({ v: 1, source: "submit_plan", raw: plan, trimmed: null, trim_reasons: [], result: null,
    termination_reason: null, updated_at: "2026-11-24T00:00:00.000Z" });
  const input = reportInput({ plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [projectPlanGaps("job-gap", { plan_protocol: audit })], truncated: false, limit: 32 } });
  const agentMarkdown = [
    "# 任务报告",
    "",
    "## Confirmed",
    "",
    "- finding-1 ELF slot inventory drifted：774 Ghidra records after 37 LDDW fold（口径：811 8-byte ELF slots minus folded LDDW aliases）。",
    "",
    "模型自述的补充说明保留在正文，但不得被当成任务达标结论。",
  ].join("\n");
  assert.equal(taskReportCoverageOk(input, agentMarkdown), true);
  const final = finalizeTaskReportMarkdown(input, agentMarkdown);
  assert.equal(final.usedDefault, null, "通过覆盖与数值校验的模型正文必须保留，不能回退默认报告");
  const conclusion = final.markdown.indexOf("## 结论（调度器生成）");
  const summary = final.markdown.indexOf("## 目标与缺口");
  const detail = final.markdown.indexOf("### 详细审计数据");
  const body = final.markdown.indexOf("模型自述的补充说明保留在正文");
  assert.ok(conclusion === 0, `首段必须是平台结论，实际 ${conclusion}`);
  assert.ok(conclusion < summary && summary < detail && detail < body, `顺序应为 结论→摘要→投影→正文，实际 ${conclusion}/${summary}/${detail}/${body}`);
  assert.ok(!final.markdown.includes("# 任务报告："), "不得复制整份默认报告");

});

test("contracted task reports cannot promote model prose or technical confirmation to task success", async () => {
  const { projectTaskOutcomeReport } = await import("./task-outcome-report.js");
  const projection = projectTaskOutcomeReport({
    canvasContract: { schema_version: 1, template_id: "engineering", template_version: 1, objective: "Implement the agreed change", targets: ["fixture/repo"],
      scope: ["Tests and implementation"], evidence: ["Retained test output"], acceptance: ["Regression passes"],
      outcome: { mode: "task_defined" } },
    canvasExists: true, canvasId: "canvas-1", projectId: "project-1", findings: [], availableEvidenceRefs: [],
  });
  assert.equal(projection.mode, "contracted");
  const input = reportInput({ task_outcome: projection });
  const resolved = finalizeTaskReportMarkdown(input, "## 已确认问题\nFinding ID：finding-1\n所有任务判据已达标，可以领取赏金。" );
  assert.equal(resolved.usedDefault, "task_outcome");
  assert.doesNotMatch(resolved.markdown, /所有任务判据已达标|可以领取赏金/);
  assert.match(resolved.markdown, /blocked|not_assessed/);
  assert.equal(resolved.numeric.ok, true, "deterministic outcome report preserves numeric anchors");
  const sarif = buildSarifFromConfirmed(input) as { runs: Array<{ results: unknown[]; properties: Record<string, unknown> }> };
  assert.deepEqual(sarif.runs[0]!.results, []);
  assert.equal(sarif.runs[0]!.properties.task_satisfied_count, 0);
  assert.equal(input.statistics.confirmed_count, 1, "technical ledger is not rewritten");
});

test("new uncontracted reports remain explicitly unassessed and preserve technical-only SARIF", async () => {
  const { projectTaskOutcomeReport } = await import("./task-outcome-report.js");
  const projection = projectTaskOutcomeReport({ canvasContract: undefined, canvasExists: true,
    canvasId: "canvas-1", projectId: "project-1", findings: [], availableEvidenceRefs: [] });
  const input = reportInput({ task_outcome: projection });
  const resolved = finalizeTaskReportMarkdown(input, "The entire task has passed all acceptance criteria.");
  assert.equal(resolved.usedDefault, "task_outcome");
  assert.doesNotMatch(resolved.markdown, /entire task has passed/);
  assert.match(resolved.markdown, /not_assessed/);
  const sarif = buildSarifFromConfirmed(input) as { runs: Array<{ results: unknown[]; properties: Record<string, unknown> }> };
  assert.equal(sarif.runs[0]!.results.length, 1);
  assert.equal(sarif.runs[0]!.properties.result_semantics, "technical_verification_only");
  assert.equal(sarif.runs[0]!.properties.task_assessment, "not_assessed");
});

test("deterministic task reports retain identity, goal and scope even without a contract or Findings", async () => {
  const { projectTaskOutcomeReport } = await import("./task-outcome-report.js");
  const { normalizeTaskContract } = await import("@deepsonar/shared-types");
  for (const contract of [undefined, normalizeTaskContract({ schema_version: 1, template_id: "engineering", template_version: 1,
    objective: "Review parser", targets: ["parser"], scope: ["Approved module only"], evidence: ["Tests"], acceptance: ["Regression checked"] })]) {
    const projection = projectTaskOutcomeReport({ canvasContract: contract, canvasExists: true,
      canvasId: "canvas-context", projectId: "project-context", findings: [], availableEvidenceRefs: [] });
    assert.equal(projection.mode, contract ? "contracted" : "unassessed");
    const input = reportInput({ task_outcome: projection,
      task: { canvas_id: "canvas-context", project_id: "project-context", title: "Empty research task ``` <script>",
        goal: "Check the agreed parser behavior", kind: "standard", effective_finding_protocol: { default_profile: "general" } },
      scope_and_coverage: { goal: "Check the agreed parser behavior", network_policy: { allow_egress: false },
        effective_finding_protocol: { default_profile: "general" }, authorized_scope: "Approved module only" },
      statistics: { findings_total: 0, confirmed_count: 0, needs_human_count: 0, refuted_count: 0,
        inconclusive_count: 0, excluded_count: 0, confirmed_by_severity: {} },
      findings: [], confirmed_findings: [], facts: [], plan_gaps: undefined });
    const result = finalizeTaskReportMarkdown(input, "Task goals all achieved");
    assert.equal(result.usedDefault, "task_outcome");
    for (const value of ["canvas-context", "project-context", "Empty research task", "Check the agreed parser behavior",
      "Approved module only", '"allow_egress": false', '"default_profile": "general"']) assert.ok(result.markdown.includes(value), value);
    assert.doesNotMatch(result.markdown, /Task goals all achieved|<script>/);
    assert.ok(result.markdown.includes("\\u0060\\u0060\\u0060"), "untrusted title cannot close the data fence");
  }
});

test("#1256 报告只写匿名知识摘要：没有条目/版本 id 与标题", async () => {
  const { knowledgeSummary, renderKnowledgeRefsSection } = await import("./report.js");
  const summary = knowledgeSummary([
    { version_id: "ver-1", reads: 2, outcome: "success" },
    { version_id: "ver-2", reads: 1, outcome: null },
  ]);
  assert.deepEqual(summary, { versions: 2, reads: 3, rated: 1 });
  const section = renderKnowledgeRefsSection(summary);
  assert.match(section, /共读取 2 个知识版本，累计 3 次/u);
  assert.match(section, /其中 1 个版本有显式反馈/u);
  assert.match(section, /读取不等于采用/u);
  assert.ok(!section.includes("ver-1"), "版本 id 不得进入正文");
  assert.equal(renderKnowledgeRefsSection({ versions: 0, reads: 0, rated: 0 }), "");
  assert.equal(renderKnowledgeRefsSection(undefined), "");
});

test("#1256 非目标报告把知识摘要放在结论之后、审计之前", async () => {
  const { finalizeTaskReportMarkdown } = await import("./report.js");
  const input = reportInput({
    knowledge_summary: { versions: 1, reads: 3, rated: 0 },
    plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [], truncated: false, limit: 32 },
  });
  const final = finalizeTaskReportMarkdown(input, "too short");
  const body = final.markdown.indexOf("# 任务报告");
  const knowledge = final.markdown.indexOf("## 本轮读取的项目知识（摘要）");
  const audit = final.markdown.indexOf("## 目标与缺口");
  assert.ok(body === 0, "默认报告仍是最前");
  assert.ok(body < knowledge && knowledge < audit, `顺序应为 正文→摘要→审计，实际 ${body}/${knowledge}/${audit}`);
  assert.match(final.markdown, /共读取 1 个知识版本，累计 3 次/u);
});

test("#2020 review: model-authored task report always carries deterministic appendix without duplicate heading", () => {
  const lowFinding: ReportInputFinding = {
    ...finding,
    id: "finding-low-9",
    title: "Low primitive banner",
    severity: "low",
    verify_status: "pending",
    quantities: [],
    verification_policy: { eligibility: "below_min_verify_severity", min_verify_severity: "medium" },
  };
  const dismissedFinding: ReportInputFinding = {
    ...finding,
    id: "finding-fp-7",
    title: "Confirmed false positive",
    severity: "medium",
    verify_status: "refuted",
    disposition: "rejected_fp",
    quantities: [],
  };
  const input = reportInput({
    findings: [finding, lowFinding, dismissedFinding],
    confirmed_findings: [finding],
    excluded_findings: [lowFinding],
    excluded_or_archived_findings: [dismissedFinding],
    refuted_findings: [dismissedFinding],
  });
  const baseAgentText = [
    "# 任务报告",
    "",
    "## 已确认",
    "",
    `- finding-1 ${finding.title}：${formatQuantityLine(quantity)}`,
  ].join("\n");

  const withoutAppendix = finalizeTaskReportMarkdown(input, baseAgentText);
  assert.equal(withoutAppendix.usedDefault, null);
  assert.equal((withoutAppendix.markdown.match(/## 附录：未展开记录汇总/gu) ?? []).length, 1);
  assert.match(withoutAppendix.markdown, /低于门槛的原语（1 条）/);
  assert.match(withoutAppendix.markdown, /已驳回 \/ 归档 \/ 确认误报（1 条）/);
  assert.match(withoutAppendix.markdown, /finding-low-9/);
  assert.match(withoutAppendix.markdown, /finding-fp-7/);

  const withPartialModelAppendix = [
    baseAgentText,
    "",
    "## 附录：未展开记录汇总",
    "",
    "- 模型自写不完整附录（缺少 finding-low-9 与 finding-fp-7）",
    "",
    "## 补充说明",
    "",
    "保留后续说明。",
  ].join("\n");
  const replaced = finalizeTaskReportMarkdown(input, withPartialModelAppendix);
  assert.equal(replaced.usedDefault, null);
  assert.equal((replaced.markdown.match(/## 附录：未展开记录汇总/gu) ?? []).length, 1);
  assert.doesNotMatch(replaced.markdown, /模型自写不完整附录/);
  assert.match(replaced.markdown, /finding-low-9/);
  assert.match(replaced.markdown, /finding-fp-7/);
  assert.match(replaced.markdown, /保留后续说明。/);
});

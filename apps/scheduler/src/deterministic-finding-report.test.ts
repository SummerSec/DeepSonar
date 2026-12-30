import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "./config.js";
import {
  compactTaskReportInputForFreeze,
  DETERMINISTIC_FINDING_REPORT_SUMMARY,
  executeDeterministicFindingReportJob,
  hydrateTaskReportInput,
  isDeterministicFindingReportJob,
  renderDeterministicFindingMarkdown,
  resolveFindingReportMode,
} from "./deterministic-finding-report.js";
import {
  buildSarifFromConfirmed,
  finalizeFindingReportJob,
  finalizeFindingReportMarkdown,
  type FindingReportInput,
  type ReportInput,
  type ReportInputFinding,
} from "./report.js";

function sampleFindingInput(overrides: Partial<FindingReportInput> = {}): FindingReportInput {
  return {
    scope: "finding",
    report_version: 1,
    frozen_at: "2026-12-23T12:00:00.000Z",
    input_budget_chars: 64_000,
    input_truncated: false,
    project: { id: "11111111-1111-4111-8111-111111111111", name: "DemoSec" },
    task: {
      canvas_id: "22222222-2222-4222-8222-222222222222",
      title: "认证模块安全审计",
      effective_finding_protocol: null,
    },
    finding: {
      id: "33333333-3333-4333-8333-333333333333",
      fingerprint: "fp-reset-replay-001",
      title: "密码重置令牌可重复使用导致账户接管",
      severity: "high",
      profile: "security",
      category: "authentication",
      tags: ["auth", "replay"],
      evidence_refs: ["fact-1"],
      scoring: { standard: "CVSS", version: "3.1", base_score: 8.1, vector: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H" },
      location: "apps/api/src/auth/reset.ts:88",
      summary: "成功重置密码后未使令牌失效，重放同一令牌可再次修改目标账户密码。",
      verify_status: "confirmed",
      source_job_id: "44444444-4444-4444-8444-444444444444",
      details: { rule_id: "AUTH-RESET-REPLAY", impact: { victim_resource: "目标账户密码" } },
      quantities: [{ value: 2, unit: "requests", basis: "实测同一令牌连续两次提交均返回 HTTP 200" }],
    },
    verification_rounds: [
      {
        attempt: 1,
        status: "succeeded",
        proposed_verdict: "confirmed",
        final_outcome: "confirmed",
        summary: "独立 review 与 runtime_test 均支持重放复现",
        error: null,
        created_at: "2026-12-23T11:50:00.000Z",
        finished_at: "2026-12-23T11:55:00.000Z",
      },
    ],
    evidence: {
      review: [{ id: "rev-1", outcome: "supports" }],
      test: [{ id: "tst-1", outcome: "supports" }],
      missing: [],
      omitted: { review: 0, test: 0, rounds: 0 },
    },
    limitations: ["仅在隔离测试环境验证"],
    ...overrides,
  };
}

function makeTaskFinding(id: string, status: string, severity = "high"): ReportInputFinding {
  return {
    id,
    title: `安全发现 ${id}`,
    severity,
    profile: "security",
    category: "authz",
    tags: ["authz"],
    evidence_refs: [`ref-${id}`],
    scoring: null,
    location: `src/handler/${id}.ts:42`,
    summary: `详细描述与复现链 ${id}：` + "证据细节".repeat(120),
    verify_status: status,
    final_verification_round: { attempt: 1, final_outcome: status },
    review_evidence: [{ id: `rev-${id}`, outcome: "supports", note: "复核证据".repeat(40) }],
    test_evidence: [{ id: `tst-${id}`, outcome: "supports", note: "测试证据".repeat(40) }],
    limitations: ["仅覆盖主流程"],
    verification_policy: status === "pending" ? { eligibility: "below_min_verify_severity", min_verify_severity: "medium" } : null,
  };
}

test("A-V1: finding_report defaults to deterministic zero-LLM mode; only task_report or explicit llm_polish runs LLM", () => {
  assert.equal(resolveFindingReportMode({}), "deterministic");
  assert.equal(resolveFindingReportMode({ report_mode: "deterministic" }), "deterministic");
  assert.equal(resolveFindingReportMode({ report_mode: "llm_polish" }), "llm_polish");
  assert.equal(resolveFindingReportMode({ llm_polish: true }), "llm_polish");

  assert.equal(
    isDeterministicFindingReportJob({ type: "report", payload_json: { kind: "finding_report" } }),
    true,
  );
  assert.equal(
    isDeterministicFindingReportJob({
      type: "report",
      payload_json: { kind: "finding_report", report_mode: "deterministic" },
    }),
    true,
  );
  assert.equal(
    isDeterministicFindingReportJob({
      type: "report",
      payload_json: { kind: "finding_report", report_mode: "llm_polish" },
    }),
    false,
  );
  assert.equal(
    isDeterministicFindingReportJob({
      type: "report",
      payload_json: { kind: "task_report" },
    }),
    false,
  );
  assert.equal(
    isDeterministicFindingReportJob({
      type: "verify_finding",
      payload_json: { kind: "finding_report" },
    }),
    false,
  );
});

test("A-V1: deterministic finding_report renders full Markdown with verbatim quantities and clean mode marker", () => {
  const input = sampleFindingInput();
  const direct = renderDeterministicFindingMarkdown(input);
  assert.match(direct, /密码重置令牌可重复使用导致账户接管/);
  assert.match(direct, /33333333-3333-4333-8333-333333333333/);
  assert.match(direct, /CVSS 3\.1 · 8\.1/);
  assert.match(direct, /apps\/api\/src\/auth\/reset\.ts:88/);
  assert.match(direct, /2 requests/);
  assert.match(direct, /Review evidence: 1/);
  assert.match(direct, /Test evidence: 1/);

  const finalized = finalizeFindingReportMarkdown(input, DETERMINISTIC_FINDING_REPORT_SUMMARY);
  assert.equal(finalized.usedDefault, "deterministic");
  assert.equal(finalized.numeric.ok, true);
  assert.ok(finalized.markdown.includes(input.finding.id));
  assert.ok(finalized.markdown.includes("2 requests"));

  // 当走 llm_polish 并提供合格 Markdown 正文（含数值与 verbatim basis）时，仍保留模型正文
  const llmText = `# 报告 ${input.finding.id}\n\n确认问题，数量口径：2 requests（实测同一令牌连续两次提交均返回 HTTP 200）。`;
  const polished = finalizeFindingReportMarkdown(input, llmText);
  assert.equal(polished.usedDefault, null);
  assert.equal(polished.numeric.ok, true);
  assert.ok(polished.markdown.includes("数量口径：2 requests"));
  assert.doesNotMatch(polished.markdown, /证据完整性声明|shared_asset_evidence_incomplete/);

  // #1854：即使非 task_outcome / 非 deterministic（usedDefault === null），必需共享资产缺失也必须强制披露
  const withOmittedCount = finalizeFindingReportMarkdown(
    { ...input, shared_asset_sources_required_omitted: 2 },
    llmText,
  );
  assert.equal(withOmittedCount.usedDefault, null);
  assert.match(withOmittedCount.markdown, /## 证据完整性声明/);
  assert.match(withOmittedCount.markdown, /2 份必需共享资产未纳入冻结来源/);
  assert.match(withOmittedCount.markdown, /shared_asset_evidence_incomplete=true/);

  const withIncompleteFlag = finalizeFindingReportMarkdown(
    { ...input, shared_asset_sources_required_omitted: 0, shared_asset_evidence_incomplete: true },
    llmText,
  );
  assert.equal(withIncompleteFlag.usedDefault, null);
  assert.match(withIncompleteFlag.markdown, /至少 1 份必需共享资产未纳入冻结来源/);

  const withZeroOmitted = finalizeFindingReportMarkdown(
    { ...input, shared_asset_sources_required_omitted: 0, shared_asset_evidence_incomplete: false },
    llmText,
  );
  assert.doesNotMatch(withZeroOmitted.markdown, /证据完整性声明|shared_asset_evidence_incomplete/);
});

test("A-T3: compactTaskReportInputForFreeze removes 2x duplicate findings and hydrateTaskReportInput restores losslessly", () => {
  const f1 = makeTaskFinding("f-confirmed-1", "confirmed", "critical");
  const f2 = makeTaskFinding("f-confirmed-2", "confirmed", "high");
  const f3 = makeTaskFinding("f-refuted-1", "refuted", "high");
  const f4 = makeTaskFinding("f-inconclusive-1", "inconclusive", "medium");
  const f5 = makeTaskFinding("f-human-1", "needs_human", "high");
  const f6 = makeTaskFinding("f-excluded-1", "pending", "low");

  const fullInput: ReportInput = {
    task: {
      canvas_id: "22222222-2222-4222-8222-222222222222",
      title: "全量任务",
      goal: "审计核心接口",
      project_id: "11111111-1111-4111-8111-111111111111",
      kind: "standard",
      effective_finding_protocol: null,
    },
    statistics: {
      findings_total: 6,
      confirmed_count: 2,
      needs_human_count: 1,
      refuted_count: 1,
      inconclusive_count: 1,
      excluded_count: 1,
      confirmed_by_severity: { critical: 1, high: 1 },
    },
    findings: [f1, f2, f3, f4, f5, f6],
    confirmed_findings: [f1, f2],
    needs_human_findings: [f5],
    refuted_findings: [f3],
    inconclusive_findings: [f4],
    excluded_findings: [f6],
    seed_findings: [],
    scope_and_coverage: { notes: "full" },
    evidence: [],
  };

  const fullBytes = Buffer.byteLength(JSON.stringify(fullInput, null, 2), "utf8");
  const compacted = compactTaskReportInputForFreeze(fullInput);
  const compactJson = JSON.stringify(compacted, null, 2);
  const compactBytes = Buffer.byteLength(compactJson, "utf8");

  // 确认五个冗余对象数组已移除，且总体体积显著下降（>=35%）
  assert.equal("confirmed_findings" in compacted, false);
  assert.equal("needs_human_findings" in compacted, false);
  assert.equal("refuted_findings" in compacted, false);
  assert.equal("inconclusive_findings" in compacted, false);
  assert.equal("excluded_findings" in compacted, false);
  assert.equal("excluded_or_archived_findings" in compacted, false);
  assert.deepEqual(compacted.finding_buckets, {
    confirmed: ["f-confirmed-1", "f-confirmed-2"],
    needs_human: ["f-human-1"],
    refuted: ["f-refuted-1"],
    inconclusive: ["f-inconclusive-1"],
    excluded: ["f-excluded-1"],
    excluded_or_archived: ["f-refuted-1"],
  });
  assert.ok(
    compactBytes < fullBytes * 0.65,
    `compacted task report input (${compactBytes}B) should be <65% of duplicate full (${fullBytes}B)`,
  );

  // 无损还原后与原输入及 SARIF 输出逐字段等价
  const hydrated = hydrateTaskReportInput(JSON.parse(compactJson) as Record<string, unknown>);
  assert.deepEqual(hydrated, { ...fullInput, excluded_or_archived_findings: fullInput.refuted_findings });
  assert.deepEqual(buildSarifFromConfirmed(hydrated), buildSarifFromConfirmed(fullInput));

  // 兼容历史已冻结快照（无 finding_buckets，含五个旧数组）
  const legacyHydrated = hydrateTaskReportInput(JSON.parse(JSON.stringify(fullInput)) as Record<string, unknown>);
  assert.deepEqual(legacyHydrated, fullInput);
});

test("A-V1: executeDeterministicFindingReportJob forwards attemptId on done and fails closed on stale or invalid input", async () => {
  const input = sampleFindingInput();
  const inputJson = JSON.stringify(input);
  const inputSha = createHash("sha256").update(inputJson, "utf8").digest("hex");
  const job = {
    id: "55555555-5555-4555-8555-555555555555",
    type: "report",
    project_id: input.project.id,
    canvas_id: input.task.canvas_id,
    finding_id: input.finding.id,
    payload_json: {
      kind: "finding_report",
      report_mode: "deterministic",
      finding_id: input.finding.id,
      report_version: input.report_version,
      report_input_uri: `finding-reports/${input.finding.id}/v${input.report_version}/report-input.json`,
      report_input_sha256: inputSha,
      report_input_json: inputJson,
    },
  };
  const attemptId = "66666666-6666-4666-8666-666666666666";
  const calls: Array<{ step: string; jobId: string; attemptId: string; summary?: string }> = [];

  const settled = await executeDeterministicFindingReportJob(job, attemptId, {
    enterRunning: async (jId, aId) => {
      calls.push({ step: "enter", jobId: jId, attemptId: aId });
      return true;
    },
    ingestDone: async (jId, summary, aId) => {
      calls.push({ step: "done", jobId: jId, attemptId: aId, summary });
    },
  });
  assert.deepEqual(settled, { settled: true, findingId: input.finding.id });
  assert.deepEqual(calls, [
    { step: "enter", jobId: job.id, attemptId },
    { step: "done", jobId: job.id, attemptId, summary: DETERMINISTIC_FINDING_REPORT_SUMMARY },
  ]);

  // Stale / cancelled attempt must exit cleanly without emitting done
  let staleDoneCalled = false;
  const stale = await executeDeterministicFindingReportJob(job, attemptId, {
    enterRunning: async () => false,
    ingestDone: async () => {
      staleDoneCalled = true;
    },
  });
  assert.deepEqual(stale, { settled: false, findingId: input.finding.id });
  assert.equal(staleDoneCalled, false);

  // Invalid frozen input fails closed before emitting done
  let invalidDoneCalled = false;
  await assert.rejects(
    executeDeterministicFindingReportJob(job, attemptId, {
      enterRunning: async () => true,
      readInput: () => Buffer.from(JSON.stringify({ scope: "task" }), "utf8"),
      ingestDone: async () => {
        invalidDoneCalled = true;
      },
    }),
    /invalid frozen input/,
  );
  assert.equal(invalidDoneCalled, false);

  // Source-level guarantee: default path writes lease_expires_at, updates attempt phase, and passes attemptId on done
  const implSource = readFileSync(new URL("./deterministic-finding-report.ts", import.meta.url), "utf8");
  assert.match(implSource, /config\.timeouts\.leaseTtlSec \* 1000/);
  assert.match(implSource, /updateAttemptResource\(tx,\s*attemptId,\s*\{\s*sandboxId:\s*null,\s*phase:\s*"provisioned",\s*\}\)/);
  assert.match(implSource, /lifecycle\.transitionJob\(jobId,\s*"running",\s*\{\s*started_at:\s*now,\s*lease_expires_at:\s*leaseExpiresAt,\s*\}\)/);
  assert.match(implSource, /await ingestEvent\(\s*jobId,\s*\{[\s\S]*?type: "done"[\s\S]*?\},\s*attemptId,\s*\)/);
});

test("A-V1: dispatcher routes deterministic finding_report after materializeReportInput without gateway budget or sandbox", () => {
  const dispatcherSource = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  assert.match(dispatcherSource, /const deterministicFindingReport = isDeterministicFindingReportJob\(job\);/);
  assert.match(dispatcherSource, /if \(useReal && !deterministicFindingReport\)/);
  assert.match(
    dispatcherSource,
    /assertFrozenCliCapabilities\(snapshot\);\s*if \(job\.type === "report"\) await materializeReportInput\(job\);\s*if \(deterministicFindingReport\) \{\s*await executeDeterministicFindingReportJob\(job, attemptId\);\s*return;\s*\}/,
  );
});

test("#1979 finalizeFindingReportJob persists formal_verification in finding_reports.summary_json (proved and null)", async () => {
  const mutableStorage = config.storage as { blobDir: string };
  const prevBlobDir = mutableStorage.blobDir;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ds-report-fv-"));
  mutableStorage.blobDir = tmpDir;
  try {
    const provedFv: NonNullable<FindingReportInput["finding"]["formal_verification"]> = {
      status: "proved",
      mode: "advisory",
      deduction_proved: true,
      independent_evidence_bound: true,
      sources_anchored: true,
      artifact_anchored: true,
      formal_verified: true,
      blocking: false,
      would_block: false,
      override: null,
      request_source: "independent_fact",
      source_fact_id: "fact-1",
      subject_revision: "rev-1",
      rule: "CWE-125",
      verdict: "proved",
      lifted_parents: ["CWE-119"],
      failed_gates: [],
      axioms: ["propext"],
      verified_sources: [],
      elapsed_ms: 1.2,
      reason: null,
      correction_hint: null,
    };
    const cases: Array<[string, FindingReportInput["finding"]["formal_verification"]]> = [
      ["proved", provedFv],
      ["null", undefined],
    ];
    for (const [label, fv] of cases) {
      const findingId = label === "proved"
        ? "33333333-3333-4333-8333-333333333333"
        : "55555555-5555-4555-8555-555555555555";
      const input = sampleFindingInput({
        finding: {
          ...sampleFindingInput().finding,
          id: findingId,
          formal_verification: fv,
        },
      });
      const inputBytes = Buffer.from(JSON.stringify(input), "utf8");
      const inputSha = createHash("sha256").update(inputBytes).digest("hex");
      const reportDir = path.join(tmpDir, "finding-reports", findingId, "v1");
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(path.join(reportDir, "report-input.json"), inputBytes);

      let capturedSummary: Record<string, unknown> | null = null;
      let capturedFailedError: string | null = null;
      const mockTx = Object.assign(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const query = strings.join(" ");
          if (query.includes("SELECT * FROM finding_reports")) {
            return [{
              id: `report-${label}`,
              finding_id: findingId,
              version: 1,
              status: "pending",
              input_uri: `finding-reports/${findingId}/v1/report-input.json`,
              input_sha256: inputSha,
            }];
          }
          if (query.includes("UPDATE finding_reports SET status = 'failed'")) {
            capturedFailedError = String(values[0] ?? "");
          }
          if (query.includes("UPDATE finding_reports SET status = 'succeeded'")) {
            capturedSummary = values[0] as Record<string, unknown>;
          }
          return [];
        },
        { json: (v: unknown) => v },
      );

      await finalizeFindingReportJob(
        mockTx as unknown as Parameters<typeof finalizeFindingReportJob>[0],
        {
          id: `job-${label}`,
          type: "report",
          canvas_id: input.task.canvas_id,
          project_id: input.project.id,
          finding_id: findingId,
          payload_json: {
            kind: "finding_report",
            finding_id: findingId,
            report_version: 1,
            report_input_json: inputBytes.toString("utf8"),
            report_input_sha256: inputSha,
            report_input_uri: `finding-reports/${findingId}/v1/report-input.json`,
          },
        },
        { summary: "deterministic report body" },
      );
      assert.equal(capturedFailedError, null, `${label}: finalizeFindingReportJob failed: ${capturedFailedError}`);
      assert.ok(capturedSummary, `${label}: expected UPDATE finding_reports with summary_json`);
      if (label === "proved") {
        assert.deepEqual(
          (capturedSummary as Record<string, unknown>).formal_verification,
          fv,
          "summary_json.formal_verification must match input.finding.formal_verification",
        );
      } else {
        assert.equal((capturedSummary as Record<string, unknown>).formal_verification, null);
      }
    }
  } finally {
    mutableStorage.blobDir = prevBlobDir;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

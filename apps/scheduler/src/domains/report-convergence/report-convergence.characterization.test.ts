import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { buildSarifFromConfirmed, classifyTaskReportAvailability, type ReportInput } from "../../report.js";

test("classifyTaskReportAvailability maps gate blockers to panel reasons", () => {
  assert.equal(
    classifyTaskReportAvailability({
      canvasExists: false,
      rootStatus: null,
      minVerifySeverity: null,
      blockers: [],
      problems: [],
    }).reason,
    "canvas_not_found",
  );
  assert.equal(
    classifyTaskReportAvailability({
      rootStatus: "running",
      minVerifySeverity: "high",
      blockers: [],
      problems: [],
    }).reason,
    "root_not_ready",
  );
  assert.equal(
    classifyTaskReportAvailability({
      rootStatus: "analysis_complete",
      minVerifySeverity: "high",
      blockers: ["active_work"],
      problems: [],
    }).reason,
    "active_work",
  );
  assert.equal(
    classifyTaskReportAvailability({
      rootStatus: "analysis_complete",
      minVerifySeverity: "high",
      blockers: ["finding_pending"],
      problems: [
        {
          finding_id: "f1",
          title: "xss",
          severity: "high",
          verify_status: "pending",
          issue: "waiting",
          in_care_scope: true,
        },
      ],
    }).reason,
    "findings_not_converged",
  );
  assert.equal(
    classifyTaskReportAvailability({
      rootStatus: "report_failed",
      minVerifySeverity: "high",
      blockers: [],
      problems: [],
    }).reason,
    "report_failed",
  );
});

test("buildSarifFromConfirmed emits a SARIF 2.1.0 run for confirmed findings", () => {
  const input: ReportInput = {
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
    findings: [],
    confirmed_findings: [
      {
        id: "finding-1",
        title: "XSS",
        severity: "high",
        profile: "generic",
        category: "xss",
        tags: [],
        evidence_refs: [],
        scoring: null,
        location: "app.ts:10",
        summary: "reflected xss",
        verify_status: "confirmed",
        final_verification_round: null,
        review_evidence: [],
        test_evidence: [],
        limitations: [],
        verification_policy: null,
      },
    ],
    needs_human_findings: [],
    refuted_findings: [],
    inconclusive_findings: [],
    excluded_findings: [],
    seed_findings: [],
    scope_and_coverage: {},
    evidence: [],
  };
  const sarif = buildSarifFromConfirmed(input) as {
    version: string;
    runs: Array<{ results: Array<{ ruleId: string; level: string }> }>;
  };
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs[0]?.results[0]?.ruleId, "finding-1");
  assert.equal(sarif.runs[0]?.results[0]?.level, "error");
});

test("task report node materialization links root -> report with a child edge", () => {
  const source = readFileSync(new URL("../../report.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /SELECT id FROM canvas_nodes WHERE canvas_id = \$\{canvasId\} AND node_type = 'root' LIMIT 1[\s\S]{0,420}INSERT INTO canvas_edges \(canvas_id, from_node_id, to_node_id, edge_type\)[\s\S]{0,220}\$\{rootNode\.id\}, \$\{reportNodeId\}, 'child'/,
  );
});

test("report-convergence has one implementation home and no forwarding adapter", () => {
  assert.equal(existsSync(new URL("./application.ts", import.meta.url)), false);
  assert.equal(existsSync(new URL("./ports.ts", import.meta.url)), false);
});

test("failed task reports settle Root instead of leaving reporting forever", () => {
  const source = readFileSync(new URL("../../report.ts", import.meta.url), "utf8");
  assert.match(source, /settleFailedTaskReport/);
  assert.match(source, /ROOT_STATUS_REPORT_FAILED/);
  assert.doesNotMatch(source, /Root 保持 reporting/);
});

test("#1624 report availability and dispatch distinguish active_attempt and unsettled_effect from findings_not_converged", () => {
  const activeAttempt = classifyTaskReportAvailability({
    rootStatus: "analysis_complete",
    minVerifySeverity: "high",
    blockers: ["active_attempt"],
    problems: [],
  });
  assert.equal(activeAttempt.reason, "active_work");

  const unsettled = classifyTaskReportAvailability({
    rootStatus: "analysis_complete",
    minVerifySeverity: "high",
    blockers: ["unsettled_effect"],
    problems: [],
    blockingEffects: [{
      effect_row_id: "eff-row-1",
      effect_id: "agent_run:1",
      job_id: "job-1",
      job_type: "audit",
      job_status: "failed",
      attempt_id: "attempt-1",
      effect_kind: "agent_run",
      status: "unknown",
      replay_policy: "never",
      ledger_settlement_status: null,
      missing_evidence: "exact_host_destroy_receipt",
      owner_role: "admin",
      diagnostics_path: "/jobs/job-1/recovery-diagnostics",
      settlement_path: "/jobs/job-1/effects/eff-row-1/settlement",
    }],
    usageAwaitingVerification: [{
      effect_row_id: "eff-row-2",
      effect_id: "gateway_model_request:tok:103",
      job_id: "job-2",
      job_type: "audit",
      job_status: "succeeded",
      attempt_id: "attempt-2",
      effect_kind: "gateway_model_request",
      status: "unknown",
      replay_policy: "never",
      ledger_settlement_status: "unknown",
      missing_evidence: "job_usage_ledger_settled",
      owner_role: "platform_administrator",
      diagnostics_path: "/jobs/job-2/recovery-diagnostics",
      settlement_path: null,
    }],
    blockingEffectsTruncated: false,
    usageAwaitingVerificationTruncated: true,
  });
  assert.equal(unsettled.reason, "unsettled_effect");
  assert.equal(unsettled.blocking_effects.length, 1);
  assert.equal(unsettled.blocking_effects_truncated, false);
  assert.equal(unsettled.usage_awaiting_verification.length, 1);
  assert.equal(unsettled.usage_awaiting_verification_truncated, true);

  const source = readFileSync(new URL("../../report.ts", import.meta.url), "utf8");
  assert.match(source, /gate\.blockers\.includes\("unsettled_effect"\)/);
  assert.match(source, /gate\.blockers\.includes\("active_attempt"\)/);
});

test("GET /findings/:id/reports selects openui_uri and openui_sha256 for interactive Finding reports", () => {
  const source = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /app\.get\("\/findings\/:id\/reports"[\s\S]{0,400}SELECT id, version, status, summary_json, openui_uri, openui_sha256, error, created_at FROM finding_reports/,
  );
});

import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyVerifyTerminalReason,
  isVerifyConvergedStatus,
  isVerifyPolicyGapReason,
  shouldCreateHumanBlocker,
} from "./verify-terminal.js";

test("P6 classifier maps budget and fact-first reasons off needs_human", () => {
  assert.equal(classifyVerifyTerminalReason("fact_first_rejected"), "refuted");
  assert.equal(classifyVerifyTerminalReason("fact_first_conflict"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("max_followup_depth"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("max_followups_per_job"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("max_verification_rounds"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("max_verification_rounds_no_new_evidence"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("no_progress:insufficient"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("max_hub_rounds"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("max_hub_rounds:unlimited_guard"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("boot_stale_verify_success"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("verify_cancelled"), "inconclusive");
  assert.equal(classifyVerifyTerminalReason("verification_limit"), "inconclusive");
});

test("capability-boundary reasons stay needs_human", () => {
  for (const reason of ["verify_needs_human", "credential", "missing_device", "business_decision",
    "capability_limit", "external_authorization"]) {
    assert.equal(classifyVerifyTerminalReason(reason), "needs_human", reason);
  }
  assert.equal(shouldCreateHumanBlocker("needs_human"), true);
  assert.equal(shouldCreateHumanBlocker("refuted"), false);
  assert.equal(shouldCreateHumanBlocker("inconclusive"), false);
});

// #890: production had 35 of 37 needs_human Findings parked by our own machinery
// (budget, cancellation, stalled wake, stale round found at boot). Those must converge
// truthfully instead of borrowing human attention.
test("Scheduler-side reasons converge as inconclusive instead of needs_human", () => {
  for (const reason of [
    "budget_exhausted",
    "cancelled",
    "boot_stale_open_verification_round",
    "pending_never_verified_stalled",
    "pending_waiting_evidence_stalled",
    "pending_waiting_evidence_signature_stale",
    "inconclusive_escalate_after_2_hub_rounds",
    "verification_stalled",
  ]) {
    assert.equal(classifyVerifyTerminalReason(reason), "inconclusive", reason);
    assert.equal(isVerifyPolicyGapReason(reason), false, `${reason} must be a known reason`);
  }
});

test("an unrecognised reason is a policy gap, never a human task", () => {
  for (const reason of ["", "   ", "something_nobody_classified"]) {
    assert.equal(classifyVerifyTerminalReason(reason), "inconclusive", JSON.stringify(reason));
    assert.equal(isVerifyPolicyGapReason(reason), true, JSON.stringify(reason));
  }
  // Known reasons must not be counted as gaps.
  assert.equal(isVerifyPolicyGapReason("fact_first_rejected"), false);
  assert.equal(isVerifyPolicyGapReason("max_verification_rounds"), false);
  assert.equal(isVerifyPolicyGapReason("business_decision"), false);
});

test("convergence gate accepts the four Scheduler terminals", () => {
  assert.equal(isVerifyConvergedStatus("confirmed"), true);
  assert.equal(isVerifyConvergedStatus("needs_human"), true);
  assert.equal(isVerifyConvergedStatus("refuted"), true);
  assert.equal(isVerifyConvergedStatus("inconclusive"), true);
  assert.equal(isVerifyConvergedStatus("pending"), false);
  assert.equal(isVerifyConvergedStatus("verifying"), false);
  assert.equal(isVerifyConvergedStatus("false_positive"), false);
});

test("#2098 verification escalation is global, versioned and bounded", async () => {
  const { GlobalRulesPatch, ProjectRulesPatch } = await import("./settings-validation.js");
  const { escalationCategory } = await import("./verify-escalation.js");
  const rule = { v: 1, policy_gap_promote_threshold: 3 };
  assert.ok(GlobalRulesPatch.safeParse({ verification_escalation: rule }).success);
  assert.equal(ProjectRulesPatch.safeParse({ verification_escalation: rule }).success, false);
  for (const malformed of [null, {}, { ...rule, v: 2 }, { ...rule, severity: "high" },
    ...[0, -1, 1.5, "3", 1001].map(value => ({ policy_gap_promote_threshold: value }))]) {
    assert.equal(GlobalRulesPatch.safeParse({ verification_escalation: malformed }).success, false);
  }
  assert.equal(escalationCategory("verify_needs_human"), "risk_acceptance");
  assert.equal(escalationCategory("missing_device"), "capability_limit");
  assert.equal(escalationCategory("verify_no_progress"), "evidence_unobtainable");
  assert.equal(escalationCategory("new_failure"), "policy_gap");
  assert.equal(escalationCategory("cancelled"), null);
});

test("#2098 metadata correction accepts only evidence-bound fields", async () => {
  const { VerificationMetadataChange } = await import("./verify-metadata.js");
  const fields = {
    subject_revision: "tree-A:v1",
    scope: { canvas_id: "task", source_job_id: randomUUID(), asset_version_ids: [] },
    anchors: { review_fact_id: randomUUID(), test_fact_id: randomUUID() },
  };
  const command = { action: "correct", expected_change_id: null, fields };
  assert.ok(VerificationMetadataChange.safeParse(command).success);
  for (const patch of [{ severity: "high" }, { disposition: "accepted" }, { verify_status: "confirmed" },
    { anchors: {} }, { scope: { ...fields.scope, project_id: randomUUID() } }]) {
    assert.equal(VerificationMetadataChange.safeParse({ ...command, fields: { ...fields, ...patch } }).success, false);
  }
  assert.equal(VerificationMetadataChange.safeParse({ ...command, severity: "high" }).success, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyFindingAttentionBucket,
  isDefaultHumanAttentionFinding,
  isDismissedOrArchivedFinding,
  isOpenHighRiskFinding,
  meetsMinVerifySeverity,
} from "../../finding-state-matrix.js";
import { QueryParameterError } from "../../pagination.js";
import {
  belowThresholdFindingSql,
  belowThresholdForSeveritySql,
  defaultHumanAttentionFindingSql,
  defaultHumanAttentionForSeveritySql,
  dismissedOrArchivedFindingSql,
  findingSeverityRankSql,
  meetsMinVerifySeveritySql,
  meetsProjectMinVerifySeveritySql,
  projectThresholdRankSql,
  severityRankIndex,
} from "./attention-scope.js";
import { parseFindingQuery } from "./finding-query.js";

test("meetsMinVerifySeverity keeps missing or unknown severities conservative", () => {
  assert.equal(meetsMinVerifySeverity("critical", "medium"), true);
  assert.equal(meetsMinVerifySeverity("high", "medium"), true);
  assert.equal(meetsMinVerifySeverity("medium", "medium"), true);
  assert.equal(meetsMinVerifySeverity("low", "medium"), false);
  assert.equal(meetsMinVerifySeverity("info", "medium"), false);
  assert.equal(meetsMinVerifySeverity(null, "high"), true);
  assert.equal(meetsMinVerifySeverity("", "high"), true);
  assert.equal(meetsMinVerifySeverity("unknown", "critical"), true);
  assert.equal(meetsMinVerifySeverity("low", "unknown"), true);
});

test("classifyFindingAttentionBucket enforces excluded > below_threshold > default", () => {
  assert.equal(
    classifyFindingAttentionBucket({ severity: "critical", verify_status: "refuted", disposition: "open" }, "medium"),
    "excluded_or_archived",
  );
  assert.equal(
    classifyFindingAttentionBucket({ severity: "high", verify_status: "false_positive", disposition: "open" }, "medium"),
    "excluded_or_archived",
  );
  assert.equal(
    classifyFindingAttentionBucket({ severity: "high", verify_status: "confirmed", disposition: "archived" }, "medium"),
    "excluded_or_archived",
  );
  assert.equal(
    classifyFindingAttentionBucket({ severity: "low", verify_status: "pending", disposition: "rejected_fp" }, "medium"),
    "excluded_or_archived",
  );
  assert.equal(
    classifyFindingAttentionBucket({ severity: "low", verify_status: "pending", disposition: "open" }, "medium"),
    "below_threshold",
  );
  assert.equal(
    classifyFindingAttentionBucket({ severity: "medium", verify_status: "pending", disposition: "open" }, "high"),
    "below_threshold",
  );
  assert.equal(
    classifyFindingAttentionBucket({ severity: "medium", verify_status: "pending", disposition: "open" }, "medium"),
    "default",
  );
  assert.equal(isDefaultHumanAttentionFinding({ severity: "high", verify_status: "confirmed", disposition: "open" }, "high"), true);
  assert.equal(isDefaultHumanAttentionFinding({ severity: "low", verify_status: "confirmed", disposition: "open" }, "high"), false);
  assert.equal(isDismissedOrArchivedFinding({ verify_status: "needs_human", disposition: "open" }), false);
});

test("isOpenHighRiskFinding excludes dismissed/archived and respects optional minVerifySeverity", () => {
  assert.equal(isOpenHighRiskFinding({ severity: "critical", verify_status: "confirmed", disposition: "open" }), true);
  assert.equal(isOpenHighRiskFinding({ severity: "high", verify_status: "refuted", disposition: "open" }), false);
  assert.equal(isOpenHighRiskFinding({ severity: "high", verify_status: "false_positive", disposition: "open" }), false);
  assert.equal(isOpenHighRiskFinding({ severity: "critical", verify_status: "confirmed", disposition: "archived" }), false);
  assert.equal(isOpenHighRiskFinding({ severity: "high", verify_status: "confirmed", disposition: "open" }, "critical"), false);
  assert.equal(isOpenHighRiskFinding({ severity: "critical", verify_status: "confirmed", disposition: "open" }, "critical"), true);
});

test("parseFindingQuery validates attention_scope enum", () => {
  assert.equal(parseFindingQuery({}).attention_scope, undefined);
  assert.equal(parseFindingQuery({ attention_scope: "default" }).attention_scope, "default");
  assert.equal(parseFindingQuery({ attention_scope: "below_threshold" }).attention_scope, "below_threshold");
  assert.equal(parseFindingQuery({ attention_scope: "excluded_or_archived" }).attention_scope, "excluded_or_archived");
  assert.equal(parseFindingQuery({ attention_scope: "all" }).attention_scope, "all");
  assert.throws(() => parseFindingQuery({ attention_scope: "invalid" }), QueryParameterError);
});

test("SQL attention helpers validate aliases and construct fragments", () => {
  assert.equal(severityRankIndex("critical"), 0);
  assert.equal(severityRankIndex("high"), 1);
  assert.equal(severityRankIndex("medium"), 2);
  assert.equal(severityRankIndex("low"), 3);
  assert.equal(severityRankIndex("info"), 4);
  assert.ok(findingSeverityRankSql("f"));
  assert.ok(projectThresholdRankSql("medium", "p"));
  assert.ok(dismissedOrArchivedFindingSql("f"));
  assert.ok(meetsMinVerifySeveritySql("medium", "f"));
  assert.ok(meetsProjectMinVerifySeveritySql("medium", "f", "p"));
  assert.ok(defaultHumanAttentionForSeveritySql("medium", "f"));
  assert.ok(belowThresholdForSeveritySql("medium", "f"));
  assert.ok(defaultHumanAttentionFindingSql("medium", "f", "p"));
  assert.ok(belowThresholdFindingSql("medium", "f", "p"));
  assert.throws(() => dismissedOrArchivedFindingSql("f; DROP TABLE findings;--"), /Invalid SQL alias/);
  assert.throws(() => projectThresholdRankSql("medium", "p' OR 1=1--"), /Invalid SQL alias/);
});

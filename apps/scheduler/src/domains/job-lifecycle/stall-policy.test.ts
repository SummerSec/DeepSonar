import assert from "node:assert/strict";
import test from "node:test";
import {
  CHROME_JOB_STALL_SEC,
  evaluateToolQuietAlert,
  HUB_JOB_STALL_SEC,
  INFLIGHT_TOOL_BUDGET_MIN_SEC,
  inflightToolBudgetSec,
  inflightToolFromPayload,
  resolveJobStallSec,
  runtimeImageKeyFromSnapshot,
  TOOL_QUIET_ALERT_CODE,
  toolCallActivityPatch,
  toolCallPhaseFromProgressMessage,
  toolCallProgressMessage,
  toolQuietAlertSec,
} from "./stall-policy.js";

const now = new Date("2026-08-20T12:00:00.000Z");
const startedAt = new Date(now.getTime() - 1_000_000);
const expiredLease = new Date(now.getTime() - 1_000);

test("chrome image keys get a stall floor; others keep the global 900s window", () => {
  assert.equal(resolveJobStallSec("deepsonar-audit", 900), 900);
  assert.equal(resolveJobStallSec(null, 900), 900);
  assert.equal(resolveJobStallSec("deepsonar-chrome-audit", 900), CHROME_JOB_STALL_SEC["deepsonar-chrome-audit"]);
  assert.equal(resolveJobStallSec("deepsonar-chrome-test", 900), CHROME_JOB_STALL_SEC["deepsonar-chrome-test"]);
  assert.equal(resolveJobStallSec("deepsonar-chrome-fuzz", 900), CHROME_JOB_STALL_SEC["deepsonar-chrome-fuzz"]);
  assert.equal(resolveJobStallSec("deepsonar-chrome-asan", 900), CHROME_JOB_STALL_SEC["deepsonar-chrome-asan"]);
  assert.equal(resolveJobStallSec("deepsonar-chrome-audit", 0), 0);
  assert.equal(resolveJobStallSec("deepsonar-base", 900), 900);
  assert.equal(resolveJobStallSec("deepsonar-base", 900, "hub_reason"), HUB_JOB_STALL_SEC);
  assert.equal(resolveJobStallSec("deepsonar-base", 900, "audit"), 900);
  assert.equal(resolveJobStallSec("deepsonar-base", 0, "hub_reason"), 0);
  assert.equal(runtimeImageKeyFromSnapshot({ runtime_image: { image_key: "deepsonar-chrome-fuzz" } }), "deepsonar-chrome-fuzz");
});

test("tool.call activity patch and progress message stay paired", () => {
  const started = toolCallActivityPatch("started", "Bash", now);
  assert.deepEqual(started.runtime_activity, { inflight_tool: "Bash", phase: "started", at: now.toISOString() });
  assert.equal(inflightToolFromPayload({ runtime_activity: started.runtime_activity }), "Bash");
  assert.equal(inflightToolFromPayload(toolCallActivityPatch("completed", "Bash", now)), null);
  assert.equal(toolCallProgressMessage("started", "Bash"), "tool.call.started Bash");
  assert.equal(toolCallPhaseFromProgressMessage("tool.call.started Bash clang-tidy"), "started");
  assert.equal(toolCallPhaseFromProgressMessage("tool.call.completed Bash"), "completed");
  assert.equal(toolCallPhaseFromProgressMessage("scanning files"), null);
});

test("#1086: in-flight tool budgets derive from the same per-image floor", () => {
  assert.equal(inflightToolBudgetSec("deepsonar-audit", 900), INFLIGHT_TOOL_BUDGET_MIN_SEC);
  assert.equal(inflightToolBudgetSec(null, 900), INFLIGHT_TOOL_BUDGET_MIN_SEC);
  assert.equal(inflightToolBudgetSec("deepsonar-chrome-audit", 900), CHROME_JOB_STALL_SEC["deepsonar-chrome-audit"] * 2);
  assert.equal(inflightToolBudgetSec("deepsonar-chrome-fuzz", 900), CHROME_JOB_STALL_SEC["deepsonar-chrome-fuzz"] * 2);
  assert.equal(inflightToolBudgetSec("deepsonar-base", 900, "hub_reason"), HUB_JOB_STALL_SEC * 2);
  assert.equal(inflightToolBudgetSec("deepsonar-audit", 7_200), 14_400, "a larger frozen stall_sec raises the budget too");
  assert.equal(inflightToolBudgetSec("deepsonar-audit", 0), 0, "stall off stays off");
});

test("#1543: tool_quiet soft watchdog threshold stays strictly below hard inflight budget", () => {
  for (const [imageKey, jobType] of [
    ["deepsonar-audit", "audit"],
    ["deepsonar-chrome-audit", "audit"],
    ["deepsonar-chrome-fuzz", "fuzz"],
    ["deepsonar-base", "hub_reason"],
  ] as const) {
    const alertSec = toolQuietAlertSec(imageKey, 900, jobType);
    const budgetSec = inflightToolBudgetSec(imageKey, 900, jobType);
    assert.ok(alertSec > 0 && alertSec < budgetSec, `${imageKey}/${jobType}: ${alertSec} must be in (0, ${budgetSec})`);
  }
  assert.equal(toolQuietAlertSec("deepsonar-audit", 0), 0, "stall off disables soft alert");
});

test("#1543: evaluateToolQuietAlert fires only in [alertSec, budgetSec) with live lease and trusted marker", () => {
  const alertSec = toolQuietAlertSec("deepsonar-audit", 900);
  const budgetSec = inflightToolBudgetSec("deepsonar-audit", 900);
  const markerAt = new Date(startedAt.getTime() + 10_000);
  const leaseAt = (at: Date) => new Date(at.getTime() + 60_000);

  const beforeAlert = new Date(markerAt.getTime() + alertSec * 1000 - 1_000);
  assert.equal(evaluateToolQuietAlert({
    now: beforeAlert, startedAt, lastEventAt: markerAt, stallSec: 900, imageKey: "deepsonar-audit",
    leaseExpiresAt: leaseAt(beforeAlert), inflightTool: "bash", markerAt,
  }).alert, false);

  const inSoftWindow = new Date(markerAt.getTime() + alertSec * 1000 + 5_000);
  const fired = evaluateToolQuietAlert({
    now: inSoftWindow, startedAt, lastEventAt: markerAt, stallSec: 900, imageKey: "deepsonar-audit",
    leaseExpiresAt: leaseAt(inSoftWindow), inflightTool: "bash", markerAt,
  });
  assert.equal(fired.alert, true);
  assert.equal(fired.code, TOOL_QUIET_ALERT_CODE);
  assert.equal(fired.inflightTool, "bash");

  // One-shot guard prevents duplicate alerts for the same tool signal
  assert.equal(evaluateToolQuietAlert({
    now: inSoftWindow, startedAt, lastEventAt: markerAt, stallSec: 900, imageKey: "deepsonar-audit",
    leaseExpiresAt: leaseAt(inSoftWindow), inflightTool: "bash", markerAt, alreadyAlertedForSignal: true,
  }).alert, false);

  // At or past hard budget belongs strictly to hard reaper, not soft alert
  const atHardBudget = new Date(markerAt.getTime() + budgetSec * 1000);
  assert.equal(evaluateToolQuietAlert({
    now: atHardBudget, startedAt, lastEventAt: markerAt, stallSec: 900, imageKey: "deepsonar-audit",
    leaseExpiresAt: leaseAt(atHardBudget), inflightTool: "bash", markerAt,
  }).alert, false);

  // Expired lease or untrusted marker never emits soft alert
  assert.equal(evaluateToolQuietAlert({
    now: inSoftWindow, startedAt, lastEventAt: markerAt, stallSec: 900, imageKey: "deepsonar-audit",
    leaseExpiresAt: expiredLease, inflightTool: "bash", markerAt,
  }).alert, false);
  assert.equal(evaluateToolQuietAlert({
    now: inSoftWindow, startedAt, lastEventAt: markerAt, stallSec: 900, imageKey: "deepsonar-audit",
    leaseExpiresAt: leaseAt(inSoftWindow), inflightTool: "bash", markerAt: new Date(startedAt.getTime() - 1_000),
  }).alert, false);
});

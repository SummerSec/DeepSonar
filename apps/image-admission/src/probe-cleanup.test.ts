import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  NON_RUNNING_SCANNER_STATES,
  formatBackgroundTaskFailure,
  parseRemovableScannerContainerIds,
} from "./probe-cleanup.js";

test("NON_RUNNING_SCANNER_STATES matches exact non-running container states", () => {
  assert.deepEqual(
    [...NON_RUNNING_SCANNER_STATES].sort(),
    ["created", "dead", "exited", "stopped"],
  );
  for (const active of ["running", "restarting", "paused", "removing", ""]) {
    assert.equal(NON_RUNNING_SCANNER_STATES.has(active), false);
  }
});

test("parseRemovableScannerContainerIds deletes only non-running states and preserves order without duplicates", () => {
  const listing = [
    "c-created\tcreated",
    "c-exited\tExited",
    "c-dead\tDEAD",
    "c-stopped\tstopped",
    "c-running\trunning",
    "c-restarting\trestarting",
    "c-paused\tpaused",
    "c-unknown\tremoving",
    "c-missing-state",
    "\tcreated",
    "c-exited\texited",
    "",
    "  c-spaced \t exited \r",
  ].join("\n");

  assert.deepEqual(parseRemovableScannerContainerIds(listing), [
    "c-created",
    "c-exited",
    "c-dead",
    "c-stopped",
    "c-spaced",
  ]);
});

test("formatBackgroundTaskFailure includes task name and redacts credentials, tokens, and private hosts", () => {
  const podmanMessage = formatBackgroundTaskFailure(
    "cleanupAdmissionProbes",
    new Error("unknown container state: dead: invalid argument"),
  );
  assert.match(podmanMessage, /^\[image-admission\] background task failed: /);
  const podmanPayload = JSON.parse(podmanMessage.slice(podmanMessage.indexOf("{"))) as Record<string, unknown>;
  assert.equal(podmanPayload.task, "cleanupAdmissionProbes");
  assert.equal(podmanPayload.error_name, "Error");
  assert.equal(podmanPayload.error_message, "unknown container state: dead: invalid argument");

  const sensitiveError = Object.assign(
    new Error(
      "connect postgres://admin:s3cr3t@10.0.0.12:5432/db?token=abc123; "
      + "Authorization: Bearer sk-1234567890abcdef; token=my_secret_value; "
      + "db.internal:5432; ghp_1234567890abcdef",
    ),
    { code: "ECONNREFUSED", statusCode: 503 },
  );
  const redactedLine = formatBackgroundTaskFailure("tick", sensitiveError);
  const redactedPayload = JSON.parse(redactedLine.slice(redactedLine.indexOf("{"))) as Record<string, unknown>;
  assert.equal(redactedPayload.task, "tick");
  assert.equal(redactedPayload.error_code, "ECONNREFUSED");
  assert.equal(redactedPayload.error_status, 503);
  const message = String(redactedPayload.error_message);
  for (const secret of ["admin:s3cr3t", "abc123", "sk-1234567890abcdef", "my_secret_value", "10.0.0.12", "db.internal", "ghp_1234567890abcdef"]) {
    assert.equal(message.includes(secret), false, `expected secret to be redacted: ${secret}`);
  }
  assert.match(message, /\[REDACTED\]/);
  assert.match(message, /\[REDACTED_TOKEN\]/);
  assert.match(message, /\[REDACTED_HOST\]/);

  const nonErrorLine = formatBackgroundTaskFailure("queueContinuousRescans", "boom\nline2");
  const nonErrorPayload = JSON.parse(nonErrorLine.slice(nonErrorLine.indexOf("{"))) as Record<string, unknown>;
  assert.equal(nonErrorPayload.task, "queueContinuousRescans");
  assert.equal(nonErrorPayload.error_name, "string");
  assert.equal(nonErrorPayload.error_message, "boom line2");

  const nullLine = formatBackgroundTaskFailure("sweepScanVolumeTask", null);
  const nullPayload = JSON.parse(nullLine.slice(nullLine.indexOf("{"))) as Record<string, unknown>;
  assert.equal(nullPayload.task, "sweepScanVolumeTask");
  assert.equal(nullPayload.error_name, "null");
});

test("index.ts uses single docker ps -a query and named background launches without status=dead filter", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /status=dead|"dead"/);
  assert.doesNotMatch(source, /--filter.*status=\$\{status\}/);
  assert.match(source, /"ps", "-a",\s*"--filter", `label=\$\{ADMISSION_SCANNER_LABEL\}`,\s*"--format", "\{\{\.ID\}\}\\t\{\{\.State\}\}"/);
  assert.match(source, /parseRemovableScannerContainerIds\(scannerListing\)/);
  assert.match(source, /formatBackgroundTaskFailure\(name, error\)/);
  for (const taskName of [
    "tick",
    "checkTrackedTags",
    "queueContinuousRescans",
    "cleanupAdmissionProbes",
    "sweepScanVolumeTask",
  ]) {
    assert.match(source, new RegExp(`"${taskName}"`));
  }
});

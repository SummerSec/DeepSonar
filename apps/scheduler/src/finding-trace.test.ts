import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { requiredScopeForRoute } from "./auth.js";
import { findingTraceInternals } from "./finding-trace.js";
import { collectEvidenceSnapshot } from "./verify.js";

test("GET /findings/:id enforces findings:read before view=full|trace branching", () => {
  assert.equal(requiredScopeForRoute("GET", "/findings/:id"), "findings:read");
});

test("Hub association accepts only structured finding ids", () => {
  const exact = findingTraceInternals.exactTriggerFindingIds({
    trigger: { kind: "verify_rework", finding_id: "finding-1" },
  });
  assert.deepEqual([...exact], ["finding-1"]);

  const problems = findingTraceInternals.exactTriggerFindingIds({
    trigger: { kind: "report_gate_failed", problems: [{ finding_id: "finding-2" }] },
  });
  assert.deepEqual([...problems], ["finding-2"]);

  const promptOnly = findingTraceInternals.exactTriggerFindingIds({
    prompt: "please inspect finding-3",
    trigger: { kind: "manual" },
  });
  assert.equal(promptOnly.size, 0);
});

test("live evidence enriches and de-duplicates frozen round evidence", () => {
  const rounds = [{
    evidence_snapshot_json: {
      review: [{ node_id: "node-1", job_id: "job-1", outcome: "supports", title: "old" }],
    },
  }];
  const live = [{
    id: "node-1",
    job_id: "job-1",
    job_type: "review",
    job_status: "succeeded",
    title: "current",
    created_at: "2026-08-05T00:00:00Z",
    body_json: { verification: { evidence_kind: "review", outcome: "supports" } },
  }];
  assert.deepEqual(findingTraceInternals.normalizeEvidence(live, rounds, "review"), [{
    node_id: "node-1",
    job_id: "job-1",
    job_type: "review",
    job_status: "succeeded",
    outcome: "supports",
    title: "current",
    at: "2026-08-05T00:00:00Z",
  }]);
});

test("frozen evidence falls back to its verification round timestamp", () => {
  const rounds = [{
    created_at: "2026-08-05T01:00:00Z",
    evidence_snapshot_json: {
      test: [{ node_id: "node-2", job_id: "job-2", outcome: "supports" }],
    },
  }];

  assert.equal(
    findingTraceInternals.normalizeEvidence([], rounds, "test")[0]?.at,
    "2026-08-05T01:00:00Z",
  );
});

function createMockEvidenceTx(originCanvasId: string | null) {
  const queries: Array<{ sqlText: string; values: unknown[] }> = [];
  const tx = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?");
    queries.push({ sqlText, values });
    if (sqlText.includes("SELECT canvas_id FROM jobs")) {
      return [{ canvas_id: originCanvasId }];
    }
    return [];
  };
  return { tx: tx as unknown as Parameters<typeof collectEvidenceSnapshot>[0], queries };
}

test("collectEvidenceSnapshot filters by explicit canvasId without extra jobs query", async () => {
  const { tx, queries } = createMockEvidenceTx("should-not-query");
  await collectEvidenceSnapshot(tx, "finding-1", "job-1", "canvas-explicit");
  assert.ok(!queries.some((q) => q.sqlText.includes("SELECT canvas_id FROM jobs")));
  const canvasFilter = queries.find((q) => q.sqlText.includes("AND n.canvas_id = ?"));
  assert.ok(canvasFilter);
  assert.equal(canvasFilter.values[0], "canvas-explicit");
});

test("collectEvidenceSnapshot resolves canvasId from originJobId when omitted", async () => {
  const { tx, queries } = createMockEvidenceTx("canvas-from-job");
  await collectEvidenceSnapshot(tx, "finding-1", "job-1");
  assert.ok(queries.some((q) => q.sqlText.includes("SELECT canvas_id FROM jobs")));
  const canvasFilter = queries.find((q) => q.sqlText.includes("AND n.canvas_id = ?"));
  assert.ok(canvasFilter);
  assert.equal(canvasFilter.values[0], "canvas-from-job");
});

test("collectEvidenceSnapshot keeps unscoped fallback when originJobId or canvas_id is null", async () => {
  const nullOrigin = createMockEvidenceTx("unused");
  await collectEvidenceSnapshot(nullOrigin.tx, "finding-1", null);
  assert.ok(!nullOrigin.queries.some((q) => q.sqlText.includes("SELECT canvas_id FROM jobs")));
  assert.ok(!nullOrigin.queries.some((q) => q.sqlText.includes("n.canvas_id =")));

  const nullCanvas = createMockEvidenceTx(null);
  await collectEvidenceSnapshot(nullCanvas.tx, "finding-1", "job-1");
  assert.ok(nullCanvas.queries.some((q) => q.sqlText.includes("SELECT canvas_id FROM jobs")));
  assert.ok(!nullCanvas.queries.some((q) => q.sqlText.includes("n.canvas_id =")));
});

test("readFindingVerificationSnapshot uses REPEATABLE READ READ ONLY without write locks", () => {
  const source = readFileSync(
    path.resolve(import.meta.dirname, "domains/finding-verification/operator-verification.ts"),
    "utf8",
  );
  const start = source.indexOf("export async function readFindingVerificationSnapshot");
  const end = source.indexOf("function conflict(", start);
  assert.ok(start >= 0 && end > start);
  const fnBody = source.slice(start, end);
  assert.match(fnBody, /ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  assert.doesNotMatch(fnBody, /FOR UPDATE/);
  assert.doesNotMatch(fnBody, /lockCanvasForConvergence/);
});

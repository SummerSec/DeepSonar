import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  attributeFindingCosts,
  buildQualityReport,
  classifyFindingOutcome,
  QUALITY_FINDING_COST_LIMIT,
  qualityQueryEvent,
  qualityRate,
  snapshotStrategy,
  timedQualityQuery,
  type QualityContext,
  type QualityFindingRow,
  type QualityJobRow,
  type QualityQueryEvent,
} from "./quality.js";

const NOW = new Date("2026-09-11T10:00:00.000Z");

function finding(overrides: Partial<QualityFindingRow> = {}): QualityFindingRow {
  return {
    id: "f1",
    project_id: "p1",
    canvas_id: "c1",
    job_id: "maker-1",
    title: "XSS",
    verify_status: "confirmed",
    disposition: "open",
    profile: "security.vulnerability",
    created_at: "2026-09-11T01:00:00.000Z",
    ...overrides,
  };
}

function job(overrides: Partial<QualityJobRow> = {}): QualityJobRow {
  return {
    id: "maker-1",
    project_id: "p1",
    canvas_id: "c1",
    parent_job_id: null,
    type: "audit",
    status: "succeeded",
    finding_id: null,
    started_at: "2026-09-11T01:00:00.000Z",
    finished_at: "2026-09-11T01:10:00.000Z",
    created_at: "2026-09-11T00:50:00.000Z",
    error: null,
    agent_snapshot_json: { model: "claude", agent_cli: "claude-code", runtime_image: { image_key: "deepsonar-base" } },
    payload_json: {},
    ...overrides,
  };
}

function ctx(overrides: Partial<QualityContext> = {}): QualityContext {
  return {
    now: NOW,
    scope: { kind: "project", project_id: "p1", canvas_id: null },
    findings: [finding()],
    rounds: [],
    jobs: [job()],
    events: [],
    usage: [{ job_id: "maker-1", total_tokens: 100, provider: "anthropic", model: "claude" }],
    humanCanvasIds: [],
    canvases: [{ id: "c1", project_id: "p1", title: "登录" }],
    ...overrides,
  };
}

test("quality rates stay null on empty denominators", () => {
  assert.deepEqual(qualityRate(0, 0), { rate: null, numerator: 0, denominator: 0 });
  assert.deepEqual(qualityRate(2, 4), { rate: 0.5, numerator: 2, denominator: 4 });
});

test("false_positive classification prefers leftover verify status and rejected_fp", () => {
  assert.equal(classifyFindingOutcome({ verify_status: "false_positive", disposition: "open" }), "false_positive");
  assert.equal(classifyFindingOutcome({ verify_status: "confirmed", disposition: "rejected_fp" }), "false_positive");
  assert.equal(classifyFindingOutcome({ verify_status: "confirmed", disposition: "open" }), "confirmed");
  assert.equal(classifyFindingOutcome({ verify_status: "needs_human", disposition: "open" }), "needs_human");
  assert.equal(classifyFindingOutcome({ verify_status: "pending", disposition: "open" }), "open");
  assert.equal(classifyFindingOutcome({ verify_status: "refuted", disposition: "open" }), "false_positive");
  assert.equal(classifyFindingOutcome({ verify_status: "inconclusive", disposition: "open" }), "inconclusive");
});

test("inconclusive is closed-unconfirmed and does not inflate needs_human or confirmation denominators", () => {
  const report = buildQualityReport(ctx({
    findings: [
      finding({ id: "a", verify_status: "confirmed" }),
      finding({ id: "b", job_id: "maker-1", verify_status: "false_positive" }),
      finding({ id: "c", job_id: "maker-1", verify_status: "needs_human" }),
      finding({ id: "d", job_id: "maker-1", verify_status: "pending" }),
      finding({ id: "e", job_id: "maker-1", verify_status: "refuted" }),
      finding({ id: "f", job_id: "maker-1", verify_status: "inconclusive" }),
    ],
  }));
  assert.deepEqual(report.findings.confirmation, { rate: 0.25, numerator: 1, denominator: 4 });
  assert.deepEqual(report.findings.false_positive, { rate: 0.6667, numerator: 2, denominator: 3 });
  assert.equal(report.human.findings_needs_human, 1);
  assert.equal(report.findings.total, 6);
});

test("confirmation and false-positive rates use exclusive terminal outcomes", () => {
  const report = buildQualityReport(ctx({
    findings: [
      finding({ id: "a", verify_status: "confirmed" }),
      finding({ id: "b", job_id: "maker-1", verify_status: "false_positive" }),
      finding({ id: "c", job_id: "maker-1", verify_status: "needs_human" }),
      finding({ id: "d", job_id: "maker-1", verify_status: "pending" }),
    ],
  }));
  assert.deepEqual(report.findings.confirmation, { rate: 0.3333, numerator: 1, denominator: 3 });
  assert.deepEqual(report.findings.false_positive, { rate: 0.5, numerator: 1, denominator: 2 });
  assert.equal(report.findings.total, 4);
  assert.equal(report.query_plane, "current");
});

test("verify disagreement is proposed versus final outcome", () => {
  const report = buildQualityReport(ctx({
    rounds: [
      { finding_id: "f1", status: "confirmed", proposed_verdict: "confirmed", final_outcome: "confirmed", verify_job_id: "v1" },
      { finding_id: "f1", status: "rework", proposed_verdict: "confirmed", final_outcome: "rework", verify_job_id: "v2" },
      { finding_id: "f1", status: "running", proposed_verdict: null, final_outcome: null, verify_job_id: null },
    ],
  }));
  assert.deepEqual(report.verify.disagreement, { rate: 0.5, numerator: 1, denominator: 2 });
  assert.equal(report.verify.rounds.rework, 1);
  assert.deepEqual(report.verify.rework, { rate: 1, numerator: 1, denominator: 1 });
});

test("human intervention rate is canvases with any human signal over canvases with work", () => {
  const report = buildQualityReport(ctx({
    findings: [finding({ verify_status: "needs_human" })],
    jobs: [
      job(),
      job({ id: "hub-1", type: "hub_reason", status: "waiting_human", canvas_id: "c2" }),
      job({ id: "idle", type: "explore", status: "succeeded", canvas_id: "c3" }),
    ],
    events: [{ job_id: "hub-1", type: "human", event_id: "e1", payload_json: {}, created_at: NOW.toISOString() }],
    humanCanvasIds: ["c4"],
    usage: [],
  }));
  assert.equal(report.human.jobs_waiting, 1);
  assert.equal(report.human.jobs_requested, 1);
  assert.equal(report.human.findings_needs_human, 1);
  assert.equal(report.human.canvases_intervened, 3);
  assert.equal(report.human.canvases_with_work, 3);
  assert.deepEqual(report.human.intervention, { rate: 0.6667, numerator: 2, denominator: 3 });
});

test("per-finding cost splits shared origin tokens and keeps verify jobs whole", () => {
  const costs = attributeFindingCosts({
    findings: [
      finding({ id: "a", job_id: "maker" }),
      finding({ id: "b", job_id: "maker" }),
    ],
    jobs: [
      job({ id: "maker", started_at: "2026-09-11T01:00:00.000Z", finished_at: "2026-09-11T01:10:00.000Z" }),
      job({
        id: "verify-a",
        type: "verify_finding",
        finding_id: "a",
        started_at: "2026-09-11T01:20:00.000Z",
        finished_at: "2026-09-11T01:30:00.000Z",
      }),
    ],
    rounds: [{ finding_id: "a", status: "confirmed", proposed_verdict: "confirmed", final_outcome: "confirmed", verify_job_id: "verify-a" }],
    usage: [
      { job_id: "maker", total_tokens: 100, provider: "anthropic", model: "claude" },
      { job_id: "verify-a", total_tokens: 40, provider: "anthropic", model: "claude" },
    ],
  });
  assert.deepEqual(costs.get("a"), { tokens: 90, duration_ms: 900_000, job_count: 2 });
  assert.deepEqual(costs.get("b"), { tokens: 50, duration_ms: 300_000, job_count: 1 });
});

test("observational-memory usage is visible but never charged to a Finding", () => {
  const report = buildQualityReport(ctx({
    usage: [
      { job_id: "maker-1", total_tokens: 100, provider: "anthropic", model: "claude", workload: "main" },
      { job_id: "maker-1", total_tokens: 40, provider: "openai", model: "memory-model", workload: "observational_memory" },
    ],
  }));
  assert.equal(report.cost.total_tokens, 100);
  assert.equal(report.cost.background_tokens, 40);
  assert.equal(report.cost.background_requests, 1);
  assert.equal(report.cost.per_finding[0]?.tokens, 100);
});

test("empty scope is a real zero and truncates long per-finding lists", () => {
  const empty = buildQualityReport(ctx({ findings: [], jobs: [], usage: [] }));
  assert.equal(empty.findings.total, 0);
  assert.equal(empty.findings.confirmation.rate, null);
  assert.equal(empty.cost.avg_tokens_per_finding, null);
  assert.equal(empty.cost.truncated, false);

  const many = Array.from({ length: QUALITY_FINDING_COST_LIMIT + 2 }, (_, index) =>
    finding({ id: `f${index}`, job_id: "maker-1", title: `n${index}` }));
  const report = buildQualityReport(ctx({ findings: many }));
  assert.equal(report.cost.per_finding.length, QUALITY_FINDING_COST_LIMIT);
  assert.equal(report.cost.truncated, true);
});

test("snapshot strategy reads frozen model and image without inventing capability packs", () => {
  assert.deepEqual(snapshotStrategy({
    model: "grok-4.6",
    agent_cli: "pi",
    runtime_image: { image_key: "deepsonar-kali-minimal", digest: "sha256:abc" },
  }), {
    model: "grok-4.6",
    provider: null,
    agent_cli: "pi",
    runtime_image_key: "deepsonar-kali-minimal",
    runtime_image_digest: "sha256:abc",
  });
});

test("#1260 质量页 Jobs 查询只投影策略键，不再搬整份快照与 payload", () => {
  const source = readFileSync(new URL("./quality.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /created_at, error, agent_snapshot_json, payload_json\s*\n\s*FROM jobs/u,
    "质量页不得再整列读取 agent_snapshot_json / payload_json");
  assert.match(source, /'runtime_image', agent_snapshot_json->'runtime_image'/u,
    "快照投影必须保留 snapshotStrategy 需要的键");
  assert.match(source, /'runtime_image_key', agent_snapshot_json->'runtime_image_key'/u,
    "必须保留根层 runtime_image_key 回退，否则只有根层字段的记录会被分到 unset");
  assert.match(source, /'scheduling_purpose', payload_json->'scheduling_purpose'/u,
    "payload 投影必须保留重放需要的键");
});
test("#1260 投影只挑顶层键，不递归删空也不展开聚合", () => {
  const source = readFileSync(new URL("./quality.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /jsonb_strip_nulls\(/u,
    "jsonb_strip_nulls 是递归的，会把 trigger 内部的 null 也删掉");
  assert.doesNotMatch(source, /jsonb_object_agg/u,
    "消费者不区分缺键与 null，不需要为每个 Job 展开聚合");
  assert.match(source, /'trigger', payload_json->'trigger'/u, "trigger 子树必须按原值返回");
});

test("#1260 查询观测只带固定名、耗时与 SQLSTATE", async () => {
  assert.deepEqual(qualityQueryEvent("jobs", 12.6, { code: "40P01" }), { name: "jobs", ms: 13, sqlstate: "40P01" });
  assert.deepEqual(qualityQueryEvent("jobs", -5, { code: "boom" }), { name: "jobs", ms: 0, sqlstate: null });
  assert.deepEqual(qualityQueryEvent("findings", 3), { name: "findings", ms: 3, sqlstate: null });

  const okEvents: QualityQueryEvent[] = [];
  const ok = await timedQualityQuery("events", async () => 7, (event) => okEvents.push(event));
  assert.equal(ok, 7);
  assert.deepEqual(okEvents.map((event) => [event.name, event.sqlstate]), [["events", null]],
    "成功路径也要记耗时，sqlstate 记 null");

  let failed: QualityQueryEvent | undefined;
  await assert.rejects(
    timedQualityQuery("rounds", async () => { throw Object.assign(new Error("boom synthetic"), { code: "57014" }); },
      (event) => { failed = event; }),
    /boom synthetic/u,
  );
  assert.equal(failed?.name, "rounds");
  assert.equal(failed?.sqlstate, "57014");
  assert.ok((failed?.ms ?? -1) >= 0, "耗时必须是非负数");
  assert.ok(!JSON.stringify(failed).includes("boom synthetic"), "事件里不得出现原始错误文本");
});

test("#1260 质量页 Jobs 查询走固定名观测，且不记录 SQL 文本", () => {
  const source = readFileSync(new URL("./quality.ts", import.meta.url), "utf8");
  assert.match(source, /timedQualityQuery\("jobs", \(\) => sql/u, "Jobs 查询必须走固定名观测");
  assert.doesNotMatch(source, /console\.(?:warn|error)\([^)]*SELECT/u, "日志里不得拼接 SQL 文本");
});
test("#1260 观测回调抛错不得改变查询结果或掩盖 SQLSTATE", async () => {
  const boom = () => { throw new Error("synthetic logger failure"); };
  assert.equal(await timedQualityQuery("events", async () => 9, boom), 9,
    "日志回调抛错时成功查询仍必须成功");
  await assert.rejects(
    timedQualityQuery("rounds", async () => { throw Object.assign(new Error("synthetic sql"), { code: "57014" }); }, boom),
    (error: Error & { code?: string }) => {
      assert.equal(error.message, "synthetic sql", "必须保留原始 SQL 错误");
      assert.equal(error.code, "57014", "必须保留 SQLSTATE");
      return true;
    },
  );
});

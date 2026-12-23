import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runFindingResearch, type FindingResearchTransaction } from "./application.js";

const application = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
const recluster = readFileSync(new URL("./recluster.ts", import.meta.url), "utf8");
const lookup = readFileSync(new URL("./lookup.ts", import.meta.url), "utf8");
const policy = readFileSync(new URL("./policy.ts", import.meta.url), "utf8");
const sideEffects = readFileSync(new URL("../event-ingestion/side-effects.ts", import.meta.url), "utf8");
const executor = readFileSync(new URL("../../executor-real.ts", import.meta.url), "utf8");
const report = readFileSync(new URL("../../report.ts", import.meta.url), "utf8");

test("research persistence never writes Finding verify or severity columns", () => {
  assert.doesNotMatch(application, /UPDATE findings SET/);
  assert.doesNotMatch(application, /verify_status\s*=/);
  assert.doesNotMatch(application, /SET[\s\S]{0,80}severity\s*=/);
  assert.match(application, /INSERT INTO finding_research_runs/);
  assert.match(application, /INSERT INTO finding_dedupe_clusters/);
  assert.match(application, /INSERT INTO finding_research /);
  assert.match(application, /status = 'failed'/);
});

test("research policy stays isolated from verify and report gates", () => {
  assert.doesNotMatch(policy, /evaluateAnalysisCompleteGate|maybeDispatchReport|verify_status\s*=/);
  assert.match(policy, /never reads or writes verify_status/);
});

test("emit and report hooks keep research best-effort and after the verify gate", () => {
  assert.match(sideEffects, /runFindingResearchBestEffort/);
  assert.match(sideEffects, /evaluateFollowup[\s\S]*runFindingResearchBestEffort/);
  const callIdx = report.indexOf("await runFindingResearchBestEffort");
  const gateIdx = report.indexOf("if (!gate.ok)");
  assert.ok(callIdx > 0 && gateIdx > 0 && callIdx > gateIdx, "research must run only after the report gate decision");
});

test("best-effort research isolates persistence failures with a savepoint", () => {
  assert.match(application, /function withResearchSavepoint/);
  assert.match(application, /nested\.savepoint\(/);
  const bestEffort = application.slice(application.indexOf("export async function runFindingResearchBestEffort"));
  assert.match(bestEffort, /withResearchSavepoint\(tx, \(inner\) => runFindingResearch/);
  assert.match(bestEffort, /withResearchSavepoint\(tx, \(inner\) => recordFailedRun/);
});

test("dedupe stays project-scoped so the same finding merges across canvases (#1294)", () => {
  assert.doesNotMatch(application, /WHERE j\.canvas_id/, "去重不得再把画布当成作用域");
  assert.match(application, /WHERE f\.project_id = \$\{projectId\}/);
  assert.match(application, /FROM finding_research\s+WHERE project_id = \$\{input\.projectId\}/);
  assert.match(application, /WHERE project_id = \$\{input\.projectId\} AND canonical_finding_id = \$\{assignment\.canonicalFindingId\}[\s\S]{0,80}LIMIT 1/);
});

test("project recluster and pre-emit lookup never mutate findings and enforce project scope (#1725)", () => {
  assert.doesNotMatch(recluster, /UPDATE findings SET/i, "重聚类绝不得改写 findings 真相表");
  assert.doesNotMatch(recluster, /SET[\s\S]{0,80}(?:verify_status|disposition|severity)\s*=/);
  assert.match(recluster, /pg_advisory_xact_lock/);
  assert.match(recluster, /DELETE FROM finding_dedupe_clusters/);
  assert.doesNotMatch(lookup, /UPDATE findings SET|INSERT INTO findings\b/i);
  assert.match(lookup, /FROM jobs\s+WHERE id = \$\{input\.jobId\} AND canvas_id = \$\{input\.canvasId\}/);
  assert.match(lookup, /WHERE f\.project_id = \$\{projectId\}/);
  assert.match(executor, /readEmitFindingDuplicateReceipt\(/);
});

function createFakeResearchTx(state: {
  unclustered: Array<Record<string, unknown>>;
  canonicalMembership: Array<Record<string, unknown>>;
  canonicalFindings: Array<Record<string, unknown>>;
}) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const tx = Object.assign(
    (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
      if (!Array.isArray(strings)) return { __helper: strings };
      const sql = strings.join("?");
      queries.push({ sql, values });
      if (sql.includes("NOT EXISTS") && sql.includes("FROM findings f")) {
        return Promise.resolve(state.unclustered);
      }
      if (sql.includes("FROM finding_research") && sql.includes("is_canonical = true")) {
        return Promise.resolve(state.canonicalMembership);
      }
      if (sql.includes("FROM findings f") && sql.includes("= ANY(")) {
        return Promise.resolve(state.canonicalFindings);
      }
      if (sql.includes("SELECT 1 AS present FROM findings")) {
        return Promise.resolve(state.unclustered.length > 0 || state.canonicalFindings.length > 0 ? [{ present: 1 }] : []);
      }
      if (sql.includes("SELECT id FROM finding_dedupe_clusters")) {
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    },
    { json: (value: unknown) => ({ __json: value }) },
  ) as unknown as FindingResearchTransaction;
  return { tx, queries };
}

test("同步 emit_finding dedupe 路径仅加载 canonical 与未聚类行，且重复命中时跳过全项目优先级重写", async () => {
  const projectId = "00000000-0000-4000-8000-000000000010";
  const canvasId = "00000000-0000-4000-8000-000000000020";
  const canonId = "00000000-0000-4000-8000-000000000101";
  const dupId = "00000000-0000-4000-8000-000000000102";
  const clusterId = "00000000-0000-4000-8000-000000000901";

  const { tx, queries } = createFakeResearchTx({
    unclustered: [{
      id: dupId,
      finding_canvas_id: canvasId,
      title: "SQL injection in login handler repeat",
      location: "src/auth/login.ts:42",
      summary: "query concatenates attacker input directly",
      category: "injection",
      profile: "security.vulnerability",
      severity: "high",
      evidence_refs_json: ["fact-2"],
      created_at: "2026-12-24T00:01:00.000Z",
    }],
    canonicalMembership: [{
      finding_id: canonId,
      dedupe_cluster_id: clusterId,
      canonical_finding_id: canonId,
      is_canonical: true,
      priority_score: 100,
    }],
    canonicalFindings: [{
      id: canonId,
      finding_canvas_id: canvasId,
      title: "SQL injection in login handler",
      location: "src/auth/login.ts:42",
      summary: "query concatenates attacker input",
      category: "injection",
      profile: "security.vulnerability",
      severity: "high",
      evidence_refs_json: ["fact-1"],
      created_at: "2026-12-24T00:00:00.000Z",
    }],
  });

  const result = await runFindingResearch(tx, { canvasId, projectId, kind: "dedupe" });
  assert.equal(result.status, "succeeded");
  assert.equal(result.processed, 1);
  assert.equal(result.remaining, 0);
  assert.equal(result.runIds.length, 1, "命中既有已评分 canonical 时不再追加 priority 重排 run");
  assert.equal(
    queries.filter((q) => q.sql.includes("UPDATE finding_research AS fr SET")).length,
    0,
    "未新增 canonical 时不得重写其他 canonical 的 priority_score",
  );
  assert.equal(
    queries.filter((q) => q.sql.includes("SELECT id FROM finding_dedupe_clusters")).length,
    0,
    "已有 canonical 的 clusterId 应直接命中内存映射，避免 N+1 查表",
  );
  const researchInserts = queries.filter((q) => q.sql.includes("INSERT INTO finding_research ("));
  assert.equal(researchInserts.length, 1);
  assert.match(researchInserts[0]!.sql, /FROM unnest\(/);
});

test("新增 canonical 与 pipeline 优先级落库均使用单条批量 UNNEST UPDATE 替代 N+1 循环", async () => {
  const projectId = "00000000-0000-4000-8000-000000000011";
  const canvasId = "00000000-0000-4000-8000-000000000021";
  const canonicals = Array.from({ length: 12 }, (_, idx) => {
    const id = `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`;
    return {
      id,
      finding_canvas_id: canvasId,
      title: `Unique vulnerability module_${idx} token_${idx}`,
      location: `src/mod_${idx}/file_${idx}.ts:${idx + 10}`,
      summary: `Distinct root cause description_${idx}`,
      category: "memory",
      profile: "security.vulnerability",
      severity: idx % 2 === 0 ? "high" : "medium",
      evidence_refs_json: ["fact-1"],
      created_at: `2026-12-24T00:00:${String(idx).padStart(2, "0")}.000Z`,
    };
  });
  const newId = "00000000-0000-4000-8000-000000000999";

  const { tx, queries } = createFakeResearchTx({
    unclustered: [{
      id: newId,
      finding_canvas_id: canvasId,
      title: "Brand new SSRF in webhook dispatcher",
      location: "src/webhook/fetch.ts:99",
      summary: "unvalidated target url reaches internal metadata endpoint",
      category: "ssrf",
      profile: "security.vulnerability",
      severity: "critical",
      evidence_refs_json: ["fact-9"],
      created_at: "2026-12-24T00:05:00.000Z",
    }],
    canonicalMembership: canonicals.map((row, idx) => ({
      finding_id: row.id,
      dedupe_cluster_id: `00000000-0000-4000-8100-${String(idx + 1).padStart(12, "0")}`,
      canonical_finding_id: row.id,
      is_canonical: true,
      priority_score: 50,
    })),
    canonicalFindings: canonicals,
  });

  const result = await runFindingResearch(tx, { canvasId, projectId, kind: "dedupe" });
  assert.equal(result.status, "succeeded");
  assert.equal(result.processed, 1);
  assert.equal(result.runIds.length, 2, "新增 canonical 后执行一次批量 priority 更新");
  const priorityUpdates = queries.filter((q) => q.sql.includes("UPDATE finding_research AS fr SET"));
  assert.equal(priorityUpdates.length, 1, "13 条 canonical 优先级更新必须合并为 1 条 UNNEST UPDATE");
  assert.match(priorityUpdates[0]!.sql, /FROM unnest\(/);
  const updatedIds = priorityUpdates[0]!.values[3] as string[];
  assert.equal(updatedIds.length, 13);

  // 无未聚类记录时 dedupe 直接 noop，仅执行 1 次查询
  const empty = createFakeResearchTx({ unclustered: [], canonicalMembership: [], canonicalFindings: [] });
  const noop = await runFindingResearch(empty.tx, { canvasId, projectId, kind: "dedupe" });
  assert.equal(noop.status, "noop");
  assert.equal(empty.queries.length, 1);
});

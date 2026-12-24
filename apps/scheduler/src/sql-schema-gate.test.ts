import assert from "node:assert/strict";
import test from "node:test";
import {
  extractSqlTemplatesFromSource,
  parseSchemaSql,
  repoRootFromModuleUrl,
  runRepoSqlSchemaGate,
  validateSqlAgainstSchema,
} from "./sql-schema-gate.js";

function checkSourceSql(
  sourceText: string,
  schemaSql: string,
) {
  const schema = parseSchemaSql(schemaSql);
  const templates = extractSqlTemplatesFromSource("virtual.ts", sourceText);
  return templates.flatMap((tpl) => validateSqlAgainstSchema(tpl, schema));
}

const SAMPLE_SCHEMA = `
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  canvas_id text,
  status text NOT NULL DEFAULT 'pending',
  payload_json jsonb NOT NULL DEFAULT '{}',
  agent_snapshot_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jobs_status_check CHECK (status IN ('pending', 'running', 'succeeded', 'failed'))
);

CREATE TABLE canvas_nodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  canvas_id text NOT NULL,
  job_id uuid REFERENCES jobs(id),
  node_type text NOT NULL,
  body_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE worker_nodes (
  id text PRIMARY KEY,
  endpoint text NOT NULL,
  status text NOT NULL DEFAULT 'online'
);

ALTER TABLE jobs ADD COLUMN priority int NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
ALTER TABLE jobs ADD CONSTRAINT jobs_priority_check CHECK (priority >= 0);
`;

test("parseSchemaSql parses CREATE TABLE and ALTER TABLE ADD/DROP/RENAME COLUMN accurately", () => {
  const schema = parseSchemaSql(`
    ${SAMPLE_SCHEMA}
    ALTER TABLE worker_nodes ADD COLUMN temp_col text, DROP COLUMN IF EXISTS temp_col;
    ALTER TABLE worker_nodes ADD COLUMN old_region text;
    ALTER TABLE worker_nodes RENAME COLUMN old_region TO region;
  `);
  assert.equal(schema.size, 3);
  const jobCols = schema.get("jobs");
  assert.ok(jobCols);
  assert.equal(jobCols.has("id"), true);
  assert.equal(jobCols.has("priority"), true);
  assert.equal(jobCols.has("finished_at"), true);
  assert.equal(jobCols.has("summary"), false);
  assert.equal(jobCols.has("constraint"), false);

  const workerCols = schema.get("worker_nodes");
  assert.ok(workerCols);
  assert.equal(workerCols.has("temp_col"), false);
  assert.equal(workerCols.has("old_region"), false);
  assert.equal(workerCols.has("region"), true);
});

test("full repository SQL schema gate passes with zero violations across all production TypeScript files", () => {
  const result = runRepoSqlSchemaGate(repoRootFromModuleUrl());
  assert.ok(result.tablesCount >= 113, `expected >= 113 tables from database/schema.sql, got ${result.tablesCount}`);
  assert.ok(result.filesScanned >= 500, `expected >= 500 scanned files, got ${result.filesScanned}`);
  assert.ok(result.templatesScanned >= 2500, `expected >= 2500 SQL templates, got ${result.templatesScanned}`);
  assert.deepEqual(
    result.violations,
    [],
    result.violations
      .map((v) => `${v.filePath}:${v.line} [${v.kind}] ${v.message} (${v.sqlPreview})`)
      .join("\n"),
  );
});

test("negative gate cases reject non-existent columns in SELECT alias.col, INSERT, UPDATE, ON CONFLICT, RETURNING, WHERE, and helper objects", () => {
  // 1. SELECT j.summary FROM jobs j (#1800 经典缺陷)
  const vSelect = checkSourceSql(
    "const r = await db`SELECT j.id, j.summary FROM jobs j WHERE j.id = ${id}`;",
    SAMPLE_SCHEMA,
  );
  assert.ok(
    vSelect.some((v) => v.kind === "qualified_column" && v.table === "jobs" && v.column === "summary" && v.qualifier === "j"),
    JSON.stringify(vSelect),
  );

  // 2. INSERT 目标列含不存在列 bad_col（保留合法的 agent_snapshot_json 列）
  const vInsert = checkSourceSql(
    "await sql`INSERT INTO jobs (id, agent_snapshot_json, bad_col) VALUES (${id}, ${snap}, ${val})`;",
    SAMPLE_SCHEMA,
  );
  assert.ok(
    vInsert.some((v) => v.kind === "insert_column" && v.table === "jobs" && v.column === "bad_col"),
    JSON.stringify(vInsert),
  );

  // 3. UPDATE jobs SET bad_col = 1
  const vUpdate = checkSourceSql(
    "await tx`UPDATE jobs SET bad_col = 1 WHERE id = ${id}`;",
    SAMPLE_SCHEMA,
  );
  assert.ok(
    vUpdate.some((v) => v.kind === "update_column" && v.table === "jobs" && v.column === "bad_col"),
    JSON.stringify(vUpdate),
  );

  // 4. WHERE bad_col = $1
  const vWhere = checkSourceSql(
    "await db`SELECT id FROM jobs WHERE bad_col = ${id}`;",
    SAMPLE_SCHEMA,
  );
  assert.ok(
    vWhere.some((v) => v.kind === "where_column" && v.table === "jobs" && v.column === "bad_col"),
    JSON.stringify(vWhere),
  );

  // 5. ON CONFLICT (bad_conflict) DO UPDATE SET bad_set = EXCLUDED.bad_excl
  const vConflict = checkSourceSql(
    `await tx\`
      INSERT INTO jobs (id, status, agent_snapshot_json)
      VALUES (\${id}, 'pending', \${snap})
      ON CONFLICT (bad_conflict) DO UPDATE
      SET bad_set = EXCLUDED.bad_excl\`;`,
    SAMPLE_SCHEMA,
  );
  assert.ok(vConflict.some((v) => v.kind === "on_conflict_column" && v.column === "bad_conflict"), JSON.stringify(vConflict));
  assert.ok(vConflict.some((v) => v.kind === "update_column" && v.column === "bad_set"), JSON.stringify(vConflict));
  assert.ok(vConflict.some((v) => v.kind === "qualified_column" && v.qualifier === "excluded" && v.column === "bad_excl"), JSON.stringify(vConflict));

  // 6. 单表 RETURNING 非法列
  const vReturning = checkSourceSql(
    "await tx`UPDATE jobs SET status = 'failed' WHERE id = ${id} RETURNING id, ghost_col`;",
    SAMPLE_SCHEMA,
  );
  assert.ok(
    vReturning.some((v) => v.kind === "returning_column" && v.table === "jobs" && v.column === "ghost_col"),
    JSON.stringify(vReturning),
  );

  // 7. postgres.js helper 对象字面量非法列
  const vHelper = checkSourceSql(
    "await tx`INSERT INTO canvas_nodes ${tx({ canvas_id: cid, bad_helper_col: 'x' })}`;",
    SAMPLE_SCHEMA,
  );
  assert.ok(
    vHelper.some((v) => v.kind === "helper_column" && v.table === "canvas_nodes" && v.column === "bad_helper_col"),
    JSON.stringify(vHelper),
  );
});

test("scoping handles CTEs, WITH AS MATERIALIZED, LATERAL subqueries, and alias reuse across sibling subqueries", () => {
  // 合法复杂查询：CTE + MATERIALIZED + LATERAL + 兄弟子查询复用同一别名 n + EXTRACT(... FROM ...) + IS DISTINCT FROM
  const validSql = `
    const rows = await db\`
      WITH recent_jobs AS MATERIALIZED (
        SELECT j.id, j.canvas_id, j.status
        FROM jobs j
        WHERE j.status IS DISTINCT FROM 'cancelled'
          AND EXTRACT(EPOCH FROM j.created_at) > 0
      )
      SELECT r.id,
             COALESCE(n.body_json->>'summary', '') AS summary,
             (SELECT n.endpoint FROM worker_nodes n WHERE n.id = \${workerId} LIMIT 1) AS worker_endpoint
      FROM recent_jobs r
      LEFT JOIN LATERAL (
        SELECT body_json
        FROM canvas_nodes n
        WHERE n.job_id = r.id
          AND n.node_type IN ('job', 'intent', 'report')
        ORDER BY n.created_at DESC LIMIT 1
      ) n ON true
      WHERE r.status = 'succeeded'
    \`;
  `;
  assert.deepEqual(checkSourceSql(validSql, SAMPLE_SCHEMA), []);

  // 同查询内兄弟子查询互换非法列必须精确拦截（不串作用域）
  const swappedAliasSql = `
    const rows = await db\`
      SELECT
        (SELECT n.endpoint FROM canvas_nodes n LIMIT 1) AS bad_a,
        (SELECT n.node_type FROM worker_nodes n LIMIT 1) AS bad_b
    \`;
  `;
  const swappedViolations = checkSourceSql(swappedAliasSql, SAMPLE_SCHEMA);
  assert.equal(swappedViolations.length, 2, JSON.stringify(swappedViolations));
  assert.ok(swappedViolations.some((v) => v.table === "canvas_nodes" && v.column === "endpoint"));
  assert.ok(swappedViolations.some((v) => v.table === "worker_nodes" && v.column === "node_type"));

  // CTE 投影列与子查询外层别名引用均受检
  const badCteRef = `
    const rows = await db\`
      WITH recent AS MATERIALIZED (
        SELECT id, status FROM jobs
      )
      SELECT recent.missing_cte_col FROM recent
    \`;
  `;
  const cteViolations = checkSourceSql(badCteRef, SAMPLE_SCHEMA);
  assert.ok(
    cteViolations.some((v) => v.kind === "qualified_column" && v.column === "missing_cte_col"),
    JSON.stringify(cteViolations),
  );

  // 注释、字符串、小数与 String.raw 不误报
  const benignSql = `
    const raw = String.raw\`SELECT j.summary FROM jobs j\`;
    const rows = await db\`
      -- j.summary in comment
      SELECT j.id, 'j.summary' AS literal_text, 1.5 AS ratio
      FROM jobs j
      WHERE j.priority >= 0
    \`;
  `;
  assert.deepEqual(checkSourceSql(benignSql, SAMPLE_SCHEMA), []);

  // 兼容 asSqlExecutor(tx) 包装的跨文件 SQL 片段构造器调用（避免后续 PR rebase 误判为值参数）
  const wrappedFragmentTemplates = extractSqlTemplatesFromSource(
    "virtual.ts",
    "const rows = await tx`SELECT j.id FROM jobs j WHERE ${gatewayUsageAwaitingVerification(asSqlExecutor(tx))}`;",
  );
  assert.equal(wrappedFragmentTemplates.length, 1);
  assert.equal(wrappedFragmentTemplates[0]?.expressions[0]?.kind, "sql_fragment");
});

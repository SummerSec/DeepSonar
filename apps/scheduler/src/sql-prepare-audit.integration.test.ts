import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  extractSqlTemplatesFromSource,
  listProductionTsFiles,
  repoRootFromModuleUrl,
  type ExtractedSqlTemplate,
} from "./sql-schema-gate.js";

const SCAN_ROOTS = ["apps/scheduler/src", "apps/image-admission/src"] as const;
const PREPARABLE_HEAD_RE = /^(?:SELECT|INSERT|UPDATE|DELETE|WITH|VALUES)\b/i;

type SkipReason =
  | "nested_fragment"
  | "non_preparable_statement"
  | "dynamic_sql_helper"
  | "dynamic_sql_fragment"
  | "dynamic_sql_array"
  | "multi_statement";

interface PrepareCandidate {
  filePath: string;
  line: number;
  prepareSql: string;
  sqlPreview: string;
}

interface PrepareAuditPlan {
  filesScanned: number;
  totalTemplates: number;
  candidates: PrepareCandidate[];
  skippedCounts: Record<SkipReason, number>;
}

function stripLeadingSqlComments(sqlText: string): string {
  let rest = sqlText;
  while (true) {
    const trimmed = rest.trimStart();
    if (trimmed.startsWith("--")) {
      const nl = trimmed.indexOf("\n");
      rest = nl === -1 ? "" : trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/");
      rest = end === -1 ? "" : trimmed.slice(end + 2);
      continue;
    }
    return trimmed;
  }
}

function hasMultipleStatements(sqlText: string): boolean {
  // 去掉单引号字面量与行/块注释后检查是否含非末尾分号
  const scrubbed = sqlText
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:[^']|'')*'/g, "''");
  return /;\s*\S/.test(scrubbed);
}

function buildPrepareSql(tpl: ExtractedSqlTemplate): string {
  let out = tpl.rawQuasis[0] ?? "";
  let paramNum = 1;
  for (let i = 0; i < tpl.expressions.length; i += 1) {
    const expr = tpl.expressions[i]!;
    const nextQuasi = tpl.rawQuasis[i + 1] ?? "";
    if (expr.kind === "sql_json") {
      const nextHasCast = nextQuasi.trimStart().startsWith("::");
      out += nextHasCast ? ` $${paramNum} ` : ` $${paramNum}::jsonb `;
    } else {
      out += ` $${paramNum} `;
    }
    paramNum += 1;
    out += nextQuasi;
  }
  return out.trim().replace(/;\s*$/, "");
}

function buildPrepareAuditPlan(repoRoot: string = repoRootFromModuleUrl()): PrepareAuditPlan {
  const files = listProductionTsFiles(repoRoot, SCAN_ROOTS);
  const candidates: PrepareCandidate[] = [];
  const skippedCounts: Record<SkipReason, number> = {
    nested_fragment: 0,
    non_preparable_statement: 0,
    dynamic_sql_helper: 0,
    dynamic_sql_fragment: 0,
    dynamic_sql_array: 0,
    multi_statement: 0,
  };
  let totalTemplates = 0;

  for (const relPath of files) {
    const sourceText = readFileSync(path.join(repoRoot, relPath), "utf8");
    const templates = extractSqlTemplatesFromSource(relPath, sourceText);
    for (const tpl of templates) {
      totalTemplates += 1;
      if (tpl.isNestedFragment) {
        skippedCounts.nested_fragment += 1;
        continue;
      }
      const leading = stripLeadingSqlComments(tpl.normalizedSql);
      if (!PREPARABLE_HEAD_RE.test(leading)) {
        skippedCounts.non_preparable_statement += 1;
        continue;
      }
      if (tpl.expressions.some((e) => e.kind === "sql_helper")) {
        skippedCounts.dynamic_sql_helper += 1;
        continue;
      }
      if (tpl.expressions.some((e) => e.kind === "sql_fragment" || e.kind === "sql_unsafe")) {
        skippedCounts.dynamic_sql_fragment += 1;
        continue;
      }
      if (tpl.expressions.some((e) => e.kind === "sql_array")) {
        skippedCounts.dynamic_sql_array += 1;
        continue;
      }
      const prepareSql = buildPrepareSql(tpl);
      if (hasMultipleStatements(prepareSql)) {
        skippedCounts.multi_statement += 1;
        continue;
      }
      candidates.push({
        filePath: tpl.filePath,
        line: tpl.line,
        prepareSql,
        sqlPreview: prepareSql.replace(/\s+/g, " ").slice(0, 160),
      });
    }
  }

  return {
    filesScanned: files.length,
    totalTemplates,
    candidates,
    skippedCounts,
  };
}

test("SQL PREPARE 扫雷计划具备真实高覆盖与可审计分类跳过（不伪造覆盖）", () => {
  const plan = buildPrepareAuditPlan();
  assert.ok(plan.filesScanned >= 300, `expected >= 300 scanned TS files, got ${plan.filesScanned}`);
  assert.ok(plan.totalTemplates >= 2500, `expected >= 2500 total SQL templates, got ${plan.totalTemplates}`);
  assert.ok(
    plan.candidates.length >= 2200,
    `expected >= 2200 preparable SQL templates, got ${plan.candidates.length} (skipped=${JSON.stringify(plan.skippedCounts)})`,
  );
  assert.ok(
    plan.skippedCounts.dynamic_sql_helper + plan.skippedCounts.dynamic_sql_fragment <= 350,
    `dynamic skip count unexpectedly high: ${JSON.stringify(plan.skippedCounts)}`,
  );
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("SQL PREPARE 真实 PostgreSQL 全仓扫雷（需要 TEST_DATABASE_URL）", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("Layer 2：全仓静态 SQL 模板在真实 PostgreSQL 单事务内通过 PREPARE 校验且零隐藏缺陷", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_sql_prepare_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.AGENT_MODE = "fake";

      const { migrate, sql } = await import("./db.js");
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const plan = buildPrepareAuditPlan();
      const conn = await sql.reserve();
      try {
        await conn.unsafe("BEGIN");

        const tryPrepare = async (statementSql: string): Promise<{ ok: true } | { ok: false; code: string; message: string }> => {
          await conn.unsafe("SAVEPOINT sql_prepare_audit_sp");
          try {
            await conn.unsafe(`PREPARE sql_prepare_audit_stmt AS ${statementSql}`);
            await conn.unsafe("DEALLOCATE sql_prepare_audit_stmt");
            await conn.unsafe("RELEASE SAVEPOINT sql_prepare_audit_sp");
            return { ok: true };
          } catch (error) {
            await conn.unsafe("ROLLBACK TO SAVEPOINT sql_prepare_audit_sp");
            await conn.unsafe("RELEASE SAVEPOINT sql_prepare_audit_sp");
            const pgError = error as { code?: string; message?: string };
            return {
              ok: false,
              code: String(pgError?.code ?? "UNKNOWN"),
              message: String(pgError?.message ?? error),
            };
          }
        };

        // 1. 门禁自检：证明真实 PostgreSQL PREPARE 严格拦截 42703 / 42P01 / 42601 / 42702 / 42883，且 42P18 绝不掩盖列错误
        const selfChecks: Array<{ label: string; sql: string; expectedCode: string }> = [
          { label: "不存在列 (42703)", sql: "SELECT j.summary FROM jobs j", expectedCode: "42703" },
          { label: "不存在表 (42P01)", sql: "SELECT * FROM nonexistent_table_sql_audit", expectedCode: "42P01" },
          { label: "语法错误 (42601)", sql: "SELECT FROM WHERE", expectedCode: "42601" },
          { label: "歧义列 (42702)", sql: "SELECT id FROM jobs JOIN canvas_nodes ON true", expectedCode: "42702" },
          { label: "不存在函数 (42883)", sql: "SELECT nonexistent_pg_fn_sql_audit(id) FROM jobs", expectedCode: "42883" },
          {
            label: "未定参不掩盖列错 (42703)",
            sql: "SELECT j.summary FROM jobs j WHERE ($1 IS NULL OR j.id = $2)",
            expectedCode: "42703",
          },
        ];
        for (const check of selfChecks) {
          const res = await tryPrepare(check.sql);
          assert.equal(res.ok, false, `自检失败：${check.label} 应当被 PG PREPARE 拒绝`);
          assert.equal(res.code, check.expectedCode, `自检 SQLSTATE 不符（${check.label}）：got ${res.code} (${res.message})`);
        }

        // 2. 全仓扫雷：逐条 PREPARE + DEALLOCATE
        let preparedCleanCount = 0;
        const indeterminateParams: Array<{ filePath: string; line: number; message: string }> = [];
        const failures: Array<{ filePath: string; line: number; code: string; message: string; sqlPreview: string }> = [];

        for (const candidate of plan.candidates) {
          const res = await tryPrepare(candidate.prepareSql);
          if (res.ok) {
            preparedCleanCount += 1;
            continue;
          }
          // PostgreSQL parse_analyze_varparams 在完成全部表/列/函数解析后才校验未定参数类型（42P18），
          // 因此 42P18 不会掩盖 42703/42P01/42601/42883/42702（已由上方自检在同库证明）。
          if (res.code === "42P18") {
            indeterminateParams.push({
              filePath: candidate.filePath,
              line: candidate.line,
              message: res.message,
            });
            continue;
          }
          failures.push({
            filePath: candidate.filePath,
            line: candidate.line,
            code: res.code,
            message: res.message,
            sqlPreview: candidate.sqlPreview,
          });
        }

        await conn.unsafe("ROLLBACK");

        t.diagnostic(
          `SQL PREPARE audit summary: total=${plan.totalTemplates} candidates=${plan.candidates.length} preparedClean=${preparedCleanCount} indeterminate42P18=${indeterminateParams.length} failures=${failures.length} skipped=${JSON.stringify(plan.skippedCounts)}`,
        );

        assert.deepEqual(
          failures,
          [],
          `发现 ${failures.length} 条未通过真实 PostgreSQL PREPARE 的生产 SQL：\n` +
            failures
              .map((f) => `  - ${f.filePath}:${f.line} [${f.code}] ${f.message}\n    SQL: ${f.sqlPreview}`)
              .join("\n"),
        );
        assert.ok(
          preparedCleanCount >= 2200,
          `真实 PG PREPARE 完整通过数过低：${preparedCleanCount}（candidates=${plan.candidates.length}, 42P18=${indeterminateParams.length}）`,
        );
        assert.ok(
          indeterminateParams.length <= 200,
          `42P18 未定参查询数异常偏高（${indeterminateParams.length}），请核查参数类型推导或显式 cast`,
        );
      } finally {
        conn.release();
      }
    } finally {
      try {
        if (endSql) await endSql();
      } finally {
        if (databaseCreated) {
          await admin.unsafe(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`,
          );
          await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
        }
        await admin.end({ timeout: 5 });
      }
    }
  });
}

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { repoRootFromModuleUrl } from "./file-size-gate.js";

const ROOT = repoRootFromModuleUrl();
const SCAN_ROOTS = ["apps/scheduler/src", "deploy"] as const;
const SOURCE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u;
const EXCLUDED_FILE_RE = /(?:\.(?:test|spec|fixture|integration)\.(?:ts|tsx|mts|cts|js|mjs|cjs)|-fixture\.ts$|phase-d-counterexample-matrix\.ts$|\.d\.m?ts)$/u;

/**
 * 权威模块：唯一允许定义 `job_attempt_effects.status` 共享 SQL 契约、语义谓词与内核状态机迁移的文件（#1975）。
 */
const AUTHORITATIVE_EFFECT_SQL_MODULES = new Set<string>([
  "deploy/effect-usage-sql-contract.mjs",
  "apps/scheduler/src/domains/job-attempt/effect-status-predicates.ts",
  "apps/scheduler/src/domains/job-attempt/gateway-usage-evidence.ts",
  "apps/scheduler/src/domains/job-attempt/active-inflight-effect.ts",
  "apps/scheduler/src/domains/job-attempt/application.ts",
  "apps/scheduler/src/domains/job-attempt/reconcile-effects-runner.ts",
  "apps/scheduler/src/domains/job-attempt/recovery.ts",
]);

/**
 * 显式白名单：严守 fail-closed 边界（预算/断点/重放/Schema 61 缺列回退）与内核写路径/已组合权威谓词的消费端。
 * 任何新增或改写都必须先核对语义归属，禁止在名单外直接手写 `job_attempt_effects.status` 未决过滤 SQL。
 */
const SEMANTIC_ALLOWLIST = new Map<string, string>([
  // 8 处必须严守 fail-closed 的预算/断点/重放门禁
  ["apps/scheduler/src/domains/job-lifecycle/pty-checkpoint.ts", "strict fail-closed: PTY checkpoint / resume gate"],
  ["apps/scheduler/src/domains/job-control/historical-continuation.ts", "strict fail-closed: historical continuation admission"],
  ["apps/scheduler/src/domains/job-control/human-continuation-clock.ts", "strict fail-closed: human continuation clock boundary"],
  ["apps/scheduler/src/domains/job-control/repair-admission.ts", "strict fail-closed: repair admission gate"],
  ["apps/scheduler/src/domains/event-ingestion/repair-token-budget.ts", "strict fail-closed: bounded repair token budget"],
  ["apps/scheduler/src/domains/event-ingestion/model-token-allowance.ts", "strict fail-closed: model token allowance budget"],
  ["apps/scheduler/src/domains/job-lifecycle/auto-recovery.ts", "strict fail-closed: provision auto-recovery retry gate"],
  // Schema 61-75 缺列 fail-closed 回退
  ["apps/scheduler/src/schema-rebuild.ts", "Schema 61-75 missing-column fail-closed fallback using GATEWAY_USAGE_AWAITING_EXISTS_SQL"],
  ["apps/scheduler/src/platform-upgrade-schema-plan.ts", "Schema 61-75 missing-column fail-closed fallback using BLOCKING_UNSETTLED_EFFECTS_COUNT_SQL"],
  // 已组合权威谓词（gatewayUsageAwaitingVerification + activeInflightPendingEffect*Sql）或内核单行写路径
  ["apps/scheduler/src/domains/platform-api/completion.ts", "composes gatewayUsageAwaitingVerification + activeInflightPendingEffectForJoinedAttemptSql"],
  ["apps/scheduler/src/domains/platform-api/completion-state.ts", "composes gatewayUsageAwaitingVerification + activeInflightPendingEffectForAttemptSql"],
  ["apps/scheduler/src/domains/hub-orchestration/application.ts", "composes gatewayUsageAwaitingVerification + activeInflightPendingEffectForOwnerSql"],
  ["apps/scheduler/src/domains/hub-orchestration/close-gate.ts", "composes gatewayUsageAwaitingVerification + activeInflightPendingEffectForAttemptSql"],
  ["apps/scheduler/src/domains/platform-claims/store.ts", "platform claims snapshot drain query"],
  ["apps/scheduler/src/domains/shared-assets/on-demand-delivery.ts", "kernel shared_asset_deliver effect state writes"],
  ["apps/scheduler/src/domains/worker-nodes/registry.ts", "worker node drain check for waiting_human unsettled effects"],
  ["apps/scheduler/src/dispatcher-human-wait.ts", "kernel host-cleanup guard for agent_run effect_pending"],
  ["apps/scheduler/src/gateway.ts", "kernel gateway_model_request settlement write guard"],
  ["apps/scheduler/src/provision-adoption.ts", "kernel provision adoption guard for provision effect_pending"],
  ["apps/scheduler/src/runtime-process-cleanup.ts", "kernel host-process destroy receipt settlement guard"],
]);

const EFFECT_TABLE_RE = /\bjob_attempt_effects\b/u;
const UNSETTLED_STATUS_FILTER_RE =
  /(?:\b[a-z_][a-z0-9_]*\.)?\bstatus\b\s*(?:=\s*'(?:effect_pending|unknown)'|(?:<>|!=)\s*'settled'|IN\s*\([^)]*'(?:effect_pending|unknown)'[^)]*\)|IS\s+DISTINCT\s+FROM\s+'settled')/iu;

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (SOURCE_FILE_RE.test(entry.name) && !EXCLUDED_FILE_RE.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function collectTemplateText(node: ts.TemplateExpression): string {
  const parts: string[] = [node.head.text];
  for (const span of node.templateSpans) {
    parts.push("${...}");
    parts.push(span.literal.text);
  }
  return parts.join("");
}

/**
 * 扫描单个 SQL 字符串/模板字面量：仅当同一条 SQL 语句同时引用 `job_attempt_effects`
 * 且直接手写未决状态（`effect_pending` / `unknown` / `<> 'settled'`）过滤条件时命中。
 */
export function hasHandwrittenEffectStatusSql(sourceText: string, filePath = "inline.ts"): boolean {
  const scriptKind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : /\.(?:js|mjs|cjs)$/u.test(filePath)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  let found = false;

  const inspectSqlText = (text: string): void => {
    if (found) return;
    if (!EFFECT_TABLE_RE.test(text)) return;
    // Strip `SET status = ...` assignment clauses so UPDATE transitions that only set status don't false-match
    const withoutSet = text.replace(/\bSET\s+status\s*=\s*'(?:effect_pending|unknown|settled)'/giu, "SET /*status*/");
    // Strip `job_attempts` status filters in the same query (e.g. `a.status IN ('active','unknown')` or `a_stop.status IN ('cancelled',...)`)
    const withoutAttemptStatus = withoutSet.replace(
      /\b(?:a|a_stop|attempt|active|owner)\s*\.\s*status\s*(?:=\s*'(?:active|unknown|interrupted|failed|succeeded|cancelled|orphan)'|IN\s*\([^)]*'(?:active|cancelled|interrupted|orphan)'[^)]*\))/giu,
      "/*attempt_status*/",
    );
    if (UNSETTLED_STATUS_FILTER_RE.test(withoutAttemptStatus)) {
      found = true;
    }
  };

  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
      inspectSqlText(node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      inspectSqlText(collectTemplateText(node));
      // Still visit embedded expressions in case a nested SQL string exists
      for (const span of node.templateSpans) {
        visit(span.expression);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return found;
}

test("#1975 静态守卫能捕获手写的 job_attempt_effects.status 过滤 SQL", () => {
  assert.equal(
    hasHandwrittenEffectStatusSql("const q = sql`SELECT 1 FROM job_attempt_effects e WHERE e.status IN ('effect_pending', 'unknown')`;"),
    true,
  );
  assert.equal(
    hasHandwrittenEffectStatusSql("const q = `SELECT 1 FROM job_attempt_effects WHERE status <> 'settled'`;"),
    true,
  );
  assert.equal(
    hasHandwrittenEffectStatusSql("const q = sql`SELECT 1 FROM job_attempt_effects e WHERE ${drainBlockingEffectConditionSql(db)}`;"),
    false,
  );
  assert.equal(
    hasHandwrittenEffectStatusSql("const q = sql`SELECT 1 FROM job_attempt_effects e WHERE ${strictUnsettledEffectConditionSql(db)} AND EXISTS (SELECT 1 FROM job_attempts a WHERE a.status IN ('active', 'unknown'))`;"),
    false,
  );
  assert.equal(
    hasHandwrittenEffectStatusSql("// comment about job_attempt_effects status = 'unknown'\nconst x = 1;"),
    false,
  );
});

test("#1975 禁止在权威模块与语义白名单之外直接手写 job_attempt_effects.status 过滤 SQL", () => {
  const violations: string[] = [];
  const matchedAllowlist = new Set<string>();

  for (const scanRoot of SCAN_ROOTS) {
    const absRoot = path.join(ROOT, scanRoot);
    for (const absFile of walkFiles(absRoot)) {
      const rel = path.relative(ROOT, absFile).replaceAll(path.sep, "/");
      const content = readFileSync(absFile, "utf8");
      if (!hasHandwrittenEffectStatusSql(content, rel)) continue;
      if (AUTHORITATIVE_EFFECT_SQL_MODULES.has(rel)) continue;
      if (SEMANTIC_ALLOWLIST.has(rel)) {
        matchedAllowlist.add(rel);
        continue;
      }
      violations.push(rel);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `发现未收口的手写 job_attempt_effects.status 过滤 SQL，请改为复用 domains/job-attempt/effect-status-predicates.ts：\n${violations.join("\n")}`,
  );

  for (const rel of [...AUTHORITATIVE_EFFECT_SQL_MODULES, ...SEMANTIC_ALLOWLIST.keys()]) {
    assert.ok(existsSync(path.join(ROOT, rel)), `白名单/权威模块路径不存在：${rel}`);
  }
  const staleAllowlist = [...SEMANTIC_ALLOWLIST.keys()].filter((rel) => !matchedAllowlist.has(rel));
  assert.deepEqual(
    staleAllowlist,
    [],
    `白名单存在已不再手写 status SQL 的陈旧项，请移除以保持棘轮收紧：\n${staleAllowlist.join("\n")}`,
  );
});

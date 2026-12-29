/**
 * 前端轮询策略 AST 静态守卫（#1974）：
 * 使用 TypeScript Compiler API 扫描 apps/web/src/ 下全部非测试 .ts/.tsx 源码，
 * 禁止在 apps/web/src/polling.ts 的 startUiClock 之外调用任何裸 setInterval。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const webSrcRoot = path.resolve(import.meta.dirname);

function walkSourceFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(base, abs).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(abs, base));
      continue;
    }
    if (!/\.(ts|tsx)$/u.test(rel)) continue;
    if (/\.d\.ts$/u.test(rel)) continue;
    if (/\.(test|dom\.test)\.(ts|tsx)$/u.test(rel)) continue;
    out.push(rel);
  }
  return out.sort();
}

function isInsideAllowedUiClock(node: ts.Node, relPath: string): boolean {
  if (relPath !== "polling.ts") return false;
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name?.text === "startUiClock") return true;
    cur = cur.parent;
  }
  return false;
}

function isSetIntervalCall(node: ts.CallExpression): boolean {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && expr.text === "setInterval") return true;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "setInterval") return true;
  if (
    ts.isElementAccessExpression(expr)
    && ts.isStringLiteralLike(expr.argumentExpression)
    && expr.argumentExpression.text === "setInterval"
  ) {
    return true;
  }
  return false;
}

function findBareSetIntervalCalls(source: string, relPath: string): Array<{ line: number; text: string }> {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, kind);
  const hits: Array<{ line: number; text: string }> = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && isSetIntervalCall(node) && !isInsideAllowedUiClock(node, relPath)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push({ line: line + 1, text: node.getText(sf) });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

test("apps/web/src 非测试源码禁止在 polling.ts:startUiClock 之外调用 setInterval", () => {
  const files = walkSourceFiles(webSrcRoot);
  assert.ok(files.length > 50, "应扫描到完整的前端源码目录");
  const violations: string[] = [];
  for (const rel of files) {
    const source = readFileSync(path.join(webSrcRoot, rel), "utf8");
    for (const hit of findBareSetIntervalCalls(source, rel)) {
      violations.push(`${rel}:${hit.line} -> ${hit.text}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `发现未经收口的 setInterval 调用，请改为 startSequentialPolling 或 startUiClock：\n${violations.join("\n")}`,
  );
});

test("AST 守卫正反例校验：拦截裸/window/globalThis/下标调用，放行注释、字符串与统一原语", () => {
  const negativeCases = [
    `setInterval(() => {}, 1000);`,
    `window.setInterval(tick, 5000);`,
    `globalThis.setInterval(() => {}, 2000);`,
    `window["setInterval"](tick, 3000);`,
    `export function other() { return host.setInterval(fn, 1000); }`,
  ];
  for (const code of negativeCases) {
    assert.equal(findBareSetIntervalCalls(code, "pages/Sample.tsx").length, 1, `应拦截：${code}`);
  }
  assert.equal(
    findBareSetIntervalCalls(`export function other() { return setInterval(fn, 1000); }`, "polling.ts").length,
    1,
    "polling.ts 中 startUiClock 之外的函数也必须被拦截",
  );

  const positiveCases: Array<[string, string]> = [
    [`// setInterval is forbidden\nconst label = "setInterval(fn, 1000)";`, "pages/Sample.tsx"],
    [`startSequentialPolling(async (signal) => api.health(false, signal), 5000);`, "pages/Sample.tsx"],
    [`startUiClock(() => setClock(Date.now()), 1000);`, "pages/Sample.tsx"],
    [`export function startUiClock(fn: () => void, ms: number) { const t = globalThis.setInterval(fn, ms); return () => globalThis.clearInterval(t); }`, "polling.ts"],
  ];
  for (const [code, file] of positiveCases) {
    assert.deepEqual(findBareSetIntervalCalls(code, file), [], `应放行：${file} -> ${code}`);
  }
});

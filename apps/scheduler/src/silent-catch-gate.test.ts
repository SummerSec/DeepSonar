import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import ts from "typescript";
import { repoRootFromModuleUrl } from "./file-size-gate.js";
import {
  isErrnoCode,
  redactErrorMessageForLog,
  summarizeErrorForLog,
  warnSwallowedError,
} from "./safe-error-log.js";

const ROOT = repoRootFromModuleUrl();
const PRODUCTION_SCAN_ROOTS = [
  "apps/scheduler/src",
  "packages/runtime-sandbox/src",
] as const;

const SOURCE_FILE_RE = /\.(?:ts|tsx|mts|cts)$/u;
const TEST_OR_DECLARATION_RE = /(?:\.(?:test|spec)\.(?:ts|tsx|mts|cts)|\.d\.ts)$/u;
const PLACEHOLDER_COMMENT_RE = /^(?:\/\*\s*(?:ignore|ignored|skip|skipped|noop|no-op|todo|fixme|empty)\s*\*\/|\/\/\s*(?:ignore|ignored|skip|skipped|noop|no-op|todo|fixme|empty)\s*)$/iu;

export interface SilentCatchViolation {
  file: string;
  line: number;
  kind: "empty_catch_clause" | "empty_promise_catch";
  snippet: string;
}

function hasMeaningfulComment(blockInnerText: string): boolean {
  const trimmed = blockInnerText.trim();
  if (!trimmed) return false;
  if (!/\/\*|\/\//u.test(trimmed)) return false;
  if (PLACEHOLDER_COMMENT_RE.test(trimmed)) return false;
  return true;
}

export function scanSilentCatchesInSource(filePath: string, sourceText: string): SilentCatchViolation[] {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const violations: SilentCatchViolation[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const inner = sourceText.slice(node.block.getStart(sourceFile) + 1, node.block.getEnd() - 1);
      if (!hasMeaningfulComment(inner)) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        violations.push({
          file: filePath,
          line: pos.line + 1,
          kind: "empty_catch_clause",
          snippet: sourceText.slice(node.getStart(sourceFile), node.getEnd()).replace(/\s+/gu, " ").trim(),
        });
      }
    }

    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "catch"
      && node.arguments.length >= 1
    ) {
      const handler = node.arguments[0]!;
      if (
        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))
        && ts.isBlock(handler.body)
        && handler.body.statements.length === 0
      ) {
        const inner = sourceText.slice(handler.body.getStart(sourceFile) + 1, handler.body.getEnd() - 1);
        if (!hasMeaningfulComment(inner)) {
          const pos = sourceFile.getLineAndCharacterOfPosition(node.expression.name.getStart(sourceFile));
          violations.push({
            file: filePath,
            line: pos.line + 1,
            kind: "empty_promise_catch",
            snippet: sourceText.slice(node.expression.name.getStart(sourceFile), node.getEnd()).replace(/\s+/gu, " ").trim(),
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

function listProductionFiles(rootDir: string, relDir: string, out: string[] = []): string[] {
  const absDir = path.join(rootDir, relDir);
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      listProductionFiles(rootDir, childRel, out);
    } else if (
      entry.isFile()
      && SOURCE_FILE_RE.test(entry.name)
      && !TEST_OR_DECLARATION_RE.test(entry.name)
    ) {
      out.push(childRel);
    }
  }
  return out;
}

test("production code under apps/scheduler/src and packages/runtime-sandbox/src has zero bare empty catch blocks", () => {
  const files = PRODUCTION_SCAN_ROOTS.flatMap((dir) => listProductionFiles(ROOT, dir)).sort();
  assert.ok(files.length > 50, `expected >50 production files, scanned ${files.length}`);

  const violations: SilentCatchViolation[] = [];
  for (const relPath of files) {
    const content = readFileSync(path.join(ROOT, relPath), "utf8");
    violations.push(...scanSilentCatchesInSource(relPath, content));
  }

  assert.deepEqual(
    violations,
    [],
    violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.snippet}`).join("\n"),
  );
});

test("negative fixtures: bare catch {}, catch (e) {}, placeholder comments, and bare .catch(() => {}) are rejected", () => {
  const badSource = `
    export async function bad(p: Promise<void>) {
      try { await p; } catch {}
      try { await p; } catch (e) {}
      try { await p; } catch (_) {   }
      try { await p; } catch { /* ignore */ }
      try { await p; } catch (err) { // skip
      }
      void p.catch(() => {});
      void p.catch((_err) => {   });
      void p.catch(function (e) {});
      void p.catch(() => { /* noop */ });
    }
  `;
  const violations = scanSilentCatchesInSource("fixture-bad.ts", badSource);
  assert.equal(violations.length, 9, violations.map((v) => `${v.line}:${v.kind}:${v.snippet}`).join("\n"));
  assert.equal(violations.filter((v) => v.kind === "empty_catch_clause").length, 5);
  assert.equal(violations.filter((v) => v.kind === "empty_promise_catch").length, 4);
});

test("positive fixtures: logged catches, explained best-effort catches, and strings/comments pass", () => {
  const goodSource = `
    const doc = "try { x(); } catch {} and promise.catch(() => {})";
    // catch {} and .catch(() => {}) inside comment
    export async function good(p: Promise<void>, warn: (e: unknown) => void) {
      try { await p; } catch (err) { warn(err); }
      try { await p; } catch { /* best-effort: fd may already be closed */ }
      void p.catch((err) => { warn(err); });
      void p.catch(() => { /* best-effort: isolate queue chain */ });
      void p.catch(() => undefined);
      return doc;
    }
  `;
  const violations = scanSilentCatchesInSource("fixture-good.ts", goodSource);
  assert.deepEqual(violations, []);
});

test("safe-error-log redacts credentials, tokens, headers, URL auth, query secrets, and private hosts", () => {
  const rawLeak = [
    "request failed for https://admin:superpass123@10.24.0.8:8443/v1/jobs?token=tok_secret_99&api_key=ak_live_123",
    "Authorization: Bearer sk-proj-secretValue1234567890",
    "Cookie: session=deepsonar_prod_abc123456789",
    "password=MySecretPassword! host=db-master.internal:5432 peer=192.168.10.42",
    "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890xyz",
  ].join(" ");

  const cleaned = redactErrorMessageForLog(rawLeak);
  for (const forbidden of [
    "superpass123",
    "tok_secret_99",
    "ak_live_123",
    "sk-proj-secretValue1234567890",
    "deepsonar_prod_abc123456789",
    "MySecretPassword!",
    "10.24.0.8",
    "192.168.10.42",
    "db-master.internal",
    "eyJhbGciOiJIUzI1NiJ9",
  ]) {
    assert.ok(!cleaned.includes(forbidden), `redacted output must not contain ${forbidden}: ${cleaned}`);
  }

  const err = Object.assign(new Error("connect ECONNREFUSED 172.18.0.5:5432 token=ghp_1234567890abcdef"), {
    code: "ECONNREFUSED",
    status: 503,
  });
  const summary = summarizeErrorForLog(err);
  assert.equal(summary.error_name, "Error");
  assert.equal(summary.error_code, "ECONNREFUSED");
  assert.equal(summary.error_status, 503);
  assert.ok(!summary.error_message.includes("172.18.0.5"));
  assert.ok(!summary.error_message.includes("ghp_1234567890abcdef"));

  assert.equal(isErrnoCode({ code: "ENOENT" }, "ENOENT"), true);
  assert.equal(isErrnoCode({ code: "EACCES" }, "ENOENT"), false);

  const captured: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };
  try {
    warnSwallowedError("test-scope", "cleanup", err, { jobId: "job-1", note: "Bearer sk-secret12345678" });
  } finally {
    console.warn = origWarn;
  }
  assert.equal(captured.length, 1);
  assert.match(captured[0]!, /\[test-scope\] cleanup failed:/);
  assert.ok(!captured[0]!.includes("sk-secret12345678"));
  assert.ok(!captured[0]!.includes("172.18.0.5"));
});

test("safe-error-log 子路径导入不触发 runtime-sandbox 主入口副作用（零 stderr 警告）", async () => {
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      "import('./src/safe-error-log.js').then((m) => process.stdout.write(typeof m.warnSwallowedError));",
    ],
    { cwd: path.join(ROOT, "apps/scheduler") },
  );
  assert.equal(stdout, "function");
  assert.equal(stderr.trim(), "", `importing safe-error-log must not emit stderr warnings: ${stderr}`);
});

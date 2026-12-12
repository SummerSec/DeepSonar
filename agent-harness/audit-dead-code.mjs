#!/usr/bin/env node
/**
 * 常态化只读死代码与历史资产巡检脚本（零外部依赖）。
 *
 * 扫描四类漂移：
 * 1. 从各包生产入口不可达的非测试/非 CLI/非夹具/非门禁源码文件；
 * 2. agent-harness/ 中不被 .github/、package.json、apps/、packages/、deploy/ 或其他 harness 引用的脚本；
 * 3. package.json 中未在 .github/workflows/ 或 agent-harness/ 引用的 ci:* 脚本；
 * 4. 仓库中残留的 *.poc.* 文件与 docs/ 下大体积非代码二进制（.pptx/.pdf/.zip）。
 *
 * 用法：
 *   node agent-harness/audit-dead-code.mjs [--json]
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDE_DIRS = new Set(["node_modules", "dist", "build", ".git", "__pycache__", ".ruff_cache", "coverage"]);
const IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;

const ENTRY_SPECS = [
  { root: "apps/scheduler/src", entries: ["apps/scheduler/src/index.ts"] },
  { root: "apps/web/src", entries: ["apps/web/src/main.tsx"] },
  { root: "packages/runtime-sandbox/src", entries: ["packages/runtime-sandbox/src/index.ts"] },
  { root: "packages/shared-types/src", entries: ["packages/shared-types/src/index.ts"] },
];

const NON_DEAD_SUFFIXES = [
  "-cli.ts",
  "-probe.ts",
  "/probe.ts",
  "-fixture.ts",
  "-gate.ts",
  ".manifest.ts",
  "test-support.ts",
  "test-project-teardown.ts",
  "quality-source-bootstrap.ts",
];

function walkFiles(relDir, predicate) {
  const absDir = path.join(ROOT, relDir);
  if (!existsSync(absDir)) return [];
  const results = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const rel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(rel, predicate));
    } else if (!predicate || predicate(rel)) {
      results.push(rel);
    }
  }
  return results;
}

function readText(rel) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

function lineCount(rel) {
  const buf = readFileSync(path.join(ROOT, rel));
  let count = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) count++;
  return count + (buf.length > 0 && buf[buf.length - 1] !== 10 ? 1 : 0);
}

function resolveTsImport(fromFile, spec, knownFiles) {
  if (!spec.startsWith(".")) return null;
  let base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  for (const ext of [".js", ".mjs", ".cjs", ".ts", ".tsx"]) {
    if (base.endsWith(ext)) {
      base = base.slice(0, -ext.length);
      break;
    }
  }
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const candidate = base + ext;
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function scanUnreachableSource() {
  const findings = [];
  for (const spec of ENTRY_SPECS) {
    const allTs = walkFiles(spec.root, (f) => (f.endsWith(".ts") || f.endsWith(".tsx")) && !f.endsWith(".d.ts"));
    const srcFiles = allTs.filter((f) => !f.includes(".test.") && !f.includes(".spec.") && !f.includes(".fixture."));
    const testFiles = allTs.filter((f) => f.includes(".test.") || f.includes(".spec.") || f.includes(".fixture."));
    const known = new Set(srcFiles);

    const adj = new Map();
    for (const file of srcFiles) {
      const edges = new Set();
      const text = readText(file);
      for (const match of text.matchAll(IMPORT_RE)) {
        const resolved = resolveTsImport(file, match[1], known);
        if (resolved) edges.add(resolved);
      }
      adj.set(file, edges);
    }

    const reachable = new Set();
    const queue = [];
    const cliRoots = srcFiles.filter((f) => f.endsWith("-cli.ts") || f.endsWith("-probe.ts") || f.endsWith("/probe.ts"));
    for (const entry of [...spec.entries, ...cliRoots]) {
      if (known.has(entry) && !reachable.has(entry)) {
        reachable.add(entry);
        queue.push(entry);
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const next of adj.get(cur) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }

    const importedByTests = new Set();
    for (const tf of testFiles) {
      for (const match of readText(tf).matchAll(IMPORT_RE)) {
        const resolved = resolveTsImport(tf, match[1], known);
        if (resolved) importedByTests.add(resolved);
      }
    }

    for (const file of srcFiles) {
      if (reachable.has(file)) continue;
      if (NON_DEAD_SUFFIXES.some((suffix) => file.endsWith(suffix))) continue;
      findings.push({
        path: file,
        lines: lineCount(file),
        importedByTests: importedByTests.has(file),
      });
    }
  }
  return findings.sort((a, b) => b.lines - a.lines);
}

function scanHarnessAndScripts() {
  const refFiles = [
    "package.json",
    ...walkFiles(".github", (f) => f.endsWith(".yml") || f.endsWith(".yaml")),
    ...walkFiles("apps", (f) => /\.(ts|tsx|js|mjs|json)$/.test(f)),
    ...walkFiles("packages", (f) => /\.(ts|tsx|js|mjs|json)$/.test(f)),
    ...walkFiles("deploy", (f) => /\.(mjs|js|ts|sh|ps1|py|yml|yaml|json)$/.test(f) || path.basename(f).startsWith("Dockerfile")),
  ];
  const extCorpus = refFiles.map((f) => [f, readText(f)]);

  const harnessFiles = walkFiles(
    "agent-harness",
    (f) => /\.(ts|mjs|js|py|sh)$/.test(f) && !f.endsWith("audit-dead-code.mjs"),
  );
  const harnessCorpus = harnessFiles.map((f) => [f, readText(f)]);

  const unreferencedHarness = [];
  for (const file of harnessFiles) {
    const base = path.posix.basename(file);
    const stemJs = base.endsWith(".ts") ? `${base.slice(0, -3)}.js` : base;
    const matchText = (text) => text.includes(base) || (stemJs !== base && text.includes(stemJs));
    const hasExt = extCorpus.some(([, text]) => matchText(text));
    const hasPeer = harnessCorpus.some(([other, text]) => other !== file && matchText(text));
    if (!hasExt && !hasPeer) {
      unreferencedHarness.push({ path: file, lines: lineCount(file) });
    }
  }

  const pkg = JSON.parse(readText("package.json"));
  const wfAndHarnessText = [
    ...walkFiles(".github", (f) => f.endsWith(".yml") || f.endsWith(".yaml")).map(readText),
    ...harnessCorpus.map(([, t]) => t),
  ].join("\n");

  const unwiredCiScripts = [];
  for (const name of Object.keys(pkg.scripts ?? {})) {
    if (name.startsWith("ci:") && !wfAndHarnessText.includes(name)) {
      unwiredCiScripts.push(name);
    }
  }

  return {
    unreferencedHarness: unreferencedHarness.sort((a, b) => b.lines - a.lines),
    unwiredCiScripts: unwiredCiScripts.sort(),
  };
}

function scanLegacyArtifacts() {
  const pocFiles = [
    ...walkFiles("apps", (f) => f.includes(".poc.")),
    ...walkFiles("packages", (f) => f.includes(".poc.")),
    ...walkFiles("agent-harness", (f) => f.includes(".poc.")),
  ];
  const docBinaries = walkFiles("docs", (f) => /\.(pptx|ppt|pdf|zip|tar|gz)$/i.test(f)).map((f) => ({
    path: f,
    bytes: statSync(path.join(ROOT, f)).size,
  }));
  return { pocFiles: pocFiles.sort(), docBinaries };
}

const report = {
  unreachableSource: scanUnreachableSource(),
  ...scanHarnessAndScripts(),
  ...scanLegacyArtifacts(),
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("=== 1. 非生产可达源码（已排除 CLI / probe / fixture / gate / manifest）===");
  if (report.unreachableSource.length === 0) console.log("  (无)");
  for (const item of report.unreachableSource) {
    const tag = item.importedByTests ? "仅测试导入" : "零导入";
    console.log(`  ${String(item.lines).padStart(5)}L  [${tag}]  ${item.path}`);
  }

  console.log("\n=== 2. 零引用 agent-harness 脚本 ===");
  if (report.unreferencedHarness.length === 0) console.log("  (无)");
  for (const item of report.unreferencedHarness) {
    console.log(`  ${String(item.lines).padStart(5)}L  ${item.path}`);
  }

  console.log("\n=== 3. 未在 .github/workflows 或 agent-harness 引用的 ci:* 脚本 ===");
  console.log(`  共 ${report.unwiredCiScripts.length} 项${report.unwiredCiScripts.length ? ": " + report.unwiredCiScripts.join(", ") : ""}`);

  console.log("\n=== 4. 残留 PoC 文件与 docs 大体积非代码二进制 ===");
  if (report.pocFiles.length === 0 && report.docBinaries.length === 0) console.log("  (无)");
  for (const f of report.pocFiles) console.log(`  [poc] ${f}`);
  for (const b of report.docBinaries) console.log(`  [bin] ${(b.bytes / 1024).toFixed(1)} KB  ${b.path}`);
}

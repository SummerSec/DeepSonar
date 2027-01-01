import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  MANIFEST_RELATIVE,
  MANIFEST_SCHEMA,
  SOURCE_EXTENSIONS,
  classifyPath,
  countLines,
  evaluateGate,
  hardLimitFor,
  hasSourceExtension,
  isExcludedPath,
  loadManifest,
  loadPreviousManifest,
  looksGenerated,
  repoRootFromModuleUrl,
  runRepoGate,
  updateManifestRatchet,
  type FileSizeManifest,
  type GrandfatheredEntry,
} from "./file-size-gate.js";

const ROOT = repoRootFromModuleUrl();
const MANIFEST_PATH = path.join(ROOT, MANIFEST_RELATIVE);

const BASE_LIMITS = {
  logicSoft: 1200,
  logicHard: 2000,
  webComponentSoft: 800,
  contractHard: 6000,
};

function linesOf(n: number): string {
  return `${"x\n".repeat(n)}`;
}

function manifest(partial?: Partial<FileSizeManifest>): FileSizeManifest {
  return {
    schema: MANIFEST_SCHEMA,
    limits: { ...BASE_LIMITS },
    contractPaths: ["database/schema.sql"],
    grandfathered: {},
    ...partial,
  };
}

test("repo file-size gate passes against the committed ratchet manifest", () => {
  const result = runRepoGate(ROOT, MANIFEST_PATH);
  const errors = result.findings.filter((f) => f.kind === "error");
  assert.deepEqual(
    errors,
    [],
    errors.map((e) => `${e.path}: ${e.message}`).join("\n"),
  );
  const manifestDoc = loadManifest(MANIFEST_PATH);
  for (const [rel, entry] of Object.entries(manifestDoc.grandfathered)) {
    assert.ok(rel in result.measured, `missing measurement for ${rel}`);
    assert.ok(result.measured[rel] <= entry.maxLines, `${rel} grew past maxLines`);
  }
});

test("T1: ungrandfathered file over logic hard limit fails", () => {
  const result = evaluateGate({
    manifest: manifest(),
    previous: null,
    files: ["apps/scheduler/src/huge.ts"],
    contentsByPath: { "apps/scheduler/src/huge.ts": linesOf(2100) },
  });
  assert.ok(result.findings.some((f) => f.kind === "error" && f.path === "apps/scheduler/src/huge.ts"));
});

test("T2: grandfathered file growth past maxLines fails", () => {
  const result = evaluateGate({
    manifest: manifest({
      grandfathered: {
        "apps/scheduler/src/core.ts": { class: "logic", maxLines: 100, issue: "#544" },
      },
    }),
    previous: null,
    files: ["apps/scheduler/src/core.ts"],
    contentsByPath: { "apps/scheduler/src/core.ts": linesOf(101) },
  });
  assert.ok(
    result.findings.some(
      (f) => f.kind === "error" && f.path === "apps/scheduler/src/core.ts" && /split the file/.test(f.message),
    ),
  );
});

test("T3: raising grandfathered maxLines vs previous manifest fails", () => {
  const previous = manifest({
    grandfathered: {
      "apps/scheduler/src/core.ts": { class: "logic", maxLines: 100, issue: "#544" },
    },
  });
  const current = manifest({
    grandfathered: {
      "apps/scheduler/src/core.ts": { class: "logic", maxLines: 120, issue: "#544" },
    },
  });
  const result = evaluateGate({
    manifest: current,
    previous,
    files: ["apps/scheduler/src/core.ts"],
    contentsByPath: { "apps/scheduler/src/core.ts": linesOf(100) },
  });
  assert.ok(result.findings.some((f) => f.kind === "error" && /maxLines raised/.test(f.message)));
});

test("T4: logic soft..hard band warns without failing", () => {
  const result = evaluateGate({
    manifest: manifest(),
    previous: null,
    files: ["apps/scheduler/src/mid.ts", "database/schema.sql"],
    contentsByPath: {
      "apps/scheduler/src/mid.ts": linesOf(1500),
      "database/schema.sql": "-- schema\n",
    },
  });
  assert.equal(result.findings.filter((f) => f.kind === "error").length, 0);
  assert.ok(result.findings.some((f) => f.kind === "warn" && f.path === "apps/scheduler/src/mid.ts"));
});

test("T5: --update lowers maxLines on shrink and rejects raises", () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "deepsonar-file-size-"));
  try {
    const rel = "apps/scheduler/src/sample.ts";
    const abs = path.join(temp, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, linesOf(80), "utf8");
    const manifestFile = path.join(temp, "manifest.json");
    writeFileSync(
      manifestFile,
      JSON.stringify(
        manifest({
          grandfathered: {
            [rel]: { class: "logic", maxLines: 100, issue: "#544" },
          },
        }),
        null,
        2,
      ),
      "utf8",
    );

    const lowered = updateManifestRatchet(temp, manifestFile);
    assert.deepEqual(lowered.rejected, []);
    assert.equal(lowered.changed.length, 1);
    const after = JSON.parse(readFileSync(manifestFile, "utf8")) as FileSizeManifest;
    assert.equal(after.grandfathered[rel].maxLines, 80);

    writeFileSync(abs, linesOf(90), "utf8");
    const rejected = updateManifestRatchet(temp, manifestFile);
    assert.ok(rejected.rejected.some((line) => /raising is not allowed/.test(line)));
    assert.equal(rejected.changed.length, 0);
    const unchanged = JSON.parse(readFileSync(manifestFile, "utf8")) as FileSizeManifest;
    assert.equal(unchanged.grandfathered[rel].maxLines, 80);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("T6: contract class without generated marker or contractPaths fails", () => {
  const result = evaluateGate({
    manifest: manifest({
      contractPaths: ["database/schema.sql"],
      grandfathered: {
        "apps/scheduler/src/core.ts": { class: "contract", maxLines: 50, issue: "#544" },
      },
    }),
    previous: null,
    files: ["apps/scheduler/src/core.ts", "database/schema.sql"],
    contentsByPath: {
      "apps/scheduler/src/core.ts": "export const x = 1;\n",
      "database/schema.sql": "-- schema\n",
    },
  });
  assert.ok(
    result.findings.some(
      (f) => f.kind === "error" && f.path === "apps/scheduler/src/core.ts" && /contract class requires/.test(f.message),
    ),
  );
});

test("T7: grandfathered entry missing issue fails", () => {
  const result = evaluateGate({
    manifest: manifest({
      grandfathered: {
        // @ts-expect-error intentional incomplete fixture
        "apps/scheduler/src/core.ts": { class: "logic", maxLines: 10 },
      },
    }),
    previous: null,
    files: ["apps/scheduler/src/core.ts"],
    contentsByPath: { "apps/scheduler/src/core.ts": linesOf(5) },
  });
  assert.ok(result.findings.some((f) => f.kind === "error" && /missing issue/.test(f.message)));
});

test("T8: excluded directories are filtered from path checks", () => {
  assert.equal(isExcludedPath("apps/scheduler/node_modules/pkg/index.js"), true);
  assert.equal(isExcludedPath("apps/web/dist/bundle.js"), true);
  assert.equal(isExcludedPath("packages/runtime-sandbox/build/out.js"), true);
  assert.equal(isExcludedPath("apps/scheduler/src/core.ts"), false);
});

test("helpers: classifyPath, hardLimitFor, countLines, looksGenerated", () => {
  assert.equal(classifyPath("apps/web/src/pages/X.tsx", []), "web");
  assert.equal(classifyPath("apps/web/src/api.ts", ["apps/web/src/api.ts"]), "contract");
  assert.equal(classifyPath("apps/scheduler/src/core.ts", []), "logic");
  assert.equal(hardLimitFor("web", BASE_LIMITS), 800);
  assert.equal(hardLimitFor("logic", BASE_LIMITS), 2000);
  assert.equal(hardLimitFor("contract", BASE_LIMITS), 6000);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines(""), 0);
  assert.equal(looksGenerated("/* DO NOT EDIT */\nexport {}\n"), true);
  assert.equal(looksGenerated("export const ok = true;\n"), false);
  assert.equal(SOURCE_EXTENSIONS.has(".py"), true);
  assert.equal(hasSourceExtension("deploy/opensandbox/mitmproxy/traffic_audit_addon.py"), true);
});

test("T9：所有已纳管扩展名都不得按实测行数新增例外，原有 Python 文件仍受限", () => {
  const previous = manifest({ contractPaths: [] });
  for (const ext of SOURCE_EXTENSIONS) {
    const rel = `core${ext}`;
    const sources = { extensions: SOURCE_EXTENSIONS, paths: new Set([rel]) };
    const current = manifest({
      contractPaths: [],
      grandfathered: { [rel]: { class: "logic", maxLines: 2500, issue: "#544" } },
    });
    const result = evaluateGate({
      manifest: current,
      previous: { ...previous, sources },
      files: [rel],
      contentsByPath: { [rel]: linesOf(2500) },
    });
    assert.ok(result.findings.some((f) => f.kind === "error" && f.path === rel && /grandfathered/.test(f.message)), ext);
  }

  const rel = "core.py";
  const input = { files: [rel], contentsByPath: { [rel]: linesOf(2501) } };
  const fresh = evaluateGate({ ...input, manifest: previous, previous });
  assert.ok(fresh.findings.some((f) => f.kind === "error" && /exceeds hard limit 2000/.test(f.message)));
  const existing = manifest({
    contractPaths: [],
    grandfathered: { [rel]: { class: "logic", maxLines: 2500, issue: "#544" } },
  });
  const grown = evaluateGate({ ...input, manifest: existing, previous: existing });
  assert.ok(grown.findings.some((f) => f.kind === "error" && /split the file/.test(f.message)));
});

function baselineRepo(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "deepsonar-file-size-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const file = path.join(root, MANIFEST_RELATIVE);
  mkdirSync(path.dirname(file), { recursive: true });
  // 模拟 #1794 之前的规则：已有 Python 文件，但扩展名只纳管了 TypeScript。
  writeFileSync(path.join(path.dirname(file), "file-size-gate.ts"), 'const SOURCE_EXTENSIONS = new Set([".ts"]);\n');
  writeFileSync(path.join(root, "old.py"), linesOf(2500));
  writeFileSync(path.join(root, "old.ts"), linesOf(2500));
  const commit = (raw?: string) => {
    if (raw !== undefined) writeFileSync(file, raw);
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "测试基线");
    return git("rev-parse", "HEAD");
  };
  return { root, git, commit };
}

test("T10：首次纳管 Python 只允许基线已有路径按实测行数入表", (t) => {
  const { root, commit } = baselineRepo(t);
  const ref = commit(JSON.stringify(manifest({ contractPaths: [] })));
  const previous = loadPreviousManifest(root, ref);
  assert.ok(previous);
  const check = (rel: string, maxLines: number) => evaluateGate({
    previous,
    manifest: manifest({
      contractPaths: [],
      grandfathered: { [rel]: { class: "logic", maxLines, issue: "#544" } },
    }),
    files: [rel],
    contentsByPath: { [rel]: linesOf(2500) },
  }).findings.filter((f) => f.kind === "error");
  assert.deepEqual(check("old.py", 2500), []);
  assert.match(check("old.py", 2501)[0].message, /exceeds current line count/);
  assert.match(check("old.py", 2499)[0].message, /split the file/);
  for (const rel of ["old.ts", "new.py", "new.ts", "new.txt"]) {
    assert.ok(check(rel, 2500).some((f) => f.path === rel && /grandfathered/.test(f.message)), rel);
  }
});

test("T11：limits 只能保持或降低，已有例外可以收紧或移除", () => {
  const rel = "core.ts";
  const prior = { class: "logic", maxLines: 100, issue: "#544" } satisfies GrandfatheredEntry;
  const previous = manifest({ contractPaths: [], grandfathered: { [rel]: prior } });
  const check = (current: FileSizeManifest) => evaluateGate({
    previous, manifest: current, files: [rel], contentsByPath: { [rel]: linesOf(80) },
  }).findings;
  assert.deepEqual(check(previous), []);
  assert.deepEqual(check(manifest({ contractPaths: [] })), []);
  for (const [key, limit] of Object.entries(BASE_LIMITS)) {
    assert.deepEqual(check({
      ...previous,
      limits: { ...BASE_LIMITS, [key]: limit - 1 },
      grandfathered: { [rel]: { ...prior, maxLines: 80 } },
    }), []);
    const raised = check({ ...previous, limits: { ...BASE_LIMITS, [key]: limit + 1 } });
    assert.ok(raised.some((f) => f.kind === "error" && f.message.includes(key)), key);
  }
});

test("T12：已有契约无需标记，新增 contractPaths 必须有生成标记", () => {
  const rel = "core.ts";
  const previous = manifest();
  const check = (head: string) => evaluateGate({
    previous,
    manifest: manifest({ contractPaths: [...previous.contractPaths, rel] }),
    files: ["database/schema.sql", rel],
    contentsByPath: { "database/schema.sql": "-- schema\n", [rel]: head + linesOf(2500) },
  }).findings;
  for (const head of [
    "export const x = 1;\n",
    "export const generatedCount = 1;\n",
    "// Reads generated data\n",
    "export const x = 1;\n// DO NOT EDIT\n",
  ]) {
    assert.ok(check(head).some((f) => f.kind === "error" && f.path === rel && /contractPaths/.test(f.message)));
  }
  for (const head of ["// @generated\n", "// This file is auto-generated.\n", "/* DO NOT EDIT */\n", "// 自动生成\n"]) {
    assert.deepEqual(check(head), []);
  }
});

test("T13：CI 或指定 ref 时基线缺失、清单损坏均报错，不能改用本地 main", (t) => {
  const { root, git, commit } = baselineRepo(t);
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env };
  delete process.env.CI;
  delete process.env.FILE_SIZE_BASE_REF;
  assert.equal(loadPreviousManifest(root), null);
  const missingFile = commit();
  const malformed = commit("{");
  const incomplete = commit(JSON.stringify({ ...manifest(), limits: { ...BASE_LIMITS, logicHard: undefined } }));
  const valid = commit(JSON.stringify(manifest()));
  assert.ok(loadPreviousManifest(root));
  for (const ref of ["missing", missingFile, malformed, incomplete]) {
    assert.throws(() => loadPreviousManifest(root, ref), /file-size.*manifest/);
  }
  process.env.FILE_SIZE_BASE_REF = "missing";
  assert.throws(() => loadPreviousManifest(root), /missing/);
  delete process.env.FILE_SIZE_BASE_REF;
  process.env.CI = "true";
  assert.throws(() => loadPreviousManifest(root), /origin\/main/);
  for (const ref of [missingFile, malformed, incomplete]) {
    git("update-ref", "refs/remotes/origin/main", ref);
    assert.throws(() => loadPreviousManifest(root), /origin\/main/);
  }
  git("update-ref", "refs/remotes/origin/main", valid);
  assert.ok(loadPreviousManifest(root));
});

/**
 * 仓库静态策略守卫：把原本仅靠 AGENTS.md 文字提醒的机械约束变成 CI 硬门禁。
 *
 * 覆盖四类零依赖契约：
 *   1. database/ 仅允许 database/schema.sql 作为唯一 SQL 基线，且不得声明 Postgres ENUM；
 *   2. .github/workflows/*.yml 不得包含无 merge queue 的死 merge_group 触发器；
 *   3. deploy/Dockerfile* 与 deploy/docker-compose*.yml 不得引用可变 :latest 镜像标签；
 *   4. 仓库跟踪文件不得包含 *.poc.* 残留或 docs/ 下 .pptx/.pdf/.zip 大体积非代码二进制。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walkFiles(relDir) {
  const absDir = path.join(ROOT, relDir);
  if (!existsSync(absDir)) return [];
  const results = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(rel));
    else results.push(rel);
  }
  return results;
}

export function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\n]*/g, "");
}

export function findPostgresEnumStatements(sql) {
  const cleaned = stripSqlComments(sql);
  return [...cleaned.matchAll(/\bCREATE\s+TYPE\b[^;]*\bAS\s+ENUM\b/gi)].map((m) => m[0].replace(/\s+/g, " ").trim());
}

export function findMergeGroupTriggers(yaml) {
  const hits = [];
  for (const [idx, line] of yaml.replace(/\r\n/g, "\n").split("\n").entries()) {
    if (/^\s*#/.test(line)) continue;
    if (/^\s*merge_group\s*:/.test(line)) hits.push(`L${idx + 1}: ${line.trim()}`);
  }
  return hits;
}

export function findMutableLatestRefs(filePath, content) {
  const hits = [];
  const base = path.posix.basename(filePath);
  const isDockerfile = base.startsWith("Dockerfile");
  const isCompose = /^docker-compose.*\.(?:ya?ml)$/.test(base);
  for (const [idx, line] of content.replace(/\r\n/g, "\n").split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const codeOnly = trimmed.replace(/\s+#.*$/, "");
    if (isDockerfile && /^FROM\s+/i.test(codeOnly) && /:latest(?:\s|$)/i.test(codeOnly)) {
      hits.push(`${filePath}:L${idx + 1}: ${codeOnly}`);
    }
    if (isCompose && /^image\s*:/i.test(codeOnly) && /:latest(?:\s|["']|$)/i.test(codeOnly)) {
      hits.push(`${filePath}:L${idx + 1}: ${codeOnly}`);
    }
  }
  return hits;
}

export function findDisallowedTrackedAssets(trackedPaths) {
  const pocFiles = [];
  const docBinaries = [];
  for (const rel of trackedPaths) {
    if (/\.poc\./i.test(rel)) pocFiles.push(rel);
    if (rel.startsWith("docs/") && /\.(?:pptx|pdf|zip)$/i.test(rel)) docBinaries.push(rel);
  }
  return { pocFiles: pocFiles.sort(), docBinaries: docBinaries.sort() };
}

test("数据库仅允许唯一基线 database/schema.sql，且禁止 Postgres ENUM", () => {
  const sqlFiles = walkFiles("database").filter((f) => f.endsWith(".sql")).sort();
  assert.deepEqual(
    sqlFiles,
    ["database/schema.sql"],
    "database/ 下只允许存在唯一基线 database/schema.sql，禁止新增增量 SQL 迁移文件",
  );

  const schemaSql = readFileSync(path.join(ROOT, "database/schema.sql"), "utf8");
  assert.deepEqual(
    findPostgresEnumStatements(schemaSql),
    [],
    "database/schema.sql 不得使用 CREATE TYPE ... AS ENUM，类型字段必须用字符串",
  );

  assert.equal(findPostgresEnumStatements("CREATE TYPE job_state AS ENUM ('pending', 'done');").length, 1);
  assert.equal(findPostgresEnumStatements("-- CREATE TYPE ignored AS ENUM ('a');\n/* CREATE TYPE x AS ENUM ('b'); */").length, 0);
});

test("GitHub Actions 工作流不得声明无 merge queue 的死 merge_group 触发器", () => {
  const workflowFiles = walkFiles(".github/workflows").filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(workflowFiles.length > 0, "必须至少扫描到一个工作流文件");
  const offenders = [];
  for (const file of workflowFiles) {
    const content = readFileSync(path.join(ROOT, file), "utf8");
    for (const hit of findMergeGroupTriggers(content)) offenders.push(`${file}:${hit}`);
  }
  assert.deepEqual(offenders, [], "本仓库无 merge queue，不得添加死 merge_group 配置");

  assert.equal(findMergeGroupTriggers("on:\n  merge_group:\n    types: [checks_requested]\n").length, 1);
  assert.equal(findMergeGroupTriggers("on:\n  # merge_group: 注释不计入\n  pull_request:\n").length, 0);
});

test("生产 Dockerfile 与 docker-compose 不得引用可变 :latest 镜像标签", () => {
  const deployFiles = walkFiles("deploy").filter((f) => {
    const base = path.posix.basename(f);
    return base.startsWith("Dockerfile") || /^docker-compose.*\.(?:ya?ml)$/.test(base);
  }).sort();
  assert.ok(deployFiles.length > 0, "必须至少扫描到一个 deploy Dockerfile/compose 文件");
  const offenders = [];
  for (const file of deployFiles) {
    const content = readFileSync(path.join(ROOT, file), "utf8");
    offenders.push(...findMutableLatestRefs(file, content));
  }
  assert.deepEqual(offenders, [], "Dockerfile/compose 禁止使用可变 :latest 标签");

  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM node:latest AS build\n").length, 1);
  assert.equal(findMutableLatestRefs("deploy/docker-compose.yml", "  app:\n    image: ghcr.io/demo/app:latest\n").length, 1);
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "# FROM node:latest\nFROM node:24-bookworm-slim\n").length, 0);
});

test("仓库跟踪文件不得残留 *.poc.* 或 docs/ 下 .pptx/.pdf/.zip 二进制", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const { pocFiles, docBinaries } = findDisallowedTrackedAssets(tracked);
  assert.deepEqual(pocFiles, [], "禁止合入 *.poc.* 一次性试验文件");
  assert.deepEqual(docBinaries, [], "禁止在 docs/ 下提交 .pptx/.pdf/.zip 非代码大二进制");

  const synthetic = findDisallowedTrackedAssets([
    "apps/scheduler/src/exp.poc.ts",
    "docs/slides/demo.pptx",
    "docs/archive/bundle.zip",
    "docs/UI_DESIGN_SPEC.md",
  ]);
  assert.deepEqual(synthetic.pocFiles, ["apps/scheduler/src/exp.poc.ts"]);
  assert.deepEqual(synthetic.docBinaries, ["docs/archive/bundle.zip", "docs/slides/demo.pptx"]);
});

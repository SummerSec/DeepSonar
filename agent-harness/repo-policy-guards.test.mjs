/**
 * 仓库静态策略守卫：把原本仅靠 AGENTS.md 文字提醒的机械约束变成 CI 硬门禁。
 *
 * 覆盖四类零依赖契约：
 *   1. database/ 仅允许 database/schema.sql 作为唯一 SQL 基线，且不得声明 Postgres ENUM；
 *   2. .github/workflows/*.yml 不得包含无 merge queue 的死 merge_group 触发器；
 *   3. deploy/Dockerfile* 与 deploy/docker-compose*.yml 不得引用可变 :latest 镜像标签（含 FROM 引用的 ARG 默认值与 Compose 变量默认值）；
 *   4. 仓库跟踪文件不得包含 *.poc.* 残留或 docs/ 下 .pptx/.pdf/.zip 大体积非代码二进制（含非 ASCII / 中文文件名）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const LATEST_TAG_RE = /:latest(?:@|\s|$)/i;

function unquote(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** 展开变量表达式中的默认值（${VAR:-default}、${VAR-default} 与已声明 ARG 默认值），忽略 :?/? 报错提示。 */
function expandDefaultImageRef(expr, argDefaults = new Map()) {
  let resolved = unquote(expr);
  for (let pass = 0; pass < 4; pass += 1) {
    const next = resolved
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g, (_match, name, fallback) => {
        if (argDefaults.has(name)) {
          const argVal = argDefaults.get(name);
          if (argVal !== "") return argVal;
        }
        return fallback !== undefined ? fallback : "";
      })
      .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?\?[^}]*\}/g, "")
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, name) => argDefaults.get(name) ?? "");
    if (next === resolved) break;
    resolved = next;
  }
  return resolved.trim();
}

export function findMutableLatestRefs(filePath, content) {
  const hits = [];
  const base = path.posix.basename(filePath);
  const isDockerfile = base.startsWith("Dockerfile");
  const isCompose = /^docker-compose.*\.(?:ya?ml)$/.test(base);
  const argDefaults = new Map();

  for (const [idx, line] of content.replace(/\r\n/g, "\n").split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const codeOnly = trimmed.replace(/\s+#.*$/, "");

    if (isDockerfile) {
      const argMatch = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/i.exec(codeOnly);
      if (argMatch) {
        argDefaults.set(argMatch[1], unquote(argMatch[2]));
        continue;
      }
      if (/^FROM\s+/i.test(codeOnly)) {
        const tokens = codeOnly.replace(/^FROM\s+/i, "").split(/\s+/);
        let refToken = "";
        for (const token of tokens) {
          if (token.startsWith("--")) continue;
          refToken = token;
          break;
        }
        const resolved = expandDefaultImageRef(refToken, argDefaults);
        const inlineFallback = expandDefaultImageRef(refToken, new Map());
        if (LATEST_TAG_RE.test(refToken) || LATEST_TAG_RE.test(resolved) || LATEST_TAG_RE.test(inlineFallback)) {
          hits.push(`${filePath}:L${idx + 1}: ${codeOnly} (resolved: ${resolved || inlineFallback || refToken})`);
        }
      }
    }

    if (isCompose && /^image\s*:/i.test(codeOnly)) {
      const rawValue = codeOnly.replace(/^image\s*:\s*/i, "");
      const resolved = expandDefaultImageRef(rawValue);
      if (LATEST_TAG_RE.test(unquote(rawValue)) || LATEST_TAG_RE.test(resolved)) {
        hits.push(`${filePath}:L${idx + 1}: ${codeOnly} (resolved: ${resolved || rawValue})`);
      }
    }
  }
  return hits;
}

/** 用 -z 按 NUL 读取 Git 跟踪路径，避免默认 core.quotePath=true 对中文或非 ASCII 文件名加引号转义导致漏检。 */
export function listTrackedPaths(repoDir) {
  return execFileSync("git", ["ls-files", "-z"], { cwd: repoDir, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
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

test("生产 Dockerfile 与 docker-compose 不得引用可变 :latest 镜像标签（含变量默认值）", () => {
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

  // 正反例覆盖仓库实际变量写法
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM node:latest AS build\n").length, 1);
  assert.equal(
    findMutableLatestRefs(
      "deploy/Dockerfile.agent",
      "ARG BASE_IMAGE=node:latest\nFROM ${BASE_IMAGE} AS runtime-rootfs\n",
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/Dockerfile.agent",
      "ARG TAG=latest\nFROM --platform=$BUILDPLATFORM node:${TAG} AS build\n",
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/Dockerfile.agent",
      "FROM ${BASE_IMAGE:-node:latest} AS runtime-rootfs\n",
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      "  postgres:\n    image: ${POSTGRES_IMAGE:-postgres:latest}\n",
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      '  app:\n    image: "${APP_REPO:-ghcr.io/demo/app}:${APP_TAG-latest}"\n',
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/Dockerfile.agent",
      "# FROM node:latest\nARG UNUSED_NOTE=foo:latest\nARG BASE_IMAGE=node:24-bookworm-slim@sha256:0000\nFROM ${BASE_IMAGE} AS runtime-rootfs\n",
    ).length,
    0,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      "  postgres:\n    image: ${POSTGRES_IMAGE:-postgres:16-alpine}\n  web:\n    image: ${DEEPSONAR_WEB_IMAGE:?set digest ref, never :latest}\n",
    ).length,
    0,
  );
});

test("仓库跟踪文件不得残留 *.poc.* 或 docs/ 下 .pptx/.pdf/.zip 二进制（含中文路径）", () => {
  const tracked = listTrackedPaths(ROOT);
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

  // 真实临时 Git 索引回归：强制开启 core.quotePath=true 验证中文文件名不被引号转义绕过
  const temp = mkdtempSync(path.join(tmpdir(), "deepsonar-policy-cn-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: temp });
    execFileSync("git", ["config", "core.quotePath", "true"], { cwd: temp });
    mkdirSync(path.join(temp, "docs"), { recursive: true });
    writeFileSync(path.join(temp, "docs/评审示例.pdf"), "%PDF-1.4\n", "utf8");
    writeFileSync(path.join(temp, "docs/说明.md"), "# ok\n", "utf8");
    execFileSync("git", ["add", "docs/评审示例.pdf", "docs/说明.md"], { cwd: temp });
    const tempTracked = listTrackedPaths(temp);
    assert.deepEqual(findDisallowedTrackedAssets(tempTracked).docBinaries, ["docs/评审示例.pdf"]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

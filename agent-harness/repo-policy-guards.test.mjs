/**
 * 仓库静态策略守卫：把原本仅靠 AGENTS.md 文字提醒的机械约束变成 CI 硬门禁。
 *
 * 覆盖四类零依赖契约：
 *   1. database/ 仅允许 database/schema.sql 作为唯一 SQL 基线，且不得声明 Postgres ENUM；
 *   2. .github/workflows/*.yml 不得包含无 merge queue 的死 merge_group 触发器；
 *   3. deploy/Dockerfile* 与 deploy/docker-compose*.yml 不得引用可变 latest 镜像标签（含显式 `:latest`、未带标签/摘要的隐式 latest、变量默认值、引号键与 YAML 流式映射）；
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

/** 剥离未位于引号内的行尾 `# ...` 注释（保留引号内包含 `#` 的字符串）。 */
function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** 展开变量表达式中的默认值（${VAR:-default}、${VAR-default} 与已声明 ARG 默认值），忽略 :?/? 报错提示，并标记是否存在无默认值的未解析变量。 */
function expandDefaultImageRef(expr, argDefaults = new Map()) {
  let resolved = unquote(expr);
  let hasUnresolvedVar = false;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = resolved
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g, (_match, name, fallback) => {
        if (argDefaults.has(name)) {
          const argVal = argDefaults.get(name);
          if (argVal !== "") return argVal;
        }
        if (fallback !== undefined) return fallback;
        hasUnresolvedVar = true;
        return "";
      })
      .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?\?[^}]*\}/g, () => {
        hasUnresolvedVar = true;
        return "";
      })
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, name) => {
        if (argDefaults.has(name)) return argDefaults.get(name);
        hasUnresolvedVar = true;
        return "";
      });
    if (next === resolved) break;
    resolved = next;
  }
  return { resolved: resolved.trim(), hasUnresolvedVar };
}

/**
 * 判断镜像引用是否属于可变 latest（显式 `:latest` 或缺省标签/摘要的隐式 `:latest`）。
 * 显式豁免 `scratch`、Dockerfile 前序已声明构建阶段及 `@sha256:` 不可变摘要引用。
 */
function isMutableLatestImageRef(ref, stages = new Set()) {
  const cleaned = unquote(ref);
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  if (lower === "scratch" || stages.has(lower)) return false;
  if (LATEST_TAG_RE.test(cleaned)) return true;
  if (cleaned.includes("@")) return false;
  const lastSegment = cleaned.slice(cleaned.lastIndexOf("/") + 1);
  if (!lastSegment) return false;
  if (!lastSegment.includes(":")) return true;
  return lastSegment.endsWith(":");
}

/** 跳过 `${...}` 插值花括号，把一行 YAML 流式映射拆分为顶层逗号分段。 */
function splitFlowEntries(text) {
  const entries = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let nestedFlow = 0;
  let nestedSeq = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "$" && text[i + 1] === "{") {
      const close = text.indexOf("}", i + 2);
      if (close !== -1) i = close;
    } else if (ch === "{") nestedFlow += 1;
    else if (ch === "}" && nestedFlow > 0) nestedFlow -= 1;
    else if (ch === "[") nestedSeq += 1;
    else if (ch === "]" && nestedSeq > 0) nestedSeq -= 1;
    else if (ch === "," && nestedFlow === 0 && nestedSeq === 0) {
      entries.push(text.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(text.slice(start));
  return entries;
}

/** 递归扫描流式 YAML 映射 `{ ... }` 中的 `image` 键（含 `"image"` / `'image'`，不误匹配引号值内的文本）。 */
function collectFlowImageEntries(flowBody, lineNo, results) {
  for (const rawEntry of splitFlowEntries(flowBody)) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    let inSingle = false;
    let inDouble = false;
    let colonIdx = -1;
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i];
      if (inSingle) {
        if (ch === "'") {
          if (entry[i + 1] === "'") i += 1;
          else inSingle = false;
        }
        continue;
      }
      if (inDouble) {
        if (ch === "\\") i += 1;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "$" && entry[i + 1] === "{") {
        const close = entry.indexOf("}", i + 2);
        if (close !== -1) i = close;
      } else if (ch === ":") {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx === -1) continue;
    const key = unquote(entry.slice(0, colonIdx)).toLowerCase();
    const val = entry.slice(colonIdx + 1).trim();
    if (!val) continue;
    if (val.startsWith("{") && val.endsWith("}")) {
      collectFlowImageEntries(val.slice(1, -1), lineNo, results);
    } else if (key === "image") {
      results.push({ lineNo, codeOnly: entry, rawValue: val });
    }
  }
}

/** 从 Compose YAML 提取所有 `image` 字段值：覆盖未引号键、引号键与流式映射（单行/多行）。 */
function extractComposeImageEntries(content) {
  const results = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let flowDepth = 0;

  for (const [idx, rawLine] of lines.entries()) {
    const codeOnly = stripInlineComment(rawLine).trim();
    if (!codeOnly) continue;

    const startedInFlow = flowDepth > 0;
    let inSingle = false;
    let inDouble = false;
    const flowSpans = [];
    let spanStart = -1;
    let spanDepth = 0;
    let trimEndIdx = codeOnly.length;
    for (let i = 0; i < codeOnly.length; i += 1) {
      const ch = codeOnly[i];
      if (inSingle) {
        if (ch === "'") {
          if (codeOnly[i + 1] === "'") i += 1;
          else inSingle = false;
        }
        continue;
      }
      if (inDouble) {
        if (ch === "\\") i += 1;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "$" && codeOnly[i + 1] === "{") {
        const close = codeOnly.indexOf("}", i + 2);
        if (close !== -1) i = close;
      } else if (ch === "{") {
        if (spanDepth === 0) spanStart = i;
        spanDepth += 1;
        flowDepth += 1;
      } else if (ch === "}") {
        if (spanDepth > 0) {
          spanDepth -= 1;
          if (spanDepth === 0 && spanStart !== -1) {
            flowSpans.push(codeOnly.slice(spanStart + 1, i));
            spanStart = -1;
          }
        } else if (startedInFlow && trimEndIdx === codeOnly.length) {
          trimEndIdx = i;
        }
        if (flowDepth > 0) flowDepth -= 1;
      }
    }

    if (flowSpans.length > 0) {
      for (const body of flowSpans) collectFlowImageEntries(body, idx + 1, results);
      continue;
    }

    const cleanedLine = startedInFlow
      ? codeOnly.slice(0, trimEndIdx).replace(/,\s*$/, "").trim()
      : codeOnly;
    const keyMatch = /^(?:-\s+)?(?:image|"image"|'image')\s*:\s*(.+)$/i.exec(cleanedLine);
    if (keyMatch) {
      const rawValue = keyMatch[1].trim();
      if (rawValue && !rawValue.startsWith("{") && !rawValue.startsWith("[")) {
        results.push({ lineNo: idx + 1, codeOnly, rawValue });
      }
    }
  }
  return results;
}

export function findMutableLatestRefs(filePath, content) {
  const hits = [];
  const base = path.posix.basename(filePath);
  const isDockerfile = base.startsWith("Dockerfile");
  const isCompose = /^docker-compose.*\.(?:ya?ml)$/.test(base);
  const argDefaults = new Map();
  const stages = new Set();

  if (isDockerfile) {
    for (const [idx, line] of content.replace(/\r\n/g, "\n").split("\n").entries()) {
      const codeOnly = stripInlineComment(line).trim();
      if (!codeOnly) continue;

      const argMatch = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/i.exec(codeOnly);
      if (argMatch) {
        argDefaults.set(argMatch[1], unquote(argMatch[2]));
        continue;
      }
      if (/^FROM\s+/i.test(codeOnly)) {
        const tokens = codeOnly.replace(/^FROM\s+/i, "").split(/\s+/);
        let refToken = "";
        let refIdx = -1;
        for (let i = 0; i < tokens.length; i += 1) {
          if (tokens[i].startsWith("--")) continue;
          refToken = tokens[i];
          refIdx = i;
          break;
        }
        const resolvedMeta = expandDefaultImageRef(refToken, argDefaults);
        const inlineMeta = expandDefaultImageRef(refToken, new Map());
        const explicitLatest =
          LATEST_TAG_RE.test(resolvedMeta.resolved)
          || LATEST_TAG_RE.test(inlineMeta.resolved);
        const implicitLatest =
          (!resolvedMeta.hasUnresolvedVar && isMutableLatestImageRef(resolvedMeta.resolved, stages))
          || (!inlineMeta.hasUnresolvedVar && isMutableLatestImageRef(inlineMeta.resolved, stages));
        if (explicitLatest || implicitLatest) {
          hits.push(`${filePath}:L${idx + 1}: ${codeOnly} (resolved: ${resolvedMeta.resolved || inlineMeta.resolved || refToken})`);
        }
        if (refIdx !== -1 && tokens[refIdx + 1]?.toUpperCase() === "AS" && tokens[refIdx + 2]) {
          stages.add(tokens[refIdx + 2].toLowerCase());
        }
      }
    }
  }

  if (isCompose) {
    for (const { lineNo, codeOnly, rawValue } of extractComposeImageEntries(content)) {
      const resolvedMeta = expandDefaultImageRef(rawValue);
      const explicitLatest = LATEST_TAG_RE.test(resolvedMeta.resolved);
      const implicitLatest = !resolvedMeta.hasUnresolvedVar && isMutableLatestImageRef(resolvedMeta.resolved);
      if (explicitLatest || implicitLatest) {
        hits.push(`${filePath}:L${lineNo}: ${codeOnly} (resolved: ${resolvedMeta.resolved || rawValue})`);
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
  // 隐式 latest（Dockerfile/Compose 缺省标签与摘要）、引号键、流式 YAML 映射，以及 scratch / 已有构建阶段 / digest 豁免
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM alpine\n").length, 1);
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM registry.internal:5000/team/app AS app\n").length, 1);
  assert.equal(
    findMutableLatestRefs("deploy/Dockerfile.demo", "ARG BASE=alpine\nFROM ${BASE} AS runtime\n").length,
    1,
  );
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM ${BASE:-alpine}\n").length, 1);
  assert.equal(
    findMutableLatestRefs(
      "deploy/Dockerfile.demo",
      [
        "FROM scratch",
        "FROM docker.io/opensandbox/egress@sha256:754647d1dd87a177b53e724bfab15ca1d631251489b44283f3296e5423bcb67d AS base-stage",
        "FROM base-stage AS final-stage",
        "FROM --platform=$BUILDPLATFORM BASE-STAGE AS cross-stage",
      ].join("\n"),
    ).length,
    0,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", '  app:\n    "image": alpine:latest\n').length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", "  app:\n    'image': alpine\n").length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", "  app: {image: 'alpine:latest'}\n").length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", '  app: { ports: ["80:80"], "image": "${APP_IMAGE:-alpine}" }\n').length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      [
        "  app: { image: 'postgres:16-alpine', environment: { NOTE: \"image: alpine:latest\" } }",
        "  pinned: { \"image\": \"ghcr.io/demo/app@sha256:0000000000000000000000000000000000000000000000000000000000000000\" }",
      ].join("\n"),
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

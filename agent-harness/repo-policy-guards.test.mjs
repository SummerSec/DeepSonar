/**
 * 仓库静态策略守卫：把原本仅靠 AGENTS.md 文字提醒的机械约束变成 CI 硬门禁。
 *
 * 覆盖五类契约：
 *   1. database/ 仅允许 database/schema.sql 作为唯一 SQL 基线，且不得声明 Postgres ENUM；
 *   2. .github/workflows/*.yml 不得包含无 merge queue 的死 merge_group 触发器；
 *   3. deploy/Dockerfile* 与 deploy/docker-compose*.yml 不得引用可变 latest 镜像标签（Dockerfile 覆盖显式 `:latest`、缺省标签/摘要的隐式 latest 与 ARG/变量默认值；Compose 经现有 `yaml` 解析器仅校验 `services.<name>.image`，支持引号键、流式映射、折叠/块标量与 anchor merge，不误报环境变量或非镜像字段）；
 *   4. 仓库跟踪文件不得包含 *.poc.* 残留或 docs/ 下 .pptx/.pdf/.zip 大体积非代码二进制（含非 ASCII / 中文文件名）；
 *   5. deploy/opensandbox/mitmproxy/requirements-egress-extra.txt 必须精确钉选并锁定 sha256，Dockerfile 强制 `--require-hashes`，且与 THIRD_PARTY_NOTICES.md 1.3 节保持版本一致。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyFreshness,
  parseHashPinnedRequirements,
  parseLatestStableFromPyPiRss,
  runFreshnessCheck,
  verifyRequirementsNoticesParity,
} from "./check-dependency-freshness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { parse: parseYaml } = createRequire(new URL("../apps/scheduler/package.json", import.meta.url))("yaml");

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

/** 合并 Dockerfile 反斜杠续行并保留指令起始行号。 */
function logicalDockerfileLines(content) {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const logical = [];
  let acc = "";
  let startLine = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!acc) {
      if (!trimmed || trimmed.startsWith("#")) continue;
      startLine = i + 1;
    } else if (trimmed.startsWith("#")) {
      continue;
    }
    if (/\\$/.test(trimmed)) {
      acc += `${acc ? " " : ""}${trimmed.slice(0, -1).trimEnd()}`;
    } else {
      acc += `${acc ? " " : ""}${trimmed}`;
      logical.push({ lineNo: startLine, text: acc });
      acc = "";
      startLine = 0;
    }
  }
  if (acc) logical.push({ lineNo: startLine, text: acc });
  return logical;
}

export function findMutableLatestRefs(filePath, content) {
  const hits = [];
  const base = path.posix.basename(filePath);
  const isDockerfile = base.startsWith("Dockerfile");
  const isCompose = /^docker-compose.*\.(?:ya?ml)$/.test(base);

  if (isDockerfile) {
    const argDefaults = new Map();
    const stages = new Set();
    for (const { lineNo, text } of logicalDockerfileLines(content)) {
      const codeOnly = stripInlineComment(text).trim();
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
          hits.push(`${filePath}:L${lineNo}: ${codeOnly} (resolved: ${resolvedMeta.resolved || inlineMeta.resolved || refToken})`);
        }
        if (refIdx !== -1 && tokens[refIdx + 1]?.toUpperCase() === "AS" && tokens[refIdx + 2]) {
          stages.add(tokens[refIdx + 2].toLowerCase());
        }
      }
    }
  }

  if (isCompose) {
    const doc = parseYaml(content, { merge: true });
    const services = doc && typeof doc === "object" && !Array.isArray(doc) ? doc.services : null;
    if (services && typeof services === "object" && !Array.isArray(services)) {
      for (const [serviceName, serviceDef] of Object.entries(services)) {
        if (!serviceDef || typeof serviceDef !== "object" || Array.isArray(serviceDef)) continue;
        if (typeof serviceDef.image !== "string") continue;
        const rawValue = serviceDef.image.trim();
        if (!rawValue) continue;
        const resolvedMeta = expandDefaultImageRef(rawValue);
        const explicitLatest = LATEST_TAG_RE.test(resolvedMeta.resolved);
        const implicitLatest = !resolvedMeta.hasUnresolvedVar && isMutableLatestImageRef(resolvedMeta.resolved);
        if (explicitLatest || implicitLatest) {
          hits.push(`${filePath}:services.${serviceName}.image: ${rawValue} (resolved: ${resolvedMeta.resolved || rawValue})`);
        }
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
      "services:\n  postgres:\n    image: ${POSTGRES_IMAGE:-postgres:latest}\n",
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      'services:\n  app:\n    image: "${APP_REPO:-ghcr.io/demo/app}:${APP_TAG-latest}"\n',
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
      "services:\n  postgres:\n    image: ${POSTGRES_IMAGE:-postgres:16-alpine}\n  web:\n    image: ${DEEPSONAR_WEB_IMAGE:?set digest ref, never :latest}\n",
    ).length,
    0,
  );
  // 隐式 latest（Dockerfile/Compose 缺省标签与摘要）、引号键、流式 YAML 映射、折叠标量与 anchor merge，以及合法环境变量/折叠标量/scratch/构建阶段/digest 放行
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM alpine\n").length, 1);
  assert.equal(findMutableLatestRefs("deploy/Dockerfile.demo", "FROM \\\n  alpine\n").length, 1);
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
    findMutableLatestRefs("deploy/docker-compose.prod.yml", 'services:\n  app:\n    "image": alpine:latest\n').length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", "services:\n  app:\n    'image': alpine\n").length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", "services:\n  app: {image: 'alpine:latest'}\n").length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", 'services:\n  app: { ports: ["80:80"], "image": "${APP_IMAGE:-alpine}" }\n').length,
    1,
  );
  assert.equal(
    findMutableLatestRefs("deploy/docker-compose.prod.yml", "services:\n  app:\n    image: >-\n      alpine:latest\n").length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      "x-base: &base\n  image: alpine:latest\nservices:\n  app:\n    <<: *base\n",
    ).length,
    1,
  );
  assert.equal(
    findMutableLatestRefs(
      "deploy/docker-compose.prod.yml",
      [
        "services:",
        "  worker:",
        "    image: alpine:3.21",
        "    environment:",
        "      image: thumbnail",
        "    labels:",
        "      image: latest",
        "  folded:",
        "    image: >-",
        "      alpine:3.21",
        "  flow: { image: 'postgres:16-alpine', environment: { NOTE: \"image: alpine:latest\", image: thumbnail } }",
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

test("Egress Python 锁文件强制 sha256 哈希、--require-hashes 与 THIRD_PARTY_NOTICES 一致", () => {
  const reqText = readFileSync(path.join(ROOT, "deploy/opensandbox/mitmproxy/requirements-egress-extra.txt"), "utf8");
  const noticesText = readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
  const dockerfileText = readFileSync(path.join(ROOT, "deploy/Dockerfile.opensandbox-egress"), "utf8");
  assert.deepEqual(
    verifyRequirementsNoticesParity(reqText, noticesText, dockerfileText),
    [],
    "requirements-egress-extra.txt、Dockerfile.opensandbox-egress 与 THIRD_PARTY_NOTICES.md 1.3 节必须一致",
  );

  // 负例：缺少哈希、非精确钉选、版本漂移与缺少 --require-hashes 必须被拦截
  const validHash = "a".repeat(64);
  const sampleDockerfile = "RUN pip3 install --require-hashes -r /tmp/requirements-egress-extra.txt\n";
  const sampleNotices = [
    "### 1.3 自定义 OpenSandbox Egress Python 依赖",
    "| Python 包 | 上游仓库 | 钉选版本 | 用途 | 许可证 |",
    "| --- | --- | --- | --- | --- |",
    "| **curl-cffi** | https://example.invalid | `0.17.1` | test | `MIT` |",
    "---",
  ].join("\n");

  const missingHash = verifyRequirementsNoticesParity("curl-cffi==0.17.1\n", sampleNotices, sampleDockerfile);
  assert.ok(missingHash.some((m) => m.includes("缺少 --hash=sha256")), missingHash.join("\n"));

  const rangePin = verifyRequirementsNoticesParity(`curl-cffi>=0.17.1 \\\n  --hash=sha256:${validHash}\n`, sampleNotices, sampleDockerfile);
  assert.ok(rangePin.some((m) => m.includes("必须使用精确 == 版本钉选")), rangePin.join("\n"));

  const wildcardPin = verifyRequirementsNoticesParity(`curl-cffi==0.17.* \\\n  --hash=sha256:${validHash}\n`, sampleNotices, sampleDockerfile);
  assert.ok(wildcardPin.some((m) => m.includes("非严格精确版本")), wildcardPin.join("\n"));

  const drift = verifyRequirementsNoticesParity(`curl-cffi==0.7.4 \\\n  --hash=sha256:${validHash}\n`, sampleNotices, sampleDockerfile);
  assert.ok(drift.some((m) => m.includes("版本漂移")), drift.join("\n"));

  const noRequireHashes = verifyRequirementsNoticesParity(
    `curl-cffi==0.17.1 \\\n  --hash=sha256:${validHash}\n`,
    sampleNotices,
    "RUN pip3 install -r /tmp/requirements-egress-extra.txt\n",
  );
  assert.ok(noRequireHashes.some((m) => m.includes("--require-hashes")), noRequireHashes.join("\n"));

  // pin-reason 注释与版本新鲜度分类回归
  const withReason = parseHashPinnedRequirements(
    `# pin-reason: blocked by upstream ABI\ncurl-cffi==0.17.1 \\\n  --hash=sha256:${validHash}\n`,
  );
  assert.deepEqual(withReason.errors, []);
  assert.equal(withReason.packages[0]?.pinReason, "blocked by upstream ABI");

  assert.equal(classifyFreshness("0.17.1", "0.17.1"), "current");
  assert.equal(classifyFreshness("^4.4.3", "4.6.7"), "behind-minor");
  assert.equal(classifyFreshness("0.7.4", "0.17.1"), "behind-minor");
  assert.equal(classifyFreshness("2024.8.30", "2026.11.20"), "behind-major");
  assert.equal(classifyFreshness("3.12", "3.12"), "current");
  assert.equal(classifyFreshness("24.22.3", "27.0.0-alpha.0"), "prerelease-upstream");
  assert.equal(classifyFreshness("0.2.2-rc.1", "0.3.0"), "prerelease-pinned");
  assert.equal(
    parseLatestStableFromPyPiRss(
      "<rss><channel><item><title>0.17.2b1</title></item><item><title>0.17.1</title></item></channel></rss>",
    ),
    "0.17.1",
  );
});

test("依赖新鲜度 CLI --strict 对缺文件/解析失败/空报告必须失败，且私有或未核实包零外发查询", async () => {
  const script = path.join(ROOT, "agent-harness/check-dependency-freshness.mjs");
  const temp = mkdtempSync(path.join(tmpdir(), "deepsonar-freshness-"));
  try {
    // 1. 缺文件：CLI --strict 必须退出非 0
    const missingRun = spawnSync(process.execPath, [script, "--root", temp, "--pypi-only", "--strict"], { encoding: "utf8" });
    assert.equal(missingRun.status, 1, `missing file must exit 1: ${missingRun.stderr}`);

    // 2. 通配版本与空文件：CLI --strict 均必须退出非 0
    const reqDir = path.join(temp, "deploy/opensandbox/mitmproxy");
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(path.join(reqDir, "requirements-egress-extra.txt"), "# empty\n", "utf8");
    const emptyRun = spawnSync(process.execPath, [script, "--root", temp, "--pypi-only", "--strict"], { encoding: "utf8" });
    assert.equal(emptyRun.status, 1, `empty requirements must exit 1: ${emptyRun.stderr}`);

    writeFileSync(
      path.join(reqDir, "requirements-egress-extra.txt"),
      `curl-cffi==0.17.* \\\n  --hash=sha256:${"a".repeat(64)}\n`,
      "utf8",
    );
    const wildcardRun = spawnSync(process.execPath, [script, "--root", temp, "--pypi-only", "--strict"], { encoding: "utf8" });
    assert.equal(wildcardRun.status, 1, `wildcard pin must exit 1: ${wildcardRun.stderr}`);

    // 3. 合成工作区 + 私有包与未声明子目录：必须仅收敛 pnpm-workspace.yaml 且私有/未核实包零外发
    writeFileSync(path.join(temp, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n", "utf8");
    writeFileSync(path.join(temp, ".npmrc"), "@corp-private:registry=https://npm.internal.invalid/\n", "utf8");
    writeFileSync(
      path.join(temp, "THIRD_PARTY_NOTICES.md"),
      [
        "## 二、核心应用直接依赖",
        "| 包名 | 上游仓库 | 当前版本 | 用途 | 许可证 |",
        "| --- | --- | --- | --- | --- |",
        "| **public-ok** | https://github.com/example/public-ok | `1.2.3` | test | `MIT` |",
        "| **public-mirrored** | https://github.com/example/public-mirrored | `1.0.0` | test | `MIT` |",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(temp, "package.json"),
      JSON.stringify({
        name: "fixture-root",
        private: true,
        devDependencies: { "public-ok": "^1.2.3", "public-mirrored": "1.0.0" },
      }),
      "utf8",
    );
    mkdirSync(path.join(temp, "packages/app"), { recursive: true });
    writeFileSync(
      path.join(temp, "packages/app/package.json"),
      JSON.stringify({
        name: "@fixture/app",
        dependencies: {
          "@corp-private/secret-sdk": "1.0.0",
          "@private-on-npmjs/integrity-only": "1.0.0",
          "@private-on-npmjs/tarball-only": "1.0.0",
          "@ghost/unlisted": "2.0.0",
          "@fixture/internal": "workspace:*",
        },
      }),
      "utf8",
    );
    // 未在 pnpm-workspace.yaml 声明的子目录不得被扫描，也不得发出请求
    mkdirSync(path.join(temp, "unlisted-subdir"), { recursive: true });
    writeFileSync(
      path.join(temp, "unlisted-subdir/package.json"),
      JSON.stringify({ name: "ignored", dependencies: { "@leak/never-query": "1.0.0" } }),
      "utf8",
    );
    writeFileSync(
      path.join(temp, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    devDependencies:",
        "      public-ok:",
        "        specifier: ^1.2.3",
        "        version: 1.2.3",
        "      public-mirrored:",
        "        specifier: 1.0.0",
        "        version: 1.0.0",
        "  packages/app:",
        "    dependencies:",
        "      '@corp-private/secret-sdk':",
        "        specifier: 1.0.0",
        "        version: 1.0.0",
        "      '@private-on-npmjs/integrity-only':",
        "        specifier: 1.0.0",
        "        version: 1.0.0",
        "      '@private-on-npmjs/tarball-only':",
        "        specifier: 1.0.0",
        "        version: 1.0.0",
        "packages:",
        "  'public-ok@1.2.3':",
        "    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==, tarball: https://registry.npmjs.org/public-ok/-/public-ok-1.2.3.tgz}",
        "  'public-mirrored@1.0.0':",
        "    resolution: {integrity: sha512-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD==, tarball: https://mirror.internal.invalid/public-mirrored-1.0.0.tgz}",
        "  '@corp-private/secret-sdk@1.0.0':",
        "    resolution: {integrity: sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==}",
        "  '@private-on-npmjs/integrity-only@1.0.0':",
        "    resolution: {integrity: sha512-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC==}",
        "  '@private-on-npmjs/tarball-only@1.0.0':",
        "    resolution: {integrity: sha512-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE==, tarball: https://registry.npmjs.org/@private-on-npmjs/tarball-only/-/tarball-only-1.0.0.tgz}",
      ].join("\n"),
      "utf8",
    );

    const requestedUrls = [];
    const mockFetch = async (url) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify({ version: "1.2.3" }) };
    };
    const { report, exitCode } = await runFreshnessCheck({
      rootDir: temp,
      npmOnly: true,
      strict: true,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.deepEqual(requestedUrls, ["https://registry.npmjs.org/public-ok/latest"]);
    assert.equal(exitCode, 1, "strict mode must fail when unverified-source packages remain");
    const byName = new Map(report.npm.map((r) => [r.package, r]));
    assert.equal(byName.get("public-ok")?.status, "current");
    assert.equal(byName.get("public-mirrored")?.status, "unverified-source");
    assert.equal(byName.get("public-mirrored")?.skipReason, "non-public-tarball");
    assert.equal(byName.get("@corp-private/secret-sdk")?.status, "unverified-source");
    assert.equal(byName.get("@corp-private/secret-sdk")?.skipReason, "non-public-registry");
    assert.equal(byName.get("@private-on-npmjs/integrity-only")?.status, "unverified-source");
    assert.equal(byName.get("@private-on-npmjs/integrity-only")?.skipReason, "unverified-public-provenance");
    assert.equal(byName.get("@private-on-npmjs/tarball-only")?.status, "unverified-source");
    assert.equal(byName.get("@private-on-npmjs/tarball-only")?.skipReason, "unverified-public-provenance");
    assert.equal(byName.get("@ghost/unlisted")?.status, "unverified-source");
    assert.equal(byName.get("@ghost/unlisted")?.skipReason, "missing-in-lockfile");
    assert.equal(byName.has("@leak/never-query"), false);

    // 4. 环境变量 NPM_CONFIG_REGISTRY 覆盖为非公共 registry 时，即使已登记包也必须零外发
    const envRequestedUrls = [];
    const envCheck = await runFreshnessCheck({
      rootDir: temp,
      npmOnly: true,
      strict: true,
      fetchImpl: async (url) => {
        envRequestedUrls.push(String(url));
        return { ok: true, status: 200, text: async () => JSON.stringify({ version: "1.2.3" }) };
      },
      env: { NPM_CONFIG_REGISTRY: "https://mirror.internal.invalid/" },
    });
    assert.deepEqual(envRequestedUrls, []);
    assert.equal(envCheck.exitCode, 1);
    assert.equal(envCheck.report.npm.find((r) => r.package === "public-ok")?.skipReason, "non-public-registry");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. #1976 audit_logs 统一写入封装、禁止双编码 JSONB SQL 强转与 origin 触发器守卫
// ---------------------------------------------------------------------------
const AUDIT_LOGS_DIRECT_INSERT_RE = /\bINSERT\s+INTO\s+(?:public\.)?audit_logs\b/gi;
const AUDIT_LOGS_DIRECT_INSERT_SELECT_RE = /\bINSERT\s+INTO\s+(?:public\.)?audit_logs\b[^;`]*\bSELECT\b/is;
const AUDIT_LOGS_DIRECT_WRITE_WHITELIST = new Map([
  ["apps/scheduler/src/audit-write.ts", { maxCount: 1, requireSelect: false }],
  ["apps/scheduler/src/domains/job-lifecycle/pty-continuation-consent.ts", { maxCount: 1, requireSelect: true }],
  ["apps/scheduler/src/domains/workspace-snapshots/lifecycle.ts", { maxCount: 1, requireSelect: true }],
  ["apps/scheduler/src/shared-asset-lifecycle.ts", { maxCount: 1, requireSelect: true }],
]);
const DOUBLE_ENCODED_JSONB_SQL_RE = /\$\{[^}]*\bJSON\.stringify\s*\([^}]*\}\s*::\s*(?:text\s*::\s*)?jsonb\b|::\s*text\s*::\s*jsonb\b/g;

export function findUnauthorizedAuditLogInserts(entries) {
  const violations = [];
  for (const { relPath, content } of entries) {
    if (relPath.endsWith(".test.ts") || /-fixture\.ts$/.test(relPath)) continue;
    const matches = [...content.matchAll(AUDIT_LOGS_DIRECT_INSERT_RE)];
    if (matches.length === 0) continue;
    const rule = AUDIT_LOGS_DIRECT_WRITE_WHITELIST.get(relPath);
    if (!rule) {
      violations.push(`${relPath}: unauthorized direct INSERT INTO audit_logs (${matches.length} occurrence(s)); use insertAuditLog() from audit.ts`);
      continue;
    }
    if (matches.length > rule.maxCount) {
      violations.push(`${relPath}: expected at most ${rule.maxCount} direct INSERT INTO audit_logs, found ${matches.length}`);
    }
    if (rule.requireSelect && !AUDIT_LOGS_DIRECT_INSERT_SELECT_RE.test(content)) {
      violations.push(`${relPath}: whitelisted direct INSERT INTO audit_logs must be an atomic INSERT ... SELECT statement`);
    }
  }
  return violations;
}

export function findDoubleEncodedJsonbSql(entries) {
  const violations = [];
  for (const { relPath, content } of entries) {
    if (relPath.endsWith(".test.ts")) continue;
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/\bdb\.unsafe\s*\(/.test(line) || /\bpsql\b/.test(line)) continue;
      if (DOUBLE_ENCODED_JSONB_SQL_RE.test(line)) {
        violations.push(`${relPath}:${i + 1}: forbidden JSON.stringify(...)::jsonb or ::text::jsonb SQL cast`);
      }
      DOUBLE_ENCODED_JSONB_SQL_RE.lastIndex = 0;
    }
  }
  return violations;
}

test("#1976 static guards reject unauthorized audit_logs direct inserts and double-encoded JSONB SQL casts", () => {
  assert.deepEqual(
    findUnauthorizedAuditLogInserts([
      { relPath: "apps/scheduler/src/audit-write.ts", content: "await query`INSERT INTO audit_logs (action) VALUES ('x')`;" },
      { relPath: "apps/scheduler/src/shared-asset-lifecycle.ts", content: "await query`INSERT INTO audit_logs (action) SELECT 'x' FROM jobs`;" },
      { relPath: "apps/scheduler/src/some.test.ts", content: "await db`INSERT INTO audit_logs (action) VALUES ('x')`;" },
      { relPath: "apps/scheduler/src/schema-rebuild-foo-fixture.ts", content: "await db`INSERT INTO audit_logs (action) VALUES ('x')`;" },
    ]),
    [],
  );
  const badDirect = findUnauthorizedAuditLogInserts([
    { relPath: "apps/scheduler/src/domains/foo/bar.ts", content: "await db`INSERT INTO audit_logs (action) VALUES ('x')`;" },
    { relPath: "apps/scheduler/src/shared-asset-lifecycle.ts", content: "await query`INSERT INTO audit_logs (action) VALUES ('x')`;" },
  ]);
  assert.equal(badDirect.length, 2);
  assert.match(badDirect[0], /unauthorized direct INSERT INTO audit_logs/);
  assert.match(badDirect[1], /atomic INSERT \.\.\. SELECT/);

  assert.deepEqual(
    findDoubleEncodedJsonbSql([
      { relPath: "apps/scheduler/src/good.ts", content: "await db`INSERT INTO t (j) VALUES (${db.json(obj)})`;" },
      { relPath: "apps/scheduler/src/ok.test.ts", content: "await db`SELECT ${JSON.stringify(x)}::text::jsonb`;" },
    ]),
    [],
  );
  const badJsonb = findDoubleEncodedJsonbSql([
    { relPath: "apps/scheduler/src/bad1.ts", content: "await db`VALUES (${JSON.stringify(record)}::text::jsonb)`;" },
    { relPath: "apps/scheduler/src/bad2.ts", content: "await db`VALUES (${JSON.stringify(record)}::jsonb)`;" },
  ]);
  assert.equal(badJsonb.length, 2);

  // 全仓实扫
  const schedulerTsFiles = walkFiles("apps/scheduler/src")
    .filter((relPath) => relPath.endsWith(".ts"))
    .map((relPath) => ({ relPath, content: readFileSync(path.join(ROOT, relPath), "utf8") }));
  assert.deepEqual(findUnauthorizedAuditLogInserts(schedulerTsFiles), []);
  assert.deepEqual(findDoubleEncodedJsonbSql(schedulerTsFiles), []);

  // database/schema.sql 必须包含默认 origin 模式的 audit_logs_enforce_json_object 触发器且严禁 ENABLE ALWAYS
  const schemaSql = stripSqlComments(readFileSync(path.join(ROOT, "database/schema.sql"), "utf8"));
  assert.match(schemaSql, /CREATE\s+TRIGGER\s+audit_logs_enforce_json_object\s+BEFORE\s+INSERT\s+ON\s+audit_logs\b/i);
  assert.doesNotMatch(schemaSql, /ENABLE\s+ALWAYS\s+TRIGGER\s+audit_logs_enforce_json_object\b/i);
  assert.doesNotMatch(schemaSql, /CHECK\s*\([^)]*jsonb_typeof\s*\(\s*(?:after_json|before_json)\s*\)/i);
});

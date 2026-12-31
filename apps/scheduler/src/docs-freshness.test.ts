/**
 * 文档保鲜门禁（#696）。
 *
 * 发版前的人工保鲜清单见 `AGENTS.md` 的「发布前的文档保鲜（发版硬门）」；
 * 本套件把其中可机检的部分变成会失败的断言：
 *
 *   1. `AGENTS.md` / `DESIGN.md` / `docs/**` / `skills/**` 里的当前 schema 版本 == `SCHEMA_VERSION`；
 *   2. as-built 文档里引用的 `pnpm <script>` 都存在于根 `package.json`；
 *   3. 文档里的相对链接与图片都有目标文件；
 *   4. 已删机制（按词条独立白名单，含 `image_strategy` / `role_runtime_images` / `language-server.clangd` / `research.hypothesis_loop`）
 *      不得回流到未豁免文档；
 *   5. `docs/architecture/**`（#741）文首标注状态与同步日期，必需视图与 ADR 齐全；
 *   6. 需求定义唯一，追溯矩阵完整，架构文档引用的需求 ID 存在；
 *   7. 开发 Skill 可发现，CLAUDE 保持为 AGENTS 的 Git 符号链接。
 *
 * 机检覆盖不到语义：**「as-built 段落是否与代码相反」仍需人工按清单第 3 项逐条核**，
 * 本套件只验证结构与引用，不能证明规范已由实现满足。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { findBannedCopy } from "../../../agent-harness/doc-copy-guard.mjs";
import { repoRootFromModuleUrl } from "./file-size-gate.js";
import {
  auditRequirements,
  extractMarkdownAnchors,
  findUnattributedDefaultNumbers,
  githubHeadingSlug,
  normalizeDocPath,
  stripMarkdownFences as stripFences,
} from "./docs-architecture-gate.js";

const ROOT = repoRootFromModuleUrl();

test("#741 文档路径规范化保持 Windows 与 POSIX 白名单身份一致", () => {
  assert.equal(normalizeDocPath("docs\\architecture\\README.md"), "docs/architecture/README.md");
  assert.equal(normalizeDocPath("docs/architecture/README.md"), "docs/architecture/README.md");
});

const SPEC_FIXTURE = "### FR-JOB-001 冻结快照\n必须冻结。引用 FR-JOB-001。\n### CON-001 边界\n不得越权。";
const TRACE_FIXTURE = "| FR-JOB-001 | view | — | code | test |\n| CON-001 | view | adr | code | 人工核查 |";

test("#741 需求定义与引用分离，接受重复引用、CRLF 和围栏示例", () => {
  assert.deepEqual(auditRequirements(SPEC_FIXTURE, TRACE_FIXTURE, ["引用 FR-JOB-001 两次 FR-JOB-001"]), []);
  assert.deepEqual(auditRequirements(`${SPEC_FIXTURE}\n\`\`\`md\n### FR-JOB-999 示例\n\`\`\``, TRACE_FIXTURE), []);
  assert.deepEqual(auditRequirements(`${SPEC_FIXTURE}\n~~~~md\n### FR-JOB-999 示例\n~~~\n~~~~`, TRACE_FIXTURE), []);
  assert.deepEqual(auditRequirements(SPEC_FIXTURE.replaceAll("\n", "\r\n"), TRACE_FIXTURE), []);
  assert.equal(stripFences("正文\r\n~~~~md\r\npnpm missing-script\r\n[x](missing.md)\r\n~~~\r\n~~~~\r\n末尾"), "正文\n末尾");
});

test("#741 追溯门禁拒绝重复、遗漏、悬空、无效编号与空验收列", () => {
  assert.match(auditRequirements(`${SPEC_FIXTURE}\n### FR-JOB-001 重复`, TRACE_FIXTURE).join("\n"), /重复定义.*FR-JOB-001/);
  assert.match(auditRequirements(SPEC_FIXTURE, "| CON-001 | view | adr | code | test |").join("\n"), /缺少追溯.*FR-JOB-001/);
  assert.match(auditRequirements(SPEC_FIXTURE, `${TRACE_FIXTURE}\n| FR-JOB-999 | view | — | code | test |`).join("\n"), /未定义.*FR-JOB-999/);
  assert.match(auditRequirements(SPEC_FIXTURE, `${TRACE_FIXTURE}\n| CON-001 | view | adr | code | test |`).join("\n"), /重复追溯.*CON-001/);
  assert.match(auditRequirements(SPEC_FIXTURE, TRACE_FIXTURE, ["引用 NFR-SEC-999"]).join("\n"), /未定义.*NFR-SEC-999/);
  assert.match(auditRequirements("### FR-JOB-1 错误", "").join("\n"), /无效定义/);
  assert.match(auditRequirements(SPEC_FIXTURE, TRACE_FIXTURE.replace("| test |", "|  |")).join("\n"), /空字段.*FR-JOB-001/);
  assert.match(auditRequirements("", "").join("\n"), /没有需求定义/);
  assert.match(auditRequirements(SPEC_FIXTURE, TRACE_FIXTURE, [], ["FR-JOB-001"]).join("\n"), /已废弃 ID/);
  const tombstone = SPEC_FIXTURE.replace("必须冻结。", "**实现状态**：已废弃；由 CON-001 取代。");
  assert.deepEqual(auditRequirements(tombstone, TRACE_FIXTURE, [], ["FR-JOB-001"]), []);
});

/** 历史快照 / 素材文档：正文保留当时的命令与版本，不参与命令与链接门禁。 */
const HISTORICAL_DOCS = new Set([
  "docs/PROJECT_REVIEW_2026-08.md",
  "docs/RELEASE_READINESS_POST_v0.4.4.md",
]);

interface DeadTokenRule {
  readonly token: string;
  readonly allowedDocs: ReadonlySet<string>;
}

const LEGACY_IMAGE_STRATEGY_EXPLANATION_DOCS: ReadonlySet<string> = new Set([
  "DESIGN.md",
]);

const NO_ALLOWED_DOCS: ReadonlySet<string> = new Set();

/**
 * 已删机制字面量按词条各自绑定允许解释的文档集合，避免旧词条的历史解释文档豁免新删机制。
 * 其它文件命中即失败——确需在某篇文档解释「已移除」时，仅把该文件加进对应词条的 allowedDocs，并在 PR 中说明原因。
 */
const DEAD_TOKEN_RULES: readonly DeadTokenRule[] = [
  { token: "project_managed", allowedDocs: NO_ALLOWED_DOCS },
  { token: "image_strategy", allowedDocs: LEGACY_IMAGE_STRATEGY_EXPLANATION_DOCS },
  { token: "role_runtime_images", allowedDocs: LEGACY_IMAGE_STRATEGY_EXPLANATION_DOCS },
  { token: "项目镜像策略", allowedDocs: NO_ALLOWED_DOCS },
  { token: "language-server.clangd", allowedDocs: NO_ALLOWED_DOCS },
  { token: "research.hypothesis_loop", allowedDocs: NO_ALLOWED_DOCS },
];

function findDeadTokenOffenders(
  documents: readonly { readonly file: string; readonly body: string }[],
  rules: readonly DeadTokenRule[] = DEAD_TOKEN_RULES,
): string[] {
  const offenders: string[] = [];
  for (const { file, body } of documents) {
    const plain = stripFences(body);
    for (const rule of rules) {
      if (!plain.includes(rule.token)) continue;
      if (rule.allowedDocs.has(file)) continue;
      offenders.push(`${file}: ${rule.token}`);
    }
  }
  return [...new Set(offenders)].sort();
}

/** `pnpm` 后面不是脚本名的常见写法。 */
const NON_SCRIPT_TOKENS = new Set(["install", "exec", "dlx", "add", "run", "workspace"]);

function relativeFiles(dir: string, extensions: string[]): string[] {
  const absolute = path.join(ROOT, dir);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = normalizeDocPath(path.join(dir, entry.name));
    if (entry.isDirectory()) return relativeFiles(relative, extensions);
    return extensions.some((extension) => entry.name.endsWith(extension)) ? [relative] : [];
  });
}

function docFiles(): string[] {
  return [
    "AGENTS.md",
    "DESIGN.md",
    "README.md",
    ...relativeFiles("docs", [".md"]),
    ...relativeFiles("skills", [".md"]),
    ...relativeFiles(".agents/skills", [".md"]),
  ].filter((file) => existsSync(path.join(ROOT, file)));
}

function read(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8");
}


/** 只识别当前状态断言；历史迁移、产品/工具版本不属于数据库主线编号。 */
function currentSchemaVersions(markdown: string): string[] {
  const subjects = [
    "当前主线",
    "(?:远端\\s*)?origin/main\\s*(?:当前|最新)\\s*(?:schema\\s*)?(?:版本|基线)",
    "(?:当前|最新)\\s*(?:数据库\\s*)?(?:schema|SCHEMA_VERSION)\\s*(?:(?:版本|基线)\\s*)?",
    "(?:数据库\\s*)?schema\\s*(?:当前|最新)\\s*(?:(?:版本|基线)\\s*)?",
    "schema\\s*(?:版本|基线)\\s*(?:当前|最新)",
  ];
  // 整数编号必须完整匹配，不能把 v0.6.16、v24-beta 或 v24foo 截成 schema 编号。
  const declaration = new RegExp(`(?:${subjects.join("|")})\\s*(?:为|是|[:：=])?\\s*v?(\\d+)(?![\\dA-Za-z_+-]|\\.\\d)`, "gi");
  const versions: string[] = [];
  const body = stripFences(markdown).replace(/[`*]/g, "");
  for (const match of body.matchAll(declaration)) {
    const prefix = body.slice(0, match.index).split(/[。；;\n]/).at(-1)!;
    // 限定语必须紧邻声明之前；文首同步日期、声明后的核对日期/历史说明不能豁免当前断言。
    if (/(?:历史(?:记录|版本|快照|迁移)?|迁移记录|当时|(?:引用)?示例|引用原文)\s*[:：]?\s*[「“"']?\s*$/.test(prefix)) continue;
    if (/\b\d{4}-\d{2}-\d{2}\b(?:\s*(?:核对|记录|时))?\s*[)）]?\s*[:：，,]?\s*$/.test(prefix)) continue;
    versions.push(match[1]!);
  }
  return versions;
}

test("#996 旧 origin/main 最新基线断言不能因未同步 checkout 的附注漏检", () => {
  for (const checkout of ["工作树", "checkout", "工作树/checkout"]) {
    const old = `远端 origin/main 最新基线为 v24，当前未同步${checkout}仍可能是 v23`;
    assert.deepEqual(currentSchemaVersions(old), ["24"], old);
    assert.deepEqual(currentSchemaVersions(`| schema 版本 | 以运行中 \`/schema\` 为准；${old.replace("origin/main", "\`origin/main\`")} |`), ["24"]);
    // 与仓库门禁相同的比较：已有正确声明也不能掩盖另一处旧断言。
    assert.deepEqual(currentSchemaVersions(`当前主线 v68\n${old}`).filter((version) => version !== "68"), ["24"]);
  }
});

test("#996 当前 schema 声明保留旧句式并覆盖版本、基线与内联格式", () => {
  for (const statement of [
    "当前主线 v24", "当前主线\nv24", "当前 schema v24", "当前数据库 schema 版本为 24",
    "最新 schema 基线：v24", "schema 当前版本是 v24", "schema 版本当前为 24",
    "当前 SCHEMA_VERSION = 24", "> **当前主线** `v24`", "远端 `origin/main` 最新基线为 **v24**",
    "当前主线 v24（2026-11-07 核对；历史 v23 只作参考）",
    "同步日期：2026-11-07\n当前主线 v24", "历史 schema v23，当前主线 v24",
    "引用示例：当前主线 v23；当前 schema v24", "历史记录：当前主线 v23，当前 schema v24",
  ]) assert.deepEqual(currentSchemaVersions(statement), ["24"], statement);
  assert.deepEqual(currentSchemaVersions("当前主线 v68\r\n当前 schema v24"), ["68", "24"]);
});

test("#996 历史版本、日期记录、引用示例与产品工具版本无需追平 schema", () => {
  for (const statement of [
    "历史记录：当前主线 v24", "当时当前 schema 为 v24", "迁移记录：当前主线 v24",
    "2026-10-01：当前主线 v24", "截至 2026-10-01，远端 origin/main 最新基线为 v24",
    "2026-10-01 核对：当前 schema 版本为 v24", "引用原文：“当前主线 v24”",
    "引用示例：「当前主线 v24」", "示例：`当前 schema v24`",
    "```md\n当前主线 v24\n```", "~~~~md\r\n远端 origin/main 最新基线为 v24\r\n~~~~",
    "schema 基线由 v65 推进到 v66；已验收历史 schema67；v62/v63/v64 用于备份恢复",
    "**项目知识（2026-10-20，#752）**：schema v61；Job 冻结目录保持历史真相",
    "当前产品版本 v0.6.16；当前主线 v0.6.16；origin/main 最新基线为 v0.6.16",
    "当前 REA v24；当前 Ghidra v12；当前 JDK v21；最新 schema v24-beta；当前 schema v24foo",
  ]) {
    assert.deepEqual(currentSchemaVersions(statement), [], statement);
    assert.deepEqual(currentSchemaVersions(`${statement}\n当前主线 v68`), ["68"], statement);
  }
});

test("#696 文档声明的 schema 主线版本与 SCHEMA_VERSION 一致", () => {
  const source = read("apps/scheduler/src/schema-version.ts");
  const version = /SCHEMA_VERSION\s*=\s*(\d+)/.exec(source)?.[1];
  assert.ok(version, "apps/scheduler/src/schema-version.ts 必须导出数字 SCHEMA_VERSION");

  const declared = new Map<string, Set<string>>();
  // skills/** 也纳入：技能文档里写错主线版本同样会误导操作者。
  for (const file of ["AGENTS.md", "DESIGN.md", ...relativeFiles("docs", [".md"]), ...relativeFiles("skills", [".md"])]) {
    for (const declaredVersion of currentSchemaVersions(read(file))) {
      const seen = declared.get(declaredVersion) ?? new Set<string>();
      seen.add(file);
      declared.set(declaredVersion, seen);
    }
  }

  assert.ok(declared.has(version), `没有任何文档声明当前 schema v${version}（找到了 ${[...declared.keys()].join(", ") || "无"}）`);
  const stale = [...declared.entries()].filter(([declaredVersion]) => declaredVersion !== version);
  assert.deepEqual(
    stale.map(([declaredVersion, files]) => `v${declaredVersion} → ${[...files].join(", ")}`),
    [],
    `文档里的 schema 主线版本与 SCHEMA_VERSION = ${version} 不一致，请按 AGENTS.md「发布前的文档保鲜」第 1 项回写`,
  );

  const packageVersion = JSON.parse(read("package.json")).version as string;
  const changelog = read("CHANGELOG.md");
  assert.ok(
    changelog.includes(packageVersion),
    `CHANGELOG.md 里找不到 package.json 的版本 ${packageVersion}（发布前必须写清本版条目）`,
  );
});

test("#696 文档引用的 pnpm 脚本都存在于 package.json", () => {
  const scripts = new Set(Object.keys(JSON.parse(read("package.json")).scripts ?? {}));
  const missing: string[] = [];
  for (const file of docFiles()) {
    if (HISTORICAL_DOCS.has(file)) continue;
    for (const match of stripFences(read(file)).matchAll(/\bpnpm ([A-Za-z0-9:_-]+)/g)) {
      const token = match[1]!;
      if (token.startsWith("-") || NON_SCRIPT_TOKENS.has(token)) continue;
      if (!scripts.has(token)) missing.push(`${file}: pnpm ${token}`);
    }
  }
  assert.deepEqual(
    [...new Set(missing)].sort(),
    [],
    "文档引用了不存在的 pnpm 脚本（历史快照文档请加入本文件的 HISTORICAL_DOCS）",
  );
});

function markdownLinkTargets(body: string): string[] {
  return [...body.matchAll(/!?\[[^\]]*\]\((?:<([^>\r\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g)]
    .map((match) => match[1] ?? match[2]!);
}

test("#696 角括号链接保留空格与锚点并仍纳入目标校验", () => {
  assert.deepEqual(markdownLinkTargets([
    "[plain](docs/guide.md#part)", "[wrapped](<docs/guide.md#part>)",
    "![space](<docs/path with spaces/image.png>)", '[title](<docs/guide.md> "guide")',
    "[broken](<docs/missing-target.md>)", "[external](<https://example.invalid/docs>)",
  ].join("\n")), [
    "docs/guide.md#part", "docs/guide.md#part", "docs/path with spaces/image.png",
    "docs/guide.md", "docs/missing-target.md", "https://example.invalid/docs",
  ]);
});

test("#696 文档里的相对链接都有目标文件且章节锚点有效", () => {
  const brokenFiles: string[] = [];
  const brokenAnchors: string[] = [];
  const anchorCache = new Map<string, Set<string>>();
  const anchorsFor = (rel: string): Set<string> => {
    let anchors = anchorCache.get(rel);
    if (!anchors) {
      anchors = extractMarkdownAnchors(read(rel));
      anchorCache.set(rel, anchors);
    }
    return anchors;
  };
  for (const file of docFiles()) {
    if (HISTORICAL_DOCS.has(file)) continue;
    const body = stripFences(read(file));
    for (const link of markdownLinkTargets(body)) {
      if (/^(https?:|mailto:|tel:)/.test(link)) continue;
      const hashIndex = link.indexOf("#");
      const target = hashIndex >= 0 ? link.slice(0, hashIndex) : link;
      const rawFragment = hashIndex >= 0 ? link.slice(hashIndex + 1) : "";
      const resolved = target
        ? normalizeDocPath(path.normalize(path.join(path.dirname(file), target)))
        : file;
      if (!existsSync(path.join(ROOT, resolved))) {
        brokenFiles.push(`${file} -> ${target}`);
        continue;
      }
      if (!rawFragment || !resolved.endsWith(".md")) continue;
      let fragment: string;
      try {
        fragment = decodeURIComponent(rawFragment);
      } catch {
        fragment = rawFragment;
      }
      const anchors = anchorsFor(resolved);
      if (!anchors.has(fragment) && !anchors.has(fragment.toLowerCase())) {
        brokenAnchors.push(`${file} -> ${link}`);
      }
    }
  }
  assert.deepEqual(
    [...new Set(brokenFiles)].sort(),
    [],
    "文档里的相对链接指向不存在的文件（请修正路径或去掉链接）",
  );
  assert.deepEqual(
    [...new Set(brokenAnchors)].sort(),
    [],
    "文档里的相对链接指向不存在的章节锚点（请按目标标题修正片段标识）",
  );
});

test("GitHub 标题锚点与无归属默认数字规则单测覆盖正反例", () => {
  assert.equal(githubHeadingSlug("Issue / PR 的人类介入标记"), "issue--pr-的人类介入标记");
  assert.equal(githubHeadingSlug("Pi 单次模型失败与内部重试边界（#1072 / #1545）"), "pi-单次模型失败与内部重试边界1072--1545");
  assert.equal(githubHeadingSlug("FR-CTRL-003 `observed_shape` 脱敏"), "fr-ctrl-003-observed_shape-脱敏");
  assert.equal(githubHeadingSlug("FR-CTRL-003 observed_shape 脱敏"), "fr-ctrl-003-observed_shape-脱敏");
  assert.equal(githubHeadingSlug("_强调_ 与 **粗体** `foo_bar`"), "强调-与-粗体-foo_bar");

  const anchors = extractMarkdownAnchors([
    "# 总览",
    "## Foo",
    "## Foo",
    "## Foo-1",
    '<a id="custom-anchor"></a>',
    "```md",
    "## 围栏里的标题",
    "```",
  ].join("\n"));
  assert.ok(anchors.has("总览"));
  assert.ok(anchors.has("foo"));
  assert.ok(anchors.has("foo-1"));
  assert.ok(anchors.has("foo-1-1"));
  assert.ok(anchors.has("custom-anchor"));
  assert.ok(!anchors.has("围栏里的标题"));

  const collisionAnchors = extractMarkdownAnchors(["## Foo-1", "## Foo", "## Foo"].join("\n"));
  assert.deepEqual([...collisionAnchors].sort(), ["foo", "foo-1", "foo-2"]);

  assert.deepEqual(findUnattributedDefaultNumbers([
    "当前默认 5 次（核对 2026-12-15）",
    "本 PR 基线默认 30（main `44f06c02`）",
    "当前默认次数见 [config.ts](apps/scheduler/src/config.ts)",
    "上限详见 [USAGE_LIMITS.md](docs/USAGE_LIMITS.md)",
    "禁止写「本 PR 基线默认 30」「当前默认 5」这类无归属写法",
    "反例：「当前默认 5 次」",
    "反例：「当前默认 5 次；这句故意不标基线」",
    "反例：「当前默认 5 次。另一句同样不标基线」",
    "```md",
    "当前默认 9",
    "```",
  ].join("\n")), []);
  assert.deepEqual(findUnattributedDefaultNumbers([
    "本 PR 基线默认 30 秒",
    "当前默认 5 次",
    "当前默认 `5` 次",
    "当前默认 **5** 次",
    "本 PR 基线默认 `30` 秒",
    "当前默认 5 次，见 `apps/not-a-real-path/config.ts`",
    "当前默认 6 次（见 [config.ts](apps/scheduler/src/config.ts)）",
    "当前默认 7 次（见 [外部说明](https://example.invalid/config.ts)）",
    "当前默认 8 次（见 [目录](docs/README.md)）",
    "当前默认 5 次（核对 2026-12-15）；另一项当前默认 10 次",
    "文案示例「当前默认次数」仅供参考；服务当前默认 5 次。",
    "文案示例「当前默认 5 次」，实际服务当前默认 11 次",
    "禁止写「当前默认 5 次」；服务当前默认 12 次",
    "禁止写未验证结论，服务当前默认 13 次",
    "配置说明称「当前默认 14 次」",
    "反例：「当前默认 5 次；这句故意不标基线」，服务当前默认 15 次",
    "反例：「2026-12-15 当前默认 5 次；未标基线」，服务当前默认 16 次",
    "反例：「当前默认 5 次。另一句」；服务当前默认 17 次",
  ].join("\n")), [
    "本 PR 基线默认 30",
    "当前默认 5",
    "当前默认 5",
    "当前默认 5",
    "本 PR 基线默认 30",
    "当前默认 5",
    "当前默认 6",
    "当前默认 7",
    "当前默认 8",
    "当前默认 10",
    "当前默认 5",
    "当前默认 11",
    "当前默认 12",
    "当前默认 13",
    "当前默认 14",
    "当前默认 15",
    "当前默认 16",
    "当前默认 17",
  ]);
});

test("文档不得写缺少核对基线的「本 PR 基线默认 N / 当前默认 N」", () => {
  const offenders: string[] = [];
  for (const file of docFiles()) {
    if (HISTORICAL_DOCS.has(file)) continue;
    for (const hit of findUnattributedDefaultNumbers(read(file))) {
      offenders.push(`${file}: ${hit}`);
    }
  }
  assert.deepEqual(
    [...new Set(offenders)].sort(),
    [],
    "写出具体可变默认数字时同句必须注明核对基线（YYYY-MM-DD 或 main <sha>），不复制数字时才可仅链接代码或权威文档（见 docs/architecture/11-engineering-specs.md §5）",
  );
});

test("#2065/#2070 已删机制按词条独立白名单守卫，历史解释文档不得豁免新删词条", () => {
  assert.deepEqual(
    findDeadTokenOffenders([
      { file: "DESIGN.md", body: "自由组合（已移除 `image_strategy` / `role_runtime_images`）。" },
      { file: "docs/README.md", body: "```md\nlanguage-server.clangd\nresearch.hypothesis_loop\n```" },
    ]),
    [],
  );

  assert.deepEqual(
    findDeadTokenOffenders([
      { file: "DESIGN.md", body: "误回流 `language-server.clangd` 与 `research.hypothesis_loop`。" },
      { file: "docs/README.md", body: "误回流 `language-server.clangd`" },
      { file: "docs/ONE_CLICK_DEPLOYMENT.md", body: "误回流 `research.hypothesis_loop`" },
      { file: "docs/RUNTIME_ROLE_IMAGE_MATRIX.md", body: "误回流 `image_strategy` 与 `project_managed`" },
    ]),
    [
      "DESIGN.md: language-server.clangd",
      "DESIGN.md: research.hypothesis_loop",
      "docs/ONE_CLICK_DEPLOYMENT.md: research.hypothesis_loop",
      "docs/README.md: language-server.clangd",
      "docs/RUNTIME_ROLE_IMAGE_MATRIX.md: image_strategy",
      "docs/RUNTIME_ROLE_IMAGE_MATRIX.md: project_managed",
    ],
  );
});

test("#696 已删机制只出现在解释性文档里", () => {
  const offenders = findDeadTokenOffenders(
    docFiles().map((file) => ({ file, body: read(file) })),
  );
  assert.deepEqual(
    offenders,
    [],
    "已删机制出现在未声明的文档里；确需解释该机制时仅把文件加进对应词条的 DEAD_TOKEN_RULES.allowedDocs，否则请改写为当前 as-built 说法",
  );
});

/** #741：系统架构设计目录的文首必须在前若干行内声明状态与同步日期。 */
const ARCHITECTURE_DIR = "docs/architecture";
const ARCHITECTURE_HEADER_LINES = 12;
/** 已发布 ID 的废弃登记：保留 tombstone，禁止重新变成活跃需求。 */
const DEPRECATED_REQUIREMENT_IDS: readonly string[] = [];
const ARCHITECTURE_VIEWS = [
  "01-system-specification", "02-context-and-scope", "03-constraints-and-principles",
  "04-quality-attributes", "05-building-blocks", "06-runtime-view", "07-deployment-view",
  "08-data-architecture", "09-interface-specs", "10-security-and-trust-boundaries",
  "11-engineering-specs", "12-risks-and-tech-debt", "traceability",
];

test("#741 docs/architecture 纳入保鲜扫描且文首标注状态与同步日期", () => {
  const files = relativeFiles(ARCHITECTURE_DIR, [".md"]);
  for (const required of ["README", "adr/README", ...ARCHITECTURE_VIEWS].map((name) => `${ARCHITECTURE_DIR}/${name}.md`)) {
    assert.ok(files.includes(required), `缺少 ${required}`);
  }
  const scanned = new Set(docFiles());
  assert.deepEqual(
    files.filter((file) => !scanned.has(file)),
    [],
    "docs/architecture 下的文档必须被 docFiles() 扫描（相对链接、pnpm 脚本、已删机制门禁）",
  );

  const missingHeader: string[] = [];
  for (const file of files) {
    const head = read(file).split("\n").slice(0, ARCHITECTURE_HEADER_LINES).join("\n");
    if (!/^> 状态：\S/m.test(head)) missingHeader.push(`${file}: 缺少「> 状态：」`);
    if (!/^> 同步日期：\d{4}-\d{2}-\d{2}\s*$/m.test(head)) missingHeader.push(`${file}: 缺少「> 同步日期：YYYY-MM-DD」`);
  }
  assert.deepEqual(missingHeader, [], "docs/architecture 文档文首必须标注状态与同步日期（见 docs/architecture/README.md §3）");

  assert.ok(
    read("docs/README.md").includes("](architecture/README.md)"),
    "docs/README.md 必须在「系统架构设计」分区链接 docs/architecture/README.md",
  );
});

test("#741 系统需求与追溯矩阵覆盖一致，架构引用无悬空 ID", () => {
  const files = relativeFiles(ARCHITECTURE_DIR, [".md"]);
  assert.deepEqual(auditRequirements(
    read(`${ARCHITECTURE_DIR}/01-system-specification.md`),
    read(`${ARCHITECTURE_DIR}/traceability.md`),
    files.map(read),
    DEPRECATED_REQUIREMENT_IDS,
  ), []);
});

test("#741 六条 ADR、开发 Skill 与双入口保持可发现", () => {
  const adrs = ["0001-no-backward-compatibility", "0002-schema-baseline", "0003-api-only-control",
    "0004-fact-and-finding-verification", "0005-event-evidence-stream", "0006-runtime-image-admission"];
  for (const adr of adrs) {
    assert.ok(existsSync(path.join(ROOT, ARCHITECTURE_DIR, "adr", `${adr}.md`)), `缺少 ADR ${adr}`);
    assert.ok(read(`${ARCHITECTURE_DIR}/adr/README.md`).includes(`](${adr}.md)`), `ADR 索引缺少 ${adr}`);
  }
  const skill = ".agents/skills/architecture-doc-sync/SKILL.md";
  assert.ok(docFiles().includes(skill), "开发文档同步 Skill 必须纳入门禁");
  assert.ok(read("AGENTS.md").includes(`](${skill})`), "AGENTS 必须绑定开发 Skill");
  // Git stores this alias as a symlink; core.symlinks=false checks out its target text on Windows.
  assert.match(execFileSync("git", ["ls-files", "-s", "--", "CLAUDE.md"], { cwd: ROOT, encoding: "utf8" }), /^120000 /);
  const alias = path.join(ROOT, "CLAUDE.md");
  assert.equal(lstatSync(alias).isSymbolicLink() ? readlinkSync(alias) : read("CLAUDE.md"), "AGENTS.md");
});

test("#1221 窄文档面也守卫对外文案（文档快车道会跑，不依赖重型 Web gate）", () => {
  // 与 Web 的 accent-theme 用例共用同一实现；覆盖所有进入文档快车道的根文档（含 AGENTS.md / README.md / DESIGN.md）与 docs/**/*.md。
  const documents = ["AGENTS.md", "DESIGN.md", "README.md", ...relativeFiles("docs", [".md"])].map((relative) => path.join(ROOT, relative));
  assert.deepEqual(
    findBannedCopy({ files: documents, pattern: /open-kritt/i }).map((file: string) => path.relative(ROOT, file).replaceAll("\\", "/")),
    [],
    "文档里的对外文案不得出现外部主题 id",
  );

  // 合成坏文档（模拟 AGENTS.md / README.md / docs 文档）必须被拦住，证明轻量快车道与原 Web 检查拦住同一类改动。
  const directory = mkdtempSync(path.join(tmpdir(), "docs-copy-guard-"));
  try {
    const badAgents = path.join(directory, "AGENTS.md");
    writeFileSync(badAgents, "# AGENTS\nDo not mention open-kritt theme\n");
    const badReadme = path.join(directory, "README.md");
    writeFileSync(badReadme, "Open-Kritt leftover\n");
    const good = path.join(directory, "good.md");
    writeFileSync(good, "普通文档\n");
    assert.deepEqual(findBannedCopy({ files: [good, badAgents, badReadme], pattern: /open-kritt/i }), [badAgents, badReadme]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("#1278 scheduler 源码静态引用的 agent-harness 文件必须出现在镜像构建上下文", () => {
  const dockerfile = readFileSync(path.join(ROOT, "deploy/Dockerfile.scheduler"), "utf8");
  // 只看静态 import：动态 import(new URL(...)) 与 readFileSync 只在测试运行时才读，
  // 不参与镜像里的 tsc 构建；静态 import 缺文件会直接 TS2307。
  const pattern = /^\s*import[^;]*from\s+["'](?:\.\.\/)+(agent-harness\/[^"']+)["']/gmu;
  const required = new Set<string>();
  for (const file of relativeFiles("apps/scheduler/src", [".ts", ".tsx"])) {
    for (const match of readFileSync(path.join(ROOT, file), "utf8").matchAll(pattern)) required.add(match[1]!);
  }
  assert.ok(required.size > 0, "至少应扫到一个 agent-harness 静态引用，否则守卫本身失效");
  // COPY 可以有多个来源（最后一个 token 才是目标），逐个来源都算覆盖。
  const copies = [...dockerfile.matchAll(/^COPY\s+(.+)$/gmu)]
    .flatMap(match => match[1]!.trim().split(/\s+/u).slice(0, -1));
  const missing = [...required].filter(source =>
    !copies.some(copy => source === copy || source.startsWith(`${copy.replace(/\/$/u, "")}/`)));
  assert.deepEqual(missing, [], "镜像构建缺少这些被静态引用的 agent-harness 文件");
});

test("#1643 database/schema.sql 相对已发布 tag 变化时 SCHEMA_VERSION 必须严格递增", () => {
  const script = path.join(ROOT, "agent-harness/schema-version-guard.mjs");
  execFileSync(process.execPath, [script, "--root", ROOT], { cwd: ROOT, encoding: "utf8" });
});

test("githubHeadingSlug strips nested inline HTML tags without leaving script fragments", () => {
  assert.equal(githubHeadingSlug("<span>标题</span>"), "标题");
  assert.equal(githubHeadingSlug("<scr<script>ipt>标题"), "ipt标题");
  assert.equal(githubHeadingSlug("<a><b>A</b></a> `raw_code`"), "a-raw_code");
});

#!/usr/bin/env node
/**
 * 生成随 Scheduler 镜像交付的目录。正式发布工作流验证本文件与源码一致。
 * 内容摘要证明完整性，运行时另行验证随包摘要或正式发布来源。
 *
 * 打包范围是显式白名单：只收 {@link MODULES} 里登记的模块目录，且每个模块只收
 * {@link BUNDLED} 匹配的文档（`SKILL.md` 与 `references/*.md`）。脚本等可执行内容
 * 不随目录分发，要分发得单独审核后走发行产物。
 * 校验逻辑在 apps/scheduler/src/domains/skill-source/official-catalog.ts，两边必须一致。
 */
import { execFileSync } from "node:child_process";
import { listStableReleaseTags } from "./schema-version-guard.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "deepsonar.official-skill-catalog/1";
export const PUBLISHER = "DeepSonar-Skills";

const REPO = fileURLToPath(new URL("..", import.meta.url));
/** 进入官方目录的模块目录（相对仓库根）。新增模块必须在这里显式登记。 */
const MODULES = [
  "skills/deepsonar-hub-orchestration",
  "skills/deepsonar-report-summary",
];
// 内容更新必须递增版本。已交付版本的目录不得重新编号或复用版本号。
const VERSION = 5;
/** 每个模块只收这些文件：Markdown 文档，不含脚本。 */
const BUNDLED = /^(?:SKILL\.md|references\/[A-Za-z0-9._-]+\.md)$/u;

function walk(dir, base, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`官方目录不接受符号链接：${relative(base, full)}`);
    if (stat.isDirectory()) walk(full, base, out);
    else out.push(relative(base, full).replaceAll("\\", "/"));
  }
  return out;
}

/**
 * 摘要的规范编码：结构化 JSON，字段顺序固定；不能改成 NUL 拼接（自由文本可含 NUL，
 * 拼接后字段边界不唯一）。apps/scheduler/src/domains/skill-source/official-catalog.ts
 * 必须有逐字节一致的实现。
 */
export function moduleDigest(module) {
  const canonical = JSON.stringify([
    module.id,
    module.kind,
    module.plugin,
    module.name,
    module.description,
    Object.keys(module.files).sort().map((path) => [path, module.files[path]]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** 目录摘要覆盖 schema/publisher/channel/version 与每个模块的元数据和摘要。 */
export function catalogDigest(catalog) {
  const canonical = JSON.stringify([
    catalog.schema,
    catalog.publisher,
    catalog.channel,
    catalog.version,
    catalog.modules.map((module) =>
      [module.id, module.kind, module.plugin, module.name, module.description, module.sha256]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export function buildCatalog(repo = REPO) {
  const modules = [];
  for (const id of MODULES) {
    const dir = join(repo, id);
    let stat;
    try {
      stat = lstatSync(dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) throw new Error(`官方目录不接受符号链接：${id}`);
    if (!stat.isDirectory()) continue;
    const files = {};
    for (const rel of walk(dir, dir)) {
      if (!BUNDLED.test(rel)) continue;
      files[rel] = readFileSync(join(dir, rel), "utf8");
    }
    if (!files["SKILL.md"]) continue;
    const head = files["SKILL.md"];
    const module = {
      id,
      kind: "skill",
      plugin: "(root)",
      name: /^name:\s*(.+)$/mu.exec(head)?.[1]?.trim() ?? id,
      description: /^description:\s*(.+)$/mu.exec(head)?.[1]?.trim() ?? "",
      files,
    };
    modules.push({ ...module, sha256: moduleDigest(module) });
  }
  modules.sort((left, right) => left.id.localeCompare(right.id));
  const catalog = { schema: SCHEMA, publisher: PUBLISHER, channel: "release", version: VERSION, modules };
  return { ...catalog, content_hash: catalogDigest(catalog) };
}

export function assertCatalogVersion(current, previous, tag) {
  if (!Number.isSafeInteger(current.version) || !Number.isSafeInteger(previous.version)
      || previous.version < 1 || current.version < previous.version) {
    throw new Error(`官方目录版本低于 ${tag} 或历史版本无效`);
  }
  if (current.version === previous.version && current.content_hash !== previous.content_hash) {
    throw new Error(`官方目录与 ${tag} 同版不同内容，请递增 VERSION 并更新随包摘要`);
  }
}

function checkReleaseHistory(current) {
  // 从首个带官方目录的正式版起逐一校验，避免只与最近一个同版快照比较（#1720）。
  const tags = listStableReleaseTags(REPO);
  const first = tags.indexOf("v0.7.5");
  if (first < 0 || !tags.includes("v0.8.9") || !tags.includes("v0.8.11")) {
    throw new Error("缺少官方目录历史版本，请完整检出正式版标签");
  }
  for (const tag of tags.slice(0, first + 1)) {
    const bytes = execFileSync("git", ["show", `refs/tags/${tag}:agent-harness/official-skill-catalog.json`],
      { cwd: REPO, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    assertCatalogVersion(current, JSON.parse(bytes), tag);
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const catalog = buildCatalog();
  const path = join(REPO, "agent-harness/official-skill-catalog.json");
  const bytes = `${JSON.stringify(catalog, null, 2)}\n`;
  if (process.argv.includes("--check-releases")) checkReleaseHistory(catalog);
  if (process.argv.includes("--check") || process.argv.includes("--check-releases")) {
    if (!catalog.modules.length || readFileSync(path, "utf8") !== bytes) throw new Error("官方目录与登记的源文件不一致");
  } else {
    writeFileSync(path, bytes, "utf8");
  }
  process.stdout.write(`[official-skill-catalog] ${catalog.modules.length} 个模块，content_hash=${catalog.content_hash}\n`);
}
#!/usr/bin/env node
/**
 * #1478 第一片：生成随发行版携带的官方 Skill 目录。
 *
 * 目录内容取自本仓库自带的 skills/ 与 .agents/skills/（发布审核过的低风险内容），
 * 每个模块带文件内容与 sha256，整份目录再带一个 content_hash。校验逻辑在
 * apps/scheduler/src/domains/skill-source/official-catalog.ts，两边必须一致。
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "deepsonar.official-skill-catalog/1";
export const PUBLISHER = "DeepSonar-Skills";

const REPO = fileURLToPath(new URL("..", import.meta.url));
/**
 * 只收面向使用者的技能目录：`.agents/skills/` 是仓库自身的维护用指令
 * （文档同步、发布检查等），不属于随发行版交付的能力，不进官方目录。
 */
const ROOTS = ["skills"];

function walk(dir, base, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, base, out);
    else out.push(relative(base, full).replaceAll("\\", "/"));
  }
  return out;
}

/** 一个模块内所有文件按路径排序后的规范化文本；摘要只依赖内容与路径。 */
export function moduleDigest(files) {
  const canonical = Object.keys(files).sort().map((path) => `${path}\u0000${files[path]}`).join("\u0000");
  return createHash("sha256").update(canonical).digest("hex");
}

export function buildCatalog(repo = REPO) {
  const modules = [];
  for (const root of ROOTS) {
    const absRoot = join(repo, root);
    let entries;
    try {
      entries = readdirSync(absRoot).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = join(absRoot, entry);
      if (!statSync(dir).isDirectory()) continue;
      const files = {};
      for (const rel of walk(dir, dir)) files[rel] = readFileSync(join(dir, rel), "utf8");
      if (!files["SKILL.md"]) continue;
      const head = files["SKILL.md"];
      const name = /^name:\s*(.+)$/mu.exec(head)?.[1]?.trim() ?? entry;
      const description = /^description:\s*(.+)$/mu.exec(head)?.[1]?.trim() ?? "";
      modules.push({
        id: `${root}/${entry}`,
        kind: "skill",
        plugin: "(root)",
        name,
        description,
        files,
        sha256: moduleDigest(files),
      });
    }
  }
  modules.sort((left, right) => left.id.localeCompare(right.id));
  const contentHash = createHash("sha256")
    .update(modules.map((module) => `${module.id}\u0000${module.sha256}`).join("\u0000"))
    .digest("hex");
  return {
    schema: SCHEMA,
    publisher: PUBLISHER,
    channel: "release",
    version: 1,
    content_hash: contentHash,
    modules,
  };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const catalog = buildCatalog();
  writeFileSync(join(REPO, "agent-harness/official-skill-catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  process.stdout.write(`[official-skill-catalog] ${catalog.modules.length} 个模块，content_hash=${catalog.content_hash}\n`);
}
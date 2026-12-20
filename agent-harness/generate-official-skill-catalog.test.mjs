// #1478：官方目录生成器的打包范围与符号链接拒绝。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertCatalogVersion, buildCatalog } from "./generate-official-skill-catalog.mjs";

test("只打包显式登记的模块与 Markdown 文档", () => {
  const repo = mkdtempSync(join(tmpdir(), "official-catalog-"));
  const write = (rel, body) => {
    const full = join(repo, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  };
  try {
    write("skills/deepsonar-hub-orchestration/SKILL.md", "---\nname: deepsonar-hub-orchestration\n---\n");
    write("skills/deepsonar-hub-orchestration/references/revision.md", "rev\n");
    write("skills/deepsonar-report-summary/SKILL.md", "---\nname: management\n---\n");
    write("skills/deepsonar-report-summary/references/api.md", "api\n");
    write("skills/deepsonar-report-summary/scripts/run.py", "print('not bundled')\n");
    write("skills/unlisted/SKILL.md", "---\nname: unlisted\n---\n");
    write("skills/deepsonar-rea-cli/SKILL.md", "---\nname: rea\n---\n");
    const catalog = buildCatalog(repo);
    assert.deepEqual(
      catalog.modules.map((module) => module.id),
      ["skills/deepsonar-hub-orchestration", "skills/deepsonar-report-summary"],
      "未登记模块不得进目录",
    );
    const summary = catalog.modules.find((module) => module.id === "skills/deepsonar-report-summary");
    assert.deepEqual(Object.keys(summary.files), ["SKILL.md", "references/api.md"], "脚本等非文档内容不随目录分发");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("拒绝符号链接", () => {
  const repo = mkdtempSync(join(tmpdir(), "official-catalog-"));
  try {
    mkdirSync(join(repo, "skills/deepsonar-report-summary"), { recursive: true });
    writeFileSync(join(repo, "skills/deepsonar-report-summary/SKILL.md"), "---\nname: rea\n---\n");
    symlinkSync(join(repo, "skills/deepsonar-report-summary/SKILL.md"), join(repo, "skills/deepsonar-report-summary/references-link.md"));
    assert.throws(() => buildCatalog(repo), /符号链接/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("#1720 发布间拒绝目录倒退与同版异内容，允许同版复用和升版修复", () => {
  const previous = { version: 4, content_hash: "a" };
  assert.throws(() => assertCatalogVersion({ ...previous, version: 3 }, previous, "older"), /低于/u);
  assert.throws(() => assertCatalogVersion({ ...previous, content_hash: "b" }, previous, "older"), /同版不同内容/u);
  assertCatalogVersion(previous, previous, "older");
  assertCatalogVersion({ version: 5, content_hash: "b" }, previous, "older");
});

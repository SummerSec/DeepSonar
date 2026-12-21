// #1478：官方目录生成器的打包范围与符号链接拒绝。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertCatalogVersion,
  assertReleaseHistory,
  buildCatalog,
  checkReleaseHistory,
  readReleaseCatalogHistory,
} from "./generate-official-skill-catalog.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const GENERATOR = fileURLToPath(new URL("./generate-official-skill-catalog.mjs", import.meta.url));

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

test("#1720 真实历史标签链按升序覆盖 v0.7.5 至 v0.8.11 并捕获 v0.8.9→v0.8.10/v0.8.11 同版异内容", () => {
  const history = readReleaseCatalogHistory(REPO);
  const tags = history.map((entry) => entry.tag);
  assert.equal(tags[0], "v0.7.5", "必须从首个带官方目录的稳定标签 v0.7.5 开始升序遍历");
  assert.ok(tags.indexOf("v0.8.9") > 0);
  assert.ok(tags.indexOf("v0.8.10") > tags.indexOf("v0.8.9"));
  assert.ok(tags.indexOf("v0.8.11") > tags.indexOf("v0.8.10"));

  const v089 = history.find((entry) => entry.tag === "v0.8.9").catalog;
  const v0810 = history.find((entry) => entry.tag === "v0.8.10").catalog;
  const v0811 = history.find((entry) => entry.tag === "v0.8.11").catalog;
  assert.equal(v089.version, 4);
  assert.equal(v0810.version, 4);
  assert.equal(v0811.version, 4);
  assert.notEqual(v089.content_hash, v0811.content_hash);

  // 严格两两链路校验必须直接拦截真实历史标签 v0.8.9 → v0.8.10 的同版异内容。
  assert.throws(
    () => assertReleaseHistory(history, buildCatalog(REPO), { allowLegacyVersion4Transition: false }),
    /v0\.8\.10 vs v0\.8\.9.*v4/u,
  );
  // 若当前目录停留在任一历史 v4 快照，真实仓库检查必须拦截。
  assert.throws(() => checkReleaseHistory(v0811, REPO), /同版不同内容/u);
  assert.throws(() => checkReleaseHistory(v089, REPO), /同版不同内容/u);
  // 任何后续新标签再发生同版异内容（哪怕当前目录升到更高版本）都必须拦截。
  // 使用高于全部真实历史目录版本的合成未来标签，避免随正式发版（如 v0.8.12）撞名。
  const nextVersion = Math.max(...history.map((entry) => entry.catalog.version)) + 1;
  assert.throws(
    () => assertReleaseHistory(
      [
        ...history,
        { tag: "v999.0.1", catalog: { version: nextVersion, content_hash: "hash-a" } },
        { tag: "v999.0.2", catalog: { version: nextVersion, content_hash: "hash-b" } },
      ],
      { version: nextVersion + 1, content_hash: "hash-c" },
      { allowLegacyVersion4Transition: true },
    ),
    new RegExp(`v999\\.0\\.2 vs v999\\.0\\.1.*v${nextVersion}`, "u"),
  );
  // 当前 v5 目录对完整历史标签链通过校验。
  const cli = spawnSync(process.execPath, [GENERATOR, "--check-releases"], { cwd: REPO, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
});

test("#1720 --check-releases 命令级回归：临时仓库中拦截相邻标签同版异内容与版本回退", () => {
  const repo = mkdtempSync(join(tmpdir(), "official-catalog-releases-"));
  const git = (args) => execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  const write = (rel, body) => {
    const full = join(repo, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  };
  const commitTag = (tag, catalogJson) => {
    write("agent-harness/official-skill-catalog.json", `${JSON.stringify(catalogJson, null, 2)}\n`);
    git(["add", "agent-harness/official-skill-catalog.json"]);
    git(["commit", "--allow-empty", "-m", `release ${tag}`]);
    git(["tag", tag]);
  };
  try {
    git(["init"]);
    write("skills/deepsonar-hub-orchestration/SKILL.md", "---\nname: deepsonar-hub-orchestration\n---\nbody\n");
    write("skills/deepsonar-report-summary/SKILL.md", "---\nname: deepsonar-report-summary\n---\nbody\n");
    const current = buildCatalog(repo);
    assert.equal(current.version, 5);

    const history = readReleaseCatalogHistory(REPO);
    for (const tag of ["v0.7.5", "v0.8.9", "v0.8.10", "v0.8.11"]) {
      commitTag(tag, history.find((entry) => entry.tag === tag).catalog);
    }
    write("agent-harness/official-skill-catalog.json", `${JSON.stringify(current, null, 2)}\n`);
    const ok = spawnSync(process.execPath, [GENERATOR, "--check-releases", "--root", repo], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);

    // 新增带旧内容的 v5 标签 v0.8.12：当前目录仍是 v5 但内容不同，CLI 必须拒绝。
    commitTag("v0.8.12", { ...current, content_hash: "0".repeat(64) });
    write("agent-harness/official-skill-catalog.json", `${JSON.stringify(current, null, 2)}\n`);
    const conflict = spawnSync(process.execPath, [GENERATOR, "--check-releases", "--root", repo], { encoding: "utf8" });
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /v0\.8\.12.*同版不同内容|同版不同内容.*v0\.8\.12/u);

    // 修正 v0.8.12 为当前 v5 后，再追加回退到 v4 的 v0.8.13：CLI 必须拦截相邻标签版本回退。
    git(["tag", "-d", "v0.8.12"]);
    commitTag("v0.8.12", current);
    commitTag("v0.8.13", { ...current, version: 4 });
    write("agent-harness/official-skill-catalog.json", `${JSON.stringify(current, null, 2)}\n`);
    const regression = spawnSync(process.execPath, [GENERATOR, "--check-releases", "--root", repo], { encoding: "utf8" });
    assert.notEqual(regression.status, 0);
    assert.match(regression.stderr, /低于 v0\.8\.12/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

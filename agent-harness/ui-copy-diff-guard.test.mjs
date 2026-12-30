import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { auditAddedWebCopy, runUiCopyDiffGuard } from "./ui-copy-diff-guard.mjs";

const SRC = "apps/web/src/components/Sample.tsx";

test("ui-copy-diff-guard 拦截全部 4 类新增解释性文案规则", () => {
  const banned = auditAddedWebCopy({
    filePath: SRC,
    content: `export const A = () => <p>当前不展示缓存结果。</p>;`,
    addedLineNumbers: [1],
  });
  assert.ok(banned.some((v) => v.rule === "banned_pattern"));

  const verboseHint = auditAddedWebCopy({
    filePath: SRC,
    content: `export const B = () => <EmptyState title="空" hint="这里暂无数据。请先创建项目后再重试。" />;`,
    addedLineNumbers: [1],
  });
  assert.ok(verboseHint.some((v) => v.rule === "verbose_hint_or_helptip"));

  const longHelpTip = auditAddedWebCopy({
    filePath: SRC,
    content: `export const C = () => <HelpTip>这里是一段超过三十六个汉字上限的界面解释文字用于说明当前配置项生效范围和边界条件</HelpTip>;`,
    addedLineNumbers: [1],
  });
  assert.ok(longHelpTip.some((v) => v.rule === "verbose_hint_or_helptip"));

  const headingSub = auditAddedWebCopy({
    filePath: SRC,
    content: [
      `export const D = () => (`,
      `  <div>`,
      `    <h2>镜像观测</h2>`,
      `    <p>展示所有镜像工具调用与覆盖情况说明</p>`,
      `  </div>`,
      `);`,
    ].join("\n"),
    addedLineNumbers: [4],
  });
  assert.ok(headingSub.some((v) => v.rule === "heading_paragraph_subtitle"));

  const multiSentenceJsx = auditAddedWebCopy({
    filePath: SRC,
    content: `export const E = () => <div>当前处于只读模式；修改必须前往平台设置页。</div>;`,
    addedLineNumbers: [1],
  });
  assert.ok(multiSentenceJsx.some((v) => v.rule === "multiline_jsx_prose"));
});

test("ui-copy-diff-guard 放行正常标签、单句 HelpTip、details 内说明、注释、测试文件与非 Web 文件", () => {
  const clean = auditAddedWebCopy({
    filePath: SRC,
    content: [
      `// 当前不展示缓存结果。这是注释`,
      `export const Ok = () => (`,
      `  <section>`,
      `    <h2>镜像观测</h2>`,
      `    <HelpTip>自动验证的最低严重度门槛。</HelpTip>`,
      `    <EmptyState title="暂无记录" hint="调整筛选条件后重试" />`,
      `    <details>`,
      `      <summary>口径说明</summary>`,
      `      <p>第一句说明。第二句说明。</p>`,
      `    </details>`,
      `  </section>`,
      `);`,
    ].join("\n"),
    addedLineNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  });
  assert.deepEqual(clean, []);

  assert.deepEqual(
    auditAddedWebCopy({
      filePath: "apps/web/src/components/Sample.test.tsx",
      content: `export const T = () => <p>当前不展示缓存结果。</p>;`,
      addedLineNumbers: [1],
    }),
    [],
  );

  assert.deepEqual(
    auditAddedWebCopy({
      filePath: "apps/scheduler/src/sample.ts",
      content: `export const s = "当前不展示缓存结果。";`,
      addedLineNumbers: [1],
    }),
    [],
  );
});

test("runUiCopyDiffGuard 在真实 Git 仓库中只拦新增行并在无效修订时 fail closed", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "ui-copy-diff-guard-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  try {
    git("init", "-b", "main");
    const targetDir = path.join(repo, "apps/web/src/components");
    mkdirSync(targetDir, { recursive: true });
    const file = path.join(targetDir, "Card.tsx");
    writeFileSync(file, `export const Card = () => <p>旧内容会汇总到这里</p>;\n`, "utf8");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // 仅新增合规行时，不误报既有旧行。
    writeFileSync(file, `export const Card = () => <p>旧内容会汇总到这里</p>;\nexport const Tag = () => <span>活跃</span>;\n`, "utf8");
    git("add", ".");
    git("commit", "-m", "ok");
    const okSha = git("rev-parse", "HEAD");
    const okResult = runUiCopyDiffGuard({ root: repo, base: baseSha, head: okSha });
    assert.equal(okResult.checkedFiles, 1);
    assert.deepEqual(okResult.violations, []);

    // 新增违规行时必须报错。
    writeFileSync(
      file,
      `export const Card = () => <p>旧内容会汇总到这里</p>;\nexport const Tag = () => <span>活跃</span>;\nexport const Bad = () => <p>仅展示最近 10 条可见理由。</p>;\n`,
      "utf8",
    );
    git("add", ".");
    git("commit", "-m", "bad");
    const badSha = git("rev-parse", "HEAD");
    const badResult = runUiCopyDiffGuard({ root: repo, base: okSha, head: badSha });
    assert.equal(badResult.violations.length, 1);
    assert.equal(badResult.violations[0].line, 3);
    assert.equal(badResult.violations[0].rule, "banned_pattern");

    // 工作区存在未提交顶部空行偏移时，仍必须按 head Git 树检出违规行。
    writeFileSync(
      file,
      `\nexport const Card = () => <p>旧内容会汇总到这里</p>;\nexport const Tag = () => <span>活跃</span>;\nexport const Bad = () => <p>仅展示最近 10 条可见理由。</p>;\n`,
      "utf8",
    );
    const driftedResult = runUiCopyDiffGuard({ root: repo, base: okSha, head: badSha });
    assert.equal(driftedResult.violations.length, 1);
    assert.equal(driftedResult.violations[0].line, 3);
    assert.equal(driftedResult.violations[0].rule, "banned_pattern");

    // 改名同时新增违规行（Git 识别为 R 类）时，必须按新路径检出违规。
    git("checkout", "--", ".");
    const renamedFile = path.join(targetDir, "CardRenamed.tsx");
    git("mv", "apps/web/src/components/Card.tsx", "apps/web/src/components/CardRenamed.tsx");
    writeFileSync(
      renamedFile,
      [
        `export const Card = () => <p>旧内容会汇总到这里</p>;`,
        `export const Tag = () => <span>活跃</span>;`,
        `export const Bad = () => <p>仅展示最近 10 条可见理由。</p>;`,
        `export const Extra = () => <EmptyState title="空" hint="这里暂无数据。请先创建项目后再重试。" />;`,
      ].join("\n") + "\n",
      "utf8",
    );
    git("add", ".");
    git("commit", "-m", "rename-and-add-bad-copy");
    const renameSha = git("rev-parse", "HEAD");
    const renameResult = runUiCopyDiffGuard({ root: repo, base: badSha, head: renameSha });
    assert.equal(renameResult.checkedFiles, 1);
    assert.equal(renameResult.violations.length, 1);
    assert.equal(renameResult.violations[0].filePath, "apps/web/src/components/CardRenamed.tsx");
    assert.equal(renameResult.violations[0].line, 4);
    assert.equal(renameResult.violations[0].rule, "verbose_hint_or_helptip");

    // 文件名包含空格时（Git diff 在 +++ b/ 行尾附带 \t），必须保留空格并检出违规。
    const spacedFile = path.join(targetDir, "Single Page.tsx");
    writeFileSync(spacedFile, `export const Bad = () => <p>仅展示最近 10 条可见理由。</p>;\n`, "utf8");
    git("add", ".");
    git("commit", "-m", "add-spaced-file-bad-copy");
    const spacedSha = git("rev-parse", "HEAD");
    const spacedResult = runUiCopyDiffGuard({ root: repo, base: renameSha, head: spacedSha });
    assert.equal(spacedResult.checkedFiles, 1);
    assert.equal(spacedResult.violations.length, 1);
    assert.equal(spacedResult.violations[0].filePath, "apps/web/src/components/Single Page.tsx");
    assert.equal(spacedResult.violations[0].line, 1);
    assert.equal(spacedResult.violations[0].rule, "banned_pattern");

    // 无效修订必须抛错 fail closed。
    assert.throws(() => runUiCopyDiffGuard({ root: repo, base: "deadbeef00000000", head: spacedSha }));

    // 分叉场景 1：main 删除旧违规文案后，PR 仅改动非 Web 文件时必须按 merge-base 比较并放行。
    git("checkout", "-b", "feat/non-web-change", okSha);
    writeFileSync(path.join(repo, "README.md"), "# non web change\n", "utf8");
    git("add", "README.md");
    git("commit", "-m", "pr-non-web");
    const prNonWebSha = git("rev-parse", "HEAD");

    git("checkout", "-B", "main-after-cleanup", okSha);
    writeFileSync(
      file,
      `export const Card = () => <p>旧内容</p>;\nexport const Tag = () => <span>活跃</span>;\n`,
      "utf8",
    );
    git("add", ".");
    git("commit", "-m", "main-cleanup");
    const mainAfterCleanupSha = git("rev-parse", "HEAD");

    const forkNonWebResult = runUiCopyDiffGuard({
      root: repo,
      base: mainAfterCleanupSha,
      head: prNonWebSha,
    });
    assert.equal(forkNonWebResult.checkedFiles, 0);
    assert.deepEqual(forkNonWebResult.violations, []);

    // 分叉场景 2：同一分叉上 PR 新增 Web 违规行时，只检出 PR 自身新增行，不误报 main 已删旧行。
    git("checkout", "-b", "feat/web-change", prNonWebSha);
    const prWebFile = path.join(targetDir, "PrOnly.tsx");
    writeFileSync(prWebFile, `export const PrBad = () => <p>仅展示最近 10 条可见理由。</p>;\n`, "utf8");
    git("add", ".");
    git("commit", "-m", "pr-web-bad");
    const prWebBadSha = git("rev-parse", "HEAD");

    const forkWebResult = runUiCopyDiffGuard({
      root: repo,
      base: mainAfterCleanupSha,
      head: prWebBadSha,
    });
    assert.equal(forkWebResult.checkedFiles, 1);
    assert.equal(forkWebResult.violations.length, 1);
    assert.equal(forkWebResult.violations[0].filePath, "apps/web/src/components/PrOnly.tsx");
    assert.equal(forkWebResult.violations[0].line, 1);
    assert.equal(forkWebResult.violations[0].rule, "banned_pattern");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

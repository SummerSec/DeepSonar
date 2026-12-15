/**
 * 前端 Kubai Icons 静态边界守卫与动效文件级提醒：
 * 把 .agents/skills/kubai-icons/SKILL.md 中可静态校验的边界固化为 CI 断言；
 * 其中的 prefers-reduced-motion 检查仅为文件级存在性提醒，不替代浏览器真实 Reduce Motion 行为验收。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const webSrcRoot = path.resolve(import.meta.dirname);
const webRoot = path.resolve(webSrcRoot, "..");

const PROTECTED_ICON_FILES = [
  "components/DeepSonarMark.tsx",
  "components/BusinessIcons.tsx",
  "components/CliBadge.tsx",
  "nodes.tsx",
];

const FORBIDDEN_KUBAI_PACKAGES = [
  "kubai-icons",
  "kubai-icons-vue",
  "kubai-icons-svelte",
  "kubai-icons-solid",
];

function walkFiles(dir: string, predicate: (relPosix: string) => boolean, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(base, abs).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, predicate, base));
    } else if (predicate(rel)) {
      out.push(rel);
    }
  }
  return out.sort();
}

function findForbiddenKubaiImports(source: string): string[] {
  const hits: string[] = [];
  for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
    const spec = match[1]!;
    if (FORBIDDEN_KUBAI_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`))) {
      hits.push(spec);
    }
  }
  return hits;
}

function findKubaiIconAttrViolations(source: string): string[] {
  const imports = [...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']kubai-icons-react(?:\/[^"']*)?["']/g)];
  if (!imports.length) return [];
  const names = imports.flatMap((m) =>
    m[1]!
      .split(",")
      .map((item) => item.trim().split(/\s+as\s+/).at(-1) ?? "")
      .filter((name) => /^[A-Z][A-Za-z0-9]*$/.test(name)),
  );
  const violations: string[] = [];
  for (const name of names) {
    const tagRe = new RegExp(`<${name}\\b[^>]*>`, "g");
    for (const tag of source.matchAll(tagRe)) {
      if (/\bcolor\s*=/.test(tag[0])) violations.push(`${name}: 禁止硬编码 color 属性（应继承 currentColor）`);
      if (/\btitle\s*=/.test(tag[0])) violations.push(`${name}: 装饰性图标禁止传 title（由外层按钮或链接提供可访问名称）`);
    }
  }
  return violations;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * 文件级存在性检查：忽略注释后判断含 @keyframes 的样式文件是否至少声明了
 * `@media (...prefers-reduced-motion: ...)` 块。
 * 注意：该检查无法证明文件中每个新动效在运行时都已正确停止或降级，
 * 仅作防遗漏提醒，不替代隔离环境 / 浏览器 Reduce Motion 实测。
 */
function cssDefinesKeyframesWithoutReducedMotionMedia(css: string): boolean {
  const active = stripCssComments(css);
  return /@keyframes\b/.test(active) && !/@media\b[^{]*prefers-reduced-motion\s*:/.test(active);
}

test("专属品牌、画布轮廓与 CLI 图标资产不得引入 kubai-icons", () => {
  for (const rel of PROTECTED_ICON_FILES) {
    const source = readFileSync(path.join(webSrcRoot, rel), "utf8");
    assert.doesNotMatch(
      source,
      /from\s+["']kubai-icons/,
      `${rel} 是受保护的专属视觉资产，不得替换为 kubai-icons`,
    );
  }
});

test("apps/web 仅允许依赖和导入 kubai-icons-react（禁止混装其他框架包）", () => {
  const pkg = JSON.parse(readFileSync(path.join(webRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const allDeps = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  for (const forbidden of FORBIDDEN_KUBAI_PACKAGES) {
    assert.equal(allDeps.has(forbidden), false, `apps/web/package.json 不得依赖 ${forbidden}`);
  }

  const tsFiles = walkFiles(webSrcRoot, (rel) => /\.(?:ts|tsx)$/.test(rel) && !rel.includes(".test."));
  const offenders: string[] = [];
  for (const rel of tsFiles) {
    const source = readFileSync(path.join(webSrcRoot, rel), "utf8");
    for (const spec of findForbiddenKubaiImports(source)) offenders.push(`${rel}: ${spec}`);
  }
  assert.deepEqual(offenders, [], "apps/web/src 只允许从 kubai-icons-react 及其子入口导入");

  assert.deepEqual(findForbiddenKubaiImports('import { Bot } from "kubai-icons-vue";'), ["kubai-icons-vue"]);
  assert.deepEqual(findForbiddenKubaiImports('import { Bot } from "kubai-icons-react/line";'), []);
});

test("Kubai 图标遵循主题颜色继承与无障碍边界（不传 color 或 title）", () => {
  const tsxFiles = walkFiles(webSrcRoot, (rel) => rel.endsWith(".tsx") && !rel.includes(".test."));
  const offenders: string[] = [];
  for (const rel of tsxFiles) {
    const source = readFileSync(path.join(webSrcRoot, rel), "utf8");
    for (const v of findKubaiIconAttrViolations(source)) offenders.push(`${rel} -> ${v}`);
  }
  assert.deepEqual(offenders, []);

  assert.equal(
    findKubaiIconAttrViolations('import { Bot } from "kubai-icons-react";\nexport const x = <Bot color="#ff0" title="bot" />;').length,
    2,
  );
  assert.equal(
    findKubaiIconAttrViolations('import { Bot } from "kubai-icons-react";\nexport const x = <Bot size={16} trigger="auto" />;').length,
    0,
  );
});

test("文件级存在性提醒：声明 @keyframes 的样式文件须包含 prefers-reduced-motion 媒体查询（不替代真实动效降级验收）", () => {
  const cssFiles = walkFiles(webSrcRoot, (rel) => rel.endsWith(".css"));
  assert.ok(cssFiles.length > 0, "必须扫描到前端样式文件");
  const missing = cssFiles.filter((rel) => cssDefinesKeyframesWithoutReducedMotionMedia(readFileSync(path.join(webSrcRoot, rel), "utf8")));
  assert.deepEqual(missing, [], "包含 @keyframes 的 CSS 缺少 @media (prefers-reduced-motion: ...) 声明");

  assert.equal(cssDefinesKeyframesWithoutReducedMotionMedia("@keyframes spin { to { transform: rotate(360deg); } }"), true);
  assert.equal(
    cssDefinesKeyframesWithoutReducedMotionMedia("/* prefers-reduced-motion: reduce */\n@keyframes spin { to { transform: rotate(360deg); } }"),
    true,
  );
  assert.equal(
    cssDefinesKeyframesWithoutReducedMotionMedia("@keyframes spin { to { transform: rotate(360deg); } }\n@media (prefers-reduced-motion: reduce) { .s { animation: none; } }"),
    false,
  );
  assert.equal(
    cssDefinesKeyframesWithoutReducedMotionMedia("@keyframes spin { to { transform: rotate(360deg); } }\n@media (prefers-reduced-motion: no-preference) { .s { animation: spin 1s; } }"),
    false,
  );
});

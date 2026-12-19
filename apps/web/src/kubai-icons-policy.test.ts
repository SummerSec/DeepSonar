/**
 * 前端 Kubai Icons 静态边界守卫与动效文件级提醒：
 * 使用 TypeScript AST 校验 .agents/skills/kubai-icons/SKILL.md 中可静态验证的边界；
 * 其中的 prefers-reduced-motion 检查仅为文件级存在性提醒，不替代浏览器真实 Reduce Motion 行为验收。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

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

const INTERACTIVE_CONTROL_TAGS = new Set(["button", "a", "NavLink", "Link"]);
const INTERACTIVE_ROLES = new Set(["button", "link", "tab", "menuitem"]);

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

function parseSource(fileName: string, source: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
}

function isKubaiReactSpecifier(spec: string): boolean {
  return spec === "kubai-icons-react" || spec.startsWith("kubai-icons-react/");
}

function isForbiddenKubaiSpecifier(spec: string): boolean {
  return FORBIDDEN_KUBAI_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`));
}

function findForbiddenKubaiImports(source: string, fileName = "sample.tsx"): string[] {
  const sf = parseSource(fileName, source);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (isForbiddenKubaiSpecifier(node.moduleSpecifier.text)) hits.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0]!)
    ) {
      if (isForbiddenKubaiSpecifier(node.arguments[0]!.text)) hits.push(node.arguments[0]!.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

function staticJsxAttrStringValue(attr: ts.JsxAttribute): string | undefined {
  const init = attr.initializer;
  if (!init) return undefined;
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression) {
    if (ts.isStringLiteral(init.expression) || ts.isNoSubstitutionTemplateLiteral(init.expression)) {
      return init.expression.text;
    }
  }
  return undefined;
}

function isThemeAwareColorValue(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "currentcolor" || /^var\(--[a-z0-9_-]+(?:\s*,[^)]+)?\)$/i.test(trimmed);
}

function getJsxAttribute(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop;
    }
  }
  return undefined;
}

function subtreeHasVisibleContentOutside(root: ts.Node, excluded: ts.Node): boolean {
  if (root === excluded) return false;
  if (ts.isJsxText(root)) return root.text.trim().length > 0;
  if (ts.isJsxExpression(root)) return root.expression !== undefined;
  let found = false;
  ts.forEachChild(root, (child) => {
    if (found || child === excluded) return;
    if (ts.isJsxOpeningElement(child) || ts.isJsxClosingElement(child)) return;
    if (ts.isJsxSelfClosingElement(child)) {
      found = true;
      return;
    }
    if (subtreeHasVisibleContentOutside(child, excluded)) found = true;
  });
  return found;
}

/**
 * 判断图标是否处于已提供可访问名称的交互控件内（属于装饰性图标）：
 * - 外层为 button / a / NavLink / Link 或 role=button|link|tab|menuitem；
 * - 且该控件自身有 aria-label / aria-labelledby / title，或在图标之外另有可见文案/子节点。
 */
function isDecorativeInsideLabeledControl(iconNode: ts.JsxOpeningLikeElement): boolean {
  const iconContainer = iconNode.parent && ts.isJsxElement(iconNode.parent) && iconNode.parent.openingElement === iconNode
    ? iconNode.parent
    : iconNode;
  let current: ts.Node | undefined = iconNode.parent;
  while (current) {
    if (ts.isJsxElement(current)) {
      const opening = current.openingElement;
      const tagName = opening.tagName.getText();
      const roleAttr = getJsxAttribute(opening.attributes, "role");
      const roleVal = roleAttr ? staticJsxAttrStringValue(roleAttr) : undefined;
      const isInteractive = INTERACTIVE_CONTROL_TAGS.has(tagName) || (roleVal !== undefined && INTERACTIVE_ROLES.has(roleVal));
      if (isInteractive) {
        const hasLabelAttr = Boolean(
          getJsxAttribute(opening.attributes, "aria-label")
          || getJsxAttribute(opening.attributes, "aria-labelledby")
          || getJsxAttribute(opening.attributes, "title"),
        );
        return hasLabelAttr || subtreeHasVisibleContentOutside(current, iconContainer);
      }
    }
    current = current.parent;
  }
  return false;
}

function findKubaiIconAttrViolations(source: string, fileName = "sample.tsx"): string[] {
  const sf = parseSource(fileName, source);
  const iconIdentifiers = new Set<string>();
  const iconNamespaces = new Set<string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!isKubaiReactSpecifier(stmt.moduleSpecifier.text)) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) iconIdentifiers.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) iconIdentifiers.add(el.name.text);
      } else if (ts.isNamespaceImport(clause.namedBindings)) {
        iconNamespaces.add(clause.namedBindings.name.text);
      }
    }
  }

  if (iconIdentifiers.size === 0 && iconNamespaces.size === 0) return [];

  const violations: string[] = [];
  function isKubaiTag(tagName: ts.JsxTagNameExpression): boolean {
    if (ts.isIdentifier(tagName)) return iconIdentifiers.has(tagName.text);
    if (ts.isPropertyAccessExpression(tagName) && ts.isIdentifier(tagName.expression)) {
      return iconNamespaces.has(tagName.expression.text);
    }
    return false;
  }

  function visit(node: ts.Node): void {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && isKubaiTag(node.tagName)) {
      const displayName = node.tagName.getText(sf);
      const colorAttr = getJsxAttribute(node.attributes, "color");
      if (colorAttr) {
        const val = staticJsxAttrStringValue(colorAttr);
        if (!isThemeAwareColorValue(val)) {
          violations.push(`${displayName}: 禁止硬编码脱离主题的 color 属性（应省略或使用 currentColor / var(--...)）`);
        }
      }
      const titleAttr = getJsxAttribute(node.attributes, "title");
      if (titleAttr && isDecorativeInsideLabeledControl(node)) {
        violations.push(`${displayName}: 位于带名称交互控件内的装饰性图标禁止传 title（由外层按钮或链接提供可访问名称）`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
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
    const sf = parseSource(rel, source);
    const importedKubai: string[] = [];
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (isKubaiReactSpecifier(spec) || isForbiddenKubaiSpecifier(spec)) importedKubai.push(spec);
      }
    }
    assert.deepEqual(importedKubai, [], `${rel} 是受保护的专属视觉资产，不得替换为 kubai-icons`);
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
    for (const spec of findForbiddenKubaiImports(source, rel)) offenders.push(`${rel}: ${spec}`);
  }
  assert.deepEqual(offenders, [], "apps/web/src 只允许从 kubai-icons-react 及其子入口导入");

  assert.deepEqual(findForbiddenKubaiImports('import { Bot } from "kubai-icons-vue";'), ["kubai-icons-vue"]);
  assert.deepEqual(findForbiddenKubaiImports('import Bot from "kubai-icons-react/icons/bot";'), []);
  assert.deepEqual(findForbiddenKubaiImports('/* import { Bot } from "kubai-icons-vue"; */\nexport const ok = 1;'), []);
});

test("Kubai 图标遵循主题颜色继承与装饰/独立语义无障碍边界（TypeScript AST 校验）", () => {
  const tsxFiles = walkFiles(webSrcRoot, (rel) => rel.endsWith(".tsx") && !rel.includes(".test."));
  const offenders: string[] = [];
  for (const rel of tsxFiles) {
    const source = readFileSync(path.join(webSrcRoot, rel), "utf8");
    for (const v of findKubaiIconAttrViolations(source, rel)) offenders.push(`${rel} -> ${v}`);
  }
  assert.deepEqual(offenders, []);

  // 反例 1：默认导入（如 kubai-icons-react/icons/bot）+ 硬编码色值
  assert.equal(
    findKubaiIconAttrViolations('import Bot from "kubai-icons-react/icons/bot";\nexport const x = <Bot color="#ff0" />;').length,
    1,
  );
  // 反例 2：JSX 箭头函数含 > 时不应截断后续硬编码 color 属性
  assert.equal(
    findKubaiIconAttrViolations('import { Bot } from "kubai-icons-react";\nexport const x = <Bot onClick={() => (2 > 1)} color="#ff0" />;').length,
    1,
  );
  // 反例 3：命名空间导入 + 硬编码色值
  assert.equal(
    findKubaiIconAttrViolations('import * as Kubai from "kubai-icons-react";\nexport const x = <Kubai.Bot color="red" />;').length,
    1,
  );
  // 反例 4：位于带文字或 aria-label 的按钮/链接内的装饰性图标传 title
  assert.equal(
    findKubaiIconAttrViolations('import { Bot } from "kubai-icons-react";\nexport const x = <button><Bot title="bot" />智能体</button>;').length,
    1,
  );
  assert.equal(
    findKubaiIconAttrViolations('import { Settings } from "kubai-icons-react";\nexport const x = <a aria-label="设置"><Settings title="设置" /></a>;').length,
    1,
  );
  // 正例：color="currentColor"、CSS 主题令牌、以及独立语义图标提供 title 均放行
  assert.deepEqual(
    findKubaiIconAttrViolations([
      'import { Bot, ShieldAlert } from "kubai-icons-react";',
      'export const a = <Bot size={16} color="currentColor" trigger="auto" />;',
      'export const b = <Bot size={16} color="var(--accent)" />;',
      'export const c = <div><ShieldAlert size={16} title="高危安全风险" /></div>;',
      'export const d = <button><Bot size={16} trigger="auto" />智能体</button>;',
    ].join("\n")),
    [],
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

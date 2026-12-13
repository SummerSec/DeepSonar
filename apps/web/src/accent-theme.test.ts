import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { findBannedCopy } from "../../../agent-harness/doc-copy-guard.mjs";
import path from "node:path";
import test from "node:test";
import { APPEARANCES, applyAppearance, nextAppearance, readAppearance } from "./accent-themes.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as businessIcons from "./components/BusinessIcons.js";
import { nextEffect, resolveEffect } from "./material.js";
import { SEVERITY_COLOR, STATUS_COLOR } from "./semantics.js";

const sourceRoot = path.resolve(import.meta.dirname);
const repoRoot = path.resolve(sourceRoot, "../../..");
const styles = readFileSync(path.join(sourceRoot, "styles.css"), "utf8");
const shell = readFileSync(path.join(sourceRoot, "layout", "AppShell.tsx"), "utf8");
const badges = readFileSync(path.join(sourceRoot, "ui.tsx"), "utf8");
const charts = readFileSync(path.join(sourceRoot, "dashboard-charts.tsx"), "utf8");

function channel(value: number): number {
  const next = value / 255;
  return next <= 0.04045 ? next / 12.92 : ((next + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const raw = hex.replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((part) => part + part).join("") : raw;
  const value = Number.parseInt(full, 16);
  const r = channel((value >> 16) & 255);
  const g = channel((value >> 8) & 255);
  const b = channel(value & 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground: string, background: string): number {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function cssBlock(selector: string): string {
  const start = styles.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} is missing`);
  const open = styles.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < styles.length; index += 1) {
    if (styles[index] === "{") depth += 1;
    if (styles[index] === "}") {
      depth -= 1;
      if (depth === 0) return styles.slice(start, index + 1).replaceAll("\r\n", "\n");
    }
  }
  throw new Error(`${selector} is not a closed block`);
}

function token(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*([^;]+);`));
  assert.ok(match, `${name} is missing`);
  return match[1].trim();
}

function walkFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") return [];
      return walkFiles(absolute);
    }
    return /\.(?:ts|tsx|css|md|html|json)$/.test(entry.name) ? [absolute] : [];
  });
}

test("外观只接受系统、浅色与深色，未设置或无效时跟随系统", () => {
  assert.deepEqual(APPEARANCES, ["system", "light", "dark"]);
  for (const mode of [...APPEARANCES, null, "invalid"]) {
    assert.equal(readAppearance({ getItem: () => mode }), mode && mode !== "invalid" ? mode : "system");
  }
  assert.equal(nextAppearance("system"), "light");
  assert.equal(nextAppearance("light"), "dark");
  assert.equal(nextAppearance("dark"), "system");
  assert.match(shell, /className="appearance-toggle"/);
  assert.match(shell, /nextAppearance\(appearance\)/);
});

test("业务图标共用轮廓规范并由外层提供名称", () => {
  const symbols = new Set<string>();
  for (const Icon of Object.values(businessIcons)) {
    const svg = renderToStaticMarkup(createElement(Icon, { size: 22 }));
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.match(svg, /stroke="currentColor"/);
    assert.match(svg, /width="22" height="22"/);
    assert.match(svg, /aria-hidden="true" focusable="false"/);
    const name = svg.match(/data-symbol="([a-z-]+)"/)?.[1];
    assert.ok(name && !symbols.has(name));
    symbols.add(name);
  }
  assert.equal(symbols.size, 12);
});

test("光感自适应按设备提示分档，手动选择不越过浏览器能力", () => {
  assert.equal(nextEffect("auto"), "strong");
  assert.equal(nextEffect("strong"), "balanced");
  assert.equal(nextEffect("balanced"), "weak");
  assert.equal(nextEffect("weak"), "auto");
  assert.match(shell, /nextEffect\(effect\)/);
  assert.equal(resolveEffect("auto", 4, true), "weak");
  assert.equal(resolveEffect("auto", 6, true), "balanced");
  assert.equal(resolveEffect("auto", 8, true), "strong");
  assert.equal(resolveEffect("auto", Number.NaN, true), "weak");
  for (const mode of ["weak", "balanced", "strong"] as const) {
    assert.equal(resolveEffect(mode, 2, true), mode);
    assert.equal(resolveEffect(mode, 8, false), "weak");
  }
});

test("系统改变时只更新跟随系统的外观", t => {
  const dataset = { colorScheme: "" };
  t.after(() => Reflect.deleteProperty(globalThis, "document"));
  Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: { dataset } } });
  for (const dark of [true, false]) {
    for (const mode of APPEARANCES) {
      applyAppearance(mode, dark);
      const expected = mode === "system" ? (dark ? "dark" : "light") : mode;
      assert.equal(dataset.colorScheme, expected);
    }
  }
});

test("两种外观下的正文、辅助文字、强调色与主按钮均达到 4.5:1", () => {
  for (const selector of [":root", 'html[data-color-scheme="light"]']) {
    const block = cssBlock(selector);
    const color = (name: string) => token(block, `--${name}`);
    for (const background of ["bg", "panel-raised", "surface-hover", "surface-selected"]) {
      for (const text of ["text", "muted", "accent"]) {
        assert.ok(contrastRatio(color(text), color(background)) >= 4.5, selector + text + background);
      }
    }
    for (const fill of ["accent", "accent-bright", "accent-deep"]) {
      assert.ok(contrastRatio(color("accent-ink"), color(fill)) >= 4.5, fill);
    }
  }
  const light = cssBlock('html[data-color-scheme="light"]');
  for (const semantic of [
    "color-amber-200",
    "color-amber-300",
    "color-red-300",
    "color-emerald-300",
    "color-sky-300",
    "color-violet-200",
    "color-violet-300",
    "color-violet-400",
  ]) {
    const fg = token(light, `--${semantic}`);
    for (const bg of ["--bg", "--panel-raised"]) {
      assert.ok(contrastRatio(fg, token(light, bg)) >= 4.5, `${semantic} ${fg} on ${bg}`);
    }
  }
  assert.match(styles, /html\[data-color-scheme="light"\] \.role-config-instructions\s*\{\s*background:\s*var\(--surface-control\);/);
  assert.match(styles, /\.agents-page-header \.page-header\s*\{\s*align-items:\s*flex-start;\s*\}/);
});

test("Finding/Job badges keep text or shape cues and semantic colors", () => {
  assert.match(badges, /className="status-badge"/);
  assert.match(badges, /STATUS_LABEL\[status\]/);
  assert.match(badges, /status-dot/);
  assert.match(badges, /className="severity-badge"/);
  assert.equal(STATUS_COLOR.failed, "#ed6a7f");
  assert.equal(STATUS_COLOR.running, "#6fbbe8");
  assert.equal(STATUS_COLOR.needs_human, "#e8bd70");
  assert.equal(SEVERITY_COLOR.critical, "#ed6a7f");
  assert.match(charts, /dashboard-chart/);
  assert.match(charts, /slice\.color/);
});

test("open-kritt leftover is confined to CHANGELOG and migration test notes", () => {
  const allowed = new Set([
    path.join(repoRoot, "CHANGELOG.md"),
    path.join(sourceRoot, "accent-theme.test.ts"),
  ]);
  const scanned = new Set<string>();
  const files: string[] = [];
  for (const root of [path.join(repoRoot, "apps", "web"), path.join(repoRoot, "docs"), repoRoot]) {
    const candidates = root === repoRoot
      ? ["CHANGELOG.md", "DESIGN.md", "README.md", "AGENTS.md", "CLAUDE.md"].map((name) => path.join(repoRoot, name))
      : walkFiles(root);
    for (const file of candidates) {
      if (allowed.has(file) || scanned.has(file)) continue;
      scanned.add(file);
      files.push(file);
    }
  }
  // 与 docs-freshness 共用同一份扫描实现（#1221 评审）。
  const leftover = findBannedCopy({ files, pattern: /open-kritt/i }).map((file) => path.relative(repoRoot, file).replaceAll("\\", "/"));
  assert.deepEqual(leftover, [], "runtime or user-visible copy still mentions the external theme id");
});

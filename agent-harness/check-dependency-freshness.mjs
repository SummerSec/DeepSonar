#!/usr/bin/env node
/**
 * 第三方依赖新鲜度核查与哈希锁文件校验工具。
 *
 * - 离线导出函数由 `agent-harness/repo-policy-guards.test.mjs` 在 CI 静态守卫中执行：
 *   校验 `requirements-egress-extra.txt` 精确版本钉选、sha256 哈希完整、Dockerfile 开启
 *   `--require-hashes`，且与 `THIRD_PARTY_NOTICES.md` 第 1.3 节版本一致。
 * - 直接运行（`pnpm deps:check-freshness [--npm-only|--pypi-only] [--json] [--strict]`）时，
 *   实时查询 npm 与 PyPI 上游最新稳定版，避免新增或升级依赖时凭记忆手写过期版本。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHA256_HASH_RE = /^--hash=sha256:[0-9a-f]{64}$/;
const PRERELEASE_RE = /(?:-(?:alpha|beta|rc|dev|pre|canary|next|nightly)\b|[0-9](?:a|b|rc)[0-9]+$)/i;

/** PEP 503 规范化 Python 包名。 */
export function normalizePyPackageName(name) {
  return String(name ?? "").trim().toLowerCase().replace(/[-_.]+/g, "-");
}

/** 解析带续行与 `--hash=sha256:...` 的 Python requirements 文件。 */
export function parseHashPinnedRequirements(content) {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const packages = [];
  const errors = [];
  let acc = "";
  let startLine = 0;
  let pendingPinReason = null;

  const flush = () => {
    const text = acc.trim();
    const lineNo = startLine;
    const pinReason = pendingPinReason;
    acc = "";
    startLine = 0;
    pendingPinReason = null;
    if (!text) return;

    const tokens = text.split(/\s+/).filter(Boolean);
    const spec = tokens[0] ?? "";
    const hashTokens = tokens.slice(1);
    const exactMatch = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?==([^\s;]+)$/.exec(spec);
    if (!exactMatch) {
      errors.push(`L${lineNo}: 依赖必须使用精确 == 版本钉选，实际为 "${spec}"`);
      return;
    }
    const hashes = [];
    for (const token of hashTokens) {
      if (SHA256_HASH_RE.test(token)) {
        hashes.push(token.slice("--hash=".length));
      } else {
        errors.push(`L${lineNo} (${exactMatch[1]}): 非法哈希参数 "${token}"，必须为 --hash=sha256:<64位小写hex>`);
      }
    }
    if (hashes.length === 0) {
      errors.push(`L${lineNo} (${exactMatch[1]}): 缺少 --hash=sha256:<64位小写hex>`);
    }
    packages.push({
      name: exactMatch[1],
      normalizedName: normalizePyPackageName(exactMatch[1]),
      version: exactMatch[2],
      hashes,
      pinReason,
      lineNo,
    });
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!acc) {
      if (!trimmed) {
        pendingPinReason = null;
        continue;
      }
      if (trimmed.startsWith("#")) {
        const reasonMatch = /^#\s*pin-reason\s*:\s*(.+)$/i.exec(trimmed);
        if (reasonMatch) pendingPinReason = reasonMatch[1].trim();
        continue;
      }
      startLine = i + 1;
    } else if (trimmed.startsWith("#")) {
      continue;
    }

    if (/\\$/.test(trimmed)) {
      acc += `${acc ? " " : ""}${trimmed.slice(0, -1).trimEnd()}`;
    } else {
      acc += `${acc ? " " : ""}${trimmed}`;
      flush();
    }
  }
  if (acc) flush();

  return { packages, errors };
}

/** 提取 `THIRD_PARTY_NOTICES.md` 第 1.3 节自定义 OpenSandbox Egress Python 依赖表。 */
export function parseThirdPartyPythonSection(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let inSection = false;
  const packages = new Map();
  for (const line of lines) {
    if (/^###\s+1\.3\b/.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && (/^##\s+/.test(line) || /^###\s+/.test(line) || /^---\s*$/.test(line))) {
      break;
    }
    if (!inSection) continue;
    const row = /^\|\s*\*\*([^*]+)\*\*\s*\|[^|]+\|\s*`([^`]+)`\s*\|/.exec(line.trim());
    if (!row) continue;
    const rawName = row[1].trim();
    const version = row[2].trim();
    packages.set(normalizePyPackageName(rawName), { rawName, version });
  }
  return packages;
}

/** 校验 Egress Python 锁文件、Dockerfile `--require-hashes` 与 THIRD_PARTY_NOTICES 一致性。 */
export function verifyRequirementsNoticesParity(requirementsContent, noticesMarkdown, dockerfileContent) {
  const issues = [];
  const parsed = parseHashPinnedRequirements(requirementsContent);
  issues.push(...parsed.errors);

  if (parsed.packages.length === 0) {
    issues.push("requirements-egress-extra.txt 未解析到任何锁定依赖");
  }

  if (!/--require-hashes[\s\\]+-r\s+\/tmp\/requirements-egress-extra\.txt/.test(dockerfileContent)) {
    issues.push("deploy/Dockerfile.opensandbox-egress 必须使用 --require-hashes -r /tmp/requirements-egress-extra.txt 安装依赖");
  }

  const noticed = parseThirdPartyPythonSection(noticesMarkdown);
  if (noticed.size === 0) {
    issues.push("THIRD_PARTY_NOTICES.md 未找到 1.3 节 Python 依赖表");
    return issues;
  }

  const reqMap = new Map();
  for (const pkg of parsed.packages) {
    if (reqMap.has(pkg.normalizedName)) {
      issues.push(`requirements-egress-extra.txt 重复声明依赖 ${pkg.name}`);
    }
    reqMap.set(pkg.normalizedName, pkg);
    const notice = noticed.get(pkg.normalizedName);
    if (!notice) {
      issues.push(`THIRD_PARTY_NOTICES.md 1.3 节缺少锁文件中的依赖 ${pkg.name}==${pkg.version}`);
    } else if (notice.version !== pkg.version) {
      issues.push(`依赖 ${pkg.name} 版本漂移：requirements=${pkg.version}，THIRD_PARTY_NOTICES=${notice.version}`);
    }
  }
  for (const [normName, notice] of noticed.entries()) {
    if (!reqMap.has(normName)) {
      issues.push(`THIRD_PARTY_NOTICES.md 1.3 节包含已移除依赖 ${notice.rawName} (${notice.version})`);
    }
  }
  return issues;
}

export function isPrerelease(version) {
  return PRERELEASE_RE.test(String(version ?? "").trim());
}

/** 从 PyPI releases RSS XML 中提取最新稳定版本（自动跳过 alpha/beta/rc/dev 预发布）。 */
export function parseLatestStableFromPyPiRss(xml) {
  for (const match of String(xml ?? "").matchAll(/<item>[\s\S]*?<title>([^<]+)<\/title>/g)) {
    const version = match[1].trim();
    if (version && !isPrerelease(version)) return version;
  }
  return null;
}

/** 解析点分数值版本（兼容 SemVer 0.17.1、两段 3.12 与 CalVer 2026.11.20）。 */
export function parseNumericVersion(version) {
  const cleaned = String(version ?? "").trim().replace(/^[v^~]+/, "");
  if (!cleaned || isPrerelease(cleaned)) return null;
  if (!/^\d+(?:\.\d+){1,3}$/.test(cleaned)) return null;
  return cleaned.split(".").map((n) => Number.parseInt(n, 10));
}

export function classifyFreshness(declared, latest) {
  const cleanDeclared = String(declared ?? "").trim().replace(/^[v^~]+/, "");
  const cleanLatest = String(latest ?? "").trim().replace(/^v/, "");
  if (!cleanDeclared || !cleanLatest) return "unknown";
  if (isPrerelease(cleanLatest)) return "prerelease-upstream";
  if (isPrerelease(cleanDeclared)) return "prerelease-pinned";
  const a = parseNumericVersion(cleanDeclared);
  const b = parseNumericVersion(cleanLatest);
  if (!a || !b) return cleanDeclared === cleanLatest ? "current" : "unknown";
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (va < vb) {
      if (i === 0) return "behind-major";
      if (i === 1) return "behind-minor";
      return "behind-patch";
    }
    if (va > vb) return "ahead";
  }
  return "current";
}

function findWorkspacePackageJsons(rootDir, currentDir = rootDir, depth = 0, out = []) {
  if (depth > 4) return out;
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) findWorkspacePackageJsons(rootDir, full, depth + 1, out);
    else if (entry.name === "package.json") out.push(full);
  }
  return out;
}

async function fetchText(url, accept, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: accept, "User-Agent": "deepsonar-deps-check/1" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, timeoutMs = 15_000) {
  return JSON.parse(await fetchText(url, "application/json", timeoutMs));
}

async function fetchPyPiLatestStable(normalizedName) {
  try {
    const xml = await fetchText(
      `https://pypi.org/rss/project/${encodeURIComponent(normalizedName)}/releases.xml`,
      "application/rss+xml, application/xml, text/xml",
      15_000,
    );
    const fromRss = parseLatestStableFromPyPiRss(xml);
    if (fromRss) return fromRss;
  } catch {
    // Fall back to full JSON metadata if RSS is unavailable.
  }
  const data = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(normalizedName)}/json`, 25_000);
  return data?.info?.version ?? "";
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

async function runCli(argv) {
  const args = new Set(argv);
  const asJson = args.has("--json");
  const strict = args.has("--strict");
  const npmOnly = args.has("--npm-only");
  const pypiOnly = args.has("--pypi-only");
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const report = { checkedAt: new Date().toISOString(), pypi: [], npm: [] };

  if (!npmOnly) {
    const reqPath = path.join(rootDir, "deploy/opensandbox/mitmproxy/requirements-egress-extra.txt");
    if (existsSync(reqPath)) {
      const parsed = parseHashPinnedRequirements(readFileSync(reqPath, "utf8"));
      report.pypi = await runPool(parsed.packages, 6, async (pkg) => {
        try {
          const latest = await fetchPyPiLatestStable(pkg.normalizedName);
          return {
            package: pkg.name,
            declared: pkg.version,
            latest,
            status: classifyFreshness(pkg.version, latest),
            pinReason: pkg.pinReason,
          };
        } catch (err) {
          return {
            package: pkg.name,
            declared: pkg.version,
            latest: null,
            status: "fetch-error",
            error: err instanceof Error ? err.message : String(err),
            pinReason: pkg.pinReason,
          };
        }
      });
    }
  }

  if (!pypiOnly) {
    const npmMap = new Map();
    for (const file of findWorkspacePackageJsons(rootDir)) {
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
        for (const [name, version] of Object.entries(manifest[section] ?? {})) {
          if (typeof version !== "string" || version.startsWith("workspace:")) continue;
          if (!npmMap.has(name)) npmMap.set(name, new Set());
          npmMap.get(name).add(version);
        }
      }
    }
    const entries = [...npmMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    report.npm = await runPool(entries, 10, async ([name, versions]) => {
      const declaredList = [...versions].sort();
      try {
        const data = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`);
        const latest = data?.version ?? "";
        const statuses = declaredList.map((v) => classifyFreshness(v, latest));
        const status = statuses.find((s) => s !== "current") ?? "current";
        return { package: name, declared: declaredList.join(", "), latest, status };
      } catch (err) {
        return {
          package: name,
          declared: declaredList.join(", "),
          latest: null,
          status: "fetch-error",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const [label, rows] of [["PyPI (egress)", report.pypi], ["npm (workspace)", report.npm]]) {
      if (rows.length === 0) continue;
      const behind = rows.filter((r) => r.status !== "current");
      console.log(`\n=== ${label}: ${rows.length} total, ${behind.length} non-current ===`);
      for (const r of behind) {
        const note = r.pinReason ? ` [pin-reason: ${r.pinReason}]` : "";
        console.log(`  ${r.package.padEnd(36)} ${String(r.declared).padEnd(20)} -> ${String(r.latest ?? "ERR").padEnd(14)} (${r.status})${note}`);
      }
    }
  }

  if (strict) {
    const failing = [...report.pypi, ...report.npm].filter(
      (r) => r.status === "fetch-error" || (r.status.startsWith("behind-") && !r.pinReason),
    );
    if (failing.length > 0) process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

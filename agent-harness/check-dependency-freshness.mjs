#!/usr/bin/env node
/**
 * 第三方依赖新鲜度核查与哈希锁文件校验工具。
 *
 * - 离线导出函数由 `agent-harness/repo-policy-guards.test.mjs` 在 CI 静态守卫中执行：
 *   校验 `requirements-egress-extra.txt` 精确版本钉选、sha256 哈希完整、Dockerfile 开启
 *   `--require-hashes`，且与 `THIRD_PARTY_NOTICES.md` 第 1.3 节版本一致。
 * - 直接运行（`pnpm deps:check-freshness [--npm-only|--pypi-only] [--root <dir>] [--json] [--strict]`）时，
 *   仅按 `pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 收敛已证实来自公共 npm registry 的工作区依赖
 *   以及 Egress Python 锁文件，跳过私有或来源未核实的包（零外部请求），避免凭记忆手写过期版本。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { parse: parseYaml } = createRequire(new URL("../apps/scheduler/package.json", import.meta.url))("yaml");

const SHA256_HASH_RE = /^--hash=sha256:[0-9a-f]{64}$/;
/** 严格 PEP 440 精确版本（拒绝通配符 `*`、比较符与任意非版本字符）。 */
const STRICT_PEP440_EXACT_RE =
  /^(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc)[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?(?:\+[a-z0-9]+(?:\.[a-z0-9]+)*)?$/i;
const PRERELEASE_RE = /(?:-(?:alpha|beta|rc|dev|pre|canary|next|nightly)\b|[0-9](?:a|b|rc)[0-9]+$)/i;
const PUBLIC_NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
const NON_REGISTRY_SPEC_RE = /^(?:workspace:|link:|file:|portal:|patch:|git\+|github:|gitlab:|bitbucket:|https?:|npm:)/i;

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
    const version = exactMatch[2];
    if (!STRICT_PEP440_EXACT_RE.test(version)) {
      errors.push(`L${lineNo} (${exactMatch[1]}): 版本号 "${version}" 非严格精确版本（禁止通配符或非 PEP 440 格式）`);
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
      version,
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

function normalizeRegistryOrigin(rawUrl) {
  try {
    return new URL(String(rawUrl ?? "").trim()).origin.toLowerCase();
  } catch {
    return "";
  }
}

/** 提取 `THIRD_PARTY_NOTICES.md` 第二节声明的公开第三方 npm 包名集合（仅接受带公开 https 上游地址的行）。 */
export function parseThirdPartyPublicNpmPackages(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let inSection = false;
  const names = new Set();
  for (const line of lines) {
    if (/^##\s+二、/.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/.test(line)) break;
    if (!inSection) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2 || !/^https:\/\/\S+/i.test(cells[1])) continue;
    for (const match of cells[0].matchAll(/\*\*([^*]+)\*\*/g)) {
      const pkg = match[1].trim();
      if (/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(pkg)) names.add(pkg);
    }
  }
  return names;
}

/** 解析根 `.npmrc` 与环境变量的默认 registry 及 `@scope:registry` 映射。 */
export function parseNpmrcRegistries(rootDir, env = process.env) {
  const npmrcPath = path.join(rootDir, ".npmrc");
  const result = { defaultRegistry: PUBLIC_NPM_REGISTRY_ORIGIN, scopedRegistries: new Map() };
  if (existsSync(npmrcPath)) {
    for (const rawLine of readFileSync(npmrcPath, "utf8").replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      const value = line.slice(eqIdx + 1).trim();
      if (key === "registry") {
        result.defaultRegistry = normalizeRegistryOrigin(value);
      } else if (/^@[^/:]+:registry$/i.test(key)) {
        const scope = key.slice(0, key.indexOf(":")).toLowerCase();
        result.scopedRegistries.set(scope, normalizeRegistryOrigin(value));
      }
    }
  }
  for (const [rawKey, rawVal] of Object.entries(env ?? {})) {
    if (typeof rawVal !== "string" || !rawVal.trim()) continue;
    const lowerKey = rawKey.toLowerCase();
    if (lowerKey === "npm_config_registry") {
      result.defaultRegistry = normalizeRegistryOrigin(rawVal);
    } else if (/^npm_config_@[^/:]+:registry$/i.test(lowerKey)) {
      const scope = lowerKey.slice("npm_config_".length, lowerKey.lastIndexOf(":"));
      result.scopedRegistries.set(scope, normalizeRegistryOrigin(rawVal));
    }
  }
  return result;
}

/** 仅依据 `pnpm-workspace.yaml` 声明收敛工作区目录（包含根 `.`），不递归扫描未声明目录。 */
export function discoverDeclaredWorkspaceImporters(rootDir) {
  const importers = ["."];
  const wsPath = path.join(rootDir, "pnpm-workspace.yaml");
  if (!existsSync(wsPath)) {
    return { importers: [], error: "缺少 pnpm-workspace.yaml，无法收敛工作区成员" };
  }
  let doc;
  try {
    doc = parseYaml(readFileSync(wsPath, "utf8"));
  } catch (err) {
    return { importers: [], error: `pnpm-workspace.yaml 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
  const patterns = Array.isArray(doc?.packages) ? doc.packages : [];
  if (patterns.length === 0) {
    return { importers: [], error: "pnpm-workspace.yaml 未声明任何 packages 成员" };
  }
  const seen = new Set(importers);
  for (const rawPattern of patterns) {
    if (typeof rawPattern !== "string") continue;
    const pattern = rawPattern.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!pattern || pattern.startsWith("!")) continue;
    if (pattern.endsWith("/*")) {
      const baseRel = pattern.slice(0, -2);
      const baseAbs = path.join(rootDir, baseRel);
      if (!existsSync(baseAbs)) continue;
      for (const entry of readdirSync(baseAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const memberRel = path.posix.join(baseRel, entry.name);
        if (existsSync(path.join(rootDir, memberRel, "package.json")) && !seen.has(memberRel)) {
          seen.add(memberRel);
          importers.push(memberRel);
        }
      }
    } else if (existsSync(path.join(rootDir, pattern, "package.json")) && !seen.has(pattern)) {
      seen.add(pattern);
      importers.push(pattern);
    }
  }
  return { importers: importers.sort(), error: null };
}

function isPublicNpmResolution(pkgName, resolvedVersion, lockPackages, npmrc, declaredPublicPackages) {
  if (!resolvedVersion || NON_REGISTRY_SPEC_RE.test(resolvedVersion)) {
    return { ok: false, reason: "non-registry-specifier" };
  }
  const scopeMatch = /^(@[^/]+)\//.exec(pkgName);
  const configuredOrigin = scopeMatch && npmrc.scopedRegistries.has(scopeMatch[1].toLowerCase())
    ? npmrc.scopedRegistries.get(scopeMatch[1].toLowerCase())
    : npmrc.defaultRegistry;
  if (configuredOrigin !== PUBLIC_NPM_REGISTRY_ORIGIN) {
    return { ok: false, reason: "non-public-registry" };
  }
  const baseVersion = resolvedVersion.split("(")[0];
  const lockEntry = lockPackages?.[`${pkgName}@${baseVersion}`];
  const resolution = lockEntry?.resolution;
  if (!resolution || typeof resolution !== "object") {
    return { ok: false, reason: "missing-lock-package" };
  }
  if (resolution.type || resolution.directory || resolution.repo || resolution.commit) {
    return { ok: false, reason: "non-registry-resolution" };
  }
  if (typeof resolution.integrity !== "string" || !/^sha(?:512|384|256|1)-/.test(resolution.integrity)) {
    return { ok: false, reason: "missing-lock-integrity" };
  }
  if (typeof resolution.tarball === "string") {
    if (normalizeRegistryOrigin(resolution.tarball) !== PUBLIC_NPM_REGISTRY_ORIGIN) {
      return { ok: false, reason: "non-public-tarball" };
    }
    return { ok: true, reason: null };
  }
  // 无显式公共 tarball URL 时，仅凭 integrity 不能证明包名可公开（可能是公共 registry 上的私有包
  // 或用户/环境级 registry 覆盖）；必须由仓库 THIRD_PARTY_NOTICES.md 显式登记公开上游地址才允许外发查询。
  if (declaredPublicPackages.has(pkgName)) {
    return { ok: true, reason: null };
  }
  return { ok: false, reason: "unverified-public-provenance" };
}

/** 收集工作区声明依赖，按 `pnpm-lock.yaml`、`.npmrc`/环境变量与 `THIRD_PARTY_NOTICES.md` 区分公共 npm 与未验证/私有来源。 */
export function collectDeclaredNpmPackages(rootDir, env = process.env) {
  const errors = [];
  const ws = discoverDeclaredWorkspaceImporters(rootDir);
  if (ws.error) return { packages: [], errors: [ws.error] };

  const lockPath = path.join(rootDir, "pnpm-lock.yaml");
  if (!existsSync(lockPath)) {
    return { packages: [], errors: ["缺少 pnpm-lock.yaml，无法核验依赖公共 registry 来源"] };
  }
  let lockDoc;
  try {
    lockDoc = parseYaml(readFileSync(lockPath, "utf8"));
  } catch (err) {
    return { packages: [], errors: [`pnpm-lock.yaml 解析失败：${err instanceof Error ? err.message : String(err)}`] };
  }

  const noticesPath = path.join(rootDir, "THIRD_PARTY_NOTICES.md");
  const declaredPublicPackages = existsSync(noticesPath)
    ? parseThirdPartyPublicNpmPackages(readFileSync(noticesPath, "utf8"))
    : new Set();

  const npmrc = parseNpmrcRegistries(rootDir, env);
  const lockImporters = lockDoc?.importers ?? {};
  const lockPackages = lockDoc?.packages ?? {};
  const collected = new Map();

  for (const importerKey of ws.importers) {
    const manifestPath = path.join(rootDir, importerKey, "package.json");
    if (!existsSync(manifestPath)) {
      errors.push(`工作区成员缺少 package.json: ${importerKey}`);
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (err) {
      errors.push(`解析 ${importerKey}/package.json 失败：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const importerLock = lockImporters[importerKey] ?? {};
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (typeof version !== "string" || version.startsWith("workspace:")) continue;
        const lockEntry = importerLock?.[section]?.[name];
        const resolvedVersion = typeof lockEntry === "string" ? lockEntry : lockEntry?.version;
        const provenance = NON_REGISTRY_SPEC_RE.test(version)
          ? { ok: false, reason: "non-registry-specifier" }
          : !resolvedVersion
            ? { ok: false, reason: "missing-in-lockfile" }
            : isPublicNpmResolution(name, resolvedVersion, lockPackages, npmrc, declaredPublicPackages);

        if (!collected.has(name)) {
          collected.set(name, { name, declared: new Set(), publicVerified: true, skipReasons: new Set() });
        }
        const entry = collected.get(name);
        entry.declared.add(version);
        if (!provenance.ok) {
          entry.publicVerified = false;
          entry.skipReasons.add(provenance.reason);
        }
      }
    }
  }

  const packages = [...collected.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({
      name: entry.name,
      declaredList: [...entry.declared].sort(),
      publicVerified: entry.publicVerified,
      skipReason: entry.skipReasons.size > 0 ? [...entry.skipReasons].sort().join(",") : null,
    }));

  return { packages, errors };
}

async function fetchText(fetchImpl, url, accept, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: accept, "User-Agent": "deepsonar-deps-check/1" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(fetchImpl, url, timeoutMs = 15_000) {
  return JSON.parse(await fetchText(fetchImpl, url, "application/json", timeoutMs));
}

async function fetchPyPiLatestStable(fetchImpl, normalizedName) {
  try {
    const xml = await fetchText(
      fetchImpl,
      `https://pypi.org/rss/project/${encodeURIComponent(normalizedName)}/releases.xml`,
      "application/rss+xml, application/xml, text/xml",
      15_000,
    );
    const fromRss = parseLatestStableFromPyPiRss(xml);
    if (fromRss) return fromRss;
  } catch {
    // Fall back to full JSON metadata if RSS is unavailable.
  }
  const data = await fetchJson(fetchImpl, `https://pypi.org/pypi/${encodeURIComponent(normalizedName)}/json`, 25_000);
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

/** 可注入 fetchImpl 与 rootDir 的核查核心函数，供 CLI 与离线合成单测复用。 */
export async function runFreshnessCheck({
  rootDir,
  npmOnly = false,
  pypiOnly = false,
  strict = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  const resolvedRoot = rootDir
    ? path.resolve(rootDir)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const report = { checkedAt: new Date().toISOString(), errors: [], pypi: [], npm: [] };

  if (!npmOnly) {
    const reqPath = path.join(resolvedRoot, "deploy/opensandbox/mitmproxy/requirements-egress-extra.txt");
    if (!existsSync(reqPath)) {
      report.errors.push(`缺少文件: ${path.relative(resolvedRoot, reqPath)}`);
    } else {
      const parsed = parseHashPinnedRequirements(readFileSync(reqPath, "utf8"));
      report.errors.push(...parsed.errors.map((e) => `requirements-egress-extra.txt: ${e}`));
      if (parsed.packages.length === 0) {
        report.errors.push("requirements-egress-extra.txt 未包含任何有效依赖条目");
      }
      report.pypi = await runPool(parsed.packages, 6, async (pkg) => {
        try {
          const latest = await fetchPyPiLatestStable(fetchImpl, pkg.normalizedName);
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
    const npmCollected = collectDeclaredNpmPackages(resolvedRoot, env);
    report.errors.push(...npmCollected.errors);
    if (npmCollected.errors.length === 0 && npmCollected.packages.length === 0) {
      report.errors.push("工作区未解析到任何外部 npm 依赖条目");
    }
    report.npm = await runPool(npmCollected.packages, 10, async (pkg) => {
      const declared = pkg.declaredList.join(", ");
      if (!pkg.publicVerified) {
        return {
          package: pkg.name,
          declared,
          latest: null,
          status: "unverified-source",
          skipReason: pkg.skipReason,
        };
      }
      try {
        const data = await fetchJson(fetchImpl, `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}/latest`);
        const latest = data?.version ?? "";
        const statuses = pkg.declaredList.map((v) => classifyFreshness(v, latest));
        const status = statuses.find((s) => s !== "current") ?? "current";
        return { package: pkg.name, declared, latest, status };
      } catch (err) {
        return {
          package: pkg.name,
          declared,
          latest: null,
          status: "fetch-error",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  const totalChecked = report.pypi.length + report.npm.length;
  let exitCode = 0;
  if (strict) {
    const failing = [...report.pypi, ...report.npm].filter(
      (r) =>
        r.status === "fetch-error"
        || r.status === "unknown"
        || r.status === "unverified-source"
        || (r.status.startsWith("behind-") && !r.pinReason),
    );
    if (report.errors.length > 0 || totalChecked === 0 || failing.length > 0) {
      exitCode = 1;
    }
  }

  return { report, exitCode };
}

function parseCliArgs(argv) {
  let rootDir = null;
  let asJson = false;
  let strict = false;
  let npmOnly = false;
  let pypiOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") asJson = true;
    else if (arg === "--strict") strict = true;
    else if (arg === "--npm-only") npmOnly = true;
    else if (arg === "--pypi-only") pypiOnly = true;
    else if (arg === "--root" && argv[i + 1]) {
      rootDir = argv[i + 1];
      i += 1;
    }
  }
  return { rootDir, asJson, strict, npmOnly, pypiOnly };
}

async function runCli(argv) {
  const opts = parseCliArgs(argv);
  const { report, exitCode } = await runFreshnessCheck(opts);
  if (opts.asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    if (report.errors.length > 0) {
      console.error("\n=== Errors ===");
      for (const err of report.errors) console.error(`  - ${err}`);
    }
    for (const [label, rows] of [["PyPI (egress)", report.pypi], ["npm (workspace)", report.npm]]) {
      if (rows.length === 0) continue;
      const nonCurrent = rows.filter((r) => r.status !== "current");
      console.log(`\n=== ${label}: ${rows.length} total, ${nonCurrent.length} non-current ===`);
      for (const r of nonCurrent) {
        const note = r.pinReason
          ? ` [pin-reason: ${r.pinReason}]`
          : r.skipReason
            ? ` [skipped: ${r.skipReason}]`
            : "";
        console.log(`  ${r.package.padEnd(36)} ${String(r.declared).padEnd(20)} -> ${String(r.latest ?? "N/A").padEnd(14)} (${r.status})${note}`);
      }
    }
  }
  process.exitCode = exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

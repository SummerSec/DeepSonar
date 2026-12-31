#!/usr/bin/env node
/**
 * 防止发布间修改 database/schema.sql 却未递增 SCHEMA_VERSION（#1643）。
 *
 * apps/scheduler/src/platform-upgrade-schema-plan.ts 在源、目标 SCHEMA_VERSION 相同时，
 * 强制校验 database/schema.sql 整文件 SHA-256 一致；若任意已发布稳定版 tag 与当前主线
 * 共享同一 SCHEMA_VERSION 却拥有不同 schema.sql 字节哈希，受控升级会以
 * STRUCTURE_VERSION_ALIAS 硬阻断。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION_PATH = "apps/scheduler/src/schema-version.ts";
export const SCHEMA_SQL_PATH = "database/schema.sql";
const STABLE_RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

export function parseSchemaVersionSource(source) {
  const match = /\bSCHEMA_VERSION\s*=\s*(\d+)\b/u.exec(String(source));
  const value = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`无法从 ${SCHEMA_VERSION_PATH} 解析正整数 SCHEMA_VERSION`);
  }
  return value;
}

export function parseSchemaSqlVersion(sql) {
  const match = /INSERT\s+INTO\s+schema_meta\s*\(\s*id\s*,\s*version\s*\)\s*VALUES\s*\(\s*'global'\s*,\s*(\d+)\s*\)/iu.exec(String(sql));
  const value = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`无法从 ${SCHEMA_SQL_PATH} 解析 schema_meta global 版本号`);
  }
  return value;
}

export function evaluateSchemaVersionGuard({
  currentVersion,
  currentSqlVersion,
  currentSchemaSha256,
  releases,
}) {
  const errors = [];
  if (!Number.isSafeInteger(currentVersion) || currentVersion <= 0) {
    errors.push({ code: "INVALID_SCHEMA_VERSION", message: `非法 SCHEMA_VERSION: ${String(currentVersion)}` });
  }
  if (!Number.isSafeInteger(currentSqlVersion) || currentSqlVersion <= 0) {
    errors.push({ code: "INVALID_SCHEMA_SQL_VERSION", message: `非法 schema_meta 版本: ${String(currentSqlVersion)}` });
  }
  if (errors.length === 0 && currentVersion !== currentSqlVersion) {
    errors.push({
      code: "SCHEMA_META_MISMATCH",
      currentVersion,
      currentSqlVersion,
      message: `${SCHEMA_VERSION_PATH} (${currentVersion}) 与 ${SCHEMA_SQL_PATH} (${currentSqlVersion}) 不一致`,
    });
  }
  if (!Array.isArray(releases) || releases.length === 0) {
    errors.push({
      code: "RELEASE_TAGS_MISSING",
      message: "未找到任何已发布稳定版 vX.Y.Z Git tag（CI 必须使用完整 tag 检出，禁止浅克隆跳过校验）",
    });
    return { ok: false, currentVersion, currentSchemaSha256, checkedReleases: 0, errors };
  }

  let maxRelease = releases[0];
  for (const release of releases) {
    if (release.version > maxRelease.version) maxRelease = release;
  }
  if (Number.isSafeInteger(currentVersion) && currentVersion < maxRelease.version) {
    errors.push({
      code: "SCHEMA_VERSION_REGRESSION",
      tag: maxRelease.tag,
      releasedVersion: maxRelease.version,
      currentVersion,
      message: `当前 SCHEMA_VERSION (${currentVersion}) 低于已发布版本 ${maxRelease.tag} (${maxRelease.version})`,
    });
  }

  for (const release of releases) {
    if (release.version === currentVersion && release.schemaSha256 !== currentSchemaSha256) {
      errors.push({
        code: "STRUCTURE_VERSION_ALIAS",
        tag: release.tag,
        version: release.version,
        releasedSha256: release.schemaSha256,
        currentSha256: currentSchemaSha256,
        message: `${SCHEMA_SQL_PATH} 相对 ${release.tag} 已发生变化，但 SCHEMA_VERSION 仍停留在 ${currentVersion}（会触发受控升级 STRUCTURE_VERSION_ALIAS 阻断）；请递增 SCHEMA_VERSION 并同步 schema_meta、测试与文档`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    currentVersion,
    currentSchemaSha256,
    checkedReleases: releases.length,
    errors,
  };
}

/**
 * 早期历史发布 tag（v0.1.0–v0.1.9）尚未引入 apps/scheduler/src/schema-version.ts；
 * 仅这些显式登记的 tag 允许跳过缺失的 schema-version.ts，其余任何 tag 读取失败一律 fail closed。
 */
export const LEGACY_TAGS_WITHOUT_SCHEMA_VERSION_FILE = Object.freeze({
  "v0.1.0": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.1": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.2": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.3": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.4": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.5": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.6": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.7": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.8": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
  "v0.1.9": "apps/scheduler/src/schema-version.ts 尚未引入（早期历史发布格式）",
});

function readGitBlob(root, ref, relativePath) {
  try {
    return execFileSync("git", ["show", `${ref}:${relativePath}`], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error && error.stderr
      ? String(error.stderr).trim()
      : error instanceof Error
        ? error.message
        : String(error);
    throw new Error(`读取发布 tag ${ref} 的 ${relativePath} 失败: ${stderr || "git show failed"}`, {
      cause: error,
    });
  }
}

export function listStableReleaseTags(root, { excludeTags = [] } = {}) {
  const excluded = new Set(excludeTags);
  const raw = execFileSync("git", ["tag", "-l", "v[0-9]*", "--sort=-v:refname"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((tag) => STABLE_RELEASE_TAG.test(tag) && !excluded.has(tag));
}

export function readReleaseSchemaSnapshots(root, { excludeTags = [] } = {}) {
  const tags = listStableReleaseTags(root, { excludeTags });
  const snapshots = [];
  for (const tag of tags) {
    if (Object.hasOwn(LEGACY_TAGS_WITHOUT_SCHEMA_VERSION_FILE, tag)) {
      continue;
    }
    const versionBlob = readGitBlob(root, tag, SCHEMA_VERSION_PATH);
    const sqlBlob = readGitBlob(root, tag, SCHEMA_SQL_PATH);
    const version = parseSchemaVersionSource(versionBlob.toString("utf8"));
    snapshots.push({ tag, version, schemaSha256: sha256Hex(sqlBlob) });
  }
  return snapshots;
}

export function checkRepositorySchemaVersion(root, { excludeTags = [] } = {}) {
  const versionSource = readFileSync(path.join(root, SCHEMA_VERSION_PATH), "utf8");
  const sqlBytes = readFileSync(path.join(root, SCHEMA_SQL_PATH));
  const currentVersion = parseSchemaVersionSource(versionSource);
  const currentSqlVersion = parseSchemaSqlVersion(sqlBytes.toString("utf8"));
  const currentSchemaSha256 = sha256Hex(sqlBytes);
  const releases = readReleaseSchemaSnapshots(root, { excludeTags });
  return evaluateSchemaVersionGuard({
    currentVersion,
    currentSqlVersion,
    currentSchemaSha256,
    releases,
  });
}

function parseCliArgs(argv) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const excludeTags = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root" && argv[i + 1]) {
      root = path.resolve(argv[++i]);
    } else if (arg === "--exclude-tag" && argv[i + 1]) {
      excludeTags.push(argv[++i]);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { root, excludeTags };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const { root, excludeTags } = parseCliArgs(process.argv.slice(2));
    const result = checkRepositorySchemaVersion(root, { excludeTags });
    if (!result.ok) {
      for (const err of result.errors) {
        console.error(`[schema-version-guard] ${err.code}: ${err.message}`);
      }
      process.exitCode = 1;
    } else {
      console.log(
        `[schema-version-guard] ok: SCHEMA_VERSION=${result.currentVersion} sha256=${result.currentSchemaSha256.slice(0, 12)} checked_releases=${result.checkedReleases}`,
      );
    }
  } catch (error) {
    console.error(`[schema-version-guard] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

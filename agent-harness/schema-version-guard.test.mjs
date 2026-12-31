import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LEGACY_TAGS_WITHOUT_SCHEMA_VERSION_FILE,
  SCHEMA_SQL_PATH,
  SCHEMA_VERSION_PATH,
  checkRepositorySchemaVersion,
  evaluateSchemaVersionGuard,
  parseSchemaSqlVersion,
  parseSchemaVersionSource,
  sha256Hex,
} from "./schema-version-guard.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("#1643 同版本号同 schema.sql 哈希放行", () => {
  const hash = sha256Hex("INSERT INTO schema_meta (id, version) VALUES ('global', 92);\n");
  const result = evaluateSchemaVersionGuard({
    currentVersion: 92,
    currentSqlVersion: 92,
    currentSchemaSha256: hash,
    releases: [
      { tag: "v0.8.7", version: 92, schemaSha256: hash },
      { tag: "v0.8.6", version: 91, schemaSha256: sha256Hex("old-91") },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test("#1643 同版本号不同 schema.sql 哈希触发 STRUCTURE_VERSION_ALIAS（覆盖 v0.8.5/v0.8.6 现场）", () => {
  const hashV085 = sha256Hex("seed-v0.8.5");
  const hashV086 = sha256Hex("seed-v0.8.6");
  const singleAlias = evaluateSchemaVersionGuard({
    currentVersion: 91,
    currentSqlVersion: 91,
    currentSchemaSha256: hashV086,
    releases: [{ tag: "v0.8.5", version: 91, schemaSha256: hashV085 }],
  });
  assert.equal(singleAlias.ok, false);
  assert.equal(singleAlias.errors[0]?.code, "STRUCTURE_VERSION_ALIAS");
  assert.equal(singleAlias.errors[0]?.tag, "v0.8.5");

  // 即使与最新 tag v0.8.6 哈希一致，只要更早同版本 tag v0.8.5 哈希不同，仍必须拦截。
  const multiAlias = evaluateSchemaVersionGuard({
    currentVersion: 91,
    currentSqlVersion: 91,
    currentSchemaSha256: hashV086,
    releases: [
      { tag: "v0.8.6", version: 91, schemaSha256: hashV086 },
      { tag: "v0.8.5", version: 91, schemaSha256: hashV085 },
    ],
  });
  assert.equal(multiAlias.ok, false);
  assert.deepEqual(multiAlias.errors.map((e) => `${e.code}:${e.tag}`), ["STRUCTURE_VERSION_ALIAS:v0.8.5"]);
});

test("#1643 递增 SCHEMA_VERSION 后允许修改 schema.sql，且拒绝版本回退、不匹配与空标签", () => {
  const bumped = evaluateSchemaVersionGuard({
    currentVersion: 92,
    currentSqlVersion: 92,
    currentSchemaSha256: sha256Hex("new-92"),
    releases: [{ tag: "v0.8.6", version: 91, schemaSha256: sha256Hex("old-91") }],
  });
  assert.equal(bumped.ok, true);

  const regressed = evaluateSchemaVersionGuard({
    currentVersion: 90,
    currentSqlVersion: 90,
    currentSchemaSha256: sha256Hex("old-90"),
    releases: [{ tag: "v0.8.6", version: 91, schemaSha256: sha256Hex("old-91") }],
  });
  assert.equal(regressed.ok, false);
  assert.equal(regressed.errors[0]?.code, "SCHEMA_VERSION_REGRESSION");

  const mismatch = evaluateSchemaVersionGuard({
    currentVersion: 92,
    currentSqlVersion: 91,
    currentSchemaSha256: sha256Hex("mismatch"),
    releases: [{ tag: "v0.8.6", version: 91, schemaSha256: sha256Hex("old-91") }],
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errors[0]?.code, "SCHEMA_META_MISMATCH");

  const missingTags = evaluateSchemaVersionGuard({
    currentVersion: 92,
    currentSqlVersion: 92,
    currentSchemaSha256: sha256Hex("no-tags"),
    releases: [],
  });
  assert.equal(missingTags.ok, false);
  assert.equal(missingTags.errors[0]?.code, "RELEASE_TAGS_MISSING");
});

test("#1643 解析器正确读取 SCHEMA_VERSION 与 schema_meta 字面量", () => {
  assert.equal(parseSchemaVersionSource("export const SCHEMA_VERSION = 92;\n"), 92);
  assert.equal(parseSchemaSqlVersion("INSERT INTO schema_meta (id, version) VALUES ('global', 92);\n"), 92);
  assert.throws(() => parseSchemaVersionSource("export const OTHER = 1;"));
  assert.throws(() => parseSchemaSqlVersion("CREATE TABLE foo (id int);"));
});

test("#1643 真实临时 Git 仓库复现改种子未增版本被拦截，递增后通过", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "schema-version-guard-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const writeSchema = (version, seed) => {
    mkdirSync(path.join(dir, path.dirname(SCHEMA_VERSION_PATH)), { recursive: true });
    mkdirSync(path.join(dir, path.dirname(SCHEMA_SQL_PATH)), { recursive: true });
    writeFileSync(path.join(dir, SCHEMA_VERSION_PATH), `export const SCHEMA_VERSION = ${version};\n`, "utf8");
    writeFileSync(
      path.join(dir, SCHEMA_SQL_PATH),
      `CREATE TABLE schema_meta (id text PRIMARY KEY, version int NOT NULL);\nINSERT INTO schema_meta (id, version) VALUES ('global', ${version});\n-- ${seed}\n`,
      "utf8",
    );
  };
  try {
    git(["init"]);
    git(["config", "user.email", "test@example.invalid"]);
    git(["config", "user.name", "Test"]);

    writeSchema(91, "seed-v0.8.5");
    git(["add", "."]);
    git(["commit", "-m", "release v0.8.5"]);
    git(["tag", "v0.8.5"]);

    assert.equal(checkRepositorySchemaVersion(dir).ok, true);

    // 仅改种子不增 SCHEMA_VERSION：必须拦截。
    writeSchema(91, "seed-v0.8.6-changed");
    const alias = checkRepositorySchemaVersion(dir);
    assert.equal(alias.ok, false);
    assert.equal(alias.errors[0]?.code, "STRUCTURE_VERSION_ALIAS");
    assert.equal(alias.errors[0]?.tag, "v0.8.5");

    // 递增 SCHEMA_VERSION 至 92：立即通过。
    writeSchema(92, "seed-v0.8.6-changed");
    const fixed = checkRepositorySchemaVersion(dir);
    assert.equal(fixed.ok, true);
    assert.equal(fixed.currentVersion, 92);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1643 当前仓库 SCHEMA_VERSION 与已发布 tag 的 schema.sql 哈希保持无别名", () => {
  const result = checkRepositorySchemaVersion(REPO_ROOT);
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2));
});

test("#2095 非单调发布（高 SemVer 为低 Schema 号，低 SemVer 为高 Schema 号）仍拦截别名与回退", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "schema-version-guard-nonmono-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const writeSchema = (version, seed) => {
    mkdirSync(path.join(dir, path.dirname(SCHEMA_VERSION_PATH)), { recursive: true });
    mkdirSync(path.join(dir, path.dirname(SCHEMA_SQL_PATH)), { recursive: true });
    writeFileSync(path.join(dir, SCHEMA_VERSION_PATH), `export const SCHEMA_VERSION = ${version};\n`, "utf8");
    writeFileSync(
      path.join(dir, SCHEMA_SQL_PATH),
      `CREATE TABLE schema_meta (id text PRIMARY KEY, version int NOT NULL);\nINSERT INTO schema_meta (id, version) VALUES ('global', ${version});\n-- ${seed}\n`,
      "utf8",
    );
  };
  try {
    git(["init"]);
    git(["config", "user.email", "test@example.invalid"]);
    git(["config", "user.name", "Test"]);

    // 较低 SemVer tag v0.8.6 为 Schema 92
    writeSchema(92, "seed-v0.8.6-92");
    git(["add", "."]);
    git(["commit", "-m", "release v0.8.6"]);
    git(["tag", "v0.8.6"]);

    // 较高 SemVer tag v0.8.7 为 Schema 91（维护分支发布）
    writeSchema(91, "seed-v0.8.7-91");
    git(["add", "."]);
    git(["commit", "-m", "release v0.8.7"]);
    git(["tag", "v0.8.7"]);

    // 当前为 Schema 92 且 SQL 哈希与 v0.8.6 不同：绝不能因 v0.8.7 (91 < 92) 提前 break 而放行
    writeSchema(92, "seed-current-92-changed");
    const aliasResult = checkRepositorySchemaVersion(dir);
    assert.equal(aliasResult.ok, false);
    assert.equal(aliasResult.checkedReleases, 2);
    assert.deepEqual(
      aliasResult.errors.map((e) => `${e.code}:${e.tag}`),
      ["STRUCTURE_VERSION_ALIAS:v0.8.6"],
    );

    // 当前为 Schema 91 且 SQL 哈希与 v0.8.7 不同：必须同时拦截回归与别名
    writeSchema(91, "seed-current-91-changed");
    const bothResult = checkRepositorySchemaVersion(dir);
    assert.equal(bothResult.ok, false);
    assert.deepEqual(
      bothResult.errors.map((e) => `${e.code}:${e.tag}`),
      ["SCHEMA_VERSION_REGRESSION:v0.8.6", "STRUCTURE_VERSION_ALIAS:v0.8.7"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#2095 非白名单 tag 读取 schema-version.ts 或 schema.sql 失败时必须 fail closed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "schema-version-guard-readfail-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const writeSchema = (version, seed) => {
    mkdirSync(path.join(dir, path.dirname(SCHEMA_VERSION_PATH)), { recursive: true });
    mkdirSync(path.join(dir, path.dirname(SCHEMA_SQL_PATH)), { recursive: true });
    writeFileSync(path.join(dir, SCHEMA_VERSION_PATH), `export const SCHEMA_VERSION = ${version};\n`, "utf8");
    writeFileSync(
      path.join(dir, SCHEMA_SQL_PATH),
      `CREATE TABLE schema_meta (id text PRIMARY KEY, version int NOT NULL);\nINSERT INTO schema_meta (id, version) VALUES ('global', ${version});\n-- ${seed}\n`,
      "utf8",
    );
  };
  try {
    git(["init"]);
    git(["config", "user.email", "test@example.invalid"]);
    git(["config", "user.name", "Test"]);

    // 一个缺少 schema-version.ts 的非白名单 tag v0.8.5
    mkdirSync(path.join(dir, path.dirname(SCHEMA_SQL_PATH)), { recursive: true });
    writeFileSync(
      path.join(dir, SCHEMA_SQL_PATH),
      "CREATE TABLE schema_meta (id text PRIMARY KEY, version int NOT NULL);\nINSERT INTO schema_meta (id, version) VALUES ('global', 91);\n",
      "utf8",
    );
    git(["add", "."]);
    git(["commit", "-m", "release v0.8.5 missing version file"]);
    git(["tag", "v0.8.5"]);

    // 另一个可读的 tag v0.8.6
    writeSchema(92, "seed-v0.8.6");
    git(["add", "."]);
    git(["commit", "-m", "release v0.8.6"]);
    git(["tag", "v0.8.6"]);

    assert.throws(
      () => checkRepositorySchemaVersion(dir),
      /读取发布 tag v0\.8\.5 的 apps\/scheduler\/src\/schema-version\.ts 失败/u,
    );

    // 缺失 database/schema.sql 的非白名单 tag 也必须 fail closed
    rmSync(path.join(dir, SCHEMA_SQL_PATH));
    writeFileSync(path.join(dir, SCHEMA_VERSION_PATH), "export const SCHEMA_VERSION = 93;\n", "utf8");
    git(["add", "-A"]);
    git(["commit", "-m", "release v0.8.7 missing sql file"]);
    git(["tag", "v0.8.7"]);

    // 恢复工作区文件以便 checkRepositorySchemaVersion 读取当前工作区
    writeSchema(93, "current-93");
    assert.throws(
      () => checkRepositorySchemaVersion(dir),
      /读取发布 tag v0\.8\.7 的 database\/schema\.sql 失败/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#2095 显式白名单早期 tag（v0.1.0–v0.1.9）缺失 schema-version.ts 时跳过并记录原因", () => {
  assert.deepEqual(
    Object.keys(LEGACY_TAGS_WITHOUT_SCHEMA_VERSION_FILE),
    [
      "v0.1.0",
      "v0.1.1",
      "v0.1.2",
      "v0.1.3",
      "v0.1.4",
      "v0.1.5",
      "v0.1.6",
      "v0.1.7",
      "v0.1.8",
      "v0.1.9",
    ],
  );
  for (const [tag, reason] of Object.entries(LEGACY_TAGS_WITHOUT_SCHEMA_VERSION_FILE)) {
    assert.ok(reason.length > 0, `${tag} 必须声明跳过原因`);
  }

  const dir = mkdtempSync(path.join(tmpdir(), "schema-version-guard-legacy-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const writeSchema = (version, seed) => {
    mkdirSync(path.join(dir, path.dirname(SCHEMA_VERSION_PATH)), { recursive: true });
    mkdirSync(path.join(dir, path.dirname(SCHEMA_SQL_PATH)), { recursive: true });
    writeFileSync(path.join(dir, SCHEMA_VERSION_PATH), `export const SCHEMA_VERSION = ${version};\n`, "utf8");
    writeFileSync(
      path.join(dir, SCHEMA_SQL_PATH),
      `CREATE TABLE schema_meta (id text PRIMARY KEY, version int NOT NULL);\nINSERT INTO schema_meta (id, version) VALUES ('global', ${version});\n-- ${seed}\n`,
      "utf8",
    );
  };
  try {
    git(["init"]);
    git(["config", "user.email", "test@example.invalid"]);
    git(["config", "user.name", "Test"]);

    mkdirSync(path.join(dir, path.dirname(SCHEMA_SQL_PATH)), { recursive: true });
    writeFileSync(
      path.join(dir, SCHEMA_SQL_PATH),
      "CREATE TABLE schema_meta (id text PRIMARY KEY, version int NOT NULL);\nINSERT INTO schema_meta (id, version) VALUES ('global', 1);\n",
      "utf8",
    );
    git(["add", "."]);
    git(["commit", "-m", "release v0.1.0"]);
    git(["tag", "v0.1.0"]);

    writeSchema(2, "seed-v0.1.10");
    git(["add", "."]);
    git(["commit", "-m", "release v0.1.10"]);
    git(["tag", "v0.1.10"]);

    const result = checkRepositorySchemaVersion(dir);
    assert.equal(result.ok, true);
    assert.equal(result.checkedReleases, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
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

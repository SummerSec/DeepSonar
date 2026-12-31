import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isOwnedSequenceColumn,
  ownedSequenceLookupSql,
  ownedSequenceMaxSql,
  ownedSequenceResetSql,
  ownedSequenceSetvalIsCalled,
} from "./owned-sequences.js";
import { LEFTOVER_AGENT_CLIS } from "@deepsonar/shared-types";
import {
  alignUncustomizedBuiltinRoleConfigsSql,
  firstHopBuiltinRoleInstructionsBackfillSql,
  roleConfigInsertMissingSql,
} from "./schema-rebuild-role-instructions.js";
import {
  buildCopyInsertSql,
  CATALOG_TABLES,
  intersectColumns,
  legacyCredentialModelCatalogBackfillSql,
  legacyRuntimeDataLayersBackfillSql,
  OFFICIAL_SKILLS_CANONICAL_URL_PATTERN,
  officialCatalogBackfillSql,
  officialSkillSourceIdentityBackfillSql,
  agentRoleDescriptionOverwriteSql,
  roleConfigModuleBackfillSql,
} from "./schema-rebuild.js";
import { topologicalCopyOrder } from "./schema-rebuild-foreign-keys.js";
import { DEEPSONAR_SKILLS_SOURCE_ID, OFFICIAL_SKILL_SOURCE_ID } from "./domains/skill-source/official-catalog.js";
import { parseGeneratedColumns, parseTableManifest, SCHEMA_FILE } from "./migration-runner.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import { LEGACY_PLAN_OBJECTIVE_KEYS, legacyPlanObjectiveBackfillSql } from "./schema-rebuild-plan-objective.js";

test("intersectColumns keeps only shared names in stable order", () => {
  assert.deepEqual(intersectColumns(["b", "a", "gone"], ["a", "b", "new"]), ["a", "b"]);
});

test("topologicalCopyOrder parents before children and is deterministic", () => {
  assert.deepEqual(
    topologicalCopyOrder(
      ["findings", "jobs", "projects", "canvases"],
      [
        { from: "canvases", to: "projects" },
        { from: "jobs", to: "projects" },
        { from: "jobs", to: "canvases" },
        { from: "findings", to: "jobs" },
        { from: "findings", to: "projects" },
      ],
    ),
    ["projects", "canvases", "jobs", "findings"],
  );
});

test("copy INSERT quotes identifiers and overrides identity columns", () => {
  assert.equal(
    buildCopyInsertSql({
      table: "audit_logs",
      columns: ["id", "action"],
      identityColumns: ["id"],
    }),
    'INSERT INTO public."audit_logs" ("action", "id") OVERRIDING SYSTEM VALUE ' +
      'SELECT "action", "id" FROM "deepsonar_rebuild_src"."audit_logs"',
  );
});

test("official catalog backfill inserts missing default role_configs and aligns uncustomized builtin rows without overwriting custom prompts", async () => {
  const body = await readFile(SCHEMA_FILE, "utf8");
  const statements = officialCatalogBackfillSql(body);
  assert.equal(statements.length, 4);
  assert.ok(statements.every(statement => !statement.includes("INSERT INTO skill_sources")));
  assert.match(statements[0] ?? "", /ON CONFLICT \(image_key\) DO NOTHING/);
  assert.match(statements[2] ?? "", /ON CONFLICT \(name\) DO NOTHING/);
  const insertMissing = roleConfigInsertMissingSql();
  assert.match(insertMissing, /AND NOT EXISTS/);
  assert.match(insertMissing, /SELECT r\.id, NULL, 'append', NULL/);
  assert.match(insertMissing, /rc\.project_id IS NULL/);
  const align = alignUncustomizedBuiltinRoleConfigsSql();
  assert.match(align, /UPDATE role_configs rc/);
  assert.match(align, /rc\.project_id IS NULL/);
  assert.match(align, /r\.builtin = true/);
  assert.match(align, /rc\.instructions_mode = 'append'/);
  assert.doesNotMatch(align, /SET instructions_markdown/);
  const roleDesc = agentRoleDescriptionOverwriteSql(body);
  assert.equal(roleDesc.length, 3);
  assert.match(roleDesc[0] ?? "", /WHERE name = 'verify'/);
  assert.match(roleDesc[1] ?? "", /WHERE name = 'report'/);
  assert.match(roleDesc[2] ?? "", /WHERE name = 'goal_dispatcher'/);
  const moduleUpdate = roleConfigModuleBackfillSql(body);
  assert.match(moduleUpdate, /modules_json = '\[\]'::jsonb/);
  assert.match(moduleUpdate, /vuln-definitions/);
  assert.match(moduleUpdate, /project_id IS NULL/);
});

test("rebuild plan treats catalog tables as baseline-owned when source is empty", () => {
  assert.equal(CATALOG_TABLES.has("role_configs"), true);
  assert.equal(CATALOG_TABLES.has("projects"), false);
  const manifest = parseTableManifest(
    `CREATE TABLE schema_meta (id text, version int);
     CREATE TABLE projects (id uuid);
     CREATE TABLE role_configs (id uuid);`,
  );
  assert.equal(manifest.has("schema_meta"), true);
  assert.equal(SCHEMA_VERSION, 124);
  const dataLayerBackfill = legacyRuntimeDataLayersBackfillSql();
  assert.match(dataLayerBackfill, /UPDATE runtime_data_layers/);
  assert.match(dataLayerBackfill, /SET enabled = true/);
  assert.match(dataLayerBackfill, /'trivy-db', 'osv-db'/);
  assert.match(dataLayerBackfill, /AND enabled = false/);
});

test("first-hop role instruction backfill uses exact source version map and falls back to replace conservatively", () => {
  const from106 = firstHopBuiltinRoleInstructionsBackfillSql(106);
  assert.equal(from106.length, 3);
  assert.match(from106[0] ?? "", /instructions_mode = 'append'/);
  assert.match(from106[0] ?? "", /acknowledged_builtin_sha256 = NULL/);
  assert.match(from106[0] ?? "", /= ''/);
  assert.match(from106[1] ?? "", /instructions_mode = 'append'/);
  assert.match(from106[1] ?? "", /instructions_markdown = NULL/);
  assert.match(from106[1] ?? "", /encode\(sha256\(convert_to\(/);
  assert.match(from106[2] ?? "", /instructions_mode = 'replace'/);
  assert.match(from106[2] ?? "", /acknowledged_builtin_sha256 = NULL/);
  assert.doesNotMatch(from106[2] ?? "", /instructions_markdown = NULL/);
  assert.doesNotMatch(from106[2] ?? "", /NOT EXISTS/);

  const fromUnknown = firstHopBuiltinRoleInstructionsBackfillSql(null);
  assert.equal(fromUnknown.length, 2);
  assert.match(fromUnknown[0] ?? "", /instructions_mode = 'append'/);
  assert.match(fromUnknown[1] ?? "", /instructions_mode = 'replace'/);
  assert.doesNotMatch(fromUnknown[1] ?? "", /expected\.source_sha256/);

  const fromUnverified = firstHopBuiltinRoleInstructionsBackfillSql(99);
  assert.equal(fromUnverified.length, 2);
  assert.match(fromUnverified[0] ?? "", /instructions_mode = 'append'/);
  assert.match(fromUnverified[1] ?? "", /instructions_mode = 'replace'/);
});

/** 基线 CREATE TABLE 里声明了 serial / IDENTITY 的列（information_schema 投影）。 */
function ownedSequenceDeclarations(schemaSql: string): Array<{
  table: string;
  column: string;
  kind: "serial" | "identity";
}> {
  const found: Array<{ table: string; column: string; kind: "serial" | "identity" }> = [];
  const tableRe = /CREATE TABLE (\w+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = tableRe.exec(schemaSql))) {
    const table = match[1] ?? "";
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < schemaSql.length; i += 1) {
      const ch = schemaSql[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) continue;
    for (const raw of schemaSql.slice(open + 1, close).split("\n")) {
      const line = raw.replace(/--.*$/, "").trim().replace(/,$/, "");
      if (!line || /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i.test(line)) continue;
      const col = /^(\w+)\s+(.+)$/.exec(line);
      if (!col) continue;
      const column = col[1] ?? "";
      const rest = col[2] ?? "";
      if (/\bGENERATED\s+(?:ALWAYS|BY DEFAULT)\s+AS\s+IDENTITY\b/i.test(rest)) {
        found.push({ table, column, kind: "identity" });
      } else if (/\b(?:BIGSERIAL|SMALLSERIAL|SERIAL)\b/i.test(rest)) {
        found.push({ table, column, kind: "serial" });
      }
    }
  }
  return found;
}

function catalogForDeclaration(table: string, column: string, kind: "serial" | "identity") {
  return kind === "identity"
    ? { isIdentity: "YES", columnDefault: null }
    : { isIdentity: "NO", columnDefault: `nextval('${table}_${column}_seq'::regclass)` };
}

test("owned sequence reset includes bigserial nextval defaults and IDENTITY", () => {
  assert.equal(
    isOwnedSequenceColumn({
      isIdentity: "NO",
      columnDefault: "nextval('events_id_seq'::regclass)",
    }),
    true,
  );
  assert.equal(
    isOwnedSequenceColumn({
      isIdentity: "YES",
      columnDefault: null,
    }),
    true,
  );
  assert.equal(
    isOwnedSequenceColumn({
      isIdentity: "NO",
      columnDefault: null,
    }),
    false,
  );
  assert.equal(
    isOwnedSequenceColumn({
      isIdentity: "NO",
      columnDefault: "now()",
    }),
    false,
  );
  const sql = ownedSequenceResetSql("events", "id");
  const lookup = ownedSequenceLookupSql("events", "id");
  const maxSql = ownedSequenceMaxSql("events", "id");
  assert.equal(maxSql, '(SELECT MAX("id") FROM public."events")');
  assert.match(lookup, /tbl_ns\.nspname = 'public'/);
  assert.match(lookup, /seq_ns\.nspname = 'public'/);
  assert.match(lookup, /dep\.deptype IN \('a', 'i'\)/);
  assert.doesNotMatch(lookup, /pg_get_serial_sequence/);
  assert.match(sql, /setval\(\(/);
  assert.match(sql, /GREATEST\(COALESCE\(\(SELECT MAX\("id"\) FROM public\."events"\), 1\), 1\)/);
  assert.match(sql, /\(SELECT MAX\("id"\) FROM public\."events"\) IS NOT NULL/);
  assert.doesNotMatch(sql, /pg_get_serial_sequence/);
  assert.equal(ownedSequenceSetvalIsCalled(null), false);
  assert.equal(ownedSequenceSetvalIsCalled(1), true);
  assert.equal(ownedSequenceSetvalIsCalled(42), true);
});

test("schema baseline serial and IDENTITY primary keys are all in the rebuild reset set", async () => {
  const body = await readFile(SCHEMA_FILE, "utf8");
  const declared = ownedSequenceDeclarations(body);
  assert.deepEqual(
    declared,
    [
      { table: "events", column: "id", kind: "serial" },
      { table: "audit_logs", column: "id", kind: "identity" },
      { table: "device_events", column: "id", kind: "serial" },
    ],
  );
  for (const item of declared) {
    assert.equal(
      isOwnedSequenceColumn(catalogForDeclaration(item.table, item.column, item.kind)),
      true,
      `${item.table}.${item.column} (${item.kind}) must be reset after rebuild`,
    );
  }
});

test("owned sequence reset is over all public base tables after official seeds", async () => {
  const source = await readFile(new URL("./schema-rebuild.ts", import.meta.url), "utf8");
  assert.match(source, /await ensureOfficialSeeds\(db, schemaSql\);\s*\n\s*await reconcileOwnedSequences\(db\);/);
  assert.match(source, /await assertOwnedSequencesAligned\(db\);/);
  assert.doesNotMatch(source, /resetOwnedSequences\(db, copiedTables\)/);
  assert.doesNotMatch(source, /pg_get_serial_sequence/);
});

test("Finding backup restore uses private connection environment and redacts child-process failures", async () => {
  const { restoreFindingSourceBackup } = await import("./schema-rebuild-finding-fixture.js");
  const target = new URL("postgres://fixture-user:fixture%3Asecret@127.0.0.1:55471/fixture-backup?sslmode=require");
  let called = false;
  restoreFindingSourceBackup(target, "/tmp/fixture.dump", (command, args, options) => {
    called = true;
    assert.equal(command, "pg_restore");
    assert.deepEqual(args, ["--exit-on-error", "--dbname", "fixture-backup", "/tmp/fixture.dump"]);
    assert.equal(options.env?.PGHOST, "127.0.0.1");
    assert.equal(options.env?.PGPORT, "55471");
    assert.equal(options.env?.PGUSER, "fixture-user");
    assert.equal(options.env?.PGPASSWORD, "fixture:secret");
    assert.equal(options.env?.PGSSLMODE, "require");
    assert.equal(options.stdio, "pipe");
    assert.equal(options.timeout, 30_000);
  });
  assert.equal(called, true);
  assert.throws(() => restoreFindingSourceBackup(target, "/tmp/fixture.dump", () => {
    throw Object.assign(new Error(`Command failed: ${target}`), { stderr: "fixture:secret", stdout: "fixture-user" });
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /backup restore failed/);
    assert.doesNotMatch(error.message, /fixture|postgres:\/\//);
    assert.equal(error.cause, undefined);
    assert.deepEqual(Object.keys(error), []);
    return true;
  });
});

test("CI dump and restore clients are pinned to the PostgreSQL 16 service", async () => {
  const workflow = await readFile(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  // #972: the serial `gate` job is now four bounded shards. Every shard that
  // starts the PostgreSQL service must still pin the PG16 client, so assert the
  // DB-bearing shards instead of one monolithic job name.
  for (const shard of ["gate-db-core", "gate-db-domain", "gate-e2e"]) {
    assert.match(
      workflow,
      new RegExp(`\\n  ${shard}:\\n    runs-on: ubuntu-24\\.04`),
      `${shard} must run on the pinned Ubuntu image`,
    );
  }
  assert.match(workflow, /image: postgres:16-alpine/);
  assert.match(workflow, /apt-get install -y postgresql-client-16\b/);
  assert.match(workflow, /echo "\/usr\/lib\/postgresql\/16\/bin" >> "\$GITHUB_PATH"/);
  assert.doesNotMatch(workflow, /apt-get install -y postgresql-client\s*$/m);
});


test("CI uses installed PG16 without apt and rejects mismatched clients", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const workflow = await readFile(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  // After the #972 split this step may be followed directly by another step
  // (no blank line), so end the capture at the next step marker or blank line.
  const block = workflow.match(/      - name: Select PostgreSQL 16 client[^\n]*\n        run: \|\n([\s\S]*?)(?=\n      - |\n\n)/);
  assert.ok(block, "execute the actual CI setup script");
  const directory = await mkdtemp(join(tmpdir(), "deepsonar-pg16-setup-"));
  try {
    const script = block[1].split("\n").map(line => line.slice(10)).join("\n")
      .replaceAll("/usr/lib/postgresql/16/bin", directory);
    const pathFile = join(directory, "github-path");
    const aptMarker = join(directory, "apt-called");
    await writeFile(join(directory, "pg_dump"), '#!/bin/sh\necho "pg_dump (PostgreSQL) 16.15"\n', { mode: 0o755 });
    await writeFile(join(directory, "pg_restore"), '#!/bin/sh\necho "pg_restore (PostgreSQL) 16.15"\n', { mode: 0o755 });
    await writeFile(join(directory, "sudo"), `#!/bin/sh\ntouch "${aptMarker}"\nexit 19\n`, { mode: 0o755 });
    const run = () => spawnSync("bash", ["-e", "-c", script], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, GITHUB_PATH: pathFile },
    });
    assert.equal(run().status, 0);
    assert.equal((await readFile(pathFile, "utf8")).trim(), directory);
    await assert.rejects(readFile(aptMarker), { code: "ENOENT" });
    await writeFile(join(directory, "pg_restore"), '#!/bin/sh\necho "pg_restore (PostgreSQL) 17.1"\n', { mode: 0o755 });
    assert.notEqual(run().status, 0, "existing but wrong-major tools must not pass");
    await assert.rejects(readFile(aptMarker), { code: "ENOENT" });
    await rm(join(directory, "pg_restore"));
    assert.notEqual(run().status, 0, "missing tools try installation and fail closed when installation fails");
    assert.equal(await readFile(aptMarker, "utf8"), "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("#1569 official skill source backfill runs as one atomic DO block without extra COMMIT and matches canonical aliases", () => {
  const sql = officialSkillSourceIdentityBackfillSql();
  assert.match(sql, /^DO \$\$/);
  assert.match(sql, /END \$\$;$/);
  assert.doesNotMatch(sql, /\bCOMMIT\b/i, "must not issue standalone COMMIT outside baseline publication (#1002)");
  assert.match(sql, new RegExp(`WHERE id = '${OFFICIAL_SKILL_SOURCE_ID}'`));
  assert.match(sql, /AND repo_url = 'https:\/\/github\.com\/SummerSec\/DeepSonar-Skills\.git'/);
  assert.match(sql, /RETURNING trust_status, enabled INTO legacy_trust, legacy_enabled;/);
  assert.match(sql, /IF NOT FOUND THEN\s+RETURN;\s+END IF;/);
  assert.match(sql, new RegExp(`WHERE s\\.id = '${DEEPSONAR_SKILLS_SOURCE_ID}'`));
  assert.match(sql, /inherited_enabled := \(inherited_trust = 'trusted' AND legacy_enabled IS TRUE\);/);
  assert.match(sql, /inherited_auto_update := CASE WHEN inherited_enabled THEN 'on' ELSE 'default' END;/);
  assert.match(sql, /ON CONFLICT DO NOTHING\s+RETURNING id INTO inserted_id;/);
  assert.match(sql, /IF inserted_id IS NOT NULL THEN/);
  assert.match(sql, new RegExp(`SELECT project_id, '${DEEPSONAR_SKILLS_SOURCE_ID}', false`));
  assert.match(sql, new RegExp(`WHERE skill_source_id = '${OFFICIAL_SKILL_SOURCE_ID}' AND enabled = false`));
  assert.match(sql, /ON CONFLICT \(project_id, skill_source_id\) DO NOTHING;/);

  const canonicalUrlRe = new RegExp(OFFICIAL_SKILLS_CANONICAL_URL_PATTERN);
  const matchesAlias = (url: string) => canonicalUrlRe.test(url.trim().toLowerCase());
  assert.equal(matchesAlias("https://github.com/SummerSec/DeepSonar-Skills.git"), true);
  assert.equal(matchesAlias("https://GITHUB.COM/summersec/deepsonar-skills/"), true);
  assert.equal(matchesAlias("https://github.com:443/SummerSec/DeepSonar-Skills"), true);
  assert.equal(matchesAlias("  https://github.com:443/SummerSec/DeepSonar-Skills.git///  "), true);
  assert.equal(matchesAlias("https://github.com/SummerSec/DeepSonar.git"), false);
  assert.equal(matchesAlias("https://127.0.0.1/SummerSec/DeepSonar-Skills.git"), false);
  assert.equal(matchesAlias("https://github.com/SummerSec/DeepSonar-Skills.git?x=1"), false);
  assert.equal(matchesAlias("https://user@github.com/SummerSec/DeepSonar-Skills.git"), false);
  assert.equal(matchesAlias("http://github.com/SummerSec/DeepSonar-Skills.git"), false);
});

test("#1589 legacy plan_objective backfill runs as one atomic DO block without extra COMMIT and guards exact pre-v91 keys", () => {
  const sql = legacyPlanObjectiveBackfillSql();
  assert.match(sql, /^DO \$\$/);
  assert.match(sql, /END \$\$;$/);
  assert.doesNotMatch(sql, /\bCOMMIT\b/i, "must not issue standalone COMMIT outside baseline publication (#1002)");
  assert.match(sql, /UPDATE canvases/);
  assert.match(sql, /UPDATE canvas_nodes/);
  assert.match(sql, /WHERE node_type = 'root'/);
  assert.match(sql, /'\{"origin":"user","require_operator_attestation":true\}'::jsonb/);
  assert.match(sql, /NOT \(\(target_json->'plan_objective'\) \? 'origin'\)/);
  assert.match(sql, /NOT \(\(target_json->'plan_objective'\) \? 'require_operator_attestation'\)/);
  for (const key of LEGACY_PLAN_OBJECTIVE_KEYS) {
    assert.ok(sql.includes(`'${key}'`), `backfill predicate must check pre-v91 key ${key}`);
  }
  assert.match(sql, /-\s*ARRAY\[[^\]]+\]\)\s*=\s*'\{\}'::jsonb/);
});

test("#1598 legacy credential model_catalog_json backfill strips retired CLIs without extra COMMIT or widening empty arrays", () => {
  const sql = legacyCredentialModelCatalogBackfillSql();
  assert.match(sql, /^UPDATE credentials c\b/);
  assert.doesNotMatch(sql, /\bCOMMIT\b/i, "must stay within rebuild transaction boundary");
  for (const retired of LEFTOVER_AGENT_CLIS) {
    assert.ok(sql.includes(`'${retired}'`), `backfill SQL must strip retired CLI ${retired}`);
  }
  assert.match(sql, /'\{\s*compatible_agent_clis\s*\}'/);
  assert.match(sql, /'\[\]'::jsonb/);
  assert.doesNotMatch(sql, /\["pi",\s*"dsh"\]/, "retired-only entries must normalize to [], never all CLIs");
});

test("parseGeneratedColumns detects stored generated columns and excludes IDENTITY columns", async () => {
  const body = await readFile(SCHEMA_FILE, "utf8");
  const generated = parseGeneratedColumns(body);
  assert.deepEqual(
    [...(generated.get("jobs") ?? [])].sort(),
    ["runtime_image_version_id", "skill_observability_meta_json"],
  );
  assert.equal(generated.has("audit_logs"), false);
});

test("waiting_human v2 maintenance gate exempts gatewayUsageAwaitingVerification only when required ledger/effect columns exist", async () => {
  const source = await readFile(new URL("./schema-rebuild.ts", import.meta.url), "utf8");
  assert.match(source, /GATEWAY_USAGE_AWAITING_EXISTS_SQL/);
  assert.match(source, /GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS/);
  assert.match(source, /GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS/);
  assert.match(source, /sourceColumns\.get\("job_usage_ledger"\)\?\.columns/);
  assert.match(source, /e\.status<>'settled' AND NOT \$\{GATEWAY_USAGE_AWAITING_EXISTS_SQL\}/);
  assert.match(source, /SELECT 1 FROM job_attempt_effects WHERE job_id=j\.id AND status<>'settled'/);
});

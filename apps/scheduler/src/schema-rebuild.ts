import { assertRetiredQueueSource, retiredQueueTargetProjection } from "./schema-rebuild-queue-retirement.js";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { baselineTransactionBody, MIGRATE_LOCK_ID, parseTableManifest, runMigrations, SCHEMA_FILE, type MigrationConnection } from "./migration-runner.js";
import { assertOwnedSequencesAligned, preparePublicSearchPath, reconcileOwnedSequences } from "./owned-sequences.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import { capturePublicAcl, restorePublicSchemaAcl, restorePublicObjectAcl } from "./schema-rebuild-acl.js";
import { DEEPSONAR_SKILLS_SOURCE_ID, OFFICIAL_SKILL_SOURCE_ID } from "./domains/skill-source/official-catalog.js";

const execFileAsync = promisify(execFile);

/** In-database holding schema used while public is rebuilt from schema.sql. */
export const REBUILD_STAGING_SCHEMA = "deepsonar_rebuild_src";

/** Official catalog tables that schema.sql seeds. Empty sources keep the new baseline. */
export const CATALOG_TABLES = new Set([
  "agent_roles",
  "runtime_images",
  "runtime_data_layers",
  "global_settings",
  "role_configs",
]);

/** Never copy — the new baseline owns the current SCHEMA_VERSION. */
export const SKIP_COPY_TABLES = new Set(["schema_meta"]);

export type RebuildMode = "plan" | "apply";

export type RebuildOptions = {
  mode?: RebuildMode;
  force?: boolean;
  resetRoleIdentity?: boolean;
  keepStaging?: boolean;
  dump?: boolean;
  dumpDir?: string;
  terminateScheduler?: boolean;
  pgDumpCommand?: string[];
  schemaFile?: string;
  targetVersion?: number;
  now?: Date;
};

export type ColumnPlan = {
  table: string;
  copied: string[];
  dropped: string[];
  added: string[];
  identity: string[];
  action: "copy" | "keep-baseline" | "skip" | "new-empty";
  sourceRows: number;
};

export type RebuildPlan = {
  currentVersion: number | null;
  targetVersion: number;
  alreadyCurrent: boolean;
  unknownStructure: boolean;
  activeJobs: Array<{ id: string; status: string; type: string }>;
  droppedTables: string[];
  newTables: string[];
  tables: ColumnPlan[];
};

export type RebuildResult = {
  plan: RebuildPlan;
  applied: boolean;
  dumpPath: string | null;
  copiedTables: string[];
  warnings: string[];
};

type TableNameRow = { table_name: string };
type ColumnRow = { table_name: string; column_name: string; is_identity: string };
type CountRow = { count: number };
type VersionRow = { version: number };
type JobRow = { id: string; status: string; type: string };
type FkRow = { src: string; dst: string };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function quoteSqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function intersectColumns(source: Iterable<string>, target: Iterable<string>): string[] {
  const targetSet = new Set(target);
  return [...source].filter((column) => targetSet.has(column)).sort((left, right) => left.localeCompare(right));
}

export function topologicalCopyOrder(tables: string[], foreignKeys: Array<{ from: string; to: string }>): string[] {
  const tableSet = new Set(tables);
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const table of tables) {
    incoming.set(table, 0);
    outgoing.set(table, []);
  }
  for (const { from, to } of foreignKeys) {
    if (from === to || !tableSet.has(from) || !tableSet.has(to)) continue;
    outgoing.get(to)?.push(from);
    incoming.set(from, (incoming.get(from) ?? 0) + 1);
  }
  const ready = tables.filter((table) => (incoming.get(table) ?? 0) === 0).sort((left, right) => left.localeCompare(right));
  const ordered: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift();
    if (!current) break;
    ordered.push(current);
    for (const next of outgoing.get(current) ?? []) {
      const remaining = (incoming.get(next) ?? 0) - 1;
      incoming.set(next, remaining);
      if (remaining === 0) ready.push(next);
      ready.sort((left, right) => left.localeCompare(right));
    }
  }
  for (const table of tables) {
    if (!ordered.includes(table)) ordered.push(table);
  }
  return ordered;
}

export function buildCopyInsertSql(options: {
  table: string;
  columns: string[];
  identityColumns: string[];
  sourceSchema?: string;
  resetRoleIdentity?: boolean;
  retireQueueStops?: boolean;
}): string {
  if (options.columns.length === 0) {
    throw new Error(`table ${options.table} has no overlapping columns to copy`);
  }
  const sourceSchema = options.sourceSchema ?? REBUILD_STAGING_SCHEMA;
  const columns = [...options.columns].sort((left, right) => left.localeCompare(right));
  const quotedColumns = columns.map(quoteIdent).join(", ");
  const overriding = options.identityColumns.some((column) => columns.includes(column))
    ? " OVERRIDING SYSTEM VALUE"
    : "";
  const projection = options.resetRoleIdentity && options.table === "role_configs"
    ? columns.map((column) => column === "agent_cli" ? "NULL"
      : column === "model" ? 'CASE WHEN "project_id" IS NULL THEN "model" ELSE NULL END' : quoteIdent(column)).join(", ")
    : options.retireQueueStops && options.table === "canvases"
      ? columns.map((column) => column === "target_json"
        ? retiredQueueTargetProjection(quoteIdent(sourceSchema)) : `source.${quoteIdent(column)}`).join(", ")
      : quotedColumns;
  return (
    `INSERT INTO public.${quoteIdent(options.table)} (${quotedColumns})${overriding} ` +
    `SELECT ${projection} FROM ${quoteIdent(sourceSchema)}.${quoteIdent(options.table)}${options.retireQueueStops && options.table === "canvases" ? " AS source" : ""}`
  );
}

async function listBaseTables(db: MigrationConnection, schema: string): Promise<string[]> {
  const rows = await db<TableNameRow>`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = ${schema} AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `;
  return rows.map((row) => row.table_name);
}

async function readColumnMap(
  db: MigrationConnection,
  schema: string,
): Promise<Map<string, { columns: Set<string>; identity: Set<string> }>> {
  const rows = await db<ColumnRow>`
    SELECT table_name, column_name, is_identity
    FROM information_schema.columns
    WHERE table_schema = ${schema}
    ORDER BY table_name, ordinal_position
  `;
  const map = new Map<string, { columns: Set<string>; identity: Set<string> }>();
  for (const row of rows) {
    const current = map.get(row.table_name) ?? { columns: new Set<string>(), identity: new Set<string>() };
    current.columns.add(row.column_name);
    if (row.is_identity === "YES") current.identity.add(row.column_name);
    map.set(row.table_name, current);
  }
  return map;
}

async function countRows(db: MigrationConnection, schema: string, table: string): Promise<number> {
  const [row] = await db.unsafe(
    `SELECT count(*)::int AS count FROM ${quoteIdent(schema)}.${quoteIdent(table)}`,
  ) as CountRow[];
  return row?.count ?? 0;
}

async function readSchemaVersion(db: MigrationConnection): Promise<number | null> {
  const [exists] = await db<CountRow>`
    SELECT count(*)::int AS count
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'schema_meta'
  `;
  if (!exists || exists.count === 0) return null;
  const [meta] = await db<VersionRow>`SELECT version FROM schema_meta WHERE id = 'global'`;
  return meta && Number.isInteger(meta.version) ? meta.version : null;
}

async function readActiveJobs(db: MigrationConnection): Promise<RebuildPlan["activeJobs"]> {
  const [exists] = await db<CountRow>`
    SELECT count(*)::int AS count
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'jobs'
  `;
  if (!exists || exists.count === 0) return [];
  const [requests] = await db<CountRow>`SELECT count(*)::int AS count FROM information_schema.tables
    WHERE table_schema='public' AND table_name='human_requests'`;
  if(requests?.count) return db<JobRow>`SELECT j.id::text,j.status,j.type FROM jobs j
    WHERE j.status IN ('claimed','provisioning','running','waiting_human')
      AND (j.status<>'waiting_human' OR j.sandbox_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM human_requests r JOIN job_attempts a ON a.id=r.attempt_id AND a.job_id=r.job_id
        WHERE r.job_id=j.id AND r.status IN ('open','answered') AND r.resumed_at IS NULL
          -- v0.6.20 v1 has no per-file permissions and cannot be resumed by this target.
          -- Keep the original record unchanged and block maintenance instead of migrating it.
          AND r.manifest_json->'v' = '2'::jsonb
          AND r.checkpoint_status='ready' AND r.process_exited_at IS NOT NULL AND r.resources_released_at IS NOT NULL
          AND r.checkpoint_expires_at>clock_timestamp()
          AND a.status='interrupted' AND NOT a.cancel_requested
          AND a.attempt_no=(SELECT MAX(attempt_no) FROM job_attempts WHERE job_id=j.id)
          AND NOT EXISTS(SELECT 1 FROM job_attempt_effects WHERE job_id=j.id AND status<>'settled')
          AND NOT EXISTS(SELECT 1 FROM job_tokens WHERE job_id=j.id AND status='active')
          AND NOT EXISTS(SELECT 1 FROM job_capability_tokens WHERE job_id=j.id AND revoked_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM worker_sandbox_leases WHERE job_id=j.id::text)
          AND NOT EXISTS(SELECT 1 FROM device_leases WHERE job_id=j.id AND state IN ('pending','active'))))
    ORDER BY j.created_at`;
  return db<JobRow>`
    SELECT id::text, status, type
    FROM jobs
    WHERE status IN ('claimed', 'provisioning', 'running', 'waiting_human')
    ORDER BY created_at
  `;
}

export async function planSchemaRebuild(
  db: MigrationConnection,
  options: RebuildOptions = {},
): Promise<RebuildPlan> {
  const targetVersion = options.targetVersion ?? SCHEMA_VERSION;
  const schemaFile = options.schemaFile ?? SCHEMA_FILE;
  const expected = parseTableManifest(readFileSync(schemaFile, "utf8"));
  const sourceTables = await listBaseTables(db, "public");
  const sourceColumns = await readColumnMap(db, "public");
  assertRetiredQueueSource(sourceColumns, expected);
  const currentVersion = await readSchemaVersion(db);
  const activeJobs = await readActiveJobs(db);
  const sourceSet = new Set(sourceTables);
  const targetNames = [...expected.keys()];
  const droppedTables = sourceTables.filter((table) => !expected.has(table) && table !== "schema_migrations");
  const newTables = targetNames.filter((table) => !sourceSet.has(table));
  const tables: ColumnPlan[] = [];

  for (const table of targetNames) {
    if (SKIP_COPY_TABLES.has(table)) {
      tables.push({
        table,
        copied: [],
        dropped: [],
        added: [...(expected.get(table) ?? new Set())].sort(),
        identity: [],
        action: "skip",
        sourceRows: 0,
      });
      continue;
    }
    const targetCols = expected.get(table) ?? new Set<string>();
    const source = sourceColumns.get(table);
    if (!source) {
      tables.push({
        table,
        copied: [],
        dropped: [],
        added: [...targetCols].sort(),
        identity: [],
        action: "new-empty",
        sourceRows: 0,
      });
      continue;
    }
    const sourceRows = await countRows(db, "public", table);
    const copied = intersectColumns(source.columns, targetCols);
    const dropped = [...source.columns].filter((column) => !targetCols.has(column)).sort();
    const added = [...targetCols].filter((column) => !source.columns.has(column)).sort();
    const keepBaseline = CATALOG_TABLES.has(table) && sourceRows === 0;
    tables.push({
      table,
      copied,
      dropped,
      added,
      identity: [...source.identity].sort(),
      action: keepBaseline ? "keep-baseline" : "copy",
      sourceRows,
    });
  }

  return {
    currentVersion,
    targetVersion,
    alreadyCurrent: currentVersion === targetVersion,
    unknownStructure: currentVersion === null && sourceTables.length > 0,
    activeJobs,
    droppedTables,
    newTables,
    tables,
  };
}

async function readForeignKeys(db: MigrationConnection, schema: string): Promise<Array<{ from: string; to: string }>> {
  const rows = await db<FkRow>`
    SELECT
      c.conrelid::regclass::text AS src,
      c.confrelid::regclass::text AS dst
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f' AND n.nspname = ${schema}
  `;
  return rows.map((row) => ({
    from: row.src.includes(".") ? row.src.split(".").pop() ?? row.src : row.src,
    to: row.dst.includes(".") ? row.dst.split(".").pop() ?? row.dst : row.dst,
  }));
}

function extractStatement(schemaSql: string, startMarker: string, endMarker: string): string {
  const start = schemaSql.indexOf(startMarker);
  if (start < 0) throw new Error(`schema.sql is missing statement starting with ${startMarker}`);
  const end = schemaSql.indexOf(endMarker, start);
  if (end < 0) throw new Error(`schema.sql is missing terminator ${endMarker} for ${startMarker}`);
  return schemaSql.slice(start, end + endMarker.length);
}

export function officialCatalogBackfillSql(schemaSql: string): string[] {
  return [
    extractStatement(
      schemaSql,
      "INSERT INTO runtime_images (image_key, name, description, publisher, source_url, source_kind, official, project_opt_in, enabled) VALUES",
      "ON CONFLICT (image_key) DO NOTHING;",
    ),
    extractStatement(
      schemaSql,
      "INSERT INTO runtime_data_layers (layer_key, name, tool_name, description, enabled) VALUES",
      "ON CONFLICT (layer_key) DO NOTHING;",
    ),
    extractStatement(
      schemaSql,
      "INSERT INTO agent_roles (name, title, description, builtin, kind, ui_color) VALUES",
      "ON CONFLICT (name) DO NOTHING;",
    ),
    extractStatement(
      schemaSql,
      "INSERT INTO global_settings (id, rules_json) VALUES (",
      "ON CONFLICT DO NOTHING;",
    ),
  ];
}

/** #648: overwrite drifted builtin global role prompts from schema seed, then insert missing. */
export function roleConfigBackfillSql(schemaSql: string): string[] {
  const original = extractStatement(
    schemaSql.replace(/\r\n/g, "\n"),
    "INSERT INTO role_configs (role_id, agent_cli, instructions_markdown, runtime_image_key)",
    "WHERE r.builtin = true;",
  );
  const insertMissing = original.replace(
    /WHERE r\.builtin = true;$/,
    `WHERE r.builtin = true
  AND NOT EXISTS (
    SELECT 1 FROM role_configs rc
    WHERE rc.role_id = r.id AND rc.project_id IS NULL
  );`,
  );
  const overwrite = original
    .replace(
      "INSERT INTO role_configs (role_id, agent_cli, instructions_markdown, runtime_image_key)\nSELECT r.id, NULL, templates.instructions,\n       CASE\n         WHEN r.name = 'test' THEN 'deepsonar-kali-minimal'\n         WHEN r.name = 'audit' THEN 'deepsonar-audit'\n         ELSE NULL\n       END\nFROM agent_roles r\nJOIN (VALUES",
      `UPDATE role_configs rc
SET instructions_markdown = templates.instructions,
    updated_at = now()
FROM agent_roles r
JOIN (VALUES`,
    )
    .replace(
      /\) AS templates\(name, instructions\) ON templates\.name = r\.name\nWHERE r\.builtin = true;$/,
      `) AS templates(name, instructions) ON templates.name = r.name
WHERE rc.role_id = r.id
  AND rc.project_id IS NULL
  AND r.builtin = true;`,
    );
  if (overwrite === original) {
    throw new Error("roleConfigBackfillSql failed to build prompt overwrite UPDATE from schema.sql");
  }
  return [overwrite, insertMissing];
}

/** #648: re-apply builtin system role descriptions after catalog insert. */
export function agentRoleDescriptionOverwriteSql(schemaSql: string): string[] {
  const startMarker = "-- 覆盖内置系统角色描述";
  const start = schemaSql.indexOf(startMarker);
  if (start < 0) return [];
  const end = schemaSql.indexOf("-- 首次建库内置一组可编辑的长期指令模板", start);
  if (end < 0) return [];
  const block = schemaSql.slice(start, end);
  return [...block.matchAll(/UPDATE agent_roles SET[\s\S]*?WHERE name = '[^']+' AND builtin = true;/g)].map(
    (m) => m[0]!,
  );
}

/** Remove the former implicit audit/review business Skill binding once. */
export function roleConfigModuleBackfillSql(_schemaSql: string): string {
  return `UPDATE role_configs
SET modules_json = '[]'::jsonb,
    version = version + 1,
    updated_at = now()
WHERE project_id IS NULL
  AND modules_json = '["f150e774-d237-57e4-847c-4800722f88ee:vuln-definitions"]'::jsonb;`;
}

const OFFICIAL_BUILTIN_REPO_URL = "https://github.com/SummerSec/DeepSonar.git";
const OFFICIAL_SKILLS_SOURCE_NAME = "DeepSonar-Skills";
const OFFICIAL_SKILLS_REPO_URL = "https://github.com/SummerSec/DeepSonar-Skills.git";
const OFFICIAL_SKILLS_BRANCH = "main";
const OFFICIAL_SKILLS_CANONICAL_IDENTITY = "https://github.com/summersec/deepsonar-skills\nmain";

/** 判定 (repo_url, branch) 是否与 DeepSonar-Skills.git main 的规范身份一致（纯函数，避免引入 db.ts）。 */
export function isDeepSonarSkillsCanonicalSource(repoUrl: unknown, branch: unknown): boolean {
  if (typeof repoUrl !== "string" || typeof branch !== "string") return false;
  try {
    const url = new URL(repoUrl.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return false;
    let pathname = url.pathname.replace(/\/+$/, "");
    if (url.hostname === "github.com") pathname = pathname.replace(/\.git$/i, "").toLowerCase();
    const ref = branch.replace(/^refs\/heads\//, "");
    return `${url.origin}${pathname}\n${ref}` === OFFICIAL_SKILLS_CANONICAL_IDENTITY;
  } catch {
    return false;
  }
}

/** #1569: decouple legacy f150... builtin official catalog identity from DeepSonar-Skills.git during rebuild without changing trust/enabled/deletion state. */
export function officialSkillSourceIdentityBackfillSql(): string {
  return `UPDATE skill_sources
SET name = CASE WHEN name = 'DeepSonar-Skills' AND NOT EXISTS (SELECT 1 FROM skill_sources s2 WHERE s2.name = 'DeepSonar-Builtin' AND s2.id <> skill_sources.id) THEN 'DeepSonar-Builtin' ELSE name END,
    repo_url = '${OFFICIAL_BUILTIN_REPO_URL}'
WHERE id = '${OFFICIAL_SKILL_SOURCE_ID}' AND repo_url = '${OFFICIAL_SKILLS_REPO_URL}' AND branch = '${OFFICIAL_SKILLS_BRANCH}'
RETURNING id, trust_status, enabled;`;
}

/** 将旧内置源（f150...）上的项目级停用记录同步复制到新拆分的 DeepSonar-Skills（f250...）源。 */
export function officialSkillsSourceProjectDisableCopySql(): string {
  return `INSERT INTO project_skill_sources (project_id, skill_source_id, enabled)
SELECT project_id, '${DEEPSONAR_SKILLS_SOURCE_ID}', false
FROM project_skill_sources
WHERE skill_source_id = '${OFFICIAL_SKILL_SOURCE_ID}' AND enabled = false
ON CONFLICT (project_id, skill_source_id) DO NOTHING;`;
}

/** 推导拆分后 DeepSonar-Skills 源的信任、启用与自动更新配置，不重新打开管理员停用或隔离的源。 */
export function resolveSplitDeepSonarSkillsSeed(legacy: {
  trust_status: unknown;
  enabled: unknown;
}): { trust_status: "trusted" | "disabled" | "quarantined"; enabled: boolean; auto_update: "on" | "default" } {
  const trust_status =
    legacy.trust_status === "trusted" || legacy.trust_status === "disabled" || legacy.trust_status === "quarantined"
      ? legacy.trust_status
      : "disabled";
  const enabled = trust_status === "trusted" && legacy.enabled === true;
  return { trust_status, enabled, auto_update: enabled ? "on" : "default" };
}

/**
 * #1569 旧库升级补建：重建拷贝旧表会覆盖 schema 89 的双官方源种子。
 * 仅当本次重建确实将旧内置源（f150...）从 DeepSonar-Skills.git 解耦为 DeepSonar.git 时，
 * 才原子补建独立业务源 DeepSonar-Skills（f250...）并继承平台与项目级停用状态；
 * 已删除旧内置源或已完成解耦（schema >= 89）的库不会复活任何已删源。
 */
export async function backfillOfficialSkillSources(db: MigrationConnection): Promise<{
  decoupledBuiltin: boolean;
  insertedSkillsSource: boolean;
}> {
  await db.unsafe("BEGIN");
  try {
    const decoupled = (await db.unsafe(officialSkillSourceIdentityBackfillSql())) as Array<{
      id: string;
      trust_status: unknown;
      enabled: unknown;
    }>;
    const legacy = Array.isArray(decoupled) ? decoupled[0] : undefined;
    if (!legacy) {
      await db.unsafe("COMMIT");
      return { decoupledBuiltin: false, insertedSkillsSource: false };
    }

    const existing = await db<{ id: string; name: string; repo_url: string; branch: string }>`
      SELECT id, name, repo_url, branch FROM skill_sources
    `;
    const conflict = existing.some(
      (row) =>
        String(row.id).toLowerCase() === DEEPSONAR_SKILLS_SOURCE_ID
        || row.name === OFFICIAL_SKILLS_SOURCE_NAME
        || isDeepSonarSkillsCanonicalSource(row.repo_url, row.branch),
    );
    if (conflict) {
      await db.unsafe("COMMIT");
      return { decoupledBuiltin: true, insertedSkillsSource: false };
    }

    const seed = resolveSplitDeepSonarSkillsSeed(legacy);
    const inserted = await db<{ id: string }>`
      INSERT INTO skill_sources (id, name, repo_url, branch, trust_status, enabled, auto_update)
      VALUES (
        ${DEEPSONAR_SKILLS_SOURCE_ID},
        ${OFFICIAL_SKILLS_SOURCE_NAME},
        ${OFFICIAL_SKILLS_REPO_URL},
        ${OFFICIAL_SKILLS_BRANCH},
        ${seed.trust_status},
        ${seed.enabled},
        ${seed.auto_update}
      )
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    if (inserted.length > 0) {
      await db.unsafe(officialSkillsSourceProjectDisableCopySql());
    }
    await db.unsafe("COMMIT");
    return { decoupledBuiltin: true, insertedSkillsSource: inserted.length > 0 };
  } catch (error) {
    try {
      await db.unsafe("ROLLBACK");
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "official skill source backfill failed and its transaction could not be rolled back",
      );
    }
    throw error;
  }
}

async function ensureOfficialSeeds(db: MigrationConnection, schemaSql: string): Promise<void> {
  for (const statement of officialCatalogBackfillSql(schemaSql)) {
    await db.unsafe(statement);
  }
  for (const statement of agentRoleDescriptionOverwriteSql(schemaSql)) {
    await db.unsafe(statement);
  }
  for (const statement of roleConfigBackfillSql(schemaSql)) {
    await db.unsafe(statement);
  }
  await db.unsafe(roleConfigModuleBackfillSql(schemaSql));
  await backfillOfficialSkillSources(db);
}

async function movePublicTablesToStaging(db: MigrationConnection): Promise<string[]> {
  await db.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(REBUILD_STAGING_SCHEMA)} CASCADE`);
  await db.unsafe(`CREATE SCHEMA ${quoteIdent(REBUILD_STAGING_SCHEMA)}`);
  const tables = await listBaseTables(db, "public");
  for (const table of tables) {
    await db.unsafe(
      `ALTER TABLE public.${quoteIdent(table)} SET SCHEMA ${quoteIdent(REBUILD_STAGING_SCHEMA)}`,
    );
  }
  return tables;
}

async function recreatePublicSchema(db: MigrationConnection): Promise<void> {
  await db.unsafe("DROP EXTENSION IF EXISTS pg_trgm CASCADE");
  await db.unsafe("DROP SCHEMA public CASCADE");
  await db.unsafe("CREATE SCHEMA public");
  await preparePublicSearchPath(db);
}

async function maybeDump(options: RebuildOptions, warnings: string[]): Promise<string | null> {
  if (options.dump === false) return null;
  const stamp = (options.now ?? new Date()).toISOString().replaceAll(":", "").replaceAll(".", "");
  const dumpDir = path.resolve(options.dumpDir ?? path.join(process.cwd(), "data", "backups"));
  mkdirSync(dumpDir, { recursive: true });
  const dumpPath = path.join(dumpDir, `deepsonar-pre-rebuild-${stamp}.dump`);
  const command = options.pgDumpCommand ?? ["pg_dump"];
  const databaseUrl = process.env.DATABASE_URL ?? "postgres://deepsonar:deepsonar@localhost:5432/deepsonar";
  try {
    const [bin, ...prefixArgs] = command;
    await execFileAsync(bin, [...prefixArgs, "--format=custom", "--file", dumpPath, "--dbname", databaseUrl], {
      windowsHide: true,
    });
    return dumpPath;
  } catch (hostError) {
    const container = process.env.DEEPSONAR_POSTGRES_CONTAINER ?? "deepsonar-postgres-1";
    try {
      const remote = "/tmp/deepsonar-rebuild.dump";
      await execFileAsync("docker", [
        "exec",
        container,
        "pg_dump",
        "-U",
        "deepsonar",
        "-d",
        "deepsonar",
        "--format=custom",
        "--file",
        remote,
      ], { windowsHide: true });
      await execFileAsync("docker", ["cp", `${container}:${remote}`, dumpPath], { windowsHide: true });
      warnings.push(`host pg_dump unavailable; dumped via docker exec ${container}`);
      return dumpPath;
    } catch (dockerError) {
      warnings.push(
        `pg_dump 不可用，仅保留库内 ${REBUILD_STAGING_SCHEMA} 直到成功结束：${errorMessage(hostError)}; docker: ${errorMessage(dockerError)}`,
      );
      return null;
    }
  }
}

async function terminateSchedulerBackends(db: MigrationConnection): Promise<number> {
  const rows = await db<{ pid: number }>`
    SELECT pid
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND application_name = 'deepsonar-scheduler'
  `;
  for (const row of rows) {
    await db`SELECT pg_terminate_backend(${row.pid})`;
  }
  return rows.length;
}

export async function rebuildSchemaToLatest(
  db: MigrationConnection,
  options: RebuildOptions = {},
): Promise<RebuildResult> {
  const mode = options.mode ?? "apply";
  const targetVersion = options.targetVersion ?? SCHEMA_VERSION;
  const schemaFile = options.schemaFile ?? SCHEMA_FILE;
  const schemaSql = readFileSync(schemaFile, "utf8");
  // Reject an unsupported transaction wrapper before moving any source table.
  baselineTransactionBody(schemaSql);
  const warnings: string[] = options.resetRoleIdentity
    ? ["explicit role identity reset: CLI preferences and project models will not be copied; reconfigure after rebuild"] : [];
  const plan = await planSchemaRebuild(db, options);

  if (plan.unknownStructure && !options.force) {
    throw new Error("database has an unknown structure; pass --force to rebuild from schema.sql without copying");
  }
  if (plan.activeJobs.length > 0 && !options.force) {
    const preview = plan.activeJobs
      .slice(0, 8)
      .map((job) => `${job.type}:${job.id.slice(0, 8)}=${job.status}`)
      .join(", ");
    throw new Error(
      `refusing to rebuild while ${plan.activeJobs.length} job(s) are active (${preview}). ` +
        "Stop the Scheduler and wait for jobs to settle, or pass --force",
    );
  }
  if (plan.alreadyCurrent && !options.force) {
    return { plan, applied: false, dumpPath: null, copiedTables: [], warnings: ["schema already at the current version"] };
  }
  if (mode === "plan") {
    return { plan, applied: false, dumpPath: null, copiedTables: [], warnings };
  }

  // #757: pre-v60 CLI values have no provenance (seed and explicit choices look
  // identical). Never promote them to explicit preferences through column copy.
  // Operators must explicitly opt into discarding obsolete identity fields.
  if ((plan.currentVersion === null || plan.currentVersion < 60) && targetVersion >= 60
      && plan.tables.some((table) => table.table === "role_configs" && table.action === "copy")) {
    const identityColumns = plan.tables.find((table) => table.table === "role_configs")!.copied;
    if (!["agent_cli", "model", "project_id"].every((column) => identityColumns.includes(column))) {
      throw new Error("role_config_identity_review_required: unknown RoleConfig structure cannot safely reset identity");
    }
    const [identity] = await db<{ count: number }>`SELECT count(*)::int AS count FROM role_configs
      WHERE agent_cli IS NOT NULL OR (project_id IS NOT NULL AND model IS NOT NULL)`;
    if (Number(identity?.count ?? 0) > 0 && !options.resetRoleIdentity) {
      throw new Error("role_config_identity_review_required: pre-v60 CLI preferences have unknown provenance; " +
        "review and explicitly choose --reset-role-identity to discard old CLI/project model preferences during copy, " +
        "then reconfigure global CLI preferences; --force cannot bypass this check");
    }
  }

  const acl = await capturePublicAcl(db);
  if (options.terminateScheduler !== false) {
    const terminated = await terminateSchedulerBackends(db);
    if (terminated > 0) warnings.push(`terminated ${terminated} deepsonar-scheduler connection(s)`);
  }

  const dumpPath = await maybeDump(options, warnings);
  if (options.resetRoleIdentity && !dumpPath && !options.keepStaging) {
    throw new Error("role identity reset requires a successful backup or explicit --keep-staging");
  }
  const sourceTables = await movePublicTablesToStaging(db);
  await recreatePublicSchema(db);
  await restorePublicSchemaAcl(db, acl);
  // Publish recreated objects and their narrowed ACLs in one transaction;
  // broad defaults must never authorize persistent DDL on historical objects.
  const applied = await runMigrations(db, {
    schemaFile, targetVersion,
    beforeBaselineCommit: (transaction) => restorePublicObjectAcl(transaction, acl),
  });
  if (applied.length === 0) {
    throw new Error("fresh baseline was not applied after recreating the public schema");
  }

  const targetColumns = await readColumnMap(db, "public");
  const sourceColumns = await readColumnMap(db, REBUILD_STAGING_SCHEMA);
  const foreignKeys = await readForeignKeys(db, "public");
  const copyTables = plan.tables
    .filter((table) => table.action === "copy")
    .map((table) => table.table);
  const ordered = topologicalCopyOrder(copyTables, foreignKeys);
  const copiedTables: string[] = [];

  await db.unsafe("SET session_replication_role = replica");
  try {
    for (const table of ordered) {
      const target = targetColumns.get(table);
      const source = sourceColumns.get(table);
      if (!target || !source) continue;
      const columns = intersectColumns(source.columns, target.columns);
      if (columns.length === 0) continue;
      await db.unsafe(`DELETE FROM public.${quoteIdent(table)}`);
      await db.unsafe(
        buildCopyInsertSql({
          table,
          columns,
          identityColumns: [...target.identity],
          sourceSchema: REBUILD_STAGING_SCHEMA,
          resetRoleIdentity: options.resetRoleIdentity,
          retireQueueStops: sourceTables.includes("project_task_queues")
            && sourceTables.includes("project_task_queue_items")
            && !targetColumns.has("project_task_queues"),
        }),
      );
      copiedTables.push(table);
    }
  } finally {
    await db.unsafe("SET session_replication_role = origin");
  }

  await ensureOfficialSeeds(db, schemaSql);
  await reconcileOwnedSequences(db);
  await runMigrations(db, { schemaFile, targetVersion });
  await restorePublicObjectAcl(db, acl);

  if (!options.keepStaging) {
    await db.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(REBUILD_STAGING_SCHEMA)} CASCADE`);
  } else {
    warnings.push(`staging schema ${REBUILD_STAGING_SCHEMA} was kept (${sourceTables.length} tables)`);
  }
  // Staging drop must not take the live public sequences with it.
  await assertOwnedSequencesAligned(db);

  return { plan, applied: true, dumpPath, copiedTables, warnings };
}

export async function rebuildSchemaOnReservedSession(
  reserve: () => Promise<MigrationConnection & { release: () => void | Promise<void> }>,
  options: RebuildOptions = {},
): Promise<RebuildResult> {
  const db = await reserve();
  let lockAcquired = false;
  try {
    await db`SELECT pg_advisory_lock(${MIGRATE_LOCK_ID})`;
    lockAcquired = true;
    return await rebuildSchemaToLatest(db, options);
  } finally {
    if (lockAcquired) {
      await db`SELECT pg_advisory_unlock(${MIGRATE_LOCK_ID})`.catch(() => {});
    }
    await db.release();
  }
}

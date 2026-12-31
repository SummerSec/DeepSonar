import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { MIGRATE_LOCK_ID, runMigrations, type MigrationConnection } from "./migration-runner.js";
import { readOwnedSequenceState } from "./owned-sequences.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import { DEEPSONAR_SKILLS_SOURCE_ID, OFFICIAL_SKILL_SOURCE_ID } from "./domains/skill-source/official-catalog.js";
import { shouldAutoCheckSkillSource, shouldAutoPublishSkillSourceUpdate } from "./domains/skill-source/auto-update.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

const AUDIT_ID = 859;
const EVENT_ID = 3173;

async function createDatabase(admin: ReturnType<typeof postgres>): Promise<{ name: string; url: string }> {
  const base = new URL(testDatabaseUrl ?? "postgres://localhost/postgres");
  const name = `deepsonar_rebuild_seq_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  base.pathname = `/${name}`;
  base.search = "";
  return { name, url: base.toString() };
}

async function withReserved<T>(
  db: ReturnType<typeof postgres>,
  fn: (conn: MigrationConnection & { release: () => void }) => Promise<T>,
): Promise<T> {
  const reserved = await db.reserve();
  await reserved`SELECT pg_advisory_lock(${MIGRATE_LOCK_ID})`;
  try {
    return await fn(reserved as unknown as MigrationConnection & { release: () => void });
  } finally {
    await reserved`SELECT pg_advisory_unlock(${MIGRATE_LOCK_ID})`.catch(() => {});
    reserved.release();
  }
}

async function seedHighIdHistory(db: ReturnType<typeof postgres>): Promise<{ jobId: string }> {
  const projectId = randomUUID();
  const canvasId = randomUUID();
  const jobId = randomUUID();
  await db`
    INSERT INTO projects (id, name)
    VALUES (${projectId}::uuid, 'seq-rebuild')`;
  await db`
    INSERT INTO canvases (id, project_id, title)
    VALUES (${canvasId}, ${projectId}::uuid, 'seq-rebuild')
  `;
  await db`
    INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
    VALUES (${jobId}::uuid, ${projectId}::uuid, ${canvasId}, 'explore', 'succeeded', '{}'::jsonb)
  `;
  await db.unsafe(
    `INSERT INTO events (id, job_id, event_id, job_seq, type) ` +
      `VALUES (${EVENT_ID}, '${jobId}', 'evt-high', 1, 'progress')`,
  );
  await db.unsafe(
    `INSERT INTO audit_logs (id, actor_type, actor_id, action, result) ` +
      `OVERRIDING SYSTEM VALUE ` +
      `VALUES (${AUDIT_ID}, 'system', 'rebuild-test', 'seq.probe', 'ok')`,
  );
  await db.unsafe("SELECT setval('public.events_id_seq', 1, false)");
  await db.unsafe("SELECT setval('public.audit_logs_id_seq', 47, true)");
  return { jobId };
}

async function assertSequenceReady(
  db: MigrationConnection,
  table: "audit_logs" | "events",
  maxId: number,
): Promise<void> {
  const state = await readOwnedSequenceState(db, table, "id");
  assert.equal(state.maxId, maxId, `${table} MAX(id)`);
  assert.ok(state.lastValue >= maxId, `${state.sequenceName}.last_value=${state.lastValue} < ${maxId}`);
  assert.equal(state.nextVal, maxId + 1, `${state.sequenceName} nextval`);
}

if (!testDatabaseUrl) {
  test("rebuild/boot owned-sequence integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("boot auto-setval heals drifted audit_logs/events and accepts the next INSERT", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url, { max: 2 });
    try {
      await withReserved(db, (conn) => runMigrations(conn));
      const { jobId } = await seedHighIdHistory(db);
      const beforeAudit = await withReserved(db, (conn) => readOwnedSequenceState(conn, "audit_logs", "id"));
      const beforeEvents = await withReserved(db, (conn) => readOwnedSequenceState(conn, "events", "id"));
      assert.equal(beforeAudit.maxId, AUDIT_ID);
      assert.ok(beforeAudit.lastValue < AUDIT_ID);
      assert.equal(beforeEvents.maxId, EVENT_ID);
      assert.ok(beforeEvents.lastValue < EVENT_ID);

      await withReserved(db, (conn) => runMigrations(conn));
      await withReserved(db, async (conn) => {
        await assertSequenceReady(conn, "audit_logs", AUDIT_ID);
        await assertSequenceReady(conn, "events", EVENT_ID);
      });

      const [audit] = await db<{ id: number }[]>`
        INSERT INTO audit_logs (actor_type, actor_id, action, result)
        VALUES ('system', 'rebuild-test', 'seq.boot', 'ok')
        RETURNING id
      `;
      const [event] = await db<{ id: number }[]>`
        INSERT INTO events (job_id, event_id, job_seq, type)
        VALUES (${jobId}::uuid, 'evt-boot', 2, 'progress')
        RETURNING id
      `;
      assert.equal(Number(audit?.id), AUDIT_ID + 1);
      assert.equal(Number(event?.id), EVENT_ID + 1);
    } finally {
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
    }
  });

  test("rebuild copy-back of high identity/serial ids setvals public sequences", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url, { max: 2 });
    try {
      await withReserved(db, (conn) => runMigrations(conn));
      const { jobId } = await seedHighIdHistory(db);

      const result = await rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
        {
          mode: "apply",
          force: true,
          dump: false,
          keepStaging: true,
          terminateScheduler: false,
        },
      );
      assert.equal(result.applied, true);
      assert.ok(result.copiedTables.includes("audit_logs"));
      assert.ok(result.copiedTables.includes("events"));

      await withReserved(db, async (conn) => {
        await assertSequenceReady(conn, "audit_logs", AUDIT_ID);
        await assertSequenceReady(conn, "events", EVENT_ID);
      });

      const [staging] = await db<{ last_value: string | number; is_called: boolean }[]>`
        SELECT last_value, is_called
        FROM deepsonar_rebuild_src.audit_logs_id_seq
      `;
      const [live] = await db<{ last_value: string | number; is_called: boolean }[]>`
        SELECT last_value, is_called
        FROM public.audit_logs_id_seq
      `;
      assert.equal(Number(live?.last_value), AUDIT_ID);
      assert.equal(live?.is_called, true);
      assert.notEqual(
        `${String(staging?.last_value)}:${String(staging?.is_called)}`,
        `${AUDIT_ID}:true`,
        "setval must target public.audit_logs_id_seq, not the staging sequence",
      );

      const [audit] = await db<{ id: number }[]>`
        INSERT INTO audit_logs (actor_type, actor_id, action, result)
        VALUES ('system', 'rebuild-test', 'seq.after-rebuild', 'ok')
        RETURNING id
      `;
      const [event] = await db<{ id: number }[]>`
        INSERT INTO events (job_id, event_id, job_seq, type)
        VALUES (${jobId}::uuid, 'evt-after-rebuild', 2, 'progress')
        RETURNING id
      `;
      assert.equal(Number(audit?.id), AUDIT_ID + 1);
      assert.equal(Number(event?.id), EVENT_ID + 1);
    } finally {
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
    }
  });
}

if (testDatabaseUrl) {
  test("#757 upgrade rejects unproven CLI preferences before copy and preserves reviewed history", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url, { max: 2 });
    try {
      await withReserved(db, (conn) => runMigrations(conn));
      const { jobId } = await seedHighIdHistory(db);
      const historical = { agent_cli: "claude-code", model: "historical-model" };
      await db`UPDATE jobs SET agent_snapshot_json = ${db.json(historical)} WHERE id = ${jobId}`;
      await db`UPDATE role_configs SET agent_cli = 'claude-code', model = 'reviewed-global-model' WHERE project_id IS NULL`;
      await db`UPDATE schema_meta SET version = 59 WHERE id = 'global'`;
      const rebuild = (mode: "plan" | "apply", resetRoleIdentity = false) => rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
        { mode, force: true, dump: false, keepStaging: true, resetRoleIdentity, terminateScheduler: false },
      );
      const plan = await rebuild("plan");
      assert.equal(plan.applied, false);
      assert.equal(plan.plan.currentVersion, 59);
      await assert.rejects(() => rebuild("apply"), /role_config_identity_review_required/);
      const [unchanged] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(unchanged.version, 59, "rejection precedes destructive schema work, even with force");
      await db`DELETE FROM schema_meta WHERE id = 'global'`;
      await assert.rejects(() => rebuild("apply"), /role_config_identity_review_required/);
      await db`INSERT INTO schema_meta (id, version) VALUES ('global', 59)`;
      await db`ALTER TABLE role_configs ALTER COLUMN agent_cli SET NOT NULL`;
      await db`INSERT INTO role_configs (role_id, project_id, agent_cli, model, instructions_markdown)
        SELECT r.id, j.project_id, 'pi', 'obsolete-project-model', 'preserve project instructions'
        FROM agent_roles r CROSS JOIN jobs j WHERE r.name = 'audit' AND j.id = ${jobId}`;
      await assert.rejects(() => rebuild("apply"), /role_config_identity_review_required/);
      await assert.rejects(() => rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
        { mode: "apply", force: true, dump: false, resetRoleIdentity: true, terminateScheduler: false },
      ), /requires a successful backup/);
      const result = await rebuild("apply", true);
      assert.equal(result.applied, true);
      const [backup] = await db`SELECT agent_cli, model FROM deepsonar_rebuild_src.role_configs WHERE project_id IS NOT NULL`;
      assert.deepEqual({ ...backup }, { agent_cli: "pi", model: "obsolete-project-model" });
      const [stored] = await db`SELECT agent_snapshot_json FROM jobs WHERE id = ${jobId}`;
      assert.deepEqual(stored.agent_snapshot_json, historical);
      const configs = await db`SELECT agent_cli, model FROM role_configs WHERE project_id IS NULL`;
      assert.ok(configs.every((row) => row.agent_cli === null));
      assert.ok(configs.every((row) => row.model === 'reviewed-global-model'));
      const [projectConfig] = await db`SELECT agent_cli, model, instructions_markdown FROM role_configs WHERE project_id IS NOT NULL`;
      assert.deepEqual({ ...projectConfig }, { agent_cli: null, model: null, instructions_markdown: 'preserve project instructions' });
    } finally {
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
    }
  });
}

if (testDatabaseUrl) {
  test("#2049 从 v122 重建时保留扫描历史，不给旧实例补发租约", async () => {
    const adminUrl = new URL(testDatabaseUrl); adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url, { max: 2, onnotice: () => {} });
    try {
      await withReserved(db, (conn) => runMigrations(conn));
      await db`ALTER TABLE runtime_image_scans DROP COLUMN lease_token, DROP COLUMN heartbeat_at, DROP COLUMN lease_expires_at`;
      await db`UPDATE schema_meta SET version = 122 WHERE id = 'global'`;
      const [image] = await db`INSERT INTO runtime_images (image_key, name, publisher) VALUES ('old-scan', '旧扫描', 'local') RETURNING id`;
      const [version] = await db`INSERT INTO runtime_image_versions (runtime_image_id, version) VALUES (${image.id}, '1') RETURNING id`;
      const [scan] = await db`INSERT INTO runtime_image_scans (runtime_image_version_id, status, worker_id, result_json)
        VALUES (${version.id}, 'succeeded', 'old', '{"contract":"passed"}') RETURNING id`;
      const [running] = await db`INSERT INTO runtime_image_scans (runtime_image_version_id, status, worker_id, started_at)
        VALUES (${version.id}, 'running', 'stopped', now() - interval '1 day') RETURNING id`;
      const result = await rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
        { mode: "apply", dump: false, terminateScheduler: false },
      );
      assert.equal(result.applied, true);
      assert.equal(result.plan.currentVersion, 122);
      assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
      const [stored] = await db`SELECT status, worker_id, result_json, lease_token, heartbeat_at, lease_expires_at
        FROM runtime_image_scans WHERE id = ${scan.id}`;
      assert.deepEqual({ ...stored }, { status: "succeeded", worker_id: "old", result_json: { contract: "passed" },
        lease_token: null, heartbeat_at: null, lease_expires_at: null });
      const [orphan] = await db`SELECT status, lease_token, heartbeat_at, lease_expires_at FROM runtime_image_scans WHERE id = ${running.id}`;
      assert.deepEqual({ ...orphan }, { status: "running", lease_token: null, heartbeat_at: null, lease_expires_at: null });
      const { reapExpiredScans } = await import(new URL("../../image-admission/src/scan-lease.ts", import.meta.url).href);
      await db.begin(reapExpiredScans);
      const [reaped] = await db`SELECT status, error FROM runtime_image_scans WHERE id = ${running.id}`;
      assert.deepEqual({ ...reaped }, { status: "failed", error: "SCAN_LEASE_EXPIRED" });
    } finally {
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
    }
  });

  test("#752 current-layout fixture marked v60 preserves identity provenance on rebuild", async () => {
    const adminUrl = new URL(testDatabaseUrl); adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url, { max: 2 });
    try {
      await withReserved(db, (conn) => runMigrations(conn));
      const { jobId } = await seedHighIdHistory(db);
      await db`UPDATE role_configs SET agent_cli = 'pi', model = 'explicit-model' WHERE project_id IS NULL`;
      await db`UPDATE schema_meta SET version = 60 WHERE id = 'global'`;
      const result = await rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
        { mode: "apply", dump: false, keepStaging: true, terminateScheduler: false },
      );
      assert.equal(result.applied, true);
      const [version] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(version.version, SCHEMA_VERSION);
      const configs = await db`SELECT agent_cli, model FROM role_configs WHERE project_id IS NULL`;
      assert.ok(configs.length > 0 && configs.every(row => row.agent_cli === 'pi' && row.model === 'explicit-model'));
      const [history] = await db`SELECT id FROM jobs WHERE id = ${jobId}`;
      assert.equal(history.id, jobId);
      await db`SELECT id FROM project_knowledge_work LIMIT 0`;
      await db`SELECT id FROM project_knowledge_receipts LIMIT 0`;
    } finally {
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
    }
  });
}

if (testDatabaseUrl) {
  test("#770 v62 Finding shape rebuild preserves history and backup before accepting an independent source", async () => {
    const { runFindingSourceRebuildFixture } = await import("./schema-rebuild-finding-fixture.js");
    await runFindingSourceRebuildFixture(testDatabaseUrl);
  });
}

if (testDatabaseUrl) {
  test("#770 C exact v63 baseline gains feature tables only after a backed-up rebuild", async () => {
    const { runFeatureSchemaRebuildFixture } = await import("./schema-rebuild-feature-fixture.js");
    await runFeatureSchemaRebuildFixture(testDatabaseUrl);
  });
}

if (testDatabaseUrl) {
  test("#770 durable candidates upgrade exact v64 without changing source or feature generations", async () => {
    const { runCandidateSchemaRebuildFixture } = await import("./schema-rebuild-candidate-fixture.js");
    await runCandidateSchemaRebuildFixture(testDatabaseUrl);
  });

  test("#1002 credential deletion preserves exact schema68 token/ledger history across a backed-up rebuild", async () => {
    const { runCredentialSchemaRebuildFixture } = await import("./schema-rebuild-credential-fixture.js");
    await runCredentialSchemaRebuildFixture(testDatabaseUrl);
  });
}

if (testDatabaseUrl) {
  test("#1074 maintenance requires an unexpired checkpoint, trusted exit and settled ownership", async () => {
    const { runHumanMaintenanceFixture } = await import("./schema-rebuild-human-fixture.js");
    await runHumanMaintenanceFixture(testDatabaseUrl);
  });

  test("#1002 rebuild preserves runtime and narrow ACLs without widening PUBLIC or role identity", async () => {
    const { runRebuildAclFixture } = await import("./schema-rebuild-acl-fixture.js");
    await runRebuildAclFixture(testDatabaseUrl);
  });
}

if (testDatabaseUrl) {
  test("#1180 queue retirement preserves stops, active ownership and historical rows", async () => {
    const { runQueueRetirementFixture } = await import("./schema-rebuild-queue-fixture.js");
    await runQueueRetirementFixture(testDatabaseUrl);
  });

  test("#1478 schema 84 → 85 保留 Skill 源的停用、撤销和删除", async t => {
    // PR #1515 开发前的真实基线。从本地 Git 对象取固定提交，不访问远端。
    const baseline84 = execFileSync("git", ["show", "72f1c3b438136617078b3c4a4e1246531873cb1f:database/schema.sql"], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8",
    });
    // 放在旧夹具之后，避免提前按默认 DATABASE_URL 初始化 Scheduler。
    const [{ LocalBlobStore, setSharedAssetBlobStoreForTests }, { bootstrapOfficialSkillCatalog }, { freezeJobSkillCatalog }] = await Promise.all([
      import("./blob-store/index.js"), import("./domains/skill-source/official-catalog-publication.js"), import("./job-skill-catalog.js"),
    ]);
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const blobDir = await mkdtemp(join(tmpdir(), "official-skill-rebuild-"));
    setSharedAssetBlobStoreForTests(new LocalBlobStore(blobDir));
    try {
      for (const scenario of ["平台停用", "项目停用", "官方源已删除"]) {
        await t.test(scenario, async () => {
          const target = await createDatabase(admin);
          const db = postgres(target.url, { max: 1 });
          try {
            await db.unsafe(baseline84);
            const sourceId = OFFICIAL_SKILL_SOURCE_ID, projectId = randomUUID();
            await db`INSERT INTO projects(id,name) VALUES(${projectId}, '官方目录升级验收')`;
            if (scenario === "官方源已删除") {
              const deleted = await db`DELETE FROM skill_sources WHERE id=${sourceId} RETURNING id`;
              assert.equal(deleted.length, 1);
              assert.equal((await db`SELECT id FROM skill_sources`).length, 0);
            } else {
              await db`INSERT INTO project_skill_sources(project_id,skill_source_id,enabled) VALUES(${projectId},${sourceId},false)`;
              await db`UPDATE skill_sources SET enabled=false,trust_status='disabled' WHERE id=${sourceId}`;
              if (scenario === "项目停用") {
                await db`UPDATE skill_sources SET enabled=true,trust_status='trusted' WHERE id=${sourceId}`;
              }
            }
            const platformState = () => db`SELECT source_instance_id,enabled,trust_status,revocation_epoch::text FROM skill_sources WHERE id=${sourceId}`;
            const projectState = () => db`SELECT enabled,revocation_epoch::text FROM project_skill_sources WHERE project_id=${projectId} AND skill_source_id=${sourceId}`;
            const beforePlatform = await platformState(), beforeProject = await projectState();
            if (scenario !== "官方源已删除") {
              assert.equal(beforePlatform[0]?.enabled, scenario === "项目停用");
              assert.equal(beforePlatform[0]?.trust_status, scenario === "项目停用" ? "trusted" : "disabled");
              assert.equal(beforePlatform[0]?.revocation_epoch, "1");
              assert.deepEqual([...beforeProject], [{ enabled: false, revocation_epoch: "1" }]);
            }

            const result = await rebuildSchemaOnReservedSession(
              // SAFETY: 保留连接提供重建入口使用的标签查询和 release 方法。
              () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
              { mode: "apply", dump: false, terminateScheduler: false },
            );
            assert.equal(result.plan.currentVersion, 84);
            assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
            assert.equal(result.applied, true);
            const sourcePlan = result.plan.tables.find(table => table.table === "skill_sources");
            assert.equal(sourcePlan?.action, "copy");
            assert.deepEqual(sourcePlan?.added, ["auto_update", "official_catalog_version"]);
            await withReserved(db, conn => runMigrations(conn));
            assert.equal((await db`SELECT version FROM schema_meta WHERE id='global'`)[0]?.version, SCHEMA_VERSION);
            assert.deepEqual(await platformState(), beforePlatform);
            assert.deepEqual(await projectState(), beforeProject);

            await bootstrapOfficialSkillCatalog(db);
            assert.deepEqual(await platformState(), beforePlatform);
            assert.deepEqual(await projectState(), beforeProject);
            const catalog = await db`SELECT official_catalog_version,catalog_snapshot_hash FROM skill_sources WHERE id=${sourceId}`;
            if (scenario === "项目停用") {
              assert.ok(Number(catalog[0]?.official_catalog_version) > 0);
              assert.match(catalog[0]?.catalog_snapshot_hash, /^[0-9a-f]{64}$/);
            } else if (scenario === "平台停用") {
              assert.deepEqual([...catalog], [{ official_catalog_version: null, catalog_snapshot_hash: null }]);
            } else {
              assert.deepEqual([...catalog], []);
            }
            // SAFETY: 冻结目录只使用此隔离数据库的标签查询接口。
            assert.deepEqual((await freezeJobSkillCatalog(db as never, projectId)).sources, []);
          } finally {
            await db.end();
            await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
          }
        });
      }
    } finally {
      setSharedAssetBlobStoreForTests(null);
      await rm(blobDir, { recursive: true, force: true });
      await admin.end();
    }
  });

  test("#1579 非空 schema 89 → 90 受控重建保留历史数据并建立 canvas_coverage_items", async () => {
    const { runCoverageSchema89To90RebuildFixture } = await import("./schema-rebuild-coverage-fixture.js");
    await runCoverageSchema89To90RebuildFixture(testDatabaseUrl);
  });

  test("#1589 非空 v0.8.3/v0.8.4 旧库升级至 schema 91 保留旧版 plan_objective、人工签收与审计且不降级授权", async () => {
    const { runPlanObjectiveUpgradeTo91Fixtures } = await import("./schema-rebuild-plan-objective-fixture.js");
    await runPlanObjectiveUpgradeTo91Fixtures(testDatabaseUrl);
  });

  test("#1569/#1579 非空 v0.8.2（schema 88）直升当前基线（schema 90）补齐双官方源、保留停用/删除并建立覆盖前沿表", async t => {
    // v0.8.2 tag 指向的真实提交基线（schema 88，仅有单条 f150... DeepSonar-Skills 种子）。从本地 Git 对象读取，不访问远端。
    const baseline88 = execFileSync("git", ["show", "28e5812aea18b66336a342a562b0423f2ba79831:database/schema.sql"], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8",
    });
    const [{ LocalBlobStore, setSharedAssetBlobStoreForTests }, { bootstrapOfficialSkillCatalog }, { freezeJobSkillCatalog }] = await Promise.all([
      import("./blob-store/index.js"), import("./domains/skill-source/official-catalog-publication.js"), import("./job-skill-catalog.js"),
    ]);
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const blobDir = await mkdtemp(join(tmpdir(), "v082-skill-rebuild-"));
    setSharedAssetBlobStoreForTests(new LocalBlobStore(blobDir));

    const runRebuild = (db: ReturnType<typeof postgres>, force = false) =>
      rebuildSchemaOnReservedSession(
        // SAFETY: 保留连接提供重建入口使用的标签查询和 release 方法。
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
        { mode: "apply", force, dump: false, terminateScheduler: false },
      );

    try {
      await t.test("默认启用：补建自动更新 DeepSonar-Skills，保留项目停用与历史数据，建立 canvas_coverage_items 且后续删源不复活", async () => {
        const target = await createDatabase(admin);
        const db = postgres(target.url, { max: 1 });
        try {
          await db.unsafe(baseline88);
          const enabledProjectId = randomUUID();
          const disabledProjectId = randomUUID();
          const canvasId = randomUUID();
          const jobId = randomUUID();
          await db`INSERT INTO projects(id,name) VALUES(${enabledProjectId}, '正常启用项目'), (${disabledProjectId}, '停用官方源项目')`;
          await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId}, ${enabledProjectId}, 'v0.8.2 历史画布')`;
          await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
            VALUES(${jobId}, ${enabledProjectId}, ${canvasId}, 'explore', 'succeeded', '{}'::jsonb)`;
          await db`INSERT INTO project_skill_sources(project_id,skill_source_id,enabled)
            VALUES(${disabledProjectId}, ${OFFICIAL_SKILL_SOURCE_ID}, false)`;
          const [beforeBuiltin] = await db`SELECT source_instance_id, revocation_epoch::text FROM skill_sources WHERE id=${OFFICIAL_SKILL_SOURCE_ID}`;

          const result = await runRebuild(db);
          assert.equal(result.plan.currentVersion, 88);
          assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
          assert.equal(result.applied, true);
          const sourcePlan = result.plan.tables.find(table => table.table === "skill_sources");
          assert.equal(sourcePlan?.action, "copy");
          assert.deepEqual(sourcePlan?.added, ["auto_update"]);
          const coveragePlan = result.plan.tables.find(table => table.table === "canvas_coverage_items");
          assert.equal(coveragePlan?.action, "new-empty");
          const [metaAfter] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
          assert.equal(Number(metaAfter?.version), SCHEMA_VERSION);

          const sources = await db`SELECT id, name, repo_url, branch, trust_status, enabled, auto_update, source_instance_id, revocation_epoch::text
            FROM skill_sources ORDER BY id`;
          assert.equal(sources.length, 2);
          const builtin = sources.find(s => s.id === OFFICIAL_SKILL_SOURCE_ID);
          const skills = sources.find(s => s.id === DEEPSONAR_SKILLS_SOURCE_ID);
          assert.ok(builtin && skills);
          assert.equal(builtin.name, "DeepSonar-Builtin");
          assert.equal(builtin.repo_url, "https://github.com/SummerSec/DeepSonar.git");
          assert.equal(builtin.trust_status, "trusted");
          assert.equal(builtin.enabled, true);
          assert.equal(builtin.auto_update, "default");
          assert.equal(builtin.source_instance_id, beforeBuiltin.source_instance_id);
          assert.equal(builtin.revocation_epoch, beforeBuiltin.revocation_epoch);

          assert.equal(skills.name, "DeepSonar-Skills");
          assert.equal(skills.repo_url, "https://github.com/SummerSec/DeepSonar-Skills.git");
          assert.equal(skills.branch, "main");
          assert.equal(skills.trust_status, "trusted");
          assert.equal(skills.enabled, true);
          assert.equal(skills.auto_update, "on");
          assert.equal(shouldAutoCheckSkillSource(skills), true);
          assert.equal(shouldAutoPublishSkillSourceUpdate(skills), true);

          // 历史业务数据保持完整，且新表 canvas_coverage_items 可直接关联历史实体读写。
          const [preservedJob] = await db`SELECT id, status FROM jobs WHERE id=${jobId}`;
          assert.deepEqual({ ...preservedJob }, { id: jobId, status: "succeeded" });
          await db`INSERT INTO canvas_coverage_items(project_id, canvas_id, item_key, surface_kind, title, status, source_job_id, last_job_id)
            VALUES(${enabledProjectId}, ${canvasId}, 'GET /api/v082-direct-v90', 'endpoint', 'v0.8.2 direct v90', 'tested', ${jobId}, ${jobId})`;
          const [cov] = await db`SELECT item_key, status FROM canvas_coverage_items WHERE canvas_id=${canvasId}`;
          assert.deepEqual({ ...cov }, { item_key: "GET /api/v082-direct-v90", status: "tested" });

          // 启动引导仅发布内置编排目录，不影响 DeepSonar-Skills。
          await bootstrapOfficialSkillCatalog(db);
          const enabledFrozen = await freezeJobSkillCatalog(db as never, enabledProjectId);
          assert.deepEqual(
            enabledFrozen.sources.map(s => s.source_id).sort(),
            [OFFICIAL_SKILL_SOURCE_ID, DEEPSONAR_SKILLS_SOURCE_ID].sort(),
          );
          const disabledFrozen = await freezeJobSkillCatalog(db as never, disabledProjectId);
          assert.deepEqual(disabledFrozen.sources, []);
          const [copiedProjectDisable] = await db`SELECT enabled, revocation_epoch::text
            FROM project_skill_sources WHERE project_id=${disabledProjectId} AND skill_source_id=${DEEPSONAR_SKILLS_SOURCE_ID}`;
          assert.deepEqual({ ...copiedProjectDisable }, { enabled: false, revocation_epoch: "1" });

          // 模拟后续在 schema 90 删除 DeepSonar-Skills 后再次重建：不得复活已删业务源。
          await db`DELETE FROM skill_sources WHERE id=${DEEPSONAR_SKILLS_SOURCE_ID}`;
          const second = await runRebuild(db, true);
          assert.equal(second.applied, true);
          const afterSecond = await db`SELECT id FROM skill_sources ORDER BY id`;
          assert.deepEqual(afterSecond.map(r => r.id), [OFFICIAL_SKILL_SOURCE_ID]);
        } finally {
          await db.end();
          await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
        }
      });

      for (const mode of ["平台停用", "平台隔离"] as const) {
        await t.test(`${mode}：升级后双源均存在且均保持关闭，不自动同步或对项目生效`, async () => {
          const target = await createDatabase(admin);
          const db = postgres(target.url, { max: 1 });
          try {
            await db.unsafe(baseline88);
            const projectId = randomUUID();
            await db`INSERT INTO projects(id,name) VALUES(${projectId}, ${mode})`;
            const expectedTrust = mode === "平台停用" ? "disabled" : "quarantined";
            await db`UPDATE skill_sources SET enabled=false, trust_status=${expectedTrust} WHERE id=${OFFICIAL_SKILL_SOURCE_ID}`;

            const result = await runRebuild(db);
            assert.equal(result.applied, true);
            const sources = await db`SELECT id, name, repo_url, trust_status, enabled, auto_update FROM skill_sources ORDER BY id`;
            assert.equal(sources.length, 2);
            const builtin = sources.find(s => s.id === OFFICIAL_SKILL_SOURCE_ID)!;
            const skills = sources.find(s => s.id === DEEPSONAR_SKILLS_SOURCE_ID)!;
            assert.equal(builtin.name, "DeepSonar-Builtin");
            assert.equal(builtin.trust_status, expectedTrust);
            assert.equal(builtin.enabled, false);
            assert.equal(skills.name, "DeepSonar-Skills");
            assert.equal(skills.repo_url, "https://github.com/SummerSec/DeepSonar-Skills.git");
            assert.equal(skills.trust_status, expectedTrust);
            assert.equal(skills.enabled, false);
            assert.equal(skills.auto_update, "default");
            assert.equal(shouldAutoCheckSkillSource(skills), false);
            assert.equal(shouldAutoPublishSkillSourceUpdate(skills), false);
            assert.deepEqual((await freezeJobSkillCatalog(db as never, projectId)).sources, []);
          } finally {
            await db.end();
            await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
          }
        });
      }

      await t.test("官方源已删除：升级后不复活内置源也不补建 DeepSonar-Skills", async () => {
        const target = await createDatabase(admin);
        const db = postgres(target.url, { max: 1 });
        try {
          await db.unsafe(baseline88);
          await db`DELETE FROM skill_sources WHERE id=${OFFICIAL_SKILL_SOURCE_ID}`;
          const result = await runRebuild(db);
          assert.equal(result.applied, true);
          assert.deepEqual([...(await db`SELECT id FROM skill_sources`)], []);
        } finally {
          await db.end();
          await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
        }
      });

      await t.test("已存在同规范仓库别名或 DeepSonar-Builtin 同名源：重建不冲突且不重复补建", async () => {
        for (const variant of ["alias", "builtin-name"] as const) {
          const target = await createDatabase(admin);
          const db = postgres(target.url, { max: 1 });
          try {
            await db.unsafe(baseline88);
            const customId = randomUUID();
            if (variant === "alias") {
              await db`INSERT INTO skill_sources(id,name,repo_url,branch,trust_status,enabled)
                VALUES(${customId}, 'Custom-Skills', 'https://GITHUB.COM/summersec/deepsonar-skills/', 'refs/heads/main', 'quarantined', false)`;
            } else {
              await db`INSERT INTO skill_sources(id,name,repo_url,branch,trust_status,enabled)
                VALUES(${customId}, 'DeepSonar-Builtin', 'https://127.0.0.1/custom/builtin.git', 'main', 'quarantined', false)`;
            }
            const result = await runRebuild(db);
            assert.equal(result.applied, true);
            const rows = await db`SELECT id, name, repo_url FROM skill_sources ORDER BY id`;
            assert.equal(rows.length, 2);
            assert.equal(rows.some(r => r.id === DEEPSONAR_SKILLS_SOURCE_ID), false);
            const builtin = rows.find(r => r.id === OFFICIAL_SKILL_SOURCE_ID)!;
            assert.equal(builtin.repo_url, "https://github.com/SummerSec/DeepSonar.git");
            assert.equal(builtin.name, variant === "alias" ? "DeepSonar-Builtin" : "DeepSonar-Skills");
          } finally {
            await db.end();
            await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
          }
        }
      });
    } finally {
      setSharedAssetBlobStoreForTests(null);
      await rm(blobDir, { recursive: true, force: true });
      await admin.end();
    }
  });
}

if (testDatabaseUrl) {
  test("#1888 first-hop pre-v107 rebuild preserves custom prompts, rejects cross-version matches, and stays idempotent on v107", async () => {
    const {
      BUILTIN_ROLE_INSTRUCTION_SHA256,
      BUILTIN_ROLE_INSTRUCTIONS,
      HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION,
    } = await import("./domains/role-config/builtin-instructions.js");
    const loadHistoricalPrompt = (commit: string, roleName: string): string => {
      const sql = execFileSync("git", ["show", `${commit}:database/schema.sql`], {
        encoding: "utf8",
        cwd: resolve(import.meta.dirname, "../../.."),
      });
      const marker = `('${roleName}', $instructions$`;
      const start = sql.indexOf(marker);
      assert.ok(start >= 0, `${roleName} missing at ${commit}`);
      return sql.slice(start + marker.length, sql.indexOf("$instructions$)", start));
    };

    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const runRebuild = (db: ReturnType<typeof postgres>) => rebuildSchemaOnReservedSession(
      () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
      { mode: "apply", dump: false, force: true, terminateScheduler: false },
    );

    try {
      const v106Explore = loadHistoricalPrompt("54045a695", "explore");
      const v103Review = loadHistoricalPrompt("d72cbcd62", "review");
      const target = await createDatabase(admin);
      const db = postgres(target.url, { max: 2 });
      try {
        await withReserved(db, (conn) => runMigrations(conn));
        const projectId = randomUUID();
        await db`INSERT INTO projects (id, name) VALUES (${projectId}::uuid, 'p-1888')`;
        const customRoleId = randomUUID();
        await db`INSERT INTO agent_roles (id, name, title, description, builtin, kind, ui_color)
          VALUES (${customRoleId}::uuid, 'custom_1888', 'Custom', 'desc', false, 'role', '#123456')`;
        await db`INSERT INTO role_configs (role_id, project_id, instructions_markdown)
          VALUES (${customRoleId}::uuid, NULL, 'custom non-builtin prompt')`;
        await db`INSERT INTO role_configs (role_id, project_id, instructions_markdown)
          SELECT id, ${projectId}::uuid, ${v106Explore} FROM agent_roles WHERE name = 'explore'`;

        // 模拟 pre-v107 库结构：移除 v107 新增三列，写入历史正文与版本 106
        await db`ALTER TABLE role_configs
          DROP CONSTRAINT role_configs_instructions_mode_check,
          DROP COLUMN instructions_mode,
          DROP COLUMN acknowledged_builtin_sha256,
          DROP COLUMN acknowledged_builtin_markdown`;
        await db`UPDATE role_configs rc SET instructions_markdown = ${v106Explore}
          FROM agent_roles r WHERE r.id = rc.role_id AND r.name = 'explore' AND rc.project_id IS NULL`;
        await db`UPDATE role_configs rc SET instructions_markdown = 'user custom audit prompt'
          FROM agent_roles r WHERE r.id = rc.role_id AND r.name = 'audit' AND rc.project_id IS NULL`;
        await db`UPDATE role_configs rc SET instructions_markdown = ${v103Review}
          FROM agent_roles r WHERE r.id = rc.role_id AND r.name = 'review' AND rc.project_id IS NULL`;
        await db`UPDATE schema_meta SET version = 106 WHERE id = 'global'`;

        await runRebuild(db);

        const [explore] = await db`SELECT rc.instructions_mode, rc.instructions_markdown, rc.acknowledged_builtin_sha256, rc.acknowledged_builtin_markdown
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'explore' AND rc.project_id IS NULL`;
        assert.equal(explore.instructions_mode, "append");
        assert.equal(explore.instructions_markdown, null);
        assert.equal(explore.acknowledged_builtin_sha256, BUILTIN_ROLE_INSTRUCTION_SHA256.explore);
        assert.equal(explore.acknowledged_builtin_markdown, BUILTIN_ROLE_INSTRUCTIONS.explore);

        const [audit] = await db`SELECT rc.instructions_mode, rc.instructions_markdown, rc.acknowledged_builtin_sha256, rc.acknowledged_builtin_markdown
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'audit' AND rc.project_id IS NULL`;
        assert.equal(audit.instructions_mode, "replace");
        assert.equal(audit.instructions_markdown, "user custom audit prompt");
        assert.equal(audit.acknowledged_builtin_sha256, null);
        assert.equal(audit.acknowledged_builtin_markdown, null);

        // 同角色跨版本不匹配（v106 库里放了 review 自身的 v103 基线文本）必须保守保留为 replace，不得清空
        const [review] = await db`SELECT rc.instructions_mode, rc.instructions_markdown, rc.acknowledged_builtin_sha256, rc.acknowledged_builtin_markdown
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'review' AND rc.project_id IS NULL`;
        assert.equal(review.instructions_mode, "replace");
        assert.equal(review.instructions_markdown, v103Review);
        assert.equal(review.acknowledged_builtin_sha256, null);
        assert.equal(review.acknowledged_builtin_markdown, null);

        // 项目级覆盖即便文本等于全局默认，也保守转为 replace 保留
        const [projExplore] = await db`SELECT rc.instructions_mode, rc.instructions_markdown
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'explore' AND rc.project_id = ${projectId}::uuid`;
        assert.equal(projExplore.instructions_mode, "replace");
        assert.equal(projExplore.instructions_markdown, v106Explore);

        // 非内置角色始终保留正文且无 acknowledged_builtin_sha256
        const [custom] = await db`SELECT rc.instructions_mode, rc.instructions_markdown, rc.acknowledged_builtin_sha256
          FROM role_configs rc WHERE rc.role_id = ${customRoleId}::uuid`;
        assert.equal(custom.instructions_mode, "replace");
        assert.equal(custom.instructions_markdown, "custom non-builtin prompt");
        assert.equal(custom.acknowledged_builtin_sha256, null);

        // v107 再次幂等重建不得覆盖用户自定义的 replace 或非空 append 层
        await db`UPDATE role_configs rc SET instructions_mode = 'append', instructions_markdown = 'extra note', acknowledged_builtin_sha256 = ${HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[105].code}
          FROM agent_roles r WHERE r.id = rc.role_id AND r.name = 'code' AND rc.project_id IS NULL`;
        await runRebuild(db);
        const [auditAfter] = await db`SELECT rc.instructions_mode, rc.instructions_markdown
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'audit' AND rc.project_id IS NULL`;
        assert.equal(auditAfter.instructions_mode, "replace");
        assert.equal(auditAfter.instructions_markdown, "user custom audit prompt");
        const [codeAfter] = await db`SELECT rc.instructions_mode, rc.instructions_markdown, rc.acknowledged_builtin_sha256
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'code' AND rc.project_id IS NULL`;
        assert.equal(codeAfter.instructions_mode, "append");
        assert.equal(codeAfter.instructions_markdown, "extra note");
        assert.equal(codeAfter.acknowledged_builtin_sha256, HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[105].code);
      } finally {
        await db.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      }

      // 未知版本（无 schema_meta）首跳必须保守将所有非空行转为 replace
      const unknownTarget = await createDatabase(admin);
      const unknownDb = postgres(unknownTarget.url, { max: 2 });
      try {
        await withReserved(unknownDb, (conn) => runMigrations(conn));
        await unknownDb`ALTER TABLE role_configs
          DROP CONSTRAINT role_configs_instructions_mode_check,
          DROP COLUMN instructions_mode,
          DROP COLUMN acknowledged_builtin_sha256,
          DROP COLUMN acknowledged_builtin_markdown`;
        await unknownDb`UPDATE role_configs rc SET instructions_markdown = ${v106Explore}
          FROM agent_roles r WHERE r.id = rc.role_id AND r.name = 'explore' AND rc.project_id IS NULL`;
        await unknownDb`DELETE FROM schema_meta WHERE id = 'global'`;
        await runRebuild(unknownDb);
        const [exploreUnknown] = await unknownDb`SELECT rc.instructions_mode, rc.instructions_markdown, rc.acknowledged_builtin_sha256, rc.acknowledged_builtin_markdown
          FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id WHERE r.name = 'explore' AND rc.project_id IS NULL`;
        assert.equal(exploreUnknown.instructions_mode, "replace");
        assert.equal(exploreUnknown.instructions_markdown, v106Explore);
        assert.equal(exploreUnknown.acknowledged_builtin_sha256, null);
        assert.equal(exploreUnknown.acknowledged_builtin_markdown, null);
      } finally {
        await unknownDb.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${unknownTarget.name}"`);
      }
    } finally {
      await admin.end();
    }
  });

  test("#1976 schema-rebuild preserves legacy stringified audit_logs rows in replica mode and enforces origin object-only JSONB trigger after rebuild", async () => {
    const admin = postgres(testDatabaseUrl!, { max: 2 });
    const target = await createDatabase(admin);
    const db = postgres(target.url, { max: 2 });
    try {
      await withReserved(db, (conn) => runMigrations(conn));
      // 模拟升级前的历史旧库（schema 113 无 audit_logs_enforce_json_object 触发器），写入 #1927 历史字符串化异常行。
      await db.unsafe("DROP TRIGGER audit_logs_enforce_json_object ON public.audit_logs");
      await db`UPDATE schema_meta SET version = 113 WHERE id = 'global'`;
      await db`
        INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, before_json, after_json, result)
        VALUES
          ('system', 'scheduler', 'platform_api.operation_called', 'job', 'legacy-after-job', NULL,
            to_jsonb('{"operation":"emit_fact","status_code":200}'::text), 'ok'),
          ('system', 'scheduler', 'legacy.before_string', 'job', 'legacy-before-job',
            to_jsonb('["legacy-before"]'::text), NULL, 'ok'),
          ('system', 'scheduler', 'legacy.valid_object', 'job', 'legacy-ok-job',
            ${db.json({ prev: 1 } as never)}, ${db.json({ ok: true } as never)}, 'ok')`;

      await rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void | Promise<void> }>,
        { mode: "apply", force: true, dump: false, keepStaging: false, terminateScheduler: false },
      );

      const [meta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(meta.version), SCHEMA_VERSION);

      // 重建后：触发器必须存在且为默认 origin 模式（tgenabled = 'O'，严禁 ENABLE ALWAYS 'A'）
      const [trig] = await db`
        SELECT tgenabled FROM pg_trigger
        WHERE tgrelid = 'public.audit_logs'::regclass
          AND tgname = 'audit_logs_enforce_json_object'
          AND NOT tgisinternal`;
      assert.equal(trig?.tgenabled, "O");

      // 重建后：历史字符串化异常行必须原样保留（不可变历史事实）
      const rows = await db`
        SELECT action, resource_id,
               jsonb_typeof(before_json) AS before_type, before_json,
               jsonb_typeof(after_json) AS after_type, after_json
        FROM audit_logs
        WHERE resource_id IN ('legacy-after-job', 'legacy-before-job', 'legacy-ok-job')
        ORDER BY resource_id`;
      assert.equal(rows.length, 3);
      const byResource = new Map(rows.map((r) => [String(r.resource_id), r]));
      assert.equal(byResource.get("legacy-after-job")?.after_type, "string");
      assert.equal(byResource.get("legacy-after-job")?.after_json, '{"operation":"emit_fact","status_code":200}');
      assert.equal(byResource.get("legacy-before-job")?.before_type, "string");
      assert.equal(byResource.get("legacy-before-job")?.before_json, '["legacy-before"]');
      assert.equal(byResource.get("legacy-ok-job")?.before_type, "object");
      assert.equal(byResource.get("legacy-ok-job")?.after_type, "object");

      // 重建后：默认 origin 会话下写入非 object JSONB（before_json / after_json）均被 23514 拦截
      for (const badExpr of [
        `to_jsonb('{"double":"encoded"}'::text)`,
        `'[1,2,3]'::jsonb`,
        `'42'::jsonb`,
        `'true'::jsonb`,
      ]) {
        await assert.rejects(
          () => db.unsafe(`INSERT INTO audit_logs (actor_type, actor_id, action, after_json, result) VALUES ('system', 'scheduler', 'test.bad_after', ${badExpr}, 'ok')`),
          (err: unknown) => (err as { code?: string } | null)?.code === "23514",
        );
        await assert.rejects(
          () => db.unsafe(`INSERT INTO audit_logs (actor_type, actor_id, action, before_json, result) VALUES ('system', 'scheduler', 'test.bad_before', ${badExpr}, 'ok')`),
          (err: unknown) => (err as { code?: string } | null)?.code === "23514",
        );
      }

      // NULL 与 JSON object 正常放行（含通过 insertAuditLog 传入显式 before: null, after: null）
      const { insertAuditLog } = await import("./audit.js");
      const nullWrite = await insertAuditLog(db, {
        action: "test.explicit_nulls",
        before: null,
        after: null,
      });
      assert.ok(nullWrite.id);
      const [nullRow] = await db`
        SELECT before_json IS NULL AS before_is_null, after_json IS NULL AS after_is_null
        FROM audit_logs WHERE id = ${nullWrite.id}::bigint`;
      assert.equal(nullRow?.before_is_null, true);
      assert.equal(nullRow?.after_is_null, true);

      const objWrite = await insertAuditLog(db, {
        action: "test.good_object",
        before: null,
        after: { status: "ok" },
      });
      assert.ok(objWrite.id);
      const [inserted] = await db`
        SELECT jsonb_typeof(after_json) AS after_type
        FROM audit_logs WHERE id = ${objWrite.id}::bigint`;
      assert.equal(inserted?.after_type, "object");
    } finally {
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
    }
  });
}

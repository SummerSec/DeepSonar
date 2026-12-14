import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabaseFence, databaseIdentity } from './platform-upgrade-database.mjs';
import { resumeRollback } from './platform-upgrade-maintenance-recovery.mjs';

const enabled = process.env.DEEPSONAR_FENCE_PG_TEST === '1';

// #1609 P1-2：同一隔离 PostgreSQL 16 实例完整验收链——
// 非空 v0.8.2 (schema 88) -> 受控重建到当前 SCHEMA_VERSION (91) -> 独立预激活原库回滚演练（不冒充回滚）
// -> 激活候选库 -> 以受限运行角色经生产 Compose backup 服务生成新归档 -> 恢复到独立空库并核对业务样本、扩展与索引
// -> 核对源库与既有权限完整保留。
test('#1609 P1-2: single isolated instance v0.8.2 controlled rebuild, pre-activation rollback, active restricted-role backup and clean-db restore', {
  skip: !enabled,
  timeout: 240_000,
}, async (t) => {
  const schedulerReq = createRequire(new URL('../apps/scheduler/package.json', import.meta.url));
  const yaml = schedulerReq('yaml');
  const { default: postgres } = await import(pathToFileURL(schedulerReq.resolve('postgres')).href);
  const { runUpgradeSchema } = await import(new URL('../apps/scheduler/dist/platform-upgrade-schema-runner.js', import.meta.url).href);
  const { SCHEMA_VERSION } = await import(new URL('../apps/scheduler/dist/schema-version.js', import.meta.url).href);

  const v082SchemaSql = execFileSync('git', ['show', 'v0.8.2:database/schema.sql'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });

  const directory = await mkdtemp(join(tmpdir(), 'p12-v082-chain-'));
  const project = `p12-${randomBytes(6).toString('hex')}`;
  const image = 'postgres:16-alpine';
  const production = yaml.parse(await readFile(new URL('./docker-compose.prod.yml', import.meta.url), 'utf8'));
  const bootstrapPassword = randomBytes(24).toString('hex');
  const sourceDb = 'deepsonar';
  const candidateDb = `ds_upgrade_${randomBytes(16).toString('hex')}`;
  const restoredDb = `ds_restored_${randomBytes(8).toString('hex')}`;

  await writeFile(
    join(directory, 'compose.yml'),
    yaml.stringify({
      services: {
        postgres: {
          image,
          environment: {
            POSTGRES_USER: 'deepsonar',
            POSTGRES_PASSWORD: bootstrapPassword,
            POSTGRES_DB: sourceDb,
          },
          ports: ['127.0.0.1::5432'],
          volumes: ['backup_data:/inspect'],
        },
        backup: {
          ...production.services.backup,
          networks: ['default'],
          depends_on: ['postgres'],
          image,
        },
      },
      volumes: { backup_data: {} },
    }),
  );

  const writeEnv = (role, rolePassword, database) => writeFile(
    join(directory, '.env'),
    [
      `POSTGRES_PASSWORD=${bootstrapPassword}`,
      `DEEPSONAR_DATABASE_USER=${role}`,
      `DEEPSONAR_DATABASE_PASSWORD=${rolePassword}`,
      `DEEPSONAR_DATABASE_NAME=${database}`,
      '',
    ].join('\n'),
  );
  await writeEnv('deepsonar', bootstrapPassword, sourceDb);

  const dc = (args, opts = {}) => execFileSync(
    'docker',
    ['compose', '-p', project, '--env-file', '.env', '-f', 'compose.yml', ...args],
    { cwd: directory, encoding: 'utf8', timeout: 120_000, ...opts },
  ).trim();

  const openClients = [];
  t.after(async () => {
    for (const client of openClients) {
      await client.end({ timeout: 5 }).catch(() => {});
    }
    try { dc(['down', '--volumes']); } finally { await rm(directory, { recursive: true, force: true }); }
  });

  dc(['up', '-d', 'postgres']);
  let ready = false;
  for (let i = 0; i < 80 && !ready; i += 1) {
    try {
      dc(['exec', '-T', 'postgres', 'pg_isready', '-h', '127.0.0.1', '-U', 'deepsonar', '-d', sourceDb]);
      ready = true;
    } catch {
      await delay(500);
    }
  }
  assert.ok(ready, 'isolated postgres container must become ready');

  const portOutput = dc(['port', 'postgres', '5432']);
  const hostPort = Number(portOutput.split(':').pop());
  assert.ok(Number.isInteger(hostPort) && hostPort > 0, `unexpected published postgres port: ${portOutput}`);

  const connectTcp = (role, password, database) => {
    const conn = postgres({
      host: '127.0.0.1',
      port: hostPort,
      username: role,
      password,
      database,
      max: 1,
      onnotice: () => {},
    });
    openClients.push(conn);
    return conn;
  };

  const runPsql = ({ role, password, database = 'postgres', sql }) => execFileSync(
    'docker',
    [
      'compose', '-p', project, '--env-file', '.env', '-f', 'compose.yml',
      'exec', '-T', '-e', 'PGPASSWORD', 'postgres',
      'psql', '-h', '127.0.0.1', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', role, '-d', database,
    ],
    {
      cwd: directory,
      input: sql,
      encoding: 'utf8',
      env: { ...process.env, PGPASSWORD: password ?? '' },
      timeout: 60_000,
    },
  );

  // 1) 在唯一隔离实例的源库上导入真实 v0.8.2 (schema 88) 并写入非空业务样本 + 既有非登录权限角色。
  const projMarker = randomUUID();
  const canvasMarker = randomUUID();
  const jobMarker = randomUUID();
  const attemptMarker = randomUUID();
  const findingMarker = randomUUID();
  const credMixedMarker = randomUUID();
  const knowledgeItemMarker = randomUUID();
  const knowledgeVersionMarker = randomUUID();
  const blobSha = 'a'.repeat(64);
  const govHash = 'c'.repeat(64);
  const frozenSnapshot = { agent_cli: 'claude-code', model: 'legacy-v082-snapshot', preserved: true };
  const mixedCatalog = [
    {
      schema: 'deepsonar.model-descriptor/v1',
      provider: 'openai',
      model_id: 'v082-mixed-model',
      display_name: 'v082-mixed-model',
      context_window: 128_000,
      max_output_tokens: 4096,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: false,
      reasoning_efforts: [],
      input_modalities: ['text'],
      output_modalities: ['text'],
      cost: null,
      rate_limits: null,
      compatible_agent_clis: ['claude-code', 'pi', 'codex'],
      health_status: 'verified',
      catalog_revision: 'v0.8.2-chain-fixture',
    },
  ];

  const sourceBootstrap = connectTcp('deepsonar', bootstrapPassword, sourceDb);
  await sourceBootstrap.unsafe(v082SchemaSql);
  assert.equal(Number((await sourceBootstrap`SELECT version FROM schema_meta WHERE id = 'global'`)[0]?.version), 88);
  await sourceBootstrap.unsafe("CREATE ROLE legacy_audit_ro NOLOGIN; GRANT USAGE ON SCHEMA public TO legacy_audit_ro; GRANT SELECT ON public.projects TO legacy_audit_ro;");
  await sourceBootstrap`INSERT INTO projects (id, name) VALUES (${projMarker}, 'v082-upgrade-sample-project')`;
  await sourceBootstrap`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasMarker}, ${projMarker}, 'v082-sample-canvas', ${sourceBootstrap.json({})})`;
  await sourceBootstrap`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json) VALUES (${canvasMarker}, 'root', 'root', 'analysis_complete', ${sourceBootstrap.json({})})`;
  await sourceBootstrap`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json) VALUES (${jobMarker}, ${projMarker}, ${canvasMarker}, 'audit', 'succeeded', ${sourceBootstrap.json({})}, ${sourceBootstrap.json(frozenSnapshot)})`;
  await sourceBootstrap`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, state_json) VALUES (${attemptMarker}, ${jobMarker}, 1, 'succeeded', 'terminal', ${sourceBootstrap.json({ version: 1, attempt_id: attemptMarker, job_id: jobMarker })})`;
  await sourceBootstrap`
    INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status)
    VALUES (${findingMarker}, ${projMarker}, ${jobMarker}, 'fp-v082-sqli', 'v082 SQL injection login bypass', 'high', 'src/auth/login.ts:42', 'trgm searchable v082 summary', 'injection', 'confirmed')`;
  await sourceBootstrap`
    INSERT INTO credentials (id, name, kind, provider, ciphertext, nonce, auth_tag, fingerprint, last4, model_catalog_json)
    VALUES (${credMixedMarker}, 'v082-mixed-cred', 'llm_provider', 'openai', 'fixture', 'fixture', 'fixture', 'v082-mixed-cred', '1234', ${sourceBootstrap.json(mixedCatalog)})`;
  await sourceBootstrap`INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri) VALUES (${blobSha}, 24, 'text/markdown', ${`test://${blobSha}`})`;
  await sourceBootstrap`INSERT INTO project_knowledge_items (id, project_id, kind, logical_key, title, status) VALUES (${knowledgeItemMarker}, ${projMarker}, 'memory', 'v082/sample', 'v082 历史知识条目', 'draft')`;
  await sourceBootstrap`
    INSERT INTO project_knowledge_versions (id, project_id, item_id, version, content_sha256, creator_job_id, creator_attempt_id, created_by_type, sources_json, governance_hash)
    VALUES (${knowledgeVersionMarker}, ${projMarker}, ${knowledgeItemMarker}, 1, ${blobSha}, ${jobMarker}, ${attemptMarker}, 'job', '[]'::jsonb, ${govHash})`;
  await sourceBootstrap`UPDATE project_knowledge_items SET status = 'active', active_version_id = ${knowledgeVersionMarker} WHERE id = ${knowledgeItemMarker}`;
  await sourceBootstrap`
    UPDATE global_settings
    SET claims_paused = true, claims_pause_reason = 'platform_upgrade', claims_paused_by = 'p12-chain-test', claims_paused_at = now()
    WHERE id = 'global'`;
  await sourceBootstrap.end({ timeout: 5 });

  // 2) 建立真实维护管理员并封锁旧运行账号，对源库生成真实备份摘要后克隆候选库（保留源库与既有权限）。
  const operationId = randomUUID();
  const admin = databaseIdentity('ds_admin');
  const preparingRuntime = { ...databaseIdentity('ds_runtime'), database: candidateDb };
  const rollbackRuntime = { ...databaseIdentity('ds_runtime'), database: sourceDb };
  const activeRuntime = { ...databaseIdentity('ds_runtime'), database: candidateDb };

  const fence = createDatabaseFence({
    runSql: runPsql,
    runtimeRole: 'deepsonar',
    bootstrapPassword,
    admin,
    operationId,
    runtimeIdentities: [preparingRuntime.role, rollbackRuntime.role, activeRuntime.role],
    dedicatedDatabases: [sourceDb, candidateDb],
  });
  await fence.bootstrap();
  const fenceReceipt = await fence.fence();
  assert.equal(fenceReceipt.stage, 'fenced');
  assert.throws(
    () => runPsql({ role: 'deepsonar', password: bootstrapPassword, database: sourceDb, sql: 'SELECT 1;' }),
    /not permitted to log in/,
  );

  const sourceBackupBytes = execFileSync(
    'docker',
    [
      'compose', '-p', project, '--env-file', '.env', '-f', 'compose.yml',
      'exec', '-T', '-e', 'PGPASSWORD', 'postgres',
      'pg_dump', '-h', '127.0.0.1', '-U', admin.role, '-d', sourceDb, '--format=custom',
    ],
    { cwd: directory, env: { ...process.env, PGPASSWORD: admin.password }, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
  );
  assert.equal(sourceBackupBytes.subarray(0, 5).toString(), 'PGDMP');
  const verifiedBackupSha256 = createHash('sha256').update(sourceBackupBytes).digest('hex');

  const adminPostgres = connectTcp(admin.role, admin.password, 'postgres');
  await adminPostgres.unsafe(`CREATE DATABASE "${candidateDb}" TEMPLATE "${sourceDb}"`);

  // 3) 在候选库上执行真实受控重建（v0.8.2 schema 88 -> 当前 SCHEMA_VERSION 91）。
  const adminCandidate = connectTcp(admin.role, admin.password, candidateDb);
  const reserved = await adminCandidate.reserve();
  try {
    const planResult = await runUpgradeSchema(reserved, { action: 'plan', candidate_database: candidateDb });
    assert.equal(planResult.ok, true, `unexpected plan blocking_errors: ${JSON.stringify(planResult.plan.blocking_errors)}`);
    assert.equal(planResult.plan.source_schema_version, 88);
    assert.equal(planResult.plan.target_schema_version, SCHEMA_VERSION);

    const applied = await runUpgradeSchema(reserved, {
      action: 'apply',
      candidate_database: candidateDb,
      expected_plan_hash: planResult.plan.plan_hash,
      verified_backup_sha256: verifiedBackupSha256,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
  } finally {
    reserved.release();
  }
  assert.equal(Number((await adminCandidate`SELECT version FROM schema_meta WHERE id = 'global'`)[0]?.version), SCHEMA_VERSION);
  assert.equal(String((await adminCandidate`SELECT to_regnamespace('deepsonar_rebuild_src')::text AS s`)[0]?.s), 'deepsonar_rebuild_src');

  // 4) 受支持的预激活阶段单独演练原库回滚（未激活候选库；严禁拿激活后备份恢复冒充回滚）。
  await fence.createRuntime(preparingRuntime);
  const preparingTokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  await adminCandidate`
    UPDATE platform_upgrade_state
    SET phase = 'preparing', generation = ${operationId}, runtime_role = ${preparingRuntime.role},
        target_version = '0.8.5', worker_generation_token_hash = ${preparingTokenHash}
    WHERE id = 'global'`;

  // 预激活校验拒绝候选库：停用 preparingRuntime -> 为原库签发受限回滚角色 -> 通过 resumeRollback 恢复原库。
  await fence.suspendRuntime(preparingRuntime.role, { database: candidateDb, generation: operationId });
  assert.throws(
    () => runPsql({ role: preparingRuntime.role, password: preparingRuntime.password, database: candidateDb, sql: 'SELECT 1;' }),
    /not permitted to log in/,
  );
  await fence.createRuntime(rollbackRuntime);

  const rollbackJournal = { generation: operationId, status: 'rolled_back', receipts: {}, binding: { project } };
  const rollbackSecrets = {
    generation: operationId,
    source: { database: sourceDb, values: { DEEPSONAR_VERSION: '0.8.2' } },
    rollbackRuntime,
    inventory: { nodes: [] },
  };
  const adminScalar = async ({ database, sql }) => {
    const out = runPsql({ role: admin.role, password: admin.password, database, sql }).trim();
    if (out === 't') return true;
    if (out === 'f') return false;
    return out;
  };
  const adminRows = async ({ database, sql }) => runPsql({ role: admin.role, password: admin.password, database, sql });

  const rollbackResult = await resumeRollback({
    state: rollbackJournal,
    saved: rollbackSecrets,
    inspectCandidate: async () => ({ status: 'inactive' }),
    scalar: adminScalar,
    rows: adminRows,
    saveJournal: async (next) => Object.assign(rollbackJournal, next),
    saveSecrets: async (next) => Object.assign(rollbackSecrets, next),
    configure: async () => {},
    start: async () => {},
    verify: async () => {
      assert.equal(await adminScalar({ database: sourceDb, sql: "SELECT claims_paused FROM global_settings WHERE id = 'global'" }), false);
    },
    startBackup: async () => {},
  });
  assert.equal(rollbackResult.status, 'rollback_resumed');

  // 核对原库回滚后仍在 v0.8.2 (schema 88)，原始业务数据与既有角色权限完好。
  const rollbackConn = connectTcp(rollbackRuntime.role, rollbackRuntime.password, sourceDb);
  assert.equal(Number((await rollbackConn`SELECT version FROM schema_meta WHERE id = 'global'`)[0]?.version), 88);
  assert.equal((await rollbackConn`SELECT name FROM projects WHERE id = ${projMarker}`)[0]?.name, 'v082-upgrade-sample-project');
  assert.deepEqual(
    (await rollbackConn`SELECT model_catalog_json FROM credentials WHERE id = ${credMixedMarker}`)[0]?.model_catalog_json?.[0]?.compatible_agent_clis,
    ['claude-code', 'pi', 'codex'],
    '原库回滚必须保留原始 v0.8.2 凭据数据',
  );
  await rollbackConn.end({ timeout: 5 });

  // 5) 重新进入升级窗口并激活 schema 91 候选库 -> 以受限运行角色经生产 backup 服务生成新归档 -> 恢复到独立空库。
  const adminSource = connectTcp(admin.role, admin.password, sourceDb);
  await adminSource`
    UPDATE global_settings
    SET claims_paused = true, claims_pause_reason = 'platform_upgrade', claims_paused_by = 'p12-chain-activate', claims_paused_at = now()
    WHERE id = 'global'`;
  await fence.revokeRuntime(rollbackRuntime.role);
  await fence.revokeRuntime(preparingRuntime.role);
  await fence.createRuntime(activeRuntime);

  const activePrivs = (await adminCandidate`
    SELECT
      (SELECT rolsuper FROM pg_roles WHERE rolname = ${activeRuntime.role}) AS is_super,
      (SELECT rolinherit FROM pg_roles WHERE rolname = ${activeRuntime.role}) AS is_inherit,
      has_schema_privilege(${activeRuntime.role}, 'public', 'CREATE') AS can_create_public,
      has_schema_privilege(${activeRuntime.role}, 'deepsonar_rebuild_src', 'USAGE') AS can_use_staging`)[0];
  assert.equal(activePrivs.is_super, false);
  assert.equal(activePrivs.is_inherit, false);
  assert.equal(activePrivs.can_create_public, false);
  assert.equal(activePrivs.can_use_staging, false, '受限运行角色不得拥有维护暂存 schema 权限');

  const activeGen = randomUUID();
  const activeTokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  await adminCandidate`
    UPDATE platform_upgrade_state
    SET phase = 'active', generation = ${activeGen}, runtime_role = ${activeRuntime.role},
        target_version = '0.8.5', worker_generation_token_hash = ${activeTokenHash}
    WHERE id = 'global'`;
  await adminCandidate`
    UPDATE global_settings
    SET claims_paused = false, claims_pause_reason = NULL, claims_pause_note = NULL, claims_paused_by = NULL, claims_paused_at = NULL
    WHERE id = 'global'`;

  // 激活后禁止再调用 resumeRollback 回切原库（不得用错误回滚路径）。
  await assert.rejects(
    resumeRollback({
      state: { generation: activeGen, status: 'rolled_back', receipts: { activate: { active: true } }, activation: { active: true } },
      saved: { generation: activeGen, source: { database: sourceDb, values: { DEEPSONAR_VERSION: '0.8.2' } }, rollbackRuntime: activeRuntime, inventory: { nodes: [] } },
      inspectCandidate: async () => ({ status: 'active' }),
      scalar: adminScalar,
      rows: adminRows,
      saveJournal: async () => {},
      saveSecrets: async () => {},
      configure: async () => {},
      start: async () => {},
      verify: async () => {},
      startBackup: async () => {},
    }),
    /active or uncertain target cannot resume source/,
  );

  // 用生产 Compose backup 服务（以受限运行角色连接已激活候选库）生成新的 .sql.gz 归档。
  await writeEnv(activeRuntime.role, activeRuntime.password, candidateDb);
  dc(['up', '-d', 'backup']);
  let backupDone = false;
  for (let i = 0; i < 80 && !backupDone; i += 1) {
    if (dc(['logs', 'backup']).includes('[backup] done')) {
      backupDone = true;
      break;
    }
    await delay(500);
  }
  assert.ok(backupDone, `backup service did not complete:\n${dc(['logs', 'backup'])}`);
  const archives = dc(['exec', '-T', 'postgres', 'ls', '-A', '/inspect']).split(/\r?\n/u).filter(Boolean);
  assert.equal(archives.length, 1);
  const archiveName = archives[0];
  assert.match(archiveName, /^deepsonar-\d{8}-\d{6}\.sql\.gz$/u);
  dc(['stop', 'backup']);

  // 6) 在独立空库恢复新归档，核对 schema 91、业务样本、pg_trgm 扩展、GIN/覆盖索引及排除维护 schema。
  await adminPostgres.unsafe(`CREATE DATABASE "${restoredDb}" TEMPLATE template0`);
  execFileSync(
    'docker',
    [
      'compose', '-p', project, '--env-file', '.env', '-f', 'compose.yml',
      'exec', '-T', '-e', 'PGPASSWORD', 'postgres',
      'sh', '-ec',
      'set -o pipefail; gzip -dc "/inspect/$1" | psql -h 127.0.0.1 -Xq -v ON_ERROR_STOP=1 -U "$2" -d "$3"',
      'restore', archiveName, admin.role, restoredDb,
    ],
    { cwd: directory, env: { ...process.env, PGPASSWORD: admin.password }, encoding: 'utf8', timeout: 120_000 },
  );

  const restored = connectTcp(admin.role, admin.password, restoredDb);
  assert.equal(Number((await restored`SELECT version FROM schema_meta WHERE id = 'global'`)[0]?.version), SCHEMA_VERSION);
  assert.equal((await restored`SELECT claims_paused FROM global_settings WHERE id = 'global'`)[0]?.claims_paused, false);
  assert.equal((await restored`SELECT name FROM projects WHERE id = ${projMarker}`)[0]?.name, 'v082-upgrade-sample-project');
  assert.equal((await restored`SELECT title FROM canvases WHERE id = ${canvasMarker}`)[0]?.title, 'v082-sample-canvas');
  assert.deepEqual((await restored`SELECT agent_snapshot_json FROM jobs WHERE id = ${jobMarker}`)[0]?.agent_snapshot_json, frozenSnapshot);
  assert.equal((await restored`SELECT title, verify_status FROM findings WHERE id = ${findingMarker}`)[0]?.verify_status, 'confirmed');
  assert.equal((await restored`SELECT title, status, active_version_id FROM project_knowledge_items WHERE id = ${knowledgeItemMarker}`)[0]?.active_version_id, knowledgeVersionMarker);
  assert.deepEqual(
    (await restored`SELECT model_catalog_json FROM credentials WHERE id = ${credMixedMarker}`)[0]?.model_catalog_json?.[0]?.compatible_agent_clis,
    ['pi'],
    '恢复后的独立空库必须保留重建清洗后的凭据兼容列表',
  );
  assert.equal((await restored`SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`)[0]?.extname, 'pg_trgm');
  const restoredIndexes = new Set(
    (await restored`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`).map((row) => String(row.indexname)),
  );
  for (const expectedIndex of [
    'findings_title_trgm',
    'findings_location_trgm',
    'findings_summary_trgm',
    'canvas_coverage_items_canvas_status_idx',
  ]) {
    assert.ok(restoredIndexes.has(expectedIndex), `restored database missing expected index: ${expectedIndex}`);
  }
  const trgmHit = await restored`SELECT id FROM findings WHERE title % 'SQL injection login bypass'`;
  assert.ok(trgmHit.some((row) => String(row.id) === findingMarker), 'restored pg_trgm index query must return migrated finding');
  assert.equal((await restored`SELECT to_regnamespace('deepsonar_rebuild_src')::text AS s`)[0]?.s ?? null, null, '归档恢复库不得包含维护暂存 schema');
  assert.equal((await adminCandidate`SELECT to_regnamespace('deepsonar_rebuild_src')::text AS s`)[0]?.s, 'deepsonar_rebuild_src', '候选库自身维护暂存 schema 不受备份影响');

  // 7) 核对源库与既有权限在整个升级/回滚/备份/恢复链后依然完整保留。
  assert.equal(Number((await adminSource`SELECT version FROM schema_meta WHERE id = 'global'`)[0]?.version), 88);
  assert.equal((await adminSource`SELECT name FROM projects WHERE id = ${projMarker}`)[0]?.name, 'v082-upgrade-sample-project');
  assert.deepEqual(
    (await adminSource`SELECT model_catalog_json FROM credentials WHERE id = ${credMixedMarker}`)[0]?.model_catalog_json?.[0]?.compatible_agent_clis,
    ['claude-code', 'pi', 'codex'],
  );
  assert.equal(
    (await adminPostgres`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = ${sourceDb}`)[0]?.owner,
    'deepsonar',
    '源库所有者必须保持原状',
  );
  assert.equal(
    (await adminSource`SELECT has_table_privilege('legacy_audit_ro', 'public.projects', 'SELECT') AS ok`)[0]?.ok,
    true,
    '源库既有角色表权限必须完整保留',
  );
  assert.equal((await adminSource`SELECT to_regnamespace('deepsonar_rebuild_src')::text AS s`)[0]?.s ?? null, null);
});

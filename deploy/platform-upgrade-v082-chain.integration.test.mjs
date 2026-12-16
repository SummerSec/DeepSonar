import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabaseFence, databaseIdentity } from './platform-upgrade-database.mjs';
import { maintenanceHostAdapter } from './platform-upgrade-maintenance-host.mjs';
import { durablePrivateWrite } from './platform-upgrade-maintenance-transport.mjs';
import { runMaintenanceUpgrade } from './platform-upgrade-maintenance.mjs';
import { resumeRollback } from './platform-upgrade-maintenance-recovery.mjs';

const enabled = process.env.DEEPSONAR_FENCE_PG_TEST === '1';

// #1609 P1-2：同一隔离 PostgreSQL 16 实例 + 真实控制面容器（scheduler / web / image-admission
// 以官方 node:24-alpine 挂载真实编译产物运行，复用真实 deploy/docker-compose.prod.yml 与宿主覆盖文件
// docker-compose.override.yml；不是含 Lean 4 的全量生产 Dockerfile.scheduler 构建）：
// 1. 源库导入真实 v0.8.2 (schema 88) 非空业务样本与既有权限角色，校验 host.deploymentBinding 覆盖主/覆盖 Compose 哈希；
// 2. 独立预激活回滚演练：候选库 1 重建到最新 schema 并在真实控制面容器启动 preparing 态，
//    实测真实 scheduler /health 与 web /api/health 返回 maintenance_ready=true、业务路由 /api/projects 返回 503 PLATFORM_MAINTENANCE、
//    image-admission 进程正常受控存活且 backup 已停机；verifyPreparing 拒绝后经真实 rollbackPreparing 与 resumeRollback 恢复原库并产出原库备份；
// 3. 独立成功升级路径：新建全新候选库 2，经 runMaintenanceUpgrade 完整执行 check/plan -> pause/fence -> backup
//    -> rebuild (88->最新) -> preparing（再次实测真实控制面维护态 /health 与 503）-> 原子 activate
//    -> 实测同一真实 scheduler/web 进程自动切到 ready=true 且 /api/projects 解除 503 维护拦截 -> host.startActiveBackup (受限运行角色)；
// 4. 将受限运行角色经真实 docker-compose.prod.yml backup 服务产出的新归档恢复至独立空库，核对最新 schema、业务样本、pg_trgm 扩展、
//    GIN/覆盖索引、维护暂存 schema 排除，并验证宿主 override 删除 --exclude-schema 时被 startActiveBackup fail-closed 拒绝、
//    激活后回滚被 fail-closed 拒绝、源库与既有权限完好保留。
async function reserveFreePort() {
  const server = createServer();
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise((res) => server.close(res));
  assert.ok(Number.isInteger(port) && port > 0, 'failed to allocate ephemeral port');
  return port;
}

test('#1609 P1-2: single isolated instance v0.8.2 real control-plane /health maintenance readiness, compose override, rollback, upgrade and restore', {
  skip: !enabled,
  timeout: 360_000,
}, async (t) => {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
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
  const pgImage = 'postgres:16-alpine';
  const nodeImage = 'node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5';
  const targetVersion = '0.8.6';
  const bootstrapPassword = randomBytes(24).toString('hex');
  const masterKeyHex = randomBytes(32).toString('hex');
  const pgPort = await reserveFreePort();
  const webPort = await reserveFreePort();
  const siloApiPort = await reserveFreePort();
  const siloConsolePort = await reserveFreePort();
  const sourceDb = 'deepsonar';
  const candidateDb1 = `ds_upgrade_${randomBytes(16).toString('hex')}`;
  const candidateDb2 = `ds_upgrade_${randomBytes(16).toString('hex')}`;
  const restoredDb = `ds_restored_${randomBytes(8).toString('hex')}`;

  await copyFile(new URL('./docker-compose.prod.yml', import.meta.url), join(directory, 'docker-compose.prod.yml'));
  await copyFile(new URL('./postgres-ready.sh', import.meta.url), join(directory, 'postgres-ready.sh'));
  await writeFile(join(directory, 'master.key'), `${masterKeyHex}\n`, { mode: 0o600 });
  await mkdir(join(directory, 'bootstrap-admin'), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'bootstrap-admin', 'password'), 'RehearsalAdminPass!2026\n', { mode: 0o600 });

  // 真实宿主覆盖文件：保留 docker-compose.prod.yml 的 backup 服务与网络拓扑，
  // 覆盖控制面为真实编译产物运行时（fs blob、fake agent 模式、不连外网）并挂载 backup_data 只读检查点。
  await writeFile(
    join(directory, 'docker-compose.override.yml'),
    yaml.stringify({
      services: {
        postgres: {
          volumes: ['backup_data:/inspect'],
        },
        scheduler: {
          working_dir: '/opt/deepsonar',
          command: [
            'node',
            '--import',
            '/opt/deepsonar/apps/scheduler/dist/domains/project-finding-research/quality-source-bootstrap.js',
            '/opt/deepsonar/apps/scheduler/dist/index.js',
          ],
          environment: {
            AGENT_MODE: 'fake',
            BLOB_STORE: 'fs',
            DEEPSONAR_MASTER_KEY_FILE: '/run/secrets/deepsonar_master_key',
            DEEPSONAR_VULNOLOGY_ENABLED: 'false',
            DEEPSONAR_SKILL_SOURCE_BOOT_SYNC: 'false',
            DEEPSONAR_SKILL_SOURCE_REFRESH_INTERVAL_SEC: '0',
          },
          volumes: [`${repoRoot}:/opt/deepsonar:ro`],
        },
        web: {
          working_dir: '/opt/deepsonar',
          command: ['node', '/opt/deepsonar/deploy/web-server.mjs'],
          environment: {
            PUBLIC_ROOT: '/opt/deepsonar/apps/web/dist',
            SCHEDULER_URL: 'http://scheduler:3100',
          },
          volumes: [`${repoRoot}:/opt/deepsonar:ro`],
        },
        'image-admission': {
          working_dir: '/opt/deepsonar',
          command: ['node', '/opt/deepsonar/apps/image-admission/dist/index.js'],
          environment: {
            DEEPSONAR_MASTER_KEY_FILE: '/run/secrets/deepsonar_master_key',
            DEEPSONAR_IMAGE_ADMISSION_POLL_MS: '60000',
          },
          volumes: [`${repoRoot}:/opt/deepsonar:ro`],
        },
      },
      volumes: {
        admission_scan: {
          name: `${project}_admission_scan`,
        },
      },
    }),
  );

  const composeFiles = ['docker-compose.prod.yml', 'docker-compose.override.yml'];
  const composeArgs = composeFiles.flatMap((file) => ['-f', file]);
  const writeEnv = (role, rolePassword, database, generation = '') => writeFile(
    join(directory, '.env'),
    [
      `POSTGRES_IMAGE=${pgImage}`,
      `POSTGRES_PASSWORD=${bootstrapPassword}`,
      `POSTGRES_BIND=127.0.0.1:${pgPort}`,
      `DEEPSONAR_WEB_PORT=127.0.0.1:${webPort}`,
      `SILO_API_BIND=127.0.0.1:${siloApiPort}`,
      `SILO_CONSOLE_BIND=127.0.0.1:${siloConsolePort}`,
      'BLOB_S3_ACCESS_KEY_ID=rehearsal-s3-unused',
      'BLOB_S3_SECRET_ACCESS_KEY=rehearsal-s3-unused',
      `DEEPSONAR_SCHEDULER_IMAGE=${nodeImage}`,
      `DEEPSONAR_WEB_IMAGE=${nodeImage}`,
      `DEEPSONAR_IMAGE_ADMISSION_IMAGE=${nodeImage}`,
      `DEEPSONAR_VERSION=${targetVersion}`,
      `DEEPSONAR_UPGRADE_GENERATION=${generation}`,
      `DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME=${project}_gw`,
      `DEEPSONAR_DATABASE_USER=${role}`,
      `DEEPSONAR_DATABASE_PASSWORD=${rolePassword}`,
      `DEEPSONAR_DATABASE_NAME=${database}`,
      '',
    ].join('\n'),
  );
  await writeEnv('deepsonar', bootstrapPassword, sourceDb, '');

  const dc = (args, opts = {}) => execFileSync(
    'docker',
    ['compose', '-p', project, '--env-file', '.env', ...composeArgs, ...args],
    { cwd: directory, encoding: 'utf8', timeout: 120_000, ...opts },
  ).trim();

  const openClients = [];
  t.after(async () => {
    for (const client of openClients) {
      await client.end({ timeout: 5 }).catch(() => {});
    }
    try { dc(['down', '--volumes']); } finally { await rm(directory, { recursive: true, force: true }); }
  });

  const probePostgres = () => dc(['exec', '-T', 'postgres', 'bash', '/usr/local/bin/deepsonar-postgres-ready.sh']);
  dc(['up', '-d', 'postgres']);
  let ready = false;
  for (let i = 0; i < 80 && !ready; i += 1) {
    try {
      probePostgres();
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
      'compose', '-p', project, '--env-file', '.env', ...composeArgs,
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

  const listArchives = () => dc(['exec', '-T', 'postgres', 'ls', '-A', '/inspect'])
    .split(/\r?\n/u)
    .filter((name) => /^deepsonar-\d{8}-\d{6}\.sql\.gz$/u.test(name));
  const waitForNewArchive = async (previousCount) => {
    for (let i = 0; i < 80; i += 1) {
      if (listArchives().length > previousCount && dc(['logs', 'backup']).includes('[backup] done')) {
        return listArchives();
      }
      await delay(500);
    }
    throw new Error(`backup service did not produce a new archive:\n${dc(['logs', 'backup'])}`);
  };

  // 1) 在唯一隔离实例的源库导入真实 v0.8.2 (schema 88) 并写入非空业务样本 + 既有非登录权限角色。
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
  await sourceBootstrap.unsafe('CREATE ROLE legacy_audit_ro NOLOGIN; GRANT USAGE ON SCHEMA public TO legacy_audit_ro; GRANT SELECT ON public.projects TO legacy_audit_ro;');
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
  await sourceBootstrap.end({ timeout: 5 });

  const host = maintenanceHostAdapter({ directory, projectName: project, composeFiles, webUrl: `http://127.0.0.1:${webPort}` });
  const realBinding = await host.deploymentBinding();
  assert.deepEqual(
    realBinding.composeFiles,
    composeFiles.map((file) => resolve(directory, file)),
    'deploymentBinding must record both prod compose and host override file',
  );
  assert.equal(realBinding.composeHashes.length, 2, 'deploymentBinding must hash both compose files');
  const admin = databaseIdentity('ds_admin');
  const adminOperationIdRef = { value: null };
  const clusterIdRef = { value: null };
  const binding = realBinding;
  const bindingHash = createHash('sha256').update(JSON.stringify(binding)).digest('hex');

  const pollControlPlaneHealth = async (predicate, label, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs;
    let lastError = 'no response';
    while (Date.now() < deadline) {
      try {
        const raw = dc(['exec', '-T', 'scheduler', 'node', '-e', "fetch('http://127.0.0.1:3100/health').then(async r=>{if(!r.ok)throw new Error('HTTP '+r.status);console.log(await r.text())}).catch(e=>{console.error(e);process.exit(1)})"]);
        const health = JSON.parse(raw);
        if (predicate(health)) return health;
        lastError = JSON.stringify(health);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await delay(1000);
    }
    const logs = [
      `=== scheduler logs ===\n${(() => { try { return dc(['logs', '--tail', '60', 'scheduler']); } catch { return ''; } })()}`,
      `=== web logs ===\n${(() => { try { return dc(['logs', '--tail', '30', 'web']); } catch { return ''; } })()}`,
      `=== image-admission logs ===\n${(() => { try { return dc(['logs', '--tail', '30', 'image-admission']); } catch { return ''; } })()}`,
    ].join('\n');
    throw new Error(`${label} timed out (last=${lastError}):\n${logs}`);
  };

  const pollWebFetch = async (urlPath, predicate, label, timeoutMs = 45_000) => {
    const deadline = Date.now() + timeoutMs;
    let lastInfo = 'no response';
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${webPort}${urlPath}`, { signal: AbortSignal.timeout(5_000) });
        const text = await res.text();
        if (predicate(res.status, text)) return { status: res.status, text };
        lastInfo = `status=${res.status} body=${text.slice(0, 200)}`;
      } catch (err) {
        lastInfo = err instanceof Error ? err.message : String(err);
      }
      await delay(750);
    }
    throw new Error(`${label} timed out (last=${lastInfo})`);
  };

  const adminScalar = async ({ database, sql }) => {
    const out = runPsql({ role: admin.role, password: admin.password, database, sql }).trim();
    if (out === 't') return true;
    if (out === 'f') return false;
    return out;
  };
  const adminRows = async ({ database, sql }) => runPsql({ role: admin.role, password: admin.password, database, sql });

  const dumpSourceBackupSha256 = () => {
    const bytes = execFileSync(
      'docker',
      [
        'compose', '-p', project, '--env-file', '.env', ...composeArgs,
        'exec', '-T', '-e', 'PGPASSWORD', 'postgres',
        'pg_dump', '-h', '127.0.0.1', '-U', admin.role, '-d', sourceDb, '--format=custom',
      ],
      { cwd: directory, env: { ...process.env, PGPASSWORD: admin.password }, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
    );
    assert.equal(bytes.subarray(0, 5).toString(), 'PGDMP');
    return createHash('sha256').update(bytes).digest('hex');
  };

  const inspectCandidateActivation = async (state, candidateDatabase, runtimeRole) => {
    if (!adminOperationIdRef.value) {
      return { status: 'inactive', generation: state.generation };
    }
    const exists = await adminScalar({
      database: 'postgres',
      sql: `SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = '${candidateDatabase}')`,
    });
    if (!exists) return { status: 'inactive', generation: state.generation };
    const hasTable = await adminScalar({
      database: candidateDatabase,
      sql: "SELECT to_regclass('public.platform_upgrade_state') IS NOT NULL",
    });
    if (!hasTable) return { status: 'inactive', generation: state.generation };
    const row = (await adminRows({
      database: candidateDatabase,
      sql: "SELECT phase || '|' || generation || '|' || runtime_role || '|' || target_version FROM platform_upgrade_state WHERE id = 'global'",
    })).trim();
    const [phase, generation, role, version] = row.split('|');
    if (phase === 'active' && generation === state.generation && role === runtimeRole && version === state.target.version) {
      return { status: 'active', generation: state.generation, receipt_id: state.generation };
    }
    return { status: 'inactive', generation: state.generation };
  };

  const buildUpgradeController = ({
    candidateDatabase,
    runtime,
    rollbackRuntime,
    currentRuntimeRole,
    bootstrapPwd,
    adminOperationIdRef,
    clusterIdRef,
    rejectPreparing,
  }) => {
    let journal;
    let fence;
    let verifiedBackupSha256 = null;
    const savedState = {
      bindingHash,
      inventory: { nodes: [] },
      registeredWorkerIds: [],
      source: { database: sourceDb, values: { DEEPSONAR_VERSION: '0.8.2' } },
      runtime,
      rollbackRuntime,
      candidateDatabase,
    };

    const writeIdentity = async (generation) => {
      savedState.generation = generation;
      await durablePrivateWrite(join(directory, '.upgrade', `identity-${generation}.json`), JSON.stringify(savedState));
    };

    const io = {
      readJournal: async () => journal,
      writeJournal: async (next) => { journal = structuredClone(next); },
      deploymentBinding: async () => binding,
      resolveTarget: async (version) => ({ version, values: {} }),
      plan: async () => {
        const conn = connectTcp(
          adminOperationIdRef.value ? admin.role : currentRuntimeRole,
          adminOperationIdRef.value ? admin.password : bootstrapPwd,
          sourceDb,
        );
        const reserved = await conn.reserve();
        try {
          const result = await runUpgradeSchema(reserved, {
            action: 'plan',
            source_database: sourceDb,
            candidate_database: candidateDatabase,
          });
          assert.equal(result.ok, true, `unexpected plan blockers: ${JSON.stringify(result.plan.blocking_errors)}`);
          assert.equal(result.plan.source_schema_version, 88);
          assert.equal(result.plan.target_schema_version, SCHEMA_VERSION);
          return result.plan;
        } finally {
          reserved.release();
          await conn.end({ timeout: 5 });
        }
      },
      prepareIdentity: async (state) => {
        fence = createDatabaseFence({
          runSql: runPsql,
          runtimeRole: currentRuntimeRole,
          ...(bootstrapPwd ? { bootstrapPassword: bootstrapPwd } : {}),
          admin,
          operationId: state.generation,
          adminOperationId: adminOperationIdRef.value ?? state.generation,
          ...(clusterIdRef.value ? { expectedClusterSystemIdentifier: clusterIdRef.value } : {}),
          runtimeIdentities: rollbackRuntime ? [runtime.role, rollbackRuntime.role] : [runtime.role],
          dedicatedDatabases: [sourceDb, candidateDatabase],
        });
        const boot = await fence.bootstrap();
        if (!adminOperationIdRef.value) adminOperationIdRef.value = state.generation;
        if (!clusterIdRef.value) clusterIdRef.value = boot.clusterSystemIdentifier;
        await writeIdentity(state.generation);
        return { admin: admin.role, generation: state.generation };
      },
      pauseAndDrain: async (state) => {
        await adminRows({
          database: sourceDb,
          sql: `UPDATE global_settings SET claims_paused = true, claims_pause_reason = 'platform_upgrade', claims_paused_by = 'p12-${state.generation}', claims_paused_at = now() WHERE id = 'global'`,
        });
        return { paused: true };
      },
      fence: async () => fence.fence(),
      backup: async () => {
        verifiedBackupSha256 = dumpSourceBackupSha256();
        return { sha256: verifiedBackupSha256 };
      },
      candidate: async () => {
        await adminRows({ database: 'postgres', sql: `CREATE DATABASE "${candidateDatabase}" TEMPLATE "${sourceDb}"` });
        return { database: candidateDatabase };
      },
      rebuild: async (state) => {
        const conn = connectTcp(admin.role, admin.password, candidateDatabase);
        const reserved = await conn.reserve();
        try {
          const applied = await runUpgradeSchema(reserved, {
            action: 'apply',
            candidate_database: candidateDatabase,
            expected_plan_hash: state.plan.plan_hash,
            verified_backup_sha256: verifiedBackupSha256,
          });
          assert.equal(applied.ok, true);
          assert.equal(applied.applied, true);
          return { ok: true, plan_hash: state.plan.plan_hash };
        } finally {
          reserved.release();
          await conn.end({ timeout: 5 });
        }
      },
      configurePreparing: async (state) => {
        const tokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
        await adminRows({
          database: candidateDatabase,
          sql: `UPDATE platform_upgrade_state SET phase = 'preparing', generation = '${state.generation}', runtime_role = '${runtime.role}', target_version = '${state.target.version}', worker_generation_token_hash = '${tokenHash}' WHERE id = 'global'`,
        });
        await fence.createRuntime(runtime);
        await writeEnv(runtime.role, runtime.password, candidateDatabase, state.generation);
        await writeIdentity(state.generation);
        return { configured: true, database: candidateDatabase };
      },
      startPreparing: async (state) => {
        dc(['stop', 'backup']);
        return host.startPreparing(state);
      },
      verifyPreparing: async (state) => {
        assert.equal(dc(['ps', '--status', 'running', '-q', 'backup']), '');
        const version = Number(await adminScalar({ database: candidateDatabase, sql: "SELECT version FROM schema_meta WHERE id = 'global'" }));
        assert.equal(version, SCHEMA_VERSION);
        const phase = await adminScalar({ database: candidateDatabase, sql: "SELECT phase FROM platform_upgrade_state WHERE id = 'global'" });
        assert.equal(phase, 'preparing');
        // 真实控制面维护态就绪校验：scheduler /health、web /api/health、业务接口 503 PLATFORM_MAINTENANCE 与 image-admission 存活。
        const maintHealth = await pollControlPlaneHealth(
          (h) => h.ok === true && h.ready === false && h.maintenance === true && h.maintenance_ready === true
            && h.upgrade_phase === 'preparing' && h.upgrade_generation === state.generation && h.version === state.target.version,
          'scheduler preparing /health',
        );
        assert.equal(maintHealth.upgrade_runtime_role, runtime.role);
        const webRoot = await pollWebFetch('/', (status, text) => status === 200 && text.includes('<!doctype html'), 'web preparing /');
        assert.equal(webRoot.status, 200);
        const webHealth = await pollWebFetch(
          '/api/health',
          (status, text) => {
            if (status !== 200) return false;
            const parsed = JSON.parse(text);
            return parsed.maintenance === true && parsed.maintenance_ready === true && parsed.upgrade_generation === state.generation;
          },
          'web preparing /api/health',
        );
        assert.equal(webHealth.status, 200);
        const blockedBusiness = await pollWebFetch(
          '/api/projects',
          (status, text) => status === 503 && text.includes('PLATFORM_MAINTENANCE'),
          'web preparing business 503 guard',
        );
        assert.equal(blockedBusiness.status, 503);
        assert.notEqual(dc(['ps', '--status', 'running', '-q', 'image-admission']), '', 'image-admission container must be running during preparing');
        if (rejectPreparing) {
          throw new Error('pre-activation candidate check rejected');
        }
        const privs = JSON.parse(await adminScalar({
          database: candidateDatabase,
          sql: `SELECT json_build_object('super',(SELECT rolsuper FROM pg_roles WHERE rolname='${runtime.role}'),'inherit',(SELECT rolinherit FROM pg_roles WHERE rolname='${runtime.role}'),'public_create',has_schema_privilege('${runtime.role}','public','CREATE'),'staging_usage',has_schema_privilege('${runtime.role}','deepsonar_rebuild_src','USAGE'))::text`,
        }));
        assert.deepEqual(
          privs,
          { super: false, inherit: false, public_create: false, staging_usage: false },
          '受限运行角色不得拥有 superuser/inherit/public CREATE/deepsonar_rebuild_src 权限',
        );
        return { ok: true, generation: state.generation };
      },
      inspectActivation: (state) => inspectCandidateActivation(state, candidateDatabase, runtime.role),
      rollbackPreparing: async (state) => {
        dc(['stop', 'scheduler', 'web', 'image-admission']);
        await fence.suspendRuntime(runtime.role, { database: candidateDatabase, generation: state.generation });
        assert.throws(
          () => runPsql({ role: runtime.role, password: runtime.password, database: candidateDatabase, sql: 'SELECT 1;' }),
          /not permitted to log in/,
        );
        if (rollbackRuntime) {
          await fence.createRuntime(rollbackRuntime);
        }
        await writeIdentity(state.generation);
        return { paused: true, source_selected: true, receipt_id: state.generation };
      },
      activate: async (state) => {
        const activated = await adminScalar({
          database: candidateDatabase,
          sql: `BEGIN;
DO $$ BEGIN
  PERFORM id FROM platform_upgrade_state WHERE id = 'global' FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM platform_upgrade_state
    WHERE id = 'global' AND phase = 'preparing' AND generation = '${state.generation}'
      AND runtime_role = '${runtime.role}' AND target_version = '${state.target.version}'
  ) THEN RAISE EXCEPTION 'generation mismatch'; END IF;
END $$;
UPDATE global_settings SET claims_paused = false, claims_pause_reason = NULL, claims_pause_note = NULL, claims_paused_by = NULL, claims_paused_at = NULL WHERE id = 'global';
UPDATE platform_upgrade_state SET phase = 'active' WHERE id = 'global';
COMMIT;
SELECT true;`,
        });
        assert.equal(activated, true);
        return { active: true, generation: state.generation, receipt_id: state.generation };
      },
      verifyActive: async (state) => {
        const actual = await inspectCandidateActivation(state, candidateDatabase, runtime.role);
        assert.equal(actual.status, 'active');
        assert.equal(await adminScalar({ database: candidateDatabase, sql: "SELECT claims_paused FROM global_settings WHERE id = 'global'" }), false);
        // 激活后同一真实控制面进程自动从 preparing 切到 ready=true，业务路由不再返回 503 PLATFORM_MAINTENANCE。
        const activeHealth = await pollControlPlaneHealth(
          (h) => h.ok === true && h.ready === true && h.version === state.target.version && h.maintenance !== true,
          'scheduler active /health',
        );
        assert.equal(activeHealth.ready, true);
        const webActiveHealth = await pollWebFetch(
          '/api/health',
          (status, text) => {
            if (status !== 200) return false;
            const parsed = JSON.parse(text);
            return parsed.ok === true && parsed.ready === true && parsed.version === state.target.version;
          },
          'web active /api/health',
        );
        assert.equal(webActiveHealth.status, 200);
        const unblockedBusiness = await pollWebFetch(
          '/api/projects',
          (status) => status === 401 || status === 200,
          'web active business route lifted from 503',
        );
        assert.notEqual(unblockedBusiness.status, 503);
        assert.notEqual(dc(['ps', '--status', 'running', '-q', 'image-admission']), '', 'image-admission container must remain healthy after activation');
        return { ok: true };
      },
      startActiveBackup: (state) => host.startActiveBackup(state, 'target'),
    };

    return {
      io,
      getJournal: () => journal,
      getSaved: () => savedState,
      getFence: () => fence,
    };
  };

  // 2) 独立预激活回滚演练（候选库 1）：从真实控制器 runMaintenanceUpgrade 的 pre-activation 失败进入回滚，
  //    再经 resumeRollback 切回原库（v0.8.2 schema 88）并启动原库备份，绝不用激活后备份冒充回滚。
  const preparingRuntime1 = { ...databaseIdentity('ds_runtime'), database: candidateDb1 };
  const rollbackRuntime1 = { ...databaseIdentity('ds_runtime'), database: sourceDb };
  const rollbackCtrl = buildUpgradeController({
    candidateDatabase: candidateDb1,
    runtime: preparingRuntime1,
    rollbackRuntime: rollbackRuntime1,
    currentRuntimeRole: 'deepsonar',
    bootstrapPwd: bootstrapPassword,
    adminOperationIdRef,
    clusterIdRef,
    rejectPreparing: true,
  });

  const check1 = await runMaintenanceUpgrade(rollbackCtrl.io, { action: 'check', target: targetVersion });
  assert.equal(check1.ok, true);
  await assert.rejects(
    runMaintenanceUpgrade(rollbackCtrl.io, { action: 'apply', target: targetVersion, approvedPlanHash: check1.plan.plan_hash }),
    /MAINTENANCE_STEP_FAILED_ROLLED_BACK/,
  );
  const rolledBackJournal = rollbackCtrl.getJournal();
  assert.equal(rolledBackJournal.status, 'rolled_back');
  assert.throws(
    () => runPsql({ role: 'deepsonar', password: bootstrapPassword, database: sourceDb, sql: 'SELECT 1;' }),
    /not permitted to log in/,
  );

  const rollbackSaved = rollbackCtrl.getSaved();
  const rollbackResumed = await resumeRollback({
    state: rolledBackJournal,
    saved: rollbackSaved,
    inspectCandidate: () => inspectCandidateActivation(rolledBackJournal, candidateDb1, preparingRuntime1.role),
    scalar: adminScalar,
    rows: adminRows,
    saveJournal: async (next) => Object.assign(rolledBackJournal, next),
    saveSecrets: async (next) => {
      Object.assign(rollbackSaved, next);
      await durablePrivateWrite(join(directory, '.upgrade', `identity-${rolledBackJournal.generation}.json`), JSON.stringify(rollbackSaved));
    },
    configure: async () => {
      await writeEnv(rollbackRuntime1.role, rollbackRuntime1.password, sourceDb, '');
    },
    start: async () => {
      // 源库为 v0.8.2 (schema 88)，不以 schema 91 控制面镜像强启源库，只验证源库连接、数据完整与受限角色原库备份恢复。
    },
    verify: async () => {
      assert.equal(await adminScalar({ database: sourceDb, sql: "SELECT claims_paused FROM global_settings WHERE id = 'global'" }), false);
      const conn = connectTcp(rollbackRuntime1.role, rollbackRuntime1.password, sourceDb);
      try {
        assert.equal(Number((await conn`SELECT version FROM schema_meta WHERE id = 'global'`)[0]?.version), 88);
        assert.equal((await conn`SELECT name FROM projects WHERE id = ${projMarker}`)[0]?.name, 'v082-upgrade-sample-project');
        assert.deepEqual(
          (await conn`SELECT model_catalog_json FROM credentials WHERE id = ${credMixedMarker}`)[0]?.model_catalog_json?.[0]?.compatible_agent_clis,
          ['claude-code', 'pi', 'codex'],
        );
      } finally {
        await conn.end({ timeout: 5 });
      }
    },
    startBackup: () => host.startActiveBackup(rolledBackJournal, 'source'),
  });
  assert.equal(rollbackResumed.status, 'rollback_resumed');
  probePostgres();
  const rollbackArchives = await waitForNewArchive(0);
  assert.equal(rollbackArchives.length, 1);
  dc(['rm', '-sf', 'backup']);
  // 归档区清走回滚期备份，确保下一阶段只检验新激活候选库 2 产出的归档。
  dc(['exec', '-T', 'postgres', 'rm', '-f', `/inspect/${rollbackArchives[0]}`]);
  await rollbackCtrl.getFence().revokeRuntime(preparingRuntime1.role);

  // 3) 独立成功升级路径（全新候选库 2，不复用失败回滚的候选库 1）：
  //    经 runMaintenanceUpgrade 完整通过 check/plan -> pause -> fence(rollbackRuntime1) -> backup -> candidateDb2
  //    -> rebuild (88->91) -> preparing -> 原子 activate -> verifyActive -> host.startActiveBackup(target)。
  const activeRuntime2 = { ...databaseIdentity('ds_runtime'), database: candidateDb2 };
  const upgradeCtrl = buildUpgradeController({
    candidateDatabase: candidateDb2,
    runtime: activeRuntime2,
    rollbackRuntime: null,
    currentRuntimeRole: rollbackRuntime1.role,
    bootstrapPwd: null,
    adminOperationIdRef,
    clusterIdRef,
    rejectPreparing: false,
  });

  const check2 = await runMaintenanceUpgrade(upgradeCtrl.io, { action: 'check', target: targetVersion });
  assert.equal(check2.ok, true);
  const completed = await runMaintenanceUpgrade(upgradeCtrl.io, {
    action: 'apply',
    target: targetVersion,
    approvedPlanHash: check2.plan.plan_hash,
  });
  assert.equal(completed.status, 'complete');
  assert.equal(completed.activation.active, true);
  probePostgres();

  // 激活后严禁再走回滚分支（控制器与 resumeRollback 均须 fail closed）。
  await assert.rejects(
    runMaintenanceUpgrade(upgradeCtrl.io, { action: 'rollback', target: targetVersion }),
    /ACTIVE_GENERATION_REQUIRES_FORWARD_REPAIR/,
  );
  const activeJournal = upgradeCtrl.getJournal();
  await assert.rejects(
    resumeRollback({
      state: activeJournal,
      saved: upgradeCtrl.getSaved(),
      inspectCandidate: () => inspectCandidateActivation(activeJournal, candidateDb2, activeRuntime2.role),
      scalar: adminScalar,
      rows: adminRows,
      saveJournal: async () => {},
      saveSecrets: async () => {},
      configure: async () => {},
      start: async () => {},
      verify: async () => {},
      startBackup: async () => {},
    }),
    /only a verified paused rollback may be resumed|active or uncertain target cannot resume source/,
  );

  // 4) 等待已激活候选库 2 的受限运行角色经生产 backup 服务产出新归档，并恢复到独立空库核对。
  const activeArchives = await waitForNewArchive(0);
  assert.equal(activeArchives.length, 1);
  const archiveName = activeArchives[0];
  assert.match(archiveName, /^deepsonar-\d{8}-\d{6}\.sql\.gz$/u);
  dc(['stop', 'backup']);

  const adminPostgres = connectTcp(admin.role, admin.password, 'postgres');
  await adminPostgres.unsafe(`CREATE DATABASE "${restoredDb}" TEMPLATE template0`);
  execFileSync(
    'docker',
    [
      'compose', '-p', project, '--env-file', '.env', ...composeArgs,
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

  const adminCandidate2 = connectTcp(admin.role, admin.password, candidateDb2);
  assert.equal((await adminCandidate2`SELECT to_regnamespace('deepsonar_rebuild_src')::text AS s`)[0]?.s, 'deepsonar_rebuild_src');

  // 5) 核对源库与既有权限在完整回滚演练 + 独立候选升级 + 备份恢复后仍完好保留。
  const adminSource = connectTcp(admin.role, admin.password, sourceDb);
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

  // 6) 反向验证宿主 Compose override 破坏 backup --exclude-schema 时被 startActiveBackup fail-closed 拒绝。
  await writeFile(
    join(directory, 'docker-compose.broken-backup.yml'),
    yaml.stringify({
      services: {
        backup: {
          command: ['pg_dump -h postgres --format=plain > /backups/broken.sql'],
        },
      },
    }),
  );
  const brokenHost = maintenanceHostAdapter({
    directory,
    projectName: project,
    composeFiles: [...composeFiles, 'docker-compose.broken-backup.yml'],
  });
  await assert.rejects(
    brokenHost.startActiveBackup(activeJournal, 'target'),
    /periodic backup command missing --exclude-schema guard/,
  );
});

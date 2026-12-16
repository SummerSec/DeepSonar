import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabaseFence, databaseIdentity } from './platform-upgrade-database.mjs';

// Explicit opt-in: this suite creates and removes only its unique disposable PG container.
const enabled = process.env.DEEPSONAR_FENCE_PG_TEST === '1';
test('PostgreSQL stays healthy across role switch and rollback without rejected probe logins (#1663)', {
  skip: !enabled, timeout: 90_000,
}, async () => {
  const name = `pg-probe-${randomBytes(8).toString('hex')}`;
  const script = fileURLToPath(new URL('./postgres-ready.sh', import.meta.url));
  const probe = 'bash /usr/local/bin/deepsonar-postgres-ready.sh';
  const run = (...args) => execFileSync('docker', args, {encoding: 'utf8', timeout: 30_000}).trim();
  const sql = (role, query) => run('exec', name, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', role, '-d', 'postgres', '-c', query);
  const health = () => JSON.parse(run('inspect', '--format', '{{json .State.Health}}', name));
  const check = async () => {
    const previous = health().Log.at(-1)?.End;
    for (let i = 0; i < 80; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const { Status, Log } = health();
      const last = Log.at(-1);
      if (Status === 'healthy' && last?.ExitCode === 0 && last.End !== previous) return;
    }
    assert.fail('expected a fresh successful PostgreSQL health check');
  };
  run('run', '-d', '--name', name, '--network', 'none', '--tmpfs', '/var/lib/postgresql/data',
    '-e', 'POSTGRES_USER=deepsonar', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '--mount', `type=bind,src=${script},dst=/usr/local/bin/deepsonar-postgres-ready.sh,readonly`,
    '--health-cmd', probe, '--health-interval', '1s', '--health-timeout', '3s', 'postgres:16-alpine');
  try {
    await check();
    sql('deepsonar', 'CREATE ROLE maintenance LOGIN SUPERUSER; CREATE ROLE candidate LOGIN;');
    sql('maintenance', 'ALTER ROLE deepsonar NOLOGIN;');
    await check();
    assert.equal(sql('candidate', 'SELECT 1'), '1');
    sql('maintenance', 'ALTER ROLE candidate NOLOGIN; CREATE ROLE restored LOGIN;');
    await check();
    assert.equal(sql('restored', "SELECT count(*) FROM pg_roles WHERE rolname IN ('deepsonar','candidate') AND rolcanlogin"), '0');
    const logs = spawnSync('docker', ['logs', name], {encoding: 'utf8', timeout: 10_000});
    assert.equal(logs.status, 0);
    assert.doesNotMatch(logs.stdout + logs.stderr, /FATAL:.*(?:role|authentication failed)/i);
    assert.doesNotMatch(run('inspect', '--format', '{{json .Config.Healthcheck}}', name), /password|deepsonar\s+-d/i);
  } finally {
    run('rm', '-f', name);
  }
});

test('existing PostgreSQL volume survives probe replacement with a Compose override (#1663)', {
  skip: !enabled, timeout: 150_000,
}, async t => {
  const require = createRequire(new URL('../apps/scheduler/package.json', import.meta.url));
  const yaml = require('yaml');
  const { services } = yaml.parse(await readFile(new URL('./docker-compose.prod.yml', import.meta.url), 'utf8'));
  const cwd = await mkdtemp(join(tmpdir(), 'pg-probe-replace-'));
  const project = `probe-${randomBytes(8).toString('hex')}`;
  const image = 'postgres:16-alpine';
  const runtime = databaseIdentity('ds_runtime');
  const env = { ...process.env, POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    DEEPSONAR_DATABASE_USER: runtime.role, DEEPSONAR_DATABASE_PASSWORD: runtime.password, DEEPSONAR_DATABASE_NAME: 'deepsonar' };
  const run = (args, input) => execFileSync('docker', args, {
    cwd, env, input, encoding: 'utf8', stdio: 'pipe', timeout: 60_000,
  }).trim();
  const files = ['-f', 'compose.yml', '-f', 'site.yml'];
  const dc = (...args) => run(['compose', '-p', project, ...files, ...args]);
  const inspect = (id, field) => JSON.parse(run(['inspect', '--format', `{{json .${field}}}`, id]));
  const logs = id => {
    const result = spawnSync('docker', ['logs', id], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0);
    return result.stdout + result.stderr;
  };
  const pg = { ...services.postgres, image, ports: ['127.0.0.1::5432'],
    healthcheck: { ...services.postgres.healthcheck, interval: '1s' } };
  const setup = async (server, override) => {
    await writeFile(join(cwd, 'compose.yml'), yaml.stringify({
      services: { postgres: server, backup: { ...services.backup, image },
        scheduler: { image, environment: { DATABASE_URL: services.scheduler.environment.DATABASE_URL } } },
      networks: { deepsonar: {} }, volumes: { postgres_data: {}, backup_data: {} },
    }));
    await writeFile(join(cwd, 'site.yml'), yaml.stringify({ services: { postgres: override } }));
  };
  const dataPath = '/var/lib/postgresql/data';
  const dataVolume = id => inspect(id, 'Mounts').find(m => m.Destination === dataPath)?.Name;
  const oldTest = ['CMD-SHELL', 'pg_isready -U deepsonar -d deepsonar'];
  await setup({ ...pg, volumes: [`postgres_data:${dataPath}`], healthcheck: { test: oldTest, interval: '1s' } }, {});
  t.after(async () => {
    try { dc('down', '--volumes'); } finally { await rm(cwd, { recursive: true, force: true }); }
  });
  dc('up', '-d', '--wait', '--wait-timeout', '40', 'postgres');
  const old = dc('ps', '-q', 'postgres');
  const volume = dataVolume(old);
  assert.equal(volume, `${project}_postgres_data`);
  assert.deepEqual(inspect(old, 'Config.Healthcheck.Test'), oldTest);
  // The old socket probe can pass during the entrypoint's temporary server.
  dc('exec', '-T', 'postgres', 'sh', '-ec',
    'for i in $(seq 1 30); do pg_isready -qh 127.0.0.1 -U deepsonar -d deepsonar && exit 0; sleep 1; done; exit 1');
  const marker = randomBytes(16).toString('hex');
  run(['exec', '-i', old, 'psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-U', 'deepsonar', '-d', 'deepsonar'], `
    CREATE ROLE "${runtime.role}" LOGIN PASSWORD '${runtime.password}';
    CREATE TABLE probe_marker(value text);
    INSERT INTO probe_marker VALUES ('${marker}');
    GRANT SELECT ON probe_marker TO "${runtime.role}";
    ALTER ROLE deepsonar NOLOGIN;`);
  for (let i = 0; i < 30 && !logs(old).includes('is not permitted to log in'); i++) await delay(250);
  assert.match(logs(old), /FATAL:.*role "deepsonar" is not permitted to log in/);
  assert.equal(inspect(old, 'State.Health.Status'), 'healthy');

  // Resolve the actual -f override before replacing anything. Only this disposable
  // project is recreated; the maintenance controller never restarts PostgreSQL.
  const script = join(cwd, 'site-probe.sh');
  await copyFile(new URL('./postgres-ready.sh', import.meta.url), script);
  const bind = pg.volumes.find(v => v.type === 'bind');
  await setup(pg, { volumes: [{ ...bind, source: './site-probe.sh' }] });
  const config = JSON.parse(dc('config', '--format', 'json'));
  const mounts = config.services.postgres.volumes;
  const probe = mounts.find(v => v.target === bind.target);
  // Compose can omit false flags from config --format json. Check the explicit
  // policy in the source and reject an override that enables directory creation.
  assert.equal(bind.bind.create_host_path, false);
  assert.equal(probe.type, 'bind');
  assert.equal(probe.source, script);
  assert.equal(probe.read_only, true);
  assert.notEqual(probe.bind?.create_host_path, true);
  assert.equal(config.volumes[mounts.find(v => v.target === dataPath).source].name, volume);
  dc('up', '-d', '--wait', '--wait-timeout', '40', '--force-recreate', '--no-deps', 'postgres');
  const current = dc('ps', '-q', 'postgres');
  assert.notEqual(current, old);
  assert.equal(dataVolume(current), volume);
  const mounted = inspect(current, 'Mounts').find(v => v.Destination === bind.target);
  assert.equal(mounted.Source, script);
  assert.equal(mounted.RW, false);
  assert.deepEqual(inspect(current, 'Config.Healthcheck.Test'), pg.healthcheck.test);
  const url = new URL(config.services.scheduler.environment.DATABASE_URL);
  url.hostname = '127.0.0.1';
  url.port = dc('port', 'postgres', '5432').split(':').at(-1);
  const app = require('postgres')(url.href, { max: 1, connect_timeout: 5 });
  try {
    const [row] = await app`SELECT current_user, value, (SELECT rolcanlogin FROM pg_roles WHERE rolname='deepsonar') AS old_login FROM probe_marker`;
    assert.deepEqual(row, { current_user: runtime.role, value: marker, old_login: false });
  } finally { await app.end({ timeout: 2 }); }
  dc('up', '-d', '--no-deps', 'backup');
  for (let i = 0; i < 60 && !dc('logs', 'backup').includes('[backup] done'); i++) await delay(250);
  assert.match(dc('logs', 'backup'), /\[backup\] done/);
  assert.ok(dc('exec', '-T', 'backup', 'sh', '-ec', 'gzip -dc /backups/*.sql.gz').includes(marker));
  const successes = () => inspect(current, 'State.Health.Log').filter(entry => entry.ExitCode === 0).length;
  for (let i = 0; i < 40 && successes() < 3; i++) await delay(250);
  assert.ok(successes() >= 3);
  assert.equal(inspect(current, 'State.Health.Status'), 'healthy');
  assert.doesNotMatch(logs(current), /FATAL:.*(?:role|authentication failed)/i);
});

test('isolated PostgreSQL role fencing, DML-only generation and interruption retries', {skip: !enabled}, async () => {
  const name = `pr747-fence-${randomBytes(8).toString('hex')}`;
  const docker = (args, input) => execFileSync('docker', args, {input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000});
  const sql = ({role, database = 'postgres', sql}) => {
    // Container-local trust deliberately tests that NOLOGIN also blocks passwordless access.
    return docker(['exec', '-i', name, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', role, '-d', database], sql);
  };
  const scalar = args => JSON.parse(sql(args).trim());
  const admin = databaseIdentity('ds_admin'), next = {...databaseIdentity('ds_runtime'), database: 'business'};
  const operationId = randomBytes(16).toString('hex');
  const config = {runSql: sql, runtimeRole: 'deepsonar', admin, operationId, runtimeIdentities: [next.role], dedicatedDatabases: ['business']};
  let session, containerCreated = false;
  try {
    docker(['run', '-d', '--name', name, '--label', `deepsonar.test=${name}`, '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_USER=deepsonar', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:16-alpine', '-c', 'max_prepared_transactions=2']);
    containerCreated = true;
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'deepsonar']); if (scalar({role: 'deepsonar', sql: 'SELECT 1;'}) === 1) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, 'isolated database started');
    sql({role: 'deepsonar', sql: 'CREATE DATABASE business; CREATE ROLE unexpected LOGIN SUPERUSER;'});
    sql({role: 'deepsonar', database: 'business', sql: 'CREATE TABLE owner_data(id int); INSERT INTO owner_data VALUES (1); GRANT CREATE ON SCHEMA public TO PUBLIC;'});
    const f = createDatabaseFence(config);
    await assert.rejects(f.bootstrap(), /unknown login/);
    assert.equal(scalar({role: 'deepsonar', sql: "SELECT to_json(rolsuper) FROM pg_roles WHERE rolname='deepsonar';"}), true);
    sql({role: 'deepsonar', sql: 'DROP ROLE unexpected;'});
    await f.bootstrap(); await f.bootstrap();
    session = spawn('docker', ['exec', '-i', name, 'psql', '-X', '-qAt', '-U', 'deepsonar', '-d', 'business'], {stdio: ['pipe', 'pipe', 'pipe']});
    session.stdin.end("SET application_name='not-scheduler'; SELECT pg_sleep(60);");
    let count = 0;
    for (let i = 0; i < 50; i++) {
      count = scalar({role: admin.role, sql: "SELECT count(*)::int FROM pg_stat_activity WHERE usename='deepsonar' AND datname='business';"});
      if (count) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(count, 1);
    // A lost response after committing NOLOGIN must not cause a reopening on retry.
    let loseFenceResponse = true;
    const interrupted = createDatabaseFence({...config, runSql: input => {
      const output = sql(input);
      if (loseFenceResponse && input.sql.includes('ALTER ROLE') && input.sql.includes('NOLOGIN')) { loseFenceResponse = false; throw new Error('connection lost after commit'); }
      return output;
    }});
    await assert.rejects(interrupted.fence(), /suppressed/);
    const receipt = await f.fence();
    assert.equal(receipt.stage, 'fenced'); assert.ok(receipt.runtimeRoleOid); assert.match(receipt.clusterSystemIdentifier, /^\d+$/);
    assert.equal(JSON.stringify(receipt).includes(admin.password), false);
    // Retry from a new controller models a crash after disabling the old identity.
    const retry = createDatabaseFence(config);
    await retry.bootstrap(); await retry.fence(); await retry.verify();
    sql({role: admin.role, sql: "BEGIN; SELECT 1; PREPARE TRANSACTION 'fence_test';"});
    await assert.rejects(retry.verify(), /prepared transactions/);
    sql({role: admin.role, sql: "ROLLBACK PREPARED 'fence_test';"});
    for (const database of ['postgres', 'business', 'template1']) {
      assert.throws(() => sql({role: 'deepsonar', database, sql: 'SELECT 1;'}), /not permitted to log in/);
    }
    let loseCreateResponse = true;
    const interruptedCreate = createDatabaseFence({...config, runSql: input => {
      const output = sql(input);
      if (loseCreateResponse && input.sql.includes('CREATE ROLE')) { loseCreateResponse = false; throw new Error('lost role creation response'); }
      return output;
    }});
    await assert.rejects(interruptedCreate.createRuntime(next), /suppressed/);
    const runtimeReceipt = await retry.createRuntime(next); await retry.createRuntime(next);
    assert.ok(runtimeReceipt.privilegesChanged.includes('public_schema_create_revoked_from_public'));
    assert.equal(scalar({role: next.role, database: 'business', sql: "SELECT to_json(has_schema_privilege(current_user,'public','CREATE'));"}), false);
    assert.equal(scalar({role: next.role, database: 'business', sql: 'SELECT to_json(rolsuper) FROM pg_roles WHERE rolname=current_user;'}), false);
    // Only DML is allowed; neither owner DDL nor SET ROLE can recover bootstrap powers.
    sql({role: next.role, database: 'business', sql: 'INSERT INTO owner_data(id) VALUES (2);'});
    assert.throws(() => sql({role: next.role, database: 'business', sql: 'ALTER TABLE owner_data ADD COLUMN note text;'}));
    assert.throws(() => sql({role: next.role, database: 'business', sql: 'SET ROLE deepsonar;'}));
    assert.equal(scalar({role: next.role, database: 'business', sql: 'SELECT count(*)::int FROM owner_data;'}), 2);
    assert.throws(() => sql({role: next.role, database: 'business', sql: 'ALTER ROLE deepsonar LOGIN;'}));
    sql({role: admin.role, database: 'business', sql: `CREATE TABLE platform_upgrade_state(id text, phase text, generation text, runtime_role text); INSERT INTO platform_upgrade_state VALUES('global','preparing','${operationId}','${next.role}');`});
    await retry.suspendRuntime(next.role, {database: 'business', generation: operationId});
    assert.throws(() => sql({role: next.role, database: 'business', sql: 'SELECT 1;'}));
    await retry.createRuntime(next);
    sql({role: admin.role, database: 'business', sql: "UPDATE platform_upgrade_state SET phase='active'"});
    await assert.rejects(retry.suspendRuntime(next.role, {database: 'business', generation: operationId}), /suppressed/);
    assert.equal(scalar({role: next.role, database: 'business', sql: 'SELECT 1;'}), 1);
    await retry.revokeRuntime(next.role); await retry.revokeRuntime(next.role);
    assert.throws(() => sql({role: next.role, database: 'business', sql: 'SELECT 1;'}), /not permitted to log in/);
    await assert.rejects(retry.createRuntime(next), /attributes mismatch/);
    await retry.verify();
    const currentForSecond = {...databaseIdentity('ds_runtime'), database: 'business'};
    await retry.createRuntime(currentForSecond);
    const successor = {...databaseIdentity('ds_runtime'), database: 'business'};
    const secondConfig = {...config, runtimeRole: currentForSecond.role,
      operationId: randomBytes(16).toString('hex'), adminOperationId: operationId,
      expectedClusterSystemIdentifier: receipt.clusterSystemIdentifier, runtimeIdentities: [successor.role]};
    const wrongCluster = createDatabaseFence({...secondConfig, expectedClusterSystemIdentifier: '1'});
    await assert.rejects(wrongCluster.bootstrap(), /cluster identity mismatch/);
    const second = createDatabaseFence(secondConfig);
    await second.bootstrap(); await second.fence(); await second.createRuntime(successor);
    assert.throws(() => sql({role: currentForSecond.role, database: 'business', sql: 'SELECT 1;'}));
    sql({role: successor.role, database: 'business', sql: 'INSERT INTO owner_data(id) VALUES (3);'});
    assert.equal(scalar({role: successor.role, database: 'business', sql: 'SELECT count(*)::int FROM owner_data;'}), 3);
    await second.revokeRuntime(successor.role); await second.verify();
  } finally {
    if (session && session.exitCode === null) session.kill();
    // Never prune, reuse a deployment container, or remove an unrelated volume.
    if (containerCreated) docker(['rm', '-f', name]);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {maintenanceHostAdapter} from './platform-upgrade-maintenance-host.mjs';
import {durablePrivateWrite} from './platform-upgrade-maintenance-transport.mjs';

test('exported database overrides are rejected before any deployment operation', () => {
  for (const key of ['DEEPSONAR_DATABASE_USER', 'DEEPSONAR_DATABASE_PASSWORD', 'DEEPSONAR_DATABASE_NAME', 'DEEPSONAR_UPGRADE_GENERATION']) {
    const previous = process.env[key];
    try {
      process.env[key] = 'old-value';
      assert.throws(() => maintenanceHostAdapter({run: () => {throw new Error('unexpected Docker execution');}}), /unset deployment database\/generation overrides/);
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  }
});

test('source planning rejects duplicate and noncanonical database assignments before Docker execution', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-source-env-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  let calls = 0;
  const io = maintenanceHostAdapter({directory, parsePlatformValues: () => ({}), run: () => {calls++; throw new Error('unexpected Docker execution');}});
  for (const key of ['DEEPSONAR_DATABASE_USER', 'DEEPSONAR_DATABASE_PASSWORD', 'DEEPSONAR_DATABASE_NAME', 'DEEPSONAR_UPGRADE_GENERATION']) {
    for (const contents of [`${key}=first\n${key}=second\n`, `export ${key}=value\n`, ` ${key}=value\n`, `${key} =value\n`, `${key}: value\n`]) {
      await writeFile(join(directory, '.env'), contents);
      await assert.rejects(io.plan({version: '2.0.0'}, {recovery: true}), /ambiguous deployment database configuration/);
    }
  }
  assert.equal(calls, 0);
});

test('source planning decodes Compose dollar escaping exactly once before passing credentials on stdin', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-source-dollar-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await writeFile(join(directory, '.env'), 'DEEPSONAR_DATABASE_PASSWORD=p$a$$word\n');
  let received;
  const run = (args, input) => {
    assert.equal(args.some(arg => arg.includes('p$a$$word')), false);
    if (args.includes('config')) return Buffer.from(JSON.stringify({services: {scheduler: {environment: {DATABASE_URL: 'postgres://deepsonar:p$$a$$$$word@postgres:5432/deepsonar'}}, postgres: {}}}));
    if (args.includes('ps')) return Buffer.from('a'.repeat(64));
    if (args.includes('inspect')) return Buffer.from('bridge');
    if (args.includes('/app/apps/scheduler/dist/platform-upgrade-schema-cli.js')) {
      received = JSON.parse(input).connection;
      throw new Error('fixture reached readonly schema planning');
    }
    if (args.includes('--network=none')) return Buffer.from('b'.repeat(64));
    throw new Error('unexpected Docker operation');
  };
  const io = maintenanceHostAdapter({directory, run, parsePlatformValues: () => ({DEEPSONAR_SCHEDULER_IMAGE: 'source-image'})});
  await assert.rejects(io.plan({version: '2.0.0', values: {DEEPSONAR_SCHEDULER_IMAGE: 'target-image'}}, {recovery: true}), /fixture reached readonly schema planning/);
  assert.deepEqual(received, {host: '127.0.0.1', port: 5432, username: 'deepsonar', password: 'p$a$$word', database: 'deepsonar'});
});

test('host refuses changed same-version source database after a lost rollback activation response before starting services', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-resume-binding-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const state = {generation: '11111111-1111-4111-8111-111111111111', binding: {}, status: 'rollback_resuming', receipts: {}, target: {version: '2.0.0', values: {DEEPSONAR_SCHEDULER_IMAGE: 'target'}}};
  const saved = {generation: state.generation, bindingHash: createHash('sha256').update('{}').digest('hex'),
    source: {database: 'source', port: 5432, values: {DEEPSONAR_VERSION: '1.0.0'}}, admin: {role: 'admin', password: 'private'},
    rollbackRuntime: {role: 'replacement', password: 'private'}, rollbackGeneration: 'rollback-generation', inventory: {nodes: []}, registeredWorkerIds: []};
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${state.generation}.json`), JSON.stringify(saved));
  await writeFile(join(directory, '.env'), 'DEEPSONAR_DATABASE_NAME=another\n');
  let started = false;
  const run = (args, input) => {
    if (args.includes('up')) {started = true; throw new Error('unexpected service start');}
    if (args.includes('config')) return Buffer.from(JSON.stringify({services: {scheduler: {environment: {DATABASE_URL: 'postgres://replacement:private@postgres:5432/another'}}, postgres: {}}}));
    if (args.includes('ps')) return Buffer.from('a'.repeat(64));
    if (args.includes('inspect')) return Buffer.from('bridge');
    if (input && JSON.parse(input).sql.includes('shobj_description')) return Buffer.from(JSON.stringify([{value: JSON.stringify({schema: 'deepsonar.rollback-activation/v1', operation_generation: state.generation, runtime_role: 'replacement', active: true, generation: saved.rollbackGeneration})}]));
    throw new Error('unexpected operation');
  };
  const io = maintenanceHostAdapter({directory, run, parsePlatformValues: () => ({DEEPSONAR_VERSION: '1.0.0'})});
  await assert.rejects(io.resumeRollback(state), /rollback source database connection mismatch/);
  assert.equal(started, false);
  assert.equal(state.status, 'rollback_resuming');
});
async function probe(t, {row, runtimeExists = true, exists = true, table = true, claims, scans = {active: 0, stale: 0}}) {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-authority-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const state = {generation: '11111111-1111-4111-8111-111111111111', binding: {fixture: true}, target: {version: '2.0.0', values: {DEEPSONAR_SCHEDULER_IMAGE: 'trusted-image'}}};
  const saved = {generation: state.generation, bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
    admin: {role: 'admin', password: 'x'.repeat(64)}, source: {role: 'retired', password: 'hidden', database: 'source'}, candidateDatabase: 'candidate', runtime: {role: 'new_runtime'}, rollbackRuntime: {role: 'rollback_runtime'}};
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${state.generation}.json`), JSON.stringify(saved));
  const calls = [];
  const run = (args, input) => {
    calls.push({args, input});
    // compose 重建/健康检查不会带 SQL；探针只关心它被调用过。
    if (args.includes('up') || args.includes('restart') || args.includes('logs')) return Buffer.from('');
    if (args.includes('ps')) return Buffer.from('a'.repeat(64));
    const {sql} = JSON.parse(input);
    if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: claims}]));
    if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: scans?.active ?? 0, stale: scans?.stale ?? 0})}]));
    if (sql.includes('SELECT rolcanlogin')) return Buffer.from('[{"value":true}]');
    if (sql.includes('shobj_description')) return Buffer.from('[{"value":null}]');
    if (sql.includes('EXISTS(SELECT 1 FROM pg_database')) return Buffer.from(JSON.stringify([{value: exists}]));
    if (sql.includes('to_regclass')) return Buffer.from(JSON.stringify([{value: table}]));
    if (sql.includes('EXISTS(SELECT 1 FROM pg_roles')) return Buffer.from(JSON.stringify([{value: runtimeExists}]));
    if (sql.includes('SELECT phase,generation')) return Buffer.from(JSON.stringify(row ? [row] : []));
    throw new Error('unrecognized query');
  };
  return {io: maintenanceHostAdapter({directory, run}), state, calls};
}
test('only exact authoritative active identity proves target activation', async t => {
  const {io, state} = await probe(t, {row: {phase: 'active', generation: '11111111-1111-4111-8111-111111111111', runtime_role: 'new_runtime', target_version: '2.0.0'}});
  assert.equal((await io.inspectActivation(state)).status, 'active');
});
test('foreign active generation with an existing candidate role is uncertain, never rollback authority', async t => {
  const {io, state} = await probe(t, {row: {phase: 'active', generation: 'foreign', runtime_role: 'new_runtime', target_version: '2.0.0'}});
  assert.equal((await io.inspectActivation(state)).status, 'unknown');
});
test('lost candidate database or state table after identity creation is uncertain', async t => {
  for (const flags of [{exists: false}, {table: false}]) {
    const {io, state} = await probe(t, flags);
    assert.equal((await io.inspectActivation(state)).status, 'unknown');
  }
});
test('restored source generation cannot have served target writes before candidate identity existed', async t => {
  const {io, state} = await probe(t, {runtimeExists: false, row: {phase: 'active', generation: 'source-generation', runtime_role: 'source_runtime', target_version: '1.0.0'}});
  assert.equal((await io.inspectActivation(state)).status, 'inactive');
});
test('unsettled long job or unknown effect preserves old containers and LOGIN identity during recovery', async t => {
  for (const pending of [{in_flight: {total: 1}, unknown_effect_attempts: 0}, {in_flight: {total: 0}, unknown_effect_attempts: 1}, {in_flight: {total: 0}, unknown_effect_attempts: 0, effect_pending_attempts: 1}, {in_flight: {total: 0}, unknown_effect_attempts: 0, scans: 1}]) {
    const claims = {claims_paused: true, reason: 'platform_upgrade', drained: true, effect_pending_attempts: 0, ...pending};
    const {io, state, calls} = await probe(t, {claims, scans: {active: pending.scans ?? 0, stale: 0}}); state.receipts = {};
    const result = await io.rollbackPreparing(state);
    assert.equal(result.awaiting_drain, true); assert.equal(result.services_unchanged, true);
    assert.equal(calls.some(call => call.args.includes('stop')), false);
    assert.equal(calls.some(call => call.input && /ALTER ROLE|pg_terminate_backend/.test(JSON.parse(call.input).sql)), false);
  }
});

// #845 defect 4: image admission can leave rows stuck in claimed/running after its
// worker dies. Blocking every step on them makes any maintenance upgrade impossible
// (48 rows were stuck for weeks on a real host).
import {scanBlockMessage} from './platform-upgrade-maintenance-host.mjs';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

test('stale admission scans no longer block an upgrade, active ones still do', () => {
  assert.equal(scanBlockMessage({active: 0, stale: 48}, 10), null, 'stale rows are not live claim holders');
  assert.match(scanBlockMessage({active: 1, stale: 48}, 10), /1 active, 48 stale beyond 10m/);
  assert.match(scanBlockMessage({active: 3, stale: 0}, 10), /3 active, 0 stale/);
});

test('the scan gate keys on started_at within a lease window and reports both counts', () => {
  const source = readFileSync(`${fileURLToPath(new URL('..', import.meta.url))}deploy/platform-upgrade-maintenance-host.mjs`, 'utf8');
  assert.match(source, /coalesce\(started_at, created_at\)/u, 'a never-started scan must still expire via created_at');
  assert.match(source, /count\(\*\) FILTER \(WHERE/u, 'active and stale counts must come from one query');
  assert.match(source, /scanLeaseMinutes = Number\.isSafeInteger\(options\.scanLeaseMinutes\)/u, 'the lease window must be configurable for tests');
  assert.doesNotMatch(source, /SELECT count\(\*\)::int FROM runtime_image_scans WHERE status IN \('claimed','running'\)"/u,
    'the unfiltered count-only gate must be gone');
});

// #842 P1 (self-review): a journal written before channel resolution existed has a
// target without `values`. Throwing there would strand an in-flight upgrade -
// candidate database created, CLI unable to resume. Resolve it from the current
// deployment channel and freeze it on the target instead.
import {resolvePlanValues} from './platform-upgrade-maintenance-host.mjs';
import {PLATFORM_IMAGE_CHANNELS, PLATFORM_IMAGE_KEYS, platformImageKey} from './platform-release-catalog.mjs';

const ACR = PLATFORM_IMAGE_CHANNELS['aliyun-acr'];
const githubRef = service => `ghcr.io/summersec/deepsonar-${service}@sha256:${'a'.repeat(64)}`;
const acrRef = service => `${ACR.host}/${ACR.namespace}/deepsonar-${service}@sha256:${'b'.repeat(64)}`;
const catalogTarget = version => ({
  version, schema_version: 67,
  images: Object.fromEntries(PLATFORM_IMAGE_KEYS.map(service => [service, {
    digest: `sha256:${'a'.repeat(64)}`,
    registry_refs: {github: githubRef(service), 'aliyun-acr': acrRef(service)},
  }])),
});
const envValues = ref => Object.fromEntries([
  ['DEEPSONAR_VERSION', '0.6.0'],
  ...PLATFORM_IMAGE_KEYS.map(service => [platformImageKey(service), ref(service)]),
]);

test('a legacy journal target gets its values resolved from the current channel', () => {
  const target = catalogTarget('0.6.4');
  const values = resolvePlanValues(target, envValues(acrRef));
  for (const service of PLATFORM_IMAGE_KEYS) assert.equal(values[platformImageKey(service)], acrRef(service));
  assert.equal(values.DEEPSONAR_VERSION, '0.6.4');
  // Frozen onto the target so resume/prepare/rollback share one set of references.
  assert.deepEqual(target.values, values);
  assert.equal(resolvePlanValues(target, envValues(githubRef)), values, 'a resolved target must never be re-resolved');
  assert.equal(target.values[platformImageKey('web')], acrRef('web'), 'the journaled channel stays authoritative');
});

test('an unresolvable legacy target fails closed with the channel error, not a bare throw', () => {
  const dockerhubOnly = catalogTarget('0.6.4');
  delete dockerhubOnly.images.scheduler.registry_refs['aliyun-acr'];
  assert.throws(() => resolvePlanValues(dockerhubOnly, envValues(acrRef)),
    error => error.code === 'UPGRADE_REGISTRY_CHANNEL_UNRESOLVED');
  assert.equal(dockerhubOnly.values, undefined, 'a failed resolution must not freeze partial values');

  assert.throws(() => resolvePlanValues(catalogTarget('0.6.4'), envValues(() => 'not-a-digest-ref')),
    error => error.code === 'UPGRADE_REGISTRY_CHANNEL_UNRESOLVED');
});

test('#1372 数据库身份轮换后连 backup 一起重建，避免周期备份沿用被撤销的角色', () => {
  const source = readFileSync(new URL('./platform-upgrade-maintenance-host.mjs', import.meta.url), 'utf8');
  // backup 的 PGUSER/PGPASSWORD/PGDATABASE 取自 DEEPSONAR_DATABASE_*，身份按代轮换后不重建就
  // 会继续用被撤销的旧角色（现场 RestartCount 163、pg_dump FATAL role … is not permitted to log in）。
  assert.match(source, /const databaseIdentityServices = \['backup'\]/u,
    '读取数据库身份的辅助服务必须显式列出');
  const recreate = source.match(/dc\(\['up', '-d', '--no-deps', [^\]]*\]\)/gu) ?? [];
  assert.equal(recreate.length, 2, 'startPreparing 与 resumeRollback 两处重建；激活后重入只做验证，不重启服务');
  for (const call of recreate) assert.match(call, /\.\.\.databaseIdentityServices/u,
    `重建命令必须带上数据库身份服务：${call}`);
  assert.doesNotMatch(source, /dc\(\['up', '-d', '--no-deps', \.\.\.services\]\)/u,
    '不得只重建平台镜像服务');
});

test('#1372 a partial pg_dump cannot publish a periodic backup or report success', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'periodic-backup-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const compose = readFileSync(new URL('./docker-compose.prod.yml', import.meta.url), 'utf8');
  const backup = compose.split('\n  backup:')[1].split('\n    depends_on:')[0];
  const loop = backup.split('      - |')[1].replaceAll('$$', () => '$').replaceAll('/backups', '.');
  // Stop at the first sleep if a regression lets the pipeline mask pg_dump's failure.
  const script = 'pg_dump() { echo incomplete; return 17; }\nsleep() { exit 0; }\n' + loop;
  const result = spawnSync('sh', ['-ec', script], {cwd: directory, encoding: 'utf8', timeout: 5000});
  assert.ifError(result.error);
  assert.equal(result.status, 17, result.stderr);
  assert.doesNotMatch(result.stdout, /\[backup\] done/);
  assert.deepEqual(await readdir(directory), []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {access, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {maintenanceHostAdapter, runHostMaintenance, sameCompletedDeploymentBinding, validatePeriodicBackupServiceConfig} from './platform-upgrade-maintenance-host.mjs';
import {hostAdapter} from './platform-upgrade-host.mjs';
import {createMonotonicDeadlineBudget} from './platform-upgrade.mjs';
import {verifyOpenSandboxImagesReachable} from './platform-upgrade-opensandbox.mjs';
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
    if (args.includes('ps')) return Buffer.from('a'.repeat(64));
    const {sql} = JSON.parse(input);
    if (sql.includes('information_schema.columns')) return Buffer.from(JSON.stringify([{supports_awaiting_usage: true}]));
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

test('#1609 P1-2 startActiveBackup rejects host override that strips --exclude-schema from pg_dump backup command', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-backup-guard-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const state = {generation: '11111111-1111-4111-8111-111111111111', binding: {fixture: true}, target: {version: '0.8.6', values: {}}};
  const saved = {
    generation: state.generation,
    bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
    source: {database: 'deepsonar', port: 5432, values: {}},
    runtime: {role: 'ds_runtime_1', password: 'secret-runtime-password'},
    candidateDatabase: 'ds_upgrade_candidate',
    inventory: {nodes: []},
    registeredWorkerIds: [],
  };
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${state.generation}.json`), JSON.stringify(saved));
  let started = false;
  const run = (args) => {
    if (args.includes('up')) {
      started = true;
      return Buffer.from('');
    }
    if (args.includes('config')) {
      return Buffer.from(JSON.stringify({
        services: {
          backup: {
            environment: {
              PGUSER: 'ds_runtime_1',
              PGPASSWORD: 'secret-runtime-password',
              PGDATABASE: 'ds_upgrade_candidate',
            },
            command: ['pg_dump -h postgres --format=plain > /backups/raw.sql'],
          },
        },
      }));
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };
  const io = maintenanceHostAdapter({directory, run});
  await assert.rejects(io.startActiveBackup(state, 'target'), /periodic backup command missing --exclude-schema guard/);
  assert.equal(started, false);
});

test('sameCompletedDeploymentBinding allows Compose/inventory evolution while pinning immutable deployment identity', () => {
  const base = {
    root: '/srv/deepsonar/deploy',
    projectName: 'deepsonar',
    postgresStorageHash: '1'.repeat(64),
    inventoryHash: '2'.repeat(64),
    composeFiles: ['/srv/deepsonar/deploy/docker-compose.prod.yml'],
    composeHashes: ['3'.repeat(64)],
    dockerIdentity: '4'.repeat(64),
  };
  assert.equal(sameCompletedDeploymentBinding(base, {
    ...base,
    composeHashes: ['9'.repeat(64)],
    composeFiles: [...base.composeFiles, '/srv/deepsonar/deploy/docker-compose.real.yml'],
    inventoryHash: '8'.repeat(64),
  }), true);

  for (const key of ['root', 'projectName', 'postgresStorageHash', 'dockerIdentity']) {
    assert.equal(sameCompletedDeploymentBinding(base, {...base, [key]: 'changed'}), false, `${key} change must fail closed`);
    assert.equal(sameCompletedDeploymentBinding({...base, [key]: ''}, {...base, [key]: ''}), false, `empty ${key} must fail closed`);
    const omitted = {...base};
    delete omitted[key];
    assert.equal(sameCompletedDeploymentBinding(omitted, omitted), false, `missing ${key} must fail closed`);
  }
  assert.equal(sameCompletedDeploymentBinding(null, base), false);
  assert.equal(sameCompletedDeploymentBinding(base, []), false);
});

async function completedArchivalFixture(t, {status, pgVolume = 'deepsonar_pgdata', rollbackComment = true, podmanInfo} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-completed-binding-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const composeFile = 'docker-compose.prod.yml';
  await writeFile(join(directory, composeFile), 'services:\n  scheduler:\n    image: old\n');
  await writeFile(join(directory, '.env'), 'DEEPSONAR_VERSION=1.0.0\n');

  const generation = '22222222-2222-4222-8222-222222222222';
  const rollbackGeneration = '33333333-3333-4333-8333-333333333333';
  const serviceIds = {scheduler: '1'.repeat(64), web: '2'.repeat(64), 'image-admission': '3'.repeat(64), postgres: '4'.repeat(64)};
  const values = {
    DEEPSONAR_VERSION: '1.0.0',
    DEEPSONAR_SCHEDULER_IMAGE: `ghcr.io/summersec/deepsonar-scheduler@sha256:${'a'.repeat(64)}`,
    DEEPSONAR_WEB_IMAGE: `ghcr.io/summersec/deepsonar-web@sha256:${'b'.repeat(64)}`,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: `ghcr.io/summersec/deepsonar-image-admission@sha256:${'c'.repeat(64)}`,
  };
  const imageById = {
    [serviceIds.scheduler]: values.DEEPSONAR_SCHEDULER_IMAGE,
    [serviceIds.web]: values.DEEPSONAR_WEB_IMAGE,
    [serviceIds['image-admission']]: values.DEEPSONAR_IMAGE_ADMISSION_IMAGE,
  };

  let currentVolume = pgVolume;
  let hasRollbackComment = rollbackComment;
  const calls = [];
  const run = (args, input) => {
    calls.push(args);
    if (podmanInfo && args[0] === 'context') throw new Error('不支持上下文');
    if (podmanInfo && args[0] === 'info') return Buffer.from(JSON.stringify(podmanInfo));
    if (args[0] === 'context' && args[1] === 'show') return Buffer.from('default\n');
    if (args[0] === 'context' && args[1] === 'inspect') return Buffer.from(JSON.stringify('unix:///var/run/docker.sock'));
    if (args.includes('up')) throw new Error('unexpected compose up during completed journal archival');
    if (args.includes('config')) {
      return Buffer.from(JSON.stringify({
        services: {
          scheduler: {environment: {DATABASE_URL: 'postgres://ds_rollback_1:rollback-secret@postgres:5432/deepsonar'}},
          postgres: {},
        },
      }));
    }
    if (args.includes('ps')) {
      const service = args.at(-1);
      return Buffer.from(`${serviceIds[service]}\n`);
    }
    if (args[0] === 'inspect') {
      const format = args[args.indexOf('--format') + 1];
      const targetId = args.at(-1);
      if (format === '{{json .Mounts}}') {
        return Buffer.from(JSON.stringify([{Type: 'volume', Name: currentVolume, Source: `/var/lib/docker/volumes/${currentVolume}/_data`, Destination: '/var/lib/postgresql/data'}]));
      }
      if (format === '{{.HostConfig.NetworkMode}}') return Buffer.from('bridge\n');
      if (format === '{{.Config.Image}}') return Buffer.from(`${imageById[targetId]}\n`);
      if (format === '{{json .Config.Env}}') {
        return Buffer.from(JSON.stringify([
          'DATABASE_URL=postgres://ds_rollback_1:rollback-secret@postgres:5432/deepsonar',
          `DEEPSONAR_UPGRADE_GENERATION=${rollbackGeneration}`,
        ]));
      }
    }
    if (args.includes('exec')) {
      if (args.includes('scheduler')) return Buffer.from(JSON.stringify({ready: true, version: '1.0.0'}));
      if (args.includes('web')) return Buffer.from('');
    }
    if (input) {
      const {sql} = JSON.parse(input);
      if (sql.includes('shobj_description')) {
        const receipt = status === 'rollback_resumed' && hasRollbackComment
          ? JSON.stringify({schema: 'deepsonar.rollback-activation/v1', active: true, operation_generation: generation, generation: rollbackGeneration, runtime_role: 'ds_rollback_1', version: '1.0.0'})
          : null;
        return Buffer.from(JSON.stringify([{value: receipt}]));
      }
      if (sql.includes('EXISTS(SELECT 1 FROM pg_database')) return Buffer.from('[{"value":true}]');
      if (sql.includes('to_regclass')) return Buffer.from('[{"value":true}]');
      if (sql.includes('SELECT phase,generation,runtime_role,target_version FROM platform_upgrade_state')) {
        return Buffer.from(JSON.stringify([{phase: 'active', generation, runtime_role: 'ds_runtime_1', target_version: '1.0.0'}]));
      }
      if (sql.includes('SELECT p.phase,p.generation,p.runtime_role,p.target_version')) {
        return Buffer.from(JSON.stringify([{phase: 'active', generation, runtime_role: 'ds_runtime_1', target_version: '1.0.0', schema_version: 100, claims_paused: false}]));
      }
      if (sql.includes('old_role_login')) {
        return Buffer.from(JSON.stringify([{
          schema_version: 100,
          claims_paused: false,
          old_role_login: false,
          runtime_login: true,
          runtime_superuser: false,
          phase: 'active',
          generation: rollbackGeneration,
          runtime_role: 'ds_rollback_1',
          target_version: '1.0.0',
        }]));
      }
    }
    throw new Error(`unexpected Docker args: ${args.join(' ')}`);
  };

  const hostLockOption = process.platform === 'linux' || process.platform === 'win32'
    ? {}
    : {withLock: (_file, fn) => fn()};
  const baseOptions = {directory, projectName: 'deepsonar', composeFiles: [composeFile], run, parsePlatformValues: () => values, readyTimeoutMs: 2000, ...hostLockOption};
  const initialBinding = await maintenanceHostAdapter(baseOptions).deploymentBinding();
  const state = {
    schema: 'deepsonar.maintenance-upgrade/v1',
    generation,
    requestedTarget: 'v1.0.0',
    status,
    binding: initialBinding,
    target: {version: '1.0.0', schema_version: 100, values},
    plan: {plan_hash: 'e'.repeat(64), risks: [], blocking_errors: [], source_schema_version: 100},
    receipts: {},
  };
  const saved = {
    generation,
    bindingHash: createHash('sha256').update(JSON.stringify(initialBinding)).digest('hex'),
    admin: {role: 'ds_maintenance_1', password: 'admin-secret'},
    source: {role: 'deepsonar', password: 'old-secret', database: 'deepsonar', port: 5432, values},
    candidateDatabase: 'ds_upgrade_candidate',
    runtime: {role: 'ds_runtime_1', password: 'runtime-secret'},
    rollbackRuntime: {role: 'ds_rollback_1', password: 'rollback-secret'},
    rollbackGeneration,
    inventory: {nodes: []},
    registeredWorkerIds: [],
  };
  await durablePrivateWrite(join(directory, '.upgrade', 'maintenance.json'), JSON.stringify(state));
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${generation}.json`), JSON.stringify(saved));
  calls.length = 0;

  return {
    directory,
    composePath: join(directory, composeFile),
    journalPath: join(directory, '.upgrade', 'maintenance.json'),
    archivedPath: join(directory, '.upgrade', `maintenance-${generation}.completed.json`),
    state,
    calls,
    baseOptions,
    setVolume: value => {currentVolume = value;},
    setRollbackComment: value => {hasRollbackComment = value;},
  };
}

test('维护入口在没有 Docker 上下文时绑定 Podman 实例，切换实例后不能复用升级记录', async t => {
  for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT']) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {if (previous !== undefined) process.env[key] = previous;});
  }
  const podmanInfo = {host: {hostname: 's66', security: {rootless: true}}, store: {graphRoot: '/home/test/.local/share/containers/storage'}};
  const f = await completedArchivalFixture(t, {status: 'complete', podmanInfo});
  const binding = await maintenanceHostAdapter(f.baseOptions).deploymentBinding();
  assert.deepEqual(binding, f.state.binding);
  assert.match(binding.dockerIdentity, /^[0-9a-f]{64}$/u);
  const options = {...f.baseOptions, version: 'v2.0.0', releaseProvider: async () => {throw new Error('已进入版本检查');}};
  const original = podmanInfo.store.graphRoot;
  podmanInfo.store.graphRoot = '/data/other';
  await assert.rejects(runHostMaintenance('apply', options), /completed deployment binding mismatch/);
  await access(f.journalPath);
  podmanInfo.store.graphRoot = original;
  await assert.rejects(runHostMaintenance('apply', options), /已进入版本检查/);
  await access(f.archivedPath);
});

for (const status of ['complete', 'rollback_resumed']) {
  test(`apply archives prior ${status} journal after target Compose file updates without running compose up`, async t => {
    const f = await completedArchivalFixture(t, {status});
    await writeFile(f.composePath, 'services:\n  scheduler:\n    image: updated\n    environment:\n      DEEPSONAR_SANDBOX_WARM_POOL_SIZE: "2"\n');
    let discovered = false;
    await assert.rejects(
      runHostMaintenance('apply', {
        ...f.baseOptions,
        version: 'v2.0.0',
        releaseProvider: async () => {discovered = true; throw new Error('fixture reached next release discovery');},
      }),
      /fixture reached next release discovery/,
    );
    assert.equal(discovered, true);
    await access(f.archivedPath);
    await assert.rejects(access(f.journalPath));
    assert.equal(f.calls.some(args => args.includes('up')), false, 'archival must verify read-only without recreating containers');
  });

  test(`apply rejects archiving prior ${status} journal when PostgreSQL storage or Compose project identity changes`, async t => {
    const f = await completedArchivalFixture(t, {status});
    f.setVolume('another_pgdata');
    await assert.rejects(
      runHostMaintenance('apply', {...f.baseOptions, version: 'v2.0.0'}),
      /completed deployment binding mismatch/,
    );
    await access(f.journalPath);
    await assert.rejects(access(f.archivedPath));

    f.setVolume('deepsonar_pgdata');
    await assert.rejects(
      runHostMaintenance('apply', {...f.baseOptions, projectName: 'other-project', version: 'v2.0.0'}),
      /completed deployment binding mismatch/,
    );
    await access(f.journalPath);
    await assert.rejects(access(f.archivedPath));
  });

  test(`apply rejects archiving prior ${status} journal when prior binding was tampered relative to identity bindingHash`, async t => {
    const f = await completedArchivalFixture(t, {status});
    const tampered = {...f.state, binding: {...f.state.binding, composeHashes: ['0'.repeat(64)]}};
    await durablePrivateWrite(f.journalPath, JSON.stringify(tampered));
    await assert.rejects(
      runHostMaintenance('apply', {...f.baseOptions, version: 'v2.0.0'}),
      /recovery identity missing or binding mismatch/,
    );
    await access(f.journalPath);
    await assert.rejects(access(f.archivedPath));
  });
}

test('apply refuses archiving forged rollback_resumed journal without durable DB rollback-activation receipt', async t => {
  const f = await completedArchivalFixture(t, {status: 'rollback_resumed', rollbackComment: false});
  await writeFile(f.composePath, 'services:\n  scheduler:\n    image: updated\n');
  await assert.rejects(
    runHostMaintenance('apply', {...f.baseOptions, version: 'v2.0.0'}),
    /rollback source activation missing/,
  );
  await access(f.journalPath);
  await assert.rejects(access(f.archivedPath));
});

test('in-flight apply and resume-rollback still reject modified Compose files', async t => {
  const rollbackFixture = await completedArchivalFixture(t, {status: 'rolled_back'});
  await writeFile(rollbackFixture.composePath, 'services:\n  scheduler:\n    image: updated\n');
  await assert.rejects(
    runHostMaintenance('resume-rollback', rollbackFixture.baseOptions),
    /rollback deployment binding mismatch/,
  );

  const preparingFixture = await completedArchivalFixture(t, {status: 'preparing'});
  await writeFile(preparingFixture.composePath, 'services:\n  scheduler:\n    image: updated\n');
  await assert.rejects(
    runHostMaintenance('apply', {...preparingFixture.baseOptions, version: 'v1.0.0'}),
    /MAINTENANCE_RECOVERY_BINDING_MISMATCH/,
  );
});

test('maintenance host reuses shared buildPlatformClaimsSnapshotSql with Schema 61-75 column probe', () => {
  const source = readFileSync(`${fileURLToPath(new URL('..', import.meta.url))}deploy/platform-upgrade-maintenance-host.mjs`, 'utf8');
  assert.match(source, /buildPlatformClaimsSnapshotSql/);
  assert.match(source, /GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL as awaitingUsageProbeSql/);
  assert.doesNotMatch(source, /SELECT count\(\*\) FROM job_attempt_effects WHERE status\s*=\s*'unknown'/);
  assert.doesNotMatch(source, /legacy\.drain\(/);
});

import {createServer} from 'node:http';

async function pauseAndDrainFixture(t, {
  legacyBefore = {claims_paused: false, reason: null, drained: false, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 92},
  legacyAfter = {claims_paused: true, reason: 'platform_upgrade', drained: false, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 92},
  claimsForSql,
  scansForSql = () => ({active: 0, stale: 0}),
  supportsAwaitingUsage = true,
  drainTimeoutMs = 500,
  drainIntervalMs = 10,
  onTimedCommand,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-pause-drain-'));
  const previousToken = process.env.DEEPSONAR_ADMIN_TOKEN;
  process.env.DEEPSONAR_ADMIN_TOKEN = 'fixture-admin-token';
  let paused = false;
  let pauseRequested = false;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/platform/claims') {
      res.end(JSON.stringify(pauseRequested ? legacyAfter : legacyBefore));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/platform/claims/pause') {
      pauseRequested = true;
      paused = true;
      res.end(JSON.stringify(legacyAfter));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({error: 'not found'}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (previousToken === undefined) delete process.env.DEEPSONAR_ADMIN_TOKEN;
    else process.env.DEEPSONAR_ADMIN_TOKEN = previousToken;
    await rm(directory, {recursive: true, force: true});
  });

  const state = {
    generation: '11111111-1111-4111-8111-111111111111',
    binding: {fixture: true},
    target: {version: '2.0.0', values: {DEEPSONAR_SCHEDULER_IMAGE: 'trusted-image'}},
  };
  const saved = {
    generation: state.generation,
    bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
    admin: {role: 'ds_maintenance_fixture', password: 'x'.repeat(64)},
    adminOperationId: state.generation,
    clusterId: '1234567890',
    source: {role: 'deepsonar', password: 'hidden', database: 'source', port: 5432},
    sourceClaims: {claims_paused: false, reason: null},
    candidateDatabase: 'ds_upgrade_11111111111141118111111111111111',
    runtime: {role: 'ds_runtime_fixture'},
    rollbackRuntime: {role: 'ds_rollback_fixture'},
  };
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${state.generation}.json`), JSON.stringify(saved));

  let sqlClaimsPolls = 0;
  let sqlScanPolls = 0;
  // Exclude real filesystem/ACL latency from the simulated command budget.
  let elapsedMs = 0;
  const advance = ms => { elapsedMs += ms; };
  const run = (args, input, _env, _allowed, timeoutMs) => {
    if (timeoutMs !== undefined) onTimedCommand?.({timeoutMs, advance});
    if (args.includes('ps')) return Buffer.from('a'.repeat(64));
    const {sql} = JSON.parse(input);
    // Force unfenced branch so pauseAndDrain invokes the live API.
    if (sql.includes('pg_control_system')) {
      return Buffer.from(JSON.stringify([{value: {id: '1234567890'}}]));
    }
    if (sql.includes('pg_roles')) {
      return Buffer.from(JSON.stringify([{value: [{oid: 10, name: 'deepsonar', login: true, superuser: true}]}]));
    }
    if (sql.includes('information_schema.columns')) {
      return Buffer.from(JSON.stringify([{supports_awaiting_usage: supportsAwaitingUsage}]));
    }
    if (sql.includes("'claims_paused'")) {
      sqlClaimsPolls += 1;
      const result = claimsForSql
        ? claimsForSql({poll: sqlClaimsPolls, paused, advance, sql})
        : {claims_paused: paused, reason: paused ? 'platform_upgrade' : null, drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0};
      return Buffer.from(JSON.stringify([{value: result}]));
    }
    if (sql.includes('FROM runtime_image_scans')) {
      sqlScanPolls += 1;
      return Buffer.from(JSON.stringify([{value: JSON.stringify(scansForSql({poll: sqlScanPolls, advance}))}]));
    }
    throw new Error(`unrecognized query: ${sql}`);
  };
  const io = maintenanceHostAdapter({
    directory,
    api: `http://127.0.0.1:${port}/api/`,
    drainTimeoutMs,
    drainIntervalMs,
    drainNow: () => elapsedMs,
    drainSleep: async ms => advance(ms),
    run,
  });
  return {io, state, requests, stats: () => ({sqlClaimsPolls, sqlScanPolls})};
}

test('pauseAndDrain waits on authoritative target SQL even when legacy scheduler API still reports awaiting-usage unknowns', async t => {
  const {io, state, requests, stats} = await pauseAndDrainFixture(t);
  const receipt = await io.pauseAndDrain(state);
  assert.deepEqual(receipt, {paused: true});
  assert.deepEqual(requests, ['GET /api/platform/claims', 'POST /api/platform/claims/pause']);
  assert.equal(stats().sqlClaimsPolls, 1);
  assert.equal(stats().sqlScanPolls, 1);
});

test('pauseAndDrain retries authoritative target SQL until in-flight jobs settle', async t => {
  const {io, state, requests, stats} = await pauseAndDrainFixture(t, {
    claimsForSql: ({poll, paused}) => ({
      claims_paused: paused,
      reason: paused ? 'platform_upgrade' : null,
      drained: true,
      in_flight: {total: poll === 1 ? 1 : 0},
      effect_pending_attempts: 0,
      unknown_effect_attempts: 0,
    }),
  });
  const receipt = await io.pauseAndDrain(state);
  assert.deepEqual(receipt, {paused: true});
  assert.deepEqual(requests, ['GET /api/platform/claims', 'POST /api/platform/claims/pause']);
  assert.equal(stats().sqlClaimsPolls, 2);
});

test('pauseAndDrain fails closed on timeout when authoritative DB stays unpaused, busy, unknown, or scanning', async t => {
  const cases = [
    {
      name: 'claims remain unpaused (wrong --api target)',
      options: {
        claimsForSql: () => ({claims_paused: false, reason: null, drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}),
      },
      pattern: /not safely paused and drained/,
    },
    {
      name: 'in-flight job remains',
      options: {
        claimsForSql: ({paused}) => ({claims_paused: paused, reason: paused ? 'platform_upgrade' : null, drained: true, in_flight: {total: 1}, effect_pending_attempts: 0, unknown_effect_attempts: 0}),
      },
      pattern: /not safely paused and drained/,
    },
    {
      name: 'non-exempt unknown effect remains',
      options: {
        claimsForSql: ({paused}) => ({claims_paused: paused, reason: paused ? 'platform_upgrade' : null, drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 1}),
      },
      pattern: /not safely paused and drained/,
    },
    {
      name: 'active image admission scan remains',
      options: {
        scansForSql: () => ({active: 1, stale: 0}),
      },
      pattern: /image admission scans must settle before backup: 1 active, 0 stale/,
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async sub => {
      const {io, state} = await pauseAndDrainFixture(sub, {...item.options, drainTimeoutMs: 40, drainIntervalMs: 10});
      await assert.rejects(io.pauseAndDrain(state), item.pattern);
    });
  }
});

test('pauseAndDrain preserves existing operator pause without calling legacy pause', async t => {
  const {io, state, requests} = await pauseAndDrainFixture(t, {
    legacyBefore: {claims_paused: true, reason: 'manual', drained: false, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0},
  });
  await assert.rejects(io.pauseAndDrain(state), /operator pause must be preserved/);
  assert.deepEqual(requests, ['GET /api/platform/claims']);
});

test('pauseAndDrain rejects late claims and does not start a scan after expiry', async t => {
  const {io, state, stats} = await pauseAndDrainFixture(t, {
    drainTimeoutMs: 40,
    claimsForSql: ({advance}) => {
      advance(65);
      return {claims_paused: true, reason: 'platform_upgrade', drained: true,
        in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0};
    },
  });
  await assert.rejects(io.pauseAndDrain(state), /drain deadline/);
  assert.deepEqual(stats(), {sqlClaimsPolls: 1, sqlScanPolls: 0});
});

test('pauseAndDrain does not poll again when the retry delay consumes the remaining budget', async t => {
  const {io, state, stats} = await pauseAndDrainFixture(t, {
    drainTimeoutMs: 40, drainIntervalMs: 10,
    claimsForSql: ({poll, advance}) => {
      advance(35);
      return {claims_paused: true, reason: 'platform_upgrade', drained: true,
        in_flight: {total: poll === 1 ? 1 : 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0};
    },
  });
  await assert.rejects(io.pauseAndDrain(state), /not safely paused and drained/);
  assert.deepEqual(stats(), {sqlClaimsPolls: 1, sqlScanPolls: 0});
});

test('pauseAndDrain rejects a successful scan exactly at the deadline', async t => {
  const {io, state} = await pauseAndDrainFixture(t, {
    drainTimeoutMs: 40,
    scansForSql: ({advance}) => { advance(40); return {active: 0, stale: 0}; },
  });
  await assert.rejects(io.pauseAndDrain(state), /drain deadline/);
});

test('pauseAndDrain shares one shrinking timeout across Compose lookups and SQL containers', async t => {
  const timeouts = [];
  const {io, state} = await pauseAndDrainFixture(t, {
    drainTimeoutMs: 50,
    onTimedCommand: ({timeoutMs, advance}) => { timeouts.push(timeoutMs); advance(7); },
  });
  assert.deepEqual(await io.pauseAndDrain(state), {paused: true});
  assert.deepEqual(timeouts, [50, 43, 36, 29, 22, 15]);
});

test('#1975 pauseAndDrain falls back fail-closed on Schema 61-75 source without job_token_id/workload', async t => {
  let seenClaimsSql = '';
  const {io, state} = await pauseAndDrainFixture(t, {
    supportsAwaitingUsage: false,
    claimsForSql: ({sql}) => {
      seenClaimsSql = sql;
      return {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0};
    },
  });
  assert.deepEqual(await io.pauseAndDrain(state), {paused: true});
  assert.match(seenClaimsSql, /'unknown_effect_attempts', \(SELECT count\(\*\) FROM job_attempt_effects WHERE status='unknown'\)/);
  assert.doesNotMatch(seenClaimsSql, /job_token_id|workload|job_usage_ledger/i);
});

test('pauseAndDrain skips SQL if Compose lookup uses the entire remaining time', async t => {
  const {io, state, stats} = await pauseAndDrainFixture(t, {
    drainTimeoutMs: 40,
    onTimedCommand: ({advance}) => advance(40),
  });
  await assert.rejects(io.pauseAndDrain(state), /drain deadline/);
  assert.deepEqual(stats(), {sqlClaimsPolls: 0, sqlScanPolls: 0});
});

test('#1977 pauseAndDrain fast-fails immediately on first SQL poll when target DB global_settings is still unpaused (wrong --api)', async t => {
  const {io, state, stats} = await pauseAndDrainFixture(t, {
    drainTimeoutMs: 300_000,
    drainIntervalMs: 2_000,
    claimsForSql: () => ({
      claims_paused: false,
      reason: null,
      drained: true,
      in_flight: {total: 0},
      effect_pending_attempts: 0,
      unknown_effect_attempts: 0,
    }),
  });
  await assert.rejects(
    io.pauseAndDrain(state),
    error => error?.code === 'PAUSE_TARGET_DB_MISMATCH'
      && /target database "source" global_settings mismatch/.test(error.message)
      && /claims_paused=false/.test(error.message),
  );
  assert.equal(stats().sqlClaimsPolls, 1, 'must fail fast on first SQL reconciliation instead of retrying for 300s');
  assert.equal(stats().sqlScanPolls, 0);
});

test('#1977 createMonotonicDeadlineBudget and hostAdapter.drain reject both now === deadline and now > deadline', async () => {
  let clock = 1000;
  const budget = createMonotonicDeadlineBudget({timeoutMs: 50, now: () => clock, message: 'budget expired'});
  assert.equal(budget.remainingMs(), 50);
  clock = 1049.2;
  assert.equal(budget.remainingMs(), 1);
  clock = 1050;
  assert.equal(budget.isExpired(), true);
  assert.throws(() => budget.remainingMs(), /budget expired/);
  clock = 1051;
  assert.throws(() => budget.remainingMs(), /budget expired/);

  for (const delta of [40, 45]) {
    let nowMs = 0;
    const timeoutsSeen = [];
    const host = hostAdapter({
      drainTimeoutMs: 40,
      drainIntervalMs: 10,
      drainNow: () => nowMs,
      drainSleep: async ms => { nowMs += ms; },
      run: (args, _input, _env, _allowed, timeoutMs) => {
        timeoutsSeen.push(timeoutMs);
        nowMs += delta;
        return Buffer.from(JSON.stringify({
          claims_paused: true,
          reason: 'platform_upgrade',
          drained: true,
          in_flight: {total: 0},
          effect_pending_attempts: 0,
          unknown_effect_attempts: 0,
        }));
      },
    });
    await assert.rejects(host.drain(), /upgrade drain deadline exceeded/);
    assert.deepEqual(timeoutsSeen, [40]);
  }
});

test('#1977 validatePeriodicBackupServiceConfig catches missing --exclude-schema and credential mismatch before downtime', () => {
  const identity = {role: 'deepsonar', password: 'secret', database: 'deepsonar'};
  const ok = validatePeriodicBackupServiceConfig({
    services: {
      backup: {
        environment: {PGUSER: 'deepsonar', PGPASSWORD: 'secret', PGDATABASE: 'deepsonar'},
        command: ['pg_dump -h postgres --exclude-schema=deepsonar_rebuild_src > /backups/out.sql'],
      },
    },
  }, identity);
  assert.equal(ok.configured, true);
  assert.deepEqual(ok.blocking_errors, []);

  const missingExclude = validatePeriodicBackupServiceConfig({
    services: {
      backup: {
        environment: {PGUSER: 'deepsonar', PGPASSWORD: 'secret', PGDATABASE: 'deepsonar'},
        command: ['pg_dump -h postgres --format=plain > /backups/broken.sql'],
      },
    },
  }, identity);
  assert.equal(missingExclude.blocking_errors.length, 1);
  assert.equal(missingExclude.blocking_errors[0].code, 'PERIODIC_BACKUP_CONFIG_INVALID');

  const badIdentity = validatePeriodicBackupServiceConfig({
    services: {
      backup: {
        environment: {PGUSER: 'wrong_user', PGPASSWORD: 'secret', PGDATABASE: 'deepsonar'},
        command: ['pg_dump -h postgres --exclude-schema=foo > /backups/ok.sql'],
      },
    },
  }, identity);
  assert.equal(badIdentity.blocking_errors.length, 1);
  assert.equal(badIdentity.blocking_errors[0].code, 'PERIODIC_BACKUP_IDENTITY_MISMATCH');
});

test('#1977 verifyOpenSandboxImagesReachable verifies all 3 digests and fails closed on missing manifest', async () => {
  const pins = {
    serverImage: `docker.io/opensandbox/server@sha256:${'1'.repeat(64)}`,
    execdImage: `docker.io/opensandbox/execd@sha256:${'2'.repeat(64)}`,
    egressImage: `ghcr.io/summersec/deepsonar-egress@sha256:${'3'.repeat(64)}`,
  };
  const inspected = [];
  const res = await verifyOpenSandboxImagesReachable({
    ...pins,
    inspectManifest: async ref => {
      inspected.push(ref);
      return {manifests: [{digest: `sha256:${'f'.repeat(64)}`}]};
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(inspected, [pins.serverImage, pins.execdImage, pins.egressImage]);

  await assert.rejects(
    verifyOpenSandboxImagesReachable({
      ...pins,
      inspectManifest: async ref => {
        if (ref === pins.egressImage) throw new Error('404 manifest unknown');
        return {manifests: [{digest: `sha256:${'f'.repeat(64)}`}]};
      },
    }),
    error => error?.code === 'OPENSANDBOX_DEPENDENCY_IMAGE_UNREACHABLE' && error?.component === 'egress',
  );
});

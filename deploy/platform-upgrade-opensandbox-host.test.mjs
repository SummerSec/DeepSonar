import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {
  EGRESS_CONFIG_CHECK_PY,
  OPENSANDBOX_ENV_KEY,
  STAGED_RESTORE_PY,
  opensandboxBackupFilename,
  opensandboxConfigBackupFilename,
  parseOpenSandboxEgressImageFromToml,
  parseOpenSandboxExecdImageFromToml,
} from './platform-upgrade-opensandbox.mjs';
import {maintenanceHostAdapter} from './platform-upgrade-maintenance-host.mjs';
import {PREFLIGHT_RESULT_SCHEMA} from './platform-upgrade-preflight.mjs';
import {durablePrivateWrite} from './platform-upgrade-maintenance-transport.mjs';

const GENERATION = '11111111-1111-4111-8111-111111111111';
const SOURCE_OS_IMAGE = `docker.io/opensandbox/server@sha256:${'1'.repeat(64)}`;
const TARGET_OS_IMAGE = `docker.io/opensandbox/server@sha256:${'2'.repeat(64)}`;
const SOURCE_EXECD_IMAGE = `docker.io/opensandbox/execd@sha256:${'7'.repeat(64)}`;
const TARGET_EXECD_IMAGE = `docker.io/opensandbox/execd@sha256:${'8'.repeat(64)}`;
const SOURCE_EGRESS_IMAGE = `ghcr.io/summersec/deepsonar-egress@sha256:${'3'.repeat(64)}`;
const TARGET_EGRESS_IMAGE = `ghcr.io/summersec/deepsonar-egress@sha256:${'4'.repeat(64)}`;
const SOURCE_SCHEDULER_IMAGE = `ghcr.io/summersec/deepsonar-scheduler@sha256:${'a'.repeat(64)}`;
const TARGET_SCHEDULER_IMAGE = `ghcr.io/summersec/deepsonar-scheduler@sha256:${'b'.repeat(64)}`;
const SOURCE_WEB_IMAGE = `ghcr.io/summersec/deepsonar-web@sha256:${'c'.repeat(64)}`;
const TARGET_WEB_IMAGE = `ghcr.io/summersec/deepsonar-web@sha256:${'d'.repeat(64)}`;
const SOURCE_ADMISSION_IMAGE = `ghcr.io/summersec/deepsonar-image-admission@sha256:${'e'.repeat(64)}`;
const TARGET_ADMISSION_IMAGE = `ghcr.io/summersec/deepsonar-image-admission@sha256:${'f'.repeat(64)}`;
const OS_CONTAINER_ID = '9'.repeat(64);
const PG_CONTAINER_ID = '8'.repeat(64);
const SCHED_CONTAINER_ID = '7'.repeat(64);
const WEB_CONTAINER_ID = '6'.repeat(64);
const ADMISSION_CONTAINER_ID = '5'.repeat(64);

const sampleConfigToml = (
  egressImage = SOURCE_EGRESS_IMAGE,
  {execdImage = SOURCE_EXECD_IMAGE, disableIpv6 = true} = {},
) => [
  '[server]',
  'host = "0.0.0.0"',
  'port = 8080',
  '',
  '[runtime]',
  'execd_run_as_init = false',
  'type = "docker"',
  `execd_image = "${execdImage}"  # pinned execd`,
  '',
  '[egress]',
  `image = "${egressImage}"  # pinned digest`,
  `disable_ipv6 = ${disableIpv6 ? 'true' : 'false'}`,
  '',
].join('\n');

const liveConfigPayload = tomlText => {
  const bytes = Buffer.isBuffer(tomlText) ? tomlText : Buffer.from(tomlText, 'utf8');
  return Buffer.from(JSON.stringify({
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes_base64: bytes.toString('base64'),
  }));
};

const pinsJson = (
  serverImage = TARGET_OS_IMAGE,
  egressImage = TARGET_EGRESS_IMAGE,
  execdImage = TARGET_EXECD_IMAGE,
) => Buffer.from(JSON.stringify({serverImage, execdImage, egressImage}));

const inspectPayload = ({
  image = SOURCE_OS_IMAGE,
  running = true,
  restarting = false,
  configPath = null,
  mounts = null,
} = {}) => {
  const effectiveMounts = mounts ?? [
    {Type: 'volume', Name: 'deepsonar_opensandbox-data', Source: '/var/lib/docker/volumes/deepsonar_opensandbox-data/_data', Destination: '/var/lib/opensandbox'},
    ...(configPath ? [{Type: 'bind', Source: configPath, Destination: '/etc/opensandbox/config.toml'}] : []),
  ];
  return Buffer.from(JSON.stringify([{
    Id: OS_CONTAINER_ID,
    Config: {Image: image},
    State: {Running: running, Restarting: restarting},
    Mounts: effectiveMounts,
  }]));
};

function createMockFenceSql({onSourceFenced} = {}) {
  const roles = new Map([
    ['deepsonar', {oid: 10, name: 'deepsonar', login: true, inherit: true, superuser: true, createdb: true, createrole: true, replication: false, bypassrls: false, marker: null}],
  ]);
  return {
    roles,
    handle(connection, sql) {
      if (connection?.username && (!roles.has(connection.username) || !roles.get(connection.username).login)) {
        throw new Error('mock postgres role login refused');
      }
      if (sql.includes("json_agg(json_build_object('oid',oid")) return Buffer.from(JSON.stringify([{value: [...roles.values()]}]));
      if (sql.includes("json_build_object('id',system_identifier::text)")) return Buffer.from(JSON.stringify([{value: {id: '741234567890'}}]));
      if (sql.includes("json_build_object('runtimeRoleOid'")) return Buffer.from(JSON.stringify([{value: {runtimeRoleOid: 10, clusterSystemIdentifier: '741234567890'}}]));
      if (sql.includes('FROM pg_subscription') || sql.includes('FROM pg_stat_activity') || sql.includes('FROM pg_prepared_xacts') || sql.includes('FROM pg_auth_members')) {
        return Buffer.from(JSON.stringify([{value: 0}]));
      }
      if (sql.includes('has_schema_privilege')) return Buffer.from(JSON.stringify([{value: false}]));
      const createAdmin = sql.match(/CREATE ROLE "([^"]+)" LOGIN SUPERUSER.*COMMENT ON ROLE "[^"]+" IS E'([^']+)'/s);
      if (createAdmin) {
        roles.set(createAdmin[1], {oid: 20, name: createAdmin[1], login: true, inherit: false, superuser: true, createdb: false, createrole: false, replication: false, bypassrls: false, marker: createAdmin[2]});
        return Buffer.from(JSON.stringify([{value: true}]));
      }
      const createRuntime = sql.match(/CREATE ROLE "([^"]+)" NOLOGIN NOINHERIT.*COMMENT ON ROLE "[^"]+" IS E'([^']+)'/s);
      if (createRuntime) {
        roles.set(createRuntime[1], {oid: 30 + roles.size, name: createRuntime[1], login: false, inherit: false, superuser: false, createdb: false, createrole: false, replication: false, bypassrls: false, marker: createRuntime[2]});
        return Buffer.from(JSON.stringify([{value: true}]));
      }
      const grantLogin = sql.match(/ALTER ROLE "([^"]+)" LOGIN;/);
      if (grantLogin && roles.has(grantLogin[1])) {
        roles.get(grantLogin[1]).login = true;
        return Buffer.from(JSON.stringify([{value: true}]));
      }
      const revokeMatch = sql.match(/ALTER ROLE "([^"]+)" NOLOGIN; COMMENT ON ROLE "[^"]+" IS E'([^']+)'/);
      if (revokeMatch && roles.has(revokeMatch[1])) {
        roles.get(revokeMatch[1]).login = false;
        roles.get(revokeMatch[1]).marker = revokeMatch[2];
        return Buffer.from(JSON.stringify([{value: true}]));
      }
      const alterFence = sql.match(/ALTER ROLE "([^"]+)" NOLOGIN/);
      if (alterFence && roles.has(alterFence[1])) {
        const row = roles.get(alterFence[1]);
        row.login = false; row.createdb = false; row.createrole = false; row.replication = false; row.bypassrls = false;
        if (alterFence[1] === 'deepsonar') onSourceFenced?.();
        return Buffer.from(JSON.stringify([{value: true}]));
      }
      if (sql.includes('pg_terminate_backend') || sql.includes('REVOKE') || sql.includes('GRANT')) return Buffer.from(JSON.stringify([{value: true}]));
      return null;
    },
  };
}
test('maintenanceHostAdapter rejects exported OPENSANDBOX_SERVER_IMAGE, OPENSANDBOX_EXECD_IMAGE, OPENSANDBOX_EGRESS_IMAGE and duplicate .env assignments before Docker', async t => {
  for (const [key, value] of [
    [OPENSANDBOX_ENV_KEY, TARGET_OS_IMAGE],
    ['OPENSANDBOX_EXECD_IMAGE', TARGET_EXECD_IMAGE],
    ['OPENSANDBOX_EGRESS_IMAGE', TARGET_EGRESS_IMAGE],
  ]) {
    const previous = process.env[key];
    try {
      process.env[key] = value;
      assert.throws(() => maintenanceHostAdapter({run: () => {throw new Error('unexpected Docker execution');}}), new RegExp(`unset ${key} before upgrade`));
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  }

  const directory = await mkdtemp(join(tmpdir(), 'maint-os-env-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await writeFile(join(directory, '.env'), `DEEPSONAR_VERSION=0.8.7\n${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}\n${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}\n`);
  const io = maintenanceHostAdapter({directory, parsePlatformValues: () => ({}), run: () => {throw new Error('unexpected Docker execution');}});
  await assert.rejects(io.plan({version: '0.8.8'}, {recovery: true}), /ambiguous deployment opensandbox configuration/);
});

test('maintenanceHostAdapter orchestrates OpenSandbox upgrade, quiesced backup, rollback restore, and resume-rollback pinning', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-e2e-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const envPath = join(directory, '.env');
  const configPath = join(directory, 'config.toml');
  const initialConfig = sampleConfigToml(SOURCE_EGRESS_IMAGE);
  await writeFile(configPath, initialConfig);
  const sourceValues = {
    DEEPSONAR_VERSION: '0.8.7',
    DEEPSONAR_SCHEDULER_IMAGE: SOURCE_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: SOURCE_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: SOURCE_ADMISSION_IMAGE,
  };
  const targetValues = {
    DEEPSONAR_VERSION: '0.8.8',
    DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: TARGET_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: TARGET_ADMISSION_IMAGE,
  };
  // Original .env intentionally omits OPENSANDBOX_SERVER_IMAGE while compose default already points to 1.3.1 (git pull case).
  const initialEnv = [
    ...Object.entries(sourceValues).map(([key, value]) => `${key}=${value}`),
    'DEEPSONAR_DATABASE_USER=deepsonar',
    'DEEPSONAR_DATABASE_PASSWORD=source_pw',
    'DEEPSONAR_DATABASE_NAME=deepsonar',
  ].join('\n') + '\n';
  await writeFile(envPath, initialEnv);

  const osVolumeState = {payload: Buffer.from('sqlite-1.3.0-bytes')};
  const containers = {
    opensandbox: {image: SOURCE_OS_IMAGE, running: true, liveExecdImage: SOURCE_EXECD_IMAGE, liveEgressImage: SOURCE_EGRESS_IMAGE, liveConfigText: initialConfig},
    scheduler: {image: SOURCE_SCHEDULER_IMAGE, running: true},
    web: {image: SOURCE_WEB_IMAGE, running: true},
    'image-admission': {image: SOURCE_ADMISSION_IMAGE, running: true},
  };
  const events = [];
  const cachedImages = new Set();
  let claimsPaused = false;
  let claimsReason = null;
  let sourceRoleLogin = true;
  let sourceActivationComment = null;
  let rollbackRuntimeRole = null;
  let rollbackRuntimePassword = null;
  let rollbackGeneration = null;
  let maintenancePhase = 'preparing';
  let maintenanceRole = null;
  const mockFence = createMockFenceSql({onSourceFenced: () => {sourceRoleLogin = false;}});

  const readEnvKey = (contents, key) => {
    const line = contents.split(/\r?\n/).find(entry => entry.startsWith(`${key}=`));
    return line ? line.slice(key.length + 1) : '';
  };

  const run = (args, input, env = {}, allowed = [0]) => {
    if (args[0] === 'compose') {
      const subIdx = args.findIndex(token => ['config', 'ps', 'stop', 'up', 'exec'].includes(token));
      const sub = args[subIdx];
      const rest = args.slice(subIdx + 1);
      if (sub === 'config') {
        // Simulate git-pulled compose whose default is TARGET_OS_IMAGE unless overridden by env or .env.
        const osFromEnv = env[OPENSANDBOX_ENV_KEY] || readEnvKey(readFileSyncSafe(envPath), OPENSANDBOX_ENV_KEY);
        const dbUser = readEnvKey(readFileSyncSafe(envPath), 'DEEPSONAR_DATABASE_USER') || 'deepsonar';
        const dbPass = readEnvKey(readFileSyncSafe(envPath), 'DEEPSONAR_DATABASE_PASSWORD') || 'source_pw';
        const dbName = readEnvKey(readFileSyncSafe(envPath), 'DEEPSONAR_DATABASE_NAME') || 'deepsonar';
        return Buffer.from(JSON.stringify({
          services: {
            postgres: {},
            scheduler: {environment: {DATABASE_URL: `postgres://${dbUser}:${dbPass}@postgres:5432/${dbName}`, AGENT_MODE: 'real', SANDBOX_PROVIDER: 'opensandbox'}},
            opensandbox: {image: osFromEnv || TARGET_OS_IMAGE},
            'opensandbox-resource-preflight': {image: osFromEnv || TARGET_OS_IMAGE},
          },
        }));
      }
      if (sub === 'ps') {
        const service = rest.at(-1);
        const map = {postgres: PG_CONTAINER_ID, opensandbox: OS_CONTAINER_ID, scheduler: SCHED_CONTAINER_ID, web: WEB_CONTAINER_ID, 'image-admission': ADMISSION_CONTAINER_ID};
        return Buffer.from(map[service]);
      }
      if (sub === 'stop') {
        for (const svc of rest) {
          events.push(`stop:${svc}`);
          if (containers[svc]) containers[svc].running = false;
        }
        return Buffer.from('');
      }
      if (sub === 'up') {
        const envText = readFileSyncSafe(envPath);
        const noStart = rest.includes('--no-start');
        const targetServices = rest.filter(token => !token.startsWith('-'));
        for (const svc of targetServices) {
          events.push(`${noStart ? 'create' : 'up'}:${svc}`);
          if (svc === 'opensandbox') {
            const nextImage = readEnvKey(envText, OPENSANDBOX_ENV_KEY) || TARGET_OS_IMAGE;
            containers.opensandbox.image = nextImage;
            const hostConfigText = readFileSync(configPath, 'utf8');
            containers.opensandbox.liveConfigText = hostConfigText;
            containers.opensandbox.liveExecdImage = parseOpenSandboxExecdImageFromToml(hostConfigText);
            containers.opensandbox.liveEgressImage = parseOpenSandboxEgressImageFromToml(hostConfigText);
            containers.opensandbox.running = !noStart;
            if (!noStart && nextImage === TARGET_OS_IMAGE) {
              // Simulate 1.3.1 mutating SQLite on first startup.
              osVolumeState.payload = Buffer.from('sqlite-1.3.1-migrated-bytes');
            }
          } else if (containers[svc]) {
            const key = `DEEPSONAR_${svc.replaceAll('-', '_').toUpperCase()}_IMAGE`;
            containers[svc].image = readEnvKey(envText, key);
            containers[svc].running = !noStart;
          }
        }
        return Buffer.from('');
      }
      if (sub === 'exec') {
        if (rest.includes('opensandbox') && rest.includes('/etc/opensandbox/management-health.py')) {
          events.push(`os-health:${containers.opensandbox.image}`);
          return Buffer.from('');
        }
        if (rest.includes('opensandbox') && rest.includes(EGRESS_CONFIG_CHECK_PY)) {
          events.push(`os-config:${containers.opensandbox.liveExecdImage}|${containers.opensandbox.liveEgressImage}`);
          return liveConfigPayload(containers.opensandbox.liveConfigText);
        }
        if (rest.includes('opensandbox')) {
          events.push('os-active-check');
          return Buffer.from(JSON.stringify({ok: true, active: 0}));
        }
        if (rest.includes('scheduler')) {
          const envText = readFileSyncSafe(envPath);
          const version = readEnvKey(envText, 'DEEPSONAR_VERSION');
          const gen = readEnvKey(envText, 'DEEPSONAR_UPGRADE_GENERATION');
          return Buffer.from(JSON.stringify({
            ok: true,
            ready: !claimsPaused,
            maintenance: claimsPaused,
            maintenance_ready: claimsPaused,
            upgrade_generation: gen,
            version,
          }));
        }
        if (rest.includes('web')) return Buffer.from('');
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      events.push(`image-inspect:${args[2]}`);
      const status = cachedImages.has(args[2]) ? 0 : 1;
      return allowed.length > 1 ? {stdout: Buffer.from(''), status} : Buffer.from('');
    }
    if (args[0] === 'pull') {
      events.push(`pull:${args[1]}`);
      cachedImages.add(args[1]);
      return Buffer.from('');
    }
    if (args[0] === 'inspect') {
      const id = args.at(-1);
      if (args.includes('{{.HostConfig.NetworkMode}}')) return Buffer.from('bridge');
      if (args.includes('{{.Config.Image}}')) {
        const entry = {[SCHED_CONTAINER_ID]: containers.scheduler, [WEB_CONTAINER_ID]: containers.web, [ADMISSION_CONTAINER_ID]: containers['image-admission']}[id];
        return Buffer.from(entry.image);
      }
      if (args.includes('{{json .Config.Env}}')) {
        const envText = readFileSyncSafe(envPath);
        const dbUser = readEnvKey(envText, 'DEEPSONAR_DATABASE_USER');
        const dbPass = readEnvKey(envText, 'DEEPSONAR_DATABASE_PASSWORD');
        const dbName = readEnvKey(envText, 'DEEPSONAR_DATABASE_NAME');
        const gen = readEnvKey(envText, 'DEEPSONAR_UPGRADE_GENERATION');
        return Buffer.from(JSON.stringify([
          `DATABASE_URL=postgres://${dbUser}:${dbPass}@postgres:5432/${dbName}`,
          `DEEPSONAR_UPGRADE_GENERATION=${gen}`,
        ]));
      }
      if (id === OS_CONTAINER_ID) return inspectPayload({...containers.opensandbox, configPath});
    }
    if (args[0] === 'exec' && args.includes('pg_dump')) return Buffer.from('PGDMP-fixture');
    if (args[0] === 'exec' && args.includes('pg_restore')) return Buffer.from('TABLE DATA public global_settings\nTABLE DATA public schema_meta\n');
    if (args[0] === 'run') {
      if (args.includes('-czf')) {
        events.push('os-backup');
        return gzipSync(osVolumeState.payload);
      }
      if (args.includes('-tzf')) {
        events.push('os-verify-tar');
        return Buffer.from('./\n./opensandbox.db\n');
      }
      if (args.includes('--entrypoint=/app/.venv/bin/python3') && args.at(-1) === STAGED_RESTORE_PY) {
        events.push('os-restore');
        // Unpack the gzipped payload fixture back into the simulated volume.
        osVolumeState.payload = Buffer.from('sqlite-1.3.0-bytes');
        return Buffer.from(JSON.stringify({restored: true, sqlite_verified: 1}));
      }
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-schema-cli.js')) {
        const result = {schema: 'deepsonar.schema-upgrade-result/v1', ok: true, plan: {plan_hash: '3'.repeat(64), source_schema_version: 85, target_schema_version: 85, target_sql_sha256: '4'.repeat(64), risks: [], blocking_errors: []}};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js')) {
        const result = {schema: PREFLIGHT_RESULT_SCHEMA, ok: true, blocking_errors: [], coverage: [], not_checked: []};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('-e') && String(args.at(-1)).includes('opensandbox-version.js')) return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE);
      if (args.includes('-e') && String(args.at(-1)).includes('schema.sql')) return Buffer.from('4'.repeat(64));
      if (input) {
        const {connection, sql} = JSON.parse(input);
        const fenceResponse = mockFence.handle(connection, sql);
        if (fenceResponse) return fenceResponse;
        if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: claimsPaused, reason: claimsReason, drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
        if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
        if (sql.includes('FROM worker_nodes')) return Buffer.from(JSON.stringify([{value: []}]));
        if (sql.includes('pg_control_system')) return Buffer.from(JSON.stringify([{value: '741234567890'}]));
        if (sql.includes('shobj_description')) return Buffer.from(JSON.stringify([{value: sourceActivationComment}]));
        if (sql.includes('COMMENT ON DATABASE')) {
          const match = sql.match(/COMMENT ON DATABASE "[^"]+" IS '(.+)'; COMMIT;/s);
          sourceActivationComment = match[1].replaceAll("''", "'");
          claimsPaused = false;
          claimsReason = null;
          maintenancePhase = 'active';
          return Buffer.from(JSON.stringify([]));
        }
        if (sql.includes('AS old_role_login')) {
          return Buffer.from(JSON.stringify([{
            schema_version: 85,
            claims_paused: claimsPaused,
            old_role_login: false,
            runtime_login: true,
            runtime_superuser: false,
            phase: maintenancePhase,
            generation: rollbackGeneration,
            runtime_role: rollbackRuntimeRole,
            target_version: '0.8.7',
          }]));
        }
        if (sql.includes('SELECT rolcanlogin')) return Buffer.from(JSON.stringify([{value: sourceRoleLogin}]));
        if (sql.includes('EXISTS(SELECT 1 FROM pg_database')) return Buffer.from(JSON.stringify([{value: false}]));
        if (sql.includes('EXISTS(SELECT 1 FROM pg_roles')) return Buffer.from(JSON.stringify([{value: false}]));
        if (sql.includes("to_regclass('public.platform_upgrade_state')")) return Buffer.from(JSON.stringify([{value: true}]));
        if (sql.includes("claims_paused AND claims_pause_reason='platform_upgrade'")) return Buffer.from(JSON.stringify([{value: claimsPaused && claimsReason === 'platform_upgrade'}]));
        if (sql.includes('SELECT p.phase,p.generation,p.runtime_role,p.target_version')) {
          return Buffer.from(JSON.stringify([{
            phase: maintenancePhase,
            generation: GENERATION,
            runtime_role: maintenanceRole,
            target_version: '0.8.8',
            schema_version: 85,
            claims_paused: claimsPaused,
          }]));
        }
        if (sql.includes("UPDATE global_settings SET claims_paused=true")) {
          claimsPaused = true;
          claimsReason = 'platform_upgrade';
          return Buffer.from(JSON.stringify([]));
        }
        if (sql.includes('UPDATE platform_upgrade_state SET phase=')) {
          maintenancePhase = 'preparing';
          const roleMatch = sql.match(/runtime_role='([^']+)'/);
          if (roleMatch) maintenanceRole = roleMatch[1];
          const genMatch = sql.match(/generation='([^']+)'/);
          if (genMatch && genMatch[1] !== GENERATION) rollbackGeneration = genMatch[1];
          return Buffer.from(JSON.stringify([]));
        }
        return Buffer.from(JSON.stringify([{value: true}]));
      }
    }
    throw new Error(`unhandled docker command: ${args.join(' ')}`);
  };

  const readFileSyncSafe = () => readFileSync(envPath, 'utf8');

  const io = maintenanceHostAdapter({directory, run, readyTimeoutMs: 5000, readyIntervalMs: 10});
  const target = {version: '0.8.8', schema_version: 85, values: targetValues};

  // 1. Plan detects managed OpenSandbox upgrade from 1.3.0 -> 1.3.1 alongside execd and egress updates.
  const plan = await io.plan(target);
  assert.deepEqual(plan.blocking_errors, []);
  assert.deepEqual(plan.opensandbox_upgrade, {
    managed: true,
    source_image: SOURCE_OS_IMAGE,
    target_image: TARGET_OS_IMAGE,
    server_changed: true,
    source_execd_image: SOURCE_EXECD_IMAGE,
    target_execd_image: TARGET_EXECD_IMAGE,
    execd_changed: true,
    source_egress_image: SOURCE_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: true,
    config_changed: true,
    changed: true,
  });

  const state = {
    schema: 'deepsonar.maintenance-upgrade/v1',
    generation: GENERATION,
    binding: {fixture: true},
    target,
    plan,
    status: 'preparing',
    intent: null,
    receipts: {},
  };

  // 2. prepareIdentity persists opensandbox metadata and pre-pulls Server, Execd, and Egress digests before drain.
  await io.prepareIdentity(state);
  assert.ok(events.includes(`pull:${TARGET_OS_IMAGE}`));
  assert.ok(events.includes(`pull:${TARGET_EXECD_IMAGE}`));
  assert.ok(events.includes(`pull:${TARGET_EGRESS_IMAGE}`));
  const savedIdentity = JSON.parse(await readFile(join(directory, '.upgrade', `identity-${GENERATION}.json`), 'utf8'));
  rollbackRuntimeRole = savedIdentity.rollbackRuntime.role;
  rollbackRuntimePassword = savedIdentity.rollbackRuntime.password;
  assert.equal(savedIdentity.opensandbox.changed, true);
  assert.equal(savedIdentity.opensandbox.serverChanged, true);
  assert.equal(savedIdentity.opensandbox.execdChanged, true);
  assert.equal(savedIdentity.opensandbox.egressChanged, true);
  assert.equal(savedIdentity.opensandbox.configChanged, true);
  assert.equal(savedIdentity.opensandbox.sourceImage, SOURCE_OS_IMAGE);
  assert.equal(savedIdentity.opensandbox.targetImage, TARGET_OS_IMAGE);
  assert.equal(savedIdentity.opensandbox.sourceExecdImage, SOURCE_EXECD_IMAGE);
  assert.equal(savedIdentity.opensandbox.targetExecdImage, TARGET_EXECD_IMAGE);
  assert.equal(savedIdentity.opensandbox.sourceEgressImage, SOURCE_EGRESS_IMAGE);
  assert.equal(savedIdentity.opensandbox.targetEgressImage, TARGET_EGRESS_IMAGE);

  // 3. fence checks active sandboxes and stops opensandbox after app services.
  claimsPaused = true;
  claimsReason = 'platform_upgrade';
  await io.fence(state);
  assert.ok(events.indexOf('stop:scheduler') < events.indexOf('os-active-check'));
  assert.ok(events.indexOf('os-active-check') < events.indexOf('stop:opensandbox'));
  assert.equal(containers.opensandbox.running, false);

  // 4. backup archives and verifies PostgreSQL dump, opensandbox-data, and config.toml.
  const backupReceipt = await io.backup(state);
  state.receipts.backup = backupReceipt;
  assert.equal(backupReceipt.opensandbox_backup.file, opensandboxBackupFilename(GENERATION));
  assert.equal(backupReceipt.opensandbox_config_backup.file, opensandboxConfigBackupFilename(GENERATION));
  assert.equal(backupReceipt.opensandbox_config_backup.source_execd_image, SOURCE_EXECD_IMAGE);
  assert.ok(events.includes('os-backup'));
  assert.ok(events.includes('os-verify-tar'));

  // 5. configurePreparing writes OPENSANDBOX_SERVER_IMAGE and rewrites config.toml [runtime].execd_image & [egress].image atomically.
  await io.configurePreparing(state);
  assert.match(await readFile(envPath, 'utf8'), new RegExp(`^${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}$`, 'm'));
  assert.equal(parseOpenSandboxExecdImageFromToml(await readFile(configPath, 'utf8')), TARGET_EXECD_IMAGE);
  assert.equal(parseOpenSandboxEgressImageFromToml(await readFile(configPath, 'utf8')), TARGET_EGRESS_IMAGE);
  state.receipts.configurePreparing = {configured: true};

  // 6. startPreparing starts and verifies OpenSandbox on 1.3.1 + TARGET_EXECD_IMAGE + TARGET_EGRESS_IMAGE BEFORE app services.
  await io.startPreparing(state);
  state.receipts.startPreparing = {started: true};
  assert.ok(events.indexOf('up:opensandbox') < events.indexOf('up:scheduler'));
  assert.equal(containers.opensandbox.image, TARGET_OS_IMAGE);
  assert.equal(containers.opensandbox.liveExecdImage, TARGET_EXECD_IMAGE);
  assert.equal(containers.opensandbox.liveEgressImage, TARGET_EGRESS_IMAGE);
  assert.equal(osVolumeState.payload.toString(), 'sqlite-1.3.1-migrated-bytes');

  // 7. verifyPreparing verifies OpenSandbox image, management-health.py, and live execd & egress config.
  await io.verifyPreparing(state);
  assert.ok(events.includes(`os-health:${TARGET_OS_IMAGE}`));
  assert.ok(events.includes(`os-config:${TARGET_EXECD_IMAGE}|${TARGET_EGRESS_IMAGE}`));

  // 8. Rollback stops 1.3.1, restores 1.3.0 opensandbox-data & config.toml backups, pins .env back to 1.3.0, and recreates stopped container.
  const rollbackReceipt = await io.rollbackPreparing(state);
  assert.equal(rollbackReceipt.source_selected, true);
  assert.equal(containers.opensandbox.running, false);
  assert.equal(containers.opensandbox.image, SOURCE_OS_IMAGE);
  assert.equal(osVolumeState.payload.toString(), 'sqlite-1.3.0-bytes');
  assert.equal(await readFile(configPath, 'utf8'), initialConfig);
  assert.match(await readFile(envPath, 'utf8'), new RegExp(`^${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}$`, 'm'));

  // 9. resumeRollback starts opensandbox on 1.3.0 + SOURCE_EXECD_IMAGE + SOURCE_EGRESS_IMAGE, verifies health, activates source, and does NOT restore/recreate again on forward repair.
  state.status = 'rolled_back';
  const restoresBeforeResume = events.filter(event => event === 'os-restore').length;
  const resumed = await io.resumeRollback(state);
  assert.equal(resumed.status, 'rollback_resumed');
  assert.equal(containers.opensandbox.running, true);
  assert.equal(containers.opensandbox.image, SOURCE_OS_IMAGE);
  assert.equal(containers.opensandbox.liveExecdImage, SOURCE_EXECD_IMAGE);
  assert.equal(containers.opensandbox.liveEgressImage, SOURCE_EGRESS_IMAGE);
  assert.ok(events.includes(`os-health:${SOURCE_OS_IMAGE}`));
  assert.ok(events.includes(`os-config:${SOURCE_EXECD_IMAGE}|${SOURCE_EGRESS_IMAGE}`));
  assert.equal(events.filter(event => event === 'os-restore').length, restoresBeforeResume);

  // Forward repair re-entry after source activation must not overwrite live opensandbox-data or needlessly recreate healthy opensandbox.
  const upsBeforeRepair = events.filter(event => event === 'up:opensandbox').length;
  osVolumeState.payload = Buffer.from('live-post-rollback-1.3.0-data');
  await io.resumeRollback(state);
  assert.equal(osVolumeState.payload.toString(), 'live-post-rollback-1.3.0-data');
  assert.equal(events.filter(event => event === 'os-restore').length, restoresBeforeResume);
  assert.equal(events.filter(event => event === 'up:opensandbox').length, upsBeforeRepair);
  assert.equal(rollbackRuntimePassword.length > 0, true);
});

test('rollbackPreparing fails closed when OpenSandbox changed and target may have started without a verified backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-nobackup-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const state = {
    generation: GENERATION,
    binding: {fixture: true},
    target: {version: '0.8.8', values: {DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE}},
    receipts: {startPreparing: {started: true}},
  };
  const saved = {
    generation: GENERATION,
    bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
    source: {role: 'deepsonar', password: 'pw', database: 'deepsonar', port: 5432, env: '', values: {DEEPSONAR_VERSION: '0.8.7'}},
    admin: {role: 'ds_maintenance_1', password: 'x'.repeat(64)},
    adminOperationId: GENERATION,
    runtime: {role: 'ds_runtime_1', password: 'y'.repeat(64)},
    rollbackRuntime: {role: 'ds_rollback_1', password: 'z'.repeat(64)},
    candidateDatabase: 'ds_upgrade_candidate',
    inventory: {nodes: []},
    registeredWorkerIds: [],
    opensandbox: {managed: true, serverChanged: true, egressChanged: false, changed: true, sourceImage: SOURCE_OS_IMAGE, targetImage: TARGET_OS_IMAGE, storageMount: {type: 'volume', name: 'deepsonar_opensandbox-data', destination: '/var/lib/opensandbox'}},
  };
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${GENERATION}.json`), JSON.stringify(saved));
  let running = true;
  const run = (args, input) => {
    if (args[0] === 'compose' && args.includes('config')) return Buffer.from(JSON.stringify({services: {postgres: {}, scheduler: {environment: {}}}}));
    if (args[0] === 'compose' && args.includes('ps')) return Buffer.from(args.at(-1) === 'opensandbox' ? OS_CONTAINER_ID : PG_CONTAINER_ID);
    if (args[0] === 'compose' && args.includes('stop')) {running = false; return Buffer.from('');}
    if (args[0] === 'inspect') return inspectPayload({image: TARGET_OS_IMAGE, running});
    if (input) {
      const {sql} = JSON.parse(input);
      if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
      if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
      if (sql.includes('SELECT rolcanlogin')) return Buffer.from('[{"value":false}]');
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const io = maintenanceHostAdapter({directory, run});
  await assert.rejects(io.rollbackPreparing(state), /missing verified OpenSandbox backup for rollback/);
});

test('unchanged OpenSandbox server and egress digests skip stop/backup/recreate while still verifying running image, health, and live egress config', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-unchanged-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const envPath = join(directory, '.env');
  const configPath = join(directory, 'config.toml');
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE}));
  const sourceValues = {
    DEEPSONAR_VERSION: '0.8.8',
    DEEPSONAR_SCHEDULER_IMAGE: SOURCE_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: SOURCE_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: SOURCE_ADMISSION_IMAGE,
  };
  const targetValues = {
    DEEPSONAR_VERSION: '0.8.9',
    DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: TARGET_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: TARGET_ADMISSION_IMAGE,
  };
  const initialEnv = [
    ...Object.entries(sourceValues).map(([key, value]) => `${key}=${value}`),
    `${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}`,
    'DEEPSONAR_DATABASE_USER=deepsonar',
    'DEEPSONAR_DATABASE_PASSWORD=source_pw',
    'DEEPSONAR_DATABASE_NAME=deepsonar',
  ].join('\n') + '\n';
  await writeFile(envPath, initialEnv);

  const events = [];
  let envCache = initialEnv;
  const mockFence = createMockFenceSql();
  const run = (args, input, _env = {}, allowed = [0]) => {
    if (args[0] === 'compose') {
      const subIdx = args.findIndex(token => ['config', 'ps', 'stop', 'up', 'exec'].includes(token));
      const sub = args[subIdx];
      const rest = args.slice(subIdx + 1);
      if (sub === 'config') {
        return Buffer.from(JSON.stringify({
          services: {
            postgres: {},
            scheduler: {environment: {DATABASE_URL: 'postgres://deepsonar:source_pw@postgres:5432/deepsonar', AGENT_MODE: 'real', SANDBOX_PROVIDER: 'opensandbox'}},
            opensandbox: {image: TARGET_OS_IMAGE},
            'opensandbox-resource-preflight': {image: TARGET_OS_IMAGE},
          },
        }));
      }
      if (sub === 'ps') {
        const map = {postgres: PG_CONTAINER_ID, opensandbox: OS_CONTAINER_ID, scheduler: SCHED_CONTAINER_ID, web: WEB_CONTAINER_ID, 'image-admission': ADMISSION_CONTAINER_ID};
        return Buffer.from(map[rest.at(-1)]);
      }
      if (sub === 'stop') {for (const svc of rest) events.push(`stop:${svc}`); return Buffer.from('');}
      if (sub === 'up') {for (const svc of rest.filter(token => !token.startsWith('-'))) events.push(`up:${svc}`); return Buffer.from('');}
      if (sub === 'exec') {
        if (rest.includes('opensandbox') && rest.includes('/etc/opensandbox/management-health.py')) {events.push('os-health'); return Buffer.from('');}
        if (rest.includes('opensandbox') && rest.includes(EGRESS_CONFIG_CHECK_PY)) {events.push('os-egress'); return liveConfigPayload(sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE}));}
        if (rest.includes('scheduler')) return Buffer.from(JSON.stringify({ok: true, ready: false, maintenance: true, maintenance_ready: true, upgrade_generation: GENERATION, version: '0.8.9'}));
        if (rest.includes('web')) return Buffer.from('');
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return allowed.length > 1 ? {stdout: Buffer.from(''), status: 0} : Buffer.from('');
    }
    if (args[0] === 'pull') {events.push(`pull:${args[1]}`); return Buffer.from('');}
    if (args[0] === 'inspect') {
      const id = args.at(-1);
      if (args.includes('{{.HostConfig.NetworkMode}}')) return Buffer.from('bridge');
      if (args.includes('{{.Config.Image}}')) {
        const map = {[SCHED_CONTAINER_ID]: envCache.includes(TARGET_SCHEDULER_IMAGE) ? TARGET_SCHEDULER_IMAGE : SOURCE_SCHEDULER_IMAGE, [WEB_CONTAINER_ID]: envCache.includes(TARGET_WEB_IMAGE) ? TARGET_WEB_IMAGE : SOURCE_WEB_IMAGE, [ADMISSION_CONTAINER_ID]: envCache.includes(TARGET_ADMISSION_IMAGE) ? TARGET_ADMISSION_IMAGE : SOURCE_ADMISSION_IMAGE};
        return Buffer.from(map[id]);
      }
      if (id === OS_CONTAINER_ID) return inspectPayload({image: TARGET_OS_IMAGE, running: true, configPath});
    }
    if (args[0] === 'exec' && args.includes('pg_dump')) return Buffer.from('PGDMP-fixture');
    if (args[0] === 'exec' && args.includes('pg_restore')) return Buffer.from('TABLE DATA public global_settings\nTABLE DATA public schema_meta\n');
    if (args[0] === 'run') {
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-schema-cli.js')) {
        const result = {schema: 'deepsonar.schema-upgrade-result/v1', ok: true, plan: {plan_hash: '3'.repeat(64), source_schema_version: 85, target_schema_version: 85, target_sql_sha256: '4'.repeat(64), risks: [], blocking_errors: []}};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js')) {
        const result = {schema: PREFLIGHT_RESULT_SCHEMA, ok: true, blocking_errors: [], coverage: [], not_checked: []};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('-e') && String(args.at(-1)).includes('opensandbox-version.js')) return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE);
      if (args.includes('-e') && String(args.at(-1)).includes('schema.sql')) return Buffer.from('4'.repeat(64));
      if (input) {
        const {connection, sql} = JSON.parse(input);
        const fenceResponse = mockFence.handle(connection, sql);
        if (fenceResponse) return fenceResponse;
        if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
        if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
        if (sql.includes('FROM worker_nodes')) return Buffer.from(JSON.stringify([{value: []}]));
        if (sql.includes('pg_control_system')) return Buffer.from(JSON.stringify([{value: '741234567890'}]));
        if (sql.includes('SELECT p.phase,p.generation,p.runtime_role,p.target_version')) {
          const saved = JSON.parse(readFileSyncNoThrow(join(directory, '.upgrade', `identity-${GENERATION}.json`)));
          return Buffer.from(JSON.stringify([{phase: 'preparing', generation: GENERATION, runtime_role: saved.runtime.role, target_version: '0.8.9', schema_version: 85, claims_paused: true}]));
        }
        return Buffer.from(JSON.stringify([{value: true}]));
      }
    }
    throw new Error(`unhandled docker command: ${args.join(' ')}`);
  };

  let savedJson = '';
  const readFileSyncNoThrow = () => savedJson;
  const io = maintenanceHostAdapter({directory, run, readyTimeoutMs: 5000, readyIntervalMs: 10});
  const target = {version: '0.8.9', schema_version: 85, values: targetValues};
  const plan = await io.plan(target, {recovery: true});
  assert.deepEqual(plan.blocking_errors, []);
  assert.deepEqual(plan.opensandbox_upgrade, {
    managed: true,
    source_image: TARGET_OS_IMAGE,
    target_image: TARGET_OS_IMAGE,
    server_changed: false,
    source_execd_image: TARGET_EXECD_IMAGE,
    target_execd_image: TARGET_EXECD_IMAGE,
    execd_changed: false,
    source_egress_image: TARGET_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: false,
    config_changed: false,
    changed: false,
  });

  const state = {schema: 'deepsonar.maintenance-upgrade/v1', generation: GENERATION, binding: {fixture: true}, target, plan, status: 'preparing', intent: null, receipts: {}};
  await io.prepareIdentity(state);
  savedJson = await readFile(join(directory, '.upgrade', `identity-${GENERATION}.json`), 'utf8');
  await io.fence(state);
  const backupReceipt = await io.backup(state);
  assert.equal(backupReceipt.opensandbox_backup, undefined);
  assert.equal(backupReceipt.opensandbox_config_backup, undefined);
  await io.configurePreparing(state);
  envCache = await readFile(envPath, 'utf8');
  await io.startPreparing(state);
  await io.verifyPreparing(state);

  assert.equal(events.some(event => event.startsWith('pull:')), false);
  assert.equal(events.includes('stop:opensandbox'), false);
  assert.equal(events.includes('up:opensandbox'), false);
  assert.ok(events.includes('os-health'), 'unchanged opensandbox must still pass image + management health verification');
  assert.ok(events.includes('os-egress'), 'unchanged opensandbox must still pass live egress config verification');
});

test('egress-only OpenSandbox update skips SQLite backup, syncs config.toml, recreates opensandbox, verifies live egress digest, and rolls back cleanly', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-egress-only-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const envPath = join(directory, '.env');
  const configPath = join(directory, 'config.toml');
  const initialConfig = sampleConfigToml(SOURCE_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE});
  await writeFile(configPath, initialConfig);
  const sourceValues = {
    DEEPSONAR_VERSION: '0.8.9',
    DEEPSONAR_SCHEDULER_IMAGE: SOURCE_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: SOURCE_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: SOURCE_ADMISSION_IMAGE,
  };
  const targetValues = {
    DEEPSONAR_VERSION: '0.8.10',
    DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: TARGET_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: TARGET_ADMISSION_IMAGE,
  };
  const initialEnv = [
    ...Object.entries(sourceValues).map(([key, value]) => `${key}=${value}`),
    `${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}`,
    'DEEPSONAR_DATABASE_USER=deepsonar',
    'DEEPSONAR_DATABASE_PASSWORD=source_pw',
    'DEEPSONAR_DATABASE_NAME=deepsonar',
  ].join('\n') + '\n';
  await writeFile(envPath, initialEnv);

  const events = [];
  const cachedImages = new Set([TARGET_OS_IMAGE, TARGET_EXECD_IMAGE]);
  const osState = {image: TARGET_OS_IMAGE, running: true, liveEgressImage: SOURCE_EGRESS_IMAGE, liveConfigText: initialConfig};
  let envCache = initialEnv;
  const mockFence = createMockFenceSql();
  const run = (args, input, _env = {}, allowed = [0]) => {
    if (args[0] === 'compose') {
      const subIdx = args.findIndex(token => ['config', 'ps', 'stop', 'up', 'exec'].includes(token));
      const sub = args[subIdx];
      const rest = args.slice(subIdx + 1);
      if (sub === 'config') {
        const envText = readFileSync(envPath, 'utf8');
        const dbUser = envText.match(/^DEEPSONAR_DATABASE_USER=(.*)$/m)?.[1] || 'deepsonar';
        const dbPass = envText.match(/^DEEPSONAR_DATABASE_PASSWORD=(.*)$/m)?.[1] || 'source_pw';
        const dbName = envText.match(/^DEEPSONAR_DATABASE_NAME=(.*)$/m)?.[1] || 'deepsonar';
        return Buffer.from(JSON.stringify({
          services: {
            postgres: {},
            scheduler: {environment: {DATABASE_URL: `postgres://${dbUser}:${dbPass}@postgres:5432/${dbName}`, AGENT_MODE: 'real', SANDBOX_PROVIDER: 'opensandbox'}},
            opensandbox: {image: TARGET_OS_IMAGE},
            'opensandbox-resource-preflight': {image: TARGET_OS_IMAGE},
          },
        }));
      }
      if (sub === 'ps') {
        const map = {postgres: PG_CONTAINER_ID, opensandbox: OS_CONTAINER_ID, scheduler: SCHED_CONTAINER_ID, web: WEB_CONTAINER_ID, 'image-admission': ADMISSION_CONTAINER_ID};
        return Buffer.from(map[rest.at(-1)]);
      }
      if (sub === 'stop') {
        for (const svc of rest) {
          events.push(`stop:${svc}`);
          if (svc === 'opensandbox') osState.running = false;
        }
        return Buffer.from('');
      }
      if (sub === 'up') {
        const noStart = rest.includes('--no-start');
        for (const svc of rest.filter(token => !token.startsWith('-'))) {
          events.push(`${noStart ? 'create' : 'up'}:${svc}`);
          if (svc === 'opensandbox') {
            const hostConfigText = readFileSync(configPath, 'utf8');
            osState.liveConfigText = hostConfigText;
            osState.liveEgressImage = parseOpenSandboxEgressImageFromToml(hostConfigText);
            osState.running = !noStart;
          }
        }
        return Buffer.from('');
      }
      if (sub === 'exec') {
        if (rest.includes('opensandbox') && rest.includes('/etc/opensandbox/management-health.py')) {events.push('os-health'); return Buffer.from('');}
        if (rest.includes('opensandbox') && rest.includes(EGRESS_CONFIG_CHECK_PY)) {events.push(`os-egress:${osState.liveEgressImage}`); return liveConfigPayload(osState.liveConfigText);}
        if (rest.includes('opensandbox')) {events.push('os-active-check'); return Buffer.from(JSON.stringify({ok: true, active: 0}));}
        if (rest.includes('scheduler')) return Buffer.from(JSON.stringify({ok: true, ready: false, maintenance: true, maintenance_ready: true, upgrade_generation: GENERATION, version: '0.8.10'}));
        if (rest.includes('web')) return Buffer.from('');
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const status = cachedImages.has(args[2]) ? 0 : 1;
      return allowed.length > 1 ? {stdout: Buffer.from(''), status} : Buffer.from('');
    }
    if (args[0] === 'pull') {events.push(`pull:${args[1]}`); cachedImages.add(args[1]); return Buffer.from('');}
    if (args[0] === 'inspect') {
      const id = args.at(-1);
      if (args.includes('{{.HostConfig.NetworkMode}}')) return Buffer.from('bridge');
      if (args.includes('{{.Config.Image}}')) {
        const map = {[SCHED_CONTAINER_ID]: envCache.includes(TARGET_SCHEDULER_IMAGE) ? TARGET_SCHEDULER_IMAGE : SOURCE_SCHEDULER_IMAGE, [WEB_CONTAINER_ID]: envCache.includes(TARGET_WEB_IMAGE) ? TARGET_WEB_IMAGE : SOURCE_WEB_IMAGE, [ADMISSION_CONTAINER_ID]: envCache.includes(TARGET_ADMISSION_IMAGE) ? TARGET_ADMISSION_IMAGE : SOURCE_ADMISSION_IMAGE};
        return Buffer.from(map[id]);
      }
      if (id === OS_CONTAINER_ID) return inspectPayload({...osState, configPath});
    }
    if (args[0] === 'exec' && args.includes('pg_dump')) return Buffer.from('PGDMP-fixture');
    if (args[0] === 'exec' && args.includes('pg_restore')) return Buffer.from('TABLE DATA public global_settings\nTABLE DATA public schema_meta\n');
    if (args[0] === 'run') {
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-schema-cli.js')) {
        const result = {schema: 'deepsonar.schema-upgrade-result/v1', ok: true, plan: {plan_hash: '3'.repeat(64), source_schema_version: 85, target_schema_version: 85, target_sql_sha256: '4'.repeat(64), risks: [], blocking_errors: []}};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js')) {
        const result = {schema: PREFLIGHT_RESULT_SCHEMA, ok: true, blocking_errors: [], coverage: [], not_checked: []};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('-e') && String(args.at(-1)).includes('opensandbox-version.js')) return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE);
      if (args.includes('-e') && String(args.at(-1)).includes('schema.sql')) return Buffer.from('4'.repeat(64));
      if (input) {
        const {connection, sql} = JSON.parse(input);
        const fenceResponse = mockFence.handle(connection, sql);
        if (fenceResponse) return fenceResponse;
        if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
        if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
        if (sql.includes('FROM worker_nodes')) return Buffer.from(JSON.stringify([{value: []}]));
        if (sql.includes('pg_control_system')) return Buffer.from(JSON.stringify([{value: '741234567890'}]));
        if (sql.includes('SELECT rolcanlogin')) return Buffer.from(JSON.stringify([{value: false}]));
        if (sql.includes('SELECT p.phase,p.generation,p.runtime_role,p.target_version')) {
          const saved = JSON.parse(readFileSync(join(directory, '.upgrade', `identity-${GENERATION}.json`), 'utf8'));
          return Buffer.from(JSON.stringify([{phase: 'preparing', generation: GENERATION, runtime_role: saved.runtime.role, target_version: '0.8.10', schema_version: 85, claims_paused: true}]));
        }
        return Buffer.from(JSON.stringify([{value: true}]));
      }
    }
    throw new Error(`unhandled docker command: ${args.join(' ')}`);
  };

  const io = maintenanceHostAdapter({directory, run, readyTimeoutMs: 5000, readyIntervalMs: 10});
  const target = {version: '0.8.10', schema_version: 85, values: targetValues};
  const plan = await io.plan(target, {recovery: true});
  assert.deepEqual(plan.blocking_errors, []);
  assert.deepEqual(plan.opensandbox_upgrade, {
    managed: true,
    source_image: TARGET_OS_IMAGE,
    target_image: TARGET_OS_IMAGE,
    server_changed: false,
    source_execd_image: TARGET_EXECD_IMAGE,
    target_execd_image: TARGET_EXECD_IMAGE,
    execd_changed: false,
    source_egress_image: SOURCE_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: true,
    config_changed: true,
    changed: true,
  });

  const state = {schema: 'deepsonar.maintenance-upgrade/v1', generation: GENERATION, binding: {fixture: true}, target, plan, status: 'preparing', intent: null, receipts: {}};
  await io.prepareIdentity(state);
  assert.deepEqual(events.filter(e => e.startsWith('pull:')), [`pull:${TARGET_EGRESS_IMAGE}`]);

  await io.fence(state);
  assert.ok(events.includes('stop:opensandbox'));
  const backupReceipt = await io.backup(state);
  state.receipts.backup = backupReceipt;
  assert.equal(backupReceipt.opensandbox_backup, undefined, 'egress-only update must skip SQLite archive backup');
  assert.equal(backupReceipt.opensandbox_config_backup.file, opensandboxConfigBackupFilename(GENERATION));

  await io.configurePreparing(state);
  envCache = await readFile(envPath, 'utf8');
  state.receipts.configurePreparing = {configured: true};
  assert.equal(parseOpenSandboxEgressImageFromToml(await readFile(configPath, 'utf8')), TARGET_EGRESS_IMAGE);

  await io.startPreparing(state);
  state.receipts.startPreparing = {started: true};
  assert.equal(osState.running, true);
  assert.equal(osState.liveEgressImage, TARGET_EGRESS_IMAGE);
  await io.verifyPreparing(state);
  assert.ok(events.includes(`os-egress:${TARGET_EGRESS_IMAGE}`));

  // Rollback restores exact config.toml bytes and recreates stopped container without touching SQLite volume.
  const rb = await io.rollbackPreparing(state);
  assert.equal(rb.source_selected, true);
  assert.equal(await readFile(configPath, 'utf8'), initialConfig);
  assert.equal(osState.running, false);
  assert.equal(osState.liveEgressImage, SOURCE_EGRESS_IMAGE);
  assert.ok(events.includes('create:opensandbox'));

  // Missing config backup after configurePreparing must fail closed on rollback.
  const stateMissingConfigBackup = {...state, receipts: {configurePreparing: {configured: true}}};
  await assert.rejects(io.rollbackPreparing(stateMissingConfigBackup), /missing verified OpenSandbox config backup for rollback/);
});

test('execd-only OpenSandbox update skips SQLite backup, pre-pulls execd digest, syncs [runtime].execd_image, verifies live config, and rolls back cleanly', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-execd-only-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const envPath = join(directory, '.env');
  const configPath = join(directory, 'config.toml');
  const initialConfig = sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: SOURCE_EXECD_IMAGE});
  await writeFile(configPath, initialConfig);
  const sourceValues = {
    DEEPSONAR_VERSION: '0.8.9',
    DEEPSONAR_SCHEDULER_IMAGE: SOURCE_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: SOURCE_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: SOURCE_ADMISSION_IMAGE,
  };
  const targetValues = {
    DEEPSONAR_VERSION: '0.8.10',
    DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: TARGET_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: TARGET_ADMISSION_IMAGE,
  };
  const initialEnv = [
    ...Object.entries(sourceValues).map(([key, value]) => `${key}=${value}`),
    `${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}`,
    'DEEPSONAR_DATABASE_USER=deepsonar',
    'DEEPSONAR_DATABASE_PASSWORD=source_pw',
    'DEEPSONAR_DATABASE_NAME=deepsonar',
  ].join('\n') + '\n';
  await writeFile(envPath, initialEnv);

  const events = [];
  const cachedImages = new Set([TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE]);
  const osState = {image: TARGET_OS_IMAGE, running: true, liveExecdImage: SOURCE_EXECD_IMAGE, liveConfigText: initialConfig};
  let envCache = initialEnv;
  const mockFence = createMockFenceSql();
  const run = (args, input, _env = {}, allowed = [0]) => {
    if (args[0] === 'compose') {
      const subIdx = args.findIndex(token => ['config', 'ps', 'stop', 'up', 'exec'].includes(token));
      const sub = args[subIdx];
      const rest = args.slice(subIdx + 1);
      if (sub === 'config') {
        const envText = readFileSync(envPath, 'utf8');
        const dbUser = envText.match(/^DEEPSONAR_DATABASE_USER=(.*)$/m)?.[1] || 'deepsonar';
        const dbPass = envText.match(/^DEEPSONAR_DATABASE_PASSWORD=(.*)$/m)?.[1] || 'source_pw';
        const dbName = envText.match(/^DEEPSONAR_DATABASE_NAME=(.*)$/m)?.[1] || 'deepsonar';
        return Buffer.from(JSON.stringify({
          services: {
            postgres: {},
            scheduler: {environment: {DATABASE_URL: `postgres://${dbUser}:${dbPass}@postgres:5432/${dbName}`, AGENT_MODE: 'real', SANDBOX_PROVIDER: 'opensandbox'}},
            opensandbox: {image: TARGET_OS_IMAGE},
            'opensandbox-resource-preflight': {image: TARGET_OS_IMAGE},
          },
        }));
      }
      if (sub === 'ps') {
        const map = {postgres: PG_CONTAINER_ID, opensandbox: OS_CONTAINER_ID, scheduler: SCHED_CONTAINER_ID, web: WEB_CONTAINER_ID, 'image-admission': ADMISSION_CONTAINER_ID};
        return Buffer.from(map[rest.at(-1)]);
      }
      if (sub === 'stop') {
        for (const svc of rest) {
          events.push(`stop:${svc}`);
          if (svc === 'opensandbox') osState.running = false;
        }
        return Buffer.from('');
      }
      if (sub === 'up') {
        const noStart = rest.includes('--no-start');
        for (const svc of rest.filter(token => !token.startsWith('-'))) {
          events.push(`${noStart ? 'create' : 'up'}:${svc}`);
          if (svc === 'opensandbox') {
            const hostConfigText = readFileSync(configPath, 'utf8');
            osState.liveConfigText = hostConfigText;
            osState.liveExecdImage = parseOpenSandboxExecdImageFromToml(hostConfigText);
            osState.running = !noStart;
          }
        }
        return Buffer.from('');
      }
      if (sub === 'exec') {
        if (rest.includes('opensandbox') && rest.includes('/etc/opensandbox/management-health.py')) {events.push('os-health'); return Buffer.from('');}
        if (rest.includes('opensandbox') && rest.includes(EGRESS_CONFIG_CHECK_PY)) {events.push(`os-execd:${osState.liveExecdImage}`); return liveConfigPayload(osState.liveConfigText);}
        if (rest.includes('opensandbox')) {events.push('os-active-check'); return Buffer.from(JSON.stringify({ok: true, active: 0}));}
        if (rest.includes('scheduler')) return Buffer.from(JSON.stringify({ok: true, ready: false, maintenance: true, maintenance_ready: true, upgrade_generation: GENERATION, version: '0.8.10'}));
        if (rest.includes('web')) return Buffer.from('');
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const status = cachedImages.has(args[2]) ? 0 : 1;
      return allowed.length > 1 ? {stdout: Buffer.from(''), status} : Buffer.from('');
    }
    if (args[0] === 'pull') {events.push(`pull:${args[1]}`); cachedImages.add(args[1]); return Buffer.from('');}
    if (args[0] === 'inspect') {
      const id = args.at(-1);
      if (args.includes('{{.HostConfig.NetworkMode}}')) return Buffer.from('bridge');
      if (args.includes('{{.Config.Image}}')) {
        const map = {[SCHED_CONTAINER_ID]: envCache.includes(TARGET_SCHEDULER_IMAGE) ? TARGET_SCHEDULER_IMAGE : SOURCE_SCHEDULER_IMAGE, [WEB_CONTAINER_ID]: envCache.includes(TARGET_WEB_IMAGE) ? TARGET_WEB_IMAGE : SOURCE_WEB_IMAGE, [ADMISSION_CONTAINER_ID]: envCache.includes(TARGET_ADMISSION_IMAGE) ? TARGET_ADMISSION_IMAGE : SOURCE_ADMISSION_IMAGE};
        return Buffer.from(map[id]);
      }
      if (id === OS_CONTAINER_ID) return inspectPayload({...osState, configPath});
    }
    if (args[0] === 'exec' && args.includes('pg_dump')) return Buffer.from('PGDMP-fixture');
    if (args[0] === 'exec' && args.includes('pg_restore')) return Buffer.from('TABLE DATA public global_settings\nTABLE DATA public schema_meta\n');
    if (args[0] === 'run') {
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-schema-cli.js')) {
        const result = {schema: 'deepsonar.schema-upgrade-result/v1', ok: true, plan: {plan_hash: '3'.repeat(64), source_schema_version: 85, target_schema_version: 85, target_sql_sha256: '4'.repeat(64), risks: [], blocking_errors: []}};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js')) {
        const result = {schema: PREFLIGHT_RESULT_SCHEMA, ok: true, blocking_errors: [], coverage: [], not_checked: []};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('-e') && String(args.at(-1)).includes('opensandbox-version.js')) return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE, TARGET_EXECD_IMAGE);
      if (args.includes('-e') && String(args.at(-1)).includes('schema.sql')) return Buffer.from('4'.repeat(64));
      if (input) {
        const {connection, sql} = JSON.parse(input);
        const fenceResponse = mockFence.handle(connection, sql);
        if (fenceResponse) return fenceResponse;
        if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
        if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
        if (sql.includes('FROM worker_nodes')) return Buffer.from(JSON.stringify([{value: []}]));
        if (sql.includes('pg_control_system')) return Buffer.from(JSON.stringify([{value: '741234567890'}]));
        if (sql.includes('SELECT rolcanlogin')) return Buffer.from(JSON.stringify([{value: false}]));
        if (sql.includes('SELECT p.phase,p.generation,p.runtime_role,p.target_version')) {
          const saved = JSON.parse(readFileSync(join(directory, '.upgrade', `identity-${GENERATION}.json`), 'utf8'));
          return Buffer.from(JSON.stringify([{phase: 'preparing', generation: GENERATION, runtime_role: saved.runtime.role, target_version: '0.8.10', schema_version: 85, claims_paused: true}]));
        }
        return Buffer.from(JSON.stringify([{value: true}]));
      }
    }
    throw new Error(`unhandled docker command: ${args.join(' ')}`);
  };

  const io = maintenanceHostAdapter({directory, run, readyTimeoutMs: 5000, readyIntervalMs: 10});
  const target = {version: '0.8.10', schema_version: 85, values: targetValues};
  const plan = await io.plan(target, {recovery: true});
  assert.deepEqual(plan.blocking_errors, []);
  assert.deepEqual(plan.opensandbox_upgrade, {
    managed: true,
    source_image: TARGET_OS_IMAGE,
    target_image: TARGET_OS_IMAGE,
    server_changed: false,
    source_execd_image: SOURCE_EXECD_IMAGE,
    target_execd_image: TARGET_EXECD_IMAGE,
    execd_changed: true,
    source_egress_image: TARGET_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: false,
    config_changed: true,
    changed: true,
  });

  const state = {schema: 'deepsonar.maintenance-upgrade/v1', generation: GENERATION, binding: {fixture: true}, target, plan, status: 'preparing', intent: null, receipts: {}};
  await io.prepareIdentity(state);
  assert.deepEqual(events.filter(e => e.startsWith('pull:')), [`pull:${TARGET_EXECD_IMAGE}`]);

  await io.fence(state);
  const backupReceipt = await io.backup(state);
  state.receipts.backup = backupReceipt;
  assert.equal(backupReceipt.opensandbox_backup, undefined, 'execd-only update must skip SQLite archive backup');
  assert.equal(backupReceipt.opensandbox_config_backup.source_execd_image, SOURCE_EXECD_IMAGE);

  await io.configurePreparing(state);
  envCache = await readFile(envPath, 'utf8');
  state.receipts.configurePreparing = {configured: true};
  assert.equal(parseOpenSandboxExecdImageFromToml(await readFile(configPath, 'utf8')), TARGET_EXECD_IMAGE);

  await io.startPreparing(state);
  state.receipts.startPreparing = {started: true};
  assert.equal(osState.liveExecdImage, TARGET_EXECD_IMAGE);
  await io.verifyPreparing(state);
  assert.ok(events.includes(`os-execd:${TARGET_EXECD_IMAGE}`));

  const rb = await io.rollbackPreparing(state);
  assert.equal(rb.source_selected, true);
  assert.equal(await readFile(configPath, 'utf8'), initialConfig);
  assert.equal(osState.liveExecdImage, SOURCE_EXECD_IMAGE);
});

test('unchanged OpenSandbox digests still pre-pull a missing locally uncached egress image without stopping or recreating opensandbox', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-uncached-egress-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const envPath = join(directory, '.env');
  const configPath = join(directory, 'config.toml');
  const initialConfig = sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE});
  await writeFile(configPath, initialConfig);
  const sourceValues = {
    DEEPSONAR_VERSION: '0.8.8',
    DEEPSONAR_SCHEDULER_IMAGE: SOURCE_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: SOURCE_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: SOURCE_ADMISSION_IMAGE,
  };
  const targetValues = {
    DEEPSONAR_VERSION: '0.8.9',
    DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE,
    DEEPSONAR_WEB_IMAGE: TARGET_WEB_IMAGE,
    DEEPSONAR_IMAGE_ADMISSION_IMAGE: TARGET_ADMISSION_IMAGE,
  };
  const initialEnv = [
    ...Object.entries(sourceValues).map(([key, value]) => `${key}=${value}`),
    `${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}`,
    'DEEPSONAR_DATABASE_USER=deepsonar',
    'DEEPSONAR_DATABASE_PASSWORD=source_pw',
    'DEEPSONAR_DATABASE_NAME=deepsonar',
  ].join('\n') + '\n';
  await writeFile(envPath, initialEnv);

  const events = [];
  const inspected = [];
  const cachedImages = new Set([TARGET_OS_IMAGE, TARGET_EXECD_IMAGE]);
  let envCache = initialEnv;
  let savedJson = '';
  const mockFence = createMockFenceSql();
  const run = (args, input, _env = {}, allowed = [0]) => {
    if (args[0] === 'compose') {
      const subIdx = args.findIndex(token => ['config', 'ps', 'stop', 'up', 'exec'].includes(token));
      const sub = args[subIdx];
      const rest = args.slice(subIdx + 1);
      if (sub === 'config') {
        const envText = readFileSync(envPath, 'utf8');
        const dbUser = envText.match(/^DEEPSONAR_DATABASE_USER=(.*)$/m)?.[1] || 'deepsonar';
        const dbPass = envText.match(/^DEEPSONAR_DATABASE_PASSWORD=(.*)$/m)?.[1] || 'source_pw';
        const dbName = envText.match(/^DEEPSONAR_DATABASE_NAME=(.*)$/m)?.[1] || 'deepsonar';
        return Buffer.from(JSON.stringify({
          services: {
            postgres: {},
            scheduler: {environment: {DATABASE_URL: `postgres://${dbUser}:${dbPass}@postgres:5432/${dbName}`, AGENT_MODE: 'real', SANDBOX_PROVIDER: 'opensandbox'}},
            opensandbox: {image: TARGET_OS_IMAGE},
            'opensandbox-resource-preflight': {image: TARGET_OS_IMAGE},
          },
        }));
      }
      if (sub === 'ps') {
        const map = {postgres: PG_CONTAINER_ID, opensandbox: OS_CONTAINER_ID, scheduler: SCHED_CONTAINER_ID, web: WEB_CONTAINER_ID, 'image-admission': ADMISSION_CONTAINER_ID};
        return Buffer.from(map[rest.at(-1)]);
      }
      if (sub === 'stop') {for (const svc of rest) events.push(`stop:${svc}`); return Buffer.from('');}
      if (sub === 'up') {for (const svc of rest.filter(token => !token.startsWith('-'))) events.push(`up:${svc}`); return Buffer.from('');}
      if (sub === 'exec') {
        if (rest.includes('opensandbox') && rest.includes('/etc/opensandbox/management-health.py')) {events.push('os-health'); return Buffer.from('');}
        if (rest.includes('opensandbox') && rest.includes(EGRESS_CONFIG_CHECK_PY)) {events.push('os-egress'); return liveConfigPayload(initialConfig);}
        if (rest.includes('scheduler')) return Buffer.from(JSON.stringify({ok: true, ready: false, maintenance: true, maintenance_ready: true, upgrade_generation: GENERATION, version: '0.8.9'}));
        if (rest.includes('web')) return Buffer.from('');
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      inspected.push(args[2]);
      const status = cachedImages.has(args[2]) ? 0 : 1;
      return allowed.length > 1 ? {stdout: Buffer.from(''), status} : Buffer.from('');
    }
    if (args[0] === 'pull') {
      events.push(`pull:${args[1]}`);
      cachedImages.add(args[1]);
      return Buffer.from('');
    }
    if (args[0] === 'inspect') {
      const id = args.at(-1);
      if (args.includes('{{.HostConfig.NetworkMode}}')) return Buffer.from('bridge');
      if (args.includes('{{.Config.Image}}')) {
        const map = {[SCHED_CONTAINER_ID]: envCache.includes(TARGET_SCHEDULER_IMAGE) ? TARGET_SCHEDULER_IMAGE : SOURCE_SCHEDULER_IMAGE, [WEB_CONTAINER_ID]: envCache.includes(TARGET_WEB_IMAGE) ? TARGET_WEB_IMAGE : SOURCE_WEB_IMAGE, [ADMISSION_CONTAINER_ID]: envCache.includes(TARGET_ADMISSION_IMAGE) ? TARGET_ADMISSION_IMAGE : SOURCE_ADMISSION_IMAGE};
        return Buffer.from(map[id]);
      }
      if (id === OS_CONTAINER_ID) return inspectPayload({image: TARGET_OS_IMAGE, running: true, configPath});
    }
    if (args[0] === 'exec' && args.includes('pg_dump')) return Buffer.from('PGDMP-fixture');
    if (args[0] === 'exec' && args.includes('pg_restore')) return Buffer.from('TABLE DATA public global_settings\nTABLE DATA public schema_meta\n');
    if (args[0] === 'run') {
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-schema-cli.js')) {
        const result = {schema: 'deepsonar.schema-upgrade-result/v1', ok: true, plan: {plan_hash: '3'.repeat(64), source_schema_version: 85, target_schema_version: 85, target_sql_sha256: '4'.repeat(64), risks: [], blocking_errors: []}};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js')) {
        const result = {schema: PREFLIGHT_RESULT_SCHEMA, ok: true, blocking_errors: [], coverage: [], not_checked: []};
        return allowed.length > 1 ? {stdout: Buffer.from(JSON.stringify(result)), status: 0} : Buffer.from(JSON.stringify(result));
      }
      if (args.includes('-e') && String(args.at(-1)).includes('opensandbox-version.js')) return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE, TARGET_EXECD_IMAGE);
      if (args.includes('-e') && String(args.at(-1)).includes('schema.sql')) return Buffer.from('4'.repeat(64));
      if (input) {
        const {connection, sql} = JSON.parse(input);
        const fenceResponse = mockFence.handle(connection, sql);
        if (fenceResponse) return fenceResponse;
        if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
        if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
        if (sql.includes('FROM worker_nodes')) return Buffer.from(JSON.stringify([{value: []}]));
        if (sql.includes('pg_control_system')) return Buffer.from(JSON.stringify([{value: '741234567890'}]));
        if (sql.includes('SELECT p.phase,p.generation,p.runtime_role,p.target_version')) {
          const saved = JSON.parse(savedJson);
          return Buffer.from(JSON.stringify([{phase: 'preparing', generation: GENERATION, runtime_role: saved.runtime.role, target_version: '0.8.9', schema_version: 85, claims_paused: true}]));
        }
        return Buffer.from(JSON.stringify([{value: true}]));
      }
    }
    throw new Error(`unhandled docker command: ${args.join(' ')}`);
  };

  const io = maintenanceHostAdapter({directory, run, readyTimeoutMs: 5000, readyIntervalMs: 10});
  const target = {version: '0.8.9', schema_version: 85, values: targetValues};
  const plan = await io.plan(target, {recovery: true});
  assert.equal(plan.opensandbox_upgrade.server_changed, false);
  assert.equal(plan.opensandbox_upgrade.execd_changed, false);
  assert.equal(plan.opensandbox_upgrade.egress_changed, false);
  assert.equal(plan.opensandbox_upgrade.changed, false);

  const state = {schema: 'deepsonar.maintenance-upgrade/v1', generation: GENERATION, binding: {fixture: true}, target, plan, status: 'preparing', intent: null, receipts: {}};
  await io.prepareIdentity(state);
  savedJson = await readFile(join(directory, '.upgrade', `identity-${GENERATION}.json`), 'utf8');
  await io.fence(state);
  await io.configurePreparing(state);
  envCache = await readFile(envPath, 'utf8');
  await io.startPreparing(state);
  await io.verifyPreparing(state);

  assert.ok(inspected.includes(TARGET_OS_IMAGE));
  assert.ok(inspected.includes(TARGET_EXECD_IMAGE));
  assert.ok(inspected.includes(TARGET_EGRESS_IMAGE));
  assert.deepEqual(events.filter(e => e.startsWith('pull:')), [`pull:${TARGET_EGRESS_IMAGE}`]);
  assert.equal(events.includes('stop:opensandbox'), false);
  assert.equal(events.includes('up:opensandbox'), false);
});

test('rollbackPreparing leaves original volume untouched and services stopped when staged restore fails midway', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maint-os-restore-fail-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const envPath = join(directory, '.env');
  const initialEnv = [
    `DEEPSONAR_VERSION=0.8.8`,
    `DEEPSONAR_SCHEDULER_IMAGE=${TARGET_SCHEDULER_IMAGE}`,
    `DEEPSONAR_WEB_IMAGE=${TARGET_WEB_IMAGE}`,
    `DEEPSONAR_IMAGE_ADMISSION_IMAGE=${TARGET_ADMISSION_IMAGE}`,
    `${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}`,
  ].join('\n') + '\n';
  await writeFile(envPath, initialEnv);
  const backupBytes = gzipSync(Buffer.from('verified-archive-bytes'));
  const backupSha = createHash('sha256').update(backupBytes).digest('hex');
  await durablePrivateWrite(join(directory, '.upgrade', opensandboxBackupFilename(GENERATION)), backupBytes);
  const state = {
    generation: GENERATION,
    binding: {fixture: true},
    target: {version: '0.8.8', values: {DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE}},
    receipts: {
      startPreparing: {started: true},
      backup: {opensandbox_backup: {file: opensandboxBackupFilename(GENERATION), sha256: backupSha}},
    },
  };
  const saved = {
    generation: GENERATION,
    bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
    source: {role: 'deepsonar', password: 'pw', database: 'deepsonar', port: 5432, env: initialEnv, values: {DEEPSONAR_VERSION: '0.8.7'}},
    admin: {role: 'ds_maintenance_1', password: 'x'.repeat(64)},
    adminOperationId: GENERATION,
    runtime: {role: 'ds_runtime_1', password: 'y'.repeat(64)},
    rollbackRuntime: {role: 'ds_rollback_1', password: 'z'.repeat(64)},
    candidateDatabase: 'ds_upgrade_candidate',
    inventory: {nodes: []},
    registeredWorkerIds: [],
    opensandbox: {managed: true, serverChanged: true, egressChanged: false, changed: true, sourceImage: SOURCE_OS_IMAGE, targetImage: TARGET_OS_IMAGE, storageMount: {type: 'volume', name: 'deepsonar_opensandbox-data', destination: '/var/lib/opensandbox'}},
  };
  await durablePrivateWrite(join(directory, '.upgrade', `identity-${GENERATION}.json`), JSON.stringify(saved));
  let osRunning = true;
  let upCalled = false;
  const run = (args, input) => {
    if (args[0] === 'compose' && args.includes('config')) return Buffer.from(JSON.stringify({services: {postgres: {}, scheduler: {environment: {}}}}));
    if (args[0] === 'compose' && args.includes('ps')) return Buffer.from(args.at(-1) === 'opensandbox' ? OS_CONTAINER_ID : PG_CONTAINER_ID);
    if (args[0] === 'compose' && args.includes('stop')) {osRunning = false; return Buffer.from('');}
    if (args[0] === 'compose' && args.includes('up')) {upCalled = true; return Buffer.from('');}
    if (args[0] === 'inspect') return inspectPayload({image: TARGET_OS_IMAGE, running: osRunning});
    if (args[0] === 'run' && args.includes('-tzf')) return Buffer.from('./\n./opensandbox.db\n');
    if (args[0] === 'run' && args.at(-1) === STAGED_RESTORE_PY) throw new Error('simulated ENOSPC in staged restore');
    if (input) {
      const {sql} = JSON.parse(input);
      if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{value: {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}}]));
      if (sql.includes('FROM runtime_image_scans')) return Buffer.from(JSON.stringify([{value: JSON.stringify({active: 0, stale: 0})}]));
      if (sql.includes('SELECT rolcanlogin')) return Buffer.from('[{"value":false}]');
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const io = maintenanceHostAdapter({directory, run});
  await assert.rejects(io.rollbackPreparing(state), /simulated ENOSPC in staged restore/);
  assert.equal(osRunning, false, 'opensandbox must remain stopped in maintenance mode');
  assert.equal(upCalled, false, 'failed restore must never recreate or start old opensandbox');
  assert.equal(await readFile(envPath, 'utf8'), initialEnv, '.env must not be mutated before restore succeeds');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile, spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {
  ACTIVE_SANDBOX_CHECK_PY,
  EGRESS_CONFIG_CHECK_PY,
  OPENSANDBOX_ENV_KEY,
  STAGED_RESTORE_PY,
  applyOpenSandboxEgressConfig,
  assertNoActiveOpenSandboxSandboxes,
  backupOpenSandboxConfig,
  backupOpenSandboxData,
  captureLiveOpenSandboxConfig,
  ensureOpenSandboxEgressImagePulled,
  ensureOpenSandboxImagePulled,
  isManagedLocalOpenSandbox,
  opensandboxBackupFilename,
  opensandboxConfigBackupFilename,
  opensandboxLiveConfigCaptureFilename,
  parseLiveOpenSandboxConfigOutput,
  parseOpenSandboxEgressImageFromToml,
  parseOpenSandboxEnvOverride,
  planLocalOpenSandbox,
  recreateStoppedOpenSandbox,
  restoreOpenSandboxConfig,
  restoreOpenSandboxData,
  rewriteOpenSandboxEgressImageInToml,
  startAndVerifyOpenSandbox,
  stopOpenSandbox,
  verifyOpenSandboxBackup,
  verifyOpenSandboxConfigBackup,
  verifyOpenSandboxContainer,
} from './platform-upgrade-opensandbox.mjs';
import {maintenanceHostAdapter} from './platform-upgrade-maintenance-host.mjs';
import {PREFLIGHT_RESULT_SCHEMA} from './platform-upgrade-preflight.mjs';
import {durablePrivateWrite} from './platform-upgrade-maintenance-transport.mjs';

const GENERATION = '11111111-1111-4111-8111-111111111111';
const SOURCE_OS_IMAGE = `docker.io/opensandbox/server@sha256:${'1'.repeat(64)}`;
const TARGET_OS_IMAGE = `docker.io/opensandbox/server@sha256:${'2'.repeat(64)}`;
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

const sampleConfigToml = (egressImage = SOURCE_EGRESS_IMAGE, {disableIpv6 = true} = {}) => [
  '[server]',
  'host = "0.0.0.0"',
  'port = 8080',
  '',
  '[egress]',
  `image = "${egressImage}"  # pinned digest`,
  `disable_ipv6 = ${disableIpv6 ? 'true' : 'false'}`,
  '',
].join('\n');

const liveConfigPayload = tomlText => {
  const bytes = Buffer.isBuffer(tomlText) ? tomlText : Buffer.from(tomlText, 'utf8');
  return Buffer.from(JSON.stringify({
    image: parseOpenSandboxEgressImageFromToml(bytes.toString('utf8')),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes_base64: bytes.toString('base64'),
  }));
};

const pinsJson = (serverImage = TARGET_OS_IMAGE, egressImage = TARGET_EGRESS_IMAGE) =>
  Buffer.from(JSON.stringify({serverImage, egressImage}));

const baseComposeConfig = (envOverrides = {}, {opensandbox = true, preflight = true, osImage = TARGET_OS_IMAGE} = {}) => ({
  services: {
    postgres: {},
    scheduler: {
      environment: {
        DATABASE_URL: 'postgres://deepsonar:secret@postgres:5432/deepsonar',
        AGENT_MODE: 'real',
        SANDBOX_PROVIDER: 'opensandbox',
        ...envOverrides,
      },
    },
    ...(opensandbox ? {opensandbox: {image: osImage}} : {}),
    ...(preflight ? {'opensandbox-resource-preflight': {image: osImage}} : {}),
  },
});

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

test('parseOpenSandboxEnvOverride enforces canonical formatting and distinguishes official digests', () => {
  assert.deepEqual(parseOpenSandboxEnvOverride('DEEPSONAR_VERSION=0.8.7\n'), {present: false, value: null, official: false});
  assert.deepEqual(parseOpenSandboxEnvOverride(`${OPENSANDBOX_ENV_KEY}=\n`), {present: false, value: null, official: false});
  assert.deepEqual(parseOpenSandboxEnvOverride(`${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}\n`), {present: true, value: SOURCE_OS_IMAGE, official: true});
  assert.deepEqual(parseOpenSandboxEnvOverride(`${OPENSANDBOX_ENV_KEY}=mirror.internal/opensandbox/server@sha256:${'1'.repeat(64)}\n`), {
    present: true, value: `mirror.internal/opensandbox/server@sha256:${'1'.repeat(64)}`, official: false,
  });
  assert.deepEqual(parseOpenSandboxEnvOverride(`${OPENSANDBOX_ENV_KEY}=docker.io/opensandbox/server:1.3.1\n`), {
    present: true, value: 'docker.io/opensandbox/server:1.3.1', official: false,
  });
  for (const bad of [
    `${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}\n${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}\n`,
    `export ${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}\n`,
    ` ${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}\n`,
    `${OPENSANDBOX_ENV_KEY} =${SOURCE_OS_IMAGE}\n`,
    `${OPENSANDBOX_ENV_KEY}: ${SOURCE_OS_IMAGE}\n`,
  ]) {
    assert.throws(() => parseOpenSandboxEnvOverride(bad), /ambiguous deployment opensandbox configuration/);
  }
});

test('isManagedLocalOpenSandbox excludes fake mode, non-opensandbox provider, external Kubernetes, and absent service', () => {
  assert.equal(isManagedLocalOpenSandbox(baseComposeConfig()), true);
  assert.equal(isManagedLocalOpenSandbox(baseComposeConfig({}, {opensandbox: false})), false);
  assert.equal(isManagedLocalOpenSandbox(baseComposeConfig({AGENT_MODE: 'fake'})), false);
  assert.equal(isManagedLocalOpenSandbox(baseComposeConfig({SANDBOX_PROVIDER: 'docker'})), false);
  assert.equal(isManagedLocalOpenSandbox(baseComposeConfig({OPEN_SANDBOX_KUBERNETES: '1'})), false);
  assert.equal(isManagedLocalOpenSandbox(baseComposeConfig({OPEN_SANDBOX_KUBERNETES: 'true'})), false);
});

test('parseOpenSandboxEgressImageFromToml and rewriteOpenSandboxEgressImageInToml preserve comments and CRLF while rejecting malformed or custom images', () => {
  const crlfToml = `[server]\r\nport = 8080\r\n\r\n[egress]\r\nimage = "${SOURCE_EGRESS_IMAGE}"  # keep comment\r\ndisable_ipv6 = true\r\n`;
  assert.equal(parseOpenSandboxEgressImageFromToml(crlfToml), SOURCE_EGRESS_IMAGE);
  const rewritten = rewriteOpenSandboxEgressImageInToml(crlfToml, TARGET_EGRESS_IMAGE);
  assert.equal(parseOpenSandboxEgressImageFromToml(rewritten), TARGET_EGRESS_IMAGE);
  assert.ok(rewritten.includes('\r\n'));
  assert.ok(rewritten.includes('# keep comment'));
  assert.ok(rewritten.includes('disable_ipv6 = true'));
  assert.throws(() => rewriteOpenSandboxEgressImageInToml(crlfToml, 'mirror.example/deepsonar-egress@sha256:' + '4'.repeat(64)), /unsupported OpenSandbox egress image/);
  assert.throws(() => parseOpenSandboxEgressImageFromToml('[server]\nport = 8080\n'), /missing unique/);
  assert.throws(() => parseOpenSandboxEgressImageFromToml(`[egress]\nimage = "${SOURCE_EGRESS_IMAGE}"\nimage = "${TARGET_EGRESS_IMAGE}"\n`), /malformed or duplicated/);
  assert.throws(() => parseOpenSandboxEgressImageFromToml(`[egress]\nimage = "${SOURCE_EGRESS_IMAGE}"\n[egress]\nimage = "${TARGET_EGRESS_IMAGE}"\n`), /malformed or duplicated/);
});

test('planLocalOpenSandbox detects version and egress bumps from running container even when compose and config.toml already moved after git pull, and blocks unrelated config edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-os-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.toml');
  const sourceConfigText = sampleConfigToml(SOURCE_EGRESS_IMAGE);
  await writeFile(configPath, sourceConfigText);
  const dc = args => {
    if (args[0] === 'ps' && args.includes('opensandbox')) return Buffer.from(OS_CONTAINER_ID);
    if (args[0] === 'exec' && args.includes(EGRESS_CONFIG_CHECK_PY)) return liveConfigPayload(sourceConfigText);
    throw new Error(`unexpected dc: ${args.join(' ')}`);
  };
  const run = args => {
    if (args[0] === 'run' && args.includes(TARGET_SCHEDULER_IMAGE)) return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE);
    if (args[0] === 'inspect' && args[1] === OS_CONTAINER_ID) return inspectPayload({image: SOURCE_OS_IMAGE, running: true, configPath});
    throw new Error(`unexpected run: ${args.join(' ')}`);
  };
  const rendered = values => baseComposeConfig({}, {osImage: values[OPENSANDBOX_ENV_KEY] ?? TARGET_OS_IMAGE});
  const plan = planLocalOpenSandbox({
    dc, run, commandEnv: {},
    composeConfig: rendered({}),
    rendered,
    targetValues: {DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.7\n',
  });
  assert.equal(plan.managed, true);
  assert.equal(plan.serverChanged, true);
  assert.equal(plan.egressChanged, true);
  assert.equal(plan.changed, true);
  assert.equal(plan.sourceImage, SOURCE_OS_IMAGE);
  assert.equal(plan.targetImage, TARGET_OS_IMAGE);
  assert.equal(plan.sourceEgressImage, SOURCE_EGRESS_IMAGE);
  assert.equal(plan.targetEgressImage, TARGET_EGRESS_IMAGE);
  assert.equal(plan.sourceConfigSha256, createHash('sha256').update(sourceConfigText).digest('hex'));
  assert.deepEqual(plan.storageMount, {type: 'volume', name: 'deepsonar_opensandbox-data', destination: '/var/lib/opensandbox'});
  assert.deepEqual(plan.configMount, {type: 'bind', source: configPath, destination: '/etc/opensandbox/config.toml'});
  assert.deepEqual(plan.blocking_errors, []);
  assert.deepEqual(plan.summary, {
    managed: true,
    source_image: SOURCE_OS_IMAGE,
    target_image: TARGET_OS_IMAGE,
    server_changed: true,
    source_egress_image: SOURCE_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: true,
    changed: true,
  });

  // git pull updated ONLY [egress].image to TARGET_EGRESS_IMAGE while running container still holds sourceConfigText.
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE));
  const gitPullPlan = planLocalOpenSandbox({
    dc, run, commandEnv: {},
    composeConfig: rendered({}),
    rendered,
    targetValues: {DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.7\n',
  });
  assert.deepEqual(gitPullPlan.blocking_errors, []);
  assert.equal(gitPullPlan.egressChanged, true);
  assert.equal(gitPullPlan.sourceEgressImage, SOURCE_EGRESS_IMAGE);
  assert.equal(gitPullPlan.sourceConfigSha256, createHash('sha256').update(sourceConfigText).digest('hex'));

  // Host config.toml changed BOTH [egress].image AND an unrelated setting (disable_ipv6) -> MUST fail closed, never synthesize backup.
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE, {disableIpv6: false}));
  const unrelatedDriftPlan = planLocalOpenSandbox({
    dc, run, commandEnv: {},
    composeConfig: rendered({}),
    rendered,
    targetValues: {DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.7\n',
  });
  assert.ok(unrelatedDriftPlan.blocking_errors.some(e => e.code === 'OPENSANDBOX_EGRESS_CONFIG_MISMATCH'));
});

test('planLocalOpenSandbox blocks custom .env mirror pin, non-parameterized compose, missing mounts, symlinked/custom egress config, and stopped non-recovery container', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-os-block-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.toml');
  const sourceConfigText = sampleConfigToml(SOURCE_EGRESS_IMAGE);
  await writeFile(configPath, sourceConfigText);
  const dc = args => {
    if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
    if (args[0] === 'exec' && args.includes(EGRESS_CONFIG_CHECK_PY)) return liveConfigPayload(sourceConfigText);
    throw new Error(`unexpected dc: ${args.join(' ')}`);
  };
  const run = args => {
    if (args[0] === 'run') return pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE);
    if (args[0] === 'inspect') return inspectPayload({image: SOURCE_OS_IMAGE, running: false, mounts: []});
    throw new Error(`unexpected run: ${args.join(' ')}`);
  };
  // Compose ignores OPENSANDBOX_SERVER_IMAGE (hardcoded SOURCE_OS_IMAGE)
  const rendered = () => baseComposeConfig({}, {osImage: SOURCE_OS_IMAGE});
  const plan = planLocalOpenSandbox({
    dc, run, commandEnv: {},
    composeConfig: rendered(),
    rendered,
    targetValues: {},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: `${OPENSANDBOX_ENV_KEY}=mirror.example/opensandbox/server:1.3.0\n`,
    recovering: false,
  });
  const codes = plan.blocking_errors.map(error => error.code);
  assert.ok(codes.includes('OPENSANDBOX_IMAGE_UNSUPPORTED'));
  assert.ok(codes.includes('OPENSANDBOX_CONTAINER_NOT_RUNNING'));
  assert.ok(codes.includes('OPENSANDBOX_STORAGE_UNAVAILABLE'));
  assert.ok(codes.includes('OPENSANDBOX_CONFIG_UNAVAILABLE'));
  assert.ok(codes.includes('OPENSANDBOX_COMPOSE_NOT_PARAMETERIZED'));

  // Custom egress mirror and symlinked config.toml must fail closed.
  const customPath = join(dir, 'custom.toml');
  await writeFile(customPath, sampleConfigToml(`mirror.example/deepsonar-egress@sha256:${'3'.repeat(64)}`));
  const customPlan = planLocalOpenSandbox({
    dc,
    run: args => args[0] === 'run' ? pinsJson() : inspectPayload({image: SOURCE_OS_IMAGE, running: true, configPath: customPath}),
    commandEnv: {},
    composeConfig: baseComposeConfig(),
    rendered: values => baseComposeConfig({}, {osImage: values[OPENSANDBOX_ENV_KEY] ?? TARGET_OS_IMAGE}),
    targetValues: {},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.8\n',
  });
  assert.ok(customPlan.blocking_errors.some(e => e.code === 'OPENSANDBOX_EGRESS_IMAGE_UNSUPPORTED'));

  const linkPath = join(dir, 'config-link.toml');
  await symlink(configPath, linkPath);
  const linkPlan = planLocalOpenSandbox({
    dc,
    run: args => args[0] === 'run' ? pinsJson() : inspectPayload({image: SOURCE_OS_IMAGE, running: true, configPath: linkPath}),
    commandEnv: {},
    composeConfig: baseComposeConfig(),
    rendered: values => baseComposeConfig({}, {osImage: values[OPENSANDBOX_ENV_KEY] ?? TARGET_OS_IMAGE}),
    targetValues: {},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.8\n',
  });
  assert.ok(linkPlan.blocking_errors.some(e => e.code === 'OPENSANDBOX_CONFIG_UNAVAILABLE'));

  // Host config.toml drifted to an unrelated third official digest -> OPENSANDBOX_EGRESS_CONFIG_MISMATCH.
  const thirdEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${'9'.repeat(64)}`;
  const driftPath = join(dir, 'drift.toml');
  await writeFile(driftPath, sampleConfigToml(thirdEgress));
  const driftPlan = planLocalOpenSandbox({
    dc,
    run: args => args[0] === 'run' ? pinsJson() : inspectPayload({image: SOURCE_OS_IMAGE, running: true, configPath: driftPath}),
    commandEnv: {},
    composeConfig: baseComposeConfig(),
    rendered: values => baseComposeConfig({}, {osImage: values[OPENSANDBOX_ENV_KEY] ?? TARGET_OS_IMAGE}),
    targetValues: {},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.8\n',
  });
  assert.ok(driftPlan.blocking_errors.some(e => e.code === 'OPENSANDBOX_EGRESS_CONFIG_MISMATCH'));

  // Recovery permits a stopped container matching the rollback .env digest.
  const recoveryRun = args => args[0] === 'run'
    ? pinsJson(TARGET_OS_IMAGE, TARGET_EGRESS_IMAGE)
    : inspectPayload({image: SOURCE_OS_IMAGE, running: false, configPath});
  const parameterized = values => baseComposeConfig({}, {osImage: values[OPENSANDBOX_ENV_KEY] ?? SOURCE_OS_IMAGE});
  const recoveryPlan = planLocalOpenSandbox({
    dc, run: recoveryRun, commandEnv: {},
    composeConfig: parameterized({[OPENSANDBOX_ENV_KEY]: SOURCE_OS_IMAGE}),
    rendered: parameterized,
    targetValues: {},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: `${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}\n`,
    recovering: true,
  });
  assert.deepEqual(recoveryPlan.blocking_errors, []);
  assert.equal(recoveryPlan.changed, true);
});

test('ensureOpenSandboxImagePulled skips network pull when immutable digest is cached and pulls when missing', () => {
  const calls = [];
  let cached = true;
  const run = (args, _input, _env, allowed) => {
    calls.push(args);
    if (args[0] === 'image' && args[1] === 'inspect') {
      if (allowed?.length > 1) return {stdout: Buffer.from(''), status: cached ? 0 : 1};
      if (!cached) throw new Error('missing');
      return Buffer.from('');
    }
    if (args[0] === 'pull') {
      cached = true;
      return Buffer.from('');
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  assert.deepEqual(ensureOpenSandboxImagePulled({run, commandEnv: {}, targetImage: TARGET_OS_IMAGE}), {pulled: false, image: TARGET_OS_IMAGE});
  assert.equal(calls.some(args => args[0] === 'pull'), false);

  cached = false;
  calls.length = 0;
  assert.deepEqual(ensureOpenSandboxImagePulled({run, commandEnv: {}, targetImage: TARGET_OS_IMAGE}), {pulled: true, image: TARGET_OS_IMAGE});
  assert.deepEqual(calls.map(args => args[0]), ['image', 'pull', 'image']);
});

test('assertNoActiveOpenSandboxSandboxes blocks active sandboxes, allows zero, and accepts already-stopped container', () => {
  let running = true;
  let active = 2;
  const dc = args => {
    if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
    if (args[0] === 'exec') return Buffer.from(JSON.stringify({ok: true, active}));
    throw new Error(`unexpected dc ${args.join(' ')}`);
  };
  const run = () => inspectPayload({running});
  assert.throws(() => assertNoActiveOpenSandboxSandboxes({dc, run}), /still has 2 active sandbox/);

  active = 0;
  assert.deepEqual(assertNoActiveOpenSandboxSandboxes({dc, run}), {stopped: false, active: 0});

  running = false;
  let execCalled = false;
  assert.deepEqual(assertNoActiveOpenSandboxSandboxes({
    dc: args => {
      if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
      execCalled = true;
      return Buffer.from('');
    },
    run,
  }), {stopped: true, active: 0});
  assert.equal(execCalled, false);
});

test('backupOpenSandboxData, verifyOpenSandboxBackup and restoreOpenSandboxData require stopped container and reject tampering or unsafe archive entries', async t => {
  const recovery = await mkdtemp(join(tmpdir(), 'os-backup-test-'));
  t.after(() => rm(recovery, {recursive: true, force: true}));
  let running = true;
  const archiveBytes = gzipSync(Buffer.from('fake-tar-payload'));
  let listingOutput = './\n./opensandbox.db\n';
  let restoredInput = null;
  const calls = [];
  const dc = () => Buffer.from(OS_CONTAINER_ID);
  const run = (args, input) => {
    calls.push(args);
    if (args[0] === 'inspect') return inspectPayload({running});
    if (args[0] === 'run' && args.includes('-czf')) return archiveBytes;
    if (args[0] === 'run' && args.includes('-tzf')) return Buffer.from(listingOutput);
    if (args[0] === 'run' && args.includes('--entrypoint=/app/.venv/bin/python3') && args.at(-1) === STAGED_RESTORE_PY) {
      restoredInput = input;
      return Buffer.from(JSON.stringify({restored: true, sqlite_verified: 1}));
    }
    throw new Error(`unexpected run ${args.join(' ')}`);
  };
  const storageMount = {type: 'volume', name: 'deepsonar_opensandbox-data', destination: '/var/lib/opensandbox'};

  await assert.rejects(() => backupOpenSandboxData({
    dc, run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, recovery, generation: GENERATION, storageMount, durablePrivateWrite,
  }), /must be stopped before backing up/);

  running = false;
  const receipt = await backupOpenSandboxData({
    dc, run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, recovery, generation: GENERATION, storageMount, durablePrivateWrite,
  });
  assert.equal(receipt.file, opensandboxBackupFilename(GENERATION));
  assert.equal(receipt.sha256, createHash('sha256').update(archiveBytes).digest('hex'));
  assert.ok(calls.some(args => args.includes('type=volume,source=deepsonar_opensandbox-data,target=/opensandbox-data,readonly')));

  const verified = await verifyOpenSandboxBackup({
    run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, recovery, generation: GENERATION, backup: receipt,
  });
  assert.equal(verified.ok, true);

  // Path traversal archive listing must be rejected.
  listingOutput = './\n../escape\n';
  await assert.rejects(() => verifyOpenSandboxBackup({
    run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, recovery, generation: GENERATION, backup: receipt,
  }), /unsafe path entry/);
  listingOutput = './\n./opensandbox.db\n';

  // Restore fails when running, succeeds when stopped, and verifies exact bytes.
  running = true;
  await assert.rejects(() => restoreOpenSandboxData({
    dc, run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, restoreImage: SOURCE_OS_IMAGE, recovery, generation: GENERATION, storageMount, backup: receipt,
  }), /must be stopped before restoring/);

  running = false;
  const restored = await restoreOpenSandboxData({
    dc, run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, restoreImage: SOURCE_OS_IMAGE, recovery, generation: GENERATION, storageMount, backup: receipt,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.sqlite_verified, 1);
  assert.deepEqual(restoredInput, archiveBytes);
  assert.ok(calls.some(args => args.includes('type=volume,source=deepsonar_opensandbox-data,target=/opensandbox-data') && args.includes(SOURCE_OS_IMAGE)));

  // Tampered file fails sha256 verification.
  await writeFile(join(recovery, receipt.file), Buffer.from('corrupted'));
  await assert.rejects(() => restoreOpenSandboxData({
    dc, run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, restoreImage: SOURCE_OS_IMAGE, recovery, generation: GENERATION, storageMount, backup: receipt,
  }), /sha256 mismatch/);

  // Symlink backup file must be refused.
  const otherFile = join(recovery, 'other.tar.gz');
  await writeFile(otherFile, archiveBytes);
  const linkGen = '22222222-2222-4222-8222-222222222222';
  await symlink(otherFile, join(recovery, opensandboxBackupFilename(linkGen)));
  await assert.rejects(() => verifyOpenSandboxBackup({
    run, commandEnv: {}, schedulerImage: TARGET_SCHEDULER_IMAGE, recovery, generation: linkGen,
    backup: {file: opensandboxBackupFilename(linkGen), sha256: receipt.sha256},
  }), /regular file/);
});

test('startAndVerifyOpenSandbox uses compose up without --no-deps or --wait and polls management-health.py', async () => {
  let state = {image: SOURCE_OS_IMAGE, running: false};
  let healthAttempts = 0;
  const dcCalls = [];
  const dc = args => {
    dcCalls.push(args);
    if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
    if (args[0] === 'up') {
      assert.equal(args.includes('--no-deps'), false, 'must run opensandbox-resource-preflight');
      assert.equal(args.includes('--wait'), false, 'must not hang on Podman periodic healthcheck');
      state = {image: TARGET_OS_IMAGE, running: true};
      return Buffer.from('');
    }
    if (args[0] === 'exec' && args.includes('/etc/opensandbox/management-health.py')) {
      healthAttempts += 1;
      if (healthAttempts < 2) throw new Error('starting');
      return Buffer.from('');
    }
    throw new Error(`unexpected dc ${args.join(' ')}`);
  };
  const run = () => inspectPayload(state);
  const started = await startAndVerifyOpenSandbox({dc, run, expectedImage: TARGET_OS_IMAGE, readyTimeoutMs: 5000, pollIntervalMs: 10});
  assert.deepEqual(started, {started: true, image: TARGET_OS_IMAGE});
  assert.equal(healthAttempts, 2);
  assert.equal(dcCalls.filter(args => args[0] === 'up').length, 1);

  // Calling again while already running on expectedImage skips recreate and only verifies health.
  const reused = await startAndVerifyOpenSandbox({dc, run, expectedImage: TARGET_OS_IMAGE, readyTimeoutMs: 5000, pollIntervalMs: 10});
  assert.deepEqual(reused, {started: true, image: TARGET_OS_IMAGE});
  assert.equal(dcCalls.filter(args => args[0] === 'up').length, 1);

  assert.deepEqual(verifyOpenSandboxContainer({dc, run, expectedImage: TARGET_OS_IMAGE}), {ok: true, image: TARGET_OS_IMAGE});
  assert.throws(() => verifyOpenSandboxContainer({dc, run, expectedImage: SOURCE_OS_IMAGE}), /image verification failed/);

  // stop + recreateStoppedOpenSandbox leaves container stopped on rollback digest.
  const stopResult = stopOpenSandbox({
    dc: args => {
      if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
      if (args[0] === 'stop') {state.running = false; return Buffer.from('');}
      throw new Error(`unexpected dc ${args.join(' ')}`);
    },
    run: () => inspectPayload(state),
  });
  assert.equal(stopResult.stopped, true);
  assert.equal(state.running, false);

  const recreated = recreateStoppedOpenSandbox({
    dc: args => {
      if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
      if (args[0] === 'up' && args.includes('--no-start')) {
        state = {image: SOURCE_OS_IMAGE, running: false};
        return Buffer.from('');
      }
      throw new Error(`unexpected dc ${args.join(' ')}`);
    },
    run: () => inspectPayload(state),
    expectedImage: SOURCE_OS_IMAGE,
  });
  assert.deepEqual(recreated, {stopped: true, image: SOURCE_OS_IMAGE});
});

test('maintenanceHostAdapter rejects exported OPENSANDBOX_SERVER_IMAGE and duplicate .env assignments before Docker', async t => {
  const previous = process.env[OPENSANDBOX_ENV_KEY];
  try {
    process.env[OPENSANDBOX_ENV_KEY] = TARGET_OS_IMAGE;
    assert.throws(() => maintenanceHostAdapter({run: () => {throw new Error('unexpected Docker execution');}}), /unset OPENSANDBOX_SERVER_IMAGE before upgrade/);
  } finally {
    if (previous === undefined) delete process.env[OPENSANDBOX_ENV_KEY]; else process.env[OPENSANDBOX_ENV_KEY] = previous;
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
    opensandbox: {image: SOURCE_OS_IMAGE, running: true, liveEgressImage: SOURCE_EGRESS_IMAGE, liveConfigText: initialConfig},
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
          events.push(`os-egress:${containers.opensandbox.liveEgressImage}`);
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

  // 1. Plan detects managed OpenSandbox upgrade from 1.3.0 -> 1.3.1 and egress sidecar update.
  const plan = await io.plan(target);
  assert.deepEqual(plan.blocking_errors, []);
  assert.deepEqual(plan.opensandbox_upgrade, {
    managed: true,
    source_image: SOURCE_OS_IMAGE,
    target_image: TARGET_OS_IMAGE,
    server_changed: true,
    source_egress_image: SOURCE_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: true,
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

  // 2. prepareIdentity persists opensandbox metadata and pre-pulls both Server and Egress digests before drain.
  await io.prepareIdentity(state);
  assert.ok(events.includes(`pull:${TARGET_OS_IMAGE}`));
  assert.ok(events.includes(`pull:${TARGET_EGRESS_IMAGE}`));
  const savedIdentity = JSON.parse(await readFile(join(directory, '.upgrade', `identity-${GENERATION}.json`), 'utf8'));
  rollbackRuntimeRole = savedIdentity.rollbackRuntime.role;
  rollbackRuntimePassword = savedIdentity.rollbackRuntime.password;
  assert.equal(savedIdentity.opensandbox.changed, true);
  assert.equal(savedIdentity.opensandbox.serverChanged, true);
  assert.equal(savedIdentity.opensandbox.egressChanged, true);
  assert.equal(savedIdentity.opensandbox.sourceImage, SOURCE_OS_IMAGE);
  assert.equal(savedIdentity.opensandbox.targetImage, TARGET_OS_IMAGE);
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
  assert.ok(events.includes('os-backup'));
  assert.ok(events.includes('os-verify-tar'));

  // 5. configurePreparing writes OPENSANDBOX_SERVER_IMAGE and rewrites config.toml [egress].image atomically.
  await io.configurePreparing(state);
  assert.match(await readFile(envPath, 'utf8'), new RegExp(`^${OPENSANDBOX_ENV_KEY}=${TARGET_OS_IMAGE}$`, 'm'));
  assert.equal(parseOpenSandboxEgressImageFromToml(await readFile(configPath, 'utf8')), TARGET_EGRESS_IMAGE);
  state.receipts.configurePreparing = {configured: true};

  // 6. startPreparing starts and verifies OpenSandbox on 1.3.1 + TARGET_EGRESS_IMAGE BEFORE app services.
  await io.startPreparing(state);
  state.receipts.startPreparing = {started: true};
  assert.ok(events.indexOf('up:opensandbox') < events.indexOf('up:scheduler'));
  assert.equal(containers.opensandbox.image, TARGET_OS_IMAGE);
  assert.equal(containers.opensandbox.liveEgressImage, TARGET_EGRESS_IMAGE);
  assert.equal(osVolumeState.payload.toString(), 'sqlite-1.3.1-migrated-bytes');

  // 7. verifyPreparing verifies OpenSandbox image, management-health.py, and live egress config.
  await io.verifyPreparing(state);
  assert.ok(events.includes(`os-health:${TARGET_OS_IMAGE}`));
  assert.ok(events.includes(`os-egress:${TARGET_EGRESS_IMAGE}`));

  // 8. Rollback stops 1.3.1, restores 1.3.0 opensandbox-data & config.toml backups, pins .env back to 1.3.0, and recreates stopped container.
  const rollbackReceipt = await io.rollbackPreparing(state);
  assert.equal(rollbackReceipt.source_selected, true);
  assert.equal(containers.opensandbox.running, false);
  assert.equal(containers.opensandbox.image, SOURCE_OS_IMAGE);
  assert.equal(osVolumeState.payload.toString(), 'sqlite-1.3.0-bytes');
  assert.equal(await readFile(configPath, 'utf8'), initialConfig);
  assert.match(await readFile(envPath, 'utf8'), new RegExp(`^${OPENSANDBOX_ENV_KEY}=${SOURCE_OS_IMAGE}$`, 'm'));

  // 9. resumeRollback starts opensandbox on 1.3.0 + SOURCE_EGRESS_IMAGE, verifies health, activates source, and does NOT restore/recreate again on forward repair.
  state.status = 'rolled_back';
  const restoresBeforeResume = events.filter(event => event === 'os-restore').length;
  const resumed = await io.resumeRollback(state);
  assert.equal(resumed.status, 'rollback_resumed');
  assert.equal(containers.opensandbox.running, true);
  assert.equal(containers.opensandbox.image, SOURCE_OS_IMAGE);
  assert.equal(containers.opensandbox.liveEgressImage, SOURCE_EGRESS_IMAGE);
  assert.ok(events.includes(`os-health:${SOURCE_OS_IMAGE}`));
  assert.ok(events.includes(`os-egress:${SOURCE_EGRESS_IMAGE}`));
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
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE));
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
        if (rest.includes('opensandbox') && rest.includes(EGRESS_CONFIG_CHECK_PY)) {events.push('os-egress'); return liveConfigPayload(sampleConfigToml(TARGET_EGRESS_IMAGE));}
        if (rest.includes('scheduler')) return Buffer.from(JSON.stringify({ok: true, ready: false, maintenance: true, maintenance_ready: true, upgrade_generation: GENERATION, version: '0.8.9'}));
        if (rest.includes('web')) return Buffer.from('');
      }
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
    source_egress_image: TARGET_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: false,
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
  const initialConfig = sampleConfigToml(SOURCE_EGRESS_IMAGE);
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
  const cachedImages = new Set();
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
    source_egress_image: SOURCE_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: true,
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

test('backupOpenSandboxConfig, captureLiveOpenSandboxConfig, verifyOpenSandboxConfigBackup, applyOpenSandboxEgressConfig, restoreOpenSandboxConfig, and ensureOpenSandboxEgressImagePulled enforce byte-exact integrity and refuse synthetic backups', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'os-egress-cfg-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const recovery = join(dir, 'recovery');
  const configPath = join(dir, 'config.toml');
  const original = sampleConfigToml(SOURCE_EGRESS_IMAGE, {disableIpv6: true});
  const originalSha = createHash('sha256').update(original).digest('hex');
  await writeFile(configPath, original);
  const configMount = {type: 'bind', source: configPath, destination: '/etc/opensandbox/config.toml'};

  const receipt = await backupOpenSandboxConfig({
    configMount, recovery, generation: GENERATION, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, durablePrivateWrite,
  });
  assert.equal(receipt.file, opensandboxConfigBackupFilename(GENERATION));
  await verifyOpenSandboxConfigBackup({recovery, generation: GENERATION, backup: receipt, expectedEgressImage: SOURCE_EGRESS_IMAGE});

  // git pull updated ONLY [egress].image on disk while live container still held original bytes:
  // captureLiveOpenSandboxConfig captures exact container bytes before stop, and backup uses exact captured bytes (never synthetic).
  const applied = await applyOpenSandboxEgressConfig({configMount, targetEgressImage: TARGET_EGRESS_IMAGE});
  assert.equal(applied.updated, true);
  assert.equal(parseOpenSandboxEgressImageFromToml(await readFile(configPath, 'utf8')), TARGET_EGRESS_IMAGE);

  const gen2 = '22222222-2222-4222-8222-222222222222';
  // Without captured live bytes, backup MUST fail closed (never synthesize from modified host file).
  await assert.rejects(() => backupOpenSandboxConfig({
    configMount, recovery, generation: gen2, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  }), /exact live container bytes are unavailable/);

  const liveDc = args => {
    if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
    if (args[0] === 'exec' && args.includes(EGRESS_CONFIG_CHECK_PY)) return liveConfigPayload(original);
    throw new Error(`unexpected dc: ${args.join(' ')}`);
  };
  const liveRun = () => inspectPayload({image: SOURCE_OS_IMAGE, running: true, configPath});
  const captured = await captureLiveOpenSandboxConfig({
    dc: liveDc, run: liveRun, configMount, recovery, generation: gen2,
    expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  });
  assert.equal(captured.source, 'live_container');
  assert.equal(captured.sha256, originalSha);
  assert.equal(await readFile(join(recovery, opensandboxLiveConfigCaptureFilename(gen2)), 'utf8'), original);

  const capturedBackup = await backupOpenSandboxConfig({
    configMount, recovery, generation: gen2, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  });
  assert.equal(await readFile(join(recovery, capturedBackup.file), 'utf8'), original);

  // Acceptance case (P1 #1): modify BOTH [egress].image AND an unrelated setting (disable_ipv6=false):
  // 1) captureLiveOpenSandboxConfig & backupOpenSandboxConfig MUST fail closed and refuse synthetic backup;
  // 2) rollback from verified pre-upgrade backup MUST restore exact original bytes (both image and disable_ipv6=true).
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE, {disableIpv6: false}));
  await assert.rejects(() => captureLiveOpenSandboxConfig({
    dc: liveDc, run: liveRun, configMount, recovery, generation: '33333333-3333-4333-8333-333333333333',
    expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  }), /differs from running container beyond \[egress\]\.image/);
  await assert.rejects(() => backupOpenSandboxConfig({
    configMount, recovery, generation: gen2, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  }), /refusing synthetic rollback backup/);

  await restoreOpenSandboxConfig({configMount, recovery, generation: GENERATION, backup: receipt, expectedEgressImage: SOURCE_EGRESS_IMAGE});
  assert.deepEqual(await readFile(configPath), Buffer.from(original, 'utf8'));

  // parseLiveOpenSandboxConfigOutput rejects tampered sha256 and unsupported image.
  assert.throws(() => parseLiveOpenSandboxConfigOutput(JSON.stringify({
    image: SOURCE_EGRESS_IMAGE, sha256: '0'.repeat(64), bytes_base64: Buffer.from(original).toString('base64'),
  })), /integrity check failed/);

  // Tampered backup must fail sha256 verification.
  await writeFile(join(recovery, receipt.file), sampleConfigToml(TARGET_EGRESS_IMAGE));
  await assert.rejects(() => restoreOpenSandboxConfig({
    configMount, recovery, generation: GENERATION, backup: receipt, expectedEgressImage: SOURCE_EGRESS_IMAGE,
  }), /sha256 mismatch/);

  // ensureOpenSandboxEgressImagePulled skips pull when cached, pulls when missing, and rejects custom mirror.
  let cached = false;
  const pullCalls = [];
  const run = (args, _input, _env, allowed) => {
    pullCalls.push(args[0]);
    if (args[0] === 'image') return allowed?.length > 1 ? {stdout: Buffer.from(''), status: cached ? 0 : 1} : Buffer.from('');
    if (args[0] === 'pull') {cached = true; return Buffer.from('');}
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  assert.deepEqual(ensureOpenSandboxEgressImagePulled({run, commandEnv: {}, targetEgressImage: TARGET_EGRESS_IMAGE}), {pulled: true, image: TARGET_EGRESS_IMAGE});
  assert.deepEqual(ensureOpenSandboxEgressImagePulled({run, commandEnv: {}, targetEgressImage: TARGET_EGRESS_IMAGE}), {pulled: false, image: TARGET_EGRESS_IMAGE});
  assert.throws(() => ensureOpenSandboxEgressImagePulled({run, commandEnv: {}, targetEgressImage: 'mirror.example/egress:latest'}), /unsupported OpenSandbox egress/);
});

test('ACTIVE_SANDBOX_CHECK_PY paginates real HTTP responses, ignores terminal states, fails closed on active/unknown/redirect, and never leaks key', async t => {
  const pyCheck = spawnSync('python3', ['--version'], {encoding: 'utf8'});
  if (pyCheck.status !== 0) {
    t.skip('python3 unavailable');
    return;
  }
  const secretKey = 'super-secret-opensandbox-key-must-not-leak';
  let mode = 'terminal_paginated';
  const server = createServer((req, res) => {
    if (req.headers['open-sandbox-api-key'] !== secretKey) {
      res.writeHead(403, {'content-type': 'text/plain'});
      res.end(`forbidden ${secretKey}`);
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const page = Number(url.searchParams.get('page') ?? '1');
    if (mode === 'redirect') {
      res.writeHead(302, {location: 'http://127.0.0.1/'});
      res.end();
      return;
    }
    if (mode === 'terminal_paginated') {
      const payload = page === 1
        ? {items: [{id: 's1', status: {state: 'Terminated'}}], pagination: {page: 1, pageSize: 100, hasNextPage: true}}
        : {items: [{id: 's2', status: {state: 'Failed'}}], pagination: {page: 2, pageSize: 100, hasNextPage: false}};
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(payload));
      return;
    }
    if (mode === 'active_and_unknown') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        items: [
          {id: 's1', status: {state: 'Terminated'}},
          {id: 's2', status: {state: 'Running'}},
          {id: 's3', status: {state: 'FutureUnknownState'}},
        ],
        pagination: {page: 1, pageSize: 100, hasNextPage: false},
      }));
      return;
    }
    res.writeHead(500);
    res.end('internal error');
  });
  await new Promise(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const {port} = server.address();

  const runPy = envOverrides => new Promise(resolveRun => {
    execFile('python3', ['-c', ACTIVE_SANDBOX_CHECK_PY], {
      env: {PATH: process.env.PATH, OPENSANDBOX_PROBE_PORT: String(port), OPENSANDBOX_SERVER_API_KEY: secretKey, ...envOverrides},
      encoding: 'utf8',
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      resolveRun({status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr});
    });
  });

  const okRes = await runPy({});
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  assert.deepEqual(JSON.parse(okRes.stdout.trim()), {ok: true, active: 0});

  mode = 'active_and_unknown';
  const activeRes = await runPy({});
  assert.equal(activeRes.status, 0, activeRes.stderr || activeRes.stdout);
  assert.deepEqual(JSON.parse(activeRes.stdout.trim()), {ok: true, active: 2});

  mode = 'redirect';
  const redirectRes = await runPy({});
  assert.equal(redirectRes.status, 1);
  assert.equal(redirectRes.stdout.trim(), 'OPENSANDBOX_ACTIVE_CHECK_UNAVAILABLE');
  assert.equal(redirectRes.stdout.includes(secretKey), false);
  assert.equal(redirectRes.stderr.includes(secretKey), false);

  const missingKeyRes = await runPy({OPENSANDBOX_SERVER_API_KEY: ''});
  assert.equal(missingKeyRes.status, 1);
  assert.equal(missingKeyRes.stdout.trim(), 'OPENSANDBOX_MANAGEMENT_KEY_MISSING');

  mode = 'terminal_paginated';
  const badAuthRes = await runPy({OPENSANDBOX_SERVER_API_KEY: 'wrong-key'});
  assert.equal(badAuthRes.status, 1);
  assert.equal(badAuthRes.stdout.trim(), 'OPENSANDBOX_ACTIVE_CHECK_UNAVAILABLE');
  assert.equal(badAuthRes.stdout.includes(secretKey), false);
});

test('STAGED_RESTORE_PY verifies real SQLite integrity in staging, preserves original volume on mid-write/corrupt failures, and swaps cleanly on success', async t => {
  const pyCheck = spawnSync('python3', ['--version'], {encoding: 'utf8'});
  if (pyCheck.status !== 0) {
    t.skip('python3 unavailable');
    return;
  }
  const workDir = await mkdtemp(join(tmpdir(), 'os-staged-restore-'));
  t.after(() => rm(workDir, {recursive: true, force: true}));
  const liveDir = join(workDir, 'live');
  const seedDir = join(workDir, 'seed');
  const {chmod, mkdir, readdir} = await import('node:fs/promises');
  await mkdir(liveDir, {recursive: true});
  await mkdir(seedDir, {recursive: true});

  // Build a real 1.3.0 SQLite DB and pack it into a real tar.gz, plus corrupt/truncated/symlink archives.
  const prep = spawnSync('python3', ['-c', `
import gzip, io, os, sqlite3, sys, tarfile
seed, live, work = sys.argv[1], sys.argv[2], sys.argv[3]

def make_db(path, label):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE state (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
    conn.execute("INSERT INTO state VALUES ('ver', ?)", (label,))
    conn.commit()
    conn.close()

make_db(os.path.join(seed, "opensandbox.db"), "1.3.0")
with open(os.path.join(seed, "meta.txt"), "w") as f:
    f.write("from-1.3.0")

make_db(os.path.join(live, "opensandbox.db"), "1.3.1-migrated")
with open(os.path.join(live, "extra-1.3.1.txt"), "w") as f:
    f.write("only-in-1.3.1")

with tarfile.open(os.path.join(work, "valid.tar.gz"), "w:gz") as tar:
    tar.add(seed, arcname=".")

# Corrupt gzip/tar truncated mid-stream (simulates mid-extract failure).
valid_bytes = open(os.path.join(work, "valid.tar.gz"), "rb").read()
with open(os.path.join(work, "truncated.tar.gz"), "wb") as f:
    f.write(valid_bytes[:max(16, len(valid_bytes) // 2)])

# Valid tar.gz containing a corrupt SQLite DB (valid header + garbage pages).
corrupt_db = os.path.join(work, "corrupt.db")
with open(corrupt_db, "wb") as f:
    f.write(b"SQLite format 3\\x00" + b"\\xff" * 4096)
with tarfile.open(os.path.join(work, "corrupt-sqlite.tar.gz"), "w:gz") as tar:
    tar.add(corrupt_db, arcname="./opensandbox.db")

# Valid tar.gz containing a symlink member (must be rejected before swap).
with tarfile.open(os.path.join(work, "symlink.tar.gz"), "w:gz") as tar:
    info = tarfile.TarInfo("./evil-link")
    info.type = tarfile.SYMTYPE
    info.linkname = "/etc/passwd"
    tar.addfile(info)
`, seedDir, liveDir, workDir], {encoding: 'utf8'});
  assert.equal(prep.status, 0, prep.stderr);

  const liveHashBefore = createHash('sha256').update(await readFile(join(liveDir, 'opensandbox.db'))).digest('hex');
  const runStageRestore = (tarPath, dir = liveDir) => spawnSync('python3', ['-c', STAGED_RESTORE_PY], {
    input: readFileSync(tarPath),
    env: {PATH: process.env.PATH, OPENSANDBOX_RESTORE_DIR: dir},
    encoding: 'utf8',
    timeout: 15_000,
  });

  // 1. Mid-extraction truncated stream fails and leaves live volume byte-for-byte unchanged with zero staging dirs left.
  const truncRes = runStageRestore(join(workDir, 'truncated.tar.gz'));
  assert.equal(truncRes.status, 1);
  assert.equal(truncRes.stdout.trim(), 'OPENSANDBOX_RESTORE_STAGE_FAILED');
  assert.equal(createHash('sha256').update(await readFile(join(liveDir, 'opensandbox.db'))).digest('hex'), liveHashBefore);
  assert.equal(await readFile(join(liveDir, 'extra-1.3.1.txt'), 'utf8'), 'only-in-1.3.1');
  assert.deepEqual((await readdir(liveDir)).filter(name => name.startsWith('.deepsonar-restore-')), []);

  // 2. Corrupt SQLite DB inside valid tar.gz fails PRAGMA integrity_check BEFORE cutover and leaves live volume unchanged.
  const corruptRes = runStageRestore(join(workDir, 'corrupt-sqlite.tar.gz'));
  assert.equal(corruptRes.status, 1);
  assert.equal(corruptRes.stdout.trim(), 'OPENSANDBOX_RESTORE_SQLITE_INVALID');
  assert.equal(createHash('sha256').update(await readFile(join(liveDir, 'opensandbox.db'))).digest('hex'), liveHashBefore);
  assert.equal(await readFile(join(liveDir, 'extra-1.3.1.txt'), 'utf8'), 'only-in-1.3.1');
  assert.deepEqual((await readdir(liveDir)).filter(name => name.startsWith('.deepsonar-restore-')), []);

  // 3. Symlink member in archive is rejected before cutover and leaves live volume unchanged.
  const symRes = runStageRestore(join(workDir, 'symlink.tar.gz'));
  assert.equal(symRes.status, 1);
  assert.equal(symRes.stdout.trim(), 'OPENSANDBOX_RESTORE_STAGE_FAILED');
  assert.equal(createHash('sha256').update(await readFile(join(liveDir, 'opensandbox.db'))).digest('hex'), liveHashBefore);

  // 4. Read-only target volume fails permission check in staging without modifying live files.
  if (process.getuid?.() !== 0) {
    await chmod(liveDir, 0o500);
    try {
      const roRes = runStageRestore(join(workDir, 'valid.tar.gz'));
      assert.equal(roRes.status, 1);
      assert.equal(roRes.stdout.trim(), 'OPENSANDBOX_RESTORE_STAGE_FAILED');
    } finally {
      await chmod(liveDir, 0o700);
    }
    assert.equal(createHash('sha256').update(await readFile(join(liveDir, 'opensandbox.db'))).digest('hex'), liveHashBefore);
  }

  // 5. Leftover .deepsonar-restore-prev-* from interrupted swap fails closed.
  const prevMarker = join(liveDir, '.deepsonar-restore-prev-deadbeef');
  await mkdir(prevMarker);
  const prevRes = runStageRestore(join(workDir, 'valid.tar.gz'));
  assert.equal(prevRes.status, 1);
  assert.equal(prevRes.stdout.trim(), 'OPENSANDBOX_PRIOR_RESTORE_INCOMPLETE');
  await rm(prevMarker, {recursive: true, force: true});

  // 6. Valid restore succeeds, swaps atomically, removes 1.3.1-only files, and cleans all temp dirs.
  const okRes = runStageRestore(join(workDir, 'valid.tar.gz'));
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  assert.deepEqual(JSON.parse(okRes.stdout.trim()), {restored: true, sqlite_verified: 1});
  assert.equal(await readFile(join(liveDir, 'meta.txt'), 'utf8'), 'from-1.3.0');
  const entriesAfter = await readdir(liveDir);
  assert.equal(entriesAfter.includes('extra-1.3.1.txt'), false);
  assert.deepEqual(entriesAfter.filter(name => name.startsWith('.deepsonar-restore-')), []);
  const checkVal = spawnSync('python3', ['-c', 'import sqlite3, sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("SELECT v FROM state WHERE k=\'ver\'").fetchone()[0])', join(liveDir, 'opensandbox.db')], {encoding: 'utf8'});
  assert.equal(checkVal.status, 0, checkVal.stderr);
  assert.equal(checkVal.stdout.trim(), '1.3.0');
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

test('STAGED_RESTORE_PY preserves prev_dir and original bytes when both swap and reverse-move fail, and blocks subsequent attempts', async t => {
  const pyCheck = spawnSync('python3', ['--version'], {encoding: 'utf8'});
  if (pyCheck.status !== 0) {
    t.skip('python3 unavailable');
    return;
  }
  const {mkdir, readdir} = await import('node:fs/promises');
  const workDir = await mkdtemp(join(tmpdir(), 'os-swap-fail-'));
  t.after(() => rm(workDir, {recursive: true, force: true}));
  const seedDir = join(workDir, 'seed');
  const liveCleanRollback = join(workDir, 'live-clean-rollback');
  const liveIncompleteRollback = join(workDir, 'live-incomplete-rollback');
  await mkdir(seedDir, {recursive: true});
  await mkdir(liveCleanRollback, {recursive: true});
  await mkdir(liveIncompleteRollback, {recursive: true});

  const prep = spawnSync('python3', ['-c', `
import os, sqlite3, sys, tarfile
seed, live1, live2, work = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

def make_db(path, label):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE state (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
    conn.execute("INSERT INTO state VALUES ('ver', ?)", (label,))
    conn.commit()
    conn.close()

make_db(os.path.join(seed, "opensandbox.db"), "1.3.0")
with open(os.path.join(seed, "b-second.txt"), "w") as f:
    f.write("second-1.3.0")

for live in (live1, live2):
    make_db(os.path.join(live, "opensandbox.db"), "1.3.1-original")
    with open(os.path.join(live, "extra-1.3.1.txt"), "w") as f:
        f.write("original-extra-bytes")

with tarfile.open(os.path.join(work, "valid.tar.gz"), "w:gz") as tar:
    tar.add(seed, arcname=".")
`, seedDir, liveCleanRollback, liveIncompleteRollback, workDir], {encoding: 'utf8'});
  assert.equal(prep.status, 0, prep.stderr);

  const origDbBytes = await readFile(join(liveCleanRollback, 'opensandbox.db'));
  const origExtraBytes = await readFile(join(liveCleanRollback, 'extra-1.3.1.txt'));
  const tarBytes = readFileSync(join(workDir, 'valid.tar.gz'));

  // Harness injects OSError during stage->live swap without adding any test hook to STAGED_RESTORE_PY.
  const runWithFault = (dir, failReverseMove) => spawnSync('python3', ['-c', `
import os, sys
real_replace = os.replace
stage_moves = 0
reverse_failed = False
fail_reverse = sys.argv[1] == "1"
def faulty_replace(src, dst):
    global stage_moves, reverse_failed
    if ".deepsonar-restore-stage-" in src:
        stage_moves += 1
        if stage_moves == 2:
            raise OSError("injected swap failure on 2nd entry")
    if fail_reverse and ".deepsonar-restore-prev-" in src and not reverse_failed:
        reverse_failed = True
        raise OSError("injected reverse-move failure")
    return real_replace(src, dst)
os.replace = faulty_replace
exec(compile(sys.argv[2], "STAGED_RESTORE_PY", "exec"), {"__name__": "__main__"})
`, failReverseMove ? '1' : '0', STAGED_RESTORE_PY], {
    input: tarBytes,
    env: {PATH: process.env.PATH, OPENSANDBOX_RESTORE_DIR: dir},
    encoding: 'utf8',
    timeout: 15_000,
  });

  // Case A: Swap fails on 2nd entry, reverse-move succeeds -> clean revert, prev_dir removed via rmdir, original bytes intact.
  const cleanRes = runWithFault(liveCleanRollback, false);
  assert.equal(cleanRes.status, 1);
  assert.equal(cleanRes.stdout.trim(), 'OPENSANDBOX_RESTORE_SWAP_FAILED');
  assert.deepEqual(await readFile(join(liveCleanRollback, 'opensandbox.db')), origDbBytes);
  assert.deepEqual(await readFile(join(liveCleanRollback, 'extra-1.3.1.txt')), origExtraBytes);
  assert.deepEqual((await readdir(liveCleanRollback)).filter(name => name.startsWith('.deepsonar-restore-')), []);

  // Case B: Both swap AND reverse-move fail -> prev_dir MUST be preserved with the unmoved original bytes intact,
  // and subsequent restore attempts MUST fail closed with OPENSANDBOX_PRIOR_RESTORE_INCOMPLETE.
  const incRes = runWithFault(liveIncompleteRollback, true);
  assert.equal(incRes.status, 1);
  assert.equal(incRes.stdout.trim(), 'OPENSANDBOX_RESTORE_SWAP_INCOMPLETE');
  const entries = await readdir(liveIncompleteRollback);
  const prevDirs = entries.filter(name => name.startsWith('.deepsonar-restore-prev-'));
  assert.equal(prevDirs.length, 1, 'incomplete reverse-move must preserve .deepsonar-restore-prev-* marker');
  assert.deepEqual(entries.filter(name => name.startsWith('.deepsonar-restore-stage-')), []);

  const prevDirPath = join(liveIncompleteRollback, prevDirs[0]);
  const prevFiles = await readdir(prevDirPath);
  assert.equal(prevFiles.length >= 1, true, 'unmoved original file must remain recoverable inside prev_dir');

  // Verify EVERY original file is recoverable byte-for-byte across live directory + prev_dir (zero bytes lost).
  const readRecovered = async filename => {
    if (prevFiles.includes(filename)) return readFile(join(prevDirPath, filename));
    return readFile(join(liveIncompleteRollback, filename));
  };
  assert.deepEqual(await readRecovered('opensandbox.db'), origDbBytes);
  assert.deepEqual(await readRecovered('extra-1.3.1.txt'), origExtraBytes);

  // Subsequent restore attempt sees preserved prev_dir marker and refuses to proceed.
  const retryRes = spawnSync('python3', ['-c', STAGED_RESTORE_PY], {
    input: tarBytes,
    env: {PATH: process.env.PATH, OPENSANDBOX_RESTORE_DIR: liveIncompleteRollback},
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(retryRes.status, 1);
  assert.equal(retryRes.stdout.trim(), 'OPENSANDBOX_PRIOR_RESTORE_INCOMPLETE');
  assert.deepEqual(await readRecovered('opensandbox.db'), origDbBytes);
  assert.deepEqual(await readRecovered('extra-1.3.1.txt'), origExtraBytes);
});

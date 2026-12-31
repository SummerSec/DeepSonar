import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile, spawnSync} from 'node:child_process';
import {readFileSync, unlinkSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import {Readable, Writable} from 'node:stream';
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
  applyOpenSandboxConfig,
  assertNoActiveOpenSandboxSandboxes,
  backupOpenSandboxConfig,
  backupOpenSandboxData,
  captureLiveOpenSandboxConfig,
  ensureOpenSandboxEgressImagePulled,
  ensureOpenSandboxExecdImagePulled,
  ensureOpenSandboxImagePulled,
  isManagedLocalOpenSandbox,
  opensandboxBackupFilename,
  opensandboxConfigBackupFilename,
  opensandboxLiveConfigCaptureFilename,
  parseLiveOpenSandboxConfigOutput,
  parseOpenSandboxEgressImageFromToml,
  parseOpenSandboxExecdImageFromToml,
  parseOpenSandboxEnvOverride,
  planLocalOpenSandbox,
  recreateStoppedOpenSandbox,
  restoreOpenSandboxConfig,
  restoreOpenSandboxData,
  rewriteOpenSandboxConfigImagesInToml,
  rewriteOpenSandboxEgressImageInToml,
  rewriteOpenSandboxExecdImageInToml,
  startAndVerifyOpenSandbox,
  stopOpenSandbox,
  verifyOpenSandboxBackup,
  verifyOpenSandboxConfigBackup,
  verifyOpenSandboxContainer,
} from './platform-upgrade-opensandbox.mjs';
import {durablePrivateWrite} from './platform-upgrade-maintenance-transport.mjs';

const GENERATION = '11111111-1111-4111-8111-111111111111';
const SOURCE_OS_IMAGE = `docker.io/opensandbox/server@sha256:${'1'.repeat(64)}`;
const TARGET_OS_IMAGE = `docker.io/opensandbox/server@sha256:${'2'.repeat(64)}`;
const SOURCE_EXECD_IMAGE = `docker.io/opensandbox/execd@sha256:${'7'.repeat(64)}`;
const TARGET_EXECD_IMAGE = `docker.io/opensandbox/execd@sha256:${'8'.repeat(64)}`;
const SOURCE_EGRESS_IMAGE = `ghcr.io/summersec/deepsonar-egress@sha256:${'3'.repeat(64)}`;
const TARGET_EGRESS_IMAGE = `ghcr.io/summersec/deepsonar-egress@sha256:${'4'.repeat(64)}`;
const TARGET_SCHEDULER_IMAGE = `ghcr.io/summersec/deepsonar-scheduler@sha256:${'b'.repeat(64)}`;
const OS_CONTAINER_ID = '9'.repeat(64);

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

test('TOML execd and egress image parsers and rewriters preserve comments and CRLF while rejecting malformed or custom images', () => {
  const crlfToml = `[server]\r\nport = 8080\r\n\r\n[runtime]\r\ntype = "docker"\r\nexecd_image = "${SOURCE_EXECD_IMAGE}"  # keep execd comment\r\n\r\n[egress]\r\nimage = "${SOURCE_EGRESS_IMAGE}"  # keep comment\r\ndisable_ipv6 = true\r\n`;
  assert.equal(parseOpenSandboxExecdImageFromToml(crlfToml), SOURCE_EXECD_IMAGE);
  assert.equal(parseOpenSandboxEgressImageFromToml(crlfToml), SOURCE_EGRESS_IMAGE);
  const rewritten = rewriteOpenSandboxConfigImagesInToml(crlfToml, {
    execdImage: TARGET_EXECD_IMAGE,
    egressImage: TARGET_EGRESS_IMAGE,
  });
  assert.equal(parseOpenSandboxExecdImageFromToml(rewritten), TARGET_EXECD_IMAGE);
  assert.equal(parseOpenSandboxEgressImageFromToml(rewritten), TARGET_EGRESS_IMAGE);
  assert.ok(rewritten.includes('\r\n'));
  assert.ok(rewritten.includes('# keep execd comment'));
  assert.ok(rewritten.includes('# keep comment'));
  assert.ok(rewritten.includes('disable_ipv6 = true'));
  assert.equal(parseOpenSandboxExecdImageFromToml(rewriteOpenSandboxExecdImageInToml(crlfToml, TARGET_EXECD_IMAGE)), TARGET_EXECD_IMAGE);
  assert.equal(parseOpenSandboxEgressImageFromToml(rewriteOpenSandboxEgressImageInToml(crlfToml, TARGET_EGRESS_IMAGE)), TARGET_EGRESS_IMAGE);
  assert.throws(() => rewriteOpenSandboxExecdImageInToml(crlfToml, 'mirror.example/opensandbox/execd@sha256:' + '8'.repeat(64)), /unsupported OpenSandbox execd image/);
  assert.throws(() => rewriteOpenSandboxEgressImageInToml(crlfToml, 'mirror.example/deepsonar-egress@sha256:' + '4'.repeat(64)), /unsupported OpenSandbox egress image/);
  assert.throws(() => parseOpenSandboxExecdImageFromToml('[server]\nport = 8080\n'), /missing unique/);
  assert.throws(() => parseOpenSandboxExecdImageFromToml(`[runtime]\nexecd_image = "${SOURCE_EXECD_IMAGE}"\nexecd_image = "${TARGET_EXECD_IMAGE}"\n`), /malformed or duplicated/);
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
  assert.equal(plan.execdChanged, true);
  assert.equal(plan.egressChanged, true);
  assert.equal(plan.configChanged, true);
  assert.equal(plan.changed, true);
  assert.equal(plan.sourceImage, SOURCE_OS_IMAGE);
  assert.equal(plan.targetImage, TARGET_OS_IMAGE);
  assert.equal(plan.sourceExecdImage, SOURCE_EXECD_IMAGE);
  assert.equal(plan.targetExecdImage, TARGET_EXECD_IMAGE);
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
    source_execd_image: SOURCE_EXECD_IMAGE,
    target_execd_image: TARGET_EXECD_IMAGE,
    execd_changed: true,
    source_egress_image: SOURCE_EGRESS_IMAGE,
    target_egress_image: TARGET_EGRESS_IMAGE,
    egress_changed: true,
    config_changed: true,
    changed: true,
  });

  // git pull updated BOTH [runtime].execd_image and [egress].image to target digests while running container still holds sourceConfigText.
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE}));
  const gitPullPlan = planLocalOpenSandbox({
    dc, run, commandEnv: {},
    composeConfig: rendered({}),
    rendered,
    targetValues: {DEEPSONAR_SCHEDULER_IMAGE: TARGET_SCHEDULER_IMAGE},
    targetSchedulerImage: TARGET_SCHEDULER_IMAGE,
    envContents: 'DEEPSONAR_VERSION=0.8.7\n',
  });
  assert.deepEqual(gitPullPlan.blocking_errors, []);
  assert.equal(gitPullPlan.execdChanged, true);
  assert.equal(gitPullPlan.egressChanged, true);
  assert.equal(gitPullPlan.sourceExecdImage, SOURCE_EXECD_IMAGE);
  assert.equal(gitPullPlan.sourceEgressImage, SOURCE_EGRESS_IMAGE);
  assert.equal(gitPullPlan.sourceConfigSha256, createHash('sha256').update(sourceConfigText).digest('hex'));

  // Host config.toml changed managed digests AND an unrelated setting (disable_ipv6) -> MUST fail closed, never synthesize backup.
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE, disableIpv6: false}));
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

  // Custom egress or execd mirror and symlinked config.toml must fail closed.
  const customPath = join(dir, 'custom.toml');
  await writeFile(customPath, sampleConfigToml(`mirror.example/deepsonar-egress@sha256:${'3'.repeat(64)}`, {
    execdImage: `mirror.example/opensandbox/execd@sha256:${'7'.repeat(64)}`,
  }));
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
  assert.ok(customPlan.blocking_errors.some(e => e.code === 'OPENSANDBOX_EXECD_IMAGE_UNSUPPORTED'));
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

test('OpenSandbox 备份、校验和恢复按先发生的错误失败，校验与恢复都必须收完文件', async t => {
  const recovery = await mkdtemp(join(tmpdir(), 'os-stream-'));
  t.after(() => rm(recovery, {recursive: true, force: true}));
  const file = opensandboxBackupFilename(GENERATION);
  const filePath = join(recovery, file);
  const archive = gzipSync('归档数据');
  const options = {
    dc: () => Buffer.from(OS_CONTAINER_ID), run: () => inspectPayload({running: false}),
    schedulerImage: TARGET_SCHEDULER_IMAGE, restoreImage: SOURCE_OS_IMAGE, recovery, generation: GENERATION,
    storageMount: {type: 'volume', name: 'deepsonar_opensandbox-data', destination: '/var/lib/opensandbox'},
    backup: {file, sha256: createHash('sha256').update(archive).digest('hex')},
  };
  const spawnFor = (stage, failure) => (_binary, args) => {
    const child = new EventEmitter();
    const action = args.includes('-czf') ? '备份' : args.includes('-tzf') ? '校验' : '恢复';
    const fault = action === stage ? failure : null;
    const close = () => {
      if (fault === 'ETIMEDOUT') child.emit('error', Object.assign(new Error(), {code: fault}));
      child.emit('close', fault === '进程失败' ? 8 : 0, null);
    };
    child.kill = signal => child.emit('close', null, signal);
    if (action === '备份') {
      child.stdout = Readable.from([archive]);
      child.stdout.once('end', close);
      return child;
    }
    if (fault === 'ENOENT') unlinkSync(filePath);
    const output = action === '校验' ? './opensandbox.db\n' : '{"restored":true,"sqlite_verified":1}';
    child.stdout = Readable.from([Buffer.from(output)]);
    child.stdin = new Writable({write(_chunk, _encoding, callback) {
      if (fault === 'EPIPE' || fault === '进程失败') callback(Object.assign(new Error('EPIPE'), {code: 'EPIPE'}));
      else callback();
      setImmediate(close);
    }});
    return child;
  };
  await assert.rejects(backupOpenSandboxData({...options, spawn: spawnFor('备份', 'ETIMEDOUT')}), /exit 0, error ETIMEDOUT/);
  await assert.rejects(readFile(filePath), {code: 'ENOENT'});
  const backup = await backupOpenSandboxData({...options, spawn: spawnFor()});
  assert.equal(backup.sha256, options.backup.sha256);
  assert.equal((await restoreOpenSandboxData({...options, spawn: spawnFor()})).restored, true);
  for (const [stage, operation] of [['校验', verifyOpenSandboxBackup], ['恢复', restoreOpenSandboxData]]) {
    for (const [fault, expected] of [['ETIMEDOUT', /exit 0, error ETIMEDOUT/], ['EPIPE', {code: 'EPIPE'}],
      ['进程失败', /docker run exit 8/], ['ENOENT', {code: 'ENOENT'}]]) {
      await t.test(stage + '遇到' + fault, async () => {
        await writeFile(filePath, archive);
        await assert.rejects(operation({...options, spawn: spawnFor(stage, fault)}), expected);
      });
    }
  }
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

test('backupOpenSandboxConfig, captureLiveOpenSandboxConfig, verifyOpenSandboxConfigBackup, applyOpenSandboxConfig, restoreOpenSandboxConfig, and image pre-pull helpers enforce byte-exact integrity and refuse synthetic backups', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'os-egress-cfg-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const recovery = join(dir, 'recovery');
  const configPath = join(dir, 'config.toml');
  const original = sampleConfigToml(SOURCE_EGRESS_IMAGE, {execdImage: SOURCE_EXECD_IMAGE, disableIpv6: true});
  const originalSha = createHash('sha256').update(original).digest('hex');
  await writeFile(configPath, original);
  const configMount = {type: 'bind', source: configPath, destination: '/etc/opensandbox/config.toml'};

  const receipt = await backupOpenSandboxConfig({
    configMount, recovery, generation: GENERATION,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha, durablePrivateWrite,
  });
  assert.equal(receipt.file, opensandboxConfigBackupFilename(GENERATION));
  assert.equal(receipt.source_execd_image, SOURCE_EXECD_IMAGE);
  await verifyOpenSandboxConfigBackup({
    recovery, generation: GENERATION, backup: receipt, expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE,
  });

  // git pull updated [runtime].execd_image and [egress].image on disk while live container still held original bytes:
  // captureLiveOpenSandboxConfig captures exact container bytes before stop, and backup uses exact captured bytes (never synthetic).
  const applied = await applyOpenSandboxConfig({
    configMount, targetExecdImage: TARGET_EXECD_IMAGE, targetEgressImage: TARGET_EGRESS_IMAGE,
  });
  assert.equal(applied.updated, true);
  assert.equal(parseOpenSandboxExecdImageFromToml(await readFile(configPath, 'utf8')), TARGET_EXECD_IMAGE);
  assert.equal(parseOpenSandboxEgressImageFromToml(await readFile(configPath, 'utf8')), TARGET_EGRESS_IMAGE);

  const gen2 = '22222222-2222-4222-8222-222222222222';
  // Without captured live bytes, backup MUST fail closed (never synthesize from modified host file).
  await assert.rejects(() => backupOpenSandboxConfig({
    configMount, recovery, generation: gen2,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha,
    targetExecdImage: TARGET_EXECD_IMAGE, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  }), /exact live container bytes are unavailable/);

  const liveDc = args => {
    if (args[0] === 'ps') return Buffer.from(OS_CONTAINER_ID);
    if (args[0] === 'exec' && args.includes(EGRESS_CONFIG_CHECK_PY)) return liveConfigPayload(original);
    throw new Error(`unexpected dc: ${args.join(' ')}`);
  };
  const liveRun = () => inspectPayload({image: SOURCE_OS_IMAGE, running: true, configPath});
  const captured = await captureLiveOpenSandboxConfig({
    dc: liveDc, run: liveRun, configMount, recovery, generation: gen2,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha,
    targetExecdImage: TARGET_EXECD_IMAGE, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  });
  assert.equal(captured.source, 'live_container');
  assert.equal(captured.sha256, originalSha);
  assert.equal(await readFile(join(recovery, opensandboxLiveConfigCaptureFilename(gen2)), 'utf8'), original);

  const capturedBackup = await backupOpenSandboxConfig({
    configMount, recovery, generation: gen2,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha,
    targetExecdImage: TARGET_EXECD_IMAGE, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  });
  assert.equal(await readFile(join(recovery, capturedBackup.file), 'utf8'), original);

  // Modify managed digests AND an unrelated setting (disable_ipv6=false): MUST fail closed and refuse synthetic backup.
  await writeFile(configPath, sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE, disableIpv6: false}));
  await assert.rejects(() => captureLiveOpenSandboxConfig({
    dc: liveDc, run: liveRun, configMount, recovery, generation: '33333333-3333-4333-8333-333333333333',
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha,
    targetExecdImage: TARGET_EXECD_IMAGE, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  }), /differs from running container beyond \[runtime\]\.execd_image and \[egress\]\.image/);
  await assert.rejects(() => backupOpenSandboxConfig({
    configMount, recovery, generation: gen2,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE, expectedConfigSha256: originalSha,
    targetExecdImage: TARGET_EXECD_IMAGE, targetEgressImage: TARGET_EGRESS_IMAGE, durablePrivateWrite,
  }), /refusing synthetic rollback backup/);

  await restoreOpenSandboxConfig({
    configMount, recovery, generation: GENERATION, backup: receipt,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE,
  });
  assert.deepEqual(await readFile(configPath), Buffer.from(original, 'utf8'));

  // parseLiveOpenSandboxConfigOutput rejects tampered sha256.
  assert.throws(() => parseLiveOpenSandboxConfigOutput(JSON.stringify({
    sha256: '0'.repeat(64), bytes_base64: Buffer.from(original).toString('base64'),
  })), /integrity check failed/);

  // Tampered backup must fail sha256 verification.
  await writeFile(join(recovery, receipt.file), sampleConfigToml(TARGET_EGRESS_IMAGE, {execdImage: TARGET_EXECD_IMAGE}));
  await assert.rejects(() => restoreOpenSandboxConfig({
    configMount, recovery, generation: GENERATION, backup: receipt,
    expectedExecdImage: SOURCE_EXECD_IMAGE, expectedEgressImage: SOURCE_EGRESS_IMAGE,
  }), /sha256 mismatch/);

  // ensureOpenSandboxExecdImagePulled and ensureOpenSandboxEgressImagePulled skip pull when cached, pull when missing, and reject custom mirrors.
  const cached = new Set();
  const run = (args, _input, _env, allowed) => {
    if (args[0] === 'image') return allowed?.length > 1 ? {stdout: Buffer.from(''), status: cached.has(args[2]) ? 0 : 1} : Buffer.from('');
    if (args[0] === 'pull') {cached.add(args[1]); return Buffer.from('');}
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  assert.deepEqual(ensureOpenSandboxExecdImagePulled({run, commandEnv: {}, targetExecdImage: TARGET_EXECD_IMAGE}), {pulled: true, image: TARGET_EXECD_IMAGE});
  assert.deepEqual(ensureOpenSandboxExecdImagePulled({run, commandEnv: {}, targetExecdImage: TARGET_EXECD_IMAGE}), {pulled: false, image: TARGET_EXECD_IMAGE});
  assert.throws(() => ensureOpenSandboxExecdImagePulled({run, commandEnv: {}, targetExecdImage: 'mirror.example/execd:latest'}), /unsupported OpenSandbox execd/);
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

  // 即使所有 tar 成员完整，缺少 gzip 校验尾也必须在切换数据卷前停止。
  const noTrailer = join(workDir, 'missing-trailer.tar.gz');
  await writeFile(noTrailer, readFileSync(join(workDir, 'valid.tar.gz')).subarray(0, -8));
  const incomplete = runStageRestore(noTrailer);
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.stdout.trim(), 'OPENSANDBOX_RESTORE_STAGE_FAILED');
  assert.equal(createHash('sha256').update(await readFile(join(liveDir, 'opensandbox.db'))).digest('hex'), liveHashBefore);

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

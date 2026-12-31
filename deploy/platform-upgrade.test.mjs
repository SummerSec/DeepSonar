import test from 'node:test';
import assert from 'node:assert/strict';
import { createGzip, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { upgrade, assertDrained, forwardVersion, verifyBackup, verifyBackupFile, streamVerifiedBackupFile } from './platform-upgrade.mjs';
import { hostAdapter, platformValues } from './platform-upgrade-host.mjs';

function fixture(fail) {
  const calls = [];
  let state = null, paused = false;
  const target = { version: '1.1.0', schema_version: 59 };
  const current = { version: '1.0.0', schema: 59 };
  const io = {
    lock: fn => fn(), readState: async () => state,
    writeState: async value => { state = structuredClone(value); calls.push(`state:${value.stage}`); },
    release: async () => target, current: async () => current,
    claims: async () => ({ claims_paused: paused, reason: paused ? 'platform_upgrade' : null, drained: true, in_flight: { total: 0 }, effect_pending_attempts: 0, unknown_effect_attempts: 0 }),
  };
  for (const name of ['pull', 'preflight', 'schemaPlan', 'pause', 'drain', 'backup', 'verifyBackup', 'stop', 'configure', 'start', 'verify', 'resume', 'restore', 'forcePaused']) {
    io[name] = async () => {
      calls.push(name);
      if (name === 'pause' || name === 'forcePaused') paused = true;
      if (name === fail) throw new Error(`interrupted:${name}`);
      if (name === 'resume') paused = false;
      if (name === 'preflight') return {schema: 'deepsonar.platform-upgrade-preflight-result/v1', ok: true, blocking_errors: [], coverage: [], not_checked: []};
      if (name === 'backup') return { file: 'database-1.dump.gz', hash: 'a'.repeat(64) };
    };
  }
  io.recoveryClaims = () => io.claims();
  return { io, calls, target, current, state: () => state, paused: () => paused, setState: value => { state = value; } };
}

test('stable versions only move forward with numeric comparison', () => {
  assert.equal(forwardVersion('1.9.9', '1.10.0'), true);
  for (const target of ['1.0.0', '0.9.9']) assert.equal(forwardVersion('1.0.0', target), false);
  for (const version of ['v1.0.0', '1.0.0-beta.1', '01.0.0', '1.0.0+build']) assert.throws(() => forwardVersion('1.0.0', version));
});

test('check does not pause or write journal; pull and isolated preflight precede pause', async () => {
  const f = fixture();
  await upgrade('check', f.io);
  assert.deepEqual(f.calls, ['pull', 'preflight']);
  await upgrade('apply', f.io);
  assert.equal(f.state().stage, 'complete');
  assert.equal(f.paused(), false);
  for (const first of ['pull', 'preflight']) assert.ok(f.calls.indexOf(first) < f.calls.indexOf('pause'));
  assert.ok(f.calls.indexOf('verifyBackup') < f.calls.indexOf('stop'));
  assert.ok(f.calls.indexOf('verify') < f.calls.indexOf('resume'));
});

test('schema changes stop before pause and require an explicit reviewed plan', async () => {
  const f = fixture(); f.target.schema_version++;
  await assert.rejects(upgrade('apply', f.io), /reviewed plan/);
  assert.ok(f.calls.includes('schemaPlan'));
  assert.equal(f.paused(), false); assert.equal(f.state(), null);
});

for (const point of ['pause', 'drain', 'backup', 'verifyBackup', 'stop', 'configure', 'start', 'verify', 'resume']) {
  test(`interruption at ${point} persists recovery and never resumes claims`, async () => {
    const f = fixture(point);
    await assert.rejects(upgrade('apply', f.io), /interrupted/);
    assert.equal(f.paused(), true);
    assert.notEqual(f.state().stage, 'complete');
    if (point !== 'resume') assert.equal(f.calls.includes('resume'), false);
    await assert.rejects(upgrade('apply', f.io), /unfinished upgrade/);
  });
}

test('failed pull or preflight never pauses the platform', async () => {
  for (const point of ['pull', 'preflight']) {
    const f = fixture(point);
    await assert.rejects(upgrade('apply', f.io));
    assert.equal(f.paused(), false); assert.equal(f.state(), null);
  }
});

test('drained projection alone cannot bypass unresolved effects, missing fields or wrong pause', () => {
  const status = { claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: { total: 0 }, effect_pending_attempts: 0, unknown_effect_attempts: 0 };
  assert.doesNotThrow(() => assertDrained(status));
  for (const patch of [{ effect_pending_attempts: 1 }, { unknown_effect_attempts: 1 }, { in_flight: { total: 1 } }, { claims_paused: false }, { reason: 'maintenance' }, { effect_pending_attempts: undefined }]) {
    assert.throws(() => assertDrained({ ...status, ...patch }), /not safely/);
  }
});

test('backup rejects empty gzip, nonarchive, corrupt compressed data and checksum mismatch', () => {
  const bytes = gzipSync(Buffer.from('PGDMP mock PostgreSQL archive'));
  const verified = verifyBackup(bytes);
  assert.equal(verified.hash.length, 64);
  assert.throws(() => verifyBackup(bytes, '0'.repeat(64)), /checksum/);
  for (const bad of [Buffer.alloc(0), gzipSync(Buffer.alloc(0)), gzipSync(Buffer.from('SQL')), bytes.subarray(0, bytes.length - 1)]) assert.throws(() => verifyBackup(bad));
});

test('streaming backup verification handles >512 MiB uncompressed archives and rejects corruption', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'ds-verify-stream-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  // Generate a 520 MiB uncompressed PGDMP archive (all-zero body compresses to ~520 KiB on disk),
  // which exceeds the legacy 512 MiB gunzipSync cap while verifying quickly in O(1) memory.
  const largePath = join(temp, 'large.dump.gz');
  const zeroChunk = Buffer.alloc(1024 * 1024);
  const chunkCount = 520;
  async function* generateLargeDump() {
    yield Buffer.from('PGDMP');
    for (let i = 0; i < chunkCount; i++) yield zeroChunk;
  }
  await pipeline(Readable.from(generateLargeDump()), createGzip({ level: 1 }), createWriteStream(largePath));
  const expectedLargeHash = createHash('sha256').update(readFileSync(largePath)).digest('hex');
  const largeVerified = await verifyBackupFile(largePath, expectedLargeHash);
  assert.equal(largeVerified.hash, expectedLargeHash);
  assert.equal(largeVerified.uncompressedBytes, chunkCount * zeroChunk.length + 5);
  await assert.rejects(verifyBackupFile(largePath, '0'.repeat(64)), /checksum/);

  // Invalid inputs must all fail closed.
  const validBytes = gzipSync(Buffer.from('PGDMP valid archive payload'));
  const badCases = [
    ['empty.gz', Buffer.alloc(0), /empty backup/],
    ['empty-gzip.gz', gzipSync(Buffer.alloc(0)), /nonempty PostgreSQL custom archive/],
    ['header-only.gz', gzipSync(Buffer.from('PGDMP')), /nonempty PostgreSQL custom archive/],
    ['non-pgdmp.gz', gzipSync(Buffer.from('SQL plain dump')), /nonempty PostgreSQL custom archive/],
    ['truncated.gz', validBytes.subarray(0, validBytes.length - 1), /unexpected end of file|Z_BUF_ERROR/],
    ['trailing-garbage.gz', Buffer.concat([validBytes, Buffer.from('corrupt-tail')]), /.+/],
  ];
  for (const [name, payload, pattern] of badCases) {
    const filePath = join(temp, name);
    await writeFile(filePath, payload);
    await assert.rejects(verifyBackupFile(filePath), pattern, name);
  }

  // Early EPIPE on sink must still verify the full file hash and trailing gzip integrity.
  const earlyCloseSink = (code = 'EPIPE') => {
    const sink = new Writable({
      write(_chunk, _enc, callback) {
        callback(Object.assign(new Error(code), { code }));
      },
    });
    return sink;
  };
  const validEarlyPath = join(temp, 'valid-early.dump.gz');
  await writeFile(validEarlyPath, validBytes);
  const validHash = createHash('sha256').update(validBytes).digest('hex');
  const earlyOk = await streamVerifiedBackupFile(validEarlyPath, { expectedHash: validHash, sink: earlyCloseSink(), allowSinkEarlyClose: true });
  assert.equal(earlyOk.hash, validHash);
  for (const code of ['EIO', 'ETIMEDOUT', 'ERR_STREAM_DESTROYED', 'ECONNRESET']) {
    await assert.rejects(streamVerifiedBackupFile(validEarlyPath, {sink: earlyCloseSink(code), allowSinkEarlyClose: true}), {code});
  }
  await assert.rejects(
    streamVerifiedBackupFile(validEarlyPath, { expectedHash: '0'.repeat(64), sink: earlyCloseSink(), allowSinkEarlyClose: true }),
    /checksum/,
  );
  const corruptTailPath = join(temp, 'corrupt-tail.dump.gz');
  await writeFile(corruptTailPath, Buffer.concat([validBytes, Buffer.from('not-valid-gzip-trailer')]));
  await assert.rejects(
    streamVerifiedBackupFile(corruptTailPath, { sink: earlyCloseSink(), allowSinkEarlyClose: true }),
  );
});

test('rollback preserves database writes and keeps claims paused while reverting images', async () => {
  const f = fixture('verify');
  await assert.rejects(upgrade('apply', f.io));
  f.io.verify = async () => f.calls.push('verify-recovered');
  f.calls.length = 0;
  await upgrade('rollback', f.io);
  assert.deepEqual(f.calls, ['verifyBackup', 'state:reverting', 'stop', 'forcePaused', 'configure', 'state:rollback_verifying', 'start', 'verify-recovered', 'state:rolled_back']);
  assert.equal(f.paused(), true);
});

test('failed rollback configuration never starts apps or resumes; retry remains possible', async () => {
  const f = fixture('start');
  await assert.rejects(upgrade('apply', f.io));
  f.calls.length = 0;
  f.io.configure = async () => { throw new Error('configure failed'); };
  await assert.rejects(upgrade('rollback', f.io), /configure failed/);
  assert.equal(f.state().stage, 'reverting');
  assert.equal(f.calls.includes('start'), false); assert.equal(f.paused(), true);
});

test('ambiguous successful resume prevents restoring a stale snapshot', async () => {
  const f = fixture();
  const resume = f.io.resume;
  f.io.resume = async () => { await resume(); throw new Error('lost response'); };
  await assert.rejects(upgrade('apply', f.io), /lost response/);
  assert.equal(f.state().stage, 'resume_requested');
  await assert.rejects(upgrade('rollback', f.io), /operator reconciliation/);
  assert.equal(f.calls.includes('restore'), false);
});

test('dotenv duplicates and noncanonical assignments cannot bypass image verification', () => {
  const env = ['DEEPSONAR_VERSION=1.0.0', ...['SCHEDULER', 'WEB', 'IMAGE_ADMISSION'].map(name => `DEEPSONAR_${name}_IMAGE=ghcr.io/summersec/deepsonar-${name.toLowerCase().replaceAll('_', '-')}@sha256:${'a'.repeat(64)}`)].join('\n');
  assert.equal(platformValues(env).DEEPSONAR_VERSION, '1.0.0');
  for (const suffix of ['DEEPSONAR_WEB_IMAGE=mutable', ' export DEEPSONAR_WEB_IMAGE=mutable', 'DEEPSONAR_WEB_IMAGE : mutable', 'DEEPSONAR_IMAGE_TAG=latest']) assert.throws(() => platformValues(`${env}\n${suffix}`));
});


test('rollback refuses when an operator resumed claims after interruption', async () => {
  const f = fixture('start');
  await assert.rejects(upgrade('apply', f.io));
  await f.io.resume();
  f.calls.length = 0;
  await assert.rejects(upgrade('rollback', f.io), /not safely paused/);
  assert.deepEqual(f.calls, []);
});

test('resume intent is irreversible even if claims currently appear paused', async () => {
  const f = fixture('resume');
  await assert.rejects(upgrade('apply', f.io));
  assert.equal(f.paused(), true);
  await assert.rejects(upgrade('rollback', f.io), /operator reconciliation/);
});

test('corrupt recovery state cannot trigger rollback mutations', async () => {
  const f = fixture(); f.setState({format: 1, stage: 'unknown'});
  await assert.rejects(upgrade('rollback', f.io), /invalid recovery stage/);
  assert.deepEqual(f.calls, []);
});

test('current official ACR references are accepted but mismatched service repositories are rejected', () => {
  const env = ['DEEPSONAR_VERSION=1.0.0', ...['SCHEDULER', 'WEB', 'IMAGE_ADMISSION'].map(name => `DEEPSONAR_${name}_IMAGE=crpi-6s5wwv0nhl6dq1l0.cn-hangzhou.personal.cr.aliyuncs.com/summersec/deepsonar-${name.toLowerCase().replaceAll('_', '-')}@sha256:${'a'.repeat(64)}`)].join('\n');
  assert.equal(platformValues(env).DEEPSONAR_VERSION, '1.0.0');
  assert.throws(() => platformValues(env.replace('/deepsonar-scheduler@', '/deepsonar-web@')), /matching service/);
});

// Exercise the real entrypoint parsing without loading Docker or a deployment .env.
import { spawnSync } from 'node:child_process';
import {findPowerShell, spawnPowerShellSync} from './powershell-test-host.mjs';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const deployDirectory = dirname(fileURLToPath(import.meta.url));
const pwshAvailable = findPowerShell({commands: ['pwsh']}) !== null;
for (const shell of ['sh', 'pwsh']) for (const mode of ['apply', 'resume-rollback']) {
  test(`${shell} ${mode} upgrade wrapper forwards target/API/Web and failure status to shared engine`, { skip: shell === 'pwsh' && !pwshAvailable ? 'pwsh unavailable' : false }, () => {
    const temp = mkdtempSync(join(tmpdir(), 'ds upgrade entry '));
    try {
      const bin = join(temp, 'bin'); mkdirSync(bin);
      const entry = join(temp, shell === 'sh' ? 'deploy.sh' : 'deploy.ps1');
      copyFileSync(join(deployDirectory, shell === 'sh' ? 'deploy.sh' : 'deploy.ps1'), entry);
      const log = join(temp, 'args');
      writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$UPGRADE_ARG_LOG"\nexit 17\n', { mode: 0o755 });
      const args = shell === 'sh'
        ? [entry, 'upgrade', mode, '--to', 'v1.2.3', '--api', 'http://127.0.0.1:3100', '--web-url', 'http://127.0.0.1:8080', '--approve-plan-hash', 'abc', '--nodes', 'node inventory.json', '--reset-role-identity']
        : ['-NoProfile', '-File', entry, 'upgrade', mode, '-UpgradeVersion', 'v1.2.3', '-ApiUrl', 'http://127.0.0.1:3100', '-WebUrl', 'http://127.0.0.1:8080', '-ApprovePlanHash', 'abc', '-Nodes', 'node inventory.json', '-ResetRoleIdentity'];
      const result = (shell === 'pwsh' ? spawnPowerShellSync : spawnSync)(shell, args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, UPGRADE_ARG_LOG: log }, encoding: 'utf8' });
      assert.equal(result.status, 17, result.stderr);
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [join(temp, 'platform-upgrade-host.mjs'), mode, '--to', 'v1.2.3', '--api', 'http://127.0.0.1:3100', '--web-url', 'http://127.0.0.1:8080', '--approve-plan-hash', 'abc', '--nodes', 'node inventory.json', '--reset-role-identity']);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
}


test('host preflight rejects remote workers before starting any container', async () => {
  const calls = [];
  const io = hostAdapter({run: args => { calls.push(args); return Buffer.from('1'); }});
  const report = await io.preflight({});
  assert.equal(report.ok, false);
  assert.equal(report.blocking_errors[0].code, 'HOST_REMOTE_WORKERS_UNSUPPORTED');
  assert.equal(calls.length, 1);
  assert.match(calls[0].at(-1), /worker_nodes WHERE kind='remote'/);
});

test('host recovery guard is read-only and does not overwrite operator pause', async () => {
  const queries = [];
  const io = hostAdapter({run: args => {
    queries.push(args.at(-1));
    if (args.at(-1).includes('information_schema.columns')) return Buffer.from('t');
    return Buffer.from(JSON.stringify({claims_paused: false, reason: null, drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0}));
  }});
  await assert.rejects(io.forcePaused(), /not safely paused/);
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.match(query, /^SELECT /);
    assert.doesNotMatch(query, /UPDATE|DELETE/);
  }
});

import { createServer } from 'node:http';

async function withManagementServer(handler, fn) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previousToken = process.env.DEEPSONAR_ADMIN_TOKEN;
  process.env.DEEPSONAR_ADMIN_TOKEN = 'upgrade-test-admin-token';
  try { return await fn(`http://127.0.0.1:${server.address().port}/api`); }
  finally {
    if (previousToken === undefined) delete process.env.DEEPSONAR_ADMIN_TOKEN;
    else process.env.DEEPSONAR_ADMIN_TOKEN = previousToken;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function verificationRun(args) {
  if (args.includes('psql')) return Buffer.from('59');
  if (args.includes('ps')) return Buffer.from(`container-${args.at(-1)}`);
  if (args[0] === 'inspect') {
    const service = args.at(-1).replace('container-', '');
    return Buffer.from(`ghcr.io/summersec/deepsonar-${service}@sha256:${'a'.repeat(64)}`);
  }
  return Buffer.alloc(0);
}
const verificationTarget = {
  version: '1.2.3', schema_version: 59,
  images: Object.fromEntries(['scheduler', 'web', 'image-admission'].map(service => [service, {
    registry_refs: {github: `ghcr.io/summersec/deepsonar-${service}@sha256:${'a'.repeat(64)}`},
  }])),
  // #842: resolved against the deployment's current registry channel before use.
  values: Object.fromEntries([
    ['DEEPSONAR_VERSION', '1.2.3'],
    ...['scheduler', 'web', 'image-admission'].map(service => [`DEEPSONAR_${service.replaceAll('-', '_').toUpperCase()}_IMAGE`, `ghcr.io/summersec/deepsonar-${service}@sha256:${'a'.repeat(64)}`]),
  ]),
};
const pausedResponse = {claims_paused: true, reason: 'platform_upgrade', drained: true, in_flight: {total: 0}, effect_pending_attempts: 0, unknown_effect_attempts: 0};

test('host HTTP requests preserve Web /api prefix and wait for asynchronous readiness', async () => {
  const paths = []; let healthRequests = 0;
  await withManagementServer((req, res) => {
    paths.push(req.url);
    assert.equal(req.headers.authorization, 'Bearer upgrade-test-admin-token');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health') {
      healthRequests++;
      res.end(JSON.stringify({ok: true, ready: healthRequests >= 3, version: '1.2.3'}));
    } else if (req.url === '/api/platform/claims') res.end(JSON.stringify(pausedResponse));
    else { res.statusCode = 404; res.end('{}'); }
  }, async api => {
    const io = hostAdapter({api, run: verificationRun, readyTimeoutMs: 1000, readyIntervalMs: 5});
    await io.verify(verificationTarget);
  });
  assert.equal(healthRequests, 3);
  assert.deepEqual(paths, ['/api/health', '/api/health', '/api/health', '/api/platform/claims']);
});

test('host readiness retries transient HTTP failures but never resumes on timeout', async () => {
  const paths = []; let requests = 0;
  await withManagementServer((req, res) => {
    paths.push(req.url); requests++;
    res.statusCode = requests === 1 ? 503 : 200;
    res.end(JSON.stringify({ok: true, ready: false, version: '1.2.3'}));
  }, async api => {
    const io = hostAdapter({api: `${api}/`, run: verificationRun, readyTimeoutMs: 1000, readyIntervalMs: 5});
    await assert.rejects(io.verify(verificationTarget), /readiness timeout; claims remain paused/);
  });
  assert.ok(requests > 1);
  assert.ok(paths.every(path => path === '/api/health'));
});

test('host pause and resume retain the configured API prefix', async () => {
  const paths = [];
  await withManagementServer((req, res) => {
    paths.push([req.method, req.url]); res.end(JSON.stringify(pausedResponse));
  }, async api => {
    const io = hostAdapter({api});
    await io.pause(); await io.resume();
  });
  assert.deepEqual(paths, [['POST', '/api/platform/claims/pause'], ['POST', '/api/platform/claims/resume']]);
});

test('a paused API on the wrong deployment cannot authorize stopping the local running platform', async () => {
  const calls = [], requests = [];
  await withManagementServer((req, res) => {
    requests.push(req.url);
    res.end(JSON.stringify(pausedResponse));
  }, async api => {
    const io = hostAdapter({api, run: args => {
      calls.push(args);
      if (!args.includes('psql')) throw new Error('must not execute Compose stop');
      return Buffer.from(JSON.stringify({...pausedResponse, claims_paused: false, reason: null}));
    }});
    assertDrained(await io.pause()); // Wrong remote API reports a successful pause.
    assertDrained(await io.claims()); // It even reports a drained platform.
    await assert.rejects(io.stop(), /not safely paused/);
  });
  assert.deepEqual(requests, ['/api/platform/claims/pause', '/api/platform/claims']);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('psql'));
  assert.ok(calls[1].includes('psql'));
  assert.equal(calls.some(args => args.includes('stop')), false);
});

test('local unresolved effects prohibit stop even when claims are paused', async () => {
  for (const patch of [{effect_pending_attempts: 1}, {unknown_effect_attempts: 1}, {in_flight: {total: 1}}]) {
    const calls = [];
    const io = hostAdapter({run: args => {
      calls.push(args);
      return Buffer.from(JSON.stringify({...pausedResponse, ...patch}));
    }});
    await assert.rejects(io.stop(), /not safely paused/);
    assert.equal(calls.some(args => args.includes('stop')), false);
  }
});

test('Compose stop runs only after the local database confirms pause and drain', async () => {
  const calls = [];
  const io = hostAdapter({run: args => {
    calls.push(args);
    return Buffer.from(JSON.stringify(pausedResponse));
  }});
  await io.stop();
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes('psql'));
  assert.ok(calls[1].includes('psql'));
  assert.deepEqual(calls[2].slice(-4), ['stop', 'scheduler', 'image-admission', 'web']);
});

test('isolated programmatic project and release seams do not weaken default registry policy', async () => {
  const calls = [], target = {version: '0.0.2', schema_version: 59};
  const io = hostAdapter({projectName: 'pr747-upgrade-test', releaseProvider: async () => target, run: args => {
    calls.push(args); return Buffer.from(JSON.stringify(pausedResponse));
  }});
  assert.equal(await io.release(), target);
  await io.stop();
  assert.equal(calls[0][2], 'pr747-upgrade-test');
  assert.throws(() => hostAdapter({projectName: '../production'}), /invalid Compose project/);
  const local = ['DEEPSONAR_VERSION=0.0.1', ...['SCHEDULER', 'WEB', 'IMAGE_ADMISSION'].map(key => `DEEPSONAR_${key}_IMAGE=127.0.0.1:55000/summersec/deepsonar-${key.toLowerCase().replaceAll('_', '-')}@sha256:${'a'.repeat(64)}`)].join('\n');
  assert.throws(() => platformValues(local), /official registry/);
  const source = readFileSync(join(deployDirectory, 'platform-upgrade-host.mjs'), 'utf8');
  const cli = source.slice(source.indexOf('if (process.argv[1]'));
  assert.doesNotMatch(cli, /releaseProvider|parsePlatformValues|projectName/);
});

test('recovery journal binds Compose project, config paths and actual Docker context endpoint', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'ds-target-binding-'));
  const previousHost = process.env.DOCKER_HOST, previousContext = process.env.DOCKER_CONTEXT;
  delete process.env.DOCKER_HOST; delete process.env.DOCKER_CONTEXT;
  let endpoint = 'tcp://fixture-user:fixture-password@127.0.0.1:2376';
  const run = args => {
    assert.equal(args[0], 'context');
    return Buffer.from(args[1] === 'show' ? 'isolated-fixture' : JSON.stringify(endpoint));
  };
  const composeContents = 'services: {}\n';
  writeFileSync(join(temp, 'compose.yml'), composeContents);
  writeFileSync(join(temp, 'other.yml'), composeContents);
  const opts = {directory: temp, projectName: 'pr747-upgrade-binding', composeFiles: ['compose.yml'], run};
  try {
    const io = hostAdapter(opts);
    await io.lock(() => io.writeState({format: 1, stage: 'stopping'}));
    const saved = JSON.parse(readFileSync(join(temp, '.upgrade', 'state.json'), 'utf8'));
    assert.equal(saved.deploymentTarget.projectName, opts.projectName);
    assert.deepEqual(saved.deploymentTarget.composeFiles, [join(temp, 'compose.yml')]);
    assert.equal(saved.deploymentTarget.envPath, join(temp, '.env'));
    assert.equal(saved.deploymentTarget.composeFileHashes.length, 1);
    assert.match(saved.deploymentTarget.composeFileHashes[0], /^[a-f0-9]{64}$/);
    assert.match(saved.deploymentTarget.dockerIdentity, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(saved), /fixture-password|fixture-user/);
    assert.equal((await hostAdapter(opts).readState()).stage, 'stopping');
    await assert.rejects(hostAdapter({...opts, projectName: 'pr747-upgrade-other'}).readState(), /deployment target missing or different/);
    await assert.rejects(hostAdapter({...opts, composeFiles: ['other.yml']}).readState(), /deployment target missing or different/);
    writeFileSync(join(temp, 'compose.yml'), 'services: {web: {image: other}}\n');
    await assert.rejects(hostAdapter(opts).readState(), /deployment target missing or different/, 'same-path topology replacement must fail closed');
    writeFileSync(join(temp, 'compose.yml'), composeContents);
    endpoint = 'unix:///other-docker.sock';
    await assert.rejects(hostAdapter(opts).readState(), /deployment target missing or different/);
    writeFileSync(join(temp, '.upgrade', 'state.json'), JSON.stringify({format: 1, stage: 'stopping'}));
    await assert.rejects(hostAdapter(opts).readState(), /deployment target missing or different/);
  } finally {
    if (previousHost === undefined) delete process.env.DOCKER_HOST; else process.env.DOCKER_HOST = previousHost;
    if (previousContext === undefined) delete process.env.DOCKER_CONTEXT; else process.env.DOCKER_CONTEXT = previousContext;
    rmSync(temp, {recursive: true, force: true});
  }
});

import { CONFIG_SNAPSHOT_SQL, PREFLIGHT_RESULT_SCHEMA } from './platform-upgrade-preflight.mjs';
const configReport = (ok = true) => ({schema: PREFLIGHT_RESULT_SCHEMA, ok, blocking_errors: ok ? [] : [{code: 'INVALID_GLOBAL_RULES', location: 'global_settings[0].rules_json', message: 'Configuration does not match the target contract.'}], coverage: ['global_settings'], not_checked: ['credential_authentication']});

test('host sends read-only config snapshot and resolved target environment only through isolated validator stdin', async () => {
  const calls = [], secret = 'preflight-secret-not-for-argv';
  const snapshot = {database_schema_version: 59, global_settings: [{id: 'global', rules_json: {obsolete: true}}], credentials: [{settings_config_json: {token: secret}}]};
  const run = (args, input, env, statuses) => {
    calls.push({args, input, env, statuses});
    if (args.includes('-Atc')) return Buffer.from('0');
    if (args.includes('psql')) return Buffer.from(JSON.stringify(snapshot));
    if (args.includes('config')) return Buffer.from(JSON.stringify({services: {scheduler: {environment: {DATABASE_URL: `postgres://user:${secret}@postgres/db`, DEEPSONAR_VERSION: env.DEEPSONAR_VERSION}}}}));
    assert.equal(args[0], 'run');
    return {stdout: Buffer.from(JSON.stringify(configReport(false))), status: 1};
  };
  const target = {schema_version: 59, values: {DEEPSONAR_VERSION: '1.2.3', DEEPSONAR_SCHEDULER_IMAGE: `ghcr.io/summersec/deepsonar-scheduler@sha256:${'a'.repeat(64)}`}};
  const result = await hostAdapter({run}).preflight(target);
  assert.deepEqual(result, configReport(false));
  const read = calls.find(call => call.args.includes('psql') && !call.args.includes('-Atc'));
  assert.match(read.input, /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  assert.match(read.input, /COMMIT;$/);
  assert.match(CONFIG_SNAPSHOT_SQL, /ciphertext, nonce, auth_tag/);
  assert.doesNotMatch(CONFIG_SNAPSHOT_SQL, /health_detail|master_key|FROM jobs|FROM job_attempts/);
  const validate = calls.find(call => call.args[0] === 'run');
  assert.ok(validate.args.includes('--network=none') && validate.args.includes('--read-only') && validate.args.includes('-i'));
  assert.ok(!validate.args.includes('-v') && !validate.args.includes('--mount') && !validate.args.includes('-e'));
  assert.deepEqual(validate.statuses, [0, 1]);
  assert.equal(validate.args.at(-1), '/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js');
  const payload = JSON.parse(validate.input);
  assert.equal(payload.environment.DEEPSONAR_VERSION, '1.2.3');
  assert.equal(payload.global_settings[0].rules_json.obsolete, true);
  assert.equal(payload.credentials[0].settings_config_json.token, secret);
  assert.ok(!JSON.stringify(calls.map(call => call.args)).includes(secret));
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('check returns configuration blockers while apply refuses before pause or any journal mutation', async () => {
  const f = fixture(); f.io.preflight = async () => configReport(false);
  const plan = await upgrade('check', f.io);
  assert.deepEqual(plan.preflight, configReport(false));
  await assert.rejects(upgrade('apply', f.io), error => {
    assert.match(error.message, /configuration preflight blocked/);
    assert.deepEqual(error.preflight, configReport(false)); return true;
  });
  assert.equal(f.state(), null); assert.equal(f.paused(), false);
  assert.equal(f.calls.includes('pause'), false);
});

test('preflight subprocess failures, malformed output and status disagreement fail closed without leaking input', async () => {
  for (const failure of ['snapshot', 'compose', 'execution', 'output', 'status']) {
    const secret = 'secret-value-from-process-output';
    const run = (args) => {
      if (args.includes('-Atc')) return Buffer.from('0');
      if (args.includes('psql')) { if (failure === 'snapshot') throw new Error(secret); return Buffer.from('{}'); }
      if (args.includes('config')) { if (failure === 'compose') throw new Error(secret); return Buffer.from('{"services":{"scheduler":{"environment":{}}}}'); }
      if (failure === 'execution') throw new Error(secret);
      if (failure === 'output') return {stdout: Buffer.from(secret), status: 1};
      return {stdout: Buffer.from(JSON.stringify(configReport(true))), status: 1};
    };
    const report = await hostAdapter({run}).preflight({schema_version: 59, values: {DEEPSONAR_SCHEDULER_IMAGE: 'test@sha256:unused'}});
    assert.equal(report.ok, false, failure);
    assert.ok(!JSON.stringify(report).includes(secret));
  }
});


test('missing or malformed preflight success cannot authorize apply', async () => {
  for (const result of [undefined, null, {}, {ok: 'true'}]) {
    const f = fixture(); f.io.preflight = async () => result;
    const plan = await upgrade('check', f.io);
    assert.equal(plan.preflight.ok, false);
    assert.equal(plan.preflight.blocking_errors[0].code, 'HOST_PREFLIGHT_RESULT_MISSING');
    await assert.rejects(upgrade('apply', f.io), /configuration preflight blocked/);
    assert.equal(f.paused(), false); assert.equal(f.state(), null);
  }
});

// #845 defect 1: dual-stack hosts with a dead AAAA path made every catalog fetch
// time out while `curl` succeeded, and the single attempt had no retry at all.
import {loadReleaseCatalog, fetchReleaseCatalog, preferIpv4Addresses, RELEASE_RETRY_DELAYS_MS} from './platform-upgrade-host.mjs';
import { getDefaultResultOrder } from 'node:dns';

const jsonResponse = (body, status = 200) => ({status, ok: status >= 200 && status < 300, json: async () => body});

test('catalog fetch prefers IPv4 and stays idempotent', () => {
  assert.equal(preferIpv4Addresses(), 'ipv4first');
  assert.equal(preferIpv4Addresses(), 'ipv4first');
  assert.equal(getDefaultResultOrder(), 'ipv4first');
});

test('transient catalog failures are retried with the documented backoff', async () => {
  const order = [], delays = [];
  const fetchImpl = async url => {
    order.push(url);
    return order.length < 3 ? jsonResponse({}, 503) : jsonResponse({platform_version: '0.6.4'});
  };
  const catalog = await fetchReleaseCatalog('https://example.invalid/catalog.json', {
    fetchImpl, sleep: async delay => { delays.push(delay); },
  });
  assert.equal(order.length, 3);
  assert.deepEqual(delays, [RELEASE_RETRY_DELAYS_MS[0], RELEASE_RETRY_DELAYS_MS[1]]);
  assert.equal(catalog.platform_version, '0.6.4');
});

test('a missing release fails immediately instead of retrying', async () => {
  const attempts = [], delays = [];
  await assert.rejects(fetchReleaseCatalog('https://example.invalid/catalog.json', {
    fetchImpl: async () => { attempts.push(1); return jsonResponse({}, 404); },
    sleep: async delay => { delays.push(delay); },
  }), error => error.code === 'RELEASE_NOT_FOUND');
  assert.equal(attempts.length, 1);
  assert.deepEqual(delays, []);
});

test('non-retryable client errors and invalid JSON are not retried', async () => {
  const statuses = [];
  await assert.rejects(fetchReleaseCatalog('https://example.invalid/catalog.json', {
    fetchImpl: async () => { statuses.push(403); return jsonResponse({}, 403); },
    sleep: async () => { throw new Error('must not sleep'); },
  }), error => error.code === 'RELEASE_FETCH_FAILED');
  assert.equal(statuses.length, 1);

  await assert.rejects(fetchReleaseCatalog('https://example.invalid/catalog.json', {
    fetchImpl: async () => ({status: 200, ok: true, json: async () => { throw new SyntaxError('bad json'); }}),
    sleep: async () => { throw new Error('must not sleep'); },
  }), error => error.code === 'RELEASE_CATALOG_INVALID');
});

test('network errors are retried and the exhaustion message reports the attempt count', async () => {
  const delays = [], attempts = [];
  await assert.rejects(fetchReleaseCatalog('https://example.invalid/catalog.json', {
    fetchImpl: async () => { attempts.push(1); throw Object.assign(new Error('Connect Timeout Error'), {code: 'UND_ERR_CONNECT_TIMEOUT'}); },
    sleep: async delay => { delays.push(delay); },
  }), error => error.code === 'RELEASE_FETCH_FAILED' && error.attempts === 4 && /after 4 attempt/.test(error.message));
  assert.equal(attempts.length, 4);
  assert.deepEqual(delays, [...RELEASE_RETRY_DELAYS_MS]);
});

test('a network error is retried then succeeds', async () => {
  let calls = 0;
  const catalog = await fetchReleaseCatalog('https://example.invalid/catalog.json', {
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new Error('ECONNRESET');
      return jsonResponse({platform_version: '0.6.4'});
    },
    sleep: async () => {},
  });
  assert.equal(calls, 2);
  assert.equal(catalog.platform_version, '0.6.4');
});

test('an explicit catalog file bypasses the network entirely', async () => {
  const catalog = await loadReleaseCatalog({
    source: '/srv/mirror/runtime-image-registry.json',
    url: 'https://example.invalid/catalog.json',
    fetchImpl: async () => { throw new Error('network must not be used'); },
    readFileImpl: async () => JSON.stringify({platform_version: '0.6.4'}),
  });
  assert.equal(catalog.platform_version, '0.6.4');
});

test('an explicit catalog URL keeps retry semantics', async () => {
  const urls = [];
  const catalog = await loadReleaseCatalog({
    source: 'https://mirror.invalid/runtime-image-registry.json',
    url: 'https://example.invalid/catalog.json',
    fetchImpl: async url => {
      urls.push(url);
      return urls.length === 1 ? jsonResponse({}, 502) : jsonResponse({platform_version: '0.6.4'});
    },
    sleep: async () => {},
  });
  assert.deepEqual(urls, ['https://mirror.invalid/runtime-image-registry.json', 'https://mirror.invalid/runtime-image-registry.json']);
  assert.equal(catalog.platform_version, '0.6.4');
});

test('unreadable and malformed catalog files fail with explicit codes', async () => {
  await assert.rejects(loadReleaseCatalog({source: '/nope.json', readFileImpl: async () => { throw new Error('ENOENT'); }}),
    error => error.code === 'RELEASE_CATALOG_UNREADABLE');
  await assert.rejects(loadReleaseCatalog({source: '/bad.json', readFileImpl: async () => '{not json'}),
    error => error.code === 'RELEASE_CATALOG_INVALID');
});

// #842: upgrading must not migrate the deployment's registry channel. The
// forward path used to hard-code `registry_refs.github` while rollback restored
// the original ACR refs, so a single `apply` silently moved hosts to ghcr.io.
import { resolveReleaseTarget } from './platform-upgrade-host.mjs';
import { PLATFORM_IMAGE_KEYS, PLATFORM_IMAGE_CHANNELS, platformImageKey } from './platform-release-catalog.mjs';

const ACR_HOST = PLATFORM_IMAGE_CHANNELS['aliyun-acr'].host;
const githubImage = service => `ghcr.io/summersec/deepsonar-${service}@sha256:${'a'.repeat(64)}`;
const acrImage = service => `${ACR_HOST}/summersec/deepsonar-${service}@sha256:${'b'.repeat(64)}`;
const dockerhubImage = service => `docker.io/sumsec/deepsonar-${service}@sha256:${'c'.repeat(64)}`;
const platformCatalog = channels => ({
  version: '0.6.3', schema_version: 65,
  images: Object.fromEntries(PLATFORM_IMAGE_KEYS.map(service => [service, {
    digest: `sha256:${'a'.repeat(64)}`,
    registry_refs: Object.fromEntries(channels.map(channel => [channel, {github: githubImage, 'aliyun-acr': acrImage, dockerhub: dockerhubImage}[channel](service)])),
  }])),
});
const deploymentEnv = image => ['DEEPSONAR_VERSION=0.6.2', ...PLATFORM_IMAGE_KEYS.map(service => `${platformImageKey(service)}=${image(service)}`)].join('\n') + '\n';

function upgradeDirectory(image) {
  const temp = mkdtempSync(join(tmpdir(), 'ds-registry-channel-'));
  writeFileSync(join(temp, '.env'), deploymentEnv(image));
  return {temp, envPath: join(temp, '.env'), cleanup: () => rmSync(temp, {recursive: true, force: true})};
}

test('an Aliyun ACR deployment keeps ACR references through configure (#842)', async () => {
  const fixtureDir = upgradeDirectory(acrImage);
  try {
    const target = resolveReleaseTarget(platformCatalog(['github', 'aliyun-acr']), readFileSync(fixtureDir.envPath, 'utf8'));
    await hostAdapter({directory: fixtureDir.temp, run: () => Buffer.alloc(0)}).configure(target);
    const written = readFileSync(fixtureDir.envPath, 'utf8');
    for (const service of PLATFORM_IMAGE_KEYS) {
      assert.ok(written.includes(`${platformImageKey(service)}=${acrImage(service)}`), `${service} must stay on ACR`);
      assert.doesNotMatch(written, new RegExp(`^${platformImageKey(service)}=ghcr\\.io`, 'm'));
    }
    assert.match(written, /^DEEPSONAR_VERSION=0\.6\.3$/m);
  } finally {
    fixtureDir.cleanup();
  }
});

test('an explicit registry channel is the only way configure migrates all three services (#842)', async () => {
  const fixtureDir = upgradeDirectory(acrImage);
  try {
    const target = resolveReleaseTarget(platformCatalog(['github', 'aliyun-acr']), readFileSync(fixtureDir.envPath, 'utf8'), {channel: 'github'});
    await hostAdapter({directory: fixtureDir.temp, run: () => Buffer.alloc(0)}).configure(target);
    const written = readFileSync(fixtureDir.envPath, 'utf8');
    for (const service of PLATFORM_IMAGE_KEYS) assert.ok(written.includes(`${platformImageKey(service)}=${githubImage(service)}`));
    assert.doesNotMatch(written, /aliyuncs\.com/);
  } finally {
    fixtureDir.cleanup();
  }
});

test('a target without resolved values fails closed and leaves .env untouched (#842)', async () => {
  const fixtureDir = upgradeDirectory(acrImage);
  try {
    const before = readFileSync(fixtureDir.envPath, 'utf8');
    const io = hostAdapter({directory: fixtureDir.temp, run: () => Buffer.alloc(0)});
    const unresolved = platformCatalog(['github', 'aliyun-acr']);
    await assert.rejects(io.configure(unresolved), /missing resolved platform image values/);
    await assert.rejects(io.pull(unresolved), /missing resolved platform image values/);
    assert.equal(readFileSync(fixtureDir.envPath, 'utf8'), before);
  } finally {
    fixtureDir.cleanup();
  }
});

test('a release catalog without the deployment channel fails closed without rewriting .env (#842)', async () => {
  const fixtureDir = upgradeDirectory(acrImage);
  try {
    const before = readFileSync(fixtureDir.envPath, 'utf8');
    assert.throws(
      () => resolveReleaseTarget(platformCatalog(['github']), before),
      error => error.code === 'UPGRADE_REGISTRY_CHANNEL_UNRESOLVED',
    );
    assert.equal(readFileSync(fixtureDir.envPath, 'utf8'), before);
  } finally {
    fixtureDir.cleanup();
  }
});

test('platform values accept both official Docker Hub forms of the namespace only (#842)', () => {
  const accepted = deploymentEnv(dockerhubImage);
  assert.equal(platformValues(accepted).DEEPSONAR_WEB_IMAGE, dockerhubImage('web'));
  // `docker.io/summersec` is not a published namespace; only `sumsec` is.
  assert.throws(() => platformValues(deploymentEnv(service => dockerhubImage(service).replace('sumsec', 'summersec'))), /official registry/);
  assert.throws(() => platformValues(deploymentEnv(service => `127.0.0.1:55000/summersec/deepsonar-${service}@sha256:${'a'.repeat(64)}`)), /official registry/);
});

// #845 defect 2: podman/buildah has no `docker context` subcommand. The deployment
// identity must still bind to a real engine identity - never a placeholder.
import {resolveEngineIdentity} from './platform-upgrade-host.mjs';

test('engine identity uses context, DOCKER_HOST, or the engine id in that order', () => {
  const contextRun = args => Buffer.from(args[1] === 'show' ? 'default' : '"unix:///var/run/docker.sock"');
  assert.deepEqual(resolveEngineIdentity({commandEnv: {}, run: contextRun}), {context: 'default', endpoint: 'unix:///var/run/docker.sock'});
  assert.deepEqual(resolveEngineIdentity({commandEnv: {DOCKER_HOST: 'tcp://127.0.0.1:2376'}, run: () => {throw new Error('must not inspect contexts');}}),
    {context: null, endpoint: 'tcp://127.0.0.1:2376'});
  assert.deepEqual(resolveEngineIdentity({commandEnv: {DOCKER_CONTEXT: 'remote'}, run: args => Buffer.from(args[1] === 'inspect' ? '"tcp://10.0.0.5:2376"' : 'remote')}),
    {context: 'remote', endpoint: 'tcp://10.0.0.5:2376'});
});

test('已选择的上下文无法识别端点时禁止改用其他引擎', () => {
  for (const commandEnv of [{}, {DOCKER_CONTEXT: 'remote', DOCKER_HOST: 'unix:///var/run/docker.sock'}]) {
    assert.throws(() => resolveEngineIdentity({commandEnv, run: args => {
      assert.equal(args[0], 'context');
      return Buffer.from(args[1] === 'show' ? 'remote' : '"  "');
    }}), /endpoint identity unavailable/u);
  }
});

test('没有上下文的 Docker 引擎按自身标识绑定', () => {
  const withoutContext = (info) => args => {
    if (args[0] === 'context') throw Object.assign(new Error('unrecognized command `docker context show`'), {status: 125});
    if (args[0] === 'info') return Buffer.from(JSON.stringify(info));
    return Buffer.alloc(0);
  };
  assert.deepEqual(resolveEngineIdentity({commandEnv: {}, run: withoutContext({ID: 'e1b2', Name: 's66'})}), {context: null, endpoint: 'engine://e1b2'});
  assert.deepEqual(resolveEngineIdentity({commandEnv: {}, run: withoutContext({ID: '', Name: 's66'})}), {context: null, endpoint: 'engine://name:s66'});
  assert.notDeepEqual(
    resolveEngineIdentity({commandEnv: {}, run: withoutContext({ID: 'e1b2'})}),
    resolveEngineIdentity({commandEnv: {}, run: withoutContext({ID: 'f9c3'})}),
    'identity must stay comparable across check/apply/rollback',
  );
});

test('Podman 按主机和存储实例绑定，拒绝只有主机名的目标', () => {
  const identity = info => resolveEngineIdentity({commandEnv: {}, run: args => {
    if (args[0] === 'context') throw new Error('不支持上下文');
    assert.deepEqual(args, ['info', '--format', '{{json .}}']);
    return Buffer.from(JSON.stringify(info));
  }});
  const host = {hostname: 's66', security: {rootless: true}, remoteSocket: {path: '/run/user/1001/podman/podman.sock', exists: true}};
  const store = {graphRoot: '/home/test/.local/share/containers/storage'};
  const instance = identity({host, store});
  assert.equal(instance.context, null);
  assert.match(instance.endpoint, /^engine:\/\/podman:[0-9a-f]{64}$/u);
  assert.deepEqual(instance, identity({host: {...host, remoteSocket: {...host.remoteSocket, exists: false}}, store}));
  assert.notDeepEqual(instance, identity({host, store: {graphRoot: '/data/storage'}}));
  assert.notDeepEqual(instance, identity({host: {...host, security: {rootless: false}}, store}));
  assert.notDeepEqual(instance, identity({host: {...host, hostname: 's67'}, store}));
  assert.notDeepEqual(identity({host}), identity({host: {...host, remoteSocket: {path: '/run/user/1002/podman/podman.sock'}}}));
  assert.throws(() => identity({host: {hostname: 's66', security: {rootless: true}}, Name: 's66'}), /cannot identify/u);
  assert.throws(() => identity({host: {hostname: '  '}, store}), /cannot identify/u);
});

test('an engine with no identity at all fails closed instead of inventing one', () => {
  const anonymous = args => {
    if (args[0] === 'context') throw new Error('unrecognized command');
    if (args[0] === 'info') return Buffer.from('{}');
    return Buffer.alloc(0);
  };
  assert.throws(() => resolveEngineIdentity({commandEnv: {}, run: anonymous}),
    /cannot identify the Docker deployment target.*engine id nor a host name/u);
  const broken = args => {
    if (args[0] === 'info') throw new Error('docker info failed');
    throw new Error('unrecognized command');
  };
  assert.throws(() => resolveEngineIdentity({commandEnv: {}, run: broken}), /cannot identify the Docker deployment target/u);
});

import {
  buildPlatformClaimsSnapshotSql,
  GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL,
  GATEWAY_USAGE_AWAITING_VERIFICATION_SQL,
  PLATFORM_CLAIMS_SNAPSHOT_SQL,
  supportsAwaitingUsageProbeResult,
} from './platform-upgrade.mjs';

test('shared PLATFORM_CLAIMS_SNAPSHOT_SQL excludes awaiting-usage rows and supports Schema 61-75 fail-closed fallback', () => {
  assert.match(PLATFORM_CLAIMS_SNAPSHOT_SQL, /'effect_pending_attempts', \(SELECT count\(\*\) FROM job_attempt_effects WHERE status='effect_pending'\)/);
  assert.match(PLATFORM_CLAIMS_SNAPSHOT_SQL, /LEFT JOIN jobs j ON j\.id = e\.job_id/);
  assert.match(PLATFORM_CLAIMS_SNAPSHOT_SQL, /NOT EXISTS \(\s*SELECT 1 FROM job_usage_ledger l/i);
  assert.ok(PLATFORM_CLAIMS_SNAPSHOT_SQL.includes(GATEWAY_USAGE_AWAITING_VERIFICATION_SQL));

  const legacyFallbackSql = buildPlatformClaimsSnapshotSql({ supportsAwaitingUsage: false });
  assert.match(legacyFallbackSql, /'effect_pending_attempts', \(SELECT count\(\*\) FROM job_attempt_effects WHERE status='effect_pending'\)/);
  assert.match(legacyFallbackSql, /'unknown_effect_attempts', \(SELECT count\(\*\) FROM job_attempt_effects WHERE status='unknown'\)/);
  assert.doesNotMatch(legacyFallbackSql, /job_token_id|workload|job_usage_ledger/i);
  assert.match(GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL, /information_schema\.columns/i);
  assert.equal(supportsAwaitingUsageProbeResult(true), true);
  assert.equal(supportsAwaitingUsageProbeResult('t'), true);
  assert.equal(supportsAwaitingUsageProbeResult(false), false);
  assert.equal(supportsAwaitingUsageProbeResult('f'), false);
  assert.equal(supportsAwaitingUsageProbeResult(null), false);

  const hostSource = readFileSync(new URL('./platform-upgrade-host.mjs', import.meta.url), 'utf8');
  assert.match(hostSource, /GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL/);
  assert.match(hostSource, /buildPlatformClaimsSnapshotSql\(\{\s*supportsAwaitingUsage\s*\}\)/);
  assert.doesNotMatch(hostSource, /SELECT count\(\*\) FROM job_attempt_effects WHERE status='unknown'/);
});

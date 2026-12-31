import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, stat, chmod, rm, writeFile, readFile, readdir} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import childProcess, {spawn, spawnSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {hostAdapter} from './platform-upgrade-host.mjs';
import {createHash} from 'node:crypto';
import {gunzipSync, gzipSync} from 'node:zlib';
import {EventEmitter} from 'node:events';
import {Readable, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMaintenanceTransport, durablePrivateWrite, readPrivateJson, SQL_PROGRAM} from './platform-upgrade-maintenance-transport.mjs';

test('private durable state rejects broadly readable credentials and supports replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-store-'));
  try {
    const path = join(directory, 'identity.json');
    assert.equal(await readPrivateJson(path), null);
    await durablePrivateWrite(path, JSON.stringify({generation: 'one'}));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await durablePrivateWrite(path, JSON.stringify({generation: 'two'}));
    assert.deepEqual(await readPrivateJson(path), {generation: 'two'});
    await chmod(path, 0o644);
    await assert.rejects(readPrivateJson(path), /unsafe permissions/);
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('maintenance transport passes the remaining drain budget to the actual child process', async () => {
  const transport = createMaintenanceTransport({
    compose: ['-e', 'setTimeout(() => process.exit(1), 3000)'],
    commandEnv: process.env,
    dockerBinary: process.execPath,
  });
  await assert.rejects(transport.rows({image: 'unused', sql: 'SELECT 1', remainingMs: () => 100}), /ETIMEDOUT/);
});

test('SQL credentials and SQL stay on stdin, target transport is confined to PostgreSQL network', async () => {
  const calls = [], password = 'secret-never-in-argv', sql = "SELECT 'private-query'";
  const transport = createMaintenanceTransport({compose: ['compose', '-p', 'fixture'], commandEnv: {}, run: (args, input, env) => {
    calls.push({args, input, env});
    return args.includes('ps') ? Buffer.from('a'.repeat(64)) : Buffer.from('[{"value":true}]');
  }});
  assert.equal(await transport.scalar({image: 'target@sha256:abc', role: 'runtime', password, database: 'candidate', sql}), true);
  const operation = calls[1];
  assert.equal(operation.args.includes('--read-only'), true);
  assert.equal(operation.args.includes(`container:${'a'.repeat(64)}`), true);
  assert.equal(operation.args.includes(SQL_PROGRAM), true);
  assert.equal(JSON.stringify(operation.args).includes(password), false);
  assert.equal(JSON.stringify(operation.args).includes(sql), false);
  assert.equal(JSON.parse(operation.input).connection.password, password);
  assert.equal(JSON.parse(operation.input).sql, sql);
});

test('archive password uses an environment key without its value in arguments', () => {
  const calls = [];
  const transport = createMaintenanceTransport({compose: ['compose'], commandEnv: {}, run: (args, input, env) => {
    calls.push({args, input, env}); return args.includes('ps') ? Buffer.from('b'.repeat(64)) : Buffer.from('archive');
  }});
  transport.archive({action: 'pg_dump', role: 'admin', password: 'hidden-secret', database: 'source'});
  assert.equal(calls[1].args.includes('PGPASSWORD'), true);
  assert.equal(JSON.stringify(calls[1].args).includes('hidden-secret'), false);
  assert.equal(calls[1].env.PGPASSWORD, 'hidden-secret');
});

test('ambiguous PostgreSQL container selection fails closed', async () => {
  const transport = createMaintenanceTransport({compose: ['compose'], commandEnv: {}, run: () => Buffer.from('one\ntwo')});
  await assert.rejects(transport.rows({image: 'target', role: 'admin', password: 'hidden', database: 'source', sql: 'SELECT 1'}), /one running/);
});
test('schema CLI exit status must agree with its structured success report', async () => {
  const transport = createMaintenanceTransport({compose: ['compose'], commandEnv: {}, run: args => args.includes('ps') ? Buffer.from('c'.repeat(64)) : {status: 1, stdout: Buffer.from(JSON.stringify({schema: 'deepsonar.schema-upgrade-result/v1', ok: true}))}});
  await assert.rejects(transport.schema({image: 'target', role: 'admin', password: 'hidden', database: 'source', action: 'plan', source_database: 'source'}), /invalid schema CLI response/);
});

// #845: on podman, `docker exec -i ... pg_restore --list` exits after reading the
// TOC while Node is still writing a 200MB archive, so spawnSync reports EPIPE
// alongside a *successful* status. That turned a good backup into a failed step.
import {isRunFailure, runFailureMessage} from './platform-upgrade-maintenance-transport.mjs';

test('只有读取目录且正常退出时才接受标准输入 EPIPE', () => {
  const epipe = {status: 0, signal: null, error: Object.assign(new Error('write EPIPE'), {code: 'EPIPE'})};
  const list = {allowStdinEarlyClose: true};
  assert.equal(isRunFailure(epipe, [0], list), false);
  assert.equal(isRunFailure(epipe, [0, 1], list), false);
  assert.equal(isRunFailure(epipe), true);
  assert.equal(isRunFailure({...epipe, status: 1}, [0, 1], list), true);
  for (const code of ['ETIMEDOUT', 'ENOBUFS', 'ENOENT', undefined]) {
    assert.equal(isRunFailure({status: 0, error: Object.assign(new Error(), {code})}, [0], list), true);
  }
  // A missing binary (status null) stays a failure even with an `error` object.
  assert.equal(isRunFailure({status: null, error: Object.assign(new Error('spawn failed'), {code: 'ENOENT'})}, [0]), true);
  assert.equal(isRunFailure({status: 1}, [0]), true);
  assert.equal(isRunFailure({status: 1}, [0, 1]), false);
  assert.equal(isRunFailure({status: 125}, [0, 1]), true);
  assert.equal(isRunFailure(undefined, [0]), true);
});

test('两种宿主入口的同步命令都拒绝带错误的零退出码，只有读目录可提前关闭输入', async t => {
  let code;
  const mock = t.mock.method(childProcess, 'spawnSync', () => ({
    status: 0, stdout: Buffer.from('目录'), error: Object.assign(new Error(), {code}),
  }));
  syncBuiltinESMExports();
  t.after(() => {mock.mock.restore(); syncBuiltinESMExports();});
  const {run} = createMaintenanceTransport({compose: ['compose'], commandEnv: {}});
  const host = hostAdapter();
  const list = ['exec', '-i', 'postgres', 'pg_restore', '--list'];
  const input = Buffer.from('PGDMP');
  for (code of ['ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EPIPE']) {
    const expected = new RegExp('exit 0, error ' + code);
    await assert.rejects(host.recoveryClaims(), expected);
    assert.throws(() => run(['exec', '-i', 'postgres', 'pg_restore'], input), expected);
    assert.throws(() => run(list), expected);
    assert.throws(() => run(['exec', '-i', 'postgres', 'pg_restore', '-d', '--list'], input), expected);
    if (code === 'EPIPE') assert.equal(run(list, input).toString(), '目录');
    else assert.throws(() => run(list, input), expected);
  }
});

test('归档恢复遇到输入中断，先收集退出码，进程不退出时及时停止并保留流错误', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-consumer-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const filePath = join(directory, 'backup.gz');
  await durablePrivateWrite(filePath, gzipSync('PGDMP-data'));
  for (const code of ['EPIPE', 'ECONNRESET', null]) {
    for (const hung of [false, true]) {
      const signals = [];
      const transport = createMaintenanceTransport({
        compose: ['compose'], run: () => Buffer.from('a'.repeat(64)), archiveTimeoutMs: 2000,
        spawn: () => {
          const child = new EventEmitter();
          child.stdin = new Writable({write(_chunk, _encoding, callback) {
            if (code) callback(Object.assign(new Error(code), {code}));
            else this.destroy();
            if (!hung) setImmediate(() => child.emit('close', 7, null));
          }});
          child.kill = signal => {signals.push(signal); child.emit('close', null, signal);};
          // 模拟进程仍存活，让未按时停止的实现能明确超时失败。
          const timer = setTimeout(() => child.emit('close', 9, null), 1500);
          child.once('close', () => clearTimeout(timer));
          return child;
        },
      });
      await assert.rejects(transport.restoreArchiveFile({filePath}),
        hung ? new RegExp(code ?? 'closed unexpectedly') : /docker exec exit 7/);
      assert.deepEqual(signals, hung ? ['SIGTERM'] : []);
    }
  }
});

test('备份超时、缓冲区溢出或启动失败时，即使进程返回 0 也不保留备份', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-transport-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  for (const code of ['ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EPIPE']) {
    const transport = createMaintenanceTransport({
      compose: ['compose'],
      run: () => Buffer.from('a'.repeat(64)),
      archiveTimeoutMs: 100,
      spawn: () => {
        const child = new EventEmitter();
        child.stdout = Readable.from([Buffer.from('PGDMP-partial')]);
        const timer = setTimeout(() => child.emit('close', 0, null), 1_000);
        child.once('close', () => clearTimeout(timer));
        child.kill = () => child.emit('close', 0, null);
        if (code !== 'ETIMEDOUT') queueMicrotask(() => {
          child.emit('error', Object.assign(new Error(), {code}));
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    await assert.rejects(transport.dumpArchiveToFile({filePath: join(directory, code)}),
      new RegExp('docker exec exit 0, error ' + code));
    assert.deepEqual(await readdir(directory), []);
  }
});

test('failure detail carries exit status instead of "output suppressed", and hides stderr by default', () => {
  const result = {status: 125, signal: 'SIGTERM', error: {code: 'EPIPE'}, stderr: Buffer.from('password=s3cret refused')};
  const message = runFailureMessage(['exec', '-i', 'pg'], result, {debugStderr: false});
  assert.match(message, /docker exec exit 125/);
  assert.match(message, /signal SIGTERM/);
  assert.match(message, /error EPIPE/);
  assert.doesNotMatch(message, /s3cret/);
  assert.doesNotMatch(message, /output suppressed/);
});

test('opted-in stderr is redacted and bounded', () => {
  const stderr = Buffer.from(`FATAL: password=topsecret for postgres://runtime:topsecret@127.0.0.1/deepsonar${'x'.repeat(2000)}`);
  const message = runFailureMessage(['exec'], {status: 1, stderr}, {debugStderr: true});
  assert.doesNotMatch(message, /topsecret/);
  assert.match(message, /password=<redacted>/);
  assert.match(message, /postgres:\/\/<redacted>/);
  assert.ok(message.length < 700, `message must stay bounded, was ${message.length}`);
});

test('host upgrade paths no longer wait on compose health (podman never runs it)', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const file of ['deploy/platform-upgrade-maintenance-host.mjs', 'deploy/platform-upgrade-host.mjs']) {
    const source = readFileSync(`${root}/${file}`, 'utf8');
    // Comments may still explain the removal; the command itself must not pass it.
    for (const call of source.match(/dc\(\['up'[^\]]*\]/gu) ?? []) {
      assert.doesNotMatch(call, /--wait/, `${file} must assert readiness over HTTP, not compose health: ${call}`);
    }
    assert.match(source, /dc\(\['up', '-d', '--no-deps'[^\]]*\]/u, `${file} must still start services`);
  }
});

test('streaming dumpArchiveToFile, listArchiveFile, and restoreArchiveFile pipe without buffering and preserve EPIPE/integrity guards', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-stream-transport-'));
  t.after(() => rm(directory, {recursive: true, force: true}));

  const fakeDockerScript = join(directory, 'fake-docker.mjs');
  const recordFile = join(directory, 'record.json');
  await writeFile(fakeDockerScript, `
    import fs from 'node:fs';
    import crypto from 'node:crypto';
    const args = process.argv.slice(2);
    const mode = process.env.FAKE_DOCKER_MODE || 'ok';
    (async () => {
      if (args.includes('ps') && args.includes('-q')) {
        process.stdout.write('a'.repeat(64) + '\\n');
        process.exit(0);
      }
      if (args[0] === 'exec' && args.includes('pg_dump')) {
        fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({args, pgpassword: process.env.PGPASSWORD ?? null}));
        if (mode === 'dump-invalid-magic') {
          process.stdout.write(Buffer.from('NOTPG-invalid-stream'));
          process.exit(0);
        }
        if (mode === 'dump-partial-fail') {
          process.stdout.write(Buffer.from('PGDMP-partial-bytes'));
          process.stderr.write('PGPASSWORD=leak-me fatal dump failure');
          process.exit(1);
        }
        process.stdout.write(Buffer.from('PGDMP'));
        const chunk = Buffer.alloc(64 * 1024, 0x42);
        for (let i = 0; i < 64; i++) {
          if (!process.stdout.write(chunk)) {
            await new Promise(resolve => process.stdout.once('drain', resolve));
          }
        }
        await new Promise(resolve => process.stdout.end(resolve));
        process.exitCode = 0;
        return;
      }
      if (args[0] === 'exec' && args.includes('pg_restore') && args.includes('--list')) {
        if (mode === 'list-fail') {
          process.stderr.write('restore list boom');
          process.exit(1);
        }
        if (mode === 'list-early-exit') {
          process.stdin.once('data', () => {
            process.stdout.write('TABLE DATA public global_settings\\nTABLE DATA public schema_meta\\n');
            process.exit(0);
          });
          process.stdin.resume();
          return;
        }
        const chunks = [];
        for await (const c of process.stdin) chunks.push(c);
        process.stdout.write('TABLE DATA public global_settings\\nTABLE DATA public schema_meta\\n');
        process.exit(0);
      }
      if (args[0] === 'exec' && args.includes('pg_restore')) {
        if (mode === 'restore-early-exit') {
          process.stdin.once('data', () => process.exit(0));
          return;
        }
        if (mode === 'restore-fail') {
          process.stderr.write('password=secret-db-pass restore error');
          process.exit(1);
        }
        const hash = crypto.createHash('sha256');
        let total = 0;
        for await (const c of process.stdin) { hash.update(c); total += c.length; }
        fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({args, pgpassword: process.env.PGPASSWORD ?? null, total, sha256: hash.digest('hex')}));
        process.exit(0);
      }
      process.exit(2);
    })().catch(error => {
      process.stderr.write(String(error?.stack || error));
      process.exit(3);
    });
  `);

  const dockerShim = join(directory, 'docker-shim');
  if (process.platform !== 'win32') {
    await writeFile(dockerShim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeDockerScript)} "$@"\n`, {mode: 0o755});
  }
  const transportFor = mode => {
    const commandEnv = {...process.env, FAKE_DOCKER_MODE: mode};
    if (process.platform === 'win32') {
      return createMaintenanceTransport({
        compose: ['compose', '-p', 'fixture'],
        commandEnv,
        run: (args, input, env = commandEnv, allowed = [0]) => {
          const result = spawnSync(process.execPath, [fakeDockerScript, ...args], {input, env});
          if (isRunFailure(result, allowed)) throw new Error(runFailureMessage(args, result));
          return result.stdout;
        },
        spawn: (_binary, args, options) => spawn(process.execPath, [fakeDockerScript, ...args], options),
      });
    }
    return createMaintenanceTransport({
      compose: ['compose', '-p', 'fixture'],
      commandEnv,
      dockerBinary: dockerShim,
    });
  };

  // 1. Streaming dumpArchiveToFile creates a 0o600 gzipped PGDMP file and passes PGPASSWORD only via env.
  const backupPath = join(directory, 'maintenance-test.dump.gz');
  const dumpResult = await transportFor('ok').dumpArchiveToFile({
    role: 'ds_maint',
    password: 'super-secret-dump-pass',
    database: 'deepsonar',
    filePath: backupPath,
  });
  assert.equal(dumpResult.uncompressedBytes, 5 + 64 * 64 * 1024);
  if (process.platform !== 'win32') assert.equal((await stat(backupPath)).mode & 0o777, 0o600);
  const dumpRecord = JSON.parse(await readFile(recordFile, 'utf8'));
  assert.equal(dumpRecord.pgpassword, 'super-secret-dump-pass');
  assert.equal(JSON.stringify(dumpRecord.args).includes('super-secret-dump-pass'), false);
  const onDisk = await readFile(backupPath);
  assert.equal(createHash('sha256').update(onDisk).digest('hex'), dumpResult.sha256);
  const expectedUncompressedHash = createHash('sha256').update(gunzipSync(onDisk)).digest('hex');

  // 2. Partial dump failure and invalid magic must preserve existing backup and leave no temp files.
  await assert.rejects(
    transportFor('dump-partial-fail').dumpArchiveToFile({role: 'ds_maint', password: 'pw', database: 'deepsonar', filePath: backupPath}),
    error => /docker exec exit 1/.test(error.message) && !error.message.includes('leak-me'),
  );
  assert.equal(createHash('sha256').update(await readFile(backupPath)).digest('hex'), dumpResult.sha256);
  await assert.rejects(
    transportFor('dump-invalid-magic').dumpArchiveToFile({role: 'ds_maint', password: 'pw', database: 'deepsonar', filePath: join(directory, 'bad.dump.gz')}),
    /nonempty PostgreSQL custom archive/,
  );
  assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp') || name === 'bad.dump.gz'), false);

  // 3. listArchiveFile tolerates early child exit 0 (EPIPE) on valid archive,
  //    but still rejects wrong checksum or corrupt trailing gzip bytes!
  const listEarly = await transportFor('list-early-exit').listArchiveFile({filePath: backupPath, expectedHash: dumpResult.sha256});
  assert.match(listEarly.stdout, /TABLE DATA public global_settings/);
  await assert.rejects(
    transportFor('list-early-exit').listArchiveFile({filePath: backupPath, expectedHash: '0'.repeat(64)}),
    /checksum/,
  );
  const corruptTailPath = join(directory, 'corrupt-tail.dump.gz');
  await durablePrivateWrite(corruptTailPath, Buffer.concat([onDisk, Buffer.from('corrupt-gzip-tail')]));
  await assert.rejects(
    transportFor('list-early-exit').listArchiveFile({filePath: corruptTailPath}),
  );
  await assert.rejects(
    transportFor('list-fail').listArchiveFile({filePath: backupPath, expectedHash: dumpResult.sha256}),
    /docker exec exit 1/,
  );

  // 4. restoreArchiveFile streams full uncompressed payload and keeps PGPASSWORD off argv.
  await transportFor('ok').restoreArchiveFile({
    role: 'ds_maint',
    password: 'super-secret-restore-pass',
    database: 'ds_upgrade_candidate',
    filePath: backupPath,
    expectedHash: dumpResult.sha256,
  });
  const restoreRecord = JSON.parse(await readFile(recordFile, 'utf8'));
  assert.equal(restoreRecord.pgpassword, 'super-secret-restore-pass');
  assert.equal(JSON.stringify(restoreRecord.args).includes('super-secret-restore-pass'), false);
  assert.equal(restoreRecord.total, dumpResult.uncompressedBytes);
  assert.equal(restoreRecord.sha256, expectedUncompressedHash);
  await assert.rejects(
    transportFor('restore-early-exit').restoreArchiveFile({filePath: backupPath, expectedHash: dumpResult.sha256}),
    /EPIPE|ECONNRESET|closed unexpectedly/,
  );
  await assert.rejects(
    transportFor('restore-fail').restoreArchiveFile({
      role: 'ds_maint',
      password: 'pw',
      database: 'ds_upgrade_candidate',
      filePath: backupPath,
      expectedHash: dumpResult.sha256,
    }),
    error => /docker exec exit 1/.test(error.message) && !error.message.includes('secret-db-pass'),
  );
  await assert.rejects(
    transportFor('ok').restoreArchiveFile({
      role: 'ds_maint',
      password: 'pw',
      database: 'ds_upgrade_candidate',
      filePath: backupPath,
      expectedHash: '0'.repeat(64),
    }),
    /checksum/,
  );

  // 5. Broadly readable backup file is rejected before streaming on POSIX.
  if (process.platform !== 'win32') {
    await chmod(backupPath, 0o644);
    await assert.rejects(
      transportFor('ok').listArchiveFile({filePath: backupPath, expectedHash: dumpResult.sha256}),
      /unsafe permissions/,
    );
  }
});

test('#1977 bounded-heap (--max-old-space-size=256) > 512 MiB same sample streams dump -> list -> restore with matching content hash', {timeout: 240_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-stream-520m-'));
  t.after(() => rm(directory, {recursive: true, force: true}));

  const transportUrl = new URL('./platform-upgrade-maintenance-transport.mjs', import.meta.url).href;
  const fakeDockerScript = join(directory, 'fake-docker-520m.mjs');
  const dumpMetaFile = join(directory, 'dump-meta.json');
  const restoreMetaFile = join(directory, 'restore-meta.json');
  const runnerScript = join(directory, 'runner.mjs');
  const totalPayloadMiB = 520;

  await writeFile(fakeDockerScript, `
    import fs from 'node:fs';
    import crypto from 'node:crypto';
    const args = process.argv.slice(2);
    const TOTAL_MIB = ${totalPayloadMiB};
    (async () => {
      if (args.includes('ps') && args.includes('-q')) {
        process.stdout.write('b'.repeat(64) + '\\n');
        process.exit(0);
      }
      if (args[0] === 'exec' && args.includes('pg_dump')) {
        const hash = crypto.createHash('sha256');
        const header = Buffer.from('PGDMP-520M-HEADER-');
        hash.update(header);
        process.stdout.write(header);
        const chunk = Buffer.alloc(1024 * 1024, 0x5a);
        for (let i = 0; i < TOTAL_MIB; i++) {
          hash.update(chunk);
          if (!process.stdout.write(chunk)) {
            await new Promise(resolve => process.stdout.once('drain', resolve));
          }
        }
        const trailer = Buffer.from('-520M-TRAILER');
        hash.update(trailer);
        process.stdout.write(trailer);
        await new Promise(resolve => process.stdout.end(resolve));
        fs.writeFileSync(${JSON.stringify(dumpMetaFile)}, JSON.stringify({
          uncompressedBytes: header.length + TOTAL_MIB * 1024 * 1024 + trailer.length,
          sha256: hash.digest('hex'),
        }));
        process.exitCode = 0;
        return;
      }
      if (args[0] === 'exec' && args.includes('pg_restore') && args.includes('--list')) {
        process.stdin.once('data', () => {
          process.stdout.write('TABLE DATA public global_settings\\nTABLE DATA public schema_meta\\n');
          process.exit(0);
        });
        process.stdin.resume();
        return;
      }
      if (args[0] === 'exec' && args.includes('pg_restore')) {
        const hash = crypto.createHash('sha256');
        let total = 0;
        for await (const chunk of process.stdin) {
          hash.update(chunk);
          total += chunk.length;
        }
        fs.writeFileSync(${JSON.stringify(restoreMetaFile)}, JSON.stringify({
          total,
          sha256: hash.digest('hex'),
        }));
        process.exit(0);
      }
      process.exit(2);
    })().catch(error => {
      process.stderr.write(String(error?.stack || error));
      process.exit(3);
    });
  `);

  const dockerShim = join(directory, 'docker-shim');
  if (process.platform !== 'win32') {
    await writeFile(dockerShim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeDockerScript)} "$@"\n`, {mode: 0o755});
  }

  await writeFile(runnerScript, `
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {spawn, spawnSync} from 'node:child_process';
    import {createMaintenanceTransport, isRunFailure, runFailureMessage} from ${JSON.stringify(transportUrl)};
    const isWin = process.platform === 'win32';
    const transport = isWin
      ? createMaintenanceTransport({
          compose: ['compose', '-p', 'fixture-520m'],
          commandEnv: process.env,
          run: (args, input, env = process.env, allowed = [0]) => {
            const result = spawnSync(process.execPath, [${JSON.stringify(fakeDockerScript)}, ...args], {input, env});
            if (isRunFailure(result, allowed)) throw new Error(runFailureMessage(args, result));
            return result.stdout;
          },
          spawn: (_binary, args, options) => spawn(process.execPath, [${JSON.stringify(fakeDockerScript)}, ...args], options),
        })
      : createMaintenanceTransport({
          compose: ['compose', '-p', 'fixture-520m'],
          commandEnv: process.env,
          dockerBinary: ${JSON.stringify(dockerShim)},
        });
    let peakHeapBytes = 0;
    const sampleMem = () => {
      const {heapUsed} = process.memoryUsage();
      if (heapUsed > peakHeapBytes) peakHeapBytes = heapUsed;
    };
    const timer = setInterval(sampleMem, 50);
    timer.unref();
    const backupPath = ${JSON.stringify(join(directory, 'maintenance-520m.dump.gz'))};
    const dumped = await transport.dumpArchiveToFile({
      role: 'ds_maint',
      password: 'pw',
      database: 'deepsonar',
      filePath: backupPath,
    });
    sampleMem();
    const listed = await transport.listArchiveFile({
      filePath: backupPath,
      expectedHash: dumped.sha256,
    });
    sampleMem();
    assert.match(listed.stdout, /TABLE DATA public global_settings/);
    assert.match(listed.stdout, /TABLE DATA public schema_meta/);
    await transport.restoreArchiveFile({
      role: 'ds_maint',
      password: 'pw',
      database: 'ds_upgrade_candidate',
      filePath: backupPath,
      expectedHash: dumped.sha256,
    });
    sampleMem();
    clearInterval(timer);
    const dumpMeta = JSON.parse(readFileSync(${JSON.stringify(dumpMetaFile)}, 'utf8'));
    const restoreMeta = JSON.parse(readFileSync(${JSON.stringify(restoreMetaFile)}, 'utf8'));
    assert.equal(dumped.uncompressedBytes, dumpMeta.uncompressedBytes);
    assert.ok(dumped.uncompressedBytes > 512 * 1024 * 1024, 'sample must exceed 512 MiB');
    assert.equal(restoreMeta.total, dumpMeta.uncompressedBytes);
    assert.equal(restoreMeta.sha256, dumpMeta.sha256);
    assert.ok(peakHeapBytes < 200 * 1024 * 1024, \`peak heap exceeded bound: \${peakHeapBytes}\`);
    process.stdout.write(JSON.stringify({ok: true, uncompressedBytes: dumped.uncompressedBytes, peakHeapBytes}));
  `);

  const result = spawnSync(process.execPath, ['--max-old-space-size=256', runnerScript], {
    encoding: 'utf8',
    timeout: 220_000,
  });
  assert.equal(result.status, 0, `bounded-heap child failed: ${result.stderr}`);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.uncompressedBytes, Buffer.from('PGDMP-520M-HEADER-').length + totalPayloadMiB * 1024 * 1024 + Buffer.from('-520M-TRAILER').length);
});

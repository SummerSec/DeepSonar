import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {Readable, Transform, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';
import {assertPrivateFile, withPrivateWriteStream} from './platform-upgrade-filesystem.mjs';
import {streamVerifiedBackupFile} from './platform-upgrade.mjs';
export {assertDirectoryDurability, assertPrivateFile, durablePrivateWrite, readPrivateJson, withPrivateWriteStream} from './platform-upgrade-filesystem.mjs';

const STDOUT_LIMIT = 512 * 1024 * 1024;
const STDERR_LIMIT = 400;
const STDERR_CAPTURE_LIMIT = 16 * 1024;
const LIST_STDOUT_LIMIT = 64 * 1024 * 1024;
const DEFAULT_ARCHIVE_STREAM_TIMEOUT_MS = 3_600_000;

/** Bounded, credential-free stderr excerpt for operator triage (#845). */
function redactDiagnostic(text) {
  return String(text ?? '')
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gu, 'postgres://<redacted>')
    .replace(/PGPASSWORD=\S+/gu, 'PGPASSWORD=<redacted>')
    .replace(/\bpassword=\S+/giu, 'password=<redacted>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, STDERR_LIMIT);
}

// 只有 pg_restore --list 读完目录后可以提前关闭标准输入（#845）。
export function isRunFailure(result, allowed = [0], {allowStdinEarlyClose = false} = {}) {
  if (!allowed.includes(result?.status)) return true;
  if (result.error == null) return false;
  return !(allowStdinEarlyClose && result.status === 0 && result.error.code === 'EPIPE');
}

/**
 * Failure detail that is safe to log: exit status, signal and error code were
 * missing before (#845) — the operator saw only `output suppressed`. Stderr stays
 * hidden unless DEEPSONAR_UPGRADE_DEBUG_STDERR opts in, because this module must
 * never surface PostgreSQL diagnostics.
 */
export function runFailureMessage(args, result, {debugStderr = process.env.DEEPSONAR_UPGRADE_DEBUG_STDERR === '1'} = {}) {
  const details = [
    `docker ${args?.[0] ?? '<unknown>'} exit ${result?.status ?? 'none'}`,
    result?.signal ? `signal ${result.signal}` : null,
    result?.error?.code ? `error ${result.error.code}` : null,
  ].filter(Boolean).join(', ');
  const stderr = debugStderr ? redactDiagnostic(result?.stderr?.toString?.() ?? '') : '';
  return `maintenance Docker operation failed (${details})${stderr ? `: ${stderr}` : ''}`;
}

export function spawnStreamingDocker(spawnImpl, dockerBinary, args, {env, stdio, timeoutMs}) {
  const child = spawnImpl(dockerBinary, args, {env, stdio, windowsHide: true});
  let stderrBytes = 0;
  const stderrChunks = [];
  child.stderr?.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes >= STDERR_CAPTURE_LIMIT) return;
    const remaining = STDERR_CAPTURE_LIMIT - stderrBytes;
    const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
    stderrChunks.push(slice);
    stderrBytes += slice.length;
  });
  let spawnError = null;
  let timeoutError = null;
  let killTimer;
  const timer = timeoutMs > 0 ? setTimeout(() => {
    timeoutError = Object.assign(new Error('ETIMEDOUT'), {code: 'ETIMEDOUT'});
    try {child.kill('SIGTERM');} catch {}
    killTimer = setTimeout(() => {try {child.kill('SIGKILL');} catch {}}, 5_000);
    killTimer.unref?.();
  }, timeoutMs) : null;
  timer?.unref?.();

  let closed = false;
  const exitPromise = new Promise(resolve => {
    child.once('error', error => {spawnError = error;});
    child.once('close', (status, signal) => {
      closed = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({status, signal, error: spawnError ?? timeoutError, stderr: Buffer.concat(stderrChunks)});
    });
  });

  const stop = () => {
    if (closed) return;
    try {child.kill('SIGTERM');} catch {}
  };
  return {child, exitPromise, stop, isClosed: () => closed};
}

// Constant program; all connection credentials and SQL arrive on stdin. Never
// interpolate them in command arguments or surface PostgreSQL diagnostics.
export const SQL_PROGRAM = `const postgres=require('/app/apps/scheduler/node_modules/postgres');
(async()=>{let raw='';for await(const b of process.stdin){raw+=b;if(raw.length>33554432)throw Error();}
const {connection,sql}=JSON.parse(raw);const db=postgres({...connection,max:1,connect_timeout:10,onnotice:()=>{}});
try{const result=await db.unsafe(sql).simple();const sets=Array.isArray(result[0])?result:[result];
const rows=[...sets].reverse().find(x=>x.length)||[];process.stdout.write(JSON.stringify(rows));}
finally{await db.end({timeout:5});}})().catch(()=>{process.stderr.write('maintenance SQL failed');process.exitCode=1;});`;
export function createMaintenanceTransport({
  compose,
  commandEnv,
  run: injectedRun,
  spawn: injectedSpawn,
  dockerBinary = 'docker',
  archiveTimeoutMs = DEFAULT_ARCHIVE_STREAM_TIMEOUT_MS,
}) {
  const spawnImpl = injectedSpawn ?? spawn;
  const run = injectedRun ?? ((args, input, env = commandEnv, allowed = [0], timeoutMs = 600_000) => {
    const result = spawnSync(dockerBinary, args, {input, env, maxBuffer: STDOUT_LIMIT, timeout: Math.min(timeoutMs, 600_000)});
    const allowStdinEarlyClose = input != null && args.includes('pg_restore') && args.includes('--list');
    if (isRunFailure(result, allowed, {allowStdinEarlyClose})) throw new Error(runFailureMessage(args, result));
    return allowed.length > 1 ? {stdout: result.stdout, status: result.status} : result.stdout;
  });
  const dc = (args, input, env = commandEnv) => run([...compose, ...args], input, env);
  const pgContainer = remainingMs => {
    const id = run([...compose, 'ps', '-q', 'postgres'], undefined, commandEnv, [0], remainingMs?.()).toString().trim();
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error('expected one running PostgreSQL container');
    return id;
  };
  const invoke = ({image, connection, args, payload, allowed = [0], remainingMs}) => {
    const container = pgContainer(remainingMs);
    const input = JSON.stringify({...payload, connection: {host: '127.0.0.1', port: 5432, ...connection}});
    return run(['run', '--rm', '-i', '--network', `container:${container}`, '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=512m', '--entrypoint=node', image, ...args],
      input, commandEnv, allowed, remainingMs?.());
  };
  const rows = async ({image, role, password, database, port = 5432, sql, remainingMs}) => {
    const output = invoke({image, connection: {username: role, password, database, port}, args: ['-e', SQL_PROGRAM], payload: {sql}, remainingMs});
    const value = JSON.parse(output.toString());
    if (!Array.isArray(value)) throw new Error('invalid maintenance SQL response');
    return value;
  };
  const archiveArgs = ({action, role, database, port = 5432}) => [
    'exec', '-i', '-e', 'PGPASSWORD', pgContainer(), action,
    '-h', '127.0.0.1', '-p', String(port), '-U', role, '-d', database,
    ...(action === 'pg_dump' ? ['-Fc'] : ['--exit-on-error', '--no-owner', '--no-privileges']),
  ];
  const dumpArchiveToFile = async ({role, password, database, port = 5432, filePath}) => {
    const args = archiveArgs({action: 'pg_dump', role, database, port});
    const env = {...commandEnv, PGPASSWORD: password};
    if (injectedRun && !injectedSpawn) {
      const raw = injectedRun(args, undefined, env);
      const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (buffer.length <= 5 || buffer.subarray(0, 5).toString('ascii') !== 'PGDMP') {
        throw new Error('backup is not a nonempty PostgreSQL custom archive');
      }
      return withPrivateWriteStream(filePath, async privateSink => {
        const hash = createHash('sha256');
        let compressedBytes = 0;
        const compressedHasher = new Transform({
          transform(chunk, _encoding, callback) {
            compressedBytes += chunk.length;
            hash.update(chunk);
            callback(null, chunk);
          },
        });
        await pipeline(Readable.from([buffer]), createGzip(), compressedHasher, privateSink);
        return {sha256: hash.digest('hex'), bytes: compressedBytes, uncompressedBytes: buffer.length};
      });
    }
    return withPrivateWriteStream(filePath, async privateSink => {
      const proc = spawnStreamingDocker(spawnImpl, dockerBinary, args, {env, stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: archiveTimeoutMs});
      const magic = [];
      let uncompressedBytes = 0;
      let compressedBytes = 0;
      const hash = createHash('sha256');
      const pgdmpInspector = new Transform({
        transform(chunk, _encoding, callback) {
          uncompressedBytes += chunk.length;
          if (magic.length < 5) {
            const needed = 5 - magic.length;
            for (let i = 0; i < Math.min(needed, chunk.length); i++) magic.push(chunk[i]);
            if (magic.length === 5 && Buffer.from(magic).toString('ascii') !== 'PGDMP') {
              callback(new Error('backup is not a nonempty PostgreSQL custom archive'));
              return;
            }
          }
          callback(null, chunk);
        },
      });
      const compressedHasher = new Transform({
        transform(chunk, _encoding, callback) {
          compressedBytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      let streamError = null;
      let stoppedByStream = false;
      try {
        await pipeline(proc.child.stdout, pgdmpInspector, createGzip(), compressedHasher, privateSink);
      } catch (error) {
        streamError = error;
        if (!proc.isClosed()) {
          stoppedByStream = true;
          proc.stop();
        }
      }
      const exitResult = await proc.exitPromise;
      if (!stoppedByStream && isRunFailure(exitResult, [0])) throw new Error(runFailureMessage(args, exitResult));
      if (streamError) throw streamError;
      if (isRunFailure(exitResult, [0])) throw new Error(runFailureMessage(args, exitResult));
      if (uncompressedBytes <= 5 || Buffer.from(magic).toString('ascii') !== 'PGDMP') {
        throw new Error('backup is not a nonempty PostgreSQL custom archive');
      }
      if (compressedBytes === 0) throw new Error('empty backup');
      return {sha256: hash.digest('hex'), bytes: compressedBytes, uncompressedBytes};
    });
  };
  const consumeArchiveFile = async ({args, env, filePath, expectedHash, captureStdout}) => {
    await assertPrivateFile(filePath);
    if (injectedRun && !injectedSpawn) {
      const chunks = [];
      const collector = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          callback();
        },
      });
      const verified = await streamVerifiedBackupFile(filePath, {expectedHash, sink: collector});
      const out = injectedRun(args, Buffer.concat(chunks), env);
      return {
        stdout: captureStdout ? out.toString() : '',
        sha256: verified.hash,
        bytes: verified.bytes,
        uncompressedBytes: verified.uncompressedBytes,
      };
    }
    const proc = spawnStreamingDocker(spawnImpl, dockerBinary, args, {env, stdio: ['pipe', 'pipe', 'pipe'], timeoutMs: archiveTimeoutMs});
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    const stdoutChunks = [];
    if (captureStdout) {
      proc.child.stdout?.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stdoutBytes += buf.length;
        if (stdoutBytes <= LIST_STDOUT_LIMIT) stdoutChunks.push(buf);
        else stdoutOverflow = true;
      });
    } else {
      proc.child.stdout?.resume();
    }
    const abortController = new AbortController();
    let streamFailedFirst = false;
    let childFailedFirst = false;
    const exitWatch = proc.exitPromise.then(exitResult => {
      if (isRunFailure(exitResult, [0]) && !streamFailedFirst) {
        childFailedFirst = true;
        abortController.abort(new Error(runFailureMessage(args, exitResult)));
      }
      return exitResult;
    });
    const streamWatch = streamVerifiedBackupFile(filePath, {
      expectedHash,
      sink: proc.child.stdin,
      allowSinkEarlyClose: args.includes('--list'),
      signal: abortController.signal,
    }).catch(error => {
      // 消费方断开时等退出码，保留 pg_restore 自身的失败原因。
      if (!childFailedFirst && !['EPIPE', 'ECONNRESET'].includes(error?.code)) {
        streamFailedFirst = true;
        proc.stop();
      }
      throw error;
    });
    const [streamResult, exitResult] = await Promise.allSettled([streamWatch, exitWatch]);
    const exit = exitResult.status === 'fulfilled' ? exitResult.value : {status: null, error: exitResult.reason};
    if (streamResult.status === 'rejected' && !childFailedFirst) throw streamResult.reason;
    if (isRunFailure(exit, [0])) throw new Error(runFailureMessage(args, exit));
    if (streamResult.status === 'rejected') throw streamResult.reason;
    if (stdoutOverflow) throw new Error('backup archive listing exceeded limit');
    return {
      stdout: captureStdout ? Buffer.concat(stdoutChunks).toString('utf8') : '',
      sha256: streamResult.value.hash,
      bytes: streamResult.value.bytes,
      uncompressedBytes: streamResult.value.uncompressedBytes,
    };
  };
  const listArchiveFile = ({filePath, expectedHash}) => consumeArchiveFile({
    args: ['exec', '-i', pgContainer(), 'pg_restore', '--list'],
    env: commandEnv,
    filePath,
    expectedHash,
    captureStdout: true,
  });
  const restoreArchiveFile = ({role, password, database, port = 5432, filePath, expectedHash}) => consumeArchiveFile({
    args: archiveArgs({action: 'pg_restore', role, database, port}),
    env: {...commandEnv, PGPASSWORD: password},
    filePath,
    expectedHash,
    captureStdout: false,
  });
  return {run, dc, pgContainer, rows,
    scalar: async input => Object.values((await rows(input))[0] ?? {})[0],
    schema: async ({image, role, password, database, port = 5432, ...payload}) => {
      const result = invoke({image, connection: {username: role, password, database, port}, args: ['/app/apps/scheduler/dist/platform-upgrade-schema-cli.js'], payload: {schema: 'deepsonar.schema-upgrade/v1', ...payload}, allowed: [0, 1]});
      const value = JSON.parse((result.stdout ?? result).toString());
      if (value.schema !== 'deepsonar.schema-upgrade-result/v1' || typeof value.ok !== 'boolean' || (result.status !== undefined && result.status !== (value.ok ? 0 : 1))) throw new Error('invalid schema CLI response');
      return value;
    },
    archive: ({action, role, password, database, port = 5432, input}) => run(archiveArgs({action, role, database, port}), input, {...commandEnv, PGPASSWORD: password}),
    dumpArchiveToFile,
    listArchiveFile,
    restoreArchiveFile,
  };
}

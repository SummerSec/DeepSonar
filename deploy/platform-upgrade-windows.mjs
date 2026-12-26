import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {win32} from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {Writable} from 'node:stream';
import {finished} from 'node:stream/promises';

const script = fileURLToPath(new URL('./platform-upgrade-windows.ps1', import.meta.url));
const leases = new AsyncLocalStorage();
const DEFAULT_POWERSHELL = () => win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const WINDOWS_STREAM_CHUNK_LIMIT = 4 * 1024 * 1024;
const WINDOWS_STREAM_STDOUT_LIMIT = 65_536;
const WINDOWS_STREAM_FINALIZE_TIMEOUT_MS = 120_000;
const WINDOWS_STREAM_ABORT_GRACE_MS = 15_000;

function parseWindowsBridgeReply(stdoutText, {error, signal, status}) {
  let value;
  try {value = JSON.parse(stdoutText);} catch {throw new Error('Windows upgrade backend failed; private diagnostics suppressed');}
  if (error || signal || status !== 0 || value?.ok !== true) {
    if (value?.code === 'WINDOWS_UPGRADE_LOCK_BUSY') throw new Error('another upgrade process holds the deployment lock');
    throw new Error('Windows upgrade backend failed; private diagnostics suppressed');
  }
  return value;
}

/** Fixed script and bounded stdin. Never forward native/PowerShell diagnostics:
 * write/read operations carry private recovery bytes in memory only. */
export function windowsUpgradeOperation(request, {run = spawnSync, executable = DEFAULT_POWERSHELL()} = {}) {
  const lease = leases.getStore();
  if (lease?.closed && request.action !== 'release') throw new Error('Windows upgrade lock scope already closed');
  if (lease && !['acquire', 'release'].includes(request.action)) request = {...request, lock_lease: lease};
  const result = run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    input: JSON.stringify(request), encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 768 * 1024 * 1024,
  });
  return parseWindowsBridgeReply(result.stdout, result);
}

/**
 * Stream arbitrary-size binary data into a Windows private NTFS file without
 * Base64/JSON buffering. Protocol on stdin:
 *   1. Single UTF-8 JSON header line terminated by `\n` (action, path, lock_lease).
 *   2. Repeating binary frames: `[uint32be length][raw bytes]`.
 *   3. Explicit 4-byte zero frame (`0x00000000`) immediately followed by EOF to commit.
 * Any premature EOF or error aborts without renaming the staging file into `path`.
 */
export async function windowsUpgradeWriteStream(
  path,
  writer,
  {
    spawnImpl = spawn,
    executable = DEFAULT_POWERSHELL(),
    finalizeTimeoutMs = WINDOWS_STREAM_FINALIZE_TIMEOUT_MS,
    abortGraceMs = WINDOWS_STREAM_ABORT_GRACE_MS,
  } = {},
) {
  const lease = leases.getStore();
  if (lease?.closed) throw new Error('Windows upgrade lock scope already closed');
  const header = {action: 'write_stream', path, ...(lease ? {lock_lease: lease} : {})};
  const child = spawnImpl(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-StreamWrite'],
    {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true},
  );
  let stdoutBytes = 0;
  let stdoutOverflow = false;
  const stdoutChunks = [];
  child.stdout?.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stdoutBytes += buf.length;
    if (stdoutBytes <= WINDOWS_STREAM_STDOUT_LIMIT) stdoutChunks.push(buf);
    else stdoutOverflow = true;
  });
  // Drain stderr without ever surfacing private paths or PowerShell diagnostics.
  child.stderr?.resume();

  let spawnError = null;
  let stdinError = null;
  let childClosed = false;
  const exitPromise = new Promise(resolve => {
    child.once('error', error => {spawnError = error;});
    child.once('close', (status, signal) => {
      childClosed = true;
      resolve({status, signal, error: spawnError});
    });
  });
  child.stdin?.on('error', error => {stdinError = error;});

  const makeBackendError = async () => {
    const exit = await Promise.race([
      exitPromise,
      new Promise(resolve => setTimeout(() => resolve({status: null, signal: null, error: spawnError ?? stdinError}), Math.min(abortGraceMs, 5_000))),
    ]);
    if (stdoutOverflow) return new Error('Windows upgrade backend failed; private diagnostics suppressed');
    try {
      parseWindowsBridgeReply(Buffer.concat(stdoutChunks).toString('utf8'), exit);
    } catch (error) {
      return error;
    }
    return new Error('Windows upgrade backend failed; private diagnostics suppressed');
  };

  const writeRaw = async buffer => {
    if (!child.stdin || childClosed || stdinError || spawnError) throw await makeBackendError();
    if (child.stdin.write(buffer)) return;
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        child.stdin.off('drain', onDrain);
        child.stdin.off('error', onFail);
        child.stdin.off('close', onFail);
        child.off('close', onFail);
        child.off('error', onFail);
      };
      const onDrain = () => {cleanup(); resolve();};
      const onFail = () => {cleanup(); makeBackendError().then(reject);};
      child.stdin.once('drain', onDrain);
      child.stdin.once('error', onFail);
      child.stdin.once('close', onFail);
      child.once('close', onFail);
      child.once('error', onFail);
    });
  };

  let backendFailed = null;
  const sink = new Writable({
    write(chunk, encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      (async () => {
        for (let offset = 0; offset < buffer.length; offset += WINDOWS_STREAM_CHUNK_LIMIT) {
          const slice = buffer.subarray(offset, Math.min(offset + WINDOWS_STREAM_CHUNK_LIMIT, buffer.length));
          if (!slice.length) continue;
          const lengthHeader = Buffer.allocUnsafe(4);
          lengthHeader.writeUInt32BE(slice.length, 0);
          await writeRaw(lengthHeader);
          await writeRaw(slice);
        }
      })().then(() => callback(), error => {
        backendFailed = error;
        callback(error);
      });
    },
  });

  let committed = false;
  try {
    await writeRaw(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'));
    const result = await writer(sink);
    if (!sink.writableEnded) {
      await new Promise((resolve, reject) => {
        sink.once('error', reject);
        sink.end(() => resolve());
      });
    } else if (!sink.writableFinished) {
      await finished(sink);
    }
    if (lease?.closed) throw new Error('Windows upgrade lock scope already closed');
    await writeRaw(Buffer.alloc(4));
    child.stdin.end();
    let timer;
    const exit = await Promise.race([
      exitPromise,
      new Promise(resolve => {
        timer = setTimeout(() => {
          try {child.kill();} catch {}
          resolve({status: null, signal: 'SIGKILL', error: new Error('timeout')});
        }, finalizeTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (stdoutOverflow) throw new Error('Windows upgrade backend failed; private diagnostics suppressed');
    parseWindowsBridgeReply(Buffer.concat(stdoutChunks).toString('utf8'), exit);
    committed = true;
    return result;
  } catch (error) {
    throw backendFailed ?? error;
  } finally {
    if (!committed) {
      sink.destroy();
      child.stdin?.destroy();
      if (!childClosed) {
        let timer;
        await Promise.race([
          exitPromise,
          new Promise(resolve => {
            timer = setTimeout(() => {
              try {child.kill();} catch {}
              resolve();
            }, abortGraceMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    }
  }
}

export async function withWindowsUpgradeLock(path, action, {operation = windowsUpgradeOperation, ownerPid = process.pid} = {}) {
  operation({action: 'directory', path: win32.dirname(path)});
  const lease = operation({action: 'acquire', path, owner_pid: ownerPid});
  if (!/^[1-9][0-9]*$/.test(lease.handle) || !/^[1-9][0-9]*$/.test(lease.owner_creation)) throw new Error('Windows lock transfer receipt invalid; stop this process before retrying');
  const context = {...lease, owner_pid: ownerPid, closed: false};
  return leases.run(context, async () => {
    try {return await action();}
    finally {
      context.closed = true;
      // CLOSE_SOURCE is deliberately never retried, including an uncertain reply.
      operation({action: 'release', owner_pid: ownerPid, handle: lease.handle, owner_creation: lease.owner_creation});
    }
  });
}

export function assertWindowsPrivateFile(path) {windowsUpgradeOperation({action: 'assert_private', path});}
export function readWindowsPrivateBytes(path) {
  const result = windowsUpgradeOperation({action: 'read', path});
  if (result.contents_base64 === null) return null;
  if (typeof result.contents_base64 !== 'string') throw new Error('Windows private-file response invalid');
  return Buffer.from(result.contents_base64, 'base64');
}

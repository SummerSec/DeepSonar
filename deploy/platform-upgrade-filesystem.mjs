import {open, rename, mkdir, chmod, readFile, lstat, rm} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {dirname} from 'node:path';
import {Writable} from 'node:stream';
import {finished} from 'node:stream/promises';
import {windowsUpgradeOperation, windowsUpgradeWriteStream, assertWindowsPrivateFile, readWindowsPrivateBytes} from './platform-upgrade-windows.mjs';

export const WINDOWS_INLINE_WRITE_LIMIT = 8 * 1024 * 1024;
const WRITE_SLICE_BYTES = 1024 * 1024;

export async function ensurePrivateDirectory(path) {
  if (process.platform === 'win32') {windowsUpgradeOperation({action: 'directory', path});return;}
  await mkdir(path, {recursive: true, mode: 0o700});
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('private directory must not be a symlink');
  await chmod(path, 0o700);
}

export async function assertDirectoryDurability(path) {
  if (process.platform === 'win32') {windowsUpgradeOperation({action: 'probe', path}); return;}
  let handle;
  try {handle = await open(path, 'r'); await handle.sync();}
  catch {throw new Error('HOST_DIRECTORY_DURABILITY_UNSUPPORTED: directory fsync is required before maintenance');}
  finally {await handle?.close();}
}

export async function durableRename(source, target) {
  if (process.platform === 'win32') {windowsUpgradeOperation({action: 'rename', source, target}); return;}
  if (dirname(source) !== dirname(target)) throw new Error('durable rename requires the same directory');
  await rename(source, target);
  const directory = await open(dirname(target), 'r');
  try {await directory.sync();} finally {await directory.close();}
}

async function writeBufferToSink(sink, buffer) {
  for (let offset = 0; offset < buffer.length; offset += WRITE_SLICE_BYTES) {
    const slice = buffer.subarray(offset, Math.min(offset + WRITE_SLICE_BYTES, buffer.length));
    if (!sink.write(slice)) {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          sink.off('drain', onDrain);
          sink.off('error', onError);
          sink.off('close', onClose);
        };
        const onDrain = () => {cleanup(); resolve();};
        const onError = error => {cleanup(); reject(error);};
        const onClose = () => {cleanup(); reject(new Error('private write stream closed unexpectedly'));};
        sink.once('drain', onDrain);
        sink.once('error', onError);
        sink.once('close', onClose);
      });
    }
  }
}

export async function withPrivateWriteStream(path, writer, options = {}) {
  if (process.platform === 'win32') {
    return windowsUpgradeWriteStream(path, writer, options);
  }
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  let closed = false;
  let committed = false;
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    await file.close();
  };
  const sink = new Writable({
    write(chunk, encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      (async () => {
        let offset = 0;
        while (offset < buffer.length) {
          const {bytesWritten} = await file.write(buffer, offset, buffer.length - offset);
          if (bytesWritten <= 0) throw new Error('short write to private recovery file');
          offset += bytesWritten;
        }
      })().then(() => callback(), error => callback(error));
    },
  });
  try {
    const result = await writer(sink);
    if (!sink.writableEnded) {
      await new Promise((resolve, reject) => {
        sink.once('error', reject);
        sink.end(() => resolve());
      });
    } else if (!sink.writableFinished) {
      await finished(sink);
    }
    await file.sync();
    await closeHandle();
    await durableRename(temporary, path);
    await chmod(path, 0o600);
    committed = true;
    return result;
  } finally {
    if (!committed) {
      sink.destroy();
      try {await closeHandle();} catch {}
      try {await rm(temporary, {force: true});} catch {}
    }
  }
}

export async function durablePrivateWrite(path, contents) {
  if (process.platform === 'win32') {
    const buffer = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
    if (buffer.length > WINDOWS_INLINE_WRITE_LIMIT) {
      await withPrivateWriteStream(path, sink => writeBufferToSink(sink, buffer));
      return;
    }
    windowsUpgradeOperation({action: 'write', path, contents_base64: buffer.toString('base64')});
    return;
  }
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  let closed = false;
  let committed = false;
  try {
    await file.writeFile(contents);
    await file.sync();
    closed = true;
    await file.close();
    await durableRename(temporary, path);
    await chmod(path, 0o600);
    committed = true;
  } finally {
    if (!closed) await file.close().catch(() => {});
    if (!committed) await rm(temporary, {force: true}).catch(() => {});
  }
}

/** Metadata only. Windows checks the actual file handle's protected owner DACL. */
export async function assertPrivateFile(path) {
  if (process.platform === 'win32') {assertWindowsPrivateFile(path); return;}
  const info = await lstat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('private recovery file has unsafe permissions');
}

export async function readPrivateJson(path) {
  if (process.platform === 'win32') {
    const bytes = readWindowsPrivateBytes(path);
    if (bytes === null) return null;
    try {return JSON.parse(bytes.toString('utf8'));}
    catch {throw new Error('private recovery JSON is invalid');}
    finally {bytes.fill(0);}
  }
  try {await assertPrivateFile(path);return JSON.parse(await readFile(path, 'utf8'));}
  catch (error) {if (error.code === 'ENOENT') return null;throw error;}
}

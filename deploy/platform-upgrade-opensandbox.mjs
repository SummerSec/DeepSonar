import {createHash, randomBytes} from 'node:crypto';
import {createReadStream, lstatSync, readFileSync} from 'node:fs';
import {chmod, lstat, open, readFile, rename, unlink} from 'node:fs/promises';
import {dirname, resolve, win32} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {resolveComposeEnvironment} from './platform-upgrade-preflight.mjs';
import {withPrivateWriteStream} from './platform-upgrade-filesystem.mjs';
import {isRunFailure, runFailureMessage, spawnStreamingDocker} from './platform-upgrade-maintenance-transport.mjs';
import {verifyOpenSandboxReleaseImagesAsync} from '../agent-harness/check-platform-release.mjs';
import {inspectRuntimeManifestAsync} from '../agent-harness/runtime-platform-manifests.mjs';

export const OPENSANDBOX_ENV_KEY = 'OPENSANDBOX_SERVER_IMAGE';
export const OFFICIAL_OPENSANDBOX_SERVER_RE = /^docker\.io\/opensandbox\/server@sha256:[a-f0-9]{64}$/;
export const OFFICIAL_OPENSANDBOX_EXECD_RE = /^docker\.io\/opensandbox\/execd@sha256:[a-f0-9]{64}$/;
export const OFFICIAL_OPENSANDBOX_EGRESS_RE =
  /^(?:docker\.io\/opensandbox\/egress|ghcr\.io\/summersec\/deepsonar-egress)@sha256:[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const OPENSANDBOX_DATA_DESTINATION = '/var/lib/opensandbox';
const OPENSANDBOX_CONFIG_DESTINATION = '/etc/opensandbox/config.toml';
const OPENSANDBOX_CONFIG_MAX_BYTES = 1024 * 1024;
const OPENSANDBOX_PYTHON = '/app/.venv/bin/python3';
const OPENSANDBOX_HEALTH_SCRIPT = '/etc/opensandbox/management-health.py';
const DEFAULT_READY_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;

const TARGET_OPENSANDBOX_PINS_PROGRAM =
  "import('/app/packages/runtime-sandbox/dist/opensandbox-version.js').then(m=>{if(typeof m.OPENSANDBOX_SERVER_IMAGE!=='string'||typeof m.OPENSANDBOX_EXECD_IMAGE!=='string'||typeof m.OPENSANDBOX_EGRESS_IMAGE!=='string')process.exit(1);process.stdout.write(JSON.stringify({serverImage:m.OPENSANDBOX_SERVER_IMAGE,execdImage:m.OPENSANDBOX_EXECD_IMAGE,egressImage:m.OPENSANDBOX_EGRESS_IMAGE}));}).catch(()=>process.exit(1));";

// Reads raw /etc/opensandbox/config.toml bytes using Python 3 stdlib only (no tomllib,
// so OpenSandbox Server 1.3.0 on Python 3.10 and 1.3.1+ both work). TOML parsing and
// digest validation happen once in Node via parseLiveOpenSandboxConfigOutput.
export const EGRESS_CONFIG_CHECK_PY = `import base64, hashlib, json
MAX_BYTES = 1048576
with open("/etc/opensandbox/config.toml", "rb") as fh:
    raw = fh.read(MAX_BYTES + 1)
if len(raw) == 0 or len(raw) > MAX_BYTES:
    raise SystemExit(1)
print(json.dumps({
    "sha256": hashlib.sha256(raw).hexdigest(),
    "bytes_base64": base64.b64encode(raw).decode("ascii"),
}))`;

// Same authenticated loopback List contract as deploy/opensandbox/management-health.py.
// Prints only a sanitized active count or a fixed error code; never emits secrets or bodies.
export const ACTIVE_SANDBOX_CHECK_PY = `import json, os, urllib.request
MAX_BYTES = 262144
MAX_PAGES = 50
TERMINAL = {"Terminated", "Failed"}
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None
def check():
    key = os.environ.get("OPENSANDBOX_SERVER_API_KEY", "")
    if not key.strip():
        print("OPENSANDBOX_MANAGEMENT_KEY_MISSING")
        return 1
    try:
        port = int(os.environ.get("OPENSANDBOX_PROBE_PORT", "8080"))
        if not 1 <= port <= 65535:
            raise ValueError("invalid port")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        active = 0
        page = 1
        while True:
            url = f"http://127.0.0.1:{port}/v1/sandboxes?page={page}&pageSize=100"
            req = urllib.request.Request(url, headers={"OPEN-SANDBOX-API-KEY": key}, method="GET")
            with opener.open(req, timeout=5) as resp:
                raw = resp.read(MAX_BYTES + 1)
                if resp.status != 200 or len(raw) > MAX_BYTES:
                    raise ValueError("invalid response")
                payload = json.loads(raw)
            items = payload.get("items") if isinstance(payload, dict) else None
            if not isinstance(items, list):
                raise ValueError("invalid items")
            for item in items:
                status = item.get("status") if isinstance(item, dict) else None
                state = status.get("state") if isinstance(status, dict) else None
                if state not in TERMINAL:
                    active += 1
            pagination = payload.get("pagination") if isinstance(payload, dict) else None
            has_next = isinstance(pagination, dict) and pagination.get("hasNextPage") is True
            if not has_next:
                break
            page += 1
            if page > MAX_PAGES:
                print("OPENSANDBOX_SANDBOX_LIST_EXCEEDED")
                return 1
        print(json.dumps({"ok": True, "active": active}))
        return 0
    except Exception:
        print("OPENSANDBOX_ACTIVE_CHECK_UNAVAILABLE")
        return 1
raise SystemExit(check())`;

// Staged, SQLite-verified restore executed inside the rollback OpenSandbox image.
// Extracts into a sibling staging directory on the target volume first, verifies real disk write
// capability and SQLite PRAGMA integrity_check before touching any live file, then moves entries
// on the same filesystem. If cutover fails and any reverse-move fails, keeps .deepsonar-restore-prev-*
// intact so original bytes stay recoverable and subsequent attempts fail closed. Never leaks secrets.
export const STAGED_RESTORE_PY = `import json, os, secrets, shutil, sqlite3, sys, tarfile, urllib.parse
STAGE_PREFIX = ".deepsonar-restore-stage-"
PREV_PREFIX = ".deepsonar-restore-prev-"
SQLITE_MAGIC = b"SQLite format 3\\x00"
SQLITE_EXTS = (".db", ".sqlite", ".sqlite3")

def fail(code):
    print(code)
    return 1

def fsync_dir(path):
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass

def is_sqlite_candidate(full_path, name):
    lower = name.lower()
    if lower.endswith(("-wal", "-shm", "-journal")):
        return False
    if lower.endswith(SQLITE_EXTS):
        return True
    try:
        with open(full_path, "rb") as fh:
            return fh.read(len(SQLITE_MAGIC)) == SQLITE_MAGIC
    except OSError:
        return False

def verify_sqlite_files(stage_dir):
    verified = 0
    for root, _dirs, files in os.walk(stage_dir):
        for name in sorted(files):
            full_path = os.path.join(root, name)
            if not is_sqlite_candidate(full_path, name):
                continue
            with open(full_path, "rb") as fh:
                header = fh.read(len(SQLITE_MAGIC))
            if header != SQLITE_MAGIC:
                raise ValueError("invalid sqlite header")
            if os.path.exists(full_path + "-wal"):
                conn = sqlite3.connect(full_path)
            else:
                uri = f"file:{urllib.parse.quote(full_path)}?mode=ro"
                conn = sqlite3.connect(uri, uri=True)
            try:
                rows = conn.execute("PRAGMA integrity_check").fetchall()
                if rows != [("ok",)]:
                    raise ValueError("sqlite integrity check failed")
                conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
            finally:
                conn.close()
            verified += 1
    return verified

def restore():
    target_dir = os.environ.get("OPENSANDBOX_RESTORE_DIR", "/opensandbox-data")
    if not os.path.isdir(target_dir) or os.path.islink(target_dir):
        return fail("OPENSANDBOX_RESTORE_TARGET_INVALID")
    target_real = os.path.realpath(target_dir)
    existing_entries = os.listdir(target_real)
    if any(name.startswith(PREV_PREFIX) for name in existing_entries):
        return fail("OPENSANDBOX_PRIOR_RESTORE_INCOMPLETE")
    # Stale pre-cutover staging directories never mutated live files; clear before retrying.
    for name in list(existing_entries):
        if name.startswith(STAGE_PREFIX):
            shutil.rmtree(os.path.join(target_real, name))
            existing_entries.remove(name)
    nonce = secrets.token_hex(8)
    stage_name = STAGE_PREFIX + nonce
    prev_name = PREV_PREFIX + nonce
    stage_dir = os.path.join(target_real, stage_name)
    prev_dir = os.path.join(target_real, prev_name)
    try:
        os.mkdir(stage_dir, 0o700)
        stage_real = os.path.realpath(stage_dir)
        member_count = 0
        with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as tar:
            for member in tar:
                raw_name = member.name
                if raw_name.startswith("/") or "\\\\" in raw_name:
                    raise ValueError("unsafe path")
                rel = os.path.normpath(raw_name)
                if rel == ".":
                    member_count += 1
                    continue
                parts = rel.split(os.sep)
                if rel.startswith("..") or os.path.isabs(rel) or ".." in parts:
                    raise ValueError("unsafe path")
                if parts[0].startswith(STAGE_PREFIX) or parts[0].startswith(PREV_PREFIX):
                    raise ValueError("reserved entry")
                if member.issym() or member.islnk() or member.isdev():
                    raise ValueError("unsupported member type")
                dest = os.path.realpath(os.path.join(stage_real, rel))
                if dest != stage_real and not dest.startswith(stage_real + os.sep):
                    raise ValueError("path escape")
                if member.isdir():
                    os.makedirs(dest, exist_ok=True)
                    os.chmod(dest, member.mode & 0o777)
                    member_count += 1
                elif member.isfile():
                    os.makedirs(os.path.dirname(dest), exist_ok=True)
                    src = tar.extractfile(member)
                    if src is None:
                        raise ValueError("unreadable member")
                    with open(dest, "wb") as out:
                        shutil.copyfileobj(src, out)
                        out.flush()
                        os.fsync(out.fileno())
                    os.chmod(dest, member.mode & 0o777)
                    member_count += 1
                else:
                    raise ValueError("unsupported member type")
        if member_count == 0:
            raise ValueError("empty archive")
        fsync_dir(stage_real)
    except Exception:
        shutil.rmtree(stage_dir, ignore_errors=True)
        return fail("OPENSANDBOX_RESTORE_STAGE_FAILED")
    try:
        sqlite_verified = verify_sqlite_files(stage_dir)
    except Exception:
        shutil.rmtree(stage_dir, ignore_errors=True)
        return fail("OPENSANDBOX_RESTORE_SQLITE_INVALID")
    moved_to_prev = []
    moved_to_live = []
    try:
        os.mkdir(prev_dir, 0o700)
        for name in existing_entries:
            os.replace(os.path.join(target_real, name), os.path.join(prev_dir, name))
            moved_to_prev.append(name)
        for name in os.listdir(stage_dir):
            os.replace(os.path.join(stage_dir, name), os.path.join(target_real, name))
            moved_to_live.append(name)
        fsync_dir(target_real)
    except Exception:
        rollback_ok = True
        for name in moved_to_live:
            live_path = os.path.join(target_real, name)
            try:
                if os.path.isdir(live_path) and not os.path.islink(live_path):
                    shutil.rmtree(live_path)
                elif os.path.lexists(live_path):
                    os.unlink(live_path)
            except OSError:
                rollback_ok = False
        for name in reversed(moved_to_prev):
            prev_path = os.path.join(prev_dir, name)
            live_path = os.path.join(target_real, name)
            if not os.path.lexists(prev_path):
                continue
            try:
                os.replace(prev_path, live_path)
            except OSError:
                rollback_ok = False
        shutil.rmtree(stage_dir, ignore_errors=True)
        # Never rmtree(prev_dir) on error: only rmdir when every original entry is confirmed moved back.
        prev_empty = False
        if rollback_ok and os.path.isdir(prev_dir):
            try:
                if len(os.listdir(prev_dir)) == 0:
                    os.rmdir(prev_dir)
                    prev_empty = True
            except OSError:
                prev_empty = False
        fsync_dir(target_real)
        if not rollback_ok or not prev_empty:
            return fail("OPENSANDBOX_RESTORE_SWAP_INCOMPLETE")
        return fail("OPENSANDBOX_RESTORE_SWAP_FAILED")
    shutil.rmtree(stage_dir, ignore_errors=True)
    shutil.rmtree(prev_dir, ignore_errors=True)
    fsync_dir(target_real)
    print(json.dumps({"restored": True, "sqlite_verified": sqlite_verified}))
    return 0

raise SystemExit(restore())`;

const sha256 = value => createHash('sha256').update(value).digest('hex');

export const isOfficialOpenSandboxServerImage = value =>
  typeof value === 'string' && OFFICIAL_OPENSANDBOX_SERVER_RE.test(value);

export const isOfficialOpenSandboxExecdImage = value =>
  typeof value === 'string' && OFFICIAL_OPENSANDBOX_EXECD_RE.test(value);

export const isOfficialOpenSandboxEgressImage = value =>
  typeof value === 'string' && OFFICIAL_OPENSANDBOX_EGRESS_RE.test(value);

export function parseTomlSectionImage(tomlText, sectionName, keyName) {
  const lines = String(tomlText ?? '').split(/\r?\n/);
  const keyPrefixRe = new RegExp(`^\\s*${keyName}\\s*=`);
  const assignRe = new RegExp(`^\\s*${keyName}\\s*=\\s*"([^"\\r\\n]+)"\\s*(?:#.*)?$`);
  let section = null;
  let sectionCount = 0;
  let found = null;
  for (const line of lines) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      section = header[1].trim();
      if (section === sectionName) sectionCount += 1;
      continue;
    }
    if (section !== sectionName) continue;
    if (keyPrefixRe.test(line)) {
      const assign = line.match(assignRe);
      if (!assign || found !== null) {
        throw new Error(`OpenSandbox config.toml [${sectionName}].${keyName} is malformed or duplicated`);
      }
      found = assign[1].trim();
    }
  }
  if (sectionCount !== 1 || !found) {
    throw new Error(`OpenSandbox config.toml missing unique [${sectionName}].${keyName}`);
  }
  return found;
}

export function rewriteTomlSectionImage(tomlText, sectionName, keyName, nextImage) {
  parseTomlSectionImage(tomlText, sectionName, keyName);
  const eol = String(tomlText).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(tomlText).split(/\r?\n/);
  const keyPrefixRe = new RegExp(`^\\s*${keyName}\\s*=`);
  const assignRe = new RegExp(`^(\\s*${keyName}\\s*=\\s*")([^"\\r\\n]+)("(?:\\s*(?:#.*))?)$`);
  let section = null;
  let replaced = 0;
  const out = lines.map(line => {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      section = header[1].trim();
      return line;
    }
    if (section === sectionName && keyPrefixRe.test(line)) {
      const assign = line.match(assignRe);
      if (!assign) throw new Error(`OpenSandbox config.toml [${sectionName}].${keyName} is malformed`);
      replaced += 1;
      return `${assign[1]}${nextImage}${assign[3]}`;
    }
    return line;
  });
  if (replaced !== 1) throw new Error(`OpenSandbox config.toml [${sectionName}].${keyName} rewrite failed`);
  const updated = out.join(eol);
  if (parseTomlSectionImage(updated, sectionName, keyName) !== nextImage) {
    throw new Error(`OpenSandbox config.toml [${sectionName}].${keyName} verification failed`);
  }
  return updated;
}

export const parseOpenSandboxExecdImageFromToml = tomlText =>
  parseTomlSectionImage(tomlText, 'runtime', 'execd_image');

export const parseOpenSandboxEgressImageFromToml = tomlText =>
  parseTomlSectionImage(tomlText, 'egress', 'image');

export function rewriteOpenSandboxExecdImageInToml(tomlText, nextImage) {
  if (!isOfficialOpenSandboxExecdImage(nextImage)) {
    throw new Error('unsupported OpenSandbox execd image reference');
  }
  return rewriteTomlSectionImage(tomlText, 'runtime', 'execd_image', nextImage);
}

export function rewriteOpenSandboxEgressImageInToml(tomlText, nextImage) {
  if (!isOfficialOpenSandboxEgressImage(nextImage)) {
    throw new Error('unsupported OpenSandbox egress image reference');
  }
  return rewriteTomlSectionImage(tomlText, 'egress', 'image', nextImage);
}

export function rewriteOpenSandboxConfigImagesInToml(tomlText, {execdImage, egressImage} = {}) {
  let updated = String(tomlText ?? '');
  if (execdImage !== undefined) updated = rewriteOpenSandboxExecdImageInToml(updated, execdImage);
  if (egressImage !== undefined) updated = rewriteOpenSandboxEgressImageInToml(updated, egressImage);
  return updated;
}

function normalizeClientBindSource(source, platform = process.platform) {
  if (platform !== 'win32') return source;
  const match = /^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])\/(.*)$/i.exec(source);
  if (!match) return source;
  return win32.normalize(`${match[1].toUpperCase()}:\\${match[2]}`);
}

export function validateOpenSandboxConfigMount(mount, platform = process.platform) {
  if (!mount || typeof mount !== 'object' || mount.destination !== OPENSANDBOX_CONFIG_DESTINATION || mount.type !== 'bind') {
    throw new Error('OpenSandbox config.toml bind mount unavailable');
  }
  if (typeof mount.source !== 'string' || !mount.source || /[,\r\n\0]/.test(mount.source)) {
    throw new Error('OpenSandbox config.toml bind mount source unsupported');
  }
  return {
    type: 'bind',
    source: normalizeClientBindSource(mount.source, platform),
    destination: OPENSANDBOX_CONFIG_DESTINATION,
  };
}

function readHostOpenSandboxConfigBytesSync(configPath) {
  const info = lstatSync(configPath);
  if (info.isSymbolicLink() || !info.isFile() || info.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
    throw new Error('OpenSandbox config.toml host file is invalid or a symlink');
  }
  return readFileSync(configPath);
}

export function isManagedOpenSandboxConfigRewrite(sourceBytes, candidateBytes, {targetExecdImage, targetEgressImage} = {}) {
  if (!Buffer.isBuffer(sourceBytes) || !Buffer.isBuffer(candidateBytes)) return false;
  try {
    const sourceText = sourceBytes.toString('utf8');
    const candidateText = candidateBytes.toString('utf8');
    const sourceExecd = parseOpenSandboxExecdImageFromToml(sourceText);
    const sourceEgress = parseOpenSandboxEgressImageFromToml(sourceText);
    const candidateExecd = parseOpenSandboxExecdImageFromToml(candidateText);
    const candidateEgress = parseOpenSandboxEgressImageFromToml(candidateText);
    const execdAllowed = candidateExecd === sourceExecd
      || (isOfficialOpenSandboxExecdImage(targetExecdImage) && candidateExecd === targetExecdImage);
    const egressAllowed = candidateEgress === sourceEgress
      || (isOfficialOpenSandboxEgressImage(targetEgressImage) && candidateEgress === targetEgressImage);
    if (!execdAllowed || !egressAllowed) return false;
    const rewritten = rewriteOpenSandboxConfigImagesInToml(sourceText, {
      execdImage: candidateExecd,
      egressImage: candidateEgress,
    });
    return Buffer.from(rewritten, 'utf8').equals(candidateBytes);
  } catch {
    return false;
  }
}

async function atomicWriteRegularFile(targetPath, bytes) {
  const info = await lstat(targetPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('refusing to overwrite non-regular or symlinked OpenSandbox config.toml');
  }
  const mode = (info.mode & 0o777) || 0o644;
  const dir = dirname(targetPath);
  const tmp = resolve(dir, `.deepsonar-os-config-${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(tmp, 'wx', mode);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close();
  await chmod(tmp, mode);
  await rename(tmp, targetPath);
  try {
    const dirHandle = await open(dir, 'r');
    try { await dirHandle.sync(); } finally { await dirHandle.close(); }
  } catch { /* Best-effort directory fsync across filesystems. */ }
}

export function parseOpenSandboxEnvOverride(envContents) {
  const lines = String(envContents ?? '').split(/\r?\n/);
  const matches = lines.filter(line => /^\s*(?:export\s+)?OPENSANDBOX_SERVER_IMAGE(?:\s*[=:]|\s*$)/.test(line));
  if (matches.length > 1 || (matches.length === 1 && !matches[0].startsWith(`${OPENSANDBOX_ENV_KEY}=`))) {
    throw new Error('ambiguous deployment opensandbox configuration');
  }
  if (!matches.length) return {present: false, value: null, official: false};
  const value = matches[0].slice(OPENSANDBOX_ENV_KEY.length + 1);
  if (!value) return {present: false, value: null, official: false};
  return {present: true, value, official: isOfficialOpenSandboxServerImage(value)};
}

export function isManagedLocalOpenSandbox(composeConfig) {
  const services = composeConfig?.services;
  if (!services || typeof services !== 'object' || !services.opensandbox || typeof services.opensandbox !== 'object') {
    return false;
  }
  const env = resolveComposeEnvironment(services.scheduler?.environment);
  const agentMode = String(env.AGENT_MODE ?? '').trim().toLowerCase();
  if (agentMode === 'fake') return false;
  const provider = String(env.SANDBOX_PROVIDER ?? '').trim().toLowerCase();
  if (provider && provider !== 'opensandbox') return false;
  const k8s = String(env.OPEN_SANDBOX_KUBERNETES ?? '').trim().toLowerCase();
  if (k8s === '1' || k8s === 'true' || k8s === 'yes') return false;
  return true;
}

export function readTargetOpenSandboxPins({run, commandEnv, schedulerImage}) {
  const output = run([
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--entrypoint=node', schedulerImage, '-e', TARGET_OPENSANDBOX_PINS_PROGRAM,
  ], undefined, commandEnv);
  let parsed;
  try {
    parsed = JSON.parse(output.toString().trim());
  } catch {
    throw new Error('target OpenSandbox pins unavailable or invalid');
  }
  const serverImage = typeof parsed?.serverImage === 'string' ? parsed.serverImage.trim() : '';
  const execdImage = typeof parsed?.execdImage === 'string' ? parsed.execdImage.trim() : '';
  const egressImage = typeof parsed?.egressImage === 'string' ? parsed.egressImage.trim() : '';
  if (!isOfficialOpenSandboxServerImage(serverImage)) {
    throw new Error('target OpenSandbox Server digest reference unavailable or unsupported');
  }
  if (!isOfficialOpenSandboxExecdImage(execdImage)) {
    throw new Error('target OpenSandbox Execd digest reference unavailable or unsupported');
  }
  if (!isOfficialOpenSandboxEgressImage(egressImage)) {
    throw new Error('target OpenSandbox Egress digest reference unavailable or unsupported');
  }
  return {serverImage, execdImage, egressImage};
}

export function readTargetOpenSandboxImage({run, commandEnv, schedulerImage}) {
  return readTargetOpenSandboxPins({run, commandEnv, schedulerImage}).serverImage;
}

export function validateOpenSandboxStorageMount(mount) {
  if (!mount || typeof mount !== 'object' || mount.destination !== OPENSANDBOX_DATA_DESTINATION) {
    throw new Error('OpenSandbox durable storage mount unavailable');
  }
  if (mount.type === 'volume') {
    if (typeof mount.name !== 'string' || !VOLUME_NAME_RE.test(mount.name)) {
      throw new Error('OpenSandbox durable volume name unsupported');
    }
    return {type: 'volume', name: mount.name, destination: OPENSANDBOX_DATA_DESTINATION};
  }
  if (mount.type === 'bind') {
    if (typeof mount.source !== 'string' || !mount.source || /[,\r\n\0]/.test(mount.source)) {
      throw new Error('OpenSandbox durable bind mount source unsupported');
    }
    return {type: 'bind', source: mount.source, destination: OPENSANDBOX_DATA_DESTINATION};
  }
  throw new Error('OpenSandbox durable storage mount type unsupported');
}

function mountArgument(mount, {readonly}) {
  const valid = validateOpenSandboxStorageMount(mount);
  const source = valid.type === 'volume' ? valid.name : valid.source;
  return `type=${valid.type},source=${source},target=/opensandbox-data${readonly ? ',readonly' : ''}`;
}

export function inspectOpenSandboxContainer({dc, run}) {
  const ids = dc(['ps', '-a', '-q', 'opensandbox']).toString().trim().split(/\s+/).filter(Boolean);
  if (!ids.length) return null;
  if (ids.length !== 1 || !CONTAINER_ID_RE.test(ids[0])) {
    throw new Error('expected one Compose-managed opensandbox container');
  }
  const rows = JSON.parse(run(['inspect', ids[0]]).toString());
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object') {
    throw new Error('invalid opensandbox container inspection result');
  }
  const row = rows[0];
  const allMounts = Array.isArray(row.Mounts) ? row.Mounts : [];
  const storageMounts = allMounts
    .filter(mount => mount?.Destination === OPENSANDBOX_DATA_DESTINATION)
    .map(mount => ({type: mount.Type, name: mount.Name ?? '', source: mount.Source ?? '', destination: mount.Destination}));
  const configMounts = allMounts
    .filter(mount => mount?.Destination === OPENSANDBOX_CONFIG_DESTINATION)
    .map(mount => ({type: mount.Type, name: mount.Name ?? '', source: mount.Source ?? '', destination: mount.Destination}));
  return {
    id: ids[0],
    image: String(row.Config?.Image ?? '').trim(),
    running: row.State?.Running === true,
    restarting: row.State?.Restarting === true,
    storageMounts,
    configMounts,
  };
}

export function planLocalOpenSandbox({
  dc, run, commandEnv, composeConfig, rendered, targetValues, targetSchedulerImage, envContents, recovering = false,
}) {
  const envOverride = parseOpenSandboxEnvOverride(envContents);
  if (!isManagedLocalOpenSandbox(composeConfig)) {
    return {
      managed: false,
      sourceImage: null,
      targetImage: null,
      serverChanged: false,
      sourceExecdImage: null,
      targetExecdImage: null,
      execdChanged: false,
      sourceEgressImage: null,
      targetEgressImage: null,
      sourceConfigSha256: null,
      egressChanged: false,
      configChanged: false,
      changed: false,
      hasPreflight: false,
      storageMount: null,
      configMount: null,
      blocking_errors: [],
      summary: {managed: false, changed: false},
    };
  }
  const blocking_errors = [];
  if (envOverride.present && !envOverride.official) {
    blocking_errors.push({
      code: 'OPENSANDBOX_IMAGE_UNSUPPORTED',
      message: 'OPENSANDBOX_SERVER_IMAGE in .env must be an official docker.io/opensandbox/server@sha256:... digest reference.',
    });
  }
  let targetImage = null;
  let targetExecdImage = null;
  let targetEgressImage = null;
  try {
    ({serverImage: targetImage, execdImage: targetExecdImage, egressImage: targetEgressImage} = readTargetOpenSandboxPins({
      run, commandEnv, schedulerImage: targetSchedulerImage,
    }));
  } catch {
    blocking_errors.push({
      code: 'OPENSANDBOX_TARGET_IMAGE_UNAVAILABLE',
      message: 'Target scheduler image does not declare official immutable OpenSandbox Server, Execd, and Egress digests.',
    });
  }
  let container = null;
  try {
    container = inspectOpenSandboxContainer({dc, run});
  } catch {
    blocking_errors.push({
      code: 'OPENSANDBOX_CONTAINER_MISSING',
      message: 'Expected exactly one Compose-managed opensandbox container.',
    });
  }
  let sourceImage = null;
  let sourceExecdImage = null;
  let sourceEgressImage = null;
  let sourceConfigSha256 = null;
  let storageMount = null;
  let configMount = null;
  if (!container) {
    if (!blocking_errors.some(error => error.code === 'OPENSANDBOX_CONTAINER_MISSING')) {
      blocking_errors.push({
        code: 'OPENSANDBOX_CONTAINER_MISSING',
        message: 'Expected one Compose-managed opensandbox container.',
      });
    }
  } else {
    if (!recovering && (!container.running || container.restarting)) {
      blocking_errors.push({
        code: 'OPENSANDBOX_CONTAINER_NOT_RUNNING',
        message: 'Compose-managed opensandbox container must be running before upgrade.',
      });
    }
    sourceImage = container.image || null;
    if (!isOfficialOpenSandboxServerImage(sourceImage)) {
      blocking_errors.push({
        code: 'OPENSANDBOX_IMAGE_UNSUPPORTED',
        message: 'Running opensandbox container image must be an official docker.io/opensandbox/server@sha256:... digest reference.',
      });
    } else if (envOverride.present && envOverride.official && sourceImage !== envOverride.value) {
      blocking_errors.push({
        code: 'OPENSANDBOX_CONTAINER_IMAGE_MISMATCH',
        message: 'Running opensandbox container image disagrees with OPENSANDBOX_SERVER_IMAGE in .env.',
      });
    }
    if (container.storageMounts.length !== 1) {
      blocking_errors.push({
        code: 'OPENSANDBOX_STORAGE_UNAVAILABLE',
        message: 'Expected exactly one durable /var/lib/opensandbox mount on the opensandbox container.',
      });
    } else {
      try {
        storageMount = validateOpenSandboxStorageMount(container.storageMounts[0]);
      } catch {
        blocking_errors.push({
          code: 'OPENSANDBOX_STORAGE_UNAVAILABLE',
          message: 'OpenSandbox /var/lib/opensandbox storage mount is unsupported for backup and rollback.',
        });
      }
    }
    if (container.configMounts.length !== 1) {
      blocking_errors.push({
        code: 'OPENSANDBOX_CONFIG_UNAVAILABLE',
        message: 'Expected exactly one bind mount for /etc/opensandbox/config.toml on the opensandbox container.',
      });
    } else {
      try {
        configMount = validateOpenSandboxConfigMount(container.configMounts[0]);
        const hostBytes = readHostOpenSandboxConfigBytesSync(configMount.source);
        const hostText = hostBytes.toString('utf8');
        const hostExecdImage = parseOpenSandboxExecdImageFromToml(hostText);
        const hostEgressImage = parseOpenSandboxEgressImageFromToml(hostText);
        if (!isOfficialOpenSandboxExecdImage(hostExecdImage)) {
          blocking_errors.push({
            code: 'OPENSANDBOX_EXECD_IMAGE_UNSUPPORTED',
            message: 'OpenSandbox config.toml [runtime].execd_image must be an official docker.io/opensandbox/execd@sha256:... digest reference.',
          });
        }
        if (!isOfficialOpenSandboxEgressImage(hostEgressImage)) {
          blocking_errors.push({
            code: 'OPENSANDBOX_EGRESS_IMAGE_UNSUPPORTED',
            message: 'OpenSandbox config.toml [egress].image must be an official immutable digest reference.',
          });
        }
        if (container.running && !container.restarting) {
          let liveConfig;
          try {
            liveConfig = readLiveOpenSandboxConfig({dc});
          } catch (liveErr) {
            if (liveErr instanceof Error && liveErr.message.includes('[runtime].execd_image')) {
              blocking_errors.push({
                code: 'OPENSANDBOX_EXECD_IMAGE_UNSUPPORTED',
                message: 'Running opensandbox container [runtime].execd_image must be an official docker.io/opensandbox/execd@sha256:... digest reference.',
              });
            } else if (liveErr instanceof Error && liveErr.message.includes('[egress].image')) {
              blocking_errors.push({
                code: 'OPENSANDBOX_EGRESS_IMAGE_UNSUPPORTED',
                message: 'Running opensandbox container [egress].image must be an official immutable digest reference.',
              });
            } else {
              blocking_errors.push({
                code: 'OPENSANDBOX_CONFIG_UNAVAILABLE',
                message: 'Unable to read live /etc/opensandbox/config.toml from running opensandbox container.',
              });
            }
          }
          if (liveConfig) {
            sourceExecdImage = liveConfig.execdImage;
            sourceEgressImage = liveConfig.egressImage;
            sourceConfigSha256 = liveConfig.sha256;
            if (!liveConfig.bytes.equals(hostBytes)) {
              const onlyManagedImagesMoved = isManagedOpenSandboxConfigRewrite(
                liveConfig.bytes,
                hostBytes,
                {targetExecdImage, targetEgressImage},
              );
              if (!onlyManagedImagesMoved) {
                blocking_errors.push({
                  code: 'OPENSANDBOX_EGRESS_CONFIG_MISMATCH',
                  message: 'Host config.toml bytes disagree with running opensandbox container beyond [runtime].execd_image and [egress].image; align or restore original config.toml before upgrade.',
                });
              }
            }
          }
        } else {
          sourceExecdImage = hostExecdImage;
          sourceEgressImage = hostEgressImage;
          sourceConfigSha256 = sha256(hostBytes);
        }
      } catch {
        blocking_errors.push({
          code: 'OPENSANDBOX_CONFIG_UNAVAILABLE',
          message: 'OpenSandbox /etc/opensandbox/config.toml bind source is unreadable, symlinked, or missing [runtime].execd_image / [egress].image.',
        });
      }
    }
  }
  const hasPreflight = Boolean(composeConfig?.services?.['opensandbox-resource-preflight']);
  const serverChanged = Boolean(sourceImage && targetImage && sourceImage !== targetImage);
  const execdChanged = Boolean(sourceExecdImage && targetExecdImage && sourceExecdImage !== targetExecdImage);
  const egressChanged = Boolean(sourceEgressImage && targetEgressImage && sourceEgressImage !== targetEgressImage);
  const configChanged = execdChanged || egressChanged;
  const changed = serverChanged || configChanged;
  if (serverChanged && targetImage) {
    const targetConfig = rendered({...targetValues, [OPENSANDBOX_ENV_KEY]: targetImage});
    const opensandboxMatches = targetConfig?.services?.opensandbox?.image === targetImage;
    const preflightMatches = !hasPreflight || targetConfig?.services?.['opensandbox-resource-preflight']?.image === targetImage;
    if (!opensandboxMatches || !preflightMatches) {
      blocking_errors.push({
        code: 'OPENSANDBOX_COMPOSE_NOT_PARAMETERIZED',
        message: 'Compose opensandbox service must interpolate OPENSANDBOX_SERVER_IMAGE so upgrade and rollback can pin its digest.',
      });
    }
  }
  return {
    managed: true,
    sourceImage,
    targetImage,
    serverChanged,
    sourceExecdImage,
    targetExecdImage,
    execdChanged,
    sourceEgressImage,
    targetEgressImage,
    sourceConfigSha256,
    egressChanged,
    configChanged,
    changed,
    hasPreflight,
    storageMount,
    configMount,
    blocking_errors,
    summary: {
      managed: true,
      source_image: sourceImage,
      target_image: targetImage,
      server_changed: serverChanged,
      source_execd_image: sourceExecdImage,
      target_execd_image: targetExecdImage,
      execd_changed: execdChanged,
      source_egress_image: sourceEgressImage,
      target_egress_image: targetEgressImage,
      egress_changed: egressChanged,
      config_changed: configChanged,
      changed,
    },
  };
}

function ensureDigestImagePulled({run, commandEnv, image, valid, errorMessage}) {
  if (!valid(image)) throw new Error(errorMessage);
  const inspected = run(['image', 'inspect', image], undefined, commandEnv, [0, 1]);
  if ((inspected?.status ?? 0) === 0) return {pulled: false, image};
  run(['pull', image], undefined, commandEnv);
  run(['image', 'inspect', image], undefined, commandEnv);
  return {pulled: true, image};
}

export const ensureOpenSandboxImagePulled = ({run, commandEnv, targetImage}) =>
  ensureDigestImagePulled({run, commandEnv, image: targetImage, valid: isOfficialOpenSandboxServerImage, errorMessage: 'unsupported OpenSandbox target image reference'});

export const ensureOpenSandboxExecdImagePulled = ({run, commandEnv, targetExecdImage}) =>
  ensureDigestImagePulled({run, commandEnv, image: targetExecdImage, valid: isOfficialOpenSandboxExecdImage, errorMessage: 'unsupported OpenSandbox execd target image reference'});

export const ensureOpenSandboxEgressImagePulled = ({run, commandEnv, targetEgressImage}) =>
  ensureDigestImagePulled({run, commandEnv, image: targetEgressImage, valid: isOfficialOpenSandboxEgressImage, errorMessage: 'unsupported OpenSandbox egress target image reference'});

/**
 * Pre-downtime reachability check for the 3 pinned OpenSandbox images
 * (Server, Execd, Egress) (#1977). Checks local cache first when `isLocallyCached`
 * is provided, otherwise verifies the remote OCI/Docker manifest exists.
 */
export async function verifyOpenSandboxImagesReachable({
  serverImage,
  execdImage,
  egressImage,
  inspectManifest = inspectRuntimeManifestAsync,
  isLocallyCached,
}) {
  const entries = [
    ['server', serverImage, isOfficialOpenSandboxServerImage, 'unsupported OpenSandbox target image reference'],
    ['execd', execdImage, isOfficialOpenSandboxExecdImage, 'unsupported OpenSandbox execd target image reference'],
    ['egress', egressImage, isOfficialOpenSandboxEgressImage, 'unsupported OpenSandbox egress target image reference'],
  ].filter(([, ref]) => ref !== undefined && ref !== null);
  const checked = [];
  for (const [component, ref, valid, errorMessage] of entries) {
    if (!valid(ref)) throw new Error(errorMessage);
    if (isLocallyCached && await isLocallyCached(ref)) {
      checked.push({component, image: ref, source: 'local_cache'});
      continue;
    }
    try {
      await verifyOpenSandboxReleaseImagesAsync([ref], inspectManifest);
    } catch (error) {
      throw Object.assign(
        new Error(`OpenSandbox ${component} image manifest unreachable (${ref}): ${error instanceof Error ? error.message : String(error)}`),
        {code: 'OPENSANDBOX_DEPENDENCY_IMAGE_UNREACHABLE', component, image: ref},
      );
    }
    checked.push({component, image: ref, source: 'remote_manifest'});
  }
  return {ok: true, checked};
}

export function opensandboxConfigBackupFilename(generation) {
  if (typeof generation !== 'string' || !UUID_RE.test(generation)) {
    throw new Error('invalid maintenance generation for OpenSandbox config backup');
  }
  return `opensandbox-config-${generation}.toml`;
}

export function opensandboxLiveConfigCaptureFilename(generation) {
  if (typeof generation !== 'string' || !UUID_RE.test(generation)) {
    throw new Error('invalid maintenance generation for OpenSandbox live config capture');
  }
  return `opensandbox-config-live-${generation}.toml`;
}

export async function captureLiveOpenSandboxConfig({
  dc, run, configMount, recovery, generation, expectedExecdImage, expectedEgressImage, expectedConfigSha256, targetExecdImage, targetEgressImage, durablePrivateWrite,
}) {
  const validMount = validateOpenSandboxConfigMount(configMount);
  if (expectedExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(expectedExecdImage)) {
    throw new Error('unsupported source OpenSandbox execd image reference');
  }
  if (!isOfficialOpenSandboxEgressImage(expectedEgressImage)) {
    throw new Error('unsupported source OpenSandbox egress image reference');
  }
  const hostInfo = await lstat(validMount.source);
  if (hostInfo.isSymbolicLink() || !hostInfo.isFile() || hostInfo.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
    throw new Error('OpenSandbox config.toml host file is invalid or a symlink');
  }
  const hostBytes = await readFile(validMount.source);
  const capturePath = resolve(recovery, opensandboxLiveConfigCaptureFilename(generation));
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container) throw new Error('expected one Compose-managed opensandbox container');
  const targets = {targetExecdImage, targetEgressImage};
  if (!container.running && !container.restarting) {
    // Container already stopped (e.g. crash-recovery re-entry): require either previously captured live bytes
    // or an unmodified host config.toml whose exact SHA-256 matches the planned source config.
    if (expectedConfigSha256 && sha256(hostBytes) === expectedConfigSha256) {
      const hostText = hostBytes.toString('utf8');
      if (expectedExecdImage !== undefined && parseOpenSandboxExecdImageFromToml(hostText) !== expectedExecdImage) {
        throw new Error('OpenSandbox config.toml [runtime].execd_image mismatch');
      }
      if (parseOpenSandboxEgressImageFromToml(hostText) !== expectedEgressImage) {
        throw new Error('OpenSandbox config.toml [egress].image mismatch');
      }
      await durablePrivateWrite(capturePath, hostBytes);
      return {captured: true, sha256: expectedConfigSha256, source: 'host_exact'};
    }
    const existingInfo = await lstat(capturePath).catch(() => null);
    if (!existingInfo || existingInfo.isSymbolicLink() || !existingInfo.isFile() || existingInfo.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
      throw new Error('OpenSandbox stopped before capturing exact live config.toml bytes');
    }
    const capturedBytes = await readFile(capturePath);
    const capturedText = capturedBytes.toString('utf8');
    const capturedSha = sha256(capturedBytes);
    if ((expectedConfigSha256 && capturedSha !== expectedConfigSha256)
      || (expectedExecdImage !== undefined && parseOpenSandboxExecdImageFromToml(capturedText) !== expectedExecdImage)
      || parseOpenSandboxEgressImageFromToml(capturedText) !== expectedEgressImage) {
      throw new Error('OpenSandbox captured live config.toml verification failed');
    }
    if (!capturedBytes.equals(hostBytes) && !isManagedOpenSandboxConfigRewrite(capturedBytes, hostBytes, targets)) {
      throw new Error('OpenSandbox host config.toml differs from captured live config beyond [runtime].execd_image and [egress].image');
    }
    return {captured: true, sha256: capturedSha, source: 'prior_capture'};
  }
  const live = readLiveOpenSandboxConfig({dc});
  if (expectedExecdImage !== undefined && live.execdImage !== expectedExecdImage) {
    throw new Error('live OpenSandbox container [runtime].execd_image changed before stop');
  }
  if (live.egressImage !== expectedEgressImage) {
    throw new Error('live OpenSandbox container [egress].image changed before stop');
  }
  if (expectedConfigSha256 && live.sha256 !== expectedConfigSha256) {
    throw new Error('live OpenSandbox container config.toml sha256 changed before stop');
  }
  if (!live.bytes.equals(hostBytes) && !isManagedOpenSandboxConfigRewrite(live.bytes, hostBytes, targets)) {
    throw new Error('OpenSandbox host config.toml differs from running container beyond [runtime].execd_image and [egress].image');
  }
  await durablePrivateWrite(capturePath, live.bytes);
  return {captured: true, sha256: live.sha256, source: 'live_container'};
}

export async function backupOpenSandboxConfig({
  configMount, recovery, generation, expectedExecdImage, expectedEgressImage, expectedConfigSha256, targetExecdImage, targetEgressImage, durablePrivateWrite,
}) {
  const validMount = validateOpenSandboxConfigMount(configMount);
  if (expectedExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(expectedExecdImage)) {
    throw new Error('unsupported source OpenSandbox execd image reference');
  }
  if (!isOfficialOpenSandboxEgressImage(expectedEgressImage)) {
    throw new Error('unsupported source OpenSandbox egress image reference');
  }
  const info = await lstat(validMount.source);
  if (info.isSymbolicLink() || !info.isFile() || info.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
    throw new Error('OpenSandbox config.toml host file is invalid or a symlink');
  }
  const hostBytes = await readFile(validMount.source);
  const hostText = hostBytes.toString('utf8');
  const hostSha = sha256(hostBytes);
  const hostMatchesExpected = expectedConfigSha256
    ? hostSha === expectedConfigSha256
    : parseOpenSandboxEgressImageFromToml(hostText) === expectedEgressImage
      && (expectedExecdImage === undefined || parseOpenSandboxExecdImageFromToml(hostText) === expectedExecdImage);
  let bytes;
  if (hostMatchesExpected) {
    if (expectedExecdImage !== undefined && parseOpenSandboxExecdImageFromToml(hostText) !== expectedExecdImage) {
      throw new Error('OpenSandbox config.toml [runtime].execd_image changed before backup');
    }
    if (parseOpenSandboxEgressImageFromToml(hostText) !== expectedEgressImage) {
      throw new Error('OpenSandbox config.toml [egress].image changed before backup');
    }
    bytes = hostBytes;
  } else {
    // 禁止基于已改动的宿主机 config.toml 合成回滚备份，仅接受停机前精确采集且等价于托管镜像改写的原字节。
    const capturePath = resolve(recovery, opensandboxLiveConfigCaptureFilename(generation));
    const capInfo = await lstat(capturePath).catch(() => null);
    if (!capInfo || capInfo.isSymbolicLink() || !capInfo.isFile() || capInfo.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
      throw new Error('OpenSandbox config.toml changed before backup and exact live container bytes are unavailable');
    }
    const capturedBytes = await readFile(capturePath);
    const capturedText = capturedBytes.toString('utf8');
    if (expectedConfigSha256 && sha256(capturedBytes) !== expectedConfigSha256) {
      throw new Error('OpenSandbox captured live config.toml sha256 mismatch');
    }
    if (expectedExecdImage !== undefined && parseOpenSandboxExecdImageFromToml(capturedText) !== expectedExecdImage) {
      throw new Error('OpenSandbox captured live config.toml [runtime].execd_image mismatch');
    }
    if (parseOpenSandboxEgressImageFromToml(capturedText) !== expectedEgressImage) {
      throw new Error('OpenSandbox captured live config.toml [egress].image mismatch');
    }
    if (!isManagedOpenSandboxConfigRewrite(capturedBytes, hostBytes, {targetExecdImage, targetEgressImage})) {
      throw new Error('OpenSandbox host config.toml differs from running container beyond [runtime].execd_image and [egress].image; refusing synthetic rollback backup');
    }
    bytes = capturedBytes;
  }
  const sourceExecdImage = parseOpenSandboxExecdImageFromToml(bytes.toString('utf8'));
  const file = opensandboxConfigBackupFilename(generation);
  const digest = sha256(bytes);
  await durablePrivateWrite(resolve(recovery, file), bytes);
  return {
    file,
    sha256: digest,
    bytes: bytes.length,
    config_path: validMount.source,
    source_execd_image: sourceExecdImage,
    source_egress_image: expectedEgressImage,
  };
}

export async function verifyOpenSandboxConfigBackup({recovery, generation, backup, expectedExecdImage, expectedEgressImage}) {
  const expectedFile = opensandboxConfigBackupFilename(generation);
  if (!backup || backup.file !== expectedFile || !SHA256_RE.test(backup.sha256 ?? '')) {
    throw new Error('OpenSandbox config backup binding mismatch');
  }
  const fullPath = resolve(recovery, backup.file);
  const info = await lstat(fullPath);
  if (info.isSymbolicLink() || !info.isFile() || info.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
    throw new Error('OpenSandbox config backup must be a regular file');
  }
  const bytes = await readFile(fullPath);
  if (sha256(bytes) !== backup.sha256) {
    throw new Error('OpenSandbox config backup sha256 mismatch');
  }
  const text = bytes.toString('utf8');
  const parsedExecdImage = parseOpenSandboxExecdImageFromToml(text);
  if (!isOfficialOpenSandboxExecdImage(parsedExecdImage)) {
    throw new Error('OpenSandbox config backup execd digest is unsupported');
  }
  if (expectedExecdImage && parsedExecdImage !== expectedExecdImage) {
    throw new Error('OpenSandbox config backup execd digest mismatch');
  }
  const parsedEgressImage = parseOpenSandboxEgressImageFromToml(text);
  if (!isOfficialOpenSandboxEgressImage(parsedEgressImage)) {
    throw new Error('OpenSandbox config backup egress digest is unsupported');
  }
  if (expectedEgressImage && parsedEgressImage !== expectedEgressImage) {
    throw new Error('OpenSandbox config backup egress digest mismatch');
  }
  return {ok: true, file: backup.file, sha256: backup.sha256, bytes};
}

export async function applyOpenSandboxConfig({configMount, targetExecdImage, targetEgressImage}) {
  const validMount = validateOpenSandboxConfigMount(configMount);
  if (targetExecdImage === undefined && targetEgressImage === undefined) {
    throw new Error('target OpenSandbox execd or egress image reference is required');
  }
  if (targetExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(targetExecdImage)) {
    throw new Error('unsupported target OpenSandbox execd image reference');
  }
  if (targetEgressImage !== undefined && !isOfficialOpenSandboxEgressImage(targetEgressImage)) {
    throw new Error('unsupported target OpenSandbox egress image reference');
  }
  const info = await lstat(validMount.source);
  if (info.isSymbolicLink() || !info.isFile() || info.size > OPENSANDBOX_CONFIG_MAX_BYTES) {
    throw new Error('OpenSandbox config.toml host file is invalid or a symlink');
  }
  const currentText = (await readFile(validMount.source)).toString('utf8');
  const nextText = rewriteOpenSandboxConfigImagesInToml(currentText, {
    execdImage: targetExecdImage,
    egressImage: targetEgressImage,
  });
  if (nextText !== currentText) {
    await atomicWriteRegularFile(validMount.source, Buffer.from(nextText, 'utf8'));
  }
  const verifiedText = (await readFile(validMount.source)).toString('utf8');
  if (targetExecdImage !== undefined && parseOpenSandboxExecdImageFromToml(verifiedText) !== targetExecdImage) {
    throw new Error('OpenSandbox config.toml execd digest verification failed after write');
  }
  if (targetEgressImage !== undefined && parseOpenSandboxEgressImageFromToml(verifiedText) !== targetEgressImage) {
    throw new Error('OpenSandbox config.toml egress digest verification failed after write');
  }
  return {
    updated: nextText !== currentText,
    config_path: validMount.source,
    ...(targetExecdImage !== undefined ? {execd_image: targetExecdImage} : {}),
    ...(targetEgressImage !== undefined ? {egress_image: targetEgressImage} : {}),
  };
}

export async function restoreOpenSandboxConfig({
  configMount, recovery, generation, backup, expectedExecdImage, expectedEgressImage,
}) {
  const validMount = validateOpenSandboxConfigMount(configMount);
  const {bytes} = await verifyOpenSandboxConfigBackup({recovery, generation, backup, expectedExecdImage, expectedEgressImage});
  await atomicWriteRegularFile(validMount.source, bytes);
  const after = await readFile(validMount.source);
  if (sha256(after) !== backup.sha256) {
    throw new Error('OpenSandbox config.toml restore verification failed');
  }
  return {restored: true, file: backup.file, sha256: backup.sha256, config_path: validMount.source};
}

export function assertNoActiveOpenSandboxSandboxes({dc, run}) {
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container) throw new Error('expected one Compose-managed opensandbox container');
  if (!container.running && !container.restarting) return {stopped: true, active: 0};
  const output = dc(['exec', '-T', 'opensandbox', OPENSANDBOX_PYTHON, '-c', ACTIVE_SANDBOX_CHECK_PY]).toString().trim();
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error('OpenSandbox active sandbox check returned invalid response');
  }
  if (parsed?.ok !== true || !Number.isSafeInteger(parsed.active) || parsed.active < 0) {
    throw new Error('OpenSandbox active sandbox check returned invalid response');
  }
  if (parsed.active > 0) {
    throw new Error(`OpenSandbox still has ${parsed.active} active sandbox(es); settle sandboxes before upgrading`);
  }
  return {stopped: false, active: 0};
}

export function stopOpenSandbox({dc, run}) {
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container) throw new Error('expected one Compose-managed opensandbox container');
  if (container.running || container.restarting) {
    dc(['stop', 'opensandbox']);
    const after = inspectOpenSandboxContainer({dc, run});
    if (!after || after.running || after.restarting) {
      throw new Error('opensandbox container did not stop');
    }
    return {stopped: true, image: after.image};
  }
  return {stopped: true, image: container.image};
}

export function opensandboxBackupFilename(generation) {
  if (typeof generation !== 'string' || !UUID_RE.test(generation)) {
    throw new Error('invalid maintenance generation for OpenSandbox backup');
  }
  return `opensandbox-data-${generation}.tar.gz`;
}

function assertSafeArchiveListing(listingText) {
  const entries = listingText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!entries.length) throw new Error('OpenSandbox backup archive is empty');
  for (const entry of entries) {
    const normalized = entry.replaceAll('\\', '/');
    if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
      throw new Error('OpenSandbox backup archive contains unsafe path entry');
    }
  }
}

function verifyOpenSandboxArchiveBytes({run, commandEnv, schedulerImage, bytes, expectedSha256}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error('OpenSandbox backup archive is empty');
  }
  const actualSha256 = sha256(bytes);
  if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
    throw new Error('OpenSandbox backup sha256 mismatch');
  }
  const listing = run([
    'run', '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--entrypoint=tar', schedulerImage, '-tzf', '-',
  ], bytes, commandEnv).toString();
  assertSafeArchiveListing(listing);
  return {sha256: actualSha256};
}

const OPENSANDBOX_STREAM_TIMEOUT_MS = 3_600_000;
const OPENSANDBOX_STDOUT_LIMIT = 64 * 1024 * 1024;

async function streamFileIntoDocker({spawn, dockerBinary = 'docker', args, commandEnv, filePath, expectedSha256, timeoutMs = OPENSANDBOX_STREAM_TIMEOUT_MS}) {
  const proc = spawnStreamingDocker(spawn, dockerBinary, args, {
    env: commandEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeoutMs,
  });
  const stdoutChunks = [];
  let stdoutBytes = 0;
  let stdoutOverflow = false;
  proc.child.stdout?.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stdoutBytes += buf.length;
    if (stdoutBytes <= OPENSANDBOX_STDOUT_LIMIT) stdoutChunks.push(buf);
    else stdoutOverflow = true;
  });
  const hash = createHash('sha256');
  let bytes = 0;
  const hasher = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  let streamError = null;
  let stoppedByStream = false;
  try {
    await pipeline(createReadStream(filePath), hasher, proc.child.stdin);
  } catch (error) {
    streamError = error;
    if (!proc.isClosed()) {
      stoppedByStream = true;
      proc.stop();
    }
  }
  const exitResult = await proc.exitPromise;
  if (!stoppedByStream && isRunFailure(exitResult, [0])) throw new Error(runFailureMessage(args, exitResult));
  if (streamError && isRunFailure(exitResult, [0])) throw new Error(runFailureMessage(args, exitResult));
  if (streamError && !['EPIPE', 'EOF', 'ERR_STREAM_DESTROYED', 'ECONNRESET'].includes(streamError?.code)) throw streamError;
  if (isRunFailure(exitResult, [0])) throw new Error(runFailureMessage(args, exitResult));
  if (stdoutOverflow) throw new Error('OpenSandbox archive output exceeded limit');
  if (bytes === 0) throw new Error('OpenSandbox backup archive is empty');
  const actualSha256 = hash.digest('hex');
  if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
    throw new Error('OpenSandbox backup sha256 mismatch');
  }
  return {stdout: Buffer.concat(stdoutChunks).toString('utf8'), sha256: actualSha256, bytes};
}

export async function backupOpenSandboxData({
  dc, run, spawn, dockerBinary = 'docker', commandEnv, schedulerImage, recovery, generation, storageMount, durablePrivateWrite,
}) {
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container || container.running || container.restarting) {
    throw new Error('OpenSandbox container must be stopped before backing up /var/lib/opensandbox');
  }
  const validMount = validateOpenSandboxStorageMount(storageMount);
  const file = opensandboxBackupFilename(generation);
  const args = [
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--mount', mountArgument(validMount, {readonly: true}),
    '--entrypoint=tar', schedulerImage, '-czf', '-', '-C', '/opensandbox-data', '.',
  ];
  if (spawn) {
    const filePath = resolve(recovery, file);
    const captured = await withPrivateWriteStream(filePath, async privateSink => {
      const proc = spawnStreamingDocker(spawn, dockerBinary, args, {
        env: commandEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutMs: OPENSANDBOX_STREAM_TIMEOUT_MS,
      });
      const hash = createHash('sha256');
      let totalBytes = 0;
      const hasher = new Transform({
        transform(chunk, _encoding, callback) {
          totalBytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      let streamError = null;
      let stoppedByStream = false;
      try {
        await pipeline(proc.child.stdout, hasher, privateSink);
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
      if (totalBytes === 0) throw new Error('OpenSandbox backup archive is empty');
      return {sha256: hash.digest('hex'), bytes: totalBytes};
    });
    await verifyOpenSandboxBackup({
      run, spawn, dockerBinary, commandEnv, schedulerImage, recovery, generation,
      backup: {file, sha256: captured.sha256, bytes: captured.bytes, storage_mount: validMount},
    });
    return {file, sha256: captured.sha256, bytes: captured.bytes, storage_mount: validMount};
  }
  const bytes = run(args, undefined, commandEnv);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const {sha256: digest} = verifyOpenSandboxArchiveBytes({run, commandEnv, schedulerImage, bytes: buffer});
  await durablePrivateWrite(resolve(recovery, file), buffer);
  return {file, sha256: digest, bytes: buffer.length, storage_mount: validMount};
}

async function readVerifiedOpenSandboxBackup({run, commandEnv, schedulerImage, recovery, generation, backup}) {
  const expectedFile = opensandboxBackupFilename(generation);
  if (!backup || backup.file !== expectedFile || !SHA256_RE.test(backup.sha256 ?? '')) {
    throw new Error('OpenSandbox backup binding mismatch');
  }
  const filePath = resolve(recovery, backup.file);
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('OpenSandbox backup must be a regular file');
  }
  const bytes = await readFile(filePath);
  verifyOpenSandboxArchiveBytes({run, commandEnv, schedulerImage, bytes, expectedSha256: backup.sha256});
  return {receipt: {...backup, ok: true}, bytes};
}

export async function verifyOpenSandboxBackup({run, spawn, dockerBinary = 'docker', commandEnv, schedulerImage, recovery, generation, backup}) {
  if (spawn) {
    const expectedFile = opensandboxBackupFilename(generation);
    if (!backup || backup.file !== expectedFile || !SHA256_RE.test(backup.sha256 ?? '')) {
      throw new Error('OpenSandbox backup binding mismatch');
    }
    const filePath = resolve(recovery, backup.file);
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('OpenSandbox backup must be a regular file');
    }
    const {stdout: listing} = await streamFileIntoDocker({
      spawn,
      dockerBinary,
      args: [
        'run', '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
        '--entrypoint=tar', schedulerImage, '-tzf', '-',
      ],
      commandEnv,
      filePath,
      expectedSha256: backup.sha256,
    });
    assertSafeArchiveListing(listing);
    return {...backup, ok: true};
  }
  const {receipt} = await readVerifiedOpenSandboxBackup({run, commandEnv, schedulerImage, recovery, generation, backup});
  return receipt;
}

export async function restoreOpenSandboxData({
  dc, run, spawn, dockerBinary = 'docker', commandEnv, schedulerImage, restoreImage, recovery, generation, storageMount, backup,
}) {
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container || container.running || container.restarting) {
    throw new Error('OpenSandbox container must be stopped before restoring /var/lib/opensandbox');
  }
  if (!isOfficialOpenSandboxServerImage(restoreImage)) {
    throw new Error('unsupported OpenSandbox rollback image reference');
  }
  const validMount = validateOpenSandboxStorageMount(storageMount);
  const restoreArgs = [
    'run', '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--mount', mountArgument(validMount, {readonly: false}),
    `--entrypoint=${OPENSANDBOX_PYTHON}`, restoreImage, '-c', STAGED_RESTORE_PY,
  ];
  let output;
  if (spawn) {
    await verifyOpenSandboxBackup({run, spawn, dockerBinary, commandEnv, schedulerImage, recovery, generation, backup});
    const filePath = resolve(recovery, backup.file);
    ({stdout: output} = await streamFileIntoDocker({
      spawn,
      dockerBinary,
      args: restoreArgs,
      commandEnv,
      filePath,
      expectedSha256: backup.sha256,
    }));
    output = output.trim();
  } else {
    const {bytes} = await readVerifiedOpenSandboxBackup({run, commandEnv, schedulerImage, recovery, generation, backup});
    output = run(restoreArgs, bytes, commandEnv).toString().trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error('OpenSandbox staged restore returned invalid receipt');
  }
  if (parsed?.restored !== true || !Number.isSafeInteger(parsed.sqlite_verified) || parsed.sqlite_verified < 0) {
    throw new Error('OpenSandbox staged restore verification failed');
  }
  return {restored: true, sqlite_verified: parsed.sqlite_verified, file: backup.file, sha256: backup.sha256};
}

export function parseLiveOpenSandboxConfigOutput(rawOutput) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawOutput ?? '').trim());
  } catch {
    throw new Error('live OpenSandbox container config.toml response is invalid');
  }
  const expectedSha = typeof parsed?.sha256 === 'string' ? parsed.sha256.trim() : '';
  const b64 = typeof parsed?.bytes_base64 === 'string' ? parsed.bytes_base64.trim() : '';
  if (!SHA256_RE.test(expectedSha) || !b64) {
    throw new Error('live OpenSandbox container config.toml response is incomplete');
  }
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length === 0 || bytes.length > OPENSANDBOX_CONFIG_MAX_BYTES || sha256(bytes) !== expectedSha) {
    throw new Error('live OpenSandbox container config.toml integrity check failed');
  }
  const text = bytes.toString('utf8');
  const execdImage = parseOpenSandboxExecdImageFromToml(text);
  if (!isOfficialOpenSandboxExecdImage(execdImage)) {
    throw new Error('live OpenSandbox container config.toml [runtime].execd_image is unsupported');
  }
  const egressImage = parseOpenSandboxEgressImageFromToml(text);
  if (!isOfficialOpenSandboxEgressImage(egressImage)) {
    throw new Error('live OpenSandbox container config.toml [egress].image is unsupported');
  }
  return {execdImage, egressImage, sha256: expectedSha, bytes};
}

export function readLiveOpenSandboxConfig({dc}) {
  const output = dc(['exec', '-T', 'opensandbox', OPENSANDBOX_PYTHON, '-c', EGRESS_CONFIG_CHECK_PY]).toString();
  return parseLiveOpenSandboxConfigOutput(output);
}

export function verifyOpenSandboxContainer({dc, run, expectedImage, expectedExecdImage, expectedEgressImage}) {
  if (!isOfficialOpenSandboxServerImage(expectedImage)) {
    throw new Error('unsupported expected OpenSandbox Server image');
  }
  if (expectedExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(expectedExecdImage)) {
    throw new Error('unsupported expected OpenSandbox Execd image');
  }
  if (expectedEgressImage !== undefined && !isOfficialOpenSandboxEgressImage(expectedEgressImage)) {
    throw new Error('unsupported expected OpenSandbox Egress image');
  }
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container || !container.running || container.restarting || container.image !== expectedImage) {
    throw new Error('OpenSandbox container image verification failed');
  }
  dc(['exec', '-T', 'opensandbox', OPENSANDBOX_PYTHON, OPENSANDBOX_HEALTH_SCRIPT]);
  let liveExecdImage;
  let liveEgressImage;
  if (expectedExecdImage !== undefined || expectedEgressImage !== undefined) {
    const liveConfig = readLiveOpenSandboxConfig({dc});
    if (expectedExecdImage !== undefined) {
      liveExecdImage = liveConfig.execdImage;
      if (liveExecdImage !== expectedExecdImage) {
        throw new Error('OpenSandbox container execd config verification failed');
      }
    }
    if (expectedEgressImage !== undefined) {
      liveEgressImage = liveConfig.egressImage;
      if (liveEgressImage !== expectedEgressImage) {
        throw new Error('OpenSandbox container egress config verification failed');
      }
    }
  }
  return {
    ok: true,
    image: container.image,
    ...(liveExecdImage ? {execdImage: liveExecdImage} : {}),
    ...(liveEgressImage ? {egressImage: liveEgressImage} : {}),
  };
}

export async function startAndVerifyOpenSandbox({
  dc, run, expectedImage, expectedExecdImage, expectedEgressImage, forceRecreate = false,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
  if (!isOfficialOpenSandboxServerImage(expectedImage)) {
    throw new Error('unsupported expected OpenSandbox Server image');
  }
  if (expectedExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(expectedExecdImage)) {
    throw new Error('unsupported expected OpenSandbox Execd image');
  }
  if (expectedEgressImage !== undefined && !isOfficialOpenSandboxEgressImage(expectedEgressImage)) {
    throw new Error('unsupported expected OpenSandbox Egress image');
  }
  const current = inspectOpenSandboxContainer({dc, run});
  let matchesLive = Boolean(current && current.running && !current.restarting && current.image === expectedImage);
  if (matchesLive && (expectedExecdImage !== undefined || expectedEgressImage !== undefined)) {
    try {
      const liveConfig = readLiveOpenSandboxConfig({dc});
      matchesLive = (expectedExecdImage === undefined || liveConfig.execdImage === expectedExecdImage)
        && (expectedEgressImage === undefined || liveConfig.egressImage === expectedEgressImage);
    } catch {
      matchesLive = false;
    }
  }
  if (forceRecreate || !matchesLive) {
    // Do not pass --no-deps (opensandbox-resource-preflight must run with the new image)
    // and do not pass --wait (Podman does not execute periodic healthchecks; readiness is
    // asserted directly via management-health.py below).
    dc(['up', '-d', '--force-recreate', 'opensandbox']);
  }
  const deadline = Date.now() + readyTimeoutMs;
  const interval = Math.max(10, pollIntervalMs);
  while (true) {
    try {
      verifyOpenSandboxContainer({dc, run, expectedImage, expectedExecdImage, expectedEgressImage});
      return {
        started: true,
        image: expectedImage,
        ...(expectedExecdImage ? {execdImage: expectedExecdImage} : {}),
        ...(expectedEgressImage ? {egressImage: expectedEgressImage} : {}),
      };
    } catch {
      /* Bounded readiness polling. */
    }
    if (Date.now() >= deadline) throw new Error('OpenSandbox readiness timeout');
    await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(interval, Math.max(1, deadline - Date.now()))));
  }
}

export function recreateStoppedOpenSandbox({dc, run, expectedImage, forceRecreate = false}) {
  if (!isOfficialOpenSandboxServerImage(expectedImage)) {
    throw new Error('unsupported expected OpenSandbox Server image');
  }
  const current = inspectOpenSandboxContainer({dc, run});
  if (forceRecreate || !current || current.running || current.restarting || current.image !== expectedImage) {
    dc(['up', '--no-start', '--no-deps', '--force-recreate', 'opensandbox']);
    const after = inspectOpenSandboxContainer({dc, run});
    if (!after || after.running || after.restarting || after.image !== expectedImage) {
      throw new Error('OpenSandbox rollback container verification failed');
    }
  }
  return {stopped: true, image: expectedImage};
}

import {createHash} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {resolveComposeEnvironment} from './platform-upgrade-preflight.mjs';

export const OPENSANDBOX_ENV_KEY = 'OPENSANDBOX_SERVER_IMAGE';
export const OFFICIAL_OPENSANDBOX_SERVER_RE = /^docker\.io\/opensandbox\/server@sha256:[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const OPENSANDBOX_DATA_DESTINATION = '/var/lib/opensandbox';
const OPENSANDBOX_PYTHON = '/app/.venv/bin/python3';
const OPENSANDBOX_HEALTH_SCRIPT = '/etc/opensandbox/management-health.py';
const DEFAULT_READY_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;

const TARGET_OPENSANDBOX_IMAGE_PROGRAM =
  "import('/app/packages/runtime-sandbox/dist/opensandbox-version.js').then(m=>{if(typeof m.OPENSANDBOX_SERVER_IMAGE!=='string')process.exit(1);process.stdout.write(m.OPENSANDBOX_SERVER_IMAGE);}).catch(()=>process.exit(1));";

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

export function readTargetOpenSandboxImage({run, commandEnv, schedulerImage}) {
  const output = run([
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--entrypoint=node', schedulerImage, '-e', TARGET_OPENSANDBOX_IMAGE_PROGRAM,
  ], undefined, commandEnv);
  const image = output.toString().trim();
  if (!isOfficialOpenSandboxServerImage(image)) {
    throw new Error('target OpenSandbox Server digest reference unavailable or unsupported');
  }
  return image;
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
  const storageMounts = (Array.isArray(row.Mounts) ? row.Mounts : [])
    .filter(mount => mount?.Destination === OPENSANDBOX_DATA_DESTINATION)
    .map(mount => ({type: mount.Type, name: mount.Name ?? '', source: mount.Source ?? '', destination: mount.Destination}));
  return {
    id: ids[0],
    image: String(row.Config?.Image ?? '').trim(),
    running: row.State?.Running === true,
    restarting: row.State?.Restarting === true,
    storageMounts,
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
      changed: false,
      hasPreflight: false,
      storageMount: null,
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
  try {
    targetImage = readTargetOpenSandboxImage({run, commandEnv, schedulerImage: targetSchedulerImage});
  } catch {
    blocking_errors.push({
      code: 'OPENSANDBOX_TARGET_IMAGE_UNAVAILABLE',
      message: 'Target scheduler image does not declare an official immutable OpenSandbox Server digest.',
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
  let storageMount = null;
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
  }
  const hasPreflight = Boolean(composeConfig?.services?.['opensandbox-resource-preflight']);
  const changed = Boolean(sourceImage && targetImage && sourceImage !== targetImage);
  if (changed && targetImage) {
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
    changed,
    hasPreflight,
    storageMount,
    blocking_errors,
    summary: {
      managed: true,
      source_image: sourceImage,
      target_image: targetImage,
      changed,
    },
  };
}

export function ensureOpenSandboxImagePulled({run, commandEnv, targetImage}) {
  if (!isOfficialOpenSandboxServerImage(targetImage)) {
    throw new Error('unsupported OpenSandbox target image reference');
  }
  const inspected = run(['image', 'inspect', targetImage], undefined, commandEnv, [0, 1]);
  if ((inspected?.status ?? 0) === 0) return {pulled: false, image: targetImage};
  run(['pull', targetImage], undefined, commandEnv);
  run(['image', 'inspect', targetImage], undefined, commandEnv);
  return {pulled: true, image: targetImage};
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

export async function backupOpenSandboxData({
  dc, run, commandEnv, schedulerImage, recovery, generation, storageMount, durablePrivateWrite,
}) {
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container || container.running || container.restarting) {
    throw new Error('OpenSandbox container must be stopped before backing up /var/lib/opensandbox');
  }
  const validMount = validateOpenSandboxStorageMount(storageMount);
  const file = opensandboxBackupFilename(generation);
  const bytes = run([
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--mount', mountArgument(validMount, {readonly: true}),
    '--entrypoint=tar', schedulerImage, '-czf', '-', '-C', '/opensandbox-data', '.',
  ], undefined, commandEnv);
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

export async function verifyOpenSandboxBackup({run, commandEnv, schedulerImage, recovery, generation, backup}) {
  const {receipt} = await readVerifiedOpenSandboxBackup({run, commandEnv, schedulerImage, recovery, generation, backup});
  return receipt;
}

export async function restoreOpenSandboxData({
  dc, run, commandEnv, schedulerImage, restoreImage, recovery, generation, storageMount, backup,
}) {
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container || container.running || container.restarting) {
    throw new Error('OpenSandbox container must be stopped before restoring /var/lib/opensandbox');
  }
  if (!isOfficialOpenSandboxServerImage(restoreImage)) {
    throw new Error('unsupported OpenSandbox rollback image reference');
  }
  const validMount = validateOpenSandboxStorageMount(storageMount);
  const {bytes} = await readVerifiedOpenSandboxBackup({run, commandEnv, schedulerImage, recovery, generation, backup});
  const output = run([
    'run', '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--mount', mountArgument(validMount, {readonly: false}),
    `--entrypoint=${OPENSANDBOX_PYTHON}`, restoreImage, '-c', STAGED_RESTORE_PY,
  ], bytes, commandEnv).toString().trim();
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

export function verifyOpenSandboxContainer({dc, run, expectedImage}) {
  if (!isOfficialOpenSandboxServerImage(expectedImage)) {
    throw new Error('unsupported expected OpenSandbox Server image');
  }
  const container = inspectOpenSandboxContainer({dc, run});
  if (!container || !container.running || container.restarting || container.image !== expectedImage) {
    throw new Error('OpenSandbox container image verification failed');
  }
  dc(['exec', '-T', 'opensandbox', OPENSANDBOX_PYTHON, OPENSANDBOX_HEALTH_SCRIPT]);
  return {ok: true, image: container.image};
}

export async function startAndVerifyOpenSandbox({
  dc, run, expectedImage, readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
  if (!isOfficialOpenSandboxServerImage(expectedImage)) {
    throw new Error('unsupported expected OpenSandbox Server image');
  }
  const current = inspectOpenSandboxContainer({dc, run});
  if (!current || !current.running || current.restarting || current.image !== expectedImage) {
    // Do not pass --no-deps (opensandbox-resource-preflight must run with the new image)
    // and do not pass --wait (Podman does not execute periodic healthchecks; readiness is
    // asserted directly via management-health.py below).
    dc(['up', '-d', '--force-recreate', 'opensandbox']);
  }
  const deadline = Date.now() + readyTimeoutMs;
  const interval = Math.max(10, pollIntervalMs);
  while (true) {
    try {
      verifyOpenSandboxContainer({dc, run, expectedImage});
      return {started: true, image: expectedImage};
    } catch {
      /* Bounded readiness polling. */
    }
    if (Date.now() >= deadline) throw new Error('OpenSandbox readiness timeout');
    await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(interval, Math.max(1, deadline - Date.now()))));
  }
}

export function recreateStoppedOpenSandbox({dc, run, expectedImage}) {
  if (!isOfficialOpenSandboxServerImage(expectedImage)) {
    throw new Error('unsupported expected OpenSandbox Server image');
  }
  const current = inspectOpenSandboxContainer({dc, run});
  if (!current || current.running || current.restarting || current.image !== expectedImage) {
    dc(['up', '--no-start', '--no-deps', '--force-recreate', 'opensandbox']);
    const after = inspectOpenSandboxContainer({dc, run});
    if (!after || after.running || after.restarting || after.image !== expectedImage) {
      throw new Error('OpenSandbox rollback container verification failed');
    }
  }
  return {stopped: true, image: expectedImage};
}

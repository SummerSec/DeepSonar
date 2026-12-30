import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  OPENSANDBOX_ENV_KEY,
  applyOpenSandboxConfig,
  assertNoActiveOpenSandboxSandboxes,
  backupOpenSandboxConfig,
  backupOpenSandboxData,
  ensureOpenSandboxEgressImagePulled,
  ensureOpenSandboxExecdImagePulled,
  ensureOpenSandboxImagePulled,
  inspectOpenSandboxContainer,
  opensandboxBackupFilename,
  parseOpenSandboxEgressImageFromToml,
  parseOpenSandboxExecdImageFromToml,
  recreateStoppedOpenSandbox,
  restoreOpenSandboxConfig,
  restoreOpenSandboxData,
  startAndVerifyOpenSandbox,
  stopOpenSandbox,
  validateOpenSandboxConfigMount,
  validateOpenSandboxStorageMount,
  verifyOpenSandboxBackup,
  verifyOpenSandboxConfigBackup,
  verifyOpenSandboxContainer,
  verifyOpenSandboxImagesReachable,
} from './platform-upgrade-opensandbox.mjs';
import {createMaintenanceTransport, durablePrivateWrite} from './platform-upgrade-maintenance-transport.mjs';

const DEPLOY_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEPLOY_DIR, '..');
const SOURCE_1_3_0 = 'docker.io/opensandbox/server@sha256:7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160';
const SOURCE_MAIN_1_3_1 = 'docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985';
const SOURCE_MAIN_EXECD_1_3_0 = 'docker.io/opensandbox/execd@sha256:98b148fd299dd1b806692a9fcedc489e6ce1eaf69bf6e55d41b79cf4f6a52167';
const SOURCE_MAIN_EGRESS_1_3_0 = 'ghcr.io/summersec/deepsonar-egress@sha256:b1a6e327dbafc0ea42679d7fc350e0c1ec95fcb6218d5d6ba410b8889cb8e50b';
const HELPER_TAR_IMAGE = 'node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e';

async function readPinnedOpenSandboxImages() {
  const source = await readFile(resolve(REPO_ROOT, 'packages/runtime-sandbox/src/opensandbox-version.ts'), 'utf8');
  const serverMatch = source.match(/OPENSANDBOX_SERVER_IMAGE\s*=\s*\n?\s*"(docker\.io\/opensandbox\/server@sha256:[a-f0-9]{64})"/);
  const execdMatch = source.match(/OPENSANDBOX_EXECD_IMAGE\s*=\s*\n?\s*"(docker\.io\/opensandbox\/execd@sha256:[a-f0-9]{64})"/);
  const egressMatch = source.match(/OPENSANDBOX_EGRESS_IMAGE\s*=\s*\n?\s*"((?:docker\.io\/opensandbox\/egress|ghcr\.io\/summersec\/deepsonar-egress)@sha256:[a-f0-9]{64})"/);
  assert.ok(serverMatch?.[1], 'failed to locate pinned OPENSANDBOX_SERVER_IMAGE');
  assert.ok(execdMatch?.[1], 'failed to locate pinned OPENSANDBOX_EXECD_IMAGE');
  assert.ok(egressMatch?.[1], 'failed to locate pinned OPENSANDBOX_EGRESS_IMAGE');
  return {
    serverImage: serverMatch[1],
    execdImage: execdMatch[1],
    egressImage: egressMatch[1],
  };
}

test('real Docker isolated non-empty SQLite volume: 1.3.0 -> backup -> target upgrade -> failed restore preservation -> staged rollback to 1.3.0', {
  skip: process.env.DEEPSONAR_FENCE_PG_TEST !== '1',
  timeout: 300_000,
}, async t => {
  const pinned = await readPinnedOpenSandboxImages();
  const target131 = pinned.serverImage;
  assert.notEqual(SOURCE_1_3_0, target131);

  const directory = await mkdtemp(join(tmpdir(), 'ds-os-upgrade-int-'));
  const recovery = join(directory, '.upgrade');
  const opensandboxDir = join(directory, 'opensandbox');
  await mkdir(recovery, {recursive: true, mode: 0o700});
  await mkdir(opensandboxDir, {recursive: true, mode: 0o755});
  for (const name of ['config.toml', 'management-health.py', 'resource-preflight.py', 'ipv6_support.py', 'dockerenv']) {
    await copyFile(resolve(DEPLOY_DIR, 'opensandbox', name), join(opensandboxDir, name));
  }

  const project = `ds-os-upg-${randomUUID().slice(0, 8)}`;
  const apiKey = randomBytes(24).toString('hex');
  const envPath = join(directory, '.env');
  const composePath = join(directory, 'compose.yml');

  await writeFile(composePath, `services:
  opensandbox-resource-preflight:
    image: \${OPENSANDBOX_SERVER_IMAGE}
    restart: "no"
    network_mode: none
    read_only: true
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    entrypoint: ["/app/.venv/bin/python3", "/etc/opensandbox/resource-preflight.py"]
    environment:
      OPENSANDBOX_CHECK_IMAGE: \${OPENSANDBOX_SERVER_IMAGE}
    volumes:
      - ./opensandbox/resource-preflight.py:/etc/opensandbox/resource-preflight.py:ro
      - /var/run/docker.sock:/var/run/docker.sock:ro
  opensandbox:
    depends_on:
      opensandbox-resource-preflight:
        condition: service_completed_successfully
    image: \${OPENSANDBOX_SERVER_IMAGE}
    entrypoint: ["/app/.venv/bin/python3", "-I", "/etc/opensandbox/ipv6_support.py"]
    restart: unless-stopped
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      SANDBOX_CONFIG_PATH: /etc/opensandbox/config.toml
      OPENSANDBOX_SERVER_API_KEY: \${OPEN_SANDBOX_API_KEY}
      OPENSANDBOX_PROBE_PORT: "8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./opensandbox/config.toml:/etc/opensandbox/config.toml:ro
      - ./opensandbox/ipv6_support.py:/etc/opensandbox/ipv6_support.py:ro
      - ./opensandbox/management-health.py:/etc/opensandbox/management-health.py:ro
      - ./opensandbox/dockerenv:/.dockerenv:ro
      - opensandbox-data:/var/lib/opensandbox
volumes:
  opensandbox-data:
`, 'utf8');

  const writeEnv = image => writeFile(envPath, `OPEN_SANDBOX_API_KEY=${apiKey}\n${OPENSANDBOX_ENV_KEY}=${image}\n`, {mode: 0o600});
  await writeEnv(SOURCE_1_3_0);

  const commandEnv = {...process.env};
  delete commandEnv[OPENSANDBOX_ENV_KEY];
  const compose = ['compose', '-p', project, '--env-file', envPath, '-f', composePath];
  const {run, dc} = createMaintenanceTransport({compose, commandEnv});

  t.after(async () => {
    try {
      spawnSync('docker', [...compose, 'down', '--volumes', '--remove-orphans'], {stdio: 'ignore', timeout: 60_000});
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  // Pre-pull official digests and pinned tar helper.
  ensureOpenSandboxImagePulled({run, commandEnv, targetImage: SOURCE_1_3_0});
  ensureOpenSandboxImagePulled({run, commandEnv, targetImage: target131});
  if (run(['image', 'inspect', HELPER_TAR_IMAGE], undefined, commandEnv, [0, 1]).status !== 0) {
    run(['pull', HELPER_TAR_IMAGE], undefined, commandEnv);
  }

  // 1. Boot real OpenSandbox 1.3.0 with real resource-preflight and management-health.py.
  await startAndVerifyOpenSandbox({dc, run, expectedImage: SOURCE_1_3_0, readyTimeoutMs: 120_000, pollIntervalMs: 1000});
  verifyOpenSandboxContainer({dc, run, expectedImage: SOURCE_1_3_0});

  const inspectVolumeSql = (storageMount, image, pyCode) => run([
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--mount', `type=volume,source=${storageMount.name},target=/opensandbox-data`,
    '--entrypoint=/app/.venv/bin/python3', image, '-c', pyCode,
  ], undefined, commandEnv).toString().trim();

  const initialContainer = inspectOpenSandboxContainer({dc, run});
  assert.equal(initialContainer?.image, SOURCE_1_3_0);
  const storageMount = validateOpenSandboxStorageMount(initialContainer.storageMounts[0]);
  const configMount = validateOpenSandboxConfigMount(initialContainer.configMounts[0]);
  const originalConfigBytes = await readFile(configMount.source);
  const originalConfigText = originalConfigBytes.toString('utf8');
  const sourceExecdImage = parseOpenSandboxExecdImageFromToml(originalConfigText);
  const targetExecdImage = `docker.io/opensandbox/execd@sha256:${'b'.repeat(64)}`;
  const sourceEgressImage = parseOpenSandboxEgressImageFromToml(originalConfigText);
  const targetEgressImage = `ghcr.io/summersec/deepsonar-egress@sha256:${'a'.repeat(64)}`;
  verifyOpenSandboxContainer({dc, run, expectedImage: SOURCE_1_3_0, expectedExecdImage: sourceExecdImage, expectedEgressImage: sourceEgressImage});

  // 2. Verify zero active sandboxes, stop 1.3.0, assert real upstream SQLite DB exists, seed sentinel row, and take quiesced backup.
  assert.deepEqual(assertNoActiveOpenSandboxSandboxes({dc, run}), {stopped: false, active: 0});
  stopOpenSandbox({dc, run});

  const beforeMeta = JSON.parse(inspectVolumeSql(storageMount, SOURCE_1_3_0, `
import hashlib, json, os, sqlite3
db = "/opensandbox-data/opensandbox.db"
assert os.path.isfile(db) and os.path.getsize(db) > 0, "expected non-empty opensandbox.db"
conn = sqlite3.connect(db)
tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()]
assert len(tables) >= 1, f"expected upstream tables, got {tables}"
conn.execute("CREATE TABLE IF NOT EXISTS deepsonar_upgrade_sentinel (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
conn.execute("INSERT OR REPLACE INTO deepsonar_upgrade_sentinel VALUES ('phase', 'pre-1.3.1')")
conn.commit()
schema_sql = [r[0] for r in conn.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").fetchall()]
assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
conn.close()
sha = hashlib.sha256(open(db, "rb").read()).hexdigest()
print(json.dumps({"tables": tables, "schema": schema_sql, "sha": sha}))
`));

  const generation = randomUUID();
  const backupReceipt = await backupOpenSandboxData({
    dc, run, spawn, commandEnv, schedulerImage: HELPER_TAR_IMAGE, recovery, generation, storageMount, durablePrivateWrite,
  });
  await verifyOpenSandboxBackup({
    run, spawn, commandEnv, schedulerImage: HELPER_TAR_IMAGE, recovery, generation, backup: backupReceipt,
  });
  const configBackupReceipt = await backupOpenSandboxConfig({
    configMount, recovery, generation, expectedExecdImage: sourceExecdImage, expectedEgressImage: sourceEgressImage, durablePrivateWrite,
  });
  await verifyOpenSandboxConfigBackup({
    recovery, generation, backup: configBackupReceipt, expectedExecdImage: sourceExecdImage, expectedEgressImage: sourceEgressImage,
  });

  // 3. Upgrade the SAME non-empty SQLite volume from 1.3.0 -> 1.3.1 + execd & egress config rewrite and confirm real readiness & live config verification.
  await writeEnv(target131);
  await applyOpenSandboxConfig({configMount, targetExecdImage, targetEgressImage});
  await startAndVerifyOpenSandbox({
    dc, run, expectedImage: target131, expectedExecdImage: targetExecdImage, expectedEgressImage: targetEgressImage,
    readyTimeoutMs: 120_000, pollIntervalMs: 1000,
  });
  verifyOpenSandboxContainer({dc, run, expectedImage: target131, expectedExecdImage: targetExecdImage, expectedEgressImage: targetEgressImage});

  assert.deepEqual(await readFile(configMount.source),
    Buffer.from(originalConfigBytes.toString('utf8')
      .replace(sourceExecdImage, targetExecdImage)
      .replace(sourceEgressImage, targetEgressImage)),
    'startup and upgrade must only change the execd and Egress digests');
  // 4. Stop 1.3.1 and record migrated volume state (adding a 1.3.1-only marker write).
  stopOpenSandbox({dc, run});
  const after131Sha = inspectVolumeSql(storageMount, target131, `
import hashlib, sqlite3
db = "/opensandbox-data/opensandbox.db"
conn = sqlite3.connect(db)
conn.execute("INSERT OR REPLACE INTO deepsonar_upgrade_sentinel VALUES ('phase', 'post-1.3.1')")
conn.commit()
assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
conn.close()
print(hashlib.sha256(open(db, "rb").read()).hexdigest())
`);

  // 5. Mid-restore failure (valid tar.gz with corrupt SQLite DB) must reject BEFORE cutover and preserve the 1.3.1 volume byte-for-byte.
  const badGen = randomUUID();
  const badArchive = run([
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--entrypoint=/app/.venv/bin/python3', SOURCE_1_3_0, '-c', `
import io, sys, tarfile
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w:gz") as tar:
    data = b"SQLite format 3\\x00" + b"\\xff" * 4096
    info = tarfile.TarInfo("./opensandbox.db")
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))
sys.stdout.buffer.write(buf.getvalue())
`,
  ], undefined, commandEnv);
  const badSha = createHash('sha256').update(badArchive).digest('hex');
  await durablePrivateWrite(join(recovery, opensandboxBackupFilename(badGen)), badArchive);
  await assert.rejects(() => restoreOpenSandboxData({
    dc, run, commandEnv, schedulerImage: HELPER_TAR_IMAGE, restoreImage: SOURCE_1_3_0,
    recovery, generation: badGen, storageMount,
    backup: {file: opensandboxBackupFilename(badGen), sha256: badSha},
  }));
  const shaAfterFailedRestore = inspectVolumeSql(storageMount, target131, `
import hashlib, os
entries = [name for name in os.listdir("/opensandbox-data") if name.startswith(".deepsonar-restore-")]
assert entries == [], f"leftover staging entries: {entries}"
print(hashlib.sha256(open("/opensandbox-data/opensandbox.db", "rb").read()).hexdigest())
`);
  assert.equal(shaAfterFailedRestore, after131Sha, 'failed staged restore must leave migrated 1.3.1 volume untouched');
  assert.equal(inspectOpenSandboxContainer({dc, run})?.running, false, 'opensandbox must remain stopped after failed restore');

  // 6. Real staged rollback restore using verified 1.3.0 backup, recreate stopped container, and restart 1.3.0.
  const restored = await restoreOpenSandboxData({
    dc, run, spawn, commandEnv, schedulerImage: HELPER_TAR_IMAGE, restoreImage: SOURCE_1_3_0,
    recovery, generation, storageMount, backup: backupReceipt,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.sqlite_verified, 1);

  await writeEnv(SOURCE_1_3_0);
  // Also mutate an unrelated setting before restore to verify byte-exact rollback restoration.
  await writeFile(configMount.source, `${await readFile(configMount.source, 'utf8')}\n# unrelated-preparing-edit\n`, 'utf8');
  await restoreOpenSandboxConfig({
    configMount, recovery, generation, backup: configBackupReceipt, expectedExecdImage: sourceExecdImage, expectedEgressImage: sourceEgressImage,
  });
  assert.deepEqual(await readFile(configMount.source), originalConfigBytes, 'rollback must restore original config.toml byte-for-byte');
  recreateStoppedOpenSandbox({dc, run, expectedImage: SOURCE_1_3_0, forceRecreate: true});
  await startAndVerifyOpenSandbox({
    dc, run, expectedImage: SOURCE_1_3_0, expectedExecdImage: sourceExecdImage, expectedEgressImage: sourceEgressImage,
    readyTimeoutMs: 120_000, pollIntervalMs: 1000,
  });
  verifyOpenSandboxContainer({dc, run, expectedImage: SOURCE_1_3_0, expectedExecdImage: sourceExecdImage, expectedEgressImage: sourceEgressImage});

  assert.deepEqual(await readFile(configMount.source), originalConfigBytes, 'rollback restart must preserve original bytes');
  stopOpenSandbox({dc, run});
  const afterRollback = JSON.parse(inspectVolumeSql(storageMount, SOURCE_1_3_0, `
import json, os, sqlite3
entries = [name for name in os.listdir("/opensandbox-data") if name.startswith(".deepsonar-restore-")]
assert entries == [], f"leftover restore dirs: {entries}"
conn = sqlite3.connect("/opensandbox-data/opensandbox.db")
assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
phase = conn.execute("SELECT v FROM deepsonar_upgrade_sentinel WHERE k='phase'").fetchone()[0]
schema_sql = [r[0] for r in conn.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").fetchall()]
conn.close()
print(json.dumps({"phase": phase, "schema": schema_sql}))
`));
  assert.equal(afterRollback.phase, 'pre-1.3.1');
  assert.deepEqual(afterRollback.schema, beforeMeta.schema);
});

test('#1693 real Docker isolated non-empty SQLite volume: main 1.3.1 (old execd/egress) -> pinned 1.3.2 -> staged rollback to 1.3.1', {
  skip: process.env.DEEPSONAR_FENCE_PG_TEST !== '1',
  timeout: 300_000,
}, async t => {
  const pinned = await readPinnedOpenSandboxImages();
  assert.notEqual(SOURCE_MAIN_1_3_1, pinned.serverImage);
  assert.notEqual(SOURCE_MAIN_EXECD_1_3_0, pinned.execdImage);
  assert.notEqual(SOURCE_MAIN_EGRESS_1_3_0, pinned.egressImage);

  const directory = await mkdtemp(join(tmpdir(), 'ds-os-upg-131-'));
  const recovery = join(directory, '.upgrade');
  const opensandboxDir = join(directory, 'opensandbox');
  await mkdir(recovery, {recursive: true, mode: 0o700});
  await mkdir(opensandboxDir, {recursive: true, mode: 0o755});
  for (const name of ['config.toml', 'management-health.py', 'resource-preflight.py', 'ipv6_support.py', 'dockerenv']) {
    await copyFile(resolve(DEPLOY_DIR, 'opensandbox', name), join(opensandboxDir, name));
  }

  // Rewrite copied config.toml back to main's pre-upgrade execd and egress digests before recording baseline bytes.
  const configPath = join(opensandboxDir, 'config.toml');
  const branchConfigText = await readFile(configPath, 'utf8');
  assert.ok(branchConfigText.includes(pinned.execdImage), 'expected copied config.toml to include pinned execd digest');
  assert.ok(branchConfigText.includes(pinned.egressImage), 'expected copied config.toml to include pinned egress digest');
  const seededConfigText = branchConfigText
    .replace(pinned.execdImage, SOURCE_MAIN_EXECD_1_3_0)
    .replace(pinned.egressImage, SOURCE_MAIN_EGRESS_1_3_0);
  await writeFile(configPath, seededConfigText, 'utf8');
  const originalConfigBytes = await readFile(configPath);
  const originalConfigText = originalConfigBytes.toString('utf8');
  assert.equal(parseOpenSandboxExecdImageFromToml(originalConfigText), SOURCE_MAIN_EXECD_1_3_0);
  assert.equal(parseOpenSandboxEgressImageFromToml(originalConfigText), SOURCE_MAIN_EGRESS_1_3_0);

  const project = `ds-os-upg-131-${randomUUID().slice(0, 8)}`;
  const apiKey = randomBytes(24).toString('hex');
  const envPath = join(directory, '.env');
  const composePath = join(directory, 'compose.yml');

  await writeFile(composePath, `services:
  opensandbox-resource-preflight:
    image: \${OPENSANDBOX_SERVER_IMAGE}
    restart: "no"
    network_mode: none
    read_only: true
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    entrypoint: ["/app/.venv/bin/python3", "/etc/opensandbox/resource-preflight.py"]
    environment:
      OPENSANDBOX_CHECK_IMAGE: \${OPENSANDBOX_SERVER_IMAGE}
    volumes:
      - ./opensandbox/resource-preflight.py:/etc/opensandbox/resource-preflight.py:ro
      - /var/run/docker.sock:/var/run/docker.sock:ro
  opensandbox:
    depends_on:
      opensandbox-resource-preflight:
        condition: service_completed_successfully
    image: \${OPENSANDBOX_SERVER_IMAGE}
    entrypoint: ["/app/.venv/bin/python3", "-I", "/etc/opensandbox/ipv6_support.py"]
    restart: unless-stopped
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      SANDBOX_CONFIG_PATH: /etc/opensandbox/config.toml
      OPENSANDBOX_SERVER_API_KEY: \${OPEN_SANDBOX_API_KEY}
      OPENSANDBOX_PROBE_PORT: "8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./opensandbox/config.toml:/etc/opensandbox/config.toml:ro
      - ./opensandbox/ipv6_support.py:/etc/opensandbox/ipv6_support.py:ro
      - ./opensandbox/management-health.py:/etc/opensandbox/management-health.py:ro
      - ./opensandbox/dockerenv:/.dockerenv:ro
      - opensandbox-data:/var/lib/opensandbox
volumes:
  opensandbox-data:
`, 'utf8');

  const writeEnv = image => writeFile(envPath, `OPEN_SANDBOX_API_KEY=${apiKey}\n${OPENSANDBOX_ENV_KEY}=${image}\n`, {mode: 0o600});
  await writeEnv(SOURCE_MAIN_1_3_1);

  const commandEnv = {...process.env};
  delete commandEnv[OPENSANDBOX_ENV_KEY];
  const compose = ['compose', '-p', project, '--env-file', envPath, '-f', composePath];
  const {run, dc} = createMaintenanceTransport({compose, commandEnv});

  t.after(async () => {
    try {
      spawnSync('docker', [...compose, 'down', '--volumes', '--remove-orphans'], {stdio: 'ignore', timeout: 60_000});
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  // Pre-pull both real source (main 1.3.1 + old execd/egress) and target (pinned 1.3.2) digests plus helper.
  ensureOpenSandboxImagePulled({run, commandEnv, targetImage: SOURCE_MAIN_1_3_1});
  ensureOpenSandboxImagePulled({run, commandEnv, targetImage: pinned.serverImage});
  ensureOpenSandboxExecdImagePulled({run, commandEnv, targetExecdImage: SOURCE_MAIN_EXECD_1_3_0});
  ensureOpenSandboxExecdImagePulled({run, commandEnv, targetExecdImage: pinned.execdImage});
  ensureOpenSandboxEgressImagePulled({run, commandEnv, targetEgressImage: SOURCE_MAIN_EGRESS_1_3_0});
  ensureOpenSandboxEgressImagePulled({run, commandEnv, targetEgressImage: pinned.egressImage});
  if (run(['image', 'inspect', HELPER_TAR_IMAGE], undefined, commandEnv, [0, 1]).status !== 0) {
    run(['pull', HELPER_TAR_IMAGE], undefined, commandEnv);
  }

  // 1. Boot real main 1.3.1 Server with old execd/egress config.toml.
  await startAndVerifyOpenSandbox({
    dc, run, expectedImage: SOURCE_MAIN_1_3_1, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0,
    readyTimeoutMs: 120_000, pollIntervalMs: 1000,
  });
  verifyOpenSandboxContainer({
    dc, run, expectedImage: SOURCE_MAIN_1_3_1, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0,
  });

  const inspectVolumeSql = (storageMount, image, pyCode) => run([
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m',
    '--mount', `type=volume,source=${storageMount.name},target=/opensandbox-data`,
    '--entrypoint=/app/.venv/bin/python3', image, '-c', pyCode,
  ], undefined, commandEnv).toString().trim();

  const initialContainer = inspectOpenSandboxContainer({dc, run});
  assert.equal(initialContainer?.image, SOURCE_MAIN_1_3_1);
  const storageMount = validateOpenSandboxStorageMount(initialContainer.storageMounts[0]);
  const configMount = validateOpenSandboxConfigMount(initialContainer.configMounts[0]);

  // 2. Assert zero active sandboxes, stop 1.3.1, seed SQLite sentinel, and take + verify backups.
  assert.deepEqual(assertNoActiveOpenSandboxSandboxes({dc, run}), {stopped: false, active: 0});
  stopOpenSandbox({dc, run});

  const beforeMeta = JSON.parse(inspectVolumeSql(storageMount, SOURCE_MAIN_1_3_1, `
import hashlib, json, os, sqlite3
db = "/opensandbox-data/opensandbox.db"
assert os.path.isfile(db) and os.path.getsize(db) > 0, "expected non-empty opensandbox.db"
conn = sqlite3.connect(db)
tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()]
assert len(tables) >= 1, f"expected upstream tables, got {tables}"
conn.execute("CREATE TABLE IF NOT EXISTS deepsonar_upgrade_sentinel (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
conn.execute("INSERT OR REPLACE INTO deepsonar_upgrade_sentinel VALUES ('phase', 'pre-1.3.2')")
conn.commit()
schema_sql = [r[0] for r in conn.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").fetchall()]
assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
conn.close()
sha = hashlib.sha256(open(db, "rb").read()).hexdigest()
print(json.dumps({"tables": tables, "schema": schema_sql, "sha": sha}))
`));

  const generation = randomUUID();
  const backupReceipt = await backupOpenSandboxData({
    dc, run, spawn, commandEnv, schedulerImage: HELPER_TAR_IMAGE, recovery, generation, storageMount, durablePrivateWrite,
  });
  await verifyOpenSandboxBackup({
    run, spawn, commandEnv, schedulerImage: HELPER_TAR_IMAGE, recovery, generation, backup: backupReceipt,
  });
  const configBackupReceipt = await backupOpenSandboxConfig({
    configMount, recovery, generation, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0, durablePrivateWrite,
  });
  await verifyOpenSandboxConfigBackup({
    recovery, generation, backup: configBackupReceipt, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0,
  });

  // 3. Upgrade the SAME non-empty SQLite volume from main 1.3.1 (old execd/egress) -> all 3 real pinned 1.3.2 images.
  await writeEnv(pinned.serverImage);
  await applyOpenSandboxConfig({configMount, targetExecdImage: pinned.execdImage, targetEgressImage: pinned.egressImage});
  await startAndVerifyOpenSandbox({
    dc, run, expectedImage: pinned.serverImage, expectedExecdImage: pinned.execdImage, expectedEgressImage: pinned.egressImage,
    readyTimeoutMs: 120_000, pollIntervalMs: 1000,
  });
  verifyOpenSandboxContainer({
    dc, run, expectedImage: pinned.serverImage, expectedExecdImage: pinned.execdImage, expectedEgressImage: pinned.egressImage,
  });
  assert.deepEqual(
    await readFile(configMount.source),
    Buffer.from(originalConfigText
      .replace(SOURCE_MAIN_EXECD_1_3_0, pinned.execdImage)
      .replace(SOURCE_MAIN_EGRESS_1_3_0, pinned.egressImage)),
    '1.3.1 -> 1.3.2 upgrade must only replace execd and egress digests in config.toml',
  );

  // 4. Stop 1.3.2 and record a post-1.3.2 marker write on the volume.
  stopOpenSandbox({dc, run});
  inspectVolumeSql(storageMount, pinned.serverImage, `
import sqlite3
db = "/opensandbox-data/opensandbox.db"
conn = sqlite3.connect(db)
conn.execute("INSERT OR REPLACE INTO deepsonar_upgrade_sentinel VALUES ('phase', 'post-1.3.2')")
conn.commit()
assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
conn.close()
`);

  // 5. Roll back to real main 1.3.1 + old execd/egress config and verified pre-1.3.2 SQLite backup.
  const restored = await restoreOpenSandboxData({
    dc, run, spawn, commandEnv, schedulerImage: HELPER_TAR_IMAGE, restoreImage: SOURCE_MAIN_1_3_1,
    recovery, generation, storageMount, backup: backupReceipt,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.sqlite_verified, 1);

  await writeEnv(SOURCE_MAIN_1_3_1);
  await restoreOpenSandboxConfig({
    configMount, recovery, generation, backup: configBackupReceipt, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0,
  });
  assert.deepEqual(await readFile(configMount.source), originalConfigBytes, 'rollback must restore original main 1.3.1 config.toml byte-for-byte');
  recreateStoppedOpenSandbox({dc, run, expectedImage: SOURCE_MAIN_1_3_1, forceRecreate: true});
  await startAndVerifyOpenSandbox({
    dc, run, expectedImage: SOURCE_MAIN_1_3_1, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0,
    readyTimeoutMs: 120_000, pollIntervalMs: 1000,
  });
  verifyOpenSandboxContainer({
    dc, run, expectedImage: SOURCE_MAIN_1_3_1, expectedExecdImage: SOURCE_MAIN_EXECD_1_3_0, expectedEgressImage: SOURCE_MAIN_EGRESS_1_3_0,
  });

  stopOpenSandbox({dc, run});
  const afterRollback = JSON.parse(inspectVolumeSql(storageMount, SOURCE_MAIN_1_3_1, `
import json, os, sqlite3
entries = [name for name in os.listdir("/opensandbox-data") if name.startswith(".deepsonar-restore-")]
assert entries == [], f"leftover restore dirs: {entries}"
conn = sqlite3.connect("/opensandbox-data/opensandbox.db")
assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
phase = conn.execute("SELECT v FROM deepsonar_upgrade_sentinel WHERE k='phase'").fetchone()[0]
schema_sql = [r[0] for r in conn.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").fetchall()]
conn.close()
print(json.dumps({"phase": phase, "schema": schema_sql}))
`));
  assert.equal(afterRollback.phase, 'pre-1.3.2');
  assert.deepEqual(afterRollback.schema, beforeMeta.schema);
});

test('#1977 real pinned OpenSandbox Server, Execd, and Egress digests are remotely reachable and pullable', {
  skip: process.env.DEEPSONAR_FENCE_PG_TEST !== '1',
  timeout: 300_000,
}, async () => {
  const pinned = await readPinnedOpenSandboxImages();
  const manifestResult = await verifyOpenSandboxImagesReachable(pinned);
  assert.equal(manifestResult.ok, true);
  assert.equal(manifestResult.checked.length, 3);
  const commandEnv = {...process.env};
  const {run} = createMaintenanceTransport({compose: ['compose', '-p', 'os-pins-check'], commandEnv});
  ensureOpenSandboxImagePulled({run, commandEnv, targetImage: pinned.serverImage});
  ensureOpenSandboxExecdImagePulled({run, commandEnv, targetExecdImage: pinned.execdImage});
  ensureOpenSandboxEgressImagePulled({run, commandEnv, targetEgressImage: pinned.egressImage});
});

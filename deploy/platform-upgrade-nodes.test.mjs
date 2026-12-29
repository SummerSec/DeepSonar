import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile, rm, stat, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagedNodeRunner, validateNodeInventory, NODE_ACTOR_BOOTSTRAP } from "./platform-upgrade-nodes.mjs";
import { maintenanceNodes } from "./platform-upgrade-maintenance-nodes.mjs";
import { maintenanceHostAdapter } from "./platform-upgrade-maintenance-host.mjs";
import { EGRESS_CONFIG_CHECK_PY, OPENSANDBOX_ENV_KEY, parseOpenSandboxEgressImageFromToml } from "./platform-upgrade-opensandbox.mjs";
import { PREFLIGHT_RESULT_SCHEMA } from "./platform-upgrade-preflight.mjs";

const generation = "12345678-1234-1234-1234-123456789abc";
const digest = `sha256:${"a".repeat(64)}`;
const token = "fixture-generation-token-not-production";
const images = Object.fromEntries(["scheduler", "web", "image-admission"].map(key => [key, `ghcr.io/summersec/deepsonar-${key}@${digest}`]));
async function fixture(kind = "worker", { id = "fixture", withPreflight = false, initialOpenSandboxImage = null, opensandboxMounts = [], opensandboxConfigPath = null, onBinaryRun, spawnDocker } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "managed-node-"));
  await writeFile(join(directory, "compose.yml"), "services: {}\n");
  const node = { id, kind, ssh_host: "fixture@managed.example", directory, project: `managed-fixture-${directory.split("/").at(-1).toLowerCase()}`, compose_files: ["compose.yml"] };
  const services = kind === "worker" ? ["worker-agent", "opensandbox"] : ["scheduler", "web", "image-admission"];
  const calls = [];
  const binaryCalls = [];
  const cachedImages = new Set();
  const opensandboxConfigAbs = opensandboxConfigPath ? join(directory, opensandboxConfigPath) : null;
  let liveWorkerConfigText = null;
  let rows = initialOpenSandboxImage ? [{
    Id: "2".repeat(64),
    Config: {
      Labels: { "com.docker.compose.project": node.project, "com.docker.compose.project.working_dir": directory, "com.docker.compose.service": "opensandbox" },
      Env: [],
      Image: initialOpenSandboxImage,
    },
    State: { Running: true },
    Mounts: [
      ...opensandboxMounts,
      ...(opensandboxConfigAbs ? [{ Type: "bind", Source: opensandboxConfigAbs, Destination: "/etc/opensandbox/config.toml", RW: false }] : []),
    ],
  }] : [];
  let failUp = false;
  let lastEnvelope;
  const run = async args => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "inspect") {
      if (!cachedImages.has(args[2])) throw new Error("image not cached");
      return "";
    }
    if (args[0] === "pull") {
      cachedImages.add(args[1]);
      return "";
    }
    if (args[0] === "inspect") return JSON.stringify(rows);
    if (args[0] === "exec") {
      if (args.includes("/app/.venv/bin/python3")) {
        const osRow = rows.find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox");
        const cfgMount = osRow?.Mounts?.find(m => m.Destination === "/etc/opensandbox/config.toml");
        const text = liveWorkerConfigText ?? (cfgMount ? await readFile(cfgMount.Source, "utf8") : "");
        const imgMatch = text.match(/image\s*=\s*"([^"]+)"/);
        const bytes = Buffer.from(text, "utf8");
        return JSON.stringify({
          image: imgMatch?.[1] ?? "",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes_base64: bytes.toString("base64"),
        });
      }
      return JSON.stringify({ version: "0.5.7", schema_version: 60, generation, runtime_role: "candidate_role", phase: "preparing", unrelated: "must-not-leak" });
    }
    assert.equal(args[0], "compose");
    assert.ok(args.includes(node.project));
    assert.ok(args.includes(directory));
    if (args.includes("config") && args.includes("--format")) return JSON.stringify({ name: node.project,
      services: {
        ...Object.fromEntries(services.map(service => [service, {
          ...(service === "worker-agent" ? { image: "node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e" } : {}),
          ...(service === "opensandbox" && (opensandboxMounts.length || opensandboxConfigPath) ? {
            volumes: [
              ...(opensandboxMounts.length ? [{ type: "volume", target: "/var/lib/opensandbox" }] : []),
              ...(opensandboxConfigPath ? [{ type: "bind", source: opensandboxConfigPath, target: "/etc/opensandbox/config.toml", read_only: true }] : []),
            ],
          } : {}),
          environment: service === "worker-agent" ? { DEEPSONAR_WORKER_NODE_ID: node.id } : service === "scheduler" ? { DATABASE_URL: "postgres://old:old@remote-db:5432/original?sslmode=require" } : {},
        }])),
        ...(withPreflight ? { "opensandbox-resource-preflight": { image: initialOpenSandboxImage ?? "docker.io/opensandbox/server@sha256:" + "0".repeat(64) } } : {}),
      } });
    if (args.includes("ps")) return rows.map(row => row.Id).join("\n");
    if (args.includes("stop")) { for (const row of rows) row.State.Running = false; return ""; }
    if (args.includes("up")) {
      if (failUp) throw new Error("fixture interrupted up");
      if (args.includes("--exit-code-from")) return "";
      const overlayFile = args[args.lastIndexOf("--file") + 1];
      const overlay = JSON.parse(await readFile(overlayFile, "utf8"));
      rows = services.map((service, i) => {
        const entry = overlay.services[service] ?? {};
        const prev = rows.find(row => row.Config.Labels["com.docker.compose.service"] === service);
        const overlayMounts = (entry.volumes ?? []).map(volume => ({ Type: "bind", Source: volume.source, Destination: volume.target, RW: !volume.read_only }));
        if (service === "opensandbox") {
          const nextCfg = overlayMounts.find(m => m.Destination === "/etc/opensandbox/config.toml");
          if (nextCfg) liveWorkerConfigText = null;
        }
        return { Id: String(i + 1).repeat(64), Config: {
          Labels: { "com.docker.compose.project": node.project, "com.docker.compose.project.working_dir": directory, "com.docker.compose.service": service },
          Env: Object.entries(entry.environment ?? {}).map(([key, value]) => `${key}=${value.replaceAll("$$", "$")}`), Image: entry.image ?? prev?.Config.Image,
        }, State: { Running: true, StartedAt: "2026-12-19T02:00:00Z" }, Mounts: service === "opensandbox" ? [...opensandboxMounts, ...overlayMounts] : overlayMounts };
      });
      return "";
    }
    if (args.includes("config")) return "";
    throw new Error(`unexpected fixture command ${args.join(" ")}`);
  };
  const runBinary = (args, input) => {
    binaryCalls.push({ args, input });
    if (onBinaryRun) return onBinaryRun(args, input);
    if (args.includes("-czf")) return Buffer.from("worker-os-archive-bytes");
    if (args.includes("-tzf")) return Buffer.from("./\n./opensandbox.db\n");
    if (args.includes("--entrypoint=/app/.venv/bin/python3")) return Buffer.from(JSON.stringify({ restored: true, sqlite_verified: 1 }));
    throw new Error(`unexpected binary command ${args.join(" ")}`);
  };
  const inventory = { nodes: [node] };
  const runner = createManagedNodeRunner({ inventory, registeredWorkerIds: kind === "worker" ? [node.id] : [], transport: async ({ envelope }) => {
    lastEnvelope = envelope;
    assert.equal(createHash("sha256").update(envelope.module).digest("hex"), envelope.module_sha256);
    // Execute the actual transmitted module, with Docker replaced by an isolated fixture.
    const module = await import(`data:text/javascript;base64,${Buffer.from(envelope.module).toString("base64")}`);
    return module.execute(envelope.request, spawnDocker ? { run, spawnSync: spawnDocker } : { run, runBinary });
  } });
  return { directory, node, inventory, runner, run, runBinary, calls, binaryCalls, rows: () => rows, envelope: () => lastEnvelope,
    setLiveWorkerConfigText: value => { liveWorkerConfigText = value; },
    failUp: value => { failUp = value; }, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
const workerRequest = { id: "fixture", generation, version: "0.5.7", generationToken: token, workerScript: "// trusted worker candidate\n", workerContract: "// trusted worker contract\n" };
workerRequest.workerScriptSha256 = createHash("sha256").update(workerRequest.workerScript).digest("hex");
workerRequest.workerContractSha256 = createHash("sha256").update(workerRequest.workerContract).digest("hex");

test("inventory is explicit, binds every remote worker and rejects target expansion", () => {
  const node = { id: "w", kind: "worker", ssh_host: "ops@worker.example", directory: "/srv/deepsonar", project: "worker", compose_files: ["deploy/compose.yml"] };
  assert.equal(validateNodeInventory({ nodes: [node] }, ["w"]).nodes.length, 1);
  assert.throws(() => createManagedNodeRunner({ inventory: { nodes: [node] } }), /IDs are required/);
  for (const patch of [{ ssh_host: "-oProxyCommand=evil" }, { ssh_host: "worker;evil" }, { directory: "/srv/../other" }, { project: "--all" }, { compose_files: ["../other.yml"] }, { extra: true }]) {
    assert.throws(() => validateNodeInventory({ nodes: [{ ...node, ...patch }] }, ["w"]));
  }
  assert.throws(() => validateNodeInventory({ nodes: [] }, ["w"]), /match all/);
  assert.throws(() => validateNodeInventory({ nodes: [node, node] }), /duplicate/);
  assert.equal(NODE_ACTOR_BOOTSTRAP.includes(token), false);
});

test("worker preparation is private, target-bound, repeatable and verifies installed bytes and token hash", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.runner.prepareWorker({ ...workerRequest, workerScriptSha256: "0".repeat(64) }), /content hash mismatch/);
    assert.equal(f.calls.some(args => args.includes("stop")), false);
    const result = await f.runner.prepareWorker(workerRequest);
    assert.equal(result.generation, generation);
    assert.equal(result.token_sha256, createHash("sha256").update(token).digest("hex"));
    assert.equal(JSON.stringify(result).includes(token), false);
    for (const name of ["compose.json", "node.json", "worker-register.mjs", "worker-register-contract.mjs"]) {
      assert.equal((await stat(join(f.directory, ".upgrade", generation, name))).mode & 0o777, 0o600);
    }
    assert.equal(f.calls.flat().some(arg => arg.includes(token)), false);
    assert.ok(f.calls.findIndex(args => args.includes("stop")) < f.calls.findIndex(args => args.includes("up")));
    assert.deepEqual(await f.runner.inspect({ id: "fixture", generation }), result);
    assert.deepEqual(await f.runner.prepareWorker(workerRequest), result);
    const stops = f.calls.filter(args => args.includes("stop")).length;
    await assert.rejects(() => f.runner.prepareWorker({ ...workerRequest, generationToken: "different-token-with-sufficient-entropy" }), /different candidate/);
    assert.equal(f.calls.filter(args => args.includes("stop")).length, stops);
    await assert.rejects(() => f.runner.prepareWorker({ ...workerRequest, id: "not-listed" }), /absent/);
    await writeFile(join(f.directory, ".upgrade", generation, "worker-register.mjs"), "tampered");
    await assert.rejects(() => f.runner.inspect({ id: "fixture", generation }), /script bytes/);
    const fenced = await f.runner.fence({ id: "fixture", generation });
    assert.equal(fenced.stopped, true);
    assert.ok(f.rows().every(row => !row.State.Running));
  } finally { await f.cleanup(); }
});

test("interrupted candidate start can resume only the identical generation payload", async () => {
  const f = await fixture();
  try {
    f.failUp(true);
    await assert.rejects(() => f.runner.prepareWorker(workerRequest), /interrupted up/);
    f.failUp(false);
    assert.equal((await f.runner.prepareWorker(workerRequest)).version, "0.5.7");
    f.rows()[0].Config.Labels["com.docker.compose.project"] = "another-project";
    const stops = f.calls.filter(args => args.includes("stop")).length;
    await assert.rejects(() => f.runner.fence({ id: "fixture", generation }), /outside the inventory/);
    assert.equal(f.calls.filter(args => args.includes("stop")).length, stops);
  } finally { await f.cleanup(); }
});

test("control preparation pins all three images and candidate DB, reports only sanitized maintenance health", async () => {
  const f = await fixture("control");
  try {
    const databaseUrl = "postgres://candidate:p$a$$word@db:5432/candidate";
    const result = await f.runner.prepareControl({ id: "fixture", generation, version: "0.5.7", runtimeRole: "candidate_role", databaseUrl, images });
    assert.equal(result.health.phase, "preparing");
    assert.equal(result.health.unrelated, undefined);
    assert.equal(JSON.stringify(result).includes(databaseUrl), false);
    assert.equal(f.calls.flat().some(arg => arg.includes(databaseUrl)), false);
    assert.deepEqual(result.images, images);
    f.rows()[0].Config.Env = f.rows()[0].Config.Env.map(value => value.startsWith("DATABASE_URL=") ? "DATABASE_URL=postgres://wrong" : value);
    await assert.rejects(() => f.runner.inspect({ id: "fixture", generation }), /candidate identity/);
  } finally { await f.cleanup(); }
});

test("real Compose merge preserves the worker state volume and literal credentials while replacing script binds", { skip: process.env.DEEPSONAR_TEST_MANAGED_NODE_CONTAINERS !== "1" ? "set DEEPSONAR_TEST_MANAGED_NODE_CONTAINERS=1 with the pinned Node image cached" : false }, async () => {
  const { execFileSync } = await import("node:child_process");
  const f = await fixture();
  try {
    await writeFile(join(f.directory, "compose.yml"), JSON.stringify({ services: {
      "worker-agent": { image: "node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e", command: ["node", "-e", "setInterval(()=>{},1000)"], environment: { DEEPSONAR_WORKER_NODE_ID: "fixture" }, volumes: [
        { type: "volume", source: "worker-state", target: "/var/lib/deepsonar-worker" },
        { type: "bind", source: join(f.directory, "old-worker.mjs"), target: "/agent/worker-register.mjs", read_only: true },
      ] }, opensandbox: { image: "node:22" },
    }, volumes: { "worker-state": {} } }));
    const generationToken = "fixture-$literal-$$-token-long-enough";
    await f.runner.prepareWorker({ ...workerRequest, generationToken });
    const config = JSON.parse(execFileSync("docker", ["compose", "--project-directory", f.directory, "--project-name", f.node.project,
      "--file", join(f.directory, "compose.yml"), "--file", join(f.directory, ".upgrade", generation, "compose.json"), "config", "--format", "json"], { encoding: "utf8" }));
    const worker = config.services["worker-agent"];
    assert.equal(worker.environment.DEEPSONAR_WORKER_GENERATION_TOKEN, generationToken.replaceAll("$", () => "$$"));
    assert.ok(worker.volumes.some(volume => volume.type === "volume" && volume.target === "/var/lib/deepsonar-worker"));
    assert.equal(worker.volumes.filter(volume => volume.target === "/agent/worker-register.mjs").length, 1);
    assert.equal(worker.volumes.find(volume => volume.target === "/agent/worker-register.mjs").source, join(f.directory, ".upgrade", generation, "worker-register.mjs"));
    const args = ["compose", "--project-directory", f.directory, "--project-name", f.node.project,
      "--file", join(f.directory, "compose.yml"), "--file", join(f.directory, ".upgrade", generation, "compose.json")];
    try {
      execFileSync("docker", [...args, "up", "--detach", "--no-deps", "--pull", "never", "worker-agent"], { stdio: "pipe" });
      const id = execFileSync("docker", [...args, "ps", "--quiet", "worker-agent"], { encoding: "utf8" }).trim();
      const actual = JSON.parse(execFileSync("docker", ["inspect", id], { encoding: "utf8" }))[0];
      assert.ok(actual.Config.Env.includes(`DEEPSONAR_WORKER_GENERATION_TOKEN=${generationToken}`));
    } finally {
      execFileSync("docker", [...args, "down", "--volumes", "--remove-orphans"], { stdio: "pipe" });
    }

  } finally { await f.cleanup(); }
});


test("remote control database identity preserves its configured endpoint and query", async () => {
  const f = await fixture("control");
  try {
    const result = await f.runner.prepareControl({ id: "fixture", generation, version: "0.5.7", runtimeRole: "candidate_role", images,
      databaseIdentity: { role: "candidate_role", password: "p@ss$literal", database: "candidate_db" } });
    const value = f.rows()[0].Config.Env.find(value => value.startsWith("DATABASE_URL=")).slice("DATABASE_URL=".length);
    const parsed = new URL(value);
    assert.equal(parsed.hostname, "remote-db");
    assert.equal(parsed.port, "5432");
    assert.equal(parsed.search, "?sslmode=require");
    assert.equal(parsed.pathname, "/candidate_db");
    assert.equal(decodeURIComponent(parsed.password), "p@ss$literal");
    assert.equal(result.database_sha256, createHash("sha256").update(value).digest("hex"));
  } finally { await f.cleanup(); }
});

test('structured SSH options reject shell arguments, invalid ports and ambiguous paths', () => {
  for (const sshOptions of [{port: '22'}, {port: 0}, {port: 65536}, {identityFile: '/tmp/key\nProxyCommand=bad'}, {knownHostsFile: 'relative'}, {extraArgs: ['-o', 'ProxyCommand=bad']}, {isolatedConfig: 'yes'}]) {
    assert.throws(() => createManagedNodeRunner({inventory: {nodes: []}, registeredWorkerIds: [], sshOptions}), /invalid SSH/);
  }
});

test('control digest references support bounded registry ports without relaxing service repository or digest', async () => {
  const f = await fixture('control');
  try {
    const input = {id: 'fixture', generation, version: '0.5.7', runtimeRole: 'candidate', databaseUrl: 'postgres://candidate:fixture@db/candidate'};
    for (const ref of [`127.0.0.1:65536/team/deepsonar-scheduler@sha256:${'a'.repeat(64)}`, `127.0.0.1:55000/team/other@sha256:${'a'.repeat(64)}`, '127.0.0.1:55000/team/deepsonar-scheduler:latest']) {
      await assert.rejects(() => f.runner.prepareControl({...input, images: {...images, scheduler: ref}}), /registry port|digest references/);
    }
    const portImages = Object.fromEntries(Object.entries(images).map(([service, ref]) => [service, ref.replace(/^[^/]+/, '127.0.0.1:55000')]));
    assert.deepEqual((await f.runner.prepareControl({...input, images: portImages})).images, portImages);
  } finally { await f.cleanup(); }
});

async function sqliteWorkerVolume(t) {
  const volume = await mkdtemp(join(tmpdir(), "worker-sqlite-"));
  t.after(() => rm(volume, { recursive: true, force: true }));
  const db = join(volume, "opensandbox.db");
  execFileSync("python3", ["-c", [
    "import sqlite3, sys",
    "db = sqlite3.connect(sys.argv[1])",
    "db.execute('CREATE TABLE fixture AS SELECT randomblob(1200000) AS payload')",
    "db.commit()",
    "db.close()",
  ].join("\n"), db]);
  const original = await readFile(db);
  return {
    db, original,
    onBinaryRun(args, input) {
      if (args.includes("-czf")) return execFileSync("tar", ["-czf", "-", "-C", volume, "."], { maxBuffer: 4 * 1024 * 1024 });
      if (args.includes("-tzf")) return execFileSync("tar", ["-tzf", "-"], { input });
      assert.ok(args.includes("--entrypoint=/app/.venv/bin/python3"));
      return execFileSync("python3", ["-c", args.at(-1)], {
        input, env: { ...process.env, OPENSANDBOX_RESTORE_DIR: volume },
      });
    },
  };
}

test("#1695 isolated worker verifies and restores a real compressed SQLite backup above 1 MiB", async t => {
  const source = "docker.io/opensandbox/server@sha256:" + "1".repeat(64);
  const target = "docker.io/opensandbox/server@sha256:" + "2".repeat(64);
  const { db, original, onBinaryRun } = await sqliteWorkerVolume(t);
  const f = await fixture("worker", {
    withPreflight: true, initialOpenSandboxImage: source,
    opensandboxMounts: [{ Type: "volume", Name: "isolated-data", Destination: "/var/lib/opensandbox" }],
    onBinaryRun,
  });
  t.after(f.cleanup);
  const prepare = () => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: target });
  const first = await prepare();
  const archive = join(f.directory, ".upgrade", generation, "opensandbox-data.tar.gz");
  assert.ok((await stat(archive)).size > 1024 * 1024);
  await writeFile(db, "post-upgrade data");
  assert.deepEqual(await prepare(), first);
  assert.equal(f.binaryCalls.filter(c => c.args.includes("-czf")).length, 1);
  await f.runner.prepareWorker({ ...workerRequest, generation: "22222222-2222-4222-8222-222222222222",
    opensandboxImage: source, restoreOpensandboxBackupFromGeneration: generation });
  assert.deepEqual(await readFile(db), original);
  assert.equal(f.binaryCalls.filter(c => c.args.includes("--entrypoint=/app/.venv/bin/python3")).length, 1);
});

test("#1695 invalid worker archive or oversized receipt keeps the worker stopped", async t => {
  const source = "docker.io/opensandbox/server@sha256:" + "1".repeat(64);
  const target = "docker.io/opensandbox/server@sha256:" + "2".repeat(64);
  const f = await fixture("worker", { initialOpenSandboxImage: source,
    opensandboxMounts: [{ Type: "volume", Name: "isolated-data", Destination: "/var/lib/opensandbox" }] });
  t.after(f.cleanup);
  const prepare = () => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: target });
  await prepare();
  const dir = join(f.directory, ".upgrade", generation);
  const archive = join(dir, "opensandbox-data.tar.gz");
  const receipt = join(dir, "opensandbox-backup.json");
  const starts = () => f.calls.filter(args => args.includes("up")).length;
  const before = starts();
  await truncate(archive, 64 * 1024 * 1024 + 1);
  await assert.rejects(prepare, /backup file or size/);
  await assert.rejects(() => f.runner.prepareWorker({ ...workerRequest, generation: "22222222-2222-4222-8222-222222222222",
    opensandboxImage: source, restoreOpensandboxBackupFromGeneration: generation }), /backup file or size/);
  await rm(archive);
  await symlink(receipt, archive);
  await assert.rejects(prepare, { code: "ELOOP" });
  await truncate(receipt, 1024 * 1024 + 1);
  await assert.rejects(prepare, /invalid worker opensandbox backup receipt/);
  assert.equal(starts(), before);
  assert.ok(f.rows().every(row => !row.State.Running));
  assert.ok(!f.binaryCalls.some(c => c.args.includes("--entrypoint=/app/.venv/bin/python3")));
});

test('worker preparation upgrades OpenSandbox with preflight, backs up and restores data volume on rollback, and verifies image digest', async () => {
  const sourceOs = `docker.io/opensandbox/server@sha256:${"1".repeat(64)}`;
  const targetOs = `docker.io/opensandbox/server@sha256:${"2".repeat(64)}`;
  const rollbackGen = "22222222-2222-4222-8222-222222222222";
  const f = await fixture("worker", {
    withPreflight: true,
    initialOpenSandboxImage: sourceOs,
    opensandboxMounts: [{ Type: "volume", Name: "worker_opensandbox-data", Destination: "/var/lib/opensandbox" }],
  });
  try {
    await assert.rejects(() => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: "docker.io/opensandbox/server:1.3.1" }), /candidate opensandbox digest/);
    const result = await f.runner.prepareWorker({ ...workerRequest, opensandboxImage: targetOs });
    assert.equal(result.opensandbox_image, targetOs);
    const overlay = JSON.parse(await readFile(join(f.directory, ".upgrade", generation, "compose.json"), "utf8"));
    assert.equal(overlay.services.opensandbox.image, targetOs);
    assert.equal(overlay.services["opensandbox-resource-preflight"].image, targetOs);
    assert.ok(f.calls.some(args => args.includes("--exit-code-from") && args.includes("opensandbox-resource-preflight")));
    assert.ok(f.binaryCalls.some(call => call.args.includes("-czf")));
    assert.equal((await stat(join(f.directory, ".upgrade", generation, "opensandbox-data.tar.gz"))).mode & 0o777, 0o600);
    assert.deepEqual(await f.runner.inspect({ id: "fixture", generation }), result);

    // Repeating the same generation stays idempotent and verifies backup without recreating a conflicting request_hash.
    assert.deepEqual(await f.runner.prepareWorker({ ...workerRequest, opensandboxImage: targetOs }), result);

    // Running container image drift must fail worker inspection.
    f.rows().find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox").Config.Image = sourceOs;
    await assert.rejects(() => f.runner.inspect({ id: "fixture", generation }), /worker opensandbox image mismatch/);
    f.rows().find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox").Config.Image = targetOs;

    // Rollback generation restores verified backup via staged Python restore and pins OpenSandbox back to sourceOs.
    const rollbackResult = await f.runner.prepareWorker({
      ...workerRequest,
      generation: rollbackGen,
      version: "0.5.6",
      opensandboxImage: sourceOs,
      restoreOpensandboxBackupFromGeneration: generation,
    });
    assert.equal(rollbackResult.opensandbox_image, sourceOs);
    assert.ok(f.binaryCalls.some(call => call.args.includes("--entrypoint=/app/.venv/bin/python3") && call.args.includes(sourceOs)));

    // Tampered backup archive must fail closed on rollback restore before compose up.
    await writeFile(join(f.directory, ".upgrade", generation, "opensandbox-data.tar.gz"), Buffer.from("tampered"));
    const upsBeforeTamper = f.calls.filter(args => args.includes("up")).length;
    await assert.rejects(() => f.runner.prepareWorker({
      ...workerRequest,
      generation: "33333333-3333-4333-8333-333333333333",
      version: "0.5.6",
      opensandboxImage: sourceOs,
      restoreOpensandboxBackupFromGeneration: generation,
    }), /sha256 mismatch/);
    assert.equal(f.calls.filter(args => args.includes("up")).length, upsBeforeTamper);
  } finally { await f.cleanup(); }
});

test('worker rollback fails closed when switched worker is missing backup receipt or backup directory and never starts old image', async () => {
  const sourceOs = `docker.io/opensandbox/server@sha256:${"1".repeat(64)}`;
  const targetOs = `docker.io/opensandbox/server@sha256:${"2".repeat(64)}`;
  const mounts = [{ Type: "volume", Name: "worker_opensandbox-data", Destination: "/var/lib/opensandbox" }];

  // Case 1: Worker switched to targetOs, then opensandbox-backup.json receipt disappeared.
  const f1 = await fixture("worker", { withPreflight: true, initialOpenSandboxImage: sourceOs, opensandboxMounts: mounts });
  try {
    await f1.runner.prepareWorker({ ...workerRequest, opensandboxImage: targetOs });
    await rm(join(f1.directory, ".upgrade", generation, "opensandbox-backup.json"));
    const upsBefore = f1.calls.filter(args => args.includes("up")).length;
    await assert.rejects(() => f1.runner.prepareWorker({
      ...workerRequest,
      generation: "22222222-2222-4222-8222-222222222222",
      version: "0.5.6",
      opensandboxImage: sourceOs,
      restoreOpensandboxBackupFromGeneration: generation,
    }), /backup receipt missing/);
    assert.equal(f1.calls.filter(args => args.includes("up")).length, upsBefore, 'must never start old image without receipt');
    assert.equal(f1.rows().every(row => !row.State.Running), true, 'worker services must remain stopped');
  } finally { await f1.cleanup(); }

  // Case 2: Worker switched to targetOs, then entire prior generation backup directory disappeared.
  const f2 = await fixture("worker", { withPreflight: true, initialOpenSandboxImage: sourceOs, opensandboxMounts: mounts });
  try {
    await f2.runner.prepareWorker({ ...workerRequest, opensandboxImage: targetOs });
    await rm(join(f2.directory, ".upgrade", generation), { recursive: true, force: true });
    const upsBefore = f2.calls.filter(args => args.includes("up")).length;
    await assert.rejects(() => f2.runner.prepareWorker({
      ...workerRequest,
      generation: "22222222-2222-4222-8222-222222222222",
      version: "0.5.6",
      opensandboxImage: sourceOs,
      restoreOpensandboxBackupFromGeneration: generation,
    }), /backup directory missing/);
    assert.equal(f2.calls.filter(args => args.includes("up")).length, upsBefore, 'must never start old image without backup dir');
    assert.equal(f2.rows().every(row => !row.State.Running), true, 'worker services must remain stopped');
  } finally { await f2.cleanup(); }

  // Case 3: Worker never switched (never reached by prior generation and still running sourceOs) can roll back safely.
  const f3 = await fixture("worker", { withPreflight: true, initialOpenSandboxImage: sourceOs, opensandboxMounts: mounts });
  try {
    const res = await f3.runner.prepareWorker({
      ...workerRequest,
      generation: "22222222-2222-4222-8222-222222222222",
      version: "0.5.6",
      opensandboxImage: sourceOs,
      restoreOpensandboxBackupFromGeneration: generation,
    });
    assert.equal(res.opensandbox_image, sourceOs);
  } finally { await f3.cleanup(); }

  // Case 4: Mid-restore failure during worker rollback leaves worker stopped and never starts old image.
  let failRestore = false;
  const f4 = await fixture("worker", {
    withPreflight: true,
    initialOpenSandboxImage: sourceOs,
    opensandboxMounts: mounts,
    onBinaryRun: args => {
      if (args.includes("-czf")) return Buffer.from("worker-os-archive-bytes");
      if (args.includes("-tzf")) return Buffer.from("./\n./opensandbox.db\n");
      if (args.includes("--entrypoint=/app/.venv/bin/python3")) {
        if (failRestore) throw new Error("simulated worker restore ENOSPC");
        return Buffer.from(JSON.stringify({ restored: true, sqlite_verified: 1 }));
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    },
  });
  try {
    await f4.runner.prepareWorker({ ...workerRequest, opensandboxImage: targetOs });
    failRestore = true;
    const upsBefore = f4.calls.filter(args => args.includes("up")).length;
    await assert.rejects(() => f4.runner.prepareWorker({
      ...workerRequest,
      generation: "22222222-2222-4222-8222-222222222222",
      version: "0.5.6",
      opensandboxImage: sourceOs,
      restoreOpensandboxBackupFromGeneration: generation,
    }), /simulated worker restore ENOSPC/);
    assert.equal(f4.calls.filter(args => args.includes("up")).length, upsBefore, 'failed worker restore must never start old image');
    assert.equal(f4.rows().every(row => !row.State.Running), true, 'worker services must remain stopped');
  } finally { await f4.cleanup(); }
});

test("#1695 only a Server change samples the compressed volume before stopping the Worker", async t => {
  const source = "docker.io/opensandbox/server@sha256:" + "1".repeat(64);
  const target = "docker.io/opensandbox/server@sha256:" + "2".repeat(64);
  const volume = await mkdtemp(join(tmpdir(), "worker-size-"));
  t.after(() => rm(volume, { recursive: true, force: true }));
  const db = join(volume, "opensandbox.db");
  const writePayload = mib => execFileSync("python3", ["-c", [
    "import sqlite3, sys",
    "db = sqlite3.connect(sys.argv[1])",
    "db.execute('CREATE TABLE IF NOT EXISTS fixture(payload BLOB)')",
    "db.execute('DELETE FROM fixture')",
    "db.execute('INSERT INTO fixture VALUES(randomblob(?))', (int(sys.argv[2])*1024*1024,))",
    "db.commit()",
    "db.close()",
  ].join("\n"), db, String(mib)]);
  const sizes = [];
  const f = await fixture("worker", {
    initialOpenSandboxImage: source, opensandboxConfigPath: "config.toml",
    opensandboxMounts: [{ Type: "volume", Name: "isolated-data", Destination: "/var/lib/opensandbox" }],
    spawnDocker(command, args, options) {
      assert.equal(command, "docker");
      assert.ok(args.includes("--network=none"));
      if (f.rows()[0].State.Running) assert.ok(args.includes("--pull=never"));
      if (args.includes("--entrypoint=/bin/bash")) {
        assert.ok(args[args.indexOf("--mount") + 1].endsWith(",readonly"));
        return spawnSync("bash", ["-o", "pipefail", "-c", args.at(-1).replace("/opensandbox-data", ".")], { ...options, cwd: volume });
      }
      if (args.includes("-tzf")) return spawnSync("tar", ["-tzf", "-"], options);
      assert.ok(args.includes("-czf") && args[args.indexOf("--mount") + 1].endsWith(",readonly"));
      // Exercise the actual process limit with Docker-like diagnostics.
      const result = spawnSync("sh", ["-c", 'echo "Docker memory warning" >&2; exec tar -czf - -C "$1" .', "fixture", volume], options);
      assert.equal(result.stderr, null);
      sizes.push(result.stdout.length);
      return result;
    },
  });
  t.after(f.cleanup);
  await writeFile(join(f.directory, "config.toml"), [
    "[runtime]", `execd_image = "docker.io/opensandbox/execd@sha256:${"3".repeat(64)}"`,
    "[egress]", `image = "ghcr.io/summersec/deepsonar-egress@sha256:${"4".repeat(64)}"`,
  ].join("\n"));
  const inspect = opensandboxImage => f.runner.inspectSource({ id: "fixture", generation, opensandboxImage });
  await inspect();
  await inspect(source);
  assert.equal(sizes.length, 0);
  writePayload(63);
  f.rows()[0].State.StartedAt = "2026-12-19T01:00:00Z";
  const preflight = await inspect(target);
  assert.equal(preflight.opensandbox_image, source);
  writePayload(65);
  const digest = () => createHash("sha256").update(readFileSync(db)).digest("hex");
  const before = digest();
  await assert.rejects(inspect(target), /exceeds 64 MiB/);
  assert.ok(sizes.length === 2 && sizes[0] < 64 * 1024 * 1024 && sizes[1] > 64 * 1024 * 1024);
  assert.equal(digest(), before);
  assert.ok(f.rows().every(row => row.State.Running));
  assert.equal(f.calls.some(args => args.includes("stop") || args.includes("up")), false);
  await assert.rejects(stat(join(f.directory, ".upgrade")), { code: "ENOENT" });

  // Use the earlier, successful inspection. The volume grew before drain.
  const bound = { ...workerRequest, opensandboxExecdImage: preflight.opensandbox_execd_image,
    opensandboxEgressImage: preflight.opensandbox_egress_image,
    sourceVolume: { identity: preflight.source_volume_identity, configSha256: preflight.opensandbox_config_sha256 } };
  await f.runner.fence({ id: "fixture", generation });
  f.rows()[0].State.Status = "exited";
  await assert.rejects(f.runner.prepareWorker({ ...bound, opensandboxImage: target }), /exceeds 64 MiB/);
  const receipt = JSON.parse(await readFile(join(f.directory, ".upgrade", generation, "opensandbox-backup.json"), "utf8"));
  assert.equal(receipt.kind, "capture_failed");
  assert.equal(receipt.reason, "over_limit");
  const restore = () => f.runner.prepareWorker({ ...bound, generation: "22222222-2222-4222-8222-222222222222",
    opensandboxImage: source, restoreOpensandboxBackupFromGeneration: generation, restoreOpensandboxConfigFromGeneration: generation });
  f.rows()[0].State.StartedAt = "2026-12-19T01:01:00Z";
  await assert.rejects(restore(), /unchanged stopped source/);
  f.rows()[0].State.StartedAt = "2026-12-19T01:00:00Z";
  await assert.rejects(f.runner.prepareWorker({ ...bound, opensandboxImage: target }), /resume rollback/);
  assert.equal(f.calls.some(args => args.includes("up")), false);
  await restore();
  assert.ok(f.rows().every(row => row.State.Running));
  assert.equal(digest(), before);
});

test("#1695 transient capture error cannot be treated as oversize or authorize a changed volume", async t => {
  const source = "docker.io/opensandbox/server@sha256:" + "1".repeat(64);
  const target = "docker.io/opensandbox/server@sha256:" + "2".repeat(64);
  let failCapture = false;
  let volumeHash = "a".repeat(64);
  const f = await fixture("worker", {
    initialOpenSandboxImage: source, opensandboxConfigPath: "config.toml",
    opensandboxMounts: [{ Type: "volume", Name: "worker-data", Destination: "/var/lib/opensandbox" }],
    onBinaryRun(args) {
      if (args.includes("--entrypoint=/bin/bash")) return Buffer.from(volumeHash + "  -");
      if (args.includes("-tzf")) return Buffer.from("./opensandbox.db\n");
      assert.ok(args.includes("-czf"));
      if (failCapture) throw new Error("transient read error");
      return Buffer.from("sample");
    },
  });
  t.after(f.cleanup);
  await writeFile(join(f.directory, "config.toml"), [
    "[runtime]", `execd_image = "docker.io/opensandbox/execd@sha256:${"3".repeat(64)}"`,
    "[egress]", `image = "ghcr.io/summersec/deepsonar-egress@sha256:${"4".repeat(64)}"`,
  ].join("\n"));
  f.rows()[0].State.StartedAt = "2026-12-19T01:00:00Z";
  const initial = await f.runner.inspectSource({ id: "fixture", generation, opensandboxImage: target });
  await f.runner.fence({ id: "fixture", generation });
  f.rows()[0].State.Status = "exited";
  const bound = { ...workerRequest, opensandboxExecdImage: initial.opensandbox_execd_image,
    opensandboxEgressImage: initial.opensandbox_egress_image,
    sourceVolume: { identity: initial.source_volume_identity, configSha256: initial.opensandbox_config_sha256 } };
  failCapture = true;
  await assert.rejects(f.runner.prepareWorker({ ...bound, opensandboxImage: target }), /transient read error/);
  const dir = join(f.directory, ".upgrade", generation);
  assert.equal(JSON.parse(await readFile(join(dir, "opensandbox-backup.json"), "utf8")).reason, "capture_error");
  const restore = () => f.runner.prepareWorker({ ...bound, generation: "22222222-2222-4222-8222-222222222222",
    opensandboxImage: source, restoreOpensandboxBackupFromGeneration: generation, restoreOpensandboxConfigFromGeneration: generation });
  volumeHash = "b".repeat(64);
  await assert.rejects(restore(), /unchanged stopped source/);
  volumeHash = "a".repeat(64);
  await writeFile(join(dir, "node.json"), "{}");
  await assert.rejects(restore(), /unchanged stopped source/);
  assert.equal(f.calls.some(args => args.includes("up")), false);
  assert.ok(f.rows().every(row => !row.State.Running));
});

test("#1695 rollback resumes at B only after independently checking the restored generation on A", async t => {
  const source = "docker.io/opensandbox/server@sha256:" + "1".repeat(64);
  const target = "docker.io/opensandbox/server@sha256:" + "2".repeat(64);
  const execd = "docker.io/opensandbox/execd@sha256:" + "3".repeat(64);
  const egress = "ghcr.io/summersec/deepsonar-egress@sha256:" + "4".repeat(64);
  const fixtures = {};
  let failB = false, lostResponse = true;
  for (const id of ["a", "b"]) {
    const f = fixtures[id] = await fixture("worker", {
      id, initialOpenSandboxImage: source, opensandboxConfigPath: "config.toml",
      opensandboxMounts: [{ Type: "volume", Name: "data-" + id, Destination: "/var/lib/opensandbox" }],
      onBinaryRun(args) {
        if (args.includes("--entrypoint=/bin/bash")) return Buffer.from("a".repeat(64) + "  -");
        if (args.includes("-tzf")) return Buffer.from("./opensandbox.db\n");
        if (!args.includes("--pull=never")) throw new Error("capture error");
        return Buffer.from("sample");
      },
    });
    t.after(f.cleanup);
    f.rows()[0].State.StartedAt = "2026-12-19T01:00:00Z";
    await writeFile(join(f.directory, "config.toml"), `[runtime]\nexecd_image = "${execd}"\n[egress]\nimage = "${egress}"\n`);
  }
  const nodes = maintenanceNodes({
    inventory: { nodes: Object.values(fixtures).map(f => f.node) }, registeredWorkerIds: ["a", "b"],
    run: () => Buffer.from(JSON.stringify({ script: "// script", contract: "// contract" })),
    transport: async ({ envelope }) => {
      if (failB && envelope.request.node.id === "b") throw new Error("B unreachable");
      const mod = await import(`data:text/javascript;base64,${Buffer.from(envelope.module).toString("base64")}`);
      const f = fixtures[envelope.request.node.id];
      return mod.execute(envelope.request, { ...f, run: async args => {
        const output = await f.run(args);
        if (lostResponse && f === fixtures.a && args.includes("up") && args.includes("--wait")) {
          lostResponse = false;
          throw new Error("timeout after recreation");
        }
        return output;
      } });
    },
  });
  const sources = await nodes.inspectSources({ generation, opensandboxImage: target });
  const saved = { workerToken: token, opensandbox: {
    workerSourceVolumes: { a: sources.a.source_volume_identity, b: sources.b.source_volume_identity },
    workerSourceConfigSha256s: { a: sources.a.opensandbox_config_sha256, b: sources.b.opensandbox_config_sha256 },
  } };
  await nodes.fence(generation);
  for (const f of Object.values(fixtures)) f.rows()[0].State.Status = "exited";
  const attempt = { generation, target: { version: "0.5.7" }, saved, values: {}, opensandboxImage: target,
    opensandboxExecdImage: execd, opensandboxEgressImage: egress };
  await assert.rejects(nodes.prepare(attempt), /capture error/);
  const rollback = { ...attempt, generation: "22222222-2222-4222-8222-222222222222", opensandboxImage: source,
    target: { version: "0.5.6" }, restoreOpensandboxConfigFromGeneration: generation, restoreOpensandboxBackupFromGeneration: generation };
  const a = fixtures.a, b = fixtures.b;
  await assert.rejects(nodes.prepare(rollback), /timeout after recreation/);
  const dir = join(a.directory, ".upgrade", rollback.generation);
  await stat(join(dir, "node.json"));
  await assert.rejects(stat(join(dir, "source-restored.json")), { code: "ENOENT" });
  const os = a.rows().find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox");
  const initialStarts = a.calls.filter(args => args.includes("up") || args.includes("stop")).length;
  const osEnv = os.Config.Env;
  os.Config.Env = [];
  await assert.rejects(nodes.prepare(rollback), /rollback identity mismatch/);
  os.Config.Env = osEnv;
  os.Mounts[0].Name = "other-volume";
  await assert.rejects(nodes.prepare(rollback), /rollback identity mismatch/);
  os.Mounts[0].Name = "data-a";
  os.State.Health = { Status: "starting" };
  await assert.rejects(nodes.prepare(rollback), /restored worker instance unavailable/);
  delete os.State.Health;
  await assert.rejects(stat(join(dir, "source-restored.json")), { code: "ENOENT" });
  failB = true;
  await assert.rejects(nodes.prepare(rollback), /B unreachable/);
  await stat(join(dir, "source-restored.json"));
  assert.equal(a.calls.filter(args => args.includes("up") || args.includes("stop")).length, initialStarts);
  assert.ok(a.rows().every(row => row.State.Running));
  assert.ok(b.rows().every(row => !row.State.Running));
  const startCount = a.calls.filter(args => args.includes("up") || args.includes("stop")).length;
  failB = false;
  const agent = a.rows().find(row => row.Config.Labels["com.docker.compose.service"] === "worker-agent");
  const env = agent.Config.Env;
  agent.Config.Env = env.filter(line => !line.startsWith("DEEPSONAR_DEPLOYMENT_GENERATION="));
  await assert.rejects(nodes.prepare(rollback), /generation mismatch/);
  agent.Config.Env = env;
  const mount = a.rows().find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox").Mounts[0];
  mount.Name = "unknown";
  await assert.rejects(nodes.prepare(rollback), /rollback identity mismatch/);
  mount.Name = "data-a";
  assert.ok(b.rows().every(row => !row.State.Running));
  await nodes.prepare(rollback);
  assert.equal(a.calls.filter(args => args.includes("up") || args.includes("stop")).length, startCount);
  assert.ok(b.rows().every(row => row.State.Running));
});

test('worker preparation syncs OpenSandbox execd and egress config via generation overlay, pre-pulls both digests, binds rollback to node actual pre-upgrade source (not old scheduler default), and rejects unsupported or drifted sources before stop', async () => {
  const sourceOs = `docker.io/opensandbox/server@sha256:${"1".repeat(64)}`;
  const oldSchedulerDefaultExecd = `docker.io/opensandbox/execd@sha256:${"6".repeat(64)}`;
  const workerActualSourceExecd = `docker.io/opensandbox/execd@sha256:${"7".repeat(64)}`;
  const targetExecd = `docker.io/opensandbox/execd@sha256:${"8".repeat(64)}`;
  const oldSchedulerDefaultEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${"2".repeat(64)}`;
  const workerActualSourceEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${"3".repeat(64)}`;
  const targetEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${"4".repeat(64)}`;
  const rollbackGen = "44444444-4444-4444-8444-444444444444";
  const f = await fixture("worker", {
    initialOpenSandboxImage: sourceOs,
    opensandboxMounts: [{ Type: "volume", Name: "worker_opensandbox-data", Destination: "/var/lib/opensandbox" }],
    opensandboxConfigPath: "config.toml",
  });
  try {
    const workerOriginalConfig = `[server]\nport = 8080\n\n[runtime]\ntype = "docker"\nexecd_image = "${workerActualSourceExecd}"  # worker-specific official execd\n\n[egress]\nimage = "${workerActualSourceEgress}"  # worker-specific official pin\ndisable_ipv6 = false\n`;
    await writeFile(join(f.directory, "config.toml"), workerOriginalConfig);

    // 1. Pre-stop inspectSource reads worker's actual running execd/egress digests and exact config SHA-256 without stopping containers.
    const inspected = await f.runner.inspectSource({ id: "fixture", generation });
    assert.equal(inspected.opensandbox_image, sourceOs);
    assert.equal(inspected.opensandbox_execd_image, workerActualSourceExecd);
    assert.equal(inspected.opensandbox_egress_image, workerActualSourceEgress);
    assert.equal(inspected.opensandbox_config_sha256, createHash("sha256").update(workerOriginalConfig).digest("hex"));
    assert.equal(f.calls.some(args => args.includes("stop")), false);

    // 2. Host config drift vs running container MUST fail closed before stopping containers.
    f.setLiveWorkerConfigText(workerOriginalConfig);
    await writeFile(join(f.directory, "config.toml"), workerOriginalConfig.replace("disable_ipv6 = false", "disable_ipv6 = true"));
    await assert.rejects(() => f.runner.inspectSource({ id: "fixture", generation }), /differs from running container/);
    await assert.rejects(
      () => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: sourceOs, opensandboxExecdImage: targetExecd, opensandboxEgressImage: targetEgress }),
      /differs from running container/,
    );
    assert.equal(f.calls.some(args => args.includes("stop")), false);
    await writeFile(join(f.directory, "config.toml"), workerOriginalConfig);
    f.setLiveWorkerConfigText(null);

    // 3. Expected source digest mismatch or unsupported candidate digest MUST fail closed before stopping containers.
    await assert.rejects(
      () => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: sourceOs, opensandboxExecdImage: "mirror.example/execd:latest", opensandboxEgressImage: targetEgress }),
      /candidate opensandbox execd digest/,
    );
    await assert.rejects(
      () => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: sourceOs, opensandboxExecdImage: targetExecd, opensandboxEgressImage: "mirror.example/deepsonar-egress:latest" }),
      /candidate opensandbox egress digest/,
    );
    await assert.rejects(
      () => f.runner.prepareWorker({
        ...workerRequest, opensandboxImage: sourceOs, opensandboxExecdImage: targetExecd, opensandboxEgressImage: targetEgress,
        expectedSourceOpensandboxExecdImage: oldSchedulerDefaultExecd,
      }),
      /actual execd digest disagrees with expected pre-upgrade source/,
    );
    await assert.rejects(
      () => f.runner.prepareWorker({
        ...workerRequest, opensandboxImage: sourceOs, opensandboxExecdImage: targetExecd, opensandboxEgressImage: targetEgress,
        expectedSourceOpensandboxEgressImage: oldSchedulerDefaultEgress,
      }),
      /actual egress digest disagrees with expected pre-upgrade source/,
    );
    assert.equal(f.calls.some(args => args.includes("stop")), false);

    // 4. Forward prepare binds to worker actual execd & egress sources, pre-pulls both target digests, preserves custom disable_ipv6=false, and persists exact source backup.
    const result = await f.runner.prepareWorker({
      ...workerRequest,
      opensandboxImage: sourceOs,
      opensandboxExecdImage: targetExecd,
      opensandboxEgressImage: targetEgress,
      expectedSourceOpensandboxExecdImage: workerActualSourceExecd,
      expectedSourceOpensandboxEgressImage: workerActualSourceEgress,
      expectedSourceOpensandboxConfigSha256: inspected.opensandbox_config_sha256,
    });
    assert.equal(result.opensandbox_execd_image, targetExecd);
    assert.equal(result.opensandbox_egress_image, targetEgress);
    assert.equal(result.previous_opensandbox_execd_image, workerActualSourceExecd);
    assert.equal(result.previous_opensandbox_egress_image, workerActualSourceEgress);
    assert.equal(result.opensandbox_config_source_sha256, inspected.opensandbox_config_sha256);
    assert.ok(f.calls.some(args => args[0] === "pull" && args[1] === targetExecd));
    assert.ok(f.calls.some(args => args[0] === "pull" && args[1] === targetEgress));
    const genConfigPath = join(f.directory, ".upgrade", generation, "opensandbox-config.toml");
    assert.equal((await stat(genConfigPath)).mode & 0o777, 0o600);
    const writtenConfig = await readFile(genConfigPath, "utf8");
    assert.ok(writtenConfig.includes(`execd_image = "${targetExecd}"`));
    assert.ok(writtenConfig.includes(`image = "${targetEgress}"`));
    assert.ok(writtenConfig.includes("disable_ipv6 = false"));
    assert.equal(result.opensandbox_config_sha256, createHash("sha256").update(writtenConfig).digest("hex"));
    assert.deepEqual(await f.runner.inspect({ id: "fixture", generation }), result);
    // Idempotent retry of same generation stays stable after container switched to generation overlay.
    assert.deepEqual(await f.runner.prepareWorker({
      ...workerRequest,
      opensandboxImage: sourceOs,
      opensandboxExecdImage: targetExecd,
      opensandboxEgressImage: targetEgress,
      expectedSourceOpensandboxExecdImage: workerActualSourceExecd,
      expectedSourceOpensandboxEgressImage: workerActualSourceEgress,
      expectedSourceOpensandboxConfigSha256: inspected.opensandbox_config_sha256,
    }), result);

    // Tampered generation config must fail inspect.
    await writeFile(genConfigPath, `[runtime]\nexecd_image = "${workerActualSourceExecd}"\n[egress]\nimage = "${workerActualSourceEgress}"\n`);
    await assert.rejects(() => f.runner.inspect({ id: "fixture", generation }), /opensandbox config bytes or readonly mount mismatch/);
    await writeFile(genConfigPath, writtenConfig);

    // 5. Rollback attempting to switch worker onto old scheduler default execd or egress MUST fail closed before compose up.
    const upsBeforeBadRb = f.calls.filter(args => args.includes("up")).length;
    await assert.rejects(() => f.runner.prepareWorker({
      ...workerRequest,
      generation: rollbackGen,
      version: "0.5.6",
      opensandboxImage: sourceOs,
      opensandboxExecdImage: oldSchedulerDefaultExecd,
      opensandboxEgressImage: workerActualSourceEgress,
      restoreOpensandboxConfigFromGeneration: generation,
    }), /execd rollback digest disagrees with node actual pre-upgrade source/);
    await assert.rejects(() => f.runner.prepareWorker({
      ...workerRequest,
      generation: rollbackGen,
      version: "0.5.6",
      opensandboxImage: sourceOs,
      opensandboxExecdImage: workerActualSourceExecd,
      opensandboxEgressImage: oldSchedulerDefaultEgress,
      restoreOpensandboxConfigFromGeneration: generation,
    }), /egress rollback digest disagrees with node actual pre-upgrade source/);
    assert.equal(f.calls.filter(args => args.includes("up")).length, upsBeforeBadRb);

    // 6. Rollback bound to worker actual execd & egress restores EXACT original worker config bytes byte-for-byte.
    const rb = await f.runner.prepareWorker({
      ...workerRequest,
      generation: rollbackGen,
      version: "0.5.6",
      opensandboxImage: sourceOs,
      opensandboxExecdImage: workerActualSourceExecd,
      opensandboxEgressImage: workerActualSourceEgress,
      restoreOpensandboxConfigFromGeneration: generation,
    });
    assert.equal(rb.opensandbox_execd_image, workerActualSourceExecd);
    assert.equal(rb.opensandbox_egress_image, workerActualSourceEgress);
    const rbConfig = await readFile(join(f.directory, ".upgrade", rollbackGen, "opensandbox-config.toml"));
    assert.deepEqual(rbConfig, Buffer.from(workerOriginalConfig, "utf8"));
  } finally { await f.cleanup(); }
});

test('worker inspectSource rejects unsupported custom execd or egress mirror before any container stop', async () => {
  const sourceOs = `docker.io/opensandbox/server@sha256:${"1".repeat(64)}`;
  const validExecd = `docker.io/opensandbox/execd@sha256:${"7".repeat(64)}`;
  const validEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${"3".repeat(64)}`;
  const f = await fixture("worker", {
    initialOpenSandboxImage: sourceOs,
    opensandboxMounts: [{ Type: "volume", Name: "worker_opensandbox-data", Destination: "/var/lib/opensandbox" }],
    opensandboxConfigPath: "config.toml",
  });
  try {
    await writeFile(join(f.directory, "config.toml"), `[runtime]\nexecd_image = "mirror.corp/opensandbox/execd@sha256:${"9".repeat(64)}"\n[egress]\nimage = "${validEgress}"\n`);
    await assert.rejects(() => f.runner.inspectSource({ id: "fixture", generation }), /\[runtime\]\.execd_image is unsupported/);
    await writeFile(join(f.directory, "config.toml"), `[runtime]\nexecd_image = "${validExecd}"\n[egress]\nimage = "mirror.corp/deepsonar-egress@sha256:${"9".repeat(64)}"\n`);
    await assert.rejects(() => f.runner.inspectSource({ id: "fixture", generation }), /\[egress\]\.image is unsupported/);
    assert.equal(f.calls.some(args => args.includes("stop")), false);
  } finally { await f.cleanup(); }
});

test('maintenanceHostAdapter binds remote worker rollback to node actual official execd and egress digests rather than old scheduler defaults, and blocks unsupported worker before stop', t => maintenanceWorkerRollback(t, "success"));
for (const scenario of ["execd", "egress", "missing-config", "missing-volume", "changed-config", "retry", "retry-changed"]) {
  test(`#1695 fenced Worker upgrade and rollback: ${scenario}`, t => maintenanceWorkerRollback(t, scenario));
}

async function maintenanceWorkerRollback(t, scenario) {
  const TARGET_OS = `docker.io/opensandbox/server@sha256:${"2".repeat(64)}`;
  const OLD_SCHED_EXECD = `docker.io/opensandbox/execd@sha256:${"6".repeat(64)}`;
  const TARGET_EXECD = `docker.io/opensandbox/execd@sha256:${"7".repeat(64)}`;
  const WORKER_ACTUAL_EXECD = `docker.io/opensandbox/execd@sha256:${"8".repeat(64)}`;
  const OLD_SCHED_EGRESS = `ghcr.io/summersec/deepsonar-egress@sha256:${"3".repeat(64)}`;
  const TARGET_EGRESS = `ghcr.io/summersec/deepsonar-egress@sha256:${"4".repeat(64)}`;
  const WORKER_ACTUAL_EGRESS = `ghcr.io/summersec/deepsonar-egress@sha256:${"5".repeat(64)}`;
  const SRC_SCHED = `ghcr.io/summersec/deepsonar-scheduler@sha256:${"a".repeat(64)}`;
  const TGT_SCHED = `ghcr.io/summersec/deepsonar-scheduler@sha256:${"b".repeat(64)}`;
  const SRC_WEB = `ghcr.io/summersec/deepsonar-web@sha256:${"c".repeat(64)}`;
  const TGT_WEB = `ghcr.io/summersec/deepsonar-web@sha256:${"d".repeat(64)}`;
  const SRC_ADM = `ghcr.io/summersec/deepsonar-image-admission@sha256:${"e".repeat(64)}`;
  const TGT_ADM = `ghcr.io/summersec/deepsonar-image-admission@sha256:${"f".repeat(64)}`;
  const GEN = "11111111-1111-4111-8111-111111111111";
  const makeToml = (egressImg, execdImg = OLD_SCHED_EXECD, disableIpv6 = true) => `[server]\nport = 8080\n\n[runtime]\ntype = "docker"\nexecd_image = "${execdImg}"\n\n[egress]\nimage = "${egressImg}"\ndisable_ipv6 = ${disableIpv6 ? "true" : "false"}\n`;
  const liveJson = text => {
    const buf = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
    return Buffer.from(JSON.stringify({ sha256: createHash("sha256").update(buf).digest("hex"), bytes_base64: buf.toString("base64") }));
  };

  const directory = await mkdtemp(join(tmpdir(), "maint-worker-egress-"));
  const workerDir = await mkdtemp(join(tmpdir(), "maint-worker-node-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(workerDir, { recursive: true, force: true }));
  const envPath = join(directory, ".env");
  const hostConfigPath = join(directory, "config.toml");
  const hostConfig = makeToml(OLD_SCHED_EGRESS, OLD_SCHED_EXECD, true);
  await writeFile(hostConfigPath, hostConfig);
  const workerConfigPath = join(workerDir, "config.toml");
  const workerOrigConfig = makeToml(WORKER_ACTUAL_EGRESS, WORKER_ACTUAL_EXECD, false);
  await writeFile(workerConfigPath, workerOrigConfig);
  await writeFile(join(workerDir, "compose.yml"), "services: {}\n");
  const sourceValues = { DEEPSONAR_VERSION: "0.8.9", DEEPSONAR_SCHEDULER_IMAGE: SRC_SCHED, DEEPSONAR_WEB_IMAGE: SRC_WEB, DEEPSONAR_IMAGE_ADMISSION_IMAGE: SRC_ADM };
  const targetValues = { DEEPSONAR_VERSION: "0.8.10", DEEPSONAR_SCHEDULER_IMAGE: TGT_SCHED, DEEPSONAR_WEB_IMAGE: TGT_WEB, DEEPSONAR_IMAGE_ADMISSION_IMAGE: TGT_ADM };
  await writeFile(envPath, [...Object.entries(sourceValues).map(([k, v]) => `${k}=${v}`), `${OPENSANDBOX_ENV_KEY}=${TARGET_OS}`, "DEEPSONAR_DATABASE_USER=deepsonar", "DEEPSONAR_DATABASE_PASSWORD=source_pw", "DEEPSONAR_DATABASE_NAME=deepsonar"].join("\n") + "\n");

  const workerNode = { id: "worker-1", kind: "worker", ssh_host: "ops@worker.example", directory: workerDir, project: "worker-proj", compose_files: ["compose.yml"] };
  const nodesPath = join(directory, "nodes.json");
  await writeFile(nodesPath, JSON.stringify({ nodes: [workerNode] }));

  let failedPull = { execd: TARGET_EXECD, egress: TARGET_EGRESS, retry: TARGET_EGRESS, "retry-changed": TARGET_EGRESS }[scenario];
  const missingReceipt = { "missing-config": "opensandbox-config-backup.json", "missing-volume": "opensandbox-backup.json" }[scenario];
  const workerSourceOS = ["execd", "missing-volume", "retry", "retry-changed"].includes(scenario)
    ? `docker.io/opensandbox/server@sha256:${"1".repeat(64)}` : TARGET_OS;
  const volume = scenario === "success" ? null : await sqliteWorkerVolume(t);
  const workerCached = new Set([WORKER_ACTUAL_EXECD, WORKER_ACTUAL_EGRESS]);
  let restored = false;
  const workerCalls = [];
  let workerRows = [{
    Id: "2".repeat(64),
    Config: { Labels: { "com.docker.compose.project": workerNode.project, "com.docker.compose.project.working_dir": workerDir, "com.docker.compose.service": "opensandbox" }, Env: [], Image: workerSourceOS },
    State: { Running: true },
    Mounts: [{ Type: "volume", Name: "w_os_data", Destination: "/var/lib/opensandbox" }, { Type: "bind", Source: workerConfigPath, Destination: "/etc/opensandbox/config.toml", RW: false }],
  }];
  const inspectedTargets = [];
  let preflightUnavailable = true;
  const nodeTransport = async ({ envelope }) => {
    if (envelope.request.action === "inspect-source" && envelope.request.opensandboxImage) {
      if (preflightUnavailable) throw new Error("read-only capture failed");
      inspectedTargets.push(envelope.request.opensandboxImage);
    }
    const mod = await import(`data:text/javascript;base64,${Buffer.from(envelope.module).toString("base64")}`);
    return mod.execute(envelope.request, {
      run: async args => {
        workerCalls.push(args);
        if (args[0] === "image" && args[1] === "inspect") { if (!workerCached.has(args[2])) throw new Error("miss"); return ""; }
        if (args[0] === "pull") {
          if (args[1] === failedPull) throw new Error("remote target pull failed");
          workerCached.add(args[1]);
          return "";
        }
        if (args[0] === "inspect") return JSON.stringify(workerRows);
        if (args[0] === "exec" && args.includes("/app/.venv/bin/python3")) {
          const m = workerRows.find(r => r.Config.Labels["com.docker.compose.service"] === "opensandbox")?.Mounts.find(x => x.Destination === "/etc/opensandbox/config.toml");
          return liveJson(await readFile(m.Source)).toString();
        }
        if (args.includes("config") && args.includes("--format")) {
          return JSON.stringify({ name: workerNode.project, services: {
            "worker-agent": { image: "node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e", environment: { DEEPSONAR_WORKER_NODE_ID: "worker-1" } },
            opensandbox: { image: TARGET_OS, volumes: [{ type: "volume", target: "/var/lib/opensandbox" }, { type: "bind", source: workerConfigPath, target: "/etc/opensandbox/config.toml", read_only: true }] },
          } });
        }
        if (args.includes("ps")) return workerRows.map(r => r.Id).join("\n");
        if (args.includes("stop")) { for (const r of workerRows) r.State.Running = false; return ""; }
        if (args.includes("up")) {
          const ov = JSON.parse(await readFile(args[args.lastIndexOf("--file") + 1], "utf8"));
          workerRows = ["worker-agent", "opensandbox"].map((svc, idx) => {
            const entry = ov.services[svc] ?? {};
            const ovMounts = (entry.volumes ?? []).map(v => ({ Type: "bind", Source: v.source, Destination: v.target, RW: !v.read_only }));
            return {
              Id: String(idx + 1).repeat(64),
              Config: { Labels: { "com.docker.compose.project": workerNode.project, "com.docker.compose.project.working_dir": workerDir, "com.docker.compose.service": svc }, Env: Object.entries(entry.environment ?? {}).map(([k, v]) => `${k}=${v.replaceAll("$$", "$")}`), Image: entry.image ?? TARGET_OS },
              State: { Running: true },
              Mounts: svc === "opensandbox" ? [{ Type: "volume", Name: "w_os_data", Destination: "/var/lib/opensandbox" }, ...ovMounts] : ovMounts,
            };
          });
          return "";
        }
        if (args.includes("config")) return "";
        throw new Error(`unexpected worker docker: ${args.join(" ")}`);
      },
      runBinary(args, input) {
        assert.ok(volume);
        const output = volume.onBinaryRun(args, input);
        if (args.includes("--entrypoint=/app/.venv/bin/python3")) restored = true;
        return output;
      },
    });
  };

  const roles = new Map([["deepsonar", { oid: 10, name: "deepsonar", login: true, inherit: true, superuser: true, createdb: true, createrole: true, replication: false, bypassrls: false, marker: null }]]);
  const handleFenceSql = (conn, sql) => {
    if (conn?.username && (!roles.has(conn.username) || !roles.get(conn.username).login)) throw new Error("refused");
    if (sql.includes("json_agg(json_build_object('oid',oid")) return Buffer.from(JSON.stringify([{ value: [...roles.values()] }]));
    if (sql.includes("json_build_object('id',system_identifier::text)")) return Buffer.from(JSON.stringify([{ value: { id: "741234567890" } }]));
    if (sql.includes("json_build_object('runtimeRoleOid'")) return Buffer.from(JSON.stringify([{ value: { runtimeRoleOid: 10, clusterSystemIdentifier: "741234567890" } }]));
    if (sql.includes("FROM pg_subscription") || sql.includes("FROM pg_stat_activity") || sql.includes("FROM pg_prepared_xacts") || sql.includes("FROM pg_auth_members")) return Buffer.from(JSON.stringify([{ value: 0 }]));
    if (sql.includes("has_schema_privilege")) return Buffer.from(JSON.stringify([{ value: false }]));
    const ca = sql.match(/CREATE ROLE "([^"]+)" LOGIN SUPERUSER.*COMMENT ON ROLE "[^"]+" IS E'([^']+)'/s);
    if (ca) { roles.set(ca[1], { oid: 20, name: ca[1], login: true, inherit: false, superuser: true, createdb: false, createrole: false, replication: false, bypassrls: false, marker: ca[2] }); return Buffer.from(JSON.stringify([{ value: true }])); }
    const cr = sql.match(/CREATE ROLE "([^"]+)" NOLOGIN NOINHERIT.*COMMENT ON ROLE "[^"]+" IS E'([^']+)'/s);
    if (cr) { roles.set(cr[1], { oid: 30 + roles.size, name: cr[1], login: false, inherit: false, superuser: false, createdb: false, createrole: false, replication: false, bypassrls: false, marker: cr[2] }); return Buffer.from(JSON.stringify([{ value: true }])); }
    const gl = sql.match(/ALTER ROLE "([^"]+)" LOGIN;/); if (gl && roles.has(gl[1])) { roles.get(gl[1]).login = true; return Buffer.from(JSON.stringify([{ value: true }])); }
    const rv = sql.match(/ALTER ROLE "([^"]+)" NOLOGIN; COMMENT ON ROLE "[^"]+" IS E'([^']+)'/); if (rv && roles.has(rv[1])) { roles.get(rv[1]).login = false; roles.get(rv[1]).marker = rv[2]; return Buffer.from(JSON.stringify([{ value: true }])); }
    const af = sql.match(/ALTER ROLE "([^"]+)" NOLOGIN/); if (af && roles.has(af[1])) { Object.assign(roles.get(af[1]), { login: false, createdb: false, createrole: false, replication: false, bypassrls: false }); return Buffer.from(JSON.stringify([{ value: true }])); }
    if (sql.includes("pg_terminate_backend") || sql.includes("REVOKE") || sql.includes("GRANT")) return Buffer.from(JSON.stringify([{ value: true }]));
    return null;
  };

  const osState = { image: TARGET_OS, running: true, liveConfigText: hostConfig };
  const hostCached = new Set();
  let envTextCache = await readFile(envPath, "utf8");
  let claimsPaused = false, claimsReason = null, rollbackGeneration = null, rollbackRole = null, sourceActivationComment = null, phase = "preparing";
  const OS_ID = "9".repeat(64), PG_ID = "8".repeat(64), SC_ID = "7".repeat(64), WB_ID = "6".repeat(64), AD_ID = "5".repeat(64);
  const run = (args, input, _env = {}, allowed = [0]) => {
    if (args[0] === "compose") {
      const subIdx = args.findIndex(tok => ["config", "ps", "stop", "up", "exec"].includes(tok));
      const sub = args[subIdx], rest = args.slice(subIdx + 1);
      if (sub === "config") {
        const cur = readFileSync(envPath, "utf8");
        const u = cur.match(/^DEEPSONAR_DATABASE_USER=(.*)$/m)?.[1] || "deepsonar", p = cur.match(/^DEEPSONAR_DATABASE_PASSWORD=(.*)$/m)?.[1] || "source_pw", d = cur.match(/^DEEPSONAR_DATABASE_NAME=(.*)$/m)?.[1] || "deepsonar";
        return Buffer.from(JSON.stringify({ services: { postgres: {}, scheduler: { environment: { DATABASE_URL: `postgres://${u}:${p}@postgres:5432/${d}`, AGENT_MODE: "real", SANDBOX_PROVIDER: "opensandbox" } }, opensandbox: { image: TARGET_OS } } }));
      }
      if (sub === "ps") return Buffer.from({ postgres: PG_ID, opensandbox: OS_ID, scheduler: SC_ID, web: WB_ID, "image-admission": AD_ID }[rest.at(-1)]);
      if (sub === "stop") { if (rest.includes("opensandbox")) osState.running = false; return Buffer.from(""); }
      if (sub === "up") { if (rest.includes("opensandbox")) { osState.liveConfigText = readFileSync(hostConfigPath, "utf8"); osState.running = !rest.includes("--no-start"); } envTextCache = readFileSync(envPath, "utf8"); return Buffer.from(""); }
      if (sub === "exec") {
        if (rest.includes("opensandbox") && rest.includes("/etc/opensandbox/management-health.py")) return Buffer.from("");
        if (rest.includes("opensandbox") && rest.includes(EGRESS_CONFIG_CHECK_PY)) return liveJson(osState.liveConfigText);
        if (rest.includes("opensandbox")) return Buffer.from(JSON.stringify({ ok: true, active: 0 }));
        if (rest.includes("scheduler")) { const cur = readFileSync(envPath, "utf8"); return Buffer.from(JSON.stringify({ ok: true, ready: !claimsPaused, maintenance: claimsPaused, maintenance_ready: claimsPaused, upgrade_generation: cur.match(/^DEEPSONAR_UPGRADE_GENERATION=(.*)$/m)?.[1], version: cur.match(/^DEEPSONAR_VERSION=(.*)$/m)?.[1] })); }
        if (rest.includes("web")) return Buffer.from("");
      }
    }
    if (args[0] === "image" && args[1] === "inspect") return allowed.length > 1 ? { stdout: Buffer.from(""), status: hostCached.has(args[2]) ? 0 : 1 } : Buffer.from("");
    if (args[0] === "pull") { hostCached.add(args[1]); return Buffer.from(""); }
    if (args[0] === "inspect") {
      const id = args.at(-1);
      if (args.includes("{{.HostConfig.NetworkMode}}")) return Buffer.from("bridge");
      if (args.includes("{{.Config.Image}}")) return Buffer.from({ [SC_ID]: envTextCache.includes(TGT_SCHED) ? TGT_SCHED : SRC_SCHED, [WB_ID]: envTextCache.includes(TGT_WEB) ? TGT_WEB : SRC_WEB, [AD_ID]: envTextCache.includes(TGT_ADM) ? TGT_ADM : SRC_ADM }[id]);
      if (args.includes("{{json .Config.Env}}")) { const cur = readFileSync(envPath, "utf8"); return Buffer.from(JSON.stringify([`DATABASE_URL=postgres://${cur.match(/^DEEPSONAR_DATABASE_USER=(.*)$/m)?.[1]}:${cur.match(/^DEEPSONAR_DATABASE_PASSWORD=(.*)$/m)?.[1]}@postgres:5432/${cur.match(/^DEEPSONAR_DATABASE_NAME=(.*)$/m)?.[1]}`, `DEEPSONAR_UPGRADE_GENERATION=${cur.match(/^DEEPSONAR_UPGRADE_GENERATION=(.*)$/m)?.[1]}`])); }
      if (id === OS_ID) return Buffer.from(JSON.stringify([{ Id: OS_ID, Config: { Image: osState.image }, State: { Running: osState.running, Restarting: false }, Mounts: [{ Type: "volume", Name: "deepsonar_opensandbox-data", Destination: "/var/lib/opensandbox" }, { Type: "bind", Source: hostConfigPath, Destination: "/etc/opensandbox/config.toml" }] }]));
    }
    if (args[0] === "exec" && args.includes("pg_dump")) return Buffer.from("PGDMP-fixture");
    if (args[0] === "exec" && args.includes("pg_restore")) return Buffer.from("TABLE DATA public global_settings\nTABLE DATA public schema_meta\n");
    if (args[0] === "run") {
      if (args.includes("/app/apps/scheduler/dist/platform-upgrade-schema-cli.js")) { const r = { schema: "deepsonar.schema-upgrade-result/v1", ok: true, plan: { plan_hash: "3".repeat(64), source_schema_version: 85, target_schema_version: 85, target_sql_sha256: "4".repeat(64), risks: [], blocking_errors: [] } }; return allowed.length > 1 ? { stdout: Buffer.from(JSON.stringify(r)), status: 0 } : Buffer.from(JSON.stringify(r)); }
      if (args.includes("/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js")) { const r = { schema: PREFLIGHT_RESULT_SCHEMA, ok: true, blocking_errors: [], coverage: [], not_checked: [] }; return allowed.length > 1 ? { stdout: Buffer.from(JSON.stringify(r)), status: 0 } : Buffer.from(JSON.stringify(r)); }
      if (args.includes("-e") && String(args.at(-1)).includes("opensandbox-version.js")) return Buffer.from(JSON.stringify({ serverImage: TARGET_OS, execdImage: args.includes(SRC_SCHED) ? OLD_SCHED_EXECD : TARGET_EXECD, egressImage: args.includes(SRC_SCHED) ? OLD_SCHED_EGRESS : TARGET_EGRESS }));
      if (args.includes("-e") && String(args.at(-1)).includes("worker-register.mjs")) return Buffer.from(JSON.stringify({ script: "// worker\n", contract: "// contract\n" }));
      if (args.includes("-e") && String(args.at(-1)).includes("schema.sql")) return Buffer.from("4".repeat(64));
      if (input) {
        const { connection, sql } = JSON.parse(input);
        const fr = handleFenceSql(connection, sql); if (fr) return fr;
        if (sql.includes("'claims_paused'")) return Buffer.from(JSON.stringify([{ value: { claims_paused: claimsPaused, reason: claimsReason, drained: true, in_flight: { total: 0 }, effect_pending_attempts: 0, unknown_effect_attempts: 0 } }]));
        if (sql.includes("FROM runtime_image_scans")) return Buffer.from(JSON.stringify([{ value: JSON.stringify({ active: 0, stale: 0 }) }]));
        if (sql.includes("FROM worker_nodes WHERE kind='remote'") && sql.includes("json_agg")) return Buffer.from(JSON.stringify([{ value: ["worker-1"] }]));
        if (sql.includes("SELECT id,platform_version,deployment_generation")) return Buffer.from(JSON.stringify([{ id: "worker-1", platform_version: "0.8.9", deployment_generation: rollbackGeneration, status: "online", protocol_version: 1, fresh: true }]));
        if (sql.includes("pg_control_system")) return Buffer.from(JSON.stringify([{ value: "741234567890" }]));
        if (sql.includes("shobj_description")) return Buffer.from(JSON.stringify([{ value: sourceActivationComment }]));
        if (sql.includes("COMMENT ON DATABASE")) { sourceActivationComment = sql.match(/COMMENT ON DATABASE "[^"]+" IS '(.+)'; COMMIT;/s)[1].replaceAll("''", "'"); claimsPaused = false; claimsReason = null; phase = "active"; return Buffer.from("[]"); }
        if (sql.includes("AS old_role_login")) return Buffer.from(JSON.stringify([{ schema_version: 85, claims_paused: claimsPaused, old_role_login: false, runtime_login: true, runtime_superuser: false, phase, generation: rollbackGeneration, runtime_role: rollbackRole, target_version: "0.8.9" }]));
        if (sql.includes("SELECT rolcanlogin")) return Buffer.from(JSON.stringify([{ value: false }]));
        if (sql.includes("EXISTS(SELECT 1 FROM pg_database") || sql.includes("EXISTS(SELECT 1 FROM pg_roles")) return Buffer.from(JSON.stringify([{ value: false }]));
        if (sql.includes("to_regclass('public.platform_upgrade_state')")) return Buffer.from(JSON.stringify([{ value: true }]));
        if (sql.includes("claims_paused AND claims_pause_reason='platform_upgrade'")) return Buffer.from(JSON.stringify([{ value: claimsPaused && claimsReason === "platform_upgrade" }]));
        if (sql.includes("UPDATE platform_upgrade_state SET phase=")) { phase = "preparing"; const gm = sql.match(/generation='([^']+)'/); if (gm && gm[1] !== GEN) rollbackGeneration = gm[1]; return Buffer.from("[]"); }
        return Buffer.from(JSON.stringify([{ value: true }]));
      }
    }
    throw new Error(`unhandled docker: ${args.join(" ")}`);
  };

  const io = maintenanceHostAdapter({ directory, nodes: nodesPath, nodeTransport, run, readyTimeoutMs: 5000, readyIntervalMs: 10 });
  const target = { version: "0.8.10", schema_version: 85, values: targetValues };

  await writeFile(workerConfigPath, makeToml(WORKER_ACTUAL_EGRESS, `mirror.corp/opensandbox/execd@sha256:${"9".repeat(64)}`));
  const badExecdPlan = await io.plan(target);
  assert.ok(badExecdPlan.blocking_errors.some(e => e.code === "WORKER_OPENSANDBOX_SOURCE_UNSUPPORTED"));
  await writeFile(workerConfigPath, makeToml(`mirror.corp/deepsonar-egress@sha256:${"9".repeat(64)}`, WORKER_ACTUAL_EXECD));
  const badPlan = await io.plan(target);
  assert.ok(badPlan.blocking_errors.some(e => e.code === "WORKER_OPENSANDBOX_SOURCE_UNSUPPORTED"));
  assert.equal(workerCalls.some(args => args.includes("stop")), false);
  await writeFile(workerConfigPath, workerOrigConfig);

  const plan = await io.plan(target);
  assert.deepEqual(plan.blocking_errors, []);
  const state = { schema: "deepsonar.maintenance-upgrade/v1", generation: GEN, binding: { fixture: true }, target, plan, status: "preparing", intent: null, receipts: {} };
  await assert.rejects(io.prepareIdentity(state), /preflight failed before drain/);
  assert.equal(claimsPaused, false);
  assert.ok(workerRows.every(row => row.State.Running));
  assert.equal(workerCalls.some(args => args.includes("stop")), false);
  await assert.rejects(stat(join(directory, ".upgrade", `identity-${GEN}.json`)), { code: "ENOENT" });
  preflightUnavailable = false;
  if (failedPull) {
    // #1977: remote worker image pull failures must block in prepareIdentity BEFORE pause/fence!
    await assert.rejects(io.prepareIdentity(state), /remote target pull failed/);
    assert.equal(claimsPaused, false);
    assert.ok(workerRows.every(row => row.State.Running));
    assert.equal(workerCalls.some(args => args.includes("stop")), false);
    // Now allow pre-stop prepareIdentity to succeed, then simulate cache eviction before startPreparing to keep #1695 mid-prepare rollback coverage.
    const deferredFailedPull = failedPull;
    failedPull = null;
    await io.prepareIdentity(state);
    workerCached.delete(deferredFailedPull);
    failedPull = deferredFailedPull;
  } else {
    await io.prepareIdentity(state);
  }
  assert.deepEqual(inspectedTargets, [TARGET_OS]);
  assert.ok(workerCalls.some(args => args[0] === "pull" && args[1] === TARGET_OS), "prepareIdentity must pre-pull opensandbox/server on worker before fence");
  assert.ok(workerCalls.some(args => args[0] === "pull" && args[1] === TARGET_EXECD), "prepareIdentity must pre-pull opensandbox/execd on worker before fence");
  assert.ok(workerCalls.some(args => args[0] === "pull" && args[1] === TARGET_EGRESS), "prepareIdentity must pre-pull opensandbox/egress on worker before fence");
  const saved = JSON.parse(await readFile(join(directory, ".upgrade", `identity-${GEN}.json`), "utf8"));
  rollbackRole = saved.rollbackRuntime.role;
  assert.equal(saved.opensandbox.workerSourceExecdImages["worker-1"], WORKER_ACTUAL_EXECD);
  assert.equal(saved.opensandbox.workerSourceEgressImages["worker-1"], WORKER_ACTUAL_EGRESS);

  claimsPaused = true; claimsReason = "platform_upgrade";
  await io.fence(state);
  state.receipts.backup = await io.backup(state);
  await io.configurePreparing(state);
  state.receipts.configurePreparing = { configured: true };
  state.intent = "startPreparing";
  const workerGeneration = join(workerDir, ".upgrade", GEN);
  async function replaceBackup() {
    // A locally consistent replacement still disagrees with the pre-fence host snapshot.
    const changed = workerOrigConfig + "# changed after preparation\n";
    const path = join(workerGeneration, "opensandbox-config-backup.json");
    const meta = JSON.parse(await readFile(path, "utf8"));
    await writeFile(join(workerGeneration, "opensandbox-config-source.toml"), changed);
    await writeFile(path, JSON.stringify({ ...meta, source_config_sha256: createHash("sha256").update(changed).digest("hex") }));
  }
  if (failedPull) {
    await assert.rejects(io.startPreparing(state), /remote target pull failed/);
    assert.ok(workerCalls.some(args => args[0] === "pull" && args[1] === failedPull));
    assert.equal(workerCalls.some(args => args.includes("up")), false);
    assert.equal(workerRows.every(row => !row.State.Running), true);
    assert.equal(claimsPaused, true);
    assert.deepEqual(await readFile(volume.db), volume.original);
    assert.deepEqual(await readFile(join(workerGeneration, "opensandbox-config-source.toml")), Buffer.from(workerOrigConfig));
    const receipt = JSON.parse(await readFile(join(workerGeneration, "opensandbox-backup.json"), "utf8"));
    assert.equal(receipt.kind, workerSourceOS === TARGET_OS ? "unchanged" : "backup");
    await assert.rejects(stat(join(workerGeneration, "node.json")), { code: "ENOENT" });
    if (scenario === "retry-changed") {
      await replaceBackup();
      failedPull = null;
      const pulls = workerCalls.filter(args => args[0] === "pull").length;
      await assert.rejects(io.startPreparing(state), /config bytes disagree with expected pre-upgrade source/);
      assert.equal(workerCalls.filter(args => args[0] === "pull").length, pulls);
      assert.equal(workerCalls.some(args => args.includes("up")), false);
      assert.ok(workerRows.every(row => !row.State.Running));
      assert.equal(claimsPaused, true);
      assert.deepEqual(await readFile(volume.db), volume.original);
      return;
    }
    if (scenario === "retry") failedPull = null;
  }
  if (!failedPull) {
    await io.startPreparing(state);
    state.receipts.startPreparing = { started: true };
    state.intent = null;
    const preparedWorkerConfig = await readFile(join(workerGeneration, "opensandbox-config.toml"), "utf8");
    assert.ok(preparedWorkerConfig.includes(TARGET_EXECD));
    assert.ok(preparedWorkerConfig.includes(TARGET_EGRESS));
    if (scenario === "changed-config") await replaceBackup();
    if (missingReceipt) {
      await rm(join(workerGeneration, missingReceipt));
      await assert.rejects(io.startPreparing(state), /backup receipt missing after preparation/);
    }
  }

  await io.rollbackPreparing(state);
  state.status = "rolled_back";
  if (missingReceipt || scenario === "changed-config") {
    const starts = workerCalls.filter(args => args.includes("up")).length;
    await assert.rejects(io.resumeRollback(state), missingReceipt ? /backup receipt missing/ : /config rollback backup integrity mismatch/);
    assert.equal(workerCalls.filter(args => args.includes("up")).length, starts);
    assert.ok(workerRows.every(row => !row.State.Running));
    assert.equal(claimsPaused, true);
    return;
  }
  const resumed = await io.resumeRollback(state);
  assert.equal(resumed.status, "rollback_resumed");
  const rolledBackWorkerConfig = await readFile(join(workerDir, ".upgrade", rollbackGeneration, "opensandbox-config.toml"));
  assert.deepEqual(rolledBackWorkerConfig, Buffer.from(workerOrigConfig, "utf8"));
  assert.equal(restored, workerSourceOS !== TARGET_OS);
  assert.equal(claimsPaused, false);
  assert.equal(claimsReason, null);
  assert.equal(workerRows.every(row => row.State.Running), true);
  assert.equal(workerRows.find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox").Config.Image, workerSourceOS);
  if (volume) assert.deepEqual(await readFile(volume.db), volume.original);
}

test("#1977 prepullWorkerImages pulls server, execd, and egress before stopping containers", async () => {
  const f = await fixture("worker");
  try {
    const serverRef = `docker.io/opensandbox/server@sha256:${"a".repeat(64)}`;
    const execdRef = `docker.io/opensandbox/execd@sha256:${"b".repeat(64)}`;
    const egressRef = `ghcr.io/summersec/deepsonar-egress@sha256:${"c".repeat(64)}`;
    const res = await f.runner.prepullWorkerImages({
      id: "fixture",
      generation,
      opensandboxImage: serverRef,
      opensandboxExecdImage: execdRef,
      opensandboxEgressImage: egressRef,
    });
    assert.deepEqual(res.images, [serverRef, execdRef, egressRef]);
    assert.equal(f.calls.some(args => args.includes("stop")), false);
  } finally {
    await f.cleanup();
  }
});

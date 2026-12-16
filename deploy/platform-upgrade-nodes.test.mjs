import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagedNodeRunner, validateNodeInventory, NODE_ACTOR_BOOTSTRAP } from "./platform-upgrade-nodes.mjs";

const generation = "12345678-1234-1234-1234-123456789abc";
const digest = `sha256:${"a".repeat(64)}`;
const token = "fixture-generation-token-not-production";
const images = Object.fromEntries(["scheduler", "web", "image-admission"].map(key => [key, `ghcr.io/summersec/deepsonar-${key}@${digest}`]));
async function fixture(kind = "worker", { withPreflight = false, initialOpenSandboxImage = null, opensandboxMounts = [], opensandboxConfigPath = null, onBinaryRun } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "managed-node-"));
  await writeFile(join(directory, "compose.yml"), "services: {}\n");
  const node = { id: "fixture", kind, ssh_host: "fixture@managed.example", directory, project: `managed-fixture-${directory.split("/").at(-1).toLowerCase()}`, compose_files: ["compose.yml"] };
  const services = kind === "worker" ? ["worker-agent", "opensandbox"] : ["scheduler", "web", "image-admission"];
  const calls = [];
  const binaryCalls = [];
  const cachedImages = new Set();
  let rows = initialOpenSandboxImage ? [{
    Id: "2".repeat(64),
    Config: {
      Labels: { "com.docker.compose.project": node.project, "com.docker.compose.project.working_dir": directory, "com.docker.compose.service": "opensandbox" },
      Env: [],
      Image: initialOpenSandboxImage,
    },
    State: { Running: true },
    Mounts: opensandboxMounts,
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
    if (args[0] === "exec") return JSON.stringify({ version: "0.5.7", schema_version: 60, generation, runtime_role: "candidate_role", phase: "preparing", unrelated: "must-not-leak" });
    assert.equal(args[0], "compose");
    assert.ok(args.includes(node.project));
    assert.ok(args.includes(directory));
    if (args.includes("config") && args.includes("--format")) return JSON.stringify({ name: node.project,
      services: {
        ...Object.fromEntries(services.map(service => [service, {
          ...(service === "worker-agent" ? { image: "node:22-bookworm-slim@sha256:f32b81066cde10a75dbac96646099533316d94bac4150c55da1636e1f0ffdc46" } : {}),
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
        return { Id: String(i + 1).repeat(64), Config: {
          Labels: { "com.docker.compose.project": node.project, "com.docker.compose.project.working_dir": directory, "com.docker.compose.service": service },
          Env: Object.entries(entry.environment ?? {}).map(([key, value]) => `${key}=${value.replaceAll("$$", "$")}`), Image: entry.image ?? prev?.Config.Image,
        }, State: { Running: true }, Mounts: service === "opensandbox" ? [...opensandboxMounts, ...overlayMounts] : overlayMounts };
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
    return module.execute(envelope.request, { run, runBinary });
  } });
  return { directory, node, inventory, runner, calls, binaryCalls, rows: () => rows, envelope: () => lastEnvelope,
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
      "worker-agent": { image: "node:22-bookworm-slim@sha256:f32b81066cde10a75dbac96646099533316d94bac4150c55da1636e1f0ffdc46", command: ["node", "-e", "setInterval(()=>{},1000)"], environment: { DEEPSONAR_WORKER_NODE_ID: "fixture" }, volumes: [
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

test('worker preparation syncs OpenSandbox egress config via generation overlay, pre-pulls egress digest, verifies readonly mount & bytes, and rolls back cleanly', async () => {
  const sourceOs = `docker.io/opensandbox/server@sha256:${"1".repeat(64)}`;
  const sourceEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${"3".repeat(64)}`;
  const targetEgress = `ghcr.io/summersec/deepsonar-egress@sha256:${"4".repeat(64)}`;
  const rollbackGen = "44444444-4444-4444-8444-444444444444";
  const f = await fixture("worker", {
    initialOpenSandboxImage: sourceOs,
    opensandboxMounts: [{ Type: "volume", Name: "worker_opensandbox-data", Destination: "/var/lib/opensandbox" }],
    opensandboxConfigPath: "./config.toml",
  });
  try {
    await writeFile(join(f.directory, "config.toml"), `[server]\nport = 8080\n\n[egress]\nimage = "${sourceEgress}"\ndisable_ipv6 = true\n`);
    await assert.rejects(
      () => f.runner.prepareWorker({ ...workerRequest, opensandboxImage: sourceOs, opensandboxEgressImage: "mirror.example/deepsonar-egress:latest" }),
      /candidate opensandbox egress digest/,
    );

    const result = await f.runner.prepareWorker({ ...workerRequest, opensandboxImage: sourceOs, opensandboxEgressImage: targetEgress });
    assert.equal(result.opensandbox_egress_image, targetEgress);
    assert.ok(f.calls.some(args => args[0] === "pull" && args[1] === targetEgress));
    const genConfigPath = join(f.directory, ".upgrade", generation, "opensandbox-config.toml");
    assert.equal((await stat(genConfigPath)).mode & 0o777, 0o600);
    const writtenConfig = await readFile(genConfigPath, "utf8");
    assert.ok(writtenConfig.includes(`image = "${targetEgress}"`));
    assert.equal(result.opensandbox_config_sha256, createHash("sha256").update(writtenConfig).digest("hex"));
    assert.deepEqual(await f.runner.inspect({ id: "fixture", generation }), result);

    // Tampered generation config must fail inspect.
    await writeFile(genConfigPath, `[egress]\nimage = "${sourceEgress}"\n`);
    await assert.rejects(() => f.runner.inspect({ id: "fixture", generation }), /opensandbox config bytes or readonly mount mismatch/);
    await writeFile(genConfigPath, writtenConfig);

    // Rollback generation pins egress back to sourceEgress cleanly.
    const rb = await f.runner.prepareWorker({
      ...workerRequest,
      generation: rollbackGen,
      version: "0.5.6",
      opensandboxImage: sourceOs,
      opensandboxEgressImage: sourceEgress,
    });
    assert.equal(rb.opensandbox_egress_image, sourceEgress);
    const rbConfig = await readFile(join(f.directory, ".upgrade", rollbackGen, "opensandbox-config.toml"), "utf8");
    assert.ok(rbConfig.includes(`image = "${sourceEgress}"`));
  } finally { await f.cleanup(); }
});

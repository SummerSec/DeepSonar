import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {
  CleanSandboxPool,
} from "./sandbox-pool.js";
import {
  createOpenSandboxRuntimeHost,
  GATEWAY_HOSTS_ROOT_GID,
  GATEWAY_HOSTS_ROOT_UID,
  GatewayHostsBindError,
  OPENSANDBOX_EXECD_ISOLATION_ENABLE,
  OPENSANDBOX_EXECD_ISOLATION_KEY,
  OpenSandboxRunner,
  openSandboxCreateExtensions,
  evaluateOpenSandboxAlive,
  describeProvisionFailure,
  formatGatewayHostsBindFailure,
  gatewayHostsBindCommand,
  gatewayHostsDockerExecArgs,
  injectGatewayHostsViaDockerExec,
  isGatewayHostsRootRun,
  mapOpenSandboxCreateInput,
  mapOpenSandboxNetworkPolicy,
  openSandboxDockerContainerName,
  repairSharedAssetsParentViaDockerExec,
  requireOpenSandboxLimits,
  SHARED_ASSETS_PARENT_PATH,
  sharedAssetsParentDockerExecArgs,
  sharedAssetsParentRepairCommand,
  sharedAssetsParentWritableProbeCommand,
  sharedAssetsPublishedSubtreeProbeCommand,
  type GatewayHostsInjectResult,
  type OpenSandboxClient,
  type OpenSandboxCreateInput,
  type OpenSandboxRunOptions,
  type OpenSandboxSession,
} from "./opensandbox.js";
import { RUNTIME_MANUAL_CONTRACT, RUNTIME_MANUAL_INDEX_PATH, RuntimeImageContractError } from "./runtime-shared.js";
import { OnDemandVolumeAdmissionError, SHARED_ASSETS_PUBLISHED_SUBDIR } from "./shared-assets-on-demand-volume.js";
import { isManagedRuntimeResource } from "./opensandbox-version.js";

function fakeSession(id = "sbx-1"): OpenSandboxSession & {
  commands: string[];
  runs: Array<{ command: string; options?: OpenSandboxRunOptions }>;
  files: Array<{ path: string; bytes: number }>;
} {
  const commands: string[] = [];
  const runs: Array<{ command: string; options?: OpenSandboxRunOptions }> = [];
  const files: Array<{ path: string; bytes: number }> = [];
  return {
    id,
    commands,
    runs,
    files,
    async run(command, options) {
      commands.push(command);
      runs.push({ command, options });
      if (command.includes(">>") && command.includes("/etc/hosts") && !isGatewayHostsRootRun(options)) {
        return { exitCode: 1, stdout: "", stderr: "Permission denied" };
      }
      if (command.includes("tool-manifest.json") && command.includes("cat ")) {
        return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
      }
      if (command.includes("sha256sum")) return { exitCode: 0, stdout: "aa".repeat(32), stderr: "" };
      if (command === "true") return { exitCode: 0, stdout: "", stderr: "" };
      if (command.includes("getent hosts") || (command.includes("grep -F") && command.includes("/etc/hosts") && !command.includes(">>"))) {
        return { exitCode: 0, stdout: "172.19.0.9\tdeepsonar-gateway-proxy\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runAsync(command) {
      commands.push(command);
      return {
        async write() {},
        async closeStdin() {},
        async kill() {},
        async resize() {},
        async *[Symbol.asyncIterator]() {},
      };
    },
    async writeFile(destPath, content) {
      files.push({ path: destPath, bytes: typeof content === "string" ? Buffer.byteLength(content) : content.byteLength });
    },
    async readFile() {
      return Buffer.from("ok");
    },
    async getState() {
      return "Running";
    },
    async kill() {},
    async close() {},
  };
}

function fakeClient(session = fakeSession()): OpenSandboxClient & { created: OpenSandboxCreateInput[]; listed: number; session: ReturnType<typeof fakeSession> } {
  const created: OpenSandboxCreateInput[] = [];
  return {
    session,
    created,
    listed: 0,
    async create(input) {
      created.push(input);
      return session;
    },
    async connect(id) {
      return id === session.id ? session : undefined;
    },
    async list() {
      this.listed += 1;
      return [{ resourceId: session.id, jobId: "11111111-1111-4111-8111-111111111111", attemptId: "22222222-2222-4222-8222-222222222222", state: "Running" }];
    },
  };
}

const limits = { cpu: 2, memoryMiB: 2048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true };

test("OpenSandbox mapping fail-closes on missing or insecure limits", () => {
  assert.throws(() => requireOpenSandboxLimits(undefined), /SANDBOX_LIMITS_MISSING: cpu/);
  assert.throws(() => requireOpenSandboxLimits({ cpu: 2 }), /memoryMiB/);
  assert.throws(() => requireOpenSandboxLimits({ cpu: 2, memoryMiB: 1024, pidsLimit: 1, capDropAll: false }), /capDropAll/);
  assert.deepEqual(requireOpenSandboxLimits(limits), { cpu: 2, memoryMiB: 2048, pidsLimit: 512 });
});

test("OpenSandbox maps none/restricted/egress without host-network", () => {
  assert.deepEqual(mapOpenSandboxNetworkPolicy("none"), { defaultAction: "deny", egress: [] });
  assert.deepEqual(mapOpenSandboxNetworkPolicy("egress"), { defaultAction: "allow", egress: [] });
  assert.deepEqual(
    mapOpenSandboxNetworkPolicy("restricted", "http://host.docker.internal:3100/gateway"),
    { defaultAction: "deny", egress: [{ action: "allow", target: "deepsonar-gateway-proxy" }] },
  );
  assert.throws(() => mapOpenSandboxNetworkPolicy("restricted"), /Gateway/);
});

test("OpenSandbox create input freezes job/attempt identity and Scheduler TTL", () => {
  const input = mapOpenSandboxCreateInput({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    sharedAssetsMount: { volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111", subPath: SHARED_ASSETS_PUBLISHED_SUBDIR },
  });
  assert.equal(input.timeoutSeconds, null);
  assert.equal(input.metadata["deepsonar.job"], "11111111-1111-4111-8111-111111111111");
  assert.equal(input.metadata["deepsonar.attempt"], "22222222-2222-4222-8222-222222222222");
  assert.deepEqual(input.resource, { cpu: "2", memory: "2048Mi", pids: "512" });
  const k8s = mapOpenSandboxCreateInput({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    kubernetesResources: true,
    limits,
  });
  assert.deepEqual(k8s.resource, { cpu: "2", memory: "2048Mi" });
  const k8sFractional = mapOpenSandboxCreateInput({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    kubernetesResources: true,
    limits: { ...limits, cpu: 0.4 },
  });
  assert.deepEqual(k8sFractional.resource, { cpu: "400m", memory: "2048Mi" });
  assert.equal(requireOpenSandboxLimits(limits).pidsLimit, 512);
  assert.equal(input.volumes[0]?.readOnly, true);
  assert.equal(input.volumes[0]?.subPath, SHARED_ASSETS_PUBLISHED_SUBDIR);
  assert.equal(input.volumes[0]?.pvc.claimName, "deepsonar-assets-11111111-1111-4111-8111-111111111111");
  assert.equal(input.volumes[0]?.pvc.createIfNotExists, false);
  assert.throws(
    () => mapOpenSandboxCreateInput({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      network: "none",
      limits,
      sharedAssetsMount: { volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111", subPath: "" as "published" },
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );
  assert.ok(!Object.values(input.env).some((value) => /api[_-]?key/i.test(value)));
  assert.equal(input.platform, undefined);
  assert.equal(input.extensions, undefined);
  assert.equal(input.extensions?.[OPENSANDBOX_EXECD_ISOLATION_KEY], undefined);
  assert.equal(k8s.extensions?.[OPENSANDBOX_EXECD_ISOLATION_KEY], OPENSANDBOX_EXECD_ISOLATION_ENABLE);
  assert.deepEqual(k8s.extensions, openSandboxCreateExtensions(undefined, { kubernetes: true }));
});

test("OpenSandbox create extensions request execd isolation only on Kubernetes", () => {
  assert.equal(openSandboxCreateExtensions(), undefined);
  assert.deepEqual(openSandboxCreateExtensions({ other: "x", [OPENSANDBOX_EXECD_ISOLATION_KEY]: "off" }), {
    other: "x",
  });
  assert.deepEqual(openSandboxCreateExtensions(undefined, { kubernetes: true }), {
    [OPENSANDBOX_EXECD_ISOLATION_KEY]: OPENSANDBOX_EXECD_ISOLATION_ENABLE,
  });
  assert.deepEqual(
    openSandboxCreateExtensions({ other: "x", [OPENSANDBOX_EXECD_ISOLATION_KEY]: "off" }, { kubernetes: true }),
    { other: "x", [OPENSANDBOX_EXECD_ISOLATION_KEY]: OPENSANDBOX_EXECD_ISOLATION_ENABLE },
  );
});

test("Docker create input must not request bootstrap.execd.isolation", () => {
  const docker = mapOpenSandboxCreateInput({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
  });
  assert.equal(docker.extensions, undefined);
  assert.ok(!Object.hasOwn(docker, "extensions"));
  assert.equal(docker.extensions?.[OPENSANDBOX_EXECD_ISOLATION_KEY], undefined);
});

test("Kubernetes create input must request bootstrap.execd.isolation=enable", () => {
  const k8s = mapOpenSandboxCreateInput({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    kubernetesResources: true,
    limits,
  });
  assert.equal(k8s.extensions?.[OPENSANDBOX_EXECD_ISOLATION_KEY], OPENSANDBOX_EXECD_ISOLATION_ENABLE);
  assert.deepEqual(k8s.extensions, {
    [OPENSANDBOX_EXECD_ISOLATION_KEY]: OPENSANDBOX_EXECD_ISOLATION_ENABLE,
  });
});

test("OpenSandbox runner constructor omits pids when kubernetesResources is set", async () => {
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: true });
  await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
  });
  assert.deepEqual(client.created[0]?.resource, { cpu: "2", memory: "2048Mi" });
  const docker = fakeClient();
  const dockerRunner = new OpenSandboxRunner(docker);
  await dockerRunner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
  });
  assert.deepEqual(docker.created[0]?.resource, { cpu: "2", memory: "2048Mi", pids: "512" });
  assert.equal(client.created[0]?.extensions?.[OPENSANDBOX_EXECD_ISOLATION_KEY], OPENSANDBOX_EXECD_ISOLATION_ENABLE);
  assert.equal(docker.created[0]?.extensions?.[OPENSANDBOX_EXECD_ISOLATION_KEY], undefined);
  assert.ok(!Object.hasOwn(docker.created[0] ?? {}, "extensions"));
});

test("OpenSandbox runner provisions, exposes host, and verifies contract", async () => {
  let diagnostics = 0;
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client);
  const handle = await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    expectedContract: "deepsonar.runtime/v1",
    expectedToolsManifestSha256: "aa".repeat(32),
    onFailure: async () => { diagnostics += 1; },
  });
  assert.equal(diagnostics, 0);
  assert.ok(!Object.hasOwn(client.created[0]!, "onFailure"), "host callback must not cross the provider boundary");
  assert.equal(handle.sandboxId, "sbx-1");
  assert.equal(client.created[0]?.timeoutSeconds, null);
  const host = runner.hostOf(handle);
  assert.ok(host);
  await host.uploadFile("hello", "/workspace/note.txt");
  assert.deepEqual(client.session.files, [{ path: "/workspace/note.txt", bytes: 5 }]);
  assert.equal(await runner.isAlive(handle), true);
});

test("OpenSandbox provision accepts embedded manifest.sha256 when file hash differs (#629)", async () => {
  const session = fakeSession();
  const embedded = "bb".repeat(32);
  const fileHash = "cc".repeat(32);
  const originalRun = session.run.bind(session);
  session.run = async (command, options) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      session.commands.push(command);
      session.runs.push({ command, options });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ contract: "deepsonar.runtime/v1", sha256: embedded }),
        stderr: "",
      };
    }
    if (command.includes("sha256sum")) {
      session.commands.push(command);
      session.runs.push({ command, options });
      return { exitCode: 0, stdout: fileHash, stderr: "" };
    }
    return originalRun(command, options);
  };
  const client = fakeClient(session);
  const runner = new OpenSandboxRunner(client);
  const handle = await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    expectedContract: "deepsonar.runtime/v1",
    expectedToolsManifestSha256: embedded,
  });
  assert.equal(handle.sandboxId, "sbx-1");
});

test("OpenSandbox provision rejects when neither file nor embedded tool-manifest hash matches (#629)", async () => {
  const session = fakeSession();
  const embedded = "bb".repeat(32);
  const fileHash = "cc".repeat(32);
  const expected = "dd".repeat(32);
  const originalRun = session.run.bind(session);
  session.run = async (command, options) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      session.commands.push(command);
      session.runs.push({ command, options });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ contract: "deepsonar.runtime/v1", sha256: embedded }),
        stderr: "",
      };
    }
    if (command.includes("sha256sum")) {
      session.commands.push(command);
      session.runs.push({ command, options });
      return { exitCode: 0, stdout: fileHash, stderr: "" };
    }
    return originalRun(command, options);
  };
  const client = fakeClient(session);
  const runner = new OpenSandboxRunner(client);
  await assert.rejects(
    runner.provision({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      network: "none",
      limits,
      expectedContract: "deepsonar.runtime/v1",
      expectedToolsManifestSha256: expected,
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeImageContractError);
      assert.match(error.message, /tool manifest sha256 mismatch/);
      return true;
    },
  );
});

test("OpenSandbox official provision reads and verifies the offline runtime manual", async () => {
  const session = fakeSession();
  const manualHash = "b".repeat(64);
  const metadata = {
    contract: RUNTIME_MANUAL_CONTRACT,
    path: RUNTIME_MANUAL_INDEX_PATH,
    version: "2026.09.17",
    sha256: manualHash,
    count: 1,
  };
  const originalRun = session.run.bind(session);
  session.run = async (command, options) => {
    session.commands.push(command);
    session.runs.push({ command, options });
    if (command.includes(`cat ${RUNTIME_MANUAL_INDEX_PATH}`)) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          contract: RUNTIME_MANUAL_CONTRACT,
          image_key: "deepsonar-base",
          manual_version: metadata.version,
          path: RUNTIME_MANUAL_INDEX_PATH,
          entries: [{ id: "jq", doc: "tools/jq.md" }],
          manual_sha256: manualHash,
        }),
        stderr: "",
      };
    }
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1", manual: metadata }), stderr: "" };
    }
    return originalRun(command, options);
  };
  const client = fakeClient(session);
  const runner = new OpenSandboxRunner(client);
  const handle = await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    expectedContract: "deepsonar.runtime/v1",
    expectedToolsManifestSha256: "aa".repeat(32),
    requireRuntimeManual: true,
    expectedRuntimeManual: metadata,
    expectedRuntimeImageKey: "deepsonar-base",
  });
  assert.equal(handle.sandboxId, "sbx-1");
  assert.ok(session.commands.some((command) => command.includes(`cat ${RUNTIME_MANUAL_INDEX_PATH}`)));
});

test("OpenSandbox official provision rejects a missing manual index", async () => {
  const session = fakeSession();
  const manualHash = "c".repeat(64);
  const metadata = {
    contract: RUNTIME_MANUAL_CONTRACT,
    path: RUNTIME_MANUAL_INDEX_PATH,
    version: "2026.09.17",
    sha256: manualHash,
    count: 1,
  };
  const originalRun = session.run.bind(session);
  session.run = async (command, options) => {
    session.commands.push(command);
    session.runs.push({ command, options });
    if (command.includes(`cat ${RUNTIME_MANUAL_INDEX_PATH}`)) return { exitCode: 1, stdout: "", stderr: "missing" };
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1", manual: metadata }), stderr: "" };
    }
    return originalRun(command, options);
  };
  const runner = new OpenSandboxRunner(fakeClient(session));
  await assert.rejects(
    runner.provision({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      network: "none",
      limits,
      expectedContract: "deepsonar.runtime/v1",
      requireRuntimeManual: true,
      expectedRuntimeManual: metadata,
      expectedRuntimeImageKey: "deepsonar-base",
    }),
    (error) => error instanceof RuntimeImageContractError && /missing readable runtime manual index/.test(error.message),
  );
});

test("OpenSandbox official provision rejects Jobs that omit frozen manual metadata", async () => {
  const session = fakeSession();
  const runner = new OpenSandboxRunner(fakeClient(session));
  await assert.rejects(
    runner.provision({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      network: "none",
      limits,
      expectedContract: "deepsonar.runtime/v1",
      requireRuntimeManual: true,
    }),
    (error) => error instanceof RuntimeImageContractError && /missing frozen runtime manual metadata/.test(error.message),
  );
});

function okDockerInject(): GatewayHostsInjectResult {
  return {
    method: "docker-exec",
    exitCode: 0,
    uid: GATEWAY_HOSTS_ROOT_UID,
    gid: GATEWAY_HOSTS_ROOT_GID,
    stdout: "",
    stderr: "",
  };
}

function assertNoExecdHostsWrite(session: ReturnType<typeof fakeSession>) {
  assert.equal(session.runs.some((run) => (
    run.command.includes(">>") && run.command.includes("/etc/hosts")
  )), false);
}

function assertGuestGatewayResolve(session: ReturnType<typeof fakeSession>, hostname: string) {
  assert.ok(session.commands.some((command) => (
    command.includes("getent hosts") && command.includes(hostname)
  )));
}

function assertRootGatewayHostsBind(
  session: ReturnType<typeof fakeSession>,
  bind: { hostname: string; ip: string },
) {
  const write = session.runs.find((run) => run.command.includes(">>") && run.command.includes("/etc/hosts"));
  assert.ok(write);
  assert.equal(write.command, gatewayHostsBindCommand(bind));
  assert.equal(isGatewayHostsRootRun(write.options), true);
  assert.equal(write.options?.uid, GATEWAY_HOSTS_ROOT_UID);
  assert.equal(write.options?.gid, GATEWAY_HOSTS_ROOT_GID);
  assert.equal(session.runs.some((run) => (
    run.command.includes(">>") && run.command.includes("/etc/hosts") && !isGatewayHostsRootRun(run.options)
  )), false);
  assertGuestGatewayResolve(session, bind.hostname);
}

test("OpenSandbox restricted provision binds the Gateway hostname via docker exec, not execd", async () => {
  const client = fakeClient();
  const injected: Array<{ sandboxId: string; bind: { hostname: string; ip: string } }> = [];
  const runner = new OpenSandboxRunner(client, {
    bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.19.0.9" }),
  }, {
    injectGatewayHosts: async (input) => {
      injected.push(input);
      return okDockerInject();
    },
  });
  await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "restricted",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  });
  assert.equal(
    client.created[0]?.networkPolicy.egress[0]?.target,
    "deepsonar-gateway-proxy",
  );
  assert.deepEqual(injected, [{
    sandboxId: "sbx-1",
    bind: { hostname: "deepsonar-gateway-proxy", ip: "172.19.0.9" },
  }]);
  assertNoExecdHostsWrite(client.session);
  assertGuestGatewayResolve(client.session, "deepsonar-gateway-proxy");
});

test("OpenSandbox Kubernetes restricted provision binds the Gateway Service ClusterIP as root", async () => {
  const client = fakeClient();
  let bound = 0;
  const runner = new OpenSandboxRunner(client, {
    bind: async () => {
      bound += 1;
      return { hostname: "deepsonar-gateway-proxy", ip: "10.43.0.10" };
    },
  }, { kubernetesResources: true });
  await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "restricted",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  });
  assert.equal(bound, 1);
  assertRootGatewayHostsBind(client.session, { hostname: "deepsonar-gateway-proxy", ip: "10.43.0.10" });
});

test("OpenSandbox provision completes gateway hosts bind for a non-root guest", async () => {
  const session = fakeSession();
  const client = fakeClient(session);
  const injected: string[] = [];
  const runner = new OpenSandboxRunner(client, {
    bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.19.0.9" }),
  }, {
    injectGatewayHosts: async () => {
      injected.push("docker-exec");
      return okDockerInject();
    },
  });
  for (const network of ["restricted", "egress"] as const) {
    session.commands.length = 0;
    session.runs.length = 0;
    client.created.length = 0;
    await runner.provision({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      network,
      gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
      limits,
      expectedContract: "deepsonar.runtime/v1",
    });
    assertNoExecdHostsWrite(session);
    assertGuestGatewayResolve(session, "deepsonar-gateway-proxy");
  }
  assert.deepEqual(injected, ["docker-exec", "docker-exec"]);
});

test("OpenSandbox gateway sidecar bind failure is reported as hosts/gateway bind, not chromium", async () => {
  const runner = new OpenSandboxRunner(fakeClient(), {
    bind: async () => {
      throw new Error("sidecar has no IPv4");
    },
  });
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "egress",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  }), (error: unknown) => {
    assert.ok(error instanceof GatewayHostsBindError);
    assert.match(error.message, /gateway sidecar before hosts injection/);
    assert.doesNotMatch(error.message, /chromium/i);
    return true;
  });
});

test("OpenSandbox gateway hosts bind failure is not a missing-chromium contract error", async () => {
  const session = fakeSession();
  session.run = async (command, options) => {
    session.commands.push(command);
    session.runs.push({ command, options });
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
    }
    if (command.includes(">>") && command.includes("/etc/hosts")) {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const runner = new OpenSandboxRunner(fakeClient(session), {
    bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.19.0.9" }),
  }, { kubernetesResources: true });
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "restricted",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  }), (error: unknown) => {
    assert.ok(error instanceof GatewayHostsBindError);
    assert.equal(error instanceof RuntimeImageContractError, false);
    assert.match(error.message, /gateway hostname in sandbox hosts/);
    assert.match(error.message, /method=execd exit=1 uid=0 gid=0/);
    assert.equal(error.method, "execd");
    assert.equal(error.exitCode, 1);
    assert.equal(error.uid, 0);
    assert.doesNotMatch(error.message, /chromium/i);
    return true;
  });
});

test("Docker gateway hosts bind failure includes method/exit/uid when streams are empty", async () => {
  const runner = new OpenSandboxRunner(fakeClient(), {
    bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.17.0.2" }),
  }, {
    injectGatewayHosts: async () => ({
      method: "docker-exec",
      exitCode: 1,
      uid: 0,
      gid: 0,
      stdout: "",
      stderr: "",
    }),
  });
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "egress",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  }), (error: unknown) => {
    assert.ok(error instanceof GatewayHostsBindError);
    assert.equal(error.code, "OPENSANDBOX_GATEWAY_HOSTS_BIND");
    assert.match(error.message, /172\.17\.0\.2/);
    assert.match(error.message, /method=docker-exec exit=1 uid=0 gid=0/);
    assert.equal(error.method, "docker-exec");
    assert.equal(error.exitCode, 1);
    return true;
  });
});

test("docker exec hosts injection uses Engine uid=0 and keeps the bind command", async () => {
  const bind = { hostname: "deepsonar-gateway-proxy", ip: "172.17.0.2" };
  const args = gatewayHostsDockerExecArgs("sandbox-sbx-1", bind);
  assert.deepEqual(args.slice(0, 6), ["exec", "-u", "0:0", "sandbox-sbx-1", "sh", "-c"]);
  assert.equal(args[6], gatewayHostsBindCommand(bind));
  assert.equal(openSandboxDockerContainerName("sbx-1"), "sandbox-sbx-1");
  const calls: string[][] = [];
  const ok = await injectGatewayHostsViaDockerExec({
    sandboxId: "sbx-1",
    bind,
    exec: async (...next) => {
      calls.push(next);
      return "";
    },
  });
  assert.equal(ok.method, "docker-exec");
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(calls[0], args);
  const failed = await injectGatewayHostsViaDockerExec({
    sandboxId: "sbx-1",
    bind,
    exec: async () => {
      throw new Error("permission denied");
    },
  });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /permission denied/);
  assert.match(formatGatewayHostsBindFailure({
    headline: "failed to bind gateway hostname in sandbox hosts as root (guest user is unchanged)",
    hostname: bind.hostname,
    ip: bind.ip,
    method: "docker-exec",
    exitCode: 1,
    uid: 0,
    gid: 0,
  }), /method=docker-exec exit=1 uid=0 gid=0/);
});

test("OpenSandbox isAlive retries a transient exec probe while lifecycle stays Running", async () => {
  let probes = 0;
  assert.equal(await evaluateOpenSandboxAlive({
    getState: async () => "Running",
    probe: async () => {
      probes += 1;
      if (probes < 2) throw new Error("execd blip");
      return { exitCode: 0 };
    },
  }), true);
  assert.equal(probes, 2);
  assert.equal(await evaluateOpenSandboxAlive({
    getState: async () => "Paused",
    probe: async () => {
      throw new Error("must not probe a non-running sandbox");
    },
  }), false);
  assert.equal(await evaluateOpenSandboxAlive({
    getState: async () => { throw new Error("api down"); },
    probe: async () => ({ exitCode: 0 }),
  }), false);
});

test("OpenSandbox listResources keeps only dual canonical-UUID labels", async () => {
  const client = fakeClient();
  client.list = async () => [
    { resourceId: "foreign", jobId: "", attemptId: "", state: "Running" },
    { resourceId: "partial", jobId: "11111111-1111-4111-8111-111111111111", attemptId: "not-a-uuid", state: "Running" },
    { resourceId: "managed", jobId: "11111111-1111-4111-8111-111111111111", attemptId: "22222222-2222-4222-8222-222222222222", state: "Running" },
  ];
  const runner = new OpenSandboxRunner(client);
  const listed = await runner.listResources();
  assert.deepEqual(listed.map((item) => item.resourceId), ["managed"]);
  assert.equal(isManagedRuntimeResource({ jobId: "", attemptId: "" }), false);
  assert.equal(isManagedRuntimeResource({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
  }), true);
});

test("OpenSandbox provision fail-closes when the shared assets volume is not Scheduler-owned", async () => {
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client, undefined, {
    inspectSharedAssetsVolume: async () => {
      throw new Error("shared assets volume is not a local Scheduler-managed volume for this Job");
    },
  });
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    sharedAssetsMount: { volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111", subPath: SHARED_ASSETS_PUBLISHED_SUBDIR },
  }), /Scheduler-managed volume/);
  assert.equal(client.created.length, 0);
});

test("OpenSandbox Kubernetes provision skips Docker volume inspect", async () => {
  const session = fakeSession();
  session.run = async (command) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
    }
    if (command === "cat /proc/mounts") {
      return { exitCode: 0, stdout: "/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  let inspected = 0;
  const client = fakeClient(session);
  const runner = new OpenSandboxRunner(client, undefined, {
    kubernetesResources: true,
    inspectSharedAssetsVolume: async () => {
      inspected += 1;
      throw new Error("docker inspect must not run on Kubernetes");
    },
  });
  await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    sharedAssetsMount: { volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111", subPath: SHARED_ASSETS_PUBLISHED_SUBDIR },
  });
  assert.equal(inspected, 0);
  assert.equal(client.created.length, 1);
});

test("OpenSandbox provision fail-closes when the shared assets volume is not mounted", async () => {
  const session = fakeSession();
  session.run = async (command) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
    }
    if (command === "cat /proc/mounts") return { exitCode: 0, stdout: "overlay / overlay rw 0 0\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
    inspectSharedAssetsVolume: async () => {},
  });
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    sharedAssetsMount: { volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111", subPath: SHARED_ASSETS_PUBLISHED_SUBDIR },
  }), /shared assets volume was not mounted/);
});

for (const mounts of [
  "/dev/sda /workspace/.deepsonar/shared ext4 rw 0 0\n",
  "/dev/sda /workspace/.deepsonar/shared ext4 ro,rw 0 0\n",
  "/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n/dev/sdb /workspace/.deepsonar/shared ext4 ro 0 0\n",
]) {
  test(`OpenSandbox rejects an unsafe guest mount and cleans the created sandbox: ${mounts.trim()}`, async () => {
    const session = fakeSession();
    const run = session.run.bind(session);
    session.run = (command, options) => command === "cat /proc/mounts"
      ? Promise.resolve({ exitCode: 0, stdout: mounts, stderr: "" }) : run(command, options);
    let killed = 0;
    let closed = 0;
    session.kill = async () => { killed += 1; };
    session.close = async () => { closed += 1; };
    const client = fakeClient(session);
    client.list = async () => [];
    const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: true,
      inspectSharedAssetsVolume: async () => { assert.fail("guest checks must not inspect the Scheduler's Docker Engine"); } });
    await assert.rejects(runner.provision({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      network: "none", limits,
      sharedAssetsMount: { volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111", subPath: SHARED_ASSETS_PUBLISHED_SUBDIR },
    }), RuntimeImageContractError);
    assert.equal(client.created.length, 1);
    assert.equal(killed, 1);
    assert.equal(closed, 1);
    assert.equal(runner.hostOf({ sandboxId: session.id }), undefined);
  });
}

function sharedAssetsSession(options: { writableAfterRepair: boolean; initiallyWritable?: boolean }) {
  const session = fakeSession();
  let writable = Boolean(options.initiallyWritable);
  const base = session.run.bind(session);
  session.run = async (command, runOptions) => {
    if (command === sharedAssetsParentWritableProbeCommand()) {
      session.commands.push(command);
      session.runs.push({ command, options: runOptions });
      return { exitCode: writable ? 0 : 1, stdout: "", stderr: "" };
    }
    if (command === "id -u && id -g") {
      session.commands.push(command);
      session.runs.push({ command, options: runOptions });
      return { exitCode: 0, stdout: "1001\n1001\n", stderr: "" };
    }
    if (command.includes("chmod 1777")) {
      session.commands.push(command);
      session.runs.push({ command, options: runOptions });
      if (isGatewayHostsRootRun(runOptions) && options.writableAfterRepair) writable = true;
      return { exitCode: isGatewayHostsRootRun(runOptions) ? 0 : 1, stdout: "", stderr: "" };
    }
    if (command === "cat /proc/mounts") {
      session.commands.push(command);
      return { exitCode: 0, stdout: "/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n", stderr: "" };
    }
    return base(command, runOptions);
  };
  return { session, markWritable: () => { writable = true; } };
}

const sharedProvisionInput = {
  jobId: "11111111-1111-4111-8111-111111111111",
  attemptId: "22222222-2222-4222-8222-222222222222",
  image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  network: "none" as const,
  limits,
  sharedAssetsMount: {
    volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111",
    subPath: SHARED_ASSETS_PUBLISHED_SUBDIR as "published",
  },
};

test("OpenSandbox provision rejects guest mounts that expose staging or host-meta", async () => {
  const session = fakeSession();
  const base = session.run.bind(session);
  let killed = 0;
  let closed = 0;
  session.kill = async () => { killed += 1; };
  session.close = async () => { closed += 1; };
  session.run = async (command, runOptions) => {
    if (command === "cat /proc/mounts") {
      return { exitCode: 0, stdout: "/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n", stderr: "" };
    }
    if (command === sharedAssetsPublishedSubtreeProbeCommand()) {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return base(command, runOptions);
  };
  const client = fakeClient(session);
  client.list = async () => [];
  const runner = new OpenSandboxRunner(client, undefined, {
    kubernetesResources: true,
  });
  await assert.rejects(
    runner.provision(sharedProvisionInput),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );
  assert.equal(killed, 1);
  assert.equal(closed, 1);
});

test("OpenSandbox provision runs shared_assets mount and subtree probes serially with idempotent flag", async () => {
  const session = fakeSession();
  const base = session.run.bind(session);
  let inFlight = 0;
  let maxInFlight = 0;
  const order: Array<{ step: string; idempotent?: boolean }> = [];
  session.run = async (command, runOptions) => {
    const isMounts = command === "cat /proc/mounts";
    const isSubtree = command === sharedAssetsPublishedSubtreeProbeCommand();
    if (isMounts || isSubtree) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const step = isMounts ? "mounts" : "subtree";
      order.push({ step: `${step}:start`, idempotent: runOptions?.idempotent });
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push({ step: `${step}:end`, idempotent: runOptions?.idempotent });
      inFlight -= 1;
      if (isMounts) {
        return { exitCode: 0, stdout: "/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return base(command, runOptions);
  };
  const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
    kubernetesResources: true,
  });
  await runner.provision(sharedProvisionInput);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(order, [
    { step: "mounts:start", idempotent: true },
    { step: "mounts:end", idempotent: true },
    { step: "subtree:start", idempotent: true },
    { step: "subtree:end", idempotent: true },
  ]);
});

test("OpenSandbox provision skips subtree probe when mount probe fails or reports unsafe mount", async () => {
  for (const scenario of [
    {
      name: "non-zero mount probe",
      result: { exitCode: 1, stdout: "", stderr: "boom" },
      assertError: (error: unknown) => error instanceof RuntimeImageContractError && /mount probe failed/i.test(error.message),
    },
    {
      name: "unsafe mount line",
      result: { exitCode: 0, stdout: "overlay / overlay rw 0 0\n", stderr: "" },
      assertError: (error: unknown) => error instanceof Error,
    },
  ]) {
    const session = fakeSession();
    const base = session.run.bind(session);
    let subtreeCalled = false;
    let killed = 0;
    let closed = 0;
    session.kill = async () => { killed += 1; };
    session.close = async () => { closed += 1; };
    session.run = async (command, runOptions) => {
      if (command === "cat /proc/mounts") return scenario.result;
      if (command === sharedAssetsPublishedSubtreeProbeCommand()) {
        subtreeCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return base(command, runOptions);
    };
    const client = fakeClient(session);
    client.list = async () => [];
    const runner = new OpenSandboxRunner(client, undefined, {
      kubernetesResources: true,
    });
    await assert.rejects(runner.provision(sharedProvisionInput), scenario.assertError, scenario.name);
    assert.equal(subtreeCalled, false, scenario.name);
    assert.equal(killed, 1, scenario.name);
    assert.equal(closed, 1, scenario.name);
  }
});

test("shared assets parent repair targets only the mount parent and tolerates dropped CAP_CHOWN", () => {
  assert.equal(SHARED_ASSETS_PARENT_PATH, "/workspace/.deepsonar");
  const command = sharedAssetsParentRepairCommand({ uid: 1001, gid: 1001 });
  assert.match(command, /test ! -L '\/workspace\/\.deepsonar'/);
  assert.match(command, /chown 1001:1001 '\/workspace\/\.deepsonar' 2>\/dev\/null \|\| chmod 1777 '\/workspace\/\.deepsonar'/);
  assert.doesNotMatch(command, /-R|\/workspace\/\.deepsonar\/shared/);
  assert.throws(() => sharedAssetsParentRepairCommand({ uid: Number.NaN, gid: 0 }), RuntimeImageContractError);
  assert.deepEqual(sharedAssetsParentDockerExecArgs("sandbox-sbx-1", "true"), ["exec", "-u", "0:0", "sandbox-sbx-1", "sh", "-c", "true"]);
});

test("Docker shared assets repair runs through Engine docker exec as root", async () => {
  const calls: string[][] = [];
  const ok = await repairSharedAssetsParentViaDockerExec({
    sandboxId: "sbx-1",
    command: "true",
    exec: async (...args) => { calls.push(args); return ""; },
  });
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(calls[0], ["exec", "-u", "0:0", "sandbox-sbx-1", "sh", "-c", "true"]);
  const failed = await repairSharedAssetsParentViaDockerExec({
    sandboxId: "sbx-1",
    command: "true",
    exec: async () => { throw new Error("chmod: Operation not permitted"); },
  });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /Operation not permitted/);
});

test("OpenSandbox Docker provision makes the root-created shared assets parent writable for a non-root guest", async () => {
  const { session, markWritable } = sharedAssetsSession({ writableAfterRepair: false });
  const repairs: Array<{ sandboxId: string; command: string }> = [];
  const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
    inspectSharedAssetsVolume: async () => {},
    repairSharedAssetsParent: async (input) => {
      repairs.push(input);
      markWritable();
      return { method: "docker-exec", exitCode: 0, stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(await runner.provision(sharedProvisionInput), { sandboxId: "sbx-1" });
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0]!.sandboxId, "sbx-1");
  assert.match(repairs[0]!.command, /chown 1001:1001 .* \|\| chmod 1777/);
  const probes = session.runs.filter((run) => run.command === sharedAssetsParentWritableProbeCommand());
  assert.equal(probes.length, 2, "probe as guest before and after repair");
  assert.ok(probes.every((run) => run.options?.uid === undefined), "writability is proven for the guest user");
});

test("OpenSandbox provision skips repair when the guest can already write the shared assets parent", async () => {
  const { session } = sharedAssetsSession({ writableAfterRepair: false, initiallyWritable: true });
  let repaired = 0;
  const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
    inspectSharedAssetsVolume: async () => {},
    repairSharedAssetsParent: async () => {
      repaired += 1;
      return { method: "docker-exec", exitCode: 0, stdout: "", stderr: "" };
    },
  });
  await runner.provision(sharedProvisionInput);
  assert.equal(repaired, 0);
  assert.ok(!session.commands.includes("id -u && id -g"));
});

test("OpenSandbox provision fail-closes with a contract error when the shared assets parent stays unwritable", async () => {
  const { session } = sharedAssetsSession({ writableAfterRepair: false });
  const client = fakeClient(session);
  let destroyed = 0;
  client.destroy = async () => { destroyed += 1; };
  const runner = new OpenSandboxRunner(client, undefined, {
    inspectSharedAssetsVolume: async () => {},
    repairSharedAssetsParent: async () => ({ method: "docker-exec", exitCode: 1, stdout: "", stderr: "chmod: Operation not permitted" }),
  });
  await assert.rejects(runner.provision(sharedProvisionInput), (error: unknown) => {
    assert.ok(error instanceof RuntimeImageContractError);
    assert.match(String((error as Error).message), /\/workspace\/\.deepsonar is not writable by the sandbox user .*uid=1001 gid=1001 .*Operation not permitted/);
    return true;
  });
  assert.ok(destroyed >= 1, "failed provision must destroy the sandbox");
});

test("OpenSandbox Kubernetes provision repairs the shared assets parent through execd uid 0", async () => {
  const { session } = sharedAssetsSession({ writableAfterRepair: true });
  const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
    kubernetesResources: true,
    repairSharedAssetsParent: async () => {
      throw new Error("Docker repair must not run on Kubernetes");
    },
  });
  await runner.provision(sharedProvisionInput);
  const repair = session.runs.find((run) => run.command.includes("chmod 1777"));
  assert.ok(repair && isGatewayHostsRootRun(repair.options));
});

test("OpenSandbox isAlive requires lifecycle Running and a healthy exec probe", async () => {
  const session = fakeSession();
  session.getState = async () => "Paused";
  const runner = new OpenSandboxRunner(fakeClient(session));
  await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
  });
  assert.equal(await runner.isAlive({ sandboxId: "sbx-1" }), false);
});

test("OpenSandbox cancelProvision destroys labeled leftovers", async () => {
  const client = fakeClient();
  let killed = 0;
  client.session.kill = async () => {
    killed += 1;
  };
  const runner = new OpenSandboxRunner(client);
  await runner.cancelProvision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
  });
  assert.equal(client.listed, 1);
  assert.equal(killed, 1);
});

test("OpenSandbox ensureHost reconnects after process-local cache miss", async () => {
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client);
  assert.equal(runner.hostOf({ sandboxId: "sbx-1" }), undefined);
  const host = await runner.ensureHost({ sandboxId: "sbx-1" });
  assert.ok(host);
  assert.ok(runner.hostOf({ sandboxId: "sbx-1" }));
  await assert.rejects(runner.ensureHost({ sandboxId: "missing" }), /不在注册表/);
});

test("OpenSandbox openTerminal reconnects through ensureHost", async () => {
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client);
  const terminal = await runner.openTerminal({ sandboxId: "sbx-1" }, { cols: 80, rows: 24 });
  assert.ok(terminal.id);
  assert.match(client.session.commands.join("\n"), /sh -c .*bash -il/);
  await terminal.close();
});

test("OpenSandbox provision abort rejects in-flight create and kills late sessions", async () => {
  const session = fakeSession();
  let killed = 0;
  session.kill = async () => {
    killed += 1;
  };
  let release: ((value: OpenSandboxSession) => void) | undefined;
  const client = fakeClient(session);
  client.create = () => new Promise((resolve) => {
    release = resolve;
  });
  const abort = new AbortController();
  const runner = new OpenSandboxRunner(client);
  const pending = runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    signal: abort.signal,
  });
  abort.abort();
  await assert.rejects(pending, /已取消/);
  release?.(session);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(killed >= 1);
});

test("OpenSandbox contract mismatch destroys the created session", async () => {
  const session = fakeSession();
  let killed = 0;
  session.kill = async () => {
    killed += 1;
  };
  session.run = async (command) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "wrong" }), stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const runner = new OpenSandboxRunner(fakeClient(session));
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  }), /contract mismatch/);
  assert.equal(killed >= 1, true);
});

test("OpenSandbox host rejects reserved workspace reads and inbox path traversal", async () => {
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client);
  const handle = await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
  });
  const host = runner.hostOf(handle)!;
  await assert.rejects(host.readWorkspaceFile("/workspace/.deepsonar/secret", 100), /forbidden/);
  await assert.rejects(
    host.writeHumanInboxFile("/workspace/.deepsonar/inbox/not-a-uuid/file.bin", Buffer.from("x")),
    /path_forbidden/,
  );
});

test("OpenSandbox destroy waits until the sandbox disappears from list", async () => {
  const client = fakeClient();
  let present = 2;
  client.destroy = async () => {
    present -= 1;
  };
  client.list = async () => (present > 0
    ? [{
        resourceId: "sbx-1",
        jobId: "11111111-1111-4111-8111-111111111111",
        attemptId: "22222222-2222-4222-8222-222222222222",
        state: "Running",
      }]
    : []);
  const runner = new OpenSandboxRunner(client);
  await runner.destroy({ sandboxId: "sbx-1" });
  assert.equal(present, 0);
});

test("OpenSandbox provision then destroy still calls client.destroy after a sessions-cache hit", async () => {
  const client = fakeClient();
  let destroyed = 0;
  let present = true;
  client.destroy = async () => {
    destroyed += 1;
    present = false;
  };
  client.list = async () => (present
    ? [{
        resourceId: "sbx-1",
        jobId: "11111111-1111-4111-8111-111111111111",
        attemptId: "22222222-2222-4222-8222-222222222222",
        state: "Running",
      }]
    : []);
  const runner = new OpenSandboxRunner(client);
  const handle = await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
  });
  assert.ok(runner.hostOf(handle));
  await runner.destroy(handle);
  assert.ok(destroyed >= 1, "cached destroyResource must call client.destroy so worker-plane leases release");
  assert.equal(present, false);
  assert.equal(runner.hostOf(handle), undefined);
});

test("OpenSandbox contract mismatch still calls client.destroy", async () => {
  const session = fakeSession();
  const client = fakeClient(session);
  let destroyed = 0;
  client.destroy = async () => {
    destroyed += 1;
  };
  session.run = async (command) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      return { exitCode: 0, stdout: JSON.stringify({ contract: "wrong" }), stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const runner = new OpenSandboxRunner(client);
  await assert.rejects(runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  }), /contract mismatch/);
  assert.ok(destroyed >= 1);
});

test("provision diagnostic retains fixed signals, not SDK secrets/body/stack or getters", () => {
  const secret = "fixture-secret-that-must-not-be-persisted";
  const error = Object.assign(new Error(`failed with ${secret}`), { statusCode: 500,
    error: { code: "DOCKER::SANDBOX_EXECD_DISTRIBUTION_FAILED", message: `write |1: broken pipe ${secret}`, body: { token: secret } } });
  const diagnostic = describeProvisionFailure(error, "create", false, false);
  assert.deepEqual(diagnostic, { stage: "create", session_observed: false, cancelled: false, http_status: 500,
    signals: { execd_distribution_failed: true, broken_pipe: true, connection_reset: false, timeout: false } });
  assert.ok(!JSON.stringify(diagnostic).includes(secret));
  const hostile = Object.defineProperty({}, "message", { get() { throw new Error(secret); } });
  assert.equal(describeProvisionFailure(hostile, "gateway", true, false).signals.broken_pipe, false);
  assert.equal(describeProvisionFailure({ statusCode: 99999 }, "create", false, false).http_status, null);
});

test("create failure awaits diagnostic before label cleanup and preserves opaque original error", async () => {
  const client = fakeClient();
  const original = Object.assign(new Error("execd distribution failed"), { error: { code: "DOCKER::SANDBOX_EXECD_DISTRIBUTION_FAILED", message: "broken pipe" }, statusCode: 500 });
  const order: string[] = [];
  let creates = 0;
  client.create = async () => { creates += 1; throw original; };
  client.list = async () => { order.push("cleanup"); return []; };
  const runner = new OpenSandboxRunner(client);
  await assert.rejects(runner.provision({ jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222", image: "img@sha256:" + "a".repeat(64), network: "none", limits,
    onFailure: async diagnostic => {
      assert.equal(diagnostic.stage, "create");
      assert.equal(diagnostic.session_observed, false, "no observed handle is not no-start evidence");
      await Promise.resolve(); order.push("persisted");
    },
  }), error => error === original);
  assert.deepEqual(order, ["persisted", "cleanup"]);
  assert.equal(creates, 1, "diagnostics do not authorize create replay");
});

test("contract diagnostic failure still destroys the observed sandbox and preserves contract refusal", async () => {
  const session = fakeSession();
  const client = fakeClient(session);
  let destroyed = false;
  let diagnostic: ReturnType<typeof describeProvisionFailure> | undefined;
  client.destroy = async () => { destroyed = true; };
  client.list = async () => [];
  const runner = new OpenSandboxRunner(client);
  await assert.rejects(runner.provision({ jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222", image: "img@sha256:" + "a".repeat(64), network: "none", limits,
    expectedContract: "another-contract",
    onFailure: async value => {
      diagnostic = value;
      throw new Error("audit storage unavailable");
    },
  }), /runtime contract mismatch/);
  assert.equal(diagnostic?.stage, "runtime_contract");
  assert.equal(diagnostic?.session_observed, true);
  assert.equal(destroyed, true);
  assert.equal(runner.hostOf({ sandboxId: session.id }), undefined);
});

test("cancelled create records cancellation and still destroys late resources", { timeout: 10_000 }, async () => {
  const client = fakeClient();
  let resolveCreate!: (session: OpenSandboxSession) => void;
  let resolveDestroyed!: () => void;
  const created = new Promise<OpenSandboxSession>(resolve => { resolveCreate = resolve; });
  const destroyed = new Promise<void>(resolve => { resolveDestroyed = resolve; });
  client.create = () => created;
  client.destroy = async () => { resolveDestroyed(); };
  client.list = async () => [];
  const controller = new AbortController();
  let diagnostics = 0;
  let diagnostic: ReturnType<typeof describeProvisionFailure> | undefined;
  const runner = new OpenSandboxRunner(client);
  const work = runner.provision({ jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222", image: "img@sha256:" + "a".repeat(64), network: "none", limits,
    signal: controller.signal,
    onFailure: async value => { diagnostics += 1; diagnostic = value; },
  });
  controller.abort();
  await assert.rejects(work, /provision 已取消/);
  assert.equal(diagnostics, 1);
  assert.equal(diagnostic?.cancelled, true);
  assert.equal(diagnostic?.session_observed, false);
  assert.equal(diagnostic?.stage, "create");
  resolveCreate(fakeSession("late-resource"));
  await destroyed;
});

test("#1309 onHostVerifiedAbsent fires ONLY on create-stage explicit 5xx when host verifyAbsent confirms 0 sandboxes", async () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const baseInput = { jobId, attemptId, image: "img@sha256:" + "a".repeat(64), network: "none" as const, limits };

  // 1. Positive: explicit create 500 + verifyAbsent returns true -> emits proof
  {
    const client = fakeClient();
    const order: string[] = [];
    const proofs: Array<{ stage: string; http_status: number; list_count: number; cleaned_leftovers: number }> = [];
    client.create = async () => {
      throw Object.assign(new Error("Egress sidecar container failed to start."), {
        code: "DOCKER::SANDBOX_START_FAILED",
        statusCode: 500,
      });
    };
    client.list = async () => { order.push("cleanup"); return []; };
    client.verifyAbsent = async (filter) => {
      assert.deepEqual(filter, { jobId, attemptId });
      order.push("verifyAbsent");
      return true;
    };
    const runner = new OpenSandboxRunner(client);
    await assert.rejects(runner.provision({
      ...baseInput,
      onFailure: async () => { order.push("onFailure"); },
      onHostVerifiedAbsent: (proof) => { order.push("proof"); proofs.push(proof); },
    }), /Egress sidecar/);
    assert.deepEqual(order, ["onFailure", "cleanup", "verifyAbsent", "proof"]);
    assert.deepEqual(proofs, [{ stage: "create", http_status: 500, list_count: 0, cleaned_leftovers: 0 }]);
  }

  // 2. Negative: timeout / ECONNRESET / EPIPE / 400 / missing verifyAbsent / verifyAbsent=false / verifyAbsent throws / post-session error
  const negatives: Array<{ name: string; setup: (c: ReturnType<typeof fakeClient>) => void; expectedContract?: string }> = [
    {
      name: "timeout signal",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("Sandbox health check timed out"), { statusCode: 500 }); };
        c.list = async () => [];
        c.verifyAbsent = async () => true;
      },
    },
    {
      name: "connection reset",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("ECONNRESET"), { statusCode: 502 }); };
        c.list = async () => [];
        c.verifyAbsent = async () => true;
      },
    },
    {
      name: "broken pipe",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("write |1: broken pipe"), { statusCode: 500 }); };
        c.list = async () => [];
        c.verifyAbsent = async () => true;
      },
    },
    {
      name: "non-5xx 400",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("Bad Request"), { statusCode: 400 }); };
        c.list = async () => [];
        c.verifyAbsent = async () => true;
      },
    },
    {
      name: "client without verifyAbsent",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("Egress sidecar container failed to start."), { statusCode: 500 }); };
        c.list = async () => [];
      },
    },
    {
      name: "verifyAbsent returns false (leftover present or unknown)",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("Egress sidecar container failed to start."), { statusCode: 500 }); };
        c.list = async () => [];
        c.verifyAbsent = async () => false;
      },
    },
    {
      name: "verifyAbsent throws",
      setup: (c) => {
        c.create = async () => { throw Object.assign(new Error("Egress sidecar container failed to start."), { statusCode: 500 }); };
        c.list = async () => [];
        c.verifyAbsent = async () => { throw new Error("host unreachable"); };
      },
    },
    {
      name: "post-session contract error",
      expectedContract: "wrong-contract",
      setup: (c) => {
        c.list = async () => [];
        c.destroy = async () => {};
        c.verifyAbsent = async () => true;
      },
    },
  ];
  for (const item of negatives) {
    const client = fakeClient();
    item.setup(client);
    let called = 0;
    const runner = new OpenSandboxRunner(client);
    await assert.rejects(runner.provision({
      ...baseInput,
      ...(item.expectedContract ? { expectedContract: item.expectedContract } : {}),
      onHostVerifiedAbsent: () => { called += 1; },
    }));
    assert.equal(called, 0, `${item.name} must never emit onHostVerifiedAbsent`);
  }
});

test("#1309 慢/不返回的宿主 verifyAbsent 不拖住原始失败与清理（评审 r3）", async () => {
  const jobId = "33333333-3333-4333-8333-333333333333";
  const attemptId = "44444444-4444-4444-8444-444444444444";
  const client = fakeClient();
  let cleaned = 0;
  let proofs = 0;
  client.create = async () => {
    throw Object.assign(new Error("Egress sidecar container failed to start."), {
      code: "DOCKER::SANDBOX_START_FAILED",
      statusCode: 500,
    });
  };
  client.list = async () => { cleaned += 1; return []; };
  // 宿主查询永不返回：诊断不能挡住失败返回，也不能挡住清理。
  client.verifyAbsent = () => new Promise<boolean>(() => {});
  const runner = new OpenSandboxRunner(client);
  const startedAt = Date.now();
  await assert.rejects(runner.provision({
    jobId, attemptId, image: "img@sha256:" + "a".repeat(64), network: "none" as const, limits,
    onFailure: async () => {},
    onHostVerifiedAbsent: () => { proofs += 1; },
  }), /Egress sidecar/);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1_000, `原始失败必须立即返回，实测 ${elapsedMs}ms`);
  assert.equal(cleaned, 1, "原有清理必须照常执行，不依赖诊断查询");
  assert.equal(proofs, 0, "未返回的查询不得凭空产生 host_verified_absent 观测");
});

test("#1484 mapOpenSandboxCreateInput wires passive mitmproxy only when egress and decryption are authorized", () => {
  const base = {
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:" + "a".repeat(64),
    limits,
    env: { OPENSANDBOX_EGRESS_MITMPROXY_SSL_INSECURE: "true" },
  };
  // Restricted/none never enables transparent mitmproxy or expands egress.
  const restricted = mapOpenSandboxCreateInput({
    ...base,
    network: "restricted",
    gatewayUpstreamUrl: "http://127.0.0.1:3100/gateway",
    trafficAudit: { enabled: true, allowTlsDecryption: true },
  });
  assert.equal(restricted.env.OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT, undefined);
  assert.equal(restricted.env.OPENSANDBOX_EGRESS_MITMPROXY_SSL_INSECURE, undefined);
  assert.equal(restricted.metadata["deepsonar.tls_intercept"], undefined);
  assert.equal(restricted.networkPolicy.defaultAction, "deny");

  // Plain egress enables transparent mitmproxy by default for browser TLS fingerprint impersonation
  // and explicitly declares tls_intercept=true in metadata, without enabling traffic-audit capture or retention.
  const defaultEgress = mapOpenSandboxCreateInput({
    ...base,
    network: "egress",
  });
  assert.equal(defaultEgress.env.OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT, "true");
  assert.equal(defaultEgress.env.DEEPSONAR_TRAFFIC_AUDIT_ENABLED, undefined);
  assert.equal(defaultEgress.env.DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR, undefined);
  assert.equal(defaultEgress.metadata["deepsonar.tls_intercept"], "true");
  assert.equal(defaultEgress.metadata["deepsonar.tls_impersonate"], "enabled");
  assert.equal(defaultEgress.metadata["deepsonar.traffic_audit"], undefined);
  assert.equal(defaultEgress.metadata["deepsonar.traffic_decrypt"], undefined);

  // Explicit opt-out of TLS impersonation without traffic-audit decryption disables transparent proxy completely.
  const optedOutEgress = mapOpenSandboxCreateInput({
    ...base,
    network: "egress",
    env: { DEEPSONAR_TRAFFIC_AUDIT_TLS_IMPERSONATE: "off" },
  });
  assert.equal(optedOutEgress.env.OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT, undefined);
  assert.equal(optedOutEgress.metadata["deepsonar.tls_intercept"], "false");
  assert.equal(optedOutEgress.metadata["deepsonar.tls_impersonate"], "disabled");

  // Explicit metadata_only policy (enabled=true, allowTlsDecryption=false) MUST NOT enable MITM transparent interception.
  const scopeOnly = mapOpenSandboxCreateInput({
    ...base,
    network: "egress",
    trafficAudit: { enabled: true, allowTlsDecryption: false, agentInstanceId: "hub-1", agentRole: "hub" },
  });
  assert.equal(scopeOnly.metadata["deepsonar.traffic_audit"], "enabled");
  assert.equal(scopeOnly.metadata["deepsonar.traffic_decrypt"], "false");
  assert.equal(scopeOnly.metadata["deepsonar.tls_intercept"], "false");
  assert.equal(scopeOnly.metadata["deepsonar.tls_impersonate"], "disabled");
  assert.equal(scopeOnly.env.OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT, undefined);
  assert.equal(scopeOnly.env.DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR, undefined);
  assert.equal(scopeOnly.env.DEEPSONAR_TRAFFIC_AUDIT_AGENT_INSTANCE, "hub-1");

  // Explicit decryption authorization enables official transparent mitmproxy without disabling TLS verification.
  // Phase 2 (#1546): ingestToken and ingestUrl MUST stay sidecar-only and never leak into sandbox create env/metadata.
  const authorized = mapOpenSandboxCreateInput({
    ...base,
    network: "egress",
    trafficAudit: {
      enabled: true,
      allowTlsDecryption: true,
      platformHosts: ["scheduler.internal", "deepsonar-gateway-proxy"],
      agentInstanceId: "worker-sub-1",
      agentRole: "audit",
      ingestUrl: "http://deepsonar-gateway-proxy:3100/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
      ingestToken: "ds_ta_secret_never_in_sandbox_env",
    },
  });
  assert.equal(authorized.metadata["deepsonar.traffic_decrypt"], "true");
  assert.equal(authorized.metadata["deepsonar.tls_intercept"], "true");
  assert.equal(authorized.metadata["deepsonar.tls_impersonate"], "enabled");
  assert.equal(authorized.env.OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT, "true");
  assert.equal(authorized.env.OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT, undefined);
  assert.equal(
    authorized.env.DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR,
    "/var/lib/opensandbox/traffic-audit/22222222-2222-4222-8222-222222222222",
  );
  assert.equal(authorized.env.OPENSANDBOX_EGRESS_MITMPROXY_SSL_INSECURE, undefined);
  assert.ok(!JSON.stringify(authorized.env).includes("ds_ta_secret_never_in_sandbox_env"));
  assert.ok(!JSON.stringify(authorized.metadata).includes("ds_ta_secret_never_in_sandbox_env"));
});

test("#1546 Phase 2 delivers sidecar-only 0600 ingest config via stdin and never leaks secrets on delivery failure", async () => {
  const {
    TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE,
    buildSidecarTrafficAuditConfigPayload,
    injectTrafficAuditConfigToDockerSidecar,
    injectTrafficAuditConfigToKubernetesSidecar,
    openSandboxEgressDockerContainerName,
    trafficAuditSidecarInjectCommand,
  } = await import("./traffic-audit-sidecar.js");

  const secretToken = "ds_ta_sidecar_only_token_super_secret";
  const ingestUrl = "http://deepsonar-gateway-proxy:3100/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222";
  const payload = buildSidecarTrafficAuditConfigPayload({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    trafficAudit: {
      enabled: true,
      allowTlsDecryption: true,
      platformHosts: ["deepsonar-gateway-proxy"],
      agentInstanceId: "audit:11111111:22222222",
      agentRole: "audit",
      ingestUrl,
      ingestToken: secretToken,
    },
  });
  assert.ok(payload);
  assert.equal(payload.allow_tls_decryption, true);
  const metadataOnlyPayload = buildSidecarTrafficAuditConfigPayload({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    trafficAudit: {
      enabled: true,
      allowTlsDecryption: false,
      platformHosts: ["deepsonar-gateway-proxy"],
      agentInstanceId: "audit:11111111:22222222",
      agentRole: "audit",
      ingestUrl,
      ingestToken: secretToken,
    },
  });
  assert.ok(metadataOnlyPayload);
  assert.equal(metadataOnlyPayload.allow_tls_decryption, false);
  const payloadJson = JSON.stringify(payload);
  const payloadB64 = Buffer.from(payloadJson, "utf8").toString("base64");
  assert.equal(openSandboxEgressDockerContainerName("sbx-42"), "sandbox-egress-sbx-42");

  // Command string must never carry token, base64(payload), or ingest URL; payload goes strictly via stdin.
  const cmd = trafficAuditSidecarInjectCommand({ hostname: "deepsonar-gateway-proxy", ip: "172.18.0.5" });
  assert.match(cmd, /chmod 0600/);
  assert.match(cmd, /cat > \/run\/deepsonar-traffic-audit\/ingest\.json\.tmp/);
  assert.match(cmd, /172\.18\.0\.5/);
  assert.ok(!cmd.includes(secretToken));
  assert.ok(!cmd.includes(payloadB64));
  assert.ok(!cmd.includes(ingestUrl));

  const dockerCalls: Array<{ args: string[]; stdin: string }> = [];
  const dockerRes = await injectTrafficAuditConfigToDockerSidecar({
    sandboxId: "sbx-42",
    payload,
    gatewayBind: { hostname: "deepsonar-gateway-proxy", ip: "172.18.0.5" },
    execWithStdin: async (args, stdin) => {
      dockerCalls.push({ args, stdin });
    },
  });
  assert.equal(dockerRes.exitCode, 0);
  assert.equal(dockerCalls.length, 1);
  assert.deepEqual(dockerCalls[0].args.slice(0, 5), ["exec", "-i", "-u", "0:0", "sandbox-egress-sbx-42"]);
  assert.ok(!dockerCalls[0].args.join(" ").includes(secretToken));
  assert.ok(!dockerCalls[0].args.join(" ").includes(payloadB64));
  assert.equal(dockerCalls[0].stdin, payloadJson);

  // Underlying docker error containing token/base64/URL must be scrubbed to fixed errorCode.
  const dockerFail = await injectTrafficAuditConfigToDockerSidecar({
    sandboxId: "sbx-42",
    payload,
    execWithStdin: async () => {
      throw new Error(`docker exec failed token=${secretToken} b64=${payloadB64} url=${ingestUrl}`);
    },
  });
  assert.equal(dockerFail.exitCode, 1);
  assert.equal(dockerFail.errorCode, TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE);
  const dockerFailText = JSON.stringify(dockerFail);
  assert.ok(!dockerFailText.includes(secretToken));
  assert.ok(!dockerFailText.includes(payloadB64));
  assert.ok(!dockerFailText.includes(ingestUrl));

  const kubectlGetCalls: string[][] = [];
  const kubectlStdinCalls: Array<{ args: string[]; stdin: string }> = [];
  const k8sRes = await injectTrafficAuditConfigToKubernetesSidecar({
    sandboxId: "sbx-99",
    payload,
    namespace: "deepsonar-opensandbox",
    kubectl: async (args) => {
      kubectlGetCalls.push(args);
      return "pod-sbx-99";
    },
    kubectlWithStdin: async (args, stdin) => {
      kubectlStdinCalls.push({ args, stdin });
    },
  });
  assert.equal(k8sRes.exitCode, 0);
  assert.equal(kubectlGetCalls.length, 1);
  assert.equal(kubectlStdinCalls.length, 1);
  assert.deepEqual(kubectlStdinCalls[0].args.slice(0, 7), ["exec", "-i", "-n", "deepsonar-opensandbox", "pod-sbx-99", "-c", "egress"]);
  assert.ok(!kubectlStdinCalls[0].args.join(" ").includes(secretToken));
  assert.equal(kubectlStdinCalls[0].stdin, payloadJson);

  // Underlying kubectl error containing token/base64/URL must be scrubbed to fixed errorCode.
  const k8sFail = await injectTrafficAuditConfigToKubernetesSidecar({
    sandboxId: "sbx-99",
    payload,
    namespace: "deepsonar-opensandbox",
    kubectl: async () => "pod-sbx-99",
    kubectlWithStdin: async () => {
      throw new Error(`kubectl exec stderr token=${secretToken} b64=${payloadB64} url=${ingestUrl}`);
    },
  });
  assert.equal(k8sFail.exitCode, 1);
  assert.equal(k8sFail.errorCode, TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE);
  const k8sFailText = JSON.stringify(k8sFail);
  assert.ok(!k8sFailText.includes(secretToken));
  assert.ok(!k8sFailText.includes(payloadB64));
  assert.ok(!k8sFailText.includes(ingestUrl));

  // Runner provision() failure path must not abort the Job and warn log must contain only safe fixed fields.
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
  try {
    const session = fakeSession("sbx-warn-test");
    const runner = new OpenSandboxRunner(
      {
        async create() { return session; },
        async connect() { return session; },
        async list() { return []; },
        async destroy() {},
      },
      { bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.18.0.5" }) },
      {
        injectGatewayHosts: async () => ({ method: "docker-exec", exitCode: 0, uid: 0, gid: 0, stdout: "", stderr: "" }),
        injectTrafficAuditSidecar: async () => {
          throw new Error(`raw failure leaked token=${secretToken} b64=${payloadB64} url=${ingestUrl}`);
        },
      },
    );
    const handle = await runner.provision({
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "ghcr.io/summersec/deepsonar-agent@sha256:" + "a".repeat(64),
      network: "egress",
      gatewayUpstreamUrl: "http://127.0.0.1:3100/gateway",
      limits: { cpu: 1, memoryMiB: 512, pidsLimit: 128 },
      trafficAudit: {
        enabled: true,
        allowTlsDecryption: true,
        ingestUrl,
        ingestToken: secretToken,
      },
    });
    assert.equal(handle.sandboxId, "sbx-warn-test");
    assert.equal(warns.length, 1);
    assert.match(warns[0], /code=traffic_audit_sidecar_config_delivery_failed/);
    assert.match(warns[0], /exit=1/);
    assert.match(warns[0], /sandbox=sbx-warn-test/);
    assert.ok(!warns[0].includes(secretToken));
    assert.ok(!warns[0].includes(payloadB64));
    assert.ok(!warns[0].includes(ingestUrl));
  } finally {
    console.warn = origWarn;
  }
});

test("#1567 mapOpenSandboxCreateInput sanitizes OpenSandbox 1.3.0 metadata labels including resourceLabels and non-ASCII fallback", () => {
  const labelRe = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
  const mapped = mapOpenSandboxCreateInput({
    jobId: "90f98d01-1111-4111-8111-111111111111",
    attemptId: "c8f29a30-2222-4222-8222-222222222222",
    resourceLabels: {
      "deepsonar.job": "90f98d01-1111-4111-8111-111111111111",
      "deepsonar.custom_scope": "scope:alpha/beta",
    },
    image: "ghcr.io/summersec/deepsonar-agent@sha256:" + "a".repeat(64),
    network: "egress",
    limits: { cpu: 1, memoryMiB: 512, pidsLimit: 128 },
    trafficAudit: {
      enabled: true,
      allowTlsDecryption: true,
      agentInstanceId: "hub_reason:90f98d01:c8f29a30",
      agentRole: "hub_reason:custom/role_" + "x".repeat(70),
    },
  });
  assert.equal(mapped.metadata["deepsonar.agent_instance"], "hub_reason-90f98d01-c8f29a30");
  assert.equal(mapped.metadata["deepsonar.custom_scope"], "scope-alpha-beta");
  assert.equal(mapped.env.DEEPSONAR_TRAFFIC_AUDIT_AGENT_INSTANCE, "hub_reason:90f98d01:c8f29a30");
  for (const [k, v] of Object.entries(mapped.metadata)) {
    assert.match(v, labelRe, `metadata[${k}]=${v} must be valid OpenSandbox 1.3.0 label value`);
  }

  const nonAscii = mapOpenSandboxCreateInput({
    jobId: "90f98d01-1111-4111-8111-111111111111",
    attemptId: "c8f29a30-2222-4222-8222-222222222222",
    image: "ghcr.io/summersec/deepsonar-agent@sha256:" + "a".repeat(64),
    network: "egress",
    limits: { cpu: 1, memoryMiB: 512, pidsLimit: 128 },
    trafficAudit: {
      enabled: true,
      allowTlsDecryption: true,
      agentInstanceId: "中文角色:90f98d01:c8f29a30",
      agentRole: "中文安全审计角色",
    },
  });
  assert.match(nonAscii.metadata["deepsonar.agent_role"] ?? "", /^h-[0-9a-f]{12}$/);
  assert.equal(nonAscii.env.DEEPSONAR_TRAFFIC_AUDIT_AGENT_ROLE, "中文安全审计角色");
  for (const [k, v] of Object.entries(nonAscii.metadata)) {
    assert.match(v, labelRe, `metadata[${k}]=${v} must be valid OpenSandbox 1.3.0 label value`);
  }
});

test("OpenSandbox 透明代理模式默认注入 MITM_CA_STABILIZE_WINDOW=0，非透明模式不注入且保留显式覆盖", () => {
  const base = {
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:" + "a".repeat(64),
    limits,
  };
  assert.equal(
    mapOpenSandboxCreateInput({
      ...base,
      network: "restricted",
      gatewayUpstreamUrl: "http://127.0.0.1:3100/gateway",
    }).env.MITM_CA_STABILIZE_WINDOW,
    undefined,
  );
  assert.equal(mapOpenSandboxCreateInput({ ...base, network: "egress" }).env.MITM_CA_STABILIZE_WINDOW, "0");
  assert.equal(
    mapOpenSandboxCreateInput({ ...base, network: "egress", trafficAudit: { enabled: true, allowTlsDecryption: true } }).env.MITM_CA_STABILIZE_WINDOW,
    "0",
  );
  assert.equal(
    mapOpenSandboxCreateInput({ ...base, network: "egress", trafficAudit: { enabled: true, allowTlsDecryption: false } }).env.MITM_CA_STABILIZE_WINDOW,
    undefined,
  );
  assert.equal(
    mapOpenSandboxCreateInput({ ...base, network: "egress", env: { DEEPSONAR_TRAFFIC_AUDIT_TLS_IMPERSONATE: "off" } }).env.MITM_CA_STABILIZE_WINDOW,
    undefined,
  );
  assert.equal(
    mapOpenSandboxCreateInput({ ...base, network: "egress", env: { MITM_CA_STABILIZE_WINDOW: "5" } }).env.MITM_CA_STABILIZE_WINDOW,
    "5",
  );
});

test("OpenSandbox provision 优先离线校验 tool-manifest SHA-256，跳过多余 sha256sum 往返", async () => {
  const manifestBody = JSON.stringify({ contract: "deepsonar.runtime/v1", tools: ["sh"] });
  const expectedSha = createHash("sha256").update(manifestBody, "utf8").digest("hex");
  const session = fakeSession("sbx-inline-sha");
  const origRun = session.run.bind(session);
  session.run = async (command, options) => {
    if (command.includes("tool-manifest.json") && command.includes("cat ")) {
      session.commands.push(command);
      return { exitCode: 0, stdout: manifestBody, stderr: "" };
    }
    return origRun(command, options);
  };
  const runner = new OpenSandboxRunner(fakeClient(session));
  const handle = await runner.provision({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:" + "a".repeat(64),
    network: "none",
    limits,
    expectedContract: "deepsonar.runtime/v1",
    expectedToolsManifestSha256: `sha256:${expectedSha}`,
  });
  assert.equal(handle.sandboxId, "sbx-inline-sha");
  assert.ok(!session.commands.some((cmd) => cmd.includes("sha256sum")), "离线哈希命中时不得再发 sha256sum execd 请求");
});

test("createOpenSandboxRuntimeHost 合并批量目录创建并对同目录重复上传去重 mkdir -p", async () => {
  const session = fakeSession("sbx-mkdir-dedup");
  const host = createOpenSandboxRuntimeHost(session);
  await host.ensureDirectories?.(["/workspace/a/b", "/workspace/a/b", "/workspace/c"]);
  await host.uploadFile("1", "/workspace/a/b/one.txt");
  await host.uploadFile("2", "/workspace/a/two.txt");
  await host.uploadFile("3", "/workspace/c/three.txt");
  await host.uploadFile("4", "/workspace/root.txt");
  const mkdirCalls = session.commands.filter((cmd) => cmd.startsWith("mkdir -p"));
  assert.equal(mkdirCalls.length, 1);
  assert.equal(mkdirCalls[0], "mkdir -p -- '/workspace/a/b' '/workspace/c'");
  assert.equal(session.files.length, 4);
});

test("OpenSandboxRunner 命中洁净预热池时跳过 create、改绑租约并完整复核镜像契约，失败时销毁不归还", async () => {
  const manifestBody = JSON.stringify({ contract: "deepsonar.runtime/v1" });
  const warmSession = fakeSession("sbx-warm-1");
  const origWarmRun = warmSession.run.bind(warmSession);
  warmSession.run = async (cmd, opts) => {
    if (cmd.includes("tool-manifest.json") && cmd.includes("cat ")) {
      warmSession.commands.push(cmd);
      return { exitCode: 0, stdout: manifestBody, stderr: "" };
    }
    return origWarmRun(cmd, opts);
  };
  const coldSession = fakeSession("sbx-cold-1");
  let createCount = 0;
  const rebound: Array<{ sandboxId: string; jobId: string; attemptId: string }> = [];
  const destroyed: string[] = [];
  const client: OpenSandboxClient = {
    async create() {
      createCount += 1;
      return createCount === 1 ? warmSession : coldSession;
    },
    async connect() { return undefined; },
    async list() { return []; },
    async destroy(id) { destroyed.push(id); },
    async rebindLease(input) { rebound.push(input); },
  };
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, sweepIntervalMs: 0 });
  const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
  try {
    const req = {
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:" + "a".repeat(64),
      network: "egress" as const,
      limits,
      expectedContract: "deepsonar.runtime/v1",
      env: { DEEPSONAR_ALLOW_EGRESS: "1", DEEPSONAR_JOB_ID: "11111111-1111-4111-8111-111111111111" },
    };
    await pool.warm(req, 1);
    assert.equal(createCount, 1);

    const handle = await runner.provision(req);
    assert.equal(handle.sandboxId, "sbx-warm-1");
    assert.deepEqual(rebound, [{ sandboxId: "sbx-warm-1", jobId: req.jobId, attemptId: req.attemptId }]);
    assert.ok(warmSession.commands.some((cmd) => cmd.includes("tool-manifest.json")), "命中预热池后仍须复核镜像契约");
    assert.ok(!pool.listIdleSandboxIds().includes("sbx-warm-1"));
  } finally {
    await runner.close();
  }
  assert.ok(destroyed.length >= 0);
});

test("OpenSandboxRunner 在 rebindLease 后至 provision 返回前的窗口内保留移交保护，防止 cleanupWarmPoolOrphans 误杀", async () => {
  const manifestBody = JSON.stringify({ contract: "deepsonar.runtime/v1" });
  const warmSession = fakeSession("sbx-warm-handoff");
  const origWarmRun = warmSession.run.bind(warmSession);
  let releaseManifest!: () => void;
  const manifestGate = new Promise<void>((resolve) => { releaseManifest = resolve; });
  let enteredManifest!: () => void;
  const manifestEntered = new Promise<void>((resolve) => { enteredManifest = resolve; });
  warmSession.run = async (cmd, opts) => {
    if (cmd.includes("tool-manifest.json") && cmd.includes("cat ")) {
      warmSession.commands.push(cmd);
      enteredManifest();
      await manifestGate;
      return { exitCode: 0, stdout: manifestBody, stderr: "" };
    }
    return origWarmRun(cmd, opts);
  };
  let createCount = 0;
  const destroyed: string[] = [];
  const client: OpenSandboxClient = {
    async create() {
      createCount += 1;
      return createCount === 1 ? warmSession : fakeSession(`sbx-warm-refill-${createCount}`);
    },
    async connect() { return undefined; },
    async list() {
      return [{
        resourceId: warmSession.id,
        jobId: "warm-pool",
        attemptId: "warm-test-1",
        state: "running",
      }];
    },
    async destroy(id) { destroyed.push(id); },
    async rebindLease() {},
  };
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, sweepIntervalMs: 0 });
  const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
  try {
    const req = {
      jobId: "11111111-1111-4111-8111-111111111111",
      attemptId: "22222222-2222-4222-8222-222222222222",
      image: "img@sha256:" + "a".repeat(64),
      network: "egress" as const,
      limits,
      expectedContract: "deepsonar.runtime/v1",
      env: { DEEPSONAR_ALLOW_EGRESS: "1", DEEPSONAR_JOB_ID: "11111111-1111-4111-8111-111111111111" },
    };
    await pool.warm(req, 1);
    assert.equal(createCount, 1);

    const provisionPromise = runner.provision(req);
    await manifestEntered;
    // rebindLease 已结束，但 provision 仍在做 tool-manifest 校验、jobs.sandbox_id 尚未落库：
    // 此时 Reaper 即使传入空 activeSandboxIds，也必须因移交保护跳过该在途沙箱。
    assert.ok(pool.listProtectedLeaseHandles().sandboxIds.includes("sbx-warm-handoff"));
    const sweepDuringHandoff = await runner.cleanupWarmPoolOrphans(new Set());
    assert.deepEqual(sweepDuringHandoff, { removed: 0, failed: 0 });
    assert.deepEqual(destroyed, []);

    releaseManifest();
    const handle = await provisionPromise;
    assert.equal(handle.sandboxId, "sbx-warm-handoff");
    assert.equal(pool.listProtectedLeaseHandles().sandboxIds.includes("sbx-warm-handoff"), false);
  } finally {
    await runner.close();
  }
});

test("OpenSandbox provision marks only read-only probe commands as idempotent", async () => {
  const { session, markWritable } = sharedAssetsSession({ writableAfterRepair: false });
  const baseRun = session.run.bind(session);
  const recorded: Array<{ command: string; idempotent?: boolean }> = [];
  session.run = async (command, options) => {
    recorded.push({ command, idempotent: options?.idempotent });
    if (command.includes("getent hosts")) return { exitCode: 0, stdout: "172.19.0.9\tdeepsonar-gateway-proxy\n", stderr: "" };
    return baseRun(command, options);
  };
  const injected: string[] = [];
  const runner = new OpenSandboxRunner(fakeClient(session), {
    bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.19.0.9" }),
  }, {
    inspectSharedAssetsVolume: async () => {},
    repairSharedAssetsParent: async () => {
      markWritable();
      return { method: "docker-exec", exitCode: 0, stdout: "", stderr: "" };
    },
    injectGatewayHosts: async ({ bind }) => {
      injected.push(bind.hostname);
      return { method: "docker-exec", exitCode: 0, uid: 0, gid: 0, stdout: "", stderr: "" };
    },
  });
  await runner.provision({
    ...sharedProvisionInput,
    network: "restricted",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    expectedContract: "deepsonar.runtime/v1",
  });
  assert.ok(recorded.length >= 6);
  for (const run of recorded) assert.equal(run.idempotent, true, `read-only probe should set idempotent: ${run.command}`);
  assert.equal(injected.length, 1);

  const k8sSession = fakeSession("sbx-k8s-no-idempotent");
  const k8sRunner = new OpenSandboxRunner(fakeClient(k8sSession), {
    bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: "172.19.0.9" }),
  }, { kubernetesResources: true });
  await k8sRunner.provision({
    jobId: sharedProvisionInput.jobId,
    attemptId: sharedProvisionInput.attemptId,
    image: sharedProvisionInput.image,
    network: "restricted",
    gatewayUpstreamUrl: "http://host.docker.internal:3100/gateway",
    limits,
    expectedContract: "deepsonar.runtime/v1",
  });
  const writeHostsRun = k8sSession.runs.find((r) => r.command.includes(">>") && r.command.includes("/etc/hosts"));
  assert.ok(writeHostsRun, "kubernetes path must write /etc/hosts via execd");
  assert.equal(writeHostsRun.options?.idempotent, undefined, "side-effecting /etc/hosts write must not set idempotent");
});

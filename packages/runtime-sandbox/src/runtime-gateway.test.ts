import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { isNoSuchContainerError } from "./runtime-docker.js";
import {
  GATEWAY_NETWORK,
  GATEWAY_PROXY,
  GATEWAY_PROXY_REVISION,
  GATEWAY_PROXY_SCRIPT,
  RESTRICTED_NETWORK,
  gatewayUpstreamHash,
  gatewayUpstreamSocketFromEnv,
  bindGatewayProxyToOpenSandboxNetwork,
  ensureGatewayProxy,
  isNetworkEndpointAlreadyExistsError,
  isValidIpv4,
  resetManagedGatewayStateForTests,
  setGatewayDockerForTests,
} from "./runtime-gateway.js";

const UPSTREAM = "http://127.0.0.1:3100/gateway";
const IMAGE = `img@sha256:${"a".repeat(64)}`;
const UPSTREAM_HASH = createHash("sha256").update(UPSTREAM).digest("hex").slice(0, 16);
const MANAGED_NETS = {
  [GATEWAY_NETWORK]: { Internal: false, Driver: "bridge", Labels: { "deepsonar.managed": "true" } },
  [RESTRICTED_NETWORK]: { Internal: true, Driver: "bridge", Labels: { "deepsonar.managed": "true" } },
} as const;

type LiveGateway = {
  id: string;
  managed?: string;
  upstreamHash?: string;
  revision?: string;
  createOwner?: string;
  running?: string;
  status?: string;
  networks?: Record<string, { IPAddress?: string }>;
};

function defaultNetworks(): Record<string, { IPAddress?: string }> {
  return {
    [GATEWAY_NETWORK]: { IPAddress: "172.18.0.2" },
    [RESTRICTED_NETWORK]: { IPAddress: "172.19.0.2" },
  };
}

function createGatewayDockerFake(input: {
  live: () => LiveGateway | null;
  onCreate?: () => string;
  inspectError?: (id: string) => Error | null;
}) {
  const calls: string[][] = [];
  const docker = async (...args: string[]) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === "ps") return input.live()?.id ?? "";
    if (cmd === "inspect") {
      const format = args[2] ?? "";
      const target = args.at(-1) ?? "";
      if (target.startsWith("sandbox-egress-")) {
        if (format.includes("json .NetworkSettings.Networks")) {
          return JSON.stringify({ "sandbox-egress-net": { IPAddress: "172.20.0.5" } });
        }
        return target;
      }
      if (target.startsWith("sandbox-")) {
        if (format.includes("NetworkMode")) return "bridge";
        if (format.includes("json .NetworkSettings.Networks")) {
          return JSON.stringify({ "sandbox-egress-net": { IPAddress: "172.20.0.5" } });
        }
        return target;
      }
      const injected = input.inspectError?.(target);
      if (injected) throw injected;
      const live = input.live();
      if (!live || (target !== live.id && target !== GATEWAY_PROXY)) {
        throw new Error(`Error: No such object: ${target}`);
      }
      if (format.includes("json .NetworkSettings.Networks")) return JSON.stringify(live.networks ?? defaultNetworks());
      if (format.includes("deepsonar.managed")) {
        return [
          live.managed ?? "true",
          live.upstreamHash ?? UPSTREAM_HASH,
          live.revision ?? GATEWAY_PROXY_REVISION,
          live.createOwner ?? "owner",
          live.running ?? "true",
          live.status ?? "running",
        ].join("|");
      }
      if (format === "{{.Id}}") return live.id;
      throw new Error(`unexpected inspect format ${format}`);
    }
    if (cmd === "exec" || cmd === "start" || cmd === "rm") return "";
    if (cmd === "network" && args[1] === "connect") {
      const networkName = args[2] === "--alias" ? args[4] : args[2];
      const live = input.live();
      if (live && networkName) {
        live.networks = { ...(live.networks ?? defaultNetworks()), [networkName]: { IPAddress: "172.20.0.8" } };
      }
      return "";
    }
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  const dockerTimed = async (_timeoutMs: number, args: string[]) => {
    calls.push(["run", ...args]);
    const created = input.onCreate?.();
    if (!created) throw new Error("unexpected docker run");
    return created;
  };
  const dockerApiJson = async (pathname: string) => {
    const name = decodeURIComponent(pathname.replace(/^\/networks\//, ""));
    const net = MANAGED_NETS[name as keyof typeof MANAGED_NETS];
    if (net) return net;
    throw new Error(`unexpected docker API ${pathname}`);
  };
  return { docker, dockerTimed, dockerApiJson, calls };
}

function countPs(calls: string[][]): number {
  return calls.filter((args) => args[0] === "ps").length;
}

function countCreates(calls: string[][]): number {
  return calls.filter((args) => args[0] === "run" && args[1] === "run").length;
}

test("Docker missing-container matcher accepts no such object", () => {
  assert.equal(isNoSuchContainerError(new Error("Error: No such object: abc")), true);
  assert.equal(isNoSuchContainerError(new Error("Error response from daemon: No such container: abc")), true);
  assert.equal(isNoSuchContainerError(new Error("permission denied")), false);
});

test.describe("managed gateway stale cache rediscovery", { concurrency: 1 }, () => {
  test.afterEach(() => {
    resetManagedGatewayStateForTests();
  });

  test("ensureGatewayProxy rediscovers a rebuilt sidecar with the same revision", async () => {
    let live: LiveGateway = { id: "old-gateway" };
    const fake = createGatewayDockerFake({ live: () => live });
    setGatewayDockerForTests(fake);
    const first = await ensureGatewayProxy(UPSTREAM, IMAGE);
    assert.equal(first.restrictedIp, "172.19.0.2");
    assert.equal(countCreates(fake.calls), 0);
    live = { id: "new-gateway", networks: {
      [GATEWAY_NETWORK]: { IPAddress: "172.18.0.9" },
      [RESTRICTED_NETWORK]: { IPAddress: "172.19.0.9" },
    } };
    const second = await ensureGatewayProxy(UPSTREAM, IMAGE);
    assert.equal(second.restrictedIp, "172.19.0.9");
    assert.equal(second.gatewayIp, "172.18.0.9");
    assert.ok(countPs(fake.calls) >= 2);
    assert.equal(countCreates(fake.calls), 0);
  });

  test("ensureGatewayProxy replaces a rebuilt sidecar whose revision is stale", async () => {
    let live: LiveGateway | null = { id: "old-gateway" };
    const fake = createGatewayDockerFake({
      live: () => live,
      onCreate: () => {
        live = {
          id: "created-gateway",
          revision: GATEWAY_PROXY_REVISION,
          upstreamHash: UPSTREAM_HASH,
          networks: {
            [GATEWAY_NETWORK]: { IPAddress: "172.18.0.11" },
            [RESTRICTED_NETWORK]: { IPAddress: "172.19.0.11" },
          },
        };
        return "created-gateway";
      },
    });
    setGatewayDockerForTests(fake);
    await ensureGatewayProxy(UPSTREAM, IMAGE);
    live = { id: "rebuilt-legacy", revision: "legacy", upstreamHash: UPSTREAM_HASH };
    const second = await ensureGatewayProxy(UPSTREAM, IMAGE);
    assert.equal(second.restrictedIp, "172.19.0.11");
    assert.equal(countCreates(fake.calls), 1);
    assert.ok(fake.calls.some((args) => args[0] === "rm" && args.includes("rebuilt-legacy")));
  });

  test("concurrent stale-cache callers share one rediscovery", async () => {
    let live: LiveGateway = { id: "old-gateway" };
    const fake = createGatewayDockerFake({ live: () => live });
    setGatewayDockerForTests(fake);
    await ensureGatewayProxy(UPSTREAM, IMAGE);
    const psBeforeRebuild = countPs(fake.calls);
    live = { id: "new-gateway" };
    const [a, b] = await Promise.all([
      ensureGatewayProxy(UPSTREAM, IMAGE),
      ensureGatewayProxy(UPSTREAM, IMAGE),
    ]);
    assert.equal(a.restrictedIp, b.restrictedIp);
    assert.equal(countPs(fake.calls) - psBeforeRebuild, 1);
    assert.equal(countCreates(fake.calls), 0);
  });

  test("ensureGatewayProxy does not rediscover on unrelated inspect errors", async () => {
    const live: LiveGateway = { id: "old-gateway" };
    let failCached = false;
    const fake = createGatewayDockerFake({
      live: () => live,
      inspectError: (id) => (failCached && id === "old-gateway" ? new Error("permission denied") : null),
    });
    setGatewayDockerForTests(fake);
    await ensureGatewayProxy(UPSTREAM, IMAGE);
    const psAfterFirst = countPs(fake.calls);
    failCached = true;
    await assert.rejects(() => ensureGatewayProxy(UPSTREAM, IMAGE), /permission denied/);
    assert.equal(countPs(fake.calls), psAfterFirst);
  });

  test("bind after gateway rebuild attaches the rediscovered sidecar", async () => {
    let live: LiveGateway = { id: "old-gateway" };
    const fake = createGatewayDockerFake({ live: () => live });
    setGatewayDockerForTests(fake);
    await bindGatewayProxyToOpenSandboxNetwork({
      sandboxId: "sbx-1",
      upstreamUrl: UPSTREAM,
      image: IMAGE,
    });
    live = { id: "new-gateway" };
    const bind = await bindGatewayProxyToOpenSandboxNetwork({
      sandboxId: "sbx-2",
      upstreamUrl: UPSTREAM,
      image: IMAGE,
    });
    assert.deepEqual(bind, { hostname: GATEWAY_PROXY, ip: "172.20.0.8" });
    assert.equal(countCreates(fake.calls), 0);
  });

  test("#1783 concurrent bridge connect hitting endpoint already exists re-verifies proxy identity and valid IPv4", async () => {
    assert.equal(isValidIpv4("172.17.0.3"), true);
    assert.equal(isValidIpv4("256.0.0.1"), false);
    assert.equal(isValidIpv4("::1"), false);
    assert.equal(isValidIpv4(""), false);
    assert.equal(
      isNetworkEndpointAlreadyExistsError(
        new Error("Error response from daemon: endpoint with name deepsonar-gateway-proxy already exists in network bridge"),
      ),
      true,
    );
    assert.equal(isNetworkEndpointAlreadyExistsError(new Error("Error response from daemon: network bridge not found")), false);

    // 1) 并发竞态：两条绑定同时在初次 inspect 时未看到 bridge，第一条抢先连上；
    //    第二条带别名连接失败，普通连接报 endpoint already exists，复核同一容器 ID 且 IPv4 有效后复用绑定。
    const proxyId = "gateway-race-id-1783";
    let live: LiveGateway = { id: proxyId, networks: defaultNetworks() };
    let bridgeConnected = false;
    let firstConnectSeen = false;
    let releaseFirstInspect!: () => void;
    const bothInspectedBeforeConnect = new Promise<void>((resolve) => {
      releaseFirstInspect = resolve;
    });
    let initialProxyNetInspects = 0;

    const baseFake = createGatewayDockerFake({ live: () => live });
    const raceDocker = async (...args: string[]): Promise<string> => {
      const [cmd] = args;
      if (cmd === "inspect") {
        const format = args[2] ?? "";
        const target = args.at(-1) ?? "";
        if (target.startsWith("sandbox-egress-")) {
          if (format.includes("json .NetworkSettings.Networks")) {
            return JSON.stringify({ bridge: { IPAddress: "172.17.0.5" } });
          }
          return target;
        }
        if (target === proxyId && format.includes("json .NetworkSettings.Networks") && !bridgeConnected) {
          initialProxyNetInspects += 1;
          const snapshot = JSON.stringify(live.networks ?? defaultNetworks());
          if (initialProxyNetInspects === 2) releaseFirstInspect();
          if (initialProxyNetInspects <= 2) await bothInspectedBeforeConnect;
          return snapshot;
        }
      }
      if (cmd === "network" && args[1] === "connect") {
        const hasAlias = args[2] === "--alias";
        if (hasAlias) {
          throw new Error("Error response from daemon: network-scoped alias is supported only for containers in user defined networks");
        }
        if (!firstConnectSeen) {
          firstConnectSeen = true;
          bridgeConnected = true;
          live.networks = { ...(live.networks ?? defaultNetworks()), bridge: { IPAddress: "172.17.0.9" } };
          return "";
        }
        throw new Error(`Error response from daemon: endpoint with name ${GATEWAY_PROXY} already exists in network bridge`);
      }
      return baseFake.docker(...args);
    };

    setGatewayDockerForTests({
      docker: baseFake.docker,
      dockerTimed: baseFake.dockerTimed,
      dockerApiJson: baseFake.dockerApiJson,
    });
    // 预热托管 Gateway 缓存，复现生产中两个并发 Job 同时进入 bridge 网络绑定阶段的竞态。
    await ensureGatewayProxy(UPSTREAM, IMAGE);

    setGatewayDockerForTests({
      docker: raceDocker,
      dockerTimed: baseFake.dockerTimed,
      dockerApiJson: baseFake.dockerApiJson,
    });
    const [a, b] = await Promise.all([
      bindGatewayProxyToOpenSandboxNetwork({ sandboxId: "sbx-race-1", upstreamUrl: UPSTREAM, image: IMAGE }),
      bindGatewayProxyToOpenSandboxNetwork({ sandboxId: "sbx-race-2", upstreamUrl: UPSTREAM, image: IMAGE }),
    ]);
    assert.deepEqual(a, { hostname: GATEWAY_PROXY, ip: "172.17.0.9" });
    assert.deepEqual(b, { hostname: GATEWAY_PROXY, ip: "172.17.0.9" });
  });

  test("#1783 endpoint already exists fails closed on replaced container identity, missing/invalid IPv4, or unrelated connect error", async () => {
    const scenarios = [
      {
        name: "different container owns GATEWAY_PROXY name",
        onPlainConnect: (state: { live: LiveGateway }) => {
          state.live = {
            id: "different-container-id-9999",
            networks: { ...defaultNetworks(), bridge: { IPAddress: "172.17.0.9" } },
          };
          throw new Error(`Error response from daemon: endpoint with name ${GATEWAY_PROXY} already exists in network bridge`);
        },
        expectError: /container identity changed/,
      },
      {
        name: "same container lacks IPv4 on bridge",
        onPlainConnect: (state: { live: LiveGateway }) => {
          state.live.networks = { ...defaultNetworks(), bridge: { IPAddress: "" } };
          throw new Error(`Error response from daemon: endpoint with name ${GATEWAY_PROXY} already exists in network bridge`);
        },
        expectError: /no valid IPv4/,
      },
      {
        name: "same container only has non-IPv4 address on bridge",
        onPlainConnect: (state: { live: LiveGateway }) => {
          state.live.networks = { ...defaultNetworks(), bridge: { IPAddress: "fd00::2" } };
          throw new Error(`Error response from daemon: endpoint with name ${GATEWAY_PROXY} already exists in network bridge`);
        },
        expectError: /no valid IPv4/,
      },
      {
        name: "unrelated docker network connect error is not swallowed",
        onPlainConnect: () => {
          throw new Error("Error response from daemon: network bridge not found");
        },
        expectError: /network bridge not found/,
      },
    ];

    for (const scenario of scenarios) {
      resetManagedGatewayStateForTests();
      const state: { live: LiveGateway } = {
        live: { id: "expected-gateway-id-1783", networks: defaultNetworks() },
      };
      const baseFake = createGatewayDockerFake({ live: () => state.live });
      setGatewayDockerForTests({
        docker: async (...args: string[]) => {
          const [cmd] = args;
          if (cmd === "inspect" && (args.at(-1) ?? "").startsWith("sandbox-egress-")) {
            if ((args[2] ?? "").includes("json .NetworkSettings.Networks")) {
              return JSON.stringify({ bridge: { IPAddress: "172.17.0.5" } });
            }
            return args.at(-1) ?? "";
          }
          if (cmd === "network" && args[1] === "connect") {
            if (args[2] === "--alias") throw new Error("network-scoped alias unsupported on bridge");
            scenario.onPlainConnect(state);
          }
          return baseFake.docker(...args);
        },
        dockerTimed: baseFake.dockerTimed,
        dockerApiJson: baseFake.dockerApiJson,
      });
      await assert.rejects(
        () => bindGatewayProxyToOpenSandboxNetwork({
          sandboxId: `sbx-neg-${scenario.name.slice(0, 6)}`,
          upstreamUrl: UPSTREAM,
          image: IMAGE,
        }),
        scenario.expectError,
        scenario.name,
      );
    }
  });
});

test("#685 upstream socket env parsing keeps URL mode by default and validates input", () => {
  assert.equal(gatewayUpstreamSocketFromEnv({}), null);
  assert.equal(gatewayUpstreamSocketFromEnv({ DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "  " }), null);
  assert.deepEqual(
    gatewayUpstreamSocketFromEnv({ DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "deepsonar-gateway-upstream" }),
    { volume: "deepsonar-gateway-upstream", dir: "/run/deepsonar-gateway" },
  );
  assert.deepEqual(
    gatewayUpstreamSocketFromEnv({ DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "v1", DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_DIR: "/run/x/" }),
    { volume: "v1", dir: "/run/x" },
  );
  assert.throws(() => gatewayUpstreamSocketFromEnv({ DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "/host/path" }), /合法卷名/);
  assert.throws(() => gatewayUpstreamSocketFromEnv({ DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "v:ro" }), /合法卷名/);
  assert.throws(
    () => gatewayUpstreamSocketFromEnv({ DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "v", DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_DIR: "/run/../etc" }),
    /绝对路径/,
  );
  // URL-only hash is unchanged so host-mode proxies are not churned by the upgrade.
  assert.equal(gatewayUpstreamHash(UPSTREAM, null), UPSTREAM_HASH);
  assert.notEqual(gatewayUpstreamHash(UPSTREAM, { volume: "v", dir: "/run/deepsonar-gateway" }), UPSTREAM_HASH);
});

test.describe("#685 socket upstream proxy creation", { concurrency: 1 }, () => {
  test.afterEach(() => {
    resetManagedGatewayStateForTests();
  });

  test("socket mode mounts the upstream volume read-only and joins no business network", async () => {
    const socket = { volume: "deepsonar-gateway-upstream", dir: "/run/deepsonar-gateway" };
    // An existing URL-mode proxy (pre-#685 label) must be replaced, not reused.
    let live: LiveGateway | null = { id: "url-mode-gateway" };
    const fake = createGatewayDockerFake({
      live: () => live,
      onCreate: () => {
        live = { id: "socket-gateway", upstreamHash: gatewayUpstreamHash("http://scheduler:3100/gateway", socket) };
        return "socket-gateway";
      },
    });
    setGatewayDockerForTests(fake);
    await ensureGatewayProxy("http://scheduler:3100/gateway", IMAGE, { upstreamSocket: socket });
    assert.ok(fake.calls.some((args) => args[0] === "rm" && args.includes("url-mode-gateway")));
    const run = fake.calls.find((args) => args[0] === "run" && args[1] === "run");
    assert.ok(run, "proxy must be recreated");
    assert.ok(run!.includes("deepsonar-gateway-upstream:/run/deepsonar-gateway:ro"));
    assert.ok(run!.includes("DEEPSONAR_GATEWAY_UPSTREAM_SOCKET=/run/deepsonar-gateway/scheduler.sock"));
    const networks = run!.flatMap((arg, i) => (arg === "--network" ? [run![i + 1]] : []));
    assert.deepEqual(networks, [GATEWAY_NETWORK]);
    const connected = fake.calls.filter((args) => args[0] === "network" && args[1] === "connect").map((args) => args.at(-2));
    assert.ok(connected.every((name) => name === RESTRICTED_NETWORK || name === GATEWAY_NETWORK), connected.join(","));
  });

  test("socket mode rejects https upstream URLs", async () => {
    const fake = createGatewayDockerFake({ live: () => null });
    setGatewayDockerForTests(fake);
    await assert.rejects(
      ensureGatewayProxy("https://scheduler:3100/gateway", IMAGE, { upstreamSocket: { volume: "v", dir: "/run/deepsonar-gateway" } }),
      /只支持 http:/,
    );
  });
});

/** Bind the fixed-port proxy script to a test port (mirrors runtime-behavior.test.ts). */
function proxyScriptOnPort(port: number): string {
  const script = GATEWAY_PROXY_SCRIPT.replace('server.listen(3100, "0.0.0.0");', `server.listen(${port}, "127.0.0.1");`);
  if (script === GATEWAY_PROXY_SCRIPT) throw new Error("failed to rebind Gateway proxy test port");
  return script;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function proxyRequest(port: number, method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("#685 proxy script forwards only /gateway and /control/v1 over the Unix socket without DNS", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-gw-proxy-"));
  const socketPath = join(dir, "scheduler.sock");
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} host=${req.headers.host}`);
    res.writeHead(200).end(`upstream ${req.url}`);
  });
  await new Promise<void>((resolve) => upstream.listen(socketPath, resolve));
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", proxyScriptOnPort(port)], {
    env: {
      ...process.env,
      // .invalid never resolves: success proves the socket path bypasses DNS.
      DEEPSONAR_GATEWAY_UPSTREAM: "http://scheduler.invalid:3100/gateway",
      DEEPSONAR_GATEWAY_UPSTREAM_SOCKET: socketPath,
    },
    stdio: "ignore",
  });
  t.after(() => {
    child.kill("SIGKILL");
    upstream.closeAllConnections();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await proxyRequest(port, "GET", "/_deepsonar_health").then((r) => r.status === 200, () => false);
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, "proxy did not start");

  assert.deepEqual(await proxyRequest(port, "POST", "/gateway/v1/messages"), { status: 200, body: "upstream /gateway/v1/messages" });
  assert.deepEqual(await proxyRequest(port, "GET", "/control/v1/jobs/j1"), { status: 200, body: "upstream /control/v1/jobs/j1" });
  const attemptId = "22222222-2222-4222-8222-222222222222";
  assert.deepEqual(
    await proxyRequest(port, "POST", `/internal/traffic-audit/v1/attempts/${attemptId}/attach`),
    { status: 200, body: `upstream /internal/traffic-audit/v1/attempts/${attemptId}/attach` },
  );
  assert.deepEqual(
    await proxyRequest(port, "POST", `/internal/traffic-audit/v1/attempts/${attemptId}/ingest`),
    { status: 200, body: `upstream /internal/traffic-audit/v1/attempts/${attemptId}/ingest` },
  );
  assert.deepEqual(
    await proxyRequest(port, "POST", `/internal/traffic-audit/v1/attempts/${attemptId}/blobs`),
    { status: 200, body: `upstream /internal/traffic-audit/v1/attempts/${attemptId}/blobs` },
  );
  // Non-POST or non-allowlisted internal traffic-audit paths stay locally rejected.
  assert.equal((await proxyRequest(port, "GET", `/internal/traffic-audit/v1/attempts/${attemptId}/ingest`)).status, 404);
  assert.equal((await proxyRequest(port, "POST", `/internal/traffic-audit/v1/attempts/not-a-uuid/ingest`)).status, 404);
  assert.equal((await proxyRequest(port, "POST", `/internal/traffic-audit/v1/attempts/${attemptId}/other`)).status, 404);
  // Management API and arbitrary paths never reach Scheduler.
  assert.equal((await proxyRequest(port, "GET", "/api/v1/settings")).status, 404);
  assert.equal((await proxyRequest(port, "GET", "/health")).status, 404);
  assert.equal((await proxyRequest(port, "GET", "/gatewayx")).status, 404);
  assert.deepEqual(seen, [
    "POST /gateway/v1/messages host=scheduler.invalid:3100",
    "GET /control/v1/jobs/j1 host=scheduler.invalid:3100",
    `POST /internal/traffic-audit/v1/attempts/${attemptId}/attach host=scheduler.invalid:3100`,
    `POST /internal/traffic-audit/v1/attempts/${attemptId}/ingest host=scheduler.invalid:3100`,
    `POST /internal/traffic-audit/v1/attempts/${attemptId}/blobs host=scheduler.invalid:3100`,
  ]);
  // CONNECT tunnels are refused outright.
  const connectOutcome = await new Promise<string>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: "postgres:5432", agent: false });
    req.on("connect", () => resolve("tunnel"));
    req.on("response", (res) => resolve(`status ${res.statusCode}`));
    req.on("error", () => resolve("refused"));
    req.end();
  });
  assert.equal(connectOutcome, "refused");
  // Scheduler gone (socket closed): fail closed with 502, no fallback route.
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  assert.equal((await proxyRequest(port, "POST", "/gateway/v1/messages")).status, 502);
});

async function liveHeaderProxy(t: test.TestContext, handler: http.RequestListener) {
  const upstream = http.createServer(handler);
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", proxyScriptOnPort(port)], {
    env: { ...process.env, DEEPSONAR_GATEWAY_UPSTREAM: `http://127.0.0.1:${upstreamPort}/gateway`,
      DEEPSONAR_GATEWAY_UPSTREAM_SOCKET: "" }, stdio: "ignore",
  });
  t.after(async () => {
    child.kill("SIGKILL");
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await proxyRequest(port, "GET", "/_deepsonar_health").then(r => r.status === 200, () => false);
    if (!ready) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(ready, "real managed proxy script must start");
  return port;
}

async function headerProxyExchange(port: number, options: {
  method?: string; headers?: http.OutgoingHttpHeaders | string[]; body?: Buffer;
  trailers?: Array<[string, string]>; onData?: (chunk: Buffer) => void;
} = {}) {
  return await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; trailers: string[] }>((resolve, reject) => {
    const requestHeaders = Array.isArray(options.headers)
      ? ["Host", "127.0.0.1:" + port, ...options.headers] : options.headers;
    const req = http.request({ host: "127.0.0.1", port, path: "/gateway/responses",
      method: options.method ?? "POST", headers: requestHeaders, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on("error", reject);
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); options.onData?.(chunk); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers,
        body: Buffer.concat(chunks), trailers: res.rawTrailers }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    if (options.trailers) req.addTrailers(options.trailers);
    req.end();
  });
}

test("#1097 proxy advertises its own connection lifetime, never the upstream hop", { timeout: 10000 }, async t => {
  const port = await liveHeaderProxy(t, (_req, res) => {
    res.writeHead(200, { connection: "keep-alive, X-Reply-Hop", "keep-alive": "timeout=73, max=19",
      "x-reply-hop": "must-stay-upstream", "x-reply-hop-safe": "end-to-end",
      "proxy-authenticate": "Basic realm=local-hop", "www-authenticate": "Bearer realm=job",
      "set-cookie": ["a=1", "b=2"] }).end("same body");
  });
  const reply = await headerProxyExchange(port, { headers: { connection: "keep-alive" } });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.toString(), "same body");
  assert.doesNotMatch(String(reply.headers["keep-alive"]), /73|max=19/);
  assert.equal(reply.headers["x-reply-hop"], undefined);
  assert.equal(reply.headers["x-reply-hop-safe"], "end-to-end");
  assert.equal(reply.headers["proxy-authenticate"], undefined);
  assert.equal(reply.headers["www-authenticate"], "Bearer realm=job");
  assert.deepEqual(reply.headers["set-cookie"], ["a=1", "b=2"]);
});

test("#1097 proxy consumes all Connection tokens while retaining Scheduler authentication", { timeout: 10000 }, async t => {
  let seen: http.IncomingHttpHeaders | undefined;
  const port = await liveHeaderProxy(t, (req, res) => { seen = req.headers; req.resume(); req.on("end", () => res.end("ok")); });
  await headerProxyExchange(port, { headers: ["Connection", "keep-alive, X-First-Hop", "cOnNeCtIoN", "X-Second-Hop",
    "X-First-Hop", "first", "X-Second-Hop", "second", "Keep-Alive", "timeout=91", "Proxy-Authorization", "local-only",
    "Authorization", "Bearer synthetic-job-token", "X-DeepSonar-Request-Id", "00000000-0000-4000-8000-000000000001",
    "X-First-Hop-Safe", "preserved", "Content-Length", "0"] });
  assert.ok(seen);
  assert.equal(seen["x-first-hop"], undefined);
  assert.equal(seen["x-second-hop"], undefined);
  assert.equal(seen["keep-alive"], undefined);
  assert.equal(seen["proxy-authorization"], undefined);
  assert.equal(seen.authorization, "Bearer synthetic-job-token");
  assert.equal(seen["x-deepsonar-request-id"], "00000000-0000-4000-8000-000000000001");
  assert.equal(seen["x-first-hop-safe"], "preserved");
  await headerProxyExchange(port, { headers: { connection: "authorization, x-deepsonar-request-id",
    authorization: "must-not-forward", "x-deepsonar-request-id": "nominated-hop" } });
  assert.equal(seen.authorization, undefined);
  assert.equal(seen["x-deepsonar-request-id"], undefined);
});

test("#1097 hop filtering preserves content bytes and framing for every supported method", { timeout: 20000 }, async t => {
  const observed: Array<{ method: string; headers: http.IncomingHttpHeaders; bytes: Buffer }> = [];
  const port = await liveHeaderProxy(t, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      observed.push({ method: req.method!, headers: req.headers, bytes });
      if (req.headers["content-encoding"]) res.setHeader("content-encoding", req.headers["content-encoding"]);
      res.end(bytes);
    });
  });
  const binary = Buffer.from([0, 255, 13, 10, 65, 0, 66]);
  const cases = [
    { method: "POST", body: binary, headers: { "content-length": String(binary.length) } },
    { method: "GET", body: binary, headers: { "transfer-encoding": "chunked" } },
    { method: "HEAD", body: binary, headers: { "transfer-encoding": "chunked" } },
    { method: "POST", body: gzipSync(binary), headers: { "transfer-encoding": "chunked", "content-encoding": "gzip" } },
  ];
  for (const value of cases) {
    const reply = await headerProxyExchange(port, value);
    const incoming = observed.at(-1)!;
    assert.equal(reply.status, 200);
    assert.equal(incoming.method, value.method);
    assert.deepEqual(incoming.bytes, value.body);
    assert.deepEqual(reply.body, value.method === "HEAD" ? Buffer.alloc(0) : value.body);
    assert.equal(incoming.headers["content-encoding"], value.headers["content-encoding"]);
    assert.equal(reply.headers["content-encoding"], value.headers["content-encoding"]);
  }
});

test("#1262 proxy access log separates local reject, status and completeness", { timeout: 20000 }, async (t) => {
  const upstream = http.createServer((req, res) => {
    const url = String(req.url);
    if (url.includes("slow")) return; // never answer: close before headers
    if (url.includes("partial")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.writeHead(url.includes("_settlement") ? 404 : 200).end("upstream");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", proxyScriptOnPort(port)], {
    env: { ...process.env, DEEPSONAR_GATEWAY_UPSTREAM: `http://127.0.0.1:${upstreamPort}/gateway` },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const lines: string[] = [];
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { lines.push(...chunk.split("\n").filter(Boolean)); });
  t.after(() => {
    child.kill("SIGKILL");
    upstream.closeAllConnections();
    upstream.close();
  });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await proxyRequest(port, "GET", "/_deepsonar_health").then((r) => r.status === 200, () => false);
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, "proxy did not start");

  const requestId = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  assert.equal((await proxyRequest(port, "GET", `/gateway/_settlement/${requestId}`)).status, 404);
  assert.equal((await proxyRequest(port, "GET", `/gateway/ok`)).status, 200);
  assert.equal((await proxyRequest(port, "GET", `/_settlement/${requestId}`)).status, 404);
  // 上游发出状态头后断开：必须记 incomplete，不能记成普通 200。
  await new Promise<void>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/gateway/partial", agent: false }, (res) => {
      res.on("error", () => resolve());
      res.on("close", () => resolve());
      res.resume();
    });
    req.on("error", () => resolve());
    req.end();
    setTimeout(resolve, 1_000);
  });
  // 上游一字未回时客户端断开：记 aborted。
  await new Promise<void>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/gateway/slow", agent: false });
    req.on("error", () => resolve());
    req.end();
    setTimeout(() => { req.destroy(); resolve(); }, 60);
  });

  const needs = [
    /\/gateway\/_settlement\/:id -> 404 complete \d+ms$/u,
    /\/gateway\/other -> 200 complete \d+ms$/u,
    /\/unrouted -> local-reject \d+ms$/u,
    /\/gateway\/other -> 200 incomplete \d+ms$/u,
    /-> aborted \d+ms$/u,
  ];
  for (let i = 0; i < 100 && !needs.every((pattern) => lines.some((line) => pattern.test(line))); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(lines.some((line) => /\/gateway\/_settlement\/:id -> 404 complete \d+ms$/u.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /\/unrouted -> local-reject \d+ms$/u.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /\/gateway\/other -> 200 complete \d+ms$/u.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /\/gateway\/other -> 200 incomplete \d+ms$/u.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /-> aborted \d+ms$/u.test(line)), lines.join(" | "));
  // 访问日志只记模板与结果：真实 request id 与查询串一律不落日志。
  assert.ok(!lines.join("\n").includes(requestId), "访问日志不得记录 request id");
});

test("#1262 settlement logs keep a reserved budget and report drops per bucket", { timeout: 40000 }, async (t) => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(String(req.url).includes("_settlement") ? 404 : 200).end("ok");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", proxyScriptOnPort(port)], {
    env: {
      ...process.env,
      DEEPSONAR_GATEWAY_UPSTREAM: `http://127.0.0.1:${upstreamPort}/gateway`,
      // Deterministic window logic: tiny quotas, and a virtual clock that advances
      // per log call instead of relying on wall-clock timing.
      DEEPSONAR_GATEWAY_LOG_MAX: "3",
      DEEPSONAR_GATEWAY_LOG_SETTLEMENT_MAX: "3",
      DEEPSONAR_GATEWAY_LOG_WINDOW_MS: "1000",
      DEEPSONAR_GATEWAY_LOG_CLOCK_STEP_MS: "50",
    },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const lines: string[] = [];
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { lines.push(...chunk.split("\n").filter(Boolean)); });
  t.after(() => {
    child.kill("SIGKILL");
    upstream.closeAllConnections();
    upstream.close();
  });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await proxyRequest(port, "GET", "/_deepsonar_health").then((r) => r.status === 200, () => false);
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, "proxy did not start");

  for (let i = 0; i < 12; i++) await proxyRequest(port, "GET", "/gateway/ok");
  const exhaustedAt = lines.findIndex((line) => line.includes("log-budget exhausted"));
  const ordinaryLogged = lines.filter((line) => line.startsWith("[gateway-proxy] GET ") && !line.includes("_settlement"));
  assert.ok(exhaustedAt >= 0, `普通预算耗尽必须立即可见：${lines.join(" | ")}`);
  assert.ok(ordinaryLogged.length >= 3 && ordinaryLogged.length < 12,
    `普通写入应在上限附近而不是每次全记：${ordinaryLogged.length}`);

  // 普通预算耗尽之后，结算查询仍必须被记录（同一窗内预留）。
  lines.length = 0;
  assert.equal((await proxyRequest(port, "GET", "/gateway/_settlement/3f2504e0-4f89-41d3-9a0c-0305e82c3301")).status, 404);
  // 缺前缀的结算查询同样落预留桶，不会混进普通桶。
  assert.equal((await proxyRequest(port, "GET", "/_settlement/3f2504e0-4f89-41d3-9a0c-0305e82c3301")).status, 404);
  const forwarded = () => lines.find((line) => /\/gateway\/_settlement\/:id -> 404 complete \d+ms$/u.test(line));
  const rejected = () => lines.find((line) => /\/unrouted -> local-reject \d+ms$/u.test(line));
  for (let i = 0; i < 100 && !(forwarded() && rejected()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(forwarded(), `转发结算查询必须仍被记录：${lines.join(" | ")}`);
  assert.ok(rejected(), `缺前缀的结算查询必须仍被记录（预留桶）：${lines.join(" | ")}`);

  // 窗口滚动后按下限汇总：普通与结算分别计数。
  lines.length = 0;
  for (let i = 0; i < 40; i++) await proxyRequest(port, "GET", "/gateway/ok");
  for (let i = 0; i < 100 && !lines.some((line) => line.includes("log-budget dropped")); i++) {
    await proxyRequest(port, "GET", "/gateway/ok");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const summary = lines.find((line) => line.includes("log-budget dropped"));
  assert.ok(summary, `缺分桶超限汇总：${lines.join(" | ")}`);
  assert.match(String(summary), /dropped ordinary=\d+ settlement=\d+$/u);
});

test("#1097 declared trailers preserve duplicates and consume dynamic hop and forbidden fields", { timeout: 10000 }, async t => {
  let seen: string[] = [];
  let declaration: string | undefined;
  const port = await liveHeaderProxy(t, (req, res) => {
    req.resume();
    req.on("end", () => {
      seen = req.rawTrailers;
      declaration = req.headers.trailer;
      res.writeHead(200, { "transfer-encoding": "chunked", connection: "keep-alive, X-Reply-Hop",
        trailer: "X-Response-Digest, X-Reply-Hop, Authorization" });
      res.write("first-");
      res.addTrailers([["X-Response-Digest", "first"], ["X-Response-Digest", "second"],
        ["X-Reply-Hop", "private-hop"], ["Authorization", "private-trailer"]]);
      res.end("last");
    });
  });
  const reply = await headerProxyExchange(port, { headers: { "transfer-encoding": "chunked",
    connection: "keep-alive, X-Request-Hop", trailer: "X-Request-Digest, X-Request-Hop, Authorization" },
    body: Buffer.from("request"), trailers: [["X-Request-Digest", "first"], ["X-Request-Digest", "second"],
      ["X-Request-Hop", "private-hop"], ["Authorization", "private-trailer"]] });
  const lowerNames = (raw: string[]) => raw.map((value, i) => i % 2 === 0 ? value.toLowerCase() : value);
  assert.deepEqual(lowerNames(seen), ["x-request-digest", "first", "x-request-digest", "second"]);
  assert.equal(declaration?.toLowerCase(), "x-request-digest");
  assert.deepEqual(lowerNames(reply.trailers), ["x-response-digest", "first", "x-response-digest", "second"]);
  assert.equal(reply.headers.trailer?.toLowerCase(), "x-response-digest");
  assert.equal(reply.body.toString(), "first-last");
});

test("#1097 proxy streams the first bytes before upstream finishes", { timeout: 10000 }, async t => {
  let release!: () => void;
  const clientSawFirst = new Promise<void>(resolve => { release = resolve; });
  const port = await liveHeaderProxy(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
    void clientSawFirst.then(() => res.end("data: last\n\n"));
  });
  const reply = await headerProxyExchange(port, { onData: () => release() });
  assert.equal(reply.body.toString(), "data: first\n\ndata: last\n\n");
});

test("#1097 unsupported transfer coding fails closed without killing the proxy", { timeout: 10000 }, async t => {
  const port = await liveHeaderProxy(t, (_req, res) => {
    res.writeHead(200, { "transfer-encoding": "gzip, chunked" }).end("not ordinary content bytes");
  });
  const rejected = await headerProxyExchange(port, { method: "GET", headers: { "transfer-encoding": "gzip, chunked" } });
  assert.equal(rejected.status, 400);
  assert.equal((await headerProxyExchange(port)).status, 502);
  assert.equal((await proxyRequest(port, "GET", "/_deepsonar_health")).status, 200);
});

test("proxy preserves early 413 response while client is still streaming a large POST body", { timeout: 10000 }, async t => {
  const port = await liveHeaderProxy(t, (req, res) => {
    // Reject immediately on headers without waiting for request end.
    req.resume();
    res.writeHead(413, { "content-type": "application/json", connection: "close" });
    res.end('{"error":"too_large"}');
  });
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const body = Buffer.alloc(1_200_000, 120);
  const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: `/internal/traffic-audit/v1/attempts/${attemptId}/ingest`,
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, body: text });
          req.destroy();
        });
      },
    );
    req.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) reject(err);
    });
    req.flushHeaders();
    // Stream chunks slowly so upstream 413 arrives before client finishes sending.
    const chunk = body.subarray(0, 65536);
    let sent = 0;
    const pump = () => {
      if (settled || req.destroyed || sent >= body.length) {
        if (!settled && !req.destroyed) req.end();
        return;
      }
      const next = body.subarray(sent, Math.min(body.length, sent + chunk.length));
      sent += next.length;
      req.write(next, () => {
        if (!settled) timer = setTimeout(pump, 5);
      });
    };
    timer = setTimeout(pump, 5);
  });
  assert.equal(result.status, 413);
  assert.equal(result.body, '{"error":"too_large"}');
});

test("gatewayUpstreamSocketFromEnv trims long trailing slashes linearly", () => {
  const start = Date.now();
  assert.deepEqual(
    gatewayUpstreamSocketFromEnv({
      DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME: "v1",
      DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_DIR: `/run/x${"/".repeat(20_000)}`,
    }),
    { volume: "v1", dir: "/run/x" },
  );
  assert.ok(Date.now() - start < 500, "socket dir trimming must stay linear");
});

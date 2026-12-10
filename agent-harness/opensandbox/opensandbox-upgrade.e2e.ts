import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type OpenSandboxCreateInput,
  type OpenSandboxExecHandle,
} from "../../packages/runtime-sandbox/src/opensandbox.js";
import { createSdkOpenSandboxClient } from "../../packages/runtime-sandbox/src/opensandbox-sdk-client.js";
import { readOpenSandboxPin } from "../../packages/runtime-sandbox/src/opensandbox-version.js";
import { observeOpenSandboxArch } from "../../packages/runtime-sandbox/poc/opensandbox-poc.js";
import { shellQuote } from "../../packages/runtime-sandbox/src/runtime-host.js";

const sdk = process.env.OPENSANDBOX_TRIAL_SDK;
assert(sdk === "1.2.0" || sdk === "1.3.0");
const pin = readOpenSandboxPin({ sdk });
const input = {
  image: process.env.OPENSANDBOX_TRIAL_GUEST ?? "fixture.invalid/sandbox",
  env: {}, metadata: {}, resource: { cpu: "1", memory: "512Mi", pids: "64" },
  timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
} satisfies OpenSandboxCreateInput;

async function fixture(host: string, handle: RequestListener) {
  const server = createServer(handle);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    domain: `${host}:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

async function proveSdkBehavior() {
  let createCount = 0;
  let commandCount = 0;
  let domain = "";
  const http = await fixture("127.0.0.1", (req, res) => {
    if (req.method === "POST" && req.url === "/v1/sandboxes") {
      createCount++;
      req.resume();
      req.on("end", () => {
        res.writeHead(503, { "Content-Type": "application/json", "OpenSandbox-Wake": "expired" });
        res.end(JSON.stringify({ code: "FIXTURE_UNKNOWN", message: "合成夹具不确认创建结果" }));
      });
    } else if (/^\/v1\/sandboxes\/fixture\/endpoints\/\d+\?/.test(req.url ?? "")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ endpoint: domain }));
    } else if (req.method === "GET" && req.url === "/ping") {
      res.end("pong");
    } else if (req.method === "POST" && req.url === "/command") {
      commandCount++;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"type":"stdout","text":"partial"}\n\n');
      });
    } else {
      res.writeHead(404).end();
    }
  });
  domain = http.domain;
  try {
    const client = createSdkOpenSandboxClient({ domain, apiKey: "", protocol: "http", useServerProxy: true, pin });
    await assert.rejects(client.create(input), { statusCode: 503 });
    assert.equal(createCount, 1, "创建结果未确认时不得由 SDK 重放");
    const session = await client.connect("fixture");
    assert(session, "合成 execd 未就绪");
    try {
      if (sdk === "1.2.0") {
        const result = await session.run("echo partial");
        assert.equal(result.stdout, "partial");
        assert.equal(result.exitCode, 0);
      } else {
        await assert.rejects(session.run("echo partial"), /ended without a terminal event/);
      }
      assert.equal(commandCount, 1, "前台命令结果未知时不得重做");
      console.log(JSON.stringify({ sdk, incomplete_stream: sdk === "1.2.0" ? "false_success" : "rejected", commandCount, createCount }));
    } finally {
      await session.close();
    }
  } finally {
    await http.close();
  }
}

async function collectPty(handle: OpenSandboxExecHandle, ready?: () => void) {
  let text = "";
  let exitCode: number | undefined;
  for await (const chunk of handle) {
    if (chunk.type === "exit") exitCode = chunk.exitCode;
    if (chunk.type === "stdout" || chunk.type === "stderr") {
      text += chunk.chunk;
      if (text.includes("interrupt-ready")) ready?.();
    }
  }
  return { text, exitCode };
}

async function proveLiveBehavior() {
  const domain = "127.0.0.1:18081";
  const apiKey = process.env.OPEN_SANDBOX_API_KEY;
  const arch = process.env.OPENSANDBOX_TRIAL_ARCH;
  const bridge = process.env.OPENSANDBOX_TRIAL_BRIDGE;
  assert(apiKey && (arch === "amd64" || arch === "arm64") && /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(bridge ?? ""));
  assert.match(input.image, /@sha256:[0-9a-f]{64}$/);
  const client = createSdkOpenSandboxClient({ domain, apiKey, protocol: "http", useServerProxy: true, pin });
  const local = await fixture(bridge!, (_req, res) => res.end("synthetic-egress"));
  const probe = `python3 -c ${shellQuote(`import urllib.request; print(urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http://${local.domain}', timeout=3).read().decode())`)}`;
  try {
    for (const allow of [true, false]) {
      const ids = { jobId: randomUUID(), attemptId: randomUUID() };
      const started = Date.now();
      const session = await client.create({
        ...input, platform: { os: "linux", arch },
        metadata: { "deepsonar.job": ids.jobId, "deepsonar.attempt": ids.attemptId },
        networkPolicy: { defaultAction: "deny", egress: allow ? [{ action: "allow", target: bridge! }] : [] },
      });
      try {
        assert.equal((await session.getState()).toLowerCase(), "running");
        const info: Response = await fetch(`http://${domain}/v1/sandboxes/${session.id}`, { headers: { "OPEN-SANDBOX-API-KEY": apiKey } });
        assert(info.ok);
        assert.equal((await info.json() as { expiresAt: string | null }).expiresAt ?? null, null);
        if (!allow) {
          // 部署使用 DNS 策略，不把 IP 层过滤作为这一模式的合同。
          const dns = `import socket, struct\nnameserver = next(line.split()[1] for line in open('/etc/resolv.conf') if line.startswith('nameserver '))\ns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3)\ns.sendto(bytes.fromhex('12340100000100000000000007626c6f636b656404746573740000010001'), (nameserver, 53))\nr = s.recv(4096); ident, flags, _, answers = struct.unpack('!HHHH', r[:8]); assert ident == 0x1234 and flags & 0x8000 and flags & 15 == 3 and answers == 0\nprint('nxdomain')`;
          assert.equal((await session.run(`python3 -c ${shellQuote(dns)}`, { timeoutMs: 10_000 })).stdout.trim(), "nxdomain");
          const logs = spawnSync("docker", ["logs", `sandbox-egress-${session.id}`], { encoding: "utf8" });
          assert.equal(logs.status, 0, logs.stderr);
          assert.match(logs.stdout + logs.stderr, /denied by policy[^\n]*blocked\.test/i);
        } else {
          const result = await session.run(probe, { timeoutMs: 10_000 });
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(result.stdout.trim(), "synthetic-egress");
          const command = await session.run("uname -m; exit 7", { timeoutMs: 10_000 });
          assert.equal(command.exitCode, 7);
          assert.equal(observeOpenSandboxArch(command.stdout), arch);
          const payload = randomBytes(2 * 1024 * 1024);
          await session.writeFile("/tmp/opensandbox-upgrade.bin", payload);
          assert.deepEqual(await session.readFile("/tmp/opensandbox-upgrade.bin"), payload);
          const normal = await session.runAsync("printf pty-complete; exit 7", { cwd: "/tmp", pty: true });
          const exited = await collectPty(normal);
          assert.match(exited.text, /pty-complete/);
          assert.equal(exited.exitCode, 7);
          // execd 对信号终止的退出码是 -1；由夹具捕获 SIGINT 来区分是哪一种信号。
          const signalProbe = "import signal, sys, time; signal.signal(signal.SIGINT, lambda *_: sys.exit(130)); print('interrupt-ready'); time.sleep(60)";
          const pty = await session.runAsync(`python3 -u -c ${shellQuote(signalProbe)}`, { cwd: "/tmp", pty: true });
          const ready = Promise.withResolvers<void>();
          const collected = collectPty(pty, ready.resolve);
          try {
            await Promise.race([ready.promise, collected.then(() => assert.fail("PTY 提前退出")), sleep(10_000, undefined, { ref: false }).then(() => assert.fail("PTY 未就绪"))]);
            await pty.write("\x03");
            const interrupted = await Promise.race([collected, sleep(10_000, undefined, { ref: false }).then(() => assert.fail("PTY 未在中断后退出"))]);
            assert.equal(interrupted.exitCode, 130);
          } finally {
            await pty.kill();
          }
        }
      } finally {
        try { await session.kill(); } finally { await session.close(); }
        assert.deepEqual(await client.list(ids), []);
        const residue = execFileSync("docker", ["ps", "-a", "--filter", `name=${session.id}`, "--format", "{{.Names}}"], { encoding: "utf8" });
        assert.equal(residue.trim(), "");
      }
      console.log(JSON.stringify({ sdk, arch, network: allow ? "local_http" : "deny_dns", duration_ms: Date.now() - started, leftovers: 0 }));
    }
  } finally {
    await local.close();
  }
}

await proveSdkBehavior();
if (!process.argv.includes("--fixture-only")) await proveLiveBehavior();

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "node:http";
import {
  openSandboxAllowsDispatch,
  refreshOpenSandboxServerStatus,
  resetOpenSandboxServerStatusForTests,
  sanitizeOpenSandboxHealthError,
  probeOpenSandboxManagement,
} from "./opensandbox-health.js";

const opensandboxRuntime = {
  agentMode: "real",
  provider: "opensandbox",
  domain: "127.0.0.1:8080",
  apiKey: "super-secret-opensandbox-key",
};

test("OpenSandbox health skips non-opensandbox runtimes", async () => {
  resetOpenSandboxServerStatusForTests();
  const status = await refreshOpenSandboxServerStatus(async () => {
    throw new Error("probe must not run");
  }, { ...opensandboxRuntime, provider: "local-docker" });
  assert.equal(status.level, "skipped");
  assert.equal(openSandboxAllowsDispatch(status), true);
});

test("management probe uses authenticated List and rejects errors without exposing server bodies", async (t) => {
  let status = 200, body = JSON.stringify({ items: [], pagination: { hasNextPage: false } });
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    assert.equal(req.headers["open-sandbox-api-key"], "fixture-secret");
    res.writeHead(status, { "content-type": "application/json", location: "/secret-redirect" });
    res.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const input = { domain: `127.0.0.1:${address.port}`, protocol: "http", apiKey: "fixture-secret" };
  await probeOpenSandboxManagement(input);
  for (status of [204, 302, 401, 500]) {
    body = "fixture-secret provider body";
    await assert.rejects(probeOpenSandboxManagement(input), { message: `OPENSANDBOX_MANAGEMENT_HTTP_${status}` });
  }
  status = 200;
  for (body of ["not json", "null", JSON.stringify({ status: "ok" }), JSON.stringify({ items: {} }), "x".repeat(65537)]) {
    await assert.rejects(probeOpenSandboxManagement(input), { message: "OPENSANDBOX_MANAGEMENT_INVALID_RESPONSE" });
  }
  await assert.rejects(probeOpenSandboxManagement({ ...input, apiKey: "" }), { message: "OPENSANDBOX_MANAGEMENT_KEY_MISSING" });
  assert.deepEqual(seen, Array(10).fill("GET /v1/sandboxes?page=1&pageSize=1"));
});

test("OpenSandbox health fails closed without API key", async () => {
  resetOpenSandboxServerStatusForTests();
  const status = await refreshOpenSandboxServerStatus(async () => {
    throw new Error("probe must not run");
  }, { ...opensandboxRuntime, apiKey: "  " });
  assert.equal(status.level, "unconfigured");
  assert.equal(status.error, "OPENSANDBOX_MANAGEMENT_KEY_MISSING");
  assert.equal(openSandboxAllowsDispatch(status), false);
});

test("OpenSandbox 不公开底层异常、密钥和管理地址", async () => {
  resetOpenSandboxServerStatusForTests();
  const ok = await refreshOpenSandboxServerStatus(async () => {}, opensandboxRuntime);
  assert.equal(ok.level, "ok");
  assert.equal(openSandboxAllowsDispatch(ok), true);

  resetOpenSandboxServerStatusForTests();
  const failed = await refreshOpenSandboxServerStatus(async () => {
    throw new Error(`unauthorized super-secret-opensandbox-key`);
  }, opensandboxRuntime, { retryDelaysMs: [] });
  assert.equal(failed.level, "error");
  assert.equal(failed.error, "OPENSANDBOX_MANAGEMENT_UNAVAILABLE");
  assert.equal(openSandboxAllowsDispatch(failed), false);
});

test("OpenSandbox health retries transient probe failures before error", async () => {
  resetOpenSandboxServerStatusForTests();
  let attempts = 0;
  const sleeps: number[] = [];
  const status = await refreshOpenSandboxServerStatus(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error("getaddrinfo ENOTFOUND opensandbox");
  }, opensandboxRuntime, {
    retryDelaysMs: [5, 5],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(status.level, "ok");
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [5, 5]);
  assert.equal(openSandboxAllowsDispatch(status), true);

  resetOpenSandboxServerStatusForTests();
  attempts = 0;
  const exhausted = await refreshOpenSandboxServerStatus(async () => {
    attempts += 1;
    throw new Error("getaddrinfo ENOTFOUND opensandbox");
  }, opensandboxRuntime, {
    retryDelaysMs: [1, 1],
    sleep: async () => {},
  });
  assert.equal(exhausted.level, "error");
  assert.equal(attempts, 3);
  assert.equal(exhausted.error, "OPENSANDBOX_MANAGEMENT_UNAVAILABLE");
  assert.equal(openSandboxAllowsDispatch(exhausted), false);
});

test("健康错误只接受完整原因码", () => {
  assert.equal(sanitizeOpenSandboxHealthError("OPENSANDBOX_MANAGEMENT_HTTP_502 http://127.0.0.1:8080"),
    "OPENSANDBOX_MANAGEMENT_UNAVAILABLE");
});

test("dispatcher pauses OpenSandbox claims when the server probe fails", () => {
  const dispatcher = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const readiness = readFileSync(new URL("./readiness.ts", import.meta.url), "utf8");
  assert.match(dispatcher, /refreshOpenSandboxServerStatus\(\)/);
  assert.match(dispatcher, /openSandboxAllowsDispatch\(server\)/);
  assert.match(readiness, /refreshOpenSandboxServerStatus\(\)/);
  assert.match(readiness, /OPENSANDBOX_SERVER_UNAVAILABLE/);
});

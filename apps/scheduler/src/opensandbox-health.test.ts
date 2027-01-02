import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "node:http";
import { getProcessGauge } from "./metrics.js";
import { bindScheduleWake, unbindScheduleWake } from "./schedule-wake.js";
import {
  openSandboxAllowsDispatch,
  recordOpenSandboxClaimGate,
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
  const signals = new Set<AbortSignal>();
  const status = await refreshOpenSandboxServerStatus(async signal => {
    signals.add(signal);
    attempts += 1;
    if (attempts < 3) throw new Error("getaddrinfo ENOTFOUND opensandbox");
  }, opensandboxRuntime, { retryDelaysMs: [5, 5] });
  assert.equal(status.level, "ok");
  assert.equal(attempts, 3);
  assert.equal(signals.size, 1);
  assert.equal(openSandboxAllowsDispatch(status), true);

  resetOpenSandboxServerStatusForTests();
  attempts = 0;
  const exhausted = await refreshOpenSandboxServerStatus(async () => {
    attempts += 1;
    throw new Error("getaddrinfo ENOTFOUND opensandbox");
  }, opensandboxRuntime, { retryDelaysMs: [1, 1] });
  assert.equal(exhausted.level, "error");
  assert.equal(attempts, 3);
  assert.equal(exhausted.error, "OPENSANDBOX_MANAGEMENT_UNAVAILABLE");
  assert.equal(openSandboxAllowsDispatch(exhausted), false);
});

test("List 读到一半超时只请求一次，并发检查共享失败结果", async t => {
  resetOpenSandboxServerStatusForTests();
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.write('{"items":');
    setImmediate(() => controller.abort(new DOMException("超时", "TimeoutError")));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const runtime = { ...opensandboxRuntime, domain: `127.0.0.1:${address.port}`, protocol: "http" };
  const refresh = () => refreshOpenSandboxServerStatus(signal => probeOpenSandboxManagement(runtime, signal), runtime);
  const [first, second] = await Promise.all([refresh(), refresh()]);
  assert.equal(first.error, "OPENSANDBOX_MANAGEMENT_TIMEOUT");
  assert.deepEqual(second, first);
  assert.equal(requests, 1);
});

test("退避被截止信号打断时保留 HTTP 502，不继续探测", { timeout: 1_000 }, async t => {
  resetOpenSandboxServerStatusForTests();
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  let attempts = 0;
  const status = await refreshOpenSandboxServerStatus(async () => {
    attempts++;
    setImmediate(() => controller.abort());
    throw new Error("OPENSANDBOX_MANAGEMENT_HTTP_502");
  }, opensandboxRuntime, { retryDelaysMs: [10_000] });
  assert.equal(status.error, "OPENSANDBOX_MANAGEMENT_HTTP_502");
  assert.equal(attempts, 1);
});

test("确定性失败不等待重试，不覆盖实际错误", async () => {
  for (const suffix of ["KEY_MISSING", "HTTP_204", "HTTP_302", "HTTP_401", "INVALID_RESPONSE"]) {
    resetOpenSandboxServerStatusForTests();
    let attempts = 0;
    const reason = `OPENSANDBOX_MANAGEMENT_${suffix}`;
    const status = await refreshOpenSandboxServerStatus(async () => {
      attempts++;
      throw new Error(reason);
    }, opensandboxRuntime);
    assert.equal(status.error, reason);
    assert.equal(attempts, 1);
  }
});

test("管理面重探合并唤醒，恢复、停机和测试复位均取消等待", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const pauses = t.mock.method(console, "error", () => {});
  const resumes = t.mock.method(console, "info", () => {});
  let kicks = 0;
  bindScheduleWake(() => { kicks++; });
  t.after(unbindScheduleWake);
  t.after(resetOpenSandboxServerStatusForTests);
  const fail = () => recordOpenSandboxClaimGate("OPENSANDBOX_MANAGEMENT_TIMEOUT", new Date().toISOString());
  fail();
  fail();
  t.mock.timers.tick(4_999);
  assert.equal(kicks, 0);
  t.mock.timers.tick(100);
  assert.equal(kicks, 1);
  fail();
  recordOpenSandboxClaimGate(null, new Date().toISOString());
  t.mock.timers.tick(10_000);
  assert.equal(kicks, 1);
  fail();
  resetOpenSandboxServerStatusForTests();
  assert.equal(getProcessGauge("deepsonar_opensandbox_management_claims_paused"), 0);
  recordOpenSandboxClaimGate(null, new Date().toISOString());
  t.mock.timers.tick(10_000);
  fail();
  unbindScheduleWake();
  bindScheduleWake(() => { kicks++; });
  t.mock.timers.tick(10_000);
  assert.equal(kicks, 1);
  assert.equal(pauses.mock.callCount(), 3);
  assert.equal(resumes.mock.callCount(), 1);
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

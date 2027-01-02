import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import Fastify from "fastify";
import { parse } from "yaml";
import { z } from "zod";
import { config } from "./config.js";
import { sql } from "./db.js";
import { drainInFlight, startDispatcher } from "./dispatcher.js";
import { registerSystemRoutes } from "./domains/system/routes.js";
import { getProcessGauge, renderMetrics } from "./metrics.js";
import { openSandboxServerStatus, resetOpenSandboxServerStatusForTests } from "./opensandbox-health.js";
import { runner } from "./runtime.js";
import { createPlatformMaintenanceGate, registerPlatformMaintenanceGuard } from "./platform-maintenance.js";

export async function checkManagementClaimGate(t: TestContext, jobId: string): Promise<void> {
  const apiKey = randomUUID();
  let mode: "hang" | "http" | "invalid" | "ready" = "hang";
  let requests = 0;
  const list = createServer((req, res) => {
    assert.equal(req.headers["open-sandbox-api-key"], apiKey);
    requests++;
    if (mode === "hang") return void res.write('{"items":');
    if (mode === "http") res.statusCode = 502;
    res.end(mode === "ready" ? '{"items":[]}' : JSON.stringify({ error: apiKey }));
  });
  await new Promise<void>(resolve => list.listen(0, "127.0.0.1", resolve));
  t.after(() => { list.closeAllConnections(); list.close(); });
  const address = list.address();
  assert.ok(address && typeof address !== "string");
  const domain = `127.0.0.1:${address.port}`;
  const runtime = { ...config.runtime };
  t.after(() => { Object.assign(config.runtime, runtime); resetOpenSandboxServerStatusForTests(); });
  resetOpenSandboxServerStatusForTests();
  Object.assign(config.runtime, { agentMode: "real", provider: "opensandbox",
    openSandbox: { ...runtime.openSandbox, kubernetes: true, protocol: "http", domain, apiKey, uploadProbeImage: "" } });

  const app = Fastify();
  t.after(() => app.close());
  let phase = "preparing";
  const gate = createPlatformMaintenanceGate({
    identity: { generation: "test", version: "1" }, start: () => {},
    readState: async () => ({ phase, generation: "test", target_version: "1", runtime_role: "test", current_role: "test" }),
  });
  registerPlatformMaintenanceGuard(app, gate, "1");
  registerSystemRoutes(app, {
    runtimeImageStatus: () => ({ status: "ready", ready: true, attempt: 1, required: 1, error: null, retry_at: null }),
    dispatcherStatus: () => ({ enabled: true, started_at: new Date().toISOString() }),
  });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  const health = async () => {
    const response = await fetch(`${url}/health`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!body.includes(apiKey) && !body.includes(domain));
    return z.object({
      ok: z.literal(true), ready: z.boolean(),
      opensandbox: z.object({ ready: z.boolean(), error: z.string().nullable(), checkedAt: z.iso.datetime(), domain: z.never().optional() }),
    }).parse(JSON.parse(body));
  };
  // 只执行两份 Compose 中的 Node 探针，不启动容器。
  const probes = ["prod", "opensandbox.host"].map(name => {
    const file = new URL(`../../../deploy/docker-compose.${name}.yml`, import.meta.url);
    const { services } = parse(readFileSync(file, "utf8"));
    assert.equal(services.web.depends_on.scheduler.condition, "service_started");
    const { test, timeout } = z.object({
      test: z.tuple([z.literal("CMD"), z.literal("node"), z.literal("-e"), z.string()]),
      timeout: z.string().regex(/^\d+s$/),
    }).parse(services.scheduler.healthcheck);
    return () => promisify(execFile)(process.execPath, test.slice(2), {
      env: { SCHEDULER_PORT: new URL(url).port }, timeout: Number.parseInt(timeout, 10) * 1000,
    });
  });
  const checkCompose = (ready: boolean) => Promise.all(probes.map(run => ready ? run() : assert.rejects(run(), { code: 1 })));
  await checkCompose(false);
  gate.setBootReady();
  await checkCompose(true);
  assert.equal(gate.active(), false);
  assert.equal(requests, 0);
  phase = "active";

  const events: string[] = [];
  for (const method of ["error", "info"] as const) t.mock.method(console, method, (line: string) => {
    if (line.includes("opensandbox.management.claims_")) events.push(line);
  });
  assert.equal(config.timeouts.dispatchPollSec, 0, "本用例必须关闭兜底轮询");
  t.mock.method(runner, "provision", async () => { throw new Error("隔离回归止于领取"); });
  const stop = startDispatcher();
  try {
    for (const [failure, reason] of [["hang", "TIMEOUT"], ["http", "HTTP_502"], ["invalid", "INVALID_RESPONSE"]] as const) {
      mode = failure;
      const expected = `OPENSANDBOX_MANAGEMENT_${reason}`;
      // 只读上次探测结果，不能由测试调用健康路由或领取接口来推动恢复。
      await t.waitFor(() => assert.equal(openSandboxServerStatus().error, expected), { timeout: 9_000 });
      const [body] = await Promise.all([health(), checkCompose(false)]);
      assert.equal(requests, { hang: 1, http: 4, invalid: 5 }[mode], "缓存期内健康检查不能重复请求 List");
      assert.equal(body.ready, false);
      assert.equal(body.opensandbox.ready, false);
      assert.equal(body.opensandbox.error, expected);
      assert.equal(getProcessGauge("deepsonar_opensandbox_management_claims_paused"), 1);
      assert.equal(events.length, 1);
    }
    assert.equal((await sql`SELECT status FROM jobs WHERE id=${jobId}`)[0]?.status, "pending");
    assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${jobId}`).length, 0);
    mode = "ready";
    await t.waitFor(async () => {
      assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${jobId}`).length, 1);
    }, { timeout: 9_000, interval: 50 });
    assert.equal(getProcessGauge("deepsonar_opensandbox_management_claims_paused"), 0);
    const [body] = await Promise.all([health(), checkCompose(true)]);
    assert.equal(body.ready, true);
    assert.equal(body.opensandbox.ready, true);
    assert.equal(body.opensandbox.error, null);
    assert.equal(requests, 6);
  } finally {
    stop();
    await drainInFlight();
  }

  // List 恢复不能覆盖独立的上传熔断，也不能由健康检查触发自愈。
  const upload = await import("./opensandbox-upload-circuit.js");
  t.after(upload.resetOpenSandboxUploadCircuitForTests);
  upload.setOpenSandboxUploadCircuitTestHooks({ autoRestart: false });
  await upload.tripOpenSandboxUploadCircuit("upload_failures_in_window");
  const blocked = await health();
  assert.equal(blocked.opensandbox.error, null);
  assert.equal(blocked.opensandbox.ready, false);
  assert.equal(blocked.ready, false);
  await checkCompose(false);
  assert.equal(getProcessGauge("deepsonar_opensandbox_management_claims_paused"), 0);
  assert.equal(events.length, 2);
  assert.match(events[0]!, /claims_paused.*MANAGEMENT_TIMEOUT/);
  assert.match(events[1]!, /claims_resumed.*MANAGEMENT_INVALID_RESPONSE/);
  const metrics = await renderMetrics();
  assert.match(metrics, /deepsonar_opensandbox_management_claim_transitions_total\{state="paused"\} 1\n/);
  assert.match(metrics, /deepsonar_opensandbox_management_claim_transitions_total\{state="resumed"\} 1\n/);
  for (const text of [...events, metrics]) assert.ok(!text.includes(apiKey) && !text.includes(domain));

  // 同进程维护启停：第二次启动即使复用失败缓存，也必须独立报告暂停，不得伪造恢复。
  mode = "invalid";
  resetOpenSandboxServerStatusForTests();
  for (const count of [3, 4]) {
    const stopPaused = startDispatcher();
    try {
      await t.waitFor(() => assert.equal(getProcessGauge("deepsonar_opensandbox_management_claims_paused"), 1));
      assert.equal(events.length, count);
      assert.match(events.at(-1)!, /claims_paused.*MANAGEMENT_INVALID_RESPONSE/);
    } finally {
      stopPaused();
    }
    assert.equal(getProcessGauge("deepsonar_opensandbox_management_claims_paused"), 0);
  }
}

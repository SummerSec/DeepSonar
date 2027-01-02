import { prepareRuntimeImage } from "./runtime-image-ensure.js";
import { createPullProgress, pullWithProgress } from "./runtime-image-progress.js";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerSystemRoutes } from "./domains/system/routes.js";
import { activateRuntimeImageConfiguration } from "./runtime-image-config-activation.js";
import { createRuntimeImageWarmupCoordinator, DISPATCHER_DISABLED_LOG_AFTER } from "./runtime-image-warmup.js";
import {
  defaultRuntimeImageKey,
  isStartupRequiredRuntimeImage,
  requestRuntimeImagePreparation,
  resolveStartupRuntimeImages,
  RUNTIME_IMAGE_CHANNEL_TIMEOUT_FALLBACK_ERROR,
  RUNTIME_IMAGE_DIGEST_NOT_FOUND_ERROR,
  withSharedAssetsHelperRef,
} from "./runtime-images.js";
import type { sql } from "./db.js";
import { classifyDispatcherFailure } from "./dispatcher.js";
import {
  CREATE_CIRCUIT_COOLDOWN_MS,
  openSandboxCreateCircuitAllowsClaim,
  recordOpenSandboxProvisionFailure,
  resetOpenSandboxCreateCircuitForTests,
} from "./opensandbox-create-circuit.js";
import { RuntimeImageNotReadyError } from "./runtime-images.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("/health remains live and reports ready=false while warmup is pending", async () => {
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({
      status: "preparing", ready: false, attempt: 1, required: 3, error: null, retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: false, started_at: null }),
    officialImageWarnings: () => [],
  });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, true);
  assert.deepEqual(response.json().concurrency_limits, { maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null });
  assert.equal(response.json().ready, false);
  assert.equal(typeof response.json().version, "string");
  assert.equal(response.json().runtime_images.status, "preparing");
  assert.equal(response.json().dispatcher.enabled, false);
  await app.close();
});

test("/health version is DEEPSONAR_VERSION only and ignores DEEPSONAR_IMAGE_TAG (#740)", async () => {
  const previousTag = process.env.DEEPSONAR_IMAGE_TAG;
  const previousVersion = process.env.DEEPSONAR_VERSION;
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({
      status: "ready", ready: true, attempt: 1, required: 3, error: null, retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: true, started_at: "2026-01-01T00:00:00.000Z" }),
    officialImageWarnings: () => [],
  });
  try {
    delete process.env.DEEPSONAR_VERSION;
    process.env.DEEPSONAR_IMAGE_TAG = "0.1.37";
    const legacyOnly = await app.inject({ method: "GET", url: "/health" });
    assert.equal(legacyOnly.statusCode, 200);
    assert.equal(legacyOnly.json().version, "");
    process.env.DEEPSONAR_VERSION = "0.5.6";
    const explicit = await app.inject({ method: "GET", url: "/health" });
    assert.equal(explicit.json().version, "0.5.6");
  } finally {
    await app.close();
    if (previousTag === undefined) delete process.env.DEEPSONAR_IMAGE_TAG;
    else process.env.DEEPSONAR_IMAGE_TAG = previousTag;
    if (previousVersion === undefined) delete process.env.DEEPSONAR_VERSION;
    else process.env.DEEPSONAR_VERSION = previousVersion;
  }
});

test("/health ready requires both warmup and dispatcher", async () => {
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({
      status: "ready", ready: true, attempt: 1, required: 3, error: null, retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: false, started_at: null }),
    officialImageWarnings: () => [],
  });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ready, false);
  assert.equal(typeof response.json().version, "string");
  assert.equal(response.json().dispatcher.enabled, false);
  await app.close();
});

test("/health ready fails closed when OpenSandbox server is down", async () => {
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({
      status: "ready", ready: true, attempt: 1, required: 3, error: null, retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: true, started_at: "2026-01-01T00:00:00.000Z" }),
    officialImageWarnings: () => [],
    openSandboxStatus: () => ({
      level: "error",
      domain: "127.0.0.1:8080",
      checkedAt: "2026-01-01T00:00:00.000Z",
      error: "opensandbox health timed out",
    }),
  });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.ready, false);
  assert.equal(body.opensandbox.level, "error");
  assert.equal("domain" in body.opensandbox, false);
  assert.equal(body.opensandbox.error, "OPENSANDBOX_MANAGEMENT_UNAVAILABLE");
  assert.equal(body.opensandbox.checkedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(body.opensandbox.ready, false);
  assert.equal(body.opensandbox.upload_circuit.state, "closed");
  // #1119：/health 必须同时暴露 create 熔断状态，让失稳窗可由运维与冒烟直接读取。
  assert.equal(body.opensandbox.create_circuit.state, "closed");
  assert.equal(body.opensandbox.create_circuit.episode, 0);
  assert.equal(body.opensandbox.create_circuit.lastTripReason, null);
  assert.equal(body.opensandbox.create_circuit.recentFailures, 0);
  assert.equal(JSON.stringify(body).includes("timed out"), false);
  await app.close();
});

test("warmup starts without blocking liveness and enables dispatch only after preparation", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let dispatchStarts = 0;
  const coordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: async () => [{ image_ref: "base" }],
    prepare: async () => blocked.then(() => ({ attempts: 1, retry_count: 0, failure_class: null, timeout_budget_sec: 300 })),
    onReady: () => { dispatchStarts += 1; },
  });
  coordinator.start();
  assert.equal(coordinator.status().status, "preparing");
  assert.equal(dispatchStarts, 0);
  release();
  await flush();
  assert.equal(coordinator.status().ready, true);
  assert.equal(dispatchStarts, 1);
});

test("consecutive warmup failures emit dispatcher-disabled error after threshold", async () => {
  const logs: Array<{ level: string; message: string }> = [];
  let attempts = 0;
  let coordinator!: ReturnType<typeof createRuntimeImageWarmupCoordinator>;
  coordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: async () => [{ image_ref: "base" }],
    prepare: async () => {
      attempts += 1;
      if (attempts >= DISPATCHER_DISABLED_LOG_AFTER) coordinator.stop();
      throw new Error("missing opt-in image");
    },
    onReady: () => {},
    retryDelaysMs: [1],
    sleep: async () => {},
    log: (level, message) => { logs.push({ level, message }); },
  });
  coordinator.start();
  await flush();
  assert.equal(attempts, DISPATCHER_DISABLED_LOG_AFTER);
  assert.ok(logs.some((item) => item.level === "error" && /dispatcher disabled/.test(item.message)));
});

test("warmup failure stays live, exposes a sanitized failure and retries", async () => {
  let attempts = 0;
  let releaseRetry!: () => void;
  const retry = new Promise<void>((resolve) => { releaseRetry = resolve; });
  const coordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: async () => [{ image_ref: "base" }],
    prepare: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("authorization=secret-token");
    },
    onReady: () => {},
    retryDelaysMs: [1],
    sleep: async () => retry,
  });
  coordinator.start();
  await flush();
  assert.equal(coordinator.status().status, "failed");
  assert.doesNotMatch(coordinator.status().error ?? "", /secret-token/);
  releaseRetry();
  await flush();
  assert.equal(coordinator.status().ready, true);
  assert.equal(attempts, 2);
});

test("warmup runs afterPrepare before enabling dispatch", async () => {
  const order: string[] = [];
  const coordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: async () => [{ image_ref: "base", image_key: "deepsonar-base" }],
    prepare: async () => { order.push("prepare"); },
    afterPrepare: async (refs) => {
      assert.equal(refs[0]?.image_key, "deepsonar-base");
      order.push("preheat");
    },
    onReady: () => { order.push("ready"); },
  });
  coordinator.start();
  await flush();
  assert.deepEqual(order, ["prepare", "preheat", "ready"]);
});

test("startup effective set prepares Base, Audit and Kali once each", async () => {
  const prepared: string[] = [];
  const coordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: async () => [
      { image_ref: "base" }, { image_ref: "audit" }, { image_ref: "kali" }, { image_ref: "base" },
    ],
    prepare: async (ref) => { prepared.push(ref); },
    onReady: () => {},
  });
  coordinator.start();
  await flush();
  assert.deepEqual(prepared, ["base", "audit", "kali"]);
  assert.equal(coordinator.status().required, 3);
});

function officialMeta(projectOptIn = false) {
  return { official: true, project_opt_in: projectOptIn, enabled: true };
}

test("startup resolver derives Base, Audit and Kali from inherit-global role defaults", async () => {
  const snapshots = await resolveStartupRuntimeImages({} as typeof sql, "aliyun-acr", {
    listRoles: async () => [
      { name: "explore", runtime_image_key: null },
      { name: "audit", runtime_image_key: "deepsonar-audit" },
      { name: "test", runtime_image_key: "deepsonar-kali-minimal" },
      { name: "report", runtime_image_key: null },
    ],
    lookupImage: async () => officialMeta(false),
    resolve: async (_db, _projectId, roleName, configuredKey) => {
      const key = configuredKey ?? defaultRuntimeImageKey(roleName);
      const digestChar = key === "deepsonar-base" ? "a" : key === "deepsonar-audit" ? "b" : "c";
      return {
        runtime_image_id: key,
        runtime_image_version_id: key,
        image_key: key,
        image_ref: `registry.invalid/${key}@sha256:${digestChar.repeat(64)}`,
        image_digest: `sha256:${digestChar.repeat(64)}`,
        tools_manifest_sha256: null,
        admission_scan_id: null,
        contract_version: "v1",
        source_kind: "official",
        trust_status: "trusted",
      };
    },
  });
  assert.deepEqual(new Set(snapshots.map((item) => item.image_key)), new Set([
    "deepsonar-base", "deepsonar-audit", "deepsonar-kali-minimal",
  ]));
});

test("startup resolver skips project-opt-in images and still requires official defaults", async () => {
  const resolved: string[] = [];
  const snapshots = await resolveStartupRuntimeImages({} as typeof sql, "aliyun-acr", {
    listRoles: async () => [
      { name: "explore", runtime_image_key: null },
      { name: "audit", runtime_image_key: "deepsonar-audit" },
      { name: "test", runtime_image_key: "deepsonar-kali-minimal" },
      { name: "openharmony-audit", runtime_image_key: "deepsonar-openharmony-audit" },
    ],
    lookupImage: async (imageKey) => officialMeta(imageKey === "deepsonar-openharmony-audit"),
    resolve: async (_db, _projectId, roleName, configuredKey) => {
      const key = configuredKey ?? defaultRuntimeImageKey(roleName);
      resolved.push(key);
      if (key === "deepsonar-openharmony-audit") {
        throw new Error(`角色 ${roleName} 没有可用的可信运行镜像版本（key=${key}）；请先准入 digest 并为项目启用`);
      }
      const digestChar = key === "deepsonar-base" ? "a" : key === "deepsonar-audit" ? "b" : "c";
      return {
        runtime_image_id: key,
        runtime_image_version_id: key,
        image_key: key,
        image_ref: `registry.invalid/${key}@sha256:${digestChar.repeat(64)}`,
        image_digest: `sha256:${digestChar.repeat(64)}`,
        tools_manifest_sha256: null,
        admission_scan_id: null,
        contract_version: "v1",
        source_kind: "official",
        trust_status: "trusted",
      };
    },
  });
  assert.deepEqual(resolved, ["deepsonar-base", "deepsonar-audit", "deepsonar-kali-minimal"]);
  assert.deepEqual(new Set(snapshots.map((item) => item.image_key)), new Set([
    "deepsonar-base", "deepsonar-audit", "deepsonar-kali-minimal",
  ]));
  assert.equal(isStartupRequiredRuntimeImage({ official: true, project_opt_in: true, enabled: true }), false);
  assert.equal(isStartupRequiredRuntimeImage({ official: true, project_opt_in: false, enabled: true }), true);
});

test("async preparation returns immediately and leaves persistence to an explicit retry", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const imageRef = `example.invalid/runtime@${digest}`;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const result = await requestRuntimeImagePreparation(
    [{ image_key: "runtime", image_ref: imageRef }],
    "test",
    { inspect: async () => ({ exists: false }), prepare: async () => blocked.then(() => ({ attempts: 1, retry_count: 0, failure_class: null, timeout_budget_sec: 300 })) },
  );
  assert.equal(result.ready, false);
  if (result.ready) return;
  assert.match(result.task.status, /queued|running/);
  release();
  await flush();
  assert.equal(result.task.status, "succeeded");
});

test("HTTP activation returns 202 and does not persist while preparation is pending", async () => {
  const app = Fastify();
  let persisted = 0;
  app.patch("/channel", async (_req, reply) => {
    const result = await activateRuntimeImageConfiguration({
      refs: [{ image_key: "base", image_ref: `example.invalid/base@sha256:${"b".repeat(64)}` }],
      purpose: "channel:test",
      persist: async () => { persisted += 1; return true; },
      requestPreparation: async () => ({
        ready: false,
        task: {
          task_id: "task", purpose: "channel:test", status: "running", started_at: null,
          finished_at: null, total: 1, completed: 0, items: [],
        },
      }),
    });
    if (result.status === "preparing") return reply.code(202).send(result);
    return reply.send(result);
  });
  const response = await app.inject({ method: "PATCH", url: "/channel" });
  assert.equal(response.statusCode, 202);
  assert.equal(response.json().saved, false);
  assert.equal(persisted, 0);
  await app.close();
});

test("Dispatcher classifies missing local images with a stable metric and persisted reason", () => {
  const result = classifyDispatcherFailure(new RuntimeImageNotReadyError("registry.invalid/base@sha256:deadbeef"));
  assert.equal(result.reason, "runtime_image_not_ready");
  assert.match(result.message, /^runtime_image_not_ready:/);
});

test("/health.runtime_images.error 区分通道超时兜底与 digest not found", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({
      status: "failed",
      ready: false,
      attempt: 2,
      required: 3,
      error: `冻结 runtime image 拉取失败（${digest}）：${RUNTIME_IMAGE_CHANNEL_TIMEOUT_FALLBACK_ERROR}: timeout awaiting response headers`,
      retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: false, started_at: null }),
    officialImageWarnings: () => [],
  });
  const timeoutHealth = await app.inject({ method: "GET", url: "/health" });
  assert.match(timeoutHealth.json().runtime_images.error, /channel timed out, same-digest fallback attempted/);
  assert.doesNotMatch(timeoutHealth.json().runtime_images.error, /digest not found/);
  await app.close();

  const missing = Fastify();
  registerSystemRoutes(missing, {
    concurrencyLimits: async () => null,
    runtimeImageStatus: () => ({
      status: "failed",
      ready: false,
      attempt: 2,
      required: 3,
      error: `冻结 runtime image 拉取失败（${digest}）：${RUNTIME_IMAGE_DIGEST_NOT_FOUND_ERROR}: manifest unknown`,
      retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: false, started_at: null }),
    officialImageWarnings: () => [],
  });
  const missingHealth = await missing.inject({ method: "GET", url: "/health" });
  assert.match(missingHealth.json().runtime_images.error, /digest not found/);
  assert.doesNotMatch(missingHealth.json().runtime_images.error, /same-digest fallback attempted/);
  await missing.close();
});

test("/health surfaces official default image revoked as a warning", async () => {
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({
      status: "ready", ready: true, attempt: 1, required: 3, error: null, retry_at: null,
    }),
    dispatcherStatus: () => ({ enabled: true, started_at: "2026-01-01T00:00:00.000Z" }),
    officialImageWarnings: () => ["official default image deepsonar-base revoked"],
  });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().runtime_images.official_trust_warnings, [
    "official default image deepsonar-base revoked",
  ]);
  await app.close();
});

test("startup warmup 解析结果包含共享资产 helper", async () => {
  const helper = `docker.io/library/busybox@sha256:${"e".repeat(64)}`;
  const snapshots = await resolveStartupRuntimeImages({} as typeof sql, "aliyun-acr", {
    listRoles: async () => [
      { name: "explore", runtime_image_key: null },
      { name: "audit", runtime_image_key: "deepsonar-audit" },
      { name: "test", runtime_image_key: "deepsonar-kali-minimal" },
    ],
    lookupImage: async () => officialMeta(false),
    resolve: async (_db, _projectId, roleName, configuredKey) => {
      const key = configuredKey ?? defaultRuntimeImageKey(roleName);
      const digestChar = key === "deepsonar-base" ? "a" : key === "deepsonar-audit" ? "b" : "c";
      return {
        runtime_image_id: key,
        runtime_image_version_id: key,
        image_key: key,
        image_ref: `registry.invalid/${key}@sha256:${digestChar.repeat(64)}`,
        image_digest: `sha256:${digestChar.repeat(64)}`,
        tools_manifest_sha256: null,
        admission_scan_id: null,
        contract_version: "v1",
        source_kind: "official",
        trust_status: "trusted",
      };
    },
  });
  const refs = withSharedAssetsHelperRef(snapshots, helper);
  assert.equal(refs.at(-1)?.image_key, "shared-assets-helper");
  assert.equal(refs.at(-1)?.image_ref, helper);
  assert.equal(new Set(refs.map((item) => item.image_ref)).size, 4);
});

test("#1119 /health surfaces create circuit open and half_open states", async () => {
  let now = 1_000_000;
  resetOpenSandboxCreateCircuitForTests(() => now);
  const app = Fastify();
  registerSystemRoutes(app, {
    concurrencyLimits: async () => ({ maxGlobalJobs: null, maxJobsPerProject: 3, maxConcurrentProvisioning: null }),
    runtimeImageStatus: () => ({ status: "ready", ready: true, attempt: 1, required: 0, error: null, retry_at: null }),
    dispatcherStatus: () => ({ enabled: true, started_at: "2026-01-01T00:00:00.000Z" }),
    officialImageWarnings: () => [],
    openSandboxStatus: () => ({ level: "ok", domain: "127.0.0.1:8080", checkedAt: "2026-01-01T00:00:00.000Z", error: null }),
  });
  try {
    recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
    recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
    const open = (await app.inject({ method: "GET", url: "/health" })).json();
    assert.equal(open.opensandbox.create_circuit.state, "open");
    assert.equal(open.ready, false);
    assert.equal(open.opensandbox.ready, false);
    assert.match(String(open.opensandbox.create_circuit.lastTripReason), /SANDBOX_START_FAILED/);
    assert.ok(open.opensandbox.create_circuit.openedAt);
    // 冷却后 half_open：/health 必须如实反映 canary 放行状态。
    now += CREATE_CIRCUIT_COOLDOWN_MS;
    assert.equal(openSandboxCreateCircuitAllowsClaim().canary, true);
    const half = (await app.inject({ method: "GET", url: "/health" })).json();
    assert.equal(half.opensandbox.create_circuit.state, "half_open");
    assert.equal(half.ready, true);
    assert.equal(half.opensandbox.ready, true);
  } finally {
    resetOpenSandboxCreateCircuitForTests();
    await app.close();
  }
});

test("layer snapshots exclude cached bytes and unknown totals, and never count extraction twice", () => {
  const update = createPullProgress();
  update({ id: "a", status: "Pulling fs layer" });
  update({ id: "b", status: "Pulling fs layer" });
  const a = { id: "a", status: "Downloading", progressDetail: { current: 20, total: 40 } };
  assert.deepEqual(update(a), { stage: "downloading", downloaded_bytes: 20, total_bytes: null });
  update(a);
  update({ id: "c", status: "Already exists" });
  assert.deepEqual(update({ id: "b", status: "Downloading", progressDetail: { current: 10, total: 60 } }),
    { stage: "downloading", downloaded_bytes: 30, total_bytes: 100 });
  update({ id: "a", status: "Download complete" });
  update({ id: "b", status: "Download complete" });
  assert.deepEqual(update({ id: "a", status: "Extracting", progressDetail: { current: 200, total: 400 } }),
    { stage: "extracting", downloaded_bytes: 100, total_bytes: 100 });
});

test("Docker stream parses fragmented counters, preserves the digest and rejects in-band errors", async () => {
  const path = process.platform === "win32" ? `\\\\.\\pipe\\ds-${randomUUID()}` : join(tmpdir(), `ds-${randomUUID()}.sock`);
  const digest = "sha256:" + "a".repeat(64);
  let fail = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    assert.equal(req.method, "POST");
    assert.equal(url.pathname, "/images/create");
    assert.equal(url.searchParams.get("fromImage"), "example.invalid/base");
    assert.equal(url.searchParams.get("tag"), digest);
    res.write('{"status":"Downloading","id":"a","progressDetail":');
    res.end('{"current":32,"total":64}}\n' + (fail ? '{"error":"network timeout"}' : ""));
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  try {
    let count = 0;
    await pullWithProgress(path, "example.invalid/base@" + digest, 5000, p => { count += p.downloaded_bytes!; });
    assert.equal(count, 32);
    fail = true;
    await assert.rejects(pullWithProgress(path, "example.invalid/base@" + digest, 5000, () => {}), /network timeout/);
  } finally { server.close(); }
});

test("warmup snapshots track exact versions, retries and gateway without publishing registry URLs", async () => {
  let release!: () => void;
  let releaseGateway!: () => void;
  let ready = false;
  const coordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: async () => [{ image_ref: "base" }, { image_ref: "base" },
      { image_ref: "registry.invalid/private", image_key: "audit", image_version: "v2" }],
    prepare: async (ref, report) => {
      if (ref === "base") return;
      report({ stage: "downloading", downloaded_bytes: 64, total_bytes: null }, 2);
      await new Promise<void>(resolve => { release = resolve; });
    },
    afterPrepare: () => new Promise<void>(resolve => { releaseGateway = resolve; }),
    onReady: () => { ready = true; },
  });
  coordinator.start();
  await flush();
  const snapshot = coordinator.status();
  assert.equal(snapshot.required, 2);
  assert.deepEqual(snapshot.progress, { completed: 1, image: "audit", version: "v2", stage: "downloading",
    downloaded_bytes: 64, total_bytes: null, pull_attempt: 2, failure: null });
  assert.doesNotMatch(JSON.stringify(snapshot), /registry.invalid/);
  release(); await flush();
  assert.equal(coordinator.status().progress?.stage, "gateway");
  assert.equal(snapshot.progress?.completed, 1);
  assert.equal(ready, false);
  releaseGateway(); await flush();
  assert.equal(ready, true);
});

for (const generation of ["", "already-activated"]) {
  test(`restart (${generation || "baseline"}) serves history across a slow pull, failure and retry until gateway is ready`, async () => {
    const { createPlatformMaintenanceGate, registerPlatformMaintenanceGuard } = await import("./platform-maintenance.js");
    const app = Fastify();
    let starts = 0;
    const gate = createPlatformMaintenanceGate({
      identity: { generation, version: "v1" },
      readState: async () => ({ phase: "active", generation, target_version: "v1",
        runtime_role: generation ? "current" : "", current_role: "current" }),
      start: () => { starts++; },
    });
    await gate.refresh();
    gate.enableWarmupConsole();
    registerPlatformMaintenanceGuard(app, gate, "v1");
    app.get("/auth/status", async () => ({ auth_required: true }));
    app.post("/auth/login", async () => ({ ok: true }));
    app.get("/jobs", async () => []);
    app.get("/jobs/:id", async () => ({ id: "1" }));
    function deferred() {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject };
    }
    const pull = deferred();
    const retry = deferred();
    const gateway = deferred();
    let pulls = 0;
    const coordinator = createRuntimeImageWarmupCoordinator({
      resolveRefs: async () => [{ image_ref: "base" }],
      prepare: async () => { if (++pulls === 1) await pull.promise; },
      sleep: () => retry.promise,
      afterPrepare: () => gateway.promise,
      onReady: () => { gate.setBootReady(); void gate.refresh(); },
      log: () => {},
    });
    registerSystemRoutes(app, {
      runtimeImageStatus: coordinator.status,
      dispatcherStatus: () => ({ enabled: gate.active(), started_at: null }),
      concurrencyLimits: async () => null, officialImageWarnings: () => [],
      openSandboxStatus: () => ({ level: "ok", domain: "local", checkedAt: "", error: null }),
    });
    const check = async (status: string) => {
      for (const url of ["/auth/status", "/jobs", "/jobs/1"]) assert.equal((await app.inject(url)).statusCode, 200);
      assert.equal((await app.inject({ method: "POST", url: "/auth/login" })).statusCode, 200);
      const health = (await app.inject("/health")).json();
      assert.equal(health.runtime_images.status, status);
      assert.equal(health.ready, status === "ready");
      assert.equal(starts, status === "ready" ? 1 : 0);
      assert.doesNotMatch(JSON.stringify(health), /secret-token/);
    };
    try {
      coordinator.start(); await flush();
      await check("preparing");
      pull.reject(new Error("network timeout token=secret-token")); await flush();
      await check("failed");
      retry.resolve(); await flush();
      await check("preparing");
      assert.equal(coordinator.status().progress?.stage, "gateway");
      gateway.resolve(); await flush();
      await check("ready");
    } finally { coordinator.stop(); gate.close(); await app.close(); }
  });
}

test("startup health limits image details to unscoped image readers and never caches the response", async () => {
  const app = Fastify();
  const progress = { stage: "downloading" as const, image: "private-base", version: "internal-v3",
    completed: 1, total_bytes: 100, downloaded_bytes: 15, pull_attempt: 2, failure: "disk_full" as const };
  let actor: import("./auth.js").Actor | undefined;
  app.addHook("onRequest", async req => { req.actor = actor; });
  registerSystemRoutes(app, {
    runtimeImageStatus: () => ({ status: "failed", ready: false, required: 2, attempt: 1, error: "disk_full",
      retry_at: null, progress }),
    concurrencyLimits: async () => null,
    officialImageWarnings: () => [],
    openSandboxStatus: () => ({ level: "error", domain: "127.0.0.1:8080", checkedAt: "2027-01-02T00:00:00.000Z",
      error: "OPENSANDBOX_MANAGEMENT_HTTP_502" }),
  });
  try {
    assert.equal((await app.inject("/health/startup")).statusCode, 401);
    actor = { type: "api_token", id: "test", name: "test", projectId: null, scopes: ["tasks:read", "images:read"] };
    const publicHealth = await app.inject("/health");
    assert.equal(publicHealth.json().runtime_images.progress, undefined);
    assert.doesNotMatch(publicHealth.payload, /internal-v3|private-base|disk_full/);
    const authorized = await app.inject("/health/startup");
    assert.deepEqual(authorized.json().runtime_images.progress, progress);
    assert.deepEqual(authorized.json().opensandbox, publicHealth.json().opensandbox);
    assert.equal(authorized.json().opensandbox.error, "OPENSANDBOX_MANAGEMENT_HTTP_502");
    assert.doesNotMatch(authorized.payload, /127\.0\.0\.1|redacted|"domain"/);
    assert.match(String(authorized.headers["cache-control"]), /no-store/);
    for (const access of [{ projectId: "limited", scopes: ["admin"] }, { projectId: null, scopes: ["tasks:read"] }]) {
      actor = { ...actor, ...access };
      const limited = await app.inject("/health/startup");
      assert.equal(limited.json().runtime_images.progress.downloaded_bytes, 15);
      assert.doesNotMatch(limited.payload, /internal-v3|private-base|disk_full/);
    }
  } finally { await app.close(); }
});

test("warmup preserves the pull failure class even when the digest contains 401 or 403", async () => {
  for (const [prefix, message, expected, attempts] of [
    ["aaa", "network timeout", "timeout", 2],
    ["401", "network timeout", "timeout", 2],
    ["403", "network timeout", "timeout", 2],
    ["aaa", "unauthorized", "auth", 1],
  ] as const) {
    const ref = `registry.invalid/base@sha256:${prefix.padEnd(64, "a")}`;
    let calls = 0;
    const coordinator = createRuntimeImageWarmupCoordinator({
      resolveRefs: async () => [{ image_ref: ref }],
      prepare: (image, report) => prepareRuntimeImage(image, {
        inspect: async () => ({ exists: false }),
        pull: async () => { calls++; throw new Error(message); },
      }, report),
      sleep: () => new Promise<void>(() => {}),
      log: () => {},
      onReady: () => assert.fail("failed pull must not enable dispatch"),
    });
    coordinator.start();
    await flush();
    const status = coordinator.status();
    coordinator.stop();
    assert.equal(status.status, "failed");
    assert.equal(status.progress?.failure, expected, prefix);
    assert.equal(status.progress?.pull_attempt, attempts);
    assert.equal(calls, attempts);
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS,
  RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC,
  runtimeImageRegistryNextSyncDelayMs,
} from "./runtime-image-registry-timing.js";

const configKey = "DEEPSONAR_RUNTIME_REGISTRY_SYNC_SEC";
const loader = new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href;

function readInterval(raw?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, DEEPSONAR_OFFLINE_PREFLIGHT: "1" };
  delete env[configKey];
  if (raw !== undefined) env[configKey] = raw;
  const child = spawnSync(process.execPath, ["--import", loader, "--input-type=module", "-e", `
    const {config,configInputErrors}=await import(${JSON.stringify(new URL("./config.ts", import.meta.url).href)});
    console.log(JSON.stringify({seconds:config.images.registrySyncSec,invalid:configInputErrors.has(${JSON.stringify(configKey)})}));
  `], { env, cwd: tmpdir(), encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as { seconds: number; invalid: boolean };
}

test("registry interval defaults and valid whole seconds remain unchanged", () => {
  for (const raw of [undefined, ""]) assert.deepEqual(readInterval(raw), { seconds: 3600, invalid: false });
  for (const seconds of [1, 30, 3600, RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC]) {
    assert.deepEqual(readInterval(String(seconds)), { seconds, invalid: false });
  }
});

test("zero, fractional and overflowing registry intervals use the safe default and record the field", () => {
  for (const raw of ["0", "-1", "0.000001", "1.5", String(RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC + 1),
    "1e100", "Infinity", "NaN", "invalid-value"]) {
    assert.deepEqual(readInterval(raw), { seconds: 3600, invalid: true }, raw);
  }
});

test("normal refresh and fallback retry never expose unsafe timer delays", () => {
  for (const input of [0, -1, 0.001, 999, 1000.5, NaN, Infinity, -Infinity,
    RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS + 1, Number.MAX_VALUE]) {
    assert.equal(runtimeImageRegistryNextSyncDelayMs(input, false), 3_600_000, String(input));
    assert.equal(runtimeImageRegistryNextSyncDelayMs(input, true), 60_000, String(input));
  }
  for (const interval of [1000, 30_000, 3_600_000, RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS]) {
    assert.equal(runtimeImageRegistryNextSyncDelayMs(interval, false), interval);
    assert.equal(runtimeImageRegistryNextSyncDelayMs(interval, true), Math.min(interval, 60_000));
  }
});

test("invalid intervals wait through the real timer API instead of spinning at 1 ms", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let refreshed = 0, retried = 0;
  setTimeout(() => { refreshed++; }, runtimeImageRegistryNextSyncDelayMs(0, false));
  setTimeout(() => { retried++; }, runtimeImageRegistryNextSyncDelayMs(RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS + 1, true));
  t.mock.timers.tick(59_999);
  assert.deepEqual({ refreshed, retried }, { refreshed: 0, retried: 0 });
  t.mock.timers.tick(1);
  assert.deepEqual({ refreshed, retried }, { refreshed: 0, retried: 1 });
  t.mock.timers.tick(3_600_000 - 60_000);
  assert.deepEqual({ refreshed, retried }, { refreshed: 1, retried: 1 });
});

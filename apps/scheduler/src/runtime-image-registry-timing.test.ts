import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PREFLIGHT_SCHEMA, type PreflightResult } from "./platform-upgrade-preflight-contract.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import {
  RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS,
  RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC,
  runtimeImageRegistryNextSyncDelayMs,
} from "./runtime-image-registry-timing.js";

const configKey = "DEEPSONAR_RUNTIME_REGISTRY_SYNC_SEC";
const loader = new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href;

function readInterval(raw?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DEEPSONAR_OFFLINE_PREFLIGHT;
  delete env[configKey];
  if (raw !== undefined) env[configKey] = raw;
  const child = spawnSync(process.execPath, ["--import", loader, "--input-type=module", "-e", `
    const {config,configInputErrors}=await import(${JSON.stringify(new URL("./config.ts", import.meta.url).href)});
    console.log(JSON.stringify({seconds:config.images.registrySyncSec,invalid:configInputErrors.has(${JSON.stringify(configKey)})}));
  `], { env, cwd: tmpdir(), encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as { seconds: number; invalid: boolean };
}

function assertPreflight(raw: string | undefined, invalid: boolean) {
  const environment: Record<string, string> = { AGENT_MODE: "fake" };
  if (raw !== undefined) environment[configKey] = raw;
  const snapshot = {
    schema: PREFLIGHT_SCHEMA, database_schema_version: SCHEMA_VERSION, target_schema_version: SCHEMA_VERSION,
    environment, global_settings: [{ id: "global", rules_json: {}, runtime_registry_channel: "github" }],
    projects: [], agent_roles: [], role_configs: [], role_config_files: [],
    runtime_images: [], runtime_image_versions: [], credentials: [],
  };
  const cli = fileURLToPath(new URL("./platform-upgrade-preflight-cli.ts", import.meta.url));
  const child = spawnSync(process.execPath, ["--import", loader, cli], {
    input: JSON.stringify(snapshot), cwd: tmpdir(), encoding: "utf8", timeout: 30000,
  });
  assert.equal(child.status, invalid ? 1 : 0, child.stderr || child.stdout);
  assert.equal(child.stderr, "");
  const result = JSON.parse(child.stdout) as PreflightResult;
  assert.equal(result.ok, !invalid);
  assert.deepEqual(result.blocking_errors.map(({ code, location }) => ({ code, location })), invalid
    ? [{ code: "INVALID_BOOTSTRAP_VALUE", location: `environment.${configKey}` }]
    : []);
  if (raw === "invalid-value") assert.equal(child.stdout.includes(raw), false);
}

test("registry interval defaults and valid whole seconds remain unchanged", () => {
  for (const raw of [undefined, ""]) {
    assert.deepEqual(readInterval(raw), { seconds: 3600, invalid: false });
    assertPreflight(raw, false);
  }
  for (const seconds of [1, 30, 3600, RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC]) {
    assert.deepEqual(readInterval(String(seconds)), { seconds, invalid: false });
    assertPreflight(String(seconds), false);
  }
});

test("invalid registry intervals fall back at normal startup but block the actual upgrade preflight CLI", () => {
  for (const raw of ["0", "-1", "0.000001", "1.5", String(RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC + 1),
    "1e100", "Infinity", "NaN", "invalid-value"]) {
    assert.deepEqual(readInterval(raw), { seconds: 3600, invalid: true }, raw);
    assertPreflight(raw, true);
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

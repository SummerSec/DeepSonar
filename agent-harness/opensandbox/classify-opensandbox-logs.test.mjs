import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LOG_CATEGORIES,
  classifyLogLine,
  classifyOpenSandboxLogs,
  formatClassificationReport,
  sanitizeLogLine,
} from "./classify-opensandbox-logs.mjs";

const scriptPath = fileURLToPath(new URL("./classify-opensandbox-logs.mjs", import.meta.url));
const repoRoot = path.resolve(path.dirname(scriptPath), "../..");

test("1.3.0 host port conflict log classifies as unrecovered port_bind_conflict (including full-length #1642/#1626 lines)", () => {
  const sample = [
    '\u001b[33mWARNING\u001b[0m:  2026-12-15 03:24:46+0000 [-] opensandbox_server.services.docker.docker_service: sandbox=69d70877-470a-432c-b620-7461e13ea95f | action=start egress sidecar | duration=115.08 | error=500 Server Error for http+docker://localhost/v1.48/containers/d797f0dcb0c2a02f9548d3d87e64832bc3d143a3b5c00b47ceb53f2428c5c68b/start: Internal Server Error ("failed to set up container networking: driver failed programming external connectivity on endpoint sandbox-egress-69d70877-470a-432c-b620-7461e13ea95f (6f86d81b87f43cb3a2b279bd8824f29ee77840043c5b1fff12aef6fa1be31346): failed to bind host port for 0.0.0.0:45952:172.17.0.2:44772/tcp: address already in use")',
  ].join("\n");
  const result = classifyOpenSandboxLogs(sample);
  assert.equal(result.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.deepEqual(result.categories, [LOG_CATEGORIES.PORT_BIND_CONFLICT]);
  assert.equal(result.counts.port_bind_conflict, 1);
  assert.equal(result.counts.port_bind_conflict_retried, 0);
  assert.equal(result.unrecovered_port_conflicts, 1);
  assert.equal(result.recovered_port_conflicts, false);
  assert.doesNotMatch(result.samples[0].line, /\u001b\[/);
  assert.match(result.samples[0].line, /address already in use/);
});

test("1.3.1 retried host port conflict distinguishes recovery vs retry exhaustion", () => {
  const recovered = classifyOpenSandboxLogs([
    'WARNING: sandbox=sbx-1 | action=start egress sidecar | error=500 ("failed to bind host port for 0.0.0.0:43201:172.17.0.2:44772/tcp: address already in use")',
    "WARNING: sandbox sbx-1: egress sidecar start failed on attempt 1/3 due to host port conflict: address already in use. Retrying with fresh ports.",
  ].join("\n"));
  assert.equal(recovered.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.equal(recovered.counts.port_bind_conflict, 1);
  assert.equal(recovered.counts.port_bind_conflict_retried, 1);
  assert.equal(recovered.unrecovered_port_conflicts, 0);
  assert.equal(recovered.recovered_port_conflicts, true);

  const exhausted = classifyOpenSandboxLogs([
    'WARNING: sandbox=sbx-2 | action=start egress sidecar | error=500 ("port is already allocated")',
    "WARNING: sandbox sbx-2: egress sidecar start failed on attempt 1/3 due to host port conflict: port is already allocated. Retrying with fresh ports.",
    'WARNING: sandbox=sbx-2 | action=start egress sidecar | error=500 ("port is already allocated")',
    "WARNING: sandbox sbx-2: egress sidecar start failed on attempt 2/3 due to host port conflict: port is already allocated. Retrying with fresh ports.",
    'WARNING: sandbox=sbx-2 | action=start egress sidecar | error=500 ("port is already allocated")',
  ].join("\n"));
  assert.equal(exhausted.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.equal(exhausted.counts.port_bind_conflict, 3);
  assert.equal(exhausted.counts.port_bind_conflict_retried, 2);
  assert.equal(exhausted.unrecovered_port_conflicts, 1);
  assert.equal(exhausted.recovered_port_conflicts, false);
});

test("image pull failure classifies distinctly from port conflict, cache miss inspect, and service startup", () => {
  for (const line of [
    "pinned egress sidecar image could not be pulled: ghcr.io/summersec/deepsonar-egress@sha256:aaa",
    "WARNING: sandbox=sbx-3 | action=pull image 127.0.0.1:1/missing@sha256:aaa | duration=12.3 | error=500 Server Error for http+docker://localhost/v1.48/images/create: connection refused",
    "ERROR: Failed to pull image docker.io/opensandbox/execd@sha256:abc: toomanyrequests: You have reached your pull rate limit",
  ]) {
    const result = classifyOpenSandboxLogs(line);
    assert.equal(result.primary_category, LOG_CATEGORIES.IMAGE_PULL_FAILED, line);
    assert.deepEqual(result.categories, [LOG_CATEGORIES.IMAGE_PULL_FAILED]);
    assert.equal(result.counts.port_bind_conflict, 0);
    assert.equal(result.counts.service_startup_failed, 0);
  }
  const cacheMiss = classifyOpenSandboxLogs(
    "WARNING: sandbox=sbx-3 | action=inspect image busybox@sha256:aaa | duration=1.1 | error=404 Client Error: Not Found (\"No such image\")",
  );
  assert.equal(cacheMiss.primary_category, LOG_CATEGORIES.NONE);
  assert.equal(cacheMiss.counts.image_pull_failed, 0);
});

test("service startup failures classify distinctly from port conflict and image pull", () => {
  for (const line of [
    "SANDBOX_RESOURCE_LIMITS_UNSUPPORTED: Engine reports unenforceable resource limits",
    "OPENSANDBOX_MANAGEMENT_UNAVAILABLE",
    "Pinned OpenSandbox server did not become healthy",
    "ERROR: Egress sidecar did not become ready within 60s for sandbox sbx-4",
    "WARNING: sandbox=sbx-5 | action=start egress sidecar | error=500 permission denied while starting container",
    "pydantic_core._pydantic_core.ValidationError: 1 validation error for AppConfig",
  ]) {
    const result = classifyOpenSandboxLogs(line);
    assert.equal(result.primary_category, LOG_CATEGORIES.SERVICE_STARTUP_FAILED, line);
    assert.deepEqual(result.categories, [LOG_CATEGORIES.SERVICE_STARTUP_FAILED]);
    assert.equal(result.counts.port_bind_conflict, 0);
    assert.equal(result.counts.image_pull_failed, 0);
  }
});

test("raw HTTP traffic payloads, PEM keys, and credentials are dropped or redacted", () => {
  const secretKey = "ci-synthetic-super-secret-key-999";
  const bearerJwt = "eyJhbGciOiJFUzUxMiJ9.eyJzdWIiOiJzYngifQ.sig1234567890";
  const noisy = [
    "GET /v1/private?secret=foo HTTP/1.1",
    "HTTP/1.1 200 OK",
    `Authorization: Bearer ${bearerJwt}`,
    `OPEN-SANDBOX-API-KEY: ${secretKey}`,
    "Cookie: session=raw-cookie-val",
    "-----BEGIN EC PRIVATE KEY-----",
    '{"records.ndjson": "raw_http request_body=leaked-payload"}',
    `WARNING: sandbox=sbx-6 | action=start egress sidecar | error=failed to bind host port OPEN_SANDBOX_API_KEY=${secretKey} token=egress-secret-abc Authorization: Bearer ${bearerJwt} https://alice:pass123@proxy.invalid/path /home/runner/work/secret`,
  ].join("\n");

  const result = classifyOpenSandboxLogs(noisy);
  const formatted = formatClassificationReport(result);
  assert.equal(result.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.equal(result.counts.dropped_sensitive_lines, 7);
  assert.equal(result.samples.length, 1);
  assert.doesNotMatch(formatted, new RegExp(secretKey));
  assert.doesNotMatch(formatted, /egress-secret-abc|raw-cookie-val|leaked-payload|pass123|sig1234567890|BEGIN EC PRIVATE KEY|GET \/v1\/private/);
  assert.match(formatted, /Authorization: <redacted>/);
  assert.match(formatted, /OPEN_SANDBOX_API_KEY=<redacted>/i);
  assert.match(formatted, /token=<redacted>/i);
  assert.match(formatted, /https:\/\/<redacted>@proxy\.invalid/);
  assert.match(formatted, /<redacted-home-path>/);
  assert.equal(sanitizeLogLine("POST /upload HTTP/1.1"), null);
  assert.equal(classifyLogLine("Host: secret.internal").dropped, true);
});

test("CLI handles missing container and docker timeout cleanly with exit 0", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "os-log-cls-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const res = spawnSync(process.execPath, [scriptPath, "--container", "missing-os", "--note", "Pinned OpenSandbox server did not become healthy"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /opensandbox_log_primary_category=service_startup_failed/);
    assert.match(res.stdout, /opensandbox_container_status=missing-os:unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CI and Release workflows wire classified OpenSandbox diagnostics instead of raw log dumps", () => {
  for (const rel of [
    ".github/workflows/ci.yml",
    ".github/workflows/reverse-runtime.yml",
    ".github/workflows/release.yml",
  ]) {
    const text = readFileSync(path.join(repoRoot, rel), "utf8");
    assert.match(text, /node agent-harness\/opensandbox\/classify-opensandbox-logs\.mjs/, `${rel} must use log classifier`);
    assert.doesNotMatch(text, /docker logs --tail \d+ deepsonar-opensandbox/, `${rel} must not dump raw opensandbox logs`);
  }
});

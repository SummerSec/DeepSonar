import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LOG_CATEGORIES,
  LOG_CLASSIFICATION_SCHEMA,
  LOG_ERROR_CODES,
  classifyLogLine,
  classifyOpenSandboxLogs,
  formatClassificationReport,
} from "./classify-opensandbox-logs.mjs";

const scriptPath = fileURLToPath(new URL("./classify-opensandbox-logs.mjs", import.meta.url));
const repoRoot = path.resolve(path.dirname(scriptPath), "../..");
const ALLOWED_CATEGORIES = new Set(Object.values(LOG_CATEGORIES));
const ALLOWED_ERROR_CODES = new Set(Object.values(LOG_ERROR_CODES));

function assertAllowlistOnlyResult(result) {
  assert.equal(result.schema, LOG_CLASSIFICATION_SCHEMA);
  assert.equal("samples" in result, false, "free-text samples must never be serialized");
  assert.ok(ALLOWED_CATEGORIES.has(result.primary_category));
  for (const cat of result.categories) assert.ok(ALLOWED_CATEGORIES.has(cat));
  for (const code of result.error_codes) assert.ok(ALLOWED_ERROR_CODES.has(code));
  assert.deepEqual(Object.keys(result.error_code_counts).sort(), [...result.error_codes].sort());
}

test("1.3.0 full-length host port conflict log emits only allowlisted category, code, and counts", () => {
  const sample = [
    '\u001b[33mWARNING\u001b[0m:  2026-12-15 03:24:46+0000 [-] opensandbox_server.services.docker.docker_service: sandbox=69d70877-470a-432c-b620-7461e13ea95f | action=start egress sidecar | duration=115.08 | error=500 Server Error for http+docker://localhost/v1.48/containers/d797f0dcb0c2a02f9548d3d87e64832bc3d143a3b5c00b47ceb53f2428c5c68b/start: Internal Server Error ("failed to set up container networking: driver failed programming external connectivity on endpoint sandbox-egress-69d70877-470a-432c-b620-7461e13ea95f (6f86d81b87f43cb3a2b279bd8824f29ee77840043c5b1fff12aef6fa1be31346): failed to bind host port for 0.0.0.0:45952:172.17.0.2:44772/tcp: address already in use")',
  ].join("\n");
  const result = classifyOpenSandboxLogs(sample);
  assertAllowlistOnlyResult(result);
  assert.equal(result.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.deepEqual(result.categories, [LOG_CATEGORIES.PORT_BIND_CONFLICT]);
  assert.deepEqual(result.error_codes, [LOG_ERROR_CODES.PORT_BIND_ADDRESS_IN_USE]);
  assert.equal(result.counts.port_bind_conflict, 1);
  assert.equal(result.counts.port_bind_conflict_retried, 0);
  assert.equal(result.unrecovered_port_conflicts, 1);
  assert.equal(result.recovered_port_conflicts, false);

  const text = formatClassificationReport(result);
  const jsonText = JSON.stringify(result);
  for (const out of [text, jsonText]) {
    assert.doesNotMatch(out, /69d70877|d797f0dcb0|45952|172\.17\.0\.2|\u001b\[/);
  }
});

test("1.3.1 retried host port conflict distinguishes recovery vs retry exhaustion", () => {
  const recovered = classifyOpenSandboxLogs([
    'WARNING: sandbox=sbx-1 | action=start egress sidecar | error=500 ("failed to bind host port for 0.0.0.0:43201:172.17.0.2:44772/tcp: address already in use")',
    "WARNING: sandbox sbx-1: egress sidecar start failed on attempt 1/3 due to host port conflict: address already in use. Retrying with fresh ports.",
  ].join("\n"));
  assertAllowlistOnlyResult(recovered);
  assert.equal(recovered.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.equal(recovered.counts.port_bind_conflict, 1);
  assert.equal(recovered.counts.port_bind_conflict_retried, 1);
  assert.equal(recovered.unrecovered_port_conflicts, 0);
  assert.equal(recovered.recovered_port_conflicts, true);
  assert.deepEqual(recovered.error_codes, [
    LOG_ERROR_CODES.PORT_BIND_ADDRESS_IN_USE,
    LOG_ERROR_CODES.PORT_BIND_CONFLICT_RETRIED,
  ]);

  const exhausted = classifyOpenSandboxLogs([
    'WARNING: sandbox=sbx-2 | action=start egress sidecar | error=500 ("port is already allocated")',
    "WARNING: sandbox sbx-2: egress sidecar start failed on attempt 1/3 due to host port conflict: port is already allocated. Retrying with fresh ports.",
    'WARNING: sandbox=sbx-2 | action=start egress sidecar | error=500 ("port is already allocated")',
    "WARNING: sandbox sbx-2: egress sidecar start failed on attempt 2/3 due to host port conflict: port is already allocated. Retrying with fresh ports.",
    'WARNING: sandbox=sbx-2 | action=start egress sidecar | error=500 ("port is already allocated")',
  ].join("\n"));
  assertAllowlistOnlyResult(exhausted);
  assert.equal(exhausted.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.equal(exhausted.counts.port_bind_conflict, 3);
  assert.equal(exhausted.counts.port_bind_conflict_retried, 2);
  assert.equal(exhausted.unrecovered_port_conflicts, 1);
  assert.equal(exhausted.recovered_port_conflicts, false);
  assert.deepEqual(exhausted.error_code_counts, {
    [LOG_ERROR_CODES.PORT_BIND_ALREADY_ALLOCATED]: 3,
    [LOG_ERROR_CODES.PORT_BIND_CONFLICT_RETRIED]: 2,
  });
});

test("image pull failure classifies distinctly from port conflict, cache miss inspect, and service startup", () => {
  const cases = [
    [
      "pinned egress sidecar image could not be pulled: ghcr.io/summersec/deepsonar-egress@sha256:aaa",
      LOG_ERROR_CODES.IMAGE_PULL_EGRESS_PREPULL_FAILED,
    ],
    [
      "WARNING: sandbox=sbx-3 | action=pull image 127.0.0.1:1/missing@sha256:aaa | duration=12.3 | error=500 Server Error for http+docker://localhost/v1.48/images/create: connection refused",
      LOG_ERROR_CODES.IMAGE_PULL_DAEMON_FAILED,
    ],
    [
      "ERROR: Failed to pull image docker.io/opensandbox/execd@sha256:abc: toomanyrequests: You have reached your pull rate limit",
      LOG_ERROR_CODES.IMAGE_PULL_RATE_LIMITED,
    ],
    [
      "ERROR: manifest unknown for registry.invalid/ns/img@sha256:abc",
      LOG_ERROR_CODES.IMAGE_PULL_MANIFEST_NOT_FOUND,
    ],
  ];
  for (const [line, expectedCode] of cases) {
    const result = classifyOpenSandboxLogs(line);
    assertAllowlistOnlyResult(result);
    assert.equal(result.primary_category, LOG_CATEGORIES.IMAGE_PULL_FAILED, line);
    assert.deepEqual(result.categories, [LOG_CATEGORIES.IMAGE_PULL_FAILED]);
    assert.deepEqual(result.error_codes, [expectedCode]);
    assert.equal(result.counts.port_bind_conflict, 0);
    assert.equal(result.counts.service_startup_failed, 0);
  }
  const cacheMiss = classifyOpenSandboxLogs(
    'WARNING: sandbox=sbx-3 | action=inspect image busybox@sha256:aaa | duration=1.1 | error=404 Client Error: Not Found ("No such image")',
  );
  assertAllowlistOnlyResult(cacheMiss);
  assert.equal(cacheMiss.primary_category, LOG_CATEGORIES.NONE);
  assert.equal(cacheMiss.counts.image_pull_failed, 0);
});

test("service startup failures classify distinctly from port conflict and image pull", () => {
  const cases = [
    ["SANDBOX_RESOURCE_LIMITS_UNSUPPORTED: Engine reports unenforceable resource limits", LOG_ERROR_CODES.SERVICE_RESOURCE_LIMITS_UNSUPPORTED],
    ["OPENSANDBOX_MANAGEMENT_UNAVAILABLE", LOG_ERROR_CODES.SERVICE_MANAGEMENT_UNAVAILABLE],
    ["OPENSANDBOX_IPV6_PROBE_FAILED: check kernel and redirect rules", LOG_ERROR_CODES.SERVICE_IPV6_UNAVAILABLE],
    ["Pinned OpenSandbox server did not become healthy", LOG_ERROR_CODES.SERVICE_HEALTHCHECK_TIMEOUT],
    ["ERROR: Egress sidecar did not become ready within 60s for sandbox sbx-4", LOG_ERROR_CODES.SERVICE_EGRESS_NOT_READY],
    [
      'WARNING: sandbox=sbx-v4 | action=start egress sidecar | error=500 ("OCI runtime create failed: open /proc/sys/net/ipv6/conf/all/disable_ipv6: no such file or directory")',
      LOG_ERROR_CODES.SERVICE_IPV6_UNAVAILABLE,
    ],
    [
      "ERROR: failed to install iptables redirect: iptables command failed: exit status 3 (output: ip6tables v1.8.9 (nf_tables): can't initialize ip6tables table `nat': Address family not supported by protocol)",
      LOG_ERROR_CODES.SERVICE_IPV6_UNAVAILABLE,
    ],
    ["WARNING: sandbox=sbx-5 | action=start egress sidecar | error=500 permission denied while starting container", LOG_ERROR_CODES.SERVICE_CONTAINER_START_FAILED],
    ["pydantic_core._pydantic_core.ValidationError: 1 validation error for AppConfig", LOG_ERROR_CODES.SERVICE_CONFIG_INVALID],
  ];
  for (const [line, expectedCode] of cases) {
    const result = classifyOpenSandboxLogs(line);
    assertAllowlistOnlyResult(result);
    assert.equal(result.primary_category, LOG_CATEGORIES.SERVICE_STARTUP_FAILED, line);
    assert.deepEqual(result.categories, [LOG_CATEGORIES.SERVICE_STARTUP_FAILED]);
    assert.deepEqual(result.error_codes, [expectedCode]);
    assert.equal(result.counts.port_bind_conflict, 0);
    assert.equal(result.counts.image_pull_failed, 0);
  }
});

test("structured JSON logs, quoted secret keys, opaque error fields, and raw traffic never leak into text or JSON output", () => {
  const canaries = [
    "JSON_QUOTED_API_KEY_SECRET_001",
    "OPAQUE_CUSTOM_BLOB_SECRET_002",
    "OPAQUE_ERROR_FIELD_SECRET_003",
    "eyJhbGciOiJFUzUxMiJ9.eyJzdWIiOiJzYngifQ.sig1234567890",
    "RAW_COOKIE_SECRET_004",
    "RAW_HTTP_BODY_LEAK_005",
    "https://alice:pass123@proxy.invalid/path",
    "/home/runner/work/private-dir",
  ];
  const syntheticLogs = [
    // Structured JSON with quoted credential keys and arbitrary opaque values in error field
    JSON.stringify({
      level: "WARNING",
      api_key: canaries[0],
      "OPEN-SANDBOX-API-KEY": canaries[0],
      authorization: `Bearer ${canaries[3]}`,
      x_opaque_context: canaries[1],
      error: `action=start egress sidecar | failed to bind host port (${canaries[2]}): address already in use`,
      headers: { Cookie: canaries[4] },
      upstream: canaries[6],
      cwd: canaries[7],
    }),
    // Structured JSON carrying raw HTTP traffic payload that mentions port/pull keywords must be ignored, not misclassified
    JSON.stringify({
      request_body: `failed to bind host port address already in use ${canaries[5]}`,
      response_body: "manifest unknown toomanyrequests",
    }),
    // Plain-text raw HTTP wire traffic, header lines, and PEM block
    `GET /v1/private?secret=${canaries[5]} HTTP/1.1`,
    "HTTP/1.1 200 OK",
    `Authorization: Bearer ${canaries[3]}`,
    `OPEN-SANDBOX-API-KEY: ${canaries[0]}`,
    `Cookie: session=${canaries[4]}`,
    "-----BEGIN EC PRIVATE KEY-----",
    // Unstructured server line with arbitrary non-standard secret value embedded in error string
    `WARNING: sandbox=sbx-6 | action=start egress sidecar | error=failed to bind host port ${canaries[1]} ${canaries[2]} ${canaries[6]} ${canaries[7]}`,
  ].join("\n");

  const result = classifyOpenSandboxLogs(syntheticLogs);
  assertAllowlistOnlyResult(result);
  assert.equal(result.primary_category, LOG_CATEGORIES.PORT_BIND_CONFLICT);
  assert.equal(result.counts.port_bind_conflict, 2);
  assert.equal(result.counts.image_pull_failed, 0);
  assert.equal(result.counts.ignored_raw_traffic_lines, 7);
  assert.deepEqual(result.error_codes, [
    LOG_ERROR_CODES.PORT_BIND_ADDRESS_IN_USE,
    LOG_ERROR_CODES.PORT_BIND_UNAVAILABLE,
  ]);
  assert.equal(classifyLogLine("Host: secret.internal").ignoredTraffic, true);

  const textOutput = formatClassificationReport(result);
  const jsonOutput = JSON.stringify(result);
  for (const output of [textOutput, jsonOutput]) {
    for (const canary of canaries) {
      assert.equal(output.includes(canary), false, `canary leaked into output: ${canary}`);
    }
    assert.doesNotMatch(output, /BEGIN EC PRIVATE KEY|GET \/v1\/private|proxy\.invalid|private-dir|sbx-6/);
  }

  // Exercise actual CLI in both text and --json modes via stdin
  for (const extraArgs of [[], ["--json"]]) {
    const cli = spawnSync(process.execPath, [scriptPath, "--stdin", ...extraArgs], {
      input: syntheticLogs,
      encoding: "utf8",
    });
    assert.equal(cli.status, 0, cli.stderr);
    for (const canary of canaries) {
      assert.equal(cli.stdout.includes(canary), false, `CLI leaked canary (${extraArgs.join(" ")}): ${canary}`);
    }
    assert.doesNotMatch(cli.stdout, /"samples"/);
  }
});

test("CLI handles missing container and normalizes unsafe container names with exit 0", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "os-log-cls-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const res = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--container", "missing-os",
        "--container", "bad name secret=123",
        "--note", "Pinned OpenSandbox server did not become healthy",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /opensandbox_log_primary_category=service_startup_failed/);
    assert.match(res.stdout, /opensandbox_log_error_codes=SERVICE_HEALTHCHECK_TIMEOUT:1/);
    assert.match(res.stdout, /opensandbox_container_status=missing-os:unavailable,invalid_container:unavailable/);
    assert.doesNotMatch(res.stdout, /secret=123/);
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

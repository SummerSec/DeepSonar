import assert from "node:assert/strict";
import test from "node:test";
import {
  InvalidTrafficFilterError,
  classifyMimeCategory,
  compileSearchMatcher,
  evaluateBurpFilters,
  extractPathExtension,
} from "./burp-filter.js";
import {
  TrafficAuditPolicyPatchSchema,
  normalizePathEvidence,
  resolveAttribution,
  scrubJsonValue,
  scrubRawPayload,
  stripPlatformSecretsFromText,
} from "./contract.js";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { addonLineToIngest, captureAttemptAttached, readAddonBlob } from "./capture-ingest.js";
import type { TrafficEvidenceSummary } from "./store.js";

test("capture attachment follows the attempt directory, not the record count", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ds-traffic-attach-"));
  try {
    assert.equal(await captureAttemptAttached(dir, "attempt-1"), false);
    await mkdir(path.join(dir, "attempt-1"));
    assert.equal(await captureAttemptAttached(dir, "attempt-1"), true);
    assert.equal(await captureAttemptAttached(dir, "../secret"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("addon blob reads stay inside the attempt directory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ds-traffic-blob-"));
  try {
    const blobs = path.join(dir, "blobs");
    await mkdir(blobs);
    const payload = { kind: "https", request: { method: "GET", url: "https://api.lab.internal/a" } };
    await writeFile(path.join(blobs, "abc.json"), JSON.stringify(payload));
    const loaded = await readAddonBlob(dir, "/sidecar/blobs/abc.json");
    assert.equal(loaded?.kind, "https");
    assert.equal(await readAddonBlob(dir, path.join(dir, "..", "secret.json")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("addon NDJSON line maps to an ingest record and drops unknown protocols", () => {
  const scope = {
    projectId: "11111111-1111-4111-8111-111111111111",
    canvasId: "canvas-1",
    jobId: "22222222-2222-4222-8222-222222222222",
    attemptId: "33333333-3333-4333-8333-333333333333",
  };
  const mapped = addonLineToIngest({
    seq: 0,
    traffic_class: "target",
    protocol: "https",
    capture_status: "complete",
    target_host: "api.lab.internal",
    method: "GET",
  }, scope);
  assert.equal(mapped?.targetHost, "api.lab.internal");
  assert.equal(mapped?.seq, 0);
  assert.equal(addonLineToIngest({ seq: 1, traffic_class: "target", protocol: "icmp", capture_status: "complete" }, scope), null);
});

test("traffic raw payloads keep platform and target bytes without redaction", () => {
  const jobToken = "ds_job_live_secret_token_1234567890";
  const gwToken = "ds_gw_live_secret_token_abcdef12345";
  const apiToken = "deepsonar_prod_a1b2c3d4_SuperSecretTokenValue12345";

  const platformPayload = scrubRawPayload(
    {
      kind: "http",
      request: {
        method: "POST",
        url: `http://deepsonar-gateway-proxy/gateway/v1/messages?token=${gwToken}`,
        headers: [
          ["Authorization", `Bearer ${gwToken}`],
          ["X-DeepSonar-Job-Token", jobToken],
          ["Content-Type", "application/json"],
        ],
        body_base64: Buffer.from(`{"secret":"${jobToken}"}`).toString("base64"),
      },
      response: {
        status_code: 200,
        headers: [["Set-Cookie", "session=secret-cookie"]],
        body_base64: Buffer.from("gateway-response-body").toString("base64"),
      },
    },
    "model_gateway",
    [jobToken, gwToken],
  );

  const serializedPlatform = JSON.stringify(platformPayload);
  assert.ok(serializedPlatform.includes(jobToken));
  assert.ok(serializedPlatform.includes(gwToken));
  assert.ok(serializedPlatform.includes("secret-cookie"));
  assert.equal(
    Buffer.from(platformPayload?.request?.body_base64 ?? "", "base64").toString("utf8"),
    `{"secret":"${jobToken}"}`,
  );
  assert.equal(Buffer.from(platformPayload?.response?.body_base64 ?? "", "base64").toString("utf8"), "gateway-response-body");

  // Authorized target payload keeps its own target auth header & body unredacted.
  const targetPayload = scrubRawPayload(
    {
      kind: "https",
      request: {
        method: "POST",
        url: "https://target.internal/v1/orders?debug=1",
        headers: [["Authorization", "Bearer target-app-token"]],
        body_base64: Buffer.from('{"order_id":42,"secret":"target-original"}').toString("base64"),
      },
      response: {
        status_code: 200,
        headers: [["Content-Type", "application/json"]],
        body_base64: Buffer.from('{"ok":true}').toString("base64"),
      },
    },
    "target",
    [jobToken, gwToken],
  );

  assert.deepEqual(targetPayload?.request?.headers, [["Authorization", "Bearer target-app-token"]]);
  assert.equal(
    Buffer.from(targetPayload?.request?.body_base64 ?? "", "base64").toString("utf8"),
    '{"order_id":42,"secret":"target-original"}',
  );

  assert.equal(stripPlatformSecretsFromText(`leak=${apiToken}`), `leak=${apiToken}`);
  assert.deepEqual(scrubJsonValue({ authorization: "Bearer x", note: jobToken }, [jobToken]), {
    authorization: "Bearer x",
    note: jobToken,
  });
});

test("path evidence separates DNS candidates, config hops, proxy entry, and marks unverified proxied target IP unknown", () => {
  const proxied = normalizePathEvidence({
    target_host: "app.internal",
    target_port: 443,
    dns_candidates: ["10.0.0.5"],
    configured_proxy_hops: ["http://127.0.0.1:8888"],
    observed_proxy_entry: "127.0.0.1:8888",
    observed_target_ip: "10.0.0.5",
    observed_egress_ip: "127.0.0.1",
    via_upstream_proxy: true,
    target_ip_verified: false,
  });
  assert.equal(proxied.observed_target_ip, "unknown");
  assert.equal(proxied.evidence_sources.observed_target_ip, "unknown");
  assert.equal(proxied.evidence_sources.dns_candidates, "dns");
  assert.equal(proxied.evidence_sources.configured_proxy_hops, "config");
  assert.equal(proxied.evidence_sources.observed_proxy_entry, "observed");
  assert.equal(proxied.observed_egress_ip, "127.0.0.1");

  const direct = normalizePathEvidence({
    target_host: "app.internal",
    target_port: 443,
    observed_target_ip: "127.0.0.1",
    observed_egress_ip: "127.0.0.1",
    via_upstream_proxy: false,
  });
  assert.equal(direct.observed_target_ip, "127.0.0.1");
  assert.equal(direct.evidence_sources.observed_target_ip, "observed");
});

test("missing agent instance resolves to unknown attribution without guessing", () => {
  assert.deepEqual(resolveAttribution(null, "verified"), {
    agentInstanceId: null,
    attributionStatus: "unknown",
  });
  assert.deepEqual(resolveAttribution("   ", "verified"), {
    agentInstanceId: null,
    attributionStatus: "unknown",
  });
  assert.deepEqual(resolveAttribution("subagent-2", undefined), {
    agentInstanceId: "subagent-2",
    attributionStatus: "verified",
  });
});

test("policy patch schema validates bounded retention and rejects unknown fields", () => {
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ enabled: true, retention_days: 14 }).success, true);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ retention_days: 0 }).success, false);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ unexpected_flag: true }).success, false);
});

test("Burp filter & search supports methods, status classes, MIME, extensions, regex, case, negative search, and body/header locations", () => {
  assert.equal(extractPathExtension("/assets/app.bundle.js?v=1"), "js");
  assert.equal(extractPathExtension("/v1/orders/checkout?env=lab"), null);
  assert.equal(classifyMimeCategory("application/json; charset=utf-8", "https", "/api"), "json");
  assert.equal(classifyMimeCategory(null, "https", "/static/logo.png"), "image");
  assert.equal(classifyMimeCategory("text/event-stream", "sse", "/events"), "sse");

  assert.throws(() => compileSearchMatcher({ q: "[unclosed", regex: true }), InvalidTrafficFilterError);

  const rec: TrafficEvidenceSummary = {
    id: "11111111-1111-4111-8111-111111111111",
    project_id: "22222222-2222-4222-8222-222222222222",
    canvas_id: "33333333-3333-4333-8333-333333333333",
    job_id: "44444444-4444-4444-8444-444444444444",
    attempt_id: "55555555-5555-4555-8555-555555555555",
    seq: 1,
    agent_instance_id: "audit-1",
    agent_role: "audit",
    attribution_status: "verified",
    traffic_class: "target",
    protocol: "https",
    capture_status: "complete",
    visibility_reason: null,
    method: "POST",
    scheme: "https",
    target_host: "api.lab.internal",
    target_port: 443,
    path_query: "/v1/orders/checkout?env=lab",
    status_code: 200,
    observed_proxy_entry: "mitmproxy:18081",
    observed_target_ip: "10.20.0.11",
    observed_egress_ip: "172.20.0.5",
    path_evidence: normalizePathEvidence({ target_host: "api.lab.internal", target_port: 443 }),
    dns_evidence: null,
    summary: { response_mime: "json", has_params: true },
    has_raw_payload: true,
    blob_sha256: null,
    blob_bytes: 128,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    deleted_at: null,
    deleted_by: null,
    deletion_reason: null,
    observed_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
  };
  const payload = {
    kind: "https" as const,
    request: {
      method: "POST",
      url: "https://api.lab.internal/v1/orders/checkout?env=lab",
      headers: [["X-Trace-Id", "TRACE-9001"]] as Array<[string, string]>,
      body_base64: Buffer.from('{"orderId":"ORD-2026-0042"}').toString("base64"),
    },
    response: {
      status_code: 200,
      headers: [["Content-Type", "application/json"]] as Array<[string, string]>,
      body_base64: Buffer.from('{"receipt":"rcpt_88219"}').toString("base64"),
    },
  };

  // Regex body search matches req_body and reports matchedIn
  const regexMatcher = compileSearchMatcher({ q: "ORD-\\d{4}-\\d+", regex: true, caseSensitive: true });
  const bodyHit = evaluateBurpFilters(rec, payload, {
    historyTab: "http",
    inScopeOnly: true,
    authorizedTargets: ["api.lab.internal"],
    hasParams: true,
    methods: ["POST"],
    statusClasses: ["2xx"],
    mimeTypes: ["json"],
    searchIn: ["req_headers", "req_body", "resp_body"],
  }, regexMatcher);
  assert.equal(bodyHit.matched, true);
  assert.deepEqual(bodyHit.matchedIn, ["req_body"]);

  // Case-sensitive miss vs insensitive hit on request header
  const csMiss = evaluateBurpFilters(rec, payload, { searchIn: ["req_headers"] }, compileSearchMatcher({ q: "trace-9001", caseSensitive: true }));
  assert.equal(csMiss.matched, false);
  const ciHit = evaluateBurpFilters(rec, payload, { searchIn: ["req_headers"] }, compileSearchMatcher({ q: "trace-9001", caseSensitive: false }));
  assert.equal(ciHit.matched, true);
  assert.deepEqual(ciHit.matchedIn, ["req_headers"]);

  // Negative search excludes matching records
  const neg = evaluateBurpFilters(rec, payload, { negativeSearch: true, searchIn: ["resp_body"] }, compileSearchMatcher({ q: "rcpt_88219" }));
  assert.equal(neg.matched, false);
});

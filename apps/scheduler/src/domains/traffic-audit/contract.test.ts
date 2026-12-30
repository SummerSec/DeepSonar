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
  CreateProjectTrafficAuditSchema,
  DEFAULT_RETENTION_DAYS,
  TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES,
  TRAFFIC_POST_FILTER_SCAN_LIMIT,
  TrafficAuditIngestBatchBodySchema,
  TrafficAuditPolicyPatchSchema,
  normalizePathEvidence,
  parseTrafficSortDir,
  resolveAttribution,
  resolveGlobalTrafficAuditRetentionDays,
} from "./contract.js";
import {
  classifyTrafficIngestError,
} from "./routes.js";
import {
  TERMINAL_ATTEMPT_STATUSES,
  TERMINAL_JOB_STATUSES,
  countStaleActiveTrafficCaptureSessions,
  finalizeTrafficCaptureSession,
  ingestTrafficRecordIdempotent,
  ingestTrafficRecordsBatch,
  purgeExpiredTrafficEvidence,
  putTrafficBodyBlobStream,
  queryTrafficEvidence,
  readBlobPrefix,
  reconcileTerminatedTrafficCaptureSessions,
  recordTrafficCaptureAlert,
} from "./store.js";
import { DatabaseConflictExhaustedError } from "../../db-conflict-retry.js";
import { LocalBlobStore } from "../../blob-store/local.js";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { addonLineToIngest, captureAttemptAttached, readAddonBlob } from "./capture-ingest.js";
import {
  applyIdempotentShipperDropTotal,
  clearTrafficAuditIngestTokensForTests,
  isTrafficAuditAttemptAttached,
  issueTrafficAuditIngestToken,
  markTrafficAuditAttemptAttached,
  recordLegacyShipperDropDelta,
  revokeTrafficAuditIngestToken,
  verifyTrafficAuditIngestToken,
} from "./ingest-auth.js";
import {
  canonicalJson,
  compareExistingTrafficRecord,
} from "./ingest-idempotency.js";
import {
  decodeTrafficCursor,
  encodeTrafficCursor,
  isAfterTrafficCursor,
} from "./cursor.js";
import {
  normalizeScopeIdList,
  resolveTrafficScope,
} from "./scope-facets.js";
import {
  defaultTrafficAuditPolicy,
  freezeTrafficAuditPolicyForProject,
  type TrafficEvidenceSummary,
} from "./store.js";
import {
  runTrafficAuditRetentionCleanupPass,
  startTrafficAuditRetentionCleanup,
} from "./retention-cleanup.js";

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

test("policy patch schema validates bounded retention, nullable inheritance, and rejects unknown fields", () => {
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ enabled: true, retention_days: 14 }).success, true);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ retention_days: null }).success, true);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ retention_days: 0 }).success, false);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ retention_days: 3651 }).success, false);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ max_bytes_per_attempt: 1024 }).success, false);
  assert.equal(TrafficAuditPolicyPatchSchema.safeParse({ unexpected_flag: true }).success, false);
  assert.equal(resolveGlobalTrafficAuditRetentionDays({}), DEFAULT_RETENTION_DAYS);
  assert.equal(resolveGlobalTrafficAuditRetentionDays({ traffic_audit_retention_days: 45 }), 45);
  assert.equal(resolveGlobalTrafficAuditRetentionDays({ traffic_audit_retention_days: 0 }), DEFAULT_RETENTION_DAYS);
  assert.equal(resolveGlobalTrafficAuditRetentionDays({ traffic_audit_retention_days: null }), DEFAULT_RETENTION_DAYS);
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

test("#1546 Phase 2 ingest token lease enforces per-attempt binding, attach tracking, and revocation", () => {
  clearTrafficAuditIngestTokensForTests();
  const attemptA = "22222222-2222-4222-8222-222222222222";
  const attemptB = "33333333-3333-4333-8333-333333333333";
  const issued = issueTrafficAuditIngestToken({
    projectId: "11111111-1111-4111-8111-111111111111",
    canvasId: "canvas-phase2",
    jobId: "44444444-4444-4444-8444-444444444444",
    attemptId: attemptA,
    agentInstanceId: "audit:44444444:22222222",
    agentRole: "audit",
  });

  assert.ok(issued.token.startsWith("ds_ta_"));
  assert.equal(isTrafficAuditAttemptAttached(attemptA), false);
  assert.ok(verifyTrafficAuditIngestToken(attemptA, `Bearer ${issued.token}`));
  assert.equal(verifyTrafficAuditIngestToken(attemptA, "Bearer ds_ta_wrong"), null);
  assert.equal(verifyTrafficAuditIngestToken(attemptB, `Bearer ${issued.token}`), null);

  markTrafficAuditAttemptAttached(attemptA, 2);
  assert.equal(isTrafficAuditAttemptAttached(attemptA), true);

  assert.equal(revokeTrafficAuditIngestToken(attemptA), true);
  assert.equal(verifyTrafficAuditIngestToken(attemptA, `Bearer ${issued.token}`), null);
  assert.equal(isTrafficAuditAttemptAttached(attemptA), false);

  // addonLineToIngest also maps dns_evidence and raw_payload from Phase 2 shipper batches
  const parsed = addonLineToIngest({
    seq: 7,
    traffic_class: "dns",
    protocol: "dns_udp",
    capture_status: "complete",
    target_host: "api.target.local",
    target_port: 53,
    dns_evidence: {
      query_name: "api.target.local",
      query_type: "A",
      resolver: "1.1.1.1:53",
      transport: "udp",
      rcode: "NOERROR",
      answers: ["203.0.113.55"],
      encrypted: false,
      error: null,
    },
    raw_payload: {
      kind: "dns",
      dns: {
        query_name: "api.target.local",
        query_type: "A",
        resolver: "1.1.1.1:53",
        transport: "udp",
        rcode: "NOERROR",
        answers: ["203.0.113.55"],
        encrypted: false,
        error: null,
      },
    },
  }, {
    projectId: "11111111-1111-4111-8111-111111111111",
    canvasId: "canvas-phase2",
    jobId: "44444444-4444-4444-8444-444444444444",
    attemptId: attemptA,
  });
  assert.ok(parsed);
  assert.equal(parsed.dnsEvidence?.query_name, "api.target.local");
  assert.deepEqual(parsed.dnsEvidence?.answers, ["203.0.113.55"]);
  assert.equal(parsed.rawPayload?.kind, "dns");
});

test("#1567 missing project traffic audit policy defaults enabled+TLS, preserves explicit disables, and obeys allowEgress", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const policy = defaultTrafficAuditPolicy(projectId);
  assert.equal(policy.enabled, true);
  assert.equal(policy.allow_tls_decryption, true);

  const emptyDb = (async () => []) as unknown as Parameters<typeof freezeTrafficAuditPolicyForProject>[2];
  const missingWithEgress = await freezeTrafficAuditPolicyForProject(projectId, true, emptyDb);
  assert.equal(missingWithEgress.enabled, true);
  assert.equal(missingWithEgress.allow_tls_decryption, true);

  const missingWithoutEgress = await freezeTrafficAuditPolicyForProject(projectId, false, emptyDb);
  assert.equal(missingWithoutEgress.enabled, false);
  assert.equal(missingWithoutEgress.allow_tls_decryption, false);

  const explicitlyDisabledDb = ((strings: TemplateStringsArray) => {
    const q = strings.join("?");
    if (q.includes("FROM global_settings")) return Promise.resolve([{ rules_json: { traffic_audit_retention_days: 45 } }]);
    return Promise.resolve([{
      project_id: projectId,
      enabled: false,
      allow_tls_decryption: false,
      authorized_scope_json: {},
      retention_days: null,
      updated_by: "operator",
      updated_at: "2026-12-13T00:00:00.000Z",
    }]);
  }) as unknown as Parameters<typeof freezeTrafficAuditPolicyForProject>[2];
  const disabledWithEgress = await freezeTrafficAuditPolicyForProject(projectId, true, explicitlyDisabledDb);
  assert.equal(disabledWithEgress.enabled, false);
  assert.equal(disabledWithEgress.allow_tls_decryption, false);
  assert.equal(disabledWithEgress.retention_days, 45);
  assert.equal(disabledWithEgress.retention_days_source, "global");

  const metadataOnlyDb = ((strings: TemplateStringsArray) => {
    const q = strings.join("?");
    if (q.includes("FROM global_settings")) return Promise.resolve([{ rules_json: { traffic_audit_retention_days: 45 } }]);
    return Promise.resolve([{
      project_id: projectId,
      enabled: true,
      allow_tls_decryption: false,
      authorized_scope_json: {},
      retention_days: 14,
      updated_by: "operator",
      updated_at: "2026-12-13T00:00:00.000Z",
    }]);
  }) as unknown as Parameters<typeof freezeTrafficAuditPolicyForProject>[2];
  const metadataOnlyWithEgress = await freezeTrafficAuditPolicyForProject(projectId, true, metadataOnlyDb);
  assert.equal(metadataOnlyWithEgress.enabled, true);
  assert.equal(metadataOnlyWithEgress.allow_tls_decryption, false);
  assert.equal(metadataOnlyWithEgress.retention_days, 14);
  assert.equal(metadataOnlyWithEgress.retention_days_source, "project");

  const authorizedDb = ((strings: TemplateStringsArray) => {
    const q = strings.join("?");
    if (q.includes("FROM global_settings")) return Promise.resolve([{ rules_json: {} }]);
    return Promise.resolve([{
      project_id: projectId,
      enabled: true,
      allow_tls_decryption: true,
      authorized_scope_json: {},
      retention_days: null,
      updated_by: "operator",
      updated_at: "2026-12-13T00:00:00.000Z",
    }]);
  }) as unknown as Parameters<typeof freezeTrafficAuditPolicyForProject>[2];

  const authorizedWithEgress = await freezeTrafficAuditPolicyForProject(projectId, true, authorizedDb);
  assert.equal(authorizedWithEgress.enabled, true);
  assert.equal(authorizedWithEgress.allow_tls_decryption, true);
  assert.equal(authorizedWithEgress.retention_days, DEFAULT_RETENTION_DAYS);
  assert.equal(authorizedWithEgress.retention_days_source, "global");

  const authorizedWithoutEgress = await freezeTrafficAuditPolicyForProject(projectId, false, authorizedDb);
  assert.equal(authorizedWithoutEgress.enabled, false);
  assert.equal(authorizedWithoutEgress.allow_tls_decryption, false);

  assert.equal(
    CreateProjectTrafficAuditSchema.safeParse({ enabled: true, allow_tls_decryption: true }).success,
    true,
  );
  assert.equal(
    CreateProjectTrafficAuditSchema.safeParse({ enabled: false, allow_tls_decryption: true }).success,
    false,
  );
  assert.equal(
    CreateProjectTrafficAuditSchema.safeParse({ enabled: true, extra: 1 }).success,
    false,
  );
});

test("traffic scope resolver merges single and multi IDs while preserving actor and route isolation", () => {
  assert.deepEqual(normalizeScopeIdList(" a ", ["a", "b", " ", "b"]), ["a", "b"]);
  assert.equal(normalizeScopeIdList("", []), null);

  // Global actor can combine multiple projects, canvases, jobs, and attempts
  const globalResolved = resolveTrafficScope({
    projectIds: ["p1", "p2"],
    canvasIds: ["c1", "c2"],
    jobId: "j1",
    jobIds: ["j1", "j2"],
    attemptIds: ["a1"],
  });
  assert.equal(globalResolved.baseProjectIds, null);
  assert.deepEqual(globalResolved.projectIds, ["p1", "p2"]);
  assert.deepEqual(globalResolved.canvasIds, ["c1", "c2"]);
  assert.deepEqual(globalResolved.jobIds, ["j1", "j2"]);
  assert.deepEqual(globalResolved.attemptIds, ["a1"]);

  // Project-scoped actor cannot widen beyond its own project
  const scopedActor = resolveTrafficScope({
    actorProjectId: "p-actor",
    projectIds: ["p1", "p2"],
    canvasIds: ["c1"],
  });
  assert.deepEqual(scopedActor.baseProjectIds, ["p-actor"]);
  assert.deepEqual(scopedActor.projectIds, ["p-actor"]);
  assert.deepEqual(scopedActor.canvasIds, ["c1"]);

  // Task route locks both project and canvas base boundaries
  const taskLocked = resolveTrafficScope({
    lockedProjectId: "p1",
    lockedCanvasId: "c1",
    projectIds: ["p2"],
    canvasIds: ["c2"],
    jobIds: ["j1"],
  });
  assert.deepEqual(taskLocked.baseProjectIds, ["p1"]);
  assert.deepEqual(taskLocked.projectIds, ["p1"]);
  assert.deepEqual(taskLocked.baseCanvasIds, ["c1"]);
  assert.deepEqual(taskLocked.canvasIds, ["c1"]);
  assert.deepEqual(taskLocked.jobIds, ["j1"]);
});

test("traffic sort_dir validation fails closed and ingest route raises bodyLimit above 1 MiB default", () => {
  assert.equal(parseTrafficSortDir(undefined), "desc");
  assert.equal(parseTrafficSortDir(""), "desc");
  assert.equal(parseTrafficSortDir("asc"), "asc");
  assert.equal(parseTrafficSortDir("desc"), "desc");
  assert.equal(parseTrafficSortDir("ASC"), null);
  assert.equal(parseTrafficSortDir("random"), null);

  assert.ok(TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES >= 24 * 1024 * 1024);
  const routesSrc = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
  assert.match(
    routesSrc,
    /\/internal\/traffic-audit\/v1\/attempts\/:attemptId\/ingest"[\s\S]*?bodyLimit:\s*TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES/,
  );
});

test("ingest idempotency distinguishes exact/fallback retries from conflicting seq payloads and deduplicates dropped_total", async () => {
  assert.equal(
    TrafficAuditIngestBatchBodySchema.safeParse({ records: [], dropped_delta: 2, dropped_total: 5 }).success,
    true,
  );
  assert.equal(
    TrafficAuditIngestBatchBodySchema.safeParse({ records: [], dropped_total: -1 }).success,
    false,
  );
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: 3 } }),
    canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
  );

  const existing = {
    agent_instance_id: "audit:main",
    agent_role: "audit",
    attribution_status: "verified",
    observed_at: new Date("2026-12-13T12:00:00.123Z"),
    traffic_class: "target",
    protocol: "https",
    capture_status: "complete",
    visibility_reason: null,
    method: "GET",
    scheme: "https",
    target_host: "api.target.local",
    target_port: 443,
    path_query: "/v1/items?page=1",
    status_code: 200,
    dns_evidence_json: { transport: "udp", query_name: "api.target.local", answers: ["198.51.100.1"] },
    summary_json: {},
    blob_sha256: "a".repeat(64),
  };
  const sameIncoming = {
    agentInstanceId: "audit:main",
    agentRole: "audit",
    attributionStatus: "verified" as const,
    observedAt: "2026-12-13T12:00:00.123+00:00",
    trafficClass: "target" as const,
    protocol: "https" as const,
    captureStatus: "complete" as const,
    visibilityReason: null,
    method: "GET",
    scheme: "https",
    targetHost: "api.target.local",
    targetPort: 443,
    pathQuery: "/v1/items?page=1",
    statusCode: 200,
    dnsEvidence: { answers: ["198.51.100.1"], query_name: "api.target.local", transport: "udp" },
    blobSha256: "a".repeat(64),
  };

  assert.deepEqual(compareExistingTrafficRecord(existing, sameIncoming), { kind: "exact_duplicate" });

  // Metadata-only probe fallback for an already-committed complete record is explicitly degraded_duplicate.
  assert.deepEqual(
    compareExistingTrafficRecord(existing, {
      ...sameIncoming,
      captureStatus: "truncated",
      visibilityReason: "ingest_payload_too_large",
      blobSha256: null,
    }),
    { kind: "degraded_duplicate" },
  );

  // Differing attribution, explicit observed_at, path, or payload hash on the same seq is explicit conflict.
  assert.deepEqual(
    compareExistingTrafficRecord(existing, { ...sameIncoming, agentInstanceId: "audit:other" }),
    { kind: "conflict", mismatchedFields: ["agent_instance_id"] },
  );
  assert.deepEqual(
    compareExistingTrafficRecord(existing, { ...sameIncoming, agentRole: "verify" }),
    { kind: "conflict", mismatchedFields: ["agent_role"] },
  );
  assert.deepEqual(
    compareExistingTrafficRecord(existing, { ...sameIncoming, observedAt: "2026-12-13T12:00:05.000Z" }),
    { kind: "conflict", mismatchedFields: ["observed_at"] },
  );
  assert.deepEqual(
    compareExistingTrafficRecord(existing, { ...sameIncoming, pathQuery: "/v1/other" }),
    { kind: "conflict", mismatchedFields: ["path_query"] },
  );
  assert.deepEqual(
    compareExistingTrafficRecord(existing, { ...sameIncoming, blobSha256: "b".repeat(64) }),
    { kind: "conflict", mismatchedFields: ["blob_sha256"] },
  );

  // Monotonic dropped_total accounting serializes concurrent retries and never advances on DB failure.
  clearTrafficAuditIngestTokensForTests();
  const attemptId = "44444444-4444-4444-8444-444444444444";
  issueTrafficAuditIngestToken({
    projectId: "11111111-1111-4111-8111-111111111111",
    canvasId: "22222222-2222-4222-8222-222222222222",
    jobId: "33333333-3333-4333-8333-333333333333",
    attemptId,
  });
  let totalPersisted = 0;

  await assert.rejects(
    applyIdempotentShipperDropTotal(attemptId, 2, async () => {
      throw new Error("simulated db failure");
    }),
    /simulated db failure/,
  );
  assert.equal(totalPersisted, 0);

  // Concurrent retries carrying the same dropped_total=2 must apply delta=2 exactly once.
  const [r1, r2] = await Promise.all([
    applyIdempotentShipperDropTotal(attemptId, 2, async (delta) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      totalPersisted += delta;
      return delta;
    }),
    applyIdempotentShipperDropTotal(attemptId, 2, async (delta) => {
      totalPersisted += delta;
      return delta;
    }),
  ]);
  assert.equal(r1.effectiveDelta + r2.effectiveDelta, 2);
  assert.equal(totalPersisted, 2);

  // Subsequent drop brings total from 2 to 5 -> effectiveDelta = 3.
  const r3 = await applyIdempotentShipperDropTotal(attemptId, 5, async (delta) => {
    totalPersisted += delta;
    return delta;
  });
  assert.equal(r3.effectiveDelta, 3);
  assert.equal(totalPersisted, 5);

  // Legacy delta advances the same watermark so later dropped_total stays consistent.
  await recordLegacyShipperDropDelta(attemptId, 1, async (delta) => {
    totalPersisted += delta;
  });
  assert.equal(totalPersisted, 6);
  const r4 = await applyIdempotentShipperDropTotal(attemptId, 6, async (delta) => {
    totalPersisted += delta;
    return delta;
  });
  assert.equal(r4.effectiveDelta, 0);
  assert.equal(totalPersisted, 6);
  clearTrafficAuditIngestTokensForTests();
});

test("#1609 post-filter scan window stays newest-first across sort_dir flips (>500 synthetic records) and reports truncation", async () => {
  const totalCount = TRAFFIC_POST_FILTER_SCAN_LIMIT + 100; // 600 synthetic records
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canvasId = "canvas-1609-window";
  const jobId = "22222222-2222-4222-8222-222222222222";
  const attemptId = "33333333-3333-4333-8333-333333333333";
  const baseMs = Date.parse("2026-12-14T00:00:00.000Z");

  const syntheticRows = Array.from({ length: totalCount }, (_, index) => {
    const seq = index + 1;
    const observedAt = new Date(baseMs + seq * 1000).toISOString();
    const pathQuery = seq === 5
      ? "/old-only-needle"
      : seq === totalCount - 10 || seq === totalCount - 5
        ? `/new-only-needle/${seq}`
        : `/ordinary/${seq}`;
    return {
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      project_id: projectId,
      canvas_id: canvasId,
      job_id: jobId,
      attempt_id: attemptId,
      project_name: "Synthetic Project",
      canvas_title: "Synthetic Task",
      job_type: "audit",
      job_role_name: "audit",
      attempt_no: 1,
      seq,
      agent_instance_id: "agent-1",
      agent_role: "audit",
      attribution_status: "verified",
      traffic_class: "target",
      protocol: "https",
      capture_status: "complete",
      visibility_reason: null,
      method: "GET",
      scheme: "https",
      target_host: "target.internal",
      target_port: 443,
      path_query: pathQuery,
      status_code: 200,
      observed_proxy_entry: null,
      observed_target_ip: "10.0.0.1",
      observed_egress_ip: "172.16.0.2",
      path_evidence_json: {
        target_host: "target.internal",
        target_port: 443,
        dns_candidates: [],
        configured_proxy_hops: [],
        observed_proxy_entry: null,
        observed_target_ip: "10.0.0.1",
        observed_egress_ip: "172.16.0.2",
        evidence_sources: {
          dns_candidates: "none",
          configured_proxy_hops: "none",
          observed_proxy_entry: "unknown",
          observed_target_ip: "observed",
          observed_egress_ip: "observed",
        },
      },
      dns_evidence_json: null,
      summary_json: {},
      blob_key: null,
      blob_sha256: null,
      blob_bytes: 0,
      expires_at: new Date(baseMs + 86_400_000).toISOString(),
      deleted_at: null,
      deleted_by: null,
      deletion_reason: null,
      observed_at: observedAt,
      created_at: observedAt,
      _total: totalCount,
    };
  });

  // Minimal postgres tagged-template mock that honors ORDER BY ASC/DESC and LIMIT/OFFSET on the main evidence query.
  const orderSqlFragments: string[] = [];
  const fakeDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ");
    if (text.startsWith("ORDER BY ")) {
      return { __sqlFragment: text };
    }
    if (text.includes("FROM traffic_evidence_records r") && text.includes("COUNT(*) OVER()")) {
      const orderFrag = values.find((v): v is { __sqlFragment: string } => Boolean(v && typeof v === "object" && "__sqlFragment" in v));
      const orderSql = orderFrag?.__sqlFragment ?? "";
      orderSqlFragments.push(orderSql);
      const isAsc = orderSql.includes("observed_at ASC");
      const limit = Number(values[values.length - 2] ?? 50);
      const offset = Number(values[values.length - 1] ?? 0);
      const ordered = isAsc ? [...syntheticRows] : [...syntheticRows].reverse();
      return Promise.resolve(ordered.slice(offset, offset + limit));
    }
    return Promise.resolve([]);
  }) as unknown as Parameters<typeof queryTrafficEvidence>[1];

  // 1. Match inside newest 500 window: desc vs asc inspect the exact same window & return same matches in reversed order.
  const newDesc = await queryTrafficEvidence({ projectId, q: "new-only-needle", searchIn: ["url"], sortDir: "desc" }, fakeDb);
  const newAsc = await queryTrafficEvidence({ projectId, q: "new-only-needle", searchIn: ["url"], sortDir: "asc" }, fakeDb);

  assert.equal(newDesc.total, 2);
  assert.equal(newAsc.total, 2);
  assert.deepEqual(newDesc.items.map((i) => i.seq), [totalCount - 5, totalCount - 10]);
  assert.deepEqual(newAsc.items.map((i) => i.seq), [totalCount - 10, totalCount - 5]);
  assert.deepEqual(newDesc.search_window, {
    truncated: true,
    scanned_records: TRAFFIC_POST_FILTER_SCAN_LIMIT,
    total_candidates: totalCount,
    scan_limit: TRAFFIC_POST_FILTER_SCAN_LIMIT,
    window_order: "newest_first",
  });
  assert.deepEqual(newAsc.search_window, newDesc.search_window);

  // 2. Match only outside newest 500 window (seq=5): flipping sort_dir must NOT alter search coverage or hit count,
  //    must mark search_window.truncated=true, and must keep capture_state="observed" instead of "no_traffic_observed".
  const oldDesc = await queryTrafficEvidence({ projectId, q: "old-only-needle", searchIn: ["url"], sortDir: "desc" }, fakeDb);
  const oldAsc = await queryTrafficEvidence({ projectId, q: "old-only-needle", searchIn: ["url"], sortDir: "asc" }, fakeDb);

  assert.equal(oldDesc.total, 0);
  assert.equal(oldAsc.total, 0);
  assert.equal(oldDesc.search_window?.truncated, true);
  assert.equal(oldAsc.search_window?.truncated, true);
  assert.equal(oldDesc.search_window?.total_candidates, totalCount);
  assert.equal(oldAsc.search_window?.scanned_records, TRAFFIC_POST_FILTER_SCAN_LIMIT);
  assert.equal(oldDesc.capture_state, "observed");
  assert.equal(oldAsc.capture_state, "observed");
  assert.ok(orderSqlFragments.every((frag) => frag.includes("observed_at DESC")), "post-filter DB scan must stay newest-first");
});

test("keyset cursor preserves microsecond ordering, rejects tampered/mismatched cursors, and never skips rows across inter-page mutations", async () => {
  const idA = "11111111-1111-4111-8111-111111111111";
  const idB = "22222222-2222-4222-8222-222222222222";
  const cursorDesc = encodeTrafficCursor({
    sortDir: "desc",
    observedAtUs: "2026-12-14T10:00:00.123456Z",
    seq: 10,
    id: idA,
  });
  const decodedDesc = decodeTrafficCursor(cursorDesc, "desc");
  assert.deepEqual(decodedDesc, {
    sortDir: "desc",
    observedAtUs: "2026-12-14T10:00:00.123456Z",
    seq: 10,
    id: idA,
  });

  // Same millisecond (123ms), smaller microsecond (123100us) is strictly after 123456us in DESC order.
  assert.equal(
    isAfterTrafficCursor({ observedAtUs: "2026-12-14T10:00:00.123100Z", seq: 99, id: idB }, decodedDesc),
    true,
  );
  assert.equal(
    isAfterTrafficCursor({ observedAtUs: "2026-12-14T10:00:00.123456Z", seq: 10, id: idA }, decodedDesc),
    false,
  );
  // Tie-break on seq then id
  assert.equal(
    isAfterTrafficCursor({ observedAtUs: "2026-12-14T10:00:00.123456Z", seq: 9, id: idB }, decodedDesc),
    true,
  );
  assert.equal(
    isAfterTrafficCursor({ observedAtUs: "2026-12-14T10:00:00.123456Z", seq: 11, id: idB }, decodedDesc),
    false,
  );

  // Strict fail-closed validation
  assert.throws(() => decodeTrafficCursor(cursorDesc, "asc"), (err: unknown) =>
    err instanceof InvalidTrafficFilterError && err.code === "INVALID_CURSOR",
  );
  assert.throws(() => decodeTrafficCursor("not-valid-base64!", "desc"), (err: unknown) =>
    err instanceof InvalidTrafficFilterError && err.code === "INVALID_CURSOR",
  );
  const badDateCursor = Buffer.from(
    JSON.stringify({ v: 1, d: "desc", t: "2026-02-31T00:00:00.000000Z", s: 1, id: idA }),
    "utf8",
  ).toString("base64url");
  assert.throws(() => decodeTrafficCursor(badDateCursor, "desc"), (err: unknown) =>
    err instanceof InvalidTrafficFilterError && err.code === "INVALID_CURSOR",
  );
  const extraFieldCursor = Buffer.from(
    JSON.stringify({ v: 1, d: "desc", t: "2026-12-14T10:00:00.000000Z", s: 1, id: idA, extra: true }),
    "utf8",
  ).toString("base64url");
  assert.throws(() => decodeTrafficCursor(extraFieldCursor, "desc"), (err: unknown) =>
    err instanceof InvalidTrafficFilterError && err.code === "INVALID_CURSOR",
  );

  // Combining cursor and offset fails closed before querying DB.
  const unusedDb = (() => {
    throw new Error("db should not be called");
  }) as unknown as Parameters<typeof queryTrafficEvidence>[1];
  await assert.rejects(
    () => queryTrafficEvidence({ cursor: cursorDesc, offset: 10 }, unusedDb),
    (err: unknown) => err instanceof InvalidTrafficFilterError && err.code === "INVALID_CURSOR",
  );

  // Simulate a mutable backing store across cursor pages (both unfiltered SQL path and Burp post-filter path):
  // between page 1 and page 2, delete rows from page 1 and insert a newer row at the top.
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canvasId = "canvas-cursor";
  const jobId = "22222222-2222-4222-8222-222222222222";
  const attemptId = "33333333-3333-4333-8333-333333333333";
  const makeRow = (seq: number, microsOffset: number) => {
    const sec = String(Math.floor(microsOffset / 1_000_000)).padStart(2, "0");
    const us = String(microsOffset % 1_000_000).padStart(6, "0");
    const observedUs = `2026-12-14T10:00:${sec}.${us}Z`;
    const observedMs = `${observedUs.slice(0, 23)}Z`;
    return {
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      project_id: projectId,
      canvas_id: canvasId,
      job_id: jobId,
      attempt_id: attemptId,
      project_name: "Cursor Project",
      canvas_title: "Cursor Task",
      job_type: "audit",
      job_role_name: "audit",
      attempt_no: 1,
      seq,
      agent_instance_id: "agent-1",
      agent_role: "audit",
      attribution_status: "verified",
      traffic_class: "target",
      protocol: "https",
      capture_status: "complete",
      visibility_reason: null,
      method: "GET",
      scheme: "https",
      target_host: "target.internal",
      target_port: 443,
      path_query: `/item/${seq}`,
      status_code: 200,
      observed_proxy_entry: null,
      observed_target_ip: "10.0.0.1",
      observed_egress_ip: "172.16.0.2",
      path_evidence_json: {
        target_host: "target.internal",
        target_port: 443,
        dns_candidates: [],
        configured_proxy_hops: [],
        observed_proxy_entry: null,
        observed_target_ip: "10.0.0.1",
        observed_egress_ip: "172.16.0.2",
        evidence_sources: {
          dns_candidates: "none",
          configured_proxy_hops: "none",
          observed_proxy_entry: "unknown",
          observed_target_ip: "observed",
          observed_egress_ip: "observed",
        },
      },
      dns_evidence_json: null,
      summary_json: {},
      blob_key: null,
      blob_sha256: null,
      blob_bytes: 0,
      expires_at: "2027-01-01T00:00:00.000Z",
      deleted_at: null,
      deleted_by: null,
      deletion_reason: null,
      observed_at: observedMs,
      _cursor_observed_at: observedUs,
      created_at: observedMs,
    };
  };

  // 7 records where seq 4 and 5 share the exact same millisecond (00.500xxx) with distinct microseconds.
  let liveRows = [
    makeRow(1, 100_000),
    makeRow(2, 200_000),
    makeRow(3, 300_000),
    makeRow(4, 500_100),
    makeRow(5, 500_456),
    makeRow(6, 600_000),
    makeRow(7, 700_000),
  ];

  const mutableDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ");
    if (text.startsWith("ORDER BY ")) return { __sqlFragment: text };
    if (text.includes("SELECT COUNT(*)::int AS total")) {
      return Promise.resolve([{ total: liveRows.length }]);
    }
    if (text.includes("FROM traffic_evidence_records r") && text.includes("COUNT(*) OVER()")) {
      const orderFrag = values.find((v): v is { __sqlFragment: string } => Boolean(v && typeof v === "object" && "__sqlFragment" in v));
      const isAsc = (orderFrag?.__sqlFragment ?? "").includes("observed_at ASC");
      const limit = Number(values[values.length - 2] ?? 50);
      const offset = Number(values[values.length - 1] ?? 0);
      // Cursor params appear right before orderByClause: (cursorTs, isAscBool, cursorTs, cursorSeq, cursorId, isDescBool, cursorTs, cursorSeq, cursorId)
      const orderIdx = values.indexOf(orderFrag);
      const cursorTs = values[orderIdx - 9] as string | null;
      const cursorSeq = values[orderIdx - 6] as number | null;
      const cursorId = values[orderIdx - 5] as string | null;
      const sorted = [...liveRows].sort((a, b) => {
        const cmp = a._cursor_observed_at.localeCompare(b._cursor_observed_at)
          || (a.seq - b.seq)
          || a.id.localeCompare(b.id);
        return isAsc ? cmp : -cmp;
      });
      const filtered = cursorTs
        ? sorted.filter((row) => isAfterTrafficCursor(
            { observedAtUs: row._cursor_observed_at, seq: row.seq, id: row.id },
            { sortDir: isAsc ? "asc" : "desc", observedAtUs: cursorTs, seq: Number(cursorSeq), id: String(cursorId) },
          ))
        : sorted;
      return Promise.resolve(
        filtered.slice(offset, offset + limit).map((row) => ({ ...row, _total: liveRows.length })),
      );
    }
    return Promise.resolve([]);
  }) as unknown as Parameters<typeof queryTrafficEvidence>[1];

  // Page 1 (desc, limit 3) -> [7, 6, 5]
  const page1 = await queryTrafficEvidence({ projectId, sortDir: "desc", limit: 3 }, mutableDb);
  assert.deepEqual(page1.items.map((i) => i.seq), [7, 6, 5]);
  assert.equal(page1.has_more, true);
  assert.ok(page1.next_cursor);
  assert.equal(page1.total, 7);

  // Inter-page mutation: delete seq 6 & 7 (from page 1) and insert newer seq 8 at the top!
  liveRows = [...liveRows.filter((r) => r.seq !== 6 && r.seq !== 7), makeRow(8, 800_000)];

  // Page 2 with cursor from seq 5 (same millisecond as seq 4!) must return [4, 3, 2] without skipping seq 4!
  const page2 = await queryTrafficEvidence({ projectId, sortDir: "desc", limit: 3, cursor: page1.next_cursor! }, mutableDb);
  assert.deepEqual(page2.items.map((i) => i.seq), [4, 3, 2]);
  assert.equal(page2.has_more, true);
  assert.ok(page2.next_cursor);
  assert.equal(page2.total, 6);

  // Page 3 -> [1], has_more=false, next_cursor=null
  const page3 = await queryTrafficEvidence({ projectId, sortDir: "desc", limit: 3, cursor: page2.next_cursor! }, mutableDb);
  assert.deepEqual(page3.items.map((i) => i.seq), [1]);
  assert.equal(page3.has_more, false);
  assert.equal(page3.next_cursor, null);
  assert.equal(page3.total, 6);

  // Same stability check through Burp post-filter path (q="/item/") in asc order
  const postPage1 = await queryTrafficEvidence({ projectId, q: "/item/", searchIn: ["url"], sortDir: "asc", limit: 2 }, mutableDb);
  assert.deepEqual(postPage1.items.map((i) => i.seq), [1, 2]);
  assert.ok(postPage1.next_cursor);
  // Delete seq 1 before loading page 2 -> cursor still resumes cleanly at [3, 4] without skipping seq 3
  liveRows = liveRows.filter((r) => r.seq !== 1);
  const postPage2 = await queryTrafficEvidence(
    { projectId, q: "/item/", searchIn: ["url"], sortDir: "asc", limit: 2, cursor: postPage1.next_cursor! },
    mutableDb,
  );
  assert.deepEqual(postPage2.items.map((i) => i.seq), [3, 4]);
  assert.equal(postPage2.has_more, true);
  assert.ok(postPage2.next_cursor);
});

test("ingestTrafficRecordIdempotent keeps zero-drop sessions active on target interrupted while degrading truncated and failing capture_failed", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canvasId = "canvas-session-status";
  const jobId = "22222222-2222-4222-8222-222222222222";
  const attemptId = "33333333-3333-4333-8333-333333333333";

  async function runCase(captureStatus: "interrupted" | "truncated" | "capture_failed", seq: number) {
    let sessionSqlValues: unknown[] = [];
    const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join("?");
      if (q.includes("FROM project_traffic_audit_policies")) {
        return Promise.resolve([{ project_id: projectId, enabled: true, allow_tls_decryption: true, retention_days: 30 }]);
      }
      if (q.includes("FROM global_settings")) {
        return Promise.resolve([{ rules_json: {} }]);
      }
      if (q.includes("FROM projects")) {
        return Promise.resolve([{ id: projectId }]);
      }
      if (q.includes("pg_advisory_xact_lock")) return Promise.resolve([]);
      if (q.includes("FROM traffic_evidence_records") && q.includes("SELECT *")) return Promise.resolve([]);
      if (q.includes("INSERT INTO traffic_evidence_records")) {
        return Promise.resolve([{
          id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
          project_id: projectId, canvas_id: canvasId, job_id: jobId, attempt_id: attemptId,
          seq, agent_instance_id: "agent-1", agent_role: "explore", attribution_status: "verified",
          traffic_class: "target", protocol: "https", capture_status: captureStatus, visibility_reason: "test_reason",
          method: "GET", scheme: "https", target_host: "target.internal", target_port: 443, path_query: "/test",
          status_code: null, observed_proxy_entry: null, observed_target_ip: null, observed_egress_ip: null,
          path_evidence_json: { target_host: "target.internal", target_port: 443, dns_candidates: [], configured_proxy_hops: [], observed_proxy_entry: null, observed_target_ip: null, observed_egress_ip: null, evidence_sources: { dns: "unavailable", proxy_config: "unavailable", proxy_entry: "unavailable", target_ip: "unavailable", egress_ip: "unavailable" } },
          dns_evidence_json: null, summary_json: {}, blob_key: null, auxiliary_blob_keys: [], blob_sha256: null, blob_bytes: 0,
          retention_until: new Date("2027-01-15T00:00:00.000Z"), expires_at: new Date("2027-01-15T00:00:00.000Z"), deleted_at: null, deleted_by: null, deletion_reason: null,
          observed_at: new Date("2026-12-16T12:00:00.000Z"), created_at: new Date("2026-12-16T12:00:00.000Z"),
        }]);
      }
      if (q.includes("INSERT INTO traffic_capture_sessions")) {
        sessionSqlValues = values;
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    }, { json: (v: unknown) => v }) as unknown as Parameters<typeof ingestTrafficRecordIdempotent>[1] extends { db?: infer D } ? D : never;
    const mockDb = Object.assign(tx, {
      begin: async <T>(fn: (txSql: typeof tx) => Promise<T>) => fn(tx),
    }) as unknown as NonNullable<Parameters<typeof ingestTrafficRecordIdempotent>[1]>["db"];

    await ingestTrafficRecordIdempotent({
      projectId, canvasId, jobId, attemptId, seq,
      agentInstanceId: "agent-1", agentRole: "explore", trafficClass: "target", protocol: "https",
      captureStatus, visibilityReason: "test_reason", method: "GET", scheme: "https",
      targetHost: "target.internal", targetPort: 443, pathQuery: "/test", statusCode: null,
      observedAt: "2026-12-16T12:00:00.000Z",
    }, { db: mockDb });
    // Values layout in INSERT INTO traffic_capture_sessions:
    // [0..6]=ids/mode, [7]=insertStatus, [8]=decryptionAuthorized, [9]=blobBytes,
    // [10..11]=null alerts, [12]=blobBytes(update), [13]=isCaptureFailed, [14]=isTruncated
    return { insertStatus: sessionSqlValues[7], isCaptureFailed: sessionSqlValues[13], isTruncated: sessionSqlValues[14] };
  }

  assert.deepEqual(await runCase("interrupted", 1), { insertStatus: "active", isCaptureFailed: false, isTruncated: false });
  assert.deepEqual(await runCase("truncated", 2), { insertStatus: "incomplete", isCaptureFailed: false, isTruncated: true });
  assert.deepEqual(await runCase("capture_failed", 3), { insertStatus: "failed", isCaptureFailed: true, isTruncated: false });
});

test("runTrafficAuditRetentionCleanupPass drains multiple batches, honors maxBatches bound, and stops on cancellation", async () => {
  const counts = [2, 2, 1];
  const calls: Array<{ limit?: number; actorId?: string }> = [];
  const drained = await runTrafficAuditRetentionCleanupPass({
    limit: 2,
    maxBatches: 10,
    purge: async (args) => {
      calls.push({ limit: args.limit, actorId: args.actorId });
      const next = counts.shift() ?? 0;
      return { expiredCount: next, blobsDeleted: next };
    },
  });
  assert.deepEqual(drained, { batches: 3, expiredCount: 5, blobsDeleted: 5, hasMore: false });
  assert.deepEqual(calls.map((c) => c.actorId), ["retention_sweeper", "retention_sweeper", "retention_sweeper"]);

  const bounded = await runTrafficAuditRetentionCleanupPass({
    limit: 2,
    maxBatches: 2,
    purge: async () => ({ expiredCount: 2, blobsDeleted: 1 }),
  });
  assert.deepEqual(bounded, { batches: 2, expiredCount: 4, blobsDeleted: 2, hasMore: true });

  let stopFlag = false;
  let stoppedBatches = 0;
  const cancelled = await runTrafficAuditRetentionCleanupPass({
    limit: 2,
    maxBatches: 5,
    stopped: () => stopFlag,
    purge: async () => {
      stoppedBatches += 1;
      stopFlag = true;
      return { expiredCount: 2, blobsDeleted: 2 };
    },
  });
  assert.equal(stoppedBatches, 1);
  assert.equal(cancelled.batches, 1);
  assert.equal(cancelled.expiredCount, 2);
});

test("startTrafficAuditRetentionCleanup respects intervalSec=0, prevents overlap, logs non-empty runs, and catches errors", async () => {
  let disabledCalled = 0;
  const stopDisabled = startTrafficAuditRetentionCleanup({
    intervalSec: 0,
    runPass: async () => {
      disabledCalled += 1;
      return { batches: 1, expiredCount: 0, blobsDeleted: 0, hasMore: false };
    },
  });
  stopDisabled();
  assert.equal(disabledCalled, 0);

  let runs = 0;
  let active = 0;
  let maxActive = 0;
  const logs: string[] = [];
  const errors: unknown[] = [];

  const stop = startTrafficAuditRetentionCleanup({
    intervalSec: 0.02,
    runPass: async () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (runs === 2) throw new Error("transient_db_error");
        return { batches: 1, expiredCount: runs === 1 ? 3 : 0, blobsDeleted: runs === 1 ? 2 : 0, hasMore: false };
      } finally {
        active -= 1;
      }
    },
    log: (msg) => logs.push(msg),
    onError: (err) => errors.push(err),
  });

  await new Promise((resolve) => setTimeout(resolve, 90));
  stop();
  const runsAfterStop = runs;
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.ok(runs >= 2, `expected at least 2 runs, got ${runs}`);
  assert.equal(maxActive, 1, "cleanup runs must not overlap");
  assert.equal(logs.length, 1, "only non-empty pass logs a summary");
  assert.match(logs[0]!, /expired=3 blobs_deleted=2/);
  assert.equal(errors.length, 1);
  assert.equal(runs, runsAfterStop, "stop() must prevent subsequent ticks");
});

test("purgeExpiredTrafficEvidence physically deletes expired rows inside a transaction before deleting unreferenced envelope and auxiliary blobs", async () => {
  const events: string[] = [];
  const deletedKeys: string[] = [];

  const mockStore = {
    kind: "fs" as const,
    put: async () => {},
    get: async () => Buffer.alloc(0),
    exists: async () => false,
    materializeLocal: async (key: string) => key,
    delete: async (key: string) => {
      events.push(`delete:${key}`);
      deletedKeys.push(key);
      return true;
    },
  };

  // 1. Commits FOR UPDATE SKIP LOCKED physical DELETE + audit first, skips blobs still referenced by active rows,
  //    and deletes unreferenced envelope + auxiliary body blobs only after commit.
  const makeDb = (opts: {
    claimedRows: Array<{ id: string; blob_key: string | null; auxiliary_blob_keys?: string[] }>;
    stillReferenced?: string[];
    failOnAudit?: boolean;
  }) => {
    const tx = Object.assign((strings: TemplateStringsArray | Record<string, unknown>) => {
      if (!Array.isArray(strings)) return strings;
      const q = strings.join("?");
      if (q.includes("FOR UPDATE SKIP LOCKED") && q.includes("DELETE FROM traffic_evidence_records")) {
        events.push("tx:claim_delete");
        return Promise.resolve(opts.claimedRows);
      }
      if (q.includes("SELECT DISTINCT ref_key AS blob_key")) {
        events.push("tx:check_refs");
        return Promise.resolve((opts.stillReferenced ?? []).map((blob_key) => ({ blob_key })));
      }
      if (q.includes("INSERT INTO audit_logs")) {
        events.push("tx:audit");
        if (opts.failOnAudit) return Promise.reject(new Error("audit_write_failed"));
        return Promise.resolve([{ id: 1 }]);
      }
      return Promise.resolve([]);
    }, { json: (v: unknown) => v });
    return Object.assign(tx, {
      begin: async <T>(fn: (txSql: typeof tx) => Promise<T>) => {
        events.push("tx:begin");
        try {
          const result = await fn(tx);
          events.push("tx:commit");
          return result;
        } catch (error) {
          events.push("tx:rollback");
          throw error;
        }
      },
    }) as unknown as NonNullable<Parameters<typeof purgeExpiredTrafficEvidence>[0]>["db"];
  };

  const res = await purgeExpiredTrafficEvidence({
    db: makeDb({
      claimedRows: [
        {
          id: "id-1",
          blob_key: "traffic-evidence/p/a/01/unreferenced",
          auxiliary_blob_keys: ["traffic-evidence/p/a/03/large-body"],
        },
        { id: "id-2", blob_key: "traffic-evidence/p/a/02/shared-live", auxiliary_blob_keys: [] },
      ],
      stillReferenced: ["traffic-evidence/p/a/02/shared-live"],
    }),
    blobStore: mockStore,
  });
  assert.deepEqual(res, { expiredCount: 2, blobsDeleted: 2 });
  assert.deepEqual(deletedKeys, [
    "traffic-evidence/p/a/01/unreferenced",
    "traffic-evidence/p/a/03/large-body",
  ]);
  assert.deepEqual(events, [
    "tx:begin",
    "tx:claim_delete",
    "tx:check_refs",
    "tx:audit",
    "tx:commit",
    "delete:traffic-evidence/p/a/01/unreferenced",
    "delete:traffic-evidence/p/a/03/large-body",
  ]);

  // 2. Concurrent restore/write leaving 0 claimable rows must never touch BlobStore or write audit.
  events.length = 0;
  deletedKeys.length = 0;
  const zeroRes = await purgeExpiredTrafficEvidence({
    db: makeDb({ claimedRows: [] }),
    blobStore: mockStore,
  });
  assert.deepEqual(zeroRes, { expiredCount: 0, blobsDeleted: 0 });
  assert.deepEqual(deletedKeys, []);
  assert.deepEqual(events, ["tx:begin", "tx:claim_delete", "tx:commit"]);

  // 3. Transaction rollback before commit must never delete any blob.
  events.length = 0;
  deletedKeys.length = 0;
  await assert.rejects(
    purgeExpiredTrafficEvidence({
      db: makeDb({
        claimedRows: [{ id: "id-3", blob_key: "traffic-evidence/p/a/03/must-survive" }],
        failOnAudit: true,
      }),
      blobStore: mockStore,
    }),
    /audit_write_failed/,
  );
  assert.deepEqual(deletedKeys, []);
  assert.deepEqual(events, ["tx:begin", "tx:claim_delete", "tx:check_refs", "tx:audit", "tx:rollback"]);
});

test("putTrafficBodyBlobStream + readBlobPrefix stream large bodies and bound preview bytes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "traffic-stream-blob-"));
  try {
    const store = new LocalBlobStore(dir);
    const projectId = "11111111-1111-4111-8111-111111111111";
    const attemptId = "22222222-2222-4222-8222-222222222222";
    const chunks = [Buffer.alloc(128 * 1024, 0x41), Buffer.alloc(256 * 1024, 0x42)];
    async function* gen() {
      for (const c of chunks) yield c;
    }
    const stored = await putTrafficBodyBlobStream(projectId, attemptId, gen(), { blobStore: store });
    assert.equal(stored.bytes, 384 * 1024);
    assert.match(stored.blobKey, /^traffic-evidence\/11111111-1111-4111-8111-111111111111\/22222222-2222-4222-8222-222222222222\//);
    const preview = await readBlobPrefix(store, stored.blobKey, 1024);
    assert.equal(preview.truncated, true);
    assert.equal(preview.buffer.byteLength, 1024);
    assert.ok(preview.buffer.equals(Buffer.alloc(1024, 0x41)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("queryTrafficEvidence skips COUNT(*) OVER() and facet queries when includeFacets=false and includeTotal=false", async () => {
  const executedQueries: string[] = [];
  const fakeDb = ((strings: TemplateStringsArray) => {
    const text = strings.join(" ");
    if (text.startsWith("ORDER BY ")) return { __sqlFragment: text };
    executedQueries.push(text);
    return Promise.resolve([]);
  }) as unknown as Parameters<typeof queryTrafficEvidence>[1];

  const res = await queryTrafficEvidence(
    {
      projectId: "11111111-1111-4111-8111-111111111111",
      limit: 50,
      includeFacets: false,
      includeTotal: false,
    },
    fakeDb,
  );
  assert.equal(res.total, null);
  assert.equal(res.facets, undefined);
  assert.ok(!executedQueries.some((q) => q.includes("COUNT(*) OVER()")), "must skip window COUNT(*)");
  assert.ok(!executedQueries.some((q) => q.includes("SELECT DISTINCT")), "must skip facet DISTINCT scan");
  assert.ok(!executedQueries.some((q) => q.includes("record_counts")), "must skip scope facet GROUP BY scans");
});

test("#1772 ingestTrafficRecordsBatch 单事务聚合会话计数，40P01 原子回滚重试零重复零漏记，耗尽抛 DatabaseConflictExhaustedError", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canvasId = "canvas-batch-retry";
  const jobId = "22222222-2222-4222-8222-222222222222";
  const attemptId = "33333333-3333-4333-8333-333333333333";

  const makeInput = (seq: number, pathQuery: string, captureStatus: "complete" | "truncated" = "complete") => ({
    projectId,
    canvasId,
    jobId,
    attemptId,
    seq,
    agentInstanceId: "agent-1",
    agentRole: "explore",
    trafficClass: "target" as const,
    protocol: "https" as const,
    captureStatus,
    visibilityReason: null,
    method: "GET",
    scheme: "https",
    targetHost: "target.internal",
    targetPort: 443,
    pathQuery,
    statusCode: 200,
    observedAt: "2026-12-23T06:44:36.000Z",
    rawPayload: {
      kind: "https" as const,
      request: { method: "GET", url: `https://target.internal${pathQuery}`, headers: [], body_base64: "" },
      response: { status_code: 200, headers: [], body_base64: Buffer.from(`body-${seq}`).toString("base64") },
    },
  });

  function buildBatchDb(failDeadlockTimes: number) {
    let beginCount = 0;
    let sessionUpsertCount = 0;
    let remainingDeadlocks = failDeadlockTimes;
    const committedSeqs = new Map<number, { blob_bytes: number; path_query: string; blob_sha256: string | null; capture_status: string }>();
    let sessionRecords = 0;
    let sessionBytes = 0;
    let sessionStatus = "active";
    const blobs = new Map<string, Buffer>();
    const blobStore = {
      kind: "fs" as const,
      put: async (key: string, data: Buffer | Uint8Array | string) => {
        blobs.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data));
      },
      get: async (key: string) => blobs.get(key)!,
      exists: async (key: string) => blobs.has(key),
      materializeLocal: async () => { throw new Error("unused"); },
    };

    const makeQueryFn = (stagedSeqs: Map<number, { blob_bytes: number; path_query: string; blob_sha256: string | null; capture_status: string }>, stagedSession: { records: number; bytes: number; status: string }) =>
      Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?");
        if (q.includes("FROM project_traffic_audit_policies")) {
          return Promise.resolve([{ project_id: projectId, enabled: true, allow_tls_decryption: true, retention_days: 30 }]);
        }
        if (q.includes("INSERT INTO traffic_evidence_records")) {
          const seq = Number(values[4]);
          const captureStatus = String(values[10]);
          const pathQuery = String(values[16]);
          const sha = (values[26] as string | null) ?? null;
          const bytes = Number(values[27]);
          if (seq === 1 && remainingDeadlocks > 0) {
            remainingDeadlocks -= 1;
            return Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
          }
          if (committedSeqs.has(seq) || stagedSeqs.has(seq)) return Promise.resolve([]);
          stagedSeqs.set(seq, { blob_bytes: bytes, path_query: pathQuery, blob_sha256: sha, capture_status: captureStatus });
          return Promise.resolve([{ id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}` }]);
        }
        if (q.includes("FROM traffic_evidence_records") && q.includes("SELECT *")) {
          const seq = Number(values[2]);
          const existing = stagedSeqs.get(seq) ?? committedSeqs.get(seq);
          if (!existing) return Promise.resolve([]);
          return Promise.resolve([{
            agent_instance_id: "agent-1",
            agent_role: "explore",
            attribution_status: "verified",
            observed_at: new Date("2026-12-23T06:44:36.000Z"),
            traffic_class: "target",
            protocol: "https",
            capture_status: existing.capture_status,
            visibility_reason: null,
            method: "GET",
            scheme: "https",
            target_host: "target.internal",
            target_port: 443,
            path_query: existing.path_query,
            status_code: 200,
            dns_evidence_json: null,
            blob_sha256: existing.blob_sha256,
          }]);
        }
        if (q.includes("INSERT INTO traffic_capture_sessions")) {
          sessionUpsertCount += 1;
          stagedSession.records += Number(values[9]);
          stagedSession.bytes += Number(values[10]);
          stagedSession.status = String(values[7]);
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }, { json: (v: unknown) => v });

    const rootQuery = makeQueryFn(new Map(), { records: 0, bytes: 0, status: "active" });
    const mockDb = Object.assign(rootQuery, {
      begin: async <T>(fn: (txSql: unknown) => Promise<T>) => {
        beginCount += 1;
        const stagedSeqs = new Map<number, { blob_bytes: number; path_query: string; blob_sha256: string | null; capture_status: string }>();
        const stagedSession = { records: 0, bytes: 0, status: sessionStatus };
        const result = await fn(makeQueryFn(stagedSeqs, stagedSession));
        for (const [k, v] of stagedSeqs) committedSeqs.set(k, v);
        sessionRecords += stagedSession.records;
        sessionBytes += stagedSession.bytes;
        sessionStatus = stagedSession.status;
        return result;
      },
    }) as unknown as NonNullable<Parameters<typeof ingestTrafficRecordsBatch>[1]>["db"];

    return {
      mockDb,
      blobStore,
      stats: () => ({
        beginCount,
        sessionUpsertCount,
        committedSeqs: [...committedSeqs.keys()].sort((a, b) => a - b),
        sessionRecords,
        sessionBytes,
        totalCommittedBytes: [...committedSeqs.values()].reduce((s, r) => s + r.blob_bytes, 0),
        sessionStatus,
      }),
    };
  }

  // 1) 首次在第 2 条（seq=1）触发 40P01 死锁：整批事务原子回滚，原地重试一次成功；
  // 最终 3 条全部落库，会话只 upsert 一次，记录数=3，字节数精确相等，状态聚合 truncated->incomplete。
  const retryable = buildBatchDb(1);
  const res = await ingestTrafficRecordsBatch(
    [makeInput(0, "/a"), makeInput(1, "/b", "truncated"), makeInput(2, "/c")],
    { db: retryable.mockDb, blobStore: retryable.blobStore },
  );
  assert.deepEqual(res, { ingested: 3, duplicates: 0, degradedDuplicates: 0 });
  const s1 = retryable.stats();
  assert.equal(s1.beginCount, 2, "第一次 40P01 回滚后仅需一次重试即可成功");
  assert.equal(s1.sessionUpsertCount, 1, "单批 3 条记录合并为 1 次 session upsert");
  assert.deepEqual(s1.committedSeqs, [0, 1, 2]);
  assert.equal(s1.sessionRecords, 3);
  assert.equal(s1.sessionBytes, s1.totalCommittedBytes);
  assert.equal(s1.sessionStatus, "incomplete");

  // 2) 重复发送整批（幂等重放）：零新增、零 session upsert
  const replay = await ingestTrafficRecordsBatch(
    [makeInput(0, "/a"), makeInput(1, "/b", "truncated"), makeInput(2, "/c")],
    { db: retryable.mockDb, blobStore: retryable.blobStore },
  );
  assert.deepEqual(replay, { ingested: 0, duplicates: 3, degradedDuplicates: 0 });
  assert.equal(retryable.stats().sessionRecords, 3);
  assert.equal(retryable.stats().sessionUpsertCount, 1);

  // 3) 连续 40P01 重试耗尽：抛出 DatabaseConflictExhaustedError，且零脏写入
  const exhausted = buildBatchDb(5);
  await assert.rejects(
    ingestTrafficRecordsBatch([makeInput(0, "/x"), makeInput(1, "/y")], { db: exhausted.mockDb, blobStore: exhausted.blobStore }),
    (err) => err instanceof DatabaseConflictExhaustedError && err.code === "DATABASE_CONFLICT_EXHAUSTED",
  );
  assert.equal(exhausted.stats().committedSeqs.length, 0);
  assert.equal(exhausted.stats().sessionRecords, 0);
});

test("#1920 reconcileTerminatedTrafficCaptureSessions, countStaleActiveTrafficCaptureSessions, and closeout guards preserve closed sessions", async () => {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const makeDb = (rows: unknown[] = []) =>
    Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        queries.push({ sql: text, values });
        return Promise.resolve(rows);
      },
      { json: (v: unknown) => v },
    ) as unknown as Parameters<typeof reconcileTerminatedTrafficCaptureSessions>[0];

  // 空 jobIds / attemptIds 直接返回空数组，不执行全表扫描
  assert.deepEqual(
    await reconcileTerminatedTrafficCaptureSessions(makeDb(), { reason: "boot_reconcile", jobIds: [] }),
    [],
  );
  assert.deepEqual(
    await reconcileTerminatedTrafficCaptureSessions(makeDb(), { reason: "reaper", attemptIds: [] }),
    [],
  );
  assert.equal(queries.length, 0);

  // boot_reconcile -> restarted，使用精确终止状态集合并保留既有告警/计数
  const bootDb = makeDb([{
    id: "sess-1",
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: "job-1",
    attempt_id: "att-1",
    agent_instance_id: null,
    agent_role: "audit",
    capture_mode: "metadata_only",
    status: "restarted",
    decryption_authorized: false,
    records_captured: 0,
    records_dropped: 0,
    bytes_captured: 0,
    alert_code: "boot_reconcile_orphan",
    alert_message: "closed by boot reconcile after job/attempt termination (ended_at=attempt_finished_at; reconciled_at=2026-12-28T04:00:00.000Z)",
    started_at: "2026-12-20T00:00:00.000Z",
    ended_at: "2026-12-20T00:10:00.000Z",
    updated_at: "2026-12-28T04:00:00.000Z",
  }]);
  const bootClosed = await reconcileTerminatedTrafficCaptureSessions(bootDb, {
    reason: "boot_reconcile",
    jobIds: ["00000000-0000-4000-8000-000000000001"],
  });
  assert.equal(bootClosed.length, 1);
  assert.equal(bootClosed[0]?.status, "restarted");
  const bootQuery = queries.find((q) => q.sql.includes("UPDATE traffic_capture_sessions AS s"))!;
  assert.ok(bootQuery.sql.includes("s.status = 'active'"));
  assert.ok(bootQuery.sql.includes("COALESCE(s.ended_at, a.finished_at, j.finished_at, now())"));
  assert.ok(bootQuery.sql.includes("COALESCE(s.alert_code,"));
  assert.ok(bootQuery.sql.includes("COALESCE(\n          s.alert_message,"));
  assert.ok(!bootQuery.sql.includes("records_captured ="));
  assert.ok(!bootQuery.sql.includes("records_dropped ="));
  assert.equal(bootQuery.values[0], "restarted");
  assert.equal(bootQuery.values[1], "boot_reconcile_orphan");
  assert.deepEqual(bootQuery.values[3], [...TERMINAL_ATTEMPT_STATUSES]);
  assert.deepEqual(bootQuery.values[4], [...TERMINAL_JOB_STATUSES]);
  assert.ok(TERMINAL_JOB_STATUSES.includes("timeout"));
  assert.ok(TERMINAL_ATTEMPT_STATUSES.includes("timeout"));

  // reaper -> incomplete（绝不标记为 complete）
  queries.length = 0;
  const reaperDb = makeDb([]);
  await reconcileTerminatedTrafficCaptureSessions(reaperDb, { reason: "reaper" });
  const reaperQuery = queries.find((q) => q.sql.includes("UPDATE traffic_capture_sessions AS s"))!;
  assert.equal(reaperQuery.values[0], "incomplete");
  assert.equal(reaperQuery.values[1], "reaper_terminated");
  assert.ok(!reaperQuery.sql.includes("interval '1 second'"));
  assert.ok(!reaperQuery.sql.includes("NOT (s.attempt_id = ANY("));

  // #2019 reaper periodic sweep grace window & draining attempt exclusions
  queries.length = 0;
  await reconcileTerminatedTrafficCaptureSessions(makeDb([]), {
    reason: "reaper",
    minTerminatedAgeSec: 90,
    excludeAttemptIds: ["att-draining-1", "att-draining-1"],
  });
  const ageFragment = queries.find((q) =>
    q.sql.includes("COALESCE(a.finished_at, j.finished_at, s.updated_at, s.started_at) <= now() - ("),
  );
  assert.ok(ageFragment, "expected minTerminatedAgeSec SQL fragment");
  assert.equal(ageFragment.values[0], 90);
  const excludeFragment = queries.find((q) => q.sql.includes("NOT (s.attempt_id = ANY("));
  assert.ok(excludeFragment, "expected excludeAttemptIds SQL fragment");
  assert.deepEqual(excludeFragment.values[0], ["att-draining-1"]);

  // finalizeTrafficCaptureSession 与 recordTrafficCaptureAlert 均仅作用于未关闭会话（ended_at IS NULL）
  queries.length = 0;
  assert.equal(await finalizeTrafficCaptureSession("job-1", "att-1", makeDb([]), true), null);
  assert.ok(queries[0]!.sql.includes("AND ended_at IS NULL"));

  queries.length = 0;
  assert.equal(
    await recordTrafficCaptureAlert({
      jobId: "job-1",
      attemptId: "att-1",
      status: "incomplete",
      alertCode: "late_alert",
      alertMessage: "late",
      recordsDroppedDelta: 1,
    }, makeDb([])),
    null,
  );
  assert.ok(queries[0]!.sql.includes("AND ended_at IS NULL"));

  // countStaleActiveTrafficCaptureSessions 只读统计
  queries.length = 0;
  const count = await countStaleActiveTrafficCaptureSessions(makeDb([{ count: 4 }]));
  assert.equal(count, 4);
  assert.ok(queries[0]!.sql.includes("SELECT count(*)::int AS count"));
  assert.ok(queries[0]!.sql.includes("WHERE s.status = 'active'"));
  assert.ok(!queries[0]!.sql.includes("UPDATE "));
  assert.deepEqual(queries[0]!.values, [[...TERMINAL_ATTEMPT_STATUSES], [...TERMINAL_JOB_STATUSES]]);
});

test("#1920 ingestTrafficRecordIdempotent guards closed sessions against late capture_failed/truncated status overwrite", async () => {
  const queries: string[] = [];
  const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = strings.join("?");
    queries.push(q);
    if (q.includes("FROM project_traffic_audit_policies")) {
      return Promise.resolve([{ project_id: "p1", enabled: true, allow_tls_decryption: true, retention_days: 30 }]);
    }
    if (q.includes("FROM traffic_evidence_records") && q.includes("SELECT *")) return Promise.resolve([]);
    if (q.includes("INSERT INTO traffic_evidence_records")) {
      return Promise.resolve([{
        id: "00000000-0000-4000-8000-000000000001",
        project_id: "p1", canvas_id: "c1", job_id: "j1", attempt_id: "a1",
        seq: 1, agent_instance_id: "agent-1", agent_role: "explore", attribution_status: "verified",
        traffic_class: "target", protocol: "https", capture_status: "capture_failed", visibility_reason: "late",
        method: "GET", scheme: "https", target_host: "target.internal", target_port: 443, path_query: "/late",
        status_code: null, observed_proxy_entry: null, observed_target_ip: null, observed_egress_ip: null,
        path_evidence_json: { target_host: "target.internal", target_port: 443, dns_candidates: [], configured_proxy_hops: [], observed_proxy_entry: null, observed_target_ip: null, observed_egress_ip: null, evidence_sources: { dns: "unavailable", proxy_config: "unavailable", proxy_entry: "unavailable", target_ip: "unavailable", egress_ip: "unavailable" } },
        dns_evidence_json: null, summary_json: {}, blob_key: null, auxiliary_blob_keys: [], blob_sha256: null, blob_bytes: 0,
        expires_at: new Date("2027-01-15T00:00:00.000Z"), deleted_at: null, deleted_by: null, deletion_reason: null,
        observed_at: new Date("2026-12-16T12:00:00.000Z"), created_at: new Date("2026-12-16T12:00:00.000Z"),
      }]);
    }
    return Promise.resolve([]);
  }, { json: (v: unknown) => v });
  const mockDb = Object.assign(tx, {
    begin: async <T>(fn: (txSql: typeof tx) => Promise<T>) => fn(tx),
  }) as unknown as NonNullable<Parameters<typeof ingestTrafficRecordIdempotent>[1]>["db"];

  await ingestTrafficRecordIdempotent({
    projectId: "p1", canvasId: "c1", jobId: "j1", attemptId: "a1", seq: 1,
    agentInstanceId: "agent-1", agentRole: "explore", trafficClass: "target", protocol: "https",
    captureStatus: "capture_failed", visibilityReason: "late", method: "GET", scheme: "https",
    targetHost: "target.internal", targetPort: 443, pathQuery: "/late", statusCode: null,
    observedAt: "2026-12-16T12:00:00.000Z",
  }, { db: mockDb });

  const sessionUpsert = queries.find((q) => q.includes("INSERT INTO traffic_capture_sessions"))!;
  assert.ok(sessionUpsert.includes("traffic_capture_sessions.ended_at IS NULL"));
  assert.equal((sessionUpsert.match(/traffic_capture_sessions\.ended_at IS NULL/g) ?? []).length, 2);
});

test("#2018 NUL scrubbing protects PG columns/JSONB while preserving raw BlobStore bytes, invalid observed_at falls back, and addonLineToIngest validates fields", async () => {
  const scope = {
    projectId: "11111111-1111-4111-8111-111111111111",
    canvasId: "canvas-2018",
    jobId: "22222222-2222-4222-8222-222222222222",
    attemptId: "33333333-3333-4333-8333-333333333333",
  };

  // addonLineToIngest validates target_port, status_code, observed_at, and path_evidence
  const sanitized = addonLineToIngest({
    seq: 5,
    traffic_class: "target",
    protocol: "https",
    capture_status: "complete",
    target_host: "api.lab.internal",
    target_port: 99999,
    status_code: 999999999999,
    observed_at: "not-a-timestamp",
    path_evidence: { dns_candidates: [123, "ok"] },
  }, scope);
  assert.ok(sanitized);
  assert.equal(sanitized.targetPort, null);
  assert.equal(sanitized.statusCode, null);
  assert.equal(sanitized.observedAt, undefined);
  assert.equal(sanitized.pathEvidence, undefined);

  const validObserved = "2026-12-30T10:00:00.000Z";
  const kept = addonLineToIngest({
    seq: 6,
    traffic_class: "target",
    protocol: "https",
    capture_status: "complete",
    target_host: "api.lab.internal",
    target_port: 443,
    status_code: 200,
    observed_at: validObserved,
    path_evidence: {
      target_host: "api.lab.internal",
      target_port: 443,
      dns_candidates: ["127.0.0.1"],
    },
  }, scope);
  assert.ok(kept);
  assert.equal(kept.targetPort, 443);
  assert.equal(kept.statusCode, 200);
  assert.equal(kept.observedAt, validObserved);
  assert.deepEqual(kept.pathEvidence?.dns_candidates, ["127.0.0.1"]);

  // Single + batch ingest scrub U+0000 in PG values/keys while leaving BlobStore bytes intact
  const blobDir = await mkdtemp(path.join(os.tmpdir(), "ds-traffic-nul-"));
  try {
    const store = new LocalBlobStore(blobDir);
    const capturedParams: unknown[][] = [];
    const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join("?");
      if (q.includes("FROM project_traffic_audit_policies")) {
        return Promise.resolve([{ project_id: scope.projectId, enabled: true, allow_tls_decryption: true, retention_days: 30 }]);
      }
      if (q.includes("FROM traffic_evidence_records") && q.includes("SELECT *")) return Promise.resolve([]);
      if (q.includes("INSERT INTO traffic_evidence_records")) {
        capturedParams.push(values);
        return Promise.resolve([{
          id: "00000000-0000-4000-8000-000000000002",
          project_id: scope.projectId, canvas_id: scope.canvasId, job_id: scope.jobId, attempt_id: scope.attemptId,
          seq: values[4], agent_instance_id: values[5], agent_role: values[6], attribution_status: values[7],
          traffic_class: values[8], protocol: values[9], capture_status: values[10], visibility_reason: values[11],
          method: values[12], scheme: values[13], target_host: values[14], target_port: values[15],
          path_query: values[16], status_code: values[17], observed_proxy_entry: values[18],
          observed_target_ip: values[19], observed_egress_ip: values[20],
          path_evidence_json: values[21], dns_evidence_json: values[22], summary_json: values[23],
          blob_key: values[24], auxiliary_blob_keys: values[25], blob_sha256: values[26], blob_bytes: values[27],
          expires_at: values[28], deleted_at: null, deleted_by: null, deletion_reason: null,
          observed_at: values[29], created_at: new Date("2026-12-30T10:00:00.000Z"),
        }]);
      }
      return Promise.resolve([]);
    }, { json: (v: unknown) => v });
    const mockDb = Object.assign(tx, {
      begin: async <T>(fn: (txSql: typeof tx) => Promise<T>) => fn(tx),
    }) as unknown as NonNullable<Parameters<typeof ingestTrafficRecordIdempotent>[1]>["db"];

    const rawPayload = {
      kind: "https" as const,
      request: {
        method: "GET",
        url: "https://api.lab.internal/nul\u0000path",
        headers: [["X-Nul", "a\u0000b"]] as Array<[string, string]>,
      },
      response: {
        status_code: 200,
        headers: [["Content-Type", "text/plain"]] as Array<[string, string]>,
      },
    };
    const res = await ingestTrafficRecordIdempotent({
      ...scope,
      seq: 1,
      agentInstanceId: "inst\u00001",
      agentRole: "explore\u0000r",
      trafficClass: "target",
      protocol: "https",
      captureStatus: "complete",
      visibilityReason: "ok\u0000reason",
      method: "GET\u0000",
      scheme: "https\u0000",
      targetHost: "api.lab.internal",
      targetPort: 443,
      pathQuery: "/nul\u0000path",
      statusCode: 200,
      observedAt: "invalid-date",
      summary: { ["bad\u0000key"]: "val\u0000ue" },
      rawPayload,
    }, { db: mockDb, blobStore: store });

    assert.equal(res.outcome, "inserted");
    const rowValues = capturedParams[0]!;
    assert.equal(rowValues[5], "inst\\01");
    assert.equal(rowValues[6], "explore\\0r");
    assert.equal(rowValues[11], "ok\\0reason");
    assert.equal(rowValues[12], "GET\\0");
    assert.equal(rowValues[13], "https\\0");
    assert.equal(rowValues[16], "/nul\\0path");
    assert.equal((rowValues[23] as Record<string, unknown>)["bad\\0key"], "val\\0ue");
    assert.ok(Number.isFinite((rowValues[29] as Date).getTime()));
    const blobKey = String(rowValues[24]);
    const storedRaw = JSON.parse((await store.get(blobKey))!.toString("utf8"));
    assert.equal(storedRaw.request.url, "https://api.lab.internal/nul\u0000path");
    assert.equal(storedRaw.request.headers[0][1], "a\u0000b");

    capturedParams.length = 0;
    const batchRes = await ingestTrafficRecordsBatch([{
      ...scope,
      seq: 2,
      agentInstanceId: "inst\u00002",
      agentRole: "verify",
      trafficClass: "target",
      protocol: "https",
      captureStatus: "complete",
      targetHost: "api.lab.internal",
      targetPort: 443,
      pathQuery: "/b\u00002",
      statusCode: 200,
      observedAt: "invalid-date",
      summary: { ["k\u00002"]: "v\u00002" },
    }], { db: mockDb, blobStore: store });
    assert.equal(batchRes.ingested, 1);
    const batchValues = capturedParams[0]!;
    assert.equal(batchValues[16], "/b\\02");
    assert.equal((batchValues[23] as Record<string, unknown>)["k\\02"], "v\\02");
    assert.ok(Number.isFinite((batchValues[29] as Date).getTime()));
  } finally {
    await rm(blobDir, { recursive: true, force: true });
  }
});

test("#2018 classifyTrafficIngestError maps blob/conflict/PG/storage errors without leaking raw details", () => {
  const blobErr = classifyTrafficIngestError(new Error("traffic_body_blob_not_found"));
  assert.equal(blobErr.status, 400);
  assert.equal(blobErr.code, "INVALID_BODY_BLOB_REF");

  const conflictErr = classifyTrafficIngestError(new DatabaseConflictExhaustedError(3, new Error("40001")));
  assert.equal(conflictErr.status, 503);
  assert.equal(conflictErr.code, "TRAFFIC_INGEST_DB_CONFLICT");

  for (const code of ["57014", "53300", "53200", "53100", "57P01", "57P02", "57P03", "08006"]) {
    const res = classifyTrafficIngestError(Object.assign(new Error("secret SQL detail"), { code }));
    assert.equal(res.status, 503, `expected 503 for PG ${code}`);
    assert.equal(res.code, "TRAFFIC_INGEST_DB_UNAVAILABLE");
    assert.doesNotMatch(res.message, /secret SQL/);
  }

  const fkErr = classifyTrafficIngestError(Object.assign(new Error("violates fk"), { code: "23503" }));
  assert.equal(fkErr.status, 410);
  assert.equal(fkErr.code, "TRAFFIC_INGEST_ATTEMPT_GONE");

  const pgErr = classifyTrafficIngestError(Object.assign(new Error("syntax secret"), { code: "22P05" }));
  assert.equal(pgErr.status, 500);
  assert.equal(pgErr.code, "TRAFFIC_INGEST_PG_ERROR");
  assert.equal(pgErr.pgCode, "22P05");
  assert.doesNotMatch(pgErr.message, /syntax secret/);

  const storageErr = classifyTrafficIngestError(Object.assign(new Error("bucket down"), { code: "ECONNRESET" }));
  assert.equal(storageErr.status, 503);
  assert.equal(storageErr.code, "TRAFFIC_INGEST_STORAGE_UNAVAILABLE");

  // 5 位大写字母的系统错误码（EPIPE / EBUSY）不得被 extractPgCode 误判为 500 PG 错误
  for (const ioCode of ["EPIPE", "EBUSY"]) {
    const directRes = classifyTrafficIngestError(Object.assign(new Error("broken pipe/busy"), { code: ioCode }));
    assert.equal(directRes.status, 503, `expected 503 for direct ${ioCode}`);
    assert.equal(directRes.code, "TRAFFIC_INGEST_STORAGE_UNAVAILABLE");
    assert.equal(directRes.pgCode, null, `expected null pgCode for direct ${ioCode}`);

    const nestedRes = classifyTrafficIngestError(new Error("wrapped io error", {
      cause: Object.assign(new Error("inner io error"), { code: ioCode }),
    }));
    assert.equal(nestedRes.status, 503, `expected 503 for nested ${ioCode}`);
    assert.equal(nestedRes.code, "TRAFFIC_INGEST_STORAGE_UNAVAILABLE");
    assert.equal(nestedRes.pgCode, null, `expected null pgCode for nested ${ioCode}`);
  }

  const internalErr = classifyTrafficIngestError(new Error("boom secret token"));
  assert.equal(internalErr.status, 500);
  assert.equal(internalErr.code, "TRAFFIC_INGEST_INTERNAL_ERROR");
  assert.doesNotMatch(internalErr.message, /secret token/);
});

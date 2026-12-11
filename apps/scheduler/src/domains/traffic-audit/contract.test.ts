import assert from "node:assert/strict";
import test from "node:test";
import {
  TrafficAuditPolicyPatchSchema,
  normalizePathEvidence,
  resolveAttribution,
  scrubJsonValue,
  scrubRawPayload,
  stripPlatformSecretsFromText,
} from "./contract.js";

test("credential firewall scrubs platform control and gateway secrets while preserving target raw payloads", () => {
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
  assert.ok(!serializedPlatform.includes(jobToken));
  assert.ok(!serializedPlatform.includes(gwToken));
  assert.ok(!serializedPlatform.includes("secret-cookie"));
  assert.equal(platformPayload?.request?.body_base64, null);
  assert.equal(platformPayload?.response?.body_base64, null);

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

  assert.equal(stripPlatformSecretsFromText(`leak=${apiToken}`), "leak=[REDACTED_PLATFORM_CREDENTIAL]");
  assert.deepEqual(scrubJsonValue({ authorization: "Bearer x", note: jobToken }, [jobToken]), {
    authorization: "[REDACTED_PLATFORM_CREDENTIAL]",
    note: "[REDACTED_PLATFORM_CREDENTIAL]",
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

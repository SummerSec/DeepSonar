import assert from "node:assert/strict";
import test from "node:test";
import {
  CAPTURE_STATE_COPY,
  buildTrafficEvidenceTaskLink,
  buildTrafficListEndpoint,
  decodeBase64Payload,
  formatBytesCompact,
} from "./traffic-audit-api";

test("task, project, and global views route to scoped endpoints and link back to canonical evidence ID", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canvasId = "22222222-2222-4222-8222-222222222222";
  const evidenceId = "33333333-3333-4333-8333-333333333333";

  assert.equal(
    buildTrafficListEndpoint("task", { projectId, canvasId }, { protocol: "https", agent_instance_id: "__unknown__" }),
    `/canvases/${canvasId}/traffic?protocol=https&agent_instance_id=__unknown__`,
  );
  assert.equal(
    buildTrafficListEndpoint("project", { projectId }, { target_host: "example.internal" }),
    `/projects/${projectId}/traffic?target_host=example.internal`,
  );
  assert.equal(
    buildTrafficListEndpoint("global", {}, { proxy_or_egress_ip: "127.0.0.1" }),
    `/traffic-audit?proxy_or_egress_ip=127.0.0.1`,
  );

  const link = buildTrafficEvidenceTaskLink(projectId, canvasId, evidenceId);
  assert.equal(
    link,
    `/projects/${projectId}/tasks/${canvasId}?tab=facts&sub=traffic&evidence=${evidenceId}`,
  );
});

test("capture state copy distinguishes zero traffic from not attached, incomplete, and failed", () => {
  assert.notEqual(CAPTURE_STATE_COPY.no_traffic_observed.label, CAPTURE_STATE_COPY.not_attached.label);
  assert.match(CAPTURE_STATE_COPY.not_attached.hint, /不代表零出站流量/);
  assert.equal(CAPTURE_STATE_COPY.failed.tone, "danger");
  assert.equal(CAPTURE_STATE_COPY.incomplete.tone, "warn");
});

test("base64 decoder formats JSON UTF-8 and binary hex safely", () => {
  const jsonDecoded = decodeBase64Payload(Buffer.from('{"ok":true,"n":42}').toString("base64"));
  assert.equal(jsonDecoded.isBinary, false);
  assert.match(jsonDecoded.text, /"ok": true/);

  const binDecoded = decodeBase64Payload(Buffer.from([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]).toString("base64"));
  assert.equal(binDecoded.isBinary, true);
  assert.equal(binDecoded.text, "00 01 de ad be ef");

  assert.equal(formatBytesCompact(512), "512 B");
  assert.equal(formatBytesCompact(2048), "2.0 KiB");
});

test("Burp-aligned query parameters serialize cleanly for regex, negative search, and search_in", () => {
  const url = buildTrafficListEndpoint("global", {}, {
    history_tab: "http",
    in_scope_only: true,
    has_params: true,
    methods: "POST,PUT",
    status_classes: "2xx,4xx",
    mime_types: "json",
    hide_extensions: "css,js,png",
    target_ips: "10.20.0.11,__unknown__",
    egress_ips: "172.20.0.5,172.20.0.6",
    q: "ORD-\\d+",
    search_in: "req_headers,req_body,resp_body",
    regex: true,
    case_sensitive: true,
    negative_search: false,
  });
  assert.match(url, /history_tab=http/);
  assert.match(url, /in_scope_only=true/);
  assert.match(url, /methods=POST%2CPUT/);
  assert.match(url, /status_classes=2xx%2C4xx/);
  assert.match(url, /target_ips=10\.20\.0\.11%2C__unknown__/);
  assert.match(url, /egress_ips=172\.20\.0\.5%2C172\.20\.0\.6/);
  assert.match(url, /search_in=req_headers%2Creq_body%2Cresp_body/);
  assert.match(url, /regex=true/);
  assert.match(url, /case_sensitive=true/);
});

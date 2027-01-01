import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  CAPTURE_STATE_COPY,
  TRAFFIC_PAGE_SIZE,
  buildTrafficDownloadEndpoint,
  buildTrafficEvidenceTaskLink,
  buildTrafficFacetsEndpoint,
  buildTrafficListEndpoint,
  decodeBase64Payload,
  describeTrafficCaptureState,
  formatBytesCompact,
  mergeTrafficQueryPage,
  trafficAuditApi,
  type TrafficCaptureSessionItem,
  type TrafficEvidenceRecord,
  type TrafficQueryResponse,
} from "./traffic-audit-api";
import { TrafficAuditExplorer } from "./components/TrafficAuditExplorer";
import { TrafficEvidenceDetailPane } from "./components/TrafficEvidenceDetailPane";
import { ProjectTrafficPage } from "./pages/ProjectTrafficPage";
import { api } from "./api";
import {
  TRAFFIC_SESSION_SAMPLE_LIMIT,
  TrafficSessionAlertBanner,
  summarizeTrafficSessionAlerts,
} from "./components/TrafficSessionAlertBanner";
import {
  buildTrafficScopeOptions,
  pruneTrafficScopeSelection,
  readTrafficScopeFromParams,
  summarizeTrafficScopeChips,
  writeTrafficScopeToParams,
} from "./traffic-scope-filter";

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
    `/projects/${projectId}/tasks/${canvasId}?tab=traffic&evidence=${evidenceId}`,
  );
});

test("capture state copy distinguishes zero traffic from not attached, incomplete, and failed without speculative wording", () => {
  assert.notEqual(CAPTURE_STATE_COPY.no_traffic_observed.label, CAPTURE_STATE_COPY.not_attached.label);
  assert.doesNotMatch(CAPTURE_STATE_COPY.not_attached.hint, /未开启流量审计|关闭了出网/);
  assert.match(CAPTURE_STATE_COPY.not_attached.hint, /缺少采集端接入证据/);
  assert.match(CAPTURE_STATE_COPY.not_attached.hint, /零留存记录无法证明未发生流量/);
  assert.equal(CAPTURE_STATE_COPY.failed.tone, "danger");
  assert.equal(CAPTURE_STATE_COPY.incomplete.tone, "warn");
});

function makeCaptureSession(
  overrides: Partial<TrafficCaptureSessionItem> = {},
): TrafficCaptureSessionItem {
  return {
    id: overrides.id ?? "sess-1",
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: "job-1",
    attempt_id: "att-1",
    agent_instance_id: "auditor-1",
    agent_role: "auditor",
    capture_mode: "metadata_only",
    status: "not_attached",
    decryption_authorized: false,
    records_captured: 0,
    records_dropped: 0,
    bytes_captured: 0,
    alert_code: null,
    alert_message: null,
    started_at: "2026-12-28T01:00:00.000Z",
    ended_at: "2026-12-28T01:05:00.000Z",
    ...overrides,
  };
}

test("#1921 describeTrafficCaptureState distinguishes all 6 session evidence scenarios accurately", () => {
  // 1. No sessions
  const noSessions = describeTrafficCaptureState("not_attached", []);
  assert.equal(noSessions?.kind, "no_sessions");
  assert.match(noSessions?.hint ?? "", /无历史采集会话记录/);
  assert.doesNotMatch(noSessions?.hint ?? "", /未开启流量审计|关闭了出网/);
  assert.equal(describeTrafficCaptureState(null, []), null);
  assert.equal(describeTrafficCaptureState("observed", [])?.kind, "observed");
  assert.equal(describeTrafficCaptureState("incomplete", [])?.kind, "incomplete");
  assert.equal(describeTrafficCaptureState("failed", [])?.kind, "failed");

  // 2. All disabled / unavailable
  const allDisabled = describeTrafficCaptureState("not_attached", [
    makeCaptureSession({ id: "s-dis", capture_mode: "disabled", status: "not_attached" }),
  ]);
  assert.equal(allDisabled?.kind, "disabled");
  assert.equal(allDisabled?.label, "当时未启用流量审计");
  assert.match(allDisabled?.hint ?? "", /冻结策略均为禁用/);
  assert.match(allDisabled?.hint ?? "", /不使用当前项目配置倒推历史/);

  const allUnavailable = describeTrafficCaptureState("not_attached", [
    makeCaptureSession({ id: "s-unav", capture_mode: "unavailable", status: "not_attached" }),
  ]);
  assert.equal(allUnavailable?.kind, "disabled");
  assert.equal(allUnavailable?.label, "采集能力不可用");
  assert.equal(allUnavailable?.tone, "warn");

  const disAndUnav = describeTrafficCaptureState("not_attached", [
    makeCaptureSession({ id: "s-dis", capture_mode: "disabled", status: "not_attached" }),
    makeCaptureSession({ id: "s-unav", capture_mode: "unavailable", status: "not_attached" }),
  ]);
  assert.equal(disAndUnav?.kind, "disabled");
  assert.match(disAndUnav?.hint ?? "", /1 个冻结策略为禁用、1 个采集不可用/);

  // 3. Enabled (metadata_only / mitmproxy_transparent) but not_attached
  const metaNotAttached = describeTrafficCaptureState("not_attached", [
    makeCaptureSession({ id: "s-meta", capture_mode: "metadata_only", status: "not_attached" }),
  ]);
  assert.equal(metaNotAttached?.kind, "enabled_not_attached");
  assert.equal(metaNotAttached?.label, "已启用但缺少接入证据");
  assert.match(metaNotAttached?.hint ?? "", /元数据模式/);
  assert.match(metaNotAttached?.hint ?? "", /缺少采集端接入证据/);
  assert.match(metaNotAttached?.hint ?? "", /零留存记录无法证明未发生流量/);
  assert.equal(metaNotAttached?.tone, "warn");

  const mitmNotAttached = describeTrafficCaptureState("not_attached", [
    makeCaptureSession({ id: "s-mitm", capture_mode: "mitmproxy_transparent", status: "not_attached" }),
    makeCaptureSession({ id: "s-meta", capture_mode: "metadata_only", status: "not_attached" }),
  ]);
  assert.equal(mitmNotAttached?.kind, "enabled_not_attached");
  assert.match(mitmNotAttached?.hint ?? "", /元数据 \/ 透明代理模式/);

  // 4. Mixed coverage
  const mixedDisabledAndMissing = describeTrafficCaptureState("not_attached", [
    makeCaptureSession({ id: "s-dis", capture_mode: "disabled", status: "not_attached" }),
    makeCaptureSession({ id: "s-meta", capture_mode: "metadata_only", status: "not_attached" }),
  ]);
  assert.equal(mixedDisabledAndMissing?.kind, "mixed");
  assert.match(mixedDisabledAndMissing?.label ?? "", /部分未启用/);
  assert.match(mixedDisabledAndMissing?.hint ?? "", /1 个已启用但缺少接入证据/);
  assert.match(mixedDisabledAndMissing?.hint ?? "", /1 个冻结策略为禁用/);
  assert.match(mixedDisabledAndMissing?.hint ?? "", /不使用当前项目配置倒推历史/);

  const partialAttachedZero = describeTrafficCaptureState("no_traffic_observed", [
    makeCaptureSession({ id: "s-ok", capture_mode: "metadata_only", status: "complete", records_captured: 0 }),
    makeCaptureSession({ id: "s-miss", capture_mode: "metadata_only", status: "not_attached", records_captured: 0 }),
  ]);
  assert.equal(partialAttachedZero?.kind, "mixed");
  assert.equal(partialAttachedZero?.label, "部分已接入，存在未覆盖范围");
  assert.match(partialAttachedZero?.hint ?? "", /1 个已启用且有接入状态/);
  assert.match(partialAttachedZero?.hint ?? "", /1 个已启用但缺少接入证据/);

  const partialAttachedObserved = describeTrafficCaptureState("observed", [
    makeCaptureSession({ id: "s-ok", capture_mode: "mitmproxy_transparent", status: "complete", records_captured: 12 }),
    makeCaptureSession({ id: "s-dis", capture_mode: "disabled", status: "not_attached", records_captured: 0 }),
  ]);
  assert.equal(partialAttachedObserved?.kind, "mixed");
  assert.equal(partialAttachedObserved?.label, "已采集部分证据（覆盖不完整）");
  assert.match(partialAttachedObserved?.hint ?? "", /1 个冻结策略为禁用/);

  // 5. Confirmed attached with 0 records
  const attachedComplete = describeTrafficCaptureState("no_traffic_observed", [
    makeCaptureSession({ id: "s-ok", capture_mode: "metadata_only", status: "complete", records_captured: 0 }),
  ]);
  assert.equal(attachedComplete?.kind, "attached_no_records");
  assert.equal(attachedComplete?.label, "已确认接入，未观察到记录");
  assert.match(attachedComplete?.hint ?? "", /无法证明未发生流量或已覆盖全部范围/);

  const attachedActive = describeTrafficCaptureState("no_traffic_observed", [
    makeCaptureSession({ id: "s-act", capture_mode: "metadata_only", status: "active", records_captured: 0 }),
  ]);
  assert.equal(attachedActive?.kind, "attached_no_records");
  assert.equal(attachedActive?.label, "运行中，暂未观察到留存记录");
  assert.match(attachedActive?.hint ?? "", /active/);

  const attachedMixedActiveComplete = describeTrafficCaptureState("no_traffic_observed", [
    makeCaptureSession({ id: "s-ok", capture_mode: "metadata_only", status: "complete", records_captured: 0 }),
    makeCaptureSession({ id: "s-act", capture_mode: "metadata_only", status: "active", records_captured: 0 }),
  ]);
  assert.equal(attachedMixedActiveComplete?.kind, "attached_no_records");
  assert.match(attachedMixedActiveComplete?.hint ?? "", /1 个已确认完成接入、1 个处于 active 状态/);

  // 6. Incomplete / failed / storage_full / restarted
  const incomplete = describeTrafficCaptureState("incomplete", [
    makeCaptureSession({ id: "s-inc", capture_mode: "metadata_only", status: "incomplete", records_dropped: 2 }),
    makeCaptureSession({ id: "s-miss", capture_mode: "metadata_only", status: "not_attached" }),
  ]);
  assert.equal(incomplete?.kind, "incomplete");
  assert.match(incomplete?.hint ?? "", /会话不完整/);
  assert.match(incomplete?.hint ?? "", /存在丢弃记录/);
  assert.match(incomplete?.hint ?? "", /1 个已启用但缺少接入证据/);

  const storageFull = describeTrafficCaptureState("incomplete", [
    makeCaptureSession({ id: "s-full", capture_mode: "mitmproxy_transparent", status: "storage_full" }),
  ]);
  assert.equal(storageFull?.kind, "incomplete");
  assert.match(storageFull?.hint ?? "", /存储已满/);

  const restarted = describeTrafficCaptureState("incomplete", [
    makeCaptureSession({ id: "s-rst", capture_mode: "mitmproxy_transparent", status: "restarted" }),
  ]);
  assert.equal(restarted?.kind, "incomplete");
  assert.match(restarted?.hint ?? "", /采集重启/);

  const failed = describeTrafficCaptureState("failed", [
    makeCaptureSession({ id: "s-fail", capture_mode: "metadata_only", status: "failed" }),
    makeCaptureSession({ id: "s-dis", capture_mode: "disabled", status: "not_attached" }),
  ]);
  assert.equal(failed?.kind, "failed");
  assert.equal(failed?.tone, "danger");
  assert.match(failed?.hint ?? "", /1 个采集失败/);
  assert.match(failed?.hint ?? "", /1 个冻结策略为禁用/);
});

test("#1921 TrafficAuditExplorer distinguishes disabled/not_attached from metadata_only/not_attached in empty state", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic-audit" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const origList = trafficAuditApi.list;
  const origFacets = trafficAuditApi.facets;

  let activeSessions: TrafficCaptureSessionItem[] = [
    makeCaptureSession({ id: "s-dis", capture_mode: "disabled", status: "not_attached" }),
  ];
  trafficAuditApi.list = async () => ({
    items: [],
    total: 0,
    has_more: false,
    capture_state: "not_attached",
    sessions: activeSessions,
    search_window: {
      truncated: false,
      scanned_records: 0,
      total_candidates: 0,
      scan_limit: 5000,
      window_order: "newest_first",
    },
  });
  trafficAuditApi.facets = async () => ({
    total: 0,
    capture_state: "not_attached",
    sessions: activeSessions,
    facets: {
      target_ips: [], egress_ips: [], proxy_entries: [], target_hosts: [],
      agent_instance_ids: [], job_ids: [], attempt_ids: [],
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic-audit"] }, createElement(TrafficAuditExplorer, { scope: "global" })));
    });
    const emptyDisabled = container.querySelector(".traffic-empty")?.textContent ?? "";
    assert.match(emptyDisabled, /当时未启用流量审计/);
    assert.match(emptyDisabled, /冻结策略均为禁用/);

    // Switch fixture to metadata_only / not_attached and refresh
    activeSessions = [
      makeCaptureSession({ id: "s-meta", capture_mode: "metadata_only", status: "not_attached" }),
    ];
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("刷新"));
    assert.ok(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    const emptyMeta = container.querySelector(".traffic-empty")?.textContent ?? "";
    assert.match(emptyMeta, /已启用但缺少接入证据/);
    assert.match(emptyMeta, /元数据模式/);
    assert.match(emptyMeta, /零留存记录无法证明未发生流量/);
    assert.doesNotMatch(emptyMeta, /该项目未开启流量审计/);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.list = origList;
    trafficAuditApi.facets = origFacets;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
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

test("traffic scope filter supports multi-select URL sync, cascading prune, and named options", () => {
  const facets = {
    target_ips: [],
    egress_ips: [],
    proxy_entries: [],
    target_hosts: [],
    agent_instance_ids: [],
    job_ids: ["job-a1", "job-b1"],
    attempt_ids: ["att-a1", "att-b1"],
    projects: [
      { id: "proj-a", name: "Tesla Web", record_count: 12 },
      { id: "proj-b", name: "Mobile App", record_count: 3 },
    ],
    canvases: [
      { id: "canvas-a1", project_id: "proj-a", project_name: "Tesla Web", title: "登录认证审计", record_count: 12 },
      { id: "canvas-b1", project_id: "proj-b", project_name: "Mobile App", title: "APK 逆向", record_count: 3 },
    ],
    jobs: [
      { id: "job-a1", project_id: "proj-a", canvas_id: "canvas-a1", canvas_title: "登录认证审计", type: "audit", role_name: "web_audit", status: "running", created_at: null, record_count: 12 },
      { id: "job-b1", project_id: "proj-b", canvas_id: "canvas-b1", canvas_title: "APK 逆向", type: "reverse", role_name: null, status: "succeeded", created_at: null, record_count: 3 },
    ],
    attempts: [
      { id: "att-a1", project_id: "proj-a", canvas_id: "canvas-a1", job_id: "job-a1", attempt_no: 2, status: "active", started_at: null, record_count: 12 },
      { id: "att-b1", project_id: "proj-b", canvas_id: "canvas-b1", job_id: "job-b1", attempt_no: 1, status: "succeeded", started_at: null, record_count: 3 },
    ],
  };

  // URL round-trip preserves unrelated query params such as tab and evidence
  const initial = new URLSearchParams("tab=traffic&evidence=ev-1&project_ids=proj-a,proj-b&canvas_ids=canvas-a1&job_ids=job-a1&attempt_ids=att-a1");
  const parsedGlobal = readTrafficScopeFromParams(initial, "global");
  assert.deepEqual(parsedGlobal, {
    projectIds: ["proj-a", "proj-b"],
    canvasIds: ["canvas-a1"],
    jobIds: ["job-a1"],
    attemptIds: ["att-a1"],
  });
  const parsedTask = readTrafficScopeFromParams(initial, "task");
  assert.deepEqual(parsedTask, {
    projectIds: [],
    canvasIds: [],
    jobIds: ["job-a1"],
    attemptIds: ["att-a1"],
  });

  // Unselecting proj-a prunes canvases, jobs, and attempts belonging to proj-a
  const pruned = pruneTrafficScopeSelection(parsedGlobal, { projectIds: ["proj-b"] }, facets);
  assert.deepEqual(pruned, {
    projectIds: ["proj-b"],
    canvasIds: [],
    jobIds: [],
    attemptIds: [],
  });

  const written = writeTrafficScopeToParams(initial, "global", pruned);
  assert.equal(written.get("tab"), "traffic");
  assert.equal(written.get("evidence"), "ev-1");
  assert.equal(written.get("project_ids"), "proj-b");
  assert.equal(written.has("canvas_ids"), false);

  const options = buildTrafficScopeOptions("global", parsedGlobal, facets);
  assert.equal(options.projects[0]?.label, "Tesla Web");
  assert.equal(options.canvases[0]?.label, "登录认证审计");
  assert.match(options.jobs[0]?.label ?? "", /web_audit \(audit\)/);
  assert.match(options.attempts[0]?.label ?? "", /第 2 次尝试/);

  const chips = summarizeTrafficScopeChips("global", parsedGlobal, facets);
  assert.ok(chips.some((c) => c.includes("Tesla Web")));
  assert.ok(chips.some((c) => c.includes("登录认证审计")));
});

function makeRecord(index: number): TrafficEvidenceRecord {
  const id = `ev-${String(index).padStart(2, "0")}`;
  return {
    id,
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: "job-11111111",
    attempt_id: "att-111111",
    project_name: "Demo Project",
    canvas_title: "Demo Task",
    job_type: "audit",
    job_role_name: "audit",
    attempt_no: 1,
    seq: index,
    agent_instance_id: "auditor-1",
    agent_role: "auditor",
    attribution_status: "verified",
    traffic_class: "target",
    protocol: "https",
    capture_status: "complete",
    visibility_reason: null,
    method: "POST",
    scheme: "https",
    target_host: `svc-${index}.example.internal`,
    target_port: 443,
    path_query: `/v1/item/${index}`,
    status_code: 200,
    observed_proxy_entry: "172.20.0.2:8080",
    observed_target_ip: "10.20.0.11",
    observed_egress_ip: "172.20.0.5",
    path_evidence: {
      target_host: `svc-${index}.example.internal`,
      target_port: 443,
      dns_candidates: ["10.20.0.11"],
      configured_proxy_hops: ["http://172.20.0.2:8080"],
      observed_proxy_entry: "172.20.0.2:8080",
      observed_target_ip: "10.20.0.11",
      observed_egress_ip: "172.20.0.5",
      evidence_sources: {
        dns_candidates: "dns",
        configured_proxy_hops: "config",
        observed_proxy_entry: "observed",
        observed_target_ip: "observed",
        observed_egress_ip: "observed",
      },
    },
    dns_evidence: null,
    summary: {},
    has_raw_payload: true,
    blob_sha256: "a".repeat(64),
    blob_bytes: 512,
    expires_at: "2027-01-01T00:00:00Z",
    deleted_at: null,
    deleted_by: null,
    deletion_reason: null,
    observed_at: "2026-12-13T07:12:09.000Z",
    raw_visibility: "available",
  };
}

test("inline traffic detail expands directly below the activated row, keeps focus across async load, and restores focus on close or Escape", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }

  const scrolled: Array<{ tag: string; label: string | null; block: unknown }> = [];
  dom.window.HTMLElement.prototype.scrollIntoView = function (arg?: boolean | ScrollIntoViewOptions) {
    scrolled.push({
      tag: this.tagName,
      label: this.getAttribute("aria-label") ?? this.id ?? null,
      block: typeof arg === "object" && arg ? arg.block : null,
    });
  };

  const items = Array.from({ length: 30 }, (_, idx) => makeRecord(idx + 1));
  const listResponse: TrafficQueryResponse = {
    items,
    total: 60,
    has_more: true,
    capture_state: "observed",
    sessions: [],
    facets: {
      target_ips: ["10.20.0.11"],
      egress_ips: ["172.20.0.5"],
      proxy_entries: ["172.20.0.2:8080"],
      target_hosts: items.map((i) => i.target_host!),
      agent_instance_ids: ["auditor-1"],
      job_ids: ["job-11111111"],
      attempt_ids: ["att-111111"],
      projects: [{ id: "proj-1", name: "Demo Project", record_count: 60 }],
      canvases: [{ id: "canvas-1", project_id: "proj-1", project_name: "Demo Project", title: "Demo Task", record_count: 60 }],
      jobs: [{ id: "job-11111111", project_id: "proj-1", canvas_id: "canvas-1", canvas_title: "Demo Task", type: "audit", role_name: "audit", status: "running", created_at: null, record_count: 60 }],
      attempts: [{ id: "att-111111", project_id: "proj-1", canvas_id: "canvas-1", job_id: "job-11111111", attempt_no: 1, status: "active", started_at: null, record_count: 60 }],
    },
  };

  const original = { list: trafficAuditApi.list, detail: trafficAuditApi.detail, raw: trafficAuditApi.raw };
  let resolveDetail!: (rec: TrafficEvidenceRecord) => void;
  const listCalls: Array<Record<string, unknown>> = [];
  trafficAuditApi.list = async (_scope, _ids, params) => {
    listCalls.push((params ?? {}) as Record<string, unknown>);
    return listResponse;
  };
  trafficAuditApi.detail = (id) => {
    const rec = items.find((item) => item.id === id) ?? items[0];
    return new Promise((resolve) => {
      resolveDetail = () => resolve(rec);
    });
  };
  trafficAuditApi.raw = async (id) => ({
    id,
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: "job-11111111",
    attempt_id: "att-111111",
    capture_status: "complete",
    visibility: "available",
    sha256: "a".repeat(64),
    payload: {
      request: { method: "POST", url: "https://svc-1.example.internal/v1/item/1", headers: [], body_base64: null },
      response: { status_code: 200, headers: [], body_base64: null },
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic-audit?project_ids=proj-1"] }, createElement(TrafficAuditExplorer, { scope: "global" })));
    });

    assert.equal(listCalls[0]?.project_ids, "proj-1", "URL scope params are forwarded to the traffic query");
    const scopeGroup = container.querySelector('[aria-label="流量审计查看范围"]');
    assert.ok(scopeGroup, "global traffic page mounts visible scope filter controls on first screen");
    assert.ok(scopeGroup.querySelector('[aria-label="按项目筛选范围"]'));
    assert.ok(scopeGroup.querySelector('[aria-label="按任务筛选范围"]'));
    assert.ok(scopeGroup.querySelector('[aria-label="按运行筛选范围"]'));
    assert.ok(scopeGroup.querySelector('[aria-label="按尝试筛选范围"]'));
    assert.match(container.textContent ?? "", /Demo Project/);
    assert.match(container.textContent ?? "", /Demo Task/);

    const rowButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button.traffic-row-detail-btn"));
    assert.equal(rowButtons.length, 30, "every row exposes a real keyboard-operable detail trigger button");
    // 0. Time column header exposes an accessible asc/desc sort toggle defaulting to desc
    const sortBtn = container.querySelector<HTMLButtonElement>("th button.traffic-sort-btn");
    assert.ok(sortBtn, "time column renders a sort button");
    assert.equal(sortBtn.closest("th")?.getAttribute("aria-sort"), "descending");
    assert.equal(listCalls.at(-1)?.sort_dir, "desc");
    await act(async () => {
      sortBtn.click();
    });
    assert.equal(sortBtn.closest("th")?.getAttribute("aria-sort"), "ascending");
    assert.equal(listCalls.at(-1)?.sort_dir, "asc");
    await act(async () => {
      sortBtn.click();
    });
    assert.equal(sortBtn.closest("th")?.getAttribute("aria-sort"), "descending");
    assert.equal(listCalls.at(-1)?.sort_dir, "desc");
    const firstBtn = rowButtons[0];
    const secondBtn = rowButtons[1];
    const firstRow = firstBtn.closest("tr")!;
    const secondRow = secondBtn.closest("tr")!;
    assert.equal(firstBtn.getAttribute("aria-expanded"), "false");
    assert.equal(firstBtn.textContent?.trim(), "详情");
    const firstRowTaskLink = firstBtn.parentElement?.querySelector("a");
    assert.ok(firstRowTaskLink, "task navigation link remains distinct beside the detail button");
    assert.equal(firstRowTaskLink.textContent?.trim(), "任务");

    // 1. Open row 1 on a 30-row list: detail expands directly under row 1 (not after row 30)
    await act(async () => {
      firstBtn.click();
    });
    const detailRow = firstRow.nextElementSibling as HTMLTableRowElement | null;
    assert.ok(detailRow, "detail row mounts immediately below row 1");
    assert.ok(detailRow.classList.contains("traffic-detail-row"), "detail expands directly below row 1");
    assert.equal(detailRow.nextElementSibling, secondRow, "row 2 follows immediately beneath row 1 detail");
    const detailSection = detailRow.querySelector<HTMLElement>("section.traffic-detail");
    assert.ok(detailSection, "detail section mounts inside the inline detail row");
    assert.equal(detailSection.classList.contains("is-standalone"), false);
    assert.equal(firstBtn.getAttribute("aria-expanded"), "true");
    assert.equal(firstBtn.getAttribute("aria-controls"), detailSection.id);
    const heading = detailSection.querySelector<HTMLHeadingElement>("h2.traffic-detail-heading");
    assert.ok(heading, "detail pane renders a semantic focusable heading");
    assert.equal(dom.window.document.activeElement, heading, "activating row 1 hands focus to the inline detail heading");
    assert.equal(scrolled.at(-1)?.block, "nearest", "inline expansion aligns gently without jumping away");

    // Async detail resolution must keep focus on the same heading node
    await act(async () => {
      resolveDetail(items[0]);
    });
    assert.equal(dom.window.document.activeElement, heading, "focus survives async detail load");
    assert.match(heading.textContent ?? "", /svc-1\.example\.internal/);

    // 2. Escape closes delete confirmation first, then collapses inline detail and restores focus to row 1 trigger
    const deleteBtn = Array.from(detailSection.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "删除原文",
    );
    assert.ok(deleteBtn);
    await act(async () => {
      deleteBtn.click();
    });
    assert.ok(detailSection.querySelector('input[placeholder*="删除原因"]'));
    await act(async () => {
      detailSection.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(detailSection.querySelector('input[placeholder*="删除原因"]'), null, "first Escape closes delete confirm");
    assert.ok(container.querySelector("tr.traffic-detail-row"), "inline detail stays open");

    await act(async () => {
      detailSection.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(container.querySelector("tr.traffic-detail-row"), null, "second Escape closes inline detail");
    assert.equal(dom.window.document.activeElement, firstBtn, "closing returns focus to row 1 trigger button");

    // 3. Switching from row 1 to row 2 moves the inline expansion beneath row 2, and clicking "收起" restores focus to row 2
    await act(async () => {
      firstBtn.click();
    });
    await act(async () => {
      resolveDetail(items[0]);
    });
    await act(async () => {
      secondBtn.click();
    });
    assert.equal(firstRow.nextElementSibling, secondRow, "row 1 detail collapsed");
    const row2DetailRow = secondRow.nextElementSibling as HTMLTableRowElement | null;
    assert.ok(row2DetailRow, "detail row mounts immediately below row 2");
    assert.ok(row2DetailRow.classList.contains("traffic-detail-row"), "detail expands directly below row 2");
    const activeDetail = row2DetailRow.querySelector<HTMLElement>("section.traffic-detail")!;
    assert.equal(dom.window.document.activeElement, activeDetail.querySelector("h2.traffic-detail-heading"));
    await act(async () => {
      resolveDetail(items[1]);
    });
    const closeBtn = Array.from(activeDetail.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "收起",
    );
    assert.ok(closeBtn);
    await act(async () => {
      closeBtn.click();
    });
    assert.equal(container.querySelector("tr.traffic-detail-row"), null);
    assert.equal(dom.window.document.activeElement, secondBtn, "closing after switching returns focus to row 2 trigger");
  } finally {
    await act(async () => root.unmount());
    Object.assign(trafficAuditApi, original);
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("inline traffic CSS constrains expanded row frame to visible container width and pins mobile actions", () => {
  const css = readFileSync(new URL("./traffic-audit.css", import.meta.url), "utf8");
  const pane = readFileSync(new URL("./components/TrafficEvidenceDetailPane.tsx", import.meta.url), "utf8");
  assert.match(css, /\.traffic-table-wrap[\s\S]*container-type:\s*inline-size;/);
  assert.match(css, /\.traffic-explorer[\s\S]*container-type:\s*inline-size;/);
  assert.doesNotMatch(css, /\.traffic-shell\s*\{[^}]*max-width:\s*1440px/);
  assert.match(css, /\.traffic-alert-list[\s\S]*max-height:[\s\S]*overflow-y:\s*auto;/);
  assert.match(css, /\.traffic-alert-list:focus-visible[\s\S]*outline:/);
  assert.match(css, /\.traffic-alert-msg[\s\S]*overflow-wrap:\s*anywhere;/);
  assert.match(css, /\.traffic-detail-inline-frame[\s\S]*position:\s*sticky;[\s\S]*left:\s*0;[\s\S]*width:\s*100cqi;/);
  assert.match(css, /@media \(max-width: 960px\)[\s\S]*\.traffic-col-actions[\s\S]*position:\s*sticky;[\s\S]*right:\s*0;/);
  assert.match(css, /\.traffic-payload-grid > \.traffic-payload-pane\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  assert.match(pane, /min-w-0 flex-1 break-all[\s\S]*reqPart\?\.url/);
  assert.equal(
    buildTrafficListEndpoint("global", {}, { sort_dir: "asc" }),
    "/traffic-audit?sort_dir=asc",
  );
});

test("session alert banner aggregates incomplete drop alerts, collapses by default, and toggles detail rows", async () => {
  const sessions: TrafficQueryResponse["sessions"] = [
    {
      id: "sess-1",
      project_id: "proj-1",
      canvas_id: "canvas-1",
      job_id: "a8dea82b-0000-4000-8000-000000000001",
      attempt_id: "a00905c3-0000-4000-8000-000000000001",
      agent_instance_id: "auditor-1",
      agent_role: "auditor",
      capture_mode: "mitmproxy_transparent",
      status: "incomplete",
      decryption_authorized: true,
      records_captured: 12,
      records_dropped: 2,
      bytes_captured: 4096,
      alert_code: "shipper_dropped",
      alert_message: "http_502",
      started_at: "2026-12-13T07:00:00.000Z",
      ended_at: "2026-12-13T07:05:00.000Z",
    },
    {
      id: "sess-2",
      project_id: "proj-1",
      canvas_id: "canvas-1",
      job_id: "f0879b82-0000-4000-8000-000000000002",
      attempt_id: "c0e2072e-0000-4000-8000-000000000002",
      agent_instance_id: "auditor-2",
      agent_role: "auditor",
      capture_mode: "mitmproxy_transparent",
      status: "incomplete",
      decryption_authorized: true,
      records_captured: 9,
      records_dropped: 1,
      bytes_captured: 2048,
      alert_code: "shipper_dropped",
      alert_message: "URLError:<urlopen error [Errno 32] Broken pipe>",
      started_at: "2026-12-13T07:06:00.000Z",
      ended_at: "2026-12-13T07:10:00.000Z",
    },
    {
      id: "sess-3",
      project_id: "proj-1",
      canvas_id: "canvas-1",
      job_id: "d6bea457-0000-4000-8000-000000000003",
      attempt_id: "237fc4fe-0000-4000-8000-000000000003",
      agent_instance_id: "auditor-3",
      agent_role: "auditor",
      capture_mode: "mitmproxy_transparent",
      status: "incomplete",
      decryption_authorized: true,
      records_captured: 8,
      records_dropped: 2,
      bytes_captured: 1024,
      alert_code: "shipper_dropped",
      alert_message: "http_502",
      started_at: "2026-12-13T07:11:00.000Z",
      ended_at: "2026-12-13T07:15:00.000Z",
    },
  ];

  const summary = summarizeTrafficSessionAlerts(sessions);
  assert.equal(summary.loadedSessionCount, 3);
  assert.equal(summary.windowMayBeTruncated, false);
  assert.equal(summary.sessionCount, 3);
  assert.equal(summary.totalDropped, 5);
  assert.deepEqual(summary.reasonGroups, [
    { reason: "http_502", count: 2, dropped: 4 },
    { reason: "URLError:<urlopen error [Errno 32] Broken pipe>", count: 1, dropped: 1 },
  ]);

  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic-audit" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const originalList = trafficAuditApi.list;
  trafficAuditApi.list = async () => ({
    items: [makeRecord(1)],
    total: 1,
    has_more: false,
    capture_state: "incomplete",
    sessions,
    facets: {
      target_ips: [],
      egress_ips: [],
      proxy_entries: [],
      target_hosts: [],
      agent_instance_ids: [],
      job_ids: [],
      attempt_ids: [],
      projects: [],
      canvases: [],
      jobs: [],
      attempts: [],
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic-audit"] }, createElement(TrafficAuditExplorer, { scope: "global" })));
    });

    const banner = container.querySelector<HTMLElement>(".traffic-alert-banner");
    assert.ok(banner, "alert banner mounts");
    assert.equal(banner.getAttribute("role"), null, "outer banner does not wrap entire detail region in role=status");
    const statusTitle = banner.querySelector<HTMLElement>('.traffic-alert-title[role="status"]');
    assert.ok(statusTitle, "only the compact summary headline announces role=status");
    assert.match(statusTitle.textContent ?? "", /最近 3 个采集会话中有 3 个告警 · 丢弃 5 条/);
    assert.doesNotMatch(statusTitle.textContent ?? "", /共丢弃/);

    const toggle = container.querySelector<HTMLButtonElement>("button.traffic-alert-toggle");
    assert.ok(toggle, "alert banner renders a collapse/expand button");
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "alert list starts collapsed to protect first-screen space");
    assert.equal(container.querySelector(".traffic-alert-list"), null);
    assert.match(container.textContent ?? "", /http_502/);

    await act(async () => {
      toggle.click();
    });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const scrollRegion = container.querySelector<HTMLElement>(".traffic-alert-list");
    assert.ok(scrollRegion, "expanded detail scroll region mounts");
    assert.equal(scrollRegion.getAttribute("tabindex"), "0", "scroll region is keyboard focusable via Tab");
    assert.equal(scrollRegion.getAttribute("role"), "region");
    assert.equal(scrollRegion.closest('[role="status"]'), null, "expanded detail rows stay outside role=status live region");

    const rows = scrollRegion.querySelectorAll(".traffic-alert-row");
    assert.equal(rows.length, 3);
    assert.match(rows[0].textContent ?? "", /job:a8dea82b \/ att:a00905c3/);
    assert.match(rows[1].textContent ?? "", /Broken pipe/);

    await act(async () => {
      toggle.click();
    });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(container.querySelector(".traffic-alert-list"), null);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.list = originalList;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("101 synthetic sessions truncated to the newest 100 never present hidden older drops as full-scope clean", async () => {
  const makeSession = (index: number, alerted: boolean): TrafficQueryResponse["sessions"][number] => ({
    id: `sess-${String(index).padStart(3, "0")}`,
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: `job-${String(index).padStart(4, "0")}-0000-4000-8000-000000000001`,
    attempt_id: `att-${String(index).padStart(4, "0")}-0000-4000-8000-000000000001`,
    agent_instance_id: "auditor-1",
    agent_role: "auditor",
    capture_mode: "mitmproxy_transparent",
    status: alerted ? "incomplete" : "complete",
    decryption_authorized: true,
    records_captured: 10,
    records_dropped: alerted ? 2 : 0,
    bytes_captured: 1024,
    alert_code: alerted ? "shipper_dropped" : null,
    alert_message: alerted ? "http_502" : null,
    started_at: new Date(Date.UTC(2026, 11, 14, 10, 0, 0) - index * 60_000).toISOString(),
    ended_at: new Date(Date.UTC(2026, 11, 14, 10, 0, 30) - index * 60_000).toISOString(),
  });

  // 101 sessions ordered by started_at DESC: newest 100 healthy, #101 has dropped records beyond LIMIT 100.
  const all101 = [
    ...Array.from({ length: TRAFFIC_SESSION_SAMPLE_LIMIT }, (_, idx) => makeSession(idx + 1, false)),
    makeSession(TRAFFIC_SESSION_SAMPLE_LIMIT + 1, true),
  ];
  assert.equal(all101.length, 101);
  assert.equal(all101[100].records_dropped, 2);

  const returnedWindow = all101.slice(0, TRAFFIC_SESSION_SAMPLE_LIMIT);
  const cleanWindowSummary = summarizeTrafficSessionAlerts(returnedWindow);
  assert.equal(cleanWindowSummary.loadedSessionCount, 100);
  assert.equal(cleanWindowSummary.windowMayBeTruncated, true);
  assert.equal(cleanWindowSummary.sessionCount, 0);

  // Also check a capped 100-session window where 2 sessions in-window have alerts.
  const alertedWindow = [makeSession(1, true), makeSession(2, true), ...all101.slice(2, TRAFFIC_SESSION_SAMPLE_LIMIT)];
  const alertedWindowSummary = summarizeTrafficSessionAlerts(alertedWindow);
  assert.equal(alertedWindowSummary.loadedSessionCount, 100);
  assert.equal(alertedWindowSummary.windowMayBeTruncated, true);
  assert.equal(alertedWindowSummary.sessionCount, 2);
  assert.equal(alertedWindowSummary.totalDropped, 4);

  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic-audit" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const originalList = trafficAuditApi.list;
  let activeSessions = returnedWindow;
  trafficAuditApi.list = async () => ({
    items: [makeRecord(1)],
    total: 1,
    has_more: false,
    capture_state: "observed",
    sessions: activeSessions,
    facets: {
      target_ips: [],
      egress_ips: [],
      proxy_entries: [],
      target_hosts: [],
      agent_instance_ids: [],
      job_ids: [],
      attempt_ids: [],
      projects: [],
      canvases: [],
      jobs: [],
      attempts: [],
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    // 1. 100 healthy sessions returned out of 101 total: window notice stays visible and discloses truncation.
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic-audit"] }, createElement(TrafficAuditExplorer, { scope: "global" })));
    });
    const note = container.querySelector<HTMLElement>(".traffic-alert-banner.is-window-note");
    assert.ok(note, "100-session capped window with zero alerts still discloses the sample window");
    assert.match(note.textContent ?? "", /最近 100 个采集会话无告警（更早会话未统计）/);
    assert.match(container.textContent ?? "", /最近 100 会话/);

    // 2. 100 capped sessions with 2 alerted: labels drops as in-window and discloses older sessions are excluded.
    activeSessions = alertedWindow;
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("刷新"));
    assert.ok(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    const statusTitle = container.querySelector<HTMLElement>('.traffic-alert-title[role="status"]');
    assert.ok(statusTitle);
    assert.match(statusTitle.textContent ?? "", /最近 100 个采集会话中有 2 个告警 · 窗口内丢弃 4 条（更早会话未统计）/);
    assert.doesNotMatch(statusTitle.textContent ?? "", /共丢弃/);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.list = originalList;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("#1609 truncated search discloses incomplete window on empty results and aria-sort tracks rendered data", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic-audit" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const originalList = trafficAuditApi.list;
  const emptyFacets = {
    target_ips: [],
    egress_ips: [],
    proxy_entries: [],
    target_hosts: [],
    agent_instance_ids: [],
    job_ids: [],
    attempt_ids: [],
    projects: [],
    canvases: [],
    jobs: [],
    attempts: [],
  };
  const record1: TrafficEvidenceRecord = {
    id: "ev-sort-1",
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: "job-1",
    attempt_id: "att-1",
    seq: 1,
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
    path_query: "/a",
    status_code: 200,
    observed_proxy_entry: null,
    observed_target_ip: "10.0.0.1",
    observed_egress_ip: "172.16.0.1",
    path_evidence: {
      target_host: "target.internal",
      target_port: 443,
      dns_candidates: [],
      configured_proxy_hops: [],
      observed_proxy_entry: null,
      observed_target_ip: "10.0.0.1",
      observed_egress_ip: "172.16.0.1",
    },
    dns_evidence: null,
    summary: {},
    has_raw_payload: false,
    blob_sha256: null,
    blob_bytes: 0,
    expires_at: "2027-01-01T00:00:00.000Z",
    deleted_at: null,
    deleted_by: null,
    deletion_reason: null,
    observed_at: "2026-12-14T10:00:00.000Z",
  };

  let callCount = 0;
  let resolvePendingSort: ((res: TrafficQueryResponse) => void) | null = null;
  trafficAuditApi.list = async () => {
    callCount += 1;
    if (callCount === 1) {
      return {
        items: [],
        total: 0,
        has_more: false,
        capture_state: "observed",
        sessions: [],
        facets: emptyFacets,
        search_window: {
          truncated: true,
          scanned_records: 500,
          total_candidates: 620,
          scan_limit: 500,
          window_order: "newest_first",
        },
      };
    }
    if (callCount === 2) {
      return {
        items: [record1],
        total: 1,
        has_more: false,
        capture_state: "observed",
        sessions: [],
        facets: emptyFacets,
      };
    }
    return new Promise<TrafficQueryResponse>((resolve) => {
      resolvePendingSort = resolve;
    });
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    // 1. Truncated empty search must disclose incomplete coverage rather than claiming no evidence exists.
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic-audit"] }, createElement(TrafficAuditExplorer, { scope: "global" })));
    });
    const banner = container.querySelector<HTMLElement>('[data-search-truncated="true"]');
    assert.ok(banner, "truncated search window banner must render");
    assert.match(banner.textContent ?? "", /500 \/ 620/);
    assert.match(banner.textContent ?? "", /120 条更早记录未扫描/);
    const emptyBox = container.querySelector<HTMLElement>(".traffic-empty");
    assert.ok(emptyBox);
    assert.match(emptyBox.textContent ?? "", /尚有 120 条更早记录未扫描/);

    // 2. Refresh to load table, then trigger sort toggle whose response stays in flight:
    //    aria-sort must stay "descending" until the ascending payload actually resolves.
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("刷新"));
    assert.ok(refreshBtn);
    await act(async () => { refreshBtn.click(); });
    const timeHeader = () => container.querySelector<HTMLTableCellElement>("th[aria-sort]");
    assert.equal(timeHeader()?.getAttribute("aria-sort"), "descending");

    const sortBtn = container.querySelector<HTMLButtonElement>(".traffic-sort-btn");
    assert.ok(sortBtn);
    await act(async () => { sortBtn.click(); });
    assert.ok(resolvePendingSort, "sort flip should issue a new request");
    assert.equal(timeHeader()?.getAttribute("aria-sort"), "descending", "aria-sort must describe rendered data while refresh is in flight");

    await act(async () => {
      resolvePendingSort!({
        items: [record1],
        total: 1,
        has_more: false,
        capture_state: "observed",
        sessions: [],
        facets: emptyFacets,
      });
    });
    assert.equal(timeHeader()?.getAttribute("aria-sort"), "ascending", "aria-sort updates once sorted response renders");
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.list = originalList;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("mergeTrafficQueryPage deduplicates by ID, forwards next_cursor, reflects live total, and stops on empty tail", () => {
  const page1: TrafficQueryResponse = {
    items: [makeRecord(1), makeRecord(2), makeRecord(3)],
    total: 6,
    has_more: true,
    next_cursor: "cur-3",
    capture_state: "observed",
    sessions: [],
    facets: {
      target_ips: ["10.20.0.11"],
      egress_ips: [],
      proxy_entries: [],
      target_hosts: [],
      agent_instance_ids: [],
      job_ids: [],
      attempt_ids: [],
    },
  };
  // Overlap on record 3 plus updated lower total (e.g. an earlier record expired)
  const page2: TrafficQueryResponse = {
    items: [makeRecord(3), makeRecord(4), makeRecord(5)],
    total: 5,
    has_more: false,
    next_cursor: null,
    capture_state: "observed",
    sessions: [],
  };
  const merged = mergeTrafficQueryPage(page1, page2);
  assert.deepEqual(merged.items.map((r) => r.id), ["ev-01", "ev-02", "ev-03", "ev-04", "ev-05"]);
  assert.equal(merged.total, 5);
  assert.equal(merged.has_more, false);
  assert.equal(merged.next_cursor, null);
  assert.deepEqual(merged.facets?.target_ips, ["10.20.0.11"]);

  // Empty tail response preserves previous total and stops pagination even if backend flags has_more
  const emptyTail: TrafficQueryResponse = {
    items: [],
    total: 0,
    has_more: true,
    next_cursor: "cur-stale",
    capture_state: "observed",
    sessions: [],
  };
  const mergedEmpty = mergeTrafficQueryPage(merged, emptyTail);
  assert.equal(mergedEmpty.items.length, 5);
  assert.equal(mergedEmpty.total, 5);
  assert.equal(mergedEmpty.has_more, false);
  assert.equal(mergedEmpty.next_cursor, null);
});

test("TrafficAuditExplorer paginates beyond 200 records via keyset cursor, retries failures, drops stale responses, and survives inter-page deletions & insertions without skipping rows", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }

  // Descending live list: seq 260 (newest) down to seq 1 (oldest)
  let liveRecords = Array.from({ length: 260 }, (_, idx) => makeRecord(260 - idx));
  const originalList = trafficAuditApi.list;
  const calls: Array<{ limit?: number; offset?: number; cursor?: string; sort_dir?: string }> = [];
  let failNextCursor: string | null = "desc:111"; // page 4 after loading 150 rows (260..111)
  let holdLoadMoreResolver: ((res: TrafficQueryResponse) => void) | null = null;
  let holdNextCursor: string | null = null;

  const emptyFacets = {
    target_ips: [],
    egress_ips: [],
    proxy_entries: [],
    target_hosts: [],
    agent_instance_ids: [],
    job_ids: [],
    attempt_ids: [],
    projects: [],
    canvases: [],
    jobs: [],
    attempts: [],
  };

  trafficAuditApi.list = async (_scope, _ids, params) => {
    const limit = params.limit ?? TRAFFIC_PAGE_SIZE;
    const sortDir = params.sort_dir === "asc" ? "asc" : "desc";
    const cursor = params.cursor;
    calls.push({ limit: params.limit, offset: params.offset, cursor, sort_dir: params.sort_dir });
    if (failNextCursor !== null && cursor === failNextCursor) {
      failNextCursor = null;
      throw new Error("temporary network hiccup");
    }
    const ordered = [...liveRecords].sort((a, b) => (sortDir === "asc" ? a.seq - b.seq : b.seq - a.seq));
    let remaining = ordered;
    if (cursor) {
      const [curDir, curSeqRaw] = cursor.split(":");
      assert.equal(curDir, sortDir, "cursor sort direction must match request sort_dir");
      const curSeq = Number(curSeqRaw);
      remaining = ordered.filter((r) => (sortDir === "asc" ? r.seq > curSeq : r.seq < curSeq));
    }
    const slice = remaining.slice(0, limit);
    const hasMore = remaining.length > slice.length;
    const nextCursor = hasMore && slice.length > 0 ? `${sortDir}:${slice[slice.length - 1]!.seq}` : null;
    const response: TrafficQueryResponse = {
      items: slice,
      total: ordered.length,
      has_more: hasMore,
      next_cursor: nextCursor,
      capture_state: "observed",
      sessions: [],
      facets: emptyFacets,
    };
    if (holdNextCursor !== null && cursor === holdNextCursor) {
      holdNextCursor = null;
      return new Promise((resolve) => {
        holdLoadMoreResolver = () => resolve(response);
      });
    }
    return response;
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const findLoadMoreBtn = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button.traffic-btn"))
      .find((b) => b.textContent?.includes("加载更多") || b.textContent?.includes("加载中"));

  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic"] }, createElement(TrafficAuditExplorer, { scope: "task", projectId: "proj-1", canvasId: "canvas-1" })));
    });

    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 50);
    assert.equal(calls[0]?.cursor, undefined);
    assert.equal(calls[0]?.offset, undefined);
    assert.equal(calls[0]?.limit, 50);
    assert.equal(container.querySelector('[data-live-pagination-note="true"]'), null, "no multi-page notice on page 1");

    // Load page 2 & 3 -> 150 rows (260..111)
    for (const expectedCount of [100, 150]) {
      await act(async () => {
        findLoadMoreBtn()!.click();
      });
      assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, expectedCount);
    }
    assert.ok(container.querySelector('[data-live-pagination-note="true"]'), "multi-page live-list disclosure renders after page 2");

    // Cursor desc:111 fails once -> keeps 150 rows, shows inline error, retry sends exact same cursor -> 200 rows
    await act(async () => {
      findLoadMoreBtn()!.click();
    });
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 150);
    assert.match(container.textContent ?? "", /加载更多流量失败：temporary network hiccup/);

    for (const expectedCount of [200, 250, 260]) {
      const btn = findLoadMoreBtn();
      assert.ok(btn, `load-more button stays available until ${expectedCount}`);
      await act(async () => {
        btn.click();
      });
      assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, expectedCount);
    }
    assert.equal(findLoadMoreBtn(), undefined, "load-more button disappears once all 260 rows are loaded");
    assert.ok(calls.every((c) => c.offset === undefined), "frontend pagination never falls back to offset");
    assert.deepEqual(
      calls.map((c) => c.cursor ?? null),
      [null, "desc:211", "desc:161", "desc:111", "desc:111", "desc:61", "desc:11"],
    );

    // Inter-page deletion & insertion test: reset to a fresh page 1 (260..211), then delete 3 rows from page 1
    // (259, 258, 257) AND insert a new row 261 at the top (total drops from 260 -> 258) before clicking Load More.
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "刷新");
    assert.ok(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 50);
    assert.equal(container.querySelector('[data-pagination-drift="true"]'), null);

    liveRecords = [
      makeRecord(261),
      ...liveRecords.filter((r) => r.seq !== 259 && r.seq !== 258 && r.seq !== 257),
    ];

    await act(async () => {
      findLoadMoreBtn()!.click();
    });
    const renderedPaths = Array.from(container.querySelectorAll("tbody tr.traffic-table-row")).map((row) => row.textContent ?? "");
    assert.equal(renderedPaths.length, 100);
    // Row #51 (seq 210) MUST NOT be skipped despite 3 earlier rows being deleted!
    assert.ok(renderedPaths.some((text) => text.includes("/v1/item/210")), "row right after cursor (seq 210) must not be skipped on inter-page deletion");
    assert.ok(renderedPaths.some((text) => text.includes("/v1/item/161")), "tail of page 2 (seq 161) is loaded");

    // Live-drift notice appears disclosing baseline 260 -> current 258 and offers one-click refresh
    const driftBanner = container.querySelector<HTMLElement>('[data-pagination-drift="true"]');
    assert.ok(driftBanner, "live total drift banner renders when total changes between pages");
    assert.match(driftBanner.textContent ?? "", /首屏 260 → 当前 258/);
    const driftRefreshBtn = Array.from(driftBanner.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("刷新重查"));
    assert.ok(driftRefreshBtn);
    await act(async () => {
      driftRefreshBtn.click();
    });
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 50);
    assert.equal(container.querySelector('[data-pagination-drift="true"]'), null, "drift banner clears after refresh");
    assert.match(container.querySelector("tbody tr.traffic-table-row")?.textContent ?? "", /\/v1\/item\/261/, "refresh brings in newly inserted top record");

    // Switch sort direction -> resets to page 1 (50 rows, cursor omitted); stale in-flight loadMore is ignored.
    const sortBtn = container.querySelector<HTMLButtonElement>("th button.traffic-sort-btn")!;
    await act(async () => {
      sortBtn.click();
    });
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 50);
    assert.equal(calls.at(-1)?.cursor, undefined);
    assert.equal(calls.at(-1)?.sort_dir, "asc");

    holdNextCursor = "asc:50";
    await act(async () => {
      findLoadMoreBtn()!.click();
    });
    assert.ok(holdLoadMoreResolver);
    await act(async () => {
      sortBtn.click();
    });
    await act(async () => {
      holdLoadMoreResolver!({} as TrafficQueryResponse);
    });
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 50);
    assert.equal(calls.at(-1)?.sort_dir, "desc");
    assert.equal(calls.at(-1)?.cursor, undefined);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.list = originalList;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("TrafficAuditExplorer splits list from async /facets and triggers cursor loadMore when IntersectionObserver intersects sentinel", async () => {
  assert.equal(
    buildTrafficFacetsEndpoint("global", {}, { project_ids: "p1", limit: 50, cursor: "cur", include_facets: false }),
    "/traffic-audit/facets?project_ids=p1",
  );
  assert.equal(
    buildTrafficDownloadEndpoint("ev-1", "response"),
    "/traffic-audit/ev-1/download?part=response",
  );
  assert.equal(formatBytesCompact(2 * 1024 * 1024 * 1024), "2.00 GiB");

  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic-audit" });
  const observerCallbacks: Array<IntersectionObserverCallback> = [];
  class FakeIntersectionObserver {
    constructor(cb: IntersectionObserverCallback) {
      observerCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  }
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    IntersectionObserver: FakeIntersectionObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }

  const origList = trafficAuditApi.list;
  const origFacets = trafficAuditApi.facets;
  const listCalls: Array<Record<string, unknown>> = [];
  let facetsCallCount = 0;

  trafficAuditApi.list = async (_scope, _ids, params) => {
    listCalls.push({ ...params });
    if (!params.cursor) {
      return {
        items: [makeRecord(1), makeRecord(2)],
        total: null,
        has_more: true,
        next_cursor: "cur-2",
        capture_state: "observed",
        sessions: [],
      };
    }
    return {
      items: [makeRecord(3)],
      total: null,
      has_more: false,
      next_cursor: null,
      capture_state: "observed",
      sessions: [],
    };
  };
  trafficAuditApi.facets = async () => {
    facetsCallCount += 1;
    return {
      total: 3,
      capture_state: "observed",
      sessions: [],
      facets: {
        target_ips: ["10.20.0.11"],
        egress_ips: ["172.20.0.5"],
        proxy_entries: [],
        target_hosts: ["svc-1.example.internal"],
        agent_instance_ids: ["auditor-1"],
        job_ids: ["job-11111111"],
        attempt_ids: ["att-111111"],
        projects: [{ id: "proj-1", name: "Async Facet Project", record_count: 3 }],
        canvases: [],
        jobs: [],
        attempts: [],
      },
    };
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/traffic-audit"] }, createElement(TrafficAuditExplorer, { scope: "global" })));
    });
    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0]?.include_facets, false);
    assert.equal(listCalls[0]?.include_total, false);
    assert.equal(facetsCallCount, 1);
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 2);
    assert.match(container.textContent ?? "", /加载更多（2 \/ 3）/);
    assert.ok(observerCallbacks.length >= 1, "sentinel registers IntersectionObserver");

    await act(async () => {
      observerCallbacks.at(-1)!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    assert.equal(listCalls.length, 2);
    assert.equal(listCalls[1]?.cursor, "cur-2");
    assert.equal(facetsCallCount, 1, "loadMore must not re-fetch /facets");
    assert.equal(container.querySelectorAll("tbody tr.traffic-table-row").length, 3);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.list = origList;
    trafficAuditApi.facets = origFacets;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("ProjectTrafficPage displays inherited vs project retention override without byte quota inputs and resets to global default", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/projects/proj-1/traffic" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }

  const origGetPolicy = trafficAuditApi.getPolicy;
  const origUpdatePolicy = trafficAuditApi.updatePolicy;
  const origList = trafficAuditApi.list;
  const origFacets = trafficAuditApi.facets;
  const origSettings = api.settings;

  const patches: Array<Record<string, unknown>> = [];
  let currentPolicy = {
    project_id: "proj-1",
    enabled: true,
    allow_tls_decryption: true,
    authorized_scope: { environment_label: "lab", targets: ["127.0.0.1"] },
    retention_days: 30,
    retention_days_override: null as number | null,
    global_retention_days: 30,
    retention_days_source: "global" as "global" | "project",
    updated_by: null,
    updated_at: null,
  };

  trafficAuditApi.getPolicy = async () => ({ ...currentPolicy });
  trafficAuditApi.updatePolicy = async (_pid, patch) => {
    patches.push({ ...patch });
    if ("retention_days" in patch) {
      if (patch.retention_days === null) {
        currentPolicy = { ...currentPolicy, retention_days: 30, retention_days_override: null, retention_days_source: "global" };
      } else if (typeof patch.retention_days === "number") {
        currentPolicy = { ...currentPolicy, retention_days: patch.retention_days, retention_days_override: patch.retention_days, retention_days_source: "project" };
      }
    }
    return { ...currentPolicy };
  };
  trafficAuditApi.list = async () => ({
    items: [],
    total: null,
    has_more: false,
    next_cursor: null,
    capture_state: "no_traffic_observed",
    sessions: [],
  });
  trafficAuditApi.facets = async () => ({
    total: 0,
    capture_state: "no_traffic_observed",
    sessions: [],
    facets: {
      target_ips: [], egress_ips: [], proxy_entries: [], target_hosts: [],
      agent_instance_ids: [], job_ids: [], attempt_ids: [],
    },
  });
  api.settings = async () => ({ effective_rules: { allowEgress: true } } as never);

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/proj-1/traffic"] },
          createElement(Routes, null, createElement(Route, { path: "/projects/:projectId/traffic", element: createElement(ProjectTrafficPage) })),
        ),
      );
    });
    assert.match(container.textContent ?? "", /保留 30 天（继承全局 · 不限大小）/);
    assert.doesNotMatch(container.textContent ?? "", /单 Attempt 上限/);

    const expandBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("保留策略与范围"));
    assert.ok(expandBtn);
    await act(async () => { expandBtn.click(); });
    assert.doesNotMatch(container.textContent ?? "", /单 Attempt 上限/);

    const numInput = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    assert.equal(numInput.value, "");
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(numInput, "90");
      numInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      numInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "保存策略")!;
    await act(async () => { saveBtn.click(); });
    assert.equal(patches.at(-1)?.retention_days, 90);
    assert.match(container.textContent ?? "", /保留 90 天（项目覆盖 · 不限大小）/);

    const resetBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("恢复继承全局"))!;
    assert.ok(resetBtn);
    await act(async () => { resetBtn.click(); });
    assert.equal(patches.at(-1)?.retention_days, null);
    assert.match(container.textContent ?? "", /保留 30 天（继承全局 · 不限大小）/);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.getPolicy = origGetPolicy;
    trafficAuditApi.updatePolicy = origUpdatePolicy;
    trafficAuditApi.list = origList;
    trafficAuditApi.facets = origFacets;
    api.settings = origSettings;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("TrafficEvidenceDetailPane shows truncated large-body preview banner and triggers streaming part download", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }

  const origDownload = trafficAuditApi.download;
  const downloads: Array<{ id: string; part: string }> = [];
  trafficAuditApi.download = async (id, part = "envelope") => {
    downloads.push({ id, part });
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const rec = makeRecord(1);
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(TrafficEvidenceDetailPane, {
            detail: rec,
            rawPayload: {
              id: rec.id,
              project_id: rec.project_id,
              canvas_id: rec.canvas_id,
              job_id: rec.job_id,
              attempt_id: rec.attempt_id,
              capture_status: "complete",
              visibility: "available",
              sha256: "a".repeat(64),
              payload: {
                request: { method: "GET", url: "https://svc-1.example.internal/large", headers: [], body_base64: null },
                response: {
                  status_code: 200,
                  headers: [["content-type", "application/octet-stream"]],
                  body_base64: Buffer.from("preview-bytes").toString("base64"),
                  body_blob: { sha256: "b".repeat(64), bytes: 80 * 1024 * 1024, truncated: true },
                  body_bytes: 80 * 1024 * 1024,
                  body_truncated: true,
                },
              },
            },
            rawLoading: false,
            rawError: null,
            onClose: () => {},
            onDeleted: () => {},
          }),
        ),
      );
    });
    assert.match(container.textContent ?? "", /正文超过在线预览上限/);
    assert.match(container.textContent ?? "", /80\.00 MiB/);
    const downloadBodyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("下载完整正文"));
    assert.ok(downloadBodyBtn);
    await act(async () => { downloadBodyBtn.click(); });
    assert.deepEqual(downloads, [{ id: rec.id, part: "response" }]);
  } finally {
    await act(async () => root.unmount());
    trafficAuditApi.download = origDownload;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("#2019 summarizeTrafficSessionAlerts collapses timestamped reaper/boot reconcile alerts into concise Chinese labels", () => {
  const sessions = [
    makeCaptureSession({
      id: "r1",
      status: "incomplete",
      alert_code: "reaper_terminated",
      alert_message: "closed by reaper after job/attempt termination (ended_at=attempt_finished_at; reconciled_at=2026-12-30T01:00:00.000Z)",
    }),
    makeCaptureSession({
      id: "r2",
      status: "incomplete",
      alert_code: "reaper_terminated",
      alert_message: "closed by reaper after job/attempt termination (ended_at=job_finished_at; reconciled_at=2026-12-30T02:00:00.000Z)",
    }),
    makeCaptureSession({
      id: "b1",
      status: "restarted",
      alert_code: "boot_reconcile_orphan",
      alert_message: "closed by boot reconcile after job/attempt termination (ended_at=reconcile_time; reconciled_at=2026-12-30T03:00:00.000Z)",
    }),
    makeCaptureSession({
      id: "s1",
      status: "incomplete",
      alert_code: "shipper_dropped",
      alert_message: null,
      records_dropped: 3,
    }),
  ];
  const summary = summarizeTrafficSessionAlerts(sessions);
  assert.equal(summary.sessionCount, 4);
  assert.equal(summary.totalDropped, 3);
  assert.deepEqual(summary.reasonGroups, [
    { reason: "任务终止后由清理器补结", count: 2, dropped: 0 },
    { reason: "采集传输丢弃记录", count: 1, dropped: 3 },
    { reason: "调度器重启后补结", count: 1, dropped: 0 },
  ]);
});

test("#2019 summarizeTrafficSessionAlerts merges numeric shipper fallback messages while preserving specific errors", async () => {
  const sessions = [
    makeCaptureSession({
      id: "sd1",
      status: "incomplete",
      alert_code: "shipper_dropped",
      alert_message: "sidecar shipper dropped 1 record(s)",
      records_dropped: 1,
    }),
    makeCaptureSession({
      id: "sd2",
      status: "incomplete",
      alert_code: "shipper_dropped",
      alert_message: "sidecar shipper dropped 3 record(s)",
      records_dropped: 3,
    }),
    ...[5, 12].map((count) => makeCaptureSession({
      id: `scheduler-${count}`,
      status: "incomplete",
      alert_code: "shipper_dropped",
      alert_message: `sidecar dropped ${count} traffic record(s)`,
      records_dropped: count,
    })),
    makeCaptureSession({
      id: "sd-http",
      status: "incomplete",
      alert_code: "shipper_dropped",
      alert_message: "http_502",
      records_dropped: 2,
    }),
    makeCaptureSession({
      id: "r3",
      status: "incomplete",
      alert_code: "reaper_terminated",
      alert_message: "closed by reaper after job/attempt termination (ended_at=attempt_finished_at; reconciled_at=2026-12-30T04:00:00.000Z)",
    }),
  ];
  const summary = summarizeTrafficSessionAlerts(sessions);
  assert.equal(summary.sessionCount, 6);
  assert.equal(summary.totalDropped, 23);
  assert.deepEqual(summary.reasonGroups, [
    { reason: "采集传输丢弃记录", count: 4, dropped: 21 },
    { reason: "http_502", count: 1, dropped: 2 },
    { reason: "任务终止后由清理器补结", count: 1, dropped: 0 },
  ]);

  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/traffic" });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ["window", "document", "navigator", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: dom.window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, "Node", { value: dom.window.Node, configurable: true });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(createElement(TrafficSessionAlertBanner, { sessions }));
    });
    const text = dom.window.document.body.textContent ?? "";
    assert.match(text, /采集传输丢弃记录/);
    assert.match(text, /http_502/);
    assert.match(text, /任务终止后由清理器补结/);
    assert.doesNotMatch(text, /sidecar (?:shipper )?dropped|ended_at=|reconciled_at=/);
    const chips = [...dom.window.document.querySelectorAll(".traffic-alert-chip")];
    const dropped = chips.filter((chip) => chip.textContent?.includes("采集传输丢弃记录"));
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]?.textContent, "采集传输丢弃记录×4");
    assert.match(dropped[0]?.getAttribute("title") ?? "", /丢弃 21 条/);
    const toggle = dom.window.document.querySelector<HTMLButtonElement>(".traffic-alert-toggle")!;
    await act(async () => { toggle.click(); });
    const details = dom.window.document.querySelector(".traffic-alert-list")?.textContent ?? "";
    assert.doesNotMatch(details, /sidecar (?:shipper )?dropped|ended_at=|reconciled_at=|closed by reaper/);
    assert.match(details, /结束时间来源：本次执行结束时间/);
    assert.match(details, /补结时间：2026-12-30T04:00:00.000Z/);
    assert.match(details, /http_502/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

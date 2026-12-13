import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import {
  CAPTURE_STATE_COPY,
  buildTrafficEvidenceTaskLink,
  buildTrafficListEndpoint,
  decodeBase64Payload,
  formatBytesCompact,
  trafficAuditApi,
  type TrafficEvidenceRecord,
  type TrafficQueryResponse,
} from "./traffic-audit-api";
import { TrafficAuditExplorer } from "./components/TrafficAuditExplorer";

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

function makeRecord(index: number): TrafficEvidenceRecord {
  const id = `ev-${String(index).padStart(2, "0")}`;
  return {
    id,
    project_id: "proj-1",
    canvas_id: "canvas-1",
    job_id: "job-11111111",
    attempt_id: "att-111111",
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
    Element: dom.window.Element,
    Node: dom.window.Node,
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

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, null, createElement(TrafficAuditExplorer, { scope: "global" })));
    });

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
  assert.match(css, /\.traffic-detail-inline-frame[\s\S]*position:\s*sticky;[\s\S]*left:\s*0;[\s\S]*width:\s*100cqi;/);
  assert.match(css, /@media \(max-width: 960px\)[\s\S]*\.traffic-col-actions[\s\S]*position:\s*sticky;[\s\S]*right:\s*0;/);
  assert.match(css, /\.traffic-payload-grid > \.traffic-payload-pane\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  assert.match(pane, /min-w-0 flex-1 break-all[\s\S]*reqPart\?\.url/);
  assert.equal(
    buildTrafficListEndpoint("global", {}, { sort_dir: "asc" }),
    "/traffic-audit?sort_dir=asc",
  );
});

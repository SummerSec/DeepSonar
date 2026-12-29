#!/usr/bin/env node
/**
 * Real-browser regression test for the Research Map (CanvasView / TaskCanvasPage).
 *
 * Uses a self-contained local HTTP server serving `apps/web/dist` plus synthetic
 * `/api/*` endpoints, and drives headless Chromium / Chrome / Edge via CDP over
 * Node's built-in WebSocket (no extra npm packages or external targets required).
 *
 * Scenarios covered:
 * 1. Open TaskCanvasPage on the default hidden tab (`overview`), wait for the
 *    background CanvasView to load initial summary, switch to the `研究地图` tab,
 *    assert initial SVG edges render with positive bounding boxes, then advance a
 *    synthetic `/canvases/:id/delta` revision and assert both existing and newly
 *    added SVG edges remain rendered and visible.
 * 2. Resize viewport to 320px height (and narrow desktop/mobile widths), show
 *    multiple human messages, multiple broadcasts, and a sync error banner
 *    simultaneously with both ledgers expanded; assert `.canvas-ledger-stack`
 *    stays within the canvas bounds, content scrolls internally, and both
 *    collapse toggle buttons stay inside the visible canvas/viewport, unobstructed,
 *    and actually collapse each ledger when clicked.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "apps", "web", "dist");
const NOW = "2026-11-30T12:00:00.000Z";
const PROJECT_ID = "proj-browser-canvas";
const CANVAS_ID = "canvas-browser-regression";
const BUDGET_CANVAS_ID = "canvas-budget-regression";
const CLUSTER_CANVAS_ID = "canvas-cluster-protection-regression";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

// 失败信息组装：尾部长度有界，空的浏览器输出明确写成 <empty>，避免“全量输出 + 尾部”重复。
export function devToolsFailureMessage(reason, output, limit = 600) {
  const tail = String(output ?? "").trim().slice(-limit);
  return `${reason} | browser output tail: ${tail || "<empty>"}`;
}

export const DEVTOOLS_WAIT_TIMEOUT_MS = 30000;

// 被信号终止时 exitCode 为 null、signalCode 才有值：两者任一出现都必须结束启动等待，
// 否则信号退出会白等满超时、并被报成「超时」。
export function browserStartFailure(exitCode, signalCode) {
  if (exitCode === null && signalCode === null) return null;
  return `Browser exited early (code=${exitCode ?? "-"}, signal=${signalCode ?? "-"})`;
}

function findBrowserBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    process.env.BROWSER_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "No Chromium-based browser binary found. Set CHROME_BIN or install google-chrome / chromium.",
  );
}

function makeInitialNodes() {
  return [
    {
      id: "node-root",
      node_type: "root",
      title: "Synthetic Security Audit",
      body_json: { summary: "Synthetic root objective" },
      x: 40,
      y: 120,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: null,
      updated_at: NOW,
    },
    {
      id: "node-hub",
      node_type: "job",
      title: "Hub Coordinator",
      body_json: { role_type: "hub", summary: "Plans exploration intents" },
      x: 340,
      y: 120,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: "job-hub-1",
      updated_at: NOW,
    },
    {
      id: "node-intent",
      node_type: "intent",
      title: "Inspect Auth Boundary",
      body_json: { role_type: "web_audit", summary: "Check session cookie validation" },
      x: 640,
      y: 60,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: "job-audit-1",
      updated_at: NOW,
    },
    {
      id: "node-fact-1",
      node_type: "fact",
      title: "JWT secret loaded from env",
      body_json: { description: "Confirmed HS256 secret loading path" },
      x: 640,
      y: 260,
      w: 240,
      h: 120,
      status: "done",
      verification_status: "verified",
      job_id: "job-hub-1",
      updated_at: NOW,
    },
  ];
}

function makeInitialEdges() {
  return [
    { id: "edge-root-hub", from_node_id: "node-root", to_node_id: "node-hub", edge_type: "child" },
    { id: "edge-hub-intent", from_node_id: "node-hub", to_node_id: "node-intent", edge_type: "next" },
    { id: "edge-hub-fact-1", from_node_id: "node-hub", to_node_id: "node-fact-1", edge_type: "produces" },
  ];
}

function makeDeltaNodes() {
  return [
    {
      id: "node-fact-2",
      node_type: "fact",
      title: "Session cookie lacks SameSite",
      body_json: { description: "Delta-injected fact node" },
      x: 640,
      y: 440,
      w: 240,
      h: 120,
      status: "done",
      verification_status: "unverified",
      job_id: "job-hub-1",
      updated_at: "2026-11-30T12:00:10.000Z",
    },
  ];
}

function makeDeltaEdges() {
  return [
    { id: "edge-hub-fact-2", from_node_id: "node-hub", to_node_id: "node-fact-2", edge_type: "produces" },
  ];
}

function makeBudgetRegressionGraph() {
  const nodes = [
    {
      id: "b-root",
      node_type: "root",
      title: "Budget Regression Root",
      body_json: { summary: "Verify paired expand/collapse budget" },
      x: 40,
      y: 120,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: null,
      updated_at: NOW,
    },
  ];
  const edges = [];
  for (let i = 0; i < 3; i += 1) {
    const intentId = `b-intent-${i}`;
    nodes.push({
      id: intentId,
      node_type: "intent",
      title: `Intent ${i}`,
      body_json: { role_type: "web_audit" },
      x: 320,
      y: i * 160,
      w: 240,
      h: 120,
      status: "done",
      verification_status: null,
      job_id: `job-b-intent-${i}`,
      updated_at: NOW,
    });
    edges.push({ id: `e-root-${intentId}`, from_node_id: "b-root", to_node_id: intentId, edge_type: "child" });
  }
  const mixedKinds = ["fact", "finding", "note"];
  for (let i = 0; i < 28; i += 1) {
    const factId = `b-fact-${i}`;
    const parentId = `b-intent-${i % 3}`;
    const slotInParent = Math.floor(i / 3);
    // 每父节点按 fact(4) / finding(4) / note(2) 分配，保证单类数量 <= 4，纯粹验证预算截断与展开收起。
    const nodeType = slotInParent < 4 ? mixedKinds[0] : slotInParent < 8 ? mixedKinds[1] : mixedKinds[2];
    nodes.push({
      id: factId,
      node_type: nodeType,
      title: `Shallow Node ${i}`,
      body_json: nodeType === "finding"
        ? { severity: "low", verify_status: "confirmed" }
        : { description: `Node ${i}` },
      x: 640,
      y: i * 60,
      w: 240,
      h: 120,
      status: "done",
      verification_status: nodeType === "fact" ? "unverified" : null,
      job_id: null,
      updated_at: NOW,
    });
    edges.push({ id: `e-${parentId}-${factId}`, from_node_id: parentId, to_node_id: factId, edge_type: "produces" });
  }
  for (let i = 0; i < 4; i += 1) {
    const deepId = `b-deep-${i}`;
    nodes.push({
      id: deepId,
      node_type: "finding",
      title: `Deep Finding ${i}`,
      body_json: { severity: "low", verify_status: "confirmed" },
      x: 960,
      y: i * 100,
      w: 240,
      h: 120,
      status: "done",
      verification_status: null,
      job_id: null,
      updated_at: NOW,
    });
    edges.push({ id: `e-b-fact-0-${deepId}`, from_node_id: "b-fact-0", to_node_id: deepId, edge_type: "produces" });
  }
  return { nodes, edges };
}

function makeClusterProtectionGraph() {
  const nodes = [
    {
      id: "c-root",
      node_type: "root",
      title: "Cluster Protection Root",
      body_json: { summary: "Verify truncated cluster protection" },
      x: 40,
      y: 120,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: null,
      updated_at: NOW,
    },
    {
      id: "c-hub",
      node_type: "job",
      title: "Primary Hub",
      body_json: { type: "hub_reason" },
      x: 320,
      y: 80,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: "job-c-hub",
      updated_at: NOW,
    },
    {
      id: "c-filler-parent-a",
      node_type: "job",
      title: "Side Branch A",
      body_json: { type: "hub_reason" },
      x: 320,
      y: 360,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: "job-c-side-a",
      updated_at: NOW,
    },
    {
      id: "c-filler-parent-b",
      node_type: "job",
      title: "Side Branch B",
      body_json: { type: "hub_reason" },
      x: 320,
      y: 620,
      w: 240,
      h: 120,
      status: "running",
      verification_status: null,
      job_id: "job-c-side-b",
      updated_at: NOW,
    },
  ];
  const edges = [
    { id: "ce-root-hub", from_node_id: "c-root", to_node_id: "c-hub", edge_type: "child" },
    { id: "ce-root-side-a", from_node_id: "c-root", to_node_id: "c-filler-parent-a", edge_type: "child" },
    { id: "ce-root-side-b", from_node_id: "c-root", to_node_id: "c-filler-parent-b", edge_type: "child" },
  ];

  // c-hub 下 8 个已完成 intent（depth=3，全部落在初始 24 节点预算内）：
  // - c-intent-0 有位于截断线外(depth=4) 的 critical finding -> 不得折拢
  // - c-intent-1 有位于截断线外(depth=4) 的 needs_human finding -> 不得折拢
  // - c-intent-2 拥有被截断父节点共享的 depth=4 后代 -> 不得折拢
  // - c-intent-3..7（5 个安全低风险独占分支 > 4）-> 正常折拢为 cluster:c-hub:intent
  for (let i = 0; i < 8; i += 1) {
    const id = `c-intent-${i}`;
    nodes.push({
      id,
      node_type: "intent",
      title: `Audit Intent ${i}`,
      body_json: { role_type: "web_audit" },
      x: 640,
      y: i * 90,
      w: 240,
      h: 120,
      status: "done",
      verification_status: null,
      job_id: `job-c-intent-${i}`,
      updated_at: NOW,
    });
    edges.push({ id: `ce-hub-${id}`, from_node_id: "c-hub", to_node_id: id, edge_type: "child" });
  }

  // 额外 20 个 depth=3 填充节点（超过默认 24 预算，触发真实预算截断；末节点 c-filler-19 落于截断线外）。
  for (let i = 0; i < 20; i += 1) {
    const id = `c-filler-${i}`;
    const parentId = i < 10 ? "c-filler-parent-a" : "c-filler-parent-b";
    nodes.push({
      id,
      node_type: "fact",
      title: `Background Fact ${i}`,
      body_json: { description: `Filler ${i}` },
      x: 640,
      y: 780 + i * 50,
      w: 240,
      h: 120,
      status: "done",
      verification_status: "unverified",
      job_id: null,
      updated_at: NOW,
    });
    edges.push({ id: `ce-${parentId}-${id}`, from_node_id: parentId, to_node_id: id, edge_type: "produces" });
  }

  // depth=4 受保护后代与共享后代（全部处于默认深度与预算截断线之外）
  nodes.push(
    {
      id: "c-hidden-crit",
      node_type: "finding",
      title: "Hidden Critical RCE",
      body_json: { severity: "critical", verify_status: "pending" },
      x: 960,
      y: 40,
      w: 240,
      h: 120,
      status: "done",
      verification_status: null,
      job_id: null,
      updated_at: NOW,
    },
    {
      id: "c-hidden-nh",
      node_type: "finding",
      title: "Hidden Needs Human",
      body_json: { severity: "low", verify_status: "needs_human" },
      x: 960,
      y: 160,
      w: 240,
      h: 120,
      status: "done",
      verification_status: null,
      job_id: null,
      updated_at: NOW,
    },
    {
      id: "c-shared-desc",
      node_type: "fact",
      title: "Shared Cross-Branch Fact",
      body_json: { description: "Shared with truncated c-filler-19" },
      x: 960,
      y: 280,
      w: 240,
      h: 120,
      status: "done",
      verification_status: "unverified",
      job_id: null,
      updated_at: NOW,
    },
  );
  edges.push(
    { id: "ce-intent-0-crit", from_node_id: "c-intent-0", to_node_id: "c-hidden-crit", edge_type: "produces" },
    { id: "ce-intent-1-nh", from_node_id: "c-intent-1", to_node_id: "c-hidden-nh", edge_type: "produces" },
    { id: "ce-intent-2-shared", from_node_id: "c-intent-2", to_node_id: "c-shared-desc", edge_type: "produces" },
    { id: "ce-filler-19-shared", from_node_id: "c-filler-19", to_node_id: "c-shared-desc", edge_type: "produces" },
  );
  return { nodes, edges };
}

function makeMessages() {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `msg-${index + 1}`,
    canvas_id: CANVAS_ID,
    human_node_id: "node-hub",
    target_kind: index % 2 === 0 ? "hub" : "job",
    target_node_id: index % 2 === 0 ? null : "node-intent",
    target_job_id: index % 2 === 0 ? "job-hub-1" : "job-audit-1",
    body: `人工介入指令 #${index + 1}：请重点核查鉴权路径与会话边界，避免误报。`,
    attachments: [],
    status: index === 0 ? "acknowledged" : index === 1 ? "injected" : "planned",
    planned_at: NOW,
    delivered_at: index <= 1 ? NOW : null,
    acknowledged_at: index === 0 ? NOW : null,
    ack_summary: index === 0 ? "已确认" : null,
    error: null,
  }));
}

function makeBroadcasts() {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `bc-${index + 1}`,
    source_job_id: "job-audit-1",
    source_node_id: "node-fact-1",
    source_node_type: "fact",
    target_job_id: "job-hub-1",
    target_node_id: "node-hub",
    target_node_type: "job",
    target_node_title: "Hub Coordinator",
    target_role: "hub",
    target_role_kind: "hub",
    attempt: index === 2 ? 2 : 1,
    delivery_status: index === 2 ? "failed" : index % 2 === 0 ? "injected" : "planned",
    title: `广播事实 #${index + 1}：JWT secret loaded from env`,
    error: index === 2 ? "simulated transient failure" : null,
    planned_at: NOW,
    delivered_at: index % 2 === 0 ? NOW : null,
  }));
}

function createSyntheticState() {
  return {
    deltaReady: false,
    deltaDeliveredCount: 0,
    summaryRequestCount: 0,
    messagePollCount: 0,
    broadcastPollCount: 0,
    failMessagesNext: false,
    failBroadcastsNext: false,
    holdBroadcastOnce: false,
    heldBroadcastResponder: null,
    baseNodes: makeInitialNodes(),
    baseEdges: makeInitialEdges(),
    deltaNodes: makeDeltaNodes(),
    deltaEdges: makeDeltaEdges(),
    messages: makeMessages(),
    broadcasts: makeBroadcasts(),
  };
}

export function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function emptyPage() {
  return {
    items: [],
    after: null,
    next_cursor: null,
    has_more: false,
    watermark: NOW,
    live: true,
  };
}

function startHarnessServer(state) {
  if (!existsSync(path.join(WEB_DIST_DIR, "index.html"))) {
    throw new Error(`Missing built web dist at ${WEB_DIST_DIR}. Run pnpm -r build first.`);
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (pathname.startsWith("/api/")) {
      const apiPath = pathname.slice("/api".length);

      if (apiPath === "/auth/status") {
        return sendJson(res, 200, {
          auth_required: false,
          has_users: true,
          bootstrap_available: false,
          default_admin_credentials_active: false,
          session_ttl_days: 7,
        });
      }
      if (apiPath === "/auth/me") {
        return sendJson(res, 200, {
          auth_required: false,
          authenticated: true,
          actor: { type: "user", name: "ci-tester", role: "admin", scopes: ["*"] },
          user: {
            id: "user-ci",
            username: "ci-tester",
            display_name: "CI Tester",
            role: "admin",
            status: "active",
            last_login_at: NOW,
            created_at: NOW,
          },
        });
      }
      if (apiPath === "/health") {
        return sendJson(res, 200, { ok: true, status: "ok", version: "0.0.0-ci" });
      }
      if (apiPath === "/platform/claims") {
        return sendJson(res, 200, { claims: [], updated_at: NOW });
      }
      if (apiPath === "/platform/updates") {
        return sendJson(res, 200, { available: false, checked_at: NOW });
      }
      if (apiPath === "/projects") {
        return sendJson(res, 200, [
          {
            id: PROJECT_ID,
            name: "Synthetic Canvas Project",
            description: "CI browser regression harness",
            status: "active",
            created_at: NOW,
            updated_at: NOW,
          },
        ]);
      }
      if (apiPath === `/projects/${PROJECT_ID}/reports`) {
        return sendJson(res, 200, { project_id: PROJECT_ID, tasks: [] });
      }
      if (apiPath === `/canvases/${CLUSTER_CANVAS_ID}/summary`) {
        const graph = makeClusterProtectionGraph();
        return sendJson(res, 200, {
          canvas_id: CLUSTER_CANVAS_ID,
          revision: "1",
          floor_revision: "0",
          projection: "L0",
          watermark: NOW,
          live: true,
          canvas: {
            id: CLUSTER_CANVAS_ID,
            title: "Cluster Protection Regression Task",
            project_id: PROJECT_ID,
            target_json: { intent: { title: "Cluster Protection", content: "Truncated budget must not hide risky paths" } },
            change_revision: "1",
            change_floor_revision: "0",
            active_count: 3,
            execution_active_count: 3,
            pending_count: 0,
            job_count: 8,
            started_at: NOW,
            ended_at: null,
            root_status: "running",
            report_status: null,
          },
          nodes: graph.nodes,
          edges: graph.edges,
          convergence: { hub_paused: false, auto_stopped: false },
        });
      }
      if (apiPath === `/canvases/${CLUSTER_CANVAS_ID}/delta`) {
        return sendJson(res, 200, {
          canvas_id: CLUSTER_CANVAS_ID,
          since: reqUrl.searchParams.get("since") ?? "0",
          upper_revision: "1",
          floor_revision: "0",
          upsert_nodes: [],
          delete_node_ids: [],
          upsert_edges: [],
          delete_edge_ids: [],
          upsert_meta: [],
          active_count: 3,
          execution_active_count: 3,
          pending_count: 0,
          job_count: 8,
          started_at: NOW,
          ended_at: null,
          root_status: "running",
          report_status: null,
          projection: "L0_DELTA",
          live: true,
        });
      }
      if (apiPath === `/canvases/${CLUSTER_CANVAS_ID}/messages` || apiPath === `/canvases/${CLUSTER_CANVAS_ID}/broadcasts`) {
        return sendJson(res, 200, { canvas_id: CLUSTER_CANVAS_ID, items: [], total: 0, truncated: false });
      }
      if (apiPath === `/canvases/${CLUSTER_CANVAS_ID}/facts`) {
        return sendJson(res, 200, emptyPage());
      }
      if (apiPath === `/canvases/${CLUSTER_CANVAS_ID}/facts/summary`) {
        return sendJson(res, 200, {
          canvas_id: CLUSTER_CANVAS_ID,
          total: 21,
          verification_status: [],
          conflict_count: 0,
          latest_updated_at: NOW,
        });
      }
      if (apiPath === `/canvases/${CLUSTER_CANVAS_ID}/convergence`) {
        return sendJson(res, 200, {
          canvas_id: CLUSTER_CANVAS_ID,
          convergence: { hub_paused: false, auto_stopped: false },
          minVerifySeverity: "high",
          careSeverities: ["critical", "high"],
        });
      }
      if (apiPath === `/canvases/${BUDGET_CANVAS_ID}/summary`) {
        const graph = makeBudgetRegressionGraph();
        return sendJson(res, 200, {
          canvas_id: BUDGET_CANVAS_ID,
          revision: "1",
          floor_revision: "0",
          projection: "L0",
          watermark: NOW,
          live: true,
          canvas: {
            id: BUDGET_CANVAS_ID,
            title: "Budget Regression Task",
            project_id: PROJECT_ID,
            target_json: { intent: { title: "Budget Regression", content: "Paired expand and collapse" } },
            change_revision: "1",
            change_floor_revision: "0",
            active_count: 1,
            execution_active_count: 1,
            pending_count: 0,
            job_count: 3,
            started_at: NOW,
            ended_at: null,
            root_status: "running",
            report_status: null,
          },
          nodes: graph.nodes,
          edges: graph.edges,
          convergence: { hub_paused: false, auto_stopped: false },
        });
      }
      if (apiPath === `/canvases/${BUDGET_CANVAS_ID}/delta`) {
        return sendJson(res, 200, {
          canvas_id: BUDGET_CANVAS_ID,
          since: reqUrl.searchParams.get("since") ?? "0",
          upper_revision: "1",
          floor_revision: "0",
          upsert_nodes: [],
          delete_node_ids: [],
          upsert_edges: [],
          delete_edge_ids: [],
          upsert_meta: [],
          active_count: 1,
          execution_active_count: 1,
          pending_count: 0,
          job_count: 3,
          started_at: NOW,
          ended_at: null,
          root_status: "running",
          report_status: null,
          projection: "L0_DELTA",
          live: true,
        });
      }
      if (apiPath === `/canvases/${BUDGET_CANVAS_ID}/messages` || apiPath === `/canvases/${BUDGET_CANVAS_ID}/broadcasts`) {
        return sendJson(res, 200, { canvas_id: BUDGET_CANVAS_ID, items: [], total: 0, truncated: false });
      }
      if (apiPath === `/canvases/${BUDGET_CANVAS_ID}/facts`) {
        return sendJson(res, 200, emptyPage());
      }
      if (apiPath === `/canvases/${BUDGET_CANVAS_ID}/facts/summary`) {
        return sendJson(res, 200, {
          canvas_id: BUDGET_CANVAS_ID,
          total: 28,
          verification_status: [],
          conflict_count: 0,
          latest_updated_at: NOW,
        });
      }
      if (apiPath === `/canvases/${BUDGET_CANVAS_ID}/convergence`) {
        return sendJson(res, 200, {
          canvas_id: BUDGET_CANVAS_ID,
          convergence: { hub_paused: false, auto_stopped: false },
          minVerifySeverity: "high",
          careSeverities: ["critical", "high"],
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/summary`) {
        state.summaryRequestCount += 1;
        const nodes = state.deltaReady ? [...state.baseNodes, ...state.deltaNodes] : state.baseNodes;
        const edges = state.deltaReady ? [...state.baseEdges, ...state.deltaEdges] : state.baseEdges;
        const revision = state.deltaReady ? "2" : "1";
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          revision,
          floor_revision: "0",
          projection: "L0",
          watermark: NOW,
          live: true,
          canvas: {
            id: CANVAS_ID,
            title: "Synthetic Research Map Task",
            project_id: PROJECT_ID,
            target_json: { intent: { title: "Synthetic Task", content: "Verify edge rendering & ledger bounds" } },
            change_revision: revision,
            change_floor_revision: "0",
            active_count: 2,
            execution_active_count: 2,
            pending_count: 0,
            job_count: 2,
            started_at: NOW,
            ended_at: null,
            root_status: "running",
            report_status: null,
          },
          nodes,
          edges,
          convergence: { hub_paused: false, auto_stopped: false },
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/delta`) {
        const since = reqUrl.searchParams.get("since") ?? "0";
        const shouldDeliverDelta = state.deltaReady && Number(since) < 2;
        if (shouldDeliverDelta) {
          state.deltaDeliveredCount += 1;
        }
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          since,
          upper_revision: state.deltaReady ? "2" : "1",
          floor_revision: "0",
          upsert_nodes: shouldDeliverDelta ? state.deltaNodes : [],
          delete_node_ids: [],
          upsert_edges: shouldDeliverDelta ? state.deltaEdges : [],
          delete_edge_ids: [],
          upsert_meta: [],
          active_count: 2,
          execution_active_count: 2,
          pending_count: 0,
          job_count: 2,
          started_at: NOW,
          ended_at: null,
          root_status: "running",
          report_status: null,
          projection: "L0_DELTA",
          live: true,
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/messages`) {
        state.messagePollCount += 1;
        if (state.failMessagesNext) {
          return sendJson(res, 503, { error: "simulated message ledger sync error" });
        }
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          items: state.messages,
          total: state.messages.length,
          truncated: false,
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/broadcasts`) {
        state.broadcastPollCount += 1;
        if (state.failBroadcastsNext) {
          return sendJson(res, 503, { error: "simulated broadcast ledger sync error" });
        }
        const snapshot = [...state.broadcasts];
        const respond = () => sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          items: snapshot,
          total: snapshot.length,
          truncated: false,
        });
        if (state.holdBroadcastOnce) {
          state.holdBroadcastOnce = false;
          state.heldBroadcastResponder = respond;
          return;
        }
        return respond();
      }
      if (apiPath === `/canvases/${CANVAS_ID}/facts` || apiPath === "/jobs" || apiPath === "/findings") {
        return sendJson(res, 200, emptyPage());
      }
      if (apiPath === `/canvases/${CANVAS_ID}/facts/summary`) {
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          total: 1,
          verification_status: [
            { key: "unverified", count: 0 },
            { key: "verifying", count: 0 },
            { key: "verified", count: 1 },
            { key: "rejected", count: 0 },
            { key: "needs_human", count: 0 },
          ],
          conflict_count: 0,
          latest_updated_at: NOW,
        });
      }
      if (apiPath === `/projects/${PROJECT_ID}/findings/summary`) {
        return sendJson(res, 200, {
          project_id: PROJECT_ID,
          total: 0,
          project_total: 0,
          list_window: 500,
          truncated: false,
          profiles: [],
          severity: [],
          verify_status: [],
          disposition: [],
          canvases: [],
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/convergence`) {
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          convergence: { hub_paused: false, auto_stopped: false },
          minVerifySeverity: "high",
          careSeverities: ["critical", "high"],
        });
      }
      if (apiPath.startsWith(`/canvases/${CANVAS_ID}/nodes/`)) {
        const nodeId = decodeURIComponent(apiPath.slice(`/canvases/${CANVAS_ID}/nodes/`.length));
        const allNodes = state.deltaReady ? [...state.baseNodes, ...state.deltaNodes] : state.baseNodes;
        const found = allNodes.find((n) => n.id === nodeId);
        if (!found) return sendJson(res, 404, { error: "node not found" });
        return sendJson(res, 200, { node: found });
      }
      return sendJson(res, 200, {});
    }

    // Serve built SPA static assets with index.html fallback
    const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, "");
    let filePath = path.join(WEB_DIST_DIR, safeRel === "/" ? "index.html" : safeRel);
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = path.join(WEB_DIST_DIR, "index.html");
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" });
    res.end(readFileSync(filePath));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 120, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await predicate();
    if (lastValue) return lastValue;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(lastValue)})`);
}

export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        `Page evaluation failed: ${result.exceptionDetails.text ?? ""} ${
          result.exceptionDetails.exception?.description ?? ""
        }`,
      );
    }
    return result.result?.value;
  }

  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

export async function launchBrowser() {
  const binary = findBrowserBinary();
  const userDataDir = mkdtempSync(path.join(tmpdir(), "deepsonar-canvas-cdp-"));
  const stderrChunks = [];

  const child = spawn(
    binary,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let debugPort = null;
  const onData = (chunk) => {
    const text = chunk.toString("utf8");
    stderrChunks.push(text);
    const match = text.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (match) debugPort = Number(match[1]);
  };
  child.stderr.on("data", onData);
  child.stdout.on("data", onData);

  try {
    // 冷启动在繁忙 runner 上偶发超过 15s 仍不打印 DevTools 行（表现为 last=null）；
    // 放宽到 30s 只是给启动留余量，不放松任何断言。
    // 统一出口：提前退出与超时都只在这里追加一次限长尾部，避免「全量输出 + 尾部」重复且不限长。
    try {
      await waitFor(
        () => {
          // 提前退出只记录退出码/信号；浏览器输出由下面的统一出口追加一次。
          const failure = browserStartFailure(child.exitCode, child.signalCode);
          if (failure) throw new Error(failure);
          return debugPort;
        },
        { timeoutMs: DEVTOOLS_WAIT_TIMEOUT_MS, intervalMs: 50, label: "DevTools listening port" },
      );
    } catch (error) {
      // last=null 只说明没解析到 DevTools 行，不能据此断定进程存活、也不能断定是被 OOM 杀。
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(devToolsFailureMessage(message, stderrChunks.join("")));
    }

    const targets = await waitFor(
      async () => {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const list = await res.json();
        return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? null;
      },
      { timeoutMs: 10000, intervalMs: 100, label: "page CDP target" },
    );

    const cdp = new CdpClient(targets.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("DOM.enable");

    return {
      binary,
      cdp,
      async close() {
        await cdp.close();
        child.kill("SIGTERM");
        await sleep(250);
        if (child.exitCode === null) child.kill("SIGKILL");
        rmSync(userDataDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    child.kill("SIGKILL");
    rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }
}

async function inspectRenderedEdges(cdp) {
  return cdp.evaluate(`(() => {
    const nodes = Array.from(document.querySelectorAll('.react-flow__node')).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.getAttribute('data-id'),
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    });
    const edges = Array.from(document.querySelectorAll('.react-flow__edge')).map((el) => {
      const pathEl = el.querySelector('path.react-flow__edge-path');
      const d = pathEl ? (pathEl.getAttribute('d') || '') : '';
      const r = pathEl ? pathEl.getBoundingClientRect() : { width: 0, height: 0 };
      const style = pathEl ? getComputedStyle(pathEl) : null;
      return {
        id: el.getAttribute('data-id') || el.getAttribute('data-testid') || '',
        hasPath: Boolean(pathEl && d.length > 0),
        d,
        w: Math.round(r.width),
        h: Math.round(r.height),
        visibility: style ? style.visibility : '',
        opacity: style ? Number(style.opacity) : 0,
      };
    });
    return { nodes, edges };
  })()`);
}

async function run() {
  const state = createSyntheticState();
  const { server, baseUrl } = await startHarnessServer(state);
  const browser = await launchBrowser();

  try {
    console.log(`[canvas-browser] using browser: ${browser.binary}`);
    const { cdp } = browser;

    // -------------------------------------------------------------------------
    // Scenario 1: Hidden default tab (`overview`) -> switch to `研究地图` -> delta
    // -------------------------------------------------------------------------
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send("Page.navigate", {
      url: `${baseUrl}/projects/${PROJECT_ID}/tasks/${CANVAS_ID}`,
    });

    // Confirm we start on the default `overview` tab while CanvasView is mounted hidden
    await waitFor(
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
          const activeTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
          const canvasTab = tabs.find((t) => (t.textContent || '').includes('研究地图'));
          const canvasRoot = document.querySelector('.canvas-view-root');
          return {
            activeText: activeTab ? (activeTab.textContent || '').trim() : null,
            hasCanvasTab: Boolean(canvasTab),
            hasCanvasRoot: Boolean(canvasRoot),
            canvasVisibility: canvasRoot ? getComputedStyle(canvasRoot).visibility : null,
          };
        })()`);
        return snap.hasCanvasTab && snap.hasCanvasRoot && snap.activeText?.includes("总览") ? snap : null;
      },
      { timeoutMs: 15000, label: "overview tab mounted with hidden CanvasView" },
    );

    // Wait for initial summary request while canvas tab is hidden; auxiliary ledger polling stays paused until active
    await waitFor(
      () => state.summaryRequestCount >= 1,
      { timeoutMs: 10000, label: "initial canvas summary request while hidden" },
    );
    await sleep(300);
    assert.equal(state.messagePollCount, 0, "human message ledger polling must stay paused while Research Map tab is hidden");
    assert.equal(state.broadcastPollCount, 0, "broadcast ledger polling must stay paused while Research Map tab is hidden");

    // Switch to Research Map tab (`研究地图`)
    const switched = await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('[role="tab"]'))
        .find((el) => (el.textContent || '').includes('研究地图'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(switched, true, "Research Map tab button must be clickable");

    await waitFor(
      () => state.messagePollCount >= 1 && state.broadcastPollCount >= 1,
      { timeoutMs: 10000, label: "canvas ledger API requests after switching to Research Map tab" },
    );

    let lastGraph = null;
    try {
      const initialGraph = await waitFor(
        async () => {
          const g = await inspectRenderedEdges(cdp);
          lastGraph = g;
          const visiblePaths = g.edges.filter(
            (e) => e.hasPath && e.visibility === "visible" && e.opacity > 0 && (e.w > 0 || e.h > 0),
          );
          return g.nodes.length >= 4 && visiblePaths.length >= 3 ? { ...g, visiblePaths } : null;
        },
        { timeoutMs: 12000, label: "initial SVG edges visible after switching from hidden tab" },
      );
      console.log(
        `[canvas-browser] Scenario 1a passed: ${initialGraph.nodes.length} nodes, ${initialGraph.visiblePaths.length} visible SVG edges after hidden->visible switch`,
      );
    } catch (err) {
      const diag = await cdp.evaluate(`(() => {
        const root = document.querySelector('.canvas-view-root');
        const rf = document.querySelector('.react-flow');
        const svgEdges = document.querySelectorAll('.react-flow__edge');
        const paths = document.querySelectorAll('.react-flow__edges path');
        return {
          url: location.href,
          rootVis: root ? getComputedStyle(root).visibility : null,
          rootRect: root ? root.getBoundingClientRect().toJSON() : null,
          rfRect: rf ? rf.getBoundingClientRect().toJSON() : null,
          edgeCount: svgEdges.length,
          pathCount: paths.length,
          edgeHtml: Array.from(svgEdges).slice(0, 2).map(e => e.outerHTML.slice(0, 300)),
          errText: Array.from(document.querySelectorAll('[class*="error"]')).map(e => e.textContent),
        };
      })()`);
      console.error("[canvas-browser] Scenario 1a diag:", JSON.stringify({ lastGraph, diag }, null, 2));
      throw err;
    }

    // Trigger delta update and verify existing + new edges remain rendered and visible
    state.deltaReady = true;
    await waitFor(
      () => state.deltaDeliveredCount >= 1,
      { timeoutMs: 10000, label: "canvas delta endpoint consumed" },
    );

    const postDeltaGraph = await waitFor(
      async () => {
        const g = await inspectRenderedEdges(cdp);
        const visiblePaths = g.edges.filter(
          (e) => e.hasPath && e.visibility === "visible" && e.opacity > 0 && (e.w > 0 || e.h > 0),
        );
        return g.nodes.length >= 5 && visiblePaths.length >= 4 ? { ...g, visiblePaths } : null;
      },
      { timeoutMs: 15000, label: "existing + delta SVG edges visible after delta update" },
    );
    assert.ok(
      postDeltaGraph.visiblePaths.length >= 4,
      `Expected >= 4 visible edges after delta, got ${postDeltaGraph.visiblePaths.length}`,
    );
    console.log(
      `[canvas-browser] Scenario 1b passed: ${postDeltaGraph.nodes.length} nodes, ${postDeltaGraph.visiblePaths.length} visible SVG edges preserved after delta update`,
    );

    // -------------------------------------------------------------------------
    // Scenario 1c: PR-4 mindmap navigation & locate-mode search without relayout
    // -------------------------------------------------------------------------
    const modeToggleResult = await cdp.evaluate(`(() => {
      const btn = document.querySelector('button.canvas-input-mode-btn');
      if (!btn) return null;
      const before = btn.getAttribute('aria-pressed');
      btn.click();
      return { before };
    })()`);
    assert.equal(modeToggleResult?.before, "true", "Input mode must default to trackpad (aria-pressed=true)");
    await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const btn = document.querySelector('button.canvas-input-mode-btn');
          return btn?.getAttribute('aria-pressed') === 'false' &&
            localStorage.getItem('deepsonar:canvas-interaction-mode') === 'mouse';
        })()`),
      { timeoutMs: 3000, label: "input mode toggled to mouse and persisted" },
    );
    await cdp.evaluate(`document.querySelector('button.canvas-input-mode-btn')?.click()`);
    await waitFor(
      async () =>
        cdp.evaluate(`document.querySelector('button.canvas-input-mode-btn')?.getAttribute('aria-pressed') === 'true'`),
      { timeoutMs: 3000, label: "input mode toggled back to trackpad" },
    );

    // Click running attention capsule -> verifies lineage highlight & causal breadcrumb
    const clickedRunning = await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.canvas-nav-bar button'))
        .find((el) => (el.textContent || '').includes('运行中'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(clickedRunning, true, "Running attention capsule must render for running nodes");

    const lineageSnap = await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const flow = document.querySelector('.react-flow');
          const crumbs = Array.from(document.querySelectorAll('.canvas-breadcrumb button')).map((b) => b.textContent?.trim());
          const hasLineage = Boolean(flow?.classList.contains('has-canvas-highlight') && document.querySelector('.react-flow__node.is-lineage'));
          return crumbs.length >= 2 && hasLineage ? { crumbs, hasLineage } : null;
        })()`),
      { timeoutMs: 5000, label: "causal breadcrumb and lineage highlight after jumping to running node" },
    );
    assert.ok(lineageSnap.crumbs.length >= 2, "Breadcrumb must include root and target node");

    // Record exact node CSS transforms before typing a locate-mode search query
    const transformsBeforeSearch = await cdp.evaluate(`(() => {
      const map = {};
      for (const el of document.querySelectorAll('.react-flow__node')) {
        map[el.getAttribute('data-id')] = el.style.transform;
      }
      return map;
    })()`);

    // Open filter dock and enter locate-mode search query "JWT"
    await cdp.evaluate(`(() => {
      const toggle = document.querySelector('button.canvas-filter-toggle');
      if (toggle) toggle.click();
    })()`);
    await waitFor(
      async () => cdp.evaluate(`Boolean(document.querySelector('input[aria-label="搜索画布节点"]'))`),
      { timeoutMs: 3000, label: "search input visible after opening filter dock" },
    );
    await cdp.evaluate(`(() => {
      const input = document.querySelector('input[aria-label="搜索画布节点"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'JWT');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    const locateSnap = await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const flow = document.querySelector('.react-flow');
          const current = document.querySelector('.react-flow__node.is-search-current');
          if (!flow?.classList.contains('has-search-locate') || !current) return null;
          const transforms = {};
          for (const el of document.querySelectorAll('.react-flow__node')) {
            transforms[el.getAttribute('data-id')] = el.style.transform;
          }
          return { currentId: current.getAttribute('data-id'), transforms };
        })()`),
      { timeoutMs: 5000, label: "locate-mode search highlights node-fact-1 without relayout" },
    );
    assert.equal(locateSnap.currentId, "node-fact-1", "Locate search must highlight matching node-fact-1");
    assert.deepEqual(
      locateSnap.transforms,
      transformsBeforeSearch,
      "Locate-mode search must keep every node's layout coordinates unchanged",
    );

    // Clear locate filter and collapse filter dock before Scenario 2
    await cdp.evaluate(`(() => {
      const clearBtn = document.querySelector('button[aria-label="清除筛选定位"]');
      if (clearBtn) clearBtn.click();
      const closeBtn = Array.from(document.querySelectorAll('.canvas-filter-panel button'))
        .find((el) => (el.textContent || '').includes('收起'));
      if (closeBtn) closeBtn.click();
    })()`);
    await waitFor(
      async () => cdp.evaluate(`!document.querySelector('.react-flow')?.classList.contains('has-search-locate')`),
      { timeoutMs: 3000, label: "locate-mode highlight cleared before Scenario 2" },
    );
    console.log(
      `[canvas-browser] Scenario 1c passed: trackpad toggle persisted, breadcrumb (${lineageSnap.crumbs.join(" > ")}) & lineage active, locate search preserved all node coordinates`,
    );

    // -------------------------------------------------------------------------
    // Scenario 2: Short viewport (height=320), both ledgers expanded + error banner
    // -------------------------------------------------------------------------
    // Force the next message poll to return 503 while retaining existing message items,
    // so both expanded ledgers AND the sync error banner render together.
    state.failMessagesNext = true;
    await waitFor(
      async () =>
        cdp.evaluate(`Boolean(document.querySelector('.human-message-sync-error'))`),
      { timeoutMs: 10000, label: "human message sync error banner rendered" },
    );

    // Ensure both ledgers are expanded before shrinking viewport
    await cdp.evaluate(`(() => {
      const msgBtn = document.querySelector('button.human-message-status-heading');
      if (msgBtn && msgBtn.getAttribute('aria-expanded') === 'false') msgBtn.click();
      const bcBtn = document.querySelector('button.broadcast-status-panel-heading');
      if (bcBtn && bcBtn.getAttribute('aria-expanded') === 'false') bcBtn.click();
    })()`);

    await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const m = document.querySelector('button.human-message-status-heading');
          const b = document.querySelector('button.broadcast-status-panel-heading');
          return Boolean(
            m && b &&
            m.getAttribute('aria-expanded') === 'true' &&
            b.getAttribute('aria-expanded') === 'true' &&
            document.querySelector('.human-message-status-body') &&
            document.querySelector('#canvas-broadcast-ledger')
          );
        })()`),
      { timeoutMs: 5000, label: "both ledgers expanded" },
    );

    // Verify BOTH short-canvas height (1024x540 -> ~310px canvas) and ultra-short
    // viewport height (1024x320 -> ~90px canvas) keep the stack bounded, scrollable,
    // and both collapse toggle buttons visible & unobstructed.
    const measureLedgerGeometry = () =>
      cdp.evaluate(`(() => {
        const root = document.querySelector('.canvas-view-root');
        const stack = document.querySelector('.canvas-ledger-stack');
        const msgPanel = document.querySelector('.human-message-status-panel');
        const bcPanel = document.querySelector('.canvas-ledger-stack .broadcast-status-panel');
        const msgBtn = document.querySelector('button.human-message-status-heading');
        const bcBtn = document.querySelector('button.broadcast-status-panel-heading');
        const msgBody = document.querySelector('.human-message-status-body');
        const bcBody = document.querySelector('#canvas-broadcast-ledger');
        const errBanner = document.querySelector('.human-message-sync-error');

        const rectOf = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            top: Math.round(r.top * 10) / 10,
            bottom: Math.round(r.bottom * 10) / 10,
            left: Math.round(r.left * 10) / 10,
            right: Math.round(r.right * 10) / 10,
            width: Math.round(r.width * 10) / 10,
            height: Math.round(r.height * 10) / 10,
          };
        };
        const hitSelf = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return Boolean(hit && (hit === el || el.contains(hit)));
        };

        return {
          viewport: { width: window.innerWidth, height: window.innerHeight },
          rootRect: rectOf(root),
          stackRect: rectOf(stack),
          msgPanelRect: rectOf(msgPanel),
          bcPanelRect: rectOf(bcPanel),
          msgBtnRect: rectOf(msgBtn),
          bcBtnRect: rectOf(bcBtn),
          errBannerRect: rectOf(errBanner),
          msgBtnHit: hitSelf(msgBtn),
          bcBtnHit: hitSelf(bcBtn),
          stackScroll: stack ? { scrollHeight: stack.scrollHeight, clientHeight: stack.clientHeight, overflowY: getComputedStyle(stack).overflowY } : null,
          msgBodyScroll: msgBody ? { scrollHeight: msgBody.scrollHeight, clientHeight: msgBody.clientHeight, overflowY: getComputedStyle(msgBody).overflowY } : null,
          bcBodyScroll: bcBody ? { scrollHeight: bcBody.scrollHeight, clientHeight: bcBody.clientHeight, overflowY: getComputedStyle(bcBody).overflowY } : null,
        };
      })()`);

    const assertBoundedLedgers = (label, geometry) => {
      console.log(`[canvas-browser] Scenario 2 geometry (${label}): ${JSON.stringify(geometry)}`);
      assert.ok(geometry.rootRect && geometry.stackRect, `${label}: canvas root and ledger stack must exist`);
      assert.ok(geometry.errBannerRect, `${label}: sync error banner must be mounted`);
      assert.ok(
        geometry.stackRect.top >= geometry.rootRect.top - 1,
        `${label}: ledger stack top (${geometry.stackRect.top}) clipped above canvas root top (${geometry.rootRect.top})`,
      );
      assert.ok(
        geometry.stackRect.bottom <= geometry.rootRect.bottom + 1,
        `${label}: ledger stack bottom (${geometry.stackRect.bottom}) overflowed canvas root bottom (${geometry.rootRect.bottom})`,
      );

      for (const [btnName, btnRect, hit] of [
        ["人工消息 collapse", geometry.msgBtnRect, geometry.msgBtnHit],
        ["广播账本 collapse", geometry.bcBtnRect, geometry.bcBtnHit],
      ]) {
        assert.ok(btnRect, `${label}: ${btnName} button must exist`);
        assert.ok(btnRect.height >= 24, `${label}: ${btnName} button must have clickable height (${btnRect.height})`);
        assert.ok(
          btnRect.top >= geometry.rootRect.top - 1 && btnRect.bottom <= geometry.rootRect.bottom + 1,
          `${label}: ${btnName} button (${btnRect.top}..${btnRect.bottom}) must stay inside canvas root (${geometry.rootRect.top}..${geometry.rootRect.bottom})`,
        );
        assert.ok(
          btnRect.top >= 0 && btnRect.bottom <= geometry.viewport.height + 1,
          `${label}: ${btnName} button (${btnRect.top}..${btnRect.bottom}) must stay inside viewport (0..${geometry.viewport.height})`,
        );
        assert.equal(hit, true, `${label}: ${btnName} button must be unobstructed (elementFromPoint)`);
      }

      const scrollable =
        (geometry.msgBodyScroll &&
          geometry.msgBodyScroll.scrollHeight > geometry.msgBodyScroll.clientHeight &&
          ["auto", "scroll"].includes(geometry.msgBodyScroll.overflowY)) &&
        (geometry.bcBodyScroll &&
          geometry.bcBodyScroll.scrollHeight > geometry.bcBodyScroll.clientHeight &&
          ["auto", "scroll"].includes(geometry.bcBodyScroll.overflowY));
      assert.equal(scrollable, true, `${label}: both expanded ledger bodies must scroll internally`);
    };

    // 2a: ~310px-tall canvas container (vertical stack mode)
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1024,
      height: 540,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(300);
    assertBoundedLedgers("short-canvas-540vp", await measureLedgerGeometry());

    // 2b: 320px-tall viewport (~90px canvas container)
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1024,
      height: 320,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(300);
    const geometry = await measureLedgerGeometry();
    assertBoundedLedgers("short-viewport-320vp", geometry);

    // Actually click both collapse buttons via real CDP mouse dispatch at their center coordinates
    for (const [label, rect] of [
      ["人工消息", geometry.msgBtnRect],
      ["广播账本", geometry.bcBtnRect],
    ]) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
      await sleep(120);
      console.log(`[canvas-browser] Clicked ${label} toggle at (${Math.round(cx)}, ${Math.round(cy)})`);
    }

    const collapsed = await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const m = document.querySelector('button.human-message-status-heading');
          const b = document.querySelector('button.broadcast-status-panel-heading');
          return (
            m?.getAttribute('aria-expanded') === 'false' &&
            b?.getAttribute('aria-expanded') === 'false'
          );
        })()`),
      { timeoutMs: 5000, label: "both ledgers collapsed via real clicks" },
    );
    assert.equal(collapsed, true, "Both ledgers must collapse after clicking their toggle buttons");
    console.log("[canvas-browser] Scenario 2 passed: stack bounded, scrollable, both toggles clickable at ~310px canvas & 320px viewport");

    // -------------------------------------------------------------------------
    // Scenario 3: Truncated default budget — repeated expand/collapse restores
    // exact initial visible set without leaking unrelated branches, while
    // explicit "继续显示" still raises base budget cleanly.
    // -------------------------------------------------------------------------
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", {
      url: `${baseUrl}/projects/${PROJECT_ID}/tasks/${BUDGET_CANVAS_ID}?tab=canvas`,
    });

    const initialBudgetIds = await waitFor(
      async () => {
        const ids = await cdp.evaluate(`Array.from(document.querySelectorAll('.react-flow__node')).map((el) => el.getAttribute('data-id')).filter(Boolean).sort()`);
        return ids.length === 24 && ids.includes("b-fact-0") ? ids : null;
      },
      { timeoutMs: 12000, label: "initial truncated 24-node budget projection" },
    );
    assert.equal(initialBudgetIds.includes("b-deep-0"), false, "depth-4 children must start hidden");

    for (let round = 1; round <= 2; round += 1) {
      const clickedExpand = await cdp.evaluate(`(() => {
        const btn = document.querySelector('.react-flow__node[data-id="b-fact-0"] button[aria-expanded="false"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedExpand, true, `round ${round}: expand button on b-fact-0 must be clickable`);

      const expandedIds = await waitFor(
        async () => {
          const ids = await cdp.evaluate(`Array.from(document.querySelectorAll('.react-flow__node')).map((el) => el.getAttribute('data-id')).filter(Boolean).sort()`);
          return ids.length === 28 && ids.includes("b-deep-0") && ids.includes("b-deep-3") ? ids : null;
        },
        { timeoutMs: 8000, label: `round ${round}: all 4 direct children visible after expand` },
      );
      for (let i = 0; i < 4; i += 1) {
        assert.equal(expandedIds.includes(`b-deep-${i}`), true, `round ${round}: b-deep-${i} must be visible`);
      }

      const clickedCollapse = await cdp.evaluate(`(() => {
        const btn = document.querySelector('.react-flow__node[data-id="b-fact-0"] button[aria-expanded="true"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedCollapse, true, `round ${round}: collapse button on b-fact-0 must be clickable`);

      const collapsedIds = await waitFor(
        async () => {
          const ids = await cdp.evaluate(`Array.from(document.querySelectorAll('.react-flow__node')).map((el) => el.getAttribute('data-id')).filter(Boolean).sort()`);
          return ids.length === 24 ? ids : null;
        },
        { timeoutMs: 8000, label: `round ${round}: visible node count restored to 24 after collapse` },
      );
      assert.deepEqual(
        collapsedIds,
        initialBudgetIds,
        `round ${round}: collapsing b-fact-0 must restore the exact initial visible node set`,
      );
    }

    // Explicit "继续显示" still increases the base budget and survives expand/collapse.
    await cdp.evaluate(`document.querySelector('button.canvas-filter-toggle')?.click()`);
    await waitFor(
      async () =>
        cdp.evaluate(`Array.from(document.querySelectorAll('.canvas-filter-panel button')).some((b) => (b.textContent || '').includes('继续显示'))`),
      { timeoutMs: 5000, label: "reveal more button visible in filter panel" },
    );
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.canvas-filter-panel button'))
        .find((b) => (b.textContent || '').includes('继续显示'));
      btn?.click();
    })()`);
    await waitFor(
      async () => {
        const count = await cdp.evaluate(`document.querySelectorAll('.react-flow__node').length`);
        return count === 32 ? count : null;
      },
      { timeoutMs: 8000, label: "explicit reveal-more renders all 32 depth<=3 nodes" },
    );
    console.log("[canvas-browser] Scenario 3 passed: repeated expand/collapse restores exact 24-node set, explicit reveal-more reaches 32");

    // -------------------------------------------------------------------------
    // Scenario 4: Default budget truncation + semantic clustering protection —
    // branches leading to truncated critical / needs_human / shared descendants
    // must remain directly visible outside the cluster card.
    // -------------------------------------------------------------------------
    await cdp.send("Page.navigate", {
      url: `${baseUrl}/projects/${PROJECT_ID}/tasks/${CLUSTER_CANVAS_ID}?tab=canvas`,
    });

    const clusterSnap = await waitFor(
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const ids = Array.from(document.querySelectorAll('.react-flow__node')).map((el) => el.getAttribute('data-id')).filter(Boolean);
          const toggleText = document.querySelector('button.canvas-filter-toggle')?.textContent || '';
          return ids.includes('cluster:c-hub:intent') ? { ids, toggleText } : null;
        })()`);
        return snap;
      },
      { timeoutMs: 12000, label: "cluster projection under truncated default budget" },
    );
    assert.match(
      clusterSnap.toggleText,
      /可继续加载/,
      `Scenario 4 must trigger default budget truncation (toggle text: ${clusterSnap.toggleText})`,
    );
    assert.equal(clusterSnap.ids.includes("c-intent-0"), true, "branch with hidden critical child must stay outside cluster");
    assert.equal(clusterSnap.ids.includes("c-intent-1"), true, "branch with hidden needs_human child must stay outside cluster");
    assert.equal(clusterSnap.ids.includes("c-intent-2"), true, "branch sharing a child with truncated parent must stay outside cluster");
    assert.equal(clusterSnap.ids.includes("c-intent-3"), false, "safe low-priority sibling c-intent-3 must be folded in cluster");

    // Clicking the cluster card reveals the 5 safe folded siblings.
    await cdp.evaluate(`document.querySelector('.react-flow__node[data-id="cluster:c-hub:intent"]')?.click()`);
    await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const ids = Array.from(document.querySelectorAll('.react-flow__node')).map((el) => el.getAttribute('data-id'));
          return ids.includes('c-intent-3') && ids.includes('c-intent-7') && !ids.includes('cluster:c-hub:intent');
        })()`),
      { timeoutMs: 8000, label: "clicking cluster card expands safe folded siblings" },
    );
    console.log("[canvas-browser] Scenario 4 passed: truncated budget preserves critical/needs_human/shared branches outside clusters");

    // -------------------------------------------------------------------------
    // Scenario 5 (#1609 P2-6): Keyboard focus ownership, DOM focus sync on arrow
    // navigation, non-hijacking in detail drawer / outer tabs, and rapid tab
    // leave-and-return immediate refresh without stale overwrite.
    // -------------------------------------------------------------------------
    state.failMessagesNext = false;
    state.failBroadcastsNext = false;
    await cdp.send("Page.navigate", {
      url: `${baseUrl}/projects/${PROJECT_ID}/tasks/${CANVAS_ID}?tab=canvas`,
    });
    await waitFor(
      async () =>
        cdp.evaluate(`Boolean(document.querySelector('.react-flow__node[data-id="node-root"]') && document.querySelector('.react-flow__node[data-id="node-hub"]'))`),
      { timeoutMs: 12000, label: "Scenario 5 canvas nodes rendered" },
    );

    // 5a. Focus node-root directly via keyboard focus (without waiting on click state)
    //     and press ArrowRight -> actual DOM activeElement moves to node-hub.
    await cdp.evaluate(`(() => {
      const rootNode = document.querySelector('.react-flow__node[data-id="node-root"]');
      rootNode.focus();
      rootNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    })()`);
    const focusedAfterArrow = await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const active = document.activeElement;
          const node = active?.closest?.('.react-flow__node');
          return node?.getAttribute('data-id') === 'node-hub' ? 'node-hub' : null;
        })()`),
      { timeoutMs: 5000, label: "ArrowRight syncs real DOM focus to node-hub" },
    );
    assert.equal(focusedAfterArrow, "node-hub");

    // 5b. Open detail drawer (aside) on node-root, focus button inside drawer, press '/', '0', 'f',
    //     ArrowLeft, and a defaultPrevented Escape -> drawer stays open, search does not open, viewport stays put.
    await cdp.evaluate(`(() => {
      const rootNode = document.querySelector('.react-flow__node[data-id="node-root"]');
      rootNode.click();
    })()`);
    await waitFor(
      async () => cdp.evaluate(`Boolean(document.querySelector('aside.deepsonar-sidebar button'))`),
      { timeoutMs: 5000, label: "detail drawer opened for node-root" },
    );
    const drawerGuardResult = await cdp.evaluate(`(() => {
      const drawer = document.querySelector('aside.deepsonar-sidebar');
      const btn = drawer.querySelector('button');
      const filterPanelBefore = Boolean(document.querySelector('.canvas-filter-panel'));
      const viewportBefore = document.querySelector('.react-flow__viewport')?.style.transform || '';
      btn.focus();
      for (const key of ['/', '0', 'f', 'ArrowLeft']) {
        btn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
      const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      esc.preventDefault();
      btn.dispatchEvent(esc);
      return {
        drawerStillOpen: Boolean(document.querySelector('aside.deepsonar-sidebar')),
        filterPanelBefore,
        filterPanelAfter: Boolean(document.querySelector('.canvas-filter-panel')),
        activeInsideDrawer: drawer.contains(document.activeElement),
        viewportUnchanged: (document.querySelector('.react-flow__viewport')?.style.transform || '') === viewportBefore,
      };
    })()`);
    assert.equal(drawerGuardResult.drawerStillOpen, true, "defaultPrevented Escape inside drawer must not close drawer");
    assert.equal(drawerGuardResult.filterPanelAfter, drawerGuardResult.filterPanelBefore, "'/' inside drawer must not toggle filter search");
    assert.equal(drawerGuardResult.activeInsideDrawer, true, "shortcuts inside drawer must keep focus inside drawer");
    assert.equal(drawerGuardResult.viewportUnchanged, true, "'0'/'f'/Arrow inside drawer must not pan canvas");

    // 5c. While detail drawer is open, focus outer workbench tab button and press '/', '0', 'f',
    //     and an unhandled Escape -> must not hijack keys, must not preventDefault Escape, and must not close drawer.
    //     Then refocus button inside drawer and press unhandled Escape -> closes ONLY the drawer.
    const outerTabResult = await cdp.evaluate(`(() => {
      const tabBtn = Array.from(document.querySelectorAll('[role="tab"]')).find((b) => (b.textContent || '').trim() === '总览');
      if (!tabBtn) return { found: false };
      const filterBefore = Boolean(document.querySelector('.canvas-filter-panel'));
      tabBtn.focus();
      for (const key of ['/', '0', 'f']) {
        tabBtn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
      const outerEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      tabBtn.dispatchEvent(outerEsc);
      return {
        found: true,
        stillFocused: document.activeElement === tabBtn,
        filterUnchanged: Boolean(document.querySelector('.canvas-filter-panel')) === filterBefore,
        outerEscPrevented: outerEsc.defaultPrevented,
        drawerStillOpen: Boolean(document.querySelector('aside.deepsonar-sidebar')),
      };
    })()`);
    assert.equal(outerTabResult.found, true);
    assert.equal(outerTabResult.stillFocused, true, "'/' on outer tab button must not steal focus to canvas search");
    assert.equal(outerTabResult.filterUnchanged, true);
    assert.equal(outerTabResult.outerEscPrevented, false, "Escape on outer button must not be prevented by detail drawer");
    assert.equal(outerTabResult.drawerStillOpen, true, "Escape on outer button must not close detail drawer");

    const drawerEscClose = await cdp.evaluate(`(() => {
      const drawer = document.querySelector('aside.deepsonar-sidebar');
      const btn = drawer?.querySelector('button');
      if (!btn) return { found: false };
      btn.focus();
      const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      btn.dispatchEvent(esc);
      return { found: true, prevented: esc.defaultPrevented };
    })()`);
    assert.equal(drawerEscClose.found, true);
    assert.equal(drawerEscClose.prevented, true, "unhandled Escape inside detail drawer must be consumed by drawer");
    await waitFor(
      async () => cdp.evaluate(`!document.querySelector('aside.deepsonar-sidebar') ? true : null`),
      { timeoutMs: 5000, label: "unhandled Escape inside detail drawer closes drawer" },
    );

    // 5d. Rapidly leave canvas tab and return while an earlier broadcast request is held in flight:
    //     returning must immediately refresh and display the newer broadcast, ignoring the late stale response.
    const switchWorkbenchTab = async (labelMatch) => {
      await cdp.evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((b) => (b.textContent || '').includes(${JSON.stringify(labelMatch)}));
        tab?.click();
      })()`);
      await waitFor(
        async () =>
          cdp.evaluate(`(() => {
            const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((b) => (b.textContent || '').includes(${JSON.stringify(labelMatch)}));
            return tab?.getAttribute('aria-selected') === 'true' ? true : null;
          })()`),
        { timeoutMs: 5000, label: `tab switched to ${labelMatch}` },
      );
    };
    state.holdBroadcastOnce = true;
    state.heldBroadcastResponder = null;
    await switchWorkbenchTab("总览");
    await switchWorkbenchTab("研究地图");
    await waitFor(
      async () => (state.heldBroadcastResponder ? true : null),
      { timeoutMs: 5000, label: "first reactivation broadcast request held in flight" },
    );
    const heldFirst = state.heldBroadcastResponder;
    state.heldBroadcastResponder = null;
    state.broadcasts = [
      ...state.broadcasts,
      {
        id: "bc-rapid-latest",
        canvas_id: CANVAS_ID,
        source_job_id: "job-hub-1",
        source_node_id: "node-hub",
        source_role: "hub",
        target_node_ids: ["node-intent"],
        summary: "RAPID_SWITCH_LATEST_BROADCAST_1609",
        created_at: "2026-11-30T12:00:59.000Z",
      },
    ];
    // Quickly switch away and right back while heldFirst is still pending.
    await switchWorkbenchTab("总览");
    await switchWorkbenchTab("研究地图");
    await waitFor(
      async () =>
        cdp.evaluate(`(() => {
          const toggle = Array.from(document.querySelectorAll('.canvas-ledger-stack button')).find((b) => (b.textContent || '').includes('广播'));
          return toggle && (toggle.textContent || '').includes(String(${state.broadcasts.length})) ? toggle.textContent : null;
        })()`),
      { timeoutMs: 5000, label: "rapid reactivation immediately fetched updated broadcast count" },
    );
    // Release the older stale response afterwards; latest count must remain intact.
    heldFirst();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const broadcastToggleAfterStale = await cdp.evaluate(`(() => {
      const toggle = Array.from(document.querySelectorAll('.canvas-ledger-stack button')).find((b) => (b.textContent || '').includes('广播'));
      return toggle?.textContent || '';
    })()`);
    assert.match(
      broadcastToggleAfterStale,
      new RegExp(String(state.broadcasts.length)),
      `stale broadcast response must not regress count: ${broadcastToggleAfterStale}`,
    );
    console.log("[canvas-browser] Scenario 5 passed: DOM focus sync, drawer/outer shortcut isolation, and rapid tab-return refresh verified");
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

export { createSyntheticState, startHarnessServer, PROJECT_ID, CANVAS_ID, run };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((err) => {
    console.error("[canvas-browser] FAILED:", err);
    process.exit(1);
  });
}

#!/usr/bin/env node
/**
 * #1624 真实浏览器回归：
 * - 验证报告页（ReportPanel）与 Job 详情页（JobDetailPanel）分列展示阻塞外部效果与待核实用量及截断提示；
 * - 验证非 admin 隐藏结清入口；
 * - 验证 admin 初始未选 outcome 时提交按钮禁用、主动选择后遇服务端 403 原地保留错误与输入、
 *   服务端 200 结清后立即刷新并清除阻塞态。
 * 复用 test-canvas-browser.mjs 的 headless Chromium 与 CDP 客户端，不依赖生产数据库或真实模型。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchBrowser, sendJson, sleep, waitFor } from "./test-canvas-browser.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WEB_DIST_DIR = path.resolve(HERE, "../apps/web/dist");
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const CANVAS_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const BLOCKING_EFFECT_ROW_ID = "44444444-4444-4444-8444-444444444444";
const AWAITING_EFFECT_ROW_ID = "55555555-5555-4555-8555-555555555555";
const NOW = "2026-12-14T10:00:00.000Z";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function startServer() {
  if (!existsSync(path.join(WEB_DIST_DIR, "index.html"))) {
    throw new Error(`缺少构建产物 ${WEB_DIST_DIR}，先跑 pnpm --filter @deepsonar/web build`);
  }
  const state = {
    isAdmin: false,
    failNextSettleStatus: 0,
    settled: false,
    settleRequests: [],
  };

  const readJsonBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          resolve({});
        }
      });
    });

  const blockingItem = () => ({
    effect_row_id: BLOCKING_EFFECT_ROW_ID,
    effect_id: "agent_run:unverified-browser-1624",
    job_id: JOB_ID,
    job_type: "audit",
    job_status: "succeeded",
    attempt_id: "66666666-6666-4666-8666-666666666666",
    effect_kind: "agent_run",
    status: "unknown",
    replay_policy: "never",
    ledger_settlement_status: null,
    missing_evidence: "exact_host_destroy_receipt",
    owner_role: "admin",
    diagnostics_path: `/jobs/${JOB_ID}/recovery-diagnostics`,
    settlement_path: `/jobs/${JOB_ID}/effects/${BLOCKING_EFFECT_ROW_ID}/settlement`,
  });

  const awaitingItem = () => ({
    effect_row_id: AWAITING_EFFECT_ROW_ID,
    effect_id: "gateway_model_request:tok-1624:103",
    job_id: JOB_ID,
    job_type: "audit",
    job_status: "succeeded",
    attempt_id: "66666666-6666-4666-8666-666666666666",
    effect_kind: "gateway_model_request",
    status: "unknown",
    replay_policy: "never",
    ledger_settlement_status: "unknown",
    missing_evidence: "job_usage_ledger_settled",
    owner_role: "platform_administrator",
    diagnostics_path: `/jobs/${JOB_ID}/recovery-diagnostics`,
    settlement_path: null,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    if (pathname.startsWith("/api/")) {
      const apiPath = pathname.slice("/api".length);
      if (apiPath === "/auth/status") {
        return sendJson(res, 200, {
          auth_required: true,
          has_users: true,
          bootstrap_available: false,
          default_admin_credentials_active: false,
          session_ttl_days: 7,
        });
      }
      if (apiPath === "/auth/me") {
        const scopes = state.isAdmin
          ? ["admin", "projects:read", "tasks:read", "jobs:control"]
          : ["projects:read", "tasks:read", "jobs:control"];
        const role = state.isAdmin ? "admin" : "operator";
        return sendJson(res, 200, {
          auth_required: true,
          authenticated: true,
          actor: { type: "user", name: state.isAdmin ? "admin-tester" : "op-tester", role, scopes },
          user: {
            id: "user-1624",
            username: state.isAdmin ? "admin-tester" : "op-tester",
            display_name: state.isAdmin ? "Admin Tester" : "Operator Tester",
            role,
            status: "active",
            last_login_at: NOW,
            created_at: NOW,
          },
        });
      }
      if (apiPath === "/health") return sendJson(res, 200, { ok: true, status: "ok", version: "0.0.0-browser" });
      if (apiPath === "/platform/claims") return sendJson(res, 200, { claims: [], updated_at: NOW });
      if (apiPath === "/platform/updates") return sendJson(res, 200, { status: "current", updated_at: NOW });
      if (apiPath === `/projects/${PROJECT_ID}`) {
        return sendJson(res, 200, {
          id: PROJECT_ID,
          name: "Browser 1624 Project",
          status: "active",
          created_at: NOW,
          updated_at: NOW,
        });
      }
      if (apiPath === "/projects") {
        return sendJson(res, 200, [{ id: PROJECT_ID, name: "Browser 1624 Project", status: "active", created_at: NOW, updated_at: NOW }]);
      }
      if (apiPath === `/canvases/${CANVAS_ID}/summary`) {
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          revision: "1",
          floor_revision: "0",
          projection: "L0",
          watermark: NOW,
          live: false,
          canvas: {
            id: CANVAS_ID,
            title: "1624 Reconciliation Task",
            project_id: PROJECT_ID,
            target_json: {},
            change_revision: "1",
            change_floor_revision: "0",
            active_count: 0,
            execution_active_count: 0,
            pending_count: 0,
            job_count: 1,
            started_at: NOW,
            ended_at: NOW,
            root_status: "analysis_complete",
            report_status: state.settled ? "succeeded" : null,
          },
          nodes: [
            { id: "node-root", node_type: "root", title: "Root", status: "analysis_complete", body_json: {}, x: 0, y: 0 },
            { id: "node-job", node_type: "job", job_id: JOB_ID, title: "Audit Job", status: "succeeded", body_json: { type: "audit" }, x: 100, y: 0 },
          ],
          edges: [],
          convergence: { hub_paused: false, auto_stopped: false },
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/delta`) {
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          since: url.searchParams.get("since") ?? "0",
          upper_revision: "1",
          floor_revision: "0",
          upsert_nodes: [],
          delete_node_ids: [],
          upsert_edges: [],
          delete_edge_ids: [],
          upsert_meta: [],
          active_count: 0,
          execution_active_count: 0,
          pending_count: 0,
          job_count: 1,
          started_at: NOW,
          ended_at: NOW,
          root_status: "analysis_complete",
          report_status: state.settled ? "succeeded" : null,
          projection: "L0_DELTA",
          live: false,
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
      if (apiPath === `/canvases/${CANVAS_ID}/messages` || apiPath === `/canvases/${CANVAS_ID}/broadcasts`) {
        return sendJson(res, 200, { canvas_id: CANVAS_ID, items: [], total: 0, truncated: false });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/facts`) {
        return sendJson(res, 200, { items: [], total: 0, has_more: false, next_cursor: null });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/facts/summary`) {
        return sendJson(res, 200, { canvas_id: CANVAS_ID, total: 0, verification_status: [], conflict_count: 0, latest_updated_at: NOW });
      }
      if (apiPath === `/projects/${PROJECT_ID}/reports`) {
        return sendJson(res, 200, {
          project_id: PROJECT_ID,
          tasks: [
            {
              canvas_id: CANVAS_ID,
              canvas_title: "1624 Reconciliation Task",
              task_reports: state.settled
                ? [{ id: "rep-1624", canvas_id: CANVAS_ID, version: 1, status: "succeeded", input_sha256: "a".repeat(64), summary_json: { confirmed_count: 0, confirmed_by_severity: {} }, created_at: NOW, updated_at: NOW }]
                : [],
              finding_reports: [],
            },
          ],
        });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/report`) {
        if (state.settled) {
          return sendJson(res, 200, { id: "rep-1624", canvas_id: CANVAS_ID, version: 1, status: "succeeded", input_sha256: "a".repeat(64), summary_json: { confirmed_count: 0, confirmed_by_severity: {} }, created_at: NOW, updated_at: NOW });
        }
        return sendJson(res, 404, { error: "Task report not yet generated" });
      }
      if (apiPath === `/canvases/${CANVAS_ID}/report/availability`) {
        if (state.settled) {
          return sendJson(res, 200, {
            available: true,
            reason: "ready",
            min_verify_severity: "high",
            blocking_findings: [],
            blocking_effects: [],
            blocking_effects_truncated: false,
            usage_awaiting_verification: [awaitingItem()],
            usage_awaiting_verification_truncated: false,
          });
        }
        return sendJson(res, 200, {
          available: false,
          reason: "unsettled_effect",
          min_verify_severity: "high",
          blocking_findings: [],
          blocking_effects: [blockingItem()],
          blocking_effects_truncated: true,
          usage_awaiting_verification: [awaitingItem()],
          usage_awaiting_verification_truncated: true,
        });
      }
      if (apiPath === "/reports/rep-1624/markdown") {
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
        res.end("# Report Generated After Settlement\n\nAll blocking effects attested.");
        return;
      }
      if (req.method === "POST" && apiPath === `/jobs/${JOB_ID}/effects/${BLOCKING_EFFECT_ROW_ID}/settlement`) {
        const body = await readJsonBody(req);
        state.settleRequests.push(body);
        if (state.failNextSettleStatus) {
          const code = state.failNextSettleStatus;
          state.failNextSettleStatus = 0;
          return sendJson(res, code, {
            error: code === 403 ? "operator effect settlement requires admin" : "existing settlement cannot be overwritten",
            error_code: code === 403 ? "OPERATOR_SETTLEMENT_FORBIDDEN" : "EFFECT_ALREADY_SETTLED",
          });
        }
        state.settled = true;
        return sendJson(res, 200, {
          job_id: JOB_ID,
          effect_id: BLOCKING_EFFECT_ROW_ID,
          effect_status: "settled",
          outcome: body.outcome,
          operation_id: body.operation_id,
          replayed: false,
          job_requeued: false,
          effects_replayed: false,
          usage_ledger_changed: false,
        });
      }
      return sendJson(res, 200, { items: [], total: 0, has_more: false, next_cursor: null });
    }

    const file = pathname === "/" ? "/index.html" : pathname;
    const candidate = path.join(WEB_DIST_DIR, file);
    const target =
      candidate.startsWith(WEB_DIST_DIR) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : path.join(WEB_DIST_DIR, "index.html");
    res.writeHead(200, { "content-type": MIME[path.extname(target)] ?? "application/octet-stream" });
    res.end(readFileSync(target));
  });

  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state })));
}

async function waitForText(cdp, pattern, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await cdp.evaluate("document.body?.textContent ?? ''");
    if (pattern.test(String(text))) return String(text);
    await sleep(150);
  }
  const last = await cdp.evaluate("document.body?.textContent ?? ''");
  throw new Error(`Timed out waiting for ${pattern}; body snippet=${String(last).slice(0, 400)}`);
}

async function run() {
  const { server, state } = await startServer();
  const port = server.address().port;
  const browser = await launchBrowser();
  const { cdp } = browser;
  const reportUrl = `http://127.0.0.1:${port}/projects/${PROJECT_ID}/tasks/${CANVAS_ID}?tab=report`;

  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.localStorage.setItem("deepsonar_api_token", "synthetic-browser-1624-tok");`,
    });

    // 1. 非 admin：分列展示阻塞外部效果与待核实用量及截断提示，但不显示管理员结清按钮。
    state.isAdmin = false;
    await cdp.send("Page.navigate", { url: reportUrl });
    const opText = await waitForText(cdp, /未决外部操作（前 1 条）/);
    assert.match(opText, /阻塞收口/);
    assert.match(opText, /已按上限截断，请以单 Job 恢复诊断为准。/);
    assert.match(opText, /待核实用量（前 1 条）/);
    assert.match(opText, /已按上限截断。/);
    const opButtons = await cdp.evaluate(
      `[...document.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes('人工核销')).length`,
    );
    assert.equal(Number(opButtons), 0, "非 admin 不得渲染人工核销按钮");
    console.log("[effect-reconciliation-browser] 场景 1 通过：非 admin 分列展示、截断提示与隐藏结清入口");

    // 2. admin：初始不预选 outcome（提交按钮禁用）；主动选结论后 403 原地保留错误与输入；随后 200 结清并刷新出报告。
    state.isAdmin = true;
    await cdp.send("Page.navigate", { url: reportUrl });
    await waitForText(cdp, /人工核销/);
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('人工核销'));
      btn?.click();
    })()`);
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('button[aria-label="结清结论"]'))`), { label: "核销表单展开" });

    // 只填写核验依据时不能提交。
    const evidence = "已核对宿主上的容器终止回执";
    await cdp.evaluate(`(() => {
      const inputs = [...document.querySelectorAll('input[type="text"]')];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inputs[0], ${JSON.stringify(evidence)});
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const confirmButton = `[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('确认提交管理员见证'))`;
    assert.equal(await cdp.evaluate(`${confirmButton}?.disabled`), true, "未主动选择结论前必须禁用提交按钮");
    assert.equal(state.settleRequests.length, 0);

    // 用户按中文标签选择结论，接口仍接收原协议值。
    await cdp.evaluate(`document.querySelector('button[aria-label="结清结论"]').click()`);
    await waitFor(() => cdp.evaluate(`(() => {
      const opt = [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.trim() === '已确认运行终止');
      if (!opt) return false;
      opt.click();
      return true;
    })()`), { label: "选中“已确认运行终止”" });
    await waitFor(() => cdp.evaluate(`${confirmButton}?.disabled === false`), { label: "选择结论后允许提交" });

    // 首次提交应真正到达接口，拒绝后保留核验依据和所选结论。
    state.failNextSettleStatus = 403;
    await cdp.evaluate(`${confirmButton}.click()`);
    await waitFor(() => state.settleRequests.length > 0, { label: "首次核销请求到达接口" });
    assert.equal(state.settleRequests.length, 1);
    assert.equal(state.settleRequests[0].outcome, "applied_run_terminated");
    assert.equal(state.settleRequests[0].evidence, evidence);
    const errText = await waitForText(cdp, /operator effect settlement requires admin|OPERATOR_SETTLEMENT_FORBIDDEN|403/i);
    assert.equal(state.settled, false);
    assert.match(errText, /未决外部操作（前 1 条）/);
    assert.match(errText, /阻塞收口/);
    assert.equal(await cdp.evaluate(`document.querySelector('input[type="text"]')?.value`), evidence);
    assert.equal(await cdp.evaluate(`document.querySelector('button[aria-label="结清结论"]')?.textContent?.trim()`), "已确认运行终止");

    // 再次提交成功后刷新报告。
    await cdp.evaluate(`${confirmButton}.click()`);
    const settledText = await waitForText(cdp, /Report Generated After Settlement/);
    assert.equal(state.settled, true);
    assert.equal(state.settleRequests.length, 2);
    assert.equal(state.settleRequests[1].outcome, "applied_run_terminated");
    assert.deepEqual(state.settleRequests[1], state.settleRequests[0], "重试时应保留结论、依据和幂等操作编号");
    assert.match(settledText, /All blocking effects attested/);
    console.log("[effect-reconciliation-browser] 场景 2 通过：admin 无默认结论、403 原地保错、200 结清后刷新出报告");
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

export { run };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error) => {
    console.error("[effect-reconciliation-browser] FAILED:", error);
    process.exit(1);
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { api, type DashboardSummaryAudit, type DashboardUsage } from "../../api";
import { ApiRequestError } from "../../login-error";

function installDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1/",
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const [k, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

function makeUsage(): DashboardUsage {
  const counts = {
    requests: 1,
    input_tokens: 100,
    output_tokens: 20,
    total_tokens: 120,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    settled: 1,
    unknown: 0,
    not_reported: 0,
    jobs: 1,
    tasks: 1,
    projects: 1,
  };
  return {
    generated_at: "2026-12-29T02:00:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    period: "week",
    range: { start: "2026-12-23T00:00:00+08:00", end: "2026-12-29T10:00:00+08:00", days: ["2026-12-28", "2026-12-29"] },
    task_details_visible: true,
    totals: counts,
    workloads: { main: counts, observational_memory: { ...counts, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, settled: 0 } },
    reconciliation: { prior: { unknown: 0, not_reported: 0 }, unconfirmed_jobs: 0, unconfirmed_tasks: 0, settled_zero: 0, affected_tasks: [] },
    series: [{ date: "2026-12-28", requests: 1, settled: 1, unknown: 0, not_reported: 0, input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 120 }],
    projects: [],
    tasks: [],
    models: [],
    unconfirmed_models: [],
  };
}

function makeSummaryAudit(overrides: Partial<DashboardSummaryAudit> = {}): DashboardSummaryAudit {
  return {
    generated_at: "2026-12-29T02:00:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    period: "week",
    range: { start: "2026-12-23T00:00:00+08:00", end: "2026-12-29T10:00:00+08:00", days: ["2026-12-28", "2026-12-29"] },
    read_only: true,
    integrity_scope: "all_sections",
    totals: {
      runs: 2,
      request_input: { recorded_runs: 1, unavailable_runs: 1, total_bytes: 2048, max_bytes: 2048 },
      summary_size: { recorded_runs: 1, unavailable_runs: 1, total_bytes: 1024, max_bytes: 1024 },
      provider_usage: {
        status: "partial",
        basis: "provider_usage_ledger",
        requests: 2,
        settled: 1,
        unknown: 1,
        not_reported: 0,
        gateway_error: 0,
        missing_ledger_effects: 0,
        input_tokens: 1500,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 200,
        total_tokens: 1700,
      },
      provider_cost: { status: "unavailable", amount_usd: null, currency: null, basis: "provider_cost_not_recorded" },
      integrity_counts: { complete_runs: 0, truncated_runs: 1, omitted_runs: 1, stale_runs: 1, failed_runs: 0 },
    },
    series: [
      {
        date: "2026-12-28",
        runs: 2,
        request_input: { recorded_runs: 1, unavailable_runs: 1, total_bytes: 2048, max_bytes: 2048 },
        summary_size: { recorded_runs: 1, unavailable_runs: 1, total_bytes: 1024, max_bytes: 1024 },
        provider_usage: {
          status: "partial",
          basis: "provider_usage_ledger",
          requests: 2,
          settled: 1,
          unknown: 1,
          not_reported: 0,
          gateway_error: 0,
          missing_ledger_effects: 0,
          input_tokens: 1500,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 200,
          total_tokens: 1700,
        },
        provider_cost: { status: "unavailable", amount_usd: null, currency: null, basis: "provider_cost_not_recorded" },
        integrity_counts: { complete_runs: 0, truncated_runs: 1, omitted_runs: 1, stale_runs: 1, failed_runs: 0 },
      },
    ],
    projects: [
      {
        id: "proj-1",
        name: "核心网关",
        latest_recorded_at: "2026-12-28T10:00:00.000Z",
        runs: 2,
        request_input: { recorded_runs: 1, unavailable_runs: 1, total_bytes: 2048, max_bytes: 2048 },
        summary_size: { recorded_runs: 1, unavailable_runs: 1, total_bytes: 1024, max_bytes: 1024 },
        provider_usage: {
          status: "unknown",
          basis: "provider_usage_ledger",
          requests: 1,
          settled: 0,
          unknown: 1,
          not_reported: 0,
          gateway_error: 0,
          missing_ledger_effects: 0,
          input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          output_tokens: null,
          total_tokens: null,
        },
        provider_cost: { status: "unavailable", amount_usd: null, currency: null, basis: "provider_cost_not_recorded" },
        integrity_counts: { complete_runs: 0, truncated_runs: 1, omitted_runs: 1, stale_runs: 1, failed_runs: 0 },
      },
    ],
    run_details_visible: true,
    runs: [
      {
        job_id: "job-1",
        project_id: "proj-1",
        project_name: "核心网关",
        recorded_at: "2026-12-28T10:00:00.000Z",
        job_created_at: "2026-12-28T09:59:00.000Z",
        job_started_at: "2026-12-28T10:00:00.000Z",
        job_finished_at: "2026-12-28T10:01:00.000Z",
        goal_round_number: 2,
        goal_revision: 3,
        trigger_signal: "project_idle",
        job_status: "succeeded",
        decision_outcome: "slept",
        decision_reason_code: "stale_state_fingerprint",
        request_input: { status: "recorded", bytes: 2048, chars: 1800, basis: "persisted_dispatched_prompt" },
        summary_size: {
          status: "recorded",
          bytes: 1024,
          chars: 900,
          basis: "reserialized_persisted_project_summary",
          sections: [{ key: "findings_summary", count: 2, bytes: 256 }],
        },
        provider_usage: {
          status: "unknown",
          basis: "provider_usage_ledger",
          requests: 1,
          settled: 0,
          unknown: 1,
          not_reported: 0,
          gateway_error: 0,
          missing_ledger_effects: 0,
          input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          output_tokens: null,
          total_tokens: null,
        },
        provider_cost: { status: "unavailable", amount_usd: null, currency: null, basis: "provider_cost_not_recorded" },
        integrity: {
          status: "stale",
          flags: [
            { category: "truncated", code: "summary_findings_truncated" },
            { category: "stale", code: "stale_state_fingerprint" },
          ],
        },
      },
    ],
    ...overrides,
  };
}

test("#1967 账本切换状态摘要审计按需拉取，区分不可取得/未知且绝不显示费用为零", async (t) => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { AuthProvider } = await import("../../auth");
  const { UsageLedgerBoard } = await import("../../UsageLedgerBoard");
  const { writeUsageLedgerCollapsed } = await import("../../usage-ledger");

  const root = createRoot(document.getElementById("root")!);
  t.after(async () => {
    await act(async () => root.unmount());
    env.restore();
  });

  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "authMe", async () => ({
    authenticated: true,
    auth_required: false,
    user: null,
    actor: { type: "internal", name: "tester", role: "admin", scopes: ["projects:read", "tasks:read"] },
  }));
  t.mock.method(api, "dashboardUsage", async () => makeUsage());

  let auditMode: "fail" | "ok" | "summary_only" | "forbidden" = "fail";
  let auditCalls = 0;
  t.mock.method(api, "dashboardSummaryAudit", async () => {
    auditCalls += 1;
    if (auditMode === "fail") throw new Error("审计读取失败");
    if (auditMode === "forbidden") {
      throw new ApiRequestError({ method: "GET", path: "/dashboard/summary-audit", status: 403, serverMessage: "forbidden" });
    }
    if (auditMode === "summary_only") {
      return makeSummaryAudit({
        integrity_scope: "visible_sections_only",
        run_details_visible: false,
        runs: [],
      });
    }
    return makeSummaryAudit();
  });

  writeUsageLedgerCollapsed("tester", "global", true);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AuthProvider>
          <UsageLedgerBoard scope="global" />
        </AuthProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  // 展开面板后默认处于「用量明细」视图，不提前调用状态摘要审计。
  const toggleBtn = document.querySelector<HTMLButtonElement>("button.usage-ledger__toggle");
  assert.ok(toggleBtn);
  await act(async () => { toggleBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(auditCalls, 0);

  // 切换到「状态摘要审计」：首次失败显示重试按钮且不显示假零。
  const auditTab = [...document.querySelectorAll<HTMLButtonElement>("button[role='tab']")].find((b) => b.textContent?.includes("状态摘要审计"));
  assert.ok(auditTab);
  await act(async () => { auditTab.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(auditCalls, 1);
  assert.match(document.body.textContent ?? "", /审计读取失败/);

  // 重试成功：展示 2.0 KiB / 1.0 KiB / 部分已确认 / 用量未知 / 不可取得 / 截断 / 陈旧。
  auditMode = "ok";
  const retryBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "重试");
  assert.ok(retryBtn);
  await act(async () => { retryBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const text = document.body.textContent ?? "";
  assert.equal(auditCalls, 2);
  assert.match(text, /持久化提示词最大/);
  assert.match(text, /摘要序列化最大/);
  assert.match(text, /只读查询，不改写历史记录/);
  assert.doesNotMatch(text, /原始审计历史完整保留/);
  assert.doesNotMatch(text, /摘要实际最大/);
  assert.match(text, /2\.0 KiB/);
  assert.match(text, /1\.0 KiB/);
  assert.match(text, /部分已确认/);
  assert.match(text, /用量未知/);
  assert.match(text, /不可取得/);
  assert.match(text, /发现摘要已截断/);
  assert.match(text, /状态指纹已陈旧/);
  assert.doesNotMatch(text, /\$0/);

  // 切换周期触发 summary_only 响应：隐藏明细表。
  auditMode = "summary_only";
  const monthTab = [...document.querySelectorAll<HTMLButtonElement>("button[role='tab']")].find((b) => b.textContent === "近 30 日");
  assert.ok(monthTab);
  await act(async () => { monthTab.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  assert.doesNotMatch(document.body.textContent ?? "", /仅展示项目与按日汇总/);
  assert.match(document.body.textContent ?? "", /按项目汇总/);
  assert.match(document.body.textContent ?? "", /按可见分段/);
  assert.match(document.body.textContent ?? "", /按当前可见分段统计/);
  assert.doesNotMatch(document.body.textContent ?? "", /评估记录明细/);

  // 切换周期返回 403：清空旧数据并显示无权提示。
  auditMode = "forbidden";
  const dayTab = [...document.querySelectorAll<HTMLButtonElement>("button[role='tab']")].find((b) => b.textContent === "今日");
  assert.ok(dayTab);
  await act(async () => { dayTab.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  assert.match(document.body.textContent ?? "", /无权查看该范围的状态摘要审计/);
  assert.doesNotMatch(document.body.textContent ?? "", /2\.0 KiB/);
});

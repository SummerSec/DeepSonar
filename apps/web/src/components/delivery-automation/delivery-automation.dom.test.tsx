import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import type { DeliverySummaryResponse } from "@deepsonar/shared-types";
import { ProjectDeliverySummaryPanel } from "./ProjectDeliverySummaryPanel";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

async function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1/projects/" + PROJECT_ID + "/findings?panel=summary",
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const k of Object.keys(globals)) {
      const desc = Reflect.get(previous, k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  };
  return { dom, container, root, cleanup };
}

function makeSyntheticSummary(overrides?: Partial<DeliverySummaryResponse>): DeliverySummaryResponse {
  return {
    generated_at: "2026-12-19T12:00:00.000Z",
    scope: { mode: "project", project_id: PROJECT_ID, delivery_batch: null },
    source_access: {
      assets_readable: true,
      findings_readable: true,
      platform_ops_readable: true,
    },
    counts: {
      total_tasks: 5,
      period_compliant: 1,
      baseline_matched: 3,
      baseline_version_mismatch: 1,
      baseline_object_mismatch: 1,
      baseline_unverified_missing_version: 0,
      baseline_unverified_missing_baseline: 0,
      verdict_accepted: 1,
      verdict_insufficient_evidence: 2,
      verdict_not_satisfied: 1,
      verdict_needs_human: 1,
      verdict_in_progress: 0,
      shared_blocker_still_blocked_tasks: 1,
    },
    available_batches: ["2026-W51"],
    shared_blockers: [
      {
        cause_code: "platform_claims_paused",
        cause_label: "平台全局暂停领取",
        platform_status: "recovered",
        platform_evidence: ["平台全局暂停领取已于 2026-12-19T09:00:00Z 恢复"],
        affected_total: 2,
        still_blocked_count: 1,
        resumed_count: 1,
        still_blocked_tasks: [
          {
            canvas_id: "c-stuck",
            project_id: PROJECT_ID,
            project_name: "Alpha",
            title: "滞留待人工处理任务",
            job_id: "j-stuck",
            job_status: "waiting_human",
            detail: "平台已恢复，但任务仍停留在 waiting_human。",
            updated_at: "2026-12-19T09:05:00Z",
          },
        ],
        resumed_tasks: [
          {
            canvas_id: "c-resumed",
            project_id: PROJECT_ID,
            project_name: "Alpha",
            title: "已恢复推进任务",
            job_id: "j-resumed",
            job_status: "running",
            detail: "平台恢复领取后已推进至 running。",
            updated_at: "2026-12-19T09:02:00Z",
          },
        ],
      },
    ],
    items: [
      {
        canvas_id: "c-1",
        project_id: PROJECT_ID,
        project_name: "Alpha",
        title: "v2 达标且独立验收通过",
        canvas_status: "active",
        created_at: "2026-12-19T08:00:00Z",
        delivery_batch: "2026-W51",
        check_item_key: "sec-1",
        expected_baseline: { declared: true, target_asset_id: "a1", object_key: "spec-A.md", target_version: "v2", source: "task_contract_delivery" },
        declared_baseline: null,
        context_asset_bindings: [],
        actual_citation: { asset_id: "a1", logical_key: "spec-A.md", version: 2, version_label: "v2", source: "report_citation", source_id: "r1", citations: [] },
        catalog_latest: { asset_id: "a1", logical_key: "spec-A.md", current_version: 3, newer_than_expected: true },
        baseline_status: "matched",
        baseline_reason: "结果引用 spec-A.md 的 v2，目录已更新至 v3 不影响本期达标。",
        delivery_verdict: "accepted",
        verdict_reason: "独立判据评审已通过全部判据。",
        verdict_sources: [{ kind: "goal_review", id: "gr1", label: "独立判据评审", status: "satisfied" }],
        period_compliant: true,
        needs_human_reason: null,
        latest_job_id: "j1",
        latest_job_status: "succeeded",
        automation_origin: { rule_id: "rule1", receipt_id: "rec1", trigger_kind: "schedule" },
      },
      {
        canvas_id: "c-2",
        project_id: PROJECT_ID,
        project_name: "Alpha",
        title: "v2 同版但证据不足",
        canvas_status: "active",
        created_at: "2026-12-19T08:10:00Z",
        delivery_batch: "2026-W51",
        check_item_key: "sec-2",
        expected_baseline: { declared: true, target_asset_id: "a1", object_key: "spec-A.md", target_version: "v2", source: "task_contract_delivery" },
        declared_baseline: "v2",
        context_asset_bindings: [],
        actual_citation: { asset_id: "a1", logical_key: "spec-A.md", version: 2, version_label: "v2", source: "job_shared_asset", source_id: "r2", citations: [] },
        catalog_latest: { asset_id: "a1", logical_key: "spec-A.md", current_version: 3, newer_than_expected: true },
        baseline_status: "matched",
        baseline_reason: "结果引用 spec-A.md 的 v2。",
        delivery_verdict: "insufficient_evidence",
        verdict_reason: "缺少独立判据复核结果。",
        verdict_sources: [],
        period_compliant: false,
        needs_human_reason: null,
        latest_job_id: "j2",
        latest_job_status: "succeeded",
        automation_origin: null,
      },
      {
        canvas_id: "c-3",
        project_id: PROJECT_ID,
        project_name: "Alpha",
        title: "v2 同版但独立复核有反证",
        canvas_status: "active",
        created_at: "2026-12-19T08:20:00Z",
        delivery_batch: "2026-W51",
        check_item_key: "sec-3",
        expected_baseline: { declared: true, target_asset_id: "a1", object_key: "spec-A.md", target_version: "v2", source: "task_contract_delivery" },
        declared_baseline: null,
        context_asset_bindings: [],
        actual_citation: { asset_id: "a1", logical_key: "spec-A.md", version: 2, version_label: "v2", source: "report_citation", source_id: "r3", citations: [] },
        catalog_latest: { asset_id: "a1", logical_key: "spec-A.md", current_version: 3, newer_than_expected: true },
        baseline_status: "matched",
        baseline_reason: "结果引用 spec-A.md 的 v2。",
        delivery_verdict: "not_satisfied",
        verdict_reason: "独立复核给出反证。",
        verdict_sources: [{ kind: "goal_review", id: "gr3", label: "独立判据评审", status: "contradicted" }],
        period_compliant: false,
        needs_human_reason: null,
        latest_job_id: "j3",
        latest_job_status: "succeeded",
        automation_origin: null,
      },
    ],
    truncated: false,
    ...overrides,
  };
}

test("交付核对面板正交展示三类判据、目录新版提示、共同阻塞恢复分层，并在 403 时清空受限内容", async () => {
  const { container, root, cleanup } = await setupDom();
  const originalFetch = globalThis.fetch;
  let nextStatus = 200;
  let callCount = 0;

  globalThis.fetch = (async () => {
    callCount++;
    if (nextStatus === 500) {
      return new Response(JSON.stringify({ error: "模拟刷新超时" }), { status: 500 });
    }
    if (nextStatus === 403) {
      return new Response(JSON.stringify({ error: "token 仅限其他项目" }), { status: 403 });
    }
    return new Response(JSON.stringify(makeSyntheticSummary()), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectDeliverySummaryPanel, { projectId: PROJECT_ID }),
        ),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    assert.ok(callCount >= 1);
    assert.match(text, /材料：符合基线/);
    assert.match(text, /判据：已验收/);
    assert.match(text, /判据：证据不足/);
    assert.match(text, /判据：不满足/);
    assert.match(text, /当前目录 v3（高于本期基线，不改写本期达标判定）/);
    assert.match(text, /平台服务已恢复/);
    assert.match(text, /仍受阻任务（1）/);
    assert.match(text, /平台恢复后已恢复推进（1）/);
    assert.match(text, /滞留待人工处理任务/);
    assert.match(text, /已恢复推进任务/);

    // Refresh failure preserves prior valid data and shows error banner!
    nextStatus = 500;
    const refreshBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("刷新"));
    assert.ok(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    assert.match(container.textContent ?? "", /刷新失败，已保留上一份有效核对结果/);
    assert.match(container.textContent ?? "", /v2 达标且独立验收通过/);

    // 403 access revoked immediately clears sensitive content!
    nextStatus = 403;
    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("重新刷新"));
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.click();
    });
    assert.match(container.textContent ?? "", /无权查看交付核对摘要/);
    assert.doesNotMatch(container.textContent ?? "", /v2 达标且独立验收通过/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("交付核对面板在缺少 assets:read / findings:read 时显式提示来源权限不足，不暗示记录不存在", async () => {
  const { container, root, cleanup } = await setupDom();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify(
        makeSyntheticSummary({
          source_access: {
            assets_readable: false,
            findings_readable: false,
            platform_ops_readable: false,
          },
          shared_blockers: [],
          items: [
            {
              ...makeSyntheticSummary().items[1],
              actual_citation: { asset_id: null, logical_key: null, version: null, version_label: null, source: null, source_id: null, citations: [] },
              catalog_latest: { asset_id: null, logical_key: null, current_version: null, newer_than_expected: false },
              baseline_status: "unverified_missing_version",
              baseline_reason: "当前凭据缺少 assets:read 权限，未读取共享资产与版本引用，保持未核实（不表示引用或资产不存在）。",
            },
          ],
        }),
      ),
      { status: 200 },
    )) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectDeliverySummaryPanel, { projectId: PROJECT_ID }),
        ),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    const text = container.textContent ?? "";
    assert.match(text, /当前凭据未覆盖以下来源权限/);
    assert.match(text, /assets:read/);
    assert.match(text, /findings:read/);
    assert.match(text, /未获 assets:read 授权（未核对）/);
    assert.match(text, /未获 assets:read 授权（未读取目录）/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("交付核对面板不暴露前端自动触发规则配置入口，空态仅引导前往任务工作台", async () => {
  const { container, root, cleanup } = await setupDom();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify(
        makeSyntheticSummary({
          counts: {
            total_tasks: 0,
            period_compliant: 0,
            baseline_matched: 0,
            baseline_version_mismatch: 0,
            baseline_object_mismatch: 0,
            baseline_unverified_missing_version: 0,
            baseline_unverified_missing_baseline: 0,
            verdict_accepted: 0,
            verdict_insufficient_evidence: 0,
            verdict_not_satisfied: 0,
            verdict_needs_human: 0,
            verdict_in_progress: 0,
            shared_blocker_still_blocked_tasks: 0,
          },
          available_batches: [],
          shared_blockers: [],
          items: [],
        }),
      ),
      { status: 200 },
    )) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectDeliverySummaryPanel, { projectId: PROJECT_ID }),
        ),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    assert.doesNotMatch(text, /管理自动触发规则|配置自动触发规则/);
    const links = [...container.querySelectorAll<HTMLAnchorElement>("a")];
    assert.equal(links.some((a) => a.getAttribute("href")?.includes("view=automation")), false);
    const tasksLink = links.find((a) => a.textContent?.includes("前往任务工作台"));
    assert.ok(tasksLink);
    assert.equal(tasksLink.getAttribute("href"), `/projects/${PROJECT_ID}/tasks`);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

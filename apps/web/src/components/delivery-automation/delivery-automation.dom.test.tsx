import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import type { DeliverySummaryResponse } from "@deepsonar/shared-types";
import { ConfirmDialogProvider } from "../ConfirmDialog";
import { ProjectDeliverySummaryPanel } from "./ProjectDeliverySummaryPanel";
import { ProjectAutomationRuleForm } from "./ProjectAutomationRuleForm";
import { RuleFiles } from "./RuleFiles";
import { activeFilter, eventText, fileEvent, initEditor, nextTime, readTime, ruleBody, scheduleText, visualCron } from "./rule-editor";
import { ProjectAutomationPanel } from "./ProjectAutomationPanel";
import type { AutomationReceiptItem, AutomationRuleItem } from "../../delivery-automation-api";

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

test("自动触发规则面板支持列表展示、启停切换、手动放行重跑与回执展示", async () => {
  const { dom, container, root, cleanup } = await setupDom();
  const originalFetch = globalThis.fetch;

  const rules: AutomationRuleItem[] = [
    {
      id: "22222222-2222-4222-8222-222222222222",
      project_id: PROJECT_ID,
      name: "每周一例行基线核对",
      description: "离线周期派单",
      enabled: true,
      trigger_kind: "schedule",
      cron_expr: "0 9 * * 1",
      timezone: "Asia/Shanghai",
      misfire_grace_seconds: 300,
      next_fire_at: "2026-12-21T01:00:00Z",
      last_evaluated_slot_at: "2026-12-14T01:00:00Z",
      event_type: null,
      event_filter: {},
      work_dedupe_mode: "shared_delivery_unit",
      allow_automation_chain: false,
      max_chain_depth: 3,
      max_dispatches_per_window: 20,
      dispatch_window_seconds: 86400,
      precondition: null,
      template: {
        title_template: "周一核对",
        content_template: "只读核对",
        task_contract: {
          schema_version: 1,
          template_id: "whitebox",
          template_version: 1,
          targets: ["spec.md"],
          scope: ["只读"],
          exclusions: [],
          acceptance: ["通过评审"],
          evidence: ["引用"],
          stop_conditions: [],
          cleanup: [],
          materials: [],
          hypotheses: [],
          allowed_actions: ["read"],
          required_actions: ["read"],
          forbidden_actions: ["write"],
          credential_refs: [],
          prerequisites: [],
        },
      },
      created_by: "admin",
      updated_by: "admin",
      created_at: "2026-12-19T01:00:00Z",
      updated_at: "2026-12-19T01:00:00Z",
      stats: { created: 2, deduplicated: 1, skipped: 0, blocked: 0, last_receipt_at: "2026-12-19T09:00:00Z" },
    },
  ];
  const receipts: AutomationReceiptItem[] = [
    {
      id: "33333333-3333-4333-8333-333333333333",
      project_id: PROJECT_ID,
      rule_id: rules[0].id,
      rule_name_snapshot: rules[0].name,
      trigger_kind: "schedule",
      outcome: "deduplicated",
      reason_code: "duplicate_shared_delivery_unit",
      reason_detail: "同交付单元已由事件规则建单，复用原任务。",
      schedule_slot: "2026-12-21T01:00:00Z",
      source_event_key: null,
      delivery_batch: "2026-W51",
      object_key: "spec.md",
      target_asset_id: null,
      target_version: "v2",
      check_item_key: "sec-check",
      work_dedupe_key: "k",
      manual_override_seq: 0,
      manual_override_reason: null,
      triggered_by: "scheduler",
      root_trigger_id: "33333333-3333-4333-8333-333333333333",
      parent_receipt_id: null,
      trigger_depth: 0,
      ancestor_rule_ids: [rules[0].id],
      canvas_id: "c-reused",
      job_id: "j-reused",
      reused_receipt_id: null,
      source_payload_json: {},
      created_at: "2026-12-19T09:00:00Z",
    },
  ];

  let patchCalled = false;
  let manualTriggerCalled = false;

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/automation-rules") && url.endsWith("/trigger") && method === "POST") {
      manualTriggerCalled = true;
      return new Response(
        JSON.stringify({
          receipt: { ...receipts[0], id: "44444444-4444-4444-8444-444444444444", trigger_kind: "manual_override", outcome: "created", manual_override_seq: 1, manual_override_reason: "人工复核重跑" },
          canvas_id: "c-manual",
          job_id: "j-manual",
          idempotent_replay: false,
        }),
        { status: 201 },
      );
    }
    if (url.includes("/automation-rules/") && method === "PATCH") {
      patchCalled = true;
      rules[0] = { ...rules[0], enabled: !rules[0].enabled };
      return new Response(JSON.stringify(rules[0]), { status: 200 });
    }
    if (url.includes("/automation-rules") && method === "GET") {
      return new Response(JSON.stringify({ items: rules }), { status: 200 });
    }
    if (url.includes("/automation-receipts") && method === "GET") {
      return new Response(JSON.stringify({ items: receipts, truncated: false }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(
            ConfirmDialogProvider,
            null,
            createElement(ProjectAutomationPanel, { projectId: PROJECT_ID, projectActive: true }),
          ),
        ),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    assert.match(text, /每周一例行基线核对/);
    assert.match(text, /跨规则同交付单元去重/);
    assert.match(text, /禁止自动级联/);
    assert.match(text, /去重复用/);
    assert.match(text, /查看复用任务/);

    // Toggle rule disable.
    const disableBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "停用");
    assert.ok(disableBtn);
    await act(async () => {
      disableBtn.click();
    });
    assert.equal(patchCalled, true);

    // Inspect receipts without triggering a manual dispatch.
    const inspect = [...container.querySelectorAll("button")].find(b => b.textContent === "查看记录")!;
    await act(async () => { inspect.click(); });
    assert.equal(manualTriggerCalled, false);
    assert.match(container.textContent!, /累计已创建 2/);
    // Open manual override panel, fill reason, submit.
    const manualBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("手动放行"));
    assert.ok(manualBtn);
    await act(async () => {
      manualBtn.click();
    });
    const reasonInput = container.querySelector<HTMLInputElement>(`#da-manual-reason-${rules[0].id}`);
    assert.ok(reasonInput);
    const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeSetter.call(reasonInput, "平台瞬态故障后人工复核重跑");
      reasonInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      reasonInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const confirmManualBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("确认放行重跑"));
    assert.ok(confirmManualBtn);
    await act(async () => {
      confirmManualBtn.click();
    });
    assert.equal(manualTriggerCalled, true);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("新建保留原有时间、契约、权限和配额默认值，事件切换不提交隐藏条件", () => {
  const d = initEditor();
  d.name = "  周一  ";
  assert.deepEqual(ruleBody(d), {
    name: "周一", description: "", enabled: true, trigger_kind: "schedule",
    cron_expr: "0 9 * * 1", timezone: "Asia/Shanghai", misfire_grace_seconds: 300,
    event_filter: {}, precondition: null, work_dedupe_mode: "per_rule",
    allow_automation_chain: false, max_chain_depth: 3, max_dispatches_per_window: 20,
    dispatch_window_seconds: 86400,
    template: {
      title_template: "周期核对：{{delivery_batch}} {{object_key}} {{target_version}}",
      content_template: "按预授权模板执行只读基线核对并输出可追溯证据。",
      allow_egress: false, delivery_defaults: { delivery_batch_mode: "iso_week" },
      task_contract: {
        schema_version: 1, template_id: "whitebox", template_version: 1,
        objective: "核对指定基线版本的材料完整性与风险状态", targets: ["project-baseline"],
        scope: ["只读交付核对"], exclusions: [], acceptance: ["输出带引用版本的只读核对证据与独立复核结论"],
        evidence: ["引用共享资产版本与核对记录"], stop_conditions: ["遇到权限或前置缺失立即停止"],
        cleanup: [], materials: [], hypotheses: [], allowed_actions: ["read"], required_actions: ["read"],
        forbidden_actions: ["write"], credential_refs: [], prerequisites: [],
      },
    },
  });
  d.kind = "event";
  d.eventDrafts[fileEvent] = { scope: "exact", filter: { object_key: "spec", logical_key_prefix: "release/" } };
  assert.deepEqual(activeFilter(d), { object_key: "spec" });
  d.event = "project_task.blocked";
  assert.deepEqual(ruleBody(d).event_filter, {});
  assert.equal("cron_expr" in ruleBody(d), false);
  d.event = "project_task.converged";
  assert.equal(ruleBody(d).event_type, "project_task.converged");
  d.event = fileEvent;
  assert.deepEqual(ruleBody(d).event_filter, { object_key: "spec" });
  d.pre = "required_shared_assets";
  d.keys = ["a,b", "other"];
  assert.deepEqual(ruleBody(d).precondition, { kind: d.pre, logical_keys: d.keys, asset_ids: [] });
  d.pre = "external_probe";
  d.probe = "release.ready";
  assert.deepEqual(ruleBody(d).precondition, { kind: d.pre, probe_key: d.probe, timeout_ms: 3000 });
});

function storedRule(): AutomationRuleItem {
  const template = initEditor().template;
  return {
    id: "rule", project_id: PROJECT_ID, name: "原规则", description: "说明", enabled: false,
    trigger_kind: "schedule", cron_expr: "*/15 0-10 * * 2,4", timezone: "Asia/Tokyo",
    next_fire_at: "2026-12-28T01:00:00Z", last_evaluated_slot_at: null, misfire_grace_seconds: 37,
    event_type: null, event_filter: {}, work_dedupe_mode: "shared_delivery_unit",
    allow_automation_chain: false, max_chain_depth: 7, max_dispatches_per_window: 24,
    dispatch_window_seconds: 7200,
    precondition: { kind: "external_probe", probe_key: "spec.ready", timeout_ms: 1425 },
    template: { ...template, environment: { software: "fixture" }, allow_egress: true,
      task_contract: { ...template.task_contract, targets: ["a,b"], acceptance: ["line 1\nline 2"] },
      delivery_defaults: { delivery_batch_mode: "static", delivery_batch: "A", target_asset_id: PROJECT_ID } },
    created_at: "", updated_at: "", created_by: null, updated_by: null,
    stats: { created: 0, deduplicated: 0, skipped: 0, blocked: 0, last_receipt_at: null },
  };
}

test("只改名称不会重算触发时间，旧规则保留非默认窗口、复合条件和未展示的契约字段", () => {
  const original = storedRule();
  const edit = initEditor(original);
  assert.ok(edit.custom);
  assert.equal(readTime(edit.cron), null);
  assert.match(scheduleText(edit.cron, edit.zone), /自定义时间.*Asia\/Tokyo/);
  assert.equal(nextTime(original), null);
  assert.match(nextTime({ ...original, enabled: true })!, /10:00/);
  assert.equal(scheduleText("15 8 * * 1-5", "Asia/Shanghai"), "周一至周五 08:15（北京时间）");
  assert.deepEqual(ruleBody({ ...edit, name: "新名称" }, original), { name: "新名称" });
  assert.deepEqual(ruleBody({ ...edit, probe: "asset.check" }, original), {
    precondition: { kind: "external_probe", probe_key: "asset.check", timeout_ms: 1425 },
  });
  const changed = ruleBody({ ...edit, template: { ...edit.template, title_template: "新标题" } }, original);
  assert.deepEqual(changed, { template: { ...original.template, title_template: "新标题" } });
  const event: AutomationRuleItem = { ...original, trigger_kind: "event", event_type: fileEvent,
    event_filter: { object_key: "spec", asset_id: PROJECT_ID, delivery_batch: "Q4", check_item_key: "docs", logical_key_prefix: "s" },
    precondition: { kind: "required_shared_assets", asset_ids: [PROJECT_ID], logical_keys: [] } };
  const draft = initEditor(event);
  assert.deepEqual(activeFilter(draft), event.event_filter);
  assert.deepEqual(ruleBody({ ...draft, name: "新名称" }, event), { name: "新名称" });
  assert.match(eventText(fileEvent, activeFilter(draft)), /spec.*Q4.*docs/);
  assert.deepEqual(ruleBody({ ...draft, keys: ["added"] }, event).precondition,
    { kind: "required_shared_assets", logical_keys: ["added"], asset_ids: [PROJECT_ID] });
});

test("每小时、每半天与自定义 Cron 的预览、编辑回填、提交一致", () => {
  assert.equal(visualCron("hourly", "09:05", "1"), "5 * * * *");
  assert.equal(visualCron("halfday", "23:59", "1"), "59 11,23 * * *");
  assert.equal(visualCron("weekly", "08:00", "3"), "0 8 * * 3");
  assert.equal(visualCron("1-5", "10:30", "1"), "30 10 * * 1-5");
  for (const [expr, mode, expected] of [
    ["0 * * * *", "hourly", "每小时 整点"],
    ["45 * * * *", "hourly", "每小时 第 45 分钟"],
    ["0 */12 * * *", "halfday", "每半天 00:00、12:00"],
    ["15 8/12 * * *", "halfday", "每半天 08:15、20:15"],
    ["59 11,23 * * *", "halfday", "每半天 11:59、23:59"],
  ]) {
    assert.equal(readTime(expr)?.mode, mode);
    assert.equal(scheduleText(expr, "UTC"), expected + "（协调世界时）");
    const original = { ...storedRule(), cron_expr: expr };
    const edit = initEditor(original);
    assert.equal(edit.custom, false);
    assert.deepEqual(ruleBody({ ...edit, name: "仅重命名" }, original), { name: "仅重命名" });
  }
  for (const expr of ["0 * * * 1-5", "0 8,19 * * *", "0 8,20 * * 1", "*/30 * * * *", "0 12/12 * * *"]) {
    const d = initEditor({ ...storedRule(), cron_expr: expr });
    assert.equal(d.custom, true);
    assert.equal(ruleBody(d).cron_expr, expr);
  }
});

test("规则预览和变量插入无写入，保存失败保留输入，切换事件和取消不提交", async () => {
  const { root, container, dom, cleanup } = await setupDom();
  const writes: unknown[] = [];
  let cancelled = false;
  try {
    await act(async () => root.render(createElement(ProjectAutomationRuleForm, {
      projectId: PROJECT_ID, submitting: false, onCancel: () => { cancelled = true; },
      onSubmit: async body => { writes.push(body); throw new Error("保存错误"); },
    })));
    const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
    const click = async (el: HTMLElement) => act(async () => { el.click(); });
    await click(button("使用建议名称"));
    await click(button("每小时整点"));
    assert.match(container.querySelector("aside")!.textContent!, /每小时 整点/);
    await click(button("每半天 09:00、21:00"));
    assert.match(container.querySelector("aside")!.textContent!, /每半天 09:00、21:00/);
    await click(button("自定义 Cron"));
    assert.equal(container.querySelector<HTMLInputElement>('input[title="请填写五段 Cron 表达式"]')?.value, "0 9,21 * * *");
    await click(button("每天 08:00"));
    assert.match(container.querySelector("aside")!.textContent!, /每天 08:00/);
    await click(container.querySelector<HTMLInputElement>('input[value="event"]')!);
    assert.match(container.textContent!, /任何共享文件/);
    await click(container.querySelector<HTMLInputElement>('input[value="schedule"]')!);
    const title = container.querySelector<HTMLTextAreaElement>("textarea[rows='1']")!;
    title.setSelectionRange(0, 0);
    await click(button("插入变量"));
    await click(button("当前规则"));
    assert.ok(title.value.startsWith("{{rule_name}}"));
    assert.equal(writes.length, 0);
    await act(async () => { container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
    assert.equal(writes.length, 1);
    assert.match(container.textContent!, /保存错误/);
    assert.ok(title.value.startsWith("{{rule_name}}"));
    await click(button("取消编辑"));
    assert.equal(cancelled, true);
    assert.equal(writes.length, 1);
  } finally { await cleanup(); }
});

test("共享文件按项目分页，使用逻辑标识，跨页保留选择，无权限时可手填", async () => {
  const { root, container, cleanup } = await setupDom();
  const originalFetch = globalThis.fetch;
  const selected: string[][] = [];
  const calls: string[] = [];
  const render = (projectId: string, keys: string[]) => root.render(createElement(RuleFiles, {
    projectId, keys, multiple: true, onChange: next => selected.push(next),
  }));
  const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
  globalThis.fetch = (async input => {
    const url = String(input);
    calls.push(url);
    if (url.includes("denied")) return new Response("{}", { status: 403 });
    const start = Number(new URL(url, "http://127.0.0.1").searchParams.get("offset"));
    return Response.json({ result_revision: "a".repeat(64),
      items: Array.from({ length: 12 }, (_, i) => ({ logical_key: "spec/" + (start + i), current_version: 9, id: String(i) })) });
  }) as typeof fetch;
  try {
    await act(async () => render(PROJECT_ID, []));
    await tick();
    const pick = async () => act(async () => { container.querySelector<HTMLButtonElement>(".ar-files button")!.click(); });
    await pick();
    assert.deepEqual(selected[0], ["spec/0"]);
    await act(async () => render(PROJECT_ID, selected[0]));
    await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === "下一页")!.click(); });
    await tick();
    await pick();
    assert.deepEqual(selected[1], ["spec/0", "spec/12"]);
    assert.match(calls[1], /offset=12/);
    await act(async () => render("denied", selected[1]));
    await tick();
    assert.match(container.textContent!, /无权/);
    assert.match(container.textContent!, /spec\/12/);
    assert.ok(container.querySelector('input[type="search"]'));
  } finally { globalThis.fetch = originalFetch; await cleanup(); }
});

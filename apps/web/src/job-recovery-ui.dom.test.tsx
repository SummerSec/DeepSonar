import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { act } from "react";
import { JSDOM } from "jsdom";
import { api, type JobDetail } from "./api";
import { ApiRequestError } from "./login-error";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";

test("JobDetail recovery uses current actions and permission, with collapsed diagnostics", async context => {
  const hooks = registerHooks({ load(url, options, nextLoad) {
    // The browser terminal cannot be mounted for these ended Jobs.
    if (url.endsWith("/TerminalPanel.tsx")) return { format: "module", source: "export function TerminalPanel() { return null; }", shortCircuit: true };
    if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
    return nextLoad(url, options);
  } });
  context.after(() => hooks.deregister());
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import("react-dom/client");
  const { JobDetailPanel } = await import("./JobDetailPanel");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const original = { ...api };
  let scopes = ["jobs:read", "jobs:control"], authError = false, jobError = false, calls = 0;
  const detail: JobDetail = {
    job: { id: "ended", project_id: "project", canvas_id: "canvas", type: "audit", status: "timeout", error: "超时（Reaper 判定）",
      started_at: null, finished_at: null, payload_json: {}, agent_snapshot_json: {},
      execution_state: { authority: "scheduler", status: "timeout", allowed_actions: ["inspect_state"], blocker: "execution_inactive" } },
    events: [], findings: [], attempts: [], effects: [],
    effect_reconciliation: { blocking_effects: [], usage_awaiting_verification: [] },
    broadcasts: [], usage: [], missing_modules: [],
    dispatched_prompt: null, context_diagnostics: null, human_request: null,
  };
  Object.assign(api, {
    credentials: async () => [], authMe: async () => {
      if (authError) throw new Error("403");
      return { authenticated: true, auth_required: true, actor: { role: "operator", scopes } };
    },
    job: async () => { if (jobError) throw new Error("读取失败"); return detail; },
    jobEvidence: async () => { throw new Error("404"); }, jobSession: async () => { throw new Error("404"); },
    jobStreamPage: async () => ({ items: [], has_more: false, next_cursor: null }),
    jobEventsPage: async () => ({ items: [], has_more: false, next_cursor: null }),
    resumeJob: async () => { calls++; return {}; }, rerunJobCurrent: async () => { calls++; return {}; },
  });
  const render = (jobId: string) => act(async () => root.render(<ConfirmDialogProvider><JobDetailPanel jobId={jobId} onClose={() => {}} /></ConfirmDialogProvider>));
  const mount = async (jobId = "ended") => {
    await act(async () => root.render(null));
    await render(jobId);
  };
  const recoveryButtons = () => [...dom.window.document.querySelectorAll("button")]
    .filter(button => /重新执行|快照重跑|配置重跑/.test(button.textContent ?? ""));
  const recoverySummary = () => dom.window.document.querySelector('[aria-label="恢复说明"]')?.textContent ?? "";
  try {
    await context.test("settled timeout has one conclusion and no invented recovery action", async () => {
      await mount();
      const panel = dom.window.document.querySelector('[aria-label="修复反馈"]')!;
      assert.match(panel.firstElementChild!.textContent!, /因超时结束/);
      assert.equal(panel.querySelector("details")?.open, false);
      assert.equal(panel.querySelector("summary")?.textContent, "技术诊断（维护者）");
      assert.doesNotMatch(panel.textContent!, /未从当前错误解析|没有结构化期望/);
      assert.equal(recoveryButtons().length, 0);
      assert.equal(dom.window.document.querySelector('[aria-label="待办动作"]'), null);
    });
    await context.test("执行账本和设备诊断逐次显示失败原因和重跑方式，不复读原文或把成功当失败", async t => {
      const attempts = [
        { attempt_no: 5, failure_reason: null, recovery: null },
        { attempt_no: 4, failure_reason: "egress_port_conflict", recovery: "manual_rerun" },
        { attempt_no: 3, failure_reason: "sandbox_start_failed", recovery: "unknown" },
        { attempt_no: 2, failure_reason: "provision_retry", recovery: "auto_provision_retry" },
        { attempt_no: 1, failure_reason: "other", recovery: "none" },
      ] as const;
      const record: JobDetail = {
        ...detail, job: { ...detail.job },
        attempts: attempts.map(row => ({ ...row, id: String(row.attempt_no), status: row.recovery ? "failed" : "succeeded",
          phase: "terminal", replay_policy: "never", cancel_requested: false, sandbox_id: null, session_id: null,
          error: "PRIVATE_DETAIL", started_at: null, finished_at: null, created_at: "", updated_at: "" })),
        device_binding: {
          state: "not_declared", reason: "未声明设备需求", role_matched: false, canvas_requirement: null, snapshot_requirement: null,
          attempts: attempts.map(row => ({ ...row, attempt_id: String(row.attempt_no), state: "not_declared", reason: "未声明设备需求" })),
          leases: [], lease_count: 0, leases_truncated: false, attempts_truncated: false,
        },
      };
      t.mock.method(api, "job", async () => record);
      await mount();
      const document = dom.window.document;
      const ledger = document.querySelector('[aria-label="失败执行记录"]');
      const devices = [...document.querySelectorAll("details")].find(element => element.querySelector("summary")?.textContent?.startsWith("设备绑定"));
      assert.ok(ledger && devices);
      for (const section of [ledger, devices]) {
        const rows = [...section.querySelectorAll("li")].map(row => row.textContent).filter(text => text?.includes("失败原因"));
        assert.equal(rows.length, 4);
        assert.match(rows[0]!, /第 4 次执行.*出站端口冲突.*人工重跑/);
        assert.match(rows[1]!, /第 3 次执行.*沙箱启动失败.*恢复方式未确认/);
        assert.match(rows[2]!, /第 2 次执行.*运行环境准备失败.*自动重试/);
        assert.match(rows[3]!, /第 1 次执行.*现有记录未确认具体原因.*尚未记录到后续执行/);
        assert.doesNotMatch(section.textContent!, /其他原因|尚未重试|PRIVATE_DETAIL|egress_port_conflict|manual_rerun/);
      }
      // 历史响应可能没有分类，或携带当前版本不认识的分类。两者都不能显示原文。
      for (const failure_reason of [null, "PRIVATE_LEGACY_CODE"]) {
        Object.assign(record.attempts[4], { failure_reason });
        Object.assign(record.device_binding!.attempts[4], { failure_reason });
        await mount();
        const missing = [...document.querySelectorAll("li")].filter(row => row.textContent?.includes("第 1 次执行"));
        assert.equal(missing.length, 2);
        for (const row of missing) {
          assert.match(row.textContent!, /现有记录未确认具体原因.*尚未记录到后续执行/);
          assert.doesNotMatch(row.innerHTML, /PRIVATE_|人工重跑|自动重试/);
        }
      }
      record.job.status = "failed";
      record.attempts.shift();
      record.attempts[0].recovery = "none";
      await mount();
      assert.match(recoverySummary(), /出站端口冲突/);
      assert.doesNotMatch(recoverySummary(), /不足以确认具体原因/);
    });
    await context.test("每次执行同时保留设备分档证据和恢复方式，没有租约不推断申请失败", async t => {
      const rows = [
        ["acquire_failed", "设备服务暂不可用，未取得租约。", "device_not_available", "manual_rerun", "设备暂不可用", "人工重跑"],
        ["lease_unrecorded", "缺少租约记录，无法确认是否申请。", "task_contract_blocked", "none", "任务条件未满足", "尚未记录到后续执行"],
        ["not_applying", "本次运行的角色不在设备需求范围内。", "reaper_inflight_tool_stalled", "unknown", "工具执行长时间没有进展", "恢复方式未确认"],
        ["attempted_no_lease", "还没有租约记录，申请进度未确认。", "provision_admission_deferred", "auto_provision_retry", "沙箱创建暂缓", "自动重试"],
        ["lease_recorded_unverified", "有一条租约，尚无连接结果。", "pi_stream_truncated", "auto_retry", "模型响应中断", "自动重试"],
        ["lease_unrecorded", "未记录租约。", "deterministic_verify_fallback", "auto_retry", "自动验证未得出结论", "自动转为常规验证"],
        ["lease_unrecorded", "未记录租约。", "deterministic_verify_fallback", "unknown", "自动验证未得出结论", "恢复方式未确认"],
      ] as const;
      const record: JobDetail = { ...detail, device_binding: {
        state: "acquire_failed", reason: rows[0][1], snapshot_requirement: { transport: "hdc" }, canvas_requirement: null,
        role_matched: true, leases: [], lease_count: 0, leases_truncated: false, attempts_truncated: false,
        attempts: rows.map(([state, reason, failure_reason, recovery], index) => ({
          state, reason, failure_reason, recovery, attempt_id: String(index), attempt_no: rows.length - index, error: "PRIVATE_DEVICE_ERROR",
        })),
      } };
      t.mock.method(api, "job", async () => record);
      await mount();
      const devices = [...dom.window.document.querySelectorAll("details")].find(node => node.querySelector("summary")?.textContent?.startsWith("设备绑定"));
      assert.ok(devices);
      const items = devices.querySelectorAll("li");
      assert.equal(items.length, rows.length);
      rows.forEach(([state, reason, , , failure, recovery], index) => {
        const item = items[index]!;
        assert.equal(item.querySelector("p")?.textContent, reason, state);
        assert.ok(item.textContent?.includes(`失败原因：${failure} · ${recovery}`), state);
        if (state !== "acquire_failed") assert.doesNotMatch(item.textContent!, /租约申请失败/);
        if (recovery === "恢复方式未确认") assert.doesNotMatch(item.textContent!, /转为常规验证/);
      });
      assert.doesNotMatch(devices.innerHTML, /PRIVATE_|device_not_available|retry_scheduled|连接失败|连接成功/);
    });
    await context.test("an allowed recovery remains available even without a diagnostic signal", async () => {
      detail.job.execution_state!.allowed_actions = ["request_recovery"];
      await mount();
      assert.match(recoverySummary(), /可申请恢复.*重新核对/);
      assert.ok(recoveryButtons().length > 0);
      const button = recoveryButtons().find(item => item.textContent === "使用原配置重新执行")!;
      await act(async () => button.click());
      assert.equal(calls, 0);
      const confirm = [...dom.window.document.querySelectorAll('[role="alertdialog"] button')].find(item => item.textContent === "旧快照重跑") as HTMLButtonElement;
      assert.ok(confirm);
      await act(async () => confirm.click());
      assert.equal(calls, 1);
    });
    await context.test("viewer and permission read failures cannot offer recovery", async () => {
      scopes = ["jobs:read"]; await mount(); assert.equal(recoveryButtons().length, 0);
      assert.match(recoverySummary(), /未确认.*操作权限/);
      authError = true; await mount(); assert.equal(recoveryButtons().length, 0);
      assert.doesNotMatch(recoverySummary(), /可申请恢复/);
      authError = false;
    });
    await context.test("#1822 只读说明限定当前执行的进展，不从历史错误推断恢复资格", async t => {
      const progress = (attempt_id: string, message: string) => ({
        id: attempt_id, attempt_id, type: "progress", payload_json: { message, summary: "非展示字段" }, job_seq: 1, created_at: "2026-01-01T00:00:00Z",
      });
      const record: JobDetail = {
        ...detail, job: { ...detail.job, status: "orphan", error: "503 retry", execution_state: null },
        attempts: [{ id: "new", attempt_no: 2 }, { id: "old", attempt_no: 1 }] as JobDetail["attempts"],
        events: [progress("new", "已整理两份文档"), progress("old", "上次进展")],
      };
      const before = calls;
      t.mock.method(api, "job", async () => record);
      await mount();
      assert.match(recoverySummary(), /失联/);
      assert.match(recoverySummary(), /最近可见进展/);
      assert.doesNotMatch(recoverySummary(), /已整理两份文档/);
      assert.match(recoverySummary(), /缺少.*调度器/);
      assert.doesNotMatch(recoverySummary(), /上次进展|非展示字段|503|可申请恢复/);
      record.job.status = "failed";
      Object.assign(record.attempts[0], { outcome_json: { reason: "provision_timeout" } });
      record.job.execution_state = { authority: "scheduler", status: "failed", allowed_actions: ["inspect_state"], blocker: "repair_budget_exhausted" };
      record.events = [progress("old", "上次进展")];
      await mount();
      assert.match(recoverySummary(), /准备运行环境超时/);
      assert.match(recoverySummary(), /预算已耗尽/);
      assert.match(recoverySummary(), /未见.*进展/);
      record.job.execution_state.blocker = "REPAIR_PAUSED";
      await mount();
      assert.match(recoverySummary(), /任务已暂停/);
      record.job.status = "cancelled";
      await mount();
      assert.match(recoverySummary(), /已取消/);
      assert.doesNotMatch(recoverySummary(), /任务已暂停|可申请恢复/);
      record.job.status = "succeeded";
      await mount();
      assert.equal(recoverySummary(), "");
      assert.equal(calls, before);
    });
    await context.test("事件快速重复翻页时保留追加页，旧 Job 的恢复结果不写入当前 Job", async context => {
      type Page = Awaited<ReturnType<typeof api.jobEventsPage>>;
      const page = (item: string, cursor: string | null): Page => ({
        items: [{ id: item, job_seq: 1, type: item, payload_json: {}, created_at: "2026-01-01T00:00:00Z" }],
        after: null, next_cursor: cursor, has_more: cursor !== null, watermark: "now", live: false,
      });
      const requests: Array<{ jobId: string; after: string | null; resolve: (page: Page) => void; reject: (error: Error) => void }> = [];
      let initial = true;
      context.mock.method(api, "jobEventsPage", (jobId: string, options?: { after?: string | null }) => {
        if (jobId === "current") return Promise.resolve(page("current-event", null));
        if (initial) { initial = false; return Promise.resolve(page("initial-event", "old-cursor")); }
        return new Promise<Page>((resolve, reject) => requests.push({ jobId, after: options?.after ?? null, resolve, reject }));
      });
      const oldCursor = () => new ApiRequestError({ method: "GET", path: "/jobs/ended/events", status: 400, errorCode: "INVALID_CURSOR" });
      const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
      const openEvents = () => act(async () => [...dom.window.document.querySelectorAll<HTMLButtonElement>("nav button")].find(item => item.textContent?.startsWith("事件"))!.click());
      const body = () => dom.window.document.body.textContent ?? "";
      await mount();
      await openEvents();
      await act(async () => { const more = button("加载更多事件"); more.click(); more.click(); });
      const duplicate = requests[1];
      if (duplicate) await act(async () => duplicate.reject(oldCursor()));
      const lateRecovery = duplicate ? requests[2] : undefined;
      await act(async () => requests[0].resolve(page("appended-event", "next-cursor")));
      if (lateRecovery) await act(async () => lateRecovery.resolve(page("stale-recovery-event", "stale-cursor")));
      assert.match(body(), /appended-event/);
      assert.equal(duplicate, undefined);

      await act(async () => button("加载更多事件").click());
      await act(async () => requests[1].reject(oldCursor()));
      assert.deepEqual(requests.map(({ jobId, after }) => [jobId, after]), [["ended", "old-cursor"], ["ended", "next-cursor"], ["ended", null]]);
      await render("current");
      await openEvents();
      await act(async () => requests[2].resolve(page("stale-recovery-event", null)));
      assert.match(body(), /current-event/);
      assert.doesNotMatch(body(), /stale-recovery-event/);
    });
    await context.test("事件恢复首页失败后保留事件和筛选，可以直接重试首页", async context => {
      const afters: Array<string | null> = [];
      let failRecovery = true;
      context.mock.method(api, "jobEventsPage", async (jobId: string, options?: { after?: string | null }) => {
        assert.equal(jobId, "ended");
        afters.push(options?.after ?? null);
        if (options?.after) throw new ApiRequestError({ method: "GET", path: "/jobs/ended/events", status: 400, errorCode: "INVALID_CURSOR" });
        if (afters.length > 1 && failRecovery) throw new Error("事件首页暂不可用");
        const initial = afters.length === 1;
        const items = [{ id: initial ? "old" : "recovered", job_seq: 1, type: initial ? "match-old" : "match-recovered", payload_json: {}, created_at: "2026-01-01T00:00:00Z" }];
        if (!initial) items.push({ ...items[0], id: "unrelated", job_seq: 2, type: "ignored-by-search" });
        return { items, after: null, next_cursor: initial ? "old-cursor" : null, has_more: initial, watermark: "now", live: false };
      });
      await mount();
      await act(async () => [...dom.window.document.querySelectorAll<HTMLButtonElement>("nav button")].find(item => item.textContent?.startsWith("事件"))!.click());
      const filter = dom.window.document.querySelector<HTMLInputElement>('[aria-label="搜索事件"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(filter, "match");
        filter.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
      await act(async () => button("加载更多事件").click());
      assert.match(dom.window.document.body.textContent ?? "", /事件首页暂不可用/);
      assert.match(dom.window.document.body.textContent ?? "", /match-old/);
      assert.ok(button("重试加载事件"));
      failRecovery = false;
      await act(async () => button("重试加载事件").click());
      assert.deepEqual(afters, [null, "old-cursor", null, null]);
      assert.equal(filter.value, "match");
      assert.match(dom.window.document.body.textContent ?? "", /match-recovered/);
      assert.doesNotMatch(dom.window.document.body.textContent ?? "", /match-old|事件首页暂不可用|ignored-by-search/);
    });
    await context.test("#2100 准备阶段以详情投影展示告警，不把内核收口门当成维护者待办", async t => {
      Object.assign(dom.window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
      const now = new Date().toISOString();
      const record: JobDetail = {
        ...detail,
        job: { ...detail.job, id: "b6232df0-2e23-4f8f-8eea-e0d606702420", status: "provisioning", error: null, execution_state: {
          authority: "scheduler", status: "provisioning", blocker: "effects_require_reconciliation", allowed_actions: ["reconcile_effects"],
        } },
        attempts: [{ id: "att", attempt_no: 1, status: "active", phase: "provision.effect_pending", cancel_requested: false,
          replay_policy: "never", sandbox_id: null, session_id: null, started_at: null, finished_at: null,
          created_at: now, updated_at: now, error: null, failure_reason: null, recovery: null }],
        effects: ["provision", "shared_asset_deliver"].map(kind => ({
          id: kind, attempt_id: "att", effect_id: `${kind}:1`, effect_kind: kind, status: "effect_pending",
          effect_started_at: now, settled_at: null, error: null,
        })),
        effect_reconciliation: { blocking_effects: [], usage_awaiting_verification: [] },
      };
      t.mock.method(api, "job", async () => record);
      const showLedger = async () => {
        await mount(record.job.id);
        const result = [...dom.window.document.querySelectorAll("nav button")].find(button => button.textContent?.startsWith("结果"));
        assert.ok(result instanceof dom.window.HTMLButtonElement);
        await act(async () => result.click());
        assert.match(dom.window.document.body.textContent ?? "", /执行账本/);
      };
      const quiet = () => assert.doesNotMatch(dom.window.document.body.textContent ?? "", /未决外部操作|阻塞收口|执行状态详情（维护者）|需先对账|需要维护者检查/);
      const card = () => dom.window.document.querySelector(".task-action-card");
      const [attempt] = record.attempts;
      const [pending] = record.effects;
      const reconcile = record.job.execution_state;
      const inactive = { authority: "scheduler" as const, status: "running", blocker: "execution_inactive", allowed_actions: ["inspect_state"] };
      await showLedger();
      quiet();
      await t.test("明确无阻塞时，执行记录缺失或滞后不产生对账告警", async () => {
        for (const attempts of [[], [{ ...attempt, id: "previous", status: "failed", finished_at: now }]]) {
          record.attempts = attempts;
          await showLedger();
          quiet();
        }
      });
      record.attempts = [attempt];
      const rowId = "e45fab12-1e1a-4827-8c0d-51b9b7de0a87";
      for (const [scenario, status, kind, label] of [
        ["运行租约过期", "running", "agent_run", "Agent 运行"],
        ["准备超时", "provisioning", "provision", "沙箱准备"],
        ["取消投递", "provisioning", "shared_asset_deliver", "共享资产投递"],
        ["销毁在途", "provisioning", "sandbox_destroy", "沙箱销毁"],
      ]) {
        await t.test(`${scenario}：权威清单保留在途操作，有无执行态都能定位`, async () => {
          const effect = { ...pending, id: rowId, effect_id: `${kind}:1`, effect_kind: kind };
          record.job.status = status;
          record.attempts = [{ ...attempt, phase: status === "running" ? "agent.effect_pending" : "preparing", cancel_requested: scenario === "取消投递" }];
          record.effects = [effect];
          record.effect_reconciliation = { usage_awaiting_verification: [], blocking_effects: [{
            effect_row_id: rowId, effect_id: effect.effect_id, effect_kind: kind, status: "effect_pending",
            job_id: record.job.id, job_type: record.job.type, job_status: status, attempt_id: attempt.id,
            replay_policy: kind === "sandbox_destroy" ? "safe" : "never", ledger_settlement_status: null,
            missing_evidence: "effect_settlement_receipt", owner_role: "admin", diagnostics_path: `/jobs/${record.job.id}/recovery-diagnostics`,
            settlement_path: `/jobs/${record.job.id}/effects/${rowId}/settlement`,
          }] };
          for (const state of [status === "running" ? inactive : reconcile, null]) {
            record.job.execution_state = state;
            await showLedger();
            assert.match(card()?.textContent ?? "", /未知效果.*紧急优先.*不可撤销/s);
            assert.match(card()?.textContent ?? "", /操作 #e45fab12/);
            assert.ok(card()?.textContent?.includes(label));
            const reference = card()?.querySelector(`[title*="${rowId}"]`)?.getAttribute("title");
            assert.equal(reference, `运行 #${record.job.id} · 操作 #${rowId}`);
            assert.match(card()?.textContent ?? "", /完成后 → 待确认/);
            assert.ok(dom.window.document.querySelector('[aria-label="未决效果"]')?.textContent?.includes(`${label} · 执行中`));
            assert.ok(dom.window.document.querySelector(".rpt-effect-row.is-warn")?.textContent?.includes(label));
            assert.match(dom.window.document.body.textContent ?? "", /阻塞收口/);
            assert.doesNotMatch(dom.window.document.body.innerHTML, /execution_inactive|effects_require_reconciliation|agent_run|sandbox_destroy|shared_asset_deliver|effect_pending|provision:1/);
            assert.equal(recoveryButtons().length, 0);
          }
        });
      }
      record.job.status = "provisioning";
      record.effects = [];
      record.effect_reconciliation = { blocking_effects: [], usage_awaiting_verification: [] };
      record.job.execution_state = { ...inactive, status: "provisioning" };
      await t.test("无未决操作时仍显示最新执行的异常，不展示内部状态码", async () => {
        for (const change of [{ cancel_requested: true }, { finished_at: now }, { status: "interrupted" }, { error: "准备失败" }]) {
          record.attempts = [{ ...attempt, attempt_no: 2, ...change }, { ...attempt, id: "previous" }];
          await showLedger();
          assert.match(card()?.textContent ?? "", /平台恢复待处理/);
          assert.doesNotMatch(dom.window.document.body.innerHTML, /execution_inactive|阻塞收口|未决外部操作/);
        }
      });
      record.attempts = [attempt];
      record.job.execution_state = reconcile;
      await t.test("预算要求核实用量时保留待办，不混入阻塞清单", async () => {
        record.effect_reconciliation = { blocking_effects: [], usage_awaiting_verification: [{
          effect_row_id: rowId, effect_id: "gateway_model_request:1", effect_kind: "gateway_model_request", status: "unknown",
          job_id: record.job.id, job_type: record.job.type, job_status: record.job.status, attempt_id: attempt.id,
          replay_policy: "never", ledger_settlement_status: "unknown", missing_evidence: "job_usage_ledger_settled",
          owner_role: "platform_administrator", diagnostics_path: `/jobs/${record.job.id}/recovery-diagnostics`, settlement_path: null,
        }] };
        await showLedger();
        assert.match(card()?.textContent ?? "", /用量.*核实|核实.*用量/);
        assert.match(dom.window.document.body.textContent ?? "", /待核实用量（1 条）/);
        assert.doesNotMatch(dom.window.document.body.innerHTML, /阻塞收口|未决外部操作|gateway_model_request|effects_require_reconciliation/);
      });
      record.effects = [{ ...pending, id: "destroy", effect_id: "sandbox_destroy:1", effect_kind: "sandbox_destroy", status: "unknown" }];
      record.effect_reconciliation = { usage_awaiting_verification: [], blocking_effects: [{
        effect_row_id: "destroy", effect_id: "sandbox_destroy:1", effect_kind: "sandbox_destroy", status: "unknown",
        job_id: record.job.id, job_type: record.job.type, job_status: record.job.status, attempt_id: "att",
        replay_policy: "safe", ledger_settlement_status: null, missing_evidence: "exact_host_destroy_receipt",
        owner_role: "admin", diagnostics_path: `/jobs/${record.job.id}/recovery-diagnostics`, settlement_path: null,
      }] };
      await showLedger();
      assert.match(dom.window.document.body.textContent ?? "", /未决外部操作（1）.*阻塞收口.*沙箱销毁.*待宿主销毁回执/s);
      assert.match(dom.window.document.body.innerHTML, /重放前需核验/);
      assert.doesNotMatch(dom.window.document.body.innerHTML, /sandbox_destroy|shared_asset_deliver|effect_pending/);
      record.job.execution_state = null;
      await showLedger();
      assert.match(dom.window.document.body.textContent ?? "", /阻塞收口.*沙箱销毁/s);
      assert.doesNotMatch(dom.window.document.body.innerHTML, /sandbox_destroy|shared_asset_deliver|effect_pending/);
      const raw = record.effects[0];
      const { projectUnknownEffectAction } = await import("./task-workbench/task-actions");
      const { TaskActionCard } = await import("./task-workbench/TaskActionCard");
      await act(async () => root.render(<TaskActionCard action={projectUnknownEffectAction({
        jobId: record.job.id, effectId: raw.effect_id, effectKind: raw.effect_kind,
      })} />));
      assert.match(card()?.textContent ?? "", /沙箱销毁/);
      assert.doesNotMatch(card()?.outerHTML ?? "", /sandbox_destroy|effect:/);
    });
    await context.test("unknown effects and missing or mismatched state do not grant retry", async () => {
      scopes = ["jobs:control"];
      const blockingItem = {
        effect_row_id: "effect-1",
        effect_id: "run",
        job_id: detail.job.id,
        job_type: detail.job.type,
        job_status: detail.job.status,
        attempt_id: "att-1",
        effect_kind: "agent_run",
        status: "unknown" as const,
        replay_policy: "never",
        ledger_settlement_status: null,
        missing_evidence: "exact_host_destroy_receipt",
        owner_role: "admin" as const,
        diagnostics_path: `/jobs/${detail.job.id}/recovery-diagnostics`,
        settlement_path: `/jobs/${detail.job.id}/effects/effect-1/settlement`,
      };
      detail.effects = [{ id: "effect-1", effect_id: "run", effect_kind: "agent_run", status: "unknown" }] as JobDetail["effects"];
      detail.effect_reconciliation = { blocking_effects: [blockingItem], usage_awaiting_verification: [] };
      detail.job.execution_state!.allowed_actions = ["reconcile_effects"];
      detail.job.execution_state!.blocker = "effects_require_reconciliation";
      await mount(); assert.equal(recoveryButtons().length, 0);
      assert.match(recoverySummary(), /外部操作.*管理员.*核对/);
      assert.match(dom.window.document.querySelector('[aria-label="修复反馈"]')!.firstElementChild!.textContent!, /未核实/);
      const unresolved = detail.effects;
      detail.effects = [{ ...unresolved[0], effect_kind: "gateway_model_request", usage_awaiting_verification: true }];
      detail.effect_reconciliation = {
        blocking_effects: [],
        usage_awaiting_verification: [{
          ...blockingItem,
          effect_kind: "gateway_model_request",
          ledger_settlement_status: "unknown",
          missing_evidence: "job_usage_ledger_settled",
          owner_role: "platform_administrator",
          settlement_path: null,
        }],
      };
      await mount();
      assert.match(recoverySummary(), /模型用量待核实/);
      assert.doesNotMatch(recoverySummary(), /外部操作/);
      detail.effects = unresolved;
      detail.effect_reconciliation = { blocking_effects: [blockingItem], usage_awaiting_verification: [] };
      detail.job.execution_state!.allowed_actions = ["request_recovery"];
      await mount();
      assert.equal(recoveryButtons().length, 0, "未决操作与恢复建议不一致时不能重跑");
      detail.job.execution_state!.status = "running";
      await mount(); assert.equal(recoveryButtons().length, 0);
      assert.doesNotMatch(recoverySummary(), /可申请恢复/);
      detail.job.execution_state = null;
      await mount(); assert.equal(recoveryButtons().length, 0);
      jobError = true; await mount(); assert.equal(recoveryButtons().length, 0);
      assert.match(dom.window.document.body.textContent!, /读取失败/);
    });
    await context.test("#1624 / #1975 EffectReconciliationView uses authoritative effect_reconciliation, labels provision/shared_asset_deliver, and gates operator settlement by admin", async () => {
      const { EffectReconciliationView, effectKindLabel, missingEvidenceLabel, splitJobUnsettledEffects } = await import("./components/EffectReconciliationView");
      const { EFFECT_KINDS } = await import("@deepsonar/shared-types");
      assert.equal(EFFECT_KINDS.length, 7);
      for (const kind of EFFECT_KINDS) {
        const label = effectKindLabel(kind);
        assert.match(label, /\p{Script=Han}/u);
        assert.doesNotMatch(label, /[a-z]+_[a-z]+/i);
        assert.notEqual(label, effectKindLabel("future_effect"), kind);
      }
      assert.equal(effectKindLabel("future_effect"), "其他外部操作");
      assert.equal(effectKindLabel("sandbox_destroy"), "沙箱销毁");
      assert.equal(effectKindLabel("provision"), "沙箱准备");
      assert.equal(missingEvidenceLabel("exact_host_destroy_receipt"), "待宿主销毁回执");
      assert.equal(missingEvidenceLabel("unknown_receipt"), "待核实操作结果");
      assert.equal(effectKindLabel("shared_asset_deliver"), "共享资产投递");
      const emptySplit = splitJobUnsettledEffects({
        ...detail,
        effect_reconciliation: undefined,
      });
      assert.deepEqual(emptySplit, {
        blocking_effects: [],
        usage_awaiting_verification: [],
        projection_available: false,
      });
      jobError = false;
      detail.effect_reconciliation = undefined;
      detail.job.status = "timeout";
      detail.job.execution_state = { authority: "scheduler", status: "timeout", allowed_actions: ["request_recovery"], blocker: "execution_inactive" };
      await mount();
      assert.match(recoverySummary(), /尚未取得外部效果对账投影/);
      assert.doesNotMatch(recoverySummary(), /可申请恢复/);
      assert.equal(recoveryButtons().length, 0);
      assert.doesNotMatch(dom.window.document.body.textContent!, /旧快照重跑|当前配置重跑|使用原配置重新执行|使用当前配置重新执行/);
      detail.effect_reconciliation = { blocking_effects: [], usage_awaiting_verification: [] };
      const authoritativeSplit = splitJobUnsettledEffects({
        ...detail,
        effect_reconciliation: {
          blocking_effects: [
            {
              effect_row_id: "eff-row-block",
              effect_id: "agent_run:1",
              job_id: detail.job.id,
              job_type: detail.job.type,
              job_status: detail.job.status,
              attempt_id: "att-1",
              effect_kind: "provision",
              status: "unknown",
              replay_policy: "never",
              ledger_settlement_status: null,
              missing_evidence: "host_provision_terminal_receipt",
              owner_role: "admin",
              diagnostics_path: `/jobs/${detail.job.id}/recovery-diagnostics`,
              settlement_path: `/jobs/${detail.job.id}/effects/eff-row-block/settlement`,
            },
          ],
          usage_awaiting_verification: [
            {
              effect_row_id: "eff-row-usage",
              effect_id: "gateway_model_request:tok:103",
              job_id: detail.job.id,
              job_type: detail.job.type,
              job_status: detail.job.status,
              attempt_id: "att-1",
              effect_kind: "gateway_model_request",
              status: "unknown",
              replay_policy: "never",
              ledger_settlement_status: "unknown",
              missing_evidence: "job_usage_ledger_settled",
              owner_role: "platform_administrator",
              diagnostics_path: `/jobs/${detail.job.id}/recovery-diagnostics`,
              settlement_path: null,
            },
          ],
        },
      });
      assert.equal(authoritativeSplit.projection_available, true);
      assert.equal(authoritativeSplit.blocking_effects.length, 1);
      assert.equal(authoritativeSplit.usage_awaiting_verification.length, 1);
      assert.equal(authoritativeSplit.usage_awaiting_verification[0]?.settlement_path, null);
      assert.equal(authoritativeSplit.blocking_effects[0]?.settlement_path, "/jobs/ended/effects/eff-row-block/settlement");

      const settleCalls: Array<{ jobId: string; effectRowId: string; body: Record<string, unknown> }> = [];
      let refreshed = 0;
      api.settleJobEffect = async (jobId, effectRowId, body) => {
        settleCalls.push({ jobId, effectRowId, body });
        return {
          job_id: jobId,
          effect_id: effectRowId,
          effect_status: "settled",
          outcome: body.outcome,
          operation_id: body.operation_id,
          replayed: false,
          job_requeued: false,
          effects_replayed: false,
          usage_ledger_changed: false,
        };
      };

      // 非 admin：两者分列可见，但无管理员结清按钮
      await act(async () => {
        root.render(
          <EffectReconciliationView
            blockingEffects={authoritativeSplit.blocking_effects}
            usageAwaitingVerification={authoritativeSplit.usage_awaiting_verification}
            canAdminSettle={false}
          />,
        );
      });
      assert.match(dom.window.document.body.textContent!, /未决外部操作（1）/);
      assert.match(dom.window.document.body.textContent!, /待宿主确认沙箱创建结果/);
      assert.doesNotMatch(dom.window.document.body.textContent!, /host_provision_terminal_receipt/);
      assert.match(dom.window.document.body.textContent!, /待核实用量（1 条）/);
      assert.deepEqual([...dom.window.document.querySelectorAll(".rpt-effect-row")].map(row => row.getAttribute("title")),
        ["一次性操作 · 操作记录：eff-row-block", "一次性操作 · 操作记录：eff-row-usage"]);
      assert.doesNotMatch(dom.window.document.body.innerHTML, /agent_run|gateway_model_request/);
      assert.equal(
        [...dom.window.document.querySelectorAll("button")].filter((b) => b.textContent?.includes("人工核销")).length,
        0,
      );

      // admin：仅阻塞项出现结清按钮，待核实用量项不出现结清按钮；截断标志须显式提示
      await act(async () => {
        root.render(
          <EffectReconciliationView
            blockingEffects={authoritativeSplit.blocking_effects}
            blockingEffectsTruncated
            usageAwaitingVerification={authoritativeSplit.usage_awaiting_verification}
            usageAwaitingVerificationTruncated
            canAdminSettle
            onSettled={() => { refreshed += 1; }}
          />,
        );
      });
      assert.match(dom.window.document.body.textContent!, /未决外部操作（前 1 条）/);
      assert.match(dom.window.document.body.textContent!, /已按上限截断，请以单 Job 恢复诊断为准/);
      assert.match(dom.window.document.body.textContent!, /待核实用量（前 1 条）/);

      const toggleButtons = [...dom.window.document.querySelectorAll("button")].filter((b) =>
        b.textContent?.includes("人工核销"),
      );
      assert.equal(toggleButtons.length, 1);
      await act(async () => { toggleButtons[0]!.click(); });

      const inputs = [...dom.window.document.querySelectorAll("input")];
      assert.ok(inputs.length >= 2);
      const nativeValueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        nativeValueSetter.call(inputs[0]!, "verified container destroy receipt");
        inputs[0]!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      // 未主动选择 outcome 时，确认按钮必须保持禁用且不得提交默认结论
      const confirmBeforeSelect = [...dom.window.document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("确认提交管理员见证"),
      );
      assert.ok(confirmBeforeSelect && confirmBeforeSelect.hasAttribute("disabled"));
      assert.equal(settleCalls.length, 0);

      // 通过 SearchableSelect 主动点选 applied_run_terminated 后才允许提交
      const outcomeTrigger = dom.window.document.querySelector('button[aria-label="结清结论"]') as HTMLButtonElement | null;
      assert.ok(outcomeTrigger);
      await act(async () => { outcomeTrigger.click(); });
      const targetOption = [...dom.window.document.querySelectorAll('[role="option"]')].find((el) =>
        el.textContent?.includes("已确认运行终止"),
      ) as HTMLElement | undefined;
      assert.ok(targetOption);
      assert.doesNotMatch(dom.window.document.body.textContent!, /applied_run_terminated|not_applied|operation_id/);
      await act(async () => { targetOption.click(); });

      const confirmBtn = [...dom.window.document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("确认提交管理员见证"),
      );
      assert.ok(confirmBtn && !confirmBtn.hasAttribute("disabled"));
      await act(async () => { confirmBtn.click(); });
      assert.equal(settleCalls.length, 1);
      assert.equal(settleCalls[0]?.jobId, "ended");
      assert.equal(settleCalls[0]?.effectRowId, "eff-row-block");
      assert.equal(settleCalls[0]?.body.outcome, "applied_run_terminated");
      assert.match(dom.window.document.body.textContent!, /已记录管理员见证 · 已确认运行终止/);
      assert.equal(settleCalls[0]?.body.evidence, "verified container destroy receipt");
      assert.equal(refreshed, 1);

      // 服务端返回 403/409 时必须原地保留表单错误与输入，不伪造结清成功
      const { projectJobActions } = await import("./task-workbench/task-actions");
      const awaitingOnlyProjection = projectJobActions({
        job: { id: "ok-job", type: "audit", status: "succeeded", error: null, execution_state: null },
        effects: [
          {
            id: "eff-row-usage",
            effect_id: "gateway_model_request:tok-1:103",
            effect_kind: "gateway_model_request",
            status: "unknown",
            usage_awaiting_verification: true,
          },
        ],
      });
      assert.equal(awaitingOnlyProjection.repair, null, "仅含待核实用量的成功 Job 不得误报需要确认横幅");
      assert.equal(awaitingOnlyProjection.actions.length, 0);

      api.settleJobEffect = async () => {
        throw new Error("OPERATOR_SETTLEMENT_FORBIDDEN");
      };
      await act(async () => {
        root.render(
          <EffectReconciliationView
            blockingEffects={authoritativeSplit.blocking_effects}
            usageAwaitingVerification={[]}
            canAdminSettle
            onSettled={() => { refreshed += 1; }}
          />,
        );
      });
      const retryToggle = [...dom.window.document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("人工核销"),
      );
      assert.ok(retryToggle);
      await act(async () => { retryToggle.click(); });
      const errInputs = [...dom.window.document.querySelectorAll("input")];
      await act(async () => {
        nativeValueSetter.call(errInputs[0]!, "admin evidence after 403 check");
        errInputs[0]!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      const errTrigger = dom.window.document.querySelector('button[aria-label="结清结论"]') as HTMLButtonElement | null;
      assert.ok(errTrigger);
      await act(async () => { errTrigger.click(); });
      const errOpt = [...dom.window.document.querySelectorAll('[role="option"]')].find((el) =>
        el.textContent?.includes("已确认未产生外部副作用"),
      ) as HTMLElement | undefined;
      assert.ok(errOpt);
      await act(async () => { errOpt.click(); });
      const errSubmit = [...dom.window.document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("确认提交管理员见证"),
      );
      assert.ok(errSubmit && !errSubmit.hasAttribute("disabled"));
      await act(async () => { errSubmit.click(); });
      assert.match(dom.window.document.body.textContent!, /OPERATOR_SETTLEMENT_FORBIDDEN/);
      assert.equal(refreshed, 1, "服务端 403 拒绝后不得触发成功刷新");
    });
  } finally {
    await act(async () => root.unmount()); Object.assign(api, original); dom.window.close();
    for (const [key, value] of previous) {
      if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key);
    }
  }
});

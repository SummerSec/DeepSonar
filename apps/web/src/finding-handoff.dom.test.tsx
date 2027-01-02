import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router-dom";
import { api, type FindingDetail } from "./api";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { AuthProvider } from "./auth";
import { FindingDetailPanel } from "./FindingDetailPanel";
import { formatFindingHandoffSummary } from "./finding-handoff";

function buildFindingDetail(id: string): FindingDetail {
  return {
    verification_control: {
      verify_status: "pending",
      subject_revision: "git:abc12345",
      latest_round_id: null,
    },
    finding: {
      id,
      project_id: "proj-handoff",
      job_id: "job-analyze-1",
      node_id: "node-finding-1",
      fingerprint: `fp-${id}`,
      title: `租户隔离缺陷 (${id})`,
      severity: "high",
      profile: "web-authz",
      category: "idor",
      tags_json: [],
      evidence_refs_json: ["fact-1"],
      scoring_json: {},
      location: "src/export.ts:42",
      summary: "静态分析发现导出路径缺少租户所有权校验。",
      verify_status: "pending",
      disposition: "open",
      disposition_note: null,
      disposition_by: null,
      disposition_at: null,
      created_at: "2026-12-23T08:00:00.000Z",
      raw_json: {},
      source_job_type: "analyze",
      source_job_status: "succeeded",
    },
    verification_jobs: [],
    source_events: [],
    verification_rounds: [],
    trace: {
      source: {
        job_id: "job-analyze-1",
        job_type: "analyze",
        job_status: "succeeded",
        node_id: "node-finding-1",
        job_node_id: "node-job-1",
        canvas_id: "canvas-1",
        at: "2026-12-23T08:00:00.000Z",
      },
      evidence: {
        review: [
          {
            node_id: "node-review-1",
            job_id: "job-review-1",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            title: "独立复核确认租户校验缺失",
            at: "2026-12-23T08:05:00.000Z",
          },
        ],
        test: [],
      },
      rounds: [],
      intents: [],
      hubs: [],
      flow: { nodes: [], edges: [] },
      gaps: ["missing_test"],
      node_ids: ["node-finding-1"],
      edge_ids: [],
    },
  };
}

test("#1775 FindingDetailPanel 一键复制交接摘要、保留原复制 ID，且剪贴板失败时展开同文本手动复制区", async (t) => {
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1:5173/projects/proj-handoff/findings?finding=151fc2c7-5823-44d0-bb8b-3e2d059aa4ac&token=ephemeral-auth",
  });
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);

  const originalFinding = api.finding;
  const originalSharedAssets = api.findingSharedAssets;
  const originalReports = api.findingReports;
  const originalCreateReport = api.createFindingReport;
  const originalForceVerify = api.forceFindingVerify;

  const findingIdA = "151fc2c7-5823-44d0-bb8b-3e2d059aa4ac";
  const findingIdB = "262fd3d8-6934-44d0-bb8b-3e2d059aa4bd";
  const detailA = buildFindingDetail(findingIdA);
  const detailB = buildFindingDetail(findingIdB);
  let reportMutationCalls = 0;
  let verifyMutationCalls = 0;

  api.finding = async (id) => (id === findingIdB ? detailB : detailA);
  api.findingSharedAssets = async () => ({
    items: [],
    result_revision: "a".repeat(64),
    limit: 50,
    offset: 0,
    counts: { total: 0, kinds: {}, platforms: {}, roles: {}, domain_tags: {} },
  });
  api.findingReports = async () => [];
  api.createFindingReport = async () => {
    reportMutationCalls += 1;
    throw new Error("should not be called");
  };
  api.forceFindingVerify = async () => {
    verifyMutationCalls += 1;
    throw new Error("should not be called");
  };

  const writes: string[] = [];
  let shouldFailClipboard = false;
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (shouldFailClipboard) throw new Error("clipboard permission denied");
        writes.push(text);
      },
    },
  });

  const render = (id: string) => act(async () => {
    root.render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <AuthProvider><FindingDetailPanel findingId={id} onClose={() => {}} /></AuthProvider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
  });

  try {
    await render(findingIdA);

    const idButton = dom.window.document.querySelector('button[aria-label="复制完整 Finding ID"]') as HTMLButtonElement | null;
    const handoffButton = dom.window.document.querySelector('button[aria-label="复制交接摘要"]') as HTMLButtonElement | null;
    assert.ok(idButton, "原有复制完整 Finding ID 按钮必须保留");
    assert.ok(handoffButton, "复制交接摘要按钮必须呈现");
    assert.equal(dom.window.document.querySelector('[role="alertdialog"]'), null, "不得弹出确认框");

    // 1) 原有复制 ID 行为不变
    await act(async () => idButton.click());
    assert.deepEqual(writes.splice(0), [findingIdA]);
    assert.match(dom.window.document.querySelector('[role="status"]')!.textContent ?? "", /已复制 Finding ID/);

    // 2) 一键复制交接摘要成功，且与纯函数生成结果完全一致（不含 token=ephemeral-auth）
    const expectedMarkdown = formatFindingHandoffSummary(detailA, { origin: "http://127.0.0.1:5173" });
    await act(async () => handoffButton.click());
    const copiedTexts = writes.splice(0);
    assert.deepEqual(copiedTexts, [expectedMarkdown]);
    assert.equal(copiedTexts[0].split("\n")[0], detailA.finding.title);
    assert.doesNotMatch(copiedTexts[0].split("\n")[0], /^(\s|#|Finding 交接摘要|标题：)/);
    assert.doesNotMatch(expectedMarkdown, /ephemeral-auth/);
    assert.match(dom.window.document.querySelector('[role="status"]')!.textContent ?? "", /已复制交接摘要/);
    assert.equal(dom.window.document.querySelector('[data-testid="finding-handoff-fallback"]'), null);
    assert.equal(reportMutationCalls, 0, "复制摘要不得触发生成报告");
    assert.equal(verifyMutationCalls, 0, "复制摘要不得触发验证状态变更");

    // 3) 剪贴板失败时就地展开可手动选择的降级面板，且展示同一份 Markdown 文本
    shouldFailClipboard = true;
    handoffButton.focus();
    await act(async () => handoffButton.click());
    const fallback = dom.window.document.querySelector('[data-testid="finding-handoff-fallback"]');
    assert.ok(fallback, "剪贴板失败后必须呈现手动复制降级区");
    const textarea = fallback.querySelector("textarea") as HTMLTextAreaElement | null;
    assert.ok(textarea);
    assert.equal(textarea.readOnly, true);
    assert.equal(textarea.value, expectedMarkdown, "降级区文本必须与剪贴板尝试写入的内容完全一致");

    const doc = dom.window.document;
    const status = () => doc.querySelector('[role="status"]')?.textContent ?? "";
    assert.match(status(), /无法自动写入剪贴板/);
    assert.equal(doc.activeElement, textarea);
    assert.equal(textarea.selectionStart, 0);
    assert.equal(textarea.selectionEnd, expectedMarkdown.length);

    // #1820 仅在用户主动收起时回到原按钮，清除已经失效的手动复制提示。
    const closeFallback = () => {
      const close = [...doc.querySelectorAll<HTMLButtonElement>('[data-testid="finding-handoff-fallback"] button')]
        .find(button => button.textContent === "收起");
      assert.ok(close);
      return close;
    };
    const close = closeFallback();
    await act(async () => { close.focus(); close.click(); });
    assert.equal(doc.querySelector('[data-testid="finding-handoff-fallback"]'), null);
    assert.equal(status(), "");
    assert.equal(doc.activeElement, handoffButton);

    // 如果用户已经移开焦点并复制 ID，收起旧面板不得覆盖新提示或抢回焦点。
    await act(async () => handoffButton.click());
    shouldFailClipboard = false;
    await act(async () => { idButton.focus(); idButton.click(); });
    await act(async () => closeFallback().click());
    assert.equal(doc.activeElement, idButton);
    assert.match(status(), /已复制 Finding ID/);

    // 4) 切换 Finding 后自动收起旧降级区，防止误复制旧记录。
    shouldFailClipboard = true;
    await act(async () => { handoffButton.focus(); handoffButton.click(); });
    idButton.focus();
    await render(findingIdB);
    assert.equal(doc.querySelector('[data-testid="finding-handoff-fallback"]'), null);
    assert.doesNotMatch(status(), /无法自动写入剪贴板/);
    assert.equal(doc.activeElement, idButton);

    // 5) 异步剪贴板写入在途期间切换 Finding：旧 Promise 失败或成功均不得把旧 Finding 降级文本写回当前面板
    let rejectPendingWrite!: (reason?: unknown) => void;
    Object.defineProperty(dom.window.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => text === findingIdB ? Promise.resolve() : new Promise<void>((_resolve, reject) => {
          rejectPendingWrite = reject;
        }),
      },
    });
    const handoffBtnB = dom.window.document.querySelector('button[aria-label="复制交接摘要"]') as HTMLButtonElement | null;
    assert.ok(handoffBtnB);
    // 剪贴板延迟拒绝时，用户已选择别的控件，仍保留手动复制区但不移动焦点。
    await act(async () => { handoffBtnB.focus(); handoffBtnB.click(); });
    await act(async () => { idButton.focus(); idButton.click(); });
    await act(async () => rejectPendingWrite(new Error("模拟延迟拒绝")));
    assert.match(status(), /已复制 Finding ID/);
    assert.ok(doc.querySelector('[data-testid="finding-handoff-fallback"]'));
    assert.equal(doc.activeElement, idButton);
    await act(async () => { handoffBtnB.focus(); handoffBtnB.click(); });
    idButton.focus();
    await render(findingIdA);
    await act(async () => {
      rejectPendingWrite(new Error("late rejection from previous finding"));
      await Promise.resolve();
    });
    assert.equal(doc.activeElement, idButton);
    assert.equal(
      dom.window.document.querySelector('[data-testid="finding-handoff-fallback"]'),
      null,
      "切换 Finding 后旧剪贴板 Promise 拒绝不得污染当前面板",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    api.finding = originalFinding;
    api.findingSharedAssets = originalSharedAssets;
    api.findingReports = originalReports;
    api.createFindingReport = originalCreateReport;
    api.forceFindingVerify = originalForceVerify;
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

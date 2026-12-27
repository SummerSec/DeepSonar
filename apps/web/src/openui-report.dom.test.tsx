import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function renderRoot(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    InputEvent: dom.window.InputEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { container, root, dom };
}

const VALID_OPENUI = [
  'root = ReportDocument("支付网关安全审计报告", "v2 · 覆盖 12 个接口", "critical", "确认 1 项严重漏洞和 1 项高危漏洞。", [metrics, findingsSec, pathSec, matrixSec, fixSec])',
  'metrics = MetricGrid([{label: "已确认漏洞", value: "2", tone: "danger"}, {label: "待人工确认", value: "0", tone: "neutral"}])',
  'findingsSec = Section("漏洞发现清单", "2 项", true, [findingsTbl])',
  'findingsTbl = FindingTable("发现明细", [{id: "f-crit-1", title: "Webhook SSRF 探测云元数据", severity: "critical", verifyStatus: "confirmed", location: "POST /api/webhooks/test", summary: "未拦截私网地址"}, {id: "f-high-1", title: "结算单越权导出", severity: "high", verifyStatus: "confirmed", location: "GET /api/exports/{id}", summary: "缺少租户校验"}])',
  'pathSec = Section("攻击路径", "1 条", true, [path1])',
  'path1 = AttackPath("SSRF 内网探测链路", "critical", "f-crit-1", [{phase: "入口", title: "提交内网 URL", detail: "构造元数据地址。", evidenceRef: "fact-1", codeSnippet: "POST /api/webhooks/test"}])',
  'matrixSec = Section("数值口径矩阵", "1 项", true, [matrixTbl])',
  'matrixTbl = EvidenceMatrix("口径对照", ["来源", "数值", "单位"], [["网关接口", "12", "个"]], "冻结快照")',
  'fixSec = Section("修复建议", "2 项", true, [fixes])',
  'fixes = RemediationChecklist("优先整改", [{priority: "p0", title: "拦截私网 IP", target: "WebhookClient", action: "解析后拦截私有网段。", findingId: "f-crit-1"}, {priority: "p1", title: "补齐租户校验", target: "ExportController", action: "绑定当前租户 ID。", findingId: "f-high-1"}])',
].join("\n");

test("OpenUIReportRenderer renders interactive components, filters findings, tracks checklist, and fires read-only actions", async (t) => {
  const { root, container, dom } = await renderRoot(t);
  const { OpenUIReportRenderer } = await import("./components/openui-report/OpenUIReportRenderer.js");
  const openedFindings: string[] = [];
  const openedFacts: string[] = [];

  await act(async () => {
    root.render(
      createElement(OpenUIReportRenderer, {
        source: VALID_OPENUI,
        fallbackMarkdown: "# 回退正文",
        onOpenFinding: (id: string) => openedFindings.push(id),
        onOpenFact: (id: string) => openedFacts.push(id),
      }),
    );
  });

  assert.match(container.textContent!, /支付网关安全审计报告/);
  assert.match(container.textContent!, /Webhook SSRF 探测云元数据/);
  assert.match(container.textContent!, /结算单越权导出/);
  assert.match(container.textContent!, /SSRF 内网探测链路/);
  assert.match(container.textContent!, /数值口径矩阵/);
  assert.match(container.textContent!, /已复核 0 \/ 2 项/);

  // 严重度筛选：仅保留严重
  const criticalBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "严重")!;
  await act(async () => { criticalBtn.click(); });
  assert.match(container.textContent!, /显示 1 \/ 2 项/);
  assert.match(container.textContent!, /Webhook SSRF 探测云元数据/);
  assert.doesNotMatch(container.textContent!, /结算单越权导出/);

  // 重置并按关键字搜索
  const resetBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "重置筛选")!;
  await act(async () => { resetBtn.click(); });
  const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const valueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    valueSetter.call(searchInput, "越权");
    searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    searchInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  assert.match(container.textContent!, /显示 1 \/ 2 项/);
  assert.match(container.textContent!, /结算单越权导出/);

  // 点击查看详情触发 open_finding
  const detailBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "查看详情")!;
  await act(async () => { detailBtn.click(); });
  assert.deepEqual(openedFindings, ["f-high-1"]);

  // 点击 fact 引用触发 open_fact
  const factBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("fact-1"))!;
  await act(async () => { factBtn.click(); });
  assert.deepEqual(openedFacts, ["fact-1"]);

  // 本地复核勾选
  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => { checkbox.click(); });
  assert.match(container.textContent!, /已复核 1 \/ 2 项/);
});

test("OpenUIReportRenderer falls back to MarkdownView on invalid OpenUI source", async (t) => {
  const { root, container } = await renderRoot(t);
  const { OpenUIReportRenderer } = await import("./components/openui-report/OpenUIReportRenderer.js");

  await act(async () => {
    root.render(
      createElement(OpenUIReportRenderer, {
        source: 'root = EvilComponent("boom")',
        fallbackMarkdown: "# 可用回退标题\n\n安全回退正文。",
      }),
    );
  });

  assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /格式校验未通过/);
  assert.match(container.textContent!, /可用回退标题/);
  assert.match(container.textContent!, /安全回退正文/);
});

test("ReportContent supports interactive/markdown/openui mode switching and aborts stale requests", async (t) => {
  const { root, container } = await renderRoot(t);
  const { ReportContent } = await import("./components/ReportContent.js");
  const stale = deferred<Response>();
  let staleSignal: AbortSignal | null | undefined;
  const requests: string[] = [];

  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    if (url.endsWith("/citations")) return Response.json({ recorded: true, items: [] });
    if (url.includes("/old/") && url.endsWith("/openui")) { staleSignal = init.signal; return stale.promise; }
    if (url.endsWith("/openui")) return new Response(VALID_OPENUI);
    if (url.endsWith("/markdown")) return new Response("# 报告标题\n\n| 列A | 列B |\n| --- | --- |\n| 值1 | 值2 |");
    return new Response("", { status: 404 });
  });

  await act(async () => {
    root.render(createElement(ReportContent, { reportId: "old", hasOpenUI: true, openuiSourceKind: "agent" }));
  });
  await act(async () => {
    root.render(createElement(ReportContent, { reportId: "new", hasOpenUI: true, openuiSourceKind: "agent" }));
  });
  assert.equal(staleSignal?.aborted, true);

  await act(async () => {
    stale.resolve(new Response('root = ReportDocument("旧版", "s", "low", "旧摘要", [m])\nm = MetricGrid([{label:"a",value:"1"}])'));
  });
  assert.match(container.textContent!, /支付网关安全审计报告/);
  assert.doesNotMatch(container.textContent!, /模型生成视图（以原文与证据为准）/);

  // 切换到 Markdown 原文（验证 GFM 表格）
  const mdTab = [...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.includes("Markdown 原文")) as HTMLButtonElement;
  await act(async () => { mdTab.click(); });
  assert.ok(container.querySelector("table"), "GFM table should be rendered");
  assert.match(container.textContent!, /值1/);

  // 切换到 OpenUI 源码
  const srcTab = [...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.includes("OpenUI 源码")) as HTMLButtonElement;
  await act(async () => { srcTab.click(); });
  assert.match(container.textContent!, /report\.openui/);
  assert.match(container.textContent!, /ReportDocument/);
});

test("MarkdownView renders GFM tables safely without HTML injection", async (t) => {
  const { root, container } = await renderRoot(t);
  const { MarkdownView } = await import("./MarkdownView.js");
  await act(async () => {
    root.render(
      createElement(MarkdownView, {
        controls: false,
        scrollable: false,
        markdown: "| 字段 | 值 |\n| --- | ---: |\n| **漏洞** | <img src=x onerror=alert(1)> |",
      }),
    );
  });
  const table = container.querySelector("table");
  assert.ok(table);
  assert.equal(container.querySelector("img"), null);
  assert.match(table.textContent!, /<img src=x onerror=alert\(1\)>/);
  assert.equal(container.querySelector("strong")?.textContent, "漏洞");
});

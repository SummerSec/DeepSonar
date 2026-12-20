import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { registerHooks } from "node:module";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import {
  api,
  type CanvasFactsSummary,
  type FactSummary,
  type FindingSummary,
  type PageEnvelope,
  type ProjectFindingsSummary,
  type TaskReport,
} from "../api";
import { AuthProvider, RequireAuth } from "../auth";
import { ConfirmDialogProvider } from "../components/ConfirmDialog";

interface PageFixture {
  findings: FindingSummary[];
  facts: FactSummary[];
  targetJson?: Record<string, unknown>;
  report?: TaskReport | null;
  initialUrl?: string;
  factsSummaryError?: string | null;
  findingsSummaryError?: string | null;
  onFactsSummary?: (canvasId: string) => Promise<CanvasFactsSummary>;
  onFindingsSummary?: (projectId: string) => Promise<ProjectFindingsSummary>;
}

function summarizeFacts(canvasId: string, facts: readonly FactSummary[]): CanvasFactsSummary {
  const counts = new Map<string, number>([
    ["unverified", 0],
    ["verifying", 0],
    ["verified", 0],
    ["rejected", 0],
    ["needs_human", 0],
  ]);
  const outcomesByFinding = new Map<string, Set<string>>();
  let latest: string | null = null;
  for (const fact of facts) {
    counts.set(fact.verification_status, (counts.get(fact.verification_status) ?? 0) + 1);
    const stamp = fact.updated_at ?? fact.created_at;
    if (stamp && (!latest || Date.parse(stamp) > Date.parse(latest))) latest = stamp;
    const findingId = fact.verification?.finding_id ?? fact.finding?.id;
    const outcome = fact.verification?.outcome;
    if (findingId && outcome) {
      const bucket = outcomesByFinding.get(findingId) ?? new Set<string>();
      bucket.add(outcome);
      outcomesByFinding.set(findingId, bucket);
    }
  }
  let conflictCount = 0;
  for (const set of outcomesByFinding.values()) {
    if (set.has("supports") && set.has("refutes")) conflictCount += 1;
  }
  return {
    canvas_id: canvasId,
    total: facts.length,
    verification_status: [...counts.entries()].map(([key, count]) => ({ key, count })),
    conflict_count: conflictCount,
    latest_updated_at: latest,
  };
}

function summarizeFindings(projectId: string, findings: readonly FindingSummary[]): ProjectFindingsSummary {
  const verifyCounts = new Map<string, number>();
  for (const finding of findings) {
    const status = (finding.verify_status ?? "pending").trim().toLowerCase();
    verifyCounts.set(status, (verifyCounts.get(status) ?? 0) + 1);
  }
  return {
    project_id: projectId,
    total: findings.length,
    project_total: findings.length,
    list_window: 500,
    truncated: false,
    profiles: [],
    severity: [],
    verify_status: [...verifyCounts.entries()].map(([key, count]) => ({ key, count })),
    disposition: [],
    canvases: [],
  };
}

const DEFAULT_USAGE: FactSummary["usage"] = {
  kind: "observation",
  finding_usage: "none",
  used_by_finding_ids: [],
  used_by_findings_truncated: false,
  attention_required: false,
  reasons: [],
  next_action: "none",
  report_quantity_gate: false,
  integrity: { status: "not_applicable", blockers: [] },
};

function makeFinding(id: string, overrides: Partial<FindingSummary> = {}): FindingSummary {
  return {
    id,
    title: `Finding ${id}`,
    project_id: "project-a",
    job_id: "job-a",
    node_id: null,
    fingerprint: id,
    severity: "high",
    profile: "security.vulnerability",
    category: "auth",
    tags_json: [],
    evidence_refs_json: [],
    scoring_json: {},
    location: "src/auth.ts:10",
    summary: null,
    verify_status: "pending",
    disposition: "open",
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeFact(id: string, overrides: Partial<FactSummary> = {}): FactSummary {
  return {
    id,
    canvas_id: "task-a",
    title: `Fact ${id}`,
    description: "",
    verification_status: "unverified",
    job_id: "job-a",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    verification: null,
    finding: null,
    job: { id: "job-a", type: "analyze", status: "succeeded" },
    usage: DEFAULT_USAGE,
    ...overrides,
  };
}

let activeCanvasTargetJson: Record<string, unknown> = {};
(globalThis as Record<string, unknown>).__TEST_CANVAS_TARGET_JSON__ = () => activeCanvasTargetJson;

async function mountTaskCanvasPage(context: TestContext, fixture: PageFixture) {
  activeCanvasTargetJson = fixture.targetJson ?? {
    content: "验证任务总览与筛选一致性",
    target_environment: { software: "openharmony", version: "5.0" },
    task_contract: { max_steps: 10 },
  };
  const hooks = registerHooks({
    load(url, options, nextLoad) {
      if (url.endsWith("/CanvasView.tsx")) {
        return {
          format: "module",
          source: `
            import { useEffect } from "react";
            export function CanvasView({ onData }) {
              useEffect(() => {
                let alive = true;
                Promise.resolve().then(() => {
                  if (!alive) return;
                  onData?.({
                    canvas: {
                      id: "task-a",
                      title: "总览回归测试任务",
                      project_id: "project-a",
                      status: "active",
                      created_at: "2026-01-01T00:00:00Z",
                      target_json: globalThis.__TEST_CANVAS_TARGET_JSON__(),
                    },
                    canvas_id: "task-a",
                    nodes: [],
                    edges: [],
                  });
                });
                return () => { alive = false; };
              }, [onData]);
              return null;
            }
          `,
          shortCircuit: true,
        };
      }
      if (url.endsWith("/TerminalPanel.tsx")) {
        return { format: "module", source: "export function TerminalPanel() { return null; }", shortCircuit: true };
      }
      if (url.endsWith(".css")) {
        return { format: "module", source: "export {};", shortCircuit: true };
      }
      return nextLoad(url, options);
    },
  });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1",
  });
  dom.window.Element.prototype.scrollIntoView = () => {};
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const { createRoot } = await import("react-dom/client");
  const { TaskCanvasPage } = await import("../pages/TaskCanvasPage");
  const original = { ...api };

  Object.assign(api, {
    authStatus: async () => ({ auth_required: false }),
    findingsPage: async (options: Parameters<typeof api.findingsPage>[0]): Promise<PageEnvelope<FindingSummary>> => {
      let rows = [...fixture.findings];
      if (options?.verify_status) {
        const wanted = new Set(options.verify_status.split(","));
        rows = rows.filter((f) => wanted.has(f.verify_status));
      }
      if (options?.severity) {
        const wanted = new Set(options.severity.split(","));
        rows = rows.filter((f) => f.severity != null && wanted.has(f.severity));
      }
      if (options?.profile) {
        const wanted = new Set(options.profile.split(","));
        rows = rows.filter((f) => wanted.has(f.profile));
      }
      const limit = options?.limit ?? 50;
      const offset = options?.after ? Number(options.after) : 0;
      const slice = rows.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < rows.length;
      return {
        items: slice,
        after: options?.after ?? null,
        next_cursor: hasMore ? String(nextOffset) : null,
        has_more: hasMore,
        watermark: "now",
        live: false,
      };
    },
    factsPage: async (
      _canvasId: string,
      options?: Parameters<typeof api.factsPage>[1],
    ): Promise<PageEnvelope<FactSummary>> => {
      let rows = [...fixture.facts];
      if (options?.verification_status?.length) {
        const wanted = new Set(options.verification_status);
        rows = rows.filter((f) => wanted.has(f.verification_status));
      }
      if (options?.evidence_kind?.length) {
        const wanted = new Set(options.evidence_kind);
        rows = rows.filter((f) => f.verification?.evidence_kind && wanted.has(f.verification.evidence_kind));
      }
      if (options?.finding_id?.length) {
        const wanted = new Set(options.finding_id);
        rows = rows.filter((f) => f.finding?.id && wanted.has(f.finding.id));
      }
      if (options?.job_id?.length) {
        const wanted = new Set(options.job_id);
        rows = rows.filter((f) => f.job_id && wanted.has(f.job_id));
      }
      const limit = options?.limit ?? 50;
      const offset = options?.after ? Number(options.after) : 0;
      const slice = rows.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < rows.length;
      return {
        items: slice,
        after: options?.after ?? null,
        next_cursor: hasMore ? String(nextOffset) : null,
        has_more: hasMore,
        watermark: "now",
        live: false,
      };
    },
    jobsPage: async () => ({
      items: [
        {
          id: "job-a",
          project_id: "project-a",
          canvas_id: "task-a",
          type: "analyze",
          status: "succeeded",
          created_at: "2026-01-01T00:00:00Z",
          payload_json: {},
          agent_snapshot_json: {},
        },
      ],
      after: null,
      has_more: false,
      next_cursor: null,
    }),
    factsSummary: async (canvasId: string): Promise<CanvasFactsSummary> => {
      if (fixture.onFactsSummary) return fixture.onFactsSummary(canvasId);
      if (fixture.factsSummaryError) throw new Error(fixture.factsSummaryError);
      return summarizeFacts(canvasId, fixture.facts);
    },
    projectFindingsSummary: async (projectId: string): Promise<ProjectFindingsSummary> => {
      if (fixture.onFindingsSummary) return fixture.onFindingsSummary(projectId);
      if (fixture.findingsSummaryError) throw new Error(fixture.findingsSummaryError);
      return summarizeFindings(projectId, fixture.findings);
    },
    projectReports: async () => ({
      tasks: fixture.report ? [{ canvas_id: "task-a", task_reports: [fixture.report] }] : [],
    }),
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  const router = createMemoryRouter(
    [
      {
        path: "/projects/:projectId/tasks/:canvasId",
        element: createElement(
          AuthProvider,
          null,
          createElement(
            RequireAuth,
            null,
            createElement(ConfirmDialogProvider, null, createElement(TaskCanvasPage)),
          ),
        ),
      },
    ],
    { initialEntries: [fixture.initialUrl ?? "/projects/project-a/tasks/task-a"] },
  );

  const flush = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => { await Promise.resolve(); });
    }
  };

  await act(async () => { root.render(createElement(RouterProvider, { router })); });
  await flush();

  const cleanup = async () => {
    await act(async () => { root.unmount(); });
    Object.assign(api, original);
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    hooks.deregister();
  };

  const tick = async () => {
    await act(async () => { context.mock.timers.tick(5000); });
    await flush();
  };

  return { dom, router, flush, tick, cleanup };
}

function findStatCard(doc: Document, label: string): HTMLElement {
  const section = doc.querySelector("section[aria-label='验证结果统计']");
  assert.ok(section, "必须渲染验证结果统计区域");
  const card = [...section.children].find((el) => el.textContent?.includes(label)) as HTMLElement | undefined;
  assert.ok(card, `必须找到「${label}」统计卡`);
  return card;
}

function statValue(card: HTMLElement): string {
  const strong = card.querySelector(".font-mono");
  assert.ok(strong, "统计卡必须显示数字");
  return strong.textContent?.trim() ?? "";
}

test("#1359 51 条事实（第 51 条待人工 + 前页有冲突）：总览初始即显示准确数字，钻取与返回总览均不篡改计数", async (context) => {
  const facts: FactSummary[] = [
    makeFact("fact-01", {
      verification_status: "verified",
      verification: { finding_id: "f1", evidence_kind: "review", outcome: "supports", subject_revision: "r1" },
      finding: { id: "f1", node_id: "n1", title: "冲突发现", severity: "high", verify_status: "pending" },
    }),
    makeFact("fact-02", {
      verification_status: "verified",
      verification: { finding_id: "f1", evidence_kind: "test", outcome: "refutes", subject_revision: "r1" },
      finding: { id: "f1", node_id: "n1", title: "冲突发现", severity: "high", verify_status: "pending" },
    }),
  ];
  for (let i = 3; i <= 50; i += 1) {
    facts.push(makeFact(`fact-${String(i).padStart(2, "0")}`, { verification_status: "unverified" }));
  }
  facts.push(makeFact("fact-51", { title: "第51条待人工事实", verification_status: "needs_human" }));

  const env = await mountTaskCanvasPage(context, {
    findings: [
      makeFinding("f1", { title: "待验证项一", verify_status: "pending" }),
      makeFinding("f2", { title: "验证中项二", verify_status: "verifying", severity: "low", profile: "quality" }),
    ],
    facts,
    initialUrl: "/projects/project-a/tasks/task-a?severity=critical&profile=other&evidence_kind=test",
  });
  try {
    const doc = env.dom.window.document;
    assert.equal(statValue(findStatCard(doc, "待人工")), "1", "第 51 条 needs_human 必须在初始总览就显示为 1");
    assert.equal(statValue(findStatCard(doc, "冲突")), "1", "初始冲突数应为 1");
    assert.equal(statValue(findStatCard(doc, "待验证")), "2", "pending + verifying 合计应为 2");

    // 点击「待人工」卡片 → 进入 Facts 页，残留 evidence_kind 被清空，第 51 条实际可见
    await act(async () => { findStatCard(doc, "待人工").click(); });
    await env.flush();
    assert.equal(env.router.state.location.search.includes("tab=facts"), true);
    assert.equal(env.router.state.location.search.includes("verification_status=needs_human"), true);
    assert.equal(env.router.state.location.search.includes("evidence_kind="), false, "钻取待人工必须清空残留 evidence_kind");
    assert.match(doc.body.textContent ?? "", /第51条待人工事实/u, "点击待人工后必须列出第 51 条事实");

    // 返回「总览」Tab（URL 仍带 verification_status=needs_human）：冲突数不得掉成 0，待人工仍为 1
    const overviewTab = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "总览") as HTMLButtonElement | undefined;
    assert.ok(overviewTab, "必须找到总览 Tab 按钮");
    await act(async () => { overviewTab.click(); });
    await env.flush();
    assert.equal(statValue(findStatCard(doc, "待人工")), "1", "返回总览后待人工计数不变");
    assert.equal(statValue(findStatCard(doc, "冲突")), "1", "返回总览后冲突数不得因 URL 筛选而掉成 0");

    // 切到无筛选 Facts 页并点击「加载更多事实」，再返回总览，计数始终不变
    await act(async () => { await env.router.navigate("/projects/project-a/tasks/task-a?tab=facts"); });
    await env.flush();
    const loadMoreBtn = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.includes("加载更多事实")) as HTMLButtonElement | undefined;
    assert.ok(loadMoreBtn, "51 条事实时无筛选 Facts 页应显示加载更多按钮");
    await act(async () => { loadMoreBtn.click(); });
    await env.flush();
    assert.match(doc.body.textContent ?? "", /第51条待人工事实/u, "加载更多后第 51 条事实可见");
    const overviewTab2 = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "总览") as HTMLButtonElement | undefined;
    assert.ok(overviewTab2);
    await act(async () => { overviewTab2.click(); });
    await env.flush();
    assert.equal(statValue(findStatCard(doc, "待人工")), "1", "加载更多后返回总览，待人工计数不变");
    assert.equal(statValue(findStatCard(doc, "冲突")), "1", "加载更多后返回总览，冲突计数不变");

    // 点击「待验证」卡片 → 残留 severity/profile 被清空，pending 与 verifying 两条均可见
    await act(async () => { findStatCard(doc, "待验证").click(); });
    await env.flush();
    const search = env.router.state.location.search;
    assert.equal(search.includes("tab=findings"), true);
    assert.equal(search.includes("severity="), false, "钻取待验证必须清空残留 severity");
    assert.equal(search.includes("profile="), false, "钻取待验证必须清空残留 profile");
    assert.match(doc.body.textContent ?? "", /待验证项一/u);
    assert.match(doc.body.textContent ?? "", /验证中项二/u);

    // 回到总览，第 51 条事实状态改为 verified 后，无需翻页或手动刷新，下一轮独立聚合刷新后待人工卡自动归 0
    const overviewTab3 = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "总览") as HTMLButtonElement | undefined;
    assert.ok(overviewTab3);
    await act(async () => { overviewTab3.click(); });
    await env.flush();
    assert.equal(statValue(findStatCard(doc, "待人工")), "1");
    facts[50] = { ...facts[50], verification_status: "verified", updated_at: "2026-01-02T00:00:00Z" };
    await env.tick();
    assert.equal(statValue(findStatCard(doc, "待人工")), "0", "第 51 条变为 verified 后，下一轮聚合刷新必须更新卡片为 0");
    assert.equal(statValue(findStatCard(doc, "冲突")), "1", "冲突统计仍保持任务级准确值");
  } finally {
    await env.cleanup();
  }
});

test("#1359 任务级统计查询失败或无权限时显示「暂不可用」，不误报为 0", async (context) => {
  const env = await mountTaskCanvasPage(context, {
    findings: [makeFinding("f1", { verify_status: "confirmed" })],
    facts: [makeFact("fact-01", { verification_status: "needs_human" })],
    factsSummaryError: "HTTP 403 Forbidden",
    findingsSummaryError: "HTTP 500 stats failed",
  });
  try {
    const doc = env.dom.window.document;
    assert.equal(statValue(findStatCard(doc, "已确认")), "暂不可用", "发现统计失败不得显示假 0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "暂不可用", "发现统计失败不得显示假 0");
    assert.equal(statValue(findStatCard(doc, "待人工")), "暂不可用", "事实统计无权或失败不得显示假 0");
    assert.equal(statValue(findStatCard(doc, "冲突")), "暂不可用", "冲突统计无权或失败不得显示假 0");
  } finally {
    await env.cleanup();
  }
});

test("#1359 聚合接口返回空对象或畸形结构时不白屏，降级显示「暂不可用」", async (context) => {
  const env = await mountTaskCanvasPage(context, {
    findings: [makeFinding("f1", { verify_status: "confirmed" })],
    facts: [makeFact("fact-01", { verification_status: "needs_human" })],
    onFactsSummary: async () => ({} as unknown as CanvasFactsSummary),
    onFindingsSummary: async () => ({} as unknown as ProjectFindingsSummary),
  });
  try {
    const doc = env.dom.window.document;
    assert.equal(statValue(findStatCard(doc, "已确认")), "暂不可用", "畸形发现统计不得崩溃也不得误报为 0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "暂不可用");
    assert.equal(statValue(findStatCard(doc, "待人工")), "暂不可用", "畸形事实统计不得崩溃也不得误报为 0");
    assert.equal(statValue(findStatCard(doc, "冲突")), "暂不可用");
  } finally {
    await env.cleanup();
  }
});

test("#1359 顶部范围条不泄漏原始 JSON，且非 succeeded 报告不误报为已同步", async (context) => {
  const env = await mountTaskCanvasPage(context, {
    findings: [],
    facts: [],
    targetJson: {
      target_environment: { software: "openharmony", version: "16.0" },
      task_contract: { required_checks: ["a"] },
      network_policy: { allow_egress: false },
      empty_obj: {},
    },
    report: {
      id: "rep-1",
      canvas_id: "task-a",
      project_id: "project-a",
      version: 2,
      status: "failed",
      title: "失败报告",
      summary_json: {},
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as unknown as TaskReport,
  });
  try {
    const doc = env.dom.window.document;
    const text = doc.body.textContent ?? "";
    assert.match(text, /openharmony 16\.0/u, "target_environment 应可读展示");
    assert.doesNotMatch(text, /\{"software"|\{"required_checks"|\{"allow_egress"|\{\}/u, "范围条不得泄漏原始 JSON");
    assert.match(text, /v2（生成失败）/u, "failed 报告必须明确标注生成失败");
    assert.doesNotMatch(text, /当前版本已与已汇总证据同步/u, "failed 报告不得误报为已同步");

    // 展开顶部范围条后同样不泄漏原始 JSON
    const scopeBtn = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.includes("本次审计范围")) as HTMLButtonElement | undefined;
    assert.ok(scopeBtn, "必须找到范围条展开按钮");
    await act(async () => { scopeBtn.click(); });
    await env.flush();
    const expandedText = doc.body.textContent ?? "";
    assert.doesNotMatch(expandedText, /\{"software"|\{"required_checks"|\{"allow_egress"|\{\}/u, "展开范围条后仍不得泄漏原始 JSON");
  } finally {
    await env.cleanup();
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("#1359 同任务并发轮询乱序返回：延迟的旧成功响应与旧失败异常均不得覆盖更新后的统计", async (context) => {
  const facts: FactSummary[] = [makeFact("fact-01", { verification_status: "needs_human" })];
  const findings: FindingSummary[] = [makeFinding("f1", { verify_status: "pending" })];

  const factsQueue: Deferred<CanvasFactsSummary>[] = [];
  const findingsQueue: Deferred<ProjectFindingsSummary>[] = [];
  let factsCalls = 0;
  let findingsCalls = 0;

  const env = await mountTaskCanvasPage(context, {
    findings,
    facts,
    onFactsSummary: (canvasId) => {
      factsCalls += 1;
      if (factsCalls === 1 || factsCalls === 3) {
        const d = deferred<CanvasFactsSummary>();
        factsQueue.push(d);
        return d.promise;
      }
      return Promise.resolve(summarizeFacts(canvasId, facts));
    },
    onFindingsSummary: (projectId) => {
      findingsCalls += 1;
      if (findingsCalls === 1 || findingsCalls === 3) {
        const d = deferred<ProjectFindingsSummary>();
        findingsQueue.push(d);
        return d.promise;
      }
      return Promise.resolve(summarizeFindings(projectId, findings));
    },
  });

  try {
    const doc = env.dom.window.document;
    // 第 1 次请求挂起中；此时数据更新为 0，随后第 2 次轮询先成功返回 0
    assert.equal(factsCalls, 1);
    assert.equal(findingsCalls, 1);
    const staleSuccessFacts = factsQueue[0];
    const staleSuccessFindings = findingsQueue[0];

    facts[0] = { ...facts[0], verification_status: "verified" };
    findings[0] = { ...findings[0], verify_status: "confirmed" };
    await env.tick();
    assert.equal(factsCalls, 2);
    assert.equal(findingsCalls, 2);
    assert.equal(statValue(findStatCard(doc, "待人工")), "0", "较新的第 2 次响应应将待人工更新为 0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0", "较新的第 2 次响应应将待验证更新为 0");
    assert.equal(statValue(findStatCard(doc, "已确认")), "1", "较新的第 2 次响应应将已确认更新为 1");

    // 延迟的第 1 次旧请求此时才返回旧的 1，不得把卡片回退为 1
    await act(async () => {
      staleSuccessFacts.resolve(summarizeFacts("task-a", [makeFact("fact-01", { verification_status: "needs_human" })]));
      staleSuccessFindings.resolve(summarizeFindings("project-a", [makeFinding("f1", { verify_status: "pending" })]));
    });
    await env.flush();
    assert.equal(statValue(findStatCard(doc, "待人工")), "0", "迟到的旧成功响应不得覆盖较新的待人工计数 0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0", "迟到的旧成功响应不得覆盖较新的待验证计数 0");
    assert.equal(statValue(findStatCard(doc, "已确认")), "1", "迟到的旧成功响应不得覆盖较新的已确认计数 1");

    // 第 3 次请求挂起，第 4 次请求先返回最新成功值 0；之后第 3 次旧请求 reject，也不得把卡片打成「暂不可用」
    await env.tick();
    assert.equal(factsCalls, 3);
    assert.equal(findingsCalls, 3);
    const staleErrorFacts = factsQueue[1];
    const staleErrorFindings = findingsQueue[1];

    await env.tick();
    assert.equal(factsCalls, 4);
    assert.equal(findingsCalls, 4);
    assert.equal(statValue(findStatCard(doc, "待人工")), "0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0");

    await act(async () => {
      staleErrorFacts.reject(new Error("HTTP 504 stale timeout"));
      staleErrorFindings.reject(new Error("HTTP 504 stale timeout"));
    });
    await env.flush();
    assert.equal(statValue(findStatCard(doc, "待人工")), "0", "迟到的旧请求失败不得将已更新的待人工计数闪成暂不可用");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0", "迟到的旧请求失败不得将已更新的待验证计数闪成暂不可用");
    assert.equal(statValue(findStatCard(doc, "已确认")), "1", "迟到的旧请求失败不得清空已确认计数");
  } finally {
    await env.cleanup();
  }
});

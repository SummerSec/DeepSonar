import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { registerHooks } from "node:module";
import { act, createElement } from "react";
import { normalizeTaskContract } from "@deepsonar/shared-types";
import { JSDOM } from "jsdom";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import {
  api,
  TaskReportUnavailableError,
  type CanvasSummary,
  type CanvasFactsSummary,
  type FactSummary,
  type FindingSummary,
  type PageEnvelope,
  type ProjectFindingsSummary,
  type TaskReport,
} from "../api";
import { AuthProvider, RequireAuth } from "../auth";
import { goalAutopilotApi } from "../components/goal-autopilot/goal-autopilot-api";
import { projectKnowledgeApi } from "../ProjectKnowledgeApi";
import { ConfirmDialogProvider } from "../components/ConfirmDialog";

interface PageFixture {
  findings: FindingSummary[];
  facts: FactSummary[];
  targetJson?: Record<string, unknown>;
  canvasNodes?: readonly Partial<import("../api").CanvasNode>[];
  lateSnapshot?: Promise<void>;
  report?: TaskReport | null;
  initialUrl?: string;
  canvasById?: (id: string) => CanvasSummary & { project_id: string };
  responses?: Partial<Record<keyof typeof api, (...args: never[]) => Promise<unknown>>>;
  factsSummaryError?: string | null;
  findingsSummaryError?: string | null;
  onFindingPage?: (after?: string | null) => void;
  onFactsSummary?: (canvasId: string) => Promise<CanvasFactsSummary>;
  onFindingsSummary?: (projectId: string) => Promise<ProjectFindingsSummary>;
  onCanvasLoad?: (canvasId: string, retryKey: number) => Promise<CanvasSummary & { project_id: string }>;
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
    open_needs_human_count: findings.filter(finding => finding.verify_status === "needs_human"
      && ["open", "accepted", "human_reproducing"].includes(finding.disposition ?? "open")).length,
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
            export function CanvasView({ canvasId, onData, onLoadError, retryKey = 0 }) {
              useEffect(() => {
                let alive = true;
                const loader = globalThis.__TEST_OVERVIEW_CANVAS_LOAD__;
                if (loader) {
                  Promise.resolve().then(() => loader(canvasId, retryKey)).then((canvas) => {
                    if (!alive) return;
                    onLoadError?.(null);
                    onData?.({ canvas, canvas_id: canvasId, nodes: [], edges: [] });
                  }).catch((err) => {
                    if (!alive) return;
                    onLoadError?.(err instanceof Error ? err.message : String(err));
                  });
                  return () => { alive = false; };
                }
                Promise.resolve().then(() => {
                  if (!alive) return;
                  const snapshot = {
                    canvas: globalThis.__TEST_OVERVIEW_CANVAS__?.(canvasId) ?? {
                      id: "task-a",
                      title: "总览回归测试任务",
                      project_id: "project-a",
                      status: "active",
                      created_at: "2026-01-01T00:00:00Z",
                      target_json: globalThis.__TEST_CANVAS_TARGET_JSON__(),
                    },
                    canvas_id: canvasId,
                    nodes: globalThis.__TEST_INTERVENTIONS__ ?? [],
                    edges: [],
                  };
                  onData?.(snapshot);
                  globalThis.__TEST_LATE_SNAPSHOT__?.then(() => {
                    if (alive) onData?.({ ...snapshot, nodes: snapshot.nodes.map(node => ({
                      ...node, updated_at: "2026-12-16T00:00:01Z",
                    })) });
                  });
                });
                return () => { alive = false; };
              }, [canvasId, onData, onLoadError, retryKey]);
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
    __TEST_INTERVENTIONS__: fixture.canvasNodes,
    __TEST_LATE_SNAPSHOT__: fixture.lateSnapshot,
    __TEST_OVERVIEW_CANVAS__: fixture.canvasById,
    __TEST_OVERVIEW_CANVAS_LOAD__: fixture.onCanvasLoad,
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
  const { TasksPage } = await import("../pages/TasksPage");
  const original = { ...api };

  Object.assign(api, {
    authStatus: async () => ({ auth_required: false }),
    findingsPage: async (options: Parameters<typeof api.findingsPage>[0]): Promise<PageEnvelope<FindingSummary>> => {
      fixture.onFindingPage?.(options?.after);
      let rows = [...fixture.findings];
      if (options?.disposition) {
        const wanted = new Set(options.disposition.split(","));
        rows = rows.filter(finding => wanted.has(finding.disposition ?? "open"));
      }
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
    ...fixture.responses,
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  const router = createMemoryRouter(
    [
      {
        path: "/projects/:projectId/tasks",
        element: createElement(AuthProvider, null, createElement(ConfirmDialogProvider, null, createElement(TasksPage))),
      },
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

test("#2064 未绑定运行的开放待办可忽略，等待回复的运行在横幅和列表都不提供忽略", async (context) => {
  const pending = { node_type: "human", status: "open", updated_at: "2026-12-16T00:00:00Z", body_json: {} } as const;
  const nodes = [
    { ...pending, id: "free", title: "独立待办", job_id: null },
    { ...pending, id: "bound", title: "等待回复", job_id: "job-a" },
  ];
  const ignored: string[] = [];
  let release!: () => void;
  const lateSnapshot = new Promise<void>(resolve => { release = resolve; });
  const env = await mountTaskCanvasPage(context, {
    findings: [], facts: [], canvasNodes: nodes, lateSnapshot, initialUrl: "/projects/project-a/tasks/task-a?tab=jobs",
    responses: {
      jobsPage: async () => ({
        items: [{ id: "job-a", type: "analyze", status: "waiting_human", canvas_id: "task-a",
          created_at: pending.updated_at, payload_json: {}, agent_snapshot_json: {} }],
        has_more: false, next_cursor: null,
      }),
      canvasNode: async (_id: string, id: string) => ({ node: nodes.find(node => node.id === id) }),
      ignoreHumanIntervention: async (_id: string, id: string) => {
        ignored.push(id);
        return { node_id: id, status: "ignored", job_id: null, job_resumed: false, already_ignored: false };
      },
    },
  });
  try {
    const doc = env.dom.window.document;
    const banner = doc.querySelector('[aria-label="人工介入"]')!;
    const toggle = banner.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    if (toggle.getAttribute("aria-expanded") === "false") await act(async () => { toggle.click(); });
    const buttons = () => [...doc.querySelectorAll("button")].filter(b => b.textContent?.trim() === "忽略");
    assert.match(doc.querySelector(".run-actions")?.textContent ?? "", /回复/);
    assert.equal(buttons().length, 1);
    assert.ok(banner.contains(buttons()[0]));
    await act(async () => { buttons()[0]!.click(); });
    await env.flush();
    assert.deepEqual(ignored, ["free"]);
    assert.equal(buttons().length, 0);
    await act(async () => { release(); await lateSnapshot; });
    await env.flush();
    assert.equal(buttons().length, 0);
    assert.match(banner.textContent ?? "", /1 条待处理/);
    assert.match(doc.querySelector(".run-actions")?.textContent ?? "", /回复/);
    assert.doesNotMatch(doc.body.textContent ?? "", /已忽略并继续推进/);
  } finally {
    await env.cleanup();
  }
});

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

// #1824 只读取预置快照。订单页是样本，/projects/... 是查看该样本的控制台入口。
for (const initialFailure of [false, true]) {
  test(`#2068 报告时效区分刷新失败、恢复与已知过时，首轮失败 ${initialFailure}`, async context => {
    let phase = initialFailure ? "failed" : "fresh";
    const findings = [makeFinding("first", { verify_status: "confirmed" })];
    const env = await mountTaskCanvasPage(context, {
      findings, facts: [],
      report: { id: "rep", canvas_id: "task-a", project_id: "project-a", version: 1, status: "succeeded",
        report_job_id: null, input_uri: "sample/input", input_sha256: "a".repeat(64),
        markdown_uri: "sample/report", markdown_sha256: "b".repeat(64), sarif_uri: null, sarif_sha256: null,
        error: null, summary_json: { generated_at: "2026-02-01T00:00:00Z" },
        created_at: "2026-02-01T00:00:00Z", updated_at: "2026-02-01T00:00:00Z" },
      onFindingsSummary: async projectId => {
        if (phase === "failed") throw new Error("HTTP 503");
        return { ...summarizeFindings(projectId, findings), latest_updated_at: phase === "stale"
          ? "2026-03-01T00:00:00Z" : phase === "missing" ? null : "2026-01-01T00:00:00Z" };
      },
    });
    try {
      const doc = env.dom.window.document;
      const text = () => doc.body.textContent ?? "";
      assert.match(text(), initialFailure ? /时效暂未核实/ : /已同步/);
      if (initialFailure) assert.doesNotMatch(text(), /已同步/);
      phase = "fresh";
      await env.tick();
      assert.match(text(), /已同步/);
      for (phase of ["failed", "missing"]) {
        await env.tick();
        assert.match(text(), /时效暂未核实/);
        assert.doesNotMatch(text(), /已同步/);
        assert.equal(statValue(findStatCard(doc, "已确认")), "1");
        phase = "fresh";
        await env.tick();
        assert.match(text(), /已同步/);
      }
      phase = "stale";
      await env.tick();
      assert.match(text(), /已过时/);
      phase = "failed";
      await env.tick();
      assert.match(text(), /已过时/);
      assert.doesNotMatch(text(), /时效暂未核实|已同步/);
    } finally { await env.cleanup(); }
  });
}

for (const firstConfirmed of [false, true]) {
  test(`#2068 第 51 条已确认结论可查看，首页已有确认 ${firstConfirmed}`, async context => {
    const findings = Array.from({ length: 51 }, (_, i) => makeFinding(String(i), {
      verify_status: i === 50 || (firstConfirmed && i === 0) ? "confirmed" : "pending",
    }));
    const env = await mountTaskCanvasPage(context, { findings, facts: [] });
    try {
      const doc = env.dom.window.document;
      assert.doesNotMatch(doc.body.textContent ?? "", /还没有已确认结论/);
      assert.ok(doc.body.textContent?.includes(firstConfirmed ? "已展示 1 / 2 条已确认" : "已展示 0 / 1 条已确认"));
      const button = [...doc.querySelectorAll("button")].find(el => el.textContent?.includes("查看已确认发现"));
      assert.ok(button);
      await act(async () => button.click());
      await env.flush();
      assert.equal(new URLSearchParams(env.router.state.location.search).get("verify"), "confirmed");
      assert.match(doc.body.textContent ?? "", /Finding 50/);
    } finally { await env.cleanup(); }
  });
}

for (const includeHistory of [false, true]) {
  test(`#2068 第 51 条发现待人工时提示部分待办，按需查看且清除旧筛选（含历史记录 ${includeHistory}）`, async context => {
    const requests: Array<string | null | undefined> = [];
    const findings = Array.from({ length: 50 }, (_, i) => makeFinding(String(i)));
    findings.push(makeFinding("f51", { title: "仅末页待人工", verify_status: "needs_human" }));
    if (includeHistory) findings.push(makeFinding("f52", { title: "历史已确认", verify_status: "needs_human", disposition: "confirmed_vuln" }));
    const env = await mountTaskCanvasPage(context, {
      findings, facts: [], onFindingPage: after => requests.push(after),
      initialUrl: "/projects/project-a/tasks/task-a?severity=critical&profile=other&cursor=old",
    });
    try {
      const doc = env.dom.window.document;
      assert.equal(requests.length, 1);
      assert.ok(!requests[0]);
      assert.doesNotMatch(doc.body.textContent ?? "", /当前没有待处理事项/);
      assert.match(doc.body.textContent ?? "", /还有 1 条待人工发现未显示/);
    assert.ok([...doc.querySelectorAll("button")].some(el => el.textContent?.includes("查看任务运行")));
      const link = [...doc.querySelectorAll("button")].find(el => el.textContent?.includes("查看待人工发现"));
      assert.ok(link);
      await act(async () => { link.click(); });
      await env.flush();
      const query = new URLSearchParams(env.router.state.location.search);
      assert.equal(query.get("tab"), "findings");
      assert.equal(query.get("verify"), "needs_human");
      for (const key of ["profile", "severity", "cursor"]) assert.equal(query.has(key), false);
      assert.match(doc.body.textContent ?? "", /仅末页待人工/);
      assert.doesNotMatch(doc.body.textContent ?? "", /历史已确认/);
    } finally {
      await env.cleanup();
    }
  });
}

test("#2068 待人工技术状态已人工处置，首页与末页的历史记录都不再触发待办", async context => {
  const findings = Array.from({ length: 51 }, (_, i) => makeFinding(String(i)));
  findings[0] = makeFinding("historical", { verify_status: "needs_human", disposition: "confirmed_vuln" });
  findings[50] = makeFinding("duplicate", { verify_status: "needs_human", disposition: "duplicate" });
  const env = await mountTaskCanvasPage(context, { findings, facts: [] });
  try {
    const text = env.dom.window.document.body.textContent ?? "";
    assert.match(text, /当前没有待处理事项/);
    assert.doesNotMatch(text, /查看待人工发现|条待人工发现未显示|项待人工/);
  } finally {
    await env.cleanup();
  }
});

for (const state of ["零待办", "请求失败", "计数缺失"]) {
  test(`#2068 发现汇总${state}时区分零待办与未知`, async context => {
    const unavailable = state !== "零待办";
    const env = await mountTaskCanvasPage(context, {
      findings: Array.from({ length: 51 }, (_, i) => makeFinding(String(i))),
      facts: [], findingsSummaryError: state === "请求失败" ? "HTTP 500" : null,
      responses: state === "计数缺失" ? {
        projectFindingsSummary: async () => ({ verify_status: [{ key: "needs_human", count: 1 }] }),
      } : undefined,
    });
    try {
      const text = env.dom.window.document.body.textContent ?? "";
      assert.equal(text.includes("当前没有待处理事项"), !unavailable);
      assert.equal(text.includes("待人工发现数量暂不可用"), unavailable);
      assert.equal(text.includes("查看待人工发现"), unavailable);
      assert.equal(text.includes("已确认总数暂不可用"), unavailable);
      assert.equal(text.includes("还没有已确认结论"), !unavailable);
    } finally {
      await env.cleanup();
    }
  });
}

test("#2068 打开大任务只读首页与摘要，不沿游标预拉全部记录", async context => {
  const requests: Array<string | null | undefined> = [];
  const env = await mountTaskCanvasPage(context, {
    findings: [], facts: [],
    responses: { findingsPage: async (options: Parameters<typeof api.findingsPage>[0]) => {
      requests.push(options?.after);
      return { items: [makeFinding("first")], has_more: true, next_cursor: "next-page" };
    } },
  });
  try {
    await env.flush();
    assert.equal(requests.length, 1);
    assert.ok(!requests[0]);
  } finally {
    await env.cleanup();
  }
});

test("#1824 web-orders 1.0.0 的列表、工作台和报告按项目呈现同一批任务", async (context) => {
  const orders = "18240000-0000-4000-8000-000000000001";
  const stock = "18240000-0000-4000-8000-000000000002";
  const version = "1.0.0";
  const created = "2026-12-20T10:00:00Z";
  const ended = "2026-12-20T10:05:00Z";
  const projects = [{ id: orders, name: "web-orders" }, { id: stock, name: "web-stock" }];
  const page = new JSDOM('<main><h1>月度订单</h1><p>待发货 2 单</p></main>');
  const businessText = page.window.document.querySelector("p")!.textContent;
  page.window.close();
  const scenarios = [
    { key: "report", status: "succeeded" },
    { key: "pause-resume", status: "pending" },
    { key: "waiting-human", status: "waiting_human" },
    { key: "cancelled", status: "cancelled" },
    { key: "service-recovered", status: "failed" },
    { key: "no-contract", status: "succeeded" },
  ] as const;
  type Scenario = typeof scenarios[number];
  function record(key: Scenario["key"], index: number, status: Scenario["status"], project = projects[0]) {
    const id = `18241000-0000-4000-8000-00000000000${index}`;
    const done = status === "succeeded";
    const recovered = key === "service-recovered" && done;
    const finished = recovered ? "2026-12-20T10:07:00Z" : ended;
    const active = status === "waiting_human" || status === "pending";
    const title = `${project.name} ${version} · ${key}`;
    const jobId = `18242000-0000-4000-8000-0000000000${recovered ? 1 : 0}${index}`;
    const terminal = {
      last_terminal_job_id: active ? null : jobId,
      last_terminal_job_status: active ? null : status,
    };
    const canvas: CanvasSummary & { project_id: string } = {
      ...terminal,
      id, title, project_id: project.id, status: "active", archived_at: null, created_at: created,
      target_json: {
        content: title, target_environment: { software: project.name, version },
        execution_control: { paused: status === "pending" },
        ...(key === "no-contract" ? {} : { task_contract: normalizeTaskContract({
          schema_version: 1, template_id: "engineering", template_version: 1, objective: "汇总本地示例页",
          targets: [project.name], scope: [project.name], acceptance: ["保留原始数量"], evidence: ["页面正文"],
          stop_conditions: ["完成汇总"], required_actions: ["read"], allowed_actions: ["read"],
        }) }),
      },
      started_at: status === "pending" ? null : created, ended_at: active ? null : finished,
      active_count: Number(active), job_count: recovered ? 2 : 1,
      execution_state: status === "pending" ? "paused" : "running", execution_active_count: Number(status === "waiting_human"),
      pending_count: Number(status === "pending"), has_running_job: false,
      root_status: done ? "succeeded" : "active", report_status: done ? "succeeded" : null,
      last_job_id: jobId, last_job_status: status, last_job_priority: 1, last_job_at: recovered ? "2026-12-20T10:06:00Z" : created,
      open_human_request_count: Number(status === "waiting_human"),
      finding_count: 0, confirmed_count: 0,
    };
    const report: TaskReport | null = done ? {
      id: `report-${index}`, project_id: project.id, canvas_id: id, status: "succeeded", version: 1,
      report_job_id: null, input_uri: "sample/input", input_sha256: "a".repeat(64), summary_json: { generated_at: finished },
      markdown_uri: "sample/report", markdown_sha256: "b".repeat(64), sarif_uri: null, sarif_sha256: null,
      error: null, created_at: finished, updated_at: finished,
    } : null;
    const markdown = project.id === stock ? "# 对照库存\n\n库存 18 件"
      : `# 月度订单\n\n${businessText}\n\n${key === "no-contract" ? "未提供验收契约，目标未评估。" : "订单数据已汇总。"}`;
    return { canvas, report, markdown };
  }
  const rows = scenarios.map(({ key, status }, i) => record(key, i + 1, status));
  rows.push(record("report", 7, "succeeded", projects[1]));
  const byId = (id: string) => {
    const row = rows.find(item => item.canvas.id === id);
    assert.ok(row, `样本中没有任务 ${id}`);
    return row;
  };
  const network = context.mock.method(globalThis, "fetch", async () => { throw new Error("只允许预置的本地响应"); });
  context.mock.method(projectKnowledgeApi, "listCanvas", async () => ({ items: [], next_offset: null }));
  context.mock.method(goalAutopilotApi, "get", async (project_id: string) => ({
    project_id, ui_mode: "unset", current_round: null, in_flight_decision_job: null,
    waiting_human_tasks: [], latest_decision: null, decisions: [], past_rounds: [],
    slots: { project_limit: 2, occupied_slots: 0, free_slots: 2 },
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
  }));
  const list = (projectId: string) => `/projects/${projectId}/tasks`;
  const listAll = (projectId: string) => `${list(projectId)}?task_view=all`;
  const reads: string[] = [];
  const env = await mountTaskCanvasPage(context, {
    initialUrl: listAll(stock), findings: [], facts: [], canvasById: id => byId(id).canvas,
    responses: {
      projects: async () => projects.map(p => ({ ...p, description: "本地只读样本", status: "active" })),
      dashboardUsage: async () => null,
      canvases: async (projectId: string) => rows.map(row => row.canvas).filter(c => c.project_id === projectId),
      authMe: async () => ({ auth_required: false, authenticated: true, actor: null, user: null }),
      jobsPage: async ({ canvas_id }: { canvas_id: string }) => {
        const c = byId(canvas_id).canvas;
        const job = {
          id: c.last_job_id, project_id: c.project_id, canvas_id, type: "analyze", status: c.last_job_status,
          created_at: c.last_job_at, payload_json: {}, agent_snapshot_json: {},
          error: c.last_job_status === "failed" ? "示例服务暂不可用" : null,
        };
        const items = c.job_count === 2
          ? [job, { ...job, id: "18242000-0000-4000-8000-000000000005", status: "failed", created_at: created, error: "示例服务暂不可用" }]
          : [job];
        return { items, after: null, has_more: false, next_cursor: null };
      },
      projectReports: async (projectId: string, { canvas_id }: { canvas_id: string }) => {
        const { report } = byId(canvas_id);
        return { tasks: report?.project_id === projectId ? [{ canvas_id, task_reports: [report], finding_reports: [] }] : [] };
      },
      canvasReport: async () => { throw new TaskReportUnavailableError({
        reason: "root_not_ready", root_status: "active", min_verify_severity: null, blockers: [], blocking_findings: [],
      }); },
      reportCitations: async () => ({ recorded: true, items: [] }),
      reportMarkdown: async (id: string) => {
        reads.push(id);
        return rows.find(row => row.report?.id === id)!.markdown;
      },
    },
  });
  const doc = env.dom.window.document;
  const visit = async (url: string) => {
    await act(async () => { await env.router.navigate(url); });
    await env.flush();
  };
  const stats = () => [...doc.querySelectorAll('[aria-label="任务列表统计"] strong')].map(node => node.textContent);
  const hasButton = (root: Element, text: string) => [...root.querySelectorAll("button")]
    .some(button => !button.disabled && button.textContent?.trim() === text);
  const check = async (index: number, execution: string | null, recent: string, delivered: boolean) => {
    const { canvas } = rows[index];
    const url = `${list(orders)}/${canvas.id}`;
    await visit(listAll(orders));
    const card = doc.querySelector(`article a[href="${url}"]`)?.closest("article");
    assert.ok(card, canvas.title);
    assert.ok(card.textContent.includes(canvas.title), canvas.title);
    // 最近一次失败可直接显示在任务主状态，也可由最近运行标识；
    // 终态已完成与主状态胶囊同义时已去重（#2002），其余仍展示最近运行。
    if (recent === "失败") assert.match(card.textContent, /运行失败|最近运行 · 失败/);
    else if (recent === "已完成") assert.match(card.textContent, /已完成/);
    else assert.ok(card.textContent.includes(`最近运行 · ${recent}`), card.textContent);
    assert.equal(hasButton(card, "取消运行"), canvas.active_count > 0);
    const action = canvas.execution_state === "paused" ? "开始" : "暂停";
    const expectInlineAction = canvas.execution_state === "paused" || canvas.active_count > 0;
    assert.equal(hasButton(card, action), expectInlineAction);
    await visit(url);
    const header = doc.querySelector(".task-workbench-header");
    assert.ok(header);
    assert.ok(header.textContent?.includes(canvas.title));
    const chips = [...header.querySelectorAll('[aria-label="任务核心状态"] .ds-sem-chip')].map(node => node.textContent);
    const status = chips[0]?.replace(/^执行/, "").trim();
    assert.ok(status && [...card.querySelectorAll("span")].some(node => node.textContent === status), status);
    if (execution) assert.equal(status, execution);
    else assert.notEqual(status, "已完成", "取消或中断不得当成交付，主状态文案另见 #1821");
    assert.ok(chips.includes(delivered ? "交付已交付" : "交付未生成"), String(chips));
    assert.ok(hasButton(header, action));
    if (recent === "待人工") assert.doesNotMatch(doc.body.textContent ?? "", /已受理人工请求/, "仅有等待状态不能推定已受理");
    await visit(url + "?tab=jobs");
    const runs = [...doc.querySelectorAll("table tbody tr td:first-child .status-badge")].map(badge => badge.textContent.trim());
    const recovery = scenarios[index].key === "service-recovered";
    assert.deepEqual(runs, recovery && delivered ? [recent, "失败"] : [recent]);
    if (recovery) assert.match(doc.querySelector("table tbody")?.textContent ?? "", /示例服务暂不可用/);
    const previous = reads.length;
    await visit(url + "?tab=report");
    const text = doc.body.textContent ?? "";
    assert.doesNotMatch(text, /库存 18 件|web-stock/);
    assert.deepEqual(reads.slice(previous), delivered ? [`report-${index + 1}`] : []);
    if (!delivered) {
      assert.match(text, /任务报告尚未生成/);
      assert.doesNotMatch(text, /待发货 2 单/);
    } else {
      assert.match(text, /任务报告 v1/);
      assert.equal(text.match(/待发货 2 单/g)?.length, 1);
      if (scenarios[index].key === "no-contract") {
        assert.match(text, /未提供验收契约，目标未评估/);
        assert.doesNotMatch(text, /目标已达成|验收通过/);
      } else {
        assert.match(text, /订单数据已汇总/);
      }
    }
  };
  let passed = 0;
  let stockPassed = 0;
  try {
    await context.test("web-stock 1.0.0 · 对照项目单独计数，切回订单项目不保留库存记录", async () => {
      assert.deepEqual(stats(), ["1", "0", "0", "0"]);
      assert.match(doc.body.textContent ?? "", /web-stock/);
      await visit(`${list(stock)}/${rows[6].canvas.id}?tab=report`);
      assert.match(doc.body.textContent ?? "", /库存 18 件/);
      await visit(listAll(orders));
      assert.deepEqual(stats(), ["6", "1", "0", "0"]);
      assert.doesNotMatch(doc.body.textContent ?? "", /web-stock|库存 18 件/);
      stockPassed++;
    });
    for (const [i, { key }] of scenarios.entries()) {
      await context.test(`web-orders ${version} · ${key}`, async () => {
        if (key === "pause-resume") {
          await check(i, "已暂停", "等待中", false);
          rows[i].canvas.execution_state = "running";
          rows[i].canvas.target_json.execution_control = { paused: false };
          await check(i, "进行中", "等待中", false);
        } else if (key === "waiting-human") {
          await check(i, "进行中", "待人工", false);
        } else if (key === "cancelled") {
          await check(i, null, "已取消", false);
        } else if (key === "service-recovered") {
          await check(i, null, "失败", false);
          rows[i] = record(key, i + 1, "succeeded");
          await check(i, "已完成", "已完成", true);
          await check(i, "已完成", "已完成", true);
          assert.deepEqual(reads.slice(-2), ["report-5", "report-5"]);
        } else {
          await check(i, "已完成", "已完成", true);
        }
        passed++;
      });
    }
    await visit(listAll(orders));
    assert.deepEqual(stats(), ["6", "2", "0", "0"], "继续排队后仍没有实际运行，重读报告不增加任务");
    await visit(listAll(stock));
    assert.deepEqual(stats(), ["1", "0", "0", "0"]);
    assert.doesNotMatch(doc.body.textContent ?? "", /web-orders|待发货 2 单/);
    assert.equal(network.mock.callCount(), 0, "不应向外部或未预置接口发送请求");
  } finally {
    context.diagnostic(`web-stock ${version} 样本 1，通过 ${stockPassed}，失败 ${1 - stockPassed}，跳过 0（无）。仅作项目隔离对照。`);
    context.diagnostic(`web-orders ${version} 样本 ${scenarios.length}，通过 ${passed}，失败 ${scenarios.length - passed}，跳过 0（无）。真实运行质量未评估。`);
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

test("#1359 同任务串行轮询：慢响应不叠发、瞬时 504 保留已有统计并在下一轮恢复", async (context) => {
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
      if (factsCalls === 1) {
        const d = deferred<CanvasFactsSummary>();
        factsQueue.push(d);
        return d.promise;
      }
      if (factsCalls === 3) {
        return Promise.reject(new Error("HTTP 504 transient timeout"));
      }
      return Promise.resolve(summarizeFacts(canvasId, facts));
    },
    onFindingsSummary: (projectId) => {
      findingsCalls += 1;
      if (findingsCalls === 1) {
        const d = deferred<ProjectFindingsSummary>();
        findingsQueue.push(d);
        return d.promise;
      }
      if (findingsCalls === 3) {
        return Promise.reject(new Error("HTTP 504 transient timeout"));
      }
      return Promise.resolve(summarizeFindings(projectId, findings));
    },
  });

  try {
    const doc = env.dom.window.document;
    // 第 1 次请求挂起中：推进 5000ms 不得叠发第 2 次请求（严格单飞）
    assert.equal(factsCalls, 1);
    assert.equal(findingsCalls, 1);
    await env.tick();
    assert.equal(factsCalls, 1, "慢响应在途期间不得叠发第 2 次 factsSummary 请求");
    assert.equal(findingsCalls, 1, "慢响应在途期间不得叠发第 2 次 findingsSummary 请求");

    // 慢响应正常结算后正常渲染
    await act(async () => {
      factsQueue[0]!.resolve(summarizeFacts("task-a", facts));
      findingsQueue[0]!.resolve(summarizeFindings("project-a", findings));
    });
    await env.flush();
    assert.equal(statValue(findStatCard(doc, "待人工")), "1");
    assert.equal(statValue(findStatCard(doc, "待验证")), "1");
    assert.equal(statValue(findStatCard(doc, "已确认")), "0");

    // 数据更新后等待冷却到期，第 2 次串行轮询更新为 0/0/1
    facts[0] = { ...facts[0], verification_status: "verified" };
    findings[0] = { ...findings[0], verify_status: "confirmed" };
    await env.tick();
    assert.equal(factsCalls, 2);
    assert.equal(findingsCalls, 2);
    assert.equal(statValue(findStatCard(doc, "待人工")), "0", "第 2 次响应应将待人工更新为 0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0", "第 2 次响应应将待验证更新为 0");
    assert.equal(statValue(findStatCard(doc, "已确认")), "1", "第 2 次响应应将已确认更新为 1");

    // 第 3 次轮询遇到瞬时 504：必须保留已有有效统计，不得闪成「暂不可用」
    await env.tick();
    assert.equal(factsCalls, 3);
    assert.equal(findingsCalls, 3);
    assert.equal(statValue(findStatCard(doc, "待人工")), "0", "瞬时 504 不得将已有的待人工计数闪成暂不可用");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0", "瞬时 504 不得将已有的待验证计数闪成暂不可用");
    assert.equal(statValue(findStatCard(doc, "已确认")), "1", "瞬时 504 不得清空已确认计数");

    // 第 4 次轮询继续并成功恢复
    await env.tick();
    assert.equal(factsCalls, 4);
    assert.equal(findingsCalls, 4);
    assert.equal(statValue(findStatCard(doc, "待人工")), "0");
    assert.equal(statValue(findStatCard(doc, "待验证")), "0");
    assert.equal(statValue(findStatCard(doc, "已确认")), "1");
  } finally {
    await env.cleanup();
  }
});

test("TaskOverview surfaces read-only unfinished diagnostic and failed stage reason while keeping active tasks noise-free", async (context) => {
  const { createRoot } = await import("react-dom/client");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1",
  });
  const keys = ["window", "document", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: dom.window.HTMLElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Element", { value: dom.window.Element, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Node", { value: dom.window.Node, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Event", { value: dom.window.Event, configurable: true, writable: true });
  Object.defineProperty(globalThis, "MouseEvent", { value: dom.window.MouseEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, "ResizeObserver", { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });

  const { TaskOverview } = await import("./TaskOverview");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const diagnostic = {
    kind: "succeeded_unreported" as const,
    stop_reason: "最后结束的运行成功，暂无完成记录或报告；历史计划状态：前置子任务缺少留存输出，后续阶段已停止",
    blocker: "MISSING_COMPLETION_OR_REPORT",
    last_progress_source: "最后结束的运行成功",
    created_vs_finished_diverged: false,
    last_terminal_job_id: "00000000-0000-4000-8000-00000000000a",
    last_terminal_job_status: "succeeded",
    last_created_job_id: "00000000-0000-4000-8000-00000000000a",
    last_created_job_status: "succeeded",
    available_actions: ["查看最后结束的运行详情"],
    owner: "任务负责人",
    missing_evidence: "缺少完成记录或有效报告",
    read_only: true as const,
    authorizes_retry: false as const,
  };
  const baseOutcome = {
    objective: "检查 Plan v2 诊断展示",
    lifecycle: "unfinished" as const,
    lifecycle_reason: "运行已结束但未生成完成记录",
    confirmed_count: 0,
    pending_verification_count: 0,
    needs_human_count: 0,
    needs_human_fact_count: 0,
    conflict_count: 0,
    covered_scope: [],
    uncovered_scope: [],
    current_report_version: null,
    current_report_status: null,
    report_stale: false,
    last_updated_at: "2026-12-28T10:00:00Z",
    findings_stats_unavailable: false,
    facts_stats_unavailable: false,
  };
  const trace = [{
    id: "plan-1",
    kind: "plan" as const,
    title: "Plan v2（Hub 自主 DAG · 路线 r1）",
    status: "failed",
    reason: "停止原因：前置子任务缺少留存输出",
    source_refs: [],
    digest: null,
    created_at: "2026-12-28T10:00:00Z",
  }];

  try {
    await act(async () => {
      root.render(createElement(TaskOverview, {
        outcome: baseOutcome,
        actions: [],
        trace,
        confirmedFindings: [],
        unfinishedDiagnostic: diagnostic,
      }));
    });
    const diagRow = dom.window.document.querySelector('[aria-label="只读未收尾诊断"]');
    assert.ok(diagRow, "unfinished 态必须渲染只读未收尾诊断行");
    assert.match(diagRow.textContent ?? "", /前置子任务缺少留存输出，后续阶段已停止/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /当前没有待处理事项。/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /missing_output/);
    assert.match(dom.window.document.body.textContent ?? "", /停止原因：前置子任务缺少留存输出/);

    await act(async () => {
      root.render(createElement(TaskOverview, {
        outcome: { ...baseOutcome, lifecycle: "running", lifecycle_reason: "仍有 1 个活动运行" },
        actions: [],
        trace: [],
        confirmedFindings: [],
        unfinishedDiagnostic: diagnostic,
      }));
    });
    assert.equal(dom.window.document.querySelector('[aria-label="只读未收尾诊断"]'), null, "running 态不得显示未收尾警告");
    assert.match(dom.window.document.body.textContent ?? "", /当前没有待处理事项。/);
  } finally {
    await act(async () => { root.unmount(); });
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
  void context;
});

test("#2117 TaskOverview 冷加载渲染骨架态，就绪与统计失败态分别显示真实数据与「暂不可用」", async () => {
  const { createRoot } = await import("react-dom/client");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1",
  });
  const keys = ["window", "document", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: dom.window.HTMLElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Element", { value: dom.window.Element, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Node", { value: dom.window.Node, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Event", { value: dom.window.Event, configurable: true, writable: true });
  Object.defineProperty(globalThis, "MouseEvent", { value: dom.window.MouseEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, "ResizeObserver", { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });

  const { TaskOverview } = await import("./TaskOverview");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const coldOutcome = {
    objective: "尚未写明目标",
    lifecycle: "idle" as const,
    lifecycle_reason: "尚未创建运行",
    confirmed_count: 0,
    pending_verification_count: 0,
    needs_human_count: 0,
    needs_human_fact_count: 0,
    conflict_count: 0,
    covered_scope: [],
    uncovered_scope: [],
    current_report_version: null,
    current_report_status: null,
    report_stale: false,
    last_updated_at: "",
    findings_stats_unavailable: false,
    facts_stats_unavailable: false,
  };

  try {
    // 1. Cold load / unready state
    await act(async () => {
      root.render(createElement(TaskOverview, {
        outcome: coldOutcome,
        actions: [],
        trace: [],
        confirmedFindings: [],
        loading: true,
      }));
    });
    const busyNode = dom.window.document.querySelector('[aria-busy="true"]');
    assert.ok(busyNode, "冷加载期间必须标记 aria-busy=true");
    assert.equal(busyNode.getAttribute("aria-label"), "加载任务总览…");
    const loadingText = dom.window.document.body.textContent ?? "";
    assert.doesNotMatch(loadingText, /尚未写明目标/);
    assert.doesNotMatch(loadingText, /当前没有待处理事项/);
    assert.doesNotMatch(loadingText, /尚未生成/);
    assert.equal(dom.window.document.querySelector(".task-overview-stat-value"), null, "冷加载期间不得渲染 0 值统计数字");

    // 2. Loaded success state
    await act(async () => {
      root.render(createElement(TaskOverview, {
        outcome: {
          ...coldOutcome,
          objective: "核查鉴权边界",
          lifecycle: "running",
          lifecycle_reason: "正在运行",
          confirmed_count: 3,
          pending_verification_count: 2,
          needs_human_fact_count: 1,
          conflict_count: 0,
          current_report_version: 1,
          current_report_status: "succeeded",
        },
        actions: [],
        trace: [],
        confirmedFindings: [],
        loading: false,
      }));
    });
    assert.equal(dom.window.document.querySelector('[aria-busy="true"]'), null);
    assert.match(dom.window.document.body.textContent ?? "", /核查鉴权边界/);
    assert.equal(statValue(findStatCard(dom.window.document, "已确认")), "3");
    assert.equal(statValue(findStatCard(dom.window.document, "待验证")), "2");
    assert.equal(statValue(findStatCard(dom.window.document, "待人工")), "1");
    assert.equal(statValue(findStatCard(dom.window.document, "冲突")), "0");

    // 3. Stats failure state (not loading, not fake 0)
    await act(async () => {
      root.render(createElement(TaskOverview, {
        outcome: {
          ...coldOutcome,
          objective: "核查鉴权边界",
          findings_stats_unavailable: true,
          facts_stats_unavailable: true,
        },
        actions: [],
        trace: [],
        confirmedFindings: [],
        loading: false,
      }));
    });
    assert.equal(dom.window.document.querySelector('[aria-busy="true"]'), null);
    assert.equal(statValue(findStatCard(dom.window.document, "已确认")), "暂不可用");
    assert.equal(statValue(findStatCard(dom.window.document, "待验证")), "暂不可用");
    assert.equal(statValue(findStatCard(dom.window.document, "待人工")), "暂不可用");
    assert.equal(statValue(findStatCard(dom.window.document, "冲突")), "暂不可用");
  } finally {
    await act(async () => { root.unmount(); });
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("#2117 TaskCanvasPage 页面级冷加载：顶栏与总览统一就绪、报告独立占位、无假零与无闪烁", async (context) => {
  const canvasDef = createDeferred<CanvasSummary & { project_id: string }>();
  const factsDef = createDeferred<CanvasFactsSummary>();
  const findingsDef = createDeferred<ProjectFindingsSummary>();
  const reportDef = createDeferred<{
    project_id: string;
    tasks: Array<{
      canvas_id: string;
      title: string;
      kind: string;
      status: string;
      created_at: string;
      archived_at: null;
      task_reports: TaskReport[];
      finding_reports: never[];
    }>;
  }>();

  const env = await mountTaskCanvasPage(context, {
    findings: [makeFinding("f1", { verify_status: "confirmed" })],
    facts: [makeFact("fact-01", { verification_status: "needs_human" })],
    onCanvasLoad: () => canvasDef.promise,
    onFactsSummary: () => factsDef.promise,
    onFindingsSummary: () => findingsDef.promise,
    responses: {
      projectReports: () => reportDef.promise,
    },
  });
  try {
    const doc = env.dom.window.document;
    // 1. All pending: header shows loading, overview shows skeleton, no fallback or fake 0s.
    assert.match(doc.body.textContent ?? "", /状态加载中…/);
    assert.ok(doc.querySelector('[aria-busy="true"][aria-label="加载任务总览…"]'));
    assert.doesNotMatch(doc.body.textContent ?? "", /尚未写明目标|尚未生成|当前没有待处理事项/);

    // 2. Meta resolves first while stats & report still pending: header & overview BOTH stay loading.
    await act(async () => {
      canvasDef.resolve({
        id: "task-a",
        title: "异步冷加载任务",
        project_id: "project-a",
        status: "active",
        created_at: "2026-01-01T00:00:00Z",
        target_json: { content: "验证首屏异步顺序" },
      } as unknown as CanvasSummary & { project_id: string });
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(doc.body.textContent ?? "", /异步冷加载任务/);
    assert.match(doc.body.textContent ?? "", /状态加载中…/, "meta 先到但统计未返回时顶栏不得闪烁假零");
    assert.ok(doc.querySelector('[aria-busy="true"][aria-label="加载任务总览…"]'));

    // 3. Stats resolve while report is still pending: overview shows real stats, report shows loading (not 尚未生成).
    await act(async () => {
      factsDef.resolve(summarizeFacts("task-a", [makeFact("fact-01", { verification_status: "needs_human" })]));
      findingsDef.resolve(summarizeFindings("project-a", [makeFinding("f1", { verify_status: "confirmed" })]));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(doc.querySelector('[aria-busy="true"][aria-label="加载任务总览…"]'), null);
    assert.equal(statValue(findStatCard(doc, "已确认")), "1");
    assert.equal(statValue(findStatCard(doc, "待人工")), "1");
    assert.ok(doc.querySelector('[aria-busy="true"][aria-label="加载报告状态…"]'), "报告在途期间应显示加载占位");
    assert.doesNotMatch(doc.body.textContent ?? "", /尚未生成|报告未生成|交付未生成/);

    // 4. Report resolves: report card displays version.
    await act(async () => {
      reportDef.resolve({
        project_id: "project-a",
        tasks: [{
          canvas_id: "task-a",
          title: "异步冷加载任务",
          kind: "standard",
          status: "succeeded",
          created_at: "2026-01-01T00:00:00Z",
          archived_at: null,
          task_reports: [{
            id: "rep-2",
            canvas_id: "task-a",
            project_id: "project-a",
            version: 2,
            status: "succeeded",
            title: "已生成报告",
            summary_json: {},
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          } as unknown as TaskReport],
          finding_reports: [],
        }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(doc.querySelector('[aria-busy="true"][aria-label="加载报告状态…"]'), null);
    assert.match(doc.body.textContent ?? "", /v2/);
  } finally {
    await env.cleanup();
  }
});

test("#2117 TaskCanvasPage 元数据首屏加载失败时展示错误与重试入口，点击重试可恢复", async (context) => {
  let attempts = 0;
  const env = await mountTaskCanvasPage(context, {
    findings: [],
    facts: [],
    onCanvasLoad: async (canvasId) => {
      attempts += 1;
      if (attempts === 1) throw new Error("HTTP 503 service unavailable");
      return {
        id: canvasId,
        title: "重试恢复后的任务",
        project_id: "project-a",
        status: "active",
        created_at: "2026-01-01T00:00:00Z",
        target_json: { content: "重试恢复成功" },
      } as unknown as CanvasSummary & { project_id: string };
    },
  });
  try {
    const doc = env.dom.window.document;
    const alertBox = doc.querySelector('[role="alert"]');
    assert.ok(alertBox, "首屏元数据失败必须展示错误态而不是卡死在骨架");
    assert.match(alertBox.textContent ?? "", /任务信息加载失败/);
    assert.doesNotMatch(doc.querySelector(".task-workbench-header")?.textContent ?? "", /加载任务…|状态加载中/);
    assert.match(alertBox.textContent ?? "", /HTTP 503 service unavailable/);
    assert.equal(doc.querySelector('[aria-busy="true"][aria-label="加载任务总览…"]'), null);

    const retryBtn = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "重试");
    assert.ok(retryBtn, "错误态必须提供重试按钮");
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(attempts, 2);
    assert.equal(doc.querySelector('[role="alert"]'), null);
    assert.match(doc.body.textContent ?? "", /重试恢复后的任务/);
    assert.match(doc.body.textContent ?? "", /重试恢复成功/);
  } finally {
    await env.cleanup();
  }
});

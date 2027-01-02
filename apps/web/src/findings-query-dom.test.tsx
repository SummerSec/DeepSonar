import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, Profiler } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import { api, type AuthMe, type FindingDetail, type FindingSummary, type PageEnvelope, type ProjectFindingsSummary } from "./api";
import { AuthProvider, useAuth } from "./auth";
import { FindingDetailPanel } from "./FindingDetailPanel";
import { FindingLocation } from "./FindingLocation";
import { FindingDispositionEditor } from "./FindingDispositionEditor";
import { FINDING_VERIFY_OPTIONS } from "./finding-verification";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { ProjectReportsPage } from "./pages/ProjectReportsPage";
import { DEFAULT_HIDDEN_FINDING_COLUMNS, FindingsPage } from "./pages/FindingsPage";
import { ApiRequestError } from "./login-error";
import { formatTime } from "./ui";
import { useFindingsQuery } from "./useFindingsQuery";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function finding(id: string): FindingSummary {
  return {
    id, title: id, project_id: "project-a", job_id: "job-a", node_id: null,
    fingerprint: id, severity: "high", profile: "security.vulnerability", category: null,
    tags_json: [], evidence_refs_json: [], scoring_json: {}, location: null, summary: null,
    verify_status: "pending", disposition: "open", created_at: "2026-01-01T00:00:00.000Z",
  };
}
function page(id: string, next: string | null = null): PageEnvelope<FindingSummary> {
  return { items: [finding(id)], after: null, next_cursor: next, has_more: Boolean(next), watermark: "now", live: false };
}
const summary: ProjectFindingsSummary = {
  project_id: "project-a", total: 1, project_total: 1, list_window: 500, truncated: false,
  profiles: [{ key: "security.vulnerability", count: 1 }], severity: [{ key: "high", count: 1 }],
  verify_status: [{ key: "pending", count: 1 }], disposition: [{ key: "open", count: 1 }], canvases: [],
};

async function setup() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = globalThis as unknown as Record<string, unknown>;
  const replacements: Record<string, unknown> = {
    window: dom.window, localStorage: dom.window.localStorage, navigator: dom.window.navigator, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const originalStatus = api.authStatus;
  api.authStatus = async () => ({ auth_required: false, has_users: true, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 1 });
  const originalPage = api.findingsPage;
  const originalSummary = api.projectFindingsSummary;
  const requests: Array<{ options: Parameters<typeof api.findingsPage>[0]; pending: ReturnType<typeof deferred<PageEnvelope<FindingSummary>>> }> = [];
  api.findingsPage = (options) => {
    const pending = deferred<PageEnvelope<FindingSummary>>();
    requests.push({ options, pending });
    return pending.promise;
  };
  api.projectFindingsSummary = async () => summary;
  const container = dom.window.document.getElementById("root")!;
  // 先安装 DOM，再让 React 检测输入事件支持。
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  let renders = 0;
  const onRender = () => {
    // Bound a regression rather than allowing the original effect loop to hang the test process.
    assert.ok(++renders < 40, "query change must settle without an update-depth loop");
  };
  return {
    root, container, requests, onRender, renders: () => renders,
    async cleanup() {
      await act(async () => root.unmount());
      api.authStatus = originalStatus;
      api.findingsPage = originalPage;
      api.projectFindingsSummary = originalSummary;
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globals[key];
      }
    },
  };
}

test("finding drawer announces copy success and denial in the pre-mounted status region", async () => {
  const env = await setup();
  const originalFinding = api.finding;
  api.finding = () => deferred<FindingDetail>().promise;
  try {
    await act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
      <FindingDetailPanel findingId="151fc2c7-5823-44d0-bb8b-3e2d059aa4ac" onClose={() => {}} />
    </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
    const status = document.querySelector('header [role="status"]');
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="复制完整 Finding ID"]');
    assert.ok(status && button);
    assert.equal(status.textContent, "");
    document.execCommand = () => true;
    await act(async () => button.click());
    assert.equal(status.textContent, "已复制 Finding ID");
    document.execCommand = () => false;
    await act(async () => button.click());
    assert.match(status.textContent, /^复制失败/);
    assert.ok(status.isConnected);
  } finally {
    api.finding = originalFinding;
    await env.cleanup();
  }
});

test("FindingsPage survives slow filter/page changes and ignores superseded responses", async () => {
  const env = await setup();
  const router = createMemoryRouter([{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }], {
    initialEntries: ["/projects/project-a/findings?panel=risk"],
  });
  try {
    await act(async () => env.root.render(<Profiler id="findings" onRender={env.onRender}><RouterProvider router={router} /></Profiler>));
    assert.equal(env.requests.length, 1);
    const first = page("initial", "page-two");
    first.items[0]!.tags_json = ["known_issue", "TODO(普通维护备注)", "TODO(crbug.com/123456)"];
    await act(async () => env.requests[0].pending.resolve(first));
    assert.match(env.container.textContent ?? "", /已标记为已知问题 · crbug\.com\/123456/);
    assert.doesNotMatch(env.container.textContent ?? "", /普通维护备注/);
    const checkbox = env.container.querySelector<HTMLInputElement>('input[aria-label="选择 initial"]')!;
    await act(async () => checkbox.click());
    assert.equal(checkbox.checked, true);

    await act(async () => router.navigate("?panel=risk&severity=high"));
    assert.equal(env.requests.length, 2);
    assert.equal(env.requests[1].options?.severity, "high");
    assert.ok(!env.container.textContent?.includes("initial"), "old records disappear while new filter is pending");
    await act(async () => env.requests[1].pending.resolve(page("filtered", "page-two")));
    assert.ok(env.container.textContent?.includes("filtered"));
    assert.equal(env.container.querySelector<HTMLInputElement>('input[aria-label="选择 filtered"]')?.checked, false);

    const next = Array.from(env.container.querySelectorAll("button")).find((button) => button.textContent === "下一页")!;
    await act(async () => next.click());
    assert.equal(router.state.location.search.includes("cursor=page-two"), true);
    assert.equal(env.requests[2].options?.after, "page-two");
    assert.equal(env.requests[2].options?.severity, "high");
    assert.ok(!env.container.textContent?.includes("filtered"));
    await act(async () => env.requests[2].pending.resolve(page("second-page")));
    assert.ok(env.container.textContent?.includes("second-page"));

    await act(async () => router.navigate("?severity=low"));
    await act(async () => router.navigate("?severity=medium"));
    await act(async () => env.requests[4].pending.resolve(page("new-response")));
    await act(async () => env.requests[3].pending.resolve(page("stale-response")));
    assert.ok(env.container.textContent?.includes("new-response"));
    assert.ok(!env.container.textContent?.includes("stale-response"));
    assert.ok(env.renders() < 40);
  } finally {
    router.dispose();
    await env.cleanup();
  }
});

test("risk dates keep other filters and reset the cursor even during a slow request", async () => {
  const env = await setup();
  const router = createMemoryRouter([{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }], {
    initialEntries: ["/projects/project-a/findings?severity=high&cursor=two&q=query"],
  });
  const button = (label: string) => Array.from(env.container.querySelectorAll("button")).find(b => b.textContent === label)!;
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    await act(async () => button("近 7 天").click());
    const options = env.requests[1].options!;
    assert.equal(options.after, null);
    assert.ok(options.time_from && options.time_before);
    assert.equal(options.severity, "high");
    assert.equal(options.q, "query");
    await act(async () => button("全部时间").click());
    assert.equal(env.requests[2].options?.time_from, undefined);
    assert.equal(env.requests[2].options?.severity, "high");
    await act(async () => env.requests[2].pending.resolve(page("current-results")));
    await act(async () => env.requests[1].pending.resolve(page("obsolete-day")));
    assert.match(env.container.textContent!, /current-results/);
    assert.doesNotMatch(env.container.textContent!, /obsolete-day/);
  } finally {
    router.dispose();
    await env.cleanup();
  }
});

test("report generation filter ignores older replies and never invents an ungenerated task report", async () => {
  const env = await setup();
  const original = api.projectReports;
  const late = deferred<Awaited<ReturnType<typeof original>>>();
  api.projectReports = async (project_id, opts) => opts?.range ? {
    project_id, tasks: [{
      canvas_id: "c", title: "task", status: "active", kind: "standard", created_at: "2026-01-01", archived_at: null,
      task_reports: [], finding_reports: [{
        finding_id: "f", title: "matched-report", severity: "low", verify_status: "confirmed",
        report: { id: "version-1", status: "succeeded", version: 1, summary_json: { generated_at: opts.range.time_from } } as import("./api").FindingReport,
      }],
    }],
  } : late.promise;
  const router = createMemoryRouter([{ path: "/projects/:projectId/reports", element: <ProjectReportsPage /> }], {
    initialEntries: ["/projects/project-a/reports"],
  });
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    await act(async () => Array.from(env.container.querySelectorAll("button")).find(b => b.textContent === "今天")!.click());
    await act(async () => late.resolve({ project_id: "project-a", tasks: [] }));
    assert.match(env.container.textContent!, /matched-report/);
    assert.equal(env.container.querySelectorAll('[aria-label="交付物队列"] li').length, 1);
    assert.match(env.container.textContent!, /查看此版本/);
  } finally {
    api.projectReports = original;
    router.dispose();
    await env.cleanup();
  }
});

test("useFindingsQuery keeps the pending rows identity stable across parent rerenders", async () => {
  const env = await setup();
  let latest: ReturnType<typeof useFindingsQuery> | undefined;
  function Probe({ severity }: { severity: string }) {
    latest = useFindingsQuery("project", "project-a", { project_id: "project-a", severity }, null);
    return <span>{latest.loading ? "loading" : latest.rows.map((row) => row.title).join(",")}</span>;
  }
  try {
    await act(async () => env.root.render(<Probe severity="high" />));
    await act(async () => env.requests[0].pending.resolve(page("initial")));
    await act(async () => env.root.render(<Probe severity="low" />));
    const pendingRows = latest!.rows;
    assert.equal(latest!.loading, true);
    await act(async () => env.root.render(<Probe severity="low" />));
    assert.equal(latest!.rows, pendingRows);
    assert.equal(env.requests.length, 2, "parent rerender must not restart the request");
    await act(async () => env.requests[1].pending.reject(new Error("403 revoked")));
    assert.equal(latest!.loading, false);
    assert.deepEqual(latest!.rows, []);
    assert.equal(latest!.summary, null);
    assert.match(latest!.error!, /403 revoked/);
  } finally {
    await env.cleanup();
  }
});

test("task queries filter on the server, reset pages and ignore late responses after switching states", async () => {
  const env = await setup();
  let latest: ReturnType<typeof useFindingsQuery>;
  function Probe({ status, after = null, enabled = true, canvas = "task-a" }: {
    status?: string; after?: string | null; enabled?: boolean; canvas?: string;
  }) {
    latest = useFindingsQuery("global", undefined, { canvas_id: canvas, verify_status: status }, after, enabled);
    return <span>{latest.error ?? latest.rows.map(row => row.title).join(",")}</span>;
  }
  const render = async (props: Parameters<typeof Probe>[0]) => {
    await act(async () => env.root.render(<Probe {...props} />));
  };
  try {
    await render({ enabled: false });
    assert.equal(env.requests.length, 0, "inactive task views must not query global findings");
    await render({});
    await act(async () => env.requests[0].pending.resolve(page("first-50", "page-two")));
    await render({ status: "refuted,inconclusive" });
    assert.deepEqual(latest!.rows, [], "previous filter rows disappear immediately");
    assert.deepEqual(env.requests[1].options, { canvas_id: "task-a", verify_status: "refuted,inconclusive", after: null, limit: 50 });
    await act(async () => env.requests[1].pending.resolve(page("match-beyond-first-50", "filtered-next")));
    assert.equal(env.container.textContent, "match-beyond-first-50");
    await render({ status: "refuted,inconclusive", after: "filtered-next" });
    assert.equal(env.requests[2].options?.verify_status, "refuted,inconclusive");
    assert.equal(env.requests[2].options?.after, "filtered-next");
    await render({ status: "needs_human" });
    await act(async () => env.requests[3].pending.resolve(page("current")));
    await act(async () => env.requests[2].pending.resolve(page("stale-page")));
    assert.equal(env.container.textContent, "current");
    await render({ enabled: false });
    await render({ status: "needs_human" });
    assert.deepEqual(latest!.rows, [], "reactivation must not revive previously successful rows");
    assert.equal(latest!.nextCursor, null);
    assert.equal(latest!.loading, true);
    await act(async () => env.requests[4].pending.resolve(page("reactivated")));
    await render({});
    await act(async () => env.requests[5].pending.reject(new Error("403 revoked")));
    assert.deepEqual(latest!.rows, []);
    assert.match(latest!.error!, /403 revoked/);
    await render({ canvas: "task-b" });
    assert.equal(env.requests[6].options?.canvas_id, "task-b");
    assert.deepEqual(latest!.rows, []);
    await render({ enabled: false });
    await act(async () => env.requests[6].pending.resolve(page("old-task")));
    assert.deepEqual(latest!.rows, []);
  } finally {
    await env.cleanup();
  }
});

test("copying a Finding location preserves all paths and reports clipboard denial", async () => {
  const env = await setup();
  const written: string[] = [];
  const location = "src/first.ts:18;\n  src/second.ts:24";
  try {
    const clipboard = { writeText: async (text: string) => { written.push(text); } };
    Object.defineProperty(navigator, "clipboard", { value: clipboard });
    await act(async () => env.root.render(<FindingLocation location={location} />));
    const status = env.container.querySelector('[role="status"]')!;
    assert.equal(status.textContent, "");
    assert.ok(status.classList.contains("empty:sr-only"));
    const button = env.container.querySelector<HTMLButtonElement>('button[aria-label="复制代码位置"]')!;
    await act(async () => button.click());
    assert.deepEqual(written, [location]);
    assert.equal(status.textContent, "已复制");
    clipboard.writeText = async () => { throw new Error("denied"); };
    await act(async () => button.click());
    assert.match(status.textContent ?? "", /复制失败/);
  } finally {
    await env.cleanup();
  }
});

test("重复处置在风险汇总、列表和筛选器中使用同一中文名（#2102）", async () => {
  const env = await setup();
  api.projectFindingsSummary = async () => ({ ...summary, disposition: [{ key: "duplicate", count: 1 }] });
  const router = createMemoryRouter([{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }], {
    initialEntries: ["/projects/project-a/findings?cursor=next"],
  });
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    const result = page("合成记录");
    result.items[0].disposition = "duplicate";
    await act(async () => env.requests[0].pending.resolve(result));
    assert.match(env.container.textContent ?? "", /处置 · 重复（已提交）/);
    const chip = Array.from(env.container.querySelectorAll<HTMLButtonElement>('[aria-label="项目风险汇总"] button'))
      .find(button => button.textContent === "重复（已提交） 1");
    assert.ok(chip);
    await act(async () => chip.click());
    assert.equal(env.requests[1].options?.disposition, "duplicate");
    assert.equal(env.requests[1].options?.after, null);
    assert.equal(env.container.querySelector('[aria-label="按处置状态筛选"]')?.textContent, "重复（已提交）");
    assert.doesNotMatch(env.container.textContent ?? "", /duplicate/);
  } finally {
    router.dispose();
    await env.cleanup();
  }
});

const target = { ...finding("target-a"), title: "原始记录", canvas_title: "另一任务" };
function dispositionDetail(id: string, saved: boolean): FindingDetail {
  return {
    verification_control: null,
    finding: { ...finding(id), raw_json: {}, source_job_type: "analyze", source_job_status: "succeeded",
      disposition: saved ? "duplicate" : "open", duplicate_of: saved ? target.id : null, disposition_note: "同一问题" },
    verification_jobs: [], verification_rounds: [], source_events: [],
    trace: {
      source: { job_id: "job-a", job_type: "analyze", job_status: "succeeded", node_id: null,
        job_node_id: null, canvas_id: "task-a", at: "2026-01-01T00:00:00.000Z" },
      evidence: { review: [], test: [] }, rounds: [], intents: [], hubs: [],
      flow: { nodes: [], edges: [] }, gaps: [], node_ids: [], edge_ids: [],
    },
    disposition_history: saved ? [
      { disposition: "duplicate", duplicate_of: "original-b", by: "经办人", at: null, note: null, evidence: [] },
      { disposition: "duplicate", duplicate_of: "previous-record", by: "经办人", at: null, note: "", evidence: [] },
      { disposition: "duplicate", duplicate_of: null, by: "经办人", at: null, note: null, evidence: [] },
    ] : [],
    derived_from_findings: [{ ...target, canvas_id: null, disposition: "duplicate" }],
  };
}

function dispositionButton(label: string) {
  const found = Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
  assert.ok(found, label);
  return found;
}

test("#2102 真实登录区分权限核实、授权和拒绝，切号或切换记录不能沿用旧内容", async (t) => {
  const env = await setup();
  const status = await api.authStatus();
  api.authStatus = async () => ({ ...status, auth_required: true });
  const user = { id: "user-a", username: "合成操作员", display_name: "经办人", role: "operator" as const,
    status: "active" as const, last_login_at: null, created_at: "2026-01-01T00:00:00Z" };
  t.mock.method(api, "login", async () => ({ user, token: crypto.randomUUID(), expires_at: "2027-02-01T00:00:00Z" }));
  const operator: AuthMe = { auth_required: true, authenticated: true, user,
    actor: { type: "user", name: user.username, role: user.role, scopes: ["findings:read", "findings:write"] } };
  const viewer: AuthMe = { ...operator, user: null,
    actor: { type: "api_token", name: "合成只读", role: null, scopes: ["findings:read"] } };
  let me = deferred<AuthMe>();
  t.mock.method(api, "authMe", () => me.promise);
  const reads: string[] = [];
  const late = deferred<FindingDetail>();
  t.mock.method(api, "finding", async (id: string) => {
    reads.push(id);
    if (id === "被拒记录" && reads.filter(value => value === id).length === 1) throw Object.assign(new Error(), { status: 403 });
    if (id === "延迟记录") return late.promise;
    return dispositionDetail(id, false);
  });
  let session!: ReturnType<typeof useAuth>;
  function Probe({ id }: { id: string }) {
    session = useAuth();
    return session.me?.authenticated ? <FindingDetailPanel findingId={id} onClose={() => {}} /> : null;
  }
  const render = (id: string) => act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
    <Probe id={id} />
  </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
  const text = () => document.body.textContent ?? "";
  try {
    await render("私有记录");
    await act(async () => session.login(user.username, crypto.randomUUID()));
    assert.match(text(), /正在确认查看权限/);
    assert.doesNotMatch(text(), /无权|私有记录/);
    assert.equal(reads.length, 0);
    await act(async () => me.reject(Object.assign(new Error("保密内容"), { status: 503 })));
    assert.match(text(), /暂时无法确认查看权限/);
    assert.doesNotMatch(text(), /无权|保密内容|私有记录/);
    me = deferred<AuthMe>();
    await act(async () => dispositionButton("重新确认").click());
    await act(async () => me.resolve(operator));
    assert.match(text(), /私有记录/);
    assert.ok(dispositionButton("重复（已提交）"));
    await render("被拒记录");
    assert.match(text(), /无权查看此记录/);
    await render("其他记录");
    await render("被拒记录");
    assert.match(text(), /被拒记录/);
    assert.doesNotMatch(text(), /无权/);
    await render("延迟记录");
    me = deferred<AuthMe>();
    const token = crypto.randomUUID();
    await act(async () => session.setToken(token));
    assert.match(text(), /正在确认查看权限/);
    await act(async () => session.setToken(token));
    await render("只读记录");
    await act(async () => me.resolve(viewer));
    await act(async () => late.resolve(dispositionDetail("延迟记录", true)));
    assert.match(text(), /只读记录/);
    const verified = session.permissionRevision;
    await act(async () => session.setToken(token));
    await act(async () => session.refresh());
    assert.equal(session.permissionRevision, verified, "重复设置已确认的令牌不能切换授权范围");
    assert.match(document.querySelector('aside aside')?.textContent ?? "", /待处置/);
    assert.doesNotMatch(text(), /延迟记录|经办人/);
    assert.equal(document.querySelector('textarea[placeholder^="状态备注"]'), null);
    me = deferred<AuthMe>();
    me.resolve({ ...viewer, actor: { ...viewer.actor!, scopes: [] } });
    await act(async () => session.refresh());
    assert.match(text(), /无权查看此记录/);
    assert.doesNotMatch(text(), /只读记录|同一问题/);
    me = deferred<AuthMe>();
    me.resolve(operator);
    await act(async () => session.refresh());
    assert.ok(dispositionButton("重复（已提交）"));
    const beforeClear = reads.length;
    await act(async () => session.setToken(""));
    assert.equal(session.me?.authenticated, false, "清空本地令牌必须结束认证态");
    assert.doesNotMatch(text(), /只读记录|正在确认|同一问题/);
    assert.equal(reads.length, beforeClear);
    await act(async () => session.login(user.username, crypto.randomUUID()));
    assert.ok(dispositionButton("重复（已提交）"));
    assert.equal(reads.length, beforeClear + 1);
  } finally {
    await env.cleanup();
  }
});

const commentField = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="讨论处置"]');

async function writeField(field: HTMLTextAreaElement | HTMLInputElement | null, value: string) {
  assert.ok(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const writeComment = (value: string) => writeField(commentField(), value);

test("#2102 同范围复核不重挂，临时失败先隐藏，权限恢复后续编，变更范围清除草稿", async (t) => {
  const env = await setup();
  const status = await api.authStatus();
  let failure: "status" | "me" | "denied" | null = null;
  const actor = { type: "api_token", name: "合成经办人", role: null, project_id: "project-a", scopes: ["findings:read", "findings:write"] };
  const denied = (status: number) => Object.assign(new Error("不可回显"), { status });
  api.authStatus = async () => {
    if (failure === "status") throw denied(503);
    return { ...status, auth_required: true };
  };
  t.mock.method(api, "authMe", async () => {
    if (failure) throw denied(failure === "denied" ? 403 : 503);
    return { authenticated: true, auth_required: true, actor: structuredClone(actor), user: null };
  });
  const reads = t.mock.method(api, "finding", async (id: string) => {
    const detail = dispositionDetail(id, false);
    return { ...detail, finding: { ...detail.finding, project_id: actor.project_id } };
  });
  const candidates = t.mock.method(api, "findingDuplicates", async () => ({ items: [{ ...target, project_id: actor.project_id }] }));
  const comments = t.mock.method(api, "addFindingComment", async () => assert.fail("恢复草稿不得发布评论"));
  let session!: ReturnType<typeof useAuth>;
  function Probe({ id }: { id: string }) {
    session = useAuth();
    return session.me?.authenticated ? <FindingDetailPanel findingId={id} onClose={() => {}} /> : null;
  }
  const render = (id: string) => act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
    <Probe id={id} />
  </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
  const note = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="状态备注"]');
  const picker = () => document.querySelector<HTMLButtonElement>('[aria-label="关联原记录"]');
  const refresh = () => act(async () => session.refresh());
  const verify = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="强制验证"]');
  const url = () => document.querySelector<HTMLInputElement>('input[placeholder^="https://"]');
  const title = () => document.querySelector<HTMLInputElement>('input[placeholder="标题（可选）"]');
  const linkType = () => document.querySelector<HTMLButtonElement>('[aria-label="链接类型"]');
  const edit = async () => {
    await writeField(verify(), "私有验证原因");
    await act(async () => dispositionButton("+ 添加链接").click());
    await writeField(url(), "http://127.0.0.1/私有链接");
    await writeField(title(), "私有标题");
    await act(async () => linkType()!.click());
    await act(async () => dispositionButton("工单").click());
    await writeComment("私有评论草稿");
    await act(async () => dispositionButton("重复（已提交）").click());
    await act(async () => picker()!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(note(), "私有草稿");
      note()!.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };
  const checkDraft = () => {
    assert.equal(verify()?.value, "私有验证原因");
    assert.equal(url()?.value, "http://127.0.0.1/私有链接");
    assert.equal(title()?.value, "私有标题");
    assert.equal(linkType()?.textContent, "工单");
    assert.equal(commentField()?.value, "私有评论草稿", "权限恢复后保留尚未提交的普通评论");
    assert.equal(note()?.value, "私有草稿");
    assert.match(picker()?.textContent ?? "", /原始记录/);
  };
  const checkCleared = () => {
    assert.equal(verify()?.value, "");
    assert.equal(url(), null);
    assert.equal(commentField()?.value, "");
    assert.equal(note()?.value, "同一问题");
    assert.equal(picker(), null);
  };
  try {
    await render("私有记录");
    await act(async () => session.setToken(crypto.randomUUID()));
    await edit();
    const textarea = note()!;
    textarea.focus();
    textarea.setSelectionRange(1, 3);
    actor.scopes.reverse();
    await refresh();
    await refresh();
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(candidates.mock.callCount(), 1);
    assert.ok(document.activeElement === textarea);
    assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [1, 3]);
    checkDraft();
    const comment = commentField()!;
    comment.focus();
    comment.setSelectionRange(2, 5);
    await refresh();
    assert.ok(document.activeElement === comment);
    assert.deepEqual([comment.selectionStart, comment.selectionEnd], [2, 5]);
    checkDraft();
    for (const kind of ["me", "status"] as const) {
      failure = kind;
      await refresh();
      assert.match(document.body.textContent ?? "", /暂时无法确认查看权限/);
      assert.doesNotMatch(document.body.textContent ?? "", /私有|原始记录|不可回显/);
      assert.equal(note(), null);
      assert.equal(picker(), null);
      assert.equal(commentField(), null);
      assert.equal(verify(), null);
      assert.equal(url(), null);
      assert.doesNotMatch(JSON.stringify([localStorage, window.sessionStorage]), /私有|target-a/);
      failure = null;
      await act(async () => dispositionButton("重新确认").click());
      checkDraft();
    }
    actor.scopes = ["findings:read"];
    await refresh();
    assert.equal(note(), null);
    assert.equal(commentField(), null);
    assert.equal(picker(), null);
    actor.scopes.push("findings:write");
    await refresh();
    checkCleared();
    await edit();
    actor.name = "另一经办人";
    await refresh();
    checkCleared();
    await edit();
    actor.project_id = "project-b";
    await refresh();
    checkCleared();
    await edit();
    await render("其他记录");
    await render("私有记录");
    checkCleared();
    await edit();
    failure = "denied";
    await refresh();
    assert.match(document.body.textContent ?? "", /当前无权查看此记录/);
    failure = null;
    await refresh();
    checkCleared();
    await edit();
    await act(async () => session.setToken(""));
    await act(async () => session.setToken(crypto.randomUUID()));
    checkCleared();
    assert.equal(comments.mock.callCount(), 0);
  } finally {
    await env.cleanup();
  }
});

test("#2102 普通评论独立于处置草稿，重试、刷新和迟到回包不重复发布或误清新输入", async (t) => {
  const env = await setup();
  const status = await api.authStatus();
  let unavailable = false;
  api.authStatus = async () => {
    if (unavailable) throw Object.assign(new Error("临时不可用"), { status: 503 });
    return status;
  };
  const readBack = deferred<FindingDetail>();
  let delayRead = false;
  const reads = t.mock.method(api, "finding", async (id: string) => delayRead ? readBack.promise : dispositionDetail(id, false));
  t.mock.method(api, "findingDuplicates", async () => ({ items: [target] }));
  t.mock.method(api, "setFindingDisposition", async (id: string) => finding(id));
  const posted = { id: "comment", finding_id: "记录甲", body: "合成评论", author_type: "user",
    author_id: "user-a", author_name: "经办人", created_at: "2027-01-01T00:00:00Z" };
  let request = deferred<typeof posted>();
  const send = t.mock.method(api, "addFindingComment", () => request.promise);
  let session!: ReturnType<typeof useAuth>;
  function Probe({ id }: { id: string }) {
    session = useAuth();
    return id ? <FindingDetailPanel findingId={id} onClose={() => {}} /> : null;
  }
  const render = (id: string) => act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
    <Probe id={id} />
  </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
  const click = (text: string) => act(async () => dispositionButton(text).click());
  const note = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="状态备注"]')!;
  try {
    await render("记录甲");
    await writeComment("未提交评论");
    await render("");
    await render("记录甲");
    assert.equal(commentField()?.value, "");
    await writeComment(" 合成评论 ");
    await click("接受");
    assert.equal(commentField()?.value, " 合成评论 ", "处置成功不得清空评论");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(note(), "未保存处置");
      note().dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await click("重复（已提交）");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关联原记录"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
    const publish = dispositionButton("发表评论");
    publish.focus();
    await act(async () => { publish.click(); publish.click(); });
    assert.ok(document.activeElement === commentField(), "提交按钮禁用后焦点应留在评论框");
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(send.mock.calls[0].arguments, ["记录甲", "合成评论", true]);
    await act(async () => request.reject(Object.assign(new Error("不可回显"), { status: 403 })));
    assert.equal(commentField()?.value, " 合成评论 ");
    assert.match(document.body.textContent ?? "", /无权发表评论/);
    assert.doesNotMatch(document.body.textContent ?? "", /不可回显/);
    request = deferred<typeof posted>();
    await click("发表评论");
    unavailable = true;
    await act(async () => session.refresh());
    assert.equal(commentField(), null);
    unavailable = false;
    await click("重新确认");
    assert.ok(dispositionButton("发表评论").disabled, "仍在提交的评论不能再次提交");
    await click("发表评论");
    const before = reads.mock.callCount();
    assert.equal(document.querySelector('[title="删除评论"]'), null);
    delayRead = true;
    await act(async () => request.resolve(posted));
    assert.equal(reads.mock.callCount(), before + 1, "重挂后必须读回新评论");
    assert.equal(commentField()?.value, "");
    assert.equal(commentField()?.readOnly, false);
    await writeComment("下一条评论");
    delayRead = false;
    await act(async () => readBack.resolve({ ...dispositionDetail("记录甲", false), comments: [posted] }));
    assert.equal(document.querySelectorAll('[title="删除评论"]').length, 1);
    assert.match(document.querySelector('header [role="status"]')?.textContent ?? "", /评论已发布/);
    assert.equal(commentField()?.value, "下一条评论", "延迟读回不能覆盖新输入");
    assert.equal(note().value, "未保存处置");
    assert.match(document.querySelector('[aria-label="关联原记录"]')?.textContent ?? "", /原始记录/);
    assert.equal(send.mock.callCount(), 2);
    request = deferred<typeof posted>();
    await writeComment("合成评论");
    await click("发表评论");
    await render("记录乙");
    await writeComment("合成评论");
    const count = reads.mock.callCount();
    await act(async () => request.resolve(posted));
    assert.equal(reads.mock.callCount(), count, "迟到结果不得刷新新记录");
    assert.equal(commentField()?.value, "合成评论");
    assert.doesNotMatch(document.body.textContent ?? "", /评论已发布/);
    await click("发表评论");
    assert.equal(send.mock.callCount(), 4);
    assert.equal(commentField()?.value, "");
    assert.match(document.body.textContent ?? "", /评论已发布/);
  } finally {
    await env.cleanup();
  }
});

async function openDrawer(t: TestContext) {
  const env = await setup();
  t.after(env.cleanup);
  const status = await api.authStatus();
  let unavailable = false;
  api.authStatus = async () => {
    if (unavailable) throw Object.assign(new Error(), { status: 503 });
    return { ...status, auth_required: true };
  };
  const actor = { type: "api_token", name: "合成经办人", role: null, scopes: ["findings:read", "findings:write"] };
  t.mock.method(api, "authMe", async () => ({ authenticated: true, auth_required: true, actor: structuredClone(actor), user: null }));
  let session!: ReturnType<typeof useAuth>;
  function Probe({ id }: { id: string }) {
    session = useAuth();
    return session.me?.authenticated && id ? <FindingDetailPanel findingId={id} onClose={() => {}} /> : null;
  }
  const render = (id: string) => act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
    <Probe id={id} />
  </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
  const click = (label: string) => act(async () => dispositionButton(label).click());
  const refresh = () => act(async () => session.refresh());
  const setToken = (value: string) => act(async () => session.setToken(value));
  await render("记录甲");
  await setToken(crypto.randomUUID());
  const reconnect = async (whileHidden?: () => Promise<void>) => {
    unavailable = true;
    await refresh();
    assert.equal(document.querySelector("textarea"), null);
    await whileHidden?.();
    unavailable = false;
    await click("重新确认");
  };
  return { actor, click, render, refresh, reconnect, setToken };
}

for (const denied of [false, true]) test(`#2102 跨临时鉴权故障的重复处置保持单次写入，${denied ? "拒绝后复核读权限" : "成功后更新状态和历史"}`, async (t) => {
  let saved = false;
  const reads = t.mock.method(api, "finding", async (id: string) => dispositionDetail(id, saved));
  t.mock.method(api, "findingDuplicates", async () => ({ items: [target] }));
  const patch = deferred<FindingSummary>();
  const writes = t.mock.method(api, "setFindingDisposition", () => patch.promise);
  const { click, reconnect } = await openDrawer(t);
  const note = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="状态备注"]');
  await writeField(note(), "处置草稿");
  await click("重复（已提交）");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关联原记录"]')!.click());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
  const submit = dispositionButton("确认标记重复");
  await act(async () => { submit.click(); submit.click(); });
  await reconnect();
  assert.ok(dispositionButton("接受").disabled);
  assert.ok(dispositionButton("正在保存…").disabled);
  await click("正在保存…");
  assert.equal(reads.mock.callCount(), 2);
  await writeComment("新评论");
  if (denied) {
    await act(async () => patch.reject(Object.assign(new Error("不可回显"), { status: 403 })));
    assert.match(document.body.textContent ?? "", /当前无权修改处置/);
    assert.equal(note()?.value, "处置草稿");
    assert.equal(dispositionButton("确认标记重复").disabled, false);
  } else {
    saved = true;
    await act(async () => patch.resolve(dispositionDetail("记录甲", true).finding));
    assert.match(document.body.textContent ?? "", /状态已更新/);
    assert.equal(dispositionButton("重复（已提交）").getAttribute("aria-pressed"), "true");
    assert.ok(document.querySelector('[aria-label="人工处置审计时间轴"] a[href$="finding=original-b"]'));
    assert.equal(document.querySelector('[aria-label="关联原记录"]'), null);
    assert.equal(note()?.value, "同一问题");
  }
  assert.equal(commentField()?.value, "新评论");
  assert.equal(reads.mock.callCount(), 3);
  assert.equal(writes.mock.callCount(), 1);
});

test("#2102 处置在途时撤权再恢复，原回包不能清空新输入或刷新", async (t) => {
  const reads = t.mock.method(api, "finding", async (id: string) => dispositionDetail(id, false));
  const patch = deferred<FindingSummary>();
  t.mock.method(api, "setFindingDisposition", () => patch.promise);
  const { actor, click, refresh } = await openDrawer(t);
  await click("接受");
  actor.scopes = ["findings:read"];
  await refresh();
  assert.equal(commentField(), null);
  actor.scopes.push("findings:write");
  await refresh();
  const note = document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="状态备注"]');
  await writeField(note, "新身份的备注");
  const before = reads.mock.callCount();
  await act(async () => patch.resolve(dispositionDetail("记录甲", true).finding));
  assert.equal(reads.mock.callCount(), before);
  assert.equal(note?.value, "新身份的备注");
  assert.equal(dispositionButton("接受").disabled, false);
  assert.doesNotMatch(document.querySelector("header")?.textContent ?? "", /状态已更新|原记录/);
});

for (const cases of [
  [[403, "无权发表评论"], [401, "无权发表评论"]],
  [[400, "评论未发布"], [404, "记录不存在"], [429, "操作过于频繁"]],
  [[503, "未能确认评论提交结果"], [408, "未能确认评论提交结果"], [0, "未能确认评论提交结果"]],
] as const) test(`#2102 评论提交：${cases[0][1]}，仅权限错误重新核实读取`, async (t) => {
  const reads = t.mock.method(api, "finding", async (id: string) => dispositionDetail(id, false));
  let request = deferred<never>();
  const writes = t.mock.method(api, "addFindingComment", () => request.promise);
  const { click, reconnect } = await openDrawer(t);
  await writeComment("保留原文");
  for (const [status, message] of cases) {
    request = deferred<never>();
    await click("发表评论");
    if (status === 403 || status === 503) await reconnect();
    const before = reads.mock.callCount();
    await act(async () => request.reject(status ? new ApiRequestError({ status, method: "POST", path: "/comments", serverMessage: "不可回显" }) : new Error("不可回显")));
    assert.equal(reads.mock.callCount(), before + Number(status === 401 || status === 403));
    const alert = document.querySelector('header [role="alert"]')?.textContent ?? "";
    assert.ok(alert.includes(message), `${status}: ${document.querySelector("header")?.textContent}`);
    assert.doesNotMatch(document.body.textContent ?? "", /不可回显|评论已发布/);
    assert.equal(commentField()?.value, "保留原文");
    assert.equal(dispositionButton("发表评论").disabled, false);
  }
  assert.equal(writes.mock.callCount(), cases.length);
});

for (const status of [503, 403]) test(`#2102 评论已发布但刷新返回 ${status}，只允许重新读取`, async (t) => {
  let failure = 0;
  const reads = t.mock.method(api, "finding", async (id: string) => {
    if (failure) throw Object.assign(new Error(), { status: failure });
    return dispositionDetail(id, false);
  });
  const request = deferred<{ id: string }>();
  const writes = t.mock.method(api, "addFindingComment", () => request.promise);
  const { click, reconnect } = await openDrawer(t);
  await writeComment("只发一次");
  await click("发表评论");
  await reconnect(async () => {
    failure = status;
    await act(async () => request.resolve({ id: "合成评论" }));
    assert.equal(reads.mock.callCount(), 1, "权限未恢复时不可刷新");
  });
  assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", status === 403 ? /评论已发布，当前无权查看/ : /评论已发布，详情刷新失败/);
  assert.equal(reads.mock.callCount(), 2);
  if (status === 503) {
    failure = 0;
    await click("重新读取");
    assert.equal(commentField()?.value, "");
    assert.equal(reads.mock.callCount(), 3);
  } else assert.equal(commentField(), null);
  assert.equal(writes.mock.callCount(), 1);
});

test("#2102 无定论在同范围恢复原决定，人工重试复用编号，切换或撤权后清空", async (t) => {
  const control = { verify_status: "needs_human", subject_revision: "版本甲", latest_round_id: crypto.randomUUID() };
  t.mock.method(api, "finding", async (id: string) => {
    const detail = dispositionDetail(id, false);
    return { ...detail, verification_control: { ...control }, finding: { ...detail.finding, verify_status: control.verify_status } };
  });
  const writes: Parameters<typeof api.closeFindingInconclusive>[1][] = [];
  const decisions = new Set<string>();
  const first = deferred<never>();
  t.mock.method(api, "closeFindingInconclusive", async (_id: string, body: typeof writes[number]) => {
    writes.push(body);
    decisions.add(body.mutation_id);
    if (writes.length === 1) return first.promise;
    throw new Error("传输中断");
  });
  const { actor, click, refresh, reconnect, render, setToken } = await openDrawer(t);
  const reason = () => document.querySelector<HTMLTextAreaElement>('[aria-label="人工结束技术验证"] textarea');
  const submit = async () => {
    await click("以无定论结束");
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find(button => button.textContent === "以无定论结束")!.click());
  };
  await writeField(reason(), "原始决定");
  await reconnect();
  assert.equal(reason()?.value, "原始决定");
  await submit();
  await reconnect();
  assert.ok(dispositionButton("保存中…").disabled);
  await act(async () => first.reject(new Error("传输中断")));
  assert.match(document.querySelector('[aria-label="人工结束技术验证"]')?.textContent ?? "", /传输中断/);
  await reconnect();
  assert.equal(reason()?.disabled, true);
  assert.equal(writes.length, 1);
  const storage = JSON.stringify([localStorage, window.sessionStorage]);
  assert.ok(!storage.includes(writes[0].mutation_id) && !storage.includes("原始决定"));
  await submit();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(decisions.size, 1);
  for (const reset of [
    async () => { control.latest_round_id = crypto.randomUUID(); await reconnect(); },
    async () => { actor.scopes = ["findings:read"]; await refresh(); assert.equal(reason(), null); actor.scopes.push("findings:write"); await refresh(); },
    async () => { actor.name = "其他经办人"; await refresh(); },
    async () => { await render("记录乙"); await render("记录甲"); },
    async () => { await render(""); await render("记录甲"); },
    async () => { await setToken(""); await setToken(crypto.randomUUID()); },
  ]) {
    const previous = writes.at(-1)!;
    await reset();
    assert.equal(reason()?.value, "");
    assert.equal(reason()?.disabled, false);
    await writeField(reason(), "新决定");
    await submit();
    assert.notEqual(writes.at(-1)?.mutation_id, previous.mutation_id);
  }
});

for (const deniedAt of ["详情", "关联记录"]) {
  test(`#2102 保存后刷新失败只重读，${deniedAt}拒绝读取时清除详情和草稿`, async () => {
    const env = await setup();
    const original = { finding: api.finding, findingDuplicates: api.findingDuplicates, setFindingDisposition: api.setFindingDisposition };
    const pending = deferred<FindingDetail>();
    let writes = 0;
    let reads = 0;
    let staleSignal: AbortSignal | undefined;
    const denied = (status: number) => Object.assign(new Error("私有错误信息"), { status });
    api.finding = async (id, signal) => {
      reads++;
      if (reads === 1 || reads === 3) throw denied(503);
      if (reads === 4 && deniedAt === "关联记录") {
        staleSignal = signal;
        return pending.promise;
      }
      if (reads === 6) throw denied(403);
      return dispositionDetail(id, reads > 2);
    };
    api.findingDuplicates = async () => {
      if (deniedAt === "关联记录") throw denied(401);
      return { items: [target] };
    };
    api.setFindingDisposition = async (id, change) => {
      if (++writes === 2) throw new ApiRequestError({ method: "PATCH", path: "/findings/source/disposition", status: 403 });
      return { ...finding(id), ...change };
    };
    const click = (label: string) => act(async () => dispositionButton(label).click());
    const text = () => document.body.textContent ?? "";
    try {
      await act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
        <FindingDetailPanel findingId="source" onClose={() => {}} />
      </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
      assert.match(text(), /暂时无法读取详情/);
      assert.doesNotMatch(text(), /加载中|私有错误信息|无权/);
      await click("重新读取");
      assert.equal(document.activeElement?.tagName, "H1", "重试按钮移除后，焦点仍在详情中");
      await click("接受");
      assert.match(text(), /处置已保存，详情刷新失败/);
      assert.doesNotMatch(text(), /状态已更新|未能保存/);
      await click("重新读取");
      assert.equal(writes, 1, "重试只读请求，不能重放写入");
      await click("重复（已提交）");
      if (deniedAt === "关联记录") {
        assert.ok(staleSignal?.aborted);
        await act(async () => pending.resolve(dispositionDetail("过期响应", true)));
      } else {
        assert.doesNotMatch(text(), /刷新失败/);
        const note = document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="状态备注"]')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(note, "临时备注");
          note.dispatchEvent(new window.Event("input", { bubbles: true }));
        });
        const picker = document.querySelector<HTMLButtonElement>('[aria-label="关联原记录"]')!;
        await act(async () => picker.click());
        await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
        await click("确认标记重复");
        assert.equal(reads, 5, "拒绝写入后单独核实读取权限");
        assert.equal(note.value, "临时备注");
        assert.match(picker.textContent ?? "", /原始记录/);
        assert.match(text(), /当前无权修改处置/);
        assert.doesNotMatch(text(), /未能保存重复标记|无权查看此记录/);
        await click("确认标记重复");
        assert.match(text(), /处置已保存/);
      }
      assert.match(text(), /无权查看此记录/);
      assert.equal(document.activeElement?.textContent, "关闭");
      assert.doesNotMatch(text(), /私有错误信息|临时备注|同一问题|经办人|原始记录|过期响应|状态已更新|正在读取/);
      assert.equal(document.querySelector('textarea, [aria-label="关联原记录"], [aria-label="复制交接摘要"], [aria-label="人工处置审计时间轴"]'), null);
    } finally {
      Object.assign(api, original);
      await env.cleanup();
    }
  });
}

test("人工标记重复只提交选中的同项目记录，失败保留选择，成功读回详情和历史（#2102）", async () => {
  const env = await setup();
  const original = { finding: api.finding, findingDuplicates: api.findingDuplicates, setFindingDisposition: api.setFindingDisposition };
  const writes: Parameters<typeof api.setFindingDisposition>[1][] = [];
  let reads = 0;
  let loads = 0;
  api.findingDuplicates = async id => {
    assert.equal(id, "source");
    if (++loads === 1) throw new Error("加载失败");
    if (loads === 3) return { items: [target] };
    return { items: [target, finding(id), { ...target, id: "foreign", project_id: "project-b" }] };
  };
  api.finding = async id => {
    reads++;
    return dispositionDetail(id, writes.length === 2);
  };
  api.setFindingDisposition = async (id, body) => {
    writes.push(body);
    if (writes.length === 1) throw new ApiRequestError({ method: "PATCH", path: "/findings/source/disposition", status: 400,
      errorCode: "DUPLICATE_TARGET_NOT_FOUND", serverMessage: "不能展示的内部响应" });
    return { ...finding(id), ...body };
  };
  const button = dispositionButton;
  const click = (element: HTMLElement) => act(async () => element.click());
  try {
    await act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
      <FindingDetailPanel findingId="source" onClose={() => {}} />
    </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
    assert.equal(loads, 0);
    const trigger = button("重复（已提交）");
    await click(trigger);
    await click(button("重新加载"));
    assert.ok(document.activeElement === trigger, "重新加载不能让焦点落到页面顶部");
    assert.equal(button("确认标记重复").disabled, true);
    const select = document.querySelector<HTMLButtonElement>('[aria-label="关联原记录"]');
    assert.ok(select);
    await click(select);
    const options = document.querySelectorAll<HTMLButtonElement>('[role="option"]');
    assert.equal(options.length, 1);
    assert.match(options[0].textContent ?? "", /原始记录/);
    await click(options[0]);
    assert.ok(document.activeElement === select, "选择后焦点回到关联记录框");
    assert.equal(writes.length, 0);
    await click(button("确认标记重复"));
    assert.equal(reads, 1);
    assert.match(document.body.textContent ?? "", /原记录不可用，请重新选择/);
    assert.doesNotMatch(document.body.textContent ?? "", /不能展示的内部响应|DUPLICATE_TARGET/);
    assert.match(select.textContent ?? "", /原始记录/);
    await click(button("确认标记重复"));
    assert.equal(reads, 2);
    assert.deepEqual(writes, Array(2).fill({ disposition: "duplicate", duplicate_of: target.id, note: "同一问题" }));
    assert.equal(trigger.getAttribute("aria-pressed"), "true");
    assert.ok(document.activeElement === trigger, "保存后焦点回到重复按钮");
    assert.equal(document.querySelector('header a[href$="finding=target-a"]')?.textContent, "原记录 target-a");
    for (const selector of ["header", '[aria-label="人工处置审计时间轴"]', '[aria-label="组合来源发现"]']) {
      assert.match(document.querySelector(selector)?.textContent ?? "", /重复（已提交）/, selector);
    }
    assert.ok(document.querySelector('[aria-label="人工处置审计时间轴"] a[href$="finding=original-b"]'));
    const timeline = document.querySelector('[aria-label="人工处置审计时间轴"]')!;
    assert.match(timeline.textContent ?? "", /原记录 previous/);
    assert.doesNotMatch(timeline.textContent ?? "", /原记录 target-a|原记录 null/);
    assert.doesNotMatch(document.body.textContent ?? "", /duplicate|原记录不可用/);
    await click(trigger);
    assert.match(document.querySelector('[aria-label="关联原记录"]')?.textContent ?? "", /原始记录/);
    assert.equal(button("确认标记重复").disabled, false);
    await click(button("取消"));
    assert.ok(document.activeElement === trigger, "取消后焦点回到重复按钮");
    await click(button("待处置"));
    assert.deepEqual(writes[2], { disposition: "open", note: "同一问题" });
  } finally {
    Object.assign(api, original);
    await env.cleanup();
  }
});

test("#2102 推荐为空仍可跨页选同项目记录，空目标与保存中禁用确认", async (t) => {
  const env = await setup();
  t.mock.method(api, "finding", async (id: string) => dispositionDetail(id, false));
  t.mock.method(api, "findingDuplicates", async () => ({ items: [] }));
  const pending = deferred<FindingSummary>();
  const save = t.mock.method(api, "setFindingDisposition", () => pending.promise);
  const click = (label: string) => act(async () => dispositionButton(label).click());
  try {
    await act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
      <FindingDetailPanel findingId="source" onClose={() => {}} />
    </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
    await click("重复（已提交）");
    assert.ok(dispositionButton("确认标记重复").disabled);
    const input = document.querySelector<HTMLInputElement>('[aria-label="在项目中查找原记录"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "不同标题");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await click("查找");
    assert.equal(env.requests[0].options?.project_id, "project-a");
    assert.equal(env.requests[0].options?.attention_scope, "all");
    assert.equal(env.requests[0].options?.q, "不同标题");
    await act(async () => env.requests[0].pending.resolve(page("source", "next")));
    assert.ok(dispositionButton("确认标记重复").disabled);
    await click("下一页");
    assert.equal(env.requests[1].options?.after, "next");
    const result = page("不同标题");
    result.items.push({ ...finding("不应出现"), project_id: "project-b" });
    await act(async () => env.requests[1].pending.resolve(result));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关联原记录"]')!.click());
    const options = document.querySelectorAll<HTMLButtonElement>('[role="option"]');
    assert.equal(options.length, 1);
    assert.match(options[0].textContent ?? "", /不同标题/);
    await act(async () => options[0].click());
    dispositionButton("确认标记重复").focus();
    await click("确认标记重复");
    assert.ok(dispositionButton("正在保存…").disabled);
    assert.equal(save.mock.callCount(), 1);
    assert.deepEqual(save.mock.calls[0].arguments, ["source", { disposition: "duplicate", duplicate_of: "不同标题", note: "同一问题" }]);
    await act(async () => pending.reject(new ApiRequestError({ status: 400, errorCode: "DUPLICATE_TARGET_SELF", method: "PATCH", path: "/findings/source/disposition" })));
    assert.match(document.body.textContent ?? "", /不能关联自身/);
    assert.equal(document.activeElement?.textContent, "确认标记重复");
    await click("取消");
    for (const [status, errorCode, message] of [[400, "EVIDENCE_REF_NOT_FOUND", "关联证据不可用"], [409, null, "处置状态有冲突"], [503, null, "服务暂时不可用"]] as const) {
      save.mock.mockImplementation(async () => { throw new ApiRequestError({ status, errorCode, method: "PATCH", path: "/findings/source/disposition", serverMessage: "禁止回显" }); });
      await click("接受");
      assert.ok(document.body.textContent?.includes(message));
      assert.doesNotMatch(document.body.textContent ?? "", /禁止回显/);
    }
  } finally {
    await env.cleanup();
  }
});

test("manual confirmed_vuln stays available regardless of technical verify status", async () => {
  const env = await setup();
  const writes: string[] = [];
  try {
    for (const status of FINDING_VERIFY_OPTIONS) {
      writes.length = 0;
      await act(async () => env.root.render(<FindingDispositionEditor
        finding={{ ...finding("subject"), verify_status: status.value }} busy={false} note=""
        onReadDenied={assert.fail} onPickerChange={() => {}} onNoteChange={() => {}} onChange={async value => { writes.push(value.disposition); return null; }}
      />));
      const buttons = Array.from(env.container.querySelectorAll("button"));
      const confirm = buttons.find(button => button.textContent?.trim() === "漏洞存在")!;
      // #1264：人工确认不再被技术验证状态挡掉。
      assert.equal(confirm.disabled, false, status.value);
      assert.match(confirm.title, /人工确认与平台技术验证分开记录/u);
      await act(async () => confirm.click());
      assert.deepEqual(writes, ["confirmed_vuln"], status.value);
      assert.doesNotMatch(env.container.textContent ?? "", /需先通过系统技术验证/u);
    }
    for (const status of FINDING_VERIFY_OPTIONS) {
      await act(async () => env.root.render(<FindingDispositionEditor
        finding={{ ...finding("subject"), verify_status: status.value }} busy={true} note=""
        onReadDenied={assert.fail} onPickerChange={() => {}} onNoteChange={() => {}} onChange={async () => null}
      />));
      assert.ok(Array.from(env.container.querySelectorAll("button")).every(button => button.disabled));
    }
  } finally {
    await env.cleanup();
  }
});

test("Finding detail keeps one candidate entry and its state across conditional sections and reloads", async () => {
  const env = await setup();
  const original = {
    finding: api.finding, findingSharedAssets: api.findingSharedAssets,
    findingCandidates: api.findingCandidates, setFindingDisposition: api.setFindingDisposition,
  };
  const originalError = console.error;
  const keyWarnings: string[] = [];
  console.error = (...args: unknown[]) => {
    if (String(args[0]).includes("same key")) keyWarnings.push(args.map(String).join(" "));
    else originalError(...args);
  };
  let needsHuman = false;
  let confirmed = false;
  let showResearch = false;
  let humanConfirmed = false;
  let humanAccepted = false;
  function detail(id: string): FindingDetail {
    return {
      verification_control: { verify_status: needsHuman ? "needs_human" : "pending", subject_revision: null, latest_round_id: null },
      disposition_history: humanConfirmed ? [{ disposition: "confirmed_vuln", by: "reviewer-a",
        at: "2026-02-02T00:00:00.000Z", note: "平台外人工复现成功",
        evidence: [{ evidence_id: "evidence-1", artifact_id: "artifact-1", job_id: "job-a",
          canvas_id: "canvas-1", statement: "人工复现：越权读取成功", kind: "observation" }] }] : undefined,
      finding: { ...finding(id), tags_json: ["known_issue", "CVE-2026-12345"], verify_status: confirmed ? "confirmed" : needsHuman ? "needs_human" : "pending",
        ...(humanAccepted ? {
          disposition: "accepted",
          disposition_by: "reviewer-b",
          disposition_at: "2026-02-03T00:00:00.000Z",
          disposition_note: "先接受，等待排期",
        } : {}),
        ...(humanConfirmed ? {
          disposition: "confirmed_vuln",
          disposition_by: "reviewer-a",
          disposition_at: "2026-02-02T00:00:00.000Z",
          disposition_note: "平台外人工复现成功",
          evidence_refs_json: ["evidence-1", "evidence-2"],
        } : {}),
        raw_json: {}, source_job_type: "analyze", source_job_status: "succeeded" },
      verification_jobs: [], verification_rounds: [], source_events: [],
      cluster_members: showResearch ? [{ finding_id: id, is_canonical: true,
        canonical_finding_id: null, dedupe_reason: null, priority_score: null,
        title: id, verify_status: "pending", severity: "high", job_id: "job-a" }] : [],
      trace: {
        source: { job_id: "job-a", job_type: "analyze", job_status: "succeeded", node_id: null,
          job_node_id: null, canvas_id: "task-a", at: "2026-01-01T00:00:00.000Z" },
        evidence: { review: [], test: [] }, rounds: [], intents: [], hubs: [],
        flow: { nodes: [], edges: [] }, gaps: [], node_ids: [], edge_ids: [],
      },
    };
  }
  const candidateRequests: Array<{ id: string; signal?: AbortSignal }> = [];
  api.finding = async id => detail(id);
  api.findingSharedAssets = async () => ({ items: [], result_revision: "a".repeat(64), limit: 50, offset: 0, counts: { total: 0, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
  api.setFindingDisposition = async id => detail(id).finding;
  api.findingCandidates = (id, _cursor, signal) => {
    candidateRequests.push({ id, signal });
    return deferred<Awaited<ReturnType<typeof api.findingCandidates>>>().promise;
  };
  // Use the actual drawer composition: isolated candidate tests cannot catch sibling key collisions.
  async function render(id: string) {
    await act(async () => env.root.render(<MemoryRouter><AuthProvider><ConfirmDialogProvider>
      <FindingDetailPanel findingId={id} onClose={() => {}} />
    </ConfirmDialogProvider></AuthProvider></MemoryRouter>));
  }
  async function click(label: string) {
    const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
    assert.ok(button, `${label} exists`);
    await act(async () => button.click());
  }
  function entries() {
    assert.equal(document.querySelectorAll('[aria-label="已计算的词法候选"]').length, 1);
    assert.equal(document.querySelectorAll('[aria-label="相似文本检索"]').length, 1);
  }
  try {
    await render("subject-a");
    assert.match(document.body.textContent ?? "", /已知问题 · CVE-2026-12345/);
    const confirmedButton = () => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "漏洞存在")!;
    // #1264：人工确认不再被技术验证状态挡住，只解释两个事实分开记录。
    assert.equal(confirmedButton().disabled, false, "pending findings stay manually confirmable");
    assert.match(confirmedButton().title, /人工确认与平台技术验证分开记录/u);
    entries();
    assert.equal(candidateRequests.length, 0, "candidate reads stay opt-in");
    // #1264：人工确认记录可查，且技术验证不被改写。
    humanConfirmed = true;
    await click("待处置");
    const humanText = document.body.textContent ?? "";
    assert.match(humanText, /人工确认：reviewer-a/u);
    assert.match(humanText, /关联证据 2 条/u);
    assert.match(humanText, /平台外人工复现成功/u);
    assert.match(humanText, /待验证/u, "技术验证仍按 Verify 自己的结果展示");
    // #1264：逐次处置各自带着那一次追加的证据，并能点开来源任务。
    assert.match(humanText, /逐次人工处置/u);
    const timeline = document.querySelector('[aria-label="人工处置审计时间轴"]')?.textContent ?? "";
    assert.match(timeline, /reviewer-a/u);
    assert.ok(timeline.includes(formatTime("2026-02-02T00:00:00.000Z")), "时间轴必须展示该次处置的时间");
    assert.match(timeline, /人工复现：越权读取成功/u);
    const evidenceLink = Array.from(document.querySelectorAll("a")).find((anchor) => anchor.textContent === "人工复现：越权读取成功");
    assert.ok(evidenceLink, "证据必须可点开");
    assert.match(evidenceLink!.getAttribute("href") ?? "", /\/tasks\/canvas-1$/u);
    humanConfirmed = false;
    // 反例：接受/误报这类处置不能被写成「人工确认」。
    humanAccepted = true;
    await click("待处置");
    const acceptedText = document.body.textContent ?? "";
    assert.match(acceptedText, /最近人工处置：reviewer-b/u);
    assert.doesNotMatch(acceptedText, /人工确认：/u);
    assert.doesNotMatch(acceptedText, /关联证据/u);
    humanAccepted = false;
    await click("待处置");
    await click("查看已计算候选");
    const expandedEntry = document.querySelector('[aria-label="已计算的词法候选"]');
    for (let index = 0; index < 6; index++) {
      needsHuman = index % 2 === 0;
      confirmed = index === 5;
      showResearch = index % 3 === 0;
      await click("待处置");
      assert.equal(confirmedButton().disabled, false, "manual confirmation never depends on the refreshed technical status");
      entries();
      assert.equal(document.querySelector('[aria-label="已计算的词法候选"]'), expandedEntry);
      assert.equal(expandedEntry?.querySelector("button")?.getAttribute("aria-expanded"), "true");
      assert.equal(candidateRequests.length, 1, "reload must not remount or refetch candidates");
      assert.equal(candidateRequests[0].signal?.aborted, false);
    }
    await render("subject-b");
    entries();
    assert.equal(candidateRequests[0].signal?.aborted, true);
    assert.equal(document.querySelector('[aria-label="已计算的词法候选"] button')?.getAttribute("aria-expanded"), "false");
    await click("查看已计算候选");
    assert.equal(candidateRequests[1].id, "subject-b");
    assert.deepEqual(keyWarnings, [], "drawer siblings must have unique keys");
  } finally {
    await env.cleanup();
    Object.assign(api, original);
    console.error = originalError;
  }
});

test("FindingsPage resets INVALID_CURSOR to page 1 while preserving filters and ignores non-INVALID_CURSOR errors", async () => {
  const env = await setup();
  const router = createMemoryRouter([{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }], {
    initialEntries: ["/projects/project-a/findings?panel=risk&severity=high&cursor=legacy-ms-cursor"],
  });
  try {
    await act(async () => env.root.render(<Profiler id="findings-invalid-cursor" onRender={env.onRender}><RouterProvider router={router} /></Profiler>));
    assert.equal(env.requests.length, 1);
    assert.equal(env.requests[0].options?.after, "legacy-ms-cursor");
    assert.equal(env.requests[0].options?.severity, "high");

    // Explicit INVALID_CURSOR must clear cursor, preserve filters, and reload page 1.
    await act(async () => env.requests[0].pending.reject(new ApiRequestError({
      method: "GET", path: "/findings", status: 400, errorCode: "INVALID_CURSOR", serverMessage: "invalid findings cursor",
    })));
    assert.equal(router.state.location.search.includes("cursor="), false, "invalid cursor must be stripped from URL");
    assert.equal(router.state.location.search.includes("severity=high"), true, "filters must be preserved");
    assert.equal(router.state.location.search.includes("panel=risk"), true, "panel param must be preserved");
    assert.equal(env.requests.length, 2, "reset to page 1 must trigger fresh page-1 query");
    assert.equal(env.requests[1].options?.after, null);
    assert.equal(env.requests[1].options?.severity, "high");

    await act(async () => env.requests[1].pending.resolve(page("recovered-page-1", "micro-cursor-2")));
    assert.ok(env.container.textContent?.includes("recovered-page-1"));

    // Navigate to page 2 and trigger a non-INVALID_CURSOR error: cursor must NOT reset.
    const next = Array.from(env.container.querySelectorAll("button")).find((button) => button.textContent === "下一页")!;
    await act(async () => next.click());
    assert.equal(router.state.location.search.includes("cursor=micro-cursor-2"), true);
    assert.equal(env.requests.length, 3);
    await act(async () => env.requests[2].pending.reject(new ApiRequestError({
      method: "GET", path: "/findings", status: 500, errorCode: "INTERNAL_ERROR", serverMessage: "db busy",
    })));
    assert.equal(router.state.location.search.includes("cursor=micro-cursor-2"), true, "non-INVALID_CURSOR error must keep cursor");
    assert.equal(env.requests.length, 3, "non-INVALID_CURSOR error must not immediately reset to page 1");
  } finally {
    router.dispose();
    await env.cleanup();
  }
});

test("useFindingsQuery stops 5s polling on INVALID_CURSOR and ignores stale INVALID_CURSOR after filter switch", async () => {
  const env = await setup();
  const originalSetTimeout = globalThis.setTimeout;
  const scheduled: Array<number> = [];
  globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 5000) scheduled.push(delay);
    return originalSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;
  let invalidCursorCalls = 0;
  function Probe({ severity, after }: { severity: string; after: string | null }) {
    const query = useFindingsQuery(
      "project", "project-a", { project_id: "project-a", severity }, after, true,
      () => { invalidCursorCalls += 1; },
    );
    return <span>{query.error ?? query.rows.map((r) => r.title).join(",")}</span>;
  }
  try {
    await act(async () => env.root.render(<Probe severity="high" after="legacy-ms" />));
    assert.equal(env.requests.length, 1);
    await act(async () => env.requests[0].pending.reject(new ApiRequestError({
      method: "GET", path: "/findings", status: 400, errorCode: "INVALID_CURSOR",
    })));
    assert.equal(invalidCursorCalls, 1);
    assert.deepEqual(scheduled, [], "INVALID_CURSOR must stop scheduling 5s polls");

    // Stale INVALID_CURSOR after filter switch must not trigger onInvalidCursor.
    await act(async () => env.root.render(<Probe severity="medium" after="stale-cursor" />));
    assert.equal(env.requests.length, 2);
    await act(async () => env.root.render(<Probe severity="low" after={null} />));
    assert.equal(env.requests.length, 3);
    await act(async () => env.requests[1].pending.reject(new ApiRequestError({
      method: "GET", path: "/findings", status: 400, errorCode: "INVALID_CURSOR",
    })));
    assert.equal(invalidCursorCalls, 1, "superseded INVALID_CURSOR must not invoke callback");
    await act(async () => env.requests[2].pending.resolve(page("low-page-1")));
    assert.equal(env.container.textContent, "low-page-1");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    await env.cleanup();
  }
});

test("FindingsPage defaults to 4 core columns, supports toggling source/location and reset, and keeps empty colSpan aligned", async () => {
  assert.deepEqual(DEFAULT_HIDDEN_FINDING_COLUMNS, ["source", "location"]);

  function richPage(items: FindingSummary[]): PageEnvelope<FindingSummary> {
    return { items, after: null, next_cursor: null, has_more: false, watermark: "now", live: false };
  }
  function richFinding(id: string): FindingSummary {
    return {
      ...finding(id),
      project_name: "演示项目Alpha",
      canvas_id: "canvas-1",
      canvas_title: "主审计任务Beta",
      location: "src/auth/login.ts:42",
    };
  }
  const getHeaders = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("table thead th")).map((th) => th.textContent?.trim() ?? "");
  const getToggleBtn = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("列显示"));
  const getMenuCheckbox = (container: HTMLElement, label: string) => {
    const labels = Array.from(container.querySelectorAll('[role="menu"] label'));
    const target = labels.find((el) => el.textContent?.trim() === label);
    assert.ok(target, `menu checkbox "${label}" exists`);
    return target.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  };
  const getResetBtn = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menu"] button')).find((b) => b.textContent?.trim() === "全部显示");

  for (const scenario of [
    {
      name: "project scope with compose column",
      scope: "project" as const,
      route: "/projects/:projectId/findings",
      entry: "/projects/project-a/findings",
      sourceHeader: "来源任务",
      sourceCell: "主审计任务Beta",
      updatedHeader: "更新时间",
      hasComposeCol: true,
    },
    {
      name: "project scope with risk_date time_from filter",
      scope: "project" as const,
      route: "/projects/:projectId/findings",
      entry: "/projects/project-a/findings?risk_date=2026-01-01..2026-01-07",
      sourceHeader: "来源任务",
      sourceCell: "主审计任务Beta",
      updatedHeader: "首次发现时间",
      hasComposeCol: true,
    },
    {
      name: "global scope without compose column",
      scope: "global" as const,
      route: "/findings",
      entry: "/findings",
      sourceHeader: "项目",
      sourceCell: "演示项目Alpha",
      updatedHeader: "更新时间",
      hasComposeCol: false,
    },
  ]) {
    const env = await setup();
    const originalProjects = api.projects;
    api.projects = async () => [];
    const router = createMemoryRouter(
      [{ path: scenario.route, element: <FindingsPage scope={scenario.scope} /> }],
      { initialEntries: [scenario.entry] },
    );
    try {
      await act(async () => env.root.render(<RouterProvider router={router} />));
      await act(async () => env.requests[0].pending.resolve(richPage([richFinding("f-1")])));

      const table = env.container.querySelector("table")!;
      const expectedBaseHeaders = [
        ...(scenario.hasComposeCol ? ["选择"] : []),
        "风险等级",
        "标题",
        "验证与处置",
        scenario.updatedHeader,
      ];
      assert.deepEqual(getHeaders(env.container), expectedBaseHeaders, scenario.name);
      const tbodyText = table.querySelector("tbody")?.textContent ?? "";
      assert.ok(!tbodyText.includes(scenario.sourceCell), `${scenario.name}: source cell hidden initially`);
      assert.ok(!tbodyText.includes("src/auth/login.ts:42"), `${scenario.name}: location cell hidden initially`);
      assert.ok(table.classList.contains("min-w-[600px]"), `${scenario.name}: default compact min-width`);
      assert.ok(!table.classList.contains("min-w-[780px]"), `${scenario.name}: no wide min-width initially`);

      const toggleBtn = getToggleBtn(env.container)!;
      assert.equal(toggleBtn.textContent?.trim(), "列显示 4/6", scenario.name);
      await act(async () => toggleBtn.click());

      const sourceBox = getMenuCheckbox(env.container, "来源");
      const locationBox = getMenuCheckbox(env.container, "位置");
      const stateBox = getMenuCheckbox(env.container, "验证与处置");
      const updatedBox = getMenuCheckbox(env.container, scenario.updatedHeader);
      const severityBox = getMenuCheckbox(env.container, "风险等级");
      const titleBox = getMenuCheckbox(env.container, "标题");
      assert.equal(sourceBox.checked, false, scenario.name);
      assert.equal(locationBox.checked, false, scenario.name);
      assert.equal(stateBox.checked, true, scenario.name);
      assert.equal(updatedBox.checked, true, scenario.name);
      assert.equal(severityBox.checked, true, scenario.name);
      assert.equal(severityBox.disabled, true, scenario.name);
      assert.equal(titleBox.checked, true, scenario.name);
      assert.equal(titleBox.disabled, true, scenario.name);

      // 勾选「来源」→ 显示对应表头/单元格并切换 min-w-[780px]
      await act(async () => sourceBox.click());
      assert.equal(toggleBtn.textContent?.trim(), "列显示 5/6", scenario.name);
      assert.ok(getHeaders(env.container).includes(scenario.sourceHeader), scenario.name);
      assert.ok(!getHeaders(env.container).includes("位置"), scenario.name);
      assert.ok((table.querySelector("tbody")?.textContent ?? "").includes(scenario.sourceCell), scenario.name);
      assert.ok(table.classList.contains("min-w-[780px]"), `${scenario.name}: wide min-width after showing source`);

      // 勾选「位置」→ 显示位置表头/单元格并达到 6/6
      await act(async () => locationBox.click());
      assert.equal(toggleBtn.textContent?.trim(), "列显示 6/6", scenario.name);
      assert.ok(getHeaders(env.container).includes("位置"), scenario.name);
      assert.ok((table.querySelector("tbody")?.textContent ?? "").includes("src/auth/login.ts:42"), scenario.name);

      // 取消勾选后再点「全部显示」恢复 6/6
      await act(async () => sourceBox.click());
      await act(async () => locationBox.click());
      assert.equal(toggleBtn.textContent?.trim(), "列显示 4/6", scenario.name);
      assert.ok(table.classList.contains("min-w-[600px]"), scenario.name);
      const resetBtn = getResetBtn(env.container);
      assert.ok(resetBtn, `${scenario.name}: reset button visible when columns hidden`);
      await act(async () => resetBtn.click());
      assert.equal(toggleBtn.textContent?.trim(), "列显示 6/6", scenario.name);
      assert.ok(getHeaders(env.container).includes(scenario.sourceHeader), scenario.name);
      assert.ok(getHeaders(env.container).includes("位置"), scenario.name);
      assert.ok(table.classList.contains("min-w-[780px]"), scenario.name);
    } finally {
      api.projects = originalProjects;
      router.dispose();
      await env.cleanup();
    }
  }

  for (const emptyCase of [
    { name: "project empty state", scope: "project" as const, route: "/projects/:projectId/findings", entry: "/projects/project-a/findings", baseCols: 5 },
    { name: "global empty state", scope: "global" as const, route: "/findings", entry: "/findings", baseCols: 4 },
  ]) {
    const env = await setup();
    const originalProjects = api.projects;
    api.projects = async () => [];
    const router = createMemoryRouter(
      [{ path: emptyCase.route, element: <FindingsPage scope={emptyCase.scope} /> }],
      { initialEntries: [emptyCase.entry] },
    );
    try {
      await act(async () => env.root.render(<RouterProvider router={router} />));
      await act(async () => env.requests[0].pending.resolve(richPage([])));

      const emptyCell = () => env.container.querySelector<HTMLTableCellElement>("table tbody td")!;
      assert.equal(emptyCell().colSpan, emptyCase.baseCols, `${emptyCase.name}: default colSpan`);
      await act(async () => getToggleBtn(env.container)!.click());
      await act(async () => getMenuCheckbox(env.container, "来源").click());
      assert.equal(emptyCell().colSpan, emptyCase.baseCols + 1, `${emptyCase.name}: colSpan with source`);
      await act(async () => getResetBtn(env.container)!.click());
      assert.equal(emptyCell().colSpan, emptyCase.baseCols + 2, `${emptyCase.name}: colSpan after reset all`);
    } finally {
      api.projects = originalProjects;
      router.dispose();
      await env.cleanup();
    }
  }
});

test("#2011 secondary view tabs preserve canvas/date/q, clear conflicting filters, and keep compose enabled on below_threshold", async () => {
  const env = await setup();
  const router = createMemoryRouter(
    [{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }],
    { initialEntries: ["/projects/project-a/findings?canvas=c1&q=sqli&severity=high&verify=confirmed&disposition=open&cursor=p2"] },
  );
  const tab = (label: string) =>
    Array.from(env.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => el.textContent?.includes(label))!;
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    await act(async () => env.requests[0].pending.resolve(page("active-item")));

    await act(async () => tab("低于门槛的原语").click());
    const belowReq = env.requests[1]!;
    assert.equal(belowReq.options?.attention_scope, "below_threshold");
    assert.equal(belowReq.options?.canvas_id, "c1");
    assert.equal(belowReq.options?.q, "sqli");
    assert.equal(belowReq.options?.severity, undefined);
    assert.equal(belowReq.options?.verify_status, undefined);
    assert.equal(belowReq.options?.disposition, undefined);
    assert.equal(belowReq.options?.after, null);
    await act(async () => belowReq.pending.resolve(page("low-primitive")));
    const composeCheckbox = env.container.querySelector<HTMLInputElement>('input[aria-label="选择 low-primitive"]')!;
    assert.equal(composeCheckbox.disabled, false);

    // 清空筛选应保留当前 secondary view
    const clearBtn = Array.from(env.container.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.includes("清空筛选"));
    assert.ok(clearBtn);
    await act(async () => clearBtn.click());
    assert.equal(router.state.location.search.includes("view=below_threshold"), true);
    assert.equal(env.requests[2]?.options?.attention_scope, "below_threshold");
    await act(async () => env.requests[2]!.pending.resolve(page("low-after-clear")));

    await act(async () => tab("已驳回 / 归档 / 误报").click());
    assert.equal(env.requests[3]?.options?.attention_scope, "excluded_or_archived");
    await act(async () => env.requests[3]!.pending.resolve(page("dismissed-item")));
    assert.match(env.container.textContent ?? "", /dismissed-item/);
  } finally {
    router.dispose();
    await env.cleanup();
  }
});

test("#2020 review: explicit filters crossing default active scope avoid fractional 3 / 0 copy", async () => {
  const makeSummary = (total: number, projectTotal: number): ProjectFindingsSummary => ({
    project_id: "project-a",
    total,
    project_total: projectTotal,
    project_all_total: total + projectTotal,
    min_verify_severity: "high",
    below_threshold_count: total,
    excluded_or_archived_count: 0,
    list_window: 500,
    truncated: false,
    severity: [{ key: "medium", count: total }],
    verify_status: [{ key: "pending", count: total }],
    disposition: [{ key: "open", count: total }],
    canvases: [],
    profiles: [],
  });

  // 场景 1：显式 severity=medium，默认活跃 0 条，命中 3 条
  {
    const env = await setup();
    let currentSummary = makeSummary(3, 0);
    api.projectFindingsSummary = async () => currentSummary;
    const router = createMemoryRouter(
      [{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }],
      { initialEntries: ["/projects/project-a/findings?severity=medium"] },
    );
    try {
      await act(async () => env.root.render(<RouterProvider router={router} />));
      await act(async () => env.requests[0]!.pending.resolve(page("med-1")));
      const text = env.container.textContent ?? "";
      assert.match(text, /匹配 3 条 · 默认活跃 0 条/);
      assert.match(text, /当前匹配 3 条 · 默认活跃 0 条/);
      assert.doesNotMatch(text, /3 \/ 0/);

      // 场景 3：点击「清空筛选」恢复为默认活跃计数口径
      currentSummary = makeSummary(0, 0);
      const clearBtn = Array.from(env.container.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.includes("清空筛选"));
      assert.ok(clearBtn);
      await act(async () => clearBtn.click());
      await act(async () => env.requests[1]!.pending.resolve({ ...page("unused"), items: [] }));
      assert.match(env.container.textContent ?? "", /活跃风险 · 共 0 条/);
    } finally {
      router.dispose();
      await env.cleanup();
    }
  }

  // 场景 2：显式 disposition=archived，默认活跃 0 条，命中 2 条
  {
    const env = await setup();
    api.projectFindingsSummary = async () => makeSummary(2, 0);
    const router = createMemoryRouter(
      [{ path: "/projects/:projectId/findings", element: <FindingsPage scope="project" /> }],
      { initialEntries: ["/projects/project-a/findings?disposition=archived"] },
    );
    try {
      await act(async () => env.root.render(<RouterProvider router={router} />));
      await act(async () => env.requests[0]!.pending.resolve(page("arch-1")));
      const text = env.container.textContent ?? "";
      assert.match(text, /匹配 2 条 · 默认活跃 0 条/);
      assert.doesNotMatch(text, /2 \/ 0/);
    } finally {
      router.dispose();
      await env.cleanup();
    }
  }
});

test("#2096 报告切换和清除时间都保留搜索词及报告类型", async () => {
  const env = await setup();
  const original = api.projectReports;
  api.projectReports = async project_id => ({ project_id, tasks: [] });
  const router = createMemoryRouter([{ path: "/projects/:projectId/reports", element: <ProjectReportsPage /> }], {
    initialEntries: ["/projects/project-a/reports?report_kind=task_report"],
  });
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    const search = () => env.container.querySelector<HTMLInputElement>(".rpt-search input")!;
    const input = search();
    const win = input.ownerDocument.defaultView!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "回归");
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    const click = async (label: string) => {
      const button = [...env.container.querySelectorAll("button")].find(b => b.textContent === label);
      assert.ok(button, label);
      await act(async () => { button.click(); });
    };
    assert.equal(search().value, "回归");
    await click("今天");
    assert.equal(search().value, "回归");
    assert.match(router.state.location.search, /report_date=/);
    await click("清除时间筛选");
    assert.equal(search().value, "回归");
    assert.equal(router.state.location.search, "?report_kind=task_report");
  } finally {
    api.projectReports = original;
    router.dispose();
    await env.cleanup();
  }
});

for (const scope of ["project", "global"] as const) test(`#2096 ${scope} 发现页清除时间保留搜索词和严重度`, async () => {
  const env = await setup();
  const projects = api.projects;
  api.projects = async () => [];
  const path = scope === "project" ? "/projects/:projectId/findings" : "/findings";
  const router = createMemoryRouter([{ path, element: <FindingsPage scope={scope} /> }], {
    initialEntries: [path.replace(":projectId", "project-a") + "?severity=high&q=abc&risk_date=2026-01-01..2026-01-07"],
  });
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    assert.ok(env.requests[0].options?.time_from);
    await act(async () => env.requests[0].pending.resolve({ ...page("empty"), items: [] }));
    const buttons = [...env.container.querySelectorAll("button")].filter(b => b.textContent === "清除时间筛选");
    assert.equal(buttons.length, 2);
    await act(async () => { buttons[scope === "project" ? 0 : 1]!.click(); });
    assert.equal(router.state.location.search, "?severity=high&q=abc");
    assert.equal(env.requests.at(-1)?.options?.time_from, undefined);
    assert.equal(env.requests.at(-1)?.options?.q, "abc");
    assert.equal(env.requests.at(-1)?.options?.severity, "high");
  } finally {
    api.projects = projects;
    router.dispose();
    await env.cleanup();
  }
});

test("#2096 全部时间切到今天又立即切回，旧报告不会闪回，撤权后忽略晚到结果", async () => {
  const env = await setup();
  const original = api.projectReports;
  const requests: Array<ReturnType<typeof deferred<Awaited<ReturnType<typeof original>>>>> = [];
  api.projectReports = () => {
    const pending = deferred<Awaited<ReturnType<typeof original>>>();
    requests.push(pending);
    return pending.promise;
  };
  const router = createMemoryRouter([{ path: "/projects/:projectId/reports", element: <ProjectReportsPage /> }], {
    initialEntries: ["/projects/project-a/reports"],
  });
  const change = async (label: string) => {
    const button = [...env.container.querySelectorAll("button")].find(b => b.textContent === label);
    assert.ok(button);
    await act(async () => { button.click(); });
  };
  try {
    await act(async () => env.root.render(<RouterProvider router={router} />));
    const previous = {
      project_id: "project-a", tasks: [{
        canvas_id: "c", title: "上轮报告", status: "active", kind: "standard", created_at: "2026-01-01", archived_at: null,
        task_reports: [], finding_reports: [{
          finding_id: "f", title: "上轮报告", severity: "low", verify_status: "confirmed",
          report: { id: "v1", status: "succeeded", version: 1 } as import("./api").FindingReport,
        }],
      }],
    } satisfies Awaited<ReturnType<typeof original>>;
    await act(async () => requests[0].resolve(previous));
    const input = env.container.querySelector<HTMLInputElement>(".rpt-search input")!;
    const win = input.ownerDocument.defaultView!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "上轮");
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    assert.match(env.container.textContent ?? "", /上轮报告/);
    await change("今天");
    await change("全部时间");
    assert.equal(requests.length, 3);
    assert.equal(input.value, "上轮");
    assert.match(env.container.textContent ?? "", /正在读取项目报告/);
    assert.doesNotMatch(env.container.textContent ?? "", /上轮报告/);
    await act(async () => requests[2].reject(Object.assign(new Error("denied"), { status: 403 })));
    await act(async () => requests[1].resolve(previous));
    assert.match(env.container.textContent ?? "", /无权查看项目报告/);
    assert.doesNotMatch(env.container.textContent ?? "", /上轮报告/);
  } finally {
    api.projectReports = original;
    router.dispose();
    await env.cleanup();
  }
});

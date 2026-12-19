import assert from "node:assert/strict";
import test from "node:test";
import type { FindingSummary } from "../api";
import type { CoverageFrontierItem, SurfaceTrafficObservation } from "./surface-tree-api";
import { resolveSurfacePermissions } from "./surface-tree-api";
import {
  applySurfaceFocus,
  buildSurfaceTreeModel,
  describeCoverageFiveStateSummary,
  formatFiveStateBreakdown,
  readResearchMapMode,
  sanitizeSurfaceDisplayPath,
  writeResearchMapMode,
} from "./surface-tree-model";

const CANVAS_ID = "canvas-a";
const PROJECT_ID = "proj-a";

function makeCoverageItem(overrides: Partial<CoverageFrontierItem> = {}): CoverageFrontierItem {
  return {
    id: overrides.id ?? "cov-1",
    project_id: overrides.project_id ?? PROJECT_ID,
    canvas_id: overrides.canvas_id ?? CANVAS_ID,
    item_key: overrides.item_key ?? "GET /api/orders/123?secret=topsecret",
    surface_kind: overrides.surface_kind ?? "endpoint",
    title: overrides.title ?? "订单读取接口",
    status: overrides.status ?? "tested",
    source_job_id: null,
    last_job_id: null,
    evidence_fact_id: null,
    details: overrides.details ?? {},
    created_at: "2026-12-18T00:00:00Z",
    updated_at: "2026-12-18T00:00:00Z",
  };
}

function makeFinding(overrides: Partial<FindingSummary> = {}): FindingSummary {
  return {
    id: overrides.id ?? "find-1",
    project_id: overrides.project_id ?? PROJECT_ID,
    canvas_id: overrides.canvas_id ?? CANVAS_ID,
    title: overrides.title ?? "订单越权读取",
    severity: overrides.severity ?? "high",
    verify_status: overrides.verify_status ?? "confirmed",
    location: overrides.location ?? "https://app.local/api/orders/999?token=LEAK_TOKEN",
    profile: "security.vulnerability",
    summary: "跨租户读取订单",
    tags_json: [],
    ...overrides,
  } as unknown as FindingSummary;
}

test("五态保真：4 tested + 1 blocked + 1 ruled_out 绝不写成「6 项全部已测」或「全部已测」", () => {
  const summary = {
    tested: 4,
    in_progress: 0,
    untested: 0,
    blocked: 1,
    ruled_out: 1,
    total: 6,
  };
  const breakdown = formatFiveStateBreakdown(summary);
  assert.match(breakdown, /已测 4/);
  assert.match(breakdown, /受阻 1/);
  assert.match(breakdown, /已排除 1/);
  assert.doesNotMatch(breakdown, /已测 6|全部已测/);

  const caption = describeCoverageFiveStateSummary(summary);
  assert.match(caption, /已测 4/);
  assert.match(caption, /受阻 1/);
  assert.match(caption, /已排除 1/);
  assert.doesNotMatch(caption, /6\s*项全部已测|全部已测/);
});

test("首屏脱敏：剥离 query、fragment、userinfo、矩阵令牌与敏感 JWT/Token 段", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.sig";
  assert.equal(
    sanitizeSurfaceDisplayPath("GET https://admin:pw123@app.local/api/orders/12345?token=SECRET#frag"),
    "/api/orders/{id}",
  );
  assert.equal(
    sanitizeSurfaceDisplayPath(`/auth/callback;jsessionid=SESS/${jwt}?next=/admin`),
    "/auth/callback/{id}",
  );
  assert.doesNotMatch(
    sanitizeSurfaceDisplayPath("module:auth?api_key=MY_SECRET"),
    /MY_SECRET|api_key/,
  );
});

test("细粒度权限分裂与隔离：无 findings:read 时彻底隐藏 Finding 节点、数量与连线，跨画布条目被剔除", () => {
  const perms = resolveSurfacePermissions({
    auth_required: true,
    authenticated: true,
    actor: { type: "token", name: "reader", scopes: ["tasks:read"] },
  } as never);
  assert.equal(perms.canReadTasks, true);
  assert.equal(perms.canReadFindings, false);

  const traffic: SurfaceTrafficObservation[] = [
    {
      host: "app.local",
      normalized_path: "/api/orders/{id}",
      observation_count: 5,
      methods: ["GET"],
      status_classes: ["2xx"],
      status_counts: { "2xx": 5 },
      last_observed_at: "2026-12-18T10:00:00Z",
    },
    {
      host: "app.local",
      normalized_path: "/api/shadow/health",
      observation_count: 2,
      methods: ["GET"],
      status_classes: ["2xx"],
      status_counts: { "2xx": 2 },
      last_observed_at: "2026-12-18T10:01:00Z",
    },
  ];

  const coverage = [
    makeCoverageItem({ id: "c1", item_key: "/api/orders/123?secret=HIDE_ME", status: "tested" }),
    // 另一画布/项目的脏数据必须被过滤
    makeCoverageItem({ id: "c-other", canvas_id: "canvas-other", item_key: "/api/other-canvas" }),
  ];

  const builtForbidden = buildSurfaceTreeModel({
    canvasId: CANVAS_ID,
    projectId: PROJECT_ID,
    taskTitle: "目标任务",
    coverageItems: coverage,
    coverageSummary: { untested: 0, in_progress: 0, tested: 1, blocked: 0, ruled_out: 0, total: 1 },
    trafficItems: traffic,
    captureState: "observed",
    findings: [makeFinding()],
    findingsAccess: "forbidden",
    showTrafficOnly: true,
    toggledKeys: new Set(),
  });

  // 禁止输出任何 Finding 节点或数量，也不得把 0 伪装成「0 条发现」
  assert.equal(builtForbidden.stats.visibleFindingCount, null);
  assert.equal(builtForbidden.nodes.some((n) => n.data.kind === "finding"), false);
  const goal = builtForbidden.nodes.find((n) => n.data.kind === "goal");
  assert.equal(goal?.data.kind === "goal" ? goal.data.findingCount : -1, null);
  // 跨画布条目不出现，敏感 query 不泄漏
  const serialized = JSON.stringify(builtForbidden.nodes);
  assert.doesNotMatch(serialized, /other-canvas|HIDE_ME|LEAK_TOKEN/);
  // 分层：/api/orders/{id} 为 coverage_with_traffic，/api/shadow/health 为 traffic_only（不计入覆盖分母）
  const orderNode = builtForbidden.nodes.find((n) => n.data.kind === "surface" && n.data.fullPath === "/api/orders/{id}");
  const shadowNode = builtForbidden.nodes.find((n) => n.data.kind === "surface" && n.data.fullPath === "/api/shadow/health");
  assert.equal(orderNode?.data.kind === "surface" ? orderNode.data.layer : "", "coverage_with_traffic");
  assert.equal(shadowNode?.data.kind === "surface" ? shadowNode.data.layer : "", "traffic_only");
  assert.equal(shadowNode?.data.kind === "surface" ? shadowNode.data.subtreeSummary.total : -1, 0);

  // 有 findings:read 时展示 Finding 节点与焦点高亮，且开启 reduceMotion 时关闭连线动画
  const builtAllowed = buildSurfaceTreeModel({
    canvasId: CANVAS_ID,
    projectId: PROJECT_ID,
    taskTitle: "目标任务",
    coverageItems: coverage,
    coverageSummary: { untested: 0, in_progress: 0, tested: 1, blocked: 0, ruled_out: 0, total: 1 },
    trafficItems: traffic,
    captureState: "observed",
    findings: [makeFinding()],
    findingsAccess: "allowed",
    showTrafficOnly: true,
    toggledKeys: new Set(),
  });
  assert.equal(builtAllowed.stats.visibleFindingCount, 1);
  const findingNode = builtAllowed.nodes.find((n) => n.data.kind === "finding");
  assert.ok(findingNode);
  assert.equal(findingNode.data.kind === "finding" ? findingNode.data.location : "", "/api/orders/{id}");

  const focusedNormal = applySurfaceFocus(builtAllowed, findingNode.id, true, false);
  assert.ok(focusedNormal.edges.some((e) => e.animated === true));
  const focusedReduced = applySurfaceFocus(builtAllowed, findingNode.id, true, true);
  assert.equal(focusedReduced.edges.some((e) => e.animated === true), false);
});

test("研究地图 URL 模式切换参数读写正确", () => {
  const empty = new URLSearchParams();
  assert.equal(readResearchMapMode(empty), "execution");
  const surface = writeResearchMapMode(empty, "surface");
  assert.equal(surface.get("map"), "surface");
  assert.equal(readResearchMapMode(surface), "surface");
  const back = writeResearchMapMode(surface, "execution");
  assert.equal(back.has("map"), false);
  assert.equal(readResearchMapMode(back), "execution");
});

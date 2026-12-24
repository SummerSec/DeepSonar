import assert from "node:assert/strict";
import test from "node:test";
import { ListCoverageFrontierPayload } from "@deepsonar/shared-types";
import { ControlInputError } from "./control-input.js";
import {
  buildProjectCoverageFrontierSummary,
  extractCoverageItemPreconditions,
  type ProjectCoverageFrontierRawRow,
} from "./domains/coverage-frontier/model.js";
import { executeAgentListCoverageFrontier } from "./domains/coverage-frontier/runtime-bridge.js";
import type { CoverageDb } from "./domains/coverage-frontier/store.js";
import {
  compactProjectCoverageFrontierForOverview,
  loadProjectCoverageFrontierForGraph,
  projectProjectCoverageFrontierForScope,
} from "./graph-context-projections.js";
import { projectOverview, type CanvasGraph } from "./graph-query.js";
import { composeStablePrompt } from "./prompt-prefix-stability.js";
import { measurePromptPrefixLcp } from "./role-prompt-prefix.js";
import {
  DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT,
  queryJobSharedAssetsCatalog,
  selectSharedAssetsForJobVersionBinding,
} from "./domains/shared-assets/job-selection.js";
import type { SharedAssetSelection } from "./domains/shared-assets/application.js";
import { SHARED_ASSETS_READONLY_ROOT } from "./domains/shared-assets/catalog.js";
import { recordJobSharedAssets, recordSnapshotSharedAssets } from "./domains/shared-assets/application.js";
import type { sql } from "./db.js";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const CANVAS_CUR = "22222222-2222-4222-8222-222222222221";
const CANVAS_OLD_1 = "22222222-2222-4222-8222-222222222222";
const CANVAS_OLD_2 = "22222222-2222-4222-8222-222222222223";
const JOB_ID = "33333333-3333-4333-8333-333333333333";

function makeAsset(index: number, overrides: Partial<SharedAssetSelection> = {}): SharedAssetSelection {
  const hex = index.toString(16).padStart(12, "0");
  const versionId = `44444444-4444-4444-8444-${hex}`;
  const key = `assets/item-${String(index).padStart(3, "0")}.txt`;
  return {
    asset_id: `55555555-5555-4555-8555-${hex}`,
    version_id: versionId,
    version: 1,
    scope: "project",
    project_id: PROJECT_A,
    finding_id: null,
    key,
    sha256: hex.padEnd(64, "a"),
    bytes: 512,
    content_type: "text/plain",
    origin: "agent",
    labels: {},
    summary: `合成共享资产 ${index}`,
    updated_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    version_created_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/${key}`,
    classification: {
      domains: [],
      kinds: [],
      platforms: [],
      suggestions: { domains: [], kinds: [], platforms: [] },
      revision: 0,
    },
    classification_revision: 0,
    initial_delivery: false,
    delivery_mode: "candidate",
    selection_reason: "scope_candidate",
    selection_basis: ["scope_candidate"],
    ...overrides,
  };
}

function makeCrossCanvasRows(): ProjectCoverageFrontierRawRow[] {
  return [
    {
      canvas_id: CANVAS_OLD_1,
      item_key: "POST /api/v1/admin/export",
      surface_kind: "endpoint",
      title: "管理员导出接口",
      status: "ruled_out",
      updated_at: "2026-12-23T10:00:00.000Z",
      details_json: {},
      fact_body_json: {
        preconditions: {
          identity: "anonymous",
          role: "guest",
          environment: "staging-v2",
          blocking_reason: "HTTP 403 Forbidden",
          untested_dimensions: ["tenant_admin", "service_token"],
        },
      },
    },
    {
      canvas_id: CANVAS_OLD_1,
      item_key: "parser/elf-relocation-loader",
      surface_kind: "module",
      title: "ELF 重定位解析模块",
      status: "tested",
      updated_at: "2026-12-23T11:00:00.000Z",
      details_json: {
        preconditions: {
          environment: "linux-arm64-asan",
          request_context: "seed corpus v3",
          untested_dimensions: ["truncated_shdr"],
        },
      },
      fact_body_json: null,
    },
    {
      canvas_id: CANVAS_OLD_2,
      item_key: "ipc/binder-service-gateway",
      surface_kind: "boundary",
      title: "跨进程 Binder 鉴权边界",
      status: "blocked",
      updated_at: "2026-12-23T12:00:00.000Z",
      details_json: {
        reason: "缺少已签名调试设备租约",
      },
      fact_body_json: null,
    },
    {
      canvas_id: CANVAS_OLD_2,
      item_key: "apk/libcrypto-native.so",
      surface_kind: "asset",
      title: "移动端原生加密库",
      status: "untested",
      updated_at: "2026-12-23T12:30:00.000Z",
      details_json: {},
      fact_body_json: null,
    },
    // 旧画布重复同一 key 的较旧记录，应去重仅保留较新条目
    {
      canvas_id: CANVAS_OLD_2,
      item_key: "POST /api/v1/admin/export",
      surface_kind: "endpoint",
      title: "管理员导出接口（旧记录）",
      status: "tested",
      updated_at: "2026-12-20T09:00:00.000Z",
      details_json: {},
      fact_body_json: null,
    },
  ];
}

test("P5: 消除 job_shared_asset_versions 盲挂写放大（非消费角色零盲挂、显式输入保留、Worker 有界裁剪且不破坏目录查询）", async () => {
  const catalog210: SharedAssetSelection[] = [];
  for (let i = 1; i <= 210; i++) {
    catalog210.push(makeAsset(i, {
      origin: i <= 10 ? "human" : "agent",
      scope: i <= 5 ? "platform" : "project",
    }));
  }
  const explicitAsset = makeAsset(999, {
    key: "inputs/explicit-target.bin",
    origin: "human",
    initial_delivery: false,
    selection_reason: "explicit_user_input",
    selection_basis: ["explicit_user_input"],
  });
  const findingAsset = makeAsset(998, {
    key: "poc/finding-evidence.bin",
    scope: "finding",
    finding_id: "66666666-6666-4666-8666-666666666666",
    origin: "agent",
    initial_delivery: true,
    delivery_mode: "delivered",
    selection_reason: "finding_association",
    selection_basis: ["finding_association"],
  });

  // 1. hub_reason (catalog_readonly) 无显式输入：0 行写入 job_shared_asset_versions
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(catalog210, { isolationMode: "catalog_readonly" }),
    [],
  );

  // 2. hub_reason 携带显式 shared_asset_inputs：仅写入显式输入那 1 行，绝不盲挂其余 210 行
  const hubWithExplicit = selectSharedAssetsForJobVersionBinding(
    [...catalog210, explicitAsset],
    { isolationMode: "catalog_readonly" },
  );
  assert.deepEqual(hubWithExplicit.map((item) => item.version_id), [explicitAsset.version_id]);

  // 3. goal_dispatcher (system_asset_free) 与 verify_finding (independent_review 无核准归档)：0 行写入
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(catalog210, { isolationMode: "system_asset_free" }),
    [],
  );
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(catalog210, { isolationMode: "independent_review" }),
    [],
  );
  // verify_finding 仅写入经独立性核准的初始交付/Finding 归档，不盲挂其余候选
  const verifyApproved = selectSharedAssetsForJobVersionBinding(
    [...catalog210, findingAsset],
    { isolationMode: "independent_review" },
  );
  assert.deepEqual(verifyApproved.map((item) => item.version_id), [findingAsset.version_id]);

  // 4. 业务 Worker (standard) 未显式指定时：有界裁剪至 DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT (32)，
  // 且人工/系统资产优先于 Agent 产出、最近版本优先；同时显式输入与 Finding 关联不受上限裁剪。
  const workerBound = selectSharedAssetsForJobVersionBinding(
    [...catalog210, explicitAsset, findingAsset],
    { isolationMode: "standard" },
  );
  assert.equal(workerBound.length, 2 + DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT);
  assert.equal(workerBound[0]?.version_id, explicitAsset.version_id);
  assert.equal(workerBound[1]?.version_id, findingAsset.version_id);
  const workerScopeOnly = workerBound.slice(2);
  // 10 个 human 资产全部优先于 agent 资产保留
  assert.equal(workerScopeOnly.filter((item) => item.origin === "human").length, 10);
  // 剩余 22 个取最新 agent 资产（编号 210..189）
  assert.equal(workerScopeOnly.some((item) => item.key === "assets/item-210.txt"), true);
  assert.equal(workerScopeOnly.some((item) => item.key === "assets/item-011.txt"), false);

  // 5. Hub/Worker 冻结快照仍保留完整目录供 list_shared_assets 按需检索（不破坏 ADR-0033 目录发现）
  const catalogResult = queryJobSharedAssetsCatalog({
    snapshot: {
      shared_assets: catalog210,
      shared_assets_revision: "rev-210",
      shared_assets_isolation_mode: "catalog_readonly",
      shared_assets_policy: {
        policy_version: "phase-b.selection-policy/v1",
        isolation_mode: "catalog_readonly",
        can_list_catalog: true,
        can_request_assets: false,
        allow_initial_delivery: false,
        expose_prompt_hint: true,
        initial_delivery_version_ids: [],
        explicitly_associated_version_ids: [],
      },
      platform_tools: ["list_shared_assets"],
    },
    rawInput: { limit: 10 },
  });
  assert.equal(catalogResult.total, 210);
  assert.equal(catalogResult.assets.length, 10);
  assert.ok(catalogResult.assets.every((item) => !("read_path" in item)));

  // 6. recordSnapshotSharedAssets 与 recordJobSharedAssets 批量单次 INSERT，且 catalog_readonly 零写库
  let insertCalls = 0;
  let insertedRowCount = 0;
  const mockDb = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs")) {
        return [{ type: "hub_reason", isolation_mode: "catalog_readonly" }];
      }
      if (text.includes("INSERT INTO job_shared_asset_versions")) {
        insertCalls += 1;
        const rows = values[0];
        if (Array.isArray(rows)) insertedRowCount += rows.length;
      }
      return [];
    },
    {
      // 模拟 postgres.js `db(rows, ...cols)` 批量 helper
    },
  );
  const taggedDb = new Proxy(mockDb, {
    apply(_target, _thisArg, argArray) {
      if (Array.isArray(argArray[0]) && !("raw" in argArray[0])) {
        return argArray[0];
      }
      return (mockDb as (...args: unknown[]) => unknown)(...argArray);
    },
  }) as unknown as typeof sql;

  await recordSnapshotSharedAssets(taggedDb, JOB_ID, {
    shared_assets: catalog210,
    shared_assets_isolation_mode: "catalog_readonly",
  });
  assert.equal(insertCalls, 0, "catalog_readonly 无显式输入时应 0 次 INSERT");

  await recordJobSharedAssets(taggedDb, JOB_ID, catalog210);
  assert.equal(insertCalls, 0, "recordJobSharedAssets 兜底识别 jobs.isolation_mode=catalog_readonly 时亦应 0 次 INSERT");

  await recordSnapshotSharedAssets(taggedDb, JOB_ID, {
    shared_assets: catalog210,
    shared_assets_isolation_mode: "standard",
  });
  assert.equal(insertCalls, 1, "standard Worker 应单次批量 INSERT");
  assert.equal(insertedRowCount, DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT);
});

test("P5: 项目级跨画布覆盖前沿摘要保持域无关、保留前提条件与阻塞原因并严守字节上限", () => {
  const rows = makeCrossCanvasRows();
  const summary = buildProjectCoverageFrontierSummary({ rows });
  assert.ok(summary);
  assert.equal(summary.scope, "project");
  assert.equal(summary.source_canvases, 2);
  assert.deepEqual(summary.counts, {
    untested: 1,
    in_progress: 0,
    tested: 2,
    blocked: 1,
    ruled_out: 1,
    total: 5,
  });
  // 100% 域无关：endpoint / module / boundary / asset 全部按 surface_kind × status 统计
  assert.equal(summary.by_surface_kind.endpoint?.ruled_out, 1);
  assert.equal(summary.by_surface_kind.endpoint?.tested, 1);
  assert.equal(summary.by_surface_kind.module?.tested, 1);
  assert.equal(summary.by_surface_kind.boundary?.blocked, 1);
  assert.equal(summary.by_surface_kind.asset?.untested, 1);

  // 同 key 跨画布去重并保留较新记录与完整 preconditions
  const adminExport = summary.covered_items.find((item) => item.item_key === "POST /api/v1/admin/export");
  assert.ok(adminExport);
  assert.equal(adminExport.status, "ruled_out");
  assert.equal(adminExport.preconditions?.identity, "anonymous");
  assert.deepEqual(adminExport.preconditions?.untested_dimensions, ["tenant_admin", "service_token"]);

  const elfModule = summary.covered_items.find((item) => item.item_key === "parser/elf-relocation-loader");
  assert.equal(elfModule?.surface_kind, "module");
  assert.equal(elfModule?.preconditions?.environment, "linux-arm64-asan");

  const blockedBoundary = summary.blocked_items.find((item) => item.item_key === "ipc/binder-service-gateway");
  assert.equal(blockedBoundary?.surface_kind, "boundary");
  assert.equal(blockedBoundary?.blocking_reason, "缺少已签名调试设备租约");

  // 严格字节上限裁剪，截断时给出精确 omitted 与 truncated=true
  const tight = buildProjectCoverageFrontierSummary({
    rows: Array.from({ length: 40 }, (_, i) => ({
      canvas_id: CANVAS_OLD_1,
      item_key: `surface/long-key-${i}-${"x".repeat(60)}`,
      surface_kind: i % 2 === 0 ? "endpoint" : "module",
      title: `覆盖项标题 ${i}`,
      status: i % 3 === 0 ? "blocked" : "tested",
      updated_at: new Date(Date.UTC(2026, 11, 23, 0, i)).toISOString(),
      details_json: { reason: "受限环境需额外权限" },
      fact_body_json: { preconditions: { identity: "user-a", environment: "staging", untested_dimensions: ["admin"] } },
    })),
    maxBytes: 1_024,
  });
  assert.ok(tight);
  assert.ok(Buffer.byteLength(JSON.stringify(tight), "utf8") <= 1_024);
  assert.equal(tight.truncated, true);
  assert.ok(tight.omitted_covered_items > 0 || tight.omitted_blocked_items > 0);
});

test("P5: 盲审隔离验证 — project_coverage_frontier 仅投影到 hub scope，绝不注入 verify / report / independent_review", async () => {
  const rows = makeCrossCanvasRows();
  const hubProjection = projectProjectCoverageFrontierForScope({ rows }, "hub");
  assert.ok(hubProjection);
  assert.equal(projectProjectCoverageFrontierForScope({ rows }, "verify"), null);
  assert.equal(projectProjectCoverageFrontierForScope({ rows }, "report"), null);
  assert.equal(projectProjectCoverageFrontierForScope({ rows }, "agent"), null);
  assert.equal(
    projectProjectCoverageFrontierForScope({ rows }, "hub", { role: { roleKind: "system", roleName: "verify_finding" } }),
    null,
  );
  assert.equal(
    projectProjectCoverageFrontierForScope({ rows }, "hub", { role: { roleKind: "role", roleName: "review" } }),
    null,
  );

  // 数据库加载函数在 verify/report/agent 下零查询短路
  let queriedDb = false;
  const guardDb = (async () => {
    queriedDb = true;
    return [];
  }) as unknown as CoverageDb;
  assert.equal(await loadProjectCoverageFrontierForGraph(guardDb, PROJECT_A, CANVAS_CUR, "verify"), null);
  assert.equal(await loadProjectCoverageFrontierForGraph(guardDb, PROJECT_A, CANVAS_CUR, "report"), null);
  assert.equal(await loadProjectCoverageFrontierForGraph(guardDb, PROJECT_A, CANVAS_CUR, "agent"), null);
  assert.equal(queriedDb, false, "verify/report/agent 不得触发跨画布覆盖 SQL 查询");

  // graph_query overview 仅在 hub 投影紧凑 project_coverage_frontier，verify/report/agent 严禁泄露
  const baseGraph: CanvasGraph = {
    canvasId: CANVAS_CUR,
    goal: "测试跨画布覆盖投影",
    target: { kind: "web" },
    promptTarget: { kind: "web", title: "测试目标" },
    nodes: [
      {
        id: "77777777-7777-4777-8777-777777777777",
        node_type: "root",
        title: "Root",
        body_json: {},
        status: "active",
        verification_status: null,
        job_id: null,
        created_at: "2026-12-24T00:00:00.000Z",
      },
    ],
    edges: [],
    findings: [],
    verificationSummaries: new Map(),
    projectCoverageFrontier: hubProjection,
  };

  const hubOverview = projectOverview(baseGraph, "hub");
  const hubItem = hubOverview.items[0] as Record<string, unknown>;
  assert.ok(hubItem.project_coverage_frontier, "hub overview 应包含紧凑项目级覆盖摘要");
  assert.equal(hubOverview.truncated, false, "注入 project_coverage_frontier 不得撑爆 overview 2KB 预算");

  for (const isolatedScope of ["verify", "report", "agent"] as const) {
    const overview = projectOverview(baseGraph, isolatedScope);
    const item = overview.items[0] as Record<string, unknown>;
    assert.equal("project_coverage_frontier" in item, false, `${isolatedScope} 不得包含 project_coverage_frontier`);
  }

  assert.equal(compactProjectCoverageFrontierForOverview(hubProjection, "verify"), null);
});

test("P5: list_coverage_frontier 支持 scope=project 跨画布只读查询并严守项目权限与盲审隔离", async () => {
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "project", status: "tested", limit: 20 }).success, true);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "canvas" }).success, true);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "global" }).success, false);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "project", project_id: PROJECT_A }).success, false);

  // 盲审角色（含 review 角色与 independent_review 隔离模式）调用 scope=project 必须被拒绝
  for (const caller of [
    { graphScope: "verify", roleKind: "system", roleName: "verify_finding" },
    { graphScope: "report", roleKind: "system", roleName: "report" },
    { graphScope: "agent", roleKind: "role", roleName: "review" },
    { graphScope: "agent", roleKind: "role", roleName: "independent_review" },
    { graphScope: "agent", roleKind: "role", roleName: "audit", sharedAssetsIsolationMode: "independent_review" },
    { graphScope: "agent", roleKind: "role", roleName: "explore", sharedAssetsIsolationMode: "report" },
    { graphScope: "agent", roleKind: "role", roleName: "explore", sharedAssetsIsolationMode: "system_asset_free" },
    { graphScope: "hub", roleKind: "system", roleName: "goal_dispatcher" },
  ]) {
    await assert.rejects(
      () => executeAgentListCoverageFrontier({
        projectId: PROJECT_A,
        canvasId: CANVAS_CUR,
        ...caller,
        rawPayload: { scope: "project" },
      }),
      (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload" && err.path === "scope",
    );
  }

  // 正常 Hub/Worker 调用 scope=project 严格传入当前 Job project_id 与排除当前 canvas_id
  const seenParams: unknown[][] = [];
  const mockCoverageDb = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ");
    seenParams.push(values);
    if (text.includes("COUNT(*)::int AS total")) return [{ total: 1 }];
    if (text.includes("COUNT(DISTINCT canvas_id)")) return [{ source_canvases: 1 }];
    if (text.includes("GROUP BY surface_kind, status")) {
      return [{ surface_kind: "endpoint", status: "ruled_out", count: 1 }];
    }
    return [{
      id: "88888888-8888-4888-8888-888888888888",
      project_id: PROJECT_A,
      canvas_id: CANVAS_OLD_1,
      item_key: "POST /api/v1/admin/export",
      surface_kind: "endpoint",
      title: "管理员导出接口",
      status: "ruled_out",
      source_job_id: JOB_ID,
      last_job_id: JOB_ID,
      evidence_fact_id: null,
      details_json: { preconditions: { identity: "anonymous", untested_dimensions: ["admin"] } },
      fact_body_json: null,
      created_at: "2026-12-23T10:00:00.000Z",
      updated_at: "2026-12-23T10:00:00.000Z",
    }];
  }) as unknown as CoverageDb;

  const projectPage = await executeAgentListCoverageFrontier({
    projectId: PROJECT_A,
    canvasId: CANVAS_CUR,
    roleKind: "role",
    roleName: "explore",
    graphScope: "agent",
    sharedAssetsIsolationMode: "standard",
    rawPayload: { scope: "project", status: "ruled_out", limit: 10 },
    db: mockCoverageDb,
  });
  assert.equal(projectPage.scope, "project");
  assert.equal(projectPage.source_canvases, 1);
  assert.equal(projectPage.filtered_total, 1);
  const items = projectPage.items as Array<Record<string, unknown>>;
  assert.equal(items.length, 1);
  assert.equal(items[0]?.canvas_id, CANVAS_OLD_1);
  assert.deepEqual(
    (items[0]?.preconditions as Record<string, unknown>)?.untested_dimensions,
    ["admin"],
  );
  // 验证每条 SQL 均严格绑定冻结 projectId 并排除当前 canvasId
  assert.ok(seenParams.every((params) => params[0] === PROJECT_A && params[1] === CANVAS_CUR));

  // Hub（catalog_readonly）同样允许查询项目级跨画布覆盖前沿
  const hubProjectPage = await executeAgentListCoverageFrontier({
    projectId: PROJECT_A,
    canvasId: CANVAS_CUR,
    roleKind: "hub",
    roleName: "hub_reason",
    graphScope: "hub",
    sharedAssetsIsolationMode: "catalog_readonly",
    rawPayload: { scope: "project", limit: 10 },
    db: mockCoverageDb,
  });
  assert.equal(hubProjectPage.scope, "project");
  assert.equal(hubProjectPage.filtered_total, 1);

  // extractCoverageItemPreconditions 优先采信 Fact preconditions，其次回退 details_json
  const extracted = extractCoverageItemPreconditions(
    { preconditions: { identity: "member", untested_dimensions: ["admin"] } },
    { reason: "fallback reason" },
  );
  assert.equal(extracted?.identity, "member");
  assert.equal(extracted?.blocking_reason, "fallback reason");
});

test("P5: 动态跨画布覆盖前沿变化位于动态后缀，Hub 静态前缀保持字节级缓存稳定", () => {
  const staticPrefix = [
    "Hub 静态编排规则：禁止重复探测前提未变的已测暴露面。",
    "控制面操作：graph_query / list_coverage_frontier / submit_hub_decision。",
  ];
  const round1Summary = buildProjectCoverageFrontierSummary({ rows: makeCrossCanvasRows().slice(0, 2) });
  const round2Summary = buildProjectCoverageFrontierSummary({ rows: makeCrossCanvasRows() });

  const prompt1 = composeStablePrompt({
    staticPrefix,
    dynamicSuffix: [
      `画布（YAML）：\nproject_coverage_frontier: ${JSON.stringify(round1Summary)}`,
    ],
  }).prompt;
  const prompt2 = composeStablePrompt({
    staticPrefix,
    dynamicSuffix: [
      `画布（YAML）：\nproject_coverage_frontier: ${JSON.stringify(round2Summary)}`,
    ],
  }).prompt;

  const lcp = measurePromptPrefixLcp(prompt1, prompt2);
  assert.equal(lcp.staticPrefixIdentical, true);
  assert.equal(lcp.prefixSha256A, lcp.prefixSha256B);
  assert.notEqual(prompt1, prompt2);
});

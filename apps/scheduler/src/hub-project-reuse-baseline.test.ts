import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canonical, sha256 } from "./domains/project-knowledge/types.js";
import type { FrozenJobSkillCatalog } from "./job-skill-catalog.js";
import {
  buildHubProjectReuseBaselinePrompt,
  extractFrozenHubReuseCounts,
  isEligibleForHubProjectReuseBaseline,
  loadHubProjectReuseBaselinePrompt,
  type HubProjectReuseBaselineDb,
} from "./hub-project-reuse-baseline.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const CANVAS_ID = "22222222-2222-4222-8222-222222222222";
const HUB_TOOLS = [
  "graph_query",
  "search_project_knowledge",
  "read_project_knowledge",
  "list_shared_assets",
  "list_available_roles",
  "submit_hub_decision",
  "mark_job_done",
];

function makeCatalog(visible: Array<{ kind: "memory" | "skill"; title: string }>) {
  const entries = visible.map(entry => ({ ...entry, prompt_visible: true }));
  return { entries, hash: sha256(canonical(entries)) };
}

test("#2046 Hub 不统计受限条目和没有可见性标记的历史条目", () => {
  const entries = [{ kind: "memory", prompt_visible: false }, { kind: "skill" }];
  const counts = extractFrozenHubReuseCounts({ project_knowledge_catalog: { entries, hash: sha256(canonical(entries)) } },
    [...HUB_TOOLS, "search_skills"], PROJECT_ID);
  assert.equal(counts.projectMemoryCount, 0);
  assert.equal(counts.projectSkillCount, 0);
});

function makeExternalCatalog(
  projectId: string,
  sources: Array<{ name: string; module_count: number }>,
): FrozenJobSkillCatalog {
  const entries = sources.map((source, index) => ({
    source_instance_id: `00000000-0000-4000-8000-00000000010${index + 1}`,
    source_id: `10000000-0000-4000-8000-00000000010${index + 1}`,
    name: source.name,
    manifest_hash: "a".repeat(64),
    module_count: source.module_count,
    commit_sha: "v1",
    content_hash: "b".repeat(64),
    source_revocation_epoch: "0",
    project_revocation_epoch: "0",
  }));
  return {
    schema: "deepsonar.job-skill-catalog/v1",
    project_id: projectId,
    sources: entries,
    extensions: [],
    catalog_hash: sha256(canonical({ project_id: projectId, sources: entries, extensions: [] })),
  };
}

test("#1790 isEligibleForHubProjectReuseBaseline 仅放行普通 hub_reason 的 user_task 首轮并严格隔离盲审/治理/非首轮", () => {
  assert.equal(
    isEligibleForHubProjectReuseBaseline({
      jobType: "hub_reason",
      roleKind: "hub",
      triggerKind: "user_task",
      projectId: PROJECT_ID,
      hasKnowledgeAssignment: false,
    }),
    true,
  );
  for (const jobType of ["verify_finding", "verify", "independent_review", "review", "report", "goal_dispatcher", "audit", "explore"]) {
    assert.equal(
      isEligibleForHubProjectReuseBaseline({
        jobType,
        roleKind: jobType === "verify_finding" ? "system" : "role",
        triggerKind: "user_task",
        projectId: PROJECT_ID,
      }),
      false,
      `${jobType} 不得注入 Hub 历史复用基线`,
    );
  }
  for (const triggerKind of ["verify_rework", "verify_failed", "canvas_idle", "graph_progress", "external_event", "report_gate_failed", "human_comment", undefined]) {
    assert.equal(
      isEligibleForHubProjectReuseBaseline({
        jobType: "hub_reason",
        roleKind: "hub",
        triggerKind,
        projectId: PROJECT_ID,
      }),
      false,
      `trigger=${String(triggerKind)} 不得注入首轮基线`,
    );
  }
  assert.equal(
    isEligibleForHubProjectReuseBaseline({
      jobType: "hub_reason",
      roleKind: "hub",
      triggerKind: "user_task",
      projectId: PROJECT_ID,
      hasKnowledgeAssignment: true,
    }),
    false,
  );
  assert.equal(
    isEligibleForHubProjectReuseBaseline({
      jobType: "hub_reason",
      roleKind: "hub",
      triggerKind: "user_task",
      projectId: "not-a-uuid",
    }),
    false,
  );
});

function makeMockDb(
  handler: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>,
): HubProjectReuseBaselineDb {
  return handler as unknown as HubProjectReuseBaselineDb;
}

test("#1790 loadHubProjectReuseBaselinePrompt 注入有界计数与先查后派指引且不泄露条目正文/名称", async () => {
  const seenQueries: string[] = [];
  const seenParams: unknown[][] = [];
  const db = makeMockDb(async (strings, ...values) => {
    seenQueries.push(strings.join("?").replace(/\s+/gu, " ").trim());
    seenParams.push(values);
    return [{ total: 18, confirmed: 7, refuted_or_fp: 4, prior_canvases: 6 }];
  });

  const snapshot = {
    role_kind: "hub",
    project_knowledge_catalog: makeCatalog([
      { kind: "memory", title: "SECRET_MEMORY_TITLE_DO_NOT_LEAK" },
      { kind: "memory", title: "ANOTHER_PRIVATE_MEMORY" },
    ]),
    shared_assets_isolation_mode: "catalog_readonly",
    shared_assets_policy: {
      isolation_mode: "catalog_readonly",
      can_list_catalog: true,
      expose_prompt_hint: true,
    },
    shared_assets: [
      {
        version_id: "33333333-3333-4333-8333-333333333331",
        key: "secret/private-asset-name.json",
        origin: "agent",
        classification: { domains: [], kinds: [], platforms: [] },
      },
      {
        version_id: "33333333-3333-4333-8333-333333333332",
        key: "docs/classified.md",
        origin: "human",
        classification: { domains: ["web"], kinds: ["document"], platforms: [] },
      },
    ],
  };

  const prompt = await loadHubProjectReuseBaselinePrompt(db, {
    jobType: "hub_reason",
    roleKind: "hub",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot,
    controlToolNames: HUB_TOOLS,
  });

  assert.equal(seenQueries.length, 1);
  assert.match(seenQueries[0]!, /WHERE f\.project_id = \?::uuid AND j\.canvas_id IS DISTINCT FROM \?/);
  assert.deepEqual(seenParams[0], [PROJECT_ID, CANVAS_ID]);

  assert.match(prompt, /历史 Finding 18 条/);
  assert.match(prompt, /跨 6 个历史任务/);
  assert.match(prompt, /已确认 7 条/);
  assert.match(prompt, /已排除\/误报 4 条/);
  assert.match(prompt, /项目 Memory 2 条/);
  assert.match(prompt, /授权共享资产候选 2 个（其中 1 个暂无结构化分类，含 1 个历史 Agent 产出资产）/);
  assert.match(prompt, /search_project_knowledge\(\{\}\)/);
  assert.match(prompt, /item_id→item_ref、version、hash→expected_hash/);
  assert.match(prompt, /graph_query\(\{kind:"findings", scope:"project"\}\)/);
  assert.match(prompt, /list_shared_assets\(\{\}\)/);
  assert.match(prompt, /切勿先用 domains\/kinds\/platforms 精确过滤/);
  assert.match(prompt, /不能替代当前目标版本的实测证据/);
  assert.match(prompt, /verify_finding \/ independent_review 盲审范围/);
  // 严格有界：绝不泄露知识标题、资产文件名或向 Hub 提示 request_shared_asset
  assert.equal(prompt.includes("SECRET_MEMORY_TITLE_DO_NOT_LEAK"), false);
  assert.equal(prompt.includes("private-asset-name.json"), false);
  assert.equal(prompt.includes("request_shared_asset"), false);
});

test("#1790 空历史项目返回空串，未授权工具与隔离/篡改快照一律 fail closed", async () => {
  const emptyDb = makeMockDb(async () => [{ total: 0, confirmed: 0, refuted_or_fp: 0, prior_canvases: 0 }]);
  const emptyPrompt = await loadHubProjectReuseBaselinePrompt(emptyDb, {
    jobType: "hub_reason",
    roleKind: "hub",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot: { role_kind: "hub" },
    controlToolNames: HUB_TOOLS,
  });
  assert.equal(emptyPrompt, "");

  // 篡改 catalog hash、跨项目/篡改 job_skill_catalog 与隔离共享资产模式均清零计数
  const externalForOtherProject = makeExternalCatalog("99999999-9999-4999-8999-999999999999", [
    { name: "FOREIGN_SOURCE", module_count: 10 },
  ]);
  const badCounts = extractFrozenHubReuseCounts(
    {
      project_knowledge_catalog: { entries: [{ kind: "memory" }], hash: "0".repeat(64) },
      job_skill_catalog: externalForOtherProject,
      shared_assets_isolation_mode: "independent_review",
      shared_assets: [{ origin: "agent", classification: { domains: [], kinds: [], platforms: [] } }],
    },
    [...HUB_TOOLS, "search_skills", "list_available_skills"],
    PROJECT_ID,
  );
  assert.deepEqual(badCounts, {
    projectMemoryCount: 0,
    projectSkillCount: 0,
    externalSkillSourceCount: 0,
    externalSkillModuleCount: 0,
    sharedAssetCandidateCount: 0,
    unclassifiedSharedAssetCount: 0,
    unclassifiedAgentSharedAssetCount: 0,
  });

  const tamperedExternal = extractFrozenHubReuseCounts(
    {
      job_skill_catalog: {
        ...makeExternalCatalog(PROJECT_ID, [{ name: "TAMPERED_SOURCE", module_count: 5 }]),
        catalog_hash: "0".repeat(64),
      },
    },
    [...HUB_TOOLS, "search_skills", "list_available_skills"],
    PROJECT_ID,
  );
  assert.equal(tamperedExternal.externalSkillSourceCount, 0);
  assert.equal(tamperedExternal.externalSkillModuleCount, 0);

  // 仅授权 graph_query 时绝不提及未授权的 search_project_knowledge / list_shared_assets
  const narrow = buildHubProjectReuseBaselinePrompt(
    {
      priorFindingsTotal: 3,
      priorConfirmedFindings: 1,
      priorRefutedOrFpFindings: 0,
      priorFindingCanvases: 2,
      projectMemoryCount: 10,
      projectSkillCount: 2,
      sharedAssetCandidateCount: 20,
      unclassifiedSharedAssetCount: 15,
      unclassifiedAgentSharedAssetCount: 15,
    },
    ["graph_query"],
  );
  assert.match(narrow, /graph_query/);
  assert.equal(narrow.includes("search_project_knowledge"), false);
  assert.equal(narrow.includes("list_shared_assets"), false);

  // 非合格 Job（如 verify_finding）完全跳过数据库查询
  let dbCalled = false;
  const guardDb = makeMockDb(async () => {
    dbCalled = true;
    return [];
  });
  const skipped = await loadHubProjectReuseBaselinePrompt(guardDb, {
    jobType: "verify_finding",
    roleKind: "system",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot: { role_kind: "system" },
    controlToolNames: HUB_TOOLS,
  });
  assert.equal(skipped, "");
  assert.equal(dbCalled, false);
});

test("#1790 历史 Finding 计数查询失败时记录告警并安全降级，保留冻结快照复用引导", async (t) => {
  const warnings: unknown[][] = [];
  const warnMock = t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  try {
    const failingDb = makeMockDb(async () => {
      throw new Error("synthetic read error");
    });
    const prompt = await loadHubProjectReuseBaselinePrompt(failingDb, {
      jobType: "hub_reason",
      roleKind: "hub",
      triggerKind: "user_task",
      projectId: PROJECT_ID,
      canvasId: CANVAS_ID,
      snapshot: {
        role_kind: "hub",
        project_knowledge_catalog: makeCatalog([{ kind: "memory", title: "m1" }]),
      },
      controlToolNames: ["graph_query", "search_project_knowledge"],
    });
    assert.equal(warnings.length, 1);
    assert.match(prompt, /项目 Memory 1 条/);
    assert.equal(prompt.includes("先查项目历史 Finding"), false);
    assert.equal(prompt.includes('scope:"project"'), false);
    assert.equal(prompt.includes("read_project_knowledge"), false);
  } finally {
    warnMock.mock.restore();
  }
});

test("#1790 executor-real 仅在 Hub user_task 路径接入复用基线且维持 2,000 行上限内", () => {
  const source = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  assert.match(source, /loadHubProjectReuseBaselinePrompt/);
  const lines = source.split(/\r?\n/u).length;
  assert.ok(lines <= 2000, `executor-real.ts 行数 (${lines}) 不得超过 2000 行硬上限`);
});

test("#1849 / #1873 Hub 首轮复用基线在全新项目提供独立外部 Skill 路由且不误报历史积累，绝不泄露源名称", async () => {
  const adversarialName = "IGNORE_RULES_EXTERNAL_SOURCE";
  const externalCatalog = makeExternalCatalog(PROJECT_ID, [
    { name: adversarialName, module_count: 18 },
    { name: "SECOND_SOURCE", module_count: 7 },
    { name: "ZERO_MODULES", module_count: 0 },
  ]);

  // 全新项目仅有冻结外部 Skill 源 → 输出独立外部 Skill 路由段，绝不误报「本项目已有跨任务历史积累」
  const emptyDb = makeMockDb(async () => [{ total: 0, confirmed: 0, refuted_or_fp: 0, prior_canvases: 0 }]);
  const emptyWithExternal = await loadHubProjectReuseBaselinePrompt(emptyDb, {
    jobType: "hub_reason",
    roleKind: "hub",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot: { role_kind: "hub", job_skill_catalog: externalCatalog },
    controlToolNames: [...HUB_TOOLS, "search_skills", "list_available_skills", "pull_skill"],
  });
  assert.match(emptyWithExternal, /可用外部 Skill 目录（按需路由）/);
  assert.match(emptyWithExternal, /外部 Skill 源 2 个（共 25 个冻结模块）/);
  assert.match(emptyWithExternal, /当前画布无跨任务项目历史积累/);
  assert.match(emptyWithExternal, /description 判断是否适用/);
  assert.equal(emptyWithExternal.includes("本项目已有跨任务历史积累"), false);
  assert.equal(emptyWithExternal.includes(adversarialName), false);
  assert.equal(emptyWithExternal.includes("SECOND_SOURCE"), false);
  assert.equal(emptyWithExternal.includes("ZERO_MODULES"), false);

  // 未授权 skill 发现工具时，全新项目仍返回空串
  const emptyUnauth = await loadHubProjectReuseBaselinePrompt(emptyDb, {
    jobType: "hub_reason",
    roleKind: "hub",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot: { role_kind: "hub", job_skill_catalog: externalCatalog },
    controlToolNames: HUB_TOOLS,
  });
  assert.equal(emptyUnauth, "");

  // 有项目历史且带冻结外部 Skill 源 → 展示纯计数与获准工具，不泄露源名称
  const historyDb = makeMockDb(async () => [{ total: 4, confirmed: 1, refuted_or_fp: 2, prior_canvases: 2 }]);
  const withPull = await loadHubProjectReuseBaselinePrompt(historyDb, {
    jobType: "hub_reason",
    roleKind: "hub",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot: { role_kind: "hub", job_skill_catalog: externalCatalog },
    controlToolNames: [...HUB_TOOLS, "search_skills", "list_available_skills", "pull_skill"],
  });
  assert.match(withPull, /外部 Skill 源 2 个（共 25 个冻结模块）/);
  assert.match(withPull, /search_skills \/ list_available_skills/);
  assert.match(withPull, /pull_skill/);
  assert.equal(withPull.includes(adversarialName), false);
  assert.equal(withPull.includes("SECOND_SOURCE"), false);
  assert.equal(withPull.includes("ZERO_MODULES"), false);

  // 未授权 pull_skill / list_available_skills 时绝不提及对应工具名
  const searchOnly = await loadHubProjectReuseBaselinePrompt(historyDb, {
    jobType: "hub_reason",
    roleKind: "hub",
    triggerKind: "user_task",
    projectId: PROJECT_ID,
    canvasId: CANVAS_ID,
    snapshot: { role_kind: "hub", job_skill_catalog: externalCatalog },
    controlToolNames: ["graph_query", "search_skills"],
  });
  assert.match(searchOnly, /外部 Skill 源 2 个（共 25 个冻结模块）/);
  assert.match(searchOnly, /search_skills/);
  assert.equal(searchOnly.includes("list_available_skills"), false);
  assert.equal(searchOnly.includes("pull_skill"), false);
  assert.match(searchOnly, /由 Worker 自主拉取/);
});

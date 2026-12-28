import assert from "node:assert/strict";
import { usageLine } from "./project-knowledge-card.js";
import test from "node:test";
import { projectKnowledgeApi, type KnowledgeActivity } from "./ProjectKnowledgeApi";

test("knowledge management requests keep exact project/version scope and surface server error codes", async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const calls: Array<{ path: string; method: string; body?: string; authorization?: string }> = [];
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => key === "deepsonar_api_token" ? "fixture-token" : null,
  } });
  globalThis.fetch = (async (input, init) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ path: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined,
      authorization: headers.Authorization });
    if (calls.length === 2) return new Response(JSON.stringify({ error_code: "KNOWLEDGE_GRANT_DENIED" }), { status: 409 });
    return new Response(JSON.stringify({ id: "grant" }), { status: 201 });
  }) as typeof fetch;
  try {
    await projectKnowledgeApi.grant("owner", "item", "version", "grantee");
    assert.deepEqual(calls[0], {
      path: "/api/projects/owner/knowledge/item/versions/version/grants",
      method: "POST", body: '{"grantee_project_id":"grantee"}', authorization: "Bearer fixture-token",
    });
    await assert.rejects(projectKnowledgeApi.revokeVersion("owner", "item", "version", "reason"),
      /KNOWLEDGE_GRANT_DENIED/);
    assert.equal(calls[1]?.path, "/api/projects/owner/knowledge/item/versions/version/revoke");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("activity requests encode project and use bounded explicit pagination", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = (async input => {
    paths.push(String(input));
    const page: KnowledgeActivity = {
      summary: { registered_sources: 0, collected_sources: 0, skipped_sources: 0, pending_sources: 0,
        active_memory: 0, active_skills: 0, draft_items: 0, completed_work: 0, blocked_work: 0,
        usage_count: 0, feedback_count: 0, successful_feedback: 0 },
      skipped_sources: [], items: [], next_offset: null,
    };
    return new Response(JSON.stringify(page));
  }) as typeof fetch;
  try {
    const activity = await projectKnowledgeApi.activity("project/a");
    assert.equal(activity.summary.registered_sources, 0);
    await projectKnowledgeApi.activity("project-b", { limit: 5, offset: 10 });
    assert.deepEqual(paths, ["/api/projects/project%2Fa/knowledge/activity?limit=10&offset=0",
      "/api/projects/project-b/knowledge/activity?limit=5&offset=10"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("#1256 卡片评价行按契约语义显示：不适用、未评价与有评价三态", async () => {
  const { feedbackLine } = await import("./project-knowledge-card.js");
  // 无记录：明确零样本，不写 0 次使用。
  assert.equal(feedbackLine(undefined), "暂无评价");
  assert.equal(feedbackLine({ total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 }), "暂无评价");
  // 读过但都没评价：说清是未评价，不是「无用」。
  assert.equal(feedbackLine({ total: 3, success: 0, failure: 0, inapplicable: 0, unrated: 3 }), "3 条未评价");
  // 有评价：inapplicable 显示「不适用」，不叫「使用次数」。
  const line = feedbackLine({ total: 8, success: 5, failure: 1, inapplicable: 2, unrated: 0 });
  assert.equal(line, "有用 5 · 不适用 2 · 无用 1");
  assert.doesNotMatch(line, /部分有用/u);
  assert.doesNotMatch(line, /使用次数/u);
  // 有评价也有未评价时把未评价单列。
  assert.equal(feedbackLine({ total: 10, success: 5, failure: 1, inapplicable: 2, unrated: 2 }),
    "有用 5 · 不适用 2 · 无用 1 · 未评价 2");
});

test("#1256 人类维护请求打到项目知识入口，编辑带 expected_version", async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => key === "deepsonar_api_token" ? "fixture-token" : null,
  } });
  globalThis.fetch = (async (input, init) => {
    calls.push({ path: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined });
    return new Response(JSON.stringify({ item_ref: "item", version_ref: "version", version: 2, status: "active" }), { status: 201 });
  }) as typeof fetch;
  try {
    await projectKnowledgeApi.create("owner", { kind: "memory", logical_key: "human-key", title: "人工知识", content: "正文" });
    await projectKnowledgeApi.revise("owner", "item", { expected_version: 1, title: "人工知识（改）", content: "新正文", reason: "修正错别字" });
    await projectKnowledgeApi.archive("owner", "item");
    await projectKnowledgeApi.restore("owner", "item");
    assert.deepEqual(calls.map((call) => [call.method, call.path]), [
      ["POST", "/api/projects/owner/knowledge"],
      ["POST", "/api/projects/owner/knowledge/item/versions"],
      ["POST", "/api/projects/owner/knowledge/item/archive"],
      ["POST", "/api/projects/owner/knowledge/item/restore"],
    ]);
    assert.equal(calls[0]?.body, '{"kind":"memory","logical_key":"human-key","title":"人工知识","content":"正文"}');
    assert.equal(calls[1]?.body, '{"expected_version":1,"title":"人工知识（改）","content":"新正文","reason":"修正错别字"}');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  }
});

test("#1321 使用统计行：零次、有计数、不可用三态分开显示", () => {
  assert.equal(usageLine(undefined), "", "没有统计字段时不显示空行");
  assert.equal(usageLine(null), "", "null 同样不显示");
  assert.equal(usageLine({ available: true, reads: 0, adoptions: 0 }), "读取 0 次 · 确认采纳 0 次",
    "真实零次要显示成 0，而不是隐藏");
  assert.equal(usageLine({ available: true, reads: 5, adoptions: 1 }), "读取 5 次 · 确认采纳 1 次",
    "读取与确认采纳是两个数字，不能混写");
  assert.equal(usageLine({ available: false, reads: null, adoptions: null }), "使用统计暂不可用",
    "统计失败必须如实显示不可用，不能冒充零次");
  assert.equal(usageLine({ available: true, reads: 0, adoptions: 0, hits: 0 }),
    "读取 0 次 · 确认采纳 0 次 · 搜索命中 0 次", "命中为真零时也要显示 0，不能省略成没有命中");
  assert.equal(usageLine({ available: true, reads: 0, adoptions: 0, hits: 3 }),
    "读取 0 次 · 确认采纳 0 次 · 搜索命中 3 次", "只被搜索命中、没被打开时，读取为 0 而命中为 3");
  assert.equal(usageLine({ available: true, reads: 0, adoptions: 0, hits: null }), "使用统计暂不可用",
    "命中数缺失/未知时整体按不可用展示，不能默认成 0");
});

test("#1609 P2-8 全局与任务视角知识 API 保持查询参数与路径编码", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = (async (input) => {
    paths.push(String(input));
    return new Response(JSON.stringify({ items: [], next_offset: null }), { status: 200 });
  }) as typeof fetch;
  try {
    await projectKnowledgeApi.listGlobal({ project_id: "proj-1", kind: "memory", status: "active", query: "鉴权", offset: 10, limit: 15 });
    await projectKnowledgeApi.listCanvas("canvas/a", { kind: "memory", query: "固定", offset: 0, limit: 20 });
    await projectKnowledgeApi.list("proj-1", { sort: "human_up", order: "desc", offset: 0, limit: 20 });
    await projectKnowledgeApi.list("proj-1", { sort: "helpful", order: "desc", offset: 0, limit: 20 });
    await projectKnowledgeApi.list("proj-1", { sort: "helpful", order: "asc", offset: 0, limit: 20 });
    await projectKnowledgeApi.listGlobal({ sort: "adoptions", order: "asc", offset: 0, limit: 20 });
    await projectKnowledgeApi.list("proj-1", { sort: "updated", order: "asc", offset: 0, limit: 20 });
    await projectKnowledgeApi.list("proj-1", { sort: "updated", order: "desc", offset: 0, limit: 20 });
    assert.deepEqual(paths, [
      "/api/knowledge?project_id=proj-1&kind=memory&status=active&query=%E9%89%B4%E6%9D%83&offset=10&limit=15",
      "/api/canvases/canvas%2Fa/knowledge?kind=memory&query=%E5%9B%BA%E5%AE%9A&offset=0&limit=20",
      "/api/projects/proj-1/knowledge?sort=human_up&order=desc&offset=0&limit=20",
      "/api/projects/proj-1/knowledge?sort=helpful&order=desc&offset=0&limit=20",
      "/api/projects/proj-1/knowledge?sort=helpful&order=asc&offset=0&limit=20",
      "/api/knowledge?sort=adoptions&order=asc&offset=0&limit=20",
      "/api/projects/proj-1/knowledge?sort=updated&order=asc&offset=0&limit=20",
      "/api/projects/proj-1/knowledge?sort=updated&order=desc&offset=0&limit=20",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("人工点赞评价 API 路径、方法与请求体契约", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ path: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined });
    return new Response(JSON.stringify({
      summary: { up: 1, down: 0, comment_count: 1, my_vote: "up", my_comment: "实用" },
      items: [],
      next_offset: null,
      removed: true,
    }), { status: 200 });
  }) as typeof fetch;
  try {
    await projectKnowledgeApi.humanReviews("proj-1", "item/1", { limit: 10, offset: 5 });
    await projectKnowledgeApi.upsertHumanReview("proj-1", "item/1", { vote: "up", comment: "实用" });
    await projectKnowledgeApi.deleteHumanReview("proj-1", "item/1");
    assert.deepEqual(calls, [
      { path: "/api/projects/proj-1/knowledge/item%2F1/human-reviews?limit=10&offset=5", method: "GET", body: undefined },
      { path: "/api/projects/proj-1/knowledge/item%2F1/human-review", method: "PUT", body: '{"vote":"up","comment":"实用"}' },
      { path: "/api/projects/proj-1/knowledge/item%2F1/human-review", method: "DELETE", body: undefined },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("知识排序选项、升降序校验与标签解析遵循后端边界", async () => {
  const { KNOWLEDGE_SORT_OPTIONS, isKnowledgeListOrder, isKnowledgeListSort, parseKnowledgeKeywords } = await import("./project-knowledge-card.js");
  assert.deepEqual(
    KNOWLEDGE_SORT_OPTIONS.map((item) => item.value),
    ["helpful", "updated", "human_up", "human_down", "adoptions", "hits", "reads", "inapplicable", "failure", "unrated"],
  );
  assert.equal(isKnowledgeListSort("human_up"), true);
  assert.equal(isKnowledgeListSort("human_down"), true);
  assert.equal(isKnowledgeListSort("hits"), true);
  assert.equal(isKnowledgeListSort("inapplicable"), true);
  assert.equal(isKnowledgeListSort("unrated"), true);
  assert.equal(isKnowledgeListSort("reads"), true);
  assert.equal(isKnowledgeListSort("helpful_desc"), false);
  assert.equal(isKnowledgeListOrder("asc"), true);
  assert.equal(isKnowledgeListOrder("desc"), true);
  assert.equal(isKnowledgeListOrder("sideways"), false);
  assert.deepEqual(
    parseKnowledgeKeywords(" auth, sw:nginx:1.25，auth  proxy；\n  "),
    ["auth", "sw:nginx:1.25", "proxy"],
  );
});

test("全局 Skill 观测 API 路径编码与 403/503 错误类型保留", async () => {
  const { SkillObservabilityHttpError } = await import("./ProjectKnowledgeApi");
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  let mode: "ok" | "403" | "503" = "ok";
  globalThis.fetch = (async (input) => {
    paths.push(String(input));
    if (mode === "403") return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    if (mode === "503") return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    return new Response(
      JSON.stringify({
        scope: "global",
        project_id: null,
        window: { since: "2026-12-01T00:00:00.000Z", until: null },
        project_scope_summary: {
          total_projects: 2,
          active_projects: 2,
          pulled_projects: 1,
          pull_rate_buckets: { high: 1, medium: 0, low: 0, zero: 1 },
        },
        project_summaries: [],
        job_counts: {
          total_jobs: 10,
          authorized_jobs: 8,
          observed_group_jobs: 8,
          business_skill_pulled_jobs: 4,
          observed_group_pulled_jobs: 4,
          pull_rate: 0.5,
          observed_group_pull_rate: 0.5,
        },
        usage_counts: {
          platform_op_events: 0,
          business_skill_pull_attempts: 4,
          business_skill_pull_succeeded: 4,
          business_skill_pull_errors: 0,
          business_skill_dedup_records: 4,
          business_skill_adopted_confirmed: 3,
          business_skill_feedback_recorded: 3,
          business_skill_feedback_unknown: 1,
          business_skill_out_of_cohort_pulls: 0,
        },
        discovery_counts: {
          search_events: 0,
          search_hit_events: 0,
          browse_events: 0,
          browse_hit_events: 0,
          catalog_list_events: 0,
        },
        funnel: {
          authorized_jobs: 8,
          discovered_jobs: 5,
          searched_jobs: 2,
          browsed_jobs: 4,
          pulled_jobs: 4,
          feedback_jobs: 3,
          adopted_jobs: 3,
          unhelpful_jobs: 0,
        },
        audit_sources: {
          catalog_list_audit: true,
          business_skill_pull_audit: true,
          platform_op_audit: true,
          search_hit_audit: true,
        },
        skill_items: [],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const res = await projectKnowledgeApi.globalSkillObservability({ since: "2026-12-01T00:00:00.000Z" });
    assert.equal(res.scope, "global");
    assert.equal(res.project_scope_summary.total_projects, 2);
    assert.equal(paths[0], "/api/skill-observability?since=2026-12-01T00%3A00%3A00.000Z");

    mode = "403";
    await assert.rejects(
      projectKnowledgeApi.globalSkillObservability({}),
      (err: unknown) => err instanceof SkillObservabilityHttpError && err.status === 403,
    );

    mode = "503";
    await assert.rejects(
      projectKnowledgeApi.globalSkillObservability({}),
      (err: unknown) => err instanceof SkillObservabilityHttpError && err.status === 503,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("#1944 Skill 观测 section 查询参数序列化与按需明细请求契约", async () => {
  const { SkillObservabilityHttpError } = await import("./ProjectKnowledgeApi");
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  let mode: "ok" | "403" | "503" = "ok";
  globalThis.fetch = (async (input) => {
    paths.push(String(input));
    if (mode === "403") return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    if (mode === "503") return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    return new Response(
      JSON.stringify({
        scope: "project",
        project_id: "00000000-0000-4000-8000-000000000001",
        sampling_snapshot_at: "2026-12-28T08:00:00.000Z",
        filters: { since: null, until: null, version: null, job_type: null },
        loaded_sections: { core: false, skill_items: false, platform_api: true },
        platform_api_summary: [],
        data_notes: [],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    await projectKnowledgeApi.globalSkillObservability({ since: "2026-12-01T00:00:00.000Z", section: "summary" });
    await projectKnowledgeApi.skillObservability("proj/1", { section: "core" });
    await projectKnowledgeApi.skillObservabilityDetails("proj/1", { since: "2026-12-01T00:00:00.000Z" });
    await projectKnowledgeApi.globalSkillObservabilityDetails({ job_type: "explore" });
    assert.deepEqual(paths, [
      "/api/skill-observability?since=2026-12-01T00%3A00%3A00.000Z&section=summary",
      "/api/projects/proj%2F1/skill-observability?section=core",
      "/api/projects/proj%2F1/skill-observability?since=2026-12-01T00%3A00%3A00.000Z&section=details",
      "/api/skill-observability?job_type=explore&section=details",
    ]);

    mode = "403";
    await assert.rejects(
      projectKnowledgeApi.skillObservabilityDetails("proj-1"),
      (err: unknown) => err instanceof SkillObservabilityHttpError && err.status === 403,
    );
    mode = "503";
    await assert.rejects(
      projectKnowledgeApi.globalSkillObservabilityDetails(),
      (err: unknown) => err instanceof SkillObservabilityHttpError && err.status === 503,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import {
  SkillObservabilityHttpError,
  type GlobalSkillObservabilitySummary,
  type JobSkillObservabilitySummary,
  type SkillObservabilitySummary,
} from "../../ProjectKnowledgeApi";

const BASE_SUMMARY: SkillObservabilitySummary = {
  project_id: "00000000-0000-4000-8000-000000000001",
  sampling_snapshot_at: "2026-12-26T08:00:00.000Z",
  filters: { since: null, until: null, version: null, job_type: null },
  catalog_scope: {
    project_skill_count: 0,
    project_memory_count: 269,
    external_source_count: 2,
    external_module_count: 12,
    snapshot_at: "2026-12-26T08:00:00.000Z",
    live_readable: true,
    global_catalog_empty: false,
  },
  job_counts: {
    total_jobs: 2067,
    authorized_jobs: 2056,
    observed_group_jobs: 1867,
    observed_group_pulled_jobs: 1,
    business_skill_pulled_jobs: 1,
    observed_group_pull_rate: 1 / 1867,
    archive_covered_jobs: 2032,
    archive_missing_jobs: 35,
    archive_coverage_rate: 2032 / 2067,
  },
  usage_counts: {
    business_skill_dedup_records: 1,
    business_skill_request_count: null,
    business_skill_request_count_status: "unknown",
    project_memory_records: 269,
    builtin_instruction_reads: "unknown",
    business_skill_feedback_recorded: 0,
    business_skill_feedback_unknown: 1,
    business_skill_adopted_confirmed: 0,
  },
  stage_breakdown: {
    server_recorded_jobs: 1,
    authorized_without_usage_jobs: 2055,
    evidence_insufficient_jobs: 2055,
    query_no_match_jobs: "unknown",
    pull_denied_jobs: "unknown",
    pull_failed_jobs: "unknown",
    client_read_confirmed_jobs: "unknown",
    client_read_unknown_jobs: 1,
  },
  funnel: {
    authorized_jobs: 2056,
    discovered_jobs: 12,
    searched_jobs: 4,
    browsed_jobs: 9,
    pulled_jobs: 1,
    feedback_jobs: 0,
    adopted_jobs: 0,
    unhelpful_jobs: 0,
  },
  data_notes: ["示例口径说明条目。"],
};

const GLOBAL_SUMMARY: GlobalSkillObservabilitySummary = {
  scope: "global",
  sampling_snapshot_at: "2026-12-26T08:00:00.000Z",
  filters: BASE_SUMMARY.filters,
  catalog_scope: BASE_SUMMARY.catalog_scope,
  job_counts: BASE_SUMMARY.job_counts,
  usage_counts: BASE_SUMMARY.usage_counts,
  stage_breakdown: BASE_SUMMARY.stage_breakdown,
  funnel: BASE_SUMMARY.funnel!,
  platform_api_summary: [],
  data_notes: BASE_SUMMARY.data_notes,
  project_scope_summary: {
    total_projects: 6,
    active_projects: 6,
    pulled_projects: 3,
    pull_rate_buckets: { high: 1, medium: 1, low: 1, zero: 3 },
  },
  project_summaries: [
    {
      project_id: "p-1",
      project_name: "核心支付网关",
      authorized_jobs: 50,
      observed_group_jobs: 40,
      observed_group_pulled_jobs: 0,
      observed_group_pull_rate: 0,
      unpulled_authorized_jobs: 40,
      business_skill_dedup_records: 0,
      adopted_jobs: 0,
      unhelpful_count: 0,
      pull_error_count: 1,
      pulled_skill_count: 0,
      catalog_skill_count: 12,
    },
    {
      project_id: "p-2",
      project_name: "用户中心",
      authorized_jobs: 30,
      observed_group_jobs: 25,
      observed_group_pulled_jobs: 1,
      observed_group_pull_rate: 1 / 25,
      unpulled_authorized_jobs: 24,
      business_skill_dedup_records: 1,
      adopted_jobs: 0,
      unhelpful_count: 0,
      pull_error_count: 0,
      pulled_skill_count: 1,
      catalog_skill_count: 12,
    },
    {
      project_id: "p-3",
      project_name: "订单服务",
      authorized_jobs: 20,
      observed_group_jobs: 20,
      observed_group_pulled_jobs: 0,
      observed_group_pull_rate: 0,
      unpulled_authorized_jobs: 20,
      business_skill_dedup_records: 0,
      adopted_jobs: 0,
      unhelpful_count: 0,
      pull_error_count: 0,
      pulled_skill_count: 0,
      catalog_skill_count: 12,
    },
    {
      project_id: "p-4",
      project_name: "开放平台",
      authorized_jobs: 18,
      observed_group_jobs: 18,
      observed_group_pulled_jobs: 3,
      observed_group_pull_rate: 3 / 18,
      unpulled_authorized_jobs: 15,
      business_skill_dedup_records: 4,
      adopted_jobs: 2,
      unhelpful_count: 0,
      pull_error_count: 0,
      pulled_skill_count: 2,
      catalog_skill_count: 12,
    },
    {
      project_id: "p-5",
      project_name: "风控引擎",
      authorized_jobs: 10,
      observed_group_jobs: 10,
      observed_group_pulled_jobs: 0,
      observed_group_pull_rate: 0,
      unpulled_authorized_jobs: 10,
      business_skill_dedup_records: 0,
      adopted_jobs: 0,
      unhelpful_count: 0,
      pull_error_count: 0,
      pulled_skill_count: 0,
      catalog_skill_count: 12,
    },
    {
      project_id: "p-6",
      project_name: "实验沙箱",
      authorized_jobs: 3,
      observed_group_jobs: 3,
      observed_group_pulled_jobs: 2,
      observed_group_pull_rate: 2 / 3,
      unpulled_authorized_jobs: 1,
      business_skill_dedup_records: 2,
      adopted_jobs: 1,
      unhelpful_count: 0,
      pull_error_count: 0,
      pulled_skill_count: 1,
      catalog_skill_count: 12,
    },
  ],
  skill_items: [
    {
      selector: "builtin:platform-guide",
      display_name: "平台指南",
      source_name: "DeepSonar-Builtin",
      source_kind: "builtin",
      search_hit_count: 2,
      browse_hit_count: 5,
      pull_count: 3,
      dedup_pull_count: 3,
      pull_count_source: "exact",
      pulled_jobs: 2,
      project_coverage_count: 2,
      searched_not_pulled_count: 0,
      pull_denied_count: 0,
      pull_failed_count: 0,
      adopted_count: 1,
      feedback_recorded_count: 1,
      feedback_unhelpful_count: 0,
      feedback_unrated_count: 2,
      last_used_at: "2026-12-26T09:00:00.000Z",
      optimization_signal: "healthy",
    },
    {
      selector: "official:idor-check",
      display_name: "越权检测",
      source_name: "Official",
      source_kind: "external",
      search_hit_count: 5,
      browse_hit_count: 0,
      pull_count: 1,
      dedup_pull_count: 1,
      pull_count_source: "exact",
      pulled_jobs: 1,
      project_coverage_count: 1,
      searched_not_pulled_count: 4,
      pull_denied_count: 0,
      pull_failed_count: 0,
      adopted_count: 0,
      feedback_recorded_count: 0,
      feedback_unhelpful_count: 0,
      feedback_unrated_count: 1,
      last_used_at: "2026-12-26T09:05:00.000Z",
      optimization_signal: "high_drop_off",
    },
    {
      selector: "official:dormant-scan",
      display_name: "休眠巡检",
      source_name: "Official",
      source_kind: "external",
      search_hit_count: 0,
      browse_hit_count: 3,
      pull_count: 0,
      dedup_pull_count: 0,
      pull_count_source: "exact",
      pulled_jobs: 0,
      project_coverage_count: 0,
      searched_not_pulled_count: 0,
      pull_denied_count: 0,
      pull_failed_count: 0,
      adopted_count: 0,
      feedback_recorded_count: 0,
      feedback_unhelpful_count: 0,
      feedback_unrated_count: 0,
      last_used_at: null,
      optimization_signal: "unused_in_catalog",
    },
  ],
};

async function withDom(context: test.TestContext) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  context.after(async () => {
    await act(async () => {
      root.unmount();
    });
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return { dom, root, flush };
}

test("SkillObservabilityPanel 渲染 4 步漏斗，403 清空旧数据且 503 不回填 0", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  let callCount = 0;
  let mode: "ready" | "forbidden" | "unavailable" = "ready";
  const loadFn = async () => {
    callCount += 1;
    if (mode === "forbidden") {
      throw new SkillObservabilityHttpError(403, "SKILL_OBSERVABILITY_SCOPE_DENIED", "forbidden");
    }
    if (mode === "unavailable") {
      throw new SkillObservabilityHttpError(503, "SKILL_OBSERVABILITY_UNAVAILABLE", "unavailable");
    }
    return BASE_SUMMARY;
  };

  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: BASE_SUMMARY.project_id, loadFn }));
  });
  await flush();

  const textReady = dom.window.document.body.textContent ?? "";
  assert.match(textReady, /2 源 \/ 12 条/u);
  assert.match(textReady, /可调用任务/u);
  assert.match(textReady, /目录发现/u);
  assert.match(textReady, /1 \/ 1867/u);
  assert.match(textReady, /0\.05%/u);
  assert.match(textReady, /反馈落地/u);
  assert.match(textReady, /已记录反馈 0 · 待反馈 1/u);
  assert.match(textReady, /搜索 4 · 浏览 9/u);
  assert.doesNotMatch(textReady, /非未读|非未采用|非失败率|不等同|不影响原任务状态/u);
  assert.doesNotMatch(textReady, /示例口径说明条目/u, "口径说明默认不得平铺露出");

  const toggleBtn = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleBtn && toggleBtn.getAttribute("aria-expanded") === "false", "底层统计默认折叠");
  await act(async () => {
    toggleBtn.click();
  });
  const expandedText = dom.window.document.body.textContent ?? "";
  assert.match(expandedText, /项目 0 · 实时可读/u);
  assert.match(expandedText, /2032 \/ 2067/u);
  assert.match(expandedText, /98%/u);
  assert.match(expandedText, /缺归档 35/u);
  assert.match(expandedText, /证据不足 2055/u);
  assert.match(expandedText, /269 \/ 未知/u);
  const notesDetails = dom.window.document.querySelector("details.so-notes-details");
  assert.ok(notesDetails && !notesDetails.hasAttribute("open"));

  mode = "forbidden";
  const refreshBtn = [...dom.window.document.querySelectorAll("button")].find((btn) =>
    (btn.textContent ?? "").includes("刷新统计"),
  );
  assert.ok(refreshBtn);
  await act(async () => {
    refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush();

  const forbiddenText = dom.window.document.body.textContent ?? "";
  assert.ok(callCount >= 2);
  assert.match(forbiddenText, /无权查看项目技能统计/u);
  assert.doesNotMatch(forbiddenText, /1867/u);
  assert.doesNotMatch(forbiddenText, /2032/u);
  assert.ok(dom.window.document.querySelector("[role='alert']"));

  mode = "unavailable";
  await act(async () => {
    refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush();

  const unavailableText = dom.window.document.body.textContent ?? "";
  assert.match(unavailableText, /统计暂不可用（未知）/u);
  assert.doesNotMatch(unavailableText, /0 \/ 0/u);
  assert.ok(dom.window.document.querySelector("[role='status']"));
});

test("SkillObservabilityPanel 全局模式展示 4 档分布、Top 5 拖累项目、展开全部与低样本中性态", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");
  const selectedProjects: Array<string | null> = [];

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: null,
        onSelectProject: (pid) => selectedProjects.push(pid),
        loadGlobalFn: async () => GLOBAL_SUMMARY,
      }),
    );
  });
  await flush();

  const text = dom.window.document.body.textContent ?? "";
  assert.match(text, /全局 Skill 使用观测/u);
  assert.match(text, /项目拉取率分布/u);
  assert.match(text, /活跃 6 \/ 6 · 已拉取 3/u);
  assert.match(text, /高 ≥50%/u);
  assert.match(text, /零拉取/u);
  // 默认只展示 Top 5 未拉取最多的项目
  assert.match(text, /核心支付网关/u);
  assert.doesNotMatch(text, /实验沙箱/u);
  assert.match(text, /查看全部项目（剩余 1 个）/u);

  const expandBtn = dom.window.document.querySelector<HTMLButtonElement>("button.so-expand-btn");
  assert.ok(expandBtn);
  await act(async () => {
    expandBtn.click();
  });
  const expandedText = dom.window.document.body.textContent ?? "";
  assert.match(expandedText, /实验沙箱/u);

  // 低样本（< 5 任务）项目拉取率必须使用中性色 is-muted
  const projRows = [...dom.window.document.querySelectorAll(".so-proj-row")];
  const sandboxRow = projRows.find((row) => (row.textContent ?? "").includes("实验沙箱"));
  assert.ok(sandboxRow);
  assert.ok(sandboxRow.querySelector(".so-proj-rate.is-muted"));

  // 点击项目名触发下钻
  const payBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>("button.so-proj-link")].find((btn) =>
    (btn.textContent ?? "").includes("核心支付网关"),
  );
  assert.ok(payBtn);
  await act(async () => {
    payBtn.click();
  });
  assert.deepEqual(selectedProjects, ["p-1"]);
});

test("SkillObservabilityPanel 展示内置源、全目录未启用 Skill、行展开明细与状态/来源筛选", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: null,
        loadGlobalFn: async () => GLOBAL_SUMMARY,
      }),
    );
  });
  await flush();

  const text = dom.window.document.body.textContent ?? "";
  assert.match(text, /平台指南/u);
  assert.match(text, /内置/u);
  assert.ok(dom.window.document.querySelector(".so-src-tag.is-builtin"));
  assert.match(text, /越权检测/u);
  assert.match(text, /高流失/u);
  assert.match(text, /休眠巡检/u);
  assert.match(text, /未启用/u);
  assert.doesNotMatch(text, /builtin:platform-guide/u, "原始 selector 默认折叠在行详情内");

  // 点击行展开原始标识与目录浏览/待反馈明细
  const guideRow = [...dom.window.document.querySelectorAll<HTMLTableRowElement>("tr.so-skill-row")].find((r) =>
    (r.textContent ?? "").includes("平台指南"),
  );
  assert.ok(guideRow);
  await act(async () => {
    guideRow.click();
  });
  const detailText = dom.window.document.querySelector(".so-row-detail")?.textContent ?? "";
  assert.match(detailText, /builtin:platform-guide/u);
  assert.match(detailText, /DeepSonar-Builtin/u);
  assert.match(detailText, /目录浏览：5/u);
  assert.match(detailText, /待反馈：2/u);

  // 点击「需关注」仅保留 high_drop_off
  const attentionBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>(".so-seg-btn")].find(
    (b) => b.textContent === "需关注",
  );
  assert.ok(attentionBtn);
  await act(async () => {
    attentionBtn.click();
  });
  const attText = dom.window.document.querySelector(".so-table")?.textContent ?? "";
  assert.match(attText, /越权检测/u);
  assert.doesNotMatch(attText, /平台指南/u);
  assert.doesNotMatch(attText, /休眠巡检/u);

  // 点击「未启用」仅保留 unused_in_catalog
  const unusedBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>(".so-seg-btn")].find(
    (b) => b.textContent === "未启用",
  );
  assert.ok(unusedBtn);
  await act(async () => {
    unusedBtn.click();
  });
  const unusedText = dom.window.document.querySelector(".so-table")?.textContent ?? "";
  assert.match(unusedText, /休眠巡检/u);
  assert.doesNotMatch(unusedText, /越权检测/u);
});

test("SkillObservabilityPanel 与 DashboardSkillSummaryCard 仅展示完整且一致的观察组统计", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");
  const { DashboardSkillSummaryCard } = await import("../dashboard/DashboardSkillSummaryCard");

  async function render(overrides: Partial<SkillObservabilitySummary["job_counts"]>) {
    const job_counts = {
      ...BASE_SUMMARY.job_counts,
      observed_group_jobs: 8,
      observed_group_pulled_jobs: 2,
      business_skill_pulled_jobs: 5,
      observed_group_pull_rate: 0.25,
      ...overrides,
    };
    await act(async () => {
      root.render(createElement(MemoryRouter, null,
        createElement(SkillObservabilityPanel, {
          projectId: BASE_SUMMARY.project_id,
          loadFn: async () => ({ ...BASE_SUMMARY, job_counts }),
        }),
        createElement(DashboardSkillSummaryCard, {
          loadGlobalFn: async () => ({ ...GLOBAL_SUMMARY, job_counts }),
        }),
      ));
    });
    await flush();
    const doc = dom.window.document;
    const values = (selector: string) => [...doc.querySelectorAll(selector)].map((el) => el.textContent);
    return {
      panel: values(".so-funnel-step:first-child .so-funnel-value, .so-funnel-step:nth-child(3) :is(.so-funnel-value, .so-funnel-pct)"),
      card: values(".ds-skill-kpi:nth-child(-n+2) :is(.ds-skill-kpi-val, .ds-skill-kpi-pct)"),
      split: doc.querySelector(".so-funnel-step:nth-child(3) .so-funnel-sub")?.textContent?.match(/组外.*/u)?.[0],
    };
  }

  assert.deepEqual(await render({}), {
    panel: ["8", "2 / 8", "25%"], card: ["8", "2", "25%"], split: "组外 3 个任务",
  });
  assert.deepEqual(await render({ observed_group_pulled_jobs: 0, business_skill_pulled_jobs: 0, observed_group_pull_rate: 0 }), {
    panel: ["8", "0 / 8", "0%"], card: ["8", "0", "0%"], split: undefined,
  });
  const empty = { observed_group_jobs: 0, observed_group_pulled_jobs: 0, business_skill_pulled_jobs: 0 };
  assert.deepEqual(await render({ ...empty, observed_group_pull_rate: null }), {
    panel: ["0", "0 / 0", "—"], card: ["0", "0", "—"], split: undefined,
  });

  const unknown = { panel: ["未知", "未知", "—"], card: ["未知", "未知", "—"], split: undefined };
  for (const key of ["observed_group_jobs", "observed_group_pulled_jobs", "business_skill_pulled_jobs"]) {
    for (const value of [undefined, null, "2", -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepEqual(await render({ [key]: value }), unknown, `${key}=${value}`);
    }
  }
  assert.deepEqual(await render({ observed_group_jobs: 1 }), unknown);
  assert.deepEqual(await render({ business_skill_pulled_jobs: 1 }), unknown);
  assert.deepEqual(await render({ ...empty, observed_group_pull_rate: 0 }), unknown);
  for (const rate of [undefined, null, NaN, Infinity, -0.01, 1.01, 0.5]) {
    assert.deepEqual(await render({ observed_group_pull_rate: rate }), unknown, `拉取率=${rate}`);
  }
});

test("SkillObservabilityPanel 切换项目同帧清空旧数据并忽略迟到与失配 project_id 响应", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  const projectA = "00000000-0000-4000-8000-00000000000a";
  const projectB = "00000000-0000-4000-8000-00000000000b";

  let resolveLateA!: (value: SkillObservabilitySummary) => void;
  let resolveB!: (value: SkillObservabilitySummary) => void;
  let projectACalls = 0;

  const loadFn = async (projectId: string) => {
    if (projectId === projectA) {
      projectACalls += 1;
      if (projectACalls === 1) {
        return { ...BASE_SUMMARY, project_id: projectA };
      }
      return new Promise<SkillObservabilitySummary>((resolve) => {
        resolveLateA = resolve;
      });
    }
    return new Promise<SkillObservabilitySummary>((resolve) => {
      resolveB = resolve;
    });
  };

  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectA, refreshKey: 0, loadFn }));
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /1867/u);

  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectA, refreshKey: 1, loadFn }));
  });
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);

  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectB, refreshKey: 1, loadFn }));
  });
  const switchingText = dom.window.document.body.textContent ?? "";
  assert.doesNotMatch(switchingText, /1867/u);
  assert.match(switchingText, /正在加载技能观测统计/u);

  await act(async () => {
    resolveLateA({ ...BASE_SUMMARY, project_id: projectA });
  });
  await flush();
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);

  await act(async () => {
    resolveB({
      ...BASE_SUMMARY,
      project_id: projectB,
      job_counts: {
        ...BASE_SUMMARY.job_counts,
        observed_group_jobs: 42,
        observed_group_pulled_jobs: 3,
        business_skill_pulled_jobs: 3,
        observed_group_pull_rate: 3 / 42,
      },
    });
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /3 \/ 42/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);

  // 收到错误 project_id 响应时拒绝渲染并降级未知
  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectA, refreshKey: 2, loadFn }));
  });
  await act(async () => {
    resolveLateA({ ...BASE_SUMMARY, project_id: projectB });
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /统计暂不可用（未知）/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);
});

test("JobSkillObservabilitySection 区分不可用、无记录与已使用/搜中未用/API 审计明细", async (context) => {
  const { dom, root } = await withDom(context);
  const { JobSkillObservabilitySection } = await import("./SkillObservabilityPanel");

  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: undefined }));
  });
  assert.equal(dom.window.document.body.textContent ?? "", "");

  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: null }));
  });
  assert.match(dom.window.document.body.textContent ?? "", /统计暂不可用（未知）/u);

  const jobDetail: JobSkillObservabilitySummary = {
    authorized: true,
    catalog_scope: {
      project_skill_count: 1,
      project_memory_count: 0,
      external_source_count: 1,
      external_module_count: 5,
      snapshot_at: "2026-12-26T09:00:00.000Z",
      live_readable: true,
    },
    query_status: "matched",
    pull_status: "server_returned",
    client_read_evidence: "unknown",
    feedback_status: "recorded",
    archive_present: true,
    business_skill_dedup_records: 1,
    business_skill_request_count: 1,
    business_skill_request_count_status: "exact",
    project_memory_records: 0,
    builtin_instruction_reads: "unknown",
    evidence_label: "服务端有记录",
    adoption_label: "已确认采用",
    skill_records: [
      {
        selector: "project:auth-bypass",
        source_kind: "project",
        search_hits: 1,
        pulled: true,
        pull_requests: 1,
        pull_denied: 0,
        pull_failed: 0,
        adopted: true,
        feedback_outcome: "已采用",
        status: "adopted",
        last_at: "2026-12-26T09:00:00.000Z",
      },
      {
        selector: "official:idor-check",
        source_kind: "external",
        search_hits: 2,
        pulled: false,
        pull_requests: 0,
        pull_denied: 0,
        pull_failed: 0,
        adopted: null,
        feedback_outcome: null,
        status: "searched_only",
        last_at: "2026-12-26T09:01:00.000Z",
      },
    ],
    platform_api_summary: [
      {
        operation: "emit_finding",
        total_calls: 2,
        ok_calls: 1,
        denied_calls: 1,
        error_calls: 0,
        avg_duration_ms: 28,
        last_called_at: "2026-12-26T09:02:00.000Z",
      },
    ],
    platform_api_calls: [
      {
        operation: "emit_finding",
        status: "denied",
        status_code: 403,
        error_code: "OPERATION_NOT_ALLOWED",
        duration_ms: 12,
        at: "2026-12-26T09:02:00.000Z",
      },
    ],
  };

  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: jobDetail }));
  });
  const jobText = dom.window.document.body.textContent ?? "";
  assert.match(jobText, /使用 1 个 Skill/u);
  assert.match(jobText, /搜中未用 1 个/u);
  assert.match(jobText, /已记录 API 2 次/u);
  assert.match(jobText, /OPERATION_NOT_ALLOWED/u);

  const emptyJob: JobSkillObservabilitySummary = {
    authorized: true,
    catalog_scope: jobDetail.catalog_scope,
    query_status: "unknown",
    pull_status: "unknown",
    client_read_evidence: "unknown",
    feedback_status: "unknown",
    archive_present: true,
    business_skill_dedup_records: 0,
    business_skill_request_count: null,
    business_skill_request_count_status: "unknown",
    project_memory_records: 0,
    builtin_instruction_reads: "unknown",
    evidence_label: "无记录",
    adoption_label: "未知",
    skill_records: [],
    platform_api_summary: [],
    platform_api_calls: [],
  };
  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: emptyJob }));
  });
  const emptyText = dom.window.document.body.textContent ?? "";
  assert.match(emptyText, /暂无 API 记录/u);
  assert.match(emptyText, /暂无 Skill 或平台 API 审计记录。/u);
  assert.doesNotMatch(emptyText, /未调用 Skill 或平台 API/u);
});

test("#1944 SkillObservabilityPanel 支持首屏 4 步骨架、25 项分批展开与空目录区分", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  let resolveInitial!: (v: SkillObservabilitySummary) => void;
  const manySkills = Array.from({ length: 32 }, (_, idx) => ({
    selector: `official:skill-${idx + 1}`,
    display_name: `技能项 ${idx + 1}`,
    source_name: "Official",
    source_kind: "external" as const,
    search_hit_count: 1,
    browse_hit_count: 1,
    pull_count: idx < 5 ? 1 : 0,
    dedup_pull_count: idx < 5 ? 1 : 0,
    pull_count_source: "exact" as const,
    pulled_jobs: idx < 5 ? 1 : 0,
    searched_not_pulled_count: 0,
    pull_denied_count: 0,
    pull_failed_count: 0,
    adopted_count: 0,
    feedback_recorded_count: 0,
    feedback_unhelpful_count: 0,
    feedback_unrated_count: idx < 5 ? 1 : 0,
    last_used_at: null,
    optimization_signal: idx < 5 ? "healthy" as const : "unused_in_catalog" as const,
  }));

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        loadFn: () => new Promise<SkillObservabilitySummary>((resolve) => { resolveInitial = resolve; }),
      }),
    );
  });

  // 首屏加载中保留 4 步漏斗骨架与提示，不得展示假零
  const loadingText = dom.window.document.body.textContent ?? "";
  assert.match(loadingText, /正在加载技能观测统计…/u);
  assert.equal(dom.window.document.querySelectorAll(".so-funnel-step").length, 4);
  assert.match(loadingText, /—/u);

  await act(async () => {
    resolveInitial({ ...BASE_SUMMARY, skill_items: manySkills, data_notes: ["口径说明示例"] });
  });
  await flush();

  // 默认只显示 25 条，支持加载更多/展开全部
  assert.equal(dom.window.document.querySelectorAll("tr.so-skill-row").length, 25);
  const showMoreBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    (b.textContent ?? "").includes("显示更多（已显示 25 / 32 项）"),
  );
  assert.ok(showMoreBtn);
  await act(async () => { showMoreBtn.click(); });
  assert.equal(dom.window.document.querySelectorAll("tr.so-skill-row").length, 32);

  // 折叠明细默认收起，展开后可见统计口径
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /口径说明示例/u);
  const toggleBtn = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleBtn);
  await act(async () => { toggleBtn.click(); });
  assert.match(dom.window.document.body.textContent ?? "", /口径说明示例/u);

  // 空目录文案区分于空筛选，刷新时 403 清空旧内容
  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        refreshKey: 1,
        loadFn: async () => ({ ...BASE_SUMMARY, skill_items: [] }),
      }),
    );
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /当前范围暂无 Skill 记录/u);

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        refreshKey: 2,
        loadFn: async () => {
          throw new SkillObservabilityHttpError(403, "DENIED", "forbidden");
        },
      }),
    );
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /无权查看项目技能统计/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /当前范围暂无 Skill 记录/u);
});

test("#1944 SkillObservabilityPanel 首屏请求 core，折叠零明细请求，展开按需加载并隔离 503 重试与 401/403 整页清空", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  const coreQueries: Array<{ section?: string }> = [];
  let detailsCalls = 0;
  let detailsMode: "empty" | "503" | "ok" | "401" = "503";

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        loadFn: async (_pid, q) => {
          coreQueries.push(q);
          return {
            ...BASE_SUMMARY,
            loaded_sections: { core: true, skill_items: true, platform_api: false },
            platform_api_summary: [],
          };
        },
        loadDetailsFn: async () => {
          detailsCalls += 1;
          if (detailsMode === "503") {
            throw new SkillObservabilityHttpError(503, "UNAVAILABLE", "down");
          }
          if (detailsMode === "401") {
            throw new SkillObservabilityHttpError(401, "UNAUTHORIZED", "unauth");
          }
          return {
            scope: "project" as const,
            project_id: BASE_SUMMARY.project_id,
            sampling_snapshot_at: "2026-12-28T08:00:00.000Z",
            filters: BASE_SUMMARY.filters,
            loaded_sections: { core: false, skill_items: false, platform_api: true },
            platform_api_summary: detailsMode === "empty"
              ? []
              : [
                {
                  operation: "emit_progress",
                  total_calls: 7,
                  ok_calls: 6,
                  denied_calls: 0,
                  error_calls: 1,
                  avg_duration_ms: 42,
                  last_called_at: "2026-12-28T08:00:00.000Z",
                },
              ],
            data_notes: detailsMode === "ok" ? ["明细额外口径说明"] : [],
          };
        },
      }),
    );
  });
  await flush();

  // 1) 首屏只发 section=core，折叠状态下零明细请求
  assert.equal(coreQueries[0]?.section, "core");
  assert.equal(detailsCalls, 0);

  // 2) 首次展开触发 section=details，503 仅在展开区降级，保留核心漏斗
  const toggleBtn = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleBtn);
  await act(async () => { toggleBtn.click(); });
  await flush();
  assert.equal(detailsCalls, 1);
  assert.match(dom.window.document.body.textContent ?? "", /平台接口明细暂不可用（未知）/u);
  assert.match(dom.window.document.body.textContent ?? "", /1 \/ 1867/u, "明细失败不得抹掉核心统计");

  // 3) 重试明细成功（空记录显式文案）
  detailsMode = "empty";
  const retryBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "重试明细",
  );
  assert.ok(retryBtn);
  await act(async () => { retryBtn.click(); });
  await flush();
  assert.equal(detailsCalls, 2);
  assert.match(dom.window.document.body.textContent ?? "", /当前范围暂无平台接口调用记录/u);

  // 4) 刷新重置明细状态，再展开拉取非空明细并合并额外口径说明
  detailsMode = "ok";
  await act(async () => {
    const refreshBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      (b.textContent ?? "").includes("刷新统计"),
    );
    refreshBtn?.click();
  });
  await flush();
  const toggleAfterRefresh = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleAfterRefresh && toggleAfterRefresh.getAttribute("aria-expanded") === "false");
  await act(async () => { toggleAfterRefresh.click(); });
  await flush();
  assert.equal(detailsCalls, 3);
  assert.match(dom.window.document.body.textContent ?? "", /汇报进度/u);
  assert.match(dom.window.document.body.textContent ?? "", /42ms/u);
  assert.match(dom.window.document.body.textContent ?? "", /明细额外口径说明/u);

  // 5) 切换时间范围并展开触发 401 -> 立即清空整页统计
  detailsMode = "401";
  const weekBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>(".so-seg-btn")].find(
    (b) => b.textContent === "近 7 天",
  );
  assert.ok(weekBtn);
  await act(async () => { weekBtn.click(); });
  await flush();
  const toggleAgain = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleAgain);
  await act(async () => { toggleAgain.click(); });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /无权查看项目技能统计/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);
});

test("#2084 核心统计加载期间预展开平台接口明细后，core 就绪自动拉取明细并覆盖加载/失败/重试/空态且不重复请求", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  const coreDef = deferred<SkillObservabilitySummary>();
  let detailsCalls = 0;
  let detailsDef = deferred<{
    scope: "project";
    project_id: string;
    sampling_snapshot_at: string;
    filters: SkillObservabilitySummary["filters"];
    loaded_sections: { core: false; skill_items: false; platform_api: true };
    platform_api_summary: NonNullable<SkillObservabilitySummary["platform_api_summary"]>;
    data_notes: string[];
  }>();

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        loadFn: async () => coreDef.promise,
        loadDetailsFn: async () => {
          detailsCalls += 1;
          return detailsDef.promise;
        },
      }),
    );
  });

  // 1) core 仍在加载中（data === null）时用户预先展开明细
  const preToggleBtn = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(preToggleBtn);
  await act(async () => { preToggleBtn.click(); });
  assert.equal(preToggleBtn.getAttribute("aria-expanded"), "true");
  assert.match(dom.window.document.body.textContent ?? "", /核心统计就绪后自动展示明细/u);
  assert.equal(detailsCalls, 0);

  // 2) core 返回（platform_api: false）-> 必须自动触发 loadDetails()
  await act(async () => {
    coreDef.resolve({
      ...BASE_SUMMARY,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
  });
  await flush();
  assert.equal(detailsCalls, 1, "core 就绪后应自动发起一次 details 请求");
  assert.match(dom.window.document.body.textContent ?? "", /正在加载平台接口明细…/u);

  // 3) 明细返回非空 -> 展示表格；收起再展开不得重复请求
  await act(async () => {
    detailsDef.resolve({
      scope: "project",
      project_id: BASE_SUMMARY.project_id,
      sampling_snapshot_at: "2026-12-28T08:00:00.000Z",
      filters: BASE_SUMMARY.filters,
      loaded_sections: { core: false, skill_items: false, platform_api: true },
      platform_api_summary: [
        {
          operation: "emit_progress",
          total_calls: 7,
          ok_calls: 6,
          denied_calls: 0,
          error_calls: 1,
          avg_duration_ms: 42,
          last_called_at: "2026-12-28T08:00:00.000Z",
        },
      ],
      data_notes: [],
    });
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /汇报进度/u);
  assert.match(dom.window.document.body.textContent ?? "", /42ms/u);

  const toggleAfterLoaded = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleAfterLoaded);
  await act(async () => { toggleAfterLoaded.click(); });
  await act(async () => { toggleAfterLoaded.click(); });
  await flush();
  assert.equal(detailsCalls, 1, "收起再展开已有明细不得重复请求");

  // 4) 第二次挂载：预展开后 details 503 -> 展示失败与重试（不陷入自动重试循环），重试返回空态
  const coreDef2 = deferred<SkillObservabilitySummary>();
  let detailsCalls2 = 0;
  let shouldFail2 = true;
  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        key: "retry-case",
        projectId: BASE_SUMMARY.project_id,
        loadFn: async () => coreDef2.promise,
        loadDetailsFn: async () => {
          detailsCalls2 += 1;
          if (shouldFail2) {
            throw new SkillObservabilityHttpError(503, "UNAVAILABLE", "down");
          }
          return {
            scope: "project" as const,
            project_id: BASE_SUMMARY.project_id,
            sampling_snapshot_at: "2026-12-28T08:00:00.000Z",
            filters: BASE_SUMMARY.filters,
            loaded_sections: { core: false, skill_items: false, platform_api: true },
            platform_api_summary: [],
            data_notes: [],
          };
        },
      }),
    );
  });

  const preToggleBtn2 = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(preToggleBtn2);
  await act(async () => { preToggleBtn2.click(); });
  await act(async () => {
    coreDef2.resolve({
      ...BASE_SUMMARY,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
  });
  await flush();
  assert.equal(detailsCalls2, 1, "失败后不得无限自动重试");
  assert.match(dom.window.document.body.textContent ?? "", /平台接口明细暂不可用（未知）/u);

  shouldFail2 = false;
  const retryBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "重试明细",
  );
  assert.ok(retryBtn);
  await act(async () => { retryBtn.click(); });
  await flush();
  assert.equal(detailsCalls2, 2);
  assert.match(dom.window.document.body.textContent ?? "", /当前范围暂无平台接口调用记录/u);
});

test("#2084 同批渲染切换项目或刷新统计时，旧 core 响应不得触发折叠后的明细请求且 StrictMode 下仅请求一次", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { StrictMode } = await import("react");
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  };

  const projectA = BASE_SUMMARY.project_id;
  const projectB = "00000000-0000-4000-8000-000000000002";

  // 1) 项目 A core 放行后同一 act 内切换至项目 B -> 折叠且明细调用 0 次
  const coreA1 = deferred<SkillObservabilitySummary>();
  const coreB1 = deferred<SkillObservabilitySummary>();
  let detailsCallsSwitch = 0;
  const makeLoadDetails = (counter: () => void) => async (pid: string | null) => {
    counter();
    return {
      scope: "project" as const,
      project_id: pid ?? projectA,
      sampling_snapshot_at: "2026-12-28T08:00:00.000Z",
      filters: BASE_SUMMARY.filters,
      loaded_sections: { core: false, skill_items: false, platform_api: true },
      platform_api_summary: [],
      data_notes: [],
    };
  };
  const renderSwitch = (projectId: string) =>
    createElement(
      StrictMode,
      null,
      createElement(SkillObservabilityPanel, {
        projectId,
        loadFn: async (pid) => (pid === projectA ? coreA1.promise : coreB1.promise),
        loadDetailsFn: makeLoadDetails(() => { detailsCallsSwitch += 1; }),
      }),
    );

  await act(async () => { root.render(renderSwitch(projectA)); });
  const toggleSwitch = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleSwitch);
  await act(async () => { toggleSwitch.click(); });
  assert.equal(toggleSwitch.getAttribute("aria-expanded"), "true");

  await act(async () => {
    coreA1.resolve({
      ...BASE_SUMMARY,
      project_id: projectA,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
    await Promise.resolve();
    root.render(renderSwitch(projectB));
  });
  await act(async () => {
    coreB1.resolve({
      ...BASE_SUMMARY,
      project_id: projectB,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
  });
  await flush();
  assert.equal(
    dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle")?.getAttribute("aria-expanded"),
    "false",
  );
  assert.equal(detailsCallsSwitch, 0, "同批切换项目至 B 后，折叠状态不得发出明细请求");

  // 2) 项目 A core 放行后同一 act 内递增 refreshKey -> 折叠且明细调用 0 次
  const requests: { signal: AbortSignal; resolve: (value: SkillObservabilitySummary) => void }[] = [];
  const loadCore = (_id: string, _params: unknown, signal?: AbortSignal) => {
    assert.ok(signal);
    const request = deferred<SkillObservabilitySummary>();
    requests.push({ signal, resolve: request.resolve });
    return request.promise;
  };
  const currentRequest = () => {
    const active = requests.filter(({ signal }) => !signal.aborted);
    assert.equal(active.length, 1);
    return active[0]!;
  };
  let detailsCallsRefresh = 0;
  const refreshDetails = makeLoadDetails(() => { detailsCallsRefresh += 1; });
  const renderRefresh = (refreshKey: number) =>
    createElement(StrictMode, null, createElement(SkillObservabilityPanel, {
      key: "refresh-race", projectId: projectA, refreshKey,
      loadFn: loadCore, loadDetailsFn: refreshDetails,
    }));
  await act(async () => { root.render(renderRefresh(0)); });
  const coreRefresh1 = currentRequest();
  assert.ok(requests.some(({ signal }) => signal.aborted));
  const toggleRefresh = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleRefresh);
  await act(async () => { toggleRefresh.click(); });
  assert.equal(toggleRefresh.getAttribute("aria-expanded"), "true");

  await act(async () => {
    coreRefresh1.resolve({
      ...BASE_SUMMARY,
      project_id: projectA,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
    await Promise.resolve();
    root.render(renderRefresh(1));
  });
  await act(async () => {
    assert.equal(coreRefresh1.signal.aborted, true);
    const coreRefresh2 = currentRequest();
    coreRefresh2.resolve({
      ...BASE_SUMMARY,
      project_id: projectA,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
  });
  await flush();
  assert.equal(
    dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle")?.getAttribute("aria-expanded"),
    "false",
  );
  assert.equal(detailsCallsRefresh, 0, "同批递增 refreshKey 后，折叠状态不得发出明细请求");

  // 3) StrictMode 下正常预展开仅发起一次明细请求
  const coreStrict = deferred<SkillObservabilitySummary>();
  let detailsCallsStrict = 0;
  await act(async () => {
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(SkillObservabilityPanel, {
          key: "strict-once",
          projectId: projectA,
          loadFn: async () => coreStrict.promise,
          loadDetailsFn: makeLoadDetails(() => { detailsCallsStrict += 1; }),
        }),
      ),
    );
  });
  const toggleStrict = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggleStrict);
  await act(async () => { toggleStrict.click(); });
  await act(async () => {
    coreStrict.resolve({
      ...BASE_SUMMARY,
      project_id: projectA,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
  });
  await flush();
  assert.equal(detailsCallsStrict, 1, "StrictMode 下预展开仅应发起一次明细请求");

  // 核心就绪后普通展开，失败时收起再展开可恢复，无需点击重试。
  let attempts = 0;
  const succeed = makeLoadDetails(() => {});
  await act(async () => {
    root.render(createElement(StrictMode, null, createElement(SkillObservabilityPanel, {
      key: "strict-reopen",
      projectId: projectA,
      loadFn: loadCore,
      loadDetailsFn: async (id) => {
        attempts += 1;
        if (attempts === 1) throw new SkillObservabilityHttpError(503, "UNAVAILABLE", "down");
        return succeed(id);
      },
    })));
  });
  await act(async () => {
    currentRequest().resolve({
      ...BASE_SUMMARY,
      loaded_sections: { core: true, skill_items: true, platform_api: false },
      platform_api_summary: [],
    });
  });
  const toggle = dom.window.document.querySelector<HTMLButtonElement>("button.so-details-toggle");
  assert.ok(toggle);
  assert.equal(attempts, 0);
  await act(async () => { toggle.click(); });
  assert.equal(attempts, 1);
  assert.match(dom.window.document.body.textContent ?? "", /平台接口明细暂不可用/u);
  await act(async () => { toggle.click(); });
  assert.equal(attempts, 1);
  await act(async () => { toggle.click(); });
  assert.equal(attempts, 2);
  assert.match(dom.window.document.body.textContent ?? "", /当前范围暂无平台接口调用记录/u);
});

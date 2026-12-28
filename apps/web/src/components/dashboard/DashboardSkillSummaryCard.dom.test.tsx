import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import {
  SkillObservabilityHttpError,
  type GlobalSkillObservabilitySummary,
} from "../../ProjectKnowledgeApi";

const GLOBAL_SUMMARY: GlobalSkillObservabilitySummary = {
  scope: "global",
  sampling_snapshot_at: "2026-12-26T09:00:00.000Z",
  filters: { since: null, until: null, version: null, job_type: null },
  catalog_scope: {
    project_skill_count: 1,
    project_memory_count: 5,
    external_source_count: 2,
    external_module_count: 10,
    snapshot_at: "2026-12-26T09:00:00.000Z",
    live_readable: true,
    global_catalog_empty: false,
  },
  project_scope_summary: {
    total_projects: 5,
    active_projects: 4,
    pulled_projects: 2,
    pull_rate_buckets: { high: 1, medium: 0, low: 1, zero: 2 },
  },
  project_summaries: [
    {
      project_id: "proj-drag",
      project_name: "核心支付网关",
      authorized_jobs: 40,
      observed_group_jobs: 30,
      observed_group_pulled_jobs: 0,
      observed_group_pull_rate: 0,
      unpulled_authorized_jobs: 30,
      business_skill_dedup_records: 0,
      adopted_jobs: 0,
      unhelpful_count: 0,
      pull_error_count: 0,
      pulled_skill_count: 0,
      catalog_skill_count: 10,
    },
  ],
  platform_api_summary: [],
  data_notes: [],
  job_counts: {
    total_jobs: 50,
    authorized_jobs: 40,
    observed_group_jobs: 30,
    observed_group_pulled_jobs: 6,
    business_skill_pulled_jobs: 6,
    observed_group_pull_rate: 0.2,
    archive_covered_jobs: 48,
    archive_missing_jobs: 2,
    archive_coverage_rate: 0.96,
  },
  usage_counts: {
    business_skill_dedup_records: 6,
    business_skill_request_count: 6,
    business_skill_request_count_status: "exact",
    project_memory_records: 5,
    builtin_instruction_reads: "unknown",
    business_skill_feedback_recorded: 2,
    business_skill_feedback_unknown: 4,
    business_skill_adopted_confirmed: 2,
  },
  stage_breakdown: {
    server_recorded_jobs: 6,
    authorized_without_usage_jobs: 34,
    evidence_insufficient_jobs: 34,
    query_no_match_jobs: 0,
    pull_denied_jobs: 0,
    pull_failed_jobs: 0,
    client_read_confirmed_jobs: "unknown",
    client_read_unknown_jobs: 6,
  },
  funnel: {
    authorized_jobs: 40,
    discovered_jobs: 10,
    searched_jobs: 4,
    browsed_jobs: 8,
    pulled_jobs: 6,
    feedback_jobs: 2,
    adopted_jobs: 2,
    unhelpful_jobs: 0,
  },
  skill_items: [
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
      last_used_at: "2026-12-26T09:00:00.000Z",
      optimization_signal: "high_drop_off",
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

test("DashboardSkillSummaryCard 渲染 4 项 KPI、4 档分布与下钻链接", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { DashboardSkillSummaryCard } = await import("./DashboardSkillSummaryCard");

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, { loadGlobalFn: async () => GLOBAL_SUMMARY }),
      ),
    );
  });
  await flush();

  const text = dom.window.document.body.textContent ?? "";
  assert.match(text, /全局 Skill 态势/u);
  assert.match(text, /可调用任务/u);
  assert.match(text, /30/u);
  assert.match(text, /20%/u);
  assert.match(text, /2 \/ 4/u);
  assert.match(text, /核心支付网关（30 任务）/u);

  const hrefs = [...dom.window.document.querySelectorAll<HTMLAnchorElement>("a")].map((a) => a.getAttribute("href"));
  assert.ok(hrefs.includes("/agents?tab=observability"));
  assert.ok(hrefs.includes("/agents?tab=observability&project_id=proj-drag"));
  assert.ok(hrefs.includes("/agents?tab=observability&signal=attention"));
});

test("DashboardSkillSummaryCard 在 403 时静默隐藏，503 时显示暂不可用", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { DashboardSkillSummaryCard } = await import("./DashboardSkillSummaryCard");

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          loadGlobalFn: async () => {
            throw new SkillObservabilityHttpError(403, "FORBIDDEN", "denied");
          },
        }),
      ),
    );
  });
  await flush();
  assert.equal(dom.window.document.body.textContent ?? "", "");

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          key: "unavail",
          loadGlobalFn: async () => {
            throw new SkillObservabilityHttpError(503, "UNAVAILABLE", "down");
          },
        }),
      ),
    );
  });
  await flush();
  const text = dom.window.document.body.textContent ?? "";
  assert.match(text, /全局 Skill 态势/u);
  assert.match(text, /暂不可用/u);
});

test("#1944 DashboardSkillSummaryCard 使用 section=summary、展示 KPI 骨架、读 skill_counts、支持重试与 401 隐藏", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { DashboardSkillSummaryCard } = await import("./DashboardSkillSummaryCard");

  const queries: Array<{ section?: string }> = [];
  let resolveFirst!: (v: GlobalSkillObservabilitySummary) => void;
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          loadGlobalFn: (q) => {
            queries.push(q);
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          },
        }),
      ),
    );
  });

  // 首屏发起 section=summary 且展示 4 项 KPI 骨架（绝无假零）
  assert.equal(queries[0]?.section, "summary");
  assert.equal(dom.window.document.querySelectorAll(".ds-skill-kpi").length, 4);
  assert.match(dom.window.document.body.textContent ?? "", /加载中/u);

  // 返回精简 summary（skill_items 为空但含 skill_counts）
  await act(async () => {
    resolveFirst({
      ...GLOBAL_SUMMARY,
      loaded_sections: { core: true, skill_items: false, platform_api: false },
      skill_items: [],
      skill_counts: {
        total_count: 10,
        attention_count: 3,
        unused_count: 4,
        pull_errors_count: 1,
        unhelpful_feedback_count: 1,
        high_drop_off_count: 1,
      },
    });
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /需关注 Skill3 项/u);

  // 缺 skill_counts 且 skill_items 未加载时必须显示未知，严禁回退 0
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          key: "unknown-counts",
          loadGlobalFn: async () => ({
            ...GLOBAL_SUMMARY,
            loaded_sections: { core: true, skill_items: false, platform_api: false },
            skill_items: [],
            skill_counts: undefined,
          }),
        }),
      ),
    );
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /需关注 Skill未知/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /需关注 Skill0/u);

  // 零记录显式文案
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          key: "empty-scope",
          loadGlobalFn: async () => ({
            ...GLOBAL_SUMMARY,
            project_scope_summary: {
              total_projects: 1,
              active_projects: 0,
              pulled_projects: 0,
              pull_rate_buckets: { high: 0, medium: 0, low: 0, zero: 0 },
            },
            job_counts: {
              ...GLOBAL_SUMMARY.job_counts,
              observed_group_jobs: 0,
              observed_group_pulled_jobs: 0,
              observed_group_pull_rate: null,
            },
            project_summaries: [],
            skill_items: [],
            skill_counts: {
              total_count: 0,
              attention_count: 0,
              unused_count: 0,
              pull_errors_count: 0,
              unhelpful_feedback_count: 0,
              high_drop_off_count: 0,
            },
          }),
        }),
      ),
    );
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /近 30 天暂无可调用任务记录/u);

  // 503 后点击重试可恢复
  let attempt = 0;
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          key: "retry-card",
          loadGlobalFn: async () => {
            attempt += 1;
            if (attempt === 1) throw new SkillObservabilityHttpError(503, "DOWN", "down");
            return {
              ...GLOBAL_SUMMARY,
              loaded_sections: { core: true, skill_items: false, platform_api: false },
              skill_items: [],
              skill_counts: {
                total_count: 5,
                attention_count: 2,
                unused_count: 1,
                pull_errors_count: 1,
                unhelpful_feedback_count: 0,
                high_drop_off_count: 1,
              },
            };
          },
        }),
      ),
    );
  });
  await flush();
  const retryBtn = [...dom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.textContent === "重试",
  );
  assert.ok(retryBtn);
  await act(async () => {
    retryBtn.click();
  });
  await flush();
  assert.equal(attempt, 2);
  assert.match(dom.window.document.body.textContent ?? "", /需关注 Skill2 项/u);

  // 401 静默隐藏
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(DashboardSkillSummaryCard, {
          key: "unauth-401",
          loadGlobalFn: async () => {
            throw new SkillObservabilityHttpError(401, "UNAUTHORIZED", "unauthorized");
          },
        }),
      ),
    );
  });
  await flush();
  assert.equal(dom.window.document.body.textContent ?? "", "");
});

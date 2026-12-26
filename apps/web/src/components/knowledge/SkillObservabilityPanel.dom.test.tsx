import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  SkillObservabilityHttpError,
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
  data_notes: [
    "缺失会话归档不代表未读，缺失采用反馈不代表未采用。",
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

test("SkillObservabilityPanel separates scopes/denominators, clears stale data on 403 and avoids zero-filling on 503", async (context) => {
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
  assert.match(textReady, /全局目录：非空/u);
  assert.match(textReady, /2 源 \/ 12 条/u);
  assert.match(textReady, /当前实时：可读/u);
  assert.match(textReady, /1 \/ 1867（0\.054%）/u);
  assert.match(textReady, /2032 \/ 2067/u);
  assert.match(textReady, /缺失归档：35（非未读）/u);
  assert.match(textReady, /1 条 \/ 未知/u);
  assert.match(textReady, /269 \/ 未知/u);

  const toggleBtn = [...dom.window.document.querySelectorAll("button")].find((btn) =>
    (btn.textContent ?? "").includes("查看环节明细"),
  );
  assert.ok(toggleBtn);
  await act(async () => {
    toggleBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  const expandedText = dom.window.document.body.textContent ?? "";
  assert.match(expandedText, /证据不足：2055/u);
  assert.match(expandedText, /缺反馈记为未知，非未采用/u);
  assert.doesNotMatch(expandedText, /(?<!非|不代表)未采用/u);

  // 权限撤销（403）必须立即清空此前展示的统计数据。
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
  assert.match(forbiddenText, /无权查看项目技能观测统计/u);
  assert.doesNotMatch(forbiddenText, /1867/u);
  assert.doesNotMatch(forbiddenText, /2032/u);
  assert.ok(dom.window.document.querySelector("[role='alert']"));

  // 服务不可用（503）必须展示未知且绝不回填 0。
  mode = "unavailable";
  await act(async () => {
    refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush();

  const unavailableText = dom.window.document.body.textContent ?? "";
  assert.match(unavailableText, /统计不可用（未知）/u);
  assert.doesNotMatch(unavailableText, /0 \/ 0/u);
  assert.ok(dom.window.document.querySelector("[role='status']"));
});

test("JobSkillObservabilitySection distinguishes unavailable, evidence insufficient and missing archive/feedback", async (context) => {
  const { dom, root } = await withDom(context);
  const { JobSkillObservabilitySection } = await import("./SkillObservabilityPanel");

  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: undefined }));
  });
  assert.equal(dom.window.document.body.textContent ?? "", "");

  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: null }));
  });
  assert.match(dom.window.document.body.textContent ?? "", /统计不可用（未知）/u);

  const serverRecordedNoArchive: JobSkillObservabilitySummary = {
    authorized: true,
    catalog_scope: {
      project_skill_count: 0,
      project_memory_count: 0,
      external_source_count: 1,
      external_module_count: 5,
      snapshot_at: "2026-12-26T00:00:00.000Z",
      live_readable: "unknown",
    },
    query_status: "matched",
    pull_status: "server_returned",
    client_read_evidence: "unknown",
    feedback_status: "unknown",
    archive_present: false,
    business_skill_dedup_records: 1,
    business_skill_request_count: null,
    business_skill_request_count_status: "unknown",
    project_memory_records: 2,
    builtin_instruction_reads: "unknown",
    evidence_label: "服务端有记录",
    adoption_label: "未知",
  };
  await act(async () => {
    root.render(createElement(JobSkillObservabilitySection, { summary: serverRecordedNoArchive }));
  });
  const recordedText = dom.window.document.body.textContent ?? "";
  assert.match(recordedText, /结论：服务端有记录 · 是否采用：未知/u);
  assert.match(recordedText, /缺少会话归档（非未读）/u);
  assert.match(recordedText, /缺反馈不计作未采用/u);
  assert.match(recordedText, /当前实时：未知/u);
});

test("SkillObservabilityPanel uses observed_group_pulled_jobs as cohort numerator and discloses out-of-cohort jobs", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  const summaryWithOutOfCohort: SkillObservabilitySummary = {
    ...BASE_SUMMARY,
    job_counts: {
      ...BASE_SUMMARY.job_counts,
      observed_group_jobs: 1867,
      observed_group_pulled_jobs: 1,
      business_skill_pulled_jobs: 3,
      observed_group_pull_rate: 1 / 1867,
    },
    stage_breakdown: {
      ...BASE_SUMMARY.stage_breakdown,
      server_recorded_jobs: 3,
    },
  };

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        loadFn: async () => summaryWithOutOfCohort,
      }),
    );
  });
  await flush();

  const text = dom.window.document.body.textContent ?? "";
  assert.match(text, /1 \/ 1867（0\.054%）/u);
  assert.doesNotMatch(text, /3 \/ 1867/u);

  const toggleBtn = [...dom.window.document.querySelectorAll("button")].find((btn) =>
    (btn.textContent ?? "").includes("查看环节明细"),
  );
  assert.ok(toggleBtn);
  await act(async () => {
    toggleBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  assert.match(dom.window.document.body.textContent ?? "", /组内 1 \/ 组外 2/u);
});

test("SkillObservabilityPanel fails closed to unknown when observed_group_pulled_jobs is missing or invalid", async (context) => {
  const { dom, root, flush } = await withDom(context);
  const { SkillObservabilityPanel } = await import("./SkillObservabilityPanel");

  // 模拟旧版「仅组外 B」响应：缺少 observed_group_pulled_jobs 且仍带着误导性的 observed_group_pull_rate: 1。
  const legacyJobCounts = {
    ...BASE_SUMMARY.job_counts,
    observed_group_jobs: 1,
    business_skill_pulled_jobs: 1,
    observed_group_pull_rate: 1,
  } as Record<string, unknown>;
  delete legacyJobCounts.observed_group_pulled_jobs;

  const legacySummary = {
    ...BASE_SUMMARY,
    job_counts: legacyJobCounts as SkillObservabilitySummary["job_counts"],
    stage_breakdown: { ...BASE_SUMMARY.stage_breakdown, server_recorded_jobs: 1 },
  };

  await act(async () => {
    root.render(
      createElement(SkillObservabilityPanel, {
        projectId: BASE_SUMMARY.project_id,
        loadFn: async () => legacySummary,
      }),
    );
  });
  await flush();

  const toggleBtn = [...dom.window.document.querySelectorAll("button")].find((btn) =>
    (btn.textContent ?? "").includes("查看环节明细"),
  );
  assert.ok(toggleBtn);
  await act(async () => {
    toggleBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });

  const text = dom.window.document.body.textContent ?? "";
  assert.match(text, /观察组有拉取记录占比未知/u);
  assert.match(text, /服务端有记录 Job1/u);
  assert.doesNotMatch(text, /100\.000%|100%|undefined|NaN|组内\s|组外/u);
});

test("SkillObservabilityPanel hides stale project data on the same frame when switching projects and ignores late responses", async (context) => {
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
      // 模拟忽略 AbortSignal 的迟到响应。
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

  // 触发项目 A 的一个挂起请求，随后立即切换到项目 B。
  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectA, refreshKey: 1, loadFn }));
  });
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);

  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectB, refreshKey: 1, loadFn }));
  });
  // 切换当帧与等待期间绝不得闪现项目 A 数据。
  const switchingText = dom.window.document.body.textContent ?? "";
  assert.doesNotMatch(switchingText, /1867/u);
  assert.match(switchingText, /正在读取只读统计/u);

  // 项目 A 迟到返回：必须被丢弃，不得污染项目 B。
  await act(async () => {
    resolveLateA({ ...BASE_SUMMARY, project_id: projectA });
  });
  await flush();
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);
  assert.match(dom.window.document.body.textContent ?? "", /正在读取只读统计/u);

  // 项目 B 正常返回：展示项目 B 的统计。
  await act(async () => {
    resolveB({
      ...BASE_SUMMARY,
      project_id: projectB,
      job_counts: { ...BASE_SUMMARY.job_counts, observed_group_jobs: 42, observed_group_pulled_jobs: 3, business_skill_pulled_jobs: 3, observed_group_pull_rate: 3 / 42 },
    });
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /3 \/ 42/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);

  // 收到错误 project_id 的响应时，拒绝渲染跨项目数据并降级为未知。
  await act(async () => {
    root.render(createElement(SkillObservabilityPanel, { projectId: projectA, refreshKey: 2, loadFn }));
  });
  await act(async () => {
    resolveLateA({ ...BASE_SUMMARY, project_id: projectB });
  });
  await flush();
  assert.match(dom.window.document.body.textContent ?? "", /统计不可用（未知）/u);
  assert.doesNotMatch(dom.window.document.body.textContent ?? "", /1867/u);
});

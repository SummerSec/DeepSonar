import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { JobUsageLedgerView, UnconfirmedModelUsage, UsageReconciliation } from "./UsageLedgerBoard";
import type { DashboardUsage, JobUsageSummary } from "./api";
import {
  defaultCustomRange,
  formatCacheHitRate,
  readUsageLedgerCollapsed,
  shanghaiYmd,
  shiftShanghaiYmd,
  usageLedgerPageKey,
  usageLedgerPrefKey,
  usagePeriodLabel,
  writeUsageLedgerCollapsed,
} from "./usage-ledger.js";

test("#1825 本期占比只用本期请求作分母，历史存量、零用量和未绑定记录单列", () => {
  const entry = {
    project_id: "project", project_name: "示例项目", canvas_id: "task", title: "示例任务",
    jobs: 1, unknown: 1, not_reported: 0, last_observed_at: "2026-08-18T16:00:00.000Z",
  };
  const reconciliation = {
    prior: { unknown: 8, not_reported: 2 }, settled_zero: 1, unconfirmed_jobs: 308,
    unconfirmed_tasks: 136, affected_tasks: [entry, { ...entry, canvas_id: null, title: "未绑定任务" }],
  };
  const html = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(UsageReconciliation, {
    totals: { requests: 103_492, settled: 102_253, unknown: 211, not_reported: 1028 }, reconciliation, taskDetailsVisible: true,
  })));
  assert.match(html, /本期未确认 1239 笔（1.20%）/);
  assert.match(html, /已确认零用量 1 笔/);
  assert.match(html, /期前仍未确认 10 笔/);
  assert.match(html, /期前只计笔数，调整时间范围可查看对应任务/);
  assert.match(html, /308 个 Job/);
  assert.match(html, /136 个任务/);
  assert.match(html, /2026-08-19/);
  assert.match(html, /href="\/projects\/project\/tasks\/task"/);
  assert.match(html, /未绑定任务/);
  assert.doesNotMatch(html, /tasks\/null/);
  const summary = renderToStaticMarkup(createElement(UsageReconciliation, {
    totals: { requests: 1, settled: 0, unknown: 1, not_reported: 0 }, reconciliation, taskDetailsVisible: false,
  }));
  assert.match(summary, /仅可查看汇总/);
  assert.match(summary, /本期未确认 1 笔/);
  assert.doesNotMatch(summary, /<details|href=|示例任务|查看对应任务/);
});

test("Job ledger renders memory cost and unknown usage separately from main cost", () => {
  const main: JobUsageSummary = {
    id: "main-request", effect_id: "gateway:main:1", request_no: 1, provider: "offline", model: "same-model",
    input_tokens: 8, output_tokens: 2, total_tokens: 10, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0, adjustment_tokens: 0, settlement_status: "settled", observed_at: "2026-10-31T00:00:00Z",
  };
  const background: JobUsageSummary = {
    ...main, id: "memory-request", workload: "observational_memory", total_tokens: 900, settlement_status: "unknown",
  };
  const html = renderToStaticMarkup(createElement(JobUsageLedgerView, { usage: [main, background] }));
  const summaries = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map((match) => match[1]!.replace(/<[^>]*>/g, ""));
  assert.equal(summaries.length, 2);
  assert.match(summaries[0]!, /主任务：1 次/);
  assert.match(summaries[0]!, /合计 10/);
  assert.doesNotMatch(summaries[0]!, /900|待对账/);
  assert.match(summaries[1]!, /记忆后台：1 次/);
  assert.match(summaries[1]!, /合计 900/);
  assert.match(summaries[1]!, /用量待对账 1 条/);
  assert.match(html, /用量未知/);
  assert.match(html, /最近 2 条模型请求（最多 100 条）/);
});

test("Job ledger has no invented cost in the empty state", () => {
  assert.equal(renderToStaticMarkup(createElement(JobUsageLedgerView, { usage: [] })), "");
});

test("#1825 未确认的零值不显示为零消耗，已结算的零值保留", () => {
  const entry: JobUsageSummary = {
    id: "sample", effect_id: "sample.1", request_no: 1, provider: "sample", model: "sample",
    input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0, adjustment_tokens: 0, settlement_status: "settled", observed_at: "2026-08-19T01:00:00Z",
  };
  const markup = renderToStaticMarkup(createElement(JobUsageLedgerView, {
    usage: [entry, { ...entry, id: "missing", settlement_status: "not_reported" }],
  }));
  const details = markup.slice(markup.indexOf("<ol"));
  assert.equal(details.match(/0 tokens/g)?.length, 1);
  assert.match(details, /数量待确认/);
});

test("unconfirmed model table renders zero-token requests and separates memory attribution", () => {
  const model: DashboardUsage["models"][number] = {
    provider: "offline", model: "same-model", workload: "main", requests: 3,
    input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0, settled: 1, unknown: 0, not_reported: 2,
  };
  const html = renderToStaticMarkup(createElement(UnconfirmedModelUsage, {
    rows: [model, { ...model, workload: "observational_memory", requests: 1, settled: 0, unknown: 1, not_reported: 0 }],
  }));
  assert.match(html, /用量待确认的模型/);
  assert.match(html, /主任务 · 未上报 2 · 待对账 0 · 3 次请求/);
  assert.match(html, /记忆后台 · 未上报 0 · 待对账 1 · 1 次请求/);
  assert.equal(renderToStaticMarkup(createElement(UnconfirmedModelUsage, { rows: [] })), "");
});

test("Shanghai helpers keep custom defaults on a 7-day inclusive window", () => {
  const now = new Date("2026-08-19T10:00:00.000+08:00");
  assert.equal(shanghaiYmd(now), "2026-08-19");
  assert.equal(shiftShanghaiYmd("2026-08-19", -6), "2026-08-13");
  assert.deepEqual(defaultCustomRange(now), { from: "2026-08-13", to: "2026-08-19" });
});

test("period labels cover presets and custom range", () => {
  assert.equal(usagePeriodLabel("day"), "今日");
  assert.equal(usagePeriodLabel("week"), "近 7 日");
  assert.equal(usagePeriodLabel("month"), "近 30 日");
  assert.equal(usagePeriodLabel("custom"), "自定义");
});

test("usage board asks the dashboard usage API with period and optional custom range", () => {
  const source = readFileSync(new URL("./UsageLedgerBoard.tsx", import.meta.url), "utf8");
  assert.match(source, /api\.dashboardUsage\(/);
  assert.match(source, /period === "custom"/);
  assert.match(source, /from: customFrom/);
  assert.match(source, /to: customTo/);
  assert.match(source, /type="date"/);
  assert.match(source, /usage-ledger__date/);
});

test("usage ledger date fields do not reintroduce native picker style hooks", () => {
  const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.usage-ledger__date/);
  assert.match(styles, /\.usage-ledger__toggle/);
  assert.doesNotMatch(styles, /input\[type="date"\]/);
});

test("usage board source still wires cache columns and collapse toggle", () => {
  const source = readFileSync(new URL("./UsageLedgerBoard.tsx", import.meta.url), "utf8");
  assert.match(source, /缓存读/);
  assert.match(source, /缓存写/);
  assert.match(source, /cache_read_input_tokens/);
  assert.match(source, /缓存命中率/);
  assert.match(source, /usage-ledger__toggle/);
  assert.match(source, /readUsageLedgerCollapsed/);
});

test("cache hit rate uses billed cache reads over reads plus writes", () => {
  assert.equal(formatCacheHitRate(75, 25), "75.0%");
  assert.equal(formatCacheHitRate(0, 0), "—");
  assert.equal(formatCacheHitRate(-1, 10), "0.0%");
});

test("collapse prefs default collapsed and persist per user and page", () => {
  assert.equal(usageLedgerPageKey("global"), "global");
  assert.equal(usageLedgerPageKey("project", "p1"), "project:p1");
  assert.equal(usageLedgerPageKey("task", "p1", "c1"), "task:c1");
  assert.equal(usageLedgerPrefKey("user-1", "project:p1"), "deepsonar:usage-ledger:user-1:project:p1");

  const store = new Map<string, string>();
  const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    },
  });
  try {
    assert.equal(readUsageLedgerCollapsed("user-1", "global"), true);
    writeUsageLedgerCollapsed("user-1", "global", false);
    assert.equal(readUsageLedgerCollapsed("user-1", "global"), false);
    assert.equal(readUsageLedgerCollapsed("user-2", "global"), true);
    writeUsageLedgerCollapsed("user-1", "global", true);
    assert.equal(readUsageLedgerCollapsed("user-1", "global"), true);
  } finally {
    if (localStorageDescriptor) Object.defineProperty(globalThis, "localStorage", localStorageDescriptor);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

test("project usage lives on its own tab and not the task workbench", () => {
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  const shell = readFileSync(new URL("./layout/AppShell.tsx", import.meta.url), "utf8");
  const tasks = readFileSync(new URL("./pages/TasksPage.tsx", import.meta.url), "utf8");
  const page = readFileSync(new URL("./pages/ProjectUsagePage.tsx", import.meta.url), "utf8");
  const layout = readFileSync(new URL("./pages/ProjectLayout.tsx", import.meta.url), "utf8");
  assert.match(app, /path="usage"/);
  assert.match(app, /ProjectUsagePage/);
  assert.match(shell, /seg: "usage"/);
  assert.match(shell, /seg: "usage", label: "账本"/);
  assert.match(layout, /to: "usage"/);
  assert.match(page, /UsageLedgerBoard scope="project"/);
  assert.doesNotMatch(tasks, /UsageLedgerBoard/);
});

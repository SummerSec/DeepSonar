import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { FindingIdCopy } from "./FindingIdCopy";
import { api, type FindingSummary } from "./api";
import { presetDates, readDates, timeQuery, writeDates } from "./project-dates";
import { clearFindingQuery, findingQueryFilters, taskFindingQueryFilters, updateFindingQuery } from "./finding-query-state";
import { FINDING_VERIFY_OPTIONS } from "./finding-verification";
import {
  dispositionBadgeTone,
  PROJECT_DELIVERY_CAPTION,
  PROJECT_DELIVERY_TITLE,
  projectReportsRedirectPath,
  readProjectDeliveryPanel,
  writeProjectDeliveryPanel,
  researchDedupeLabel,
  researchPriorityLabel,
} from "./findings-risk-desk";

test("task finding filters preserve every verification state and reset pagination on changes", () => {
  assert.deepEqual(FINDING_VERIFY_OPTIONS.map(option => option.value), [
    "pending", "verifying", "confirmed", "false_positive", "needs_human", "refuted", "inconclusive",
  ]);
  assert.deepEqual(FINDING_VERIFY_OPTIONS.map(option => option.label), [
    "待验证", "验证中", "已确认", "已排除", "待人工", "已反驳", "无定论",
  ]);
  let params = new URLSearchParams("tab=findings&finding=selected&cursor=old&severity=high&profile=security.vulnerability&project=other&canvas=other");
  for (const statuses of [["pending"], ["refuted", "inconclusive"], ["false_positive"], []]) {
    params = updateFindingQuery(params, "verify", statuses);
    assert.equal(params.has("cursor"), false);
    assert.equal(params.get("tab"), "findings");
    assert.equal(params.get("finding"), "selected");
    assert.deepEqual(taskFindingQueryFilters(new URLSearchParams(params), "task-a"), {
      canvas_id: "task-a", severity: "high", profile: "security.vulnerability",
      verify_status: statuses.join(",") || undefined, disposition: undefined,
    });
    params.set("cursor", "next");
  }
});

test("task finding page wires translated states to scoped server queries and URL pagination", () => {
  const source = readFileSync(new URL("./pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  const tabSource = readFileSync(new URL("./task-workbench/TaskFindingsTab.tsx", import.meta.url), "utf8");
  assert.match(source, /const findingFilters = taskFindingQueryFilters\(searchParams, canvasId\)/);
  assert.match(source, /useFindingsQuery\(\s*"global", undefined, findingFilters, findingCursor/);
  assert.match(source, /const findingList = hasFindingQuery \? filteredFindings : findingHead/);
  assert.match(source, /tab === "findings"/);
  assert.match(source, /const visibleFindings = findingList\.rows/);
  assert.match(source, /updateFindingQuery\(searchParams, key, values\)/);
  assert.match(tabSource, /label="验证状态"[\s\S]*?options=\{FINDING_VERIFY_OPTIONS\}/);
  assert.match(tabSource, /FINDING_VERIFY_LABELS\[f\.verify_status\]/);
  assert.match(source, /\.\.\.findings, \.\.\.visibleFindings/);
  assert.doesNotMatch(source, /loadFindingIndex|findingIndexError/);
  assert.match(tabSource, /aria-label="任务发现分页"/);
  assert.match(source, /findingList\.error/);
  assert.doesNotMatch(source, /const visibleFindings = findings\.filter/);
});

test("project delivery desk merges risk and reports and stays distinct from cross-project findings", () => {
  const shell = readFileSync(new URL("./layout/AppShell.tsx", import.meta.url), "utf8");
  const layout = readFileSync(new URL("./pages/ProjectLayout.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  const delivery = readFileSync(new URL("./pages/ProjectDeliveryPage.tsx", import.meta.url), "utf8");
  const page = readFileSync(new URL("./pages/FindingsPage.tsx", import.meta.url), "utf8");
  assert.match(shell, new RegExp(`label:\\s*"${PROJECT_DELIVERY_TITLE}"`));
  assert.match(shell, new RegExp(`caption:\\s*"${PROJECT_DELIVERY_CAPTION}"`));
  assert.doesNotMatch(shell, /seg:\s*"reports"/);
  assert.doesNotMatch(shell, /项目报告/);
  assert.match(shell, /跨项目发现/);
  assert.match(layout, /to: "findings"/);
  assert.doesNotMatch(layout, /to: "reports"/);
  assert.match(layout, /label:\s*"报告"/);
  assert.match(app, /ProjectDeliveryPage/);
  assert.match(app, /panel=reports/);
  assert.match(delivery, /FindingsPage scope="project" hidePageChrome/);
  assert.match(delivery, /ProjectReportsPage embedded/);
  assert.match(page, /PROJECT_DELIVERY_TITLE/);
  assert.match(page, /useFindingsQuery/);
  assert.doesNotMatch(page, /title=\{scope === "global" \? "发现" : "项目发现"\}/);
});

test("delivery panel query helpers keep risk default and reports bookmarkable", () => {
  assert.equal(readProjectDeliveryPanel(new URLSearchParams()), "risk");
  assert.equal(readProjectDeliveryPanel(new URLSearchParams("panel=reports")), "reports");
  assert.equal(readProjectDeliveryPanel(new URLSearchParams("panel=summary")), "summary");
  assert.equal(writeProjectDeliveryPanel(new URLSearchParams("finding=f1"), "reports").get("panel"), "reports");
  assert.equal(writeProjectDeliveryPanel(new URLSearchParams("finding=f1"), "summary").get("panel"), "summary");
  assert.equal(writeProjectDeliveryPanel(new URLSearchParams("panel=reports&finding=f1"), "risk").get("panel"), null);
  assert.equal(projectReportsRedirectPath("proj-1"), "/projects/proj-1/findings?panel=reports");
});

test("project date presets include both local calendar days and clamp short months", () => {
  const today = new Date(2027, 0, 3, 10, 30);
  assert.deepEqual(presetDates("today", today), { start: "2027-01-03", end: "2027-01-03" });
  assert.deepEqual(presetDates("week", today), { start: "2026-12-28", end: "2027-01-03" });
  assert.equal(presetDates("month", new Date(2024, 2, 31)).start, "2024-02-29");
  assert.equal(presetDates("month", new Date(2026, 2, 31)).start, "2026-02-28");
  assert.equal(presetDates("month", today).start, "2026-12-03");
  assert.equal(readDates("2026-02-29..2026-03-01"), null);
  assert.equal(readDates("2026-02-15..2026-02-14"), null);
  assert.equal(readDates("2026-02-15"), null);
  assert.deepEqual(timeQuery(presetDates("week", today)), timeQuery(readDates("2026-12-28..2027-01-03")));
  assert.deepEqual(timeQuery(presetDates("today", today)), {
    time_from: new Date(2027, 0, 3).toISOString(),
    time_before: new Date(2027, 0, 4).toISOString(),
  });
});

test("local day with skipped midnight ends at the next midnight", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/Santiago";
    assert.deepEqual(timeQuery(readDates("2026-09-06..2026-09-06")), {
      time_from: "2026-09-06T04:00:00.000Z",
      time_before: "2026-09-07T03:00:00.000Z",
    });
  } finally {
    if (previous == null) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("date queries are scoped to a list and only a risk date change resets its cursor", () => {
  const initial = new URLSearchParams("severity=high&cursor=p2&q=name&panel=reports");
  const dates = presetDates("week", new Date(2026, 11, 31));
  const reports = writeDates(initial, "report_date", dates);
  assert.equal(reports.get("cursor"), "p2");
  const risks = writeDates(reports, "risk_date", dates);
  assert.equal(risks.get("cursor"), null);
  assert.equal(findingQueryFilters(risks, "project", "p").time_from, timeQuery(dates)?.time_from);
  assert.equal(findingQueryFilters(risks, "global").time_from, timeQuery(dates)?.time_from);
  const cleared = writeDates(risks, "risk_date", null);
  assert.equal(cleared.get("severity"), "high");
  assert.equal(cleared.get("q"), "name");
  assert.equal(cleared.get("risk_date"), null);
  assert.equal(clearFindingQuery(risks).get("report_date"), reports.get("report_date"));
  assert.equal(clearFindingQuery(risks).has("risk_date"), false);
});

test("finding URL filters are translated once for server list and summary", () => {
  const params = new URLSearchParams("panel=risk&severity=high,low&profile=security.vulnerability&verify=confirmed&disposition=open&canvas=task-b&q=中文%25&finding=old&cursor=page-11");
  assert.deepEqual(findingQueryFilters(params, "project", "project-a"), {
    project_id: "project-a", severity: "high,low", profile: "security.vulnerability", verify_status: "confirmed",
    disposition: "open", canvas_id: "task-b", q: "中文%",
  });
  const changed = updateFindingQuery(params, "canvas", ["task-c"]);
  assert.equal(changed.get("cursor"), null, "filter changes restart pagination");
  assert.equal(changed.get("finding"), "old", "selected detail survives filtering");
  assert.equal(changed.get("panel"), "risk");
  const detail = updateFindingQuery(params, "finding", "new");
  assert.equal(detail.get("cursor"), "page-11", "opening a detail preserves current page");
  const restored = new URLSearchParams(detail.toString());
  assert.deepEqual(findingQueryFilters(restored, "project", "project-a"), findingQueryFilters(params, "project", "project-a"));
  const cleared = clearFindingQuery(params);
  assert.equal(cleared.get("cursor"), null);
  assert.equal(cleared.get("finding"), "old");
  assert.equal(cleared.get("panel"), "risk");
  assert.equal(params.get("cursor"), "page-11", "helpers do not mutate router state");
});

test("global query sends project multiselect and does not apply a task scope", () => {
  const filters = findingQueryFilters(new URLSearchParams("project=p1,p2&canvas=c1"), "global");
  assert.equal(filters.project_id, "p1,p2");
  assert.equal(filters.canvas_id, undefined);
  assert.match(dispositionBadgeTone("human_reproducing"), /violet/);
});

test("page wiring uses server filters, bounded pages and fail-closed refresh", () => {
  const page = readFileSync(new URL("./pages/FindingsPage.tsx", import.meta.url), "utf8");
  const hook = readFileSync(new URL("./useFindingsQuery.ts", import.meta.url), "utf8");
  assert.doesNotMatch(page, /filterProjectFindings|api\.findings\(/);
  assert.match(page, /aria-label="发现分页"/);
  assert.match(page, /changePage\(nextCursor\)/);
  assert.match(page, /f\.updated_at \?\? f\.created_at/);
  assert.match(page, /facets\?\.canvases/);
  assert.match(page, /selectedFinding && !error/, "query access failure also unmounts an open detail");
  assert.match(hook, /api\.findingsPage/);
  assert.match(hook, /projectFindingsSummary\(query\.projectId, summaryFilters\)/);
  assert.match(hook, /setState\(\{ \.\.\.emptyState\(key\), error/);
  assert.match(hook, /setTimeout\(tick, 5000\)/);
});

test("finding API preserves cursor and all filters across pages beyond 500 rows", async () => {
  const originalFetch = globalThis.fetch;
  const urls: URL[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://127.0.0.1");
    urls.push(url);
    const offset = Number(url.searchParams.get("after") || 0);
    const items = Array.from({ length: Math.min(50, 551 - offset) }, (_, index) => ({ id: `finding-${offset + index}` }));
    return new Response(JSON.stringify({ items, next_cursor: offset + items.length < 551 ? String(offset + items.length) : null, has_more: offset + items.length < 551, after: String(offset), watermark: "now", live: false }), { status: 200 });
  };
  try {
    const filters = { severity: "high,low", canvas_id: "task-a,task-b", verify_status: "confirmed", disposition: "open", q: "历史%记录" };
    const ids: string[] = [];
    let after: string | null = null;
    do {
      const page = await api.findingsPage({ ...filters, after, limit: 50 });
      ids.push(...page.items.map((row) => row.id));
      after = page.next_cursor;
    } while (after);
    assert.equal(ids.length, 551);
    assert.equal(new Set(ids).size, 551);
    assert.equal(ids.at(-1), "finding-550");
    for (const url of urls) {
      assert.equal(url.searchParams.get("limit"), "50");
      for (const [key, value] of Object.entries(filters)) assert.equal(url.searchParams.get(key), value);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("research badges stay independent from verify and severity", () => {
  assert.equal(researchPriorityLabel(80), "优先 80");
  assert.equal(researchPriorityLabel(null), null);
  assert.equal(researchDedupeLabel({ is_canonical: false, canonical_finding_id: "abc" }), "语义重复");
  assert.equal(researchDedupeLabel({ is_canonical: true, dedupe_cluster_id: "c1" }), "canonical");
  assert.equal(researchDedupeLabel({ verify_status: "pending" } as FindingSummary), null);
  const page = readFileSync(new URL("./pages/FindingsPage.tsx", import.meta.url), "utf8");
  const panel = readFileSync(new URL("./FindingDetailPanel.tsx", import.meta.url), "utf8");
  assert.match(page, /researchPriorityLabel/);
  assert.match(page, /researchDedupeLabel/);
  assert.doesNotMatch(panel, /研究排序不改写技术验证、严重度或报告门禁/);
  assert.match(panel, /aria-label="语义去重与研究优先级"/);
});

test("finding, job, report and detail layouts stay responsive without inline table-head clipping", () => {
  const findings = readFileSync(new URL("./pages/FindingsPage.tsx", import.meta.url), "utf8");
  const jobs = readFileSync(new URL("./pages/JobsPage.tsx", import.meta.url), "utf8");
  const reports = readFileSync(new URL("./pages/ProjectReportsPage.tsx", import.meta.url), "utf8");
  const detail = readFileSync(new URL("./FindingTraceSection.tsx", import.meta.url), "utf8");

  for (const [name, src] of [["FindingsPage", findings], ["JobsPage", jobs]] as const) {
    assert.match(src, /<FilterBar\b/, `${name} should use shared responsive FilterBar`);
    assert.doesNotMatch(src, /table-head-cell|data-table-adaptive/, `${name} must not clip filters inside fixed table headers`);
    assert.match(src, /<div className="grid grid-cols-1 gap-3">/, `${name} mobile cards must enforce single-column width containment`);
    assert.match(src, /surface-shell min-w-0/, `${name} mobile cards must allow shrinking inside grid tracks`);
  }
  assert.match(reports, /rpt-list/);
  assert.match(reports, /rpt-row-main/);
  assert.match(detail, /grid min-w-0 grid-cols-1 items-center gap-2[^\n]+sm:grid-cols-\[minmax\(0,1fr\)_auto_minmax\(0,1fr\)\]/);
});

test("short finding ID copies the UUID and reports the clipboard result", async () => {
  const findingId = "151fc2c7-5823-44d0-bb8b-3e2d059aa4ac";
  const dom = new JSDOM("<main></main>");
  const { document, navigator } = dom.window;
  const globals = { window: dom.window, document, navigator, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.querySelector("main")!);
  const messages: string[] = [];
  try {
    await act(async () => root.render(createElement(FindingIdCopy, {
      findingId, onResult: message => messages.push(message),
    })));
    const button = document.querySelector("button")!;
    assert.equal(button.textContent, "#151fc2c7");
    const icon = () => button.querySelector("svg")!.outerHTML;
    const copyIcon = icon();
    const click = () => act(async () => button.click());
    const writes: string[] = [];
    const clipboard = { writeText: async (text: string) => { writes.push(text); } };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    await click();
    assert.deepEqual(writes, [findingId]);
    assert.deepEqual(messages.splice(0), ["已复制 Finding ID"]);
    assert.notEqual(icon(), copyIcon);

    clipboard.writeText = async () => { throw new Error("native denied"); };
    await click();
    assert.deepEqual(messages.splice(0), ["复制失败：native denied"]);
    assert.equal(icon(), copyIcon);

    Reflect.deleteProperty(navigator, "clipboard");
    for (const outcome of ["success", "false", "throw"]) {
      document.execCommand = command => {
        assert.equal(command, "copy");
        assert.equal(document.querySelector("textarea")?.value, findingId);
        if (outcome === "throw") throw new Error("copy failed");
        return outcome === "success";
      };
      await click();
      const expected = outcome === "success" ? "已复制 Finding ID"
        : outcome === "false" ? "复制失败：CLIPBOARD_DENIED" : "复制失败：copy failed";
      assert.deepEqual(messages.splice(0), [expected]);
      assert.equal(icon() === copyIcon, outcome !== "success");
      assert.equal(document.querySelector("textarea"), null);
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      const descriptor = Reflect.get(previous, key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

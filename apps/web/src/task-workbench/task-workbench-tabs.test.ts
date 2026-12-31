import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_TASK_WORKBENCH_VIEW,
  normalizeLegacyTaskWorkbenchSearchParams,
  readTaskWorkbenchView,
  TASK_WORKBENCH_VIEWS,
  TASK_WORKBENCH_VIEW_META,
  taskWorkbenchTabCountLabel,
  writeTaskWorkbenchView,
} from "./task-workbench-tabs";

test("first open without tab defaults to overview", () => {
  assert.equal(DEFAULT_TASK_WORKBENCH_VIEW, "overview");
  assert.equal(readTaskWorkbenchView(new URLSearchParams()), "overview");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("finding=abc")), "overview");
  assert.deepEqual([...TASK_WORKBENCH_VIEWS], ["overview", "chat", "canvas", "facts", "findings", "jobs", "traffic", "report"]);
  assert.equal(TASK_WORKBENCH_VIEW_META.overview.label, "总览");
  assert.equal(TASK_WORKBENCH_VIEW_META.chat.label, "群聊");
  assert.equal(TASK_WORKBENCH_VIEW_META.traffic.label, "流量审计");
});

test("explicit tab values stay put and old canvas URLs still work", () => {
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=canvas")), "canvas");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=chat")), "chat");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=facts")), "facts");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=traffic")), "traffic");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=overview")), "overview");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=research-map")), "canvas");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=unknown")), "overview");
});

test("#1609 legacy tab=facts&sub=traffic deep links open traffic tab while preserving evidence and other params", () => {
  const legacy = new URLSearchParams("tab=facts&sub=traffic&evidence=ev-42&job_ids=j-1&from=2026-12-01");
  assert.equal(readTaskWorkbenchView(legacy), "traffic");
  const normalized = normalizeLegacyTaskWorkbenchSearchParams(legacy);
  assert.ok(normalized, "legacy traffic facts link should normalize to tab=traffic");
  assert.equal(normalized.get("tab"), "traffic");
  assert.equal(normalized.has("sub"), false);
  assert.equal(normalized.get("evidence"), "ev-42");
  assert.equal(normalized.get("job_ids"), "j-1");
  assert.equal(normalized.get("from"), "2026-12-01");

  // Ordinary facts links remain unchanged.
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=facts")), "facts");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=facts&fact=n-1")), "facts");
  assert.equal(readTaskWorkbenchView(new URLSearchParams("tab=facts&sub=other")), "facts");
  assert.equal(normalizeLegacyTaskWorkbenchSearchParams(new URLSearchParams("tab=facts")), null);
  assert.equal(normalizeLegacyTaskWorkbenchSearchParams(new URLSearchParams("tab=facts&fact=n-1")), null);
  assert.equal(normalizeLegacyTaskWorkbenchSearchParams(new URLSearchParams("tab=traffic&evidence=ev-42")), null);

  const page = readFileSync(new URL("../pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  assert.match(page, /normalizeLegacyTaskWorkbenchSearchParams\(searchParams\)/);
});

test("writing a view only changes tab and keeps filters plus selected objects", () => {
  const current = new URLSearchParams("tab=facts&finding=f1&fact=n1&severity=high");
  const canvas = writeTaskWorkbenchView(current, "canvas");
  assert.equal(canvas.get("tab"), "canvas");
  assert.equal(canvas.get("finding"), "f1");
  assert.equal(canvas.get("fact"), "n1");
  assert.equal(canvas.get("severity"), "high");

  const overview = writeTaskWorkbenchView(canvas, "overview");
  assert.equal(overview.has("tab"), false);
  assert.equal(overview.get("finding"), "f1");
  assert.equal(readTaskWorkbenchView(overview), "overview");
});

test("workbench page defaults to overview and does not treat missing tab as canvas", () => {
  const page = readFileSync(new URL("../pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  assert.match(page, /readTaskWorkbenchView\(searchParams\)/);
  assert.match(page, /writeTaskWorkbenchView\(searchParams, next\)/);
  assert.match(page, /<TaskOverview/);
  assert.match(page, /<TaskWorkbenchShell/);
  assert.doesNotMatch(page, /\|\| "canvas"/);
  assert.doesNotMatch(page, /if \(next === "canvas"\) sp\.delete\("tab"\)/);
  assert.match(page, /writeTaskWorkbenchView\(searchParams, "canvas"\)/);
});

test("background polling does not rewrite the view query", () => {
  const page = readFileSync(new URL("../pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  const pollStart = page.indexOf("const jobsPoller = startSequentialPolling(");
  const pollEnd = page.indexOf("}, [canvasId, projectId, prefUserKey]);");
  assert.ok(pollStart >= 0 && pollEnd > pollStart, "找不到独立 Jobs 轮询");
  const slice = page.slice(pollStart, pollEnd);
  assert.ok(slice.includes("api.jobsPage("), "Jobs 轮询必须调用 api.jobsPage(");
  assert.doesNotMatch(slice, /setSearchParams|writeTaskWorkbenchView|setTab/);
});

test("tab 徽标只描述已加载的一页，不把单页长度当成总数", () => {
  assert.equal(taskWorkbenchTabCountLabel(0, false), undefined);
  assert.equal(taskWorkbenchTabCountLabel(0, true), undefined);
  assert.equal(taskWorkbenchTabCountLabel(20, false), "20");
  assert.equal(taskWorkbenchTabCountLabel(50, true), "50+");
});

test("#1057 工作台交互回归：徽标来源、横幅降噪、自驱标签与 tab 条滚动", () => {
  const page = readFileSync(new URL("../pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  const shell = readFileSync(new URL("./TaskWorkbenchShell.tsx", import.meta.url), "utf8");
  const header = readFileSync(new URL("./TaskWorkbenchHeader.tsx", import.meta.url), "utf8");
  const banner = readFileSync(new URL("../HumanInterventionBanner.tsx", import.meta.url), "utf8");
  const overview = readFileSync(new URL("./TaskOverview.tsx", import.meta.url), "utf8");

  // 徽标不再直接使用 facts.length / findings.length / jobs.length
  assert.match(page, /taskWorkbenchTabCountLabel\(facts\.length, factsHasMore\)/);
  assert.match(page, /taskWorkbenchTabCountLabel\(jobs\.length, jobsHasMore\)/);
  assert.doesNotMatch(page, /count: facts\.length/);

  // 只有历史、0 待处理时横幅降级为一行轻量状态，且默认收起
  assert.match(banner, /const needsAttention = pendingCount > 0 \|\| undisplayedPendingCount > 0;/);
  assert.match(banner, /const collapsed = needsAttention \? prefs\.bannerCollapsed : !historyOpen;/);

  // 任务已无活动执行时，「自驱中」必须带限定语，不能和「结束」并列自相矛盾
  assert.match(header, /\（本任务已无活动执行\）/);
  assert.doesNotMatch(header, /暂停会阻止该任务领取和派生新 Job/);

  // 选中视图要在窄屏滚进视野；空操作列不渲染，类型列在同名时不重复
  assert.match(shell, /scrollIntoView\(\{ behavior: reduceMotion \? "instant" : "smooth", inline: "center"/);
  assert.match(page, /jobRowHasActions && <th className=\{thCls\}>操作<\/th>/);
  assert.match(page, /j\.role_name !== j\.type/);
  // 操作列条件必须覆盖可重跑 Job，否则 failed/timeout/orphan 的「旧快照重跑」入口会消失
  assert.match(page, /ACTIVE_JOB\.has\(job\.status\) \|\|\s*RESUMABLE_JOB\.has\(job\.status\),/);
  // 冷加载不把未加载数据渲染成真实 0
  assert.match(page, /countsReady=\{Boolean\(meta\)\}/);
  assert.match(page, /loading=\{!meta \|\| \(!findingsSummary && !findingsSummaryError\) \|\| \(!factsSummary && !factsSummaryError\)\}/);
  assert.match(header, /状态加载中…/);

  // 总览双列网格两路都有内容，不再留死列；空态文案不再夹带实现说明
  assert.doesNotMatch(overview, /后台刷新不会把你带离当前视图/);
  assert.doesNotMatch(overview, /max-w-5xl gap-4 xl:grid-cols-\[minmax\(0,1\.4fr\)_minmax\(18rem,0\.8fr\)\][\s\S]*?<\/div>\s*<\/div>\n\n/);
});

test("#1057 响应式：768–1023 走抽屉、状态摘要不再单行截断", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const page = readFileSync(new URL("../pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  const railBlock = css.indexOf(".desktop-rail { display: none; }");
  assert.ok(railBlock > 0);
  const mediaStart = css.lastIndexOf("@media", railBlock);
  assert.match(css.slice(mediaStart, railBlock), /max-width: 1023px/);
  assert.match(page, /line-clamp-2 font-mono text-\[12px\] leading-4 text-red-400/);
});

test("项目二级导航同步展示在左侧边栏并带图标，且全站关键布局适配多屏", () => {
  const shell = readFileSync(new URL("../layout/AppShell.tsx", import.meta.url), "utf8");
  const projectLayout = readFileSync(new URL("../pages/ProjectLayout.tsx", import.meta.url), "utf8");
  const filterBarCss = readFileSync(new URL("../filter-bar.css", import.meta.url), "utf8");
  const images = readFileSync(new URL("../pages/RuntimeImagesPage.tsx", import.meta.url), "utf8");
  const settings = readFileSync(new URL("../SettingsPanel.tsx", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const facts = readFileSync(new URL("../FactEvidenceTable.tsx", import.meta.url), "utf8");
  const usage = readFileSync(new URL("../UsageLedgerBoard.tsx", import.meta.url), "utf8");

  assert.match(shell, /className="project-nav"/);
  assert.match(shell, /PROJECT_TABS\.map\(/);
  assert.match(shell, /<MainNav projectId=\{projectId\} \/>/);
  assert.match(shell, /<MainNav projectId=\{projectId\} onNavigate=/);

  assert.match(projectLayout, /icon:\s*Target/);
  assert.match(projectLayout, /icon:\s*Settings/);
  assert.match(projectLayout, /scrollIntoView\(\{/);
  assert.match(projectLayout, /ResizeObserver/);

  assert.match(filterBarCss, /\.filter-control:has\(> \.searchable-select-trigger\)/);
  assert.match(filterBarCss, /@container filters \(max-width: 66rem\)/);
  assert.match(images, /grid grid-cols-1 gap-4 xl:grid-cols-2/);
  assert.match(images, /surface-shell min-w-0/);
  assert.match(settings, /ds-grid-2|grid grid-cols-1 gap-3 sm:grid-cols-2/);
  assert.match(styles, /container-type:\s*inline-size;/);
  assert.match(styles, /@container \(max-width: 820px\)/);
  assert.match(facts, /grid grid-cols-1 gap-3 md:hidden/);
  assert.match(usage, /usage-ledger__table-wrap/);
});

test("任务工作台顶栏提供一级流量审计页签、任务运行显示镜像 key、任务发现标题列自适应", () => {
  const page = readFileSync(new URL("../pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  const findingsTab = readFileSync(new URL("./TaskFindingsTab.tsx", import.meta.url), "utf8");
  const mobileCards = readFileSync(new URL("./TaskWorkbenchMobileCards.tsx", import.meta.url), "utf8");
  const jobsPage = readFileSync(new URL("../pages/JobsPage.tsx", import.meta.url), "utf8");

  assert.match(page, /\{\s*key:\s*"chat",\s*icon:\s*MessagesSquare\s*\}/);
  assert.match(page, /\{tab === "chat" && \(/);
  assert.match(page, /\{\s*key:\s*"traffic",\s*icon:\s*ActivitySearch\s*\}/);
  assert.match(page, /\{tab === "traffic" && \(/);
  assert.doesNotMatch(page, /searchParams\.get\("sub"\) === "traffic"/);

  assert.match(page, /<th className=\{thCls\}>镜像<\/th>/);
  assert.match(page, /j\.runtime_image_key \?\? "—"/);
  assert.match(mobileCards, /j\.runtime_image_key/);
  assert.match(jobsPage, />镜像<\/th>/);
  assert.match(jobsPage, /j\.runtime_image_key \?\? "—"/);

  assert.match(findingsTab, /table className="w-full min-w-\[780px\] table-fixed"/);
  assert.match(findingsTab, /<th className=\{`\$\{thCls\} w-\[136px\] whitespace-nowrap`\}>风险等级<\/th>/);
  assert.match(findingsTab, /<th className=\{`\$\{thCls\} w-\[108px\] whitespace-nowrap`\}>时间<\/th>/);
  assert.match(findingsTab, /<span className="line-clamp-2 break-words \[overflow-wrap:anywhere\]">\{f\.title\}<\/span>/);
  assert.doesNotMatch(findingsTab, /block w-full line-clamp-2/);
});

test("发现表格标题正确截断不冲突，设置页采用全尺寸容器查询自适应", () => {
  const findingsPage = readFileSync(new URL("../pages/FindingsPage.tsx", import.meta.url), "utf8");
  const platformSettings = readFileSync(new URL("../pages/PlatformSettingsPage.tsx", import.meta.url), "utf8");
  const credentialsPanel = readFileSync(new URL("../CredentialsPanel.tsx", import.meta.url), "utf8");
  const formsCss = readFileSync(new URL("../forms-settings.css", import.meta.url), "utf8");

  assert.match(findingsPage, /<span className="line-clamp-2 break-words \[overflow-wrap:anywhere\]">\{f\.title\}<\/span>/);
  assert.doesNotMatch(findingsPage, /block w-full line-clamp-2/);
  assert.doesNotMatch(findingsPage, /min-w-\[220px\] max-w-\[420px\]/);

  assert.doesNotMatch(platformSettings, /max-w-\[1320px\]/);
  assert.doesNotMatch(credentialsPanel, /\bp-4\b/);
  assert.match(formsCss, /container-name:\s*settings-stage;/);
  assert.match(formsCss, /container-name:\s*ds-surface;/);
  assert.match(formsCss, /@container settings-stage \(min-width: 1280px\)/);
  assert.match(formsCss, /\.ds-role-card-grid\s*\{[\s\S]*repeat\(auto-fill,\s*minmax\(min\(100%,\s*340px\),\s*1fr\)\)/);
  assert.doesNotMatch(formsCss, /\.ds-settings-(?:column|wide|two-col)\s*\{[^}]*max-width:\s*(?:980|1320)px/);
});

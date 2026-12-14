export const TASK_WORKBENCH_VIEWS = [
  "overview",
  "chat",
  "canvas",
  "facts",
  "findings",
  "jobs",
  "traffic",
  "report",
] as const;

export type TaskWorkbenchView = (typeof TASK_WORKBENCH_VIEWS)[number];

export const DEFAULT_TASK_WORKBENCH_VIEW: TaskWorkbenchView = "overview";
export const TASK_WORKBENCH_VIEW_QUERY = "tab";

const VIEW_SET = new Set<string>(TASK_WORKBENCH_VIEWS);

/** 旧 URL 与设计修订别名；写入时仍用 canonical key，保证 `tab=canvas` 不失效。 */
const VIEW_ALIASES: Record<string, TaskWorkbenchView> = {
  "research-map": "canvas",
  runs: "jobs",
};

export const TASK_WORKBENCH_VIEW_META: Record<TaskWorkbenchView, { label: string; hint: string }> = {
  overview: { label: "总览", hint: "结果、证据缺口与下一步" },
  chat: { label: "群聊", hint: "多 Agent 协作群聊与单聊切换" },
  canvas: { label: "研究地图", hint: "过程画布，高级调查" },
  facts: { label: "事实证据", hint: "观察、验证与冲突" },
  findings: { label: "任务发现", hint: "验证与人工处置" },
  jobs: { label: "任务运行", hint: "进度、产出与诊断" },
  traffic: { label: "流量审计", hint: "出站网络流量与报文证据" },
  report: { label: "报告", hint: "交付结论与版本" },
};

/**
 * Tab 徽标只描述「已加载的一页」：请求都是 limit: 50，所以不能当成真实总数。
 * 没有别页时如实显示数字；还有后续页时显式标 `+`；尚无数据时返回 undefined（不显示 0）。
 */
export function taskWorkbenchTabCountLabel(loaded: number, hasMore: boolean): string | undefined {
  if (loaded > 0 && hasMore) return `${loaded}+`;
  if (loaded > 0) return `${loaded}`;
  return undefined;
}

export function isTaskWorkbenchView(value: string | null | undefined): value is TaskWorkbenchView {
  return typeof value === "string" && VIEW_SET.has(value);
}

export function isLegacyTrafficFactsSubParams(searchParams: URLSearchParams): boolean {
  return searchParams.get(TASK_WORKBENCH_VIEW_QUERY) === "facts" && searchParams.get("sub") === "traffic";
}

export function normalizeLegacyTaskWorkbenchSearchParams(searchParams: URLSearchParams): URLSearchParams | null {
  if (!isLegacyTrafficFactsSubParams(searchParams)) return null;
  const next = new URLSearchParams(searchParams);
  next.set(TASK_WORKBENCH_VIEW_QUERY, "traffic");
  next.delete("sub");
  return next;
}

export function readTaskWorkbenchView(searchParams: URLSearchParams): TaskWorkbenchView {
  if (isLegacyTrafficFactsSubParams(searchParams)) return "traffic";
  const raw = searchParams.get(TASK_WORKBENCH_VIEW_QUERY);
  if (!raw) return DEFAULT_TASK_WORKBENCH_VIEW;
  if (isTaskWorkbenchView(raw)) return raw;
  return VIEW_ALIASES[raw] ?? DEFAULT_TASK_WORKBENCH_VIEW;
}

/** 只改视图 query，不碰筛选、选中对象或返回上下文。默认总览不写 `tab`。 */
export function writeTaskWorkbenchView(
  searchParams: URLSearchParams,
  view: TaskWorkbenchView,
): URLSearchParams {
  const next = new URLSearchParams(searchParams);
  if (view === DEFAULT_TASK_WORKBENCH_VIEW) next.delete(TASK_WORKBENCH_VIEW_QUERY);
  else next.set(TASK_WORKBENCH_VIEW_QUERY, view);
  return next;
}

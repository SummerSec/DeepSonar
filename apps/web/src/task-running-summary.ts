import type { CanvasSummary } from "./api";

export type TaskListStatus = "active" | "archived" | "knowledge_history";
export const TASK_LIST_FILTERS = ["active", "running", "unfinished", "findings", "archived", "knowledge_history"] as const;
export type TaskListFilter = "" | typeof TASK_LIST_FILTERS[number];
export type CanvasRunningState = "running" | "not_running" | "unknown";

export const RUNNING_METRIC_HELP_TEXT =
  "按画布计数。同一画布里多项工作同时执行，只计 1 个。只在等待的画布不计入。";

export interface RunningCanvasSummary {
  /**
   * "known"：当前批次全部画布均返回明确布尔 has_running_job（含合法空列表 []）；
   * "unknown"：至少一条画布缺少该字段或为非布尔值，不得显示 0 或假精确数字。
   */
  status: "known" | "unknown";
  /** 仅在 status === "known" 时有精确画布计数；未知时为 null。 */
  count: number | null;
  /** 已明确确认 has_running_job === true 的画布数。 */
  confirmedRunningCount: number;
  /** 缺少有效布尔 has_running_job 的画布数。 */
  unknownCount: number;
}

/**
 * 判断单条画布是否「实际运行中」。
 * 仅信任服务端按画布投影的布尔字段 has_running_job（代表存在至少 1 项 status='running' 的 Job）；
 * 严禁回退到 execution_active_count、active_count、execution_state 或 last_job_status 推断。
 */
export function classifyCanvasActualRunning(
  canvas: Pick<CanvasSummary, "has_running_job">,
): CanvasRunningState {
  if (canvas.has_running_job === true) return "running";
  if (canvas.has_running_job === false) return "not_running";
  return "unknown";
}

/** 按画布汇总「实际运行中」数量；任一条缺值即诚实保持 unknown。 */
export function summarizeRunningCanvases(
  canvases: readonly Pick<CanvasSummary, "has_running_job">[],
): RunningCanvasSummary {
  let confirmedRunningCount = 0;
  let unknownCount = 0;
  for (const canvas of canvases) {
    const state = classifyCanvasActualRunning(canvas);
    if (state === "running") confirmedRunningCount += 1;
    else if (state === "unknown") unknownCount += 1;
  }
  if (unknownCount > 0) {
    return {
      status: "unknown",
      count: null,
      confirmedRunningCount,
      unknownCount,
    };
  }
  return {
    status: "known",
    count: confirmedRunningCount,
    confirmedRunningCount,
    unknownCount: 0,
  };
}

/** 仅返回已确认存在 status='running' 工作的画布，不把未知项混入运行结果。 */
export function filterActualRunningCanvases<T extends Pick<CanvasSummary, "has_running_job">>(
  canvases: readonly T[],
): T[] {
  return canvases.filter((canvas) => classifyCanvasActualRunning(canvas) === "running");
}

/** 判断列表请求错误是否属于鉴权失效或失去权限（401 / 403），命中时不得保留历史数据。 */
export function isTaskListAccessDeniedError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
    const code = (error as { errorCode?: unknown; error_code?: unknown }).errorCode
      ?? (error as { error_code?: unknown }).error_code;
    if (
      typeof code === "string"
      && /^(?:FORBIDDEN|UNAUTHORIZED|AUTH_REQUIRED|AUTH_SCOPE_REQUIRED|PROJECT_SCOPE_FORBIDDEN)$/i.test(code)
    ) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /(?:->\s*(?:401|403)(?:\D|$))|\b(?:HTTP\s*)?(?:401|403)\b|PROJECT_SCOPE_FORBIDDEN|AUTH_SCOPE_REQUIRED|UNAUTHORIZED|FORBIDDEN|无权查看|无权限/i.test(
    message,
  );
}

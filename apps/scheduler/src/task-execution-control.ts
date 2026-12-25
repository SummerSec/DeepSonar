import type {
  TaskExecutionControl,
  TaskExecutionControlResult,
  TaskExecutionState,
} from "@deepsonar/shared-types";
import type { SqlExecutor } from "./db-types.js";

export const TASK_EXECUTION_ACTIVE_STATUSES = [
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
] as const;

/** 仅处于 `running` 状态的 Job 计入画布「实际运行中」只读投影，排除排队、领取、准备与等待人工。 */
export const TASK_RUNNING_JOB_STATUS = "running" as const;

/** 画布 c 最近结束的一项工作。并发结束时仍从同一行取编号和状态，不依赖工作列表的分页。 */
export function latestFinishedJobJoin(db: SqlExecutor) {
  return db`LEFT JOIN LATERAL (
    SELECT j.id AS last_terminal_job_id, j.status AS last_terminal_job_status
    FROM jobs j
    WHERE j.canvas_id = c.id AND j.project_id = c.project_id AND j.finished_at IS NOT NULL
      AND j.status IN ('succeeded','failed','timeout','cancelled','orphan')
    ORDER BY j.finished_at DESC,
             CASE j.status WHEN 'orphan' THEN 0 WHEN 'failed' THEN 1 WHEN 'timeout' THEN 2 WHEN 'cancelled' THEN 3 ELSE 4 END,
             j.created_at DESC, j.id DESC
    LIMIT 1
  ) finished ON true`;
}

/** 仅透传已确认的布尔值；字段缺失或为 null 时保持未知，绝不伪造为 false。 */
export function projectHasRunningJob(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function readTaskExecutionControl(targetJson: unknown): TaskExecutionControl {
  const raw = record(record(targetJson).execution_control);
  return {
    paused: raw.paused === true,
    paused_at: typeof raw.paused_at === "string" ? raw.paused_at : null,
    paused_by: typeof raw.paused_by === "string" ? raw.paused_by : null,
    reason: typeof raw.reason === "string" ? raw.reason : null,
  };
}

export function canvasExecutionIsPaused(targetJson: unknown): boolean {
  return readTaskExecutionControl(targetJson).paused;
}

export function taskExecutionState(targetJson: unknown, activeCount: number): TaskExecutionState {
  if (!canvasExecutionIsPaused(targetJson)) return "running";
  return activeCount > 0 ? "pausing" : "paused";
}

export function setTaskExecutionControl(
  targetJson: unknown,
  paused: boolean,
  actorId: string | null,
  now = new Date(),
): Record<string, unknown> {
  const target = { ...record(targetJson) };
  target.execution_control = paused
    ? {
        paused: true,
        paused_at: now.toISOString(),
        paused_by: actorId,
        reason: "manual_pause",
      }
    : {
        paused: false,
        paused_at: null,
        paused_by: null,
        reason: null,
      };
  return target;
}

export function taskExecutionProjection(
  canvasId: string,
  targetJson: unknown,
  activeCount: number,
  pendingCount: number,
  changed: boolean,
): TaskExecutionControlResult {
  return {
    canvas_id: canvasId,
    execution_state: taskExecutionState(targetJson, activeCount),
    active_count: activeCount,
    pending_count: pendingCount,
    changed,
  };
}

export function projectTaskExecution<T extends Record<string, unknown>>(row: T): Omit<
  T,
  "execution_state" | "execution_active_count" | "pending_count" | "has_running_job"
> & {
  execution_state: TaskExecutionState;
  execution_active_count: number;
  pending_count: number;
  has_running_job?: boolean | null;
} {
  const activeCount = Number(row.execution_active_count ?? 0);
  const hasRunningJob = projectHasRunningJob(row.has_running_job);
  return {
    ...row,
    execution_state: taskExecutionState(row.target_json, activeCount),
    execution_active_count: activeCount,
    pending_count: Number(row.pending_count ?? 0),
    ...(hasRunningJob !== undefined ? { has_running_job: hasRunningJob } : {}),
  };
}

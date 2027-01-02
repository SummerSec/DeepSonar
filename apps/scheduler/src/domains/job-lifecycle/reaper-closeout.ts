import type { sql } from "../../db.js";
import type { JobLifecycleDatabase } from "./application.js";

export const REAPER_CLOSEOUT_PAYLOAD_KEY = "reaper_terminal_closeout";

export type ReaperCloseoutTerminalStatus = "timeout" | "failed" | "orphan";
export type ReaperCloseoutReason =
  | "platform_stop"
  | "recovery_stop"
  | "dispatcher_failure"
  | "timeout"
  | "provision_stuck"
  | "stalled"
  | "human_timeout"
  | "orphan";

export interface PendingTerminalCloseoutRecord {
  jobId: string;
  terminalStatus: ReaperCloseoutTerminalStatus;
  terminalAt: string;
  reason: ReaperCloseoutReason;
  isPlatformStop: boolean;
  sandboxId: string | null;
  cleanupDone?: boolean;
}

/**
 * 与 Reaper 终态事务同事务在 jobs.payload_json 落盘待收尾凭证（不新增 events 语义行）。
 * 若调度器在提交 timeout/orphan/failed 后、画布/计划/报告收尾前重启，新进程可从 jobs 持久状态重建并收口。
 */
export async function recordPendingTerminalCloseout(
  tx: JobLifecycleDatabase | typeof sql,
  input: PendingTerminalCloseoutRecord,
): Promise<void> {
  if (!input.jobId || !input.terminalAt) return;
  const marker = {
    [REAPER_CLOSEOUT_PAYLOAD_KEY]: {
      status: "pending",
      terminal_status: input.terminalStatus,
      terminal_at: input.terminalAt,
      reason: input.reason,
      is_platform_stop: input.isPlatformStop,
    },
  };
  await tx`
    UPDATE jobs
       SET payload_json = COALESCE(payload_json, '{}'::jsonb) || ${tx.json(marker)}
     WHERE id = ${input.jobId}
       AND status = ${input.terminalStatus}
       AND finished_at IS NOT NULL
       AND EXTRACT(EPOCH FROM finished_at)::text = ${input.terminalAt}`;
}

/** 只记已完成的外部清理，不能把未完成的计划、画布收尾一起标成完成。 */
export async function recordTerminalCleanupDone(db: typeof sql, input: PendingTerminalCloseoutRecord): Promise<void> {
  await db`UPDATE jobs SET payload_json = jsonb_set(payload_json, '{reaper_terminal_closeout,cleanup_done}', 'true')
    WHERE id=${input.jobId} AND status=${input.terminalStatus}
      AND EXTRACT(EPOCH FROM finished_at)::text=${input.terminalAt}
      AND payload_json->'reaper_terminal_closeout'->>'terminal_at'=${input.terminalAt}
      AND payload_json->'reaper_terminal_closeout'->>'status'='pending'`;
}

/**
 * 仅在数据库侧画布/计划/报告（及 verify_finding）收尾全部成功后将凭证标记为 completed。
 * 收尾失败时不更新该凭证，后续 tick 或重启后将继续幂等收口。
 */
export async function recordCompletedTerminalCloseout(
  tx: JobLifecycleDatabase | typeof sql,
  input: PendingTerminalCloseoutRecord,
): Promise<void> {
  if (!input.jobId || !input.terminalAt) return;
  const marker = {
    [REAPER_CLOSEOUT_PAYLOAD_KEY]: {
      status: "completed",
      terminal_status: input.terminalStatus,
      terminal_at: input.terminalAt,
      reason: input.reason,
      is_platform_stop: input.isPlatformStop,
    },
  };
  await tx`
    UPDATE jobs
       SET payload_json = COALESCE(payload_json, '{}'::jsonb) || ${tx.json(marker)}
     WHERE id = ${input.jobId}
       AND payload_json->'reaper_terminal_closeout'->>'terminal_at' = ${input.terminalAt}`;
}

/**
 * 从持久 jobs 状态重建所有尚未完成终态收尾的 Job。
 * 仅返回仍停留在同一 (status, terminal_at) 的终态 Job，避免触碰已重跑回活跃或不同终态的记录，
 * 且绝不触发任何外部效果重放。
 */
export async function listPendingTerminalCloseouts(
  db: typeof sql,
  limit = 32,
): Promise<PendingTerminalCloseoutRecord[]> {
  const rows = await db<Array<{
    job_id: string;
    terminal_status: string;
    terminal_at: string;
    reason: string;
    is_platform_stop: boolean;
    sandbox_id: string | null;
    cleanup_done: boolean;
  }>>`
    SELECT j.id AS job_id,
           j.payload_json->'reaper_terminal_closeout'->>'terminal_status' AS terminal_status,
           j.payload_json->'reaper_terminal_closeout'->>'terminal_at' AS terminal_at,
           j.payload_json->'reaper_terminal_closeout'->>'reason' AS reason,
           COALESCE((j.payload_json->'reaper_terminal_closeout'->>'is_platform_stop')::boolean, false) AS is_platform_stop,
           j.payload_json->'reaper_terminal_closeout'->'cleanup_done' = 'true'::jsonb AS cleanup_done,
           j.sandbox_id
      FROM jobs j
     WHERE j.payload_json->'reaper_terminal_closeout'->>'status' = 'pending'
       AND j.status = j.payload_json->'reaper_terminal_closeout'->>'terminal_status'
       AND j.finished_at IS NOT NULL
       AND EXTRACT(EPOCH FROM j.finished_at)::text = j.payload_json->'reaper_terminal_closeout'->>'terminal_at'
     ORDER BY j.finished_at ASC, j.id ASC
     LIMIT ${limit}`;
  return rows
    .filter((row) => row.terminal_status === "timeout" || row.terminal_status === "failed" || row.terminal_status === "orphan")
    .map((row) => ({
      jobId: String(row.job_id),
      terminalStatus: row.terminal_status as ReaperCloseoutTerminalStatus,
      terminalAt: String(row.terminal_at),
      reason: (row.reason || "timeout") as ReaperCloseoutReason,
      isPlatformStop: Boolean(row.is_platform_stop),
      sandboxId: row.sandbox_id ? String(row.sandbox_id) : null,
      cleanupDone: row.cleanup_done === true,
    }));
}

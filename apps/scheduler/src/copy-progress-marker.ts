/**
 * 共享资产拷贝的进度标记（#1315）。
 *
 * - `started`：记「拷贝进行中」，Reaper 据此把基础预算放宽到 2×，避免长拷贝被误收；
 * - `finished`：**一次性结算**——写真实进度、清除进行中标记、写 settled 标记；重复调用幂等；
 * - `failed`：只清理进行中标记，**不写进度**（失败不是进展）。
 *
 * 所有写入都落在 `job_attempts.state_json`（宿主专用记录，业务 payload 不可伪造），
 * 且要求 `attemptId` 是 Job 当前的 active Attempt：迟到的旧 Attempt 既不能写 active，
 * 也不能清除/改写新执行的标记（#1315 评审 r16/r19）。
 */
import type { sql } from "./db.js";

export type CopyMarkerPhase = "started" | "finished" | "failed";

export async function noteCopyMarker(db: typeof sql, input: {
  jobId: string;
  attemptId: string | null;
  phase: CopyMarkerPhase;
  at?: Date;
}): Promise<void> {
  const owner = input.attemptId ?? "";
  const at = (input.at ?? new Date()).toISOString();
  const phase = input.phase;
  if (!owner) return;
  // 用 CTE 在顶层锁 Job 行（`FOR UPDATE` 不能出现在 EXISTS 子查询里），
  // 保证标记写入与 Reaper 的判定串行在同一行锁上（#1315 r20/r21）。
  await db`WITH locked AS (
        SELECT j.id FROM jobs j
        WHERE j.id = ${input.jobId}::uuid AND j.status IN ('claimed','provisioning')
        FOR UPDATE
      )
      UPDATE job_attempts a SET state_json = a.state_json || (
        CASE ${phase}::text
          WHEN 'started' THEN jsonb_build_object('provision_copy_active_at', ${at}::text,
                                                 'provision_copy_attempt_id', ${owner}::text)
          WHEN 'finished' THEN jsonb_build_object('provision_progress_at', ${at}::text,
                                                  'provision_copy_active_at', NULL::text,
                                                  'provision_copy_settled_at', ${at}::text,
                                                  'provision_copy_settled_attempt', ${owner}::text)
          ELSE jsonb_build_object('provision_copy_active_at', NULL::text,
                                  'provision_copy_settled_attempt', ${owner}::text)
        END)
      WHERE a.id = ${owner}::uuid AND a.status = 'active'
        AND a.job_id = ${input.jobId}::uuid
        AND EXISTS (SELECT 1 FROM locked)
        AND (${phase}::text = 'failed'
          OR COALESCE(a.state_json #>> '{provision_copy_settled_attempt}', '') <> ${owner}::text)`;
}

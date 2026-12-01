/**
 * 共享资产拷贝的进度标记（#1315）。
 *
 * - `started`：记「拷贝进行中」，Reaper 据此把基础预算放宽到 2×，避免长拷贝被误收；
 * - `finished`：**一次性结算**——写真实进度、清除进行中标记、写 settled 标记；重复调用幂等；
 * - `failed`：只清理进行中标记，**不写进度**（失败不是进展）。
 *
 * 所有写入都要求 `attemptId` 是 Job 当前的 active Attempt：迟到的旧 Attempt 既不能写 active，
 * 也不能清除/改写新执行的标记（#1315 评审 r16）。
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
  await db`UPDATE jobs j SET payload_json = j.payload_json || (
        CASE ${phase}::text
          WHEN 'started' THEN jsonb_build_object('provision_copy_active_at', ${at}::text,
                                                 'provision_copy_attempt_id', ${owner}::text)
          WHEN 'finished' THEN jsonb_build_object('provision_progress_at', ${at}::text,
                                                  'provision_copy_active_at', NULL::text,
                                                  'provision_copy_settled_at', ${at}::text,
                                                  'provision_copy_settled_attempt', ${owner}::text)
          -- 失败也是这次执行的终点：清 active 并留下 settled（不写进度），
          -- 这样同一 Attempt 的迟到 started 无法把它重新打开（评审 r17）。
          ELSE jsonb_build_object('provision_copy_active_at', NULL::text,
                                  'provision_copy_settled_attempt', ${owner}::text)
        END)
      WHERE j.id = ${input.jobId} AND j.status IN ('claimed','provisioning')
        AND ${owner}::text <> ''
        -- 写入者必须是当前 active Attempt：旧 Attempt 的迟到回调一律不生效。
        AND EXISTS (
          SELECT 1 FROM job_attempts a
          WHERE a.job_id = j.id AND a.id = ${owner}::uuid AND a.status = 'active')
        -- 结算按 Attempt 计：只有「本次执行尚未结算」时才允许 started/finished，
        -- 旧 Attempt 或已结算的本次执行都不受影响（新的 Attempt 可以重新开始）。
        AND (${phase}::text = 'failed'
          OR COALESCE(j.payload_json #>> '{provision_copy_settled_attempt}', '') <> ${owner}::text)`;
}

/**
 * 共享资产拷贝的进度标记（#1315）。
 *
 * - `started`：记「拷贝进行中」，Reaper 据此把基础预算放宽到 2×，避免长拷贝被误收；
 * - `finished`：记真实进度并**清除**进行中标记，复制结束后不能再持有额外宽限。
 *
 * 标记绑定写入它的 Attempt：`finished` 只清自己的标记，迟到回调不得抹掉新执行的标记。
 */
import type { sql } from "./db.js";

export type CopyMarkerPhase = "started" | "finished";

export async function noteCopyMarker(db: typeof sql, input: {
  jobId: string;
  attemptId: string | null;
  phase: CopyMarkerPhase;
  at?: Date;
}): Promise<void> {
  const owner = input.attemptId ?? "";
  const at = (input.at ?? new Date()).toISOString();
  await db`UPDATE jobs SET payload_json = payload_json || (CASE WHEN ${input.phase}::text = 'started'
        THEN jsonb_build_object('provision_copy_active_at', ${at}::text,
                                'provision_copy_attempt_id', ${owner}::text)
        ELSE jsonb_build_object('provision_progress_at', ${at}::text,
                                'provision_copy_active_at', NULL::text)
      END)
    WHERE id = ${input.jobId} AND status IN ('claimed','provisioning')
      AND (${input.phase}::text = 'started'
        OR COALESCE(payload_json #>> '{provision_copy_attempt_id}', '') = ${owner}::text)`;
}

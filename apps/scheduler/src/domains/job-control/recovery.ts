import { recoverVerifyJobTerminal } from "../../core.js";
import { sql } from "../../db.js";
import { finalizeReportJob } from "../../report.js";
import { onGoalDispatcherJobTerminal } from "../project-goal-autopilot/index.js";

export async function recoverCancelledDerivedJob(
  job: Record<string, unknown>,
  reason: string,
): Promise<void> {
  const jobId = String(job.id);
  if (job.type === "verify_finding") {
    await recoverVerifyJobTerminal(jobId, "cancelled", reason);
    return;
  }
  if (job.type === "report") {
    await sql.begin((tx) => finalizeReportJob(
      tx as unknown as typeof sql,
      jobId,
      { failed: true, error: reason },
    ));
    return;
  }
  if (job.type === "goal_dispatcher") {
    await sql.begin((tx) => onGoalDispatcherJobTerminal(
      tx as unknown as typeof sql,
      { id: jobId, project_id: job.project_id, payload_json: job.payload_json },
      "cancelled",
      reason,
    ));
  }
}

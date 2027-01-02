import {
  CompletionPolicy, GoalCandidateClaim, PlanAuditSource, PlanCriterionId, PlanDecisionBasis,
  PlanResultOutcome, PlanTask, PlanTaskExecution, TaskContract,
} from "@deepsonar/shared-types";
import { z } from "zod/v4";
import type { TaskReport } from "./api";

export type ReportMetadata = Pick<TaskReport, "id" | "status" | "input_uri" | "report_job_id" | "summary_json">;

const id = z.string().trim().min(1);
const contractDigest = GoalCandidateClaim.shape.task_contract_sha256;
const planDigest = PlanDecisionBasis.shape.plan_sha256;
const strings = z.array(z.string());
const assessment = z.enum(["not_assessed", "blocked", "partially_satisfied", "criteria_satisfied"]);
const eligibility = z.enum(["not_assessed", "not_applicable", "eligible", "ineligible", "blocked"]);

// 与定稿时写入的摘要核对。导入报告没有本地 Job，也不携带本地评审摘要。
export const nativeTaskReport = z.object({
  status: z.literal("succeeded"), report_job_id: id, input_uri: z.string().startsWith("reports/"),
  summary_json: z.object({
    import_origin: z.never().optional(), asset_citations_recorded: z.literal(true),
    task_outcome: z.object({
      task_assessment: z.union([assessment, z.literal("historical_input_without_task_assessment")]),
      submission_eligibility: eligibility, task_contract_sha256: contractDigest.nullable(),
    }),
  }),
});

const criteria = z.array(z.object({
  id, assessment: z.enum(["not_assessed", "satisfied", "contradicted", "insufficient", "conflict"]),
  review_indexes: z.array(z.int().nonnegative()).optional(),
}));
const reviewData = z.object({
  schema_version: z.literal(1), mode: z.enum(["contracted", "unassessed", "invalid"]),
  contract: TaskContract.nullable(), contract_basis: z.literal("canvas"),
  current_canvas_contract_sha256: contractDigest.nullable(), task_contract_sha256: contractDigest.nullable(), criteria,
  source_contracts: z.array(z.object({ task_contract_sha256: contractDigest, contract: TaskContract.optional(), criteria: criteria.optional() })),
  goal_assessment: assessment, submission_eligibility: eligibility, gaps: strings, truncated: z.boolean(),
  findings: z.array(z.object({
    finding_id: id, source_job_id: id, task_contract_sha256: contractDigest.nullable(),
    technical_status: z.enum(["pending", "confirmed", "refuted", "rework", "needs_human", "inconclusive", "unknown"]),
    research_admission: z.enum(["admitted_for_research", "blocked", "observation_only", "unassessed"]),
    goal_assessment: assessment, submission_eligibility: eligibility, gaps: strings,
  })),
  task_results: z.array(z.object({
    artifact_id: id, fact_id: z.string(), source_job_id: id, source_attempt_id: id.nullable(),
    kind: z.enum(["delivery", "negative_result", "blocked", "not_executed", "unknown"]),
    task_contract_sha256: contractDigest.nullable(), assessment, gaps: strings, limitations: strings,
  })).optional(),
  review_records: z.array(z.object({ artifact_id: id, gaps: strings.optional() })).optional(),
});

const criterionState = z.enum(["unbound", "satisfied", "contradicted", "conflict", "insufficient", "stale", "blocked"]);
const planAudit = z.object({
  source: PlanAuditSource, source_sha256: planDigest, updated_at: z.iso.datetime(), goal: z.string().nullable(),
  plan_sha256: planDigest.nullable(), completion: CompletionPolicy.nullable(), proposed_outcome: PlanResultOutcome.nullable(),
  proposed_termination_reason: z.string().nullable(), open_questions: strings, trim_reasons: strings,
  completion_assessment: z.literal("unknown"), evidence_gap: z.literal("overall_completion_authority_unavailable"),
  criteria: z.array(z.object({
    id: PlanCriterionId, text: z.string(), state: criterionState, truncated: z.boolean(),
    bindings: z.array(z.object({ binding: z.object({ binding_id: id, fact_id: id }), state: criterionState, reasons: strings })),
  })),
  tasks: z.array(z.object({
    task_id: PlanTask.shape.id, title: PlanTask.shape.title, expected_outputs: strings, depends_on: z.array(PlanTask.shape.id),
    retained_in_trimmed_plan: z.boolean(), proposed_input_refs: z.array(z.uuid()), proposed_execution: z.array(PlanTaskExecution),
    completion_assessment: z.literal("unknown"),
  })),
});
const auditData = z.object({
  v: z.literal(1), scope: z.literal("canvas_plan_audits"), truncated: z.boolean(), limit: z.int().positive(),
  entries: z.array(z.discriminatedUnion("availability", [
    z.object({ job_id: id, availability: z.enum(["absent", "invalid"]), audit: z.null() }),
    z.object({ job_id: id, availability: z.literal("available"), audit: planAudit }),
  ])).min(1),
});

export type ReviewSnapshot = z.infer<typeof nativeTaskReport>["summary_json"]["task_outcome"];

export function matchesProjection(json: string, review: ReviewSnapshot | null): boolean {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return false;
  }
  if (!review) {
    const audit = auditData.safeParse(value);
    return audit.success && audit.data.entries.length <= audit.data.limit;
  }
  const result = reviewData.safeParse(value);
  return result.success && result.data.goal_assessment === review.task_assessment &&
    result.data.submission_eligibility === review.submission_eligibility && result.data.task_contract_sha256 === review.task_contract_sha256;
}

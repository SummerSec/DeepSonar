import { normalizeTaskContract, normalizeTaskResultProposal, PlanAuditRecord, PlanV2 } from "@deepsonar/shared-types";
import { projectPlanGaps, type PlanGapReport } from "../../scheduler/src/domains/plan-protocol/gap-projection.js";
import { finalizeTaskReportMarkdown, type ReportInput } from "../../scheduler/src/report.js";
import { outcomeSarifProperties } from "../../scheduler/src/report-outcome-projection.js";
import { projectTaskOutcomeReport } from "../../scheduler/src/task-outcome-report.js";
import { taskContractDigest } from "../../scheduler/src/task-outcome-snapshot.js";

export function reportMetadata(input: Pick<ReportInput, "task_outcome">) {
  return {
    id: "r2097", status: "succeeded", report_job_id: "job", input_uri: "reports/c/v1/report-input.json",
    summary_json: { generated_at: "2027-01-01T00:00:00Z", asset_citations_recorded: true, task_outcome: outcomeSarifProperties(input.task_outcome) },
  } as const;
}

export function contractedReport(canvasContract = true) {
  const contract = normalizeTaskContract({
    schema_version: 1, template_id: "engineering", template_version: 1, objective: "核对交付记录与发布清单是否一致",
    targets: ["发布清单"], scope: ["本地合成记录"], evidence: ["交付记录"], acceptance: ["逐项核对差异"],
  });
  const review = projectTaskOutcomeReport({
    canvasId: "c", projectId: "p", canvasExists: true, canvasContract: canvasContract ? contract : null,
    sourceContracts: [contract], availableEvidenceRefs: [],
    findings: [{
      id: "record", job_id: "source", project_id: "p", canvas_id: "c", job_status: "succeeded", verify_status: "needs_human",
      agent_snapshot_json: { task_contract: contract }, raw_json: {}, extensions_json: {}, artifact_id: null,
      artifact_project_id: null, artifact_canvas_id: null, artifact_job_id: null, artifact_status: null,
      artifact_superseded_at: null, source_operation: null,
    }],
  });
  const result = normalizeTaskResultProposal({
    schema_version: 1, kind: "blocked", task_contract_sha256: taskContractDigest(contract), target: "发布清单",
    criterion_ids: ["objective"], method: "逐项核对", observed: "记录不完整", limitations: ["缺少原件"], evidence_refs: [],
  });
  review.task_results = [{
    artifact_id: "result", fact_id: "fact", source_job_id: "source", source_attempt_id: "attempt", kind: result.kind,
    task_contract_sha256: result.task_contract_sha256, assessment: "blocked", gaps: ["task_result_not_reviewable"], limitations: result.limitations,
  }];
  const raw = PlanV2.parse({
    v: 2, objective_id: "00000000-0000-4000-8000-000000002097", objective_revision: "1", route_revision: "1", goal: contract.objective,
    tasks: [{ id: "check", title: "核对发布清单和交付记录", role: "test", description: "逐项核对交付记录并保留差异",
      prompt: "对照合成发布清单逐条核对交付记录，保留差异并注明哪些记录尚未提供可核对的原件。", expected_outputs: ["差异清单"] }],
    completion: { mode: "explicit_result", description: "交付记录与差异均可核查", required_outputs: ["差异清单"] },
    budget: { max_tasks: 4, max_rounds: 3, max_no_progress_rounds: 1, max_parallel_tasks: 2 }, open_questions: ["保留 ``` 和 <img> 原文"],
  });
  const audit = PlanAuditRecord.parse({ v: 2, source: "submit_plan", raw, trimmed: raw, trim_reasons: [], result: null,
    termination_reason: null, updated_at: "2027-01-01T00:00:00Z" });
  const plan: PlanGapReport = { v: 1, scope: "canvas_plan_audits", entries: [projectPlanGaps("plan", { plan_protocol: audit })], truncated: false, limit: 32 };
  const finding = {
    id: "record", title: "缺少交付原件", profile: "general", verify_status: "needs_human", severity: null, category: null,
    tags: [], evidence_refs: [], scoring: null, location: null, summary: "风险仍待核对", final_verification_round: null,
    review_evidence: [], test_evidence: [], limitations: [], verification_policy: null,
  };
  const input: ReportInput = {
    task: { canvas_id: "c", project_id: "p", title: "技术证据保留在正文", goal: raw.goal, kind: "standard", effective_finding_protocol: null },
    task_outcome: review, plan_gaps: plan, knowledge_summary: { versions: 1, reads: 2, rated: 1 },
    statistics: { findings_total: 1, confirmed_count: 0, needs_human_count: 1, refuted_count: 0, inconclusive_count: 0, excluded_count: 0, confirmed_by_severity: {} },
    findings: [finding], needs_human_findings: [finding], confirmed_findings: [], refuted_findings: [], inconclusive_findings: [], excluded_findings: [],
    seed_findings: [], scope_and_coverage: {}, evidence: [],
    facts: [{ id: "count", title: "核对记录", verification_status: "verified", quantities: [{ value: 3, unit: "去重后的交付项目", basis: "发布清单的原始记录" }] }],
  };
  const { markdown } = finalizeTaskReportMarkdown(input, "", [{
    section: "technical_context", filename: "交付清单.txt", version: 1, scope_type: "project", bytes: 12,
    version_id: "00000000-0000-4000-8000-000000002098", content_sha256: "c".repeat(64),
  }]);
  return { input, markdown, review, plan, report: reportMetadata(input) };
}

export function emptyAuditReport() {
  const { input, plan } = contractedReport();
  const empty = { ...input, task_outcome: undefined, plan_gaps: { ...plan, entries: [] } };
  const { markdown } = finalizeTaskReportMarkdown(empty, "");
  // 当前模板总带空的「未证实」节。另造一份没有该附注的历史正文，单独验证文案投影。
  return { markdown: markdown.replace("## 未证实\n\n_无_\n", ""), report: reportMetadata(empty) };
}

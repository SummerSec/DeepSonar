import { createHash } from "node:crypto";
import {
  deriveTaskGoalCriteria,
  normalizeTaskResultProposal,
  normalizeTaskContract,
  taskResultContractIssues,
} from "@deepsonar/shared-types";
import type { sql } from "./db.js";
import { strictUnknownEffectConditionSql } from "./domains/job-attempt/effect-status-predicates.js";
import { CONTROL_INPUT_ERROR_CODES, ControlInputError } from "./control-input.js";
import { goalReviewDigest } from "./task-goal-review-source.js";
import { taskContractDigest } from "./task-outcome-snapshot.js";
import { loadGoalReviewEvidence } from "./task-goal-review-evidence.js";

const denied = (code: string): never => { throw new ControlInputError("invalid_payload", code, "artifact.task_result", { task_result: { code } }); };
/** 冻结契约由宿主在创建期写入；Agent 无权补契约，改 payload 或换 key 都不会成功。 */
const contractMissing = (): never => { throw new ControlInputError(
  CONTROL_INPUT_ERROR_CODES.taskResultContractMissing,
  "本 Job 的冻结快照没有 task_contract，平台不接收 artifact.task_result：契约由任务创建方在创建期冻结，Agent 无法通过修改 payload 或更换 Idempotency-Key 补齐。请改用普通 Fact 记录本次有界结果（含证据引用与限制），并按完成协议收口。",
  "artifact.task_result",
  { task_result: { code: "task_result_contract_missing" } },
); };
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function compactList(items: readonly string[], maxItems: number, maxChars: number): string {
  const joined = items.slice(0, maxItems).join(" / ");
  const suffix = items.length > maxItems ? `（共 ${items.length} 项）` : "";
  const text = `${joined}${suffix}`;
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function rejectContractMismatch(expectedDigest: string): never {
  throw new ControlInputError(
    "invalid_payload",
    `artifact.task_result.task_contract_sha256 与本 Job 冻结任务契约摘要不一致（task_result_contract_mismatch）。请原样使用冻结摘要 ${expectedDigest}，并用新的 Idempotency-Key 重新提交。`,
    "artifact.task_result.task_contract_sha256",
    {
      task_result: { code: "task_result_contract_mismatch" },
      expected: { task_contract_sha256: expectedDigest },
    },
  );
}

function rejectContractIssue(
  issue: string,
  contract: ReturnType<typeof normalizeTaskContract>,
  proposal: ReturnType<typeof normalizeTaskResultProposal>,
): never {
  if (issue === "task_result_scope_mismatch") {
    const targetMismatch = !contract.targets?.includes(proposal.target);
    const contractBaseline = contract.baseline ?? undefined;
    const baselineMismatch = contractBaseline !== proposal.baseline;
    const allowedTargets = compactList(contract.targets ?? [], 12, 200);
    const targetHint = `target 必须精确匹配冻结契约 targets 之一（${allowedTargets}）`;
    const baselineHint = contractBaseline === undefined
      ? "本 Job 冻结契约未声明 baseline，提交 artifact.task_result 时必须省略 baseline 字段（不要填写或猜测 baseline）"
      : `baseline 必须精确匹配冻结契约值「${contractBaseline}」`;
    const path = targetMismatch && !baselineMismatch
      ? "artifact.task_result.target"
      : !targetMismatch && baselineMismatch
        ? "artifact.task_result.baseline"
        : "artifact.task_result";
    const field = targetMismatch && !baselineMismatch
      ? "target"
      : !targetMismatch && baselineMismatch
        ? "baseline"
        : "target,baseline";
    const reason = targetMismatch && baselineMismatch
      ? `${targetHint}；同时${baselineHint}`
      : targetMismatch
        ? targetHint
        : baselineHint;
    const expected: Record<string, unknown> = {
      ...(targetMismatch ? { targets: allowedTargets } : {}),
      ...(baselineMismatch ? { baseline_required: contractBaseline !== undefined, baseline: contractBaseline ?? null } : {}),
    };
    throw new ControlInputError(
      "invalid_payload",
      `artifact.task_result 范围与冻结任务契约不匹配（task_result_scope_mismatch）：${reason}。修正后请使用新的 Idempotency-Key 重新提交。`,
      path,
      { task_result: { code: "task_result_scope_mismatch", field }, expected },
    );
  }
  if (issue === "goal_review_criterion_unknown") {
    const validText = compactList(deriveTaskGoalCriteria(contract).map((item) => item.id), 24, 200);
    throw new ControlInputError(
      "invalid_payload",
      `artifact.task_result.criterion_ids 包含冻结契约中不存在的判据 ID（goal_review_criterion_unknown）。请只使用冻结契约派生的判据 ID（${validText}），并用新的 Idempotency-Key 重新提交。`,
      "artifact.task_result.criterion_ids",
      {
        task_result: { code: "goal_review_criterion_unknown" },
        expected: { criterion_ids: validText },
      },
    );
  }
  return denied(issue);
}

/** A declaration is provenance, not a verdict. Existing event receipts own replay. */
export async function prepareTaskResult(db: typeof sql, job: Record<string, unknown>, attemptId: string | null, eventId: string | null, raw: unknown) {
  if (!attemptId || !eventId) return denied("task_result_execution_identity_missing");
  if (job.status !== "running" || typeof job.project_id !== "string" || typeof job.canvas_id !== "string") return denied("task_result_job_not_running_or_scoped");
  const proposal = normalizeTaskResultProposal(raw);
  const snapshot = object(job.agent_snapshot_json);
  if (!Object.hasOwn(snapshot, "task_contract")) return contractMissing();
  let contract;
  try { contract = normalizeTaskContract(snapshot.task_contract); }
  catch {
    throw new ControlInputError(CONTROL_INPUT_ERROR_CODES.taskResultContractInvalid,
      "本 Job 已冻结的 task_contract 不符合当前契约，当前 Agent 无权修改历史快照。停止提交任务声明，由任务创建方核对当前契约并创建有效的新任务。",
      "artifact.task_result", { task_result: { code: "task_result_contract_invalid" } });
  }
  const expectedDigest = taskContractDigest(contract);
  if (expectedDigest !== proposal.task_contract_sha256) rejectContractMismatch(expectedDigest);
  const contractIssues = taskResultContractIssues(contract, proposal);
  if (contractIssues.length) rejectContractIssue(contractIssues[0], contract, proposal);
  const jobId = String(job.id);
  const [attempt] = await db`SELECT a.status,latest.id AS latest_id,
    EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=${jobId} AND ${strictUnknownEffectConditionSql(db)}) AS unsafe_effect
    FROM job_attempts a JOIN LATERAL (SELECT id FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no DESC LIMIT 1) latest ON true
    WHERE a.id=${attemptId} AND a.job_id=${jobId}`;
  if (!attempt || attempt.status !== "active" || attempt.latest_id !== attemptId ||
    (attempt.unsafe_effect && ["delivery", "negative_result"].includes(proposal.kind))) denied("task_result_attempt_not_current_or_unsafe");
  const evidence = await loadGoalReviewEvidence(db, job.project_id, job.canvas_id, jobId, attemptId, proposal.evidence_refs, false);
  if (evidence.blockedReasons.length) denied(evidence.blockedReasons[0]);
  // Review conclusions are not raw execution evidence for another delivery.
  if (proposal.evidence_refs.length) {
    const forbidden = await db`SELECT a.id FROM artifacts a JOIN canvas_nodes n ON n.id=a.node_id
      WHERE n.id=ANY(${proposal.evidence_refs}::uuid[]) AND (a.kind IN ('task.goal_evaluation','task.result')
        OR a.extensions_json ? 'task_goal_review' OR a.extensions_json ? 'task_result') LIMIT 1`;
    if (forbidden.length) denied("task_result_evidence_is_evaluation_or_declaration");
  }
  const body = { schema_version: 1 as const, job_id: jobId, attempt_id: attemptId, proposal, evidence_bindings: evidence.bindings };
  return { artifactKey: `task-result:${jobId}:${createHash("sha256").update(eventId).digest("hex")}`,
    extension: { ...body, submission_sha256: goalReviewDigest(body) } };
}

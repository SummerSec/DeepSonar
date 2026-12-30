/**
 * 单项 Finding 报告免 LLM 沙箱确定性快速生成路径 + 任务报告去重冻结辅助模块（Target A-V1 / A-T3）。
 * - 复用既有确定性 Markdown 模板，默认对 `finding_report` 直出零模型开销报告；
 *   仅 `task_report` 或显式请求 `llm_polish=true` 时才拉起沙箱与 LLM；
 * - 严格遵守 Job 状态机（claimed → provisioning → running → succeeded via ingestEvent("done")）；
 * - 去除 `task_report` 冻结 `report-input.json` 中 `findings` 与 5 个分类桶的 2x 重复序列化，
 *   并在 `finalizeReportJob` 中无损还原（兼容历史已冻结快照）。
 */
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { sql } from "./db.js";
import { asSqlExecutor } from "./db-types.js";
import { asJsonRecord, asJsonRecordOrNull } from "./json-record.js";
import { ingestEvent } from "./core.js";
import { updateAttemptResource } from "./domains/job-attempt/index.js";
import { createSqlJobLifecycleApplication } from "./domains/job-lifecycle/application.js";
import { readFrozenReportInput } from "./report-input.js";
import { formatQuantityLine } from "./report-numeric-fidelity.js";
import { renderVulnologyReportLines } from "./vulnology-report-projection.js";
import type { FindingReportInput, ReportInput, ReportInputFinding } from "./report.js";

/** 确定性快速路径提交给 mark_job_done 的规范摘要哨兵（UTF-8 合法、非空且 >=8 字符）。 */
export const DETERMINISTIC_FINDING_REPORT_SUMMARY =
  "[deepsonar:deterministic_finding_report] 调度器已基于冻结 report-input.json 直出确定性单项报告（免 LLM 沙箱）。";

export type FindingReportMode = "deterministic" | "llm_polish";

export interface TaskReportFindingBuckets {
  confirmed: string[];
  needs_human: string[];
  refuted: string[];
  inconclusive: string[];
  excluded: string[];
  excluded_or_archived?: string[];
}

export type CompactFrozenTaskReportInput = Omit<
  ReportInput,
  "confirmed_findings" | "needs_human_findings" | "refuted_findings" | "inconclusive_findings" | "excluded_findings" | "excluded_or_archived_findings"
> & {
  finding_buckets: TaskReportFindingBuckets;
};

/** 解析 Finding 报告执行模式：显式 llm_polish 才走模型，其余一律走确定性快速路径。 */
export function resolveFindingReportMode(payload: unknown): FindingReportMode {
  const record = asJsonRecord(payload);
  return record.report_mode === "llm_polish" || record.llm_polish === true
    ? "llm_polish"
    : "deterministic";
}

/** 判断一个已抢占的 Job 是否走免 LLM 沙箱的确定性单 Finding 报告快速路径。 */
export function isDeterministicFindingReportJob(job: {
  type?: unknown;
  payload_json?: unknown;
}): boolean {
  if (String(job.type ?? "") !== "report") return false;
  const payload = asJsonRecord(job.payload_json);
  if (payload.kind !== "finding_report") return false;
  return resolveFindingReportMode(payload) === "deterministic";
}

/** 单项 Finding 确定性 Markdown 模板（从 report.ts 迁出以守住 2,000 行门禁）。 */
export function renderDeterministicFindingMarkdown(input: FindingReportInput): string {
  const f = input.finding;
  const lines = [
    `# [${f.severity ?? "未评分"}] ${f.title}`,
    "",
    `- Finding ID: \`${f.id}\``,
    `- Fingerprint: \`${f.fingerprint}\``,
    `- Project: ${input.project.name}`,
    `- Task: ${input.task.title}`,
    `- Verification: confirmed`,
    `- Profile: ${f.profile}`,
    `- Category: ${f.category ?? "uncategorized"}`,
    `- Report version: ${input.report_version}`,
  ];
  if (f.scoring) {
    lines.push(`- Scoring: ${String(f.scoring.standard)} ${String(f.scoring.version)} · ${String(f.scoring.base_score ?? "unsupported")}`);
    lines.push(`- Vector: \`${String(f.scoring.vector ?? "unknown")}\``);
  }
  if (f.location) lines.push(`- Location: \`${f.location}\``);
  lines.push("", "## Summary", "", f.summary || "No summary was recorded.");
  if ((f.quantities ?? []).length > 0) {
    lines.push("", "## Quantities", "");
    for (const quantity of f.quantities ?? []) {
      lines.push(`- ${formatQuantityLine(quantity)}`);
    }
  }
  lines.push("", "## Verification", "");
  for (const round of input.verification_rounds) {
    lines.push(`- Round ${round.attempt}: ${round.final_outcome ?? round.status}${round.summary ? ` - ${round.summary}` : ""}`);
  }
  lines.push("", "## Evidence snapshot", "", `- Review evidence: ${input.evidence.review.length}`);
  lines.push(`- Test evidence: ${input.evidence.test.length}`);
  if (input.input_truncated) {
    lines.push(`- Input truncated to ${input.input_budget_chars} characters`);
    lines.push(`- Omitted: review=${input.evidence.omitted.review}, test=${input.evidence.omitted.test}, rounds=${input.evidence.omitted.rounds}`);
  }
  if (input.limitations.length > 0) lines.push(`- Limitations: ${input.limitations.join(", ")}`);
  if (Object.keys(f.details).length > 0) {
    lines.push("", "## Structured details", "", "```json", JSON.stringify(f.details, null, 2), "```");
  }
  const vulnologyLines = renderVulnologyReportLines(f.formal_verification);
  if (vulnologyLines.length > 0) lines.push("", ...vulnologyLines);
  lines.push("", "---", `_Frozen at ${input.frozen_at}; this report does not change Finding state._`);
  return lines.join("\n");
}

/**
 * 去除任务报告冻结 JSON 中的 2x 重复 Finding 序列化：
 * 保留唯一权威 `findings` 数组，五个状态分类改为按 ID 引用的 `finding_buckets`。
 */
export function compactTaskReportInputForFreeze(input: ReportInput): CompactFrozenTaskReportInput {
  const byId = new Map<string, ReportInputFinding>();
  const canonicalFindings: ReportInputFinding[] = [];
  const register = (item: ReportInputFinding) => {
    if (!item?.id || byId.has(item.id)) return;
    byId.set(item.id, item);
    canonicalFindings.push(item);
  };
  for (const item of input.findings) register(item);
  for (const bucket of [
    input.confirmed_findings,
    input.needs_human_findings,
    input.refuted_findings,
    input.inconclusive_findings,
    input.excluded_findings,
    input.excluded_or_archived_findings ?? [],
  ]) {
    for (const item of bucket) register(item);
  }
  const {
    confirmed_findings,
    needs_human_findings,
    refuted_findings,
    inconclusive_findings,
    excluded_findings,
    excluded_or_archived_findings,
    ...rest
  } = input;
  return {
    ...rest,
    findings: canonicalFindings,
    finding_buckets: {
      confirmed: confirmed_findings.map((item) => item.id),
      needs_human: needs_human_findings.map((item) => item.id),
      refuted: refuted_findings.map((item) => item.id),
      inconclusive: inconclusive_findings.map((item) => item.id),
      excluded: excluded_findings.map((item) => item.id),
      excluded_or_archived: (excluded_or_archived_findings ?? refuted_findings).map((item) => item.id),
    },
  };
}

/**
 * 从冻结 JSON 无损还原 `ReportInput`（供 `finalizeReportJob` 生成 Markdown 与 SARIF）：
 * - 新版去重格式：按 `finding_buckets` 从 `findings` O(1) 映射还原五个分类数组；
 * - 历史已冻结格式（不可变历史事实）：已有数组原样保留。
 */
export function hydrateTaskReportInput(raw: Record<string, unknown>): ReportInput {
  const findings = Array.isArray(raw.findings) ? (raw.findings as ReportInputFinding[]) : [];
  const buckets = asJsonRecordOrNull(raw.finding_buckets) as Partial<TaskReportFindingBuckets> | null;
  if (!buckets) {
    return raw as unknown as ReportInput;
  }
  const byId = new Map<string, ReportInputFinding>(findings.map((item) => [item.id, item]));
  const pick = (ids: unknown): ReportInputFinding[] =>
    Array.isArray(ids)
      ? ids
          .filter((id): id is string => typeof id === "string")
          .map((id) => byId.get(id))
          .filter((item): item is ReportInputFinding => item !== undefined)
      : [];
  const { finding_buckets: _buckets, ...rest } = raw;
  return {
    ...(rest as unknown as Omit<
      ReportInput,
      "confirmed_findings" | "needs_human_findings" | "refuted_findings" | "inconclusive_findings" | "excluded_findings"
    >),
    findings,
    confirmed_findings: pick(buckets.confirmed),
    needs_human_findings: pick(buckets.needs_human),
    refuted_findings: pick(buckets.refuted),
    inconclusive_findings: pick(buckets.inconclusive),
    excluded_findings: pick(buckets.excluded),
    excluded_or_archived_findings: buckets.excluded_or_archived
      ? pick(buckets.excluded_or_archived)
      : pick(buckets.refuted),
  };
}

async function enterDeterministicFindingReportRunning(
  jobId: string,
  attemptId: string,
): Promise<boolean> {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + config.timeouts.leaseTtlSec * 1000);
  return sql.begin(async (txRaw) => {
    const tx = asSqlExecutor(txRaw);
    const [active] = await tx`
      SELECT j.id
      FROM jobs j
      JOIN job_attempts a ON a.job_id = j.id
      WHERE j.id = ${jobId}
        AND j.status = 'claimed'
        AND a.id = ${attemptId}
        AND a.status = 'active'
        AND NOT a.cancel_requested
      FOR UPDATE OF j, a`;
    if (!active) return false;
    const lifecycle = createSqlJobLifecycleApplication(tx);
    const provisioned = await lifecycle.transitionJob(jobId, "provisioning");
    if (!provisioned) return false;
    const updatedAttempt = await updateAttemptResource(tx, attemptId, {
      sandboxId: null,
      phase: "provisioned",
    });
    if (!updatedAttempt) return false;
    const running = await lifecycle.transitionJob(jobId, "running", {
      started_at: now,
      lease_expires_at: leaseExpiresAt,
    });
    return Boolean(running);
  });
}

/**
 * 在 Scheduler 进程内直接执行确定性单 Finding 报告 Job：
 * - 不申请 Gateway 请求配额、不拉起沙箱容器、不调用模型；
 * - 严格按 `claimed → provisioning → running → succeeded`（via `ingestEvent("done", attemptId)`）收口。
 */
export async function executeDeterministicFindingReportJob(
  job: Record<string, unknown>,
  attemptId: string,
  deps?: {
    enterRunning?: (jobId: string, attemptId: string) => Promise<boolean>;
    readInput?: (job: Record<string, unknown>) => Buffer;
    ingestDone?: (jobId: string, summary: string, attemptId: string) => Promise<unknown>;
  },
): Promise<{ settled: boolean; findingId: string | null }> {
  const jobId = String(job.id);
  const entered = await (deps?.enterRunning ?? enterDeterministicFindingReportRunning)(jobId, attemptId);
  if (!entered) {
    return { settled: false, findingId: job.finding_id ? String(job.finding_id) : null };
  }

  // 核对冻结输入完整性与身份，确保与 LLM 路径共享同一不可变输入边界。
  const inputBytes = (deps?.readInput ?? ((record) => readFrozenReportInput(record)))(job);
  const parsed = JSON.parse(inputBytes.toString("utf8")) as FindingReportInput;
  if (parsed.scope !== "finding" || !parsed.finding?.id) {
    throw new Error(`deterministic finding report ${jobId} has invalid frozen input`);
  }

  if (deps?.ingestDone) {
    await deps.ingestDone(jobId, DETERMINISTIC_FINDING_REPORT_SUMMARY, attemptId);
  } else {
    await ingestEvent(
      jobId,
      {
        v: 1,
        event_id: randomUUID(),
        type: "done",
        payload: {
          summary: DETERMINISTIC_FINDING_REPORT_SUMMARY,
        },
      },
      attemptId,
    );
  }
  return { settled: true, findingId: parsed.finding.id };
}

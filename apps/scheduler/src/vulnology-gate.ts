/**
 * DeepSonar 调度器 Verify 与 DeepSonar-Vulnology 形式化验证内核的桥接门禁。
 * - 试用阶段默认观察兼容模式（`DEEPSONAR_VULNOLOGY_ENABLED=true`, `DEEPSONAR_VULNOLOGY_ENFORCE=false`）：
 *   与原有 `fact_first` 流程并行兼容，始终记录 `deduction_proved`、`independent_evidence_bound`、`sources_anchored`、
 *   `formal_verified`、`failed_gates` 与 `correction_hint` 供 Agent 查看，不阻断收口。
 * - 显式开启 `DEEPSONAR_VULNOLOGY_ENFORCE=true` 后切入硬门阻断；未提交 `vulnology` 块时按 `requireRequest` / `requireForProfiles` 决定放行或阻断。
 * - 绝不伪造布尔前提，也不接受 maker 自证或修订版失配的证据计为 `formal_verified`：
 *   仅来自独立成功、支持当前 Finding 且修订版匹配的 Fact 的请求才可计入 `formal_verified`；
 *   来自 `finding.raw_json.vulnology` 的创建方提交仅作只读候选推导检查。
 */
import { VulnologyEvidenceRequest } from "@deepsonar/shared-types";
import { config } from "./config.js";
import { inc, observe } from "./metrics.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import {
  VulnologyServeClient,
  type VulnologyRequest,
  type VulnologyResponse,
} from "./vulnology-client.js";

export type VulnologyGateStatus =
  | "disabled"
  | "skipped_no_request"
  | "proved"
  | "safe"
  | "rejected"
  | "unavailable";

export type VulnologyRequestSource = "independent_fact" | "maker_finding_candidate" | "none";

export type VulnologyGateAudit = {
  status: VulnologyGateStatus;
  mode: "advisory" | "enforce";
  /** Lean 4 内核是否基于提交前提完成形式化推导（不单独代表源证据成立）。 */
  deduction_proved: boolean;
  /** 请求是否绑定到独立成功、支持当前 Finding 且修订版匹配的 Fact。 */
  independent_evidence_bound: boolean;
  /** Lean 4 是否完成至少一处源码区间 SHA-256 核验。 */
  sources_anchored: boolean;
  /** 仅当 `deduction_proved && independent_evidence_bound` 同时成立时为 true。 */
  formal_verified: boolean;
  enforced: boolean;
  blocking: boolean;
  request_source: VulnologyRequestSource;
  source_fact_id: string | null;
  subject_revision: string | null;
  rule: string | null;
  verdict: string | null;
  reportable: boolean | null;
  claim_state: string | null;
  lifted_parents: string[];
  failed_gates: string[];
  axioms: string[];
  verified_sources: VulnologyResponse["verified_sources"];
  elapsed_ms: number | null;
  error: string | null;
  reason: string | null;
  correction_hint: string | null;
};

export type VulnologyGateOptions = {
  enabled?: boolean;
  enforce?: boolean;
  requireRequest?: boolean;
  requireForProfiles?: readonly string[];
  findingProfile?: string | null;
  subjectRevision?: string | null;
  originJobId?: string | null;
  qualifiedFactIds?: readonly string[];
  bin?: string;
  baseDir?: string;
  oleanDir?: string;
  timeoutMs?: number;
  client?: Pick<VulnologyServeClient, "verify">;
};

type ProvenanceRejection = {
  gate: string;
  rule: string | null;
  source_fact_id: string | null;
  error: string;
};

type ResolvedVulnologyCandidate = {
  request: VulnologyRequest | null;
  request_source: VulnologyRequestSource;
  independent_evidence_bound: boolean;
  source_fact_id: string | null;
  subject_revision: string | null;
  provenance_rejection: ProvenanceRejection | null;
};

let sharedClient: VulnologyServeClient | null = null;
let sharedClientKey = "";

function getSharedClient(opts: VulnologyGateOptions): Pick<VulnologyServeClient, "verify"> {
  if (opts.client) return opts.client;
  const bin = (opts.bin ?? config.vulnology.bin).trim();
  const baseDir = (opts.baseDir ?? config.vulnology.baseDir).trim();
  const oleanDir = (opts.oleanDir ?? config.vulnology.oleanDir).trim();
  const timeoutMs = opts.timeoutMs ?? config.vulnology.timeoutMs;
  const key = `${bin}|${baseDir}|${oleanDir}|${timeoutMs}`;
  if (!sharedClient || sharedClientKey !== key) {
    sharedClient?.dispose();
    sharedClient = new VulnologyServeClient({ bin, baseDir, oleanDir, timeoutMs });
    sharedClientKey = key;
  }
  return sharedClient;
}

export function disposeSharedVulnologyClient(): void {
  sharedClient?.dispose();
  sharedClient = null;
  sharedClientKey = "";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 按共享严格有界契约解析单个显式提交的 vulnology 请求对象；不伪造缺失前提。 */
export function parseVulnologyRequest(raw: unknown): VulnologyRequest | null {
  const parsed = VulnologyEvidenceRequest.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const rule = data.rule?.trim() || "";
  const cwe = data.cwe?.trim() || "";
  return {
    ...(rule ? { rule } : {}),
    ...(cwe ? { cwe } : {}),
    ...(data.expect ? { expect: data.expect } : {}),
    ...(data.sources ? { sources: data.sources } : {}),
    evidence: data.evidence,
  };
}

function extractRowVulnologyRequest(row: Record<string, unknown>): VulnologyRequest | null {
  const direct = parseVulnologyRequest(row.vulnology);
  if (direct) return direct;
  if (isObject(row.verification)) {
    const nested = parseVulnologyRequest(row.verification.vulnology);
    if (nested) return nested;
  }
  const body = row.body_json ?? row.body;
  if (isObject(body)) {
    const fromBody = parseVulnologyRequest(body.vulnology);
    if (fromBody) return fromBody;
    if (isObject(body.verification)) {
      const fromV = parseVulnologyRequest(body.verification.vulnology);
      if (fromV) return fromV;
    }
  }
  return null;
}

/** 解析并校验 vulnology 请求的来源独立性、Finding 归属与修订版绑定。 */
export function resolveVulnologyCandidate(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
  opts: Pick<VulnologyGateOptions, "subjectRevision" | "originJobId" | "qualifiedFactIds"> = {},
): ResolvedVulnologyCandidate {
  const findingId = nonEmptyText(finding.id);
  const expectedRevision = nonEmptyText(opts.subjectRevision) || nonEmptyText(finding.subject_revision);
  const originJobId = nonEmptyText(opts.originJobId) || nonEmptyText(finding.job_id);
  const qualifiedIds =
    opts.qualifiedFactIds && opts.qualifiedFactIds.length > 0
      ? new Set(opts.qualifiedFactIds.map((id) => id.trim()).filter(Boolean))
      : null;

  const rejectionState: { first: ProvenanceRejection | null } = { first: null };
  const recordRejection = (
    gate: string,
    request: VulnologyRequest,
    factId: string | null,
    error: string,
  ) => {
    if (!rejectionState.first) {
      rejectionState.first = {
        gate,
        rule: request.rule ?? request.cwe ?? null,
        source_fact_id: factId,
        error,
      };
    }
  };

  for (const row of rows) {
    const request = extractRowVulnologyRequest(row);
    if (!request) continue;
    const factId = nonEmptyText(row.node_id) || null;
    const rowJobId = nonEmptyText(row.source_job_id) || nonEmptyText(row.job_id);
    if (originJobId && (!rowJobId || rowJobId === originJobId)) {
      recordRejection(
        "Vulnology.self_attestation_rejected",
        request,
        factId,
        "提交 vulnology 的 Fact 缺少独立来源或与 Finding 创建 Job 相同，禁止自证",
      );
      continue;
    }
    const rowFindingId = nonEmptyText(row.finding_id);
    if (findingId && rowFindingId && rowFindingId !== findingId) {
      recordRejection(
        "Vulnology.finding_id_mismatch",
        request,
        factId,
        `Fact 绑定的 finding_id（${rowFindingId}）与当前 Finding（${findingId}）不一致`,
      );
      continue;
    }
    const rowJobStatus = nonEmptyText(row.job_status);
    if (rowJobStatus && rowJobStatus !== "succeeded") {
      recordRejection(
        "Vulnology.source_job_not_succeeded",
        request,
        factId,
        `提交 vulnology 的来源 Job 状态为 ${rowJobStatus}，非已成功终态`,
      );
      continue;
    }
    const rowOutcome = nonEmptyText(row.outcome);
    if (rowOutcome && rowOutcome !== "supports") {
      recordRejection(
        "Vulnology.non_supporting_fact",
        request,
        factId,
        `仅支持当前 Finding（outcome="supports"）的独立 Fact 可作为形式化证据来源`,
      );
      continue;
    }
    if (qualifiedIds && factId && !qualifiedIds.has(factId)) {
      recordRejection(
        "Vulnology.unqualified_fact",
        request,
        factId,
        `Fact ${factId} 未被当前 fact_first 确认门采纳`,
      );
      continue;
    }
    const rowRevision = nonEmptyText(row.subject_revision);
    if (expectedRevision && rowRevision !== expectedRevision) {
      recordRejection(
        "Vulnology.subject_revision_mismatch",
        request,
        factId,
        `Fact 的 subject_revision（${rowRevision || "缺失"}）与当前 Finding 修订版（${expectedRevision}）不一致`,
      );
      continue;
    }
    return {
      request,
      request_source: "independent_fact",
      independent_evidence_bound: true,
      source_fact_id: factId,
      subject_revision: rowRevision || expectedRevision || null,
      provenance_rejection: null,
    };
  }

  if (rejectionState.first) {
    return {
      request: null,
      request_source: "none",
      independent_evidence_bound: false,
      source_fact_id: rejectionState.first.source_fact_id,
      subject_revision: expectedRevision || null,
      provenance_rejection: rejectionState.first,
    };
  }

  const rawJson = isObject(finding.raw_json) ? finding.raw_json : null;
  if (rawJson) {
    const fromRaw = parseVulnologyRequest(rawJson.vulnology ?? rawJson.formal_proof);
    if (fromRaw) {
      return {
        request: fromRaw,
        request_source: "maker_finding_candidate",
        independent_evidence_bound: false,
        source_fact_id: null,
        subject_revision: expectedRevision || null,
        provenance_rejection: null,
      };
    }
  }

  return {
    request: null,
    request_source: "none",
    independent_evidence_bound: false,
    source_fact_id: null,
    subject_revision: expectedRevision || null,
    provenance_rejection: null,
  };
}

/** 按优先级从支持证据 Fact 或 Finding `raw_json` 中提取显式 `vulnology` 请求。 */
export function extractVulnologyRequest(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
  opts: Pick<VulnologyGateOptions, "subjectRevision" | "originJobId" | "qualifiedFactIds"> = {},
): VulnologyRequest | null {
  return resolveVulnologyCandidate(finding, rows, opts).request;
}

function emptyAudit(
  status: VulnologyGateStatus,
  enforced: boolean,
  blocking: boolean,
  error: string | null = null,
  failedGates: string[] = [],
  reason: string | null = null,
  correctionHint: string | null = null,
  meta: {
    request_source?: VulnologyRequestSource;
    source_fact_id?: string | null;
    subject_revision?: string | null;
    rule?: string | null;
  } = {},
): VulnologyGateAudit {
  return {
    status,
    mode: enforced ? "enforce" : "advisory",
    deduction_proved: false,
    independent_evidence_bound: false,
    sources_anchored: false,
    formal_verified: false,
    enforced,
    blocking,
    request_source: meta.request_source ?? "none",
    source_fact_id: meta.source_fact_id ?? null,
    subject_revision: meta.subject_revision ?? null,
    rule: meta.rule ?? null,
    verdict: null,
    reportable: null,
    claim_state: null,
    lifted_parents: [],
    failed_gates: failedGates,
    axioms: [],
    verified_sources: [],
    elapsed_ms: null,
    error,
    reason,
    correction_hint: correctionHint,
  };
}

/** 构造面向 Agent 与 Hub 的简明未通过原因说明。 */
export function formatVulnologyFailureReason(
  status: VulnologyGateStatus,
  failedGates: readonly string[],
  rule: string | null,
  error: string | null,
): string | null {
  if (status === "disabled" || status === "proved") return null;
  if (status === "skipped_no_request") {
    return "未提交结构化 vulnology 证据块，未执行 Lean 4 形式化验证";
  }
  if (status === "unavailable") {
    return `Lean 4 形式化验证器暂不可用：${error ?? "进程异常"}`;
  }
  if (status === "safe") {
    return `Lean 4 内核判定规则 ${rule ?? "unknown"} 结果为 safe（非漏洞状态），未通过漏洞成立证明`;
  }
  if (failedGates.includes("Vulnology.independent_evidence_required")) {
    return `规则 ${rule ?? "unknown"} 仅基于 Finding 创建方自报候选完成推导，缺少独立复核 Fact 绑定，不得计为形式化证成`;
  }
  const gatesPart = failedGates.length > 0 ? `未通过门禁 [${failedGates.join(", ")}]` : "证明前提不满足";
  return `Lean 4 内核拒绝规则 ${rule ?? "unknown"}：${gatesPart}${error ? `（${error}）` : ""}`;
}

/** 提取写入 Hub 唤醒事件（confirmed_finding / verify_rework）的精简形式化验证摘要。 */
export function hubVulnologySummary(
  vulnology: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!vulnology) return undefined;
  return {
    deduction_proved: vulnology.deduction_proved === true,
    independent_evidence_bound: vulnology.independent_evidence_bound === true,
    sources_anchored: vulnology.sources_anchored === true,
    formal_verified: vulnology.formal_verified === true,
    mode: vulnology.mode ?? "advisory",
    status: vulnology.status ?? "unknown",
    blocking: vulnology.blocking === true,
    request_source: vulnology.request_source ?? "none",
    source_fact_id: vulnology.source_fact_id ?? null,
    subject_revision: vulnology.subject_revision ?? null,
    rule: vulnology.rule ?? null,
    verdict: vulnology.verdict ?? null,
    failed_gates: Array.isArray(vulnology.failed_gates) ? vulnology.failed_gates : [],
    reason: vulnology.reason ?? null,
    correction_hint: vulnology.correction_hint ?? null,
  };
}

/**
 * 为可修正的内核拒绝生成面向 Agent 的明确修改指引（遵循 DeepSonar 平台 API 可修正拒绝原则）。
 * 平台侧验证器故障（unavailable）明确区分，不要求 Agent 盲目重试。
 */
export function formatVulnologyCorrectionHint(
  status: VulnologyGateStatus,
  failedGates: readonly string[],
  rule: string | null,
  error: string | null,
): string | null {
  if (status === "disabled" || status === "proved") return null;
  if (status === "skipped_no_request") {
    return (
      "缺少结构化 vulnology 证据块：请在独立复核 Fact 的 emit_fact.verification.vulnology（对应 body_json.verification.vulnology / body_json.vulnology）中补充 " +
      '{"rule":"finding.gate"|"severity.matrix"|"CWE-xxx","evidence":{...}}（可参考 DeepSonar-Skills/shared/finding-schema.md），然后重新提交验证。'
    );
  }
  if (status === "unavailable") {
    return `平台侧 Lean 4 验证器暂不可用（${error ?? "进程异常"}），属平台故障而非证据格式错误；保留现有进展，由平台排查 DEEPSONAR_VULNOLOGY_BIN 环境后恢复。`;
  }
  if (failedGates.includes("Vulnology.independent_evidence_required")) {
    return "Finding 创建方提交的 emit_finding.vulnology 仅作只读候选，不能替代独立核验；请由独立 review/test Job 在匹配当前 subject_revision 的 emit_fact.verification.vulnology 中提交核实后的证据前提与源码锚定。";
  }
  if (failedGates.includes("Vulnology.subject_revision_mismatch")) {
    return `vulnology 证据所属 Fact 的 subject_revision 与当前 Finding 修订版不匹配（${error ?? "版本不符"}）；请在当前修订版下由独立 review/test 重新核验并提交 emit_fact.verification.vulnology。`;
  }
  if (
    failedGates.includes("Vulnology.self_attestation_rejected") ||
    failedGates.includes("Vulnology.finding_id_mismatch") ||
    failedGates.includes("Vulnology.unqualified_fact") ||
    failedGates.includes("Vulnology.non_supporting_fact") ||
    failedGates.includes("Vulnology.source_job_not_succeeded")
  ) {
    return `vulnology 来源绑定校验未通过（${error ?? failedGates.join(", ")}）；须由与创建方不同的独立成功 Job 提交支持当前 Finding 的 Fact 并附带 emit_fact.verification.vulnology。`;
  }
  if (failedGates.includes("Witness.cannot_prove_safety_from_single_trace")) {
    return `规则 ${rule ?? "witness"} 为执行轨迹见证模式，不得传入 expect="safe"；请改传触发违规的完整事件序列（expect="vulnerable"），或按业务事实收口。`;
  }
  if (failedGates.includes("SourceBinding.verification_failed")) {
    return `源码绑定核验失败（${error ?? "路径/符号链接/SHA-256 异常"}）；请核对 sources 中相对路径、字节区间与真实文件 SHA-256 后重新提交。`;
  }
  if (failedGates.includes("AiAgent.A7_reaches_server_exec_sink_must_route_to_rce")) {
    return "命中 DeepSonar-Skills A7 边界（到达服务端执行 sink）：请将主类型改为 mech.rce 并补充执行通路证据后重新提交。";
  }
  if (failedGates.length > 0) {
    return `Lean 4 内核拒绝规则 ${rule ?? "unknown"}，未通过门禁：${failedGates.join(", ")}。请核实对应前提并补充真实证据（或按门禁降档/改分类），严禁伪造布尔值，修正后重新提交。`;
  }
  return `Lean 4 内核拒绝规则 ${rule ?? "unknown"}（${error ?? status}）；请按规则结构补齐或修正 evidence 字段后重新提交。`;
}

export function profileRequiresVulnology(
  findingProfile: string | null | undefined,
  requireRequest: boolean,
  requireForProfiles: readonly string[],
): boolean {
  if (requireRequest) return true;
  const normalized = (findingProfile ?? "").trim();
  return Boolean(normalized && requireForProfiles.includes(normalized));
}

function recordVulnologyMetric(audit: VulnologyGateAudit): VulnologyGateAudit {
  if (audit.status === "disabled") return audit;
  inc("deepsonar_vulnology_verifications_total", {
    mode: audit.mode,
    status: audit.status,
    blocking: audit.blocking ? "true" : "false",
  });
  if (audit.status === "unavailable") {
    inc("deepsonar_vulnology_platform_unavailable_total");
  }
  if (typeof audit.elapsed_ms === "number" && Number.isFinite(audit.elapsed_ms) && audit.elapsed_ms >= 0) {
    observe("deepsonar_vulnology_duration_seconds", audit.elapsed_ms / 1000, {
      status: audit.status,
    });
  }
  return audit;
}

/** 调用常驻 Lean 4 内核执行形式化核验并生成结构化审计记录。 */
export async function evaluateVulnologyGate(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
  opts: VulnologyGateOptions = {},
): Promise<VulnologyGateAudit> {
  const enabled = opts.enabled ?? config.vulnology.enabled;
  const enforced = opts.enforce ?? config.vulnology.enforce;
  const profile = opts.findingProfile ?? (typeof finding.profile === "string" ? finding.profile : null);
  const mustHaveRequest = profileRequiresVulnology(
    profile,
    opts.requireRequest ?? config.vulnology.requireRequest,
    opts.requireForProfiles ?? config.vulnology.requireForProfiles,
  );
  if (!enabled) {
    return emptyAudit("disabled", enforced, false);
  }
  const candidate = resolveVulnologyCandidate(finding, rows, opts);
  if (candidate.provenance_rejection) {
    const rej = candidate.provenance_rejection;
    const failedGates = [rej.gate];
    return recordVulnologyMetric(
      emptyAudit(
        "rejected",
        enforced,
        enforced,
        rej.error,
        failedGates,
        formatVulnologyFailureReason("rejected", failedGates, rej.rule, rej.error),
        formatVulnologyCorrectionHint("rejected", failedGates, rej.rule, rej.error),
        {
          request_source: "none",
          source_fact_id: rej.source_fact_id,
          subject_revision: candidate.subject_revision,
          rule: rej.rule,
        },
      ),
    );
  }
  const request = candidate.request;
  if (!request) {
    const missingBlocks = enforced && mustHaveRequest;
    const reason = formatVulnologyFailureReason("skipped_no_request", ["Vulnology.request_missing"], null, null);
    return recordVulnologyMetric(
      emptyAudit(
        "skipped_no_request",
        enforced,
        missingBlocks,
        missingBlocks ? "缺少结构化 vulnology 形式化证据请求" : null,
        missingBlocks ? ["Vulnology.request_missing"] : [],
        reason,
        formatVulnologyCorrectionHint("skipped_no_request", ["Vulnology.request_missing"], null, null),
        {
          request_source: "none",
          source_fact_id: null,
          subject_revision: candidate.subject_revision,
        },
      ),
    );
  }
  const startedAt = Date.now();
  try {
    const client = getSharedClient(opts);
    const resp = await client.verify(request, opts.timeoutMs ?? config.vulnology.timeoutMs);
    const deductionProved = resp.verdict === "proved";
    const independentBound = candidate.independent_evidence_bound;
    const verifiedSources = Array.isArray(resp.verified_sources) ? resp.verified_sources : [];
    const sourcesAnchored = verifiedSources.length > 0;
    const formalVerified = deductionProved && independentBound;
    const rawFailedGates = Array.isArray(resp.failed_gates) ? resp.failed_gates : [];
    const failedGates =
      deductionProved && !independentBound
        ? Array.from(new Set([...rawFailedGates, "Vulnology.independent_evidence_required"]))
        : rawFailedGates;
    const status: VulnologyGateStatus = formalVerified
      ? "proved"
      : resp.verdict === "safe"
        ? "safe"
        : "rejected";
    const rule = resp.rule ?? request.rule ?? request.cwe ?? null;
    const errMsg =
      deductionProved && !independentBound
        ? "Finding 创建方自报候选缺少独立复核 Fact 绑定，不能计为形式化证成"
        : (resp.error ?? null);
    const elapsedMs = typeof resp.elapsed_ms === "number" ? resp.elapsed_ms : Math.max(0, Date.now() - startedAt);
    return recordVulnologyMetric({
      status,
      mode: enforced ? "enforce" : "advisory",
      deduction_proved: deductionProved,
      independent_evidence_bound: independentBound,
      sources_anchored: sourcesAnchored,
      formal_verified: formalVerified,
      enforced,
      blocking: enforced && !formalVerified,
      request_source: candidate.request_source,
      source_fact_id: candidate.source_fact_id,
      subject_revision: candidate.subject_revision,
      rule,
      verdict: resp.verdict,
      reportable: typeof resp.reportable === "boolean" ? resp.reportable : null,
      claim_state: typeof resp.claim_state === "string" ? resp.claim_state : null,
      lifted_parents: Array.isArray(resp.lifted_parents) ? resp.lifted_parents : [],
      failed_gates: failedGates,
      axioms: Array.isArray(resp.axioms) ? resp.axioms : [],
      verified_sources: verifiedSources,
      elapsed_ms: elapsedMs,
      error: errMsg,
      reason: formalVerified ? null : formatVulnologyFailureReason(status, failedGates, rule, errMsg),
      correction_hint: formalVerified ? null : formatVulnologyCorrectionHint(status, failedGates, rule, errMsg),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const rule = request.rule ?? request.cwe ?? null;
    const audit = emptyAudit(
      "unavailable",
      enforced,
      enforced,
      msg,
      ["Vulnology.verifier_unavailable"],
      formatVulnologyFailureReason("unavailable", ["Vulnology.verifier_unavailable"], rule, msg),
      formatVulnologyCorrectionHint("unavailable", ["Vulnology.verifier_unavailable"], rule, msg),
      {
        request_source: candidate.request_source,
        source_fact_id: candidate.source_fact_id,
        subject_revision: candidate.subject_revision,
        rule,
      },
    );
    audit.elapsed_ms = Math.max(0, Date.now() - startedAt);
    return recordVulnologyMetric(audit);
  }
}

/**
 * 在 Verify 确认主路径（`strategy.ok === true`）挂载形式化验证结果。
 * `enforce=false` 时仅记录审计产物；`enforce=true` 且核验未通过时阻断确认并回传精确失败门禁。
 */
export async function applyVulnologyGateToConfirm(
  finding: Record<string, unknown>,
  evidence: {
    review: Array<Record<string, unknown>>;
    test: Array<Record<string, unknown>>;
    facts?: unknown[];
    vulnology?: Record<string, unknown>;
  },
  gate: FactFirstGateResult,
  strategy: VerificationStrategyDecision,
  opts: VulnologyGateOptions = {},
): Promise<VulnologyGateAudit> {
  if (!strategy.ok) {
    return emptyAudit("disabled", opts.enforce ?? config.vulnology.enforce, false);
  }
  const rows = [
    ...(Array.isArray(evidence.facts) ? (evidence.facts as Record<string, unknown>[]) : []),
    ...evidence.review,
    ...evidence.test,
  ];
  const audit = await evaluateVulnologyGate(finding, rows, {
    ...opts,
    qualifiedFactIds: opts.qualifiedFactIds ?? gate.used_fact_ids,
  });
  if (audit.status === "disabled") return audit;

  evidence.vulnology = audit as unknown as Record<string, unknown>;
  const markers =
    audit.failed_gates.length > 0
      ? audit.failed_gates.map((g) => `vulnology:${g}`)
      : [`vulnology:${audit.status}`];
  if (audit.blocking) {
    strategy.ok = false;
    strategy.result = "insufficient";
    strategy.confirm_reason = null;
    strategy.required_missing = Array.from(new Set([...strategy.required_missing, ...markers]));
    strategy.reasons = Array.from(
      new Set([
        ...strategy.reasons,
        ...markers,
        ...(audit.reason ? [`vulnology_reason:${audit.reason}`] : []),
        ...(audit.correction_hint ? [`vulnology_hint:${audit.correction_hint}`] : []),
        ...(audit.error ? [`vulnology_error:${audit.error}`] : []),
      ]),
    );
    gate.ok = false;
    gate.result = "insufficient";
    gate.missing = Array.from(new Set([...gate.missing, ...markers]));
    gate.reasons = Array.from(
      new Set([...gate.reasons, ...markers, ...(audit.reason ? [`vulnology_reason:${audit.reason}`] : [])]),
    );
  } else if (!audit.formal_verified) {
    // 试用兼容模式：不阻断原有 fact_first 收口，但将未通过原因与修正指引写入 advisory_missing 与 reasons 供 Hub / Agent 决定是否返工
    strategy.advisory_missing = Array.from(new Set([...strategy.advisory_missing, ...markers]));
    strategy.reasons = Array.from(
      new Set([
        ...strategy.reasons,
        ...(audit.reason ? [`vulnology_advisory:${audit.reason}`] : []),
        ...(audit.correction_hint ? [`vulnology_hint:${audit.correction_hint}`] : []),
      ]),
    );
  }
  return audit;
}

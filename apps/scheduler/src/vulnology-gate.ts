/**
 * DeepSonar 调度器 Verify 与 DeepSonar-Vulnology 形式化验证内核的桥接门禁。
 * - 试用阶段默认观察兼容模式（`DEEPSONAR_VULNOLOGY_ENABLED=true`, `DEEPSONAR_VULNOLOGY_ENFORCE=false`）：
 *   与原有 `fact_first` 流程并行兼容，始终记录 `formal_verified`、`failed_gates` 与 `correction_hint` 供 Agent 查看，不阻断收口。
 * - 显式开启 `DEEPSONAR_VULNOLOGY_ENFORCE=true` 后切入硬门阻断；未提交 `vulnology` 块时按 `requireRequest` / `requireForProfiles` 决定放行或阻断。
 * - 绝不伪造布尔前提：仅消费 Fact 或 Finding 显式提交的结构化 `vulnology` 请求体。
 */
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

export type VulnologyGateAudit = {
  status: VulnologyGateStatus;
  mode: "advisory" | "enforce";
  formal_verified: boolean;
  enforced: boolean;
  blocking: boolean;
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
  bin?: string;
  baseDir?: string;
  oleanDir?: string;
  timeoutMs?: number;
  client?: Pick<VulnologyServeClient, "verify">;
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

/** 解析单个显式提交的 vulnology 请求对象；不伪造缺失前提。 */
export function parseVulnologyRequest(raw: unknown): VulnologyRequest | null {
  if (!isObject(raw)) return null;
  const rule = typeof raw.rule === "string" ? raw.rule.trim() : "";
  const cwe = typeof raw.cwe === "string" ? raw.cwe.trim() : "";
  if (!rule && !cwe) return null;
  if (!isObject(raw.evidence)) return null;
  const expect = raw.expect === "vulnerable" || raw.expect === "safe" ? raw.expect : undefined;
  const sources = Array.isArray(raw.sources)
    ? raw.sources.filter((item): item is { path: string; sha256: string; start_byte?: number; end_byte?: number } =>
        isObject(item) && typeof item.path === "string" && typeof item.sha256 === "string",
      )
    : undefined;
  return {
    ...(rule ? { rule } : {}),
    ...(cwe ? { cwe } : {}),
    ...(expect ? { expect } : {}),
    ...(sources ? { sources } : {}),
    evidence: raw.evidence,
  };
}

/** 按优先级从支持证据 Fact 或 Finding `raw_json` 中提取显式 `vulnology` 请求。 */
export function extractVulnologyRequest(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): VulnologyRequest | null {
  for (const row of rows) {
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
  }
  const rawJson = isObject(finding.raw_json) ? finding.raw_json : null;
  if (rawJson) {
    const fromRaw = parseVulnologyRequest(rawJson.vulnology ?? rawJson.formal_proof);
    if (fromRaw) return fromRaw;
  }
  return null;
}

function emptyAudit(
  status: VulnologyGateStatus,
  enforced: boolean,
  blocking: boolean,
  error: string | null = null,
  failedGates: string[] = [],
  reason: string | null = null,
  correctionHint: string | null = null,
): VulnologyGateAudit {
  return {
    status,
    mode: enforced ? "enforce" : "advisory",
    formal_verified: false,
    enforced,
    blocking,
    rule: null,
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
  const gatesPart = failedGates.length > 0 ? `未通过门禁 [${failedGates.join(", ")}]` : "证明前提不满足";
  return `Lean 4 内核拒绝规则 ${rule ?? "unknown"}：${gatesPart}${error ? `（${error}）` : ""}`;
}

/** 提取写入 Hub 唤醒事件（confirmed_finding / verify_rework）的精简形式化验证摘要。 */
export function hubVulnologySummary(
  vulnology: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!vulnology) return undefined;
  return {
    formal_verified: vulnology.formal_verified === true,
    mode: vulnology.mode ?? "advisory",
    status: vulnology.status ?? "unknown",
    blocking: vulnology.blocking === true,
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
      "缺少结构化 vulnology 证据块：请在 emit_fact.verification.vulnology（对应支持 Fact 的 body_json.verification.vulnology / body_json.vulnology）或 emit_finding.vulnology（对应 Finding raw_json.vulnology）中补充 " +
      '{"rule":"finding.gate"|"severity.matrix"|"CWE-xxx","evidence":{...}}（可参考 DeepSonar-Skills/shared/finding-schema.md），然后重新提交验证。'
    );
  }
  if (status === "unavailable") {
    return `平台侧 Lean 4 验证器暂不可用（${error ?? "进程异常"}），属平台故障而非证据格式错误；保留现有进展，由平台排查 DEEPSONAR_VULNOLOGY_BIN 环境后恢复。`;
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
  const request = extractVulnologyRequest(finding, rows);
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
      ),
    );
  }
  const startedAt = Date.now();
  try {
    const client = getSharedClient(opts);
    const resp = await client.verify(request, opts.timeoutMs ?? config.vulnology.timeoutMs);
    const status: VulnologyGateStatus =
      resp.verdict === "proved" ? "proved" : resp.verdict === "safe" ? "safe" : "rejected";
    const passed = resp.verdict === "proved";
    const rule = resp.rule ?? request.rule ?? request.cwe ?? null;
    const failedGates = Array.isArray(resp.failed_gates) ? resp.failed_gates : [];
    const errMsg = resp.error ?? null;
    const elapsedMs = typeof resp.elapsed_ms === "number" ? resp.elapsed_ms : Math.max(0, Date.now() - startedAt);
    return recordVulnologyMetric({
      status,
      mode: enforced ? "enforce" : "advisory",
      formal_verified: passed,
      enforced,
      blocking: enforced && !passed,
      rule,
      verdict: resp.verdict,
      reportable: typeof resp.reportable === "boolean" ? resp.reportable : null,
      claim_state: typeof resp.claim_state === "string" ? resp.claim_state : null,
      lifted_parents: Array.isArray(resp.lifted_parents) ? resp.lifted_parents : [],
      failed_gates: failedGates,
      axioms: Array.isArray(resp.axioms) ? resp.axioms : [],
      verified_sources: Array.isArray(resp.verified_sources) ? resp.verified_sources : [],
      elapsed_ms: elapsedMs,
      error: errMsg,
      reason: passed ? null : formatVulnologyFailureReason(status, failedGates, rule, errMsg),
      correction_hint: passed ? null : formatVulnologyCorrectionHint(status, failedGates, rule, errMsg),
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
  const audit = await evaluateVulnologyGate(finding, rows, opts);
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

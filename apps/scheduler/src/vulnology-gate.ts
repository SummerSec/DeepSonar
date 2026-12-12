/**
 * DeepSonar 调度器 Verify 与 DeepSonar-Vulnology 形式化验证内核的桥接门禁。
 * - 默认启用（`DEEPSONAR_VULNOLOGY_ENABLED=true`, `DEEPSONAR_VULNOLOGY_ENFORCE=true`）。
 * - 未提交显式 `vulnology` 请求时默认放行（`DEEPSONAR_VULNOLOGY_REQUIRE_REQUEST=false`），
 *   不破坏既有 CTF 与非安全流程；设为 `true` 时缺请求同样阻断。
 * - 绝不伪造布尔前提：仅消费 Fact 或 Finding 显式提交的结构化 `vulnology` 请求体。
 */
import { config } from "./config.js";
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
};

export type VulnologyGateOptions = {
  enabled?: boolean;
  enforce?: boolean;
  requireRequest?: boolean;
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
): VulnologyGateAudit {
  return {
    status,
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
  };
}

/** 调用常驻 Lean 4 内核执行形式化核验并生成结构化审计记录。 */
export async function evaluateVulnologyGate(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
  opts: VulnologyGateOptions = {},
): Promise<VulnologyGateAudit> {
  const enabled = opts.enabled ?? config.vulnology.enabled;
  const enforced = opts.enforce ?? config.vulnology.enforce;
  const requireRequest = opts.requireRequest ?? config.vulnology.requireRequest;
  if (!enabled) {
    return emptyAudit("disabled", enforced, false);
  }
  const request = extractVulnologyRequest(finding, rows);
  if (!request) {
    const missingBlocks = enforced && requireRequest;
    return emptyAudit(
      "skipped_no_request",
      enforced,
      missingBlocks,
      missingBlocks ? "缺少结构化 vulnology 形式化证据请求" : null,
      missingBlocks ? ["Vulnology.request_missing"] : [],
    );
  }
  try {
    const client = getSharedClient(opts);
    const resp = await client.verify(request, opts.timeoutMs ?? config.vulnology.timeoutMs);
    const status: VulnologyGateStatus =
      resp.verdict === "proved" ? "proved" : resp.verdict === "safe" ? "safe" : "rejected";
    const passed = resp.verdict === "proved";
    return {
      status,
      enforced,
      blocking: enforced && !passed,
      rule: resp.rule ?? request.rule ?? request.cwe ?? null,
      verdict: resp.verdict,
      reportable: typeof resp.reportable === "boolean" ? resp.reportable : null,
      claim_state: typeof resp.claim_state === "string" ? resp.claim_state : null,
      lifted_parents: Array.isArray(resp.lifted_parents) ? resp.lifted_parents : [],
      failed_gates: Array.isArray(resp.failed_gates) ? resp.failed_gates : [],
      axioms: Array.isArray(resp.axioms) ? resp.axioms : [],
      verified_sources: Array.isArray(resp.verified_sources) ? resp.verified_sources : [],
      elapsed_ms: typeof resp.elapsed_ms === "number" ? resp.elapsed_ms : null,
      error: resp.error ?? null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return emptyAudit("unavailable", enforced, enforced, msg, ["Vulnology.verifier_unavailable"]);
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
  if (audit.blocking) {
    const blockers =
      audit.failed_gates.length > 0
        ? audit.failed_gates.map((g) => `vulnology:${g}`)
        : [`vulnology:${audit.status}`];
    strategy.ok = false;
    strategy.result = "insufficient";
    strategy.confirm_reason = null;
    strategy.required_missing = Array.from(new Set([...strategy.required_missing, ...blockers]));
    strategy.reasons = Array.from(
      new Set([
        ...strategy.reasons,
        ...blockers,
        ...(audit.error ? [`vulnology_error:${audit.error}`] : []),
      ]),
    );
    gate.ok = false;
    gate.result = "insufficient";
    gate.missing = Array.from(new Set([...gate.missing, ...blockers]));
    gate.reasons = Array.from(new Set([...gate.reasons, ...blockers]));
  }
  return audit;
}

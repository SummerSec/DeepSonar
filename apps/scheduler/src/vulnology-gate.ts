/**
 * DeepSonar 调度器 Verify 与 DeepSonar-Vulnology 形式化验证内核的桥接门禁。
 * - 试用阶段默认观察兼容模式（`DEEPSONAR_VULNOLOGY_ENABLED=true`, `DEEPSONAR_VULNOLOGY_ENFORCE=false`）：
 *   与原有 `fact_first` 流程并行兼容，拆分记录 `deduction_proved`、`independent_evidence_bound`、
 *   `sources_anchored`、`artifact_anchored`、`formal_verified`、`failed_gates` 与 `correction_hint`。
 * - `formal_verified=true`（`status="proved"`）仅在四项同时成立时授出：
 *   1) Lean 4 推导成立；2) 独立成功且绑定当前 Finding 与修订版的支持 Fact；
 *   3) Lean 4 完成源码 SHA-256 核验；4) 核验摘要命中由平台解析且审核过的权威冻结附件清单（`authoritativeFrozenDigests`），
 *   绝不采信提交方自报 Fact/Finding JSON 中的摘要字段。
 * - 无源码锚定或缺少平台权威冻结清单时均记为 `status="deduction_only"`、`formal_verified=false`；
 *   摘要与平台权威清单不一致记为 `status="rejected"`；创建方 `finding.raw_json.vulnology` 仅作只读候选检查。
 */
import { VulnologyEvidenceRequest } from "@deepsonar/shared-types";
import { config } from "./config.js";
import { inc, observe } from "./metrics.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import { extractVulnProofClaimFromRows, isWeakSignalOnly, parseVulnProofClaim, type VulnProofClaim } from "./vuln-proof-contract.js";
import {
  extractQualifiedPlatformVerifierEvidence,
  mergeVulnologySources,
  splitVulnologySources,
  validateCasBlobBindingsForProject,
  verifyCasBlobSourcesAgainstAuthoritative,
} from "./vulnology-cas-anchor.js";
import {
  VulnologyServeClient,
  type VulnologyRequest,
  type VulnologyResponse,
} from "./vulnology-client.js";

export type VulnologyGateStatus =
  | "disabled"
  | "skipped_no_request"
  | "not_applicable"
  | "proved"
  | "deduction_only"
  | "safe"
  | "rejected"
  | "unavailable";

export type VulnologyRequestSource =
  | "independent_fact"
  | "host_auto_policy"
  | "host_auto_mechanism"
  | "maker_finding_candidate"
  | "none";

export type VulnologyOverrideRecord = {
  actor_id: string;
  actor_type: string;
  reason: string;
  overridden_at: string;
  subject_revision: string | null;
  prior_status: VulnologyGateStatus | null;
};

export type VulnologyGateAudit = {
  status: VulnologyGateStatus;
  mode: "advisory" | "enforce";
  deduction_proved: boolean;
  independent_evidence_bound: boolean;
  sources_anchored: boolean;
  artifact_anchored: boolean;
  formal_verified: boolean;
  enforced: boolean;
  /** 仅标记当前结论是否命中分级阻断条件（shadow/advisory 下供灰度审计，enforce 下用于实际阻断）。 */
  would_block: boolean;
  blocking: boolean;
  override: VulnologyOverrideRecord | null;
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
  /** 默认按 config.vulnology.autoRequest 启用平台自动构造（仅基于 Finding/规则快照与独立 Fact 结构化字段）。 */
  autoRequest?: boolean;
  enforce?: boolean;
  /** Profile 白名单；传入且非空时，仅命中白名单的 Finding 启用 enforce（覆盖或补充全局 enforce）。 */
  enforceProfiles?: readonly string[];
  requireRequest?: boolean;
  requireForProfiles?: readonly string[];
  findingProfile?: string | null;
  projectId?: string | null;
  subjectRevision?: string | null;
  originJobId?: string | null;
  qualifiedFactIds?: readonly string[];
  /** 已核验的当前 Finding/修订版管理员复核备注（仅只读审计标注，绝不绕过自动形式化/完整性门禁，绝不伪造 formal_verified=true）。 */
  humanOverride?: VulnologyOverrideRecord | null;
  /** 仅由平台基于同项目/同 Finding CAS 冻结记录解析的权威 SHA-256 清单，严禁混入提交方自报 JSON。 */
  authoritativeFrozenDigests?: readonly string[];
  /** 按最终选定的唯一独立 Fact（factId、sourceJobId、findingId、subjectRevision）延迟解析平台权威冻结附件 SHA-256。 */
  resolveAuthoritativeDigests?: (binding: {
    findingId: string;
    factId: string;
    sourceJobId: string;
    subjectRevision: string | null;
  }) => Promise<readonly string[]>;
  bin?: string;
  baseDir?: string;
  blobDir?: string;
  oleanDir?: string;
  timeoutMs?: number;
  maxPending?: number;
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
  source_job_id: string | null;
  subject_revision: string | null;
  provenance_rejection: ProvenanceRejection | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let sharedClient: VulnologyServeClient | null = null;
let sharedClientKey = "";

function getSharedClient(opts: VulnologyGateOptions): Pick<VulnologyServeClient, "verify"> {
  if (opts.client) return opts.client;
  const bin = (opts.bin ?? config.vulnology.bin).trim();
  const baseDir = (opts.baseDir ?? config.vulnology.baseDir).trim();
  const blobDir = (opts.blobDir ?? config.vulnology.blobDir).trim();
  const oleanDir = (opts.oleanDir ?? config.vulnology.oleanDir).trim();
  const timeoutMs = opts.timeoutMs ?? config.vulnology.timeoutMs;
  const maxPending = opts.maxPending ?? config.vulnology.maxPending;
  const key = `${bin}|${baseDir}|${blobDir}|${oleanDir}|${timeoutMs}|${maxPending}`;
  if (!sharedClient || sharedClientKey !== key) {
    sharedClient?.dispose();
    sharedClient = new VulnologyServeClient({ bin, baseDir, blobDir, oleanDir, timeoutMs, maxPending });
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

function extractHexSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/^sha256:/i, "");
  return /^[0-9a-f]{64}$/i.test(normalized) ? normalized.toLowerCase() : null;
}

function normalizeAuthoritativeDigests(digests: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(digests)) return out;
  for (const entry of digests) {
    const hex = extractHexSha256(entry);
    if (hex) out.add(hex);
  }
  return out;
}

/**
 * 仅按最终采纳的单个独立 Fact（`factId`、`sourceJobId`、`findingId`、`subjectRevision`）
 * 从平台 CAS 冻结表解析活跃附件 SHA-256；绝不跨其他未采纳 Fact/Job 合并摘要，也不放宽 `sa.finding_id IS NULL`。
 */
export async function resolveAuthoritativeVulnologyDigests(
  tx: unknown,
  projectId: string | null | undefined,
  binding: {
    findingId: string;
    factId: string;
    sourceJobId: string;
    subjectRevision: string | null;
  },
): Promise<string[]> {
  if (typeof tx !== "function") return [];
  const pid = nonEmptyText(projectId);
  const fid = nonEmptyText(binding.findingId);
  const factId = nonEmptyText(binding.factId);
  const sourceJobId = nonEmptyText(binding.sourceJobId);
  const revision = nonEmptyText(binding.subjectRevision);
  if (
    !UUID_RE.test(pid) ||
    !UUID_RE.test(fid) ||
    !UUID_RE.test(factId) ||
    !UUID_RE.test(sourceJobId) ||
    !revision
  ) {
    return [];
  }
  const sqlTag = tx as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  const rows = await sqlTag`
    SELECT DISTINCT jsv.content_sha256
    FROM canvas_nodes n
    JOIN jobs j ON j.id = n.job_id
    JOIN job_shared_asset_versions jsv ON jsv.job_id = n.job_id
    JOIN shared_asset_versions sav ON sav.id = jsv.version_id
    JOIN shared_assets sa ON sa.id = sav.asset_id
    WHERE n.id = ${factId}::uuid
      AND n.node_type = 'fact'
      AND n.job_id = ${sourceJobId}::uuid
      AND j.project_id = ${pid}::uuid
      AND j.status = 'succeeded'
      AND n.body_json->'verification'->>'finding_id' = ${fid}
      AND n.body_json->'verification'->>'subject_revision' = ${revision}
      AND sa.project_id = ${pid}::uuid
      AND sa.finding_id = ${fid}::uuid
      AND sa.status = 'active'`;
  // 仅追加该最终采纳 Fact 节点自身由可信内核写入的 platform_verifier 实测摘要，绝不放宽到普通模型自报 Fact。
  const pvRows = await sqlTag`
    SELECT DISTINCT kv.value AS content_sha256
    FROM canvas_nodes n
    JOIN jobs j ON j.id = n.job_id
    CROSS JOIN LATERAL jsonb_each_text(
      CASE
        WHEN jsonb_typeof(n.body_json->'verification'->'observed_content_digests') = 'object'
          THEN n.body_json->'verification'->'observed_content_digests'
        ELSE '{}'::jsonb
      END
    ) AS kv(key, value)
    WHERE n.id = ${factId}::uuid
      AND n.node_type = 'fact'
      AND n.job_id = ${sourceJobId}::uuid
      AND j.project_id = ${pid}::uuid
      AND j.status = 'succeeded'
      AND n.body_json->'verification'->>'finding_id' = ${fid}
      AND n.body_json->'verification'->>'subject_revision' = ${revision}
      AND n.body_json->'verification'->>'source_role' = 'platform_verifier'
      AND n.body_json->'verification'->'deterministic_verification'->>'verifier' = 'platform_verifier'
      AND CASE
            WHEN jsonb_typeof(n.body_json->'verification'->'deterministic_verification'->'passed') = 'boolean'
              THEN (n.body_json->'verification'->'deterministic_verification'->>'passed')::boolean = true
            ELSE false
          END
      AND CASE
            WHEN jsonb_typeof(n.body_json->'verification'->'deterministic_verification'->'control_baseline_verified') = 'boolean'
              THEN (n.body_json->'verification'->'deterministic_verification'->>'control_baseline_verified')::boolean = true
            ELSE false
          END
      AND CASE
            WHEN jsonb_typeof(n.body_json->'verification'->'deterministic_verification'->'authorization_verified') = 'boolean'
              THEN (n.body_json->'verification'->'deterministic_verification'->>'authorization_verified')::boolean = true
            ELSE false
          END`;
  const out = new Set<string>();
  for (const list of [rows, pvRows]) {
    if (!Array.isArray(list)) continue;
    for (const r of list) {
      const hex = isObject(r) ? extractHexSha256(r.content_sha256) : null;
      if (hex) out.add(hex);
    }
  }
  return Array.from(out);
}

export function createAuthoritativeVulnologyDigestResolver(
  tx: unknown,
  projectId: string | null | undefined,
): NonNullable<VulnologyGateOptions["resolveAuthoritativeDigests"]> {
  return (binding) => resolveAuthoritativeVulnologyDigests(tx, projectId, binding);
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
  const recordRejection = (gate: string, request: VulnologyRequest, factId: string | null, error: string) => {
    if (!rejectionState.first) {
      rejectionState.first = { gate, rule: request.rule ?? request.cwe ?? null, source_fact_id: factId, error };
    }
  };

  for (const row of rows) {
    const request = extractRowVulnologyRequest(row);
    if (!request) continue;
    const factId = nonEmptyText(row.node_id) || null;
    const rowJobId = nonEmptyText(row.source_job_id) || nonEmptyText(row.job_id);
    if (originJobId && (!rowJobId || rowJobId === originJobId)) {
      recordRejection("Vulnology.self_attestation_rejected", request, factId, "提交 vulnology 的 Fact 缺少独立来源或与 Finding 创建 Job 相同，禁止自证");
      continue;
    }
    const rowFindingId = nonEmptyText(row.finding_id);
    if (findingId && rowFindingId && rowFindingId !== findingId) {
      recordRejection("Vulnology.finding_id_mismatch", request, factId, `Fact 绑定的 finding_id（${rowFindingId}）与当前 Finding（${findingId}）不一致`);
      continue;
    }
    const rowJobStatus = nonEmptyText(row.job_status);
    if (rowJobStatus && rowJobStatus !== "succeeded") {
      recordRejection("Vulnology.source_job_not_succeeded", request, factId, `提交 vulnology 的来源 Job 状态为 ${rowJobStatus}，非已成功终态`);
      continue;
    }
    const rowOutcome = nonEmptyText(row.outcome);
    if (rowOutcome && rowOutcome !== "supports") {
      recordRejection("Vulnology.non_supporting_fact", request, factId, "仅支持当前 Finding（outcome=\"supports\"）的独立 Fact 可作为形式化证据来源");
      continue;
    }
    if (qualifiedIds && factId && !qualifiedIds.has(factId)) {
      recordRejection("Vulnology.unqualified_fact", request, factId, `Fact ${factId} 未被当前 fact_first 确认门采纳`);
      continue;
    }
    const rowRevision = nonEmptyText(row.subject_revision);
    if (expectedRevision && rowRevision !== expectedRevision) {
      recordRejection("Vulnology.subject_revision_mismatch", request, factId, `Fact 的 subject_revision（${rowRevision || "缺失"}）与当前 Finding 修订版（${expectedRevision}）不一致`);
      continue;
    }
    return {
      request,
      request_source: "independent_fact",
      independent_evidence_bound: true,
      source_fact_id: factId,
      source_job_id: rowJobId || null,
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
      source_job_id: null,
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
        source_job_id: null,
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
    source_job_id: null,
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

function extractFindingOverride(
  finding: Record<string, unknown>,
  expectedRevision: string | null,
): VulnologyOverrideRecord | null {
  const rawJson = isObject(finding.raw_json) ? finding.raw_json : null;
  const state = isObject(rawJson?.verification_state) ? rawJson.verification_state : null;
  const candidate = isObject(state?.vulnology_override)
    ? state.vulnology_override
    : isObject(rawJson?.vulnology_override)
      ? rawJson.vulnology_override
      : null;
  if (!candidate) return null;
  const actorId = nonEmptyText(candidate.actor_id);
  const reason = nonEmptyText(candidate.reason);
  const overriddenAt = nonEmptyText(candidate.overridden_at);
  if (!actorId || !reason || !overriddenAt) return null;
  const overrideRev = nonEmptyText(candidate.subject_revision) || null;
  if (!expectedRevision || !overrideRev || overrideRev !== expectedRevision) return null;
  return {
    actor_id: actorId,
    actor_type: nonEmptyText(candidate.actor_type) || "user",
    reason,
    overridden_at: overriddenAt,
    subject_revision: overrideRev,
    prior_status: (nonEmptyText(candidate.prior_status) as VulnologyGateStatus) || null,
  };
}

const SUPPORTED_AUTO_MECHANISM_CWES = new Set([
  "CWE-78",
  "CWE-89",
  "CWE-125",
  "CWE-362",
  "CWE-416",
  "CWE-787",
]);

function normalizeCweId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /\bCWE-(\d+)\b/i.exec(raw.trim());
  return m ? `CWE-${m[1]}` : null;
}

function extractCweFromFinding(finding: Record<string, unknown>): string | null {
  const rawJson = isObject(finding.raw_json) ? finding.raw_json : null;
  for (const cand of [
    finding.cwe,
    finding.category,
    rawJson?.cwe,
    rawJson?.cwe_id,
    finding.title,
  ]) {
    const cwe = normalizeCweId(cand);
    if (cwe) return cwe;
  }
  const tags = Array.isArray(finding.tags_json) ? finding.tags_json : [];
  for (const tag of tags) {
    const cwe = normalizeCweId(tag);
    if (cwe) return cwe;
  }
  return null;
}

function readStructuredMechanismFields(row: Record<string, unknown>): Record<string, unknown> | null {
  const body = isObject(row.body_json) ? row.body_json : isObject(row.body) ? row.body : null;
  const ver = isObject(row.verification)
    ? row.verification
    : isObject(body?.verification)
      ? body.verification
      : null;
  const direct = isObject(ver?.mechanism_evidence)
    ? ver.mechanism_evidence
    : isObject(body?.mechanism_evidence)
      ? body.mechanism_evidence
      : isObject(row.mechanism_evidence)
        ? row.mechanism_evidence
        : null;
  return direct && Object.keys(direct).length > 0 ? direct : null;
}

function readSourceBindingsFromRow(row: Record<string, unknown>): VulnologyRequest["sources"] | undefined {
  const body = isObject(row.body_json) ? row.body_json : isObject(row.body) ? row.body : null;
  const ver = isObject(row.verification)
    ? row.verification
    : isObject(body?.verification)
      ? body.verification
      : null;
  const rawSources = ver?.sources ?? body?.sources ?? row.sources;
  if (!Array.isArray(rawSources) || rawSources.length === 0) return undefined;
  const parsed = VulnologyEvidenceRequest.safeParse({
    rule: "CWE-125",
    sources: rawSources,
    evidence: { in_scope: true },
  });
  return parsed.success ? parsed.data.sources : undefined;
}

function hasCompleteMechanismEvidence(cwe: string, evidence: Record<string, unknown>): boolean {
  if (evidence.in_scope !== true) return false;
  if (cwe === "CWE-125" || cwe === "CWE-787") {
    return (
      typeof evidence.extent === "number" &&
      Number.isFinite(evidence.extent) &&
      typeof evidence.offset === "number" &&
      Number.isFinite(evidence.offset) &&
      typeof evidence.op === "string" &&
      evidence.op.trim().length > 0
    );
  }
  if (cwe === "CWE-416") {
    return Array.isArray(evidence.events) && evidence.events.length >= 2;
  }
  if (cwe === "CWE-362") {
    return (
      typeof evidence.shared_resource === "boolean" &&
      typeof evidence.requires_exclusive_window === "boolean" &&
      Array.isArray(evidence.events)
    );
  }
  if (cwe === "CWE-78") {
    return (
      typeof evidence.attacker_controlled === "boolean" &&
      typeof evidence.is_os_shell_command === "boolean" &&
      typeof evidence.reaches_command_sink === "boolean"
    );
  }
  if (cwe === "CWE-89") {
    return (
      typeof evidence.attacker_controlled === "boolean" &&
      typeof evidence.reaches_sql_sink === "boolean" &&
      typeof evidence.breaks_query_structure === "boolean"
    );
  }
  return false;
}

function isQualifiedIndependentRow(
  row: Record<string, unknown>,
  findingId: string,
  originJobId: string,
  expectedRevision: string,
  qualifiedIds: Set<string> | null,
): { ok: boolean; factId: string | null; sourceJobId: string; revision: string } {
  const factId = nonEmptyText(row.node_id) || null;
  const rowJobId = nonEmptyText(row.source_job_id) || nonEmptyText(row.job_id);
  const rowFindingId = nonEmptyText(row.finding_id);
  const rowJobStatus = nonEmptyText(row.job_status);
  const rowOutcome = nonEmptyText(row.outcome);
  const rowRevision = nonEmptyText(row.subject_revision);
  if (originJobId && (!rowJobId || rowJobId === originJobId)) return { ok: false, factId, sourceJobId: rowJobId, revision: rowRevision };
  if (findingId && rowFindingId && rowFindingId !== findingId) return { ok: false, factId, sourceJobId: rowJobId, revision: rowRevision };
  if (rowJobStatus && rowJobStatus !== "succeeded") return { ok: false, factId, sourceJobId: rowJobId, revision: rowRevision };
  if (rowOutcome && rowOutcome !== "supports") return { ok: false, factId, sourceJobId: rowJobId, revision: rowRevision };
  if (qualifiedIds && factId && !qualifiedIds.has(factId)) return { ok: false, factId, sourceJobId: rowJobId, revision: rowRevision };
  if (expectedRevision && rowRevision !== expectedRevision) return { ok: false, factId, sourceJobId: rowJobId, revision: rowRevision };
  return { ok: true, factId, sourceJobId: rowJobId, revision: rowRevision };
}

type AutoFindingGateDomain = "web" | "openharmony" | "chrome" | "database" | "mobile";

const WEB_SCOPES = new Set(["in_scope", "in_scope_with_conditions", "out_of_scope", "unlisted"]);
const ENV_TIERS = new Set(["prod", "preprod_isomorphic", "preprod_mocked", "local_dev_only"]);
const OH_REPO_KINDS = new Set(["first_party_listed", "third_party", "vendor_or_board", "test_or_build", "not_in_list"]);
const CHROME_PROCESSES = new Set(["browser", "renderer", "gpu", "network", "utility", "kernel", "other"]);
const DB_VRTS = new Set(["p1", "p2", "p3", "p4", "p5"]);

function rowContainers(row: Record<string, unknown>): Record<string, unknown>[] {
  const body = isObject(row.body_json) ? row.body_json : isObject(row.body) ? row.body : null;
  const ver = isObject(row.verification)
    ? row.verification
    : isObject(body?.verification)
      ? body.verification
      : null;
  return [ver, body, row].filter((item): item is Record<string, unknown> => item !== null);
}

function readRowFieldObject(rows: readonly Record<string, unknown>[], key: string): Record<string, unknown> | null {
  for (const row of rows) {
    for (const box of rowContainers(row)) {
      if (isObject(box[key])) return box[key];
    }
  }
  return null;
}

function readRowProofClaim(rows: readonly Record<string, unknown>[]): VulnProofClaim | null {
  const fromVulnProof = extractVulnProofClaimFromRows(rows);
  if (fromVulnProof) return fromVulnProof;
  for (const row of rows) {
    for (const box of rowContainers(row)) {
      const parsed = parseVulnProofClaim(box.proof_claim);
      if (parsed) return parsed;
    }
  }
  return null;
}

function normalizeAutoFindingGateDomain(raw: unknown): AutoFindingGateDomain | null {
  const text = nonEmptyText(raw).toLowerCase();
  if (!text) return null;
  if (text === "web") return "web";
  if (text === "oh" || text === "openharmony") return "openharmony";
  if (text === "chrome" || text === "chromium") return "chrome";
  if (text === "db" || text === "database") return "database";
  if (text === "mobile") return "mobile";
  return null;
}

function inferDomainFromText(raw: string): AutoFindingGateDomain | null {
  if (/\b(?:openharmony|ohos|harmonyos)\b/i.test(raw)) return "openharmony";
  if (/\b(?:chrome|chromium|v8|blink)\b/i.test(raw)) return "chrome";
  if (/\b(?:database|postgres|postgresql|mysql|mariadb|sqlite|clickhouse|tidb|mongodb|redis)\b/i.test(raw)) return "database";
  if (/\b(?:mobile|android|ios|apk|ipa)\b/i.test(raw)) return "mobile";
  if (/\b(?:web|http|webapp|api)\b/i.test(raw)) return "web";
  return null;
}

function resolveAutoFindingGateDomain(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): AutoFindingGateDomain {
  for (const row of rows) {
    for (const box of rowContainers(row)) {
      const dom = normalizeAutoFindingGateDomain(box.domain);
      if (dom) return dom;
    }
  }
  const rawJson = isObject(finding.raw_json) ? finding.raw_json : null;
  const fromFinding =
    normalizeAutoFindingGateDomain(rawJson?.domain) ??
    normalizeAutoFindingGateDomain(rawJson?.vulnology_domain);
  if (fromFinding) return fromFinding;
  const tags = Array.isArray(finding.tags_json) ? finding.tags_json.filter((t): t is string => typeof t === "string") : [];
  for (const candidate of [nonEmptyText(finding.profile), nonEmptyText(finding.category), ...tags]) {
    if (!candidate) continue;
    const inferred = inferDomainFromText(candidate);
    if (inferred) return inferred;
  }
  // 无法识别时回退 web 作为保守载体；其未佐证门禁布尔均显式置 false、枚举为保守未通过值。
  return "web";
}

function pickEnum(value: unknown, allowed: ReadonlySet<string>, fallback: string): string {
  const norm = nonEmptyText(value).toLowerCase();
  return allowed.has(norm) ? norm : fallback;
}

function buildAutoDomainGate(
  domain: AutoFindingGateDomain,
  g: Record<string, unknown> | null,
  ctx: { platformVerifierPassed: boolean; vulnProof: VulnProofClaim | null; weakSignalOnly: boolean },
): Record<string, unknown> {
  const impactDemonstrated =
    ctx.platformVerifierPassed ||
    Boolean(ctx.vulnProof && ctx.vulnProof.impact.status === "demonstrated" && !ctx.weakSignalOnly);
  const exceedsCapability =
    g?.impact_exceeds_existing_capability === true ||
    Boolean(ctx.vulnProof && ctx.vulnProof.impact.status === "demonstrated" && nonEmptyText(ctx.vulnProof.impact.privilege_boundary));
  // Lean 侧部分否定字段有 optBoolDef(..., true) 默认值，必须全部显式传布尔，未佐证一律置 false。
  if (domain === "openharmony") {
    return {
      repo_kind: pickEnum(g?.repo_kind, OH_REPO_KINDS, "not_in_list"),
      third_party_default_e2e: g?.third_party_default_e2e === true,
      active_public_release: g?.active_public_release === true,
      remote_or_third_party_hap: g?.remote_or_third_party_hap === true,
      no_system_or_root_prereq: g?.no_system_or_root_prereq === true,
      no_dev_mode_or_unlocked_bl: g?.no_dev_mode_or_unlocked_bl === true,
      standard_system_default_path: g?.standard_system_default_path === true,
      selinux_seccomp_reachable: g?.selinux_seccomp_reachable === true,
      impact_exceeds_existing_capability: exceedsCapability,
      chain_closed_with_repro: g?.chain_closed_with_repro === true,
    };
  }
  if (domain === "chrome") {
    return {
      in_chrome_scope: g?.in_chrome_scope === true,
      not_pure_ai_jailbreak: g?.not_pure_ai_jailbreak === true,
      target_process: pickEnum(g?.target_process, CHROME_PROCESSES, "other"),
      sandbox_classified_by_weakest_platform: g?.sandbox_classified_by_weakest_platform === true,
      not_misclassified_site_isolation: g?.not_misclassified_site_isolation === true,
      shipping_channel_reachable: g?.shipping_channel_reachable === true,
      no_unsafe_or_single_process_flag: g?.no_unsafe_or_single_process_flag === true,
      not_miracle_ptr_protected: g?.not_miracle_ptr_protected === true,
      not_crash_only: g?.not_crash_only === true,
      impact_exceeds_existing_capability: exceedsCapability,
      repro_meets_official_harness: g?.repro_meets_official_harness === true,
    };
  }
  if (domain === "database") {
    return {
      in_db_scope: g?.in_db_scope === true,
      server_component_or_cross_tenant_cloud: g?.server_component_or_cross_tenant_cloud === true,
      not_self_harm: g?.not_self_harm === true,
      latest_release_unpatched: g?.latest_release_unpatched === true,
      ci_release_build_not_debug: g?.ci_release_build_not_debug === true,
      no_experimental_flags: g?.no_experimental_flags === true,
      not_crash_only: g?.not_crash_only === true,
      impact_exceeds_existing_capability: exceedsCapability,
      vrt: pickEnum(g?.vrt, DB_VRTS, "p5"),
      minimal_repro_ready: g?.minimal_repro_ready === true,
    };
  }
  if (domain === "mobile") {
    return {
      in_mobile_app_scope: g?.in_mobile_app_scope === true,
      not_self_harm: g?.not_self_harm === true,
      latest_official_release_build: g?.latest_official_release_build === true,
      no_root_or_jailbreak_required: g?.no_root_or_jailbreak_required === true,
      no_user_disabled_protection: g?.no_user_disabled_protection === true,
      not_local_crash_or_dos_only: g?.not_local_crash_or_dos_only === true,
      not_exported_surface_only: g?.not_exported_surface_only === true,
      impact_exceeds_existing_capability: exceedsCapability,
      minimal_repro_ready: g?.minimal_repro_ready === true,
    };
  }
  return {
    valid_threat_role: g?.valid_threat_role === true,
    impact_exceeds_existing_capability: exceedsCapability,
    not_self_harm: g?.not_self_harm === true,
    not_third_party_owned: g?.not_third_party_owned === true,
    scope: pickEnum(g?.scope, WEB_SCOPES, "unlisted"),
    unlisted_justified: g?.unlisted_justified === true,
    environment: pickEnum(g?.environment, ENV_TIERS, "local_dev_only"),
    has_observable_security_impact: g?.has_observable_security_impact === true || impactDemonstrated,
    not_excluded_category: g?.not_excluded_category === true,
  };
}

/**
 * 平台自动组装 Vulnology 请求（#1809 / #1934）：
 * - 机理规则（CWE-*）：仅当独立已采纳 Fact 附带完整结构化 `mechanism_evidence` 字段且属于受支持 CWE 时组装；
 *   绝不从 maker 自由文本猜测字段，不支持的 CWE 或字段不全返回 `not_applicable`。
 * - 纯策略规则（`finding.gate`）：仅采信独立 Fact / `vuln_proof` / `proof_claim` / `platform_verifier`
 *   真实佐证的前提，绝不读取 maker `finding.raw_json` 伪造 `claim`/`domain_gate` 布尔值；未佐证前提一律置 `false`。
 */
export function buildHostAutoVulnologyCandidate(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
  opts: Pick<VulnologyGateOptions, "subjectRevision" | "originJobId" | "qualifiedFactIds"> = {},
): {
  candidate: ResolvedVulnologyCandidate | null;
  notApplicableReason: string | null;
} {
  const findingId = nonEmptyText(finding.id);
  const expectedRevision = nonEmptyText(opts.subjectRevision) || nonEmptyText(finding.subject_revision);
  const originJobId = nonEmptyText(opts.originJobId) || nonEmptyText(finding.job_id);
  const qualifiedIds =
    opts.qualifiedFactIds && opts.qualifiedFactIds.length > 0
      ? new Set(opts.qualifiedFactIds.map((id) => id.trim()).filter(Boolean))
      : null;

  const qualifiedRows: Array<{
    row: Record<string, unknown>;
    factId: string | null;
    sourceJobId: string;
    revision: string;
    platformVerifier: ReturnType<typeof extractQualifiedPlatformVerifierEvidence>;
  }> = [];
  for (const row of rows) {
    const check = isQualifiedIndependentRow(row, findingId, originJobId, expectedRevision, qualifiedIds);
    if (!check.ok) continue;
    const platformVerifier = extractQualifiedPlatformVerifierEvidence(row, originJobId);
    // 严格禁止采信未通过 isQualifiedPlatformVerifierFact 的自报 deterministic_verification。
    if (platformVerifier.status === "rejected") continue;
    qualifiedRows.push({ row, ...check, platformVerifier });
  }

  const cwe = extractCweFromFinding(finding);
  // 1. 优先尝试基于独立 Fact 完整结构化字段的机理规则自动组装
  if (cwe) {
    if (!SUPPORTED_AUTO_MECHANISM_CWES.has(cwe)) {
      // 未覆盖的机理 CWE：若无独立 Fact 支撑策略组装，直接记 not_applicable；若有完整结构化字段也不强行套用不支持规则
      for (const item of qualifiedRows) {
        if (readStructuredMechanismFields(item.row)) {
          return {
            candidate: null,
            notApplicableReason: `当前自动机理组装未覆盖 ${cwe}，按 not_applicable 跳过（不阻断确认）`,
          };
        }
      }
    } else {
      for (const item of qualifiedRows) {
        const mechEvidence = readStructuredMechanismFields(item.row);
        if (!mechEvidence) continue;
        if (!hasCompleteMechanismEvidence(cwe, mechEvidence)) {
          return {
            candidate: null,
            notApplicableReason: `${cwe} 独立 Fact 缺少完整结构化机理前提字段，按 not_applicable 跳过（不猜测补全）`,
          };
        }
        const sources = mergeVulnologySources(
          readSourceBindingsFromRow(item.row),
          item.platformVerifier.status === "qualified" ? item.platformVerifier.sources : undefined,
        );
        const parsed = parseVulnologyRequest({
          cwe,
          ...(sources ? { sources } : {}),
          evidence: mechEvidence,
        });
        if (parsed) {
          return {
            candidate: {
              request: parsed,
              request_source: "host_auto_mechanism",
              independent_evidence_bound: true,
              source_fact_id: item.factId,
              source_job_id: item.sourceJobId || null,
              subject_revision: item.revision || expectedRevision || null,
              provenance_rejection: null,
            },
            notApplicableReason: null,
          };
        }
      }
    }
  }

  // 2. 纯策略规则（finding.gate）：优先选用已通过校验的 platform_verifier 独立 Fact，其次回退其他独立 Fact
  const selected =
    qualifiedRows.find((item) => item.platformVerifier.status === "qualified") ?? qualifiedRows[0];
  if (!selected) {
    return {
      candidate: null,
      notApplicableReason: cwe && !SUPPORTED_AUTO_MECHANISM_CWES.has(cwe)
        ? `规则未覆盖 ${cwe} 且缺少可自动组装的独立验证 Fact，按 not_applicable 跳过`
        : null,
    };
  }
  const hasReview = qualifiedRows.some((item) => {
    const kind = nonEmptyText(item.row.evidence_kind) || nonEmptyText(item.row.job_type);
    return kind === "review";
  });
  const hasTest = qualifiedRows.some((item) => {
    const kind = nonEmptyText(item.row.evidence_kind) || nonEmptyText(item.row.job_type);
    return kind === "test" || kind === "platform_verifier";
  });
  const rawSeverity = nonEmptyText(finding.severity).toLowerCase();
  const severity: "critical" | "high" | "medium" | "low" | "none" =
    rawSeverity === "critical" || rawSeverity === "high" || rawSeverity === "medium" || rawSeverity === "low"
      ? rawSeverity
      : "none";
  const profile = nonEmptyText(finding.profile) || "general";
  const rawJson = isObject(finding.raw_json) ? finding.raw_json : null;
  const impactObj = isObject(rawJson?.impact) ? rawJson.impact : null;
  const hasImpact = Boolean(
    nonEmptyText(impactObj?.impact_flow) ||
    nonEmptyText(finding.summary),
  );
  // 只从独立支持行提取佐证，严禁读取 maker finding.raw_json 中的 claim / domain_gate / proof_claim。
  const orderedIndependentRows = [
    selected.row,
    ...qualifiedRows.filter((item) => item !== selected).map((item) => item.row),
  ];
  const attestedClaim = readRowFieldObject(orderedIndependentRows, "claim");
  const attestedG1 = isObject(attestedClaim?.g1) ? attestedClaim.g1 : null;
  const attestedG2 = isObject(attestedClaim?.g2) ? attestedClaim.g2 : null;
  const attestedG3 = isObject(attestedClaim?.g3) ? attestedClaim.g3 : null;
  const attestedG4 = isObject(attestedClaim?.g4) ? attestedClaim.g4 : null;
  const attestedG5 = isObject(attestedClaim?.g5) ? attestedClaim.g5 : null;
  const attestedDomainGate = readRowFieldObject(orderedIndependentRows, "domain_gate");
  const vulnProof = readRowProofClaim(orderedIndependentRows);
  const platformVerifierPassed =
    selected.platformVerifier.status === "qualified" &&
    selected.platformVerifier.evidence.platform_verifier_passed === true;

  const rawConfidence = nonEmptyText(finding.confidence).toLowerCase() || nonEmptyText(rawJson?.confidence).toLowerCase();
  const confidence: "high" | "medium" | "low" =
    rawConfidence === "high" || rawConfidence === "medium" || rawConfidence === "low"
      ? rawConfidence
      : hasReview && hasTest
        ? "high"
        : hasReview || hasTest
          ? "medium"
          : "low";
  const rawReportPolicy = nonEmptyText(rawJson?.report_policy).toLowerCase();
  const reportPolicy: "ch_only" | "program_table" =
    rawReportPolicy === "ch_only" || rawReportPolicy === "program_table"
      ? rawReportPolicy
      : "program_table";
  const pinnedRevision = Boolean(selected.revision || expectedRevision);
  const weakSignalOnly = vulnProof ? isWeakSignalOnly(vulnProof) : false;
  const sources = mergeVulnologySources(
    readSourceBindingsFromRow(selected.row),
    selected.platformVerifier.status === "qualified" ? selected.platformVerifier.sources : undefined,
  );
  const domain = resolveAutoFindingGateDomain(finding, orderedIndependentRows);
  const g2Extras: Record<string, unknown> = {};
  if (isObject(attestedG2?.arithmetic_trigger)) g2Extras.arithmetic_trigger = attestedG2.arithmetic_trigger;
  if (isObject(attestedG2?.arithmetic_impl_bound)) g2Extras.arithmetic_impl_bound = attestedG2.arithmetic_impl_bound;
  if (typeof attestedG2?.transform_direction === "string" && attestedG2.transform_direction.trim()) {
    g2Extras.transform_direction = attestedG2.transform_direction.trim();
  }
  const policyReq = parseVulnologyRequest({
    rule: "finding.gate",
    ...(sources ? { sources } : {}),
    evidence: {
      claim: {
        g1: {
          attacker_in_threat_model: attestedG1?.attacker_in_threat_model === true,
          no_extra_high_privilege: attestedG1?.no_extra_high_privilege === true,
          no_non_default_switch: attestedG1?.no_non_default_switch === true,
          no_unproven_second_bug:
            attestedG1?.no_unproven_second_bug === true ||
            (Array.isArray(vulnProof?.unproven_assumptions) && vulnProof.unproven_assumptions.length === 0),
          present_in_shipping_channel: attestedG1?.present_in_shipping_channel === true,
        },
        g2: {
          attacker_controlled_input:
            attestedG2?.attacker_controlled_input === true ||
            Boolean(vulnProof && vulnProof.attacker_control_points.length > 0),
          every_hop_reachable:
            attestedG2?.every_hop_reachable === true ||
            Boolean(vulnProof && vulnProof.reachability === "reachable" && vulnProof.reachability_path.length > 0),
          ...g2Extras,
        },
        g3: {
          callee_check_ruled_out: attestedG3?.callee_check_ruled_out === true,
          platform_mechanism_ruled_out: attestedG3?.platform_mechanism_ruled_out === true,
          caller_whitelist_ruled_out: attestedG3?.caller_whitelist_ruled_out === true,
          victim_secondary_check_ruled_out: attestedG3?.victim_secondary_check_ruled_out === true,
          upstream_fix_ruled_out: attestedG3?.upstream_fix_ruled_out === true,
        },
        g4: {
          concrete_victim: attestedG4?.concrete_victim === true,
          default_config_hit: attestedG4?.default_config_hit === true,
          real_observed_outcome:
            attestedG4?.real_observed_outcome === true ||
            platformVerifierPassed ||
            Boolean(vulnProof && vulnProof.impact.status === "demonstrated" && !weakSignalOnly),
          weak_signal_only: attestedG4?.weak_signal_only === true || weakSignalOnly,
          self_harm_only: attestedG4?.self_harm_only === true,
        },
        g5: {
          revision_pinned: pinnedRevision,
          source_binding_verified: Boolean(sources && sources.length > 0),
          target_branch_verified: attestedG5?.target_branch_verified === true,
        },
        ...(attestedClaim?.confirmed_read_only === true ? { confirmed_read_only: true } : {}),
        ...(attestedClaim?.confirmed_public_content === true ? { confirmed_public_content: true } : {}),
        ...(attestedClaim?.confirmed_no_security_impact === true ? { confirmed_no_security_impact: true } : {}),
      },
      domain,
      domain_gate: buildAutoDomainGate(domain, attestedDomainGate, {
        platformVerifierPassed,
        vulnProof,
        weakSignalOnly,
      }),
      severity,
      confidence,
      report_policy: reportPolicy,
      independent_evidence_count: qualifiedRows.length,
      has_independent_review: hasReview,
      has_independent_test: hasTest,
      has_impact_statement: hasImpact,
      profile,
      ...(cwe ? { cwe } : {}),
      ...(selected.platformVerifier.status === "qualified" ? selected.platformVerifier.evidence : {}),
    },
  });
  if (!policyReq) {
    return { candidate: null, notApplicableReason: "无法从当前 Finding 构造合法的策略请求，按 not_applicable 跳过" };
  }
  return {
    candidate: {
      request: policyReq,
      request_source: "host_auto_policy",
      independent_evidence_bound: true,
      source_fact_id: selected.factId,
      source_job_id: selected.sourceJobId || null,
      subject_revision: selected.revision || expectedRevision || null,
      provenance_rejection: null,
    },
    notApplicableReason: null,
  };
}

/**
 * 解析当前 Finding 是否落入强制阻断模式（#1809）：
 * - 若显式配置 `enforceProfiles` 非空，则仅白名单内 profile 启用 enforce；
 * - 否则回退到布尔开关 `enforce`（默认 false）。
 */
export function resolveVulnologyEnforceMode(
  findingProfile: string | null | undefined,
  enforce: boolean,
  enforceProfiles: readonly string[],
): boolean {
  const normalized = (findingProfile ?? "").trim();
  if (enforceProfiles.length > 0) {
    return Boolean(normalized && enforceProfiles.includes(normalized));
  }
  return enforce;
}

/**
 * 分级 fail-open 阻断判定（#1809）：
 * - 永不阻断：disabled、skipped_no_request（除非显式 requireRequest）、not_applicable、deduction_only、unavailable、proved。
 * - 可阻断（并在 advisory/shadow 下置 would_block=true）：
 *   1) 完整性冲突 / 来源绑定伪造（rejected 且命中 unfrozen_source_digest、self_attestation_rejected、finding_id_mismatch、
 *      subject_revision_mismatch、source_job_not_succeeded、non_supporting_fact、unqualified_fact、independent_evidence_required）；
 *   2) 源码与权威清单均锚定前提下的 Lean 4 显式 rejected（independent_evidence_bound && sources_anchored && artifact_anchored）；
 *   3) 源码与权威清单均锚定或独立策略规则显式判定为 safe（明确反证）。
 * - 人类授权 override 在不伪造 formal_verified=true 的前提下消除 blocking，保留 would_block 审计事实。
 */
export function shouldVulnologyStatusBlock(input: {
  status: VulnologyGateStatus;
  failedGates: readonly string[];
  independentEvidenceBound: boolean;
  sourcesAnchored: boolean;
  artifactAnchored: boolean;
  mustHaveRequest: boolean;
}): boolean {
  if (
    input.status === "disabled" ||
    input.status === "proved" ||
    input.status === "deduction_only" ||
    input.status === "not_applicable" ||
    input.status === "unavailable"
  ) {
    return false;
  }
  if (input.status === "skipped_no_request") {
    return input.mustHaveRequest;
  }
  const integrityGates = new Set([
    "Vulnology.unfrozen_source_digest",
    "Vulnology.independent_evidence_required",
    "Vulnology.self_attestation_rejected",
    "Vulnology.finding_id_mismatch",
    "Vulnology.subject_revision_mismatch",
    "Vulnology.source_job_not_succeeded",
    "Vulnology.non_supporting_fact",
    "Vulnology.unqualified_fact",
    "SourceBinding.verification_failed",
  ]);
  if (input.failedGates.some((gate) => integrityGates.has(gate))) {
    return true;
  }
  if (input.status === "safe") {
    return input.independentEvidenceBound && input.sourcesAnchored && input.artifactAnchored;
  }
  if (input.status === "rejected") {
    return input.independentEvidenceBound && input.sourcesAnchored && input.artifactAnchored;
  }
  return false;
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
    would_block?: boolean;
    override?: VulnologyOverrideRecord | null;
  } = {},
): VulnologyGateAudit {
  return {
    status,
    mode: enforced ? "enforce" : "advisory",
    deduction_proved: false,
    independent_evidence_bound: false,
    sources_anchored: false,
    artifact_anchored: false,
    formal_verified: false,
    enforced,
    would_block: meta.would_block ?? blocking,
    blocking,
    override: meta.override ?? null,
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
  if (status === "deduction_only") {
    if (failedGates.includes("Vulnology.authoritative_anchor_unavailable")) {
      return `规则 ${rule ?? "unknown"} 已完成逻辑推导与本地源码校验，但缺少平台权威冻结附件清单，仅保留推导结论`;
    }
    return `规则 ${rule ?? "unknown"} 仅完成纯逻辑推导检查，未附带已核验源码与平台权威冻结附件锚定，不计为正式证成`;
  }
  if (status === "skipped_no_request") {
    return "未提交结构化 vulnology 证据块，未执行 Lean 4 形式化验证";
  }
  if (status === "not_applicable") {
    return error || "当前 Finding 的规则或结构化前提字段不在形式化自动组装范围内，已跳过（不阻断）";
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
  if (failedGates.includes("Vulnology.unfrozen_source_digest")) {
    return `规则 ${rule ?? "unknown"} 锚定的源码 SHA-256 与平台权威冻结附件清单不一致，不得计为形式化证成`;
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
    artifact_anchored: vulnology.artifact_anchored === true,
    formal_verified: vulnology.formal_verified === true,
    mode: vulnology.mode ?? "advisory",
    status: vulnology.status ?? "unknown",
    would_block: vulnology.would_block === true,
    blocking: vulnology.blocking === true,
    override: vulnology.override ?? null,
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

function buildFindingGateExample() {
  return {
    rule: "finding.gate",
    sources: [{ path: "src/target.c", sha256: "<64位小写hex>", start_byte: 0, end_byte: 128 }],
    evidence: {
      claim: {
        g1: {
          attacker_in_threat_model: true,
          no_extra_high_privilege: true,
          no_non_default_switch: true,
          no_unproven_second_bug: true,
          present_in_shipping_channel: true,
        },
        g2: { attacker_controlled_input: true, every_hop_reachable: true },
        g3: {
          callee_check_ruled_out: true,
          platform_mechanism_ruled_out: true,
          caller_whitelist_ruled_out: true,
          victim_secondary_check_ruled_out: true,
          upstream_fix_ruled_out: true,
        },
        g4: {
          concrete_victim: true,
          default_config_hit: true,
          real_observed_outcome: true,
          weak_signal_only: false,
          self_harm_only: false,
        },
        g5: {
          revision_pinned: true,
          source_binding_verified: true,
          target_branch_verified: true,
        },
      },
      domain: "web",
      domain_gate: {
        valid_threat_role: true,
        impact_exceeds_existing_capability: true,
        not_self_harm: true,
        not_third_party_owned: true,
        scope: "in_scope",
        unlisted_justified: false,
        environment: "prod",
        has_observable_security_impact: true,
        not_excluded_category: true,
      },
      severity: "high",
      confidence: "high",
      report_policy: "program_table",
    },
  };
}

/** 为可修正拒绝与未锚定推导生成面向 Agent 的明确修改指引。 */
export function formatVulnologyCorrectionHint(
  status: VulnologyGateStatus,
  failedGates: readonly string[],
  rule: string | null,
  error: string | null,
): string | null {
  if (status === "disabled" || status === "proved") return null;
  if (failedGates.includes("Vulnology.authoritative_anchor_unavailable")) {
    return "当前缺少平台解析后的权威冻结共享资产清单（job_shared_asset_versions），仅记录推导成立；请先通过受治理共享资产发布并挂载目标文件，再在独立 Fact 中锚定对应 SHA-256。";
  }
  if (status === "deduction_only" || failedGates.includes("Vulnology.unanchored_deduction")) {
    return "当前仅证实纯逻辑推导；如需源码锚定形式化证成，请在独立 Fact 的 emit_fact.verification.vulnology.sources 附带源码 SHA-256 区间，并与平台权威冻结附件摘要一致。";
  }
  if (status === "not_applicable") {
    return (
      `规则 ${rule ?? "auto"} 当前不适用自动形式化验证（${error ?? "未覆盖的 CWE 或缺少完整结构化字段"}）；` +
      '若需显式形式化证成，请在独立 Fact 的 emit_fact.verification.vulnology 提交完整结构，示例：{"rule":"CWE-125","sources":[{"path":"src/foo.c","sha256":"<64-hex>","start_byte":0,"end_byte":64}],"evidence":{"in_scope":true,"extent":16,"offset":16,"op":"read"}}。'
    );
  }
  if (status === "skipped_no_request") {
    return (
      "缺少结构化 vulnology 证据块：请在独立复核 Fact 的 emit_fact.verification.vulnology（对应 body_json.verification.vulnology / body_json.vulnology）中补充 " +
      '{"rule":"finding.gate"|"severity.matrix"|"CWE-xxx","sources":[...],"evidence":{...}}（finding.gate 需包含 claim/domain/domain_gate/severity/confidence；可参考 DeepSonar-Skills/shared/finding-schema.md），然后重新提交验证。'
    );
  }
  if (status === "unavailable") {
    return `平台侧 Lean 4 验证器暂不可用（${error ?? "进程异常"}），属平台故障而非证据格式错误；保留现有进展，由平台排查 DEEPSONAR_VULNOLOGY_BIN 环境后恢复。`;
  }
  if (failedGates.includes("Vulnology.independent_evidence_required")) {
    return "Finding 创建方提交的 emit_finding.vulnology 仅作只读候选，不能替代独立核验；请由独立 review/test Job 在匹配当前 subject_revision 的 emit_fact.verification.vulnology 中提交核实后的证据前提与源码锚定。";
  }
  if (failedGates.includes("Vulnology.unfrozen_source_digest")) {
    return "Lean 4 核验的源码 SHA-256 与平台解析的权威冻结附件清单不一致；提交方自报摘要不作权威依据，请核对当前项目与修订版的已冻结共享资产 SHA-256 后重新提交。";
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
  const exampleRule = rule || "CWE-125";
  const isFindingGate =
    exampleRule === "finding.gate" || exampleRule === "finding" || exampleRule === "deeps.finding";
  const exampleJson = JSON.stringify(
    isFindingGate
      ? buildFindingGateExample()
      : {
          rule: exampleRule,
          sources: [{ path: "src/target.c", sha256: "<64位小写hex>", start_byte: 0, end_byte: 128 }],
          evidence: { in_scope: true },
        },
  );
  if (failedGates.length > 0) {
    return `Lean 4 内核拒绝规则 ${rule ?? "unknown"}，未通过门禁：${failedGates.join(", ")}。请核实对应前提并补充真实证据（或按门禁降档/改分类），严禁伪造布尔值，修正后重新提交。参考请求格式：${exampleJson}`;
  }
  return `Lean 4 内核拒绝规则 ${rule ?? "unknown"}（${error ?? status}）；请按规则结构补齐或修正 evidence 字段后重新提交。参考请求格式：${exampleJson}`;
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
  if (audit.would_block) {
    inc("deepsonar_vulnology_would_block_total", {
      mode: audit.mode,
      status: audit.status,
    });
  }
  if (audit.request_source === "host_auto_policy" || audit.request_source === "host_auto_mechanism") {
    inc("deepsonar_vulnology_auto_request_total", {
      source: audit.request_source,
      status: audit.status,
    });
  }
  if (audit.status === "unavailable") {
    inc("deepsonar_vulnology_platform_unavailable_total");
  }
  if (typeof audit.elapsed_ms === "number" && Number.isFinite(audit.elapsed_ms) && audit.elapsed_ms >= 0) {
    observe("deepsonar_vulnology_duration_seconds", audit.elapsed_ms / 1000, { status: audit.status });
  }
  return audit;
}

/** 调用常驻 Lean 4 内核执行形式化核验并生成结构化审计记录（支持自动组装与分级 fail-open）。 */
export async function evaluateVulnologyGate(
  finding: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
  opts: VulnologyGateOptions = {},
): Promise<VulnologyGateAudit> {
  const enabled = opts.enabled ?? config.vulnology.enabled;
  const autoRequestEnabled = opts.autoRequest ?? config.vulnology.autoRequest;
  const profile = opts.findingProfile ?? (typeof finding.profile === "string" ? finding.profile : null);
  const enforceProfiles = opts.enforceProfiles ?? config.vulnology.enforceProfiles;
  const enforced = resolveVulnologyEnforceMode(profile, opts.enforce ?? config.vulnology.enforce, enforceProfiles);
  const mustHaveRequest = profileRequiresVulnology(
    profile,
    opts.requireRequest ?? config.vulnology.requireRequest,
    opts.requireForProfiles ?? config.vulnology.requireForProfiles,
  );
  if (!enabled) return emptyAudit("disabled", enforced, false);

  const expectedRevision = nonEmptyText(opts.subjectRevision) || nonEmptyText(finding.subject_revision) || null;
  const humanOverride = opts.humanOverride ?? extractFindingOverride(finding, expectedRevision);

  let candidate = resolveVulnologyCandidate(finding, rows, opts);
  if (candidate.provenance_rejection) {
    const rej = candidate.provenance_rejection;
    const failedGates = [rej.gate];
    const wouldBlock = true;
    const blocking = enforced;
    return recordVulnologyMetric(
      emptyAudit(
        "rejected",
        enforced,
        blocking,
        rej.error,
        failedGates,
        formatVulnologyFailureReason("rejected", failedGates, rej.rule, rej.error),
        formatVulnologyCorrectionHint("rejected", failedGates, rej.rule, rej.error),
        {
          request_source: "none",
          source_fact_id: rej.source_fact_id,
          subject_revision: candidate.subject_revision,
          rule: rej.rule,
          would_block: wouldBlock,
          override: humanOverride,
        },
      ),
    );
  }

  let notApplicableReason: string | null = null;
  if (!candidate.request && autoRequestEnabled) {
    const autoBuilt = buildHostAutoVulnologyCandidate(finding, rows, opts);
    if (autoBuilt.candidate) {
      candidate = autoBuilt.candidate;
    } else if (autoBuilt.notApplicableReason) {
      notApplicableReason = autoBuilt.notApplicableReason;
    }
  }

  const request = candidate.request;
  if (!request) {
    if (notApplicableReason) {
      const rule = extractCweFromFinding(finding);
      return recordVulnologyMetric(
        emptyAudit(
          "not_applicable",
          enforced,
          false,
          notApplicableReason,
          ["Vulnology.not_applicable"],
          formatVulnologyFailureReason("not_applicable", ["Vulnology.not_applicable"], rule, notApplicableReason),
          formatVulnologyCorrectionHint("not_applicable", ["Vulnology.not_applicable"], rule, notApplicableReason),
          {
            request_source: "none",
            source_fact_id: null,
            subject_revision: candidate.subject_revision,
            rule,
            would_block: false,
            override: humanOverride,
          },
        ),
      );
    }
    const wouldBlock = mustHaveRequest;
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
          would_block: wouldBlock,
          override: humanOverride,
        },
      ),
    );
  }

  // 在调用外部 Lean 4 验证器之前，先完成平台权威冻结摘要解析（避免长 I/O 期间持有数据库事务）。
  let resolvedAuthoritative: readonly string[] | undefined = opts.authoritativeFrozenDigests;
  if (opts.resolveAuthoritativeDigests) {
    const findingIdStr = nonEmptyText(finding.id);
    if (candidate.independent_evidence_bound && findingIdStr && candidate.source_fact_id && candidate.source_job_id) {
      resolvedAuthoritative = await opts.resolveAuthoritativeDigests({
        findingId: findingIdStr,
        factId: candidate.source_fact_id,
        sourceJobId: candidate.source_job_id,
        subjectRevision: candidate.subject_revision,
      });
    } else {
      resolvedAuthoritative = [];
    }
  }
  const authoritativeDigests = normalizeAuthoritativeDigests(resolvedAuthoritative);
  const hasAuthoritativeList = authoritativeDigests.size > 0;

  const startedAt = Date.now();
  try {
    const { localSources, casSources, casBlobSources } = splitVulnologySources(request.sources);
    const hasLocalSources = localSources.length > 0;
    const hasCasSources = casSources.length > 0;
    const hasCasBlobSources = casBlobSources.length > 0;
    const effectiveProjectId =
      nonEmptyText(opts.projectId) || nonEmptyText(finding.project_id) || null;
    const casBlobPrecheck = validateCasBlobBindingsForProject(casBlobSources, {
      projectId: effectiveProjectId,
      authoritativeDigests,
      blobDir: opts.blobDir ?? config.vulnology.blobDir,
    });
    // 在调用外部 Lean 4 IPC 之前 fail closed：拒绝非法 URI、跨项目 traffic-evidence、符号链接与未授权/已撤销摘要。
    if (
      casBlobPrecheck.status === "security_rejected" ||
      casBlobPrecheck.status === "digest_mismatch"
    ) {
      const rule = request.rule ?? request.cwe ?? null;
      const failedGate = casBlobPrecheck.failed_gate ?? "SourceBinding.verification_failed";
      const failedGates = [failedGate];
      const errMsg = casBlobPrecheck.reason ?? "CAS Blob 引用未通过隔离校验";
      const wouldBlock = shouldVulnologyStatusBlock({
        status: "rejected",
        failedGates,
        independentEvidenceBound: candidate.independent_evidence_bound,
        sourcesAnchored: false,
        artifactAnchored: false,
        mustHaveRequest,
      });
      return recordVulnologyMetric(
        emptyAudit(
          "rejected",
          enforced,
          enforced && wouldBlock,
          errMsg,
          failedGates,
          formatVulnologyFailureReason("rejected", failedGates, rule, errMsg),
          formatVulnologyCorrectionHint("rejected", failedGates, rule, errMsg),
          {
            request_source: candidate.request_source,
            source_fact_id: candidate.source_fact_id,
            subject_revision: candidate.subject_revision,
            rule,
            would_block: wouldBlock,
            override: humanOverride,
          },
        ),
      );
    }

    // 仅将本地工作区文件来源及已完成前置核验锚定的结构化 cas_blob 传给 Lean 4；
    // 旧式 cas:// 路径与缺少权威清单的 cas_blob 一律剥离；无剩余来源时省略 sources 键。
    const forwardedSources = [
      ...localSources,
      ...(casBlobPrecheck.status === "anchored" ? casBlobSources : []),
    ];
    const clientRequest: VulnologyRequest =
      hasCasSources || hasCasBlobSources
        ? forwardedSources.length > 0
          ? { ...request, sources: forwardedSources }
          : {
              ...(request.rule !== undefined ? { rule: request.rule } : {}),
              ...(request.cwe !== undefined ? { cwe: request.cwe } : {}),
              ...(request.expect !== undefined ? { expect: request.expect } : {}),
              evidence: request.evidence,
            }
        : request;
    const client = getSharedClient(opts);
    const resp = await client.verify(clientRequest, opts.timeoutMs ?? config.vulnology.timeoutMs);
    const deductionProved = resp.verdict === "proved";
    const independentBound = candidate.independent_evidence_bound;
    const localVerifiedSources = Array.isArray(resp.verified_sources) ? resp.verified_sources : [];
    const hasAnyVerifiedLocal = localVerifiedSources.length > 0;
    const allLocalVerified = !hasLocalSources || hasAnyVerifiedLocal;
    const casResult = verifyCasBlobSourcesAgainstAuthoritative(casSources, authoritativeDigests);
    const casAnchored = casResult.status === "anchored";
    const casMismatch = casResult.status === "digest_mismatch";
    const casBlobAuthoritativeUnavailable = casBlobPrecheck.status === "authoritative_unavailable";
    const casAuthoritativeUnavailable =
      casResult.status === "authoritative_unavailable" || casBlobAuthoritativeUnavailable;
    const casBlobVerifiedByKernel =
      !hasCasBlobSources ||
      (casBlobPrecheck.status === "anchored" &&
        casBlobSources.every((b) =>
          localVerifiedSources.some((v) => v.sha256.toLowerCase() === b.sha256.toLowerCase()),
        ));
    const hasLocalMismatch =
      hasAnyVerifiedLocal &&
      hasAuthoritativeList &&
      !localVerifiedSources.every((src) => authoritativeDigests.has(src.sha256.toLowerCase()));
    const hasLocalAuthoritativeUnavailable = hasAnyVerifiedLocal && !hasAuthoritativeList;
    const verifiedSources = casAnchored
      ? [...localVerifiedSources, ...casResult.verified_sources]
      : localVerifiedSources;
    const sourcesAnchored = hasCasSources
      ? casAnchored && allLocalVerified && casBlobVerifiedByKernel
      : hasCasBlobSources
        ? casBlobVerifiedByKernel && allLocalVerified
        : hasAnyVerifiedLocal;
    const artifactAnchored =
      sourcesAnchored &&
      hasAuthoritativeList &&
      !hasLocalMismatch &&
      (!hasCasSources || casAnchored) &&
      (!hasCasBlobSources || casBlobPrecheck.status === "anchored");
    const formalVerified = deductionProved && independentBound && sourcesAnchored && artifactAnchored;

    const rawFailedGates = Array.isArray(resp.failed_gates) ? resp.failed_gates : [];
    const extraGates: string[] = [];
    let status: VulnologyGateStatus;
    let errMsg = resp.error ?? null;
    if (formalVerified) {
      status = "proved";
    } else if (deductionProved && !independentBound) {
      status = "rejected";
      extraGates.push("Vulnology.independent_evidence_required");
      errMsg = "Finding 创建方自报候选缺少独立复核 Fact 绑定，不能计为形式化证成";
    } else if (deductionProved && independentBound && (casMismatch || hasLocalMismatch)) {
      status = "rejected";
      extraGates.push("Vulnology.unfrozen_source_digest");
      errMsg = "核验源码或 CAS Blob SHA-256 与平台权威冻结附件清单不一致";
    } else if (deductionProved && independentBound && (casAuthoritativeUnavailable || hasLocalAuthoritativeUnavailable)) {
      status = "deduction_only";
      extraGates.push("Vulnology.authoritative_anchor_unavailable");
      errMsg = "缺少平台权威冻结附件清单，不采信提交方自报摘要，仅保留推导结论";
    } else if (deductionProved && independentBound && !sourcesAnchored) {
      status = "deduction_only";
      extraGates.push("Vulnology.unanchored_deduction");
      errMsg = "仅完成纯逻辑推导检查，未附带已核验源码或 CAS Blob SHA-256 锚定";
    } else if (deductionProved && independentBound && !artifactAnchored) {
      status = "rejected";
      extraGates.push("Vulnology.unfrozen_source_digest");
      errMsg = "核验源码 SHA-256 与平台权威冻结附件清单不一致";
    } else if (
      resp.verdict === "rejected" &&
      (candidate.request_source === "host_auto_policy" || candidate.request_source === "host_auto_mechanism") &&
      (rawFailedGates.some((g) => /unknown_rule|unsupported|not_found/i.test(g)) ||
        /unknown rule|unsupported rule|not found/i.test(errMsg ?? ""))
    ) {
      status = "not_applicable";
      extraGates.push("Vulnology.not_applicable");
    } else {
      status = resp.verdict === "safe" ? "safe" : "rejected";
      if (casMismatch || hasLocalMismatch) {
        extraGates.push("Vulnology.unfrozen_source_digest");
        errMsg = errMsg ?? "核验源码或 CAS Blob SHA-256 与平台权威冻结附件清单不一致";
      }
    }

    const failedGates = Array.from(new Set([...rawFailedGates, ...extraGates]));
    const rule = resp.rule ?? request.rule ?? request.cwe ?? null;
    const elapsedMs = typeof resp.elapsed_ms === "number" ? resp.elapsed_ms : Math.max(0, Date.now() - startedAt);
    const wouldBlock = shouldVulnologyStatusBlock({
      status,
      failedGates,
      independentEvidenceBound: independentBound,
      sourcesAnchored,
      artifactAnchored,
      mustHaveRequest,
    });
    const blocking = enforced && wouldBlock;
    return recordVulnologyMetric({
      status,
      mode: enforced ? "enforce" : "advisory",
      deduction_proved: deductionProved,
      independent_evidence_bound: independentBound,
      sources_anchored: sourcesAnchored,
      artifact_anchored: artifactAnchored,
      formal_verified: formalVerified,
      enforced,
      would_block: wouldBlock,
      blocking,
      override: humanOverride,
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
    // 平台故障/超时/背压统一降级为 unavailable 且永不阻断（formal_verified 保持 false）。
    const msg = err instanceof Error ? err.message : String(err);
    const rule = request.rule ?? request.cwe ?? null;
    const audit = emptyAudit(
      "unavailable",
      enforced,
      false,
      msg,
      ["Vulnology.verifier_unavailable"],
      formatVulnologyFailureReason("unavailable", ["Vulnology.verifier_unavailable"], rule, msg),
      formatVulnologyCorrectionHint("unavailable", ["Vulnology.verifier_unavailable"], rule, msg),
      {
        request_source: candidate.request_source,
        source_fact_id: candidate.source_fact_id,
        subject_revision: candidate.subject_revision,
        rule,
        would_block: false,
        override: humanOverride,
      },
    );
    audit.elapsed_ms = Math.max(0, Date.now() - startedAt);
    return recordVulnologyMetric(audit);
  }
}

export type PreparedVulnologyEval = {
  finding: Record<string, unknown>;
  rows: readonly Record<string, unknown>[];
  opts: VulnologyGateOptions;
};

/**
 * 在数据库事务外执行 Lean 4 核验（#1809），严禁持有 Postgres 行锁等待外部子进程 IPC。
 */
export async function preEvaluateVulnologyOutsideTx(
  db: unknown,
  input: {
    projectId: string | null | undefined;
    finding: Record<string, unknown>;
    rows: readonly Record<string, unknown>[];
    subjectRevision?: string | null;
    originJobId?: string | null;
    qualifiedFactIds?: readonly string[];
    opts?: VulnologyGateOptions;
  },
): Promise<VulnologyGateAudit> {
  return evaluateVulnologyGate(input.finding, input.rows, {
    ...(input.opts ?? {}),
    projectId: input.projectId ?? input.opts?.projectId,
    subjectRevision: input.subjectRevision ?? input.opts?.subjectRevision,
    originJobId: input.originJobId ?? input.opts?.originJobId,
    qualifiedFactIds: input.qualifiedFactIds ?? input.opts?.qualifiedFactIds,
    resolveAuthoritativeDigests:
      input.opts?.resolveAuthoritativeDigests ??
      createAuthoritativeVulnologyDigestResolver(db, input.projectId),
  });
}

/**
 * 将已完成的 Vulnology 审计结果纯同步应用到确认策略对象（不执行任何外部 IPC）。
 */
export function applyPrecomputedVulnologyAuditToConfirm(
  audit: VulnologyGateAudit,
  evidence: {
    vulnology?: Record<string, unknown>;
  },
  gate: FactFirstGateResult,
  strategy: VerificationStrategyDecision,
): VulnologyGateAudit {
  if (!strategy.ok || audit.status === "disabled") return audit;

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

/**
 * 在 Verify 确认主路径（`strategy.ok === true`）挂载形式化验证结果。
 * 若调用方已通过 `precomputedAudit` 在数据库事务外完成外部 Lean 4 IPC，则直接同步套用，零事务内阻塞。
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
  opts: VulnologyGateOptions & { precomputedAudit?: VulnologyGateAudit | null } = {},
): Promise<VulnologyGateAudit> {
  if (!strategy.ok) {
    const profile = opts.findingProfile ?? (typeof finding.profile === "string" ? finding.profile : null);
    const enforced = resolveVulnologyEnforceMode(
      profile,
      opts.enforce ?? config.vulnology.enforce,
      opts.enforceProfiles ?? config.vulnology.enforceProfiles,
    );
    return emptyAudit("disabled", enforced, false);
  }
  if (opts.precomputedAudit) {
    return applyPrecomputedVulnologyAuditToConfirm(opts.precomputedAudit, evidence, gate, strategy);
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
  return applyPrecomputedVulnologyAuditToConfirm(audit, evidence, gate, strategy);
}

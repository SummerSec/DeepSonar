/**
 * Finding 详情中的 DeepSonar-Vulnology 形式化验证只读视图投影（#1581）。
 * - 纯读取 `finding.raw_json.verification_state.vulnology` 或最近验证轮次快照；
 * - 绝不改写 Finding 的 `verify_status` 或人工 `disposition`；
 * - 显式区分平台验证器不可用（`unavailable`）与证据前提未通过（`rejected`）。
 */
import type { FindingDetail } from "./api";

export type VulnologyStatus =
  | "proved"
  | "deduction_only"
  | "safe"
  | "rejected"
  | "not_applicable"
  | "skipped_no_request"
  | "unavailable"
  | "unknown";

export type VulnologyOverrideView = {
  actor_id: string;
  reason: string;
  overridden_at: string;
  subject_revision: string | null;
  prior_status: string | null;
};

export type VulnologyVerifiedSourceView = {
  path: string;
  sha256: string;
  start_byte: number;
  end_byte: number;
  byte_count: number;
};

export type VulnologyProjection = {
  status: VulnologyStatus;
  mode: "advisory" | "enforce";
  deduction_proved: boolean | null;
  independent_evidence_bound: boolean | null;
  sources_anchored: boolean | null;
  artifact_anchored: boolean | null;
  formal_verified: boolean;
  blocking: boolean;
  would_block: boolean;
  is_platform_fault: boolean;
  override: VulnologyOverrideView | null;
  status_label: string;
  mode_label: string;
  grounding_label: string;
  summary: string;
  boundary_note: string;
  request_source: string | null;
  source_fact_id: string | null;
  subject_revision: string | null;
  rule: string | null;
  verdict: string | null;
  lifted_parents: string[];
  failed_gates: string[];
  axioms: string[];
  verified_sources: VulnologyVerifiedSourceView[];
  elapsed_ms: number | null;
  reason: string | null;
  correction_hint: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseSources(value: unknown): VulnologyVerifiedSourceView[] {
  if (!Array.isArray(value)) return [];
  const out: VulnologyVerifiedSourceView[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec || typeof rec.path !== "string" || typeof rec.sha256 !== "string") continue;
    out.push({
      path: rec.path,
      sha256: rec.sha256,
      start_byte: Number.isFinite(Number(rec.start_byte)) ? Number(rec.start_byte) : 0,
      end_byte: Number.isFinite(Number(rec.end_byte)) ? Number(rec.end_byte) : 0,
      byte_count: Number.isFinite(Number(rec.byte_count)) ? Number(rec.byte_count) : 0,
    });
  }
  return out;
}

function normalizeStatus(raw: unknown): VulnologyStatus | "disabled" {
  if (raw === "disabled") return "disabled";
  if (
    raw === "proved" ||
    raw === "deduction_only" ||
    raw === "safe" ||
    raw === "rejected" ||
    raw === "not_applicable" ||
    raw === "skipped_no_request" ||
    raw === "unavailable"
  ) {
    return raw;
  }
  return "unknown";
}

const STATUS_META: Record<VulnologyStatus, { label: string; summary: string }> = {
  proved: {
    label: "形式化证成",
    summary: "在独立证据与冻结源码 SHA-256 锚定前提下，Lean 4 内核完成定理检验。",
  },
  deduction_only: {
    label: "仅推导通过",
    summary: "Lean 4 在独立 Fact 给定的结构化前提下完成推导，但未附带已核验源码与冻结 Artifact 摘要锚定，不构成源码证据确认。",
  },
  safe: {
    label: "规则判安全",
    summary: "Lean 4 内核按当前证据前提判定为安全状态，未构成漏洞证成。",
  },
  rejected: {
    label: "门禁未通过",
    summary: "提交的证据前提或门禁不满足规则要求，需要核实真实前提或补证。",
  },
  not_applicable: {
    label: "规则暂不适用",
    summary: "当前 Finding 暂未命中支持的形式化规则，或缺少该机制规则所需的结构化字段，不阻断正常技术确认。",
  },
  skipped_no_request: {
    label: "未提交证明块",
    summary: "本次核验未附带结构化 vulnology 证据块，未触发 Lean 4 核验。",
  },
  unavailable: {
    label: "验证器暂不可用",
    summary: "平台侧 Lean 4 验证进程异常或环境未就绪，属于平台故障，非证据错误。",
  },
  unknown: {
    label: "状态未知",
    summary: "已记录形式化验证审计字段，但未返回可识别结论。",
  },
};

function extractRawVulnologyAuditWithSource(
  detail: Pick<FindingDetail, "finding" | "verification_rounds"> | null | undefined,
): { raw: Record<string, unknown>; source: "current" | "round" } | null {
  if (!detail) return null;
  const rawJson = asRecord(detail.finding?.raw_json);
  const state = asRecord(rawJson?.verification_state);
  const direct = asRecord(state?.vulnology);
  if (direct) return { raw: direct, source: "current" };
  const rounds = Array.isArray(detail.verification_rounds) ? detail.verification_rounds : [];
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const snap = asRecord((rounds[i] as unknown as Record<string, unknown>)?.evidence_snapshot_json);
    const fromRound = asRecord(snap?.vulnology);
    if (fromRound) return { raw: fromRound, source: "round" };
  }
  return null;
}

export function extractRawVulnologyAudit(
  detail: Pick<FindingDetail, "finding" | "verification_rounds"> | null | undefined,
): Record<string, unknown> | null {
  return extractRawVulnologyAuditWithSource(detail)?.raw ?? null;
}

export type VulnologyIdleStatus = "not_executed" | "disabled";

export type VulnologyPanelState =
  | { kind: "audit"; view: VulnologyProjection }
  | {
      kind: "idle";
      status: VulnologyIdleStatus;
      status_label: string;
      mode_label: string;
      summary: string;
      boundary_note: string;
    };

export function projectFindingVulnologyPanelState(
  detail: Pick<FindingDetail, "finding" | "verification_rounds"> | null | undefined,
): VulnologyPanelState | null {
  if (!detail?.finding) return null;
  const entry = extractRawVulnologyAuditWithSource(detail);
  if (entry) {
    if (normalizeStatus(entry.raw.status) === "disabled") {
      if (entry.source === "round") {
        return {
          kind: "idle",
          status: "disabled",
          status_label: "历史轮次关闭",
          mode_label: "历史记录",
          summary:
            "历史验证轮次记录当时未启用 DeepSonar-Vulnology 形式化验证，当前无最新记录（不代表当前环境开关状态）。",
          boundary_note:
            "历史轮次记录仅反映当时状态，不代表当前环境开关，也不影响独立技术验证或人工处置。",
        };
      }
      return {
        kind: "idle",
        status: "disabled",
        status_label: "记录时关闭",
        mode_label: "未启用核验",
        summary:
          "该发现最近一次验证记录时未启用 DeepSonar-Vulnology 形式化验证，未执行 Lean 4 核验（不代表当前环境开关状态）。",
        boundary_note:
          "该记录仅反映当时验证状态，不代表当前环境开关，也不影响独立技术验证或人工处置。",
      };
    }
    const view = projectFindingVulnology(detail);
    return view ? { kind: "audit", view } : null;
  }

  const rawJson = asRecord(detail.finding.raw_json);
  const state = asRecord(rawJson?.verification_state);
  const eligibility = state?.eligibility;
  const minSev =
    typeof state?.min_verify_severity === "string" && state.min_verify_severity.trim()
      ? state.min_verify_severity.trim()
      : null;
  const verifyStatus = detail.finding.verify_status;

  let modeLabel = "无审计记录";
  let statusLabel = "未记录";
  let summary =
    "该发现未包含形式化验证审计记录（缺失历史审计不等同于从未执行，也不改变既有验证或人工处置结论）。";

  if (eligibility === "below_min_verify_severity") {
    statusLabel = "豁免自动验证";
    summary = minSev
      ? `当前发现低于自动验证级别阈值（${minSev}），豁免自动验证，当前无形式化验证审计记录。`
      : "当前发现低于自动验证级别阈值，豁免自动验证，当前无形式化验证审计记录。";
  } else if (verifyStatus === "pending" || verifyStatus === "verifying") {
    statusLabel = "待核验";
    summary = "当前尚未记录形式化验证审计，形式化验证在独立验证确认阶段触发。";
  } else if (verifyStatus === "confirmed") {
    statusLabel = "未记录";
    summary = "该确认发现未包含形式化验证审计记录（缺失历史审计不等同于从未执行）。";
  }

  return {
    kind: "idle",
    status: "not_executed",
    status_label: statusLabel,
    mode_label: modeLabel,
    summary,
    boundary_note: "形式化验证仅在独立验证确认阶段作条件可靠性核验，不改写 verify_status 或人工处置。",
  };
}

export function projectFindingVulnology(
  detail: Pick<FindingDetail, "finding" | "verification_rounds"> | null | undefined,
): VulnologyProjection | null {
  const raw = extractRawVulnologyAudit(detail);
  if (!raw) return null;
  const status = normalizeStatus(raw.status);
  if (status === "disabled") return null;
  const mode: "advisory" | "enforce" = raw.mode === "enforce" ? "enforce" : "advisory";
  const meta = STATUS_META[status];
  const verifiedSources = parseSources(raw.verified_sources);
  const formalVerified = raw.formal_verified === true;
  const optBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  const deductionProved = optBool(raw.deduction_proved);
  const independentBound = optBool(raw.independent_evidence_bound);
  const sourcesAnchored = optBool(raw.sources_anchored);
  const artifactAnchored = optBool(raw.artifact_anchored);
  const requestSource =
    typeof raw.request_source === "string" && raw.request_source.trim() ? raw.request_source.trim() : null;
  const rawOverride = asRecord(raw.override);
  const override: VulnologyOverrideView | null =
    rawOverride &&
    typeof rawOverride.actor_id === "string" &&
    typeof rawOverride.reason === "string" &&
    typeof rawOverride.overridden_at === "string"
      ? {
          actor_id: rawOverride.actor_id,
          reason: rawOverride.reason,
          overridden_at: rawOverride.overridden_at,
          subject_revision:
            typeof rawOverride.subject_revision === "string" && rawOverride.subject_revision.trim()
              ? rawOverride.subject_revision.trim()
              : null,
          prior_status:
            typeof rawOverride.prior_status === "string" && rawOverride.prior_status.trim()
              ? rawOverride.prior_status.trim()
              : null,
        }
      : null;
  const groundingLabel =
    status === "not_applicable"
      ? "规则暂不适用（已分级放行）"
      : independentBound === null
        ? "历史记录（未经独立绑定与锚定校验）"
        : formalVerified && independentBound && sourcesAnchored === true && artifactAnchored === true
          ? "推导成立 · 独立证据与冻结源码锚定"
          : status === "deduction_only"
            ? sourcesAnchored === true && artifactAnchored === false
              ? "仅推导通过（缺少平台权威冻结附件锚定）"
              : requestSource === "host_auto_policy"
                ? "宿主自动策略推导（非源码级证成）"
                : requestSource === "host_auto_mechanism"
                  ? "宿主自动机制推导（未锚定源码）"
                  : "仅纯逻辑推导通过（未锚定源码）"
            : deductionProved === true && !independentBound
              ? "仅创建方候选推导（非独立核验）"
              : deductionProved === true && sourcesAnchored === true && artifactAnchored === false
                ? "源码摘要与平台权威清单不一致"
                : requestSource === "maker_finding_candidate"
                  ? "来源：创建方只读候选"
                  : requestSource === "host_auto_policy"
                    ? "来源：宿主自动策略核验"
                    : requestSource === "host_auto_mechanism"
                      ? "来源：宿主自动机制核验"
                      : "未正式证成";
  return {
    status,
    mode,
    deduction_proved: deductionProved,
    independent_evidence_bound: independentBound,
    sources_anchored: sourcesAnchored,
    artifact_anchored: artifactAnchored,
    formal_verified: formalVerified,
    blocking: raw.blocking === true,
    would_block: raw.would_block === true,
    is_platform_fault: status === "unavailable",
    override,
    status_label: meta.label,
    mode_label: mode === "enforce" ? "强制硬门" : "观察兼容模式",
    grounding_label: groundingLabel,
    summary: meta.summary,
    boundary_note: "条件可靠性边界：仅验证给定证据前提下的推导严密性，不替代动态复现、独立 Verify 或人工处置。",
    request_source: requestSource,
    source_fact_id: typeof raw.source_fact_id === "string" && raw.source_fact_id.trim() ? raw.source_fact_id.trim() : null,
    subject_revision:
      typeof raw.subject_revision === "string" && raw.subject_revision.trim() ? raw.subject_revision.trim() : null,
    rule: typeof raw.rule === "string" && raw.rule.trim() ? raw.rule.trim() : null,
    verdict: typeof raw.verdict === "string" && raw.verdict.trim() ? raw.verdict.trim() : null,
    lifted_parents: stringList(raw.lifted_parents),
    failed_gates: stringList(raw.failed_gates),
    axioms: stringList(raw.axioms),
    verified_sources: verifiedSources,
    elapsed_ms: typeof raw.elapsed_ms === "number" && Number.isFinite(raw.elapsed_ms) ? raw.elapsed_ms : null,
    reason: typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() : null,
    correction_hint:
      typeof raw.correction_hint === "string" && raw.correction_hint.trim()
        ? raw.correction_hint.trim()
        : null,
  };
}

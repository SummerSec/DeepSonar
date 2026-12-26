/**
 * Finding 影响语义拆分（observed_impact vs potential_impact）与候选证据质量门禁（#590 + P4）。
 *
 * 核心原则：
 * - `observed_impact`：本轮实证已观测到的真实影响，是定级（severity_rationale）与确认门（evaluateImpactForConfirm）唯一可采信的影响依据；
 * - `potential_impact`：依赖额外假设或未在当前环境复现的潜在影响，绝不冒充已发生结果或单独过门；
 * - `emit_finding` 候选质量门禁：对安全 profile 候选（`security.vulnerability` / `security.misconfig` / `security.secret`）检查实证证据句柄、弱信号与已实证影响，不合规时返回可修正 ControlInputError（映射为 RepairFeedback），单次拒绝绝不中止当前 Job。
 */
import type { FindingImpact as SharedFindingImpact } from "@deepsonar/shared-types";
import { CONTROL_INPUT_ERROR_CODES, ControlInputError } from "./control-input.js";
import { validateDeterministicPocSpec } from "./deterministic-poc-verifier.js";
import { countFrozenJobSkillCatalog, type FrozenJobSkillCatalog } from "./job-skill-catalog.js";
import { profileRequiresEvidencePair, textField } from "./verify-fact-gate.js";

export type FindingImpact = SharedFindingImpact;

export type ImpactConfirmDecision = {
  ok: boolean;
  required_missing: string[];
  reasons: string[];
  grounded_impact: string | null;
  potential_only: boolean;
  severity_rationale_grounded: boolean;
};

export type SkillDiscoveryReferenceHint = {
  source_count: number;
  module_count: number;
  tools: readonly string[];
};

const SKILL_DISCOVERY_TOOL_ORDER = ["search_skills", "list_available_skills", "pull_skill"] as const;

export function resolveOptionalSkillDiscoveryHint(
  job: Record<string, unknown>,
): SkillDiscoveryReferenceHint | undefined {
  const snapshot = job.agent_snapshot_json;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined;
  const record = snapshot as {
    platform_tools?: unknown;
    job_skill_catalog?: FrozenJobSkillCatalog | null;
  };
  if (!Array.isArray(record.platform_tools)) return undefined;
  const allowed = new Set(record.platform_tools.filter((tool): tool is string => typeof tool === "string"));
  const tools = SKILL_DISCOVERY_TOOL_ORDER.filter((tool) => allowed.has(tool));
  if (tools.length === 0) return undefined;
  const projectId = typeof job.project_id === "string" ? job.project_id : "";
  const counts = countFrozenJobSkillCatalog(record.job_skill_catalog, projectId);
  if (counts.sourceCount <= 0 || counts.moduleCount <= 0) return undefined;
  return {
    source_count: counts.sourceCount,
    module_count: counts.moduleCount,
    tools,
  };
}

export type FindingEvidenceAdmissionInput = {
  profile: string;
  title?: string | null;
  summary?: string | null;
  location?: string | null;
  evidence_refs?: readonly string[] | null;
  impact?: FindingImpact | null;
  /** 外部来源/历史迁移或绑定已有 Artifact 句柄时的已解析实证句柄（如 outcome_claim / vulnology.sources / derived_from_finding_ids）。 */
  linked_evidence_handles?: readonly string[] | null;
  /** 可选确定性复现规范原文；若非空，必须通过 validateDeterministicPocSpec 校验后才视作有效证据。 */
  deterministic_poc?: unknown;
  /** 是否已附带经预检通过的确定性复现规范（仅在直接调用方已预检时使用，不跳过 deterministic_poc 校验）。 */
  has_deterministic_poc?: boolean;
  /** 可选、非阻塞的冻结外部 Skill 纯计数发现指针（零自由文本，不构成准入前提）。 */
  skill_discovery_hint?: SkillDiscoveryReferenceHint | null;
};

export type FindingEvidenceAdmissionResult =
  | { ok: true; locatable_evidence_refs: string[]; grounded_impact: string | null }
  | {
      ok: false;
      code: "finding_evidence_insufficient" | "finding_impact_ungrounded";
      path: string;
      message: string;
      expected: Record<string, unknown>;
      observed_shape: Record<string, unknown>;
    };

const KNOWN_ISSUE_PATTERNS: RegExp[] = [
  /\bTODO\s*\(\s*([^)]+)\)/gi,
  /\bFIXME\s*\(\s*([^)]+)\)/gi,
  /\bcrbug\.com\/(\d+)\b/gi,
  /\bbugs\.chromium\.org\/p\/chromium\/issues\/detail\?id=(\d+)\b/gi,
  /\bCVE-\d{4}-\d{4,7}\b/gi,
];

/** 明确标示“仅潜在/未验证假设”的措辞，用于阻止把 potential_impact 冒充为已发生定级依据。 */
const SPECULATIVE_ONLY_IMPACT_RE =
  /^(?:potential(?:ly)?|theoretical(?:ly)?|might|may|could\s+possibly|in\s+theory|unverified|hypothetical|潜在|理论上|可能(?:存在|导致)|尚未验证|推测)/iu;

/** 可定位实证证据引用形式（100% 域无关：UUID、URI、文件:行号、偏移/符号/回执/摘要锚点）。 */
const LOCATABLE_EVIDENCE_REF_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z][a-z0-9+.-]{1,31}:\/\/\S+|(?:artifact|evidence|fact|job|attempt|shared|file|blob|oast|logcat|crash|trace|poc|seed|http|https|intent|apk|ipa|elf|macho|pe):[A-Za-z0-9._:/@?&=+#%-]{2,}|sha256:[a-f0-9]{64}|(?:\/|\.{1,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?::\d+(?:-\d+)?)?(?:#\S+)?|[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12}:\d+(?:-\d+)?|0x[0-9a-f]+(?:@[A-Za-z0-9._/-]+)?)$/iu;

/** 仅弱信号（无实证行为/崩溃/差分/调用链依据，仅凭注释/函数名/单行命中）。 */
const WEAK_SIGNAL_ONLY_REF_RE =
  /^(?:todo|fixme|comment|grep|regex|line[_\s-]?hit|dangerous[_\s-]?func(?:tion)?|weak[_\s-]?signal|heuristic|guess|placeholder|none|n\/a|tbd|unknown|todo_or_fixme_comment|dangerous_function_presence|line_hit_only|comment_only)(?::.*)?$/iu;

const WEAK_SIGNAL_PROSE_RE =
  /(?:仅发现\s*(?:TODO|FIXME|注释|危险函数)|单纯行号命中|未验证(?:的)?(?:猜想|猜测|假设)|仅凭(?:函数名|关键字|正则|注释)|only\s+(?:a\s+)?(?:todo|fixme|comment|line\s+hit|dangerous\s+function\s+presence))/iu;

function optionalText(value: unknown): string | undefined {
  const text = textField(value);
  return text.length > 0 ? text : undefined;
}

function normalizeTextForCompare(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ");
}

export function normalizeFindingImpact(raw: unknown): FindingImpact | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const preconditions = Array.isArray(o.preconditions)
    ? o.preconditions.map((v) => String(v).trim()).filter(Boolean).slice(0, 32)
    : [];
  const known = Array.isArray(o.known_issue_refs)
    ? o.known_issue_refs.map((v) => String(v).trim()).filter(Boolean).slice(0, 32)
    : [];
  const observedImpact = optionalText(o.observed_impact);
  const potentialImpact = optionalText(o.potential_impact);
  const impactFlow = optionalText(o.impact_flow);
  const severityRationale = optionalText(o.severity_rationale);
  const impact: FindingImpact = {
    ...(optionalText(o.attacker_entry) ? { attacker_entry: optionalText(o.attacker_entry) } : {}),
    ...(optionalText(o.victim_resource) ? { victim_resource: optionalText(o.victim_resource) } : {}),
    ...(impactFlow ? { impact_flow: impactFlow } : {}),
    ...(observedImpact ? { observed_impact: observedImpact } : {}),
    ...(potentialImpact ? { potential_impact: potentialImpact } : {}),
    ...(severityRationale ? { severity_rationale: severityRationale } : {}),
    ...(preconditions.length > 0 ? { preconditions } : {}),
    ...(known.length > 0 ? { known_issue_refs: known } : {}),
    ...(optionalText(o.impact_waiver) ? { impact_waiver: optionalText(o.impact_waiver) } : {}),
  };
  return Object.keys(impact).length > 0 ? impact : undefined;
}

/**
 * 解析唯一可用于定级与确认门的「已实证影响」：
 * - 优先读取 `observed_impact`；
 * - 若未提供 `observed_impact`，仅当 `impact_flow` 非空且不等于未验证 `potential_impact`、也不属于纯推测措辞时，将 `impact_flow` 作为已实证影响；
 * - `potential_impact` 永远不会自动升级为已实证影响。
 */
export function resolveGroundedObservedImpact(impact: FindingImpact | null | undefined): string | null {
  if (!impact) return null;
  const observed = textField(impact.observed_impact);
  const potential = textField(impact.potential_impact);
  const flow = textField(impact.impact_flow);

  if (observed.length > 0) {
    if (potential.length > 0 && normalizeTextForCompare(observed) === normalizeTextForCompare(potential)) {
      return null;
    }
    return observed;
  }

  if (flow.length > 0) {
    if (potential.length > 0 && normalizeTextForCompare(flow) === normalizeTextForCompare(potential)) {
      return null;
    }
    if (potential.length > 0 && SPECULATIVE_ONLY_IMPACT_RE.test(flow)) {
      return null;
    }
    return flow;
  }

  return null;
}

/**
 * 校验 `severity_rationale` 是否只以 `observed_impact` 为依据，未把未验证 `potential_impact` 冒充为已发生定级理由。
 */
export function isSeverityRationaleGrounded(impact: FindingImpact | null | undefined): {
  ok: boolean;
  reason?: string;
} {
  if (!impact) return { ok: true };
  const rationale = textField(impact.severity_rationale);
  if (!rationale) return { ok: true };

  const grounded = resolveGroundedObservedImpact(impact);
  const potential = textField(impact.potential_impact);
  const waiver = textField(impact.impact_waiver);

  if (!grounded && !waiver) {
    return {
      ok: false,
      reason: "severity_rationale 缺少对应的 observed_impact（或已实证 impact_flow），不得仅凭 potential_impact 定级",
    };
  }
  if (potential.length > 0) {
    const normRationale = normalizeTextForCompare(rationale);
    const normPotential = normalizeTextForCompare(potential);
    const normGrounded = grounded ? normalizeTextForCompare(grounded) : "";
    if (normRationale === normPotential) {
      return {
        ok: false,
        reason: "severity_rationale 不得直接复制未验证的 potential_impact，必须基于本轮 observed_impact 给出定级依据",
      };
    }
    if (
      normPotential.length >= 16
      && normRationale.includes(normPotential)
      && (!normGrounded || !normRationale.includes(normGrounded.slice(0, Math.min(normGrounded.length, 24))))
    ) {
      return {
        ok: false,
        reason: "severity_rationale 仅引用了未验证的 potential_impact 而未锚定 observed_impact，不得将潜在假设计入严重度定级",
      };
    }
  }
  return { ok: true };
}

export function extractKnownIssueRefs(...texts: Array<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const pattern of KNOWN_ISSUE_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) != null) {
        const token = match[0].trim();
        if (token) found.add(token);
        if (found.size >= 32) return [...found];
      }
    }
  }
  return [...found];
}

export function evaluateImpactForConfirm(
  findingProfile: string | null | undefined,
  impact: FindingImpact | null | undefined,
): ImpactConfirmDecision {
  if (!profileRequiresEvidencePair(findingProfile)) {
    return {
      ok: true,
      required_missing: [],
      reasons: [],
      grounded_impact: resolveGroundedObservedImpact(impact),
      potential_only: false,
      severity_rationale_grounded: true,
    };
  }
  const grounded = resolveGroundedObservedImpact(impact);
  const potential = textField(impact?.potential_impact);
  const waiver = textField(impact?.impact_waiver);
  const rationaleCheck = isSeverityRationaleGrounded(impact);
  const missing: string[] = [];
  const reasons: string[] = [];

  const potentialOnly = !grounded && !waiver && potential.length > 0;
  if (!grounded && !waiver) {
    missing.push("impact_flow");
    if (potentialOnly) {
      missing.push("observed_impact");
      reasons.push(
        "仅有 potential_impact（潜在未验证影响）不能通过确认门；请补充本轮实证观测到的 impact.observed_impact（或 impact.impact_flow），或提供显式 impact_waiver",
      );
    } else {
      reasons.push(
        "security.vulnerability confirmed 需要非空 impact.observed_impact / impact.impact_flow，或显式 impact_waiver",
      );
    }
  }
  if (!rationaleCheck.ok) {
    missing.push("severity_rationale_grounded");
    reasons.push(rationaleCheck.reason ?? "severity_rationale 必须基于 observed_impact");
  }
  return {
    ok: missing.length === 0,
    required_missing: [...new Set(missing)],
    reasons,
    grounded_impact: grounded,
    potential_only: potentialOnly,
    severity_rationale_grounded: rationaleCheck.ok,
  };
}

/** 判定单条 evidence_ref 是否属于可定位实证句柄（非空白、非弱信号占位符、具备可复查定位结构）。 */
export function isLocatableEvidenceRef(raw: unknown): boolean {
  const ref = textField(raw);
  if (ref.length < 3) return false;
  if (WEAK_SIGNAL_ONLY_REF_RE.test(ref)) return false;
  return LOCATABLE_EVIDENCE_REF_RE.test(ref);
}

/** 筛选全部可定位的实证证据引用。 */
export function extractLocatableEvidenceRefs(refs: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(refs)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of refs) {
    const trimmed = textField(item);
    if (!trimmed || !isLocatableEvidenceRef(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function attachOptionalSkillReference(
  rejection: Extract<FindingEvidenceAdmissionResult, { ok: false }>,
  hint: SkillDiscoveryReferenceHint | null | undefined,
): Extract<FindingEvidenceAdmissionResult, { ok: false }> {
  if (!hint || hint.module_count <= 0 || hint.source_count <= 0 || hint.tools.length === 0) {
    return rejection;
  }
  const tools = [...hint.tools];
  return {
    ...rejection,
    message: `${rejection.message}（可选参考：本任务冻结目录包含 ${hint.source_count} 个外部技能源、${hint.module_count} 个模块，可按需通过 ${tools.join(" / ")} 查询方法论；此参考非提交前置条件。）`,
    expected: {
      ...rejection.expected,
      optional_skill_reference: {
        source_count: hint.source_count,
        module_count: hint.module_count,
        tools,
        blocking: false,
      },
    },
  };
}

/**
 * `emit_finding` 候选质量门禁（覆盖 `security.vulnerability` / `security.misconfig` / `security.secret`）：
 * 1. 要求至少 1 条可定位的实证证据引用（`evidence_refs` 或已关联实证句柄，如 Fact/Artifact/源码锚点/留存 URI/确定性 PoC 规范）；
 * 2. 拒绝仅包含弱信号占位符、缺少已实证影响（含省略 `impact`）或将未验证 `potential_impact` 冒充已实证影响的提案；
 * 3. 返回结构化可修正错误供 `RepairFeedback` 同会话闭环，不终止当前 Job；可选附带非阻塞纯计数外部 Skill 查询指针。
 */
export function evaluateFindingCandidateEvidenceGate(
  input: FindingEvidenceAdmissionInput,
): FindingEvidenceAdmissionResult {
  // 若携带 deterministic_poc，无论哪个 profile 均先执行结构、防恒真、阴性对照、effect_state 与 replay_policy 校验，
  // 防止恒真/非法/不可重放规范绕过门禁或落盘污染验证队列。
  let hasValidDeterministicPoc = input.has_deterministic_poc === true;
  if (input.deterministic_poc !== undefined && input.deterministic_poc !== null) {
    const pocValidation = validateDeterministicPocSpec(input.deterministic_poc, {
      findingId: "",
      subjectRevision: "",
    });
    if (!pocValidation.ok) {
      return attachOptionalSkillReference(
        {
          ok: false,
          code: "finding_evidence_insufficient",
          path: "deterministic_poc",
          message: `deterministic_poc 未通过防伪造与托管安全校验（${pocValidation.error_codes.join(", ")}）：${pocValidation.reasons.join("；")}。请修正复现规范（补齐独立阴性 control_baseline、具体可判定预言机，且不得提交 effect_pending/unknown 或 replay_policy=never）后使用新 Idempotency-Key 重试。`,
          expected: {
            kind: "valid_deterministic_poc_spec",
            error_codes: pocValidation.error_codes,
            reasons: pocValidation.reasons,
            required: [
              "非空且独立于触发命令的 control_baseline",
              "非恒真 expected_oracle（拒绝 exit 0、.*、过短或与对照重叠的断言）",
              "effect_state 不得为 effect_pending/unknown，replay_policy 不得为 never",
            ],
          },
          observed_shape: {
            deterministic_poc_valid: false,
            error_codes: pocValidation.error_codes,
          },
        },
        input.skill_discovery_hint,
      );
    }
    hasValidDeterministicPoc = true;
  }

  const profile = textField(input.profile);
  if (!profileRequiresEvidencePair(profile)) {
    return {
      ok: true,
      locatable_evidence_refs: extractLocatableEvidenceRefs(input.evidence_refs),
      grounded_impact: resolveGroundedObservedImpact(input.impact),
    };
  }

  const rawRefs = Array.isArray(input.evidence_refs) ? input.evidence_refs.map((r) => textField(r)).filter(Boolean) : [];
  const locatableRefs = extractLocatableEvidenceRefs(rawRefs);
  const linkedHandles = Array.isArray(input.linked_evidence_handles)
    ? input.linked_evidence_handles.map((h) => textField(h)).filter(Boolean)
    : [];
  const hasLocatableEvidence =
    locatableRefs.length > 0 || linkedHandles.length > 0 || hasValidDeterministicPoc;

  if (!hasLocatableEvidence) {
    const weakOnly = rawRefs.length > 0 && rawRefs.every((ref) => WEAK_SIGNAL_ONLY_REF_RE.test(ref));
    return attachOptionalSkillReference(
      {
        ok: false,
        code: "finding_evidence_insufficient",
        path: "evidence_refs",
        message: weakOnly
          ? `${profile} 候选不能仅提交弱信号占位符（如 TODO/注释/危险函数名/行号命中占位）；请提供至少 1 条可定位的实证证据引用（如 Fact UUID、留存产物 URI、file:line 源码位置、崩溃/响应摘要或 deterministic_poc）后使用新 Idempotency-Key 重试。`
          : `${profile} 候选缺少可定位的实证证据引用（evidence_refs 为空且无关联实证句柄）；请补充至少 1 条可定位证据引用（如 Fact UUID、shared:// 或 attempts/... 留存产物 URI、file:line 锚点或 sha256 摘要）后使用新 Idempotency-Key 重试。`,
        expected: {
          kind: "security_vulnerability_evidence_refs",
          min_locatable_refs: 1,
          accepted_examples: [
            "fact UUID（先 emit_fact 留证后引用）",
            "留存产物 URI（如 shared://... 或 attempts/<attempt_id>/...）",
            "源码/二进制定位锚点（如 src/auth/login.ts:42 或 0x4012a0@libfoo.so）",
            "内容摘要（如 sha256:<64-hex>）或结构化 deterministic_poc",
          ],
          rejected_weak_signals: [
            "todo_or_fixme_comment",
            "dangerous_function_presence",
            "line_hit_only",
            "comment_only",
          ],
        },
        observed_shape: {
          evidence_refs_count: rawRefs.length,
          locatable_evidence_refs_count: locatableRefs.length,
          linked_evidence_handles_count: linkedHandles.length,
          weak_signal_only: weakOnly,
        },
      },
      input.skill_discovery_hint,
    );
  }

  const prose = `${textField(input.title)} ${textField(input.summary)}`;
  const hasStructuredImpact = Boolean(resolveGroundedObservedImpact(input.impact) || textField(input.impact?.impact_waiver));
  if (WEAK_SIGNAL_PROSE_RE.test(prose) && !hasStructuredImpact && !hasValidDeterministicPoc) {
    return attachOptionalSkillReference(
      {
        ok: false,
        code: "finding_evidence_insufficient",
        path: "summary",
        message: `${profile} 候选仅描述弱信号（注释/危险函数存在/单纯行号命中）且缺少已实证影响；请补充实际可达路径与本轮观测到的 impact.observed_impact 后使用新 Idempotency-Key 重试。`,
        expected: {
          kind: "security_vulnerability_substantive_signal",
          required_fields: ["evidence_refs", "impact.observed_impact"],
        },
        observed_shape: {
          weak_signal_prose: true,
          has_grounded_impact: false,
        },
      },
      input.skill_discovery_hint,
    );
  }

  const impact = input.impact;
  const grounded = resolveGroundedObservedImpact(impact);
  const potential = textField(impact?.potential_impact);
  const waiver = textField(impact?.impact_waiver);
  const rationaleCheck = isSeverityRationaleGrounded(impact);

  if (!grounded && !waiver) {
    const hasPotential = potential.length > 0;
    return attachOptionalSkillReference(
      {
        ok: false,
        code: "finding_impact_ungrounded",
        path: "impact.observed_impact",
        message: hasPotential
          ? `${profile} 候选仅填写了潜在未验证影响（impact.potential_impact），缺少本轮实证影响（impact.observed_impact 或已实证 impact_flow）；请拆分并补齐本轮实际观测到的影响（不得把未验证假设冒充为已发生结果），修正后使用新 Idempotency-Key 重试。`
          : `${profile} 候选缺少本轮已实证影响（impact.observed_impact、已实证 impact_flow 或显式 impact_waiver）；纯信息观测或未验证线索不得直接作为安全发现入库，请先补充本轮实际观测到的安全影响后使用新 Idempotency-Key 重试。`,
        expected: {
          kind: "observed_vs_potential_impact_split",
          required_field: "impact.observed_impact",
          optional_fields: ["impact.potential_impact", "impact.severity_rationale", "impact.impact_waiver"],
          rule: "定级与确认门只采信 observed_impact；potential_impact 仅作补充说明",
        },
        observed_shape: {
          has_impact: Boolean(impact),
          has_observed_impact: false,
          has_potential_impact: hasPotential,
          has_impact_waiver: false,
        },
      },
      input.skill_discovery_hint,
    );
  }

  if (!rationaleCheck.ok) {
    return attachOptionalSkillReference(
      {
        ok: false,
        code: "finding_impact_ungrounded",
        path: "impact.severity_rationale",
        message: `${rationaleCheck.reason ?? "impact.severity_rationale 必须基于 observed_impact"}；请依据本轮实际观测到的 observed_impact 改写定级理由，修正后使用新 Idempotency-Key 重试。`,
        expected: {
          kind: "severity_rationale_grounded_in_observed_impact",
          required_basis: "impact.observed_impact",
          forbidden_basis: "potential_impact_only",
        },
        observed_shape: {
          has_observed_impact: Boolean(grounded),
          has_potential_impact: potential.length > 0,
          has_severity_rationale: true,
        },
      },
      input.skill_discovery_hint,
    );
  }

  return {
    ok: true,
    locatable_evidence_refs: locatableRefs,
    grounded_impact: grounded,
  };
}

/** 在 `emit_finding` 入口执行候选质量门禁，不合规抛出可修正 ControlInputError（映射为 RepairFeedback）。 */
export function assertFindingCandidateEvidenceGate(input: FindingEvidenceAdmissionInput): {
  locatable_evidence_refs: string[];
  grounded_impact: string | null;
} {
  const result = evaluateFindingCandidateEvidenceGate(input);
  if (result.ok) {
    return {
      locatable_evidence_refs: result.locatable_evidence_refs,
      grounded_impact: result.grounded_impact,
    };
  }
  const code =
    result.code === "finding_impact_ungrounded"
      ? CONTROL_INPUT_ERROR_CODES.findingImpactUngrounded
      : CONTROL_INPUT_ERROR_CODES.findingEvidenceInsufficient;
  throw new ControlInputError(code, result.message, result.path, {
    expected: result.expected,
    observed_shape: result.observed_shape,
  });
}

/** 面向 `emit_finding` 规范化提案的聚合入口：自动汇总关联实证句柄并执行候选质量门禁。 */
export function assertNormalizedFindingCandidateGate(
  normalized: {
    profile: string;
    title?: string | null;
    summary?: string | null;
    location?: string | null;
    evidence_refs?: readonly string[] | null;
    impact?: FindingImpact | null;
    vulnology?: {
      sources?: ReadonlyArray<{ path: string; sha256: string } | { kind: "cas_blob"; blob_uri: string; sha256: string }>;
    } | null;
    deterministic_poc?: unknown;
  },
  extra?: {
    outcomeEvidenceRefs?: readonly string[] | null;
    derivedFromIds?: readonly string[] | null;
    skillDiscoveryHint?: SkillDiscoveryReferenceHint | null;
  },
): { locatable_evidence_refs: string[]; grounded_impact: string | null } {
  const linkedHandles = [
    ...(extra?.outcomeEvidenceRefs ?? []),
    ...(normalized.vulnology?.sources?.map((source) => `${"path" in source ? source.path : source.blob_uri}#${source.sha256}`) ?? []),
    ...(extra?.derivedFromIds ?? []),
  ];
  return assertFindingCandidateEvidenceGate({
    profile: normalized.profile,
    title: normalized.title,
    summary: normalized.summary,
    location: normalized.location,
    evidence_refs: normalized.evidence_refs,
    impact: normalized.impact,
    linked_evidence_handles: linkedHandles,
    ...(normalized.deterministic_poc !== undefined ? { deterministic_poc: normalized.deterministic_poc } : {}),
    ...(extra?.skillDiscoveryHint ? { skill_discovery_hint: extra.skillDiscoveryHint } : {}),
  });
}

import type {
  FindingDetail,
  FindingFactEvidenceTraceItem,
  FindingTraceEvidence,
  FindingTraceRound,
} from "./api";
import { CONTROL_CHECK_STATUS_META, extractFindingControlCheckEntries } from "./control-check-diagnosis";
import { FINDING_DISPOSITION_LABELS, FINDING_SEVERITY_LABELS, FINDING_VERIFY_LABELS } from "./finding-verification";
import { projectFindingVulnology } from "./finding-vulnology";

export const FINDING_TRACE_GAP_LABELS: Record<string, string> = {
  missing_review: "缺少独立复核证据",
  missing_test: "缺少运行实测证据",
  hub_unlinked: "Hub 未留下结构化 Finding 关联",
  source_node_missing: "来源 Finding 节点缺失",
  non_independent_evidence: "复核与实测证据不独立",
  missing_supporting_test: "缺少支持结论的实测证据",
  unresolved_conflict: "存在未解决的冲突证据",
  evidence_edge_missing: "证据存在，但画布结构化边缺失",
  trace_node_missing: "冻结链路中的节点已不在当前画布",
  trace_truncated: "链路超过安全展示上限，当前为截断视图",
  unqualified_evidence: "存在未通过 Verify 门禁的证据尝试，已保留在流向图中",
};

const EVIDENCE_OUTCOME_LABELS: Record<string, string> = {
  supports: "支持结论",
  supported: "支持结论",
  confirmed: "已确认",
  reproduced: "已复现",
  pass: "通过",
  passed: "通过",
  refutes: "反驳结论",
  refuted: "已反驳",
  false_positive: "误报/排除",
  rejected: "未通过",
  not_reproduced: "未复现",
  inconclusive: "无定论",
  needs_human: "待人工",
  rework: "需补充证据",
  unknown: "未明确",
};

const SUPPORTING_OUTCOMES = new Set(["supports", "supported", "confirmed", "reproduced", "pass", "passed"]);
const REFUTING_OUTCOMES = new Set(["refutes", "refuted", "false_positive", "rejected", "not_reproduced"]);

const MAX_SUMMARY_CHARS = 420;
const MAX_LINE_CHARS = 180;
// 与 shared-types 中 Finding 的 location 上限一致，避免丢失末尾的函数、行号和版本。
const MAX_LOCATION_CHARS = 1000;
const MAX_EVIDENCE_ITEMS = 5;
const MAX_REF_IDS = 6;
const MAX_ENV_FIELD_CHARS = 120;

export type FindingHandoffEvidencePosture = "unrecorded" | "analysis_only" | "test_fact_unqualified" | "runtime_tested" | "conflicting";

export interface FindingHandoffAssessment {
  posture: FindingHandoffEvidencePosture;
  postureLabel: string;
  hasQualifiedTraceTest: boolean;
  hasTestSourcedFact: boolean;
  hasRuntimeTest: boolean;
  hasAnalysisEvidence: boolean;
  conflictReasons: string[];
}

export interface FindingHandoffOptions {
  /** 可选浏览器地址基准（仅取安全 origin，忽略任何查询参数、片段与凭据） */
  origin?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

/** 构造不包含任何查询授权参数、片段或内嵌凭据的 Finding 详情规范链接。 */
export function buildSanitizedFindingDetailUrl(
  finding: { id: string; project_id?: string | null },
  origin?: string | null,
): string {
  const encodedId = encodeURIComponent(finding.id);
  const projectId = typeof finding.project_id === "string" ? finding.project_id.trim() : "";
  const canonicalPath = projectId
    ? `/projects/${encodeURIComponent(projectId)}/findings?finding=${encodedId}`
    : `/findings?finding=${encodedId}`;

  if (typeof origin !== "string" || !origin.trim()) return canonicalPath;
  try {
    const parsed = new URL(origin.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return canonicalPath;
    if (parsed.username || parsed.password) return `${parsed.protocol}//${parsed.host}${canonicalPath}`;
    return `${parsed.origin}${canonicalPath}`;
  } catch {
    return canonicalPath;
  }
}

/** 对允许展示的摘要字段做凭据脱敏、代码块收缩与长度封顶，避免带入原始日志或密钥。 */
export function sanitizeHandoffText(
  raw: string | null | undefined,
  maxChars = MAX_LINE_CHARS,
  preserveSpaces = false,
): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/\r\n?/g, "\n");
  // 移除长代码块，避免把完整日志、脚本或会话输出带进交接摘要
  text = text.replace(/```[\s\S]*?```/g, (block) => (
    block.length > 160 || block.includes("\n")
      ? "[已省略代码块，详见原记录]"
      : block
  ));
  // 脱敏 URL 中的内嵌凭据（scheme://user:pass@host）
  text = text.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[已脱敏]@");
  // 脱敏 URL 查询参数中的临时凭据/授权参数
  text = text.replace(
    /([?&](?:token|access_token|auth|ticket|signature|sig|api_key|apikey|secret|password|passwd|session|cookie|jwt)=)([^&#\s]+)/gi,
    "$1[已脱敏]",
  );
  // 脱敏常见密钥/Bearer Token/凭据赋值
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [已脱敏]");
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [已脱敏]");
  text = text.replace(/\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[已脱敏]");
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[已脱敏]");
  text = text.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[已脱敏]");
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[已脱敏私钥]");
  text = text.replace(
    /\b(api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token)\s*[:=]\s*["']?([^\s"',;]{6,})["']?/gi,
    "$1=[已脱敏]",
  );

  // 压平为单行可读摘要，防止注入伪造 Markdown 标题或分隔结构
  const compact = text
    .split("\n")
    .map((line) => line.replace(/^#{1,6}\s+/, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(preserveSpaces ? /[^\S ]+/g : /\s+/g, " ")
    .trim();

  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 16)).trimEnd()}…（完整内容见原记录）`;
}

function outcomeLabel(outcome: string | null | undefined): string {
  if (!outcome) return "未记录";
  const key = outcome.trim().toLowerCase();
  return EVIDENCE_OUTCOME_LABELS[key] ?? "其他结果（见详情）";
}

const COMPONENT = /[（(]\s*([A-Za-z][\w.-]{0,79})\s+(v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*[）)]/g;

// 只为普通文件定位放宽长度，附带的备注、链接和其他自由文本沿用原有摘要边界。
function handoffLocation(raw: string | null | undefined): string {
  const location = sanitizeHandoffText(raw, MAX_LOCATION_CHARS, true);
  if (location.length <= MAX_LINE_CHARS) return location;
  const path = location.match(/^(?:[A-Za-z]:)?[\p{L}\p{N}_`.+@/\\ -]+?\.[\w+]+(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?(?=$|[\s（(?#])/u)?.[0];
  if (!path) return sanitizeHandoffText(raw, MAX_LINE_CHARS, true);
  const tail = location.slice(path.length);
  const symbol = tail.match(/^\s+[A-Za-z_][\w.:]*(?:\(\))?(?=$|\s*[（(])/)?.[0] ?? "";
  let result = path + symbol;
  for (const match of tail.slice(symbol.length).matchAll(COMPONENT)) {
    const start = path.length + symbol.length + match.index;
    if (location.slice(result.length, start).trim()) break;
    result = location.slice(0, start + match[0].length);
  }
  return result;
}

function locationCode(location: string): string {
  if (!location.includes("`")) return `\`${location}\``;
  let width = 1;
  for (const [run] of location.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const fence = "`".repeat(width);
  return fence + " " + location + " " + fence;
}

// 只认定位中显式标注的「(组件名 x.y.z)」，不扫描摘要、路径或提交号。
function recordedComponents(location: string): string[] {
  const components = new Set<string>();
  for (const [, name, version] of location.matchAll(COMPONENT)) {
    components.add(`${name} ${version}`);
  }
  return [...components];
}

function pickLatestRound(rounds: FindingTraceRound[]): FindingTraceRound | null {
  if (!Array.isArray(rounds) || rounds.length === 0) return null;
  return [...rounds].sort((a, b) => b.attempt - a.attempt)[0] ?? null;
}

// 同一条不可读记录也可能出现在追踪列表和原始引用里，不能用它的标题或结果。
function readableTraceEvidence(detail: FindingDetail) {
  const facts = detail.fact_evidence_trace?.facts ?? [];
  const unreadable = new Set(facts.filter(item => !item.exists || !item.readable).map(item => item.ref_id.trim()));
  const visible = (item: FindingTraceEvidence) => !unreadable.has(item.node_id.trim());
  return {
    review: (detail.trace?.evidence?.review ?? []).filter(visible),
    test: (detail.trace?.evidence?.test ?? []).filter(visible),
    unreadable,
  };
}

function collectRuntimeFacts(detail: FindingDetail): FindingFactEvidenceTraceItem[] {
  const facts = detail.fact_evidence_trace?.facts ?? [];
  return facts.filter(
    (fact) => fact.exists && fact.readable && (fact.runtime_claim_structured || fact.source?.role === "test"),
  );
}

/** 仅从明确受控白名单读取已记录的版本与环境，绝不推断或补全未记录内容。 */
function extractRecordedEnvironment(detail: FindingDetail): {
  revisions: string[];
  version: string | null;
  environment: string | null;
} {
  const revisionSet = new Set<string>();
  const addRevision = (value: unknown) => {
    if (typeof value !== "string") return;
    const cleaned = sanitizeHandoffText(value, MAX_ENV_FIELD_CHARS);
    if (cleaned) revisionSet.add(cleaned);
  };

  addRevision(detail.verification_control?.subject_revision);
  addRevision(detail.fact_evidence_trace?.subject_revision);
  for (const fact of detail.fact_evidence_trace?.facts ?? []) {
    if (fact.exists && fact.readable) addRevision(fact.subject_revision);
  }
  const vulnology = projectFindingVulnology(detail);
  addRevision(vulnology?.subject_revision);

  const raw = asRecord(detail.finding.raw_json);
  const pickScalar = (sources: Array<Record<string, unknown> | null>, keys: string[]): string | null => {
    for (const source of sources) {
      if (!source) continue;
      for (const key of keys) {
        const value = source[key];
        if (typeof value === "string" || typeof value === "number") {
          const cleaned = sanitizeHandoffText(String(value), MAX_ENV_FIELD_CHARS);
          if (cleaned) return cleaned;
        }
      }
    }
    return null;
  };

  const targetObj = raw ? asRecord(raw.target) : null;
  const envObj = raw ? asRecord(raw.environment) : null;
  const sources = [raw, targetObj, envObj];

  const version = pickScalar(sources, [
    "target_version",
    "affected_version",
    "software_version",
    "app_version",
    "version",
  ]);
  const environment = pickScalar(sources, [
    "target_environment",
    "test_environment",
    "runtime_environment",
    "environment",
    "target_os",
    "platform",
    "device",
  ]);

  return {
    revisions: [...revisionSet],
    version,
    environment,
  };
}

/** 归类当前 Finding 的证据态势：存在证据冲突 / 已有运行实测 / 仅有测试来源记录 / 仅有分析 / 未记录。 */
export function assessFindingHandoffEvidence(detail: FindingDetail): FindingHandoffAssessment {
  const trace = detail.trace;
  const { review: reviewItems, test: testItems } = readableTraceEvidence(detail);
  const runtimeFacts = collectRuntimeFacts(detail);
  const rounds = detail.verification_rounds?.length ? detail.verification_rounds : (trace?.rounds ?? []);
  const gaps = trace?.gaps ?? [];
  const evidenceTrace = detail.fact_evidence_trace;
  const controlChecks = extractFindingControlCheckEntries({
    fact_evidence_trace: evidenceTrace && {
      ...evidenceTrace,
      facts: evidenceTrace.facts.filter((item) => item.exists && item.readable),
    },
  });
  const vulnology = projectFindingVulnology(detail);

  const hasQualifiedTraceTest = testItems.length > 0;
  const hasTestSourcedFact = runtimeFacts.length > 0;
  const hasRuntimeTest = hasQualifiedTraceTest;
  const hasAnalysisEvidence =
    reviewItems.length > 0
    || Boolean(trace?.source?.job_id)
    || Boolean(vulnology);

  const conflictReasons: string[] = [];

  const allEvidence: FindingTraceEvidence[] = [...reviewItems, ...testItems];
  const hasSupportingEvidence = allEvidence.some((item) => SUPPORTING_OUTCOMES.has(item.outcome.trim().toLowerCase()));
  const hasRefutingEvidence = allEvidence.some((item) => REFUTING_OUTCOMES.has(item.outcome.trim().toLowerCase()));
  if (hasSupportingEvidence && hasRefutingEvidence) {
    conflictReasons.push("独立复核/运行实测中同时存在支持与反驳结论");
  }

  // 未采纳的建议不参与最终结果之间的冲突判断。
  const roundOutcomes = rounds
    .map((round) => (round.outcome || "").trim().toLowerCase())
    .filter(Boolean);
  const hasSupportingRound = roundOutcomes.some((value) => SUPPORTING_OUTCOMES.has(value));
  const hasRefutingRound = roundOutcomes.some((value) => REFUTING_OUTCOMES.has(value));
  if (hasSupportingRound && hasRefutingRound) {
    conflictReasons.push("不同验证轮次之间存在对立结论");
  }

  for (const entry of controlChecks) {
    if (entry.diagnosis.status === "control_refutes") {
      conflictReasons.push(`对照检查（证据 #${shortId(entry.fact_id)}）判定为「${CONTROL_CHECK_STATUS_META.control_refutes.label}」`);
    } else if (entry.diagnosis.retained_integrity.claim_consistent === false) {
      conflictReasons.push(`对照检查（证据 #${shortId(entry.fact_id)}）存在声明自洽性矛盾`);
    }
  }

  const verifyStatus = detail.finding.verify_status;
  const disposition = detail.finding.disposition ?? "open";
  if (
    (verifyStatus === "refuted" || verifyStatus === "false_positive") && disposition === "confirmed_vuln"
  ) {
    conflictReasons.push("平台技术验证结论（已反驳/已排除）与人工处置（漏洞存在）不一致");
  } else if (verifyStatus === "confirmed" && disposition === "rejected_fp") {
    conflictReasons.push("平台技术验证结论（已确认）与人工处置（拒绝误报）不一致");
  }

  if (!conflictReasons.length && (gaps.includes("unresolved_conflict")
    || pickLatestRound(rounds)?.missing?.includes("unresolved_conflict"))) {
    conflictReasons.push("验证记录中仍有分歧");
  }
  if (conflictReasons.length > 0) {
    return {
      posture: "conflicting",
      postureLabel: "证据冲突",
      hasQualifiedTraceTest,
      hasTestSourcedFact,
      hasRuntimeTest,
      hasAnalysisEvidence,
      conflictReasons,
    };
  }
  if (hasQualifiedTraceTest) {
    return {
      posture: "runtime_tested",
      postureLabel: "已有运行实测（仅限记录中的条件）",
      hasQualifiedTraceTest,
      hasTestSourcedFact,
      hasRuntimeTest,
      hasAnalysisEvidence,
      conflictReasons,
    };
  }
  if (hasTestSourcedFact) {
    return {
      posture: "test_fact_unqualified",
      postureLabel: "仅有未经验证的测试来源记录",
      hasQualifiedTraceTest,
      hasTestSourcedFact,
      hasRuntimeTest,
      hasAnalysisEvidence,
      conflictReasons,
    };
  }
  return {
    posture: hasAnalysisEvidence ? "analysis_only" : "unrecorded",
    postureLabel: hasAnalysisEvidence ? "仅有源码/静态分析" : "暂无可读的分析或运行记录",
    hasQualifiedTraceTest,
    hasTestSourcedFact,
    hasRuntimeTest,
    hasAnalysisEvidence,
    conflictReasons,
  };
}

function formatEvidenceList(kindLabel: string, items: FindingTraceEvidence[]): string[] {
  const shown = items.slice(0, MAX_EVIDENCE_ITEMS).map((item) => {
    const title = sanitizeHandoffText(item.title, MAX_LINE_CHARS) || "未命名证据";
    return `  - [${kindLabel}] ${outcomeLabel(item.outcome)} · ${title}（任务 \`${item.job_id}\`，证据 \`${item.node_id}\`）`;
  });
  if (items.length > MAX_EVIDENCE_ITEMS) {
    shown.push(`  - 其余 ${items.length - MAX_EVIDENCE_ITEMS} 条${kindLabel}记录请见原 Finding 详情`);
  }
  return shown;
}

// 详情页仍使用原有字典。交接时把不同来源的同一缺口合并为一条。
const HANDOFF_GAPS: Record<string, string> = {
  ...FINDING_TRACE_GAP_LABELS,
  independent_review: FINDING_TRACE_GAP_LABELS.missing_review,
  independent_jobs: FINDING_TRACE_GAP_LABELS.non_independent_evidence,
  supporting_test: FINDING_TRACE_GAP_LABELS.missing_supporting_test,
  hub_unlinked: "未找到与本条发现关联的决策记录",
  source_node_missing: "缺少原始发现记录",
  evidence_edge_missing: "证据与发现的关联不完整",
  trace_node_missing: "部分历史记录已无法定位",
  trace_truncated: "仅展示部分验证记录",
  unqualified_evidence: "部分证据未满足验证要求",
  no_used_fact_ids: "来源分析未列出所用证据",
  fact_evidence_trace_truncated: "仅展示部分证据引用",
  invalid_used_fact_id: "部分证据引用格式有误",
  digest_mismatch: "证据内容与记录不一致",
  wrong_type: "引用类型与预期不符",
};

function describeGaps(detail: FindingDetail, latest: FindingTraceRound | null, hasTest: boolean): string[] {
  const gaps = new Set<string>();
  const unavailable = (detail.fact_evidence_trace?.facts ?? []).filter((item) => !item.exists || !item.readable);
  if (unavailable.length) gaps.add(`存在 ${unavailable.length} 条引用证据不可读或缺失`);
  function addGap(value: string, allowText = false) {
    const key = value.trim().split(":", 1)[0];
    // 实测状态和冲突已在上文单独说明。
    if (["missing_test", "runtime_test", "unresolved_conflict"].includes(key)) return;
    if (!hasTest && ["missing_supporting_test", "supporting_test"].includes(key)) return;
    if (unavailable.length && ["not_found", "artifact_missing"].includes(key)) return;
    if (Object.hasOwn(HANDOFF_GAPS, key)) {
      gaps.add(HANDOFF_GAPS[key]);
    } else if (allowText && /[\s\u4e00-\u9fff]/.test(value.trim())) {
      gaps.add(sanitizeHandoffText(value, 140));
    } else if (key) {
      gaps.add("另有证据缺口，请查看详情");
    }
  }
  for (const gap of detail.trace?.gaps ?? []) addGap(gap);
  for (const item of latest?.missing ?? []) addGap(item, true);
  for (const blocker of detail.fact_evidence_trace?.replay?.blockers ?? []) addGap(blocker);
  return [...gaps];
}

function evidenceLines(detail: FindingDetail): string[] {
  const { finding, trace, fact_evidence_trace: facts } = detail;
  const lines: string[] = [];
  const source = trace?.source?.job_id || finding.job_id;
  if (source) lines.push(`- 来源任务：\`${source}\``);
  const { review, test: tests, unreadable } = readableTraceEvidence(detail);
  lines.push(...formatEvidenceList("独立复核", review), ...formatEvidenceList("运行实测", tests));
  const formal = projectFindingVulnology(detail);
  if (formal) {
    const rule = formal.rule ? `，规则 \`${sanitizeHandoffText(formal.rule)}\`` : "";
    lines.push(`  - [形式化验证] ${formal.status_label}（${formal.grounding_label}${rule}，关联源码 ${formal.verified_sources.length} 处）`);
  }

  const shown = new Set([review, tests].flatMap((items) =>
    items.slice(0, MAX_EVIDENCE_ITEMS).map((item) => item.node_id),
  ));
  const extra = collectRuntimeFacts(detail).filter((fact) => !tests.some((test) => test.node_id === fact.ref_id));
  if (extra.length) {
    lines.push(`- 测试来源记录（${extra.length} 条，未纳入验证追踪，执行情况未经平台认证）`);
    for (const fact of extra.slice(0, MAX_EVIDENCE_ITEMS)) {
      shown.add(fact.ref_id);
      const job = fact.source.job_id ? `，任务 \`${fact.source.job_id}\`` : "";
      lines.push(`  - 证据 \`${fact.ref_id}\`${job}`);
    }
    if (extra.length > MAX_EVIDENCE_ITEMS) lines.push("  - 其余记录见详情");
  }

  const ids = new Set<string>();
  for (const id of [...(facts?.used_fact_ids ?? []), ...(finding.evidence_refs_json ?? [])]) {
    if (typeof id === "string" && id.trim() && !shown.has(id.trim()) && !unreadable.has(id.trim())) ids.add(id.trim());
  }
  if (ids.size) {
    const refs = [...ids].slice(0, MAX_REF_IDS).map((id) => `\`${sanitizeHandoffText(id, 64)}\``);
    const overflow = ids.size > refs.length ? ` 等共 ${ids.size} 条` : "";
    lines.push(`- 证据引用：${refs.join("、")}${overflow}`);
  }
  return lines;
}

/** 只使用当前已加载的详情，保留来源判断与平台验证结果各自的归属。 */
export function formatFindingHandoffSummary(detail: FindingDetail, options?: FindingHandoffOptions): string {
  const f = detail.finding;
  const assessment = assessFindingHandoffEvidence(detail);
  const env = extractRecordedEnvironment(detail);
  const location = handoffLocation(f.location);
  const components = recordedComponents(location);
  const latest = pickLatestRound(detail.verification_rounds?.length ? detail.verification_rounds : detail.trace?.rounds ?? []);
  const severity = FINDING_SEVERITY_LABELS[f.severity?.toLowerCase() || "unset"] ?? "未分级";
  const verification = FINDING_VERIFY_LABELS[f.verify_status] ?? "未记录";
  const disposition = FINDING_DISPOSITION_LABELS[f.disposition || "open"] ?? "未记录";
  const lines = [
    `# Finding 交接摘要：${sanitizeHandoffText(f.title) || "未命名 Finding"}`,
    "",
    "## 基本信息",
    `- Finding ID：\`${f.id}\`（${severity}）`,
    `- 详情链接：${buildSanitizedFindingDetailUrl(f, options?.origin)}`,
  ];
  if (components.length) lines.push(`- 组件版本（来自定位）：${components.join("、")}`);
  if (env.version) lines.push(`- 目标版本：\`${env.version}\``);
  if (env.revisions.length) lines.push(`- 修订版：${env.revisions.map((rev) => `\`${rev}\``).join("、")}`);
  if (env.environment) lines.push(`- 记录环境：${env.environment}`);

  lines.push("", "## 已确认事实",
    `- 平台验证：${verification}。人工处置：${disposition}。`,
    `- 证据情况：${assessment.postureLabel}`);
  if (latest) {
    const result = latest.outcome ? outcomeLabel(latest.outcome) : "尚无最终结果";
    const job = latest.verify_job_id ? `（任务 \`${latest.verify_job_id}\`）` : "";
    lines.push(`- 第 ${latest.attempt} 轮验证：${result}${job}`);
  }

  const settled = ["confirmed", "refuted", "false_positive"].includes(f.verify_status);
  const conflict = assessment.posture === "conflicting";
  const summary = sanitizeHandoffText(f.summary, MAX_SUMMARY_CHARS);
  lines.push("", "## 待确认结论");
  if (conflict) {
    lines.push(`- 分歧：${assessment.conflictReasons.join("；")}。`);
  } else if (settled) {
    lines.push("- 平台已有判定，原始分析仅供对照。");
  } else {
    lines.push(summary ? "- 来源判断尚未得到平台确认。" : "- 暂无可核对的来源判断。");
  }
  if (latest?.proposed_verdict && !latest.outcome) {
    lines.push(`- 第 ${latest.attempt} 轮建议判定为「${outcomeLabel(latest.proposed_verdict)}」，尚无最终结果。`);
  }
  if (summary) lines.push(`- 原始分析摘录：${summary}`);

  lines.push("", "## 证据与定位");
  if (location) lines.push(`- 代码/目标定位：${locationCode(location)}`);
  lines.push(...evidenceLines(detail));

  const missing: string[] = [];
  if (!location) missing.push("代码定位");
  if (!env.revisions.length) missing.push("目标修订版");
  if (!env.version) missing.push("目标版本");
  if (!env.environment) missing.push("测试环境");
  if (!assessment.hasQualifiedTraceTest) missing.push("合格的运行实测结果");
  const gaps = describeGaps(detail, latest, assessment.hasQualifiedTraceTest);
  lines.push("", "## 交接说明");
  const roundSummary = sanitizeHandoffText(latest?.summary, 200);
  if (latest && roundSummary) lines.push(`- 第 ${latest.attempt} 轮摘要摘录：${roundSummary}`);
  const note = sanitizeHandoffText(f.disposition_note);
  if (note) lines.push(`- 人工处置备注：${note}`);
  if (missing.length) lines.push(`- 未记录：${missing.join("、")}。`);
  if (gaps.length) lines.push(`- 证据缺口：${gaps.join("；")}。`);
  if (conflict) lines.push("- 请先核对冲突记录的来源和适用条件，再判断结论。");
  else if (assessment.hasQualifiedTraceTest) lines.push("- 请核对实测条件与目标环境是否一致，不能据此认定本地已复现。");
  else lines.push("- 请先核对目标版本和环境，勿将原始分析当作本地实测结果。");
  return lines.join("\n");
}

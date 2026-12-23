import type {
  FindingDetail,
  FindingFactEvidenceTraceItem,
  FindingTraceEvidence,
  FindingTraceRound,
} from "./api";
import { CONTROL_CHECK_STATUS_META, extractFindingControlCheckEntries } from "./control-check-diagnosis";
import { FINDING_VERIFY_LABELS } from "./finding-verification";
import { projectFindingVulnology } from "./finding-vulnology";
import { DISPOSITION_OPTIONS } from "./ui";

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

const DISPOSITION_LABELS: Record<string, string> = {
  ...Object.fromEntries(DISPOSITION_OPTIONS.map((option) => [option.value, option.label])),
  duplicate: "重复",
};

const SEVERITY_LABELS: Record<string, string> = {
  critical: "严重（critical）",
  high: "高危（high）",
  medium: "中危（medium）",
  low: "低危（low）",
  info: "信息（info）",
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
};

const SUPPORTING_OUTCOMES = new Set(["supports", "supported", "confirmed", "reproduced", "pass", "passed"]);
const REFUTING_OUTCOMES = new Set(["refutes", "refuted", "false_positive", "rejected", "not_reproduced"]);

const MAX_SUMMARY_CHARS = 420;
const MAX_LINE_CHARS = 180;
const MAX_EVIDENCE_ITEMS = 5;
const MAX_REF_IDS = 6;
const MAX_ENV_FIELD_CHARS = 120;

export type FindingHandoffEvidencePosture = "analysis_only" | "test_fact_unqualified" | "runtime_tested" | "conflicting";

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
export function sanitizeHandoffText(raw: string | null | undefined, maxChars = MAX_LINE_CHARS): string {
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
    .replace(/\s+/g, " ")
    .trim();

  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 16)).trimEnd()}…（完整内容见原记录）`;
}

function outcomeLabel(outcome: string | null | undefined): string {
  if (!outcome) return "未记录";
  const key = outcome.trim().toLowerCase();
  return EVIDENCE_OUTCOME_LABELS[key] ?? outcome;
}

function formatSeverity(severity: string | null | undefined): string {
  if (!severity || !severity.trim()) return "未记录";
  const key = severity.trim().toLowerCase();
  return SEVERITY_LABELS[key] ?? severity.trim();
}

function formatVerifyStatus(status: string | null | undefined): string {
  if (!status || !status.trim()) return "未记录";
  const key = status.trim();
  const label = FINDING_VERIFY_LABELS[key];
  return label ? `${label}（\`${key}\`）` : `\`${key}\``;
}

function formatDisposition(
  disposition: string | null | undefined,
  by: string | null | undefined,
): string {
  const key = (disposition && disposition.trim()) || "open";
  const label = DISPOSITION_LABELS[key] ?? key;
  const actor = sanitizeHandoffText(by, 48);
  return actor ? `${label}（\`${key}\`，记录人：${actor}）` : `${label}（\`${key}\`）`;
}

function pickLatestRound(rounds: FindingTraceRound[]): FindingTraceRound | null {
  if (!Array.isArray(rounds) || rounds.length === 0) return null;
  return [...rounds].sort((a, b) => b.attempt - a.attempt)[0] ?? null;
}

function collectRuntimeFacts(detail: FindingDetail): FindingFactEvidenceTraceItem[] {
  const facts = detail.fact_evidence_trace?.facts ?? [];
  return facts.filter(
    (fact) => fact.exists && fact.readable !== false && (fact.runtime_claim_structured || fact.source?.role === "test"),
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
    addRevision(fact.subject_revision);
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

/** 归类当前 Finding 的证据态势：存在证据冲突 / 已有运行实测 / 仅有源码或静态分析。 */
export function assessFindingHandoffEvidence(detail: FindingDetail): FindingHandoffAssessment {
  const trace = detail.trace;
  const reviewItems = trace?.evidence?.review ?? [];
  const testItems = trace?.evidence?.test ?? [];
  const runtimeFacts = collectRuntimeFacts(detail);
  const rounds = detail.verification_rounds?.length ? detail.verification_rounds : (trace?.rounds ?? []);
  const gaps = trace?.gaps ?? [];
  const controlChecks = extractFindingControlCheckEntries(detail);
  const vulnology = projectFindingVulnology(detail);

  const hasQualifiedTraceTest = testItems.length > 0;
  const hasTestSourcedFact = runtimeFacts.length > 0;
  const hasRuntimeTest = hasQualifiedTraceTest;
  const hasAnalysisEvidence =
    reviewItems.length > 0
    || Boolean(trace?.source?.job_id)
    || Boolean(vulnology);

  const conflictReasons: string[] = [];

  if (gaps.includes("unresolved_conflict")) {
    conflictReasons.push("验证追踪存在未解决的冲突证据（unresolved_conflict）");
  }

  const allEvidence: FindingTraceEvidence[] = [...reviewItems, ...testItems];
  const hasSupportingEvidence = allEvidence.some((item) => SUPPORTING_OUTCOMES.has(item.outcome.trim().toLowerCase()));
  const hasRefutingEvidence = allEvidence.some((item) => REFUTING_OUTCOMES.has(item.outcome.trim().toLowerCase()));
  if (hasSupportingEvidence && hasRefutingEvidence) {
    conflictReasons.push("独立复核/运行实测中同时存在支持与反驳结论");
  }

  const roundOutcomes = rounds
    .map((round) => (round.outcome || round.proposed_verdict || "").trim().toLowerCase())
    .filter(Boolean);
  const hasSupportingRound = roundOutcomes.some((value) => SUPPORTING_OUTCOMES.has(value));
  const hasRefutingRound = roundOutcomes.some((value) => REFUTING_OUTCOMES.has(value));
  if (hasSupportingRound && hasRefutingRound) {
    conflictReasons.push("不同验证轮次之间存在对立结论");
  }

  for (const entry of controlChecks) {
    if (entry.diagnosis.status === "control_refutes") {
      conflictReasons.push(`对照检查（Fact #${shortId(entry.fact_id)}）判定为「${CONTROL_CHECK_STATUS_META.control_refutes.label}」`);
    } else if (entry.diagnosis.retained_integrity.claim_consistent === false) {
      conflictReasons.push(`对照检查（Fact #${shortId(entry.fact_id)}）存在声明自洽性矛盾`);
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

  if (conflictReasons.length > 0) {
    return {
      posture: "conflicting",
      postureLabel: "证据冲突（存在矛盾或分歧记录，需先核对再定论）",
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
      postureLabel: "已有运行实测（验证追踪已记录运行测试证据；不代表目标本地设备已复现）",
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
      postureLabel: "仅见测试来源 Fact（验证追踪尚无合格运行实测记录，需核对或补测；不代表目标本地设备已复现）",
      hasQualifiedTraceTest,
      hasTestSourcedFact,
      hasRuntimeTest,
      hasAnalysisEvidence,
      conflictReasons,
    };
  }
  return {
    posture: "analysis_only",
    postureLabel: "仅有源码/静态分析（无平台运行实测记录，勿当作目标环境实测结果）",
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
    return `  - [${kindLabel}] ${outcomeLabel(item.outcome)} · ${title}（${item.job_type} Job \`${item.job_id}\`，Node \`${item.node_id}\`）`;
  });
  if (items.length > MAX_EVIDENCE_ITEMS) {
    shown.push(`  - 其余 ${items.length - MAX_EVIDENCE_ITEMS} 条${kindLabel}记录请见原 Finding 详情`);
  }
  return shown;
}

/**
 * 基于当前用户已授权加载的 FindingDetail 生成可追溯、已脱敏的交接 Markdown 摘要。
 * 不发起网络请求、不依赖独立报告、不推断未记录的环境/版本或接手人本地状态。
 */
export function formatFindingHandoffSummary(
  detail: FindingDetail,
  options?: FindingHandoffOptions,
): string {
  const f = detail.finding;
  const trace = detail.trace;
  const assessment = assessFindingHandoffEvidence(detail);
  const title = sanitizeHandoffText(f.title, MAX_LINE_CHARS) || "未命名 Finding";
  const detailUrl = buildSanitizedFindingDetailUrl(f, options?.origin);
  const summaryText = sanitizeHandoffText(f.summary, MAX_SUMMARY_CHARS);
  const locationText = sanitizeHandoffText(f.location, MAX_LINE_CHARS);

  const rounds = detail.verification_rounds?.length ? detail.verification_rounds : (trace?.rounds ?? []);
  const latestRound = pickLatestRound(rounds);
  const vulnology = projectFindingVulnology(detail);
  const env = extractRecordedEnvironment(detail);

  const lines: string[] = [];
  lines.push(`# Finding 交接摘要：${title}`);
  lines.push("");

  // ── 1. 已知什么 ──
  lines.push("## 已知什么");
  lines.push(`- **Finding ID**：\`${f.id}\``);
  lines.push(`- **详情链接**：${detailUrl}`);
  lines.push(`- **严重级别**：${formatSeverity(f.severity)}`);
  lines.push(`- **平台验证状态**：${formatVerifyStatus(f.verify_status)}`);
  lines.push(`- **人工处置状态**：${formatDisposition(f.disposition, f.disposition_by)}`);
  lines.push(`- **证据态势**：${assessment.postureLabel}`);
  lines.push(`- **代码/目标定位**：${locationText ? `\`${locationText}\`` : "未记录"}`);
  lines.push(`- **已有结论**：${summaryText || "未记录"}`);

  if (latestRound) {
    const roundVerdict = outcomeLabel(latestRound.outcome || latestRound.proposed_verdict || latestRound.status);
    const roundSummary = sanitizeHandoffText(latestRound.summary, 200);
    const verifyJobRef = latestRound.verify_job_id ? `，Verify Job \`${latestRound.verify_job_id}\`` : "";
    lines.push(
      `- **最新验证轮次（第 ${latestRound.attempt} 轮）**：${roundVerdict}${verifyJobRef}${roundSummary ? `；${roundSummary}` : ""}`,
    );
  } else {
    lines.push("- **最新验证轮次**：未记录");
  }

  if (f.disposition_note && sanitizeHandoffText(f.disposition_note, 180)) {
    lines.push(`- **人工处置备注**：${sanitizeHandoffText(f.disposition_note, 180)}（独立于平台技术验证）`);
  }

  // ── 2. 依据是什么 ──
  lines.push("");
  lines.push("## 依据是什么");

  if (trace?.source?.job_id) {
    const nodeRef = trace.source.node_id ? `，Node \`${trace.source.node_id}\`` : "";
    lines.push(
      `- **来源发现**：\`${trace.source.job_type}\`（Job \`${trace.source.job_id}\`，状态 \`${trace.source.job_status}\`${nodeRef}）`,
    );
  } else if (f.job_id) {
    lines.push(`- **来源发现**：\`${f.source_job_type || "unknown"}\`（Job \`${f.job_id}\`）`);
  } else {
    lines.push("- **来源发现**：未记录");
  }

  const reviewItems = trace?.evidence?.review ?? [];
  const testItems = trace?.evidence?.test ?? [];
  const runtimeFacts = collectRuntimeFacts(detail);

  if (reviewItems.length > 0 || vulnology) {
    lines.push(`- **源码/静态分析与复核证据**（独立复核 ${reviewItems.length} 条${vulnology ? "，含形式化验证" : ""}）：`);
    lines.push(...formatEvidenceList("独立复核", reviewItems));
    if (vulnology) {
      const rulePart = vulnology.rule ? `，规则 \`${vulnology.rule}\`` : "";
      const sourcePart = vulnology.verified_sources.length > 0
        ? `，锚定源码 ${vulnology.verified_sources.length} 处`
        : "";
      lines.push(`  - [形式化验证] ${vulnology.status_label}（${vulnology.grounding_label}${rulePart}${sourcePart}）`);
    }
  } else {
    lines.push("- **源码/静态分析与复核证据**：仅见来源分析记录，尚无独立复核证据");
  }

  const unlinkedRuntimeFacts = runtimeFacts.filter(
    (fact) => !testItems.some((item) => item.node_id === fact.ref_id),
  );
  if (testItems.length > 0) {
    lines.push(`- **验证追踪运行实测证据**（已纳入验证追踪 ${testItems.length} 条${unlinkedRuntimeFacts.length > 0 ? `，另见可读测试来源 Fact ${unlinkedRuntimeFacts.length} 条` : ""}）：`);
    lines.push(...formatEvidenceList("运行实测", testItems));
    for (const fact of unlinkedRuntimeFacts.slice(0, MAX_EVIDENCE_ITEMS)) {
      const jobPart = fact.source.job_id ? `Job \`${fact.source.job_id}\`` : "Job 未记录";
      const revPart = fact.subject_revision ? `，修订版 \`${sanitizeHandoffText(fact.subject_revision, 64)}\`` : "";
      lines.push(
        `  - [测试来源 Fact] \`${fact.ref_id}\`（${jobPart}${revPart}；执行未经宿主认证 not_attested）`,
      );
    }
  } else if (unlinkedRuntimeFacts.length > 0) {
    lines.push(`- **运行实测证据**：验证追踪尚无合格运行实测记录；另见 ${unlinkedRuntimeFacts.length} 条可读测试来源 Fact（未纳入验证追踪）：`);
    for (const fact of unlinkedRuntimeFacts.slice(0, MAX_EVIDENCE_ITEMS)) {
      const jobPart = fact.source.job_id ? `Job \`${fact.source.job_id}\`` : "Job 未记录";
      const revPart = fact.subject_revision ? `，修订版 \`${sanitizeHandoffText(fact.subject_revision, 64)}\`` : "";
      lines.push(
        `  - [测试来源 Fact（未纳入验证追踪）] \`${fact.ref_id}\`（${jobPart}${revPart}；执行未经宿主认证 not_attested）`,
      );
    }
  } else {
    lines.push("- **运行实测证据**：未记录（当前无平台运行实测，切勿当作目标环境实测结论）");
  }

  const refIds = new Set<string>();
  for (const id of detail.fact_evidence_trace?.used_fact_ids ?? []) {
    if (typeof id === "string" && id.trim()) refIds.add(id.trim());
  }
  for (const id of f.evidence_refs_json ?? []) {
    if (typeof id === "string" && id.trim()) refIds.add(id.trim());
  }
  const refList = [...refIds];
  if (refList.length > 0) {
    const shownRefs = refList.slice(0, MAX_REF_IDS).map((id) => `\`${sanitizeHandoffText(id, 64)}\``).join("、");
    const overflow = refList.length > MAX_REF_IDS ? ` 等共 ${refList.length} 条` : "";
    lines.push(`- **可追溯证据引用**：${shownRefs}${overflow}`);
  } else {
    lines.push("- **可追溯证据引用**：未记录");
  }

  lines.push(`- **记录的目标修订版**：${env.revisions.length > 0 ? env.revisions.map((r) => `\`${r}\``).join("、") : "未记录"}`);
  lines.push(`- **记录的目标/软件版本**：${env.version ? `\`${env.version}\`` : "未记录"}`);
  lines.push(`- **记录的测试环境**：${env.environment ?? "未记录"}`);

  // ── 3. 还有什么未确认 ──
  lines.push("");
  lines.push("## 还有什么未确认");

  const gapSet = new Set<string>();
  for (const gap of trace?.gaps ?? []) {
    if (gap === "unresolved_conflict") continue;
    if (gap === "missing_test" && !assessment.hasQualifiedTraceTest && assessment.hasTestSourcedFact) {
      gapSet.add("验证追踪尚无合格运行实测记录（仅见测试来源 Fact，尚未纳入验证追踪）");
      continue;
    }
    gapSet.add(FINDING_TRACE_GAP_LABELS[gap] ?? sanitizeHandoffText(gap, 120));
  }
  if (latestRound?.missing?.length) {
    for (const item of latestRound.missing) {
      const cleaned = sanitizeHandoffText(item, 140);
      if (cleaned) gapSet.add(`验证轮次缺失项：${cleaned}`);
    }
  }
  if (detail.fact_evidence_trace?.replay?.blockers?.length) {
    for (const blocker of detail.fact_evidence_trace.replay.blockers) {
      const cleaned = sanitizeHandoffText(blocker, 140);
      if (cleaned) gapSet.add(`证据完整性阻塞：${cleaned}`);
    }
  }
  const unreadableFacts = (detail.fact_evidence_trace?.facts ?? []).filter((item) => !item.exists || !item.readable);
  if (unreadableFacts.length > 0) {
    gapSet.add(`存在 ${unreadableFacts.length} 条引用证据不可读或缺失，需回原记录核实`);
  }
  if (
    !assessment.hasQualifiedTraceTest
    && !gapSet.has(FINDING_TRACE_GAP_LABELS.missing_test)
    && !gapSet.has("验证追踪尚无合格运行实测记录（仅见测试来源 Fact，尚未纳入验证追踪）")
  ) {
    gapSet.add(
      assessment.hasTestSourcedFact
        ? "验证追踪尚无合格运行实测记录（仅见测试来源 Fact，尚未纳入验证追踪）"
        : "缺少目标环境运行实测证据",
    );
  }

  const gapList = [...gapSet];
  lines.push(`- **证据缺口**：${gapList.length > 0 ? gapList.join("；") : "无已记录的平台证据缺口"}`);
  lines.push(
    `- **证据冲突**：${assessment.conflictReasons.length > 0 ? assessment.conflictReasons.join("；") : "未记录明确冲突"}`,
  );

  const unrecordedItems: string[] = [];
  if (env.revisions.length === 0) unrecordedItems.push("目标修订版");
  if (!env.version) unrecordedItems.push("目标/软件版本");
  if (!env.environment) unrecordedItems.push("测试环境");
  if (!assessment.hasRuntimeTest) unrecordedItems.push("目标设备运行实测结果");
  lines.push(
    `- **未记录与交接边界**：${
      unrecordedItems.length > 0 ? `${unrecordedItems.join("、")}均未记录，未作推断或补全；` : ""
    }不代表接手人本地环境状态，完整上下文请打开上方详情链接核对。`,
  );

  return lines.join("\n");
}

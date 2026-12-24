/**
 * DeepSonar-Vulnology 形式化验证结论的只读报告投影（#1581）。
 * - 仅投影冻结的 `verification_state.vulnology` 或验证轮次快照中的 `vulnology` 审计记录；
 * - 绝不改写 Finding 的 `verify_status` 或人工 `disposition`；
 * - 明确区分条件可靠性（给定前提下 Lean 4 推导成立）与独立技术 Verify。
 */

export type VulnologyReportSource = {
  path: string;
  sha256: string;
  start_byte: number;
  end_byte: number;
  byte_count: number;
};

/** 导出报告专用脱敏复核备注摘要：不披露内部操作人标识（actor_id）或自由文本原因（reason），仅展示已审计记录状态。 */
export type VulnologyReportOverride = {
  recorded: true;
  overridden_at: string;
  subject_revision: string | null;
  prior_status: string | null;
};

export type VulnologyReportSummary = {
  status: string;
  mode: "advisory" | "enforce";
  /** 三态：旧记录缺此字段时保持 null（unknown），绝不按旧 formal_verified 推断为 true。 */
  deduction_proved: boolean | null;
  independent_evidence_bound: boolean | null;
  sources_anchored: boolean | null;
  artifact_anchored: boolean | null;
  formal_verified: boolean;
  blocking: boolean;
  would_block: boolean;
  request_source: string | null;
  source_fact_id: string | null;
  subject_revision: string | null;
  rule: string | null;
  verdict: string | null;
  lifted_parents: string[];
  failed_gates: string[];
  axioms: string[];
  verified_sources: VulnologyReportSource[];
  elapsed_ms: number | null;
  reason: string | null;
  correction_hint: string | null;
  override: VulnologyReportOverride | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown, limit = 32): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim())
    .slice(0, limit);
}

function normalizeSources(value: unknown, limit = 16): VulnologyReportSource[] {
  if (!Array.isArray(value)) return [];
  const out: VulnologyReportSource[] = [];
  for (const item of value) {
    if (out.length >= limit) break;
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

/** 从 Finding `verification_state` 或验证轮次快照提取结构化 Vulnology 摘要。 */
export function extractVulnologyReportSummary(
  verificationState: unknown,
  snapshot?: unknown,
): VulnologyReportSummary | null {
  const stateRec = asRecord(verificationState);
  const snapRec = asRecord(snapshot);
  const raw = asRecord(stateRec?.vulnology) ?? asRecord(snapRec?.vulnology);
  if (!raw) return null;
  const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim() : "unknown";
  if (status === "disabled") return null;
  const verifiedSources = normalizeSources(raw.verified_sources);
  const optBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  const rawOverride = asRecord(raw.override);
  const override: VulnologyReportOverride | null =
    rawOverride &&
    typeof rawOverride.overridden_at === "string" &&
    (rawOverride.recorded === true ||
      (typeof rawOverride.actor_id === "string" && typeof rawOverride.reason === "string"))
      ? {
          recorded: true,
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
  return {
    status,
    mode: raw.mode === "enforce" ? "enforce" : "advisory",
    deduction_proved: optBool(raw.deduction_proved),
    independent_evidence_bound: optBool(raw.independent_evidence_bound),
    sources_anchored: optBool(raw.sources_anchored),
    artifact_anchored: optBool(raw.artifact_anchored),
    formal_verified: raw.formal_verified === true,
    blocking: raw.blocking === true,
    would_block: raw.would_block === true,
    request_source: typeof raw.request_source === "string" && raw.request_source.trim() ? raw.request_source.trim() : null,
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
    override,
  };
}

const STATUS_LABEL: Record<string, string> = {
  proved: "已形式化证成（proved）",
  deduction_only: "仅推导成立（未锚定源码，deduction_only）",
  safe: "规则判定安全（safe）",
  rejected: "前提或门禁未通过（rejected）",
  not_applicable: "规则暂不适用（not_applicable）",
  skipped_no_request: "未提交结构化证明请求（skipped_no_request）",
  unavailable: "平台形式化验证器暂不可用（unavailable）",
};

function triLabel(value: boolean | null, yes: string, no: string): string {
  if (value === true) return yes;
  if (value === false) return no;
  return "unknown (legacy)";
}

/** 渲染单条 Finding 的形式化验证只读章节（无记录时返回空数组）。 */
export function renderVulnologyReportLines(summary: VulnologyReportSummary | null | undefined): string[] {
  if (!summary) return [];
  const label = STATUS_LABEL[summary.status] ?? summary.status;
  const modeLabel = summary.mode === "enforce" ? "强制硬门（enforce）" : "观察兼容（advisory）";
  const lines = [
    "## Formal verification (DeepSonar-Vulnology / Lean 4)",
    "",
    `- Status: ${label}`,
    `- Mode: ${modeLabel}${summary.blocking ? " · blocking" : summary.would_block ? " · would_block (shadow)" : ""}`,
  ];
  if (summary.override) {
    lines.push(
      `- Human review note: recorded (at=${summary.override.overridden_at}; formal_verified remains false; does not bypass formal/integrity gates)`,
    );
  }
  if (summary.rule) lines.push(`- Rule: \`${summary.rule}\``);
  lines.push(
    `- Proof split: deduction=${triLabel(summary.deduction_proved, "proved", "not_proved")} · independent_fact=${triLabel(summary.independent_evidence_bound, "bound", "unbound")} · sources_anchored=${triLabel(summary.sources_anchored, "yes", "no")} · artifact_anchored=${triLabel(summary.artifact_anchored, "yes", "no")}`,
  );
  if (summary.source_fact_id || summary.subject_revision) {
    lines.push(
      `- Provenance: source=${summary.request_source ?? "unknown"}${summary.source_fact_id ? ` · fact=${summary.source_fact_id}` : ""}${summary.subject_revision ? ` · revision=${summary.subject_revision}` : ""}`,
    );
  }
  if (summary.lifted_parents.length > 0) {
    lines.push(`- Lifted parents: ${summary.lifted_parents.map((p) => `\`${p}\``).join(", ")}`);
  }
  if (summary.axioms.length > 0) {
    lines.push(`- Axioms: ${summary.axioms.map((a) => `\`${a}\``).join(", ")}`);
  }
  if (summary.elapsed_ms !== null) {
    lines.push(`- Kernel elapsed: ${summary.elapsed_ms} ms`);
  }
  if (summary.failed_gates.length > 0) {
    lines.push(`- Failed gates: ${summary.failed_gates.map((g) => `\`${g}\``).join(", ")}`);
  }
  if (summary.verified_sources.length > 0) {
    lines.push("- Verified source anchors:");
    for (const src of summary.verified_sources) {
      lines.push(
        `  - \`${src.path}\` (bytes ${src.start_byte}..${src.end_byte}, ${src.byte_count} B, sha256 \`${src.sha256}\`)`,
      );
    }
  }
  if (summary.reason) lines.push(`- Detail: ${summary.reason}`);
  if (summary.correction_hint) lines.push(`- Guidance: ${summary.correction_hint}`);
  lines.push(
    "- Scope boundary: Lean 4 核验仅担保给定证据前提下的条件可靠性，不替代动态复现、独立 Verify 或人工处置。",
  );
  return lines;
}

/** 若报告正文未包含形式化验证区块且冻结输入存在记录，则追加只读可信摘要。 */
export function attachVulnologyToFindingMarkdown(
  markdown: string,
  summary: VulnologyReportSummary | null | undefined,
): string {
  if (!summary) return markdown;
  if (markdown.includes("## Formal verification (DeepSonar-Vulnology / Lean 4)")) return markdown;
  const block = renderVulnologyReportLines(summary).join("\n");
  return block ? `${markdown.trimEnd()}\n\n${block}` : markdown;
}

/**
 * 对照检查（VerificationEvidence.control_check）只读三维诊断投影辅助（观察模式，#1697）。
 * - 严格保留「材料声明 / 留存附件完整性 / 独立结论与执行保证」三栏边界；
 * - 绝不改写 Finding verify_status、Fact verification_status 或人工 disposition；
 * - 始终保留「执行未经宿主认证（not_attested）」提示。
 */
import type {
  ControlCheckDiagnosis,
  ControlCheckDiagnosisStatus,
  ControlCheckErrorCode,
  FindingDetail,
} from "./api";

export const CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL = "执行未经宿主认证（not_attested）";

export const CONTROL_CHECK_STATUS_META: Record<
  ControlCheckDiagnosisStatus,
  { label: string; tone: "success" | "danger" | "warn" | "neutral" }
> = {
  control_supports: { label: "对照支持", tone: "success" },
  control_refutes: { label: "对照不支持", tone: "danger" },
  insufficient_evidence: { label: "证据不足", tone: "warn" },
  unrecorded: { label: "未记录对照", tone: "neutral" },
  legacy_unrecorded: { label: "历史未记录", tone: "neutral" },
};

export const CONTROL_CHECK_ERROR_LABELS: Record<ControlCheckErrorCode, string> = {
  control_check_invalid: "对照字段不符合严格契约",
  control_source_invalid: "来源 Job / Attempt / 产物身份不可用",
  control_artifact_refs_missing: "缺少对照留存附件引用",
  control_evidence_unreadable: "对照留存附件不可读或超出预算",
  control_digest_mismatch: "对照留存附件摘要与实际字节不符",
  control_revision_mismatch: "对照声明修订版与冻结修订版不一致",
  control_artifact_reused_from_primary: "复用主测试同一可信留存记录",
  control_declared_uri_duplicated: "声明引用重复（未定位可信记录）",
  control_artifact_content_identical: "不同记录但实测字节相同（不证明独立）",
  control_claim_contradicted: "对照声明与实际结果或主测试结论矛盾",
};

export const CONTROL_CHECK_OUTCOME_LABELS: Record<string, string> = {
  supports: "声称支持（supports）",
  refutes: "声称不支持（refutes）",
  inconclusive: "声称无定论（inconclusive）",
};

export interface FindingControlCheckEntry {
  fact_id: string;
  role: string | null;
  subject_revision: string | null;
  primary_retained_bytes_verified: boolean;
  diagnosis: ControlCheckDiagnosis;
}

export function formatControlCheckCheckState(
  value: boolean | null,
  positiveLabel: string,
  negativeLabel: string,
  unsetLabel = "未核验",
): string {
  if (value === true) return positiveLabel;
  if (value === false) return negativeLabel;
  return unsetLabel;
}

export function controlCheckErrorLabel(code: ControlCheckErrorCode): string {
  return CONTROL_CHECK_ERROR_LABELS[code] ?? code;
}

export function extractFindingControlCheckEntries(
  detail: Pick<FindingDetail, "fact_evidence_trace"> | null | undefined,
): FindingControlCheckEntry[] {
  const facts = detail?.fact_evidence_trace?.facts;
  if (!Array.isArray(facts) || facts.length === 0) return [];
  const out: FindingControlCheckEntry[] = [];
  for (const item of facts) {
    if (!item?.control_check_diagnosis) continue;
    out.push({
      fact_id: item.ref_id,
      role: item.source?.role ?? null,
      subject_revision: item.subject_revision ?? null,
      primary_retained_bytes_verified: item.retained_bytes_verified === true,
      diagnosis: item.control_check_diagnosis,
    });
  }
  return out;
}

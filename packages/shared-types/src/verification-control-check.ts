import { z } from "zod";

const nonEmptyText = (max: number) => z.string().min(1).max(max).regex(/\S/u);

/** 对照检查声称结论：与 VerificationEvidence.outcome 对齐。 */
export const VerificationControlCheckOutcome = z.enum(["supports", "refutes", "inconclusive"]);
export type VerificationControlCheckOutcome = z.infer<typeof VerificationControlCheckOutcome>;

/** 对照检查留存附件引用：URI 非空且有界，SHA-256 若提供必须为合法 64 位十六进制（可带 sha256: 前缀）。 */
export const VerificationControlCheckArtifactRef = z
  .object({
    uri: nonEmptyText(2000),
    sha256: z
      .string()
      .regex(/^(?:sha256:)?[a-fA-F0-9]{64}$/iu, "sha256 必须是 64 位十六进制摘要（可带 sha256: 前缀）")
      .optional(),
  })
  .strict();
export type VerificationControlCheckArtifactRef = z.infer<typeof VerificationControlCheckArtifactRef>;

/**
 * 绑定到 VerificationEvidence 的可选对照检查证据（观察模式，#1697）。
 * - 严格 `.strict()` 与有界约束，不接受未知字段（包括不属于此契约的 `proof_path`）；
 * - 仅表达 Agent 提交的对照材料声明，绝不构成宿主执行认证（`execution_assurance` 恒为 `not_attested`）。
 */
export const VerificationControlCheck = z
  .object({
    subject_revision: nonEmptyText(500),
    outcome: VerificationControlCheckOutcome,
    environment: nonEmptyText(1000).optional(),
    steps: z.array(nonEmptyText(2000)).min(1).max(50),
    expected: nonEmptyText(5000),
    actual: nonEmptyText(5000),
    exit_code: z.number().int().min(-2147483648).max(2147483647).optional(),
    expected_exit_code: z.number().int().min(-2147483648).max(2147483647).optional(),
    artifact_refs: z.array(VerificationControlCheckArtifactRef).max(20).optional(),
    runtime_digest: nonEmptyText(128).optional(),
    limitations: z.array(nonEmptyText(1000)).max(20).optional(),
  })
  .strict();
export type VerificationControlCheck = z.infer<typeof VerificationControlCheck>;

/** 只读对照检查诊断状态（五态）。 */
export type ControlCheckDiagnosisStatus =
  | "control_supports"
  | "control_refutes"
  | "insufficient_evidence"
  | "unrecorded"
  | "legacy_unrecorded";

/** 只读对照检查反作弊错误码。 */
export type ControlCheckErrorCode =
  | "control_check_invalid"
  | "control_source_invalid"
  | "control_artifact_refs_missing"
  | "control_evidence_unreadable"
  | "control_digest_mismatch"
  | "control_revision_mismatch"
  | "control_artifact_reused_from_primary"
  | "control_declared_uri_duplicated"
  | "control_artifact_content_identical"
  | "control_claim_contradicted";

/** 维度 1：Agent 提交的材料声明（不可信自述，仅作原样只读呈现）。 */
export interface ControlCheckMaterialClaim {
  recorded: boolean;
  subject_revision: string | null;
  environment: string | null;
  steps: string[];
  expected: string | null;
  actual: string | null;
  exit_code: number | null;
  expected_exit_code: number | null;
  runtime_digest: string | null;
  artifact_refs: Array<{ uri: string; sha256?: string | null }>;
  limitations: string[];
  claimed_outcome: VerificationControlCheckOutcome | null;
}

/** 宿主侧对主测试与对照声明附件的实测覆盖范围：all=两边全部声明附件均有实测字节，partial=仅测到子集，none=无实测字节。 */
export type ControlCheckObservedByteCoverage = "all" | "partial" | "none";

/** 维度 2：宿主侧留存附件完整性、修订匹配、引用记录独立性、实测字节差异性与声明自洽性核验。 */
export interface ControlCheckRetainedIntegrity {
  retained_bytes_verified: boolean;
  revision_matched: boolean | null;
  /** 仅当来源有效且主/对照两边全部声明附件均已可信定位且无重叠 URI 时为 true；发现同 URI 复用为 false；缺主附件、来源不可解析或仅部分定位为 null（未知）。 */
  distinct_from_primary: boolean | null;
  /** 仅当两边全部声明附件均有宿主实测字节且无摘要重叠时为 true；发现实测字节相同为 false；任一侧缺失或仅测到子集为 null（未知）。 */
  observed_content_distinct_from_primary: boolean | null;
  /** 区分已测子集（partial）、全部字节均有记录（all）与未实测（none）。 */
  observed_byte_coverage: ControlCheckObservedByteCoverage;
  claim_consistent: boolean | null;
  observed_content_digests: Record<string, string>;
  /** 两边均已可信定位且指向同一留存记录的 URI。 */
  reused_artifact_uris: string[];
  /** 仅声明 URI 重复、但来源未核验或留存记录未定位的 URI（记录关系保持未知）。 */
  duplicate_declared_uris: string[];
  identical_observed_sha256s: string[];
  error_codes: ControlCheckErrorCode[];
  reasons: string[];
}

/** 单条 Fact 的只读三维对照检查诊断（观察模式，不阻断确认硬门）。 */
export interface ControlCheckDiagnosis {
  mode: "observation";
  status: ControlCheckDiagnosisStatus;
  material_claim: ControlCheckMaterialClaim;
  retained_integrity: ControlCheckRetainedIntegrity;
  execution_assurance: "not_attested";
  summary: string;
  boundary_note: string;
  legacy_contract_version: string | null;
}

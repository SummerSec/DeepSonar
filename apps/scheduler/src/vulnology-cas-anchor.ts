/**
 * DeepSonar-Vulnology 的 CAS Blob 摘要锚定与平台确定性观测事实派生模块（#1849 P1-3）。
 * - 拆分本地工作区文件来源与 CAS Blob 来源（`cas://sha256/<64hex>` / `cas-blob://...`），
 *   防止 Lean 4 尝试在 `--base-dir` 下读取 `cas://` URI；
 * - 由可信内核直接对照平台权威冻结摘要清单校验 CAS Blob 摘要，不信任自报 JSON；
 * - 仅采信通过 `isQualifiedPlatformVerifierFact` 严格校验的独立 `platform_verifier` Fact
 *   派生的结构化观测证据与 `cas://sha256/<hex>` 来源绑定；未通过校验的自报
 *   `deterministic_verification` 一律拒收。
 */
import { lstatSync } from "node:fs";
import path from "node:path";
import { PLATFORM_VERIFIER_SOURCE_ROLE, parseManagedCasBlobUri } from "@deepsonar/shared-types";
import { isQualifiedPlatformVerifierFact } from "./deterministic-poc-verifier.js";
import type { VulnologySourceBinding, VulnologyVerifiedSource } from "./vulnology-client.js";

const HEX_SHA256_RE = /^[0-9a-f]{64}$/iu;
const CAS_SCHEME_RE = /^(?:cas|cas-blob):\/\//iu;
const CAS_SHA256_PATH_RE = /^cas:\/\/sha256\/([0-9a-f]{64})(?:\/.*)?$/iu;
const CAS_BLOB_EMBEDDED_SHA_RE = /^cas-blob:\/\/(?:sha256\/)?([0-9a-f]{64})(?:\/.*)?$/iu;
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/u;
const MAX_SOURCES = 32;

export type VulnologyCasBlobBinding = Extract<VulnologySourceBinding, { kind: "cas_blob" }>;
export type VulnologyWorkspaceBinding = Extract<VulnologySourceBinding, { path: string }>;

/** 判断来源条目是否为 #1865 结构化 `cas_blob` 绑定。 */
export function isStructuredCasBlobSource(
  src: VulnologySourceBinding,
): src is VulnologyCasBlobBinding {
  return src.kind === "cas_blob" && "blob_uri" in src;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeHexSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/^sha256:/iu, "");
  return HEX_SHA256_RE.test(cleaned) ? cleaned.toLowerCase() : null;
}

/** 判断来源路径是否为 CAS Blob 引用（`cas://...` 或 `cas-blob://...`）。 */
export function isCasBlobSourcePath(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return Boolean(trimmed) && CAS_SCHEME_RE.test(trimmed);
}

/** 将 `vulnology.sources` 拆分为本地工作区文件来源、旧式 `cas://` 来源与结构化 `cas_blob` 来源。 */
export function splitVulnologySources(
  sources: readonly VulnologySourceBinding[] | undefined,
): {
  localSources: VulnologyWorkspaceBinding[];
  casSources: VulnologySourceBinding[];
  casBlobSources: VulnologyCasBlobBinding[];
} {
  const localSources: VulnologyWorkspaceBinding[] = [];
  const casSources: VulnologySourceBinding[] = [];
  const casBlobSources: VulnologyCasBlobBinding[] = [];
  if (!Array.isArray(sources)) return { localSources, casSources, casBlobSources };
  for (const src of sources) {
    if (isStructuredCasBlobSource(src)) {
      casBlobSources.push(src);
    } else if (isCasBlobSourcePath(src.path)) {
      casSources.push(src);
    } else {
      localSources.push(src);
    }
  }
  return { localSources, casSources, casBlobSources };
}

export type CasBlobPrecheckStatus =
  | "none"
  | "security_rejected"
  | "digest_mismatch"
  | "authoritative_unavailable"
  | "anchored";

export type CasBlobPrecheckResult = {
  status: CasBlobPrecheckStatus;
  failed_gate: string | null;
  reason: string | null;
  unmatched_digests: string[];
};

function hasSymlinkSegmentUnderBase(blobDir: string, relativeUri: string): boolean {
  const trimmedBase = blobDir.trim();
  if (!trimmedBase) return false;
  const baseAbs = path.resolve(trimmedBase);
  const segments = relativeUri.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const targetAbs = path.resolve(baseAbs, ...segments);
  const prefix = baseAbs.endsWith(path.sep) ? baseAbs : `${baseAbs}${path.sep}`;
  if (!targetAbs.startsWith(prefix)) return true;
  let current = baseAbs;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

/**
 * 在调用外部 Lean 4 IPC 之前，对结构化 `cas_blob` 绑定执行内核级前置隔离校验（#1865）：
 * - URI 必须严格通过 `parseManagedCasBlobUri` 且内嵌摘要与 `sha256` 一致；
 * - 字节切片须满足 `end_byte >= start_byte` 且附带合法 64 位 `slice_sha256`；
 * - `traffic-evidence/<projectId>/...` 必须与当前任务 `projectId` 严格一致（缺失或不匹配直接拒收，不泄漏跨项目对象是否存在）；
 * - 若配置了 `blobDir`，逐段 `lstatSync` 拒绝任何符号链接与目录越界；
 * - 权威摘要清单为空返回 `authoritative_unavailable`（由调用方剥离 `cas_blob`，不向 Lean 4 暴露未核验磁盘路径）；
 * - 权威摘要清单非空时，任一摘要不在清单内（含已撤销资产）即在 IPC 前返回 `digest_mismatch` 拒绝。
 */
export function validateCasBlobBindingsForProject(
  casBlobSources: readonly VulnologyCasBlobBinding[],
  opts: {
    projectId?: string | null;
    authoritativeDigests: ReadonlySet<string>;
    blobDir?: string | null;
  },
): CasBlobPrecheckResult {
  if (!Array.isArray(casBlobSources) || casBlobSources.length === 0) {
    return { status: "none", failed_gate: null, reason: null, unmatched_digests: [] };
  }

  const normalizedProjectId = nonEmptyText(opts.projectId).toLowerCase();
  const blobDir = typeof opts.blobDir === "string" ? opts.blobDir.trim() : "";
  const validatedDigests: string[] = [];

  for (const src of casBlobSources) {
    const uri = typeof src.blob_uri === "string" ? src.blob_uri : "";
    const embedded = parseManagedCasBlobUri(uri);
    if (!embedded) {
      return {
        status: "security_rejected",
        failed_gate: "SourceBinding.verification_failed",
        reason: "CAS Blob 引用未通过受管 URI 与隔离校验",
        unmatched_digests: [],
      };
    }

    const declaredSha = normalizeHexSha256(src.sha256);
    if (!declaredSha || declaredSha !== embedded) {
      return {
        status: "digest_mismatch",
        failed_gate: "Vulnology.unfrozen_source_digest",
        reason: "CAS Blob 摘要与受管 URI 或平台权威冻结清单不一致",
        unmatched_digests: declaredSha ? [declaredSha] : [],
      };
    }

    const hasSlice = src.start_byte !== undefined || src.end_byte !== undefined;
    if (hasSlice) {
      const startOk = typeof src.start_byte === "number" && Number.isInteger(src.start_byte) && src.start_byte >= 0;
      const endOk =
        src.end_byte === undefined ||
        (typeof src.end_byte === "number" && Number.isInteger(src.end_byte) && src.end_byte >= (startOk ? src.start_byte! : 0));
      const sliceOk = normalizeHexSha256(src.slice_sha256) !== null;
      if (!startOk || !endOk || !sliceOk) {
        return {
          status: "security_rejected",
          failed_gate: "SourceBinding.verification_failed",
          reason: "CAS Blob 引用未通过受管 URI 与隔离校验",
          unmatched_digests: [],
        };
      }
    }

    if (uri.startsWith("traffic-evidence/")) {
      const uriProjectId = uri.split("/")[1]?.toLowerCase() ?? "";
      if (!normalizedProjectId || normalizedProjectId !== uriProjectId) {
        return {
          status: "security_rejected",
          failed_gate: "SourceBinding.verification_failed",
          reason: "CAS Blob 引用未通过受管 URI 与隔离校验",
          unmatched_digests: [],
        };
      }
    }

    if (blobDir && hasSymlinkSegmentUnderBase(blobDir, uri)) {
      return {
        status: "security_rejected",
        failed_gate: "SourceBinding.verification_failed",
        reason: "CAS Blob 引用未通过受管 URI 与隔离校验",
        unmatched_digests: [],
      };
    }

    validatedDigests.push(declaredSha);
  }

  if (opts.authoritativeDigests.size === 0) {
    return {
      status: "authoritative_unavailable",
      failed_gate: "Vulnology.authoritative_anchor_unavailable",
      reason: "缺少平台权威冻结附件清单，不向外部内核透传未核验 CAS Blob",
      unmatched_digests: [],
    };
  }

  const unmatched = validatedDigests.filter((sha) => !opts.authoritativeDigests.has(sha));
  if (unmatched.length > 0) {
    return {
      status: "digest_mismatch",
      failed_gate: "Vulnology.unfrozen_source_digest",
      reason: "CAS Blob 摘要不在当前项目与 Finding 的有效权威冻结清单中",
      unmatched_digests: Array.from(new Set(unmatched)),
    };
  }

  return { status: "anchored", failed_gate: null, reason: null, unmatched_digests: [] };
}

export type CasBlobAnchorStatus =
  | "none"
  | "authoritative_unavailable"
  | "digest_mismatch"
  | "anchored";

export type CasBlobAnchorResult = {
  status: CasBlobAnchorStatus;
  verified_sources: VulnologyVerifiedSource[];
  unmatched_digests: string[];
};

function validateCasPathSelfConsistency(
  rawPath: string,
  declaredSha: string,
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || PATH_TRAVERSAL_RE.test(trimmed)) return false;
  if (/^cas:\/\//iu.test(trimmed)) {
    const match = CAS_SHA256_PATH_RE.exec(trimmed);
    if (!match) return false;
    return match[1]!.toLowerCase() === declaredSha;
  }
  if (/^cas-blob:\/\//iu.test(trimmed)) {
    const body = trimmed.slice("cas-blob://".length);
    if (!body || body.startsWith("/")) return false;
    const embedded = CAS_BLOB_EMBEDDED_SHA_RE.exec(trimmed);
    if (embedded) {
      return embedded[1]!.toLowerCase() === declaredSha;
    }
    return true;
  }
  return false;
}

/**
 * 对照平台权威冻结 SHA-256 清单核验全部 CAS Blob 来源：
 * - 无 CAS 来源返回 `none`；
 * - 任一 CAS 来源自身格式非法/摘要与路径不一致 -> `digest_mismatch`；
 * - 权威清单为空 -> `authoritative_unavailable`；
 * - 任一 CAS 来源摘要不在权威清单 -> `digest_mismatch`；
 * - 全部命中 -> `anchored` 并输出对应 `verified_sources`。
 */
export function verifyCasBlobSourcesAgainstAuthoritative(
  casSources: readonly VulnologySourceBinding[],
  authoritativeDigests: ReadonlySet<string>,
): CasBlobAnchorResult {
  if (!Array.isArray(casSources) || casSources.length === 0) {
    return { status: "none", verified_sources: [], unmatched_digests: [] };
  }

  const normalizedEntries: Array<{
    src: VulnologySourceBinding;
    sha256: string;
    pathValid: boolean;
  }> = [];
  const invalidDigests: string[] = [];

  for (const src of casSources) {
    const rawRef = isStructuredCasBlobSource(src) ? src.blob_uri : src.path;
    const sha256 = normalizeHexSha256(src.sha256);
    if (!sha256) {
      invalidDigests.push(String(src.sha256 ?? "").trim() || rawRef);
      normalizedEntries.push({ src, sha256: "", pathValid: false });
      continue;
    }
    const pathValid = isStructuredCasBlobSource(src)
      ? parseManagedCasBlobUri(src.blob_uri) === sha256
      : validateCasPathSelfConsistency(src.path, sha256);
    if (!pathValid) {
      invalidDigests.push(sha256);
    }
    normalizedEntries.push({ src, sha256, pathValid });
  }

  if (invalidDigests.length > 0) {
    return {
      status: "digest_mismatch",
      verified_sources: [],
      unmatched_digests: Array.from(new Set(invalidDigests)),
    };
  }

  if (authoritativeDigests.size === 0) {
    return {
      status: "authoritative_unavailable",
      verified_sources: [],
      unmatched_digests: [],
    };
  }

  const unmatched: string[] = [];
  const verifiedSources: VulnologyVerifiedSource[] = [];
  for (const entry of normalizedEntries) {
    if (!authoritativeDigests.has(entry.sha256)) {
      unmatched.push(entry.sha256);
      continue;
    }
    const startByte =
      typeof entry.src.start_byte === "number" &&
      Number.isInteger(entry.src.start_byte) &&
      entry.src.start_byte >= 0
        ? entry.src.start_byte
        : 0;
    const endByte =
      typeof entry.src.end_byte === "number" &&
      Number.isInteger(entry.src.end_byte) &&
      entry.src.end_byte >= startByte
        ? entry.src.end_byte
        : startByte;
    const verifiedRef = isStructuredCasBlobSource(entry.src) ? entry.src.blob_uri : entry.src.path;
    verifiedSources.push({
      ...(isStructuredCasBlobSource(entry.src) ? { kind: "cas_blob" as const } : {}),
      path: verifiedRef,
      sha256: entry.sha256,
      start_byte: startByte,
      end_byte: endByte,
      byte_count: Math.max(0, endByte - startByte),
      ...(isStructuredCasBlobSource(entry.src) && entry.src.slice_sha256
        ? { slice_sha256: entry.src.slice_sha256.toLowerCase() }
        : {}),
    });
  }

  if (unmatched.length > 0) {
    return {
      status: "digest_mismatch",
      verified_sources: [],
      unmatched_digests: Array.from(new Set(unmatched)),
    };
  }

  return {
    status: "anchored",
    verified_sources: verifiedSources,
    unmatched_digests: [],
  };
}

export type PlatformVerifierEvidenceResult =
  | {
      status: "absent";
      evidence: null;
      sources: VulnologySourceBinding[];
      digests: string[];
    }
  | {
      status: "rejected";
      reason: string;
      evidence: null;
      sources: VulnologySourceBinding[];
      digests: string[];
    }
  | {
      status: "qualified";
      evidence: Record<string, unknown>;
      sources: VulnologySourceBinding[];
      digests: string[];
    };

/**
 * 从独立 Fact 行派生经过严格校验的 `platform_verifier` 结构化观测证据与 `cas://sha256/<hex>` 来源。
 * - 若行内既无 `deterministic_verification` 也未声称 `source_role="platform_verifier"` -> `absent`；
 * - 若行内出现 `deterministic_verification` 或声称 `platform_verifier`，但未通过 `isQualifiedPlatformVerifierFact` -> `rejected`；
 * - 仅通过校验时输出 `qualified`，绝不采信模型自报布尔值。
 */
export function extractQualifiedPlatformVerifierEvidence(
  row: Record<string, unknown>,
  originJobId: string | null | undefined,
): PlatformVerifierEvidenceResult {
  const body = isObject(row.body_json) ? row.body_json : isObject(row.body) ? row.body : null;
  const ver = isObject(row.verification)
    ? row.verification
    : isObject(body?.verification)
      ? body.verification
      : null;

  const hasFlatDet = row.deterministic_verification !== undefined;
  const hasFlatRole = row.source_role !== undefined;
  const hasNestedDet = ver?.deterministic_verification !== undefined;
  const hasNestedRole = ver?.source_role === PLATFORM_VERIFIER_SOURCE_ROLE;
  const claimsPlatformVerifier =
    hasFlatDet ||
    hasNestedDet ||
    row.source_role === PLATFORM_VERIFIER_SOURCE_ROLE ||
    hasNestedRole;

  if (!claimsPlatformVerifier) {
    return { status: "absent", evidence: null, sources: [], digests: [] };
  }

  // 若存在平铺字段，严格以顶层权威字段为准（防止 body_json.verification 覆写 job_type / source_role / job_status）。
  // 若为原始 canvas_nodes 行形状，仅从 body_json.verification 提取核验载荷，并要求顶层 job_type === "platform_verifier"。
  const useFlat = hasFlatDet || hasFlatRole;
  if (!useFlat && nonEmptyText(row.job_type) !== PLATFORM_VERIFIER_SOURCE_ROLE) {
    return {
      status: "rejected",
      reason: "非 platform_verifier 任务类型不得自报 deterministic_verification 或 platform_verifier 身份",
      evidence: null,
      sources: [],
      digests: [],
    };
  }
  const candidate: Record<string, unknown> = useFlat
    ? row
    : {
        node_id: row.node_id ?? row.id,
        finding_id: row.finding_id ?? ver?.finding_id,
        job_id: row.job_id,
        job_type: row.job_type,
        job_status: row.job_status,
        source_job_id: row.source_job_id ?? row.job_id,
        source_role: ver?.source_role,
        outcome: row.outcome ?? ver?.outcome,
        subject_revision: row.subject_revision ?? ver?.subject_revision,
        expected: row.expected ?? ver?.expected,
        actual: row.actual ?? ver?.actual,
        artifact_refs: row.artifact_refs ?? ver?.artifact_refs,
        observed_content_digests: row.observed_content_digests ?? ver?.observed_content_digests,
        content_readable: row.content_readable ?? ver?.content_readable,
        deterministic_verification: ver?.deterministic_verification,
      };

  if (!isQualifiedPlatformVerifierFact(candidate, { originJobId })) {
    return {
      status: "rejected",
      reason: "deterministic_verification 未通过 isQualifiedPlatformVerifierFact 校验，拒绝采信该平台真证据声明",
      evidence: null,
      sources: [],
      digests: [],
    };
  }

  const det = candidate.deterministic_verification as Record<string, unknown>;
  const attackSha = normalizeHexSha256(det.attack_sha256);
  const controlSha = normalizeHexSha256(det.control_sha256);
  if (!attackSha || !controlSha) {
    return {
      status: "rejected",
      reason: "platform_verifier 缺少合法的 attack_sha256 或 control_sha256",
      evidence: null,
      sources: [],
      digests: [],
    };
  }

  const digestSet = new Set<string>([attackSha, controlSha]);
  const refs = Array.isArray(candidate.artifact_refs) ? candidate.artifact_refs : [];
  const observed = isObject(candidate.observed_content_digests) ? candidate.observed_content_digests : {};
  for (const item of refs) {
    if (!isObject(item)) continue;
    const uri = nonEmptyText(item.uri);
    const declaredSha = normalizeHexSha256(item.sha256);
    const observedSha = uri ? normalizeHexSha256(observed[uri]) : null;
    if (declaredSha && observedSha && declaredSha === observedSha) {
      digestSet.add(observedSha);
    }
  }
  const digests = Array.from(digestSet).slice(0, MAX_SOURCES);
  const sources: VulnologySourceBinding[] = digests.map((sha) => ({
    path: `cas://sha256/${sha}`,
    sha256: sha,
  }));

  const oracleKind = nonEmptyText(det.oracle_kind);
  const diffDigest = nonEmptyText(det.differential_digest) || null;
  const runtimeImageKey = nonEmptyText(det.runtime_image_key) || null;

  const evidence: Record<string, unknown> = {
    platform_verifier_passed: det.passed === true,
    verifier: PLATFORM_VERIFIER_SOURCE_ROLE,
    oracle_kind: oracleKind,
    control_baseline_verified: det.control_baseline_verified === true,
    authorization_verified: det.authorization_verified === true,
    attack_sha256: attackSha,
    control_sha256: controlSha,
    ...(diffDigest ? { differential_digest: diffDigest } : {}),
    ...(runtimeImageKey ? { runtime_image_key: runtimeImageKey } : {}),
    verified_digest_count: digests.length,
  };

  return {
    status: "qualified",
    evidence,
    sources,
    digests,
  };
}

function sourceBindingKey(item: VulnologySourceBinding): string {
  const ref = isStructuredCasBlobSource(item) ? `cas_blob:${item.blob_uri.trim()}` : `path:${item.path.trim()}`;
  const slice = isStructuredCasBlobSource(item) ? (item.slice_sha256 ?? "").trim().toLowerCase() : "";
  return `${ref}|${item.sha256.trim().toLowerCase()}|${item.start_byte ?? ""}|${item.end_byte ?? ""}|${slice}`;
}

/** 合并本地来源与 CAS Blob 来源并按引用与摘要去重，受 32 条上限约束。 */
export function mergeVulnologySources(
  primary: readonly VulnologySourceBinding[] | undefined,
  extra: readonly VulnologySourceBinding[] | undefined,
): VulnologySourceBinding[] | undefined {
  const out: VulnologySourceBinding[] = [];
  const seen = new Set<string>();
  for (const list of [primary, extra]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = sourceBindingKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= MAX_SOURCES) return out;
    }
  }
  return out.length > 0 ? out : undefined;
}

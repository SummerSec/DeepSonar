/**
 * 项目级只读查重与 emit_finding 重复候选非阻断回执（#1725）。
 *
 * 边界：
 * - 强制由当前 Job 绑定权威 project_id，绝不接受调用方传入任意 project_id / canvas_id。
 * - 只返回有界只读摘要（不含 summary 全文、raw_json 或敏感键），控制上下文预算。
 * - 跨画布记录绝不进入 Hub referable_ids。
 * - emit_finding 仅返回结构化重复候选提示，不因启发式命中硬阻断合法提交。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { GRAPH_QUERY_LIMITS, sharedAssetIsolationModes } from "@deepsonar/shared-types";
import { z } from "zod";
import { config } from "../../config.js";
import type { sql } from "../../db.js";
import { ControlInputError } from "../../control-input.js";
import { isBlindCoverageScope } from "../coverage-frontier/runtime-bridge.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import {
  extractUpstreamAnchors,
  hasConflictingUpstreamAnchors,
  matchUpstreamAnchors,
} from "./anchors.js";
import {
  FINDING_RESEARCH_MERGE_THRESHOLD,
  locationParts,
  researchTokens,
  semanticSimilarity,
  type ResearchCandidate,
} from "./policy.js";

export type LookupDatabase = typeof sql;

export const PROJECT_FINDING_LOOKUP_SCAN_LIMIT = 1000;
export const EMIT_FINDING_DUPLICATE_CANDIDATES_LIMIT = 5;

const UNCONVERGED_VERIFY_STATUSES = new Set(["pending", "verifying"]);
const FINDING_DETAIL_SECRET_KEY = /token|secret|password|authorization|credential|api[_-]?key|cookie/i;

export interface ProjectFindingDetailItem {
  id: string;
  origin_canvas_id: string;
  origin_job_id: string;
  same_canvas: boolean;
  title: string;
  location: string | null;
  severity: string | null;
  profile: string;
  category: string | null;
  tags: string[];
  summary: string | null;
  content_source: "finding_summary" | "finding_report";
  report_version: number | null;
  report_markdown_sha256: string | null;
  evidence_refs: unknown[];
  verify_status: string;
  disposition: string;
}

export function stripFindingDetailSecrets(value: unknown, depth = 0): unknown {
  if (depth > 4 || value == null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => stripFindingDetailSecrets(item, depth + 1));
  }
  if (typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FINDING_DETAIL_SECRET_KEY.test(key)) continue;
    out[key] = stripFindingDetailSecrets(nested, depth + 1);
  }
  return out;
}

interface SqlFindingDetailRow {
  id: string;
  title: string;
  severity: string | null;
  profile: string;
  category: string | null;
  tags_json: unknown;
  location: string | null;
  summary: string | null;
  evidence_refs_json: unknown;
  verify_status: string;
  disposition: string;
  origin_job_id: string;
  origin_canvas_id: string;
  report_version: number | null;
  markdown_uri: string | null;
  markdown_sha256: string | null;
}

export function projectProjectFindingDetail(input: {
  row: SqlFindingDetailRow;
  currentCanvasId: string;
  reportMarkdown?: string | null;
  reportFallbackReason?: "invalid_path" | "unreadable" | "sha256_mismatch" | null;
  maxChars?: number;
}): {
  item: ProjectFindingDetailItem;
  truncated: boolean;
  omitted: Record<string, number>;
} {
  const maxChars = Math.max(1, Math.trunc(input.maxChars ?? GRAPH_QUERY_LIMITS.findingDetailChars));
  const useReport = typeof input.reportMarkdown === "string";
  const rawSummary = useReport
    ? input.reportMarkdown!
    : (input.row.summary == null ? null : String(input.row.summary));
  let summary = rawSummary;
  const omitted: Record<string, number> = {};
  let truncated = false;
  if (rawSummary !== null && rawSummary.length > maxChars) {
    summary = rawSummary.slice(0, maxChars);
    omitted.summary_chars = rawSummary.length - maxChars;
    truncated = true;
  }
  if (input.reportFallbackReason) {
    omitted.report_fallback = 1;
  }
  const rawEvidenceRefs = Array.isArray(input.row.evidence_refs_json)
    ? input.row.evidence_refs_json
    : [];
  const evidenceRefs = rawEvidenceRefs
    .slice(0, 32)
    .map((entry) => stripFindingDetailSecrets(entry));
  if (rawEvidenceRefs.length > 32) {
    omitted.evidence_refs = rawEvidenceRefs.length - 32;
    truncated = true;
  }
  const tags = Array.isArray(input.row.tags_json)
    ? input.row.tags_json.map(String).slice(0, 32)
    : [];
  const originCanvasId = String(input.row.origin_canvas_id);
  const item = stripFindingDetailSecrets({
    id: String(input.row.id),
    origin_canvas_id: originCanvasId,
    origin_job_id: String(input.row.origin_job_id),
    same_canvas: originCanvasId === input.currentCanvasId,
    title: String(input.row.title),
    location: input.row.location == null ? null : String(input.row.location),
    severity: input.row.severity == null ? null : String(input.row.severity),
    profile: String(input.row.profile),
    category: input.row.category == null ? null : String(input.row.category),
    tags,
    summary,
    content_source: useReport ? "finding_report" : "finding_summary",
    report_version: useReport && input.row.report_version != null ? Number(input.row.report_version) : null,
    report_markdown_sha256: useReport && input.row.markdown_sha256 != null ? String(input.row.markdown_sha256) : null,
    evidence_refs: evidenceRefs,
    verify_status: String(input.row.verify_status ?? "pending"),
    disposition: String(input.row.disposition ?? "open"),
  }) as ProjectFindingDetailItem;
  return { item, truncated, omitted };
}

export interface ProjectFindingLookupRecord extends ResearchCandidate {
  nodeId: string | null;
  canvasId: string;
  fingerprint: string;
  verifyStatus: string;
  disposition: string;
  duplicateOf: string | null;
  dedupeClusterId: string | null;
  canonicalFindingId: string | null;
  isCanonical: boolean | null;
}

export interface ProjectFindingSummaryItem {
  finding_id: string;
  node_id?: string;
  canvas_id: string;
  same_canvas: boolean;
  title: string;
  location: string | null;
  severity: string | null;
  verify_status: string;
  disposition: string;
  duplicate_of: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean | null;
  created_at: string;
  matched_anchors?: string[];
  match_reasons?: string[];
  similarity_score?: number;
}

export interface EmitFindingDuplicateReceipt {
  finding_id?: string;
  canonical_finding_id?: string | null;
  is_canonical?: boolean | null;
  duplicate_candidates?: ProjectFindingSummaryItem[];
  duplicate_warning?: string;
}

function clipText(value: string | null | undefined, maxChars: number): string {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function tokenOverlapRatio(queryTokens: Set<string>, targetTokens: Set<string>): number {
  if (queryTokens.size === 0 || targetTokens.size === 0) return 0;
  let hit = 0;
  for (const token of queryTokens) {
    if (targetTokens.has(token)) hit += 1;
  }
  return hit / queryTokens.size;
}

function toSummaryItem(
  record: ProjectFindingLookupRecord,
  currentCanvasId: string | null,
  extras?: {
    matchedAnchors?: string[];
    matchReasons?: string[];
    similarityScore?: number;
  },
): ProjectFindingSummaryItem {
  const sameCanvas = Boolean(currentCanvasId && record.canvasId === currentCanvasId);
  return {
    finding_id: record.id,
    ...(sameCanvas && record.nodeId ? { node_id: record.nodeId } : {}),
    canvas_id: record.canvasId,
    same_canvas: sameCanvas,
    title: clipText(record.title, 120),
    location: record.location ? clipText(record.location, 140) : null,
    severity: record.severity,
    verify_status: record.verifyStatus,
    disposition: record.disposition,
    duplicate_of: record.duplicateOf,
    canonical_finding_id: record.canonicalFindingId,
    is_canonical: record.isCanonical,
    created_at: record.createdAt,
    ...(extras?.matchedAnchors && extras.matchedAnchors.length > 0 ? { matched_anchors: extras.matchedAnchors } : {}),
    ...(extras?.matchReasons && extras.matchReasons.length > 0 ? { match_reasons: extras.matchReasons } : {}),
    ...(typeof extras?.similarityScore === "number" ? { similarity_score: Number(extras.similarityScore.toFixed(3)) } : {}),
  };
}

/** 纯函数：按上游锚点、归一化 location 与关键词/语义过滤并排序项目内 Finding 摘要。 */
export function filterAndRankProjectFindings(
  records: readonly ProjectFindingLookupRecord[],
  options: {
    currentCanvasId: string | null;
    query?: string;
    location?: string;
    verifyStatus?: string;
    unconvergedOnly?: boolean;
    limit: number;
    scanTruncated?: boolean;
  },
): {
  items: ProjectFindingSummaryItem[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
} {
  const filteredByStatus = records.filter((record) => {
    if (options.verifyStatus && record.verifyStatus !== options.verifyStatus) return false;
    if (options.unconvergedOnly && !UNCONVERGED_VERIFY_STATUSES.has(record.verifyStatus)) return false;
    return true;
  });

  const query = options.query?.trim() ?? "";
  const location = options.location?.trim() ?? "";
  const cap = Math.min(Math.max(1, options.limit), GRAPH_QUERY_LIMITS.findings);

  if (!query && !location) {
    const page = filteredByStatus.slice(0, cap);
    const omittedCount = Math.max(0, filteredByStatus.length - page.length);
    const items = page.map((record) => toSummaryItem(record, options.currentCanvasId));
    const referableIds = [...new Set(
      page
        .filter((record) => options.currentCanvasId && record.canvasId === options.currentCanvasId && record.nodeId)
        .map((record) => record.nodeId!),
    )];
    return {
      items,
      truncated: omittedCount > 0 || Boolean(options.scanTruncated),
      omitted: {
        ...(omittedCount > 0 ? { findings: omittedCount } : {}),
        ...(options.scanTruncated ? { scan_window: 1 } : {}),
      },
      referable_ids: referableIds,
    };
  }

  const queryAnchors = query ? extractUpstreamAnchors(query) : [];
  const queryLower = query.toLowerCase();
  const queryTokens = query ? researchTokens(query) : new Set<string>();
  const queryLoc = location ? locationParts(location) : null;
  const syntheticQueryCandidate: ResearchCandidate = {
    id: "__query__",
    title: query,
    location: location || null,
    summary: query || null,
    category: null,
    profile: "security.vulnerability",
    severity: null,
    evidenceRefs: [],
    createdAt: "",
  };

  interface RankedMatch {
    record: ProjectFindingLookupRecord;
    tier: number;
    score: number;
    matchedAnchors: string[];
    matchReasons: string[];
  }

  const matches: RankedMatch[] = [];
  for (const record of filteredByStatus) {
    const recordAnchors = extractUpstreamAnchors(record.title, record.summary);
    const sharedAnchors = queryAnchors.length > 0 ? matchUpstreamAnchors(queryAnchors, recordAnchors) : [];
    if (queryAnchors.length > 0 && hasConflictingUpstreamAnchors(queryAnchors, recordAnchors)) {
      continue;
    }

    const matchReasons: string[] = [];
    let tier = 0;

    if (sharedAnchors.length > 0) {
      matchReasons.push("upstream_anchor");
      tier = Math.max(tier, 3);
    }

    if (queryLoc && (queryLoc.exact || queryLoc.file)) {
      const recordLoc = locationParts(record.location);
      if (queryLoc.exact && recordLoc.exact && queryLoc.exact === recordLoc.exact) {
        matchReasons.push("same_location");
        tier = Math.max(tier, 2);
      } else if (queryLoc.file && recordLoc.file && queryLoc.file === recordLoc.file) {
        matchReasons.push("same_file");
        tier = Math.max(tier, 2);
      } else if (
        queryLoc.file
        && recordLoc.file
        && Math.min(queryLoc.file.length, recordLoc.file.length) >= 4
        && (recordLoc.file.includes(queryLoc.file) || queryLoc.file.includes(recordLoc.file))
      ) {
        matchReasons.push("location_match");
        tier = Math.max(tier, 2);
      }
    }

    let textOverlap = 0;
    if (queryLower) {
      const haystack = `${record.title}\n${record.location ?? ""}\n${record.summary ?? ""}`.toLowerCase();
      if (queryLower.length >= 3 && haystack.includes(queryLower)) {
        matchReasons.push("text_substring");
        tier = Math.max(tier, 1);
      }
      const targetTokens = researchTokens(record.title, record.location, record.summary?.slice(0, 300));
      textOverlap = tokenOverlapRatio(queryTokens, targetTokens);
      if (textOverlap >= 0.25) {
        matchReasons.push("semantic_overlap");
        tier = Math.max(tier, 1);
      }
    }

    const similarity = query || location ? semanticSimilarity(syntheticQueryCandidate, record) : 0;
    if (similarity >= 0.3 && !matchReasons.includes("semantic_overlap") && matchReasons.length === 0) {
      matchReasons.push("semantic_overlap");
      tier = Math.max(tier, 1);
    }

    if (matchReasons.length === 0) continue;

    matches.push({
      record,
      tier,
      score: Math.max(similarity, textOverlap, sharedAnchors.length > 0 ? 0.95 : 0),
      matchedAnchors: sharedAnchors,
      matchReasons,
    });
  }

  matches.sort((left, right) => {
    if (right.tier !== left.tier) return right.tier - left.tier;
    if (Math.abs(right.score - left.score) > 1e-6) return right.score - left.score;
    return right.record.createdAt.localeCompare(left.record.createdAt) || left.record.id.localeCompare(right.record.id);
  });

  const page = matches.slice(0, cap);
  const omittedCount = Math.max(0, matches.length - page.length);
  const items = page.map((entry) =>
    toSummaryItem(entry.record, options.currentCanvasId, {
      matchedAnchors: entry.matchedAnchors,
      matchReasons: entry.matchReasons,
      similarityScore: entry.score,
    }),
  );
  const referableIds = [...new Set(
    page
      .filter((entry) => options.currentCanvasId && entry.record.canvasId === options.currentCanvasId && entry.record.nodeId)
      .map((entry) => entry.record.nodeId!),
  )];
  return {
    items,
    truncated: omittedCount > 0 || Boolean(options.scanTruncated),
    omitted: {
      ...(omittedCount > 0 ? { findings: omittedCount } : {}),
      ...(options.scanTruncated ? { scan_window: 1 } : {}),
    },
    referable_ids: referableIds,
  };
}

/** 纯函数：为刚提交的 Finding 挑选同项目疑似重复候选（严格排除自身与明确不同上游 Bug 的记录）。 */
export function selectDuplicateCandidatesForFinding(
  emitted: ProjectFindingLookupRecord,
  projectRecords: readonly ProjectFindingLookupRecord[],
  options: { currentCanvasId: string | null; limit?: number },
): ProjectFindingSummaryItem[] {
  const limit = Math.max(1, options.limit ?? EMIT_FINDING_DUPLICATE_CANDIDATES_LIMIT);
  const emittedAnchors = extractUpstreamAnchors(emitted.title, emitted.summary);
  const emittedLoc = locationParts(emitted.location);
  const emittedTokens = researchTokens(emitted.title, emitted.summary?.slice(0, 300));

  interface CandidateHit {
    record: ProjectFindingLookupRecord;
    rank: number;
    score: number;
    matchedAnchors: string[];
    matchReasons: string[];
  }

  const hits: CandidateHit[] = [];
  for (const peer of projectRecords) {
    if (peer.id === emitted.id) continue;
    const sameCluster = Boolean(emitted.dedupeClusterId && peer.dedupeClusterId === emitted.dedupeClusterId);
    const peerAnchors = extractUpstreamAnchors(peer.title, peer.summary);
    const sharedAnchors = matchUpstreamAnchors(emittedAnchors, peerAnchors);
    if (!sameCluster && hasConflictingUpstreamAnchors(emittedAnchors, peerAnchors)) {
      continue;
    }

    const sameFingerprint = Boolean(emitted.fingerprint && peer.fingerprint === emitted.fingerprint);
    const peerLoc = locationParts(peer.location);
    const sameExactLoc = Boolean(emittedLoc.exact && peerLoc.exact && emittedLoc.exact === peerLoc.exact);
    const sameFile = !sameExactLoc && Boolean(emittedLoc.file && peerLoc.file && emittedLoc.file === peerLoc.file);
    const score = semanticSimilarity(emitted, peer);
    const peerTokens = researchTokens(peer.title, peer.summary?.slice(0, 300));
    const hasTextOverlap = tokenOverlapRatio(emittedTokens, peerTokens) > 0;

    const reasons: string[] = [];
    let rank = 0;
    if (sameCluster) {
      reasons.push("same_research_cluster");
      rank = Math.max(rank, 4);
    }
    if (sharedAnchors.length > 0) {
      reasons.push("upstream_anchor");
      rank = Math.max(rank, 4);
    }
    if (sameFingerprint) {
      reasons.push("fingerprint_equal");
      rank = Math.max(rank, 3);
    }
    if (score >= FINDING_RESEARCH_MERGE_THRESHOLD) {
      reasons.push("semantic_similarity");
      rank = Math.max(rank, 2);
    }
    if (sameExactLoc && (hasTextOverlap || reasons.length > 0)) {
      reasons.push("same_location");
      rank = Math.max(rank, 2);
    } else if (sameFile && (score >= 0.32 || reasons.length > 0)) {
      reasons.push("same_file");
      rank = Math.max(rank, 1);
    }

    if (reasons.length === 0) continue;

    hits.push({
      record: peer,
      rank,
      score: Math.max(score, sharedAnchors.length > 0 ? 0.95 : 0),
      matchedAnchors: sharedAnchors,
      matchReasons: reasons,
    });
  }

  hits.sort((left, right) => {
    if (right.rank !== left.rank) return right.rank - left.rank;
    if (Math.abs(right.score - left.score) > 1e-6) return right.score - left.score;
    return right.record.createdAt.localeCompare(left.record.createdAt) || left.record.id.localeCompare(right.record.id);
  });

  return hits.slice(0, limit).map((hit) =>
    toSummaryItem(hit.record, options.currentCanvasId, {
      matchedAnchors: hit.matchedAnchors,
      matchReasons: hit.matchReasons,
      similarityScore: hit.score,
    }),
  );
}

interface SqlLookupRow {
  id: string;
  node_id: string | null;
  canvas_id: string;
  fingerprint: string;
  title: string;
  location: string | null;
  summary: string | null;
  category: string | null;
  profile: string;
  severity: string | null;
  verify_status: string;
  disposition: string;
  duplicate_of: string | null;
  evidence_refs_json: unknown;
  created_at: string | Date;
  dedupe_cluster_id: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean | null;
}

function mapLookupRow(row: SqlLookupRow): ProjectFindingLookupRecord {
  const refs = Array.isArray(row.evidence_refs_json)
    ? row.evidence_refs_json.map((item) => String(item))
    : [];
  return {
    id: String(row.id),
    nodeId: row.node_id == null ? null : String(row.node_id),
    canvasId: String(row.canvas_id),
    fingerprint: String(row.fingerprint),
    title: String(row.title),
    location: row.location == null ? null : String(row.location),
    summary: row.summary == null ? null : String(row.summary),
    category: row.category == null ? null : String(row.category),
    profile: String(row.profile),
    severity: row.severity == null ? null : String(row.severity),
    verifyStatus: String(row.verify_status ?? "pending"),
    disposition: String(row.disposition ?? "open"),
    duplicateOf: row.duplicate_of == null ? null : String(row.duplicate_of),
    evidenceRefs: refs,
    createdAt: new Date(row.created_at).toISOString(),
    dedupeClusterId: row.dedupe_cluster_id == null ? null : String(row.dedupe_cluster_id),
    canonicalFindingId: row.canonical_finding_id == null ? null : String(row.canonical_finding_id),
    isCanonical: row.is_canonical == null ? null : Boolean(row.is_canonical),
  };
}

async function loadBoundedProjectFindings(
  db: LookupDatabase,
  projectId: string,
): Promise<{ records: ProjectFindingLookupRecord[]; scanTruncated: boolean }> {
  const rows = await db<SqlLookupRow[]>`
    SELECT f.id, f.node_id, j.canvas_id, f.fingerprint, f.title, f.location, f.summary,
           f.category, f.profile, f.severity, f.verify_status, f.disposition, f.duplicate_of,
           f.evidence_refs_json, f.created_at,
           r.dedupe_cluster_id, r.canonical_finding_id, r.is_canonical
    FROM findings f
    JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
    LEFT JOIN finding_research r ON r.finding_id = f.id AND r.project_id = f.project_id
    WHERE f.project_id = ${projectId}
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT ${PROJECT_FINDING_LOOKUP_SCAN_LIMIT + 1}`;
  const scanTruncated = rows.length > PROJECT_FINDING_LOOKUP_SCAN_LIMIT;
  return {
    records: rows.slice(0, PROJECT_FINDING_LOOKUP_SCAN_LIMIT).map(mapLookupRow),
    scanTruncated,
  };
}

const isolationModeSchema = z.enum(sharedAssetIsolationModes);
const findingScopeSnapshot = z.object({
  name: z.string().trim().min(1),
  shared_assets_isolation_mode: isolationModeSchema.optional(),
  shared_assets_policy: z.object({ isolation_mode: isolationModeSchema }).optional(),
});

export function projectFindingScopeRejection(): PlatformRuntimeHandlerError {
  const message = '盲审限制：停止查询项目级 Finding。请仅传 kind="findings" 和 scope="canvas" 查询当前画布，或根据已授权材料继续独立复核。';
  return new PlatformRuntimeHandlerError("OPERATION_REJECTED", message, {
    statusCode: 422, errorCode: "invalid_payload", retryable: true, path: "scope", next_action: message,
  });
}

async function projectIdForFindingLookup(db: LookupDatabase, input: { jobId: string; canvasId: string }): Promise<string> {
  const [job] = await db<{ project_id: string; type: string; agent_snapshot_json: unknown }[]>`
    SELECT project_id, type, agent_snapshot_json
    FROM jobs
    WHERE id = ${input.jobId} AND canvas_id = ${input.canvasId}
    LIMIT 1`;
  if (!job) {
    throw new ControlInputError("invalid_payload", "查询项目级 Finding 要求 Job 绑定当前画布。", "canvas_id");
  }
  const snapshot = findingScopeSnapshot.safeParse(job.agent_snapshot_json);
  if (!snapshot.success) throw projectFindingScopeRejection();
  const policyMode = snapshot.data.shared_assets_policy?.isolation_mode;
  const mode = snapshot.data.shared_assets_isolation_mode ?? policyMode;
  if (!mode || (policyMode && mode !== policyMode)) throw projectFindingScopeRejection();
  if (isBlindCoverageScope({ jobType: job.type, roleName: snapshot.data.name, isolationMode: mode })) {
    throw projectFindingScopeRejection();
  }
  return job.project_id;
}

/**
 * Job-scoped 项目内 Finding 查重：严格由数据库 jobs.project_id 决定作用域，绝不越界读取其他项目。
 */
export async function queryProjectFindingsForAgent(
  db: LookupDatabase,
  input: {
    jobId: string;
    canvasId: string;
    query?: string;
    location?: string;
    verifyStatus?: string;
    unconvergedOnly?: boolean;
    limit?: number;
  },
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
}> {
  const projectId = await projectIdForFindingLookup(db, input);
  const { records, scanTruncated } = await loadBoundedProjectFindings(db, projectId);
  const result = filterAndRankProjectFindings(records, {
    currentCanvasId: input.canvasId,
    query: input.query,
    location: input.location,
    verifyStatus: input.verifyStatus,
    unconvergedOnly: input.unconvergedOnly,
    limit: input.limit ?? GRAPH_QUERY_LIMITS.findings,
    scanTruncated,
  });
  return {
    items: result.items as unknown as Record<string, unknown>[],
    truncated: result.truncated,
    omitted: result.omitted,
    referable_ids: result.referable_ids,
  };
}

/**
 * Job-scoped 单条 Finding 有界结构化详情（#2017 阶段 2）：
 * 严格绑定 jobs.project_id；对齐 task-compose 字段白名单并剔除凭据键；绝不写入 referable_ids。
 */
export async function queryProjectFindingDetailForAgent(
  db: LookupDatabase,
  input: {
    jobId: string;
    canvasId: string;
    findingId: string;
  },
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
}> {
  const projectId = await projectIdForFindingLookup(db, input);
  const [row] = await db<SqlFindingDetailRow[]>`
    SELECT f.id, f.title, f.severity, f.profile, f.category, f.tags_json,
           f.location, f.summary, f.evidence_refs_json, f.verify_status, f.disposition,
           f.job_id AS origin_job_id, origin.canvas_id AS origin_canvas_id,
           report.version AS report_version, report.markdown_uri, report.markdown_sha256
    FROM findings f
    JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
    LEFT JOIN LATERAL (
      SELECT fr.version, fr.markdown_uri, fr.markdown_sha256
      FROM finding_reports fr
      WHERE fr.finding_id = f.id AND fr.status = 'succeeded' AND fr.markdown_uri IS NOT NULL
      ORDER BY fr.version DESC
      LIMIT 1
    ) report ON true
    WHERE f.project_id = ${projectId}
      AND f.id = ${input.findingId}::uuid
    LIMIT 1`;
  if (!row) {
    throw new ControlInputError(
      "invalid_payload",
      "未在当前项目中找到目标 Finding；跨项目 Finding 不允许查询。",
      "finding_id",
    );
  }
  let reportMarkdown: string | null = null;
  let reportFallbackReason: "invalid_path" | "unreadable" | "sha256_mismatch" | null = null;
  if (row.markdown_uri != null) {
    const blobRoot = path.resolve(config.storage.blobDir);
    const reportPath = path.resolve(blobRoot, String(row.markdown_uri));
    if (reportPath !== blobRoot && !reportPath.startsWith(blobRoot + path.sep)) {
      reportFallbackReason = "invalid_path";
    } else {
      try {
        const content = await readFile(reportPath, "utf8");
        const expectedSha = row.markdown_sha256 == null ? null : String(row.markdown_sha256);
        if (expectedSha && createHash("sha256").update(content).digest("hex") !== expectedSha) {
          reportFallbackReason = "sha256_mismatch";
        } else {
          reportMarkdown = content;
        }
      } catch {
        reportFallbackReason = "unreadable";
      }
    }
  }
  const projected = projectProjectFindingDetail({
    row,
    currentCanvasId: input.canvasId,
    reportMarkdown,
    reportFallbackReason,
    maxChars: GRAPH_QUERY_LIMITS.findingDetailChars,
  });
  return {
    items: [projected.item as unknown as Record<string, unknown>],
    truncated: projected.truncated,
    omitted: projected.omitted,
    referable_ids: [],
  };
}

/**
 * emit_finding 成功后的非阻断重复候选回执。内部异常只降级为空对象，绝不阻断或回滚已接受的 Finding。
 */
export async function readEmitFindingDuplicateReceipt(
  db: LookupDatabase,
  input: {
    jobId: string;
    projectId: string;
    canvasId: string | null;
    eventId: string;
  },
): Promise<EmitFindingDuplicateReceipt> {
  try {
    const [emittedByEvent] = await db<SqlLookupRow[]>`
      SELECT f.id, f.node_id, j.canvas_id, f.fingerprint, f.title, f.location, f.summary,
             f.category, f.profile, f.severity, f.verify_status, f.disposition, f.duplicate_of,
             f.evidence_refs_json, f.created_at,
             r.dedupe_cluster_id, r.canonical_finding_id, r.is_canonical
      FROM findings f
      JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      JOIN artifacts a ON a.id = f.artifact_id
      LEFT JOIN finding_research r ON r.finding_id = f.id AND r.project_id = f.project_id
      WHERE f.job_id = ${input.jobId}
        AND f.project_id = ${input.projectId}
        AND a.source_event_id = ${input.eventId}
      LIMIT 1`;
    const emittedRow = emittedByEvent ?? (
      await db<SqlLookupRow[]>`
        SELECT f.id, f.node_id, j.canvas_id, f.fingerprint, f.title, f.location, f.summary,
               f.category, f.profile, f.severity, f.verify_status, f.disposition, f.duplicate_of,
               f.evidence_refs_json, f.created_at,
               r.dedupe_cluster_id, r.canonical_finding_id, r.is_canonical
        FROM findings f
        JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
        LEFT JOIN finding_research r ON r.finding_id = f.id AND r.project_id = f.project_id
        WHERE f.job_id = ${input.jobId} AND f.project_id = ${input.projectId}
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT 1`
    )[0];
    if (!emittedRow) return {};

    const emitted = mapLookupRow(emittedRow);
    const { records } = await loadBoundedProjectFindings(db, input.projectId);
    const candidates = selectDuplicateCandidatesForFinding(emitted, records, {
      currentCanvasId: input.canvasId,
      limit: EMIT_FINDING_DUPLICATE_CANDIDATES_LIMIT,
    });
    const crossCanvasCount = candidates.filter((item) => !item.same_canvas).length;
    return {
      finding_id: emitted.id,
      canonical_finding_id: emitted.canonicalFindingId,
      is_canonical: emitted.isCanonical,
      duplicate_candidates: candidates,
      ...(candidates.length > 0
        ? {
            duplicate_warning: `检测到 ${candidates.length} 条同项目疑似重复 Finding（其中跨画布 ${crossCanvasCount} 条）；本次提交已保留。后续提交前请先调用 graph_query({kind:"findings",scope:"project",query:"...",location:"..."}) 查重，避免重复上报已有或已排除（refuted/rejected_fp）候选。`,
          }
        : {}),
    };
  } catch {
    return {};
  }
}

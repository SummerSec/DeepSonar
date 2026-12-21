/**
 * Semantic dedupe + relative priority (#448).
 *
 * Pure scheduler policy: never reads or writes verify_status, Fact gates,
 * severity mutations, or report convergence blockers.
 */

import {
  extractUpstreamAnchors,
  hasConflictingUpstreamAnchors,
  matchUpstreamAnchors,
  stripLocationDecorations,
} from "./anchors.js";

export const FINDING_RESEARCH_PROMPT_REVISION = "finding-research-v2";
export const FINDING_RESEARCH_MODEL = "heuristic";
export const FINDING_RESEARCH_BATCH_LIMIT = 8;
export const FINDING_RESEARCH_MAX_BATCHES = 8;
export const FINDING_RESEARCH_MERGE_THRESHOLD = 0.42;
/** 仅取前段核心摘要参与文本相似度，防止千字细节/日志稀释 Jaccard（#1725）。 */
export const FINDING_RESEARCH_SUMMARY_LEAD_CHARS = 300;
export const FINDING_RESEARCH_ANCHOR_MATCH_SCORE = 0.95;

export class FindingResearchJudgeError extends Error {
  readonly code = "finding_research_failed";
  constructor(message: string) {
    super(message);
    this.name = "FindingResearchJudgeError";
  }
}

export interface ResearchCandidate {
  id: string;
  title: string;
  location: string | null;
  summary: string | null;
  category: string | null;
  profile: string;
  severity: string | null;
  evidenceRefs: readonly string[];
  createdAt: string;
}

export interface ResearchMembership {
  findingId: string;
  clusterId: string;
  canonicalFindingId: string;
  isCanonical: boolean;
  dedupeReason: string;
}

export interface PriorityAssignment {
  findingId: string;
  score: number;
  reason: string;
}

export interface SemanticJudge {
  compare(candidate: ResearchCandidate, anchors: readonly ResearchCandidate[]): {
    matchAnchorId: string | null;
    reason: string;
  };
}

export interface ClusterBatchResult {
  assignments: ResearchMembership[];
  newAnchors: ResearchCandidate[];
  processedIds: string[];
  remainingIds: string[];
}

export interface ResearchPipelineResult {
  assignments: ResearchMembership[];
  priorities: PriorityAssignment[];
  remainingIds: string[];
  model: string;
  promptRevision: string;
}

const STOPWORDS = new Set([
  "a", "an", "the", "in", "on", "at", "of", "for", "to", "and", "or", "via",
  "with", "from", "into", "by", "is", "a", "possible", "potential", "likely",
  "found", "issue", "vulnerability", "vuln", "bug",
]);

const PHRASE_ALIASES: Array<[RegExp, string]> = [
  [/sql\s*injection|sql-injection/g, "sqli"],
  [/cross[\s-]*site\s*scripting/g, "xss"],
  [/remote\s*code\s*execution/g, "rce"],
  [/server[\s-]*side\s*request\s*forgery/g, "ssrf"],
  [/(?:path|directory)\s*traversal|local\s*file\s*inclusion/g, "lfi"],
  [/xml\s*external\s*entity/g, "xxe"],
  [/insecure\s*direct\s*object/g, "idor"],
];

/** CJK 区间：中文项目里标题/摘要几乎全中文，归一化必须保留它们，否则 token 直接为空。 */
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

export function normalizeResearchText(value: string | null | undefined): string {
  let text = String(value ?? "").toLowerCase();
  for (const [pattern, alias] of PHRASE_ALIASES) text = text.replace(pattern, alias);
  return text.replace(/[^a-z0-9.\-_/\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g, " ").trim();
}

export function researchTokens(...parts: Array<string | null | undefined>): Set<string> {
  const tokens = new Set<string>();
  const add = (token: string) => {
    if (token && !STOPWORDS.has(token)) tokens.add(token);
  };
  for (const part of parts) {
    for (const piece of normalizeResearchText(part).split(/\s+/)) {
      if (!piece) continue;
      // 中文没有空格：按二元组切，单字段保留整字；其余（英文/数字/路径）按空格整体入 token。
      for (const run of piece.match(CJK_RUN) ?? []) {
        if (run.length === 1) add(run);
        else for (let index = 0; index + 1 < run.length; index += 1) add(run.slice(index, index + 2));
      }
      for (const token of piece.replace(CJK_RUN, " ").split(/\s+/)) add(token);
    }
  }
  return tokens;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 0;
  let inter = 0;
  for (const token of left) if (right.has(token)) inter += 1;
  return inter / (left.size + right.size - inter);
}

export function locationParts(location: string | null | undefined): { exact: string; file: string } {
  // 先剥离仓库@提交前缀、尾部版本括号（如 `(M159 <commit>)`）与行号，再归一化，
  // 防止两轮写法差异把同位置打成 0 分（#1725）。
  const { exactRaw, fileRaw } = stripLocationDecorations(location);
  return {
    exact: normalizeResearchText(exactRaw),
    file: normalizeResearchText(fileRaw),
  };
}

function truncateSummaryLead(summary: string | null | undefined): string {
  const raw = String(summary ?? "").trim();
  if (!raw) return "";
  return raw.length <= FINDING_RESEARCH_SUMMARY_LEAD_CHARS
    ? raw
    : raw.slice(0, FINDING_RESEARCH_SUMMARY_LEAD_CHARS);
}

function baseHeuristicSimilarity(left: ResearchCandidate, right: ResearchCandidate): number {
  const leadLeft = truncateSummaryLead(left.summary);
  const leadRight = truncateSummaryLead(right.summary);
  const combinedScore = jaccard(
    researchTokens(left.title, leadLeft),
    researchTokens(right.title, leadRight),
  );
  const titleOnlyScore = jaccard(researchTokens(left.title), researchTokens(right.title));
  const leadSummaryScore = jaccard(researchTokens(leadLeft), researchTokens(leadRight));
  // #1318：位置与分类只能加强文本证据，不能单独成立。
  // 文本零交集时直接判不相关：只填到同一文件、标题又读不出共同 token 的记录不应合并。
  if (combinedScore === 0 && titleOnlyScore === 0 && leadSummaryScore === 0) return 0;
  // 拆分标题与有界前段摘要，避免长摘要稀释标题高重合，同时防止无标题重叠时靠短句误合并（#1725）。
  const splitScore = titleOnlyScore > 0
    ? 0.75 * titleOnlyScore + 0.25 * leadSummaryScore
    : 0.6 * leadSummaryScore;
  const textScore = Math.max(combinedScore, splitScore);

  const leftLoc = locationParts(left.location);
  const rightLoc = locationParts(right.location);
  const locationScore = leftLoc.exact && leftLoc.exact === rightLoc.exact
    ? 1
    : leftLoc.file && leftLoc.file === rightLoc.file
      ? 0.5
      : 0;
  const categoryScore = left.category && right.category
    ? left.category === right.category ? 1 : 0
    : 0.5;
  return 0.55 * textScore + 0.3 * locationScore + 0.15 * categoryScore;
}

export function semanticSimilarity(left: ResearchCandidate, right: ResearchCandidate): number {
  const leftAnchors = extractUpstreamAnchors(left.title, left.summary);
  const rightAnchors = extractUpstreamAnchors(right.title, right.summary);
  const sharedAnchors = matchUpstreamAnchors(leftAnchors, rightAnchors);
  const baseScore = baseHeuristicSimilarity(left, right);
  if (sharedAnchors.length > 0) {
    return Math.max(baseScore, FINDING_RESEARCH_ANCHOR_MATCH_SCORE);
  }
  if (hasConflictingUpstreamAnchors(leftAnchors, rightAnchors)) {
    return 0;
  }
  return baseScore;
}

export function heuristicCompare(
  candidate: ResearchCandidate,
  anchors: readonly ResearchCandidate[],
): { matchAnchorId: string | null; reason: string } {
  const candidateAnchors = extractUpstreamAnchors(candidate.title, candidate.summary);
  let bestAnchorHit: { id: string; score: number; matched: string[] } | null = null;
  let bestSemantic: { id: string; score: number } | null = null;

  for (const anchor of anchors) {
    const anchorRefs = extractUpstreamAnchors(anchor.title, anchor.summary);
    const shared = matchUpstreamAnchors(candidateAnchors, anchorRefs);
    if (shared.length > 0) {
      const score = Math.max(baseHeuristicSimilarity(candidate, anchor), FINDING_RESEARCH_ANCHOR_MATCH_SCORE);
      if (!bestAnchorHit || shared.length > bestAnchorHit.matched.length || (shared.length === bestAnchorHit.matched.length && score > bestAnchorHit.score)) {
        bestAnchorHit = { id: anchor.id, score, matched: shared };
      }
      continue;
    }
    if (hasConflictingUpstreamAnchors(candidateAnchors, anchorRefs)) {
      continue;
    }
    const score = baseHeuristicSimilarity(candidate, anchor);
    if (!bestSemantic || score > bestSemantic.score) {
      bestSemantic = { id: anchor.id, score };
    }
  }

  if (bestAnchorHit) {
    return {
      matchAnchorId: bestAnchorHit.id,
      reason: `shared upstream anchor ${bestAnchorHit.matched.join(", ")} with ${bestAnchorHit.id} (score ${bestAnchorHit.score.toFixed(2)}); keep source finding`,
    };
  }
  if (!bestSemantic || bestSemantic.score < FINDING_RESEARCH_MERGE_THRESHOLD) {
    return {
      matchAnchorId: null,
      reason: `no semantic anchor above ${FINDING_RESEARCH_MERGE_THRESHOLD}; grow canonical set`,
    };
  }
  return {
    matchAnchorId: bestSemantic.id,
    reason: `same root cause as ${bestSemantic.id} (score ${bestSemantic.score.toFixed(2)}); keep source finding`,
  };
}

export function clusterCandidates(
  candidates: readonly ResearchCandidate[],
  anchors: readonly ResearchCandidate[],
  options?: { batchLimit?: number; judge?: SemanticJudge },
): ClusterBatchResult {
  const batchLimit = options?.batchLimit ?? FINDING_RESEARCH_BATCH_LIMIT;
  const judge = options?.judge ?? { compare: heuristicCompare };
  const queued = candidates.slice();
  const processed = queued.slice(0, batchLimit);
  const remainingIds = queued.slice(batchLimit).map((item) => item.id);
  const liveAnchors = [...anchors];
  const assignments: ResearchMembership[] = [];
  const newAnchors: ResearchCandidate[] = [];

  for (const candidate of processed) {
    const decision = judge.compare(candidate, liveAnchors);
    if (decision.matchAnchorId) {
      const anchor = liveAnchors.find((item) => item.id === decision.matchAnchorId);
      if (!anchor) {
        throw new FindingResearchJudgeError(`judge matched unknown anchor ${decision.matchAnchorId}`);
      }
      assignments.push({
        findingId: candidate.id,
        clusterId: `cluster:${anchor.id}`,
        canonicalFindingId: anchor.id,
        isCanonical: false,
        dedupeReason: decision.reason,
      });
      continue;
    }
    liveAnchors.push(candidate);
    newAnchors.push(candidate);
    assignments.push({
      findingId: candidate.id,
      clusterId: `cluster:${candidate.id}`,
      canonicalFindingId: candidate.id,
      isCanonical: true,
      dedupeReason: decision.reason,
    });
  }

  return { assignments, newAnchors, processedIds: processed.map((item) => item.id), remainingIds };
}

const SEVERITY_HINT: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function attentionRaw(finding: ResearchCandidate): number {
  const severityHint = SEVERITY_HINT[String(finding.severity ?? "")] ?? 2.5;
  return severityHint * 10 + Math.min(finding.evidenceRefs.length, 5) * 2;
}

export function rankCanonicalSet(canonicals: readonly ResearchCandidate[]): PriorityAssignment[] {
  if (canonicals.length === 0) return [];
  const ranked = [...canonicals].sort((left, right) => {
    const delta = attentionRaw(right) - attentionRaw(left);
    if (delta !== 0) return delta;
    return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
  });
  const maxRaw = Math.max(...ranked.map(attentionRaw));
  return ranked.map((finding, index) => {
    const raw = attentionRaw(finding);
    const score = maxRaw === 0 ? 50 : Math.round((100 * raw) / maxRaw);
    return {
      findingId: finding.id,
      score,
      reason: `相对注意力 ${index + 1}/${ranked.length}；severity 仅作 hint=${finding.severity ?? "unset"}，证据 ${finding.evidenceRefs.length} 条。不改 verify_status/severity/报告门禁。`,
    };
  });
}

export function runResearchPipeline(
  unclustered: readonly ResearchCandidate[],
  currentAnchors: readonly ResearchCandidate[],
  options?: { batchLimit?: number; judge?: SemanticJudge; model?: string; promptRevision?: string },
): ResearchPipelineResult {
  const clustered = clusterCandidates(unclustered, currentAnchors, options);
  const nextAnchors = [...currentAnchors, ...clustered.newAnchors];
  return {
    assignments: clustered.assignments,
    priorities: rankCanonicalSet(nextAnchors),
    remainingIds: clustered.remainingIds,
    model: options?.model ?? FINDING_RESEARCH_MODEL,
    promptRevision: options?.promptRevision ?? FINDING_RESEARCH_PROMPT_REVISION,
  };
}

export interface ReclusterAllResult {
  assignments: ResearchMembership[];
  anchors: ResearchCandidate[];
  priorities: PriorityAssignment[];
  model: string;
  promptRevision: string;
}

/**
 * 显式全项目重聚类纯函数（#1725）：按 createdAt ASC, id ASC 确定性从空 anchor 集合重新聚类全部记录，
 * 天然幂等；只产出研究归组与相对优先级，绝不修改原始 Finding。
 */
export function reclusterAllCandidates(
  allCandidates: readonly ResearchCandidate[],
  options?: { judge?: SemanticJudge; model?: string; promptRevision?: string },
): ReclusterAllResult {
  const sorted = [...allCandidates].sort(
    (left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );
  if (sorted.length === 0) {
    return {
      assignments: [],
      anchors: [],
      priorities: [],
      model: options?.model ?? FINDING_RESEARCH_MODEL,
      promptRevision: options?.promptRevision ?? FINDING_RESEARCH_PROMPT_REVISION,
    };
  }
  const clustered = clusterCandidates(sorted, [], {
    batchLimit: sorted.length,
    judge: options?.judge,
  });
  return {
    assignments: clustered.assignments,
    anchors: clustered.newAnchors,
    priorities: rankCanonicalSet(clustered.newAnchors),
    model: options?.model ?? FINDING_RESEARCH_MODEL,
    promptRevision: options?.promptRevision ?? FINDING_RESEARCH_PROMPT_REVISION,
  };
}

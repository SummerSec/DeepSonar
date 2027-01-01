/**
 * Semantic dedupe + relative priority (#448).
 *
 * Pure scheduler policy: never reads or writes verify_status, Fact gates,
 * severity mutations, or report convergence blockers.
 */

import {
  extractUpstreamAnchors,
  matchUpstreamAnchors,
  stripLocationDecorations,
  type UpstreamAnchor,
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
  knownIssue?: boolean;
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

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  let inter = 0;
  for (const token of smaller) if (larger.has(token)) inter += 1;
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

const PRECOMPUTED_FEATURES_TAG = Symbol("PrecomputedResearchFeatures");

const CONFLICT_KIND_BIT: Readonly<Record<string, number>> = {
  bug: 1,
  cve: 2,
  ghsa: 4,
  ossfuzz: 8,
};

/** 每条 Finding 仅计算一次的不可变特征快照，供倒排索引与增量比对复用。 */
export interface PrecomputedResearchFeatures {
  readonly [PRECOMPUTED_FEATURES_TAG]: true;
  readonly candidate: ResearchCandidate;
  readonly leadSummary: string;
  readonly titleTokens: ReadonlySet<string>;
  readonly leadSummaryTokens: ReadonlySet<string>;
  readonly combinedTokens: ReadonlySet<string>;
  readonly location: { readonly exact: string; readonly file: string };
  readonly anchors: readonly UpstreamAnchor[];
  readonly anchorIndexKeys: readonly string[];
  readonly conflictKindMask: number;
}

function isPrecomputedFeatures(
  value: ResearchCandidate | PrecomputedResearchFeatures,
): value is PrecomputedResearchFeatures {
  return PRECOMPUTED_FEATURES_TAG in value;
}

function upstreamAnchorIndexKey(anchor: UpstreamAnchor): string {
  // fix_commit 支持 >= 7 位短/长 SHA 前缀匹配，统一按 7 位前缀入倒排桶确保零漏召回。
  return anchor.kind === "fix_commit"
    ? `fix_commit_prefix7:${anchor.value.slice(0, 7)}`
    : anchor.key;
}

export function precomputeResearchFeatures(candidate: ResearchCandidate): PrecomputedResearchFeatures {
  const leadSummary = truncateSummaryLead(candidate.summary);
  const titleTokens = researchTokens(candidate.title);
  const leadSummaryTokens = researchTokens(leadSummary);
  const combinedTokens = new Set<string>(titleTokens);
  for (const token of leadSummaryTokens) combinedTokens.add(token);
  const location = locationParts(candidate.location);
  const anchors = extractUpstreamAnchors(candidate.title, candidate.summary);
  const indexKeySet = new Set<string>();
  let conflictKindMask = 0;
  for (const anchor of anchors) {
    indexKeySet.add(upstreamAnchorIndexKey(anchor));
    conflictKindMask |= CONFLICT_KIND_BIT[anchor.kind] ?? 0;
  }
  return {
    [PRECOMPUTED_FEATURES_TAG]: true,
    candidate,
    leadSummary,
    titleTokens,
    leadSummaryTokens,
    combinedTokens,
    location,
    anchors,
    anchorIndexKeys: [...indexKeySet],
    conflictKindMask,
  };
}

function baseHeuristicSimilarityFromFeatures(
  left: PrecomputedResearchFeatures,
  right: PrecomputedResearchFeatures,
  precomputedCombinedInter?: number,
): number {
  let combinedScore: number;
  if (precomputedCombinedInter !== undefined) {
    const union = left.combinedTokens.size + right.combinedTokens.size - precomputedCombinedInter;
    combinedScore = union === 0 ? 0 : precomputedCombinedInter / union;
  } else {
    combinedScore = jaccard(left.combinedTokens, right.combinedTokens);
  }
  const titleOnlyScore = jaccard(left.titleTokens, right.titleTokens);
  const leadSummaryScore = jaccard(left.leadSummaryTokens, right.leadSummaryTokens);
  // #1318：位置与分类只能加强文本证据，不能单独成立。
  // 文本零交集时直接判不相关：只填到同一文件、标题又读不出共同 token 的记录不应合并。
  if (combinedScore === 0 && titleOnlyScore === 0 && leadSummaryScore === 0) return 0;
  // 拆分标题与有界前段摘要，避免长摘要稀释标题高重合，同时防止无标题重叠时靠短句误合并（#1725）。
  const splitScore = titleOnlyScore > 0
    ? 0.75 * titleOnlyScore + 0.25 * leadSummaryScore
    : 0.6 * leadSummaryScore;
  const textScore = Math.max(combinedScore, splitScore);

  const locationScore = left.location.exact && left.location.exact === right.location.exact
    ? 1
    : left.location.file && left.location.file === right.location.file
      ? 0.5
      : 0;
  const categoryScore = left.candidate.category && right.candidate.category
    ? left.candidate.category === right.candidate.category ? 1 : 0
    : 0.5;
  return 0.55 * textScore + 0.3 * locationScore + 0.15 * categoryScore;
}

export function semanticSimilarity(left: ResearchCandidate, right: ResearchCandidate): number {
  const leftFeatures = precomputeResearchFeatures(left);
  const rightFeatures = precomputeResearchFeatures(right);
  const sharedAnchors = matchUpstreamAnchors(leftFeatures.anchors, rightFeatures.anchors);
  const baseScore = baseHeuristicSimilarityFromFeatures(leftFeatures, rightFeatures);
  if (sharedAnchors.length > 0) {
    return Math.max(baseScore, FINDING_RESEARCH_ANCHOR_MATCH_SCORE);
  }
  if ((leftFeatures.conflictKindMask & rightFeatures.conflictKindMask) !== 0) {
    return 0;
  }
  return baseScore;
}

/**
 * 双倒排索引（token 倒排 + upstream anchor 倒排）：
 * 仅对共享上游锚点或共享至少 1 个词元的 canonical 集合打分，
 * 并在平分时严格按 anchor 插入顺序（最小索引）裁决，与全量扫描逐位等价。
 */
export class ResearchAnchorIndex {
  private readonly anchors: PrecomputedResearchFeatures[] = [];
  private readonly byId = new Map<string, ResearchCandidate>();
  private readonly tokenPostings = new Map<string, number[]>();
  private readonly anchorPostings = new Map<string, number[]>();
  private stamp = 0;
  private seenStamp = new Uint32Array(64);
  private tokenInterCount = new Uint32Array(64);

  constructor(initialAnchors: readonly ResearchCandidate[] = []) {
    for (const anchor of initialAnchors) {
      this.add(anchor);
    }
  }

  get size(): number {
    return this.anchors.length;
  }

  get(id: string): ResearchCandidate | undefined {
    return this.byId.get(id);
  }

  add(item: ResearchCandidate | PrecomputedResearchFeatures): PrecomputedResearchFeatures {
    const features = isPrecomputedFeatures(item) ? item : precomputeResearchFeatures(item);
    const index = this.anchors.length;
    this.anchors.push(features);
    this.byId.set(features.candidate.id, features.candidate);
    if (index >= this.seenStamp.length) {
      const nextCap = Math.max(this.seenStamp.length * 2, index + 1);
      const nextSeen = new Uint32Array(nextCap);
      nextSeen.set(this.seenStamp);
      this.seenStamp = nextSeen;
      this.tokenInterCount = new Uint32Array(nextCap);
    }
    for (const token of features.combinedTokens) {
      let postings = this.tokenPostings.get(token);
      if (!postings) {
        postings = [];
        this.tokenPostings.set(token, postings);
      }
      postings.push(index);
    }
    for (const key of features.anchorIndexKeys) {
      let postings = this.anchorPostings.get(key);
      if (!postings) {
        postings = [];
        this.anchorPostings.set(key, postings);
      }
      postings.push(index);
    }
    return features;
  }

  private nextStamp(): number {
    this.stamp = (this.stamp + 1) >>> 0;
    if (this.stamp === 0) {
      this.seenStamp.fill(0);
      this.stamp = 1;
    }
    return this.stamp;
  }

  compare(
    item: ResearchCandidate | PrecomputedResearchFeatures,
  ): { matchAnchorId: string | null; reason: string } {
    if (this.anchors.length === 0) {
      return {
        matchAnchorId: null,
        reason: `no semantic anchor above ${FINDING_RESEARCH_MERGE_THRESHOLD}; grow canonical set`,
      };
    }
    const candidate = isPrecomputedFeatures(item) ? item : precomputeResearchFeatures(item);

    // 1. 优先查上游锚点倒排：命中任意共享锚点即必然压倒纯文本语义分支。
    if (candidate.anchorIndexKeys.length > 0) {
      const stamp = this.nextStamp();
      let bestAnchorHit: { index: number; id: string; score: number; matched: string[] } | null = null;
      for (const key of candidate.anchorIndexKeys) {
        const postings = this.anchorPostings.get(key);
        if (!postings) continue;
        for (let i = 0; i < postings.length; i += 1) {
          const anchorIndex = postings[i]!;
          if (this.seenStamp[anchorIndex] === stamp) continue;
          this.seenStamp[anchorIndex] = stamp;
          const anchor = this.anchors[anchorIndex]!;
          const shared = matchUpstreamAnchors(candidate.anchors, anchor.anchors);
          if (shared.length === 0) continue;
          const score = Math.max(
            baseHeuristicSimilarityFromFeatures(candidate, anchor),
            FINDING_RESEARCH_ANCHOR_MATCH_SCORE,
          );
          if (
            !bestAnchorHit
            || shared.length > bestAnchorHit.matched.length
            || (
              shared.length === bestAnchorHit.matched.length
              && (score > bestAnchorHit.score || (score === bestAnchorHit.score && anchorIndex < bestAnchorHit.index))
            )
          ) {
            bestAnchorHit = { index: anchorIndex, id: anchor.candidate.id, score, matched: shared };
          }
        }
      }
      if (bestAnchorHit) {
        return {
          matchAnchorId: bestAnchorHit.id,
          reason: `shared upstream anchor ${bestAnchorHit.matched.join(", ")} with ${bestAnchorHit.id} (score ${bestAnchorHit.score.toFixed(2)}); keep source finding`,
        };
      }
    }

    // 2. 查词元倒排：文本零交集时 baseHeuristicSimilarity 必为 0，直接剪枝。
    if (candidate.combinedTokens.size === 0) {
      return {
        matchAnchorId: null,
        reason: `no semantic anchor above ${FINDING_RESEARCH_MERGE_THRESHOLD}; grow canonical set`,
      };
    }
    const stamp = this.nextStamp();
    const touched: number[] = [];
    for (const token of candidate.combinedTokens) {
      const postings = this.tokenPostings.get(token);
      if (!postings) continue;
      for (let i = 0; i < postings.length; i += 1) {
        const anchorIndex = postings[i]!;
        if (this.seenStamp[anchorIndex] !== stamp) {
          this.seenStamp[anchorIndex] = stamp;
          this.tokenInterCount[anchorIndex] = 1;
          touched.push(anchorIndex);
        } else {
          this.tokenInterCount[anchorIndex] = this.tokenInterCount[anchorIndex]! + 1;
        }
      }
    }

    let bestSemantic: { index: number; id: string; score: number } | null = null;
    for (let i = 0; i < touched.length; i += 1) {
      const anchorIndex = touched[i]!;
      const anchor = this.anchors[anchorIndex]!;
      // 阶段 1 已确认双方无共享上游锚点，若同类别主锚点位掩码相交则直接判定冲突。
      if ((candidate.conflictKindMask & anchor.conflictKindMask) !== 0) {
        continue;
      }
      const score = baseHeuristicSimilarityFromFeatures(
        candidate,
        anchor,
        this.tokenInterCount[anchorIndex]!,
      );
      if (
        !bestSemantic
        || score > bestSemantic.score
        || (score === bestSemantic.score && anchorIndex < bestSemantic.index)
      ) {
        bestSemantic = { index: anchorIndex, id: anchor.candidate.id, score };
      }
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
}

export function heuristicCompare(
  candidate: ResearchCandidate,
  anchors: readonly ResearchCandidate[],
): { matchAnchorId: string | null; reason: string } {
  if (anchors.length === 0) {
    return {
      matchAnchorId: null,
      reason: `no semantic anchor above ${FINDING_RESEARCH_MERGE_THRESHOLD}; grow canonical set`,
    };
  }
  const candidateFeatures = precomputeResearchFeatures(candidate);
  let bestAnchorHit: { id: string; score: number; matched: string[] } | null = null;
  let bestSemantic: { id: string; score: number } | null = null;

  for (const anchor of anchors) {
    const anchorFeatures = precomputeResearchFeatures(anchor);
    const shared = matchUpstreamAnchors(candidateFeatures.anchors, anchorFeatures.anchors);
    if (shared.length > 0) {
      const score = Math.max(
        baseHeuristicSimilarityFromFeatures(candidateFeatures, anchorFeatures),
        FINDING_RESEARCH_ANCHOR_MATCH_SCORE,
      );
      if (
        !bestAnchorHit
        || shared.length > bestAnchorHit.matched.length
        || (shared.length === bestAnchorHit.matched.length && score > bestAnchorHit.score)
      ) {
        bestAnchorHit = { id: anchor.id, score, matched: shared };
      }
      continue;
    }
    if ((candidateFeatures.conflictKindMask & anchorFeatures.conflictKindMask) !== 0) {
      continue;
    }
    const score = baseHeuristicSimilarityFromFeatures(candidateFeatures, anchorFeatures);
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

/** 单条 Finding 针对项目既有 canonical 集合的增量倒排查重，不触发全量重聚类。 */
export function matchFindingAgainstCanonicals(
  candidate: ResearchCandidate,
  canonicals: readonly ResearchCandidate[],
  options?: { judge?: SemanticJudge; index?: ResearchAnchorIndex },
): ResearchMembership {
  const customJudge = options?.judge;
  if (customJudge) {
    const decision = customJudge.compare(candidate, canonicals);
    if (decision.matchAnchorId) {
      const anchor = canonicals.find((item) => item.id === decision.matchAnchorId);
      if (!anchor) {
        throw new FindingResearchJudgeError(`judge matched unknown anchor ${decision.matchAnchorId}`);
      }
      return {
        findingId: candidate.id,
        clusterId: `cluster:${anchor.id}`,
        canonicalFindingId: anchor.id,
        isCanonical: false,
        dedupeReason: decision.reason,
      };
    }
    return {
      findingId: candidate.id,
      clusterId: `cluster:${candidate.id}`,
      canonicalFindingId: candidate.id,
      isCanonical: true,
      dedupeReason: decision.reason,
    };
  }

  const index = options?.index ?? new ResearchAnchorIndex(canonicals);
  const decision = index.compare(candidate);
  if (decision.matchAnchorId) {
    const anchor = index.get(decision.matchAnchorId);
    if (!anchor) {
      throw new FindingResearchJudgeError(`judge matched unknown anchor ${decision.matchAnchorId}`);
    }
    return {
      findingId: candidate.id,
      clusterId: `cluster:${anchor.id}`,
      canonicalFindingId: anchor.id,
      isCanonical: false,
      dedupeReason: decision.reason,
    };
  }
  return {
    findingId: candidate.id,
    clusterId: `cluster:${candidate.id}`,
    canonicalFindingId: candidate.id,
    isCanonical: true,
    dedupeReason: decision.reason,
  };
}

export function clusterCandidates(
  candidates: readonly ResearchCandidate[],
  anchors: readonly ResearchCandidate[],
  options?: { batchLimit?: number; judge?: SemanticJudge; index?: ResearchAnchorIndex },
): ClusterBatchResult {
  const batchLimit = options?.batchLimit ?? FINDING_RESEARCH_BATCH_LIMIT;
  const customJudge = options?.judge;
  const queued = candidates.slice();
  const processed = queued.slice(0, batchLimit);
  const remainingIds = queued.slice(batchLimit).map((item) => item.id);
  const assignments: ResearchMembership[] = [];
  const newAnchors: ResearchCandidate[] = [];

  if (customJudge) {
    const liveAnchors = [...anchors];
    const liveAnchorById = new Map(liveAnchors.map((item) => [item.id, item]));
    for (const candidate of processed) {
      const decision = customJudge.compare(candidate, liveAnchors);
      if (decision.matchAnchorId) {
        const anchor = liveAnchorById.get(decision.matchAnchorId);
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
      liveAnchorById.set(candidate.id, candidate);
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

  // 默认启发式路径：全批复用双倒排索引，每条记录仅预计算一次特征。
  const index = options?.index ?? new ResearchAnchorIndex(anchors);
  for (const candidate of processed) {
    const features = precomputeResearchFeatures(candidate);
    const decision = index.compare(features);
    if (decision.matchAnchorId) {
      const anchor = index.get(decision.matchAnchorId);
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
    index.add(features);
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
  // 同等级内，用相邻的两个区间分开已知问题和其他记录，证据数量只在区间内加分。
  const evidence = Math.min(finding.evidenceRefs.length, 5);
  return severityHint * 10 + (finding.knownIssue ? evidence - 6 : evidence * 2);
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
      reason: `相对注意力 ${index + 1}/${ranked.length}；${finding.knownIssue ? "已知问题，同等级内降低优先级；" : ""}severity 仅作 hint=${finding.severity ?? "unset"}，证据 ${finding.evidenceRefs.length} 条。不改 verify_status/severity/报告门禁。`,
    };
  });
}

export function runResearchPipeline(
  unclustered: readonly ResearchCandidate[],
  currentAnchors: readonly ResearchCandidate[],
  options?: {
    batchLimit?: number;
    judge?: SemanticJudge;
    index?: ResearchAnchorIndex;
    model?: string;
    promptRevision?: string;
  },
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

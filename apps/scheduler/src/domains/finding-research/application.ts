/**
 * Persist semantic research ranking (#448).
 *
 * Owns finding_research* tables only. Never UPDATE findings
 * (verify_status / severity / disposition stay untouched).
 */
import { randomUUID } from "node:crypto";
import type { sql } from "../../db.js";
import {
  FINDING_RESEARCH_BATCH_LIMIT,
  FINDING_RESEARCH_MAX_BATCHES,
  FINDING_RESEARCH_MODEL,
  FINDING_RESEARCH_PROMPT_REVISION,
  FindingResearchJudgeError,
  ResearchAnchorIndex,
  matchFindingAgainstCanonicals,
  rankCanonicalSet,
  runResearchPipeline,
  type ResearchCandidate,
  type ResearchMembership,
  type SemanticJudge,
} from "./policy.js";

export type FindingResearchDatabase = typeof sql;
export type FindingResearchTransaction = FindingResearchDatabase;

type SavepointTx = FindingResearchTransaction & {
  savepoint<T>(callback: (tx: FindingResearchTransaction) => T | Promise<T>): Promise<T>;
};

function withResearchSavepoint<T>(
  tx: FindingResearchTransaction,
  fn: (inner: FindingResearchTransaction) => Promise<T>,
): Promise<T> {
  const nested = tx as SavepointTx;
  if (typeof nested.savepoint === "function") {
    return nested.savepoint(fn);
  }
  return fn(tx);
}

export interface FindingResearchRunInput {
  canvasId: string;
  projectId: string;
  kind?: "dedupe" | "priority" | "pipeline";
  batchLimit?: number;
  maxBatches?: number;
  judge?: SemanticJudge;
  model?: string;
  promptRevision?: string;
}

export interface FindingResearchRunResult {
  status: "succeeded" | "failed" | "noop";
  runIds: string[];
  processed: number;
  remaining: number;
  error?: string;
}

interface FindingRow {
  id: string;
  finding_canvas_id: string | null;
  title: string;
  location: string | null;
  summary: string | null;
  category: string | null;
  profile: string;
  severity: string | null;
  tags_json: unknown;
  evidence_refs_json: unknown;
  created_at: string | Date;
}

interface ResearchRow {
  finding_id: string;
  dedupe_cluster_id: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean;
  priority_score: string | number | null;
}

function asCandidate(row: FindingRow): ResearchCandidate {
  const refs = Array.isArray(row.evidence_refs_json)
    ? row.evidence_refs_json.map((item) => String(item))
    : [];
  return {
    id: String(row.id),
    title: String(row.title),
    location: row.location == null ? null : String(row.location),
    summary: row.summary == null ? null : String(row.summary),
    category: row.category == null ? null : String(row.category),
    profile: String(row.profile),
    severity: row.severity == null ? null : String(row.severity),
    knownIssue: Array.isArray(row.tags_json) && row.tags_json.includes("known_issue"),
    evidenceRefs: refs,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

// 去重按项目作用域：同一漏洞在不同 canvas / 不同 Job 被重复上报时必须能合并，
// 只在单画布内比较会让每份记录都成为独立 canonical（#1294）。
// 仅加载未聚类候选与既有 canonical 行，跳过已归并的非 canonical 重复记录。
async function loadUnclusteredProjectFindings(
  tx: FindingResearchTransaction,
  projectId: string,
): Promise<FindingRow[]> {
  return tx`
    SELECT f.id, j.canvas_id AS finding_canvas_id, f.title, f.location, f.summary, f.category, f.profile, f.severity,
           f.tags_json, f.evidence_refs_json, f.created_at
    FROM findings f
    LEFT JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
    WHERE f.project_id = ${projectId}
      AND NOT EXISTS (
        SELECT 1 FROM finding_research r
        WHERE r.finding_id = f.id
      )
    ORDER BY f.created_at ASC, f.id ASC`;
}

async function loadCanonicalProjectFindings(
  tx: FindingResearchTransaction,
  projectId: string,
  canonicalIds: readonly string[],
): Promise<FindingRow[]> {
  if (canonicalIds.length === 0) return [];
  return tx`
    SELECT f.id, j.canvas_id AS finding_canvas_id, f.title, f.location, f.summary, f.category, f.profile, f.severity,
           f.tags_json, f.evidence_refs_json, f.created_at
    FROM findings f
    LEFT JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
    WHERE f.project_id = ${projectId}
      AND f.id = ANY(${[...canonicalIds]}::uuid[])
    ORDER BY f.created_at ASC, f.id ASC`;
}

async function recordFailedRun(
  tx: FindingResearchTransaction,
  input: FindingResearchRunInput,
  error: string,
  extras?: { candidateIds?: string[]; anchorIds?: string[] },
): Promise<string> {
  const runId = randomUUID();
  await tx`
    INSERT INTO finding_research_runs ${tx({
      id: runId,
      canvas_id: input.canvasId,
      project_id: input.projectId,
      kind: input.kind ?? "pipeline",
      status: "failed",
      batch_limit: input.batchLimit ?? FINDING_RESEARCH_BATCH_LIMIT,
      model: input.model ?? FINDING_RESEARCH_MODEL,
      prompt_revision: input.promptRevision ?? FINDING_RESEARCH_PROMPT_REVISION,
      input_json: {
        candidate_ids: extras?.candidateIds ?? [],
        anchor_ids: extras?.anchorIds ?? [],
      } as never,
      result_json: {} as never,
      error,
      finished_at: new Date(),
    })}`;
  return runId;
}

async function persistAssignments(
  tx: FindingResearchTransaction,
  input: FindingResearchRunInput,
  runId: string,
  assignments: readonly ResearchMembership[],
  clusterIds: Map<string, string>,
  canvasByFindingId: ReadonlyMap<string, string>,
): Promise<void> {
  if (assignments.length === 0) return;
  const findingIds: string[] = [];
  const canvasIds: string[] = [];
  const dedupeClusterIds: string[] = [];
  const canonicalFindingIds: string[] = [];
  const isCanonicals: string[] = [];
  const dedupeReasons: string[] = [];

  for (const assignment of assignments) {
    let clusterId = clusterIds.get(assignment.canonicalFindingId);
    if (!clusterId) {
      const [existing] = await tx<{ id: string }[]>`
        SELECT id FROM finding_dedupe_clusters
        WHERE project_id = ${input.projectId} AND canonical_finding_id = ${assignment.canonicalFindingId}
        ORDER BY created_at ASC, id ASC
        LIMIT 1`;
      clusterId = existing?.id ?? randomUUID();
      if (!existing) {
        const canonicalCanvasId = canvasByFindingId.get(assignment.canonicalFindingId) ?? input.canvasId;
        await tx`
          INSERT INTO finding_dedupe_clusters ${tx({
            id: clusterId,
            canvas_id: canonicalCanvasId,
            project_id: input.projectId,
            canonical_finding_id: assignment.canonicalFindingId,
          })}`;
      }
      clusterIds.set(assignment.canonicalFindingId, clusterId);
    }
    const memberCanvasId = canvasByFindingId.get(assignment.findingId) ?? input.canvasId;
    findingIds.push(assignment.findingId);
    canvasIds.push(memberCanvasId);
    dedupeClusterIds.push(clusterId);
    canonicalFindingIds.push(assignment.canonicalFindingId);
    isCanonicals.push(assignment.isCanonical ? "true" : "false");
    dedupeReasons.push(assignment.dedupeReason);
  }

  // postgres.js 对裸 boolean[] 会把 OID 推断成标量 bool(16) 导致 PG 拒绝 cast 为 boolean[]；
  // 改以 text[] 传入并在 SQL 端转为 boolean，兼容真实 PG16 与 savepoint。
  await tx`
    INSERT INTO finding_research (
      finding_id, project_id, canvas_id, dedupe_cluster_id,
      canonical_finding_id, is_canonical, dedupe_reason, last_run_id
    )
    SELECT
      v.finding_id,
      ${input.projectId}::uuid,
      v.canvas_id,
      v.dedupe_cluster_id,
      v.canonical_finding_id,
      v.is_canonical::boolean,
      v.dedupe_reason,
      ${runId}::uuid
    FROM unnest(
      ${findingIds}::uuid[],
      ${canvasIds}::text[],
      ${dedupeClusterIds}::uuid[],
      ${canonicalFindingIds}::uuid[],
      ${isCanonicals}::text[],
      ${dedupeReasons}::text[]
    ) AS v(finding_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason)
    ON CONFLICT (finding_id) DO UPDATE SET
      canvas_id = EXCLUDED.canvas_id,
      dedupe_cluster_id = EXCLUDED.dedupe_cluster_id,
      canonical_finding_id = EXCLUDED.canonical_finding_id,
      is_canonical = EXCLUDED.is_canonical,
      dedupe_reason = EXCLUDED.dedupe_reason,
      last_run_id = EXCLUDED.last_run_id,
      updated_at = now()`;
}

async function persistPriorities(
  tx: FindingResearchTransaction,
  runId: string,
  model: string,
  promptRevision: string,
  priorities: ReturnType<typeof runResearchPipeline>["priorities"],
): Promise<void> {
  if (priorities.length === 0) return;
  const findingIds = priorities.map((item) => item.findingId);
  const scores = priorities.map((item) => item.score);
  const reasons = priorities.map((item) => item.reason);
  await tx`
    UPDATE finding_research AS fr SET
      priority_score = v.score,
      priority_reason = v.reason,
      priority_model = ${model},
      priority_prompt_revision = ${promptRevision},
      last_run_id = ${runId}::uuid,
      updated_at = now()
    FROM unnest(
      ${findingIds}::uuid[],
      ${scores}::numeric[],
      ${reasons}::text[]
    ) AS v(finding_id, score, reason)
    WHERE fr.finding_id = v.finding_id
      AND fr.is_canonical = true`;
}

export async function runFindingResearch(
  tx: FindingResearchTransaction,
  input: FindingResearchRunInput,
): Promise<FindingResearchRunResult> {
  const batchLimit = input.batchLimit ?? FINDING_RESEARCH_BATCH_LIMIT;
  const maxBatches = input.maxBatches ?? (input.kind === "dedupe" ? 1 : FINDING_RESEARCH_MAX_BATCHES);
  const model = input.model ?? FINDING_RESEARCH_MODEL;
  const promptRevision = input.promptRevision ?? FINDING_RESEARCH_PROMPT_REVISION;

  const unclusteredRows = await loadUnclusteredProjectFindings(tx, input.projectId);
  if (unclusteredRows.length === 0 && input.kind === "dedupe") {
    return { status: "noop", runIds: [], processed: 0, remaining: 0 };
  }

  const canonicalMembership = await tx<ResearchRow[]>`
    SELECT finding_id, dedupe_cluster_id, canonical_finding_id, is_canonical, priority_score
    FROM finding_research
    WHERE project_id = ${input.projectId} AND is_canonical = true`;

  if (unclusteredRows.length === 0 && canonicalMembership.length === 0) {
    const [anyFinding] = await tx<{ present: number }[]>`
      SELECT 1 AS present FROM findings WHERE project_id = ${input.projectId} LIMIT 1`;
    if (!anyFinding) return { status: "noop", runIds: [], processed: 0, remaining: 0 };
  }

  const canonicalIds = canonicalMembership.map((row) => String(row.finding_id));
  const canonicalRows = await loadCanonicalProjectFindings(tx, input.projectId, canonicalIds);

  const canvasByFindingId = new Map<string, string>();
  for (const row of canonicalRows) {
    if (row.finding_canvas_id) canvasByFindingId.set(String(row.id), String(row.finding_canvas_id));
  }
  for (const row of unclusteredRows) {
    if (row.finding_canvas_id) canvasByFindingId.set(String(row.id), String(row.finding_canvas_id));
  }

  const liveAnchors = canonicalRows.map(asCandidate);
  let remaining = unclusteredRows.map(asCandidate);
  const clusterIds = new Map<string, string>();
  let needsInitialPriorityRank = false;
  for (const row of canonicalMembership) {
    if (row.is_canonical && row.dedupe_cluster_id && row.canonical_finding_id) {
      clusterIds.set(String(row.canonical_finding_id), String(row.dedupe_cluster_id));
    }
    if (row.priority_score == null) needsInitialPriorityRank = true;
  }

  // 默认启发式路径在多批次间复用同一双倒排索引，避免重复分词和重建。
  const anchorIndex = input.judge ? undefined : new ResearchAnchorIndex(liveAnchors);
  const runIds: string[] = [];
  let processed = 0;
  let addedCanonicalCount = 0;

  try {
    for (let batch = 0; batch < maxBatches; batch += 1) {
      if (remaining.length === 0 && batch > 0) break;
      const runId = randomUUID();
      const slice = remaining.slice(0, batchLimit);
      await tx`
        INSERT INTO finding_research_runs ${tx({
          id: runId,
          canvas_id: input.canvasId,
          project_id: input.projectId,
          kind: input.kind ?? "pipeline",
          status: "running",
          batch_limit: batchLimit,
          model,
          prompt_revision: promptRevision,
          input_json: {
            candidate_ids: slice.map((item) => item.id),
            anchor_ids: liveAnchors.map((item) => item.id),
            batch,
          } as never,
        })}`;
      try {
        let assignments: ResearchMembership[];
        let remainingIds: string[];
        let priorities: ReturnType<typeof runResearchPipeline>["priorities"];

        // 同步 emit_finding 单条热路径：直接走单条增量倒排查重 + 单条写入，减少锁持有时间。
        if (input.kind === "dedupe" && slice.length === 1) {
          const target = slice[0]!;
          const membership = matchFindingAgainstCanonicals(target, liveAnchors, {
            judge: input.judge,
            index: anchorIndex,
          });
          assignments = [membership];
          remainingIds = remaining.slice(1).map((item) => item.id);
          priorities = [];
          await persistAssignments(tx, input, runId, assignments, clusterIds, canvasByFindingId);
          if (membership.isCanonical) {
            liveAnchors.push(target);
            anchorIndex?.add(target);
            addedCanonicalCount += 1;
          }
        } else {
          const result = runResearchPipeline(remaining, liveAnchors, {
            batchLimit,
            judge: input.judge,
            index: anchorIndex,
            model,
            promptRevision,
          });
          assignments = result.assignments;
          remainingIds = result.remainingIds;
          priorities = result.priorities;
          await persistAssignments(tx, input, runId, assignments, clusterIds, canvasByFindingId);
          const sliceById = new Map(slice.map((item) => [item.id, item]));
          for (const assignment of assignments) {
            if (!assignment.isCanonical) continue;
            const added = sliceById.get(assignment.findingId);
            if (added) {
              liveAnchors.push(added);
              addedCanonicalCount += 1;
            }
          }
          if (input.kind !== "dedupe") {
            await persistPriorities(tx, runId, model, promptRevision, priorities);
          }
        }
        await tx`
          UPDATE finding_research_runs SET
            status = 'succeeded',
            result_json = ${tx.json({
              processed_ids: assignments.map((item) => item.findingId),
              remaining_ids: remainingIds,
              priorities,
            } as never)},
            error = NULL,
            finished_at = now()
          WHERE id = ${runId}`;
        runIds.push(runId);
        processed += assignments.length;
        const remainingSet = new Set(remainingIds);
        remaining = remaining.filter((item) => remainingSet.has(item.id));
        if (input.kind === "dedupe") break;
      } catch (error) {
        const message = error instanceof FindingResearchJudgeError
          ? error.message
          : error instanceof Error
            ? error.message
            : "finding research failed";
        await tx`
          UPDATE finding_research_runs SET
            status = 'failed',
            error = ${message},
            finished_at = now()
          WHERE id = ${runId}`;
        return { status: "failed", runIds: [...runIds, runId], processed, remaining: remaining.length, error: message };
      }
    }
    if (input.kind === "dedupe" && liveAnchors.length > 0 && (addedCanonicalCount > 0 || needsInitialPriorityRank)) {
      const rankRunId = randomUUID();
      await tx`
        INSERT INTO finding_research_runs ${tx({
          id: rankRunId,
          canvas_id: input.canvasId,
          project_id: input.projectId,
          kind: "priority",
          status: "running",
          batch_limit: batchLimit,
          model,
          prompt_revision: promptRevision,
          input_json: { anchor_ids: liveAnchors.map((item) => item.id) } as never,
        })}`;
      try {
        const priorities = rankCanonicalSet(liveAnchors);
        await persistPriorities(tx, rankRunId, model, promptRevision, priorities);
        await tx`
          UPDATE finding_research_runs SET
            status = 'succeeded',
            result_json = ${tx.json({ priorities } as never)},
            finished_at = now()
          WHERE id = ${rankRunId}`;
        runIds.push(rankRunId);
      } catch (error) {
        const message = error instanceof Error ? error.message : "finding research failed";
        await tx`
          UPDATE finding_research_runs SET
            status = 'failed',
            error = ${message},
            finished_at = now()
          WHERE id = ${rankRunId}`;
        return { status: "failed", runIds: [...runIds, rankRunId], processed, remaining: remaining.length, error: message };
      }
    }
    return { status: "succeeded", runIds, processed, remaining: remaining.length };
  } catch (error) {
    const message = error instanceof FindingResearchJudgeError
      ? error.message
      : error instanceof Error
        ? error.message
        : "finding research failed";
    const failedId = await recordFailedRun(tx, input, message, {
      candidateIds: remaining.map((item) => item.id),
      anchorIds: liveAnchors.map((item) => item.id),
    });
    return { status: "failed", runIds: [...runIds, failedId], processed, remaining: remaining.length, error: message };
  }
}

/**
 * Incremental / report hooks must keep the Finding and report writes even if
 * research persistence fails. PostgreSQL aborts a transaction after any
 * statement error, so research SQL and the failed-run ledger each run in
 * their own savepoint; a rolled-back savepoint leaves the outer tx usable.
 */
export async function runFindingResearchBestEffort(
  tx: FindingResearchTransaction,
  input: FindingResearchRunInput,
): Promise<FindingResearchRunResult> {
  try {
    return await withResearchSavepoint(tx, (inner) => runFindingResearch(inner, input));
  } catch (error) {
    const message = error instanceof Error ? error.message : "finding research failed";
    try {
      const runId = await withResearchSavepoint(tx, (inner) => recordFailedRun(inner, input, message));
      return { status: "failed", runIds: [runId], processed: 0, remaining: 0, error: message };
    } catch {
      return { status: "failed", runIds: [], processed: 0, remaining: 0, error: message };
    }
  }
}

export function projectFindingResearch(row: Record<string, unknown>): {
  dedupe_cluster_id: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean | null;
  dedupe_reason: string | null;
  priority_score: number | null;
  priority_reason: string | null;
  priority_model: string | null;
  priority_prompt_revision: string | null;
  last_run_id: string | null;
} | null {
  if (row.dedupe_cluster_id == null && row.canonical_finding_id == null && row.priority_score == null) {
    return null;
  }
  return {
    dedupe_cluster_id: row.dedupe_cluster_id == null ? null : String(row.dedupe_cluster_id),
    canonical_finding_id: row.canonical_finding_id == null ? null : String(row.canonical_finding_id),
    is_canonical: row.is_canonical == null ? null : Boolean(row.is_canonical),
    dedupe_reason: row.dedupe_reason == null ? null : String(row.dedupe_reason),
    priority_score: row.priority_score == null ? null : Number(row.priority_score),
    priority_reason: row.priority_reason == null ? null : String(row.priority_reason),
    priority_model: row.priority_model == null ? null : String(row.priority_model),
    priority_prompt_revision: row.priority_prompt_revision == null ? null : String(row.priority_prompt_revision),
    last_run_id: row.last_run_id == null ? null : String(row.last_run_id),
  };
}

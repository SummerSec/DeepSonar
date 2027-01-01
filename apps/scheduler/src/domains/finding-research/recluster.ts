/**
 * 项目级显式重聚类（dry-run / apply）与簇内冲突检测（#1725）。
 *
 * 边界红线：
 * - 只读 `findings` / `jobs`，只写 `finding_research_runs` / `finding_dedupe_clusters` / `finding_research`。
 * - 绝不 UPDATE findings（verify_status / severity / disposition 保持原值，冲突由独立人工裁决路径处理）。
 * - 含相反验证/处置结论（`has_opposing_verdict`）的冲突簇在 apply 时跳过归属写入，保持原归属与独立可见性。
 * - 同一项目连续执行结果幂等。
 */
import { randomUUID } from "node:crypto";
import type { sql } from "../../db.js";
import { extractUpstreamAnchors } from "./anchors.js";
import {
  FINDING_RESEARCH_MODEL,
  FINDING_RESEARCH_PROMPT_REVISION,
  reclusterAllCandidates,
  type ResearchCandidate,
  type SemanticJudge,
} from "./policy.js";

export type ReclusterDatabase = typeof sql;

export interface ReclusterFindingRecord extends ResearchCandidate {
  canvasId: string;
  verifyStatus: string;
  disposition: string;
  duplicateOf: string | null;
}

export interface ExistingResearchRow {
  findingId: string;
  dedupeClusterId: string | null;
  canonicalFindingId: string | null;
  isCanonical: boolean;
  dedupeReason: string | null;
}

export type ReclusterConflictDimension = "verify_status" | "disposition" | "severity";

export interface ReclusterClusterMemberView {
  finding_id: string;
  canvas_id: string;
  title: string;
  location: string | null;
  severity: string | null;
  verify_status: string;
  disposition: string;
  duplicate_of: string | null;
  is_canonical: boolean;
  dedupe_reason: string;
  anchors: string[];
}

export interface ReclusterClusterView {
  canonical_finding_id: string;
  canonical_title: string;
  member_count: number;
  has_conflict: boolean;
  conflict_dimensions: ReclusterConflictDimension[];
  has_opposing_verdict: boolean;
  apply_blocked: boolean;
  members: ReclusterClusterMemberView[];
}

export interface ReclusterChangeView {
  finding_id: string;
  canvas_id: string;
  title: string;
  previous_canonical_finding_id: string | null;
  previous_is_canonical: boolean | null;
  canonical_finding_id: string;
  is_canonical: boolean;
  dedupe_reason: string;
}

export interface ReclusterConflictView {
  canonical_finding_id: string;
  canonical_title: string;
  member_count: number;
  conflict_dimensions: ReclusterConflictDimension[];
  has_opposing_verdict: boolean;
  apply_blocked: boolean;
  members: ReclusterClusterMemberView[];
}

export interface ReclusterReport {
  status: "succeeded" | "noop";
  project_id: string;
  dry_run: boolean;
  run_id: string | null;
  model: string;
  prompt_revision: string;
  summary: {
    total_findings: number;
    canonical_count: number;
    duplicate_count: number;
    cluster_count: number;
    duplicate_cluster_count: number;
    changed_count: number;
    conflict_cluster_count: number;
    opposing_verdict_cluster_count: number;
    skipped_opposing_verdict_cluster_count: number;
    skipped_opposing_verdict_finding_count: number;
  };
  duplicate_clusters: ReclusterClusterView[];
  clusters?: ReclusterClusterView[];
  changes: ReclusterChangeView[];
  conflicts: ReclusterConflictView[];
  skipped_finding_ids: string[];
}

const POSITIVE_VERIFY = new Set(["confirmed"]);
const NEGATIVE_VERIFY = new Set(["refuted", "false_positive"]);
const POSITIVE_DISPOSITION = new Set(["accepted", "confirmed_vuln"]);
const NEGATIVE_DISPOSITION = new Set(["rejected_fp", "wont_fix"]);

function detectClusterConflict(
  canonicalFindingId: string,
  members: readonly ReclusterClusterMemberView[],
): {
  dimensions: ReclusterConflictDimension[];
  hasOpposingVerdict: boolean;
} {
  if (members.length < 2) return { dimensions: [], hasOpposingVerdict: false };
  const dimensions: ReclusterConflictDimension[] = [];

  const verifyStatuses = new Set(members.map((member) => member.verify_status).filter(Boolean));
  if (verifyStatuses.size >= 2) dimensions.push("verify_status");

  // 已人工标注为指向本组 canonical 的 duplicate 成员视为已对齐，不单独构成 disposition 冲突。
  const effectiveDispositions = new Set<string>();
  for (const member of members) {
    if (!member.is_canonical && member.disposition === "duplicate" && member.duplicate_of === canonicalFindingId) {
      continue;
    }
    const token = member.disposition === "duplicate"
      ? `duplicate:${member.duplicate_of ?? "none"}`
      : member.disposition;
    if (token) effectiveDispositions.add(token);
  }
  if (effectiveDispositions.size >= 2) dimensions.push("disposition");

  const severities = new Set(members.map((member) => member.severity).filter((value): value is string => Boolean(value)));
  if (severities.size >= 2) dimensions.push("severity");

  const hasPositive = members.some(
    (member) => POSITIVE_VERIFY.has(member.verify_status) || POSITIVE_DISPOSITION.has(member.disposition),
  );
  const hasNegative = members.some(
    (member) => NEGATIVE_VERIFY.has(member.verify_status) || NEGATIVE_DISPOSITION.has(member.disposition),
  );
  const hasOpposingVerdict = hasPositive && hasNegative;

  return { dimensions, hasOpposingVerdict };
}

/** 纯函数：基于项目全部 Finding 与现有 finding_research 映射计算重聚类结果、变动与冲突报告。 */
export function buildReclusterPlan(input: {
  projectId: string;
  records: readonly ReclusterFindingRecord[];
  existing: readonly ExistingResearchRow[];
  dryRun: boolean;
  includeSingletons?: boolean;
  judge?: SemanticJudge;
  model?: string;
  promptRevision?: string;
}): {
  report: ReclusterReport;
  computed: ReturnType<typeof reclusterAllCandidates>;
  skippedFindingIds: string[];
} {
  const model = input.model ?? FINDING_RESEARCH_MODEL;
  const promptRevision = input.promptRevision ?? FINDING_RESEARCH_PROMPT_REVISION;
  const computed = reclusterAllCandidates(input.records, {
    judge: input.judge,
    model,
    promptRevision,
  });

  if (input.records.length === 0) {
    return {
      computed,
      skippedFindingIds: [],
      report: {
        status: "noop",
        project_id: input.projectId,
        dry_run: input.dryRun,
        run_id: null,
        model: computed.model,
        prompt_revision: computed.promptRevision,
        summary: {
          total_findings: 0,
          canonical_count: 0,
          duplicate_count: 0,
          cluster_count: 0,
          duplicate_cluster_count: 0,
          changed_count: 0,
          conflict_cluster_count: 0,
          opposing_verdict_cluster_count: 0,
          skipped_opposing_verdict_cluster_count: 0,
          skipped_opposing_verdict_finding_count: 0,
        },
        duplicate_clusters: [],
        ...(input.includeSingletons ? { clusters: [] } : {}),
        changes: [],
        conflicts: [],
        skipped_finding_ids: [],
      },
    };
  }

  const recordById = new Map(input.records.map((record) => [record.id, record]));
  const existingById = new Map(input.existing.map((row) => [row.findingId, row]));
  const membersByCanonical = new Map<string, ReclusterClusterMemberView[]>();

  for (const assignment of computed.assignments) {
    const record = recordById.get(assignment.findingId);
    if (!record) continue;
    const anchors = extractUpstreamAnchors(record.title, record.summary).map((anchor) => anchor.key);
    const view: ReclusterClusterMemberView = {
      finding_id: record.id,
      canvas_id: record.canvasId,
      title: record.title,
      location: record.location,
      severity: record.severity,
      verify_status: record.verifyStatus,
      disposition: record.disposition,
      duplicate_of: record.duplicateOf,
      is_canonical: assignment.isCanonical,
      dedupe_reason: assignment.dedupeReason,
      anchors,
    };
    const list = membersByCanonical.get(assignment.canonicalFindingId) ?? [];
    list.push(view);
    membersByCanonical.set(assignment.canonicalFindingId, list);
  }

  const allClusters: ReclusterClusterView[] = [];
  const skippedSet = new Set<string>();
  for (const [canonicalId, members] of membersByCanonical.entries()) {
    const canonical = recordById.get(canonicalId);
    const orderedMembers = [...members].sort((left, right) => {
      if (left.is_canonical !== right.is_canonical) return left.is_canonical ? -1 : 1;
      return left.finding_id.localeCompare(right.finding_id);
    });
    const conflict = detectClusterConflict(canonicalId, orderedMembers);
    const applyBlocked = conflict.hasOpposingVerdict;
    if (applyBlocked) {
      for (const member of orderedMembers) {
        skippedSet.add(member.finding_id);
      }
    }
    allClusters.push({
      canonical_finding_id: canonicalId,
      canonical_title: canonical?.title ?? "",
      member_count: orderedMembers.length,
      has_conflict: conflict.dimensions.length > 0,
      conflict_dimensions: conflict.dimensions,
      has_opposing_verdict: conflict.hasOpposingVerdict,
      apply_blocked: applyBlocked,
      members: orderedMembers,
    });
  }
  allClusters.sort(
    (left, right) => right.member_count - left.member_count || left.canonical_finding_id.localeCompare(right.canonical_finding_id),
  );

  // 含相反验证/处置结论的冲突簇在 apply 时保持原归属，绝不进入变更集或折叠任一成员。
  const changes: ReclusterChangeView[] = [];
  let canonicalCount = 0;
  const effectiveClusterKeys = new Set<string>();
  for (const assignment of computed.assignments) {
    const record = recordById.get(assignment.findingId);
    if (!record) continue;
    const prev = existingById.get(record.id);
    if (skippedSet.has(record.id)) {
      if (!prev || prev.isCanonical) canonicalCount += 1;
      effectiveClusterKeys.add(
        prev?.dedupeClusterId
          ? `existing:${prev.dedupeClusterId}`
          : prev?.canonicalFindingId
            ? `existing-canonical:${prev.canonicalFindingId}`
            : `unclustered:${record.id}`,
      );
      continue;
    }
    if (assignment.isCanonical) canonicalCount += 1;
    effectiveClusterKeys.add(`computed:${assignment.canonicalFindingId}`);
    if (
      !prev
      || prev.canonicalFindingId !== assignment.canonicalFindingId
      || prev.isCanonical !== assignment.isCanonical
    ) {
      changes.push({
        finding_id: record.id,
        canvas_id: record.canvasId,
        title: record.title,
        previous_canonical_finding_id: prev?.canonicalFindingId ?? null,
        previous_is_canonical: prev ? prev.isCanonical : null,
        canonical_finding_id: assignment.canonicalFindingId,
        is_canonical: assignment.isCanonical,
        dedupe_reason: assignment.dedupeReason,
      });
    }
  }

  const duplicateClusters = allClusters.filter((cluster) => cluster.member_count > 1);
  const conflicts: ReclusterConflictView[] = duplicateClusters
    .filter((cluster) => cluster.has_conflict)
    .map((cluster) => ({
      canonical_finding_id: cluster.canonical_finding_id,
      canonical_title: cluster.canonical_title,
      member_count: cluster.member_count,
      conflict_dimensions: cluster.conflict_dimensions,
      has_opposing_verdict: cluster.has_opposing_verdict,
      apply_blocked: cluster.apply_blocked,
      members: cluster.members,
    }));

  const skippedFindingIds = [...skippedSet].sort((left, right) => left.localeCompare(right));
  const opposingVerdictClusterCount = conflicts.filter((item) => item.has_opposing_verdict).length;
  const duplicateCount = computed.assignments.length - canonicalCount;

  return {
    computed,
    skippedFindingIds,
    report: {
      status: "succeeded",
      project_id: input.projectId,
      dry_run: input.dryRun,
      run_id: null,
      model: computed.model,
      prompt_revision: computed.promptRevision,
      summary: {
        total_findings: computed.assignments.length,
        canonical_count: canonicalCount,
        duplicate_count: duplicateCount,
        cluster_count: effectiveClusterKeys.size,
        duplicate_cluster_count: duplicateClusters.length,
        changed_count: changes.length,
        conflict_cluster_count: conflicts.length,
        opposing_verdict_cluster_count: opposingVerdictClusterCount,
        skipped_opposing_verdict_cluster_count: opposingVerdictClusterCount,
        skipped_opposing_verdict_finding_count: skippedFindingIds.length,
      },
      duplicate_clusters: duplicateClusters,
      ...(input.includeSingletons ? { clusters: allClusters } : {}),
      changes,
      conflicts,
      skipped_finding_ids: skippedFindingIds,
    },
  };
}

interface SqlFindingRow {
  id: string;
  canvas_id: string;
  title: string;
  location: string | null;
  summary: string | null;
  category: string | null;
  profile: string;
  severity: string | null;
  verify_status: string;
  disposition: string;
  duplicate_of: string | null;
  tags_json: unknown;
  evidence_refs_json: unknown;
  created_at: string | Date;
}

interface SqlResearchRow {
  finding_id: string;
  dedupe_cluster_id: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean;
  dedupe_reason: string | null;
}

function mapFindingRow(row: SqlFindingRow): ReclusterFindingRecord {
  const refs = Array.isArray(row.evidence_refs_json)
    ? row.evidence_refs_json.map((item) => String(item))
    : [];
  return {
    id: String(row.id),
    canvasId: String(row.canvas_id),
    title: String(row.title),
    location: row.location == null ? null : String(row.location),
    summary: row.summary == null ? null : String(row.summary),
    category: row.category == null ? null : String(row.category),
    profile: String(row.profile),
    severity: row.severity == null ? null : String(row.severity),
    verifyStatus: String(row.verify_status ?? "pending"),
    disposition: String(row.disposition ?? "open"),
    duplicateOf: row.duplicate_of == null ? null : String(row.duplicate_of),
    knownIssue: Array.isArray(row.tags_json) && row.tags_json.includes("known_issue"),
    evidenceRefs: refs,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function mapExistingRow(row: SqlResearchRow): ExistingResearchRow {
  return {
    findingId: String(row.finding_id),
    dedupeClusterId: row.dedupe_cluster_id == null ? null : String(row.dedupe_cluster_id),
    canonicalFindingId: row.canonical_finding_id == null ? null : String(row.canonical_finding_id),
    isCanonical: Boolean(row.is_canonical),
    dedupeReason: row.dedupe_reason == null ? null : String(row.dedupe_reason),
  };
}

export interface ReclusterProjectOptions {
  projectId: string;
  dryRun?: boolean;
  includeSingletons?: boolean;
  judge?: SemanticJudge;
  model?: string;
  promptRevision?: string;
}

/**
 * 显式执行项目级全量重聚类。
 * - `dryRun` 默认 `true`：只读快照预览，绝不写任何表。
 * - `dryRun: false`：事务内加项目级 advisory lock，仅写 finding_research* 表并清理孤立 cluster。
 */
export async function reclusterProjectFindings(
  db: ReclusterDatabase,
  options: ReclusterProjectOptions,
): Promise<ReclusterReport> {
  const dryRun = options.dryRun !== false;

  const executeInTx = async (tx: ReclusterDatabase): Promise<ReclusterReport> => {
    if (!dryRun) {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`finding_research_recluster:${options.projectId}`}))`;
    }
    const [findingRows, researchRows] = await Promise.all([
      tx<SqlFindingRow[]>`
        SELECT f.id, j.canvas_id, f.title, f.location, f.summary, f.category, f.profile, f.severity,
               f.verify_status, f.disposition, f.duplicate_of, f.tags_json, f.evidence_refs_json, f.created_at
        FROM findings f
        JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
        WHERE f.project_id = ${options.projectId}
        ORDER BY f.created_at ASC, f.id ASC`,
      tx<SqlResearchRow[]>`
        SELECT finding_id, dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason
        FROM finding_research
        WHERE project_id = ${options.projectId}`,
    ]);

    const records = findingRows.map(mapFindingRow);
    const existing = researchRows.map(mapExistingRow);
    const { report, computed, skippedFindingIds } = buildReclusterPlan({
      projectId: options.projectId,
      records,
      existing,
      dryRun,
      includeSingletons: options.includeSingletons,
      judge: options.judge,
      model: options.model,
      promptRevision: options.promptRevision,
    });

    if (dryRun || records.length === 0) {
      return report;
    }

    const skippedSet = new Set(skippedFindingIds);
    const applicableAssignments = computed.assignments.filter((item) => !skippedSet.has(item.findingId));
    const applicablePriorities = computed.priorities.filter((item) => !skippedSet.has(item.findingId));

    const runId = randomUUID();
    const runCanvasId = records[records.length - 1]!.canvasId;
    const boundedBatchLimit = Math.min(32, Math.max(1, records.length));
    const canvasByFindingId = new Map(records.map((record) => [record.id, record.canvasId]));

    await tx`
      INSERT INTO finding_research_runs ${tx({
        id: runId,
        canvas_id: runCanvasId,
        project_id: options.projectId,
        kind: "pipeline",
        status: "running",
        batch_limit: boundedBatchLimit,
        model: computed.model,
        prompt_revision: computed.promptRevision,
        input_json: {
          mode: "recluster",
          dry_run: false,
          total_findings: records.length,
          skipped_opposing_verdict_finding_count: skippedFindingIds.length,
        } as never,
      })}`;

    const clusterIdByCanonical = new Map<string, string>();
    for (const assignment of applicableAssignments) {
      let clusterId = clusterIdByCanonical.get(assignment.canonicalFindingId);
      if (!clusterId) {
        const [existingCluster] = await tx<{ id: string }[]>`
          SELECT id FROM finding_dedupe_clusters
          WHERE project_id = ${options.projectId} AND canonical_finding_id = ${assignment.canonicalFindingId}
          ORDER BY created_at ASC, id ASC
          LIMIT 1`;
        if (existingCluster) {
          clusterId = String(existingCluster.id);
          await tx`UPDATE finding_dedupe_clusters SET updated_at = now() WHERE id = ${clusterId}`;
        } else {
          const canonicalCanvasId = canvasByFindingId.get(assignment.canonicalFindingId) ?? runCanvasId;
          const [created] = await tx<{ id: string }[]>`
            INSERT INTO finding_dedupe_clusters ${tx({
              id: randomUUID(),
              canvas_id: canonicalCanvasId,
              project_id: options.projectId,
              canonical_finding_id: assignment.canonicalFindingId,
            })}
            ON CONFLICT (project_id, canonical_finding_id) DO UPDATE SET updated_at = now()
            RETURNING id`;
          clusterId = String(created!.id);
        }
        clusterIdByCanonical.set(assignment.canonicalFindingId, clusterId);
      }

      const memberCanvasId = canvasByFindingId.get(assignment.findingId) ?? runCanvasId;
      await tx`
        INSERT INTO finding_research ${tx({
          finding_id: assignment.findingId,
          project_id: options.projectId,
          canvas_id: memberCanvasId,
          dedupe_cluster_id: clusterId,
          canonical_finding_id: assignment.canonicalFindingId,
          is_canonical: assignment.isCanonical,
          dedupe_reason: assignment.dedupeReason,
          last_run_id: runId,
        })}
        ON CONFLICT (finding_id) DO UPDATE SET
          canvas_id = EXCLUDED.canvas_id,
          dedupe_cluster_id = EXCLUDED.dedupe_cluster_id,
          canonical_finding_id = EXCLUDED.canonical_finding_id,
          is_canonical = EXCLUDED.is_canonical,
          dedupe_reason = EXCLUDED.dedupe_reason,
          priority_score = CASE WHEN EXCLUDED.is_canonical THEN finding_research.priority_score ELSE NULL END,
          priority_reason = CASE WHEN EXCLUDED.is_canonical THEN finding_research.priority_reason ELSE NULL END,
          priority_model = CASE WHEN EXCLUDED.is_canonical THEN finding_research.priority_model ELSE NULL END,
          priority_prompt_revision = CASE WHEN EXCLUDED.is_canonical THEN finding_research.priority_prompt_revision ELSE NULL END,
          last_run_id = EXCLUDED.last_run_id,
          updated_at = now()`;
    }

    for (const priority of applicablePriorities) {
      await tx`
        UPDATE finding_research SET
          priority_score = ${priority.score},
          priority_reason = ${priority.reason},
          priority_model = ${computed.model},
          priority_prompt_revision = ${computed.promptRevision},
          last_run_id = ${runId},
          updated_at = now()
        WHERE finding_id = ${priority.findingId} AND is_canonical = true`;
    }

    await tx`
      DELETE FROM finding_dedupe_clusters c
      WHERE c.project_id = ${options.projectId}
        AND NOT EXISTS (
          SELECT 1 FROM finding_research r WHERE r.dedupe_cluster_id = c.id
        )`;

    await tx`
      UPDATE finding_research_runs SET
        status = 'succeeded',
        result_json = ${tx.json({
          mode: "recluster",
          summary: report.summary,
          processed_ids: applicableAssignments.map((item) => item.findingId),
          skipped_finding_ids: skippedFindingIds,
        } as never)},
        error = NULL,
        finished_at = now()
      WHERE id = ${runId}`;

    return { ...report, run_id: runId };
  };

  const maybeTx = db as ReclusterDatabase & { begin?: typeof sql.begin };
  if (typeof maybeTx.begin === "function") {
    return maybeTx.begin((txRaw) => executeInTx(txRaw as unknown as ReclusterDatabase));
  }
  return executeInTx(db);
}

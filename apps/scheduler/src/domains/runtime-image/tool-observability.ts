/**
 * #1957 镜像工具资产清单与单工具使用观测只读查询服务。
 *
 * 硬边界：
 * - 严格只读，不启动任务、不调用沙箱工具；
 * - 历史版本与当前最新可信版本分开统计，绝不把当前清单冒充历史事实；
 * - 严格区分 5 态：observed_used / no_direct_usage_observed / partial_no_usage_observed / uncollected / no_runs；
 * - uncollected 与 no_runs 状态下，invocation_count / used_jobs / used_projects 必须为 null（绝不用 0 代替未知）；
 * - 项目级 token 强制限定自身 project_id 与可见镜像，越权查询返回 403。
 */
import type {
  RuntimeImageToolObservationEntry,
  RuntimeImageToolsObservabilityResponse,
  RuntimeImageVersionObservationSummary,
  RuntimeToolObservationStatus,
} from "@deepsonar/shared-types";
import type { sql as DbClient } from "../../db.js";
import { normalizeRuntimeImageTools } from "../../runtime-image-tools.js";

export const RUNTIME_IMAGE_TOOLS_OBSERVABILITY_DATA_NOTES: readonly string[] = Object.freeze([
  "仅统计顶层 Shell 白名单工具的直接调用次数与运行覆盖，不保存原始命令、参数或环境变量。",
  "「未采集」与「无运行」的统计值返回空（—），与「未见直接调用」的 0 次区分。",
]);

export interface ToolObservabilityFilters {
  projectId?: string | null;
  imageKey?: string | null;
  versionId?: string | null;
  status?: RuntimeToolObservationStatus | null;
  search?: string | null;
  includeHistorical?: boolean;
}

export class ToolGovernanceHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "ToolGovernanceHttpError";
  }
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function deriveObservationStatus(input: {
  totalJobs: number;
  observedJobs: number;
  invocationCount: number;
}): RuntimeToolObservationStatus {
  if (input.invocationCount > 0) return "observed_used";
  if (input.totalJobs <= 0) return "no_runs";
  if (input.observedJobs <= 0) return "uncollected";
  if (input.observedJobs < input.totalJobs) return "partial_no_usage_observed";
  return "no_direct_usage_observed";
}

export async function queryRuntimeImageToolsObservability(
  db: typeof DbClient,
  actor: { projectId?: string | null },
  filters: ToolObservabilityFilters = {},
): Promise<RuntimeImageToolsObservabilityResponse> {
  const actorProjectId = actor.projectId ?? null;
  const requestedProjectId = filters.projectId ?? null;
  if (actorProjectId && requestedProjectId && requestedProjectId !== actorProjectId) {
    throw new ToolGovernanceHttpError(
      403,
      "PROJECT_SCOPE_FORBIDDEN",
      `token 仅限项目 ${actorProjectId}`,
    );
  }
  const effectiveProjectId = actorProjectId ?? requestedProjectId;
  const imageKey = filters.imageKey?.trim() || null;
  const versionId = filters.versionId?.trim() || null;
  const includeHistorical = filters.includeHistorical === true || Boolean(versionId);
  const searchLower = filters.search?.trim().toLowerCase() || null;

  const versionRows = await db`
    WITH ranked_versions AS (
      SELECT
        ri.id AS runtime_image_id,
        ri.image_key,
        ri.name AS image_name,
        ri.official,
        ri.visible_project_ids,
        v.id AS runtime_image_version_id,
        v.version,
        v.trust_status,
        v.tools_json,
        v.tools_manifest_sha256,
        v.promoted_at,
        v.created_at,
        ROW_NUMBER() OVER (
          PARTITION BY ri.id
          ORDER BY
            CASE v.trust_status WHEN 'trusted' THEN 0 ELSE 1 END,
            v.promoted_at DESC NULLS LAST,
            v.created_at DESC
        ) AS trusted_rank
      FROM runtime_images ri
      JOIN runtime_image_versions v ON v.runtime_image_id = ri.id
      WHERE (${imageKey}::text IS NULL OR ri.image_key = ${imageKey})
        AND (
          ${actorProjectId}::uuid IS NULL
          OR ri.official = true
          OR ${actorProjectId}::uuid = ANY(ri.visible_project_ids)
        )
    )
    SELECT
      rv.runtime_image_id,
      rv.image_key,
      rv.image_name,
      rv.official,
      rv.runtime_image_version_id,
      rv.version,
      rv.trust_status,
      rv.tools_json,
      rv.tools_manifest_sha256,
      (rv.trust_status = 'trusted' AND rv.trusted_rank = 1) AS is_current_latest_trusted
    FROM ranked_versions rv
    WHERE (${versionId}::uuid IS NULL OR rv.runtime_image_version_id = ${versionId}::uuid)
      AND (
        ${includeHistorical}::boolean = true
        OR (rv.trust_status = 'trusted' AND rv.trusted_rank = 1)
      )
    ORDER BY rv.image_key ASC, (rv.trust_status = 'trusted' AND rv.trusted_rank = 1) DESC, rv.created_at DESC
  `;

  const versionIds = versionRows.map((row) => String(row.runtime_image_version_id));
  const jobStatsByVersion = new Map<string, number>();
  const runStatsByVersion = new Map<string, number>();
  const usageByVersionTool = new Map<string, {
    invocationCount: number;
    usedJobs: number;
    usedProjects: number;
    lastObservedAt: string | null;
  }>();

  if (versionIds.length > 0) {
    const [jobStatsRows, runStatsRows, usageRows] = await Promise.all([
      db`
        SELECT
          j.runtime_image_version_id AS version_id_text,
          count(*)::int AS total_jobs
        FROM jobs j
        WHERE j.runtime_image_version_id IS NOT NULL
          AND j.runtime_image_version_id = ANY(${versionIds}::text[])
          AND (${effectiveProjectId}::uuid IS NULL OR j.project_id = ${effectiveProjectId}::uuid)
        GROUP BY j.runtime_image_version_id
      `,
      db`
        SELECT
          r.runtime_image_version_id,
          count(DISTINCT r.job_id)::int AS observed_jobs
        FROM runtime_image_tool_usage_runs r
        WHERE r.runtime_image_version_id = ANY(${versionIds}::uuid[])
          AND (${effectiveProjectId}::uuid IS NULL OR r.project_id = ${effectiveProjectId}::uuid)
        GROUP BY r.runtime_image_version_id
      `,
      db`
        SELECT
          u.runtime_image_version_id,
          u.tool_name,
          sum(u.invocation_count)::int AS invocation_count,
          count(DISTINCT u.job_id)::int AS used_jobs,
          count(DISTINCT u.project_id)::int AS used_projects,
          max(u.last_observed_at) AS last_observed_at
        FROM runtime_image_tool_usages u
        WHERE u.runtime_image_version_id = ANY(${versionIds}::uuid[])
          AND (${effectiveProjectId}::uuid IS NULL OR u.project_id = ${effectiveProjectId}::uuid)
        GROUP BY u.runtime_image_version_id, u.tool_name
      `,
    ]);
    for (const row of jobStatsRows) {
      jobStatsByVersion.set(String(row.version_id_text), Number(row.total_jobs ?? 0));
    }
    for (const row of runStatsRows) {
      runStatsByVersion.set(String(row.runtime_image_version_id), Number(row.observed_jobs ?? 0));
    }
    for (const row of usageRows) {
      const key = `${String(row.runtime_image_version_id)}::${String(row.tool_name).toLowerCase()}`;
      usageByVersionTool.set(key, {
        invocationCount: Number(row.invocation_count ?? 0),
        usedJobs: Number(row.used_jobs ?? 0),
        usedProjects: Number(row.used_projects ?? 0),
        lastObservedAt: toIsoOrNull(row.last_observed_at as string | Date | null),
      });
    }
  }

  const versions: RuntimeImageVersionObservationSummary[] = [];
  const items: RuntimeImageToolObservationEntry[] = [];
  let sumTotalJobs = 0;
  let sumObservedJobs = 0;
  let observedUsedCount = 0;
  let noDirectUsageCount = 0;
  let partialNoUsageCount = 0;
  let uncollectedCount = 0;
  let noRunsCount = 0;

  for (const row of versionRows) {
    const vId = String(row.runtime_image_version_id);
    const totalJobs = jobStatsByVersion.get(vId) ?? 0;
    const observedJobsRaw = runStatsByVersion.get(vId) ?? 0;
    // 确保 observed_jobs 不因历史快照字段缺失超过 total_jobs 口径
    const effectiveTotalJobs = Math.max(totalJobs, observedJobsRaw);
    const uncollectedJobs = Math.max(0, effectiveTotalJobs - observedJobsRaw);
    const coverageRatio = effectiveTotalJobs > 0
      ? Number((observedJobsRaw / effectiveTotalJobs).toFixed(4))
      : null;

    const normalizedTools = normalizeRuntimeImageTools(row.tools_json);
    const toolMap = new Map(normalizedTools.map((t) => [t.name.toLowerCase(), t]));

    versions.push({
      runtime_image_id: String(row.runtime_image_id),
      image_key: String(row.image_key),
      image_name: String(row.image_name),
      official: row.official === true,
      runtime_image_version_id: vId,
      version: String(row.version),
      is_current_latest_trusted: row.is_current_latest_trusted === true,
      trust_status: String(row.trust_status),
      tools_manifest_sha256: row.tools_manifest_sha256 ? String(row.tools_manifest_sha256) : null,
      tool_count: toolMap.size,
      total_jobs: effectiveTotalJobs,
      observed_jobs: observedJobsRaw,
      uncollected_jobs: uncollectedJobs,
      coverage_ratio: coverageRatio,
    });

    sumTotalJobs += effectiveTotalJobs;
    sumObservedJobs += observedJobsRaw;

    for (const tool of toolMap.values()) {
      const usage = usageByVersionTool.get(`${vId}::${tool.name.toLowerCase()}`);
      const invocationCountRaw = usage?.invocationCount ?? 0;
      const status = deriveObservationStatus({
        totalJobs: effectiveTotalJobs,
        observedJobs: observedJobsRaw,
        invocationCount: invocationCountRaw,
      });

      if (status === "observed_used") observedUsedCount += 1;
      else if (status === "no_direct_usage_observed") noDirectUsageCount += 1;
      else if (status === "partial_no_usage_observed") partialNoUsageCount += 1;
      else if (status === "uncollected") uncollectedCount += 1;
      else noRunsCount += 1;

      if (filters.status && status !== filters.status) continue;
      if (searchLower) {
        const hay = `${String(row.image_key)} ${String(row.image_name)} ${String(row.version)} ${tool.name} ${tool.source ?? ""} ${(tool.capabilities ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }

      const isUnknownCounts = status === "uncollected" || status === "no_runs";
      items.push({
        runtime_image_id: String(row.runtime_image_id),
        image_key: String(row.image_key),
        image_name: String(row.image_name),
        official: row.official === true,
        runtime_image_version_id: vId,
        version: String(row.version),
        is_current_latest_trusted: row.is_current_latest_trusted === true,
        trust_status: String(row.trust_status),
        tools_manifest_sha256: row.tools_manifest_sha256 ? String(row.tools_manifest_sha256) : null,
        tool_name: tool.name,
        tool_version: tool.version,
        source: tool.source ?? null,
        capabilities: tool.capabilities ?? [],
        observation_status: status,
        invocation_count: isUnknownCounts ? null : invocationCountRaw,
        used_jobs: isUnknownCounts ? null : (usage?.usedJobs ?? 0),
        used_projects: isUnknownCounts ? null : (usage?.usedProjects ?? 0),
        total_jobs_on_version: effectiveTotalJobs,
        observed_jobs_on_version: observedJobsRaw,
        uncollected_jobs_on_version: uncollectedJobs,
        last_observed_at: usage?.lastObservedAt ?? null,
      });
    }
  }

  // 排序：已观测调用（按独立 Job 数降序）→ 未观测到直接调用 → 部分覆盖 → 未采集 → 暂无运行
  const statusRank: Record<RuntimeToolObservationStatus, number> = {
    observed_used: 0,
    no_direct_usage_observed: 1,
    partial_no_usage_observed: 2,
    uncollected: 3,
    no_runs: 4,
  };
  items.sort((a, b) => {
    const rankDiff = statusRank[a.observation_status] - statusRank[b.observation_status];
    if (rankDiff !== 0) return rankDiff;
    if ((b.used_jobs ?? -1) !== (a.used_jobs ?? -1)) return (b.used_jobs ?? -1) - (a.used_jobs ?? -1);
    if ((b.invocation_count ?? -1) !== (a.invocation_count ?? -1)) return (b.invocation_count ?? -1) - (a.invocation_count ?? -1);
    const imgDiff = a.image_key.localeCompare(b.image_key);
    if (imgDiff !== 0) return imgDiff;
    return a.tool_name.localeCompare(b.tool_name);
  });

  return {
    scope: effectiveProjectId ? "project" : "global",
    project_id: effectiveProjectId,
    generated_at: new Date().toISOString(),
    summary: {
      version_count: versions.length,
      tool_entry_count: observedUsedCount + noDirectUsageCount + partialNoUsageCount + uncollectedCount + noRunsCount,
      observed_used_count: observedUsedCount,
      no_direct_usage_observed_count: noDirectUsageCount,
      partial_no_usage_observed_count: partialNoUsageCount,
      uncollected_count: uncollectedCount,
      no_runs_count: noRunsCount,
      total_jobs: sumTotalJobs,
      observed_jobs: sumObservedJobs,
      coverage_ratio: sumTotalJobs > 0 ? Number((sumObservedJobs / sumTotalJobs).toFixed(4)) : null,
    },
    versions,
    items,
    data_notes: [...RUNTIME_IMAGE_TOOLS_OBSERVABILITY_DATA_NOTES],
  };
}

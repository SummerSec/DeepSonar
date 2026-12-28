/**
 * 全局跨项目 Skill 使用观测聚合与目录元数据解析（零 Schema 变更）。
 *
 * 硬边界：
 * - 严格只读，按调用方 actor.projectId 限定可见项目集合；
 * - 批量查询聚合，禁止按项目 N+1 查库；
 * - 活跃项目（observed_group_jobs > 0）才进入拉取率 4 档分桶；
 * - 识别 DeepSonar-Builtin（official_catalog_version != null 或名称匹配）为 builtin 来源。
 */
import type {
  GlobalSkillObservabilitySummary,
  SkillObservabilityDetailsSummary,
  SkillObservabilityFilters,
  SkillObservabilityProjectSummary,
  SkillObservabilityPullRateBuckets,
  SkillObservabilityReadability,
  SkillObservabilitySection,
  SkillObservabilitySkillItem,
  SkillSourceKind,
} from "@deepsonar/shared-types";
import { actorHasScope, type Actor } from "../../auth.js";
import type { KnowledgeDb } from "./types.js";
import {
  PLATFORM_API_CALLED_ACTION,
  SKILL_AUDIT_ACTIONS,
  aggregatePlatformApiCalls,
  computeProjectSkillObservability,
  computeSkillItemCounts,
  loadedSectionsFor,
  type ObservabilityAuditInput,
  type ObservabilityJobInput,
  type ObservabilityUsageInput,
} from "./skill-observability.js";
import {
  formatMalformedAuditDataNote,
  readAuditRequestCount,
  summarizeMalformedAuditRows,
} from "./skill-observability-audit.js";

export const BUILTIN_SKILL_SOURCE_NAME = "DeepSonar-Builtin";

export interface ObservabilityCatalogEntry {
  selector: string;
  displayName: string;
  sourceName: string | null;
  sourceKind: SkillSourceKind;
}

export interface LiveCatalogResult {
  sourceCount: number;
  moduleCount: number;
  liveReadable: SkillObservabilityReadability;
  entries: ObservabilityCatalogEntry[];
}

export function fallbackSkillSourceKind(selector: string): SkillSourceKind {
  return selector.startsWith("project:") || selector.startsWith("project-skill:")
    ? "project"
    : "external";
}

export function fallbackSkillDisplayName(selector: string): string {
  const withoutProjectPrefix = selector.replace(/^project(?:-skill)?:/u, "");
  const colonIdx = withoutProjectPrefix.indexOf(":");
  if (colonIdx > 0 && colonIdx < withoutProjectPrefix.length - 1) {
    const prefix = withoutProjectPrefix.slice(0, colonIdx);
    // 剥离 UUID 源前缀，保留人类可读的模块标识。
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(prefix)) {
      return withoutProjectPrefix.slice(colonIdx + 1);
    }
  }
  return withoutProjectPrefix.replace(/@\d+$/u, "");
}

export function isBuiltinSourceRow(row: {
  name?: string | null;
  official_catalog_version?: number | string | null;
}): boolean {
  if (row.official_catalog_version != null) return true;
  return (row.name ?? "").trim() === BUILTIN_SKILL_SOURCE_NAME;
}

export function resolveSkillDisplayMeta(
  selector: string,
  catalogMap?: ReadonlyMap<string, ObservabilityCatalogEntry>,
): { displayName: string; sourceName: string | null; sourceKind: SkillSourceKind } {
  const hit = catalogMap?.get(selector);
  if (hit) {
    return {
      displayName: hit.displayName || fallbackSkillDisplayName(selector),
      sourceName: hit.sourceName,
      sourceKind: hit.sourceKind,
    };
  }
  // 项目知识 selector 带 @version，回退匹配去掉版本号的条目 key。
  if (selector.startsWith("project:") && catalogMap) {
    const baseSelector = selector.replace(/@\d+$/u, "");
    for (const entry of catalogMap.values()) {
      if (entry.selector.replace(/@\d+$/u, "") === baseSelector) {
        return {
          displayName: entry.displayName || fallbackSkillDisplayName(selector),
          sourceName: entry.sourceName,
          sourceKind: "project",
        };
      }
    }
  }
  const sourceKind = fallbackSkillSourceKind(selector);
  return {
    displayName: fallbackSkillDisplayName(selector),
    sourceName: sourceKind === "project" ? "项目 Skill" : null,
    sourceKind,
  };
}

/**
 * 区分 queryMatched 审计中的目录浏览与关键词搜索：
 * - has_query === false 或 operation === list_available_skills（且未显式 has_query === true）判为浏览；
 * - 其余（has_query === true、search_skills 或旧夹具缺省字段）判为关键词搜索。
 */
export function isBrowseQueryAudit(after: Record<string, unknown> | null | undefined): boolean {
  if (!after || typeof after !== "object") return false;
  if (after.has_query === false) return true;
  if (after.has_query === true) return false;
  return after.operation === "list_available_skills";
}

export function extractCatalogEntriesFromSourceRow(row: {
  id: string;
  name?: string | null;
  official_catalog_version?: number | string | null;
  catalog_json?: unknown;
}): { moduleCount: number; entries: ObservabilityCatalogEntry[] } {
  const raw = Array.isArray(row.catalog_json) ? row.catalog_json : [];
  const sourceKind: SkillSourceKind = isBuiltinSourceRow(row) ? "builtin" : "external";
  const sourceName = (row.name ?? "").trim() || (sourceKind === "builtin" ? BUILTIN_SKILL_SOURCE_NAME : null);
  const entries: ObservabilityCatalogEntry[] = [];
  for (const mod of raw) {
    if (!mod || typeof mod !== "object") continue;
    const rec = mod as Record<string, unknown>;
    const moduleId = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!moduleId) continue;
    // catalog_json 兼容无 kind 字段的历史测试夹具；显式非 skill 模块不进 Skill 目录。
    if (typeof rec.kind === "string" && rec.kind !== "skill") continue;
    const rawName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : moduleId;
    entries.push({
      selector: `${row.id}:${moduleId}`,
      displayName: rawName,
      sourceName,
      sourceKind,
    });
  }
  return { moduleCount: raw.length, entries };
}

export async function readLiveCatalogEntries(
  db: KnowledgeDb,
  projectId: string,
): Promise<LiveCatalogResult> {
  try {
    const [sourceRows, projectSkillRows] = await Promise.all([
      db<Array<{
        id: string;
        name: string | null;
        official_catalog_version: number | string | null;
        catalog_json: unknown;
      }>>`
        SELECT ss.id, ss.name, ss.official_catalog_version, ss.catalog_json
        FROM skill_sources ss
        LEFT JOIN project_skill_sources ps
          ON ps.skill_source_id = ss.id AND ps.project_id = ${projectId}
        WHERE ss.enabled = true
          AND ss.trust_status = 'trusted'
          AND COALESCE(ps.enabled, true) = true`,
      db<Array<{
        id: string;
        title: string | null;
        logical_key: string | null;
        version: number | string | null;
      }>>`
        SELECT i.id, i.title, i.logical_key, v.version
        FROM project_knowledge_items i
        JOIN project_knowledge_versions v
          ON v.project_id = i.project_id AND v.item_id = i.id AND v.id = i.active_version_id
        WHERE i.project_id = ${projectId}
          AND i.kind = 'skill'
          AND i.status = 'active'
          AND v.revoked_at IS NULL`,
    ]);
    let sourceCount = 0;
    let moduleCount = 0;
    const entries: ObservabilityCatalogEntry[] = [];
    for (const row of sourceRows) {
      const parsed = extractCatalogEntriesFromSourceRow(row);
      if (parsed.moduleCount > 0) {
        sourceCount += 1;
        moduleCount += parsed.moduleCount;
      }
      entries.push(...parsed.entries);
    }
    for (const item of projectSkillRows) {
      const ver = Number(item.version ?? 1);
      entries.push({
        selector: `project:${item.id}@${Number.isFinite(ver) && ver > 0 ? ver : 1}`,
        displayName: (item.title ?? "").trim() || (item.logical_key ?? "").trim() || item.id,
        sourceName: "项目 Skill",
        sourceKind: "project",
      });
    }
    return { sourceCount, moduleCount, liveReadable: true, entries };
  } catch {
    return { sourceCount: 0, moduleCount: 0, liveReadable: "unknown", entries: [] };
  }
}

export function canReadGlobalSkillObservability(actor: Actor | undefined): boolean {
  return Boolean(actor && actorHasScope(actor, "projects:read"));
}

export interface GlobalProjectInput {
  id: string;
  name: string;
  projectSkillCount: number;
  projectMemoryCount: number;
  externalSourceCount: number;
  externalModuleCount: number;
  catalogEntries: readonly ObservabilityCatalogEntry[];
  jobs: readonly ObservabilityJobInput[];
  usages: readonly ObservabilityUsageInput[];
  auditEvidence: readonly ObservabilityAuditInput[];
}

export interface GlobalSkillObservabilityComputeInput {
  samplingSnapshotAt: string;
  filters: SkillObservabilityFilters;
  liveReadable: SkillObservabilityReadability;
  globalExternalSourceCount: number;
  globalExternalModuleCount: number;
  globalExternalEntries: readonly ObservabilityCatalogEntry[];
  projects: readonly GlobalProjectInput[];
}

const SIGNAL_ORDER: Record<SkillObservabilitySkillItem["optimization_signal"], number> = {
  pull_errors: 0,
  unhelpful_feedback: 1,
  high_drop_off: 2,
  evidence_insufficient: 3,
  healthy: 4,
  unused_in_catalog: 5,
};

/**
 * 纯函数聚合全局跨项目 Skill 观测统计（便于单元测试 4 档分桶、排序与去重覆盖）。
 */
export function computeGlobalSkillObservability(
  input: GlobalSkillObservabilityComputeInput,
): GlobalSkillObservabilitySummary {
  const catalogEntriesMap = new Map<string, ObservabilityCatalogEntry>();
  for (const entry of input.globalExternalEntries) {
    catalogEntriesMap.set(entry.selector, entry);
  }
  for (const proj of input.projects) {
    for (const entry of proj.catalogEntries) {
      catalogEntriesMap.set(entry.selector, entry);
    }
  }

  const allJobs: ObservabilityJobInput[] = [];
  const allUsages: ObservabilityUsageInput[] = [];
  const allAudit: ObservabilityAuditInput[] = [];
  let totalProjectSkills = 0;
  let totalProjectMemory = 0;

  const projectSummaries: SkillObservabilityProjectSummary[] = [];
  const skillCoverageProjects = new Map<string, Set<string>>();
  const buckets: SkillObservabilityPullRateBuckets = { high: 0, medium: 0, low: 0, zero: 0 };
  let activeProjects = 0;
  let pulledProjects = 0;

  for (const proj of input.projects) {
    totalProjectSkills += proj.projectSkillCount;
    totalProjectMemory += proj.projectMemoryCount;
    allJobs.push(...proj.jobs);
    allUsages.push(...proj.usages);
    allAudit.push(...proj.auditEvidence);

    const summary = computeProjectSkillObservability({
      projectId: proj.id,
      samplingSnapshotAt: input.samplingSnapshotAt,
      filters: input.filters,
      projectSkillCount: proj.projectSkillCount,
      projectMemoryCount: proj.projectMemoryCount,
      externalSourceCount: proj.externalSourceCount,
      externalModuleCount: proj.externalModuleCount,
      liveReadable: input.liveReadable,
      jobs: proj.jobs,
      usages: proj.usages,
      auditEvidence: proj.auditEvidence,
      catalogEntries: proj.catalogEntries,
    });

    const obsJobs = summary.job_counts.observed_group_jobs;
    const obsPulled = summary.job_counts.observed_group_pulled_jobs;
    const pullRate = summary.job_counts.observed_group_pull_rate;

    if (obsJobs > 0) {
      activeProjects += 1;
      if (obsPulled > 0) pulledProjects += 1;
      const rate = pullRate ?? 0;
      if (obsPulled === 0 || rate <= 0) buckets.zero += 1;
      else if (rate >= 0.5) buckets.high += 1;
      else if (rate >= 0.1) buckets.medium += 1;
      else buckets.low += 1;
    }

    let unhelpfulCount = 0;
    let pullErrorCount = 0;
    let pulledSkillCount = 0;
    for (const item of summary.skill_items) {
      unhelpfulCount += item.feedback_unhelpful_count;
      pullErrorCount += item.pull_denied_count + item.pull_failed_count;
      if (item.pull_count > 0) {
        pulledSkillCount += 1;
        let set = skillCoverageProjects.get(item.selector);
        if (!set) {
          set = new Set<string>();
          skillCoverageProjects.set(item.selector, set);
        }
        set.add(proj.id);
      }
    }

    projectSummaries.push({
      project_id: proj.id,
      project_name: proj.name,
      authorized_jobs: summary.job_counts.authorized_jobs,
      observed_group_jobs: obsJobs,
      observed_group_pulled_jobs: obsPulled,
      observed_group_pull_rate: pullRate,
      unpulled_authorized_jobs: summary.stage_breakdown.authorized_without_usage_jobs,
      business_skill_dedup_records: summary.usage_counts.business_skill_dedup_records,
      adopted_jobs: summary.funnel.adopted_jobs,
      unhelpful_count: unhelpfulCount,
      pull_error_count: pullErrorCount,
      pulled_skill_count: pulledSkillCount,
      catalog_skill_count: proj.externalModuleCount + proj.projectSkillCount,
    });
  }

  // 默认按「未拉取授权任务最多（最大拖累）」降序，其次按可调用任务数降序。
  projectSummaries.sort((a, b) =>
    (b.unpulled_authorized_jobs - a.unpulled_authorized_jobs)
    || (b.observed_group_jobs - a.observed_group_jobs)
    || a.project_name.localeCompare(b.project_name),
  );

  // 直接对全量去重作业/使用/审计运行核心聚合，确保全局分母、漏斗和 API 汇总口径唯一。
  const aggregate = computeProjectSkillObservability({
    projectId: "00000000-0000-0000-0000-000000000000",
    samplingSnapshotAt: input.samplingSnapshotAt,
    filters: input.filters,
    projectSkillCount: totalProjectSkills,
    projectMemoryCount: totalProjectMemory,
    externalSourceCount: input.globalExternalSourceCount,
    externalModuleCount: input.globalExternalModuleCount,
    liveReadable: input.liveReadable,
    jobs: allJobs,
    usages: allUsages,
    auditEvidence: allAudit,
    catalogEntries: [...catalogEntriesMap.values()],
  });

  // 合并每个项目独立统计的未知值，避免单项目有数据而全局误回填。
  const skillItems: SkillObservabilitySkillItem[] = aggregate.skill_items
    .map((item) => ({
      ...item,
      project_coverage_count: skillCoverageProjects.get(item.selector)?.size ?? 0,
    }))
    .sort((a, b) => {
      const pDiff = SIGNAL_ORDER[a.optimization_signal] - SIGNAL_ORDER[b.optimization_signal];
      if (pDiff !== 0) return pDiff;
      const aVol = (a.search_hit_count ?? 0) + a.pull_count;
      const bVol = (b.search_hit_count ?? 0) + b.pull_count;
      return bVol - aVol || a.display_name.localeCompare(b.display_name);
    });

  return {
    scope: "global",
    sampling_snapshot_at: input.samplingSnapshotAt,
    filters: aggregate.filters,
    catalog_scope: aggregate.catalog_scope,
    job_counts: aggregate.job_counts,
    usage_counts: aggregate.usage_counts,
    stage_breakdown: aggregate.stage_breakdown,
    funnel: aggregate.funnel,
    skill_counts: computeSkillItemCounts(skillItems),
    loaded_sections: loadedSectionsFor("full"),
    project_scope_summary: {
      total_projects: input.projects.length,
      active_projects: activeProjects,
      pulled_projects: pulledProjects,
      pull_rate_buckets: buckets,
    },
    project_summaries: projectSummaries,
    skill_items: skillItems,
    platform_api_summary: aggregate.platform_api_summary,
    data_notes: aggregate.data_notes,
  };
}

/** 批量只读加载全局跨项目 Skill 观测统计（按 actorProjectId 严格隔离，按 section 分节查询，避免 N+1）。 */
export async function readGlobalSkillObservability(
  db: KnowledgeDb,
  actorProjectId: string | null,
  filters: SkillObservabilityFilters = {},
): Promise<GlobalSkillObservabilitySummary> {
  const samplingSnapshotAt = new Date().toISOString();
  const section: SkillObservabilitySection = filters.section === "summary" || filters.section === "core"
    ? filters.section
    : "full";
  const since = filters.since ?? null;
  const until = filters.until ?? null;
  const jobType = filters.job_type ?? null;
  const version = filters.version ?? null;

  const projectRows = await db<Array<{ id: string; name: string }>>`
    SELECT id, name
    FROM projects
    WHERE (${actorProjectId}::uuid IS NULL OR id = ${actorProjectId}::uuid)
    ORDER BY created_at DESC`;

  if (projectRows.length === 0) {
    const empty = computeGlobalSkillObservability({
      samplingSnapshotAt,
      filters,
      liveReadable: true,
      globalExternalSourceCount: 0,
      globalExternalModuleCount: 0,
      globalExternalEntries: [],
      projects: [],
    });
    return section === "full"
      ? empty
      : {
        ...empty,
        loaded_sections: loadedSectionsFor(section),
        skill_items: [],
        platform_api_summary: [],
      };
  }

  const projectIds = projectRows.map((row) => row.id);
  const includePlatformApi = section === "full";
  const auditActions = includePlatformApi
    ? [...Object.values(SKILL_AUDIT_ACTIONS), PLATFORM_API_CALLED_ACTION]
    : [...Object.values(SKILL_AUDIT_ACTIONS)];

  let liveReadable: SkillObservabilityReadability = true;
  let sourceRows: Array<{
    id: string;
    name: string | null;
    official_catalog_version: number | string | null;
    catalog_json: unknown;
  }> = [];
  let projectSourceOverrides: Array<{
    project_id: string;
    skill_source_id: string;
    enabled: boolean;
  }> = [];

  try {
    [sourceRows, projectSourceOverrides] = await Promise.all([
      db<Array<{
        id: string;
        name: string | null;
        official_catalog_version: number | string | null;
        catalog_json: unknown;
      }>>`
        SELECT id, name, official_catalog_version, catalog_json
        FROM skill_sources
        WHERE enabled = true AND trust_status = 'trusted'`,
      db<Array<{ project_id: string; skill_source_id: string; enabled: boolean }>>`
        SELECT project_id, skill_source_id, enabled
        FROM project_skill_sources
        WHERE project_id = ANY(${projectIds}::uuid[])`,
    ]);
  } catch {
    liveReadable = "unknown";
  }

  const [knowledgeCountsRows, projectSkillItemRows, jobs] = await Promise.all([
    db<Array<{ project_id: string; kind: string; count: number | string }>>`
      SELECT i.project_id, i.kind, COUNT(*)::int AS count
      FROM project_knowledge_items i
      JOIN project_knowledge_versions v
        ON v.project_id = i.project_id AND v.item_id = i.id AND v.id = i.active_version_id
      WHERE i.project_id = ANY(${projectIds}::uuid[])
        AND i.status = 'active'
        AND v.revoked_at IS NULL
      GROUP BY i.project_id, i.kind`,
    db<Array<{
      project_id: string;
      id: string;
      title: string | null;
      logical_key: string | null;
      version: number | string | null;
    }>>`
      SELECT i.project_id, i.id, i.title, i.logical_key, v.version
      FROM project_knowledge_items i
      JOIN project_knowledge_versions v
        ON v.project_id = i.project_id AND v.item_id = i.id AND v.id = i.active_version_id
      WHERE i.project_id = ANY(${projectIds}::uuid[])
        AND i.kind = 'skill'
        AND i.status = 'active'
        AND v.revoked_at IS NULL`,
    db<Array<ObservabilityJobInput & { project_id: string }>>`
      SELECT
        id,
        project_id,
        type,
        transcript_uri,
        jsonb_strip_nulls(jsonb_build_object(
          'platform_tools', agent_snapshot_json->'platform_tools',
          'project_knowledge_catalog', CASE
            WHEN jsonb_typeof(agent_snapshot_json->'project_knowledge_catalog'->'entries') = 'array'
            THEN jsonb_build_object(
              'entries', COALESCE((
                SELECT jsonb_agg(jsonb_build_object('kind', entry->'kind'))
                FROM jsonb_array_elements(agent_snapshot_json->'project_knowledge_catalog'->'entries') AS entry
                WHERE jsonb_typeof(entry) = 'object'
              ), '[]'::jsonb)
            )
            ELSE NULL
          END,
          'job_skill_catalog', CASE
            WHEN jsonb_typeof(agent_snapshot_json->'job_skill_catalog'->'sources') = 'array'
            THEN jsonb_build_object(
              'sources', COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'module_count', src->'module_count',
                  'source_synced_at', src->'source_synced_at'
                ))
                FROM jsonb_array_elements(agent_snapshot_json->'job_skill_catalog'->'sources') AS src
                WHERE jsonb_typeof(src) = 'object'
              ), '[]'::jsonb)
            )
            ELSE NULL
          END
        )) AS agent_snapshot_json
      FROM jobs
      WHERE project_id = ANY(${projectIds}::uuid[])
        AND (${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz)
        AND (${until}::timestamptz IS NULL OR created_at <= ${until}::timestamptz)
        AND (${jobType}::text IS NULL OR type = ${jobType})
        AND (
          ${version}::text IS NULL
          OR agent_snapshot_json->'job_skill_catalog'->>'catalog_hash' = ${version}
          OR agent_snapshot_json->>'platform_version' = ${version}
          OR agent_snapshot_json->>'scheduler_version' = ${version}
        )`,
  ]);

  const jobIds = jobs.map((job) => job.id);
  const [usages, auditRows] = jobIds.length > 0
    ? await Promise.all([
      db<Array<ObservabilityUsageInput & { project_id: string }>>`
        SELECT project_id, job_id, attempt_id, selector, content_sha256, feedback_json, created_at
        FROM project_knowledge_usages
        WHERE project_id = ANY(${projectIds}::uuid[])
          AND job_id = ANY(${jobIds}::uuid[])`,
      db<Array<{
        project_id: string;
        resource_id: string | null;
        action: string;
        after_json: unknown;
        result: string | null;
        error_code: string | null;
        at: string | Date | null;
      }>>`
        SELECT project_id, resource_id, action, after_json, result, error_code, at
        FROM audit_logs
        WHERE project_id = ANY(${projectIds}::uuid[])
          AND resource_type = 'job'
          AND resource_id = ANY(${jobIds}::text[])
          AND action = ANY(${auditActions}::text[])
        ORDER BY at DESC
        LIMIT 10000`,
    ])
    : [[], []];

  const parsedSources = sourceRows.map((row) => ({
    id: row.id,
    ...extractCatalogEntriesFromSourceRow(row),
  }));
  const globalExternalSourceCount = parsedSources.filter((s) => s.moduleCount > 0).length;
  const globalExternalModuleCount = parsedSources.reduce((sum, s) => sum + s.moduleCount, 0);
  const globalExternalEntries = parsedSources.flatMap((s) => s.entries);

  const disabledSourceByProject = new Map<string, Set<string>>();
  for (const ov of projectSourceOverrides) {
    if (ov.enabled) continue;
    let set = disabledSourceByProject.get(ov.project_id);
    if (!set) {
      set = new Set<string>();
      disabledSourceByProject.set(ov.project_id, set);
    }
    set.add(ov.skill_source_id);
  }

  const skillCountByProject = new Map<string, number>();
  const memoryCountByProject = new Map<string, number>();
  for (const row of knowledgeCountsRows) {
    if (row.kind === "skill") skillCountByProject.set(row.project_id, Number(row.count ?? 0));
    else if (row.kind === "memory") memoryCountByProject.set(row.project_id, Number(row.count ?? 0));
  }

  const projectSkillsByProject = new Map<string, ObservabilityCatalogEntry[]>();
  for (const item of projectSkillItemRows) {
    let list = projectSkillsByProject.get(item.project_id);
    if (!list) {
      list = [];
      projectSkillsByProject.set(item.project_id, list);
    }
    const ver = Number(item.version ?? 1);
    list.push({
      selector: `project:${item.id}@${Number.isFinite(ver) && ver > 0 ? ver : 1}`,
      displayName: (item.title ?? "").trim() || (item.logical_key ?? "").trim() || item.id,
      sourceName: "项目 Skill",
      sourceKind: "project",
    });
  }

  const jobsByProject = new Map<string, ObservabilityJobInput[]>();
  const validJobIds = new Set<string>();
  for (const job of jobs) {
    validJobIds.add(job.id);
    let list = jobsByProject.get(job.project_id);
    if (!list) {
      list = [];
      jobsByProject.set(job.project_id, list);
    }
    list.push(job);
  }

  const usagesByProject = new Map<string, ObservabilityUsageInput[]>();
  for (const usage of usages) {
    if (!validJobIds.has(usage.job_id)) continue;
    let list = usagesByProject.get(usage.project_id);
    if (!list) {
      list = [];
      usagesByProject.set(usage.project_id, list);
    }
    list.push(usage);
  }

  const auditByProject = new Map<string, ObservabilityAuditInput[]>();
  for (const row of auditRows) {
    if (row.resource_id && !validJobIds.has(row.resource_id)) continue;
    let list = auditByProject.get(row.project_id);
    if (!list) {
      list = [];
      auditByProject.set(row.project_id, list);
    }
    list.push({
      job_id: row.resource_id,
      action: row.action,
      request_count: readAuditRequestCount(row.after_json),
      after_json: row.after_json,
      result: row.result,
      error_code: row.error_code,
      at: row.at,
    });
  }

  const projects: GlobalProjectInput[] = projectRows.map((proj) => {
    const disabled = disabledSourceByProject.get(proj.id);
    const enabledSources = disabled
      ? parsedSources.filter((s) => !disabled.has(s.id))
      : parsedSources;
    const extSourceCount = enabledSources.filter((s) => s.moduleCount > 0).length;
    const extModuleCount = enabledSources.reduce((sum, s) => sum + s.moduleCount, 0);
    const catalogEntries = [
      ...enabledSources.flatMap((s) => s.entries),
      ...(projectSkillsByProject.get(proj.id) ?? []),
    ];
    return {
      id: proj.id,
      name: proj.name,
      projectSkillCount: skillCountByProject.get(proj.id) ?? 0,
      projectMemoryCount: memoryCountByProject.get(proj.id) ?? 0,
      externalSourceCount: extSourceCount,
      externalModuleCount: extModuleCount,
      catalogEntries,
      jobs: jobsByProject.get(proj.id) ?? [],
      usages: usagesByProject.get(proj.id) ?? [],
      auditEvidence: auditByProject.get(proj.id) ?? [],
    };
  });

  const result = computeGlobalSkillObservability({
    samplingSnapshotAt,
    filters,
    liveReadable,
    globalExternalSourceCount,
    globalExternalModuleCount,
    globalExternalEntries,
    projects,
  });

  if (section === "full") return result;
  return {
    ...result,
    loaded_sections: loadedSectionsFor(section),
    skill_items: section === "summary" ? [] : result.skill_items,
    platform_api_summary: [],
  };
}

/** 只读按需加载全局可见项目范围内的平台接口调用明细（section=details）。 */
export async function readGlobalSkillObservabilityDetails(
  db: KnowledgeDb,
  actorProjectId: string | null,
  filters: SkillObservabilityFilters = {},
): Promise<SkillObservabilityDetailsSummary> {
  const samplingSnapshotAt = new Date().toISOString();
  const since = filters.since ?? null;
  const until = filters.until ?? null;
  const jobType = filters.job_type ?? null;
  const version = filters.version ?? null;

  const projectRows = await db<Array<{ id: string }>>`
    SELECT id
    FROM projects
    WHERE (${actorProjectId}::uuid IS NULL OR id = ${actorProjectId}::uuid)`;

  if (projectRows.length === 0) {
    return {
      scope: "global",
      sampling_snapshot_at: samplingSnapshotAt,
      filters: { since, until, version, job_type: jobType },
      loaded_sections: loadedSectionsFor("details"),
      platform_api_summary: [],
      data_notes: [],
    };
  }

  const projectIds = projectRows.map((row) => row.id);
  const jobs = await db<Array<{ id: string }>>`
    SELECT id
    FROM jobs
    WHERE project_id = ANY(${projectIds}::uuid[])
      AND (${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz)
      AND (${until}::timestamptz IS NULL OR created_at <= ${until}::timestamptz)
      AND (${jobType}::text IS NULL OR type = ${jobType})
      AND (
        ${version}::text IS NULL
        OR agent_snapshot_json->'job_skill_catalog'->>'catalog_hash' = ${version}
        OR agent_snapshot_json->>'platform_version' = ${version}
        OR agent_snapshot_json->>'scheduler_version' = ${version}
      )`;

  const jobIds = jobs.map((job) => job.id);
  const auditRows = jobIds.length > 0
    ? await db<Array<{
      resource_id: string | null;
      action: string;
      after_json: unknown;
      result: string | null;
      error_code: string | null;
      at: string | Date | null;
    }>>`
      SELECT resource_id, action, after_json, result, error_code, at
      FROM audit_logs
      WHERE project_id = ANY(${projectIds}::uuid[])
        AND resource_type = 'job'
        AND resource_id = ANY(${jobIds}::text[])
        AND action = ${PLATFORM_API_CALLED_ACTION}
      ORDER BY at DESC
      LIMIT 10000`
    : [];

  const auditEvidence: ObservabilityAuditInput[] = auditRows.map((row) => ({
    job_id: row.resource_id,
    action: row.action,
    request_count: readAuditRequestCount(row.after_json),
    after_json: row.after_json,
    result: row.result,
    error_code: row.error_code,
    at: row.at,
  }));
  const { summary: platformApiSummary } = aggregatePlatformApiCalls(auditEvidence);
  const malformedNote = formatMalformedAuditDataNote(
    summarizeMalformedAuditRows(auditEvidence, PLATFORM_API_CALLED_ACTION, new Set(Object.values(SKILL_AUDIT_ACTIONS))),
  );

  return {
    scope: "global",
    sampling_snapshot_at: samplingSnapshotAt,
    filters: { since, until, version, job_type: jobType },
    loaded_sections: loadedSectionsFor("details"),
    platform_api_summary: platformApiSummary,
    data_notes: malformedNote ? [malformedNote] : [],
  };
}

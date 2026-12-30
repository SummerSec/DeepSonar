/**
 * #1790：Hub 首轮（`user_task`）跨任务项目历史复用基线与「先查后派」指引。
 *
 * 安全与架构边界：
 * 1. 仅限普通 `hub_reason` 在 `trigger.kind === "user_task"` 首轮且非知识治理作业时生效；
 *    绝不注入 `verify_finding` / `verify` / `independent_review` / `report` / `goal_dispatcher` 等隔离或盲审作业。
 * 2. 只输出有界项目历史计数与授权工具指针，绝不把原始 Finding 正文、知识正文、共享资产文件名或凭据灌入初始提示词。
 * 3. 项目知识与共享资产计数严格取自本 Job 已冻结快照（并校验目录哈希与隔离模式），绝不突破冻结快照授权或暴露未授权目录。
 * 4. 历史 Finding 计数严格按当前 Job 的 `project_id` 查询并排除当前 `canvas_id`；查询异常记录告警后安全降级为 0，不阻断 Hub 启动。
 */

import type { SqlExecutor } from "./db-types.js";
import { readNonNegativeInt } from "./json-record.js";
import { canonical, sha256 } from "./domains/project-knowledge/types.js";
import { countFrozenJobSkillCatalog, type FrozenJobSkillCatalog } from "./job-skill-catalog.js";
import { countUnclassifiedSharedAssetEntries } from "./domains/shared-assets/job-selection.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const FORBIDDEN_JOB_TYPES = new Set([
  "verify_finding",
  "verify",
  "independent_review",
  "review",
  "report",
  "goal_dispatcher",
]);
const ASSET_FREE_ISOLATION_MODES = new Set([
  "knowledge_isolated",
  "trial_arm_asset_free",
  "system_asset_free",
  "independent_review",
]);

export type HubProjectReuseBaselineDb = SqlExecutor;

export interface HubProjectReuseCounts {
  readonly priorFindingsTotal: number;
  readonly priorConfirmedFindings: number;
  readonly priorRefutedOrFpFindings: number;
  readonly priorFindingCanvases: number;
  readonly projectMemoryCount: number;
  readonly projectSkillCount: number;
  readonly externalSkillSourceCount?: number;
  readonly externalSkillModuleCount?: number;
  readonly sharedAssetCandidateCount: number;
  readonly unclassifiedSharedAssetCount: number;
  readonly unclassifiedAgentSharedAssetCount: number;
}

export interface HubProjectReuseEligibilityInput {
  readonly jobType: string;
  readonly roleKind?: string | null;
  readonly triggerKind?: string | null;
  readonly projectId?: string | null;
  readonly hasKnowledgeAssignment?: boolean;
}

export interface HubProjectReuseSnapshotLike {
  readonly role_kind?: string | null;
  readonly knowledge_assignment?: unknown;
  readonly project_knowledge_catalog?: {
    readonly entries?: readonly { readonly kind?: string }[];
    readonly hash?: string;
  } | null;
  readonly job_skill_catalog?: FrozenJobSkillCatalog | null;
  readonly shared_assets?: readonly { readonly origin?: unknown; readonly classification?: unknown }[];
  readonly shared_assets_catalog_summary?: {
    readonly total_count: number;
    readonly unclassified_count: number;
    readonly unclassified_agent_count: number;
  } | null;
  readonly shared_assets_isolation_mode?: string | null;
  readonly shared_assets_policy?: {
    readonly isolation_mode?: string | null;
    readonly can_list_catalog?: boolean;
    readonly expose_prompt_hint?: boolean;
  } | null;
}

export interface LoadHubProjectReuseBaselineInput {
  readonly jobType: string;
  readonly roleKind?: string | null;
  readonly triggerKind?: string | null;
  readonly projectId: string;
  readonly canvasId: string | null;
  readonly snapshot: HubProjectReuseSnapshotLike;
  readonly controlToolNames: readonly string[];
}

/** 判断当前 Job 是否允许注入 Hub 首轮跨任务复用基线（严格排除盲审、报告、治理与非首轮触发）。 */
export function isEligibleForHubProjectReuseBaseline(input: HubProjectReuseEligibilityInput): boolean {
  if (input.hasKnowledgeAssignment) return false;
  if (input.triggerKind !== "user_task") return false;
  const normalizedType = input.jobType.trim().toLowerCase();
  if (FORBIDDEN_JOB_TYPES.has(normalizedType)) return false;
  if (normalizedType !== "hub_reason" && input.roleKind !== "hub") return false;
  if (!input.projectId || !UUID_RE.test(input.projectId.trim())) return false;
  return true;
}

/** 从本 Job 已冻结快照中提取已授权的项目知识、外部 Skill 计数与共享资产候选计数（不读取快照外数据）。 */
export function extractFrozenHubReuseCounts(
  snapshot: HubProjectReuseSnapshotLike,
  controlToolNames: readonly string[],
  projectId?: string,
): Pick<
  HubProjectReuseCounts,
  | "projectMemoryCount"
  | "projectSkillCount"
  | "externalSkillSourceCount"
  | "externalSkillModuleCount"
  | "sharedAssetCandidateCount"
  | "unclassifiedSharedAssetCount"
  | "unclassifiedAgentSharedAssetCount"
> {
  const hasSkillDiscovery =
    controlToolNames.includes("search_skills") || controlToolNames.includes("list_available_skills");
  let projectMemoryCount = 0;
  let projectSkillCount = 0;
  const catalog = snapshot.project_knowledge_catalog;
  if (
    !snapshot.knowledge_assignment
    && catalog
    && Array.isArray(catalog.entries)
    && catalog.entries.length > 0
    && catalog.hash === sha256(canonical(catalog.entries))
  ) {
    if (controlToolNames.includes("search_project_knowledge")) {
      projectMemoryCount = catalog.entries.filter((entry) => entry.kind === "memory").length;
    }
    if (hasSkillDiscovery) {
      projectSkillCount = catalog.entries.filter((entry) => entry.kind === "skill").length;
    }
  }

  const externalCatalog = !snapshot.knowledge_assignment && hasSkillDiscovery
    ? countFrozenJobSkillCatalog(snapshot.job_skill_catalog, projectId)
    : { sourceCount: 0, moduleCount: 0 };

  let sharedAssetCandidateCount = 0;
  let unclassifiedSharedAssetCount = 0;
  let unclassifiedAgentSharedAssetCount = 0;
  const policy = snapshot.shared_assets_policy;
  const isoMode = policy?.isolation_mode ?? snapshot.shared_assets_isolation_mode ?? "catalog_readonly";
  const canListAssets =
    !snapshot.knowledge_assignment
    && !ASSET_FREE_ISOLATION_MODES.has(isoMode)
    && controlToolNames.includes("list_shared_assets")
    && (policy ? (policy.can_list_catalog !== false && policy.expose_prompt_hint !== false) : true);
  if (canListAssets) {
    if (snapshot.shared_assets_catalog_summary) {
      sharedAssetCandidateCount = snapshot.shared_assets_catalog_summary.total_count;
      unclassifiedSharedAssetCount = snapshot.shared_assets_catalog_summary.unclassified_count;
      unclassifiedAgentSharedAssetCount = snapshot.shared_assets_catalog_summary.unclassified_agent_count;
    } else if (Array.isArray(snapshot.shared_assets)) {
      const validEntries = snapshot.shared_assets.filter(
        (item): item is { readonly origin?: unknown; readonly classification?: unknown } =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
      );
      sharedAssetCandidateCount = validEntries.length;
      const unclassified = countUnclassifiedSharedAssetEntries(validEntries);
      unclassifiedSharedAssetCount = unclassified.total;
      unclassifiedAgentSharedAssetCount = unclassified.agent;
    }
  }

  return {
    projectMemoryCount,
    projectSkillCount,
    externalSkillSourceCount: externalCatalog.sourceCount,
    externalSkillModuleCount: externalCatalog.moduleCount,
    sharedAssetCandidateCount,
    unclassifiedSharedAssetCount,
    unclassifiedAgentSharedAssetCount,
  };
}

/** 根据有界历史计数与本 Job 实际获准工具，构造首轮「先查后派」指引；全零或无授权工具时返回空串。 */
export function buildHubProjectReuseBaselinePrompt(
  counts: HubProjectReuseCounts,
  controlToolNames: readonly string[],
): string {
  const hasGraphQuery = controlToolNames.includes("graph_query");
  const hasSearchKnowledge = controlToolNames.includes("search_project_knowledge");
  const hasReadKnowledge = controlToolNames.includes("read_project_knowledge");
  const hasSearchSkills = controlToolNames.includes("search_skills");
  const hasListSkills = controlToolNames.includes("list_available_skills");
  const hasSkillDiscovery = hasSearchSkills || hasListSkills;
  const hasPullSkill = controlToolNames.includes("pull_skill");
  const hasListSharedAssets = controlToolNames.includes("list_shared_assets");

  const priorFindingsTotal = hasGraphQuery ? readNonNegativeInt(counts.priorFindingsTotal) : 0;
  const priorConfirmedFindings = hasGraphQuery ? Math.min(priorFindingsTotal, readNonNegativeInt(counts.priorConfirmedFindings)) : 0;
  const priorRefutedOrFpFindings = hasGraphQuery ? Math.min(priorFindingsTotal, readNonNegativeInt(counts.priorRefutedOrFpFindings)) : 0;
  const priorFindingCanvases = hasGraphQuery ? readNonNegativeInt(counts.priorFindingCanvases) : 0;
  const projectMemoryCount = hasSearchKnowledge ? readNonNegativeInt(counts.projectMemoryCount) : 0;
  const projectSkillCount = hasSkillDiscovery ? readNonNegativeInt(counts.projectSkillCount) : 0;
  const externalSkillSourceCount = hasSkillDiscovery ? readNonNegativeInt(counts.externalSkillSourceCount) : 0;
  const externalSkillModuleCount = hasSkillDiscovery ? readNonNegativeInt(counts.externalSkillModuleCount) : 0;
  const hasExternalSkills = externalSkillSourceCount > 0 && externalSkillModuleCount > 0;
  const sharedAssetCandidateCount = hasListSharedAssets ? readNonNegativeInt(counts.sharedAssetCandidateCount) : 0;
  const unclassifiedSharedAssetCount = hasListSharedAssets
    ? Math.min(sharedAssetCandidateCount, readNonNegativeInt(counts.unclassifiedSharedAssetCount))
    : 0;
  const unclassifiedAgentSharedAssetCount = hasListSharedAssets
    ? Math.min(unclassifiedSharedAssetCount, readNonNegativeInt(counts.unclassifiedAgentSharedAssetCount))
    : 0;

  const hasProjectHistory =
    priorFindingsTotal > 0
    || projectMemoryCount > 0
    || projectSkillCount > 0
    || sharedAssetCandidateCount > 0;

  if (!hasProjectHistory && !hasExternalSkills) {
    return "";
  }

  if (!hasProjectHistory && hasExternalSkills) {
    const skillTools = [
      hasSearchSkills ? "search_skills" : "",
      hasListSkills ? "list_available_skills" : "",
    ].filter(Boolean).join(" / ");
    const pullClause = hasPullSkill
      ? "，先查看返回条目的 description 判断是否适用，确认适用再用返回的 selector 与 content_hash 调用 pull_skill 拉取；不适用则跳过"
      : "，先查看返回条目的 description 判断是否适用，适用时可在 Worker prompt 中写明任务场景由 Worker 自主拉取";
    return `\n\n## 可用外部 Skill 目录（按需路由）\n本 Job 冻结目录含外部 Skill 源 ${externalSkillSourceCount} 个（共 ${externalSkillModuleCount} 个冻结模块）；当前画布无跨任务项目历史积累。\n1. 先查看内置 deepsonar-skill-discovery 的可用 Skill slug 列表；需要专用方法时调用 ${skillTools}${pullClause}。\n2. 派发 Worker 时只写清本轮任务目标与范围，由 Worker 按需查看 description 后决定是否拉取适用 Skill。\n边界约束：Skill 仅作工作方法参考，不能替代当前目标版本的实测证据，也不得突破冻结权限隔离。`;
  }

  const summaryParts: string[] = [];
  if (priorFindingsTotal > 0) {
    const detailBits: string[] = [];
    if (priorFindingCanvases > 0) detailBits.push(`跨 ${priorFindingCanvases} 个历史任务`);
    if (priorConfirmedFindings > 0) detailBits.push(`已确认 ${priorConfirmedFindings} 条`);
    if (priorRefutedOrFpFindings > 0) detailBits.push(`已排除/误报 ${priorRefutedOrFpFindings} 条`);
    summaryParts.push(`历史 Finding ${priorFindingsTotal} 条${detailBits.length > 0 ? `（${detailBits.join("，")}）` : ""}`);
  }
  if (projectMemoryCount > 0 || projectSkillCount > 0 || hasExternalSkills) {
    const kBits: string[] = [];
    if (projectMemoryCount > 0) kBits.push(`项目 Memory ${projectMemoryCount} 条`);
    if (projectSkillCount > 0) kBits.push(`项目 Skill ${projectSkillCount} 条`);
    if (hasExternalSkills) kBits.push(`外部 Skill 源 ${externalSkillSourceCount} 个（共 ${externalSkillModuleCount} 个冻结模块）`);
    summaryParts.push(`当前冻结知识目录含 ${kBits.join("、")}`);
  }
  if (sharedAssetCandidateCount > 0) {
    const assetDetail = unclassifiedSharedAssetCount > 0
      ? `（其中 ${unclassifiedSharedAssetCount} 个暂无结构化分类${unclassifiedAgentSharedAssetCount > 0 ? `，含 ${unclassifiedAgentSharedAssetCount} 个历史 Agent 产出资产` : ""}）`
      : "";
    summaryParts.push(`授权共享资产候选 ${sharedAssetCandidateCount} 个${assetDetail}`);
  }

  const steps: string[] = [];
  if (projectMemoryCount > 0) {
    const readClause = hasReadKnowledge
      ? "，对高相关条目复制返回中的 item_id→item_ref、version、hash→expected_hash 调用 read_project_knowledge 读取正文"
      : "";
    steps.push(
      `先浏览项目知识目录：调用 search_project_knowledge({})（省略 query 可分页浏览全部标题与摘要，或传空格分隔的中英文多词 query 按词项相关性检索）${readClause}。`,
    );
  }
  if (projectSkillCount > 0 || hasExternalSkills) {
    const skillTools = [
      hasSearchSkills ? "search_skills" : "",
      hasListSkills ? "list_available_skills" : "",
    ].filter(Boolean).join(" / ");
    const pullClause = hasPullSkill
      ? "，先查看返回条目的 description 判断是否适用，确认适用再用返回的 selector 与 content_hash 调用 pull_skill 拉取；不适用则跳过"
      : "，先查看返回条目的 description 判断是否适用，适用时可将方法线索写入 Worker prompt 由 Worker 自主拉取";
    steps.push(`按需检索可用 Skill 目录：调用 ${skillTools}${pullClause}。`);
  }
  if (priorFindingsTotal > 0) {
    steps.push(
      `先查项目历史 Finding：调用 graph_query({kind:"findings", scope:"project"})（可按需传 query/location/limit）掌握既往已确认与已排除问题，避免重复基础测绘或重复上报；需核对单条历史原语细节时按需调用 graph_query({kind:"finding_detail", scope:"project", finding_id:"<uuid>"})；跨画布 Finding 不进入当前画布 referable_ids。`,
    );
  }
  if (sharedAssetCandidateCount > 0) {
    const filterWarning = unclassifiedSharedAssetCount > 0
      ? "（存在未分类历史资产，切勿先用 domains/kinds/platforms 精确过滤以免筛空）"
      : "";
    steps.push(
      `按需查授权共享资产目录：调用 list_shared_assets({}) 无过滤分页浏览，或传多词 query / prefer.keywords 按关键词检索${filterWarning}；Hub 仅查目录元数据，不直接拉取原件。`,
    );
  }
  steps.push(
    "再派发 Worker：在每个 Worker prompt 中明确写清已查到的历史覆盖边界、已排除线索与可复用的项目知识/共享资产线索，要求 Worker 在既有基础上增量推进，不要从零重复测绘。",
  );

  const numbered = steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  return `\n\n## 项目历史复用基线（先查后派）\n当前画布虽然刚启动，但本项目已有跨任务历史积累：${summaryParts.join("；")}。\n派发首批 Worker 前，请先按以下顺序检索并复用既有项目基线：\n${numbered}\n边界约束：历史知识、共享资产与历史 Finding 仅作去重与范围参考，不能替代当前目标版本的实测证据；不得突破冻结权限隔离，也不得将历史结论或 maker 自述带入 verify_finding / independent_review 盲审范围。`;
}

/** 读取跨任务历史 Finding 计数并与冻结快照知识/资产计数合并，构造 Hub 首轮复用指引。 */
export async function loadHubProjectReuseBaselinePrompt(
  db: HubProjectReuseBaselineDb,
  input: LoadHubProjectReuseBaselineInput,
): Promise<string> {
  if (
    !isEligibleForHubProjectReuseBaseline({
      jobType: input.jobType,
      roleKind: input.roleKind ?? input.snapshot.role_kind,
      triggerKind: input.triggerKind,
      projectId: input.projectId,
      hasKnowledgeAssignment: Boolean(input.snapshot.knowledge_assignment),
    })
  ) {
    return "";
  }

  const frozenCounts = extractFrozenHubReuseCounts(input.snapshot, input.controlToolNames, input.projectId);
  let priorFindingsTotal = 0;
  let priorConfirmedFindings = 0;
  let priorRefutedOrFpFindings = 0;
  let priorFindingCanvases = 0;

  if (input.controlToolNames.includes("graph_query")) {
    try {
      const [row] = await db<Array<{
        total: number;
        confirmed: number;
        refuted_or_fp: number;
        prior_canvases: number;
      }>>`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE f.verify_status = 'confirmed')::int AS confirmed,
          COUNT(*) FILTER (
            WHERE f.verify_status IN ('refuted', 'false_positive')
               OR f.disposition = 'rejected_fp'
          )::int AS refuted_or_fp,
          COUNT(DISTINCT j.canvas_id)::int AS prior_canvases
        FROM findings f
        JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
        JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
        WHERE f.project_id = ${input.projectId}::uuid
          AND j.canvas_id IS DISTINCT FROM ${input.canvasId}`;
      priorFindingsTotal = readNonNegativeInt(row?.total);
      priorConfirmedFindings = readNonNegativeInt(row?.confirmed);
      priorRefutedOrFpFindings = readNonNegativeInt(row?.refuted_or_fp);
      priorFindingCanvases = readNonNegativeInt(row?.prior_canvases);
    } catch (error) {
      console.warn("[hub-project-reuse-baseline] failed to count prior project findings", {
        projectId: input.projectId,
        canvasId: input.canvasId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return buildHubProjectReuseBaselinePrompt(
    {
      priorFindingsTotal,
      priorConfirmedFindings,
      priorRefutedOrFpFindings,
      priorFindingCanvases,
      ...frozenCounts,
    },
    input.controlToolNames,
  );
}

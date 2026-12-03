/**
 * 项目知识按版本自动下架、宽限期、引用保护与恢复支持（#1321）。
 *
 * 设计红线：
 * - 全局阈值只读 `global_settings.rules_json`，不接受项目级覆盖；
 * - 润色（只改标题/关键词，正文与附件逐字未变）不清空负评与闲置起算点；正文或附件任何变化（含缩进/空白）开启新一轮版本评价；
 * - 建议下架（`negative_distinct_tasks`）与可触发自动下架的已确认采用负评（`confirmed_negative_distinct_tasks`）分离；
 * - 并发修订优先于旧版本下架：事务内重验 `status='active'` 与 `active_version_id` 所属润色队列；
 * - 下架只改状态（`status='retired'` + `retired_reason`）并写持久审计，绝不发起模型任务、
 *   绝不物理删除历史版本/反馈/审计/授权/冻结快照/共享字节。
 */
import { recordDurableSystemAudit } from "../../audit.js";
import {
  computeGraceWindow,
  knowledgeEligibility,
  mergeRetirementRules,
  resolveRetirementPolicy,
  type Eligibility,
  type GraceWindow,
  type RetirementPolicy,
} from "./eligibility.js";
import type { KnowledgeDb } from "./types.js";

export const AUTO_RETIRED_NEGATIVE_REASON = "auto_retired_negative_feedback";
export const AUTO_RETIRED_IDLE_REASON = "auto_retired_idle";
export const USER_ARCHIVED_REASON = "archived_by_user";

export const AUTO_RETIRED_REASONS = new Set<string>([
  AUTO_RETIRED_NEGATIVE_REASON,
  AUTO_RETIRED_IDLE_REASON,
]);
export const RESTORABLE_RETIRED_REASONS = new Set<string>([
  USER_ARCHIVED_REASON,
  AUTO_RETIRED_NEGATIVE_REASON,
  AUTO_RETIRED_IDLE_REASON,
]);

export const KNOWLEDGE_AUDIT_VERSION_POLISH = "project_knowledge.version_polish";
export const KNOWLEDGE_AUDIT_AUTO_RETIRED = "project_knowledge.auto_retired";
export const KNOWLEDGE_AUDIT_RESTORED = "project_knowledge.restored";

export interface PolishCohort {
  versionIds: string[];
  cohortCreatedAt: Date | null;
}

export interface ProtectedReferenceCounts {
  audit_logs: number;
  usages: number;
  grants: number;
  proposals: number;
  work_assignments: number;
  historic_job_snapshots: number;
  shared_blobs: number;
}

export interface KnowledgeRetirementProtection {
  status: string;
  retired_reason: string | null;
  grace: GraceWindow | null;
  restorable: boolean;
  restore_block_reason: string | null;
  physical_purge_allowed: false;
  deletion_enabled: false;
  protected_references: ProtectedReferenceCounts;
  purge_block_reasons: string[];
}

export interface AutoRetireFeedbackResult {
  auto_retired: boolean;
  retired_reason?: string;
  grace_until?: string;
}

export interface AutoRetireSweepResult {
  scanned: number;
  retired_negative: number;
  retired_idle: number;
  retired_item_ids: string[];
  /** 下一轮扫描游标（`id` 主键键集分页）；到达末尾后归零为 `null` 并从头继续。 */
  next_cursor: string | null;
}

const sweepCursorByScope = new Map<string, string | null>();

/** 仅供测试重置自动下架周期扫描游标。 */
export function resetKnowledgeRetirementSweepCursorForTests(): void {
  sweepCursorByScope.clear();
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * #1321：阈值允许按项目覆盖默认值（`projects.config_json.knowledge_retirement`），
 * 缺省回退 `global_settings.rules_json`；两层都只认 `resolveBoundedInt` 白名单键。
 */
export async function readRetirementPolicyForProject(
  db: KnowledgeDb,
  projectId: string,
  now: Date = new Date(),
): Promise<RetirementPolicy> {
  const [globalRow] = await db<Array<{ rules_json: Record<string, unknown> | null }>>`
    SELECT rules_json FROM global_settings WHERE id = 'global'`;
  const [projectRow] = await db<Array<{ config_json: unknown }>>`
    SELECT config_json FROM projects WHERE id = ${projectId}`;
  return resolveRetirementPolicy(mergeRetirementRules(globalRow?.rules_json, projectRow?.config_json), now);
}

export async function readGlobalRetirementPolicy(db: KnowledgeDb, now: Date = new Date()): Promise<RetirementPolicy> {
  const [row] = await db<Array<{ rules_json: Record<string, unknown> | null }>>`
    SELECT rules_json FROM global_settings WHERE id = 'global'`;
  return resolveRetirementPolicy(row?.rules_json, now);
}

/** 记录一次「仅润色」版本审计，供资格统计与自动下架沿用上一版的负评和闲置起算点。 */
export async function recordVersionPolishAudit(
  tx: KnowledgeDb,
  input: { projectId: string; itemId: string; baseVersionId: string; newVersionId: string; actorId: string },
): Promise<void> {
  await recordDurableSystemAudit({
    action: KNOWLEDGE_AUDIT_VERSION_POLISH,
    projectId: input.projectId,
    resourceType: "project_knowledge_version",
    resourceId: input.newVersionId,
    actorId: input.actorId,
    after: {
      item_id: input.itemId,
      base_version_id: input.baseVersionId,
      version_id: input.newVersionId,
      kind: "polish",
    },
  }, tx);
}

/**
 * 批量解析一组版本各自的润色队列（从最新版本向前回溯连续 `version_polish` 审计链）。
 * 没有润色记录时队列仅含 `[versionId]`，完全兼容历史与合成夹具。
 */
export async function resolveVersionPolishCohorts(
  db: KnowledgeDb,
  projectId: string,
  versionIds: readonly string[],
): Promise<Map<string, PolishCohort>> {
  const uniqueIds = [...new Set(versionIds)];
  const out = new Map<string, PolishCohort>();
  if (!uniqueIds.length) return out;

  const polishRows = await db<Array<{ version_id: string; base_version_id: string }>>`
    SELECT resource_id AS version_id, after_json->>'base_version_id' AS base_version_id
    FROM audit_logs
    WHERE project_id = ${projectId}
      AND action = ${KNOWLEDGE_AUDIT_VERSION_POLISH}
      AND resource_type = 'project_knowledge_version'
      AND resource_id IS NOT NULL`;
  const parentByVersion = new Map<string, string>();
  for (const row of polishRows) {
    const child = String(row.version_id ?? "");
    const parent = String(row.base_version_id ?? "");
    if (UUID_PATTERN.test(child) && UUID_PATTERN.test(parent) && child !== parent) {
      parentByVersion.set(child, parent);
    }
  }

  const memberIds = new Set<string>();
  const chains = new Map<string, string[]>();
  for (const head of uniqueIds) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: string | undefined = head;
    while (cur && !seen.has(cur) && chain.length < 64) {
      seen.add(cur);
      chain.push(cur);
      memberIds.add(cur);
      cur = parentByVersion.get(cur);
    }
    chains.set(head, chain);
  }

  const allIds = [...memberIds];
  const versionRows = await db<Array<{ id: string; created_at: Date }>>`
    SELECT id, created_at FROM project_knowledge_versions
    WHERE project_id = ${projectId} AND id = ANY(${allIds}::uuid[])`;
  const createdMap = new Map<string, Date>(versionRows.map((row) => [String(row.id), new Date(row.created_at)]));

  for (const [head, chain] of chains) {
    let earliest: Date | null = null;
    for (const id of chain) {
      const created = createdMap.get(id);
      if (created && (!earliest || created.getTime() < earliest.getTime())) earliest = created;
    }
    out.set(head, { versionIds: chain, cohortCreatedAt: earliest });
  }
  return out;
}

/** 读取某个润色队列最近一次受管恢复时间；恢复后旧负评与旧闲置不再立刻重复触发自动下架。 */
export async function readRestoredAtByCohort(
  db: KnowledgeDb,
  projectId: string,
  cohorts: ReadonlyMap<string, PolishCohort>,
): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  const allVersionIds = [...new Set([...cohorts.values()].flatMap((c) => c.versionIds))];
  if (!allVersionIds.length) return out;
  const rows = await db<Array<{ version_id: string; restored_at: Date }>>`
    SELECT after_json->>'active_version_id' AS version_id, max(at) AS restored_at
    FROM audit_logs
    WHERE project_id = ${projectId}
      AND action = ${KNOWLEDGE_AUDIT_RESTORED}
      AND resource_type = 'project_knowledge_item'
      AND (after_json->>'active_version_id') = ANY(${allVersionIds}::text[])
    GROUP BY after_json->>'active_version_id'`;
  const byVersion = new Map<string, Date>(rows.map((row) => [String(row.version_id), new Date(row.restored_at)]));
  for (const [head, cohort] of cohorts) {
    let latest: Date | null = null;
    for (const id of cohort.versionIds) {
      const at = byVersion.get(id);
      if (at && (!latest || at.getTime() > latest.getTime())) latest = at;
    }
    if (latest) out.set(head, latest);
  }
  return out;
}

/**
 * #1321：统一按版本（含润色队列与全局策略）计算只读资格统计，供列表、详情与自动下架共用。
 */
export async function readVersionEligibilityMap(
  db: KnowledgeDb,
  projectId: string,
  versionIds: readonly string[],
  options: { now?: Date; policy?: RetirementPolicy } = {},
): Promise<{ policy: RetirementPolicy; eligibility: Map<string, Eligibility>; cohorts: Map<string, PolishCohort> }> {
  const now = options.now ?? new Date();
  const policy = options.policy ?? await readRetirementPolicyForProject(db, projectId, now);
  const eligibility = new Map<string, Eligibility>();
  const uniqueIds = [...new Set(versionIds)];
  if (!uniqueIds.length) return { policy, eligibility, cohorts: new Map() };

  const cohorts = await resolveVersionPolishCohorts(db, projectId, uniqueIds);
  const restoredAtMap = await readRestoredAtByCohort(db, projectId, cohorts);
  const allCohortVersionIds = [...new Set([...cohorts.values()].flatMap((c) => c.versionIds))];

  // 逐行读出该批队列的反馈聚合所需最小投影，再按队列合并（确保跨润色版本的同一根任务依然只计 1 票）。
  // 区分两类计数：
  // - negative_distinct_tasks：建议下架的独立根任务数（failure + next_action=retire + 非空原因 + 可核实时间）；
  // - confirmed_negative_distinct_tasks：显式确认采用（adopted=true）且带至少一条证据的负评独立根任务数，
  //   只有后者可以触发自动下架。
  const rows = await db<Array<{
    version_id: string;
    root_job_id: string;
    outcome: string | null;
    next_action: string | null;
    has_reason: boolean;
    adopted_confirmed: boolean;
    has_evidence: boolean;
    recorded_at: Date | null;
    usage_created_at: Date;
    has_feedback: boolean;
  }>>`
    SELECT u.version_id,
           COALESCE(j.budget_owner_job_id, u.job_id) AS root_job_id,
           u.feedback_json->>'outcome' AS outcome,
           u.feedback_json->>'next_action' AS next_action,
           COALESCE(btrim(u.feedback_json->>'reason'), '') <> '' AS has_reason,
           (u.feedback_json->'adopted' = 'true'::jsonb) AS adopted_confirmed,
           -- #1321：历史异常 feedback_json（标量、或 evidence_refs 非数组）不得让整条查询报错，
           -- 用 CASE 守卫而不是靠 AND 的求值顺序。
           jsonb_array_length(CASE WHEN jsonb_typeof(u.feedback_json->'evidence_refs') = 'array'
             THEN u.feedback_json->'evidence_refs' ELSE '[]'::jsonb END) > 0 AS has_evidence,
           CASE WHEN u.feedback_json->>'recorded_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                 AND pg_input_is_valid(u.feedback_json->>'recorded_at', 'timestamptz')
                THEN (u.feedback_json->>'recorded_at')::timestamptz
                ELSE NULL END AS recorded_at,
           u.created_at AS usage_created_at,
           (u.feedback_json IS NOT NULL) AS has_feedback
    FROM project_knowledge_usages u
    JOIN jobs j ON j.id = u.job_id AND j.project_id = u.project_id
    WHERE u.project_id = ${projectId}
      AND u.owner_project_id = ${projectId}
      AND u.version_id = ANY(${allCohortVersionIds}::uuid[])`;

  const rowsByVersion = new Map<string, Array<(typeof rows)[number]>>();
  for (const row of rows) {
    const key = String(row.version_id);
    const list = rowsByVersion.get(key);
    if (list) list.push(row);
    else rowsByVersion.set(key, [row]);
  }

  for (const head of uniqueIds) {
    const cohort = cohorts.get(head) ?? { versionIds: [head], cohortCreatedAt: null };
    const restoredAt = restoredAtMap.get(head) ?? null;
    const negativeRoots = new Set<string>();
    const confirmedNegativeRoots = new Set<string>();
    let lastSuccessAt: Date | null = null;
    // #1321 评审 r9：闲置只看「确认采用」的反馈——同一 next_action=revise，
    // 确认采用过该精确版本的算最近用过，只读/未确认采用的建议修订不算。
    // 采用证据取 `feedback_json.adopted = true`（与下架票的 confirmed 计数同源）。
    let lastUseAt: Date | null = null;
    let hasFeedback = false;

    for (const memberId of cohort.versionIds) {
      for (const row of rowsByVersion.get(memberId) ?? []) {
        if (row.has_feedback) hasFeedback = true;
        // 只用「确认采用且有可核验依据」的反馈记录时间：纯阅读不算（r5），
        // 未确认采用的建议修订不算（r9），孤立 adopted=true 也不算（r10 要求可核验依据）。
        if (row.adopted_confirmed && row.has_evidence && row.recorded_at) {
          const ts = new Date(row.recorded_at);
          if (!lastUseAt || ts.getTime() > lastUseAt.getTime()) lastUseAt = ts;
        }
        if (row.outcome === "success" && row.recorded_at) {
          const ts = new Date(row.recorded_at);
          if (!lastSuccessAt || ts.getTime() > lastSuccessAt.getTime()) lastSuccessAt = ts;
        }
        // 评审 r1：评价时间不可核实的旧记录不得用阅读时间补票。
        // 没有 recorded_at 就无法证明该判定发生在恢复/启用之后，一律不计入下架票。
        if (row.outcome === "failure" && row.next_action === "retire" && row.has_reason && row.recorded_at) {
          const voteTime = new Date(row.recorded_at);
          if (!restoredAt || voteTime.getTime() > restoredAt.getTime()) {
            const rootId = String(row.root_job_id);
            negativeRoots.add(rootId);
            if (row.adopted_confirmed && row.has_evidence) {
              confirmedNegativeRoots.add(rootId);
            }
          }
        }
      }
    }

    eligibility.set(head, knowledgeEligibility({
      negativeDistinctTasks: negativeRoots.size,
      confirmedNegativeDistinctTasks: confirmedNegativeRoots.size,
      versionCreatedAt: cohort.cohortCreatedAt,
      lastSuccessAt,
      lastUseAt,
      hasFeedback,
      effectiveAt: policy.effectiveAt,
      idleDaysThreshold: policy.idleDaysThreshold,
      restoredAt,
      now,
    }));
  }

  return { policy, eligibility, cohorts };
}

/**
 * 反馈写入事务内的实时负评自动下架判定。
 * 调用方已按 `usages -> versions -> items (FOR UPDATE)` 锁好当前条目。
 * 若并发修订已经切到实质新版本 v2（不在反馈版本的润色队列内），绝不下架 v2。
 */
export async function autoRetireAfterNegativeFeedback(
  tx: KnowledgeDb,
  input: { projectId: string; usageVersionId: string; jobId: string; usageRef: string; now?: Date },
): Promise<AutoRetireFeedbackResult> {
  const now = input.now ?? new Date();
  const [item] = await tx<Array<{ id: string; status: string; active_version_id: string | null }>>`
    SELECT i.id, i.status, i.active_version_id
    FROM project_knowledge_versions v
    JOIN project_knowledge_items i ON i.id = v.item_id AND i.project_id = v.project_id
    WHERE v.project_id = ${input.projectId} AND v.id = ${input.usageVersionId}`;
  if (!item || item.status !== "active" || !item.active_version_id) return { auto_retired: false };
  const activeVersionId = String(item.active_version_id);

  const { policy, eligibility, cohorts } = await readVersionEligibilityMap(tx, input.projectId, [activeVersionId], { now });
  const cohort = cohorts.get(activeVersionId);
  // 关键并发保护：只有当前 active 版本仍是该反馈版本（或其后续润色版本）时才触发下架。
  if (!cohort || !cohort.versionIds.includes(input.usageVersionId)) return { auto_retired: false };

  const stats = eligibility.get(activeVersionId);
  if (!stats || stats.confirmed_negative_distinct_tasks < policy.negativeTasksThreshold) return { auto_retired: false };

  const [updated] = await tx<Array<{ id: string; updated_at: Date }>>`
    UPDATE project_knowledge_items
    SET status = 'retired',
        retired_reason = ${AUTO_RETIRED_NEGATIVE_REASON},
        generation = generation + 1,
        updated_at = now()
    WHERE project_id = ${input.projectId}
      AND id = ${item.id}
      AND status = 'active'
      AND active_version_id = ${activeVersionId}
    RETURNING id, updated_at`;
  if (!updated) return { auto_retired: false };

  const retiredAt = new Date(updated.updated_at);
  const grace = computeGraceWindow(retiredAt, policy.graceDays, now);
  await recordDurableSystemAudit({
    action: KNOWLEDGE_AUDIT_AUTO_RETIRED,
    projectId: input.projectId,
    resourceType: "project_knowledge_item",
    resourceId: String(item.id),
    actorId: "scheduler:knowledge-auto-retire",
    before: { status: "active", active_version_id: activeVersionId },
    after: {
      status: "retired",
      retired_reason: AUTO_RETIRED_NEGATIVE_REASON,
      active_version_id: activeVersionId,
      cohort_version_ids: cohort.versionIds,
      negative_distinct_tasks: stats.negative_distinct_tasks,
      confirmed_negative_distinct_tasks: stats.confirmed_negative_distinct_tasks,
      threshold_negative_tasks: policy.negativeTasksThreshold,
      trigger_job_id: input.jobId,
      trigger_usage_ref: input.usageRef,
      retired_at: grace.retired_at,
      grace_days: grace.grace_days,
      grace_until: grace.grace_until,
    },
  }, tx);
  return {
    auto_retired: true,
    retired_reason: AUTO_RETIRED_NEGATIVE_REASON,
    grace_until: grace.grace_until,
  };
}

/**
 * 有界周期扫描：处理闲置到期（需已核实启用日）以及全局负评阈值下调后的自动下架。
 *
 * 按稳定主键 `id ASC` 推进键集游标（不改写任何条目的 `updated_at`），每次最多扫描 `limit` 条，
 * 扫到末尾后自动回到开头，确保跨项目任意数量活跃条目都在有限轮次内被覆盖，不会因前 `limit` 条
 * 长期不达标而饿死后面的条目。不启动任何模型 Job，不物理删除任何历史记录。
 */
export async function sweepKnowledgeAutoRetirements(
  db: KnowledgeDb,
  options: { projectId?: string; now?: Date; limit?: number; cursor?: string | null } = {},
): Promise<AutoRetireSweepResult> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const scopeKey = options.projectId ?? "__all__";
  const hasExplicitCursor = Object.prototype.hasOwnProperty.call(options, "cursor");
  const startCursor = hasExplicitCursor
    ? (options.cursor && UUID_PATTERN.test(options.cursor) ? options.cursor : null)
    : (sweepCursorByScope.get(scopeKey) ?? null);
  // 阈值不再在这里取全局策略：下面按项目分组后用 readRetirementPolicyForProject 解析（#1321 评审 r6）。

  let candidates = await db<Array<{ id: string; project_id: string; active_version_id: string }>>`
    SELECT id, project_id, active_version_id
    FROM project_knowledge_items
    WHERE status = 'active'
      AND active_version_id IS NOT NULL
      AND (${options.projectId ?? null}::uuid IS NULL OR project_id = ${options.projectId ?? null}::uuid)
      AND (${startCursor}::uuid IS NULL OR id > ${startCursor}::uuid)
    ORDER BY id ASC
    LIMIT ${limit + 1}`;

  // 若携带旧游标已越过最后一个活跃条目，则当轮直接回卷到开头扫描一次，避免空轮等待。
  if (candidates.length === 0 && startCursor !== null) {
    candidates = await db<Array<{ id: string; project_id: string; active_version_id: string }>>`
      SELECT id, project_id, active_version_id
      FROM project_knowledge_items
      WHERE status = 'active'
        AND active_version_id IS NOT NULL
        AND (${options.projectId ?? null}::uuid IS NULL OR project_id = ${options.projectId ?? null}::uuid)
      ORDER BY id ASC
      LIMIT ${limit + 1}`;
  }

  const hasMore = candidates.length > limit;
  const page = hasMore ? candidates.slice(0, limit) : candidates;
  const nextCursor = hasMore ? String(page[page.length - 1]!.id) : null;
  if (!hasExplicitCursor) {
    sweepCursorByScope.set(scopeKey, nextCursor);
  }

  const result: AutoRetireSweepResult = {
    scanned: page.length,
    retired_negative: 0,
    retired_idle: 0,
    retired_item_ids: [],
    next_cursor: nextCursor,
  };
  if (!page.length) return result;

  // 按项目分组预筛，只在真正达标的条目上开短事务拿行锁。
  const byProject = new Map<string, Array<{ id: string; active_version_id: string }>>();
  for (const row of page) {
    const pid = String(row.project_id);
    const list = byProject.get(pid);
    if (list) list.push({ id: String(row.id), active_version_id: String(row.active_version_id) });
    else byProject.set(pid, [{ id: String(row.id), active_version_id: String(row.active_version_id) }]);
  }

  for (const [projectId, items] of byProject) {
    // #1321 评审 r6：阈值按项目解析（项目可用 config_json.knowledge_retirement 覆盖全局默认），
    // 这里遮蔽外层全局 policy，使该项目的下架判定与其可读侧口径一致。
    const policy = await readRetirementPolicyForProject(db, projectId, now);
    const { eligibility } = await readVersionEligibilityMap(
      db,
      projectId,
      items.map((item) => item.active_version_id),
      { now, policy },
    );
    for (const item of items) {
      const pre = eligibility.get(item.active_version_id);
      if (!pre) continue;
      const preNegative = pre.confirmed_negative_distinct_tasks >= policy.negativeTasksThreshold;
      const preIdle = !policy.effectiveAt.provisional && pre.idle_status === "elapsed";
      if (!preNegative && !preIdle) continue;

      const outcome = await db.begin(async (txRaw) => {
        const tx = txRaw as unknown as KnowledgeDb;
        // 保持与撤销/编辑一致的锁顺序：先版本后条目，SKIP LOCKED 避开并发写入热争用。
        await tx`SELECT id FROM project_knowledge_versions
          WHERE project_id = ${projectId} AND id = ${item.active_version_id} FOR SHARE`;
        const [locked] = await tx<Array<{ id: string; status: string; active_version_id: string | null }>>`
          SELECT id, status, active_version_id
          FROM project_knowledge_items
          WHERE project_id = ${projectId} AND id = ${item.id}
          FOR UPDATE SKIP LOCKED`;
        if (!locked || locked.status !== "active" || String(locked.active_version_id ?? "") !== item.active_version_id) {
          return null;
        }
        const { eligibility: freshMap, cohorts } = await readVersionEligibilityMap(
          tx,
          projectId,
          [item.active_version_id],
          { now, policy },
        );
        const fresh = freshMap.get(item.active_version_id);
        if (!fresh) return null;
        const reason = fresh.confirmed_negative_distinct_tasks >= policy.negativeTasksThreshold
          ? AUTO_RETIRED_NEGATIVE_REASON
          : (!policy.effectiveAt.provisional && fresh.idle_status === "elapsed" ? AUTO_RETIRED_IDLE_REASON : null);
        if (!reason) return null;

        const [updated] = await tx<Array<{ id: string; updated_at: Date }>>`
          UPDATE project_knowledge_items
          SET status = 'retired',
              retired_reason = ${reason},
              generation = generation + 1,
              updated_at = now()
          WHERE project_id = ${projectId}
            AND id = ${item.id}
            AND status = 'active'
            AND active_version_id = ${item.active_version_id}
          RETURNING id, updated_at`;
        if (!updated) return null;

        const retiredAt = new Date(updated.updated_at);
        const grace = computeGraceWindow(retiredAt, policy.graceDays, now);
        await recordDurableSystemAudit({
          action: KNOWLEDGE_AUDIT_AUTO_RETIRED,
          projectId,
          resourceType: "project_knowledge_item",
          resourceId: item.id,
          actorId: "scheduler:knowledge-auto-retire",
          before: { status: "active", active_version_id: item.active_version_id },
          after: {
            status: "retired",
            retired_reason: reason,
            active_version_id: item.active_version_id,
            cohort_version_ids: cohorts.get(item.active_version_id)?.versionIds ?? [item.active_version_id],
            negative_distinct_tasks: fresh.negative_distinct_tasks,
            confirmed_negative_distinct_tasks: fresh.confirmed_negative_distinct_tasks,
            threshold_negative_tasks: policy.negativeTasksThreshold,
            idle_days: fresh.idle_days,
            idle_status: fresh.idle_status,
            threshold_idle_days: policy.idleDaysThreshold,
            retired_at: grace.retired_at,
            grace_days: grace.grace_days,
            grace_until: grace.grace_until,
          },
        }, tx);
        return reason;
      });

      if (outcome === AUTO_RETIRED_NEGATIVE_REASON) {
        result.retired_negative += 1;
        result.retired_item_ids.push(item.id);
      } else if (outcome === AUTO_RETIRED_IDLE_REASON) {
        result.retired_idle += 1;
        result.retired_item_ids.push(item.id);
      }
    }
  }
  return result;
}

/** 读取已下架条目的下架时间（优先可信自动下架审计，回退条目 updated_at）。 */
export async function readItemRetiredAt(
  db: KnowledgeDb,
  projectId: string,
  itemId: string,
  fallbackUpdatedAt: Date,
): Promise<Date> {
  const [auditRow] = await db<Array<{ created_at: Date }>>`
    SELECT at AS created_at FROM audit_logs
    WHERE project_id = ${projectId}
      AND resource_type = 'project_knowledge_item'
      AND resource_id = ${itemId}
      AND action IN (${KNOWLEDGE_AUDIT_AUTO_RETIRED}, 'project_knowledge.archive', 'project_knowledge.archived')
    ORDER BY at DESC
    LIMIT 1`;
  return auditRow?.created_at ? new Date(auditRow.created_at) : fallbackUpdatedAt;
}

/**
 * #1321：下架条目的宽限期、可恢复性与引用保护只读评估。
 * 明确分离「自动下架」与「物理清理」：默认 `deletion_enabled = false`，
 * 审计、反馈/使用证据、授权、治理提案/分配、历史冻结快照及共享字节永远受保护。
 */
export async function assessKnowledgeRetirementProtection(
  db: KnowledgeDb,
  projectId: string,
  itemId: string,
  options: { now?: Date } = {},
): Promise<KnowledgeRetirementProtection | null> {
  const now = options.now ?? new Date();
  const [item] = await db<Array<{
    id: string;
    status: string;
    retired_reason: string | null;
    active_version_id: string | null;
    updated_at: Date;
  }>>`
    SELECT id, status, retired_reason, active_version_id, updated_at
    FROM project_knowledge_items
    WHERE project_id = ${projectId} AND id = ${itemId}`;
  if (!item) return null;

  const policy = await readGlobalRetirementPolicy(db, now);
  const versions = await db<Array<{ id: string; content_sha256: string; revoked_at: Date | null }>>`
    SELECT id, content_sha256, revoked_at FROM project_knowledge_versions
    WHERE project_id = ${projectId} AND item_id = ${itemId}`;
  const versionIds = versions.map((v) => String(v.id));
  const hashes = [...new Set(versions.map((v) => String(v.content_sha256)))];
  const activeVersion = versions.find((v) => String(v.id) === String(item.active_version_id ?? ""));

  const [
    [auditCount],
    [usageCount],
    [grantCount],
    [proposalCount],
    [assignmentCount],
    [snapshotCount],
    [blobCount],
  ] = await Promise.all([
    db<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM audit_logs
      WHERE project_id = ${projectId}
        AND (resource_id = ${itemId} OR (resource_type = 'project_knowledge_version' AND resource_id = ANY(${versionIds}::text[])))`,
    versionIds.length
      ? db<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM project_knowledge_usages
          WHERE owner_project_id = ${projectId} AND version_id = ANY(${versionIds}::uuid[])`
      : Promise.resolve([{ n: 0 }]),
    db<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM project_knowledge_grants
      WHERE owner_project_id = ${projectId} AND item_id = ${itemId}`,
    versionIds.length
      ? db<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM project_knowledge_proposals
          WHERE project_id = ${projectId}
            AND (candidate_version_id = ANY(${versionIds}::uuid[])
              OR base_refs_json @> jsonb_build_array(jsonb_build_object('item_ref', ${itemId}::text)))`
      : db<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM project_knowledge_proposals
          WHERE project_id = ${projectId}
            AND base_refs_json @> jsonb_build_array(jsonb_build_object('item_ref', ${itemId}::text))`,
    versionIds.length
      ? db<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM project_knowledge_job_assignments
          WHERE project_id = ${projectId}
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(input_manifest_json) = 'array' THEN input_manifest_json ELSE '[]'::jsonb END
              ) elem
              WHERE elem->>'blob_hash' = ANY(${hashes}::text[])
            )`
      : Promise.resolve([{ n: 0 }]),
    db<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM jobs
      WHERE agent_snapshot_json->'project_knowledge_catalog'->'entries' @> jsonb_build_array(jsonb_build_object('item_id', ${itemId}::text))`,
    hashes.length
      ? db<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM shared_asset_blobs
          WHERE content_sha256 = ANY(${hashes}::text[])`
      : Promise.resolve([{ n: 0 }]),
  ]);

  const protected_references: ProtectedReferenceCounts = {
    audit_logs: Number(auditCount?.n ?? 0),
    usages: Number(usageCount?.n ?? 0),
    grants: Number(grantCount?.n ?? 0),
    proposals: Number(proposalCount?.n ?? 0),
    work_assignments: Number(assignmentCount?.n ?? 0),
    historic_job_snapshots: Number(snapshotCount?.n ?? 0),
    shared_blobs: Number(blobCount?.n ?? 0),
  };

  let grace: GraceWindow | null = null;
  let restorable = false;
  let restore_block_reason: string | null = null;
  if (item.status === "retired") {
    const retiredAt = await readItemRetiredAt(db, projectId, itemId, new Date(item.updated_at));
    grace = computeGraceWindow(retiredAt, policy.graceDays, now);
    if (!item.active_version_id || !activeVersion || activeVersion.revoked_at) {
      restore_block_reason = "active_version_unavailable_or_revoked";
    } else if (!item.retired_reason || !RESTORABLE_RETIRED_REASONS.has(item.retired_reason)) {
      restore_block_reason = "governance_retired_not_restorable";
    } else if (AUTO_RETIRED_REASONS.has(item.retired_reason) && !grace.in_grace_period) {
      restore_block_reason = "grace_period_expired";
    } else {
      restorable = true;
    }
  } else {
    restore_block_reason = item.status === "revoked" ? "revoked_not_restorable" : "item_not_retired";
  }

  const purge_block_reasons: string[] = ["physical_purge_disabled"];
  if (grace?.in_grace_period) purge_block_reasons.push("within_grace_period");
  if (protected_references.audit_logs > 0) purge_block_reasons.push("audit_logs_retained");
  if (protected_references.usages > 0) purge_block_reasons.push("usages_retained");
  if (protected_references.grants > 0) purge_block_reasons.push("grants_retained");
  if (protected_references.proposals > 0) purge_block_reasons.push("proposals_retained");
  if (protected_references.work_assignments > 0) purge_block_reasons.push("work_assignments_retained");
  if (protected_references.historic_job_snapshots > 0) purge_block_reasons.push("historic_job_snapshots_retained");
  if (protected_references.shared_blobs > 0) purge_block_reasons.push("shared_blobs_retained");

  return {
    status: item.status,
    retired_reason: item.retired_reason,
    grace,
    restorable,
    restore_block_reason,
    physical_purge_allowed: false,
    deletion_enabled: false,
    protected_references,
    purge_block_reasons,
  };
}

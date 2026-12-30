import type { PlatformOperationDefinition } from "./operations.js";

/**
 * 全部 Agent 控制面 HTTP 接口（`/control/v1/jobs/:jobId/*`）的统一 `note` 下一步动作生成器（#1774）。
 *
 * 设计边界：
 * 1. `note` 仅提供基于当前操作与返回状态的下一步操作建议，绝不扩大 Job 冻结权限，也不代替宿主门禁。
 * 2. 所有文案均从受信任的操作标识、授权清单与返回状态字段推导，绝不回显模型输入、路径原文或凭据。
 * 3. `accepted` / `persisted_deferred` 绝不表述为 Job 成功或外部效果已结算；`effect_pending` / `unknown`
 *    严禁引导换新 `Idempotency-Key` 自动重放。
 * 4. 4xx/5xx 含 `repair.next_action` 时直接复用该字段，保证 `note` 与 `repair.next_action` 单一真相一致。
 */

export interface AgentOperationNoteContext {
  operationId: string;
  statusCode: number;
  body: Record<string, unknown>;
  allowedOperationIds: readonly string[];
  jobType?: string | null;
  input?: unknown;
}

type OperationNoteBuilder = (ctx: AgentOperationNoteContext) => string;

function hasOp(ctx: Pick<AgentOperationNoteContext, "allowedOperationIds">, op: string): boolean {
  return ctx.allowedOperationIds.includes(op);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readRepairNextAction(body: Record<string, unknown>): string | null {
  const repair = asObject(body.repair);
  const next = repair?.next_action;
  return typeof next === "string" && next.trim().length > 0 ? next.trim() : null;
}

function doneHint(ctx: Pick<AgentOperationNoteContext, "allowedOperationIds">): string {
  return hasOp(ctx, "mark_job_done") ? "全部必要工作完成后调用 mark_job_done 结束当前 Job。" : "按当前授权继续完成任务。";
}

export function buildKnowledgeSearchNote(allowedOperationIds: readonly string[]): string {
  if (allowedOperationIds.includes("read_project_knowledge")) {
    return "检索仅返回知识目录摘要且不计为使用（可省略 query 分页浏览目录，或传空格分隔的中英文多词 query 按词项相关性检索）；按需复制返回条目的 item_id→item_ref、version、hash→expected_hash 调用 read_project_knowledge 读取正文后再决定是否采用。";
  }
  if (allowedOperationIds.includes("read_project_memory")) {
    return "检索仅返回知识目录摘要且不计为使用（可省略 query 分页浏览目录，或传空格分隔的中英文多词 query 按词项相关性检索）；按需复制返回条目的 item_id→item_ref、version、hash→expected_hash 调用 read_project_memory 读取正文后再决定是否采用。";
  }
  return "检索仅返回知识目录摘要且不计为使用；结合当前已授权信息继续执行任务。";
}

export function buildKnowledgeReadNote(allowedOperationIds: readonly string[], hasUsageRef = true): string {
  if (hasUsageRef && allowedOperationIds.includes("record_knowledge_feedback")) {
    return "按需应用本知识条目并继续任务；仅在本次 Attempt 实际采用且具备可核查 evidence_refs（直接复制 emit_fact 返回的 knowledge_source_refs 中 {kind,ref,content_hash}）时，携带返回的 usage_ref 调用 record_knowledge_feedback 提交评价（效果不明或无证据则跳过，缺评记为 unknown 且不阻塞完成）。";
  }
  return "按需阅读并结合当前任务继续执行；无需提交 record_knowledge_feedback 评价。";
}

export function buildSkillCatalogNote(
  allowedOperationIds: readonly string[],
  options?: { readonly total?: number },
): string {
  const hasPull = allowedOperationIds.includes("pull_skill");
  if (options?.total === 0) {
    if (!hasPull) {
      return "本次未命中可用 Skill 且当前未授权 pull_skill；继续当前编排或任务。";
    }
    const browseOps = [
      allowedOperationIds.includes("search_skills") ? "search_skills" : "",
      allowedOperationIds.includes("list_available_skills") ? "list_available_skills" : "",
    ].filter(Boolean).join(" / ");
    return `本次未命中可用 Skill（不计为使用）；可更换关键词调用 ${browseOps || "search_skills"}，无适用 Skill 则直接继续当前任务，不得猜测 selector 调用 pull_skill。`;
  }
  if (hasPull) {
    return "列表与检索仅返回 Skill 元数据与 description 且不计为使用；先核对返回条目的 description 判断是否适用当前任务，仅确认适用时再复制 selector 与 content_hash 调用 pull_skill 拉取 SKILL.md 与关联文件，不适用则跳过并继续当前任务。";
  }
  return "当前未授权 pull_skill，先核对返回条目的 description 仅作编排参考，继续当前任务。";
}

export function buildPullSkillNote(
  allowedOperationIds: readonly string[],
  hasUsageRef = true,
  options?: { readonly requiredSkillCount?: number },
): string {
  const requiredCount = options?.requiredSkillCount ?? 0;
  const requiredPrefix = requiredCount > 0 && allowedOperationIds.includes("pull_skill")
    ? `本 Skill 声明了 ${requiredCount} 个同源关联前置 Skill（见 required_skills，未自动拉取也不计入使用）；请先核对各条目 description，确认适用当前任务后再用其 selector 与 content_hash 调用 pull_skill 拉取。`
    : "";
  if (hasUsageRef && allowedOperationIds.includes("record_knowledge_feedback")) {
    return `${requiredPrefix}阅读拉取的 SKILL.md 与关联文件并按需应用；仅在本次 Attempt 实际采用且具备可核查 evidence_refs（直接复制 emit_fact 返回的 knowledge_source_refs 中 {kind,ref,content_hash}）时，携带返回的 usage_ref 调用 record_knowledge_feedback 提交评价（效果不明或无证据则跳过，缺评记为 unknown 且不阻塞完成）。`;
  }
  return `${requiredPrefix}阅读拉取的 SKILL.md 与关联文件并按需应用，继续当前任务。`;
}

function buildHubCatalogNextStep(ctx: AgentOperationNoteContext, subject: string): string {
  const targets = ["submit_hub_decision", "submit_plan"].filter((op) => hasOp(ctx, op));
  if (targets.length > 0) {
    return `已获取${subject}；结合任务需求选择参数后继续查询其余目录或提交 ${targets.join(" / ")}。`;
  }
  return `已获取${subject}；按当前授权继续执行任务。`;
}

export const AGENT_OPERATION_NEXT_ACTION_NOTES: Readonly<Record<string, OperationNoteBuilder>> = Object.freeze({
  submit_task_knowledge_suggestion: (ctx) =>
    `收尾知识建议已登记（仅记录建议，不创建后台工作也不改变业务结论）；${doneHint(ctx)}`,
  suggest_project_skills: (ctx) => {
    const steps: string[] = [];
    if (hasOp(ctx, "record_skill_choice")) steps.push("调用 record_skill_choice 登记选择或拒绝声明");
    if (hasOp(ctx, "pull_skill")) steps.push("调用 pull_skill 拉取需使用的 Skill 正文");
    return steps.length > 0
      ? `已返回条件匹配的候选 Skill 建议（未拉取正文也未证明生效）；按需${steps.join("，并")}。`
      : "已返回条件匹配的候选 Skill 建议（未拉取正文也未证明生效）；结合当前授权继续任务。";
  },
  record_skill_choice: (ctx) =>
    hasOp(ctx, "pull_skill")
      ? "Skill 选择声明已持久化（尚未拉取正文）；如需应用所选 Skill，复制 selector 与 content_hash 调用 pull_skill，否则继续任务。"
      : "Skill 选择声明已持久化；继续当前任务。",
  request_project_knowledge: (ctx) =>
    hasOp(ctx, "get_knowledge_receipt")
      ? `项目知识治理请求已冻结入队；保留回执供 get_knowledge_receipt 查询，${doneHint(ctx)}`
      : `项目知识治理请求已冻结入队；${doneHint(ctx)}`,
  search_project_knowledge: (ctx) => buildKnowledgeSearchNote(ctx.allowedOperationIds),
  read_project_knowledge: (ctx) => buildKnowledgeReadNote(ctx.allowedOperationIds, typeof ctx.body.usage_ref === "string"),
  read_project_memory: (ctx) => buildKnowledgeReadNote(ctx.allowedOperationIds, typeof ctx.body.usage_ref === "string"),
  read_knowledge_input: (ctx) => {
    const actions = ["propose_project_knowledge", "submit_knowledge_evaluation", "review_project_knowledge"].filter((op) => hasOp(ctx, op));
    return actions.length > 0
      ? `已读取冻结治理输入清单；严格基于清单内事实与证据推进本阶段并提交 ${actions.join(" / ")}。`
      : `已读取冻结治理输入清单；严格基于清单内事实与证据推进当前阶段，${doneHint(ctx)}`;
  },
  propose_project_knowledge: (ctx) =>
    `候选知识提案已持久记录；核对返回回执，确认本阶段无其他待提交提案后${doneHint(ctx)}`,
  submit_knowledge_evaluation: (ctx) =>
    `隔离评测结果已持久记录；确认当前用例评测全部提交后${doneHint(ctx)}`,
  review_project_knowledge: (ctx) =>
    `知识评审结论已持久结算；无需重复提交评审，${doneHint(ctx)}`,
  record_knowledge_feedback: (ctx) =>
    `知识/技能使用评价已持久记录；如有其他已实际应用且具证据的 usage_ref 可继续评价，否则继续任务，${doneHint(ctx)}`,
  get_knowledge_receipt: () =>
    "已读取知识操作持久回执；依据回执状态核对结果，未确认或未知结果不得换新 Idempotency-Key 重放，按当前阶段继续任务。",
  list_available_roles: (ctx) => buildHubCatalogNextStep(ctx, "受治理角色目录"),
  list_available_runtime_images: (ctx) => buildHubCatalogNextStep(ctx, "受信任运行镜像目录（派发时原样复制 image_key）"),
  submit_runtime_tool_request: (ctx) =>
    ctx.body.action === "already_supported"
      ? "本 Job 已认同过该镜像工具需求（幂等去重，不会重复计票）；该反馈不会自动安装工具，请继续当前任务。"
      : ctx.body.action === "supported"
        ? "已为现有镜像工具需求计入认同（点赞 +1）；反馈仅供维护者审议，不会自动安装工具，请继续当前任务。"
        : "已记录镜像工具需求；反馈仅供维护者审议，不会自动安装工具，请继续当前任务。",
  list_available_agent_clis: (ctx) => buildHubCatalogNextStep(ctx, "可用 Agent CLI 目录"),
  list_available_providers: (ctx) => buildHubCatalogNextStep(ctx, "可用模型 Provider 摘要（仅指定 provider 与模型需求）"),
  list_available_skill_sources: (ctx) =>
    hasOp(ctx, "list_available_skills") || hasOp(ctx, "search_skills")
      ? "已获取可信 Skill 来源摘要；如需查看具体 Skill 请调用 list_available_skills 或 search_skills，否则继续编排决策。"
      : buildHubCatalogNextStep(ctx, "可信 Skill 来源摘要"),
  list_available_skills: (ctx) =>
    buildSkillCatalogNote(ctx.allowedOperationIds, { total: typeof ctx.body.total === "number" ? ctx.body.total : undefined }),
  search_skills: (ctx) =>
    buildSkillCatalogNote(ctx.allowedOperationIds, { total: typeof ctx.body.total === "number" ? ctx.body.total : undefined }),
  pull_skill: (ctx) => buildPullSkillNote(
    ctx.allowedOperationIds,
    typeof ctx.body.usage_ref === "string",
    { requiredSkillCount: Array.isArray(ctx.body.required_skills) ? ctx.body.required_skills.length : 0 },
  ),
  list_capabilities: (ctx) =>
    hasOp(ctx, "describe_capability")
      ? "已获取能力包摘要列表；复制目标 id 调用 describe_capability 读取完整机器契约，再决定后续组合校验。"
      : "已获取能力包摘要列表；结合当前授权继续任务。",
  search_capabilities: (ctx) =>
    hasOp(ctx, "describe_capability")
      ? "已获取匹配的能力包摘要；复制目标 id 调用 describe_capability 读取完整机器契约。"
      : "已获取匹配的能力包摘要；结合当前授权继续任务。",
  describe_capability: (ctx) => {
    const steps = ["validate_composition", "preview_materialization"].filter((op) => hasOp(ctx, op));
    return steps.length > 0
      ? `已读取能力包冻结契约；按需调用 ${steps.join(" 或 ")} 校验组合兼容性与权限投影。`
      : "已读取能力包冻结契约；结合契约约束继续当前任务。";
  },
  validate_composition: (ctx) =>
    hasOp(ctx, "preview_materialization")
      ? "已完成能力包组合校验；若需查看解析摘要与权限投影，继续调用 preview_materialization（不修改配置）。"
      : "已完成能力包组合校验；依据校验结论继续编排或任务。",
  preview_materialization: () =>
    "已完成能力包物化预览（未激活或修改 RoleConfig）；依据解析摘要与权限投影继续后续编排或决策。",
  list_shared_assets: (ctx) => {
    const canRequest = ctx.body.can_request_assets === true || hasOp(ctx, "request_shared_asset");
    const unclassifiedCount = typeof ctx.body.unclassified_candidate_count === "number"
      ? ctx.body.unclassified_candidate_count
      : 0;
    const total = typeof ctx.body.total === "number" ? ctx.body.total : undefined;
    const unclassifiedHint = unclassifiedCount > 0
      ? (total === 0
        ? "注意：授权目录仍有未分类历史资产，请改用无过滤分页 list_shared_assets({}) 或按多词 query / prefer.keywords 检索，避免精确 domains/kinds/platforms 过滤筛空。"
        : "注意：授权目录含未分类历史资产，建议优先无过滤分页或按多词 query / prefer.keywords 检索，避免精确 domains/kinds/platforms 过滤漏检。")
      : "";
    const base = canRequest
      ? "已交付条目（delivered=true）可直接读取 read_path；可按 lifecycle/role/tags 筛选；未交付条目如需原件，成对复制 version_id 与 content_sha256 并携带新 UUID Idempotency-Key 调用 request_shared_asset。"
      : "已获取冻结共享资产目录；可按 lifecycle/role/tags 筛选，仅可读取已交付条目的 read_path，当前未授权按需补取，按现有信息继续任务。";
    return unclassifiedHint ? `${base}${unclassifiedHint}` : base;
  },
  request_shared_asset: (ctx) => {
    const status = typeof ctx.body.status === "string" ? ctx.body.status : "";
    if (status === "delivered") {
      return "共享资产已原子交付到只读发布子树；直接从返回的 read_path 读取文件并继续任务，切勿修改只读挂载目录。";
    }
    if (status === "not_delivered") {
      return "该共享资产尚未交付到发布子树；如仍需该原件，先核对 list_shared_assets 与当前额度后再用新 Idempotency-Key 提交 request_shared_asset。";
    }
    if (status === "effect_pending" || status === "unknown") {
      return "共享资产交付状态尚未确认（auto_replay_allowed=false）；严禁换新 Idempotency-Key 自动重放，请用原 receipt_key 查询只读对账或等待宿主收敛。";
    }
    return "已读取共享资产交付回执；按返回的交付状态与 read_path 继续任务，未确认状态严禁换新 Idempotency-Key 重放。";
  },
  graph_query: (ctx) => {
    const firstItem = Array.isArray(ctx.body.items) ? asObject(ctx.body.items[0]) : null;
    if (ctx.body.resync_required === true || firstItem?.resync_required === true) {
      return '增量游标已失效（resync_required=true）；请重新调用 graph_query({kind:"overview"}) 同步最新快照后再继续决策。';
    }
    if (ctx.body.has_more === true || firstItem?.has_more === true || (typeof ctx.body.next_cursor === "string" && ctx.body.next_cursor.length > 0)) {
      return "当前查询分页未读完（has_more=true）；使用返回的 next_cursor（delta 场景使用 delivered_revision）继续翻页，勿跳过未读页。";
    }
    const inputObj = asObject(ctx.input);
    const kind = typeof inputObj?.kind === "string" ? inputObj.kind : "";
    if (kind === "plan_objective") {
      return hasOp(ctx, "submit_plan")
        ? "已读取目标契约；确认 truncated=false 后，原样复制 objective_id、revision、goal、completion 与 budget 调用 submit_plan。"
        : "已读取目标契约；按目标约束继续当前分析或核查。";
    }
    if (kind === "plan_gap") {
      return "已读取 Plan 判据与签收状态；核对全部必要判据后，按需推进未完成任务、修订路线或携带 plan_basis 提交 submit_hub_decision。";
    }
    return "已获取只读画布投影；后续决策或提交仅使用本次返回的 referable_ids 与最新 hub_decision_revision。";
  },
  list_coverage_frontier: (ctx) =>
    hasOp(ctx, "upsert_coverage_items")
      ? "已获取覆盖前沿状态（scope='project' 时含跨画布 dedupe_hints）；优先推进 untested/in_progress 项并避开已在其他画布 tested/ruled_out 的重复目标，取得新证据 Fact 后调用 upsert_coverage_items 更新状态。"
      : "已获取覆盖前沿状态；优先推进尚未覆盖的分析范围并收集可核查证据。",
  upsert_coverage_items: (ctx) =>
    `覆盖前沿已更新（不替代独立 Verify 与完成门）；继续推进剩余范围并按需提交 emit_fact / emit_finding，${doneHint(ctx)}`,
  publish_shared_asset: (ctx) => {
    const lifecycle = ctx.body.lifecycle === "project_reusable"
      ? "project_reusable"
      : ctx.body.lifecycle === "canvas_artifact"
        ? "canvas_artifact"
        : null;
    const lifecycleNote = lifecycle
      ? `（lifecycle=${lifecycle}）`
      : "（仅 scope=project 且画布内发布默认 lifecycle=canvas_artifact；finding 与 platform 恒为 project_reusable）";
    return `共享资产发布提案已接纳${lifecycleNote}；继续执行剩余检查，${doneHint(ctx)}`;
  },
  list_workspace_snapshots: (ctx) =>
    `已读取当前画布活跃工作区快照摘要（仅作只读工作上下文，不构成 Fact/Finding）；可将其 snapshot_id / content_sha256 用于 Hub 派发冻结挂载，${doneHint(ctx)}`,
  publish_workspace_snapshot: (ctx) =>
    `工作区只读快照已持久化；记录返回快照信息供后续协作复用，${doneHint(ctx)}`,
  emit_progress: (ctx) =>
    `阶段进展已记录；继续执行当前步骤，取得可核查结论后提交 emit_fact / emit_finding，${doneHint(ctx)}`,
  emit_fact: (ctx) => {
    const hasRefs = Array.isArray(ctx.body.knowledge_source_refs) && ctx.body.knowledge_source_refs.length > 0;
    if (hasRefs) {
      const targets: string[] = [];
      if (hasOp(ctx, "record_knowledge_feedback")) targets.push("record_knowledge_feedback（原样复制 {kind,ref,content_hash} 到 evidence_refs；无证据或效果不明则跳过）");
      if (hasOp(ctx, "request_project_knowledge")) targets.push("request_project_knowledge（原样复制 {kind,ref,content_hash} 到 source_refs）");
      if (hasOp(ctx, "submit_task_knowledge_suggestion")) targets.push("submit_task_knowledge_suggestion（仅复制 {kind,ref}，不要附带 content_hash）");
      if (targets.length > 0) {
        return `Fact 已接纳；继续核验剩余证据。返回的 knowledge_source_refs 可用于 ${targets.join("；")}；${doneHint(ctx)}`;
      }
    }
    return `Fact 已接纳；继续收集与核验剩余证据，${doneHint(ctx)}`;
  },
  emit_finding: (ctx) => {
    const dupes = Array.isArray(ctx.body.duplicate_candidates) ? ctx.body.duplicate_candidates : [];
    if (dupes.length > 0) {
      return `Finding 已接纳并进入独立验证；请先核对返回的 duplicate_candidates 避免重复上报同类问题，继续剩余检查，${doneHint(ctx)}`;
    }
    return `Finding 已接纳并进入独立验证；继续完成剩余范围检查，${doneHint(ctx)}`;
  },
  submit_hub_decision: (ctx) =>
    ctx.body.receipt_status === "persisted_deferred"
      ? "Hub 决策提案已持久接收（persisted_deferred），不等于派发或完成已结算；不要新建冲突决策，确认本轮结束后调用 mark_job_done 收尾。响应丢失时用 GET ?receipt_key=<原UUID> 查询，仅在满足条件时原样恢复。"
      : `Hub 决策已接纳；不要重复提交冲突决策，${doneHint(ctx)}`,
  submit_plan: (ctx) =>
    `执行计划已接纳并交由 Scheduler 物化就绪任务；不要重复提交派发 Intent，若本轮无其他待办请${doneHint(ctx)}`,
  submit_plan_result: (ctx) =>
    `PlanResult 提案已接纳（仍须通过既有 Verify、证据与完成门）；核对当前状态，${doneHint(ctx)}`,
  propose_next_tasks: (ctx) =>
    `下一批目标任务提案已接纳并派发；无需重复提交相同任务，${doneHint(ctx)}`,
  supersede_blocked_task: (ctx) =>
    `阻塞任务已归档并按修正配置重建；原开放人工请求已由平台自动关闭，无需重复替换，${doneHint(ctx)}`,
  enter_idle_sleep: (ctx) =>
    `项目目标自动调度已登记休眠或达成状态；停止继续派发新任务，${doneHint(ctx)}`,
  mark_job_done: (ctx) => {
    if (ctx.body.recovery_current) {
      return "已读取完成回执与最新恢复投影（recovery_current）；不要新建完成提案，按 recovery_current 状态等待宿主恢复或对账。";
    }
    return "完成提案已持久接收（persisted_deferred），不等于 Job 已成功或外部效果已结算；停止提交新完成提案或业务写入，等待宿主结算。响应丢失时先 GET ?receipt_key=<原UUID> 查询，仅在原执行器仍活动时用原 key、原 revision 与完全相同 payload 恢复。";
  },
  request_human: () =>
    "人工请求已接纳；立即停止业务执行，不要提交 mark_job_done 或其他冲突终态，等待人工回复与宿主调度。",
  ack_human_message: (ctx) =>
    `人工消息已确认（ACK）；严格依据该消息内容与当前有效授权继续执行任务，${doneHint(ctx)}`,
});

export function buildCapabilitiesNote(operationIds: readonly string[], jobType?: string | null): string {
  const verifyHint = jobType === "verify_finding" || jobType === "verify"
    ? "（verify 作业调用 mark_job_done 必须提供 verdict，rework 时提供非空 missing_evidence）"
    : "";
  if (operationIds.length === 0) {
    return "当前 Job 未开放任何控制面 operation；无需调用 /operations/*，按既有运行上下文完成或等待宿主调度。";
  }
  return `仅调用本清单列出的 operation_ids，按每个操作的 input_schema 构造 JSON 并通过 POST invoke_url 提交（携带 Authorization: Bearer 与 UUID Idempotency-Key；仅 mark_job_done 需额外携带 X-DeepSonar-Proposal-Revision）${verifyHint}。`;
}

export function buildOpenApiNote(operationIds: readonly string[]): string {
  return operationIds.length > 0
    ? "本 OpenAPI 仅投影当前 Job 获准调用的 operation；按路径下的 requestBody schema 构造请求，POST 携带 UUID Idempotency-Key（mark_job_done 另带 X-DeepSonar-Proposal-Revision），切勿猜测未列出接口。"
    : "本 OpenAPI 未开放任何可调用 operation；切勿猜测管理面或未授权接口。";
}

export function buildOperationContractNote(
  definition: Pick<PlatformOperationDefinition, "operationId">,
  options: { executionState?: Record<string, unknown> | null } = {},
): string {
  if (definition.operationId === "mark_job_done") {
    const allowedActions = Array.isArray(options.executionState?.allowed_actions)
      ? options.executionState.allowed_actions.filter((item): item is string => typeof item === "string")
      : [];
    const nextRevision = options.executionState?.next_proposal_revision;
    const actionText = allowedActions.length > 0 ? `当前建议动作：${allowedActions.join(", ")}` : "先核对 execution_state";
    const revisionText = typeof nextRevision === "number" ? `；下一次新语义提案使用 X-DeepSonar-Proposal-Revision: ${nextRevision}` : "";
    return `${actionText}${revisionText}。提交完成请 POST 本路径并带 UUID Idempotency-Key 与 X-DeepSonar-Proposal-Revision；查询历史回执请使用 GET ?receipt_key=<原UUID>。`;
  }
  const supportsReceipt = ["submit_hub_decision", "request_human", "submit_plan", "request_shared_asset"].includes(definition.operationId);
  return supportsReceipt
    ? `按 input_schema 构造 JSON 并以 UUID Idempotency-Key 向本路径 POST 调用 ${definition.operationId}；响应丢失或需核对结果时使用 GET ?receipt_key=<原UUID> 只读查询，切勿盲目换 key 重放。`
    : `按 input_schema 构造 JSON 并以 UUID Idempotency-Key 向本路径 POST 调用 ${definition.operationId}。`;
}

export function buildControlErrorNote(errorCode: string, statusCode: number, body?: Record<string, unknown>): string {
  if (body) {
    const repairNext = readRepairNextAction(body);
    if (repairNext) return repairNext;
  }
  const byCode: Record<string, string> = {
    INVALID_JOB_ID: "检查 DEEPSONAR_API_BASE_URL 中的 Job ID 是否为合法 UUID，切勿手工拼接第二段 Job ID。",
    CAPABILITY_TOKEN_REQUIRED: "从 DEEPSONAR_CONTROL_TOKEN_FILE 读取短期令牌，并在请求头中设置 Authorization: Bearer <token> 后重试。",
    CAPABILITY_TOKEN_INVALID: "重新从 DEEPSONAR_CONTROL_TOKEN_FILE 读取有效短期令牌；如仍无效则停止重试，切勿打印或泄露令牌。",
    CAPABILITY_TOKEN_EXPIRED: "当前能力令牌已过期，停止继续提交平台操作并等待宿主回收或调度。",
    CAPABILITY_TOKEN_REVOKED: "当前能力令牌已吊销，立即停止调用平台控制面接口。",
    CAPABILITY_JOB_NOT_FOUND: "目标 Job 不存在或当前不可访问，停止重试并核对 DEEPSONAR_API_BASE_URL。",
    CAPABILITY_JOB_NOT_ACTIVE: "当前 Job 已非运行态，立即停止提交业务或终态操作。",
    OPERATION_NOT_FOUND: "先调用 GET /agent/capabilities_list 核对真实注册的 operation_id，切勿猜测操作名。",
    OPERATION_NOT_ALLOWED: "当前 Job 冻结快照未授权该操作；调用 GET /agent/capabilities_list 仅使用获准列表内的 operation。",
    INVALID_EVENT_ID: "将 X-DeepSonar-Event-Id 修正为合法 UUID（或省略由服务端按契约生成）后再提交。",
    INVALID_RECEIPT_KEY: "确认 operation 支持回执查询且 receipt_key 为原请求的合法 UUID 后再查询。",
    COMPLETION_RECEIPT_NOT_FOUND: "未找到该 receipt_key 的完成回执；先 GET /operations/mark_job_done 查看 execution_state，切勿因 404 盲目换 key 重放。",
    PLAN_RECEIPT_SCOPE_INVALID: "当前 Job 快照已变更，该历史回执不再适用于当前作用域；停止沿用旧回执并检查最新状态。",
    IDEMPOTENCY_KEY_CONFLICT: "该 Idempotency-Key 已绑定其他操作或不同输入；先查询原 key 回执与当前状态，确认需要全新语义提案时再生成新 UUID Idempotency-Key。",
    PLAN_SETTLEMENT_UNAVAILABLE: "未能读取到已提交的路线修订回执；保留原 Idempotency-Key 使用 GET ?receipt_key=<原UUID> 对账，切勿换 key 重放。",
    UNKNOWN_OPERATION: "该操作未注册可执行契约；调用 GET /agent/capabilities_list 检查当前允许的操作。",
  };
  if (byCode[errorCode]) return byCode[errorCode];
  if (statusCode >= 500) {
    return "平台发生内部或瞬时故障；先查询原回执或当前状态确认结果，未知外部效果严禁换新 Idempotency-Key 重放。";
  }
  return "按返回的 error_code 与参数 schema 修正请求；先读取当前状态，未确认效果切勿换新 Idempotency-Key 重放。";
}

export function buildAgentOperationNote(ctx: AgentOperationNoteContext): string {
  if (ctx.statusCode >= 400 || ctx.body.accepted === false) {
    const code = typeof ctx.body.error_code === "string" ? ctx.body.error_code : "OPERATION_REJECTED";
    return buildControlErrorNote(code, ctx.statusCode, ctx.body);
  }
  const builder = AGENT_OPERATION_NEXT_ACTION_NOTES[ctx.operationId];
  if (builder) return builder(ctx);
  return `操作 ${ctx.operationId} 已完成；按当前任务目标与授权清单继续下一步，${doneHint(ctx)}`;
}

export function attachAgentResponseNote<T>(body: T, note: string): T {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (typeof record.note === "string" && record.note.trim().length > 0) return body;
  return { ...record, note } as T;
}

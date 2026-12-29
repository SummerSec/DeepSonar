import type { PlatformToolConfig, PlatformToolName } from "@deepsonar/shared-types";

export type PlatformToolGroupId =
  | "core"
  | "workflow"
  | "graph"
  | "knowledge"
  | "skills"
  | "capabilities"
  | "assets";

export type PlatformToolFilterStatus = "all" | "enabled" | "disabled" | "changed";

export interface PlatformToolGroupDef {
  id: PlatformToolGroupId;
  label: string;
  description: string;
}

export interface PlatformToolMetaEntry {
  group: PlatformToolGroupId;
  title: string;
  summary: string;
  description: string;
}

export const PLATFORM_TOOL_GROUPS: ReadonlyArray<PlatformToolGroupDef> = [
  { id: "core", label: "终态与人工控制", description: "结束任务、确认人工消息与请求人工介入" },
  { id: "workflow", label: "任务产出与编排", description: "进度、事实、漏洞、计划与决策提交" },
  { id: "graph", label: "图谱与覆盖前沿", description: "按需读取画布图谱与管理覆盖分母" },
  { id: "knowledge", label: "项目知识库", description: "知识检索、读取、提案、评测与审查" },
  { id: "skills", label: "Skill 与目录发现", description: "查询可用角色、镜像、凭据与业务 Skill" },
  { id: "capabilities", label: "能力包编排", description: "查询、校验与预览能力包组合" },
  { id: "assets", label: "共享资产与工作区", description: "查询、补取、发布资产与工作区快照" },
];

export const PLATFORM_TOOL_META: Record<PlatformToolName, PlatformToolMetaEntry> = {
  mark_job_done: {
    group: "core",
    title: "正常完成",
    summary: "提交最终摘要并结束本次运行",
    description: "提交 Job 最终摘要并形成合法终态。",
  },
  ack_human_message: {
    group: "core",
    title: "确认人工消息",
    summary: "显式确认已收到的宿主人工消息",
    description: "仅在当前 Job 实际收到人工消息后显式 ACK；普通文本回复不会确认。",
  },
  request_human: {
    group: "core",
    title: "请求人工介入",
    summary: "遇到授权或高风险阻塞时暂停求援",
    description: "遇到授权或高风险阻塞时结束本轮并请求人工介入。",
  },
  emit_progress: {
    group: "workflow",
    title: "上报过程进度",
    summary: "增量汇报当前动作与完成百分比",
    description: "允许 Worker 增量上报当前动作和完成百分比。",
  },
  emit_fact: {
    group: "workflow",
    title: "提交事实证据",
    summary: "把新证据写入任务画布 Fact",
    description: "允许工作角色把新证据写成画布 Fact。",
  },
  emit_finding: {
    group: "workflow",
    title: "提交漏洞发现",
    summary: "上报带严重级别的安全 Finding",
    description: "允许审计角色提交带严重级别的 Finding。",
  },
  submit_hub_decision: {
    group: "workflow",
    title: "提交 Hub 决策",
    summary: "提交完成结论或下一批派发意图",
    description: "允许 Hub 提交完成结论或下一批派发意图。",
  },
  submit_plan: {
    group: "workflow",
    title: "提交执行计划",
    summary: "提交目标、子任务、依赖与完成策略",
    description: "允许模型提交版本化 Plan（目标、子任务、依赖、完成策略）；Scheduler 保存原文与裁剪结果。",
  },
  submit_plan_result: {
    group: "workflow",
    title: "提交计划结果",
    summary: "回报继续、完成、阻塞或待人工结论",
    description: "允许模型提交 continue / complete / blocked / needs_human，并记录执行结果与终止原因。",
  },
  propose_next_tasks: {
    group: "workflow",
    title: "提案目标驱动任务",
    summary: "仅目标驱动角色按空槽提案新任务",
    description: "仅目标驱动系统角色可用，按空闲槽位与任务数量提案下一批独立任务。",
  },
  supersede_blocked_task: {
    group: "workflow",
    title: "替换自锁任务",
    summary: "仅目标驱动角色在既有授权内替换误配阻塞任务",
    description: "仅目标驱动系统角色可用，归档自身派发的不可逆误配阻塞画布并按修正配置重建（单血缘上限 1 次）。",
  },
  enter_idle_sleep: {
    group: "workflow",
    title: "目标休眠与达成",
    summary: "仅目标驱动角色记录达成或休眠",
    description: "仅目标驱动系统角色可用，记录目标已达成或绑定状态指纹的事件休眠。",
  },
  graph_query: {
    group: "graph",
    title: "按需读图",
    summary: "分页查询画布摘要与指定节点",
    description: "让 Hub 按需查询本 Job 画布（overview/index/node 等有界投影），不要一次拉全图。Hub 角色不可关闭。",
  },
  list_coverage_frontier: {
    group: "graph",
    title: "查询覆盖前沿",
    summary: "查看暴露面条目与五态覆盖统计",
    description: "按状态与暴露面类型分页查询当前画布的覆盖前沿条目与五态统计；仅作规划与收口视图，不替代 Verify 与 goal_review。",
  },
  upsert_coverage_items: {
    group: "graph",
    title: "更新覆盖前沿",
    summary: "登记暴露面并推进覆盖状态",
    description: "在当前画布登记暴露面分母并按行锁校验推进覆盖状态（untested/in_progress/tested/blocked/ruled_out）。",
  },
  submit_task_knowledge_suggestion: {
    group: "knowledge",
    title: "登记任务知识建议",
    summary: "用本轮证据登记可复用结论或方法",
    description: "让业务任务在完成前用本轮证据登记可复用的结论或方法。业务角色默认开启，可在全局或项目关闭。",
  },
  request_project_knowledge: {
    group: "knowledge",
    title: "请求沉淀项目知识",
    summary: "按来源引用发起知识治理流程",
    description: "用已验证的来源引用请求受治理的知识工作流，不直接创建或激活版本。",
  },
  search_project_knowledge: {
    group: "knowledge",
    title: "搜索项目知识",
    summary: "检索本轮冻结且未撤销的知识条目",
    description: "只搜索本 Job 冻结且当前未撤销的项目知识目录。",
  },
  read_project_knowledge: {
    group: "knowledge",
    title: "读取项目知识",
    summary: "按版本与哈希读取指定知识条目",
    description: "按冻结的版本和内容哈希读取本项目知识条目的指定版本。",
  },
  read_project_memory: {
    group: "knowledge",
    title: "读取项目知识（旧名）",
    summary: "兼容旧快照的只读别名",
    description: "迁移窗口内的只读别名，仅对冻结快照本来就允许旧名的在途 Job 生效；新配置不使用它，也不会出现在可选列表里。",
  },
  read_knowledge_input: {
    group: "knowledge",
    title: "读取知识输入",
    summary: "按清单读取当前知识工作流材料",
    description: "按当前知识工作流的有界输入清单读取来源材料。",
  },
  propose_project_knowledge: {
    group: "knowledge",
    title: "提案项目知识",
    summary: "提交带基线与来源的候选提案",
    description: "提交带基线引用和来源的候选提案，由平台审查与结算。",
  },
  submit_knowledge_evaluation: {
    group: "knowledge",
    title: "提交知识评测",
    summary: "提交隔离试验的结构化评测结果",
    description: "提交隔离试验的结构化评测结果及证据引用。",
  },
  review_project_knowledge: {
    group: "knowledge",
    title: "审查项目知识",
    summary: "提交独立知识审查结论",
    description: "提交独立审查结论；Agent 无法自行晋升版本。",
  },
  record_knowledge_feedback: {
    group: "knowledge",
    title: "记录知识反馈",
    summary: "记录使用结果与后续改进建议",
    description: "记录具体使用结果和后续改进建议，不改写历史版本。",
  },
  get_knowledge_receipt: {
    group: "knowledge",
    title: "查询知识回执",
    summary: "只读查看本轮知识持久操作回执",
    description: "只读查询当前 Job 的持久操作回执，不恢复旧执行令牌。",
  },
  suggest_project_skills: {
    group: "skills",
    title: "Skill 条件建议",
    summary: "按当前运行条件筛选项目 Skill",
    description: "按当前 Job 条件筛选本项目精确 Skill；效果不足时标为未知。默认启用，全局或项目可显式关闭。",
  },
  record_skill_choice: {
    group: "skills",
    title: "记录 Skill 选择",
    summary: "记录采用、拒绝或无候选回执",
    description: "保存采用、拒绝或无候选的声明回执；不会执行 Skill、授予权限或证明效果。默认启用，全局或项目可显式关闭。",
  },
  list_available_roles: {
    group: "skills",
    title: "查询可用角色",
    summary: "获取当前项目可派发的角色列表",
    description: "让 Hub 按需获取当前项目可派发的数据库角色。",
  },
  list_available_runtime_images: {
    group: "skills",
    title: "查询可用镜像",
    summary: "获取项目已启用的可信镜像目录",
    description: "让 Hub 按需获取本项目已启用且可信的镜像目录（含 purpose/tool_summary/not_included/capabilities/selection_hints），按任务匹配后原样复制 image_key，禁止猜测。",
  },
  submit_runtime_tool_request: {
    group: "skills",
    title: "提报镜像工具需求",
    summary: "非阻塞反馈希望镜像新增的工具",
    description: "向平台提报镜像缺少的工具，同名需求自动归并并累计认同，供维护者审议。",
  },
  list_available_agent_clis: {
    group: "skills",
    title: "查询可用 Agent CLI",
    summary: "获取项目白名单内的 Agent CLI",
    description: "让 Hub 按需获取本项目白名单内的 Agent CLI；提案须在列表内，省略时走项目缺省或角色回退。",
  },
  list_available_providers: {
    group: "skills",
    title: "查询可用 Provider",
    summary: "获取项目白名单内的 Provider 账号",
    description: "让 Hub 按需获取本项目白名单内的 Provider/凭据；提案须在列表内，并发与配额在 Provider 侧，不按角色锁死。",
  },
  list_available_skill_sources: {
    group: "skills",
    title: "查询可用 Skill 源",
    summary: "获取项目已启用的 Skill 源目录",
    description: "让 Hub 按需获取本项目已启用 Skill 源目录（只读）；发现不等于授权，下发仍以快照 selector 与白名单为上限。",
  },
  list_available_skills: {
    group: "skills",
    title: "列出可拉取 Skill",
    summary: "浏览可信源中可按需拉取的 Skill",
    description: "列出平台 trusted+enabled 源中的具体业务 Skill，Agent 按需选择并拉取。",
  },
  search_skills: {
    group: "skills",
    title: "搜索可拉取 Skill",
    summary: "按名称、插件或描述检索 Skill",
    description: "按 selector、名称、插件或描述搜索业务 Skill。",
  },
  pull_skill: {
    group: "skills",
    title: "拉取业务 Skill",
    summary: "按 selector 与哈希拉取 Skill 文件",
    description: "按本轮目录返回的 selector 和 content hash 拉取 Skill 文件。",
  },
  list_capabilities: {
    group: "capabilities",
    title: "查询能力包",
    summary: "列出本轮可见的能力包摘要",
    description: "列出本 Job 可见的 Capability Pack 摘要；完整契约用 describe_capability 按需读取。",
  },
  search_capabilities: {
    group: "capabilities",
    title: "搜索能力包",
    summary: "按任务意图检索可用能力包",
    description: "按任务查询可用 Capability Pack，不依赖预先知道 RoleConfig selector。",
  },
  describe_capability: {
    group: "capabilities",
    title: "描述能力包",
    summary: "读取指定能力包的机器契约",
    description: "按 id/version/digest 读取 Capability Pack 机器契约。",
  },
  validate_composition: {
    group: "capabilities",
    title: "校验能力组合",
    summary: "校验能力包草案且拒绝越权扩展",
    description: "校验 Pack 草案与 selector，拒绝扩大冻结权限，失败返回 RepairFeedback。",
  },
  preview_materialization: {
    group: "capabilities",
    title: "预览能力物化",
    summary: "试解析 selector 并冻结摘要",
    description: "dry-run 解析 selector 并冻结 digest，不改 RoleConfig。",
  },
  list_shared_assets: {
    group: "assets",
    title: "查询共享资产",
    summary: "分页查询冻结的授权资产候选目录",
    description: "按分类、标签与偏好分页查询本 Job 冻结的授权候选目录；仅对本次 Attempt 已确认交付的条目返回 read_path，未交付候选需经 request_shared_asset 按需补取。",
  },
  request_shared_asset: {
    group: "assets",
    title: "按需补取共享资产",
    summary: "校验并挂载指定冻结版本资产",
    description: "按精确 (version_id, content_sha256) 请求宿主校验并原子发布冻结候选到只读发布子树；仅工作角色可启用，Hub/Verify/Report/隔离作业默认禁止。",
  },
  publish_shared_asset: {
    group: "assets",
    title: "发布共享资产",
    summary: "把工作区文件发布为不可变版本",
    description: "把 /workspace 普通文件发布为不可变版本；Scheduler 经 BlobStore（本地/S3）落库，禁止从只读挂载树发布。",
  },
  list_workspace_snapshots: {
    group: "assets",
    title: "查询工作区快照",
    summary: "分页查询画布活跃工作区快照",
    description: "只读分页查询当前 Canvas 的活跃工作区快照摘要（含 snapshot_id、kind、content_sha256 与挂载路径），自动遵循角色独立复核边界。",
  },
  publish_workspace_snapshot: {
    group: "assets",
    title: "发布工作区基线",
    summary: "归档目录为只读 source_baseline",
    description: "把 /workspace 普通目录发布为 Canvas 级只读 source_baseline 快照；宿主负责安全归档与凭据阻断。",
  },
};

export interface GroupedPlatformTools {
  group: PlatformToolGroupDef;
  tools: PlatformToolName[];
  totalInGroup: number;
  enabledInGroup: number;
  toggleableTools: PlatformToolName[];
}

export function groupAllowedPlatformTools(
  availableTools: readonly PlatformToolName[],
  options: {
    query?: string;
    statusFilter?: PlatformToolFilterStatus;
    enabledSet: ReadonlySet<PlatformToolName>;
    initialEnabledSet?: ReadonlySet<PlatformToolName>;
    requiredSet?: ReadonlySet<PlatformToolName>;
  },
): GroupedPlatformTools[] {
  const needle = (options.query ?? "").trim().toLowerCase();
  const statusFilter = options.statusFilter ?? "all";
  const result: GroupedPlatformTools[] = [];

  for (const group of PLATFORM_TOOL_GROUPS) {
    const groupAll = availableTools.filter((tool) => PLATFORM_TOOL_META[tool].group === group.id);
    if (groupAll.length === 0) continue;

    const filtered = groupAll.filter((tool) => {
      const enabled = options.enabledSet.has(tool);
      const changed = options.initialEnabledSet ? enabled !== options.initialEnabledSet.has(tool) : false;
      if (statusFilter === "enabled" && !enabled) return false;
      if (statusFilter === "disabled" && enabled) return false;
      if (statusFilter === "changed" && !changed) return false;
      if (!needle) return true;
      const meta = PLATFORM_TOOL_META[tool];
      const haystack = `${tool} ${meta.title} ${meta.summary} ${meta.description} ${group.label}`.toLowerCase();
      return haystack.includes(needle);
    });

    if (filtered.length === 0) continue;
    result.push({
      group,
      tools: filtered,
      totalInGroup: groupAll.length,
      enabledInGroup: groupAll.filter((tool) => options.enabledSet.has(tool)).length,
      toggleableTools: groupAll.filter((tool) => !options.requiredSet?.has(tool)),
    });
  }

  return result;
}

export function toggleToolGroup(
  currentConfig: PlatformToolConfig,
  groupTools: readonly PlatformToolName[],
  requiredSet: ReadonlySet<PlatformToolName>,
  nextEnabled: boolean,
): PlatformToolConfig {
  const next: PlatformToolConfig = { ...currentConfig };
  for (const tool of groupTools) {
    if (requiredSet.has(tool)) continue;
    next[tool] = nextEnabled;
  }
  return next;
}

export function countChangedPlatformTools(
  availableTools: readonly PlatformToolName[],
  initialEnabledSet: ReadonlySet<PlatformToolName>,
  currentEnabledSet: ReadonlySet<PlatformToolName>,
): number {
  let changed = 0;
  for (const tool of availableTools) {
    if (initialEnabledSet.has(tool) !== currentEnabledSet.has(tool)) changed += 1;
  }
  return changed;
}

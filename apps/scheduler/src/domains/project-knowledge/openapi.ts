import type { Op } from "../../openapi.js";
const prefix = "/projects/{id}/knowledge";
const version = prefix + "/{itemId}/versions/{versionId}";
const page = { limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, offset: { type: "integer", minimum: 0, default: 0 } };
const reason = { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 1, maxLength: 2000 } } };
const get = (path: string, summary: string, query?: Record<string, unknown>): Op =>
  ({ method: "get", path, summary, tags: ["Project knowledge"], scope: "projects:read", ...(query ? { query } : {}) });
const post = (path: string, summary: string, body: Record<string, unknown>): Op =>
  ({ method: "post", path, summary, tags: ["Project knowledge"], scope: "projects:write", body });
const put = (path: string, summary: string, body: Record<string, unknown>): Op =>
  ({ method: "put", path, summary, tags: ["Project knowledge"], scope: "projects:write", body });
const del = (path: string, summary: string): Op =>
  ({ method: "delete", path, summary, tags: ["Project knowledge"], scope: "projects:write" });
const taskKnowledgeFields = {
  id: { type: "string", format: "uuid" },
  project_id: { type: "string", format: "uuid" },
  project_name: { type: "string" },
  canvas_id: { type: "string" },
  kind: { type: "string", enum: ["memory", "skill"] },
  logical_key: { type: "string" },
  title: { type: "string", nullable: true },
  pinned_version_id: { type: "string", format: "uuid" },
  pinned_version: { type: "integer" },
  pinned_title: { type: "string", nullable: true },
  pinned_summary: { type: "string", nullable: true },
  pinned_content_missing: { type: "boolean" },
  pinned_content_sha256: { type: "string" },
  pinned_created_at: { type: "string", format: "date-time" },
  pinned_revoked_at: { type: "string", format: "date-time", nullable: true },
  current_active_version_id: { type: "string", format: "uuid", nullable: true },
  current_version: { type: "integer", nullable: true },
  current_title: { type: "string", nullable: true },
  current_status: { type: "string", nullable: true },
  generation: { type: "integer", nullable: true },
  updated_at: { type: "string", format: "date-time", nullable: true },
  relations: { type: "array", items: { type: "string", enum: ["created", "revised", "used"] } },
  adopted: { type: "boolean" },
  linked_at: { type: "string", format: "date-time" },
};
export const KNOWLEDGE_MANAGEMENT_OPERATIONS: Op[] = [
  get("/knowledge", "全局跨项目知识目录（按当前身份授权项目与版本来源可见性在分页前过滤；支持 sort=helpful|updated|human_up|human_down|adoptions|hits|reads|inapplicable|failure|unrated 与 order=desc|asc 分页前排序及关键词标签检索，默认 sort=helpful、order=desc 按 Agent 有用评价倒序且同分按更新时间倒序；返回 project_name、summary、feedback、eligibility、usage 与 human_reviews）", {
    ...page,
    project_id: { type: "string", format: "uuid" },
    kind: { type: "string", enum: ["memory", "skill"] },
    status: { type: "string", enum: ["draft", "active", "stale", "retired", "revoked"] },
    query: { type: "string", maxLength: 200 },
    sort: { type: "string", enum: ["helpful", "updated", "human_up", "human_down", "adoptions", "hits", "reads", "inapplicable", "failure", "unrated"], default: "helpful" },
    order: { type: "string", enum: ["desc", "asc"], default: "desc" },
  }),
  {
    ...get("/canvases/{id}/knowledge", "任务关联知识：按任务创建、修订或使用的固定版本判定可见性", {
      ...page,
      kind: { type: "string", enum: ["memory", "skill"] },
      query: { type: "string", maxLength: 200, description: "分页前按固定标题、可见的当前标题或逻辑键匹配，不区分大小写" },
    }),
    description: "历史原文缺失或不可读时 pinned_content_missing 为 true，title、pinned_title 和 pinned_summary 为空。没有可见的生效版本时，current_*、generation 和 updated_at 均为空。",
    responses: {
      "200": {
        type: "object", required: ["items", "next_offset"],
        properties: {
          next_offset: { type: "integer", nullable: true },
          search_incomplete: { type: "boolean", description: "仅首次搜索无匹配且部分可见历史标题不可读时返回 true" },
          items: {
            type: "array",
            items: { type: "object", required: Object.keys(taskKnowledgeFields), properties: taskKnowledgeFields },
          },
        },
      },
    },
  },
  get(prefix + "/activity", "项目知识来源、积累、复用/反馈摘要及分页整理工作；反馈不是质量认证", {
    limit: { type: "integer", minimum: 1, maximum: 50, default: 10 }, offset: page.offset,
  }),
  get("/skill-observability", "全局跨项目只读业务 Skill 加载观测统计：按调用方可见项目集聚合目录范围、统一任务漏斗、项目拉取率分桶与全量目录 Skill 生效清单；分离关键词搜索与目录浏览；支持 section=full|summary|core|details 按需分节加载并返回 skill_counts 与 loaded_sections；无权返回 403，不可用返回 503", {
    since: { type: "string", format: "date-time" },
    until: { type: "string", format: "date-time" },
    version: { type: "string", minLength: 1, maxLength: 128 },
    job_type: { type: "string", minLength: 1, maxLength: 64 },
    section: { type: "string", enum: ["full", "summary", "core", "details"], default: "full" },
  }),
  get("/projects/{id}/skill-observability", "只读业务 Skill 加载观测统计（#1850）：分列项目 Skill、可信外部来源目录（快照与当前实时可读性）、project-memory 与内置控制说明；返回观察组分子分母、独立归档覆盖率及环节状态；支持 section=full|summary|core|details 按需分节加载并返回 skill_counts 与 loaded_sections；缺失请求证据与缺失反馈显式保持未知，不回填零；无权/撤销返回 403，不可用返回 503", {
    since: { type: "string", format: "date-time" },
    until: { type: "string", format: "date-time" },
    version: { type: "string", minLength: 1, maxLength: 128 },
    job_type: { type: "string", minLength: 1, maxLength: 64 },
    section: { type: "string", enum: ["full", "summary", "core", "details"], default: "full" },
  }),
  get(prefix + "/backfill", "只读查询历史任务沉淀：来源登记/采集/跳过审计与旧收尾状态；不判定资格、不触发整理", {
    ...page,
  }),
  get(prefix + "/closeout/{rootId}", "按原任务轮次只读查看知识沉淀，建议正文按来源和目标权限显示", {
    limit: { type: "integer", minimum: 1, maximum: 20, default: 10 }, offset: page.offset,
  }),
  post(prefix + "/closeout/{rootId}/evaluate", "送评一条原画布候选（还需读取任务和来源的权限），评测后保留草稿", {
    type: "object", additionalProperties: false, required: ["candidate_ref"],
    properties: { candidate_ref: { type: "string", pattern: "^[a-f0-9]{64}$" } },
  }),
  get(prefix, "项目知识目录（包含候选和历史状态，无人工激活入口；支持 sort=helpful|updated|human_up|human_down|adoptions|hits|reads|inapplicable|failure|unrated 与 order=desc|asc 在分页前按 Agent 有用/更新时间/人工赞踩或当前可见生效版本的采纳/命中/读取/不适用/无用/未评价计数升降序排列，默认 sort=helpful、order=desc 按 Agent 有用评价倒序且同分按更新时间倒序，query 同时检索标题、逻辑键与关键词标签；每项附带当前版本短文摘要 summary、按该版本聚合的 feedback 计数（含 unrated，零记录时各计数为 0）与 human_reviews 人工点赞摘要；每项另附只读 eligibility（挂在条目上、不在 versions 内）：negative_distinct_tasks=建议下架的独立根任务数（failure+next_action=retire+有效原因+可核实时间，按 budgets 根任务去重，仅标题/关键词润色延续原票）、confirmed_negative_distinct_tasks=显式确认采用（adopted=true）且带证据的独立根任务负评数（自动下架唯一负评依据）、last_success_feedback_at=显式成功评价的记录时间、idle_status=unproven|not_elapsed|elapsed（受全局规则阈值控制）、idle_days、idle_basis=provisional|confirmed；资格仅只读投影。登录用户搜索命中单独计入人工访问统计，统计失败返回 human_access_unavailable=true 且不影响检索）", { ...page, kind: { type: "string", enum: ["memory", "skill"] }, status: { type: "string", enum: ["draft", "active", "stale", "retired", "revoked"] }, query: { type: "string", maxLength: 200 }, sort: { type: "string", enum: ["helpful", "updated", "human_up", "human_down", "adoptions", "hits", "reads", "inapplicable", "failure", "unrated"], default: "helpful" }, order: { type: "string", enum: ["desc", "asc"], default: "desc" } }),
  { ...get(prefix + "/receipts", "按原 Job 读取持久操作回执，适用于终态与重启后", { ...page, job_id: { type: "string", format: "uuid" } }), requiredQuery: ["job_id"] },
  get(prefix + "/receipts/{receiptId}", "读取项目范围内持久回执"),
  get(prefix + "/{itemId}", "知识详情、版本、来源、评测审查、使用记录与人工点赞摘要 human_reviews；eligibility 挂在详情顶层（口径同目录接口，只读不写库）；已下架条目另附只读 retirement 投影（retired_reason、宽限期 grace、restorable、protected_references 与 deletion_enabled=false）"),
  get(prefix + "/{itemId}/versions", "分页读取历史版本", page),
  get(version + "/feedback", "某版本的评价计数与明细（时间倒序；outcome=success|failure|inapplicable|unrated，unrated 表示读过但未分类评价；只有所属项目可读，来源引用保持不透明）", { ...page, outcome: { type: "string", enum: ["success", "failure", "inapplicable", "unrated"] } }),
  {
    ...get(version, "读取知识精确版本（来源项目管理权限）"),
    description: "item.title 仅取自所读版本的原文。没有字符串标题时返回 null。human_access 仅含登录用户对本版本的搜索返回次数和成功读取次数，包含本次读取，不参与 Agent 采纳或闲置统计。统计不可用时为 null，正文仍正常返回。",
    responses: { "200": { type: "object", properties: {
      human_access: { type: "object", nullable: true, required: ["search_hits", "reads"], properties: {
        search_hits: { type: "integer", minimum: 0 }, reads: { type: "integer", minimum: 0 },
      } },
      item: { type: "object", properties: { title: { type: "string", nullable: true } } },
    } } },
  },
  get(version + "/grants", "查看精确版本授权"),
  post(version + "/grants", "来源项目授权另一个项目使用精确 Skill 版本，不授权来源资料", {
    type: "object", additionalProperties: false, required: ["grantee_project_id"],
    properties: { grantee_project_id: { type: "string", format: "uuid" } },
  }),
  post(prefix + "/grants/{grantId}/revoke", "不可逆撤销精确授权；新授权不复活旧 Job", reason),
  post(version + "/revoke", "不可逆撤销知识版本并保留历史记录", reason),
  post(prefix, "项目操作员新建人类维护的知识条目（记忆正文或已验证的 Skill 文件包），直接生效并记录作者", {
    type: "object", additionalProperties: false, required: ["kind", "logical_key", "title"],
    properties: {
      kind: { type: "string", enum: ["memory", "skill"] },
      logical_key: { type: "string", minLength: 1, maxLength: 160, pattern: "^[a-zA-Z0-9][a-zA-Z0-9._/-]*$" },
      title: { type: "string", minLength: 1, maxLength: 200 },
      keywords: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 80 } },
      content: { type: "string", maxLength: 12288 },
      files: { type: "object", description: "Skill 文件包；与 content 互斥" },
    },
  }),
  post(prefix + "/{itemId}/versions", "按 expected_version 编辑人类维护的知识，生成新版本并保留历史", {
    type: "object", additionalProperties: false, required: ["expected_version", "title"],
    properties: {
      expected_version: { type: "integer", minimum: 1 },
      title: { type: "string", minLength: 1, maxLength: 200 },
      keywords: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 80 } },
      content: { type: "string", maxLength: 12288 },
      files: { type: "object", description: "Skill 文件包；与 content 互斥" },
      reason: { type: "string", minLength: 1, maxLength: 2000, description: "可选的修订原因；与这一版一起保留" },
    },
  }),
  post(prefix + "/{itemId}/archive", "项目操作员下架知识（retired + archived_by_user），不删除历史版本", {
    type: "object", additionalProperties: false, properties: {},
  }),
  post(prefix + "/{itemId}/restore", "恢复用户下架或在宽限期内的自动下架条目（写持久恢复审计并推进恢复锚点）；超宽限期、评测淘汰与安全撤回不可恢复", {
    type: "object", additionalProperties: false,
    properties: {
      reason: { type: "string", minLength: 1, maxLength: 2000, description: "可选的恢复说明，写入持久审计" },
    },
  }),
  get(prefix + "/{itemId}/human-reviews", "分页查看知识条目的人工点赞、踩与评语列表及当前操作者投票状态；仅用于团队协作与排序，与 Agent 使用反馈和自动淘汰隔离", page),
  put(prefix + "/{itemId}/human-review", "项目操作员为知识条目提交或更新人工点赞（up）/踩（down）及可选评语；每条目每操作者一票，写入持久审计，不计入 Agent 采纳或自动淘汰", {
    type: "object", additionalProperties: false, required: ["vote"],
    properties: {
      vote: { type: "string", enum: ["up", "down"] },
      comment: { type: "string", maxLength: 1000, nullable: true, description: "可选评语；传 null 或空串可清空已有评语，省略则保留原评语" },
    },
  }),
  del(prefix + "/{itemId}/human-review", "项目操作员撤回自己对该知识条目的人工点赞或踩与评语（幂等，写持久审计）"),
];

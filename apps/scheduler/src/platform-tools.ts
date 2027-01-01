import { SHARED_ASSETS_READONLY_ROOT } from "./domains/shared-assets/catalog.js";
import { HUMAN_RESOURCE_PREFLIGHT_GUIDANCE, PLATFORM_CONTROL_HTTP_BOOTSTRAP } from "./platform-control-skill.js";

export function roleInstructionHeading(roleKind: string | null | undefined): string {
  return roleKind === "hub" ? "# DeepSonar Hub" : roleKind === "system" ? "# DeepSonar 系统角色" : "# DeepSonar Worker";
}

const PLATFORM_TOOL_USAGE: Record<string, string> = {
  submit_task_knowledge_suggestion: [
    "### `submit_task_knowledge_suggestion` — 登记本轮可复用的项目知识建议",
    "- 仅在业务工作完成后、调用 mark_job_done 前使用。按当前能力发现的 Schema 提交至多两项带本次执行证据的通用结论或方法，或提交 no_new 与空 items。没有可复用的结果可省略此步。",
    "- evidence_refs 复制 emit_fact 成功回执中的 knowledge_source_refs 条目（kind 和 ref），内容哈希由平台绑定。修订时在 target 中填入本次读取 Memory 或拉取 Skill 返回的 usage_ref。只写经过核验且可共享的项目知识。建议登记失败时照常完成业务。",
  ].join("\n"),
  search_project_knowledge: [
    "### `search_project_knowledge` — 检索本 Job 冻结的项目知识目录",
    "- 参数（均可选）：`kind`（`memory|skill`）、`query`（空格分隔的中英文多词，≤200 字符）、`keywords`（最多 10 项）、`cursor`、`limit`（1..20，默认 10）。省略 `query` 分页浏览全部目录。",
    "- 作用：返回受控标题、摘要、`item_id`、`version` 与 `hash`。仅检索不计为使用，不产生评价义务。",
    '- 示例：`{"kind":"memory","query":"鉴权 边界","limit":10}`',
  ].join("\n"),
  read_project_knowledge: [
    "### `read_project_knowledge` — 按精确版本与哈希读取单条项目知识正文",
    "- 参数（均必填）：`item_ref`（复制自搜索结果 `item_id`）、`version`（正整数）、`expected_hash`（64 位小写 hex，复制自 `hash`）。",
    "- 作用：返回受控知识正文、`usage_ref` 与非阻塞 `feedback_hint`。实际采用后，携带 `usage_ref` 调用 `record_knowledge_feedback`。",
    '- 示例：`{"item_ref":"<uuid>","version":1,"expected_hash":"<64-hex-sha256>"}`',
  ].join("\n"),
  record_knowledge_feedback: [
    "### `record_knowledge_feedback` — 评价本 Attempt 实际采用的项目知识或 Skill 版本",
    "- 参数：`usage_ref`（来自本轮 `read_project_knowledge` 或 `pull_skill` 回执）、`outcome`（`success|failure|inapplicable`）、`next_action`（`reuse|reevaluate|revise|merge|retire`）、`reason`（非空）、`evidence_refs`（至少 1 条含 `kind`/`ref`/`content_hash` 的实证引用）；可选 `adopted`（实际采用时传 `true`）。",
    "- 边界：仅在实际采用且有可核查证据时调用。未采用、效果不明或缺少证据时跳过，平台自动记为未知，评价失败不阻塞完成。",
    '- 示例：`{"usage_ref":"<uuid>","outcome":"success","next_action":"reuse","adopted":true,"reason":"按条目鉴权前提定位绕过路径","evidence_refs":[{"kind":"fact","ref":"<uuid>","content_hash":"<64-hex-sha256>"}]}`',
  ].join("\n"),
  list_available_roles: [
    "### `list_available_roles` — 查询 Hub 当前可派发角色",
    "- 参数：无参数，调用时传空对象 `{}`。",
    "- 时机：Hub 判断需要派发 Worker 时先调用；返回本 Job 从数据库冻结的角色 name、title、description。只允许原样使用返回的 name。",
    "- 边界：结果只含 `kind=role` 且当前项目启用的角色，不含 verify、report、hub_reason 或其他 system/hub 角色。不得用记忆补充角色名。",
    "- 示例：`{}`",
  ].join("\n"),
  list_available_agent_clis: [
    "### `list_available_agent_clis` — 查询 Hub 当前可提案的 Agent CLI",
    "- 参数：无参数，调用时传空对象 `{}`。",
    "- 时机：Hub 派发 Worker 前调用；返回本项目已启用的 Agent CLI（pi / dsh）及软缺省标记。pi_extensions 给出版本、兼容镜像及出网要求，仅可将 available=true 且镜像匹配的 id 写入 pi_extension_ids。",
    "- 边界：intent 可选字段 `agent_cli` 只能原样使用返回值；省略时平台用项目软缺省或 RoleConfig 回退。不得猜测或使用未启用 CLI（`invalid_agent_cli`）。CLI×Provider×镜像在已启用集合内可自由组合。",
    "- 示例：`{}`",
  ].join("\n"),
  list_available_providers: [
    "### `list_available_providers` — 查询 Hub 当前可提案的 Provider 账号",
    "- 参数：无参数，调用时传空对象 `{}`。",
    "- 时机：Hub 派发 Worker 前调用；返回本项目已启用且 active 的 LLM Provider（credential_id、provider、compatible_agent_clis、models 能力目录、max_concurrent / model_concurrency 摘要）。",
    "- 边界：intent 可选字段 `credential_id` / `model_ref` 只能原样使用返回的值；model_requirements 会在 Scheduler 冻结前复核。省略时平台用项目软缺省或 RoleConfig 绑定回退。并发门禁读 Provider 配额，不在角色上配并发。目录外或未启用账号拒绝（`invalid_credential` / `invalid_model`）。",
    "- 示例：`{}`",
  ].join("\n"),
  list_available_skill_sources: [
    "### `list_available_skill_sources` — 查询 Hub 当前可提案的 Skill 源",
    "- 参数：无参数，调用时传空对象 `{}`。",
    "- 时机：Hub 需要按任务组合 Skill/模块时先调用；返回本项目已启用且平台 trusted+enabled 的 Skill 源摘要（id/name/module_count/content hash）。",
    "- 返回平台 trusted+enabled 的 Skill 源摘要；业务 Skill 不会因 RoleConfig.modules_json 为空而自动注入。需要能力时由 Agent 调用 list_available_skills/search_skills，再用返回的 selector/content_hash 调用 pull_skill。",
    "- 示例：`{}`",
  ].join("\n"),
  list_available_skills: [
    "### list_available_skills - list business Skills the Agent can pull",
    "- Return concrete selectors, names, descriptions, plugins, commit_sha and content_hash from platform trusted+enabled Skill sources.",
    "- Use a selector and content_hash returned by this operation with pull_skill; do not guess selectors.",
  ].join("\n"),
  search_skills: [
    "### search_skills - search business Skills the Agent can pull",
    "- Search selectors, names, plugins and descriptions; use the returned selector and content_hash with pull_skill.",
  ].join("\n"),
  pull_skill: [
    "### pull_skill - let the Agent pull one business Skill",
    "- Pass a selector and content_hash returned by list_available_skills or search_skills; success returns bounded files, usage_ref, and (when authorized) a non-blocking feedback_hint.",
    "- Read SKILL.md and referenced files. If authorized for record_knowledge_feedback and you actually apply the Skill with checkable evidence, rate its usage_ref before completion (skip when unused or without evidence). Hash changes, missing modules and invalid selectors are rejected; do not use package installers.",
  ].join("\n"),
  list_available_runtime_images: [
    "### `list_available_runtime_images` — 查询 Hub 当前可提案的运行镜像",
    "- 参数：无参数，调用时传空对象 `{}`。",
    "- 时机：**凡派发 Worker 且任务可能需要非缺省工具链时必须先调用**（移动端 APK、浏览器 CDP、OpenHarmony、多语言动态 PoC 等）；不要凭记忆猜 image_key。",
    "- 返回每条含：`image_key`、`name`、`description`、`compatible_agent_clis`、`purpose`（用途）、`tool_summary`（预装工具）、`not_included`（明确不包含）、`suited_roles`、`suited_evidence`、`selection_hints`（任务→镜像匹配提示）、`capabilities`（能力标签），以及实时 `readiness`（ready/preparing/unavailable/error）、`preparing`、`error_code`、脱敏 `error`、`checked_at`。",
    "- 选择纪律：按本轮任务证据需求匹配 `purpose` / `capabilities` / `selection_hints`（例：APK→mobile，Chromium/CDP→chrome-test，hdc 设备→openharmony-test，Java/Python/Go/Rust PoC→kali-minimal）；再核对角色 CLI ∈ `compatible_agent_clis` 且 `readiness=ready`。intent.`runtime_image_key` 只能原样复制返回的 image_key；省略则按角色缺省镜像。不得填写 OCI/digest/目录外 key（`invalid_runtime_image`）；非 ready 整单拒绝（`runtime_image_not_ready`）。",
    "- 示例：`{}`",
  ].join("\n"),
  submit_runtime_tool_request: [
    "### `submit_runtime_tool_request` — 提报镜像缺少的工具需求（非阻塞）",
    "- 参数：`tool_name`（必填，1..128 字符）、`tool_kind`（`cli|python_package|script|security_tool|other`，默认 `cli`）、`reason`（必填，4..500 字符）；可选 `target_image_key`（省略时默认绑定当前运行镜像）、`suggested_source`（包名/源地址建议）。",
    "- 边界：重复需求按 `(target_image_key, normalized_tool_key)` 自动归并认同（点赞）；同一 Job 重复提交自动去重。本操作仅记录诉求供维护者审议，不会自动安装工具，失败不阻塞主任务。",
    '- 示例：`{"tool_name":"ffuf","tool_kind":"security_tool","reason":"需要并发路径枚举以验证路由鉴权边界"}`',
  ].join("\n"),
  list_capabilities: [
    "### `list_capabilities` — 查询本 Job 可见的 Capability Pack 摘要",
    "- 参数（均可选）：`scope`（builtin|global|project|task|session）、`limit`、`offset`。",
    "- 返回 id、version、digest、scope、summary。不要把摘要当成完整契约；需要输入/输出/权限/预算时再 describe_capability。",
    "- 边界：结果只含内置 Pack、已信任模块源和当前 Job 的 RoleConfig 投影；不能扩大冻结权限。",
    '- 示例：`{}` 或 `{"scope":"builtin","limit":20}`',
  ].join("\n"),
  search_capabilities: [
    "### `search_capabilities` — 按任务搜索可用 Capability Pack",
    "- 参数：`query`（必填，1-200 字符）；可选 `scope`、`limit`。",
    "- 时机：不知道 RoleConfig 内部 selector 时，先搜索再 describe。",
    '- 示例：`{"query":"surface map"}`',
  ].join("\n"),
  describe_capability: [
    "### `describe_capability` — 读取一个 Pack 的机器契约",
    "- 参数：`id`（必填）；可选 `version` 或 `digest` 以钉住已发现条目。",
    "- 返回完整 Manifest（inputs/outputs/permissions/budget/failure_policy）。未知 id 返回 RepairFeedback，不要猜测。",
    '- 示例：`{"id":"repository.surface_map"}`',
  ].join("\n"),
  validate_composition: [
    "### `validate_composition` — 校验 Pack 组合是否可被当前 Job 接受",
    "- 参数：`pack_manifest`（必填，deepsonar.capability-pack/v1 草案，不要带 digest）；可选 `selectors`。",
    "- 不能新增 platform_tools、凭据、镜像或把 allow_egress 从 false 改成 true。缺失/冲突/未信任模块返回 RepairFeedback。",
    '- 示例：`{"pack_manifest":{"schema":"deepsonar.capability-pack/v1","id":"task.surface","version":"0.1.0","scope":"task","summary":"组合已准入的入口梳理","capabilities":["repository.surface_map"],"inputs":[{"name":"target","schema":"string","required":true}],"outputs":[{"name":"surface_map","artifact_schema":"fact.surface_map"}],"permissions":{"platform_tools":["emit_fact"],"allow_egress":false},"budget":{"max_attempts":3},"failure_policy":{"correctable":true,"replay":"same_session"}}}`',
  ].join("\n"),
  preview_materialization: [
    "### `preview_materialization` — 预览 Pack 物化与冻结 digest",
    "- 参数与 `validate_composition` 相同；成功时返回冻结 digest、解析后的 selectors/modules 和权限投影。",
    "- 这是 dry-run，不会改 RoleConfig，也不会激活 task Pack。",
    '- 示例：`{"pack_manifest":{...},"selectors":["<source-uuid>:whitebox/authz"]}`',
  ].join("\n"),
  emit_progress: [
    "### `emit_progress` — 上报过程进度",
    "- 参数：`message`（必填，当前动作或阶段结论，1-2000 字符）；`percent`（可选，0-100）。",
    "- 时机：开始关键阶段、获得阶段结论或遇到耗时步骤时调用；可以多次调用，但不要用它提交最终结果。",
    '- 示例：`{"message":"已定位认证入口，正在追踪会话校验链路","percent":35}`',
  ].join("\n"),
  emit_fact: [
    "### `emit_fact` — 增量提交可验证事实",
    "- 仅当本 Job 的冻结快照带 task_contract 时，无 Finding 的工程交付或有界阴性结果才用 artifact.task_result（无契约的普通任务不支持 task_result，改用普通 Fact 记录有界结果并按完成协议收口，不要改写 payload 或换 key 去补契约）：schema_version:1、kind(delivery/negative_result/blocked/not_executed)、task_contract_sha256、target、与契约一致的baseline、criterion_ids、method、observed、limitations、evidence_refs。先保存本 Job/Attempt 含留存文件 URI/hash 的原始证据，再引用其 Fact；delivery/negative_result 必须有证据，未执行或受阻写对应 kind 和限制。结果是待评声明，不是成功；不得将预算耗尽、工具失败写成阴性，也不必创建假 Finding。不能混用 goal_review/verification 或自选 artifact_key。",
    "- 独立目标评审使用冻结 task_goal_review 指派，通过 artifact.goal_review 提交整个指定判据的 expected/actual/rationale、限制和本 Job Fact 引用；先保存含本 Attempt 保留文件 URI/hash 的独立证据。没有指派不能自评，satisfied 不等于整体完成或赏金资格。",
    "- 直接参数：`title`（至少 2 个非空白字符）；`description`（至少 16 个非空白字符）；`quantities`（可选，最多 20 条 `{value, unit, basis, ref?}` 数值口径，承重数字必须声明）；`artifact`（可选，通用 Artifact：kind/schema_version/claims/evidence/relations/extensions）；`verification`（可选，仅 Hub 回弹补证 Job 接受）。Plan v2 子任务的 `artifact.extensions[\"plan.output\"]` 必须通过 `emit_fact` 提交，附 `/workspace/...` 普通文件 `uri` 与真实 64 位小写 hex `sha256`（单文件 1B..2MiB、单次 Attempt 合计 <= 8MiB），由平台在接纳前自动留存到当前 Attempt 并返回校验反馈。也可只传 `payload_file`，值为 /workspace 下的安全相对路径。",
    "- 长内容先 Write 完整 JSON 到 /workspace，再只传 `payload_file`；明确大小/截断拒绝按 repair 修正，结果未知按该 operation 契约查询回执或状态；禁止用故意缩短的语义内容重试。",
    "- `verification` 字段：`finding_id`、`evidence_kind`（review|test）、`outcome`（supports|refutes|inconclusive）、`subject_revision` 必填；test 还应含 `steps`、`expected`、`actual`（或 artifact_refs）。review/test 用 `attempted_refutation` 字符串数组记录实际尝试的反例或阴性对照；不得从 limitations 推断反证尝试。`verification.vulnology` 是提交 Lean 4 形式化验证的唯一权威入口：`rule`/`cwe` 仅限参数 schema 枚举（策略规则 `finding.gate`/`platform.oracle`/`claim.gates`/`severity.matrix`、`mech.*` 或 43 项受支持 CWE），配非空已核实 `evidence`；要达成 `proved`（`formal_verified=true`）须在 `sources` 附受管 `cas_blob`（`blob_uri`+`sha256`）或冻结工作区文件 SHA-256。严禁自造规则名或伪造布尔前提。没有目标 Finding 的普通测试提交普通 Fact，不传 verification、不编造 finding_id。",
    "- 时机：每得到一个不在画布中的原子事实立即调用；单 Job 最多 100 条。description 写明证据、来源、推理边界和仍未知内容。",
    '- 普通示例：`{"title":"登录接口使用独立限流键","description":"证据：apps/api/login.ts:42 以 IP 生成键；来源：本地源码；未知：反向代理是否覆盖客户端 IP。"}`',
    '- 补证示例：`{"title":"实测复现未授权读取","description":"步骤与响应见 verification","verification":{"finding_id":"<uuid>","evidence_kind":"test","outcome":"supports","subject_revision":"app@abc123","steps":["构造请求","观察响应"],"expected":"拒绝","actual":"返回其他租户数据","attempted_refutation":["同一身份访问自己的记录作为阴性对照，跨租户仍可读取"]}}`',
  ].join("\n"),
  emit_finding: [
    "### `emit_finding` — 增量提交通用 Finding",
    "- **提交前查重**：若本 Job 非盲审且已授权 `graph_query`，提交前必须先调用 `graph_query({\"kind\":\"findings\",\"scope\":\"project\",\"query\":\"<上游 Bug 号/修复提交/关键词>\",\"location\":\"<文件路径>\",\"limit\":10})` 核对同项目（含往轮画布）是否已存在同上游 Bug、同修复提交或同位置同根因记录（包括已 `refuted` / `rejected_fp` 的候选），避免重复申报。服务端接受提交后会在回执中返回 `finding_id` 与非阻断 `duplicate_candidates` 提示，若命中已有同源记录，后续勿继续重复提交，可在 `emit_fact` 中补充新证据或差异说明。",
    "- 已冻结任务契约时，先 emit_fact 保存观察，再提交 outcome_claim（schema_version:1、task_contract_sha256、target、可选baseline、criterion_assessments、evidence_refs；赏金附加rule_assessments）。criterion_assessments 使用 criterion_id、result(matches/does_not_match/unknown) 和同任务 Fact UUID。目标、范围、证据及排除项必须评估，至少关联一项 acceptance 判据；matches 仅表示贡献关联，不代表完成全部判据。未知补证，无关或排除只留观察；准入仅产生研究候选。高置信提交资格另需独立复核、可复现证据、攻击链和已知问题适用性，不能用分数替代。",
    "- 来源身份限定在本 Job 的 profile/title/location/rule_id；相同来源重复提交须保持内容一致，内容冲突明确拒绝。当前不支持修订，补充验证证据请用 emit_fact 引用已有 Finding；不要改标题伪造修订或继承其它 Job 的验证状态。",
    "- 直接参数：`title` 至少 8 个非空白字符、`summary` 至少 32 个非空白字符；severity 只能是 `low|medium|high|critical`。`location`、`rule_id`、`quantities`（可选数值口径）、`vulnology`（可选 Lean 4 形式化验证请求：`rule`/`cwe` 至少一项与非空已核实 `evidence`，可选 `expect` 和 `sources`）、`deterministic_poc`（可选 100% 域无关托管确定性复现规范，含 `runtime_image_key`、`subject_revision`、`replay_command`、`expected_oracle` 与独立阴性 `control_baseline`）可选。`security.vulnerability` 候选必须附带至少 1 条可定位的实证证据引用（`evidence_refs` 或已关联实证句柄，拒绝仅凭弱信号占位符提交）；安全 Finding 确认需要结构化 `impact`（明确拆分 `observed_impact` 本轮实证影响与 `potential_impact` 潜在未验证影响，可选 `severity_rationale` 仅依据实证影响定级，或提供 `impact_flow` / `impact_waiver`），不能只把影响写进 summary。也可只传 `payload_file`，值为 /workspace 下的安全相对路径。",
    "- 长内容先 Write 完整 JSON 到 /workspace，再只传 `payload_file`；明确大小/截断拒绝按 repair 修正，结果未知按该 operation 契约查询回执或状态；禁止用故意缩短的语义内容重试。",
    "- 时机：有具体位置、触发路径和证据的安全问题一经确认就调用；单 Job 最多 20 条。是否派生 verify 由调度器按冻结规则决定，请求里不要带建议字段。",
    '- 示例：`{"title":"重置令牌可重复使用","severity":"high","location":"src/auth/reset.ts:88","evidence_refs":["src/auth/reset.ts:88"],"summary":"成功重置密码后令牌仍未失效，使用同一令牌再次提交请求可修改目标账户密码，导致账户可被重复接管。","rule_id":"AUTH-RESET-REPLAY","impact":{"attacker_entry":"持有已使用重置令牌的攻击者","victim_resource":"目标账户密码与会话","observed_impact":"使用已消耗的同一重置令牌第二次提交密码修改请求返回 200 并实际覆盖了目标测试账号密码","impact_flow":"重放未失效令牌再次修改密码并接管账户","severity_rationale":"基于本轮实测重放令牌二次改密成功（observed_impact）定级为高危"}}`',
  ].join("\n"),
  submit_hub_decision: [
    "Optional role_prompt overrides the selected Worker's business instructions for that Job only; it never mutates persistent RoleConfig or expands platform permissions.",
    "Omit role_prompt to inherit the selected role's RoleConfig instructions; when supplied, it is frozen into the newly created Worker Job snapshot.",
    "### `submit_hub_decision` — 提交 Hub 决策",
    "- 参数只能三选一：`complete: {from, description}`，或 `intents: [{from, role, description, prompt}]`，或 `payload_file: \"相对路径\"`（读取 /workspace 下预先 Write 的 JSON）。",
    "- `from` 只能填写本 Job 已投影的 root/fact/finding id（YAML 注入或 `graph_query` 返回的 `referable_ids`）；`role` 只能原样选择本轮 `list_available_roles` 的 name（英文 id）；可选 `runtime_image_key` / `agent_cli` / `credential_id` 只能原样来自本轮对应 list_available_* 目录；`description` ≥8 字符；`prompt` ≥32 字符且必须让全新 Worker 可独立执行。",
    '- 多意图或长 prompt 时**必须**用 `payload_file`：先 Write 完整 JSON（根对象含 complete 或 intents），再 `{"payload_file":"hub_decision_payload.json"}`。直接塞大 JSON 可能截断并返回 HTTP 错误响应。',
    "- 已接受决策每个 Job 只能一个；不得用新 key 或改内容新建另一提案，契约明确支持时可原样传输恢复。拒绝按 repair.category/next_action 处理，结果未知按该 operation 契约查询回执或状态；不要与 `request_human` 混用。",
    '- 完成示例：`{"complete":{"from":["<fact-id>"],"description":"目标已由引用证据完整覆盖。"}}`',
    '- 派发示例：`{"intents":[{"from":["<root-id>"],"role":"explore","description":"确认目标材料与版本","prompt":"定位任务目标的权威材料，记录版本、来源和仍缺失的信息；只提交新增事实。"}]}`',
    '- 大 payload 示例：Write `/workspace/hub_decision_payload.json` 后调用 `{"payload_file":"hub_decision_payload.json"}`',
  ].join("\n"),
  submit_plan: [
    "### `submit_plan` — 提交版本化执行计划（Plan 协议）",
    "- 历史 v1 只用于读取/保留旧审计；新执行必须提交 `plan.v=2`，并同时提交 v2 `execution_route` revision。v2 包含 `objective_id`、`objective_revision`、`route_revision`、平台冻结或派生的 `goal`、`completion`、`budget`、`tasks` 和 `open_questions`。",
    "- 首次提交前调用 `graph_query({\"kind\":\"plan_objective\"})` 读取完整目标（用户显式目标 `origin=user`，或无用户目标时由 Scheduler 按项目规则派生的 `origin=scheduler_default`、`require_operator_attestation=false` 默认目标）并原样复制目标/完成策略/预算字段；模型不得修改或放大预算。",
    "- 每个 task 需要稳定 `id`、`title`、`role`、`description`、`prompt` 和非空唯一的 `expected_outputs`；可用 `from` 引用当前画布 UUID，`depends_on` 只能指向本计划内其它 task id。",
    "- Scheduler 会在当前 Hub owner 事务内复用既有 Intent 准入和 Job/Attempt 生命周期；拒绝的路线不会产生部分 child Job。",
    "- v2 只允许修改当前目标版本中尚未派发的 task；依赖需要成功的最新 Attempt、通过 `emit_fact` 提交且精确匹配 expected_outputs 的 `plan.output` Artifact extension（`/workspace/...` 证据文件由平台自动留存），以及 manifest/实际留存字节 SHA 校验。旧目标版本、PlanResult 和 done-only 均不能替代输出。`require_operator_attestation=false` 时 DAG 完成后按常规 Verify/报告门收口；`require_operator_attestation=true` 时另须全部必要判据的操作员正向评价。",
    "- 示例（UUID/SHA 仅为占位，须使用当前读取结果）：`{\"plan\":{\"v\":2,\"objective_id\":\"<objective-uuid>\",\"objective_revision\":\"1\",\"route_revision\":\"1\",\"goal\":\"确认认证入口与会话校验\",\"assumptions\":[],\"tasks\":[{\"id\":\"explore-auth\",\"title\":\"梳理认证登录入口\",\"role\":\"explore\",\"description\":\"定位登录与会话校验\",\"prompt\":\"定位任务目标的权威材料并记录仍缺失的信息。\",\"from\":[\"<root-uuid>\"],\"depends_on\":[],\"inputs\":[],\"expected_outputs\":[\"入口清单\"]}],\"completion\":{\"mode\":\"all_tasks\",\"description\":\"每个任务都必须留下当前结构化输出\",\"required_outputs\":[]},\"budget\":{\"max_tasks\":4,\"max_rounds\":3,\"max_no_progress_rounds\":2,\"max_parallel_tasks\":1},\"open_questions\":[]},\"revision\":{\"v\":2,\"kind\":\"execution_route\",\"plan_job_id\":\"<hub-job-uuid>\",\"objective_id\":\"<objective-uuid>\",\"expected_objective_revision\":\"1\",\"expected_route_revision\":\"0\",\"expected_plan_sha256\":null,\"rationale\":\"按当前证据开始有界执行\"}}`",
  ].join("\n"),
  submit_plan_result: [
    "### `submit_plan_result` — 提交计划执行结果",
    "- v1 结果只用于历史审计；v2 必须带 `objective_id`、`objective_revision`、`route_revision`、当前 raw Plan 的 `plan_sha256`，并且这些 identity 必须完全匹配当前 Plan owner。",
    "- `outcome` 为 continue|complete|blocked|needs_human；非 continue 必须带 `termination_reason`。`execution` 只是模型提案，成功 Job 的结构化输出才可释放依赖。",
    "- blocked/needs_human 只会沿既有 Scheduler 停止/人工路径收口；complete 仍需满足当前 Plan 的输出、Verify 和报告门禁，不能绕过 Hub complete。",
    '- v2 示例（SHA 仅为占位）：`{"v":2,"objective_id":"<objective-uuid>","objective_revision":"1","route_revision":"1","plan_sha256":"<64-hex-sha>","outcome":"continue","summary":"入口已定位，下一步需要动态验证会话。","execution":[{"task_id":"explore-auth","status":"running"}]}`',
  ].join("\n"),
  mark_job_done: [
    "### `mark_job_done` — 正常结束 Job",
    "- 普通 Worker 参数：`summary`（必填，至少 8 个非空白字符，最多 8192 UTF-8 字节）；不得传 `verdict`。",
    "- report 的 `summary` 最多 8192 UTF-8 字节；可容纳完整正文时，使用五类状态的二级标题，每个 Finding ID 在正确章节恰好出现一次。长报告只提交有界摘要；Scheduler 从冻结输入生成完整确定性模板，保留全部 Finding ID 和数值口径，不要求把全部 Finding 压进 summary。若携带 `report_citations`，所引共享资产必须属于本 Attempt 已确认交付的原件（未交付候选不得冒充本次已读原件）。",
    "- verify 参数：`summary` 与 `verdict` 均必填；verdict 只能是 `confirmed|rework|needs_human|refuted`。仅风险取舍用 needs_human，同时提供 category=risk_acceptance 和单项决定 single_decision。",
    "- `confirmed` 仍须通过 Scheduler 硬门（成功来源 Job、finding_id / subject_revision / ownership / expected / actual / outcome，以及冻结策略要求的独立 review/test、attempted_refutation 和安全 Finding impact）；普通文本不算验证。不满足时会记为 rework 并回弹 Hub。",
    "- `rework` 必须提供非空 `missing_evidence` 字符串数组，逐项列出缺失证据，并在 summary 解释补证目标。",
    "- 时机：所有增量 fact/finding 已提交且任务确实收尾后只调用一次。Hub 必须先调用 `submit_hub_decision`。",
    '- 普通示例：`{"summary":"完成入口梳理并提交 3 条新增事实；未覆盖移动端客户端。"}`',
    '- verify 示例：`{"summary":"在受影响版本复现未授权读取，响应包含其他租户记录。","verdict":"confirmed"}`',
    '- rework 示例：`{"summary":"缺少运行时复现；仅有同源静态描述。","verdict":"rework","missing_evidence":["runtime_test"]}`',
  ].join("\n"),
  request_human: [
    "### `request_human` — 请求人工介入并结束本轮",
    HUMAN_RESOURCE_PREFLIGHT_GUIDANCE,
    "- 必填参数：`reason`（8-2000 字符）、结构化 `subject`，以及严格 `guidance` 对象；guidance 只能含 `question`（8-240 字符）、`required_action`（8-2000）、`reply_instructions`（8-2000）和 `after_reply`（8-1000）。未知字段、空值和缺字段均拒绝。",
    "- Finding 阻塞：`subject={type:\"finding\",finding_id,subject_revision}`；只允许当前项目、当前画布且未被最低严重度策略豁免的 canonical Finding。",
    "- 平台阻塞：`subject={type:\"platform_blocker\",kind}`；kind 只能是 authorization|credential|high_risk_action|business_decision。",
    "- 先写清问题、缺少的输入、它对当前任务的影响和需要人作出的具体决定；`required_action` 逐项说明可执行操作和已核实的位置，未知时说明未知；`reply_instructions` 给出回复格式及拒绝或暂不提供的选择；`after_reply` 说明收到不同回复后的业务计划。",
    "- 凭据只请求使用当前已知治理配置中的非秘密引用；不得回显、索取或让人粘贴秘密，也不得捏造配置入口。回复不扩权、不能代替 ACK 或表示任务完成，恢复仍需原权限、预算、期限及效果准入；平台可对账故障不得伪装成用户业务决策。",
    "- 接纳后停止业务执行，不再提交完成或冲突终态；契约支持的原样传输恢复不授权继续业务，明确拒绝时按 repair 处理。",
    "- 可选 `openui_form`（OpenUI Lang，`root = InterventionForm(title, summary, riskLevel, items)`，≤16000 字符）：存在多选项业务决定、授权确认或核对清单时建议同时填写。允许组件：`ContextBrief`、`DecisionChoice`、`ChecklistConfirm`、`TextInput`、`RiskNotice`，且至少含 1 个交互字段；不得要求明文密钥、密码或令牌，凭据引用字段名必须以 `_ref`/`_id`/`_name` 结尾。",
    '- 平台阻塞示例：`{"reason":"缺少当前 Job 已授权的隔离测试凭据引用，无法安全连接测试环境。","subject":{"type":"platform_blocker","kind":"credential"},"guidance":{"question":"能否通过已知的治理配置提供经授权的只读凭据引用？","required_action":"在组织已知的凭据治理配置中核对并准备最小只读引用；若没有已知配置入口或引用，请明确说明无法配置，不要猜测入口或粘贴秘密。","reply_instructions":"按“结果：已配置/未配置；凭据引用：非秘密引用或无；用途：隔离测试”回复，不要发送密钥、令牌或密码。","after_reply":"收到后按原 Job 权限复核该引用与任务范围；符合才继续验证，否则保留阻塞。回复不扩权、不构成 ACK 或任务完成。"}}`',
    '- 业务决定表单示例：`{"reason":"人工未提供测试账号凭据；需要决定以有界受阻结果收口，或由人工补充脱敏验证证据。","subject":{"type":"platform_blocker","kind":"business_decision"},"guidance":{"question":"是否接受无会话条件下的有界受阻结果作为交付？","required_action":"请选择方案：A) 接受当前有界受阻结果并按已实测范围收口；B) 在隔离环境完成验证后回传不含明文凭据的证据引用。","reply_instructions":"通过下方结构化表单选择方案，或在自由文本写明方案与引用编号；不要发送密码、令牌或 Cookie 明文。","after_reply":"选 A 按已实测范围收口；选 B 收到引用后按原权限复核并继续。回复不扩权、不构成 ACK 或任务完成。"},"openui_form":"root = InterventionForm(\\"选择收口方式\\", \\"当前缺少隔离测试账号会话，请决定下一步交付口径。\\", \\"medium\\", [choice, note, notice])\\nchoice = DecisionChoice(\\"decision\\", \\"处理方案\\", true, \\"仅用于确认交付口径，不会自动扩权\\", [{value: \\"accept_bounded\\", label: \\"接受有界受阻结果\\", description: \\"按已实测范围与受阻记录收口\\", recommended: true}, {value: \\"provide_evidence\\", label: \\"人工补充脱敏证据\\", description: \\"回传不含敏感值的证据引用或编号\\"}])\\nnote = TextInput(\\"evidence_ref\\", \\"补充说明或证据引用（可选）\\", false, \\"如引用编号；仅填非敏感标识\\", true, 500)\\nnotice = RiskNotice(\\"warn\\", \\"安全边界\\", \\"不要提交密码、令牌或 Cookie 原文；回复不构成任务完成。\\")"}`',
  ].join("\n"),
  graph_query: [
    "### `graph_query` — 按需读取本 Job 画布（有界只读）",
    "- 参数：`kind` 必填，只能是 `overview|index|delta|node|edges|findings|finding_detail|evidence|intents`。先用 `overview` 定位并读取 `canvas_revision`，后续轮次优先用 `delta` 只读增量新息；不要试图一次拉全图。",
    "- `delta`：`since_revision`（必填，非负整数字符串，首次取自 `overview` 的 `canvas_revision`，后续仅按每次返回的 `delivered_revision` / `next_cursor` 推进；当 `has_more=true` 时继续携带 `delivered_revision` 续页，禁止在 `truncated=true` 时跳到 `upper_revision`；未完整交付页 `has_more=true` 或 `resync_required=true` 不返回 `hub_decision_revision`，仅在读完末页后发放同快照 `hub_decision_revision`；遇到 `resync_required=true`、`graph_query_cursor_gap` 或 `graph_query_response_too_large` 时不得推进水位，先调用 `overview`/`index` 重同步）与可选 `limit`（≤50）。",
    "- `index`：可选 `node_type`、`status`、`since`、`cursor`、`limit`（≤50）。`node`：`ids`（≤20）。`edges`：`id` 与可选 `direction`/`edge_type`/`limit`（≤200）。`findings`：可选 `scope`（`canvas` 默认 | `project` 跨画布查重只读摘要，仍强制绑定当前 Job 所属项目）、`query`（上游 Bug 号/修复提交/关键词）、`location`（文件路径/位置）、`verify_status`、`unconverged_only`、`limit`（≤30）；跨画布条目仅作查重参考，不进入 `referable_ids`。`finding_detail`：`scope` 固定为 `project`、`finding_id`（必填 UUID），返回单条对齐 compose 种子白名单的有界结构化详情（剔除 7 类凭据键，不倾倒 `raw_json`，不进入 `referable_ids`）。`evidence`：`finding_id`。`intents`：可选 `status`/`limit`（≤50）。",
    '- `findings` 和 `finding_detail` 的 `scope="project"` 查询对 `verify`（含 `verify_finding`）、`review` 和 `independent_review` 盲审任务一律拒绝（422）。请改用 `kind="findings"` 和 `scope="canvas"` 查询当前画布。',
    "- 画布与项目只能来自当前 Job 快照；不要传 `canvas_id` 或 `project_id`（未知字段会被拒绝）。返回含 `referable_ids`、`truncated`、`omitted`、`budget`。`submit_hub_decision` 的 `from` 只能引用本 Job 已经投影过（注入或本次查询）的 id。",
    "- 单 Job 默认最多 40 次、累计 512 KB；超限返回 RepairFeedback `graph_query_budget_exceeded`。",
    '- 示例：`{"kind":"overview"}` 或 `{"kind":"delta","since_revision":"12","limit":50}` 或 `{"kind":"findings","scope":"project","query":"crbug 40068234","location":"src/foo.cc","limit":10}` 或 `{"kind":"index","node_type":"fact","limit":50}` 或 `{"kind":"node","ids":["<uuid>"]}`',
  ].join("\n"),
  list_coverage_frontier: [
    "### `list_coverage_frontier` — 分页查询当前画布或项目级共享覆盖前沿与五态统计",
    "- 参数（均可选）：`scope`（`canvas`|`project`，默认 `canvas`）、`status`（untested|in_progress|tested|blocked|ruled_out）、`surface_kind`（endpoint|module|boundary|role_matrix|asset|other）、`q`（仅 `scope=\"project\"`，按 `item_key`/`title` 子串筛选）、`limit`（`canvas` 1..100，`project` 1..200）、`offset`。",
    "- `scope=\"project\"` 返回全项目五态 `summary` 与按 `item_key` 聚合的跨画布去重提示 `dedupe_hints`；独立盲审任务请求 `scope=\"project\"` 将被 fail-closed 拒绝。",
    "- 不得传 `canvas_id` / `project_id`。覆盖前沿用于规划与去重，不替代 `goal_review` 与 `Verify`。",
    '- 示例：`{"status":"untested","limit":50}` 或 `{"scope":"project","q":"/api/","limit":50}`',
  ].join("\n"),
  upsert_coverage_items: [
    "### `upsert_coverage_items` — 登记暴露面分母并按行锁迁移覆盖状态",
    "- 参数：`items`（1..50 项，每项含 `item_key`、`surface_kind`、`status`，可选 `title`、`evidence_fact_id`、`details`）。",
    "- 边界：所有写入由 Scheduler 事务内校验合法状态迁移并核对 `evidence_fact_id` 属于当前画布 Fact；非法迁移或越权引用返回可修正 RepairFeedback。",
    '- 示例：`{"items":[{"item_key":"POST /api/v1/orders","surface_kind":"endpoint","status":"untested"}]}`',
  ].join("\n"),
  list_shared_assets: [
    "### `list_shared_assets` — 查询本 Job 冻结的授权共享资产目录与交付状态",
    "- 参数（均可选）：`scope`（platform|project|finding）、`prefix`（逻辑 key 前缀）、`query`（匹配路径、summary、labels 与 tags 关键词）、`labels`（精确自定义标签过滤）、`lifecycle`（`canvas_artifact`|`project_reusable`）、`role`（工件角色：`target`|`spec`|`harness`|`config`|`evidence`|`other`）、`tags`（开放领域/环境标签）、`kinds` / `platforms`（单轨自动/人工分类筛选）、`prefer`（`{ kinds, platforms, roles, tags, keywords, prefer_newest }`，仅影响软排序，不扩权不硬隔离）、`sort`（`relevance` / `heat` / `key` / `newest`）、`limit`、`offset`、`cursor`（绑定当前 `shared_assets_revision` 与查询条件的续页游标）。",
    "- **严格区分已交付与未交付候选**：仅对本次 Attempt 已确认交付（`delivered=true`）的条目返回 `read_path` / `mount_path`，未交付候选严禁返回可读路径；已交付文件直接用普通 Read/cat 打开 `read_path`，需要改写时先 `cp` 到 `/workspace`。",
    `- 每次查询实时重验当前权限、项目平台开关与资产活跃状态；若目标条目 \`delivered=false\` 且已获准 \`request_shared_asset\`，按返回配对 \`(version_id, content_sha256)\` 按需补取。Agent 不得用 HTTP/S3/curl 拉取，也没有对象存储凭据；禁止修改 \`${SHARED_ASSETS_READONLY_ROOT}\` 或从共享目录 publish。`,
    '- 示例：`{"kinds":["api"],"prefer":{"platforms":["安卓"],"keywords":["orders"]},"limit":20}`',
  ].join("\n"),
  request_shared_asset: [
    "### `request_shared_asset` — 按需将单条冻结候选交付到只读共享目录",
    "- 参数：`version_id`（必填，UUID）、`content_sha256`（必填，64 位小写十六进制）、`reason`（可选，≤200 字简述用途）。必须携带 UUID `Idempotency-Key`。",
    `- 时机：从 \`list_shared_assets\` 筛选出真正需要读取原件的候选后，成对复制同一条记录的 \`version_id\` 与 \`content_sha256\` 调用本操作；Scheduler 实时复核权限、完整性、租约与额度后，原子发布到只读目录 \`${SHARED_ASSETS_READONLY_ROOT}\` 并返回 \`read_path\`。`,
    "- 边界：仅普通 Worker 角色可用（Hub/Verify/Report/隔离作业一律拒绝）；单文件按 `(attempt_id, version_id)` 去重且只计一次额度。参数或版本/摘要不符时按 `RepairFeedback` 重查 `list_shared_assets` 并换新 `Idempotency-Key` 修正重提；请求超时或结果未知（`effect_pending`/`unknown`）时，仅允许用原 key 调用 `GET /operations/request_shared_asset?receipt_key=<key>` 只读对账，**严禁换新 key 自动重放**。",
    '- 示例：`{"version_id":"<uuid>","content_sha256":"<64-hex-sha256>","reason":"核对认证配置基线"}`',
  ].join("\n"),
  publish_shared_asset: [
    "### `publish_shared_asset` — 发布工作区文件为不可变共享资产",
    "- 参数：`scope`（project|finding）、`source_path`（必填，必须是 `/workspace/` 下的普通工作文件，不能位于平台运行目录或 CLI 用户/配置目录）、`key`（逻辑路径）、`content_type`、可选 `summary`（≤200 字简述用途，便于后续任务检索）、`labels`、`lifecycle`（`canvas_artifact`|`project_reusable`；仅 `scope=project` 在画布内发布时默认 `canvas_artifact`，`scope=finding` 禁止设为 `canvas_artifact` 且默认 `project_reusable`，跨画布复用请显式设为 `project_reusable`）、`role`（工件角色，默认 `other`）与 `tags`（开放领域/环境标签数组，最多 16 个，会自动继承画布环境与镜像标签）。",
    "- 时机：临时草稿放 `/workspace`；代码基线或大目录用 `publish_workspace_snapshot`；可复用的脚本、PoC、补丁或证据用 `publish_shared_asset`。Scheduler 读取工作区文件并经 BlobStore 写入（本地或 S3 兼容存储），Agent 不接触存储后端。",
    "- 边界：仅 running Job 可发布；不能覆盖 human/platform key；Finding scope 仅当本 Job 绑定 finding_id。",
    "- 文件类型/格式不限制：任意扩展名与 MIME 均可（未知类型用 application/octet-stream）；仍受路径安全与大小配额约束。",
    '- 示例：`{"scope":"project","source_path":"/workspace/dist/repro.sh","key":"scripts/repro.sh","content_type":"text/x-shellscript","summary":"最小复现脚本（含阴性对照）"}`',
    '- 二进制/PoC 示例：`{"scope":"finding","source_path":"/workspace/poc/harness","key":"openharmony/poc/harness.bin","content_type":"application/octet-stream"}`',
  ].join("\n"),
  list_workspace_snapshots: [
    "### `list_workspace_snapshots` — 只读查询当前 Canvas 活跃工作区快照摘要",
    "- 参数（均可选）：`kind`（source_baseline|build_and_index_cache|analysis_context）、`limit`（1..50）、`offset`（0..10000）；禁止传 `canvas_id` / `project_id`。",
    "- 边界：仅返回当前 Job 画布的活跃快照元数据（snapshot_id、kind、snapshot_version、content_sha256、mount_path、origin、文件数与大小），自动按角色独立复核边界过滤（review/verify 不可见 analysis_context 与 agent 来源缓存），不暴露对象存储 URI；快照不构成 Fact/Finding。",
    '- 示例：`{}` 或 `{"kind":"source_baseline","limit":10}`',
  ].join("\n"),
  publish_workspace_snapshot: [
    "### `publish_workspace_snapshot` — 发布 Canvas 级不可变只读工作区基线（source_baseline）",
    "- 参数：`source_dir`（必填，`/workspace/` 下的相对目录，不含 `..`、符号链接、硬链接、`.deepsonar` 或凭据文件）、`kind`（当前仅允许 `source_baseline`）、可选 `source_revision`、`repo_ref`、`labels`。",
    "- 边界：仅 running Job 可发布到当前 `(project_id, canvas_id)`；打包、凭据/路径硬拒与摘要计算全部由宿主完成；快照不构成 Fact/Artifact/Finding，也不替代 Verify 硬门。",
    '- 示例：`{"kind":"source_baseline","source_dir":"repo","source_revision":"abc1234"}`',
  ].join("\n"),
  ack_human_message: [
    "### `ack_human_message` — 确认已收到并纳入处理一条人工消息",
    "- 参数：`message_id`（必填，UUID，必须来自注入到本 Job 的人工消息）；`summary`（可选，最多 500 字符，简述如何纳入当前工作）。",
    "- 时机：阅读并纳入该人工消息后调用；平台只有在此 ACK 后才把消息标为「Agent 已确认」。普通文本回复、Session 内容或节点标题都不会被视为确认。",
    "- 边界：只能确认当前 Job 收件箱中的消息；不得猜测 message_id 或确认其他 Job 的消息。每个 message_id 成功 ACK 一次即可。",
    '- 示例：`{"message_id":"<uuid>","summary":"已按补充范围调整探索重点"}`',
  ].join("\n"),
  propose_next_tasks: [
    "### `propose_next_tasks` — 提案下一批推进项目目标的独立任务",
    "- 仅 `goal_dispatcher` 系统角色可用。参数：`tasks`（1..allowed_dispatch_count 项，每项必填 `title`、`content`、`dedupe_rationale`，可选 `kind`（`standard|compose`，默认 `standard`）、`seed_finding_ids`（仅 `compose` 必填 2..8 条去重 UUID）、`allow_egress`、`task_contract`、`environment`、`shared_asset_inputs`）与 `summary`。",
    "- `compose` 护栏：单次唤醒最多 1 个 `compose` 任务；种子必须来自当前项目未否定、非重复原语（≥ 2 个不同去重簇且同组件/相邻攻击面），相同种子指纹在活跃或冷却期内返回可修正 RepairFeedback。",
    "- 配置默认值与不可逆危害：`allow_egress` 省略时自动继承项目规则 `project_runtime_policy.allow_egress`（通常应省略），创建后永久冻结不可中途补开；显式设为 `false` 会禁用要求出网的专用运行时镜像，且在无本地源码/共享资产/工作区快照时锁死画布；项目 `allow_egress=false` 时严禁设为 `true`。`task_contract`、`environment` 与入口 `shared_asset_inputs` 同样创建后冻结。",
    "- 边界：不得重复已有活跃/等待人工/暂停/定时的任务标题，也不得重启用户暂停、定时或归档的任务；所有任务在 Scheduler 单事务内复核目标修订、空闲槽位与契约预检，可修正错误返回 RepairFeedback。",
    '- 示例：`{"tasks":[{"title":"审计支付回调签名校验","content":"核查支付回调接口验签与重放保护，提交可复现事实或安全发现。","dedupe_rationale":"既有任务仅覆盖登录认证，尚未覆盖支付回调模块"}],"summary":"目标驱动派发 1 项支付回调验签审计任务"}`',
  ].join("\n"),
  supersede_blocked_task: [
    "### `supersede_blocked_task` — 在项目既有授权内替换自身派发的不可逆误配阻塞任务",
    "- 仅 `goal_dispatcher` 系统角色可用。参数：`blocked_canvas_id`、`conflict_kind`（`egress_disabled_conflict` / `missing_shared_asset_binding` / `immutable_task_contract_or_env_conflict`）、`reason`（可核查审计说明）与 `replacement_task`。",
    "- 仅替换本轮自身派发且 `self_heal_eligible=true` 的 `waiting_human` 画布。所有等待作业只能有开放的 `platform_blocker/authorization` 请求。有活跃作业、未决外部效果、人工回复或已确认发现时不得替换。",
    "- 必须恢复项目已授权的出网或补挂缺失的项目活跃资产。仅改契约或环境无效。单条任务血缘最多替换 1 次。取消、关闭原请求、归档、重建和审计同事务提交。",
    '- 示例：`{"blocked_canvas_id":"<canvas_id>","conflict_kind":"egress_disabled_conflict","reason":"原画布误冻结 allow_egress=false 导致无法拉取目标源码；项目允许出网，省略该字段重建以继承项目规则。","replacement_task":{"title":"审计支付回调签名校验（继承项目出网）","content":"按项目规则继承出网权限后完成支付回调验签审计。","dedupe_rationale":"替换因误冻结不出网而阻塞的自身派发画布"}}`',
  ].join("\n"),
  enter_idle_sleep: [
    "### `enter_idle_sleep` — 标记项目目标已达成或进入事件驱动休眠",
    "- 仅 `goal_dispatcher` 系统角色可用。参数：`reason_code`（`goal_achieved|waiting_human|insufficient_inputs`）、`reason_detail`（1..1000 字符）与仅 `goal_achieved` 必填的结构化 `achievement_basis`。",
    "- `achievement_basis` 二选一：`{\"kind\":\"finding_threshold\",\"scope\":\"project_cumulative|current_round\",\"severities\":[\"critical\",\"high\"],\"include_archived\":false,\"claimed_count\":<正整数>}` 或 `{\"kind\":\"deliverable_completed\",\"completed_canvas_ids\":[\"<canvas_id>\"]}`。`waiting_human` 与 `insufficient_inputs` 禁止提供 `achievement_basis`。",
    "- 边界：严禁拿跨严重度总数 `confirmed_distinct_clusters` 或已归档项充数；服务端在行锁内实时核验 `claimed_count` 与画布完成态，并对 `round_number > 1` 且本轮零派发零新完成画布直接拦截。核验失败返回 `RepairFeedback`，应改调 `propose_next_tasks` 继续推进。",
    '- 示例：`{"reason_code":"goal_achieved","reason_detail":"第 1 轮完成登录认证与支付回调两项定向审计画布交付。","achievement_basis":{"kind":"deliverable_completed","completed_canvas_ids":["<canvas_id_1>","<canvas_id_2>"]}}`',
  ].join("\n"),
};

/** 生成本 Job 实际授权的平台工具说明；不会向 Worker 展示未授权工具。 */
const PLATFORM_TOOL_CAUTIONS: Record<string, string> = {
  search_project_knowledge: "注意：只返回本 Job 冻结目录元数据，按需复制 item_id、version 与 hash 调用 read_project_knowledge；仅检索不产生评价义务。",
  read_project_knowledge: "注意：item_ref、version 与 expected_hash 必须来自本轮 search_project_knowledge 结果；保留返回的 usage_ref 供实际采用后评价或修订。",
  record_knowledge_feedback: "注意：仅在实际采用该精确版本且具备可核查 evidence_refs 时调用；不得提交 unknown 或臆造证据，缺评与失败均不阻塞任务完成。",
  list_available_roles: "注意：Hub 派发前调用，并原样复制返回的角色 name；不得猜测、缩写或使用已禁用及 system 角色。",
  list_available_runtime_images: "注意：按返回的 purpose/capabilities/selection_hints 匹配任务后原样复制 image_key；只提案 readiness=ready；不得猜测 key 或填写 OCI 引用；无专项需求可省略字段走角色缺省。",
  list_available_agent_clis: "注意：Hub 派发前调用，并原样复制返回的 agent_cli；只能提案项目已启用的 CLI。",
  list_available_providers: "注意：Hub 派发前调用，并原样复制返回的 credential_id 与 models.model_id；模型必须满足本轮 model_requirements；只能提案项目已启用且 active 的 Provider；并发以 Provider 为准。",
  list_available_skill_sources: "Only trusted and enabled Skill source summaries are returned; use list_available_skills/search_skills plus pull_skill to let the Agent pull a business Skill.",
  list_available_skills: "Use only selector/content_hash returned by this operation; empty RoleConfig.modules_json does not preload business Skills.",
  search_skills: "The query must be non-empty; select only a selector returned in this response.",
  pull_skill: "The selector/content_hash must come from the current list/search response; read the returned SKILL.md and references after a successful pull, keep usage_ref, and when authorized for record_knowledge_feedback rate it if actually applied with checkable evidence (non-blocking).",
  list_capabilities: "注意：只使用返回的 id/digest；需要完整契约时再 describe_capability，不要注入或猜测 SKILL.md 全文。",
  search_capabilities: "注意：query 必须非空；只从本轮结果选择 Pack，不得使用记忆中的 RoleConfig selector。",
  describe_capability: "注意：id 必须来自本轮 list/search；version/digest 不匹配会返回 RepairFeedback。",
  validate_composition: "注意：组合不能扩大冻结 Job 的 platform_tools、凭据、镜像或出网；失败时按 RepairFeedback 修正后重提。",
  preview_materialization: "注意：只预览冻结 digest 与模块集合；成功预览不等于已经激活 Pack。",
  emit_progress: "注意：只用于增量进度，可按需多次调用；不能代替最终结果，拒绝按 repair.category/next_action 处理，传输恢复保持原 key 和 payload。",
  emit_fact: "注意：每个新增可验证事实提交一次，禁止用故意缩短的内容重试；明确大小/截断拒绝按 repair 修正为 payload_file，结果未知按该 operation 契约查询回执或状态。",
  emit_finding: "注意：非盲审任务获准查询时，提交前先用 graph_query(kind=findings, scope=project) 查重（同上游 Bug/同位置及已排除记录）；只提交有证据支撑的新 Finding，服务端会返回非阻断 duplicate_candidates 提示；验证是否派生由 Scheduler 决定；明确大小/截断拒绝按 repair 修正为 payload_file，结果未知按该 operation 契约查询回执或状态。",
  submit_hub_decision: "注意：Hub 在 mark_job_done 前调用，complete、intents、payload_file 必须三选一；已接受决策不得用新 key 或修改 payload/revision 新建提案；契约明确支持时可原样传输恢复；拒绝按 repair.category/next_action 处理，结果未知按该 operation 契约查询回执或状态。",
  submit_plan: "注意：v1 只读历史审计；新执行使用 v2 objective/route identity。先调用 graph_query(kind=plan_objective) 读取用户目标或平台按项目规则派生的默认目标并原样复制 goal/completion/budget；Scheduler 会在 Hub owner 事务内复用既有 Intent 准入、Job/Attempt 和 Evidence 路径。拒绝后按 RepairFeedback 修正；不要用新 key 重置预算。",
  submit_plan_result: "注意：v2 结果必须匹配当前 objective、route 和 Plan SHA；模型 execution 不能代替成功 Job 输出。blocked/needs_human 走既有停止路径，complete 仍受 Verify/报告门禁。",
  mark_job_done: "注意：仅主协调 Agent 在所有子代理结束后调用，子代理不得调用；完成提案按持久回执处理；响应丢失先用原 key 查询，persisted_deferred 仅在原 Job/执行器仍活动时按 Skill 用原 key、revision、payload 恢复本地门；明确可修正拒绝才用新 key/下一 revision。",
  request_human: "注意：这是终态人工阻塞请求；reason、subject 和四字段 guidance 均必填。先说明缺失输入、影响和具体决定，再写逐项操作、回复格式/可选决定与回复后的业务计划。凭据只引用已知治理配置，不回显秘密或捏造入口；回复不扩权、不代表 ACK 或完成，平台问题不能伪装为业务决定。接纳后停止；拒绝按 repair.category/next_action 处理，结果未知按该 operation 契约查询回执或状态。有明确选项或确认清单时建议附带可选 openui_form（root = InterventionForm(...)，禁收明文秘密）。",
  graph_query: "注意：先 overview 再收窄；不要用多次查询拼回全图。from 只能引用返回的 referable_ids。超限后收窄查询或改用 overview，不要换 canvas。",
  list_coverage_frontier: "注意：默认按画布分页读取覆盖前沿；可选 scope=project 获取项目级汇总与跨画布去重提示（盲审任务禁止）；只作规划与去重视图，不替代 Verify 与 goal_review。",
  upsert_coverage_items: "注意：仅在当前画布登记与推进暴露面状态；tested/ruled_out 回开须先迁入 in_progress，evidence_fact_id 必须属于当前画布 Fact。",
  list_shared_assets: "注意：仅对已确认交付条目返回 read_path，未交付候选不含可读路径；筛选或游标冲突按 RepairFeedback 修正，确需原件时由 request_shared_asset 按需交付；不得修改共享挂载，也不得通过 HTTP、curl 或 S3 另行获取。",
  request_shared_asset: "注意：只从本轮 list_shared_assets 成对复制 version_id 与 content_sha256；可修正拒绝按 RepairFeedback 修正后换新 Idempotency-Key 重提，结果未知（effect_pending/unknown）只读查询 GET ?receipt_key=<key> 对账，严禁自动重放。",
  publish_shared_asset: "注意：只发布普通 /workspace 工作文件；不得发布平台运行目录或 CLI 用户/配置目录中的内容。仅 scope=project 在画布内发布时默认 canvas_artifact，scope=finding 禁止 canvas_artifact 且默认 project_reusable；跨画布复用工件传 lifecycle=project_reusable 并标注 role/tags。拒绝按 repair.category/next_action 处理，结果未知按该 operation 契约查询回执或状态。",
  list_workspace_snapshots: "注意：按需只读查询当前画布活跃工作区快照摘要；Hub 可将返回的 snapshot_id/content_sha256 显式冻结到后续 intent，独立复核角色自动隔离 maker 主观笔记与缓存。",
  publish_workspace_snapshot: "注意：仅发布 /workspace 下不含符号链接、硬链接与凭据文件的普通目录为只读 source_baseline；快照仅作输入基线，不构成 Fact/Finding。",
  ack_human_message: "注意：只有显式 ACK 才算已确认；message_id 必须来自注入文本，不得用自然语言替代；拒绝按 repair.category/next_action 处理，结果未知按该 operation 契约查询回执或状态。",
  propose_next_tasks: "注意：tasks 长度不得超过本轮 allowed_dispatch_count，不得与已有活跃/等待/暂停/定时任务重复；allow_egress 省略继承项目默认规则且创建后永久冻结，显式设 false 会禁用要求出网的镜像并可能锁死画布；收到可修正拒绝按 RepairFeedback 调整后重提，随后调用 mark_job_done 结束。",
  supersede_blocked_task: "注意：仅限替换自身派发且 self_heal_eligible=true 的 waiting_human 阻塞画布；单血缘硬上限 1 次，严禁越权扩网；成功归档并重建后调用 mark_job_done 结束，不要同时调用 propose_next_tasks 或 enter_idle_sleep。",
  enter_idle_sleep: "注意：goal_achieved 必须附 achievement_basis（finding_threshold 按 active_confirmed_by_severity 实时核验，deliverable_completed 核验画布完成态与新轮次进度），严禁用 confirmed_distinct_clusters 扁平总数充数；waiting_human/insufficient_inputs 禁止附 achievement_basis；被接纳后调用 mark_job_done 结束。",
};

/**
 * Worker 面向的短调用规则——唯一短文案源。传输/发现/幂等/修复细节见 DEEPSONAR_CONTROL_SKILL。
 */
export const PLATFORM_CONTROL_CALLING_RULES =
  "调用规则：只能按静态 `deepsonar-control` Skill，通过 Agent 自身 HTTP 工具直接调用本 Job 已声明并注入的 Job-scoped control API（Runtime Adapter 不代发 HTTP）。决策/Finding/事实/摘要仅以实际 API 调用为准，普通文本不算提交。不得使用其他控制通道、shell 写控制文件或猜测管理路由，也不得在 API 失败后回退。API 返回 `accepted` 只表示 Scheduler 已接收，仍会重验并记账；不得把失败或结果未知当作已上报。结束前核对本轮契约与回执状态。\n\n" + PLATFORM_CONTROL_HTTP_BOOTSTRAP;

/**
 * 精简 HTTP 控制面调用引导：保留端点、鉴权文件、幂等与修订号核心指令，
 * 避免在 initialInput / AGENTS.md / runtime-manifest.json 中重复灌注约 2.6KB 的完整 PLATFORM_CONTROL_HTTP_BOOTSTRAP
 * （完整单处权威文案已驻留系统提示词与静态 deepsonar-control Skill）。
 */
export const PLATFORM_CONTROL_HTTP_BOOTSTRAP_COMPACT =
  "平台清单中的 HTTP operation 不是 CLI 原生工具；优先直接使用平台注入的 `deepsonar-ctl`（单命令走同一 Job 级 HTTP Control API，自动在进程内读 DEEPSONAR_CONTROL_TOKEN_FILE、生成 UUID Idempotency-Key 并为 mark_job_done 附带 X-DeepSonar-Proposal-Revision，永不自动重放 POST）：`deepsonar-ctl capabilities`（或 `--full`）、`deepsonar-ctl schema <op>`、`deepsonar-ctl op <op> [--json '{...}'|--file <path>] [--revision <n>]`、`deepsonar-ctl receipt <op> <uuid>`；底层等价于 GET $DEEPSONAR_API_BASE_URL/agent/capabilities_list 与 POST $DEEPSONAR_API_BASE_URL/operations/:operationId（Authorization: Bearer）。详细回执恢复、repair 与未知效果对账规则见系统提示词「调用规则」与 deepsonar-control Skill。";

export const PLATFORM_CONTROL_CALLING_RULES_COMPACT =
  `调用规则：按静态 deepsonar-control Skill 通过 HTTP 调用本 Job 已授权控制 API，普通文本不算提交。\n${PLATFORM_CONTROL_HTTP_BOOTSTRAP_COMPACT}`;

/** Startup and completion nudges use the same HTTP transport and exact frozen operations. */
export function platformControlPrompt(
  operationIds: readonly string[],
  contract: string,
  options?: { includeBootstrap?: boolean },
): string {
  const rules = options?.includeBootstrap ? PLATFORM_CONTROL_CALLING_RULES : PLATFORM_CONTROL_CALLING_RULES_COMPACT;
  return [rules, `已授权 HTTP operation：${operationIds.join(", ")}`,
    "只按此 allowlist 与能力发现结果调用；业务指令中的示例不增加授权。", contract].join("\n\n");
}

export function platformControlNudge(operationIds: readonly string[], role: "hub" | "verify" | "worker"): string {
  const decision = role === "hub" && operationIds.includes("submit_hub_decision")
    ? "仅决策尚未接受时创建 submit_hub_decision 提案（complete、intents 或 payload_file 三选一）；已接受决策不得用新 key 或修改 payload/revision 新建提案，契约支持时按原回执原样恢复。" : "";
  const knowledgeFeedback = operationIds.includes("record_knowledge_feedback")
    ? "若本轮实际应用过读过的项目知识或通过 pull_skill 拉取的 Skill 且有可核对证据，可在 mark_job_done 前对对应 usage_ref 提交 record_knowledge_feedback（未应用、效果不明或无证据跳过，缺评记未知，不阻塞完成）。" : "";
  const completion = role === "verify" ? "summary 和 verdict（confirmed/rework/needs_human/refuted）" : "summary";
  return platformControlPrompt(
    operationIds,
    `先核对本轮结果、执行状态与原回执，按原结果契约补交尚未接受且已授权的 operation。${decision}${knowledgeFeedback}仅首次提案尚未提交时通过 HTTP 提交 mark_job_done，带上 ${completion}；明确可修正拒绝按 repair 用新 key/下一 revision 修正。已接受提案按原回执处理；persisted_deferred 只按 Skill 恢复原活动执行器的本地门。已接受人工请求则停止业务执行；原样传输恢复不授权继续业务；结果未知按该 operation 契约查询回执或状态，不换 key 或重复已接受效果。`,
    { includeBootstrap: true },
  );
}

export function platformToolGuide(toolNames: string[], options?: { includeBootstrap?: boolean }): string {
  const enabled = new Set(toolNames);
  const incremental = ["emit_progress", "emit_fact", "emit_finding"].filter((name) => enabled.has(name));
  const callingRules = options?.includeBootstrap === false
    ? PLATFORM_CONTROL_CALLING_RULES_COMPACT
    : PLATFORM_CONTROL_CALLING_RULES;
  return [
    callingRules,
    `生命周期：${incremental.length > 0 ? `${incremental.map((name) => `\`${name}\``).join("、")} 可增量调用；` : ""}正常完成以一次 \`mark_job_done\` 或 API 对应 operation 结束${enabled.has("request_human") ? "，人工阻塞以一次 `request_human` 结束，二者不要同时调用" : ""}。平台收到事件后负责实时入库、画布更新、派生与终态处理。`,
    ...toolNames.flatMap((name) => [PLATFORM_TOOL_USAGE[name], PLATFORM_TOOL_CAUTIONS[name]]).filter((entry): entry is string => Boolean(entry)),
  ].join("\n\n");
}

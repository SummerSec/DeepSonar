# 0034. 项目目标驱动的单项目自动补位与旧手工规则后端退役

> 状态：**已采纳**（2026-12-22；Slice 1–3 工程实现落地，schema v99，工程验收以最终提交 Actions 全绿为准；真实模型收益保持 `unknown`）
> 决策日期：2026-12-22
> 同步日期：2026-12-22
> 术语更新（2026-12-28）：本功能对外与系统角色名称已统一为「目标驱动」，原「自动补位 / 目标补位」表述仅作历史决策上下文保留。
> 来源：#1688 / #1689 / #1713 / #1760（已关闭） / #1762（已关闭） / #1764 / [`task-lifecycle.ts`](../../../apps/web/src/task-lifecycle.ts) / [`schema.sql`](../../../database/schema.sql)
> 关联需求：FR-TASK-001、FR-TASK-002、FR-TASK-004、FR-TASK-006、FR-TASK-008、FR-TASK-009、FR-CTRL-001、FR-CTRL-007、FR-CTRL-008、FR-CTRL-009、NFR-UX-001、NFR-SEC-001、NFR-REL-001、NFR-REL-009、CON-001、CON-002、CON-003、CON-004、CON-005、CON-009

## 背景

1. **手工规则表单违背注意力优先原则（NFR-UX-001）**：PR #1713（基于 #1689）落地了服务端周期/事件触发规则与前端配置表单，要求用户为每条规则手工填写 16 个顶层字段及嵌套任务契约（含 5 段 Cron、时区、错过宽限、事件过滤、去重模式、串联深度、窗口上限、前置条件、交付批次与模板变量）。后续 #1760 / PR #1762 试图仅重排前端表单并增加实时中文预览，但未消除人工配置本身，已按维护者决定关闭；PR #1764 先行移除了前端人工规则配置界面。
2. **真实核心场景是状态驱动补位，而非静态定时模板**：用户的核心诉求是「不让人配置规则；当项目内任务完成、阻塞或空闲时，自动派发下一项值得推进的新任务」，让算力在无人值守期间持续产出，且项目目标支持随时修改与多轮连续推进。
3. **现有任务生命周期包含 10 种状态与阻塞口径差异**：[`task-lifecycle.ts`](../../../apps/web/src/task-lifecycle.ts) 定义了 10 种 `TaskLifecycleStatus`（`archived`、`scheduled`、`pausing`、`paused`、`running`、`failed`、`completed`、`reporting`、`analysis_complete`、`idle`），其中 `ACTIVE_TASK_JOB_STATUSES` 当前包含 `waiting_human`。仅凭 `active_count > 0` 会把等待人工回复的阻塞任务误算为占用执行槽位，同时单任务停留在 `idle` 或 `failed` 也会错过旧的事件触发条件。
4. **必须遵守可信内核、不向后兼容与普通调度统一边界**：
   - [ADR 0003](0003-api-only-control.md)（CON-004）要求模型只通过短期 Job Token 向受治理 Control API 提案，不得由 Scheduler 直连模型或开辟第二通道；
   - [ADR 0026](0026-remove-project-task-queue.md)（FR-TASK-008）已移除项目任务队列并统一普通调度，新机制不得重建人工维护的 FIFO 队列；
   - [ADR 0001](0001-no-backward-compatibility.md)（CON-002）要求新机制替代旧手工规则后同批删除旧代码、旧契约与旧表结构，不留两套并存的自动化系统。

## 决策

我们决定采用**「单项目目标驱动自动补位」**替代手工触发规则：由 Scheduler 内核原生观测任务完成、阻塞与空闲信号，在满足护栏与并发空槽条件时，通过受治理系统 Job 结合项目目标、历史任务结果与项目资料自主提案下一项新任务；同步保留只读交付基线核对摘要（`delivery-summary`），彻底退役 PR #1713 引入的后端手工规则表与接口。

### 1. 五条不可妥协边界

1. **零用户规则配置（NFR-UX-001）**：用户只维护项目目标与自动推进开关（填写目标后默认开启，随时可一键暂停），不得要求用户填写 Cron、事件过滤、模板变量、去重键或串联深度。
2. **单项目自治与目标多轮演进**：补位严格限定在单项目范围内，不引入跨项目大模型调度器。项目目标必须支持中途修改（递增 `goal_revision`，刷新状态指纹，不中断在途任务、不改写冻结快照）与多轮连续推进（一轮目标达标或休眠后，输入新目标开启 `round + 1` 并清零本轮无进展计数，同时保留历史轮次与任务结果供只读复用）。
3. **可信内核提案闭环（CON-001 / CON-004 / FR-CTRL-001）**：补位决策必须作为受治理的只读系统 Job 运行，通过短期 Job Token 调用 Control API 提案，非法提案返回 `RepairFeedback` 同会话修正；实际建单必须由 Scheduler 内核在单一事务内复核目标授权（[ADR 0011](0011-trusted-target-authorization.md)）、准入镜像摘要、项目默认环境与并发配额后原子提交。
4. **单次派发粒度随目标交互按需微调，默认 `1` 个**：在设定目标、修改目标或开启新一轮目标的就地编辑底栏提供轻量「任务数量」步进器（2026-12-22 提议默认值：`1`；有效上限受项目剩余空闲并发槽位与内核硬上限双重约束）。用户不修改则直接保存推进，不在项目设置页或全局规则页新增独立配置项，也不附冗长说明。
5. **不向后兼容与只读摘要保留（CON-002 / CON-003）**：新机制落地时，在唯一基线 [`database/schema.sql`](../../../database/schema.sql) 同步删除旧手工规则表（`project_automation_rules`、`project_automation_receipts`、`project_automation_events`）及对应后端路由、定时循环与 Zod 契约；`GET /projects/:id/delivery-summary`、`GET /delivery-summary` 与前端只读交付核对面板保持独立保留。

### 2. 全部任务状态与槽位触发映射

补位引擎必须以 [`task-lifecycle.ts`](../../../apps/web/src/task-lifecycle.ts) 与 [`schema.sql`](../../../database/schema.sql) 的 10 种任务生命周期状态与 10 种 Job 状态为统一口径，**修正槽位统计口径**：计算「当前占用并发槽位」时，必须排除只剩 `waiting_human` 的阻塞任务。

| 任务状态 | 界面文案 | 计入占槽 | 触发补位与语义 |
| --- | --- | --- | --- |
| `completed` / `analysis_complete` | 「已完成」/「分析完成 · 等待报告」 | 否 | 触发补位，检查是否派发后续任务或判定本轮达成 |
| `failed` | 「失败」 | 否 | 触发补位，允许基于失败证据换方向或停止 |
| `idle` | 「空闲」 | 否 | 触发补位，避免任务无活动运行而静默空转 |
| `running`（仅 `waiting_human`） | 「进行中」（等待人工 / 恢复等待） | 否 | 区分两类子态：存在开放 `human_requests` 的真实人工等待进入待人工提示并触发补位其他独立任务；`#1759` 无开放 `human_requests` 的单任务平台恢复等待同样不占槽且不展示虚假人工回复入口，也不将整个项目切为停派 |
| `running`（含 `pending`/`claimed`/`provisioning`/`running`） | 「进行中」 | 是 | 正在占用算力执行，不重复补位 |
| `reporting` | 「生成报告」 | 是 | 正在收尾生成报告，不重复补位 |
| `paused` / `pausing` | 「已暂停」/「暂停中」 | 否 | 尊重人工暂停，不得自动重启原任务；项目仍有空槽时仅允许补位其他独立新任务 |
| `scheduled` | 「定时等待」 | 否 | 等待计划时刻到达，不重复派发原任务 |
| `archived` | 「已归档」 | 否 | 退出调度，不参与补位 |

**空闲槽位计算公式**：

- **并发任务上限计算公式（#1970 修订）**：设目标轮次配置的同时在途任务（画布）上限为 `max_concurrent_tasks`（默认 `1`，区间 `1..5`），当前真正占槽的任务数为 `occupied_slots`（仅统计存在 `pending` / `claimed` / `provisioning` / `running` 活动 Job 或处于 `reporting` 阶段的非归档活跃画布），则 `free_slots = max(0, max_concurrent_tasks - occupied_slots)`；本次允许补派任务数上限为 `min(free_slots, kernel_hard_cap)`。当 `occupied_slots >= max_concurrent_tasks` 时，巡检与事件不再唤醒 `goal_dispatcher`；`maxConcurrentJobs` / `maxJobsPerProject` 仅限制 Agent（Job）并发数。

### 3. 内核触发、状态指纹与确定性护栏

所有触发监听与休眠判定由 Scheduler 内核确定性执行，零用户配置、零额外消息队列（复用 PostgreSQL + `pg_notify` + 低频空闲补扫，满足 NFR-REL-001）：

1. **三类内置触发信号**：
   - **任务终态信号**：项目内画布进入 `completed`、`analysis_complete`、`failed` 或从活动运行跌回 `idle`；
   - **单任务阻塞信号**：项目内任务进入 `waiting_human`（且无其他非等待活动 Job）；
   - **项目空闲 / 目标变更信号**：项目开启自动推进、`free_slots > 0`、目标被新建/修改/开启新一轮、人工回复提交或新共享资产版本发布。
2. **平台共同阻塞熔断（NFR-REL-009）**：平台全局暂停领取、Worker 停派、OpenSandbox 探针熔断、凭据不可用或全局/项目并发配额为 `0` 时，内核必须直接把补位状态置为「平台受阻（暂挂）」且**零模型调用**；平台恢复后自动唤醒一次，不产生雪崩建单。
3. **状态指纹与零成本休眠**：内核确定性计算项目状态指纹 `state_fingerprint`（由当前 `goal_round`、`goal_revision`、最新任务终态/阻塞/人工回复游标与最新共享资产版本游标共同构成）。当项目处于休眠态（`goal_achieved` / `waiting_human` / `no_progress_halted`）且 `state_fingerprint` 未变化时，低频补扫必须直接跳过，**零模型调用**。
4. **单项目串行防重锁与冷却防抖**：同一项目同时最多运行 `1` 个在途补位决策 Job；同一时间窗内并发到达的多条完成/阻塞信号合并为一次唤醒；每次补位之间强制最小内核冷却窗口（无需用户配置）。
5. **连续无进展停机护栏**：同一目标轮次内若连续自动派发达到内核无进展上限（例如连续多轮任务无新增确认发现/有效交付或全失败，或窗口建单达到内核安全上限），内核自动转入休眠态并记录可解释原因，等待用户修改目标、补充人工输入或开启新一轮目标。

### 4. 最小数据模型（唯一 Schema 基线）

落地时直接更新 [`database/schema.sql`](../../../database/schema.sql) 并递增 `SCHEMA_VERSION`（[ADR 0002](0002-schema-baseline.md)），不写增量 migration：

1. **`project_goal_rounds`（项目目标轮次与当前修订）**：
   - 定列：`id`（UUID）、`project_id`（外键 `projects(id) ON DELETE CASCADE`）、`round_number`（正整数，`UNIQUE (project_id, round_number)`）、`revision`（正整数，每次编辑目标递增）、`goal_text`（非空目标文本）、`max_concurrent_tasks`（整数，默认值 `1`，区间 `1..5`，控制同时在途任务（画布）上限，与 `maxConcurrentJobs` 解耦；#1970 由原 `max_dispatch_per_wake` 更名）、`status`（`active` / `paused` / `achieved` / `superseded`）、`autopilot_enabled`（布尔，新建目标默认 `true`）、`sleep_reason_code`（可空：`goal_achieved` / `waiting_human` / `platform_blocked` / `no_progress_halted` / `user_paused`）、`sleep_reason_detail`（可空中文说明）、`sleep_state_fingerprint`（可空，记录进入休眠时的指纹）、`consecutive_no_progress`（整数，切轮或改目标时重置为 `0`）、`created_by`、`updated_by`、`created_at`、`updated_at`。
   - 约束：部分唯一索引保证每个项目最多存在 `1` 条 `status IN ('active', 'paused')` 的当前轮次。
2. **`project_goal_revisions`（不可变目标修订历史）**：
   - 定列：`id`、`project_id`、`goal_round_id`、`revision`、`goal_text`、`max_concurrent_tasks`、`changed_by`、`created_at`，保留每次中途修改记录（CON-009），不覆盖历史快照。
3. **`project_autodispatch_decisions`（不可变补位决策与触发审计）**：
   - 定列：`id`、`project_id`、`goal_round_id`、`goal_revision`、`trigger_signal`（`task_completed` / `task_failed` / `task_idle` / `task_blocked` / `project_idle` / `goal_updated` / `human_replied` / `asset_published` / `platform_recovered`）、`trigger_canvas_id`（可空）、`state_fingerprint`、`decision_job_id`（关联系统补位 Job，可空：内核熔断或休眠跳过不建 Job）、`outcome`（`dispatched` / `slept` / `suspended_platform` / `skipped_no_change` / `rejected_preflight` / `failed`）、`reason_code`、`reason_detail`、`dispatched_canvas_ids`（`text[]`）、`created_at`。
   - 同时保留在 `canvases` 上记录 `trigger_source = 'goal_autodispatch'` 与决策外键溯源，方便任务卡片展示轻量「自动补位」标识与跳转。
4. **删除旧规则结构**：在同次 schema 递增中移除 `project_automation_rules`、`project_automation_receipts`、`project_automation_events` 表及关联索引/触发器；清理 `canvases` 上仅服务旧规则循环链的冗余列（如 `automation_root_trigger_id` / `automation_ancestor_rule_ids`）。不向 `projects.config_json.rules` 或 `global_settings.rules_json` 新增补位配置项。

### 5. 受治理 Control API 与管理接口

1. **受治理 Control API（仅授予系统补位角色，FR-CTRL-007 / FR-CTRL-008）**：
   - 只读输入由宿主在 Job 创建期冻结摘要注入（项目当前目标与修订、项目运行规则 `project_runtime_policy` 含 `allow_egress` / 默认镜像 / 需出网镜像列表与可用镜像目录、近期活跃/终态/阻塞/空闲任务摘要、已确认发现摘要、共享资产目录摘要与项目知识目录摘要），不得泄露长期凭据或跨项目数据（NFR-SEC-001）。
   - 仅开放 3 个受治理写操作（带 `idempotency_key` 与 `RepairFeedback` 闭环，FR-CTRL-001 / FR-CTRL-009）：
     - `propose_next_tasks`：提交 `1..N` 条新任务提案（每条含标题、任务意图、可选 `allow_egress`、可选标准 `task_contract`、可选绑定精确 `shared_asset_inputs`、触发依据与「避免与现有任务重复」说明）。开放字段在 schema、工具描述与提示词中显式披露默认继承语义、创建期永久冻结与误配危害（省略 `allow_egress` 继承项目规则，显式设 `false` 会禁用需出网镜像并在无本地源码/共享资产/快照时锁死画布）。超出 `max(0, max_concurrent_tasks - occupied_slots)`、重复标题/目标、越权扩网（项目 `allow_egress=false` 时请求 `true`）或授权检查失败时返回可修正 `RepairFeedback`；内核在 `project_goal_rounds` 行锁事务内复核当前轮次、活跃开关、精确 `goal_revision` 与实时可补位数量，若决策返回前用户已暂停或修改为新修订，则仅记录跳过原因且新增画布为 `0`；通过后复用既有建单逻辑原子创建画布、入口 `hub_reason` Job 与 `project_autodispatch_decisions` 记录。
     - `supersede_blocked_task`（#1972）：仅在项目既有授权内，原子归档由 `goal_dispatcher` 自身派发、无活跃执行/报告作业、无未决外部效果且含开放 `human_requests` 的不可逆误配 `waiting_human` 画布，经 `JobLifecycle.cancelJobsOnCanvas` 取消作业并由 PG 触发器 `jobs_close_human_requests` 自动关闭原人工请求，再按修正配置重建画布并写入 `reason_code='superseded_blocked_task'`。硬熔断上限为单条任务血缘最多替换 `1` 次（`MAX_SELF_HEAL_SUPERSEDES_PER_LINEAGE`），严禁越权扩网（项目 `allow_egress=false` 时拒绝 `egress_disabled_conflict`），达到上限或需人工扩权/输入时转回 `enter_idle_sleep(reason_code="waiting_human")`。
     - `enter_idle_sleep`：提交结构化休眠分类（`goal_achieved` / `waiting_human` / `insufficient_inputs`）与可核实依据；内核在行锁事务内复核当前轮次、开关与精确 `goal_revision`（旧修订或已暂停的迟到休眠不得覆写新目标状态），通过后写入当前 `state_fingerprint` 与休眠原因，后续指纹不变时零模型调用。
2. **项目管理 HTTP API（沿用既有 `project-scope.ts` 鉴权）**：
   - `GET /projects/:id/goal-autopilot`（`tasks:read`）：返回当前目标轮次、实时槽位与三态计数（运行中 / 阻塞等待人工 / 空闲）、最新一条补位动态及最近决策记录（分页）。
   - `PUT /projects/:id/goal-autopilot/goal`（`tasks:write`）：首次设定目标（默认开启自动推进）或修改当前轮次目标（递增 `revision` 并立即唤醒补位）；接受可选 `max_concurrent_tasks`（新建省略默认 `1`，修改省略沿用原值）。
   - `POST /projects/:id/goal-autopilot/rounds`（`tasks:write`）：在当前轮次达成或结束后开启新一轮目标（`round + 1`，默认开启自动推进，清零本轮无进展计数）；接受可选 `max_concurrent_tasks`（省略默认 `1`）。
   - `PATCH /projects/:id/goal-autopilot/state`（`tasks:write`）：人工暂停（`paused`）或继续（`active`）；支持显式「立即重新检查一次」（人工唤醒，不受同指纹休眠阻挡，仍受平台熔断与并发配额约束）。
   - 同步移除原 `GET/POST/PATCH/DELETE /projects/:id/automation-rules`、`/trigger` 与 `/automation-receipts` 路由及 OpenAPI 定义；`GET /projects/:id/delivery-summary` 与 `GET /delivery-summary` 保留。

### 6. 前端 UI 规格：「项目目标条」（NFR-UX-001）

严格遵守 [界面设计规范](../../UI_DESIGN_SPEC.md) 与 [ProjectLayout.tsx](../../../apps/web/src/pages/ProjectLayout.tsx) 的 8 页签信息架构：**不新增项目一级页签，不恢复任务页分段切换栏，不出现规则表单。**

#### 6.1 页面落点与单表面层级

- 落点：[`TasksPage.tsx`](../../../apps/web/src/pages/TasksPage.tsx) 顶部，位于 `PageHeader`（标题「任务工作台」与筛选/「下达任务」）正下方、任务卡片网格上方。
- 容器：复用单一 `.ds-surface` 磨砂玻璃表面，禁止卡片套卡片、禁止大段操作说明书或英文眉题。
- 配置收口：单次派发粒度（2026-12-22 提议默认 `1`）仅以内联步进器（`任务数量 − 1 +`）随「设定目标 / 修改目标 / 开启下一轮目标」编辑交互出现，不修改即直接保存推进；不放进项目设置页，也不展示长段说明文案。

#### 6.2 六种状态视觉与操作矩阵

| 状态 | 状态胶囊与语义色 | 首屏呈现要素 | 可执行操作 |
| --- | --- | --- | --- |
| **未设目标** | 无装饰胶囊 | 单行目标输入框（占位提示简洁写明作用） | 主按钮「开始推进」（提交后保存目标并默认开启自动推进） |
| **自动推进中** | `自动推进中`（`--badge-running`） | 轮次号（如 `第 2 轮`）、等宽并发 `占用 / 上限`、三态微计数（`运行中 N · 阻塞 M · 空闲 K`）、目标正文（超 2 行折叠）、最近一条补位动态与直达链接 | `修改目标`、`暂停`、`记录 ▾` |
| **暂停中** | `暂停中`（`--badge-warn`） | 轮次号、目标正文、极短状态说明（在途任务继续运行，不再自动派发新任务） | `继续推进`、`修改目标`、`记录 ▾` |
| **休眠 · 本轮达成** | `本轮达成`（`--badge-success`） | 达成依据摘要（一句可核实结论）、本轮目标正文 | 主按钮 `开启下一轮目标`、`记录 ▾` |
| **休眠 · 等待人工** | `等待人工`（`--accent`） | 阻塞或连续无进展原因、指向待人工任务的可点击入口 | `修改目标`、`重新检查`、`记录 ▾` |
| **休眠 · 平台受阻** | `平台受阻`（`--toast-error-fg` / `--badge-warn`） | 聚合平台故障原因（如平台暂停领取、沙箱熔断），明确标明平台恢复后自动唤醒 | `记录 ▾`（不误导用户反复点重试） |

#### 6.3 就地交互、焦点守卫与动效要求

1. **就地编辑与开新轮**：点击「修改目标」或「开启下一轮目标」时，在同一 `.ds-surface` 内就地展开多行输入框、轻量「任务数量」步进器（修改目标时预填当前值、开启新轮次默认 `1`，不调整则直接提交）与「保存并继续推进 / 取消」（或「开启第 N+1 轮 / 取消」），保留页面滚动位置与任务列表上下文，不弹全屏遮罩、不跳转路由。
2. **后台刷新焦点守卫**：任务页 5 秒轮询同步槽位与补位状态时，若用户正在编辑目标草稿或展开「记录」抽屉，绝不得清空输入、收起折叠区或抢走键盘焦点。
3. **按需展开「记录」**：默认收起；点击「记录 ▾」就地展开两个轻分区——「最近补位决策」（触发信号标签、决策结果、理由、派发任务链接、时间）与「历史目标轮次」（轮次号、目标文本、终态）。
4. **任务卡片轻量微标**：`TaskListCard` 仅对 `trigger_source === 'goal_autodispatch'` 的任务追加一枚克制的「自动补位」标签，保留原有卡片布局、排序与全部操作。
5. **全主题、窄屏与减弱动效**：全部颜色取自主题令牌，明暗外观文字对比度 ≥ 4.5:1；375 px 窄屏自动堆叠无水平溢出，交互按钮热区 ≥ 44 × 44 px；`prefers-reduced-motion: reduce` 下取消展开位移与状态过渡动画。

#### 6.4 注意力成本评审（#830）

按 [工程规范 §1.1](../11-engineering-specs.md#11-注意力成本评审830) 核对：

- **减少的人工负担**：彻底消除规则配置（16 个字段、Cron、事件过滤、变量模板与去重模式），减少用户在任务完成、阻塞或空闲时手动守候与反复点击「下达任务」的切换负担。
- **新增成本与控制**：新增项目目标文本（填目标即默认开启，零额外开关步骤）与目标编辑交互内联的「任务数量」步进器（默认 `1`，不改直接保存推进）；零新增设置页字段、无新增一级导航、无新增常驻浮窗、无轮询重复告警。
- **风险与不隐瞒边界**：平台受阻、等待人工与连续无进展停机分别显式呈现原因与依据；自动补位不绕过任何既有目标授权、镜像准入与预算门禁；真实模型探索效率与召回收益在独立基准实测前保持 `unknown`。

### 7. 分阶段最小端到端实施切片

1. **Slice 1（契约、Schema 与旧规则后端清理）**：在 `@deepsonar/shared-types` 定义目标轮次、状态映射、Control API 提案与管理接口契约；更新 [`database/schema.sql`](../../../database/schema.sql) 与 `SCHEMA_VERSION`，新增 3 张目标自动补位表并彻底删除旧手工规则表与后端路由/worker（保留 `delivery-summary`）；通过受控 `pnpm db:rebuild`、schema 门禁与单测。
2. **Slice 2（内核触发、槽位口径与受治理补位 Job）**：实现 10 态槽位计算（排除纯 `waiting_human`）、3 类内置信号 + 平台共同阻塞熔断 + 状态指纹休眠 + 单项目串行锁 + 系统补位角色与 `propose_next_tasks` / `enter_idle_sleep` Control API（含 `RepairFeedback` 闭环与事务回滚集成测试）。
3. **Slice 3（前端「项目目标条」接入）**：实现任务页「项目目标条」6 态、就地编辑（含内联「任务数量」步进器）、多轮切换、记录折叠与 `TaskListCard` 微标；补齐 DOM 回归与真实浏览器明暗/375px/`prefers-reduced-motion` 实测；同步更新 `DESIGN.md`、`01-system-specification.md`、`traceability.md` 与 `docs/DELIVERY_AUTOMATION.md` 为 as-built。

## 状态

- **2026-12-22（提议）**：基于用户明确的核心场景（任务完成、阻塞、空闲时自动派发新任务，不让用户配置规则，支持目标随时修改与多轮推进，填目标后默认开启，派发粒度可配且默认 `1` 个）起草本 ADR 与前端 UI 规格；同期关闭 #1760 / PR #1762 并开启 PR #1764 移除前端人工规则配置界面。
- **2026-12-22（已采纳）**：维护者确认本地交互式 UI 预览后，Slice 1–3（共享契约、schema v99 与旧规则退役、`project-goal-autopilot` 领域与受治理 `goal_dispatcher` Control API、前端「项目目标条」与内联「任务数量」步进器及架构文档同步）已实现落地，并补齐 `#1759` 恢复等待区分与旧修订行锁防覆写验收；工程验收以最终提交 Actions 全绿为准。

## 后果

- **正面**：
  - 将自动化从「16 字段人工配置规则表」收敛为「写一句项目目标即自动推进」，显著降低用户理解与维护负担；
  - 完整覆盖任务完成、失败、单任务空闲（`idle`）与等待人工阻塞（`waiting_human`）释放的并发槽位，消除人工等待期算力空转；
  - 全部自动建单仍经可信内核事务、目标授权、准入镜像与项目并发配额硬门校验，无第二控制通道；
  - 彻底清理旧手工规则后端，避免两套自动化契约并存造成认知与维护债务。
- **负面 / 代价**：
  - 补位决策本身引入少量只读模型调用成本（通过状态指纹休眠、平台熔断与无进展停机严格控界）；
  - 递增 `SCHEMA_VERSION` 并删除旧规则表需按 [ADR 0002](0002-schema-baseline.md) 执行受控 `pnpm db:rebuild`，不保留旧手工规则迁移兼容；
  - 真实模型在跨任务自动补位下的有效性、重复率与成本收益在独立基准实测前保持 `unknown`。
- **验收**：
  - 文档阶段：`pnpm ci:unit:docs-freshness`、`pnpm ci:unit:ci-routing`、`git diff --check` 全部通过；本地交互式 UI 预览获维护者确认。
  - 实现阶段（Slice 1–3）：
    1. 槽位与 10 态单测/集成测试覆盖：`waiting_human` 不占槽、`idle`/`failed`/`completed` 触发补位、`paused`/`scheduled`/`archived` 不擅自唤醒原任务；
    2. 护栏集成测试覆盖：平台共同阻塞零模型调用熔断与恢复唤醒、状态指纹未变休眠零调用、同项目并发信号合并串行、连续无进展自动休眠、单次派发上限默认 `1` 与可配置上限钳位；
    3. 可信内核闭环覆盖：`propose_next_tasks` 拒绝 → `RepairFeedback` → 修正 → 原子建单，建单失败全事务回滚，不留孤立画布；
    4. 目标多轮回归：中途改目标递增 revision 且不中断在途任务、本轮达成后开启第 2 轮清零无进展计数并保留历史轮次；
    5. 前端行为与真浏览器验收：6 态呈现、就地编辑焦点守卫、记录折叠、明暗主题、375 px 窄屏与 `prefers-reduced-motion: reduce` 降级，以及旧规则接口与页面零残留。

## 替代方案

1. **保留 PR #1713 手工规则模型并仅优化前端表单（#1760 / PR #1762）**：仍强迫用户配置 Cron、过滤条件、模板变量与去重策略，且静态模板无法在任务完成、阻塞或空闲时动态决定下一项最有价值的新任务。已拒绝并关闭。
2. **纯确定性待办目标池（用户手工录入多条待办，系统按槽位依次领取）**：实现简单且零额外模型成本，但待办耗尽即停止，无法根据前序任务结果或阻塞情况动态调整下一步，且接近 [ADR 0026](0026-remove-project-task-queue.md) 已移除的人工排队负担。不作为主方案。
3. **跨项目全局空闲自动补位**：虽然可进一步拉满全局并发，但会引入跨项目优先级博弈、跨项目上下文边界与权限隔离复杂度；先在单项目内闭环跑通并复用 Scheduler 现有跨项目公平领取（FR-TASK-008），更符合简单优先与最小权限边界。
4. **由 Scheduler Node.js 进程直接调用模型接口做补位决策**：绕过 Job/Attempt 生命周期、Model Gateway 账本、沙箱边界与 `RepairFeedback` 协议，违反 [ADR 0003](0003-api-only-control.md) 与 CON-004，明确拒绝。

# DeepSonar 系统规格

> 状态：**as-built + 规范缺口登记**（#741）。正文把规范要求、当前代码事实和验收入口分开；“进行中/实现违约”不表示已达标。
> 同步日期：2027-01-03

本文是编号需求的唯一权威位置。规范要求使用“必须/不得”；“代码入口”指向实际代码、schema 或 OpenAPI，“决策来源”记录约束依据，“实现状态”描述当前实现是否满足该陈述，“验证证据”是可复现入口或人工核查方法，不是本次已经执行的结果。schema 主线版本以 [schema-version.ts](../../apps/scheduler/src/schema-version.ts) 和 [database/schema.sql](../../database/schema.sql) 为准。

## 1. 规格边界和术语

DeepSonar 的四层真相是：PostgreSQL/API 保存管理与审计真相，Canvas 保存过程真相，Sandbox/Evidence 保存执行与原始证据，Scheduler 是唯一有副作用的执行者。Artifact 是版本化内部写入真相，Fact 是观察或验证证据，Finding 是可查询风险投影，Report 是冻结输入后的交付投影。下文把 Canvas、Fact、Artifact、Device、shared assets 和 transfer 分别归入独立域，避免把它们混为 Job 或 Finding 的字段。

当前 Plan v2 通过既有 Hub Intent admission 执行有界依赖任务，不建立第二执行通道。任务/会话级 Pack 生命周期、跨任务经验推荐、全图权威布局或跨进程持久 resume 仍不作为当前能力；规范目标与具体未交付项分别登记。代码事实与规范不一致时保留规范陈述并登记实现违约，不能反向降低规范。

## 2. 功能需求

### FR-TASK-001 创建项目任务画布

- **规范要求**：系统必须允许在活跃项目下创建任务；每次创建必须对应一张 Canvas，并把目标、约束和触发来源写入画布，不得在已归档项目上新建任务或建立绕过 Canvas 的第二任务真相。
- **决策来源**：Canvas 是 Hub、Job、Fact、Finding 和 Report 的共同边界，项目 scope 需要在创建时确定。
- **实现状态**：as-built；`canvases` 以 `project_id` 外键保存任务并关联 Job。创建时的可选初始 objective 按用户 CAS 校验，输入 SHA 绑定完成 protocol、网络与 compose 种子冻结的最终 title/target，与 root 同事务保存；不自动重绑历史目标。
- **代码入口**：[task 路由](../../apps/scheduler/src/domains/project-task/routes.ts)、[数据库基线](../../database/schema.sql)、[设计摘要](../../DESIGN.md)。
- **验证证据**：`pnpm ci:unit:task-intent`、`pnpm ci:integration:task-intent`；人工核对 `POST /projects/{id}/tasks` 的 project scope 和 Canvas 行。初始 objective 摘要、CAS 拒绝不建画布、Job-scoped bootstrap 与重放/漂移回归见 `pnpm ci:integration:plan-protocol`；最终 SHA Actions 另核。

### FR-TASK-002 创建后派发 Hub Job

- **规范要求**：任务创建在可立即调度时必须由 Scheduler 派发首个 `hub_reason` Job，或按调度配置延迟启动；用户 API 和 Agent 不得绕过 Hub 直接伪造工作角色执行闭环。
- **决策来源**：Hub 是任务图上的决策者，首轮派发必须进入统一 Job/Attempt 生命周期。
- **实现状态**：as-built；任务入口通过 Scheduler 创建 `hub_reason` Job，Hub 角色不存在时 readiness/准入会拒绝。
- **代码入口**：[任务编排](../../apps/scheduler/src/task-compose.ts)、[Hub 编排](../../apps/scheduler/src/domains/hub-orchestration/)、[设计摘要](../../DESIGN.md)。
- **验证证据**：`pnpm ci:unit:task-intent`、`pnpm ci:integration:task-intent`、`pnpm ci:smoke:hub`；人工核对新任务首个 Job 类型和不可绕过 Hub 的拒绝路径。

### FR-TASK-008 删除项目任务队列并统一普通调度

- **规范要求**：完整移除项目任务队列 UI、API、专属字段/类型、权限映射、调度资格/占位/推进/对账和数据库专属结构，不保留隐藏入口、开关或兼容分支。任务统一使用既有 Scheduler，保留全局、项目、Provider、凭据、模型及 Agent CLI 并发、定时、任务暂停/取消、重试、人工续做和历史；达到上限仍等待，不超发、不重复启动。
- **决策来源**：#1180 明确调整 #1018 的同一需求，减少额外操作和理解成本；保留原需求 ID 追溯，由 [ADR 0026](adr/0026-remove-project-task-queue.md) 取代 ADR 0019，不将产品简化描述为已证实的并发缺陷。
- **升级约束**：schema 79 受控重建仅对旧队列 paused=true 的非成功条目保全任务暂停，含无活动 Job 的 active 及已封存 waiting_human；仅 claimed/provisioning/running 的 Canvas 排除投影。已有任务暂停原文保留，已确认失败且队列恢复者不再次暂停。其余命中者转既有 execution_control.paused=true，不把删除功能当作启动同意。原可执行待办交普通调度，运行中身份和冻结历史保持。
- **实现状态**：队列专属实现已删除，schema 79 通过受控重建保全停止意图，回归接入既有 Actions，不表示已发布或已升级。人工等待不再以完整任务占位阻塞其它任务，任务自身与原授权/预算/效果门继续生效。
- **代码入口**：[任务路由](../../apps/scheduler/src/domains/project-task/routes.ts)、[Dispatcher](../../apps/scheduler/src/dispatcher.ts)、[任务执行控制](../../apps/scheduler/src/task-execution-control.ts)、[重建](../../apps/scheduler/src/schema-rebuild.ts)、[基线](../../database/schema.sql)。
- **验证证据**：沿用 `pnpm ci:unit:dispatch-limits`、`pnpm ci:integration:dispatch-limits`、`pnpm ci:unit:web-facts`、`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:migrations`、`pnpm ci:integration:recovery`、`pnpm ci:integration:platform-api`、`pnpm ci:integration:finding-report` 及文档门禁；验证旧基线暂停分类、已有暂停原文与 jobs 冻结/events/audit 一致，场景见[删除专题](../PROJECT_TASK_QUEUE.md#决策与验收边界)。

### FR-TASK-005 更新任务意图与冻结运行

- **规范要求**：系统必须允许更新空闲任务的标题/内容并供后续 Hub 和新 Job 使用；进行中的 Job 必须继续使用创建时的冻结快照，不得被 PATCH 静默改写。
- **决策来源**：任务编辑和执行可并行，历史执行必须可解释、可复现。
- **实现状态**：as-built；代码明确区分 `TASK_INTENT_SAVED_IDLE` 与 `TASK_INTENT_SAVED_RUNNING`，Job 读取 `agent_snapshot_json`。
- **代码入口**：[任务意图模型](../../apps/scheduler/src/task-intent.ts)、[任务路由](../../apps/scheduler/src/domains/project-task/routes.ts)、[Job schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:task-intent`、`pnpm ci:integration:task-intent`；人工核对进行中 Job 的 snapshot 与 PATCH 前后不变。

### FR-TASK-003 外部事件创建任务幂等

- **规范要求**：系统必须按项目、来源和 `event_id` 去重事件触发，重复投递必须返回原 Canvas/入口 Job，不得重复建立执行链。
- **决策来源**：Webhook、重试和消息投递可能重复，任务入口需要 durable 幂等键。
- **实现状态**：as-built；`POST /projects/:id/events` 在项目任务路由中组装 `event:${source}:${event_id}` 并由 `canvases_trigger_uniq` 与 Job ingress 幂等共同提供边界。画布、根节点与入口 Job 同事务提交，快照冲突时一并回滚。运行中 Job 的语义事件摄入属于另一条受治理路径。
- **代码入口**：[项目任务路由](../../apps/scheduler/src/domains/project-task/routes.ts)、[任务编排](../../apps/scheduler/src/task-compose.ts)、[schema 中的 Canvas 唯一索引](../../database/schema.sql)、[OpenAPI](../../apps/scheduler/src/openapi.ts)。
- **验证证据**：`pnpm ci:integration:event-ingestion`、`pnpm ci:integration:event-authorization`、`pnpm ci:integration:recovery`；同一事件修复凭据后可重新提交，重复投递返回原画布与 Job。

### FR-TASK-004 任务生命周期、归档与受限继续执行

- **规范要求**：系统必须支持任务启动、暂停、继续执行、重试、取消、归档和取消归档，并保留归档任务的 Canvas、Job、Evidence 与 Report 引用；`resume-session` 只能恢复仍可识别的 Job/Attempt 账本或创建受治理的新执行，不得宣称跨进程恢复 CLI/模型会话；归档不得默默物理删除历史真相。
- **决策来源**：运维操作和审计需要可恢复的历史，取消必须传播到在途执行；跨进程 Session resume 没有当前实现证据，必须与任务级继续执行语义分开。
- **实现状态**：部分达标；任务归档/取消归档和受限 `resume-session` 入口已实现并保留历史引用，但跨进程 CLI/模型会话恢复不是当前能力；显式硬删除和清空重试受[历史保留检查](09-interface-specs.md#清空重试的确认前检查1236)约束（#2051），不改写其他任务的重复处置。工作区快照是画布自有运行资产（#2042）：硬删除一并清理，清空重试只移除旧 Job 的挂载。归档释放活跃额度并回收运行卷，保留历史挂载、快照及内容供只读审计。仅无作业引用的非活跃快照在宽限期后清理。取消任务归档不恢复快照。升级前已归档画布下的活跃快照只回收运行卷，保留快照和内容，直到用户显式归档快照或删除任务。#1002 P1-6 只为现有任务 retry 的节点引用与 Finding 候选级联外键增加完整前缀索引，不修改删除事务、外键或项目范围。#1192 的知识整理历史是任务列表的只读筛选，待处理的工作继续显示在常用列表。#1822 的恢复说明仅显示本次执行最近可见的进展时间、调度器记录和当前权限允许的下一步。事件正文留在原视图。记录不足时标明未知，错误文本不能授权重跑。
- **建单与唤醒**：角色与凭据不匹配时，管理接口返回 [409 快照冲突](09-interface-specs.md#建单与唤醒的快照冲突2067)，保留原任务、暂停状态与历史记录（#2067）。
- **代码入口**：[项目任务路由](../../apps/scheduler/src/domains/project-task/routes.ts)、[Job 重跑集成测试](../../apps/scheduler/src/job-rerun.integration.test.ts)、[恢复集成测试](../../apps/scheduler/src/recovery-issue186.integration.test.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:job-lifecycle`、`pnpm ci:integration:recovery`、`pnpm ci:integration:shared-assets`；人工分别验证 archive/unarchive 与 `resume-session`，并核对没有把 Session archive 当作跨进程 resume（入口，未在本任务执行）；#1002 P1-6 的节点引用/多 generation 候选级联索引前后计划与 buffer 对照、HTTP retry 回滚/成功/跨项目完整行隔离回归复用 recovery，基线重建复用 `pnpm ci:unit:migrations`，不证明现场延迟。

### FR-TASK-006 版本化任务契约与派发前校验

- **规范要求**：系统必须支持可选版本化任务契约，保留原始需求及采用的模板版本/规范化快照；缺项返回字段级建议，不通过固定标题或字数评定质量。显式契约必须严格校验版本、结构与未知字段；契约只能收窄平台权限，不得自行证明身份、授权或前置条件。派发前必须按当前可信事实复核必要条件，不能沿用创建时的过期通过结果。
- **决策来源**：#767；[ADR-0011](adr/0011-trusted-target-authorization.md)；保留非审计工程任务和自由文本输入，目标授权只能来自可信只读 authority。
- **实现状态**：结构化校验、模板和派发门禁已接线；显式契约缺必要字段即阻塞，无契约保持 unassessed。`reference-http/v1` 的 authority 协议按认证 principal、租户/角色/资源、精确动作/前提、内容/契约及 authority revision 判权；无密钥 immutable grant 写系统审计，子/系统 Job 统一继承，provision 前与 rerun 实时重核。缺失或变化 grant 返回不可重试 `target_authorization_grant_invalid`。未知、撤销、超时或不支持的目标均 fail closed；授权读取不执行目标动作。任意目标探测、自然语言语义理解和真实模型质量收益未验证。
- **代码入口**：[共享契约](../../packages/shared-types/src/task-contract.ts)、[目标授权域](../../apps/scheduler/src/domains/target-authorization/)、[中央快照准入](../../apps/scheduler/src/domains/role-runtime-snapshot/sandbox-limits.ts)、[创建路由](../../apps/scheduler/src/domains/project-task/routes.ts)、[Dispatcher](../../apps/scheduler/src/dispatcher.ts)、[rerun](../../apps/scheduler/src/domains/job-control/rerun.ts)。
- **验证证据**：`pnpm ci:unit:task-intent`；[真实 SQL/HTTP 授权链](../../apps/scheduler/src/domains/target-authorization/target-authorization.integration.test.ts)覆盖真实创建/Control/子 Job 与 test-only Worker；撤权、过期、版本/范围漂移、无伪造放行、无部分派生及终态保留见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。定向运行与最终组合 CI 分开记录。

### FR-TASK-007 通用任务标准与研究候选准入

- **规范要求**：已提供的任务契约必须在创建与派发前检查目标、资产、范围、证据与验收要求的基本完整性，不能通过省略 outcome 或选择 task_defined 绕过。研究候选必须绑定整个冻结契约与判据 Fact 引用；观察须独立保留，unknown/无关观察不计成果。赏金规则只作可选附加筛选，不由严重度或相似文本推导资格。
- **决策来源**：#767 / #794 通用任务下发主轴；#775 拥有目标版本、证据缺口和整体报告收敛。
- **实现状态**：关键字段完整性、整契约摘要、通用判据及赏金附加声明筛选已接线；通过仅为 admitted_for_research，不产生提交资格。至少一项 acceptance 关联不代表全部目标满足，无契约仍 unassessed。确定性报告和来源隔离评审检查宿主分配、自有 Fact、当前 Attempt/留存字节、冲突与失效，不认证不同人/模型。独立程序资格见 FR-FIND-008，Plan v2 完成 authority 见 FR-CAP-006；适用攻击链、knownness 必须有任务所要求的独立依据，不能由已接线工程推定。模型收益未验证。
- **代码入口**：[研究候选契约](../../packages/shared-types/src/task-outcome.ts)、[Finding 入口](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)、[Artifact](../../apps/scheduler/src/domains/artifacts/model.ts)、[首片边界](../TASK_OUTCOME_ADMISSION.md)。
- **验证证据**：通用完整性、outcome 不绕过、整契约版本、判据与 Fact/Artifact 来源、依据保存及冻结压缩传播行为测试；实际运行结果见 PR，不以研究候选计目标完成。

非 Finding 交付与执行观察的实现边界见[任务执行结果评审](../TASK_RESULT_REVIEW.md)：通过既有 Fact Artifact 表达 delivery/negative_result/blocked/not_executed，声明种类与判据满足分离；工程任务不得被迫生成漏洞 Finding，阻塞和未执行不计成果。该扩展已接严格声明、恰好一个 Finding/Fact subject 的评审请求、宿主来源绑定和报告投影；失败 Job 的声明仍可显示缺口，不贡献正向成果。来源/评审/报告共享[证据预算](../../apps/scheduler/src/domains/plan-protocol/criterion-evidence.ts)，超限 fail closed；实际验收见 PR，不自动改变 #775 的完成 authority。

### FR-TASK-009 单项目目标驱动与只读基线交付摘要

- **规范要求**：系统必须在单项目边界内支持目标驱动的自动任务派发（零手工 Cron/事件规则表单）：用户可在新建项目表单、任务工作台顶部「项目目标条」、下达任务表单（`目标驱动` 模式）、首页快速发起入口与管理 CLI（`goal.*`）提交多行长目标，设定或修改项目目标后默认开启推进并可在目标编辑交互内联配置并发任务上限（`max_concurrent_tasks`，仅限制同时在途画布数，与 Agent 并发上限 `maxConcurrentJobs` 解耦，#1970）；任务完成、失败、空闲、单任务 `waiting_human`、人工回复、共享资产发布、目标更新及平台恢复经 `pg_notify('deepsonar_goal_autopilot')` 与低频补扫唤醒内核评估器。`waiting_human` 与 `#1759` 无开放 `human_requests` 的单任务恢复等待均不占并发槽位，且后者不向用户展示虚假人工处理入口；`paused`、`pausing`、`scheduled`、`archived` 画布绝不自动重启。平台阻塞熔断、状态指纹休眠去重与连续无进展停机必须零 LLM 执行；需规划下一步任务时仅通过只读受治理系统 Job（`goal_dispatcher`）与 Job-scoped Control API（`propose_next_tasks` / `supersede_blocked_task` / `enter_idle_sleep`）提案，并在 `project_goal_rounds` 行锁事务内复核轮次状态、开关与精确目标修订号，旧修订提案新增 `0` 个画布且不覆写新目标状态。`GET /projects/:id/goal-autopilot` 的发现统计与近期已确认发现须受 `findings:read` 权限门控；前端以确定性 OpenUI 卡片（回退 Markdown）呈现评估结论与长目标折叠视图。保留的只读交付摘要（#1689 Phase 2）必须将材料版本核对与独立交付判据正交分离，聚合共同平台阻塞并严格遵守 `project-scope.ts` 权限隔离且零写操作。
- **阻塞任务替换（#2040）**：仅限本轮自身派发、经内核确认可在现有授权内解除的配置自锁。不得关闭普通人工请求或作废人工回复及已确认发现。替换与不可变审计必须同事务提交。
- **决策来源**：[ADR-0034](adr/0034-project-goal-autodispatch.md)（优化人的注意力，替代 `#1689` Phase 1 手工规则并保留 Phase 2 只读基线摘要）；不引入跨项目大模型调度器或独立 RBAC。
- **实现状态**：as-built（单项目目标驱动、多入口长目标创建、前端确定性 OpenUI 评估卡片与 Phase 2 只读交付摘要已接线，schema v99）；独立 RBAC 跨项目撤权留作后续。
- **代码入口**：[项目目标契约](../../packages/shared-types/src/project-goal-autopilot.ts)、[交付契约](../../packages/shared-types/src/delivery-automation.ts)、[目标驱动域](../../apps/scheduler/src/domains/project-goal-autopilot/)、[交付摘要域](../../apps/scheduler/src/domains/delivery-automation/)、[专题文档](../DELIVERY_AUTOMATION.md)、[前端项目目标条](../../apps/web/src/components/goal-autopilot/)、[前端只读交付摘要](../../apps/web/src/components/delivery-automation/)。
- **验证证据**：`pnpm ci:unit:delivery-automation`、`pnpm ci:integration:delivery-automation`、`pnpm ci:unit:authz`、`pnpm ci:unit:web-facts`、`pnpm ci:unit:docs-freshness`。

### FR-HUB-001 Scheduler 派生 Hub Job

- **规范要求**：系统必须由 Scheduler 在 Canvas 锁边界内派生 `hub_reason` Job；同一 Canvas 同时最多一个活跃 Hub。`verify_finding` 与 `report` 必须由 Scheduler 从 `finalizeJob`/画布状态派生，不得由 Hub Intent 直接扮演或改变收敛状态。
- **决策来源**：Hub 决策需串行化，防止并发 Intent、重复派发和跨状态写入。
- **实现状态**：as-built；Canvas 锁和活跃 Hub 查询在应用事务中执行。
- **代码入口**：[Hub 编排应用](../../apps/scheduler/src/domains/hub-orchestration/application.ts)、[Hub 策略](../../apps/scheduler/src/domains/hub-orchestration/policy.ts)、[finalizeJob](../../apps/scheduler/src/core.ts)、[事件副作用](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)、[Job schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:smoke:hub`、`pnpm ci:integration:convergence-recovery`。

### FR-HUB-002 Scheduler admission 与工作角色 Intent

- **规范要求**：Hub 只能提出工作角色 Intent（角色、能力、prompt、引用、预算和可选运行时镜像）；权限、引用合法性、预算、镜像与能力 admission 必须由 Scheduler 判定。模型不得通过 Intent 扩大 `platform_tools`、凭据、镜像、`allow_egress` 或项目范围。
- **决策来源**：模型输出是提案，Job scope、快照和内核准入必须由 Scheduler 拥有。
- **实现状态**：as-built；普通 Intent 与 Plan v2 可执行任务共用 admission，重新校验引用、能力、镜像及目标 grant，越权字段拒绝。2026-10-31 terminal bootstrap fixture 观测到首个 Hub `submit_hub_decision` 的 v2 提案只从 HTTP Control API 构建并恰好接收一个 Worker；这是该 fixture 的验证形态，不是所有 Plan 的平台 worker cardinality 上限。终态后 Hub/Report 准入在 savepoint 中拒绝时暂停 Canvas，不回滚前驱终态或保留部分 Job。
- **代码入口**：[事件摄入副作用](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)、[能力准入](../../apps/scheduler/src/domains/capability-pack/)、[镜像边界](../../apps/scheduler/src/domains/role-runtime-snapshot/runtime-image-boundary-policy.ts)、[Control operation registry](../../apps/scheduler/src/domains/platform-api/operations.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:bounded-contexts`、`pnpm ci:integration:platform-api`；人工提交扩大工具、凭据、镜像、出网或项目范围的 Intent 并核对拒绝。

### FR-HUB-003 Canonical UUID 引用

- **规范要求**：Hub 只能引用当前画布已投影的 canonical UUID；Finding 绑定必须使用数据库 Finding UUID。字段名、别名、跨画布 ID 和占位符必须拒绝。
- **决策来源**：引用集是提案可审计的边界，不能让模型凭标题或猜测 ID 改写事实。
- **实现状态**：as-built；compose scope 和 `referable_ids` 拒绝跨 Canvas/非 canonical 引用。Plan v2 还核对来源预算、依赖无环，以及前驱成功 Attempt、Artifact/语义事件/留存字节与期望输出关联，不能以名称或模型自报满足依赖。
- **代码入口**：[图与引用校验](../../apps/scheduler/src/graph.ts)、[Hub Intent 校验](../../apps/scheduler/src/domains/hub-orchestration/application.ts)、[任务编排作用域断言](../../apps/scheduler/src/task-compose.ts)。
- **验证证据**：`pnpm ci:unit:graph-references`、`pnpm ci:integration:graph-references`、`pnpm ci:integration:task-intent`；人工提交别名、占位符和跨画布 UUID。

### FR-HUB-006 角色目录驱动派发

- **规范要求**：Hub 必须通过受治理的 `list_available_roles` 读取当前数据库角色目录，再提交合法角色；不得依赖代码内固定角色枚举或把管理角色、系统 Verify/Report 角色暴露为可派发工作角色。
- **决策来源**：角色是可编辑的能力组合，运行时目录是唯一事实来源；固定枚举会造成配置漂移。
- **实现状态**：as-built；Hub 决策在 Scheduler 再次按同一项目边界校验角色。
- **代码入口**：[角色快照](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)、[平台操作](../../apps/scheduler/src/domains/platform-api/operations.ts)、[角色 schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:capability-pack`；人工新增/删除项目角色后核对下一轮目录。

### FR-HUB-004 收敛、验证唤醒与可观测停止

- **规范要求**：Hub 必须在角色 Job 终态后按事件触发下一轮或 Report；Verify 等待证据时必须按证据签名/门禁指纹唤醒，重复无进展达到配置上限时必须记录停止原因并可请求人工，不得静默空转。
- **决策来源**：事件驱动避免定时轮询，证据未变化时需要明确阻塞而不是无限派发。
- **实现状态**：as-built；无进展上限见[配置](../../apps/scheduler/src/config.ts)，预算和暂停原因均持久化。#2197 的[决策版本冲突](09-interface-specs.md#稳定错误和-repairfeedback)优先在原会话修正，最终事务冲突按[非正常路径](06-runtime-view.md#非正常路径)有界唤醒。#1002 P0-3 普通自动/idle/非人工 force 唤醒在 Canvas 锁内拒绝已停止 objective 的后继 Hub；不改写历史人工等待或 unknown effect，显式 run-hub-now 与 completion recovery 仍由原准入约束；Finding 评论 request_hub 在已停止 objective 下先返回 plan_objective_stopped，保留评论但不写人工节点或清除暂停原因。
- **代码入口**：[Hub 编排](../../apps/scheduler/src/domains/hub-orchestration/application.ts)、[Hub 策略](../../apps/scheduler/src/domains/hub-orchestration/policy.ts)、[配置](../../apps/scheduler/src/config.ts)、[Reaper Kernel 门禁停止](../../apps/scheduler/src/domains/job-lifecycle/hub-platform-stop.ts)。
- **验证证据**：[#2197 决策版本回归](../../apps/scheduler/src/hub-completion-receipt.integration.test.ts) 接 `pnpm ci:integration:platform-api`。`pnpm ci:unit:bounded-contexts`、`pnpm ci:integration:convergence-recovery`、`pnpm ci:smoke:convergence`；#1002 P0-3 的现有 Hub characterization 与 `plan-execution-stops.integration.test.ts` 已接 `ci:unit:bounded-contexts` / `ci:integration:plan-protocol`。

  本分支另接 `ci:integration:completion-recovery` 的真实 Reaper/SQL/Control 拒绝与隔离历史回归，验证当前内核 objective/修正次数/已知 token/原期限证明后的本 Hub 非成功出口；accepted human/完成和人工等待不改、directed grant 的 target 不操作。

  实现和注意力边界见[生命周期](../AGENT_REPAIR_LIFECYCLE.md#kernel-平台门禁出口1002-p0-3)，不表示任意 platform_blocker 或原 P0-3 全部交付。

### FR-HUB-005 决策必须有可执行理由和提示词

- **规范要求**：Hub 提交每个 Intent 时必须提供非空、自包含 prompt 和合法引用；首次决策不得在没有执行证据时直接宣称完成，完成、继续、阻塞和请求人工必须走结构化决策。
- **决策来源**：模型输出是提案，平台需要可审计的意图和可执行输入，不能把自然语言结论当终态。
- **实现状态**：as-built；`submit_hub_decision` 和 Intent schema 拒绝缺 prompt/非法引用。当前 Plan v2 把路线绑定用户 objective/revision、当前输入与 lifetime 预算，允许有界多轮重规划；结果声明、Job 成功与输出关联均不能代替全判据当前正向操作员评价、有效来源及完整读取。v1 仅供历史读取，普通 Hub 不再写新的 v1 `hub_intent_adapter` audit。
- **代码入口**：[Control 输入](../../apps/scheduler/src/control-input.ts)、[Hub application](../../apps/scheduler/src/domains/hub-orchestration/application.ts)、[任务契约测试](../../apps/scheduler/src/task-intent.contract.test.ts)。
- **验证证据**：`pnpm ci:unit:plan-protocol`、`pnpm ci:integration:plan-protocol`；`pnpm ci:unit:bounded-contexts`、`pnpm ci:smoke:hub`；人工提交空 prompt 或无证据 complete 应得到稳定错误。

### FR-JOB-001 Job 生命周期与 Attempt

- **规范要求**：系统必须维护 `pending → claimed → provisioning → running` 以及 `waiting_human`、`succeeded`、`failed`、`timeout`、`cancelled`、`orphan` 状态；Job 状态权威在 Scheduler，每次成功领取建立 Scheduler-owned Attempt，Agent 不得单独写 Job/Attempt 终态。
- **决策来源**：Job 是宏观生命周期，Attempt 是一次执行程序计数器，二者分离才能恢复和审计。
- **实现状态**：as-built；状态约束和单活跃 Attempt 唯一索引在 schema 中固定。
- **代码入口**：[Job lifecycle](../../apps/scheduler/src/domains/job-lifecycle/application.ts)、[Dispatcher](../../apps/scheduler/src/dispatcher.ts)、[Attempt model](../../apps/scheduler/src/domains/job-attempt/model.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:job-lifecycle`、`pnpm ci:unit:scheduler-characterization`。

### FR-JOB-002 Claim 创建 Scheduler-owned Attempt

- **规范要求**：每次成功领取（claim）必须建立 Scheduler 拥有的 Attempt；Attempt 携带快照身份、沙箱身份、取消标记和效果账本，不得把 prompt 或 Provider 原文写入 Attempt 账本。被忙 Canvas/Job 锁跳过的候选不得消耗本次领取槽位或阻止继续检查后续可运行候选。
- **决策来源**：Attempt 是一次执行的审计边界，不能将模型原文混入生命周期账本。
- **实现状态**：claim 与 Attempt 创建原子提交；#871 修复分支按有界 keyset 候选页分别开启事务，每页重新获取 claim advisory lock 并计算暂停/配额，按排序 Canvas → project → Job → Attempt 锁序核验 scope 与状态。仅成功领取计入槽位；忙锁跳过后可继续当前页，提交并释放本页锁后才读取下一页，不持 Job/Attempt 锁回头获取新 Canvas。main 616d7a36 工程验收见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)；后续 SHA 另验。
- **代码入口**：[Attempt 应用](../../apps/scheduler/src/domains/job-attempt/)、[Dispatcher](../../apps/scheduler/src/dispatcher.ts)、[Attempt model](../../apps/scheduler/src/domains/job-attempt/model.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:integration:dispatch-limits`；真实 PG 的 busy Canvas 不占其 Job、独立 Canvas 仍可领取，Attempt 字段仍受原白名单约束。

### FR-JOB-003 finalizeJob 派生系统 Job

- **规范要求**：Job 成功收口（`finalizeJob`）后，Scheduler 必须按 Canvas 状态派生 Verify、Research（启用时）、下一轮 Hub 或 Report；Agent 不得自行创建系统 Job。
- **决策来源**：系统 Job 的派生必须受状态机、项目 scope 和幂等约束控制。
- **实现状态**：as-built；收口路径由 Scheduler 事务和画布收敛策略派生后续 Job。
- **代码入口**：[finalizeJob](../../apps/scheduler/src/core.ts)、[Verify](../../apps/scheduler/src/verify.ts)、[Report](../../apps/scheduler/src/report.ts)、[事件副作用](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)。
- **验证证据**：`pnpm ci:integration:convergence-recovery`、`pnpm ci:integration:finding-report`、`pnpm ci:unit:bounded-contexts`；人工提交 Agent 伪造系统 Job 应被拒绝。

### FR-JOB-004 外部效果先记账再执行

- **规范要求**：任何 provision、agent_run、destroy 等外部动作在调用外部系统前，必须先把 intent 写入 `job_attempt_effects` 且状态为 `effect_pending`，观察结果后再写 settlement；禁止先外部调用再补账本。
- **决策来源**：数据库状态和外部网络效果可能以不同顺序完成，效果账本是恢复与对账的唯一身份。
- **实现状态**：as-built；外部动作通过 effect identity 进入 pending → settled/unknown 路径。
- **代码入口**：[Attempt 应用](../../apps/scheduler/src/domains/job-attempt/application.ts)、[Effect schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:recovery`；人工故障注入核对没有“外部先行、账本后补”。

### FR-JOB-009 创建时冻结执行快照

- **规范要求**：系统必须在 Job 创建时冻结 CLI、Provider/model、运行时镜像 digest、工具/能力、Finding protocol、网络策略、设备需求和 runtime knobs；适用的目标 grant 与可选记忆策略也须冻结。Dispatcher 不得回读最新 RoleConfig 代替快照，实时撤权检查只能收紧冻结权限。
- **决策来源**：执行结果要能按当时的权限、镜像和配置重放审计。
- **实现状态**：as-built；快照身份和 schema 版本进入 `agent_snapshot_json`；目标 grant 只从 Scheduler 的可信输入或系统审计继承，调用方同名字段不会成为 authority。Pi 观测记忆的独立实现与未验收范围见 FR-CAP-009。#958 在创建期冻结上下文/输出的 configured、declared、effective、source 与 catalog revision 到 `model_budget`，Pi 物化参数来自同一值；未知 CLI 默认或历史缺字段不伪造补冻，声明不是上游容量证明。详见[预算专题](../PI_MODEL_BUDGET_RECOVERY.md)。
- **代码入口**：[运行时快照应用](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)、[Provider freeze](../../apps/scheduler/src/domains/provider-adapter/freeze.ts)、[Agent profile](../../apps/scheduler/src/agent-runtime-profile.ts)、[共享完整冻结](../../apps/scheduler/src/job-runtime-freeze.ts)。
- **验证证据**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:credential-compatibility`；人工在创建后修改角色并核对执行输入不变。#943/#948 补齐 retry/自动 Hub/Verify/补证/Report 的完整冻结，HTTP 创建与恢复拒绝回归复用 `pnpm ci:integration:recovery` / `pnpm ci:integration:platform-api`；#943 补齐[可信显式恢复](../AGENT_REPAIR_LIFECYCLE.md#缺损快照的可信显式恢复943)：完整内核预算回执或宿主持久执行前证明/完整空历史才允许重新准入当前配置，保留历史有限上限、用量和 Attempt；普通 resume 不替换旧快照，不可证明历史及未知效果仍拒绝。HTTP 恢复后实际领取/Gateway mint 和无变更负例已接既有 recovery 入口。

### FR-JOB-010 Claim、并发和 Lease

- **规范要求**：Scheduler 必须在持久化 claim、全局/项目并发和 lease 约束内领取 Job；#1123 下 `maxGlobalJobs` 与 `maxJobsPerProject` 缺省且未配环境变量时为 null（不限），`maxConcurrentProvisioning` 缺省且未配环境变量时默认为 `2`（未落库覆盖的旧部署升级后同样按 `2` 生效；显式库值 `null` 或 `PROVISION_CONCURRENCY=unlimited` 覆盖为不限），显式数字保留，0 拒绝；项目 null 继承，0 暂停新领取。Lease 续期必须绑定有效 Job/Attempt，过期或迟到回调不得重新取得执行权。
- **协议并发（#2076）**：全局调度策略按[模型协议清单](../../packages/shared-types/src/index.ts)展示各协议的活跃占用。管理员可单独调整、暂停或取消某个协议的限制，不影响其他协议和已领取的 Job。见[配额接口](09-interface-specs.md#不限配额接口1123)。
- **决策来源**：多 Scheduler 副本、重试和迟到网络回调不能造成双执行或跨项目资源占用。
- **实现状态**：as-built；claim 使用持久状态和锁，跨项目按持久服务序号公平轮转，项目内沿持久游标按优先级循环扫描，前页资格变化在回绕后重新核验；有界扫描位置跨 Scheduler 与重启推进，拒绝资格不消耗服务轮次（#1118）。Lease TTL 以[配置](../../apps/scheduler/src/config.ts)为准。
- **代码入口**：[Dispatch 控制](../../apps/scheduler/src/task-execution-control.ts)、[Job lifecycle](../../apps/scheduler/src/domains/job-lifecycle/application.ts)、[全局设置](../../apps/scheduler/src/config.ts)。
- **验证证据**：`pnpm ci:unit:dispatch-limits`、`pnpm ci:integration:dispatch-limits`、`pnpm ci:unit:web-facts`；人工并发抢同一 Job 并核对最多一个 Attempt。

### FR-JOB-011 超时、取消和清理

- **规范要求**：Job 超时、取消或 Reaper 判停滞时必须先原子化状态/账本，再中止 provision、撤销 token、释放设备并清理沙箱；清理操作必须幂等。
- **决策来源**：外部进程和数据库状态可能以不同顺序完成，清理不能依赖单个网络回调成功。
- **实现状态**：as-built；取消、超时、停滞和设备释放复用统一路径。扫描沙箱清理以本库 Job/Attempt 与 sandbox 绑定证明归属，未知或冲突不删除；扫描卷核对本库 Job 与卷归属；新分配的带回执 Docker 卷还须匹配本库 `audit_logs` 中该 `jobId` 与 `generation` 的分配记录，Job 删除后仍可自动回收精确卷，错配/伪造回执触发 `unknown_owner` 冲突并计入 `deepsonar_cleanup_skipped_volumes`（前提是单个 Docker daemon 由单一数据库谱系独占管理，与原库共享同一 daemon 的克隆/恢复库未额外绑定安装/宿主作用域前禁止共享同一 daemon 自动回收）；

  缺少本库回执的历史存量卷（如 #1489 现场既有旧卷）在 Job 不存在时永久保留、绝不自动删除（需人工核对后手动清理并单独计入 `deepsonar_cleanup_untracked_volumes`），显式生命周期清理保留原语义。

  双 UUID 标签不是部署归属证明。共享资产 guest 探针要求唯一只读挂载，回归接既有 Actions。
- **代码入口**：[Job lifecycle recovery](../../apps/scheduler/src/domains/job-lifecycle/application.ts)、[资源清理](../../apps/scheduler/src/resource-cleanup.ts)、[历史 Docker 卷只读归属核对](../SHARED_ASSET_BLOB_STORE.md#历史-docker-卷只读归属核对1489)、[Attempt cancellation](../../apps/scheduler/src/domains/job-attempt/provision-cancellation.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:job-lifecycle`（[终态写入与重复回收](../../apps/scheduler/src/terminal-settlement.integration.test.ts)）、`pnpm ci:integration:recovery`、`pnpm ci:integration:plan-protocol`、`pnpm ci:unit:runtime-cleanup`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:integration:dispatch-limits`、`pnpm ci:integration:shared-assets-volume`。

### FR-JOB-005 未知外部效果禁止重放

#1695 收紧 #1686。Pi 自动摘要流损坏时，[运行器](../AGENT_CLI_RUNTIME_ADAPTERS.md)记录只读诊断并请求停止，不为等待后续回复保留可写会话。请求是否执行、用量和清理状态须分别核验。

议题 #1143 首片补充 [PTY 宿主清理证据](../AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)。通用对账不以 Attempt 终态证明运行退出，新观察仅在精确 owner、先提交凭据撤销、受管销毁确认后结清原终态 marker。

独立 unknown 继续闭锁，PTY 中断后的受治理自动恢复限于固定内部只读摘要；创建期冻结 Job 类型候选上限与独立有效 `never`，历史/导入/类型名称不授予续做权，已认证管理员可在新建显式离线候选 Job 时独立记录一次续做许可（仅冻结身份/版本匹配当前注册实现且支持持久会话捕获与恢复的 Pi；DSH、停用 CLI、缺失或不匹配拒绝），业务输入摘要仅排除创建期禁止传入的顶层 runtime_evidence、dispatched_prompt、runtime_activity，真实执行的诊断更新不能撤销合法许可，也不参与恢复授权；

宿主 checkpoint 首片已接入，原生 assistant 正常停止原因须在有损人工会话投影前独立核验，未完成或不明原因拒绝；固定摘要的创建要求管理员显式授权，续做消费仍须核对原断点、已退出的旧执行和独立许可，详见[原生摘要运行时](06-runtime-view.md#内部只读原生会话续做1181)。真实 HTTP/PG/Runtime 受控回归接既有 Actions。

- **规范要求**：当外部效果无法证明未发生（`effect_pending` / `unknown`，含崩溃、超时、取消后的未证实窗口）时，系统必须将 Attempt/Job 标为不可自动重放路径，通常进入 `orphan`/对账/人工路径，清理 Token、沙箱、画布同步和租约；`replay_policy` 不得被本次结算改宽。
- **决策来源**：未知效果是事实状态，不是普通 transient error；猜测重放可能重复创建资源或修改目标。
- **实现状态**：as-built；`effect_pending`/`unknown` 与 `replay_policy=never` 被单独处理并进入清理/对账路径。#899 允许对非 active 历史效果提供受审计单条人工证据，CLI 单条成功与全局残留分开，未核验计数不报零；#1002 P1-9 在同一结清内核新增 admin/项目归属限定 Management 单条入口，精确重试与活动/排队/覆盖拒绝；不扩大重放、恢复预算或维护权限。

  #1036 A/D 新增两条 admin-only 只读投影（[等待分类](../../apps/scheduler/src/domains/job-control/recovery-diagnostics.ts)与[恢复诊断路由](../../apps/scheduler/src/domains/job-control/recovery-diagnostics-routes.ts)）：把历史等待按内核事实分类（未知效果／已确认平台死路／模型修正耗尽／原因未确认的修正耗尽／业务决定／授权等待／无信号；#1752 明确回执身份核对不等于平台死路归因已确认，按受控 `error_code` 白名单与最新 Attempt 平台恢复失败事实区分平台阻塞、模型可修正与历史缺码/混合耗尽），并列出单 Job 未结清效果与既有动作入口；

  投影不改变结清/恢复 gate，不以无信号等待启动恢复。#1012 正常人工等待的 pending agent_run 仅在宿主已确认原 sandbox 消失且同一活动 Attempt/持久 human 事件仍匹配时，先原子撤销旧运行 grants 再结清；等待标签或中断状态不是退出证明，unknown/清理失败/取消与其他效果仍闭锁。
- **代码入口**：[Attempt 应用](../../apps/scheduler/src/domains/job-attempt/application.ts)、[reconcile](../../apps/scheduler/src/reconcile.ts)、[Effect schema](../../database/schema.sql)、[工作台重试投影](../../apps/web/src)。
- **验证证据**：`pnpm ci:unit:recovery`、`pnpm ci:integration:recovery`；人工核对 unknown 不提示安全重放；#1002 Management 的真实 HTTP 权限/跨项目/Job、精确重试/竞争/原生锁忙及 unknown 用量/已耗预算不变接 recovery；#1036 投影矩阵（分类优先级、脱敏边界）接 `pnpm ci:unit:recovery`，等待分类/单 Job 诊断与权限拒绝回归接 `pnpm ci:integration:canvas-facts`；#899 实际 CLI、active 拒绝/内核结算、竞争与 plan gate 的隔离 PostgreSQL 回归见 `pnpm ci:integration:platform-upgrade`，最终 SHA Actions 结果另计。

### FR-JOB-006 provision never_started 与宿主确认零残留结算

- **规范要求**：provision 只有在明确宿主证据证明外部创建未开始时，才可显式记为 `settled` 且 outcome 为 `never_started`；对于 create 阶段明确返回 HTTP 5xx、未观察到 session、未被取消且无超时/断连信号（`timeout`/`broken_pipe`/`connection_reset`）的失败，若 runner 在清理之后通过宿主权威 `verifyAbsent`（worker-plane 按本次 create 命中的精确 worker 实查，缺 key 或查验失败一律 fail closed）查到 `(jobId, attemptId)` 零残留沙箱，**只写一条带时间点的观测日志**（stage / http_status / list_count / cleaned_leftovers），结算仍按上面的规则落 `unknown`，既不写 `external_effect: false`，也不构成自动重跑的授权、不改变资产生命周期判断（#1309 评审 r2：此刻查不到沙箱不能排除旧请求迟到完成）。

  `sandbox_id` 缺失/存在、错误文本、`reconcile-effects` 的本地 `outcome=not_applied`、没有日志或未看到迟到句柄均不能单独证明未开始/无残留；无法证明的 pending provision 在终态收口后仍为 unknown，已显式结算的真实 never_started / host_verified_absent 不改写。
- **决策来源**：只有明确证明没有外部后果才能安全结束；#874 按 [ADR-0015](adr/0015-governed-completion-recovery.md)收窄历史的无 sandbox 推断，保留迟到 handle、timeout/cancel/orphan 的未知语义。
- **实现状态**：终态收口、定时对账、人工续做和升级命令都保留缺少宿主证据的创建记录（#874、#2050）。任务详情与画布报告共用对账判定。有编号时核对精确销毁回执，无编号时核对创建终态。限量对账仍有可能阻塞的记录未查时，命令不能报告全部结清。
- **代码入口**：[Attempt 模型](../../apps/scheduler/src/domains/job-attempt/model.ts)、[Attempt 应用](../../apps/scheduler/src/domains/job-attempt/application.ts)、[证据判定](../../apps/scheduler/src/domains/job-attempt/reconcile-effects.ts)、[对账执行](../../apps/scheduler/src/domains/job-attempt/reconcile-effects-runner.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:job-lifecycle`、`pnpm ci:integration:recovery` 覆盖[创建与中断](../../apps/scheduler/src/domains/job-attempt/application.integration.test.ts)、明确未开始和迟到回执。`pnpm ci:integration:platform-upgrade` 覆盖[批次上限与单条人工结清](../../apps/scheduler/src/platform-upgrade-reconcile.integration.test.ts)。`pnpm ci:integration:event-ingestion` 核对[任务与画布的缺失证据](../../apps/scheduler/src/domains/event-ingestion/event-ingestion.integration.test.ts)。

议题 #1002 P2-10 增清理前固定诊断的 Job 读回：原 Attempt 首次 append-only audit 与来源引用同事务发布，`GET /jobs/:id` 复用原 scope，以主键查引用并重验 scheduler/项目/Job/Attempt/版本，只返回固定诊断字段，不改变上述 no-start/unknown 规则或保留含凭据失败容器。记录不证明结算/可重放，不猜旧引用或原始 Engine 日志。见[专题](../OPENSANDBOX_1_2_UPGRADE.md#provision-失败诊断1002)；真实 SQL/HTTP/受控 Provider 回归接 `pnpm ci:integration:platform-api`。

### FR-JOB-007 reconcileOnBoot 启动恢复

- **规范要求**：Scheduler 启动时必须在 dispatcher/reaper 前完成 `reconcileOnBoot`：回收孤儿容器与共享资产卷；仅当 Attempt 仍在 `preparing` 且无效果记录时可回到 `pending`；provision 未知效果与 running 中断必须 orphan 并清理，禁止与新调度交错留下半终态。
- **决策来源**：启动恢复必须先处理上一进程的外部遗留，再开放新的领取，避免重复资源和半终态。
- **实现状态**：as-built；启动顺序与准备阶段条件分开实现，unknown 不回到 pending。
- **代码入口**：[reconcile](../../apps/scheduler/src/reconcile.ts)、[Scheduler 启动](../../apps/scheduler/src/index.ts)、[Job lifecycle](../../apps/scheduler/src/domains/job-lifecycle/application.ts)。
- **验证证据**：`pnpm ci:unit:recovery`、`pnpm ci:integration:recovery`、`pnpm ci:integration:job-lifecycle`（[启动对账审计故障与撤权回滚](../../apps/scheduler/src/terminal-settlement.integration.test.ts)）；人工核对 dispatcher/reaper 只在 reconcile 完成后启动。

### FR-JOB-008 Reaper 与终态幂等

议题 #1074 历史 failed 的显式新 Job 续做以合法检查点和完整原账本准入，Plan 另耗派发名额，跨 Job 原预算与绝对修正期限持续累计。详见[人工续做](../HUMAN_CONTINUATION.md#历史-failed-显式续做与原预算链)。

- **规范要求**：Reaper 必须由 Scheduler 判定 timeout、stall、orphan 与人工响应阈值，不得信任 Agent 自报。stall 的在飞 `tool.call` 豁免不是无上限：豁免仅持续到同一 per-image floor 派生的 in-flight 预算（`max(floor×2, 3600)`，#1086；数值入口仍为 [stall policy](../../apps/scheduler/src/domains/job-lifecycle/stall-policy.ts)），超龄按稳定原因 `reaper_inflight_tool_stalled` 收口；在严格低于硬预算的软预警窗口 `[toolQuietAlertSec, inflightToolBudgetSec)` 内允许记录一次性只读 `tool_quiet` 预警（仅落 `payload_json.runtime_activity`，不写 `events`、不刷新活动时钟、不终止 Job 且不唤醒 Hub，#1543）。#1074 的响应超时仅标 overdue，等待保留、执行资源有界回收；晚回复必须通过可验证断点、累计预算与当前授权准入。业务文件清单 v2 必填最小权限 mode（0600/0700），仅保留源所有者执行位，安全恢复失败阻断启动；旧清单不改写且拒绝恢复。取消、超时、迟到回调、创建与销毁必须幂等，不得复活终态 Job。
- **决策来源**：运维判定和外部清理是平台责任，迟到回调不能重新取得执行权。
- **实现状态**：as-built；Reaper 和状态条件更新复用 Job/Attempt effect identity。终态 model token 与 Control token 撤销在同一 Job 终态事务内完成，不另取 Job lock，也不吞掉撤销异常；撤权失败会连同 Job、Attempt、快照和已写审计一起回滚。执行到期优先于租约、普通停滞与在途停滞回收。终态后的真实 HTTP 请求返回 401。
- **代码入口**：[Dispatcher/Reaper](../../apps/scheduler/src/dispatcher.ts)、[Job lifecycle](../../apps/scheduler/src/domains/job-lifecycle/application.ts)、[token revocation](../../apps/scheduler/src/gateway-token-revocation.ts)、[配置](../../apps/scheduler/src/config.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:runtime-cleanup`；`terminal-bootstrap-regression.log` 记录 12 pass/0 skip，覆盖 bootstrap、ordinary Hub 无 v1 audit、依赖执行和 terminal rollback；人工重复取消/迟到回调核对稳定结果。#946 的未知/未结清效果不能被记为人的超时，active/inactive Attempt 与 planned/pending/unknown、多 tick 和正常到期回归接 `pnpm ci:integration:job-lifecycle`；真实通知投递计时仍未实现。

### FR-JOB-014 重试创建新 Attempt

收到 PTY 续做候选时，Dispatcher 必须在外部执行前核验独立后继授权。仅有关联审计的后继须终止，保留原截止时间，并停止由此拒绝引起的自动派生执行。[验收用例](../../apps/scheduler/src/job-rerun.integration.test.ts)

- **规范要求**：可重试的 provision、stream 传输中断或上下文超限在需要重新执行时，必须以有界策略将 Job 重新排队并创建新 Attempt；不得复用已结束的 Attempt 或把未知 Effect 当成安全重试。模型输出 `stopReason=length` 不等于传输中断：已绑定且仍活动的同 Session 可在原权限、完成门、deadline 和预算内有界修正，不重放原输入或未知工具效果。
- **决策来源**：一次 Attempt 的资源和证据必须可独立结算，重试需要新的身份和审计链。
- **人工重跑归因（#2092）**：必须按来源执行和直接后继绑定人工操作。失败次数按执行保留。人工重跑与平台自动恢复（含验证交接和原生只读摘要续做）只在来源明确、直接后继成功时计入恢复，设备分档原因与失败分类独立保留。诊断与统计见[接口约定](09-interface-specs.md#按执行归因与恢复统计2092)。
- **Pi 回复断流（#1684、#1695）**：原生重试结束后仍有 SSE 解析错误时，宿主按失败收口，不追加新一轮指令，不以网关流诊断作为自动重放或继续调用工具的授权。
- **实现状态**：as-built；Job/Attempt 重试分别计数，外部效果按 replay policy 判定。#958 的 Pi length 走同 Session 状态查询/必要 compact/短反馈，有界计数跨进程恢复不重置，压缩无进展或权限/生命周期停止保留具体原因；[专题](../PI_MODEL_BUDGET_RECOVERY.md)列出源码与回归。
- **代码入口**：[Attempt application](../../apps/scheduler/src/domains/job-attempt/application.ts)、[Job control rerun](../../apps/scheduler/src/domains/job-control/rerun.ts)、[重试测试](../../apps/scheduler/src/dispatcher-provision-retry.test.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:job-lifecycle`、`pnpm ci:integration:recovery`。

### FR-JOB-013 运行时配置按层收紧并冻结

- **规范要求**：对支持覆盖的 runtime knobs（含跨 CLI 单条 Shell 命令超时 `shellCommandTimeoutSec` / `shell_command_timeout_sec`，默认 `300s`，合法范围 `10–10800s`，仅作用于受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用；Chrome 长工具镜像按 `CHROME_JOB_STALL_SEC` 兜底），解析顺序必须为 Job > role/project > platform > env，最终值必须冻结到 Job；普通请求次数未配置或显式 0 时不限，显式正数才限制；非法 bootstrap 额度拒绝启动。完整用量分类见[用量限制](../USAGE_LIMITS.md)。role/project 只能在平台上限内收紧，env 仅作引导回退，`provisionTimeoutSec` 目前只接受 platform/env；未知或非法字段必须 fail closed。历史不可变冻结快照缺失新增字段时保持可读并在运行时按兜底策略生效，不改写旧快照。
- **决策来源**：配置覆盖是权限和资源边界，运行时隐式回退会绕过审计。
- **实现状态**：as-built；合法范围与覆盖能力见[runtime knobs](../../apps/scheduler/src/runtime-knobs.ts)及[快照限制](../../apps/scheduler/src/domains/role-runtime-snapshot/sandbox-limits.ts)，并非所有 knobs 都支持 Job/role/project 覆盖。观测记忆在有限 Job 总额下必须显式分配总/主/后台额度，不能按比例猜测或省略分配后放行；冻结总额不限时保持不限，可选后台 cap 只收紧。
- **代码入口**：[runtime knobs](../../apps/scheduler/src/runtime-knobs.ts)、[runtime knob tests](../../apps/scheduler/src/runtime-knobs.test.ts)、[sandbox limits](../../apps/scheduler/src/domains/role-runtime-snapshot/sandbox-limits.ts)。
- **验证证据**：`pnpm ci:unit:dispatch-limits`、`pnpm ci:unit:bounded-contexts`；人工提交未知字段、超过平台上限和 `provisionTimeoutSec` 的非法低层覆盖。#958 的模型客户端预算不是平台 lifetime 额度：显式配置优先于发现声明，缺失 CLI 默认保持未知；配置/冻结回归接 `pnpm ci:unit:credential-compatibility` / `pnpm ci:unit:provider-settings`，恢复守卫复用原修正状态，接 `pnpm ci:unit:executor-real`。

### FR-CTRL-001 API-only Control 与 RepairFeedback

- **规范要求**：Agent 控制面必须 API-only，不得回退 MCP、普通文本或 CLI 控制文件；对请求体超限、schema、权限、工具不允许和作用域失败的严格拒绝路径，必须返回版本化 `RepairFeedback`。报告引用错误只拒绝本次提案并给出字段、修正方法和重提要求。
- **决策来源**：控制面是 Agent 提案边界，结构化拒绝才能保持 Job scope、审计和修复闭环。
- **实现状态**：部分达标（Phase 1）；[操作请求体超限](09-interface-specs.md#稳定错误和-repairfeedback)及部分 Control schema/语义 payload 拒绝路径已返回 RepairFeedback，但 Hub、Verify、Completion Gate 和完整 Proposal/Receipt/Settlement 尚未统一，不把覆盖缺口写成 as-built。
- **代码入口**：[RepairFeedback 类型](../../packages/shared-types/src/repair-feedback.ts)、[平台修复构造](../../apps/scheduler/src/domains/platform-api/repair.ts)、[Control routes](../../apps/scheduler/src/domains/platform-api/routes.ts)。
- **验证证据**：`pnpm ci:smoke:control-api`、`pnpm ci:integration:platform-api`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:capability-pack`；人工提交 MCP/文本回退应被拒绝。#1094 的 [HTTP bootstrap](../AGENT_CLI_RUNTIME_ADAPTERS.md#平台-operation-的-http-bootstrap1094)明确 operation 与原生工具的区别，系统/工作区/启动/完成门提示渲染回归接既有 `pnpm ci:unit:verify-eligibility` / `pnpm ci:unit:executor-real`；最终 SHA Actions 另验，不代替模型效果验证。

### FR-CTRL-002 RepairFeedback 失败分类

- **规范要求**：`RepairFeedback.category` 至少必须区分 `model_correctable`、`transient_retryable`、`unknown_external_effect`、`permanent_failure`；可修正失败必须给出 `next_action`/期望形状信息，unknown 不得暗示模型可猜测重放。
- **决策来源**：错误类别决定模型能否修复、平台是否可重试以及是否必须人工对账。
- **实现状态**：as-built；Control 拒绝路径使用稳定分类，未知外部效果不返回安全重试建议。
- **代码入口**：[RepairFeedback 类型](../../packages/shared-types/src/repair-feedback.ts)、[repair 分类](../../apps/scheduler/src/domains/platform-api/repair.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:integration:platform-api`；覆盖四类 category 和 next_action/shape。

### FR-CTRL-003 observed_shape 脱敏

- **规范要求**：`observed_shape` 只能包含类型、长度、计数等形状信息，不得把凭据、Provider 原文、完整不可信输入或内部堆栈复制进模型上下文。
- **决策来源**：修复反馈需要说明形状但不能扩大泄密面。
- **实现状态**：as-built；反馈仅保留脱敏 shape/摘要。
- **代码入口**：[RepairFeedback shared types](../../packages/shared-types/src/repair-feedback.ts) `describeObservedShape`、[平台修复构造](../../apps/scheduler/src/domains/platform-api/repair.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:integration:platform-api`；人工抽查拒绝响应无 secret/provider 原文。

### FR-CTRL-007 Job Capability Token 与操作白名单

- **规范要求**：真实 Job 必须使用短期 Job-scoped capability token 调用 Control API，token 只允许快照中的 operation ids 和有效期内的 Job；不得用管理 Token、沙箱内长期凭据或项目 API 猜测替代。
- **决策来源**：Control API 是 Agent 提案边界，权限应随 Job 快照收紧并可撤销。
- **实现状态**：as-built；token 只持久化 hash/prefix，Job 终态撤销。
- **代码入口**：[Control routes](../../apps/scheduler/src/domains/platform-api/routes.ts)、[Token store](../../apps/scheduler/src/domains/platform-api/tokens.ts)、[token schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:integration:platform-api`、`pnpm ci:smoke:control-api`。

### FR-CTRL-008 三层严格校验与未知字段拒绝

- **规范要求**：每个 Control operation 必须经过 shared Zod/schema、HTTP handler 和 event-ingestion/application transaction 三层校验；未知字段、非法类型、错误 project/canvas/job 引用必须拒绝，不得静默丢字段。
- **决策来源**：模型输入不可信，单层校验不能保证边界在不同入口一致。
- **实现状态**：as-built；错误 code 与人类消息由 Control input 集中定义。
- **代码入口**：[shared Control schema](../../packages/shared-types/src/index.ts)、[control input](../../apps/scheduler/src/control-input.ts)、[event ingestion](../../apps/scheduler/src/domains/event-ingestion/application.ts)。
- **验证证据**：`pnpm ci:smoke:control-api`、`pnpm ci:unit:bounded-contexts`、`pnpm ci:integration:platform-api`。

### FR-CTRL-009 幂等键、事件去重和速率预算

- **规范要求**：写入型 Control operation 必须使用 Idempotency-Key、event identity 或 effect identity；重复 event/事件去重必须返回原结果或稳定冲突，不得重复执行；语义事件必须按独立桶限流。HTTP API 的进程内 `idempotencyCache` 只能是优化，不能宣称跨副本 durable receipt；durable 去重以事件/效果账本、数据库约束和事务路径为准。
- **决策来源**：网络重试不能重复写入 Fact、Finding、Asset 或终态，进度噪声不能阻塞 done/human。
- **实现状态**：部分达标；Event、Attempt Effect、Report version 和 asset version 有持久身份约束，但 `idempotencyCache` 当前为进程内缓存，重启/跨副本不提供 durable HTTP receipt；默认窗口 60 秒、progress/standard/terminal 为 30/120/8。
- **代码入口**：[平台 API routes](../../apps/scheduler/src/domains/platform-api/routes.ts)、[平台 API registry](../../apps/scheduler/src/domains/platform-api/registry.ts)、[事件摄入](../../apps/scheduler/src/domains/event-ingestion/application.ts)、[事件限流](../../apps/scheduler/src/domains/event-ingestion/rate-limit.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:event-rate-limit`、`pnpm ci:integration:event-rate-limit`、`pnpm ci:integration:platform-api`；人工跨进程/重启核对 HTTP cache 不被当作权威 receipt。

### FR-CTRL-004 受治理语义事件写入

- **规范要求**：Agent 必须通过 `emit_progress`、`emit_fact`、`emit_finding`、`mark_job_done`、`request_human` 等注册 operation 提案语义事件；普通文本、CLI 输出、伪造工具调用、Shell 控制文件或管理 API 不得被当作语义状态。新的 `request_human` 必须带严格 `guidance` 对象，说明问题、用户具体要做的动作、回复方式或可选项，以及回复后的业务计划。Hub 动态提示、固定 Control Skill 和内置角色提问示例都必须遵循同一要求；凭据不得要求用户贴入聊天，也不得捏造配置入口。报告作业经 `mark_job_done.report_citations` 申报共享资产引用，准备与结算时分别核对。不得从 Markdown 或挂载清单推断引用。
- **决策来源**：只有结构化、带 Job 身份的事件才能进入事实和状态机；人工请求要能直接指导用户完成下一步，不让用户从泛化的阻塞描述中猜测操作。
- **实现状态**：受治理 Control operation 与拒绝路径 as-built。`request_human` 已增加指导契约和提示约束。预检和入库遵守相同的空字符与字段长度规则。事件行与副作用共享存储副本，去重与回执校验仍使用原始载荷，见[运行时视图](06-runtime-view.md#正常链路)。
- **代码入口**：[operation definitions](../../apps/scheduler/src/domains/platform-api/operations.ts)、[shared request guidance](../../packages/shared-types/src/human-request.ts)、[事件入库](../../apps/scheduler/src/domains/event-ingestion/application.ts)、[语义副作用](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)、[平台控制 Skill](../../apps/scheduler/src/platform-control-skill.ts)、[Hub 动态提示](../../apps/scheduler/src/executor-real.ts)、[内置角色提示](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)。
- **验证证据**：`pnpm ci:smoke:control-api`、`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:executor-real`、`pnpm ci:integration:platform-api`；检查 strict schema、完整持久化及各提示入口一致性。`pnpm ci:integration:event-ingestion` 与 `pnpm ci:unit:job-lifecycle` 验证跨表写入、拒绝回滚和数据库错误脱敏。

### FR-CTRL-005 标准 RepairFeedback

- **规范要求**：可由模型修正的 schema、引用、权限、状态和字节限制错误必须返回版本化 RepairFeedback，至少含 category、code、operation、path、脱敏 message/observed_shape、current_state_ref、accepted_effects、idempotency_key、proposal revision、repair attempt、remaining budget 和 next_action；不得回显凭据、Provider 原文、完整不可信输入或内部堆栈。
- **决策来源**：错误反馈需要足够修复信息又不能扩大泄密面；模型应重新读状态并用新 revision/key 修正。
- **实现状态**：部分达标（Phase 1）；当前共享类型和部分 Control 拒绝路径具备完整 envelope，Hub、Verify、Completion Gate 和完整 Proposal/Receipt/Settlement 仍未统一。 #776 B 为 mark_job_done 增加持久 revision/key 回执与拒绝额度，独立修正 token 已复用原 Gateway usage ledger 实现显式配置、累计熔断与未知停止；单次调用前输入成本上界仍未知，不代表绝对费用上限或通用完成门；C0 仅为具备当前图查询权限的 Hub 无效引用提供 scoped 刷新指引，不绑定图版本或扩展权限；C1 投影既有 Hub complete 门的有界缺失项，保留原判定与提交时重校验，不构成统一效果回执；见[完成回执专题](../REPAIR_FEEDBACK_DONE_REPAIR.md)。
- **代码入口**：[RepairFeedback shared types](../../packages/shared-types/src/repair-feedback.ts)、[平台修复构造](../../apps/scheduler/src/domains/platform-api/repair.ts)、[Repair tests](../../apps/scheduler/src/repair-feedback.test.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:platform-api`、`pnpm ci:unit:executor-real`；人工核对反馈只含形状/摘要。

### FR-CTRL-006 失败分类与无控制通道回退

- **规范要求**：Scheduler 必须区分 `model_correctable`、`transient_retryable`、`unknown_external_effect`、`permanent_failure`；未知外部效果必须停止自动重放，权限/快照/版本错误必须 fail closed，不得回退到 MCP、普通文本或另一套控制通道。
- **当前动作与历史接受事实**：终态历史请求只读，不授予恢复。#1074 以专属 human_requests、有效执行时钟和可验证文件断点支持人工超时后回复；回复先保存，最新请求/断点/旧执行退出/累计预算/当前授权/普通调度准入全部通过才续做，未知效果不重放。见[人工续做](../HUMAN_CONTINUATION.md)；HTTP/PG 与 Web 回归最终 SHA Actions 另验。
- **决策来源**：不同失败的安全动作不同，回退通道会绕过 Job scope 和审计。
- **实现状态**：as-built（分类与 API 失败路径）；完整 Receipt/Settlement 目标尚未全部落地。 Knowledge/Skill 领域分类及行动建议通过 runtime/HTTP 反馈保留；终态/权限/撤销拒绝与可修正输入分开，见[#903 切片边界](../PROJECT_KNOWLEDGE.md#knowledgeskill-拒绝反馈903-切片)。
- **代码入口**：[trusted kernel 文档](../AI_NATIVE_TRUSTED_KERNEL.md)、[Control input](../../apps/scheduler/src/control-input.ts)、[Job recovery](../../apps/scheduler/src/domains/job-lifecycle/application.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:recovery`、`pnpm ci:smoke:control-api`。

### FR-CTRL-010 完成未知效果的受治理恢复

- **规范要求**：`COMPLETION_EFFECT_UNKNOWN` / `REPAIR_USAGE_UNKNOWN` 必须保留原负回执，并在同一 Job 事务持久化宿主恢复事实；恢复 Hub 只能处理 Scheduler 明确授予的 project/Canvas/Job/Attempt/快照引用，以 revision 与证据摘要 CAS 提交 `reconcile_effects` 或 `stop`；已启动 stale Hub 可用原 grant 提交无目标效果的 `release_stale` 并正常退出。恢复不得与 complete、intents、payload_file 或 plan_basis 混合。只能用精确 effect 的既有宿主证据纯数据库对账，禁止重放未知外部动作、复活终态或自动 succeeded；原活动 Attempt 修正后仍须通过原 Completion/Verify/Plan 门。仅网关失败请求用量待核实的完成准入见 [NFR-REL-009](#nfr-rel-009-平台故障隔离)。
- **决策来源**：#874 将“终态不能提交”收敛为持久可观察、去重且有界的恢复过程，而不扩大模型的权限与副作用边界；见 [ADR-0015](adr/0015-governed-completion-recovery.md)。
- **实现状态**：已合入主线实现 v1，main 616d7a36 工程验收见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)；后续 SHA 另验。独立复核发现已排队但从未启动的恢复 Hub 可因迟到证据失效而阻塞后续恢复，已补严格持久绑定、无任何 Attempt/effect 的失效 Hub 收口源码，覆盖证据变化、原 deadline 与原执行关闭，PG 工程证据归属上述 main 验收基线；不会放宽旧 grant、重置原期限或额度。v1 不提供新执行；#903 通过 [ADR 0016](adr/0016-repair-execution-generations.md)增加显式准入的新执行代际，Gateway/完成门共享归属并保留原期限/累计预算。历史回执不授权恢复。
- **代码入口**：[恢复 schema](../../packages/shared-types/src/completion-recovery.ts)、[恢复事实与泵](../../apps/scheduler/src/domains/job-attempt/recovery.ts)、[回执事务](../../apps/scheduler/src/domains/event-ingestion/completion-receipt.ts)、[Hub application](../../apps/scheduler/src/domains/hub-orchestration/application.ts)、[Reaper](../../apps/scheduler/src/reaper.ts)。
- **验证证据**：`pnpm ci:unit:completion-recovery`、`pnpm ci:integration:completion-recovery`、`pnpm ci:integration:platform-api`；核对原 key/revision 重放、跨项目/Attempt/快照拒绝、无权恢复引用、并发 CAS、重启去重、未知/缺失 usage、pause/human 门及 deadline/额度停止。入口并非已执行结果，详细范围见[完成回执专题](../REPAIR_FEEDBACK_DONE_REPAIR.md#completion-recovery-v1)。

### FR-CAP-007 Capability Pack 机器契约

- **规范要求**：Capability Pack 必须使用 `deepsonar.capability-pack/v1`，声明 id/version/scope/digest、inputs/outputs、platform_tools、网络权限、预算、失败策略和可选 evaluator；不得由 Pack 自行扩大 Job 的权限、镜像、凭据、出网或项目范围。
- **决策来源**：能力可组合但治理边界属于 Scheduler，Manifest 是选择契约而非授权令牌。
- **实现状态**：as-built；内置 Pack 与受信模块均生成不可变 digest。
- **代码入口**：[Capability Pack shared types](../../packages/shared-types/src/capability-pack.ts)、[Pack catalog](../../apps/scheduler/src/domains/capability-pack/catalog.ts)、[设计摘要](../../DESIGN.md)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:integration:platform-api`。

### FR-CAP-001 发现目录不等于授权

- **规范要求**：能力发现（目录/Manifest）不是授权。Scheduler 必须按项目范围、Job 快照、平台工具 allowlist、镜像兼容性和网络策略决定可执行集合；Pack、Skill、CLI 不得拥有第二执行通道。
- **决策来源**：Agent 可以自主选择能力，但实际权限必须由内核在当前 Job 边界内重新准入。
- **实现状态**：as-built；catalog/discovery 仅提供选择入口，admit 路径重新校验可执行集合。
- **代码入口**：[Capability Pack](../../apps/scheduler/src/domains/capability-pack/)、[CLI admission](../../apps/scheduler/src/domains/cli-capability/admit.ts)、[Extension admission](../../apps/scheduler/src/domains/extension-materialization/admit.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:cli-capability`；人工尝试扩展工具/镜像/出网/项目范围应被拒绝。

### FR-CAP-002 Job 级能力发现

- **规范要求**：当前 Job 必须提供有界只读的 `list_capabilities`、`search_capabilities`、`describe_capability`、`validate_composition`、`preview_materialization`；发现结果不得直接等同执行授权。
- **决策来源**：Agent 需要自主选择能力，Scheduler 仍须按快照、项目和镜像重新准入。
- **实现状态**：as-built；目录只投影摘要，详细契约需显式 describe。
- **代码入口**：[Capability discovery](../../apps/scheduler/src/domains/capability-pack/discovery.ts)、[operation registry](../../apps/scheduler/src/domains/platform-api/operations.ts)、[能力测试](../../apps/scheduler/src/domains/capability-pack/capability-pack.test.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:integration:platform-api`。

### FR-CAP-003 受治理 Skill 拉取

- **规范要求**：Agent 必须先从 trusted+enabled 源 `list_available_skills`/`search_skills` 取得 selector 与 content hash，再通过 `pull_skill` 拉取有界文件；拉取不得安装任意包或改变 Job 权限，不得读取未冻结或未授权来源。
- **决策来源**：业务 Skill 可插拔但不能成为绕过平台准入的安装入口。
- **实现状态**：as-built；内容 hash、源信任和 Job token 均重新校验。#960 的 sync 只暂存候选，不改已批准 live；新 Job 在显式 hash+epoch 审批前仍冻结 A，批准 B 不切换旧 Job A。候选/年龄 warning 是排除 `catalog_hash` 的观测，不扩大授权。详见 [IR-007](#ir-007-git-skill-source)。 #778 增加独立[离线适用证据校验](../../agent-harness/capability-applicability/README.md)，仅验证导出的一致性及 JSON 断言，不改变在线拉取或证明方法有效。
- **代码入口**：[Skill operation registry](../../apps/scheduler/src/domains/platform-api/operations.ts)、[Skill source route](../../apps/scheduler/src/domains/skill-source/routes.ts)、[Skill pull 测试](../../apps/scheduler/src/skill-pull.test.ts)。
- **验证证据**：`pnpm ci:unit:startup-gate`、`pnpm ci:unit:capability-pack`、`pnpm ci:integration:platform-api`。

### FR-CAP-004 Capability 组合权限不扩张

- **规范要求**：`validate_composition` 和物化前校验必须拒绝超出冻结 platform_tools、allow_egress、镜像或项目范围的组合，并返回可修复或永久失败反馈；不得静默裁剪后执行未知组合。
- **决策来源**：模型提交的 Manifest 属于不可信提案，显式拒绝比隐式降级可审计。
- **实现状态**：as-built；权限扩张返回 `PERMISSION_ESCALATION` 类 RepairFeedback。
- **代码入口**：[Capability discovery](../../apps/scheduler/src/domains/capability-pack/discovery.ts)、[role snapshot policy](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)、[platform tools tighten 测试](../../apps/scheduler/src/domains/role-runtime-snapshot/platform-tools-tighten-697.test.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:bounded-contexts`。

### FR-CAP-005 受治理 CLI Capability

- **规范要求**：通用 CLI 必须以登记的 Capability Module/Pack 进入目录、经镜像兼容性与前置条件校验并冻结；Agent 不得在 Job 内任意安装 CLI 或以未准入命令静默降级，CLI 输出只能作为 Evidence/Fact 输入。
- **决策来源**：工具二进制与调用边界是供应链与执行权限边界，不能由任务内容任意改变。
- **实现状态**：as-built（[通用 CLI 与手册绑定](../CLI_CAPABILITIES.md)及 `binary.rea.cli`）。Hub 的 base/audit 能力标签与准入共用目录。未登记、工具缺失和镜像不兼容分别拒绝；已登记但未开放的能力不绑定手册。历史未接线的语言服务器能力切片已在 #2065 物理移除，镜像预装工具（如 `deepsonar-chrome-audit` 的 `clangd`）按镜像离线工具手册使用。
- **代码入口**：[CLI admission](../../apps/scheduler/src/domains/cli-capability/admit.ts)、[CLI catalog](../../apps/scheduler/src/domains/cli-capability/catalog.ts)、[能力契约测试](../../apps/scheduler/src/domains/cli-capability/cli-capability.test.ts)。
- **验证证据**：`pnpm ci:unit:cli-capability`、`pnpm ci:unit:capability-pack`、`pnpm ci:integration:hub-runtime-image`、`pnpm ci:images`。

### FR-CAP-008 能力选择证据审计

- **规范要求**：精确版本/hash 的配置选择、拉取、声明使用和独立结果应分别呈现；不得将 Job 成功、模型反馈或组合成功解释为单能力有效性，不建立第二经验账本。
- **实现状态**：#778 A 离线关联报告与本项目 Skill 在线条件建议/选择声明已实现；曝光、独立质量和成本归因未知，平台源及 Pack 建议未评估。详见[非模型验收矩阵](../SKILL_SUGGESTIONS.md)。
- **代码入口**：[离线证据报告](../../agent-harness/capability-evidence/report.mjs)、[在线建议](../../apps/scheduler/src/domains/project-knowledge/skill-suggestions.ts)。
- **验证证据**：`pnpm ci:unit:project-knowledge` 与 `pnpm ci:integration:project-knowledge`；固定合成对照、权限/撤权/幂等/选择与拉取分离回归，以及实际只读 SQL 导出到 v2 报告的 PostgreSQL 集成回归。真实模型验收已豁免，不能据此宣称效果收益。

### FR-CAP-006 Plan 协议的当前边界

- **规范要求**：新执行只接收当前 Plan v2，v1 不可变历史只读。目标区分 `origin`（`user` | `scheduler_default`）与独立开关 `require_operator_attestation`：授权用户以 CAS 定义或接管 objective、完成策略、有限 lifetime 预算与签收要求；无持久化目标且无损坏键/历史 v1 时，Scheduler 按冻结输入与项目规则确定性派生 `origin=scheduler_default`、`require_operator_attestation=false` 默认目标供 Hub 自主启用。模型路线必须绑定当前版本，不得改变目标或重置计数。依赖任务必须复用现有 Hub Intent admission 与 Job/Attempt/effect，先核对实际成功 Attempt、来源及留存输出。PlanResult 和输出关联不得取得语义完成 authority。
- **预检复用（#2199）**：预检版本失效时，写事务必须丢弃旧模型和候选账号限制，按当前配置整批重新准入。版本一致时，必须复查各任务已选账号与上游模型的冷却状态。仅因冷却替换账号时，必须保留原模型，且仅能选用原同模型池中重新通过授权、绑定和容量检查的账号。无合规账号时返回可修正的拒绝并回滚整批提交。
- **决策来源**：#775 / #1589；[ADR-0012](adr/0012-plan-v2-execution.md)、[ADR-0030](adr/0030-plan-v2-autonomous-dag-and-attestation-gate.md)；模型提案、内核预算与可选操作员完成判据分责。
- **实现状态**：v2 objective CAS、内核默认目标派生与自主启用、`require_operator_attestation` 独立签收门开关、多轮路线、累计预算、依赖/输出校验、停止原因及持久接纳回执已接线；当前 owner/Canvas/项目与 Plan 身份一致的 continue 语义事件以字符串消费水位防止终态/重启重计，活动或 ready 工作延后评估，新事件仍计数，来源不一致 fail closed；执行投影的 complete/completed 只表达工程路线输出条件，`require_operator_attestation=true` 时任务完成要求完整当前正向操作员判据和来源读取，`require_operator_attestation=false` 时 DAG 完成后允许 Hub 恢复普通 `submit_hub_decision` 响应 Verify 补证或收口并继续受既有 Verify/报告硬门约束。

  输出关联不证明语义。2026-10-31 已物理删除 `applyHubPlanAdapter`、`persistPlanAudit`、side-effect writer 及纯 legacy adapt helpers/types/exports；普通 HubIntent 仍走原 handler，不制造新的 v1 `plan_protocol` 或 audit，immutable v1（含 `hub_intent_adapter`）仅供历史读取。

  根本地 replay 已完成 normal→all7negative→normal 三次退出 0，当前 v2 单一 SQL/HTTP fixture 的 17 个 outcomes/traces 匹配，七个注入故障均按预期使 gate 失败；`artifacts/plan-replay/report.json` 虽为 passed=true，但 provenance 为 dirty 的其他 commit，不能作为 `5619154f` 精确 SHA 验收。

  上述本地 replay 保留历史范围；本轮工程已随 [#831 在 fdb55a01 主线 Actions 验收](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，后续修复 SHA 仍另验，模型收益 unknown。
- **代码入口**：[共享 Plan 契约](../../packages/shared-types/src/plan.ts)、[objective](../../apps/scheduler/src/domains/plan-protocol/objective.ts)、[执行](../../apps/scheduler/src/domains/plan-protocol/execution.ts)、[输出关联](../../apps/scheduler/src/domains/plan-protocol/execution-output.ts)、[完成判据](../../apps/scheduler/src/domains/plan-protocol/decision.ts)、[历史 audit reader/test](../../apps/scheduler/src/plan-protocol.test.ts)、[回放夹具](../../agent-harness/plan-replay/README.md)。
- **验证证据**：`pnpm ci:unit:plan-protocol`、`pnpm ci:integration:plan-protocol`；覆盖 objective/route CAS、累计预算不重置、依赖/实际字节/输出关联、未知效果、终止及 v1 新写入拒绝；根本地 replay/negative logs 保留上述历史范围；本轮工程组合的实际 Actions 验收见[#831 摘要](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，不覆盖后续修复 SHA。

### FR-CAP-009 受治理 Pi 会话观测记忆

- **规范要求**：可选观测记忆必须按准入插件及冻结 Job/当前 Session 隔离，仅经 Gateway 使用冻结模型和内核签发的独立 workload 凭据。有限总额必须显式分配 total/main/background，不能按比例或隐含预留推导；pending/unknown 记账、终态撤销和脱敏由内核控制。记忆仅是上下文，不能成为 Fact/Evidence 或语义完成 authority；协议、权限和未知效果不得静默降级。
- **决策来源**：#815 已确认原则；[ADR-0013](adr/0013-governed-pi-memory.md)。
- **实现状态**：注册/冻结配置、独立 Gateway workload/额度/usage ledger、私有 wrapper、RPC/历史 Session 脱敏已进入根工作树；默认 opt-in，有限总额须显式分配。

  新 Job 按选定镜像版本执行 OM 专属下限，缺失/非法/旧 metadata 拒绝；生产启动守卫独立检查 installed package/entry/wrapper。本地实际构建 base 镜像的内容预检、canonical Pi/OM RPC、缺包/缺 wrapper Docker 拒绝及适配器回归均已通过，集中见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。

  内核已知请求前 transport、持久零用量结算及 provider 防冒充也已通过，见 [Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。本轮工程已随 [#831 在 fdb55a01 主线 Actions 验收](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)；后续修复 SHA、发布通道/平台和 registry/catalog 仍另验，质量/成本收益 unknown。
- **代码入口**：[共享注册与配置](../../packages/shared-types/src/pi-extensions.ts)、[预算策略](../../apps/scheduler/src/gateway-om-budget.ts)、[Gateway](../../apps/scheduler/src/gateway.ts)、[受审 wrapper](../../agent-harness/pi-observational-memory-governed.ts)、[脱敏边界](../../packages/runtime-sandbox/src/pi-observational-memory.ts)；细则见[集成](../PI_OBSERVATIONAL_MEMORY_INTEGRATION.md)、[Gateway](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)和 [RPC](../PI_OBSERVATIONAL_MEMORY_RPC.md)。
- **验证证据**：镜像身份、真实 RPC 场景、独立生产 guard Docker 正负例与版本/适配器回归见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)；Gateway/Session 定向证据及其他根套件见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。本地 base 验收不替代 `pnpm ci:images` 的全镜像/平台结果及最终组合 CI。503 仅在内核证明未启动且零用量/effect `never_started` 持久结算后返回，请求次数不退还；settlement 失败及 ledger `unknown`/`pending` 保持 409 硬失败，Provider JSON/SSE/refusal 文案不构成 authority。

### FR-KNOW-001 项目知识的受治理生命周期

- **规范要求**：项目 Memory 和 Skill 必须保持稳定身份和不可变版本。草稿、候选和评测输入不得进入普通 Job 目录。读取时必须同时满足 Job 冻结权限与当前授权，不得复活原 Job 的 token。
  - **任务关联知识（#2053）**：按任务固定版本授权。生效版不可见时保留可读历史，不返回或检索受限元数据。固定原文不可用时明确标记，不以当前标题代替。两版详情分别加载，任一版读取失败不影响另一版。切换任务或无法重新确认权限时隐藏原有详情。
  - **任务收尾**：`submit_task_knowledge_suggestion` 对普通业务角色默认启用（可通过全局/项目 `platform_tools` 收紧关闭，`hub`/`system` 角色不可用），获授权的业务 Job 可以在原会话中提交有证据的建议。任务成功后在原画布汇总。符合条件的 Memory 直接入库，Skill 保留为候选。操作员可以单独送评，评测结果不自动发布。见[现行契约](../PROJECT_KNOWLEDGE.md)。
  - **自动下架（#2086）**：项目管理者可通过[项目设置](09-interface-specs.md#项目知识接口752-与项目批次)覆盖闲置天数、确认采用后的负评任务数和闲置启用时间。项目未设置或明确清空的字段继承全局策略。项目存量空值仍按系统默认判定，管理接口必须区分实际值及来源。存量异常不能阻断其他设置读写。管理接口只标明受影响的白名单字段或异常类别，告知人工修正方式。修改时记录脱敏前后值及实际清空范围。恢复宽限期仅限全局配置。
  - **显式整理**：`request_project_knowledge` 仍须校验来源、版本摘要、权限、预算、幂等和未决效果。不得通过反馈绕过准入。
  - **用后评价与下一步指引（#1774）**：实际使用后必须评价所用版本，修订不替代评价。`read_project_knowledge`（含迁移窗口只读别名 `read_project_memory`）与 `pull_skill` 在当前 Job 已授权 `record_knowledge_feedback` 时，在 `usage_ref` 旁附带非阻塞 `feedback_hint`（未授权省略，不扩权）；同时全部 Job Control API 接口（`/capabilities`、`/agent/capabilities_list`、`GET/POST /operations/:operationId` 与 4xx/5xx 拒绝响应，以及 `/openapi.json` 的 `x-deepsonar-note`）统一返回顶层 `note` 告知下一步动作（仅作操作指引，不扩权、不代替门禁，4xx/5xx 含 `repair.next_action` 时保持一致）。`record_knowledge_feedback` 仅记录反馈，返回 `{usage_ref,state:"recorded"}`，不返回 `work_ref`，不创建整理工作。缺评不阻止业务完成；仅拉取不能证明采纳或收益。
  - **独立评测**：需要治理的非复用提案须经过 maker、六类场景各两个独立试验组、evaluator 和 reviewer，才可原子激活。共同材料须显式选择并冻结 `task_inputs`。试验不能读取评分规则或另一组输入；快照收紧工具、网络和角色预加载权限。
  - **晋升限制**：仅目标场景的对照组可以失败；目标组与所有安全组必须通过。未执行、缺证或效果未知时保留旧生效版本。累计预算为后两阶段预留两个 Job；治理摘要变化阻止旧工作继续，不重置历史。
- **决策来源**：Scheduler 负责权限、证据、预算和结算。[ADR 0023](adr/0023-project-knowledge-collection.md) 与 [ADR 0024](adr/0024-project-knowledge-batching-admission.md) 记录曾取代 [ADR 0021](adr/0021-knowledge-source-preview.md) 部分限制的自动批次方案。来源数、时间间隔、装箱、连续失败停发和唤醒规则均属历史，不能作为新授权。
- **实现状态**：#1219 已移除业务 Job 终态自动登记、`collector` 和活动页 `collection`。`GET /projects/:id/knowledge/backfill` 仅读取历史，不判定资格、不触发整理。历史工作、快照、回执和预算不改写。知识页分别展示拉取、采纳、反馈覆盖率与缺口。
- **代码入口**：[调度唤醒](../../apps/scheduler/src/knowledge-wake.ts)；[工作链](../../apps/scheduler/src/domains/project-knowledge/work.ts)；[快照隔离](../../apps/scheduler/src/domains/project-knowledge/job-isolation.ts)；[评测/结算](../../apps/scheduler/src/domains/project-knowledge/settlement.ts)；[activity](../../apps/scheduler/src/domains/project-knowledge/activity.ts)；[反馈记录](../../apps/scheduler/src/domains/project-knowledge/feedback.ts)；[Control 契约](../../packages/shared-types/src/project-knowledge.ts)。
- **验证证据**：`pnpm ci:unit:project-knowledge`、独立 `TEST_DATABASE_URL` 下的 `pnpm ci:integration:project-knowledge` 和 `pnpm ci:unit:web-facts`。核对跨项目隔离、精确版本、拒绝与重提、显式请求幂等、反馈不建工作、历史只读、6×2 评测和预算限制。#777 的模型收益需独立证据，#752 的历史验收不外推。

### FR-KNOW-002 跨项目 Skill 精确授权

- **规范要求**：项目知识默认私有；来源项目有 `projects:write` 权限的管理者只能授予接收项目已审批的精确 Skill 版本。授权不得审批草稿/候选、扩及未来版本，亦不得传递来源 Memory、Evidence、凭据或执行权限。Job 创建时冻结精确目录，读取时与当前版本/授权撤销及全局源和项目禁用的不可逆 epoch、源 instance 身份取交集；重新启用或重新授权不得扩大旧 Job 的冻结范围。
- **决策来源**：发现目录不是授权，跨项目复用只能以最小范围、可撤销的内容许可实现；详见[项目知识专题](../PROJECT_KNOWLEDGE.md)。
- **实现状态**：#752 独立试验分支已实现精确 grant、批准版本校验、冻结目录和读取复核。#960 的全局源候选不继承 live 授权；批准 B 只影响后续 Job，旧 Job A 保留原 CAS；显式禁用/撤信任仍按不可逆 epoch 拒读，恢复同 hash 也须当前 epoch 候选审批，不能恢复旧 epoch Job。真实多副本和生产权限试验尚未执行，本次服务/PG 回归只编写未运行。
  本轮自动批次与trial不扩大这些授权；activity只汇总本项目拥有且在本项目消费的usage，不把全局源或跨项目grant使用数视为本项目积累。字段与投影边界见[接口视图](09-interface-specs.md#项目知识来源与历史资格1035)，本轮最终SHA Actions待验。
- **代码入口**：[授权策略](../../apps/scheduler/src/domains/project-knowledge/grant-policy.ts)、[目录冻结](../../apps/scheduler/src/domains/project-knowledge/catalog-snapshot.ts)、[全局源快照](../../apps/scheduler/src/job-skill-catalog.ts)。
- **验证证据**：`pnpm ci:integration:project-knowledge`；人工以两个项目核对未审批版本拒授、旧 Job 不见新授权、撤销后拒读（生产环境未执行）。

### FR-CANVAS-001 Canvas 过程图与只读节点

- **规范要求**：Canvas 必须保存 root、Intent、Fact、Finding、Job 节点及有向边和 durable revision；Agent/Web 不得提交节点坐标或直接改写过程状态，坐标和投影由服务端/Web 布局逻辑生成。
- **决策来源**：Canvas 是过程真相，布局提示不能成为业务状态写入口。
- **实现状态**：as-built；节点/边变化写入 revision/change log，Web 读取投影。
- **代码入口**：[Canvas schema](../../database/schema.sql)、[Canvas routes](../../apps/scheduler/src/domains/canvas/routes.ts)、[Canvas sync](../../apps/web/src/canvas-sync.ts)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:canvas-lifecycle`、`pnpm ci:unit:graph-references`。

### FR-CANVAS-002 有界 graph_query 与引用集

- **规范要求**：Canvas 查询必须按 Job scope、脱敏规则、单次查询硬上限及显式配置的累计调用/字节额度返回有界结果；每次结果必须标记截断/省略和 `referable_ids`，不得提供任意 `canvas_id`/`project_id` 越权查询。
- **决策来源**：上下文按需读取降低泄露和上下文失控风险，引用集是提交决策的可验证边界。
- **实现状态**：as-built；累计额度及无限语义见[用量限制](../USAGE_LIMITS.md)，计数和审计仍保留。完整响应另有源码硬上限（含引用及元数据），超限返回 `graph_query_response_too_large`，不写入计数、已见引用或 Plan 读取证明。证据仅返回预览时，不授权被截断的 Fact 引用。#1580 已支持 `kind="delta"` + `since_revision` 增量新息查询（复用持久 `canvas_changes` 水位，沿用 `GraphScope` 盲审与敏感键过滤，越界返回可修正 `graph_query_cursor_gap`），并在 `overview` 暴露 `canvas_revision`。#1725 已支持 `kind="findings"` 的可选 `scope="project"` 与 `query`/`location` 项目内有界只读查重摘要（由当前 Job 绑定 `project_id`，仍禁止传 `canvas_id`/`project_id`，不含全文 `summary`，跨画布记录不进 `referable_ids`）。项目级 `findings` 和 `finding_detail` 按作业类型、图作用域、角色及冻结隔离模式判定盲审，并在读取前复查持久化 Job。命中盲审条件或无法从快照确认范围时返回 422，反馈引导在同一会话改查当前画布（#2055 / #2146）。
- **代码入口**：[Graph Query](../../apps/scheduler/src/graph-query.ts)、[Graph Query Delta](../../apps/scheduler/src/graph-query-delta.ts)、[Project Finding Lookup](../../apps/scheduler/src/domains/finding-research/lookup.ts)、[shared graph schemas](../../packages/shared-types/src/index.ts)、[Graph budget tests](../../apps/scheduler/src/graph-budget.test.ts)。
- **验证证据**：`pnpm ci:unit:graph-references`、`pnpm ci:integration:graph-references`、`pnpm ci:integration:finding-research`。

### FR-CANVAS-003 durable 变更与广播账本

- **规范要求**：Canvas 节点/边变化必须进入 durable change log；向运行中 Worker 广播必须先记录 planned，再记录 injected/failed/unknown，不得因进程崩溃把未知投递当作已成功或自动重复注入。
- **决策来源**：实时 bus 只能加速，数据库和 evidence 才能补读和审计。
- **实现状态**：as-built。`canvas_broadcasts` 保存 effect_id、payload sha 和投递状态。订阅绑定原 Attempt，发送前的建账事务遇到可恢复数据库冲突时有界重试（#1664）；运行尾段在关闭 stdin 前同步摘除入站广播与人工消息订阅，仅写前经宿主不可伪造品牌证明 0 字节未发送（订阅已失效或 `StdinClosedBeforeWriteError`，且人工消息未写入任何工作区附件）时结算为 `failed` / `settled(external_effect=false)`，已写工作区附件、伪造错误、发后与落库失败仍保持 `unknown`（#1671）。
- **代码入口**：[Canvas updates](../../apps/scheduler/src/canvas-updates.ts)、[Canvas delta](../../apps/scheduler/src/canvas-delta.ts)、[broadcast contract](../../apps/scheduler/src/domains/canvas/broadcast-contract.ts)。
- **验证证据**：`pnpm ci:unit:recovery`、`pnpm ci:unit:web-facts`、`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:canvas-lifecycle`。

### FR-CANVAS-004 人工消息两阶段 ACK

- **规范要求**：人工消息必须区分 planned/injected/acknowledged/unknown/failed；`injected` 只表示写入 Agent 输入，ACK 必须来自显式 `ack_human_message` operation，普通文本不得隐式确认。人工回复、消息账本写入、恢复准入、Agent ACK 与 Job 完成保持独立语义；回复不表示授权、执行恢复、已读或完成。复查原附件也不触发投递、确认或恢复。跨实例带入的消息只保留历史，禁止再次投递或补写确认。
- **决策来源**：运输成功不等于模型读取和处理成功，人工介入必须可追踪。
- **实现状态**：as-built；消息与 ACK 有独立时间戳和审计字段。#1012 补齐所有 waiting_human 回复/忽略的共享安全准入；只有修正根存在时追加代际：宿主先以原 sandbox 已消失的清理结果收口同一 Attempt 的正常人工等待 run，不改变未知用量；Canvas → Job 锁内复用原额度、期限、暂停与效果门，核对并保存原冻结请求策略，有修正根时建立 resume-frozen 代际，再关闭旧 Attempt、原子撤销旧 Gateway/Control 凭证和入队；拒绝回滚消息/节点/状态，重复提交不重复代际，不重置历史根或预算。
- **代码入口**：[human messages](../../apps/scheduler/src/domains/canvas/human-messages.ts)、[schema](../../database/schema.sql)、[Web message tests](../../apps/web/src/human-messages.test.ts)、[附件复查](../../apps/web/src/components/MessageAttachments.tsx)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:web-facts`、`pnpm ci:integration:canvas-facts`；`pnpm ci:integration:recovery` 的真实 HTTP 回复/忽略 → 领取/新 owner → Gateway → 完成，以及阻塞无写入回归。

### FR-CANVAS-005 覆盖前沿定列骨架、Plan v2 收敛模式与带前提负向 Fact

- **规范要求**：Canvas 必须以定列骨架表持久化显式覆盖前沿（`canvas_coverage_items`），支持规范唯一键、五态合法行锁迁移、跨画布防越权引用与服务端分页筛选；`Plan v2` / `CompletionPolicy` 必须支持用户 CAS 锁定的 `convergence_mode`（默认 `reachability` 零额外负担，`coverage` 模式下未清零且预算未耗尽时阻断 Hub 提前完成）；`emit_fact` 必须支持可选严格字段 `preconditions` 并在 Artifact 与图投影中透传未测维度。覆盖前沿不得绕过 `goal_review` 与独立 `Verify` 硬门。
- **决策来源**：[ADR 0029](adr/0029-coverage-frontier-and-convergence-mode.md)（#1578 / #1579）。
- **实现状态**：as-built（工程实现）；真实模型召回率收益在独立基准实测前保持 `unknown`。
- **代码入口**：[Coverage model](../../apps/scheduler/src/domains/coverage-frontier/model.ts)、[Coverage store](../../apps/scheduler/src/domains/coverage-frontier/store.ts)、[Close gate](../../apps/scheduler/src/domains/hub-orchestration/close-gate.ts)、[Shared coverage schemas](../../packages/shared-types/src/coverage.ts)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:canvas-facts`、`pnpm ci:unit:plan-protocol`、`pnpm ci:unit:migrations`。

### FR-ART-001 Artifact 作为内部写入真相

- **规范要求**：`emit_fact`/`emit_finding` 必须先写入版本化 Artifact，再投影 Canvas Fact/Finding；Artifact 必须包含 kind、schema_version、claims、evidence、relations 和 provenance，不能只保存 maker 文本。
- **决策来源**：内部真相需要版本、结构化声明、证据关系和来源，外部投影可按产品需要演进。
- **实现状态**：as-built；同一 artifact key 的新写入 supersede 旧 revision。
- **代码入口**：[Artifact model](../../apps/scheduler/src/domains/artifacts/model.ts)、[Artifact persistence](../../apps/scheduler/src/domains/artifacts/persist.ts)、[Artifact schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:finding-protocol`、`pnpm ci:integration:canvas-facts`。

### FR-ART-002 Artifact 关系与项目边界

- **规范要求**：Artifact claim/evidence/relation 必须使用受约束类型、ordinal 和摘要引用；关系只能指向同项目已有 Artifact，不得自指或跨项目挂接。
- **决策来源**：证据图必须可检查，关系范围不能突破租户隔离。
- **实现状态**：as-built；应用层和数据库约束共同阻止非法关系。
- **代码入口**：[Artifact persistence](../../apps/scheduler/src/domains/artifacts/persist.ts)、[schema constraints](../../database/schema.sql)、[Artifact tests](../../apps/scheduler/src/domains/artifacts/artifacts.test.ts)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:finding-protocol`。

### FR-ART-003 Artifact 与投影状态分离

- **规范要求**：Artifact 的 submitted/superseded、Fact 的 verification_status、Finding 的 verify_status/disposition 和 Report 状态必须各自独立；投影失败不得改写内部 Artifact 或其历史版本。
- **决策来源**：不同状态由不同责任方拥有，合并会让报告或人工处置反向污染事实。
- **实现状态**：as-built；跨域状态在各自表和事务边界中维护。
- **代码入口**：[Artifact model](../../apps/scheduler/src/domains/artifacts/model.ts)、[Finding state matrix](../../apps/scheduler/src/finding-state-matrix.ts)、[报告实现](../../apps/scheduler/src/report.ts)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:bounded-contexts`。

### FR-FACT-001 结构化 Fact 契约

- **规范要求**：Fact 必须从受治理 Control operation 写入 Canvas，携带明确标题/描述、来源 Job/Attempt、结构化观察或验证字段和可选 Artifact/Evidence；不得把普通文本 verdict 当作 Fact。
- **决策来源**：Verify 和 Report 只能消费可定位、可校验的观察证据。
- **实现状态**：as-built；事实节点与来源 Job 关联并支持 keyset 分页。
- **代码入口**：[Fact contract](../../apps/scheduler/src/domains/canvas/fact-contract.ts)、[Fact routes](../../apps/scheduler/src/domains/canvas/facts.ts)、[Canvas schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:canvas-facts`。

### FR-FACT-002 Fact 证据信任态独立

- **规范要求**：Fact 必须拥有独立的 `unverified/verifying/verified/rejected/needs_human` verification_status；人工更新 Fact 状态不得改写 Finding 的 verify_status 或 disposition，报告数量门禁只计入 verified Fact。
- **决策来源**：证据可信度与命题是否确认是不同维度。
- **实现状态**：as-built；数据库检查约束只允许 Fact 节点携带该字段。#1019 的只读用途投影区分记录、关联与实际采用，普通 unverified 不构成人工待办，历史 verifying 静态展示；需要处理的原因及当前判据/证据影响分别可查，详见[事实用途](../EVIDENCE_TRACE.md#事实用途与待处理投影1019)。最终 SHA Actions 验收另记。
- **代码入口**：[Fact verification](../../apps/scheduler/src/domains/canvas/fact-verification.ts)、[Fact UI](../../apps/web/src/FactDetailPanel.tsx)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:canvas-facts`、`pnpm ci:unit:web-facts`。

### FR-FACT-003 Fact 引用、来源和证据链

- **规范要求**：Verify 使用的每个 Fact 引用必须解析到真实 Canvas Fact，检查 finding 归属、source Job/role ownership、subject revision 与内容完整性；Artifact 四表缺行不能被误判为唯一悬空条件。
- **决策来源**：证据链既要阻断悬空/自证，也要保持 Artifact 与 Canvas Fact 的职责分离。
- **实现状态**：as-built；`used_fact_ids` 解析失败会进入 rework/阻断。
- **代码入口**：[Fact evidence trace](../../apps/scheduler/src/fact-evidence-trace.ts)、[Verify gate](../../apps/scheduler/src/verify-fact-gate.ts)、[trace tests](../../apps/scheduler/src/fact-evidence-trace.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:canvas-facts`、`pnpm ci:integration:finding-protocol`。

### FR-FIND-006 Finding 协议与系统重算

- **规范要求**：Finding 必须按冻结 protocol 选择 profile/category/severity/evidence/impact；受支持的 CVSS 3.1/4.0 vector 必须由 Scheduler 重算 `scoring_json`（`base_score`、`base_severity`、`source="system_recomputed"`），Agent 提供的分数不得直接成为真相；`findings.severity` 优先遵循显式提交的策略 `severity`，仅在未提供 `severity` 时回填系统重算的 `base_severity`（核对日期 2026-12-26）。
- **决策来源**：Finding 是风险投影，评分策略与允许 profile 必须由平台治理；CVSS 基础分仅作参考分展示，不得静默抬升显式低危/信息策略定级。
- **实现状态**：as-built；默认 profile 为 `security.vulnerability`，默认不强制评分但可按 protocol 配置。
- **代码入口**：[Finding protocol](../../apps/scheduler/src/finding-protocol.ts)、[Finding shared types](../../packages/shared-types/src/index.ts)、[事件副作用](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)、[协议测试](../../apps/scheduler/src/finding-protocol.test.ts)。
- **验证证据**：`pnpm ci:unit:finding-protocol`、`pnpm ci:integration:finding-protocol`。

### FR-FIND-001 结构化 Fact 进入 Finding

- **规范要求**：工作角色提交的结构化事实进入 Canvas 后，符合条件的发现必须落为 Finding；普通文本 verdict 不得计入 Verify 门禁。Fact 证据信任态与 Finding Verify 分责，Verify 不得重读 maker 结论当作证据。
- **决策来源**：Fact/Finding 分责是验证链路的边界，Finding 不能由 maker 文本直接确认。
- **实现状态**：as-built；Fact verification 与 Finding projection 使用独立状态和结构化输入。
- **代码入口**：[Fact verification](../../apps/scheduler/src/domains/canvas/fact-verification.ts)、[Finding verification](../../apps/scheduler/src/domains/finding-verification/)、[Finding state matrix](../../apps/scheduler/src/finding-state-matrix.ts)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:finding-protocol`、`pnpm ci:integration:finding-protocol`。

### FR-FIND-002 Finding 唯一性与证据引用

- **规范要求**：同一 Job 的 Finding 必须以稳定 fingerprint 保留来源幂等；不同 Job/任务必须保留独立来源，保留来源 Job、Artifact、Canvas node 和 evidence_refs；不允许用标题文本替代 canonical Finding UUID 或跨项目引用。
- **决策来源**：来源、Verify、Report 和人工处置依赖稳定身份；#770 评审要求跨任务关联不得提前抹去独立来源。
- **实现状态**：as-built（#770 A）；Job+fingerprint 唯一索引和 canonical UUID 校验已落地；提交幂等与来源身份独立，同来源内容冲突拒绝，历史记录保留。
- **代码入口**：[Finding schema](../../database/schema.sql)、[Finding trace](../../apps/scheduler/src/finding-trace.ts)、[Graph reference validation](../../apps/scheduler/src/graph.ts)。
- **验证证据**：`pnpm ci:unit:finding-protocol`、`pnpm ci:unit:graph-references`、`pnpm ci:integration:finding-protocol`。

### FR-FIND-003 Verify 状态与人工处置分离

- **规范要求**：Finding 的 `verify_status` 必须与人工 `disposition` 独立维护；任何人工处置（含 `confirmed_vuln`）都不得改写技术验证态，技术验证也不得改写人工处置。人工已复现成功时可无视 `verify_status` 直接确认 `confirmed_vuln`（#1264），两者分开展示与记录：人工确认写 `disposition_by/at/note` 与追加的证据引用，平台验证仍只由 Scheduler Verify 写 `verify_status`。查看逐次处置及人工引用的证据必须具备 `tasks:read`；列表、详情、历史 Job 投影和保存回包遵守同一规则，历史分页不影响权限判断。原有证据被人工再次引用时按人工引用保护，不删除原证据。新建独立 Verify 的主体和图上下文排除人工处置引用（#2057）。
- **决策来源**：技术事实、业务处置和人工责任属于不同状态机；人工复现不需要平台 Verify 批准才成立（#1264）。
- **实现状态**：as-built；`PATCH /findings/:id/disposition` 不再返回 `confirmed_vuln_requires_verify`，改记审计 `disposition_source=human` 与 `evidence_refs`（限本项目 `artifact_evidence`，越界返回 400 `EVIDENCE_REF_NOT_FOUND`）。
- **代码入口**：[Finding state matrix](../../apps/scheduler/src/finding-state-matrix.ts)、[Finding disposition](../../apps/scheduler/src/finding-disposition.ts)、[Finding routes](../../apps/scheduler/src/domains/finding-verification/routes.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:finding-protocol`、`pnpm ci:integration:verify-eligibility`、`pnpm ci:unit:web-facts`。

### FR-FIND-004 Finding 协作内容受约束

- **规范要求**：Finding 评论、外部链接、证据追踪和报告入口必须按 Finding project scope 授权并受字节/URL 长度约束；渲染必须将内容视为纯数据，不得执行 raw HTML/JS。
- **决策来源**：协作信息是外部不可信输入，既要可追踪又要防 XSS 和跨项目泄露。
- **实现状态**：as-built；OpenAPI scopes、长度约束与纯文本渲染已接线。
- **代码入口**：[Finding routes](../../apps/scheduler/src/domains/finding-verification/routes.ts)、[schema](../../database/schema.sql)、[Markdown/UI](../../apps/web/src/MarkdownView.tsx)。
- **验证证据**：`pnpm ci:unit:authz`、`pnpm ci:unit:web-facts`、`pnpm ci:integration:finding-protocol`。

### FR-FIND-005 Finding 状态投影与查询

- **规范要求**：系统必须提供按 project、profile、severity、verify_status、disposition 查询 Finding、证据链和项目汇总的管理 API；查询结果不得把 Research priority 或 Fact verification 状态混写成 Finding 技术状态。
- **决策来源**：管理面需要可筛选的风险对象，维度独立才能正确解释结果。
- **实现状态**：as-built；Finding、Fact、Research 各自投影字段。 #770 切片 B 在现有项目页接通游标分页与服务端多选/字面文本查询，列表和汇总共用筛选口径；来源声明特征、词法检索与持久弱候选已交付。跨任务强关系（同问题 / 同根因不同实例）不属于本需求，2026-10-31 拆出 #819；其操作员见证身份/版本映射、关系判定及 schema67 质量工程已随 #831 验收，见 FR-FIND-007/009。外部真实性、独立质量、Host 证书/CAS 晋升和公开强关系仍[暂缓](12-risks-and-tech-debt.md)，不把工程闭环写成质量通过。
- **代码入口**：[OpenAPI Finding operations](../../apps/scheduler/src/openapi.ts)、[Finding summary](../../apps/scheduler/src/domains/finding-verification/project-findings-summary.ts)、[数据库索引](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:finding-protocol`、`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:web-facts`。

### FR-VERIFY-006 Fact-first 确认门禁

- **规范要求**：Verify/直接确认必须共用 versioned `fact_first` 策略，只消费结构化 Fact、Artifact、Evidence 和独立 Evaluation，不得从 maker 文本推断 confirmed；缺 supporting Fact、冲突、失败来源或 subject revision 不匹配必须阻断。
- **决策来源**：确认结论必须由独立、可复核的证据驱动。
- **实现状态**：as-built；策略 ID 为 `fact_first`、版本 1。
- **代码入口**：[Fact-first gate](../../apps/scheduler/src/verify-fact-gate.ts)、[Verify tests](../../apps/scheduler/src/verify-fact-first.test.ts)、[Verify eligibility tests](../../apps/scheduler/src/verify-eligibility.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:verify-eligibility`。

### FR-VERIFY-001 Scheduler 派生独立 Verify Job

- **规范要求**：关注级别内的 Finding 必须由 Scheduler 派生 `verify_finding` Job 进行独立复核；证据不足、冲突或版本不匹配时 Finding 不得被确认为 `confirmed`。
- **决策来源**：验证必须与产生 Finding 的工作角色解耦，避免 maker 自证。
- **实现状态**：as-built；Verify 路由与收口路径由 Scheduler 派生独立 Job，默认 `minVerifySeverity` 为 `medium`（见[配置](../../apps/scheduler/src/config.ts)与[数据库基线](../../database/schema.sql)，核对日期 2026-12-14）。
- **代码入口**：[Verify](../../apps/scheduler/src/verify.ts)、[Finding verification](../../apps/scheduler/src/domains/finding-verification/)、[Job lifecycle](../../apps/scheduler/src/domains/job-lifecycle/application.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:verify-eligibility`；人工核对无独立 Verify Job 时不能 confirmed。

### FR-VERIFY-002 高风险 Finding 的证据配对

- **规范要求**：`security.vulnerability`、`security.misconfig`、`security.secret` 的 confirmed 必须具备至少一个独立 review、一个合格 test、非空已实证影响（`observed_impact` / `impact_flow` 或显式 `impact_waiver`，`potential_impact` 不得单独过门）和空的 required missing；`emit_finding` 对 `security.vulnerability` 候选必须校验可定位实证引用与影响结构并在可修正错误时返回 `RepairFeedback` 同会话闭环；中危/低危具备独立合格 `job_type="platform_verifier"` 确定性复现 Fact（通过授权核验、阴性对照与观测摘要一致性且非原制作者 Job）时可免额外 LLM review 走快车道收口，高危/严重继续强制独立 `review + test` 双证；CTF/general 等未强制 profile 的配对缺口可作为 advisory，不得伪造为空。
- **决策来源**：安全 profile 需要独立复核与实证证据防弱信号误报，中低危合格平台确定性复现可减少机械复核成本，高危/严重仍严守双证边界，其他场景保留事实契约灵活性。
- **实现状态**：as-built；pair requirement 按 profile 计算，非安全 profile 保留 advisory；#1818 已落地 `emit_finding` 实证质量门禁、域无关 `deterministic_poc` 契约与四类预言机评估/宿主原语、`evaluateConfirmGate` `platform_verifier` 快车道及 Verify Prompt 白名单隔离；#1857 补齐三类安全 profile 准入门禁与停止 CVSS 覆盖显式定级；#1860 落地独立验证触发三分法与硬依赖三层状态边界；#1862 已将确定性 PoC 验证器（[`verify-deterministic.ts`](../../apps/scheduler/src/verify-deterministic.ts)）接入 [`dispatcher.ts`](../../apps/scheduler/src/dispatcher.ts) 执行主循环（非重放/越权/未授权核验错误返回 `blocked` 而不回退 LLM 沙箱）；#2056 补齐生产托管沙箱执行器（[`deterministic-verify-executor.ts`](../../apps/scheduler/src/deterministic-verify-executor.ts)）并在 [`index.ts`](../../apps/scheduler/src/index.ts) 启动装配路径显式传入 `runner` 完成注册，移除 `dispatcher.ts` 入口对 `getManagedDeterministicExecutor()` 的短路判断，确保执行器不可用时不可回退错误仍触发 `DETERMINISTIC_VERIFY_BLOCKED`；当前生产默认执行器对不支持的子预言机（`oast_receipt`、`status_code`、`logcat`/`trace_file`、`env_keys`）以及冻结快照包含必须挂载的 `workspace_snapshots` 或 `shared_assets` 初始交付卷（`planAttemptSharedAssetsPreparation(...).createVolume`）时前置 `fallback` 回落常规验证，不伪造观测；真实沙箱在线延迟与模型收敛收益保持 `unknown`。
- **代码入口**：[Verify gate](../../apps/scheduler/src/verify-fact-gate.ts)、[Confirm gate](../../apps/scheduler/src/verify-confirm-gate.ts)、[Finding impact gate](../../apps/scheduler/src/finding-impact.ts)、[Deterministic PoC contract](../../packages/shared-types/src/deterministic-poc.ts)、[Deterministic PoC verifier](../../apps/scheduler/src/deterministic-poc-verifier.ts)、[Deterministic verify wiring](../../apps/scheduler/src/verify-deterministic.ts)、[Deterministic verify executor](../../apps/scheduler/src/deterministic-verify-executor.ts)、[evidence chain](../../apps/scheduler/src/verify-evidence-chain.ts)、[gate tests](../../apps/scheduler/src/verify-gate-590.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:finding-protocol`。

### FR-VERIFY-003 used_fact_ids 解析与禁止自证

- **规范要求**：每个 `used_fact_id` 必须 EXISTS 解析到当前 Canvas Fact，Finding 归属与 source Job 必须有效且不得等于 Finding 原始 Job；悬空、跨 Finding、同源自证必须进入 rework/required missing。
- **决策来源**：只校验 payload 形状会允许伪造证据，来源 Job 不能为命题制造者本身。
- **实现状态**：as-built（#590 叠层）；悬空引用不会因缺 Artifact 行而误判。
- **代码入口**：[Verify gate resolver](../../apps/scheduler/src/verify-fact-gate.ts)、[evidence trace](../../apps/scheduler/src/fact-evidence-trace.ts)、[verify evidence tests](../../apps/scheduler/src/verify-evidence-chain.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:verify-eligibility`。

### FR-VERIFY-004 Verify Job 业务轮次与基础重试分离

- **规范要求**：Finding Verify 必须为每个业务验证轮次保存独立 round，并限制同一 Finding 同时最多一个活跃 Verify Job；Job 基础设施重试不得伪造新的业务 verdict 或覆盖旧证据。
- **决策来源**：验证轮次表达业务语义，Attempt 重试表达基础设施语义，二者生命周期不同。
- **实现状态**：as-built；`jobs_one_active_verify_per_finding` 和 round 唯一约束已落地。业务验证轮数 `maxVerificationRounds` 未配置或显式 0 时不限；显式 1–20 才限制，非法值拒绝。独立的 `maxNoProgressRounds` 无进展保护、证据门和基础设施重试保持有效，既有配置与历史 round 不回写。
- **代码入口**：[Verify routes](../../apps/scheduler/src/domains/finding-verification/routes.ts)、[schema](../../database/schema.sql)、[verification lifecycle tests](../../apps/scheduler/src/verify-confirmation-lifecycle.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:verify-eligibility`、`pnpm ci:unit:bounded-contexts`。

### FR-VERIFY-005 Verify 终态与无进展收口

#2098 允许调度器用一致的独立证据更正可撤销的验证元数据，不改变冻结证据或处置。自动升级按项目、类别和 UTC 日聚合，达到阈值后转为策略缺口，保留已有人工决定。详见[接口与审计](09-interface-specs.md#人工投递与验证升级2098)。

议题 #1133 补齐人工 `needs_human → inconclusive` 决定，权限为 `findings:write`，对象修订/技术状态/最后轮次 CAS、持久 mutation 幂等、新终结轮次和请求身份审计同事务。活动执行、未决效果和开放轮次拒绝，业务 disposition 独立。行为回归接 `pnpm ci:integration:verify-eligibility` 和 `pnpm ci:unit:web-facts`。

- **规范要求**：Verify 必须将通过、否定、冲突、证据不足、不可判定和需人工映射为明确终态/缺项；否定 evidence 只能在完整结构化证据和成功来源 Job 下进入 refuted，冲突进入 inconclusive，不得用 needs_human 混淆。
- **决策来源**：终态决定 Hub、Report 和人工动作，错误映射会产生虚假确认或无限循环。
- **实现状态**：as-built；无进展护栏与默认值见[配置](../../apps/scheduler/src/config.ts)中的 `DEEPSONAR_MAX_NO_PROGRESS_ROUNDS`。#1133 后，Verify 补证回弹另有独立刹车：有效项目规则 `maxNoProgressRounds=0` 时关闭，正值仍按独立 `VERIFY_NO_PROGRESS_LIMIT`（2）判断，连续回弹的缺失证据集合完全相同时进入升级判定，未达项目分类阈值按 `verify_no_progress` 收口为 `needs_human`，达到阈值则转为策略缺口。项目 → 全局 → env 的规则解析复用现有入口；真实 SQL 回归及待验边界见[运行时规则](06-runtime-view.md#verify-补证无进展开关1133)。
- **代码入口**：[Fact-first follow-up](../../apps/scheduler/src/verify-fact-gate.ts)、[Finding state matrix](../../apps/scheduler/src/finding-state-matrix.ts)、[Verify terminal](../../apps/scheduler/src/verify-terminal.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:convergence-recovery`、`pnpm ci:integration:job-lifecycle`（[轮次收口、审计故障与升级计数](../../apps/scheduler/src/terminal-settlement.integration.test.ts)）。

### FR-VERIFY-007 DeepSonar-Vulnology 形式化验证门禁与只读投影（#1553 / #1581 / #1809）

- **规范要求**：Verify 确认主路径必须支持常驻 Lean 4 形式化验证桥接（`deepsonar-vulnology serve`）与平台侧默认自动组装（`autoRequest`），同时确保 Lean 4 外部 IPC 不在数据库行锁事务内同步阻塞且具备队列背压与超时降级；Control API `emit_fact.verification.vulnology` 与 `emit_finding.vulnology` 必须以严格有界契约校验结构化 `vulnology` 证据块（限制键数、深度、字符串与序列化字节）与安全相对路径 + SHA-256 源码锚定，非法输入返回可修正 `RepairFeedback`，不得替模型伪造布尔前提；自动组装仅可从已采纳独立 Fact 的完整结构化机理字段构造受支持 `CWE-*` 规则或构造 `finding.gate` 策略快照，不支持或字段不全必须显式落 `not_applicable` 而不得猜测补全；Verify Prompt 投影不得暴露提交者原始 `evidence` 值；门禁必须拆分推导成立（`deduction_proved`）、独立 Fact 与当前修订版绑定（`independent_evidence_bound`）、源码核验（`sources_anchored`）与平台 CAS 权威冻结附件摘要匹配（`artifact_anchored`，仅按最终选定独立 Fact 的 `fact_id`、`source_job_id`、当前 `finding_id` 与当前 `subject_revision` 解析 `job_shared_asset_versions`，不跨其它复核 Job 合并，不采信提交方自报摘要 JSON），仅四项同时成立才可计为 `proved` / `formal_verified=true`，无源码锚定或缺少平台权威清单的独立推导仅记为 `deduction_only`（`formal_verified=false`），创建方自报候选、与权威清单不符的摘要或修订版失配请求不得计为 `formal_verified`；历史记录缺新字段时投影必须保留 `null` / 未知而不做推断升级；阻断判定必须执行分级 fail-open（`unavailable`、`not_applicable`、`deduction_only` 与未显式要求请求的 `skipped_no_request` 永不阻断，仅完整性/来源冲突与锚定可信前提下的 `rejected`/`safe` 计 `would_block=true` 并在 `enforce` 或命中 `enforceProfiles` 白名单时阻断）；持 `admin` 权限的平台管理员可通过 `POST /findings/:id/vulnology/override` 填因并绑定必填 `subject_revision` 记录可审计人工复核备注并写不可变审计（普通 `findings:write` 不可调用），备注绝不清除 `blocking` 或自动绕过形式化/完整性门禁、绝不伪造 `formal_verified=true` 且不改写历史验证轮次或 `verify_status`，导出报告仅展示脱敏记录状态而不披露内部操作人标识或自由文本；拒因必须区分可修正证据前提失败与平台验证器 `unavailable` 故障，并通过只读视图在 Web Finding 详情与报告中投影，不得改写 `verify_status` 或 `disposition`。
- **决策来源**：以条件可靠性辅助拦截过度断言与前提缺失，同时遵守平台故障隔离原则、黑盒/无源码场景不误杀与观察期渐进切硬门边界（见 #1578 / #1581 / #1809 维护者裁决）。
- **实现状态**：as-built；Control API 有界严格契约、默认 `autoRequest` 自动组装、分级 fail-open、`enforceProfiles` 白名单、事务外预评估与观察期异步补齐、排队背压、`POST /findings/:id/vulnology/override` 管理员复核备注与审计（`admin` 权限、必填 `subject_revision`、不绕过自动门禁、导出脱敏）、`would_block`/`auto_request`/`override` 指标及 Web/Report 投影已落地，默认启用观察兼容模式（配置见[配置](../../apps/scheduler/src/config.ts) `config.vulnology`），`Dockerfile.scheduler` 内置多架构 glibc 二进制与最小 `LEAN_SYSROOT`；观察期真实任务拦截率与成本收益保持 `unknown`。
- **代码入口**：[Vulnology contract](../../packages/shared-types/src/vulnology.ts)、[Verify attach evidence](../../apps/scheduler/src/verify-attach-evidence.ts)、[Vulnology client](../../apps/scheduler/src/vulnology-client.ts)、[Vulnology gate](../../apps/scheduler/src/vulnology-gate.ts)、[Operator verification](../../apps/scheduler/src/domains/finding-verification/operator-verification.ts)、[Vulnology report projection](../../apps/scheduler/src/vulnology-report-projection.ts)、[FindingVulnologyPanel](../../apps/web/src/FindingVulnologyPanel.tsx)、[Dockerfile.scheduler](../../deploy/Dockerfile.scheduler)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:authz`、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:unit:web-facts`、`pnpm ci:unit:control-plane-platforms`、`pnpm ci:unit:docs-freshness`。

### FR-RSCH-001 Finding 语义去重

- **规范要求**：Research 必须以有界批次产生 canonical anchor、dedupe cluster、重复理由和保留全部来源 Finding 的映射；不得删除候选或修改 Finding 的 verify_status、severity、disposition。
- **决策来源**：研究排序辅助注意力，不能成为技术验证或人工处置的隐式写入者。
- **实现状态**：as-built；批次与累计上限见[研究策略](../../apps/scheduler/src/domains/finding-research/policy.ts)，研究失败只记录 run。#1725 升级为 `finding-research-v2`（上游 Bug/CVE/GHSA/OSS-Fuzz/修复 commit 启发式锚点、location 装饰前后缀规范化、有界前段摘要防稀释，并排除受检基线提交与否定/参考语境），新增显式幂等项目级重聚类 `POST /projects/:id/finding-research/recluster` 与 `pnpm finding-research:recluster`（默认 `dry_run` 只读预览并独立报告簇内 `verify_status`/`disposition`/`severity` 冲突，`apply` 跳过含相反结论 `has_opposing_verdict` 冲突簇的归属改写以保持独立可见性，不改写 `findings`），以及 `emit_finding` 非阻断 `duplicate_candidates` 回执提示。
- **代码入口**：[Research anchors](../../apps/scheduler/src/domains/finding-research/anchors.ts)、[Research policy](../../apps/scheduler/src/domains/finding-research/policy.ts)、[Research application](../../apps/scheduler/src/domains/finding-research/application.ts)、[Research recluster](../../apps/scheduler/src/domains/finding-research/recluster.ts)、[Research lookup](../../apps/scheduler/src/domains/finding-research/lookup.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:finding-research`、`pnpm ci:integration:finding-research`。

### FR-RSCH-002 相对优先级而非严重度

- **规范要求**：Research priority 必须表示相对注意力排序并记录 model/prompt revision/reason；不得把 priority_score 写成 severity 或 Verify 门禁，也不得改变报告收敛条件。
- **决策来源**：排序是研究辅助维度，风险严重度和证据门禁有独立责任方。
- **实现状态**：as-built；排序理由明确说明不改 verify/severity/report。
- **代码入口**：[Research ranking](../../apps/scheduler/src/domains/finding-research/policy.ts)、[state matrix](../../apps/scheduler/src/finding-state-matrix.ts)、[Research tests](../../apps/scheduler/src/finding-state-matrix.test.ts)。
- **验证证据**：`pnpm ci:unit:finding-research`、`pnpm ci:integration:finding-research`。

### FR-RSCH-003 研究失败隔离主事务

- **规范要求**：Research 写失败必须保存失败 run/错误并通过 savepoint 隔离，不得回滚主 Finding/Report 写入；失败结果必须在 API/画布上可见。
- **决策来源**：研究是可选增强，不能因模型/事务异常丢失已成立的事实或报告。
- **实现状态**：as-built；`runFindingResearchBestEffort` 使用 savepoint。
- **代码入口**：[Research best effort](../../apps/scheduler/src/domains/finding-research/application.ts)、[Research integration test](../../apps/scheduler/src/domains/finding-research/finding-research.integration.test.ts)。
- **验证证据**：`pnpm ci:unit:finding-research`、`pnpm ci:integration:finding-research`、`pnpm ci:unit:bounded-contexts`。

### FR-RPT-001 Task Report 冻结输入与版本

议题 #775 A 将同 Canvas/项目 Plan 审计与明确操作员判据绑定纳入冻结报告。绑定需版本校验、成功 Job/Attempt 与实际留存 Evidence；撤销、过期、冲突和预算不足不得提升为满足。整体完成仍 unknown，模型 done/complete 不构成满足证明；详见 [实现范围](../PLAN_GAP_PROJECTION.md)。

- **规范要求**：Finding 确认后必须能生成冻结输入的 Finding Report；Canvas 收敛后必须能生成带 `report-input.json` 和 SHA-256 的版本化 Task Report。相同输入幂等复用，输入变化追加版本；报告投影失败不得改写内部 Fact/Finding/Artifact，覆盖门必须按精确 Finding ID 核对章节。明确引用时按冻结来源核对版本和 SHA-256，只有最终交付区块的引用可随报告登记。
- **决策来源**：报告是投影，不应改变产生它的事实；版本和摘要是可重建、可审计的交付身份。
- **实现状态**：as-built；相同成功输入返回已有版本，失败/进行中同输入可复用版本。#767 报告片将完整任务契约/摘要、来源快照、研究准入/技术状态与判据缺口纳入冻结输入与 hash，变化追加版本。新报告统一确定性正文；接入来源隔离的普通 Job 评审后，逐判据区分 satisfied/contradicted/insufficient/conflict/not_assessed，整体可表示部分/全部判据已评价满足但不授权 Plan 完成；无有效依据时仍 blocked/not_assessed，无契约明确未评估；技术数据仅作附录，模型不得覆盖目标结论。历史无投影输入不回写，见[报告防误报](../TASK_OUTCOME_REPORT.md)。
- **代码入口**：[Report implementation](../../apps/scheduler/src/report.ts)、[Report frozen input](../../apps/scheduler/src/report-input.ts)、[Report version](../../apps/scheduler/src/task-report-version.ts)、[schema](../../database/schema.sql)、[版本引用](../../apps/scheduler/src/report-citations.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:bounded-contexts`、`pnpm ci:integration:report-download`。引用定稿与修正链另见 `pnpm ci:integration:shared-assets`。

来源隔离评审通过既有 Job/HubIntent 请求和 emit_fact.artifact.goal_review 保存版本化 Artifact；maker 与候选证据源 Job 不得自评，最新成功 Attempt、无未知效果及实际留存字节必须重核。有效矛盾为 conflict，失效记录保留缺口；不要求普通 Fact 先人工 verified，不新增整体完成门。详见[判据评审](../TASK_GOAL_REVIEW.md)。

Plan 可选显式关联目标评审已接线：plan_binding.goal_review 记录评审 Artifact、整契约、任务判据及预期评审摘要；操作员负责语义覆盖，Plan owner 冻结同契约，不按索引自动映射。保留 verified 原始 Fact、jobs:control 和完整 Plan 完成门；关联后必须持续复核完整有效评审集合与共享预算，失效不能静默退回无关联。原合法无关联绑定继续有效，详见[Plan 关联](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)。

### FR-RPT-002 Finding Report 独立轨

- **规范要求**：单 Finding Report 必须绑定一条 Finding 和冻结输入，拥有独立版本/状态/markdown hash；不得推进 Canvas Root 或改写 Finding verify_status。单项报告的引用与任务报告分开登记，使用本版所属项目和单项记录的冻结来源。
- **决策来源**：单项交付和任务级汇总有不同触发与失败边界。
- **实现状态**：as-built；`finding_reports` 与 `task_reports` 双轨保存。新 Finding Report 同样冻结目标投影并使用确定性正文，保留技术来源；不因单条 Finding 技术 confirmed 推导任务目标或提交资格达标。
- **代码入口**：[Report implementation](../../apps/scheduler/src/report.ts)、[Finding report routes](../../apps/scheduler/src/domains/report-convergence/routes.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:integration:finding-report`、`pnpm ci:unit:verify-eligibility`。引用和单项权限另见 `pnpm ci:integration:shared-assets`。

### FR-RPT-003 报告失败有界恢复

- **规范要求**：Task Report Job 终态失败时必须最多自动重试一次，超过预算必须把 Root 收口为 `report_failed` 并提供显式 retry 入口；不得用无限重试掩盖失败。
- **决策来源**：报告生成是可重试外部效果，但无限重试会阻塞任务并制造重复版本。
- **实现状态**：as-built；`MAX_AUTOMATIC_REPORT_RETRIES = 1`。
- **代码入口**：[Report failure recovery](../../apps/scheduler/src/report-failure-recovery.ts)、[Report tests](../../apps/scheduler/src/report-failure-recovery.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:bounded-contexts`、`pnpm ci:integration:report-download`。

### FR-RPT-004 报告下载与格式投影

- **规范要求**：系统必须提供经 project/Finding scope 授权的 Markdown 和 SARIF 下载，下载内容只能由冻结 Report 输入和已持久化结果生成；不得把 SARIF 当作模型内部唯一真相。按版查阅引用清单需要对应报告读权限，访问原件另需资产读权限。单项报告在冻结输入前排除人工处置引用。若该 Finding 有人工引用，且报告冻结输入含这些引用或无法核实，下载该版本还必须具备 `tasks:read`（#2057）。
- **决策来源**：人和工具需要不同交付格式，内部 Artifact/Fact/Finding 仍需保留。
- **实现状态**：as-built；Task Report 提供 Markdown/SARIF，Finding Report 提供 Markdown。#767 目标投影为 contracted/invalid 时 SARIF results 为空并保留评价原因；无契约路径保留技术 confirmed 结果并标记 technical-only/任务未评估。两者均不能计任务达标，空结果不表示无技术问题。
- **代码入口**：[OpenAPI report operations](../../apps/scheduler/src/openapi.ts)、[Report routes](../../apps/scheduler/src/domains/report-convergence/routes.ts)、[下载测试](../../apps/scheduler/src/report-download.openapi.test.ts)。
- **验证证据**：`pnpm ci:unit:report-download-openapi`、`pnpm ci:integration:report-download`、`pnpm ci:unit:web-report-download`。

### FR-IMG-001 可信运行时镜像目录

- **规范要求**：运行时镜像必须来自平台目录，版本必须具备不可变 digest、contract/platform/tool/scan/signature 证据和 trusted 状态；Agent、Hub、任务内容不得提交任意 OCI 引用。精确退休产品不得由旧目录、历史 DB 行或第三方重新登记回流当前市场；原文件完整校验与当前产品投影必须分开，投影不得冒充原签名输入。
- **决策来源**：镜像是执行供应链和权限边界，产品身份与不可变版本必须分离。
- **实现状态**：部分达标；准入状态和 digest 约束在目录与 Job snapshot 中保存，签名/SBOM 结果取决于 trust policy 与 registry evidence；未启用签名策略时官方 catalog 可为 `signature: skipped`，真实验证仍需部署证据。
- **代码入口**：[runtime image schema](../../database/schema.sql)、[image routes](../../apps/scheduler/src/domains/runtime-image/routes.ts)、[registry contract](../../apps/scheduler/src/runtime-image-registry-contract.ts)。
- **验证证据**：`pnpm ci:unit:runtime-images`、`pnpm ci:unit:image-admission`、`pnpm ci:unit:runtime-registry`；[镜像一致性检查](<../../agent-harness/check-runtime-image-consistency.mjs>)核对 OH Fuzz compiler/compiler-rt/AFL 来源闭包与发布接线，实际执行验收及限制见[发布契约](<../RELEASE_RUNTIME_IMAGES.md#openharmony-specialist-ci-contract>)。

### FR-IMG-002 镜像准入、通道与 readiness

- **规范要求**：镜像发布/启用必须经扫描、批准、通道 evidence 和平台兼容性检查；启动 warmup 或通道 pull 未就绪时，Job 创建/派发必须返回可重试的 `runtime_image_not_ready`，不得使用未核验镜像。
- **决策来源**：目录存在不代表当前宿主或通道可执行，readiness 必须区别准备中、不可用和错误。
- **实现状态**：as-built；[镜像扫描租约](../../apps/image-admission/src/scan-lease.ts)保护在途扫描，拒绝失效实例写回，回收过期记录后允许复扫（#2049）。同 digest 通道重试最多使用一次额外 pull attempt，失败保持 fail closed。#964 已补[精确退休软件拦截](../DEPRECATIONS.md#软件拒绝边界9642026-11-07-核对)：新登记/启用/批准/复扫/pull 和直接版本 ID 解析拒绝，queued pull/scan 在副作用前重验，tracked-tag/周期复扫不生新任务；历史 Job/Evidence/审计不改写。HTTP/PG 与副作用契约回归接入 `pnpm ci:integration:runtime-image-promotions`、`pnpm ci:unit:runtime-images`、`pnpm ci:unit:image-admission`；运营清理未执行且非本轮工程验收前置。
- **代码入口**：[runtime image readiness](../../apps/scheduler/src/runtime-image-readiness.ts)、[pull/reconcile](../../apps/scheduler/src/runtime-image-reconcile.ts)、[image tests](../../apps/scheduler/src/runtime-image-readiness.test.ts)。
- **验证证据**：`pnpm ci:unit:runtime-images`、`pnpm ci:integration:runtime-image-channels`、`pnpm ci:unit:runtime-registry`；OpenHarmony Fuzz 的 [原生行为回归](<../../agent-harness/test-openharmony-fuzz-runtime.mjs>)由专项 CI 与 Release 对 fresh/reuse 候选同样执行，覆盖默认工具链、两种 engine、PIE 与 sanitizer 真实报告，见[发布契约](<../RELEASE_RUNTIME_IMAGES.md#openharmony-specialist-ci-contract>)。入口存在不等于通过，按最终 SHA / 镜像 digest 的 Actions 结果验收。

### FR-IMG-003 Job 镜像解析与快照冻结

- **规范要求**：Hub 只能从本轮实时可用目录选择 image_key；Scheduler 必须检查 project 可见性、CLI 兼容性、trusted version 和平台，随后冻结 digest；Dispatcher 只能 inspect 冻结 ref，不得执行期回读目录或拉取任意 tag。
- **决策来源**：选择和执行之间不能产生供应链漂移，Job 历史必须追溯到当时 digest。
- **实现状态**：目录与快照边界已实现，项目只能收紧可见集合。OM 按 shared registry 的专属下限校验 Scheduler 选定的 `runtimeImage.image_version`，缺失/非法/旧 metadata fail closed；历史冻结字节不变。实际本地 base 镜像的内容/RPC 与缺包/缺 wrapper 生产 guard 拒绝已验证，详见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。v0.6.2 镜像不含 OM；本地 image ID 不证明发布 manifest/catalog digest 或其他平台已验收。
- **#979 修复边界**：镜像内治理组件在启动前按内容契约校验，DSH 缺失预算插件、Pi OM 旧 wrapper 失败关闭；新 OM 版本下限与历史冻结镜像内容检查分别负责，不自动改写旧 Job。正式目录恢复仍受发布门禁约束，见 [诊断与恢复](../RUNTIME_IMAGE_GOVERNANCE_979.md)。
- **代码入口**：[Hub image capability](../../apps/scheduler/src/hub-runtime-image-capability.ts)、[image boundary policy](../../apps/scheduler/src/domains/role-runtime-snapshot/runtime-image-boundary-policy.ts)、[OM 版本准入](../../apps/scheduler/src/pi-extensions.ts)、[生产内容守卫](../../packages/runtime-sandbox/src/pi-memory-image-guard.ts)、[OpenAPI](../../apps/scheduler/src/openapi.ts)。
- **验证证据**：`pnpm ci:unit:runtime-images`、`pnpm ci:integration:hub-runtime-image`、`pnpm ci:unit:bounded-contexts` 是既有入口；OM 专属准入与实际 Docker 证据见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)，本轮工程验收见[#831 Actions 摘要](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，后续修复 SHA 与正式发布镜像仍另验。

### FR-IMG-004 镜像拉取账本和回收

- **规范要求**：镜像拉取、重试、重启中断和本地 GC 必须有持久任务/证据；重启不得自动 resume 未知 pull，GC 只能删除 DB ref 账本确认且无受保护 Job/容器引用的 immutable ref，不得运行无边界 prune。
- **决策来源**：镜像 pull 是外部效果，回收错误会破坏在途或回滚所需资源。
- **实现状态**：as-built；pull task 重启标记 interrupted，自动估算和重试范围由源码限定。
- **代码入口**：[pull timeout](../../apps/scheduler/src/runtime-image-pull-timeout.ts)、[GC](../../apps/scheduler/src/runtime-image-gc.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:runtime-images`、`pnpm ci:unit:runtime-cleanup`。

### FR-IMG-005 镜像工具使用观测与人工需求审议

- **规范要求**：平台按镜像版本冻结的 `tools_json` 清单提供宿主机白名单单工具直接调用观测（仅存规范工具名、计数、Job/Attempt/项目归属与采集状态，严禁保存原始命令、参数或环境变量），五态区分 `observed_used`、`no_direct_usage_observed`、`partial_no_usage_observed`、`uncollected`、`no_runs`（后两态统计值返回 `null`，不得以 `0` 替代未知）；统一观测接入决策与约束见 [ADR-0035](adr/0035-runtime-image-tool-aspect-observability.md) 与[工程规范 §3.3](11-engineering-specs.md#33-运行时与镜像)；Agent 可经非阻塞 Control API `submit_runtime_tool_request` 提报新工具需求，按 `(target_image_key, normalized_tool_key)` 自动归并，Agent 认同按 `(request_id, job_id)` 去重，人类认同按 `(request_id, actor_id)` 去重，合并后维护者再次认同时一并核对子需求的历史票；任何反馈数量或审议状态均不得自动安装、删除或修改镜像、授权、角色配置或运行中任务；项目级主体严格隔离跨项目私有理由、`job_id` 与 `project_id`。
- **决策来源**：镜像工具清单与实际使用需要可核验观测，同时防止原始命令泄密、刷票和自动化扩权修改供应链。
- **实现状态**：as-built（#1957，schema 112）。周期刷新只保存已确认的调用计数，运行结束时才在事务中登记完整覆盖。清单读取失败可重试，预热缓冲溢出或最终写入失败保留覆盖缺口（#2091）。已在 `/images` 页面新增「工具观测」与「工具需求」两个独立标签页，Control API 写入复用 `RepairFeedback` 同会话闭环。维护者可区分首次和重复认同。父需求汇总子需求的认同，筛选「已合并」时各子需求只显示自己收到的认同（#2090）。
- **代码入口**：[schema](../../database/schema.sql)、[tool-usage-observer](../../apps/scheduler/src/domains/runtime-image/tool-usage-observer.ts)、[tool-observability](../../apps/scheduler/src/domains/runtime-image/tool-observability.ts)、[tool-requests](../../apps/scheduler/src/domains/runtime-image/tool-requests.ts)、[tool-governance-routes](../../apps/scheduler/src/domains/runtime-image/tool-governance-routes.ts)、[共享契约](../../packages/shared-types/src/runtime-image-tool-governance.ts)、[RuntimeImagesPage](../../apps/web/src/pages/RuntimeImagesPage.tsx)。
- **验证证据**：`pnpm ci:unit:runtime-images`、`pnpm ci:unit:authz`、`pnpm ci:unit:web-facts`、`pnpm ci:integration:runtime-image-promotions`。

### FR-CRED-001 凭据加密存储与安全投影

- **规范要求**：Provider/Git/OCI credential 必须由 Scheduler 加密保存，管理 API 只能返回受控 metadata/配置投影；长期 secret 不得进入 Job snapshot、Sandbox、Canvas、Evidence、日志或 transfer 普通数据。
- **决策来源**：凭据是内核资产，模型和执行沙箱只应获得短期、最小化的引用。
- **实现状态**：as-built；ciphertext/nonce/auth_tag 落库，secret 读取与管理响应分离。#1002 P1-7A 删除秘密凭据前撤销全部 Gateway token，仅 revoked 行可脱离凭据；保留历史 token/usage ledger 身份、用量和有限额度，不改写 Job 快照、自动清理项目引用或授权恢复。impact 的 usage_history 只返回 actor 范围内完整 token 生成与账本引用计数，不暴露内容或因账本多引用重复计 token。详见[删除接口](09-interface-specs.md#项目凭据引用保护914-切片)。
- **代码入口**：[credentials schema](../../database/schema.sql)、[credential projection](../../apps/scheduler/src/domains/credential/projection.ts)、[secret projection](../../apps/scheduler/src/credential-secret-projection.ts)。
- **验证证据**：`pnpm ci:unit:credential-compatibility`、`pnpm ci:integration:credential-delete`、`pnpm ci:unit:authz`；#1002 的真实账本删除、各 token 状态、预算不重置与 HTTP 拒绝沿用 credential-delete，精确历史基线重建/PGDMP 恢复接 `pnpm ci:unit:migrations`。

OCI 扫描创建与凭据删除共用凭据行锁；导入事务内重验 active OCI 凭据，删除先提交时整笔拒绝，导入先提交时活动扫描阻止删除。HTTP/PG 双会话回归沿用 `pnpm ci:integration:credential-delete`；无 schema 或权限变更。

### FR-CRED-002 Provider/model catalog 与兼容性

- **规范要求**：Hub 选择 Provider/model 必须来自当前 Job 可见、active 且 CLI 兼容的 catalog；Provider 健康、模型目录和 alias policy 必须在快照解析时校验，不兼容或未知值必须 fail closed。
- **决策来源**：凭据、模型、CLI 和镜像是组合约束，不能由 prompt 绕过目录。
- **模型目录新鲜度（#2199）**：连接正常不能延长目录有效期。Hub、预检与新快照必须区分账号显式配置和发现结果。平台必须降级仅靠过期目录发现的模型，并异步合并刷新。未提交的刷新不得覆盖就绪证据。只有明确指向请求模型的上游下线信号才能暂停该账号的对应模型。新快照必须复用已核对容量的账号、原生路由和模型；若在冻结前进入冷却，拒绝本次创建并返回可修正反馈，不自动换模或改写已冻结的请求。Hub 还必须在每个 Worker 写入前复查冷却，拒绝时回滚整批决策。见[目录健康态](../PROVIDER_ADAPTER_MODEL_DESCRIPTOR.md#健康态)。
- **凭据编辑（#2059、#2163）**：保存时提交选定的作用域。改名、调并发或切换作用域不得解除 CLI 绑定、丢失原生配置或改变未结束任务的网关绑定指纹。简单表单只编辑唯一可确定的原生路由，地址和请求头必须属于同一路由。创建和编辑模型凭据时，服务端拒绝写入冲突地址、原生路由的顶层请求头或格式无效的请求头。草稿预览不得使用已存密钥或改写凭据健康状态和模型目录。
- **凭据迁移（#2058）**：统一网关凭据必须有有效地址，不绑定单一 CLI。变更协议或 CLI 绑定前必须排空引用该凭据的未结束 Job，不得改写已创建 Job 的快照。见[迁移与引用保护](09-interface-specs.md#项目凭据引用保护914-切片)。
- **实现状态**：as-built；model catalog 默认不允许未知 alias passthrough。#757 的 readiness 与 Job 共用凭据先行解析：Provider/model/项目授权先筛候选，唯一账号决定 CLI，Hub 显式 CLI 保持硬约束；跨 CLI 多候选以项目/全局显式偏好消歧，种子 NULL 不构成偏好。白名单读取不自动种 ID，显式不可用引用要求管理员修复，不扩大授权。#914 的引用保护切片在设置事务内重验所有保留/新增凭据，并与 DELETE 共用凭据行锁；项目 impact 按 actor scope 过滤，删除独立检查全局引用，拒绝时不自动修复白名单。此处为 #925 服务端切片；#929 已交付默认账号显式选择与修复导航，详见[接口规格](09-interface-specs.md#项目凭据引用保护914-切片)。
- **代码入口**：[Provider adapter](../../apps/scheduler/src/domains/provider-adapter/catalog.ts)、[model admission](../../apps/scheduler/src/domains/provider-adapter/model-catalog-admit.ts)、[resolve credential](../../apps/scheduler/src/domains/provider-adapter/resolve-credential.ts)、[限制发现](../../apps/scheduler/src/domains/provider-adapter/model-discovery.ts)、[预算冻结](../../apps/scheduler/src/domains/provider-adapter/model-budget.ts)。
- **#1002 P1-8 补充契约**：显式授权且 Provider/CLI/解析模型一致的多账号池，新 Job 按余量比例降序、真实在途数升序、历史分配数升序、当前分配数升序、默认平局优先、稳定 ID 选择并冻结。readiness 只读，不消耗轮次；已有 Job 重新核对当前授权、模型/CLI 后，合法原冻结账号优先于默认账号，满额时等待原账号，身份漂移/累计预算及未知效果门保留。恢复身份优先顺序沿用已合入的 #1103。#1078 的凭据/模型/Provider 容量使用管理 metadata、全局规则与所有项目活动占用，本项目排队和人工等待只作分配排序。明确健康失败临时排除，失效引用整次拒绝。全满返回稳定错误，创建路径冻结无秘密的等待审计并保持 pending，合并间隔重读，不用执行 timeout 取消排队；实际领取仍由现有并发准入控制。不同模型或 Provider 不自动任选；实现/回归见[运行时视图](06-runtime-view.md#凭据与-cli-解析757)。
- **#958 补充契约**：发现限制逐字段保存 provider_declared 来源与 declared/missing/invalid 状态；发现不扩大账号配置模型名单。显式预算优先于声明，运行观测不改冻结；非法显式值拒绝，未知/非法发现值不猜容量。配置/投影回归沿用下列 credential-compatibility / provider-settings，实际锁版本 SDK 输出参数回归接 `pnpm ci:integration:request-budget-sdk`；详见[专题](../PI_MODEL_BUDGET_RECOVERY.md)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:credential-compatibility`、`pnpm ci:unit:provider-settings`、`pnpm ci:integration:role-config`（#757 假凭据与隔离数据库，含 readiness/快照一致性和历史快照不变）；`pnpm ci:integration:credential-delete`（#914 scoped HTTP 与 PostgreSQL 双向竞态）。

Web 在现有项目 Provider 面板补显式默认账号选择/更换/清除；仅列出 active、项目可见且在启用范围内的候选。#966 补齐同一账号下的显式默认模型选择/清除，模型候选只取账号已配置名单；账号变更不沿用旧模型，加载失败不清配置，普通保存保留未编辑选择，保存采用服务端结果。

CLI 启用范围不等于模型默认值；解析继续采用显式任务/Hub 提案 → 项目默认模型 → 全局角色模型，不自动任选。任务创建在提交区保留结构化模型冲突及修复导航，不回显原始 Provider 错误、不自动重试；新回归入口为 `pnpm ci:unit:task-intent` 与既有 credential-compatibility。

单 Job 重跑错误只按结构化原因导向配置入口，不自动执行。代码见[面板](../../apps/web/src/components/ProjectCliProviderAllowlistPanel.tsx)与[错误导航](../../apps/web/src/useJobRerun.tsx)。

Web 回归随 `pnpm ci:unit:credential-compatibility`，resolver/rerun 回归随 `pnpm ci:unit:capability-pack` / `pnpm ci:integration:recovery`；main 616d7a36 工程验收见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)；后续 SHA 另验。

### FR-CRED-003 Model Gateway 唯一出口

[#1665、#1677 失败诊断](../MODEL_GATEWAY_TRANSPARENCY.md#上游-4xx5xx-的平台稳定码审计)区分结构化排队提示、一般拒绝和响应流异常。客户端提示、网关观测及执行与用量结算相互独立，均不授予重放权限。

议题 #1252 的[Responses 完成尾部与结算时序](../MODEL_GATEWAY_TRANSPARENCY.md#responses-完成尾部与结算时序1252)支持已验证最终完成后的单个精确结束标记。未压缩 SSE 的完成块有界保留至原流结束与结算处理，前序字节继续及时转发。异常尾部和未知效果仍拒绝，原始现场帧与最终 SHA Actions 分别核验。

议题 #1082 的模型用量看板按 Provider、模型与 workload 独立呈现已结算、未上报、待对账请求数，单列未确认请求最多的 8 项以覆盖零 Token 模型。现有账本权限和时间过滤沿用，聚合/Web 回归接 `pnpm ci:unit:dashboard-overview`。

#1825 复用同一账本按观测时间区分本期与期前仍未确认的请求，期前只计笔数。项目读取权限只允许查看授权范围的汇总，任务明细与按画布查询还须具备任务读取权限。已结算的零用量单列，未确认部分不估算。统计不得触发重放、改写结算或改变任务完成条件。

议题 #1082 的[保守最终用量确认](../MODEL_GATEWAY_TRANSPARENCY.md#anthropic-最终用量与安全形态诊断1082)继续要求 Anthropic 有效累计 usage delta 和 stop，任何 Provider 的 start-only 均不确认为 settled。缺省 usage delta 不产生新证据，真实 HTTP/PG main/OM 回归接 `pnpm ci:integration:platform-api`，scanner 单测接 `pnpm ci:unit:executor-real`。

- **规范要求**：真实模型请求必须经 Scheduler-owned Model Gateway/受控 proxy，Job 只持短期 token；Gateway 必须按 Job deadline、allowed_models、请求/Token 额度和脱敏规则准入，不得把长期 Provider key 注入 Sandbox。放行后保持业务请求/响应原始字节与端到端头；仅处理认证、绑定目标和必要 HTTP 边界，不隐式重试/重定向或静默改写模型/输出参数。
- **决策来源**：模型请求是外部副作用和计费边界，统一出口才能限额、审计和撤销；#923 及 [ADR 0017](adr/0017-transparent-gateway-settlement.md)要求透明数据面与准入/结算分离。
- **实现状态**：as-built；用量写 `job_usage_ledger`，不保存 prompt/completion/headers。已接入 `main` 与 `observational_memory` 的内核签发 token 身份，后台只能访问冻结的 provider/model/route；总用量与 memory 归因分开，质量/任务单位成本不把后台调用冒充主执行效果。终态撤销和 Job 状态更新共用同一终态事务，未知/待结算用量不被吞掉。#923 / #928 已合入原始有界请求、单次 HTTP/SSE 传输及 OM scoped 结算查询，wrapper 确认 durable settled 前不提交终止结果；main 616d7a36 工程证据见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)，后续 SHA 另验，协议限制见[专题](../MODEL_GATEWAY_TRANSPARENCY.md)。
- **代码入口**：[Gateway](../../apps/scheduler/src/gateway.ts)、[Gateway guard](../../apps/scheduler/src/domains/provider-adapter/gateway-guard.ts)、[Gateway tests](../../apps/scheduler/src/gateway-usage.test.ts)。
- **验证证据**：`pnpm ci:unit:executor-real`、`pnpm ci:unit:credential-compatibility`、`pnpm ci:unit:runtime-sandbox`。

议题 #1032 的 [Pi context 凭据投影首片](../MODEL_GATEWAY_TRANSPARENCY.md#pi-模型上下文凭据投影1032-首片)在 SDK 生成前共用当前 main/Control/OM token 的精确替换，不改已生成请求、认证、预算与回执。

工具读取 env 和认证文件、错误及 OM 来源的回归接上述 runtime-sandbox、锁版本 request-budget-sdk 与原生 om-provider-headers；Claude 的成功工具普通文本在 PostToolUse 按原结构投影，失败工具与漏网值继续本地拒绝，详见[普通文本出口](../MODEL_GATEWAY_TRANSPARENCY.md#普通文本凭据出口1032)。

五处 Gateway 凭据拒绝共用无标签计数 `deepsonar_gateway_credential_leak_total` 与安全审计；Claude HTTP 400 JSON 拒绝沿稳定类型分类并持久化 Job/Attempt 失败，回归接 platform-api、job-lifecycle 与 recovery，详见[拒绝观测与持久化](../MODEL_GATEWAY_TRANSPARENCY.md#凭据拒绝的审计留痕1032-观测片)。A2 同 UID 身份隔离保持远期边界。

议题 #1097 的 [managed proxy 逐跳隔离](../MODEL_GATEWAY_TRANSPARENCY.md#managed-proxy-的逐跳连接策略1097)回归接现有 `pnpm ci:unit:runtime-sandbox`，覆盖连接广告归属与内容/流式边界；最终 SHA Actions 另验，不回填历史模型错误原因。

### FR-CRED-004 Token 额度与终态撤销

- **规范要求**：Job Gateway token 和 Control capability token 必须具有独立身份、有效期、请求/Token额度和撤销原因；Job 进入任何终态后必须撤销，不得跨 Job 复用。
- **决策来源**：不同调用面需要不同最小权限，终态后继续访问会形成迟到写入和费用泄露。
- **实现状态**：as-built；`job_tokens` 与 `job_capability_tokens` 分表维护，Gateway token 以 workload 区分主执行/观测记忆。有限总额跨轮换/撤销 token 聚合，后台 pending/unknown 保守阻断，所有 Job 终态撤销两类 workload token；已有用量与未知效果不因撤销被抹去。两类授权的撤销时间、原因与 Job 终态必须在同一事务中提交，不另取 Job lock，不吞撤销异常。审计正常时同事务追加撤销记录；仅[终态旁证写入遇到特定存储或锁故障](06-runtime-view.md#终态提交与回收2200)时保留原表撤销证据并告警，强制审计拒绝仍回滚。#1002 P1-7A 删除凭据保留全部历史 Gateway token 及累计用量/有限上限，只撤销并脱离秘密凭据，不删除账本引用或恢复已用额度；HTTP/PG 与重建回归须分别核验。
- **代码入口**：[Gateway token lifecycle](../../apps/scheduler/src/gateway.ts)、[token revocation transaction](../../apps/scheduler/src/gateway-token-revocation.ts)、[platform token store](../../apps/scheduler/src/domains/platform-api/tokens.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:executor-real`、`pnpm ci:unit:capability-pack`、`pnpm ci:unit:job-lifecycle`；terminal bootstrap/revocation fixture 12 pass/0 skip，回滚与终态后的实际 HTTP 401 已核验。

议题 #1002 P1-9 补同存活 Job 的 Pi 模型失败恢复：只有未产生内容且有原 scoped Kernel no-start 证明，才以新关联 UUID 重新准入模型生成；原 Job/Session/Attempt、已接受效果、修正根与累计额度不变。冻结恢复许可与现有 effect intent 计数跨 token/Attempt 保留，旧历史不补造。Provider 错误/partial/unknown/期限/owner/重复引用拒绝，Gateway 保持单次透明交换，不重启 CLI 或自动重放。源码与真实 SQL/HTTP、受控 SDK 回归接 `pnpm ci:integration:platform-api` / `pnpm ci:unit:runtime-sandbox`，细则见[契约](../MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9)。这是模型生成前的失败恢复，不改变 FR-JOB-014 重新运行 Job 时须新 Attempt 的要求。

议题 #1476 将同一模型恢复准入接入 DSH。Pi 和 DSH 读取同源的运行配置与 Job 截止时间。DSH 的瞬态错误必须通过原请求未开始的核验，且有足够时间完成退避。验证入口为 `pnpm ci:unit:runtime-sandbox` 和 `pnpm ci:integration:request-budget-sdk`。

### FR-CRED-005 Agent CLI 适配器边界

- **规范要求**：新 Job 只能使用当前登记的治理 CLI adapter（Pi、DSH，默认 Pi；`claude-code`/`codex`/`open-code` 仅历史只读归档）及其受支持配置；每个 adapter 必须有 runtime、session archive、Web parser、测试和原始归档路径，不支持的 CLI/config 必须 fail closed。
- **决策来源**：CLI 方言和归档结构是运行时契约，静默 fallback 会损坏执行和查看。
- **实现状态**：as-built（当前新执行集合）；历史归档 viewer 兼容不构成新运行时能力。 #1072 将 Pi 单次模型消息错误与最终 `agent_settled` 分开；同进程重试不提前关闭 stdin，仅回滚失败消息输出并保留此前成功文本，去重与空响应判断限定当前消息；实际后续成功消息才清除待判定错误，取消/协议/进程失败与完成回执边界不变。
- **代码入口**：[CLI adapters](../../packages/runtime-sandbox/src)、[Agent CLI 文档](../AGENT_CLI_RUNTIME_ADAPTERS.md)、[adapter tests](../../apps/scheduler/src/agent-cli-convergence.test.ts)。
- **验证证据**：`pnpm ci:unit:credential-compatibility`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:web-session-viewer`。

### FR-WEB-001 任务工作台一级视图与 URL 真相

- **规范要求**：Web 必须提供 `overview`、`chat`、`canvas`、`facts`、`findings`、`jobs`、`traffic`、`report` 八个一级视图，当前视图由 URL `tab` 决定；后台刷新不得强制切换用户视图，缺省必须进入 `overview`。
- **决策来源**：任务工作台需要稳定导航、可分享 URL、刷新后上下文一致，以及独立的多 Agent 群聊协作与流量审计入口。
- **实现状态**：as-built；旧研究地图/运行别名只解析到 canonical key。`chat` 视图左侧按 Hub 决策轮次聚合每轮 Hub 与派生 Worker（按创建顺序数字编号，进行中轮次默认展开、历史已结束轮次默认折叠，点成员切换至 Pi 客户端风格单聊并内联发消息），右侧主群聊汇聚人工消息、跨 Agent 广播、人工求助与关键产出；群聊输入默认发给 Hub（无活跃 Hub 时自动唤醒），`@活跃成员` 定向注入并拒绝 `@all` 全员打断群发。#1199 任务发现按整个任务范围服务端筛选后分页，筛选变化清除 URL 游标，迟到响应不能覆盖当前查询；中文状态字典与详情处置前置提示见[接口视图](09-interface-specs.md#任务发现的状态显示与筛选1199)，最终 SHA Actions 另验。
- **代码入口**：[workbench tabs](../../apps/web/src/task-workbench/task-workbench-tabs.ts)、[workbench shell](../../apps/web/src/task-workbench/TaskWorkbenchShell.tsx)、[group chat](../../apps/web/src/task-workbench/TaskGroupChat.tsx)、[group chat rail](../../apps/web/src/task-workbench/TaskGroupChatRail.tsx)、[tab tests](../../apps/web/src/task-workbench/task-workbench-tabs.test.ts)、[group chat tests](../../apps/web/src/task-workbench/task-group-chat.test.ts)。
- **验证证据**：`pnpm ci:unit:web-facts`；人工直接打开含 `tab`、筛选和选中对象的 URL 后刷新核对状态。

### FR-WEB-002 Canvas 只读投影与可见布局

- **规范要求**：Web Canvas 必须只消费服务端节点/边投影和布局提示，不能提交坐标或修改过程真相；可见投影、增量 cursor gap、搜索和展开必须有明确空态/错误态。
- **决策来源**：布局是展示层，Canvas/API 才是过程事实；读图预算和网络恢复需被用户看见。
- **实现状态**：as-built；可见投影使用 ELK/固定列策略；全图权威 layout_revision 仍暂缓，不写成当前能力。#945 工具活动进度投影按 Canvas-first 更新同 Canvas/Job 节点，纯数据库有界恢复不重跑工具；真实触发器死锁负对照与新路径投影一致性接现有 canvas-lifecycle。
- **代码入口**：[Canvas view](../../apps/web/src/CanvasView.tsx)、[layout](../../apps/web/src/layout.ts)、[Canvas sync](../../apps/web/src/canvas-sync.ts)。
- **验证证据**：`pnpm ci:unit:web-facts`、`pnpm ci:integration:canvas-lifecycle`；人工核对断线、空图和 cursor gap。

### FR-WEB-003 Fact/Finding/Job 详情和人工动作

人工请求的原因、问题和处理建议可能引用历史资料或资产。待办、回复及历史续做界面只在标明未经核验的原文区展示这些字段。平台提示、操作按钮和配置入口须有独立于这些字段的依据。

议题 #1126 的 Job 结果先显示一句运行结论，技术字段折叠到维护者诊断。分类只读取当前 Scheduler 动作和效果记录，历史错误文字不决定恢复能力。恢复按钮同时要求 jobs:control 权限、匹配当前状态的 request_recovery，提交时由原入口重新准入。只读诊断 no_signal 仅表示该分类器没有信号，不表示无需处理或允许重跑。

- **规范要求**：Web 必须分别展示 Fact 证据信任态、Finding verify/disposition/证据链、Job Attempt/Session/工具流/人工消息/用量，并为需要权限的动作显示稳定错误；不得用一个“成功”标签合并这些状态。人工待办和回复界面须显示完整的具体动作、回复方式/选项及回复后的业务计划。L0 维持有界摘要，详细面板按需读取完整 L1 人工节点；任何节点缺少 guidance（包括历史请求和自动生成的平台等待项）时明确显示未提供，不从 reason 猜测或自动回填。Job 列表对 `waiting_human` 投影 Scheduler 当前 `execution_state`；同 Job 的人工节点与等待投影合并为一个人工待办，独立的 unknown effect 对账项仍保持优先并单独可见。凭据说明必须指向已有的安全处理方式，不能要求贴入聊天或虚构配置入口。
- **决策来源**：不同状态机的责任方不同，用户需要知道执行完成、证据成立和业务处置是否分别完成；一次明确的人工请求应减少用户判断下一步和反复追问所需的注意力。
- **实现状态**：已有工作台、消息账本、恢复入口和 Scheduler execution-state 投影。Finding 详情头部提供「复制交接摘要」（保留原复制 ID），按已授权加载数据生成脱敏可追溯 Markdown。按基本信息、已确认事实、待确认结论、证据与定位、交接说明分段，来源分析与平台判定分列，优先提示冲突并归并证据缺口。保留契约范围内的脱敏定位，仅将定位中括号明确标注的组件版本作为来源信息，不由此推断目标版本或实测环境。明确区分已纳入验证追踪的合格运行实测（`trace.evidence.test`）、仅见测试来源 Fact（`fact_evidence_trace.facts` 未纳入验证追踪且保留缺口）与仅有源码/静态分析，并排除不可读 Fact；剪贴板失败时就地提供同文本只读降级区。
- **代码入口**：[Fact panel](../../apps/web/src/FactDetailPanel.tsx)、[Finding detail](../../apps/web/src/FindingDetailPanel.tsx)、[Finding handoff](../../apps/web/src/finding-handoff.ts)、[Job panel](../../apps/web/src/JobDetailPanel.tsx)、[human message helpers](../../apps/web/src/human-messages.ts)、[Job list projection](../../apps/scheduler/src/domains/job-control/routes.ts)、[execution state](../../apps/scheduler/src/domains/platform-api/completion-state.ts)。
- **验证证据**：`pnpm ci:unit:web-facts`、`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:canvas-facts`、`pnpm ci:integration:platform-api`；人工核对缺指导提示、节点 L1 读取、切换任务、等待项去重、Finding 交接摘要复制/降级及 unknown effect 保留。

### FR-WEB-004 报告版本与交付状态

- **规范要求**：Web Report 视图必须展示当前/历史版本、生成状态、过时提示、失败/重试和 Markdown/SARIF 下载错误，不得在没有 succeeded Report 时显示“已交付”。
- **决策来源**：报告是独立投影且输入变化可使旧版本过时，UI 不能把生成请求当交付成功。
- **实现状态**：as-built；ReportPanel 使用版本选择和异步上下文 guard。
- **代码入口**：[Report panel](../../apps/web/src/ReportPanel.tsx)、[report view model](../../apps/web/src/report-views.ts)、[Report tests](../../apps/web/src/report-panel-state.test.ts)。
- **验证证据**：`pnpm ci:unit:web-report-download`、`pnpm ci:unit:web-facts`、`pnpm ci:integration:report-download`。

### FR-WEB-005 项目列表日期筛选

- **规范要求**：项目内按任务创建、报告生成、风险首次发现时间查询。三个列表都提供今天、近 7 天、近一个月和自定义起止日期。更改范围时重置该列表分页，保留其他条件，结果和汇总使用同一范围。
- **决策来源**：#1747 项目周报需要核对一段时间内的新增记录，后续修改不能把旧记录算入新增。
- **实现状态**：as-built。默认全部时间，浏览器按本地日历展开日期，服务端在分页或选择报告版本之前筛选。项目与全局发现共用首次发现日期条件。任务、报告和发现的日期空态支持只清除时间筛选，切换报告日期保留搜索词（#2096）。
- **代码入口**：[日期控件](../../apps/web/src/components/ProjectDateFilter.tsx)、[查询边界](../../apps/scheduler/src/list-time-range.ts)、[接口口径](09-interface-specs.md#项目列表日期筛选1747)。
- **验证证据**：`pnpm ci:unit:web-facts`、`pnpm ci:unit:web-report-download`、`pnpm ci:unit:report-download-openapi`、`pnpm ci:integration:canvas-lifecycle`、`pnpm ci:integration:finding-protocol`、`pnpm ci:integration:report-download`。

### FR-DEV-001 设备接入经 Broker 与租约

- **规范要求**：物理设备必须经 device broker 暴露为可租借 endpoint，设备租约必须绑定 Job/Attempt、独占并落库审计；沙箱不得直连或持有设备长期凭据。只允许租用本项目或平台共享池已登记的空闲设备。同 key 重新登记必须有权管理原归属和目标归属，且设备未出租、没有在途租约。
- **决策来源**：设备是高风险外部资源，Broker 和租约是隔离、授权、回收的边界。
- **实现状态**：as-built（Phase 1）；[设备准入与项目隔离](../DEVICE_ACCESS.md#5-分期落地)在 Broker 筛选、Scheduler 申请和落库时分别生效。
- **代码入口**：[Device application](../../apps/scheduler/src/domains/device/index.ts)、[device schema](../../database/schema.sql)、[broker client](../../apps/scheduler/src/domains/device/broker-client.ts)。
- **验证证据**：`pnpm ci:unit:device-lease`、`pnpm ci:integration:device-lease`、`pnpm ci:smoke:device`。

### FR-DEV-002 创建时冻结设备需求并重新授权

议题 #1133 将统一冻结接入自动 Hub worker intent 与人工 Finding evidence-jobs 两入口，真实 HTTP → Job snapshot → broker grant 回归接 `pnpm ci:integration:device-lease`。无显式设备要求的远端目标继续其受治理路径。

- **规范要求**：Job 创建必须把合法 device_requirement、rig、transport、项目 opt-in 和 allow_egress 冻结到 snapshot；申请租约时必须重新验证目录/配置，缺失或不兼容必须 fail closed，不得回落到其它 rig/transport。
- **决策来源**：执行期配置可能改变，设备需求和出网是安全前置条件。
- **实现状态**：as-built；当前仅实现明确登记的 transport 和独占租约。
- **代码入口**：[Device snapshot freeze](../../apps/scheduler/src/domains/device/application.ts)、[device shared types](../../packages/shared-types/src/index.ts)、[device tests](../../apps/scheduler/src/domains/device/device.test.ts)。
- **验证证据**：`pnpm ci:unit:device-lease`、`pnpm ci:integration:device-lease`。

### FR-DEV-003 设备终态、过期与审计

- **规范要求**：Job 终态、Lease 过期或人工强制释放必须幂等归还 Broker 租约、把设备置回 idle/相应状态并追加 device_events；释放失败必须可观测且由 Broker TTL/Reaper 兜底。
- **决策来源**：设备泄漏会阻塞后续任务，外部 Broker 失败不能让数据库永远保持 leased。
- **实现状态**：as-built；平台与 Broker 共用租约 ID，回滚与释放校验 Broker 回执。人工释放返回平台释放数和逐 rig 推送结果，详见[设备租约释放](09-interface-specs.md#设备租约释放2033)。
- **代码入口**：[Device release](../../apps/scheduler/src/domains/device/application.ts)、[device routes](../../apps/scheduler/src/domains/device/routes.ts)、[device schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:device-lease`、`pnpm ci:integration:device-lease`、`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:authz`、`pnpm ci:unit:web-facts`。

### FR-ASSET-001 Shared Asset scope 与 CAS

- **规范要求**：shared asset 必须声明 platform/project/finding scope、origin、logical key、版本和 SHA-256 CAS Blob；finding asset 必须与 Finding 同项目，key 必须拒绝绝对路径、`.`/`..`、反斜杠和控制字符。
- 项目对平台共享文件的访问策略在读取和更新时返回相同类型的修订号，客户端可直接比较保存结果与重读值。
- 同一平台、项目或 Finding 的活跃目录中，一个逻辑键不得同时用作文件和目录。创建或恢复资产时必须串行核对同一作用域内的同名键和父子路径；不同作用域相互独立。
- 可恢复归档不授予永久删除权限。巡检、任务重试与删除仅按项目显式授权清理；人工审核保留或仍有活跃作业时不得按周期删除。归档时的调度暂停不阻止计算保留期；活跃画布（含取消归档后）暂停、未完成或终态未知时必须保留工件。手动永久删除必须确认预览项，提交时重新核对项目、版本与保护条件。
- 消息附件和报告列出的文件只能按原引用复查。先校验项目归属和读取权限，再判断隔离、归档及完整性。隔离覆盖全部版本，禁止通过归档或删除改写其状态。按块校验完整原件，限制并发查阅，提交响应前再次核对隔离状态。
- **决策来源**：资产可能是 PoC、证书、二进制或报告附件，需内容寻址和项目/Finding 隔离。
- **实现状态**：as-built；数据库 trigger、key/MIME/size 校验共同约束 scope。#1649 在用户查阅时核对历史引用、版本及完整字节。目录区分活跃和归档，通用读取只接受活跃资产。
- **代码入口**：[共享资产](../../apps/scheduler/src/domains/shared-assets/application.ts)、[创建与恢复守卫](../../apps/scheduler/src/domains/shared-assets/activation.ts)、[shared asset schema](../../database/schema.sql)、[BlobStore](../../apps/scheduler/src/blob-store)、[查阅路由](../../apps/scheduler/src/domains/shared-assets/routes.ts)。
- **验证证据**：`pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets`、`pnpm ci:unit:web-facts`。

### FR-ASSET-002 Agent 发布必须持有有效 Lease

- **规范要求**：Agent origin 的 Asset 版本只能由仍处于 running、持有效 lease、拥有 sandbox 的 Job 发布；Job 终态或 Lease 过期后的迟到发布必须拒绝，不得覆盖 immutable key。
- **决策来源**：迟到回调可能来自已取消沙箱，必须阻止越过终态的写入。
- **实现状态**：as-built；应用锁和数据库 trigger 双重检查。
- **代码入口**：[发布守卫](../../apps/scheduler/src/domains/shared-assets/activation.ts)、[schema trigger](../../database/schema.sql)、[shared asset tests](../../apps/scheduler/src/shared-assets.test.ts)。
- **验证证据**：`pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets`、`pnpm ci:unit:job-lifecycle`。

### FR-ASSET-003 Job 资产选择和只读挂载冻结

- **规范要求**：Job 必须按 project/Finding scope 解析当前 asset versions，计算 selection revision，记录 `job_shared_asset_versions` 并将候选边界、有效分类与隔离策略冻结到快照（严格剥离 `blob_uri`）；进行中 Job 不得因后续资产版本或分类变化而漂移。默认不再全量预挂载原件，仅对必需初始交付项物化，其余候选经受控 `request_shared_asset` 实时复核权限、完整性、租约与额度后原子硬链接发布至受管卷 `published/` 只读子树（同卷根兄弟目录 `staging/` / `host-meta/` 绝不对来宾可见），交付状态记入 `job_attempt_effects`（`effect_kind='shared_asset_deliver'`，`replay_policy='never'`）；`effect_pending`/`unknown` 严禁自动重放。`role_kind === "hub"` 严格保持 `catalog_readonly`（仅查目录元数据、不向 hub 沙箱挂载或补取原件，显式 `shared_asset_inputs` 冻结于画布并透传交付给实际执行 worker `role_kind === "role"`）；`verify_finding`（`independent_review`）继续严禁 `request_shared_asset` 与全量预挂载，隔离 maker 创建及无法证明独立性的 Agent 来源，仅对经独立性核准的客观复核归档显式标记 `initial_delivery: true` 并经 `published/` 子树只读挂载；`knowledge_isolated` / `trial_arm_asset_free` / `system_asset_free` 严格清空候选、提示词与共享资产工具权限；报告作业仅纳入本画布/Finding 显式关联来源且无运行中补取权。`mark_job_done.report_citations` 仅接纳本 Attempt 已确认交付的原件；作业清单随后变化不得改写消息或报告已固定的引用。
- CAS 卷按内容复用，不得签发每作业卷回执或以每作业卷不存在推断未交付。准备租约与挂载均阻止回收，空闲从确认无挂载开始计算。
- **决策来源**：执行需要稳定材料，资产更新应影响下一次 Job 而不是当前快照；按需只读发布避免全量预挂载放大 I/O 与暴露面（[ADR-0033](adr/0033-shared-asset-on-demand-delivery.md)）。
- **实现状态**：mount path 固定在 `/workspace/.deepsonar/shared/` 且 Docker 与 Kubernetes 双运行时均强制仅挂载 `published/` 只读子树并删除旧全量预挂载分支；全部作业创建与重跑路径已统一接入 [job-selection.ts](../../apps/scheduler/src/domains/shared-assets/job-selection.ts) 与 [on-demand-delivery.ts](../../apps/scheduler/src/domains/shared-assets/on-demand-delivery.ts)，冻结 `classification`、`classification_revision`、`initial_delivery`、`delivery_mode`、`shared_assets_isolation_mode`、`shared_assets_policy` 与升级后的 `shared_assets_revision` 并严格剥离 `blob_uri`；仅 `initial_delivery=true` 条目进入启动期只读卷与工作区静态目录副本，候选全集不灌入提示词；#1817 已落地非消费隔离角色零盲挂与普通 Worker 有界预绑定（上限见 `DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT`），按需交付确认后再补记绑定，且删除路径补查作业冻结快照防误删历史资产；历史旧快照保持不可变只读事实；#871 生命周期锁与代际隔离已扩展至 Kubernetes PVC。
- **代码入口**：[Asset selection](../../apps/scheduler/src/domains/shared-assets/application.ts)、[Job selection & isolation](../../apps/scheduler/src/domains/shared-assets/job-selection.ts)、[Selection policy](../../apps/scheduler/src/domains/shared-assets/selection-policy.ts)、[按需交付与对账](../../apps/scheduler/src/domains/shared-assets/on-demand-delivery.ts)、[按需卷原语](../../packages/runtime-sandbox/src/shared-assets-on-demand-volume.ts)、[Docker 卷管理器](../../packages/runtime-sandbox/src/shared-assets-volume.ts)、[Kubernetes 卷管理器](../../packages/runtime-sandbox/src/kubernetes-shared-assets-volume.ts)、[生命周期锁](../../apps/scheduler/src/shared-asset-lifecycle.ts)、[资产专题](../SHARED_ASSET_BLOB_STORE.md#跨-attempt-共享卷生命周期871)。
- **验证证据**：`pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets`、`pnpm ci:integration:shared-assets-volume`、`pnpm ci:integration:shared-assets-k8s`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:dispatch-limits`；覆盖全部作业创建/重跑入口隔离与剥离 `blob_uri`、按需交付幂等与额度、RepairFeedback 修正闭环、撤权/隔离拒绝、`effect_pending`/`unknown` 只读对账与禁重放、`report_citations` 已确认交付核对，以及双运行时 `published/` 子树挂载与代际清理。

### FR-ASSET-004 共享文件按版本分类和更新

- **规范要求**。用户无需指定领域即可上传、按名称查找和更新文件。管理目录在授权范围内按领域、资料类型、适用平台筛选当前活跃版本。同一维度可选多个值，联合查询同一版本只出现一次。未确定的维度可单独查找。
- 在同一授权范围、筛选和匹配组内，目录分页返回整组有序版本的修订。即使总数不变，也能识别文件替换、换版或顺序变化。范围外的变化不得影响修订。
- 分类仅供查找。每版分别保存基于内容结构的建议和人工更正。精确结果只计入已确定值，有建议且无确定值的维度仍属未确定。建议结果单独查询，排除精确命中，标明判断依据。更正、撤销和恢复自动判断只核对资产、版本标识和分类修订。摘要变化不阻止分类更正或单独上传新版。拒绝过期修改并保留用户输入。
- 文件详情不读取原件。预览失败不妨碍查阅元数据或上传新版。修改已有文件要求同时具备读写权限。无读取资格时在比较内容前统一拒绝，不提示版号。上传新版本保留归属与路径。与当前内容相同不升版，与历史版本相同不自动恢复。正文变化时独立识别，只改说明或分类不升版。当前标签、分类、补算结果不能改写冻结清单或历史引用。
- **决策来源**。同一文件可以服务多个产品。减少重复上传、重命名和固定分类的人工操作，复用现有读写权限和版本身份。参见[分类提案第 9 节 A](https://github.com/SummerSec/DeepSonar/pull/1668)。
- **实现状态**。项目「共享文件」、平台共享数据与 Finding 只读工作包已接入默认开启的结构化筛选、精确/建议切换、详情依据查看、分类更正/撤销/恢复、原资产上传新版本、待识别轮询、三页有界深页翻页窗口及项目文件「用于任务」跳转入口；#1806 / #1813 扩展审计证据类识别规则（版本号与头部采样上限见 [recognition.ts](../../apps/scheduler/src/domains/shared-assets/recognition.ts)）、三目录 `label=key=value` 精确业务标签筛选与管理员 `POST /platform/shared-assets/reclassify` 全局重算入口；#1807 / #1814（schema 102，schema 104 改为默认开启 90 天）落地按版本使用账本 `shared_asset_usages` 与项目级可恢复保留归档/恢复接口；同步包含创建任务可选 `shared_asset_inputs[]`、全部作业创建与 `rerun.ts` 路径的阶段 B 选择排序与隔离接线，以及扩展后的 `list_shared_assets`（结构化筛选、`prefer` 五级排序、游标绑定、实时重验与仅已交付含 `read_path`）。自动识别在无独立人工标注前仍保持建议层，不作为确定值排除必需输入；运行中 `request_shared_asset` 按需交付由阶段 C 交付。
- **代码入口**。[分类契约](../../packages/shared-types/src/asset-classification.ts)、[共享资产域](../../apps/scheduler/src/domains/shared-assets)、[阶段 B 作业选择接线](../../apps/scheduler/src/domains/shared-assets/job-selection.ts)、[管理路由](../../apps/scheduler/src/domains/shared-assets/routes.ts)、[共享文件面板](../../apps/web/src/SharedAssetsPanel.tsx)、[分页窗口](../../apps/web/src/shared-asset-directory.ts)、[任务表单资产入口](../../apps/web/src/components/TaskSharedAssetInputsEditor.tsx)。
- **验证证据**。`pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets`、`pnpm ci:unit:migrations`、`pnpm ci:unit:web-facts`。真实浏览器直连数据库与窄屏/明暗/减少动态视觉验收另行记录。

### FR-XFER-001 `.deepsonarpack` 导出格式和校验

- **规范要求**：应用级 transfer 必须使用带 manifest、format/version、当前 schema_version、模块清单和 `checksums.sha256` 的 `.deepsonarpack`；导出文件必须按路径排序并计算内容/包 SHA-256。项目任务模块须同时列明业务记录、固定引用、原件范围及来源。默认不带原件。
- **决策来源**：跨实例导入需要可验证的来源、版本和完整性，不能依赖 pg_dump 或隐式数据库结构。
- **实现状态**：as-built；项目和平台导出共用[认领与续租](../../apps/scheduler/src/transfer/lease.ts)，只允许当前执行者发布未取消的包。manifest 绑定源码导出的 `SCHEMA_VERSION`。`tasks` v3 随消息和成功任务报告带出引用。含 `findings` 时还带出成功单项报告。
- **代码入口**：[Pack implementation](../../apps/scheduler/src/transfer/pack.ts)、[Transfer routes](../../apps/scheduler/src/domains/transfer/routes.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:test:transfer-schema`、`pnpm ci:unit:credential-compatibility`、`pnpm ci:integration:transfer-export`。

### FR-XFER-002 Transfer 脱敏与范围

- **规范要求**：导出必须按 project/platform scope 和 preset 授权，凭据只允许 excluded/metadata，环境变量敏感 key、token、password、API key、cookie 和类 secret value 必须过滤；导出不得包含 sandbox/runtime 状态或长期密钥。项目包需对应业务读权限。显式携带原件另需资产读权限，实际下载还须重查项目策略与隔离状态。
- **决策来源**：数据包可离开原实例，需保留配置可迁移性而不泄漏秘密。
- **实现状态**：as-built；credential 仅保留逻辑引用和 metadata。
- **代码入口**：[Transfer sanitize](../../apps/scheduler/src/transfer/sanitize.ts)、[export contract](../../apps/scheduler/src/transfer/export-request.ts)、[transfer tests](../../apps/scheduler/src/transfer/sanitize.test.ts)。
- **验证证据**：`pnpm ci:unit:credential-compatibility`、`pnpm ci:integration:transfer-export`；人工解包检查不含 secret plaintext。

### FR-XFER-003 Import fail closed 与路径边界

- **规范要求**：导入必须拒绝错误 schema、过高 format major、缺 manifest/checksum、checksum mismatch、Zip Slip、超文件数/单项/总解压大小和未知模块；应用前必须支持 preview/显式 apply，不能自动迁移旧契约。承诺携带原件时逐份核对来源、版本、长度和摘要。缺件或不一致时停止，禁止猜测映射或静默改为仅带引用。
- **决策来源**：导入是外部文件写入和配置变更，必须先完整验证再应用当前契约。
- **实现状态**：as-built；当前 schema 不匹配直接返回 `BAD_SCHEMA_VERSION`。目标项目保留来源三元组。写入原件另需资产写权限，导入版本保持归档。新建项目、合并配置和平台导入均在业务事务内写成功回执。取消或丢失租约后不能提交。
- **代码入口**：[Pack reader](../../apps/scheduler/src/transfer/pack.ts)、[Import application](../../apps/scheduler/src/transfer/import.ts)、[import tests](../../apps/scheduler/src/transfer/import-findings.test.ts)。
- **验证证据**：`pnpm ci:test:transfer-schema`、`pnpm ci:unit:credential-compatibility`、`pnpm ci:integration:transfer-export`。

## 3. 非功能需求

### NFR-SEC-001 身份、scope 与最小权限

- **规范要求**：所有管理路由必须按认证主体、scope、project/resource ownership 执行最小权限检查；项目 Token 不得签发全局/跨项目权限，Control token 不得访问管理面。Job Token/Control API 必须拒绝读写其它项目的 Canvas、Finding、凭据和资产。
- **决策来源**：多项目隔离和 Agent/人类职责分离是平台安全前提。
- **实现状态**：as-built；OpenAPI scope 与 route surface 有 characterization 对账。消息附件读取在 `tasks:read` 之上再校验 `assets:read`。报告引用按对应业务记录和原件分别鉴权。携带原件的项目包在下载前复查当前访问资格。
- **代码入口**：[auth](../../apps/scheduler/src/auth.ts)、[platform claims](../../apps/scheduler/src/domains/platform-claims)、[event authorization test](../../apps/scheduler/src/domains/event-ingestion/authorization.integration.test.ts)、[authorization tests](../../apps/scheduler/src/authorization-boundaries.integration.test.ts)。
- **验证证据**：`pnpm ci:unit:authz`、`pnpm ci:integration:authz-boundaries`、`pnpm ci:integration:users-auth`。

### NFR-SEC-002 不可信目标与沙箱隔离

#1691 Docker 纯 IPv4 适配须由运行容器内核证实不支持 IPv6，不能凭部署机、缺少路由或单项 sysctl 缺失放宽防护。默认拒绝、IPv4 和 inet 策略保持有效，详见[部署视图](07-deployment-view.md)。

- **规范要求**：被审计代码、Prompt、Finding 内容、CLI 输出和模型输入必须按不可信数据处理；Sandbox 必须一次性隔离、按冻结网络策略运行，PoC/Verify 不得直接获得 Scheduler 数据库或长期凭据。
- **决策来源**：Prompt injection、恶意 HTML/JS 和生成 PoC 都可能主动攻击执行环境。
- **实现状态**：as-built；网络和 sandbox limits 在快照中校验，完整真实环境安全性仍需人工部署验收。
- **代码入口**：[sandbox runtime](../../packages/runtime-sandbox/src)、[OpenSandbox config](../../packages/runtime-sandbox/src/opensandbox.ts)、[安全设计](../../DESIGN.md)。
- **验证证据**：`pnpm ci:unit:runtime-sandbox`、`pnpm ci:gate:opensandbox-config-schema`；人工核对真实部署网络/挂载。

### NFR-SEC-003 Secret 脱敏、日志和审计红线

- **规范要求**：日志、events、audit_logs、Evidence 和 usage ledger 不得保存 Authorization/Cookie/Provider key/Job token 或完整 prompt/completion；可见错误只能返回脱敏摘要和形状。模型请求上下文不得携带已知运行时凭据，证据层事后脱敏不能替代模型出口防护。
- **决策来源**：审计可见性不能以复制长期秘密和客户源码为代价。
- **实现状态**：audit_logs append-only，Gateway usage 只保存计费/workload 维度和受控计数。OM wrapper、新导出/RPC 副本及历史 Session HTTP preview/download 均在截断或发送前按 Pi header/manifest 结构脱敏；immutable archive metadata 保持不变，projection bytes/SHA/ContentDigest 单独报告。历史 HTTP 出口已有定向集成证据，本地实际镜像 RPC 与生产内容守卫另有直接证据，集中见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md)；不推导质量或成本收益。
- **代码入口**：[schema audit comment/trigger](../../database/schema.sql)、[evidence redaction](../../apps/scheduler/src/evidence.ts)、[gateway ledger](../../apps/scheduler/src/gateway.ts)、[Pi SDK context projection](../../packages/runtime-sandbox/src/pi-main-request-budget.ts)、[DSH SDK context projection](../../packages/runtime-sandbox/src/dsh-request-budget.ts)、[Claude 本地准入](../../packages/runtime-sandbox/src/model-request-policy.ts)。
- **验证证据**：`pnpm ci:unit:executor-real`、`pnpm ci:unit:authz`、`pnpm ci:unit:credential-compatibility`；人工抽查日志与 evidence。#1032 普通文本文件读取覆盖 Pi/DSH 生成前精确投影与本地请求准入拒绝，新增回归接 `pnpm ci:unit:runtime-sandbox` 与 `pnpm ci:integration:request-budget-sdk`，具体范围见[出口契约](../MODEL_GATEWAY_TRANSPARENCY.md#普通文本凭据出口1032)。A2 不作为本轮强制验收。

### NFR-SEC-004 镜像与模块供应链

- **规范要求**：第三方镜像及需要物化为执行模块的二进制必须经过可信源、digest、扫描、签名/SBOM/工具契约和管理员提升后才能进入 Job；Skill 源按独立的 trusted/enabled/content-hash 规则治理；撤销/禁用必须阻止新 Job，历史快照保留引用用于审计。
- **决策来源**：执行环境和 Skill 本身可携带供应链风险。
- **实现状态**：部分达标；目录状态和 Job digest 冻结已落地，签名策略可配置且官方 catalog 可能记录 `signature: skipped`，这不等于已验证。OM 的 canonical 包/lock/manifest/wrapper 预检、专属版本准入与独立生产内容守卫已有本地镜像及定向回归证据，见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)；发布通道/平台与 registry/catalog 仍另验，Skill 源治理不等同于镜像签名/SBOM。
- **代码入口**：[runtime registry contract](../../apps/scheduler/src/runtime-image-registry-contract.ts)、[image admission](../../apps/image-admission/src)、[skill source policy](../../apps/scheduler/src/domains/project-skill-allowlist/policy.ts)。
- **验证证据**：`pnpm ci:unit:image-admission`、`pnpm ci:unit:runtime-registry`、`pnpm ci:unit:startup-gate`。

### NFR-SEC-005 输入渲染与控制面反注入

- **规范要求**：管理 Web 必须将 Finding/Asset/CLI 文本作为数据渲染并限制 HTML；Control API 必须以 schema/operation/token 校验而不是解析自然语言、CLI 输出或伪造 MCP 调用。
- **决策来源**：用户材料和目标仓库可能包含主动注入内容。
- **实现状态**：as-built；普通文本不产生语义事件。
- **代码入口**：[Web Markdown view](../../apps/web/src/MarkdownView.tsx)、[Control input](../../apps/scheduler/src/control-input.ts)、[platform control tests](../../apps/scheduler/src/platform-control-skill.test.ts)。
- **验证证据**：`pnpm ci:unit:web-facts`、`pnpm ci:smoke:control-api`、`pnpm ci:unit:bounded-contexts`。

### NFR-SEC-006 Token 有效期与撤销传播

- **规范要求**：认证会话、API Token、Job token、Capability token 和设备租约必须有可校验的有效期/撤销状态；Job 取消、终态或权限变更后，迟到请求必须拒绝且不能写入新的事实/资产。
- **决策来源**：权限不能因网络延迟继续有效，迟到回调是常见越权路径。
- **实现状态**：as-built；终态撤销和 running lease guard 已接线。
- **代码入口**：[auth token policy](../../apps/scheduler/src/token-policy.ts)、[capability tokens](../../apps/scheduler/src/domains/platform-api/tokens.ts)、[Job capability revocation test](../../apps/scheduler/src/job-capability-revocation.test.ts)。
- **验证证据**：`pnpm ci:unit:authz`、`pnpm ci:unit:executor-real`、`pnpm ci:integration:device-lease`。

### NFR-REL-001 pg_notify 调度唤醒与 Lease

- **规范要求**：调度必须主要依赖 `pg_notify('deepsonar_jobs')` 唤醒，兜底轮询默认关闭；Lease 由 Scheduler 续期与判定，不得信任 Agent 自报存活。
- **决策来源**：实时唤醒减少无界轮询，Lease 判定必须由平台掌握。
- **实现状态**：as-built；notify/lease 路径已接线。认领 `SKIP LOCKED` 跳过候选时合并延后唤醒，解锁后无新通知也能重新核验；停止清理，不开启全局轮询。见[行锁竞争唤醒](06-runtime-view.md#行锁竞争后的认领唤醒)。默认值不等于可用性或恢复时间目标。
- **代码入口**：[Scheduler 配置](../../apps/scheduler/src/config.ts)（`LEASE_TTL_SEC`、`DEEPSONAR_DISPATCH_POLL_SEC`）、[Dispatcher](../../apps/scheduler/src/dispatcher.ts)、[Job lifecycle](../../apps/scheduler/src/domains/job-lifecycle/application.ts)。
- **验证证据**：`pnpm ci:unit:dispatch-limits`、`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:dispatch-limits`；覆盖 Canvas/Job 解锁无通知时的认领、其他画布进展、停止与定时器合并；核心 API 冒烟保留原完整断言，最终 SHA Actions 另验。

### NFR-REL-006 写操作幂等与去重

- **规范要求**：所有可重复的 Control/数据库写入以及外部效果账本写入必须使用 idempotency、event 或 effect identity，并在数据库唯一约束、事务或明确的外部幂等协议中实现幂等；进程内 cache 不得成为跨副本的权威身份。对不支持安全幂等或效果未知的外部动作必须以 `unknown`/`replay_policy=never` 处理；重放不能重复计入事件预算、版本或外部资源。
- **决策来源**：HTTP、Worker、Broker 和数据库重试都可能重复到达；进程重启或多副本会使进程内 cache 失去权威性。
- **实现状态**：部分达标并存在实现违约；Event、Attempt Effect、Report version 和 asset version 有持久身份约束，mark_job_done、带 plan_basis 的 Hub/人工提案及知识写入已有持久回执，其余通用 Control 路径仍不能宣称统一 durable receipt；`idempotencyCache` 仅是进程内缓存；未知外部效果仍按 `unknown`/`never` 禁止自动重放。
- **代码入口**：[schema uniqueness](../../database/schema.sql)、[platform registry](../../apps/scheduler/src/domains/platform-api/registry.ts)、[Control API routes](../../apps/scheduler/src/domains/platform-api/routes.ts)、[Attempt application](../../apps/scheduler/src/domains/job-attempt/application.ts)、[event ingestion](../../apps/scheduler/src/domains/event-ingestion/application.ts)。
- **验证证据**：`pnpm ci:integration:event-ingestion`、`pnpm ci:integration:platform-api`、`pnpm ci:unit:job-lifecycle`。

### NFR-REL-002 运行时机制默认值

- **规范要求**：机制参数及默认值以[配置源码](../../apps/scheduler/src/config.ts)为唯一数值入口，覆盖 audit/verify/provision、Lease、Reaper、stall 和 waiting_human；文档只记录含义与核对方式，不复制可变默认值。参数存在只证明护栏，不能代替可用性 SLO；端到端恢复、吞吐与可用性目标未定义/尚未验证。
- **决策来源**：源码参数是机制边界，不能替代场景化质量证据。
- **实现状态**：as-built（参数存在）；质量达标证据尚未验证。
- **代码入口**：[Scheduler config](../../apps/scheduler/src/config.ts)、[stall policy](../../apps/scheduler/src/domains/job-lifecycle/stall-policy.ts)。
- **验证证据**：`pnpm ci:unit:docs-freshness`、`pnpm ci:unit:job-lifecycle`；人工读取部署环境并在 `04-quality-attributes.md` 场景中单独验收。

### NFR-REL-007 Lease、Reaper 与取消竞态

- **规范要求**：Lease 续期、Reaper、取消、超时和迟到回调的每次持久状态转移必须使用 Job/Attempt 的锁序、状态条件更新或 CAS 保护；外部资源清理可以在数据库事务外执行，但必须携带 effect identity 并通过幂等补偿与状态再核对收口。重复调用必须返回稳定结果，不得 resurrect 终态 Job。
- **决策来源**：调度器和外部执行器的时序不可靠；数据库锁只保护持久状态，不能把外部网络清理错误地描述为同一事务。
- **实现状态**：部分达标；Reaper 和取消路径使用事务、锁序与状态条件更新，外部清理通过独立幂等入口回收；跨事务清理与 Canvas/Job 并行竞态仍需按具体 effect identity 做人工核查。
- **代码入口**：[Job lifecycle recovery](../../apps/scheduler/src/domains/job-lifecycle/application.ts)、[attempt cancellation](../../apps/scheduler/src/domains/job-attempt/provision-cancellation.ts)、[Attempt lease](../../apps/scheduler/src/attempt-lease.ts)、[recovery tests](../../apps/scheduler/src/recovery-issue186.integration.test.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:integration:dispatch-limits`、`pnpm ci:unit:recovery`；本轮补精确 timer stop、迟到 alive、Job 锁等待后 owner 换代及 Job/Attempt 双 sandbox 续租拒绝源码，main 616d7a36 工程验收见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)；后续 SHA 另验。

### NFR-REL-003 运维重试投影

- **规范要求**：`timeout`/`orphan` 只有在没有待结算效果且策略允许时，才可向操作员提示“可安全重试”；否则必须停在 `needs_confirmation`，不得推荐 `retry_same_session`。
- **决策来源**：运维 UI 的可重试提示必须服从 Effect 账本和未知效果门禁。
- **实现状态**：as-built（Web 投影）；安全重试条件由 Job/Attempt 效果状态决定。
- **代码入口**：[任务工作台重试投影](../../apps/web/src)、[Effect ledger](../../apps/scheduler/src/domains/job-attempt/application.ts)、[RepairFeedback](../../packages/shared-types/src/repair-feedback.ts)。
- **验证证据**：`pnpm ci:unit:web-facts`、`pnpm ci:unit:recovery`；人工核对 pending/unknown 时不出现 `retry_same_session`。

### NFR-REL-008 未知外部效果禁止猜测重放

- **规范要求**：任何 `effect_pending`/`unknown` 或进程崩溃后无法证明未开始的外部效果必须停止自动重放，进入 orphan/对账/人工路径；只有显式标记 safe 且满足应用前置条件的动作才可重试。
- **决策来源**：Unknown 是事实状态而非普通 transient error，猜测重放会造成重复副作用。
- **实现状态**：as-built；默认 replay policy 为 `never`。
- **代码入口**：[Effect schema](../../database/schema.sql)、[Job recovery](../../apps/scheduler/src/domains/job-lifecycle/application.ts)、[recovery integration](../../apps/scheduler/src/recovery-issue186.integration.test.ts)。
- **验证证据**：`pnpm ci:unit:recovery`、`pnpm ci:integration:recovery`。

### NFR-REL-009 平台故障隔离

- **规范要求**：[平台责任原则](../../DESIGN.md#核心原则平台负责平台故障)适用于网关、对账和任务状态。平台必须保留有效结果，并在原授权和预算内继续工作。已结束的模型请求缺少确认用量时，Scheduler 保留待核实账目，并接收通过其余检查的完成提交。同画布收口门（`hasUnsettledWorkEffects`）、跨画布恢复准入（`foreignEffect` / `hubGate`）与 Plan 子任务执行投影复用同一 `gatewayUsageAwaitingVerification` 谓词：仅排除带同作用域 `unknown` 网关账本的待核实用量请求，不得按兄弟 Job 终态一刀切排除未知外部效果，也不得改写 `job_attempt_effects.status`、`job_usage_ledger.settlement_status` 或 `replay_policy='never'`。完成例外仅用于判定业务完成与跨画布准入；账本、单 Job 恢复状态与对账泵保留真实待核实状态，并在只读视图将「待核实用量」与「阻塞外部效果」分列显示。模型调用准入继续校验原有预算；进行中的请求、其他未知外部效果和实际预算耗尽仍按原规则校验。
- **实现范围**：#1442 覆盖网关故障后有效完成的接收和完成诊断。#1445 统一中断处理、单 Job 对账和全局对账的账本证据。#1624 全链路对齐画布收口门、Plan 协议与持久回执门（`plan-receipt` / `plan-protocol`）、跨画布与完成恢复状态机、单 Job 执行态与恢复诊断面、画布知识收尾投影、报告可用性（区分 `unsettled_effect` 与 `findings_not_converged`）、人工回复唤醒 Hub 前的纯证据自动对账与未决阻塞状态披露、以及 Job 详情与报告页的分列展示和管理员单条见证入口。上游账单补查和跨阶段的故障恢复另行验证。
- **验收入口**：`pnpm ci:integration:platform-api` 的网关用量回归验证断线、后续调用成功、接收完成、用量及恢复证据保留未知状态、原请求只执行一次。该回归还验证在途请求和其他未知外部效果阻塞完成，待核实的修正用量继续阻塞新修正调用。`pnpm ci:integration:platform-upgrade` 验证三条对账路径只采用同作用域的已结算用量。`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:executor-real`、`pnpm ci:unit:web-facts` 与 `event-ingestion.integration.test.ts` 验证画布收口门同源谓词、反例阻塞、报告不误回弹、只读分列投影与完成诊断透传。

### NFR-REL-004 Durable 事件、Evidence 和补读

- **规范要求**：语义事件必须落库，原始运行流必须进入可寻址 Evidence 冷存储，实时 stream-bus 只能作为非权威投递；跨副本无法读取共享 BLOB 时必须显式返回 unavailable/4415，不得伪造完整流。
- **决策来源**：实时通道会丢消息，补读需要权威来源和拓扑可见性。
- **实现状态**：as-built；evidence 补读和 `visibility=unavailable` 已有路径。
- **代码入口**：[evidence stream](../../apps/scheduler/src/evidence.ts)、[stream routes](../../apps/scheduler/src/domains/stream/routes.ts)。
- **验证证据**：`pnpm ci:unit:recovery`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:web-facts`；人工验证多副本无共享卷。

### NFR-REL-005 Report/Research 失败隔离

- **规范要求**：Report 和 Research 的可选投影失败必须持久化失败原因、保留主事实并使用有界恢复；不得通过回滚外层事务或无限 retry 丢失/重复核心结果。
- **决策来源**：交付增强失败不应破坏已确认事实，恢复必须可观察、可停止。
- **实现状态**：as-built；Report 自动重试 1 次，Research 使用 savepoint。#945 保留报告再派/快照解析与 Hub 收敛中的原始数据库冲突，供安全事务边界识别，而非吞错后在 aborted 事务中继续查询；新 Report 精确输入字节随 Job/Report SQL 提交，领取后才投影文件，Verify/orphan 收口因此在重核终态归属后仅重试 SQL；成功报告输出仍不整体重试。普通业务派发错误保持既有 Root 收口，不把 `25P02` 泛化为可重试；缺少新冻结正文的历史 Job 明确拒绝，不补造字节，见[运行时视图](06-runtime-view.md#数据库锁序共享卷与完成恢复871873874)及[数据契约](08-data-architecture.md#report-输入与文件投影945)。不是新的 Agent/外部效果重放许可。
- **代码入口**：[report recovery](../../apps/scheduler/src/report-failure-recovery.ts)、[research best effort](../../apps/scheduler/src/domains/finding-research/application.ts)、[report tests](../../apps/scheduler/src/report-failure-recovery.test.ts)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:finding-research`、`pnpm ci:integration:finding-research`。

### NFR-PERF-001 Graph Query 硬预算

- **规范要求**：Graph Query 必须使用源码定义的单类 hard cap，并执行显式配置的 Job 累计额度；不得用“大图完整注入”替代有界查询。累计调用次数与字节额度未配置或为 0 时不限，正整数配置才限制；单类上限以 `GRAPH_QUERY_LIMITS` 为准。
- **决策来源**：上下文与查询资源必须有可计算上限，防止大图和恶意节点放大成本。
- **实现状态**：as-built；源码实际值为 index 50、node ids 20、node body/evidence 8192 chars、edges 200、findings 30、intents 50、overview 2048 chars。
- **代码入口**：[config graph limits](../../apps/scheduler/src/config.ts)、[shared limits](../../packages/shared-types/src/index.ts)、[graph tests](../../apps/scheduler/src/graph-budget.test.ts)。
- **验证证据**：`pnpm ci:unit:graph-references`、`pnpm ci:integration:graph-references`；人工核对配置变更仍受上限约束。

### NFR-PERF-002 Control 事件窗口预算

- **规范要求**：语义事件必须使用固定窗口和 progress/standard/terminal 独立桶计数；窗口与默认上限以[配置](../../apps/scheduler/src/config.ts)及[限流策略](../../apps/scheduler/src/domains/event-ingestion/rate-limit.ts)为准，配置值必须经源码边界归一化，不得用吞吐猜测替代配置。
- **决策来源**：终态/人工事件需要为进度噪声保留预算。
- **实现状态**：as-built；预算超限返回 retry metadata 且重放不重复占用。
- **代码入口**：[event rate policy](../../apps/scheduler/src/domains/event-ingestion/rate-limit.ts)、[rate limit schema](../../database/schema.sql)、[rate tests](../../apps/scheduler/src/domains/event-ingestion/rate-limit.test.ts)。
- **验证证据**：`pnpm ci:unit:event-rate-limit`、`pnpm ci:integration:event-rate-limit`。

### NFR-PERF-003 Sandbox 资源边界

- **规范要求**：Sandbox resource override 必须不超过平台 ceiling；CPU、memoryMiB、pidsLimit 的合法范围与 server 缺省见[快照限制](../../apps/scheduler/src/domains/role-runtime-snapshot/sandbox-limits.ts)，并启用 capDropAll/noNewPrivileges。
- **决策来源**：资源预算和进程隔离是多租户可靠性与安全的共同边界。
- **实现状态**：as-built；项目只能收紧平台值，未知字段拒绝。#1002 P2-11 的受管 Docker init 拒绝 unsupported/unknown Engine 声明；不是逐容器强制证明，剩余 D-10 见[资源预检](../OPENSANDBOX_1_2_UPGRADE.md#managed-docker-resource-preflight-1002-p2-11)。
- **代码入口**：[sandbox limits](../../apps/scheduler/src/domains/role-runtime-snapshot/sandbox-limits.ts)、[sandbox tests](../../apps/scheduler/src/domains/role-runtime-snapshot/sandbox-limits.test.ts)、[runtime sandbox](../../packages/runtime-sandbox/src)。
- **验证证据**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:dispatch-limits`。

### NFR-PERF-004 Gateway/Evidence 有界传输

- **规范要求**：Gateway 请求体及观察副本必须遵守[Gateway 源码上限](../../apps/scheduler/src/gateway.ts)，透明上游只发起一次交换；响应写入遵守背压和取消；Evidence 流读取/解压/记录/保留按[证据实现](../../apps/scheduler/src/evidence.ts)有界，超限必须截断并标记，不得无界缓冲。
- **决策来源**：上游和压缩流都可能提供恶意大输入，边界必须在 host 侧执行。
- **实现状态**：as-built；无独立 SLA。#923 分支将请求流有界收全后准入，响应即时转发；压缩仅解码观察副本，不改转发表示。最终 SHA 验证待完成，见[透明传输专题](../MODEL_GATEWAY_TRANSPARENCY.md)。
- **代码入口**：[Gateway constants](../../apps/scheduler/src/gateway.ts)、[Evidence limits](../../apps/scheduler/src/evidence.ts)、[stream tests](../../apps/scheduler/src/evidence-stream.test.ts)。
- **验证证据**：`pnpm ci:unit:executor-real`、`pnpm ci:unit:recovery`、`pnpm ci:unit:runtime-sandbox`。

### NFR-OBS-001 审计、指标和状态可查询

#1825 的[用量看板](../MODEL_GATEWAY_TRANSPARENCY.md#模型用量待确认看板1082)按授权项目和任务提供每日状态计数、未确认占比和受影响任务入口。项目隔离和相邻账期边界由 `pnpm ci:integration:dashboard-overview` 核对。

上游 4xx/5xx 使用独立审计动作 `gateway.upstream_error`：仅平台稳定码、HTTP 状态、字节数与字节语义（`observed`/`not_counted`/`incomplete`），调用方请求 ID 只保留 UUID 形状且不作为可信归因，上游正文与字段值一律不落库。详见[网关透明专题](../MODEL_GATEWAY_TRANSPARENCY.md#上游-4xx5xx-的平台稳定码审计)。
议题 #1082 的 `gateway.usage_unconfirmed` 系统审计关联原 Job/Attempt/effect，只保存总计不超过 2048 字节的固定非秘密形态与其 SHA-256。未知键、event/type 值及业务原文不进入摘要或哈希。复用原审计权限，尽力写入与账本独立，字段及证据见[专题](../MODEL_GATEWAY_TRANSPARENCY.md#anthropic-最终用量与安全形态诊断1082)。

- **规范要求**：所有安全相关配置、权限决定、Job/Attempt 状态、Control 事件、外部效果和设备/镜像动作必须有可查询审计或指标；audit_logs 必须 append-only，指标不得包含秘密或客户原文。
- **决策来源**：发生故障或争议时必须能区分提案、接受、执行、结算和终态。
- **实现状态**：as-built；管理面提供 audit/metrics/Job 详情查询。#1002 provision 失败诊断追加到现有审计，关联 Job/Attempt，只保留固定非秘密信号；不证明远端未启动或授予重试。
- **代码入口**：[audit routes](../../apps/scheduler/src/domains/audit/routes.ts)、[audit implementation](../../apps/scheduler/src/audit.ts)、[metrics](../../apps/scheduler/src/metrics.ts)、[OpenSandbox adapter](../../packages/runtime-sandbox/src/opensandbox.ts)、[Dispatcher](../../apps/scheduler/src/dispatcher.ts)。
- **验证证据**：`pnpm ci:unit:authz`、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:unit:dashboard-overview`、`pnpm ci:unit:runtime-sandbox`（诊断脱敏、清理次序、原错误及迟到资源保留）；现场 execd/并发根因不由替身测试证明。

### NFR-OBS-002 Evidence stream 可见性与截断说明

- **规范要求**：Evidence/session/stream API 必须返回可见性、截断、游标、来源和 digest/record 预算信息；不可补读时必须明确 unavailable 或稳定 WS 错误，不得让前端显示完整但不真实的日志。
- **决策来源**：用户需要知道当前数据是实时、补读、截断还是拓扑不可见。
- **实现状态**：as-built；过程流有压缩/解压/保留上限和 visibility 分支。
- **代码入口**：[Evidence](../../apps/scheduler/src/evidence.ts)、[stream routes](../../apps/scheduler/src/domains/stream/routes.ts)、[Web LiveStream](../../apps/web/src/LiveStream.tsx)。
- **验证证据**：`pnpm ci:unit:recovery`、`pnpm ci:unit:web-facts`；人工核对跨副本和超预算状态。

### NFR-OBS-003 稳定错误 code 与人类消息

- **规范要求**：API/Control/RepairFeedback 错误必须提供稳定 `error_code`、可读但脱敏的 message、retryability/next action；不得把堆栈、凭据、Provider 原文或不可信输入原样交给模型或浏览器。
- **决策来源**：客户端和模型需要按类别修复，运营需要可搜索的错误身份。
- **实现状态**：as-built；RepairFeedback 与 ControlInputError 共享脱敏 shape 规则。
- **代码入口**：[Control input](../../apps/scheduler/src/control-input.ts)、[platform registry error schema](../../apps/scheduler/src/domains/platform-api/registry.ts)、[HTTP validation tests](../../apps/scheduler/src/http-validation-error.test.ts)。
- **验证证据**：`pnpm ci:smoke:control-api`、`pnpm ci:unit:capability-pack`、`pnpm ci:unit:authz`。

### NFR-EVO-001 机器契约和版本化

- **规范要求**：Capability Pack、Agent Runtime Profile、Artifact、Finding protocol、Transfer manifest、Report input 和 RepairFeedback 必须带 schema/protocol/version 或 fingerprint；契约变化必须更新 source、测试和追溯条目。
- **决策来源**：可插拔能力和历史证据需要确定的解释版本，不能靠当前代码猜测。
- **实现状态**：as-built；现行契约均有显式版本/哈希字段；未来协议未默认启用。
- **代码入口**：[shared types](../../packages/shared-types/src)、[Agent runtime profile](../../apps/scheduler/src/agent-runtime-profile.ts)、[Transfer pack](../../apps/scheduler/src/transfer/pack.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:test:transfer-schema`、`pnpm ci:unit:docs-freshness`。

### NFR-EVO-002 插件可替换而内核边界稳定

- **规范要求**：新增业务能力、Skill、CLI、镜像和交付投影必须复用现有 Job/Attempt、Control API、sandbox、Evidence、审计和结算边界；不得建立第二执行通道或把内核资源策略下沉给插件。
- **决策来源**：可组合性只应扩展业务方法，安全/资源/副作用边界必须长期稳定。
- **实现状态**：as-built（已有能力遵守边界）；未实现的任务/会话 Pack 生命周期仍是后续目标。
- **代码入口**：[Capability Pack](../../apps/scheduler/src/domains/capability-pack)、[runtime adapters](../../packages/runtime-sandbox/src)、[设计摘要](../../DESIGN.md)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:bounded-contexts`；人工审查新增能力不注册第二执行器。

### NFR-EVO-003 CLI/Viewer 接入完整性

- **规范要求**：新增治理 CLI 必须同时提供 runtime adapter、session archive adapter、Web viewer parser、契约测试和原始归档下载；不完整接入不得作为新 Job 默认值。
- **决策来源**：只接通启动而没有归档/查看会丢失执行真相。
- **实现状态**：当前治理 CLI 的 adapter/archive/viewer 已接线，历史只读不扩展新运行时。#1011 修正 Pi 主请求扩展丢失已接受完成的精确 Gateway 拒绝码及 streaming error 提前关闭：只保留固定码、等待 message_end，由实际持久回执决定原完成结算；未知用量、缺终态与进程失败不放行，新增回放和原生 Pi/OM 以对应提交的 CI 记录为准。

  可选 OM 的 wrapper/RPC 和历史 HTTP preview/download 脱敏已核验；本地实际构建镜像的已安装 canonical Pi/OM RPC、生产内容守卫正负例与适配器回归也已通过。本轮工程验收见[#831 Actions 摘要](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，后续修复 SHA、其他镜像/平台和发布 registry/catalog 仍另验；

  场景、身份与分母集中见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。
- **代码入口**：[CLI adapter docs](../AGENT_CLI_RUNTIME_ADAPTERS.md)、[runtime adapters](../../packages/runtime-sandbox/src)、[session viewer](../../apps/web/src/session-viewer)。
- **验证证据**：`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:web-session-viewer`、`pnpm ci:unit:credential-compatibility` 是既有入口；Session 集成、实际镜像 RPC/guard 与适配器回归见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md)，当前根套件及最终组合 CI 边界见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

### NFR-OPS-001 健康、就绪与调度门禁

- **规范要求**：Scheduler 必须区分 liveness、readiness 和 runtime-image warmup；镜像/依赖未准备好时服务可保持 live 但不得启用 Dispatcher，错误必须可查询并有界退避。
- **决策来源**：容器存活不等于可安全执行，错误就绪会把资源问题扩大为 Job 失败。
- **实现状态**：as-built；启动 gate、健康端点和 image readiness 分层。#1892 普通重启期间按原权限开放登录及历史查询，镜像和网关准备好才恢复调度。控制台自动更新进度，下载总量未知时隐藏百分比。#1119/#1046 的创建熔断独立计入真实 create 阶段服务故障与目录创建 500，半开失败冷却指数递增至有界上限，策略经环境正整数校验，计数不授权重放。配置与真实 Dispatcher/受控 runner 到 PG 暂停认领组合回归已接现有 Actions。生产、Worker、外置 Kubernetes 共用鉴权 List 探针并核验端口，Scheduler 使用同一管理接口契约；试运行包与隔离 smoke 携带所需脚本。List 成功与 create 成功分别观测，见 [OpenSandbox 专题](../OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046)。
- **管理面故障（#2236）**：Scheduler 存活时仍报告真实就绪状态。OpenSandbox 管理探测失败时，暂停领取新任务并报告脱敏原因和检查时间。调度器合并重探，在暂停、恢复时各记录一次状态变化。即使未启用轮询、没有新任务通知，依赖恢复后也会自动重新检查排队任务。
- **代码入口**：[readiness](../../apps/scheduler/src/readiness.ts)、[image warmup](../../apps/scheduler/src/runtime-image-warmup.ts)、[管理探针](../../apps/scheduler/src/opensandbox-health.ts)、[readiness tests](../../apps/scheduler/src/readiness.test.ts)。
- **验证证据**：`pnpm ci:unit:startup-gate`、`pnpm ci:unit:runtime-cleanup`、`pnpm ci:integration:dispatch-limits`。

### NFR-OPS-002 Reaper 与运行时超时配置

- **规范要求**：Reaper、Lease、provision、Job、waiting_human 和 stall 必须使用可配置且有边界的秒数，数值入口为[config](../../apps/scheduler/src/config.ts)与[runtime knobs](../../apps/scheduler/src/runtime-knobs.ts)；没有源码/配置依据的延迟、吞吐和 SLA 不得写入规格。
- **决策来源**：运维调节需要真实配置出处，避免把未验证的 SLA 当承诺。
- **实现状态**：as-built；超时和停滞条件由 Scheduler 判定，实际环境负载不在本文宣称范围。
- **代码入口**：[config](../../apps/scheduler/src/config.ts)、[runtime knobs](../../apps/scheduler/src/runtime-knobs.ts)、[stall policy](../../apps/scheduler/src/domains/job-lifecycle/stall-policy.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:dispatch-limits`、`pnpm ci:unit:runtime-cleanup`；人工对照部署 env。

### NFR-OPS-003 发布与文档保鲜

- **规范要求**：涉及架构边界、schema、接口、镜像和发布的变更必须同步更新需求/矩阵/视图/ADR，并在发版前核对 schema 版本、命令、链接、已删机制残留和 as-built 语义；不得把未执行的 CI/真实沙箱验收写成通过。
- **决策来源**：架构文档是治理入口，过期文档会让 Agent 采用已删除或越权路径。
- **实现状态**：as-built（机检覆盖版本/命令/链接/残留；语义仍需人工核查）。
- **代码入口**：[AGENTS release gate](../../AGENTS.md)、[docs freshness](../../apps/scheduler/src/docs-freshness.test.ts)、[architecture README](./README.md)。
- **验证证据**：`pnpm ci:unit:docs-freshness`、`pnpm ci:unit:file-size`、`git diff --check`；人工逐条核对代码与视图。

### NFR-UX-001 人的注意力与可行动交互

- **规范要求**：需求、架构、交互及评审遵守 [DESIGN 的单一权威定义](../../DESIGN.md#核心理念优化人的注意力)，评估人工负担与新增配置/通知/决策/维护代价；优先复用和在既有授权内自行处理。可行动决定、实质阻塞、风险变化与可验收成果优先呈现，细节按需展开且保留审计；必须提问时说明缺失输入、影响、具体动作、回复方式和回复后的计划。新的人工请求增加四项结构化指导输入；预期收益是减少用户解读阻塞、查找回复入口和反复澄清的负担，新增字段与阅读内容本身也会增加填写和阅读成本，收益尚无实测数据。不得隐瞒失败、默认扩权、自动批准/合并或降低验证标准。
- 按[新功能默认开启](../../DESIGN.md#新功能默认开启)的要求交付新增功能。必须分别验证未配置时可以使用已授权功能、用户指定的关闭选择得到保留，以及缺少适用授权或撤权后不启动相关敏感操作。
- **决策来源**：[#830](https://github.com/SummerSec/DeepSonar/issues/830) 集中明确已有设计方向，不新增执行架构或权限。
- **实现状态**：开发规范、评审问题和正反例已接入；本轮人工请求字段、详情呈现和待办合并按本需求实现；未测量注意力收益。 #967 的[统一操作反馈](04-quality-attributes.md#操作反馈的统一规则967)覆盖页面内与全局提示、明确错误类型、恢复清理及生命周期，最终 SHA Actions 另验。
- **代码入口**：[AGENTS](../../AGENTS.md)、[工程评审与示例](11-engineering-specs.md#11-注意力成本评审830)、[贡献入口](../../README.md#反馈与贡献)（本需求仅属开发治理）。
- **验证证据**：`pnpm ci:unit:docs-freshness`、`git diff --check`；本轮实现另按 FR-CTRL-004 与 FR-WEB-003 的验收入口检查。文档检查和行为测试未在本地运行；人工核对单一权威定义、入口链接、重复进度/可核实问题/真实阻塞/必要授权/失败/验收六类示例，以及未扩张执行和 UI 范围。

## 4. 外部接口需求

### IR-011 管理 API、Control API 与 WebSocket

- **规范要求**：系统必须以 OpenAPI 描述管理面 HTTP 路由和 scope，以 Job-scoped OpenAPI/HTTP Control API 描述 Agent operation，并以一次性 ticket 建立 WebSocket/terminal 流；接口 surface、scope 和内部例外必须与注册路由一致。
- **决策来源**：不同调用者需要不同认证、契约和补读语义，不能用一个模糊 API 面覆盖。
- **实现状态**：as-built；路由注册与 OpenAPI 有 characterization gate。
- **角色配置（#2041）**：工作台首次创建项目覆盖时要求目标记录不存在，保存已有配置时绑定草稿所读配置 ID 和版本。知悉保留草稿与对比，恢复内置默认只重置提示词层。后续保存以本次写入的事务快照为准。保存、知悉、重置或移除项目覆盖遇到写入权限拒绝时重新核对读权。移除时若覆盖已不存在，重新读取项目配置。后台刷新不清除保存失败提示。并发变更或仅丧失写权限时保留草稿；确认读权限失效时清空私有内容。
- **代码入口**：[OpenAPI](../../apps/scheduler/src/openapi.ts)、[route surface manifest](../../apps/scheduler/src/route-surface.manifest.ts)、[platform API routes](../../apps/scheduler/src/domains/platform-api/routes.ts)。
- **验证证据**：`pnpm ci:unit:authz`、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:smoke:control-api`。

### IR-001 Scheduler Runtime Adapter 与 Model Gateway

- **规范要求**：OpenSandbox/SandboxRunner 的创建、销毁、列表和状态同步必须经 Scheduler runtime adapter；沙箱不得持有长期 Provider 密钥；模型请求必须经 Scheduler-owned Model Gateway 与短期 Job token。
- **决策来源**：外部执行器和 Provider 都是不可信外部效果，Scheduler 需要统一凭据、预算、审计和清理。
- **实现状态**：as-built；runtime adapter 和 Gateway 是唯一受治理出口，长期密钥不写入快照/沙箱。 #1092 的 [进度消费与保活](../AGENT_CLI_RUNTIME_ADAPTERS.md#进度消费与-websocket-保活1092)在 chunk/RPC 边界协作让出 I/O，完整保留进度及 OM 隐私策略，不新增重连/重放 authority。 #1088 仅有效 PTY 退出帧决定 CLI 退出码；传输与宿主终止诊断经原 Evidence 留证，不授予新执行或效果重放。详见 [CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#opensandbox-pty-退出诊断1088)。
- **代码入口**：[runtime-sandbox](../../packages/runtime-sandbox/src)、[Scheduler runtime adapter](../../apps/scheduler/src/runtime.ts)、[Gateway](../../apps/scheduler/src/gateway.ts)、[Provider 凭据解析](../../apps/scheduler/src/domains/provider-adapter/resolve-credential.ts)。
- **验证证据**：`pnpm ci:unit:executor-real`、`pnpm ci:unit:runtime-sandbox`；人工核对 Sandbox/Provider 请求不绕过 Scheduler。

### IR-002 Model Provider 与 Gateway

- **规范要求**：Provider 的上游协议必须只由 Gateway adapter 访问，Sandbox 通过短期 Job token 和受控 proxy 发请求；超时、network/http retry 必须受 Job deadline 和 Gateway 上限约束。
- **决策来源**：Provider 是外部不确定系统，平台需要统一凭据、计费、重试和审计。
- **实现状态**：as-built；Gateway 请求体、重试和延迟边界以[Gateway 源码](../../apps/scheduler/src/gateway.ts)为准。#958 不改写形成后的 OpenAI `max_tokens/max_completion_tokens`；真实锁版本 SDK 生成参数/上下文 clamp 和 HTTP/PG 原字节回归分别接 `pnpm ci:integration:request-budget-sdk` / `pnpm ci:integration:platform-api`。Pi length 恢复仍受原 Gateway 最终准入，不刷新额度。
- **代码入口**：[Gateway](../../apps/scheduler/src/gateway.ts)、[Provider adapter](../../apps/scheduler/src/domains/provider-adapter)、[gateway tests](../../apps/scheduler/src/gateway-retry.test.ts)。
- **验证证据**：`pnpm ci:unit:executor-real`、`pnpm ci:unit:credential-compatibility`；真实 Provider 端到端需部署凭据后人工执行。

### IR-003 OpenSandbox 与 Worker Node

**多节点准入（#415 / #2036）**：领取、预留和预热移交必须使用同一节点能力判定。无挂载、无需宿主侧车注入的标准网络任务可在获准且网关可达的远端执行；本地卷、宿主流量审计或非标准网络策略不得外派。无匹配槽位时保留排队状态、继续扫描后续任务，不得用新 Attempt 轮询容量。

受管远端 Worker 切换 OpenSandbox Server 且已有持久卷时，在暂停领取前只读试打包。试打包失败或压缩后超过 64 MiB 时拒绝继续。试打包不产生可用于回滚的备份，停机后仍须重新捕获并核验。若首次正式捕获失败，只有在原容器、卷、配置和未启动目标的证据齐全时，才允许不覆盖卷而恢复原服务（#1695）。

- **规范要求**：Scheduler 必须通过受治理 OpenSandbox/Worker Node adapter 创建、监视、取消和清理 Sandbox；节点注册、heartbeat、endpoint、capacity 和 sandbox lease 必须写入 Worker registry，Scheduler 不得把 Worker 当作第二状态真相。PTY 探针创建确定未受理时可判不健康；结果未知或发出后未写回时禁止自动重建。仅未绑定项目的已认证平台管理员可在核对宿主后按原轮次解锁，解锁与审计必须同时成功（#2052）。
- **决策来源**：执行资源可能远程、多副本或短暂不可用，控制面需要可替换 adapter 和持久节点目录。
- **实现状态**：as-built；节点 catalog 在 Postgres，OpenSandbox key 仅驻留 Scheduler 内存并持久化 fingerprint。受管 Docker/Worker 新增相同 Engine 的 init 声明预检（#1002 P2-11）；普通依赖启动 fail closed，不改变注册/Job 控制边界，不认证外部节点逐容器限额。
- **代码入口**：[Worker registry](../../apps/scheduler/src/domains/worker-nodes/registry.ts)、[OpenSandbox adapter](../../packages/runtime-sandbox/src/opensandbox.ts)、[worker routes](../../apps/scheduler/src/domains/worker-nodes/routes.ts)、[PTY 健康检查](../../apps/scheduler/src/domains/worker-nodes/health.ts)。
- **验证证据**：`pnpm ci:unit:runtime-cleanup`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:authz`、`pnpm ci:integration:device-lease`。

### IR-004 OCI Registry 与运行时发布清单

- **规范要求**：镜像目录同步和发布必须从受信 Release/registry 读取不可变 manifest/index/descriptor，并保留 channel、digest、platform 和 inspect evidence；任一配置目的地校验失败必须 fail closed。
- **决策来源**：镜像标签可漂移，发布闭环需要可重复的多平台证据。
- **实现状态**：as-built（代码/工作流契约）；真实 registry 通道证据需在适用发布验收中核对。
- **代码入口**：[runtime registry contract](../../apps/scheduler/src/runtime-image-registry-contract.ts)、[release docs](../RELEASE_RUNTIME_IMAGES.md)、[registry harness](../../agent-harness/test-runtime-registry-generator.mjs)。
- **验证证据**：`pnpm ci:unit:runtime-registry`、`pnpm ci:unit:runtime-images`、`pnpm ci:images`。

### IR-005 Device Broker/Rig

- **规范要求**：设备外部接口必须由 broker 根据冻结 requirement 申请/释放，返回 transport、endpoint 和短期 lease 投影。平台下发的设备必须带 `project_id`，仅显式 `null` 表示共享池。Scheduler 必须复核设备身份、项目、rig、transport 和空闲状态，落库冲突时按 Broker 签发的租约 ID 归还。
- **决策来源**：Broker 是不可信外部进程，设备独占性最终由数据库和释放补偿保证。
- **实现状态**：as-built（Phase 1 支持边界）；[设备准入与分配](../DEVICE_ACCESS.md)覆盖平台清空集合、环境硬上限与同一 rig 多设备独占分配（#2034）。Broker 实机可用性不由单元测试推定。
- **代码入口**：[设备准入](../../apps/device-broker/src/registry.ts)、[租约分配](../../apps/device-broker/src/leases.ts)、[Device broker client](../../apps/scheduler/src/domains/device/broker-client.ts)、[Device application](../../apps/scheduler/src/domains/device/index.ts)、[device schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:device-broker`、`pnpm ci:integration:device-lease`、`pnpm ci:smoke:device`。

### IR-006 shared asset BlobStore 与 Evidence 本地事实边界

- **规范要求**：shared asset Blob 必须通过受治理的 BlobStore fs/s3 抽象读写并以 URI/SHA 引用；Evidence、Session 和 Report 必须继续使用各自的执行事实/报告读取路径并暴露可见性、游标和 digest，不得把它们泛化为 shared asset BlobStore，也不得把本地路径当成跨副本事实。
- **决策来源**：shared asset 是可复用内容，Evidence/Session 是按 Attempt 保存的执行事实，Report 是冻结投影；三者的所有权、补读和跨副本可见性不同，混用会制造第二事实来源。
- **实现状态**：部分达标；shared asset 已有 fs/s3 BlobStore 与内容寻址边界，Evidence 仍由 `BLOB_DIR` 下的本地 Evidence store 直接读写，Session/Report 也保留各自 reader；跨副本不可见路径需按部署拓扑核验。
- **代码入口**：[shared asset application](../../apps/scheduler/src/domains/shared-assets/application.ts)、[Evidence local store](../../apps/scheduler/src/evidence.ts)、[shared asset docs](../SHARED_ASSET_BLOB_STORE.md)。
- **验证证据**：`pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets-volume`、`pnpm ci:unit:recovery`；人工分别核对 shared asset BlobStore 与 Evidence/Session/Report reader，验证无共享 BLOB 时返回 unavailable（验证入口，本次行为测试未执行）。

### IR-007 Git Skill Source

- **规范要求**：第三方 Skill source 同步必须由 Scheduler 受控浅克隆、扫描和缓存 `SKILL.md`/commands；新内容只能暂存候选，由全局管理主体精确确认候选 hash 与当前 epoch 后原子发布，不得在 trusted 源上因自动同步隐式发布。运行 Job 只能读取已冻结且 trusted+enabled 范围内的 selector/content hash，不得在任务执行时任意访问 Git 网络。
- **官方发行目录（#1478）**：随包目录必须支持断开 GitHub 的空库首条 Job。自动更新限定官方发行渠道、固定目录版本及摘要和审核过的文档型 Skill。目录内容变化必须递增版本。发布必须先验证运行时清单，再原子更新新 Job 的目录版本。失败保留上一个有效版本。启动和周期自动检查须遵守同一来源的限流重置时间。平台和项目停用、撤销及已建 Job 冻结版本优先。
- **决策来源**：Skill 源是外部供应链，运行期网络访问会破坏快照和审计。
- **实现状态**：as-built；内容在 sync 时缓存，Job 内拉取不重新访问 Git。
- **第三方保鲜与发布隔离（#954/#960）**：周期检查与 boot/manual 共用跨实例同源 session advisory lock，网络 clone 不持业务行锁；仅原完整 ref 的 SHA 匹配且 CAS 原字节/hash/source/commit/count/content 健康时可 skip。不同内容只保存候选，不能改 live/trust/enabled/epoch/RoleConfig。全局管理员显式提交候选 hash、expected epoch 与所见 source instance，短事务精确重验实例/repo/branch/epoch/CAS，原子发布、heal 和审计；已有 live 授权不自动迁移或重造历史审批，旧 Job 不改写。
- **观察而非权限**：只有当前有效 live 同 hash 健康核验可推进 `synced_at`，候选 B 不给 A 续鲜；从未成功时 API/Job 年龄保留 null、Prometheus 输出合法 `+Inf`，不回退创建时间。

  年龄、阈值及 `source_update_pending` 排除 `catalog_hash`，旧冻结 hash 不变。陈旧/待审 warning 更新当前画布已有 Job/Intent 节点单一正文键，不重复建节点，不覆盖其它正文/终态或变成准入门。

  周期结果明确候选暂存而非已发布，错误仅有限安全码。配置/告警阈值只按 [config](../../apps/scheduler/src/config.ts) 和 [freshness](../../apps/scheduler/src/skill-freshness.ts) 核对；schema68 元数据与审批细则见[数据](08-data-architecture.md#skill-源已批准目录与候选960)及[接口](09-interface-specs.md#全局-skill-源候选审批960)。本次回归仅编写和静态接线核对。
- **代码入口**：[skill source routes](../../apps/scheduler/src/domains/skill-source/routes.ts)、[周期刷新](../../apps/scheduler/src/skill-source-refresh.ts)、[新鲜度口径](../../apps/scheduler/src/skill-freshness.ts)、[Job 快照冻结](../../apps/scheduler/src/job-skill-catalog.ts)、[skill source tests](../../apps/scheduler/src/skill-source-sync.test.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:startup-gate`、`pnpm ci:unit:capability-pack`、`pnpm ci:unit:project-knowledge`、`pnpm ci:integration:platform-api`。

### IR-008 Prometheus/Health 观测端点

- **规范要求**：系统必须提供健康、就绪和 metrics 端点。全平台指标只向未绑定项目且具备 `admin` 权限的主体开放。端点返回的指标/状态只含受控计数、错误类别和组件 readiness，不得输出 token、Provider secret、完整 prompt 或沙箱原文。
- **决策来源**：运维探针和监控系统需要机器可读状态而不是秘密副本。
- **实现状态**：as-built；健康探针与指标抓取分开。`GET /metrics` 在[路由权限表](../../apps/scheduler/src/auth.ts)声明 `admin`，在输出前复核权限和项目绑定（#2061）。
- **列表延迟尾部（#1136）**：`deepsonar_api_list_query_seconds` 按分页和成功/失败保留样本，有限累积桶包含 30/60/120/300 秒。超过 300 秒的观测仍计入 `+Inf`、`_count` 和 `_sum`；排障时用同标签的 `+Inf` 与 `le="300"` 累积桶在同一时间窗内的增量差监控溢出，不把处于溢出范围的分位数当作准确耗时。
- **代码入口**：[system routes](../../apps/scheduler/src/domains/system/routes.ts)、[metrics](../../apps/scheduler/src/metrics.ts)、[readiness](../../apps/scheduler/src/readiness.ts)。
- **验证证据**：`pnpm ci:unit:runtime-cleanup`、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:unit:authz`、`pnpm ci:integration:authz-boundaries`。

### IR-009 GitHub Release 与部署证据

- **规范要求**：运行时镜像发布必须在 GitHub Release/tag、工作流 checkout SHA、OCI descriptor/catalog 和部署 digest 之间保留可核对链路；任何一环缺证据不得宣称发布闭环完成。
- **决策来源**：产品版本、源码、镜像和部署结果是不同外部效果，必须逐一核验。
- **实现状态**：as-built（流程约束/脚本）；本规格不声称当前环境已执行某次发布验收。
- **代码入口**：[release runbook](../RELEASE_RUNTIME_IMAGES.md)、[release harness](../../agent-harness/test-reverse-release-evidence.mjs)、[发布硬门](../../AGENTS.md)。
- **验证证据**：`pnpm ci:unit:runtime-registry`、`pnpm ci:images`；人工核对 tag、workflow head_sha、双平台 manifest 和部署 inspect。

### IR-010 Platform Release Discovery

- **规范要求**：Scheduler 平台更新发现必须只读取可信运行时 registry 的可选 `platform` block/legacy `platform_version`，比较当前平台版本与 schema 版本并持久化 latest check；更新查询必须受 admin scope 保护，网络/契约错误必须记录 `check_error`，不得由发现路径执行升级或改变运行时镜像。
- **决策来源**：平台发现是只读运维投影，不能把 release catalog 读取误写成升级副作用，也不能在 registry 缺省时伪造版本。
- **实现状态**：as-built（#745 只读发现/持久化/管理查询）；Release workflow 写入 platform digest 的闭环仍由 IR-009 发布证据约束，不在本条冒充已完成。
- **代码入口**：[platform-updates discovery](../../apps/scheduler/src/domains/platform-updates/discovery.ts)、[model/store/routes](../../apps/scheduler/src/domains/platform-updates/)、[runtime registry contract](../../apps/scheduler/src/runtime-image-registry-contract.ts)、[OpenAPI](../../apps/scheduler/src/openapi.ts)、[schema](../../database/schema.sql)。
- **验证证据**：`pnpm ci:unit:control-plane-platforms`、`pnpm ci:unit:runtime-registry`、`pnpm ci:unit:authz`；人工核对 registry 缺失、版本相同、可用更新和 check_error 四种投影。

### IR-012 宿主补丁自动升级与签名授权

- **规范要求**：无人值守升级默认关闭，只有明确启用的宿主策略及维护窗口允许新一代操作；目标须为同 major/minor 的向前稳定补丁、相同 schema 与 DDL 指纹，完整预检无阻断、计划无风险。三个平台镜像的签名须绑定官方 Release workflow、tag、commit、版本、schema 和完整目标集合；失败不得降级为无签名执行。
- **决策来源**：#740 P2；用户授权产品实现及隔离测试，并于 2026-10-22 明确批准正式 tag 发布 job 的短期 OIDC 签名；没有授权开启真实定时任务或升级现网。
- **实现状态**：策略、签名验证和既有维护状态机已完成隔离验收；正式 tag 的生产 keyless 发布已接线，仅签名 job 新增 id-token:write，验签成功才发布。每版正例以 Release 证据为准，宿主调度仍默认未启用。签名信任根和验证器由宿主显式钉死，不从待验证清单取信任设置。
- **代码入口**：[自动策略](../../deploy/platform-upgrade-auto-policy.mjs)、[自动状态机](../../deploy/platform-upgrade-auto.mjs)、[宿主接线](../../deploy/platform-upgrade-auto-host.mjs)、[签名验证](../../deploy/platform-upgrade-signature.mjs)、[签名运维](../../deploy/UPGRADE_AUTOMATION.md)。
- **验证证据**：`pnpm ci:unit:platform-upgrade-maintenance`；临时密钥验签与生产 Fulcio/Rekor 身份验收分别记录，不能互相替代。同目标恢复依赖持久授权和实际激活回执；回滚及结果不明不自动开启新一代。

### IR-013 显式历史候选库回收

- **规范要求**：默认预览，显式 apply 和匹配审批 hash 才能删除，复用升级锁。保留当前库、最近完成当前升级的真实 source 和未结束操作引用。operation/source/backup marker、cluster、OID 与存储绑定共同证明归属，未知权限/会话/引用拒绝。删除前持久意图和审计，响应丢失按原 OID 对账，同名新 OID 拒绝。
- **决策来源**：#1124 owner 选择 B，恢复源取 saved.source.database。
- **实现状态**：显式宿主入口与回归接线。
- **代码入口**：[回收器](../../deploy/platform-upgrade-prune.mjs)、[宿主](../../deploy/platform-upgrade-prune-host.mjs)、[操作说明](../../deploy/GENERATION_GC.md)。
- **验证证据**：`pnpm ci:unit:platform-upgrade-maintenance`、`pnpm ci:integration:platform-upgrade`，两 shell 与隔离 PostgreSQL 由既有 Actions 调用。

## 5. 设计约束

### CON-001 四层真相和唯一副作用执行者

- **规范要求**：PostgreSQL/API 必须拥有管理/审计真相，Canvas 必须拥有过程真相，Sandbox/Evidence 必须拥有执行真相，Scheduler 必须是唯一有副作用的执行者；模型、插件、Web 不得直接改数据库、容器、凭据、Job snapshot 或终态。
- **决策来源**：职责边界是系统可验证性的基础，避免第二状态机和隐式副作用。
- **实现状态**：as-built；各 bounded context 通过应用事务和 route registrar 组合。
- **代码入口**：[设计摘要](../../DESIGN.md)、[架构归属表](README.md)、[Job state write inventory](../../apps/scheduler/src/job-state-write-inventory.test.ts)。
- **验证证据**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:scheduler-characterization`；人工按状态写入清单审查新增入口。

### CON-002 当前契约不向后兼容

- **规范要求**：删除或修订契约时必须同步删除旧 schema/API/UI/运行时路径；不得保留双读双写、fallback、shim、legacy mode 或自动旧配置转换。旧输入不满足当前契约时必须 fail closed；不可变历史快照/Evidence/审计记录不作为新运行时兼容输入。
- **决策来源**：兼容层会让权限、schema 和语义出现双重真相。
- **实现状态**：部分达标；当前导入 schema mismatch 和不支持 CLI 都 fail closed、历史结果只读保留，升级离线预检复用 当前持久默认组合的 credential-first 解析并认证已存密文（覆盖边界见 [部署说明](../../deploy/README.md)）；但 runtime registry contract 仍保留 schema v1 兼容解析、旧 `image_ref` 投影和历史 digest alias（D-07），不能把物理清扫前的实现写成全量 as-built。
- **代码入口**：[设计不向后兼容](../../DESIGN.md)、[升级配置预检](../../apps/scheduler/src/platform-upgrade-preflight.ts)、[Transfer schema validation](../../apps/scheduler/src/transfer/pack.ts)、[runtime CLI boundary](../../apps/scheduler/src/transfer/sanitize.ts)。
- **验证证据**：`pnpm ci:unit:platform-upgrade-preflight`、`pnpm ci:unit:deploy-ps1`、`pnpm ci:test:transfer-schema`、`pnpm ci:unit:credential-compatibility`、`pnpm ci:unit:docs-freshness`；人工检查新代码没有兼容 shim。

### CON-003 单一 schema 基线

受管远端 Worker 的 OpenSandbox 卷备份在首次捕获、同代复核和回滚时统一限制为压缩后 64 MiB，配置和回执仍限 1 MiB。远端拉取目标 `execd` 或 Egress 前，先持久化原配置、适用的卷备份和回执。拉取失败后按绑定的原配置和卷恢复。已准备的代次缺失必要回执或校验失败时，保持停机，不从可能已切换的现场重建回执（#1695）。详见[部署视图](07-deployment-view.md)。

- **规范要求**：`database/schema.sql` 必须是唯一 schema 基线且与 `SCHEMA_VERSION` 同步；改表必须修改基线、bump 版本并重建/验证，不得添加启动时增量 ALTER 链或按旧版本隐式迁移。
- **决策来源**：稳定列、外键、唯一约束和权限骨架需要可审计的单一来源。
- **实现状态**：as-built（单一基线纪律）；#2063 由数据库约束 Job 的项目归属、节点和边的画布归属。受控维护升级在排空轮询到期后拒绝迟到的成功结果，保留原有暂停和续做流程（#1905）。已新增只读计划、身份隔离与候选重建模块，宿主与受管 SSH 已接线，最终 schema 61 → 62 组合镜像的隔离演练已有通过记录，具体范围见下述验证证据。维护授权不允许清除未审批配置或回滚激活后的合法写入；计划绑定源/目标 DDL 指纹，源库冻结保全，见 [ADR 0008](adr/0008-maintenance-candidate-upgrade.md)。
- **代码入口**：[schema version](../../apps/scheduler/src/schema-version.ts)、[schema rebuild](../../apps/scheduler/src/schema-rebuild.ts)、[有效 ACL 保全](../../apps/scheduler/src/schema-rebuild-acl.ts)、[database baseline](../../database/schema.sql)、[维护升级状态机](../../deploy/platform-upgrade-maintenance.mjs)、[候选库管理](../../deploy/platform-upgrade-candidate.mjs)、[只读计划](../../apps/scheduler/src/platform-upgrade-schema-plan.ts)。
- **验证证据**：#2063 [归属外键](../../apps/scheduler/src/canvas-ownership.integration.test.ts)（`pnpm ci:integration:canvas-ownership`）与[任务清理事务](../../apps/scheduler/src/task-retry-hub-snapshot.integration.test.ts)（`pnpm ci:integration:recovery`）；`pnpm ci:unit:migrations`、`pnpm ci:unit:docs-freshness`、`pnpm db:rebuild -- --plan`；#1002 P2-13 [隔离授权回归](../../apps/scheduler/src/schema-rebuild-acl-fixture.ts)覆盖 schema/default/对象与列级 ACL、grant option、运行时 identity/serial 写入和越权拒绝，以及独立受限连接在基线发布前后无法安装历史表触发器、无持久 DDL/后续写入泄露、提交前失败回滚新对象和后续回填失败仍拒绝私有列读取，不改变角色身份。

  既有[维护故障注入](../../deploy/platform-upgrade-maintenance.test.mjs) 与 [候选库实测](../../apps/scheduler/src/platform-upgrade-schema-integration.test.ts) 已有隔离证据，schema 61 → 62 的 16 项 Compose 场景及独立知识后台停写场景已通过并清理，包含单机、多节点、回滚恢复、中断续做及排空阻断。

  历史输入版本、隔离环境与未执行项见 [升级演练](../../deploy/UPGRADE_REHEARSAL.md)；这些记录不代表当前提交重跑通过，也不证明 Windows Docker 全流程或真实模型效果。

### CON-004 API-only Control 面

- **规范要求**：真实 Job 的语义事件和平台能力必须通过 Job-scoped HTTP Control API 注册 operation；不得提供 MCP/普通文本/控制文件回退通道来绕过 operation allowlist、token、schema、事件/效果幂等或审计。已实现的 durable event/effect receipt 与进程内 HTTP 优化必须在语义上区分。
- **决策来源**：单一受治理控制面才能保证相同的鉴权、失败反馈和事件/效果账本语义；当前 HTTP 进程内 cache 只作优化，不能泛化为 durable receipt。
- **实现状态**：as-built；平台控制 Skill 只描述 HTTP/OpenAPI 和 Bearer/Idempotency-Key。
- **代码入口**：[platform API](../../apps/scheduler/src/domains/platform-api)、[control routes](../../apps/scheduler/src/domains/platform-api/routes.ts)、[trusted kernel](../AI_NATIVE_TRUSTED_KERNEL.md)。
- **验证证据**：`pnpm ci:smoke:control-api`、`pnpm ci:integration:platform-api`、`pnpm ci:unit:canvas-facts`。

### CON-005 Job scope、快照和覆盖优先级

- **规范要求**：所有 Agent 读取、能力选择、凭据/镜像解析和 graph query 必须受当前 Job project/canvas scope 与冻结 snapshot 限制。对支持覆盖的 runtime knobs，配置优先级为 Job > role/project > platform > env；role/project 不能放宽 platform ceiling，env 仅作引导回退，`provisionTimeoutSec` 只在 platform/env 解析。能力、凭据、镜像和 graph scope 由各自 snapshot/admission 规则冻结，不套用通用配置覆盖语义。
- **决策来源**：执行中读取可变全局配置会破坏历史可解释性和租户隔离。
- **实现状态**：as-built；scope、预算、脱敏和 snapshot identity 在应用层重验；配置覆盖实现存在上述按 knob 差异。
- **代码入口**：[runtime knobs](../../apps/scheduler/src/runtime-knobs.ts)、[runtime knob tests](../../apps/scheduler/src/runtime-knobs.test.ts)、[graph query](../../apps/scheduler/src/graph-query.ts)、[snapshot application](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)、[credential resolver](../../apps/scheduler/src/domains/provider-adapter/resolve-credential.ts)、[image boundary](../../apps/scheduler/src/domains/role-runtime-snapshot/runtime-image-boundary-policy.ts)。
- **验证证据**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:graph-references`、`pnpm ci:integration:authz-boundaries`、`pnpm ci:unit:dispatch-limits`；人工分别验证 runtime knob 与能力/凭据/镜像 admission，不把低层配置误当权限上界。

### CON-006 读图按需且有界

- **规范要求**：Hub 启动输入只能包含任务目标和有界 Canvas 骨架/小图投影，大图必须通过当前 Job 的只读 `graph_query` 按需读取；角色 Agent 只能读取其 Job scope、角色快照和 operation 允许的任务/证据上下文，不得默认获得整张 Canvas 或能力目录。所有 graph 查询保留单次响应硬上限；累计调用/字节额度仅在显式配置时限制，耗尽时返回可修复反馈。
- **决策来源**：上下文成本、数据泄漏和引用校验需要由平台控制而不是靠模型自律。
- **实现状态**：as-built；Graph Query 有 Job-scoped `plan_objective`、`plan_gap`、overview/index/delta/node/edges/findings/evidence/intents 分层。`plan_objective` 不依赖 acceptedPlan，纯只读返回当前 Canvas 持久化 objective tuple 或无持久化目标时的内核确定性派生默认 tuple，并校验 `input_sha256`（损坏键与历史 v1 fail closed）；initial L0/overview 只返回有界 handle（含 `available`、`origin`、`require_operator_attestation` 或 `autonomous_allowed`），不接受 selectors、cross-scope 或 whole-graph 读取。
- **代码入口**：[graph query](../../apps/scheduler/src/graph-query.ts)、[graph budget tests](../../apps/scheduler/src/graph-budget.test.ts)、[设计摘要](../../DESIGN.md)。
- **验证证据**：`pnpm ci:unit:graph-references`、`pnpm ci:integration:graph-references`、`pnpm ci:smoke:hub`；完整 objective tuple、`input_sha256` 漂移和累计 budget/单次响应超限均按稳定错误失败，非 Job scope/selector/cross-scope/whole-graph 输入不放行。

### CON-007 Fact、Artifact、Finding、Verify 与 Report 分责

- **规范要求**：Artifact 必须是内部写入真相，Fact 必须是证据，Finding 必须是风险投影，Verify 必须只消费结构化证据，Research 只能做去重/相对排序，Report 必须是冻结输入投影；任何域不得用自身状态覆盖另一域的责任字段。
- **决策来源**：避免“Finding 文本=事实”“Research 排名=严重度”“Report 成功=Verify confirmed”等语义混淆。
- **实现状态**：as-built；核心状态机和表结构分离，Research/Report 有失败隔离。
- **代码入口**：[DESIGN Artifact/Verify/Report](../../DESIGN.md)、[state matrix](../../apps/scheduler/src/finding-state-matrix.ts)、[report](../../apps/scheduler/src/report.ts)。
- **验证证据**：`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:finding-research`。

### CON-008 供应链和凭据由内核持有

- **规范要求**：Sandbox、Agent、Hub、Skill、任务内容不得选择任意或未准入镜像、安装任意或运行期动态二进制、读取长期凭据或扩大网络；受治理的 Job-scoped Skill discovery/pull 和已预物化模块仍可在平台准入边界内使用。所有供应链、凭据、设备、资源和外部 Effect 必须由 Scheduler/平台目录准入并写入审计。
- **决策来源**：业务插件可替换，内核安全/资源/副作用边界不可下沉。
- **实现状态**：as-built（任意/未准入动态安装被拒绝）；能力声明不能扩大 platform_tools、credentials、image、allow_egress 或 project scope，受治理 pull 仍需 Job token、trusted source 和 content hash。
- **代码入口**：[runtime image boundary](../../apps/scheduler/src/domains/role-runtime-snapshot/runtime-image-boundary-policy.ts)、[CLI admission](../../apps/scheduler/src/domains/cli-capability/admit.ts)、[extension admission](../../apps/scheduler/src/domains/extension-materialization/admit.ts)、[credential resolver](../../apps/scheduler/src/domains/provider-adapter/resolve-credential.ts)、[device application](../../apps/scheduler/src/domains/device/application.ts)。
- **验证证据**：`pnpm ci:unit:capability-pack`、`pnpm ci:unit:cli-capability`、`pnpm ci:unit:runtime-images`、`pnpm ci:unit:credential-compatibility`；人工核对 `installRequested`、npm/npx/pip/remote install 和 governed `pull_skill` 的差异。

### CON-009 历史真相不可变

- **规范要求**：已创建 Job 的 snapshot、Attempt、Evidence、Audit、Artifact revision、Report input/version 和导入来源必须保持可追溯；新契约变化只能影响新运行时，不得静默重写历史结果或按当前配置解释旧证据。
- **决策来源**：审计、回归和发布证据依赖历史不可变身份。
- **实现状态**：as-built；版本/sha/快照字段和 supersede 语义已落地。人工消息复查复用发送时的附件记录，不按现行版本或标签补写历史。旧报告未记录引用时不得回填。导入及再次导出必须保留来源实例、项目和版本身份。
- **代码入口**：[schema history columns](../../database/schema.sql)、[Report version](../../apps/scheduler/src/task-report-version.ts)、[Transfer pack](../../apps/scheduler/src/transfer/pack.ts)。
- **验证证据**：`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:verify-eligibility`、`pnpm ci:integration:transfer-export`。

### CON-010 本规格与追溯矩阵必须可机检

- **规范要求**：每个需求 ID 必须在本文件恰好定义一次并在追溯矩阵恰好一行；矩阵列必须非空，引用只能指向已定义 ID，视图/ADR/代码/测试链接必须是仓库内真实相对 Markdown 链接或可复现命令。
- **决策来源**：需求、架构决策、代码入口和验证证据需要稳定可检索，防止文档漂移。
- **实现状态**：as-built；已提供完整正文和矩阵，`pnpm ci:unit:docs-freshness` 已作为机检入口运行通过；后续视图/ADR 变更仍须复跑该门禁。
- **代码入口**：[architecture README](./README.md)、[docs architecture gate](../../apps/scheduler/src/docs-architecture-gate.ts)、[docs freshness tests](../../apps/scheduler/src/docs-freshness.test.ts)。
- **验证证据**：`pnpm ci:unit:docs-freshness`；人工检查定义覆盖、矩阵一一对应、Windows/POSIX 路径归一化和链接目标。

## 6. 关键链路（用于评审和人工验收）

### 6.1 成功任务至报告

1. `POST /projects/{id}/tasks` 创建 Canvas（FR-TASK-001）
2. Scheduler 派发首个 Hub Job（FR-TASK-002），并在 Job 创建时冻结快照（FR-JOB-009）
3. Hub 读取有界图并提交受治理 Intent（FR-HUB-002、FR-HUB-003、FR-HUB-005）
4. Scheduler 领取 Job/Attempt、准入镜像/能力/凭据并启动 Sandbox（FR-JOB-001、FR-JOB-002、FR-IMG-003、FR-CAP-004、FR-CRED-003）
5. Agent 通过 Control API 写 Fact/Artifact/Finding 并 mark done（FR-CTRL-004、FR-ART-001、FR-FACT-001、FR-FIND-001）
6. `finalizeJob` 派生 Verify/Research/Report（FR-JOB-003），按 Fact-first 门禁收敛（FR-VERIFY-001、FR-VERIFY-004）
7. Research 记录去重/priority（FR-RSCH-001、FR-RSCH-002）
8. Report Job 生成带 SHA 的冻结输入和版本投影（FR-RPT-001、FR-RPT-003）
9. Web 展示报告版本与下载（FR-WEB-004）。

可核对入口为 `pnpm ci:integration:job-lifecycle`、`pnpm ci:integration:finding-protocol`、`pnpm ci:integration:report-download`；这些是验证入口，本次未声称均已执行通过。

### 6.2 越权拒绝与 RepairFeedback

Agent 使用当前 Job token 调用 `validate_composition`、`graph_query` 或 `submit_hub_decision`，经过 shared schema、handler、application transaction 三层检查（FR-CTRL-007、FR-CTRL-008、CON-004）。

若 selector 未知、引用未见、项目/版本/权限/预算不合法，Scheduler 返回稳定 error code 和脱敏 RepairFeedback（FR-CTRL-001、FR-CTRL-002、FR-CTRL-003、FR-CTRL-005、FR-CTRL-006），不执行副作用、不扩大 Job scope；模型应重新读取目录/当前状态并用新 revision/Idempotency-Key 修正。

可核对入口为 `pnpm ci:unit:capability-pack`、`pnpm ci:unit:graph-references`、`pnpm ci:integration:platform-api` 和 `pnpm ci:smoke:control-api`。

### 6.3 超时、崩溃与未知效果

Job Attempt 先写 effect intent/账本，外部 provision/执行可能在 `effect_pending` 或 `unknown` 窗口崩溃（FR-JOB-004、FR-JOB-005）。

只有明确宿主证据证明外部创建未开始的 provision 才可结算为 `never_started`，缺少 sandbox/迟到句柄不能作为证明（FR-JOB-006）；启动 reconcile 仅在 preparing 且无效果时回到 pending，其它情况进入 orphan/对账（FR-JOB-007）。

Reaper 对 timeout、stall、lease expiry、waiting_human timeout 走有界恢复（FR-JOB-008、NFR-REL-002），数据库终态由事务条件原子判定，外部 cleanup 在事务外按 effect identity 幂等补偿；未知效果不得自动 replay，运维投影不得推荐 `retry_same_session`（NFR-REL-003、NFR-REL-008）。

可核对入口为 `pnpm ci:unit:recovery`、`pnpm ci:integration:recovery`；真实 OpenSandbox、多副本和 Broker 验收仍需人工环境证据。

## 7. 事实核查边界

本次以集成源码、`database/schema.sql`、OpenAPI、共享契约及测试入口反查；旧 `docs/ARCHITECTURE.md` 仅作历史对照。测试命令本身不表示执行通过；本轮工程已随 [#831 在 fdb55a01 主线 Actions 验收](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，历史分范围套件、schema rebuild/CLI 备份恢复和 #815 本地 WIP 镜像各保留原范围。较早 `e23c3b4f` 的 CI 不能替代该工程组合，fdb55a01 也不能替代后续 #838 修复、新最终 main 或正式发布通道/平台、registry/catalog 验收。独立质量按本轮范围暂缓，不由工程通过证明。完整 Proposal/Receipt/Settlement、全图权威布局和任务/会话 Pack 生命周期继续按真实缺口登记。

## 程序规则附加评审（#767）

FR-TASK-007 / FR-RPT-001 的程序规则评审扩展复用 goal_review，仅 supplied bounty Finding 可评 program_rule:<ruleid>；通用任务 criteria 保持独立。requirement satisfied=满足，exclusion satisfied=未命中排除。报告 program_rule_review 逐规则记录评价与来源，按同 Finding/整契约聚合并对冲突、失效和预算不足 fail closed；rules_satisfied 不授予 submission eligibility。详见[评审](../TASK_GOAL_REVIEW.md)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

## 证据追踪诊断修复

Finding evidence-trace 只读诊断精确绑定 Artifact source_event/来源 Attempt，并宿主重读实际字节；runtime_proof=false，replay 为完整性检查，不改变 Verify verdict、Plan 或资格。详见[证据追踪](../EVIDENCE_TRACE.md)。


### FR-FIND-007 可重建特征与关联质量边界

- **规范要求**：项目特征必须保留来源摘要、提取器版本与 provenance；未知权威身份保持未知。派生失败不得改变来源，读取必须核对当前来源和权限，旧代不能覆盖新代。强关系上线前必须通过独立质量门。
- **决策来源**：#770 分期实施与来源完整性约束；#819 独立强关系质量门。
- **实现状态**：Persistent features, bounded lexical retrieval and weak candidates remain merged. The agreed #819 schema67 protocol/exposure, actual-SQL metrics/report and structural review engineering under FR-FIND-009 merged via #831 and passed at fdb55a01 in Actions; #819 closed within this scope, not for independent quality acceptance.

   Genuine independent labels/provenance/aliases, family/asset-disjoint tuning/holdout and pre-access adopted thresholds remain unverified; current certificates/promotion/guarded strong suggestions are not delivered.

  CI/synthetic/management admission cannot replace those facts.
- **代码入口**：[Feature domain](<../../apps/scheduler/src/domains/project-finding-research/>); [quality-contract.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-contract.ts>); [quality-metrics.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-metrics.ts>); [evaluation scope](<../PROJECT_FINDING_EVALUATION.md>).
- **验收**：Existing finding-research unit/integration plus `pnpm ci:unit:finding-quality` and `pnpm ci:integration:finding-quality` engineering gates; TEST_DATABASE_URL is mandatory for actual SQL execution, local skips are not passes.

   The agreed schema67 engineering slice passed at fdb55a01 in Actions; [acceptance evidence](<../PROJECT_FINDING_EVALUATION.md#819-sql-quality-engineering-2026-11-01-merged-engineering-slice>) does not cover subsequent #838 repair/final-main checks.

  Independent human quality remains unverified and deferred.

### FR-FIND-008 独立程序资格评审

- **规范要求**：程序资格必须独立于技术 Verify 和任务判据评价，绑定具体 Finding、受治理目标/基线、当前程序材料版本和评审证据。只有认证且获授权的操作员可评审，Agent 自报不得单独产生通过；当前来源、Attempt、证据或程序版本变化必须使旧批准失效，冲突及缺项不得输出正向结论。评审依据、主体、权限、理由和时间必须可查询，历史保持不可变。
- **决策来源**：#822；[ADR-0010](adr/0010-program-eligibility-authority.md)。
- **实现状态**：管理 API 显式准入操作员见证的程序材料，append-only 审计保存评审，当前资格按 Finding/Verify/Evidence 和材料生命周期重新投影；项目范围、maker 自批准、幂等重放、并发输入和读取预算 fail closed。不认证外部官方规则签名或自然人之间的物理独立性，不自动提交漏洞，不扩展执行权限。
- **代码入口**：[资格域](../../apps/scheduler/src/domains/program-eligibility/)、[共享契约](../../packages/shared-types/src/program-eligibility.ts)、[专题](../PROGRAM_ELIGIBILITY.md)。
- **验证证据**：`pnpm ci:unit:verify-eligibility`、隔离 PostgreSQL 下 `pnpm ci:integration:verify-eligibility`、`pnpm ci:unit:authz`；本地定向结果见专题，不以真实模型或生产试验作为前置。

### FR-FIND-009 操作员见证身份与跨任务关联

- **规范要求**：跨任务强关系计算只能消费注册且不可变的身份 manifest revision 和显式 mapping；注册、修订、重映射及撤销必须校验认证操作员、项目 scope 与 CAS。读取和持久 worker 必须核对当前 Finding/来源、mapping/source revision、freshness、撤销与有界完整性，失效或截断不得输出正向完整结论。操作员见证不得冒充独立外部官方真实性；质量门未通过不得发布强关系建议。
- **决策来源**：#819；[ADR-0014](adr/0014-operator-finding-identity.md)。[ADR-0009](adr/0009-finding-source-identity.md)仍是独立来源身份提议，不因本实现被追认为已采纳。
- **实现状态**：Manifest/revision/mapping CAS/freshness and bounded relation worker/read are implemented. The agreed schema67 engineering slice merged via #831 and accepted at fdb55a01 in Actions adds versioned quality commitments, freeze/declaration/exposure/admission receipts, real-SQL immutable observations/recomputed reports and protected structural review/revoke.

   Server receipt/time and same-project exact-bigint CAS cannot prove human independence or external provenance.

   Host verification, current certificates/audited promotion and guarded publication remain unimplemented; code constants are published=false/not_evaluated.

   Genuine non-model quality inputs remain unverified and deferred; #819 closed only for the agreed engineering slice, not complete strong-relation quality delivery.

  Identity admission grants no target or program authority.
- **代码入口**：[identity-source-store.ts](<../../apps/scheduler/src/domains/project-finding-research/identity-source-store.ts>)；[identity-mapping-store.ts](<../../apps/scheduler/src/domains/project-finding-research/identity-mapping-store.ts>)；
  质量状态与执行入口：[quality-state-store.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-state-store.ts>)；[quality-worker.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-worker.ts>)；[quality-api.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-api.ts>)；[schema](<../../database/schema.sql>).
- **验证证据**：Historical 2026-10-31 schema66 Finding research/rebuild evidence remains in [acceptance matrix](<../TASK_DISPATCH_ACCEPTANCE.md>), not proof of current schema67.

   The agreed finding-research/quality unit/integration, receipts/CAS/exposure/SQL work/report/HTTP and schema67 rebuild/restore engineering passed at fdb55a01 in Actions; [current engineering evidence](<../PROJECT_FINDING_EVALUATION.md#819-sql-quality-engineering-2026-11-01-merged-engineering-slice>) is not the historical schema66 result and does not cover subsequent #838 repair/final-main checks.

  Independent quality, Host certification/promotion and guarded publication remain unverified and deferred for this release; engineering success does not certify human inputs.

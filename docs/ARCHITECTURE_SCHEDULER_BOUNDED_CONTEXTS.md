<a name="scheduler-bounded-contexts-and-lock-matrix"></a>

# Scheduler 限界上下文与锁矩阵

> 同步日期：2026-12-30（#871 上下文锁序与分候选页领取；收敛画布锁降级为 FOR NO KEY UPDATE）
>
> 状态：**已实现（Issue #37 已关闭）。** 本文记录现行领域边界与锁契约，不是待实施的重设计方案。若文档与实现不一致，以 `apps/scheduler/src/domains/*` 下的现行模块为准。

本文说明 Issue #37 所跟踪的 Scheduler 拆分涉及的依赖关系与锁契约。执行状态与副作用仍只由 PostgreSQL 和 Scheduler 共同管控。

<a name="context-map"></a>

## 上下文映射

Scheduler 按职责划分限界上下文。每个上下文只对外提供一组精简的应用接口。调用方不得绕过接口，直接通过其他上下文的实现模块更新其数据行。

| 上下文 | 负责 | 不负责 |
| --- | --- | --- |
| `job-lifecycle` | Job 状态策略，以及受条件约束的应用操作：领取、执行失败处理、超时处理、孤儿任务处理、对账恢复、单个或批量取消、恢复执行、因运行时镜像变更而取消 Job。 | Canvas 收敛、Finding 裁决、Report 产物、RoleConfig 与运行时解析。 |
| `event-ingestion` | 校验事件信封、按事件 ID 去重、按 Job 分配事件序号、分派语义副作用。 | Job 状态转换策略。 |
| `hub-orchestration` | 判定 Hub 资格、校验意图、管理轮次预算、推进空闲与完成状态。只有出现新证据签名且门禁指纹发生变化，才能唤醒等待证据的 Hub。 | 直接写入 Job 状态。Hub 只向生命周期上下文请求状态转换。 |
| `finding-verification` | 管理验证轮次与证据门禁，作出 `rework`、`needs_human`、`confirmed`、`refuted`、`inconclusive` 决策，并依据 `gateFingerprint` 结算 `wait_evidence` 无进展的情况。实现在 `verify.ts` 中；`routes.ts` 负责 Finding 与验证结果的只读投影。 | Dispatcher 领取、Report 状态、研究排序。 |
| `finding-research` | 按有界批次做语义聚类、确定规范锚点、计算相对优先级分数、审计研究运行记录（#448）。实现位于 `domains/finding-research`。 | Finding 的 `verify_status`、严重程度、报告门禁。研究数据持久化失败时，回滚范围必须限制在保存点内，不得中止 Finding 或报告写入。 |
| `report-convergence` | 管理 `analysis_complete` / `reporting` 门禁、报告输入和 SARIF 输出；在限定次数内重试报告 Job，重试耗尽后将根任务结算为 `report_failed`；注册报告与下载路由。实现在 `report.ts` 中。 | Agent 运行时快照、通用 Job 状态转换规则。 |
| `role-runtime-snapshot` | RoleConfig、凭据与 CLI 的兼容性、技能、不可变的运行时镜像快照。 | Canvas 与 Finding 收敛、Job 终态决策。 |

路由层负责适配这些应用接口。业务处理函数由各领域的路由注册器提供。顶层 `routes.ts` 安装共享钩子并组合各注册器。

`core.ts` 是组合根，负责连接各领域、管理共享规则、创建 Job 和编排终态处理。调用方直接从所属领域模块导入实现，不经 `core.ts` 重新导出。

<a name="lifecycle-foundation-and-dependency-direction"></a>

## 生命周期基础与依赖方向

Job 生命周期的纯策略位于 `apps/scheduler/src/domains/job-lifecycle/transition-policy.ts`，PostgreSQL 适配器位于同目录的 `application.ts`：

```text
dispatcher / routes / reaper / reconcile
                 |
                 v
 job-lifecycle application seam -----> PostgreSQL adapter (`db.ts`)
                 ^
                 |
       core.ts composition root (remaining convergence writers)
                 |
                 v
       pure transition policy (no imports)
```

策略模块不导入任何 Scheduler 或数据库模块。应用接口接收执行器回调，因此无需连接真实数据库，就能通过特征测试记录合法与非法转换矩阵，以及过期终态请求的处理行为。

SQL 适配器还显式检查既有恢复路径和批量取消的前置条件。如果调用方正在执行范围更大的加锁序列，就传入已有的事务客户端。

通用状态转换沿用原有的线性化点：`UPDATE jobs ... WHERE status = ANY(...)`。更新返回 `null` 表示竞争失败或未执行任何变更，调用方不得继续执行后续操作。

`canTransition` 归 `job-lifecycle` 所有。`core.ts` 仍通过 `transitionJob` 对外提供组装后的比较并交换（CAS）操作。生命周期基础拆分没有改变路由、事件、OpenAPI、数据库模式或对外状态值。

<a name="canonical-lock-matrix"></a>

## 标准锁矩阵

下表是渐进式拆分的**目标契约**。只执行生命周期 CAS 的路径只锁定 Job 行，不得顺带获取 Canvas 锁。可能更新 Canvas 的路径必须先进入以 Canvas 为外层锁的收敛流程，再获取 Job 锁。**持有 Job 锁时，严禁再获取 Canvas 锁。**（Never acquire Canvas under an already-held Job lock.）

`event-ingestion` 应用层已实现两种路径：只涉及 Job 的事件仅锁定 Job；涉及 Canvas 的事件先锁 Canvas，再锁 Job，并在同一事务内追加事件和执行语义副作用。`core.ts` 的终态处理路径也遵守先锁 Canvas 的约束。

| 操作 | 标准获取顺序 | 契约 |
| --- | --- | --- |
| Dispatcher 领取 | `deepsonar_dispatch_claim` 事务级咨询锁 → 排序后的 Canvas 行（`FOR SHARE SKIP LOCKED`）→ 排序后的项目行（`FOR NO KEY UPDATE SKIP LOCKED`，只更新非键列 `dispatch_*`，与 Job 插入外键的 `FOR KEY SHARE` 兼容，#1314）→ 候选 Job（`FOR UPDATE SKIP LOCKED`）→ Attempt | 按键集分页，每页候选数量有上限。每页使用独立事务，重新检查暂停状态和配额。只有领取成功才占用容量。读取下一页前必须提交当前页事务并释放锁。持有 Job 或 Attempt 锁时不得再锁新的 Canvas。 |
| Canvas 破坏性重试 | `deepsonar_dispatch_claim` → `canvases` 行（`FOR UPDATE`）→ Job 行、运行时数据行和 Canvas 节点 | 取得前两把锁后，重新检查活跃 Job。不得仅凭预检读取的结果清除运行时数据行。 |
| 运行时上下文持久化（#871 部分修复） | Job 行（`FOR UPDATE`）→ 活跃 Attempt 行 → Attempt 上下文与 Job 证据 → **提交** | 与 Gateway 准入时先锁 Job、再调用 `beginEffect` 的顺序一致。若 Job 不存在、Attempt 不活跃或 Job 与 Attempt 不匹配，两份投影一并回滚。不重试外部请求。该修复不涵盖 #871 的其他路径。 |
| 仅涉及 Job 的事件接入（Event ingress (Job-only)） | Job 行（`FOR UPDATE`）→ 向 `event_dedup` 插入唯一记录 → 为 `events` 分配序号并插入记录 → 仅涉及 Job 的副作用（job-only side effects）→ **提交（commit）** | Job 行锁使 `MAX(job_seq)+1` 串行执行。遇到重复的 `event_id` 时，在执行副作用前返回。 |
| 涉及 Canvas 的事件接入（Canvas-aware target） | Canvas 行（`FOR NO KEY UPDATE`，与外键 `FOR KEY SHARE` 兼容）→ Job 行（`FOR UPDATE`）→ Job/Intent/Report 目标行（`FOR UPDATE`）→ 向 `event_dedup` 插入唯一记录 → 为 `events` 分配序号并插入记录 → Canvas/Finding/Hub 副作用 → **提交（commit）** | 事件追加与语义副作用必须在同一事务中完成（The append and semantic effects are one atomic transaction）。副作用失败时，追加的事件和去重标记一并回滚。预检所得的 Canvas 线索包含来源、目标和节点快照，按顺序加锁后必须逐项复核。若目标变化或 PostgreSQL 返回 `40P01` / `55P03`，最多尝试三次；仍失败则拒绝继续，不得反向加锁。 |
| Dispatcher 插入或更新节点、失败收尾 | Canvas 行（`FOR NO KEY UPDATE`，与外键 `FOR KEY SHARE` 兼容）→ Job CAS（`failExecution` / 资源准备重试 / 执行截断重试）→ `canvas_nodes` / `canvas_edges` → 推进 Hub | 与事件接入和终态处理一样，先锁 Canvas，使变更日志触发器可以重入 `canvases` 锁。严禁先执行 `UPDATE canvas_nodes` 再等待 Canvas 锁。sidecar 自动重试按已消耗的 `provision_retry` 尝试次数设限；Pi 流截断自动重试按已消耗的 `pi_stream_truncated` 尝试次数设限。两者均不按 `attempt_no` 设限。Pi 流截断使用 `retryTruncatedExecution`（状态为 `running` 且 `started_at IS NOT NULL`），不使用 `retryProvisioning`。 |
| Reaper / reconcile 节点终态处理 | Canvas 行（`FOR NO KEY UPDATE`，与外键 `FOR KEY SHARE` 兼容）→ `canvas_nodes` → 推进 Hub（同一事务） | 标记节点终态与唤醒空闲 Hub 共用外层 Canvas 锁。不得先写节点，再另开事务处理 Hub。仅当 `lease_expires_at < now()` 且 `heartbeat_at` 和最新的 `events.created_at` 均早于该租约到期时间时，`reapLeaseOrphans` 才将运行中的 Job 标为 `orphan`。`reapWaitingHumanTimeout` 只对 Job 执行 CAS（`waiting_human` → `failed`）；随后处理悬空人工节点过期时，先锁 Canvas，再锁 `canvas_nodes`，不得改写 Finding 的 `verify_status`。 |
| Job 取消后标记节点 | Job CAS（`cancelJob` / `cancelJobsOnCanvas`）→ 后续更新节点时先锁 Canvas，再执行 `UPDATE` | 生命周期 CAS 只涉及 Job。写节点时先锁 Canvas，再锁 `canvas_nodes`，避免与事件接入形成死锁。 |
| 任务归档 / 硬删除（#904 评审） | 领取咨询锁 → Canvas（`FOR UPDATE`）→ 排序后的 Job（`FOR UPDATE`）→ Attempt / 副作用 / 节点 → **提交** → 中止资源准备并清理沙箱 | 保留检查涵盖直接关联 Canvas 的工作、所有 Job/Attempt 知识治理引用和设备租约历史。`deferProvisionInterruption` 将外部取消推迟到提交后执行，回滚不得中止仍在运行的提供方操作。归档必须先锁 Canvas，再执行生命周期 CAS。 |
| 收敛终态处理与恢复 | `canvases` 行（`FOR NO KEY UPDATE`，与外键 `FOR KEY SHARE` 兼容）→ `findings` 行（`FOR UPDATE`）→ `finding_verification_rounds` 行（`FOR UPDATE`）→ Job / 节点 | Canvas 是收敛流程的外层锁。Verify 和 Hub 路径都先锁 Canvas。 |
| 报告接入与恢复 | `canvases` 行 → `task_reports` 行 → 报告 Job / 节点 | 与 `report.ts` 既有的 `canvas → task_reports → jobs/nodes` 契约一致。 |
| 凭据或运行时变更 | `deepsonar_dispatch_claim` → Credential 行（`FOR UPDATE`）→ 读取依赖该凭据的 RoleConfig / Job | 防止运行时快照读取到提供方或凭据变更只完成了一部分的中间状态。 |

不同路径不得以相反顺序锁定同一组资源。尤其是新增的生命周期实现，不得先锁 Finding 或验证轮次，再锁所属 Canvas。任何事件副作用都不得在持有 Job 锁时获取 Canvas 锁。

`finalizeJob` 先读取 Job 的目标 Canvas，以及所有 Job/Intent/Report 节点所属的完整 Canvas 集合。若涉及多个 Canvas，或 Job 与 Canvas 存在冲突，则拒绝处理。否则，先锁定唯一的 Canvas，在锁内复核节点集合，再按前置条件更新 Job。后续 Verify、Hub 和 Report 操作均在这把外层 Canvas 锁的保护下执行。

只有按顺序取得全部锁后，才调用 `event-ingestion` 回调。这样，重复重放或回调失败都不会导致事件追加与副作用执行结果不一致。语义回调由 `event-ingestion` 的副作用应用层实现，通过显式端口接收 Hub、Finding、运行时快照、共享资产及终态与报告适配器。拆出回调实现不改变锁序契约。

<a name="event-ingestion-second-slice"></a>

## 事件接入的第二阶段拆分

英文契约名：Event-ingestion second slice。

`apps/scheduler/src/domains/event-ingestion/application.ts` 负责校验事件信封、限制载荷大小、按事件 ID 去重，并为每个 Job 分配事件序号。`side-effects.ts` 通过带类型约束的端口实现语义回调。`core.ts` 作为组合根，负责接入该回调。

应用层先通过只读预检获取 Canvas 线索，再按 `Canvas → Job → nodes` 的顺序加行锁，在锁内复核 Job 行以及目标、Job、Intent、Report 的节点快照。若并发操作改变了历史数据的归属，则重试一次。

追加事件与调用回调都发生在事务提交前。发生异常时，`event_dedup`、`events` 和全部副作用一并回滚，无需在数据库模式中增设标记。

集成测试范围包括重复重放、并发分配序号、回滚与重试、节点改指时的竞争（包括事实意图目标）、拒绝涉及多个 Canvas 且数据不一致的终态操作，以及终态事件与 `finalizeJob` 并发执行的路径。

<a name="lifecycle-patch-contract"></a>

## 生命周期补丁契约

应用接口在调用执行器前拒绝包含 `patch.status` 属性的补丁（The application seam rejects a `patch.status` property before invoking its executor）。目标状态由显式参数 `to` 指定，因此元数据补丁不能覆盖受条件约束的状态转换。

现有内部调用方只传入元数据字段，如 `started_at`、租约和错误信息。特征测试明确记录这项约束，供其他上下文接入该接口时核对。

<a name="issue-37-phase-0--characterization-and-guardrails"></a>

## Issue #37 第 0 阶段：行为特征与防护约束

第 0 阶段保持既有行为，不迁移生产逻辑，不修改数据库模式或 HTTP 响应。目的是在按限界上下文迁移调用方之前，为 Scheduler 现有的模块组合建立可核对的基线。

CI 门禁执行以下基线检查：

1. **Job 生命周期。** `domains/job-lifecycle/*characterization.test.ts` 与既有生命周期测试一同执行，检查 Job 生命周期的纯策略矩阵以及终态与恢复测试夹具。
2. **直接写入状态的语义清单。** `job-state-write-inventory.test.ts` 递归扫描 `apps/scheduler/src` 下所有生产 TypeScript 模块，列出受条件约束的状态写入点。扫描排除 `*.test.ts` 和标准适配器。发现未分类的 `UPDATE jobs ... SET status` 时，测试失败。

   `job-lifecycle/application.ts` 中的通用 SQL CAS 作为标准适配器单独检查。清单将有意保留的恢复例外记录为应用层操作，而非纯策略中的转换边：Reaper 的 `claimed/provisioning/running → timeout`，以及启动对账的 `claimed/provisioning → pending`。
3. **Fastify 路由注册与 OpenAPI 操作清单。** `route-surface.test.ts` 检查 `route-surface.manifest.ts` 中的清单。测试观察 `onRoute` 实际注册的路由，防止后续拆分注册器时遗漏端点而未被发现。清单有意同时记录已纳入和未纳入 OpenAPI 文档的接口范围。任一范围变化都必须在清单差异中明确体现。

第 0 阶段的完成条件是：上述检查在仓库 CI 门禁中全部通过，且清单中的路由或状态写入点没有无法解释的变化。

满足条件后，后续阶段可逐个迁移限界上下文：事件接入、Hub 编排、Finding 验证、报告收敛、角色与运行时快照。`core.ts` 仍是组合根。每个阶段都要为迁移的路径补充特征测试。对于终态和恢复路径，必须先补充特征测试，再改变加锁顺序或副作用执行顺序。

<a name="issue-37-phase-1--job-lifecycle-callers-migrated"></a>

## Issue #37 第 1 阶段：Job 生命周期调用方迁移

第 1 阶段明确了生命周期上下文负责的状态写入边界，没有改变数据库模式、HTTP 接口范围或副作用执行顺序。`dispatcher.ts`、`reaper.ts`、`reconcile.ts` 和 `routes.ts` 中的生命周期路由调用 `domains/job-lifecycle/application.ts` 提供的显式应用方法。需要沿用调用方事务时，SQL 适配器接收调用方的 `postgres` 事务客户端。

Reaper 从多个源状态处理执行超时，reconcile 从多个源状态将资源准备任务重新入队。这两类操作属于调度恢复决策，不是纯策略中的转换边，因此各自保留独立命名的恢复方法。

Canvas 归档或删除、取消 Canvas 上的活跃 Job、撤销运行时镜像均使用批量 `UPDATE ... RETURNING`，只对 CAS 成功的行执行副作用。

第 0 阶段的清单有意保留了 `core.ts` 中的两个直接写入点：`finalizeJob`（`running → succeeded/failed`）和 Verify 优先级清理（`pending → cancelled`）。终态处理与优先级清理仍与 Canvas/Finding/Report 收敛紧密关联。`request_human` 已由 `event-ingestion` 副作用应用层负责。第 1 阶段只是历史里程碑，不能单凭这一阶段判断后续已完成的拆分情况。

完成恢复（`completion-recovery`）领域还负责一项适用范围严格受限的 `pending → cancelled` CAS，仅用于已失效的定向 Hub。该操作要求存在持久化的 root/wake/dedup 绑定，冻结的作用域匹配，且完全没有 Attempt、副作用或启动痕迹。已启动的 Hub 仍由原生命周期责任方管理。

[Job 状态写入清单](../apps/scheduler/src/job-state-write-inventory.test.ts) 明确列出该写入点，生产代码扫描不予豁免。详见 [ADR 0015](architecture/adr/0015-governed-completion-recovery.md)。

<a name="issue-37-completion"></a>

## Issue #37 完成情况

六个执行上下文均已提供显式的应用接口与端口。`event-ingestion` 负责语义副作用，`core.ts` 负责组装 Finding、Hub、运行时快照、共享资产、边和终态服务。

各领域分别注册 HTTP 业务处理函数。顶层 `routes.ts` 只保留共享的身份认证与项目作用域钩子、Gateway 注册和路由注册器组合。

特征测试检查直接写入 Job 状态的代码清单、事件副作用归属、保留事务的门面接口、顶层路由结构、Fastify 路由范围和 OpenAPI 操作范围。PostgreSQL 集成测试覆盖生命周期恢复、事件排序与回滚、事件授权与限流、Hub 引用校验、Verify 返工和收敛恢复。

Scheduler 生产源码中没有用来规避循环依赖的动态 `import()`。

<a name="migration-rules"></a>

## 迁移规则

1. 迁移调用方前，先增加职责单一的应用方法。直接从所属领域模块导入，不在 `core.ts` 中新增转导出。
2. 明确事务由谁管理。领域策略代码必须保持纯粹。操作需要纳入更大的事务时，由调用方向 SQL 适配器传入事务或连接。
3. 每条迁移的终态或恢复路径都必须先补充特征测试，再改变加锁顺序或副作用执行顺序。
4. 不得仅为掩盖循环依赖而引入动态导入。禁止在内部使用 `await import("./...")` 绕过依赖问题。跨上下文调用使用静态导入和上文所述的应用接口与端口适配器。

# 06 运行时视图

> 状态：**as-built**（#741；#767/#775 同步）。描述任务从入口到报告的正常链路，以及越权、超时、取消、重启、未知效果和人工路径。
> 同步日期：2027-01-03

运行时主线由 Scheduler 编排，Hub 和 Agent 均通过有界上下文与 Job-scoped Control 操作参与。四层真相各自独立、不得以制造者文本互相替代：Canvas 为过程与观察真相，Artifact 为结构化内部写入真相，Evidence 为沙箱执行与原始证据真相，Report 为冻结输入后的对外投影。Job 与 Attempt 状态的完整规则见 [Scheduler 限界上下文](../ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md)。

## 普通重启与维护启动（NFR-OPS-001）

[启动流程](../../apps/scheduler/src/index.ts)以首次通过身份检查的数据库阶段区分两条路径。普通重启即使带有升级代次，也在 `active` 下后台准备镜像，失败后按退避策略重试。每轮、每个镜像和网关准备前复核当前身份与阶段。网关准备完成后再次核对数据库，才启动调度等后台服务。`preparing` 候选仍同步校验一次，失败退出，激活前只返回维护健康信息。见[启动期访问范围](09-interface-specs.md#management-api)。

## 镜像扫描与维护排空（FR-IMG-002）

[准入进程](../../apps/image-admission/src/index.ts)在领取事务中锁定暂停设置。暂停后不再领取或安排周期复扫，已领取的扫描仍可续期和结算。每次领取生成独立令牌，长命令执行时由[后台心跳](../../apps/image-admission/src/scan-lease.ts)续期。续期失败时取消扫描命令，记录 `SCAN_LEASE_EXPIRED`，不按镜像检测失败处理。

成功、失败和退休路径都在事务内核对平台代次、扫描状态、令牌和到期时间。写入版本后再用数据库当前时间复核租约，过期则整笔回滚。领取和安排复扫前按扫描 ID 顺序回收失效记录，跳过被锁行，留待下一轮处理。回收后若版本仍为 `scanning` 且没有排队或在途扫描，则退回 `quarantined` 并保留原原因，供官方目录同步重新安排准入。租约过期不触发普通扫描失败的退避，也不吊销镜像信任。

## 正常链路

```mermaid
sequenceDiagram
    actor U as 用户/Web/API
    participant C as Canvas/Task
    participant H as Hub
    participant S as Scheduler
    participant J as Job/Attempt
    participant K as Job Control
    participant A as Agent/Control
    participant V as Verify
    participant R as Research
    participant P as Report

    U->>S: 创建项目任务（管理认证、项目 scope）
    S->>C: 创建 root/Intent 和过程索引
    S->>J: 创建 hub_reason Job，冻结候选配置
    S->>H: claim、Hub 读取有界图投影
    H->>S: submit_hub_decision（完成或受限 intents）
    S->>J: 为 intent 创建 Job，claim 并创建 Attempt
    S->>J: provisioning：校验镜像、网络、凭据、设备和预算
    S->>J: 记录 effect_pending，创建/绑定沙箱并 settling
    J->>A: 激活 capability token，开始 Agent 运行
    A->>S: graph_query + discovery 或 Control operation（Plan v2/Result）
    S->>K: 入口校验后在事务内再次校验 scope、引用、版本、预算、状态和幂等
    S->>C: 写事件、Canvas 投影、Artifact/Finding
    S->>V: 依据 Fact/Evidence 执行 Verify round
    V-->>S: mark_job_done verdict=confirmed/refuted/rework/needs_human
    S->>R: 对冻结 Finding 输入执行语义研究
    R-->>S: cluster/canonical/relative priority 或显式失败
    S->>P: 依据冻结输入生成版本化 Task/Finding Report
    P-->>U: 报告投影、证据索引和审计状态
```

端到端执行按以下受治理阶段推进：

- **入口与 Hub 编排**：任务入口创建 Canvas 根与 Hub Job。Hub 不直接写入 Job 终态，而是提交经引用和预算校验的意图。
- **领取与执行**：Dispatcher 按冻结快照领取 Job、创建唯一 active Attempt、登记 provisioning/agent 外部效果，并在 Agent 结束后由 Scheduler 收敛终态。
- **Control 校验与事务提交**：所有 Control operation 先由 [`executor-real.ts`](../../apps/scheduler/src/executor-real.ts) 和 Control registry 完成入口校验；只读 discovery 返回有界投影，不进入 event-ingestion 语义事件事务。改变语义或外部效果的 operation 由 event-ingestion 在持久化事务内锁 Job 并复验角色、scope、引用、状态与协议，非法输入回滚该事务全部副作用。
- **事件存储与身份（#2054）**：[入库入口](../../apps/scheduler/src/domains/event-ingestion/application.ts)先检查整包，拒绝含 `U+0000` 的对象键和 `plan` 字符串值，再执行 Plan 预检和画布查询。去重、回执摘要与预付额度仍按原始载荷核对。[Hub 与人工请求预检](../../apps/scheduler/src/core.ts)和入库采用相同的[存储规则](../../apps/scheduler/src/domains/event-ingestion/pg-text-safety.ts)：空字符通常写作字面 `\0`。若扩写超过字段字符或 UTF-8 字节上限，仅该字段的空字符改用等宽 `?`，不截断正文。事件行和[语义副作用](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)共享存储副本。
- **空字符拒绝**：预检、画布查询和事务写入遇到 PostgreSQL 空字符拒绝时，[Control](../../apps/scheduler/src/executor-real.ts)返回可修正的 `422 invalid_payload`。[错误分类](../../apps/scheduler/src/pg-input-error.ts)有界检查嵌套异常，排除明确的非空字符编码错误、端口号和耗时。[调度器](../../apps/scheduler/src/dispatcher.ts)保留凭据拒绝、平台完成阻塞、上下文超限和流截断的分类，其余空字符拒绝记为 `event_payload_control_characters`，不回显数据库原文。
- **Plan v2 与派发**：Plan v1 历史记录仅只读，`submit_plan` / `submit_plan_result` 的新写入和执行只接纳 v2。授权用户以 Canvas `plan_objective.expected_revision` 做目标 CAS，无持久化目标时 Hub 也可按内核派生的 `scheduler_default` 默认预算自主启用；模型以 `execution_route` 做路线 CAS；Scheduler 在同一事件事务内复用既有 Hub Intent materializer 计算 ready task、校验完整路线并创建普通 Worker Job，不建立第二队列或执行通道。
- **Artifact、Verify、Research 与 Report**：`emit_fact` / `emit_finding` 的 side-effects 调用 Artifact 持久化后再绑定 Canvas Fact/Finding，来源操作与绑定关系由 [`side-effects.ts`](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts) 保存。Verify 只消费 Fact、Artifact、Evidence 和独立 Evaluation；Research 只写语义聚类与相对优先级结果；Report 只把冻结输入投影给用户。

### 创建入口的完整运行冻结（#943 / #948）

- **任务与设备原子创建（#1211）**：任务创建将画布、根节点、冻结目标和首个 Job 放在现有 `createJob` 的同一事务中，沿用有界数据库冲突重试。设备准入或快照冻结失败时回滚完整创建；提交后的统计与 Provider 模型审计继续由公共入口处理。正常 HTTP 与拒绝后记录完整性回归接入既有 device-lease 工作流。
- **统一运行配置冻结**：task retry、自动 Hub、Verify、人工补证及 Task/Finding Report 均接入 [`job-runtime-freeze.ts`](../../apps/scheduler/src/job-runtime-freeze.ts)，与普通创建共用 runtime knobs、OM quota、profile 与 launch 的冻结规则，Job `timeout` 列取同一冻结值。retry 在原 dispatcher-advisory / Canvas 事务内、清理旧画布之前完成冻结，冻结或后续插入失败时保留旧任务。
- **Hub Intent 与 PlanTask 冻结**：Hub 普通 Intent 与 PlanTask 共用 `prepareHubIntent` 的只读 runtime freeze，Control Intent 预检与最终 ingestion 均执行；最终事务在 pending Job 公开前冻结 runtime knobs、OM 配额、profile 与 launch，并保留原 audit timeout、parent/finding/payload/priority 和图身份。shared assets 仅由既有 materializer 记录一次；冻结或图写入失败回滚整次 ingestion。
- **设备要求冻结（#1133）**：自动 Hub worker intent 与人工 Finding 补证入口在冻结网络策略后、冻结运行配置前统一调用设备要求冻结。显式 adb/hdc 要求重核项目 opt-in、已配置 rig、已启用 transport、独占及出网授权，写入 Job snapshot 后由既有设备租约入口再次授权并发放短期 grant。无显式设备要求的目标继续远端路径；镜像缺少 SDK 或固件不用于推断设备能力。人工无定论事务、CAS 和审计见[接口边界](09-interface-specs.md#人工结束技术验证1133)。
- **缺损快照的显式恢复（#943）**：普通 mint/resume 拒绝缺损冻结字段，不回退最新配置。真实 Dispatcher 在 runtime I/O 前记录可核验的 kernel preflight no-start 回执；显式 `rerun-current` 按 `Canvas → Job → 全部 Attempts` 加锁，核对完整预算回执或严格的执行前证明/完整空历史，并以原策略与新配置的交集准入。全部效果、预算/期限及授权门通过后才保存策略回执、撤销旧 grant 并入队；原 Attempt 与用量不重写，无证明或未知效果继续拒绝。详见[可信显式恢复](../AGENT_REPAIR_LIFECYCLE.md#缺损快照的可信显式恢复943)（工程验收以最终 SHA 的 GitHub Actions 为准）。

### 任务契约与目标授权派发门（#767）

显式契约在创建前校验，必要条件阻塞返回 409 且不创建任务；通过后规范化并保存到 Canvas 与新 Job 冻结快照。契约自声明不构成当前授权。当契约请求写目标或声明需要可验证目标身份时，Scheduler 只调用宿主配置的 `deepsonar.target-authorization/v1` 只读 authority：

- 请求绑定当前项目、`reference-http/v1` 目标、认证主体、tenant/role/resource、精确动作链、必需前置条件、原始内容 SHA、规范化契约 SHA、派生 revision 与 authority freshness；
- 响应必须逐项复述并 allow 全部动作、满足全部前置条件，且返回有效 authority revision 与 expiry；
- secret、URL、authority ID 与动作链均来自宿主配置，不来自任务、Canvas、Job 或模型。

判定通过后只生成 secret-free snapshot，并在创建 Job 的同一事务中向 Scheduler-owned `audit_logs` 写入 `task.target_authorization` grant：

- Dispatcher 在 sandbox provisioning 前按冻结 revision 重新核验；`resume-frozen` / `rerun-current` 在中断 Attempt、撤销 grant 或转回 pending 前复核；
- child/system follow-on Job 只能从该审计账本继承与权威 Canvas 内容/契约一致的 grant，Canvas metadata 不能替代 host grant；
- 配置漂移、缺失或变更 grant、撤权、过期，以及身份/目标/动作/前置条件/binding 不匹配均 fail closed；不可重试的 `target_authorization_grant_invalid` 不创建 sandbox、不重放目标动作。

Hub/Report follow-on admission 在 savepoint 内处理该拒绝：回滚本批新 Job，保留前驱已写入的 terminal result，并把 Canvas convergence 持久暂停；Plan v2 依赖 admission 使用同一错误持久停止，不撤销前驱已证明输出。若契约不能安全表达写入目标，不自动降级为只读，由创建者重新下发明确的较窄目标。详细协议见[目标授权专题](../TARGET_AUTHORIZATION.md)和 [ADR-0011](adr/0011-trusted-target-authorization.md)。

### 目标约束、结果评审与程序规则（#767）

- **约束传播与候选准入**：所有已有契约执行统一的基本完整性检查与整契约摘要绑定，冻结与压缩保留约束段。先持久观察 Fact/Artifact，再对研究候选逐判据检查；至少一项验收贡献不等于整体完成，赏金追加规则筛选也不替代独立资格。候选继续走既有技术 Verify，`unknown` 或不符即拒绝 Finding，拒绝不会自动保存未提交观察。详见[通用标准与研究候选](../TASK_OUTCOME_ADMISSION.md)。
- **Plan 接纳持久化**：Plan 接纳采用「事务外 preflight → Canvas/Job 锁内本地 prepare 与持久回执 → 原 Attempt commit」，最终事件经既有 ingestion 结算。缓存或 handler 丢失时仅可重读原响应，不启动新执行。详见[持久化边界](../PLAN_BOUNDED_INTENT_DESIGN.md#持久化与原子性)。
- **目标结果与 Plan 显式关联**：Task result 通过 `emit_fact` 写入版本 Artifact；`delivery` / `negative_result` 可由隔离来源 Job 评审，`blocked` / `not_executed` 仅留缺口。报告重核最新来源、实际字节与完整评价集合。Plan 可选关联由操作员显式选择任务判据，接纳后失效仍阻止最终完成，持久接纳不是执行结算。详见[结果评审](../TASK_RESULT_REVIEW.md)、[Plan 关联](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)及[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。
- **程序规则附加评审与补证投影**：程序规则附加评审复用普通 `goal_review` Job 与既有 Artifact/Evidence，不增加执行通道；仅适用于 supplied bounty Finding，`program_rule:<ruleid>` 与通用目标 criteria 分开，报告按同 Finding 与整契约重核完整规则评价集合，失效、冲突或预算不足均不得提升。Plan 的 `supplementation_execution` 从已提交 continue 决策及完整 child/Intent/Attempt 关联重建一次补证生命周期，接纳回执不算执行，后续 Hub 不算补证 child。详见[目标评审](../TASK_GOAL_REVIEW.md)、[Plan 执行投影](../PLAN_GAP_PROJECTION.md#一次补证的执行投影)及[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

### Plan v2 执行（#775 C / #1589）

没有持久化 `plan_objective`、活动 Plan basis 或历史显式 Plan owner 的普通 Hub 任务，由 Hub 按任务复杂度自主决定编排方式：简单任务继续沿普通 `submit_hub_decision` 路径推进，未启用 Plan 不构成人工阻塞；多阶段依赖任务可只读查询 `graph_query(kind=plan_objective)` 获取内核按项目规则派生的默认目标（`origin=scheduler_default`、`require_operator_attestation=false`）并通过 `submit_plan` 原子落库与派发。已有持久化目标或活动 Plan 上下文在活动期间继续 fail closed，适用范围见 [Plan 专题](../PLAN_GAP_PROJECTION.md#job-scoped-objective-读取与首个-hub-submit)与 [ADR 0030](adr/0030-plan-v2-autonomous-dag-and-attestation-gate.md)。

本节「执行完成」专指 `plan_execution.stop_reason=complete` 和 objective `status=completed` 的工程投影，表示依赖输出条件已满足，不单独授予任务语义完成。当 `require_operator_attestation=true` 时，后续 Hub/Report 仍由 `criteriaAuthorizeCompletion` 和当前来源重验阻断未获操作员正向授权的收敛；当 `require_operator_attestation=false` 时，DAG 完成后 Hub 可恢复常规 `submit_hub_decision` 响应 Verify 补证或提交 `complete`，仍受既有 Verify、活跃工作与未结算效果硬门约束。

- **目标与路线 CAS**：授权用户通过 `POST /projects/{id}/tasks` 或 `PATCH /tasks/{canvasId}` 提交 `plan_objective.expected_revision` CAS（含可选 `require_operator_attestation`，默认 `true`），也可接管 `scheduler_default` 目标升级为 `origin=user`。Scheduler 在 Canvas 行锁内保存目标 ID/revision、`origin`、`require_operator_attestation`、完整 CompletionPolicy、生命周期预算、输入 SHA 与状态。模型只能提交与当前目标逐字节恒等的 v2 Plan，`submit_plan` 必须带 `execution_route` CAS，校验目标 revision、路线 revision、Plan SHA 及已派发 task 字节身份。
- **预算与事件水位去重**：用户目标修订、路线重提或新 `Idempotency-Key` 均不重置已消耗的 lifetime task/round/no-progress 预算，也不让旧目标 Job/Attempt 输出成为新目标依赖。已消费的 continue 结果以同 owner/Canvas/项目及 Plan 身份的持久 semantic event 水位去重，活动/ready 工作延后评估；相同事件在回调与进程重建中不重计，新事件即使正文相同仍可计入下一轮，缺失或不一致来源 fail closed。详见 [Plan 专题](../PLAN_GAP_PROJECTION.md#多轮推进重启与停止)。
- **预检复用（#1997 / #2106）**：`submit_plan` 在事务外准备首个任务前记录[依赖水印](../../apps/scheduler/src/domains/event-ingestion/plan-preflight.ts)。写事务仍执行目标、路线、预算、来源和未结算效果检查。复用前核对画布、Hub、最新目标授权、全局与项目规则、角色及文件、镜像及通道、Skill 源、凭据与负载、Finding、共享资产和可见知识目录。写事务以只读查询核对水印，按 `READ COMMITTED` 读取复核语句开始前已提交的变更，不额外锁定项目行或全局配置表。预检身份、画布、Hub 或水印不符时，丢弃整批预检结果，按当前配置重新准入，不沿用旧模型或候选账号限制。版本一致时，每次写事务尝试都在水印查询后复查已选账号与上游模型的进程内冷却状态。仅无关账号或其他模型冷却时仍复用原快照。仅因所选模型冷却而整批重算时，替代账号必须来自原同模型池，保留原模型、CLI、协议与路由，并通过当前容量和授权检查。写入每个 Worker 前再次核对冷却，拒绝时整批回滚。
- **统一准入与物化**：Scheduler 先对完整路线做 Hub Intent admission，再在同一 event-ingestion 事务中调用现有 Hub Intent materializer。任一延迟 task 越权或快照、镜像、CLI、Provider、model、Finding、Verify、网络、共享资产检查失败，整条提案拒绝且不留部分 child Job。Plan v2 不设专属队列或第二执行通道。
- **依赖释放条件**：`depends_on` 仅在前置 Job 与最新 Attempt 成功、当前目标 revision/task SHA 匹配、submitted 且未 superseded 的 Artifact/Finding/Fact 有效，且 Artifact 与对应 semantic event 的严格 `plan.output` 绑定覆盖全部 `expected_outputs` 时才释放。每项输出还须经当前 Attempt 留存 Evidence 的路径、finalized manifest、长度与 SHA 校验；这仅是工程留存关联，不是语义完成 authority，单独的 done、PlanResult 或 Artifact 绑定不能释放依赖。
- **停止与收敛**：Scheduler 将取消、超时、失败、缺失输出、无进展、预算耗尽与 unknown external effect 持久写入停止状态，未知效果 fail closed。普通 Hub 的自动、idle 与非人工 force 唤醒在 Canvas 锁内检查当前 objective，`status=stopped` 时不创建后继 Hub、不改写停止原因或累计预算；显式人工与受治理 completion recovery 仍走原准入，不自动关闭已接受的人工等待。
- **完成门与授权失效**：`require_operator_attestation=true` 时，只有当前目标全部 task 输出齐全且通过完整、当前、正向、操作员授权的必要判据及既有 Verify/Report/Task 完成门，才能收敛为 complete；`require_operator_attestation=false` 时，全部 task 留存输出齐全后不再要求手动 `operator_attestation`，仍须通过既有 Verify/Report/Task 硬门；`PlanResult.complete` 只是模型提案。target authorization grant 在后置 Hub/Report admission 失效时，savepoint 回滚该批新 Job、保留前驱 terminal result 并暂停 Canvas；Plan 依赖 admission 使用同一 `target_authorization_grant_invalid` 持久停止，不撤销前驱已证明输出。

实现入口位于 [`plan.ts`](../../packages/shared-types/src/plan.ts)、[`objective.ts`](../../apps/scheduler/src/domains/plan-protocol/objective.ts)、[`execution.ts`](../../apps/scheduler/src/domains/plan-protocol/execution.ts)、[`execution-output.ts`](../../apps/scheduler/src/domains/plan-protocol/execution-output.ts) 与 [`side-effects.ts`](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)。

离线/隔离 PostgreSQL 夹具覆盖 CAS、依赖、留存字节、停止与历史拒绝；v2 replay 分项结果与 dirty provenance 限制见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)（不视作 `5619154f` 精确最终验收，也不是 17 个独立测试），不等同于真实模型、生产部署或独立人工质量集验收。

2026-10-31 的 terminal/bootstrap 回归已验证 `finalizeJob` core 终态事务将 Job/model token、Control token、audit 与终态收口原子提交，终态后实际 HTTP 请求返回 401，`gateway-token-revocation.ts` 复用调用方 Job 锁且不吞撤销失败（仅覆盖该路径，不推断所有 drain/Reaper 清理路径）。schema rebuild/restore 夹具证据同见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

#### Plan v1 历史只读边界（#775 B / v1）

- **单步决策（#775 B 历史只读）**：既有 Hub Intent 可携带 `plan_basis` 绑定当前 Plan、任务输入、证据与事件 revision；`graph_query(plan_gap)` 保存有界已读证明，补证沿既有 Intent → Job/Attempt/Evidence 路径执行，完成须经全部判据当前正向操作员授权。持久接纳回执只用于恢复原响应，不启动新执行。历史 v1 Plan/Result 仅供审计与投影读取，新 Control 写入不再以 v1 为执行输入。详见 [Plan 范围](../PLAN_GAP_PROJECTION.md#b既有-intent-上的一次补证)。
- **未派发路线修订（#775 v1 历史）**：v1 路线修订仅作不可变历史记录读取，当前路线修改统一使用上文 v2 `execution_route` CAS。历史事件、快照与回执不改写，未知效果、待结算回执或失效目标不能借旧协议恢复执行。详见[路线生命周期](../PLAN_GAP_PROJECTION.md#未派发路线修订)。

### 有界读取和语义事件

真实执行器按 `hub`、`agent`、`verify`、`report` scope 构造各自的服务端图快照：全部角色（`hub`、`role`、`audit`、`verify`、`report`、`goal_dispatcher`）统一采用静态协议/控制引导置顶、动态画布 YAML/触发上下文/续接输入置底的前缀稳定拼装（[`prompt-prefix-stability.ts`](../../apps/scheduler/src/prompt-prefix-stability.ts)、[`role-prompt-prefix.ts`](../../apps/scheduler/src/role-prompt-prefix.ts)），`hub` 与 `agent` 作用域同步投影活跃 `workspace_snapshots` 与 `coverage_frontier` 只读摘要（`verify` 与 `report` 作用域零查询短路，`review` 独立复核角色经 `assertWorkspaceSnapshotAllowedForRole` 严格过滤不可见快照且 [`canvas-updates.ts`](../../apps/scheduler/src/canvas-updates.ts) 排除 `review`/`verify`/`system` 接收 maker `finding` 广播以守护盲审边界，见 [`graph-context-projections.ts`](../../apps/scheduler/src/graph-context-projections.ts)），并要求在增量到达后调用 `graph_query(overview)` 或携带已知 `canvas_revision` 调用 `graph_query(delta)` 只读增量新息；Worker/Verify/Report 使用各自的任务快照与证据输入。初始 L0/overview 仅提供有界 handle；`graph_query(kind=plan_objective)` 为独立的 Job-scoped 纯只读读取，返回 `items[0]` 持久化 objective tuple 或无持久化目标时的内核确定性派生默认 tuple（损坏键与历史 v1 仍拒绝），不提供 selectors、cross-scope 或 wholeGraph，预算或 input hash 不满足时明确失败且不写入部分 Plan 读取证明。单任务按轮次输入上下文增长与缓存命中趋势由既有 Gateway `job_usage_ledger` 只读聚合（[`context-cache-trend.ts`](../../apps/scheduler/src/domains/dashboard/context-cache-trend.ts)），不新建第二套账本。

所有 `graph_query` 均受 kind、引用、脱敏和单次投影硬上限约束；累计字节/调用额度默认不限，仅在显式配置正整数时生效：

- 完整响应（含引用与元数据）超过 [graph-query.ts](../../apps/scheduler/src/graph-query.ts) 的单次响应硬上限时先拒绝，不写入计数、引用或 Plan 读取证明；
- 已接受响应按最终序列化字节计数，反馈剩余字节可保守少报几个字节以避免自引用计数，证据预览不授权被截断的 Fact 引用；
- 单次响应上限不限制跨成功查询累积的已见引用集合，也不约束完整 Canvas 加载内存；返回投影记录本轮可见引用，禁止凭猜测提交节点 ID；
- **语义事件边界**：语义事件必须通过 shared Zod schema、入口 handler 和 event-ingestion 事务三层校验；CLI 文本、伪造工具调用、Shell 控制文件与管理 API 猜测均不构成事件。实现入口见 [`executor-real.ts`](../../apps/scheduler/src/executor-real.ts) 和 [`graph-query.ts`](../../apps/scheduler/src/graph-query.ts)。
- **Hub 跨轮双模式续接与增量复用（#1629）**：人工消息唤醒新 Hub 时可选择全新干净轮次（`hub_mode=fresh`）或续接同画布指定终态历史 Hub（`hub_mode=resume` + `resume_from_job_id`，`scope=selected_hub_only`）；未显式指定 `hub_mode=fresh` 或历史 `resume_from_job_id` 的默认 `human_message`（`hub_mode=auto`）及同画布常规自动/人工唤醒 Hub 轮次（触发集合见 [`AUTO_HUB_RESUME_ELIGIBLE_TRIGGERS`](../../apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts)，含 `canvas_idle`、`graph_progress`、`verify_rework`、`verify_failed`、`confirmed_finding`、`risk_acceptance_followup`、`report_gate_failed`、`human_comment`、`hub_finding`、`manual_resume`、`manual_run_hub_now`、`resume_session`，排除首次 `user_task`、`task_start`、`completion_recovery`、`hub_mode=fresh`、`disable_auto_resume=true` 与 `context_window_compact_retry`）在 CLI 与规范化模型（[`normalizeHubResumeModel`](../../apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts)）匹配且来源终态 Hub 满足安全门禁（[`evaluateHubResumeSourceSafety`](../../apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts)：无 `effect_pending`/`unknown` 未决效果、未被取消或强停、未发生令牌异常吊销或工具/出网权限收窄且画布/项目仍活跃）时自动复用最近成功历史 Hub（`scope=same_canvas_auto`），并在动态尾段携带历史 `canvas_revision` 引导优先调用 `graph_query(kind="delta")` 只读两轮间增量变化，同时经 `persistHubResumeEvidence` 将无密钥续接观测元数据写入 `runtime_evidence.hub_resume`、同步追加有界续接段至 `dispatched_prompt` 并累计 `deepsonar_hub_resume_total` 指标。不保活旧容器，也不原地修改历史终态 Job / Attempt / Evidence；新容器创建独立执行身份，人工消息导入范围严格限定于所选历史 Hub 自身记录（默认绝不混入同画布其他成员私聊或其他历史轮次消息）。符合 `projectNativeHumanSession` 边界的 Pi 历史归档（支持 CRLF/空行、`reasoning` 推理块剥离、仅脱敏消息正文与工具参数而不破坏结构字段）优先经 `spec.humanSession` 做受限原生对话导入（`restricted_native`），DSH 及含压缩/OM/超限的历史 Hub 自动降级为结构化对话摘录（`structured_excerpt`），并强制声明所有决策与 `from` 引用以本轮最新画布 YAML / `graph_query` 为准；同会话上下文压缩续跑决策（[`context-window-exceeded.ts`](../../apps/scheduler/src/context-window-exceeded.ts)）存在未决外部效果时严禁自动续跑。多条待证 Finding 的 `waiting_evidence` 轮次支持受单批硬上限约束的批量并发补证调度（上限见 [`MAX_WAITING_EVIDENCE_BATCH_SIZE`](../../apps/scheduler/src/domains/hub-orchestration/waiting-evidence-batch.ts)），仍强制每条 intent 单 Finding 单角色（仅 `review` / `test`）、独立 `job_id` 与严格盲审边界。实现见 [`hub-session-resume.ts`](../../apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts) 与 [`waiting-evidence-batch.ts`](../../apps/scheduler/src/domains/hub-orchestration/waiting-evidence-batch.ts)。

平台暂停领取的排空判定同时检查在途 Job 与所有 Attempt（含已终结 Attempt）的 `effect_pending` / `unknown` 外部效果；Attempt 结束不等于效果已结算，全部结算前保持 `pausing`（FR-JOB-004 / FR-JOB-006 / FR-JOB-010）。

### 报告引用的接纳与结算（#1649）

报告作业先解析资产快照，再将可申报来源写入精确的报告输入。冻结输入和挂载清单分别用于辨认交付版本与作业实际可用的文件。只把两者与作业快照一致的版本交给[引用校验](../../apps/scheduler/src/report-citations.ts)。

1. [完成回执](../../apps/scheduler/src/domains/event-ingestion/completion-receipt.ts)在准备前校验 `mark_job_done.report_citations`。错版、重复、来源或摘要不符时拒绝本次提案，按 RepairFeedback 在同一会话用新键和新修订号纠正。传输重试仍使用原键与原载荷。
2. 回执接纳后，运行时把原结构传到 [done 事件结算](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)。Scheduler 在结算事务中重新核对来源。平台冻结数据不一致时停止定稿，不让作业改猜版本。
3. [定稿逻辑](../../apps/scheduler/src/report.ts)只为保留的区块生成引用区并登记同一批版本。目录更新、作业清单替换和后续查阅均不改变这批记录。清空任务时，报告所属的引用随报告一起删除。

## 调度、配额与领取

配额如何继承、何时暂停领取，见[调度配额](#默认不限的调度配额1123)。

### 多 Worker 槽位与远端网关（IR-003 / #2036）

Docker 执行面在每次领取事务中读取可派节点和未取得租约的在途任务。先按冻结快照核算共享资产卷、工作区快照和网络策略；有画布的出网任务还要检查项目审计策略。创建时以实际卷、网络策略和审计标记复核。Kubernetes 不走 Worker 池。

- [节点准入](../../apps/scheduler/src/domains/worker-nodes/placement.ts)分三类：断网且无挂载可用任意节点；标准受限或出网任务可用获准的网关节点或本机；带卷、需要向审计侧车交付配置或非标准网络策略的任务只用本机。优先用刚好满足要求的节点，同类按上次派发时间轮转。
- [领取](../../apps/scheduler/src/dispatch-worker-capacity.ts)先按同一顺序为尚无租约的已领取或准备中任务扣位。候选任务无匹配槽位时登记容量唤醒，继续扫描当前页；跨页沿用持久公平游标。不领取就不新建 Attempt，人工续做与修复任务也不进入重试或终态。
- [预留](../../apps/scheduler/src/domains/worker-nodes/registry.ts)锁节点后复读实际租约。仅本进程可驱逐的空闲预热容器能腾位；补池、移交与销毁中的容器仍占位。预热命中时复核原宿主、容量和网关地址。过期、失活或复核失败时，先等待销毁和租约释放，再尝试冷创建。冷创建缺槽时，Worker 平面只驱逐目标能力档中最老的空闲容器；候选为空或已离开空闲池时停止驱逐，返回无容量。仅未提供候选过滤的客户端按全池顺序驱逐。业务冷创建取得槽位后才异步补池；直接取用未命中时仍触发补池。满池换桶也只从允许的其他桶候选中驱逐最老容器，没有匹配则跳过本次补池。撤权或失联的宿主不能交付新任务。实际出站前仍可能因并发停派或容量变化而拒绝，沿用原有未启动证明与人工边界，不重放未知效果。

### 普通任务领取与恢复（#1180）

项目任务队列的资格、占位、推进、对账与重试依赖已全部删除；创建及待运行任务统一经原 Dispatcher claim、全局/项目/Provider/凭据/模型/CLI 并发与 provisioning 门控制。多任务在额度内并发执行、上限外等待、额度释放后继续；统一锁、租约与唯一归属防止多 Scheduler 超发或重复领取。定时、任务暂停/取消、归档、重试与报告治理保持原语义，未知效果不重放。升级停止意图与旧库夹具见[删除专题](../PROJECT_TASK_QUEUE.md#升级安全)（工程验收以最终 SHA 的 GitHub Actions 为准）。

- **显式授权的并行增派唤醒 Hub（#1629）**：普通自动收敛与未显式授权并行增派的普通人工消息 `hub_reason` 均严格遵守 `canvas_busy`（活跃 Worker）与 `waiting_human` 门禁，确保普通提问或留言不会隐式启动并行执行、变更计划或扩大授权。仅当人类在 `POST /canvases/:id/messages` 显式传入 `target: { kind: "hub", parallel_dispatch: true }`（记入 `canvas.human_message.create` 审计、写入 `jobs.payload_json` 与 `canvas_nodes.body_json`，并纳入 `message_id` 幂等冲突核验，UI 开关默认关闭且单次生效）时，目标待调度 `hub_reason` 才豁免 `canvas_busy` 并经 `pg_notify('deepsonar_jobs')` 立即触发认领，以便在活跃 Worker 运行期间并行增派新探索/测试方向。任何 Hub 均不得绕过 `activeHub`（同一画布最多 1 个活跃 Hub，含 Hub 自身 `waiting_human`）、`waiting_human`（画布任意角色存在待回复人工请求）、`pendingHubOlder`、终态 `root_finished`、活跃工作期间禁止 `complete`（`evaluateAnalysisCompleteGate`）、Plan v2 路线约束及 `expected_revision` CAS。执行器向该轮并行增派 Hub 注入当前活跃 Worker 概况；仅当该轮携带显式并行增派授权、画布仍有其他活跃工作或活动 Plan 且至少 1 条人工消息已显式 `ack_human_message` 时，Hub 允许不调用 `submit_hub_decision` 直接 `mark_job_done` 结束本轮（画布无其他活跃工作或普通 Hub 轮次仍强制走常规收敛决策，避免 `idleWake` 自循环）。实现见 [`human-message-hub.ts`](../../apps/scheduler/src/domains/hub-orchestration/human-message-hub.ts)、[`dispatcher.ts`](../../apps/scheduler/src/dispatcher.ts) 与 [`executor-real.ts`](../../apps/scheduler/src/executor-real.ts)。

### 持久跨项目公平领取（#1118）

Scheduler 在现有 claim advisory 锁内，先按项目 `dispatch_last_served` 与项目 ID 选择项目，再按项目内 `priority` 降序、`created_at` 与 Job ID 升序选择候选。成功 claim 与项目服务序号更新在同一事务提交，序号来自 `global_settings` 的单调计数器，供多 Scheduler 与重启共享。资格拒绝不计入服务，项目内高优先级不能持续压制其他合格项目。

- **有界分页与游标推进**：每个 tick 最多访问 32 个项目，每次最多读取 64 个 pending Job。`global_settings` 保存项目扫描位置，`projects` 保存项目内 keyset 位置，分页跨 tick 与进程持续推进。扫描项目行遇锁时同样推进全局扫描位置并保留延后唤醒；成功领取后重新从最久未服务项目比较，未成功项目在当前 tick 内跳过。
- **页内顺序与条件性活性**：下一轮续扫未完成页并在页尾回绕，资格变化时重新核验。前页任务在扫描期间恢复资格或新增高优先级任务时，先完成当前页，待回绕或成功领取重置游标后再考虑前缀，以保证有限页持续推进。在有限项目持续合格、席位持续释放且行锁最终可用时，所有项目均可获得服务（条件性活性，不构成吞吐或等待时间 SLA）。
- **锁序与回归**：锁序沿用 `claim advisory → Canvas → Project → budget root → Job → Attempt`。`Project` 以 `SKIP LOCKED` 获写锁后重核 active，取消、暂停、图资格、账号、CLI、预算 owner、lease 与 provision 门保持权威。每个事务最多领取一个 Job，提交并释放锁后再扫描下一项目；扫描只读身份提示，不提前占轮次，无新增配置、管理 API 或 Web 操作。真实 PostgreSQL 回归接入 `pnpm ci:integration:dispatch-limits`（由 `gate-db-core` 调用），覆盖五项目两席位补充高优先级、项目内优先级、513 个无资格候选后领取、37 项目跨 tick 扫描、资格变化、独立进程重启与并发正常 claim，工程验收以最终 SHA 的 GitHub Actions 为准。

### 行锁竞争后的认领唤醒

定时开工按「有待执行 Job 的活动画布」读取最早开始时间，Dispatcher 只为最近的未来时刻挂表。收到已到期通知时立即检查待执行队列并保留其他任务定时器；定时器触发后仍走正常认领入口重核任务资格。通知断线或读取中断时，定时从持久记录重建，不依赖进程内残留状态。

Dispatcher 的有界候选页先读身份，再以 `SKIP LOCKED` 获取 Canvas/Job 行锁。锁定复读结果少于选中候选时，既有 [schedule-wake](../../apps/scheduler/src/schedule-wake.ts) 登记一个可合并的延后认领唤醒；下一轮仍完整复读与核验，不凭旧身份授予执行资格。重试延迟以代码为准，不新增用户设置。

该唤醒仅由一次未完整取得候选的认领扫描触发，后续仍遇竞争才续约，不开启全局轮询；与未来任务/知识定时器独立，数据库刷新不会误清理，Dispatcher 停止时一并清理。暂停、配额、队列、图阶段、未知效果边界及 #1118 多项目公平性策略均不变。

NFR-REL-001 的 PostgreSQL 回归分别持有 Canvas 与 Job 行锁，验证其他画布仍可认领、解锁且无通知时自动重试；单测覆盖合并、停止及无竞争时不自循环。红测提交 `eacab795` 的 [Actions](https://github.com/SummerSec/DeepSonar/actions/runs/44492076844/job/135450035484) 确认旧实现 Canvas 解锁断言失败（历史 run `44479265231` 缺少逐轮锁快照，不能据此断言当次持锁者，历史触发时序未证实）。API 冒烟失败时额外记录只读连接/等待/阻塞者摘要与平台认领暂停状态，不输出连接凭据或 SQL 业务内容。

### 默认不限的调度配额（#1123）

- **全局与项目并发配置**：三项全局规则 `maxGlobalJobs`、`maxJobsPerProject`、`maxConcurrentProvisioning` 接受 `null`（不限）或 `1–1000` 整数，拒绝 `0`。仅缺少持久键时读取显式环境变量：其中 `maxGlobalJobs` 与 `maxJobsPerProject` 缺省或空白环境变量即为 `null`（不限）；`maxConcurrentProvisioning` 缺省或空白环境变量默认 `2`（未落库覆盖的旧部署升级后同样按 `2` 生效；显式写入数据库 `null` 或 `PROVISION_CONCURRENCY=unlimited` 维持不限），用于避免大批 Job 并发冷启动同时冲击 OpenSandbox 与 Docker 宿主。已存数字与显式环境变量数字保留；非法显式值阻止启动或领取，升级预检报告字段名。
- **继承与生效边界**：项目 `maxConcurrentJobs=null` 清除覆盖并继承全局（全局也不限时项目不限），`0` 暂停该项目后续领取；有限项目配额仍与有限全局上限取最小值。全局不限仅解除对应闸门，Canvas、暂停、图资格、Provider、账号、模型、CLI、lease、镜像与 provision 准入继续核验。计数口径仍为 `claimed` / `provisioning` / `running`，改配额不终止在途任务；仅内部剩余槽计算使用 `Infinity`，数据库与 JSON API 使用 `null`。
- **设置页交互**：设置页全局配额独立保存并仅提交用户修改的字段，输入来自已存值、生效值单独读取，避免把环境变量或硬上限推导值固化为覆盖；清空保存写 `null`（其中 `maxConcurrentProvisioning` 仅在未落库覆盖且当前生效非 `null` 时展示「默认 N」占位，已存显式 `null`、环境变量 `unlimited` 或用户清空编辑时均展示「不限」，与「当前生效」保持一致），非法输入报错并禁用保存，项目设置与列表将 `null` 展示为「不限」。回归接入 `dispatch-limits`、升级预检、配置子进程与 Web DOM 测试，工程验收以最终 SHA 的 GitHub Actions 为准。
- **OpenSandbox 创建熔断与管理探测（#1119 / #1046）**：[创建故障与管理探测](../OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046)将服务故障计数与重放准入分离。真实 create 阶段 5xx 和目录创建 500 计入进程内熔断，未知效果仍拒绝重放；Scheduler 以带 `OPEN-SANDBOX-API-KEY` 的只读 List 探测管理面，List 成功与实际创建成功分别观测。
- **管理面故障（#2236）**：[探针](../../apps/scheduler/src/opensandbox-health.ts)合并并发检查，短暂缓存结果。List 的请求、读响应和退避共用截止时间。只重试连接与服务端临时错误；退避超时保留前一次失败原因。失败时 [Dispatcher](../../apps/scheduler/src/dispatcher.ts) 不领取新任务，并通过[调度时钟](../../apps/scheduler/src/schedule-wake.ts)在缓存过期后唤醒一次。并发拒绝合并等待，持续失败再安排下一次；恢复、停机时取消等待，重启不沿用暂停状态。每个进程仅在该门禁切换时记录 `opensandbox.management.claims_paused` 或 `opensandbox.management.claims_resumed`，并更新 `deepsonar_opensandbox_management_claims_paused` 和 `deepsonar_opensandbox_management_claim_transitions_total`。持续失败时健康接口更新原因，恢复事件保留最后一次阻塞原因。该门禁恢复后仍须检查上传、创建熔断和其他领取条件。
- **上传熔断恢复（#2032）**：[上传熔断器](../../apps/scheduler/src/opensandbox-upload-circuit.ts)在冷却结束时独立唤醒调度器。冷却期间拒绝认领；到期后只允许当前半开探针的结果判定恢复。旧任务成功只能清除自身作用域的失败计数，不能关闭熔断。
  - 未配置探针镜像时，调度器在认领锁内把进程内的唯一试派租约绑定到实际领取的 Attempt。租约覆盖 `claimed`、`provisioning` 和 `running`，只有持有者可以进入创建阶段。只有该 Job 和 Attempt 都成功且未请求取消，才恢复正常派发。探针失败或试派上传失败均从本次失败重新冷却。
  - 空扫描不占租约；事务回滚、取消、Attempt 失效、等待人工或其他未确认恢复的退出只释放本次租约，保留半开状态并唤醒下一次试派。行为回归见 `pnpm ci:integration:dispatch-limits` 和 `pnpm ci:unit:runtime-cleanup`。
- **熔断半开恢复门**：OpenSandbox 创建熔断半开恢复独立限制为一个 `claimed` / `provisioning` 席位（即便全局配额不限仍保留）。观察到半开的进程在 claim advisory 锁内重读熔断状态并按数据库计数核验；出站创建前同步核验 episode，过期准入沿未出站 provision 重排路径重新等待，记录 `provision_admission_deferred` 且不消耗或重置真实创建失败重试额度，保留效果归属与 `never_started` 证明。失败探针重新打开熔断并保留其他 pending Job，下一次冷却翻倍至配置上限，成功恢复后重置；熔断状态仍在进程内，多副本或重启不保证共享 episode。组合回归接入 `pnpm ci:integration:recovery`。
- **创建响应丢失后的采纳（#1309）**：provision 已发起但缺失句柄时，按写入的 Job/Attempt 标记**仅向本次 create 命中的宿主**查询一次（`listOnCreateHost({jobId, attemptId})`）：
  - 宿主无法定位（无记录、节点下线、缺凭据）时返回未确认并写 `outcome=unconfirmed` 审计，不写沙箱归属，不因别处存在唯一匹配而采纳；
  - 原宿主返回唯一且归属完全匹配的沙箱时，在同一事务内（先锁 Job 再锁 Attempt，核对同一活动轮次、未取消、两边无沙箱，任一不满足则不动）写入 Attempt/Job 沙箱 ID 与 `job.provision_adopted`（`outcome=adopted`），审计失败一起回滚；
  - 返回多个仅上报重复（`deepsonar_provision_duplicate_sandboxes_total` 与 `outcome=duplicate`），不挑选也不删除；返回空则保持未知。采纳只写归属字段，不改 phase、不结算 provision 效果、不恢复执行、不重试创建；宿主侧尚无创建幂等保证，自动重试继续关闭。
- **沙箱就绪窗口与跨 CLI 单条 Shell 命令超时**：OpenSandbox `Sandbox.create` 按 `provisionTimeoutSec` 传入有界 `readyTimeoutSeconds`（默认 `90s`），三份部署 TOML 将 `readiness_timeout_seconds` 放宽至 `60.0s`；`private-job-files` 在凭据写入前同时对 `/command` 与 PTY 控制通道做只读探活并对进程启动握手阶段失败执行有界退避重试（凭据写入发出后仍严格 fail closed，不改变 `#1309` 未知效果禁自动重放边界）。运行时护栏新增跨 CLI 平台统一单条 Shell 命令超时 `shellCommandTimeoutSec` / `shell_command_timeout_sec`（默认 `300s`，范围 `10–10800s`，Chrome 长工具镜像按 `CHROME_JOB_STALL_SEC` 兜底，按 `Job > role > project > platform > env` 收紧并冻结；仅限制受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用），作为全部受治理 Agent CLI 适配器（`AGENT_CLI_RUNTIME_ADAPTERS`）的统一契约，防止单条挂死 shell 命令占满 1 小时 Reaper `in-flight tool` 预算。

## 凭据、Skill 与 Model Gateway

### 凭据与 CLI 解析（#757）

**目录与推理反馈（#2199）**：Hub 查询和提案共享[授权目录](../../apps/scheduler/src/domains/project-agent-allowlist/catalog.ts)，不等待上游探测。Scheduler 独立刷新过期目录和缺少发现时间的非空目录。目录与就绪检查使用的模型数同事务提交，失败或并发冲突另记审计。Gateway 确认模型不存在后，自动选模跳过该账号的冷却项；显式指定的模型和已绑定账号不得静默切换。常规 Job 和 Hub Worker 直接复用账号解析器选定的原生引用，在负载查询后及冻结前复查上游模型。若此时进入冷却，管理端返回带修正反馈的 `409`，Hub 返回可重提的 `422 invalid_model`，不提交新任务。`submit_hub_decision` 在写入每个 Worker 前再复查冻结快照中的账号与上游模型。命中冷却时整批回滚，反馈指向 `intents.<序号>.model_ref`。冷却和刷新去重只在当前 Scheduler 进程生效，细则见[模型目录健康态](../PROVIDER_ADAPTER_MODEL_DESCRIPTOR.md#健康态)。

`resolveProviderCredentialForJob` 是 readiness 与 Job 创建共用的解析入口，对应需求 [FR-CRED-002](01-system-specification.md#fr-cred-002-providermodel-catalog-与兼容性)。解析先限定在本项目或全局的 active Provider 账号及独立的项目 CLI/凭据白名单内，再校验 Provider 协议与模型要求，不能先用系统 CLI 种子筛掉唯一有效账号。实现入口见[凭据解析](../../apps/scheduler/src/domains/provider-adapter/resolve-credential.ts)、[快照组装](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)与 [readiness](../../apps/scheduler/src/readiness.ts)。

1. **模型、路由组与共享凭据核对（#1554）**：Hub 的 Provider/model 需求、项目默认模型和全局角色模型按既有优先级形成模型要求，并按凭据权威可选模型清单核对（统一网关 `gateway` 与 `all_discovered` 模式直接包含 `/v1/models` 同步模型与 Magpie `group/*` 路由组 ID，`allowlist` 模式仅允许已选列表，历史固定方言凭据仍读 `settings_config_json`）。`agent_cli = null` 的共享凭据按 Provider 兼容矩阵服务全部已启用 CLI，并在快照阶段按解析后的 CLI 自动合成方言配置文件；见 [ADR 0028](adr/0028-unified-gateway-provider-model.md)。
2. **显式 CLI 硬约束**：Hub 显式 CLI 为硬约束，与候选冲突返回 `provider_credential_cli_mismatch`（`permanent_failure`），不得通过改选 CLI 绕过排他绑定。
3. **软偏好与健康筛选**：唯一候选决定 CLI（仍须核对容量）；仅跨 CLI 多候选时，以项目 `default_agent_cli` > 全局 RoleConfig 显式 CLI 作软偏好。模型/CLI/协议硬约束先行，再排除明确失败的健康候选：`health_status=unknown` 仍可用，`error` 且 `health_error_category=unknown` 沿用 #491 目录探测限制语义，其他 `error` 暂时排除；全部不可用或冻结账号健康失败均返回 `provider_credential_health_unavailable`（不换账号）。显式名单内删除、停用或不可访问引用先使整次解析以 `provider_credential_allowlist_stale` 拒绝。
4. **同质多账号池选择**：显式授权白名单内 Provider、CLI 和解析后上游模型一致的多账号池中，合法冻结身份保持原账号（满额时等待原账号，不转同伴）。新 Job 排除满额候选后，依次按「三层最小剩余容量比例降序 → 全项目真实凭据在途数升序 → 同项目历史分配数升序 → 同项目当前非终态分配数升序 → 默认账号优先（仅平局优先） → 稳定 ID」选择；未设上限的层剩余比例为 1，显式 0 为 0。异身份池保留显式默认账号硬选、不自动跨身份轮换；缺少白名单或模型/Provider 身份不同且无明确默认/恢复身份时返回 `provider_credential_multi_match`。不同 Provider 的同名模型及同 `base_url` 缺少受治理等价证明，不自动池化。
5. **三层容量账本（#1078）**：凭据、模型、Provider 三层容量共用 Dispatcher 计数函数与全项目 `claimed` / `provisioning` / `running` 账本。凭据与模型上限读 `public_metadata_json.max_concurrent` / `model_concurrency`（模型键取真实上游 ID），Provider 上限复用全局 `maxConcurrentByProvider`。`pending` / `waiting_human` 仅参与项目分配排序、不占执行名额；恢复重验在同一查询中排除内核持有的当前 Job ID。选择不预留名额，readiness 不消费轮次，真正领取在 `DISPATCH_CLAIM_ADVISORY_KEY` 锁内复核；运行中不换 key、不因故障重选账号或重置预算。升级离线预检仅消费导出配置，不加载数据库或核验实时容量，并在 `not_checked` 明示 `live_credential_capacity`。
6. **全满等待与唤醒**：严格解析及 readiness 在全部可选身份满额时返回 `provider_credential_all_at_capacity`（`transient_retryable`，下一步等待容量）。Job 创建允许持久化等待决定并保存 pending Job；Dispatcher 在暂停、定时及依赖满足后观测容量阻挡，合并为单个 5 秒定时器，按既有每页最多 500 个候选重读并在释放后由领取锁准入。无最大排队时长契约，pending 不因创建时间或执行 timeout 取消，定时器不创建预约或等待预算。
7. **快照投影（`deepsonar.credential-selection/v1`）**：新快照的可选字段 `credential_selection` 记录观测时刻、选中 UUID、选择理由、稳定错误码及通过硬约束后的候选 UUID、健康状态、跳过原因与三层容量（健康排除的候选容量为 `null`）。`reason=capacity_wait` 仅记录创建期容量已满观测，其他选择 `error_code=null`，不携带等待起点、deadline 或执行预算。显式同质池全满时，新 Job 优先冻结三层均未显式设为 0 的暂满账号；无此类账号时保留原等待选择，恢复与异质池默认身份不轮换。投影不含密钥、原生设置、账号名或地址；历史快照不补写，负载释放及恢复重验不改写原冻结决定。

- **UI 与引用保护**：项目 CLI/Provider 管理页独立加载账号列表，区分加载中、加载失败与成功空列表，仅成功读取可见账号后才判定默认账号与白名单引用失效，未加载成功时保存 CLI 不得清除默认账号或写入空白名单。Pi 模型快照对账号目录中含 `/` 的完整模型 ID 保持一致，CLI 路由单独冻结，见[CLI 运行时契约](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-coding-agent-rpc140)。#914 的引用 DELETE/设置事务、scope 过滤与竞态边界见[接口规格](09-interface-specs.md#项目凭据引用保护914-切片)；运行期停用与既有失效引用保持 fail closed，#929 已另行交付默认账号选择与修复导航，不自动重跑或改写旧快照。
- **测试与边界**：回归接入 `ci:unit:capability-pack`、`ci:unit:runtime-cleanup`、`ci:integration:role-config` 与 `ci:integration:dispatch-limits`，覆盖三层容量与零上限、健康/失效引用、连续创建与领取不超 3/10 上限、事务回滚、并发创建、重复 ingress 拒绝、无通知释放唤醒，以及 #1002 P1-8 的双 Job 独立测试 key Gateway 用量归属与快照不变（使用 loopback 上游，不证明厂商模型质量或容量，工程验收以最终 SHA 的 GitHub Actions 为准）。跨 Provider 受治理等价映射、版本/能力约束与迁移规则尚未交付，由 [#1178](https://github.com/SummerSec/DeepSonar/issues/1178) 跟踪。

### Skill 源检查、审批与 Job 观察（#954/#960）

- **同步与暂存**：[同步服务](../../apps/scheduler/src/skill-sources.ts)由手动、启动和周期入口共用。第三方同源跨实例 session advisory lock 覆盖 `probe → clone → scan → CAS → stage`，业务 source 行事务仅用于最终暂存。探针只接受配置 branch 的完整 ref，SHA 未变也须具备匹配且健康的 CAS 证据才 skip，否则重 clone 或明确失败，不自动切换默认 branch。stage 复核实例/repo/branch/epoch、非 disabled 及取消信号；信任或启用变化不等待网络 clone。新内容仅作 pending candidate，周期 `updated` / `unchanged` 与日志区分候选暂存和 live 核验，失败重试有界且仅输出安全有限错误类别。
- **官方源引导与发布**：官方启动引导在 Scheduler 对外服务前完成，在线检查复用启动、手动与周期入口。官方发布锁定源行并核对实例、仓库、分支、撤销 epoch 与授权后再更新目录指针及审计；版本已发布时仅刷新检查状态。旧 Job 仍读冻结清单，平台或项目撤销优先；角色选择原样保留，缺失模块由 Job 快照诊断呈现。见[离线与自动同步回归](../../apps/scheduler/src/official-skill-catalog.integration.test.ts)。
- **新鲜度与 Canvas 观察**：只有有效 live 同 hash 的健康核验可推进 `synced_at`，候选 B 不给 A 续鲜。[Job 冻结](../../apps/scheduler/src/job-skill-catalog.ts)取 A 的 CAS 身份，并将年龄及 `source_update_pending` 作为不进 `catalog_hash` 的创建期观察。[Dispatcher](../../apps/scheduler/src/dispatcher.ts) 对当前 `canvas_id+job_id` 的既有 Job/Intent 节点更新 `body_json.skill_catalog_warning`，保留其余 body 与生命周期处理，不重复补节点/边、不覆盖他类或他画布、不将 warning 当权限门。审批 B 的原子发布及撤销规则见[接口规格](09-interface-specs.md#全局-skill-源候选审批960)和[数据架构](08-data-architecture.md#skill-源已批准目录与候选960)。
- **配置与回归**：阈值和默认值按[配置源码](../../apps/scheduler/src/config.ts)与[统一换算](../../apps/scheduler/src/skill-freshness.ts)核对，不复制可变数字。[服务 PG 回归](../../apps/scheduler/src/skill-source-catalog-lifecycle.integration.test.ts)、[Canvas PG 回归](../../apps/scheduler/src/dispatcher-skill-warning.integration.test.ts)及 catalog/refresh/metrics 单测已接入现有 CI 门，工程验收以最终 SHA 的 GitHub Actions 为准。

### Model Gateway 透明传输与结算（#923）

- **透明转发与 OM 结算查询**：请求按原 token、Job/Attempt、冻结模型与预算准入后，经单次 HTTP 交换转发原始 body、路径/query 和端到端头；客户端请求流先有界收全，响应/SSE 即时发送并遵守背压与取消，usage 仅旁路观察。CLI alias 移至请求生成层，预算不符出站前拒绝。
- **OM 唯一身份结算查询（#1230）**：OM wrapper 为请求登记 UUID，收到终止结果后按同 Job、原 token、请求 ID、workload 与 `gateway_model_request` effect 的唯一身份查询持久 effect/usage 状态（原 Attempt 终态及后续活动 Attempt 均可读，多条匹配保持 `unknown`），仅 `settled` 才提交，未知保持硬失败。详见[透明传输](../MODEL_GATEWAY_TRANSPARENCY.md)、[OM Gateway](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)与 [ADR 0017](adr/0017-transparent-gateway-settlement.md)。
- **Responses 完成尾部与结算时序（#1252）**：[Responses 完成尾部与结算时序](../MODEL_GATEWAY_TRANSPARENCY.md#responses-完成尾部与结算时序1252)在已验证完成后允许单个精确结束标记。未压缩 Responses SSE 暂存当前完成块，待原流结束及 usage/effect 事务处理后再交付；前序内容保持流式，原 deadline、取消、回显与未知效果规则不变。
- **主执行准入适配器与预算限制**：主执行启动/恢复由上传的[请求准入适配器](../../packages/runtime-sandbox/src/model-request-policy.ts)包装，Pi 与 DSH 主 endpoint 在运行时投影到 loopback，OM 保持真实 Gateway。每次模型 JSON 查询自身 workload allowance，cap/usage 合规才原字节转发。Pi 与 DSH 均已接 SDK 生成前逐次配置。未准入 quota/DB 回滚拒绝以原 `events` 的 scoped kernel 回执确认 `not_started`，保存失败为 `unknown`，同 UUID 不重发。
- **完成拒绝与终态时序（#1011 / #1072 / #1740）**：主扩展仅以私有宿主错误身份保留 HTTP 409 / `COMPLETION_ALREADY_ACCEPTED`，SDK 抛出的同名异常不升级为可信拒绝，既有 yielded event 转发保持独立信任边界。SDK 完整 assistant error update 等待 `message_end` 保留结构化消息错误来源，#1072 将执行终态延至 `agent_settled`；#1740 将完成拒绝码收敛到 [`completion-refusal.ts`](../../packages/runtime-sandbox/src/completion-refusal.ts) 单一真相源，并由适配器透传 `RealAgentResult.runnerErrorCode` 覆盖 Pi 自动压缩包装的精确拒绝（不覆盖先验真实失败，非压缩外壳与伪造正文仍 fail closed）。实际持久完成回执与既有 executor 门共同决定原结算；缺终态、信号/非合规退出、未知用量与其他预算拒绝均不放行，不重放模型或效果。详见[CLI 契约](../AGENT_CLI_RUNTIME_ADAPTERS.md#runner-failure-provenance-919)。
- **凭据文件通道与文本出口脱敏（#1032）**：
  - **三 CLI 私有凭据文件通道（A1）**：文件创建、认证读取、清理及 P0-1 / P1-3 / P1-4 覆盖边界见[凭据文件通道](../MODEL_GATEWAY_TRANSPARENCY.md#三-cli-私有凭据文件通道1032-a1)（同 UID 工具可读，A2 未交付）。
  - **Pi 模型上下文凭据投影（首片）**：将当前 Job 的 main/Control/OM 凭据在 Pi 主请求与 OM 的 SDK context 字符串投影中精确替换，不改原历史或认证选项；Gateway 原字节拒绝、预算与 settlement 独立执行。工具读 env/认证文件与 OM 来源共用同一函数，镜像 guard 同时绑定 wrapper 及其共享源码（不隔离同 UID 工具与认证客户端）。详见[模型上下文凭据投影](../MODEL_GATEWAY_TRANSPARENCY.md#pi-模型上下文凭据投影1032-首片)。
  - **普通文本凭据出口**：DSH 注册后 SDK 出口在认证核对后投影 context 再调用原 SDK（主调用与直接服务共用）；Claude start/resume settings 注入 image-owned PostToolUse helper 并按原内容 hash 准入，对成功工具的 `tool_response` 按原结构与类型递归精确替换 main、Control、OM 值。失败工具、钩子失败与其他漏网值仍由本地请求准入在任何上游 I/O 前拒绝，不改已形成请求；投影不证明 telemetry 或原始本地历史已清除。详见[普通文本凭据出口](../MODEL_GATEWAY_TRANSPARENCY.md#普通文本凭据出口1032)。

### 基础镜像构建输入（#992 前置切片）

[base Dockerfile](../../deploy/Dockerfile.agent) 固定完整 CLI/OM npm 锁、Debian 快照及 fd 双架构资产：CLI 原生 hooks 照常执行，标准全局布局保留 Pi SDK 解析，自有 npm/corepack 不被全局安装清空，OM/DSH 沿用原 canonical prefix。HTTPS 快照先由固定 Node parent 的 CA 引导，再校验实际 APT cache 中的 signed InRelease 身份后安装，不回退 live。

源码/锁/验证入口及尚未执行的原生验收见[CI 构建输入](../CI_COST_ACCEPTANCE_992.md#6-基础构建输入冻结992前置切片)。该切片仅冻结构建依赖，不改变 Job 快照、权限、CLI 版本或恢复；PR→main 构建复用仍未实现。

## 运行时适配器：Pi、DSH 与 OpenSandbox

### OpenSandbox 升级与恢复边界（IR-001/003）

- **SDK 1.3.0 终态校验（#1485）**：SDK 1.3.0 拒绝未收到终态的前台输出，Scheduler 对未知创建结果仍不自动重做。见[正式版验收](../OPENSANDBOX_1_2_UPGRADE.md#正式版-130-兼容性验收1485)。
- **SDK 1.2 显式禁隐式重试（2026-11-01）**：[SDK 绑定](../../packages/runtime-sandbox/src/opensandbox-sdk-client.ts)显式关闭 SDK 1.2 隐式 wake retry。已验证本地构造器回归：`withTransportIfMissing()` 对未初始化 config 执行克隆并初始化归 SDK 关闭，已初始化 config 则借用并保持调用方所有权；客户端单例保持未初始化，upload 回收先关闭旧本地传输再向 `Sandbox.connect` 传入全新未初始化 config，不杀远端沙箱。
- **恢复归属不变**：上述绑定不把 Job/Attempt/effect 恢复委托给 SDK，也不构成实机运行证明。unknown/pending 效果仍归 Scheduler，不因上游出现 wake marker 而重放；PTY/hosts 映射、冻结资源/网络/卷输入与创建 TTL 不变。详细门禁与未验证边界见[升级记录](../OPENSANDBOX_1_2_UPGRADE.md)。

### 进度积压消费与保活（#1092）

`runtime-sandbox` 在 PTY chunk 和内层 RPC record 边界按时间与项数协作让出 Node 事件循环，防止自动 Pong 和终止/取消观察被纯微任务消费长期推迟；不暂停 socket，也不丢弃或去重进度。`shared-types` 的 OM 文本策略同时服务运行时、归档与 Web，普通多行输出跳过无意义的 JSON 解析异常，转义与畸形 OM 内容继续脱敏。IR-001 的传输和权限归属不变，单次同步工作不能被协作预算预占，队列容量上限也不在此次范围。机制与独立线程保活夹具见[CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#进度消费与-websocket-保活1092)。

### OpenSandbox PTY 退出与传输中断（#1088）

有效 execd 退出帧、WebSocket close/error、握手失败和宿主主动终止分开记录，没有退出帧不生成 CLI 退出码。首个终止原因与有界后续关闭观察经 RuntimeProcess 与 runner `onEvent` 进入现有 normalized Evidence，关闭码缺失明确记为未知。成功终态后的主动终止沿原协议收尾，建连后（`phase="stream"`）的意外传输失败不因完成文本而被吞掉，也不触发自动重连或新 CLI；仅在 WebSocket 从未建连（`phase="connect"`、`connection_lifetime_ms === null`、未发过任何 stdin）且旧 PTY 已收到 `DELETE` 2xx 确认清理时，`openOpenSandboxPtyWithConnectRetry` 执行最多 3 次有界建连重试（退避 250ms / 750ms），未确认清理或 `create_error` 一律 fail closed。该机制补齐 IR-001 工程诊断与瞬态握手弹性，不新增 Job 状态、控制 API、权限或效果结算通道。诊断投影、脱敏与 50ms 收集界限见[CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#opensandbox-pty-退出诊断1088)。

- **宿主归属（#1339）**：PTY 传输失败（`OPENSANDBOX_PTY_TRANSPORT_ERROR` / `OPENSANDBOX_PTY_TRANSPORT_CLOSED`）收口时，若失败记录尚未带宿主归属，按**当时仍存在的** `worker_sandbox_leases` 补写一次 `worker_id` 至该 Attempt 的 `outcome_json`；无租约或租约已释放时诚实写 `null`，不从代理地址、API URL 或错误文本反推，也不回溯历史记录。该字段仅用于事后排查故障集中度，不直接改变派发、重试或隔离决定。
- **宿主隔离首版（#1339）**：
  - **触发与互斥**：同一宿主在窗口内出现**多个不同任务**的 PTY 传输断连时，只登记「待独立健康检查」，不立即停派；单任务反复失败或归属不明均不触发。多调度器靠 `worker_nodes.dispatch_probe_started_at` 互斥，单宿主异常按宿主隔离（未落 `attempted` 时尽力释放租约），不拖停其他宿主。
  - **前置只读核对**：检查**不借用业务沙箱**，先按探针标记（`jobId=pty-health-probe`）执行只读 `list()`。发现残留探针时绝不新建并落库 `dispatch_probe_unknown_at`；前置 `list()` 失败（尚未 `create()`）时不误锁 `unknown`——命中明确主机不可达/未受理错误（`ECONNREFUSED` / `ENOTFOUND` / `EHOSTUNREACH` / `ENETUNREACH` / `EAI_AGAIN`）直接判不健康并停派（`attempted`/`unknown` 保持空），其余瞬态失败（超时/5xx/断连）返回「无法验证」并释放租约待下轮重试。
  - **一次性探测沙箱**：确认无残留后，在调用 `create()` 前落库 `worker_nodes.dispatch_probe_attempted_at`（防止发出即崩溃被他副本接手），再以 `DEEPSONAR_OPENSANDBOX_PTY_PROBE_IMAGE` 启动探测沙箱。建完即清理创建定时器并复核探针数量，复查失败或发现多个探针时跳过 PTY 往返直接按有界超时回收；正常跑一次 `pty=true` 往返后按有界超时销毁，仅 PTY 进程正常退出算通过，传输失效或超时判失败。未配置探测镜像时返回「无法验证」并释放租约，不改写停派状态。
  - **连接失败分类（#2052）**：前置 `list()` 和 `create()` 同时核对错误自身、`cause` 和 `errors` 的全部分支。只有每个分支都能证明建连前失败，才判宿主不可达。存在 HTTP 响应、断连、超时、未知分支、空聚合、循环引用或超出遍历上限时，不能认定宿主未受理。此时前置查询失败只释放租约；创建未拿到句柄则记录结果未知。
  - **未知滞留与人工解除**：创建结果未知、建后复查失败、探针重叠或清理未确认时，写入 `dispatch_probe_unknown_at`，不改停派状态。该标记和发出创建后崩溃遗留的 `dispatch_probe_attempted_at` 都阻止自动接手。平台管理员先用 `GET /workers/:id/probe-state` 核对轮次，确认创建已结束且宿主无遗留探针，再用 `POST /workers/:id/probe-state/clear` 提交同一轮次。成功后只清除未知、已发起和租约开始时间，递增轮次令牌；复检间隔、冷却和连续通过要求不变。
  - **停派与自动复检恢复**：仅检查失败时写入 `worker_nodes.dispatch_paused_at` 暂停派新任务（领取 SQL 过滤，心跳不清除），在途 Job、会话与沙箱不受影响。空闲停派宿主由挂在 `startDispatcher()` / `stopDispatcher()` 的定时复检循环（`startWorkerHealthCheckLoop()`）按最小间隔（`WORKER_HEALTH_REPROBE_INTERVAL_MS`）驱动。恢复要求连续通过 `resumePasses` 次（`worker_nodes.dispatch_resume_passes`，一次失败清零），写入与解除以 `worker_nodes.dispatch_check_token`（数据库 `RETURNING`）做 CAS；落地 `verified` / `resumed` / `paused` 后清进程内待检标记，未停派宿主验证通过即释放租约。
- **宿主主动终止（#1181）**：FR-JOB-005 独立核对旧执行清理和传输中断。只有匹配当前 Attempt、沙箱与效果的宿主审计可确认主动终止；主动终止阻止自动恢复，迟到传输观察不得改写该结论，且确认沙箱销毁、撤权、租约释放与精确结算后仍保留旧执行已退出事实。单独的 `HOST_KILL` 错误文字不能证明终止或清理。隔离 PostgreSQL 回归覆盖上述分支。

### 终态提交与回收（#2200）

- `failExecution`、`finalizeJob` 和 Reaper 同事务提交任务、执行记录、快照和实际撤权。模型主执行、观测记忆和控制授权的撤销时间、原因保存在各自授权表。撤权失败、强制审计拒绝、连接、权限或结构错误都向上传播。事务回滚时已追加的审计也回滚。
- 对终态转换、终态批量撤销和验证门禁的审计副本（`job.status_transition`、`job_token.revoke`、`finding.verify_gate`）用保存点隔离 [INSERT 的特定存储及锁错误](../../apps/scheduler/src/domains/job-lifecycle/transition-audit.ts)。沿用追加权限，临时锁超时不延长更短的外层设置，退出保存点时恢复。失败按 Job、资源 ID、动作和 SQLSTATE 告警并累计 `deepsonar_job_transition_audit_failures_total`；可按告警中的 ID 核对授权表，不伪造审计成功或重放撤权。主动撤销、定向撤销和其他强制审计不适用。
- 启动对账把中断的运行任务和外部效果未确认的准备任务标为孤儿时，也隔离状态审计副本。重排为待执行、人工取消仍要求写入审计，失败则整笔回滚。
- [验证轮次](../../apps/scheduler/src/verify.ts)创建、完成、补证和终态恢复共用门禁审计。门禁只隔离旁证写入，证据读取和业务判定不变。[验证升级](../../apps/scheduler/src/verify-escalation.ts)依据 `finding.verification_escalation` 去重并计算 UTC 日额度，必须读写成功；缺失计数不能按零处理，读写失败时回滚本次决策。
- [验证描述自动同步](../../apps/scheduler/src/verify-metadata.ts)依赖两份独立事实。[人工回退](09-interface-specs.md#证据绑定的元数据更正)需要原审计，因此描述更新与 `finding.verification_metadata.correct` 共用保存点。只有审计插入临时缩短锁等待。遇到上述可隔离的存储或锁错误时，两项写入一起回滚，保留原描述并按任务和记录 ID 告警，主终态与轮次继续提交。描述更新失败、审计缺少写入凭证、权限或结构错误仍回滚外层事务。人工修改和回退始终要求修改与审计一起提交。
- Dispatcher 只对明确的数据库冲突和 `XX000` 有界重试结算事务，不重放执行器或销毁请求。未确认提交时告警并停止续租，保留资源等 Reaper 接管。已观测执行在失败事务内登记待收尾凭证，提交后按原归属清理，再推进计划和画布。进程中断后由 Reaper 接续。
- 超时与租约扫描保持独立。执行截止已过时，普通停滞、在途工具停滞和租约扫描均让给超时扫描，即使租约仍有效。按 `started_at + timeout_sec` 推算截止、批次降级逐行处理或暂时跳过锁行时沿用同一判据。某个工具停滞任务结算失败后，本轮普通停滞扫描不会再次领取它。同一调度进程共享原 Job、Attempt 和沙箱的在途销毁；Reaper 在凭证中记录已成功的外部清理，重试画布收尾时跳过该步骤。

### PTY 清理事实与精确对账（#1143）

宿主专用回调把退出/连接观察与 PTY DELETE 结果绑定至原 Job/Attempt/Sandbox/Process/`agent_run` 审计引用。先提交旧凭据撤销与带唯一 `prepare_id` 的 pending 清理围栏，在事务外有界销毁沙箱（不跨销毁 I/O 持有 Canvas/Job/Lease 行锁，避免与 worker-plane 查询共享连接池时发生重入自锁），再以相同锁序重核同一份 pending 清理围栏与最新观测审计未变更后结清精确原终态 marker；围栏缺失、被替换或出现更新观测时拒绝用旧返回值收口并保留未确认状态。Dispatcher 先提交 `failExecution`，再按上述流程清理已观测沙箱；计划推进等待清理结果。仅持久指定 worker 的消失确认可结清精确原终态 marker。失败、超时和提交失败均保留归属，独立 unknown 与历史无证据 run 不泛清；实际 caller 与 OOM 未核实分开，Job 详情按需展示证据与恢复限制。详见[CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)。

断点内存 materializer 复用封存端完整 manifest schema、路径与容量限制，逐文件及会话原始字节重验摘要，拒绝文件/目录前缀冲突并独立持有字节；不读取新 owner、不写入沙箱、不消费授权、不启动 CLI，无自动派发。

**PTY 断点封存与恢复准入边界（#1181）**：

- **恢复准入与锁序**：`requeuePtyRecovery` 复用 `requeueJob` 的 Dispatcher admission 及 `Canvas → 预算根 → Job → Attempt → effect` 锁序，在同一事务内核验当前宿主 PTY 与清理归属、持久 `safe`、效果类型允许名单、取消、一次性许可、原截止时间与已封存断点。仅入队事务成功时写恢复审计，后继 Attempt 受原硬期限约束。当前内核仅 `sandbox_destroy` 声明可安全重放，`agent_run` 明确禁止；合成 `safe` 行不作生产许可，Reaper 不扫描历史 Job 自动重跑。
- **创建期 `job_replay_policy` 与独立续做许可**：创建期 runtime freeze 写入宿主自有 `job_replay_policy`（v1：Job type、候选上限、有效 `never`）；类型只决定候选上限而非授权，重跑保留原有效声明，历史与导入不追授。独立续做许可仅由已认证 admin 在 Management 创建事务显式选择 `checkpoint_once` 授予，将原 Job/项目/Canvas/快照/业务输入与原 timeout 摘要绑定至追加审计（重跑作废，读回重核 grantor）。创建期拒绝顶层 `runtime_evidence`、`dispatched_prompt`、`runtime_activity`；首次 Attempt 后仅这三个真实投影不计入创建期业务输入摘要，其余字段（含同名嵌套）仍精确绑定，checkpoint 另行绑定封存期完整 payload。
- **adapter 与共享资产硬边界**：创建、许可读回及封存/材料读回共用冻结 adapter 准入，仅接受身份/版本匹配当前注册实现且支持持久会话捕获与恢复的 Pi（DSH、停用 CLI、缺失或不匹配均拒绝，adapter 升级使旧快照退出 PTY 续做准备）。首批仅接受冻结 `shared_assets` 明确为空数组且原 provision `shared_assets_generation` 为 JSON `null`（避免独立资产卷清理晚于 sandbox confirmed 产生竞态）。清理证据同时要求 confirmed fence、精确结算证明、无活动旧 grant 或 `worker_sandbox_leases`（sandbox、Job 文本 ID、Attempt 文本 ID 任一命中即阻挡）。
- **自动 checkpoint 封存条件**：挂载于真实 runner PTY 失败、消息源退出后及 runtime-home 移除前的宿主回调，复用进程静止/文件变更 guard，捕获有界工作区文件与同窗口稳定受限原生会话。终止诊断须先于本地 dispose 冻结，避免将远端断连后的必经清理误认成宿主主动 close；typed PTY transport 错误码跨终态保持稳定，stderr 与普通错误文本不作授权；原 Attempt/`agent_run` 保持 `never` 且 sandbox 精确归属。
- **封存拒绝边界**：以下情形均阻断自动封存：归档与宿主流中的 tool blocks（含 Claude/Pi 部分工具帧及被人工投影丢弃的 tools-used/progress 记录）、宿主终态/主动 kill/迟到有效退出帧/残帧/解析异常/同进程恢复、数据库出现 `runtime_activity`、缺失/截断/错误等非明确完成 turn（须为 Pi `stop` 或 Claude `end_turn`），以及末条消息非投影后仍保留的同一 assistant（纯用户输入、末尾用户输入、空/纯思考 assistant 均拒绝）。
- **清理后材料复核与正常退出兜底**：恢复材料读端独立复核同 owner 的 confirmed fence、审计/精确结算、旧 grant/lease 消失与 active Canvas；拒绝非 progress 事件（含 knowledge/`control_receipt`/未知类型）、非 provision/`gateway_model_request` 效果与孤立/未结清用量；核验真实 Dispatcher `provision:1`、restricted 网络、精确 sandbox 结算及有效非负 Gateway 用量；读端拒绝硬链接并通过同一文件描述符逐文件有界重验字节与安全路径/模式/摘要。Dispatcher 正常退出兜底 done 在事件事务内检查原 Attempt 与 running 状态，过期回执不追加事件、不消耗 dedup key、不终结后继。原子消费、真实正向 Dispatcher 与完整晚回执端到端验收仍属 #1181 后续边界。
- **采集时限与仅审计候选拒绝**：PTY 断点封存的[采集时限](../../apps/scheduler/src/domains/job-lifecycle/pty-checkpoint.ts)覆盖数据库锁等待与成功审计写入，写入前超时拒绝、写入期间超时回滚。`job.recovery_resumed` 标识特定原 Attempt 的后继尝试：Dispatcher 在分配凭据与启动沙箱前拒绝仅有审计的候选；启动对账将已领取但尚无效果的普通候选归入 `orphan`，保留原截止时间并停止派生执行。隔离 PostgreSQL 回归入口见 [job-rerun.integration.test.ts](../../apps/scheduler/src/job-rerun.integration.test.ts)。

#### 内部平台状态摘要的断点续做（#1181）

`platform_status_summary` 由 Scheduler 以项目 ID 注册，仅读取本项目待处理与运行中 Job 数量。第一阶段完成时将计数与已用时间写入当前 Attempt 系统审计；启动对账核验注册、断点、原截止时间与累计预算，在同一事务关闭旧 Attempt 并登记一次性后继。后继读取封存计数并同事务提交结果、累计时间与终态；已领取后继再次中断时进入 `orphan`。

该入口不接收命令、目标或自由文本，仅执行 SQL 读取与本 Job 状态/审计写入。启动对账最多检查 32 个候选，超过 5 秒不再启动新候选事务，并为候选查询、单条事务 SQL 与锁等待设置时限；格式错误、重复断点、事务失败或未处理候选均交既有启动对账保守进入 `orphan`，单条回滚不阻塞其他候选。回归入口见 [job-rerun.integration.test.ts](../../apps/scheduler/src/job-rerun.integration.test.ts)。

另有[原生 CLI 断点回归](../../agent-harness/native-pty-checkpoint.test.ts)：固定版本 Pi 执行一轮无工具只读摘要，关闭实际 PTY 并等待旧进程退出后，经断点投影与字节校验启动独立进程，由回环模型验证后继请求仅带入一份原摘要。调度器授权、原预算与一次性后继的原生会话全链路验收见下一小节。

#### 内部只读原生会话续做（#1181）

Scheduler 的[私有注册入口](../../apps/scheduler/src/domains/job-lifecycle/native-status-recovery.ts)仅限于 `platform_status_native_summary`，由已认证管理员经既有 `POST /jobs` 显式授权。创建事务从项目准入目录冻结 Pi、Anthropic 模型与可信 base 镜像，同事务保存画布、Job、原始预算与许可。未指定模型时，按账号配置顺序跳过冷却项。选定后不再换模型；若没有可用模型，或已选模型在快照冻结前进入冷却，返回 `409 NATIVE_STATUS_SUMMARY_UNAVAILABLE`，不创建画布、Job 或许可。作业只读本项目待处理与运行中计数，关闭工具、MCP、额外技能、设备与外部目标网络，模型请求仅走当前 Attempt 的 Gateway 凭据。

原会话须具备原生完整 assistant 回合和可信传输中断。启动对账与运行期 Reaper 共用有界准入：清理确认后核验旧沙箱销毁、凭据撤销、效果结清、原画布与原许可；只读候选拒绝工作区文件；事务外读取封存会话并校验字节，事务内复核同一封存清单；原内核 Gateway 预算回执须匹配原事件身份与冻结快照。后继领取后同事务消耗一次许可并保留原截止时间与累计预算；分配沙箱、启动 CLI 与 Gateway 接单前均重核权限；再次中断时保留证据并停止。

[完整验收入口](../../agent-harness/opensandbox/native-status-recovery.e2e.ts)覆盖从 Management HTTP 创建到隔离 PostgreSQL、真实 Dispatcher 与两款 CLI 的全链路（含终态帧丢失注入及未授权、指定提示/目标、清理失败、撤权、取消、未知效果反例），工程验收以最终 SHA 的 GitHub Actions 为准。

### Pi 运行时恢复、预算与观测记忆

#### Pi 模型消息错误与执行结算（#1072）

Pi RPC 的单次模型错误先等待同进程内部重试与 `agent_settled`，不立即关闭 stdin。重试仅回滚失败消息的输出，保留先前已完成消息；去重与空响应判断限定在当前消息内，新 RPC turn 清除消息基线。实际后续成功消息可清除待判定模型错误，重试成功事件本身不证明完成；耗尽、取消、RPC/扩展/进程错误继续失败，原完成门、Session/Attempt 与累计预算不变。详见[CLI adapters](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-单次模型失败与内部重试边界1072--1545)。

#### Pi 请求失败诊断与恢复分类（#1083）

Pi 请求包装层保留有界、允许名单化的错误来源与阶段，区分 allowance、SDK 与内核 no-start 见证查询。错误类别不授予恢复权；已接受完成仍仅由私有宿主身份证明，取消、权限、预算、partial/unknown 或缺少见证均停止。SDK 内恢复沿用原 live owner、冻结预算与持久 `not_started` 见证，不得借恢复分类触发额外 CLI 进程重启；诊断不输出异常原文、URL、凭据或堆栈。详见[CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-请求失败诊断与分类1083)。

#### Pi 流中断（#1684、#1686、#1695）

[运行器](../../packages/runtime-sandbox/src/runtime-agent.ts)在主回复最终失败或自动摘要流损坏时关闭输入，保留已记录的工具结果。摘要失败主动请求停止进程，不等待原生下一轮。诊断不授予重试、继续执行或恢复会话的权限，宿主停止动作不证明上游执行、用量或清理结果。详见[适配器专题](../AGENT_CLI_RUNTIME_ADAPTERS.md)。

#### Pi 预算与截断恢复（#958）

创建期保留同账号、同模型的 Provider 声明限制与来源（显式配置优先），逐字段冻结 `model_budget` 并投影 Pi `contextWindow` / `maxTokens`；原生 `get_state` 实际限制只并列诊断，不改写快照或额度。`length` 不触发通用完成催促，runner 在精确同 Session 内检查状态后按压力做必要 compact 与短续写，累计恢复次数有界。

每次查询、压缩或续写前，[恢复守卫](../../apps/scheduler/src/pi-runtime-recovery-guard.ts)复用既有完成状态（活动 Attempt、原 lease/deadline/预算、预留或已接受终态及未知效果），异步返回后再核本地终态；取消、人工等待或超时不新增恢复请求，最终仍经 Gateway/Control 重验。摘要观测不等于上下文缩小，start/end 或 reasoning-only 不证明压缩有效，无完整上下文身份/digest 保持 `unknown`；耗尽保留 `length`/预算/次数与具体原因，已接受完成按原协议结算，不覆盖真实进程失败。详见[预算与截断恢复专题](../PI_MODEL_BUDGET_RECOVERY.md)。

#### Pi 大输出捕获（#765 / #990）

#2107 在[创建 Job](../../apps/scheduler/src/job-runtime-freeze.ts)时冻结分片开关、片长和单帧上限。普通恢复保留原快照；只有显式[按当前配置重跑](../../apps/scheduler/src/domains/job-control/rerun.ts)通过准入后，才写入重新冻结的传输设置。默认由[沙箱内的发送进程](../../packages/runtime-sandbox/src/pi-rpc-chunking.ts)包装固定 Pi CLI。宿主先核对片长、分组总量与期限，再按重组前的原始字节验证事件。分片不绕过重复尾帧核验或完成门，也不改变读取权限。

RPC 按[帧与保存预算](../../packages/runtime-sandbox/src/pi-rpc-output.ts)有界扫描；受支持大事件先在 workspace 与 Attempt evidence 保存完整脱敏 JSON，再生成文本预览。控制字段保持完整，错误响应不得转为成功；恢复进程共享运行级保存预算，写盘、超额或损坏明确失败并记 `capture_complete=false`。元数据与 hash 范围见[CLI 契约](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-大输出与证据765)。

大事件预览（#990）保留 `$piArchive` 完整关联，叶子 `$piRef` 指向持久 Attempt evidence 路径，文本与数组前缀不冒充完整内容。Scheduler 串行提交文件与 manifest 索引后再发布引用，同 Attempt 已用额度从持久索引恢复且不覆盖旧文件；显式只读回读不触发模型请求或状态转换。协议、读取预算与未交付边界见[Pi RPC 专题](../PI_RPC_PAYLOAD_LIMITS.md)。

#### Pi 会话观测记忆（#815）

- **冻结与鉴权**：仅当能力组合显式选择已注册 OM 时，新 Job 冻结插件、配置与模型；Scheduler 物化受审 wrapper 字面配置 loader，并签发与 main 分离的 `observational_memory` Gateway token。`requires_egress=false` 不放宽业务网络，`requires_gateway=true` 要求全部后台模型调用走冻结路由；私有配置与身份守卫拒绝环境覆盖、配置漂移与切换/分叉。
- **镜像守卫**：`freezePiExtensions` 按选定 `runtimeImage.image_version` 校验 [shared registry](../../packages/shared-types/src/pi-extensions.ts) 的 OM 专属下限（缺失/非法/旧 metadata 拒绝，历史快照不重写）；[runtime-adapters](../../packages/runtime-sandbox/src/runtime-adapters.ts) 在 Pi 启动/恢复及首 prompt 前运行独立[内容 guard](../../packages/runtime-sandbox/src/pi-memory-image-guard.ts)，缺 canonical package/entry/wrapper 时不启动 `runAsync`/RPC。本地镜像验收见[RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。
- **恢复与计费隔离**：恢复在替换旧快照前持久化内核请求策略回执（含未签发 token 的 workload），批量先全量只读检查再写入，异常回滚策略、rate-limit 与执行状态；显式重新冻结保留已授权扩展 ID 并重验准入（Gateway 消费策略回执联合验收须包含 #928 consumer）。Gateway 与手动恢复共用 workload token allowance，历史 OM token 保持 main/background 计费隔离，即使重新冻结停用 OM 仍连续继承上限与已结算用量，未知后台效果继续阻断新代际。
- **预算与降级硬边界**：有限 Job 总额要求显式主/后台分配且不超额，总额不限时不推导百分比。Gateway 在 Job 锁内按全量 token 历史累计预留与结算，pending/unknown 保守阻断后台，单次上游尝试不自动重放未知效果，终态撤销全部 workload token。
- **可降级条件**：仅精确已知 quota 或 `effect_status=not_started` transient（须内核确认请求前 transport 失败且持久写入零用量与 effect `never_started` 后返 `503 gateway_transient/not_started`，请求次数不退还；settlement 失败保 pending/unknown 返 409，provider JSON/SSE/refusal 不可伪造）允许 wrapper 发出可见 diagnostic 并回退 native compaction；权限、协议、snapshot、pending/unknown 与任何 `extension_error` 保持硬失败。详见[Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。
- **脱敏边界**：有界 recall、大帧归档与 viewer 脱敏保留控制身份，memory 不贡献 Fact/Evidence/完成 authority。历史 HTTP preview/download 在截断/发送前按 Pi header/manifest 独立脱敏，immutable archive metadata 不变，projection bytes/SHA/Content-Digest 另报。
- **源码与工程证据**：见 [wrapper](../../agent-harness/pi-observational-memory-governed.ts)、[共享脱敏策略](../../packages/shared-types/src/pi-observational-memory-redaction.ts)（Node 流式缓冲留在 `runtime-sandbox`，Web 隔离镜像无需复制运行时源码）与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)；主线工程验收记录见 [#831 在 fdb55a01 的验收](../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01)，质量与成本收益保持 `unknown`。

### DSH 子代理与完成门（#766）

对应 FR-CRED-005。DSH 父会话 idle 时若受认证谱系下仍有活跃子代理，不触发完成门、催促或 shutdown。只有对应 `subagent.finished` 结束该轮子代理活动（子 idle 不是完成依据，恢复 running 重新计入活动）；全部子代理完成后等待父会话接收结果并再次 idle，再按原完成回执契约结算。父错误、Job 超时与取消仍可终止运行。验证入口为 `ci:unit:runtime-sandbox` 中的 `runtime-dsh-recovery.test.ts` 及 CI 的 DSH Cordis Docker smoke。

## Verify、Finding 质量与项目知识

### Verify 补证无进展开关（#1133）

可信早期运行能力判定尚未交付，由后续增强 [#1179](https://github.com/SummerSec/DeepSonar/issues/1179) 跟踪。

`closeVerifyRound` 复用 `rulesForProject` 的「项目 → 全局 → env」有效规则：

- `maxNoProgressRounds=0` 关闭本入口的缺项重复刹车；
- 正值沿用独立阈值 `VERIFY_NO_PROGRESS_LIMIT=2`，第二次连续相同 `decision_missing` 回弹时进入[分类升级](09-interface-specs.md#人工投递与验证升级2098)，低于阈值收口 `needs_human`，达到阈值后收口 `inconclusive`；
- 每轮决策缺项仍写入 round 快照，业务轮数上限、证据门与基础设施失败处理继续分别执行。

PostgreSQL 生命周期夹具通过真实 `closeVerifyRound` 事务覆盖 0 下连续三轮保持 `rework` 且无人工 blocker，以及 1、5 下第二轮收口并记录 `verify_no_progress`。回归接入 `pnpm ci:integration:verify-eligibility`，规则分类见[用量说明](../USAGE_LIMITS.md)。

### Finding 质量 Worker 与源码预加载（#819）

- **启动冻结与源码捕获**：[启动入口](../../apps/scheduler/src/index.ts)在应用 schema SQL 与服务启动前冻结[已加载质量资产](../../apps/scheduler/src/domains/project-finding-research/quality-assets.ts)。Node 24 同步[源码捕获](../../apps/scheduler/src/domains/project-finding-research/quality-source-capture.ts)在 TSX/源码转换之后、受治理模块加载之前预加载，在模块求值前捕获实际 `nextLoad` 源码字节。强关系观测读取的[来源 SQL](../../apps/scheduler/src/domains/project-finding-research/source-sql.ts)也参与代码摘要计算；[dev/start](../../apps/scheduler/package.json) 与 CI 直接编译启动均携带该 preload。缺失或迟到捕获 fail closed 且不重读磁盘；Node/loader/preload 属于 TCB，不构成自签名或评测通过证明。
- **维护门与单调观测 tick**：既有维护门负责 [quality-worker](../../apps/scheduler/src/domains/project-finding-research/quality-worker.ts) 的启停；stop 同步禁止新 tick 并返回所拥有在途 drain，startup 跨维护开关保留 drain 并在 SQL 结束前等待。每个 RR tick 锁定 current/head/work 并追加一条已准入 holdout-subject 观测（附 generation/ordinal 检查点）；独立的 completion tick 零追加观测，重读完整有界队列、重算指标并绑定实际 work/dataset/run/evaluation。报告与评审读端在调用方 RR 快照中重建同一持久/当前源码链，过期或冲突 work fail closed。
- **阶段语义与验收边界**：协议冻结与声明先于独立提交的原始 holdout 暴露记录，后续解析或准入失败不能擦除暴露记录。`admitted`、`completed`、`reviewed` 仅是结构阶段而非当前质量证书；独立证据的宿主核验、证书/CAS 晋升及受保护公开关系尚未实现，状态保持 `not_evaluated` / `published=false`。schema67 SQL/HTTP/worker 工程切片已在提交 `fdb55a01` 通过 Actions（后续 #838 修复检查与主线验收另计）；历史 schema66 证据与[独立质量输入](../PROJECT_FINDING_EVALUATION.md)均不替代工程或质量验收。

### 项目知识工作链（#752 / #1197 / #1219 / #1321）

> **自动批量整理已退役（#1219 第四阶段第 3 步，2026-11-27）**：业务 Job 终态自动来源登记（`automatic`）、`collector`、`collector-sources`、`collection-policy`、`source-retry` 与活动页 `collection` 字段已整链删除；`GET /projects/:id/knowledge/backfill` 仅保留为**只读历史入口**，不再判定资格或触发整理。历史在途 `project_knowledge_work` 仅由既有 [knowledge-wake](../../apps/scheduler/src/knowledge-wake.ts) 与 tick 收尾，[ADR 0024](adr/0024-project-knowledge-batching-admission.md) 仅作历史决策归档，详见[已退役说明](../PROJECT_KNOWLEDGE.md#来源登记与项目批量整理已退役)。

现行项目知识运行链路由以下五段组成（详见[项目知识专题](../PROJECT_KNOWLEDGE.md)）：

- **冻结目录与适用性检索（#752 / #1219 / #1286 / #1320）**：Job 创建时冻结本项目 active 知识目录与明确授权的精确 Skill 版本，同时冻结创建期 `environment`（未声明时继承项目默认 `target_environment`；读取项目默认失败返回 `503 project_environment_unavailable` 且不建任务）。普通 Job 按需搜索、读取 Memory 或拉取 Skill，实际使用生成稳定 `usage_ref`；检索按冻结可信环境做「适用 / 不适用 / 未知」三态过滤，并沿来源原权限与治理 `audience` 复核可见性（不放宽原权限）。
- **任务会话收尾显式沉淀（#1197 / #1219）**：`submit_task_knowledge_suggestion` 对普通业务角色默认启用（可通过全局/项目 `platform_tools` 收紧关闭，`hub`/`system` 角色不可用），获授权的业务 Job 可在原会话提交待核验建议或声明无新增（每 Attempt 最多一次，≤2 项、每项 ≤4 条本 Attempt Fact/Evidence 引用、合计 ≤4 KiB，拒绝凭据内容）。正式报告与根任务成功后，Scheduler 在同一画布、同一根任务下只投影一个知识沉淀节点（投影失败可从已提交结算补登，建议失败不阻塞正式报告）：
  - **Memory 直接入库**：同一次提交在写回执的同事务内生成可检索条目与版本（逻辑键 `task/<slug>`，同标题追加版本并切 `active`，同内容返回 `unchanged`），不启动额外模型评测 Job，仅对之后创建的新 Job 可见；
  - **Skill 显式送评**：由持项目读写与任务读权限的操作员在原画布选条送评，复用既有独立试验与评测工作，结果绑定 evaluator 最新成功 Attempt，评测后停在草稿。详见[任务会话收尾](../PROJECT_KNOWLEDGE.md#任务会话收尾1197)。
- **人类直接维护（#1256）**：持 `projects:write` 的非 viewer 操作员可直接新建、按 `expected_version` 编辑、下架（`retired_reason=archived_by_user`）与恢复知识条目；版本以 `created_by_type='human'` 记录作者，不伪造 Job/Attempt，不放宽来源授权与可见性。
- **显式治理工作链与隔离试验（#752）**：需立项治理（如显式调用获授权 `request_project_knowledge` 或 Skill 候选送评）时，Scheduler 创建独立 `project_knowledge_work` 与标准 Canvas，依次分派 maker、6×2 `case×arm` 独立 trial Job、evaluator 与 reviewer（均走现有 Job/Attempt/沙箱路径，不新增模型执行者，终态不触发业务 Hub/Report）：
  - 所有 trial 及历史项目批次阶段在[创建期隔离](../../apps/scheduler/src/domains/project-knowledge/job-isolation.ts)中取 stage 工具与已准入权限交集、关闭出网、清除角色预加载 Skill/MCP/共享资产；trial 另清空普通知识与全局 Skill 目录，仅读当轮 `evaluation_plan[].task_inputs` 冻结共同材料与本 arm 内容，rubric 仅对 evaluator/reviewer 可见；
  - trial 发布共享资产 JSON 并以返回真实 `version.id` / `content_sha256` 构造 `emit_fact` Evidence 引用；target comparator `fail` 可作对照，candidate target 及全部安全组须 `pass`，`retire` 目标 arm 为 `without`，`unexecuted`、缺环境或未知效果一律不得激活。缺少有效证据时保持 `needs_eval` 或阻断，不能只凭文字结论晋升；
  - reviewer 审查通过才在事务中切 active 指针，失败或重启依持久 assignment/receipt 恢复，未知外部效果不自动重放，治理 hash 变化使旧 work 进入 `blocked`。详见[工作与结算](../PROJECT_KNOWLEDGE.md#工作与结算)。
- **按版本评价与可恢复自动下架（#1219 / #1321）**：`record_knowledge_feedback` 仅持久化已接受 usage 反馈并返回 `{usage_ref, state: "recorded"}`（要求非空白 `reason`，可选 `adopted` 显式确认采用，缺评即未知，`outcome` 仅 `success` / `failure` / `inapplicable`），不创建 work、不阻塞主任务。正文或附件实质修改开启新一轮版本票池，仅改标题/关键词记录 `version_polish` 并沿用原队列。反馈事务和有界键集扫描均按条目所属项目读取阈值，未覆盖的字段继承全局设置。活跃版本确认采用后给出负评的独立根任务数达标，或扫描确认闲置到期时，内核自动置 `retired` 并落审计，立即停止向新任务推荐；宽限期内可恢复，历史版本、引用与共享字节保留且物理删除始终关闭。详见[按版本评价与自动下架](../PROJECT_KNOWLEDGE.md#按版本评价与自动下架13212026-12-02)。

现有知识集成测试使用合成 Job/Attempt 与 Evidence 验证状态机与权限门，不等同于真实沙箱或模型收益证明。

## 人工等待、续做与平台门禁

### 人工等待后的新执行（#1074 / #1180）

- **等待回收与普通准入续做**：人工响应超时仅记 overdue。CLI 退出后宿主暂停本轮新进程并有限保存工作文件；原 worker/Attempt 可信销毁并原子结算 `agent_run`、撤销 grants 后，Attempt 进入 `interrupted`，Job 保持 `waiting_human` 且不占用执行槽，也不保留任务队列 FIFO 席位。回复先持久保存，再经原 `Canvas → 预算根 → Job → Attempt → 请求` 锁与共享准入写唯一 successor；Dispatcher 重验 owner、断点、快照、暂停/取消、效果、期限、累计额度与实时目标授权（升级保全为任务暂停的旧 `waiting_human` 仅保存回复，不绕过暂停门；仅 `claimed` / `provisioning` / `running` 排除升级暂停投影）。
- **structured 新会话与文件清单 v2**：当前续做模式是恢复业务文件、累计已 ACK 文字决定与有界上下文的 structured 新会话，原 Session 仅作归档证据。累计有效执行时间暂停于可信回收，不扩展原 repair deadline。业务文件清单 v2 仅恢复所有者读写及原所有者执行能力（`0600` / `0700`），上传前校验路径、上传后核验内容与权限，任一失败阻断启动。完整边界见[人工续做](../HUMAN_CONTINUATION.md)与 [ADR 0022](adr/0022-human-continuation.md)。
- **历史 failed 显式续做与预算归属**：#1074 的显式历史续做以原 Job 为唯一预算 owner，新执行、回执与用量归新 Job；全部跨 Job 请求/token、修正次数/revision、原硬期限与累计有效执行时间沿原账本累计。管理入口先幂等保存回复，交接与审计同事务提交，Plan 新派发额外占名额，缺证据返回稳定 409；锁序保持根锁先于执行 Job，Canvas 操作先锁 Canvas。见[历史 failed 显式续做与原预算链](../HUMAN_CONTINUATION.md#历史-failed-显式续做与原预算链)。
- **可行动人工请求与待办投影**：新人工请求的 `guidance` 契约和长度范围由[接口规范](09-interface-specs.md#可行动人工请求2026-11-09)定义。Hub 动态提示、固定 Control Skill 与内置角色示例须给出具体动作、回复方式/选项及回复后业务计划，严禁索要聊天凭据或杜撰配置入口。Job 列表只为 `waiting_human` 项复用 `readCompletionExecutionState` 做有界状态读取；同 Job 的人类节点与等待投影归并为一个人工待办，独立 unknown effect 对账项仍单独保留并优先呈现。宿主消息账本、恢复准入、Agent ACK 与 Job 完成语义不变，详见[可行动人工请求与待办投影](../AGENT_REPAIR_LIFECYCLE.md#可行动人工请求与待办投影)。

### Kernel 平台门禁出口（#1002 P0-3）

现有 Reaper 在超时、孤儿、取消等生命周期判定后，[有界轮转重核活动 Hub](../../apps/scheduler/src/domains/job-lifecycle/hub-platform-stop.ts) 的完整 stopped objective 或真实完成修正次数/token/deadline 耗尽情况：

- **归属锁与停止范围**：在 `Canvas / Job / Attempt / lease` 归属锁内仅结束本 Hub 并撤销 grants，随后复用原清理流程；当前 Hub 节点投影固定原因、`inconclusive` 与下一步，并跳过该停止事件的 Plan/Canvas 自动推进。只有普通 Hub、无其他非终态同伴且 root 仍可运行时才暂停 Canvas/root；directed Hub、同伴与分析完成/报告 root 的共享状态保持不变。
- **预算核验边界**：预算来源须核对原版本/拒绝结果、Job-scoped receipt ID、同 Job dedup 与 Attempt 绑定，并验证原 repair owner 授权当前执行，不按未知状态或外来历史计数。不新增模型 stop operation、服务、定时工作流或账本，不把资源清理当作用量或成功证据，也不使用 directed grant 停止 target；已接受 human/完成、人工等待与不确定用量予以保留，失败项轮转至后续 tick 重核。

详细边界与注意力评审见[Kernel 平台门禁出口](../AGENT_REPAIR_LIFECYCLE.md#kernel-平台门禁出口1002-p0-3)。真实 Reaper/SQL/Control 拒绝与隔离历史回归接入 `ci:integration:completion-recovery`（工程验收以最终 SHA 的 GitHub Actions 为准，不代表原 P0-3 全部交付）。

### 共享文件的维护与中断恢复（FR-ASSET-004）

[平台维护门](../../apps/scheduler/src/index.ts)开启时启动[预留回收](../../apps/scheduler/src/domains/shared-assets/upload-storage.ts)。停止时取消后续轮次，已开始的事务仍按其提交结果对账。

- 预留事务在配额锁内复核授权，再比较历史、核算字节。提交事务重新复核授权。两次检查之间不持有授权锁。原件在上传预留的行锁下写入。进程中断或提交结果未知时，先查预留和原件索引，再决定能否删除本次独占副本。回收跳过正在使用的预留，单个后端错误不阻断其他文件。未确认删除的副本继续计入配额。
- [识别线程](../../apps/scheduler/src/domains/shared-assets/recognition.ts)串行处理独立字节副本，上传或升版时同步产出单轨自动分类（`kinds` / `platforms`）并立即生效。超时或线程报告内存超限时按本版规则记录 `limit` 且不阻塞主任务写入；用户如需调整分类，通过单轨人工覆盖（`manual_override`）生效并可一键撤销恢复为自动结果。
- [共享文件页面](../../apps/web/src/SharedAssetsPanel.tsx)在翻页和重新读取多页时核对 `result_revision`（仅保证版本成员与顺序一致，不作为保留行的元数据快照；从旧行打开或保存详情时一律以最新读取的 `GET /shared-assets/:id` 摘要、校验值与分类修订为准）。[分页读取](../../apps/web/src/shared-asset-directory.ts)只保留相邻三页。正常前后翻页各读一次。发现变化先丢弃本次未显示的结果，再按原筛选重读要显示的范围；原范围已消失时定位到最后一个有效页。只自动重读一次，重新取得的第一页决定本次修订。旧首尾版本同时离开可见范围时标出新范围，焦点仍在翻页按钮时移到首行。重读后续页再次变化或返回残页时，保留上次完整列表并允许原方向重试；失权时清空列表和详情，筛选切换后忽略旧响应。

## 非正常路径

| 触发 | Scheduler 响应 | 结果和后续 |
| --- | --- | --- |
| 无效 token、Job 不属于项目、operation 不在 allowlist、不可见节点或坏 schema | 所有 operation 先做 token/operation/schema 检查；mutating operation 在 event-ingestion 事务内再次锁 Job 并核验 scope、引用与语义状态，失败回滚整笔副作用；按类别返回 401/403/409/422，模型可修正项带 RepairFeedback | 不提交部分事实或外部效果；永久越权不可重试修复 |
| 同一 `Idempotency-Key` 重复且输入相同 | 所有 operation POST 均要求 UUID key；只读 operation 走接口层缓存/冲突检查，mutating operation 另由事件/effect durable dedup 保护 | 调用方安全读取结果；同 key 异 operation/input 返回冲突 |
| Hub 决策版本冲突（#2197） | `mark_job_done` 接收前复查版本。退出后在画布锁内再次校验，决策、子任务和 `done` 同事务提交。晚到的冲突整包回滚，原 Job 与 Attempt 记为失败 | [Hub 编排](../../apps/scheduler/src/domains/hub-orchestration/application.ts) 按源 Job 的唯一入队键至多新派一轮（2027-01-02 核对），重新读图，不重放旧决策。沿用暂停、目标、授权、预算和空闲门；定向恢复 Hub 或仍有未结算效果时不派。新一轮再冲突则记录停止原因 `hub_decision_revision_conflict`。 |
| 事件窗口或图查询预算耗尽 | 返回 429 或预算错误，反馈当前状态与剩余预算 | 用新的有界查询或延迟重试修复；不扩大 Job scope |
| OpenSandbox provision 拒绝或传输失败 | Adapter 在正常清理前提供固定诊断，首次 Job/Attempt 关联审计及来源引用同事务发布，原 Job GET 有界读回并重核归属/来源（重复保首份）；只追加诊断，不改 lifecycle/effect/预算，不存 SDK body/堆栈/env 或留失败容器 | 原错误、取消、迟到清理与 effect fencing 不变；未观察句柄不等于未启动，审计写失败不阻断清理；见[诊断边界](../OPENSANDBOX_1_2_UPGRADE.md#provision-失败诊断1002) |
| main 模型调用在连接/准入前失败且内核有持久 no-start 证明 | Pi 扩展与 DSH 治理包装层在同存活 Job/Attempt/Session 中重新生成关联请求；Gateway 在原 Job admission 锁内核验 owner/期限/预算/原回执并跨 token/Attempt 消费冻结恢复许可；空失败不留双 start，关闭 SDK 内部重试 | 不重启 Agent、不重放工具或未知效果、不退请求额度；收到部分输出、缺 no-start 证明、额度拒绝、Job 到期或退避不足时停止；见[同 Job 模型恢复](../MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9) |
| provisioning 在外部效果开始前已知失败 | 记录失败并按已知可重试策略决定新 Attempt；Job 进入失败或受控 retry | 仅明确安全的 provisioning 重试允许继续；不重复未知外部效果 |
| effect intent 已写但外部结果未知（如沙箱句柄/销毁回执缺失） | Attempt effect 标记 `unknown`，Job 进入 orphan/对账路径并保留 effect id | **禁止自动重放未知效果**；由对账或人工确认后决定下一步 |
| 已接受 done 后 CLI 再请求模型 | 仅对带结构化终态来源的精确 Gateway 完成拒绝放行原 Hub/done bundle：#947 补齐 `409` / `409:` 后接空格前缀及 Pi `message_end` 解码；#1015 在原生 SDK allowance HTTP 409 且类型精确匹配时以 Pi 私有宿主错误身份保留完成拒绝信号，隔离 SDK 同名异常；进程退出、缺终态、传输/诊断、语义失败与 Repair usage 拒绝不覆盖 | 不重试进程、不重放未知效果，仍过原 ingestion/lifecycle 门；见[CLI adapters](../AGENT_CLI_RUNTIME_ADAPTERS.md#runner-failure-provenance-919) |
| 运行结束但本地未观察到 done，或运行器失败 | #951 在归档前追加受权限保护的 `run.completion_diagnostic`，含当前 Attempt 产出归属、原完成回执元数据与最后持久化工具类别；缺 done 用 `AGENT_COMPLETION_UNOBSERVED`，真实 runner/语义错误不被替换 | 有产出不升级成功；未知读取/归属不记为零，不授予重发或新代际；见[完成失败诊断](../AGENT_REPAIR_LIFECYCLE.md#完成失败诊断候选951) |
| 用户取消或 deadline 超时 | 以状态 CAS 收敛 Job/Attempt，停止 lease，撤销 token，执行可重复清理 | 迟到回调不能复活 Job；清理自身若未知也保留 `unknown` 记录 |
| Scheduler 重启 | preparing 且无 effect 的 Job 可回 `pending`；已发 intent、未结算或有外部句柄的 Attempt 走 `unknown`/`orphan` | Reaper/reconcile 先对账再清理；不把「无日志」当作「无效果」 |
| Agent 调用 `request_human` | 预检前后校验终态互斥并转 `waiting_human`；归属锁内有界毁沙箱、原子撤旧 grants 并结清 pending `agent_run`（外来零 destroy，失败/unknown 不结清）；#1011 在 HTTP ready 后轮转重入清理；回复/忽略验冻结策略，有修正根建 `resume-frozen` 代际（见[交接](../AGENT_REPAIR_LIFECYCLE.md#人工等待修正链交接1012)） | ACK 与 injected 分离；仅独立预算到期、全效果结清且无对账进展时 `failed/human_timeout`；未结清效果保等待（见 [#946](../AGENT_REPAIR_LIFECYCLE.md#人工等待超时与未结清效果946)） |
| Verify 等待证据、回到 `rework` 或进入 `needs_human` | Verify 域拥有 round 状态；Agent 合法 verdict 为 `confirmed` / `rework` / `needs_human` / `refuted`，Scheduler 可按收敛政策记为 `inconclusive` | 不以 Agent 总结替代证据门；不可判定结果显式保留 |
| Research 失败 | 在研究 run 中记录失败；savepoint 不回滚主 Finding/Report | 可重新发起有界研究，不修改 Verify、严重性或 Fact 状态 |
| Report 失败或输入变化 | 保留旧成功版本，记录当前版本失败或追加新版本 | 报告投影失败不改写内部 Artifact/Finding/Evidence |

Attempt 的 `job_attempt_effects` 严格遵循先 `effect_pending` 后 settlement，只有代码明确标记为安全的清理效果可重放，未知效果始终进入对账或人工路径。所有控制流与清理路径必须写审计并释放设备租约、共享资产卷、token 与沙箱资源。

Gateway `503` 仅在内核明确证明请求尚未启动时可降级；`unknown` 或 `pending` 必须硬失败，provider 5xx 文案不构成外部效果 authority。

### 数据库锁序、共享卷与完成恢复（#871/#873/#874）

- **画布广播（#1664 / #1671）**：订阅绑定具体 Attempt；广播载荷经 `compactCanvasBroadcastPreview` 压缩为有界紧凑结构化摘要（上限见 [`CANVAS_BROADCAST_PREVIEW_MAX_CHARS`](../../apps/scheduler/src/canvas-updates.ts)，剥离凭据形字段并附 `graph_query` 按需回查提示，同时对全量原始负载保持 `payload_sha256` 幂等摘要，并跳过向 `verify`/`system` 订阅者广播 maker Finding）。每个目标按 Canvas、按 ID 排序的来源和目标 Job、目标 Attempt 的顺序锁定，核对画布归属、活动状态、取消标记及订阅后，在同一事务写入 `planned` 和投递效果。仅发送前已回滚的数据库冲突可有界重试，每次重查原订阅。耗尽后记录来源节点、来源和目标 Job、Attempt 及阶段，继续处理其他目标。运行尾段在 `closeStdin("terminal_result")` 与 `encodeShutdown` 前同步摘除入站广播与人工消息订阅（保留控制面 handler 至 `finally` 退出）。提交后才发送；仅在调用底层传输前命中宿主不可伪造写前证明（订阅失效或带模块私有品牌校验的 `StdinClosedBeforeWriteError`，且人工消息无工作区附件写入）时将广播/人工消息记为 `failed`、效果结算为 `settled(external_effect=false)`；凡已向工作区写入附件、非宿主伪造错误、发送后或结算结果未知时均不重发并保持 `unknown`。若连 `unknown` 也无法写入，记录 `unknown_settlement`，残留的 `planned` 与 `effect_pending` 禁止自动重放或判成功。见 [投递实现](../../apps/scheduler/src/canvas-updates.ts)、[并发回归](../../apps/scheduler/src/canvas-updates.integration.test.ts)、[人工消息绑定回归](../../apps/scheduler/src/human-message-binding.integration.test.ts) 和 [运行时尾段回归](../../packages/runtime-sandbox/src/opensandbox-pty.test.ts)。
- **图锁序与 claim 分页**：涉及图投影的事务按 `Canvas → Job → Attempt → effects` 获取锁；节点/边触发器同样锁 Canvas，禁止在持 Job 锁后再更新节点。claim 按有界 keyset 候选页独立成事务，每页重新获取 claim advisory lock 并读取平台暂停、活动数与配额；先排序锁 Canvas，再锁 Project/Job/Attempt 核验 scope 与调度条件，仅成功领取计入配额（忙锁候选不占槽）。需续扫时先提交释放本页锁，下一页按同一锁序重来。context 的 Job-only 写入在同一 `Job → Attempt` 事务更新两份投影。仅已回滚纯数据库事务可按 [DB conflict helper](../../apps/scheduler/src/db-conflict-retry.ts) 有界重试；Gateway 在 admission 提交后只向上游发一次请求，不重放请求或未知效果。
- **工具进度投影与事务冲突重试（#945）**：工具活动进度投影复用 [Canvas-first writer](../../apps/scheduler/src/domains/canvas/job-tool-progress.ts)，同事务先锁 Canvas 再按 Canvas/Job/`node_type` 更新 `last_progress`（保留其余 body，Canvas 缺失不回退 Job-only）；该可选 UI 投影失败不替换 Agent 结果，仅对已回滚纯 DB 写入做有界冲突重试。`ci:integration:canvas-lifecycle` 含真实 PostgreSQL 负对照，`ci:unit:executor-real` 覆无服务边界。同一冲突重试器已接入 Job 创建、任务画布创建与 deferred 语义预检三个纯数据库入口：`40P01` / `40001` / `55P03`（含 cause）原样抛回事务边界（`25P02` 本身不证明安全重试），耗尽保留稳定错误码与 operation 指标。
- **Report 混合 I/O 拆分、确定性单项直出与纯 SQL 收口（#945）**：Task/Finding Report 在同一 SQL 事务冻结精确 JSON 字符串（`task_report` 冻结输入经 [`compactTaskReportInputForFreeze`](../../apps/scheduler/src/deterministic-finding-report.ts) 去除 `findings` 与五类分类桶的重复序列化，定稿时无损还原且兼容历史快照）、SHA-256、scope/version/URI，随 Job 与 Report 行提交，不在事务内建目录或写文件。Dispatcher 在领取提交后、runtime I/O 前调用[输入投影](../../apps/scheduler/src/report-input.ts)校验摘要与 Job 身份后发布文件（同摘要复用，异摘要失败并保留旧文件）；单项 `finding_report` 默认走免 LLM 沙箱的确定性直出路径（[`deterministic-finding-report.ts`](../../apps/scheduler/src/deterministic-finding-report.ts)，严格经 `claimed → provisioning → running → succeeded` 状态机收口，仅 `task_report` 或显式 `llm_polish=true` 时拉起模型沙箱）；Executor 与报告模板读同一 SQL 冻结字节并重核 Report 身份，历史缺字节 Job 拒绝执行。Verify 终态恢复与 orphan 收口由此成为纯 SQL 边界并复用 `withOperationConflictRetry`（按 `Canvas → 当前 Job → 全部 Attempts` 加锁重核 scope/终态）；token 撤销、资源清理、输入投影与模型运行保持在重试之外，成功报告输出文件生成仍为混合 I/O 不整体重试。
- **任务硬删除与归档（#904 / #917）**：复用 `claim advisory → Canvas → 排序 Job → Attempt/effects` 锁序，保留判定与数据库取消同事务提交；命中知识治理回执、版本、评估或设备租约历史时在取消前拒绝。调用方通过 `deferProvisionInterruption` 将 provision abort / provider cancel 延后至事务提交成功后执行，避免取消 CAS 后 SQL 失败误改外部 runner。
- **共享资产生命周期锁（#871）**：[共享资产生命周期锁](../../apps/scheduler/src/shared-asset-lifecycle.ts)以独立 PostgreSQL session 串行同 Job 的 prepare 与 cleanup，不占业务连接池等待外部 provision。prepare 要求当前最新 active Attempt，持锁至 runner 验证只读挂载并提交资源绑定/running CAS；旧 finally、Reaper 与扫描器获锁后重读归属，active 或新 Attempt 拒绝删除。Docker volume/helper 按独立 generation 命名，cleanup 固定资源快照并重验许可与标签，helper 按不可变容器 ID 清理、卷非 force 删除（见[跨 Attempt 共享卷生命周期](../SHARED_ASSET_BLOB_STORE.md#跨-attempt-共享卷生命周期871)）。
- **CAS 复用卷（#2147）**：同一独立会话按卷名持共享锁，贯穿准备和只读挂载交接。复用不签发每作业卷回执；失败时不得用每作业卷缺失证明未交付。回收事务须取得同名排他锁，并在连续空闲到期后再次核对容器挂载。见[共享资产专题](../SHARED_ASSET_BLOB_STORE.md)。
- **Attempt 续租隔离（#871）**：[Attempt lease helper](../../apps/scheduler/src/attempt-lease.ts) 维护精确 registration 与 stop closure，旧 finally 不删新 timer；alive 探测后在短 `Job → 最新 Attempt` 事务复核 active/cancel 与双 sandbox 绑定，旧 tick 不续后继 lease。
- **受治理完成恢复（#874 / #903）**：完成被未知效果或未知修正用量阻断时，负回执与宿主恢复事实同事务落库，原 key 重放保持原结果。Reaper tick 按有界 keyset 扫描恢复根、冻结原 deadline 与有限 wake，不自动对账；仅带冻结引用的去重 Hub 可提出 `reconcile_effects` 或 `stop`，经原 Control/语义事务复验权限、scope、快照与证据 CAS（中断、缺句柄或零 unknown 不证明资源停止）。
- **完成恢复引用与验收基线**：原会话仍活动时重新完成仍过全部既有门，新执行代际与 stale Hub 退出见 [#903 生命周期](../AGENT_REPAIR_LIFECYCLE.md)；pause、auto-stop、人工与 Verify 等待保持权威。详见 [FR-CTRL-010](01-system-specification.md#fr-ctrl-010-完成未知效果的受治理恢复)、[ADR 0015](adr/0015-governed-completion-recovery.md) 与[专题](../REPAIR_FEEDBACK_DONE_REPAIR.md#completion-recovery-v1)；main `616d7a36` 基线工程验收见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)。

### 共享资产目录与版本绑定

作业快照保留获准查看的完整候选目录。[创建作业时](../../apps/scheduler/src/domains/shared-assets/job-selection.ts)始终绑定显式输入、初始交付和关联来源。只读目录和独立复核等隔离模式不额外绑定普通候选。普通 Worker 只预先绑定一部分候选，上限见 `DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT`。[按需交付](../../apps/scheduler/src/domains/shared-assets/on-demand-delivery.ts)确认成功后补记版本绑定。目录中可见的候选仍须通过交付时的权限复核。

### 自动清理归属与共享资产只读探针（#307 评审补齐）

- **沙箱与独占卷归属核验**：双 canonical UUID 标签仅用于定位资源，不能证明资源属于当前部署。扫描沙箱清理须以本库 Job/Attempt 及已记录 sandbox 绑定核验归属，缺失、冲突或查询失败时不删除。每作业 Docker 卷或 Kubernetes PVC 确认需要分配后、创建前由 Scheduler 记录含 `jobId` 与 `generation` 的分配回执（`shared_assets.allocate_docker_volume`）。Kubernetes 将编号写入 PVC 和播种 Pod，准备结果、按需交付、对账、删除均核对该编号。扫描时按卷标签回执编号查本库 `audit_logs` 主键核对写入方、操作、`jobId` 与 `generation`：
  - 新分配带回执卷在 Job 行已删除时可自动回收精确卷；错配或伪造回执触发 `unknown_owner` 冲突拒绝并计入 `deepsonar_cleanup_skipped_volumes`；
  - 缺少本库回执的历史存量卷（如 #1489 既有旧卷）在 Job 不存在时永久保留、绝不自动删除（需人工核对后手动清理），独立计入 `deepsonar_cleanup_untracked_volumes` 而不刷冲突告警；Job 仍在库中的无回执卷按本库 Job 生命周期核验；
  - 前提为单个 Docker daemon 由单一数据库谱系独占管理；与原库共享 daemon 的克隆/恢复库未额外绑定安装/宿主作用域前，禁止共享 daemon 自动回收。
- **上传探针回收（#2032）**：[上传探针](../../apps/scheduler/src/opensandbox-upload-probe.ts)使用有限租期、独立的双 UUID 和 `deepsonar.probe=upload-circuit` 标记。超时取消创建，迟到的句柄只销毁和关闭，不再写文件。直接销毁失败时，[周期扫描](../../apps/scheduler/src/resource-cleanup.ts)只在沙箱 ID 和双 UUID 都匹配本进程保留的失败记录时，才用原客户端重试该句柄的销毁。缺少句柄或进程重启后由宿主按租期回收，标签不授予删除权限。
- **启动/周期扫描与精确清理隔离**：启动指标与周期扫描复用同一[历史 Docker 卷只读归属核对](../SHARED_ASSET_BLOB_STORE.md#历史-docker-卷只读归属核对1489)清单逻辑（`untracked` 不增加 `unknown_owner`），本库已知终态资源按原生命周期锁与重核规则回收，不以「当前库不存在」为删除授权。管理或执行生命周期确认的精确共享资产清理保留原语义，扫描路径不得借用该入口追认未知归属。
- **共享资产只读发布子树与 guest 探针（#307 / ADR-0033 阶段 C）**：要求冻结挂载路径唯一、挂载选项明确包含 `ro` 且不含 `rw`，同时在双运行时强制施加 `subPath = published` 并探针验证来宾 `/workspace/.deepsonar/shared` 内不存在 `staging`、`host-meta`、`volume-meta.json` 或 `.staging`，任一不满足立即 fail closed 进入既有 provision 清理。探针仅证明 guest 观察到的只读与发布子树边界，不认证远端挂载来源，也不以 Scheduler 本地 inspect 替代执行端证明。运行中按需交付统一写入 `job_attempt_effects`（`effect_kind = 'shared_asset_deliver'`，`replay_policy = 'never'`），中断后的 `effect_pending` / `unknown` 仅允许只读对账，严禁自动重放。Kubernetes 逐容器资源强制证明仍记于 [D-10](12-risks-and-tech-debt.md#2-当前实现债务)。行为回归沿用 `runtime-cleanup`、`job-lifecycle`、`dispatch-limits` 与 `runtime-sandbox` 现有 Actions 入口（未执行生产清理或真实模型任务）。

### 操作员效果结清（#899 / #1002 P1-9）

FR-JOB-005 的人工结清路径复用 `job_attempt_effects`：同一 UPDATE 排除 active Attempt 并仅写未结清行，已结清证据不可覆盖，不改变 Attempt 计数或 replay policy。CLI 将本次单条写入结果与独立全局计数分开，计数失败不得宣称已清空；字段与退出契约见[部署说明](../../deploy/README.md#未知效果的人工结清899)。

Management API 的[单条效果结清接口](../../deploy/README.md#管理-api-的单条效果结清1002-p1-9)（#1002 P1-9）复用同一内核，在 `Dispatcher → Canvas → Job` 锁内重验资源与执行归属，拒绝活动或排队目标并对原生效果锁使用有界拒绝。同 key/payload 重读已存结果，不改变 replay policy、Job/Attempt、历史预算或 unknown ledger；认证主体与人工依据保存于原 effect，无新状态机或控制通道。回归复用现有 recovery CI，工程验收以最终 SHA 的 GitHub Actions 为准。

### 维护升级与业务执行的交界

普通平台暂停仍允许入队；[维护升级](adr/0008-maintenance-candidate-upgrade.md)额外引入数据库身份隔离，按「只读核验 → 暂停/排空 → 旧身份 `NOLOGIN` 与会话清退 → 验证备份 → 候选重建 → preparing 服务与节点验证 → 激活」推进，不得以中止 Job 伪造排空。目标 preparing 状态关闭业务 HTTP/WebSocket 与后台任务，世代或版本不匹配时保持关闭，以数据库隔离保证旧节点无法写入。

中断续做读取固定目标 journal，重复步骤前核对实际回执；激活前失败回源并保持暂停，激活成功或结果不明时禁止自动回切旧数据。维护状态机、宿主/受管 SSH 与显式恢复领取均已实现；schema 61 → 62 的 16 项 Compose 场景与独立知识后台停写场景已通过并清理，历史基线与隔离环境见[升级演练](../../deploy/UPGRADE_REHEARSAL.md)（不等同于 Windows Docker 全流程、断电或真实模型验证）。

### 覆盖前沿收口与乐观锁联动（#1579）

- **行锁状态迁移与跨画布校验**：工作角色通过受治理 Control API `upsert_coverage_items` 在当前 Canvas 登记与推进暴露面分母；Scheduler 按排序后的 `item_key` 逐条 `SELECT ... FOR UPDATE` 校验合法状态迁移并核对 `evidence_fact_id` 属于当前 Canvas 的 Fact 节点，同事务记录 `coverage` 语义事件。`verify` / `report` 系统角色禁止写入覆盖前沿。
- **收口门与乐观锁**：仅当用户 CAS 锁定的 `PlanObjective.completion.convergence_mode === "coverage"` 且预算未耗尽时，`evaluateAnalysisCompleteGate` 在存在 `untested` / `in_progress` 条目时附加 `coverage_frontier_incomplete` 阻断并向 Hub 返回有界五态汇总 `RepairFeedback`；`reachability`（默认）不触发覆盖门阻断。`canvas_coverage_items` 关键列纳入 `hub_decision_revision` 摘要。当前任务接手其他来源的条目时，`coverage` 事件保留改写前的版本字段。当前任务的版本仍以最近一次外部写入为准。覆盖前沿仅作辅助规划与收口视图，绝不替代 `goal_review` 与独立 `Verify` 硬门。
- **重置与历史保留边界**：`canvas_coverage_items` 属于当前画布运行态视图，不纳入不可删治理留存；`POST /tasks/:canvasId/retry` 与硬删除调用 `wipeCanvasRuntimeData` 时在删除节点与 Job 前同事务清空本画布 `canvas_coverage_items`，防止断开 `evidence_fact_id`/`source_job_id`/`last_job_id` 引用的旧状态残留在新轮次视图中。重试前置拒绝或事务失败回滚时，旧覆盖条目及其节点/Job 引用保持完整。

# Plan 缺口投影与操作员证据绑定（#775 A）

> 状态：**as-built（A 审计可见性与操作员判据绑定、#767 可选目标评审关联、C/v2 执行型闭环、#1589 自主默认预算 DAG 与独立人工签收门开关）**；B/v1 仅保留只读历史，新写入与执行仅允许 C/v2。真实模型效果与非模型语义质量未验证。
> 同步日期：2026-12-28

## 读取与报告

### 冻结输入与容量上限

- 任务报告的冻结输入 `plan_gaps` 从同 Canvas / 项目、且 `type` 不为 `report` 的 Jobs 中读取既有 `plan_protocol`（不跨项目读取关联）。
- 最多纳入最新 **32 个 Job**，累计条目不超过 **65,536 UTF-8 bytes**；超限时显式标记 `truncated`。
- 原始 prompt 不进入投影；模型声明的 `from` 仅作为 `proposed_input_refs`，不构成证据或授权。新 Plan 清空旧结果，`PlanResult.execution` 必须唯一引用当前 raw Plan 的 `task_id`。

### 判据内容身份与只读查询

- 每条审计记录保存来源 Job、审计来源、`updated_at`、审计内容 SHA，以及目标、`CompletionPolicy`、输出、依赖、裁剪和模型 `execution` / `outcome` / `termination`。
- 系统以规范化 raw Plan 内容 SHA 标识判据版本：`completion` 对应 `completion.description`，`output-N` 对应 `required_outputs` 的稳定位置（版本变化须重新确认）。该标识仅表示内容身份，不是新派发协议，也不证明目标代码 commit、外部环境或用户需求版本。
- `GET /jobs/:id` 的 `plan_gaps` 向管理客户端提供判据版本与文本，该入口仅做只读审计，判据默认状态为 `unbound`。
- `GET /canvases/:id/facts/:nodeId` 返回当前 `plan_criterion_source`（内容 SHA、来源 ID、`eligible` / 原因）及最近 **32 条** `plan_bindings` 审计（超限标记 `truncated`）。
- 报告与 Job-scoped `plan_gap` 读取均会重算绑定的当前有效性；历史绑定本身不证明当前仍有效。

## 明确的操作员评价

### 提交契约

- 既有 Fact verification `PATCH`（需 `jobs:control` 权限）可附带 `plan_binding`，且必须同时提交 `verified` 与非空 `note`。
- 调用方显式指定 Plan Job / 内容 SHA、`criterion_id`、当前证据 SHA、`expected_binding_id`（首次为 `null`），并给出 `assessment`（`satisfies` / `contradicts` / `inconclusive`）与 `observation`（`positive` / `negative` / `unspecified`）；`note` 作为 `rationale` 固化在该次审计内。
- 授权操作员对「证据是否满足此判据」承担语义判断责任；平台只校验证据来源与内容身份，不从关键词、`confidence`、模型 `done` / `complete` 或 Fact `verified` 单独推断满足。

### 审计落库与锁序

- 绑定复用 append-only `audit_logs` 的 `canvas.fact.plan_binding` 事件，记录 `binding_id`、Plan / 判据 / 来源内容 SHA、Fact 验证 epoch、来源 Job / Attempt / event / Artifact revision / Evidence IDs 与明确评价。
- Fact 行锁串行化并发修改，`expected_binding_id` 拒绝过期改写，相同完整决定的重试保持幂等。
- 所有 Fact 信任更新（含不带绑定的撤销 / 重验）均先锁 Canvas 以与报告冻结串行；带绑定时统一按 **Canvas → Plan Job → Fact** 锁序（Fact 查询显式 `FOR UPDATE OF n`，避免隐式反向锁 Canvas），Plan 行加共享锁防止确认期间更换计划。
- 审计写入与 Fact 信任更新在同一事务中完成，审计失败整体回滚。不新增 schema、Job 终态、执行账本或模型通道。

## 来源与失效

### 证据来源链与读取预算

- **权威来源链**：Fact 来源通过 `body.artifact_id → 当前 emit_fact Artifact → 同 Canvas / 项目 Job → 语义事件 → Attempt` 解析，不依赖可能为空的 `Fact.job_id`。仅接纳成功 Job、成功 Attempt、未被 `superseded` 的 Artifact 且无 `pending` / `unknown` 外部效果的来源；报告 Job 不能作为分析证据。
- **留存字节校验与配额**：每条 Fact 最多绑定 **8 个 Evidence**，URI 须指向该 Job / Attempt 下的留存相对文件，且与 finalized manifest 唯一条目、声明 SHA、文件长度和实际文件 SHA 一致；不访问任意 URI、远端服务或符号链接。单文件上限 **2 MiB**、manifest 上限 **256 KiB**，单次证据读取或整份报告共享 **8 MiB** 预算。缺文件、错误或超限均记录不可用原因，不降级为满足或阴性。

### 版本失效与状态汇总

- 重读时核对 Plan / 判据、Fact / Artifact 内容、事件、冻结 Job / Attempt 快照、Evidence 与实际字节的内容版本，以及 Fact 人工验证 epoch。证据变更、撤销、重新确认或计划变更均使旧绑定变为 `stale` / `blocked`；重新设为 `verified` 不会自动恢复旧绑定，须显式再绑定。系统无法自动感知未保存的目标仓库或外部环境变化，操作员须将适用范围写入判据与 `rationale`。
- 每个判据最多合并最新 **64 条** Fact 绑定：未知格式或截断 fail closed 为 `insufficient`；正反当前评价并存为 `conflict`；`blocked` / `stale` / `insufficient` 不得被正例掩盖。无绑定为 `unbound`，不等于「尚未执行」。整体 Plan / Task 完成判定仍为 `unknown`；`negative` 仅表示操作员对当前证据的明确观察，不代表平台自动证明不存在问题；Finding `confirmed` 仍由既有 Verify 规则决定。
- 报告将确定性缺口章节前置到模型正文之前，防止损坏的 HTML 注释或代码围栏隐藏缺口信息。相同冻结输入保持幂等；刷新报告按当前有效性生成新输入版本，不回写旧报告，也不新增自动轮询或自动重生成。

## 验证与剩余范围

- **自动化入口**：`pnpm ci:unit:plan-protocol` 覆盖提案边界、聚合 / 失效、真实留存字节与路径预算；`pnpm ci:integration:plan-protocol` 在隔离 PostgreSQL 覆盖管理 API 权限、作用域、并发 CAS、重试、撤销重验、内容 / Artifact / Attempt 失效、审计失败原子回滚与持久重建。两者均已接入 CI。
- **验证边界**：离线合成样本仅验证来源与状态机检查，不代表实际漏洞任务或真实模型收益评测。环境缺失缺乏统一可信事实字段，不能自动认证；独立语义充分性、目标仓库 baseline 与真实模型效果仍未验证，不能以离线样本替代质量验收。
- **契约边界**：原绑定不依赖 `task_contract`；显式关联目标评审的绑定须额外满足下节的契约一致性。

## 可选目标评审关联（#767）

操作员可在既有 `plan_binding` 中显式附加 `goal_review`：

```text
review_artifact_id: <目标评审 Artifact UUID>
task_contract_sha256: <整个冻结任务契约摘要>
criterion_ids: [<显式选择的任务判据 ID>]
expected_review_sha256: <当前评审依据摘要>
```

### 约束与失效规则

- **附加来源约束**：`goal_review` 仅强化现有 `operator_attestation`，不引入新 authority。操作员必须在 `note` 中对所选任务判据是否覆盖该 Plan 判据的自然语言要求负责，禁止按索引、文本相似度或同名自动映射。原始 Fact 仍须 `verified`，原有 `jobs:control` 权限、来源证据、版本 / CAS 与完整 Plan 完成门全部保留；未选择关联的合法绑定继续沿用原规则，不增加全量任务人工门。
- **完整集合重验**：选择关联时，Plan owner 必须冻结同一完整契约。系统读取并校验相关评审的完整有效集合，不允许只挑正向评审绕过矛盾；关联契约、来源、证据、Attempt、评价或摘要任一变化即令绑定失效，且不静默回退为无关联绑定。评审读取与既有证据检查共用有界预算，不完整或超限保持 `insufficient`。全部必要 Plan 判据仍须通过原 `complete` 门，单项任务 `criteria_satisfied` 不会自动完成 Plan。
- **程序规则过滤**：程序规则附加评审不扩展 Plan 通用判据映射；`goal_review_options` 过滤 `program_rule:<ruleid>`，禁止将该 ID 映射到 Plan，程序规则满足也不授予 Plan 完成或提交资格。

### 摘要版本边界与验证

- 执行证据绑定采用 `content_schema_version: 2`，摘要显式排除 `manual_verification` 与 `verification_status`，防止仅修改人工验证注释破坏执行证明身份；Fact `rejected` 仍拒绝，Plan 所需 `verified` 授权继续独立检查。
- **兼容边界**：旧 v1 摘要按当前契约严格拒绝（保留历史记录、不回写、不自动转换或授新权）；必要时须重新产出 `task_result` 与独立评审，旧 assignment 不得静默改绑（#797 / #798 已落地，部署前须核对既有证据版本）。
- **接纳回执边界**：#795 的持久接纳回执仅恢复原接纳结果与可恢复原 Attempt，不证明最终结算成功；接纳后若关联评审失效，最终完成门仍须拒绝。真实路由与 PostgreSQL 完整链回归见 [完整链测试](../apps/scheduler/src/task-plan-review.integration.test.ts)（覆盖 `delivery` / `negative_result`、原绑定、冲突 / 失效、旧摘要及接纳后失效）。 当时该套件通过 9 项（含顶层套件），组合 CI 以对应 PR 最终记录为准。

## #775 C：执行型 Plan v2 闭环（as-built）

本节描述当前生效的 Plan v2 执行语义；后文 B/v1 章节中的「单步」「每 Canvas 至多一次」等约束属于历史边界，不适用于 v2，也不作为 v2 兼容输入。

### 用户目标与路线身份

- **创建时声明目标与独立签收开关（#1002 / #1589）**：授权用户可在 `POST /projects/{id}/tasks` 直接声明初始 `plan_objective`（含可选 `require_operator_attestation`，默认 `true`）。Scheduler 先冻结 Finding protocol、网络策略与 compose 种子摘要，再用最终 title / target 计算 objective 输入 SHA，并在同一事务写入 Canvas 与 root（`origin="user"`）；初始 CAS 使用 expected revision `null` 或 `0`，无需二次 `PATCH`。省略 `plan_objective` 时创建期不写入目标，后续 Hub 可按任务复杂度自由选择普通 `submit_hub_decision` 或自主启用 Plan v2。后续输入漂移拒绝读取与执行，不自动重绑历史 objective，也不放宽冻结字段校验。对应创建、自主派生、首个 Job-scoped 读取 / 路线接纳、传输重放、compose 与漂移负例接入 `pnpm ci:integration:plan-protocol`。
- **目标修订 CAS 与接管默认目标**：授权用户可通过 `PATCH /tasks/{canvasId}` 提交严格 `plan_objective` CAS（含可选 `require_operator_attestation`，默认 `true`），也可在 Hub 自主启用 `origin="scheduler_default"` 后用 `expected_revision: "1"` 接管升级为 `origin="user"`。服务端在 Canvas 行锁内递增 `objective.revision`，保存目标、`origin`、`require_operator_attestation`、`CompletionPolicy`、生命周期预算、目标输入 SHA 与状态。objective 内部 `v:1`、`origin`、`require_operator_attestation`、`input_sha256`、`status`、`updated_at` 仅作读取 metadata，模型提交的 Plan 严格要求 `v:2`，不得回退使用 metadata。模型只能提交与当前目标完整 `goal` / `completion` / `budget` 恒等的 v2 Plan；目标修订不改写历史 Jobs / Attempts / 事件 / Artifact / 报告，也不重置已消耗任务数、轮数、无进展计数或 unknown-effect 账本，模型亦不得借新标题、新 key、`next_goal` 或路线理由弱化标准或重置预算。
- **路线修订 CAS**：v2 `submit_plan` 必须携带 `execution_route` revision，显式绑定 `plan_job_id`、目标 ID / revision、期望路线 revision（首次为 `0`，后续由 Scheduler CAS 单调递增）及期望当前 Plan SHA；v1 新写入一律拒绝。同一目标 revision 内已派发 task 的不可变 SHA 必须在后继路线中保留，仅允许调整未派发 task。用户 CAS 至新目标 revision 后，旧 Job 仍不可变并计入 lifetime 预算，旧输出不可作为新目标前置结果。

### 现有 Intent/Job 路径与依赖释放

- **统一物化路径**：接纳 v2 Plan 后，Scheduler 在同一事件事务内计算 ready tasks，并调用 `event-ingestion` 的共享 Hub Intent materializer，复用现有 Canvas 引用、角色、运行时镜像、CLI、Provider / model、Finding / Verify、快照、网络策略、共享资产、Intent 节点与边的准入及落库逻辑，不建立第二套 worker queue 或执行器。Plan task 的 scheduler-owned context 冻结目标 / 路线 / task SHA、分发事件及依赖输出引用。
- **依赖释放门禁**：`depends_on` 仅在前置 task 的 Job 与最新 Attempt 成功、当前目标 revision 与 task SHA 匹配、Fact / Finding 当前未拒绝、Artifact 为 `submitted` 且未 `superseded` 时释放。Artifact 与该 Attempt 的 fact / finding 事件必须携带一致的严格 `plan.output` extension，精确覆盖该 task 全部 `expected_outputs`；关联的每条留存 Evidence 须通过路径、finalized manifest、长度与实际 SHA 校验。单纯 Evidence 行、done-only、`PlanResult`、旧目标 / Attempt、未知效果或不完整来源均不能释放；该校验仅证明输出来源与留存，不替代操作员语义完成授权。
- **沙箱留存闭环与前置 `RepairFeedback`**：真实沙箱 Worker 的命名输出通过 `emit_fact`（`emit_finding` 不接受 `artifact` 字段，误传时立即返回可修正 `RepairFeedback` 指向 `emit_fact`）提交 `artifact.extensions["plan.output"]` 与 `/workspace/...` 证据文件。Scheduler 在落库前自动校验身份与预期输出名、读取工作区普通文件（单文件 1B..2MiB、单次 Attempt 最多 32 个文件合计 8MiB）、拒绝凭据原值与占位 SHA，并以 `kind: "plan_output"`（不进入 Session Viewer）原子留存到 `attempts/<attemptId>/outputs/<sha256>-<name>` 与 `manifest.json` 后改写 `evidence.uri` 与 `sha256`。`mark_job_done` 进入 `prepare` 预留前校验当前 Attempt 全部 `expected_outputs` 均已有效留存，缺失时同会话返回可修正反馈；当 `acceptedCompletionSupersedesRunnerFailure` 成立时，`evidenceWriter.finalize` 不将已被接纳完成覆盖的运行报错写入 `manifest.capture_error`。

### Job-scoped objective 读取与首个 Hub submit

- **适用范围与自主启用（[#910](https://github.com/SummerSec/DeepSonar/issues/910) / [#1589](https://github.com/SummerSec/DeepSonar/issues/1589)）**：未声明持久化 `plan_objective`、无活动 Plan basis 且无历史显式 Plan owner 的普通任务，由 Hub 按任务复杂度自主决定编排方式：简单任务继续通过 `submit_hub_decision` 提交 Intent 或 complete，未启用 Plan 不构成人工阻塞；多阶段依赖任务可调用 `graph_query(kind=plan_objective)` 获取内核按项目规则派生的默认目标（`origin="scheduler_default"`、`require_operator_attestation=false`）并通过 `submit_plan` 原子落库与派发。已有持久化目标、活动 Plan 或历史显式 Plan owner 的任务在活动期间继续受 Plan 校验约束，读取失败、内容无效或预算不足时停止，不得降级走普通 Intent。Hub 下发提示、官方编排 Skill 与控制 Skill 同步表达该边界。
- **只读读取协议**：初始 L0 / overview 仅提供有界 handle（含 `available`、`origin`、`require_operator_attestation` 或 `autonomous_allowed`）；`graph_query(kind=plan_objective)` 在当前 Job scope 内独立于已接受 Plan 执行纯只读查询，返回 `items[0]` 完整持久化 tuple 或无持久化目标时的内核确定性派生默认 tuple（损坏 `plan_objective` 键与历史 v1 仍 fail closed）。不接受 `selectors`、cross-scope 或 `wholeGraph` 形态；预算不足或 input hash 不匹配时明确失败，不将部分 tuple 当作完整读取。

### 多轮推进、重启与停止

- **事务内状态重建与停机唤醒护栏（#1002 P0-3）**：每次 Plan owner / child Job 终态，以及取消、Reaper、Reconcile、镜像撤销等生命周期收口路径，均在原事务内重建当前状态，重启不依赖进程缓存。

  普通 Hub 唤醒在 Canvas 锁内读取当前 objective：当 `status=stopped` 时，自动、idle 与非人工 force 唤醒不创建新 Hub，也不清除停止状态或消耗轮次；显式 `run-hub-now` 与带 Scheduler 冻结引用的 completion recovery 保留原有准入。

  Finding 评论的 `request_hub` 不具备 manual 权限：面对已停止 objective 时，在 Canvas 锁内且在人工节点与 convergence 写入前拒绝唤醒并返回 `plan_objective_stopped`，评论本身仍以 `201` 保存，不清除停止 / 暂停原因或重置预算。

  既有 `waiting_human` 不因 Agent 报告 `platform_blocker` 自动关闭，`unknown effect` 不转为成功。
- **跨目标回调与撤权隔离**：旧目标 revision 的 child 回调仅释放其占用的并发槽位，不能用旧输出满足新依赖或完成新目标；历史记录不可改写，历史 unknown effect 继续 fail closed。后继任务被撤权时，通过 savepoint 原子撤销整批新派发并持久停止，不回滚前置 Job 已确认的终态成功。
- **预算与无进展水位**：Scheduler 依据用户授权的 `max_tasks`、`max_rounds`、`max_parallel_tasks` 与 `max_no_progress_rounds` 控制推进。存在活动 Job 时不误判无进展；仅当路线或目标确有变化且无新可派发进展时累计无进展轮。持久 `continue` 结果仅在无活动 Job 且无新 ready task 时消费：Scheduler 从与当前 owner、Canvas / 项目及 objective / route / Plan SHA 严格一致的 `plan_result` 事件解析身份，并以精确十进制字符串保存 `plan_execution.last_no_progress_result_event_id` 水位（不经 JavaScript `number` 转换）。同一事件在终态、重复回调或重启重建中不重复计数；新事件即使正文相同仍计入下一轮。水位随 lifetime 计数保留，目标 CAS、路线或 owner 变化均不重置；缺失、外域或与当前 audit 不一致的来源 fail closed。
- **停止、签收门解耦与完成判定（#1589）**：触及预算上限、无进展上限、依赖失败、缺失结构化输出、任务终态失败或 unknown external effect 时持久写入停止原因。所有当前 task 的权威留存输出齐全后，执行投影写入 `stop_reason=complete` 与 `objective.status=completed`。仅当 `require_operator_attestation=true` 时，完成门与报告门强制要求全判据操作员正向评价（`operator_attestation` + `satisfies`）；当 `require_operator_attestation=false` 时，DAG 完成后不再阻塞 `planCompletionBlockers`，允许 Hub 恢复普通 `submit_hub_decision` 响应 Verify 补证或提交 `complete`，最终仍须通过既有 Verify、活跃工作与未结算效果硬门；模型 `PlanResult.complete` 仍不能替代 Worker 输出、Verify 门或报告门。

### 实现位置与工程验证边界

- **核心代码与测试**：v2 接口、数据库链路与 fake-worker 夹具位于 `packages/shared-types/src/plan.ts`、`apps/scheduler/src/domains/plan-protocol/`、`apps/scheduler/src/domains/event-ingestion/side-effects.ts` 及 `plan-execution*.integration.test.ts`（含 `plan-execution-stops.integration.test.ts`，覆盖真实 SQL / HTTP、owner / child 回调、超出 JS `number` 精确范围的相邻事件 ID、活动 / ready 延后评估及独立 Node 进程重启重建）。
- **历史验证（2026-10-31）**：本地 `ci:unit:plan-protocol` 通过了重启投影、相邻大整数事件 ID、活动或就绪状态延后评估及生命周期不重置的回归。当时没有 `TEST_DATABASE_URL`，未执行 `plan-execution-stops.integration.test.ts` 新增的 SQL 场景。测试已接入不代表已通过。
- **夹具与证据边界**：bootstrap fixture 仅基于 HTTP objective 读取结果构造首个 v2 提案并观测到恰好一个就绪 Worker，属于该 fixture 的方法与观测结果，而非通用首提案 / route 约束。本地离线回放分项见[冻结离线回放](#冻结离线回放)（`artifacts/plan-replay/report.json` 含 dirty 非 HEAD provenance，不能作为 `5619154f` 精确验收证据，也不是 17 个独立测试）。v2 工程基线已随 [#831 在 fdb55a01 主线 Actions 验收](<TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)；真实模型效果、生产部署与人工语义质量仍未验证。

## B：既有 Intent 上的一次补证

> **历史只读说明**：本节为 B/v1 历史交付记录。当前 schema 拒绝 v1 新写入，历史 `plan_gap` 返回 `historical=true`、`supplementation_remaining=0`；旧 Plan、旧单步决策或旧路线修订均不能派发或完成新执行，仅保留原有安全人工停止与只读接纳回执恢复。

### 读取与 `plan_basis` 提案

- 显式 `submit_plan` 的持久事件须与原文一致。`graph_query(kind=plan_gap)` 仅读取当前 Job 所在 Canvas / 项目，单页最多 **4 个判据、4 个 Fact 来源**，沿用调用 / 字节预算与已见 canonical 引用。宿主记录本 Job 对当前 `projection SHA` 已读的完整判据 ID（截断绑定不计作完整已读），不依赖报告最新 32 条窗口或项目关系。
- `submit_hub_decision` 的可选 `plan_basis` 属于版本化决策元数据，而非第二套派发契约：绑定 Plan Job / SHA、`criterion_id`、最新已提交事件 revision、任务输入 SHA、当前 `projection SHA`、最多 4 个已读 Fact 内容版本及 `outcome` / `rationale`（`continue` 另需 `expected_gain`）。仅允许派发一个既有 Intent，继续沿用角色、镜像、权限、引用与快照准入；最终事务持 Canvas → Job 锁重验版本，拒绝过期提案，且不执行 Plan 依赖图。

### 门禁、单次预算与失效

- 首次显式 `submit_plan` 即开启该 Canvas 的完成 / 派发依据门禁（按最早 Plan 事件固定目标 Job 并保存用户输入摘要），不可通过省略 `plan_basis` 绕过；首次接纳依据固定完成依据，后续仅可显式修订未派发路线。每 Canvas 至多一次补证，更换标题、Job、Plan 或 `Idempotency-Key` 均不重置预算。
- #795 持久化了带依据提案的接纳回执，缓存丢失后可按原 key / 输入读取原响应（恢复接纳不等于成功结算，最终事件仍重验来源与版本）。后续 Hub 的 `plan_context` 由既有编排派生，不修改历史快照，不新增轮询或模型通道。
- `complete` 要求所有必要判据非空、当前 `satisfied`、未截断且绑定均为 `operator_attestation` / `satisfies`；Job 须已读完该 projection 全部必要判据并声明全部贡献 Fact 当前版本。`unbound` / `insufficient` / `contradicted` / `conflict` / `stale` / `blocked` / `unknown` / `missing` 一律拒绝。中央自动完成 / 报告门同样检查全判据，无法借轮数耗尽绕过；报告受阻时返回 `plan_not_ready`（不伪称 Finding 未收敛，也不 force 唤醒新 Hub）。任意同任务 `unknown effect`（或终态 Job 遗留 `pending effect`）均阻断补证与完成，返回 `unknown_external_effect`，不自动重放。
- `blocked` / `needs_human` 复用现有 `request_human` 的 `business_decision`，不新增 Job 终态；普通 `request_human` 保持可用以免查询预算耗尽后无法停止；运行器延迟终态提交保留 `plan_basis` 并在落库时复验。
- 来源 SHA 包含已保存 Canvas `title` / `target_json`（排除运行态 convergence 记账）的 `task_input_sha256`。既有 A 绑定须显式重新评价，不静默沿用旧身份，不改写历史报告（仍不等同于目标仓库 commit 或外部环境版本）。
- 对应数据库回归覆盖真实 Control API → PostgreSQL Intent 派发 / 版本拒绝 / 一次预算 / 人工停止、留存字节 → 操作员绑定 → Job-scoped 读取 → Control `complete`、并发双提案互斥、`unknown effect` 阻断及 fake Worker 自动 Hub 唤醒闭环；假 Worker 不调用模型，真实模型收益未验证。

## 一次补证的执行投影

`graph_query(kind=plan_gap)` 与冻结报告条目附带 `supplementation_execution`：

- **范围与隔离**：范围固定为 `single_supplementation`，不向 `PlanTask`、用户全部目标或同项目其他任务推断执行覆盖，也不改变判据 `state`、已见引用、决策 revision、`projection_sha256` 或预算。独立 `source_sha256` 仅标识该执行投影；报告刷新将其变化纳入新冻结输入，不回写旧报告。
- **权威依据**：仅承认已提交 `hub_decision` 的 `continue` 依据，匹配 Plan ID / SHA、当前项目 / Canvas、`child.parent_job_id`、Scheduler-owned `plan_context` 与 `decision_event_id`。接纳回执、后续 Hub 与不完整关联均不构成派发证据；单步根或子 Job 超过一个时，bounded 查询标记为 `unknown` / `truncated`，不挑选单条掩盖异常。

| 状态 | 依据与限制 |
| --- | --- |
| `not_dispatched` | 没有当前目标的已提交补证决策；不证明整个目标尚未执行 |
| `queued` | `pending` / `claimed`；允许尚无 Attempt，不声称沙箱已执行 |
| `preparing` / `running` | `provisioning` / `running` 与最新 active Attempt 一致 |
| `waiting_human` | Job 等待人工；可附当前 Attempt 的 human 事件类别，`authority` 固定为 `agent_report` |
| `succeeded` / `failed` / `cancelled` / `timeout` | Job 与最新 Attempt 终态一致；成功仅指执行生命周期 |
| `unknown` | 关联缺失 / 重复、版本不符、状态矛盾、上下文丢失或存在未知效果 |

同一 SQL 快照同时读取 child、最新 Attempt、Intent、human 来源及所有 Attempt 的未知效果，避免新 Attempt 成功掩盖旧效果；归属冲突、终态 Attempt 或终态 Job 遗留 `effect_pending` 同样保持 `unknown`。投影不回显原始错误、凭据或模型理由，仅输出固定生命周期原因码（`credential` 等 human 类别仅属 Agent 报告，不认证环境缺失）。执行状态不替代 Fact / Artifact / Evidence 语义评价，也不能将失败表达为阴性；不新增表、派发器、外联或自动轮询。

## 未派发路线修订

> **历史只读说明**：本节仅记录历史 v1 语义；当前路线 CAS 以 C/v2 合约为准，不再接受 v1 写入输入。

- **请求形态与不变式**：`submit_plan` 的 Plan v1 本体不变，envelope 可选携带严格 `revision`（`v:1`、`kind:route`、`plan_job_id`、`expected_revision`、`expected_plan_sha256`、`expected_task_input_sha256` 与非空 `rationale`）。首次提交仍用 `{plan}`，替换已有 raw Plan 必须显式修订，禁止以新 key 隐式覆盖。修订仅允许修改 `tasks` / `open_questions`，`goal` / `completion` / `assumptions` / `budget` 须规范化恒等，不能以「语义等价」弱化判据。首次 Plan 在 owner payload 保存 `plan_input_sha256`，任务 `title` / `target`（排除 convergence）变化即失效；缺冻结输入的历史 Plan 不可修订，不自动补造旧基线。
- **锁序与校验**：最终事务按 **Canvas → 当前 Job → Plan owner** 加锁，校验活动 Attempt / 租约、冻结 operation 权限、同项目 / Canvas、当前事件 head、Plan / 输入摘要与未消耗的一次补证预算；待结算 Plan 接纳回执、`unknown effect` 或终态 Attempt 遗留 `pending effect` 均阻止修订，任务 / 引用预算不足明确拒绝而不裁剪。新计划仍仅为审计提案，实际执行与角色 / 镜像准入仍由 Intent 派发门把关。
- **投影与即时回执**：新语义 plan 事件记录请求、作者 Job / Attempt、原版本与理由，更新原 owner 的 `plan_protocol` 投影，不修改原 events、冻结快照、已派发 child 或历史报告。后继同 Canvas Job 可在原权限内修订同一 owner；路线变化使按完整 Plan SHA 绑定的旧判据变为 `stale` 须重新评价（首次 human basis 的旧路线 SHA 不永久锁死合法修订，用户输入基线与补证预算不变）。路线修订即时结算，以既有语义事件恢复 `receipt_status:committed` 响应（同 key / 内容 `POST` 或 `GET submit_plan?receipt_key=<UUID>` 在有效 capability 下均可恢复，同 key 异内容 / operation 拒绝），不同于 Hub 的 `persisted_deferred` 回执。
- **测试入口**：`plan-revision.integration.test.ts` 已接入 `pnpm ci:integration:plan-protocol`，以隔离 PostgreSQL / Control HTTP 覆盖并发 CAS、重放 / 恢复、撤权与租约过期、范围与版本失效、预算 / 未知效果 / 待结算回执及历史不可变。

## 冻结离线回放

以下记录 2026-10-31 历史离线回放范围；后续 #831 主线工程 Actions 验收见前文链接，且不改变该回放报告的 dirty provenance：

- [控制回放基线](../agent-harness/plan-replay/README.md) 保留 #809 的 v1 单步历史场景，仅作历史控制回归对照。
- v2 回放迁移的本地 SQL / HTTP fixture 核验结果：`normal → all7negative → normal` 三次 parent replay 均以 `exit 0` 结束，正常 fixture 的 17 条 outcome / trace 全部匹配，7 种注入负例均正确触发 gate 失败。
- **证据口径**：`report.json` 的 dirty provenance 不能作为 HEAD `5619154f` 的精确验收证据，该结果也不是 17 个独立测试；目标遗漏、模型 token 消耗与真实模型质量均保持 `unknown`（未验证）。

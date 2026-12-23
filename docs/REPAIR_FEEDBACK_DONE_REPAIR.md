# `mark_job_done` 持久修正回执（#776 B）

> 状态：**as-built（#776 B/C、#874 受治理恢复 v1、#923、#1082、#1518、#1749、#1750、#1753）**。工程验收以 GitHub Actions 对应测试套件为准；真实模型理解与恢复质量未评测。
> 同步日期：2026-12-22

`mark_job_done` 持久修正回执机制仅覆盖完成提案链路，复用现有 Control HTTP、语义 `events`、Job/Attempt 与效果边界：不引入第二执行通道，不新增数据表或 schema bump，也不自动重跑 Job。前置冻结矩阵见 #776 A 设计，C0/C1 的限定扩展见下文，整体收口范围见[验收矩阵](REPAIR_FEEDBACK_ACCEPTANCE.md)。

## 协议

### 请求头与幂等身份

向原有 `POST /control/v1/jobs/:jobId/operations/mark_job_done` 提交完成提案时，须携带：

- **`Idempotency-Key`（UUID）**：HTTP 幂等身份。若显式提供事件 ID，必须等于该 key。
- **`X-DeepSonar-Proposal-Revision`**：首次提交为 `0`；按拒绝反馈修正后，必须换用新 key 并递增至反馈要求的下一 revision。缺失 revision 时明确拒绝，不静默补 `0`。
- **传输重试规则**：同一提案的传输重试必须保留原 key、原 revision 与原 payload。

### 回执落库与跨操作防碰撞

- 回执记录保存 input digest、原 key、revision、Attempt 与快照身份及原 HTTP 结果；无效正文不落库。
- 原 key 始终作为 HTTP 幂等身份；宿主 `control_receipt` 与最终 `done` 分别使用绑定 Job 与 key 的不同确定性 event ID，避免不同 Job 复用同 key 时触发全局去重碰撞。Agent 不能通过事件提交接口伪造 receipt。
- 完成提交与项目知识 mutation 在同一 Job 锁事务内双向检查持久 key 归属，防止不同 operation 因派生 event ID 不同而复用同一 key（此约束不代表所有其他 operation 均已具备通用持久幂等账本）。

### 执行阶段与对外语义

| 阶段 | 权威动作 | 对外含义 |
| --- | --- | --- |
| schema / 业务拒绝 | Job 锁内保存有界拒绝反馈与计数 | 未接受该完成提案，按反馈修正 |
| `prepare` | 原运行时纯校验，尚不设置内存 done | 不执行外部效果 |
| `persisted_deferred` | 数据库提交接受回执 | 已持久接收提案；不等于 Job `succeeded` 或效果已结算 |
| 本地接收 | 原活动 Attempt 的执行器恢复完成提案 | 不启动新 CLI / Attempt，不证明模型已读 |
| 后续结算 | 既有 terminal bundle / Scheduler 生命周期 | 仍受 Hub、人工处理、取消和效果边界约束 |

### 回执查询与响应丢失恢复

- 查询原结果：`GET /control/v1/jobs/:jobId/operations/mark_job_done?receipt_key=<原UUID>`（不带 query 参数时仍返回 operation 描述）。
- 查询校验原 Job 当前 capability 与 operation allowlist，禁止跨项目或跨 Job；Job 进入终态后 Control token 失效，需通过已授权管理面读取既有事件记录。
- 响应丢失时应先按原 key 查询；`GET` 仅只读，不会恢复执行器本地完成门。
- 若原 Job 仍活跃且查得 `persisted_deferred`，调用方必须保留原 key、revision 与 payload 重新 `POST`，使原活动执行器幂等接收，不得新建提案或重放外部效果。原会话或 handler 不可用时保留回执并停止；回执缺失不能证明外部效果不存在。

## 恢复与停止

### 拒绝计数与重放限制

- 拒绝计数持久化于语义事件中，进程内 Map 清空不会重置。
- 最多保存 **8 次拒绝**（首次拒绝计入），耗尽后不再接受新的完成提案。
- 重复提交旧 key 读取原结果不消耗额度；同 key 修改内容或 revision、提交旧 revision、或由另一 Attempt 接续均被拒绝。正常首次有效提交仍只需一次 HTTP 请求。

### 完成门、额度预留与边界保持

- 每次提交都会重新校验 Job 状态、租约、时间预算、Attempt 取消标记与冻结快照；未知外部效果须先对账。
- 若模型请求有确切网关失败记录且仅用量待核实，完成门按 [NFR-REL-009](architecture/01-system-specification.md#nfr-rel-009-平台故障隔离) 接收有效完成，账本保留原状态。
- 合法完成的接受回执预留一次 `terminal` 额度；最终 `done` 在 Job 锁内核对宿主接受回执、Attempt、派生事件身份及规范化 payload 摘要后复用该名额，不重复计费。拒绝回执消耗 `standard` 额度，普通事件额度耗尽不能阻断合法完成。
- 确定回滚的限流返回 `429` / 退避，不得冒充未知提交。事件与请求数预算继续生效；独立 repair-token 累计熔断见下节；跨 operation 的 `accepted_effects` 汇总尚未提供；接收回执不能授予新权限或修改镜像准入。
- 反馈仅通过同一运行会话内的 Control HTTP 响应交付，不引入新的 stdin、Shell 控制文件或通用重试引擎。跨进程查询持久回执不等于恢复原模型会话；DSH 不支持持久 resume 时仍明确停止。继续保留 #766 可信父子谱系与父等待子任务语义，不改变 #768 framing、控制事件保留或 evidence 保存失败语义。

## 独立修正 token 用量与额度

### 额度配置与冻结规则

- `DEEPSONAR_REPAIR_MAX_TOKENS` 未设置、空白或显式 `0` 表示不限；仅接受显式 `1`–`2000000` 的整数，非法显式配置拒绝启动。
- 新修正链将无限额度冻结为数值 `0`；历史回执中的 `null` / 缺失仍禁止新增修正模型请求，不追溯改写。
- 首个持久拒绝回执会冻结 `repair_token_limit`，后续配置变更、更换 Gateway token 或进程重启均不重置；另一 Attempt 不得延续原修正链，Gateway 在出站前以 `REPAIR_ATTEMPT_CHANGED` 停止。正常首次模型请求与不调用模型的本地修正不计入修正成本。

### 归属与并发预占口径

- **归属规则**：仅统计**首个拒绝提交之后、在 Job 锁内准入的 Gateway 请求**，触发拒绝的先前请求不追溯计费。
- **元数据记录**：宿主将 `repair_receipt_ref`、当前剩余额度预留，以及在满足条件（绑定端点 origin、provider、model 与协议的可核验计量上界契约 `repair_billing_upper_bound`，非 passthrough，且具备显式输出上限且无服务端放大）时的 `repair_reservation_bound_tokens` / `repair_reservation_basis` 写入原 `gateway_model_request` effect 的 intent，聚合对应 `job_usage_ledger`，不新建收费表也不重复扣账。管理面 Job 详情中的 effect intent 与 usage ledger 可按 Attempt / effect 关联。成本单位为 token，不推导金额、费率或真实模型恢复率。
- **同锁串行与在途预占**：Gateway 与拒绝 / 接受回执共用同一 Job 锁；单个进行中的修正请求占用全部剩余额度（`REPAIR_USAGE_PENDING`）。

当修正窗口内仅存在网关待核实（`effect.status='unknown'` 且 `ledger.settlement_status='unknown'`）的未知用量时，按 [ADR 0027 口径 A](architecture/adr/0027-repair-usage-unknown-reconciliation.md) 处理：

- **显式无限（冻结 `repair_token_limit=0`）**：允许发起新的修正模型请求，但原未知请求仍不可重放（`duplicate_gateway_request_id` / `gateway_recovery_effect_unresolved`），`effect` / `ledger` 与 `usage_status` 保持 `unknown`；非待核实未知（如 `not_reported`）仍拒绝 `REPAIR_USAGE_UNKNOWN`，历史 `null` / 缺失仍拒绝 `REPAIR_TOKEN_LIMIT_UNCONFIGURED`。
- **有限封顶（`limit_tokens > 0`）**：仅当所有待核实未知行均具备基于绑定端点 / 模型 / 协议可核验计量上界冻结的 `repair_reservation_bound_tokens`（仅 `/models` 目录自报声明、纯客户端配置与流式 `message_start` 均不采信）时，投影暴露保守预占 `reserved_tokens` 及扣减后的 `remaining_tokens = max(0, limit_tokens - known_tokens - reserved_tokens)`。放行新请求前，在同一准入事务内校验待发请求自身上界 `<= remaining_tokens`（不足报 `REPAIR_TOKEN_EXHAUSTED`，无可核验上界报 `REPAIR_USAGE_UNKNOWN`，均在写入请求计数 / effect 及出站前拒绝）。后续权威账单回填为 `settled/settled` 时自动由预占转为 `known_tokens`，不重复计费。
- **独立门禁与投影字段**：有限 Job 总预算、请求次数、权限、Attempt、租约、取消、截止时间与跨 Attempt 恢复门（`REPAIR_EFFECT_UNRESOLVED`）继续独立校验。完成校验读取待核实证据决定是否接收提交；恢复与用量查询保留真实状态。结算事务失败留下 `pending`，`unknown`、缺 usage 与 `not_reported` 均不视为零。反馈投影提供 `usage_status`、`known_tokens`、可选 `reserved_tokens` 与可空 `remaining_tokens`：未知或无限时不广告 `remaining_budget.tokens=0`；无限时 `limit_tokens=0`、`remaining_tokens=null`，用量照常记账。严格已知零用量仍可继续，旧 key 仍返回原回执。

### 协议用量严格解析与单次出站约束

- **严格解析**：只接受 OpenAI Chat/Completions、Responses 与 Anthropic Messages 协议根位置的完整 usage（JSON/SSE），不扫描 assistant/tool 正文或模型自报。缓存口径按协议处理：Anthropic 缓存另加，OpenAI 缓存已含在 input 中。单帧 / JSON 超过 `1MiB`、总流超过 `16MiB`、截断、缺终态、非法计数、未知协议或错误结果均保持未知。原宽松解析 helper 不再用于 Gateway 持久用量，既有历史未知成本不得归零。
- **Anthropic 最终用量与诊断（#1082 保守 B）**：继续要求最终 Anthropic usage delta，缺省 usage delta 不增加证据，`start-only` 保持未确认。诊断上限 `2 KiB`，SHA-256 仅对非秘密固定形态计算，不回填历史；详见[最终用量与安全形态诊断](MODEL_GATEWAY_TRANSPARENCY.md#anthropic-最终用量与安全形态诊断1082)。真实 main/OM HTTP、scanner/PG 账本、安全审计与准入回归接入 `pnpm ci:integration:platform-api`。
- **兼容服务与错误响应**：`INFERENCE_WIRE_PROTOCOLS` 下的三种协议（`anthropic-messages` / `openai-completions` / `openai-responses`）均具备严格解析夹具。自定义兼容服务若缺失协议根计数、结束事件或返回不支持的 envelope，响应仍透传，但用量记为未知，不广告已结算。无单独的 Provider「失败请求确定未收费」契约：普通请求遇到 `503` 直接将原状态与正文返回客户端，不自动重试为 `200`，错误正文自报零不能证明无外部费用。网关失败且对应作用域内持久用量记录齐全时，完成门允许提交有效结果，效果与用量继续保留 `unknown`。单次完整成功响应的权威零计数可结算并正常完成；准入前拒绝不会发起新请求，不产生收费记录。
- **单次出站与输出上限（#923）**：所有 Gateway 模型请求只发起一次上游交换，不隐藏收费重试或重定向。受预算约束的请求必须由调用者显式提供剩余额度内的输出上限及协议要求的 terminal usage；缺失或需改写时在出站前以 `GATEWAY_OUTPUT_BUDGET_REQUIRED` 拒绝，Gateway 不补写 Chat SSE usage 也不改写输出参数。既有 `n` / `best_of` 多候选与批量 prompt 预算检查继续在准入阶段执行，详见[透明传输契约](MODEL_GATEWAY_TRANSPARENCY.md)。
- **Job 总额度**：若明确配置了 `job_tokens.max_tokens`，普通与修正准入均核对整个 Job 的原 usage ledger，未知总用量即停止，较小总额度优先；Job 请求数、事件与时间上限继续生效。当前 executor 不自动设置 Job `max_tokens`（默认不限，显式正数才熔断，新 token 的 `0` 归一为 `NULL`，历史零额度不重写）。

> **精度边界**：这是累计结算后的熔断，不是精确的调用前总成本保证。输入与缓存 token 只有上游响应后才能确认，单次已准入请求仍可能超出剩余额度；系统会保留实际超额计数并阻止后续请求或修正完成，不截断账本也不伪装成功。若需要绝对不超额，须另行建立受信的调用前输入计数 / 计价契约；当前不以字符数或模型自报替代。

### 离线测试入口

- `gateway-repair-budget.integration.test.ts`（接入 `pnpm ci:integration:platform-api`）：使用真实 Gateway / Control HTTP、隔离 PostgreSQL 与 loopback 合成上游，覆盖累计、旧 key 重放、换 token / 新 Gateway 子进程、并发预留、配置冻结、已知零 / 未知、耗尽 / 超额、总额度、取消 / 租约 / 超时、结算写失败及单次上游尝试。
- `gateway-repair-usage.test.ts`（接入 `pnpm ci:unit:executor-real`）：覆盖协议解析、缓存口径、伪造正文、重复累计快照与截断。

上述测试均为离线回归，不调用真实模型或生产系统。

## 人工请求与完成提交的并发边界（B2）

- **`request_human` 复查**：异步预检结束后，执行器再次核对完成预留与已接受的 human / done / Hub 状态再保存人工请求。即使预检等待期间完成提案已 commit 并释放预留，迟到人工请求仍会被拒绝；两个人工请求并发预检时，后接受者不能覆盖先接受者。仅匹配事件身份的 abort 才能释放完成预留，未知结果继续保留预留。
- **`submit_hub_decision` 复查**：异步预检后同样复查人工请求与已接受 Hub 槽位，拒绝迟到冲突或覆盖；Hub 与 done 允许共存，最终事件保持 Hub 在 done 之前。
- **离线验证**：`executor-real-terminal-race.test.ts`（接入 `pnpm ci:unit:executor-real`，独立 Node module-mock 进程运行）调用真实 `executeReal`、注册的 Control handler、完成门及终态事件选择，以有界 barrier 固定交错，覆盖 Hub 等待期间 human 先接受、双 Hub 交错及等待期间完成提交。其中数据库预检 / 写入、运行器传输与 Evidence 使用离线替身，不替代真实 HTTP / 数据库并发、实际 CLI 或模型验收；持久回执事务仍由 PostgreSQL 集成测试覆盖。

## 受 scope 约束的引用刷新指引（C0）

- **触发范围与权威生成**：仅 `submit_hub_decision` 的 `model_correctable/invalid_node_ref` 拒绝会附加刷新指引。宿主仅依据已鉴权 principal 的 Job 身份生成 `current_state_ref`，且必须同时具备绑定 Canvas 与当前 token 的 `graph_query` 权限；不采纳 handler 返回的 URL、动作或效果账本。前提不满足时不提供链接，要求停止猜测并走既有人工 / 失败路径，不自动扩权。
- **使用方式与重验边界**：链接指向既有 operation：`GET` 仅返回 Schema，`POST {"kind":"overview"}` 读取当前 Job 的有界图投影，后续按需查询并使用 `referable_ids` 修正后以新 key 重提。每次查询独立校验 token、Job scope、allowlist 与预算，旧指引不能绕过后续收紧的权限。图查询无统一 revision / version lease，读取后的并发变化仍可能导致重提失败；已见引用、当前画布归属与最终业务 / 证据门继续重验。C0 不新增 Hub 持久 revision / 修正计数，不编造 `accepted_effects`，也不承诺完整完成门或模型恢复率。
- **集成验证**：`reference-refresh.integration.test.ts` 使用真实 Fastify 注入、短期 token、隔离 PostgreSQL、`executeGraphQuery`、实际 Hub 已见引用解析与数据库预检（夹具 handler 仅返回预检结果，不运行真实 executor / CLI，也不结算 Hub 副作用），验证跨 Job / 跨项目 / 伪造 canvas 输入拒绝、恶意 details 不进入指引、无权限 / 无 Canvas 不发链接、查后删除的引用被拒绝，以及合法引用不可绕过缺证据完成门。

## Hub complete 的有界缺失项反馈（C1）

- **结构化脱敏投影**：`submit_hub_decision.complete` 继续复用既有 `evaluateAnalysisCompleteGate`。预检或最终写入被拒时，错误码保持 `invalid_payload`、路径为 `complete`、`repair.expected.kind` 为 `analysis_complete_gate`。投影仅根据门返回的已知 blocker 分类输出 `observed_counts`：`active_work`、`no_role_work`、`finding_not_converged`、`missing_verification_round`、`missing_human_blocker`、`open_round`、`other`。未知格式仅计入 `other`，不回显原文，也不输出 Finding / 轮次 ID、标题、issue 文本或证据正文。
- **计数上限与语义边界**：每类计数上限为 `count_cap: 1000`（超限时 `count_capped: true`）；`counts_scope: gate_observations_not_inventory` 明确标示其为门返回的观察计数而非完整清单（例如既有未关闭轮次查询带 `LIMIT 5`）。`expected.action` 要求按既有授权补充工作、验证证据或人工处理，禁止改写结论凑门，解决后换新 key 重提。固定字段与标量保证反馈大小有界，不放宽通用 handler details 白名单。
- **一致性与范围边界**：预检通过不锁定状态，最终 ingestion 仍执行同一完成门，期间新增的活跃工作会使提交失败并回滚。C1 同步替换最终拒绝中原本拼接的自由标题 / issue 文本以完成脱敏，不改变收敛条件、Verify 技术确认、权限或未知效果规则；不编造 `accepted_effects`，不新增 Hub 持久 revision / 修正预算或状态，也不扩展为通用完成门。
- **测试入口**：`completion-feedback.integration.test.ts` 与单元测试分别接入 `pnpm ci:integration:platform-api` 与 `pnpm ci:unit:capability-pack`。集成测试使用真实 Fastify 注入、Job token、隔离 PostgreSQL、原预检与最终 `ingestEvent`，覆盖各类缺失项、超 1000 截断、open-round 观测上限、跨项目 / Job / 引用拒绝、预检后状态变化回滚及满足门后真实事件落地（相同事件重放不重复，root 进入 `analysis_complete` 而 Hub Job 保持 `running`，不视为 Job 终态结算）。门证据由数据库夹具构造，不代表真实模型产物或独立技术验证质量。

## Completion Recovery v1

#874 定义了「持久负回执 → 宿主恢复事实 → 去重 Hub → 受治理对账 / 停止」闭环，不引入通用重试引擎、新 Job 状态、schema 变更或外部执行旁路；设计决策与需求见 [ADR-0015](architecture/adr/0015-governed-completion-recovery.md) 与 `FR-CTRL-010`。

### 负回执、在途排除与只读投影

- **负回执与恢复根**：`COMPLETION_EFFECT_UNKNOWN` / `REPAIR_USAGE_UNKNOWN` 在原 Job 锁事务内保留负回执并追加恢复事实；原 key 重放继续返回原拒绝，不改成功也不重复扣减修正额度。恢复根身份不取自客户端 key，而是绑定原 project / Canvas / Job / Attempt 与冻结快照；宿主状态仅写 `events` / `event_dedup`，Canvas recovery 节点属于可重建、只读、脱敏投影。Job-only 回执事务不直接修改可能隐式锁 Canvas 的节点，投影由 Canvas-first 恢复泵 / application 异步刷新。
- **在途模型请求不误判为未知效果（#1518 / #1753）**：运行态 Job 当前活动且未取消 Attempt 自身的在途 `agent_run` / `agent_resume` / `gateway_model_request`（`effect_pending`，含修复窗口内带 `repair_receipt_ref` 的在途请求）不属于需对账的未知外部效果；该豁免谓词集中定义于 [`active-inflight-effect.ts`](../apps/scheduler/src/domains/job-attempt/active-inflight-effect.ts)，由 `readCompletionRecoveryEvidence`、执行态投影 `readCompletionExecutionState`、持久接受后的 commit 准入门 `invokeDurableCompletion`、恢复 Hub 门禁 `validateCompletionRecoveryDecision` 与跨 Job 恢复准入 `triggerCompletionRecovery` 共同复用（已取消/历史 Attempt、非运行态 Job、`provision` / `shared_asset_deliver` 及非待核实 `unknown` 仍 fail closed）。接受前若无其他阻塞效果或未知修正用量，`mark_job_done` 仍返回 `transient_retryable` 的 `COMPLETION_GATEWAY_REQUEST_INFLIGHT`（不写负回执、不创建恢复根，待落账后以原 key 与 revision 重试）；已有恢复根时 `readCompletionRecoveryEvidence` 仅对非豁免的未决效果计算 `blocking.pending` 与 `effects_sha256`。已持久接受（`persisted_deferred`）推进 `commit` 阶段若未通过准入门或运行时交付失败，保留原持久回执并记录低基数诊断计数（`deepsonar_completion_commit_deferred_total`）与脱敏告警，不静默吞错。
- **平台未决阻塞停止完成门催促（#1750）**：Pi 与 DSH 共用的完成门催促路径在扣减催促次数、发送催促消息或恢复会话前，调用 Scheduler 注入的只读催促决策（[完成门催促守卫](../apps/scheduler/src/completion-nudge-guard.ts)，复用[完成执行态](../apps/scheduler/src/domains/platform-api/completion-state.ts)与 `readCompletionRecovery`），并在异步返回后复核本地完成门。当阻塞为 `effects_require_reconciliation` 或已持久化 `completion_recovery` 处于 `needed` / `stop_requested` / `closed` 时停止催促，记录脱敏 `COMPLETION_NUDGE_SKIPPED` 诊断，不发催促消息、不恢复会话、不扣次数；仅有当前活动未取消 Attempt 的在途 `gateway_model_request`（及落账结算后）、对账解除阻塞进入 `awaiting_completion`、真正尚未提交完成或普通模型可修正拒绝时，继续按原规则保留正常催促与补交机会。完成门、原回执与未知效果禁止重放语义保持不变。

### 恢复 Hub 授权与协议分支

恢复 Hub 必须持有 Scheduler 冻结的 `trigger.recovery_refs`；普通 Hub、模型自报 ID、其他 Canvas / Attempt / 快照或只读节点 metadata 均不授予该权限。模型只允许提交以下严格分支（机器权威见[共享 schema](../packages/shared-types/src/completion-recovery.ts)）：

```ts
recovery: {
  recovery_ref: UUID;
  target_job_id: UUID;
  target_attempt_id: UUID;
  expected_recovery_revision: number;
  expected_evidence_sha256: string;
  action: "reconcile_effects" | "stop" | "release_stale";
  reason: string; // 受限原因，不是证据
}
```

校验与动作规则如下：

- **互斥与三层重验**：`recovery` 与 `complete`、`intents`、`payload_file` 及 `plan_basis` 互斥；shared schema、Control handler 与 event transaction 三层重验引用、当前 project / Canvas / Job / Attempt / 快照、revision 与证据摘要 CAS、token / lease、operation allowlist / grant 及既有预算。HTTP `200` 仅表示 `persisted_deferred`，不代表 Job `succeeded`、对账已执行或模型已理解。
- **`reconcile_effects`**：仅读取精确 effect 的已有宿主证据并做纯数据库 settlement。严格已知 usage 必须与原 effect / Attempt / Job 归属一致；缺失、`not_reported`、自报零、模糊匹配或无法证明模型请求已闭合均不清除 `unknown`。`agent_run/interrupted`、有无 sandbox 或未知效果暂时归零均不能证明执行或资源已停止。未知或未证明效果禁止自动 replay，模型 `reason` 不能作为证明。
- **`release_stale`**：仅允许已启动的 directed Hub 按原冻结 grant 安全退出；不对账、不扩大权限，新投影不替换旧 grant，待原 Hub 正常结算后才可由治理逻辑唤醒替代者。
- **未启动 pending directed Hub 收口**：迟到证据、原 deadline 到期或原执行关闭可能使尚未启动的 pending directed Hub 失效。系统通过 root / wake 双持久绑定对完全无 Attempt / effect / 启动痕迹的旧 Hub 执行收口，保留原 wake 消耗与 deadline，再按新证据重验准入；已领取、运行或人工等待的 Hub 不受该规则影响。

### 调度推进、停止收口与代际边界

- **Reaper 有界调度**：Reaper 沿用原 timer 与 in-flight guard，每 tick 执行有界 keyset 扫描，按恢复根 round-robin 推进，失败不丢请求。首次原 deadline 冻结，wake 身份与 Hub 插入同事务完成；失败 Hub 计入有界额度，换 key、证据变化或 Scheduler 重启均不重置 lifetime / repair / token 预算。证据变化可生成新的 `NO_PROGRESS` 身份，但不延长原 deadline。唤醒上限与扫描参数以[恢复实现](../apps/scheduler/src/domains/job-attempt/recovery.ts)为准，本文不复制易漂移默认值。
- **并发保护、平台阻塞移交与终态收口**：其他活动 Hub、真实 `waiting_human`、同画布活跃 `verify_finding` 作业（不含尚无验证作业、等待普通 Hub `verify_rework` 补证的 `waiting_evidence` 验证轮，避免与 `completion_recovery` 互锁，#1771）、手工 pause 与既有 auto-stop 门均予保留。若恢复目标本身是运行中的 Hub，不派发并行恢复 Hub；原目标保持阻塞，直至冻结原 deadline 到期由既有生命周期有界停止，防止自阻塞导致永不收口。当业务会话收到 `COMPLETION_EFFECT_UNKNOWN` / `REPAIR_USAGE_UNKNOWN` / `REPAIR_USAGE_PENDING` 并持久化 `status='needed'` 的 `completion_recovery` 后若会话结束，执行器不再以 `AGENT_COMPLETION_UNOBSERVED` 失败关闭 Attempt（避免恢复泵以 `RECOVERY_ORIGINAL_EXECUTION_CLOSED` 提前终止恢复），而是在满足画布绑定、冻结期限与活动 Attempt 守卫时写入不可变宿主 `completion_recovery` `kind='handoff'` 回执，将 Job 移交至受治理平台阻塞等待态（复用 `waiting_human` 状态，不创建 `human` 事件、`human_requests` 或人工待办；随后由宿主清理销毁沙箱、撤销运行 grants 并结清本轮 `agent_run`，保留未决平台效果、原 Attempt 活跃身份、原拒绝回执、已产出业务结果与冻结 `deadline`），对外诊断表达为 `PLATFORM_COMPLETION_BLOCKED`（透出脱敏 `recovery_ref`、恢复状态与 `effects[].effect_kind/status`，不混入无关可选工具拒绝）。无精确证据的恢复明确保留 `blocked` / `unknown`；对运行中目标或宿主移交的平台恢复等待态，达到原冻结 `deadline` / 唤醒额度耗尽或收到合法 `stop` 请求时，恢复泵以 Canvas → Job → Attempt 事务调用既有 lifecycle 停止并关闭 `completion_recovery` 为 `closed`，原子撤销模型与 Control token（真实人工等待仍绝不触发自动停止；对宿主移交等待态，同画布未启动的普通 `pending` Hub 不会阻断该有界止损，目标收口后普通 Hub 保留 `pending` 并由调度器恢复认领，已启动或 `waiting_human` 的 Hub 仍保留所有权），runner / 卷清理随后在事务外重新 fencing 执行。失败的终态 CAS 不吞请求；停止不意味着未知外部效果已消失。
- **重提与代际扩展**：负回执仅保存输入摘要与回执引用，不保留原始完成提案正文，系统绝不自动重放未知效果或自动转为 `succeeded`。若原活动会话仍在运行，仅仍活跃的原 Attempt 可在证据对账修复后以新 revision 与新 key 重提完成；若原会话已退出并移交至受治理平台恢复等待态，对账完成后所有阻塞效果结算，须经既有显式恢复准入（#903 新执行代际，见[ADR 0016](architecture/adr/0016-repair-execution-generations.md)与[生命周期契约](AGENT_REPAIR_LIFECYCLE.md)，保留原冻结快照、已有业务产物与累计 revision / 预算）重新过 Completion、Verify、Plan、人工及权限门。旧接受 / 拒绝回执不可改写，旧 key 始终返回原结果，不复活 `failed` / `cancelled` / `timeout` / `orphan`。

### 工程测试入口

- `pnpm ci:unit:completion-recovery`
- `pnpm ci:unit:runtime-sandbox`
- `pnpm ci:unit:executor-real`
- `pnpm ci:integration:completion-recovery`
- `pnpm ci:integration:platform-api`

真实模型恢复率、成本收益与生产执行未实测。

## 验收边界与代码索引

- **行为覆盖要求**：工程测试覆盖首次拒绝后接受、旧 key 重放、冲突 / 旧 revision、响应丢失、重启、预算耗尽、取消 / 租约失效、未知效果、scope 隔离及数据库写失败。
- **非质量门禁说明**：运行器合成测试仅验证协议行为；真实模型是否理解反馈、恢复率及人工介入率未实测，且不调用真实模型或生产服务。三 CLI 活动会话内离线协议验证见[CLI 矩阵](REPAIR_FEEDBACK_CLI_MATRIX.md)，真实模型及跨进程完成恢复未实测。
- **限定扩展边界**：C0 / C1 仅覆盖引用刷新指引与既有 Hub `complete` 门缺失项投影；通用产物 / 证据门、Hub 持久修正链与全错误交叉矩阵属于后续可选扩展。
- **核心代码入口**：[回执事务](../apps/scheduler/src/domains/event-ingestion/completion-receipt.ts)、[Control 组装](../apps/scheduler/src/domains/platform-api/completion.ts)、[路由](../apps/scheduler/src/domains/platform-api/routes.ts)、[平台控制 Skill](../apps/scheduler/src/platform-control-skill.ts)。

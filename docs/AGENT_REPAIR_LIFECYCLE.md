# Agent 错误反馈与执行恢复（#903）

> 状态：as-built；#930/#928 的历史 main 616d7a36 工程证据见下文；#1012 人工等待修正链交接与可行动请求投影已接入现有流程；#1749/#1751 完成失败诊断分列与平台未决效果阻塞移交已接入现有流程
> 同步日期：2026-12-22

本文说明[完成回执](REPAIR_FEEDBACK_DONE_REPAIR.md)如何贯穿 Job 的创建、执行、人工等待、恢复与完成诊断。设计取舍见 [ADR 0016](architecture/adr/0016-repair-execution-generations.md)。#911 已合入 Knowledge/Skill 分类透传；#919（#913）已合入仅在宿主接受完成后识别结构化 Gateway 拒绝的运行器处理。这两项沿用已有实现。工程证据不代表真实模型试验结果。

## 宿主生命周期

### 创建入口补齐与缺损快照诊断（#943 / #948）

2026-11-06 核对 `c0809b3e`：task retry、自动 Hub、Verify、人工补证及两类 Report 直接插入 resolver 快照，缺少完整 runtime freeze；普通 Intent/PlanTask 已完成冻结，无需重复处理。上述缺少冻结的入口在原事务内调用共享冻结器，冻结结果与 `jobs.timeout_sec` 保持一致；retry 在清空旧画布前冻结，插入故障回滚旧任务，不另开创建事务。网络、设备、种子、共享资产和完成/验证门不放宽。

创建冻结与缺字段诊断已由 #956 合入；这本身不授权旧 Job 恢复。#943 的恢复条件见“缺损快照的可信显式恢复”。不能仅凭 empty token/receipt 或 failed 状态推定 no-start。#948 涉及的其他 Pi allowance/request 错误不在修复范围内。

回归扩展现有 `task-retry-hub-snapshot.integration.test.ts`、`job-rerun.integration.test.ts`、Gateway 预算集成及 Web 测试：检查真实 HTTP 创建/retry/Hub 唤醒的完整冻结、覆盖来源及预算准入，注入 retry INSERT 故障验证回滚，缺字段恢复拒绝无历史写入。入口为 `pnpm ci:integration:recovery`、`pnpm ci:integration:platform-api`、`pnpm ci:unit:dispatch-limits`、`pnpm ci:unit:credential-compatibility`。

### Job-scoped model recovery (#1002 P1-9)

对于仍在运行的同一 Job，只有内核能用持久化证据证明 Pi 模型请求尚未开始，系统才会自动继续：SDK 生成前查询原 scoped settlement，用新的关联请求 UUID 重新经过原 Gateway admission。它不重新运行 Job/Agent，不复用已结束 Attempt，不刷新修正根、请求/Token 额度、快照或已接受效果。原声明为 never 的 effect 保持已知 never_started，不被置为可重放；新的调用独立计数。SDK 内部重试被禁用；无输出的失败 generation 不留下重复 message_start，partial/unknown/timeout 或查询失败仍停止。

内核恢复许可在新 Job 创建期冻结，消费记录留在现有 effect intent、跨 key/token/Attempt 累计；历史缺许可/完整计数来源不补造。owner、期限、重复原引用与未知效果在同一 Job admission 事务里重新验证，仍使用原修正预算及请求次数求交。具体元数据、权限和回归归属见[透明 Gateway 契约](MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9)。源码及受控 SDK/真实 SQL/HTTP 回归已接入现有流程，不能据此认定 native CLI 或 Provider 成功。

### Kernel 平台门禁出口（#1002 P0-3）

每轮 Reaper pass 都调用 [Hub 停止器](../apps/scheduler/src/domains/job-lifecycle/hub-platform-stop.ts)。只扫描同项目/Canvas 的活动 `hub_reason`，在 Canvas → Job → 全部 Attempts → lease 锁内重核最新唯一活动且未取消的执行身份。

当前完整 persisted objective 已停止，或内核完成回执次数、已知修正 token / 原冻结 deadline 确已耗尽时，复用 `failExecution` / `settleAttemptTerminal` 和原 token 撤销事务结束本 Hub，在本 Hub 节点持久化 `platform_stop` / `outcome=inconclusive` 和可行动下一步。

只有普通 Hub、同 Canvas 无其他非终态 Job 且 root 尚在可运行状态时才投影 Canvas/root 暂停；directed Hub、活动同伴或已进入分析完成/报告的 root 保留共享 Canvas/root 不变。随后走 Reaper 原资源清理，跳过此停止事件的 Plan/Canvas 自动推进，不需模型再提交合法终态提案，也不由本停止事件派发新 Job/Report 或宣称任务完成。分页额度与修正上限只指向上述代码和原回执，不复制可变数字；遍历游标在每批后前进/环回，事务失败保留原事实供后续 pass 重核。

共享 Canvas/root 的不变指业务字段，不冻结过程审计游标：现有 `canvas_nodes_revision_change` 会为当前 Hub 节点投影推进 `change_revision`。隔离回归保持目标、convergence、状态、retention floor 和其他节点严格不变，并核对该 revision 区间的 `canvas_changes` 只能是当前 Hub 节点 upsert，不得夹带 meta/edge/其他 Job 变化；不同 Canvas 的目标仍保持完整行不变。

预算出口只认可原 `mark_job_done` rejected 回执的版本、结果、Job-scoped `completionReceiptId`、同 Job durable dedup 及 event/payload Attempt 归属；未知状态、缺证明或跨 Job 回执不能耗尽当前执行。历史回执跨 Attempt 保留，但必须由原 repair owner/受治理 generation 授权当前 Attempt，不能通过换执行重置或借用预算。

这不是普通 Hub 可借用的 directed recovery 权限：即使当前 Hub 带真实 frozen recovery grant，也只结束该 Hub，不执行 grant 的 target stop/reconcile，不改 target 的快照、回执、效果或预算。失败终态按既有内核规则保留 pending/unknown 为 unknown，资源销毁不是 Provider 用量证据；不补账、不退额度或自动 replay。取消、终态、sandbox/lease 归属不符拒绝；已接受 human/完成回执即使尚未 deferred apply，也不被替换。所有 waiting_human（包括真实业务、授权及高风险等待）保留。不能按 Agent 标签或 reason 文本分类历史人工请求，现有实现不覆盖任意 platform_blocker，也不代表原 P0-3 已全部交付。

`hub-platform-stop.fixture.ts` 接入已有 `ci:integration:completion-recovery`（gate-db-core）：实际 Reaper、受控 destroy、真实 SQL 和停止后 Control 401，真实 frozen directed Hub 对 target 的执行事实及共享 Canvas/root 不变；活动同伴与分析完成/报告 root 不被覆盖或触发 Report。隔离完整回执包含原 kernel ID/dedup/Attempt 绑定，另拒绝非法版本/状态/身份、缺 dedup、外来 Attempt 及未授权旧 owner；以隔离内核回执/用量行覆盖次数/token/deadline、未耗尽及 unknown 用量，accepted human/done、等待/取消/终态/归属漂移不变，以及撤销 SQL 失败全回滚和轮转推进。这些用例不提供本地测试、构建、typecheck、生产执行或真实模型理解的验证结果。

| 注意力成本 | 处理方式 |
| --- | --- |
| 已由内核证明无法继续，却要求用户寻找合法模型提案 | Reaper 自动结束本 Hub，原节点显示固定原因、inconclusive 和下一步；不新增设置、通知队列或服务 |
| 错把业务/权限判断当作系统故障自动关闭 | 保留 accepted human/完成及所有人工等待；仅使用当前内核身份、objective 和冻结预算事实 |

## 人工请求历史与当前动作（#1074 第一切片）

Job 的历史 `human` 接受事实与当前执行许可分开。已结束的 Job 不得因历史请求或残留运行器登记继续提示 `wait_for_human` / `wait_for_platform`，也不得据此推荐回复旧执行或同会话修正；未决效果仍优先对账。终态请求可供查看，不授予恢复、重新排队或完成权限。

`GET /jobs/:id` 的 `human_request` 独立查询当前 Job 最后一条持久 `human` 事件，返回事件/Attempt 引用、时间、当前性与既有事件投影的原因、subject、guidance；无事件才返回 null。当前性要求 Job 与最新 Attempt 仍可等待、事件归属该 Attempt 且未取消，旧 Attempt 的请求只作历史。请求读取不依赖首批 50 条事件，不补造历史缺少的 guidance。`execution_state.accepted_history_ref` 标明可查询的持久接受事件，纯内存接受尚未落盘时为空。

Web 在运行详情直接显示完整问题、具体动作、回复方式及回复后的计划；历史请求明确标为历史并且仅供查看。任务待办缺少请求详情时只提示读取详情，不能声称请求内容丢失。对应需求： FR-CTRL-006、FR-WEB-003、NFR-UX-001；HTTP/PG 与 Web 回归已接入既有 Actions。

请求详情、Job 附带事件和事件分页中的 human 正文使用相同的秘密赋值投影，覆盖带引号/无引号赋值及 Authorization Bearer；只改变管理读投影，不修改持久事件。已接受完成的持久事实优先于更早的人工请求，包括其他 Attempt 或未记录 Attempt 归属的历史完成；历史 human 仍可查看，不得遮蔽完成接受引用与结算建议。

#1074 通过 schema 73、可验证断点和累计有效执行时间支持超时回复后继续执行。人工响应超时只标记为 overdue，不直接判定失败。确认原执行已可信销毁后，Attempt 进入 interrupted 状态，Job 继续等待。回复先保存，再经原门核定唯一新执行。当前只支持 structured 新会话，不自动复活历史 failed Job；边界、回归与注意力成本见[人工续做](HUMAN_CONTINUATION.md)及[ADR 0022](architecture/adr/0022-human-continuation.md)。

当前状态保留 `accepted_terminal=human` 的接受事实，并返回 `human_wait_kind` / `wait_owner`。credential 指向平台管理员修复，authorization 指向有权限的操作员；high_risk_action、business_decision 和 Finding 判断仍是明确人工决策。无类型历史只提示检查，不猜测需要回复 Agent。此分类不解除人工等待、不自动恢复、不授予授权。任务级批量恢复与单 Job 恢复共用实时目标授权预检；全批次通过后才改变 convergence、代际、Attempt 或 grants。

### 可行动人工请求与待办投影

新的 `request_human` 必须通过严格 `guidance` 契约，字段与长度范围以[接口规范](architecture/09-interface-specs.md#可行动人工请求2026-11-09)为准。Scheduler 将完整请求内容保存在 human 节点 `body_json`；Canvas L0 保持有界摘要，reason 在 L0 最多 500 字符，详情按需读取完整 L1 节点。任何请求节点缺少 guidance（包括历史请求或自动生成的平台等待项）时，Web 明确说明缺少处理指引，不自动迁移、回填或从 reason 猜测建议。

待办和回复界面以折叠的纯文本引用展示请求方给出的动作、回复方式和计划。原文只用于核对资料，配置地址和操作按钮不能取自原文。Hub 动态提示、固定 Control Skill 与内置角色示例也遵循同一指导要求；凭据只指向现有安全配置/授权路径，不能让用户贴入聊天，不得捏造配置入口。Job 列表仅为 `waiting_human` 附加由 `readCompletionExecutionState` 得到的 Scheduler 当前投影，使用有界读取；同 Job 的 human 节点与等待投影合为一个人工待办，独立 unknown effect 对账仍单独显示并保持优先级。

人工请求预览最多加载 12 条 L1，选中的回复请求从完整关联索引解析并额外固定加载（合计最多 13 条、4 路并发）。预览排序改变不会丢弃已打开请求的详情；请求版本变化须重新核对 L1，等待中的 Job 缺少关联请求或尚未核对完整内容时禁止发送。

消息账本记录人工回复，恢复准入决定是否可以重新入队；这两者不替代显式 `ack_human_message`，也不表示 Job 已完成。`injected`、ACK、恢复与完成各保留原有含义。必填 guidance 增加请求编辑成本，预期减少用户理解阻塞、判断回复方式和重复澄清的成本；注意力收益尚未测量。

### 人工等待修正链交接（#1012）

真实 `request_human` 接受后，`agent_run` 不因等待标签、执行器返回或数据库中断自动结清。Dispatcher 的 finally 先在 Canvas → Job → 最新 Attempt → effect → lease 锁内核对仍为 waiting_human、同一活动 Attempt/sandbox、未取消及该 Attempt 的持久 human 事件，再保持归属锁调用原 Runtime Adapter 的有界精确 sandbox destroy 并确认消失；只有成功后，才在同一事务撤销旧 Gateway/Control grants、结清本轮 effect_pending 的 agent_run 并释放匹配 lease，记录 runtime_grants_revoked。

撤销或结算失败全回滚；unknown、外来/已结清 run 及其他效果保持不变，历史 token 行、额度和账本不删除。不补写模型用量或结束人工等待。宿主退出证据与授权回复的代际准入是两步，后者仍检查原额度和全部未结清效果。

外部 destroy 与 SQL 事务不可能原子提交。#1011 在现有 `effect-reconcile-loop.ts` 启动/周期 pass 接入精确宿主清理重入（HTTP 监听就绪后才启用，不让外部清理 IO 阻断 heartbeat 可达性）：有界扫描仍为 waiting_human、最新 active 且未取消的同 sandbox Attempt、有持久 human 事件和精确 pending agent_run 的 Job，再调用原清理函数；通用对账失败也不取消此独立 pass，不重放 Agent 或模型请求。

同一事务先按 Canvas/Job/Attempt/effect/lease 顺序锁定并重新核对绑定，任何外来归属在销毁前拒绝；锁保持到有界 destroy/消失确认与 SQL 结算提交，阻止检查后的 lease 漂移。只结清本轮 run；其他 pending/unknown 效果继续阻断回复/忽略。没有新服务、定时工作流或第二 destroy 回执账本。

Dispatcher finally 显式分流：实际 waiting_human 才调用该受锁保护的结算函数，拒绝后不回退无保护销毁；普通成功/失败/取消/超时等收尾仍销毁原捕获 handle，不能把等待专用函数的拒绝当作普通清理已完成。

Worker-plane 清理只向 SQL lease 记录的 owner 发起 destroy，然后使用该 owner 的 SDK 完整分页列表核对精确 resource ID，Runner 继续确认消失。无 owner、节点/key 缺失、查询失败或资源仍在都拒绝；多节点列表会跳过缺 key 节点，因此其空结果本身不是退出证据，connect/isAlive 的失败也不是证明。失败保留 lease；waiting_human 的未结清 run 在外部 destroy 已成功时仍保留 lease，直到 run/grants 结算事务一并删除匹配 lease，保证下一 pass 或重启后仍能找到原 owner。

本地 seed 在事务内建立并锁定 worker 行，再核 lease；FK 新 lease 插入与之串行，有 lease 时不能改 endpoint/protocol，提交失败不替换 key。client 缓存匹配当前 endpoint/protocol/key，避免向旧端点错误核验。重启时 remote key 要等待受治理注册/heartbeat 恢复，缺 key 期间仍明确未结清。

周期扫描按 Job UUID 有界轮转，游标在同一 Scheduler 进程内随每批最后一个已尝试候选前进，包括失败候选，排序在末尾环回；不可用 owner 不会永久占据固定首批。游标只影响遍历，不提供结算权限、不丢弃失败项，重启从头开始并重新验证事实；空批清空游标。limit=1 的两候选 SQL 回归覆盖前项持续拒绝、后项结算、环回及前项恢复。

现有 operator settlement 排除 active Attempt，不能作为此正常等待的自动恢复替代；未知效果、取消或归属不一致继续按原治理路径停止。

`POST /canvases/:id/messages` 的普通回复与既有 human-node ignore 入口复用同一续接函数。所有 waiting_human Job 都在 Canvas → Job → 全部 Attempts 锁内，先检查原冻结请求策略，再调用共享 `readRepairRequeueAdmission`；通过暂停、已接受完成、全部未结清效果和累计额度门后保存原策略、关闭旧 Attempt、原子撤销旧 Gateway/Control grants 并转 pending。只有修正根存在时才额外检查原修正期限与预算，并追加 `resume-frozen` 代际；普通无根等待不创建代际，也不能跳过通用安全准入。原冻结快照、回执、历史额度/费用和期限不重写；历史请求策略缺失/非法返回具体 409，不按当前配置补造。

同 message UUID 的读取在 Canvas 锁内串行化；相同回复和重复忽略只交接一次。准入拒绝通过原 `HumanInterventionError` 返回具体 409 error_code；消息、人工节点、代际和 Job/Attempt 变更在同一事务回滚。pending 转换意外没有结果时同样回滚，不提交只有代际而没有后继 Job 的半成品。恢复权限仍是原消息/忽略入口的权限，不借本修复授权新的执行范围或重放未知效果。

`repair-generation.integration.test.ts` 已加入真实 Control request_human → 受控 Runtime Adapter 的宿主清理函数 → HTTP 回复/忽略 → Dispatcher 领取与新 owner → Gateway 累计计费 → 完成门/终态结算，以及清理/撤销失败、未知效果、取消、旧 owner/外来 sandbox/无持久 human 事件拒绝，并发重复、额度/效果/暂停/原期限拒绝与 pending UPDATE 故障的全行回滚断言。

新增无修正根的回复/忽略正例、累计真实 Gateway token 耗尽、请求/未知效果/未知用量/暂停/策略损坏及 pending CAS 拒绝，核对完整历史、消息和 grants 回滚；另覆盖 destroy 已返回而撤销事务失败后的同 owner 清理重入，检查 run/grants 原子收口、原等待、Attempt 身份/预算、用量/回执不变且不创建代际；既有内核 settleEffect 推进 phase=settling、清空 current_effect_id 并记录 last_effect，不把这次合法状态转换误判为预算或归属改写。

#1011 新回归通过生产 Control HTTP、OpenSandboxRunner/worker-plane 和现有对账 loop（Provider 为受控替身）覆盖原清理调用 destroy 成功/SQL trigger 故障后结束、清空进程内 remote key 并重建 runner/loop模拟重启、key 恢复但资源仍在拒绝、最终精确 owner 确认消失后 run/grants/lease 原子结算，再实际回复/忽略、领取后继与 Gateway/完成。

核对失败时完整原 Job/Attempt/effect/grants/lease/用量不变，成功时严格核对既有内核结算状态变化且不重置账本或原回执；外来 lease 的直接调用必须零 destroy，销毁期间并发 lease 改绑必须等同一清理事务提交；worker 单测另核查询失败与 cache 身份变化，registry SQL 回归在锁等待期间插入 lease，核本地 seed 拒绝端点变更且原 key 保持。

已编写不等于已执行，也不冒充真实 OS 进程重启、OpenSandbox 服务端启停或完整真实 Dispatcher/CLI 运行。消息注入和显式 ACK 仍是两阶段；本回归的 ACK 调用领域 handler，不宣称真实模型已读取，也不冒充完整 Control ACK 传输端到端。`pnpm ci:integration:recovery` 使用受控替身模拟运行器和上游。

## 人工等待超时与未结清效果（#946）

2026-11-06 核对 `c0809b3e`：人工等待已有独立配置和最近 human 事件时钟；但定向对账报告残留时，旧路径只追加“先对账”的文案，随后仍把 Job 写成 failed/human_timeout。修复后，系统在 Job → Attempt 锁下执行检查：有残留或本轮有结算进展保留 waiting_human；最终 UPDATE 还要求该 Job 的全部效果为 settled，覆盖对账扫描排除的 active Attempt 和 planned 效果。被阻断的 Job 不进入 Reaper 的终态返回列表，因此不触发 human_timeout 计数、终态清理或 Canvas 失败推进。

不刷新原 deadline、预算、token 或 Attempt，不自动重放/结算未知效果，不改 Finding、Report 或已接受人工请求。人工等待仍可被已有显式取消/回复流程处理；#946 当时不覆盖所有回复恢复路径。普通及修正根关联的回复/忽略共享准入候选见[交接](#人工等待修正链交接1012)。这些证据不代表已在生产环境验证普通等待流程。`human_messages.delivered_at` 表示人给 Agent 的消息已注入，不是 Agent 请求已经投递给人的证据；“实际通知投递后计时”未在此实现；#946 的未结清效果误判核心故障已工程收口，通知计时仍是独立未交付范围。

`pnpm ci:unit:job-lifecycle` / `pnpm ci:integration:job-lifecycle` 的既有入口增加未知效果、部分对账进展、active/inactive Attempt × planned/pending/unknown、多 tick 无变更、显式结算后正常到期的回归。这些回归仅使用合成 SQL 和替身。

## 恢复准入与执行代际

同一 Job 累计保留修复次数、revision、token 根及已知和未知用量。`resume` 保留原冻结快照且拒绝身份漂移；`rerun-current` 重新核对当前配置和目标授权。存在拒绝历史时，两者仅在旧效果全部结算、原期限未到、预算仍允许且未暂停/接受完成时追加新代际。锁顺序为 Canvas → Job → Attempt；与旧 effect intent 写入、Dispatcher 领取互斥。 pending 转换意外返回空结果时抛错回滚整个事务，再在事务外映射业务拒绝；批量恢复不得跳过失败成员并提交其他成员。隔离 SQL 触发器故障注入覆盖该回滚边界。

恢复事务在旧快照仍可用时调用共享 `inspectGatewayRequestBudget`，通过全部只读门后再调用 `ensureGatewayRequestBudget`，把完整原请求策略保存在内核 `control_receipt`，包括从未签发 token 的 workload。普通无修复回执的恢复也执行该步骤；批量先检查所有成员，再写入。历史策略缺失/非法保持明确拒绝，rate-limit、dedup、policy receipt 与 pending 转换共同回滚。Gateway mint/admission 消费策略回执已由 #928 与 #930 联合合入；请求上限的组合工程证据见下文，不由单独保存回执推定。

`rerun-current` 保留原已授权 Pi 扩展选择并重新经过当前镜像/扩展准入。创建与恢复共用 `job-runtime-freeze.ts`，按平台配置一致重冻 quota、runtime knobs、profile 和 launch；较大的新配置不会授权提高旧 Job 持久请求策略。

恢复准入与 Gateway 使用共享 main token allowance：OM 的已结算后台用量不消耗 main reserve；同 Job 已有 OM token 历史时，即使 `rerun-current` 不再选择 OM，也保留 workload 计费隔离和历史有限上限。未启用过 OM 的 Job 继续使用全 Job token 额度。此隔离不豁免旧后台 pending/unknown effect：建立新代际前仍须全部结算。请求次数上限是独立约束，不因本 token allowance 修正而扩大。 allowance 将尚无账本的 pending reservation 返回为 `JOB_TOKEN_USAGE_PENDING`，不冒充 unknown 或零成本；未知/缺失结算仍返回 `JOB_TOKEN_USAGE_UNKNOWN`。两者均不授予新代际。

代际事件保存 `supersedes_attempt_id`、`previous_chain_status=superseded` 和唯一下一 `target_attempt_no`。待领取时 owner 为空，不能用于模型调用；领取后 Gateway 和完成门共同解析相同 owner。原负回执/费用不修改，模型调用继续归因到原 repair receipt；新完成提案使用累计下一 revision。原 key 查询和传输重放保持原结果，不把历史 next_action 当成当前许可。手动入口的成功只表示已入队；完成必须等新 Attempt 通过完成门和终态结算。

已启动 stale Recovery Hub 用原 grant 提交 `release_stale` 后正常结束；读取新投影不扩大旧 grant。退出动作不对账、不改变目标状态。原 Hub 存在未知效果时，后继 Hub 仍不能获得执行权；新 wake 继续消耗原根额度和期限。

### 缺损快照的可信显式恢复（#943）

2026-11-07 源码核对（开发基线 main `551a2689`）：普通 mint、运行及 `resume` 仍只认旧冻结输入，缺损字段明确拒绝，不暗中加载当前 RoleConfig。单 Job `rerun-current` 是显式的新执行授权，重新冻结当前配置并重新检查 target authority、镜像、扩展及权限；它不是旧协议兼容或无条件重放。可信预算准入有两个独立来源：

- 完整、版本/宿主身份和确定性 event ID 均有效的 `gateway_request_budget` 内核回执，保留总/main/background 全部原策略，包括从未 mint 的 workload。与当前配置、全部历史回执和所有撤销/过期 token 的有限上限取交集；旧 knobs 若仍有合法请求上限也必须保留。损坏回执/残留非法上限不得忽略。
- 仅针对创建时整段缺失 `runtime_knobs` 的首次执行前失败：真实 Dispatcher 在任何 runtime IO 前执行预算检查，失败时以 Canvas → Job → Attempt 锁保存 `gateway_snapshot_preflight` 内核回执。写入时核对当前 claimed Job、唯一首次 active/preparing Attempt、未绑定资源、原完整快照摘要以及无 effect/token/capability/usage/其他事件历史；重复 checkpoint 不重复写。

  预算 preflight 拒绝不自动派新 Hub；独立 Verify 恢复事务仍关闭失败 round 并结算 Finding，但同样禁止此次收口触发 Hub。失败 Job/Attempt、节点及 Verify round 结算不应因下游当前配置无法解析而回滚，仍待显式恢复。恢复重验 Job/Attempt/snapshot 摘要、宿主身份、事件 ID 与完整空历史，不能把失败状态、空 token 查询、没有 sandbox ID 或 Provider 异常当作替代证明。

两条路径都在 Canvas → Job → 全部 Attempts 锁下只读预检；unknown/pending/planned effect、未知 token 用量、已接受完成、暂停、修正期限/次数或累计额度耗尽仍阻止入队。全部门通过后才在同一事务追加原生预算回执、撤旧 grant、安装新执行快照和转 pending；原 Attempt/回执/费用/修正链及 deadline 不重写、不补造。新 policy 更大或 0 不删除旧有限上限；更小交集已经耗尽则沿用 `REPAIR_REQUESTS_EXHAUSTED` 明确拒绝。

`resume` 的 `GATEWAY_REQUEST_BUDGET_INVALID` 仍带 `missing_fields`。只有核验上述 rerun-current 条件通过时，诊断返回 `next_action=rerun-current`；否则 `inspect-job-recovery`。诊断本身没有写入效果。显式恢复缺少完整可信预算或执行前证明时为 `GATEWAY_REQUEST_BUDGET_HISTORY_MISSING`，包括未部署此 checkpoint 的历史缺损 Job；不能为使它们恢复补造证明。Web 只展示宿主下一步，让用户明确选择，不增加轮询/通知/配置、不自动补冻或重跑、不跳转无关账号设置。批量 resume 仍按旧快照保守准入，不借单 Job 显式操作绕过全批事务。

实现入口为 [`gateway-request-policy.ts`](../apps/scheduler/src/gateway-request-policy.ts)、[`gateway-snapshot-no-start.ts`](../apps/scheduler/src/gateway-snapshot-no-start.ts)、[`dispatcher.ts`](../apps/scheduler/src/dispatcher.ts)、[`rerun.ts`](../apps/scheduler/src/domains/job-control/rerun.ts)和 [`useJobRerun.tsx`](../apps/web/src/useJobRerun.tsx)。

遵循 [ADR 0016](architecture/adr/0016-repair-execution-generations.md) 与 [ADR 0022](architecture/adr/0017-transparent-gateway-settlement.md) 的现有回执/累计预算决定，不新增 schema、状态或执行通道。preflight no-start 不是 Gateway transport settlement、Agent ACK 或模型成功。

回归扩展既有 `job-rerun.integration.test.ts` / Web 测试：真实 Dispatcher 的执行前拒绝（runtime sentinel 不得调用）与 checkpoint helper 的持久去重 → 真实 HTTP 只读反馈 → 显式补冻 → 真实领取/新 Attempt → 生产 Gateway mint；完整历史预算恢复和原 Attempt/receipt 不变；无证明、错误宿主身份、快照变化、多 Attempt、pending/unknown effect 及撤销 token 的已耗尽上限拒绝后比较完整原状态。此链不调用上游模型，mint 成功不表示 Agent 完成。入口已接 `ci:integration:recovery` / `ci:unit:credential-compatibility`。这些回归不能证明生产旧 Job 已恢复或模型效果有所改善。

## 完成失败诊断候选（#951）

完成失败诊断已随 #963 合入并工程收口（2026-11-07 核对；2026-12-22 同步 #1749 / #1751）。诊断不改变完成门或已有 Job 状态。`executeReal` 在运行器异常、最终语义/runner 失败及本地未观察到 done 时，先向现有受权限保护的 normalized evidence stream 写一条版本化 `run.completion_diagnostic`，再完成归档；正常接纳完成不生成缺失完成诊断。若核验到 `completion_state=rejected` 且存在平台未决外部效果/账本阻塞（`COMPLETION_EFFECT_UNKNOWN` / `REPAIR_USAGE_UNKNOWN` / `REPAIR_USAGE_PENDING` 或核验通过的 `completion_recovery`），对外归因为 `PLATFORM_COMPLETION_BLOCKED`（透出脱敏 `recovery_ref`、恢复状态与 `effects[].effect_kind/status`），并在存在 `status='needed'` 恢复根且满足画布绑定、冻结期限与活动 Attempt 守卫时移交至受治理平台阻塞等待态（写不可变 `completion_recovery` `kind='handoff'` 宿主回执、复用 `waiting_human` 且不建人工待办），供恢复泵唤醒定向恢复 Hub 并在到期/耗尽/收到合法 `stop` 时有界收口，对账完成后须经既有显式恢复准入（新执行代际）重新过完成门；其余缺 done 情形使用 `AGENT_COMPLETION_UNOBSERVED`，不把“未观察到”命名为 Agent 故意跳过，也不凭同现的预算/HTTP 错误推定平台责任。

诊断只含 Job/Attempt 身份、最后已持久化工具名称/结果类别/证据游标、脱敏完成恢复投影（如适用）、按真实次序带 `sequence` 与 `observed_at` 记录的核心工具 handler 拒绝（`last_host_rejection`，不再被更早的 `analysis_complete_gate` 覆盖）、独立历史收口门阻塞项（`analysis_gate_rejection`，含白名单 `gateBlockers`）、独立隔离的可选收尾/辅助工具拒绝（`optional_tool_rejection`，如 `submit_task_knowledge_suggestion` 的 `KNOWLEDGE_SCOPE_DENIED`，不混入完成失败主因或完成拒绝消息），以及 Job/evidence/原 completion 回执引用。工具参数、返回正文、summary 和 transcript 尾部不复制进诊断或公开日志。`last_persisted_tool` 的时间为宿主看到持久化完成的时间，不是模型读取或执行 ACK。真实控制错误和运行器异常仍保留原抛出对象/错误分类。

只读统计通过 `artifacts.source_event_id` 与同 Job、同 Attempt 的事件关联 Artifact 版本记录和当前 Finding 投影；历史 Attempt 不能充作本轮产出。没有事件归属的 Job Artifact 独立记为未归属；报告表没有 Attempt 身份，`reports=null` 并说明不可归属，不假造本轮零报告。产出数量不是完成、Verify、效果结清或可重放的证明。

完成回执按原 Job/Attempt、冻结 snapshot digest 和内核 receipt identity 复核，只投影 key/revision/状态/拒绝码，不回显输入。区分未观察到持久回执、拒绝、接纳待结算、done 事件已持久化及未知；done 事件存在仍不是 Job 终态成功。读取/归档失败分别明确记 unavailable，不推断零费用、零产出或无提案；原回执不改写，不换 key 重发、刷新预算或增加 `succeeded_with_warning`/开关。下一步仅由有权用户检查原回执、证据及既有治理恢复门。

实现入口为 [诊断收集器](../apps/scheduler/src/completion-failure-diagnostic.ts)；接线复用 `pnpm ci:unit:executor-real` 与 `pnpm ci:integration:recovery`。单元、真实 executor 替身及隔离 PostgreSQL 回归覆盖异常保留、正常完成不误报、跨 Attempt 产出隔离、拒绝/接纳/事件状态和不可变原回执。这里的源码与断言不代表已执行通过；生产归因、全量记录覆盖及没有 Attempt 归属的报告统计仍未验证。

## 审计矩阵

下表“实现”指已合入源码及接线；不是未运行测试的通过结论。

| operation / 原因 × 当前状态 | 接受/未知效果与反馈 | 合法下一步 / 终止条件 | 实现与工程入口 |
| --- | --- | --- | --- |
| Control schema、字节、引用错误，活动合法会话 | model_correctable；不回显原文 | 按字段/约束修正；期限/lease/权限获胜 | shared RepairFeedback、platform-api routes；`pnpm ci:unit:capability-pack` / `pnpm ci:integration:platform-api` |
| key/revision/event-id 缺失或冲突 | 统一 repair 与 current_state_ref；冲突不能猜测原请求失败 | 缺头补头；冲突先读原回执，当前状态允许才作新提案 | completion HTTP integration；同上 |
| request_human、done、hub_decision 已接受后冲突 | accepted_terminal / accepted_effects；permanent_failure | 原提案结算或人工等待；不建议相冲突终态 | executor terminal-race、completion integration；`pnpm ci:unit:executor-real` |
| 同 key 三次重放、进程重启 | 原不可变 receipt/result，不增加 repair count | 读取当前 execution_state；新语义使用累计下一 revision | completion integration / crash；`pnpm ci:integration:platform-api` |
| failed / waiting_human 后手动 resume/rerun | Scheduler 新代际，与 Gateway/完成门共同归属 | 安全前提满足才入队；新提案仍需最终结算 | repair-generation integration；`pnpm ci:integration:recovery` |
| 新代际前旧 pending/unknown、用量缺失、预算/期限耗尽 | 状态变更前 blocker；无新 owner、无预算刷新 | 先治理对账；未知永不换 key 或新 Attempt 重放 | repair admission + Gateway budget；recovery/platform-api 集成 |
| 重复恢复、旧 callback/token、Reaper/取消/lease 竞争 | Job/Attempt fencing，旧 grant 撤销，旧回执可查 | 当前 owner 才可提交效果；不复活终态 | generation / job-attempt / event-ingestion / lifecycle 回归；`pnpm ci:integration:job-lifecycle` |
| 已启动 Recovery Hub 的 grant stale | recovery_stale；原 grant 可 release_stale | 干净退出后由 Scheduler 新授权；未知 Hub 效果阻断 | recovery HTTP/PG integration；`pnpm ci:integration:completion-recovery` |
| emit_* / Plan / request_human 内部 handler 抛错 | 通用 500/HANDLER_FAILED = unknown；原领域持久 receipt 优先 | 先查回执/当前状态和对账；不得自动重放；handler 未注册才 transient | platform-api HTTP、repair-feedback 单测；capability-pack/platform-api 集成 |
| 能力发现、Knowledge/Skill 生命周期或权限拒绝 | #911 保留 category/next_action；非 model_correctable | 当前授权/状态失败停止；内容修正不恢复权限 | project-knowledge runtime-feedback；`pnpm ci:integration:project-knowledge` |
| Claude Code / Pi / DSH | 实际 adapter + 合成协议、真实 Control/PG；接受完成处理由 #913 补齐 | 原活动执行内反馈；DSH 不承诺 persistent session resume | [CLI 矩阵](REPAIR_FEEDBACK_CLI_MATRIX.md)、executor terminal-race、runtime recovery suites |
| Web 错误建议 / 已结束会话 | 宿主 execution_state；无宿主投影时保守提示检查恢复 | request_recovery 是请求准入，不是自动继续/成功承诺 | task-actions/repair-feedback；`pnpm ci:unit:web-facts` |

现有回归覆盖多个入口的组合，不声称穷举所有 operation × 状态的笛卡尔积。生命周期、权限和未知效果门没有被错误分类放宽。内部故障实际发生在哪一层及是否已提交，必须以对应持久回执/effect 证据判定，不能仅凭 HTTP 500 推断没有效果。

## 验证边界与注意力成本

本地检查仅包括静态阅读和 `git diff --check`。测试、构建和 typecheck 以对应最终 SHA 的 GitHub Actions 结果为准。

联合请求额度回归依赖 #928 consumer：真实创建/HTTP 恢复/Dispatcher 后首次 OM token 仍受旧 10/8/2 策略约束，并覆盖未签发任何 token、连续恢复和非法原策略整批拒绝。该联合代码已包含在下述 main 工程验收基线。新增恢复测试覆盖 OM main90/后台15/主上限100 的恢复与重新冻结最终结算、main 耗尽和旧后台 pending/unknown 的无变更拒绝，以及重冻后旧模型拒绝/新模型成功。使用隔离随机 PostgreSQL、假凭据、loopback 假上游和受控 runtime handler；真实 HTTP handler、预算、回执和最终 ingestion 属于工程覆盖，不是生产运行或真实模型理解。源码和测试接入记录不能替代对应提交的 Actions 结果。

界面复用已有 Job 诊断和恢复入口，不增加通知/配置；当前状态明确区分等待人、平台对账和可请求恢复。没有宿主许可时不显示“安全重试”，减少用户误判和重复点击；响应仍需服务端实时准入。

### 恢复与额度回归

普通恢复即使从未产生 rejected completion，也必须通过暂停、所有旧未结算效果、已接受完成与累计模型额度的只读准入；只有修复 revision/deadline 依赖 repair root。无 root 的单 Job resume/rerun-current 与 sibling 批次负例验证拒绝不修改原状态。隔离数据库的第二 sibling 策略 INSERT 故障测试以非事务 sequence 作为到达见证，确认第一份策略回执及双方 dedup/rate-limit 写入后才抛错，再比较整批持久状态全部回滚；该测试的工程证据归属下述 main 验收基线。

无 repair root 的额度负例通过两个真实 loopback Gateway grant 累积结算：请求 4+4 达到主上限 8、token 10+10 达到主上限 20。resume、rerun-current、resume-session 均断言额度错误、没有额外上游调用且整批持久状态不变；未手工写费用账本或请求计数，工程证据归属下述 main 验收基线。

Hub 普通 Intent 和 PlanTask 创建也经过统一 `freezeJobRuntimeConfiguration`，不再把缺 runtime knobs 的 resolver 快照直接公开为 pending Job。`plan-execution.integration.test.ts` 使用真实 Control→ingestion 创建并检查完整 knobs/profile/launch，以及普通 Intent、PlanTask 图写入故障后的原子回滚；仅合成夹具，工程证据归属下述 main 验收基线。

专门 Hub Pi+OM 回归位于 `repair-generation.integration.test.ts`：正式 Control `submit_hub_decision` → 只读预检 → ingestion 以真实 resolver 创建 pending Worker，不回填快照；检查 10/8/2 配额、完整 knobs、profile 与 launch 一致。缺少有限分配、分配超过总额均在预检返回 `pi_om_configuration_invalid` / `permanent_failure`，指向平台管理员且禁止 Agent 扩额或换 key 自动重试；断言无 ingestion、子 Job、图或已接受语义效果。此合成覆盖归属下述 main 验收基线，不代表真实模型验证。

### 工程验收基线

2026-11-06 工程证据：发布协调者已验收 main `616d7a3651c0e0b89d9457f4f435c02f51f8561b` 的核心与五项专项 Actions 日志，链接集中见[发布基线](RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)。后续提交仍须独立检查，不证明正式发布、生产或真实模型结果。

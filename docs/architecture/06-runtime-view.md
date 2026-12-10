# 06 运行时视图

#1211 的任务创建将画布、根节点、冻结目标和首个 Job 放在现有 `createJob` 的同一事务中，沿用有界数据库冲突重试。设备准入与快照冻结失败回滚完整创建，提交后的统计和 Provider 模型审计继续由公共入口处理。正常 HTTP 与拒绝后记录完整性回归接既有 device-lease Actions。

> 状态：**as-built**（#741；#767/#775 同步）。描述任务从入口到报告的正常链路，以及越权、超时、取消、重启、未知效果和人工路径。
> 同步日期：2026-12-08

#1252 的[Responses 完成尾部与结算时序](../MODEL_GATEWAY_TRANSPARENCY.md#responses-完成尾部与结算时序1252)在已验证完成后允许单个精确结束标记。未压缩 Responses SSE 暂存当前完成块至原流结束和 usage/effect 事务处理后再交付，原 deadline、取消、回显与未知效果规则继续生效。前序内容保持流式，现场尾帧与最终 SHA Actions 另验。

#1133 的自动 Hub worker intent 与人工 Finding 补证入口，在冻结网络策略后、运行配置前统一调用设备要求冻结。显式 adb/hdc 要求重核项目 opt-in、已配置 rig、已启用 transport、独占及出网授权，进入 Job snapshot 后由既有设备租约入口再次授权并发放短期 grant。无显式设备要求的目标继续远端路径，镜像缺 SDK 或固件不用于推断设备能力。人工无定论事务、CAS 和审计见[接口边界](09-interface-specs.md#人工结束技术验证1133)。

## Verify 补证无进展开关（#1133）

用户于 2026-11-20 确认本轮收口无进展循环、关闭开关与人工技术收口。可信早期运行能力判定尚未交付，由后续增强 [#1179](https://github.com/SummerSec/DeepSonar/issues/1179) 跟踪。

`closeVerifyRound` 复用 `rulesForProject` 的项目 → 全局 → env 有效规则。`maxNoProgressRounds=0` 关闭本入口的缺项重复刹车，正值继续采用独立阈值 `VERIFY_NO_PROGRESS_LIMIT=2`，第二次连续相同 `decision_missing` 回弹时收口 `needs_human`。每轮决策缺项仍写入 round 快照，业务轮数上限、证据门与基础设施失败处理继续分别执行。现有 PostgreSQL 生命周期夹具通过真实 `closeVerifyRound` 事务与轮次读写，覆盖 0 下连续三轮保持 `rework` 且无人工 blocker，以及 1、5 下第二轮收口并记录 `verify_no_progress`。回归接 `pnpm ci:integration:verify-eligibility`，本地未执行，最终 SHA Actions 待验。规则分类见[用量说明](../USAGE_LIMITS.md)。

#1119/#1046 的[创建故障与管理探测](../OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046)把服务故障计数与重放准入分别判断。真实 create 阶段 5xx 和目录创建 500 计入现有进程内熔断，未知效果仍拒绝重放。Scheduler 以带 `OPEN-SANDBOX-API-KEY` 的只读 List 探测管理面，List 成功与实际创建成功分别观测。半开单名额、出站前 episode 重查和过期准入延期沿用[默认不限调度配额的恢复边界](#默认不限的调度配额1123)。

## 行锁竞争后的认领唤醒

定时开工按「有待执行 Job 的活动画布」读取最早开始时间，Dispatcher 只为最近的未来时刻挂表。收到已到期通知时立即检查待执行队列，并保留其他任务的定时器；定时器触发后仍走正常认领入口重新核验任务资格。通知断线或读取中断时，定时从持久记录重建，不依赖进程内残留状态。

Dispatcher 的有界候选页先读身份，再以 `SKIP LOCKED` 取得 Canvas/Job 行锁。锁定复读结果少于选中的候选时，现有 [schedule-wake](../../apps/scheduler/src/schedule-wake.ts) 绑定登记一个可合并的延后认领唤醒；候选也可能已变化或消失，下一轮仍完整复读与核验，不凭旧身份授予执行资格。重试延迟以代码为准，不新增用户设置。

该唤醒只由一次未完整取得候选的认领扫描触发，后续仍遇竞争才续约，不开启全局轮询；与未来任务/知识的定时器分开，数据库刷新不会误清理，Dispatcher 停止会清理两者。暂停、配额、队列、图阶段和未知效果边界不变。本修复不改变 #1118 的多项目公平性策略。

NFR-REL-001 的 PostgreSQL 回归分别持有 Canvas 与 Job 行锁，验证其他画布仍可认领、解锁且无通知时自动重试；单测验证合并、停止及没有竞争时不自循环。红测提交 `eacab795` 的 [Actions](https://github.com/SummerSec/DeepSonar/actions/runs/44492076844/job/135450035484) 已确认旧实现的 Canvas 解锁断言失败，修复提交的最终 Actions 另验。历史 run `44479265231` 缺少逐轮锁快照，不能据此断言当次持锁者；本轮旧实现的冒烟亦可通过，历史具体触发时序未证实。API 冒烟失败时额外记录只读连接/等待/阻塞者摘要及平台认领暂停状态，不输出连接凭据或 SQL 业务内容。

## 自动清理归属与共享资产只读探针（#307 评审补齐）

双 canonical UUID 标签只用于定位资源，不能证明资源属于当前部署。扫描沙箱清理必须以本库 Job/Attempt 与已记录的 sandbox 绑定核验归属；缺失、冲突或查询失败时不执行删除。Docker 卷创建前由 Scheduler 记录 `jobId` 与 `generation` 的分配回执（`shared_assets.allocate_docker_volume`）。扫描时按卷标签里的回执编号查询本库 `audit_logs` 主键，核对写入方、操作、`jobId` 和 `generation`：新分配的带回执卷在 Job 行已删除时可自动回收精确卷；错配或伪造回执触发 `unknown_owner` 冲突拒绝并计入 `deepsonar_cleanup_skipped_volumes`。该机制的前提是单个 Docker daemon 由单一数据库谱系独占管理；与原库共享同一 Docker daemon 的克隆/恢复库不会被区分成独立安装，未额外绑定安装/宿主作用域前禁止共享同一 daemon 自动回收。缺少本库回执的历史存量卷（如 #1489 现场既有旧卷）在 Job 不存在时永久保留、绝不自动删除（需人工核对后手动清理），独立计入 `deepsonar_cleanup_untracked_volumes` 而不刷冲突告警；Job 仍在库中的无回执卷仍须按本库 Job 生命周期核验。启动与周期扫描保留同一归属边界，本库已知终态资源仍按原生命周期锁和重核规则回收，不以当前库中不存在为删除授权。已由管理或执行生命周期确认的精确共享资产清理保留原语义，不能由扫描路径借用该入口追认未知归属。

[历史 Docker 卷只读归属核对](../SHARED_ASSET_BLOB_STORE.md#历史-docker-卷只读归属核对1489)逐卷输出本库归属证据。启动指标复用同一清单逻辑。周期清理持锁复用归属分类，`untracked` 不增加 `unknown_owner`。

共享资产的 guest 探针要求冻结挂载路径唯一、选项明确包含 `ro` 且不含 `rw`；失败进入既有 provision 清理。此探针只证明 guest 观察到的只读状态，不认证远端挂载来源，也不以 Scheduler 本地 inspect 代替执行端证明。Kubernetes 逐容器资源强制证明仍按 [D-10](12-risks-and-tech-debt.md#2-当前实现债务)记录，不由本修复推定解决。

行为回归沿用 runtime-cleanup、job-lifecycle、dispatch-limits 与 runtime-sandbox 的现有 Actions 入口；最终 SHA 待验，未执行生产清理或真实模型任务。

## 进度积压消费与保活（#1092）

runtime-sandbox 在 PTY chunk 和内层 RPC record 边界按时间/项数协作让出 Node
事件循环，使自动 Pong 与终止/取消观察不被纯微任务消费长期推迟；不暂停 socket、
不丢弃/去重进度。shared-types 的 OM 文本策略仍服务运行时、归档和 Web，普通
多行输出跳过无意义的 JSON 解析异常，转义和畸形 OM 内容继续脱敏。
IR-001 的传输和权限归属不变，单次同步工作不能被协作预算预占，队列容量上限
也不是本次交付。机制、独立线程保活夹具与历史证据限制见
[CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#进度消费与-websocket-保活1092)，
最终 head 的 Actions 见 PR #1093；无生产重跑或部署。

## OpenSandbox PTY 退出与传输中断（#1088）

有效 execd 退出帧、WebSocket close/error、握手失败和宿主主动终止分开记录；
没有退出帧不生成 CLI 退出码。首个终止原因与有界后续关闭观察经 RuntimeProcess、
runner `onEvent` 进入现有 normalized Evidence，关闭码缺失明确未知。
成功终态后的主动终止沿原协议收尾，意外传输失败不因完成文本而被吞掉，也不触发
自动重连或新 CLI。诊断投影、脱敏与 50ms 收集界限见
[CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#opensandbox-pty-退出诊断1088)。
该变更补齐 IR-001 工程诊断，不新增 Job 状态、控制 API、权限或效果结算通道；
最终 SHA Actions 待验，历史现场原因仍未知。

**#1339 宿主归属**：PTY 传输失败（`OPENSANDBOX_PTY_TRANSPORT_ERROR` / `OPENSANDBOX_PTY_TRANSPORT_CLOSED`）收口时，若这次失败记录还没有宿主归属，按**当时仍存在的** worker-plane 租约（`worker_sandbox_leases`）补一次 `worker_id`，写进该次 Attempt 的 `outcome_json`；租约已释放或本就没有租约时诚实写 `null`，不从代理地址、API URL 或错误文本反推，也不回溯历史记录。该归属只用于事后核对「故障是否集中在同一台宿主」，不改变派发、重试或隔离决定；隔离本身见下一条。

**#1339 宿主隔离（首版）**：同一宿主在窗口内出现**多个不同任务**的 PTY 传输断连时，只登记「待独立健康检查」，不立即停派；单独任务反复失败与归属不明都不触发。Dispatcher 的检查**不借用业务沙箱**，先按探针标记（`jobId=pty-health-probe`）做前置只读 `list()` 核对：确认有残留探针时绝不新建并落库 `dispatch_probe_unknown_at`；若前置只读 `list()` 失败（此时尚未发起 `create()`），绝不误锁 `unknown`——命中明确主机不可达/未受理错误（`ECONNREFUSED` / `ENOTFOUND` / `EHOSTUNREACH` / `ENETUNREACH` / `EAI_AGAIN`）直接判确定不健康并走停派（`attempted`/`unknown` 保持空），其他瞬态失败（超时/5xx/断连）回「无法验证」并释放租约等待下轮重试。确认无残留后，才在即将调用 `create()` 前落库 `worker_nodes.dispatch_probe_attempted_at`（防止发出去即崩溃时被其他副本按租约过期误接手），随后用 `DEEPSONAR_OPENSANDBOX_PTY_PROBE_IMAGE` 起一次性探测沙箱：建完即清理创建定时器并复核探针数量，复查失败或发现多个探针时跳过 PTY 往返直接按有界超时回收探测沙箱；正常情况跑一次 `pty=true` 往返后按有界超时销毁，只有 PTY 进程正常退出才算通过，传输失效、超时判失败。创建后拿不到句柄且无法证明宿主未受理（包括连接被重置或创建超时）、建后复查失败/发现重叠探针、或清理失败/超时时，一律把未知记成宿主级持久状态 `worker_nodes.dispatch_probe_unknown_at`（跨副本、跨重启阻断自动重建，不依赖租约自然过期），不改写停派状态。没配置探测镜像时如实回「无法验证」并释放本轮探针租约，不改写停派状态。检查**失败才暂停向该宿主派新任务**，已在运行的 Job、已建立会话、已有沙箱都不动，也不删除。停派状态写进 `worker_nodes.dispatch_paused_at`，领取 SQL 直接过滤，心跳不会清除它。多调度器靠 `worker_nodes.dispatch_probe_started_at` 互斥，单台宿主的查库或探针异常按宿主隔离（未落 `attempted` 时尽力释放租约），不拖停后续宿主。空闲停派宿主由挂在 `startDispatcher()` / `stopDispatcher()` 上的定时复检循环（`startWorkerHealthCheckLoop()`）与最小复检间隔（`WORKER_HEALTH_REPROBE_INTERVAL_MS`）驱动，即使没有新任务事件也能在宿主恢复后自动连续验证两次并恢复接单。滞留轮次（`probe_unknown_at` 或 `probe_attempted_at` 非空）维护者可通过只读的 `GET /workers/:id/probe-state` 查看当前 `check_token`、滞留时刻与停派状态（仅未绑定项目的平台管理员可读，项目限定 token 返回 `403 PROJECT_SCOPE_FORBIDDEN` 并写拒绝审计）；只有人工/维护流程在确认宿主侧已没有遗留探针后，按核对时的轮次令牌显式调用 `clearWorkerProbeUnknown(workerId, expectedToken)` 才恢复自动检查。恢复要求**连续通过 `resumePasses` 次**（计数在 `worker_nodes.dispatch_resume_passes`，一次失败清零）；写入与解除都用 `worker_nodes.dispatch_check_token` 做 CAS（由数据库 `RETURNING` 返回新令牌），迟到的旧结果不能改写新一轮隔离；落地 `verified` / `resumed` / `paused` 后清理进程内待检标记，未停派的宿主验证通过后立即释放探针租约。

**#1181 宿主主动终止**：FR-JOB-005 独立核对旧执行清理和传输中断。只有匹配当前 Attempt、沙箱与效果的宿主审计能确认主动终止。主动终止阻止自动恢复，迟到的传输观察不能改写这一结论。确认沙箱销毁、撤权、租约释放和精确结算后，仍保留旧执行已退出的事实。单独的 `HOST_KILL` 错误文字不能证明终止或清理。隔离 PostgreSQL 回归覆盖这些分支。

## 人工等待后的新执行（#1074）

人工响应超时只记 overdue。CLI 退出后宿主暂停本轮新进程，有限保存工作文件；原 worker/Attempt 可信销毁并原子结算 agent_run、撤销 grants 后，Attempt interrupted，Job 保持 waiting_human，无执行槽占用。回复先持久化，再经原准入写唯一 successor；Dispatcher 重验 owner/断点/快照与实时目标授权。当前模式是恢复业务文件、累计已 ACK 文字决定和有界上下文的 structured 新会话，原 Session 仅作归档证据。累计有效执行时间暂停于可信回收，不扩展原 repair deadline。完整边界见[人工续做](../HUMAN_CONTINUATION.md)和[ADR 0022](adr/0022-human-continuation.md)。

业务文件清单 v2 仅恢复所有者读写及原所有者执行能力（0600/0700），上传前校验路径、上传后核验内容与权限，失败阻断启动。

运行时主线由 Scheduler 编排，Hub 和 Agent 都通过有界上下文和 Job-scoped Control 操作参与。Canvas 是过程/观察真相，Artifact 是结构化内部写入真相，Evidence 是沙箱执行与原始证据真相，报告是冻结输入后的投影；不能用制造者文本互相替代。Job/Attempt 状态的完整规则见 [ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md](../ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md)。

### Pi 模型消息错误与执行结算（#1072）

Pi RPC 的单次模型错误先等待同进程内部重试与 `agent_settled`，不立即关闭 stdin。重试仅回滚失败消息的输出，保留先前已完成消息；去重与空响应判断限定当前消息，新 RPC turn 清除消息基线。实际后续成功消息可清除待判定模型错误，重试成功事件本身不能证明完成；耗尽、取消、RPC/扩展/进程错误继续失败，原完成门、Session/Attempt 和累计预算不变。实现与现场证据边界见 [CLI adapters](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-单次模型失败与内部重试边界1072)；最终 SHA Actions 待验，未重跑现场 Job。

## 基础镜像构建输入（#992 前置切片）

[base Dockerfile](../../deploy/Dockerfile.agent) 使用完整 CLI/OM npm 锁、固定 Debian 快照及 fd 双架构资产；CLI 原生 hooks 继续执行，标准全局布局保留 Pi SDK 解析，自有 npm/corepack 不由全局安装清空。OM/DSH 仍使用原 canonical prefix。HTTPS 快照先由固定 Node parent 的 CA 引导，再校验实际 APT cache 中的 signed InRelease 身份后安装；不回退 live。

源码/锁/验证入口及尚未执行的原生验收见 [CI 构建输入](../CI_COST_ACCEPTANCE_992.md#6-基础构建输入冻结992前置切片)。这是构建依赖冻结，不改 Job 快照、权限、CLI 版本或恢复；PR→main 复用仍未实现，当前提交全部测试和发布门保持。

## Finding quality worker and preload (#819, 2026-11-01 merged engineering slice)

[Startup](<../../apps/scheduler/src/index.ts>) freezes [loaded quality assets](<../../apps/scheduler/src/domains/project-finding-research/quality-assets.ts>) before application schema SQL/service startup. Node24 synchronous [source capture](<../../apps/scheduler/src/domains/project-finding-research/quality-source-capture.ts>) is preloaded after TSX/source transforms and before the fourteen governed modules, capturing actual nextLoad source bytes before evaluation. [Dev/start](<../../apps/scheduler/package.json>) and CI direct compiled starts carry that preload. Missing/late capture fails closed, with no disk reread; Node/loader/preload are TCB, not self-signature or successful evaluation proof.

The existing maintenance gate owns [quality-worker](<../../apps/scheduler/src/domains/project-finding-research/quality-worker.ts>) startup/stop. Stop synchronously forbids new ticks and returns its owned in-flight drain; startup retains drains across maintenance close/reopen and waits for them before SQL end. Each RR tick locks current/head/work and appends one admitted holdout-subject observation with generation/ordinal checkpoint. A separate completion tick appends zero observations, re-observes the full bounded cohort, recomputes metrics and binds actual work/dataset/run/evaluation. Report and review readers reconstruct the same durable/current-source chain in their caller RR snapshot; stale/conflicting work fails closed. This is bounded engineering, not measured throughput or production drain evidence.

Protocol freeze/declaration precede separately committed raw holdout exposure; later parse/admission failure cannot erase it. `admitted`, `completed` and `reviewed` are structural stages, never current quality certificates. Host verification of independent evidence, certificate/CAS promotion and guarded public relations remain unimplemented; status stays not_evaluated/published=false. The agreed schema67 SQL/HTTP/worker engineering slice passed at fdb55a01 in Actions; subsequent #838 repair checks and final-main acceptance are separate. Historical schema66 evidence and [independent quality inputs](<../PROJECT_FINDING_EVALUATION.md>) do not replace either engineering or quality acceptance.

## 凭据与 CLI 解析（#757）

`resolveProviderCredentialForJob` 是 readiness 与 Job 创建共同使用的解析入口，需求见 [FR-CRED-002](01-system-specification.md#fr-cred-002-providermodel-catalog-与兼容性)。解析先限于本项目或全局的 active Provider 账号，以及独立的项目 CLI / 凭据白名单，再校验 Provider 协议与模型要求；不能先用系统 CLI 种子筛掉唯一有效账号。

1. Hub 的 Provider/model 需求、项目默认模型和全局角色模型按既有优先级形成模型要求；模型按每张凭据的 CLI 方言核对配置清单。
2. Hub 显式 CLI 是硬约束，与候选冲突继续 `provider_credential_cli_mismatch`（`permanent_failure`）；不能通过改选 CLI 绕过排他绑定。
3. 唯一候选决定 CLI，但仍须核对容量。只有跨 CLI 多候选才用项目 `default_agent_cli` > 全局 RoleConfig 显式 CLI 作软偏好。模型/CLI/协议硬约束先行，再排除明确失败的健康候选。`health_status=unknown` 仍可用，`error` 且 `health_error_category=unknown` 沿用 #491 的目录探测限制语义，不能据此证明推理不可用。其他 `error` 暂时排除，全部不可用返回 `provider_credential_health_unavailable`。冻结账号健康失败同样返回该错误，不换账号。显式名单内删除、停用或不可访问引用仍先使整次解析以 `provider_credential_allowlist_stale` 拒绝。
4. 显式授权白名单内 Provider、CLI 和解析后上游模型一致的多账号池，合法冻结身份保持原账号。新 Job 先排除满额候选，再按三层最小剩余容量比例降序、全项目真实凭据在途数升序、同项目历史分配数升序、同项目当前非终态分配数升序、默认账号优先、稳定 ID 选择。未设上限的层剩余比例为 1，显式 0 为 0。冻结身份满额时等待原账号，不转同伴。默认账号仅在前述负载条件相同时优先。异身份池仍保留显式默认账号硬选，不自动跨身份轮换。缺少白名单或模型/Provider 身份不同且没有明确默认或恢复身份时，继续 `provider_credential_multi_match`。不同 Provider 的同名模型及同 base_url 没有受治理等价证明，不能自动池化。
5. #1078 的凭据、模型、Provider 三层容量共用 Dispatcher 的计数函数及全项目 `claimed` / `provisioning` / `running` 账本。凭据和模型限制读取 `public_metadata_json.max_concurrent` / `model_concurrency`，模型键使用真实上游 ID，Provider 限制复用全局 `maxConcurrentByProvider` 及同一纯解析函数。`pending` / `waiting_human` 只参与项目分配排序，不占执行名额。恢复重验用内核持有的当前 Job ID 在同一查询中排除自身，其他 Job 仍计入。选择不预留名额，readiness 不消费轮次。真正领取仍在 `DISPATCH_CLAIM_ADVISORY_KEY` 锁内复核，历史身份漂移、累计预算和未知效果门保持。运行中不换 key、不因故障重选账号或重置预算。升级离线预检仍仅消费导出的配置，不加载数据库或 core 初始化，不验证实时容量，并在 `not_checked` 明示 `live_credential_capacity`。
6. 严格解析及 readiness 在全部可选身份满额时返回 `provider_credential_all_at_capacity`，分类为 `transient_retryable`，下一步为等待容量。Job 创建显式允许持久化等待决定并保存 pending Job，防止派发输入丢失。Dispatcher 在暂停、定时及依赖资格满足后观测容量阻挡，合并为单个 5 秒定时器，按既有每页最多 500 个候选的领取扫描重读，释放后再由领取锁准入。没有最大排队时长契约，pending 不因创建时间或执行 timeout 到期而取消。此计时器不创建预约或等待预算。
7. 新快照的可选 `credential_selection` 使用 `deepsonar.credential-selection/v1`，记录观测时刻、选中 UUID、选择理由、稳定错误码，以及经过授权/模型/协议硬约束后的候选 UUID、健康状态、跳过原因及三层容量。健康排除的候选容量为 null。`reason=capacity_wait` 仅表示创建时容量已满的观测，其他选择的 `error_code=null`，不携带等待起点、deadline 或执行预算。 显式同质池全满时，新 Job 优先冻结凭据、模型、Provider 三层均未显式设为 0 的暂满账号；没有此类账号时保留原等待选择，恢复与异质池默认身份不轮换。该投影没有密钥、原生设置、账号名或地址。已有快照不补写，负载释放及恢复重验不改写原冻结决定。

回归接既有 `ci:unit:capability-pack`、`ci:unit:runtime-cleanup`、并发单测、`ci:integration:role-config` 与 `ci:integration:dispatch-limits`。覆盖管理 API 配额、跨项目占用、三层零上限、健康与失效引用、默认仅平局优先、连续十次创建及领取不超 3/10 上限、冻结恢复、全满保留 pending、无通知释放唤醒和并发 claim。`role-config` 另接凭据选择及 Job 插入后的事务回滚、并发创建、重复 ingress 拒绝与释放后领取的组合回归，核对三层占用和原冻结审计。新增回归尚未执行，最终提交的 Actions 结果另验。跨 Provider 受治理等价映射、版本/能力约束与迁移规则尚未交付，当前 ModelDescriptor/FrozenModelDescriptor 没有此类身份字段。用户于 2026-11-20 确认本轮收口同 Provider 容量、恢复身份与创建回滚修复，跨 Provider 自动选择另由增强 [#1178](https://github.com/SummerSec/DeepSonar/issues/1178) 跟踪。

项目 CLI/Provider 管理页独立加载账号列表，区分加载中、加载失败与成功空列表。只有成功读取当前项目可见账号后才判定默认账号和白名单引用失效；未加载成功时保存 CLI 不能清除默认账号或写入空凭据白名单。Pi 模型快照对账号目录中含 `/` 的完整模型 ID 保持一致，CLI 路由单独冻结，详见 [CLI 运行时契约](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-coding-agent-rpc140)。

#914 的项目账号引用 DELETE/设置事务、scope 过滤及双向竞态回归见[接口规格](09-interface-specs.md#项目凭据引用保护914-切片)；运行期停用和既有失效引用仍按上述解析门 fail closed，#929 已另行交付默认账号选择与修复导航，不自动重跑或改写旧快照。

#1002 P1-8 的选择、默认平局优先、异质池拒绝与恢复偏好回归接 `pnpm ci:unit:capability-pack`；隔离 PostgreSQL 中真实创建两个 Job、不同测试 key 的 Gateway 请求、独立用量归属、停用拒绝与快照不变接现有 `pnpm ci:integration:role-config`。该夹具使用 loopback 上游，不证明厂商模型质量或容量；最终 SHA Actions 待验。没有新增 UI、配置开关、池状态或分配账本；使用现有账号白名单及默认账号清除操作。

实现入口：[凭据解析](../../apps/scheduler/src/domains/provider-adapter/resolve-credential.ts)、[快照组装](../../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)、[readiness](../../apps/scheduler/src/readiness.ts)。

## Skill 源检查、审批与 Job 观察（#954/#960）

[同步服务](../../apps/scheduler/src/skill-sources.ts)由手动、启动和周期入口共用；第三方同源跨实例 session advisory lock 覆盖 probe→clone→scan→CAS→stage，业务 source 行事务仅用于最终暂存。探针只接受配置 branch 的完整 ref，SHA 未变也必须有匹配且健康的 CAS 证据才 skip；否则重 clone 或明确失败，不自动切默认 branch。stage 复核当前实例/repo/branch/epoch、非 disabled 和取消信号；信任/启用变化不等待网络 clone。新内容只是 pending candidate，周期 `updated`/`unchanged` 及日志明确区分候选暂存与 live 核验，不代表发布。失败重试有界，错误结果/日志/指标仅输出安全有限类别。

官方启动引导在 Scheduler 对外服务前完成。在线检查复用启动、手动和周期入口。官方发布锁定源行，核对实例、仓库、分支、撤销 epoch 和授权，再更新目录指针及审计。版本已发布时只刷新检查状态。旧 Job 仍读其冻结的清单，平台或项目撤销优先。角色选择原样保留，缺失模块由已有 Job 快照诊断呈现。见[离线与自动同步回归](../../apps/scheduler/src/official-skill-catalog.integration.test.ts)。

只有有效 live 同 hash 的健康核验可推进 `synced_at`。候选 B 不给 A 续鲜；[Job 冻结](../../apps/scheduler/src/job-skill-catalog.ts)仍取 A 的 CAS 身份，并将年龄及 `source_update_pending` 作为不进 `catalog_hash` 的创建期观察。[Dispatcher](../../apps/scheduler/src/dispatcher.ts)对当前 canvas_id+job_id 的既有 Job/Intent 节点更新 `body_json.skill_catalog_warning`，保留其它 body 与原生命周期处理，不重复补节点/边，不覆盖其它类型或画布，也不把 warning 当权限门。显式审批 B 的原子发布及旧 Job/撤销规则见[接口](09-interface-specs.md#全局-skill-源候选审批960)和[数据](08-data-architecture.md#skill-源已批准目录与候选960)。

[服务 PG 回归](../../apps/scheduler/src/skill-source-catalog-lifecycle.integration.test.ts)、[Canvas PG 回归](../../apps/scheduler/src/dispatcher-skill-warning.integration.test.ts)、既有 Job catalog/refresh/metrics 单测已编写接入现有 CI 门；本次未运行本地测试、构建、typecheck 或数据库，最终 SHA Actions 待验。阈值和默认值按[配置源码](../../apps/scheduler/src/config.ts)与[统一换算](../../apps/scheduler/src/skill-freshness.ts)核对，不复制可变数字。

## Kernel 平台门禁出口（#1002 P0-3）

现有 Reaper 在超时/孤儿/取消等生命周期判定后，[有界轮转重核活动 Hub](../../apps/scheduler/src/domains/job-lifecycle/hub-platform-stop.ts)的完整 stopped objective 或真实完成修正次数/token/deadline 耗尽。Canvas/Job/Attempt/lease 归属锁内只结束本 Hub并撤销 grants；随后复用原清理流程，当前 Hub 节点投影固定原因、inconclusive 与下一步，并跳过该停止事件的 Plan/Canvas 自动推进。只有普通 Hub、没有其他非终态同伴且 root 仍可运行时才暂停 Canvas/root；directed Hub、同伴与分析完成/报告 root 的共享状态保持不变。预算来源必须核对原版本/拒绝结果、Job-scoped receipt ID、同 Job dedup 与 Attempt 绑定，并验证原 repair owner 授权当前执行；不按未知状态或外来历史计数。没有新的模型 stop operation、服务、定时工作流或账本，不把资源清理当作用量/成功证据，也不使用 directed grant 停止 target。已接受 human/完成、人工等待及不确定用量保留；失败轮转供后续 tick 重核。详细边界和注意力评审见[生命周期](../AGENT_REPAIR_LIFECYCLE.md#kernel-平台门禁出口1002-p0-3)。真实 Reaper/SQL/Control 拒绝与隔离历史回归接 `ci:integration:completion-recovery`，最终 SHA Actions 待验，不等于原 P0-3 全部交付。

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

任务入口创建 Canvas 根和 Hub Job；Hub 不直接写 Job 终态，而是提交经过引用和预算校验的意图。Dispatcher 按冻结快照领取 Job、创建唯一 active Attempt、登记 provisioning/agent 外部效果，并在 Agent 结束后由 Scheduler 收敛。所有 Control operation 先由 [`executor-real.ts`](../../apps/scheduler/src/executor-real.ts) 和 Control registry 做入口校验；只读 discovery 返回有界投影，不进入 event-ingestion 语义事件事务。改变语义或外部效果的 operation 再由 event-ingestion 在持久化事务中锁 Job 并重复检查角色、scope、引用、状态和协议；非法输入会回滚该事务的所有副作用。Plan v1 的历史记录只读，`submit_plan`/`submit_plan_result` 的新写入和执行只接纳 v2：授权用户先以 Canvas `plan_objective.expected_revision` 做目标 CAS，模型再以 `execution_route` 做路线 CAS；Scheduler 在同一事件事务中复用既有 Hub Intent materializer 计算 ready task、校验完整路线并创建普通 Worker Job，不建立第二队列或执行通道。`emit_fact`/`emit_finding` 的 side-effects 会调用 Artifact model/persistence，再绑定 Canvas Fact/Finding；Artifact 的 source operation 和绑定关系由 [`side-effects.ts`](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts) 保存。Verify 只消费 Fact、Artifact、Evidence 和独立 Evaluation。Research 只写其语义结果，Report 只把冻结输入投影给用户。

### 任务契约与目标授权派发门（#767）

显式契约在创建前校验，必要条件阻塞返回 409 且不建任务；通过后规范化并保存到 Canvas 和新 Job 冻结快照。契约自声明不构成当前授权。契约请求写目标或声明需要可验证目标身份时，Scheduler 只使用宿主配置的 `deepsonar.target-authorization/v1` 只读 authority：请求绑定当前项目、`reference-http/v1` 目标、认证主体、tenant/role/resource、精确动作链、必需前置条件、原始内容 SHA、规范化契约 SHA、派生 revision 和 authority freshness；response 必须逐项复述并 allow 全部动作、满足全部前置条件，且返回有效 authority revision/expiry。secret、URL、authority ID 和动作链不来自任务、Canvas、Job 或模型。

成功判定只生成 secret-free snapshot，并在创建 Job 的事务中写入 Scheduler-owned `audit_logs` 的 `task.target_authorization` grant。Dispatcher 在 sandbox provisioning 前按冻结 revision 重新检查；`resume-frozen`/`rerun-current` 在中断 Attempt、撤销 grant 或转回 pending 前检查。child/system follow-on Job 只能从该审计账本继承与权威 Canvas 内容/契约一致的 grant；Canvas metadata 不能替代 host grant。配置漂移、缺失/改变 grant、撤权、过期、身份/目标/动作/前置条件或 binding 不匹配均 fail closed；不可重试的 `target_authorization_grant_invalid` 不创建 sandbox、不重放目标动作。

Hub/Report follow-on admission 在 savepoint 内处理该拒绝：回滚本批新 Job，保留前驱已写入的 terminal result，并把 Canvas convergence 持久暂停；Plan v2 依赖 admission 使用同一错误持久停止，不撤销前驱已证明输出。详细协议见 [目标授权专题](../TARGET_AUTHORIZATION.md) 和 [ADR-0011](adr/0011-trusted-target-authorization.md)。若契约不能安全表达写入目标，不自动把原目标降级为只读；由创建者重新下发明确的较窄目标。

任务会话收尾由业务 Job 在原会话可选提交。正式报告与根任务成功后，Scheduler 在同一画布、同一根任务下只投影一个知识沉淀节点。节点投影失败可从已提交结算补登，建议失败不会阻塞正式报告。单条候选可复用现有独立试验和评测工作，结果绑定 evaluator 的最新成功 Attempt。评测链在独立评测后停在草稿。[专题](../PROJECT_KNOWLEDGE.md#任务会话收尾1197)

## 项目知识工作链（#752 与项目批次）

> **#1219 第四阶段第 3 步（2026-11-27）**：`automatic`（终态登记）、`collector`、`collector-sources`、`collection-policy`、`source-retry` 已删除，活动页 `collection` 字段同步下线；`GET /projects/:id/knowledge/backfill` **保留为只读历史入口**（不再判定资格、不触发整理）；下面这段批量整理/自动准入的规则作为历史决策保留，不再生效。现存入口只有任务内 `submit_task_knowledge_suggestion` 与显式 `request_project_knowledge`。

普通 Job 从冻结目录按需搜索、读取 Memory 或拉取 Skill，实际使用生成稳定 usage_ref；需要立即请求整理时显式调用获授权的 request_project_knowledge。record_knowledge_feedback 只持久反馈并返回 {usage_ref,state:"recorded"}，不返回 work_ref 或创建 work；成功业务 Job 的已接受反馈经普通来源登记纳入 collector，冻结精确反馈、target 基线和 evidence refs，与其他来源一同受项目积累/间隔/停发门约束，不因反馈扩展原 Job 整理权限。显式请求保留原授权、预算、幂等语义，不被自动策略替代。Scheduler 仅在显式请求或 collector 准入后创建独立 work/Canvas，依次分派 maker、按 case×arm 分离的 trial Job、evaluator 与 reviewer；这些都是现有 Job/Attempt/沙箱路径，不新增模型执行者，也不触发业务 Hub/Report。trial 只得到相应 arm 和 stage audience 的输入，发布共享资产 JSON 并以 `emit_fact` 引用其版本/hash，评测读取实际 Evidence；缺环境、证据或终态异常保持 `needs_eval`/阻断，不以文字结论晋升。审查通过才在事务中切 active 指针；失败或重启依持久 assignment/receipt 恢复，未知外部效果不自动重放。项目治理 recipe 在 work 创建时冻结，修订仅进入下一 work。详细状态和预算见[项目知识专题](../PROJECT_KNOWLEDGE.md)。现有集成测试使用构造的 Job/Attempt 与 Evidence，未证明真实沙箱或模型效果。

成功业务 Job 结算时只在原事务/savepoint 登记来源元数据，不创建模型 Job。既有 Dispatcher tick 调用 `collector`，按 [ADR 0024](adr/0024-project-knowledge-batching-admission.md) 的项目准入查询判断至少 4 个未处理来源或最老来源等待 24 小时、自动批次间隔 24 小时、无非旧自动 pending/running work，且未连续两自动批次无 active/retired 产出。成功为 completed 且关联提案 active/retired，blocked/cancelled 及无该产出的 completed 均计失败；从持久 work/proposal 历史跨重启推导，成功显式整理可恢复，时间与治理 hash 变化不清零。每次扫描最多 32 个候选，在 19 原始 inputs+可选 governor 上限内继续装箱，放不下者保留，不永久消费。CAS 在短事务外准备，项目行锁下用同一准入查询重验，再核验项目/Attempt/冻结权限/来源 hash/效果/处理状态/重试代次/governor，原子写 work 与逐源 collected 链接；准备前 ready 不能代替锁内判断。永久拒绝及瞬态准备失败耗尽才跳过，保留原退避与未知效果对账。[knowledge-wake](../../apps/scheduler/src/knowledge-wake.ts) 与 activity 复用同一数据库准入规则，考虑积累、冷却和未来 retry，停发或繁忙项目不生成立即过期的采集 wake，不新增轮询执行器。旧 knowledge:auto work 不自动推进，不改历史或重置预算，历史预览只读；细则见[专题](../PROJECT_KNOWLEDGE.md#来源登记与项目批量整理)，本轮最终 SHA Actions 待验。

自动批次全部阶段及所有trial在[创建期隔离](../../apps/scheduler/src/domains/project-knowledge/job-isolation.ts)中取stage工具与已准入权限交集、关闭出网、清角色预加载Skill/MCP等能力和共享资产；trial再清空普通知识目录。每例task_inputs显式选定相同的冻结共同材料，各arm只差基线/候选；不复制全部来源，不把原结论或评分规则当共同答案，rubric只给eval/review。非reuse评测为完整6×2，预留evaluator/reviewer两Job；trial发布实际资产版本/hash再引用Evidence。target comparator fail可进入对照，candidate target及全部安全组须pass，retire的目标arm为without，unexecuted一律不得激活。治理hash变化使旧work blocked，不改历史或放宽权限；合成/替身回归已接线但本轮Actions尚未运行，未合并、未部署、未执行真实模型收益验证。详细状态、工具与证据规则以[专题](../PROJECT_KNOWLEDGE.md#工作与结算)为准。


## 非正常路径

| 触发 | Scheduler 响应 | 结果和后续 |
| --- | --- | --- |
| 无效 token、Job 不属于项目、operation 不在 allowlist、不可见节点或坏 schema | 所有 operation 先做 token/operation/schema 检查；mutating operation 的 event-ingestion 事务内再次锁 Job、检查 scope/引用/语义状态，失败时回滚整笔副作用；401/403/409/422 按错误类别返回，模型可修正项带 RepairFeedback | 不提交部分事实或外部效果；永久越权不可通过重试修复 |
| 同一 Idempotency-Key 重复且输入相同 | 所有 operation POST 都要求 UUID key；只读 operation 使用接口层缓存/冲突检查，mutating operation 还由事件/effect durable dedup 保护 | 调用方可安全读取接口结果；同 key 不同 operation/input 返回冲突 |
| 事件窗口或图查询预算耗尽 | 429 或预算错误，反馈当前状态和剩余预算 | 用新的有界查询/延迟重试修复；不扩大 Job scope |
| OpenSandbox provision 拒绝或传输失败 | Adapter 在正常清理前提供固定诊断，首次 Job/Attempt 关联审计及来源引用同事务发布，原 Job GET 有界读回并重核归属/来源；重复保持首份。只追加诊断，不改 lifecycle/effect/预算；不保存 SDK body/堆栈/env 或保留失败容器 | 原错误、取消、迟到资源清理和 effect fencing 不变；未观察句柄不等于未启动，审计写失败不阻止清理；见[诊断边界](../OPENSANDBOX_1_2_UPGRADE.md#provision-失败诊断1002)，最终 SHA Actions 待验 |
| main 模型调用在连接/准入前失败且内核有持久 no-start 证明 | Pi 扩展与 DSH 治理包装层在同存活 Job/Attempt/Session 中重新生成关联请求；Gateway 在原 Job admission 锁内核验 owner/期限/预算/原回执并跨 token/Attempt 消费冻结恢复许可；空失败不留下双 start，SDK 内部重试关闭 | 不重启 Agent、不重放工具或未知效果，不退请求额度；收到部分输出、无法证明原请求未开始、额度拒绝、Job 到期或退避时间不足时停止。见[契约](../MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9)，最终 SHA Actions 待验 |
| provisioning 在外部效果开始前已知失败 | 记录失败并按已知可重试策略决定新 Attempt；Job 进入失败或受控 retry | 只有明确安全的 provisioning 重试允许继续；不重复未知外部效果 |
| effect intent 已写但外部结果未知（例如沙箱句柄/销毁回执缺失） | Attempt effect 标记 `unknown`，Job 进入 orphan/对账路径，保留 effect id | **禁止自动重放未知效果**；由对账或人工确认后采取下一步 |
| 已接受 done 后 CLI 再请求模型 | 仅对具有结构化终态来源的精确 Gateway 完成拒绝放行原 Hub/done bundle；#947 候选补齐 `409` / `409:` 后接空格的精确前缀，并从 Pi `message_end` 解码结果覆盖终态归一化与原 bundle 唯一结算；#1015 候选在原生 SDK allowance 的 HTTP 409 且类型精确匹配时保留固定完成拒绝信号，Pi 私有宿主错误身份隔离 SDK 抛出的同名异常，生成扩展→HTTP 替身→SDK update/end 同 state 解码→原完成结算接入回归；进程退出、缺终态、传输/诊断、语义失败与 Repair usage 拒绝不覆盖 | 不重试进程、不重放未知效果，仍过原 ingestion/lifecycle 门；最终 SHA Actions 待验，来源契约与离线回归见 [CLI adapters](../AGENT_CLI_RUNTIME_ADAPTERS.md#runner-failure-provenance-919) |
| 运行结束但本地未观察到 done，或运行器失败 | #951 候选在归档前追加受权限保护的 `run.completion_diagnostic`，包含当前 Attempt 产出归属、原完成回执元数据和最后持久化工具类别；缺 done 使用 `AGENT_COMPLETION_UNOBSERVED`，真实 runner/语义错误不被替换 | 有产出不升级成功；未知读取/归属不记为零，不授予重发或新代际；[完成失败诊断候选](../AGENT_REPAIR_LIFECYCLE.md#完成失败诊断候选951)的最终 SHA Actions 待验 |
| 用户取消或 deadline 超时 | 以状态 CAS 收敛 Job/Attempt，停止 lease，撤销 token，执行可重复清理 | 迟到回调不能复活 Job；清理自身若未知也保留 unknown 记录 |
| Scheduler 重启 | preparing 且没有 effect 的 Job 可回 pending；已发 intent、未结算或有外部句柄的 Attempt 走 unknown/orphan | Reaper/reconcile 先对账再清理；不能把“没有日志”当作“没有效果” |
| Agent 调用 `request_human` | 执行器在异步预检前后检查完成预留及终态互斥，防止等待期间已接受完成或人工请求后再覆盖；记录 human message，Job 进入 `waiting_human`；Dispatcher 先锁定并核验原 Canvas/Job/Attempt/effect/lease，归属锁覆盖有界 sandbox destroy/消失确认和 SQL 结算，外来绑定零 destroy；以同一活动 Attempt 的持久 human 事件先原子撤销旧 Gateway/Control grants、再结清本轮 pending agent_run，失败/unknown/取消/外来归属不结清，不补写 usage；#1011 在 HTTP ready 后以现有对账 loop 有界重入清理，按已尝试 UUID 轮转并环回，失败项仍未决但不永久占首批；游标仅为进程内遍历状态，重启重新验证，worker-plane 按保留 lease 的原 owner 做完整分页核验，缺 key/不可达/资源仍在不结清，匹配 lease 与 run/grants 原子删除，其他未知效果门保持；人工回复的 injected 与 ACK operation 分离，所有回复/忽略先核原冻结请求策略并通过共享准入，有修正根时才建立 resume-frozen 代际，再关闭旧 Attempt、同事务撤销旧 Gateway/Control 凭证和入队；拒绝全事务回滚，见[交接](../AGENT_REPAIR_LIFECYCLE.md#人工等待修正链交接1012) | ACK 与 injected 分离；独立预算到期且全部效果已结清、无本轮对账进展时才 failed/human_timeout；未结清的 active/planned/pending/unknown 效果保留等待，不推进 Canvas 失败，见 [#946 切片](../AGENT_REPAIR_LIFECYCLE.md#人工等待超时与未结清效果946)，最终 SHA 待验 |
| Verify 等待证据、回到 rework 或进入 needs_human | Verify 域拥有 round 状态；Agent 的合法 verdict 是 `confirmed`、`rework`、`needs_human` 或 `refuted`，Scheduler 可按收敛政策把结果记录为 `inconclusive` | 不以 Agent 总结替代证据门；不可判定结果显式保留 |
| Research 失败 | 在研究 run 中记录失败；savepoint 不回滚主 Finding/Report | 可重新发起有界研究，但不能修改 Verify、严重性或 Fact 状态 |
| Report 失败或输入变化 | 保留旧成功版本，记录当前版本失败或追加新版本 | 报告投影失败不改写内部 Artifact/Finding/Evidence |

Attempt 的 `job_attempt_effects` 先 `effect_pending` 后 settlement，只有代码明确标记为安全的清理效果可重放；未知效果始终需要对账或人工。控制流和清理路径必须写审计并释放设备租约、共享资产卷、token 和沙箱资源。

新人工请求的 `guidance` 契约和长度范围由[接口规范](09-interface-specs.md#可行动人工请求2026-11-09)拥有。Hub 动态提示、固定 Control Skill 与内置角色示例要给出具体动作、回复方式/选项和回复后的业务计划，并避免请求聊天凭据或杜撰配置入口。Job 列表只为 `waiting_human` 项复用 Scheduler `readCompletionExecutionState` 做有界当前状态读取；同 Job 的人类节点与等待投影归并为一个人工待办，独立 unknown effect 对账项仍保留并优先呈现。宿主消息账本、恢复准入、Agent ACK 与 Job 完成含义不变；完整细节见[人工等待生命周期专题](../AGENT_REPAIR_LIFECYCLE.md#可行动人工请求与待办投影)。本轮最终 SHA Actions 尚待验。

Gateway 503 仅在内核明确证明请求尚未启动时可降级；`unknown` 或 `pending` 必须硬失败，provider 5xx 文案不构成外部效果 authority。

## 数据库锁序、共享卷与完成恢复（#871/#873/#874）

涉及图投影的事务按 Canvas → Job → Attempt → effects 获取锁；节点/边触发器也会锁 Canvas，不能在持 Job 后才更新节点。claim 按有界 keyset 候选页使用独立事务，每页重新获取 claim advisory lock 并读取平台暂停、活动数与配额。先排序锁 Canvas，再锁项目/Job/Attempt 并核验当前 scope 和调度条件，仅成功领取计入配额；忙锁候选不消耗槽位。需要继续扫描时先提交并释放本页锁，下一页重新按同一锁序开始，不能持 Job/Attempt 锁回头锁新 Canvas。context 的 Job-only 写入在同一 Job → Attempt 事务更新两份投影。仅已回滚的纯数据库事务允许按 [DB conflict helper](../../apps/scheduler/src/db-conflict-retry.ts)有界重试；Gateway 在 admission 提交后只向上游发一次请求，不重放请求或未知效果。

#945 的工具活动进度投影复用 [Canvas-first writer](../../apps/scheduler/src/domains/canvas/job-tool-progress.ts)：在同一事务内先锁 Canvas，再按 Canvas/Job/node_type 更新 `last_progress`，保留其它 body 字段。Canvas 缺失不回退到 Job-only 更新；该可选 UI 投影失败不替换 Agent 结果，只对已回滚的纯数据库写入使用现有有界冲突重试，不重跑工具或 Evidence 写入。`ci:integration:canvas-lifecycle` 接入真实 PostgreSQL 负对照：旧 node-first 更新与 Canvas-first 节点锁构成触发器死锁，新写法两边提交且只增加一条进度 revision；无服务范围/回滚/耗尽回归接 `ci:unit:executor-real`。本次未在本地执行，最终 SHA Actions 待验。

#945 将现有冲突重试器接入已核对的 Job 创建、任务画布创建与 deferred 语义预检三个纯数据库入口，不建立第二套重试语义。Hub 停止/额度收敛与报告再派的业务错误继续按既有规则处理；`40P01` / `40001` / `55P03`（含 cause）必须原样抛回事务边界，避免吞掉后只剩 `25P02`；`25P02` 本身不能证明安全重试。耗尽保留稳定错误码与既有 operation 指标，不重放模型请求或未知效果。

#945 后续拆开 Report 派发的混合 I/O：Task/Finding Report 在同一 SQL 事务冻结精确 JSON 字符串、SHA-256、scope/version/URI，随 Job 与 Report 行一起提交，不在事务内创建目录或写输入文件。Dispatcher 在领取提交后、runtime IO 前调用[输入投影](../../apps/scheduler/src/report-input.ts)，验证完整字节摘要与 Job 身份，再发布完整文件；已存在相同摘要可复用，不同摘要明确失败且保留旧文件。Executor 与最终报告模板读取同一 SQL 冻结字节，并与 Report 行身份重核，不从当前 Finding/Canvas 重建历史输入。历史 Job 缺冻结字节拒绝执行，显式创建新报告，旧快照/文件不回写。

Verify 终态恢复与 orphan 收口由此成为纯 SQL 边界，复用现有 `withOperationConflictRetry`；每轮按 Canvas → 当前 Job → 全部 Attempts 加锁并重核 scope/终态，不能让旧收口推进新一轮执行。token 撤销、资源清理、输入文件投影和模型运行在重试之外；成功报告的输出文件生成仍是混合 I/O，不因此整体重试。恢复/verify-eligibility/finding-report 的已接线回归覆盖真实 PostgreSQL 晚期 SQLSTATE 回滚后重试、重复终态、唯一版本和冻结字节/文件归属；最终 SHA Actions 待验，生产死锁消失比例未验证。

任务硬删除与归档复用上述锁序（#904 / #917 评审）：claim advisory → Canvas → 排序 Job → Attempt/effects，保留判定与数据库取消同事务；知识治理回执、版本、评估及设备租约历史保持不变，命中时在取消前拒绝。事务调用方通过 `deferProvisionInterruption` 将 provision abort/provider cancel 延后到真实提交成功，之后再销毁 sandbox；取消 CAS 后的 SQL 失败不应改变外部 runner。独立 PostgreSQL 回归覆盖删除回滚、提交后中断与归档/事件交错，最终工程验收仍以当前 SHA 的 Actions 为准。

[共享资产生命周期锁](../../apps/scheduler/src/shared-asset-lifecycle.ts)使用独立 PostgreSQL session 串行同 Job 的 prepare 与 cleanup，不占住业务连接池等待外部 provision。准备要求当前最新 active Attempt，锁保持到 runner 验证只读挂载并提交资源绑定/running CAS；旧 finally、Reaper 和扫描器在获得锁后重新读取归属，active/新 Attempt 拒绝删除。Docker 的实际 volume/helper 名称由独立 generation 决定，prepare 只操作本 generation；cleanup 固定资源快照后重验独立 session 许可，每次破坏性操作或重试前再检查，不能失锁后采纳后继资源。Docker 再严格验证 managed/Job/generation 标签，helper 用 inspect 得到的不可变容器 ID 清理，卷非 force 删除；精确不存在、fenced skip 与失败分别处理。完整边界见[共享资产专题](../SHARED_ASSET_BLOB_STORE.md#跨-attempt-共享卷生命周期871)。续租由[Attempt lease helper](../../apps/scheduler/src/attempt-lease.ts)维护精确 registration 与 stop closure，旧 finally 不删除新 timer；alive 探测后再次核归属，在短 Job → 最新 Attempt 事务中检查 active/cancel 与 Job/Attempt 双 sandbox 绑定，旧 tick 不续后继 lease。无服务 timer 与真实 PostgreSQL 归属回归均已接源码，实际结果以最终 Actions 为准。

完成被未知效果或未知修正用量阻断时，原负回执与宿主恢复事实同事务落库；原 key 重放保持原结果。Reaper 的既有 tick 按有界 keyset 扫描恢复根，冻结原 deadline 与有限 wake，不能自动执行对账。只有带 Scheduler 冻结引用的去重 Hub 可提出 `reconcile_effects` 或 `stop`，沿原 Control/语义事务重新校验权限、scope、快照和证据 CAS。对账只消费精确 effect 的持久用量证据；中断、缺少句柄或零 unknown 不证明资源停止。原会话仍活动时重新完成仍走全部既有门；显式恢复的新执行代际与 stale Hub 退出见 [#903 生命周期](../AGENT_REPAIR_LIFECYCLE.md)，最终 SHA 工程验收单独记录。pause、auto-stop、人工与 Verify 等待保持权威。见 [FR-CTRL-010](01-system-specification.md#fr-ctrl-010-完成未知效果的受治理恢复)、[ADR 0015](adr/0015-governed-completion-recovery.md)和[专题](../REPAIR_FEEDBACK_DONE_REPAIR.md#completion-recovery-v1)。

上述修复已接入现有 Actions 脚本；main 616d7a36 工程验收见[发布基线](../RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)；后续 SHA 另验，源码存在不作为运行证据。

## OpenSandbox upgrade and recovery boundary (IR-001/003)

**#1485**：SDK 1.3.0 拒绝未收到终态的前台输出。Scheduler 的未知创建结果仍不自动重做。见[正式版验收](../OPENSANDBOX_1_2_UPGRADE.md#正式版-130-兼容性验收1485)。

The 2026-11-01 [SDK binding](../../packages/runtime-sandbox/src/opensandbox-sdk-client.ts) explicitly disables SDK 1.2 implicit wake retry. Historical local installed-constructor create/connect/clone/ownership regressions are verified: `withTransportIfMissing()` clones and initializes an uninitialized config for SDK-owned closure, while an initialized config is borrowed and stays caller-owned. The client singleton stays uninitialized; upload recycling closes the previous local transport and passes a genuinely new uninitialized config to `Sandbox.connect`, without killing the remote sandbox. This does not delegate Job/Attempt/effect recovery to the SDK or prove live execution. Unknown/pending effects remain Scheduler-owned and are not replayable merely because an upstream wake marker appears. PTY/hosts mapping, frozen resources/network/volume input and create TTL remain unchanged; detailed source gates, scoped pinned-server parsing evidence and remaining live/native/final-combination boundaries are owned by the [upgrade record](../OPENSANDBOX_1_2_UPGRADE.md).

## 有界读取和语义事件

真实执行器按 `hub`、`agent`、`verify`、`report` scope 构造不同的服务端图快照；Hub 的启动指令明确要求在增量到达后重新调用 `graph_query(overview)`，Worker/Verify/Report 使用各自的任务快照和证据输入。初始 L0/overview 只提供有界 handle；`graph_query(kind=plan_objective)` 是完整 Job-scoped、独立于已接受 Plan 的读取，返回 `items[0]` 持久化 objective tuple，不提供 selectors、cross-scope 或 wholeGraph。预算或 input hash 不满足时明确失败，不写入部分 Plan 读取证明。所有 `graph_query` 都受 kind、引用、脱敏和单次投影硬上限限制；累计字节/调用额度默认不限，只有显式正整数配置时限制。完整响应（包括引用和元数据）超过 [graph-query.ts](../../apps/scheduler/src/graph-query.ts) 的单次响应硬上限 时先拒绝，不写入任何计数、引用或 Plan 读取证明；已接受响应按最终序列化字节计数，反馈剩余字节可保守少报几个字节以避免自引用计数。证据预览不授权被截断的 Fact 引用。该上限只约束单次响应，不限制跨成功查询累积的已见引用集合，也不约束完整 Canvas 加载内存。返回投影会记录本轮可见引用，不能凭猜测提交节点 ID。语义事件必须通过 shared Zod schema、入口 handler 和 event-ingestion 事务三层校验；CLI 文本、伪造工具调用、Shell 控制文件和管理 API 猜测不构成事件。实现入口是 [`executor-real.ts`](../../apps/scheduler/src/executor-real.ts) 和 [`graph-query.ts`](../../apps/scheduler/src/graph-query.ts)。

平台暂停领取的排空判定同时检查在途 Job 与所有 Attempt（包括已终结 Attempt）的 `effect_pending` / `unknown` 外部效果；Attempt 结束不是效果已结算的证明，全部结算前保持 `pausing`（FR-JOB-004 / FR-JOB-006 / FR-JOB-010）。


## 维护升级与业务执行的交界

普通平台暂停仍允许入队；[维护升级](adr/0008-maintenance-candidate-upgrade.md) 增加真正的数据库身份隔离。顺序是只读核验 → 暂停/排空 → 旧身份 NOLOGIN 与会话清退 → 验证备份 → 候选重建 → preparing 服务与节点验证 → 激活。不能通过中止 Job 来伪造排空。目标 preparing 状态关闭业务 HTTP/WebSocket 与后台任务，世代或版本不匹配也保持关闭；数据库隔离仍是旧节点不能写入的依据。

中断续做读取固定目标 journal，重复步骤前核对实际回执。激活前失败回源并保持暂停；激活成功或结果不明时不允许自动回旧数据。维护状态机、宿主/受管 SSH 和显式恢复领取已有实现；schema 61 → 62 的 16 项 Compose 场景及独立知识后台停写场景已通过并清理。具体历史基线与隔离环境见 [升级演练](../../deploy/UPGRADE_REHEARSAL.md)，不能据此推定 Windows Docker 全流程、断电或真实模型验证已完成。

## Pi 请求失败诊断与恢复分类（#1083）

Pi 请求包装层保留有界、允许名单化的错误来源与阶段，区分 allowance、SDK 和内核 no-start 见证查询。错误类别不授予恢复权；已接受完成仍仅由私有宿主身份证明，取消、权限、预算、partial/unknown 或缺少见证均停止。SDK 内恢复沿用原 live owner、冻结预算和持久 `not_started` 见证，不能通过恢复分类触发额外 CLI 进程重启。诊断不输出任意异常原文、URL、凭据或堆栈；共享 DSH reader 与生成扩展的测试、未验证边界见 [CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-请求失败诊断与分类1083)。本轮最终 SHA Actions 待验。

## Pi 预算与截断恢复（#958）

创建期保留同账号、同模型的 Provider 声明限制与来源，显式配置优先，逐字段冻结 `model_budget` 并投影 Pi `contextWindow/maxTokens`。原生 `get_state` 的实际限制只与冻结输入并列诊断，不修改快照或额度。`length` 不触发通用完成催促；runner 在精确同 Session 内先检查状态，再按压力作必要 compact 和短续写，恢复次数累计有界。

每个查询/压缩/续写前，[恢复守卫](../../apps/scheduler/src/pi-runtime-recovery-guard.ts)复用既有完成状态：活动 Attempt、原 lease/deadline/预算、预留或已接受终态及未知效果。异步后再核本地终态，取消/人工等待/超时不新增恢复请求；最终 Gateway/Control 仍重新准入。摘要观测不等于上下文变小，start/end 或 reasoning-only 不能证明压缩有效；无完整上下文身份/digest 保持 unknown。耗尽保留 length/预算/次数与具体原因；已接受完成仍按原协议结算，不覆盖真实进程失败。源代码、合成/实际 SDK 与 HTTP/PG 回归分层见[专题](../PI_MODEL_BUDGET_RECOVERY.md)，最终 SHA Actions 待验。

## Pi 大输出捕获（#765）

RPC 按[帧与保存预算](../../packages/runtime-sandbox/src/pi-rpc-output.ts)有界扫描；受支持大事件在 workspace 与 Attempt evidence 保存完整脱敏 JSON 后，才生成文本预览。控制字段保留，错误响应不得变成成功；恢复进程共享运行级保存预算，写盘、超额与损坏明确失败并记录 capture_complete=false。元数据与 hash 范围见 [CLI 契约](../AGENT_CLI_RUNTIME_ADAPTERS.md#pi-大输出与证据765)，真实生产重跑未验证。

#990 的大事件预览保留 `$piArchive` 完整关联，叶子 `$piRef` 使用持久 Attempt evidence 路径；文本及数组前缀不冒充完整内容。Scheduler 串行提交文件和现有 manifest 索引后才发布引用，同 Attempt 已用额度从持久索引恢复，不覆盖旧文件。显式只读回读不触发模型请求或状态转换；协议、读取预算和未交付 sender/冻结 knobs/80 MiB E2E 见 [Pi RPC 专题](../PI_RPC_PAYLOAD_LIMITS.md)，最终 SHA Actions 待验。

## Pi 会话观测记忆（#815）

只有能力组合显式选择已注册 OM 时，新 Job 才冻结插件/配置/模型；Scheduler 物化受审 wrapper 的字面配置 loader，并签发与 main 分离的 `observational_memory` Gateway token。`requires_egress=false` 不放宽业务网络，`requires_gateway=true` 要求所有后台模型调用走冻结路由。当前 Session 的私有配置与身份守卫拒绝环境覆盖、配置漂移及切换/分叉，不回读最新设置。

恢复在替换旧快照前持久化内核请求策略回执（含未签发 token 的 workload），批量先全体只读检查再写入；异常回滚策略、rate-limit 与执行状态。显式重新冻结保留已授权扩展 ID 并重验当前准入，与创建共用 quota/profile/launch 冻结边界。Gateway 消费策略回执的联合验收仍须包含 #928 consumer。

Gateway 与手动恢复使用同一 workload token allowance；历史 OM token 保留该 Job 的 main/background 计费隔离，即使重新冻结不再启用 OM。上限与已结算用量连续继承，未知后台效果仍阻断新代际。

新 Job 的 `freezePiExtensions` 从 Scheduler 选定 `runtimeImage.image_version` 执行 [shared registry](../../packages/shared-types/src/pi-extensions.ts) 的 OM 专属下限，缺失/非法/旧 metadata 拒绝，历史冻结快照不重写。[runtime-adapters](../../packages/runtime-sandbox/src/runtime-adapters.ts) 在 Pi 启动/恢复及首个 prompt 前执行独立 [内容 guard](../../packages/runtime-sandbox/src/pi-memory-image-guard.ts)；缺少 canonical package/entry/wrapper 时不启动 `runAsync`/RPC。实际本地镜像正负例、canonical RPC 与回归证据集中见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。

有限 Job 总额要求显式主/后台分配且不超额；总额不限时不推导百分比。Gateway 按全部 token 历史累计，在 Job 锁内预留并结算；pending/unknown 保守阻断后台，单次上游尝试不自动重放未知效果，终态撤销全部 workload token。只有精确已知 quota 或 `effect_status=not_started` transient 可让 wrapper 发出可见 diagnostic 并交回 native compaction；权限、协议、snapshot、pending/unknown 和任何 extension_error 保持硬失败。

后台请求只有在内核严格确认请求前 transport 失败、且持久写入零用量和 effect `never_started` 后才返回 `503 gateway_transient/not_started`；请求次数不退还，settlement 失败保留 pending/unknown 并返回 409，provider JSON/SSE/refusal 不能伪造该分类。详见 [Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。

有界 recall、新 Session/RPC 大帧归档与 viewer 脱敏保留控制身份，memory 不贡献 Fact/Evidence/完成 authority。历史 HTTP preview/download 已在截断/发送前按 Pi header/manifest 独立脱敏，immutable archive metadata 不变，projection bytes/SHA/Content-Digest 另报，相关集成已通过。实际本地 base 镜像 canonical RPC 和独立生产 guard 已验，证据见上述 RPC 专题；本轮工程已随 [#831 在 fdb55a01 主线 Actions 验收](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，后续修复 SHA、发布通道/平台和 registry/catalog 仍另验，质量/成本收益 unknown。源码见[wrapper](../../agent-harness/pi-observational-memory-governed.ts)、[共享脱敏策略](../../packages/shared-types/src/pi-observational-memory-redaction.ts)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。Runtime、历史归档和 Web 复用该浏览器安全策略；Node 流式缓冲留在 runtime-sandbox，Web 隔离镜像无需复制运行时源码。

## DSH 子代理与完成门（#766）

对应 FR-CRED-005。DSH 父会话 idle 时若仍存在受认证谱系下的活跃子代理，不触发完成门、催促或 shutdown。只有对应 `subagent.finished` 结束该轮子代理活动；子 idle 不是完成依据，恢复 running 会重新计入活动。全部子代理完成后等待父会话接收结果并再次 idle，再按原完成回执契约结算。父错误、Job 超时与取消仍可终止运行。验证入口是现有 `ci:unit:runtime-sandbox` 中的 `runtime-dsh-recovery.test.ts`（新版真实协议回放）及 CI 的 DSH Cordis Docker smoke。

## Plan 单步决策（#775 B 历史只读）

B 首片的既有 Hub Intent 可携带 `plan_basis`，绑定当前 Plan/任务输入/证据/事件 revision；`graph_query(plan_gap)` 保存有界已读证明，补证仍沿既有 Intent → Job/Attempt/Evidence 路径，完成需要全部判据当前正向操作员授权。持久接纳回执只用于恢复原响应，不启动新执行。历史 v1 Plan/Result 可供审计和投影读取，但新的 Control 写入不再以 v1 作为执行输入；v1 未派发路线修订也只保留历史回放边界。详见 [Plan 范围](../PLAN_GAP_PROJECTION.md#b既有-intent-上的一次补证)。

## 目标约束传播与候选准入（#767）

所有已有契约执行统一基本完整性和整契约摘要绑定；冻结与压缩保留约束段。先持久观察 Fact/Artifact，再对研究候选逐判据检查；至少一项验收贡献不是整体完成。赏金追加规则筛选不替代独立资格。候选继续既有技术 Verify，unknown/不符拒绝 Finding；拒绝不会自动保存未提交观察。详见[通用标准与研究候选](../TASK_OUTCOME_ADMISSION.md)。

Plan 接纳采用事务外 preflight → Canvas/Job 锁内本地 prepare 与持久回执 → 原 Attempt commit；最终事件仍经既有 ingestion 结算。缓存或 handler 丢失可读原响应，不启动新执行。 详见 [持久化边界](../PLAN_BOUNDED_INTENT_DESIGN.md#持久化与原子性)。

## 目标结果与 Plan 显式关联（#767）

Task result 通过 emit_fact 写入版本 Artifact；delivery/negative_result 可由隔离来源 Job 评审，blocked/not_executed 仅留缺口。报告重核最新来源、实际字节与完整评价集合。Plan 可选关联已接线：操作员显式选择任务判据，接纳后失效仍阻止最终完成；持久接纳不是执行结算。详见[结果评审](../TASK_RESULT_REVIEW.md)、[Plan 关联](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)及[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

## 程序规则附加评审（#767）

程序规则附加评审复用普通 goal_review Job 与既有 Artifact/Evidence，不增加执行通道；仅 supplied bounty Finding，program_rule:<ruleid> 与通用目标 criteria 分开。报告按同 Finding/整契约重核完整规则评价集合，失效/冲突/预算不足不得提升。详见[评审](../TASK_GOAL_REVIEW.md)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

Plan 的 supplementation_execution 从已提交 continue 决策及完整 child/Intent/Attempt 关联重建一次补证生命周期；接纳回执不算执行，后续 Hub 不算补证 child。 见 [Plan 执行投影](../PLAN_GAP_PROJECTION.md#一次补证的执行投影)。

## Plan v2 执行（#775 C）

Plan v2 bootstrap 只约束执行型 Plan。没有持久 objective、活动 Plan basis 或显式 Plan owner 的普通 Hub 任务仍使用既有 Intent 路径；平台下发文案不能把可选 objective 缺失扩大为人工阻塞。已有 Plan 上下文继续 fail closed，适用范围见 [Plan 专题](../PLAN_GAP_PROJECTION.md#job-scoped-objective-读取与首个-hub-submit)。

本节“执行完成”专指 `plan_execution.stop_reason=complete` 和 objective `status=completed` 的工程投影：依赖输出条件已经满足，不授予任务语义完成。后续 Hub/Report 仍由 `criteriaAuthorizeCompletion` 和当前来源重验阻断未获操作员正向授权的收敛。

授权用户通过 `PATCH /tasks/{canvasId}` 提交 `plan_objective.expected_revision` CAS，Scheduler 在 Canvas 行锁内保存目标 ID/revision、完整 CompletionPolicy、生命周期预算、输入 SHA 和状态。模型只能提交与当前用户目标恒等的 v2 Plan；`submit_plan` 必须带 `execution_route` CAS，目标 revision、路线 revision、Plan SHA 和已派发 task 的字节身份都要匹配。用户目标修订、路线重提或新 Idempotency-Key 不能重置已消耗的 lifetime task/round/no-progress 预算，也不能让旧目标 Job/Attempt 的输出成为新目标依赖。已消费的 continue 结果用当前 owner/Canvas/项目及 Plan 身份一致的持久 semantic event 水位去重；活动/ready 工作延后评估，相同事件在 owner/child 回调和进程重建中不重计，新事件即使正文相同仍可计入下一轮。缺失或不一致的来源 fail closed，细节见 [Plan 专题](../PLAN_GAP_PROJECTION.md#多轮推进重启与停止)。

Scheduler 先对完整路线做 Hub Intent admission，再在同一 event-ingestion 事务中调用现有 Hub Intent materializer；任一延迟 task 越权或快照/镜像/CLI/Provider/model/Finding/Verify/网络/共享资产检查失败，整条提案拒绝，不留下部分 child Job。Plan v2 没有专属队列或第二执行通道，普通 Hub/Worker Job 仍使用既有 Job/Attempt 生命周期。

`depends_on` 只有在前置 Job 与最新 Attempt 成功、当前目标 revision/task SHA 匹配、submitted 且未 superseded 的 Artifact/Finding/Fact 保持有效，并且 Artifact 与对应 semantic event 的严格 `plan.output` 绑定覆盖全部 `expected_outputs` 时才释放。每项输出还必须由当前 Attempt 的实际留存 Evidence 通过路径、finalized manifest、长度和 SHA 校验；这只是工程上的来源/留存关联，不是语义完成 authority，单独的 done、PlanResult 或 Artifact 绑定不能释放依赖。

Scheduler 将取消、超时、失败、缺失输出、无进展、预算耗尽和 unknown external effect 持久写入停止状态；未知效果 fail closed。普通 Hub 的自动、idle 与非人工 force 唤醒在 Canvas 锁内检查当前 objective，`status=stopped` 时不创建后继 Hub、不改写停止和累计预算；显式人工与受治理 completion recovery 仍走原准入，不自动关闭已接受的人工等待，见 [Plan 停止规则](../PLAN_GAP_PROJECTION.md#多轮推进重启与停止)。只有当前目标全部 task 输出齐全，并通过完整、当前、正向且由操作员授权的必要判据，以及既有 Verify/Report/Task 完成门，才能收敛为 complete；`PlanResult.complete` 只是模型提案。target authorization grant 在后置 Hub/Report admission 中失效时，savepoint 回滚该批新 Job、保留前驱 terminal result 并暂停 Canvas；Plan 依赖 admission 使用同一 `target_authorization_grant_invalid` 持久停止，不撤销前驱已证明输出。

当前实现入口为 [`plan.ts`](../../packages/shared-types/src/plan.ts)、[`objective.ts`](../../apps/scheduler/src/domains/plan-protocol/objective.ts)、[`execution.ts`](../../apps/scheduler/src/domains/plan-protocol/execution.ts)、[`execution-output.ts`](../../apps/scheduler/src/domains/plan-protocol/execution-output.ts) 和 [`side-effects.ts`](../../apps/scheduler/src/domains/event-ingestion/side-effects.ts)。离线/隔离 PostgreSQL 夹具可验证 CAS、依赖、留存字节、停止和历史拒绝；v2 replay 的分项结果与 dirty provenance 限制见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)，不能写成 `5619154f` 精确最终验收，也不是 17 个独立测试。最终组合 CI、真实模型、生产部署、独立人工质量集和冻结留出阈值未由此替代。

2026-10-31 的 terminal/bootstrap 回归已通过；其中 `finalizeJob` core 终态事务把 Job/model token、Control token、audit 与终态收口放在一起，终态后实际 HTTP 请求为 401，`gateway-token-revocation.ts` 复用调用方 Job 锁且不吞失败。该核验只覆盖这条 finalizeJob 路径，不推断所有 drain/Reaper 清理路径。schema rebuild/restore 的完整本地夹具证据见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

## Plan 未派发路线修订（#775 v1 历史）

该 v1 路线修订仅作为不可变历史记录读取；当前路线修改使用上文 v2 `execution_route` CAS。历史事件、快照和回执不改写，未知效果、待结算回执或失效目标都不能借旧协议恢复执行。详见[路线生命周期](../PLAN_GAP_PROJECTION.md#未派发路线修订)。


## 创建入口的完整运行冻结（#943 / #948）

当前修复把 task retry、自动 Hub、Verify、人工补证及 Task/Finding Report 接到 [`job-runtime-freeze.ts`](../../apps/scheduler/src/job-runtime-freeze.ts)，与普通创建共用 runtime knobs、OM quota、profile/launch 的冻结规则；Job timeout 列使用同一冻结值。retry 在原 dispatcher-advisory/Canvas 事务内、清理旧画布之前冻结；冻结失败或后续插入失败保留旧任务。既有 Intent/PlanTask 已使用该规则，不增加第二执行路径。

普通 mint/resume 仍拒绝缺损冻结字段，不回退当前配置。#943 的真实 Dispatcher 在 runtime IO 前记录可核验的 kernel preflight no-start 回执；显式 rerun-current 持有 Canvas → Job → 全部 Attempts，再核对完整预算回执或严格的执行前证明/完整空历史，以原策略和新配置的交集准入。全部效果、预算/期限及授权门通过后才保存策略回执、撤旧 grant 和入队；原 Attempt/用量不重写，无证明或未知效果继续拒绝。详见[可信显式恢复](../AGENT_REPAIR_LIFECYCLE.md#缺损快照的可信显式恢复943)；最终 SHA Actions 待验。

## Model Gateway 透明传输与结算（#923）

请求按原 token、Job/Attempt、冻结模型和预算准入后，经单次 HTTP 交换转发原始 body、路径/query 和端到端头。客户端请求流先有界收全，响应/SSE 即时发送且遵守背压/取消；usage 仅旁路观察。CLI alias 移至请求生成层，预算不符在出站前明确拒绝。OM wrapper 为请求登记 UUID，收到模型终止结果后按同 Job、原 token、请求 ID、workload 与 `gateway_model_request` effect 的唯一身份查询原持久 effect/usage 状态，原 Attempt 终态及后续活动 Attempt 均可读，多条匹配保持 `unknown`（#1230），仅 settled 才提交；未知保持硬失败。详见[透明传输](../MODEL_GATEWAY_TRANSPARENCY.md)、[OM](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)与 [ADR 0017](adr/0017-transparent-gateway-settlement.md)。本分支最终 SHA Actions 待验。

#923 主执行启动/恢复由上传的[请求准入适配器](../../packages/runtime-sandbox/src/model-request-policy.ts)包装，三 CLI 主 endpoint 只在运行时投影到 loopback，OM 保持真实 Gateway。每次模型 JSON 查询自身 workload allowance，已有 cap/usage 合规才原字节转发，否则拒绝。Pi 已接 SDK 生成前逐次配置，Claude 只接启动/resume 静态 cap；DSH 共用 SDK 生成前 adapter 已接。Claude Code 2.1.312 的启动上限与运行中余额不足时明确拒绝并提示，是用户已接受的兼容限制；不修改已形成 body，不要求逐请求自动适配，该范围决定不再阻塞发布。未准入 quota/DB 回滚拒绝用原 events 的 scoped kernel 回执确认 not_started；保存失败 unknown，同 UUID 不重发。无新 schema/模型账本，Actions 待验。

#1032 首片将当前 Job 的 main/Control/OM 凭据在 Pi 主请求与 OM 的 SDK context 字符串投影中精确替换，不改原历史或认证选项；Gateway 原字节拒绝、预算和 settlement 仍独立执行。工具读取 env/认证文件与 OM 来源使用同一函数，镜像 guard 同时绑定 wrapper 和其共享源码。此举不隔离同 UID 工具与认证客户端，完整边界和待验的原生回归见[模型上下文凭据投影](../MODEL_GATEWAY_TRANSPARENCY.md#pi-模型上下文凭据投影1032-首片)。

#1011 原生 Pi/OM 归档同时观察到已接受完成与 PI_MAIN_BUDGET_ALLOWANCE_DENIED；原失败 HTTP 状态/error.type 未保留，不能断言其精确根因。候选修正主 allowance 对固定完成拒绝码的保留和 SDK 终态时序。主扩展只以私有宿主错误身份保留 HTTP409 / COMPLETION_ALREADY_ACCEPTED，SDK 抛出的同名异常不升级为可信拒绝，既有 yielded event 转发保持其独立信任边界；SDK 的完整 assistant error update 等待 message_end 保留结构化消息错误来源，#1072 的执行终态延至 agent_settled；实际持久完成回执与既有 executor 门共同决定原结算。缺终态、非零退出、未知用量和其他预算拒绝不放行，不重放模型/效果；离线回放、原生双架构与最终 SHA 验收见[CLI 契约](../AGENT_CLI_RUNTIME_ADAPTERS.md#runner-failure-provenance-919)，当前新 SHA Actions 待验。

## 操作员效果结清（#899）

FR-JOB-005 的人工路径复用 `job_attempt_effects`：同一 UPDATE 排除 active Attempt 并只写未结清行；已结清证据不可覆盖，不改变 Attempt 程序计数器或 replay policy。CLI 将本次单条写入结果与独立全局计数分开，计数失败不能宣称清空；字段和退出契约见[部署说明](../../deploy/README.md#未知效果的人工结清899)。隔离 PostgreSQL 回归覆盖真实内核结算和锁竞争，最终 SHA Actions 成功才作为工程验收，未执行生产升级。

#1002 P1-9 的 Management [单条接口](../../deploy/README.md#管理-api-的单条效果结清1002-p1-9)复用同一结清内核，在 Dispatcher → Canvas → Job 锁内重验资源/执行归属，拒绝新的活动/排队目标并对原生效果锁使用有界拒绝。同 key/payload 重读已存结果，不改变 replay policy、Job/Attempt、历史预算或 unknown ledger；认证主体与人工依据保存在原 effect，无新状态机或控制通道。HTTP 权限、竞争和用量不变回归复用现有 recovery CI，当前最终 SHA Actions 待验。

Hub 普通 Intent 与 PlanTask 共用 `prepareHubIntent` 的只读 runtime freeze，Control Intent 预检与最终 ingestion 均执行；最终事务在 pending Job 公开前冻结 runtime knobs、OM 配额、profile 与 launch。保留原 audit timeout、parent/finding/payload/priority 和图身份，shared assets 仅由既有 materializer 记录一次；冻结或图写入失败回滚整次 ingestion。

## 普通任务领取与恢复（#1180）

项目任务队列的资格、占位、推进、对账与重试依赖已删除；创建及待运行任务统一经原 Dispatcher claim、全局/项目/Provider/凭据/模型/CLI 并发与 provisioning 门。多个任务可在额度内执行，上限外等待，额度释放后继续；统一锁、租约与唯一归属防止多 Scheduler 超发和重复领取。保留定时、任务暂停/取消、归档、重试和报告治理，未知效果不重放。升级停止意图与旧库夹具见[删除专题](../PROJECT_TASK_QUEUE.md#升级安全)，最终 SHA Actions 待验。

## 历史 failed 新 Job 与预算归属

#1074 的显式历史续做以原 Job 为唯一预算 owner，新的实际执行、回执和用量属于新 Job。全部跨 Job 请求/token、修正次数/revision、原硬期限和累计有效执行时间沿原账本。管理入口先幂等保存回复，交接与审计同事务，Plan 新派发额外占名额，缺证据稳定 409。根锁先于执行 Job，Canvas 操作先锁 Canvas。契约与当前支持范围见[人工续做](../HUMAN_CONTINUATION.md#历史-failed-显式续做与原预算链)。最终组合 SHA Actions 待验。

## 人工等待沿普通准入续做（#1180）

人工等待不保留完整任务 FIFO 席位，不需要显式让位。回复先持久保存，原 Canvas→预算根→Job→Attempt→请求锁与唯一后继准入继续重验检查点、退出/回收、当前授权、暂停/取消、效果、期限及累计额度，Dispatcher 再验；不以保存回复声明已执行。旧暂停队列的已封存 waiting_human 保全为任务暂停，既有任务暂停原文不变；仅 claimed/provisioning/running 排除升级暂停投影。见[人工续做](../HUMAN_CONTINUATION.md)，最终 SHA Actions 待验。

## 持久跨项目公平领取（#1118）

Scheduler 在现有 claim advisory 锁内，先按项目 dispatch_last_served、项目 ID 选项目，再按项目内 priority 降序、created_at 与 Job ID 升序选候选。成功 claim 与项目服务序号更新同事务，序号来自 global_settings 的单调计数器。多个 Scheduler 与重启共用数据库顺序。资格拒绝不计服务，项目内优先级不能持续压住其他合格项目。

每个 tick 最多访问 32 个项目，每次最多读取 64 个 pending Job。global_settings 保存项目扫描位置，projects 保存项目内 keyset 位置，分页跨 tick 与进程推进。扫描项目行遇锁时同样推进全局扫描位置，保留已有延后唤醒。成功领取后重新从最久未服务项目比较，未成功项目在当前 tick 内跳过。下一轮继续未完成页，页尾后回绕，资格变化会重新核验。项目内优先级限定在沿当前持久游标的扫描顺序。前页任务在扫描期间恢复资格或新增高优先级任务时，当前页仍先完成，回绕或成功领取重置游标后重新考虑前缀。此暂时越过前缀的行为保证有限页能持续推进。有限项目持续合格、席位持续释放且行锁最终可用时，所有项目都能获得服务。该条件性活性不构成吞吐或等待时间 SLA。

锁序沿用 claim advisory → Canvas → Project → budget root → Job → Attempt。Project 以 SKIP LOCKED 取得写锁后重核 active，取消、暂停、图资格、账号、CLI、预算 owner、lease 与 provision 门保持权威。每个事务最多成功领取一个 Job，提交释放已有锁后再发现下一项目。扫描只读身份提示，不提前占用轮次。没有新增配置、管理 API 或 Web 操作。

真实 PostgreSQL 回归接入 `pnpm ci:integration:dispatch-limits`，由现有 gate-db-core 调用。覆盖五项目两席位连续补充高优先级、项目内优先级、513 个无资格候选后的可领取任务、37 项目跨 tick 扫描、项目资格变化、独立进程重启与并发正常 claim。仅 Actions 运行，最终 SHA 结果另验。


#1032 A1 的三 CLI 私有文件创建、认证读取、清理及现行 P0-1 / P1-3 / P1-4 覆盖边界见[凭据文件通道](../MODEL_GATEWAY_TRANSPARENCY.md#三-cli-私有凭据文件通道1032-a1)。同 UID 工具可读，A2 未交付。Actions 尚待本 PR 最终提交验收。

## 默认不限的调度配额（#1123）

三项全局规则 `maxGlobalJobs`、`maxJobsPerProject`、`maxConcurrentProvisioning` 接受 null 或 1–1000 整数。null 表示不限，0 拒绝。仅缺少持久键时读取显式环境变量，环境变量缺省或空白时为 null。已存数字及显式环境变量数字保留，缺省直接采用新契约，不固化旧 20/5/2 默认值。非法显式值阻止启动或领取，升级预检报告字段名。

项目 `maxConcurrentJobs=null` 清除覆盖并继承全局，全局也不限时项目不限。0 暂停该项目后续领取。有限项目配额仍与有限全局上限取最小值。全局不限仅解除对应三个闸，Canvas、暂停、图资格、Provider、账号、模型、CLI、lease、镜像及 provision 准入继续核验。计数仍为 claimed/provisioning/running，改配额不终止运行任务。仅内部剩余槽计算使用 Infinity，数据库和 JSON API 使用 null。

OpenSandbox 创建熔断半开恢复独立限制为一个 claimed/provisioning 席位，观察到半开的进程在现有 claim advisory 锁内重新读取熔断状态并按数据库计数核验。出站创建前同步核验 episode，过期准入沿现有未出站 provision 重排路径重新等待，使用 provision_admission_deferred 记录且不消耗或重置真实创建失败重试额度，并保留效果归属与 never_started 证明。全局配额不限仍保留该恢复门，当前失败探针重新打开熔断并保留其他 pending Job，下一次冷却翻倍至配置上限，成功恢复后重置。受控环境参数与默认退避序列见 [OpenSandbox 专题](../OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046)，真实 Dispatcher/受控 runner create 500 到 PG 暂停认领组合回归接既有 `pnpm ci:integration:recovery`，最终 SHA Actions 待验。熔断状态仍在进程内，多副本或重启没有共享熔断 episode 的保证。

**创建响应丢失后的采纳（#1309）**：provision 已发起但没有句柄时，按创建时写入的 Job/Attempt 标记**只向本次 create 命中的那台宿主**查一次（`listOnCreateHost({jobId, attemptId})`）。宿主无法定位（无记录、节点下线、缺凭据）时返回「未确认」并写 `outcome=unconfirmed` 审计，**不写沙箱归属**，也不因为别处恰好只有一个匹配就采纳。原宿主返回唯一且归属完全匹配的沙箱时，把它的 ID 记回本次 Attempt 与 Job（`job.provision_adopted`，`outcome=adopted`）；返回多个只上报重复（`deepsonar_provision_duplicate_sandboxes_total` 与 `outcome=duplicate`），不挑一个、不删除；返回空则保持未知。采纳审计与两处沙箱归属在同一事务内提交，审计写入失败时一起回滚。事务内先锁 Job 再锁 Attempt，核对仍是同一活动轮次、未取消、两边都无沙箱，任一项不成立就不动。采纳只写归属字段：不改 phase、不结算 provision 效果、不恢复执行、不重试创建。宿主侧仍没有「同一创建请求不会建出第二个沙箱」的幂等保证，因此自动重试继续关闭。

设置页全局配额独立保存，仅提交用户修改的字段。输入来自已存值，生效值单独读取，避免把环境变量或其他硬上限推导值固化为覆盖。清空保存写 null，输入非法时显示错误并禁用保存。项目设置和项目列表将 null 展示为“不限”。该交互沿用配置中心入口，额外增加三个清空按钮及独立保存操作，以明确用户何时解除限制。行为证据来自 dispatch-limits、升级预检、配置子进程与 Web DOM 回归，最终 SHA Actions 待验。

## PTY 清理事实与精确对账（#1143）

宿主专用回调把退出/连接观察与 PTY DELETE 结果绑定原 Job/Attempt/Sandbox/Process/agent_run 审计引用。先提交旧凭据撤销与 pending 清理记录，再以相同锁序重核并有界销毁；持久指定 worker 的消失确认才可结清精确原终态 marker。失败、超时和提交失败保留归属，独立 unknown 与历史无证据 run 不泛清。实际 caller 与 OOM 未核实分开，现有 Job 详情按需展示证据和恢复限制。详细字段、测试入口及剩余范围见 [CLI 专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)，最终 SHA Actions 待验。

断点内存 materializer 复用封存端完整 manifest schema、路径和容量限制，逐文件及会话原始字节重验摘要，拒绝文件/目录前缀冲突并独立持有字节；接真实 PG 封存/清理后材料正例和篡改负例。它不读取新 owner、写入沙箱、消费授权或启动 CLI，仍无自动派发。最终 SHA Actions 待验。

**#1181 恢复准入候选（待最终 SHA 验证，尚无生产自动触发）**：真实 `requeuePtyRecovery` 复用 `requeueJob` 的 Dispatcher admission、Canvas → 预算根 → Job → Attempt → effect 锁序，在同一事务核验当前宿主 PTY 与清理归属、持久 `safe`、效果类型允许名单、取消、一次性许可、原截止时间及已封存断点；不使用替代入队端口。仅入队事务成功时写恢复审计，后继 Attempt 的 provision 与执行计时受原硬期限约束。当前内核仅 `sandbox_destroy` 声明可安全重放，`agent_run` 仍明确禁止；合成 `safe` 行不能成为生产许可。Reaper 不扫描历史 Job 自动重跑，既有清理不变。创建期共用 runtime freeze 新增宿主自有 `job_replay_policy` 声明（v1，Job type、候选上限、有效 `never`），类型仅决定候选上限，不是授权；现有 Job 重跑仅保留原有效声明，历史/导入不追授。真实 PTY 准入即使满足旧 effect 门也不接受类型声明充当独立授权。真实 HTTP rerun-current 与 checksummed pack apply 回归分别核对历史不补授、外部声明剥离、拒绝时原状态/预算/账本不变；清理证据同时要求 confirmed fence、精确结算证明、无活动旧 grant/worker lease；worker lease 的 sandbox、Job 文本 ID 或 Attempt 文本 ID 任一命中即阻挡，真实清理写入端的撤权、租约释放与结算在隔离 PostgreSQL 回归中读回（受控 destroy IO），不构成续做授权。最终 SHA 待验。独立 Job 续做许可已接 Management 创建事务：仅已认证 admin 用户显式选择 checkpoint_once 的离线候选；原 Job、项目、Canvas、快照、业务输入与原 timeout 的摘要绑定至追加审计，重跑作废，读回重核 grantor。创建期拒绝顶层 runtime_evidence、dispatched_prompt、runtime_activity；首次 Attempt 后仅这三个真实运行时投影不计入创建期业务输入摘要，其他全部字段（含同名嵌套字段）仍精确绑定。真实 context/dispatch/activity 写入后的授权读回和带运行投影的封存集成回归接既有 PG 门禁。checkpoint 仍另行绑定封存时的完整 payload，不将投影视为授权。创建、许可读回及断点封存/材料读回共用冻结 adapter 准入：仅身份/版本匹配当前注册实现且支持持久会话捕获与恢复的 Pi/Claude Code，DSH（仅捕获、不支持持久恢复）、缺失或不匹配均拒绝。PG 创建事务回归核对拒绝不留 Job 或许可审计；正常封存夹具使用真实 registry 冻结。该许可不改变有效 never。首批仅接受冻结 shared_assets 明确为空数组；原 provision 的 shared_assets_generation 必须明确为 JSON null，缺失或非空均拒绝封存与读回，因为 Dispatcher 的独立资产卷清理晚于 sandbox confirmed。真实 PG 创建与封存/清理后读回负例覆盖该边界；不将 sandbox 清理代作卷清理。adapter 升级使旧冻结快照不再具备 PTY 续做准备，显式人工重跑仍走自身准入。自动 checkpoint 首片接真实 runner PTY 失败、消息源退出后及 runtime-home 移除前的宿主回调：复用进程静止/文件变更 guard，捕获有界工作区文件与同窗口稳定的受限原生会话（首片独立拒绝归档与宿主流中的 tool blocks，包括 Claude/Pi 部分工具帧；宿主终态、残帧、解析异常及同进程恢复阻断封存；终止诊断先于本地 dispose 冻结，避免把远端 close/error 后的必经清理误认成宿主主动 close；真实主动 kill 与迟到有效退出帧仍拒绝；typed PTY transport 错误码跨 runner/executor 终态保持稳定，stderr 或普通错误文本不成为授权，数据库出现 runtime_activity 即拒绝；Claude 归档中被人工投影丢弃的 tools-used/progress 记录仍阻断自动封存；原生 assistant 记录须明确 Pi stop / Claude end_turn，人工投影前拒绝缺失、截断、错误等不完整 turn；原生末条会话消息须为投影后仍保留的同一 assistant，读回也须以 assistant 结束（PG 验证仅用户输入、末尾用户输入、空/纯思考 assistant 均不产生成功封存审计）；宿主观察与清理审计读取要求成功结果；原 Attempt/agent_run 均须保持 never 且 sandbox 精确归属；无观察不等于效果幂等），绑定 owner、许可、原快照/输入/Canvas/账本/期限和观察审计，私有字节摘要校验、单次追加封存审计；失败不改变原终态/清理。清理后恢复材料读取端独立复核同 owner 的 confirmed fence、审计/精确结算、旧 grant/lease 消失与 active Canvas，拒绝非 progress 事件（含 knowledge/control_receipt/未知类型）、非 provision/gateway_model_request 的其它效果及孤立/未结清用量；封存与读回均要求真实 Dispatcher `provision:1` 的原 Job/Attempt、restricted 网络及准确 sandbox 结算，拒绝不完整、异主、额外 provision 或矛盾 unknown 标记；Gateway 用量必须符合原 response/no-start 结算形状、来源和总数，累计数字须为可精确表示的有效非负预算计数。这些检查只证明原账本身份/用量事实，不授予重放或新执行。校验原账本、受限会话的再次投影一致性与所有文件字节；绑定读端逐文件重验（拒绝硬链接并通过同一文件描述符有界读取），复用现有新沙箱文件恢复的安全路径/模式/摘要检查。隔离 PG 用实际 lifecycle 终态写入、清理失败/成功、私有文件读回及真实 Linux 目的端校验，仍仅提供恢复材料，不产生 successor 授权，不自动重派。隔离 PG 接实际封存/清理写入与篡改拒绝，原子消费、真实正向 Dispatcher 与完整晚回执端到端验收仍属 #1181 未交付范围。Dispatcher 正常退出兜底 done 在事件事务内检查原 Attempt 与 running 状态，过期执行的回执不追加 event、不消耗 dedup key、不终结后继；隔离 PostgreSQL 测试覆盖旧 owner 拒绝及当前 owner 正常追加，最终 SHA Actions 待验。

PTY 断点封存的[采集时限](../../apps/scheduler/src/domains/job-lifecycle/pty-checkpoint.ts)覆盖数据库锁等待和成功审计写入。写入前超时则拒绝封存。写入期间超时则回滚审计。隔离 PostgreSQL 回归验证超时后无成功回执，正常封存仍可通过。

`job.recovery_resumed` 标识特定原 Attempt 的后继尝试。Dispatcher 在分配执行凭据和启动沙箱前拒绝仅有审计的候选。启动对账将已领取但尚未产生效果的普通候选归入 `orphan`，保留原截止时间，并停止由此次拒绝触发的派生执行。隔离 PostgreSQL 回归覆盖直接领取和调度器重启。[验证入口](../../apps/scheduler/src/job-rerun.integration.test.ts)

### 内部平台状态摘要的断点续做（#1181）

`platform_status_summary` 由 Scheduler 以项目 ID 注册。它只读取本项目的待处理和运行中 Job 数量。完成第一阶段时，计数和已用时间写入当前 Attempt 的系统审计。启动对账核验自己的注册、断点、原截止时间和累计预算，在同一事务内关闭旧 Attempt 并登记一次性后继。后继使用已封存的计数，同事务提交结果、累计时间和终态。已经领取的后继再次中断时进入 `orphan`。

摘要入口不接收命令、目标或自由文本，执行 SQL 读取与本 Job 的状态和审计写入。隔离回归在第一个进程封存后退出，再由独立进程使用同一 PostgreSQL 运行启动对账和 Dispatcher。启动时最多检查 32 个候选，超过 5 秒不再启动新候选事务；候选查询及单条事务 SQL 设置语句时限，单条事务另设置锁等待时限。格式错误、重复断点、事务失败或未处理候选均交由既有启动对账保守进入 `orphan`，不会发布或重新入队。单条事务回滚不阻塞其余候选及常规启动对账；真实 PostgreSQL 触发器故障回归覆盖此边界。见[回归入口](../../apps/scheduler/src/job-rerun.integration.test.ts)。

另有[原生 CLI 断点回归](../../agent-harness/native-pty-checkpoint.test.ts)。固定版本的 Pi 和 Claude Code 各执行一轮无工具的只读摘要。测试关闭实际 PTY 并等待旧进程退出，再经断点投影和字节校验启动独立进程。回环模型验证后继请求只带入一份原摘要。调度器授权、原预算和一次性后继的原生会话全链路仍待验收。


### 内部只读原生会话续做（#1181）

Scheduler 的[私有注册入口](../../apps/scheduler/src/domains/job-lifecycle/native-status-recovery.ts)限于 `platform_status_native_summary`。已认证管理员可通过既有 `POST /jobs` 显式授权。创建事务从项目准入目录冻结 Pi 或 Claude Code、Anthropic 模型和可信 base 镜像，同时保存画布、Job、原始预算和许可。作业只读取本项目的待处理和运行中计数。执行器关闭工具、MCP、额外技能、设备和外部目标网络。模型请求仅经过当前 Attempt 的 Gateway 凭据。

原会话须有原生完整 assistant 回合和可信传输中断。启动对账和运行期 Reaper 共用有界准入。清理确认后，核验旧沙箱销毁、凭据撤销、效果结清、原画布和原许可。只读候选拒绝工作区文件。事务外读取封存会话并校验字节，事务内复核同一份封存清单。原内核生成的 Gateway 预算回执须匹配原事件身份和冻结快照。后继领取后在同一事务消耗一次许可，保留原截止时间和累计预算。分配沙箱、启动 CLI 和 Gateway 接受请求前均重核权限。恢复后继再次中断时保留证据并停止。

[完整验收入口](../../agent-harness/opensandbox/native-status-recovery.e2e.ts)从 Management HTTP 管理员请求创建 Job，再让实际 Dispatcher 和隔离 PostgreSQL 执行两款真实 CLI。夹具使用回环模型和独立的重启进程。用例注入终态帧丢失，覆盖旧资源清理、原会话、单次发布、原预算、原截止时间和迟到回执。反例覆盖未授权创建、指定提示与目标、清理失败、授权撤销、取消和未知效果。最终 SHA 的 GitHub Actions 结果仍须核对。

## 普通文本凭据出口（#1032）

DSH 的注册后 SDK 出口在认证身份核对后投影 context，再调用原 SDK，主调用和直接服务共用此入口。Claude 的 start/resume settings 注入 image-owned PostToolUse helper，沿原内容 hash 准入。成功工具的 tool_response 按原结构和类型递归精确替换 main、Control、OM 值，保留工具 ID 与认证并继续。失败工具、钩子失败和其他漏网值仍由现有本地请求准入在任何上游 I/O 前拒绝，不改已形成请求。投影不证明 telemetry 或原始本地历史已清除；成功续轮与拒绝反例须由固定 CLI 回归证明。具体源码、A1 验收映射与 Actions 接线集中在[Gateway 专题](../MODEL_GATEWAY_TRANSPARENCY.md#普通文本凭据出口1032)，最终 SHA 尚待验收。

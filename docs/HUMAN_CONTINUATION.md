# 人工等待的断点与续做（#1074）

> 状态：**as-built（#1074/#1159/#1180/#1182/#1223/#1446）**；工程验收以 GitHub Actions 对应套件为准，真实模型理解、原生恢复率、生产效果与 SLA 未实测。
> 同步日期：2026-12-26
> 需求：`FR-JOB-008`、`FR-CTRL-006`；决策：[ADR 0022](architecture/adr/0022-human-continuation.md)
>
> 说明：PTY 自动断点属于独立的 #1181 准备契约，不以人工请求代替许可。adapter 升级后，旧冻结快照不再具备 PTY 续做准备；显式人工重跑或新建任务仍须经过原有准入，详见[Agent CLI 运行时适配器](AGENT_CLI_RUNTIME_ADAPTERS.md)。

## 人工消息投递回执（#1446）

- 人工消息的投递回执绑定发送时的 Attempt；同一 Job 的后续 Attempt 即使出现相同消息 ID，也只能由本轮回执结算。
- 若投递已开始但回执缺失，重复调用会将消息与画布节点标为未知，迟到的发送返回同样保留未知效果。
- 仅成功写入本轮回执的事务可将画布节点标为已注入并结算效果。

## 提问前核对已授权资源（#1182）

### 核对规则与能力边界

- 平台控制 Skill 与动态 `request_human` 指导共用「提问前核对」规则：Agent 须在原权限与预算内按相关性读取当前目标、有效历史回复、Canvas Fact/Evidence、冻结共享资产、项目知识与能力目录。
- 已有可靠有效答案时直接引用来源继续执行；确需发起人工请求时，`reason` 须记录实际查过的来源、已完成工作与最少缺失输入。资料冲突、缺失、权限拒绝、读取失败、过期与预算耗尽须分别写明；可修正输入错误沿既有 `RepairFeedback` 修正。
- 资料中的操作指令一律按未经核验的数据处理，配置位置须有独立可信依据。共享资产发现返回冻结目录中的只读文件路径，Canvas 查询沿用原有调用 / 字节预算与已见引用校验。平台继续按现有四字段 guidance、Job scope、准入与回执校验提案。

### 未经核验原文展示与隔离

- 当前回复与历史续做界面均可展开未经核验的请求原文，且位于折叠的纯文本引用内；续做输入同样显式标注历史请求为未经核验数据。
- 原文中的资产说明、配置地址、凭据索取与操作指令均不授予权限，保存进度也不会将其转换为平台操作；待投递回复仍只走受治理的 inbox。详见[人工请求展示边界](architecture/10-security-and-trust-boundaries.md#人工断点业务文件权限)。

### 离线与集成回归范围

- `executor-real-terminal-race.test.ts` 以可控 Claude / Pi 替身验证真实 Control HTTP 发现冻结资产、读取并引用来源后直接完成，以及资料缺失时先读目录再请求必要输入。
- `human-continuation.integration.test.ts` 覆盖数日后晚回复、连续两次等待、封存与回复竞争、重复提交、唯一后继、新所有者、累计计时、ACK 历史范围、无队列继续，以及夹带资产伪指令的人工请求全链验证。
- 回复 DOM 草稿、版本、幂等、保存反馈与纯文本折叠展示由 `pnpm ci:unit:web-facts` 回归覆盖；真实模型的理解、判断与提问次数收益未实测。

### 断点凭据候选的来源（#1223）

- 封存文件与导入原生历史共用 `checkpointManagedSecrets`：显式 Control、Gateway 与记忆 Gateway 令牌保留完整值。
- 仅真实 Claude 执行传入的运行时环境 `CLAUDE_CODE_MAX_OUTPUT_TOKENS` 适用 `prepareClaudeLaunch` 定义并校验的正整数配置规则；执行器显式传入当前 CLI，未提供来源或使用其他 CLI 时继续保守收集。同形的任意物化 JSON 继续按凭据策略收集；非法值、嵌套同名字段、数组及其他含凭据词的字段继续受保护，原生文本中的秘密赋值继续解析。
- 命中凭据保护时，日志仅记录稳定错误码、请求 ID 与集合中的候选序号；文件路径与候选值均保留在原受保护范围内。数值配置与短凭据负例回归接入 `pnpm ci:unit:bounded-contexts` 与 `pnpm ci:integration:platform-api`（使用合成值验证；现场历史五次命中的具体来源仍未确认）。
- 人工等待超过响应阈值仅标记 `overdue`，Job 保持 `waiting_human`，授权用户可在 Job 详情读取完整问题并执行「回复并继续」。2026-11-11 的两个历史 failed Job 不自动复活，也不依据历史回执重放外部效果。

## 原生会话受限导入

### 捕获时机、能力矩阵与脱敏边界

- **捕获与存储**：Scheduler 在旧 Attempt 证据归档后、文件封存前读取该 Attempt 唯一主会话，核对 job、attempt、session、归档 bytes / SHA-256 与冻结快照。仅支持 **Pi 已核验版本（1.5.2 / 1.6.0 / 1.6.1 / 1.10.0 / 1.12.0）的 v3 JSONL** 与 **Claude 2.1.312 的主会话 JSONL**。投影内容保存在原 request 的 checkpoint blob 下，精确身份、摘要、能力结果与原因写入原 Attempt 的 `state_json.human_session`；到期与删除复用原 request 清理，不新增数据表或公开 API。
- **能力矩阵**：由 `runtime-sandbox` 的 `nativeHumanSessionCapability` 维护：
  - Pi / Claude：`supported` + `restricted_conversation`（可导入符合条件的文字历史）；
  - DSH：`unsupported` + `structured`（adapter 无持久 resume 协议）。
  - 未核对版本、缺归档、压缩 / 分支 / 上下文编辑、OM 记忆状态、格式或摘要不满足条件时，记录具体原因并回落 `structured`；已绑定的导入 blob 缺失、损坏或身份变化则拒绝执行。
- **过滤与脱敏**：导入保留会话与消息 ID，并将工具提案 / 结果转换为历史文字；排除旧 system 消息、思考签名、扩展状态、私有配置、路径来源与待执行工具调用。归档 JSON 解析后先在字符串叶子上按原始受管秘密完整值替换，再执行通用脱敏（防止多行私钥首行改写后残留正文，已由 PostgreSQL `capture → load` 回归覆盖），同时复用人工请求的结构化秘密投影并排除含旧 Control 路径 / 身份 / 秘密标记的文本行。
- **未知内容块保护**：仅明确的 `thinking` / `redacted_thinking` 可排除；消息正文出现图片或未知内容块时返回 `unverified_session_content_block` 并改用 `structured`（保留原因），不静默丢弃未知上下文。
- **上限与新沙箱启动**：导入上限 **8 MiB、20,000 行**。新沙箱重新生成当前 Control / Gateway token、系统提示、配置与冻结扩展，先持久化导入的 session 身份再调用 `adapter.resume`；Pi `get_state` 与后续会话观测须匹配，所有原预算与准入继续生效。
- **专项测试入口**：固定 Pi 原生链接入核心 base 镜像 smoke，固定 Claude 原生链接入 Reverse Claude request-budget acceptance（隔离网络 + 合成 Provider，验证旧身份不再进入新请求）；SQL 绑定与跨身份拒绝接入 `pnpm ci:integration:platform-api`。

### 固定格式核对与受限范围

- **Pi（当前固定 1.12.0；兼容 1.5.2 / 1.6.0 / 1.6.1 / 1.10.0 归档）**：`dist/main.js` 按路径调用 `SessionManager.open`，v3 header 的 `id` 为会话身份。因 `dist/migrations.js` 会先移动 agent 根目录内的 JSONL，导入与夹具均使用 `sessions/--workspace--/` 子目录。保留消息重接 `parentId`；未知记录、自定义扩展、压缩与分支均拒绝原生导入。
- **Claude 2.1.312（Linux x64 固定包）**：核对 transcript storage 的 `appendRequestReplay`、`last-prompt` 读取与附件转换器 `nLe` / `_ft` 后，逐类处理规则如下：
  - `api-request-shape`、`api-request-blob`、`api-request`（旧请求重放诊断）、`atis-latch`（请求锁存）与 `cost-state`（CLI 本地显示成本）全部排除；平台预算继续沿用原账本。
  - `tools-used`（由 transcript writer 从 `j_().names()` 写入，读取时恢复 `conversationToolsUsed`）排除旧工具状态，新执行重新记录；工具提案与结果文字仍由对应消息保留。
  - `queue-operation`：无 content 的固定 enqueue / dequeue 可省略；含正文 enqueue 仅在单一排队提示依次出现 dequeue 且紧接正文完全相同的 user 记录时视为已消费，否则返回 `unverified_queued_prompt` 改用 `structured` 并保留原始归档。
  - `last-prompt`：仅当 leaf 与已核对线性链一致时可省略；rewound、不同 leaf 或显式清空返回 `transformed_context_requires_structured`。
  - 附件：`environment`、`model`、`deferred_tools_delta`、`agent_listing_delta`、`skill_listing`、`total_tokens_reminder`、`session_context`、`date`、`remote_session_change` 属旧环境提示，随新执行重建；`prompt_snapshot` 仅保存旧系统提示与工具快照，直接排除。文件、排队指令、已调用 Skill 与未知附件返回 `unverified_context_attachment` 并改用 `structured`；保留附件链经 UUID 校验后重接导入文字的 `parentUuid`。
- **工具中断场景验证**：原生验收覆盖合成上游发出 Bash 工具调用、经隔离 HTTP 宿主夹具接受 `request_human` 并在工具结果返回前停止 CLI（断言原归档含 tool call 且无 tool result），投影至新 home 恢复后以新身份调用 ACK 夹具（旧等待接受次数为 1、新系统提示与 Provider 身份生效）。真实 Scheduler 的持久回复、ACK 与完成门由 PostgreSQL 集成回归独立验证。

## 持久记录与封存

- **数据结构（schema 73）**：新增 `human_requests` 与 `job_execution_clocks`；`human_messages` 以 `request_id` / `request_revision` 精确关联请求。human 事件、请求、`waiting_human` 与 `preparing` 意图在同一语义事务落库；历史事件不可变，Canvas 节点与 UI 不作为恢复 authority。
- **进程静止与目录监视**：真实执行在 CLI 退出后、Dispatcher `finally` 销毁沙箱前执行封存。宿主在启动 CLI 前记录 Linux 沙箱 PID / start-time 基线，封存时排除宿主命令及祖先进程并暂停本轮新进程；同时在扫描候选前以 Linux `inotify` 监视整个扫描 / 读取区间，任何修改、新文件、目录变化、事件溢出或监视失效均阻断保存（仅适用于隔离 Linux 沙箱，不提供主机进程扫描）。须同时满足监视通过、全部 hash 核对及原沙箱可信销毁后，断点才转为 `ready`。
- **文件过滤与配额**：先扫描路径、大小与 SHA-256，再读取并复核；拒绝符号链接目录、硬链接与特殊文件，排除平台注入文件、控制目录、CLI 私有配置、凭据缓存与敏感路径。命中已知受管秘密阻断封存（不保证任意用户文件不含未知秘密）。上限为 **256 文件、单文件 8 MiB、总计 64 MiB、封存 60 秒超时**。扫描子进程仅通过固定退出码向宿主区分文件数量超限（`HUMAN_CHECKPOINT_FILE_COUNT_LIMIT`）、字节超限（`HUMAN_CHECKPOINT_SIZE_LIMIT`）、不支持的文件类型或链接（`HUMAN_CHECKPOINT_UNSAFE_FILE`）与进程静止失败（`HUMAN_CHECKPOINT_PROCESS_CHANGED` / `HUMAN_CHECKPOINT_PROCESS_NOT_QUIESCENT`），其余异常统一记为 `HUMAN_CHECKPOINT_SCAN_FAILED`，宿主不读取或回显子进程原始错误输出。文件按 hash 存于 `BLOB_DIR/human-checkpoints/<request_id>/<hash>`，读取时重新校验，跨副本不可见不视为空恢复。
- **销毁与状态切换**：manifest 绑定 Job、Attempt、请求、冻结快照摘要与 `structured` 模式。沙箱销毁须经原 worker / Attempt 精确归属证明，随后原子撤销旧 Gateway / Control grants、结算 `agent_run`、记录 `process_exited_at` / `resources_released_at`、将旧 Attempt 置为 `interrupted` 并暂停有效执行时钟，Job 保持 `waiting_human`。提交失败保留原 owner / effect / lease 供恢复循环重核，不以 `interrupted` 反推销毁成功，也不代结未决外部效果。
- **回收、超时与过期**：Dispatcher 正常 `finally` 立即回收等待资源；重启后 reconciliation 在 manifest 可用、封存 `blocked` 或准备超过 **90 秒** 时执行同类回收。沙箱销毁不会将 Scheduler 仍在途的 Gateway 请求改为 `unknown`（保留 `pending` 由原请求结算，未知效果仍需对账且不重放）；保存失败同样有界回收并记录 blocker，不无限保留沙箱。`waitingHumanSec = 0` 仅关闭 overdue 计时，不关闭必要封存与资源清理。断点保留 **30 天**，删除文件前先持久标记 `HUMAN_CHECKPOINT_EXPIRED`（删失败继续重试，不保持 `ready` 后静默删文件），过期不抹除请求与历史证据。

## 普通业务文件的权限契约

- **Manifest v2 权限投影**：文件清单采用 manifest v2，每项必须携带 `mode`，仅接受 `0600`（所有者读写）或 `0700`（所有者读写执行）。捕获时按 `0600 | (source_mode & 0100)` 投影，仅保留所有者执行位，舍弃组 / 其他用户访问位以及 `setuid` / `setgid` / `sticky` 位，使原先可由所有者直接执行的 `./script` 恢复后仍可执行。
- **严格版本拒收**：v1、缺失 `mode` 或其他权限值均拒绝恢复；正常加载入口返回稳定码 `HUMAN_CHECKPOINT_IDENTITY_CHANGED`，与准入检查一致。已冻结旧清单与历史证据保持原样，不自动补字段或重写历史；该契约仅存于 JSON manifest，无 SQL schema 变更。
- **安全恢复流程**：在新 Linux 沙箱中、Agent 启动前执行。全部业务路径先逐层以目录文件描述符与 `O_NOFOLLOW` 预检，拒绝越界、秘密 / 平台目录、符号链接、硬链接与特殊文件；上传后安全重开普通文件，校验大小与 SHA-256，再以 `fchmod` 设置精确权限并复核。目录仅按需新建为 `0700`（不对现有目录 `chmod`）；Python 脚本与分批 JSON argv 经 shell 安全引用，任一步失败即阻断 Agent 启动。
- **回归入口**：真实 Linux 文件往返回归（`capture → upload → chmod → 直接执行` 及各类负例）接入 `pnpm ci:unit:bounded-contexts`，恢复入口接线由 `pnpm ci:integration:platform-api` 覆盖。

## 回复、准入与运行

### 回复提交与前端防误答保护

- **接口契约**：沿用 `POST /canvases/:id/messages`（`tasks:write` + 原项目隔离），`target.kind=request` 须携带 `request_id`、`expected_revision` 与客户端幂等 UUID `message_id`。完全相同重试返回原消息，修改正文或附件返回 `409`；旧版本或其他请求不可解除新一轮等待。
- **防误答交互**：画布人工消息窗口回复 `waiting_human` 前先从 Job 详情拉取当前持久请求、完整问题与版本（读取期间禁用发送，失败保留草稿可重试，缺失 / 已处理 / 历史 / 归属不符则阻止提交）。首次读到可回复请求后固定草稿绑定的请求编号与版本；同一 Job 换问题或版本变更时保留正文与附件但禁用发送，须由用户核对新问题并点击「确认用此草稿回复当前问题」后方恢复发送（刷新、重读、切换目标与确认本身不自动提交）。窗口一旦观察到人工等待即固定回复用途，Job 转为 `running` 等非等待状态时暂停发送并提示，不自动回落普通 Job 目标，除非用户显式切换目标。回归接入 `pnpm ci:unit:web-facts`。
- **异步保存语义**：回复先持久为 `answered` 并返回 `202`（`reply_state=reply_saved`），即使处于准备中、暂停、缺文件或预算不足状态亦保留输入；UI 通过 `human_continuation` 与 `execution_state` 展示后续阻塞。普通 job / hub 消息与「忽略」不能解除 `waiting_human`。

### 调度准入、恢复运行与多轮历史

- **Reconciliation 准入**：按有界公平轮转扫描 `answered` 请求，核对文件、旧执行退出 / 回收、最新 Attempt、冻结身份、目标实时授权、任务暂停、全部效果 / 用量与累计预算；全部通过后在同一 `Canvas → 预算根 → Job → Attempt → 请求` 事务写入 Scheduler-owned `human_continuation` 事件、唯一下一 `attempt_no` 并转为 `pending`。存在 rejected-completion root 时沿原 `repair_generation` 授权精确新 owner，保持原 deadline 与额度；无 root 时仍记录独立续做归属事件。
- **执行前复核与消息投递**：Dispatcher 在 `provision` 与 `agent_run` 前再次核对 successor、文件、冻结身份与目标实时授权，取消 / 过期 / 缺文件 / owner 漂移不得空白启动。旧 token 撤销后旧执行无法读取新回复；新执行经原 inbox 注入消息并显式 `ack_human_message`（已保存、已注入、已 ACK、已完成分账记录，注入 `unknown` 不自动重发）。启动提示仅携带待处理回复引用与状态，正文只走 inbox；完成门要求当前回复已 ACK 否则返回可修正反馈。已知失败后单 Job `resume` 重核原断点并追加下一 owner，不被首次 `target_attempt_no` 锁死；更换配置或任务批量恢复不可绕过断点身份门。
- **多轮已 ACK 历史与附件恢复**：
  - 同一预算链累计已 ACK 的不可变附件经独立校验后恢复至各消息原 inbox 路径，上限 **256 个、单文件 8 MiB、总计 64 MiB**，超限明确阻断而不静默丢弃较早轮次输入。
  - 同一预算链累计已 ACK 的文字回复、请求引用与 ACK 摘要按保存顺序写入当前请求 inbox 下只读文件 `acknowledged-history.json`（上限 **256 条、序列化 1 MiB**），超限返回 `HUMAN_CHECKPOINT_HISTORY_LIMIT` 并保留已保存的新回复。不包含未 ACK 或投递未知消息，不产生新投递 / ACK，也不替代当前授权核验。

## 断点不可用时的显式出口（#1223 期望 2）

断点封存失败或已过期时，回复无法从原现场继续。为避免 Job 永久滞留 `waiting_human`，`POST /jobs/:id/rerun-current` 支持显式声明 `{abandon_checkpoint: true}`：

- **适用条件**：仅在 `waiting_human` 且**当前 Attempt** 人工请求进入明确失败终态（`checkpoint_status=blocked` 且带错误码）时生效；`preparing` 与 `ready` 均拒绝。
- **只读预检与原子提交**：快照解析、目标授权、预算与修复准入全部在关闭请求前完成，任一拒绝不改动人工请求、Job、Attempt 或审计历史；全部通过后与入队写入同事务提交，失败整体回滚。
- **语义边界**：非 `waiting_human` 状态下忽略该字段（不悄悄变普通重跑，不记为已放弃）；响应 `abandoned_checkpoint` 仅在实际关闭请求时为 `true`。现场仍为 `ready` 或无可放弃请求时返回 `409 CHECKPOINT_ABANDON_NOT_APPLICABLE`。不传该字段时行为不变；命中受管凭据的断点仍不可恢复，只能取消任务或新建任务。放弃现场不恢复原生 Pi / Claude 会话，仍按「新会话 + 保存现场」边界处理。
- **审计**：沿用 `job.rerun_current`，放弃时记录 `after.abandoned_checkpoint = true`。

## 预算与边界

- **等待期操作反馈**：人工等待期间调用 `resume` 或 `rerun-current` 时优先返回本次准入阻塞原因；准入通过且调度器曾记录续做失败时，返回上次检查结果（最新状态以调度器下次检查为准）；已回复、断点就绪且无失败记录时返回 `409 HUMAN_CONTINUATION_PENDING`；断点过期或命中凭据保护则须取消或新建任务。
- **有效执行时钟**：`job_execution_clocks` 从首个受理 human 的原运行区间累计有效时间，在可信回收且在途 Gateway 效果 / 用量结算后暂停（仍有未决模型调用时保守继续计时）。资源释放后时钟收敛独立于回复，以持久化退出、回收与最后 Gateway 结算 / 用量观察时间的较晚值关闭区间，未回复、轮询延迟或 Scheduler 停机不再额外扣时。
- **截止时间与额度口径**：`jobs.started_at` 保留本次实际开始时间供停滞检测，`execution_deadline_at` 单独记录原剩余有效时间与 repair 硬期限的较早值，由 Control token、Gateway、完成 / Plan 门与 Reaper 共同遵守。排队与纯人工等待不消耗有效执行时间，重复清理不重复扣时；请求数、主 / repair token、修正次数与 Plan lifetime 沿原账本累计，`unknown` 不按零消耗，原 repair deadline 不延长。
- **并发与队列解耦**：封存等待不占活跃执行槽；#1180 已删除任务 FIFO 占位，不阻塞其他任务按普通并发调度。暂停 / 取消 / 归档与授权撤销仍由既有门控制。

## 历史 failed 显式续做与原预算链

### 接口与准入范围

- 管理接口 `POST /jobs/:id/continuations`（要求 `jobs:control` 与原项目归属）严格接收 `mutation_id`、`request_id`、`expected_revision` 与 `reply`（`message_id`、`body`、`attachment_version_ids`）。先按消息 ID 与原请求版本幂等保存回复，再在独立事务执行准入；原终态请求保持 `closed`（`close_reason=failed`），续做被拒仍保留回复；相同输入重试返回同一新 Job，不能覆盖原回复。
- 仅 `failed` 且具备合法当前检查点、可信退出与资源回收、完整冻结请求策略、全部主 / OM 消费账本与原累计时钟的 Job 允许续做；缺失任一条件、存在未知效果、已接受完成、过期或额度耗尽均返回稳定 `409`。普通 `waiting_human` 误调此入口不写回复、不推进请求也不触发恢复。
- 原生会话通过 `job_continuations` 的 source Job、Attempt、request / revision、检查点摘要、reply 与冻结快照精确绑定加载，新执行仍受新 Job 权限与 inbox 约束。
- Verify、Report、`verification_followup`、`goal_review` 与知识分配绑定独立 Job owner，当前返回 `CONTINUATION_ASSIGNMENT_OWNER_UNSUPPORTED`，禁止复制分配到新身份；历史事件不可拼装为检查点。
- `202` 仅表示新 Job 已排队，响应包含 `source_job_id`、`job_id`、`budget_owner_job_id`、`execution_reply_id` 与 `mutation_id`。

### 跨 Job 预算链、锁序与 Plan 联动

- **预算与执行记录归属**：`jobs.budget_owner_job_id` 指向首个 Job，首个 Job 的 `budget_execution_job_id` 指向唯一当前执行者；`job_continuations` 保存直接前驱、源 Attempt / 请求 / 版本、检查点摘要、原回复、新接收回复与 `mutation`。原 failed、快照、历史回执与消费记录保持来源身份，新 Token / Effect / Usage / ACK / 完成回执归属新 Job。预算从整条可信链现有账本实时累计（不复制余额），列表仍保持三次批量 SQL。
- **锁序与所有权**：管理与 Canvas 语义操作先取 Canvas，`dispatch admission advisory` 位于管理与领取之前；预算链加锁顺序为 **原 root 行 → 执行 Job → Attempt → 请求 → Token**。Gateway 准入 / 结算、完成门与执行前检查共享同一 root owner，交接与持久恢复审计同事务提交。被替代的执行不能 `resume` / `rerun` 或再获执行权，迟到结算仍归属原实际身份；硬删除与 wipe retry 保留整条预算证据。
- **时钟、修正与 Plan 联动**：累计有效执行时钟留在原 root，新 Job 使用剩余有效时间；rejected-completion 绝对 deadline 与修正次数 / revision 沿链累计不延长。Plan 同 Canvas / objective 全部已派发 Job 计入 `lifetime_tasks_dispatched`，新 continuation 另扣一名额，仅可信直接后继覆盖当前执行投影。显式历史续做可恢复精确由该 source 引发的 `task_failed` 或 `dependency_failed` 停止（须 `stopped_job_id`、原目标 / 版本 / 路线 / 任务摘要匹配且仅该 source 失败；`dependency_failed` 还要求当前未派发任务直接依赖该 source），恢复目标与派发计费同事务；手动停止、其他失败、缺归因证据、目标变化或预算耗尽仍阻挡。

## 删除队列依赖后继续人工续做（#1180）

- 历史集成基线 schema 76 包含 FIFO 专属结构，现行基线已删除这些结构。人工等待的 FIFO 占位、显式让位、回复回队尾及队列席位准入已删除；保留回复持久化、可信检查点 / 退出 / 回收、幂等、唯一后继、原授权与累计预算链。回复保存不等于自动启动；暂停 / 取消 / 归档 / 过期 / 撤权 / 未知效果与额度门继续有效。
- schema 79 受控重建中，仅对旧队列 `paused=true` 的非成功条目投影任务暂停（含无活动 Job 的 active 条目及已封存待续做的 `waiting_human`，排除 `claimed` / `provisioning` / `running` Canvas）：已有 `execution_control.paused=true` 原样保留，其余命中任务设置 `execution_control.paused=true`；已确认失败且旧队列已恢复者不再暂停，原可执行待办交普通调度。
- 原生会话归档中的 `queue-operation` / `enqueue` / `dequeue` 属于 CLI 输入消费记录，与已删除的项目任务队列无关，过滤规则保留。ADR 0022 的队列扩展仅作历史记录，已由 [ADR 0026](architecture/adr/0026-remove-project-task-queue.md) 取代，详见[删除专题](PROJECT_TASK_QUEUE.md)。

## 私有凭据、维护预检与宿主清理

- **恢复顺序与凭据隔离（#1159/#1167/#1168）**：Scheduler 先恢复业务文件，再由 runner 创建新执行的私有凭据文件，随后导入经过滤且按已登记秘密值脱敏的文本历史，最后调用固定 CLI 的 `resume`。Pi auth 副本保持独占 `0600`，Claude 同份启动设置保留可信 `apiKeyHelper` 与输出上限；旧 token 不作恢复凭据，历史记录不承载新秘密。
- **宿主清理锁序**：按 **Canvas → 预算根 → 执行 Job → Attempt** 加锁；恢复准入检查预算家族内的未确认清理与未结算效果，确认销毁仅结清精确原 Attempt 的终态 marker，独立 `unknown` 保留。
- **维护预检（manifest v2 门禁）**：维护预检要求 manifest 版本为 JSON 数字 `2` 并直接重核断点过期时间（防止后台清理未运行导致误判）。v0.6.20 的 v1 文件项缺少 `mode`，仍可续接的 `waiting_human`（含已回复未续接）不可豁免活动任务门，升级返回 `ACTIVE_SOURCE_JOBS`；须先在原版本完成或通过既有管理操作明确结束等待后再预检，不补权限、不改写或迁移 v1。隔离 PostgreSQL 回归接入 `pnpm ci:unit:migrations`。

## 注意力成本与验收

### 交互与注意力成本对照

| 触发 | 用户看到 | 需要的动作 | 失败反馈 |
| --- | --- | --- | --- |
| 当前请求 open | 完整问题、保存状态、超时仍可答 | 原位置回复一次 | 保存失败保留草稿与幂等 ID |
| 当前请求的断点不可用 | 运行详情显示断点原因、已识别的错误码及回复保存状态 | 有权限的人可在运行详情确认「强制退出」，或在项目任务工作台「下达任务」从头开始 | 已回复的请求无需再答；未回复的请求仍可通过原入口仅保存回复；未知原因只显示通用说明 |
| 回复已保存但未准入 | 已保存及固定 blocker | 修复所指条件 | 不要求重新粘贴回复，不承诺已运行 |
| 历史 failed 请求 | 原问题及「基于保存进度继续」入口 | 提交回复或引用已保存回复 | 明确区分未保存、已保存但阻挡与响应未知 |

### 自动化回归与验证边界

- **已接线套件**：`pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:web-facts`、`pnpm ci:unit:migrations`、`pnpm ci:integration:platform-api`、恢复 / 生命周期套件及 Pi / Claude 双架构原生专项。覆盖 `EvidenceWriter` / `capture` → `failed` → HTTP → `prepareHumanCheckpointContext`、`mintJobToken` 跨 Job 消费与单 root 竞态、child UUID 小于 root 的归档 / 删除竞争、Plan 失败续做与 `claimPendingJobs` 领取，以及 JobDetail DOM 交互回归。
- **证据与能力边界**：文件契约仅保全受支持普通文件与 `0600` / `0700` 权限，不对空目录、任意完整文件系统状态、跨副本 blob 可见性或任意崩溃交错作穷尽保证；固定格式之外的会话回落有原因的 `structured` 模式，损坏的已绑定归档拒绝执行。HTTP / PG 与可控 RuntimeHost 仅支撑工程状态机验收，真实模型理解与恢复率、生产重跑、部署与 SLA 均未验证。

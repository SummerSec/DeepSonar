# Governed Agent CLI Runtime Adapters

> **实现状态：已落地（Issue #100、Pi #140、DSH 0.2.1-rc.2 迁移）。**
> CLI 版本固定在 `agent-harness/runtime-images.json` 和 `packages/runtime-sandbox/src/runtime-adapters.ts`。接入新 CLI 时，还必须实现 Session 归档和 Web 会话查看器（见下文）。索引：[`README.md`](README.md)。
> 同步日期：2027-01-02；#2200 调整失败终态提交与清理顺序。2026-12-25 #1819 落地沙箱受治理控制面 HTTP 包装命令 `deepsonar-ctl`（只读会话禁止物化，不构成第二通道），并为 Pi 单条 Shell 超时接入 `DEEPSONAR_JOB_DEADLINE_AT` 动态封顶与超时自愈提示。2026-12-21 #1740 将完成拒绝码收敛到 `packages/runtime-sandbox/src/completion-refusal.ts` 单一真相源，并为 `RealAgentResult` 增加结构化 `runnerErrorCode` 覆盖 Pi 自动压缩包装。2026-12-19 #1695 收紧 Pi 主回复和自动压缩断流处理。2026-12-14 停用 `claude-code` 运行时，默认 CLI 收敛为 `pi`（仅保留 `pi` / `dsh`），新增跨 CLI 平台统一单条 Shell 命令超时契约（`shellCommandTimeoutSec`）。

Issue #100 划分了 Scheduler 执行策略与各 Provider 的 CLI 协议之间的职责。

## Contract

`packages/runtime-sandbox/src/runtime-adapters.ts` 是真实 Agent CLI 的唯一注册表。适配器只通过与 Provider 无关的 `RuntimeHost`（`run` / `runAsync` / `uploadFile`）交互，不得导入 Agentbox 或 OpenSandbox SDK 类型。每个适配器注册时必须声明：

- 稳定的适配器 id 和已安装的 CLI 版本。
- 必备能力（`streamEvents`、`completionGate`、`sessionCapture`、`contextCompaction` 和 `interactiveTerminal`）、明确的控制通道能力，以及可选的增量消息和推理支持。Provider 的推理配置按 CLI 分别映射到 `effortLevel`、`model_reasoning_effort`、`--variant`、`--thinking` 或 Pi-AI profile reasoning，不虚构共用配置键。
- 允许运行的受治理镜像键。
- 固定的命令调用方式和结构化输入输出编解码器。
- 显式的同 session follow-up / 恢复能力声明。运行中增量消息、同进程 follow-up
  与进程退出后的持久会话恢复是三个独立能力；适配器必须把不支持的持久恢复
  显式报告为终态错误，不能静默创建新会话或重放。

适配器只负责协议转换和 Provider 配置物化。宿主负责沙箱生命周期、Job 级 HTTP Control API、事件校验、完成门、租约和全部状态转换。宿主只消费结构化 JSON 事件，不从终端文本提取事件。

注册表（`AGENT_CLI_RUNTIME_ADAPTERS`）允许下列两种 CLI 写入配置并执行（默认 `pi`）。新 RoleConfig/Job 不再接受 `claude-code` / `codex` / `open-code`，历史快照和 Session 归档仍可读取。官方镜像不再安装 `@anthropic-ai/claude-code` / `@openai/codex` / `opencode-ai`。新增 CLI 必须遵循下文的接入清单，并在同一张表中注册。

| Adapter | CLI | Protocol | Incremental messages | Context policy | `context_window_tokens` materialization | Structured reasoning |
| --- | --- | --- | --- | --- | --- | --- |
| `pi` | Pi Coding Agent 1.6.1（默认） | `pi --mode rpc --no-approve` 严格 LF JSONL | yes | 自动上下文策略由 Pi 管理；恢复只接受 `get_state` 返回的精确 `sessionFile` | `models.json` model `contextWindow` | `message_update` 的结构化文本/思考事件 |
| `dsh` | DeepSeek Harness 0.2.2-rc.1 | 官方 `dsh --profile` SDK JSON-RPC launcher，严格 LF JSONL；RoleConfig 可冻结 Standard（native tools）或 PTC（`run_code`） | yes | `compaction-basic` 自动压缩；同进程 `session/prompt` follow-up；跨进程持久 Session resume 不支持 | DSH profile / Gateway model 配置 | `session.event` 的结构化 reasoning 事件 |

### 共用能力、上下文预算与恢复

当前两类适配器均声明 `contextCompaction: true` 与 `platformControlApi: true`，只有上下文
策略受支持时才准入。语义事件只走 Job 级 HTTP Control API，不注入控制 MCP，也不把伪造
MCP tool call 映射为语义事件。

通用 `context_window_tokens` 范围为 1024–10000000。Credential 顶层值是客户端基准，RoleConfig 同名值优先；两者为空时保留 Provider / CLI 默认，建 Job 时冻结解析结果。它只控制客户端预算/压缩落点，不提高 Provider、模型 ID 或账号实际开放的上游窗口；模型目录也只登记 ID，不根据名称或营销标签推断长上下文能力。

宿主只恢复明确的临时上游故障（HTTP 408/429/500/502/503/504、timeout 和
network）。支持持久恢复的适配器在同一沙箱内按已捕获的精确 session identity 最多恢复三次，
并使用有界退避；DSH `persistentSessionResume: false`，跨进程恢复直接返回
`CONTEXT_RESUME_UNSUPPORTED`，不能静默创建新会话或重试。永久 HTTP 错误、缺少身份、适配器
不支持以及次数耗尽均 fail closed。

`reasoningEffort` 只表示输入或配置能力，不保证 Provider 输出内部推理。运行时只归一化显式的结构化推理事件（`reasoning.delta`），不得从普通文本、工具输出或终端行推断或虚构推理。所选 CLI 或模型不输出受支持的推理事件时，实时流和归档流均不显示推理块。

**跨 CLI 平台统一单条 Shell 命令超时（`shellCommandTimeoutSec` / `shell_command_timeout_sec`）**：单条 bash/shell 命令超时由平台统一解析并冻结进新 Job 快照（默认 `300s`，合法范围 `10–10800s`，优先级 `Job > role > project > platform > env`，role/project 只收紧不放宽；Chrome 长工具镜像按 `CHROME_JOB_STALL_SEC` 兜底；历史冻结快照缺失该字段时按运行时默认兜底而不改写旧快照）。该设置**仅限制受治理 CLI 的 Shell 命令执行，不覆盖文件读写、MCP 或子代理调用**。执行器通过 `AdapterStartContext.shellCommandTimeoutSec` 传给运行时适配层，作为所有受治理 Agent CLI 的统一契约：

- **`pi`**：非只读模式下由 `runtime-agent` 注入 `DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC` 并上传加载受治理扩展 `/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-shell-timeout.mjs`，在 `tool_call` 拦截中仅对 `bash`/`powershell` 缺省超时补齐默认值、按配置上限与剩余 `DEEPSONAR_JOB_DEADLINE_AT`（预留收口余量与最小下限见 [`pi-shell-timeout.ts`](../packages/runtime-sandbox/src/pi-shell-timeout.ts)）向下封顶，并在超时失败的 `tool_result` 上附加非控制面自愈提示（不中断会话，不伪造或干预 Control API `RepairFeedback`）。
- **`dsh`**：由 `dsh-profile.ts` 将冻结值折算为毫秒写入 `bash-local` 插件的 `timeoutMs` 与 `maxTimeoutMs`（与 `agent-harness/dsh-cordis-smoke-config.mjs` 保持结构一致）。
- 契约守卫位于 `packages/runtime-sandbox/src/runtime-adapters.test.ts`（遍历 `AGENT_CLI_RUNTIME_ADAPTERS`），不向 `AgentCliCapabilities` 追加破坏旧冻结快照的必填键。

## Snapshot and admission

创建 Job 时，Scheduler 根据冻结的运行镜像解析适配器，将 `adapter_id`、`adapter_version` 和完整能力对象写入 `agent_snapshot_json`。执行器将快照原样传给沙箱 runner。若快照被修改、适配器未注册、缺少必备能力或镜像不兼容，运行时必须在启动 CLI 进程前拒绝执行。

镜像清单 `agent-harness/runtime-images.json` 和 `agent-harness/kali-minimal-runtime.json` 声明已安装的 CLI 包、版本和 `agent_cli` 标识。Dockerfile 按指定版本安装，`agent-harness/check-runtime-image-consistency.mjs` 校验清单与 Dockerfile 的通用契约。

DSH 还使用独立的 `agent-harness/dsh-runtime/package-lock.json` 依赖闭包和官方 `dsh --profile` 启动器。`agent-harness/check-dsh-runtime.mjs` 校验 lock/profile/Docker 契约。

## 运行镜像内治理代码检查（#979）

Pi 与 DSH 从 Scheduler 注入的 `DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS` 读取总尝试上限（默认 **30 次**，含第一次，合法范围 0–100，`0` 和 `1` 都只发送第一次）。Scheduler 在创建 Job 时将该值冻结为 `runtime_knobs.gateway_model_retries`（默认 `29`，`"0"`/`"1"` 冻结为 `0`，上限 `99`，非法值回退默认），启动沙箱时按冻结值回填 `frozenRetries + 1`（历史缺失字段快照注入 `"1"`，即 0 次重试），确保客户端尝试上限与网关恢复预算一致。非法值回退默认值并在读取时告警。两者使用同一 Job 绝对截止时间 `DEEPSONAR_JOB_DEADLINE_AT`。剩余时间不足以覆盖下次退避时，立即结束。每次尝试都重新查询 `/_allowance`，Gateway 在发送前核验请求额度、Token 额度和内核冻结的恢复许可；当 `main` 恢复预算已耗尽时，`/gateway/_settlement/:id` 返回 `recovery_budget_exhausted` 以停止无效重试并保留原始上游错误。

DSH 只对网络错误、超时和 HTTP 502/503/504 尝试恢复。恢复前必须确认本次请求没有可见输出，且网关按本次请求 ID 证明请求未开始。取消、永久错误、额度拒绝和未知用量均终止请求链。DSH 原生重试和 SDK 内部重试均关闭。回归见 [DSH vendor 产物与 SDK 验收](MODEL_GATEWAY_TRANSPARENCY.md#dsh-vendor-产物与-sdk-验收)（#1476）。

DSH 的受治理插件固化在镜像内。设置 `DEEPSONAR_REQUEST_POLICY_UPSTREAM` 时，启动前检查插件 manifest、vendor/artifact/helper 字节和 SDK 版本，helper 必须匹配当前 Scheduler 的请求预算源，artifact 必须匹配 Scheduler 固定的治理入口摘要，不能由镜像自身 manifest 选择可执行代码；缺失或陈旧返回 `DSH_REQUEST_BUDGET_IMAGE_CONTENT_INVALID`，不让 Cordis 吞掉加载错误后报 provider 未注册。无 Gateway 的独立 CLI 路径不因此新增检查，受治理路径不回退原始 adapter。

Pi 主请求预算扩展及 Claude 请求包装仍由 `runtime-agent` 每次启动上传。Pi 可选 OM 则是镜像内 wrapper：新 Job 最低运行镜像保持 `0.6.3`（下限不得高于随仓库 catalog 实际发布的版本，否则 OM 准入会把所有新 Job 挡在创建阶段），启动/恢复前校验当前 wrapper 的精确 SHA-256，陈旧 wrapper 由内容守卫拒绝；旧冻结 Job 不重新写入快照，仍由内容守卫拒绝。npm 包版本和非空文件不能证明存在 request-id/allowance/settlement 契约。源码、真实 OCI 核验与发布/运维边界见 [#979 诊断与恢复](RUNTIME_IMAGE_GOVERNANCE_979.md)。未执行真实模型或生产任务。

## Security boundaries

适配器固定 CLI 命令。用户、任务和 Agent 输入只能作为数据，通过 CLI 支持的 prompt 或 stdin 接口传入。禁止任意命令模板。语义事件只接受 Job 级 HTTP Control API 及其冻结的 operation 白名单授权的操作。普通输出、伪造的工具调用和 Session 文本都不能发布语义事件。Provider 凭据不得进入快照，适配器编解码器也不得输出凭据。

### 上游客户端识别（#321 / #736）

部分 new-api 架构的第三方中转按协议分别识别客户端，两个开关互不替代：

- **OpenAI-responses（#321）**：按 body `input[0]` 的首条 system 消息识别；DSH 由 `dsh-request-frame.ts` 投影为 pi 兼容帧。
- **Anthropic Messages（#736）**：只按 `User-Agent` 是否以 `claude-cli` 开头识别，否则 401 `unauthorized client detected`。真实 Job 由 Claude CLI 自带该 UA 并经网关透传；Scheduler 自发的推理探测 / 模型目录发现与网关 `upstreamAuthHeaders` 统一注入 `user-agent: claude-cli/<pin> (external, cli)` + `x-app: cli`，版本取 claude-code adapter pin（`apps/scheduler/src/claude-cli-fingerprint.ts`），不得另写第二个版本号。

### Provider 自定义请求头与透明请求（#918 / #923）

凭据配置头由 `provider-custom-headers.ts` 从服务器持有的设置解析；Gateway 入站原始端到端头则由透明传输层保留，两者不混为业务白名单。顺序是协议默认值 → 同目标凭据配置 → 客户端端到端字段 → 绑定凭据认证；Accept、Content-Type、User-Agent、版本/beta 和未知协议头均可表达业务语义。配置名字小写归一，大小写冲突与非法 HTTP 值明确拒绝；合法入站重复字段保留，配置限制以源码为准。

认证载体、Host、必要逐跳/framing 和精确平台控制字段在边界消费；包括 Connection 点名字段，不禁止整个 `anthropic-*`、`proxy-*` 或 `x-*` 前缀。Job token 不外发，上游目标与认证只能由绑定凭据决定。目录与推理探测使用相同配置优先序并不跟随重定向。

配置头与 endpoint 共用 `provider-settings.ts` 的服务端 profile 选择：官方顶层、config 对象/YAML 共用官方解析器；Pi 选择同一 endpoint profile，包括空头集合，不借其他 provider 的头。metadata 覆盖目标不一致时不应用该 profile 的头，也不改选另一 profile。#921 的 URL 规范化匹配保持；DSH 的独立配置范围不因此放宽。

Claude 的 alias 在 executor 生成 `--model` 前解析为冻结上游 ID；Gateway 不重写 model 或 body。OM 别名 provider 的隔离不变，但受审 wrapper 会添加被 Gateway 消费的请求 UUID，并在提交模型终止结果前等待 scoped 持久结算确认。详细路径、字节、预算和协议限制以[透明传输契约](MODEL_GATEWAY_TRANSPARENCY.md)为准。历史 #918 测试结果不能作为 #923 的验收依据。

### 主模型请求准入适配器（#923）

[model-request-policy](../packages/runtime-sandbox/src/model-request-policy.ts)由 runtime-agent 上传并包装三 CLI 的 start/resume；Scheduler 将运行时主配置/DSH/env 指向沙箱 loopback，OM 仍直连真实 Gateway。适配器查询当前 Job token 的 allowance，仅检查已形成请求的 cap 与 Chat SSE usage，合规原字节转发，否则明确拒绝，不重试/重定向。

Pi 已接原生 provider streamSimple 生成前选项；Claude Code 2.1.312 保留 start/resume 原生启动输出上限，运行中余额不足时明确拒绝并提示，不修改已形成 body；用户已接受此兼容限制，不要求逐请求自动适配，范围决定不再阻塞发布；DSH 已接独立受治理 vendor adapter，仅凭这项接入不能认定 #923 全部完成。opaque 受限请求和未知 allowance 拒绝；Gateway 继续最终原字节准入。

生命周期、范围与持久拒绝回执见[透明传输专题](MODEL_GATEWAY_TRANSPARENCY.md)。CLI 形状合成测试已接 Actions，不代表实际 CLI 或真实模型通过。

## 平台 operation 的 HTTP bootstrap（#1094）

Scheduler 生成的系统提示、工作区指令、启动消息与完成门催促统一区分 CLI 原生工具和 Job-scoped HTTP operation。冻结 `platform_tools` 是 operation allowlist，不注册同名 CLI 工具；角色指令中的 `mark_job_done({...})` 等写法只表达 operation 与 JSON payload，不能作为原生函数或 Shell 命令执行。

首次平台操作可优先使用平台注入到 `PATH` 的受治理 HTTP 包装命令 `deepsonar-ctl`（[`control-cli.ts`](../packages/runtime-sandbox/src/control-cli.ts)，物化至 `/workspace/.deepsonar/bin/deepsonar-ctl`，仅在进程内经 `readPrivateCredential` 读取 `DEEPSONAR_CONTROL_TOKEN_FILE`、自动附带 `Idempotency-Key` 与 `mark_job_done` 修订头、采用最小化固定错误码并对已知令牌与常见凭据模式脱敏、严禁自动重放 `POST`，只读会话禁止物化），或由 Agent 自身的 HTTP 工具直接读取 `$DEEPSONAR_API_BASE_URL/agent/capabilities_list`，再按返回 schema 向 `/operations/:operationId` POST。启动可见的短 bootstrap 说明 `deepsonar-ctl`、认证、幂等 key 与完成 revision；完整反馈、回执和未知效果规则仍由平台固定 `deepsonar-control` Skill 维护。原生工具分派返回 not found 不代表 Control API 拒绝或权限缺失，不能改用另一控制通道，也不能将此错误记作完成。Runtime Adapter 不代发 HTTP，不把 CLI 输出转换成语义提交。

提示渲染回归覆盖含函数式业务示例的 Test 指令、各角色结果契约、启动消息和完成门催促，接既有 `pnpm ci:unit:verify-eligibility` / `pnpm ci:unit:executor-real`；固定 Skill 由 `pnpm ci:unit:canvas-facts` 核对。这些回归不能证明模型遵循率有所改善，也不能证明历史 Job 已恢复。验证不改写冻结快照，不要求在生产环境重跑或部署。

## 共用事件、进程与结算机制

### 运行时未知事件诊断（#1038）

2026-11-09：`mapCliEvent` 自己报告未识别的归一化类型，runner 不再维护第二份白名单。合法 Pi `tool_execution_update` → `tool_progress` → `tool.call.progress` 仍脱敏投影，不再同时触发未知告警；其他已识别或明确忽略的事件及 Pi 严格 RPC parser 不变。

[告警聚合器](../packages/runtime-sandbox/src/runtime-warnings.ts)在本次 `runRealAgent` 内按脱敏后的原始外层/内层类型摘要聚合，保留 adapter/version、类型 hash/字符长度或形状、count 和 first/summary 阶段，不记录原始类型串、工具/模型正文或样本。分类桶和 overflow 有界，无新配置或后台定时器；首见立即报告，收尾只补发生变化的累计摘要。`occurrences` 是本次报告的新增次数，既有 `deepsonar_control_input_warnings_total{reason=...}` 累加该值，不把日志条数当事件数，也不增加按类型 hash 的高基数指标标签。硬退出前未完成的汇总不是持久计数保证。

未知事件只是诊断，不制造 Control 语义、接受回执、成功/失败或恢复授权。原终态、非零退出、取消、未知效果和完成门不变；现场完成未观测与噪音的因果仍未确认。既有 runtime-sandbox 入口新增真实 runner 的 decode→map→warning 替身回归，覆盖正常进度零告警、真实未知摘要/计数、错误终态、脱敏、overflow 和重复 flush；这些回归不能证明生产频率改善。只减少误报/重复告警，不新增通知、设置或用户操作。

### 进度消费与 WebSocket 保活（#1092）

PTY 的排队 chunk 与 runner 的 JSONL/RPC record 消费分别设置协作检查点：连续
工作达到 8ms 或 32 项时用 Node `setImmediate` 让出事件循环，让 socket 读取、
Undici 自动 Pong、关闭和取消计时器获得执行机会。一个 chunk 可包含多条 RPC，
因此只有外层让出不足；已完成 Promise 不代替真实 I/O 让出。该预算不预占单次
同步回调，也不是延迟 SLA 或队列容量上限。

所有输出、进度记录、顺序和退出诊断继续保留，不去重、采样或暂停 socket 读取。
共享 OM 文本脱敏只对 JSON 候选尝试解析，避免普通多行 ASAN 输出逐行产生解析
异常；JSON/JSONL、转义的 OM 标识及畸形 memory 文本仍按原隐私边界处理。
该共享策略也用于归档/Web；没有新增字段、API、设置、权限或恢复通道。

回归接 `ci:unit:runtime-sandbox`：普通文本解析次数、队列 I/O 哨兵，以及独立
Worker 中的回环服务端、真实 Undici 和 Pi RPC/runner 链路。服务端在首条进度被
消费后才发 nonce Ping，独立执行 deadline；慢消费时必须在积压清空前收到 Pong，
并验证全部进度和一次 prompt。夹具只生成合成数据，不执行真实模型或工具。
最终 head 验收见 PR #1093。

历史 Job 的代理保活超时和进度处理变慢已有日志证据；消费饥饿是可复现代码机制，
不能据此补造当时的 CPU/GC、队列长度或 Ping/Pong 抓包。修复不重写历史证据、
不重跑 Job、不部署，不延长心跳超时或重放外部效果。

### OpenSandbox PTY 退出诊断（#1088）

只有包含整数 `exit_code` 的 execd `exit` 帧能产生 CLI 退出码。WebSocket
`close`（包括 `1000`）、`error`、握手失败和宿主主动终止分别留证；没有退出帧时
进程状态未知，不能伪造退出码 1 或成功 0。首个终止原因保持不变，随后观察到的
退出帧或关闭事件仅补诊断，不把传输失败改成成功。

RuntimeProcess 的可选终止诊断经 OpenSandbox wrapper 和 runner 写入既有
`runtime.diagnostic` normalized Evidence。保留允许字段投影：退出帧有效性/退出码、
WebSocket 关闭码/原因/wasClean、错误 name/code/message 和有界 cause、握手阶段、
宿主 kill/close 请求。字符串先脱敏再限长，不保存原始帧、URL、headers、堆栈或
任意错误对象。

退出/错误后最多等待 50ms 收集伴随的 close；未观察到时明确为 null，
不推定远端关闭码。终止诊断在本地连接清理前冻结，`close_requested` 仅描述冻结前的宿主关闭请求，不将传输终止后的本地 dispose 误记为主动关闭；真实主动 kill 仍保留 kill/close 标记，后续 DELETE 不改写诊断。真实 typed PTY stream transport failure 的结果以固定错误码为首要原因（不把 Error.name 或 stderr 拼为首因），Executor 在 process provenance 下保留精确码供终态读取；stderr 仍在独立证据中，单独错误文本不能授予恢复权限。

所有监听在等待 open 前安装。

诊断不授权已建连流的重连、CLI 重开或未知效果重放（仅 `phase="connect"`、`connection_lifetime_ms === null` 且旧 PTY 已确认 `DELETE` 2xx 时允许最多 3 次有界建连握手重试）。成功结构化终态后的宿主主动终止可按
原完成协议收尾；失败终态后的主动 kill 保留该失败原因，意外传输中断仍为 process
失败，已接受效果仍由 Scheduler 结算。
回归接 `ci:unit:runtime-sandbox` / `ci:unit:recovery`。
历史 Job 的底层退出原因仍未知，本修复不重写历史证据、不重跑任务或部署。

### Runner failure provenance (#919)

`RealAgentResult.runnerErrorSource` 区分 `structured_terminal` 失败和 `process` 失败（退出、缺失终态、传输、恢复或输出捕获失败）。它只描述最后一次尝试，后续成功时清除。普通最终输出（plain-final）不能作为结构化终态的来源。

Pi RPC、错误或扩展诊断、中止消息、流式错误诊断，以及 DSH JSON-RPC 请求失败，即使被适配器归一化为错误结果，也保留 `process` 来源。后续结算失败时仍保留该来源。失败终态不能掩盖非零退出，即使退出发生在 stdin 关闭后。失败终态之后的传输错误仍属进程失败。成功后主动关闭的既有规则不变。

`executeReal` 仅在原 done 已获接受，且最终结构化错误精确匹配 Gateway 的 `COMPLETION_ALREADY_ACCEPTED` 拒绝或两条已注册门控消息之一时，才可对原 Hub/done 组合结算一次。支持 Pi 的既定包装、DSH 的 `DSH turn ended: error: ` 包装或 `409: ` 前缀。

DSH 包装**仅适用于结构化终态来源**。下述进程退出路径不接受这种包装（不区分大小写），宿主退出信息即使包含 DSH 拒绝也仍算失败。stderr、任意诊断、来源缺失、语义错误，以及取消、超时、租约或未知效果导致的失败，均不能触发例外。原回执、权限、生命周期和事件入库门禁仍有效。该例外不重试进程，也不对账未知效果。

#1045：SDK 精确拒绝完成请求后，CLI 普通非零退出也可适用上述例外（`agent CLI 退出码 1: Pi message ended: error: COMPLETION_ALREADY_ACCEPTED`）。错误必须带有本地生成的退出包装。匹配前只剥离该包装，仍按原拒绝集合做首尾锚定匹配。缺少包装的进程诊断（#1016）、信号退出（`>= 128`）、stderr 尾部或任何其他残留文本均保留 runner 失败。完成回执未获持久接受时仍失败。

`resolveTerminalProcessOutcome` 的进程退出分支仍报告 `process` 来源。只有执行器能判定该结算例外，不得将任意退出改判为成功。`executor-real-terminal-race.test.ts` 覆盖现场形态的 exit-1 结果及其本地包装变体、exit-137 拒绝、无关进程文本和尾随诊断文本。生产发生频率未验证。

原生 Pi/OM 归档同时记录宿主 `persisted_deferred` 完成回执和 `PI_MAIN_BUDGET_ALLOWANCE_DENIED`。原失败 allowance 的 HTTP 状态/error.type 未保留，不能把精确 `409 / COMPLETION_ALREADY_ACCEPTED` 定为已证实根因。代码复核确认扩展原先会泛化此固定完成拒绝码，现有窄例外修正该反馈与 SDK 终态时序。现在只有私有宿主 Error 身份匹配才透传这一个固定码，SDK 抛出的同名 Error 保留普通请求失败；不透传 Gateway/Provider 原文、不请求模型；其他状态、未知用量、额度或执行归属拒绝仍 fail closed。

Pi SDK 的完整 assistant error update 先等待后续 `message_end`；#1072 再将单次模型消息失败保留到 `agent_settled`，单独 update 不制造执行终态，该精确完成拒绝码的来源及完成覆盖限定不变。非零退出、传输、取消和缺失终态仍保留 process 来源。最终结算仍要求宿主实际接受原完成回执并通过既有 `executeReal` 限定门，不能由 CLI 文本宣称完成。

新增 SDK 边界与生产 runner 回放接既有 runtime-sandbox；离线回放不能替代原生双架构 Pi/OM 和完整 Actions 验证。

回归入口为 `ci:unit:runtime-sandbox` 与 `ci:unit:executor-real`；为离线工程夹具，不代替真实 CLI/模型或完整 Actions 验收。#1045 的进程退出窄口仅复用上述精确拒绝集合与已接受完成条件，不新增恢复通道，也不伪造 success。

#947：精确识别 HTTP 状态前缀 `409` 和 `409:`，两者后面都必须有一个空格。规则也适用于 Pi 解码后的 `message_end` 错误包装。回归将真实解码结果经终态与进程结果归一化后传入 `executeReal`，核对原已接受的 Hub/done 标识只结算一次。

完成未获接受、仅 prepare、进程失败或非零退出、来源缺失和语义失败仍判失败。`Repair usage is not settled` 和其他 409 仍遭拒绝。必须单独对账原请求和效果回执，不得再次调用模型或将用量清零。断言已接入 `ci:unit:executor-real`。生产发生频率指标未验证。该格式修正不包含 #947 剩余的用量对账工作。

#1015 / #1016 的共享 DSH allowance reader 沿用相同精确拒绝；既有 SDK yielded event 转发仍有其独立信任边界，私有身份只隔离 SDK 抛出的 Error。生成扩展→HTTP allowance 替身→SDK error update→message_end（同一 decoder state）→原接受完成唯一结算已接 executor-real，真实 runner 的 update/end 回放接 runtime-sandbox。错误状态/类型、未接受和 prepare-only、未知用量、SDK 同名异常、后续请求隔离和真实进程失败继续拒绝。以上为离线工程回归。

#1740：完成拒绝码与各运行时精确外壳收敛至单一真相源 [`packages/runtime-sandbox/src/completion-refusal.ts`](../packages/runtime-sandbox/src/completion-refusal.ts)，并在 `RealAgentResult.runnerErrorCode` 上透传稳定错误码 `COMPLETION_ALREADY_ACCEPTED`（仅限可信结构化终态，以及 Pi 结构化拒绝后无 stderr 污染的普通非零退出 `1..127`；DSH 退出、信号退出 `>= 128`、传输/捕获失败、`message_update` 单独到达或任何 `process` 错误均不附带）。Pi `compaction_end` 在 `aborted !== true` 且 `!result`（含 `result: null` 与 `result: undefined`）时，仅当原始 `errorMessage`（拆 JSON 前，ASCII `/i` 无 Unicode 折叠）精确匹配 Pi 压缩/摘要外壳包装的完成拒绝，才延至 `agent_settled` 保留结构化完成拒绝来源，且不覆盖更早出现的真实失败、消息拒绝或 `process` 错误；后续若出现真实失败或 `aborted` 仍按失败覆盖。`executeReal` 对压缩包装的完成拒绝必须同时校验 `runnerErrorCode === "COMPLETION_ALREADY_ACCEPTED"`、合法来源与精确外壳，无持久完成回执、缺少结构化错误码、非压缩外壳或普通错误夹带同串均保持 fail closed。回归已接入 `ci:unit:runtime-sandbox` 与 `ci:unit:executor-real`（离线工程回归，未执行生产部署或历史 Job 重跑）。

## PTY 清理事实与精确对账（#1143）

[内部平台状态摘要](architecture/06-runtime-view.md#内部平台状态摘要的断点续做1181)使用 Scheduler 的 SQL 断点。[只读原生摘要](architecture/06-runtime-view.md#内部只读原生会话续做1181)使用独立授权、原生断点和冻结 CLI，并接真实 Dispatcher 端到端验收。

PTY 后继仅具恢复审计时，Scheduler 在凭据和沙箱启动前拒绝，保留原截止时间。详见[运行时视图](architecture/06-runtime-view.md#pty-清理事实与精确对账1143)。

execd DELETE 分别记录成功、HTTP 拒绝、传输失败及一秒超时。它与最初的退出/连接终止观察分开保存，清理不会覆盖最初原因。宿主主动结束附固定 caller，正常结果收尾、RPC 失败、输出采集失败、执行异常和终端关闭各自区分；没有宿主 OOM 证据时不诊断内存耗尽。固定低基数指标 `deepsonar_runtime_process_terminations_total` 由新审计记录计数，普通 CLI 诊断事件不能写入该证据通路。

Scheduler 的宿主专用回调把 Job、Attempt、Sandbox、Process、时间和原 agent_run 绑定到追加系统审计，并在 effect 中保存精确引用。GET Job 详情和现有执行账本折叠区读取最多 64 条，通过项目、Job、Attempt、effect、sandbox 及 process 引用重新校验。持久投影只含固定类型、状态、HTTP 状态码和受管身份，不保存命令、URL、Provider 原文、错误正文或秘密。

正常 finally 与现有对账 tick 仅处理具有这类新宿主观察的终态原 owner。首事务按 Canvas→Job→Attempt→effect→worker lease 核对当前身份，撤销旧 Control/Gateway grant 并提交带唯一 `prepare_id` 的 pending 清理围栏；随后在事务外最多等待销毁 25 秒（释放数据库连接与行锁，避免 worker-plane 查询租约与回收时在共享连接池上重入自锁，并防止阻塞无关 Canvas/Gateway 流量）；第二事务以相同锁序重核原 owner、同一份 pending 清理围栏与最新观测审计未变更后结清终态 marker，围栏缺失、被替换或出现更新观测时拒绝用旧返回值收口并保留未确认状态。Dispatcher 失败时先提交终态与待收尾凭证，再清理已观测沙箱。计划在清理结果明确后推进：已确认销毁的执行按 `task_failed` 处理，未确认的保留 `unknown_external_effect`。详见[终态提交与回收](architecture/06-runtime-view.md#终态提交与回收2200)。Worker plane 必须在持久指定 worker 上确认资源消失，缺 key、owner 冲突和不可达都拒绝。失败/超时或最终提交失败保留旧 grant 撤销、清理记录与 worker 归属，恢复准入继续阻塞。晚完成的销毁仍指向原 sandbox，不能据此在事务外补写成功。

只有原终态收口生成、内容精确等于该 Attempt 状态的 unknown marker 可在确认销毁后结清。独立 unknown、其他效果和没有新宿主观察的历史 run 继续等待原有单条对账。通用对账不再把终态 Attempt 当作进程退出证明。清理成功仅确认资源收回，PTY 中断后的受治理自动恢复不在清理范围内，由后续增强 [#1181](https://github.com/SummerSec/DeepSonar/issues/1181) 跟踪。历史失败原因不回填，旧 #1147 的 settled 后自动重派不采用；#1159 原 owner 晚 usage 结算组合另做有限集成，不涉及跨 Job 预算修改。

启动清理可能在显式 pending 清理记录写入前销毁沙箱。worker lease 的释放同时检查精确 Job/Attempt/effect 上的新宿主观察，清理状态缺省视为 pending，保留原 worker 直到清理事务确认成功。受控回归实际调用 `reconcileOnBoot`，覆盖先销毁并尝试释放、再精确对账确认的顺序。

受控回归沿用 `ci:unit:runtime-sandbox`、`ci:unit:recovery`、`ci:unit:job-lifecycle`、`ci:unit:web-facts` 与 `ci:integration:recovery`。覆盖真实 DELETE HTTP、Runtime wrapper、PG 原凭据先撤销、失败/超时、独立 unknown、新 Attempt、worker key 丢失/恢复、精确 worker 销毁和提交失败归属保留。仅 Actions 执行测试、build 和 typecheck；未执行生产部署或历史 Job 重跑。

### PTY 中断后的恢复声明与材料校验（#1181）

#1181 创建期恢复声明：共用 runtime freeze 以 Job 类型冻结 `job_replay_policy`（候选上限与有效 `never` 分离）。Job 类型、历史 effect 已结算、人工断点均不构成自动续做授权；原 Job 重跑不补历史声明，导入不采纳外部声明；回归直接调用 HTTP rerun-current 和 checksummed pack apply。恢复清理证据还须具有同 owner confirmed fence、同审计精确 settlement、无活动旧 grant/worker lease，不因清理审计单独存在而放行。

Worker lease 的文本身份按 sandbox、Job UUID 的文本值或 Attempt UUID 的文本值任一匹配拒绝；隔离 PostgreSQL 还从实际清理写入端（受控 destroy IO）读回准入事实，核对撤权、清租约、结清但不授权重跑。独立 admin-user consent 已在新建显式离线候选的 Management 事务记录并读回校验；创建、读回及自动 checkpoint 共用冻结 adapter 准入，仅当前注册且身份/版本相符的 Pi/Claude Code、会话捕获与持久恢复均支持；DSH、缺失或不匹配拒绝（隔离 PG 创建事务验证无 Job/许可审计残留），不以此证明业务幂等；adapter 升级使旧冻结快照失去 PTY 续做准备（人工重跑/新建仍走既有准入），手动重跑使原许可失效。

首批冻结共享资产数组必须明确为空，原 provision 的 shared_assets_generation 必须明确为 JSON null；独立资产卷清理未被 sandbox confirmed 覆盖，缺失或非空拒绝。业务输入摘要只排除创建时禁止传入的三个顶层宿主运行投影（runtime_evidence、dispatched_prompt、runtime_activity）；首次 Attempt 前发现投影仍拒绝，其他所有输入均受摘要约束。

真实上下文、下发诊断和工具活动写入后许可不失效；断点另行绑定封存时完整 payload，投影本身不产生授权。

首阶段的自动 checkpoint 由真实 PTY 失败时的宿主回调触发。回调在移除运行时目录前调用共用静止/变更 guard，捕获有界文件与同窗口稳定受限会话，独立拒绝 native tool blocks 与宿主原始流工具证据（含部分工具帧）、终态、残帧、解析异常及同进程恢复。真实 PTY 文本正例同时覆盖 transport_closed/error，迟到的有效退出帧拒绝封存。存在持久 runtime_activity、缺少许可、效果未结清，或出现变更、过期、篡改时，均拒绝封存。

即使人工会话投影丢弃了 Claude tools-used/progress 元数据，也不能据此认定没有工具证据。自动封存须在人工会话投影之前核验所有原生 assistant 记录的明确正常停止原因（Pi stop / Claude end_turn），缺失、null、截断、错误或未知原因均拒绝。稳定的 JSONL 不能证明 turn 完整。原生末条会话消息与投影末条必须是同一 assistant，拒绝仅用户输入、末尾用户输入或投影丢弃的空/纯思考 assistant，材料读回也要求 assistant 末条，PG 负例不得追加成功封存审计。

观察和清理审计必须成功。旧 Attempt 与 agent_run 均保持 never，且必须精确核对 sandbox 归属。未观察到工具活动不能证明业务幂等。私有字节随 Job evidence 生命周期保存，只有完整封存才追加 audit。

恢复材料读取端本身必须重核同 owner confirmed cleanup、精确结算、旧 grant/lease 消失与 active Canvas；首批仅允许 progress 事件、原 provision/结清 gateway 效果及有匹配账本的已结清用量，不把已结算业务效果视为幂等。私有材料逐文件重验（拒绝硬链接、同一文件描述符有界读取）、再次投影受限会话；共享目的端恢复 primitive 在 Linux 回归实际写入文件并核验模式。

隔离 PG 使用实际 lifecycle 终态和清理写入（受控宿主 IO）验证封存与清理失败/成功，不代表生产续做；消费及合法新执行仍未交付。封存及清理后材料读回均需原 Dispatcher provision 精确归属、restricted 网络和 sandbox 结算；Gateway 结算来源、用量和响应/未启动形状一致且累计计数有效。矛盾 unknown、其它 provision 或孤立用量不得形成断点，仍不授予历史效果重放。

断点内存 materializer 复用封存端完整 manifest schema、路径和容量限制，逐文件及会话原始字节重验摘要，拒绝文件/目录前缀冲突并独立持有字节；接真实 PG 封存/清理后材料正例和篡改负例。它不读取新 owner、写入沙箱、消费授权或启动 CLI，仍无自动派发。

## DSH/Pi 解码契约（#389）

「解码」不是一件事。下列三类契约分开，互不替代；#320 / #321 已关，不能当作完整解码已实现或必须重做的证据。#390 已把 DSH YAML/Gateway/Cordis 归到 `dsh-pi-ai.ts` + adapter；本文件只记录解码范围，不另写第二份解析器。

| 契约 | 输入 | 输出 | 家 | 钉死版本 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 请求兼容投影 | 平台 system prompt | 进入上游 `input[0]` 的 pi-compatible 首帧 | `dsh-request-frame.ts` | DSH `0.2.1-rc.2` | **已完整**。证据：`projectDshSystemPrompt` + `runtime-adapters.test.ts`「DSH request frame」 |
| 运行事件解码 | CLI 结构化 stdout（Pi RPC JSONL / DSH JSON-RPC） | 宿主归一化事件（`assistant` / `user` / `result` / `unknown_runtime` / `agent_settled`） | `runtime-adapters.ts` `decodePi` / `decodeDsh` | Pi `1.4.0` · DSH `0.2.1-rc.2` | **产品字段已齐**。错误、未知帧、独立 `tool/call` / `tool/result` 均保留可诊断结果 |
| Session 归档 / 查看器 | 沙箱内本次 session artifact | 时间线 / usage / 工具统计 / 原始下载 | `cli-session-adapters.ts` + `apps/web/src/session-viewer/` | 同上 | **已完整**。归档失败显式 `captureError`；查看器 `skipped` + `other` 诊断未知/损坏行；「下载原始文件」不改写字节 |

产品必需字段与真实缺口（只填缺口，已齐层不重写）：

| 字段 | 运行解码 Pi | 运行解码 DSH | Session 查看器 Pi | Session 查看器 DSH |
| --- | --- | --- | --- | --- |
| 文本 / 增量 | `message_update` text_delta · **已齐** | `assistant/chunk` text-delta · **已齐** | persisted `message` / RPC · **已齐** | `user/message` `assistant/message` `assistant/chunk` · **已齐** |
| 思考 | thinking/reasoning_delta · **已齐** | reasoning-delta · **已齐** | thinking/reasoning 块 · **已齐** | `reasoning` 块 · **已齐** |
| 工具调用 / 结果 | `tool_execution_*` · **已齐** | 消息内 `tool-call`/`tool-result`，以及独立 `tool/call`/`tool/result` · **#389 补独立事件** | toolCall / tool_execution_* · **已齐** | 独立 `tool/call` + 消息内嵌去重 · **已齐** |
| 错误 | `error` / `extension_error` 抽内层 JSON · **#320 已齐** | JSON-RPC error + `turn/end` · **#320/#321 已齐** | `error` 行进 `other`，不丢后续行 · **已齐** | `turn/end` 进 system/`other` · **已齐** |
| usage | 运行流不记账；Gateway ledger 才是用量真相 · **不做第二套** | 同左 · **不做第二套** | persisted usage · **已齐** | message usage · **已齐** |
| Session 身份 | `get_state` → `sessionId`/`sessionFile` · **已齐** | 同进程固定 `session-${context_id}`；跨进程持久 resume 明确拒绝 · **已齐** | session 行 · **已齐** | v4 session 行 · **已齐**；旧 v0–v3 只读 |
| 未知 / 损坏帧 | 未知类型 `unknown_runtime`；非法 JSONL fail closed · **已齐** | 未知 method/event → `unknown_runtime`（#389 前静默丢弃）· **已齐** | `skipped` + `other` · **已齐** | `skipped` + `other` · **已齐** |

版本锁定脱敏夹具：

- 运行事件（录制时 CLI 为 Pi 1.1.0 / DSH 0.2.0-rc.2；当前钉版本已抬到 Pi 1.4.0 / DSH 0.2.1-rc.2，格式证据沿用，真机录制待重取）：
  `packages/runtime-sandbox/src/fixtures/cli-decode/pi-0.84.4.runtime.jsonl`、`dsh-0.2.0-rc.2.runtime.jsonl`
- Session 归档：`apps/web/src/session-viewer/fixtures/cli-decode/pi-0.84.4.session.jsonl`、`dsh-0.2.0-rc.2.session.jsonl`
- 历史 DSH 夹具 `dsh-0.1.1-rc.2.*` 仅用于旧归档/解码回归，不代表当前 launcher 或 live capture。

夹具覆盖文本/增量、工具调用结果、错误、usage、Session 身份、未知/损坏帧，以及伪造 `mcp__deepsonar-control__*` 工具名。普通输出或伪造 tool call **不会**变成控制语义事件；语义写入只走 Job 级 HTTP API。不承诺识别任意上游私有客户端策略。

## Claude Code 增量输出与历史归档去重

Claude 仅在满足上表固定的受治理最低版本 2.1.312 时启用增量帧。`content_block_delta` 中的 `thinking_delta` / `text_delta` 分别归一化为 `reasoning.delta` / `text.delta`。为保持兼容，仍接收后续完整 assistant 消息，但会与增量帧去重。

历史 Codex/OpenCode 会话归档中，完整 item/part 帧若重复官方推理增量，仍须去重。

## DSH 运行适配

### 配置投影与路由隔离

DSH 的厂商协议由 `packages/runtime-sandbox/src/dsh-pi-ai.ts` 和 DSH 适配器实现，负责解析官方 `settings.yaml`、拒绝密钥字段、将单一 route/profile 改写到 Job Gateway、生成兼容 pi 的 `input[0]` 帧，以及组合 Cordis。

Scheduler 管理 API 调用上述解析和投影逻辑，校验写入并冻结快照。`executor-real` 只调用 `adapter.projectRuntime`。通用 dispatcher、Hub 和 job-lifecycle 代码不得导入 DSH 传输协议 schema。DSH/Pi 解码契约（#389）由 `decodePi` / `decodeDsh`、会话适配器和 Web session-viewer 实现，不重复解析厂商 YAML。

DSH JSON-RPC stdin 由 Scheduler 独占。适配器在 `initialize` 中只发送已冻结且获准的 provider/model，提示文本和子工具均不能另选路由。上游 SDK 可针对任意 `deepseek-official` 初始化请求动态安装原生 DeepSeek 适配器，因此不得将该 stdin 作为通用 RPC 端点暴露给不可信调用方。

DSH 的首条 system 消息由适配器通过 `DSH_SYSTEM_PROMPT` 投影到 pi-compatible
`input[0]`，以兼容会按客户端身份过滤的 OpenAI-compatible Gateway；平台 system prompt
追加在身份前缀之后，`includeHarnessIdentity` / runtime context 均关闭。失败时 `turn/end`
会尽量抽出嵌套 JSON 的 `message`，避免只剩通用错误。

DSH 的 `dsh_task_mode` 不是 JSON-RPC 初始化参数：适配器在Job 启动前按冻结值物化 `deepsonar` profile，`standard` 配置 native tools，`ptc` 配置 PTC
并挂载 `@deepseek-ai/dsh-ptc-runtime-node`，使用 `run_code`。Provider YAML 按官方
`settings.yaml` 形状解析为一个 Gateway route/model，沙箱只得到短期
`DEEPSONAR_GATEWAY_TOKEN`；原生 DeepSeek routes、设置/credential discovery、plugin-manager
和遥测不进入治理 profile。Skills 只从 Scheduler 物化的 `${DSH_HOME}/skills` 根发现，仓库
不能添加 discovery root。

### 官方 CLI 与依赖闭包

官方 CLI 的 package closure 统一固定为 `@deepseek-ai/dsh@0.2.1-rc.2`，锁在
`agent-harness/dsh-runtime/package-lock.json`，镜像在 `/opt/deepsonar/dsh` 执行
`npm ci --omit=dev --ignore-scripts --no-audit --no-fund`。profile manifest 明确
`bundles: []`，`packages/runtime-sandbox/src/dsh-profile.ts` 显式列出 core/services,
Gateway LLM, bash/filesystem, skills, subagents, sessions/token-meter 和 compaction；旧
agent-spine、UI/web、settings/credential、native-provider、plugin-manager 和
`dsh-reasoning-settings` 不是运行时依赖。

安装包虽包含 dormant UI 依赖，profile 不会启动 UI
或 web server，也不读取 home-level overrides；每次 Job 都重物化 profile/home 配置。

截至 2026-10-10，选择的是官方 [`dsh-v0.2.1-rc.2`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.1-rc.2)；`0.2.1-alpha.2`（Oct 9）存在但未选。官方源码入口为
[`apps/cli`](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.1-rc.2/apps/cli)、
[`server.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/sdk/server/src/server.ts)
和 [`protocol/types.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/sdk/protocol/src/types.ts)。

此前的 `dsh-sdk-jsonrpc-demo` entrypoint 已退休；唯一 launcher 是官方 `dsh --profile`。历史纠偏：旧 `0.1.1-rc.2` 路径同样总是调用 `agents.create`，并不支持已持久 Session 的跨进程恢复；此前把它写成“恢复复用精确 session ID”是错误的历史描述。当前 adapter 已明确 `persistentSessionResume: false`，终态返回 `CONTEXT_RESUME_UNSUPPORTED`。

### DSH 异步子代理完成边界（#766）

DSH 0.2.1-rc.2 的 `subagent` 立即返回 activation，父会话首次 idle 不表示任务结束。适配器只接受已知父会话的 `subagent.started`，并记录子会话谱系；活跃子会话的 `session.status=idle` 不能释放完成门，必须收到对应父子关系的 `subagent.finished`。可继续的子会话再次 running 会重新进入活跃集合。全部子代理完成后，仍等待父会话处理回传并再次 idle，才允许执行 `mark_job_done` 完成门及最多三次催促。父会话显式错误仍立即失败；取消、超时与清理由原 Job/RuntimeHost 边界负责。

`dsh-0.2.1-rc.2.subagent-lifecycle.json` 是新版真实 SDK + governed profile + 本地 mock Gateway 的协议投影，用于 `runtime-dsh-recovery.test.ts` 回放真实 `runRealAgent`。录制命令为 `DEEPSONAR_DSH_CAPTURE=<path> node agent-harness/dsh-sdk-smoke-driver.mjs <pinned-dsh-bin>`；initial 保留子代理阶段的 session status、started/finished、assistant/user message、turn/end，移除 timestamps、stream、source 和 reasoning，归一化父子 ID 与临时 workspace 路径。followup 来自同一版本的真实 SDK 催促回合（本地 mock 不提交完成回执），不是手写协议。夹具不宣称覆盖全部模型输出或生产任务。

真实 SDK smoke 以父 idle 事件释放子响应，确定性覆盖父先 idle 的顺序，不使用固定 sleep；验证 child finished、子结果内容、父收到结果并再次 idle 后才 shutdown。旧版本夹具保留历史格式证据，新运行时子代理结算只使用上述新版夹具。

### DSH 模型空响应诊断（#1521）

DSH 按模型步骤记录正文、思考和结构化工具调用。父会话正常结束时，如果只含思考或没有输出，且完成回执尚未获接纳，宿主记录 `runtime.diagnostic`，以 `DSH_MODEL_RESPONSE_WITHOUT_OUTPUT` 结束并停止催交。锁定的 DSH 0.2.2-rc.1 会把无内容的正常 `stop` 写成 `turn/end` 的 `reason.error.code=EMPTY_RESPONSE`。适配器在当前模型步骤确实无内容时沿用同一诊断。其他 SDK 错误、取消和 `max-tokens` 保留原分类。

工具结果保留同一步的调用记录。排队输入保留旧轮的输出和错误。只有实际的 `turn/start` 或 `step/start` 才重置对应状态。完成回执和子会话仍按原规则结算。行为验证见 [runner 回归](../packages/runtime-sandbox/src/runtime-dsh-recovery.test.ts)和[锁定 SDK 回归](../agent-harness/dsh-request-budget-cli.mjs)。

## Pi Coding Agent RPC（#140）

Pi 的启动命令由适配器固定为 `pi --mode rpc --no-approve --no-extensions`，使用
隔离 HOME `/workspace/.deepsonar-home` 下默认的 `.pi/agent/sessions/<cwd>/` 会话布局；
不覆盖 `--session-dir`，避免 Pi 1.4.0 返回的会话路径与实际写入路径不一致而在恢复时新建会话。
每次启动或重启均先发送带请求 ID 的 `get_state`，取得并校验 `sessionId` 与精确
`sessionFile` 后才允许输入；恢复时两者必须与已绑定身份一致。

初始提示、运行中增量消息和完成门 nudge 统一发送 `prompt` 加
`streamingBehavior: "steer"`：由 Pi 原子地决定在空闲时启动新回合，或在运行时排队，
不依赖宿主观测状态发送裸 `steer` / `follow_up`。驱动串行写入、匹配响应 ID 和 command，
成功响应的 `disposition` 必须为 `started` 或 `queued`；ACK 与新回合 `agent_start`
均有 10 秒等待上限，未确认输入不会自动重放。新回合清空前一回合的临时失败/输出状态；
输入 ACK 未返回时，不把并发到达的 `agent_settled` 当成可关闭输入或追加 nudge 的边界。

每个输入块都交给同一个持久 `TextDecoder`，再按 LF 分帧；CRLF 会去掉回车，
U+2028/U+2029 仍保留为数据。
半帧、非法 UTF-8、空行、超过硬上限的行和未知事件均 fail closed，`finish()` 会显式拒绝尾部残帧。

### Pi 配置、凭据与扩展

Pi 不物化 MCP 配置，也不调用 `pi.registerTool`。平台静态 `deepsonar-control` Skill 固定物化到
`~/.pi/agent/skills/deepsonar-control/SKILL.md`，引导调用
`GET $DEEPSONAR_API_BASE_URL/agent/capabilities_list`；返回的每个获准 operation 直接携带输入 JSON Schema，后续请求由短期 Job token 和
冻结 operation allowlist 再次鉴权。

Provider 配置物化为 `.pi/agent/models.json` 与
`.pi/agent/auth.json`。`--model` 使用 Provider 目录中的模型 `id`（例如 `grok-4.6`），
不是 DeepSonar 默认路由前缀 `deepsonar/<id>`；adapter 会把已冻结的 `provider/model`
映射为 `--provider <route> --model <id>`。

裸 id 若落在 Pi 内置多 provider
目录中，必须带上冻结的已认证路由（通常是 Gateway `deepsonar`），否则 Pi 会报
ambiguous。若账号声明的模型 ID 本身含 `/`（例如 `vendor/model-a`），快照的
`model` 与 `upstream_model` 保留完整 ID；已认证路由独立冻结到 `pi_provider`。
只有经过账号目录解析确认的路由前缀才会移除。

模型请求统一改写到 Gateway，
长期密钥不进入 snapshot、workspace、运行清单或 evidence。空 content / 零 usage 视为协议错误。

项目 `.pi` 目录不会自动加载。`--no-extensions` 始终保留。Pi 扩展由 Hub 角色能力组合提案
`pi_extension_ids`（#690；不再是 `RoleConfig.pi_extensions`），只接受
`packages/shared-types` 注册表中的已注册扩展 id（当前 pilot：`pi-web-access`）；Job
创建时 Scheduler 校验 trust/CLI/镜像兼容并把 selector/digest 冻结进快照。

Executor 把平台生成的 stub 写到
`/workspace/.deepsonar-home/.pi/agent/extensions/<id>.ts`，适配器仅对此外前缀追加 `-e`。
未注册 id、用户上传的扩展源码、以及镜像目录外的 `-e` 路径一律拒绝。出网扩展服从任务
`allow_egress`；本路径不向快照或工作区写入长期密钥。已注册扩展预置到兼容镜像的
`/opt/deepsonar/pi-extensions/node_modules/`（pilot `pi-web-access` 只进 audit / kali-minimal，
不进 size-gated 的 base），与 `@earendil-works/pi-coding-agent@1.4.0` 一样按 version + integrity 校验。

### Pi 模型预算与 length（#958）

选定模型的 `contextWindow/maxTokens` 从创建期冻结预算物化，显式配置优先于目录声明，未知 CLI 默认不伪造。assistant `stopReason=length` 保留 text/tool/thinking-only 形状，不走通用完成 nudge；同一精确 Session 内按原生命周期与预算作有界恢复。诊断 `get_state` 不重发 bootstrap，手动 `compact` 不改变模型或压缩设置；空摘要和 start/end 不证明进展，也不发布缺身份/digest 的压缩成功事件。已接受完成正常结算，accepted human/cancel/timeout/未知效果停止新增请求；真实进程/Provider 错误来源不被覆盖。详见[预算与恢复专题](PI_MODEL_BUDGET_RECOVERY.md)及其 Actions 入口。

### Pi 单次模型失败与内部重试边界（#1072 / #1545）

Pi 的模型消息失败与整个 RPC 执行结束是两个边界。`message_update` 中结构化 assistant 错误和 `message_end(stopReason=error)` 只保留当前模型消息失败，等待同一进程的重试结果和 `agent_settled`，不能据此关闭 stdin 或提前返回执行失败。原生重试只回滚失败消息贡献的文本，保留此前已完成消息的合法输出；文本与思考去重按消息隔离，空响应判定只使用当前消息，不能因历史成功文本非空而放行。

**Pi 回复流中断（#1684、#1695）**。Pi 原生重试生命周期结束后，若仍以 SSE JSON 解析失败结算，宿主记录 `PI_RESPONSE_STREAM_INTERRUPTED` 并按失败收口。既有工具结果、网关效果与用量记录各自保留，诊断本身不能证明上游请求完成、未执行或未计费。即使原会话仍存在、预算充足，也不追加模型轮次、不提示重发、不重放工具。正常的长度截断和只输出思考内容的处理规则独立。

当正常 `stop` 且未接纳完成时，若本轮响应形状为 `thinking_only`（例如模型把原始工具调用标签写进 `thinking` 块而未产生结构化工具调用或正文，#1545），非只读运行在复用 `completionGate` 与 `recoveryGuard`（校验 `waiting_human` / `completion_accepted` / `cancelled` / `timeout` / `budget_exhausted` / `unknown_external_effect` / 身份与租约，缺省守卫 fail-closed）通过后，允许在同一 Session 内发送短纠偏提示（连续上限 2 次、单次运行总上限 6 次，记录 `PI_THINKING_ONLY_RECOVERY_SENT` 诊断）。正常输出回合重置连续计数；平台不解析或代执行 `thinking` 块中的私有 XML 标签，不扩容预算，不改写原始 Session/Evidence，也不重放未知外部效果，且不覆盖未解决的 `piPendingMessageError`。当纠偏次数耗尽、守卫拒绝、只读会话、或响应形状为 `empty`（保持零重试）时，以 `PI_MODEL_RESPONSE_WITHOUT_OUTPUT` 结束，记录响应形状与纠偏次数并停止催交；DSH 的 `DSH_MODEL_RESPONSE_WITHOUT_OUTPUT` 保持零重试（另行评估）。新 RPC turn 清除消息基线；原始 Session/Evidence 不改写。后续成功 assistant 消息才能清除待判定错误；仅 `auto_retry_end(success=true)`、`context_edit` 删除失败消息或新请求已发出都不能证明恢复成功。

`agent_settled` 时仍有待判定错误则失败；重试耗尽、aborted、RPC/扩展错误以及进程非零退出或传输中断继续失败，后续模型成功不能清除独立进程/协议错误。恢复后的运行仍经过原完成门，只有 Scheduler 接受的 durable receipt 决定业务完成；原 Session/Attempt、累计预算、lease/deadline 与未知效果边界不变。本修复不新增模型请求、持久会话重启或 Job 自动重跑，也不将裸 `terminated` 认定为无条件可重试错误。

现场 Job `c76115f3-3d90-4c11-a56a-f2efe2b82a73` 的原始会话记录 `terminated`，随后可见新的模型请求，宿主却在该请求返回前结束执行；单次消息被提前终态化的适配缺陷已定位。镜像内 Pi 1.4.0 使用 Undici；其响应体异常终止产生 `TypeError("terminated", { cause })`，但 Pi-AI provider 错误转换只保留 message/status/body，丢弃嵌套 cause/code。故已保存记录无法区分本次 body 空闲超时与 socket 断链，不能把约 595 秒当作特定超时的证明。HTTP 200 收尾和历史用量结算均不证明响应完整交付。回归覆盖实际 runner 的 decode/driver/map 路径、stdin 保持及成功/失败与完成门；未重跑现场 Job、未做生产部署。

### Pi 请求失败诊断与分类（#1083）

请求包装层的诊断必须区分 allowance、SDK 调用与 no-start 见证查询，不把所有未知异常只投影成 `PI_MAIN_BUDGET_REQUEST_FAILED`。仅保留有界允许名单化的错误类型、传输 code、HTTP status 与 cause 线索；任意异常原文、Provider 正文、URL、凭据与堆栈不进入错误消息。取消、权限/身份与预算拒绝继续停止，异常文案不能伪造私有宿主完成信号。

生成用的 `pi-main-request-budget.ts` 保持自包含，以供现有 DSH installer 与 OM 边界加载器直接转换为 `data:` 模块；OM 内容守卫继续严格绑定该源码的当前摘要，改动源码时同步摘要并保留正负回归。

错误类别用于诊断，不等于恢复许可。Pi 模型请求继续只在原存活 Job/Attempt/Session、原有界许可及内核持久 `not_started/gateway_transient` 见证下恢复；partial/unknown、缺少见证与取消不重放。请求包装错误不能因重新识别为 timeout/network 而转入通用 CLI 进程重启。共享 DSH reader 的错误与完成身份须同步核对。生成扩展、runner 与共享 reader 回归接 `pnpm ci:unit:runtime-sandbox`；真实锁版本 SDK 接 `pnpm ci:integration:request-budget-sdk`。现场原失败的底层原因和真实模型恢复效果仍未知；没有重跑历史 Job。

### Pi 1.6.0 的消息起始事件（#1141）

Pi 1.6.0 对 `assistant` / `user` / `toolResult` 都发顶层 `message_start`（`core/agent-session.js`
按角色分别处理，`modes/json-event.js` 原样透传）。`decodePi` 只用 assistant 起始打开消息输出基线，
其它角色按已知会话边界返回空；工具结果仍由 `tool_execution_end` 产生宿主事件。

该缺口此前被兜成 `unknown_runtime`，随后由 reporter 以**原始** Pi 行的 `type` 记成
`unrecognized_stream_type`，于是升级后每个 Job 的每条 user/toolResult 消息都会刷告警
（现场 337 次/12h，`chars=13`、`hash=b25782c0643f9ee7` 即 `SHA256("message_start")[:16]`）。

诊断仍只输出 `hash`（先脱敏再哈希）与 `chars`，不回显原始 type：这是 #1038 的有界摘要契约，
`runtime-pi-recovery.test.ts` 明确禁止把原始类型名带进告警。定位流程是拿 `chars` 与 16 位哈希
对 `PI_RPC_EVENT_TYPES` / Claude stream 名单做离线匹配，再补解码分支。

### Pi 大输出与证据（#765）

Job 创建时冻结 Pi 传输配置；启动和恢复都在沙箱内用[发送进程](../packages/runtime-sandbox/src/pi-rpc-chunking.ts)包装固定 CLI，显式关闭时直接启动 Pi。分片前后只传输原始事件字节，不改模型请求或工具结果。
宿主按 LF 逐帧累计字节，惰性消费每帧。帧解析器与重组器分别限额，片长计入 base64 与包装开销。重组后重新校验 UTF-8、JSON 和事件白名单；嵌套分片、缺片和异常片均拒绝。具体配置见 [Pi RPC 专题](PI_RPC_PAYLOAD_LIMITS.md#1-帧层上限与分片)。
单次 SDK chunk 再大也只按 16Ki 字符/字节切片扫描。SDK 输入、重组、JSON 解析和保存会占用额外内存，硬上限不是进程 RSS 承诺。
不根据前缀、正则或嵌套 `type` 猜类型，不丢弃合法控制事件。
超出单事件上限时，仅对[整帧核验一致的重复尾帧](PI_RPC_PAYLOAD_LIMITS.md#重复尾帧2198)省去 `agent_end.messages`，不重复归档。它不能代替 `agent_settled` 或完成回执。

超过 1MiB 且在硬上限内的完整帧先通过 JSON/事件类型校验，保存完整**脱敏后的 JSON 事件**到
`/workspace/.deepsonar-rpc-output/pi-rpc-<run UUID>-<sequence>.json`，同时在 Scheduler 写入
`attempts/<attempt>/runtime/` evidence 文件及持久 manifest 索引，成功后才向适配器交付预览投影。

#990 的 `$piArchive` 根关联覆盖全部大事件预览，包括文本/数组截断，`$piRef` 叶子路径也指向该持久 evidence。
`text/delta/output/result/error/errorMessage/message` 字符串各保留至 4096 字节完整码点边界并加截断提示；
身份、响应 ID、command、stopReason、isError、toolCallId 及对象/数组结构保持。

投影仍超内联上限时只引用超长叶子、不改变控制字段与容器类型；深度超限或仍无法压入上限则明确失败，不以省略结构绕过控制校验。具体阈值见 [Pi RPC 专题](PI_RPC_PAYLOAD_LIMITS.md)。
小于等于 1MiB 的帧保持既有行为。这里不改变 Pi 内部或模型上下文；模型原有工具输出仍由 Pi 处理。

捕获侧运行预算及 Scheduler Attempt 累计预算以各自保存实现为准，workspace 与 evidence 各一份；Scheduler 从持久 manifest 恢复同一 Attempt 已用额度，新 writer 不重置额度，不覆盖已保存文件。
诊断包含 `truncated: true`、`original_bytes`（原始帧，不含 CRLF）、`retained_bytes`、
`sha256`、`hash_scope: redacted_json`、`path`、`evidence_path`、`capture_complete: true`。

hash 对应实际存储的完整脱敏 JSON，不是原始秘密或 UTF-8 预览。诊断不包含原始内容。
workspace 文件可用现有 shell/read 工具按字节/行读取；evidence 文件在索引确认后即可通过现有 Session artifact 列表/下载及 #990 完整值回读访问，不必等待运行结束。Management 回读校验 Job/Attempt/manifest、源 SHA/字节、RFC 6901 Pointer，保持 `tasks:read` / 项目 scope，源 hash 与 OM 脱敏后返回值 hash 分开报告；契约和未交付范围见 [Pi RPC 专题](PI_RPC_PAYLOAD_LIMITS.md#3-持久归档回读990-切片)。

写盘必须 await，形成输出消费背压；每次 workspace/evidence 写入分别有 15 秒超时，期间暂停 Provider ACK/start 计时。超时不声称底层 I/O 已取消，迟到写入不能再发布捕获完成。无法归档、超额、损坏或超硬上限均发出 `capture_complete: false` 并失败，
即使之前出现过结算也不能掩盖捕获失败。超限帧不声称拥有完整 hash/字节数。
工程验收不要求生产重跑。真实 Pi CLI 80 MiB 链路、质量和资源实测没有交付，不能由单元/替身测试替代。

`agent_end`、进程退出和普通响应都不能宣告成功，只有 `agent_settled` 提供 Agent 侧静止
信号；Scheduler 仍要求已授权的 `mark_job_done` 通过完成门。临时网络错误在同一沙箱内最多
按原会话恢复三次，恢复必须使用 `get_state` 返回并经过路径校验的精确 `sessionFile`。

`agent-harness/test-pi-rpc.mjs` 使用确定性 mock provider 驱动真实 Pi 进程，覆盖首次回合、
空闲 nudge、无效 RPC、SIGKILL 后精确会话恢复及恢复后的回合；同时确认显式扩展生命周期
与项目 `.pi` 扩展禁止自动加载。可用 `DEEPSONAR_PI_BINARY` 指定本地 Pi 1.4.0 二进制运行，
未指定时使用官方镜像。2026-10-10 已通过本地真实 CLI 路径；这不代替容器构建、镜像体积、
沙箱网络隔离或真实厂商模型 E2E。

### 工具轮次间的自动压缩中断（#1686、#1695）

Pi 的普通摘要或回合前缀摘要流损坏时，宿主记录 `PI_AUTO_COMPACTION_STREAM_INTERRUPTED`，关闭消息接收并请求停止进程，不等待下一轮或再发指令。迟到的回复和工具帧不能将中断改判为成功。停止请求仅表示宿主采取的动作，进程是否退出和沙箱是否清理由独立回执判定。

任务详情使用已有压缩失败分类。网关的末次请求观测与客户端压缩错误分开记录，即使看到后续请求也不能据此推断原请求已结算。运行时诊断中执行与用量均标为未知，不代替网关账本。

## New adapter onboarding checklist

新 CLI 注册或准入前，必须声明并测试上下文自动压缩能力：

1. 声明 `contextCompaction: true`，写明上游或适配器的具体策略，包括默认值和显式覆盖方式。
2. 用适配器测试验证自动压缩行为，确认不会注入 Provider 不支持的参数或环境变量。
3. 如果上游 CLI 不支持自动压缩，适配器必须通过有界摘要交接到新会话，并声明 `bounded-session-summary` 策略。
4. 必须接入跨 CLI 平台统一单条 Shell 命令超时 `AdapterStartContext.shellCommandTimeoutSec`（通过原生配置、受治理插件或工具钩子对单条 bash/shell 命令注入默认超时并封顶），并补齐 `packages/runtime-sandbox/src/runtime-adapters.test.ts` 的跨 CLI 契约覆盖，防止单条挂死命令耗尽 1 小时 Reaper `in-flight tool` 预算。
5. 声明、测试和必要的有界会话交接与 Shell 命令超时接线全部完成前，不得准入。

### Session 归档 + Web 查看器（必做，勿只接运行时）

新增或升级 Agent CLI 时，**运行时适配器 ≠ Session 可观测性已完成**。Job 详情
`Session` 页依赖两层独立实现；缺一则前端只能空态或「原始」里看不懂的 dump：

| 层 | 位置 | 职责 |
| --- | --- | --- |
| **Session 归档** | `packages/runtime-sandbox/src/cli-session-adapters.ts`（`SupportedAgentCli` + `CLI_SESSION_ADAPTERS`） | 按 CLI 发现/导出原始 session（JSONL / vendor export），写入 Job evidence；`sessionCapture: true` 才启用 |
| **Session 查看器** | `apps/web/src/session-viewer/`（`parseAgentSession.ts` 当前三类；`legacy-session/` leftover Codex/OpenCode；`SessionViewer.tsx`） | 客户端解析归档文本 → 时间线 / 用量（归档 usage + Gateway 账本） / 工具统计 / 原始；可切换 `main` / `subagent` 归档；**保留下载所选原始文件** |

当前三类 CLI 的归档边界如下；它们是独立格式，不承诺共用 schema。历史 `codex` / `open-code` 归档仍由 Web 查看器只读解析，不再作为新 Job 的运行时 adapter。

| CLI | 归档来源/格式 | 明确边界 |
| --- | --- | --- |
| `claude-code` | 本次沙箱 `HOME/.claude/projects` 下匹配 `sessionId` 的 JSONL（含主会话与 `subagents`） | 发现/读取错误或累计超过 32 MiB 时显式 `captureError` |
| `pi` | runtime 返回且位于 `/workspace/.deepsonar-home/.pi/agent/` 的受治理 `sessionFile` JSONL | 缺失/路径越界/读取错误或超过 32 MiB 时显式 `captureError` |
| `dsh` | 当前运行时只发现 `/workspace/.deepsonar-home/.dsh/sessions/<project>/<sessionId>/session.v4.jsonl`；历史 v0–v3 由 Web 查看器读取 | 非法或多项目匹配、发现/读取错误或累计超过 32 MiB 时显式 `captureError`；live capture 不回退旧代 |
| leftover `codex`（retired） | 历史 `CODEX_HOME/sessions` rollout JSONL | 只读归档；新 RoleConfig/Job 拒绝 |
| leftover `open-code`（retired） | 历史 `opencode export` vendor export | 只读归档；新 RoleConfig/Job 拒绝 |

查看器为每种 CLI 分别归一化消息、reasoning、tool call/result、usage；仅当对应 CLI 的归档实际持久化了 DeepSonar 注入文本时，才生成 `broadcast` 条目。归档内 malformed 行不伪造结构，保留 `skipped` 计数；原始归档始终可下载。

画布上的广播徽标与连线是 `canvas_broadcasts` 投递账本的派生视觉 overlay，不写入 `canvas_nodes` / `canvas_edges`；Session 页的 `broadcast` 则来自 CLI 实际持久化的注入文本，只作为账本旁证，也不是读取或 ACK 回执。`injected` 只表示 Scheduler/adapter 已成功把文本写入 Agent session 输入。当前三类 CLI 中声明 `incrementalMessages` 的才会订阅运行时广播。

接入新 CLI 的强制清单（与 compaction 并列 fail-closed 心智）：

1. **扩展 `SupportedAgentCli`**，并实现 `AgentCliSessionAdapter.exportSession`：只依赖本次运行的 session identity（及 Pi 的受治理 `sessionFile`），禁止扫共享 DB / latest / 跨 Job 路径；malformed identity/path、超大体积与导出/读取错误显式 fail closed（见现有 Claude/Pi/DSH 适配器）。

2. **runtime adapter** 声明 `sessionCapture: true`，并保证流里能捕获稳定 `sessionId`（Pi 还要 `sessionFile`），否则归档永远空。

3. **扩展 Web 解析**：在 `parseAgentSession.ts` 增加该 CLI 的行/文档解析（或 `cli` hint 下的专用路径），更新 `normalizeSessionCli` / `sessionCliLabel`，并补 `parseAgentSession.test.ts` 样例（至少：用户消息、助手、一次 tool_call + tool_result、Token 若可得）。历史 Codex/OpenCode 只改 `legacy-session/`，不回到热路径。

4. **不要假设**「Codex 目录结构」或「Claude JSONL」可复用；每种 CLI 的 on-disk / export 形态单独适配。参考外部 [agent-session-viewer](https://github.com/cuteribs/agent-session-viewer) 仅作 UX/格式灵感，**不 vendor 整站**。

5. **验收**：真实或 fixture 归档经 `GET /jobs/:id/evidence/session` 可读；有 subagent 时 `artifacts` 可切换且 `?path=` 能读到对应文件；Job 详情 Session 标签出现时间线/统计；「下载原始文件」仍指向未改写的所选归档字节；解析失败时仍可看「原始」与下载。

6. 若暂不支持归档：显式保持 `sessionCapture: false`，并在 UI/空态文案中可区分「未实现」与「运行失败」；**禁止**半吊子路径猜测冒充归档。

当前运行时注册表对齐 `claude-code`、`pi`、`dsh`。历史 `codex` / `open-code` 仅保留查看器只读解析。后续每加一个 adapter，**同步 PR 应包含 session adapter + parseAgentSession + 测试**，不要拆成「先跑起来以后再做 Session」。

## Verification

契约测试覆盖注册表准入、能力和镜像拒绝、Claude/Pi/DSH 生命周期归一化、历史 Codex/OpenCode 会话归档读取、工具完成、stdin 行为、DSH Cordis 字段结构和有界 stderr 证据。

即使复用不可变的 `src-*` 镜像，基础镜像 CI 也始终运行官方 DSH SDK profile 冒烟测试。Docker 使用 `--network none`。容器内仅监听回环地址的模拟 Gateway 验证原生 bash、PTC、原生子代理的路由、token 和推理配置继承、同进程 follow-up、v4 持久化、拒绝跨进程恢复和有界关闭。测试不使用真实模型端点或凭据。

CI 失败注释最多保留冒烟测试 stderr 的最后 8 KiB。运行时 CLI 的 stderr 单独处理：精确脱敏密钥后，按 `runtime.stderr` 分块写入归一化证据，总上限为 1 MiB，截断时明确记录。Job 错误只保留简短的尾部摘要。

[Pi 分片发送错误](PI_RPC_PAYLOAD_LIMITS.md#发送侧与冻结依据)的判定独立于证据留存和尾部摘要。恢复进程重新识别错误标记，不继承上一进程的错误码或半行；脱敏证据预算仍由全程共享。

完整模型回合的 OpenSandbox 厂商端到端测试（E2E）仍需对应的 Provider 凭据。凭据不可用必须与适配器或解析器失败分开报告。模拟 LLM 不能替代该验证。

### DSH 冒烟测试与体积测量

运行时 smoke：本地 `agent-harness/dsh-sdk-smoke-driver.mjs` 已用官方 package 验证 native bash、PTC `run_code`、原生子代理的 Gateway/model/reasoning 继承、Gateway token、同进程 follow-up、v4 capture、跨进程 resume 拒绝和 shutdown；`agent-harness/dsh-cordis-smoke-config.mjs` 是 profile smoke helper，`agent-harness/check-dsh-runtime.mjs`、`agent-harness/test-dsh-cordis.mjs` 与 `packages/runtime-sandbox/src/runtime-adapters.test.ts` 验证 lock/profile/Docker 与 adapter 契约。

该次本地验证无法使用 Docker。容器启动与既有镜像体积预算仍由 CI gate 校验。本地仅测得 npm 依赖闭包解包后约 505 MiB，gzip 压缩后约 139 MiB。这两个数值均不代表镜像体积。完整厂商端到端验证仍需要对应 Provider 凭据。

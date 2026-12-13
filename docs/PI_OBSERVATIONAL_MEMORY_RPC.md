<a name="governed-pi-observational-memory-rpc-boundary"></a>

# 受治理的 Pi 观测记忆（Observational Memory）RPC 边界

> 状态：[#831 主线 Actions 验收记录](<TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)仅对应 `fdb55a01` 约定的工程范围。下文分别保留本地标准版 Pi/OM RPC、生产启动守卫独立检查和定向回归的历史证据。后续修复的 SHA 和正式发布镜像须单独验证。
> 同步日期：2026-12-13

Pi（#1069 起，当前固定 1.10.0）集成了锁定版本的 `pi-observational-memory@3.1.4` 源码。观察记忆（OM）只提供会话上下文，不是 DeepSonar 事实（Fact）或独立评估（Evaluation），也不授予提交语义控制事件的权限。

<a name="873-当前修复与待执行验收"></a>

## #873 修复与验收范围

[生产 Gateway](../apps/scheduler/src/gateway.ts) 将宿主安全检查失败的结构化信息保留在 SDK 实际收到的 `error.message` 中。[真实 RPC 夹具](../agent-harness/fixtures/pi-om-real-rpc.mjs)直接使用生产响应载体，不再自行补写缺失的 `message`。

`PI_RPC_SCENARIOS` 统一维护全部场景，包括准入（admission）数据库冲突、待结算（pending）和普通 Provider 503。安全降级必须产生真实的原生摘要；硬失败不得产生回退状态。验证范围还包括已安装的标准版 Pi/OM、生产封装器和镜像身份。

这些场景已接入现有的镜像 RPC Actions 门禁。历史场景数和日志只反映当时的验证范围。最终候选仍须验证真实镜像并执行完整的 Actions 检查，草稿阶段的构建、类型检查和按路径映射的单元测试不能替代这些检查。准入、传输和未知效果的边界见 [Gateway 专题](PI_OBSERVATIONAL_MEMORY_GATEWAY.md#admission-数据库冲突与-sdk-消息871873)。

<a name="canonical-entry-and-frozen-configuration"></a>

## 标准入口与冻结配置

Scheduler 的配置字面量加载器从以下文件调用 `createGovernedObservationalMemoryExtension(frozenConfig)`：

```text
/opt/deepsonar/pi-extensions/deepsonar-observational-memory.ts
```

封装器直接调用已发布包的实际入口，不重新实现记忆功能：

```text
/opt/deepsonar/pi-extensions/node_modules/pi-observational-memory/src/index.ts
```

封装器校验冻结的 `deepsonar.pi-observational-memory/v1` 身份、npm 完整性、提供方和模型、思考设置（thinking）、阈值及不可变标志。后台工作单元（worker）只能通过 `__deepsonar_observational_memory` 路由使用冻结的模型 ID。原始提供方和模型字段仅作审计元数据。上游计算压缩比例时仍可使用主会话的模型上下文。Pi 启动时使用 `--no-extensions`，并显式指定受治理的加载器。

新 Job 准入时，Scheduler 对照选定的镜像目录条目，检查镜像版本是否满足 OM 扩展的专属要求，见 [`pi-extensions.ts`](../apps/scheduler/src/pi-extensions.ts)。镜像元数据缺失、格式错误或版本过旧时，一律拒绝准入。

运行时在启动或恢复 Pi RPC 之前、发送首条提示之前，还会检查已安装的标准包、入口和封装器，见 [`pi-memory-image-guard.ts`](../packages/runtime-sandbox/src/pi-memory-image-guard.ts) 和 [`runtime-adapters.ts`](../packages/runtime-sandbox/src/runtime-adapters.ts)。生产启动守卫的历史 Docker 检查覆盖内容齐全和内容缺失两类情况。适配器回归验证守卫失败时不会启动 `runAsync` 或 RPC。

封装器为每个 Pi 进程创建私有设置目录和项目根目录。执行上游回调的同步部分时，封装器将 `PI_CODING_AGENT_DIR` 指向私有设置目录，并移除 `PI_OBSERVATIONAL_MEMORY_PASSIVE`。在执行任何 `await` 之前，封装器会恢复这两个环境变量的原始状态。

OM 看到的是私有配置工作目录（cwd）。Pi 和其他扩展保留原有环境及会话路径。OM 解析配置时不使用用户主目录设置、项目设置或被动模式环境变量覆盖值。

每次调用生命周期回调或工具时，封装器都检查私有设置的字节内容、冻结的模型路由、绑定的会话 ID 和文件，以及持续生效的失败状态。设置发生偏移时拒绝执行。切换或派生会话的操作会被取消。

新进程重新校验同一份 Job 快照，并从原来的 Pi 会话文件恢复，不会根据可变的当前设置重新解析 OM 配置。Job 归属和持久化额度仍由 Scheduler 与 Gateway 管理。

预算有限时，必须明确为主会话和后台任务分别分配正数额度，二者之和不得超过冻结的总额。封装器不按比例推算额度，也不隐式预留额度。未指定预算时沿用平台默认值，即不限额。

<a name="background-errors-and-settlement"></a>

## 后台错误与结算

OM 3.1.4 在后台记忆整合任务内部捕获错误。仅在生命周期回调外层使用 `try/catch`，无法保证硬失败生效。封装器监听真实的 worker 流事件，并跟踪标准实现 `Runtime.launchConsolidationTask` 返回的 Promise。封装器仅在同步调用回调期间临时适配该方法，调用后立即恢复。`agent_before_settle` 守卫等待这些实际任务结束，再检查持续生效的失败状态，包括上游已捕获但未向外抛出的错误。

只有以下两种响应允许按预期降级：

- 与 Gateway 规定的配额响应完全匹配。
- 结构化的 `gateway_transient` 响应带有 `effect_status=not_started`，且有明确的传输结果证明故障发生在请求发出前。

仅凭提供方返回的 5xx 或错误描述，不能证明外部效果从未开始。封装器可向外传递以下脱敏状态码：

```text
PI_OM_WORKER_QUOTA_EXHAUSTED
PI_OM_WORKER_TRANSIENT
```

发生预期内的失败后，封装器在该进程余下的生命周期内禁用 OM 对生命周期回调和压缩行为的覆盖，并发送一条通用的 `deepsonar.om.status` 自定义消息。宿主将消息投影为 `runtime.diagnostic`，标记 `fallback=native_compaction`。这条诊断既不是 Fact，也不是控制回执。进程恢复后，只有在用量已对账且 Gateway 当前额度允许时，才能再次尝试调用 worker。

权限、模型、配置、完整性或协议错误，以及流不完整和外部效果未知，均为持续生效的硬失败。其中，`workload_usage_unknown` 和 `workload_usage_pending` 必须对账。单独的 HTTP 5xx 不能证明外部效果未发生。所有 `extension_error` 都按硬失败处理，即使错误文本中含有 worker 标记也不例外。

启用 OM 后，如果宿主在标准错误流（stderr）中检测到 Pi 扩展加载器报错，就会在发送提示前拒绝启动该轮交互，即使诊断信息分散在多个进程输出块中也不例外。系统还会校验 worker 的模型、路由和响应身份。必须提供 Gateway 身份验证信息，封装器不得回退到运行环境中的提供方凭据。

<a name="output-boundaries"></a>

## 输出边界

[`shared-types/pi-observational-memory-redaction.ts`](../packages/shared-types/src/pi-observational-memory-redaction.ts) 统一定义浏览器可安全展示的字段。运行时采集、历史归档读取和 Web 查看器都导入同一套规则。Node 进程流适配器仍位于 [`runtime-sandbox/pi-observational-memory.ts`](../packages/runtime-sandbox/src/pi-observational-memory.ts)。独立 Web 镜像只使用声明的 Web 和 shared-types 构建上下文，无需复制 runtime-sandbox 源码。规则归属调整后的历史复验覆盖运行时和 Web 回归、归档读取及当时全部镜像 RPC 场景。

| 输出位置 | 移除内容 | 保留内容 |
| --- | --- | --- |
| `om.observations.recorded`、`om.reflections.recorded`、`om.observations.dropped` | 记忆正文 | 条目类型、自定义类型，以及覆盖范围、支持依据和来源的 ID 与计数 |
| `om.folded` 压缩 | 折叠摘要、观察记录和反思记录 | 压缩标识和原生压缩行为 |
| `recall` | 渲染文本及嵌套的记忆和来源内容，包括 `details.sourceEntries[].content` | 工具和调用标识、记忆 ID、状态及来源元数据 |
| 会话导出和查看器 | 同样的记忆字段，包括文本载荷内的 JSONL 中所含的字段 | 会话和归档标识、产物路径 |
| 大型 RPC 的工作区副本和证据副本 | 两份副本各自写入前均移除记忆内容 | 完整的控制标识、分帧结构及脱敏后的哈希计算范围 |
| stderr 和遥测 | 分块或格式化的 OM JSON、嵌套 JSONL 及可识别的 OM 诊断 | 禁用 OM 时的常规诊断 |

在 Pi 序列化 `recall` 输出前，封装器将每个文本字段限制为最多 16 KiB，每个数组最多 32 项，整个结果最多 128 KiB。截断后，结果标记为不完整。超限结果仍保留记忆标识，以及大小受限的来源元数据和内容投影。重复引用同一数组不会抹去来源或支持依据的 ID。渲染器收到的是再次脱敏的投影。上游 `/om:view` 的剪贴板导出功能由通用提示替代。

在 Pi 1.10.0 的 RPC 模式下，`ui.notify` 仍直接产生 `extension_ui_request`，携带 `notifyType`，发送后不等待响应。RPC 模式禁用 OM 的通知子协议。状态通过上文的常规消息 API 发送，不触发新一轮模型交互。

明确获准接收的官方 `entry_appended` 帧只向标准化遥测提供 OM 账本标识。按照 #765 的要求，遇到未知帧、无效 JSON 或 UTF-8、超大帧或截断帧时，仍一律拒绝处理。

其他扩展中名为 `recall` 的工具保持原有行为，除非结果符合 OM 已发布的 `details` 结构。不能仅凭事件名称将原生压缩归为 OM 压缩。只有冻结配置中启用了 OM 扩展，才对 stderr 按行缓冲。若不完整的诊断信息超出大小限制，则丢弃该进程相应输出流的剩余内容，到下一进程开始时重置。

<a name="hooks-owned-by-global-integration"></a>

## 由全局集成管理的接入点

新导出的 Pi 会话和大型 RPC 副本在存储前脱敏。历史归档在 `apps/scheduler/src/domains/job-control/routes.ts` 中使用相同的结构化投影。`GET /jobs/:id/evidence/session` 和 `/jobs/:id/evidence/session/download` 均调用导出的 `redactPiObservationalMemoryText` 处理 Pi 内容，且必须在**截断预览或发送下载字节之前**完成脱敏。

原始归档的身份仍以不可变的归档元数据为准。投影的字节数和 SHA 单独报告。下载响应返回 `x-deepsonar-session-projection`，以及按投影字节计算的 `Content-Digest`。授权、归档选择和文件名检查均须保留。

2026-10-31 的会话记忆集成和证据会话检查覆盖混合 CLI 头部、大型探针（canary）、不可变的源字节、路径遍历及原生引用内容。检查范围包括上述结构化 HTTP 输出，并核对原始归档身份是否保留。

主线集成负责 runtime-sandbox 单元测试入口和全局测试接入。Web 模型测试通过 `ci:unit:web-session-viewer` 接入。现有 Pi 镜像任务调用 `agent-harness/test-pi-rpc.mjs`。接入测试任务与下文记录的本地已构建镜像实测是两类独立证据。

<a name="offline-real-rpc-fixture-and-verification"></a>

## 离线真实 RPC 夹具与验证

测试框架启动锁定版本的 Pi 可执行文件、官方发布的 OM 标准源码、生产封装器和本地 HTTP Gateway。主会话凭据与后台凭据分别使用独立的回环路由。框架为每个请求记录工作负载、模型、阶段及合成用量，不注册自定义的模拟 `streamSimple` 提供方。

Docker 使用 `--network none`，监听器与 Pi 在同一容器内运行。镜像验证检查已安装包及锁文件的身份、工具清单、封装器哈希和 Pi 版本，直接导入已安装的生产封装器，不挂载替代插件或封装器。只有单独标明的宿主机测试分支会将封装器移至临时的标准包目录。该分支的结果不能作为镜像证据。

历史记录中的八个场景覆盖以下行为：

- 真实调用观察器（observer）和反思器（reflector），并通过有大小限制的工具召回超过 1 MiB 的原始来源。
- 抵御用户主目录、项目及被动模式的恶意配置覆盖，并恢复同一会话。
- 配额耗尽或派发前发生暂时性故障时，明确显示降级状态，随后由模型执行原生压缩。
- 处理权限错误、外部效果未知、协议错误和私有设置遭篡改的情况，检查禁用 OM 时的行为及标准输出（stdout）的严格分帧。

夹具加载生产环境的分帧器、解析器、脱敏器和采集辅助函数。镜像验证命令为 `node agent-harness/test-pi-rpc.mjs <built-image>`。在宿主机上运行时，可将 `DEEPSONAR_PI_BINARY` 设为已安装 Pi 的 `dist/bundle/cli.js` 路径，也可将 `DEEPSONAR_PI_OM_PACKAGE` 设为解压后的标准包路径。

### C 分片执行记录（历史）

以下记录与后续主线宿主机验证分开统计：

- 所提供的 3.1.4 标准 tarball 的 SHA-512 与冻结的完整性值一致。
- Windows 环境使用 Node 24.14.0，历史记录为 215 项定向测试通过，包括 18 项 OM 边界测试，以及运行时恢复、驱动、分帧、采集和 Web 模型测试。封装器单元测试使用替身，只验证守卫，不证明真实插件已执行。
- C 分片的历史记录显示，当时本地环境的运行时和 Web TypeScript 检查通过。单独检查封装器类型时，仅报告镜像或宿主机提供的 3 个 Pi 导入项不可用。这是当时分片的本地环境限制，不能据此断定当前仓库根目录代码仍有未解决的依赖。主线的 S3 类型检查、运行时构建及 Scheduler 和 Web 检查见下文。

### 主线宿主机核验记录（2026-10-31）

以下证据来自主线，不计入历史 C 分片的执行结果：

- 主线使用已安装的 Pi 1.4.0 和临时锁定的 npm 包 `pi-observational-memory@3.1.4` 执行了八个真实插件场景。`success` 记录 5 个主会话请求和 16 个后台请求（8 个 observer、8 个 reflector）。`quota` 和已知发生在请求前的 `transient` 均显示降级状态并回退到原生压缩。权限错误、未知外部效果和协议错误均为硬失败。场景还覆盖配置偏移和禁用 OM。完整原始日志为临时文件 `pi-real-rpc.stdout.log`，夹具为 `agent-harness/fixtures/pi-om-real-rpc.mjs`。
- 宿主机结果只证明该机上的 Pi、包和封装器组合。直接运行本地构建镜像的结果见下一节。
- `Runtime.js` 模块身份问题和 SDKHTTP 冒号及 `innerJSON` 分类问题已修复。历史记录为 22 项封装器测试通过，未请求真实模型。
- 主线记录显示，S3 类型检查、运行时构建以及 Scheduler 和 Web TypeScript 检查通过。这些结果仅证明类型检查和构建情况，不代表已验证外部 S3 存储或生产环境。后续宿主机、会话和 Gateway 结果也属于主线证据。

<a name="2026-10-31-主线程-built-image-验收"></a>

## 2026-10-31 主线程已构建镜像验收记录

本节记录主线程实际执行并提供日志的镜像验证。核验对象是 `c0b5e345` 加上验收时根工作树内尚未提交的改动（WIP），其中包括生产启动守卫和镜像测试框架。结果不能视为仅对该提交的完整验收。

使用 `deploy/Dockerfile.agent` 和 `TOOLSET=base` 构建时，退出码为 0。唯一的本地标签为 `deepsonar-base:815-main-1793451806`，Docker 镜像 ID 为 `sha256:620bcc944d102a4a0bee60a5082b112bffea655a30f4f9b7918dc1543cbc9930`。这是本地镜像 ID，不能用作已发布的 OCI 清单摘要或镜像目录摘要。原始证据位于 `C:\Users\sin\AppData\Local\Temp\deepsonar-work` 目录下的 `815-main-image-build-status.json` 和 `815-main-image-build.stderr.log`。

主线程以 `--network none --read-only` 运行镜像内已安装的 Pi 1.4.0、标准版 OM 3.1.4 和生产封装器。未挂载替代包或封装器，也未移动安装位置。封装器的 SHA-256 为 `260a7a439d692f040ca9a28fae68037009bc22c53ccb012db124278df1d34f59`。

[`pi-image-packaging.mjs`](../agent-harness/pi-image-packaging.mjs) 在启动回环 Gateway 前核对以下信息：

- 实际 `package-lock` 中的标准 URL 和 SHA-512，以及包名、版本、MIT 许可证和入口。
- 工具清单自身的哈希及封装器哈希。
- Pi 可执行文件所属包清单中的 `bin` 和 `version`。

Pi 的标准 `bin` 路径是 `dist/bundle/cli.js`。封装辅助函数已修正原先假定 `bin` 只位于包目录下一层的问题，并增加了所属清单和 `bin` 精确身份的回归检查。历史测试结果为 8/8 通过。

镜像内 RPC 日志 `815-built-image-rpc.stdout.log` 和状态文件 `815-built-image-rpc-status.json` 记录了 `rpc_exit=0`。当时八个场景的结果如下：

| 场景 | 主会话（main）请求数 | 后台（background）请求数 | 历史结果 |
| --- | --- | --- | --- |
| success | 5 | 16（8 个 observer、8 个 reflector） | 真实 worker、会话恢复、配置隔离、有界 `recall` 和严格分帧符合预期 |
| quota | 2 | 1 | 显示降级状态后执行原生压缩 |
| transient | 2 | 1 | 收到明确表明请求尚未开始的响应后显示降级状态 |
| permission | 1 | 1 | 硬失败 |
| unknown | 1 | 1 | 硬失败 |
| protocol | 1 | 1 | 硬失败 |
| config-drift | 0 | 0 | 发出请求前拒绝执行 |
| disabled | 2 | 0 | 主会话不受影响，无后台请求 |

生产启动守卫来自上文 `pi-memory-image-guard.ts` 中的 `PI_MEMORY_IMAGE_GUARD_SOURCE`，由 `runtime-adapters.ts` 在 Pi 启动或恢复前执行。主线程在同一实际镜像中以 `--network none --read-only` 运行相同的守卫 JavaScript 代码，独立于封装预检取得以下结果：

| 镜像内容 | 退出码 | 输出 |
| --- | --- | --- |
| 已安装包、入口和封装器 | 0 | `PI_OM_RUNTIME_IMAGE_READY` |
| 挂载空插件目录 | 78 | `PI_OM_RUNTIME_IMAGE_CONTENT_INVALID` |
| 挂载空封装器文件 | 78 | `PI_OM_RUNTIME_IMAGE_CONTENT_INVALID` |

日志位于同一临时证据目录，文件名为 `815-image-guard-{installed,missing-package,missing-wrapper}.*.log`。`runtime-adapters.test.ts` 的历史结果为 55 项通过、0 项跳过。测试验证守卫失败时 `runAsync` 和 RPC 均不启动，禁用 OM 的路径不受影响。这些回归结果和实际 Docker 守卫的正反例共同支撑运行时拒绝执行的结论。封装辅助函数的单元测试反例不能单独证明生产环境会拒绝执行。

新 Job 的 OM 专属版本下限取自[共享注册表](../packages/shared-types/src/pi-extensions.ts)。[快照调用方](../apps/scheduler/src/domains/role-runtime-snapshot/application.ts)选定 `runtimeImage.image_version` 后，通过 [`freezePiExtensions`](../apps/scheduler/src/pi-extensions.ts) 的第五个参数传入。元数据缺失、非法或版本过旧时拒绝准入。其他扩展和全局版本下限不变，历史快照保留冻结时的原始字节。扩展和角色快照回归的历史结果为 31 项通过。

`run-815-built-image-acceptance.ps1` 最初因旧断言预期同步抛错而中断，不能计为整套组合验证通过。主线程将断言改为检查异步拒绝后，分别重跑了适配器回归和上述实际 Docker RPC，历史记录显示两项重跑均通过。

内核对已知请求前传输故障的处理、持久化结算及防止提供方冒充的证据见 [Gateway 专题](PI_OBSERVATIONAL_MEMORY_GATEWAY.md)，不与 RPC 计数相加。

截至 2026-10-31，最终 PR 和主线 CI、发布通道及平台镜像、镜像仓库和目录的验证证据尚不完整。文首的后续 #831 工程验收不追溯认证这个含未提交改动的镜像。

本地 `base` 镜像的结果不能代表所有镜像和平台，也不改变已发布 v0.6.2 的不可变摘要。外部 S3 存储未实测。质量、价格与成本收益、容量及 SLA 均为 `unknown`。

文档映射：FR-CAP-009、FR-IMG-003、FR-JOB-009 / FR-JOB-013、NFR-SEC-003 / NFR-SEC-004、NFR-EVO-003、IR-001 / IR-002 和 CON-005 / CON-008。

## 长会话增长测量（#835 第 3 项）

`runGrowthProbe()`（`agent-harness/fixtures/pi-om-real-rpc.mjs`）复用真实镜像中的标准版 Pi/OM 和生产封装器，运行「同一会话多轮交互，进程重启后继续」的合成负载。每轮记录的是**落盘字节数**，不是客户端常驻内存（RSS）。

| 记录项 | 来源 |
| --- | --- |
| Agent 目录总字节数及各顶层条目的字节数 | `PI_CODING_AGENT_DIR`（会话账本、设置、认证信息） |
| 工作区字节数 | 场景工作区 |
| 观察器（observer）和反思器（reflector）请求数 | 模拟 Gateway 的归因路由 |
| JSONL 帧数和最大帧大小 | 生产 `parsePiJsonlRecord` 的 8MB 上限内 |

断言只检查以下规则，不设体积阈值：

1. 重启后，同一会话仍能通过 `recall` 召回重启前的观察记录（`status=ok` 且 `sourceEntries` 非空）。
2. 限制召回结果的大小不会缩减落盘历史（Agent 目录字节数不减少）。
3. 测量产物不含私有正文，脱敏规则同样适用于这些产物。

执行入口：`pnpm ci:smoke:pi-om-growth`（等价于 `node agent-harness/test-pi-rpc.mjs --growth`）。CI 中的 `pi-om-growth` 任务自行构建 `base` 镜像后运行测量，产物为 `artifacts/pi-om-growth/{log.txt,metrics.json}`。

**测量口径**：负载规模为合成规模，字节数按标准落盘方式统计。不能据此推断容量、承诺 SLA 或对外发布质量结论。本地宿主机模式（`DEEPSONAR_PI_OM_PACKAGE` + `DEEPSONAR_PI_BINARY`）仅用于开发期自测，不作为镜像证据。

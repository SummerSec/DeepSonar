# Pi RPC 大载荷链路（#944 / #990 / #2107）

> 状态：沙箱分片、Job 冻结、宿主重组、完整脱敏归档和授权回读已接通。隔离回归使用固定 Pi CLI 和 80 MiB 合成工具进度。
> 核对基线：2027-01-02（`pi-rpc-chunking.ts`、`pi-jsonl-framer.ts`、`pi-rpc-output.ts`、Scheduler `evidence.ts` / `runtime-evidence.ts`）。
>
> 本文出现的阈值（分片大小、单事件上限、硬上限、超时、预览上限、重试次数、有界预览条数）都是代码常量取值；常量变化时**以代码为准**并同步本文，不把这里的数字当作独立事实来源。

本文区分传输帧、重组后的事件和持久归档。三者分别限额，分片不会提高保存或回读额度。

## 症状与定位

| 错误码 | 触发位置 | 修复 |
| --- | --- | --- |
| `PI_RPC_MESSAGE_TOO_LARGE` | 发送端、帧解析器与重组器 | 大事件在沙箱内分片；仅对整帧核验一致的重复 `agent_end` 去重（#2198）。未分片的超限事件、超出总量限制的载荷仍拒绝 |
| `PI_RPC_UNSUPPORTED_LARGE_STRUCTURE` | `pi-rpc-output.ts`（投影后仍超内联上限） | 保留事件与控制字段，仅把超大子树换成 `$piRef` 指针；无法保留时仍 fail closed |
| `PI_RPC_INPUT_UNACKNOWLEDGED` | `pi-rpc-driver.ts`（首次未 ACK 即终止） | 只读命令同字节重传 3 次；`prompt` 保持首次超时即终止 |

## 1. 帧层上限与分片

### 发送侧与冻结依据

[基础镜像](../deploy/Dockerfile.agent)与[离线回归](../.github/workflows/ci.yml)共用 [npm 锁文件](../agent-harness/base-cli-runtime/package-lock.json)。核对基线 2027-01-02：`@earendil-works/pi-coding-agent@1.12.0`，包完整性 `sha512-DI7YaoRnLoudJD1Foj+eN1aqTuXowMkM8Biix+IAstlSNPOMSdcESqQO8/YGLenf/JZOBzt5Cgc4FZs+ZANtXQ==`。Pi 仍输出严格 JSONL。分片由[本仓库的发送进程](../packages/runtime-sandbox/src/pi-rpc-chunking.ts)完成，不修改 Pi 安装，也不依赖上游原生支持。

[创建 Job](../apps/scheduler/src/job-runtime-freeze.ts) 或明确按当前配置重跑时，调度器读取以下环境设置，写入 `agent_snapshot_json.runtime_knobs`。这些是传输设置，不接受模型、角色或项目覆盖。以下数值核对于 2027-01-02：

| 环境变量 | 冻结字段 | 规则 |
| --- | --- | --- |
| `DEEPSONAR_PI_RPC_CHUNKING` | `rpc_chunking` | 默认开启；`1/true/on` 开启，`0/false/off` 关闭。其他非空值拒绝。 |
| `DEEPSONAR_PI_RPC_CHUNK_BYTES` | `rpc_chunk_bytes` | 单片原始字节上限，默认 4 MiB。只接受 65536–4194304 的十进制整数；下限保证硬上限以内不超过最大分片数。 |
| `DEEPSONAR_PI_RPC_MAX_EVENT_BYTES` | `rpc_max_event_bytes` | 单帧默认仍为 **8 MiB**。沿用 1 MiB–256 MiB 范围，非法值按原规则取默认。 |

启动和普通恢复（`resume-frozen`）沿用原快照。修改设置不会重写已有 Job；显式 `rerun-current` 通过准入后才用新快照替换当前快照。当前配置无法解析时返回 `409 SNAPSHOT_STALE`，保留原快照。历史快照没有整组字段时不开启分片，按原默认单帧限制读取；只有部分字段或字段非法时拒绝运行。关闭时同时停用发送和重组，收到 `chunk` 直接拒绝。

[Pi 适配器](../packages/runtime-sandbox/src/runtime-adapters.ts)在沙箱中用 Node 启动原命令，stdin 和 stderr 直通。发送进程按 LF 收集当前事件，剥离可选 CR，按字节计数。未超过单帧上限的事件原样发送；超出时按原始字节切片，逐片编码为 `{type:"chunk", id, seq, total, data}`，`data` 为标准 base64。按单帧上限为 JSON 包装和换行预留空间，再计算实际片长，并在写出前复核长度。

发送端等待每帧的写入回调，包括最后一帧。子进程报错与关闭分开处理，清理后只报告一次错误。保留真实非零退出码；已知终止信号按 `128 + 信号编号` 报告。启动失败、写入失败或缺少可识别的退出结果时，以非零码退出并向 stderr 写入 `PI_RPC_SENDER_ERROR:PI_RPC_SENDER_FAILED`，不附加命令、路径或异常原文。截断、超限和片数超限保留各自的固定错误码。

发送端在错误标记前后写入换行，避免与 Pi 未结束的诊断拼成一行。宿主逐块扫描原始 stderr，只匹配 `PI_RPC_SENDER_ERROR:` 紧跟 `PI_RPC_MESSAGE_TOO_LARGE`、`PI_RPC_CHUNK_TOO_MANY_PARTS`、`PI_RPC_TRUNCATED_FRAME` 或 `PI_RPC_SENDER_FAILED` 的完整行（LF 或 CRLF）。每个发送进程只记录候选标记、匹配位置和最后一个完整错误码，不另存原文。仅在该进程非零退出时采信标记；它不会被证据截断、后续日志或已有完成信号覆盖。致命输出错误禁止自动恢复会话，即使同时出现网络错误也不重发输入。

### 接收侧边界
- 接收侧 `PiRpcChunkAssembler` 按 `id` 聚合，收齐 `total` 后按 `seq` 顺序拼接并交给原有派发路径；不完整分组超过 30s 即丢弃并报 `PI_RPC_CHUNK_INCOMPLETE`。
- 该 30s 是**真实定时器**，不依赖下一条帧：流保持打开但不再输出时，`onExpire` 会终止进程并把 `PI_RPC_CHUNK_INCOMPLETE` 记进 Attempt 的失败原因。注入自定义 `now()` 时（单测手动推进时钟）默认不启动定时器，改由 `sweep()` 驱动。
- 边界保护（2027-01-02）：单事件和所有未完成分组的原始字节总量均不得超过 256 MiB，最多 8 个并发分组，每组最多 4096 片。重复片若字节相同则忽略，字节不同报 `PI_RPC_CHUNK_DUPLICATE_CONFLICT`；`total` 前后不一致报 `PI_RPC_CHUNK_TOTAL_MISMATCH`。
- 空片、不规范的 base64、超出冻结片长、缺片、非法 UTF-8、多行、嵌套分片、未知事件均拒绝。重组按原字节校验，控制字段与脱敏仍走原派发链路。

### 重复尾帧（#2198）

Pi 1.12.0 在 `agent_start` 后逐条发送 `message_end.message`，再将本轮消息按原顺序放入 `agent_end.messages`。自动压缩会缩短后续模型请求，但不裁剪这组消息。OM 通过 `triggerTurn: false` 单独投递的 `deepsonar.om.status` 不在数组中。只有适配器确认为可降级的状态才从摘要中排除；状态消息仍单独处理，非法状态仍报错。

宿主在投影前用已解析的消息累计预期帧的 SHA-256。对未分片的超限尾帧只流式计算摘要，不保留超限原文；对分片尾帧直接核对重组字节的摘要，不重新序列化。每次 `agent_start` 都重新计算，原生重试不沿用上一轮摘要。

只有整行字节数和摘要都匹配 `{"type":"agent_end","messages":[…],"willRetry":布尔值}` 时，才省去重复数组并保留 `type`、`willRetry`。`pi_rpc_agent_end_deduplicated` 只记录原始和保留字节数。没有原消息、顺序或内容不符、携带额外字段的超限尾帧均拒绝。其他事件不能使用尾帧豁免，必须按帧上限发送或完整分片。

`agent_end` 仍只标记本轮结束。`agent_settled`、真实退出结果和已受理的 `mark_job_done` 继续按[原结算规则](AGENT_CLI_RUNTIME_ADAPTERS.md)处理。保留默认单帧上限，避免为重复消息扩大所有帧的内存预算。不能按错误码豁免进程失败，因为消息不一致、控制事件超限也会触发同一错误。

离线回归由 [`test-pi-rpc.mjs`](../agent-harness/test-pi-rpc.mjs) 的 `agent-end` 场景执行，使用真实 Pi CLI、本地模拟模型和合成工具输出，检查自动压缩、OM 降级、原生重试前后两次超限去重、静止事件和下一轮。

## 2. 大结构改为字段级指针

脱敏后的预览仍超过 `PI_RPC_INLINE_BYTES`（1 MiB）时，**不替换整个事件**。把事件整体换成裸引用会让驱动器匹配不到 `response` 的 `id`、让 `decodePi` 只看到 `unknown_runtime`，工具开始事件与 `message_end` 的 `stopReason` 都会静默消失。

实际做法：

1. 先把完整脱敏 JSON 写入 `/workspace/.deepsonar-rpc-output/` 与 Attempt 留存目录；Scheduler 串行提交文件及既有 Job evidence manifest 索引后才返回路径，不依赖运行结束的 `finalize`。同一 Attempt 的累计文件数/字节从持久索引读取，重建 writer 不重置预算，已有文件不覆盖；落盘但尚未索引的归档及中断的临时文件也有界计入预算，但不发布为可信引用。新归档与索引在返回前执行文件同步和 POSIX 新建目录链同步（Windows 为文件同步），finalize 替换同一索引时仍保留该持久写语义；归档拒绝不阻断后续失败诊断和 finalize。未 finalize 的索引读取仍合并既有有界 raw stream 扫描及重启 capture_error，不因提前索引而隐藏过程流；raw stream 保持 inflight / sha256=null。捕获侧运行预算与 Scheduler Attempt 预算均受代码上限约束；
2. 保留 `type` 与全部控制字段（`id`、`command`、`success`、`disposition`、`toolCallId`、`toolName`、`isError`、`message.role`、`stopReason` 等）；
3. **只替换超长的叶子字符串**，容器类型一律不动：`message.content` 必须仍是数组（`piMessageText` 按数组读正文），`args` / `result` 必须仍是对象。替换形式为
   `{"$piRef": <Attempt evidence path>, "pointer": "/args/script", "sha256": ..., "bytes": ...}`。引用中的 SHA 是完整脱敏归档 SHA，`bytes` 是叶子字符串 UTF-8 字节数；
4. 数组在预览阶段按 `PI_RPC_PREVIEW_MAX_ELEMENTS`（128）截断，并追加 `{type:"truncated", omitted:N}` 标记（该标记没有 `text` 字段，`piMessageText` 会跳过）。这样「几百个小文本块」的超大 `message_end` 会保留有界正文前缀，而不是把整个 `content` 换成指针导致正文丢失；
5. 每个大事件的预览根均附加 `"$piArchive": {"path": <Attempt evidence path>, "sha256": ..., "bytes": ...}`，包括已缩短的已知文本键和已截断数组；消费端用原 JSON Pointer 读取完整文本、数组或对象。根关联本身计入内联字节上限，原输入占用保留字段时明确拒绝。叶子替换另发 `pi_rpc_payload_referenced` 诊断，完整归档诊断保留 sandbox `path` 与独立 `evidence_path`；
6. 若某条事件在保留控制字段与容器类型的前提下**无法**压到内联上限，仍然 fail closed 抛 `PI_RPC_UNSUPPORTED_LARGE_STRUCTURE`，并在诊断里标明 `capture_complete: true`（归档本身是成功的）。

捕获写入失败、预算耗尽、缺少 archive 时仍然 fail closed，绝不返回指针。

## 3. 持久归档回读（#990 切片）

Management API `GET /jobs/:id/evidence/runtime` 沿用 `tasks:read` 和现有项目鉴权；Job capability token 不因此获得管理读取权限，不新增 Control operation。必填 query 为 `path`、`attempt_id`、`sha256`；`pointer` 默认空字符串（整个事件），可选 `bytes` 校验选中值的实际字节数。只接受该 Job manifest 中精确 Attempt 的已登记 RPC 归档，不接受 workspace 路径、未登记文件或越界路径。

先核对源文件长度和 SHA，再对完整 JSON 执行共享 OM 脱敏及 RFC 6901 Pointer 选择。返回 `value` 保留完整字符串、数组或对象；字符串 `encoding=utf8`，其他 JSON 值 `encoding=json`。`source.sha256/source.bytes` 指不可变归档，顶层 `sha256/bytes` 指实际返回值，二者不可混用；历史归档若经 OM 读取投影发生变化，也不能用源叶子字节数冒充投影字节数。现有 Session artifact 列表/下载可读取已提交索引，不自动将大内容重新塞入模型输入。

读取按 [`runtime-evidence.ts`](../apps/scheduler/src/runtime-evidence.ts) 的固定源字节预算和进程内并发预算执行。超预算、忙、源 hash/字节冲突、非法或不存在 Pointer、归档缺损、本副本不可见均返回稳定 `PI_RPC_*` 错误，不返回预览冒充完整内容。此并发界限仅覆盖新回读入口，不是整个 Scheduler RSS、其他 Session download 或 SLA 的承诺。

注意力成本：沿用既有证据列表与下载，不新增开关、通知或自动拉取；需要完整内容时由调用方显式读取，错误保留具体原因。没有新 schema、账本、运行时通道或跨副本复制。

## 4. 输入确认重传（仅只读命令）

固定的 Pi 1.12.0（沿用 #1069 / #1572 核对）对每个 `prompt` 帧仍调用 `session.prompt`，**不按请求 id 去重**，`id` 只用于关联响应。因此重发 `prompt` 可能让同一轮模型调用与工具副作用执行两次。

- 只有 `RETRYABLE_COMMANDS`（当前仅 `get_state`）允许重传：未在 `timeoutMs` 内收到 ACK 时，用**完全相同的字节与 id** 重传，最多 3 次，退避为 `timeoutMs * 2^n`（上限 4 倍）。
- `prompt` 不重传，首次 ACK/start 超时即终止，报 `PI_RPC_ACK_TIMEOUT: prompt` 或 `PI_RPC_START_TIMEOUT`。这也消除了「先注册的 start 截止时间会先杀掉进程、让承诺的重传一次都跑不到」的冲突。
- 接收侧按 id 去重：已确认 id 的迟到重复回包被忽略（最近 256 个 id），不再误判 `PI_RPC_RESPONSE_ID_MISMATCH`；未知 id 仍然拒绝。

## 5. 隔离回归与剩余边界

`pnpm ci:integration:authz-boundaries` 在隔离 PostgreSQL 中运行[授权回读测试](../apps/scheduler/src/authorization-boundaries.integration.test.ts)。先在 `agent-harness/base-cli-runtime` 执行 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，再按 CI 设置测试数据库。使用[真实 Pi 入口](../apps/scheduler/src/pi-rpc-large.fixture.ts)、临时工作区和回环模型服务。核对基线 2027-01-02：合成工具通过 `onUpdate` 报告 80 MiB，Pi 发出 `tool_execution_update`。测试检查默认 8 MiB 上限、21 个分片、正常结算、Attempt 归档、跨项目拒绝、授权 GET 逐字节回读和独立标记脱敏。

`pnpm ci:unit:runtime-sandbox` 覆盖帧边界、乱序、冲突、超时、分片尾帧与真实失败；`pnpm ci:unit:dispatch-limits` 检查冻结字段；`pnpm ci:integration:recovery` 检查恢复、重跑及过期配置拒绝；`pnpm ci:unit:recovery` 检查持久索引、读取预算与损坏归档。重组、解析、脱敏和 HTTP 序列化各有有界副本，原始字节上限不是进程 RSS 限额。隔离回归不覆盖生产镜像部署、真实模型、并发容量或生产两周错误率。

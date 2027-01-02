# 11. 工程规范

> 状态：**as-built（#741 PR 5 回填）**。本文记录当前仓库开发、验证和文档治理必须遵守的工程规则；实现冲突时以代码、schema、OpenAPI 和测试为准。
> 同步日期：2027-01-01

本文是 DeepSonar 的开发规范视图。它把可重复的工程约束、测试分层、文档保鲜和发布前核查集中在一个位置；新架构事实以 [`docs/architecture/README.md`](README.md)、相关架构视图、追溯矩阵和 ADR 为准，`DESIGN.md`、`docs/README.md` 与其他专题文档提供摘要或专题证据。

## 1. 规范边界与事实顺序

本规范适用于仓库内的产品代码、schema、OpenAPI、测试、架构文档和仓库开发 Skill。它不授予模型、插件或运行时额外权限，也不改变 Scheduler、沙箱或数据库行为。

发生事实冲突时按以下顺序核对：

1. 运行时代码、`database/schema.sql`、OpenAPI 和行为测试；
2. [`docs/architecture/README.md`](README.md)、`01`/`traceability`、受影响的 `02`–`12` 视图和 ADR；
3. [`DESIGN.md`](../../DESIGN.md)、[`docs/README.md`](../README.md) 和专题文档的摘要或专题证据；
4. `docs/ARCHITECTURE.md`、issue、历史计划和讨论记录仅作为历史迁移对照。

历史材料可以说明决策来源，但不能单独证明能力当前存在。发现文档与实现不一致时登记偏差并回写文档，不能改规范去迎合未实现的行为。

### 1.1 注意力成本评审（#830）

Web 改动还必须按[界面设计规范](../UI_DESIGN_SPEC.md)核对外观、状态反馈、键盘和动效，记录预览范围。

以 [DESIGN 的权威定义](../../DESIGN.md#核心理念优化人的注意力)为依据，新增界面、通知、配置、工作流或自动化行为时，在现有需求或 PR 说明里简要回答：

- 用户为什么需要关注它？减少哪类人工负担，又增加哪些设置、决策或维护成本？
- 能否在已有授权内自动处理，或合并重复信息、复用现有能力？
- 在没有额外设置的环境里，用户能否[直接使用新功能](../../DESIGN.md#新功能默认开启)？如默认关闭，用户在哪项需求中明确要求这样做？用户主动关闭后是否仍保持关闭？
- 在同一个项目里，未配置时能否直接浏览、筛选已授权的资料？若角色可见设置入口，但项目未授权相关采集、解密、外部写入或自动执行，或已撤回授权，如何验证没有启动相应动作？
- 是否有认知负担更小的实现，仍让用户看清状态、风险和证据？
- 若必须询问，缺什么、影响什么、需要哪一个具体决定？已有有效授权是否已足够？

纯内部修改无需填写额外表格；复用现有评审即可，不新增审批层。以下是评审示例，属于设计要求，不表示所有既有产品行为已自动满足：

| 场景 | 符合原则的处理 | 应避免的处理 |
| --- | --- | --- |
| 重复进度 | 正常阶段变化留在状态和历史；合并重复消息，实质变化再提醒 | 每轮刷新重复发送相同进度，要求用户反复确认正常运行 |
| 可自行核实的问题 | 先查当前仓库、配置、已有记录和有效授权；只问仍缺的具体输入 | 要用户重新提供系统已经能够读取的信息或重复选择已确定方案 |
| 真实阻塞 | 说明缺失输入、受影响工作、可继续部分及需要的一个决定 | 隐藏阻塞、给笼统的“请检查配置”，或把全部排查转给用户 |
| 人工请求与回复 | 新请求明确具体动作、回复方式/选项和回复后的计划；凭据走已有安全处理入口，不进入聊天 | 只显示 reason 让用户猜下一步、回复后会发生什么，或虚构配置入口 |
| 必要授权 | 既有授权覆盖时继续；范围变化或安全边界确需确认时展示具体动作、影响及依据 | 对每个可逆步骤重复求准，或把沉默当成生产部署、扩权和合并批准 |
| 失败报告 | 区分已执行失败、未执行和效果未知，给证据及可行动的恢复路径 | 因为少打扰而省略失败，把 unknown、skip 或草稿显示为成功 |
| 结果验收 | 展示可审阅成果、实际验证范围和待决定项，详情与审计按需展开 | 只给模型的“已完成”，让用户自行从原始日志判断目标是否达成 |

不新增通知聚合器、Agent 角色、配置或执行通道，不自动批准/合并，也不降低质量、安全和验证门。目标持续收敛与任务前置条件仍归 #775 / #767；发现具体交互缺口先核对 as-built、现有规划与关联 issue，再登记真实增量，不在 #830 中展开重构。可行动人工请求的四项指导增加了填写和阅读成本，预期减少猜测与反复澄清；注意力收益尚未测量，不承诺节省比例。

## 2. 代码与数据规范

### 2.1 领域边界

- 入口负责鉴权、解析和组装；领域模块负责状态、不变量和事务规则；基础设施模块负责数据库、沙箱、文件、网络等外部效果。
- PostgreSQL 保存管理与审计真相，Canvas 保存过程投影，Sandbox/Evidence 保存执行与原始证据，Scheduler 是唯一有副作用的执行者。
- Agent、模型和插件只提交受治理提案。它们不能直接写数据库、改变 Job 快照、选择未准入镜像、读取长期凭据或推进终态。
- 新业务能力优先进入 Capability Pack，并复用 Job/Attempt/effect、Control API、沙箱和审计；不得另建执行通道或固定角色分支。

### 2.2 状态、幂等和快照

- 状态字段、幂等键、外键、权限骨架、租约和时间戳使用定列；开放内容进入 JSONB。类型字段使用字符串，不用 PostgreSQL enum 锁死后续演进。
- Job 只消费创建期的 `agent_snapshot_json`。运行中配置、Provider/model、CLI、镜像 digest、工具清单、能力 selector、网络和 runtime knobs 不从最新配置回读。
- 语义事件必须有稳定 `event_id`，写入路径执行项目/画布/Job/Attempt 归属校验和同 Job 顺序校验；重复语义写入由事件账本或领域唯一约束返回既有结果。只读 discovery 的请求级幂等不能替代 durable event/effect identity。
- 对外部效果先记录 intent/effect 状态，再记录 settlement。`unknown` 或 `replay_policy=never` 不得由模型猜测重放；取消、超时、迟到回调、Reaper 和资源清理必须幂等。
- 历史 Job 快照、Evidence、审计记录和历史投影是不可变事实。新的运行时契约不为旧配置保留兼容输入，具体规则见 [ADR 0001](adr/0001-no-backward-compatibility.md)。

### 2.3 Schema 基线

`database/schema.sql` 是唯一 schema 基线，当前主线版本由 [`apps/scheduler/src/schema-version.ts`](../../apps/scheduler/src/schema-version.ts) 的 `SCHEMA_VERSION` 导出并与基线校验一致。空库在保留连接和 advisory lock 下套用基线；非空库必须匹配 `schema_meta` 版本和表/列结构，否则拒绝启动。改表时直接修改基线、递增版本并用 `pnpm db:rebuild -- --plan` / `pnpm db:rebuild -- --apply` 走备份、列交集回填和序列校验；不写增量 ALTER 链。详细决策见 [ADR 0002](adr/0002-schema-baseline.md)。

直接重建须把受控基线创建与源对象/列有效 ACL 恢复置于同一发布事务，正确处理基线内的 BEGIN/COMMIT，提交前失败回滚新对象；不允许先发布较宽默认 TRIGGER 等权限、再撤权而留下持久 DDL，也不允许历史回填暴露私有数据；须保全源库已声明的有效 ACL 与默认授权，不凭角色前缀猜测运行身份，不无条件向 `PUBLIC` 增加 CREATE；现行恢复范围与证据见[数据库说明](../../database/README.md#重建授权保全1002-p2-13)。受控维护升级的专用 runtime 身份授权仍归既有 fenced `runtime_ready`，不能由普通重建越权代替。

稳定状态和约束写入基线的定列，易变业务内容写入 JSONB。Schema、shared types、OpenAPI 和测试出现分歧时，先修正事实入口和受影响文档，再补齐行为验证。

## 3. API、失败和安全规范

### 3.1 Control API

真实 Job 的语义写入只通过 Job-scoped Control API 完成。受治理的普通 MCP/CLI 工具仍可作为业务执行手段，但不得绕过 Control API 写入语义状态。短期 Job capability token 只保存可审计的 hash/prefix 表示，按 operation allowlist、项目 scope、Job 状态、过期时间和预算校验；终态同时撤销相关 token。终态 Job、model token、Control token 与 audit 撤销在同一事务内完成，不另取 Job lock，也不以 best-effort 吞掉异常。发现接口只提供选择入口，不能把发现结果当成授权。

Control API 的每个 operation 必须经过三层校验：

1. shared types/Zod 对字段、未知键、字节数和结构做严格解析；
2. 宿主 handler 重新校验 Job、Attempt、项目、画布、Finding、能力、镜像和权限边界；
3. event-ingestion/application 在同一事务中锁定真相、做幂等和状态迁移，再应用领域副作用。

普通文本、未治理的 CLI/MCP 输出、Session 标题、伪造的 tool call 或控制文件不能直接产生语义事件；受治理的普通 MCP/CLI 调用仍须通过 Control API 提交语义写入。规范要求 `accepted` 表示 Scheduler 已接收并建立可查询的 durable receipt 语义，不表示模型已经完成。当前实现依赖具体事件/效果的持久化身份；进程内请求缓存不是通用 durable receipt API，完整统一协议仍登记为技术债。

### 3.2 RepairFeedback 与日志

可修正的 schema、引用、权限、状态和字节限制错误返回版本化、脱敏的 `RepairFeedback`：分类、稳定错误码、operation、字段路径、消息、期望形状、观测形状、当前状态引用、已接受效果、幂等键、提案/修正次数、剩余预算和下一步。观测形状只允许类型、长度、计数或摘要，不能回显凭据、Provider 原文、完整不可信输入或内部堆栈。

错误分类必须区分 `model_correctable`、`transient_retryable`、`unknown_external_effect` 和 `permanent_failure`。瞬态故障只能有界重试；未知外部效果进入对账、orphan 或人工路径；权限、版本、快照和能力准入错误 fail closed。修复预算耗尽时显式进入 `blocked` 或 `needs_human`。

日志、审计、Evidence、Session 归档和错误反馈必须脱敏。长期 Token、Provider secret、完整上游响应、个人部署地址和可变镜像标签不得写入快照、沙箱工作区、Evidence 或文档夹具。

### 3.3 运行时与镜像

运行时执行只使用平台目录中可见、已准入且以不可变 digest 标识的镜像版本。第三方版本须先由 `apps/image-admission` 扫描、批准并绑定可见项目；Agent/Hub/任务内容不能提交任意 OCI 地址。Job 创建重新检查镜像 readiness、平台、CLI 兼容性、工具清单和网络策略，并把结果冻结到快照。

运行时能力缺失返回结构化 `capability_unavailable` 或稳定准入错误，不通过包管理器、下载脚本或未登记命令静默安装。镜像目录、签名/扫描、版本引用和 pull/reconcile 的细则见 [ADR 0006](adr/0006-runtime-image-admission.md)。

基础镜像的有效依赖按[冻结输入契约](../CI_COST_ACCEPTANCE_992.md#6-基础构建输入冻结992前置切片)与 [ADR 0018](adr/0018-frozen-base-build-inputs.md)维护：npm 全闭包、Debian 实际 signed InRelease、原生 fd 资产均有固定来源/摘要；失败不放开源。更改版本须同步锁与元数据，并在最终 SHA Actions 验证双架构原生安装及既有测试。输入冻结不是跨运行通过证据，PR→main 复用仍未实现，main 全部测试/smoke/汇总和发布门不得跳过。

APT 快照预检遇到连接或请求超时时，在[同一固定地址](../../agent-harness/base-apt-inputs.mjs)做有界重试。HTTP 拒绝或摘要不匹配时立即停止。APT 仍对实际下载的签名元数据做独立验证。

新增或升级任何第三方依赖库、镜像内工具或容器镜像前，必须先实时查询上游最新稳定版本（本地可执行 `pnpm deps:check-freshness` 或直接查询官方 registry / Release），按精确版本与内容哈希或不可变 digest 锁定，不得凭记忆手写过期版本；补充传递依赖哈希时须对齐基础镜像既有版本，禁止静默降级基础镜像中预装的更新系统包（例如 `certifi` 根证书包）。若因上游兼容边界锁死旧版本，必须在同一锁文件或配置旁标注原因与解除条件，并同步更新 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)。

**镜像工具切面观测清单（#1957）**：权威决策与不变量见 [ADR-0035](adr/0035-runtime-image-tool-aspect-observability.md)。后续接入新镜像或新增工具时按以下四步执行：

1. 在镜像 `/opt/deepsonar/tool-manifest.json`（及 `versions[].tools`）如实声明工具，并尽量让 `tools_json[].name` 与主命令名对齐；
2. 包名与可执行命令名不一致时，在 [`tool-usage-observer.ts`](../../apps/scheduler/src/domains/runtime-image/tool-usage-observer.ts) 的 `SAFE_COMMAND_ALIASES` 登记安全别名；
3. 严禁在容器镜像内埋点、注入 PATH wrapper 或另建旁路统计表；
4. 若新增非 Shell 的受治理工具调用通道，统一在 `tool-usage-observer.ts` 扩展事件抽取，仍受冻结 `tools_json` 白名单约束。

### 3.4 Pi 观测内存的条件准入（#815）

当前根代码已实现 Pi 扩展注册、Job snapshot 冻结、镜像预装 stub、OM wrapper、Gateway workload、RPC 白名单和 session/archive 边界；新 Job 默认不启用，必须由 Hub 能力组合显式 opt-in。以下区分已接入实现、不变边界和仍未闭合的启用验收；任何尚未执行的真实 RPC、Docker 或模型证据都不能写成通过：

- 准入对象固定为发布物及其接口面：npm `pi-observational-memory@3.1.4` 的 entry 是 `src/index.ts`，integrity 是 `sha512-jgQbFyLMs4wWhkf6F0voOgzMwtIXsb8+ks0MsPKpPxkdpyMX5E/el6Mk/vJ40m8GlKwBIsCKjL1r7Z2U8dCtmA==`；wrapper 单独 fingerprint，且按 tarball 接口面加载。manifest key compatibility 不证明旧 released digest 含 OM，v0.6.2 镜像不含 OM。
- OM 只能由显式 opt-in 的冻结 Job/current-session 使用。发布物与 wrapper 预装进准入镜像，Job 冻结 entry/version/integrity、配置和模型路由；私有配置、项目 settings、环境变量和任务内容不得覆盖冻结段。`requires_egress=false` 表示不需要业务出网，`requires_gateway=true` 表示会产生模型请求，二者分开校验。
- 所有后台请求只能走冻结 Gateway 路由，并使用内核签发、独立归因的 `observational_memory` workload credential；observer/reflector/dropper/recall/fallback/catch-up/retry 不能直连 Provider 或凭客户端自报来源。首版只使用当前 Job 冻结模型，终态撤销 workload token。
- 未设置有限 `job_token_max_requests` 时保持 unlimited；仅显式有限总额才要求 `total_requests`、`main_requests`、`background_requests` 正整数分配且总额匹配，禁止百分比或隐式预留。可选后台 request/token cap 只能进一步收紧。请求总额与 token/memory usage 是不同账本维度；并发占额、失败/取消、pending/unknown 和未知外部效果按真实效果结算，不能按零返还或自动重放；已知 quota/not-started 可见降级，权限、协议、integrity、snapshot 和 unknown effect 硬失败。
- wrapper 已隔离扩展私有配置并收紧输出。recall、OM ledger、compaction fold、session/raw archive 和大 RPC 副本按边界做有界投影/脱敏；历史 session preview/raw download 已在全局 job-control 路径于预览截断/下载发送前按 Pi header/manifest 脱敏，immutable archive metadata 保持不变，projection bytes/SHA/Content-Digest 单独报告。memory 只服务上下文治理，不是 Fact/Evidence/Artifact/Finding/报告 authority，不产生跨 Job 读取路径。详见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md)。

2026-10-31 主线程已完成实际本地 base 镜像构建、canonical Pi/OM/生产 wrapper 的真实 RPC、独立生产内容 guard 的 Docker 正负例及封装/版本准入/适配器回归，集中证据见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。

历史 Session HTTP 脱敏、Gateway 已知请求前 transport 的持久零用量结算及 provider 防冒充也已通过，见 [Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

最初被旧异步断言中断的组合脚本不能计作通过；后续适配器与实际 Docker RPC 的分别重跑才是通过依据。本地 image ID 不能充当发布 manifest/catalog digest；本轮工程已随 [#831 在 fdb55a01 主线 Actions 验收](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>)，后续修复 SHA 与正式发布通道/平台仍另验，质量与成本收益保持 `unknown`。

### 3.5 可信目标授权、Plan v2 与资格/关系 authority

- 目标授权是 Scheduler-owned 的只读协议：authority/action/prerequisite/scope/revision/freshness/binding 由可信适配器返回，secret 只来自 host/platform 配置；客户端字段、模板或公开凭据 metadata 不能证明外部写权限。中心继承和每次 dispatch/rerun 的 live check 必须保留，最新 grant 无效时不得回退旧 grant；`target_authorization_grant_invalid` 属于不可重试的 fail-closed 路径。
- 新写入和执行只接受 Plan v2；v1 仅作历史读取。Plan 绑定用户目标的 human CAS、有限 lifetime reroute、执行路线 CAS 和既有 Hub Intent channel；调度保留 Attempt、Evidence bytes、provenance 和 output associations。

  `PlanResult`/`done` 只能是模型提案或持久接纳，不拥有 semantic completion authority；pending/unknown effect 禁止自动 replay。2026-10-31 已物理删除 `applyHubPlanAdapter`、`persistPlanAudit`、side-effect writer 及纯 legacy `adapt*` helpers/types/exports；普通 HubIntent 仍走原 handler，不制造新的 v1 `plan_protocol` 或 audit，immutable v1（含 `hub_intent_adapter`）仅供历史读取。

  根本地 replay 已完成 normal→all7negative→normal 三次退出 0，当前 v2 单一 SQL/HTTP fixture 的 17 个 outcomes/traces 与七个注入故障门禁匹配；artifact report provenance 为 dirty 的非 HEAD 提交，不能作为精确 HEAD 最终验收；后续 #831 工程 Actions 验收见上述摘要，不改写这些历史报告。
- #819 的 identity source/mapping 使用操作员认证、immutable manifest、revision/mapping CAS、freshness/revocation/invalidation 和 durable worker；当前强关系必须保持未发布/质量未评估，且不把 operator attestation 写成已认证的外部 inventory authenticity。#822 的程序资格只接受认证操作员的 append-only material/review，资格是 Finding/Verify/Evidence 的只读投影，不改变 Verify、不授予执行权限。

## 4. 测试分层与实际接线

测试入口按风险和依赖分层，脚本只代表已接线的测试；没有运行的环境验收不能在文档或 PR 中写成通过。

| 层级 | 目的与边界 | 当前入口 / 证据 |
| --- | --- | --- |
| 静态与构建 | 类型、包边界、生成物和基础编译 | `pnpm typecheck`、`pnpm build`；CI 的五个 gate 分片（2026-11-07）各自执行 `pnpm -r typecheck` 和 `pnpm -r build`（见下节 CI 分层） |
| 单元与契约 | 纯函数、Zod/OpenAPI、状态转换、能力和错误反馈 | `pnpm ci:unit:capability-pack`、`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:finding-research`、`pnpm ci:unit:verify-eligibility`、`pnpm ci:unit:runtime-images` |
| bounded-context 与路由守则 | 固定路由面、所有权、事件摄入、生命周期和测试接线 | `pnpm ci:unit:bounded-contexts`、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:unit:ci-test-hook`、`pnpm ci:unit:file-size` |
| PostgreSQL 集成 | 事务锁、幂等、投影、恢复和跨进程行为 | 需要 `TEST_DATABASE_URL` 的 `pnpm ci:integration:finding-research`、`pnpm ci:integration:finding-protocol`、`pnpm ci:integration:platform-api`、`pnpm ci:integration:event-ingestion` 等；CI 的 `gate-db-core` / `gate-db-domain` / `gate-e2e` 显式注入测试数据库 |
| Web 与接口集成 | URL 真相、权限、空态/错误态、刷新和事实投影 | `pnpm ci:unit:web-facts`、`pnpm ci:unit:searchable-selects`、`pnpm ci:integration:report-download` 等；Web 下拉必须通过可搜索选择门禁 |
| Sandbox / images / smoke | 镜像、OpenSandbox、清理、控制面和真实部署边界 | `pnpm ci:images`、`pnpm ci:smoke:control-api`、`pnpm ci:smoke:hub`、`pnpm ci:unit:runtime-sandbox`；需要真实 Docker、OpenSandbox 或 registry 的测试必须声明前置条件 |
| 文档与发布门 | 版本字面量、脚本和链接、已删机制、架构文档结构 | `pnpm ci:unit:docs-freshness`；CI 已在 `.github/workflows/ci.yml` 的 docs-freshness job 接线 |

单元测试不替代 PostgreSQL 集成，typecheck 不替代行为测试，fake 模式冒烟不替代真实沙箱或多架构镜像证据。`ci:unit:ci-test-hook` 联合核对 `package.json`、`.github/workflows/*.{yml,yaml}`、`agent-harness/gate-shards.mjs` 与 `agent-harness/ci-run-plan.mjs` 中的活跃 CI 脚本调用并维护 `*.test.ts` 棘轮清单（[`ci-test-hook.manifest.json`](../../apps/scheduler/src/ci-test-hook.manifest.json)，#1794 / #1801）；静态与数据库可靠度门禁另含全仓 SQL Schema 静态校验（[`sql-schema-gate.ts`](../../apps/scheduler/src/sql-schema-gate.ts)）、真实 PostgreSQL `PREPARE` 扫雷集成门禁（[`sql-prepare-audit.integration.test.ts`](../../apps/scheduler/src/sql-prepare-audit.integration.test.ts)，#1803）、生产空 `catch` AST 守卫（[`silent-catch-gate.test.ts`](../../apps/scheduler/src/silent-catch-gate.test.ts)）与前端零 `.json() as` 响应校验守卫（[`api-response-guard.ts`](../../apps/web/src/api-response-guard.ts)，#1804）。测试数据库或真实沙箱不可用时保留跳过/未执行事实，不改写为成功。

### 文件体量棘轮（#2060）

`pnpm ci:unit:file-size` 比对[体量清单](../../apps/scheduler/src/file-size.manifest.json)和基线。CI 默认使用 `origin/main`。显式设置 `FILE_SIZE_BASE_REF` 时只读取指定引用。两种情况下，基线缺失、无法读取或解析时检查失败。仅本地未指定引用时，才在找不到 `origin/main` 后尝试 `main`；两者都不存在时只检查当前清单和文件。

- `limits` 各项和已有例外的 `maxLines` 只能保持或降低。
- [守卫](../../apps/scheduler/src/file-size-gate.ts)从同一基线提交读取 `SOURCE_EXTENSIONS` 和已跟踪路径。只有本次新纳管扩展名的存量文件可以首次写入 `grandfathered`，上限取当前实测行数。
- 新增到 `contractPaths` 的文件必须在文件头注释中包含生成标记。基线已有的契约路径无需补标记。

### PowerShell 测试进程的启动缓存

部署测试通过 [`powershell-test-host.mjs`](../../deploy/powershell-test-host.mjs) 启动 PowerShell。Unix 上每次调用（含可用性探测）使用独立临时 `XDG_CACHE_HOME`，进程结束或超时后清理自己的目录，不修改父进程环境或用户缓存；Windows 保持原缓存路径。`-NoProfile` 只关闭用户脚本配置，并不关闭 .NET 启动优化缓存。并行启动共享缓存可能损坏程序集名称并在脚本运行前崩溃，见 [PowerShell #26528](https://github.com/PowerShell/PowerShell/issues/26528) 与 [.NET #121977](https://github.com/dotnet/runtime/issues/121977)。

探测只把 `ENOENT` 视为未安装；已安装但启动失败、被信号终止或未执行探测命令均报错，CI 缺少 PowerShell 也失败，不以跳过或重试掩盖问题。[真实进程回归](../../deploy/powershell-test-host.test.mjs)覆盖并行缓存隔离、损坏继承缓存、退出码/输入/超时和探测错误，接入 `ci:unit:deploy-ps1`（Draft 定向检查及完整 `gate-contract`）。损坏缓存的对照输出用于机制诊断，不要求上游永远保持崩溃；历史运行器未留存缓存，不能仅凭相同错误认定历史文件已损坏。最终提交的 Actions 结果单独验收。

### CI 路由和分片

当前 CI 在单 workflow 内分类 PR：只有新增/修改且位于 [明确文件白名单](../../agent-harness/classify-ci-changes.mjs) 内的纯文本文件可跳过核心重活；不按 Markdown 后缀或 docs/skills 目录前缀放行。运行时手册、Skill、提示、配置、未知路径、混合改动、删除及重命名不能获得 docs-only。分类器使用 NUL 分隔的 Git diff 保留文件名身份。文档保鲜与 `pnpm ci:unit:ci-routing` 始终执行，ci-summary 验证分类结果、文档与每个应运行 job，失败、取消或意外跳过不能通过。分类失败/缺失输出不允许走文档路径；已触发的 push 与 workflow_dispatch 强制 full。

议题 #961 / #2094 的 Chrome Fuzz ARM build/native smoke 与 `chrome-runtime.yml` 矩阵使用同一[运行计划](../../agent-harness/ci-run-plan.mjs)：tiered Ready PR 只有全部路径属于已核对的非镜像业务输入或原文档白名单时才可跳过 ARM 两项，`chrome-runtime.yml` 按子镜像（`chrome-audit` / `chrome-test` / `chrome-fuzz` / `chrome-asan`）独占路径收缩构建矩阵，共享或未知路径保守 fail closed 为全跑。Chrome 专项、base 构建输入、路由自身、未知路径、空 diff、缺失专项路径与分析失败均保守必跑；改名同时核对源和目标。`ci-summary` 只接受计划 `required` 对应两项 success、或计划 `skipped` 对应两项 skipped，缺失/非法输出及失败/取消都拒绝。main push、手动运行和 `CI_PR_MODE=full` 保留完整验收；`Dockerfile.agent-chrome-fuzz` 的 `v8-builder` 已按 #2094 拆分为独立源码/sysroot 获取层与编译层，可比构建耗时收益仍为 `unknown`（待真实 CI 样本确认，不能以分层或路由接线宣称已提速）。

议题 #825 的 Web 构建使用[独立 build 配置](../../apps/web/tsconfig.build.json)隔离测试文件，入口见 [package.json](../../apps/web/package.json)；测试仍由各自 CI suite 执行，不能把排除测试编译解释为行为测试通过。Management Skill API 等代码或技能修改不因 Markdown 后缀自动获得 docs-only 分类。

合并到 `main` 的 push 对文档路径使用 `paths-ignore`，所以纯文档变更是否触发主干 CI 不能靠经验推断，必要时按发布硬门手动补跑并核对 SHA。

`ci` 的 `gate` 为五个有界并行分片（#972/#992，2026-11-07）：`gate-contract`（无服务单测/契约）、`gate-runtime`（运行时/锁版本 SDK/executor 单测；两片均不声明 `services.postgres`）、`gate-db-core` / `gate-db-domain`（各自独立 PostgreSQL 服务与库）、`gate-e2e`（scheduler 3100/3101 与同库 `setval` 竞态相关的启动/端到端冒烟必须同片）。

每片独立 `needs: changes`、独立 `install`/`typecheck`/`build` 生命周期，不复用跨提交结果；`ci-summary` 用 `EXPECTED_GATE_SHARDS` 显式期望矩阵逐片要求 `success`，缺片、取消、超时、失败或结果值未知一律拒绝。

原 `gate` 的每个 `ci:*` 套件必须恰好归属一片，覆盖率由 [`gate-shards.test.mjs`](../../agent-harness/gate-shards.test.mjs) 断言；改 gate 步骤必须同步该清单，不能靠删测试或放宽门禁达标。

### 运行计划和纯文档白名单

运行计划必须自解释（#992）：`ci-run-plan.mjs` 把同一份判定写入 `GITHUB_STEP_SUMMARY`，包含模式、计划状态、`base → head`、实际 checkout commit/tree、事件、Draft 状态、`CI_PR_MODE` 原值、分类器结果、Git change status/路径、白名单之外的首条命中、是否 tiered、Chrome Fuzz ARM 是否必跑、Reverse 实际执行与跳过的子套件，以及**每条 reason 的人读说明**。

路径展示有界，省略数量可见，实际判定始终使用完整 diff；文件名不能注入 summary 标记。#994 的 `CHANGELOG.md` + `docs/PI_RPC_PAYLOAD_LIMITS.md` 已纳入精确白名单回归，混合未知文档/Skill/运行时/路由、删除、改名和分析失败保持 fail closed，不放行目录或扩展名。

#1221 及后续白名单评审明确了文档快车道边界：根目录 `AGENTS.md` / `DESIGN.md` / `README.md` / `CHANGELOG.md` / `LICENSE` / `THIRD_PARTY_NOTICES.md` 与已逐份核对无构建/打包/运行时/非文档测试消费方的 `docs/` 专题文档采用显式白名单，外加三个受控单层目录规则——`docs/superpowers/plans/`、`docs/superpowers/specs/`（ASCII 名、必须 `.md`、无子目录、无前导点）与 `docs/architecture/adr/` 下的 4 位编号 ADR（`[0-9]{4}-[a-z0-9-]+\.md`）。

`docs/DEPRECATIONS.md` 刻意排除在白名单之外（`agent-harness/retired-runtime-cleanup.test.mjs` 会在 `gate-db-domain` 提取其中的 SQL 并在 PostgreSQL 集成测试中执行）；`.agents/skills/architecture-doc-sync/SKILL.md` 与 `.agents/skills/typescript-best-practices/`（`SKILL.md`、`references/patterns.md`）为纯仓库开发 Skill（仅由 `docs-freshness` 消费、无构建或运行时消费方），以精确路径纳入白名单；根目录 `CLAUDE.md`（Git 符号链接）、`skills/**`、其余 `.agents/skills/**`、`docs/brand/**`、`docs/evidence/**`、`database/README.md` 与 `deploy/*.md` 保持排除。

上述三条目录规则也会匹配未来符合命名的文件，而非逐份预审；因此一旦为其中任何文档新增打包、运行时或非文档快车道测试消费方，必须在同一 PR 收紧快车道规则并补充反例测试，证明该文档的纯改动会回到完整门禁。删除/改名/复制/类型变更仍在更早分支 fail closed，`docs-freshness`（含共享对外文案守卫，覆盖 `AGENTS.md`、`DESIGN.md`、`README.md` 与 `docs/**/*.md`）与 `pnpm ci:unit:ci-routing` 在文档快车道照常执行，因此原有检查不减，schema/版本字面量、链接、对外文案与分支策略引用仍受机检。

放行前还要求 Git blob 模式是普通文件：新增与修改的新模式必须是 `100644`，修改同时核对旧模式，符号链接（`120000`）、子模块（`160000`）与缺失模式一律转完整检查（分类入口与 `ci-run-plan.mjs` 共用 `parseGitDiffRecords` 的同一份解析与校验；`ci-run-plan.mjs` 自己读 diff 时同样使用 `git diff --raw -z --find-renames`，不再用不带模式的 `--name-status`——否则真实工作流拿不到文件模式，普通 Markdown 会一直回退全量，快车道等于没生效）。

对外主题 id 残留守卫也共享到 `docs-freshness`（`agent-harness/doc-copy-guard.mjs`），不再只挂在重型 Web gate。未登记的新 reason 会原样打印（`未登记原因：<token>`），不会因为没写文案就被吞掉；reason 为空时明确写「按 fail closed 处理」而不是暗示干净跳过。

仓库变量 `CI_PR_MODE` 当前为 `tiered`（2026-11-07 核对），即 PR 按影响范围收窄、`main` 与手动运行保持全量；变量未设置、非法或为 `full` 时回退完整 PR 验收。

### 专项工作流和失败重跑

议题 #995 补齐 Reverse 的触发前提（2026-11-07）：[工作流](../../.github/workflows/reverse-runtime.yml) 的 PR 与 push@main 路径过滤均覆盖 `ci-run-plan.mjs`、`classify-ci-changes.mjs` 及共用的 `path-match.mjs`；[输入覆盖回归](../../agent-harness/reverse-suite-plan.test.mjs) 对 shared、routing 和 suite 输入一视同仁，不再豁免路由文件。

该回归在核心 `docs-freshness` 执行，不依赖 Reverse 已启动；任一事件漏掉路由输入会阻断核心检查。联动回归覆盖纯路由/混合文档、删除/双向改名和同 SHA Draft→Ready，不扩大无关文档或 Web 路径的触发。

`ci-summary` 仍只聚合本工作流，Reverse 实际执行结果由 `reverse-runtime-acceptance` 核对；触发覆盖回归不冒充跨工作流结果聚合，合并前仍须核对最新候选的全部适用检查。

失败重跑的粒度是 **job 而不是 step**：GitHub 的 “Re-run failed jobs” 会整段重跑该 job 的步骤，相关下游也会重跑，不存在从失败 step 原地续跑。所以降低重试成本的杠杆是把昂贵的独立套件拆成可单独重跑的 job（各自保持 DB/端口/服务/文件隔离），以及在同一 run、同 SHA、同平台与输入身份下复用准备产物；**不得**跨提交复用「测试已通过」的结论。`ci-summary` 与 `reverse-runtime-acceptance` 始终核对计划与实际结果，失败、取消、缺片或应跑误跳过都不放行——跳过判定只缩小范围，不放宽门禁。

议题 #992 的失败隔离实证入口是现有 `ci` 手动运行的 `isolation_probe`（默认关闭，2026-11-07）：只有手动且第一次 attempt 才在 `gate-runtime` 完成真实套件后故意失败；PR/main 不注入故障。[真实运行](https://github.com/SummerSec/DeepSonar/actions/runs/42387980272)的第一轮仅 runtime 探针与汇总失败，其余独立分片成功；原生 `--failed` 第二轮成功。GitHub 会为保留的成功结果生成新 job ID/attempt，必须比较原执行时间、runner 与步骤，不能以 ID 未变作为证明。详见 [#992 验收记录](../CI_COST_ACCEPTANCE_992.md)；同形文档三组对照已完成，最终实现以最新候选的完整检查验收，不把结构拆分推导为性能收益。诊断开关不绕过测试、权限或结果检查，也不提供任意 step 续跑。

### 镜像构建与缓存

议题 #992 进一步核对 base 的直接 COPY 输入及工作流实际构建的两个 Dockerfile：专用 Reverse 镜像只需 REA，精确审定的其他派生镜像不触发本工作流原生重活，未知 Dockerfile、shared/routing/锁文件仍全跑；base 内 DSH installer 与 OM 治理代码不能漏掉共享消费。核心与 Reverse 汇总通过 [只读观测器](../../agent-harness/ci-run-cost.mjs)直接说明本 attempt 的排队、执行、重复 setup/build 和 artifact 步骤成本；仅增加 job 级 `contents/actions: read`，不读取长期 secret 或执行外部 artifact。未完成/缺数据记 unknown，保留旧结果须有前一 attempt API 匹配证据；观测不替代原汇总、更不授权跨提交复用。当前 API 观测不进入 [#970 可信 benchmark 历史](../RUNTIME_BUILD_TIMING.md)。

镜像构建的缓存与磁盘准备各有独立边界。#974 起 `runtime-images` 的 `cache-from`/`cache-to` 由 [`runtime-image-cache-policy.mjs`](../../agent-harness/runtime-image-cache-policy.mjs) 按 toolset 计算：所有 toolset 恒保留两个 registry 读与 GHA 读回退；`base`/`audit` 的写出与历史两行逐字一致；

`kali-minimal` 默认只保留 registry `mode=max,ignore-error=true`，去掉重复的 GHA `mode=max` 大层导出，可用仓库变量 `RUNTIME_CACHE_KALI_GHA` 切回 `min`/`max`，非法值 fail closed。

#961 P3 起内容指纹同时给出 `ci_src_tag`（`src-ci-<fp>`，CI 读写）与 `release_src_tag`（`src-release-<fp>`，仅发布读写）；四个 CI workflow 只用前者，`release.yml` 只用后者，历史 `src-<fp>` 已无消费方——否则 PR 产物可以让发布跳过真实构建。

#2093 要求构建层缓存也按来源隔离。`chrome-fuzz-arm64-build` 只写 GHCR 标签 `buildcache-ci-arm64` 和 GHA scope `runtime-chrome-fuzz-arm64`，可从发布标签 `buildcache-arm64` 只读复用。`docs-freshness` 的[缓存信任回归](../../agent-harness/image-cache-trust.test.mjs)展开工作流矩阵和缓存策略，拒绝任何非发布工作流的 `cache-to` 与 `release.yml` 共用注册表标签或 GHA scope。

#992 的[缓存加载修复](../CI_COST_ACCEPTANCE_992.md#7-ci-缓存解析与加载身份992)要求实际 pull/tag 使用 resolver 已解析的不可变 digest，不能重新按可变 tag 取另一对象；缺失/非法 digest 或拉取失败均拒绝，不以命中缓存代替本次既有 smoke 与汇总。

Chrome Fuzz ARM64 的 CI/Release cache miss 构建前执行[受控宿主磁盘准备](../../.github/ci/prepare-hosted-runner-disk.mjs)。#973 起它先读 `df -Pk /` 的可用空间：达标即跳过，不足才按显式 SDK 白名单逐项删除、每步重测、达标即停，全删仍不足则明确失败；`df` 解析失败直接报错而不是回退 0 继续删，dry-run 不调用 `sudo` 也不谎称达标。可删路径仍是固定白名单，工作区与 Docker 状态受保护。always-running docs-freshness job 另运行该脚本的 mock 安全测试。实际磁盘耗尽证据、信任限制和待验证运行见[发布专题](../RELEASE_RUNTIME_IMAGES.md#chrome-fuzz-arm64-的宿主磁盘准备)；不以清理测试代替原生构建或 smoke。

## 5. 文档、需求和发布保鲜

结构性变更包括功能域、API、schema、状态机、配置快照、运行时镜像、权限或安全边界变化。提交前必须从完整变更面判断影响，并同步：

| 变更面 | 必须更新或核对 |
| --- | --- |
| 需求、功能域或质量属性 | `docs/architecture/01-system-specification.md` 与 `traceability.md`；引用既有需求，不重复定义 |
| 上下文、约束、构件、运行时、部署、数据、接口或安全 | `02`–`10` 中的权威视图和受影响专题；每个视图文首状态/同步日期 |
| 工程规范或风险边界 | 本文、`12-risks-and-tech-debt.md`，必要时更新 ADR 索引 |
| 已定案的内核边界或长期取舍 | 相应 ADR；决策内容改变应新增 ADR，不能改写已采纳正文 |
| 特性、工具或运行时变更影响角色指令 | 复审 [`builtin-instructions.ts`](../../apps/scheduler/src/domains/role-config/builtin-instructions.ts) 中 10 个内置角色只读基线；需优化时按 `/ste-zh` 与 `/humanizer-zh` 精炼，同步更新 `08-data-architecture.md` 与 `docs/architecture/README.md`；涉及 schema 结构变更时才递增 `SCHEMA_VERSION`；无需修改时在交付摘要写明理由 |
| 顶层入口和专题状态 | `docs/architecture/README.md`、`docs/README.md`、`DESIGN.md` 及仓库入口，按仓库协作边界同步 |

允许不更新文档的例外：局部实现未改变外部契约、架构边界、状态、不变量、测试接线和已有 as-built 描述。PR 必须写明核对过的文件及无需更新的理由；不能为了“保鲜”机械改同步日期。所有新架构文档前 12 行包含 `状态` 和 `同步日期：YYYY-MM-DD`，日期表示最近一次事实核对而不是编辑时间。

发版、修改 `CHANGELOG.md`、创建或移动 `v*` tag 前，执行 [`AGENTS.md`](../../AGENTS.md) 的文档保鲜清单：schema 主线版本与代码一致、文档命令和链接可解析、已删机制只作解释性出现、as-built 段落人工对照代码、可变数字带核对基线，并核对状态索引和发布证据。`pnpm ci:unit:docs-freshness` 只能覆盖其中的机检项，不能替代语义审查。

议题 #996 的版本回归同时覆盖 Skill 中的「当前主线」和「最新基线为」等当前 schema 声明，并保留明确历史记录；可复用 Skill 优先链接同 checkout 的 schema 基线与 `SCHEMA_VERSION`，不复制临时工作树状态。CLI 端点存在不代表请求体合法：`pnpm ci:unit:management-skill` 在原 Python 回归之外，用真实 Zod 契约检查分层提示词 `instructions_mode`、`acknowledge-builtin` / `reset-instructions` 与已移除的旧同步入口（#1888）。两套入口均由现有 [CI workflow](../../.github/workflows/ci.yml) 的 docs-freshness job 调用，不以静态对账代替实际 Actions 结果。

**可变数字的时效要求（人工项）**：env 默认值、阈值、上限、超时、计数、池大小、冻结额度这类会随代码变化的值，只能二选一——写核对基线（`main <sha>` 或 `YYYY-MM-DD`），或不复制数字、直接链接代码与权威文档（如 [`USAGE_LIMITS.md`](../USAGE_LIMITS.md)）。同一数字已存在于权威文档时，其他文档应链接而不复述。禁止「未注明基线的默认值」这类无归属写法；这类漂移机检抓不到，实测案例是默认请求额度从 500 改为 0 后，一份标了基线但正文复述旧数字的文档在门禁全绿的情况下过期了一整轮。

## 6. 变更验收输出

完成架构或安全边界变更时，交付摘要至少说明：

- 改动文件、受影响的架构视图和 ADR；
- 事实来源（代码、schema、OpenAPI、测试和必要的 issue）与任何日期未核实项；
- 已运行命令、环境前置条件、通过/跳过/未执行结果；
- 合法、非法、重复、冲突、超时、取消、重启和跨项目输入是否覆盖；
- 未实现或暂缓的边界、风险债务、后续 issue 和是否需要人工验收。

仓库开发 Skill [`architecture-doc-sync`](../../.agents/skills/architecture-doc-sync/SKILL.md) 将上述同步面和验收输出用于后续开发任务；它只治理仓库文档，不改变运行时。

Plan [冻结离线回放](../../agent-harness/plan-replay/README.md)锁定期望样本、摘要与逐例分母，失败/跳过不算通过。2026-10-31 根本地 normal→all7negative→normal 三次 replay 均 exit 0；当前 v2 单一 SQL/HTTP fixture 的 17 个 outcomes/traces 全匹配，七个注入故障均正确触发 gate 失败。`artifacts/plan-replay/report.json` 虽为 `passed=true`，但 provenance 是 dirty 的非 HEAD 提交，且结果不是 17 个独立测试；当时最终 combined CI 仍待核对，后续 #831 工程验收见上述摘要；未测模型指标为 `unknown`，不推导质量或成本收益。

发布末端恢复复用原冻结证据，必须先绑定同仓库正式发布运行、成功准备/签名阶段与 GitHub artifact 摘要，再独立执行回写/发布；不放宽原签名身份、不可变 tag 或 PR 检查。详见[恢复契约](../RELEASE_RUNTIME_IMAGES.md#恢复身份与原发布证据)，映射 FR-IMG-001 / NFR-OPS-003；合成回归不等于真实恢复证据。

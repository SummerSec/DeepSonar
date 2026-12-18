# 05 构建块与所有权

> 状态：**as-built**（#741）。列出四个应用、三个共享包和 Scheduler 域的责任边界及依赖方向；领域状态机由专题文档维护。
> 同步日期：2026-12-18

构建块按照“入口组装、领域负责规则、基础设施负责外部效果”分层。所有权以目录、注册入口和运行时依赖为事实；完整 bounded-context 说明见 [ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md](../ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md)。

## 应用和共享包

```mermaid
flowchart LR
    web[apps/web] -->|HTTP/WS 管理面| scheduler[apps/scheduler]
    scheduler <-->|设备准入、lease acquire/release| device[apps/device-broker]
    admission[apps/image-admission] -->|写 runtime_image* 管理表| pg[(PostgreSQL)]
    scheduler -->|读取 runtime_image* 状态| pg
    scheduler --> shared[packages/shared-types]
    scheduler --> runtime[packages/runtime-sandbox]
    runtime --> manual[packages/runtime-manual-contract]
    runtime --> shared
    runtime --> sandbox[OpenSandbox SDK/服务]
    admission --> manual
    device --> shared
```

| 构建块 | 所有权 | 输入/输出和依赖方向 |
| --- | --- | --- |
| `apps/scheduler` | HTTP/WS 管理面、Control API、数据库事务、Job/Attempt、Gateway、Evidence、Hub、Verify/Research/Report、审计和副作用 | 依赖三个共享包以及 PostgreSQL、Blob/S3、Provider、OpenSandbox、Device Broker；不被 Web 或 Agent 直接调用内部数据库 |
| `apps/web` | React 工作台、Canvas 显示、Job/Finding/Report 交互和 URL `tab` 视图 | 只调用 Scheduler 管理/流接口；依赖 `shared-types`，不挂载管理存储 |
| `apps/image-admission` | 镜像扫描、签名/身份校验、可信状态和准入目录 | 依赖 `runtime-manual-contract` 与 PostgreSQL；通过数据库表供 Scheduler 读取，不能改变 Job 快照或运行中 Attempt |
| `apps/device-broker` | 设备 rig 入口、设备 allowlist、短期 lease、设备事件 | 依赖 `shared-types`；不把 USB/特权设备直通 Scheduler 或沙箱 |
| `packages/shared-types` | Zod schema、Control/Capability/RepairFeedback、Canvas/图查询和协议常量 | 低层叶子包；不访问数据库、网络或外部副作用 |
| `packages/runtime-sandbox` | Provider-neutral runtime host、OpenSandbox 适配、Compose 网络规则和文件传输 | 依赖 shared types、运行时工具手册契约和 OpenSandbox SDK；只由 Scheduler 的执行路径驱动 |
| `packages/runtime-manual-contract` | 运行时工具手册的元数据/索引与镜像标签契约 | 无业务依赖；供镜像准入和沙箱校验共同读取 |

依赖方向禁止反向穿透：共享包不能依赖应用；Web、镜像准入和设备 Broker 不能成为第二 Scheduler；领域通过明确的服务接口和事务边界协作。若要新增能力，优先增加 Capability Pack 或域内实现，复用现有 Job/Attempt/effect、Control API、沙箱和审计。

## Scheduler 域所有权地图

| 域 | 所有的规则和状态 | 主要协作方向 |
| --- | --- | --- |
| `api-token` | 管理 API token 生命周期、hash/prefix 和作用域 | → auth、audit、project scope |
| `artifacts` | Artifact 版本、claims、evidence、relations 的内部写入真相 | → canvas、finding-verification、report |
| `audit` | 去凭据 append-only 审计投影 | ← 所有需要审计的域 |
| `auth` | 管理认证、Actor、项目/作用域钩子 | → project/task、job-control、audit |
| `canvas` | Canvas 节点、边、revision、广播和人消息的过程真相 | → event-ingestion、hub、job-lifecycle |
| `capability-pack` | Pack manifest、选择、组合校验和物化预览 | → platform-api、role-runtime-snapshot |
| `cli-capability` | 通用 CLI 能力目录、镜像兼容性、admission/freeze（例如文本搜索、JSON 查询、Git 等工具）；不等同于 Agent CLI selector | → capability-pack、role-runtime-snapshot、platform-api |
| `context` | 受限上下文、图查询和提示投影边界 | → hub、platform-api、verify、report |
| `credential` | Provider 凭据加密存储和安全管理投影 | → provider-adapter、role-runtime-snapshot、gateway |
| `dashboard` | 管理端聚合读取和运维视图 | → job、canvas、finding、report |
| `device` | 设备要求、Broker 认证、lease 和回收 | → job-attempt、dispatcher、device-broker |
| `event-ingestion` | 事件 envelope、dedup、Job sequence 和语义副作用事务 | → canvas、job-lifecycle、hub、audit |
| `extension-materialization` | 经准入的 CLI/Skill 扩展 materialization | → capability-pack、skill-source、runtime snapshot |
| `finding-research` | 语义 cluster、canonical anchor、relative priority 和研究审计 | → finding、report；不反向改变 Verify |
| `project-finding-research` | 特征/弱候选、操作员见证身份 manifest/mapping、CAS/freshness/撤销、持久关系 worker 与当前有界读取 | → finding、audit、settings 的维护 fence；当前强关系不发布，不认证外部官方来源 |
| `finding-verification` | Verify rounds、证据门、rework、needs_human、确认/驳回 | → artifacts、job-lifecycle、canvas |
| `hub-orchestration` | Hub eligibility、intent 校验、轮次和进展 | → context、job-lifecycle、canvas |
| `job-attempt` | Attempt、phase、effect pending/settlement、replay 和资源清理 | → dispatcher、sandbox、audit |
| `job-control` | 取消、恢复、重跑、人工路径等管理动作 | → job-lifecycle、job-attempt、canvas |
| `job-lifecycle` | Job 状态策略、claim/failure/timeout/orphan/reconcile | → attempt、dispatcher、hub |
| `language-server-capability` | 语言服务能力目录和准入描述 | → capability-pack、platform-api |
| `plan-protocol` | 用户 objective/路线 CAS、Plan v2/Result、lifetime 预算、依赖/实际输出及完成判据 | → platform-api、event-ingestion、hub-orchestration、job-control、canvas；复用既有 Intent materializer |
| `platform-api` | Job-scoped Control operation registry、token、动态接口和反馈 | → 所有允许 Agent 提案的域 |
| `platform-claims` | 平台级暂停/恢复等 claim | → dispatcher、settings、audit |
| `platform-updates` | 从 registry catalog 做平台版本/结构化 manifest 的只读发现，并写入 `platform_update_checks` 单例；不执行升级或 apply | → runtime-image、settings、audit；Web 只读展示管理员提示 |
| `project-knowledge` | #752 项目 Memory/Skill 的版本、来源、work、阶段分配、试验评测、审查结算、精确授权、usage/feedback 和持久 receipt；平台硬门在 Scheduler | → event-ingestion、job-lifecycle、shared-assets、platform-api、role-runtime-snapshot；Web 仅用管理 API。详见[项目知识专题](../PROJECT_KNOWLEDGE.md) |
| `project-agent-allowlist` | 项目 Agent CLI/Provider allowlist、默认选择和 Hub 安全目录；Job 创建时由 snapshot 域重新校验 | → role-runtime-snapshot、provider-adapter、platform-api |
| `project-skill-allowlist` | 项目 Skill 来源和选择约束 | → skill-source、extension-materialization |
| `project-task` | 项目任务入口、Canvas 根和 ingress 幂等 | → canvas、hub、job-lifecycle |
| `provider-adapter` | Provider/model 目录、兼容性和网关选择 | → credential、gateway、runtime snapshot |
| `program-eligibility` | 可信程序材料的操作员准入、append-only 评审、当前 Finding/Verify/Evidence 只读投影和历史失效 | → finding、finding-verification、audit；不认证外部官方来源，不授予执行权限 |
| `report-convergence` | 任务与单项报告冻结输入、版本、定稿引用、SARIF 和失败状态 | → context、canvas、research、shared-assets |
| `role-config` | 角色/项目候选配置和管理投影 | → runtime snapshot、auth |
| `role-runtime-snapshot` | 创建期 CLI、Provider、技能、镜像、网络、凭据和 knobs 快照 | → dispatcher、job-attempt；不拥有 Job 状态 |
| `runtime-image` | 运行时镜像目录、摘要、渠道、扫描和信任关联 | → image-admission、runtime snapshot、sandbox |
| `settings` | 平台配置和 guardrail 默认值 | → config、platform-claims、audit |
| `shared-assets` | 内容寻址、版本、作用域、配额、作业绑定、原引用校验和[人用目录分类](../SHARED_ASSET_BLOB_STORE.md#目录分类和更新)。[上传预留](../../apps/scheduler/src/domains/shared-assets/upload-storage.ts)管理配额与回收，[提交前复核](../../apps/scheduler/src/domains/shared-assets/write-access.ts)沿用现行权限。[识别线程](../../apps/scheduler/src/domains/shared-assets/recognition.ts)逐份运行[结构规则](../../apps/scheduler/src/domains/shared-assets/recognition-rules.ts)。补算和更正共用版本约束。Scheduler 计算有效值，Web [按需重查](../../apps/web/src/usePendingClassification.ts)待识别的分类，[目录分页](../../apps/web/src/shared-asset-directory.ts)只合并同一修订的相邻页 | → canvas、dispatcher、evidence |
| `skill-source` | Skill 来源、trusted/enabled 状态、选择和内容 hash | → platform-api、extension-materialization |
| `stream` | WS ticket、Evidence catch-up、过程流可见性和背压 | → evidence、auth、job-lifecycle |
| `system` | 健康、schema/启动检查和系统级装配 | → 所有应用基础设施 |
| `target-authorization` | Scheduler-owned 只读目标授权协议、平台配置 identity、freshness/binding/revision 和 Job grant 账本 | → project-task、role-runtime-snapshot、audit；不执行目标写入，客户端声明不能替代 authority |
| `transfer` | 项目包、消息与报告的来源映射、可选原件校验、作用域和审计 | → auth、project、shared-assets、audit |
| `worker-nodes` | 远程 Worker 注册、心跳和节点能力 | → dispatcher、runtime-sandbox、audit |

领域之间不共享私有表写入规则；跨域写入由拥有者提供事务入口。锁顺序、Canvas-first 规则和禁止的反向依赖以 [Scheduler bounded contexts](../ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md) 的锁序章节为单一权威。

### #778 适用证据离线 preflight

[capability-applicability](../../agent-harness/capability-applicability/README.md)是开发研究工具，消费现有 Job 字段的脱敏投影、完整知识目录和版本/CAS，再以 sidecar 作者条件及 expected/actual JSON 检查单案例一致性。它不连接数据库或执行 Skill；不增加账本、运行时路由、授权或推荐。FR-CAP-003/FR-CAP-004 的在线拉取与权限边界保持原实现；离线 compatible 不能替代这些边界。

### #778 离线审计构件

[capability-evidence](../../agent-harness/capability-evidence/README.md)从既有快照、usage、版本、事件与 receipt 导出生成 v2 可重建报告；选择声明按事件顺序展示，只关联同 Job/Attempt 的精确身份，不推断因果；属于开发研究工具，不挂运行时路由、不提供候选授权或执行入口。配置组合、拉取和模型反馈与独立质量分别呈现；后者目前未知。

### #778 在线条件建议与选择回执

`project-knowledge/skill-suggestions.ts` 在冻结目录与当前权限交集中读取本项目精确 Skill 的适用声明；纯规则比较当前 Job 条件，完整有界过滤后分页。`record_skill_choice` 复用 knowledge ingestion/receipt，宿主重新计算并锁定复查，实际 pull/usage/feedback 继续独立。没有新表、执行器或经验账本；其他源和 Pack 未评估。完整边界见[专题](../SKILL_SUGGESTIONS.md)。

## Pi runtime 与观测内存边界（#815）

Pi 的现行运行时所有权落在 `packages/shared-types/src/pi-extensions.ts`、`apps/scheduler/src/pi-extensions.ts` 和 `packages/runtime-sandbox`：平台注册表与镜像预装共同构成准入，Hub 只能选择已注册 ID；Job 创建时冻结 package/version/integrity/entry/workspace/image 兼容性，执行时用 `--no-extensions` 加显式 `-e` 物化 stub。Pi RPC 白名单、session identity、过程/大帧归档和 Gateway 路由仍由 Scheduler 的运行时路径拥有。RoleConfig 不再保存 `pi_extensions`，扩展选择属于能力组合和 Job snapshot。

当前根 checkout 已包含 `pi-observational-memory` 的 registry row、wrapper loader、冻结配置、Gateway workload、用量账本和 RPC/archive 边界；新 Job 仍须由 Hub 能力组合显式 opt-in，默认不启用。扩展及 wrapper 预装路径、Job snapshot 和 `--no-extensions` + 显式 `-e` 物化由 Scheduler/runtime-sandbox 共同持有。观测内存只属于 Job/current-session 上下文治理，不是 Fact、Evidence、Artifact、Finding 或报告的 authority，也不得形成跨 Job 读取路径；[ADR 0013](adr/0013-governed-pi-memory.md) 记录条件准入和独立启用门禁。

当前实现固定 canonical npm 包与入口，`requires_egress=false`、`requires_gateway=true`；以下约束由内核或 wrapper 守卫：

- 冻结 provider/model、私有设置、独立 `observational_memory` workload token 与显式有限 `total_requests`/`main_requests`/`background_requests` 分配；
- 强制 pending/unknown 结算、终态撤销、可见降级与多出口脱敏；
- 新 Job 从所选 `runtimeImage.image_version` 校验 OM 专属下限，运行时由 [pi-memory-image-guard](../../packages/runtime-sandbox/src/pi-memory-image-guard.ts) 在 Pi 启动/恢复前独立检查已安装包、入口与 wrapper。

实际本地 base 镜像的封装/RPC/guard 正负例及回归已通过，身份、场景与分母见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)；请求前 transport 与持久结算见 [Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。工程验收以 [#831 在 `fdb55a01` 的主线 Actions 记录](<../TASK_DISPATCH_ACCEPTANCE.md#831-engineering-acceptance-2026-11-01>) 及后续提交的 Actions 门禁为准；正式发布仍须独立核验，质量与成本收益保持 `unknown`。

## Job 恢复提示（#1126）

Web 的 Job 详情复用当前 `execution_state` 和效果记录，优先展示运行结论，并将字段路径、账本计数和错误原文收在默认折叠的维护者诊断中。恢复入口要求当前允许动作与操作者权限同时成立；权限或详情读取失败时不显示执行按钮。管理专用 `recovery-diagnostics` 保持原权限，`no_signal` 不决定普通用户的动作。组件回归已接入 `ci:unit:web-facts`（工程验收以最终 SHA 的 GitHub Actions 为准）。

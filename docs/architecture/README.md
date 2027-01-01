# DeepSonar 系统架构设计

> 状态：**as-built 与规范索引**。实现、规范和验证证据分别记录。
> 同步日期：2026-12-31

先读 [DESIGN 摘要](../../DESIGN.md)了解系统如何执行任务。要定位具体规则，按下表选择视图；要判断由谁维护，查[权威归属与迁移表](#2-权威归属与迁移表)。

## 1. 阅读路径与目录

- **了解系统**：[范围](02-context-and-scope.md) → [约束](03-constraints-and-principles.md) → [构件](05-building-blocks.md) → [正常链路](06-runtime-view.md#正常链路)。
- **落地需求**：[系统规格](01-system-specification.md) → [追溯矩阵](traceability.md) → 相关视图和专题 → 代码、数据库、OpenAPI 与测试。
- **评审安全边界**：[信任边界](10-security-and-trust-boundaries.md) → [接口](09-interface-specs.md) → [部署](07-deployment-view.md)。重点核对拒绝路径和效果未知时的处理。
- **修改架构**：先核对约束与 [ADR](adr/README.md)，再按[文档同步 Skill](../../.agents/skills/architecture-doc-sync/SKILL.md)更新受影响的需求和验证入口。

需求组织参考 ISO/IEC/IEEE 29148，视图借鉴 arc42 / C4，关注点分离参考 ISO/IEC/IEEE 42010。这些参考不代表已取得标准符合性认证。

| 文件 | 回答的问题 |
| --- | --- |
| [01 系统规格](01-system-specification.md) | 必须满足哪些功能、质量、接口和约束？ |
| [02 上下文与范围](02-context-and-scope.md) | 系统与谁交互？哪些事项不属于系统？ |
| [03 约束与原则](03-constraints-and-principles.md) | 谁拥有真相和执行权限？ |
| [04 质量属性](04-quality-attributes.md) | 如何观察安全、可靠性和性能？哪些结论缺少证据？ |
| [05 构件视图](05-building-blocks.md) | 应用、包和领域怎样分工？ |
| [06 运行时视图](06-runtime-view.md) | 正常流程、拒绝和故障怎样处理？ |
| [07 部署视图](07-deployment-view.md) | 如何部署？镜像和存储有哪些前提？ |
| [08 数据架构](08-data-architecture.md) | 数据、证据、事件和版本由谁维护？ |
| [09 接口规范](09-interface-specs.md) | 管理与 Job 控制入口如何授权、拒绝和去重？ |
| [10 安全与信任边界](10-security-and-trust-boundaries.md) | 不可信输入跨界时在哪里校验？ |
| [11 工程规范](11-engineering-specs.md) | 怎样验证变更、同步文档和发布？ |
| [12 风险与技术债](12-risks-and-tech-debt.md) | 哪些能力暂缓？哪些事实仍需验证？ |
| [追溯矩阵](traceability.md) | 需求如何对应视图、决策、代码和验收？ |
| [ADR 索引](adr/README.md) | 哪些取舍仍生效？哪些决定已被取代？ |

平台故障隔离见 [NFR-REL-009](01-system-specification.md#nfr-rel-009-平台故障隔离)和[完成回执专题](../REPAIR_FEEDBACK_DONE_REPAIR.md)。

## 2. 权威归属与迁移表

**代码、[schema](../../database/schema.sql)、[OpenAPI](../../apps/scheduler/src/openapi.ts) 与测试描述实现。已采纳 ADR 和规格描述要求。CI 运行与实测记录提供验证证据。** 文档描述错误时修文档；实现违反已采纳要求时登记缺陷，不改写要求迎合实现。

01 定义需求；[追溯矩阵](traceability.md)记录需求与实现、验收的映射；视图描述协作；专题记录其领域细则。下表中的数字指上节视图编号。旧 `docs/ARCHITECTURE.md` 已从主线清理，如需追溯可查 Git 历史。

| 主题 | 权威正文 / 细则 | 当前边界 |
| --- | --- | --- |
| 系统范围、角色与构件 | 02 / 03 / 05；[Scheduler 领域与锁序](../ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md) | 领域拥有规则，Scheduler 内核拥有调度与外部效果。 |
| 注意力与界面反馈 | NFR-UX-001；04；[工程评审](11-engineering-specs.md#11-注意力成本评审830) | 统一使用 [DESIGN 的注意力原则](../../DESIGN.md#核心理念优化人的注意力)。 |
| 数据真相、重建与保留 | CON-003；08；[schema](../../database/schema.sql)、[数据库操作](../../database/README.md)、[审计与证据留存](../AUDIT_EVIDENCE_RETENTION.md) | 基线、证据、事件与流分责；流量审计保留期内无大小上限流式落盘与两级保留期（#1768，schema 100）、Finding 数据面 6 项高频索引（#1795，schema 101）、共享资产按版本使用账本（#1807，schema 102）、项目目标驱动人工补充回复表 `project_goal_messages`（#1839，schema 103）、项目共享资产保留策略默认开启 90 天可恢复归档（schema 104）、10 个内置角色提示词按简化技术中文精炼（schema 105）、6 个内置业务角色补充 `### 底线原则`（含 `audit` 在目录存在 `vuln-definitions` / `vuln-definitions-*` 时核验与空目录兜底）及 `audit` / `hub_reason` 补充 Skill 阶段指引与 `required_skills` 提示（schema 106）、分离内置角色提示词只读代码基线与用户自定义覆盖层并按精确源版本 SHA-256 保全首跳升级（#1888，schema 107）、`task_reports` 与 `finding_reports` 新增可空 `openui_uri` / `openui_sha256` 保存已校验 OpenUI 交互式报告引用（#1909，schema 108）、`audit_logs` 写入收口至统一 `insertAuditLog` 原语并新增默认 `origin` 模式 `BEFORE INSERT` 对象 JSONB 触发器 `audit_logs_enforce_json_object`（#1976，schema 114，重建 `replica` 模式原样保留不可变历史畸形行）、`jobs` 新增行内存储生成列 `runtime_image_version_id` 与 `skill_observability_meta_json` 及部分覆盖索引 `jobs_runtime_image_version_idx` 以消除观测查询 TOAST 解压（#2008，schema 115）、人类侧风险统计与报告默认按项目 `minVerifySeverity` 收敛并排除驳回/归档/确认误报且更新 `report` 角色描述与内置提示词基线（#2011 阶段 1，schema 116），`shared_assets` 新增工件生命周期与语义标签列（`lifecycle`、`source_canvas_id`、`artifact_role`、`domain_tags_json`）并新增内容寻址外置冻结目录表 `shared_asset_frozen_catalogs`（#2013，schema 117）、语义事件去重与回执查询统一按 Job 隔离（#2030，schema 118），`shared_asset_project_policies` 新增两阶段清理天数 `canvas_artifact_retention_days`（默认 7）与 `archived_purge_days`（默认 30）并建 `shared_assets_archived_purge_idx` 部分索引支撑归档物理清理与安全孤儿 Blob GC（#2014，schema 119），`shared_asset_version_classifications` 收敛为单轨自动生效分类（移除 `corrections_json`，新增 `source` 与 `manual_override_json`，退役 `reclassify` 与后台补算，#2015，schema 120）、永久删除授权与审核保留、孤儿对象对账和 CAS 卷空闲记录（#2147，schema 121）；Job 与画布、Finding 同项目，节点与 Job、边与两端节点同画布（#2063，schema 122）；镜像扫描租约、心跳和写入校验（#2049，schema 123）；工作区快照孤儿内容隔离与版本审计索引（#2042，schema 124）、跨画布去重簇的项目唯一性与主记录移交（#2101，schema 125）、人工知识访问日统计（#2120，schema 126）；历史事实不因当前契约变化而改写。 |
| 生命周期与效果结清 | FR-JOB-005 / FR-JOB-006；06 / 08 / 10；[生命周期](../AGENT_REPAIR_LIFECYCLE.md)、[单条效果结清](../../deploy/README.md#管理-api-的单条效果结清1002-p1-9) | Job/Attempt、精确清理、恢复与见证分离；未知效果不得自动重放。 |
| 调度与任务队列退役 | FR-TASK-008 / NFR-REL-001；06；[删除专题](../PROJECT_TASK_QUEUE.md)、[ADR 0026](adr/0026-remove-project-task-queue.md) | 持久公平领取，有界唤醒；普通调度和任务执行门替代项目等待队列。 |
| 任务环境与终态快照 | FR-TASK-001 / FR-JOB-009；[环境读取](../../apps/scheduler/src/domains/project-task/project-environment.ts)、[快照归档](../../apps/scheduler/src/domains/job-lifecycle/terminal-snapshot.ts) | 显式软件环境优先，未声明时读项目默认并冻结（#1320）；终态快照第一阶段双写，不切读、不补全历史（#1313）。 |
| 控制接口与修正 | 09 / 10；[完成回执](../REPAIR_FEEDBACK_DONE_REPAIR.md)、[平台门禁出口](../AGENT_REPAIR_LIFECYCLE.md#kernel-平台门禁出口1002-p0-3) | 严格拒绝、同会话修正、持久回执；非只读授权控制面 Job 注入受治理 HTTP 包装 `deepsonar-ctl`（同走 Job Control API，严禁自动重放 POST，不构成第二通道，#1819）；接收回执不代表效果结算。 |
| 人工等待与续做 | FR-CTRL-004 / FR-CTRL-006 / FR-WEB-003；06 / 08 / 09；[人工续做](../HUMAN_CONTINUATION.md)、[ADR 0025](adr/0025-restricted-human-session-import.md) | 结构化请求、确定性只读 OpenUI 简报与可选 `openui_form` 引导（#1959，区分简报与逐字原文）、晚回复、受限会话导入；回复或 ACK 不授予完成。 |
| PTY 清理与内部摘要续做 | FR-JOB-005；[PTY 清理](../AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)、[SQL 摘要](06-runtime-view.md#内部平台状态摘要的断点续做1181)、[原生摘要](06-runtime-view.md#内部只读原生会话续做1181) | 清理诊断不授权续做。原生续做限已认证管理员授权一次的固定内部只读 Pi/Claude 摘要；不自动重跑业务 Job。 |
| CLI 与运行上下文 | 05 / 06 / 09；[CLI 适配器](../AGENT_CLI_RUNTIME_ADAPTERS.md)、[上下文](../AGENT_RUNTIME_CONTEXT.md)、[Profile](../AGENT_RUNTIME_PROFILES.md)、[Pi RPC](../PI_RPC_PAYLOAD_LIMITS.md) | 原生适配器、快照、失败、归档与上下文各有明确边界。 |
| 模型与凭据 | FR-CRED-002；[运行时凭据与 CLI](06-runtime-view.md#凭据与-cli-解析757)、[Provider 契约](../PROVIDER_ADAPTER_MODEL_DESCRIPTOR.md)、[创建冲突](09-interface-specs.md#项目默认模型与创建冲突966) | 先按授权选账号，再解析 CLI；项目配置、冻结 Job 和历史账本不混写。 |
| Model Gateway | FR-CRED-003 / FR-CRED-004；06 / 08 / 09 / 10；[透明传输](../MODEL_GATEWAY_TRANSPARENCY.md)、[ADR 0017](adr/0017-transparent-gateway-settlement.md) | 原字节传输与结算分离；额度咨询无锁、无预留；结算探针 `404` 不提供可重试证明。 |
| Pi 模型预算与观测记忆 | FR-CAP-009 / FR-JOB-009 / FR-JOB-013 / FR-JOB-014；[Pi 预算与恢复](../PI_MODEL_BUDGET_RECOVERY.md)、[观测记忆](../PI_OBSERVATIONAL_MEMORY_INTEGRATION.md)、[ADR 0013](adr/0013-governed-pi-memory.md) | 冻结预算、独立 workload 与脱敏；模型和成本收益须独立验证。 |
| 镜像与部署 | NFR-OPS-001 / FR-IMG-001 / FR-IMG-002 / FR-IMG-003 / FR-IMG-005；07；[镜像目录](../RUNTIME_IMAGE_REGISTRY_CONTRACT.md)、[部署](../ONE_CLICK_DEPLOYMENT.md)、[发布](../RELEASE_RUNTIME_IMAGES.md)、[退役](../DEPRECATIONS.md) | 不可变 digest、准入和退休；官方目录同步 `versions[].tools` 入库 `tools_json`，本地登记改用零进程 `docker create/cp/rm` 探测与权威摘要校验，工具名保持按需查询（#1815）；提供宿主机白名单单工具直接调用观测（零原始命令落库）、Agent 非阻塞需求认同与人工审议（#1957，schema 112）；目录或源码状态不代表正式产物可用。 |
| 共享文件分类和更新 | FR-ASSET-004，05 / 06 / 08 / 09 / 10，[目录分类](../SHARED_ASSET_BLOB_STORE.md#目录分类和更新)、[ADR 0033](adr/0033-shared-asset-on-demand-delivery.md) | 独立解析线程按版本保存建议与人工更正（含 `HarmonyOS` 人工平台、`DELETE X-Expected-Version-Id`、审计证据规则与有界头部采样、业务标签精确筛选及管理员全局重算入口，#1806 / #1813）；支持按版本使用账本与默认开启（90 天）的可恢复保留归档（#1807 / #1814，schema 104）；Web 已接入多维筛选、精确/建议切换、详情更正、原地换版、三页深页窗口与「用于任务」入口；自动识别保持建议层。 |
| 共享资产版本、按需供给、消息、报告与项目包 | FR-ASSET-001 / FR-ASSET-003 / FR-CANVAS-004 / FR-CTRL-001 / FR-CTRL-004 / FR-RPT-001 / FR-RPT-002 / FR-XFER-001 至 003 / NFR-SEC-001 / CON-009，05 / 06 / 08 / 09 / 10，[ADR 0032](adr/0032-shared-asset-version-references.md)、[ADR 0033](adr/0033-shared-asset-on-demand-delivery.md)、[复查与迁移](../SHARED_ASSET_BLOB_STORE.md#按原消息查阅附件1649) | 按 Job 冻结候选上限与可选 `shared_asset_inputs[]`，非消费隔离角色零盲挂、普通 Worker 有界预绑定并在交付后补记，删除路径补查冻结快照防误删（#1817）；运行中经 `list_shared_assets` / `request_shared_asset` 与 `job_attempt_effects` 按需发布至双运行时 `published/` 只读子树；报告引用须核对已确认交付证据；消息与报告各自固定版本，项目包保留来源，打开原件时重新判权。 |
| OpenSandbox 与安全资源 | IR-001 / IR-003；06 / 07 / 10；[SDK 与资源](../OPENSANDBOX_1_2_UPGRADE.md)、[设备](../DEVICE_ACCESS.md)、[共享资产](../SHARED_ASSET_BLOB_STORE.md) | 资源 init、鉴权和创建熔断分开；只读探活先于凭据写入，未知写入不重试；支持一次性沙箱受控 `MITM_CA_STABILIZE_WINDOW=0`、默认启用的无凭据纯净预热池（借出即焚，容量配置与关闭方式见 [`config.ts`](../../apps/scheduler/src/config.ts)，#1791 / #1819）、确定性只读共享资产 CAS 卷（Scheduler 运行期默认接线与定时 GC）与内存 USTAR tar 上传原语（#1797 / #2014）。 |
| 全局 Git Skill 源 | IR-007 / FR-CAP-003 / FR-KNOW-002；[候选数据](08-data-architecture.md#skill-源已批准目录与候选960)、[审批接口](09-interface-specs.md#全局-skill-源候选审批960) | 官方发行目录自动发布。第三方沿用精确候选审批。旧 Job 保留冻结版本。 |
| 项目 Memory / Skill | FR-KNOW-001 / FR-KNOW-002；06 / 08 / 09 / 10；[项目知识](../PROJECT_KNOWLEDGE.md) | 显式沉淀（短标签拆分）、中英文分词检索、L0→L1→L2 混合 Skill 路由与非阻塞过程审计（#1873 / #1875，统一覆盖非 `trial` 授权 Job，保持项目 Memory 隔离与零沙箱预物化）、`pull_skill` 同源 `required_skills` 依赖提示（#1885，精确 `id`/`name` 匹配、不自动拉取、不增写 usage）、同项目有界目录摘要（跨项目零 CAS 读隔离）、Hub 首轮复用基线（#1790 / #1793）、人类维护、软件版本过滤、按版本反馈及可恢复下架。旧采集和批量整理退役，`backfill` 只读历史；[ADR 0023](adr/0023-project-knowledge-collection.md)和 [ADR 0024](adr/0024-project-knowledge-batching-admission.md)记录历史批量路径。 |
| 可信目标与评审 | FR-TASK-006 / FR-TASK-007 / FR-FIND-008；[目标授权](adr/0011-trusted-target-authorization.md)、[任务下发](../TASK_DISPATCH_ACCEPTANCE.md)、[程序资格](../PROGRAM_ELIGIBILITY.md) | 只读 authority、目标 grant、技术 Verify 与提交资格互不替代。 |
| Plan v2 与覆盖前沿 | FR-CAP-006 / FR-HUB-002 / FR-HUB-003 / FR-HUB-004 / FR-HUB-005 / FR-CANVAS-005；[ADR 0012](adr/0012-plan-v2-execution.md)、[ADR 0029](adr/0029-coverage-frontier-and-convergence-mode.md)、[ADR 0030](adr/0030-plan-v2-autonomous-dag-and-attestation-gate.md)、[Plan 专题](../PLAN_GAP_PROJECTION.md) | 目标 CAS 与内核默认预算自主 DAG、独立 `require_operator_attestation` 签收门、原累计预算、依赖、沙箱 `/workspace/...` 输出原子留存与前置 `RepairFeedback`（#1961 / #1962）、完成门、Canvas 级定列覆盖前沿及项目级只读共享覆盖面视图（#1864，独立盲审作用域禁止 `scope: "project"` 读取；不替代 Verify 与 goal_review）；旧写入契约仅作历史。 |
| Finding 去重与强关系 | FR-RSCH-001 / FR-FIND-007 / FR-FIND-009；[研究](../PROJECT_FINDING_RESEARCH.md)、[去重策略](../../apps/scheduler/src/domains/finding-research/policy.ts)、[ADR 0014](adr/0014-operator-finding-identity.md) | 去重按项目，画布只返回本画布成员使用的组；CJK 文本零交集不合并。技术验证、处置及公开强关系质量独立。 |
| 技术验证、形式化门禁与人工处置 | FR-VERIFY-002 / FR-VERIFY-005 / FR-VERIFY-007 / FR-WEB-003 / FR-FACT-003；[人工确认漏洞](09-interface-specs.md#人工确认漏洞存在1264)、[Vulnology 运行基线](07-deployment-view.md#scheduler-内置-vulnology-运行基线1581)、[证据追踪](../EVIDENCE_TRACE.md) | 人工 `confirmed_vuln` 不改 Verify；Vulnology 默认启用平台自动组装与分级 fail-open（全局维持观察模式，管理员复核备注不绕过门禁，#1809 / #1816）；支持 `platform_verifier` 真证据派生与 CAS Blob 摘要权威锚定（#1863）、内嵌 Lean `4.37.1` 与 `cas_blob` / `--blob-dir` 隔离补强（#1865 / #1870），发现详情常显形式化验证未执行/关闭状态（#1858）；安全候选实施三类安全 profile 准入门禁与 `observed_impact` 门禁（停止 CVSS 覆盖显式定级，#1857），落地独立验证触发三分法与硬依赖三层状态边界（#1860），并将确定性 PoC 验证器接入 `dispatcher.ts` 执行主循环，#2056 补齐生产托管执行器启动注册与无执行器 `blocked` 门禁（非重放/越权/未授权错误返回 `blocked` 不回退 LLM，真实沙箱/模型收益仍为 `unknown`，#1818 / #1862 / #2056）；按权限读取逐次处置和对应证据。 |
| 项目列表日期筛选 | FR-WEB-005，[时间口径](09-interface-specs.md#项目列表日期筛选1747) | 任务按创建、报告按生成、风险按首次发现时间查询。 |
| 任务报告 | FR-RPT-001；08 / 09；[报告读者口径](09-interface-specs.md#任务总报告的读者口径125012512026-11-24) | 报告基于冻结输入（单项 `finding_report` 默认走免 LLM 沙箱确定性直出快速路径，#1796）；支持可选 OpenUI 交互式报告与零外链离线交互 HTML 导出（#1909 / #1911，schema 108；`GET /findings/:id/reports` 已返回 `openui_uri`/`openui_sha256`，#1960；失败或历史报告回退 Markdown）；可信结果与审计投影全部在不可信正文之前。 |
| 项目目标驱动与交付摘要 | FR-TASK-009；08 / 09；[ADR 0034](adr/0034-project-goal-autodispatch.md)、[专题文档](../DELIVERY_AUTOMATION.md) | 零手工规则的单项目目标驱动（10 态槽位与解耦于 `maxConcurrentJobs` 的同时在途任务上限 `max_concurrent_tasks` #1970、`goal_dispatcher` 受治理控制面含开放配置危害披露与 `supersede_blocked_task` 授权内自愈 #1972、同错连续熔断自动暂停与人工恢复重置 #1819、目标轮次人工补充回复与立即重评（#1839，schema 103）、首屏确定性 OpenUI 评估卡片与 `findings:read` 门控发现摘要、多入口长目标创建及无画布运行详情目标回复框与内联并发任务上限）及 Phase 2 只读基线核对摘要；旧手工规则整套退役。另提供 `GET /dashboard/summary-audit` 人类可读只读状态摘要审计视图（#1967，`read_only: true`），区分持久化提示词字节、持久化 `project_summary` 重序列化字节、提供方输入用量与不可取得费用，标记截断/遗漏/陈旧/失败并按 `projects:read` / `tasks:read` / `findings:read` 裁剪发现分段与截断计数，不返回原始内容或改动调度决策/提示词。 |
| 工程验收、风险与发布 | 11 / 12；[仓库规则](../../AGENTS.md)、[发布证据](../RELEASE_RUNTIME_IMAGES.md)、[CI 成本](../CI_COST_ACCEPTANCE_992.md) | 最终 SHA 的工程检查（含双层全仓 SQL 门禁、生产空 `catch` 守卫、前端响应校验与清零后的 `ci-test-hook` 棘轮，#1801–#1804）、独立质量、实机和发行分别留证。 |

## 3. 状态与编号

每篇架构文档前 12 行必须有 `> 状态：...` 与 `> 同步日期：YYYY-MM-DD`。日期表示最近一次事实核对，不因措辞调整刷新。文档级 as-built 不表示当前环境中的检查全通过；正文必须指出未交付能力和证据缺口。

视图编号不重排。需求用 `FR-域-NNN`、`NFR-属性-NNN`、`IR-NNN`、`CON-NNN` 分类。以 `### ID`（可附中文题名）在 01 定义一次；记录要求、理由、代码、实现状态与验证证据。编号不得复用。废弃条目保留「实现状态：已废弃」和取代者，并登记到 `docs-freshness.test.ts` 的 `DEPRECATED_REQUIREMENT_IDS`。

追溯矩阵为五列：需求 ID、架构视图、ADR、代码入口、验收。每个需求恰好一行，首列为裸 ID。不适用 ADR 填 `—`；验收不得留空，无自动测试时写人工检查步骤与执行状态。ADR 可留编号空缺；原决策日期与回填日期分开。

配置值说明护栏，不能证明服务水平。分别记录质量目标、测量环境、方法和证据；默认值尽量引用机器契约。

## 4. 维护与验证

1. 功能、领域、API、schema、状态机、运行时或权限变化时，执行[开发文档同步 Skill](../../.agents/skills/architecture-doc-sync/SKILL.md)。同一变更更新受影响的需求、关系、视图和摘要。无文档影响时说明核对范围和理由。
2. 新取舍或推翻旧取舍才新建 ADR。保留旧决策正文，用状态与引用说明取代关系。
3. 运行 `pnpm ci:unit:docs-freshness` 检查状态日期、路径、脚本、已删机制、需求、矩阵覆盖和 AGENTS/CLAUDE 同步。另行核对标题锚点、外部链接、代码符号与语义。
4. 运行 `pnpm ci:unit:file-size` 检查门禁代码体量。按变更面加跑行为测试；文档测试不能代替越权、恢复或幂等的行为验证。
5. 发版按[发布前文档保鲜](../../AGENTS.md#发布前的文档保鲜发版硬门)核对。存在文档不等于镜像构建、验签或正式发行成功。

## 5. 实施记录

#741、#742 与 #744 建立了当前目录、十二视图和需求追溯。后续架构取舍见 [ADR 索引](adr/README.md)，历史功能和版本变更见 [`CHANGELOG.md`](../../CHANGELOG.md)。单次 PR 的 CI 结果留在对应运行记录，不在此索引追加流水账。

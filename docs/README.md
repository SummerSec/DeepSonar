# DeepSonar 文档索引

> 状态：**现行文档与历史资料索引**。代码实现、工程验收、独立质量验收与正式发行分别记录。
> 同步日期：2026-12-28

| 你要解决的问题 | 阅读顺序 |
| --- | --- |
| 第一次运行平台 | [选择体验或真实执行](../README.md#快速开始) → [部署与登录](ONE_CLICK_DEPLOYMENT.md#登录) → [检查服务](../README.md#常用运维命令) |
| 如何按日期查任务、报告和风险？ | [日期选择](UI_DESIGN_SPEC.md#列表筛选栏) → [查询口径](architecture/09-interface-specs.md#项目列表日期筛选1747) |
| 任务为什么没完成？ | [任务判据](TASK_GOAL_REVIEW.md) → [结果声明](TASK_OUTCOME_REPORT.md) → [完成回执](REPAIR_FEEDBACK_DONE_REPAIR.md) |
| 执行中断后能否继续？ | [生命周期与恢复](AGENT_REPAIR_LIFECYCLE.md) → [人工续做](HUMAN_CONTINUATION.md) → [审计与证据](AUDIT_EVIDENCE_RETENTION.md) |
| 修改代码前要核对什么？ | [仓库规则](../AGENTS.md) → [设计摘要](../DESIGN.md) → [系统架构设计](architecture/README.md) → [风险与技术债](architecture/12-risks-and-tech-debt.md) |
| 哪些变更已正式发布？ | [变更记录](../CHANGELOG.md) → [发布证据](RELEASE_RUNTIME_IMAGES.md) → [GitHub Releases](https://github.com/SummerSec/DeepSonar/releases) |

## 状态图例

| 状态 | 含义 |
| --- | --- |
| **as-built** | 记录当前实现；不表示生产实测、模型质量或本次 CI 通过。 |
| **规范** | 记录必须满足的要求；实现不符时登记缺陷。 |
| **部分落地** | 正文区分已交付部分和待交付范围。 |
| **历史** | 保留当时的设计、评审或发布基线；不得当作现行契约。 |

## 系统架构设计

| 文档 | 查什么 |
| --- | --- |
| [架构总索引](architecture/README.md) | 按主题查权威正文，按问题查十二视图。 |
| [系统规格](architecture/01-system-specification.md)与[追溯矩阵](architecture/traceability.md) | 从需求 ID 查实现位置、验收与对应决策。 |
| [ADR 索引](architecture/adr/README.md) | 查关键取舍、状态与取代关系。 |
| [工程规范](architecture/11-engineering-specs.md) | 查注意力成本、变更验证、CI 路由和发布前检查。 |
| [界面设计规范](UI_DESIGN_SPEC.md) | Web 设计与评审必读：深浅外观、排印、沉浸光感、OpenUI 设计风格、交互、动态画布和预览检查。 |

## 契约与 as-built

### 任务、知识和交付

| 文档 | 查什么 |
| --- | --- |
| [任务下发 Skill](../skills/deepsonar-management/SKILL.md)、[目标授权](TARGET_AUTHORIZATION.md)、[验收矩阵](TASK_DISPATCH_ACCEPTANCE.md) | 任务契约、只读目标授权、创建前检查与评审边界。 |
| [研究候选准入](TASK_OUTCOME_ADMISSION.md)、[非 Finding 结果评审](TASK_RESULT_REVIEW.md) | 通用任务完整性门、结构化研究候选准入与非 Finding 交付/负结果评审。 |
| [目标环境](PROJECT_KNOWLEDGE.md#按适用软件版本检索1219)、[终态快照归档](../apps/scheduler/src/domains/job-lifecycle/terminal-snapshot.ts) | 任务显式环境优先于项目默认，环境随 Job 冻结（#1320）；`job_snapshots` 第一阶段只做终态双写，不替换读路径（#1313）。 |
| [任务调度](architecture/06-runtime-view.md#持久跨项目公平领取1118)、[项目任务队列退役](PROJECT_TASK_QUEUE.md) | 调度配额、并发、持久公平领取与暂停；旧项目队列的历史边界见 [ADR 0026](architecture/adr/0026-remove-project-task-queue.md)。 |
| [Plan v2](PLAN_GAP_PROJECTION.md)、[任务判据评审](TASK_GOAL_REVIEW.md) | 操作员目标、累计预算、留存输出与完成门。离线回放见 [Plan replay](../agent-harness/plan-replay/README.md)。 |
| [项目知识](PROJECT_KNOWLEDGE.md) | 任务收尾显式沉淀、人类维护和卡片、软件版本过滤、按版本反馈、阅读/采纳与 [L0→L1→L2 混合 Skill 路由](PROJECT_KNOWLEDGE.md#混合-skill-路由18732026-12-26)（#1873 / #1875 / #1885，多词检索、动态下一步 `note`、`pull_skill` 同源 `required_skills` 提示与非阻塞过程审计）。自动下架可在符合条件时恢复；旧批量整理退役，`backfill` 只读历史。 |
| [官方 Skill 发行目录](architecture/07-deployment-view.md#官方-skill-发行目录1478) | Scheduler 随包离线引导、跨版本检查、限流退避和失败保留。 |
| [Skill 条件建议](SKILL_SUGGESTIONS.md)、[能力证据检查](../agent-harness/capability-evidence/README.md)、[适用证据检查](../agent-harness/capability-applicability/README.md) | 精确版本匹配和选择回执；离线工具不证明真实模型收益。 |
| [审计范围、证据可见性与留存](AUDIT_EVIDENCE_RETENTION.md) | 审计写入与 append-only、证据可见性（`BLOB_DIR` / 4415）、人工续做封存限制与受管网络流量审计无上限流式采集、两级保留期、物理清理及懒加载（#1484 / #1546 / #1567 / #1768）。 |
| [Finding 查询与研究](PROJECT_FINDING_RESEARCH.md)、[去重实现](../apps/scheduler/src/domains/finding-research/policy.ts)、[离线评估](PROJECT_FINDING_EVALUATION.md) | 项目级聚类与 CJK 分词护栏；来源、独立技术验证与人工处置不合并。独立质量与公开强关系不由工程验收证明。 |
| [人工确认漏洞](architecture/09-interface-specs.md#人工确认漏洞存在1264)、[证据追踪](EVIDENCE_TRACE.md)、[程序资格](PROGRAM_ELIGIBILITY.md) | 人工 `confirmed_vuln`、逐次处置证据、Fact 用途和 Artifact 字节来源；三者不代替平台技术验证。 |
| [任务总报告](architecture/09-interface-specs.md#任务总报告的读者口径125012512026-11-24)、[任务结果声明](TASK_OUTCOME_REPORT.md) | 先给平台结论，再给审计和原始投影；可信区块全部置于不可信正文之前。支持 OpenUI 交互式报告与零外链离线交互 HTML 导出（#1909 / #1911，schema 108）。 |
| [项目目标驱动与交付摘要](DELIVERY_AUTOMATION.md) | 零手工规则的单项目目标驱动（[ADR-0034](architecture/adr/0034-project-goal-autodispatch.md)）、10 态槽位、受治理 `goal_dispatcher` 控制面、同错连续熔断（#1819）、目标轮次人工补充回复/立即重评（#1839，schema 103）、首屏确定性 OpenUI 评估卡片与多入口长目标创建，以及 Phase 2 只读基线核对与共同平台阻塞归并。 |

### 运行、恢复和接口

平台故障的职责与验收见 [NFR-REL-009](architecture/01-system-specification.md#nfr-rel-009-平台故障隔离)。

| 文档 | 查什么 |
| --- | --- |
| [可信内核](AI_NATIVE_TRUSTED_KERNEL.md)、[Scheduler 领域边界](ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md) | 可信内核的现行边界、演进范围、领域所有权与数据库锁序。 |
| [Agent CLI 适配器](AGENT_CLI_RUNTIME_ADAPTERS.md)、[运行上下文](AGENT_RUNTIME_CONTEXT.md)、[运行时 Profile](AGENT_RUNTIME_PROFILES.md) | 受治理 CLI（Pi、DSH）的能力、失败来源、提示注入、快照、归档与历史 CLI 只读解码范围。 |
| [人工断点续做](HUMAN_CONTINUATION.md)、[Job 修复与生命周期](AGENT_REPAIR_LIFECYCLE.md) | 人工请求、等待、晚回复、清理、授权和恢复；与内部只读摘要的续做分开。 |
| [PTY 清理](AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)、[内部原生摘要续做](architecture/06-runtime-view.md#内部只读原生会话续做1181) | PTY 退出和清理证据不授予续做权；Pi/Claude 固定内部只读摘要须经管理员显式授权一次。 |
| [完成修正回执](REPAIR_FEEDBACK_DONE_REPAIR.md)、[验收边界](REPAIR_FEEDBACK_ACCEPTANCE.md)、[CLI 回归矩阵](REPAIR_FEEDBACK_CLI_MATRIX.md) | Control 拒绝、持久回执、修正预算与下一步；回执不等于效果或完成。 |
| [凭据与模型契约](PROVIDER_ADAPTER_MODEL_DESCRIPTOR.md)、[用量限制](USAGE_LIMITS.md)、[Gateway 透明传输](MODEL_GATEWAY_TRANSPARENCY.md) | 模型及凭据准入、额度与结算。额度查询无锁且不预留；Pi 与 DSH 的结算探针 `404` 不证明请求未开始。 |
| [Pi 模型预算与截断恢复](PI_MODEL_BUDGET_RECOVERY.md)、[Pi RPC 大载荷](PI_RPC_PAYLOAD_LIMITS.md) | 冻结预算、截断恢复、归档与受权限保护的回读。 |
| [Pi 观测记忆集成](PI_OBSERVATIONAL_MEMORY_INTEGRATION.md)、[Gateway 结算](PI_OBSERVATIONAL_MEMORY_GATEWAY.md)、[RPC](PI_OBSERVATIONAL_MEMORY_RPC.md) | 独立 workload 的准入、额度、脱敏和镜像验收；会话记忆不是项目知识或完成证据。 |
| [语言服务器](LANGUAGE_SERVER_CAPABILITIES.md)、[通用 CLI](CLI_CAPABILITIES.md)、[REA CLI](REA_CLI_CAPABILITIES.md)、[扩展物化注册表](EXTENSION_MATERIALIZATION.md) | 能力发现、扩展/工具物化冻结、镜像依赖、准入与失败边界；发现不授予权限。 |

### 部署、镜像和运维

| 文档 | 查什么 |
| --- | --- |
| [一键部署](ONE_CLICK_DEPLOYMENT.md)、[部署与维护升级](../deploy/README.md)、[隔离升级演练](../deploy/UPGRADE_REHEARSAL.md) | Compose 安装、就绪条件、升级、回滚、人工效果结清与证据范围。 |
| [数据库操作](../database/README.md)、[候选库回收](../deploy/GENERATION_GC.md) | 基线重建、验证与安全回收；当前 schema 编号查[代码](../apps/scheduler/src/schema-version.ts)。 |
| [发布与运行镜像](RELEASE_RUNTIME_IMAGES.md)、[失败发布恢复](runbooks/failed-release-tag-recovery.md)、[镜像目录](RUNTIME_IMAGE_REGISTRY_CONTRACT.md)、[退役](DEPRECATIONS.md) | 发布硬门、不可变产物、失败 tag 应急恢复、签名、镜像准入与退休边界。独立核对正式发行与生产部署。 |
| [启动进度与拉取排障](runbooks/runtime-image-pull-partial-failure.md)、[运行镜像治理](RUNTIME_IMAGE_GOVERNANCE_979.md)、[契约部署与自检](RUNTIME_IMAGE_CONTRACT_DEPLOY.md)、[角色镜像矩阵](RUNTIME_ROLE_IMAGE_MATRIX.md)、[工具链](RUNTIME_TEST_TOOLCHAINS.md)、[工具手册](RUNTIME_TOOL_MANUALS.md) | 镜像角色、构建前置、部署生效与启动校验、验证工具及离线说明书。 |
| [共享文件分类和更新](SHARED_ASSET_BLOB_STORE.md#目录分类和更新) | 独立解析线程、审计证据类规则与有界头部采样、业务标签精确筛选与管理员全局重算（#1806 / #1813）、按版本使用账本与默认开启（90 天）的可恢复保留归档（#1807 / #1814，schema 104）、`DELETE X-Expected-Version-Id` 与快照删除保护（#1817）、Web 分类更正/原地换版/三页深页窗口与「用于任务」入口、阶段 B 有界作业选择与阶段 C 按需只读交付；自动识别维持建议层。 |
| [OpenSandbox](OPENSANDBOX_1_2_UPGRADE.md)、[共享资产](SHARED_ASSET_BLOB_STORE.md)、[消息附件](SHARED_ASSET_BLOB_STORE.md#按原消息查阅附件1649)、[报告引用](SHARED_ASSET_BLOB_STORE.md#按报告版本复查)、[跨实例迁移](SHARED_ASSET_BLOB_STORE.md#跨实例带走引用或原件)、[历史卷归属核对](SHARED_ASSET_BLOB_STORE.md#历史-docker-卷只读归属核对1489)、[镜像部分拉取失败](runbooks/runtime-image-pull-partial-failure.md) | SDK、鉴权与创建熔断；[1.3.2 全组件升级](OPENSANDBOX_1_2_UPGRADE.md#全组件-132-成组同步升级与验收1693)、[1.3.1 Server 升级与恢复边界](OPENSANDBOX_1_2_UPGRADE.md#server-131-升级与-linux-宿主端口冲突验收1645)及 [1.3.0 验收](OPENSANDBOX_1_2_UPGRADE.md#正式版-130-兼容性验收1485)；资源准入、共享卷归属和恢复操作。 |
| [CI 成本验收](CI_COST_ACCEPTANCE_992.md)、[运行镜像构建量测](RUNTIME_BUILD_TIMING.md)、[集成测试池收尾](INTEGRATION_POOL_TEARDOWN.md) | 测试分片和构建样本的观测范围；不以少量样本推导提速或替代验收。 |

## 进行中 / 部分落地

| 文档 | 已有能力和缺口 |
| --- | --- |
| [三大 100× 性能与可靠性优化提案](PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md) | **部分落地（`v0.9.0` 已合入首轮 6 项工程 PR，`v0.9.1` 续落 4 项目标 C 扫雷与门禁清库 PR，`v0.10.1` 续落控制面加速、预热池默认启用、镜像工具清单入库、共享资产绑定收敛与托管确定性复现原语/实证门禁，原 `v0.10.0` 标签未发布，`v0.10.3` 标签因 `kali-minimal` 多架构标签聚合超时未产出正式 Release，`v0.10.4` 替代 `v0.10.3` 并续落混合 Skill 路由、角色提示词精炼、Skill 目录 `v6`、CI 分片均衡与 Kali 发布修复；线上与真实模型收益待独立实测）**。已完成 `v0.9.0` 的目标 B 启动加速与纯净预热池（`#1791`）、CAS 只读卷/内存 tar 原语/镜像分层（`#1797`）、目标 A 数据面批处理与 Schema 101 索引（`#1795`）、控制面收敛与稳定前缀（`#1796`）、目标 C 结构性守卫（`#1794`）、`#1790` 跨任务复用闭环（`#1793`）；`v0.9.1` 的 `#1800` 热修与双层全仓 SQL 门禁（`#1803`）、高风险 SQL 路径真 PG 覆盖与强类型/JSONB 工具收敛（`#1802`）、生产空 `catch` 清理/AST 守卫与前端零 `.json() as`/竞态防护（`#1804`）及 `ci-test-hook` 豁免清零（`#1801`）；`v0.10.1`（替代未发布标签 `v0.10.0`）的 `deepsonar-ctl`/Hub 续接修复/目标同错熔断/预热池默认启用/Pi 单命令截止保护（`#1819`）、镜像 `versions[].tools` 入库/零进程探测与真实 `dpkg` 版本对齐及未变摘要校验加固（`#1815` / `#1834`）、共享资产版本绑定消减写放大与快照删除保护（`#1817`）和域无关确定性复现规范/预言机/确认门 `platform_verifier` 快车道与 `emit_finding` 实证影响门禁（`#1818`）；`v0.10.3`（未产出正式 Release，随 `v0.10.4` 交付）的确定性 PoC 验证器调度器主循环接线（`#1862`）、独立验证触发三分法（`#1860`）、Vulnology `platform_verifier` 真证据派生/CAS Blob 摘要锚定与 Lean `4.37.1` 内核及 `cas_blob` 隔离补强（`#1863` / `#1865` / `#1870`）、三类安全 profile 准入门禁（`#1857`）、项目级只读共享覆盖面视图（`#1864`）、`capabilities` compact 与 Pi Shell 大输出落盘截断（`#1861`）、首轮冻结外部 Skill 计数与源同步收敛（`#1855` / `#1853`）、报告分层配额与缺失资产横幅/目标摘要去重（`#1854` / `#1870` / `#1856`）、形式化验证面板常显（`#1858`）；以及 `v0.10.4` 落地的混合 Skill 路由/多词检索/非阻塞过程审计（`#1873` / `#1875`）、10 个内置角色提示词精炼与平台知识工具发现说明（`#1876`，schema 105）、4 项仓库 Skill 优化与官方目录 `v6`（`#1878`）、CI 数据库分片均衡与控制面镜像去重（`#1874`）及 Kali 双架构索引复用与跨仓库复制限时（`#1877`），以及 `v0.10.5` 落地的 `pull_skill` 同源 `required_skills` 依赖提示与 6 个内置业务角色底线原则（`#1885`，schema 106）、OpenSandbox 创建熔断冷却自动唤醒（`#1883`）、终态升级日志归档兼容 Compose 更新（`#1882`）与 Scheduler/Web 双架构共用编译产物去重缓存（`#1879`），以及 `v0.10.6` 落地的内置角色提示词只读基线分离、三态对比与并发确认/重置（`#1888` / `#1891`，schema 107）、单屏主从角色工作台/报告重设计与 Skill 使用观测迁移（`#1886`）、Worker 平面容量准入与平滑延后（`#1884`）和只读探测代理瞬态重试/PTY 建连超时收紧（`#1887`）；其余演进项（CAS 卷运行期 GC 接线、单源契约生成、全量类型化 SQL、前端 TanStack Query 化）与生产/真实模型收益均保持 `unknown` 待实测。 |
| [从任务原文到可验收的任务契约](INTENT_CONTRACT_FRONTIER_PROPOSAL.md) | **待架构评审（提案，未实现）**。快速启动和完整创建页共用可编辑的契约摘要，只补缺项。沿用现有授权与冻结快照，分开说明停止原因、验收结果和独立审批。 |
| [共享资产分类与按需获取提案](SHARED_ASSET_CLASSIFICATION_PROPOSAL.md) | **工程主路径已拆段落地，独立质量与生产边界未实测**。阶段 A–D 工程实现与隔离 CI 实证已随 `#1723` / `#1727–#1734` / `#1736–#1739` 落地（原总稿 `#1675` 已关闭），现行行为见[共享资产专题](SHARED_ASSET_BLOB_STORE.md)与 [ADR 0033](architecture/adr/0033-shared-asset-on-demand-delivery.md)；独立人工标注留出集、生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 与真实模型收益仍未实测。 |
| [Canvas 过程真相](TODO_CANVAS_PROCESS_TRUTH.md) | 广播与可见投影已落地；全图服务端权威布局（#148）暂缓。 |
| [设备接入](DEVICE_ACCESS.md) | Broker 租约、多 rig 与任务级冻结已落地；真机及 Phase 2 设备范围按专题分别验收。 |
| [模型知识收益评测协议](../agent-harness/knowledge-live/STUDY.md) | 离线协议已提供；真实模型的对照试验未独立验收。 |

## 历史方案稿（主路径已落地）

历史实施计划、设计草案、旧架构总稿、`#752` 试运行产物说明与外部教程素材已从主线清理（如需追溯可查 Git 历史）。以下保留仍与当前设计或发布对照的文档：

| 文档 | 用途 |
| --- | --- |
| [Plan 早期设计](PLAN_BOUNDED_INTENT_DESIGN.md) | 追溯历史取舍。现行所有权以[架构归属表](architecture/README.md#2-权威归属与迁移表)为准。 |
| [ADR 0024](architecture/adr/0024-project-knowledge-batching-admission.md) | 记录任务沉淀的设计过程和已退役的旧批量采集。 |
| [RepairFeedback 基线](REPAIR_FEEDBACK_BASELINE.md)、[Pi 记忆研究](PI_OBSERVATIONAL_MEMORY.md)、[Pi 记忆决策背景](PI_OBSERVATIONAL_MEMORY_DECISIONS.md)、[Superagent 差异研究](SUPERAGENT_GAP_RESEARCH.md) | 对照早期协议、背景或外部参考，不作为当前执行授权。 |
| [历史发布验收计划](RELEASE_READINESS_POST_v0.4.4.md)、[项目评审快照](PROJECT_REVIEW_2026-08.md) | 查当时基线；当前发布与缺口以发布专题和风险视图为准。 |

[品牌素材](brand/)

## 维护纪律

1. 功能或契约变化时，按 [AGENTS.md](../AGENTS.md) 的文档同步规则更新实际受影响的正文和索引。不在索引逐 PR 追加验收日志。
2. 保留历史文档的原始决定，并注明适用范围。改动索引的事实时才更新同步日期。
3. 按[发布前文档保鲜](../AGENTS.md#发布前的文档保鲜发版硬门)核对发布证据与索引；运行 `pnpm ci:unit:docs-freshness`（含相对链接、章节锚点、脚本、schema 与无归属默认值机检），另行人工核对语义与代码一致性。

# 0033. 共享资产按 Job 冻结候选上限与按 Attempt 受控按需只读交付

> 状态：**已采纳**（阶段 A–D 工程实现与隔离 CI 实证已随 #1723 / #1727–#1734 / #1736–#1739 落地；独立人工标注留出集未交付，自动识别保持「建议」层，生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 集群与真实模型质量/传输收益保持 `unknown` / 未实测）
> 决策日期：2026-12-22（2026-12-21 起草提议，随阶段 B–C 实施与隔离 CI 实证采纳）
> 同步日期：2026-12-22
> 来源：[#1668](https://github.com/SummerSec/DeepSonar/pull/1668) / [ADR 0032](0032-shared-asset-version-references.md) / [`application.ts`](../../../apps/scheduler/src/domains/shared-assets/application.ts) / [`catalog.ts`](../../../apps/scheduler/src/domains/shared-assets/catalog.ts) / [`shared-assets-volume.ts`](../../../packages/runtime-sandbox/src/shared-assets-volume.ts) / [`kubernetes-shared-assets-volume.ts`](../../../packages/runtime-sandbox/src/kubernetes-shared-assets-volume.ts)
> 关联需求：FR-ASSET-001、FR-ASSET-002、FR-ASSET-003、FR-JOB-004、FR-JOB-005、FR-JOB-009、FR-JOB-010、FR-JOB-014、FR-CTRL-001、FR-CTRL-002、FR-CTRL-004、FR-CTRL-006、FR-CTRL-007、FR-CTRL-008、FR-CTRL-009、FR-RPT-001、FR-RPT-002、FR-CANVAS-004、FR-XFER-001、FR-XFER-002、FR-XFER-003、FR-WEB-003、FR-WEB-004、NFR-SEC-001、NFR-SEC-002、NFR-SEC-003、NFR-SEC-005、NFR-SEC-006、NFR-REL-008、NFR-REL-009、NFR-UX-001、CON-001、CON-002、CON-003、CON-004、CON-005、CON-009

## 背景

1. **现行全量预挂载与多领域复用存在结构性矛盾**：
   - 在当前实现（核对 `2026-12-21`）中，[`resolveSharedAssetSelection`](../../../apps/scheduler/src/domains/shared-assets/application.ts) 在 Job 创建期解析项目、获准平台与绑定 Finding 范围内的全部活跃共享资产当前版本，[`recordJobSharedAssets`](../../../apps/scheduler/src/domains/shared-assets/application.ts) 写入 [`job_shared_asset_versions`](../../../database/schema.sql)，随后 [`executor-real.ts`](../../../apps/scheduler/src/executor-real.ts) 将冻结集合的全部字节预先物化到只读卷并同步写出全量目录副本（[`catalog.ts`](../../../apps/scheduler/src/domains/shared-assets/catalog.ts)）。
   - [`list_shared_assets`](../../../apps/scheduler/src/platform-control-skill.ts) 当前仅在内存中过滤已冻结并预挂载的清单；只改造提示词、排序或人用目录筛选无法减少无关大文件传输，也无法隔离未实际取用的文件内容。
2. **现行规范与双运行时约束必须在阶段 B–C 实施前正式收口**：
   - 现行 [FR-ASSET-003](../01-system-specification.md#fr-asset-003-job-资产选择和只读挂载冻结) 规定 Job 冻结资产选择并直接以只读路径挂载；要拆分为「冻结候选上限 + 初始仅提供必需原件 + 运行中按需只读交付」，必须在实施前通过独立 ADR 正式修订该规范口径，同时严格沿用 [ADR 0032](0032-shared-asset-version-references.md) 建立的消息、报告与项目包不可变版本引用边界。
   - 现有 [`DockerSharedAssetsVolumeManager`](../../../packages/runtime-sandbox/src/shared-assets-volume.ts) 与 [`KubernetesSharedAssetsVolumeManager`](../../../packages/runtime-sandbox/src/kubernetes-shared-assets-volume.ts) 均为一次性全量写入并把整个卷以只读方式挂载给来宾，且两者目前均**没有**「宿主私有暂存区与来宾可见发布子树隔离 + 同卷原子不可覆盖发布」的真实环境证明；Kubernetes PVC 路径亦尚未具备 Docker 侧的 generation 隔离语义（见[共享资产专题](../../SHARED_ASSET_BLOB_STORE.md#跨-attempt-共享卷生命周期871)）。
   - 截至 `2026-12-21`，当前 `main` 仅运行既有共享资产目录与既有 `FR-ASSET-003` 全量冻结预挂载；提案 [#1668](https://github.com/SummerSec/DeepSonar/pull/1668) 将后续演进分为 A（人用目录与分类基础，后端与 Web 实施见待合并的 [#1723](https://github.com/SummerSec/DeepSonar/pull/1723)）、B（任务意图到冻结候选选择与排序离线验证）、C（受控按需只读交付与双运行时验证）、D（多任务复用、长期复查与独立质量上线门）四个阶段。为避免阶段 B 与阶段 C 并行开发时在快照格式、控制契约、效果结算、报告引用和运行时边界上产生接口漂移，需要本 ADR 先行冻结双方共用的单一目标契约。
   - 当前 [`TasksPage.tsx`](../../../apps/web/src/pages/TasksPage.tsx) 无通用共享资产版本选择项；[`isolateKnowledgeJob`](../../../apps/scheduler/src/domains/project-knowledge/job-isolation.ts) 与 [`persistPreparedJob`](../../../apps/scheduler/src/job-creation.ts) 中的 `trial` 分支仅清空 `shared_assets: []`；[`resolveReportCitations`](../../../apps/scheduler/src/report-citations.ts) 仅校验冻结来源与作业清单交集，尚未核对 Attempt 级已确认交付事实。

## 决策

我们决定：对共享资产作业供给机制执行**「按 Job 冻结候选上限、按 Attempt 经效果账本受控按需只读交付、按消息与报告独立定稿留证」**的单一目标契约，作为提案 [#1668](https://github.com/SummerSec/DeepSonar/pull/1668) 阶段 B 与阶段 C 的唯一架构决策。本 ADR 已随阶段 B–C 代码实现与隔离 CI 实证采纳落地；独立人工标注留出集、生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 集群与真实模型收益边界保持未实测。

### 1. 修订 `FR-ASSET-003` 边界与正交沿用 `ADR 0032`

1. **修订 `FR-ASSET-003`**：在阶段 C 正式切换时，将 [FR-ASSET-003](../01-system-specification.md#fr-asset-003-job-资产选择和只读挂载冻结) 对「冻结后全量预挂载」的现行要求修订为：
   - Job 创建期在一致数据库视图中冻结授权范围内的**候选上限**、有效分类、排序元数据摘要与**初始必需交付集合**；
   - 运行准备阶段仅将确定需要的**初始必需原件**物化进只读发布子树（无明确必需项时初始原件传输量为零）；
   - 运行中其余候选文件仅在作业具备补取授权时，经统一 Control API 提案，由可信宿主校验权限、完整性、租约与预算后原子发布至同一只读发布子树。
2. **与 `ADR 0032` 保持正交与沿用**：
   - 本决策**不改变** [ADR 0032](0032-shared-asset-version-references.md) 关于消息附件、报告引用与 `.deepsonarpack` 跨实例来源映射的不可变版本规则；
   - 权限边界永远由既有 `scope_type`（平台、项目、Finding）、项目 `platform_enabled` 策略、作业隔离规则与认证主体决定；分类字段（`domains`、`kinds`、`platforms`）仅参与查找与排序，**不得**授予或扩大访问权限，也不得因错分触发自动隔离；
   - 共享资产跨领域复用以同一 `version_id` 与 `content_sha256` 为单位，不依赖仍处提议态的 [ADR 0031](0031-project-surface-ledger.md)，不新增资产关系图，也不改变独立治理的 Canvas 工作区快照或项目知识机制。

### 2. 三份记录严格分层：候选清单、交付记录与交付物引用

必须严格区分三份独立真相，禁止相互推导或混用语义：

| 记录层 | 归属粒度 | 回答的问题 | 持久化与真相边界 |
| --- | --- | --- | --- |
| **候选清单** | 按 Job 冻结 | 本次作业最多可以选择哪些版本 | 写入 `agent_snapshot_json.shared_assets` 与 [`job_shared_asset_versions`](../../../database/schema.sql)。仅存于服务端授权上下文，保留既有外键与删除/归档保护；**不得据此宣称文件已交付**，未取用候选不计入已提供文件，子作业不得照搬父作业已交付目录 |
| **交付记录** | 按 Attempt 结算 | 哪个执行尝试实际拿到了哪些版本 | 初始提供与运行中补取共用既有 [`job_attempt_effects`](../../../database/schema.sql) 结算账本与审计（不另建第二张取用账本）。记录 `attempt_id`、卷代际、`version_id`、`content_sha256`、实际字节、理由、结果与回执引用，以可信运行时确认发布子树可见为准；平台准备了文件不等于 Agent 打开了文件；作业删除或运行数据清理可连带清除 Attempt 级交付记录 |
| **交付物引用** | 按消息或报告版本固定 | 哪一版消息或报告明确采用了哪些版本 | 沿用 [ADR 0032](0032-shared-asset-version-references.md) 与 [`human_message_attachments`](../../../database/schema.sql) / [`report_asset_citations`](../../../database/schema.sql)。搜索、推荐、预置、补取和读取**均不得**自动生成报告引用；长期复查由消息/报告固定引用与项目包承担 |

### 3. 创建任务输入与作业快照冻结契约

#### 3.1 `shared_asset_inputs[]`（创建任务可选精确版本数组）

1. 在现有创建任务管理接口与契约中新增**非必填**字段 `shared_asset_inputs[]`，仅在用户从项目数据页主动发起任务或受控业务契约存在确切版本来源时提交；普通创建路径不增加任何必填项或额外确认步骤。
2. 数组每项必须同时携带精确的 `version_id` 与 `content_sha256`。服务端在创建事务中必须核验调用方对目标资产的读取权限、项目/平台/Finding 归属与当前活跃版本，去重后绑定至首次作业并标记为明确指定的初始必需输入。
3. **升版保护（禁止静默替换）**：若用户在选择文件与提交任务之间该资产恰好发布了新版本，服务端必须拒绝静默替换为最新版，返回明确的版本变化提示，前端保留本地草稿供用户核对后重新提交。
4. **范围与继承限制**：
   - 明确指定的版本不在授权或活跃范围内时直接拒绝，**不得**猜测同名、同摘要或最新版；
   - `shared_asset_inputs[]` 不授予历史版本查阅权限或跨项目访问权限；
   - 其他任务与后续派生子作业不默认继承该数组；每个派生作业必须按自身授权范围和已核实输入重新计算候选与偏好；
   - 自然语言任务描述中的文件名、路径或「必须使用」字样仅用于搜索与排序偏好，模型不得自行将文件升级为系统必需项；
   - 人类消息附件继续走 [`human-messages.ts`](../../../apps/scheduler/src/domains/canvas/human-messages.ts) 的独立收件箱投递语义，不得在任务资料与收件箱中重复注入同一份附件。

#### 3.2 `agent_snapshot_json.shared_assets` 与 `shared_assets_revision`

1. **选择顺序与单事务一致性**：Scheduler 在同一数据库选择事务内按顺序完成：① 确认授权上限（项目 ∩ 允许的平台策略 ∩ 绑定 Finding ∩ 作业授权/独立性约束，只接受活跃资产；先判权再看状态，权限不明时不暴露文件、名称、标签、数量或命中原因）；② 固定每个候选的精确版本、内容摘要、长度、归属、有效分类、分类修订、选择依据与目标只读路径；③ 仅将可信输入明确指定的版本或既有业务契约唯一指定的必需来源标记为初始交付（重复命中按 `version_id` 合并，无明确必需项则初始交付集合为空）。
2. **`agent_snapshot_json.shared_assets` 冻结结构**：
   - 一次保存在服务端冻结快照中，不再生成第二份完整目录；
   - 保留既有 `asset_id`、`version_id`、`version`、`scope`、`project_id`、`finding_id`、`key`、`sha256`、`bytes`、`content_type`、`origin`、`mount_path`、`labels`、`summary`、`updated_at` 字段；
   - 新增每项的**冻结有效分类**（仅包含已通过质量门的确定值与人工更正净结果，严格区分未达标自动建议）、**分类修订**、**初始交付标记**（标识是否随 Attempt 准备阶段提供）及必要选择依据；
   - 严格剥离宿主私有字段（如 `blob_uri` 等对象存储或宿主机路径信息）。
3. **候选全集禁止进入沙箱副本与提示词**：
   - 同步修订 [`catalog.ts`](../../../apps/scheduler/src/domains/shared-assets/catalog.ts) 与 [`executor-real.ts`](../../../apps/scheduler/src/executor-real.ts)：来宾侧静态目录清单（`/workspace/.deepsonar/shared/catalog.json` 及工作区副本 `/workspace/.deepsonar/shared-assets-catalog.json`）**仅记录初始交付文件**，并带明确生成时点，后续交付状态一律以受治理控制接口为准；
   - 候选全集**严禁**写入沙箱静态目录副本或初始执行提示词；不得把 `shared_assets.length` 展示或表述为「已提供文件数」；
   - 冻结契约必须覆盖全部作业创建路径（直接创建、派生、报告、独立复核、知识隔离、`trial` 分支、历史续作与 [`rerun.ts`](../../../apps/scheduler/src/domains/job-control/rerun.ts) 按当前配置重跑）；同一快照重试沿用原冻结候选并重验当前权限，仅按当前配置重跑才重新计算候选与 `shared_assets_revision`。
4. **`shared_assets_revision` 计算口径**：
   - 在原规范化条目（`version_id`、`sha256`、`mount_path`）基础上纳入冻结有效分类、分类修订、初始交付标记、选择规则版本以及全部影响排序的冻结元数据摘要（摘要、标签与排序时间），按确定性顺序规范化后计算 SHA-256；
   - 已冻结作业的 `shared_assets_revision` 不可变，不受后续后台分类重算、人工更正或目录升版影响；资产内容本身的 `content_sha256` 不受分类变化影响。

### 4. 只读发现与确定性排序（`list_shared_assets`）

1. **结构化过滤与非必填 `prefer` 分离**：
   - 沿用 [`list_shared_assets`](../../../apps/scheduler/src/platform-control-skill.ts) 只读 Control API 入口，新增结构化硬过滤参数 `domains`、`kinds`、`platforms` 与 `unclassified`，同时保留现有 `scope`、`prefix`、`query`、`labels`（`labels` 精确匹配保持自由自定义标签语义，不与系统分类混用）；
   - 筛选规则：同维度多值取并集，不同维度取交集，多领域资产在结果集中只计一次；`unclassified` 按指定维度有效集合为空匹配，与同维度具体值同时传入时必须拒绝并返回可修正提示（二选一）；
   - 新增非必填 `prefer` 排序偏好对象，仅接受受控词表枚举值与长度受限关键词。由自然语言任务描述或 Scheduler 确定业务字段推导出的条件**一律**放入 `prefer`（中文别名如「安卓」映射为 `Android` 仅服务检索），不得上升为硬过滤；用户明确指定的必需文件不受任何偏好影响；缺失或矛盾偏好仅影响排序，**不得**触发额外模型分类调用。
2. **第 5.4 节确定性五级排序（可复算，不编造置信分）**：
   先执行硬过滤，再仅就本次请求实际给出的非空偏好按以下优先级确定性排序（无偏好时直接按规范化逻辑路径与 `version_id` 排序）：
   1. 本次业务对象已明确关联的版本优先；属于必需输入的条目单独置顶；
   2. 资料类型（`kinds`）与本次需求相符者优先（例如需要接口定义时，领域未定的接口文档排在无关安装包之前）；
   3. 平台（`platforms`）匹配优先，其次是领域（`domains`）交集；对应维度未确定排在明确不匹配之前；多领域同时命中不重复加分；
   4. 路径、摘要与普通标签命中排序（未达标的低可靠建议仅允许参与本步，不得挤掉明确引用）；
   5. 以规范化逻辑路径与 `version_id` 稳定打破平局；仅在请求显式要求最新时按冻结清单记录的版本创建时间排序，绝不按时间替换已冻结版本。
   无命中时，调用方或上层策略可先放宽 `prefer` 偏好重试，但始终保留用户或业务契约明确指定的硬过滤。
3. **响应投影、路径门禁与分页一致性**：
   - 每条返回项仅包含获准展示的文件名、`version_id`、`content_sha256`、版本号、简短说明、大小、冻结有效分类、匹配理由与当前交付状态；
   - **仅对本 Attempt 已确认交付（`settled`）的条目返回 `read_path`（及可读 `mount_path`）**；未交付或交付未确认的候选条目**严禁**返回可读路径或占位假路径；
   - 分页游标必须绑定 `shared_assets_revision`、筛选条件、偏好与排序方式，不得携带项目切换或越权参数；
   - 每一页请求均须实时重验当前权限、项目 `platform_enabled` 策略与资产活跃/非隔离状态，先判权再计数，失权记录不得计入可见总数或泄漏存在性。

### 5. 受控按需补取协议（`request_shared_asset`）

#### 5.1 统一 Control API 与三层严格校验

1. 拟在 [`packages/shared-types/src/index.ts`](../../../packages/shared-types/src/index.ts) 与 Scheduler Control API 新增受治理操作 `request_shared_asset`（遵循 [ADR 0003](0003-api-only-control.md) 与 `FR-CTRL-007` / `FR-CTRL-008` / `FR-CTRL-009`）：
   - **第一层（shared Zod 严格校验）**：单次仅接受本作业候选清单返回的一对精确 `(version_id, content_sha256)`，拒绝未知键与越界字段，沿用统一受控操作信封中的幂等键与修订号；**严禁**接受宿主机路径、对象存储 URI、目标挂载路径、任意 `project_id`、权限开关或版本号切换指令，不支持改写内容或执行文件；
   - **第二层（宿主 handler 边界核验）**：校验短期 Job capability token、操作白名单、Job/Attempt 活跃状态、有效租约、冻结候选上限归属，并实时重验当前项目权限、平台开关与资产状态（冻结清单只限定上限：权限撤销或隔离对后续发现与补取立即缩小范围，新增授权不得为已冻结作业扩容；撤权与跨系统首次可见的残余窗口边界见 §7.2）；
   - **第三层（应用事务与效果结算）**：在同一事务内执行去重、额度原子预留与 `job_attempt_effects` 登记，外部物化与发布严格位于数据库授权事务之外。

#### 5.2 最小权限白名单与强隔离作业禁权

1. 仅向原本允许接触共享资产且业务上确实需要运行中取原件的任务类型声明 `request_shared_asset` 工具权限；平台工具允许清单**严禁**因资产领域、标签、检索命中或模型建议而自动扩大。
2. 以下作业边界必须严格 fail closed：
   - **隔离知识作业与试验分支**：[`isolateKnowledgeJob`](../../../apps/scheduler/src/domains/project-knowledge/job-isolation.ts) 与 [`persistPreparedJob`](../../../apps/scheduler/src/job-creation.ts) 中的 `trial` 路径，必须同时清空候选清单、数量提示、`list_shared_assets` 发现权与 `request_shared_asset` 补取权，不得只清空挂载列表；
   - **只读目录作业**：任务规划、资料目录整理等仅需浏览目录的作业默认仅授予授权目录查询与数量提示，**严禁**授予 `request_shared_asset` 或暴露未交付原件路径；
   - **独立复核作业（如 `verify`）**：仅限独立性规则明确允许的来源，不得借路径、摘要、命中数或推荐理由透露被隔离来源；无法证明独立的候选不得进入列表；
   - **系统作业**：原本不带文件的系统作业保留空候选清单且不授予发现与补取权限。

#### 5.3 `RepairFeedback` 错版修正闭环

1. 当模型提交非法字段、非本作业冻结候选的 `version_id`，或 `version_id` 与 `content_sha256` 不匹配时，平台必须拒绝本次请求并返回版本化、脱敏的 `RepairFeedback`（分类为 `model_correctable`，沿用[可信内核失败修复语义](../../AI_NATIVE_TRUSTED_KERNEL.md#6-统一失败修复与重试语义)）：
   - 明确指出出错字段名、期望格式与下一步指引（重新调用 `list_shared_assets` 查看本次清单，成对提交同一条记录的 `version_id` 与 `content_sha256`，修正后使用新的幂等键与修订号）；
   - 单次可修正拒绝**不得**终止主 Job 或转入 `needs_human`，原预算保留并允许同会话闭环修正；
   - 权限不足、跨项目或目标隔离时必须 fail closed，**不得**在错误消息或 `observed_shape` 中披露资产是否存在、是否隔离或归属哪个项目。

#### 5.4 Attempt 级去重、原子额度预留与未知效果对账

1. **按 Attempt 与版本去重**：每次交付生成唯一 `effect_id`，确定性绑定 `(job_id, attempt_id, volume_generation, version_id, content_sha256)` 并写入 `job_attempt_effects`。同一 Attempt 内对同一版本的并发或重复提案必须合并至同一效果记录，成功交付一次仅记一份文件数与字节数；不同 Attempt 之间**不得**复用另一 Attempt 的交付路径或跳过本 Attempt 校验。
2. **原子额度预留**：文件数、总字节数、临时空间、单文件上限与并发额度由平台内核统一执行（复用现有平台限额基线，见 [`USAGE_LIMITS.md`](../../USAGE_LIMITS.md)；缺失的作业交付额度由平台在发布前标定并冻结，**不向项目成员新增额度配置项**）。并发补取在登记效果时必须原子预留额度；仅在平台证实外部交付未发生并完成资源清理后释放预留。必需资料超限时明确列明范围与影响并停在受阻状态，严禁静默截断。
3. **受理、等待、未知效果与严禁自动重放**（沿用 [ADR 0015](0015-governed-completion-recovery.md) 与 `FR-JOB-004` / `FR-JOB-005`）：
   - `accepted` 仅表示提案已被接纳并建立持久回执，可供查询进度，**不得**视作交付完成或返回 `read_path`；
   - 同一请求传输超时时，调用方须凭原幂等键、原修订号与原载荷查询既有回执；平台只对已证实无外部效果的步骤做有界重试；
   - 若文件可能已发布至只读子树但写回结算前进程崩溃，必须标记为 `effect_pending` / `unknown`，由对账逻辑按原卷、卷代际、版本、路径、长度与 SHA-256 核验；证据充分时结算，**严禁对 `effect_pending`、`unknown` 或 `replay_policy=never` 执行自动重放**，也不得虚构成功或抹去其他已确认成果。

### 6. 报告来源冻结与 `mark_job_done.report_citations` 核对

1. 任务报告与单项报告沿用各自冻结结构化输入：仅预置本版冻结且获准的明确业务关联来源，先保留原有业务输入，再装入字符与字节预算内的完整来源（原有输入字符预算与原件字节预算分别计算）；无明示关联时 `shared_asset_sources` 可为空；必需来源无法交付时保留原始工作成果并明确报受阻，严禁省略必需来源换取成功。报告作业只能查阅本版已提供文件，不得从其他候选补取未冻结来源，需要新来源时须生成新报告版本。
2. [`resolveReportCitations`](../../../apps/scheduler/src/report-citations.ts) 在既有校验（冻结 `shared_asset_sources` ∩ `job_shared_asset_versions` ∩ `agent_snapshot_json.shared_assets` ∩ 最终交付保留区块 `technical_context` / `summary`）基础上，新增硬约束：**申报的每个 `version_id` 必须存在本 Attempt 已确认交付（`job_attempt_effects.status = 'settled'`）的核对证据**。仅在候选清单出现、因预算裁剪省略或交付未确认的资产，一律拒绝写入 `report_asset_citations`。
3. 沿用 [ADR 0032](0032-shared-asset-version-references.md)：历史未记录引用的旧报告按既有口径显示「引用版本未记录」，严禁从 Markdown 正文、候选清单或交付记录反推报告引用。

### 7. Docker 与 Kubernetes 双运行时只读按需交付硬边界

#### 7.1 唯一只读挂载点与「发布子树 / 宿主私有暂存」强制隔离

1. **唯一只读挂载点与不可变发布**：来宾侧保持唯一只读挂载点 `/workspace/.deepsonar/shared`（`:ro`），来宾永远无写权限；候选目标路径在 Job 创建期已确定并经前缀冲突校验，运行中宿主只允许让其中尚未出现的文件**首次原子可见**，严禁替换、移动、截断或改写已经可见的文件。
2. **正面回应提案第 7.1 节关键反例（禁止卷内隐藏目录充当暂存区）**：
   - 旧实现将整个受管卷根目录直接挂载给来宾，在此前提下在卷内放置隐藏目录（如 `.staging`）仍处于来宾挂载命名空间之内，不能声称暂存不可见；
   - 目标架构强制要求：**可信宿主私有暂存区与来宾可见发布子树必须通过挂载边界严格隔离**——来宾仅能挂载卷内的独立**发布子树**（例如独立的只读子目录挂载，无法遍历父目录或兄弟目录），宿主私有暂存区位于发布子树之外（来宾挂载点不可达）且与发布子树处于**同一文件系统**；
   - 宿主先在私有暂存区完成字节写入与完整长度 + SHA-256 校验，绝不允许未校验或半写入临时文件落入来宾可浏览目录。

#### 7.2 同卷原子不可覆盖发布、短临界区重验与中途阻断

1. **事务外准备 + 短临界区重验 + 原子不可覆盖发布**：
   - 对象存储/本地 BlobStore 读取与完整 SHA-256 校验必须在数据库授权事务之外执行，禁止在数据库事务中等待外部 I/O；
   - 校验通过后，在短临界区内重验当前权限、项目 `platform_enabled`、资产活跃/非隔离状态、Job/Attempt 活跃态、有效租约、取消标记与卷代际；
   - 通过后在同一文件系统内执行**原子、不可覆盖发布**（如硬链接至发布子树目标路径后清理暂存项，目标已存在时拒绝覆盖），再经运行时核验目标路径与预期版本可见，才在 `job_attempt_effects` 结算 `settled` 并对外返回 `read_path`。
2. **中途撤权、归档、隔离、取消、租约过期、换代与残余竞态窗口**：
   - 数据库撤权/状态变更提交与跨系统外部文件首次可见之间**不具备跨系统原子性**。在「最后一次复核通过 → 数据库提交撤权/归档/隔离/平台关停/取消/租约过期 → 外部文件才在发布子树首次可见」之间客观存在残余竞态窗口；**除非目标运行时明确证明撤权与发布经过共同的顺序控制，否则必须如实声明该残余窗口存在，严禁宣称绝对零窗口立即阻断**；
   - **可承诺的阻断边界**：发布前最后一次复核已观测到的撤权、归档、隔离、平台关停、Job 取消、租约过期或卷换代，必须阻止该文件进入发布子树；撤权提交后对所有后续新发起的目录发现与按需补取立即阻断；旧 Attempt 或旧代际的迟到动作**严禁**写入或污染新代际卷；
   - **窗口内已发生或未知效果的处理**：对撤权前已进入只读发布子树的副本、以及落入上述残余窗口内已发生首次可见或状态未知（`effect_pending` / `unknown`）的外部效果，系统仅如实记录事实并按卷、代际、版本、路径与摘要对账，**不承诺追回已可见字节**，**不把未知效果标为成功**，**严禁自动重放**，也不改写历史引用；
   - **并发撤权实测验收**：Docker 与 Kubernetes 两种运行时必须分别使用**无敏感内容的合成文件**构造「最后一次复核通过后并发提交撤权」的交错场景，**直接从来宾侧观测目标文件是否首次可见及其内容**并与效果账本交叉核对，不得仅凭最终回执认定阻断成立。

#### 7.3 按需建卷、卷代际归属与双运行时独立实证

1. **按需建卷与无候选不建空卷**：对有冻结候选且获准按需补取（或含初始交付）的作业，即使初始交付为 0 份，准备阶段也须建立本 Attempt 的只读发布卷并执行归属与只读核验；**无冻结候选的作业（含隔离知识作业、`trial` 分支与不带文件的系统作业）严禁为此创建空卷**。
2. **卷代际归属全覆盖**：延续并扩展 [`shared-asset-lifecycle.ts`](../../../apps/scheduler/src/shared-asset-lifecycle.ts) 的独立 PostgreSQL 生命周期锁、分配回执与代际隔离语义；Docker（[`shared-assets-volume.ts`](../../../packages/runtime-sandbox/src/shared-assets-volume.ts)）与 Kubernetes（[`kubernetes-shared-assets-volume.ts`](../../../packages/runtime-sandbox/src/kubernetes-shared-assets-volume.ts)）**均必须**具备受管卷代际与归属证明（Kubernetes 侧须补齐 PVC/子路径挂载与代际防旧写语义，消除当前仅靠 Job 记录清理的代际缺口）。
3. **双运行时 fail-closed 准入与当前实证边界**：
   - 核对 `2026-12-22` 现状：GitHub Actions 隔离 Linux 环境已完成 Docker 26+ 与单节点 kind Kubernetes 的「宿主私有暂存不可见、来宾仅挂载只读 `published/` 发布子树、同卷原子不可覆盖发布、卷代际归属、重复清理与撤权阻断新发现与新补取（不替代已曝光原件的运行中强制回收）」独立回归（#1734 / #1736 / #1739）；生产多节点 Kubernetes 集群、远程 Worker 宿主机与生产 `BLOB_STORE=s3` 对象存储仍未实测；
   - 任一宿主或存储后端无法证明上述四项前置条件时，该运行时必须 **fail closed 拒绝开启动态补取**；若必需文件无法保证交付则在准备阶段明确停止；
   - 两种运行时须分别在真实环境中取得独立证据，**严禁**用 Docker 结果推断 Kubernetes，**严禁**用本机模拟替代远端执行证明，**严禁**以全量预挂载、复制到可写 `/workspace`、向来宾暴露对象存储地址/凭据或增设第二控制通道来掩盖运行时能力不足。

#### 7.4 无长期双轨兼容（单一目标契约切换）

遵循 [ADR 0001](0001-no-backward-compatibility.md)（`CON-002`）与 [ADR 0002](0002-schema-baseline.md)（`CON-003`）：

- 阶段 B 的离线选择与排序对比代码仅用于隔离环境评估，**不得**作为生产双轨开关保留；
- 阶段 C 正式切换采用本 ADR 定义的单一目标契约，**在同一 PR 中物理删除旧的全量预挂载注入分支、全量静态目录回退与旧提示词表述**，不保留长期兼容层、双读双写或失败时静默回退全量传输的开关；
- 涉及表结构变更时直接修改唯一基线 [`database/schema.sql`](../../../database/schema.sql) 并递增 [`SCHEMA_VERSION`](../../../apps/scheduler/src/schema-version.ts)，经 `pnpm db:rebuild` 验证；上线前清点旧契约在途作业让其自然结束或显式停止并以新快照重派，绝不改写历史冻结快照、Evidence 或既有引用（`CON-009`）。

#### 7.5 增补：内容寻址外置冻结目录与工件生命周期（#2013，schema 117）

- **精简快照与外置目录去重**：新建作业的完整冻结候选清单写入 `shared_asset_frozen_catalogs(project_id, selection_revision, item_count, items_json)`，按 `(project_id, selection_revision)` 内容寻址去重；`jobs.agent_snapshot_json.shared_assets` 仅保留显式输入与初始交付条目，同时记录 `shared_assets_catalog_ref` 与 `shared_assets_catalog_summary`。历史旧作业缺少 `shared_assets_catalog_ref` 时继续按内联 `shared_assets` 只读兼容；新作业外置目录缺失时 fail-closed（`503 shared_asset_frozen_catalog_unavailable`），绝不回退实时目录或伪装为空数组。
- **工件生命周期、角色与开放标签**：`shared_assets` 新增 `lifecycle`（`canvas_artifact` / `project_reusable`）、`source_canvas_id`、`artifact_role` 与 `domain_tags_json`。Agent 在画布上下文发布的项目工件默认归属 `canvas_artifact`（仅来源画布或受控内部冻结/报告路径的显式 UUID 关联可见；普通跨画布 `shared_asset_inputs` 不得访问未提升的 `canvas_artifact`），管理端通过 `POST /shared-assets/:id/promote` 提升为 `project_reusable` 并写入持久审计；平台资产与 `finding` 作用域资产均禁止设为 `canvas_artifact`（`finding` 恒为 `project_reusable`）。
- **保留保护与跨实例迁移**：`usage-retention.ts`（`active_frozen`）与 `deleteSharedAsset` 引用检查均同步覆盖 `shared_asset_frozen_catalogs` 与旧内联快照；跨实例 `.deepsonarpack` 导入导出随任务携带被引用的净化目录至 `data/shared_asset_frozen_catalogs.jsonl`（不修改目标实例活跃目录），引用缺失时标记 `shared_assets_catalog_resolution: "unavailable"`。

### 8. 注意力成本评审（`NFR-UX-001`）与阶段 B–D 验收上线硬门

#### 8.1 注意力成本评审

依据 [DESIGN 注意力原则](../../../DESIGN.md#核心理念优化人的注意力)与[工程规范 §1.1](../11-engineering-specs.md#11-注意力成本评审830)：

- **减少的人工负担**：消除成员为多领域重复上传与维护文件副本的开销，消除创建任务前手工挑选/排除无关资产的动作，同时通过按需交付减少无关大文件传输与上下文干扰；
- **新增的设置、决策与维护代价**：默认上传与创建任务路径新增必填字段、每次确认、常驻通知与人工审核队列均为 0；不向项目成员新增交付额度配置项。新增交互严格收敛于三处高价值点：从文件发起任务时附带可选 `shared_asset_inputs[]`、并发升版冲突时保留草稿提示核对、以及必需资料缺失/不可判定时就地说明缺失项、影响与单一具体决定。运维与研发维护者承担双运行时实证、交付额度标定、规则版本与独立质量复核；
- **既有授权内自动处理**：权限上限、排序偏好推导、候选分页与可选文件补取在既有授权内自动完成；分类未知或可选文件暂不可用不触发人工中断，仅必需输入缺失、超限或存在不可消解歧义时保留已完成工作并停在受阻状态。

#### 8.2 分阶段验收与阶段 D 上线硬门

1. **阶段 B（任务意图到冻结选择清单，离线验证）**：在隔离环境重放真实任务样本，核对全量文件、必需输入、候选排序、预计交付量与被遮蔽元数据；发现漏掉必需项或引入额外人工步骤时不得推进生产切换。
2. **阶段 C（从冻结清单到只读交付，双运行时单契约验收）**：在同一冻结清单上打通初始提供、`list_shared_assets` 排序过滤、`request_shared_asset` 运行中补取、`job_attempt_effects` 回执核对、`report_citations` 已交付核对及全部失败恢复路径（覆盖提案 [#1668](https://github.com/SummerSec/DeepSonar/pull/1668) 第 10.1 节场景 06–20）。Docker 与 Kubernetes 分别完成真实环境（含远端执行、慢存储、重复清理）验收。
3. **阶段 D（多任务复用、长期复查与上线硬门）**：未满足以下全部硬门时**禁止宣告整体交付或上线切换**：
   - **独立人工标注留出集评测**：按项目、产品家族与相同内容分组隔离调参与留出集，查看留出集前冻结统计口径（不得看结果后回改门槛）；记录每领域确定分类精确率、召回率、拒判率、纠错率与样本数（2026-12-16 提案评审阈值：每领域确定分类精确率 ≥ 95%、明确可判断样本召回率 ≥ 80%、独立标注相关资料任务前 5 条至少命中 1 份 ≥ 90%，明确必需版本误放行、静默错版与漏报均为 0；当前实测结果均为 `unknown`）。缺样本或未达标的领域/规则仅关闭确定值判断并保持未验证，绝不以降低权限门槛或要求用户全量复核换取指标；
   - **双运行时真实环境证明**：Docker 与 Kubernetes 各自独立提交来宾只读发布子树隔离、宿主私有暂存不可见、同卷原子不可覆盖发布、卷代际归属、重复清理，以及使用无敏感内容合成文件构造「复核后并发撤权」交错并直接观测来宾侧首次可见性（不以最终回执替代）的实证记录；
   - **生产级对象存储验证**：在 S3 兼容对象存储（`BLOB_STORE=s3`）独立真实环境下验证按需物化、完整长度/SHA-256 校验、存储暂不可用与临时空间不足下的零半写入及恢复语义；
   - **复用与长期复查闭环**：验证双任务共用同一 `version_id`、消息附件、两类报告定稿引用、按当前配置重跑、`.deepsonarpack` 双向迁移，以及同授权对照组下的真实交付字节开销（无真实样本前不承诺传输节省比例）；权限、版本、隔离、交付原子性与历史引用任一失败均阻止切换。

## 状态

- **2026-12-22：已采纳**。提案 [#1668](https://github.com/SummerSec/DeepSonar/pull/1668) 阶段 A–D 工程实现与隔离 CI 实证已全栈落地：阶段 A 目录后端、独立 `worker_threads` 解析与第 10 版识别规则、`counts.pending`、有序分页修订 `result_revision`、`DELETE X-Expected-Version-Id`、Web 多维筛选/详情更正/原地换版/三页深页窗口及适用平台 `HarmonyOS`（#1723 / #1727 / #1728 / #1730 / #1731 / #1733 / #1737）；阶段 B 离线选择排序重放、创建任务可选 `shared_asset_inputs[]`、Web「用于任务」入口、全路径作业冻结接线与 `list_shared_assets` 筛选排序游标（#1732 / #1738）；阶段 C 双运行时 `published/` 只读子树隔离与原子交付原语、`request_shared_asset` 控制面、`job_attempt_effects` 预留结算对账与 `report_citations` 已交付核对（#1734 / #1739）；阶段 D 反例验收矩阵、传输字节对照基准与隔离浏览器/双运行时 CI 实证（#1736）。**保留未实测边界**：独立人工标注留出集未交付（自动分类保持 `suggestions` 建议层，质量门与传输节省比例保持 `unknown`），生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 集群与真实模型质量收益未实测。
- **2026-12-21：提议（待评审）**（历史起草记录）。作为提案 [#1668](https://github.com/SummerSec/DeepSonar/pull/1668) 阶段 B–C 实施前置独立架构决策起草，固化三份记录分层、`shared_asset_inputs[]`、`agent_snapshot_json.shared_assets` / `shared_assets_revision`、`list_shared_assets`、`request_shared_asset`、`report_citations` 已交付核对与 Docker/Kubernetes 双运行时只读按需交付单一契约。

## 后果

- **正面**：
  - 为阶段 B（离线选择与排序重放）和阶段 C（双运行时按需只读交付）提供单一权威契约，避免并行开发在快照字段、修订哈希、控制操作和报告引用口径上漂移；
  - 将「授权候选上限」「Attempt 实际交付」「交付物定稿引用」彻底解耦，消除未取用大文件预传输与提示词上下文膨胀，同时完整保留 [ADR 0032](0032-shared-asset-version-references.md) 的不可变版本复查能力；
  - 通过挂载发布子树隔离、原子不可覆盖发布、代际归属、短临界区重验与 `job_attempt_effects` 对账，在开放运行中按需取用时不削弱可信内核边界，不向来宾暴露任何对象存储凭据或第二控制通道；
  - 维持默认路径零新增必填字段与零审核队列，符合 `NFR-UX-001` 注意力原则。
- **负面 / 代价**：
  - `job_shared_asset_versions` 仍按作业冻结候选上限保留外键与删除保护，未取用候选在作业生命周期内仍占用存储保留范围（换取可复查性与中途按需取用上限稳定），保留成本不会随传输量下降同步归零；
  - 实施阶段 C 前必须补齐 Docker 与 Kubernetes 两套运行时的发布子树隔离挂载、原子发布与 Kubernetes 代际隔离能力并各自取得真实环境证明，工程前期门槛较高；
  - 阶段 C 切换涉及更新 `agent_snapshot_json.shared_assets`、`shared_assets_revision`、Control API 契约与执行器提示，且不保留长期旧全量预挂载双轨兼容，发布前需要排空或显式停止旧契约在途作业，并在修改 `database/schema.sql` 时执行 `pnpm db:rebuild`；
  - 分类精度、检索前 5 命中率与真实传输字节节省比例在独立人工留出集与真实对照组实测完成前均保持 `unknown`。
- **验收**：
  - **本提议态文档阶段**：`git diff --check`、`pnpm ci:unit:docs-freshness` 与 `pnpm ci:unit:ci-routing` 核验文首状态与同步日期、需求 ID 有效性、相对链接与锚点、ADR 索引及文档快车道路由；
  - **阶段 B–D 实施验收（随对应代码 PR 接线并实测）**：
    - 单元与契约：`pnpm ci:unit:shared-assets`、`pnpm ci:unit:runtime-sandbox`、`pnpm ci:unit:job-lifecycle`、`pnpm ci:unit:authz`、`pnpm ci:unit:executor-real`（覆盖快照冻结、排序确定性、三层校验、白名单隔离、错版 `RepairFeedback` 修正闭环与去重逻辑）；
    - 数据库与集成：`pnpm ci:integration:shared-assets`、`pnpm ci:integration:shared-assets-volume`、`pnpm ci:integration:platform-api`、`pnpm ci:integration:dispatch-limits`、`pnpm ci:integration:authz-boundaries`、`pnpm ci:integration:transfer-export`（覆盖事务一致性、并发原子额度预留、中途撤权/隔离/取消/换代阻断、`effect_pending`/`unknown` 对账恢复、`report_citations` 已交付核对与项目包往返）；
    - 真实环境与质量门：Docker 与 Kubernetes 独立真实环境证明（含使用无敏感内容合成文件构造复核后并发撤权交错并直接观测来宾侧首次可见性）、S3 兼容存储真实/独立环境验证、以及阶段 D 独立人工标注留出集与对照组实测报告。

## 替代方案

- **仅给作业展示排序后的相关列表，底层继续全量预挂载**：只减少阅读目录的噪音，无法减少大文件传输与未取用字节暴露；不能宣称完成按需供给，拒绝。
- **向沙箱直接提供对象存储临时签名 URL 或下载脚本**：违背 [ADR 0003](0003-api-only-control.md) 与 `CON-008`（内核独占凭据与外部访问边界），把网络、校验、撤权与预算控制下放给不可信来宾，且无法阻断绕过控制面的重复拉取，拒绝。
- **将运行中补取的文件直接写入可写 `/workspace` 目录**：破坏共享资产来宾只读与不可篡改前提，易与 Agent 自身产物及 `publish_shared_asset` 混淆，且无法提供一致的只读挂载身份，拒绝。
- **维持整卷根目录挂载，仅在卷内使用隐藏子目录（如 `.staging`）作为宿主暂存区**：隐藏目录仍处于来宾挂载树内，无法证明暂存字节对来宾不可见（提案第 7.1 节关键反例），拒绝。
- **另建独立资产取用账本表，或允许对 `effect_pending`/`unknown` 自动重放**：与既有 `job_attempt_effects` 效果结算基础设施重复造轮子，且自动重放未知效果违反 `FR-JOB-005` / `NFR-REL-008` / [ADR 0015](0015-governed-completion-recovery.md)，拒绝。
- **为旧全量预挂载保留长期运行开关，或运行时不支持按需发布时静默回退全量预挂载**：违背 [ADR 0001](0001-no-backward-compatibility.md)（`CON-002`）与 fail-closed 原则，长期维持双轨契约会放大权限、报告引用与提示词漂移风险，拒绝。
- **每个产品领域拆分独立共享资产库或强制上传时必填单一领域**：迫使跨领域文件复制多份版本并由人类手动同步，同时显著抬高上传认知与维护负担，违背 `NFR-UX-001`，拒绝。

## 后续增补（2026-12-31，#2015）

- 维持原「阶段 B/C 按需供给与可信内核隔离」决策不变，仅收敛目录分类与检索排序层为单轨模型（schema 120）：
  - 移除封闭 6 领域、`suggestions`/`pending` 双轨、`classification-backfill.ts` 与 `POST /platform/shared-assets/reclassify`；
  - `shared_asset_version_classifications` 改用 `source`（`auto`/`manual`）与 `manual_override_json` 覆盖列，强特征规则（`ASSET_RULE_REVISION = 12`）直接写入生效分类；
  - `selection-policy.ts` 升级为 `phase-b.selection-policy/v2` 六层软排序，注入目标上下文偏好但不硬隔离跨领域资产；
  - 目录默认按复用热度（`sort=heat`）排序。

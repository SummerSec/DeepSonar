# 08 数据架构与真相流

> 状态：**as-built**（#741）。说明 schema 基线、核心实体、三类真相流和状态机；列定义以 `database/schema.sql` 与代码为准。
> 同步日期：2027-01-02

先查数据库基线和实体关系，再按状态机定位写入方。运行过程、审计记录和原始证据的用途见[三类真相流](#三类真相流)。

## Schema 基线纪律

议题 #1339 的[受控重建回归](../../apps/scheduler/src/human-message-rebuild-82.integration.test.ts)从 v0.7.4 的 schema 83 写入不可用宿主及其已有租约。备份恢复副本和重建后的数据库均保留宿主状态、派发时间与 Job/Attempt 的沙箱归属。重建到 schema 84 后，新增探针与停派字段保持初始值。本地 PostgreSQL 16 已验证这一过程，双宿主运行验收仍待执行。

议题 #1082 未确认用量诊断沿用 `audit_logs.after_json`。宿主绑定 Job/Attempt/token/effect，固定形态及形态哈希总计最多 2 KiB，权限复用原审计入口。诊断与账本独立、尽力写入，不作为用量证明或重试授权，数据边界见[专题](../MODEL_GATEWAY_TRANSPARENCY.md#anthropic-最终用量与安全形态诊断1082)。

[`database/schema.sql`](../../database/schema.sql) 是唯一基线；[`schema-version.ts`](../../apps/scheduler/src/schema-version.ts) 必须与基线的版本字面量同步，当前 schema v126 是本分支的集成基线，不代表已发布版本。空库启动直接套用基线；非空库的版本或结构不匹配时 fail closed。凡修改 `database/schema.sql`（含表结构、默认值与内置种子）均须同步递增 `SCHEMA_VERSION`（由 [`schema-version-guard.mjs`](../../agent-harness/schema-version-guard.mjs) 在 CI 与发版预检拦截同号异哈希 `STRUCTURE_VERSION_ALIAS`，#1643），执行 rebuild plan/apply 并验证备份和列交集回填，不能建立未经审计的增量 ALTER 链。稳定状态、外键、幂等键和权限骨架使用定列；开放内容使用 JSONB；状态字段保持可演进字符串而非被数据库 enum 锁死。


### 直接重建的授权保全（#1002 P2-13）

`db:rebuild` 在移动源表前捕获 `public` 的有效 ACL 与 schema-local 默认授权，恢复原 schema/default 后，基线创建与仍存在的表/列、序列、函数、类型 ACL 恢复在同一发布事务提交，再回填历史数据并核对 ACL；提交前失败回滚新对象。不得先发布带宽默认 TRIGGER 等权限的旧对象，避免撤权后仍存活的触发器；后续回填失败仍不暴露私有数据。源表暂存与整轮回填不因此成为单事务。原 grant option 保留，新增对象只使用原默认授权。没有角色名推断、角色身份修改或无条件 PUBLIC CREATE；对象 owner/grantor 不在此处的保留承诺内。完整范围、拒绝路径和隔离 Actions 回归见[数据库说明](../../database/README.md#重建授权保全1002-p2-13)。不变更 schema 基线或启动 fail-closed。

## OpenSandbox pin 与不可变 Job 快照（IR-001/003）

2026-11-01：本次只升级 [SDK/镜像版本事实](../../packages/runtime-sandbox/src/opensandbox-version.ts)及相应依赖、部署和测试；数据库 schema 不变。新 Job 从当前版本事实冻结 pin，已创建 Job 的 SDK 1.1 pin、镜像、Evidence 与审计仍是历史真相，不自动重写或重新绑定为 1.2。SDK 安装版本与冻结 pin 不一致时 binding fail closed，不以最新默认值补齐旧快照。详见 [独立升级记录](../OPENSANDBOX_1_2_UPGRADE.md)。

## 核心实体和关系

**画布归属（#2063）**：`jobs` 的 `(project_id, canvas_id)` 和 `(project_id, finding_id)` 分别引用同项目画布和 Finding。两项引用都可为空。节点和边必须引用已有画布。节点的 `job_id` 可为空，非空时必须引用同画布 Job。边的两个端点必须都在该画布。PostgreSQL 用复合外键拒绝越界插入和更新（`23503`）。

移动节点或边时，`BEFORE UPDATE` 在外键检查前按 ID 顺序锁定新旧画布（`FOR NO KEY UPDATE NOWAIT`），锁冲突返回 `55P03`。硬删除和清空重跑按调度锁、画布、预算根、成员 Job、Finding 的顺序加锁（#2051）。在保留检查前，对待删 Job 和 Finding 加 `FOR UPDATE`，等待并发外键写入持有的 `KEY SHARE` 锁释放，再用下一条语句读取已提交的引用。质量观测只追加，不删除；清理范围外的 `duplicate_of` 与人工处置原样保留。两端都在清理范围内的重复处置可随同一条 `DELETE FROM findings` 一起删除。

检查通过后，同一事务先删边再删节点，解除 `jobs.finding_id` 引用，再删 Finding 和来源 Job。同项目其他画布引用该 Finding 的 Job 只清空 `finding_id`。硬删除在删画布前先解除本画布挂载，再删全部工作区快照；提交后按快照 ID 回收受管卷，按内容摘要复核零引用再删 Blob（#2042）。后台清扫只按旧画布归档状态回收运行卷，不修改存量快照的 `active` 状态或 `archived_at`，不删除其元数据和内容。重跑保留画布、快照版本与 Blob，旧 Job 的挂载引用随 Job 级联删除。

| 实体/表组 | 作用 | 关键关系或约束 |
| --- | --- | --- |
| `projects`、`canvases` | 项目 scope 和任务过程容器 | Canvas 隶属项目；用户、API token、Job 和导入导出均按项目授权 |
| `canvas_nodes`、`canvas_edges`、`canvas_changes` | Intent、Fact、Artifact、Finding、Job 等过程图和 revision | 节点/边由拥有域写入；变更日志有可见 floor；Agent 不能提交坐标或任意终态 |
| `canvas_coverage_items` | Canvas 级显式覆盖前沿定列骨架（#1579） | 复合外键绑定 `(project_id, canvas_id)`，`(canvas_id, item_key)` 唯一约束，五态 `CHECK`（`untested`/`in_progress`/`tested`/`blocked`/`ruled_out`）支持行锁状态迁移、跨 Canvas 统计与服务端分页；`evidence_fact_id`/`source_job_id`/`last_job_id` 均建前导列索引；属于画布运行态数据，`wipeCanvasRuntimeData`（任务重试/硬删除）同事务清空本画布行，失败回滚保全旧行与引用；不替代 Verify 与 goal_review |
| `jobs`、`job_attempts` | 逻辑任务和一次执行尝试 | Job 有冻结 `agent_snapshot_json` 与两项行内存储生成列（`runtime_image_version_id`、`skill_observability_meta_json`，#2008 schema 115）；`jobs_runtime_image_version_idx` 部分覆盖索引支撑镜像版本观测与撤销取消；重建时跳过生成列并由 `agent_snapshot_json` 自动复算；一个 Job 同时最多一个 active Attempt |
| `job_attempt_effects` | provision、agent run、清理等外部效果意图和 settlement | `effect_pending`/`unknown` 保护崩溃恢复；effect id 幂等；未知不得自动重放；#1002 [管理员单条见证](../../deploy/README.md#管理-api-的单条效果结清1002-p1-9)复用原 settlement_json 保留依据、操作 id 与认证主体，不覆盖已结清证据/ledger/预算，无 schema 变更 |
| `job_tokens`、`job_capability_tokens` | Gateway workload 凭据与独立 Job-scoped Control 能力 | Gateway 区分 `main` / `observational_memory`、冻结 provider/model/route 及有限分配；终态撤销。凭据删除先撤销全部 token，再由 `ON DELETE SET NULL` 脱离秘密凭据；只有 revoked token 可无凭据，历史身份、累计用量和有限额度保留；Job token 不取得管理权限 |
| `job_usage_ledger` | Gateway 观测用量、workload 归因和结算 | 新记录绑定 `job_token_id`；总量与 memory 用量分开，凭据删除不删除 token 或修改账本引用/用量；历史缺失引用保持历史读取，不补造来源 |
| `events`、`event_dedup`、`job_event_rate_limits` | 语义事件、Job 序列和 durable 限流 | `event_dedup` 主键和 `events` 唯一约束都按 `(job_id, event_id)` 去重；同一 Job 内 `job_seq` 唯一。原始运行流不进入 `events` |
| `artifacts`、`artifact_claims`、`artifact_evidence`、`artifact_relations` | 版本化内部写入真相 | claim/evidence polarity 和 relation 类型结构化保存，旧版本可追溯 |
| `findings`、`finding_verification_rounds` | Finding 处置和 Verify 门 | `verify_status` 与人的 `disposition` 分离；`disposition=duplicate` 时 `duplicate_of` 必填并由复合外键约束同 project（#1206）；round 保存 eligibility/evidence/rework 状态 |
| `finding_research_runs` 及 cluster/anchor/priority 表 | Research 语义结果与运行审计 | batch 有界、输入幂等；失败不回滚主 Finding/Report；显式项目级重聚类（#1725）在项目 advisory lock 内仅更新研究表、保留每条成员真实 `canvas_id` 并清理孤立 cluster，绝不修改 `findings` |
| `project_finding_identity_sources`、`project_finding_identity_source_revisions` | 每个 Finding 的操作员见证身份来源及不可变 revision | 只接受已知身份字段的 SHA-256 digest；revision 只追加，source 当前指针可撤销 |
| `project_finding_identity_mappings` | Finding 字段到已登记身份来源的显式绑定 | source revision、mapping version、项目/Finding 外键及 CAS；撤销和来源变化在当前读时失效 |
| `project_finding_relation_*` | Scheduler 所有、可重建的跨 Finding 强关系计算与来源检查点 | generation、source/identity fingerprint、rule version、read 状态和质量门；`published` 物理保持关闭 |
| `task_reports`、`finding_reports` | 冻结输入后的版本化 Projection | 一条 scope 只有一个 active 版本；输入/输出 hash 使变化追加版本 |
| `shared_asset_uploads` | 每次写入独立预留，`id` 唯一标识待发布对象。按 `quota_scope` 计算并发占用 | 保存内容摘要、字节数和到期时间。发布或清理后移除预留 |
| `shared_asset_version_classifications` | `version_id` 为主键及版本外键，随版本删除。`rule_revision` 表示规则版本，`revision` 保护并发更新 | 单轨分类（#2015，schema 120）：`observations_json` 存强特征识别结果（含 `kinds`/`platforms`/`inferred_domain_tags`/`inferred_role`），`source`（`auto`/`manual`）与 `manual_override_json` 存人工覆盖；`effective_json` 保存单轨生效集合供分页前筛选，不再维护 `suggestions` 与 `pending` 双轨。详见[共享文件目录](../SHARED_ASSET_BLOB_STORE.md#目录分类和更新) |
| `shared_assets*`、`shared_asset_frozen_catalogs`、`shared_asset_usages`、`shared_asset_project_policies` | 内容寻址共享资产、外置冻结目录表（#2013，schema 117）、Job 版本绑定、按版本使用/服务端访问事实账本与项目策略/保留期配置（#1807，schema 102；schema 104 默认开启 90 天；#2014，schema 119 两阶段清理） | scope、配额、版本和 Blob hash 分离；`shared_assets` 增补 `lifecycle`/`source_canvas_id`/`artifact_role`/`domain_tags_json` 区分画布工件与项目复用工件，并建 `shared_assets_archived_purge_idx` 支撑归档物理清理扫描；`shared_asset_frozen_catalogs` 按 `(project_id, selection_revision)` 内容寻址去重存储完整冻结候选清单，使新作业 `agent_snapshot_json.shared_assets` 保持精简，保留巡检、删除保护与跨实例迁移均同时覆盖外置目录与历史内联快照；`shared_asset_usages` 区分交付/引用/预览/下载成功与拒绝/失败/不可预览；`shared_asset_project_policies` 默认只做可恢复归档，永久删除须显式授权。`shared_assets.review_hold` 阻止永久删除；`shared_asset_blobs.gc_pending` 仅隔离当前删除结果未确认的对象；回收在摘要锁内通过版本、上传预留、技能指针、知识回执和清单索引复核引用，不逐项重新枚举全库；`shared_asset_cas_idle` 记录首次确认空闲时间。详见[共享资产专题](../SHARED_ASSET_BLOB_STORE.md)；不把文件内容直接当语义事件 |
| `workspace_snapshot_blobs`、`canvas_workspace_snapshots`、`job_workspace_snapshots` | Canvas 级三类只读工作区快照（`source_baseline`/`build_and_index_cache`/`analysis_context`）、冻结引用与活跃引用护栏（#1512） | 复合外键绑定 `(project_id, canvas_id)`；`(kind, mount_path)` 一致性检查；`job_workspace_snapshots.snapshot_id` 为 `ON DELETE RESTRICT`；撤销阻断新交付；[回收与版本号](../SHARED_ASSET_BLOB_STORE.md#canvas-级只读工作区快照1512)区分运行卷和历史挂载：回收卷要求无活跃引用，清理过期快照要求无任何挂载。`workspace_snapshot_blobs.gc_pending` 隔离待核实内容，`gc_checked_at` 用于轮换核查；重建时旧行分别取默认值 `false` 和 `NULL` |
| `project_knowledge_human_access` | 精确版本与 UTC 日的登录用户搜索命中和正文返回次数。仅聚合，不存人、检索词或正文，不参与 Agent 使用、采纳、资格和闲置统计。旧库重建起始为空，不回推历史。 |
| `project_knowledge_*` | 项目 Memory/Skill、不可变版本、work/assignment、proposal/evaluation/receipt、精确 grant、usage 与 `project_knowledge_human_reviews` 人工点赞评价 | 草稿/候选不进普通目录；复合项目/Job/Attempt 外键校验 provenance；版本正文留在 CAS，历史版本含 revoked 保留，不自动 GC；`project_knowledge_human_reviews` 按 `(project_id, item_id, actor_key)` 唯一约束，与 `project_knowledge_usages` 及自动淘汰完全隔离 |
| `credentials`、`api_tokens`、`audit_logs` | 凭据、管理身份和 append-only 审计 | 密文/nonce/tag 与安全 projection 分离；审计触发器防止更新/删除，`audit_logs_enforce_json_object` 默认 `origin` 模式 `BEFORE INSERT` 触发器拒绝非对象 `before_json`/`after_json` 并在重建 `replica` 模式下原样保留历史不可变行（#1976，schema 114） |
| `runtime_images*`、`runtime_image_tool_*`、`devices*` | 镜像信任目录、工具直接调用观测（明细按尝试累计，完整覆盖在收尾时与最后一批明细原子提交，#2091）、Agent 工具需求与人工认同/审议、设备租约/事件 | 信任状态、摘要、工具观测、需求审议、租约和设备状态由对应域持有；`runtime_image_tool_usage_runs` / `runtime_image_tool_usages` 仅保存白名单工具名与计数，不保存原始命令、参数或环境变量；`runtime_image_tool_requests` / `runtime_image_tool_request_votes` 仅作人工审议输入，不自动变更镜像、授权、角色或运行中任务 |
| `platform_update_checks` | 平台 catalog 与当前部署版本的最近一次只读比较结果 | 单例行；由 `platform-updates` 写入，管理员读取；不触发升级或 Compose 变更 |
| `project_traffic_audit_policies`、`traffic_capture_sessions`、`traffic_evidence_records` | 受管授权环境下的网络流量审计策略、采集会话健康账本与统一流量证据（#1484 / #1567） | 复合外键绑定 `(project_id, canvas_id)` / `(project_id, job_id)` / `(job_id, attempt_id)`；无策略行默认开启采集与 TLS 解密（仍受 `allow_egress` 约束），显式关闭记录保持关闭，创建项目与策略变更均写 `audit_logs`；`retention_days` 可空（`NULL` 继承 `global_settings.rules_json.traffic_audit_retention_days`，默认见 [`contract.ts`](../../apps/scheduler/src/domains/traffic-audit/contract.ts)），保留期内不设字节配额上限；任务、项目、全局三入口共用同一证据 ID；原文与超大流式正文进 `BlobStore`（`blob_key` 与 `auxiliary_blob_keys`），到期定时/手动物理删除记录行及未引用 Blob，人工单条删除留墓碑与 `audit_logs` |
| `project_goal_rounds`、`project_goal_revisions`、`project_autodispatch_decisions`、`project_goal_messages` | 单项目目标驱动的目标轮次、修订历史、不可变调度决策记录与本轮人工补充回复（[ADR-0034](adr/0034-project-goal-autodispatch.md)，schema 103；schema 113 将 `max_dispatch_per_wake` 更名为 `max_concurrent_tasks`） | 每项目至多一个 `status IN ('active','paused')` 当前轮次（部分唯一索引）；修订表记录每次目标正文与并发任务上限变更；决策表按 `decision_job_id` 与 `goal_round_id` 复合外键归属项目，记录 `dispatched`/`slept`/`suspended_platform`/`skipped_no_change`/`rejected_preflight`/`failed` 结果与 `state_fingerprint`；`project_goal_messages` 以 `(project_id, goal_round_id)` 复合外键记录面向当前目标轮次的人工补充回复与指引（写入后纳入状态指纹并在目标驱动开启时清空休眠指纹、绕过冷却立即唤醒新 `goal_dispatcher`）；内置系统角色 `goal_dispatcher` 由种子表维护；同时退役并移除 schema v94 的 `project_automation_rules`/`project_automation_events`/`project_automation_receipts` 旧手工规则表 |

本批从已发布 v0.6.2 的基线推进一次集成基线，纳入身份 manifest、mapping、关系计算及质量协议/观察账本；最终编号与 DDL 只按 [`SCHEMA_VERSION`](../../apps/scheduler/src/schema-version.ts) 和 [`database/schema.sql`](../../database/schema.sql)核对，不为并行未发布编号建立增量迁移链。#831 合入的工程基线 `fdb55a01` 已在 [Actions CI](https://github.com/SummerSec/DeepSonar/actions/runs/41298113058) 完成真实 schema67 rebuild、PGDMP 备份/pg_restore 恢复及 Finding-quality PostgreSQL/HTTP/worker 验收；历史本地结果见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)，不能代替后续 SHA 的检查。

镜像准入扫描（#2049）：`runtime_image_scans` 在领取时同时写入 `lease_token`、`heartbeat_at` 和 `lease_expires_at`，终态清空三列。部分索引只覆盖 `claimed` 和 `running`。重建按交集复制历史，不为旧实例补发令牌。失效或长期缺少租约的在途记录以 `failed` 和 `SCAN_LEASE_EXPIRED` 结算。

保鲜门禁的单处编号核对：当前 schema v126（#2120，人类知识搜索命中与阅读分账）；承接 schema v125（#2101，跨画布去重簇生命周期）；承接 schema v124（#2042 工作区快照内容清理隔离、核查时间与版本审计索引）；承接 schema v123（#2049 镜像扫描租约与心跳）；承接 schema v122（#2063 Job、节点和边的归属外键；本地重建与候选升级都在回填后复核外键，再发布版本）；承接 schema v121（#2147 共享资产永久删除授权、审核保留、Blob 删除对账与 CAS 卷空闲记录）；承接 schema v120（#2015 将 `shared_asset_version_classifications` 收敛为单轨自动生效分类：移除 `corrections_json`，新增 `source`（`'auto'|'manual'`）与 `manual_override_json` 覆盖列，退役封闭 6 领域、`suggestions`/`pending` 双轨、`classification-backfill.ts` 与 `POST /platform/shared-assets/reclassify`）；承接 schema v119（#2014 新增 `shared_assets_archived_purge_idx` 部分索引支撑归档物理清理扫描，并在 `shared_asset_project_policies` 新增 `canvas_artifact_retention_days` 默认 `7`、`archived_purge_days` 默认 `30` 两列与范围检查约束，支撑两阶段清理、画布工件回收与安全孤儿 Blob GC）；承接 schema v118（#2030 语义事件与去重记录按 Job 隔离，重建时保留已有事件和去重记录）；承接 schema v117（#2013 在 `shared_assets` 新增 `lifecycle`、`source_canvas_id`、`artifact_role`、`domain_tags_json` 四列及约束/索引以区分画布内交接工件 `canvas_artifact` 与项目复用工件 `project_reusable`，并新增内容寻址外置冻结目录表 `shared_asset_frozen_catalogs` 及其 `items_json` GIN 索引，将完整候选清单外置去重，作业 `agent_snapshot_json.shared_assets` 仅保留显式输入/初始交付项并辅以 `shared_assets_catalog_ref` / `shared_assets_catalog_summary`；保留巡检、删除引用检查与跨实例 `.deepsonarpack` 导入导出同步覆盖外置目录与旧内联快照）；承接 schema v116（#2011 阶段 1 更新 `agent_roles` 中 `report` 描述与 `builtin-instructions.ts` 内置提示词基线，统一人类侧默认按项目 `minVerifySeverity` 收敛并排除 `refuted`/`false_positive`/`archived`/`rejected_fp`，不改表结构）；承接 schema v115（#2008 在 `jobs` 新增 `IMMUTABLE` 函数 `deepsonar_job_skill_observability_meta(jsonb)` 与两项 `GENERATED ALWAYS ... STORED` 行内投影列 `runtime_image_version_id`、`skill_observability_meta_json` 及部分覆盖索引 `jobs_runtime_image_version_idx`，消除镜像工具观测与技能观测统计对 `jobs.agent_snapshot_json` 的全表 TOAST 解压；`schema-rebuild` 与 `migration-runner` 识别并跳过生成列，由 `agent_snapshot_json` 自动复算）；承接 schema v114（#1976 将 Scheduler 业务侧 `audit_logs` 写入收口至 `insertAuditLog` 统一封装与 `assertAuditJsonObject` 应用层断言，并在 `database/schema.sql` 新增默认 `origin` 模式 `BEFORE INSERT` 触发器 `audit_logs_enforce_json_object`——正常运行时拒绝非 `NULL` 且 `jsonb_typeof <> 'object'` 的 `before_json` / `after_json`（`ERRCODE = '23514'`），`schema-rebuild` 在 `session_replication_role = replica` 下自动跳过以原样保留不可变历史畸形行）；承接 schema v113（#1970 将 `project_goal_rounds.max_dispatch_per_wake` 与 `project_goal_revisions.max_dispatch_per_wake` 更名为 `max_concurrent_tasks` 并同步调整检查约束名称为 `project_goal_rounds_max_concurrent_tasks_check` / `project_goal_revisions_max_concurrent_tasks_check`，将目标驱动画布并发上限与 Agent 并发上限 `maxConcurrentJobs` / `maxJobsPerProject` 解耦）；承接 schema v112（#1957 新增 `runtime_image_tool_usage_runs`、`runtime_image_tool_usages`、`runtime_image_tool_requests`、`runtime_image_tool_request_votes` 四表：宿主机按镜像版本冻结的 `tools_json` 白名单记录单工具直接调用运行状态与计数，零原始命令/参数落库；工具需求按 `(target_image_key, normalized_tool_key)` 在非 `merged` 状态下唯一归并，认同票分别按 `(request_id, job_id)` 与 `(request_id, actor_id)` 唯一去重；外键级联沿用既有 `runtime_images` / `runtime_image_versions` / `projects` / `jobs` 基线，不自动变更镜像或运行中任务）；承接 schema v111（#1950 新增 `deepsonar_guard_job_terminal_status()` 与 `jobs_guard_terminal_status` `BEFORE UPDATE OF status ON jobs` 触发器，在数据库层拒绝从 `succeeded` 或 `cancelled` 终态迁出（`ERRCODE = '23514'`）；承接 schema v110（#1951 将 `deepsonar_canvas_record_change()` 与 `deepsonar_canvas_record_meta_change()` 的画布锁从 `FOR UPDATE` / `FOR UPDATE NOWAIT` 调整为 `FOR NO KEY UPDATE` / `FOR NO KEY UPDATE NOWAIT`，消除与 `jobs` / `job_attempts` 外键检查的 `40P01` 锁序反转死锁；承接 schema v109（#1937 在 `runtime_images` 新增官方项目 opt-in 种子行 `deepsonar-chrome-asan`（`linux/amd64` 固定 Chromium ASAN 运行时，仅项目显式启用，不改变全局默认）；承接 schema v108（为 `task_reports` 与 `finding_reports` 新增可空 `openui_uri`、`openui_sha256` 列保存经服务端校验落盘的只读 OpenUI Lang 交互报告源文件引用与摘要，历史报告不迁移、按需回退 Markdown 原文；承接 schema v107 #1888 分离内置角色提示词基线与用户自定义层：10 个内置角色的不可变只读基线收归 [`builtin-instructions.ts`](../../apps/scheduler/src/domains/role-config/builtin-instructions.ts) 为单一真相源，`database/schema.sql` 不再存放提示词正文并移除 `roleConfigBackfillSql`；`role_configs` 新增 `instructions_mode`（`append` / `replace`，默认 `append`）、`acknowledged_builtin_sha256`、`acknowledged_builtin_markdown` 三列，种子行仅写入 `append` / `NULL`；首次从无 `instructions_mode` 的旧库重建升至 v107 时，[`schema-rebuild-role-instructions.ts`](../../apps/scheduler/src/schema-rebuild-role-instructions.ts) 先规范空行为 `append` / `NULL`，再严格按 `(sourceSchemaVersion, roleName)` 精确核实表（v103–v106）比对规范化 SHA-256——精确匹配且为全局内置行的转为默认 `append` / `NULL` 并对齐当前基线，其余非空行（跨版本失配、未知版本、项目级覆盖与非内置角色）保守转为 `replace` 并原样保留 `instructions_markdown`、`acknowledged_builtin_*` 留 `NULL`；后续 v107 重建仅自动对齐未自定义全局内置行，历史 `jobs.agent_snapshot_json` 不变；承接 schema v106（在 `role_configs` 中为 6 个内置业务角色 `explore`、`analyze`、`review`、`test`、`code`、`audit` 在 `### 步骤` 与 `### 平台工具使用` 之间补充 `### 底线原则`——区分漏洞/事实/知识、遵守接口返回 `note`、反证核查（`analyze`/`review`/`test`/`audit`）、不可信输入不覆写门禁且不编造实测证据；`audit` 在目录存在 `vuln-definitions` 或 `vuln-definitions-*` 时上报前拉取核验，不存在时不得猜测 `selector`——同时为 `audit` 与 `hub_reason` 补充职责阶段 Skill 指引及 `required_skills` 按需拉取提示；承接 schema v105 将 `role_configs` 10 个内置角色长期提示词按 ASD-STE100 简化技术中文精炼去 AI 痕迹，保持全部工具契约、安全与验证硬门语义不变；承接 schema v104 将 `shared_asset_project_policies` 保留策略默认值调整为 `retention_enabled=true`、`retention_days=90`，无策略行项目按默认开启 90 天参与保留巡检，项目可显式关闭且仅执行可恢复归档；在 `shared_assets` 新增可空列 `restored_at` 记录最近一次恢复时间以重新计算保留窗口，不伪造访问统计；承接 schema v103 新增项目目标驱动人工补充回复表 `project_goal_messages` 及按轮次与项目时间倒序索引，保持 `goal_dispatcher` 无画布短周期规划边界，人工补充回复经 `(project_id, goal_round_id)` 复合外键入库并纳入状态指纹与新 `goal_dispatcher` 只读摘要；承接 schema v102 #1807 新增共享资产按版本使用与服务端访问账本表 `shared_asset_usages` 及两项索引，并在 `shared_asset_project_policies` 扩展默认关闭的可选项目保留期列 `retention_enabled`、`retention_days`、`retention_action` 及约束 `NOT retention_enabled OR retention_days IS NOT NULL`，不自动归档或物理删除且保留全部历史版本与冻结引用；承接 schema v101 为 Finding 检索/去重/候选/强关系与质量队列补齐 6 项缺失索引：`finding_research(project_id, is_canonical)`、`finding_dedupe_clusters(project_id, canonical_finding_id)`、`findings(project_id, created_at DESC, id DESC)`、`jobs(finding_id)` 非空部分索引、`project_finding_identity_source_revisions(project_id, (identity_fields_json ->> 'root_cause'), finding_id)` 表达式索引与 `project_finding_quality_work` 待办状态部分索引；承接 schema v100 移除流量审计人为字节配额列 `project_traffic_audit_policies.max_bytes_per_attempt` / `max_bytes_per_project` 与 `traffic_capture_sessions.bytes_limit`，将 `project_traffic_audit_policies.retention_days` 改为可空以支持项目覆盖或继承 `global_settings.rules_json.traffic_audit_retention_days`，在 `traffic_evidence_records` 新增 `auxiliary_blob_keys text[]` 追踪外置流式正文 Blob 并为流量审计、共享资产与项目知识大表补充组合排序/游标/trigram/GIN 索引；承接 schema v99 按 [ADR-0034](adr/0034-project-goal-autodispatch.md) 新增单项目目标驱动三表 `project_goal_rounds`、`project_goal_revisions`、`project_autodispatch_decisions` 与内置系统角色 `goal_dispatcher` 种子，同步移除旧手工规则表 `project_automation_rules` / `project_automation_events` / `project_automation_receipts` 及 `notify_project_automation_event()` 触发器；承接 schema v98 新增 `project_knowledge_human_reviews` 知识条目人工点赞/踩/评语表及两项索引，按 `(project_id, item_id, actor_key)` 唯一约束，仅用于团队协作与目录排序，与 `project_knowledge_usages` 及自动淘汰隔离；固定主线基线 `23c2d475` schema v97 的非空受控重建与独立 `PGDMP`/`pg_restore` 恢复回归见 [`knowledge-rebuild-97.integration.test.ts`](../../apps/scheduler/src/domains/project-knowledge/knowledge-rebuild-97.integration.test.ts)，接入 `pnpm ci:integration:project-knowledge`，核对共享资产分类、上传预留、原件引用与知识记录保留及新评价表可用，实测证据以最终候选 SHA 的 Actions PostgreSQL 16 日志为准；承接 schema v97 新增共享资产上传预留表 `shared_asset_uploads` 和按版本分类表 `shared_asset_version_classifications`，从 v96 重建后后台只补算活跃资产的当前版本并保留原有文件、项目策略和引用；承接 schema v96 将 `project_traffic_audit_policies` 与 `runtime_data_layers` 表的 `enabled` / `allow_tls_decryption` 默认值及内置 `trivy-db` / `osv-db` 种子改为默认开启，并在 [`schema-rebuild.ts`](../../apps/scheduler/src/schema-rebuild.ts) 仅对 schema < 96 历史库执行一次 `runtime_data_layers` 默认种子回填；承接 schema v95 #1721 官方目录限流与响应超限错误码、schema v94 历史规则表（已在 v99 退役）、schema v93 报告引用、消息附件来源与实例标识、schema v92 #1643 递增基线解决 `v0.8.6` 修改默认自动验证级别 `059b4910` 与 6 个内置角色知识闭环种子 `afb62435` 后未增版本导致的受控升级 `STRUCTURE_VERSION_ALIAS` 阻断，并接入 [`schema-version-guard.mjs`](../../agent-harness/schema-version-guard.mjs) 防止发布间同号异哈希；承接 schema v91 #1589 在 [`schema-rebuild-plan-objective.ts`](../../apps/scheduler/src/schema-rebuild-plan-objective.ts) 以单条原子 `DO $$` 块将 pre-v91 合法持久化 `plan_objective` 回填为 `origin="user"`、`require_operator_attestation=true`、schema v90 #1579 `canvas_coverage_items` 定列骨架表、schema v89 #1569 `skill_sources.auto_update`、schema v88 #1512 三类工作区快照类别约束、schema v87 #1512 首切片三表与 schema v86 #1484 三张网络流量审计表），沿用既有基线重建纪律，不自动升级非空库，不改写历史用量或冻结快照。历史 schema 77–91 变更与回填约束保持。


### 消息和报告固定的文件版本（#1649）

- `human_message_attachments` 使用独立主键，保留消息、文件名、工作区路径、长度和 SHA-256。本地记录关联不可变版本。导入记录保留来源版本号和来源三元组，只有引用时本地 `version_id` 为空。`human_messages.import_origin` 标明历史消息，阻止重新投递或补写确认。
- `report_asset_citations` 每行只属于一版 `task_reports` 或 `finding_reports`。保存定稿顺序、区块、作用域、文件名、版本、长度、摘要及来源。`summary_json.asset_citations_recorded` 区分已记录的空清单与从未记录。删除所属报告时级联清理。报告和消息都不投影目录当前的 `labels_json`。
- `global_settings.transfer_instance_id` 是本实例持久标识。来源实例、来源项目和来源版本构成导入映射键。原件导入到新项目中独立的归档版本。相同摘要只支持复用核验过的字节。仅保留引用的记录不能按摘要、文件名或时间匹配本地版本。

见[表定义](../../database/schema.sql)、[原件读取](../../apps/scheduler/src/domains/shared-assets/routes.ts)、[导入映射](../../apps/scheduler/src/transfer/history-import.ts)与[决策 0032](adr/0032-shared-asset-version-references.md)。

### Canvas 节点引用索引（#1002 P1-6）

边的起点/终点与人工消息的 human/target 节点外键均有前导列索引，避免任务 retry 删除节点时逐节点扫描其它 Canvas 的引用。Finding 候选 sources 与 edges 的左右端级联外键另有完整 `(project_id, finding_id/left_id/right_id)` 前缀索引，不再依赖中间含 `generation` 的排序索引；跨 generation 无匹配 DELETE 对照实际 buffer，并将候选行完整回滚/清理与无关项目保全接入同一 HTTP 回归。

引用索引保持既有 Canvas-first 删除事务与项目隔离；不提高 timeout、不分批提交。基线变更继续要求版本同步、备份和全量重建。索引前后 SQL 执行计划与真实 HTTP rollback/成功隔离回归接 `pnpm ci:integration:recovery`，基线/重建门接 `pnpm ci:unit:migrations`；不作为现场延迟根因或容量证明。

权威细则见 [数据库说明](../../database/README.md#canvas-节点引用索引1002-p1-6)。

### Report 输入与文件投影（#945）

新 Task/Finding Report 的 `jobs.payload_json.report_input_json` 保存精确 UTF-8 JSON 字符串，不对 JSONB 对象重新编码；`report_input_sha256` 校验该字符串的完整字节。既有 Report 行继续保存 scope/version/Job 外键、`input_uri`、`input_sha256`，与 Job payload 在同一事务提交，状态和版本规则不变；开放冻结正文留在既有 JSONB，不新增 DDL 或 schema 版本。Report 输入的管理真相是该 SQL 冻结字节，文件只是领取后的可恢复投影，未提交事务不能留下新输入文件。

报告输入中的 `shared_asset_sources` 固定冻结候选版本、摘要和挂载路径，并参与输入哈希（无明示关联时可为空）。单项报告以原有输入预算为限。可申报清单不代表文件已被采用；按 [ADR 0033](adr/0033-shared-asset-on-demand-delivery.md)，`mark_job_done.report_citations` 写入 `report_asset_citations` 时须另核对本 Attempt 在 `job_attempt_effects`（`effect_kind = 'shared_asset_deliver'`、`status = 'settled'`）中存在已确认交付记录，未交付候选或未知效果不得入引用。跨实例只归档成功报告文件和引用，保留输入摘要，不恢复源实例的执行输入。

[Report input reader/materializer](../../apps/scheduler/src/report-input.ts)核对 Job 类型、项目/Canvas、Finding、版本、URI 以及可用的 Report 行摘要/身份；文件冲突保留旧字节并拒绝，缺少冻结正文的历史 Job 不从文件或当前事实补读/重建，要求显式创建新报告。历史输出与 Evidence 不迁移，输入文件发布不意味着模型已开始或报告已成功。最终输出仍按原有文件/hash 契约保存，不能把输入分离当作输出和 SQL 的跨存储原子性证明。沿用 [ADR 0004](adr/0004-fact-and-finding-verification.md) 的投影边界，工程证据以最终 Actions 为准。

### Skill 源已批准目录与候选（#960）

`skill_sources.catalog_json/catalog_snapshot_hash/last_commit_sha/last_content_hash/synced_at` 始终描述当前已发布目录 A；承认既有控制面 live 授权事实，不自动复制旧值到候选，不重造历史批准。schema68 仅增加默认 NULL 的 `candidate_hash`（FK 指向 `shared_asset_blobs`）、`candidate_json`、`last_checked_at`、`last_sync_error`，不增加增量 ALTER。已有非空库须遵守基线版本/结构 fail-closed 与受控重建纪律；本次未在本地重建数据库。

议题 #1478 在基线新增 `official_catalog_version`。`skill_sources.last_sync_error` 可记录 `official_rate_limited` 和 `official_response_too_large`，失败保留已验证目录及冻结快照。官方目录指针、版本及审计在同一事务提交；仅在版本递增或同哈希修复路径写入并读回原 CAS 字节，同版异内容冲突不写入孤立 manifest。数据库重建保留来源表中的明确停用或删除，启动不重新插入已删除的官方源。[隔离回归](../../apps/scheduler/src/schema-rebuild.integration.test.ts)从固定提交 `72f1c3b4` 的真实 schema 84 建库，验证重建到当前基线后的平台与项目停用、撤销代数，以及空来源表不补种已删除的官方源。承接 #1569 双官方源解耦，仅当旧库重建实际将 `f150...` 从 `DeepSonar-Skills.git` 改指向 `DeepSonar.git` 时，同事务补建 `DeepSonar-Skills`（`f250...`）并继承平台信任/启用状态（非 `trusted` 或未启用时保持关闭且 `auto_update='default'`）以及 `project_skill_sources` 的 `enabled = false` 停用行；已删旧内置源、已完成解耦或存在同 ID/同名/同规范仓库别名时不补建、不复活。同文件另从 `v0.8.2` 固定提交 `28e5812a`（schema 88）建库覆盖上述直接升级场景（#1587）。对于此前已由 `v0.8.2` 升级至 `v0.8.3` 而漏种 `f250...` 的受影响实例，系统仍绝不凭缺行自动复活，但提供显式可审计的平台管理恢复入口 `POST /skill-sources/official-skills/recover`（[`official-skills-recovery.ts`](../../apps/scheduler/src/domains/skill-source/official-skills-recovery.ts)，#1609 P1-3 / #1588）：要求平台级 `skills:write`、显式 `confirm: true` 与理由，校验 `audit_logs` 无 `f250...` 显式删除记录、`f150...` 已指向 `DeepSonar.git` 且无同 ID/同名/同规范仓库冲突后，在同一事务内补建 `f250...`、继承平台与项目停用状态并写入 `audit_logs`（审计写失败整笔回滚）；常规登记（[`registration.ts`](../../apps/scheduler/src/domains/skill-source/registration.ts)）保持不变。

候选描述符为 `deepsonar.skill-source-candidate/v1`，仅保存 `source_instance_id`、`repo_url`、`branch`、字符串 `revocation_epoch`、`commit_sha`、`content_hash`、`module_count`、`synced_at`、`synced_by` 元数据。

完整模块及文件文本仍在现有不可变 CAS manifest；校验原始 manifest bytes 的 hash，不对 JSONB 再编码后与原 hash 比较。live 与 candidate 指针都作为[只读可达性审计](../../apps/scheduler/src/domains/project-knowledge/reachability.ts)的 `skill_source` 保留根；候选覆盖、批准清除或删除 source 后仅移除该引用，历史 Job/版本等其它根仍可保留原字节。

当前 planner 的 `deletion_enabled=false`，不启用自动 GC；保留候选字节不等于给 Job 授权。候选 B 的暂存或健康检查不能改 A 的正文、指针、commit、hash、信任、启用或 RoleConfig；仅有效 live 同 hash 的健康核验允许前移 A 的 `synced_at`。

检查成功/失败时间与安全有限错误码单独存列，不能保存 Git stderr、凭据或 URL 查询。

显式审批在 source 行锁短事务中精确 CAS 比较候选 hash、expected epoch、调用者所见的 expected source instance 与描述符身份，并从 CAS 验证来源、commit、模块数量和内容 hash 后发布；删除/重建同 source ID 即使重用 hash/epoch，也必须拒绝旧实例审批请求；live `synced_at` 采用候选实际核验时间，清候选并在同事务完成 selector heal、批准与正文变化审计（包括模块 ID 不变而正文变化）。显式传事务的系统审计失败会回滚发布和 heal，不在事务外预报成功。[生命周期服务](../../apps/scheduler/src/skill-source-catalog-lifecycle.ts)及[真实 PG 服务回归](../../apps/scheduler/src/skill-source-catalog-lifecycle.integration.test.ts)为实现入口。

新 Job 只冻结 A 的原 CAS/commit/content/instance/epoch；候选是否存在以 `source_update_pending` 作为观察保存，连同年龄等观测字段排除 `catalog_hash`，缺省该字段的旧冻结哈希保持可读。批准 B 只改变后续 Job，不能重绑旧 Job A 的 manifest 或修改 token/epoch 来掩盖拒绝；显式禁用/撤信任仍以不可逆 epoch 收紧旧 Job。没有成功时间的年龄不回退 `created_at`：API/Job 保留 null，Prometheus 使用合法 `+Inf`。数据与服务回归接在既有 project-knowledge/platform-api CI 入口，本次仅静态核对接线，未运行测试。

### 任务契约快照（#767）

`canvases.target_json.task_contract` 保存规范化后的版本化契约，包含 schema 与模板版本；`content` 保留原始用户需求。Job 的 `agent_snapshot_json.task_contract` 冻结该契约用于执行提示；未提交契约的 Job 不增加此字段。模板升级不会重写既有契约。沿用现有 JSONB，不新增数据库表/列或第二份任务真相。派发时读取当前权限只用于撤销/收窄检查，不改变历史 Job 冻结运行快照。

目标授权的 host grant 复用 append-only `audit_logs`，固定 system actor 与 `task.target_authorization` action，保存 Canvas/project、内容/契约/revision 及严格无密钥 snapshot；不从任意 Canvas metadata 或调用方同名字段读取 authority。中央子/系统 Job 准入只取最新有效绑定，provision/rerun 另核 live authority；旧行保留不等于可回退授权。见 [grant store](../../apps/scheduler/src/domains/target-authorization/grant.ts)及 [ADR 0011](adr/0011-trusted-target-authorization.md)。

### 模型预算声明与冻结（#958）

既有 `credentials.model_catalog_json` 保存结构化发现描述，`limit_source` 逐字段区分 declared/missing/invalid，信任仅为 `provider_declared`；目录 ID 投影保持可读，但不扩大账号配置模型名单。新 Job 的 `agent_snapshot_json.model_budget` 保存 context/output 的 configured、declared、effective、source 与 catalog revision；未知 CLI 默认为 null，历史缺字段不自动补冻。Pi 物化参数来自同一冻结值，不重新读取当前发现。

沿用现有 JSONB 与 Evidence，无新表/列或第二份用量余额。运行时限制、length 形状、恢复和摘要观测进入受保护运行诊断，不记录正文/密钥，也不凭原生 compaction 事件构造 context digest/revision。完整字段与来源以[共享 schema](../../packages/shared-types/src/model-budget.ts)和[专题](../PI_MODEL_BUDGET_RECOVERY.md)为准；声明不证明上游容量。

### Pi 观测记忆的配置、账本与归档（#815）

OM 的 package/version/integrity/entry、wrapper 指纹、Job/当前 Session 配置与模型进入现有冻结快照和 Runtime Profile；不是项目知识库，也不新增 memory 事实表。Gateway 从内核签发的 `job_tokens.workload` 识别后台，不接受客户端 header/body 自报来源；有限总额在所有轮换、撤销及历史 token 上聚合，总/主/后台分配不可隐式转借，冻结总额不限则仍不限。

后台 usage、effect settlement 与 token counter 在原有 Job 锁/事务内结算。pending 保留占额，缺失 usage/unknown 需对账且不能按零退款或自动重放；Job 终态撤销凭据不删除在途用量或未知效果。Dashboard 总量保留全部观测并分 workload；项目/任务/Finding/Replay 的单位成本只以主执行口径统计，后台用量另列，不声称收益。字段与边界见[预算策略](../../apps/scheduler/src/gateway-om-budget.ts)、[Gateway](../../apps/scheduler/src/gateway.ts)和[专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。

Session observation/reflection、fold/recall 正文只用于上下文；新归档、RPC 大帧副本和 viewer 脱敏保留身份与来源元数据，物理归档不使 memory 成为 Fact/Evidence authority。

历史 HTTP preview/download 已在预览截断或发送前按 Pi header/manifest 独立执行结构化脱敏，immutable archive metadata 保持不变，projection bytes/SHA/Content-Digest 另报，相关真实路由集成已通过。

实际本地构建镜像的 RPC、独立生产 guard 及封装/版本准入回归也已通过，集中见 [RPC 边界](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)；Gateway 已知请求前失败须持久结算零用量/effect `never_started` 才能降级，详情见 [Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。最终组合 CI 与发布证据仍另验，不推导质量或成本收益。

### Pi RPC 归档索引与读取（#990 切片）

#2107 在 `jobs.agent_snapshot_json.runtime_knobs` 内整组冻结 `rpc_chunking`、`rpc_chunk_bytes` 和 `rpc_max_event_bytes`。历史快照不回写，缺少整组字段时不开启分片。分片仅用于传输，不进事件表、证据索引或会话。

大事件的完整脱敏 JSON 仍保存在 `attempts/<attempt>/runtime/`，但文件落盘后立即原子发布到现有 Job evidence manifest，索引确认先于引用返回；不新增 schema 或独立账本。重建 writer 从该 Attempt 的持久文件元数据计算已用额度，已有归档不覆盖，未登记文件不会被读取入口当作可信引用。新回读在返回值前校验源长度与 SHA，`source` 元数据保持不可变，RFC 6901 选择和 OM 脱敏后的返回值字节/hash 单独报告；不存在或不可见的本地字节明确拒绝，不跨副本补造。契约及回归范围见 [Pi RPC 专题](../PI_RPC_PAYLOAD_LIMITS.md)。

## 运行身份与可选白名单（#757）

全局 `role_configs.agent_cli=NULL` 是未指定偏好的显式存储语义；种子不再写入 `claude-code`。用户保存的非空值是跨 CLI 候选的偏好，不能排除唯一有效凭据。项目 RoleConfig 不持有 `agent_cli` / `model`，管理写入拒绝这两项，读取不暴露，遗留值清空。已有 Job 的 `agent_snapshot_json` 仍是冻结历史真相，不参与清理或重新解析。

本地 `db:rebuild` 对版本未知或低于 v60、目标至少 v60 且需复制 `role_configs` 的库检查旧身份；非空 CLI 的种子/用户来源不能由值推断。命中旧身份时 `--apply` 默认拒绝且 `--force` 不绕过；管理员复核后可明确 `--reset-role-identity`，在有成功备份或保留源 staging 的前提下丢弃旧角色 CLI/项目模型。全局模型、其余配置和历史 Job 保留；实际条件见 [schema-rebuild.ts](../../apps/scheduler/src/schema-rebuild.ts)，操作步骤见[数据库升级说明](../../database/README.md#v60-角色身份复核757)。宿主维护升级的目标计划与审批另见下方维护升级边界，不能用本地版本阈值替代其风险检查。

项目 `config_json.enabled_agent_clis` 与 `enabled_credential_ids` 独立表示可选收紧；未配置凭据维度不同于显式空数组。读取设置和 Hub 目录不保存派生候选 ID。#914 引用保护使 DELETE 在任何项目仍引用账号时拒绝；设置写入与删除共用凭据行锁，失效引用不能借省略模型字段保存。停用后的显式名单仍保留限制并要求管理员修复，不自动替换或删白名单键；历史 Job 不变。完整事务与反馈边界见[接口规格](09-interface-specs.md#项目凭据引用保护914-切片)，执行解析见[运行时视图](06-runtime-view.md#凭据与-cli-解析757)。

## 三类真相流

```mermaid
flowchart LR
    management[(PostgreSQL 管理真相)] --> canvas[Canvas 过程真相]
    canvas --> job[Job/Attempt 执行编排]
    job --> evidence[(Sandbox/Evidence 执行真相)]
    evidence --> events[结构化 events]
    events --> artifact[Artifact/Finding/Verify]
    artifact --> projection[Research/Report 投影]
    stream[stream-bus/WS] -.非权威投递.-> evidence
```

1. **管理流。** PostgreSQL 保存项目、权限、配置、Job、snapshot、token、设备、镜像目录、状态和审计。Management API 是管理流的入口，Scheduler 负责事务和状态判定。
2. **过程流。** Canvas 表保存 root、Intent、Fact、Artifact、Finding、Job、边、revision、broadcast 和 human message。Fact 的 `verification_status` 表示证据验证状态；Finding 的 `verify_status` 和人的 `disposition` 独立推进。坐标、广播注入和 ACK 都由宿主控制。新 `request_human` 的完整 `reason`、`subject`、`guidance` 和适用的 `plan_basis` 保存在 human 节点 `body_json`；L0 只呈现有界投影，`reason` 上限为 500，完整指导由授权详情按需读取。既有节点或自动生成的平台等待项若缺少指导则保留现状并明确显示缺失，不自动迁移或补写；human 回复、ACK 与执行恢复仍由各自账本和准入表达。
3. **执行流。** Sandbox 产生进程、工具、Session、文件和原始运行流；Scheduler 将其写入受保护的 Evidence/Blob，经过严格 schema 的语义事件才进入 `events` 和内部实体。stream-bus 只用于实时投递，断线补读只信任可见 Evidence。

Artifact、Finding、Verify、Research 和 Report 不是同一张“结果表”：Artifact 是内部写入真相，Finding 是去重和处置实体，Verify 消费结构化事实和证据，Research 只生成语义组织结果，Report 是可重建的用户投影。Projection 失败不能改写上游事实。

议题 #752 的知识目录在 Job 创建时冻结版本/hash/授权身份；读取时再检查当前撤销。全局 Skill 源额外冻结 source instance 与 source/project revocation epoch，避免禁用后重新启用扩张旧快照。知识 mutation 的事件 ID 由 Job ID 与幂等键派生，领域结果和持久 receipt 与事件在同一事务；相同输入重放原结果，不同输入冲突。试验 Evidence 必须绑定独立 trial Job/Attempt、asset 版本/hash 与 case×arm，不能把模型文字当事实。数据细节和保留根见[项目知识专题](../PROJECT_KNOWLEDGE.md)。

任务会话收尾复用 `project_knowledge_receipts`，回执绑定项目、Job、Attempt、根任务及会话标识。建议正文存入现有内容寻址存储，回执保留存储引用，受知识历史保留检查保护。画布节点只保存根任务引用和显示状态，无数据库结构变更。

### 项目知识来源审计与只读投影

- **反馈**：`record_knowledge_feedback` 将评价写入 `project_knowledge_usages`，返回 `{usage_ref,state:"recorded"}`，不返回 `work_ref`，不启动整理。显式 `request_project_knowledge` 仍独立准入。反馈、候选、生效与实际复用是不同事实。
- **读取**：[活动页](../../apps/scheduler/src/domains/project-knowledge/activity.ts)区分项目生效版本和使用反馈。生效版本不得已撤销；使用统计要求 `project_id` 与 `owner_project_id` 均属于本项目。历史来源不授予正文读取权。
- **独立评测**：[工作链](../../apps/scheduler/src/domains/project-knowledge/work.ts)保存冻结分配的 `assignment.source_mode`。评分规则 `evaluation:proposal:<id>` 绑定 revision、input_digest、plan 与 base_refs，仅供评估与审查读取。试验证据必须绑定真实资产版本、摘要与独立 Attempt。治理摘要变化不重绑历史。

**历史记录（#1219 已退役）**：`automatic`、`collector`、`collector-sources`、`collection-policy`、`source-retry` 与活动页 `collection` 已删除。`GET /projects/:id/knowledge/backfill` 只读历史，不重算资格或安排整理。

旧 `audit_logs` 中，`source_registered` 只记录来源元数据；`source_collected` 通过 `registration_id`、`work_ref`、`attempt_id`、`input_count` 和 `manifest_sha256` 关联冻结输入；`source_collection_skipped` 只保留安全原因。采集不改变原 `verification_status`。旧批次和只读统计的历史定义见 [ADR 0023](adr/0023-project-knowledge-collection.md) 和 [ADR 0024](adr/0024-project-knowledge-batching-admission.md)。

## 关键状态机

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> claimed
    claimed --> provisioning
    provisioning --> running
    running --> waiting_human
    waiting_human --> pending
    running --> succeeded
    running --> failed
    running --> timeout
    running --> cancelled
    running --> orphan
    failed --> pending
    timeout --> pending
    orphan --> pending
```

Job 的 `succeeded` 和 `cancelled` 是终态；`failed/timeout/orphan → pending` 必须服从 reconcile、retry 和未知效果规则。Attempt 还记录 `preparing`、`effect_pending`、`provisioned`、`agent.ready`、`settling`、`terminal`、`interrupted`、`unknown` 等 phase；`job_attempt_effects` 分 `planned/effect_pending/settled/unknown`，其 replay policy 不能由模型决定。

`job_tokens` 与 `job_capability_tokens` 的 `revoked_at`、`revoke_reason` 是撤权证据，与终态一起提交。正常写入的 `job_token.revoke` 同事务追加；[审计表的特定写故障](06-runtime-view.md#终态提交与回收2200)不撤回已执行的撤权。已核验的 core `finalizeJob` 终态后实际 HTTP 请求断言 401；该证据只覆盖 finalizeJob 路径，不外推所有 drain/Reaper 清理路径。bootstrap/terminal 及完整 rebuild 日志见[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

Verify round 有 pending/running/rework/confirmed/needs_human/failed/refuted/inconclusive，Finding 还独立保存 verify status 和 disposition。Research run 有 pending/running/succeeded/failed；Task/Finding report 有 pending/generating/succeeded/failed，并以输入 hash 区分版本。这些状态由各 bounded context 拥有，跨域事件只能通过拥有者入口推进。


## 人工等待断点与累计时钟（#1074）

原生会话受限导入的精确绑定与能力结果保存在原 job_attempts.state_json.human_session，过滤内容保存于同 request 的 checkpoint CAS，复用原过期删除。无 schema 变更，字段契约见[人工续做](../HUMAN_CONTINUATION.md)。

schema 74 仅新增列表索引 `jobs_project_created_idx (project_id, created_at DESC, id DESC)`，服务不带 `status` 的 Job 列表（#1136）。schema 73 新增 human_requests（原 human 事件/Attempt、revision、断点 manifest、退出/回收、回复与唯一 successor）和 job_execution_clocks（冻结时间预算、累计 active 毫秒和精确 owner）。human_messages 用请求与版本关联回复；accepted 事件、回复已保存、注入、ACK、完成分别记账。文件使用现有 BLOB_DIR 下有界 CAS，30 天到期先持久阻断再删除；不可见/缺失/hash 不符不视为空文件。请求表是管理当前状态，不覆盖历史事件。见[人工续做](../HUMAN_CONTINUATION.md)。

mark_job_done 修正回执复用 events 的宿主 control_receipt 语义事件、Job 锁、Attempt 关联与原 key/digest；不新建平行效果账本或修改 schema。回执与最终 done 分别派生 Job/key 范围内的不同事件身份，持久接受不代表结算，详见 [#776 B](../REPAIR_FEEDBACK_DONE_REPAIR.md)。

## 完成恢复事实与证据（#874）

[恢复实现](../../apps/scheduler/src/domains/job-attempt/recovery.ts)沿用 `events` / `event_dedup`，不新增 schema、Job 状态或平行效果账本。Job/Attempt 绑定的恢复根由 Scheduler 生成，state/wake 事件只追加；revision 取持久 job sequence，原 deadline、wake 上限和累计预算不会因换 key、证据变化或重启重置。完整 scoped effect/ledger 证据在数据库中计算摘要，模型只读有界、脱敏投影；Canvas metadata 是可重建视图，不能作为恢复授权。

原 completion 负回执不可改写，对账请求的持久接纳也不表示 effect settled。精确 usage proof 必须匹配 project/Job/Attempt/effect；pending、not_reported、缺失用量及未知资源归属不推断为零。中断处理、单 Job 对账和全局对账共用同一账本筛选条件。只有匹配 project、Job、Attempt 和 effect 的 `settled` 账本行才支持 `applied_with_usage`。Job-only 回执事务不写 Canvas，恢复泵/application 按 Canvas-first 更新投影。决策、未来缺口与待执行验收见 [ADR 0015](adr/0015-governed-completion-recovery.md)、[FR-CTRL-010](01-system-specification.md#fr-ctrl-010-完成未知效果的受治理恢复)及[专题](../REPAIR_FEEDBACK_DONE_REPAIR.md#completion-recovery-v1)。

## 执行前证明与历史预算（#943）

沿用 `events.control_receipt` / `event_dedup` / job sequence，不新增表或状态。`gateway_snapshot_preflight` 由 Dispatcher 的执行前 checkpoint 保存，绑定 Job、唯一首次 Attempt 与完整旧 snapshot 摘要；它不是 Gateway transport settlement 或模型 ACK。恢复只读重验宿主身份/事件摘要及全量效果、token、usage 和后续事件，不能仅凭回执存在重放。完整 `gateway_request_budget` 回执独立保留未签发 workload 的原有限策略；新执行不删除/重写历史回执、Attempt、用量或 deadline，细则见[生命周期专题](../AGENT_REPAIR_LIFECYCLE.md#缺损快照的可信显式恢复943)。

## Provision 诊断来源引用（#1002 P2-10）

沿用 append-only `audit_logs`，首次固定宿主诊断及原 `job_attempts.state_json.provision_failure_audit_id` 在同事务发布，引用重复不覆盖首份。只追加诊断来源，不改 snapshot、phase/status、effect/settlement/replay policy 或预算，不增加表/状态。Job GET 仅用有界合法引用做 audit 主键读取，重核 scheduler、项目/Job/Attempt 与 schema；不读取任意 audit 元数据，坏/外来/旧引用不猜测回填。诊断不是 no-start/用量证明或第二个效果账本。实现/SQL回归及边界见[专题](../OPENSANDBOX_1_2_UPGRADE.md#provision-失败诊断1002)。

## 维护升级的源库、候选库与回执

维护授权允许暂时拒绝业务写入，但不允许丢弃激活后的合法写入。数据库身份隔离完成后生成不可变备份切点；候选库从经校验的备份恢复，再由目标镜像基线重建，源库始终保留。候选 COMMENT 绑定操作、源库、备份 hash 和 restoring/rebuilding/rebuilt 阶段；不能依据半完成 schema_meta 推断重建成功。只读计划包含源结构及目标 DDL 指纹，明确审批删除字段/表等风险，历史 Job 快照语义不在当前自动验证范围。

同 schema 编号不证明相同 DDL：宿主从已验证的当前不可变镜像取得 baseline SHA，目标 CLI 计算目标 SHA；不一致须拒绝版本别名，不能仅凭版本号跳过。角色身份重置必须是独立显式选择并绑定计划，不由维护许可或 force 自动授权。维护记录和激活证据需与本地 journal 对账；未知激活不能触发旧库恢复。代码入口：[候选库管理](../../deploy/platform-upgrade-candidate.mjs)、[schema 计划](../../apps/scheduler/src/platform-upgrade-schema-plan.ts)、[ADR 0008](adr/0008-maintenance-candidate-upgrade.md)。

## Plan 审计与判据绑定（#775 A）

jobs.payload_json.plan_protocol 按 Canvas/项目冻结到报告输入。规范化 raw Plan SHA 与 criterion_id 标识判据；现有 append-only audit_logs 的 canvas.fact.plan_binding 保存操作员评价、来源内容 SHA、Fact 验证 epoch 与 Job/Attempt/event/Artifact revision/Evidence IDs。该审计与 Fact 信任更新原子提交；expected_binding_id 串行 CAS，重复决定幂等。刷新重新核对实际留存内容与来源状态，失效不能自动恢复；历史报告不回写。未新增 schema 或执行账本；A 投影本身不决定整体完成，B 的 complete 仍受完整判据门约束；见 [来源、限额及范围](../PLAN_GAP_PROJECTION.md)。

## Finding 来源身份（#770 A）

Control `event_id` / Idempotency-Key 保持提交幂等；来源 Finding 使用 `(job_id, fingerprint)` 唯一约束。fingerprint 仍由 profile、规范化 title、location、rule_id 生成，只是 Job 内来源标识，不是跨任务问题身份；读取侧另提供同项目跨 canvas 的只读重复候选（fingerprint 精确、location 双向前缀、同 canvas research cluster）与 `distinct_by_fingerprint` / `distinct_by_cluster` 去重口径计数（#1206），不合并记录、不改写 `emit_finding` 冲突语义。Job UUID 不同，即使文本完全相同也建立独立 Finding、Artifact 和画布节点；新 Artifact key 为 `finding:<job UUID>:<fingerprint>`，不共享修订链、不继承其他来源的 Verify/disposition/report。

同 Job 同 fingerprint 的完整规范化提案以 `source_digest` 比较（v1 前缀的 SHA-256，递归排序对象键，数组有序，含 raw 来源）。相同提案重交无新增效果；内容不同明确拒绝并回滚，不能静默丢弃新证据。当前没有 Finding 修订协议，title/location/rule_id/profile 身份字段变化是新提案；同 Job 同身份却环境/版本不同必须冲突，不能伪装同源。Job 行锁与同事务 event_dedup 保证并发重放顺序。hash 不是根因或目标版本证据，资产/版本未知仍未知。

Research 去重的作用域是**项目**，不是画布（#1294）：同一漏洞在不同 canvas / 不同 Job 被重复上报时必须能合并到同一 canonical 与同一去重 cluster，`finding_dedupe_clusters.canvas_id` 记录当前主发现的来源画布，不再参与匹配；因此不再只按 `canvas_id` 选候选，也不在 cluster 查找时按画布过滤。合并仍只写 `finding_research` 的 canonical/cluster 投影，不改写 Finding 的 verify_status、severity 或 disposition。schema v125 已建立项目级唯一约束（`project_id, canonical_finding_id`）。

同项目同一主发现只建一个簇，画布仅记录来源。删除或重跑前在事务内把主记录移交给其他画布中最早的存活成员，清空旧排序等待重算。失去分组或主记录的成员进入下一轮聚类（#2101）。重建计划与执行在移动源表前检查同项目同主记录的多簇冲突，发现冲突时返回 `finding_cluster_review_required`，保留原库等待核查。

基线重建保留已有 Finding UUID、job_id、状态、证据和 Artifact key。历史行的新增 source_digest 为 NULL；原提交事件重放仍由 event_dedup 拦截，但新提交若命中无法证明内容相同的历史来源则 fail closed，不推导摘要或替换旧 Artifact。导入导出携带已有摘要；无摘要的历史行保持未知。此前项目指纹提前去重的提交不自动补造来源，只有另行证明来源和授权才能评估恢复。数据完整性起点是部署本写入契约后接受的独立来源，不是重建日期之前所有事件。跨任务关系、投影和质量评估不属于此切片。

## Finding 操作员见证身份与强关系（#819）

跨任务关系不从 title、summary、location、相似文本、任务目标或自由格式 evidence 推断身份。平台只接受按 Finding/project 归属登记的 typed identity manifest；每个字段只保存 `sha256:` digest，服务端计算 manifest 内容摘要并记录认证主体。允许的 source kind、字段和 CAS/输入形状以 [relation schema](../../apps/scheduler/src/domains/project-finding-research/relation-schemas.ts) 为准，数据库完整性约束见 [`database/schema.sql`](../../database/schema.sql)。

身份分为六个强字段 `asset`、`tenant`、`environment`、`version`、`parameter`、`root_cause`，以及在两边都已知时可阻断关系的上下文字段 `service`、`permission_boundary`；比较规则和版本见 [`identity.ts`](../../apps/scheduler/src/domains/project-finding-research/identity.ts)。只有同项目、六个强字段均为当前有效且无冲突时才可能产生强关系：全部实例字段相同为 `same_problem`，仅 root cause 相同而实例字段不同为 `same_root_cause_different_instance`；缺失、冲突、root-cause authority version 不一致或上下文冲突保持 `insufficient_information`/`distinct`。

身份来源的 authority 是 `platform_admin_attestation`，响应明确 `independent_external_verification=false`：操作员见证是平台内的准入和审计边界，不认证外部官方库存、站点所有权、规则真实性或自然人/模型之间的物理独立性。该边界与 #822 的程序资格分离；程序资格仍由 [FR-FIND-008](01-system-specification.md#fr-find-008-独立程序资格评审) 和 [ADR-0010](adr/0010-program-eligibility-authority.md) 的独立材料/评审投影负责，身份准入不授予提交资格、目标写权限或执行授权。

### 来源、mapping 与失效

- Management API 只允许当前 Finding/project scope 的认证 `admin` principal 登记、修订或撤销 source；内部 worker 不从请求体接受 actor/provenance。source revision 由数据库 append-only trigger 保护，source 当前 revision 和 `revoked_at` 留在拥有表中，历史不删除。
- 新 mapping 的 `expected_mapping_version` 必须为 `null`，服务端从当前 source revision 解析 digest、source metadata 和 freshness；调用方不能自报 `identity_digest`、source revision、source kind、source ref 或 source digest。已有字段只能用最新 mapping version + reason 做显式 CAS remap/revoke；同一次撤销可幂等重放，过期 revision/version 返回冲突。
- `freshness_until`、source revoke、source revision 变化、mapping revoke、字段缺失和跨项目选择都在写入或当前读取时 fail closed。source revision 变化不会改写旧 mapping，但会立即使旧绑定无效并请求新的 relation generation；当前 Finding/source/identity fingerprint 不匹配时，读侧省略 stale relation。
- 每字段的 mapping history 是有界读取；达到实现常量 [`IDENTITY_MAPPING_HISTORY_LIMIT`](../../apps/scheduler/src/domains/project-finding-research/identity-mapping-store.ts) 时 snapshot 标记 `history_truncated`，关系读取为 `blocked`，不能把不完整历史当作完整身份。

### 强关系计算与投影

强关系是 Scheduler-owned 的可重建派生数据，不是 Finding/Artifact 的第二事实源。`project_finding_relation_work` 按 project/generation 保存 cursor、attempt、error 和状态；`project_finding_relation_sources` 保存每个 Finding 的 source/identity fingerprint、检查数量、pair truncation 和 read reason；`project_finding_relations` 保存有序双端关系、匹配/差异字段、rule version、quality gate 和 `published`。source/mapping 变化会创建新的 generation；worker 在维护身份 fence、repeatable-read 与 savepoint 内以有界批次计算，失败保留 checkpoint，不改写来源事实。

2026-11-01 核对：[relation-computation.ts](../../apps/scheduler/src/domains/project-finding-research/relation-computation.ts) 在同一事务内调用 [strong-candidate-selector.ts](../../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.ts)，共用部署原始 SQL，而不是另一套词法召回或质量评估器。主体 `root_cause.status` 非 `valid` 或 digest 为空时不查询。

SQL 只取同项目 `field=root_cause` 的 mapping，按 project/source/finding 连接 source 和不可变 revision，且 `r.revision=m.source_revision=s.current_revision`；mapping 与 source 均未撤销，revision 的根因摘要匹配主体摘要，`r.freshness_until > now()` 使用调用方当前事务时间。只取 `m.finding_id > 主体UUID`，DISTINCT 后按 UUID ASC 排序；不增加词法/top25、标签、split 或同 Job 条件，也没有历史时间 override。有界选择中的无向规范对仅按 lower UUID → higher UUID 方向计一次，不能用离线有向词法窗口加倍分母；未进窗口不等于明确不同。

查询最多 `RELATION_PAIR_LIMIT + 1` 项，`peerIds` 只交付前 `RELATION_PAIR_LIMIT` 项进入比较；上限定义归共用选择器，原 worker 保留常量 re-export。内部 `observedCount` 只表示包含哨兵的本次有界返回数量；出现哨兵时 `truncated=true`、`countKind=lower_bound`，否则为 `exact`，不推算全语料总数或 rank，哨兵不执行。它不新增公开质量响应或 schema 列；后续六字段/authority version 判定、指纹复查及维护/generation fence 不变。

查询和计算的 Finding/page/pair/Canvas response 上限均由 [`relation-read.ts`](../../apps/scheduler/src/domains/project-finding-research/relation-read.ts) 与 [`relation-computation.ts`](../../apps/scheduler/src/domains/project-finding-research/relation-computation.ts) 以及 [strong-candidate-selector.ts](../../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.ts) 的命名常量维护；

mapping history 由上方 store 常量维护。文档不复制这些可变数值，调用方必须使用响应中的 `read_status`、`read_reason`、`pair_truncated` 和 `query_budget` 判断是否完整。

Current relation production/read constants still return `quality_gate_status=not_evaluated`, `published=false` and suppress public items; unknown includeSuppressed queries remain rejected.

 Source/identity/generation checks still hide stale relations. The merged schema67 engineering baseline adds structural quality receipts and certificate bindings below, but not an actual current certificate, CAS promotion or guarded nonempty publication.

Independent labels, verified asset/family-disjoint partitions, natural-human aliases/provenance and pre-access adopted thresholds remain unverified; [quality engineering](<../PROJECT_FINDING_EVALUATION.md>) is not independent quality delivery.

### Quality ledger and current pointers (2026-11-01, merged schema67 engineering)

[The baseline](<../../database/schema.sql>) and [SCHEMA_VERSION](<../../apps/scheduler/src/schema-version.ts>) specify the merged schema67 engineering baseline accepted at fdb55a01 in Actions.

 Six tables separate immutable protocol commitments (`project_finding_quality_protocols`), append-only receipts (`project_finding_quality_records`), per-protocol CAS heads (`project_finding_quality_heads`), nullable current-certificate tuples (`project_finding_quality_current`), bounded generations/checkpoints (`project_finding_quality_work`) and immutable generation/ordinal observations (`project_finding_quality_observations`).

 Composite foreign keys bind project/protocol/record/dataset/subject; append-only INSERT triggers force DB clock timestamps and reject UPDATE/DELETE.

A record hash cannot replace durable existence or certify human facts.

[quality-state-store.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-state-store.ts>) locks current then protocol head, compares canonical signed-bigint-range decimal strings, and reloads typed/order-bound records before advancing.

 Lifetime project history includes expired/revoked protocols and aliases; SQL row/byte budgets reject incomplete history rather than retaining only fresh rows.

 Exposure commits before raw-body decoding/admission and survives rejection; a repeated unknown-raw request key conflicts, not a new exposure.

Limits remain in [quality-contract.ts](<../../apps/scheduler/src/domains/project-finding-research/quality-contract.ts>) and the store SQL, not copied sample minima.

Relations now have structural protocol/certificate foreign keys and guarded scope-digest fields and CHECK: published implies passed with non-null bound fields.

 This replaces the historical schema66 hard-false SQL check; it does not implement host evidence verification, current-certificate issuance, promotion CAS or public publication.

 Current tuples may be empty, and revoke only clears its matching tuple without erasing history/observations.

 Source code and public schemas/read still suppress strong relations. Historical schema66 restore/worker evidence remains separate from the actual schema67 rebuild/restore and SQL/HTTP/worker engineering accepted at fdb55a01 in Actions.

See [engineering evidence and deferred quality](<../PROJECT_FINDING_EVALUATION.md#819-sql-quality-engineering-2026-11-01-merged-engineering-slice>); subsequent #838 repair and final-main checks remain separate.

## 修正额度与 Plan 回执

议题 #776 的修正限额冻结在首个 control_receipt 的 repair_token_limit；Gateway effect intent 保存宿主 `repair_receipt_ref`/`repair_reserved_tokens`，以及按 [ADR 0027](adr/0027-repair-usage-unknown-reconciliation.md)（#1475）在满足可信冻结上下文与显式输出上限时写入的 `repair_reservation_bound_tokens`/`repair_reservation_basis`。实际用量仍只在 `job_usage_ledger` 一次写入，按 Attempt/effect 联结投影累计，无新增表或 schema 版本变更；预留不改写 `unknown` 为 `settled`。未知/缺报与已知零分开；详见 [修正预算](../REPAIR_FEEDBACK_DONE_REPAIR.md#独立修正-token-用量与额度)。

Plan 成功响应复用 events.control_receipt；operation、key、原请求/展开输入/最终语义摘要、snapshot 与 Attempt 绑定。其存在不推进 Plan revision 或单步预算；不新增 schema/执行账本。 详见 [持久化边界](../PLAN_BOUNDED_INTENT_DESIGN.md#持久化与原子性)。

## 成果规则与候选依据（#767）

规范化后的整个任务契约由服务端计算 task_contract_sha256，候选绑定目标/可选基线与逐判据 Fact；赏金源材料 source.sha256 是另外的操作员声明身份，不可混用。Finding raw_json 和 Artifact 保存准入依据，status为 admitted_for_research且submission_eligibility:not_assessed。历史冻结不回写，观察先独立落库。详见[通用标准与研究候选](../TASK_OUTCOME_ADMISSION.md)。

## 目标结果与 Plan 显式关联（#767）

task.result 保存声明与事件派生身份，task.goal_evaluation 保存宿主绑定；原文留 Artifact，报告使用有界引用。可选 plan_binding.goal_review 关联 review_artifact_id、task_contract_sha256、criterion_ids、expected_review_sha256（已接线），不增加表或 authority。执行证明摘要不含仅改变人工验证注释的字段；rejected 与 Plan verified 权限仍分别检查。详见[结果评审](../TASK_RESULT_REVIEW.md)、[Plan 关联](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)及[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

执行证据绑定的 `content_schema_version: 2` 摘要排除 `manual_verification`/`verification_status`，拒绝状态与 Plan verified 授权仍独立校验。旧 v1 摘要可能失效，严格拒绝而不自动转换；历史记录不回写，必要时重新产出结果与评审，不能静默改绑旧 assignment。部署边界见[Plan 来源版本](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)。

## 程序规则附加评审（#767）

程序规则使用冻结 rule_snapshot 的 rule id 派生 program_rule:<ruleid>，复用 task.goal_evaluation；报告 findings[].program_rule_review 保存规则来源摘要、逐项 review_indexes 与状态，不新增数据库表或官方认证身份。详见[评审](../TASK_GOAL_REVIEW.md)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

## 证据追踪诊断修复

Artifact source_event 对应真实证据来源 Attempt，最新 Attempt 仅用于有效性核验，不能替代来源。manifest 声明 hash 与宿主 observed hash 分开，历史不回写。详见[证据追踪](../EVIDENCE_TRACE.md)。

补证执行投影复用 events/jobs/job_attempts/job_attempt_effects/canvas_nodes，不新增 schema。固定排序、无 wall-clock/heartbeat 字段；当前报告刷新冻结新投影，历史不回写。 见 [Plan 执行投影](../PLAN_GAP_PROJECTION.md#一次补证的执行投影)。

## 项目 Finding 特征（#770 C）

schema64 的 project_finding_feature_scan/work/features 是可重建派生数据：持久游标、generation、重试和输入摘要不替代 Finding/Artifact 真相。权威资产/版本/根因字段保持未知，读时核对当前来源与规则；详情状态不授予 Evidence 读取。细节、质量门与验证见[项目 Finding 特征研究](../PROJECT_FINDING_RESEARCH.md)。


schema65 增加 candidate_scan/work/sources/edges，按项目与代保存 canonical 双端弱候选及完整来源摘要。候选与来源进度为可重建派生数据；读前核对当前双端来源，旧代不覆盖新代。真实 v64→65 备份/恢复夹具与运维清理边界见[专题](../PROJECT_FINDING_RESEARCH.md#持久词法候选与代际失效770-d-后续切片)。

### #778 选择声明存储

`record_skill_choice` 复用 `project_knowledge_receipts` 的 operation/result_json 与既有 knowledge 事件，保存宿主重算建议快照和声明理由，不写 usage/work 或新经验表。目录、完整 Candidate CAS 和旧回执不变；SQL 基线无变更，不要求 schema bump/rebuild。历史选择不恢复权限。见[Skill 建议专题](../SKILL_SUGGESTIONS.md)。

## 独立程序资格账本（#822）

FR-FIND-008 复用 `audit_logs` 保存程序材料准入、替代、撤销及操作员评审；不新增 schema 或 Job 生命周期。平台/项目材料的管理准入、评审主体、项目 scope 与 maker 隔离由认证 actor 推导，请求体不能自报 reviewer、权限或资格状态。

评审绑定当前 Finding Artifact/来源摘要、来源与 Verify Attempt、确认轮次、冻结目标/基线、材料版本和证据指纹。当前资格在 repeatable-read 只读快照中重新投影；来源、Attempt、证据或材料变化不修改旧评审或历史报告，但使旧批准失效。

缺少评审保持 `not_assessed`，失效、冲突、历史损坏/截断或读取预算不足进入 `blocked`，不由最后写入覆盖先前结论；只有仍有效的独立操作员评审可表示 `eligible`，不认证外部官方规则，也不改变技术 Verify、任务判据或执行权限。

批量预算外的条目显式返回缺口。数据结构和一致性边界见[程序资格专题](../PROGRAM_ELIGIBILITY.md)、[shared schema](../../packages/shared-types/src/program-eligibility.ts) 与 [ADR-0010](adr/0010-program-eligibility-authority.md)。

## 公平调度持久账（#1118）

schema 77 完整保留 schema 76 的预算 owner 与 job_continuations。projects 新增 dispatch_last_served 和三列原子 keyset 游标，global_settings 新增单调服务计数器及项目扫描游标。服务序号使用 bigint，数据库内比较与更新，应用读取为字符串。游标仅用于候选扫描，不是 Job 授权或外键归属。新增 projects 公平顺序索引及 jobs 项目 pending 优先级覆盖索引，有界查询无需将项目全部候选载入应用。计数器和游标随既有数据库备份与列交集重建保留，旧空列由基线缺省初始化。

## 历史 failed 新 Job 与预算归属

议题 #1074 的显式历史续做以原 Job 为唯一预算 owner，新的实际执行、回执和用量属于新 Job。全部跨 Job 请求/token、修正次数/revision、原硬期限和累计有效执行时间沿原账本。管理入口先幂等保存回复，交接与审计同事务，Plan 新派发额外占名额，缺证据稳定 409。根锁先于执行 Job，Canvas 操作先锁 Canvas。契约与当前支持范围见[人工续做](../HUMAN_CONTINUATION.md#历史-failed-显式续做与原预算链)。

## Gateway 关联与持久确认（#923）

OM 客户端请求 UUID 保存在现有 `job_attempt_effects.intent_json.gateway_request_id`，结合 Job、Attempt、token 和 workload 查询原 effect/usage ledger，不新增账本或 schema。请求关联不能扩大授权；只有 effect 与 usage 持久 settled 才返回成功确认，pending/unknown 不由 HTTP 数据已交付推定成功。参见[透明传输](../MODEL_GATEWAY_TRANSPARENCY.md)及 [ADR 0017](adr/0017-transparent-gateway-settlement.md)。

议题 #923 未准入的 quota/已回滚 DB 冲突拒绝由[gateway-admission-receipt](../../apps/scheduler/src/gateway-admission-receipt.ts)另开事务写原 events：type=control_receipt、operation=gateway_admission、authority=kernel，原 dedup 与事件限流生效。scope 绑定 Job/Attempt/token/workload/UUID，不创建模型 effect/request/usage，不改 schema；持久失败或 scope 不符不能返回降级 authority。allowance 只读原预算并返回交集，不预留或创建余额账本。

### Gateway 累计请求策略（#923）

`events` 中内核 `control_receipt` 的 `gateway_request_budget` operation 保存版本化 total/main/background 请求上限；Job 级确定性 event ID 与 event_dedup 使相同策略幂等，后续记录只收紧。它保存 token 尚未签发时也存在的冻结约束；用量仍来自所有历史 job_tokens，不复制余额。原始值必须在旧快照被替换前验证和持久化；事务和缺失历史的失败边界见[透明预算契约](../MODEL_GATEWAY_TRANSPARENCY.md#预算与-om-迁移)。
议题 #903 的 Scheduler `repair_generation` 复用 events/event_dedup，保存旧链 superseded 与唯一下一 attempt_no；旧 receipt 不更新，费用仍引用原根，见 [ADR 0016](adr/0016-repair-execution-generations.md)。

## 删除项目任务队列的数据边界（#1180）

schema 79 已删除项目队列、条目、显式让位记录及专属序列、索引和归属约束；Canvas、Job/Attempt、人工请求/回复、Evidence、报告与审计保留，冻结快照和历史终态不改写。新运行时不读取旧结构，也不把历史审计转换为新队列。

schema 79 在受控重建中，仅对旧队列 paused=true 的非成功条目投影任务暂停，包含无活动 Job 的 active 条目及已封存待续做的 waiting_human；仅 claimed/provisioning/running 的 Canvas 排除投影。已有 execution_control.paused=true 的控制内容原样保留，其余命中任务设置 execution_control.paused=true。已确认失败且旧队列已恢复者不再暂停，原本可执行的待办交普通调度。删除功能不构成启动同意，暂停任务以后沿既有任务继续执行入口恢复。

投影只在既有 schema-rebuild 的候选库回填内进行，源库备份、事务失败回滚与 plan 无写入保持。无法识别旧队列结构时必须在破坏性操作前明确拒绝，不能猜测停止意图后继续。夹具覆盖七类停止意图、waiting_human 及 jobs 冻结/events/audit 一致性，详见[数据库说明](../../database/README.md#删除项目任务队列的重建安全1180)。

## Plan v2 的目标、路线与执行投影（#775）

`canvases.target_json.plan_objective` 保存用户 CAS 的 objective ID/revision、goal、CompletionPolicy、显式预算、输入 SHA 与状态；`plan_execution` 保存 owner、route revision、累计任务/轮次/无进展及停止原因，是 Scheduler 从持久来源维护的当前投影。`last_no_progress_result_event_id` 在首次可评估的 continue 结果消费前缺省；消费后保存现有 `events.id` 的精确正十进制字符串水位，经当前 owner/Canvas/项目和 PlanResult 身份校验，同一事件在回调或重启重建中不再消耗预算。活动或新 ready 工作延后消费，真正新事件仍计数。修订保留水位及 lifetime 计数，不改写历史 Job/Attempt、事件或证据；该字段不新增表、共享 Plan 契约或执行通道。

当前 `submit_plan`/`submit_plan_result` 严格接收 v2，路线 CAS 绑定 objective/owner/revision/Plan SHA。owner 的 `payload_json.plan_protocol`、plan 语义事件、接纳 receipt、普通 Intent/Job 与 `payload_json.plan_context` 共同记录关联；不新增 Plan 执行表或第二队列。前驱输出来自事件/Artifact 的相同 `plan.output` 扩展、成功且当前的 Attempt 与实际留存 Evidence，并覆盖期望输出；关联不证明语义满足。

`stop_reason=complete` / objective `completed` 只表达工程路线输出条件；Hub/Report 的任务完成还须当前操作员正向判据。v1 目标契约只读历史；普通 HubIntent 走原 handler，不制造新的 v1 `plan_protocol`。

`applyHubPlanAdapter`、`persistPlanAudit`、副作用 writer 与 pure legacy `adapt*` helper/type/export 已物理删除；不可变 v1 与 `hub_intent_adapter` 历史审计仍可解析，不能作为新执行输入。

代码见 [objective](../../apps/scheduler/src/domains/plan-protocol/objective.ts)、[执行](../../apps/scheduler/src/domains/plan-protocol/execution.ts)、[输出](../../apps/scheduler/src/domains/plan-protocol/execution-output.ts)与 [ADR 0012](adr/0012-plan-v2-execution.md)。

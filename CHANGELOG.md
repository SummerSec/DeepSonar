## [Unreleased]

## [0.11.3] - 2026-12-31

### 新增

- **项目数据模块重构总览落地（#2012 / #2013 / #2014 / #2015 / #2016，Schema 117 / 119 / 120）**：
  - **外置冻结目录去重与画布工件分层（#2013 / #2024，Schema 117）**：新增内容寻址表 `shared_asset_frozen_catalogs` 消除任务快照膨胀；为 `shared_assets` 引入 `lifecycle`（`project_reusable` / `canvas_artifact`）、`source_canvas_id`、`artifact_role` 与 `domain_tags_json`，支持 Agent 画布内默认隔离发布与 `POST /shared-assets/:id/promote` 提升为项目复用工件，并补齐跨实例冻结目录迁移与缺失 fail-closed（`503` / `unavailable`）语义。
  - **两阶段自动清理、安全孤儿 Blob GC 与 CAS 卷回收（#2014 / #2130，Schema 119）**：解耦 Stage 1 逻辑归档（默认 90 天滑动窗口，历史报告引用与附件不再永久阻断，2026-12-31 核对）与 Stage 2 归档物理清理（默认 30 天宽限且零引用，2026-12-31 核对），新增短周期 `canvas_artifact` 清理（默认 7 天及画布清空即时清理，2026-12-31 核对）；新增全库 8 类引用根 fail-closed 孤儿 Blob GC 与 per-sha256 事务咨询锁 `lockSharedAssetBlob`；默认接线 `#1797` CAS 卷回收与定时 GC；Web 端补齐活跃/归档视图切换、一键恢复与三字段清理策略配置。
  - **单轨自动分类、复用热度软排序与目录树视图（#2015 / #2140，Schema 120）**：收敛 `shared_asset_version_classifications` 为单轨自动生效（`kinds` / `platforms`、`source: auto/manual`）与 `manual_override_json` 人工覆盖，退役封闭 6 领域、`suggestions`/`pending` 双轨、`classification-backfill.ts` 与 `POST /platform/shared-assets/reclassify`；`list_shared_assets` 升级为 `phase-b.selection-policy/v2` 六层任务上下文与复用热度软排序；Web 端提供列表/目录树双视图、复用热度默认排序、上传角色与开放领域标签选择，并修复 `serveAsset` 响应完成后立即释放读取名额以消除审计延迟误报 `503 asset_read_busy`。
  - **项目级工作区快照接口与三视图工作台（#2016 / #2028）**：新增 `GET /projects/:id/workspace-snapshots` 项目级分页接口，将「项目数据」页重组为复用工件、工作区快照与项目覆盖面三视图工作台（保持 8 个一级页签不变）。
- **统一风险展示口径、次级视图与报告三主章节（#2011 阶段 1 / #2020，Schema 116）**：统一风险严重度与关注焦点展示口径，提供次级视图切换，将报告正文收敛为已确认 / 未证实 / 待人工确认三主章节并将低于门槛原语及已驳回/归档/误报折叠至文末附录；同步更新 `report` 系统角色描述与提示词基线。
- **跨画布单条详情查询与 `goal_dispatcher` 受控 `compose` 串链闭环（#2017 / #2026）**：补齐跨画布单条 Finding 详情只读查询能力；在目标驱动摘要中透出 `composable_primitive_groups`，支持 `goal_dispatcher` 按 2..8 条去重 `seed_finding_ids` 提案受控 `kind="compose"` 串链任务（单次唤醒上限 1 个，2026-12-31 核对）。
- **发现清单默认收敛核心列与工作台信息密度精简（#2003 / #2007 / #2009）**：发现清单表格默认隐藏「来源」与「位置」列仅展示核心 4 列（2026-12-31 核对），任务工作台折叠目标驱动评估详情并收纳任务卡操作。

### 变更

- **同步 `v0.11.2` 发布后的镜像摘要清单（#1993，`1fb199abe`）**：更新 `deploy/runtime-image-registry.json` 与平台镜像摘要。
- **OpenSandbox 上游组件成组同步升级至 `release-1.3.2` 与双架构验收（#1693 / #2005 / #2021）**：按统一官方 BOM 成组同步升级 SDK、Server、`execd` 与 `deepsonar-egress` 基底，移除 `#1645` 过渡基线，并补充 `amd64`/`arm64` 双架构升级回退及双栈/纯 IPv4 沙箱 CI 验收。
- **消除技能观测 `jobs.agent_snapshot_json` 全表 TOAST 解压（#2010，Schema 115）**：新增 `deepsonar_job_skill_observability_meta` 轻量提取函数与索引路径，避免聚合查询解压大对象，并默认仅查询最新可信镜像版本。
- **扩充 Web UI 解释文案静态门禁并修正增量基准（#2025 / #2027）**：清理历史页面冗余防御性文案，扩充 `ui-copy-guard` 守卫规则，并按 `git merge-base` 计算增量检查起点以消除跨分支误报。

### 修复

- **Podman 4.9.4 运行时兼容与部署脚本加固（#1994 / #1998 / #2047 / #2048 / #2129）**：修复 `image-admission` 探针清理不支持 `--filter status=dead` 报错与已退出沙箱 `kill` 409 冲突导致删除泄漏；部署脚本拒绝超时备份、修正 `buildx` 回退与 Podman 目标识别。
- **Chrome 运行时出网校验与 `/gateway/_allowance` 稳定性修复（#1996 / #1999 / #1997 / #2001）**：将 Chrome 运行时 egress 校验失败转为可修正 `422 ControlInputError`；优化 `/gateway/_allowance` 耗时观测、事务拆分与超时重试。
- **态势统计口径与目标驱动安全边界加固（#1995 / #2000 / #2004 / #2006 / #2040 / #2139）**：对齐 Dashboard 高危与待人工口径并将开放处置判断下沉至 `shared-types`；为发现摘要补充多维口径并加固 `goal_achieved` 确定性校验（`achievement_basis`）；限制阻塞画布自愈替换并强制同事务审计。
- **流量审计写入稳定性与 Reaper 补结修复（#2018 / #2023 / #2019 / #2022）**：清洗 PostgreSQL 写入 NUL 字节、分类 ingest 错误并支持 `http_500` 批次二分；周期 Reaper 补结增加 90s 宽限期（2026-12-31 核对）并聚合告警横幅。
- **调度器锁死、事件去重、沙箱熔断与凭据/盲审/知识安全修复（#2029 / #2030 / #2032 / #2034 / #2037 / #2046 / #2050 / #2055 / #2057 / #2058 / #2131–#2141）**：
  - 将画布行锁收敛降级为 `FOR NO KEY UPDATE` 消除 `40P01` 死锁（#2029）；
  - `event_dedup` 主键改为 `(job_id, event_id)` 按 Job 隔离事件去重与回执查询，避免跨 Job 丢事件（#2030 / #2135，Schema 118）；
  - 恢复 OpenSandbox 上传熔断半开探测并回收超时会话（#2032 / #2138），缺少宿主回执时保留未决沙箱创建记录（#2050 / #2131）；
  - 恢复终端审计操作者并回收建连中断会话（#2037 / #2132），统一 `device-broker` 设备准入、清空后拒发租约并跳过忙碌设备（#2034 / #2141）；
  - 拦截盲审任务跨画布查询项目 Finding（#2055 / #2133），恢复人工处置历史并统一过滤 Finding 人工证据（#2057 / #2137）；
  - 迁移统一网关时清除旧 CLI 绑定并保护未结束任务快照（#2058 / #2134），修复项目知识人类修订丢失来源与版本子路由授权不一致（#2046 / #2136）。

### 升级注意事项

- **数据库基线由 `v0.11.2`（Schema `114`）升至 `v0.11.3`（Schema `120`，2026-12-31 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：
  - `115`（`#2010`）：新增 `deepsonar_job_skill_observability_meta` 提取函数与轻量技能观测路径，消除 `agent_snapshot_json` 全表 TOAST 解压。
  - `116`（`#2011` / `#2020`）：更新 `report` 系统角色描述与提示词基线以匹配报告三主章节与附录折叠。
  - `117`（`#2013` / `#2024`）：`shared_assets` 新增 `lifecycle` / `source_canvas_id` / `artifact_role` / `domain_tags_json`，新增内容寻址外置冻结目录表 `shared_asset_frozen_catalogs`。
  - `118`（`#2030` / `#2135`）：`event_dedup` 主键改为 `(job_id, event_id)`。
  - `119`（`#2014` / `#2130`）：`shared_asset_project_policies` 新增 `canvas_artifact_retention_days` 与 `archived_purge_days`，新增归档清理部分索引 `shared_assets_archived_purge_idx`。
  - `120`（`#2015` / `#2140`）：`shared_asset_version_classifications` 收敛为单轨自动分类与 `manual_override_json` 覆盖列（移除 `corrections_json`），退役 `POST /platform/shared-assets/reclassify` 与后台补算。
  - 非空旧库无启动期自动增量迁移，升级前必须先备份并验证可还原，执行 `pnpm db:rebuild -- --plan` 核对计划后，通过受控维护升级路径（`deploy.sh` / `deploy.ps1` `upgrade check` 与 `upgrade apply`）重建候选库。
- **内置角色提示词复审**：`v0.11.2..HEAD` 期间，`#2004`/`#2006` 与 `#2017`/`#2026` 已同步更新 `goal_dispatcher`（`goal_achieved` `achievement_basis` 硬校验与 `compose` 受控串链），`#2011`/`#2020` 已更新 `report`（三主章节与附录折叠），`#2013`/`#2024` 已更新 `explore`/`analyze`/`test`/`code`/`audit`（`list_shared_assets` 筛选、`publish_shared_asset` 生命周期与 `publish_workspace_snapshot`）；经发版前逐项核对，全部 10 个内置角色提示词无已退役字段（`reclassify`/`backfill`/`unclassified`/`domains` 等）残留，其余角色无新增控制面工具或硬门变动，无需额外修改。
- **工程验证范围、未实测边界与开放 Issue 声明**：`v0.11.2..31debcc23` 期间合入的 33 个提交（含 `#1993`、`#1998`–`#2010`、`#2020`–`#2029`、`#2129`–`#2141`）均已通过各自 PR 在 GitHub Actions 的隔离工程门禁。**生产宿主机实机部署、真实非空生产库从 `v0.11.2` 或更早版本升至 `v0.11.3` 的受控演练、生产 `BLOB_STORE=s3` 与多节点 Kubernetes 只读多挂、单轨分类独立人工留出集质量与真实模型闭环收益均未实测，保持 `unknown`**。仓库当前共有 85 个开放 Issue（2026-12-31 核对，含历史延续项 `#1693` 与代码审计批次 `#2031`–`#2127`，其中 `#2089`、`#2108` 分别跟踪下方延续已知问题）。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

### 已知问题

- **延续 `v0.10.8` / `v0.11.2` — 群聊表单改作普通消息时可能丢失草稿或恢复已清空备注（#1912，现由 #2089 跟踪）**：本版未修改 `apps/web/src/task-workbench/TaskGroupChat.tsx`，现状与 `#1912` 复测记录一致。详见 [#1912 组件复测记录](https://github.com/SummerSec/DeepSonar/pull/1912#issuecomment-8125505774)。
- **延续 `v0.10.8` / `v0.11.2` — 同机多实例下 Trivy 缓存卷同名且扫描容器清理未按实例隔离（#1907，现由 #2108 跟踪）**：本版 `#1994` / `#1998` 仅将 `cleanupAdmissionProbes` 改为单次 `docker ps -a` 状态筛选以兼容 Podman 4.9.4，未修改 `deepsonar_trivy_cache` 同名卷或按实例隔离清理逻辑，现状不变。详见 [#1907 合入后复核](https://github.com/SummerSec/DeepSonar/pull/1907#issuecomment-8120686804)。

## [0.11.2] - 2026-12-29

### 新增

- **长期项目状态摘要完整性与消耗审计只读视图（#1967 / #1968）**：
  - 新增 `GET /dashboard/summary-audit` 只读视图（`read_only: true`），区分持久化提示词字节、持久化 `project_summary` 重序列化字节（`reserialized_persisted_project_summary`）、提供方输入用量与不可取得费用（绝不伪造 `$0`），标记截断、遗漏、陈旧与失败并显式标注 `integrity_scope`。
  - 按 `projects:read` / `tasks:read` / `findings:read` 三档权限裁剪发现分段与截断计数，防止通过标记或聚合计数侧信道推断发现记录。
  - Web 用量账本新增按需切换的「状态摘要审计」标签视图（`?view=summary-audit`），默认维持「用量明细」避免首屏额外请求，支持失败重试、未知与不可取得展示及 `403` 清屏。
- **目标驱动开放配置危害披露与授权内自愈替换 `supersede_blocked_task`（#1972 / #1973）**：
  - 向 `goal_dispatcher` 透传 `project_runtime_policy`（项目 `allow_egress`、默认镜像、需出网镜像与可用镜像目录），显式披露 `allow_egress` / `task_contract` / `environment` / `shared_asset_inputs` 创建后永久冻结与误配锁死危害，并拒绝项目禁出网时的 `allow_egress=true` 越权扩网。
  - 新增仅限 `goal_dispatcher` 调用的 `supersede_blocked_task`（单血缘硬熔断上限 1 次，2026-12-29 核对）：在行锁修订核验、无活跃作业、无未决外部效果且符合既有授权边界时，在 `SAVEPOINT` 内归档误配自锁画布、经 PostgreSQL 触发器 `jobs_close_human_requests` 自动关闭原人工请求并重建修正任务。
  - 摘要显示 `waiting_human` 且 `self_heal_eligible=true` 时允许绕过冷却立即唤醒；Web 端补齐中文元数据「替换自锁任务」。

### 变更

- 同步 `v0.11.1` 发布后的 `deploy/runtime-image-registry.json` 与平台镜像摘要（#1966，`a8a92c7f1`）。
- **引入 `typescript-best-practices` 仓库开发 Skill 并纳入 CI `docs-only` 白名单（#1991）**：新增 `.agents/skills/typescript-best-practices/SKILL.md` 与 `references/patterns.md`（仅用于仓库 `.ts`/`.tsx` 开发与评审，不注入生产 Job），登记至 `AGENTS.md` 并在 `agent-harness/classify-ci-changes.mjs` 精确加白（其余 `.agents/skills/**` 维持 fail closed）。

### 修复

- **解耦目标驱动画布并发上限与 Agent 并发配置并更名 `max_concurrent_tasks`（#1970 / #1971，Schema 113）**：
  - `project_goal_rounds` 与 `project_goal_revisions` 字段及检查约束由 `max_dispatch_per_wake` 更名为 `max_concurrent_tasks`（范围 1..5，2026-12-29 核对，旧请求字段 `.strict()` 返回 `400`）。
  - 目标驱动补派严格按本轮 `max_concurrent_tasks - occupiedSlots` 独立计算空槽，与 `maxConcurrentJobs` / `maxJobsPerProject` 彻底解耦，满槽时在绕过冷却信号之前拦截 `no_free_slots`。
  - 同步更新 Web 入口表单与指标条文案、OpenUI 摘要、`deepsonar-management` CLI（`--max-concurrent-tasks`）及架构文档。
- **收口 `audit_logs` 写入原语并新增 `origin` 模式对象 JSONB 触发器（#1976 / #1986，Schema 114）**：
  - 抽离零 DB 依赖的 `apps/scheduler/src/audit-write.ts`（`insertAuditLog`），收口全仓 `audit_logs` 写入并补充静态策略守卫。
  - 新增默认 `origin` 模式 `BEFORE INSERT` 触发器 `audit_logs_enforce_json_object`（拒绝非对象 JSONB 防止双编码字符串落库，`ERRCODE = 23514`）；严禁 `ENABLE ALWAYS`，以便 `schema-rebuild` 在 `session_replication_role = replica` 下原样保留不可变历史畸形行。
- **收口 `job_attempt_effects` 状态语义与共享 SQL 契约并修复 6 项实证口径漂移（#1975 / #1985）**：
  - 抽取共享契约 `deploy/effect-usage-sql-contract.mjs` 与 `apps/scheduler/src/domains/job-attempt/effect-status-predicates.ts`，并新增 `apps/scheduler/src/effect-status-sql-gate.test.ts` 守卫全仓状态查询。
  - 前端 `EffectReconciliationView` / `JobRecoverySummary` / `JobDetailPanel` 显式区分缺失对账投影（`projection_available=false`）与已确认零未决效果，缺省对账投影时禁用重跑入口并提示先核对执行回执。
- **拆除 `GET /findings/:id` 只读写锁、优化高频慢查询并将全站轮询收口至串行原语（#1974 / #1980 / #1982）**：
  - 后端（`#1980`）：`readFindingVerificationSnapshot` 改为 `ISOLATION LEVEL REPEATABLE READ READ ONLY` 并移除排他写锁；新增 `GET /findings/:id?view=trace` 轻量只读投影（非法值返回 `400 INVALID_FINDING_VIEW`）与并行读取；`collectEvidenceSnapshot` 补齐 `canvas_id` 过滤；裁剪 `project-findings-summary` CTE 投影、并行化 `GET /jobs/:id` 8 项只读诊断查询，并将 `GET /projects/:id/canvases` 分散相关子查询合并为 3 个 `LEFT JOIN LATERAL` 聚合块。
  - 前端（`#1982`）：全站 17 处异步 `setInterval` 轮询收口至 `startSequentialPolling`（单飞、中止、终态自停、后台暂停与写后 `trigger({ preempt: true })` 抢占刷新），7 处纯 UI 时钟收口至 `startUiClock`；新增 `apps/web/src/polling-policy.test.ts` AST 守卫禁止非测试代码在 `startUiClock` 以外直接调用 `setInterval`。
- **将升级维护 6 项安全不变量落实为前置代码断言与 CI 集成门禁（#1977 / #1981）**：把维护升级安全不变量前移至停机前断言与真 PostgreSQL 16 集成校验，并在 `activate` 与 `resumeRollback` 中通过 PL/pgSQL `EXECUTE` 保护可选 `audit_logs` 写入。
- **补齐 Vulnology `emit_fact` 单一权威契约、枚举 `RepairFeedback` 与分层角色提示词（#1979 / #1984）**：
  - 收紧 `VulnologyEvidenceRequest` 的 62 条规则与 43 条 CWE 枚举校验（2026-12-29 核对，对齐 `packages/shared-types/src/vulnology.ts`），`RepairFeedback` 透传枚举引导且不回显不可信原始输入。
  - 移除不可达 `host_auto_mechanism` 死代码，`finalizeFindingReportJob` 在 `finding_reports.summary_json` 落盘 `formal_verification`（无则写 `null`）。
  - 同步更新 `review` / `test` / `audit` / `verify` 内置角色提示词与 `platform-control-skill.ts`（同步 SHA-256 校验值）。
- **`/gateway/_settlement/:id` 校验同任务未结清外部效果（#1987 / #1989）**：抽取共享判定 `hasUnresolvedJobEffects`，在 `noEffect` 与已结算 `gateway_error` 路径存在 `unknown` 或非当前 Attempt `agent_run` 的 `effect_pending` 时返回 `reason: "unresolved_effect"`，阻断客户端自动重试并保留原始 `503`（未传 `attemptId` 时 fail closed）。
- **修正态势并发占用与利用率口径仅统计执行槽位状态（#1988 / #1990）**：`/dashboard/ops` 与前端 `DashboardKpiGrid` 仅按 `claimed` / `provisioning` / `running` 统计并发占用与利用率，排除 `pending` 与 `waiting_human`（存在全局上限时作为辅助计数展示，不触发 80% 警戒误报）。
- **发现交接摘要复制文案以消毒后的标题开头（#1978 / #1983）**。

### 升级注意事项

- **数据库基线由 `v0.11.1`（Schema `112`）升至 `v0.11.2`（Schema `114`，2026-12-29 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：
  - `113`（`#1971`）：`project_goal_rounds` 与 `project_goal_revisions` 的 `max_dispatch_per_wake` 更名为 `max_concurrent_tasks`（含检查约束同步更名；旧 API 字段返回 `400`）。
  - `114`（`#1986`）：新增默认 `origin` 模式 `BEFORE INSERT` 触发器 `audit_logs_enforce_json_object`（拒绝非对象 JSONB，重建 `replica` 模式原样保留不可变历史畸形行）。
  - 非空旧库无启动期自动增量迁移，升级前必须先备份并验证可还原，执行 `pnpm db:rebuild -- --plan` 核对计划后，通过受控维护升级路径（`deploy.sh` / `deploy.ps1` `upgrade check` 与 `upgrade apply`）重建候选库。
- **内置角色提示词复审**：`#1984` 精炼更新 `review`、`test`、`audit`、`verify` 4 个内置角色提示词（对齐 `emit_fact.verification.vulnology` 单一通道、枚举与 `cas_blob` 锚定），`#1973` 更新 `goal_dispatcher` 内置角色提示词（开放配置不可逆边界与 `supersede_blocked_task` 自愈）；其余 5 个内置角色与其余 PR 经逐项核对无控制面工具或硬门变化，无需额外改动。
- **工程验证范围、未实测边界与开放 Issue 声明**：上述 `v0.11.1..HEAD` 期间合入的 PR（含 `#1966`、`#1968`、`#1971`、`#1973`、`#1980`–`#1986`、`#1989`–`#1991`，最终代码合入提交 `cce56e422`）均已通过各自 PR 在 GitHub Actions 的隔离工程门禁。**生产宿主机实机部署、真实非空生产库从 `v0.11.1` 或更早版本升至 `v0.11.2` 的受控演练、目标驱动 `supersede_blocked_task` 真实模型闭环、Vulnology 真实任务误报拦截收益及生产环境长连接/高并发压测均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1693`（等待上游 OpenSandbox 正式版成组同步升级）、`#1969`（`draft` / `needs-human` 复盘讨论）。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

### 已知问题

- **延续 `v0.10.8` / `v0.11.1` — 群聊表单改作普通消息时可能丢失草稿或恢复已清空备注（#1912）**：本版 `#1982` 仅将 `apps/web/src/task-workbench/TaskGroupChat.tsx` 的消息与广播轮询迁移至 `startSequentialPolling`，未修改表单改作普通消息的草稿与重置逻辑，该行为仍与 `#1912` 复测记录一致。详见 [#1912 组件复测记录](https://github.com/SummerSec/DeepSonar/pull/1912#issuecomment-8125505774)。
- **延续 `v0.10.8` / `v0.11.1` — 同机多实例下 Trivy 缓存卷同名且扫描容器清理未按实例隔离（#1907）**：本版未修改 `deploy/docker-compose.prod.yml`、`deploy/docker-compose.opensandbox.prod-isolated.yml` 与 `apps/image-admission/src/index.ts`，现状不变。详见 [#1907 合入后复核](https://github.com/SummerSec/DeepSonar/pull/1907#issuecomment-8120686804)。

## [0.11.1] - 2026-12-29

### 修复

- **裁剪 `deepsonar-chrome-asan` 构建期产物、保留共享分层并放宽 `chrome-images` 超时（#1964）**：
  - `deploy/Dockerfile.agent-chrome-asan`：移除末尾 `FROM scratch` 与 `COPY --from=runtime-rootfs / /` 压扁阶段，保留 `FROM ${BASE_IMAGE} AS runtime-rootfs` 的 `deepsonar-base` 共享分层并补回 `ENTRYPOINT []` 与全部 OCI 标签。
  - `deploy/Dockerfile.agent-chrome-asan`：解压后、`ldd` 与 `--version` 校验前裁剪仅用于构建或独立测试的超大产物（`content_shell`、`content_shell.pak`、`code_cache_generator`、`pdfium_test`、`d8`、`filter_fuzz_stub`、`libVkLayer_khronos_validation.so`、`libtest_trace_processor.so`、各类 `*_generator`、`signer_set_tool`、`root_store_tool`、`protoc*`、`protozero_descriptor_diff`、`flatc`、`brotli`、`cxxbridge`、`ui_test.pak`、`local_rustc_sysroot`、`prebuilt_rustc_sysroot`、`test_fonts`），保留原有 pinned 元数据与 zip 大小/MD5 校验。经 `#1964` CI 实测（2026-12-29 核对），镜像总压缩体积由 3.43 GiB 降至 1.70 GiB（1740.6 MiB），最大单层由 3678.6 MiB 降至 1102.7 MiB，`chrome-asan-smoke.sh` 通过。
  - `.github/workflows/release.yml`：将 `chrome-images` 作业 `timeout-minutes` 由 `45` 放宽至 `90`，确保重试与双通道复制预算充足（保留 `20m` 单次 `imagetools create` 超时门禁不变）。
  - `docs/RELEASE_RUNTIME_IMAGES.md`：在 `deepsonar-chrome-asan` 小节补充构建期裁剪与保留共享分层说明。

### 变更

- **正式承接 `v0.11.0` 发布内容（#1937–#1962，Schema 108 → 112）**：`v0.11.0` 标签发布运行 `#52326761236` 因 GHCR 上旧残留不可变镜像 `deepsonar-reverse:0.11.0` 摘要冲突与 `chrome-images (chrome-asan)` 推送阿里云 ACR 超时未能完成 GitHub Release。本版本作为 `v0.10.8` 之后的首个正式 GitHub Release，完整包含下方 `[0.11.0]` 小节列出的全部新增、变更与修复内容，同时避开已冲突的不可变标签。

### 升级注意事项

- **数据库基线由 `v0.10.8`（Schema `108`）升至 `v0.11.1`（Schema `112`，2026-12-29 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：
  - `109`（`#1943`）：新增 `deepsonar-chrome-asan` 种子行。
  - `110`（`#1952`）：画布触发器行锁降级为 `FOR NO KEY UPDATE`。
  - `111`（`#1953`）：新增 `jobs_guard_terminal_status` 终态保护触发器（拒绝改写 `succeeded`/`cancelled`）。
  - `112`（`#1958`）：新增 4 张镜像工具观测与需求审议表。
  - 本版 `#1964` 未修改 `database/schema.sql` 或 `SCHEMA_VERSION`。非空旧库无启动期自动增量迁移，升级前必须先备份并验证可还原，执行 `pnpm db:rebuild -- --plan` 核对计划后，通过受控维护升级路径（`deploy.sh` / `deploy.ps1` `upgrade check` 与 `upgrade apply`）重建候选库。
- **内置角色提示词复审**：`#1964` 仅涉及运行时镜像 Dockerfile、发布工作流超时与文档，经核对无控制面工具或硬门变化，10 个内置角色提示词无需修改；`v0.10.8..v0.11.0` 期间的 `#1956` 与 `#1959` 提示词更新已包含在下方 `[0.11.0]` 小节。
- **工程验证范围、未实测边界与开放 Issue 声明**：PR `#1964`（头提交 `6bb39962f`，合入提交 `51836bb6a`）已通过 GitHub Actions 全量 CI（含 `ci-summary`、`CodeQL` 与 `chrome-runtime-images (chrome-asan)` 真实容器冒烟）；下方 `[0.11.0]` 涉及的 `#1914`–`#1962` 均已通过各自 PR 隔离工程门禁。**`deepsonar-chrome-asan` 跨阿里云 ACR 推送的真实耗时、生产宿主机实机部署、真实非空生产库从 `v0.10.8` 或更早版本升至 `v0.11.1` 的受控演练、在线沙箱 Plan v2 证据留存端到端执行、`deepsonar-chrome-asan` 真实任务运行与真实模型质量收益均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1693`（等待上游 OpenSandbox 正式版成组同步升级）。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

### 已知问题

- **延续 `v0.10.8` — 群聊表单改作普通消息时可能丢失草稿或恢复已清空备注（#1912）**：本版未修改 `apps/web/src/task-workbench/TaskGroupChat.tsx`，该行为与 `#1912` 复测记录一致：人工请求结束后点击「确认改作普通消息」时，确认回调直接重置表单而发送取自由文本副本，仅填写表单的内容会丢失，且曾切回表单删空的旧备注可能重新出现在自由文本输入框（不会自动发送，仍须手动确认发送）。详见 [#1912 组件复测记录](https://github.com/SummerSec/DeepSonar/pull/1912#issuecomment-8125505774)。
- **延续 `v0.10.8` — 同机多实例下 Trivy 缓存卷同名且扫描容器清理未按实例隔离（#1907）**：本版未修改 `deploy/docker-compose.prod.yml`、`deploy/docker-compose.opensandbox.prod-isolated.yml` 与 `apps/image-admission/src/index.ts`。`DEEPSONAR_TRIVY_CACHE_VOLUME` 与 `trivy_cache` 卷名仍固定为 `deepsonar_trivy_cache`，扫描子容器清理仍未按所属工作进程标签隔离，多实例部署隔离仍未核实。详见 [#1907 合入后复核](https://github.com/SummerSec/DeepSonar/pull/1907#issuecomment-8120686804)。

## [0.11.0] - 2026-12-28

> 注：标签 `v0.11.0` 发布运行 `#52326761236` 因旧残留不可变镜像 `deepsonar-reverse:0.11.0` 摘要冲突与 `chrome-images (chrome-asan)` 推送阿里云 ACR 超时未完成 GitHub Release 发布；本节全部变更已由 `v0.11.1` 正式承接。

### 新增

- **镜像工具切面观测、Agent 需求认同与人工审议（#1957 / #1958，Schema 112）**：
  - 新增 `runtime_image_tool_usage_runs`、`runtime_image_tool_usages`、`runtime_image_tool_requests`、`runtime_image_tool_request_votes` 四张表及共享契约（`packages/shared-types/src/runtime-image-tool-governance.ts`），沉淀 ADR-0035 与 `FR-IMG-005`。
  - 宿主机切面观测器基于冻结 `tools_json` 白名单仅记录直接工具调用计数与运行覆盖账本，不持久化原始命令或参数，非阻塞接入执行器。
  - 新增 `submit_runtime_tool_request` Control API 与 5 条管理路由（`GET /runtime-images/tools/observability`、`GET/POST /runtime-images/tool-requests`、`POST /runtime-images/tool-requests/:id/support`、`POST /runtime-images/tool-requests/:id/review`），按 `images:manage` 与 `images:approve` 分权并严格按项目隔离认同计数与理由；消除需求键规范化正则多项式回溯风险（CodeQL `js/polynomial-redos`）。
  - Web 镜像页新增「镜像目录 / 工具观测 / 工具需求」三标签页（`?tab=catalog|tools|requests`），统一使用 `SearchableSelect`，无采集或无运行时显示破折号而非 0，并补充 `ui-copy-guard` 守卫。
- **新增 Chromium ASAN 专用运行时镜像 `deepsonar-chrome-asan`（#1937 / #1943，Schema 109）**：
  - 新增项目 opt-in 的 `linux/amd64` 固定版本 Chromium ASAN 运行时（含 `llvm-symbolizer`，要求 ≥4096 MiB 沙箱内存），补齐 Debian Bookworm 缺失共享库依赖、前置 `ldd` 检查与启动/冒烟脚本。
  - 纳入镜像边界策略、Hub 能力映射、局部检查、工具手册目录（12 镜像、831 条目，2026-12-28 核对）及 `.github/workflows/chrome-runtime.yml` 与 `.github/workflows/release.yml` 发布链路；同步更新官方镜像目录单测兼容首次发布前后状态。
- **统一「目标驱动」术语并补齐多入口、OpenUI 评估卡片、OpenAPI 与管理 Skill（#1956）**：
  - 统一代码、数据库 `goal_dispatcher` 标题、内置指令（保留历史 `v103`–`v106` 摘要不变）与文档中的「目标驱动」术语。
  - 新增 `findings-summary.ts` 按簇去重已确认发现并按 `findings:read` 裁剪视图，导出 8 个目标驱动 OpenAPI schema 与交付汇总查询参数契约。
  - Web 端新增多行长目标展示/展开、新建项目串联初始目标与失败重试、任务空态「开启目标驱动 / 下达单次任务」入口及首屏「最近评估」OpenUI 卡片；拆分超限组件以通过 `file-size` 门禁。
  - 管理 Skill `deepsonar-management` 补齐 `delivery.summary`、`reports.openui`、`reports.html` 与 `tasks.create --content @file` 命令。
- **人工介入请求接入确定性只读 OpenUI 简报并补充 `openui_form` 引导（#1959）**：
  - Web 端新增 `human-request-brief-openui.ts` 与纯只读渲染器 `OpenUIHumanRequestBriefRenderer.tsx`（零交互标签，阻断危险 URL，内置回退），区分「查看请求简报（未经核验）」与默认折叠的「核对逐字原文（未经核验）」，并放宽横幅宽度与滚动高度。
  - 在 `platform-tools.ts`、`platform-control-skill.ts` 与 7 个可调用 `request_human` 的内置角色提示词（`explore`、`analyze`、`review`、`test`、`code`、`audit`、`hub_reason`）中补充可选 `openui_form`（`InterventionForm`）引导。
- **报告与任务列表默认视图按注意力优先级收敛（#1940 / #1942）**：
  - 后端为 `GET /projects/:id/canvases` 增加汇总计数字段，为 finding 报告透出 `disposition`；前端提供「重点关注 / 全部」切换与 URL 持久化，将已处置漏洞报告与历史附注默认折叠。
  - 报告正文阅读视图支持「聚焦正文 / 完整原文」切换、唯一漏洞去重计数、历史附注与当前人工处置分开展示，并在交互式 OpenUI 模式下明确提示折叠范围。
- **角色提示词版本对比采用 GitHub 式只读 Diff（#1936 / #1941）**：
  - 新增 `RoleInstructionsDiffView.tsx` 与行级折叠/分栏算法，展示 `+N / −M` 统计、统一/分栏切换与历史基线不可用说明；明确标注未保存编辑预览标签，并在 `401`/`403` 鉴权失效时彻底清空私有草稿、继承基准与差异面板。
- **技能观测服务端分节与首页/工作台渐进按需加载（#1944 / #1945 / #1955）**：
  - 为 `/skill-observability` 与 `/projects/:id/skill-observability` 新增 `section=full|summary|core|details` 分节查询与任务快照投影瘦身，跳过首屏非必要高频审计查询；Web 端 `DashboardPage`、`JobsPage`、`ProjectReportsPage`、`UsageLedgerBoard` 与 `SkillObservabilityPanel` 实现分切片渐进加载、局部重试与 `401`/`403` 清屏停轮询。

### 变更

- 同步 `v0.10.8` 发布后的 `deploy/runtime-image-registry.json` 与平台镜像摘要（#1914，`6e48335ac`）。
- 明确项目愿景与人工监督边界文档（#1947，`6541a0107`）。

### 修复

- **补齐 Plan v2 沙箱证据留存闭环、前置 `RepairFeedback` 与未收尾停止原因展示（#1961 / #1962）**：
  - `evidence.ts` 新增 `"plan_output"` 文件类型（不进入 Session Viewer）、单文件 2MiB 与单次 Attempt 8MiB / 32 文件上限（2026-12-28 核对）及 `JobEvidenceWriter.retainPlanOutputArtifact`（写入前扫描 `exactSecrets`、校验配额并原子更新 `manifest.json`）。
  - 新增 `workspace-payload-file.ts` 与 `domains/plan-protocol/runtime-output.ts`，接入 `emit_finding` 误传拒接、`emit_fact` 留存改写、`mark_job_done` 前置 `RepairFeedback` 拦截与 `evidenceFinalizeCaptureError`（防止被接纳完成覆盖的运行报错污染 `manifest.capture_error`）；离线内核保持 fail-closed。
  - `unfinished_diagnostic` 读取 `target_json` 中的 `plan_execution.stop_reason` 并在保留原终态运行事实与独立 `missing_evidence` 字段的前提下追加中文「；历史计划状态：……」。
  - Web 总览页仅在无待处理动作且非活跃/非完成态显示只读未收尾诊断与跳转入口，正常活跃/完成态保持无警告噪音；执行轨迹中文显示停止原因标签。
- **收紧 Reaper 孤儿判定条件并增加终态保护触发器与状态转换审计（#1950 / #1953，Schema 111）**：
  - 新增数据库函数 `deepsonar_guard_job_terminal_status()` 与 `jobs_guard_terminal_status` 触发器（拒绝将 `succeeded` 或 `cancelled` 改写为其他状态，`ERRCODE = 23514`）。
  - 新增 `recordJobStatusTransitionAudit()` 写入 `job.status_transition` 审计；`finalizeJob` 提交终态时清空 `lease_expires_at` 与 `heartbeat_at`；Reaper 在 CTE 与 `UPDATE ... WHERE` 双重校验并降级前导锁为 `FOR NO KEY UPDATE`。
- **降低画布触发器锁强度并补齐关键事务数据库冲突有界重试（#1951 / #1952，Schema 110）**：
  - 将 `deepsonar_canvas_record_change()` 与 `deepsonar_canvas_record_meta_change()` 行锁由 `FOR UPDATE` 调整为 `FOR NO KEY UPDATE`（含 `NOWAIT`），消除外键 `FOR KEY SHARE` 死锁。
  - 关键事务耗尽重试后统一抛出 `DatabaseConflictExhaustedError` 并保留原始 PostgreSQL `cause`。
- **在 `GET /findings/:id/reports` 返回 `openui_uri` 与 `openui_sha256`（#1960）**：
  - 补齐 SQL 查询、OpenAPI 可空 schema、跨项目/撤权 `401`/`403` 零泄露回归与真实 SHA-256 校验，修复 Finding 独立报告被误降级为仅 Markdown 下载。
- **修复任务报告 finding 资产引用校验、503 脱敏日志与知识源非 UUID 校验（#1954）**：
  - `resolveReportCitations` 区分 `task_report`（同项目同画布归属）与 `finding_report`；`invokeDurableCompletion` 返回 `503 COMPLETION_RECEIPT_UNCERTAIN` 前记录脱敏告警。
  - `KnowledgeSourceRef.ref` 收紧为 UUID，入库前拦截非 UUID 并返回 `422 KNOWLEDGE_SOURCE_REF_INVALID`（`model_correctable`）。
- **收敛快照解析受控拒绝并修正完成拒绝后复发 500 归因（#1946 / #1948）**：
  - 新增 `classifyHubSnapshotControlError` 与 `controlInputRejectionFields`，将已知配置/模型目录/凭据校验错误映射为受控 `409`/`422`/`503`；解包外层 `SnapshotUnresolvableError` 信封以保留真实 `cause.code`。
  - 修正 `isPlatformHandlerBlocked`，在历史完成拒绝后关键操作再次发生 `HANDLER_FAILED` 时准确归类为 `PLATFORM_HANDLER_FAILED`。
- **补齐 `HANDLER_FAILED` 脱敏诊断并避免误收口为 `AGENT_COMPLETION_UNOBSERVED`（#1938 / #1939）**：
  - 新增 `handler-failure-log.ts`、低基数 Prometheus 指标与 `audit_logs.after_json.failure_detail` 脱敏摘要；`plan-receipt.ts` 在 `abort` 未确认时 fail-closed 返回 `503 PLAN_RECEIPT_UNCERTAIN`；保持 `registry.ts` 零 DB/配置依赖避免提前固化 `BLOB_DIR`。
- **延后 advisory 报告分发至 Vulnology 观察回写并补齐 `finding.gate` claim 契约（#1934 / #1935）**：
  - 确认事务内写入持久延迟标记，观察提交后独立事务补发并支持启动恢复对账与优雅停机排空。
  - 重构 `buildHostAutoVulnologyCandidate`，仅从经独立校验的 Fact 读取结构化佐证，未佐证前提一律显式置 `false`，覆盖 5 大域并补充真实 Lean 4 回归。
- **区分任务卡待人工请求、平台完成恢复等待与未归因等待（#1918 / #1931）**：
  - 在画布列表/详情互斥统计三项等待态细分计数并同步 OpenAPI；`TaskListCard` 仅在 `open_human_request_count > 0` 时渲染「待人工」角标，避免将平台完成恢复或未归因等待误标为待人工。
- **对齐仪表盘暂停排空与过期阶段状态口径（#1916 / #1929）**：
  - 仪表盘任务分类改用 `execution_active_count`（排除 `pending`），并在 `active_count === 0 && Boolean(ended_at)` 时排除过期阶段标签。
- **修复审计 JSONB 字符串化入库并增加只读异常核查（#1915 / #1927）**：
  - `recordPlatformApiCallAudit` 与 `recordSkillRuntimeAudit` 改用 `sql.json` / `db.json` 直接绑定对象；新增只读异常检测工具并在存在格式异常时提示「API 证据不完整」。
- **工作台报告摘要、事实列表与报告面板改为串行非重叠轮询（#1919 / #1933）**。
- **按冻结会话证据区分流量采集「未接入」与「未启用」状态说明（#1921 / #1932）**。
- **补结已失联或超时终止任务的残留 `active` 流量采集会话（#1920 / #1930）**。
- **补齐 `emit_fact` 知识引用摘要 `content_hash` 并修正反馈校验错误路径（#1917 / #1928）**。

### 升级注意事项

- **数据库基线由 `v0.10.8`（Schema `108`）升至 `v0.11.0`（Schema `112`，2026-12-28 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：
  - `109`（`#1943`）：新增 `deepsonar-chrome-asan` 种子行。
  - `110`（`#1952`）：画布触发器行锁降级为 `FOR NO KEY UPDATE`。
  - `111`（`#1953`）：新增 `jobs_guard_terminal_status` 终态保护触发器（拒绝改写 `succeeded`/`cancelled`）。
  - `112`（`#1958`）：新增 4 张镜像工具观测与需求审议表。
  - 非空旧库无启动期自动增量迁移。升级前必须先备份并验证可还原，执行 `pnpm db:rebuild -- --plan` 核对计划后，通过受控维护升级路径（`deploy.sh` / `deploy.ps1` `upgrade check` 与 `upgrade apply`）重建候选库。
- **内置角色提示词复审**：`#1956`（`goal_dispatcher` 术语统一）与 `#1959`（7 个可调用 `request_human` 角色补充 `openui_form` 引导）已同步更新 `apps/scheduler/src/domains/role-config/builtin-instructions.ts` 并保留 `v103`–`v106` 历史摘要不变；`#1962` 等其余改动经核对无提示词冲突，无需额外修改提示词或递增 `SCHEMA_VERSION`。
- **工程验证范围、未实测边界与开放 Issue 声明**：上述 PR（含 `#1962` 最终头提交 `8f7016b95` 与合入提交 `d0484950c`）均已通过各自 PR 在 GitHub Actions 的隔离工程门禁；`6e48335ac`（`#1914`）为 `v0.10.8` 发布后清单回写提交。**生产宿主机实机部署、真实非空生产库从 `v0.10.8` 或更早版本升至 `v0.11.0` 的受控演练、在线沙箱 Plan v2 证据留存端到端执行、`deepsonar-chrome-asan` 真实任务运行与真实模型质量收益均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1693`（等待上游 OpenSandbox 正式版成组同步升级）。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

### 已知问题

- **延续 `v0.10.8` — 群聊表单改作普通消息时可能丢失草稿或恢复已清空备注（#1912）**：本版未修改 `apps/web/src/task-workbench/TaskGroupChat.tsx`，该行为与 `#1912` 复测记录一致：人工请求结束后点击「确认改作普通消息」时，确认回调直接重置表单而发送取自由文本副本，仅填写表单的内容会丢失，且曾切回表单删空的旧备注可能重新出现在自由文本输入框（不会自动发送，仍须手动确认发送）。详见 [#1912 组件复测记录](https://github.com/SummerSec/DeepSonar/pull/1912#issuecomment-8125505774)。
- **延续 `v0.10.8` — 同机多实例下 Trivy 缓存卷同名且扫描容器清理未按实例隔离（#1907）**：本版未修改 `deploy/docker-compose.prod.yml`、`deploy/docker-compose.opensandbox.prod-isolated.yml` 与 `apps/image-admission/src/index.ts`。`DEEPSONAR_TRIVY_CACHE_VOLUME` 与 `trivy_cache` 卷名仍固定为 `deepsonar_trivy_cache`，扫描子容器清理仍未按所属工作进程标签隔离，多实例部署隔离仍未核实。详见 [#1907 合入后复核](https://github.com/SummerSec/DeepSonar/pull/1907#issuecomment-8120686804)。

## [0.10.8] - 2026-12-28

### 新增

- **接入 OpenUI 交互式报告、零外链离线 HTML 导出与人工介入结构化表单（#1909，Schema 108）**：
  - 在 `packages/shared-types` 新增 `openui-report.ts` 与 `openui-human-form.ts` 作为组件白名单、props 校验、载荷体积/深度上限及受控动作枚举的单一真相源（硬拒绝收集明文密码/密钥/Token/Cookie 的字段）。
  - 在 `database/schema.sql` 与 `apps/scheduler/src/schema-version.ts` 将 `SCHEMA_VERSION` 由 `107` 升至 `108`（2026-12-28 核对），为 `task_reports` 与 `finding_reports` 新增可空列 `openui_uri` 与 `openui_sha256` 保存经服务端校验落盘的只读 OpenUI Lang 报告引用与摘要（历史报告不迁移，按需回退 Markdown 原文）。
  - Control API 在 `mark_job_done` 与 `request_human` 中接入可选 `openui` / `openui_form` 负载及可修正 `RepairFeedback`（单次拒绝不中止 Job，落盘失败自动回退确定性模板，不授予额外权限）。
  - 新增只读导出路由 `GET /reports/:id/openui` 与 `GET /reports/:id/html`（API token scope 为 `report:read`，按 `tasks:read` / `findings:read` 与项目隔离校验，并同步登记 `auth.ts`、`openapi.ts`、`route-surface.manifest.ts`、启动预热读白名单与 `skills/deepsonar-management/references/api.md`），离线 HTML 附严格 CSP 与 `X-Content-Type-Options: nosniff`。
  - Web 端接入交互报告 / Markdown 原文 / OpenUI 源码切换（含 GFM 表格安全渲染与异常回退）、人工介入结构化表单 / 自由文本双模式切换（隔离表单草稿与自由文本状态，防止全可选表单清空后残留旧文本提交），补齐单层液态玻璃材质覆盖、动作卡等高布局并清理冗余说明文案。
- **在任务群聊与成员单聊 `waiting_human` 回复接入 OpenUI 结构化表单（#1912）**：新增 `InlineOpenUIHumanFormSlot.tsx` 与 `GroupChatComposerInput.tsx`，在 `InlineJobMessageComposer` 与 `TaskGroupChat` 中支持「结构化表单 / 自由文本」切换、限高滚动与非法 `openui_form` 自动降级；将 `formDraft.hasInput` 纳入 `useGroupDraftRequestGuard`，确保仅填写表单遇请求版本变更时仍触发护栏并保留用户已填表单值；补齐 `.theme-drawer` 与 `.ds-pi-composer` 内嵌表单去重模糊轻玻璃规则。
- **接入三个高收益 OpenUI 交互视图并共享离线交互 HTML 渲染器（#1911）**：
  - 将零外链单文件离线交互 HTML 渲染器抽离至 `packages/shared-types/src/openui-report-html.ts` 供前后端共用，新增顶栏离线保密提示「离线副本无法撤权，分享前请核对敏感信息」，并为 `OpenUIReportDocumentProps` 新增可选 `verdictLabel`（避免非漏洞域误显示漏洞定级徽标）。
  - Finding 证据链（拆分 `FindingTraceSection.tsx` 满足行数门禁）、项目交付核对（`ProjectDeliverySummaryPanel.tsx`）与项目目标推进（`ProjectGoalBarPanels.tsx`）支持切换 OpenUI 交互视图。项目交付核对还支持将交付简报导出为离线 HTML；交付简报在筛选未同步、请求挂起、刷新失败或无权时禁用导出，并在 `summary.truncated` 为真时限定肯定结论，避免误报「本期基线达标」或「暂无活跃任务」。
  - 在 `agent-harness/classify-ci-changes.mjs` 将 `docs/UI_DESIGN_SPEC.md` 加入 `DOCS_ONLY_PATHS` 白名单并补充正反例测试。
- **新增全局 Skill 观测、统一任务口径漏斗与运行态势入口（#1908）**：
  - 新增全局跨项目只读入口 `GET /skill-observability`（`projects:read`，按 `actor.projectId` 严格隔离，独立封装 `@fastify/rate-limit`，沿用 `403`/`503` 错误契约），同步登记 OpenAPI、`route-surface.manifest.ts` 与管理 Skill API 参考；拆分关键词搜索（`search_skills` / `has_query=true`）与目录浏览（`list_available_skills` / `has_query=false`），将 `DeepSonar-Builtin` 归类为 `builtin`，补齐零拉取休眠目录项 `unused_in_catalog`，新增 `evidence_insufficient` 信号（避免无反馈且无搜索转化样本被误标为 `healthy`）。
  - 统一单项目与全局响应的四步任务口径 `funnel`，全局返回多项目活跃拉取率 4 档分桶（高/中/低/零拉取，口径见 `apps/scheduler/src/domains/project-knowledge/skill-observability-global.ts`）与按 `authorized_without_usage_jobs` 排序的未拉取项目摘要。
  - 重构 `SkillObservabilityPanel.tsx` 与 `SkillObservabilityMultiProjectSection.tsx`，在运行态势页新增 `DashboardSkillSummaryCard` 并支持深链下钻至 `/agents?tab=observability`；补充跨项目隐私隔离真 PG 回归测试。

### 变更

- 同步 `v0.10.7` 发布后的 `deploy/runtime-image-registry.json` 与 `deploy/.env.example` 平台镜像摘要（#1904，`c3b596c72`）。
- 在 `docs/UI_DESIGN_SPEC.md` 与 `docs/README.md` 沉淀单层液态玻璃落地避坑清单及 OpenUI 声明式界面设计风格、安全边界与后续扩展准入规则（#1909 / #1910）。

### 修复

- **维护升级 `pauseAndDrain` 改用目标库权威 SQL 轮询排空并拒绝超时后迟到成功结果（#1905 / #1906）**：
  - 在 `deploy/platform-upgrade-maintenance-host.mjs` 新增 `drainClaims(state)`，保留 `legacy.claims()` 人工暂停保护与 `legacy.pause()` 协作暂停请求，将排空等待从旧版 Scheduler `GET /platform/claims`（不含 #1899 `gatewayUsageAwaitingVerification` 豁免口径）改为按单调时钟有界轮询目标库权威 `PLATFORM_CLAIMS_SNAPSHOT_SQL` 与活跃扫描租约（超时与间隔常量见 `deploy/platform-upgrade-maintenance-host.mjs` `drainClaims`）。
  - 每次定位 PostgreSQL 容器、执行查询与等待下一轮共用同一剩余截止时间；到期后不再发起新轮询且拒绝迟到的成功结果，保留暂停状态供排空后同目标续做；同步更新 `deploy/README.md`、`docs/architecture/01-system-specification.md` 与 `docs/architecture/07-deployment-view.md`。
- **修复 OpenSandbox 传输重建误关旧连接、命令 SSE 与 PTY 创建缺超时及 `image-admission` 复扫稳定性问题（#1907）**：
  - `packages/runtime-sandbox/src/opensandbox-sdk-client.ts`：将 `OPENSANDBOX_COMMAND_TRANSPORT_TIMEOUT` 纳入瞬态重试正则（仅限 `idempotent: true` 命令，非幂等继续 fail closed）；`recycleSandboxTransport` 改为先 `skipHealthCheck: true` 建连并切换后再关闭旧 transport（合并并发重建）；为 `commands.run` 传入受客户端 `AbortController` 约束的 `AbortSignal`（宽限常量见 `COMMAND_TRANSPORT_TIMEOUT_GRACE_MS`）。
  - `packages/runtime-sandbox/src/opensandbox-pty.ts`：为 `POST /pty` 建连请求补充 `connectTimeoutMs` 限时取消并透传外部 `input.signal`，区分 `create_error` 超时与 `host_kill` 外部中止。
  - `apps/image-admission/src/rescan-policy.ts`、`index.ts` 与 `deploy/docker-compose.prod.yml`：复扫收敛至当前晋升版本与活跃任务，失败扫描引入退避，声明持久化 Trivy 缓存卷 `deepsonar_trivy_cache`（可选覆写 `DEEPSONAR_TRIVY_DB_REPOSITORY`），并在超时/清理/关停时回收扫描子容器。

### 安全

- **修复 CodeQL 报告的路径注入、未限流、标签剥离、仓库校验与 API key 指纹风险（#1900 / #1901 / #1902）**：
  - `#1900`（CodeQL #25–#36，`js/path-injection`）：在 `pty-checkpoint.ts`、`evidence.ts`（统一 `resolvePathUnder`）与 `runtime-evidence.ts` 补齐 `path.resolve` + `startsWith(root + path.sep)` 路径包含校验，并补充 `../../etc/passwd` 拒绝回归。
  - `#1901`（CodeQL #40–#54，`js/missing-rate-limiting`）：为 `GET /jobs/:id`、5 条 `/control/v1/jobs` 路由、4 条项目知识人工写路由、3 条流量审计 sidecar 上报路由、工作区快照元数据路由与 `/gateway/*` 代理作用域接入封装级 `@fastify/rate-limit`（具体每分钟配额见各路由文件，2026-12-28 核对），并验证多域同时注册无装饰器冲突。
  - `#1902`（CodeQL #17 / #59 / #67）：将 `docs-architecture-gate.ts` 行内 HTML 标签剥离改为循环扫描（防止嵌套标签残留）；将 `config.images.isRegistryAllowed` 改为 `Set.has` 精确主机名匹配；将 `fingerprintApiKey` 改为确定性 `scryptSync`（16 位小写 hex，参数见 `apps/scheduler/src/domains/worker-nodes/model.ts`）。

### 升级注意事项

- **数据库基线由 `v0.10.7`（Schema `107`）升至 `v0.10.8`（Schema `108`，2026-12-28 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本次变更由 `#1909` 引入，仅在 `task_reports` 与 `finding_reports` 新增可空列 `openui_uri` 与 `openui_sha256`（不涉及历史行删除或改写）。非空旧库无启动期自动增量迁移，升级前必须先备份并验证可还原，执行 `pnpm db:rebuild -- --plan` 核对计划后，通过受控维护升级路径（`deploy.sh` / `deploy.ps1` `upgrade check` 与 `upgrade apply`）执行候选库重建；历史报告缺少 OpenUI 产物时前端自动回退 Markdown，`GET /reports/:id/openui` 返回 `409`。
- **从 `v0.10.7` 及更早版本升级的排空口径（#1905 / #1906）**：新版本宿主机维护升级脚本在暂停领取后直接轮询目标库权威 SQL 排空并遵守统一截止时间，不再被旧版 Scheduler `GET /platform/claims` 缺少待核实用量豁免的口径阻塞；若旧库仍含 `v0.10.5` / `v0.10.4` 及更早结构，请一并参阅 `[0.10.6]` 的首跳角色提示词保全说明。
- **持久化 Trivy 缓存卷（#1907）**：`deploy/docker-compose.prod.yml` 新增顶层命名卷 `trivy_cache`（固定卷名 `deepsonar_trivy_cache`）挂载至 `image-admission` 的 `/var/cache/trivy`，并开放可选 `DEEPSONAR_TRIVY_DB_REPOSITORY` 覆盖 DB 仓库源。
- **API key 指纹算法变更（#1902）**：`fingerprintApiKey` 改用 `scryptSync` 输出确定性 16 位小写 hex，与旧版 SHA-256 截断值不同；既有 API key 验证与库表主键不变，仅外部比对指纹字符串的脚本需注意口径变化。
- **工程验证范围、未实测边界与开放 Issue 声明**：`#1900`、`#1901`、`#1902`、`#1905` / `#1906`、`#1907`、`#1908`、`#1909`、`#1910`、`#1911` 与 `#1912` 均已通过各自 PR 在 GitHub Actions 的隔离工程门禁；`c3b596c72`（`#1904`）为 `v0.10.7` 发布后清单回写提交。**生产宿主机实机部署、真实非空生产库从 `v0.10.7` 或更早版本升至 `v0.10.8` 的受控演练、在线 OpenSandbox 传输重建与 PTY 建连超时恢复实测、Trivy 持久化缓存卷线上复用收益、全局 Skill 观测真实生产数据收益与真实模型生成的 OpenUI 报告/表单质量均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1849` 与 `#1693`。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

### 已知问题

- **群聊表单改作普通消息时可能丢失草稿或恢复已清空备注（#1912）**：在任务群聊中，人工请求结束后点击「确认改作普通消息」时，`TaskGroupChat.tsx` 确认回调直接重置表单而发送取自由文本副本——仅填写表单的内容会丢失；若此前曾切到自由文本又切回表单删空备注，转换后旧备注可能重新出现在自由文本输入框中（不会自动发送，旧内容在输入框内可见且仍须手动确认点击发送；与 `#1909` 的 `HumanMessageComposer` 清空回归并非同一路径）。详见 [#1912 组件复测记录](https://github.com/SummerSec/DeepSonar/pull/1912#issuecomment-8125505774)。
- **同机多实例下 Trivy 缓存卷同名且扫描容器清理未按实例隔离（#1907）**：`deploy/docker-compose.prod.yml` 将 `DEEPSONAR_TRIVY_CACHE_VOLUME` 与 `trivy_cache` 卷名固定为 `deepsonar_trivy_cache`，隔离配置 `deploy/docker-compose.opensandbox.prod-isolated.yml` 未覆盖该卷名；此外 `apps/image-admission/src/index.ts` 启动与定时清理按通用标签列出 `created`/`exited`/`dead` 容器后强制删除，未核对所属工作进程标签（目前无证据表明已发生实际资源丢失或误停，多实例部署前应注意隔离风险）。详见 [#1907 合入后复核](https://github.com/SummerSec/DeepSonar/pull/1907#issuecomment-8120686804)。

## [0.10.7] - 2026-12-27

### 新增

- **启动镜像准备期间开放登录与历史查询并展示下载进度（#1892 / #1893）**：在普通重启的运行时镜像预热期间分离登录/历史只读查询与调度就绪状态，控制台实时展示镜像下载进度并限制对外进度明细；对历史查询补齐实际权限校验与缓存禁用回归测试，并保留真实拉取失败类别以区分等待重试与下载重试；升级维护模式与部署身份失配时继续保持业务入口关闭。

### 变更

- 同步 `v0.10.6` 发布后的 `runtime-image-registry.json` 与平台镜像摘要（#1897，`7b939f8d4`）。
- 升级主仓（`apps/scheduler`、`apps/web` 与根 `pnpm.overrides`）及 `agent-harness/dsh-runtime` 受影响依赖，修复全部 40 条 Dependabot 安全告警，同时保持全部 `@deepseek-ai/dsh*` 包版本与完整性摘要不变（#1895）。

### 修复

- **统一五个升级与排空门禁豁免待核实用量网关效果并收口离线预检单一真相源（#1899）**：
  - 将 `gateway-usage-evidence.ts` 的同域账本待核实谓词（`GATEWAY_USAGE_AWAITING_EXISTS_SQL` / `BLOCKING_UNSETTLED_EFFECTS_COUNT_SQL`）及 `deploy/platform-upgrade.mjs` 的共享排空 SQL 统一接入升级计划 `UNSETTLED_SOURCE_EFFECTS`、`schema-rebuild.ts` 的 `waiting_human` v2 校验、`GET /platform/claims`（`unknown_effect_attempts`）及两处宿主机排空查询；仅当源库具备所需账本与效果列时启用该豁免，兼容 Schema `61` 等旧库（缺表或缺列维持全量 fail closed）；原样保留底层 `status='unknown'`、`replay_policy='never'` 与 `job_usage_ledger` 待核实记录，不改写历史事实，`effect_pending` 与非匹配 `unknown` 继续全量阻断。
  - 将离线升级配置预检（`platform-upgrade-preflight.ts`）的规则白名单（27 项，2026-12-27 核对，常量见 `apps/scheduler/src/settings-validation.ts` `KNOWN_RULE_KEYS`）与 `StoredProjectConfig` 收口到 `settings-validation.ts` 单一真相源，补齐 `shellCommandTimeoutSec`、`knowledge_retirement_*`、`traffic_audit_retention_days`、`target_environment` 与 `knowledge_retirement` 校验，并增补三项结构漂移 CI 守卫；同步更新 `apps/scheduler/src/openapi.ts`、`docs/architecture/09-interface-specs.md` 与 `deploy/README.md`。
- **加固 CodeQL 报告的权限、日志、正则、限流与 SSRF 风险（#1896）**：为 `chrome-runtime.yml`、`mobile-runtime.yml` 与 `openharmony-runtime.yml` 补齐顶层 `permissions: { contents: read }`；将 `audit.ts` 与 `human-messages.ts` 异常日志改为固定格式串 `"%s"` 传参；将 `provider-settings.ts`、`runtime-image-oci.ts`、`capability-pack/catalog.ts` 及 `packages/runtime-sandbox` 多处回溯正则改为线性实现并拒绝 `__proto__`/`constructor`/`prototype` 原型链属性访问；为 `/auth/change-password` 与 `/auth/change-username` 补齐隔离 `acct:<user_id>` 桶限流并为认证敏感路由接入 `@fastify/rate-limit` 双层限流（保留既有 PostgreSQL 持久化限流）；在 `probeGatewayIdentity` 阻断云元数据探测地址（保留 loopback 与 RFC1918）；在 `MarkdownView` 限定 `http:`/`https:` 协议并补齐 `rel="noopener noreferrer"`。
- **将沙箱 `shared_assets` 阶段并发只读探测改为严格串行（#1898）**：将 `OpenSandboxRunner.provision()` 中 `cat /proc/mounts` 与 `sharedAssetsPublishedSubtreeProbeCommand()` 从 `Promise.all` 并发执行改为先验证挂载再执行子树探测的严格串行顺序（保留 `idempotent: true` 与超时边界，见 `packages/runtime-sandbox/src/opensandbox.ts`），避免沙箱刚启动经 `host.docker.internal` 并发探测触发 `502 BACKEND_RESPONSE_FAILED` 或挂起，并接入 `opensandbox-shared-assets-probe.test.ts` 回归测试。

### 升级注意事项

- **数据库基线与 `v0.10.6` 保持一致（Schema `107`，2026-12-27 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本版本未修改 `database/schema.sql` 与 `SCHEMA_VERSION`。已处于 `v0.10.6`（Schema `107`）的实例可按同基线不可变平台镜像方式升级（无需重建表结构）；仍处于 `v0.10.5`（Schema `106`）、`v0.10.4`（Schema `105`）及更早版本的非空库升级前必须先备份、验证备份可还原，并通过受控维护升级路径（`deploy.sh` / `deploy.ps1` `upgrade check` 与 `upgrade apply`）执行候选库重建（请一并参阅 `[0.10.6]` 的首跳保全与并发参数说明）。
- **`unknown_effect_attempts` 统计口径与待核实用量账本边界（#1899）**：`GET /platform/claims` 的 `unknown_effect_attempts` 统计阻断性未知外部效果数量（排除已关联同域 `job_usage_ledger` 待核实用量记录的网关行），仅用于升级与排空门禁判定；底层 `job_attempt_effects`（`status='unknown'`、`replay_policy='never'`）与 `job_usage_ledger` 待核实用量记录均原样保留、未被自动结清或归零，运维核对未确认费用时须查阅用量与对账视图而非以 `unknown_effect_attempts == 0` 推断费用已结清。
- **工程验证范围、未实测边界与开放 Issue 声明**：`#1892` / `#1893`、`#1895`、`#1896`、`#1898` 与 `#1899`（最终 head `cc42b0476`，`ci-summary` 与全部适用检查全绿，含 `gate-db-core` 真 PostgreSQL Schema `61` 与升级门禁回归）均已在 GitHub Actions 隔离工程门禁通过；`7b939f8d4`（`#1897`）为 `v0.10.6` 发布后清单回写提交。**生产宿主机实机部署、真实非空生产库从 `v0.10.4` / `v0.10.5` 升至 `v0.10.7` 的受控演练、在线沙箱 `shared_assets` 串行探测实际延迟收益与真实模型行为收益均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1849` 与 `#1693`（`#1892` 已随 `#1893` 关闭）。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.10.6] - 2026-12-27

### 新增

- **分离内置角色提示词只读基线与用户自定义覆盖层并提供 UI 差异对比（#1888 / #1891，Schema 107）**：
  - **单一真相源与分层叠加**：新增 `apps/scheduler/src/domains/role-config/builtin-instructions.ts` 作为 10 个内置角色提示词的只读不可变代码基线，`database/schema.sql` 不再硬编码提示词正文，删除旧 `roleConfigBackfillSql`。`role_configs` 新增 `instructions_mode`（`append` / `replace`，默认 `append`）、`acknowledged_builtin_sha256`、`acknowledged_builtin_markdown`，按「项目 > 全局 > 平台内置基线」组合生效（非内置角色无平台基线）。
  - **首跳保全升级（`schema-rebuild-role-instructions.ts`）**：首次从无 `instructions_mode` 列的旧库（pre-v107）升至 `v107` 时，先将空/纯空白行规范为 `append + NULL`；仅当全局内置行规范化 SHA-256 与精确 `(sourceSchemaVersion, roleName)` 历史基线（`v103`–`v106`）严格一致时转为 `append + NULL` 并对齐当前基线；其余非空行（用户自定义、跨版本不匹配、项目级覆盖、非内置角色）一律保守转为 `replace` 并原样保留正文、`acknowledged_builtin_* = NULL`。
  - **三态基线状态、并发安全与导入校验**：新增 `builtin_baseline_status`（`current` / `updated` / `unacknowledged`），缺失确认记录（`NULL`）报为 `unacknowledged`（`has_builtin_update: false`），不误报为有更新；`POST /role-configs/:id/acknowledge-builtin` 必填 `expected_builtin_sha256`（可选 `expected_version`），基线变更或版本冲突返回 `409`；`POST /role-configs/:id/reset-instructions` 必填 `expected_version`，冲突返回 `409` 并保留最新正文；`transfer/import.ts` 与 `transfer/platform.ts` 对导入的 `acknowledged_builtin_*` 执行成对与 SHA-256 一致性 fail-closed 校验。
  - **Web 差异对比工作台与管理 CLI**：新增 `RoleInstructionsSection` 与基线行级差异算法，区分「内置基线有更新」（支持查看差异并确认）与「历史基线未确认」（不展示虚假差异按钮）；`RoleWorkbench` 侧边栏与 `RoleConfigEditor` 标签副标题同步三态提示，确认/重置请求绑定摘要与版本；管理 CLI（`deepsonar-api.py`）、OpenAPI 与接口文档同步更新。

### 变更

- **重构角色工作台、报告页面、Skill 使用观测并清理全站冗余文案（#1886）**：
  - 将全局与项目级角色管理统一升级为单屏主从工作台 `RoleWorkbench`，按 7 个领域分组展示平台工具与中文能力名，将 `RoleConfigEditor` 重构为平台工具 / 运行偏好 / 长期指令 / 模块目录四分段编辑器并拆出 `RoleModulePicker`。
  - 将 Skill 使用观测从知识库迁移至 Agent 工作台「使用观测」视图与 Job 详情页，扩展逐 Skill 优化信号、检索命中/未拉取统计与平台 API 调用审计（无敏感词、写入失败不阻塞主响应）。
  - 重设计项目报告页 `ProjectReportsPage` 与任务报告视图 `ReportPanel`，修复 Skill 源登记行宽度规则，并清理全站多处冗余状态文案。
- 同步 `v0.10.5` 发布后的 `runtime-image-registry.json` 与平台镜像摘要（#1890，`8c5aa8dee`）。

### 修复

- **调度器认领准入计入 Worker 容量并对未出站容量不足平滑延后（#1884）**：在 `apps/scheduler/src/domains/worker-nodes/registry.ts` 新增 `countAvailableWorkerPlaneSlots` 并于 `dispatcher.ts` `claimPendingJobs`（`real + opensandbox + !kubernetes`）纳入准入限制，避免全局并发上限高于 Worker 沙箱容量时过度认领并在租约释放窗口误标失败；`multiplex-client.ts` 将外部创建围栏收口到 `claimWorker` 与 API key 校验成功之后；`schedule-wake.ts` 新增 `noteWorkerCapacityWake`（2 秒合并退避兜底，核对日期 2026-12-27），`dispatch-claim-diagnostics.ts` 补充 `workerAvailableSlots` 诊断，保持 `#1309` 外部创建 `unknown` 结算契约不变。
- **只读探测代理瞬态重试并收紧 PTY 探活建连超时（#1887）**：`packages/runtime-sandbox` 为 `RuntimeRunOptions` / `OpenSandboxRunOptions` 新增 `idempotent?: boolean`（默认 `false`），仅显式幂等的只读探测在命中 `BACKEND_RESPONSE_FAILED`、`BACKEND_CONNECTION_FAILED` 等瞬态代理错误时执行重试并回收 transport（非幂等命令保持 fail closed）；将 PTY 只读探活及写前建连超时收紧至 `4000ms`（核对日期 2026-12-27）并透传 `signal`，修复 `commandReady` 后 PTY 探活超期产生 `unhandledRejection` 的问题。
- **消除活跃任务未决效果误报（#1886）**：收紧 `apps/scheduler/src/domains/canvas/routes.ts` 中 `has_unsettled_effect` 与 `unfinished-diagnostic.ts` 口径，仅将已离开活跃执行或 Attempt 已结束的 `effect_pending` 计为未决阻塞，避免正常执行中的任务被误报。

### 升级注意事项

- **数据库基线由 `v0.10.5`（Schema `106`）升级至 `v0.10.6`（Schema `107`，2026-12-27 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：非空旧库无启动期自动增量迁移。升级前必须先备份并验证可还原，先执行 `pnpm db:rebuild -- --plan` 核对重建计划，再通过受控维护升级路径执行重建。
- **历史空白项目行继承语义变化（有意设计，非「零行为变化」）**：旧 `v0.10.5` 若存在 `instructions_markdown` 为空或纯空白的项目级 `role_configs` 行，在升至 `v107` 后会规范为 `append + NULL`，运行时与项目配置视图将改为继承全局生效层（含全局用户自定义内容），不再像旧版那样遮蔽为空白；已创建 Job 的冻结快照不可变、不会被追溯改写。关于权限与响应字段边界：旧 `v0.10.5` 的 `GET /projects/:id/role-configs` 实际返回 `global_config_id` / `global_config_version` 与 `project_config`（并非完整 `global_config` 对象），旧版另提供独立 `GET /role-configs/global`，二者不能视为同一接口证据；本次未变更既有授权规则，但项目配置视图新增展示继承自全局生效层的指令内容。
- **API 并发校验参数变更（不向后兼容）**：`POST /role-configs/:id/acknowledge-builtin` 必填 `expected_builtin_sha256`（可选 `expected_version`）；`POST /role-configs/:id/reset-instructions` 必填 `expected_version`。调用方与脚本须同步更新参数（仓内 `skills/deepsonar-management/scripts/deepsonar-api.py` 已同步）。
- **工程验证范围、未实测边界与开放 Issue 声明**：`#1888` / `#1891`（最终 head `149a3fb4e`，`ci-summary` 与全部适用检查全绿，含 `ego-browser` 隔离预览验收）、`#1886`、`#1887`、`#1884` 均已通过 GitHub Actions 隔离工程门禁；`8c5aa8dee`（`#1890`）为 `v0.10.5` 发布后清单回写提交。**真实生产非空库 `106 → 107` 重建回滚演练、在线 Worker 容量准入生产表现、只读代理重试线上收益与真实模型行为收益均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1892`、`#1849` 与 `#1693`。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

### 已知问题

- **角色配置「标记已知悉」刷新会覆盖本地未保存草稿（#1891）**：`acknowledge-builtin` 成功后递增 `version`，`RoleWorkbench` 将 `version` 写入 React `key`，父层刷新后重挂载 `RoleConfigEditor` 并重新读取已保存值，导致「长期指令」里尚未保存的浏览器草稿无提示丢失（已保存正文不受影响）。临时规避：执行「标记已知悉」或重置前先保存或处理未保存编辑。
- **仅有用量待核实的归档任务卡不显示诊断条（#1886）**：归档任务若仅保留未知用量记录而无未决外部效果，`unfinished-diagnostic.ts` 当前返回 `kind=none` / `blocker=null`，任务卡 `TaskListCard` 按普通归档渲染且不展示待对账提示（`unsettled_effect` 状态仍正常提醒）。该已知限制限于任务卡与现有测试，不代表用量账本缺失记录。

## [0.10.5] - 2026-12-27

### 新增

- **`pull_skill` 返回同源 frontmatter `required_skills` 依赖提示（#1885）**：在 `apps/scheduler/src/skill-sources.ts` 新增 `parseSkillFrontmatterRequires`、`stripYamlInlineComment` 与 `resolveSameSourceSkillDependencies`，从 `SKILL.md` frontmatter 解析 `requires`/`depends_on`（剥离 YAML 行内注释、跳过多行列表空行与纯注释行，按上限 16 项清洗并过滤含 `:` 的跨源 selector、`..` 与控制字符，2026-12-27 核对）；仅在同一冻结 `SkillSourceCatalogView` 内按精确 `id` 与 `name` 解析非自引用 skill 模块（不启用 `plugin` 兜底匹配，防止 `(root)` 或泛化插件名展开无关 Skill）。`runtime.ts` 在外部 Skill `pull_skill` 返回体中按需附加非阻塞 `required_skills` 元数据并通过 `buildPullSkillNote` 透传提示，不自动拉取正文、不为依赖增写 `project_knowledge_usages`、不改 `contentHashOf` 或历史冻结 CAS manifest 哈希；补齐 `runtime.integration.test.ts` 真 PG 回归（覆盖 `required_skills`、单条使用记录、`project:` 前缀省略与来源撤销后返回 `KNOWLEDGE_REVOKED`）。

### 变更

- **补充内置角色无硬编码 Skill 阶段指引与 6 个内置业务角色底线原则（#1885，Schema 106）**：更新 `database/schema.sql` 与 `apps/scheduler/src/schema-version.ts`（`SCHEMA_VERSION = 106`，2026-12-27 核对）；在 `audit` 与 `hub_reason` 补充无硬编码外部 Skill 名称的阶段检索与 `required_skills` 按需拉取指引；在 `explore`、`analyze`、`review`、`test`、`code`、`audit` 6 个内置业务角色的 `### 步骤` 与 `### 平台工具使用` 之间新增 `### 底线原则`（含 `audit` 在目录存在 `vuln-definitions` / `vuln-definitions-*` 时核验与空目录兜底；属于提示词层约束，与内核/API 硬性权限校验互补而不替代）；同步更新 `role-prompt-contract-648.test.ts` 与 `docs/architecture/08-data-architecture.md`、`docs/architecture/09-interface-specs.md`、`docs/PROJECT_KNOWLEDGE.md`。

### 修复

- **OpenSandbox 创建熔断冷却结束后自动唤醒调度器（#1883）**：在 `apps/scheduler/src/opensandbox-create-circuit.ts` 新增 `openSandboxCreateCircuitRetryDelayMs()`，在 `schedule-wake.ts` 新增独立冷却唤醒定时器 `noteCreateCircuitCooldownWake(delayMs)`（支持合并重复拒绝、更早截止时间覆盖与停机解绑清理），并在 `dispatcher.ts` 事务前熔断门禁、事务内二次熔断及创建失败触发熔断三处接线，避免事件驱动模式下冷却结束且无新作业事件时待执行作业滞留。
- **允许终态升级日志在更新 Compose 文件后正常归档（#1882）**：在 `deploy/platform-upgrade-maintenance-host.mjs` 新增 `sameCompletedDeploymentBinding`，归档已完结的 `complete` / `rollback_resumed` 日志前仅比对不可变部署身份（`root`、`projectName`、`postgresStorageHash`、`dockerIdentity`），避免先更新目标版本 Compose 文件后误报 `completed deployment binding mismatch`；提取只读校验函数 `waitSource`、`verifyResumedSource` 与 `verifyRollbackResumed`（归档 `rollback_resumed` 不再触发 `compose up`），并提前 `secrets(state)` 校验；在途恢复与 `resume-rollback` 仍保留完整 binding 字节一致校验。

### 性能

- **Scheduler 和 Web 双架构共用编译产物并去掉重复 GHA 缓存（#1879）**：`deploy/Dockerfile.scheduler` 与 `deploy/Dockerfile.web` 在构建机一次编译双架构共享产物（目标镜像仍各自执行依赖安装、原生二进制构建与运行验证）；`.github/workflows/release.yml` 对 Scheduler 与 Web 保留按镜像区分的 registry 完整缓存并关闭重复的 GHA 缓存读写；同步补齐 `image-build-fingerprint.mjs`、`check-control-plane-platforms.mjs`、`ci-routing.test.mjs` 与 `docs/RELEASE_RUNTIME_IMAGES.md`。

### 升级注意事项

- **数据库基线由 `v0.10.4`（Schema `105`）升级至 `v0.10.5`（Schema `106`，2026-12-27 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本版本无新增表或列 DDL，仅更新 7 个全局内置角色（`explore`、`analyze`、`review`、`test`、`code`、`audit`、`hub_reason`）提示词种子；受控重建回填路径（`schema-rebuild.ts`）会按新种子刷新 `project_id IS NULL` 的全局内置角色 `instructions_markdown`（项目级覆盖与历史冻结 Job 快照保持不变；如生产曾直接手工修改全局内置角色提示词，升级前必须先导出备份；内置基线与用户自定义覆盖分层及 UI Diff 对比已登记在 `#1888`）。非空旧库无启动期自动增量迁移，升级前必须先备份并验证可还原，先执行 `pnpm db:rebuild -- --plan` 核对计划，再经受控维护升级路径重建。
- **工程验证范围、未实测边界与开放 Issue 声明**：`#1885`（最终 head `7109acd1d`、`ci-summary` 及全部适用检查已通过）、`#1883`、`#1882`、`#1879` 均已在 GitHub Actions 隔离 Linux 工程门禁通过（`0096b4371` 为 `v0.10.4` 发布后清单回写提交）。**真实模型与在线沙箱下的 `required_skills` 拉取收益、底线原则线上行为收益、OpenSandbox 创建熔断自动唤醒生产实测、`#1879` 实际发布耗时节约与已有非空生产库自定义全局角色保全回滚演练均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1888`、`#1849` 与 `#1693`。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.10.4] - 2026-12-26

### 新增

- **混合 Skill 路由、多词检索与非阻塞过程审计（#1873 / #1875）**：新增 `apps/scheduler/src/domains/project-knowledge/skill-router.ts`（受检 ASCII kebab-case `slug` 白名单、1024 UTF-16 整 slug 截断、YAML 1.2 plain scalar 安全描述），统一覆盖所有非 `trial` 授权 Job（保持项目 Memory 隔离、`PROJECT_KNOWLEDGE_GOVERNANCE_HASH` 不变与零沙箱预物化）；`search_skills` 与 `list_available_skills` 接入跨 `selector` / `name` / `module_id` / `plugin` / `description` 的中英文多词排序与动态下一步 `note`（先读描述再拉取、0 命中禁猜 selector），并在检索与拉取路径尽力写入无原始查询词/正文的 `#1850` 过程审计（写入失败仅告警，不阻塞业务调用）。

### 变更

- **精炼 10 个内置角色提示词并补齐平台知识工具发现说明（#1876，Schema 105）**：按简化技术中文（`ste-zh`）与去机器味规范精炼 `database/schema.sql` 中 10 个全局内置角色长期提示词，并补齐 `agent-harness/test-roles-api.py` 所需的 5 项字面契约锚点（最终总字符数 16,329，较精炼前 22,984 下降 29.0%）；同步递增 `SCHEMA_VERSION` 与 `schema_meta` 至 `105`（`apps/scheduler/src/schema-version.ts`，2026-12-26 核对）；在 `apps/scheduler/src/platform-tools.ts` 的 `platformToolGuide` 补齐 `search_project_knowledge` / `read_project_knowledge` / `record_knowledge_feedback` 用途、参数边界与 Zod 校验示例；同步在 `AGENTS.md`、`.agents/skills/architecture-doc-sync/SKILL.md` 与 `docs/architecture/11-engineering-specs.md` 沉淀后续特性变更复审内置角色提示词的治理规范。
- **精简仓库 4 项 Skill 并递增官方 Skill 发行目录至 `v6`（#1878）**：重构 `skills/deepsonar-management/SKILL.md`（下沉命令速查至 `references/cli-cheatsheet.md`，修正 `maxGlobalJobs`/`maxJobsPerProject` 默认 `null` 口径并移除失效相对路径）、优化 `skills/deepsonar-hub-orchestration`（拆分 `delta` 长句、补齐 `request_human` `subject`/`guidance` 约束，递增官方目录至 `v6` 并同步 `agent-harness/official-skill-catalog.json`、`official-catalog-release.ts` `BUNDLED_SHA256` 与目录回归测试）、精简 `skills/deepsonar-rea-cli`（下沉归档片段至 `references/archive-snippet.md` 并同步 `agent-harness/reverse-runtime.json` `skill.content_hash`）及更新 `.agents/skills/kubai-icons/SKILL.md`。
- **均衡 CI 数据库测试分片并消除控制面镜像重复构建（#1874）**：将项目知识集成测试移入 `gate-db-domain` 均衡分片耗时；复用 `amd64` 冒烟构建核验 Scheduler 版本并按 PR 编号取消同 PR 过期控制面镜像检查。
- **同步 `v0.10.4` 发版前文档保鲜**：替代因 `kali-minimal` 多架构标签聚合超时而未产出正式 Release 的不可变标签 `v0.10.3`，更新 `CHANGELOG.md`、`DESIGN.md`、`docs/README.md` 与 `docs/architecture/README.md`（保持根 `package.json` 版本号 `0.1.11` 不变）。

### 修复

- **复用 Kali 双架构索引并限制跨仓库复制耗时（#1877）**：在 `.github/workflows/release.yml` 去掉 `kali-minimal` 双架构发布的重复 GHA 缓存导出，先将新索引写入 GHCR 发布专用缓存并核对摘要后再按同一摘要同步 ACR 与 Docker Hub；为镜像合并与打标签设置 35 分钟上限、外部复制 28 分钟截止与单通道 25 分钟上限，超时后回读远端标签确认完整再继续；修复 `maybe-skip-runtime-version-tags.sh` 区分清单读取异常与无匹配记录，并补齐 `check-runtime-image-consistency.mjs`、`test-release-stages.mjs` 与 `docs/RELEASE_RUNTIME_IMAGES.md`（实际发布耗时节约待真实发版验证）。

### 升级注意事项

- **数据库基线由 `v0.10.3`（Schema `104`）/ 最近正式 Release `v0.10.2`（Schema `103`）升级至 `v0.10.4`（Schema `105`，2026-12-26 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本版本无新增表或列 DDL，仅更新 10 个全局内置角色提示词种子；受控重建回填路径（`schema-rebuild.ts`）会按新种子刷新 `project_id IS NULL` 的全局内置角色 `instructions_markdown`（项目级覆盖与历史冻结 Job 快照保持不变；如生产曾直接手工修改全局内置角色提示词，升级前必须先导出备份）。非空旧库无启动期自动增量迁移，升级前必须先备份并验证可还原，先执行 `pnpm db:rebuild -- --plan` 核对计划，再经受控维护升级路径重建。
- **官方 Skill 发行目录升至 `v6`（#1878）**：随包引导目录 `agent-harness/official-skill-catalog.json` 升至版本 `6`，既有管理员停用状态、项目显式白名单与旧 Job 冻结快照保持不变。
- **`v0.10.3` 标签状态、未实测边界与开放 Issue 声明**：不可变标签 `v0.10.3`（`bb41e3324`）触发的 `release.yml` Run `51936130772` 在 `kali-minimal` 作业（`160576416672`）`Create multi-arch tags` 步骤因 `imagetools create` 连续 4 次超时取消而失败，未产出正式 GitHub Release（`v0.10.4` 之前最新正式 Release 为 `v0.10.2`，从 `v0.10.2` 升级的管理员须一并参阅下方 `[0.10.3]` 章节；对应发布链路故障已由 `#1877` 纳入本版修复）。`#1874`、`#1875`、`#1876`、`#1877`、`#1878` 均在各自最终 head SHA 通过 GitHub Actions 隔离 Linux 工程门禁。**生产宿主机部署、真实模型与在线沙箱下的混合 Skill 路由命中/Token 节省收益、内置角色提示词线上行为收益、已有非空生产库自定义全局角色保全回滚演练、`#1877` 真实发布耗时节约及 `[0.10.3]` 所列未实测项均未实测，保持 `unknown`**。仓库当前开放 Issue：`#1849` 与 `#1693`（`#1873` 已随 `#1875` 关闭）。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.10.3] - 2026-12-26

### 新增

- **项目共享资产默认开启 90 天可恢复归档并简化保留策略文案（#1847，Schema 104）**。
  - 更新 `database/schema.sql` 与 `apps/scheduler/src/schema-version.ts`（`SCHEMA_VERSION = 104`，2026-12-26 核对），项目共享资产保留策略默认开启 90 天可恢复归档（保护活跃作业/引用/附件且不物理删 Blob），同步精简 Web 管理界面保留策略冗长说明。
- **项目与全局知识目录默认按 Agent 有用倒序排序（#1848）**。
  - 将 `GET /knowledge` 与 `GET /projects/:id/knowledge` 默认排序调整为 `sort=helpful`、`order=desc`（同分按 `updated_at DESC, id DESC`），前端列表请求显式透传 `sort`/`order` 防混版漂移，并同步 `docs/PROJECT_KNOWLEDGE.md`、`docs/architecture/09-interface-specs.md`、`skills/deepsonar-management/references/api.md` 与浏览器回归测试。
- **完成 `#1849` 内核证据准入、零大模型验证、Skill 渐进披露与 Vulnology CAS 隔离系列能力（仓库内实现 PR）**：
  - **确定性 PoC 验证器接入调度器执行主循环（#1862）**：新增 `apps/scheduler/src/verify-deterministic.ts` 并接入 `dispatcher.ts` 执行主循环；对 `replay_forbidden_effect_unknown`、`replay_policy_never`、`target_scope_out_of_bounds`、`authorization_not_verified` 等拒绝/越权/不可重放错误返回 `status: "blocked"`（在 `provision` 前终止为 `DETERMINISTIC_VERIFY_BLOCKED`），严禁回退 LLM 沙箱。
  - **独立验证触发三分法与硬依赖三层状态边界（#1860）**：区分独立验证触发路径并收敛硬依赖三层状态判定，补齐 `src/verify-independent-trigger.test.ts` 与 `target-authorization.integration.test.ts` 回归。
  - **DeepSonar-Vulnology 支持 `platform_verifier` 真证据派生与 CAS Blob 摘要权威锚定（#1863）**：`VulnologyEvidenceRequest` 支持 `cas://sha256/<64hex>`（严格拒绝路径穿越），追加限定 `platform_verifier` 实测摘要的权威清单校验，伪造角色/同源 `originJobId`/未冻结摘要均 fail closed，缺权威清单时落 `deduction_only`，补齐 `src/vulnology-cas-anchor.test.ts`。
  - **升级内嵌 Lean `4.37.1` 与 Vulnology 内核并接入 `cas_blob` / `--blob-dir`（#1865）**：更新内嵌证明内核、`smoke-vulnology-serve.mjs` 与相关调度器配置/测试。
  - **补齐 `#1849` / `#1854` / `#1861` / `#1865` 隔离、报告披露与回放门禁（#1870）**：修复主线既有 `VulnologySourceBinding.path` 类型错误；补齐 `cas_blob` 隔离校验、报告共享资产缺失横幅、`dashboard-finding-slice` 指标与聚类、知识反馈文档及 `finding-admission-replay-1849.test.ts`（注：`packages/runtime-sandbox/src/pi-shell-output-spill.test.ts` 中新增真实文件系统用例调用的是测试侧 `rm`，**未**执行产品正常退出清理命令路径，请勿过度宣称为产品清理验收）。
  - **收紧三类安全 profile 准入门禁并停止 CVSS 覆盖显式定级（#1857）**：`emit_finding` 严格覆盖 `security.vulnerability` / `security.misconfig` / `security.secret` 的实证引用与影响门禁，显式 `severity` 不再被 CVSS 覆盖。
  - **发现详情常显形式化验证未执行与关闭状态（#1858）**：`FindingVulnologyPanel` 始终可见并明确区分未执行与已关闭状态，避免用户误判为已通过。
  - **压缩 `capabilities` compact 视图并新增 Pi Shell 大输出落盘截断（#1861）**：在 `packages/runtime-sandbox/src/pi-shell-output-spill.ts` 落盘前对敏感环境变量值、Bearer/URL userinfo/KV 密钥进行脱敏（目录 `0o700`、文件 `0o600`），仅当前沙箱会话临时目录且在正常结束时尝试清理（单测覆盖脱敏与清理命令文本；`#1870` 新增真实文件用例系测试侧 `rm`，产品正常退出清理、异常退出及快照残留仍待实测）。
  - **项目级只读共享覆盖面视图与跨画布去重提示（#1864）**：新增 `GET /projects/:id/coverage` 与 `list_coverage_frontier` `scope: "project"`（含 `dedupe_hints`），严格通过 `isBlindCoverageScope` 禁止独立盲审作用域读取跨画布覆盖面，错误消息包含字段路径且同步管理手册 `skills/deepsonar-management/references/api.md` 与 `docs/architecture/09-interface-specs.md`。
  - **首轮提示补报冻结外部 Skill 整数计数与发现指针（#1855）**：在 `apps/scheduler/src/job-skill-catalog.ts` 新增 `countFrozenJobSkillCatalog`，首轮提示仅注入整数计数与按需发现指针，不展开全量目录。
- **未收尾任务只读中断诊断、详情直达与成功无报告提示（#1822 / #1859 / #1867）**：
  - `#1859` 在任务卡片原位说明最后结束的运行并区分最后创建的运行；`#1867` 新增只读契约 `UnfinishedTaskDiagnostic`（`read_only: true`、`authorizes_retry: false`，仅列表与详情接口返回，对外返回前剔除内部计算输入 `waiting_human_count` 与 `has_unsettled_effect`），覆盖无活动运行、归档未结清风险、仅含待核实网关用量等边界并同步 `docs/architecture/09-interface-specs.md` 与前端组件回归。
- **业务 Skill 加载只读观测统计与观察组分子收口（#1850 / #1869 / #1871）**：
  - `#1869` 新增 `GET /projects/:id/skill-observability`（需 `projects:read` 与严格项目 scope）与只读观测面板；`#1871` 将观察组占比分子严格限定为交集 `observed_group_pulled_jobs`（保留全项目总数 `business_skill_pulled_jobs`），并在前端新增 `resolveCohortStats()` fail-closed 校验（缺字段/非安全非负整数/越界时显示「未知」并隐藏组内外拆分），同步 `docs/architecture/09-interface-specs.md` 与 `docs/PROJECT_KNOWLEDGE.md`。

### 变更

- **将 Pi Coding Agent 升级至 `1.12.0` 并对齐请求头覆盖优先级（#1851）**：同步更新运行时包锁文件、离线工具手册目录与 SDK 回归测试。
- **同步 `v0.10.2` 随附运行镜像清单与平台镜像摘要（#1845）**：更新 `deploy/runtime-image-registry.json` 与 `deploy/.env.example`。
- **同步 `v0.10.3` 发版前文档保鲜**：替代已取消/删除的失败标签 `v0.11.0`（未发布正式 Release，准备 PR `#1866`），更新 `CHANGELOG.md`、`DESIGN.md`、`docs/README.md`、`docs/architecture/README.md`、`docs/architecture/01-system-specification.md` 与 `docs/architecture/09-interface-specs.md`（保持根 `package.json` 版本号 `0.1.11` 不变）。

### 修复

- **对齐模型瞬时重试冻结预算并阻止耗尽后无效重试（#1846 / #1868）**：将 `GATEWAY_MODEL_RECOVERY_LIMIT` 提至 99 并对齐 `resolveDefaultGatewayModelRetries` / `resolveSandboxModelRetryMaxAttempts` 冻结值；为 7 类 `gateway_recovery_*` 拒绝码提供清晰非敏感中文 403 说明；`/gateway/_settlement/:id` 在 `main` 恢复预算耗尽/缺失时返回 `recovery_budget_exhausted`（不波及 `observational_memory`）。
- **升级备份、校验与恢复全链路改为流式读写以解除大库上限（#1852）**：消除大库升级路径的全量内存缓冲瓶颈。
- **Skill 源启动同步跳过已完成源并收敛非限流重试（#1853）**：减少启动期对已完成源的冗余拉取与非限流失败重试风暴。
- **报告共享资产按 ADR-0033 分层配额装入并保留必需输入（#1854 / #1870）**：修复报告生成时共享资产装入配额挤掉必需输入的问题；`#1870` 补充报告缺失资产横幅提示，最终渲染报告页与生产验证仍待实测（`unknown`）。
- **目标自动补位摘要仅输出已确认且按簇去重的发现并补齐分态计数（#1856）**：避免未确认或重复簇发现污染 `goal_dispatcher` 摘要判断。

### 升级注意事项

- **数据库基线由 `v0.10.2`（Schema `103`）升级至 `v0.10.3`（Schema `104`，2026-12-26 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本版本因 `#1847` 将项目共享资产保留策略默认为 90 天可恢复归档而递增 `SCHEMA_VERSION` 至 `104`；非空旧库无启动期自动增量迁移，升级前必须先备份并验证可恢复，先执行 `pnpm db:rebuild -- --plan` 核对计划，再经受控维护升级路径重建。
- **未实测边界与开放 Issue 声明**：`#1845`、`#1847`、`#1848`、`#1851`–`#1865`、`#1867`–`#1871`（及失败标签准备 PR `#1866`）在各自最终 head SHA 通过 GitHub Actions 隔离 Linux 工程门禁（含契约、运行时、真实 PostgreSQL 集成、镜像与文件体积等适用检查）；本发版准备 PR 须全绿后方可打 `v0.10.3` 标签。原 `v0.11.0` 标签因 `release.yml` Run `51909142937` 的 `openharmony-audit` 登录阿里云 ACR 失败已按故障恢复手册取消并删除远端/本地标签，未发布正式 Release（既有镜像未删除）。**生产宿主机部署、真实模型与在线沙箱下的漏洞发现/收敛率、误报拦截率、Token 节省幅度、在线确定性重放延迟、CAS 卷运行期回收、`#1865` 真实 CAS 隔离、`#1854` 最终报告页、`#1861` 产品正常退出清理命令路径、`#1822`/`#1850` 真实浏览器明暗/窄宽屏/`prefers-reduced-motion` 与生产历史数据核验、`#1846` 真实上游历史 503/403 对账及真实大库流式升级均未实测，保持 `unknown`**。`#1849` 关联的 P2-3 外部独立技能仓库不在本仓提交范围内。对应 Issue `#1846`、`#1822`、`#1850` 已关闭（`COMPLETED`）；仓库当前仍保留开放 Issue：`#1849` 与 `#1693`。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.10.2] - 2026-12-25

### 新增

- **项目目标轮次人工补充回复、立即重评与运行详情目标回复框（#1839，Schema 103）**。
  - 在 `database/schema.sql` 与 `apps/scheduler/src/schema-version.ts` 将 `SCHEMA_VERSION` 递增至 `103`（2026-12-25 核对），新增 `project_goal_messages` 表与按轮次、项目时间倒序双索引，并更新 `goal_dispatcher` 种子指令以消费本轮 `goal_messages` 并在 `enter_idle_sleep.reason_detail` 写清缺失输入。
  - 新增 `POST /projects/:id/goal-autopilot/messages`（`tasks:write` 权限与审计记录，同步 OpenAPI 与路由清单）：在行锁事务内执行 `message_id` 幂等重放与 `goal_round_id` 轮次校验；将最新回复纳入状态指纹与只读 `project_summary.goal_messages` 注入；休眠态通过 `human_replied` 绕过冷却窗口立即重评（冷却常量见 `apps/scheduler/src/domains/project-goal-autopilot/slot-model.ts`），暂停态仅保存不擅自恢复，已达成或已归档状态拒绝。
  - 前端项目目标条（`ProjectGoalBar` / `ProjectGoalBarPanels`）与无画布 `goal_dispatcher` 运行详情（`JobDetailPanel` / `InlineJobMessageComposer`）接入内联回复、立即重评、草稿防轮询清空与同 `message_id` 失败重试，补齐契约、集成与 DOM 回归测试。
- **按时间窗和任务追踪未确认模型用量，区分期前记录与已确认零用量（#1825 / #1830）**。
  - 扩展 `apps/scheduler/src/domains/dashboard/usage.ts`、`apps/scheduler/src/openapi.ts` 与 `apps/web/src/UsageLedgerBoard.tsx`，区分期前未确认记录与已确认零用量，支持按授权任务定位，并补齐撤权与异步竞态 JSDOM 回归及架构文档同步。

### 变更

- **同步 `v0.10.1` 随附的运行镜像清单与平台镜像摘要（#1840）**：更新 `deploy/runtime-image-registry.json` 与 `deploy/.env.example`。
- **新增「从任务原文到可验收的任务契约」前沿架构提案（#1808）**：新增 `docs/INTENT_CONTRACT_FRONTIER_PROPOSAL.md`（待架构评审提案，未实现）并在 `docs/README.md` 登记。
- **补齐任务列表、工作台与报告展示的独立 Web 样本回归（#1824 / #1831）**：扩展 `overview.integration.test.ts` 与 `task-overview.dom.test.tsx`，同步 `docs/TASK_OUTCOME_REPORT.md`。
- **同步 `v0.10.2` 发版前文档保鲜**：更新 `CHANGELOG.md`、`docs/README.md`、`docs/OPENSANDBOX_1_2_UPGRADE.md`、`docs/architecture/README.md` 与 `docs/architecture/07-deployment-view.md`。

### 修复

- **修复升级预拉缺失的 OpenSandbox Server/`execd`/Egress 镜像、SDK 创建超时文案与晚到孤儿沙箱自动采纳清理（#1838 / #1841）**。
  - `deploy/platform-upgrade-maintenance-host.mjs` 在停领前对 Server、`execd` 与 Egress 全部三类受管镜像检查本机缓存并补齐缺失预拉。
  - `packages/runtime-sandbox/src/opensandbox-sdk-client.ts` 与 `opensandbox.ts` 区分真实创建超时、客户端中止与远端错误。
  - `apps/scheduler/src/provision-adoption.ts`、`resource-cleanup.ts` 与 `domains/worker-nodes/multiplex-client.ts` 自动发现、先记租约（`recordAdoptedLease` 返回 `false` 或抛错时 fail closed 为 `unconfirmed`）并清理晚到孤儿沙箱，附真实 PG 集成测试 `provision-failure-evidence.integration.test.ts`。
- **修复 OpenSandbox `put_archive` 归档尾部多余补零并改为进程内启动以兼容 Podman 4.9.4（#1833 / #1843）**。
  - `deploy/opensandbox/ipv6_support.py` 改为进程内启动并安装归档尾部多余全零块裁剪垫片，补齐 `ipv6_support.test.py` 与 `ipv6-pinned.test.py` 回归。
- **优化 `GET /jobs` 大 JSONB 查询并将态势轮询改为非重叠串行调度（#1836 / #1837）**。
  - `GET /jobs` 改用 `WITH page_jobs AS MATERIALIZED` 与 `jsonb_to_record` 延迟解析必要列；新增 `apps/web/src/polling.ts` 非重叠串行轮询器（`stop()` 拦截已排队微任务）；`DashboardPage.tsx` 改用 `Promise.allSettled` 等待并发请求全部落定，并在 401/403 鉴权失效时立即清空陈旧视图、停止轮询并丢弃迟到响应，附 DOM 回归测试。
- **修复人工断点扫描阻断诊断区分与窄屏长诊断码换行（#1826 / #1827）**：`rerun.ts` 区分六类断点扫描诊断并仅说明阻断原因与人工核对条件；`HumanContinuationReply.tsx` 允许长诊断码换行消除窄屏横向滚动。
- **修复 Finding 交接摘要定位保留、来源与验证状态区分及焦点恢复（#1820 / #1823）**：`finding-handoff.ts`、`FindingDetailPanel.tsx` 与 `FindingHandoffCopy.tsx` 保留代码定位空格/行号、分离已确认结论/待确认建议/备注，收起手动复制区后恢复焦点并拦截迟到剪贴板拒绝。
- **修复任务状态区分异常中断与未收尾，统一画布、列表与仪表盘口径（#1821 / #1828）**。
- **在运行详情说明停止原因与处理条件并隔离事件原文（#1822 部分交付 / #1829）**：`JobRecoverySummary.tsx` 与 `JobDetailPanel.tsx` 展示结构化停止说明并隔离原始事件文本，`#1822` 其余跨重启单次派发与完整预算耗尽恢复范围保持开放。

### 升级注意事项

- **数据库基线由 `v0.10.1`（Schema `102`）升级至 `v0.10.2`（Schema `103`，2026-12-25 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本版本新增 `project_goal_messages` 表及双索引（`#1839`）；非空旧库无启动期自动增量迁移，升级前必须先备份并验证可恢复，先执行 `pnpm db:rebuild -- --plan` 核对计划，再经受控维护升级路径重建。
- **宿主机 `deploy/opensandbox/ipv6_support.py` 脚本变更生效前提（`#1843`）**：该文件经宿主机只读挂载于容器启动时加载；若升级时 Server/`execd`/Egress 摘要均未变更，维护升级控制器不会重启仍在运行的 `opensandbox` 容器，需生效 `#1843` 修复的宿主机须在无活动沙箱的维护窗口显式重建 `opensandbox` 容器。
- **未实测边界与开放 Issue 声明**：12 项主线改动（`#1808`、`#1823`、`#1827`、`#1828`、`#1829`、`#1830`、`#1831`、`#1837`、`#1839`、`#1840`、`#1841`、`#1843`）在各自 PR 最终 head SHA 通过 GitHub Actions 隔离 Linux 工程门禁；本发版文档 PR 须全绿后打 `v0.10.2` tag。生产宿主机部署、真实 Podman 4.9.4 live 复测（`#1843`）、生产大库 `GET /jobs` 延迟复测（`#1837`）、真实模型与在线 OpenSandbox 沙箱下的目标自动补位/晚到孤儿沙箱实机验收（`#1839` / `#1841`）均未执行，保持 `unknown`。仓库其余 2 项开放 Issue 按原范围保留：`#1822` 与 `#1693`。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.10.1] - 2026-12-25

`v0.10.0` 标签（`7e643db7a`）在 `release` 流水线 `prepare-release` 阶段（Run `#51765538730`）因 `deepsonar-kali-minimal` 随包工具清单存在 `"bundled"` 版本占位符冲突而失败，未创建 GitHub Release；`v0.10.1` 替代未发布的 `v0.10.0` 标签并接续 `v0.9.1` 发布，包含原 `v0.10.0` 全部改动（`#1811`、`#1812`、`#1813`、`#1814`、`#1815`、`#1816`、`#1817`、`#1818`、`#1819`、`#1832`）及 `#1834` 修复。

### 变更

- **完整承接 `v0.10.0`（未发布标签）相对 `v0.9.1` 的全部功能与修复**：涵盖 DeepSonar-Vulnology 默认自动组装、分级 fail-open、事务外预评估与管理员只读复核备注（`#1809` / `#1816`）；域无关托管确定性复现验证原语、`emit_finding` 实证影响/证据质量门禁与中/低危 `platform_verifier` 确认快车道（`#1818`）；共享资产按版本使用账本与默认关闭的可恢复保留策略（`#1807` / `#1814`，Schema `102`）；共享资产审计证据识别规则、有界头部采样、业务标签精确筛选与管理员全局重算（`#1806` / `#1813`）；沙箱受治理控制面 CLI `deepsonar-ctl`、`goal_dispatcher` 同错连续熔断、默认开启无凭据纯净预热沙箱池、Pi 单命令截止保护与 Hub 跨轮自动续接安全硬门（`#1819`）；共享资产版本绑定写放大消减与快照删除保护（`#1817`）；官方目录 `versions[].tools` 入库与零进程本地探测（`#1815`）；态势仪表盘发现结构标签、配色与点击筛选修复（`#1805` / `#1812`）；以及 `v0.9.1` 运行镜像清单与平台镜像摘要同步（`#1811`）。逐项明细见 [CHANGELOG.md 中的 0.10.0 章节](https://github.com/SummerSec/DeepSonar/blob/v0.10.1/CHANGELOG.md#0100---2026-12-25)，自 `v0.9.1` 起的完整变更对比见 [v0.9.1...v0.10.1](https://github.com/SummerSec/DeepSonar/compare/v0.9.1...v0.10.1)。
- **同步 `v0.10.1` 发版前文档保鲜**：更新 `CHANGELOG.md`、`docs/README.md` 与 `docs/PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md`，明确标注 `v0.10.0` 未完成发布并由 `v0.10.1` 接续发布。

### 修复

- **修复 `deepsonar-kali-minimal` 随包工具清单占位版本冲突并加固未变摘要校验（#1834）**。
  - 将 `deploy/runtime-image-registry.json` 中 `deepsonar-kali-minimal`（`0.8.12`，摘要 `sha256:33f8a0e3f3482b20cc8d4e85e860ad73cb86f2267401abab26eb5981ff4df01e`）的 23 项 `dpkg` apt 包 `version` 字段由 `#1815` 遗留的 `"bundled"` 占位符对齐为镜像实测 `dpkg-query` 真实版本号，与镜像内 `/opt/deepsonar/tool-manifest.json` 及其 `tools_manifest_sha256: f4039e693e1f83d95ccbde0856422e801e8754c52150b22bc29a3b44ca03895f` 保持一致；其余 10 项固定版本工具及其他 10 个官方镜像条目均保持不变。
  - 在 `agent-harness/generate-runtime-image-registry.mjs` 的 `versionsForUnchangedDigest` 中补齐 `tools_manifest_sha256` 同摘要冲突 fail-closed 校验与缺省回填逻辑（与 `manual` / `tools` 治理语义保持一致）。
  - 补齐 2 项回归测试：`apps/scheduler/src/runtime-image-tools.test.ts`（校验 `agent-harness/kali-minimal-runtime.json` 全部 `version === "dpkg"` 的 apt 包在发布清单内均存在且声明非占位真实版本号）与 `agent-harness/test-runtime-registry-generator.mjs`（覆盖未变摘要下 `tools` 与 `tools_manifest_sha256` 的缺省回填、同值复用及冲突 fail-closed 拒绝）。

### 升级注意事项

- **数据库基线由 `v0.9.1`（Schema `101`）升级至 `v0.10.1`（Schema `102`，2026-12-25 核对，常量见 `apps/scheduler/src/schema-version.ts`）**：本版本新增 `shared_asset_usages` 表及索引并在 `shared_asset_project_policies` 扩展默认关闭保留期列（`#1814`）。非空旧库无启动期自动增量迁移，升级前**必须先备份并验证可恢复**，先执行 `pnpm db:rebuild -- --plan` 核对计划，再通过受控维护升级路径重建数据库；既有项目策略自动回填 `retention_enabled=false`，不会自动归档或物理删除任何资产与 Blob。
- **默认行为变更（#1819 / #1816）**：
  - 无凭据纯净预热沙箱池默认启用（`DEEPSONAR_SANDBOX_WARM_POOL_SIZE=2`，2026-12-25 核对，配置见 `apps/scheduler/src/config.ts`）；宿主机内存受限或需要关闭时，可在 `.env` 显式设为 `0`。
  - `DEEPSONAR_VULNOLOGY_AUTO_REQUEST=true` 默认启用、全局仍维持观察兼容模式 `DEEPSONAR_VULNOLOGY_ENFORCE=false`（均于 2026-12-25 核对，配置见 `apps/scheduler/src/config.ts`）；需对高价值 profile 灰度硬门时配置 `DEEPSONAR_VULNOLOGY_ENFORCE_PROFILES`。
- **不向后兼容与严格契约边界（#1818 / #1816 / #1813）**：
  - `emit_finding` 对 `security.vulnerability` 候选开始强制可定位实证引用与 `observed_impact` 实证影响门禁（缺少实证引用或仅提交 `potential_impact` 返回 `model_correctable` `RepairFeedback` 同会话修正，不中止 Job）。
  - `POST /findings/:id/vulnology/override` 严格限定 `admin` 权限且必填 `reason` 与 `subject_revision`，仅作内部可审计复核备注，不解除 `blocking` 或绕过自动门禁。
  - `POST /platform/shared-assets/reclassify` 仅向具备 `assets:manage` 的平台管理员开放（不开放项目级全局重算入口）。
- **分阶段原语与未实测边界（诚实声明）**：`#1818` 托管确定性复现验证器本期交付域无关契约、四类预言机评估、宿主编排原语（`ManagedDeterministicExecutor`）及 `evaluateConfirmGate` 中/低危 `platform_verifier` 快车道与 `emit_finding` 实证门禁，**在线 OpenSandbox 自动重放执行调度器接线待后续切片落地**；CAS 卷运行期 `casManager` 默认实例化与定时 GC 待后续接入，`STRONG_RELATIONS_PUBLISHED=false` 保持不变。本版合入主线的核心改动（`#1811`–`#1819`、`#1832` 与 `#1834`）在各自 PR 最终 head SHA 均通过 GitHub Actions 隔离 Linux 工程门禁（各 PR 的自动检查与评审意见记录详见对应 PR）；`#1814` 与 `#1817` 的快照保护及归档恢复回归仅基于隔离合成样本，不代表生产历史附件、真实对象存储或非空库升级恢复验收；`#1818` 的独立证据审核边界不因合入或 CI 通过而替代；发版前文档保鲜 PR 须在最终 head SHA 全绿后方可打 `v0.10.1` 标签发布。**生产宿主机部署、预热池真实冷/热启动延迟、生产高并发真实数据库压测、生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 及真实 LLM 模型的漏洞收敛率/误报拦截/Token 节省收益均未实测，保持 `unknown`**。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.10.0] - 2026-12-25

> 说明：标签 `v0.10.0`（`7e643db7a`）在 `release` 流水线 `prepare-release` 阶段（Run `#51765538730`）失败且未创建 GitHub Release，由 `v0.10.1` 替代。

### 新增

- **DeepSonar-Vulnology 默认自动组装、分级 fail-open、事务外预评估与管理员复核备注（#1809 / #1816）**。
  - 在 `apps/scheduler/src/config.ts` 新增 `DEEPSONAR_VULNOLOGY_AUTO_REQUEST`（默认 `true`，2026-12-25 核对）、`DEEPSONAR_VULNOLOGY_ENFORCE_PROFILES`（按 profile 白名单渐进切硬门）与 `DEEPSONAR_VULNOLOGY_MAX_PENDING`（默认 `16`、上限 `256`，2026-12-25 核对）；无显式请求且开启 `autoRequest` 时，宿主仅从已采纳独立 Fact 的完整结构化机理字段组装受支持 `CWE-*` 规则或 `finding.gate` 策略快照，不支持或字段不全落 `not_applicable`，绝不从 maker 文本猜测补全。
  - 实现分级 fail-open（`unavailable` / `not_applicable` / `deduction_only` 与未强制要求的 `skipped_no_request` 永不阻断，仅完整性/来源绑定冲突或锚定可信前提下的 `rejected`/`safe` 置 `would_block=true`）；通过 `apps/scheduler/src/verify-vulnology-orchestration.ts` 将 Lean 4 IPC 与权威摘要查询移至 DB 事务外预评估或观察期事务外异步补齐，并在 `vulnology-client.ts` 接入队列背压与超时降级。
  - 新增 `POST /findings/:id/vulnology/override`（仅限 `admin` 权限，普通 `findings:write` 返 `403`；请求体复用严格契约 `VulnologyOverrideBody`，必填 `reason` 与 `subject_revision`，失配返 `409`），同事务写不可变审计 `finding.vulnology.override`；该操作仅作内部可审计人工复核备注，绝不清除 `blocking` 或绕过自动形式化/完整性门禁，绝不伪造 `formal_verified=true`，不改写历史轮次或 `verify_status`，且导出报告脱敏不披露内部 `actor_id` 或备注正文；同步补齐 `deepsonar_vulnology_would_block_total` / `auto_request_total` / `override_total` 指标与回归单测 `vulnology-auto-failopen.test.ts`。
- **域无关托管确定性复现验证原语与 Finding 实证影响/证据质量门禁（#1818）**。
  - 新增 `packages/shared-types/src/deterministic-poc.ts` 与 `apps/scheduler/src/deterministic-poc-verifier.ts`，复用既有 `canvas_nodes` / `findings` / `finding_verification_rounds`（无 Schema 变更、仅追加新 Fact 不改写历史记录），支持 `exit_code_crash`、`differential_response`、`oast_receipt`、`log_pattern` 四类域无关客观预言机；对恒真弱断言、缺失独立阴性对照组、SHA-256 摘要不符、未通过冻结目标授权核验（`authorization_verified !== true`）、越权镜像/目标及 `effect_pending`/`unknown`/`replay_policy=never` 全部 fail closed 且禁止自动重放。
  - 在 `apps/scheduler/src/finding-impact.ts`、`control-input.ts` 与 `side-effects.ts` 为 `emit_finding` 落地 `security.vulnerability` 可修正实证证据质量门禁：要求至少 1 条可定位实证引用（`evidence_refs` / 关联实证句柄 / `deterministic_poc`），拆分 `observed_impact`（本轮实证影响）与 `potential_impact`（潜在未验证影响，不得单独过门或作为定级依据），可修正拒绝返回 `model_correctable` `RepairFeedback` 同会话闭环而不终止当前 Job。
  - 在 `verify.ts`、`verify-confirm-gate.ts`、`verify-evidence-chain.ts` 与 `verify-evidence-projection.ts` 接入 `job_type === "platform_verifier"` 独立身份校验与 Verify Prompt 白名单投影（剥离非平台伪造声明）；`evaluateConfirmGate` 对高危/严重继续强制独立 `review + test` 双证，对中危/低危具备合格 `platform_verifier` 确定性复现 Fact 时提供免额外 LLM review 快车道收口（绝不豁免 `observed_impact`、`subject_revision`、阴性对照与不可变历史证据完整门）；附对抗单测 `deterministic-poc-verifier.test.ts`。
- **共享资产按版本使用账本与默认关闭的可恢复保留策略（#1807 / #1814，Schema 102）**。
  - 新增 `shared_asset_usages` 表及两项索引（按版本记录交付、报告引用与服务端预览/下载的 `ok` / `denied` / `error` / `unpreviewable` 事实，无记录以 `no_recorded_usage` 呈现，绝不等同于无价值），并在 `shared_asset_project_policies` 扩展默认关闭的可选项目保留期列（`retention_enabled=false`、`retention_days`、`retention_action='archive'`），将 `SCHEMA_VERSION` 由 `101` 递增至 `102`。
  - 新增 `apps/scheduler/src/domains/shared-assets/usage-retention.ts`、`POST /projects/:id/shared-assets/retention/sweep`（默认 `dry_run=true`，未开启保留策略拒绝非干跑返 `409 asset_retention_disabled`）、`POST /shared-assets/:id/restore` 及后台巡检循环（周期见 `apps/scheduler/src/config.ts` `DEEPSONAR_SHARED_ASSET_RETENTION_INTERVAL_SEC`）；保留评估按整项资产全版本聚合，严格保护报告引用、人工消息附件、5 种活跃状态 Job（`pending`/`claimed`/`provisioning`/`running`/`waiting_human`）及近期访问，仅执行可恢复归档，绝不物理删除 CAS Blob。
- **共享资产审计证据类识别规则、有界头部采样与业务标签筛选（#1806 / #1813）**。
  - 扩展 `packages/shared-types/src/asset-classification.ts` 与 `apps/scheduler/src/domains/shared-assets/recognition-rules.ts`，将 `ASSET_RULE_REVISION` 递增至 `11`（2026-12-25 核对，常量见 `recognition.ts`），新增 POSIX TAR/GZIP 归档头、SARIF、结构化 JSON 记录集/测试结果、NDJSON/JSONL、多语句源码（Shebang/JS/TS/Python/C/C++/Go/Rust）与扩展时间戳日志识别；对超出 `ASSET_INSPECTION_MAX_BYTES` 且不超过 `ASSET_HEAD_SAMPLE_MAX_FILE_BYTES`（常量见 `recognition.ts`）的大文件实施有界头部采样并保留 `limit` 语义，修复 UTF-8 采样边界截断与无 shebang Python 注释误判。
  - 三类目录接口新增可选业务标签精确筛选 `label=key=value`（与内容分类严格分离）；新增管理员全局重算入口 `POST /platform/shared-assets/reclassify`（仅限 `assets:manage` 管理员，支持 `{dry_run: true}` 只读统计全局待补算并写 `scope: "global"` 审计，保留人工更正与历史版本）。
- **沙箱受治理控制面 CLI `deepsonar-ctl` 与 `goal_dispatcher` 同错连续熔断（#1819）**。
  - 新增 `packages/runtime-sandbox/src/control-cli.ts` 及行为回归 `control-cli.test.ts`：在非只读且授权控制 API 的真实 Job 启动时自动物化 `/workspace/.deepsonar/bin/deepsonar-ctl` 并前置 `PATH`（只读会话严禁物化），经同一 Job-scoped HTTP Control API 提供 `capabilities` / `schema` / `op` / `receipt` 子命令；仅在进程内经 `readPrivateCredential` 读取 `DEEPSONAR_CONTROL_TOKEN_FILE`，自动附带 UUID `Idempotency-Key` 与 `mark_job_done` 修订头，采用最小化固定错误码并对令牌与常见凭据模式脱敏，对 5xx/超时严禁自动重放 `POST`，不构成第二通道。
  - 新增 `apps/scheduler/src/domains/project-goal-autopilot/circuit-breaker.ts` 并接入终态落库与评估门禁两层：当 `goal_dispatcher` 在同一 `(goal_round_id, goal_revision)` 下因同一不可自动恢复错误连续失败达到阈值（常量见 `GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD`，2026-12-25 核对为 `3`）时自动暂停本轮 autopilot 并输出可行动排查指引与 `deepsonar_goal_autopilot_circuit_trips_total` 指标，人工 `resume`/`recheck` 或修订目标后写入 `circuit_breaker_reset` 边界重置计数。

### 变更

- **默认启用无凭据纯净预热沙箱池与 Pi 单命令截止时间保护（#1819）**。
  - 在 `apps/scheduler/src/config.ts`、`deploy/.env.example`、`deploy/docker-compose.opensandbox.prod.yml` 与 `deploy/docker-compose.real.yml` 将 `DEEPSONAR_SANDBOX_WARM_POOL_SIZE` 默认值由 `0` 提升为 `2`（2026-12-25 核对，范围 `0..8`，设 `0` 可显式关闭）并透传 `DEEPSONAR_SANDBOX_WARM_POOL_IDLE_TTL_SEC`（默认 `300`，2026-12-25 核对），仍受 worker 槽位余量上限与借出即焚零凭据约束。
  - 升级 `packages/runtime-sandbox/src/pi-shell-timeout.ts`：保留字符串型合法短超时，结合 `DEEPSONAR_JOB_DEADLINE_AT` 动态收紧单条 `bash`/`powershell` 超时（预留收口余量与最小下限见 `pi-shell-timeout.ts`），并在超时失败的 `tool_result` 上附加非控制面自愈提示而不干预 Control API `RepairFeedback`。
- **消减共享资产版本绑定表写放大并保持画布历史隔离（#1817）**。
  - 优化 `apps/scheduler/src/domains/shared-assets/job-selection.ts`、`on-demand-delivery.ts` 及全路径作业创建入口：保持作业快照中完整授权候选目录，非消费隔离角色零盲挂普通候选，普通 Worker 按 `DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT`（常量见 `job-selection.ts`）有界预绑定并在按需交付成功后补记；删除路径（`application.ts`）补查作业冻结快照，命中快照引用时只归档以防误删历史资产；新增 `shared-asset-binding.test.ts` 与 `shared-asset-binding.integration.test.ts`，同步验证覆盖前沿明细严格限定于当前画布。
- **同步 `v0.9.1` 随附的运行镜像清单与平台镜像摘要（#1811）**。
- **同步 `v0.10.0` 发版前架构视图、规格、专题与提案保鲜**：更新 `DESIGN.md`、`docs/README.md`、`docs/PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md`、`docs/DELIVERY_AUTOMATION.md`、`docs/AGENT_CLI_RUNTIME_ADAPTERS.md`、`docs/architecture/README.md`、`docs/architecture/01-system-specification.md`、`docs/architecture/08-data-architecture.md`、`docs/architecture/09-interface-specs.md`、`docs/architecture/12-risks-and-tech-debt.md` 与 `docs/architecture/traceability.md`。

### 修复

- **修复运行时镜像工具清单入库、零进程本地探测与按需目录边界（#1815）**。
  - 在 `apps/scheduler/src/runtime-image-tools.ts`、`runtime-image-registry-contract.ts`、`apps/image-admission/src/tool-manifest.ts`、`.github/workflows/release.yml` 与 `agent-harness/generate-runtime-image-registry.mjs` 落地受校验的官方目录 `versions[].tools` 声明，补齐 `deploy/runtime-image-registry.json` 全部官方镜像工具清单并在同步/准入时写入 `runtime_image_versions.tools_json`（空输入不覆盖已有非空清单）。
  - 重构 `apps/scheduler/src/runtime-image-local-inspection.ts` 彻底移除 `docker run`，改用零进程 `docker create --pull=never --entrypoint /` + 有界 `docker cp` 纯 POSIX/ustar/PAX 单常规文件 tar 提取（拒绝软硬链、目录、越界、多文件与超限，`finally` 必执行 `docker rm -f`），统一以严格校验后的规范主体/字节摘要为权威 `tools_manifest_sha256`（篡改/伪造 fail closed），并将 `adopt-local`/`official-digest` 探测告警收口为固定诊断类别；`list_available_runtime_images` 透出规范化 `tools` 且保持目录按需查询，不提前写入模型首轮提示词。
- **修复 Hub 跨轮自动续接触发覆盖、Pi 会话脱敏投影与安全硬门（#1819）**。
  - 修复 `apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts` 与 `packages/runtime-sandbox/src/human-session-import.ts`：覆盖默认 `human_message`（`hub_mode=auto`）及 `verify_failed`、`human_comment`、`hub_finding`、`manual_resume`、`manual_run_hub_now`、`resume_session`（仍排除 `user_task` / `task_start` / `completion_recovery` / `hub_mode=fresh` / `compact_retry`）；新增规范化模型匹配、Pi 会话 CRLF/空行/`reasoning` 剥离与未加引号凭据就地脱敏；新增来源安全硬门（存在 `effect_pending`/`unknown`、已取消/强停、令牌撤权或工具/出网权限收窄时严格阻断），并将无密钥续接观测落入 `runtime_evidence.hub_resume`、`dispatched_prompt` 与 `deepsonar_hub_resume_total` 指标。
- **修复仪表盘发现结构 `verify_status` 与 `severity=unset` 分类标签、配色及点击筛选（#1805 / #1812）**。
  - 统一 `apps/web/src/finding-verification.ts` 中文字典（7 态 `verify_status` 区分「已排除」与「已反驳」、6 态 `severity` 含 `unset`「未分级」、全部后端处置态）与独立语义配色，拆分 `dashboard-finding-slice.ts` 满足 Web 文件行数门禁；修复点击「未分级」切片因键名错配恒为 0 条的缺陷，并在聚合总数超过默认已加载窗口（2026-12-25 核对 `DashboardKeySignals.tsx` 窗口上限 `500` 条）时明确给出已加载窗口命中提示。

### 界面

- **态势仪表盘发现结构与速览抽屉口径统一（#1805 / #1812）**：统一图例、队列与速览抽屉的验证态/严重度/处置态中文文案与独立色块，支持点击筛选与再次点击收回，并补充超默认窗口时的部分/零命中说明。
- **项目数据页接入业务标签筛选、按版本使用统计与可恢复保留策略管理（#1806 / #1807 / #1813 / #1814）**：筛选栏支持精确业务标签（含跨页手动键/值输入）与新增审计证据格式/依据文案；列表与详情抽屉展示使用状态（严格区分「未观察到历史记录」与无价值）、按版本使用明细、受保护原因及折叠式保留策略配置/干跑预览/可恢复归档与恢复操作。
- **Finding 详情 Vulnology 面板新增管理员复核备注入口（#1809 / #1816）**：仅对平台管理员且已知 `subject_revision` 时在 `blocking`/`would_block` 状态下呈现必填原因与二次确认入口，取消确认保留用户输入，并明确标注复核备注不等于 `formal_verified` 且不绕过自动门禁。

### 升级注意事项

- **数据库基线由 Schema 101 升级至 Schema 102（#1814）**：本版本新增 `shared_asset_usages` 表及索引并在 `shared_asset_project_policies` 扩展默认关闭保留期列，`SCHEMA_VERSION` 由 `101` 递增至 `102`（当前值见 `apps/scheduler/src/schema-version.ts`，2026-12-25 核对为 `102`）。非空旧库无启动期自动增量迁移，升级前**必须先备份并验证可恢复**，先执行 `pnpm db:rebuild -- --plan` 核对计划，再通过受控维护升级路径重建数据库；既有项目策略自动回填 `retention_enabled=false`，不会自动归档或物理删除任何资产与 Blob。
- **默认行为变更（#1819 / #1816）**：
  - 无凭据纯净预热沙箱池默认启用（`DEEPSONAR_SANDBOX_WARM_POOL_SIZE=2`，配置见 `apps/scheduler/src/config.ts`，2026-12-25 核对）；宿主机内存受限或需要关闭时，可在 `.env` 显式设为 `0`。
  - `DEEPSONAR_VULNOLOGY_AUTO_REQUEST` 默认启用（`true`，2026-12-25 核对），全局仍维持观察兼容模式（`DEEPSONAR_VULNOLOGY_ENFORCE=false`，2026-12-25 核对）；需对高价值 profile 灰度硬门时配置 `DEEPSONAR_VULNOLOGY_ENFORCE_PROFILES`。
- **不向后兼容与严格契约边界（#1818 / #1816 / #1813）**：
  - `emit_finding` 对 `security.vulnerability` 候选开始强制可定位实证引用与 `observed_impact` 实证影响门禁（缺少实证引用或仅提交 `potential_impact` 返回 `model_correctable` `RepairFeedback` 同会话修正，不中止 Job）。
  - `POST /findings/:id/vulnology/override` 严格限定 `admin` 权限且必填 `reason` 与 `subject_revision`，仅作内部可审计复核备注，不解除 `blocking` 或绕过自动门禁。
  - `POST /platform/shared-assets/reclassify` 仅向具备 `assets:manage` 的平台管理员开放（不开放项目级全局重算入口）。
- **分阶段原语与未实测边界（诚实声明）**：`#1818` 托管确定性复现验证器本期交付域无关契约、四类预言机评估、宿主编排原语（`ManagedDeterministicExecutor`）及 `evaluateConfirmGate` 中/低危 `platform_verifier` 快车道与 `emit_finding` 实证门禁，**在线 OpenSandbox 自动重放执行调度器接线待后续切片落地**；CAS 卷运行期 `casManager` 默认实例化与定时 GC 待后续接入，`STRONG_RELATIONS_PUBLISHED=false` 保持不变。本版 8 项核心改动已合入主线，各 PR 最终 head SHA 均通过 GitHub Actions 隔离 Linux 工程门禁（各 PR 的自动检查与评审意见记录详见对应 PR）；`#1814` 与 `#1817` 的快照保护及归档恢复回归仅基于隔离合成样本，不代表生产历史附件、真实对象存储或非空库升级恢复验收；`#1818` 的独立证据审核边界不因合入或 CI 通过而替代；发版前文档保鲜 PR 须在最终 head SHA 全绿后方可打 tag 发布。**生产宿主机部署、预热池真实冷/热启动延迟、生产高并发真实数据库压测、生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 及真实 LLM 模型的漏洞收敛率/误报拦截/Token 节省收益均未实测，保持 `unknown`**。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像及运行时镜像 digest 时，必须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿以 tag 快照内的 `deploy/.env.example` 替代。

## [0.9.1] - 2026-12-24

### 新增

- **双层全仓 SQL 硬门禁（#1803）**。
  - **Layer 1 全仓静态 SQL Schema 列名门禁**：新增 `apps/scheduler/src/sql-template-extract-gate.ts`、`apps/scheduler/src/sql-schema-gate.ts` 与 `apps/scheduler/src/sql-schema-gate.test.ts`（接入 `ci:unit:scheduler-characterization`），解析 `database/schema.sql` 全部表与 `ALTER TABLE ADD COLUMN` 定义，扫描 `apps/scheduler/src/`、`apps/image-admission/src/` 与 `packages/` 生产代码 SQL 模板，校验 `INSERT` 列、`UPDATE SET`、`ON CONFLICT`、单表 `RETURNING`、限定 `alias.col`（支持 CTE、`WITH ... AS MATERIALIZED`、`LATERAL`、同查询子查询别名复用及 `asSqlExecutor(...)` 包装）、单表 `WHERE` 比较列与 helper 对象键名，并附正反例单测。
  - **Layer 2 全仓真实 PostgreSQL 16 `PREPARE` 扫雷集成门禁**：新增 `apps/scheduler/src/sql-prepare-audit.integration.test.ts`（接入 `ci:integration:job-lifecycle`，运行于 `ci/gate-db-core` 真实 PostgreSQL 16），在单连接回滚事务内经 `SAVEPOINT` 对全部可参数化生产 SQL 模板执行真实 `PREPARE` / `DEALLOCATE`，任何 `42703`/`42P01`/`42601`/`42883`/`42702` 均直接失败，并对显式动态 SQL 片段实行可审计分类跳过、最低覆盖断言与负例自检。
- **高风险未测 SQL 路径真 PostgreSQL 16 集成覆盖与强类型/JSONB 工具收敛（#1802）**。
  - 新增 `apps/scheduler/src/high-risk-sql-paths.integration.test.ts`（接入 `ci:integration:recovery`，运行于 `ci/gate-db-core` 真 PG 16），以 7 组端到端真库测试覆盖 `hub-project-reuse-baseline`、`deterministic-finding-report`、`graph-context-projections`、`waiting-evidence-batch`、`dispatcher-graph-eligibility`、`hub-platform-stop`、`operator-verification` 与 `delivery-automation/summary-store` 等冷路径与 `v0.9.0` 新增 SQL 路径。
  - 新增单一权威工具模块 `apps/scheduler/src/db-types.ts`（`SqlExecutor` / `asSqlExecutor`）与 `apps/scheduler/src/json-record.ts`（`isJsonRecord` / `asJsonRecord` / `asJsonRecordOrNull` / `readTrimmedString` / `readStringField` / `readNonNegativeInt`），附单测 `apps/scheduler/src/db-types-and-json-record.test.ts`（接入 `ci:unit:scheduler-characterization`），在审计触及与高频重复模块中净削减 52 处 `as unknown as typeof sql` 事务强转与 10 处重复 `asRecord`/`asObj`。
- **生产代码空 `catch` AST 静态守卫与零副作用脱敏告警模块（#1804）**。
  - 新增独立零副作用导出子路径 `@deepsonar/runtime-sandbox/safe-error-log`（`packages/runtime-sandbox/src/safe-error-log.ts`，由 `apps/scheduler/src/safe-error-log.ts` 复用），自动擦除 URL 认证段、敏感查询参数、Bearer/Basic/Cookie/API Key、常见 Token 前缀/JWT/长 base64 与私有 IP/内网主机名，且不触发主入口副作用或 `ExperimentalWarning` stderr 输出。
  - 新增 AST 静态守卫 `apps/scheduler/src/silent-catch-gate.test.ts`（接入 `ci:unit:scheduler-characterization`），扫描 `apps/scheduler/src/` 与 `packages/runtime-sandbox/src/` 生产代码，拦截裸空 `catch {}`、`catch (e) {}`、占位符注释空 `catch` 与裸空 `.catch(() => {})`，含正反例、脱敏及子进程零 stderr 回归测试。
- **前端 API 响应运行时校验守卫与异步竞态 JSDOM 回归（#1804）**。
  - 新增 `apps/web/src/api-response-guard.ts`（`ApiResponseFormatError`、安全 JSON 解析与形状校验器）、`apps/web/src/api-response-guard.test.ts`（含 `apps/web/src/` 生产代码零 `.json() as` 静态断言）及 `apps/web/src/async-fetch-race.dom.test.tsx`，接入 `ci:unit:web-facts`。

### 变更

- **清零 `ci-test-hook` 测试豁免清单（40 → 0，#1801）**。
  - 将 `apps/scheduler/src/ci-test-hook.manifest.json` 积压的全部 40 项未入 CI 测试（10 项 PostgreSQL 集成测试、15 项 Scheduler 纯单测、13 项 Web 纯单测、2 项 `packages/runtime-sandbox` 纯单测）全量接入 `agent-harness/gate-shards.mjs` 与 `.github/workflows/ci.yml` 实际执行的活跃 CI 脚本，多文件集成套件补齐 `--test-concurrency=1`，并将豁免清单清零为 `[]`。
  - 修复清库过程中暴露的 9 份历史测试过期夹具、连接池清理与 50/50 竞态缺陷（`canvas-change-log.integration.test.ts`、`canvas-convergence-120.test.ts`、`credential-project-scope.integration.test.ts`、`credential-security.integration.test.ts`、`domains/dashboard/ops.integration.test.ts`、`import-resume.integration.test.ts`、`role-config-project-scope.integration.test.ts`、`canvas-projection-order.test.ts`、`terminal-panel.test.ts`），零断言弱化。
- **同步 `v0.9.0` 随附的运行镜像清单与平台镜像摘要（#1799）**。
- **同步 `v0.9.1` 发版前架构与工程文档保鲜**：更新 `DESIGN.md`、`docs/README.md`、`docs/architecture/README.md`、`docs/architecture/11-engineering-specs.md` 与 `docs/PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md`。

### 修复

- **修复新建任务与 Hub 续接查询不存在列 `jobs.summary` 导致 PostgreSQL `42703`（Closes #1800，#1803）**。
  - 修复 `apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts` 显式 `hub_mode=resume` 与 `same_canvas_auto` 两条查询，移除不存在的 `j.summary`，改为经 `LEFT JOIN LATERAL` 从同画布最新 `canvas_nodes`（`node_type IN ('job','intent','report')`）读取 `COALESCE(n.body_json->>'summary', '') AS summary`（与 `core.ts:finalizeJob()` 一致），更新单测断言并新增真实 PostgreSQL 16 集成测试 `apps/scheduler/src/domains/hub-orchestration/hub-session-resume.integration.test.ts`（接入 `ci:integration:canvas-facts`）。
- **修复 `runtime-image-reconcile.ts` 残留查询已删除列 `project_runtime_images.selected_version_id`（#1803）**。
  - 由 Layer 1 静态 SQL 门禁首次全仓扫描发现并同 PR 修复，彻底移除 `#691`（Schema v55）删列后残留的 `pinRows`/`project_pin` 查询并补齐 `runtime-image-reconcile.test.ts` 回归单测。
- **修复 11 项高风险 SQL/JSONB 模块深度审计检出的多处真实缺陷与边界隐患（#1802）**。
  - `apps/scheduler/src/domains/delivery-automation/summary-store.ts`：修正 `audit_logs` 动作名漂移（`platform.claims.paused`/`resumed` → `platform.claims_pause`/`platform.claims_resume`）；`job_attempts.outcome_json` `COALESCE` 补读 `reason`；统一 `deliveryBatch` 去首尾空白过滤与响应口径；规范可空 `findings.severity` 为 `unscored`。
  - `apps/scheduler/src/domains/finding-verification/operator-verification.ts`：`closeFindingInconclusive` 遇 JSONB `null` 改用 `CASE WHEN jsonb_typeof(...) = 'object'` 防护并安全读取 `operator_decision`。
  - `apps/scheduler/src/domains/job-control/historical-continuation.ts`：复制 `human_message_attachments` 补齐 `source_instance_id`/`source_project_id`/`source_version_id`/`source_version`，避免导入附件（`version_id IS NULL`）违反 CHECK 约束。
  - `apps/scheduler/src/domains/project-knowledge/settlement.ts` 与 `apps/scheduler/src/domains/hub-orchestration/waiting-evidence-batch.ts`：治理链显式清空 `retired_reason=NULL` 并防护 `bases[0]`、JSONB 非对象元素及非有限 `hub_wake_attempts` 边界。
- **清理生产代码空 `catch` 并修复前端 API 响应断言与 10 处高频异步拉取竞态（#1804）**。
  - 逐一清理 `packages/runtime-sandbox/src/`（10 个生产文件）与 `apps/scheduler/src/`（37 个生产文件）全部生产空 `catch`（关键资源回收、撤权、租约释放、状态更新与队列吞错改为 `warnSwallowedError` 脱敏告警，确属无害的句柄关闭/暂存清理保留显式 `/* best-effort: ... */` 注释）。
  - 清理 `apps/web/src/api.ts` 及全部子 API 模块（`ProjectKnowledgeApi.ts`、`workspace-snapshots-api.ts`、`delivery-automation-api.ts`、`goal-autopilot-api.ts`、`traffic-audit-api.ts`、`canvas/surface-tree-api.ts`、`auth-session.ts`）无校验 `.json() as`，实现 `apps/web/src/` 生产代码零 `.json() as`。
  - 为高频读取接口透传可选 `AbortSignal`，修复 `FactDetailPanel.tsx`、`Sidebar.tsx`、`ProjectLayout.tsx`、`JobsPage.tsx`、`RuntimeImagesPage.tsx`、`TaskCanvasPage.tsx`、`DevicesPage.tsx`、`FindingsPage.tsx`、`KnowledgeWorkbench.tsx` 与 `ProviderAccountFlow.tsx` 缺失 `AbortController` / 请求序号守卫导致的旧响应覆盖新状态竞态（未改动既有界面视觉布局）。

### 升级注意事项

- **数据库基线与 `v0.9.0` 保持一致（Schema 101）**：本版本未修改 `database/schema.sql` 与 `SCHEMA_VERSION`（当前值见 `apps/scheduler/src/schema-version.ts`，2026-12-24 核对为 `101`）。已处于 `v0.9.0`（Schema 101）的实例可直接按同基线不可变平台镜像升级，无需重建表结构；仍处于 Schema 100（`v0.8.14`）及更早版本的非空库升级前须先备份并验证可恢复，再通过受控维护升级路径执行基线重建。
- **运行时镜像与平台镜像摘要口径**：首次安装、升级与核对同版本不可变平台镜像与运行时镜像 digest 时，须以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，勿依赖 tag 快照内的 `deploy/.env.example`。
- **工程实证与未实测边界（诚实声明）**：本版 4 项工程清理 PR（#1803、#1802、#1804、#1801）及发版前文档保鲜 PR 均在最终 head SHA 通过独立对抗代码评审及 GitHub Actions 隔离 Linux 全套工程门禁（含 PostgreSQL 16 真库 `PREPARE` 全仓扫雷、`hub-session-resume`、`high-risk-sql-paths` 及原 10 项清库集成测试全绿、`ci/gate-*`、`ci/runtime-images` 及双架构 OpenSandbox/Reverse 套件全绿）。**生产宿主机部署、生产真实数据库与高并发压测及真实 LLM 模型质量/Token 收益均未实测，保持 `unknown`**。

## [0.9.0] - 2026-12-24

### 新增

- **目标 B：沙箱启动加速、无凭据纯净预热池、CAS 只读共享资产卷与镜像分层复用（#1791、#1797）**。
  - **消除一次性沙箱 MITM CA 启动死等与批量工作区物化（#1791）**：受管新建一次性沙箱在透明拦截且未显式覆写时自动注入 `MITM_CA_STABILIZE_WINDOW=0`，避免启动阶段白等 15 秒并释放 30 秒健康检查窗口；将多文件工作区上传合并为批处理物化（写前全量校验路径），`tool-manifest.json` 改用离线 SHA-256 校验，并升级 `metrics.ts` 拆分毫秒级分阶段启动直方图。
  - **无凭据纯净预热沙箱池（`CleanSandboxPool`，#1791）**：新增按不可变 `@sha256` 镜像摘要、网络模式与资源上限分桶的后台预热池（默认 `DEEPSONAR_SANDBOX_WARM_POOL_SIZE=0` 显式 opt-in，配置见 `apps/scheduler/src/config.ts`，核对日期 2026-12-24）；池内容器严禁接触任何凭据、共享资产、工作区快照或流量审计，借出即消费永不回池；补齐补池唯一 `attempt_id` 与移交保护窗口（`handingOffIds` 延后至 `provision()` 全部校验与网关绑定后的 `finally` 释放，`loadProtectedWarmPoolSandboxIds` 并入 `worker_sandbox_leases JOIN jobs` 防误杀在途与 `waiting_human` 沙箱）、按 `workerNodes.maxSandboxes` 限制总容量 + LRU 驱逐 + 缺槽主动驱逐重试、按镜像 ref/摘要递增失效 epoch 并联动路线/目录同步/GC 清退，以及移除空 `catch` 补齐无租约孤儿清理与失败计数指标。
  - **CAS 只读共享资产卷与零依赖 USTAR tar 上传原语（#1797）**：新增 `packages/runtime-sandbox/src/shared-assets-cas-volume.ts`（在 `shared-assets-volume.ts` 可选接入），为确定性只读共享资产集合提供按项目作用域 `scopeHash` 与 `catalog_sha256` 隔离的不可变卷命名空间 `deepsonar-assets-cas-g<digest32>`（热命中零 `busybox`/零拷贝；冷发现经只读加固 helper 逐层防软链与 BusyBox `sha256sum` 校验；`lstat` + `O_NOFOLLOW` + `writeAll` + 显式 `chmod`；每次删卷前重检归属与许可、按 64-hex 容器 ID 清理 writer；按需动态交付强制绕过保持隔离）；新增纯 TypeScript 内存 USTAR tar 批量上传原语 `runtime-tar-upload.ts`（单次解包前以无顶层分号原子 `if` 阻断 `/workspace` 根及祖先/目标路径符号链接与类型冲突，纯 POSIX fd3/fd4 零临时文件捕获 `base64 -d` 与 `tar` 双退出码，安全拦截退出码 `65`/`66` 与自定义权限严禁回退 `uploadFile`）。
  - **`hub_reason` / 系统零资产 / 无显式来源 `report` 跳过冗余建卷与 `Dockerfile.agent` 分层复用（#1797）**：加固 `on-demand-delivery.ts` 与 `shared-asset-request-control.ts` 短路返回 `createVolume=false`；移除 `deploy/Dockerfile.agent` 末尾 `FROM scratch` 压扁并将 `ARG TOOLSET` 延后至公共 APT/`fd`/`dsh`/`pi` 层之后，显式清空 `ENTRYPOINT []`，恢复跨镜像底层共享并新增分层与入口守卫单测。
- **目标 A 数据面：Finding 检索/去重/候选/强关系批处理与关键索引补齐（#1795，Schema 101）**。
  - `finding-research` 新增单次特征预计算与双倒排索引（token 倒排 + `fix_commit` 7 位前缀倒排）及单条增量查重 `matchFindingAgainstCanonicals`，保证与全量两两聚类结果逐位一致（`exactDiffs === 0`）；同步 `emit_finding` 仅查未聚类与 canonical 行，重复命中已评分 canonical 时跳过项目级重排，并改用单条 `UNNEST` 批量持久化。
  - `project-finding-research` 落地共享 128 窗预分词与词元倒排（保留精确 15 列 `sourceInputDigest` 与证据预算门）、单次规范 UUID 升序批量 `FOR SHARE` 与 `UNNEST` 写入；`worker.ts` 有工作量时 `setImmediate` 连续 drain；`relation-read.ts` 新增双索引 `UNION ALL` 并在未发布态（`!STRONG_RELATIONS_PUBLISHED && !includeSuppressed`）以 O(1) 有界聚合 SQL 短路（严格保留 `IDENTITY_MAPPING_HISTORY_LIMIT`、`blocked`/`truncated`/`pair_truncated` 与 `used_findings` 契约，不扫 `project_finding_relations`）。
  - `database/schema.sql` 补齐 6 项高频缺失索引（`finding_research(project_id, is_canonical)`、`finding_dedupe_clusters(project_id, canonical_finding_id)`、`findings(project_id, created_at DESC, id DESC)`、`jobs(finding_id)` 部分索引、`project_finding_identity_source_revisions` `root_cause` 表达式索引与 `project_finding_quality_work` 待办部分索引），并将 `SCHEMA_VERSION` 由 `100` 递增至 `101`。
- **目标 A 控制面：Verify 并发补证、单项报告确定性直出、稳定前缀与工作区快照控制面（#1796）**。
  - 消除多处 `PLATFORM_CONTROL_HTTP_BOOTSTRAP` 重复注入；`GET /capabilities` 新增 `?view=compact` 精简索引视图（非法参数 fail closed 返回 400）；新增 `role-prompt-prefix.ts` 将静态协议置顶、动态画布/续接置底推广至全部 6 类角色。
  - 新增只读 Control API 操作 `list_workspace_snapshots`（按 100 条批次顺扫 + 2,000 行硬扫描上限，仅在存在下一条角色可见项时返回 `has_more: true`，剥离 `blob_uri`），并在 `graph-context-projections.ts` 中为 `hub`/`agent` 接入有界 `workspace_snapshots` 与 `coverage_frontier` 图投影（`verify`/`report` 零查询短路，`review` 经 `assertWorkspaceSnapshotAllowedForRole` 严格过滤）；`canvas-updates.ts` 将画布 `steer` 广播压缩为 480 字符高信号摘要并排除 `review`/`verify`/`system` 接收 maker `finding` 广播。
  - 新增 `deterministic-finding-report.ts` 实现单项 `finding_report` 免 LLM 沙箱确定性快速直出（严格经 `claimed→provisioning→running→succeeded` 状态机与 `lease_expires_at` 租约守卫收口，仅 `task_report` 或显式 `llm_polish=true` 走模型）并消除 `task_report` 冻结 JSON 中 `findings` 双倍序列化；新增 `waiting-evidence-batch.ts` 支持同画布单批上限 5 条并发补证调度（严守盲审与独立 `review`/`test` Job 边界）；扩展 `hub-session-resume.ts` 与 `context-window-exceeded.ts` 支持常规自动 Hub 同画布会话复用与 `canvas_revision` 增量读图。
- **目标 C 结构性可靠性守卫（#1794）与三大 100× 架构提案（#1788）**。
  - 新增 `apps/scheduler/src/db-locks.ts` 品牌锁令牌 `CanvasLockedTx` 与 `withCanvasLock`，在编译期约束 Canvas-first 锁序；新增 `core-state-write-inventory.test.ts` 对 `findings.verify_status`、`job_attempts.status`、`job_attempt_effects.status`、`human_requests.status` 建立 ratchet 写入盘点守卫；新增 `state-machine-interleaving.test.ts` 执行 10,000 步固定种子随机交错 + 2,000 步 `40P01` 冲突重试不变量检验。
  - 新增 [`docs/PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md`](docs/PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md)（#1788）并在 [`docs/README.md`](docs/README.md) 登记入口，系统化沉淀目标 A/B/C 分阶段路线、证据口径与量化验证矩阵。

### 变更

- **收紧静态与 CI 测试门禁（#1794）**：
  - 加固 `ci-test-hook-gate.ts`，仅采信真实被 `.github/workflows/*.{yml,yaml}` 或 `agent-harness/gate-shards.mjs`、`ci-run-plan.mjs` 调用的测试脚本（剥离注释并支持 `dist/*.test.js`），将 4 份未入 CI 的单测接入真实 CI 脚本，并将 `ci-test-hook.manifest.json` allowlist 由 45 项收缩至 40 项。
  - `file-size-gate.ts` 将 `.py` 纳入 `SOURCE_EXTENSIONS` 治理，为 `deploy/opensandbox/mitmproxy/traffic_audit_addon.py` 与 `test_traffic_audit_addon.py` 登记精确行数 ratchet 封顶。
- **同步 `v0.9.0` 发版前架构与顶层文档保鲜**：同步更新 `DESIGN.md`、`docs/README.md`、`docs/architecture/README.md`、`docs/architecture/06-runtime-view.md`、`docs/architecture/08-data-architecture.md`、`docs/architecture/09-interface-specs.md` 与 `docs/PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md`。

### 修复

- **修复新建标准任务跨任务项目知识、共享资产与历史 Finding 零复用缺陷（#1790、#1793）**。
  - 新增 `apps/scheduler/src/text-search.ts` 中英文分词与确定性整数相关性打分，升级 `search_project_knowledge` 与 `list_shared_assets`（`filter.query`）由整串 `.includes()` 改为分词相关性召回，避免空格分隔多词查询 0 命中；支持省略 `query` 确定性分页浏览知识目录。
  - `catalog-snapshot.ts` 在冻结目录中为同项目非受限条目纳入有界正文摘要（单条 160 字符 / 240 字节，整份目录总摘要硬封顶 64 KiB），并在 SQL 与代码双层排除跨项目 `grant` 与受限 closeout 送评版本，严守跨项目零 CAS 读取隔离；`task-knowledge-ingest.ts` 拆分结构化短标签（单标签 ≤ 24 字符）与 `sw:` 版本声明，不再把整句 `scope` 塞成单个 `keywords_json` 元素。
  - 修复 `apps/scheduler/src/domains/platform-api/agent-note.ts` 中 `buildKnowledgeSearchNote` 字段契约错配（由错误提示 `version_id`/`content_hash` 修正为对齐 `ReadProjectKnowledgePayload` 的 `item_id→item_ref`、`version`、`hash→expected_hash`）并新增对照 Zod Schema 防回归单测；在 `list_shared_assets` 摘要与提示中明确存在未分类 `origin="agent"` 历史资产时优先无过滤分页或按关键词检索（隔离态归零防存在性泄露）。
  - 新增独立模块 `apps/scheduler/src/hub-project-reuse-baseline.ts`，仅在普通 `hub_reason` + `user_task` 首轮向动态尾部注入有界项目历史 Finding/Memory/共享资产计数与「先查后派」指引（严格排除 `verify_finding`/`independent_review`/`report`/`goal_dispatcher`/知识治理作业，不破坏前缀缓存与盲审隔离）。
- **修复线上 P0 关系表无限换代空转、锁序/事务外裸写与报告阻塞 `idleWake`（#1794）**。
  - 修复 `relation-computation.ts`（#1124）与 `store.ts` 每 30 秒无条件换代空转：空闲刷新周期调整至 7 天（`604_800` 秒），`succeeded` 项目仅在 Finding 与活跃关系/特征源计数偏离时唤醒，并导出 500 行有界 `FOR UPDATE` 清理函数 `pruneInactiveRelationBatch`（绝不触碰 `generation`/`active_generation`）。
  - 重构 `apps/scheduler/src/core.ts` 中 `drainNonGateVerifies` 在单个 `withCanvasLock` 事务内按 Canvas-first 锁序原子完成 `jobs`、`canvas_nodes`、`findings.verify_status` 更新与令牌吊销，消除事务外裸写与崩溃卡死窗口。
  - 修复 `apps/scheduler/src/domains/hub-orchestration/application.ts` 中 `hasActiveRunnableJobs` 排除 `type = 'report'`，解除在飞报告对 `idleWake` 的阻塞。

### 升级注意事项

- **数据库基线升级至 Schema 101（#1795）**：本版本在 `database/schema.sql` 中新增 6 项数据面索引并将 `SCHEMA_VERSION` 由 `100` 递增至 `101`。非空生产库升级前必须先备份并验证可恢复，再通过受控维护升级路径执行基线重建（无启动时增量 `ALTER` 迁移链）。
- **运行时镜像分层与入口变更（#1797）**：`deploy/Dockerfile.agent` 已改为多层共享构建并显式设置 `ENTRYPOINT []`；请以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）中的不可变摘要为准，勿用默认分支旧随附清单替代。
- **默认开关与分阶段原语边界**：无凭据纯净预热沙箱池默认保持 `DEEPSONAR_SANDBOX_WARM_POOL_SIZE=0`（显式 opt-in，见 `apps/scheduler/src/config.ts`，核对日期 2026-12-24）；`DockerSharedAssetsCasVolumeManager` 与 `runtime-tar-upload` 首期交付经完整对抗单测验证的底层原语（Scheduler 运行期 `casManager` 默认实例化与定时 GC 待后续 PR 接入）；项目强关系继续保持 `STRONG_RELATIONS_PUBLISHED=false`。
- **上游 OpenSandbox 依赖状态（#1693）**：上游 `opensandbox-group/OpenSandbox` 截至 2026-12-24 仍以 `release-1.3.1` 为正式版基线，本版未单升上游 OpenSandbox 组件，继续按 `#1693` 成组同步策略跟进。
- **工程实证与未实测边界（诚实声明）**：本版 7 项合并 PR 均在最终 head SHA 通过独立对抗代码评审及 GitHub Actions 隔离 Linux 全套工程门禁（PostgreSQL 16 集成、`ci/gate-*`、`ci/runtime-images` 双变体实构与压缩体积预算、单节点 kind Kubernetes 与双架构 OpenSandbox REA/Reverse 套件全绿）。**生产宿主机端到端冷/热启动延迟、生产高并发真实数据库压测、生产 `BLOB_STORE=s3`、多节点生产 Kubernetes、真实远程 Worker 以及真实 LLM 模型验证收敛率与 Token 节省幅度均未实测，保持 `unknown`**。

## [0.8.14] - 2026-12-23

### 新增

- **全部 Agent 控制面接口返回下一步动作 `note`，知识/技能读取附带 `feedback_hint`（#1774、#1776）**。
  - 所有 Job-scoped Control API 接口（`/capabilities`、`/agent/capabilities_list`、`GET/POST /operations/:operationId` 含延后回执与知识回执及全部 4xx/5xx 拒绝响应，以及 `/openapi.json` 的 `x-deepsonar-note`）统一返回顶层字符串字段 `note`，基于当前操作、冻结授权清单与返回结果提示下一步动作（含 `repair.next_action` 时保持一致，图查询在字节预算计算前拼入 `note` 以确保字节口径精确），绝不回显模型自由输入或凭据、不扩大权限。
  - `read_project_knowledge`（含迁移窗口只读别名 `read_project_memory`）与 `pull_skill` 在当前 Job 已授权 `record_knowledge_feedback` 时，在 `usage_ref` 旁附带非阻塞结构化 `feedback_hint`（未授权 Job 省略），提示实际采用并具备可核对证据后的评价格式与边界。
- **项目任务、报告与风险支持日期范围筛选（#1747、#1748）**。
  - 为 `GET /projects/:id/canvases`（按画布创建时间）、`GET /findings` 与 `GET /projects/:id/findings/summary`（按首次发现时间 `f.created_at`，保持全项目基数 `project_total` 不变）以及 `GET /projects/:id/reports`（按成功报告 `summary_json.generated_at`，历史日期视图跳过当前过时判断并按生成时间倒序排列）新增成对 UTC 毫秒级查询参数 `time_from`（含）与 `time_before`（不含），缺一端、格式错误或倒序返回 400。
- **项目目标自动补位透出实时评估运行态与最近执行结果（#1784）**。
  - `GET /projects/:id/goal-autopilot` 同步返回在途 `goal_dispatcher` 的实时运行阶段、耗时锚点与最新进度事件（`in_flight_decision_job`）、最近调度运行摘要（`latest_decision_job`）以及决策关联的真实任务标题与执行状态（`dispatched_tasks`、`decision_job_status`），替代旧单字段 `in_flight_decision_job_id`。
- **Finding 详情支持一键复制交接摘要与剪贴板失败就地降级（#1775、#1787）**。
  - 在 Finding 详情头部原复制完整 ID 入口旁新增「复制交接摘要」（保留原有复制 ID 行为不变、无弹窗确认或额外配置），仅基于当前已授权加载详情按「已知什么 / 依据是什么 / 还有什么未确认」输出脱敏可追溯 Markdown；明确区分已纳入验证追踪的合格运行实测、仅见测试来源 Fact、仅有源码/静态分析与证据冲突，排除不可读 Fact，未记录的环境/版本/修订版一律标为「未记录」不自行补全，剥离链接临时授权参数、凭据与长代码块；剪贴板失败时就地展开全选只读降级区展示同一份文本并防止异步复制切换竞态。

### 变更

- **同步 `v0.8.13` 随附的运行镜像清单与平台镜像摘要**（`109f13809`）。

### 修复

- **修复容器化 Scheduler 缺少宿主机卷根路径解析器时的共享资产按需发布与对账失败（#1773、#1779）**。
  - `DockerSharedAssetsVolumeManager.publishOnDemand()` 与 `reconcileOnDemand()` 在未注入 `volumeRootResolver` 时改经同一不可变 helper 镜像创建单卷隔离操作容器（`--pull=never --network none --cap-drop ALL --security-opt no-new-privileges --read-only`，仅附加单卷最小能力：`publish` 附 `DAC_OVERRIDE` / `FOWNER`，只读对账附 `DAC_READ_SEARCH`；存活上限自动覆盖复制与控制超时并立即销毁），经 `docker cp` 写入 `staging/`、先校验 `claims/` 再写 `attempts/` 并以同文件系统不可覆盖硬链接 `ln` 首次曝光至 `published/`，对账以 `:ro` 只读挂载核验；`removeForJob` 同步清理遗留 helper；在 GitHub Actions 真实 Ubuntu 24.04 Docker 环境补齐无 `volumeRootResolver` 集成回归。
- **修复 `completion_recovery` 移交与推进死锁（#1771、#1777）**。
  - 解除尚无活跃验证作业、等待普通 Hub `verify_rework` 补证的 `waiting_evidence` 验证轮及同画布未启动普通 `pending` Hub 对受治理平台恢复移交与有界止损的互锁，同时完整保留活跃 `verify_finding`、已启动 Hub、真实 `waiting_human` 与手工暂停门禁。
- **修复高频流量审计批量入库 PostgreSQL `40P01` 死锁并统一主线锁序（#1772、#1778）**。
  - 统一 `canvases -> jobs` 锁序并将热路径 `jobs` 行锁降级为 `FOR NO KEY UPDATE`；流量审计批量入库收敛为单事务聚合写入并接入有界 `40P01` 死锁退避重试与 `503` 降级，补齐并发 PostgreSQL 回归并修复过期样本测试时间戳。
- **修复 `goal_dispatcher` 运行时与异常终态闭环（#1780、#1781）**。
  - 移除 `PlatformToolName` 重复工具声明，将 `goal_dispatcher` 纳入 `system_asset_free` 共享资产隔离模式，补齐无画布协议豁免、启动前 `agent_run` 效应结算、缺失 `payload_json` 回读、全非 finalize 终态收口与旧目标修订终态隔离（不污染新版无进展计数），修复项目目标条首次自动派发跳过任务列表刷新的问题，并将 `dispatcher.ts` 图准入逻辑拆至独立模块 `dispatcher-graph-eligibility.ts`。
- **修复 Hub 恢复/完成/派发决策携带 `expected_revision` 入库回执摘要不匹配（#1782、#1785）**。
  - 全链路打通顶层可选 `expected_revision`：`executor-real.ts` 延后终态事件保留该字段、`packages/shared-types` 内部严格契约 `HubDecisionEnvelopeInput` 补齐可选 `HubDecisionRevision`、`recovery.ts` 与 `side-effects.ts` 在最终恢复校验与执行阶段改用 `planSettlementDigest("submit_hub_decision", ...)` 与受理阶段对齐，同时保持篡改拒绝与 `snapshot_digest` 绑定 fail-closed。
- **修复 OpenSandbox 托管 Gateway 并发连接 `bridge` 遇 `endpoint already exists` 导致 Job 启动失败（#1783、#1786）**。
  - 在 `bindGatewayProxyToOpenSandboxNetwork` 捕获普通连接回退的 `endpoint already exists` 冲突后，按 `GATEWAY_PROXY` 名称重查当前容器 ID 并强校验与预期 `proxyId` 一致，再校验目标网络存在严格合法 IPv4 后复用绑定；容器替换、缺少有效 IPv4 或非冲突连接错误均保留原错误失败关闭。

### 界面

- **项目任务、报告与风险页上线统一日期范围筛选器（#1747、#1748）**。提供今天、近 7 天、近一个月与自定义起止日期预设，各列表独立保存在 URL，切换范围时重置分页并保留其他筛选条件，任务统计按当前日期范围列表计算。
- **项目目标条上线实时评估状态条、最近执行结果与运行详情抽屉，并收敛为单定时器串行轮询（#1784）**。首屏直显评估补位阶段、触发原因、最新动态、耗时与失败诊断，支持就地打开 `JobDetailPanel` 查看实时过程与日志（同步修正排队中 Job 实时流状态文案）；将常规轮询与评估轮询收敛为单一定时器串行调度，消除慢响应被并发轮询自取消的问题，并拆分 `ProjectGoalBar` 子模块。
- **Finding 详情头部新增「复制交接摘要」按钮与剪贴板失败就地手动复制面板（#1775、#1787）**。复用项目 `.ds-copy-morph` 交互原语与 `kubai-icons-react` 图标，遵守明暗主题令牌与 `prefers-reduced-motion` 降级。

### 升级注意事项

- **数据库基线与 `v0.8.13` 保持一致（Schema 100）**：本版本未修改 `database/schema.sql` 与 `SCHEMA_VERSION`；已处于 `v0.8.13`（Schema 100）的实例可按同基线不可变平台镜像方式升级（无需重建表结构）；处于 `v0.8.12`（Schema 98）及更早版本的非空数据库升级前仍须先备份并验证可恢复，再按受控维护升级路径重建数据库。
- **不向后兼容契约变更（#1784）**：`GET /projects/:id/goal-autopilot` 响应以结构化对象 `in_flight_decision_job` 与 `latest_decision_job` 替代旧字段 `in_flight_decision_job_id`；外部调用方若直接消费该管理接口须同步更新字段读取。
- **上游 OpenSandbox 依赖状态（#1693）**：上游 `opensandbox-group/OpenSandbox` 截至 2026-12-23 最新正式版仍为 `release-1.3.1`（`release-1.3.2-rc.1` 仍为预发布版），本版未升级上游 OpenSandbox 组件，继续由 `#1693` 跟踪正式版发布后再成组同步升级。
- **工程实证与未实测边界（诚实声明）**：本版经 GitHub Actions 隔离 Linux 环境全套工程实证（PostgreSQL 16 含恢复/并发死锁集成回归、Ubuntu 24.04 真实 Docker 无 `volumeRootResolver` 共享资产 helper 隔离集成回归、单节点 kind Kubernetes 与双架构 OpenSandbox REA）以及隔离浏览器（Ego Browser）验证 Finding 交接摘要复制、降级与 `prefers-reduced-motion` 降级。**Podman 4.9.4、生产级 `BLOB_STORE=s3`、多节点生产 Kubernetes、真实远程 Worker、生产宿主机流量/并发压测与真实模型质量收益（含 `note` / `feedback_hint` 对知识评价覆盖率的提升效果）均未实测，保持 `unknown`**。
- 平台镜像摘要与运行时镜像清单以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，请勿以默认分支中的旧版随附清单代替。

## [0.8.13] - 2026-12-23

### 新增

- **单项目目标驱动自动补位与项目目标条（[ADR 0034](docs/architecture/adr/0034-project-goal-autodispatch.md)，#1766、#1767，Schema v99）**。
  - 新增 `project_goal_rounds`、`project_goal_revisions` 与 `project_autodispatch_decisions` 三表及内置系统角色 `goal_dispatcher`，经 `pg_notify('deepsonar_goal_autopilot')` 唤醒与低频补扫驱动单项目目标多轮演进与中途修订。
  - 实现 10 态任务并发槽位统计（`waiting_human` 与 `#1759` 无开放人工请求的单任务恢复等待不占并发槽位；`paused` / `pausing` / `scheduled` / `archived` 永不自动重启）、确定性状态指纹、平台阻塞零 LLM 熔断、休眠去重与连续无进展停机。
  - 仅向 `goal_dispatcher` 系统角色开放受治理 Control API 操作 `propose_next_tasks` 与 `enter_idle_sleep`（事务外预检 `TaskContract`、行锁事务内复核轮次与精确 `goal_revision` 后经 `SAVEPOINT` 原子建单，可修正错误返回 `RepairFeedback`）；新增 `GET/PUT/POST/PATCH /projects/:id/goal-autopilot*` 管理接口，并完整保留 Phase 2 只读交付基线核对摘要（支持识别 `goal_autodispatch` 来源）。
- **流量审计保留期内无大小上限流式采集、两级保留期配置与三模块高数据量懒加载（#1768，Schema v100）**。
  - **无大小上限流式采集与下载**：彻底移除流量审计字节配额限制（`max_bytes_per_attempt`、`max_bytes_per_project`、`bytes_limit`）；新增 `BlobStore.putStream`（本地文件系统与 S3 均以 O(1) 内存流式落盘哈希）及沙箱内网路由 `POST /internal/traffic-audit/v1/attempts/:attemptId/blobs`；`traffic_audit_addon.py` 对大请求/响应体流式落盘上传并在主信封保留 `body_blob` 引用，`dispatcher.ts` 在销毁沙箱前优雅排空采集缓冲；`traffic_evidence_records` 新增 `auxiliary_blob_keys` 记录全部外部流式 body Blob。
  - **两级保留期与到期物理清理**：保留天数默认由代码常量 `DEFAULT_RETENTION_DAYS` 定义（按 2026-12-23 基线为 30 天，合法范围 `1–3650` 天），支持全局默认（`global_settings.rules.traffic_audit_retention_days`，`null` 恢复默认）与项目级覆盖（`project_traffic_audit_policies.retention_days`，`NULL` 继承全局）；到期清理器按保留期物理删除数据库行，并在事务提交后仅删除不再被活跃记录引用的主信封与外部流式 body Blob。
  - **大报文受控预览与流式下载**：`GET /traffic-audit/:id/raw` 按代码常量 `TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES`（按 2026-12-23 基线为 256 KiB）流式截断大报文正文预览并标记 `body_truncated`；新增流式下载端点 `GET /traffic-audit/:id/download?part=envelope|request|response` 支持零整件内存缓冲下载完整报文或大载荷。
  - **高数据量查询优化与异步分面**：流量审计将结构化 Burp 筛选下推至 SQL、支持 `include_facets=false` 与 `include_total=false` 跳过全表计数，新增异步分面接口 `GET /traffic-audit/facets`、`GET /projects/:id/traffic/facets` 与 `GET /canvases/:id/traffic/facets`；数据库新增流量审计、共享资产与项目知识复合 / trigram / GIN 索引；项目知识可见性查询改写为 `CROSS JOIN LATERAL` + 主键 `LEFT JOIN` 并并行化卡片与 CAS 读取；共享资产列表移除空闲 `ILIKE` 与冗余排序并保持 `result_revision` 校验一致性。
- **项目任务列表独立统计「实际运行中」画布数量并支持筛选（#1761、#1765）**。`GET /projects/:id/canvases` 新增只读布尔字段 `has_running_job`（仅存在至少一项 `status='running'` 的 Job 时为 `true`，与 `execution_state` 独立），支持在任务列表按实际运行中状态统计与筛选。

### 变更

- **退役旧手工交付自动化规则（#1767，Schema v99）**。遵循 [ADR 0001](docs/architecture/adr/0001-no-backward-compatibility.md) 与 [ADR 0034](docs/architecture/adr/0034-project-goal-autodispatch.md)，物理删除 `project_automation_rules`、`project_automation_events`、`project_automation_receipts` 三表、触发器 `notify_project_automation_event()`、6 条 `/automation-rules*` / `/automation-receipts` 路由及前端规则表单，保留只读 `delivery-summary`。
- **同步 `v0.8.12` 随附的运行镜像清单与平台镜像摘要（#1744）**。

### 修复

- **完成门诊断、平台阻塞隔离与未决外部效果恢复收口（#1755、#1757、#1758、#1759）**。
  - 按受控拒绝码与恢复事实区分等待分类耗尽归因（#1752 / #1755）；
  - 统一活动在途 `gateway_model_request` 豁免谓词并补齐 commit 门诊断（#1753 / #1758）；
  - 平台未决外部效果阻塞完成时停止 Pi 与 DSH 完成门催促（#1750 / #1757）；
  - 修正完成失败诊断时序因果隔离并将平台未决效果阻塞移交受治理恢复（#1749 / #1751 / #1759）。
- **按真实归因拆分 `submit_task_knowledge_suggestion` 拒绝码并修正重复提交指引（#1754、#1756）**。
- **修复 Web 登录会话过期后未退出跳转的问题（#1745、#1763）**。统一前端管理接口经 `authFetch` 处理 401 会话失效，自动退出并跳转登录页，重新登录后恢复原站内路径。

### 界面

- **任务工作台上线单表面「项目目标条」与内联任务数量步进器（#1767）**。提供六态项目目标条（未设目标/自动推进中/已暂停/本轮已达成/等待人工处理/平台暂不可用）与设定/修改/开启新一轮目标时的轻量「任务数量」步进器，移除旧手工规则配置页签与表单；任务列表新增「实际运行中」统计卡片与一键筛选（#1765）。
- **流量审计、共享资产与项目/全局知识工作台全面接入滚动懒加载与大报文交互（#1768）**。三模块接入 `IntersectionObserver` 滚动懒加载、防抖检索与 `AbortController` 过期请求取消；全局平台设置新增「流量审计默认保留天数」配置与恢复默认操作，项目流量审计页移除字节配额输入框并支持保留天数覆盖与回落继承；流量报文详情面板新增大载荷预览截断提示与完整流式下载按钮。

### 升级注意事项

- **数据库基线由 `v0.8.12` 的 `98` 推进至 `100`**（依次纳入 v99 单项目目标自动补位三表与旧 `project_automation_*` 退役，以及 v100 流量审计 `retention_days` 可空化、`auxiliary_blob_keys`、字节配额列移除与三模块高数据量索引）。非空数据库无增量自动迁移，升级前**必须先备份并验证可恢复**，再以 `pnpm db:rebuild -- --plan` 核对重建计划并按受控维护升级路径重建数据库。
- **不向后兼容契约变更（#1767、#1768）**：
  - 旧 `/projects/:id/automation-rules*`、`/projects/:id/automation-receipts` 路由与 `project_automation_*` 表已物理删除，请改用项目目标自动补位接口 `/projects/:id/goal-autopilot*`；只读交付基线核对摘要 `/projects/:id/delivery-summary` 与 `/delivery-summary` 保持不变。
  - `PUT /projects/:id/traffic/policy` 已移除 `max_bytes_per_attempt` 与 `max_bytes_per_project` 字段（提交旧字段返回 400 校验拒绝）；到期流量证据改为物理删除记录与无引用 Blob；超过预览上限的报文通过 `GET /traffic-audit/:id/download` 流式下载完整原文。
- **工程实证与未实测边界（诚实声明）**：本版经 GitHub Actions 隔离 Linux 环境全套工程实证（PostgreSQL 16、Docker 26+ 含 512 MiB 内存上限真实 mitmdump 24 MiB 流式采集与 `/download` SHA-256 校验、单节点 kind Kubernetes 与双架构 OpenSandbox REA）及隔离浏览器三模块懒加载/保留期/深浅主题/窄宽屏交互复核。**生产级 `BLOB_STORE=s3` 大对象流式存储、生产百万级数据实库压测、多节点生产 Kubernetes 集群与真实模型质量收益（含 `goal_dispatcher` 自动补位效果）均未实测，保持 `unknown`**。
- 平台镜像摘要与运行时镜像清单以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，请勿以默认分支中的旧版随附清单代替。

## [0.8.12] - 2026-12-22

### 新增

- **共享资产按版本分类、独立解析线程与受控按需只读交付全栈落地（#1668、#1723、#1727–#1734、#1736–#1739，Schema v97）**。
  - **目录分类与删除版本锁**：新增 `shared_asset_uploads` 上传预留表与 `shared_asset_version_classifications` 按版本分类表；通过独立 `worker_threads` 线程隔离执行第 10 版受控识别规则（含冷启动就绪握手与有界解析超限保护），严格区分结构建议（`suggestions`）与人工更正（`domains` / `kinds` / `platforms`），新增适用平台 `harmony`（显示名 `HarmonyOS`，仅支持人工标签，不虚构自动识别结果）；目录接口支持多维筛选、有序分页修订 `result_revision`、待补算计数 `counts.pending`、策略整数修订号及 `DELETE /shared-assets/:id` 必填头 `X-Expected-Version-Id`（缺头返回 `400`、并发换版返回 `409 asset_version_conflict`，严禁服务端代取最新版删除）。
  - **阶段 B 冻结候选选择与 `list_shared_assets` 升级**：采纳 [ADR 0033](docs/architecture/adr/0033-shared-asset-on-demand-delivery.md)；创建任务接口新增可选精确版本引用数组 `shared_asset_inputs[]`（成对校验 `version_id` 与 `content_sha256`，禁止静默升版，条目数上限见代码常量 `MAX_SHARED_ASSET_INPUTS`）；统一全路径作业创建、派生、报告、独立复核、知识隔离与 `rerun.ts` 按当前配置重跑的候选上限冻结逻辑；升级 `list_shared_assets` 支持结构化过滤、非必填 `prefer` 确定性五级排序（含中文别名）、绑定 `shared_assets_revision` 的分页游标与每页实时判权，仅对本 Attempt 已确认交付条目返回 `read_path` / `mount_path`。
  - **阶段 C 按需只读交付与双运行时隔离**：新增受治理 Control API 操作 `request_shared_asset`（三层严格校验与可修正 `RepairFeedback`），将未传 `shared_asset_inputs` 的普通 Worker 切换为零初始挂载 + 运行中按需补取，Hub 严格保持 `catalog_readonly`，隔离知识作业与 `trial` 分支彻底清空候选与工具权限；复用 `job_attempt_effects`（`effect_kind = 'shared_asset_deliver'`）完成 Attempt 级去重、原子额度预留与未知效果禁重放对账，`resolveReportCitations` 新增已确认交付（`status = 'settled'`）硬约束；Docker 与 Kubernetes 均落地「宿主私有暂存区 + 来宾唯一只读 `published/` 发布子树」隔离挂载与同卷原子不可覆盖发布，并接入阶段 D 反例验收矩阵与传输基准测试。
- **项目交付自动化触发规则与只读基线交付摘要（#1713，#1689，Schema v94）**。新增 `project_automation_rules`、`project_automation_events` 与 `project_automation_receipts` 三表及 `pg_notify('deepsonar_automation')` 唤醒；支持周期（Cron + IANA 时区 + `misfire_grace_seconds`）与事件（共享资产发布/任务收敛/阻塞）两类服务端确定性触发，在事务外执行前置探测与实时重验、同事务原子建单并通过部分唯一索引实施双维度/跨规则防重与循环阻断；新增只读交付基线核对摘要（材料版本与交付判据正交分离、强制核验报告冻结契约指纹与 Finding 结果身份，并归并共同平台阻塞），不引入 Project Hub 或独立 RBAC。
- **项目知识工作台十维升降序排序与团队人工点赞评语（#1735，Schema v98）**。新增 `project_knowledge_human_reviews` 表（按 `(project_id, item_id, actor_key)` 唯一约束），提供面向团队协作的人工点赞/踩与评语能力，严格与 Agent 用后反馈表 `project_knowledge_usages` 及自动淘汰阈值隔离；知识目录接口支持十维升降序排序。
- **允许出网沙箱默认开启透明 TLS 指纹伪装与 `curl_cffi` 控制头（#1712、#1716）**。升级 `deepsonar-egress` 至 `curl_cffi 0.17.1` 并回写双架构不可变摘要，对允许出网沙箱默认开启透明 TLS 指纹转发与控制头，继续尊重 `metadata_only` 解密禁止边界并如实披露 TLS 截获元数据。

### 变更

- **确立「新功能默认开启」原则，默认开启流量审计、TLS 解密与离线漏洞库数据层并接入过期自动清理（#1711、#1724，Schema v96）**。将 `project_traffic_audit_policies`、`runtime_data_layers` 默认值及内置 `trivy-db` / `osv-db` 种子切换为默认开启（历史显式关闭记录保持关闭，受控重建仅对 schema < 96 旧库回填一次默认数据层种子）；接入后台定时与手动流量证据过期清理（事务内锁定标记到期记录后再删除 Blob）。
- **升级基础服务、扫描器与全部 Agent 运行时镜像及工作区同主版本依赖（#1712、#1714、#1717、#1719）**。同步 `v0.8.11` 随附运行镜像清单；升级基础服务与扫描器镜像、控制面工具、全部 Agent 运行时镜像（含 `rea-agents 7.2.0` 证据主体适配）及工作区同主版本 npm 依赖（适配 Fastify 5.12 多跳内网代理与公网中间跳 `trustProxy` 校验），并新增依赖新鲜度核查与公网来源静态守卫。

### 修复

- **统一完成拒绝码单一真相源与 Pi 长度恢复/自动压缩保护（#1718、#1741，#1715、#1740）**。停止向 `runError` 追加 `pi_length_recovery` 诊断后缀以保留完成拒绝码精确匹配；收敛完成拒绝码单一真相源并支持 Pi 自动压缩期间的结构化拒绝结算与防伪边界。
- **强化 Finding 去重锚点归一化、项目级重聚类与跨画布查重（#1726，#1725）**。加固去重锚点与位置归一化，新增项目级重聚类与提交前跨画布查重；重聚类 `apply` 阶段跳过相反结论冲突簇以保留独立可见性。
- **修复官方技能目录历史标签校验与限流后同版冲突（#1722，#1720、#1721，Schema v95）**。按升序两两校验历史官方目录标签，避免同版冲突预写孤立清单并补齐官方目录限流与响应超限错误码。
- **修复 Chrome 专项运行时镜像 `runtime-rootfs` 覆写旧 Debian APT 快照导致的 `libc6-dev` 依赖冲突**。`deepsonar-chrome-audit`、`deepsonar-chrome-test` 与 `deepsonar-chrome-fuzz` 的 `runtime-rootfs` 阶段改为继承 `deepsonar-base` 冻结的 Debian Bookworm APT 快照并在安装前执行 `base-apt-inputs.mjs verify-lists` 摘要校验，移除过时的 `PYTHON_SNAPSHOT_VERSION` 降级变通，同时保留 `chrome-fuzz` `v8-build-rootfs` 与 `V8_BUILDER_IMAGE` 对齐的独立快照以维持 V8 编译缓存。

### 界面

- **共享文件多维筛选、详情分类更正、原地换版、三页深页窗口与「用于任务」入口（#1733、#1738）**。项目「共享文件」、平台共享数据与 Finding 只读工作包默认上线多维结构化筛选、精确/建议切换、详情依据查看与人工更正/撤销/恢复、原资产原地上传新版本、待识别轮询及三页有界深页翻页窗口；项目共享文件列表行与详情抽屉新增「用于任务」跳转入口（抽屉入口始终传递服务端最新详情版本），任务创建表单新增默认折叠的「用于任务 · 指定资料（非必填）」选择器与 409 升版冲突就地恢复卡片。
- **重构项目知识工作台 UI 与创建项目默认开启 TLS 解密选项（#1724、#1735）**。重构项目知识工作台支持十维排序、人工点赞/踩评语及跨条目请求竞态隔离；创建项目与快捷启动表单默认开启 TLS 解密（支持显式关闭）。

### 升级注意事项

- **数据库基线由 `v0.8.11` 的 `93` 推进至 `98`**（依次纳入 v94 交付自动化三表、v95 官方目录错误码、v96 流量审计与离线漏洞库默认开启、v97 共享资产上传预留与按版本分类表、v98 知识人工评价表）。非空数据库无增量自动迁移，升级前**必须先备份并验证可恢复**，再以 `pnpm db:rebuild -- --plan` 核对重建计划并按受控维护升级路径重建数据库。
- **不向后兼容契约变更（#1730、#1739）**：`DELETE /shared-assets/:id` 现强制要求 `X-Expected-Version-Id`（UUID），旧页面、独立客户端或滚动更新期间缺头请求返回 `400`、换版后旧确认返回 `409 asset_version_conflict`，调用方须刷新后带确认版本重新提交；共享资产作业供给已切换至 [ADR 0033](docs/architecture/adr/0033-shared-asset-on-demand-delivery.md) 单一按需契约（不保留旧全量预挂载双轨开关），升级前须排空或显式停止旧契约在途作业，历史冻结快照与消息/报告引用保持可读不改写。
- **工程实证与未实测边界（诚实声明）**：本版共享资产全栈仅通过 GitHub Actions 隔离 Linux 环境工程实证（PostgreSQL 16、Docker 26+、单节点 kind Kubernetes 与双架构 OpenSandbox REA）。**独立人工标注留出集未交付**，自动识别结果保持「建议」层（分类质量门与真实传输字节节省比例保持 `unknown`）；**生产级 `BLOB_STORE=s3` 对象存储、多节点生产 Kubernetes 集群、真实远程 Worker 宿主机与真实模型质量收益均未实测**。
- 平台镜像摘要与运行时镜像清单以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，请勿以默认分支中的旧版随附清单代替。

## [0.8.11] - 2026-12-19

### 新增

- **验证对照检查观察模式与三维只读诊断**（#1697、#1702）。`VerificationEvidence` 支持可选严格字段 `control_check`（拒绝未知字段与 `proof_path`，非法输入返回可修正 `RepairFeedback`，单次拒绝不结束 Job）。`GET /findings/:id/evidence-trace`、`GET /findings/:id` 与 `GET /canvases/:id/facts/:nodeId` 在共享读取预算（按 2026-12-19 的 [criterion-evidence.ts](https://github.com/SummerSec/DeepSonar/blob/v0.8.11/apps/scheduler/src/domains/plan-protocol/criterion-evidence.ts) 为 8 MiB）内返回纯人工只读三维诊断 `control_check_diagnosis`，并在 Fact 与 Finding 详情页展示材料声明、留存附件完整性与独立结论/执行保证三栏结果。首期仅处于观察模式，不进入 Verify Prompt、不改写历史不可变 Fact、不阻断既有确认门禁；在缺少独立宿主执行结论来源前，`execution_assurance` 恒为 `not_attested`，诊断结论恒保持 `insufficient_evidence`，真实模型假阳性下降率收益保持 `unknown`。
- **研究地图只读暴露面树视图与脱敏目标流量聚合接口**（#1698、#1703）。在任务工作台「研究地图」页签内新增「执行图 / 暴露面树（`?map=surface`）」二级模式切换，保持八个一级页签不变。暴露面树严格分层展示覆盖前沿（五态保真，区分画布总数、筛选结果数与当前页条数）与目标流量观测；仅流量观测不计入覆盖分母、不回写 `canvas_coverage_items`。新增 `GET /canvases/:id/surface-traffic`（`tasks:read` 与同项目校验），仅聚合未软删除的 `traffic_class=target` 记录，并仅消费具备显式公开依据的可信模板（缺少此类来源时仅返回粗粒度合计与固定标准 HTTP 方法枚举，未知方法合并为 `OTHER`），绝不展开未确认路径或透出原始 query、Header、Cookie、Token 与正文；同步补强 `GET /canvases/:id/coverage` 同项目隔离校验。仅有 `tasks:read` 无 `findings:read` 时隐藏 Finding 层与数量，遇撤权或 401/403 立即清空旧数据并丢弃晚到响应。
- **显式按需串链组合入口与复合 Finding `derived_from` 关系**（#1699、#1704）。`emit_finding` 新增可选 `derived_from_finding_ids`（按 2026-12-19 的 [finding-derivation.ts](https://github.com/SummerSec/DeepSonar/blob/v0.8.11/packages/shared-types/src/finding-derivation.ts) 为 1–8 条去重 UUID），事务内校验同项目与当前画布/compose 冻结种子作用域，拒绝悬空、重复、自引用与跨项目引用并返回可修正 `RepairFeedback`，写入 `artifact_relations('derived_from')` 与同画布 `canvas_edges('derived_from')`，绝不改写来源发现状态；新复合发现独立走 Fact-first Verify。`GET /findings/:id` 只读投影同项目 `derived_from_findings`，Finding 详情页新增来源发现溯源区块。在任务发现与项目发现页，对具备 `tasks:write` 与 `findings:read` 且同项目权限的用户提供多选入口（按 2026-12-19 的 [composeTaskModel.ts](https://github.com/SummerSec/DeepSonar/blob/v0.8.11/apps/web/src/composeTaskModel.ts) 为 2–8 条发现）与「发起串链组合任务」按钮，仅跳转 `?compose=...&mode=chain` 预填表单，不自动提交，也不阻断普通任务默认完成路径。
- **群聊成员栏按 Hub 轮次折叠聚合与顺序数字编号**（#1709）。`GET /jobs` 列表返回 `parent_job_id` 以关联每轮 Hub 与派生子运行。任务群聊左侧成员栏按创建顺序为 Hub（`Hub #1`、`Hub #2`…）与同类 Agent（`@explore-1`、`@audit-2`…）分配稳定递增序号，并按 Hub 决策轮次聚合；进行中轮次默认展开，全部结束的历史轮次默认折叠进「历史轮次」。`@` 定向路由支持精确编号与唯一活跃角色简写，锁定草稿不可变接收者身份，禁止非待人工或历史 `@hub-N` 误转交至其他轮次，并在多同名活跃成员时给出带具体编号的可修正提示。

### 变更

- 同步 `v0.8.10` 随附的运行镜像清单与平台镜像摘要（#1707）。

### 升级注意事项

- 从 `v0.8.10` 升级时数据库基线仍为 `93`（零 schema 变更），无需重建数据库；升级前请备份并验证可恢复。
- 平台镜像摘要与运行时镜像清单以本版 GitHub Release 附件 `runtime-image-registry.json`（含 `platform` 段）为准，请勿以默认分支中的旧版随附清单代替。
- 本版未升级上游 OpenSandbox 组件，继续沿用 `#1645` 过渡基线；后续成组同步升级仍由 `#1693` 跟踪。

## [0.8.10] - 2026-12-19

### 修复

- **远端 Worker 下载镜像失败后可以按原记录回滚**（#1695、#1701）。升级会先保存原配置和数据卷的备份记录，再拉取目标 execd 或 Egress 镜像。重试和回滚都会核对停机前的来源。配置不符、缺少必要记录或无法确认数据安全时，节点保持停机，避免用错误的备份覆盖现场。
- **在停机前发现备份过大**（#1700、#1705）。更换远端 OpenSandbox Server 且需要备份持久卷时，先只读试打包。按 2026-12-19 的[维护升级与回滚规则](https://github.com/SummerSec/DeepSonar/blob/v0.8.10/docs/OPENSANDBOX_1_2_UPGRADE.md#维护升级中的-opensandbox-server-自动同步与回滚)，压缩后超过 64 MiB 会中止升级，Worker 继续运行。如果卷在预检后增长导致正式备份失败，只有原实例、配置、卷和失败记录都能相互印证时才可恢复。多节点回滚中断后可核对已恢复的节点并继续，不重复重建它们。
- **修复纯 IPv4 Linux 主机上受管 Docker 沙箱启动失败**（#1691、#1692）。仅在目标容器确认内核不支持 IPv6 后调整运行时配置，保留磁盘上的原配置。双栈继续启用 IPv6 防护，探测结果不明时停止启动。
- **任务详情区分模型排队、响应流损坏和自动压缩中断**（#1665、#1677、#1683、#1700）。Pi 主回复或自动摘要断流时，宿主记录原因并请求停止，不额外发起模型轮次。任务仍可能失败，不能据此判断上游是否已执行或计费。任务完成已获确认后，网关拦截后续主请求（#1674）。
- **群聊回复保留原来的人工请求**（#1670、#1671）。Hub 等待人工回复时，草稿绑定当时的请求。等待对象变更后不再静默改投。会话关闭时，系统区分写入前已拒绝和附件可能已写入的情况，避免重复投递。此次修复不会恢复此前结果未知的历史投递。
- PostgreSQL 就绪检查不再尝试登录已禁用的初装角色（#1663）。官方技能目录遇到限流时按上游提示延后检查，无法安全确定重试时间时暂停自动检查（#1678）。
- 修正流量审计对大响应的回传处理，避免仅因目标侧 TLS 中断就把没有记录丢失的会话判为不完整（#1669）。

### 界面

- 运行态势页集中展示核心指标、近期运行情况和优先待处理事项。改善键盘导航和刷新时的焦点保持，修复创建项目与快速启动表单的复选框、按钮错位（#1690）。

### 升级注意事项

- 从 v0.8.9 升级时数据库基线仍为 93。升级前请备份并验证可恢复，按[部署说明](https://github.com/SummerSec/DeepSonar/blob/v0.8.10/docs/ONE_CLICK_DEPLOYMENT.md)同步 Compose、`deploy/postgres-ready.sh` 和 `deploy/opensandbox/ipv6_support.py`。平台镜像摘要以本版 GitHub Release 附件 `runtime-image-registry.json` 的 `platform` 段为准。
- 自定义 Server 镜像须通过固定摘要和启动入口预检。请使用配套的 Egress 镜像，DNS 模式不提供 IP 层全隔离。内核支持 IPv6 但缺少 IPv6 NAT 时，需补齐内核能力。外部管理的 Server 和 Kubernetes 不使用此次 Docker 启动探测。
- 旧升级现场缺少必要回执时，新版不会补造记录。请保留原卷与升级目录，核对[受控升级和恢复说明](https://github.com/SummerSec/DeepSonar/blob/v0.8.10/docs/OPENSANDBOX_1_2_UPGRADE.md)后再操作。

## [0.8.9] - 2026-12-16

### 新增

- **从原消息和报告找回当时的文件**（#1649、#1650）。在任务群聊、会话记录、任务报告或单项报告里点开附件或引用，即可查阅当时的版本。目录更新、更改标签或重跑作业都不会改写已有引用。旧报告没有可核实的清单时，页面显示“引用版本未记录”。
- **按交付版本列出报告引用**（#1649、#1650）。报告作业通过 `mark_job_done.report_citations` 申报引用。调度器核对冻结输入，只把定稿保留的正文区块所申报的文件列入报告。挂载或读取文件不会自动产生引用。
- **跨实例保留项目历史**（#1649、#1650）。选择任务记录会带走人工消息和已交付的任务报告正文，选择单项记录还会带走已交付的单项报告。导出默认只带文件引用。要在新实例打开原件，导出时须明确选择携带原件。导入按来源实例、项目和版本建立归档副本，不重发消息，不激活文件。选带的原件缺失或校验失败时，导入停止。

### 变更

- 普通目录只提供活跃资产的当前版本。归档后，有权访问的成员仍可从原消息或报告查阅。隔离资产不能归档或删除。预览和下载均校验完整文件的长度与 SHA-256，以发送前最后一次复核的状态为准。复核时资产已隔离，所有版本均拒绝返回正文。之后的隔离不会中断已经开始的传输，也无法追回已下载的副本。
- 同步 `v0.8.8` 随附的运行镜像清单和平台镜像摘要（#1658）。

### 升级

- **数据库基线从 92 升至 93**。新增报告引用、固定来源和实例标识。已有非空数据库须先备份并验证可还原，再按受控升级流程检查并重建候选库。启动时不自动迁移。下载原件需要调度器的临时目录可写且空间足够。
- **项目包的 `tasks` 模块更新为 v3**。使用旧版任务模块的包不能直接导入。交付前请核对预览中的消息、报告和原件范围。查阅历史原件需要相应业务记录读权限和 `assets:read`，平台来源还受项目开关限制。导出原件另需 `assets:read`，导入原件另需 `assets:write`。详见[查阅和迁移规则](https://github.com/SummerSec/DeepSonar/blob/08996263e652bb5a6c531980bf02552e926620f4/docs/SHARED_ASSET_BLOB_STORE.md#跨实例带走引用或原件)。
- 核对本版平台镜像时，请使用本版 GitHub Release 附件 `runtime-image-registry.json` 的 `platform` 段。

## [0.8.8] - 2026-12-15

### 新增

- **受控维护升级自动同步 OpenSandbox Server 与停机卷备份回滚**：`deploy/platform-upgrade-opensandbox.mjs`、`deploy/platform-upgrade-maintenance-host.mjs` 与 `deploy/platform-upgrade-nodes.mjs` 将本地 Compose 与受管远程 Worker 的 Docker `opensandbox` 服务纳入受控维护升级（`deploy.sh` / `deploy.ps1` `upgrade apply` 与 `upgrade auto`），从已校验目标 `DEEPSONAR_SCHEDULER_IMAGE` 的无网只读容器读取官方不可变 `OPENSANDBOX_SERVER_IMAGE` 并与实际运行容器 `Config.Image` 比对（不修改 `deepsonar.registry/v2` 目录结构；显式排除 `AGENT_MODE=fake`、非 `opensandbox` provider、无 `opensandbox` 布局与外置 Kubernetes，对进程环境变量覆盖、自定义私有镜像 pin、缺失 `/var/lib/opensandbox` 挂载或运行容器与 `.env` 不一致均 fail closed）：
  - **本地 Docker 宿主机**：仅摘要变化时执行预拉、停业务服务后经 `assertNoActiveOpenSandboxSandboxes` 鉴权只读分页确认无活动/未知状态沙箱、停机只读打包 `/var/lib/opensandbox` 并校验 SHA-256 与路径安全、更新 `.env` 执行 `opensandbox-resource-preflight` 与健康就绪核验；回滚经同文件系统暂存解包、写权限实测与 SQLite `PRAGMA integrity_check` 后逐条切回（切回与回移同时失败时保留 `.deepsonar-restore-prev-*` 与原文件字节并持续阻断启动）。
  - **受管远程 Worker**：在 `prepare` 阶段对 `opensandbox` 与 `opensandbox-resource-preflight` 写入目标摘要 overlay、停服后备份 `/var/lib/opensandbox` 并写入绑定回执（`backup` / `unchanged` / `no_volume` / `fresh`）、先执行预检再启动并核验运行镜像摘要；回滚缺失备份目录或回执且无容器未离开源镜像正面证据时在 `compose up` 前阻断，恢复同样经暂存目录 SQLite 完整性校验与逐条切回。
  - 已接入 `pnpm ci:unit:platform-upgrade-maintenance`（含离线本地与远程 Worker 回归）及 `pnpm ci:integration:platform-upgrade` 的 **Linux 本地 Docker 隔离非空 SQLite 卷** `1.3.0 → 1.3.1 → 失败保原卷 → 暂存回退 1.3.0` 回归（不覆盖真实远程 Worker、Windows、Podman 或生产实机验收，#1655）。

### 变更

- **统一标签页与站内蓝鲸图标并适配深浅外观**：`apps/web/public/favicon.svg` 与 `apps/web/src/components/DeepSonarMark.tsx` 复用同一份圆润蓝鲸声波 SVG，移除旧版内联底板与尺寸覆盖，深色外观消除固定近白高光块并同步 `docs/UI_DESIGN_SPEC.md`（#1652）。
- 同步 `v0.8.7` 内置运行镜像清单与平台镜像 digest 引用（#1651）。

### 修复

- **观测沙箱事务外销毁、清理围栏跨事务强绑定与热路径外键锁冲突收紧**：将 `destroyObservedRuntime` 的有界沙箱销毁移出第二阶段事务（先在首事务提交旧凭据撤销与带唯一 `prepare_id` 的 `host_cleanup=pending` 围栏，释放数据库连接与 `canvases` / `jobs` / `worker_sandbox_leases` 行锁后再执行销毁，第二事务重核同一份 pending 围栏与最新 `job.runtime_process` 观测审计未变化后结清，围栏缺失、被替换或出现更新观测时拒绝用旧返回值收口并保留未确认状态，独立 `unknown` 效果保持不变），保持 `DEEPSONAR_DB_POOL_MAX` 默认值 `10` 不变并在隔离 PostgreSQL 中以 `max=1` 单连接池验证消除重入自锁；同步将高频热路径（Gateway 准入/签发、续做预算、Attempt 效果登记、进程观测与失败收口）对 `jobs` / `job_attempts` 的行锁由 `FOR UPDATE` 调整为 `FOR NO KEY UPDATE`，避免上述已覆盖热路径与并发 `traffic_evidence_records` 外键写入（`FOR KEY SHARE`）直接冲突（已在隔离 PostgreSQL 验证指定并发外键写入不阻塞，不宣称消除所有宿主机与锁序的 `40P01`，也不替代生产实测，#1654）。
- **Dispatcher 失败路径先清理已观测沙箱再推进 Plan v2**：新增 `destroyObservedRuntimeBeforeFail` 与 `finishObservedRuntimeCleanupInTx`，使 Dispatcher 在 `failExecution` 标终态前先对已观测活跃沙箱执行围栏与事务外销毁，并在 `failExecution` 同事务内、`advancePlanTaskAfterTerminalJob` 之前完成 `agent_run` 结算；已确认清理的子任务失败按精确 `task_failed` 与 `stopped_job_id` 记录（不再误报为 `unknown_external_effect`），真实销毁失败或围栏过期仍保留 `unknown` 与 `unknown_external_effect`（#1654）。
- **OpenSandbox PTY 未建连握手瞬态失败有界重试**：新增 `isRetryablePtyConnectFailure` 与 `openOpenSandboxPtyWithConnectRetry`（最多 3 次、退避 250ms / 750ms）并接入 `opensandbox-sdk-client.ts` `runAsync`，严格限定仅在 `phase="connect"`、`connection_lifetime_ms=null`（未建连、未发送 stdin）、非宿主主动终止/关闭且旧 PTY 已收到 `DELETE` 2xx 确认清理时重试；`create_error`、未确认清理与已建连 `phase="stream"` 保持严格不重试（本修复仅覆盖未建连握手重试，不关闭 #1339 或 #1309，#1654）。

### 升级

- **数据库基线与 `v0.8.7` 保持一致（Schema 92）**：本版本未修改 `database/schema.sql` 与 `SCHEMA_VERSION`；已处于 `v0.8.7`（Schema 92）的实例可按同基线不可变平台镜像方式升级（无需重建表结构）；仍处于 Schema 91（`v0.8.5` / `v0.8.6`）及更早版本的非空库升级前仍须先备份、验证备份可还原，并遵循 `v0.8.7` 升级说明中的受控候选库重建路径与未验收边界。
- **OpenSandbox Server 自动同步与回退安全边界（#1655）**：从 `v0.8.8` 起，使用更新后的 `deploy.sh` / `deploy.ps1` 执行受控维护升级（`upgrade apply` / `upgrade auto`）会自动核对本地与受管远程 Worker 的 Docker `opensandbox` 镜像摘要，在镜像变更时按各自适配器路径完成停服备份 `/var/lib/opensandbox`（其中本地宿主机另在停服前执行鉴权只读分页无活动沙箱核查，远程 Worker 写入绑定备份回执并核验运行镜像）、摘要切换、资源预检及失败暂存 SQLite 回滚；仍使用旧版部署脚本或自定义私有 pin / 外置 Kubernetes 布局时不会自动切换。无论自动或手工操作，回退至 `1.3.0` 均必须恢复升级前已验证的 SQLite 备份，禁止让 `1.3.0` 读取已由 `1.3.1` 迁移的持久卷，详见 [OpenSandbox 升级专题](docs/OPENSANDBOX_1_2_UPGRADE.md)。
- 首次安装、升级与核对同版本不可变平台镜像 digest 时，须以对应 GitHub Release 附件 `runtime-image-registry.json`（`platform` 段）为准，勿依赖 tag 快照内的 `deploy/.env.example`。本轮工程验收在 GitHub Actions 隔离 Linux 环境（含单连接池清理、三种过期围栏、Plan v2 预清理、指定外键并发写入 PostgreSQL 回归，以及 Linux 本地 Docker 隔离非空卷 `1.3.0 ↔ 1.3.1` 升级回滚回归）完成，真实远程 Worker、Windows、Podman、生产宿主机部署与真实模型/OpenSandbox 生产流量未执行实测。

## [0.8.7] - 2026-12-15

### 新增

- **项目知识三视角就地维护（项目 / 任务 / 全局）**：新增跨项目全局知识目录接口 `GET /knowledge` 与任务关联知识只读接口 `GET /canvases/:id/knowledge`（在已接入集成测试与隔离浏览器用例范围内覆盖三视角查询、编辑、下架/撤销及任务固定历史版本与当前生效版本区分，后续编辑不改写用例覆盖的任务固定历史版本，不扩写为所有权限组合与全量历史搜索场景，#1609、#1642）。
- **已确认 `v0.8.3` 漏种实例官方业务源显式恢复**：新增平台级 `POST /skill-sources/official-skills/recover`（要求全局 `skills:write` 权限、拒绝项目受限主体、严格 `{ confirm: true, reason, dry_run? }`），仅限管理员显式执行且只适用于已确认受 `v0.8.2 → v0.8.3` 漏种影响的实例；事务 advisory lock 内核验无旧删除审计（仅作防误复活前置保护，不证明漏种、不用作自动诊断）及命名/仓库冲突后原子补建 `DeepSonar-Skills`（`f250...`）并继承平台与项目停用策略，审计失败整笔回滚；`DELETE /skill-sources/:id` 同步纳入同事务审计（#1588、#1609、#1640）。
- **发布间 Schema 同号异哈希 CI 与发版守卫**：新增纯 Node 无外部依赖守卫 `agent-harness/schema-version-guard.mjs` 并接入 `docs-freshness` 与 `release.yml` 预检，在发版前比对最近正式 `v*` tag 的 `database/schema.sql` 哈希与 `SCHEMA_VERSION`（当前实现按 SemVer 倒序遇首个更低版本即停止且不可读 tag 会跳过，不保证覆盖全部历史发布，后续守卫边界强化见 #1643，#1644）。

### 变更

- **Docker 路径 OpenSandbox Server 升级至 `1.3.1`**：将 Docker 路径四处默认 OpenSandbox Server 引用升级至官方 `1.3.1` 不可变摘要（纳入 Docker egress 宿主端口发布冲突换端口重试），补齐 Linux amd64/arm64 独立干净卷双版本对照试验与白名单失败诊断分类器；外置 Kubernetes Compose、SDK、execd 与定制 egress 基底保持 `1.3.0`（#1645、#1647）。
- **镜像清单权威口径、宿主 Compose override 与 `v0.8.2` 真实控制面演练**：明确同版本 GitHub Release 附件 `runtime-image-registry.json` 为权威清单、`deploy/runtime-image-registry.json` 为捆绑兜底；`deploy/deploy.ps1` 新增 `-ComposeFile` 参数并由升级控制器校验覆盖后 `backup` 命令保留 `--exclude-schema`；补齐 `v0.8.2` 真实控制面容器维护就绪、预激活回滚与受限角色备份恢复集成演练（#1609、#1640）。
- 同步 `v0.8.6` 内置运行镜像清单与平台镜像 digest 引用（#1638），并修订项目级目标对象台账架构提议 [ADR 0031](docs/architecture/adr/0031-project-surface-ledger.md)（提案状态，尚未实施，#1631、#1646）。

### 修复

- **递增数据库基线至 Schema v92 以消除同号异哈希拦截**：将 `SCHEMA_VERSION` 与 `database/schema.sql` 基线版本号由 `91` 递增至 `92`，消除 `v0.8.6` 修改 `database/schema.sql` 种子默认值未递增版本号导致的 `STRUCTURE_VERSION_ALIAS` 特定拦截（已发布的不可变 `v0.8.6` tag 保持不变，#1643、#1644）。
- **透明代理内存硬上限、真实 `mitmdump` 容器与 Provider 凭据隔离验收**：为 `deepsonar-egress` 启用 `stream_large_bodies`（默认 `16m`）流式分片采集与回传队列总字节上限 `_SHIPPER_MAX_QUEUE_BYTES`（默认 `32 MiB`），在 CI 补齐真实 `mitmdump --mode transparent`（`512m` 硬内存上限、`iptables REDIRECT`、24 MiB 大流式响应零 OOM）与真实加密/冻结 Gateway 凭据交付零泄露隔离回归（#1609、#1641）。
- **全链路待核实用量谓词对齐与人工续做对账**：承接 `#1627`，在 Plan 收口/恢复、人工续做与诊断投影全链路对齐 `gatewayUsageAwaitingVerification` 同源谓词（不按兄弟 Job 终态一刀切排除未知外部效果，不自动结算 `undecided` 效果）；在真实 PostgreSQL 中对管理员接口执行真实 HTTP 回归，报告可用性由 helper 直接验证，浏览器回归使用隔离 HTTP 桩（不宣称已验证报告路由真实 HTTP 闭环，#1624、#1639）。
- **项目知识维护页 5 处交互缺陷修复**：修复连续二次编辑未推进视图版本误报 `409`、历史只读版本误暴露编辑入口、刷新后已下架条目误显示「下架知识」、跨项目撤销回执隔离及返回目录后 `UndoBar` 丢失（#1609、#1642）。

### 升级

- **数据库基线由 schema 91（`v0.8.5` / `v0.8.6`）推进至 schema 92（#1643、#1644）**：本版本无新增表或列 DDL，仅包含 `v0.8.6` 引入的种子默认值变更（默认 `minVerifySeverity='medium'`、业务角色默认启用知识建议工具及 6 个内置角色知识闭环指令）。已有非空数据库升级前必须先备份、验证备份可还原，并按官方受控升级路径执行候选库重建（`deploy.sh upgrade check/apply` 或 `deploy.ps1 upgrade check/apply`）；不执行自动迁移。
- **目标修复版本与未验收路径边界（#1643）**：已发布的不可变 `v0.8.6` tag 不修改，`v0.8.5` 实例升往 `v0.8.6` 命中 `STRUCTURE_VERSION_ALIAS` 时不得绕过；目标修复版本为 `0.8.7`（Schema 92），但仓库当前完整隔离数据库演练仍从 `v0.8.2` 起步，**尚未在 CI 单独验收真实 `v0.8.5` 非空库 `91 → 92` 路径**。此外，现有受控重建回填路径（`schema-rebuild.ts`）会按新种子刷新 6 个内置全局角色提示词（未区分手工自定义；项目级覆盖与历史冻结 Job 快照保持不变），如生产曾自定义全局内置角色提示词请先导出备份。
- **OpenSandbox Server `1.3.1` 持久卷与回退边界（#1645、#1647）**：Docker 路径 OpenSandbox Server 由 `1.3.0` 升级至 `1.3.1`（上游含快照表 SQLite 迁移变更）。双架构 CI 对照试验使用独立干净卷，**未验证既有 OpenSandbox SQLite 持久状态的原地升级与备份恢复**；升级生产或远程 Worker 前必须先备份 OpenSandbox 持久卷，若需回退至 `1.3.0` 必须同步恢复升级前 SQLite 备份，禁止让 `1.3.0` 直接读取已由 `1.3.1` 迁移的持久卷。
- 首次安装、升级与核对同版本不可变平台镜像 digest 时，须以对应 GitHub Release 附件 `runtime-image-registry.json`（`platform` 段）为准，勿依赖 tag 快照内的 `deploy/.env.example`。本轮工程验收在 GitHub Actions 隔离环境完成，生产宿主机部署与真实模型效果未执行实测。

## [0.8.6] - 2026-12-14

### 新增

- **任务群聊、Pi 对话过程流与三层 Hub 人工消息协作**：任务工作台新增一级「群聊」页签并升级 Pi 客户端风格对话过程流（含流式工具输出与终态卡顿修复），优化全站状态语义层级、明暗主题与运行态势数据看板（#1611、#1630）；落地 `#1629` 三层 Hub 协作：非运行态发消息即时可见性联动、单次刷新去重与唤醒 `409` 细化（#1633）；支持人工消息双模式唤醒 Hub（`fresh` 新开干净 / `resume` 续接指定历史 Hub，群聊默认新开、终态 Hub 单聊默认续接，严格限定历史消息导入范围为 `selected_hub_only` 并按能力矩阵在 Pi 优先受限原生续接或如实降级摘录续接，#1636）；普通消息保持 `canvas_busy` 与 `waiting_human` 门禁不变，支持显式勾选 `parallel_dispatch: true` 在活跃 Worker 期间并行增派新方向并保留既有 `waiting_human` 与内核门禁（#1634）。
- **项目「数据」页升级、共享资产治理与默认知识能力增强**：业务角色默认启用 `submit_task_knowledge_suggestion` 与 `suggest_project_skills` / `record_skill_choice`（全局或项目角色 `platform_tools` 可显式设 `false` 收紧，`hub` 与系统角色维持禁用边界），并将默认自动验证级别 `minVerifySeverity` 调整为 `medium`（#1615、#1632）；升级项目「数据」页与共享资产发现管理，新增 `PATCH`/`DELETE` 共享资产元数据并发保护（独立 `sharedAssetMetadataEtag` / `expected_metadata_etag`）、同事务持久审计与锁序统一（先取 `shared-assets:<scopeKey>` advisory lock 再锁行防死锁，#1632）。
- **Control API `vulnology` 结构化契约与平台 CAS 锚定**：补齐 `emit_fact.verification.vulnology` 与 `emit_finding.vulnology` 有界 Zod 契约、可修正 `RepairFeedback` 与 Verify Prompt 投影隔离，门禁严格按选定独立支持 Fact 精确绑定平台 CAS 冻结清单区分 `proved` / `deduction_only` / `rejected`（#1615）。
- **架构提议 ADR-0031**：新增项目级目标对象台账架构提议 [ADR 0031](docs/architecture/adr/0031-project-surface-ledger.md)（提案状态，尚未实施，#1631、#1635）。

### 变更

- 同步 `v0.8.5` 内置运行镜像清单与平台镜像 digest 引用（#1608）。
- 明确首次安装与生产升级核对顺序：以对应 GitHub Release 附件 `runtime-image-registry.json`（`platform` 段）为准，维护前核对宿主 Compose 覆盖文件并在激活后验证新备份空库恢复（#1609、#1613）。

### 修复

- **Provision 前置检查点与重试/对账路径持久化网关预算回执**：在沙箱 `provision` 前置检查点、重试与启动对账路径持久化网关预算回执，防止新 Job 因前序失败或重启丢失已核实预算状态；本修复不自动回填或恢复 `v0.8.5` 及之前已缺账的历史 Job（#1618、#1620）。
- **画布收口门待核实用量谓词对齐与未决效果分列展示**：按 `NFR-REL-009` 对齐画布收口门待核实用量谓词，在 Web 清晰分列展示未决外部效果与待核实用量（#1624、#1627）。
- **沙箱就绪竞态、默认启动并发限流与跨 CLI 单条 Shell 命令超时**：修复沙箱冷启动就绪竞态，将 `maxConcurrentProvisioning` 默认值设为 `2`（显式库值 `null` 或 `PROVISION_CONCURRENCY=unlimited` 维持不限），并统一冻结跨 CLI（Pi/DSH）单条 Shell 命令超时 `shell_command_timeout_sec`（默认 `300s`，#1612）。
- **流量审计安全边界、游标分页与交互修复**：更新 `deepsonar-egress` 镜像不可变 digest 并改用微秒级稳定游标分页（#1626）；仅在显式授权 `target` 流量下留存 TLS 失败脱敏请求原文并补齐合成授权与脱敏安全回归（#1628）；分离项目创建流量审计与 TLS 解密开关并区分服务端观察审计（#1619）；兼容旧流量深链并解耦后过滤搜索窗口与展示排序（#1616）；补齐长连接分段留存与隔离夹具中 Addon/shipper 经 HTTP 上报至 Scheduler 入库的验收（不覆盖实跑 OpenSandbox 透明代理采集全链路、完整凭据交付与代理进程总内存，详见 #1609、#1625）。
- **Web 布局、Canvas Worker、镜像/知识/Token 与 Pi 诊断修复**：修复 Pi `clamp` 异常专属宿主错误码在序列化诊断投影中丢失（#1614）；修复 Canvas ELK Worker 异步回退、快速切离补刷与键盘焦点所有权回归（#1617）；修复镜像页过期覆盖、知识撤销失败与关闭状态、以及连续创建/轮换 Token 时 `SecretRevealRow` 遮罩状态继承（解决 `v0.8.4` 已知问题，#1621）；折叠流量审计告警区、统一设置页全尺寸自适应布局并修复发现表溢出（#1609、#1610）。
- **受控重建回滚与 Finding 研究隔离回归补齐**：补齐单隔离实例 `v0.8.2` 受控重建、预激活原库回滚与受限角色备份恢复数据库演练验收（其中 Scheduler / Web / Image Admission 使用占位容器，属隔离数据库与备份恢复演练，不代表真实控制面升级验收，#1623），以及历史单成员组、跨任务新候选与常规报告不改写历史验收（#1609、#1622）。

### 升级

- ~~数据库基线与 `v0.8.5` 相同（schema 91）：从 `v0.8.5` 升级属同基线不可变镜像更新，无需重建表结构~~（**事后更正，#1643**：`v0.8.6` 修改了 `database/schema.sql` 种子默认值而未递增 `SCHEMA_VERSION`，导致 `v0.8.5 → v0.8.6` 官方受控升级命中 `STRUCTURE_VERSION_ALIAS` 硬阻断；已发布的不可变 `v0.8.6` tag 不修改，遇此阻断不得绕过，目标修复版本为 `0.8.7` Schema 92，待对应非空路径验收）；从 `v0.8.4`（schema 90）及更早版本升级前必须先备份、验证备份可还原，并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`），不执行自动迁移。
- **新缺账预防与历史缺账边界（#1618、#1620）**：本版本仅防止升级后新建/新执行的 Job 在 provision 失败、重试或对账路径丢失网关预算回执，**不会自动修复或补齐 `v0.8.5` 及之前已经缺账的旧 Job**，不得将本修复误读为升级后即可救回历史缺账任务。
- 平台默认行为变更：未落库覆盖 `maxConcurrentProvisioning` 的旧部署升级后按默认值 `2` 生效（如需不限可显式配置库值 `null` 或 `PROVISION_CONCURRENCY=unlimited`）；业务角色默认启用 `submit_task_knowledge_suggestion`、`suggest_project_skills` 与 `record_skill_choice`，默认自动验证级别 `minVerifySeverity` 调整为 `medium`（均可通过全局或项目角色配置收紧或调整）。
- 首次安装、升级与核对同版本不可变平台镜像 digest 时，须以对应 GitHub Release 附件 `runtime-image-registry.json`（`platform` 段）为准，勿依赖 tag 快照内的 `deploy/.env.example`。本轮工程验收在 GitHub Actions 隔离环境完成，生产宿主机部署、真实控制面升级演练、OpenSandbox 透明代理采集全链路及真实模型效果未执行实测。

## [0.8.5] - 2026-12-14

### 新增

- **Plan v2 自主 DAG 编排与人工签收门解耦（Schema v91）**：新增 `ADR 0030`，将 Plan v2 DAG 编排与人工签收门解耦，区分目标来源 `origin`（`user` / `scheduler_default`）与独立开关 `require_operator_attestation`；无持久化目标且无历史 v1 或损坏记录时，Hub 可在多阶段依赖场景下按项目规则派生的默认预算自主启用 Plan v2 并在 `submit_plan` 事务内原子落库，同步更新任务总览计划投影与官方编排 Skill 目录（#1589、#1591）。
- **Canvas 大图 Web Worker 布局、语义聚合 LOD 与导图导航升级**：拆分 `CanvasView` 子模块并修复单节点展开预算截断与折列重叠；将 ELK 自动布局迁入单例 Web Worker 并接入 `React.memo` 与零重渲染悬停高亮；新增三档节点尺寸分化、语义聚合簇投影、三档缩放 LOD 与圆角正交边；接入触控板默认操控、键盘树导航、定位高亮搜索、视口锚点补偿与因果面包屑（#1593、#1594、#1595、#1601）。
- **流量审计多选范围筛选、一级页签与运行镜像列**：在任务、项目与全局流量审计三入口支持 `project_ids` / `canvas_ids` / `job_ids` / `attempt_ids` 多选范围筛选、级联名称分面与 `sort_dir=asc|desc` 时间排序；任务工作台新增一级「流量审计」页签（`tab=traffic`）；任务运行列表投影冻结镜像 key 并展示镜像列（#1602、#1606）。

### 变更

- 同步 `v0.8.4` 内置运行镜像清单与平台镜像 digest 引用（#1592）。
- 默认开启官方业务源 `DeepSonar-Skills` 自动更新，补齐项目白名单 `auto_update` 字段，重构 Web 模块源卡片与 Switch 开关交互，并修复运行时镜像页拉取后状态未刷新及历史拉取记录误导问题（#1600）。

### 修复

- **流量回传 502 / 413 / 断连恢复、入库幂等与代理早响应保护**：将流量审计入库请求体上限提升至 16 MiB（核对 `TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES`），sidecar 改为 `http.client` 分块发送读取早响应、按字节预算分批、对 `413` 及大包 `502`/断连二分重传与单条元数据降级探测，并对瞬时故障有界重入队；Scheduler 入库按 `(job_id, attempt_id, seq)` 核对归属、显式 `observed_at`、请求响应元数据与正文摘要（配额截断行在 `summary_json.unpersisted_payload_sha256` 留存摘要），区分 `duplicates`、`degraded_duplicates` 与 `409 TRAFFIC_SEQ_CONFLICT`，并按 Attempt 租约单调水位对 `dropped_total` 去重；同步修复 Unix Socket 中继与 `deepsonar-gateway-proxy` 上游早回错误（含 `flushHeaders` 与 `req.pause()`）被截断或改写为 502 的问题，并细化 sidecar TLS 握手错误分类与 `AsyncSession` 连接池复用（#1602、#1603）。
- **周期备份限定排除非 `public` schema**：生产 Compose 周期备份改为查询全部非 `public` 非系统 schema 并按完整双引号字面标识符逐行传入 `pg_dump --exclude-schema`，避免因维护重建暂存 schema（如 `deepsonar_rebuild_src`）权限报错导致备份容器循环重启，同时保留 `public` 内 `pg_trgm` 扩展与严格新建空库还原一致性（#1597、#1604）。
- **历史凭据目录退役 CLI 归一化与精准 `SCHEMA_DRIFT` 识别**：在持久化 `credentials.model_catalog_json` 读取边界与跨 Schema 重建脚本中修剪已退役 CLI 标识并保持新写入严格校验，仅凭 PostgreSQL `42703` 缺列错误识别 `SCHEMA_DRIFT`；未绑定共享凭据按最终有效 CLI 匹配自动发现结构化模型，且默认 CLI 偏好仅用于打破平局（#1598、#1605）。
- **离线升级配置预检兼容 `gateway` 与 CLI 无关凭据**：修复离线升级配置预检误拒 `agent_cli` 为空的 `gateway` 与 CLI 无关凭据并补充回归测试（#1596、#1599）。
- **Web 全屏详情抽屉、报文换行与普通 HTTP 页面人工消息修复**：修复全屏详情抽屉侧栏遮挡、元数据阴影、重复复制按钮与浅色边框，修复流量报文详情溢出不换行并补充时间升倒序切换，兼容非安全上下文普通 HTTP 页面发送人工消息并补齐管理 CLI 请求回复（#1602、#1606）。

### 升级

- 数据库基线由 schema 90（`v0.8.4`）推进至 schema 91（#1589、#1591 扩展 `canvas_plan_objectives` 并支持从旧版受控重建原子回填历史 `plan_objective`；#1598、#1605 在重建路径同步清理 `credentials.model_catalog_json` 中的退役 CLI）。已有非空数据库升级前必须先备份、验证备份可还原，并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`）；不执行自动迁移。
- 已修复离线配置预检误拒 CLI 无关凭据（#1596、#1599）与周期备份触碰维护暂存 schema 权限报错（#1597、#1604）。本轮工程验收均在 GitHub Actions 隔离环境完成，生产宿主机部署与真实外部流量未执行实测。

## [0.8.4] - 2026-12-13

### 新增

- **Canvas 显式覆盖前沿（Schema v90）、Plan v2 收敛模式与带前提负向 Fact**：新增 `canvas_coverage_items` 定列骨架表（复合外键绑定项目与画布、`(canvas_id, item_key)` 唯一约束、五态 `CHECK` 与 `evidence_fact_id`/`source_job_id`/`last_job_id` 三条 FK 前导列索引）；在 `CompletionPolicy` 扩展用户 CAS 锁定的 `convergence_mode`（默认 `reachability` 零额外负担，显式 `coverage` 模式未清零且预算未耗尽时附加 `coverage_frontier_incomplete` 收口阻断，绝不绕过 `goal_review` 与独立 Verify 硬门）；新增受治理 `upsert_coverage_items` / `list_coverage_frontier` 与 `GET /canvases/:id/coverage` 分页接口；在 `emit_fact`、`Artifact` 与画布图投影全链路透传严格 `preconditions` 前提边界，并明确任务重试与硬删除在 `wipeCanvasRuntimeData` 同事务清空本画布覆盖前沿、失败回滚完整保留旧行与引用（#1579、#1585）。
- **增量新息读图、前缀缓存稳定化与轮次缓存趋势**：新增受治理 `graph_query(kind="delta", since_revision)`，在单个 `REPEATABLE READ READ ONLY` 快照事务内按 `revision` 递增分页交付增量变更（含人工处置 `meta` 变更记录与时间兜底），严格按 `delivered_revision` 推进水位，未完页与重同步响应禁发 `hub_decision_revision` 且绝不回退跨快照重读；稳定提示词静态前缀与画布确定性序列化；基于 Gateway 用量账本暴露单任务轮次上下文与缓存趋势视图（#1580、#1583）。
- **DeepSonar-Vulnology 生产化收口**：将 `deploy/Dockerfile.scheduler` 切换至含 `amd64`/`arm64` 双架构的 `node:24-bookworm-slim` 并内置离线编译的 Lean 4 `vulnology` 二进制，维持默认观察模式（`DEEPSONAR_VULNOLOGY_ENFORCE=false`），补齐观察期 Prometheus 指标、报告与 Web Finding 详情只读投影，并在构建期与 CI 双架构原生矩阵接入常驻 `serve` 客户端冒烟验证（#1581、#1582）。
- **Web 交互原语、Kubai Icons 与多页布局重构**：重构下发任务、配置中心、流量审计与多页面布局并精简文案，集成统一交互原语组件与 Kubai Icons 规范（#1577、#1584）。

### 变更

- 同步 `v0.8.3` 内置运行镜像清单与平台镜像 digest 引用（#1586）。

### 修复

- **旧库直接升级补齐官方 `DeepSonar-Skills` 业务源**：修复仍在 `v0.8.2`（schema `88`）及更早版本的非空库直接升级执行基线重建时漏种独立业务源 `DeepSonar-Skills`（`f250e774-d237-57e4-847c-4800722f88ee`）的问题。仅当本次重建实际将旧内置源 `f150e774-d237-57e4-847c-4800722f88ee` 从 `DeepSonar-Skills.git` 改指向 `DeepSonar.git` 时，以单条原子 `DO` 块补建 `DeepSonar-Skills` 并继承平台停用/隔离状态与 `project_skill_sources` 的项目级停用行；旧内置源已删除、已完成解耦或存在同 ID/同名/同规范仓库别名时不补建、不复活（#1587）。

### 升级

- 数据库基线由 schema 89（`v0.8.3`）推进至 schema 90（#1579 新增 `canvas_coverage_items` 定列骨架表及 5 条索引）。已有非空数据库升级前必须先备份、验证备份可还原，并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`）；不执行自动迁移。
- **两类已有实例的官方 Skill 源升级边界**（已发布的不可变 `v0.8.3` tag 不修改）：
  - **仍在 `v0.8.2`（schema 88）的非空库**：直接升级至 `v0.8.4`（schema 90）并执行受控重建，已通过同 SHA 隔离 PostgreSQL 回归验证，可同时获得 `DeepSonar-Builtin`（`f150...`）、`DeepSonar-Skills`（`f250...`）与 `canvas_coverage_items` 表，并保留管理员既有平台/项目停用与删除状态。**早于 `v0.8.2` 的历史版本**仅在保留可识别旧 `f150...` 源（`DeepSonar-Skills.git` / `main`）的条件下走同一补建分支，本版本未对各更早历史版本逐一执行实库验收。
  - **此前已由 `v0.8.2` 升级至 `v0.8.3` 的受影响实例**：本版本**不提供**自动或受控恢复入口，相关恢复能力尚未实现与验收（旧 `f150...` 已改指向 `DeepSonar.git`，不得凭缺行推断复活；历史背景记录见已关闭的 #1588）。手工调用 `POST /skill-sources` 登记（`apps/scheduler/src/domains/skill-source/registration.ts:43-66`）**不是**恢复官方种子的同义词：有同规范身份时复用旧行，否则以随机 UUID 插入并按表默认落为 `quarantined`、`enabled = false`、`auto_update = 'default'`，不会恢复原官方固定 ID 与自动更新默认设置。
- 控制面 `deepsonar-scheduler` 镜像基础层切换为 `node:24-bookworm-slim`（`linux/amd64` + `linux/arm64`）并内置 `vulnology` 二进制；默认维持观察模式（`DEEPSONAR_VULNOLOGY_ENFORCE=false`）。真实模型召回率与上游 Provider 缓存命中收益未实测，保持 `unknown`。

### 已知问题

- **Web 撤销浮条与连续生成 Token 遮罩状态（#1584）**：`UndoBar` 在撤销归档请求返回前即显示已恢复且项目知识页未绑定关闭回调；`TokensPanel` 复用同一个 `SecretRevealRow` 时，在未关闭卡片情况下连续创建/轮换 Token 不会自动重置显隐状态。上述两项交互回归暂未在本版本修复。

## [0.8.3] - 2026-12-13

### 新增

- **Skill 源解耦与按源自动更新**：解耦官方内置编排目录（`DeepSonar-Builtin`）与受信任业务仓库 `DeepSonar-Skills.git`，新增 `skill_sources.auto_update`（`default` / `on` / `off`）三态策略与 `PATCH /skill-sources/:id/auto-update` 平台接口；受信任且启用的 Git 源支持自动同步、校验后原子发布新 CAS manifest 快照并纳入上游新增模块，Web 模块源卡片新增自动更新切换入口（#1569、#1571）。
- **项目级受管流量审计与 TLS 解密显式授权**：支持创建项目时显式授权开启受管流量审计与 TLS 解密策略，并修复 OpenSandbox 标签规范化问题（#1567、#1568）。

### 变更

- **彻底停用 Claude Code 并默认采用 Pi**：将新 Job 治理 CLI 收敛为 Pi（默认）与 DSH（历史 Claude Code / Codex / OpenCode 归档仅只读查看）；同步改造 Magpie 模型多选交互（默认不全选、批量全选/仅选路由组/反选/全不选、`group/` 与 `auto/` 路由组识别、网关地址自动规范化及同源重定向诊断）与全站 UI 文案、市场/审计重命名、设置页宽屏布局和镜像市场工具栏（#1566）。
- **受控升级 Pi Agent `1.6.1 → 1.10.0`**：同步隔离运行清单、锁文件、镜像钉选、预算守卫、原生会话版本白名单与一致性门禁至 `@earendil-works/pi-coding-agent` `1.10.0`（DSH 保持 `0.2.2-rc.1`）（#1572、#1573）。
- 同步 `v0.8.2` 内置运行镜像清单与平台镜像 digest 引用（#1565），并同步 `architecture-doc-sync` 与 `deepsonar-management` Skill 规则及黑盒两阶段任务下发检查清单（#1564、#1570、#1575）。

### 修复

- **Web 多屏响应式适配与项目侧边栏导航恢复**：在桌面侧边栏与移动端抽屉恢复带图标的「当前项目」二级导航，并为项目顶栏全部 7 个标签补齐图标、溢出渐隐与激活标签自动滚入视野；将发现与运行页统一迁移至公共 `FilterBar` 并清理废弃 `FilterCountBar` 与表头内联筛选样式；修复运行队列与镜像市场移动端横向溢出、项目报告与发现详情窄屏挤压、Agent 配置区容器查询适配与浅色紫色/指令框对比度、独立下拉双层边框、用量账本明细表窄屏裁切，以及任务工作台事实/发现/运行移动端卡片视图（#1574）。
- **画布协作来源角色与 `task_result` 契约修复指引**：在初始画布快照、图查询投影与增量广播中补齐归一化 `source_role` 并区分跨角色线索交接语义；为 `task_result` 契约校验拒因补齐精确字段路径与 `RepairFeedback` 修复指引（#1575）。

### 升级

- 数据库基线由 schema 88（`v0.8.2`）推进至 schema 89（#1569、#1571 在 `skill_sources` 新增 `auto_update` 列并解耦 `DeepSonar-Builtin` 与 `DeepSonar-Skills` 种子记录）。
- 已有非空 `v0.8.2`（schema 88）及更早版本数据库升级前必须先备份、验证备份可还原，并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`）；不执行自动迁移。

## [0.8.2] - 2026-12-13

### 新增

- **Hub 编排强化（阶段一）**：新增 Hub 语义乐观锁、收口门补齐、软超时预警与官方编排 Skill（#1543、#1558）。
- **DeepSonar-Vulnology 形式化验证内核**：接入常驻 Lean 4 验证服务与试用兼容观察模式、Profile 强制门禁及可修正拒因闭环（#1553）。

### 变更

- 承接 `v0.8.1`（因 `chrome-audit` 临时 ACR 登录鉴权失败及 `release-publication-state.mjs` 默认 1 MiB `maxBuffer` 限制未创建 Release，保留原 tag 不动），完整交付 `v0.8.0` 以来的全部新增功能与清理改动，包含统一多协议网关（Magpie 风格）与 CLI 无关 Provider 凭据重构（#1554、#1557）及死代码与归档产物清理（#1556）。
- 同步 `v0.8.0` 内置运行镜像清单与平台镜像 digest 引用（#1561）。

### 修复

- 将 `agent-harness/release-publication-state.mjs` 分页查询 `gh api` 的 `maxBuffer` 提升至 64 MiB 并补充超 1 MiB 回归单测，修复仓库 Releases 响应超 1 MiB 时抛出 `release_list_lookup_failed` 导致正式 Release 无法发布的问题（#1562）。

### 升级

- 数据库基线与 `v0.8.0` / `v0.8.1` 相同（schema 88）：从 `v0.8.0` 升级无需重建表结构；从 `v0.7.7`（schema 85）升级需先备份、验证备份可还原并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`），不执行自动迁移。

## [0.8.1] - 2026-12-13

### 新增

- **统一多协议网关（Magpie 风格）与 CLI 无关 Provider 凭据重构**：新增多协议 `gateway` Provider（推荐搭配 Magpie 网关）并保留单协议 `anthropic`、`openai`；支持 `agent_cli = null` 的跨 CLI 共享凭据并在 Job 冻结阶段按目标 CLI 与模型自动选择协议（Anthropic Messages / OpenAI Responses / OpenAI Chat Completions）及合成运行配置；支持 `GET <root>/api/hello` 探测 Magpie 网关标识与 `/v1/models` 路由组（`group/*`）及模型目录同步；重做 Provider 设置界面为极简首屏表单，突出「网关地址 + 密钥 + 一键连接拉取模型 + 默认模型 / 路由组 ID + 全部同步模型 / 仅启用已选模型」并将并发配额、作用域与自定义请求头折叠至高级选项（#1554、#1557）。

### 变更

- 清理无生产调用死代码、历史 OpenSandbox PoC、#752 试运行产物与归档文档（#1556）。

### 升级

- 数据库基线与 `v0.8.0` 相同（schema 88）：从 `v0.8.0` 升级无需重建表结构；从 `v0.7.7`（schema 85）升级需先备份、验证备份可还原并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`），不执行自动迁移。

## [0.8.0] - 2026-12-12

### 新增

- **Canvas 级不可变只读工作区快照与分析缓存层**：新增 `workspace_snapshot_blobs`、`canvas_workspace_snapshots`、`job_workspace_snapshots` 三张独立表与三类只读快照（`source_baseline`、`build_and_index_cache`、`analysis_context`），支持统一权限判定、持久化前路径/符号链接/硬链接/凭据硬拒、撤销立即阻断新交付（不声称收回已读副本）、`review`/`verify` 独立盲审与来源隔离、多卷 `:ro` 挂载、Hub Intent 显式选版、第三层 CAS BlobStore 确定性 GC、任务运行页「工作区快照」Web 管理面板与合成冷启动基准清单（#1512、#1548、#1551）。Kubernetes 模式对工作区快照保持 fail closed，真实模型与真实仓库召回收益保持未验证（`unknown`）。
- **受管授权环境网络流量审计（阶段一与阶段二）**：新增网络流量审计策略、采集会话与统一证据表（`project_traffic_audit_policies`、`traffic_capture_sessions`、`traffic_evidence_records`），提供任务/项目/全局三入口浏览视图、保留与清理机制，以及 sidecar 实时回传闭环与 DNS/非 HTTP 协议采集（#1484、#1529、#1546、#1547）。
- **Pi `thinking_only` 同 Session 有界纠偏**：当非只读 Pi 运行在 `agent_settled` 遇到 `thinking_only` 无输出响应且完成门未接纳时，复用 `recoveryGuard` 与 `completionGate`（缺省守卫 fail closed）在同一 Session 内执行有界短纠偏（连续上限 2 次、单次运行总上限 6 次）；不解析 `thinking` 块内私有 XML 工具标签、不扩容预算、不覆盖未解决上游错误，并保持 `empty` 与 DSH 零重试（#1545、#1549）。
- **运行时沙箱与工具链治理**：扩展 `kali-minimal` 工具链并分离沙箱默认资源配置与平台硬上限（#1534、#1550）。
- **Web 运行态势与品牌视觉升级**：统一业务图标、明暗光感与动态画布、重做运行态势视图，并采用 1A 方案精修原版鲸鱼品牌标志与网站图标（#1535、#1544）。

### 变更

- 同步 `v0.7.7` 内置运行镜像清单与平台镜像 digest 引用（#1542）。
- 补全第三方开源产品、仓库引用与许可证清单（#1552）。

### 升级

- 数据库基线由 schema 85（`v0.7.7`）推进至 schema 88（#1529 新增网络流量审计三表至 v86，#1548 新增 Canvas 工作区快照三表至 v87，#1551 扩展三类只读快照与 `(kind, mount_path)` 约束至 v88）。
- 已有非空 `v0.7.7`（schema 85）数据库升级前必须先备份、验证备份可还原，并按受控升级手册执行基线重建（`pnpm db:rebuild -- --plan` / `--apply`）；不执行自动迁移。

## [0.7.7] - 2026-12-12

### 修复

- 补齐离线升级配置预检器 `ROW_KEYS` 中缺失的 `global_settings` 与 `projects` 7 个公平调度列，并增加与 `database/schema.sql` 整表列对齐的回归守卫，修复跨版本受控升级预检误报 `UNKNOWN_OR_REMOVED_FIELD`（#1538、#1539）。

### 升级

- 数据库基线与 `v0.7.6` 相同（schema 85）：从 `v0.7.6` 升级无需重建表结构；从 `v0.7.4`（schema 83）升级需先备份并按受控升级流程执行基线重建。

## [0.7.6] - 2026-12-12

### 变更

- 承接 `v0.7.5`（因发布阶段 `release_assets_conflict` 未上传 Release 附件，保留原 tag 不动），完成包含 `v0.7.4` 以来全部修复与运行镜像的完整正式发布。
- 同步 `v0.7.5` 内置运行镜像清单与平台镜像 digest 引用（#1532）。
- 重整全仓文档导航、架构视图与运行契约，归档历史方案（#1533）。

### 升级

- 数据库基线为 schema 85（与 `v0.7.5` 相同；上一完整正式版 `v0.7.4` 为 schema 83，由 #1471、#1515 推进至 85）：从 `v0.7.4` 升级需先备份并按受控升级流程执行基线重建；本版相对于 `v0.7.5` 不修改表结构。

## [0.7.5] - 2026-12-11

### 修复

- 修复 PostgreSQL 微秒级游标分页，避免 Jobs、Facts、Events 枚举漏项、重复或无法终止；旧精度游标显式返回 `INVALID_CURSOR`，Web 端重置到第一页（#1517、#1524）。
- 修复完成恢复对活动网关请求的证据抖动，避免正常 Job 被误杀（#1518、#1523）。
- 按 Job 类型裁剪 capabilities Schema，非 Verify Job 不再暴露 `verdict/missing_evidence`（#1520、#1525）。
- 将 repair usage pending 等待与单次 HTTP 超时分离，保留 Job 级截止时间与退避（#1519、#1526）。
- 修复 DSH 仅输出 thinking/empty stop response 时被误判为未观察到完成（#1521、#1522）。

### 升级

- 数据库基线与 v0.7.4 相同；本版不修改表结构，已有部署无需重建。

## [0.7.4] - 2026-12-05

### 修复

- 定时开工按「有待执行 Job 的活动画布」取最早开始时间，一个画布里的大量 Job 不再遮住其他画布的期限；通知断线或读取中断后从持久记录重建定时，到期通知立即检查待执行队列并保留其他定时器（#1459、#1461）。
- 到期唤起只向正常认领入口提出请求：暂停、归档、已取消、运行镜像已撤销的 Job 都不会被启动，上一轮效果仍未结算的 Job 保持原状态、不会开第二轮（#1459、#1461）。
- 停止、结算与撤权绑定领取时的执行：先锁 Job，再核对当前活动 Attempt 与取消标志，Job 终态、Attempt、效果、快照与两类短期凭据在同一事务结算；迟到的异常、旧回调与已取消的执行只能结束自己（#1459、#1462）。
- 网关拒绝已结束 Job 的迟到旧凭据时只吊销该枚凭据，不误撤同一 Job 新一轮的凭据；画布推进前再核对一次终态，旧判定不会改写已提交的结果（#1459、#1462）。
- 工具预算到期的失败原因改为「工具未报告完成，事件静默超过时限。进程活性未知。」，不再把事件静默读成已确认挂死；稳定原因码不变（#1454、#1462）。

### 升级

- 数据库基线与 v0.7.3 相同（schema 83）：本版不修改表结构，已有非空 schema 83 数据库无需重建，也不自动迁移。

## [0.7.3] - 2026-12-04

### 新增

- 项目知识检索按项目与精确版本记账搜索命中：一条命中不是一次阅读，也不是一次采纳，三类计数分列显示；同一次检索重试不会重复计数，未进入授权范围的条目不会被记成命中（#1321、#1449）。
- 项目知识卡片、条目详情与版本列表的统计里增加该版本的搜索命中数，与阅读、确认采纳分开呈现；统计读取失败时三类计数一并置空，不报成 0（#1321、#1449）。

### 修复

- 完成回执的 `done` 落地门槛与接受判定同源：只有精确匹配的待核实网关用量可放行，其它未知外部效果仍然阻塞；接受后未观察到 `done` 事件时，诊断只说未观察到，不断言 commit 未执行（#1457、#1458）。
- 人工消息投递前显式校验活动 Attempt：没有活动执行轮次时不发送、不落回执；建立活动轮次后只发送一次，迟到发送不能把已判未知的消息改成成功（#1446、#1453）。

### 升级

- 数据库基线由 schema 82 升至 83，新增项目知识搜索命中记账表。已有非空 schema 82 数据库须先备份、验证可还原，并按现有手册执行受控重建；不会自动迁移。历史消息与知识记录不补猜轮次归属。

## [0.7.2] - 2026-12-04

### 修复

- 画布广播与直接消息只凭本次执行的投递回执对账。缺回执、上一轮回执或发送结果不明时保留未知，不把节点存在当作送达，也不自动重发。迟到发送不能把已判未知的消息改成成功；已注入不等于已读（#1446、#1448、#1450）。
- 任务成果有效且已有完成证据时，不会仅因用量尚待核实而阻塞完成；用量仍记为未知，原请求不会被重放（#1442、#1445、#1443）。
- 修复调度领取与并发建单的锁冲突，对事件写入的可重试数据库冲突做有限重试（#1314、#1431）。
- 项目知识卡片与版本区显示当前及历史版本各自的阅读和确认采纳数；搜索命中统计尚未随本版交付（#1321、#1435、#1447）。
- 导入导出和创建任务时按真实可用操作显示提示，避免要求用户查找不存在的开关（#1438）。

### 升级

- 数据库基线由 schema 81 升至 82。已有非空 schema 81 数据库须先备份、验证可还原，并按现有手册执行受控重建；不会自动迁移。隔离 PostgreSQL 已验证从 v0.7.1 备份还原及重建，保留历史消息、时间与附件引用，不补猜旧记录的执行轮次。

## [0.7.1] - 2026-12-03

### 新增

- 管理员可通过既有 Job 管理接口发起固定的内部只读状态摘要，并在创建时显式许可中断后续做一次（#1181、#1414）。隔离环境已验证 Pi 和 Claude Code 从原会话续做并沿用原预算和绝对截止时间；撤销、取消、清理无法确认或效果未知时拒绝续做。普通任务、外部目标和既有外部效果的重放不在本版范围。
- 项目知识支持按版本记录有依据的评价以及可恢复下架。仅搜索或阅读不算采纳；下架不等于物理删除。按项目和版本汇总展示命中、阅读、采纳与评价尚未在本版交付（#1321、#1391）。

### 修复与诊断

- 沙箱探活在固定期限内结束；超期返回的成功不会再触发凭据写入。已进入写入协议且结果不明时仍不自动重试（#1394、#1416）。
- 增加 PTY 断线的已知宿主归因与沙箱创建失败后的异步宿主观测。不改变派发、重试授权或资产释放条件；单次查询无残留不能证明旧请求不会迟到完成（#1339、#1398、#1309、#1400）。
- 修正调度领取与建单外键之间的项目行锁兼容性；补上领取入口遇锁跳过、释放后只建一个 Attempt 的隔离回归（#1314、#1399、#1419、#1423）。

### 升级

- 与 v0.6.29、v0.6.30 一样使用 schema 81，已是 schema 81 的部署不需要重建。v0.6.28 是 schema 80；较旧的非空数据库先备份并按既有受控重建流程预演，不会原地自动迁移。
- 发布、签名、镜像通道与清单以本版 GitHub Actions 正式产物为准；没有生产部署或真实模型验收结论。

## [0.6.30] - 2026-12-02

### 修复

- 沙箱冷启动不再被当成传输失败：私有文件协议在 write 凭据之前先做只读探活（`true`，不写文件），在同一个 15s 预算内退避重试，预算耗尽才按 `transport_unreachable` 失败；create 之后的未知写入结果仍不自动重试（#1394）。
- DSH 精确完成拒绝只在结构化终态来源下识别：`DSH turn ended: error: COMPLETION_ALREADY_ACCEPTED` 按已接受完成结算一次，经 process 路径或非完成码时仍判失败，不会把其它失败掩盖成接受（#1393）。
- 任务总览与发现列表：任务总览布局、主题对比度与下钻口径对齐，卡片计数与点击后列表使用同一判定集合（#1359）。
- 恢复链收紧：拒绝超时的 PTY 断点封存、拒绝仅有审计的 PTY 后继启动（#1181）。

### 新增

- 创建任务时可声明目标软件与版本，未声明时沿用项目默认环境并冻结进 Job 快照（#1320）。
- PTY 进程诊断补充连接存活时长：从建立连接到首次终止，未连接时记 `null`，不把观察/清理等待算进去（#1339）。

### 测试与 CI

- 新增真实 HTTP 并发查额度的回归：跑真实 Pi allowance 客户端，8 个并发任务各带 400KB 快照，断言 15s 客户端期限内拿到额度结果（#1260）。
- 内部只读摘要断点续做一次、Pi 与 Claude 只读 PTY 断点续接的回归（#1181）。
- 固定 APT 快照的元数据超时改为有界重试，镜像抖动不再让整轮 CI 变红（#1181）。

### 文档与治理

- `AGENTS.md` 规定 Issue 与 PR 的 `needs-human` 标签写法、撤回条件，并明确该标签不构成授权、评审通过或发布许可（#1388）。
- 记录 v0.6.29 发布结果与真实取证（#1402）。

### 升级与验收范围

- `SCHEMA_VERSION` 保持 81，`database/schema.sql` 未改动；本版为同 schema 升级，非空数据库不需要受控重建。
- 发布前按仓库口径在最终 SHA 上跑核心与专项门禁；本机无 PostgreSQL / 真实沙箱环境，相关行为以 GitHub Actions 结果为准。

## [0.6.29] - 2026-12-02

### 新增

- 项目知识按适用软件版本过滤（#1308）：条目以 `sw:<software>:<version>` 声明适用范围，判定只认 Job 冻结快照里的目标环境；命中不了的不返回，未声明或声明写错按「未知」处理，任一格式错误都不放宽成通用知识。
- 知识条目只读资格统计（#1344）：按独立根任务去重统计「建议下架」负评，成功评价时间与读取时间分离；启用日无平台记录时标 `provisional` 并置 `unproven`，只输出计数、不产出下架结论，不写库。
- 终态快照双写到 `job_snapshots`（#1313，schema 81，**第一阶段**）：状态变更与归档同一事务，归档只在快照内容变化时刷新。本阶段不改 allowance 查询、不清理历史终态行，读路径与历史数据完全不变；镜像准入的自动撤销仍直接更新状态、不写归档，因此 `job_snapshots` 不能当成完整终态历史。
- allowance 拒绝按族计数（#1353），provision 失败留下可检索诊断（#1310）并记录本地是否留存 sandbox 句柄（#1347）。

### 修复

- 语义去重（#1319/#1328）：保留中文 token 并按二元组比较；位置与分类不得单独越过阈值，避免无关条目被合并。
- Reaper 判据（#1305/#1306/#1333/#1356）：工具事件成对投递，in-flight 只认可归属本次执行且未过期的标记；拷贝进度写入 Attempt 状态并受 Job 行锁保护，已过基础预算、未过两倍硬上限时只有带可信进度的 Job 不被收口。
- 重跑保留创建期冻结的目标环境（#1325）。
- 退役旧批量整理链与自动来源登记（#1303），保留只读历史入口；跨项目 seed Finding 由 500 改为 409 稳定错误码（#1363）。
- 资产拷贝使用独立超时预算（#1316）；私有文件协议给出可辨识失败原因（#1312）；下载遇非标准状态码重试（#1350）。
- 画布浏览器用例给足 DevTools 启动余量，并区分退出码与信号（#1365）。

### 升级与验收范围

- schema 从 80 升到 81：非空库不自动升级，需按受控重建（列交集回填）执行，并保留备份与序列校准证据。
- 本次无新增运行时依赖；未执行的字段级生产验收保持未验证标注。

## [0.6.28] - 2026-11-27

### 新增

- **项目知识的人类维护入口（#1256 第四阶段）**：操作员可以直接新建、编辑、下架与恢复项目知识，不再只能依赖 Agent 会话沉淀。人类版本用 `created_by_type=human` 记录作者，可附可选修订原因；编辑按 `expected_version` 检查冲突，未提交的字段继承上一版（关键词不会被静默清空），基版本不可读时整笔回滚。评测淘汰与安全撤回不可恢复，与「用户下架」分开。详情、版本分页与精确版本三处返回同一套作者与修订原因。

### 修复

- **finding 语义去重按项目作用域生效（#1294）**：此前去重候选与 cluster 都以 `canvas_id` 为作用域，同一漏洞在不同画布被重复上报时，每条记录都自成一个 canonical（现场 591 条记录对应 591 个单成员 cluster）。现在候选、成员与 cluster 查找都按 `project_id`，跨画布重复会合并到同一 canonical；画布 Research 读接口的组按项目读，但只返回本画布成员真正用到的组，空画布不再返回全项目视图。
- **结算探针的 404 不再成为任务终态（#1262）**：查询 `GET /gateway/_settlement/:id` 拿到 404 时，既可能是 Scheduler 的 `not_found`，也可能是代理或路由的默认 404 页，两者都无法证明「这次请求没有落地」。此前这种 404 会直接把 Job 判成永久失败，白跑整份沙箱。现在按「没有证据」处理：不据此重试（避免重复外部效果），也不替换任务终态；401/403/5xx/超时仍按配置错误硬失败。

### 升级与验收范围

- schema 由 79 升到 80：`project_knowledge_items` 增加 `retired_reason`，`project_knowledge_versions` 的作者列可为空并新增 `created_by_type` / `created_by` / `revision_reason`。空库直接套用基线；**非空库不会自动升级**，必须按 runbook 走受控重建（备份、列交集回填、序列校准），历史版本保持 `created_by_type=job` 与原 Job/Attempt 作者。
- 升级路径由 #1292 的演练覆盖：以 v0.6.27 的真实 schema 79 为基线、走真实 `rebuildSchemaOnReservedSession` 重建，验证旧作者、来源、反馈与正文都保留，随后同一目的人工修订正常生成新版本。
- 其余改动为行为修复与界面调整，无新增运行时依赖。

## [0.6.27] - 2026-11-26

### 修复

- **知识唤醒查询不再拖住普通任务领取（#1287）**：Dispatcher 先领取并启动普通任务，再在后台单飞推进知识；唤醒探测与普通任务定时器各自单飞，新知识失效才推进代次并补查一次，任务定时器只会提前不会被知识探测推迟。真实 PostgreSQL 回归用两条 pending 任务 + 永远挂住的知识探测证明任务仍按时被领取。
- **受限来源的知识不再对无权限读者可见（#1286）**：已发布条目的可见性改为按来源的原有授权判定（清单 `input_ref` + `content_hash` + 读者当前阶段），来源归属与项目先校验，`tasks:read` 只跳过清单比对、不跳过归属校验；受限版本在分页前整体剔除，条目关联（提案/评估/使用）按授权版本边界返回，基线按提案引用的 `version_ref` 判定，归档不当作撤销。
- **Pi Agent 候选升到 1.6.1（#1228）**：会话导入按已核验版本集合放开；预算扩展的 SDK 版本校验自包含在运行时模板里，异常不再覆盖真实失败原因；`PI_MEMORY_CONTEXT_POLICY_SHA256` 按原始字节重算并在 CI 校验源文件一致性；控制面与运行时镜像在构建时只读打印 Node 内置、工作区、DSH vendor、Pi 自身与 OpenSandbox 传递的 Undici 实际版本。

### 新增

- **业务 Job 终态不再自动登记知识来源（#1219 第四阶段第二步）**：新任务只通过 `submit_task_knowledge_suggestion` 显式沉淀 Memory，Skill 仍走显式治理评审；切换前登记的来源与在途知识工作继续收尾，历史登记审计保持可查。

### 升级与验收范围

- schema 仍为 79，与 v0.6.26 相同，本次没有数据库结构变更，不需要受控重建。
- 镜像层面 Pi 1.6.1 与 Undici 修复版本（Node 内置 7.30.2、工作区与 OpenSandbox 7.30.2、DSH vendor 8.12.4、Pi 8.12.4）在候选镜像中实测；发布前仍在同一 SHA 上跑完五条门禁。

## [0.6.26] - 2026-11-25

### 修复

- **scheduler 镜像构建（#1278）**。补齐文档守卫脚本的镜像构建上下文，修复发布工作流 `images (scheduler …)` 的 `TS2307` 失败；该缺口此前不在门禁覆盖范围内，已登记为 CI issue。

- **模型网关门控延迟（#1260）**。allowance 咨询不再排队等 jobs/job_tokens 行锁，入口只投影需要的冻结快照键，判定与错误码不变；补充大快照体积护栏与 `deepsonar_gateway_allowance_duration_seconds` 耗时分布（#1269、#1272），便于现场区分「服务端慢」与「客户端超时掐断」。
- **模型请求结算 404 取证（#1262）**。managed 代理逐请求访问日志与结算结果指标（#1263），沙箱侧诊断补充 404 响应体形状与目标 origin（#1266、#1273）；三层取证齐备，跨层定论仍需同一请求两端比对。
- **人工确认漏洞存在（#1264）**。待验证状态下也可由有处置权限的人直接确认，与系统技术验证分开记录；处置与审计同事务，`before` 取自事务内锁定行；证据合并走单条 `UPDATE`，逐次处置与各自证据仅对具备 `tasks:read` 的调用方可见，详情页可逐次查看并跳转到来源任务。
- **断点不可用的显式出口（#1223）**。断点确认不可用时可显式放弃现场并按当前配置重跑，请求被预算拒绝时 Job 与 Attempt 都不留半截状态。
- **任务总报告可读性（#1250）**。报告先给平台结论与下一步，空审计不再倾倒 JSON，原始投影移到可信区块末尾，冻结快照文本按纯文本渲染。

### 新增

- **项目知识沉淀与阅读（#1219、#1256）**。任务收尾提交的 Memory 直接入库并可被后续任务检索；「用后必评」写进工具契约；知识卡片一次返回短文与评价计数，支持按版本查看反馈明细；任务报告只写匿名知识摘要，精确版本与标题不进入通用报告正文。
- **项目知识结构整理（#1219 第四阶段第一步）**。任务沉淀路由从旧采集模块搬出，后续退役采集链不会误删已上线接口。

### 升级与验收范围

- schema 保持 79，与 v0.6.24 相同；升级无需重建数据库，低于 79 的实例仍按 RELEASE_RUNTIME_IMAGES 的备份/重建流程处理。
- 验收证据来自 GitHub Actions：核心 `ci-summary` 与各专家专项在最终提交上全绿；真实镜像多架构与发布载荷由 release 工作流复核。

## [0.6.25] - 2026-11-25

### 修复

- **模型网关门控延迟（#1260）**。allowance 咨询不再排队等 jobs/job_tokens 行锁，入口只投影需要的冻结快照键，判定与错误码不变；补充大快照体积护栏与 `deepsonar_gateway_allowance_duration_seconds` 耗时分布（#1269、#1272），便于现场区分「服务端慢」与「客户端超时掐断」。
- **模型请求结算 404 取证（#1262）**。managed 代理逐请求访问日志与结算结果指标（#1263），沙箱侧诊断补充 404 响应体形状与目标 origin（#1266、#1273）；三层取证齐备，跨层定论仍需同一请求两端比对。
- **人工确认漏洞存在（#1264）**。待验证状态下也可由有处置权限的人直接确认，与系统技术验证分开记录；处置与审计同事务，`before` 取自事务内锁定行；证据合并走单条 `UPDATE`，逐次处置与各自证据仅对具备 `tasks:read` 的调用方可见，详情页可逐次查看并跳转到来源任务。
- **断点不可用的显式出口（#1223）**。断点确认不可用时可显式放弃现场并按当前配置重跑，请求被预算拒绝时 Job 与 Attempt 都不留半截状态。
- **任务总报告可读性（#1250）**。报告先给平台结论与下一步，空审计不再倾倒 JSON，原始投影移到可信区块末尾，冻结快照文本按纯文本渲染。

### 新增

- **项目知识沉淀与阅读（#1219、#1256）**。任务收尾提交的 Memory 直接入库并可被后续任务检索；「用后必评」写进工具契约；知识卡片一次返回短文与评价计数，支持按版本查看反馈明细；任务报告只写匿名知识摘要，精确版本与标题不进入通用报告正文。
- **项目知识结构整理（#1219 第四阶段第一步）**。任务沉淀路由从旧采集模块搬出，后续退役采集链不会误删已上线接口。

### 升级与验收范围

- schema 保持 79，与 v0.6.24 相同；升级无需重建数据库，低于 79 的实例仍按 RELEASE_RUNTIME_IMAGES 的备份/重建流程处理。
- 验收证据来自 GitHub Actions：核心 `ci-summary` 与各专家专项在最终提交上全绿；真实镜像多架构与发布载荷由 release 工作流复核。

## [0.6.24] - 2026-11-24

### 修复

- **模型请求结算回执（#1230）**。回执按原 Job、token、请求 ID、用途与模型请求 effect 的唯一身份读取，原执行已结束或后续执行已开始时仍能读到原结算记录。多条匹配明确返回未知，历史错误账本只回答已结算。模型结果与恢复准入分别判定。
- **Responses 完成尾部与结算时序（#1252）**。支持已验证完成事件后的单个精确结束标记，未压缩 Responses SSE 的完成尾部在上游结束与用量事务处理后交付。取消、中断、非法尾部与写账失败继续保留拒绝或未知结果。
- **人工续做与断点说明（#1223、#1244）**。任务报告和运行详情显示断点不能恢复的具体原因、已记录的续做失败及处理入口，回复提示按实际可回复状态展示。断点保护按可信配置字段识别凭据，短令牌仍受保护。补齐受阻断点的受控结束回归。
- **设备需求与绑定诊断（#1211）**。任务创建与详情提供设备需求设置，画布和初始执行记录在同一事务创建。执行详情展示平台已记录的需求、租约分类和设备代理状态，覆盖成功与失败等终态执行。
- **清空重试的前置检查（#1236）**。任务列表和详情在清空确认前读取具体保留原因，设备历史、知识治理与续做预算留痕分别说明，拒绝时保留原任务和相关记录。旧任务仍可通过既有下达入口另建任务。
- **人工请求的原文与前置条件（#1182、#1245）**。未经核验的请求原文采用折叠纯文本展示，运行摘要与续做投影沿用同一来源边界。已授权资源先作有界检查。缺少或无效的冻结任务契约分别返回明确的永久前置条件反馈。
- **代码位置复制（#1212）**。Finding 详情按原代码位置文本复制，保留单个位置与整组位置的复制入口。

### 运行时与文档

- **Node 与 Undici 更新（#1228）**。运行时和控制面采用已固定的新版本与镜像摘要，工作区及 DSH 依赖同步更新，镜像构建日志记录实际 Node 和 Undici 版本。具体锁定值以构建资产为准。
- **知识适用边界说明**。文档补齐检索、阅读、采纳统计及排序的设计口径，分别描述工程接线与质量效果。
- **交互与动效设计说明（#1254）**。设计文档补齐面向任务流程的交互、状态反馈和动效评审要求，作为后续界面改动的依据。

### 升级与验收范围

- v0.6.23 与本版均采用 schema 79，核对于 2026-11-24。从 v0.6.23 升级按同 schema 的镜像更新流程处理，数据库采用现有基线。低于 schema 79 的部署先备份并预演，再按既有文档执行基线重建。
- 工程验收以最终发布提交的完整 GitHub Actions 为准。历史失败的逐条归因、生产部署、历史任务重跑和真实模型效果未验证。

## [0.6.23] - 2026-11-22

### 新增

- **Finding 重复候选与重复处置（#1206）**：新增 `GET /findings/:id/duplicates`，同项目跨 canvas 按 fingerprint 精确、location 双向前缀与同 canvas research cluster 取并集，逐条标注命中原因；`GET /findings` 支持 `fingerprint` 精确过滤，项目聚合新增 `distinct_by_fingerprint` / `distinct_by_cluster` 去重口径。`disposition` 新增 `duplicate`，必须绑定同 project 的 `duplicate_of`，重复在聚合中单列一桶，不再与 `refuted`/`inconclusive` 混算。记录仍不可变：不合并、不改写 `emit_finding` 冲突语义，fingerprint 仍不是跨任务问题身份。
- **任务收尾的知识沉淀（#1197，首两阶段）**：业务 Agent 可在原会话提交带来源的 Memory/Skill 建议，任务成功结算后在原画布追加「知识沉淀」节点，项目知识页提供旧任务只读补做预览；有权限的项目操作者可将单条候选送评，平台冻结候选与证据并复用既有独立试验与评测，排队与结果显示在原节点。重复送评复用原工作，旧采集与显式送评不会对同一来源各跑一遍。
- **知识整理历史与反馈覆盖率（#1192，#1193）**：任务列表新增「知识整理历史」筛选，默认列表隐藏已收口的知识整理任务；知识页展示反馈覆盖率与未反馈数。

### 破坏性变更

- **删除项目任务队列（#1180）**：项目任务不再入队，直接按现有 Scheduler 并发与生命周期规则执行；移除创建任务入队选项、队列面板、队列 API 与共享类型、权限映射，以及调度资格、占位、推进和人工让位逻辑。归档任务在领取处保留独立保护。ADR-0026 取代 ADR-0019 与 ADR-0022 的队列部分，历史决策保留。

### 修复

- **任务发现验证状态（#1199）**：任务页与项目页统一中文技术状态字典并补齐「已反驳」「无定论」；任务发现改为按路由画布范围服务端筛选，切换筛选自动回第一页、游标进 URL，迟到响应与停用后重启用不会覆盖新查询；人工「漏洞存在」沿用 `confirmed` 前置条件并在界面上提前显示禁用原因。
- **任务发现轮询与分页（#1201 跟进）**：默认发现列表与页签计数共用一份常驻首页查询，Job 与发现刷新拆成独立请求与独立错误；关系索引保留被挤出首页的已见关联，翻页改为 push 历史，可用浏览器后退。
- **统一操作反馈（#967）**：任务、画布、设置与导入导出页复用同一 Toast 与计时逻辑，错误由调用处显式标记并持续保留，成功 3.2 秒、警告 6 秒，后台暂停计时；修复连接重试重新发布旧成功结果、Skill 源刷新过早清除成功消息、加载恢复后遗留错误，以及删除/归档失败仍显示成功。

### 文档与治理

- **无人值守设计与评审原则（#1182，#1194）**：`AGENTS.md` 增加原则——已授权常规流程不把人工回复设为正常路径依赖；缺不可替代输入、授权或证据时保留已完成结果并明确结束为未完成/受阻。该原则不构成运行时授权，不改变评审、合并、发布、部署、权限与凭据规则。

### 升级与验收范围

- **数据库 schema 77 → 79**：78 为 `findings` 增加 `duplicate_of`（复合外键约束同 project、`duplicate ⟺ duplicate_of NOT NULL`）与 `(project_id, fingerprint)` 索引；79 在 78 基础上删除项目任务队列相关三张表。非空库没有增量迁移链，升级前先备份并按受治理的基线重建流程预演；受控重建在旧队列仍有待办或人工续做时把状态投影为现有任务暂停，`claimed` / `provisioning` / `running` 保留原执行身份，缺表或缺字段在任何破坏性操作前拒绝且 `--force` 不能绕过。
- 工程验收以最终提交的 GitHub Actions 为准；不包括生产部署、历史任务重跑或真实模型验收。

## [0.6.22] - 2026-11-20

### 新增

- **持久跨项目公平领取（#1118）**：项目领取引入单调服务序号与有界持久扫描游标，单项目长链积压不再长期占满 provisioning 槽位；扫描到整圈后唤醒被跳过的候选，游标只用于候选扫描，不构成 Job 授权。真实 PG 与独立进程回归接既有 dispatch-limits Actions。
- **历史断点续跑绑定原始预算（#1074）**：续做后继 Job 通过 `budget_owner_job_id` / `budget_execution_job_id` 关联原始预算与执行身份，历史断点在人工回复后按原额度续做，不再凭新 Job 重置预算。
- **项目知识按批次累积**：项目知识推进改为有界批次，无产出的批次可停止，避免无收敛的重复累积。

### 修复

- **Job 凭据移出进程环境（#1032，#1167，#1169）**：Pi 网关令牌、控制通道令牌与三个 CLI 的 Job 凭据改由 0600 私有文件通道传递；读取端校验单链接、属主与权限位。DSH 与 Claude 出口对已知运行时凭据同样拦截，凭据不再出现在模型可见环境或工具回显里。
- **Gateway 未确认用量可诊断（#1082，#1161）**：改用量的确认逻辑接受「累计 delta 缺失」时不再把整条流判为未上报，未确认的请求写入有界非敏感审计；模型看板新增 `unconfirmed_models`，零 token 行不再被隐藏。
- **OpenSandbox 就绪与 create 熔断（#1046，#1119）**：三个 compose 覆写的 healthcheck 改为带鉴权的管理面 List（5 秒超时，`/health` 退回 liveness）；`/health` 暴露 create 熔断状态，熔断按探针 episode 计数且只保留已知失败码。
- **验证无进展护栏可显式关闭（#1133）**：无进展上限为 2，关闭该守卫后不再收口到 `needs_human`，其它按原因收口的行为不变。
- **升级候选库代际回收（#1124）**：新增代际回收执行体与策略文档，回收前先校验候选库与备份回执，保留仍被 Compose 容器引用的数据库。
- **其它稳定性修复**：凭据拒绝计数与终态持久化、Claude 工具输出投影、OpenSandbox 管理面探针回归对齐、DSH/Claude 加速器声明、PowerShell 缓存路径。

### 升级与验收范围

- **数据库 schema 75 → 77**：76 新增预算 owner（`jobs.budget_owner_job_id` / `budget_execution_job_id`）与 `job_continuations`；77 在保留 76 的基础上新增公平领取字段（`projects.dispatch_last_served`、三列原子扫描游标、`global_settings` 单调计数器）及对应索引。非空库没有增量迁移链，升级前先备份并按受治理的基线重建流程预演，保留现有 `deploy/.env` 与显式配置；空库按新 schema 初始化。
- **旧版人工等待断点**：在原版本用部署入口执行升级预检（`upgrade check`）。若仍有 `waiting_human` 任务使用旧 v1 断点，即使已经回复但尚未续跑，预检也会报 `ACTIVE_SOURCE_JOBS`；不会自动转换断点。请先在原版本完成任务，或由操作者明确结束等待，再重新预检；不要强制绕过。满足安全退出、释放资源、有效期及效果结算等全部条件的 v2 等待才可能豁免。详见[一键部署与升级](docs/ONE_CLICK_DEPLOYMENT.md)。
- 工程验收以最终提交的 GitHub Actions 为准；不包括生产部署、历史任务重跑或真实模型验收。

## [0.6.21] - 2026-11-20

### 新增

- **人工等待可让出项目队首（#1156）**：显式让位后可处理后续任务；收到人工回复后重新排到队尾，不打断正在执行的任务。
- **未显式配置的 Job 并发配额默认不限（#1163）**：已有环境变量和持久化配额仍生效；项目配额可继承全局，显式 0 与探针独立上限的语义不变。

### 修复

- **人工回复（#1171）**：画布按当前持久请求 ID 和版本发送回复。请求变化须确认后才能发送旧草稿；退出等待后，已绑定的草稿不会自动变成普通运行消息。
- **管理员初始化（#1170）**：移除固定默认密码；只在空用户库从部署秘密文件创建首个管理员。已有用户、密码和会话保持不变。
- **恢复与验证（#1138、#1154、#1160、#1165、#1168）**：过期断点不再豁免重建预检，PTY 清理按原执行归属核对；恢复提示区分可执行动作与权限，停滞验证可按原因收口。
- **调度与部署稳定性（#1137、#1139、#1145、#1146、#1150、#1158）**：改进 Job 列表索引及指标查询、派发争用唤醒、共享资产路径冲突处理、Pi 消息起始事件识别及 PowerShell 启动缓存路径。

### 升级与验收范围

- **数据库 schema 73 → 75**：非空库没有增量迁移链，升级前先备份并按受治理的基线重建流程预演；保留现有 `deploy/.env` 与显式配置。空库按新 schema 初始化，并提供管理员密码文件。
- 工程验收以最终提交的 GitHub Actions 为准；不包括生产部署、历史任务重跑或真实模型验收。

## [0.6.20] - 2026-11-12

### 修复

- **Pi 原生重试与宿主结算衔接（#1072，#1073）**：单条模型消息失败（如传输层 `terminated`）不再立即把 Attempt 终态化，Pi 自身的 `auto_retry` 仍有机会恢复；只有后续成功消息能清除待定错误，`auto_retry_end(success)` 与新请求都不构成恢复证据，进程退出/彻底不可恢复才 fail closed。保留 `Pi message ended: <原因>: <原文>` 文案形状，既有完成回执与截断分类不受影响。
- **Pi 请求异常来源与恢复分类（#1083，#1084）**：保留安全的请求失败原因与作用域内的重试分类，恢复判定不再丢失来源信息；错误分类逻辑拆分以守住文件体量棘轮。
- **OpenSandbox PTY 退出与传输中断可区分（#1088，#1089）**：只有合法 exit frame（0..255）才产生 CLI 退出码，WebSocket close/error 与宿主终止投影为带原因的传输中断并保留有界脱敏证据；不再用伪造的退出码 0/1 表示连接异常，不做自动重连、不重放效果。
- **PTY 积压消费让出 I/O（#1092，#1093）**：消费循环在 chunk 与 RPC record 边界按时间/数量有界让出事件循环，多行进度洪峰下 WebSocket 保活与 Ping/Pong 不再被饿死；输出内容与顺序不变。
- **事件载荷 U+0000 与 22P05 稳定分类（#1066，#1068）**：语义事件与控制回执写库前清洗 U+0000（替换为字面 `\0`）；对象键含 U+0000 以及 plan 载荷字符串值含 U+0000 改为结构化 `invalid_payload` 拒绝，避免用有损改写破坏重放摘要一致性；`22P05`/无效 Unicode 转义归为稳定原因 `event_payload_control_characters`，`jobs.error` 不再回显数据库原文。
- **Gateway 逐跳连接头隔离（#1097，#1098）**：反向代理错误与流式转发不再透传 hop-by-hop 连接头，代理声明自身连接寿命，避免下游按错误存活期提前断开。
- **控制面 HTTP operation 引导（#1094，#1095）**：启动提示与完成提示明确平台 operation 是 HTTP 调用而非 CLI 原生工具（原生工具 `not found` 不代表拒绝）；保留治理重试，遇到不支持的 receipt 查询不再报错退出。
- **进程基线读取失败闭合（#1091）**：`readCheckpointProcessBaseline` 对非 JSON 输出回稳定码 `HUMAN_CHECKPOINT_PROCESS_BASELINE_UNAVAILABLE`，不再抛裸 `SyntaxError`。
- **凭据按并发余量选择，冻结恢复身份优先（#1078，#1080，#1103）**：同一 `[provider, agent_cli, model]` 身份的授权池内，先保持自身仍有余量的恢复身份（冻结快照凭据），再保持仍有余量的显式缺省，其余按 `metadata.max_concurrent` 余量比例并在平局时依次比较缺省、恢复身份、在途数、历史分配数与稳定 ID；「缺省满额时选了同伴并冻结、缺省之后腾出容量」不再把恢复 Job 换回缺省而制造 `SNAPSHOT_STALE`。授权、模型/CLI 约束与准入判定均未放宽，全池满额仍取缺省且不新增失败码。
- **Pi 原生重试保留已完成消息（#1072 后续，#1099）**：重试按消息粒度回滚，重试前的成功文本与已完成消息保留在上下文与最终结果里，不再被后续重试覆盖或丢弃。
- **共享资产挂载只读与清理归属核验（#1101）**：跨 Attempt 共享资产以只读方式挂载，挂载前核验清理归属与可写请求，拒绝把共享资产以可写方式接入沙箱；相关运行时行为与 opensandbox 适配层同步收紧。
- **凭据删除与 OCI 扫描导入串行化（#1100）**：凭据删除与镜像扫描创建在同一锁/事务边界内串行，避免扫描记录与凭据状态竞争产生悬空引用。
- **Gateway 凭据拒绝审计与 create 熔断计数（#1053，#1054）**：五个 `credential_in_business_data` 拒绝点写入 `gateway.credential_denied` 审计（固定字段、不回显凭据）；OpenSandbox create 熔断按探针 episode 计数并只接受已知失败码，私有值不进入熔断状态。

### 新增

- **人工等待断点封存与晚回复续做（#1074 第一切片，#1075）**：人工请求落地为可查询的持久状态，等待超时释放资源时封存断点与文件清单，晚到回复按幂等与 fencing 续做；历史人工请求与当前执行建议分离，终态 Job 不再给出「继续等待」的错误建议。
- **项目知识闭环（#1076）**：受治理的项目自动积累、隔离评测与复用追踪，复用既有 Dispatcher / Work / CAS 与追加式审计，按项目有界批次并冻结 `task_inputs`，隔离试验不泄漏评分标准；新增项目只读活动 API，不新增 schema 表。
- **管理面等待分类与恢复诊断只读投影（#1036 A/D，#1051）**：`GET /jobs/waiting-classification` 与 `GET /jobs/{id}/recovery-diagnostics` 以纯 SELECT 投影分类 `unknown_effects` / `confirmed_platform_dead_end` / `authorized_operator` / `human_decision` / `no_signal`，暴露未结算效果、修正预算与可用的既有操作入口；人工结算但用量未知的效果显式列出 `settled_usage_unknown` 并给出 `inspect_usage`，不复述业务文本、不触发任何副作用。

### 升级

- **Pi 1.4.0 → Pi 1.5.2（#1069，#1071）**：CLI 版本与完整性摘要、三份 lockfile、镜像清单与一致性检查同步；SDK 上下文钳制的 `pi-ai` 根按镜像布局重新推导（base 扁平全局树、kali 嵌套树并 realpath 解析符号链接），版本身份校验改为 1.5.2；`cacheWarming` 显式置 `off`，禁止守卫预算之外的后台模型请求；`clampMaxTokensToContext` 新保证金公式与 RPC 行为核对后写入文档。
- **DSH 0.2.1-rc.2 → 0.2.2-rc.1 与 Node 24（#1070，#1071）**：DSH 及 42 个 `@deepseek-ai/dsh*` 依赖、隔离 lockfile、镜像清单与检查器同步；基础镜像升到 `node:24-bookworm-slim`（满足 `engines: >=24.9`），kali-minimal 的 Node 版本与双架构校验和同步；`tools` 插件的 `mode` 在 0.2.2 被移除，profile 改挂 `tool-executor-native` / `tool-executor-ptc`，并移除已不再导出的 `tool-subagent-control/list-agents` 子路径；DSH 预算补丁的 vendor/artifact/helper 摘要按实际包内容重算。
- **镜像必须重建**：本版包含运行时 CLI 与基础镜像升级，不能沿用 v0.6.19 镜像；`deploy/.env.example` 的 `DEEPSONAR_VERSION` 与 `deploy/runtime-image-registry.json` 由发布工作流的回写步骤更新。

### 升级与未验证范围

- **数据库 schema 72 → 73（#1074/#1075）**：新增 `job_execution_clocks`（执行时钟治理）与 `human_requests`（人工等待的持久状态：status `open/answered/dismissed/closed`、载荷、断点与资源释放标记）。仓库无增量 ALTER 链，升级按既有基线重建路径执行：`pnpm db:rebuild -- --plan` 预演后 `--apply`，非空库先备份；scheduler 空库启动自动套用新基线，版本不匹配 fail closed。Control/Management API 只新增上述只读诊断端点，无破坏性契约变更。
- 本版验收只认 Actions：核心 `ci`、`gate-*` 分片、`runtime-images` 与 `reverse-runtime-images`、`pi-om-acceptance` 双架构、`chrome-*` / `openharmony-*` / `mobile-*` 镜像专项、`crash-recovery`、`lexical-pressure` 等在最终 SHA 全绿。未做真实模型质量验证、未做生产部署、未重跑历史 Job；`#1078` 跨 provider 等价判据与 `#1082` start-only 结算 A/B 仍需维护者决策，`#1032` 剩余 A2 不透明句柄与 Claude/DSH 侧令牌迁移仍未交付。

## [0.6.19] - 2026-11-10

### 修复

- **anthropic 兼容流的用量结算（#1059，#1061）**：`message_start.usage` 缺 `output_tokens`（聚合路由的标准形态：start 只带累计 input/cache 快照，output 由 `message_delta` 补全）不再使整条流失败。pending 快照以 `output_tokens: 0` 归一化后仍建立 input/cache 单调性基线，首个 delta 报更低 input/cache 立即 fail closed；缺 usage 对象、非法或分数计数、畸形 `cache_creation`、pending 后无 delta 收尾、未知帧与连续 `message_start` 仍拒信，`strict protocol fixtures` 原则不变。现场同形流（17/17 条 `not_reported` → `REPAIR_USAGE_UNKNOWN` → `RECOVERY_ORIGINAL_EXECUTION_CLOSED` → Job 永久失败）可正常结算；dashboard 的 `not_reported` 可见性未包含（#1059 建议 3 仍 open）。
- **凭据守卫拒绝的稳定终态码（#1032 P1-3，#1056）**：Dispatcher 分类层识别 Gateway 五种 `deny(400, "Job credential in …")` 文案的两种封装（裸 `400:` 与 provider 的 `(400):`），`jobs.error` 与 Attempt 终态 reason 记为 `credential_in_business_data` 前缀，不再以 CLI 进程退出串收尾；该 reason 不被 provision / 流截断 / 上下文窗口三类自动重试消费，`500` / `(500)` 与审计文本不进入该分类。Gateway 守卫与 #923 透传契约不变。
- **运行控制 Skill 的 env 导出禁则（#1032 P2-5，#1060）**：`deepsonar-control` 静态 Skill 补「不要批量导出 `env` / `printenv`、不要把 env 原文写进证据、产物或命令输出」，并把脱敏保证限定为 Pi 已登记的主请求 / OM SDK context 精确替换；其它 CLI 与出口不得假定自动脱敏，凭据进入模型输入仍按原值出站，Gateway 400 fail-closed 保留。`DEEPSONAR_CONTROL_SKILL_SHA256` 与两处断言同步。

### 升级与未验证范围

- schema 仍为 72（2026-11-10 核对 `apps/scheduler/src/schema-version.ts` 与 schema 基线），本版无 schema、API 契约、权限或运行时镜像变更；v0.6.18 已是 schema72，非空库无需再次重建。
- 未包含：#1059 建议 3 的 `not_reported` 可见性、#1032 P0-2 认证隔离（A1/A2）、#1046 P1-3/P1-4、#990 的分片发送与 80 MiB 端到端、#1036 的现场验证项；相关 issue 保持 open。
- 未验证：生产部署、真实模型与聚合路由现场复现、容量或收益结论；本版以 GitHub Actions 与离线协议 fixture 为工程证据，不宣称质量或现场效果已通过。

## [0.6.18] - 2026-11-10

### 新增

- **项目 FIFO 串行任务队列（#1018，#1030，ADR-0019）**：任务可原子入队，按入队顺序取得执行资格；前驱 Canvas 的治理结果、报告（存在时）、活动 Job 与效果账本收敛后才自动推进，当前 Canvas 内部仍按既有额度并行。失败/取消保留队首并暂停，恢复必须提交 `acknowledge_failed_head` 指向明确确认的当前条目，过期身份或未知效果返回稳定 409；硬重试在同一 claim 事务中以新条目 ID 排尾，Finding 报告再生成不创建任务新代际。`GET /projects/{id}/task-queue` 用 `tasks:read`，`PATCH` 与 `POST /projects/{id}/task-queue/items` 用 `jobs:control`，新控制 body 严格拒绝未知字段，详见[队列专题](docs/PROJECT_TASK_QUEUE.md)。
- **事实用途、结果影响与待处理责任（#1019，#1024）**：事实详情新增只读 usage 投影，区分图上关联、当前确认记录实际采用、证据检查与完成判据影响，并显示实际采用对象、报告数量影响、Plan 聚合判据状态和下一步；列表分别汇总已知待处理项与用途待核查项。普通观察按需展开，人工信任仍由操作员确认，技术验证与完成门仍由原权威路径管理；批量查询限制项目/画布与读取预算，截断明确标为未知。无 schema、权限或状态所有权变更。

### 修复

- **人工请求操作指引与等待去重（#1033）**：`request_human` 严格要求 guidance 四字段，贯穿 Control schema、运行时延迟提交、回执归一化与持久化；待办与回复弹窗读取 L1 完整请求，分别显示具体问题、需用户执行的操作、回复方式和回复后的处理计划。同一阻塞合并展示，独立未知效果对账保留优先级，授权/凭据与人工决定按真实类型呈现；旧请求缺失指引和当前版本状态可见，不伪造 ACK。
- **平台门禁的 kernel 证明非成功出口（#1002 P0-3，#1023）**：完整 stopped objective，或有可信回执证明的修正次数/token/原期限耗尽时，沿既有生命周期结束当前 Hub；不按 Agent 标签关闭历史业务/授权等待，也不改成无条件失败。
- **同项目授权账号池（#1002 P1-8，#1025）**：显式默认账号优先；无默认时仅在显式授权且同 Provider/CLI/解析模型的池内，按同项目非终态 Job 数、历史分配数与稳定 ID 为新 Job 选账号并冻结。readiness 只读，既有 Job 恢复保留仍合法的原账号偏好；无新配置/游标/分配账本，不承诺严格并发 round-robin，不在运行中因故障换 key，运行中路由仍归 #834。
- **凭据 impact 的历史用量（#1002 P1-7A，#1021）**：`GET /credentials/{id}/impact` 与详情 impact 增加必返 `usage_history.token_generations` 与 `ledger_entries`，覆盖全部状态 token，一个 token 多条账本不重复计 token，按 actor 项目范围计数；不返回 token/账本内容，不改删除保护、预算、用量或冻结快照。
- **no-start 模型调用的同 Job 恢复（#1002 P1-9，#1026）**：main 与 OM 共用严格连接前失败/持久零用量结算；Pi 在原存活 Job/Attempt/Session 内只凭认证 scoped no-start 读取结果准备新的关联模型调用，禁用 SDK 不透明重试，失败的空 generation 不留幽灵 assistant/start。Provider 408/429/5xx、timeout、partial、查询失败与未知外部效果不自动重放。
- **provision 失败诊断前置（#1002 P2-10，#1027）**：原 Job→Attempt 锁内首次 write-once 写入 `job.provision_failed` 审计与 `state_json.provision_failure_audit_id`，重复请求保留首份；不改 lifecycle/phase、effect、快照、预算或 replay policy，不保存 SDK 原文/堆栈/env。#1010 的回调与固定信号已随 #1011 集成，未观察到句柄仍不构成未启动证明。
- **已接受完成的普通非零退出结算（#1016，#1045/#1047）**：主 allowance 只保留精确 `COMPLETION_ALREADY_ACCEPTED` 的拒绝反馈；进程来源的覆盖文本必须带本地退出码框架（正整数且小于 128），再按原锚定匹配判定，结构化终态、已接受终态与最终运行错误门一并保留。缺终态、transport、非零退出后无拒绝文本、未知用量与其他预算拒绝仍不放行，不额外请求模型或重放效果。
- **知识沉淀收敛为成功来源登记与只读历史预览（#1034 → #1035，ADR-0020 → ADR-0021）**：成功业务 Job 结算后在原事务 savepoint 中只登记来源审计元数据，不再自动入整理队列或创建知识 Job；`GET /projects/:id/knowledge/backfill` 用 `projects:read` 与项目作用域，每页默认 10、最多 20 条，返回当前资格/原因、来源登记与已有 work，不返回来源正文。无对应 POST 补做入口，历史自动 work 不再自动推进，既有 Agent 显式整理请求流程与预算不变；批处理、整链 token 预算和 schema 改动暂缓。
- **Pi/OM 模型上下文的 Job 凭据移除（#1032 首片，#1037）**：Pi 主扩展与 OM wrapper 在注册的 SDK 出口按最长优先把已知 Job 凭据替换为 `[REDACTED]`，凭据来自实际认证来源（环境 token、materialized `auth.json`、解析后的 OM provider 认证），OM 认证异常以 `PI_MAIN_BUDGET_OM_AUTH_INVALID` fail closed；不改写 Gateway 业务字节，不改变鉴权参数或历史。
- 这是模型输入侧首片：同 UID 工具仍可读原始 env/`auth.json`，任意编码、二进制与绕过这些出口的扩展不在覆盖内，因此不构成 OS 凭据隔离，也不关闭 #1032。
- **工具进度误报警与未知事件诊断（#1038，#1042）**：`tool_execution_update` 在事件映射阶段统一归类为已知进度，移除其后独立的告警白名单；未知事件按有界分组（最多 32 个 reason/type 桶加一个溢出桶）汇总，detail 只含固定 reason、适配器标识与类型摘要（脱敏后前 16 位 SHA-256 与原始长度），不含原始类型或正文。硬退出不保留计数，真实告警仍保留。
- **资产 helper 缺失与遗留卷回收（#1039，#1041）**：缺失资源诊断额外接受 `Error response from daemon:` / `Error:` 前缀下针对精确转义身份的 `name`/`name or ID`/`ID` 形式，helper 已不存在时继续非强制删除遗留卷；stderr 优先级、超时拒绝、归属/代际/lifecycle 限制、按不可变 helper ID 删除与其他资源错误失败语义不变。
- **create 路径 5xx 熔断暂停 claim（#1046，#1048）**：Dispatcher 在 upload 检查后、扫描 claim 前读取进程内熔断器：5 分钟内 2 次可重试 provision 失败即暂停新 claim，90 秒冷却后半开，成功 provision 关闭并清空窗口。仅计数既有 `isRetryableProvisionFailure` 判定的失败，List 成功不算 create 可用证明；不新增 server 端点、配置、持久状态或 retry 语义，paused 不等于对未知 POST 失败做 pending 延迟重试。

### 改进

- **Web 清理失效项目镜像页签与钉版本展示（#1020，#1022）**：删除通往已删除路由的「镜像」页签，在项目设置中提供受 `images:read` 与项目范围约束的平台镜像项目视图入口，并清理废弃的项目钉版本文案与标记；无 API、schema 或状态机变更。
- **发布回写结论大小写归一（#1029，v0.6.17 发布缺陷）**：`summaryConclusion` 统一归一为小写，补大写枚举回归（`FAILURE`/`CANCELLED`/`TIMED_OUT`/`SKIPPED` 仍必须阻断）。v0.6.17 的实际记录是回写作业报 `WRITEBACK_RUN_AWAITING_APPROVAL` 后由人工批准并合并 [#1028](https://github.com/SummerSec/DeepSonar/pull/1028)，不是线上跑满约 90 分钟轮询的观测。
- **按已解析 digest 加载运行时缓存（#992，#1043）**：`resolve-image-src-cache.sh` 只对精确 `^sha256:[0-9a-f]{64}$` 摘要输出 `source_image=<image>@<digest>`，四个缓存加载点消费该值并在 Docker 前独立复核摘要形状，mobile/OpenHarmony 保留显式 `--platform`；一致性检查改为要求该输出与守卫，禁止回退可变 tag。该切片修复解析与加载之间的内容身份，不实现跨运行可信 proof 复用。
- **原生 Pi 同会话 no-start 恢复回归（#1036 D，#1040）**：`agent-harness/fixtures/pi-main-recovery-rpc.mjs` 在 built-image 下用安装的 Pi 1.4.0 与生产 wrapper 执行：503 后必须按精确失败 UUID 查认证结算，再以 `x-deepsonar-retry-of` 关联新 UUID，业务体摘要不变；unknown/wrong-reason/denied 三种负例只允许一次模型 POST。另加结算过度放行的策略变异对照，用于证明断言能区分生产与放行实现；这是 CLI 层合成上游证据，不替代真实 Scheduler Job/Attempt 与 SQL 累计预算验收。

### 升级与未验证范围

- 本版目标 schema72；v0.6.17 为 schema71（核对 2026-11-10）。差异是新增 `project_task_queues` 与 `project_task_queue_items` 两张队列表及索引。非空库必须先按受治理流程备份/重建并核验列交集回填，没有增量 ALTER、双读双写或旧配置 fallback；旧配置不符合新契约时 fail closed。
- 已冻结 Job 的历史预算、Evidence、回执与未知效果不改写；#1036 仍未完成的受控恢复/运维动作、Canvas 大图容量结论、D 的完整同 Job 累计预算证据与真机并发矩阵不在本版。
- 生产部署、真实模型质量、独立人工标注、现场告警数量与容量收益未验证；#1032 的 OS 凭据隔离、稳定终态诊断与拒绝审计、#1039 的原生 Podman 现场频次、#1046 的现场 4 Job 因果与真实失稳窗口、#992 的真实缓存命中与跨运行 proof 复用均记为未验证。#834 账号池运行中路由、#833 及其他暂缓项继续不实施。

## [0.6.17] - 2026-11-08

### 修复

- **任务创建目标绑定（#1002 P0-2，#1003）**：初始人工 objective 在 finding protocol、网络与 compose seeds 完成规范化/冻结后，与 Canvas/root 在同一事务中绑定输入摘要；新建目标不再因平台补齐字段而立即失效。保留真实输入变化、CAS revision 和历史 objective 的严格校验，不要求补一次 PATCH，也不静默重算历史摘要。
- **删除凭据的历史用量（#1002 P1-7A，#1004）**：删除长期凭据时保留并撤销历史 Gateway token，解除 credential 关联但维持账本对原 token 的引用；丢失凭据的 token 不可恢复为 active。活动 Job、项目配置/扫描引用仍拒绝删除，不级联删账或重置跨 token/Attempt 的预算。
- **Task retry 的节点与 Finding 候选引用索引（#1002 P1-6，#1007/#1011）**：为 Canvas 边及人工消息节点外键、Finding 候选 sources/edges 的完整项目+Finding 级联前缀添加索引，避免只依赖中间含 generation 的排序索引；删除顺序、事务、权限与超时不变。执行计划与合成原子回归不作为现场容量或耗时收益结论。
- **直接数据库重建权限（#1002 P2-13，#1005）**：保存源 public schema、仍存在对象/列的有效 ACL、grant option 与 schema-local default privileges；基线与原对象/列权限在同一发布事务中提交，提交前失败回滚，不留下宽默认 TRIGGER 的持久挂载窗口。历史回填后续失败仍拒绝私有列读取；不猜测 runtime 角色、不无条件给 PUBLIC CREATE，不承诺保留 object owner/grantor。受管升级 runtime_ready fence 不变。
- **stopped Plan 的自动 Hub（#1002 P0-3，#1006）**：在现有 Canvas 锁下拒绝普通自动、idle 及非人工 force 唤醒，避免建立注定被目标门拒绝的新 Hub。Finding 评论仍以 201 保留，但 stopped 目标在人工节点/convergence 副作用前返回 plan_objective_stopped；request_hub 不获得 manual 权限。主动人工与受治理的完成恢复入口不变，不自动转换历史人工等待或伪造完成结果。
- **受管 OpenSandbox 资源声明（#1002 P2-11，#1008）**：正常第一方依赖初次启动通过同 Engine 的只读声明预检，拒绝不支持/未知 CPU、memory、PIDs 及 rootless cgroups v1；不冒充每个容器、持续、外部 endpoint 或 Kubernetes 的资源强制执行证明，completed-init 复用与 --no-deps 的边界保留。

- **人工等待修正链交接（#1002 P1-4，#1012）**：宿主确认原 sandbox 已消失且同一活动 Attempt 的 human 接受事实仍匹配后，原子撤销旧运行 grants 再结清正常等待的 pending agent_run；清理/撤销失败、unknown、取消或外来归属不结清，不补 usage。所有 waiting_human 回复/忽略都核原冻结请求策略和共享额度、暂停、已接受完成及效果门；仅有修正根时额外检查原期限并建立 resume-frozen 代际，旧 Gateway/Control 凭证与入队原子撤销；重复请求不增加代际，具体拒绝回滚消息与状态。不刷新原用量/回执、不绕过 unknown effect，injected 仍不是 Agent ACK。

- **Pi 已接受完成的拒绝反馈（#1011）**：主请求预算扩展只保留 Gateway 精确 COMPLETION_ALREADY_ACCEPTED，SDK error update 等待 message_end；宿主已有真实回执时继续原结算，不将已接受完成泛化为预算错误。其他额度、未知用量、归属和真实进程失败仍拒绝，不额外请求模型或重放效果。

### 改进

- **单 effect 人工结算入口（#1002 P1-9，#1009）**：Management API 复用 Scheduler 内核的精确 effect 结算，要求 admin 与项目 scope、明确 outcome/证据及 operation ID；相同规范化输入幂等，冲突与活动 Attempt 拒绝。保留真实认证 Actor（其 ID 可为空），不伪造缺失用量、恢复额度、自动重排 Job 或重放未知请求。
- **provision 失败诊断（#1002 P2-10，#1010）**：正常清理前通过已有审计持久化 Job/Attempt、实际阶段与固定非秘密传输信号；写失败不替代原错误或中断清理，取消及迟到资源处理不变。不保存 SDK 原文/堆栈/env，不保留可能含凭据的失败容器；未观察到句柄不是未启动证明，也不声称现场降低并发的因果已验证。
- **Pi RPC 完整归档与指针回读（#990，#1000）**：在早期归档索引、迟到/孤儿过程流与 capture 之间保留完整归档耐久性，通过已有 Management 项目权限回读并校验范围/字节摘要。不交付上游 chunk sender，不改变固定 Pi，也不冒充真实大输入端到端验收。
- **CI 路由与冻结 BASE 安装输入（#992，#995/#1001）**：按实际消费依赖精确路由文档/Reverse 专项，独立 runtime gate 分片并暴露 attempt 成本；冻结 CLI 完整 npm closure、正常安装 hooks 与实际 native guard、APT snapshot/InRelease 和 fd 校验输入。不更换 Pi，不交付跨运行 BASE proof 复用或将既有 PR 绿灯代替最新 main 验收。
- **Management Skill 契约（#996）**：同步当前 schema 事实与真实 API 请求体，保留历史记录，避免 Skill/CLI 继续发送已变更的 Prompt 等契约。

### 升级与未验证范围

- 本版目标 schema71；v0.6.16 为 schema68（核对 2026-11-08）。非空库必须先按受治理流程备份/重建并核验列交集回填，没有增量 ALTER 或旧配置 fallback。私有 package 版本不是产品版本。
- 已冻结 Job 的历史预算、Evidence、回执和未知效果不改写；缺少可信历史仍 fail closed。#834 账号池继续暂缓。生产部署、真实模型/独立质量、现场并发根因和容量收益未验证，不用工程 CI 冒充这些结论。

## [0.6.16] - 2026-11-07

> 本节出现的阈值与计数（单事件上限、分片大小、超时、预览上限、恢复次数等）取自本版发布提交的代码常量，以 `packages/runtime-sandbox/src/pi-rpc-*.ts`、`pi-length-recovery.ts` 为准（核对 2026-11-07）；常量变化时以代码为准，不把本节数字当作独立事实来源。

### 变更

- **CI 执行成本与分层（#971–#976）**：串行 `gate` 拆为 `gate-contract` / `gate-db-core` / `gate-db-domain` / `gate-e2e` 四个有界并行分片，`ci-summary` 按 `EXPECTED_GATE_SHARDS` 期望矩阵逐片要求 `success`，缺片、取消、超时、失败或结果值未知一律拒绝；宿主磁盘准备改为按实测可用空间预算清理，达标即跳过、逐项删且每步重测、全删不足即失败；`kali-minimal` 去掉重复的 GHA `mode=max` 大层导出，可用 `RUNTIME_CACHE_KALI_GHA` 切回 `min`/`max`；Reverse 家族按 `reverse`/`claude`/`pi-om` 三份显式依赖清单分流，`package.json` 只对新增且不被专项消费的 `ci:unit:*` 测试脚本判无影响；Reverse base 复用默认关闭，开启后每架构只构建一次当前 checkout 的 base 并按不可变标签共享。真实冷/热/失效三组样本与 gate 墙钟/runner-minutes 前后对照尚未累积，本条不宣称提速比例。

- **Chrome Fuzz ARM 构建层与镜像缓存命名空间（#961 P2/P3）**：V8 编译阶段改用按 digest 钉死的 `V8_BUILDER_IMAGE`，不再继承 `BASE_IMAGE`，builder 自行安装 CA 证书与 `xz-utils`/`unzip`，base 的运行时变化不再使下载/GN/编译层失效；运行时阶段仍跟随本次 base。内容指纹同时给出 `ci_src_tag`（`src-ci-<fp>`）与 `release_src_tag`（`src-release-<fp>`）：四个 CI workflow 只读写前者，`release.yml` 只读写后者，历史 `src-<fp>` 已无消费方，避免 PR 产物让发布跳过真实构建。

- **CI 运行计划自解释（#992）**：`ci-run-plan.mjs` 把本次运行计划写成 `GITHUB_STEP_SUMMARY` 摘要 —— 模式、计划状态、`base → head`、是否 tiered、Chrome Fuzz ARM 是否必跑、Reverse 实际执行与跳过的子套件，以及每条 reason 的人读说明；未登记 token 原样保留（`未登记原因：<token>`），`reasons` 为空时显式标为按 fail closed 处理，不暗示干净跳过。跳过说明按 docs / draft-fast / 按输入收窄分别生成，不把模式跳过说成「已证明无关」。工程规范同时写明失败重跑的粒度是 job 而非 step：Re-run failed jobs 会整段重跑该 job 且下游随之重跑，降本杠杆是拆出可单独重跑的 job 与同 run 同 SHA 复用产物，不得跨提交复用「测试已通过」的结论。不改变任何路由判定、门禁强度或凭据范围。

### 修复

- **提示与错误反馈统一（#967）**：Toast 增加 `warn` 语义、同文案去重合并、按严重程度分层停留、悬停与焦点双 hold 暂停、手动关闭与详情复制、可挂恢复动作；页面自有 flash 收敛到 `useFlashMessage`，`HelpTip` 支持 Escape 关闭并保留触发器焦点；Toast 颜色改语义 token 并纳入 WCAG AA 断言。逐主题浏览器截图与键盘/触屏回归未执行。

- **Job 侧数据库冲突的可重试边界（#945）**：新 Task/Finding Report 的精确输入字节随 SQL 提交、领取后才投影文件；孤儿 Report 收口与终态重试共用同一套纯数据库有界重试，深层读取不再把可重试冲突压成业务缺口。成功报告输出仍禁止整体重放，历史缺冻结字节不补造，原始 SQLSTATE 与未知效果边界不变。

- **Pi OM / DSH 镜像治理（#979）**：启动前校验镜像内 DSH/Pi OM 治理产物与 wrapper 的精确 SHA-256，陈旧镜像不再被静默复用；OM 准入下限保持 `0.6.3`，不得高于随仓库 catalog 的实际发布版本（由回归钉住）。旧冻结 Job 不重写快照，不冒充正式 Release。

- **Pi RPC 大载荷链路（#944）**：单事件硬上限抬到 256 MiB（默认仍 8 MiB，可用 `DEEPSONAR_PI_RPC_MAX_EVENT_BYTES` 覆盖）；新增 `chunk` 帧重组（`DEEPSONAR_PI_RPC_CHUNKING` 灰度，默认关；30s 为真实 deadline，静默流到期即终止进程）；脱敏预览仍超 1 MiB 时保留事件与控制字段，只把超长字符串换成 `$piRef` 指针、数组按 128 项有界预览，无法压进上限时仍 fail closed；`prompt` 不重传（固定 Pi 1.4.0 不按请求 id 去重），只有 `get_state` 等只读命令同字节重试 3 次。分片产出方是外部 Pi CLI，本仓库只交付接收侧与灰度开关。

- **Pi 输出截断与有界恢复（#958）**：`stopReason=length` 不再当作正常结束，记录截断诊断后进入有界恢复（同 Session 查状态 → 必要时 compact → 短反馈继续，最多两次，每步重查完成门、租约与未知效果）；有效压缩需摘要与 `tokensBefore` 证据，连续无进展或 provider 内部连续截断时明确停止，并在最终错误里保留 length 次数、冻结模型预算与恢复尝试。`/models` 的 `context_length`/`max_output_tokens` 逐字段保留并冻结 configured/declared/effective/source，Pi `contextWindow`/`maxTokens` 与冻结预算同源物化；不新增 Role/Job 输出配置 API，不回写历史 Job。


### 升级注意事项

- **本版要求 schema 68**（`apps/scheduler/src/schema-version.ts`）。上一正式版 v0.6.14 与 v0.6.15 tag 都是 schema 67，schema 68 由 #954/#960 的 Skill 源发布隔离引入，因此 v0.6.16 是**首个要求 68 的版本**。仓库没有就地升级路径：非空数据库版本不匹配时 Scheduler 会直接拒绝启动（`database schema v67 does not match this Scheduler's v68 ... backup if needed, then rebuild from database/schema.sql`），升级前须按[发布专题](docs/RELEASE_RUNTIME_IMAGES.md#发布前门禁)做受治理备份与重建并完成验收，不能把 schema 67 的库直接交给 v0.6.16。
- 历史请求策略缺失/非法或多 Attempt 缺少策略回执时仍拒绝恢复，不补造额度；pending/unknown 效果须先结算。Pi 侧 `length` 截断现在会进入有界恢复，最多两次，耗尽后明确停止并保留截断原因、冻结预算与恢复尝试。

## [0.6.15] - 2026-11-06

### 修复

- **修复链的执行生命周期（#903 / #930）**：新增 append-only 修复代际、后续 Attempt 的 fencing、累计预算校验，并把恢复准入与请求策略持久化在 resume / rerun-current / 批量恢复的事务中应用（部分失败回滚）；正常创建、恢复、Hub Intent 与 PlanTask 子 Job 共用同一运行快照冻结，Pi OM 分配校验与管理员可见的配置失败显式报出。历史回执不改写，pending / unknown 效果仍保守准入。本条为 #903 的执行生命周期闭环，恢复链其余范围按技术评论继续跟踪，不据此关单。

- **Pi 完成修正链的派发落地（#913 / #919）**：会话已有被接纳的终态后，Gateway 对再次请求返回的 `COMPLETION_ALREADY_ACCEPTED` 拒绝不再被当作运行器失败抛出，Hub 派发提案按既有派生语义收口。没有已接纳终态的会话、宿主语义校验失败与普通运行器错误仍 fail closed；完成门、attempt fencing 与历史回执不变。

- **项目默认账号的显式选择与修复导航（#914 / #929）**：引用失效或存在多个匹配账号时，用户可从 Job 错误导航进入项目设置显式选择、更换或清除默认账号，默认变化同笔清除旧 `default_model_ref` / `fallback_model_refs`；保存显示服务器实际结果，加载成功前禁止保存，失败保留草稿。只有 `SNAPSHOT_STALE` 加结构化 `repair.code` 才指向账号修复，普通快照漂移、权限、租约与预算错误不冒充；无自动重跑，不改冻结快照。

- **Release resume 的原发布证据绑定**：默认分支恢复代码先校验原运行、成功阶段、不可变 tag 与 artifact 归档摘要，再复用冻结载荷和签名回执独立恢复 writeback / publish；不重建或重签镜像。拒绝错源、替换、缺失、过期及多 attempt 证据；发布查询错误不再被当作 Release 不存在，gate 使用实际签名目录。

- **发布回写 PR 的检查状态文案（#920 评审）**：创建 PR 时仅说明等待该 PR 的 `ci-summary` 与适用专项，不再在检查运行前宣称“已通过”。生成正文同时明确自动化身份；离线回归校验创建早于检查读取且正文没有提前通过声明。
- **Provider 删除与项目引用的一致性（#914 服务端切片）**：仍被项目白名单/默认账号引用的凭据以稳定 `CREDENTIAL_PROJECT_REFERENCE` 拒绝删除；impact 的项目列表与计数遵守调用者可见范围，删除完整性另按全局引用核对。项目 settings PATCH 在事务中验证并锁住有效、active、可访问的凭据，即使省略模型字段也不能写入悬挂 UUID；不把显式空白名单改成未收紧。GET 和启动清理使用原值 CAS；Skill 标记与 convergence 快捷规则仅更新当前 JSONB 对应字段，导入合并在事务锁内回读，避免无关写入复活旧账号引用。配置项目锁采用 `FOR NO KEY UPDATE`，与凭据迁移的外键 `KEY SHARE` 兼容。真实 PostgreSQL 回归覆盖两项目隔离、双向删除/写入、GET/Skill 交错及 Credential 项目迁移。本条记录 #925 服务端切片；默认账号选择与修复导航由本版 #929 补齐，见前条。
- **Provider 自定义请求头与所选上游一致（#918 / #921）**：Gateway、模型目录发现与推理探测共用服务端配置头解析。官方 Pi 顶层对象、config 对象及 config YAML 复用已有解析器；头只来自当前 endpoint 对应的 profile，空头集合不会借用其他 provider 的租户头，metadata 覆盖与 profile 不匹配时不混用。认证、逐跳/framing 处理与 Job 权限边界保持不变；本条仅记录配置头切片；本版 #923 / #928 的完整业务透传见下文。

- **任务删除/归档的提交边界（#904、#917 评审）**：知识工作、版本、提案、分配、评估、回执与设备租约历史都进入保留判定；仅清理任务的知识使用记录，不删除不可变治理证据或设备租约审计。删除和归档遵守 claim advisory → Canvas → Job → Attempt 锁序，事务内取消不调用 provision abort/provider cancel，真实提交后才执行资源清理。取消后注入 SQL 失败的 PostgreSQL 回归验证 Job/Attempt 恢复且 provider 未被中断；独立 session 回归验证归档先等待 Canvas，而非先占 Job。
- **单条效果结清如实报告剩余量（#899、#908、#917、#926）**：活动 Attempt 的效果仍交内核结算；结清一条历史效果但仍有残留时返回成功并单独报告 `backlog_clear=false` 与真实全局计数，重复、未命中与 active 目标返回失败，查询失败不再报告残留为零。单条人工审计、不重放与 replay policy 边界保持原样。

- **准入拒绝的持久 no-effect 回执有了真实桥接回归（#923 / #936）**：Gateway 对请求数额度耗尽、workload token cap 耗尽与准入事务有界重试耗尽都会按同 Job/Attempt/token/workload/请求 UUID 写持久回执，wrapper 只在读到该回执时把已知额度耗尽降级为可见诊断；新增回归覆盖首次与重新实例化后的 wrapper 经真实桥接读到回执，以及没有回执时保持 hard unknown 的反例。
- **生成前预算适配的边界被固定（#923 / #935）**：Claude 的上限只在平台拥有的生成边界（启动与每次 `--resume`）用同一次有界额度查询重算，存活进程内不逐请求改写已形成 body；DSH 在锁定 SDK 的生成前入口把超预算调用夹到余额、预算内调用按引用透传。
- **Reverse 原生验收不再被 egress sidecar 冷拉取打断（#923 / #937）**：验收用例在创建 sandbox 前从 `deploy/opensandbox/config.toml` 取出按 digest 钉死的 sidecar 镜像并有界重试预拉，取不到时给出明确的运行时不可用错误，而不是 sandbox 层的无信息 500。

### 变更

- **Model Gateway 透明传输（#923 / #928）**：获准请求只替换认证与服务器绑定目标，方法、原始 path/query、端到端业务头与 body 字节不再经业务白名单、JSON 重序列化或模型参数改写；上游状态码、响应头与 SSE 按原始字节返回，不隐式重试、不跟随跳转、不自动解压。Job token 不转给上游；入站与最终出站 target（含一次百分号解码）以及 body/header/trailer 都做精确凭据检查；同层 Provider 配置中同名大小写冲突、重复认证、原值 CR/LF 与非法 framing 明确拒绝；合法重复端到端业务头保留，逐跳头在连接边界消费。新 Job 快照记录 `gateway_provider_binding`，route/header/model 配置变化返回 `GATEWAY_PROVIDER_BINDING_CHANGED`，不把旧租户头发给新目标。请求预算在生成前应用（Claude / Pi / DSH 各自的锁定入口），不靠代理改写已形成的请求。边界与未完项见 [透明传输专题](docs/MODEL_GATEWAY_TRANSPARENCY.md) 与 [ADR 0017](docs/architecture/adr/0017-transparent-gateway-settlement.md)。

- **开发分支按用途命名（#931 / #933）**：禁止以 AI / Agent 工具名开头（`agent`、`codex`、`cursor`、`claude`、`copilot`、`chatgpt`、`gemini`、`openai`，含 `/`、`-`、`_` 与嵌套路径、不区分大小写），推荐 `feat/`、`fix/`、`docs/`、`refactor/`、`test/`、`chore/` 前缀。规则唯一实现在 `agent-harness/branch-name-policy.mjs` 并由 `ci:unit:ci-routing` 回归；GitHub ruleset 20986002 同步到 32 条模式后，原 PR 作者报告 refs API 探针对 `agent/`、`Agent/`、`agent-`、`agent_`、`codex-` 拒绝、对 `feat/` 允许；这不是本次独立复验，服务端大小写与嵌套匹配差异仍待评审收口，不声明所有组合与本地规则一致。既有分支、历史引用与 tag 不变。

### 升级注意事项

- schema 仍为 67（2026-11-06 源码核对），本版无新增 schema 迁移。历史请求策略缺失/非法或多 Attempt 缺少策略回执时拒绝恢复，不补造额度；pending/unknown 效果须先结算。Claude Code 运行中额度不足仍可显式拒绝，DSH 不承诺持久会话恢复。工程基线与正式发布证据的区别见[发布说明](docs/RELEASE_RUNTIME_IMAGES.md#v0615-集成证据与升级边界)。

## [0.6.14] - 2026-11-05

> **v0.6.14 已正式发布（2026-11-06）**：[Release run 42037159429](https://github.com/SummerSec/DeepSonar/actions/runs/42037159429) 的 attempt 1 在 `reverse-image-builds (arm64)` 的 REA Job 验收中失败——`timeout` 是该用例的预期模式，而创建 sandbox 时 Egress sidecar 启动失败（`Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED)`），实测得到 `failed`；验收记录只有一次 Attempt、`sandbox_id` 为空、`retry_scheduled` 为空、`redispatch_calls=0`。该失败只证明创建阶段的 sidecar 启动失败，不证明重试耗尽或运行超时。attempt 1 的 prepare-release、platform-signatures 与 release-publish 均 skipped，没有冻结载荷可复用。同一 run 的 [attempt 2](https://github.com/SummerSec/DeepSonar/actions/runs/42037159429/attempts/2) 重跑相关阶段，分别于 2026-11-06T05:15:10Z 和 05:15:47Z 新生成冻结载荷 `13478624844` 与签名证据 `13479262779`，再于 05:16:02Z 发布原 tag（非 draft/prerelease，5 个附件）。这不是 release-resume，也没有发布本轮新代码；tag 仍指向 `06e5597d07727ef055aa5094b5af3726de609aef`。上述元数据不替代逐通道镜像 inspect 或重新验签，也不证明镜像是否覆盖。writeback job `127726870988` 失败；2026-11-06 核对 [#938](https://github.com/SummerSec/DeepSonar/pull/938) 仍待审批/合并，main bundled 清单和部署示例仍为 0.6.13，整体 run success 不代表回写成功。本轮新代码仍须经新的 v0.6.15 发布。该版本的内容（#910 / #912、#916）随 `v0.6.14` 交付，不重复计入 `0.6.15`。

### 修复

- **普通 Hub 的 Plan 前置要求范围（#910 / #912）**。Plan v2 bootstrap 仅约束已启用 Plan 的任务。没有 objective、活动 Plan 或历史显式 Plan owner 的普通文本任务继续使用既有 Hub Intent 路径，目标缺失本身不再触发人工阻塞。已启用 Plan 的目标读取、版本、预算与停止约束继续执行。

- **Reverse 原生 CI 磁盘准备（#916）**。在原生构建与真实镜像导出测量前复用已有 hosted-runner 磁盘准备，保留既有镜像体积预算和真实验收步骤。

### 已知问题

- **Pi 完成修正链的派发阻塞（#913）在本 tag 上仍未修复**。该 tag 只修正 Plan 提示词范围及其摘要校验，完成接纳后的正常退出、回执结算与 Worker 派发仍由 #903 / #913 跟踪。该缺陷已由后续 #919 修复并随 `0.6.15` 发布，本节保留为当时事实。

## [0.6.13] - 2026-11-05

### 修复

- **项目 Provider 与 Pi 模型配置（#907）**。项目设置按当前项目加载 Provider 列表，Pi 模型标识保持原值，凭据探测及运行快照使用一致的模型名称。
- **Knowledge/Skill 拒绝反馈（#903 / #911）**。领域分类、稳定错误码、字段路径和下一步建议透传到实际运行工具响应，权限、生命周期和治理拒绝保持对应分类，回执键归属冲突与用量冲突分别处理。

- **写回必须真的更新 bundled 清单（#899）**：v0.6.12 的写回只提交了 `deploy/.env.example`，`deploy/runtime-image-registry.json` 仍停在 0.6.11 —— 抽出脚本来时把「checkout 前先捕获 payload」丢了，而 `git checkout -f -B … origin/<branch>` 会把已被覆盖的受版本管理文件恢复到默认分支版本，于是捕获到的是旧清单、提交里只有 env。现在两步捕获都在 checkout 之前，且在提交前用 payload 版本自检（清单 `platform_version` 与 `DEEPSONAR_VERSION` 都必须等于本次 `VERSION`），任何捕获错误会直接失败而不是产出半更新提交或静默「已是本次内容」早退；只有两个文件都已是本版内容时才允许跳过。
  - 新增 `agent-harness/test-release-writeback-order.mjs`：在临时 git 仓库里真实执行脚本（假 payload + 假 node 辅助），断言提交**同时**包含两个文件、清单里是 payload 版本、且已一致时不会产生空提交。
  - 本 PR 同时修正 main 上已错位的清单：用 v0.6.12 的冻结载荷把 `deploy/runtime-image-registry.json` 更新到 `platform_version=0.6.12`，与 `.env.example` 对齐。
- **硬删除任务不再因知识引用 500（#904）**：`DELETE /tasks/:canvasId` 在 Job 留下 `project_knowledge_usages` 时命中外键约束报 500。运行期记录（`project_knowledge_usages`、`device_leases`）现在在删除 Job 之前于同一事务内按画布清理；而知识工作/版本（`project_knowledge_work`、`project_knowledge_versions`）是不可删的治理证据（#752），因此在**取消任何 Job 之前**先预检并以 `409 TASK_DELETE_KNOWLEDGE_RETAINED` 拒绝，附带保留计数与下一步说明——拒绝时确实什么都没发生，不会被说成"已取消"。回归在独立 PostgreSQL 库上验证两条路径（有 usage 删除成功、有工作记录时 409 且画布/Job/记录全部仍在）。

### 变更

- **未知效果的受审计人工结清（#899 / #908）**：`interrupted` 的 `agent_run` 效果在平台证据上永远不可判定（中断路径没有进程退出证据），却会永久阻塞跨 schema 维护升级，逼运维手改库。新增 `settleEffectByOperator` 与对账 CLI 的 `action: "settle"`：只结清单个 effect（UUID 校验、无批量入口）、`outcome` 限定 `not_applied|applied_run_terminated|delivered`、`evidence` 必填并原样进 `settlement_json.operator_evidence`，写入 `reconciled_by=operator-settlement` 与 `evidence_ref`，重复调用返回未结清而不是覆盖，且**不触碰 `replay_policy`**——结清是记录事实，不是授权重放。

### 已知问题

- **Pi 完成修正链仍有派发阻塞（#913）**。完成提案持久接纳后，后续模型请求被 Gateway 以 `COMPLETION_ALREADY_ACCEPTED` 拒绝，Pi 运行器可能将其判为失败，使缓冲中的 Hub 派发提案未落地。该路径尚未修复，重新入队或初始运行不代表完成与派发闭环通过。相关生命周期恢复继续由 #903 / #913 跟踪。

## [0.6.12] - 2026-11-05

### 修复

- **发布拆成可重入阶段，写回不再阻塞 Release（#893）**：v0.6.4/v0.6.5 一次成功，从「默认分支要求 `ci-summary`」那一刻起每次都要人工补救——回写与建 Release 串在同一个 job 的末尾，任一失败就废掉整轮（v0.6.6 直推被拒、v0.6.8 四次尝试、v0.6.9 前置检查 403、v0.6.10 等审批超时、v0.6.11 撞上 runner `docker info` 超时）。现在：
  - `release-publish` 与 `release-writeback` 是**两个独立 job**，都只消费同一份冻结载荷；`release-writeback` 带 `continue-on-error`，写回失败仍然可见但**不再扣住 Release**，Release 已存在也不会阻塞写回；
  - 回写与发布的两段 shell 抽成 `agent-harness/release-writeback.sh` / `release-publish.sh`，两个入口共用同一份实现（含「已是本次发布内容则早退」与「Release 已存在则不改写」的幂等保护）；
  - 新增可重入入口 `.github/workflows/release-resume.yml`（`version` / `source_run_id` / `stages=both|writeback|publish`）：**复用原运行的 payload 与签名证据**完成 P3/P4，不必重建镜像；
  - 新增 `agent-harness/test-release-stages.mjs` 钉住上述结构：发布不依赖写回、写回失败被容忍、两个阶段都用共享脚本、resume 复用 artifact 且幂等。
- **技能保鲜补齐（#893 顺带）**：`skills/**` 此前只被「pnpm 脚本存在 / 相对链接 / 已删机制」检查，**schema 版本字面量与技能自带脚本都没人管**——`skills/deepsonar-management/scripts/test_deepsonar_api.py`（12 个用例）从未接入任何 CI。现在版本字面量扫描纳入 `skills/**`、新增 `ci:unit:management-skill` 并挂进 gate、清掉 `references/api.md` 里过期的「本轮优先发布 v0.6.3」表述（改为以 tag 为准，不复述版本号）。
  - **端点清单不再允许静默过期**：`references/api.md` 实测缺 35 条真实路由（devices / device-leases、项目知识库、`/tokens`、`/users`、`/auth/ws-ticket`、`/platform/updates`、Finding 的 `candidates` / `lexical-search` / `evidence-trace` / `verify-status`、项目 Skill 白名单、报告 availability/refresh、镜像 `registry/reconcile` 与 `visibility`），同时有 3 条 scope 与实现不一致（`/reports/:id/markdown`、`/runtime-images/registry/apply`、`/terminal-ws`）；全部按 `auth.ts` 的 `ROUTE_SCOPES` 补齐并修正。
  - 新增 `scripts/test_api_reference_coverage.py`：以 `ROUTE_SCOPES` 为真值，双向校验「实现里的路由都在 api.md」「api.md 的 scope 与实现一致」「api.md 不发明实现里没有的路由」，跟随 `ci:unit:management-skill` 进 gate。SKILL.md 同时写明哪些区域没有 CLI 子命令、需直接按 HTTP 契约调用，避免 Agent 以为缺命令就等于缺能力。
- **补回 v0.6.11 的 bundled 清单与部署示例**：v0.6.11 的 release job 在回写阶段被 `GITHUB_TOKEN` 创建的 PR 的审批门挡住（`WRITEBACK_RUN_AWAITING_APPROVAL`，已做到秒级报出而不是等满 90 分钟），Release 未创建、默认分支清单停在 0.6.10。本 PR 用该次运行已产出并通过 `generate-runtime-image-registry.mjs --check` 的 frozen 清单（`platform_version=0.6.11`）更新 `deploy/runtime-image-registry.json` 与 `deploy/.env.example`；Release 由同一次运行的签名载荷在回写落地后补齐。
- **同一采样半真的锁等待不再是门禁的随机红线（#881 follow-up）**：`task-finalization-lock-order.integration.test.ts` 与 `shared-asset-lifecycle.integration.test.ts` 仍按单次采样断言 `wait_event_type='Lock'`——`pg_blocking_pids` 已包含持有者、而等待类型还在切换时，这一次采样就会红（本轮 gate 实测：`null !== 'Lock'`）。`domains/context/context-lock-order` 在 #881 已改为「两个谓词同时成立才返回」，剩下两处现在同样收紧：要求 `blockers`、`wait_event_type`、`query` 边界在同一份样本上同时成立，最终状态不变，只去掉「某一次采样恰好卡在状态切换」的假失败。

## [0.6.11] - 2026-11-05

### 修复

- **`needs_human` 不再接收系统侧原因（#890）**：生产库里 37 条 `needs_human` 中 **35 条（94.6%）** 的原因是 `budget_exhausted`(14)、`boot_stale_open_verification_round`(9)、`cancelled`(7)、`pending_*_stalled`(4)、未知原因(1)——全部是我们自己机理的事实，不是需要人做的判断；它们之所以落进人工，是因为 `classifyVerifyTerminalReason` 的白名单里只写了 `max_verification_rounds` / `verify_cancelled` 这类码，现场的码对不上就兜底到 `needs_human`。
  - 分类器现在显式列出**系统侧 inconclusive 原因**（预算、取消、启动对账的陈旧轮次、停滞唤醒、`inconclusive_escalate_after_*`），并把这些与「未知原因」统一收敛为 `inconclusive`；
  - `needs_human` 只保留给**能力边界**（`verify_needs_human` / `credential` / `missing_device` / `business_decision` / `capability_limit` / `external_authorization`）；
  - Hub 的「停滞升级」不再无条件建人工任务：`ports.markFindingNeedsHuman` 改名并改实现为 `settleStalledFinding` → 走分类器，停滞的 Finding 收敛为 `inconclusive`，不再创建 human Action；
  - 新增 `deepsonar_verify_policy_gap_total`：未知原因被计入「策略缺口」，让缺失的规则可观测，而不是静默变成人工或静默消失；
  - 不降低验证门槛：不自动 `confirmed`、不改 `disposition`、不重放 `unknown`；`fact_first_rejected → refuted` 的映射保持不变。

### 修复

- **REST 创建任务时可以直接初始化用户 objective（#887）**：`POST /projects/:id/tasks` 此前不接受 `plan_objective`，创建出的任务在 Plan v2 下无法提交首个计划——`graph_query(kind=plan_objective)` 报「没有已持久化的用户目标」，`submit_plan` v2 也被拒，Agent 只能让授权用户额外发一次 `PATCH /tasks/:canvasId`。现在创建请求可带可选 `plan_objective`，服务端用**与 PATCH 相同**的 `applyPlanObjectivePatch` 校验并在创建 Canvas 的同一事务内落库（首版 revision=1、identity 由服务端生成）；不传时行为不变，也不会凭空生成目标。权限边界不变：目标仍只能由授权用户通过用户入口设置，Agent 的 plan payload 不能携带它。

### 修复

- **回写识别「等待人工批准」的运行，立即给出该做的动作（#887）**：`GITHUB_TOKEN` 创建的 PR 被 GitHub 视为外部贡献者，其 workflow 运行要等维护者批准；等待期间 PR 的检查汇总为空，回写按「未结论」继续轮询，最终耗尽预算（v0.6.10 实测：建 PR 后 gate 停在待批准约 1 小时，回写在 90 分钟后以 `WRITEBACK_CHECK_TIMEOUT` 失败，而 PR 其实已经可合并）。现在轮询时若发现该 SHA 的运行处于 `waiting`/`action_required`，立即以 `WRITEBACK_RUN_AWAITING_APPROVAL` 失败，并在消息里给出 run id、PR 编号与「批准后重跑本次 release job」。发布文档同步写明这次人工批准是「不放宽必需检查」的固有成本。

## [0.6.10] - 2026-11-04

### 修复

- **回写链路三处修复合入后的首个发版（#880 / #881 / #883 / #884）**：本版用于实际验证「先开 PR、由 `pull_request` 事件跑门禁、再合并」的自动回写路径——v0.6.6 到 v0.6.9 的发布都因回写问题需要人工补齐。内容为：缺权限时不再阻断（仅明确读到 false 才失败）、bot 分支 lease 覆盖、去掉 dispatch 改为 PR 触发、锁序回归的等待谓词改为轮询、以及补回 v0.6.9 的 bundled 清单。

### 修复

- **回写的权限前置检查读不到时不再阻断发布（#883）**：上一个版本加的前置检查调用 `repos/<repo>/actions/permissions/workflow`，该端点需要仓库管理权限，workflow 的 `GITHUB_TOKEN` 直接 403（`Resource not accessible by integration`），于是检查本身成了新的发布阻塞（v0.6.9 实测）。现在只有**真正读到** `can_approve_pull_request_reviews === false` 才失败；读不到视为未知并继续，真正的错误仍由开 PR 那一步给出。fail-open 的代价是失去秒级诊断，但不会让发布必然失败。
- **补回 v0.6.9 的 bundled 清单与部署示例（发布补齐）**：v0.6.9 的 release job 在回写步骤因权限前置检查 403 失败，Release 未创建、默认分支清单也停在 0.6.8。本 PR 用该次运行已产出并通过 `generate-runtime-image-registry.mjs --check` 的 frozen 清单（`platform_version=0.6.9`）更新 `deploy/runtime-image-registry.json` 与 `deploy/.env.example` 的三条平台镜像 digest；对应的 Release 由同一次运行的签名载荷与证据附件补齐。

## [0.6.9] - 2026-11-04

### 修复

- **回写在缺权限时立即失败、并覆盖遗留 bot 分支（#880）**：v0.6.8 的回写已经等到 `ci-summary passed`，却在建 PR 时被 `GitHub Actions is not permitted to create or approve pull requests` 拒绝——该仓库开关关闭，而检查发生在满一轮门禁之后（22 分钟）。现在回写先查 `actions/permissions/workflow` 的 `can_approve_pull_request_reviews`，关闭时以单条可执行提示（`WRITEBACK_PR_PERMISSION_MISSING`，指明设置位置）在秒级失败，且在 dispatch 之前。同时 bot 分支改为 `--force-with-lease` 覆盖：它是 workflow 独占的可丢弃分支，上一次尝试留下的同名分支会让普通推送因非快进而失败（v0.6.8 attempt 2 实测）。
- **锁序回归的等待谓词不再被单次采样的竞态打断（#881）**：`context-lock-order.integration.test.ts` 的 `waitForBlocked` 在 `pg_blocking_pids` 已包含持有者、但同一次采样的 `wait_event_type` 仍为 `null` 时立即断言失败（#880 的 gate 因此转红，同一代码在 #878 上通过）。现在只有在「被正确阻塞 且 `wait_event_type = Lock` 且语句边界匹配」同时成立时才返回，最终要求不变、只把断言时机改成轮询，属于收紧而非放宽。
- **回写改为「先开 PR → 由 `pull_request` 事件跑门禁 → 等 PR 上下文检查 → 合并」（#880）**：v0.6.8 的 attempt 3 里 `gh workflow run` 派发的运行确实跑出了 `ci-summary passed`，但该 check 不在 PR 的 rollup 里，PR 因此一直 `BLOCKED`（rollup 为空）——必需检查无法通过 dispatch 满足。现在回写推分支后直接开（或复用）PR，由 `pull_request` 事件触发 `ci.yml`，轮询 PR rollup 里的 `ci-summary`，再等 `mergeStateStatus` 到 `CLEAN` 合并；同时去掉 dispatch（少一次满门禁等待），并把 `UNKNOWN`（可合并性仍在计算）与 `BEHIND`（仅基线前移）从致命状态中移除，只有 `DIRTY`/`CONFLICTING` 直接失败。

## [0.6.8] - 2026-11-04

### 修复

- **Release 回写改为经 PR 合并，直推默认分支在检查已通过时仍会被拒（#877）**：v0.6.7 的 Release 跑完镜像与签名后，回写步骤已经等到 `ci-summary passed on 8f3479d4`，紧随其后的 `git push origin HEAD:main` 仍被规则拒绝（`push declined due to repository rule violations`），Release 未创建，最终靠人工从 `bot/sync-runtime-registry-v0.6.7` 开 PR 才把清单合并进去。现在回写走与人工合并相同的路径：推 bot 分支 → 显式 dispatch `ci.yml` → 等 `ci-summary` → 开（或复用）PR → 轮询 `mergeStateStatus` 到 `CLEAN` → `gh pr merge --merge` → 用 `compare` 校验默认分支确实包含该提交 → 删除分支。任何一步失败都不移动默认分支并保留分支供排查；错误信息保留远端 `remote:` 行，不再只给退出码。没有为 bot 增加 ruleset bypass，也没有改用可写 PAT。
- **unknown 外部效果不再把已完成的 Job 拖死（#874）**：此前 attempt 中断时无条件把在途效果刷成 `unknown`，而唯一的对账入口是宿主侧升级 CLI，运行期没有任何自动触发；结果是一个已产出完整结论的 Job 卡在完成门 → 挂 `waiting_human` → 被 Reaper 判「人工等待超时」→ 永久 failed（现场 24 个 Job 因此全部无法成功）。
  - **中断时只结清有正面证据的效果**：`markAttemptInterrupted` 先把 attempt 置为 `interrupted`，再结清 `gateway_model_request`（有 `job_usage_ledger` 行）与 `canvas_delivery`（节点已存在）；`agent_run` 与缺少 `sandbox_id` 的 `provision` 仍保留 `unknown`——数据库状态只说明 Scheduler 停止等待，不证明 runner 已退出（销毁在事务提交后才发生，失败仅记日志），也不证明创建未发生。`interrupted` 不加入全局终态枚举（该 attempt 仍可被续跑）。
  - **周期性对账**：新增 `startEffectReconcileLoop`，启动时先跑一次并每 5 分钟复用 `runEffectReconcile`（`operation_id` 前缀 `runtime-reconcile:`，与升级期 CLI 的审计归因区分开），只结清 `auto`、`undecided` 维持 `unknown`、从不重放；单次失败只记录并等下一轮，不影响调度。
  - **Reaper 判定前先对账**：`reapWaitingHumanTimeout` 先锁住超时候选、对每个 Job 做一次定向对账（Job → effect 的锁序与人工消息路径一致），本次确实结清了阻塞时**不在同一轮判死**；仍有残留时错误信息点名 effect 类型，且最终语句重新核验人工等待截止时间，避免按旧等待误杀新等待。运行期对账只处理非 `active` 的 attempt，不会为正在创建的资源伪造证据。
  - 未做（本 PR 范围外）：已 failed 的历史 Job 不会被复活；`replay_policy` 白名单未扩大；现场 122 条存量 `unknown` 仍需跑一次对账 CLI 清理（这些项按现有规则全部可 `auto` 判定）。

## [0.6.7] - 2026-11-04

> 本节记录实现变化；正式发行状态与工程验收以对应 [Release](https://github.com/SummerSec/DeepSonar/releases/tag/v0.6.7) 的完整 Actions、原生双架构、配置镜像通道、签名、catalog/部署引用回写及附件证据为准，不表示生产部署已经执行。schema 保持 67，私有 workspace package 版本不变。质量、成本和 SLA 保持 `unknown` / `not_evaluated`；#834 按用户要求暂缓。

### 修复

- **数据库锁冲突不再直接终止本可安全重试的请求（#871/#873）**：context 在同一事务按 Job → Attempt 原子保存投影；Gateway admission 对请求前、已回滚的纯数据库事务做有界冲突重试，提交后才发一次上游请求。重试与耗尽分别输出低基数指标，日志关联 Job/Attempt。新增真实 PostgreSQL 旧序 `40P01` 负对照、精确 `NOWAIT` 锁序探测、生产终态整束回滚和失败 barrier 清理回归源码。
- **OM 安全降级保留真实 Pi SDK 可见的宿主证明（#873）**：已证实未提交的 admission、请求前 transport 且持久零用量/`never_started` 结算成功时，用结构化 `error.message` 保留可信 `not_started`。Provider 503、伪造载荷、pending/unknown 和结算失败继续拒绝降级；不重发外部请求、不重复记账。真实 Gateway handler 与镜像 Pi RPC 场景同步覆盖。
- **忙锁候选不占用领取槽位（#871）**：领取按有界候选页分别开启事务，每页重新核验暂停、scope 与实际配额，保持 Canvas → project → Job → Attempt 锁序。只计成功领取，忙 Canvas/Job 可跳过并在提交释放本页锁后继续后页。首事务页失败整页回滚；后页失败明确报告并返回前页已提交领取，交给执行器启动，不丢弃已提交工作。
- **共享卷准备与清理绑定独立 generation（#871）**：同 Job 使用独立 PostgreSQL session 串行生命周期，并在 prepare、只读挂载、资源绑定到清理间重验当前/latest Attempt。Docker volume/helper 名称包含独立 generation；prepare 只操作自己的资源，cleanup 固定严格资源快照并在破坏性操作/重试前重验许可，旧流程失锁后不能采纳或删除后继 generation。helper 按精确容器 ID 删除，卷非 force 删除，跳过与失败分开记录。
- **旧 Attempt 不续租或自动重试后继执行（#871）**：每个运行持有自己的 timer stop closure；续租在 Job → 最新 Attempt 事务核对 active/cancel 与双方 sandbox 身份。opaque runner 已被调用后的失败保持 unknown，即使没有 sandbox 也不推断未开始；自动 provision retry 要求明确 `never_started` 且 `external_effect` 为 JSON boolean false。

### 变更

- **完成阻塞可通过受治理对账或有界停止收敛（#874）**：保留原完成负回执，另持久化宿主恢复事实和去重 wake，Hub 只能针对冻结引用、当前权限/lease、原期限/预算及 revision/evidence CAS 提交严格 `reconcile_effects` 或 `stop`。只用精确 effect 的宿主 ledger 对账，不重放 unknown、不自动成功或复活终态。手工 pause、人工/Verify 等待和其他活动 Hub 的门保留；HTTP 200 仅 `persisted_deferred`。
- 尚未启动的恢复 Hub 若因证据变化、原 deadline 到期或原执行关闭而失效，仅在真实 root/wake/dedup 绑定、无任何 Attempt/effect/启动痕迹时严格收口。旧 wake 消耗不重置，新证据须重新准入；忙 Canvas 在 claim 初选跳过。已退出会话/新 Attempt 的完整 continuation 仍未交付。
- 需求、traceability、架构视图、ADR-0015、专题和验收入口同步；新增真实 HTTP receipt → semantic ingestion、生产 Reaper token/audit/Canvas/Plan、跨 scope/CAS/暂停/额度/重启及共享资源竞态回归源码。新增测试是否通过以最终候选 Actions 为准。

### 既有更新提示修复

- **平台更新横幅不再声称宿主机升级尚未实现（#869）**：管理员横幅此前写「请在宿主机执行 deploy.sh upgrade（尚未落地，见 #740）」——宿主机受控升级其实已随 v0.6.0 交付（#740 未实现的只是可选的「Web 发起升级」），而且裸 `upgrade` 没有 action，会被维护状态机拒绝为 `INVALID_MAINTENANCE_ACTION`。现在提示改为两步受控流程：先 `./deploy/deploy.sh upgrade check --to v<目标版本>` 审核阻断项与风险，再 `./deploy/deploy.sh upgrade apply --to v<目标版本>`（有风险时附 `--approve-plan-hash <本次计划哈希>`），并指向 `deploy/README.md` 的受控升级章节、明确「Web 只提示版本，不代执行升级」。目标版本取自状态字段而非写死在源码；schema 重建提醒、changelog 链接与检查失败语义保持不变。
  - 前端回归覆盖：普通更新、需 schema 重建、无更新、检查失败，断言不再出现「尚未落地」、指引包含 `check`/`apply` 子命令与文档入口、且不固定到某一发布版本。
  - 旧部署要继续看到旧文案，直到获取包含本修复的 Web 镜像重建部署；本修复只影响新构建。

## [0.6.6] - 2026-11-03

### 变更

- **进程被杀后的完成回执恢复有了自动化验证（#835 第 1 项）**：新增 `completion-crash.integration.test.ts` 与 `crash-server.fixture.ts`，起一个**真实子进程**（node + tsx loader）跑真实 Control API，在 `mark_job_done` 的 commitment 阶段 `SIGKILL` 自己——回执已持久、HTTP 响应未写出。断言：子进程以 SIGKILL 退出、Job 未转终态；**全新进程**用同一幂等键重放拿到同一张回执（`receipt_ref = completionReceiptId(job,key)`），且 `control_receipt` 行数与 `job_attempts` 行数取自聚合值各为 1（此前误读 RowList 的行数，断言形同虚设，已修）。该套件有独立 `crash-recovery` job（15 分钟预算），不占用 gate 的 40 分钟关键路径。
- **词法检索的数据库侧压力与隔离验证（#835 第 2 项）**：新增 `lexical-pressure.integration.test.ts`（固定种子、两个项目各 1000/10000 条合成 findings），断言 20 次顺序 + 8×5 有界并发下每次响应窗口不缩短（`examined === 128`、`items <= 25`）；把本轮**所有**返回的 finding id 汇总后一次性回查归属（同一项目的行数必须等于返回条数，且回查集合非空），而不是抽样排除另一项目的若干 id；记录 `pg_stat_database` 的 temp files/bytes 与 blks read/hit 增量、锁与会话数、`EXPLAIN (ANALYZE, BUFFERS)` 到 `artifacts/lexical-pressure`，有独立 `lexical-pressure` job。
  - 口径：合成规模（行形状与数量固定、标识随机），只覆盖上述合成查询负载；**不含**超时注入负例、容量/SLA 或关系质量结论；宿主文件缓存无法在容器内清空，不宣称「冷缓存」。
- **Pi Observational Memory 长会话增长的自动化测量（#835 第 3 项）**：`agent-harness/fixtures/pi-om-real-rpc.mjs` 新增 `runGrowthProbe()`，在真实镜像内跑「多轮 + 重启续跑」的合成负载，按轮次记录 agent 目录（session ledger）、workspace、observer/reflector 请求数与帧数的**磁盘字节**，断言取的是**重启前冻结**的对象：重启后显式召回该 observation id，其来源必须全部落在重启前记录的 source entry 内；旧 ledger 前缀按字节哈希核验未被改写（不是比较目录总量）；失败诊断只输出状态/阶段/计数等元数据，不序列化原始记录；另有一例「全新 session 不得召回重启前 observation」作为负向对照，防止正向用例空过。`ci.yml` 新增 `pi-om-growth` job（自建 base 镜像、35 分钟预算、上传 `artifacts/pi-om-growth`），`pnpm ci:smoke:pi-om-growth` 为对应入口。
  - 口径：合成规模，不宣称容量/SLA 或公开质量结论；字节数是标准落盘统计。

### 修复

- **Release 回写不再绕过必需检查（v0.6.6 发布阻塞项）**：`release.yml` 的 bundled 清单回写原先直接 `git push` 到默认分支，默认分支启用 `ci-summary` 必需检查后该推送被拒（`Required status check "ci-summary" is expected`，v0.6.6 因此没有产出 Release）。现在回写推到 `bot/sync-runtime-registry-v<version>` 分支，显式 `gh workflow run ci.yml --ref <branch>`（`GITHUB_TOKEN` 推送的分支不会自动触发 workflow），轮询该 SHA 的 `ci-summary`，只有 `success` 才快进到默认分支并删除临时分支；失败/取消/跳过/90 分钟无结论都不移动默认分支。没有为 bot 增加 ruleset bypass，也没有改用可写 PAT 跳过门禁。
- **运行镜像版本标签不再随发布重标，reverse 门禁改按产物身份校验（v0.6.6 阻塞项）**：此前为了满足「reverse 版本必须等于 platform 版本」的断言，发布时会把复用构建的记录**就地重标**成平台版本。该字段参与 Scheduler 的 `(runtime_image_id,digest)` 写入与最低运行镜像下限判断，重标会让未变化的旧内容「升级」到新标签——例如原标 `0.6.4`、下限 `0.6.5` 时本应判为过低，重标为 `0.6.6` 后即通过，而内容从未重建。因此改为版本轴独立：复用构建保留「由哪一版构建」，`agent-harness/test-reverse-runtime.mjs` 与 `apps/scheduler/src/reverse-runtime-project-opt-in.test.ts` 的同号断言改为按产物身份校验（最新标签不低于 `min_runtime_image`、canonical digest、amd64+arm64、三通道 `inspect_digest` 一致），bundled 清单的 `deepsonar-reverse` 回到真实构建版本 `0.6.4`（digest 未变）。需要更晚 reverse 的平台发布必须真实重建并产出新 digest，而不是改标签。
  - 说明：v0.6.5 的修复只改了 descriptor 复用路径（`reuse-catalog-descriptor.mjs`），组装路径会把它重新写回旧版本号；本次两处一致。
- **v0.6.5 的 bundled 清单与 reverse 版本不一致（发布后回归）**：release 的 reverse 构建在 v0.6.5 命中指纹复用，`write-release-runtime-descriptor.sh` 沿用了上一版权限记录，于是 `deploy/runtime-image-registry.json` 出现「platform 0.6.5 + reverse 0.6.4」，`test-reverse-runtime.mjs` 的静态门禁在 main 上转红。现在复用路径会把 descriptor 重新标记为本次发布的版本（digest 与证据不变），并补上 v0.6.5 的 reverse 记录；发布清单校验与 reverse 门禁均通过。

## [0.6.5] - 2026-11-02

### 变更

- **PR 按 Draft / Ready 分层验收（#836）**：新增 `agent-harness/ci-run-plan.mjs`，在同一个分类器之上产出运行计划（`docs` / `draft-fast` / `ready-full` + 必须运行的专家套件 + 原因 + base/head），专家套件的路径基线直接读各自 workflow 的 `pull_request.paths`，清单不会与计划漂移；分类失败、diff 读不到、缺 SHA 一律 fail closed 到「全部套件」。
  - `ci.yml` 增加 `pull_request.types`（含 `ready_for_review` / `converted_to_draft`）、`plan` 输出、`draft-fast`（frozen install + `pnpm -r typecheck` + 按路径映射的无服务单测，不起 PostgreSQL）与 `ci-preview`（Draft 只出非 required 预览）；`ci-summary` 在 Draft 上跳过，只在 `ready-full`/`docs` 出具合并结论。
  - 五个专家工作流（reverse / chrome / clickhouse / mobile / openharmony）各新增 `plan` 作业并跑同一个 `ci-run-plan.mjs`，重活矩阵仅在 `mode == ready-full` 时启动；`push@main` 与手动运行保持完整矩阵，PR 触发仍由各工作流自己持有。
  - 开关是仓库变量 `CI_PR_MODE`：只有 `tiered` 启用分层，未设置/非法/`full` 时恢复分层前的完整 PR 验收；没有 `off`/`skip-all`。
  - 尚未接入：专家套件迁移到 `ci.yml` 的 `workflow_call` 统一入口、ruleset/分支保护实际核对、失败注入与前后各 10 次 PR 的均值采集。这些未在 CI 上执行，不能按已交付计。

### 修复

- **podman 宿主维护升级：成功的 `docker exec -i` 不再被判失败（#845 缺陷 5）**：`pg_restore --list` 读完归档 TOC 即关闭 stdin，Node 仍在向大备份管道写入，podman 下稳定返回 `EPIPE` 且**退出码为 0**；`run()` 原先把 `result.error` 与「退出码非 0」统一判失败，于是 197MB 备份的校验必然失败。现在以退出码为唯一判据（`isRunFailure`），`status === 0` 时 EPIPE 按成功处理；失败信息改为携带退出码/信号/错误码，可选 `DEEPSONAR_UPGRADE_DEBUG_STDERR=1` 输出**脱敏且截断**的 stderr（默认不输出，保持「不吐 PostgreSQL 诊断」的既有约定）。
- **podman 宿主升级不再卡在 `compose up --wait`（#845 附带问题）**：podman 不自动执行周期 healthcheck，容器已 `Up (starting)` 而 `/health` 已 `ok:true`，`--wait` 会一直等到超时。三处启动点去掉 `--wait`/`--wait-timeout`，就绪改由已有的 HTTP 断言（`ok` + `ready` + `version`，维护路径再加 schema 与数据库断言）判定，覆盖不降反升。
  - 未修：缺陷 1（catalog 拉取重试 / DNS `ipv4first` / `--catalog` 离线通道）、缺陷 2（buildx `imagetools` 与 `docker context` 缺失时的能力探测与 Registry v2 回退）、缺陷 3（unknown effects 对账入口）、缺陷 4（`runtime_image_scans` 僵尸回收）。这些仍按 #845 跟踪。
- **release catalog 拉取：IPv4 优先 + 指数退避 + 离线通道（#845 缺陷 1）**：双栈出口上 AAAA 不可达时 undici 每次连接都超时（同一时刻 `curl` 成功），而拉取只有单次尝试、无重试。现在进程内启用 IPv4 优先 DNS 排序；瞬时错误（网络/超时、408、425、429、5xx）退避重试 3 次（2s/5s/10s），`404` 与其他 4xx 立即失败；新增 `--catalog <path|url>` 与 `DEEPSONAR_UPGRADE_CATALOG` 指定 catalog 来源，`verifyPlatformRelease` 照常执行，校验强度不降。
  - 仍按 #845 跟踪：缺陷 2（buildx `imagetools` / `docker context` 能力探测与 Registry v2 回退）、缺陷 3（`unknown` effects 对账入口）、缺陷 4（`runtime_image_scans` 僵尸回收）。
- **僵尸 image-admission 扫描不再永久阻断维护升级（#845 缺陷 4）**：`checkClaims` 原先把 `runtime_image_scans` 里任何 `claimed`/`running` 行都当作未结算，于是被历史 admission 实例遗弃的行（真实宿主上 48 条，最老停滞数周）会让 `apply` 在 `pauseAndDrain` 之后进入 `awaiting_drain` 并且永远无法前进。现在只有落在**租约窗口内**（默认 10 分钟，按 `coalesce(started_at, created_at)` 计算，可用 `scanLeaseMinutes` 覆盖）的扫描才阻断；窗口外的行按 `stale` 计数一并写进错误信息，**不会被静默忽略**，操作员仍能看到有多少行被遗弃。
- **平台升级不再静默改写镜像 registry 通道（#842）**：`platform-upgrade-host.mjs` 的写入路径原先固定取 `registry_refs.github`，读取路径却接受三个通道，于是按官方 `deploy/.env.example` 部署在阿里云 ACR 的宿主机执行 `apply` 后被改写成 `ghcr.io`（`pull`/`verifyImages` 同源）。现在升级默认沿用当前部署已在用的通道，按 `.env` 的仓库前缀在目标清单 `registry_refs` 里唯一匹配，匹配不到或匹配到多个即 fail closed 且不改写 `.env`；`--registry-channel github|dockerhub|aliyun-acr` 是唯一的显式迁移入口，三个平台服务必须同时在该通道发布。
- **Docker Hub 命名空间拼写与 allowlist 漂移**：升级 CLI 手抄的 allowlist 写的是 `docker.io/summersec`，官方命名空间是 `sumsec`（`docker.io/sumsec`），导致 Docker Hub 部署无法升级。通道与命名空间现由 `deploy/platform-release-catalog.mjs` 单点定义，release 侧的 `generate-runtime-image-registry.mjs` 反过来 import 它，不再两份副本。
- **签名通道与部署通道解耦**：`upgrade auto` 的 cosign 验证恒用 `registry_refs.github`（attestation 只发布在 GHCR），与部署通道无关；新增回归守卫防误改。
- **无 docker buildx 的宿主（podman/buildah）也能校验发布清单（#845 缺陷 2）**：升级的跨 registry digest 校验原先只能走 `docker buildx imagetools inspect --raw`，podman 别名下 `buildx` 落到 buildah，直接 `unknown flag: --raw`，`upgrade check` 与 `apply` 全部无法启动。现在引擎无关地选择可用实现：优先 buildx；缺失时走 Registry v2 API，并按**同样的强度**校验——请求钉在不可变 digest 上、响应体自行 sha256 必须等于该 digest、只接受 OCI index / Docker manifest-list / 单 manifest 媒体类型，平台集合与子 manifest digest 仍由原校验逻辑判定，cosign 签名校验不变。凭据缺失、状态异常、digest 不符一律 fail closed，并给出一条可执行说明（配置该 registry 凭据，或用有 buildx 的宿主），不回退放行。
- **宿主身份不再依赖 `docker context`（#845 缺陷 2）**：podman 没有 `context` 子命令。部署目标改按「`DOCKER_CONTEXT` → `DOCKER_HOST` → `docker info` 报出的 engine id / 主机名」顺序绑定**真实身份**，全部拿不到时 fail closed 并说明缺什么；不使用固定占位身份，因此 check/apply/rollback 之间仍能发现「换了一台部署目标」。
- 新增 `agent-harness/registry-v2-manifests.mjs` 与 `agent-harness/test-registry-v2-manifests.mjs`（离线回归），并把 `verifyPlatformReleaseAsync` 接入宿主升级；`pnpm ci:unit:runtime-registry` 覆盖新用例。

### 发布范围与未验证项

- 本版包含 7 个 PR：`#842` 部署 registry 通道、`#836` CI Draft/Ready 分层（第 1–3 步）、`#845` 的 5 处 podman 宿主阻断修复（EPIPE、`compose --wait`、catalog 拉取、引擎能力回退、僵尸扫描）与 unknown 效果对账第一片。
- **未验证**：全部修复只有代码路径与离线回归证据，没有在真实 podman 4.9 rootless 宿主上复跑升级；`CI_PR_MODE=tiered` 尚未启用，因此没有切换前后的样本对比；`reconcile-effects` 的 scan/apply 目前只有调度器侧 runner 与 CLI，尚未接入宿主升级命令；`agent_run` 等效果在内核失败终态仍会继续产生 `unknown`（缺陷 3 根因属执行内核，另行立项）。
- 数据库基线仍为 schema 67，本版不修改 schema、权限或依赖；升级仍须备份、排空、对账未结算效果并按显式审批执行。

## [0.6.4] - 2026-11-02

### 发布恢复与升级边界

- 本版承接 v0.6.3 的失败发布，包含[原工程记录](https://github.com/SummerSec/DeepSonar/blob/v0.6.3/CHANGELOG.md)中未正式交付的可信任务授权、Plan v2、Pi 观测记忆、独立程序资格、Finding 关系工程和 OpenSandbox 1.2 升级，以及本节修复。[原 Release 运行](https://github.com/SummerSec/DeepSonar/actions/runs/41299685948) 在 OpenHarmony Fuzz 新构建的 sanitizer 启动阶段失败，未完成最终 catalog、平台签名和正式 Release。按用户 2026-11-02 的选择，保留原 v0.6.3 tag 和已有镜像，不删除、不移动或覆盖，不把部分镜像产出当作完整发行。
- Git compare 起点为保留的 v0.6.3 tag；最近正式版及升级基线仍为 **v0.6.2**。数据库基线从 **65** 更新到 **67**；本次发布恢复不再修改 schema。非空库版本或结构不匹配时拒绝启动，升级须先备份、排空并对账未结算效果，再按显式审批与候选库重建流程执行；没有增量 ALTER 链，不支持无人值守跨 schema 升级。
- 沿用原 v0.6.3 的本轮范围：独立质量验证、人工标注、隔离调参与留出集和后续质量门暂缓；Host 当前证书、CAS 晋升与公开强关系建议未交付，质量保持 `unknown` / `not_evaluated`、强关系 `published=false`。#833/#834 继续忽略，#835 仅跟踪后续纯机器验证，#836 为尚未实施的 CI 提速提案；均不替代当前红灯修复或既有工程与发布门禁。
- 本节仅是发布准备。最终发布 SHA 的完整适用 GitHub Actions 和 v0.6.4 Release 工作流必须实际成功，完成原生双架构、配置通道 inspect、平台签名、catalog 与正式附件；前序工程 PR 全绿不替代本次发行证据。全部测试、构建、typecheck 和校验仅在 Actions 执行，不部署生产、不提前改写 bundled digest、不调整私有 package 版本。

### 修复

- OpenHarmony Fuzz 将默认 Clang/compiler-rt 更新为匹配的 LLVM 19，并以固定源码与校验和构建 PCGUARD AFL++ 4.32c，保留 PIE/ASLR、ASan/UBSan 与 libFuzzer。AFL helper 显式启用 UBSan 非恢复诊断；验收探针对实际编译器插件路径做规范化后严格匹配，不用降低检查规避错误。
- 专项 CI 和 Release 对新建、复用的 OpenHarmony Fuzz 候选均执行 amd64/arm64 原生回归：每架构 20 次原始 C、20 次 libFuzzer helper、20 次 AFL helper 独立启动，两种 engine 的 ASan/UBSan 负例及 AFL 分支覆盖；通过后才 pin/publish。修复已由 [#838](https://github.com/SummerSec/DeepSonar/pull/838) 的 Actions 和合并主线验收，本次 Release 仍须验收自己实际使用的候选。
- [#839](https://github.com/SummerSec/DeepSonar/pull/839) 同步 Finding、Plan v2、Pi 观测记忆与架构文档的工程状态；保留旧 SHA、本地验证和历史 schema 的原证据范围，不将工程验收写成质量验收或正式发布完成。

## [0.6.3] - 2026-11-01

> 失败发布的历史准备记录；原 tag 保留。正式恢复由上方 v0.6.4 承接，以下内容不表示 v0.6.3 已正式发行。

### 发布与升级边界

- 相对上一正式版 v0.6.2，本版集成可信任务授权、Plan v2 有界执行、Pi 观测记忆、独立程序资格及 Finding 关系工程。数据库基线从 **65** 更新到 **67**；非空库版本或结构不匹配时拒绝启动。升级须先备份、排空并对账未结算效果，再按显式审批与候选库重建流程执行；没有增量 ALTER 链，不支持无人值守跨 schema 升级。
- 按用户 2026-11-01 的范围决定，独立质量验证、人工标注、按问题家族/资产分离的调参与留出集及后续质量门本轮暂缓。Host 外部证据认证、当前质量证书、CAS 晋升和公开强关系建议未交付；质量保持 `unknown` / `not_evaluated`，强关系 `published=false`。工程检查通过不代表质量、模型效果、成本收益、容量或 SLA 已验证。
- #833、#834 按用户要求忽略；无需人工参与的完整进程崩溃恢复、数据库压力和长会话资源验证集中由 [#835](https://github.com/SummerSec/DeepSonar/issues/835) 后续跟踪，不替代当前红灯修复和既有发布门禁。
- 本节是发布准备，不证明正式发行已完成。各最终 SHA 的适用测试、构建及 typecheck 仅通过 GitHub Actions 验收；最终主线与 schema67 重建/备份恢复、原生双架构、已配置镜像通道 inspect、平台签名、catalog 和 Release 附件仍须由本次实际工作流成功产生。不部署生产、不提前改写 bundled digest，也不调整私有 package 版本。

### 新增与变更

- **可信任务下发（#767）**：在既有可选任务契约、来源隔离评审和报告之上，增加宿主配置的只读目标 authority 与不可变 grant；精确绑定 principal、项目/租户/资源、动作、前提、内容与版本。子/系统 Job 统一继承，在 provision 与重跑前重核，失效时拒绝执行；不把契约或凭据存在当作授权，不新增目标写入通道。
- **Plan v2（#775）**：授权用户以 CAS 定义 objective、完成策略和显式有限预算；模型只能提出与当前目标版本一致的路线。依赖任务复用 Hub Intent admission，lifetime 任务/轮次/并发/无进展预算跨重规划保留；持久 continue 事件水位防止回调或重启重复计数。放行检查当前成功 Attempt、实际留存输出及来源，语义完成仍需当前全判据正向操作员授权；旧 v1 writer 已删除，历史审计保持只读，未知外部效果不重放。
- **Pi 会话观测记忆（#815）**：可选接入固定 `pi-observational-memory` 发布物与受治理 wrapper，新 Job 默认关闭。冻结模型/配置，后台模型请求只走独立 Gateway workload；有限总额必须显式分配主/后台预算。镜像预检、启动/恢复、RPC 和历史 Session 读取执行版本、完整性与脱敏检查；仅已知额度耗尽或已持久证明请求未开始的瞬态失败可见降级，未知效果和权限错误保持失败。
- **独立程序资格（#822）**：操作员准入/撤销程序材料，独立资格评审绑定当前 Finding、材料版本、Verify、Attempt 和 Evidence；来源漂移、撤销、冲突或预算缺口阻断旧正向投影，无评审仍未评估。不认证外部官方规则，不授予任务执行或完成权限，也不自动提交漏洞。
- **Finding 关系工程（#819，本轮工程切片）**：增加操作员见证的身份来源/mapping 版本与 CAS、当前来源校验及有界持久关系计算；协议/freeze/暴露/拒绝回执、同项目精确版本 CAS、不可变实际 SQL 观察、repeatable-read 报告重建和结构性 review/revoke 已接线。真实加载源码采集绑定可信 Node/loader/preload 边界，不能自证部署或人工事实；本版不发布强关系建议。
- **OpenSandbox 1.2**：同步升级 SDK 与官方不可变 server/execd/egress pins，显式关闭 SDK wake retry，保留 direct ingress、代理和 Scheduler 所有的恢复/TTL 边界。区分调用方与 SDK transport 所有权，上传回收重建本地 transport，不重建远端 Sandbox。
- **开发设计依据（#830）**：将优化人的注意力作为共同设计与评审原则，统一开发入口、架构追溯及具体正反例；不新增 UI 或运行时行为，不声称注意力收益已测量。

### 修复

- Hub 每次决策在同一事务内合并去重写入一批 Intent 边；终态 token 撤销保持与 Job 结算同一事务。CI 夹具使用当前生命周期、冻结快照与授权契约，不绕过 CAS 或回退直接 Canvas 查询。
- PostgreSQL 集成夹具恢复时间戳时保留微秒，畸形 JSON 以原始文本进入解析器，并对回执内容而非驱动容器原型做历史不变校验；生产来源校验、JSON 约束及拒绝条件不放宽。
- 文档保鲜识别 Markdown 角括号目标及空格/锚点，真实 routing 回归同时验证普通和角括号坏链接仍会失败；既有 changelog 校验器接入 Actions，验证待发布的实际版本区段与 compare link。

## [0.6.2] - 2026-10-31

### 发布恢复与升级边界

- 本版恢复 v0.6.1 的失败发布：原 tag 保留不移动，原 Release run `41171008148` 的 Web 镜像构建因测试跨包导入 Scheduler 触发 TS2307，正式 Release 未完成。v0.6.2 包含下方 v0.6.1 区段列出的已合入功能及本节修复，不将部分已推送镜像当成完整发行版。
- 相较最近正式版 v0.6.0，数据库基线仍由 schema 62 更新到 **65**；须备份、排空/对账未结算效果、显式审批并通过候选库重建升级，不支持无人值守跨 schema 升级。本修复不修改 schema、权限或依赖。
- 新修正链预算未设置/空白/0 时不限，非法显式配置拒绝启动，历史冻结 null/缺失仍关闭。#765 生产重跑验收豁免不代表实际通过；#770 按已交付切片收口、强关系由 #819 跟踪，非模型质量仍未验证；#767/#775 后续范围保持未完成。真实模型效果、成本收益及生产容量未验证。
- 本节仅是发布准备，正式发行仍以 v0.6.2 workflow 的全部镜像、原生验收、配置通道 inspect、签名及最终附件成功为准；不部署生产、不提前改写 bundled digest。

### 修复

- Web 生产构建使用继承原严格配置的 `tsconfig.build.json`，仅排除测试入口；完整仓库 `typecheck` 继续包含测试，Plan 报告跨包回归仍由既有 `ci:unit:plan-protocol` 独立执行。不复制 Scheduler 源码或依赖到 Web 镜像，也不删除回归测试。
- `ci:images` 增加实际隔离 Web Dockerfile 构建和最终静态产物检查，覆盖完整仓库构建无法发现的镜像上下文缺失。每次使用唯一临时镜像标签，检查后仅清理该标签，不清理共享缓存；CI 必须实际执行，失败不跳过。

## [0.6.1] - 2026-10-31

### 验收边界与 #770 范围收口

- 仓库验收不再要求生产测试部署（见 AGENTS.md「验收边界」）。后续开发以 GitHub Actions 实际通过的门禁为准；豁免只覆盖生产执行，**非模型质量验收不在豁免范围**——独立人工标注集、按问题家族/资产隔离的调参/留出集、查看留出结果前冻结的阈值仍按各自 issue 执行，取不到就记为未交付或暂缓。未执行的生产重跑、真实模型试验和人工标注仍须如实标注为未验证，不能用离线或合成证据替代效果、容量与 SLA 结论。
- #770 按已交付切片收口：切片 A 独立来源身份、切片 B 项目查询增强、切片 C 特征投影、切片 D 词法检索与持久弱候选，以及离线评估与积压测量工具均纳入 as-built。跨任务**强关系**（疑似同一问题 / 同根因不同实例）不在本 issue 内交付，登记为暂缓设计，独立跟踪见 #819。
- 用户 2026-10-31 明确的豁免范围是**生产执行**（生产测试部署、生产重跑、生产数据验证），**不覆盖** #770 的离线非模型质量验收：独立人工标注、留出集与预先冻结的阈值仍未取得，质量结论保持 `unknown`。强关系未交付也不是单一输入缺口——`compareFindingFeatures` 没有强关系输出分支，身份字段全部匹配时仍返回 `similar` / `lexical_overlap_only`；`FindingPayload` 同时缺少 asset / tenant / environment / version / root-cause 字段。本版不宣称跨任务关联闭环完成。

### 发布与升级边界

- 本版发布已合入并通过门禁的功能切片，不代表 #767、#775 整体完成；外部可信输入、独立标签或后续规划闭环仍按各自验收记录保留。#770 按已交付切片收口、强关系拆至 #819，不表示离线质量验收通过。#765 的生产重跑验收已按用户要求豁免并关闭，修复纳入本版；豁免不代表实际生产重跑通过。真实模型效果、恢复率、质量和成本收益未验证，不用离线协议测试代替效果数据。
- 产品版本由不可变 `v0.6.1` tag 唯一确定；数据库基线由 v0.6.0 的 schema 62 更新到 **65**，包含独立 Finding 来源身份、特征和候选派生状态。已有非空库版本不匹配时拒绝启动；升级须先备份、排空/对账未结算效果，按维护计划、显式审批与候选库重建流程执行。没有增量 ALTER 链，不支持无人值守跨 schema 升级。本次不部署生产系统。
- 新修正链的 `DEEPSONAR_REPAIR_MAX_TOKENS` 未设置、空白或显式 0 时不限额度；显式 1–2000000 整数才限制，非法显式配置拒绝启动。新链将不限冻结为数值 0；历史冻结 null/缺失仍禁止新增修正模型请求，不追溯改写。首个持久拒绝回执冻结额度，重启不重置；用量未知必须对账，不能记为零。该机制是累计结算后的熔断，输入/缓存成本仍可能使单次已准入请求超出剩余额度，不承诺精确调用前总成本上限。
- 发布准备不提前改写 bundled 镜像 digest、部署示例或私有 package 版本。镜像、双架构原生验证、配置通道 inspect、三张平台 GHCR index 的 keyless 签名与最终附件必须由本 tag 的 Release workflow 实际成功产生；本节本身不证明发布已完成。

### 新增

- 项目 Finding 查询支持服务端筛选、游标分页及一致汇总；跨 Job 相同文本保留独立来源身份与 Artifact，不补造历史身份。新增持久特征扫描、代际重建、词法检索和有界弱候选；来源变更与权限重新校验，不改 Verify、人工处置或报告结论。离线评估/积压测量工具保留真实分母，尚无权威资产映射及独立质量标签，不发布同问题/同根因强关系或自动处置。
- 可选任务契约、场景模板、派发前复核、结果评审与判据证据绑定复用既有权限和完成门；无法证明身份、写权限或外部效果时拒绝执行。研究候选、技术验证和目标达标分开记录，契约不授予权限，也不自动认证赏金资格。
- Plan 增加冻结缺口投影、持久接纳回执、一次补证 Intent 与执行状态投影，以及 32 例冻结离线控制回放和故意错误接纳的负向产物验证。 未派发路线可通过显式 revision 调整 tasks/open_questions，以事件 head、Plan SHA 和冻结用户输入做锁内 CAS；目标、判据、假设与预算不变，已派发/待结算/未知效果拒绝修订，历史 Plan 不补造基线。同 key 结果从既有语义事件恢复，路线改变使旧判据绑定失效并须重新评价。Job 成功不等于目标达标；用户目标修订、依赖图执行及完整自适应规划仍未完成。
- 当前项目 Job 支持精确版本 Skill 条件建议、选择声明的持久回执与证据回放；保持 opt-in 和当前权限重校验，不自动启用能力。导出保留冻结目录用于摘要复验，不是公共脱敏分享制品。新增能力适用性、证据覆盖和知识研究离线工具；不把合成样本解释为模型质量或收益。
- 完成提案支持持久 revision/key、可查询回执、有界修正次数、可信 token 用量累计和 scoped 引用反馈，复用现有 Attempt effect/usage ledger。接受回执不等于终态结算；丢响应先查询，需恢复时使用同 key/revision/payload，未知效果不自动重放。

### 生命周期与并发修复

- 保留 DSH 可信父子谱系；父 idle 有活动子任务时不提前结算，子 finish 后等待父会话处理。实际 executor 的人工消息/Hub 完成预留竞态、取消和迟到回调均受既有完成门保护。
- 修复 Control 完成、Plan 与知识写入之间的 key 归属互斥、终态保留事件配额和已知限流反馈；CLI 协议回放覆盖 Claude/Pi/DSH 的成功、修正、丢响应、次数耗尽、无进展拒绝和退出。替身 runner 异常覆盖实际 executor finally 清理；不声称完整进程崩溃或模型理解已验收。



### 变更

- Agent CLI 治理 pin 抬到当前上游版本（无数据库变更）：Claude Code `2.1.296` → `2.1.312`、Pi Coding Agent `1.1.0` → `1.4.0`、官方 DSH `0.2.0-rc.2` → `0.2.1-rc.2`。base / kali-minimal 两个 Dockerfile 的 ARG 与 npm `sha512` integrity 同步更新；`agent-harness/dsh-runtime` 冻结 lockfile 重生成（新版上游移除了 `@deepseek-ai/dsh-invariants`，清单与 runtime manual 目录一并删除该条目）；`agent-harness/runtime-images.json`、`kali-minimal-runtime.json` 与 `runtime-manuals/catalog.json` 跟着重建，adapter 声明的 `version` 与夹具用例断言同步。Pi 1.4.0 要求 node ≥ 22.19.0，base 镜像的 `node:22-bookworm-slim` 满足。Pi rpc 模式与 DSH `lib/bin.js` 入口在新版本中仍存在；旧夹具录制于 Pi 1.1.0 / DSH 0.2.0-rc.2，仅作格式证据，新版本的 live 解码需真机 Job 复核。治理 profile 同步去掉上游已删除的 invariant 插件族，并补上 0.2.1-rc.2 起独立出来的 `working-directory` 插件（`workingDirectory` 服务原来的提供者不再顺带提供它）（`@deepseek-ai/dsh-invariants` 与 dsh-{session,agent,scope,agent-loop} 的 `./invariant` 子路径），否则 DSH 启动即报 required plugin did not activate（base 镜像的 DSH Cordis 真实容器启动门禁发现）。

### 修复

- Pi RPC 大输出按完整 JSON 处理（#765）：按 LF 独立计数，修复合批字节误计、跨帧前缀残留和嵌套 type 误判；不再截断 JSON 或跳过控制帧。默认硬上限 8MiB，可通过 `DEEPSONAR_PI_RPC_MAX_EVENT_BYTES` 在 1–64MiB 配置。额度内超过 1MiB 的事件先保存完整脱敏 JSON 到 Job workspace 和 Attempt evidence，再将已知文本字段投影为 UTF-8 安全预览；保留响应 ID、身份、错误和生命周期字段。诊断仅含 original_bytes、retained_bytes、sha256（redacted_json）、path/evidence_path 与 capture_complete，不含原始 preview。每次运行含恢复共用 128MiB 保存额度；超硬上限、结构不可安全投影、写盘失败或额度耗尽明确失败，不能报告阴性/成功。该修复自身无需 schema 变更；生产 17 个 Job 未重跑，其生产验收已获豁免，#765 于 2026-10-31 关闭（[收口记录](https://github.com/SummerSec/DeepSonar/issues/765#issuecomment-6537343628)）。不声称生产审计覆盖已经验证。


- 官方运行时镜像清单拉取不再因单次链路抖动失败（#761）：`github.com/.../releases/latest/download` 会 302 到 `release-assets.githubusercontent.com`，部分网络下首跳常超过 10s；原先每次请求只有一次 10s 硬超时且零重试，表现为 `remote registry request timed out` 反复出现。现在：① 仅对瞬时错误（超时/连接重置/429/5xx）做有界重试（默认 3 次，`DEEPSONAR_RUNTIME_REGISTRY_FETCH_ATTEMPTS` 可调 1–5），鉴权/主机/载荷/体积错误立即失败；② 无 token 时公开通道失败后回退 `api.github.com` 的 release asset；③ 瞬时失败**保留上次成功清单**（`stale`/`consecutive_failures`/`last_success_at`），连续 3 次才降级到 bundled，`stale` 期间不写平台更新检查，横幅不再随单次抖动翻转。不 bump schema。
- 收口 #761 的两处消抖缺口（#763）：① 清单缓存命中与失败分支改为共用同一个「是否可服务 last-known-good」判断，否则连续失败达到降级阈值后，缓存有效期内的普通读取会把已降级的清单重新放行（`source=remote`/`fallback=false`），与强制刷新结论矛盾；现在降级后缓存命中直接按 bundled 处理且不额外抓取，成功刷新即清零失败次数恢复 remote。② `runtimeImageRegistryWithOverrides` 与 `registryWithEnvOverrides` 两份投影改为只替换 `images`，保留 `stale`/`consecutive_failures`/`last_success_at` 与 `platform`/`platform_version`/`min_runtime_image`——此前 `stale` 在同步链路上被丢弃，导致 stale 清单仍会覆盖上一条平台更新检查记录，`GET /runtime-images/registry` 也无法向前端暴露「沿用上次成功清单」状态。新增 4 个回归用例，反向验证旧实现全红。不 bump schema。

## [0.6.0] - 2026-10-22

### 发布与升级边界

- 正式稳定 tag 的平台发布增加 GHCR keyless 签名门禁：在最终清单和双架构摘要核验后，独立 `platform-signatures` job 使用 GitHub 短期 OIDC/Fulcio/Rekor，仅签 scheduler、web、image-admission 三个不可变 index。精确 workflow/tag/commit、版本、schema 与完整目标集合均须验签通过，才可发布 Release 和回写 bundled 清单；不创建长期密钥或新增全局权限。
- 产品版本由 `v0.6.0` tag 唯一确定，目标数据库基线为 schema 62，包含凭据优先解析、项目知识结构与维护世代；跨 schema 升级使用计划审批、数据库写入隔离及候选重建，不原地恢复旧备份覆盖新写入。角色身份重置仍须显式选择，`--force` 不隐含重置。
- 项目知识支持 Job 冻结目录、Memory/Skill 生命周期、幂等治理回执及后台应用；凭据配置成为 CLI/provider/model 默认解析的优先来源，保留历史 Job 快照。本轮仅做隔离行为与数据安全验收，不做真实模型效果验收。
- 宿主无人值守升级仍默认关闭，仅管理员明确配置策略、信任根及调度后才可运行；签名不是部署授权。P3 Web 发起升级为可选且未实现。正式签名正例、镜像通道与最终 payload 的运行结果以本版本 Release 证据为准，准备提交和 CI 通过不等于发布完成。


### 平台部署安全修复（#740 / #747）

- 修复 CI OpenSandbox Compose 的 digest 环境夹具、`.env` 重复/非规范赋值校验和 Release 四行 digest 回写；发布清单生成与逐通道双架构 inspect 已接通，保留既有部署通道。
- 升级恢复记录绑定 Compose 项目、文件内容与 Docker 目标，拒绝误用其他部署的记录；补隔离双源码版本真实容器演练入口和备份恢复验收。
- 修复原生 Reverse 构建的 jq/libjq1 版本冲突：两包共同固定到 Debian 安全更新；工具清单与一致性门禁同步。
- 目标配置预检复用凭据优先的运行时解析，阻止默认凭据、CLI 与模型组合不兼容；同时验证主密钥文件内容及全部已存凭据的 AES-GCM 认证。密钥和密文仅经 stdin 传入断网目标容器，不写入升级记录或诊断；外部认证和模型实际可用性仍不属于离线检查。
- 排空包括所有终态 Attempt 的未结算/未知效果。共享宿主 `upgrade` 已接只读计划和风险审批、目标配置离线预检、旧数据库身份隔离、备份校验、独立候选库跨 schema 重建、同目标中断续做及显式清单绑定的受管 SSH 控制面/worker 升级。worker 登记、心跳和领取共同校验版本/generation，换代登记及心跳另需当前代秘密，旧身份不能凭公开版本信息恢复执行权。激活前回滚保全源库并保持暂停；激活已发生或结果不明时不自动切回旧数据。最终 schema 61 → 62 的 16 项 Compose 演练及独立知识后台停写场景已通过并清理；Windows 原生锁、私有 ACL 与文件后端已实现并通过原生 CI，但 Windows Docker 完整升级和断电测试未运行，preflight 的 `not_checked` 不算兼容性通过。具体证据与边界见 [升级演练](deploy/UPGRADE_REHEARSAL.md)。

### 修复


### 变更

- **平台镜像改按不可变 digest 部署（#740 P1 第 3 片，不兼容）**：`deploy/docker-compose.prod.yml` 与 `docker-compose.opensandbox.host.yml` 的 scheduler / web / image-admission 改为每个镜像一个完整引用变量 `DEEPSONAR_SCHEDULER_IMAGE` / `DEEPSONAR_WEB_IMAGE` / `DEEPSONAR_IMAGE_ADMISSION_IMAGE=<registry>/<name>@sha256:<digest>`，缺失即 Compose 失败；删除 `DEEPSONAR_IMAGE_TAG`，不保留兼容。`/health.version` 与版本发现只认显式 `DEEPSONAR_VERSION`，不再回退镜像 tag。`deploy.sh`（新增共享校验 `deploy/platform-images.sh`）与 `deploy.ps1` 发现 `deploy/.env` 或进程环境中的旧变量、可变 tag、仓库名不符的 digest、缺失或带 `v` 前缀的 `DEEPSONAR_VERSION` 时 fail closed，逐项列出问题并打印应从 `deploy/.env.example` 复制的四行；不自动补写、不回退 tag。`worker-join` 不运行平台镜像，只拒绝旧变量；`up real build` 临时把平台镜像标记为 `deepsonar-*:local-build`，不改写 `.env`。官方 helper / Silo 改按 `DEEPSONAR_VERSION` 标签解析后固定为 RepoDigest。`deploy/.env.example` 写入 v0.5.6 的真实 index digest（ACR / GHCR 一致）。新增 `deploy/deploy-platform-images.test.mjs`，对 sh 与 PowerShell 两侧用假 docker 端到端覆盖首次生成、按 digest 拉取与各类拒绝路径；OpenSandbox PoC 夹具改读 `.env.example` 的 digest 行。当前维护升级与验收边界见本区安全修复条目。
### 修复

- **Windows 数据库基线重建**：角色提示词回填在匹配 SQL 模板前统一 CRLF/LF，避免 v58 → v59 重建在 Windows 检出时中断；新增跨换行回归并验证真实 PostgreSQL 回填。

- **凭据推理探测保留上游错误并补做模型目录发现（#748）**：`credential-test.ts` 推理探测失败时用有界前缀（`ERROR_BODY_PREFIX_MAX_BYTES = 4096`）读取上游正文，提取 `error.type` / `error.message`（兼容 OpenAI / Anthropic / new-api 与纯文本正文，截断 JSON 尽力解析），清理 C0/C1 控制字符、截断并对主密钥、原生配置中的其他秘密值、`Bearer` / `sk-` 类 token、密钥赋值以及 URL 用户信息/查询串脱敏后写入 `health_detail` 与 `upstream_error`。`CredentialHealthErrorCategory` 新增 `model_unavailable`（403 且上游指向模型，或目录中不含当前模型）与 `quota_exhausted`（402，或 403 / 429 正文带 quota / budget / 余额等额度信号）；以往 403 一律 `authorization`、402 落 `unknown`。推理因 402 / 403 / 额度耗尽失败时仍补一次 `GET /v1/models` 目录发现，成功即回填 `model_catalog_json` / `model_catalog_fetched_at` 并在明细中提示「当前模型不可用，可用：…」；目录发现失败不清空已有目录。路由侧类别白名单改为复用 `CREDENTIAL_HEALTH_ERROR_CATEGORIES`；探测回写同时核对 settings、CLI 与项目，配置变更后拒绝陈旧结果。

### 新增

- **Mobile ASC 默认 Rust（#754）**：固定 rust_ASC v0.1.1 源码、radguard 修订与 Cargo.lock，CLI-only 编译；`rust-asc` / `droidasc` 默认 Rust，保留 `--threads` 参数转换和显式 `droidasc-python`。损坏 ZIP 拒绝作为空引用结果；保留 JADX/apktool 和其它工具所需 Python。新增自建双 DEX APK 行为验收；最终 amd64 / arm64（QEMU）镜像各通过 59 次真实命令检查，不宣称原生双架构验证、全面兼容或性能提升。

- **平台版本发现与管理端提示（#740 P1 第 2 片）**：扩展 `runtime-image-registry.json` 契约，新增可选 `platform` 段（`version` / `commit_sha` / `schema_version` / 可选 changelog URL，以及 scheduler、web、image-admission 在 GHCR / ACR / Docker Hub 的 index digest + `linux/amd64` / `linux/arm64` child digest 与通道证据；缺省保持向后兼容）。Scheduler 在官方清单同步路径上比较当前部署版本（`DEEPSONAR_VERSION`）与清单版本，结果写入 `platform_update_checks` 单例（schema **v58**）；版本只前进才标「可更新」；GitHub 不可达只记 `check_error`，不影响领取。新增只读 `GET /platform/updates`（admin，项目级 token 拒绝）。Web 仅平台管理员显示新版本 / 检查失败提示；不提供升级 apply UI。Release 平台 digests 与最终 inspect 门禁已补齐；受控升级限制见本区安全修复条目。

- **平台级全局暂停领取（#740 P1 第一片）**：新增持久化在 `global_settings` 单例行的 `claims_paused`（`reason=platform_upgrade|maintenance`、说明、操作者、时间）。所有 Scheduler 副本在 dispatch claim advisory lock 内读取，暂停与领取严格线性化，重启后保持；单例行缺失 fail closed。暂停只阻止新的 `pending → claimed`，不取消、不杀、不重放在途 Job，新任务仍可入队。新增管理 API `GET /platform/claims`（状态、`running` / `pausing` / `paused`、claimed / provisioning / running 在途数、所有 Attempt（包括终态）上 `effect_pending` / `unknown` 效果数）、`POST /platform/claims/pause`、`POST /platform/claims/resume`（可按原因解除，唤醒调度）；暂停 / 恢复仅平台管理员，项目级 token 拒绝，写审计。Web 所有页面在暂停期间显示全局横幅；新增指标 `deepsonar_platform_claims_paused`。本条记录第一片的暂停领取语义；当前维护升级还会拒绝业务写入，见本区安全修复条目。

### 修复

- **凭据页恢复模型输入入口（#749）**：账号管理新建 / 编辑 Provider 账号时，「Provider 连接与模型路由」区新增结构化「模型」字段（Claude Code / DSH 单模型，Pi 为逗号分隔的模型 ID 列表），编辑时按已保存配置预填；粘贴或修改原生配置中的主模型时自动回填。`createAccount` / `saveEditedConfig` 现把 `modelId`（Pi 为 `modelIds`）传给 `buildSettingsConfigFromEditor`，`patchProviderModelId()` / `patchProviderModelIds()` 不再是死代码：Claude Code 显式修改主模型时把 `ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_{FABLE,SONNET,OPUS,HAIKU}_*` 与 `CLAUDE_CODE_SUBAGENT_MODEL` 全部 14 个模型键统一为该模型，原生配置中存在不一致键且显式改模时页面提示将被统一；普通编辑保留独立 tier 与 subagent 路由；字段留空则保留原生配置的模型键不变。Codex / OpenCode 高级配置恢复内置模型字段（直接写入原生配置）。不改 schema、OpenAPI 与 Scheduler 行为。

### 文档

- **系统规格与追溯矩阵首批（#741 PR 2）**：新增 `docs/architecture/01-system-specification.md`（首批贯通任务→Hub→Job/Attempt→报告、非法提案→RepairFeedback、超时/崩溃/未知效果→对账清理三条链路；条目结构为规范要求 / 决策来源 / 实现状态 / 代码入口 / 验证证据）与 `traceability.md`（仅关系矩阵）。`README.md` 明确 Canvas / Fact / Artifact / Device / 资产的前缀归属，并更新实施进度。`docs-freshness` 修复 Windows 下 `path.join` 反斜杠导致必需文件误报缺失的问题，并新增需求定义唯一、矩阵覆盖与悬空引用机检。不改 schema、OpenAPI 与运行时行为；其余视图与 ADR 由后续 PR 补齐。
- **系统架构设计目录骨架（#741 PR 1）**：新增 `docs/architecture/`，`README.md` 定义目录索引、阅读路径、文档状态（文首「状态 + 同步日期」）、文件 / 需求 ID（`FR-<域>-NNN` / `NFR-<属性>-NNN` / `IR-NNN` / `CON-NNN`）编号规则与维护流程；`adr/README.md` 给出 ADR 模板（背景 / 决策 / 状态 / 后果 / 替代方案）、四位编号与状态规则及首批 6 条回填索引。`docs/README.md` 新增「系统架构设计」分区；`pnpm ci:unit:docs-freshness` 新增断言：新目录纳入相对链接 / 脚本 / 已删机制扫描，且每个文件文首标注状态与同步日期。不改代码、schema、OpenAPI 与运行时行为；系统规格、视图与 ADR 正文由 #741 后续 PR 补齐。

### 部署 / 升级说明

- **维护升级基线（#740 / #747）**：新增维护世代、运行身份与 worker 准入字段；最终唯一基线以 [`schema-version.ts`](apps/scheduler/src/schema-version.ts) 和 [`schema.sql`](database/schema.sql) 为准。下述 v57 → v58 / v58 → v59 是历史分片，不是本 PR 最终升级目标；本轮已集成 schema 62 并完成隔离目标镜像演练；未来并行变更仍须重新核对编号和 DDL 指纹。

- **平台镜像引用契约变更（#740 P1 第 3 片）**：已有部署升级前须删除 `deploy/.env` 中的 `DEEPSONAR_IMAGE_TAG`，并从目标版本的 `deploy/.env.example` 复制 `DEEPSONAR_VERSION` 与三条 `DEEPSONAR_*_IMAGE` digest 引用（不要删除整个 `deploy/.env`，其中保存数据库密码与密钥）；否则 `deploy.sh` / `deploy.ps1` 与 Compose 直接拒绝启动。不改数据库 schema。Release 回写 `deploy/.env.example` 同步改为写入 `DEEPSONAR_VERSION` 与按 inspect 得到的 digest 引用。
- **历史分片：#740 P1 第 2 片**修改数据库 schema **v57 → v58**（新增 `platform_update_checks` 单例表）。已有数据库须先停 Scheduler，再执行 `pnpm db:rebuild -- --plan` / `--apply`（无增量 ALTER 链，旧库 fail closed）。Compose 镜像引用契约见上一条（#740 第 3 片）；受控升级与剩余限制见本区安全修复条目。
- **历史分片：#748** 修改数据库 schema **v58 → v59**（`credentials_health_error_category_check` 新增 `model_unavailable` / `quota_exhausted`）。已有数据库须先停 Scheduler，再执行 `pnpm db:rebuild -- --plan` / `--apply`（无增量 ALTER 链，旧库 fail closed）。

## [0.5.6] - 2026-10-15

### 发布状态

- **发布说明**：本节在打 `v0.5.6` tag 前写定，本身不证明 GitHub Release 或镜像已发布完成。上一版 `v0.5.5` 的 tag 触发 Release（run `38506851988`）已全部成功，并把 `deepsonar-reverse` `0.5.5` 与 canonical digest 回写 bundled registry。本版剩余硬门不变：本 tag 触发的 Release 实际成功，产出真实不可变 digest、各配置通道 inspect 证据，并通过最终 catalog 双平台 payload 门禁后由 workflow 回写 `deploy/runtime-image-registry.json` 与部署 tag。以上任一未完成即不得宣称发布完成，也不得伪造 digest / inspect 证据、用空 descriptor 或从必需产品集合静默删除产品来绕过阻塞。

### 修复

- **Anthropic Messages 探测携带 Claude CLI 客户端指纹（#736）**：部分 new-api 架构第三方中转在 Anthropic Messages 路径只按 `User-Agent` 是否以 `claude-cli` 开头识别客户端，否则返回 401 `unauthorized client detected`；真实沙箱 Job 因 Claude CLI 自带 UA 不受影响，但账号管理页「测试连接」的推理探测与模型目录发现会被误报为 `authentication`。`credential-test.ts` 与网关 `upstreamAuthHeaders` 的 anthropic 认证头现统一注入 `user-agent: claude-cli/2.1.296 (external, cli)` + `x-app: cli`，版本取受治理的 claude-code adapter pin（新增 `claude-cli-fingerprint.ts`），不会与运行时 CLI 静默漂移；网关仍优先透传真实 CLI 请求头。推理探测 401 正文含 `unauthorized client` 时，结果明细标注「按客户端指纹拒绝，不一定是凭据无效」；READINESS 对 Anthropic 凭据的认证失败提示重新测试。与 #321（OpenAI-responses 按 `input[0]` 识别）相互独立，已在 `docs/AGENT_CLI_RUNTIME_ADAPTERS.md` 记录。
- **部署就绪门禁与运行镜像恢复统计（#730）**：部署侧修复普通启动与 worker-join 的 `if ! command` 退出码丢失（保留失败与超时语义，不把失败误报为成功）；入口就绪判定改为顶层布尔 `ok=true` 且 `ready=true`，HTTP 200 或容器 `Running` 都不能替代真实就绪；postgres / silo 探针、状态查询与诊断子命令改用真实截止时间与独立超时，覆盖无 `setsid` 时的子孙进程回收；受控续启必须等 `silo-init` 成功退出才启动后续应用；PowerShell 侧对齐依赖与容器检查、参数引用和日志脱敏。运行镜像侧：`prepare` 返回真实 `attempts` / `retry_count` / `timeout_budget_sec`，本地命中为零次 pull、共享 in-flight 观察同一操作、post-pull digest 校验失败仍保留已消耗预算；对账默认从真实 Worker registry 枚举远端节点（含离线 / 过期），registry 失败不静默执行 repair；远端 inspect / repair 尚未实现时明确返回 `unsupported`，不用 Scheduler 宿主状态冒充远端。同步 OpenAPI、runbook 与设计索引。

### 文档

- #718：确认 v0.5.5 已发布 `deepsonar-reverse`（canonical `sha256:45b538274f513933135bd895d7350d51c7c0a557e5784a77e74b4be9b82820b8`，GHCR / Docker Hub / ACR 三通道 inspect + registry 回写；Release 附件含双架构 native 与 `published-manifest` Job evidence）。同步 REA / 发布 / 矩阵 / 架构文档状态；增加 hermetic 准入单测，绑定 bundled `0.5.5` digest → `selectRuntimeImageRef` 与 `static-registry` trusted 契约。关闭 #718。全局默认镜像不变，reverse 仍为 `project_opt_in`。
- **失败发布同名 tag 恢复守则（#734）**：`AGENTS.md` 发版硬门后新增失败发布恢复流程——仅适用于**尚未成功正式发布**且取得用户明确授权的失败版本，且必须先保留旧 tag 对象 SHA、解引用 commit SHA、失败 run 链接与已产出镜像证据。修复必须先走 review / merge；删除及重建 tag 前重新 `git fetch origin main`，新 tag 必须指向最新且已验收的 main commit，已有更高版本 tag、版本文档不匹配或并行发布进行中时先协调，不得降级 changelog 门禁。删除 Git tag 不会清理 GHCR / ACR / Docker Hub 镜像；Reverse 既有 immutable index / payload 与本轮原生验收的 runnable manifest 匹配时保留原 index bytes 仅补缺失通道，不匹配则 fail closed，不得强制覆盖不可变镜像掩盖差异。新 tag 触发新 release run 并核对 `head_sha` / checkout SHA / tag 解引用 SHA；旧 run 的 rerun 不代表采用最新脚本。收口必须完成双架构与真实 Job 验收、descriptor / catalog / 部署 tag 回写和正式 Release，部分成功不等于发布完成。

### 部署 / 升级说明

- 本版不修改数据库 schema，主线保持 v56，无需数据库重建；`database/schema.sql` 未变。
- 本版不改变运行镜像输入或 fingerprint，命中不可变 `src-*` 缓存时复用既有构建，仍执行规定的原生冒烟；控制面镜像因 Scheduler 源码变更（#736 / #730）随本次发布重建。
- `deploy/deploy.sh` 与 `deploy/deploy.ps1` 的改动只影响就绪判定、有界等待与诊断输出，不改变服务拓扑、凭据面或操作权限；远端节点镜像 inspect / repair 仍为明确后续范围，未扩大节点网络或凭据权限。
- 准备期间不手写 bundled 清单中的运行镜像 digest，也不提前改写仍指向上一份已验证发行物的 bundled 清单；`deploy/runtime-image-registry.json` 与 `deploy/.env.example` 的 `DEEPSONAR_IMAGE_TAG` 仅由本 tag 的 Release 实际发布证据通过后由 workflow 回写。

## [0.5.5] - 2026-10-14

### 发布状态

- **发布说明**：本节在打 `v0.5.5` tag 前写定，本身不证明 GitHub Release 或镜像已发布完成。`v0.5.4` tag 触发的 Release（run `38492699161`）中 `reverse-images` 已把 `deepsonar-reverse:0.5.4` canonical index 推到 GHCR，但向 ACR / Docker Hub 发布失败；最终 Release job 强制依赖 reverse descriptor，截至本节写定时该 run 未产出 GitHub Release；`v0.5.4` tag 不移动、不重写。本版只带上 reverse 发布通道的重试修复，剩余硬门不变：本 tag 触发的 Release 实际成功，产出真实不可变 digest、`reverse.json`、各配置通道 inspect 证据，并由 workflow 把 `deepsonar-reverse` 版本回写 `deploy/runtime-image-registry.json`（此前 `versions: []`）。以上任一未完成即不得宣称发布完成，也不得伪造 digest / inspect 证据或静默排除 reverse；#718 在首个已发布并准入的 reverse digest 及其证据落地后关闭。

### 修复

- **Reverse 发布通道重试（#718，#732）**：`v0.5.4` Release 中 `reverse-images` 已把 canonical index 推到 GHCR（`deepsonar-reverse:0.5.4` → `sha256:45b538274f513933135bd895d7350d51c7c0a557e5784a77e74b4be9b82820b8`），但向 ACR / Docker Hub 跨 registry 复制多 GiB 层时 `docker buildx imagetools create` 失败且日志只有一句“registry index publication failed”。`agent-harness/publish-reverse-runtime.mjs` 现与其他发布 job 对齐：强制 `GODEBUG=http2client=0`、每次尝试 15 分钟上限、最多 3 次指数退避重试，并输出 registry 错误尾部便于诊断；重试同源同字节、幂等，写入后仍重新 inspect digest，失败依旧 fail closed，不产出 descriptor。

### 部署 / 升级说明

- 本版不修改数据库 schema，主线保持 v56；不改变运行镜像输入或 fingerprint，命中不可变 `src-*` 缓存时复用既有构建，仍执行规定的原生冒烟。准备期间不手写 bundled 清单中的运行镜像 digest，仅由本 tag 的 Release 实际发布证据通过后由 workflow 回写。

## [0.5.4] - 2026-10-14

### 发布状态

- **发布说明**：本节在打 `v0.5.4` tag 前写定，本身不证明 GitHub Release 或镜像已发布完成。`deepsonar-reverse` 的发布路径已在 main 接线（#723）：`release.yml` 含 `reverse-image-builds`（原生 amd64 / arm64 构建、REA/Ghidra 冒烟与真实 OpenSandbox Job）与 `reverse-images`（canonical index、各配置通道发布与 inspect、`reverse.json`），最终 Release job 依赖 reverse 并强制要求其 descriptor；打 tag 前 main（`ee5a9d38`）的 `ci` 与 `reverse-runtime` 双架构已通过。剩余硬门是本 tag 触发的 Release 实际成功：产出真实不可变 digest、`reverse.json`、各通道 inspect 证据，并由 workflow 把 `deepsonar-reverse` 版本回写 `deploy/runtime-image-registry.json`（此前 `versions: []`）。以上任一未完成即不得宣称发布完成，也不得伪造 digest / inspect 证据或静默排除 reverse；#718 在首个已发布并准入的 reverse digest 及其证据落地后关闭。

### 修复

- REA Job 验收的 cancel 路径改为对齐生产 `POST /jobs/:id/cancel` 副作用（#718）：lifecycle `cancelJob` 只改库状态；验收在取消后立即 `runner.destroy` 并吊销模型/capability token，否则 OpenSandbox 仍被 300s sleep 的 REA actor 占用，`drainInFlight` 超时后被误判为 sandbox leaked。timeout 仍走 Reaper（本就会销毁沙箱）。
- 修复 Dispatcher 在 executor 异常终态（例如 Agent 未调用 `mark_job_done` 走 `failExecution`）只吊销平台 capability token、不吊销模型网关短期 `job_tokens` 的问题（#718）：`finalizeJob` 成功路径本来会成对吊销两者，但失败路径此前仅在 `finally` 里吊销 capability。现于 attempt `finally` 中无条件调用 `revokeJobTokens(..., "dispatcher_cleanup")`，与 capability 吊销配对；重复吊销对已非 active 的 token 是幂等的。同步强化 `job-capability-revocation` / `executor-real` 源码契约测试，并将前者接入 `ci:unit:executor-real`。
- 修复非 root 运行镜像（如 `deepsonar-reverse`，`USER deepsonar`）挂载共享资产后 Job 在写入 workspace 文件时报 `Upload failed (status=500)` 的问题（#718）：Docker / kubelet 为只读挂载点 `/workspace/.deepsonar/shared` 自动创建的父目录 `/workspace/.deepsonar` 属 root:root 0755，guest 无法写入 `runtime-manifest.json` 与 `shared-assets-catalog.json`。OpenSandbox provision 现以 guest 身份探测该父目录可写性，不可写时仅对该目录做 root 修复（Docker 走 Engine `docker exec -u 0`，Kubernetes 走 execd uid 0；先尝试 chown 到 guest uid/gid，`drop_capabilities=ALL` 下回退为属主可执行的 `chmod 1777`），修复后复测失败则以 `RuntimeImageContractError` fail closed，不再暴露为误导性的上传 5xx。共享资产挂载本身保持只读、root 所有，root 镜像与已自带可写父目录的镜像不触发修复。
- REA Job 验收（`opensandbox-rea-job.e2e.ts`）的一次性画布通过生产收敛控制 `hub_paused` 暂停 Hub：Verify rework / 失败会强制唤醒 Hub，而隔离验收库不准入 Hub 运行镜像 `deepsonar-base`；不伪造镜像准入，并在 `does_not_prove` 中声明 `hub-wake-after-verify`，断言验收期间未派发 Hub。
- 修复 Chrome / ClickHouse Audit、Test、Fuzz 两个架构同时命中 source-cache 时直接复用旧 catalog 首行、导致最终发布 digest 与本轮测试 payload 不一致的问题：先将本轮 amd64 / arm64 wrapper 解析为各平台唯一可运行 manifest，再按候选 catalog 的不可变 digest 比较精确平台 → manifest digest 映射，忽略 attestation descriptor；只有 payload 完全相同才复用旧 version + canonical digest。source-cache 命中本身不是复用证明。payload 不同或 catalog 无匹配行时，使用已测试缓存子镜像重新组装 index，并重新发布、inspect 各配置通道，收集真实 registry evidence；解析或 inspect 错误仍 fail closed。其他调用方按精确 canonical digest 复用的契约保持有效。
- 新增最终清单 payload 门禁 `check-runtime-catalog-platforms.mjs`：要求六个产品 × 两个平台的全部 12 份 native-smoke artifact，重新 inspect 生成清单中的 GHCR 与每个 available 可选通道的不可变 index，逐个平台核对实际测试子 manifest；缺件、重复、解析失败或任意通道 mismatch 均阻断 Release asset 上传与 bundled 回写。运行镜像输入与 fingerprint 不变。
- runtime image GC 把“目标镜像已不存在”归为幂等成功（#725）：Docker `No such image` / `reference does not exist` 与 Podman `image not known` 在每条错误行都能确认时计入 `alreadyAbsent`，不再计入 `failed`；检查后被并发删除、ancestor 过滤因镜像缺失报错、多引用中其余引用已随首个引用移除的场景同样幂等，重复执行 GC 不再累积失败。权限不足、运行时不可达、CLI 缺失/超时与多错误汇总中混入的未知错误仍 fail closed 计入 `failed` 并保留诊断（日志带分类）；Podman 的 `image is in use by a container` 与 Docker 占用冲突一样计入 `retainedInUse`。汇总改为 `deleted` / `alreadyAbsent` / `retainedInUse` / `failed` / `unsafeRef`，仅有 `alreadyAbsent` 时降为 debug 级别；新增计数器 `deepsonar_runtime_image_gc_already_absent_total`。引用保护、GC 选择规则与非 force 删除不变。
- 避免 Podman 部署被 `service_healthy` 无限阻塞（#726）：`deploy.sh` / `deploy.ps1` 为 `compose up` 增加有界等待（`DEEPSONAR_COMPOSE_UP_TIMEOUT_SEC`，默认 600s），超时非零退出并输出脱敏诊断（容器状态、健康、最近日志、Docker/Podman/Compose 版本）。启动后以 postgres/silo 真实探测与入口 `/api/health` 作为成功门禁（`DEEPSONAR_READY_TIMEOUT_SEC`，默认 180s）。检测到 Podman 或显式 `DEEPSONAR_COMPOSE_DEPENDS_ON=started` 时附加受控 `docker-compose.podman-compat*.yml`（`service_started`），`silo-init` 增加有界重试；依赖真实不可用时不会因 `service_started` 误报成功。默认 Docker 路径仍保留 `service_healthy`。与 #101（silo-init 命令拆词）根因不同。

### 新增

- #724：完善 runtime image 拉取超时、按项状态与定向恢复——自适应有界超时（`size_bytes` + 历史有效下载速度，自动估算 ≥300s 且 ≤3600s；`DEEPSONAR_RUNTIME_IMAGE_PULL_TIMEOUT_SEC` 可覆盖，合法范围 60..7200）、统一重试预算（可重试的 timeout/transport 最多追加 1 次，同 digest fallback 占用该名额；auth / digest_missing / disk_full 不可重试）、pull-status 增加 `succeeded`/`failed` 计数与 per-item `target_digest`/重试/失败分类；`POST /runtime-images/registry/pull` 支持可选 `image_keys` 与精确 `items` 定向恢复；新增本地执行节点对账 `POST /runtime-images/registry/reconcile`（含 Job 冻结旧 digest，`repair` 走受治理拉取；远端无 inspect 平面时显式 `unsupported`）；Web 展示计数与「仅重拉失败项」；runbook 见 `docs/runbooks/runtime-image-pull-partial-failure.md`。远端 worker 镜像 inspect 平面仍 follow-up。
- 接入 project opt-in 深度二进制解析镜像 `deepsonar-reverse`（#718 PR1）：从 `deepsonar-base` 派生，钉死 `rea-agents@6.4.0`（gitHead `a56f7bb…` + npm integrity）、Ghidra 12.1.4（checksum）与完整 JDK 21；构建期校验 Node ≥ 22.19 与 arch 匹配 native decompiler。CLI-only（无 MCP/Hopper/IDA/常驻服务），不改变全局默认，也不把 Ghidra 塞进 `deepsonar-mobile`。同步 runtime manifest、离线手册、fingerprint、registry（首发 `versions: []`）、Image Admission 一致性门禁、Hub 能力表、Scheduler 专项边界、受治理 CLI 能力 `binary.rea.cli` 与 Skill `deepsonar-rea-cli`（content hash）。
- #718 PR2：amd64 实跑钉死 REA CLI + Ghidra（公开可复现 ELF/.so 样本），记录冷启动/重复查询/峰值 RSS/取消响应，并设定镜像压缩预算暂定 2800 MiB 与 Job 内存建议 ≥4 GiB（见 `agent-harness/reverse-amd64-measurements.json`）。新增 `binary.rea.cli` Evidence 归一化与行为单测（成功/非零/截断/部分 JSON/超时/取消/清理、缺失能力与未准入镜像拒绝），接入 `pnpm ci:unit:cli-capability`。同步 Skill/手册/矩阵/DESIGN/文档索引。arm64、OCI digest 实测、reverse-runtime workflow 与 Job 端到端闭环仍 follow-up；**不**默认启用任何项目镜像。
- #718 PR3：在 `database/schema.sql` 官方目录种子中加入 `deepsonar-reverse`（official、project_opt_in、enabled；描述与 registry 一致），重建回填同步带上该行；Image Admission 一致性门禁与 `test-reverse-runtime.mjs` 校验种子。补齐受治理 Job 路径门禁（不依赖 docker）：Skill `deepsonar-rea-cli` 发现/拉取（selector + content hash，钉死 SKILL.md 字节）→ `binary.rea.cli` 仅在 `deepsonar-reverse` 准入冻结 → Evidence 归一化 → `emit_fact` 提案（新增 `buildReaCliFactProposal`，claim/evidence 一律 `unknown`、不带 `verification`）→ Verify 独立（REA 观察 Fact 不是结构化验证 Fact，也不是 runtime proof）。项目侧覆盖全局作用域 `RUNTIME_IMAGE_PROJECT_SCOPE_REQUIRED`、项目作用域默认可用与显式排除 `RUNTIME_IMAGE_PROJECT_NOT_ENABLED`、启动 warmup 跳过与 Hub 目录投影；全局默认镜像（base/audit/kali-minimal）不变。arm64 实测、reverse workflow/release job 与首个 OCI digest 仍 follow-up。
- #718 PR4（#723）：为 `deepsonar-reverse` 补齐 REA 6.4.0 / Ghidra 12.1.4 原生 amd64 / arm64 运行时（arm64 从同一校验过的 Ghidra zip 原生构建 decompiler，不用 QEMU 代替），新增 `.github/workflows/reverse-runtime.yml`（ELF / `.so` / PE 冒烟、`docker save` 压缩体积、cgroup / 取消测量与 `pnpm ci:integration:rea-job` 真实 OpenSandbox Job 验收，含失败、取消、超时与出网隔离证明），`binary.rea-cli` Evidence 经 `publish_shared_asset` + `emit_fact` 接入；`release.yml` 新增 `reverse-image-builds` / `reverse-images` 与 `verify-reverse-release-evidence.mjs`，最终 catalog payload 门禁覆盖 reverse。同时并入 #722 的 catalog payload 一致性修复。PR2 / PR3 中“arm64 实测、reverse workflow / release job 仍 follow-up”的部分已由本项接线；首个实际发布的 OCI digest 以本版 Release 证据为准。

### 部署 / 升级说明

- 仅本次 catalog 正确性修正不改变运行镜像输入或 fingerprint；本版同时包含的 #718 已改动共享运行时手册输入，不能据此承诺 v0.5.4 全部命中缓存。以实际 fingerprint / 不可变缓存解析及原生冒烟结果为准。
- 本次缓存复用修正不改变数据库 schema，主线保持 v56；历史 Job 的冻结 digest / 快照不改写。准备期间不手写现有 bundled 清单中的运行镜像 digest；v0.5.3 的这六个产品选择已知陈旧，只能在新 Release 的真实发布证据通过后由 workflow 回写纠正。

## [0.5.3] - 2026-10-12

### 修复

- 修复 Kali 运行时镜像命中内容缓存、但旧 catalog 尚无该 digest 时错误跳过版本 tag 的问题（#716）：catalog 命中继续复用版本行；仅缓存命中时改用 src-cache digest 发布各配置 registry 的版本 tag，并通过真实 inspect 记录 canonical digest；缓存命中路径不重新 pin src-cache，配置的 registry channel 发布或校验失败仍 fail closed。

### 部署 / 升级说明

- 本版不修改数据库 schema，保持 schema v56，无需数据库重建。

## [0.5.2] - 2026-10-12

### 修复

- 修复 fuzz 运行时镜像构建退出 100（#713 follow-up）：`chrome-fuzz` / `clickhouse-fuzz` 把 `python3.11`、`python3.11-minimal`、`libpython3.11`、`libpython3.11-stdlib`、`libpython3.11-minimal` 按 `ARG PYTHON_SNAPSHOT_VERSION` 显式钉到 Debian 快照点版本并允许降级。base 镜像的 python3.11 家族跟随 Debian 安全更新前移，而这两个镜像把 APT 源钉在快照上：`afl++` 依赖 `libpython3.11`，快照中的该包严格要求同点版本的 `libpython3.11-stdlib`，与 base 已装的更新点版本互斥 → `apt-get install` 以 `Unable to correct problems, you have held broken packages` 失败。v0.5.1 release 中这两条构建（各 amd64/arm64）因此全挂，`chrome-images` / `clickhouse-images` 与 `release` job 随之被跳过，未生成 GitHub Release 与镜像清单。修复后镜像内部按快照自洽；`check-runtime-image-consistency.mjs` 增加断言，缺钉死或缺 `--allow-downgrades` 时直接失败。不 bump schema，控制面镜像与其他运行时镜像定义未变。

## [0.5.1] - 2026-10-10

### 新增

- Provider 账号并发可观测与配置面收口（#707 Phase 2）：凭据列表/详情返回与 dispatcher claim 同口径的 `active_concurrency`（`in_use` / `max_concurrent` / 可选 `model_in_use`）；Web 账号卡片显示占用/上限，表单可编辑 `model_concurrency`；设置页补「Provider 协议全局并发」入口（账号 `max_concurrent` 之外的额外收紧）；文案标明账号 CLI 独占。

### 变更

- 治理 CLI 版本更新（#714）：Pi **1.1.0**、Claude Code **2.1.296**；DeepSeek Harness 迁移到官方 **`@deepseek-ai/dsh@0.2.0-rc.2`**，用隔离 lockfile 冻结完整 npm 依赖，替换旧 demo launcher 为官方 `dsh --profile`。同步 npm 完整性校验、官方镜像清单和离线手册。
- DSH 受治理 profile（#714）：显式 `bundles: []` 与 plugin allowlist；Standard 使用 native tools，PTC 使用 `run_code`；原生子代理继承 Gateway/model/reasoning。模型访问仅经 Scheduler Model Gateway 与短期 token，Skill 只从 Scheduler 物化根发现，不启动 UI/web、settings/credential discovery、native DeepSeek routes、plugin-manager 或 telemetry。当前 Session 归档与查看器使用 v4，历史 v0–v3 仅只读。
- Provider 账号 CLI 归属与并发文档收口（#707 Phase 3）：`ARCHITECTURE` 写明六档优先级链、CLI 排他 ⇒ 凭据级 `max_concurrent` 即 CLI 级并发、Provider 档先于 Credential；`DESIGN` 把账号 × CLI 1:1 与使用期四层同口径 fail-closed 写入内核凭据边界。不 bump schema：`credentials.agent_cli` 列保持可空（`git` / `oci_registry` 无 CLI 归属）；`llm_provider` 空值已由 Phase 1 API fail-closed，不做列级 `NOT NULL` / `SCHEMA_VERSION` 重建。

### 修复

- Verify 自动确认、补证确认、显式提案与状态摘要统一消费完整确认门；安全 profile 的独立证据、impact 与结构化反证尝试贯通摄入、快照和校验。失败来源、修订不匹配和证据完整性不再被内部 Fact gate 绕过。
- Pi 空闲催促与恢复输入使用可启动新回合的 RPC prompt，核验实际 session 身份并有界等待 ACK/启动；错误状态按回合隔离，终态错误不会被 settled 覆盖。新增真实 Pi 离线恢复冒烟。
- Report 按 Finding ID 和冻结状态章节逐项核对覆盖，缺失时使用确定性完整模板；大报告不再要求模型在 summary 字节上限内枚举所有条目。动态工具示例、rework 缺项要求与角色/镜像策略同步机器契约。
- 角色证据协议与镜像策略统一（#714）：Verify 只读已有结构化证据，缺口使用 `rework` 与非空 `missing_evidence`，人工阻塞使用 `needs_human`；普通 Test/review 只有绑定真实 Finding 才提交 verification，无目标时提交普通 Fact。Report/Hub 不因镜像手册扩大写入权限，角色种子与动态工具说明补齐 `impact`、`attempted_refutation` 和正确示例。
- Image Admission 删除对 schema v55 已移除 `selected_version_id` 的查询（#704 / #706），修复 tracked-tag 检查与连续复扫在 v55+ 数据库上的列不存在错误。
- 任务总览长目标默认折叠为单行预览，按实际截断状态提供展开/收起并保留换行（#709 / #710）。
- 官方 Agent 镜像刷新 Bookworm `xz-utils` pin，修复旧精确版本不可用导致的构建失败（#714）。
- 网络拓扑消除服务发现歧义（#685 方案 4）：bridge 部署下 Scheduler 只挂业务网 `deepsonar`，`opensandbox` 撤回 #687 的沙箱网双挂；受管 `deepsonar-gateway-proxy` 改经命名卷 `deepsonar-gateway-upstream` 上的 Unix socket 回连 Scheduler，不再解析 `scheduler` 服务名，Podman 多 aardvark nameserver / musl 并行查询不再能让 Gateway 或 OpenSandbox / PostgreSQL / Silo 间歇 `ENOTFOUND`。代理路径白名单（`/gateway`、`/control/v1`）、Job token 鉴权与拒绝管理 API / CONNECT 不变，且代理不在业务网上。host 部署保持经 `host.docker.internal`（`/etc/hosts`）回连。新增 compose 拓扑自检 `compose-network-topology.test.ts`；健康探测有界重试仅保留为瞬态保护。
- Provider 账号 CLI 归属贯通到候选解析层（#707 Phase 1 / 方案 A）：`resolve-credential` 删除软回退与 `default_credential_id` 侧路；CLI 不匹配返回 `provider_credential_cli_mismatch`（`permanent_failure`）；协议不兼容返回 `provider_credential_protocol_incompatible`（`model_correctable`）。凭据 create/PATCH 拒绝空 `agent_cli`（`CREDENTIAL_CLI_REQUIRED`）；在跑 Job 持有账号时禁止改 `agent_cli`/`provider`（`CREDENTIAL_IN_USE_BY_RUNNING_JOBS`）。

### 工程

- 补齐 Verify 完整安全证据生命周期、PostgreSQL 补证确认、并发收敛与角色镜像策略回归；fake Agent 证据与真实确认契约一致（#714）。真实 Pi 离线 RPC 恢复、DSH 官方 SDK profile 的 native/PTC/子代理、v4 归档、同进程 follow-up 和跨进程恢复拒绝均有专门冒烟/回归。
- 发版文档保鲜：校正产品 Git tag 与私有 workspace package 版本的边界、账号已配置模型选型事实，以及 Release 自动回写 registry/部署 tag、纯文档最终 main CI 的操作说明。

### 部署 / 升级说明

- 本版相对 v0.4.11 **保持 schema v56，不要求数据库重建**。`database/schema.sql` 的角色提示词改动是新库种子；正常升级不会自动覆盖已有 RoleConfig 提示词，历史 Job 快照也不重写。需要采用新种子文案的现有配置，应由管理员检查后显式更新；运行期 Scheduler 策略与确认硬门会随新版代码生效。不要为了刷新文案直接执行重建，重建流程会重写内置全局角色提示词。
- Pi / Claude Code / DSH 的新版本只有本次官方运行镜像发布后才会进入真实沙箱。控制面和官方运行时均应更新到本次已验证发行物；新 Job 冻结新镜像 digest，历史 Job 保留原快照。
- **DSH 跨进程持久 JSON-RPC Session resume 不受支持**：同进程 `session/prompt` follow-up 可用；跨进程恢复以 `CONTEXT_RESUME_UNSUPPORTED` fail closed，不静默新建会话或自动重试。旧 0.1.1-rc.2 demo 路径也未实现持久 resume，本版纠正此前描述，并非保留旧恢复兼容路径。
- Provider 账号必须配置唯一 `agent_cli` 且与 Job CLI 匹配；运行中的账号不能改 CLI/协议归属。升级前核对项目授权账号和账号 settings 的模型名单，空 CLI 或错配会提前失败；显式模型配空名单也不会回退到探测目录。
- bridge 部署请按新版 Compose 重建服务拓扑：Scheduler/OpenSandbox 留在业务网，受管 Gateway proxy 经命名卷 Unix socket 回连 Scheduler；不要照旧版双挂网说明手工保留冲突拓扑。host 部署仍经 `host.docker.internal` 回连。

## [0.4.11] - 2026-09-24

### 变更

- 按角色能力插件重构运行配置（#690 / #701）：删除 `role_credentials`、`RoleConfig.pi_extensions`、`POST /credentials/batch-bind` 与 Agent「凭据绑定」页。Hub 只提案 `provider` / `model_ref` / `pi_extension_ids` 等能力需求（禁止提交账号 UUID）；Scheduler 在项目授权目录内按健康度、CLI/模型兼容与缺省策略解析凭据并 fail closed。Pi 扩展仅经已注册可信能力组合冻结进 Job。Schema **v56**。历史 Job 快照保持不可变，不作新 Job 兼容输入。
- 清除项目级能力配置面（#691 / #699 / #700）：运行镜像由平台 `visible_project_ids` 绑定第三方可见范围，项目只可排除非 base / 启用已绑定第三方，`deepsonar-base` 永不可停用；拒绝项目 `version_id` / `pin_policy`，Job 恒跟平台 channel 最新 digest。Hub 删除 `materializeHubProjectRole` 与 `scope=project`（跨任务复用走 Skill）。Skill：`trusted+enabled` 源默认可用，`project_skill_sources` 仅保留显式停用。Schema **v55**。#700 对齐 residual CI（Skill mock / SCHEMA / 文案 / marketplace 冒烟）。
- 项目 RoleConfig 只减不加（#697 / #698 / #695）：`sandbox_limits` / `platform_tools` / `runtime_knobs` 相对平台或全局取 min/AND；停写停认 `allow_model_catalog_passthrough`；transfer 导出补 `instructions_markdown` 并 clamp 导入。
- 架构层写入「禁止向后兼容」硬规则（#693）：新设计不得加双读双写 / fallback / shim / 兼容模式 / 自动配置转换；历史冻结 Job 与 Evidence 只作不可变记录，不作运行时兼容输入。
- #679 follow-up：短暂落地 trust Skill 源默认下发 opt-in 开关（`DEEPSONAR_SKILL_SOURCE_DEFAULT_INJECT`，5c819c2a）后撤回（02fd06d5）；生产默认本为关闭，行为不变——Skill 仍由 Agent `search_skills` → `pull_skill` 自主拉取，不预注入角色提示词 / RoleConfig。

### 新增

- Provider API Key 已保存后支持明文回显（#689 / #692）：管理 API `settings_config_json` 不再脱敏为「已保存密钥」，编辑表单 hydrate 真实值，眼睛按钮可查看/隐藏；留空保存仍表示不修改，未改动的明文不会触发 rotate。Job 快照等非编辑面继续脱敏。

### 修复

- 收口过程流持久化边界与拓扑可恢复性（#388 / #702 / #359）：确认点为 evidence `appendNormalized` 落盘；补读只认可见 `BLOB_DIR`；跨副本无共享卷时 `visibility=unavailable` 且 WS `4415`；`stream-bus` 仅非权威投递；不承诺零丢失。单 Scheduler + 本地卷为默认支持拓扑。
- 任务总览改为行动导向（#694）：目标与优先待办置顶；用响应式任务阶段摘要替换合成执行轨迹时间线；去掉重复「下一步」投影；补键盘焦点指示。

### 工程

- 发版文档保鲜硬门落地（#696）：校正 as-built 漂移；`AGENTS.md` / `DESIGN.md` / `ARCHITECTURE` 写入保鲜清单；新增 `ci:unit:docs-freshness`（schema 主线字面量、文档 `pnpm` 脚本存在性、相对链接、已删机制残留）并挂入 CI。

### 部署 / 升级说明

- **须重建 / 对齐数据库**：自 v0.4.10 起 schema 经 **v55**（#691）再到 **v56**（#690）。先 `pnpm db:rebuild -- --plan`，再 `--apply`。**无自动迁移。**
- **v56 破坏性变更（#690）**：`role_credentials` 表已删除；旧账号↔角色绑定与 `RoleConfig.pi_extensions` / `pi_extensions_json` **全部失效**，不会被自动转换。请通过**项目 CLI / Provider 白名单**授权账号目录，并由 **Hub 组合**提案 `provider` / `model_ref` / `pi_extension_ids`；Scheduler 在授权目录内解析凭据。已删 `POST /credentials/batch-bind` 与 Agent「凭据绑定」UI——不要再调用。
- **v55 配置面收敛（#691）**：项目侧不可再钉镜像版本 / 维护项目角色 / 以 opt-in 白名单打开 Skill 源；第三方镜像可见性改由平台 `PATCH /runtime-images/:id/visibility`；Skill 源默认信任可用，项目仅可显式停用。升级后按平台目录与项目排除清单重新核对。
- **RoleConfig 收紧（#697）**：项目不可再放宽平台 `sandbox_limits` / `platform_tools` / `runtime_knobs`；超平台默认会 400。导入包会被 clamp。
- opensandbox 双挂网（#685 / #687）已含于 **v0.4.10**；若现网仍停在更早版本，升级到本版时一并 `compose` 重新 pull/重建，确保 `opensandbox` 接入 `sandbox_gateway`。

## [0.4.10] - 2026-09-23

### 修复

- Provider 模型权威校验与悬挂凭据解耦（#679 / #680）：凭据 `settings_config_json` 的模型名单成为选模 SSOT，并按 Agent CLI 方言解析（Claude Code `env.ANTHROPIC_*`、Pi `models[].id` / `providers.*.models`、DSH）。`RoleConfig.model` 必须命中该凭据的名单，**空名单 + 显式模型在派发前 fail-fast**（`model_allowlist_unconfigured` / `model_not_in_catalog`，返回含可用模型列表的 RepairFeedback），不再拖到 Worker 起来后整批 `unrecognized_model`；角色/项目缺省为空时自动取账号已配置模型首个。`allow_model_catalog_passthrough` 开启写专用审计（`project.*` / `role_config.*` / `job.model_catalog_passthrough`）。RoleConfig PUT 引用已删除凭据改为丢弃悬挂绑定 + `upsert_warnings`（`credential_binding_missing`），不再 400 阻断其它字段保存。
- 模型准入失败保留结构化 RepairFeedback（#681 / #682 / #683）：`SnapshotUnresolvableError` 沿 `cause` 链保留 `repair`，`currentSnapshotUnresolvableBody` additive 增补可选 `repair` 字段（`error_code` / `stale_fields` / `next_action` 语义不变），409 响应体可直接取到候选模型列表，不再只剩被截断到 500 字符的中文串。
- opensandbox 双挂网与健康探测有界重试（#685 / #687）：scheduler 必须留在 `sandbox_gateway`（`deepsonar-gateway-proxy` 只挂该网、上游为 `http://scheduler:3100/gateway`），而 `opensandbox` 只挂 `deepsonar` 网时该网 aardvark 对它返回 NXDOMAIN，双 nameserver 下间歇 `getaddrinfo ENOTFOUND` → dispatcher 整轮暂停领取、reaper 清理失败。修复：`opensandbox` 一并接入 `sandbox_gateway`（两张网的 aardvark 都能解析），并在探测路径加有界重试，单次解析失败不再立刻暂停领取；compose 内注明不要摘掉 scheduler 的 `sandbox_gateway`。
- Provider 账号编辑回显与密钥脱敏（#677 / #678）：连接字段 Base URL 在 `settingsJson` 非空时也写回 settings（Claude / DSH / OpenCode），编辑 hydrate 优先 settings、回退 `public_metadata.base_url`；API Key 编辑态显示「已保存密钥」，留空或占位不会轮换、不会覆盖既有密钥。

### 工程

- 测试接线棘轮（#681 / #682）：新增 `ci:unit:ci-test-hook`——未被任何 script / workflow 引用的 `*.test.ts` 必须出现在 allowlist 内，新增未挂测试直接失败，`--update` 只允许缩小基线；同时把漏网的 `model-catalog-admit` / `provider-model-catalog` / `passthrough-audit` / `skill-pull` / `model-catalog-health` 挂入对应 `ci:unit:*`。
- 守则套件真正进 CI（#684 / #686 / #688）：`ci:unit:bounded-contexts` 与 `ci:unit:ci-test-hook` 挂入 `ci.yml`（此前只有脚本定义、没有任何 workflow 调用，棘轮从未执行）；`event-ingestion` 的源码形状断言（`phase === "preflight" && key`）改为守住不变量（preflight 报 per-intent 路径、提案的 `runtime_image_key` 在 apply 前即被拒），该套件此前在 main 上持续失败。

## [0.4.9] - 2026-09-23

### 变更
- 平台镜像目录成为运行时镜像的唯一准入来源，Hub 组合角色并由平台镜像直接下发 Job。
- Hub Agent 可覆盖项目角色提示词，并创建临时角色或项目级角色。
- 所有角色默认启用，由 Hub 中枢 Agent 决策是否启用以及派发哪个角色。

### 修复
- RoleConfig 提示词不再内置平台控制 Skill，业务 Skill 保持可插拔并通过受治理的 Job 操作拉取。
- 更新 Roles API smoke 语义，校验角色默认启用与 Hub 派发决策。

## [0.4.8] - 2026-09-22

### 变更
- 升级 OpenSandbox 至统一发行线 1.1.0（#661 / #663）：`@alibaba-group/opensandbox` 与 `OPENSANDBOX_SDK_VERSION` 钉到 `1.1.0`；server/execd/egress 改为 Docker Hub `release-1.1.0` 多架构 index digest；compose / `deploy/opensandbox/*.toml` 与单测夹具默认同步。部署须重新 pull 新 digest 镜像后再起 overlay。
- 账号选定的 Agent CLI 独占绑定（#658 / #659）：`credential.agent_cli` 为已保存账号的唯一兼容来源；Web 兼容列表 / 角色绑定与 Scheduler 准入、Hub Provider 目录、readiness 均不再按 Provider 协议矩阵扩到其他 CLI；缺省或非法 fail-closed。Provider 级 catalog 仍仅用于创建时协议选择过滤。
- 选模 SSOT 改为账号已填写的 provider 模型 id（#656 / #657）：Web `modelIds`/`rawModelCatalog` 不再合并探测目录；账号流选模列表与文案、角色直通说明、目录健康摘要改为「探测仅诊断」。Scheduler 准入与项目缺省模型校验改为对照 `settings_config_json` 已配置模型名单；空名单仍软降级，应急直通语义改为绕过已配置名单。
- 上下文窗口超限可分类并一次压缩重试（#654 / #655）：`Prompt is too long` / `context_length_exceeded` / `maximum context length` / `context window` 稳定归类为 `context_window_exceeded`（不再落 `exception`）。Dispatcher 在沙箱已起来时按预算一次 `retryContextWindowExceeded`（payload 标记 `context_window_compact_retry`，下轮 executor 截断 prompt 中段）；预算耗尽则 fail-closed 并给出含 `estimated_tokens` / `context_window_tokens` 的可操作错误。runtime `classifyCliSessionResumeError` 可识别该原因但不盲续跑（`compaction_required` 跳过）。指标 `deepsonar_agent_context_window_exceeded_total` / `deepsonar_context_window_exceeded_retry_total` + `audit_logs`。同会话真正 compact+resume 仍为 follow-up hook。

### 修复
- Skill Source catalog 与仓库 HEAD 布局对齐 + resync 悬挂 selector 自愈（#664 / #665）：`scanSkillSourceRepo` 以 SKILL.md 相对目录为 module id（裸 `plugin/SKILL.md` → `plugin`，包装 `plugin/skills/name/SKILL.md` → `plugin/skills/name`，不臆造 `skills/`）；sync 成功后对 RoleConfig `modules_json` 做 catalog diff，可推断则迁移（如 `foo/skills/foo` → `foo`、唯一 basename），否则移除悬挂项并写 `skill_source.resync_selector_cleanup` / `skill_source.catalog_diff` 审计。种子改为裸路径 `vuln-definitions`。`auto_follow_head` 无 schema 钩子，延期。
- 全局信任 Skill Source 默认注入 Worker（#660 / #662）：`RoleConfig.modules_json` 未设置或为空时，快照组装默认展开全部 `enabled=true && trust_status='trusted'` 源的 `source:*` 模块；非空列表仍按显式绑定（兼容已 PUT 的项目）。项目 Skill 白名单（#603）仅门禁显式绑定；Hub `list_available_skill_sources` 投影全局信任源清单；无历史绑定时白名单种子改为平台信任源。
- 去重 Worker 调用规则并收敛为单一短文案源（#650 / #651 / #653）：抽取 `PLATFORM_CONTROL_CALLING_RULES` 作为唯一短文案源，压缩 system prompt / guide / seed 中重叠「调用规则」；control-api 与 Roles API 冒烟对齐短指针契约。
- 对齐角色提示词与证据契约 / 工具白名单（#648 / #649）：Verify 回弹仅 `review`/`test`；终态语义与 outcome 枚举对齐；verify/report 平台工具硬白名单；schema seed 覆盖内置全局 RoleConfig，避免漂移。
- 项目调度配额独立保存入口（#644 / #647）：「项目调度配额」增加独立保存按钮与反馈；其他设置刷新不再覆盖未保存草稿；保存后刷新有效上限。
- 项目设置去掉 CLI/Provider/模型软缺省控件（#645）：保留启用白名单与探测；保存时清空软缺省字段，选型交给 Hub / RoleConfig。
- 镜像角色缺省改为三列网格（#643）：设置页「镜像启用与角色缺省」角色列表改为响应式 `lg:grid-cols-3` / `sm:grid-cols-2`。
- Provider Base URL 编辑时不再剥尾斜杠（#641 / #642）：受控输入 onChange 不再 `trim` + 剥尾 `/`，逐字输入 `/v1` 可保留；保存阶段仍规范化尾斜杠。

## [0.4.7] - 2026-09-20

### 变更
- 精简 Web 常驻说明文案（#638）：去掉「项目策略」页头与各主页面过长 subtitle，压缩 CLI/Provider 启用面板提示；HelpTip 内说明保留。
- Provider 账号配置流理顺（#639）：统一账号名 / Base URL / API Key（可显隐）与并发上限；去掉重复角色引用与冗余模型/预算面；高级区保留 Agent 原生配置。Scheduler 同步 Claude 主模型别名/子代理模型并物化上下文 token 环境变量；保留 Pi 原生多模型描述符。
- 拆开账号管理、角色绑定与生效策略（#626 / #628）：凭据 CRUD 与角色绑定解耦，不再绑成同一闭环；生效策略独立配置面。
- 模型目录 SSOT + RoleConfig.credentials 弃用首片（#632 / #634）：平台模型目录为单一事实源；RoleConfig 仅声明能力，凭据绑定面收敛；配套 RepairFeedback。

### 新增

- Web 模型目录健康态与应急透传可见（#614）：凭据账号流区分「连接探测」与「模型目录 health_status」，按模型展示已验证 / 目录过期 / 探测失败 / 不支持 / 应急透传徽章；透传使用醒目 callout，不与已验证混淆。Job 运行配置展示冻结 `provider_model` 健康、catalog_revision 与透传标记。GET `/credentials/:id/models` 返回 `catalog_health_status` / `connection_health`（additive）。Job 创建在 `provider_model.passthrough=true` 时写入系统审计 `job.model_catalog_passthrough`。补齐 #619 phase-1 延期的 Web 验收。

### 修复

- 运行时镜像契约自检与 sync 可观测性（#636）：新增只读 `GET /runtime-images/contract-selftest`（`images:read`），对本机存在的当前 catalog 版本比对 catalog `tools_manifest_sha256` 与镜像内文件字节哈希 / 内嵌 `manifest.sha256`（双口径与 #633 一致；本地缺失为 `skipped_not_local`）。registry sync upsert 在非空 `tools_manifest_sha256` 被不同 catalog 值覆盖时打结构化告警与指标；单测锁定 `COALESCE(EXCLUDED, existing)`。废弃手工 `UPDATE tools_manifest_sha256`。scheduler 镜像可戳 `org.opencontainers.image.revision`，`GET /health` 暴露 `git_revision` 便于对照部署。详见 `docs/RUNTIME_IMAGE_CONTRACT_DEPLOY.md`。
- 官方镜像 tool-manifest 双哈希校验：catalog 期望值可匹配 `sha256sum` 文件哈希 **或** 嵌入的 `manifest.sha256`，避免定义漂移导致 provision fail-closed（#629）。
- Gateway 冻结模型门禁：`bareUpstreamModelId` 剥离 Claude Code 尾部上下文标注（如 `[1m]`），请求裸 id 与冻结带标注 id 可互认，修复误报 `GATEWAY_FROZEN_MODEL_MISMATCH` 403（#630）。
- RoleConfig PUT：`credentials` 改为可选（省略则保留既有绑定，显式 `[]` 才清空）；项目 `inherit_global` 丢弃 model 时在响应中返回 `dropped_fields` / `upsert_warnings`；Web 编辑器保存时不再误发空 `credentials`（#631）。架构层跟踪见 #632（本 PR 不改写）。
- Credential 健康探测按 wire protocol 选路径（#624 / #625）：避免协议错配导致误报不健康。

## [0.4.6] - 2026-09-19

### 新增

- 受治理 Agent Runtime Profile 首片（#613 / #617 / #621）：统一 Agent CLI、Provider/模型引用、推理强度、上下文预算、扩展与严格 `native_options` 命名空间；固定优先级全局默认 → 项目 → 角色 → 任务 → Job 临时覆盖，Job 启动前解析并冻结 fingerprint，运行中配置变更不影响在途 Job；Claude Code / Pi / DSH 各自 Adapter 负责校验、物化原生配置与启动参数，不支持字段返回稳定 `unsupported_config`（禁止静默忽略）；项目侧补齐模型 allow/default/fallback 与 catalog passthrough 策略（#621），与 Provider Adapter / Model Descriptor（#614）协同。

- 可插拔 Provider Adapter 与结构化 Model Descriptor 首片（#614）：新增契约 `deepsonar.provider-adapter/v1` / `deepsonar.model-descriptor/v1` / `deepsonar.provider-model-snapshot/v1`（context_window、tools/streaming/structured_output、reasoning、modalities、cost、rate_limits、compatible_agent_clis、health_status、catalog_revision）；Scheduler 登记 anthropic/openai/git 适配器（凭据校验钩子形状、目录发现形状、CLI 兼容声明、Gateway transform stub）；Hub/选型侧提供基于 Descriptor 字段的筛选 helper；Job 快照冻结 `provider_model`（adapter 版本 + descriptor + catalog revision）；Gateway 在 adapter `enforce_frozen_model` 时拒绝快照外模型（passthrough 非默认）。Credential.agent_cli 文档化为软提示（RoleConfig 才是绑定面）；停止 RoleConfig 回写 Credential.agent_cli、全量 Provider 接入、Web 健康态展示与真实 catalog probe 迁入 Adapter 为 follow-up。

- 扩展 / 工具物化注册表首片（#615）：新增统一契约 `deepsonar.extension-materialization/v1`（component_id / type / source / version / digest / 兼容 CLI·镜像 / 网络与说明书等）；Scheduler 登记并冻结组件包进 Job 快照；默认拒绝 Job 内 `npx`/`npm`/`pip`/远程脚本动态安装，失败返回稳定码 `component_materialization_failed`；物化路径仅允许快照已冻结组件。本切片以 Pi Extension 种子目录 + 运行时安装门禁 + 单测为主；UI 展示、全量 Skill 迁入、镜像构建期物化与更多组件类型 follow-up。

- 通用 CLI 基础能力包（#611）：登记 `deepsonar.cli-capability/v1` 十项 phase-1 能力（`text.search.rg` / `file.discovery.fd` / `json.query.jq` / `yaml.query.yq` / `source.control.git` / `file.inspect.file` / `evidence.hash.sha256sum` / `patch.diff` / `execution.timeout` / `archive.extract`）；`list_capabilities` / `describe_capability` 可发现并附带 `cli_capability` 元数据；Scheduler `admitCliCapability(ies)` 拒绝未登记 / 镜像不兼容 / 工具未上架 / 运行时安装；Hub Intent `cli_capability_ids` 可冻结进 Job 快照（含 pack fingerprint）；结果固定 `is_finding: false`。`fd` / `yq` / `diff`/`patch` 本切片仅目录登记（镜像 apt 钉死与手册扩写 follow-up）；不含 curl/binutils 专项。
- 语言服务器能力模块（#604）：登记受治理的 `language-server.clangd`（C/C++，兼容 chrome/clickhouse audit，只读、禁网、需 `compile_commands.json`，含调用/超时/响应限额）；Scheduler 准入拒绝未登记/镜像不兼容/缺前置/运行时安装；Hub 可通过 `language_server_capability_id` 提案并冻结进 Job 快照；`list_capabilities` / `describe_capability` 可发现完整元数据；受控 Adapter（`agent-harness/language-server-adapter.mjs`）提供有界只读查询与证据形状（非 Finding）；Chrome/ClickHouse Audit 离线手册已更新。其它语言服务器与镜像内 Adapter 安装不在本切片。
- 项目 Skill 源启用白名单与 fail-closed 展开（#603 首片）：新增 `project_skill_sources`（schema **v53**），项目设置提供启用清单（对标运行时镜像 / CLI·Provider）；首次读取时把历史 RoleConfig `modules_json` 引用的源种子为启用，禁止静默丢配置。`expandModules` / role-runtime-snapshot 在项目范围拒绝未启用源。Hub 增加只读 `list_available_skill_sources` 目录 stub（后续 Intent 选型）。Web RoleConfig 模块候选过滤到项目白名单，并标注 RoleConfig 勾选为过渡态。

### 部署 / 升级说明

- **须重建数据库**：schema v52 → **v53**（#603：`project_skill_sources`）。先 `pnpm db:rebuild -- --plan`，再 `--apply`。

### 修复

- OpenSandbox 上传 5xx：纠正 #608 自愈目标并回收 undici 传输（#609，跟进 #605）：根因是长驻 scheduler 内 SDK `ConnectionConfig` 的 undici keep-alive 池腐蚀（同 sandbox 可先 200 再同秒连 500；独立一次性 SDK 进程始终通过；`docker restart` opensandbox 无效、重启 scheduler 有效）。瞬态上传失败重试前 `closeTransport()`，并用**新** `ConnectionConfig` + `Sandbox.connect` 刷新本地适配器（SDK `close()` 不清已关闭 dispatcher 引用）。熔断 / 告警 / 探针保留；进程级自愈改为重启 scheduler（`DEEPSONAR_SCHEDULER_CONTAINER_NAME`，默认 `deepsonar-scheduler-1`）；`DEEPSONAR_OPENSANDBOX_AUTO_RESTART` 开关名保留以免破坏部署，语义改为 scheduler 重启。
- OpenSandbox Worker 上传持续性 5xx 熔断与自愈（#605）：在 #548 瞬态重试之上按 canvas/project 统计上传失败波次；连续 ≥2 波全灭或 30 分钟窗口 ≥6 次命中上传 5xx 分类器时打开熔断并暂停新派发；Docker 单机默认 `DEEPSONAR_OPENSANDBOX_AUTO_RESTART=true`（K8s 默认关）；可选 `DEEPSONAR_OPENSANDBOX_UPLOAD_PROBE_IMAGE` 做派发前 1KB 上传探针（失败 fail-closed）；告警写入结构化日志 + `audit_logs`（`opensandbox.upload_circuit.alert`）与 Prometheus 指标；readiness/`/health` 暴露熔断状态。自愈目标见上条 #609 更正。
- Chrome Fuzz 镜像构建：浅克隆钉死的 depot_tools 后显式 `ensure_bootstrap`（保持 `DEPOT_TOOLS_UPDATE=0`），补齐 `python3_bin_reldir.txt`，避免 `gclient sync` 钩子失败（#588 / PR #602）。
- 官方 `deepsonar-mobile` 将 `droidasc` 钉到 PyPI 已发布版本 `0.1.1.post1`（`0.1.1` 不存在）；v0.4.5 tag 仍为旧 pin，镜像发布需自修复后的 main 重跑或后续补丁发行（#564 / PR #602）。
- 官方镜像 fail-closed 说明书元数据后，promotion 集成夹具与 env override / 信任合并路径同步要求 `manual`，避免 gate 假失败与不可解析版本进入注册表视图（#588 / PR #602）。

## [0.4.5] - 2026-09-17


### 文档

- 发布验收闭环清单（#582）：新增 `docs/RELEASE_READINESS_POST_v0.4.4.md`，覆盖 v0.4.4→当前 main 的 Docker/OpenSandbox、schema v52、模型目录、CLI/Provider、mobile、UI、收敛与确认门禁、发行元数据；每项区分「已核实（代码/CI）」与「延期（需实机）」并附 PR/SHA。同步 README / DESIGN / `database/README` 的 schema 字面量为 **v52**。注明 v0.4.4 Release 中 Docker `gateway` 指引的勘误（现默认 `direct`，见 #559）。

### 修复

- Verify 硬门悬空引用与 confirmed 断言（#590）：`used_fact_ids` 必须 EXISTS 解析到真实 Fact（finding 归属 + 来源 Job ≠ Finding 原始 Job）；悬空 → `gate.ok=false` → rework。`security.vulnerability`（及 misconfig/secret）确认路径将 independent_review / runtime_test 等配对缺口提升为 **required_missing**，不得再把 missing 抹空后放行 confirmed；CTF/general 仍保持 #576 advisory。新增 `impact`（attacker_entry / victim_resource / impact_flow / preconditions / known_issue_refs / impact_waiver）与 confirmed 钩子；缺 impact_flow 且无 waiver 时阻断。建议项目协议将 `security.vulnerability` 列入 `require_scoring_for_profiles`（默认仍为空以兼容现有 Agent）；location/summary 自动抽取 TODO/crbug/CVE 打 `known_issue` 标签；confirmed 需 `attempted_refutation`，合格 test 需 `artifact_refs`。文档同步 DESIGN / RUNTIME_TEST_TOOLCHAINS。
- Fact 确认依据可复查链路（#577）：新增只读 `GET /findings/:id/evidence-trace`（`findings:read`），`GET /findings/:id` 亦附带 `fact_evidence_trace`；按 `used_fact_ids`（canvas Fact 节点，非 artifact_evidence FK）解析存在性/归属/来源 Job·Attempt/修订/可读取性。确认态在 `verification_state.confirm_trace` 写入 `content_integrity_digest` 与 `used_fact_replay`（含 `text_only_not_reproduction_proof`），与 Hub 唤醒指纹分离。VerificationEvidence 可选 `runtime_digest`/`exit_code`；观测摘要不符阻断确认；`requireRuntimeProof` 可选收紧运行证明，默认不回归 fact_first v1；不强制全部 Fact 映射 artifact_evidence。
- 统一 Fact-first 确认策略与 `missing_evidence`（#576）：引入可冻结 `strategy_id=fact_first` / `strategy_version=1`，门禁、必需缺项、advisory 缺项与确认理由同一路径计算；直接确认与 Verify Job 收口共用。`confirmed` 时 `missing_evidence` 只反映必需项（通过则为空），review/test 配对缺口写入 `advisory_missing`，不再出现「已确认却仍列 independent_review 等必需缺项」。冲突 / 来源失败 / 错误 finding-revision 仍阻断；CTF 单 Fact 直通保留。历史无策略版本的确认标记 `legacy_unversioned_strategy`，不静默重写。文档同步 DESIGN / RUNTIME_TEST_TOOLCHAINS。
- Hub verify 收敛门静默停机（#574）：`waiting_evidence` 在证据签名未变时不再 silent return；从未验证的 pending 可唤醒；关注级别内持久 `inconclusive` / stalled pending 在 N=`INCONCLUSIVE_ESCALATE_AFTER_HUB_ROUNDS`（2）后升级 `needs_human`+human Action，并写入 `paused_reason=verify_unclosed:…`（Web 总览副标题透出）。
- 角色未指定 model 时 Job 快照不再空白，并避免 usage 台账把 CLI 默认名误当成凭据目录模型（#570）：
  - provision：解析模型（角色 → settings → CLI 默认）后与凭据 `model_catalog_json` 比对；目录非空且未命中则 fail-closed（中文列出可选项）。RoleConfig `allow_model_catalog_passthrough` 或平台 `DEEPSONAR_ALLOW_MODEL_CATALOG_PASSTHROUGH` 可显式放行 alias 直通。
  - 快照：未指定时冻结 `upstream_model = cli-default:<name>`；详情页展示「未指定 → CLI 默认 …」。
  - 台账：`model` 保持请求协议值；新增 `model_catalog_match` / 可选 `upstream_reporting_model`（schema v52）；Session 明细对未匹配打标。

### 部署 / 升级说明

- **须重建数据库**：schema v51 → **v52**（#570：`job_usage_ledger.model_catalog_match` / `upstream_reporting_model`，`role_configs.allow_model_catalog_passthrough`）。先 `pnpm db:rebuild -- --plan`，再 `--apply`。

### 新增

- 提示词组合与预览首片（#594）：新增可冻结策略 `prompt.composition` v1。统一平台协议 / 角色默认 / 项目覆盖 / 任务派发 / 镜像手册索引 / 上下文摘要的来源与版本；业务覆盖顺序为任务 → 项目 → 角色（不可覆盖平台协议与授权）。预览输出层级溯源、遮蔽关系、组装摘要与 Attempt 冻结记录；不支持的 CLI 注入通道 fail-closed，禁止把 user_message 静默冒充 system_prompt 替换。业务文本越权措辞校验；出网/工具授权仍由内核 `allow_egress` 与工具列表决定。区分「修订重派」「原输入重跑」「当前配置重跑」「Hub 重新规划」。后续切片接入派发修订 API 与 Attempt 落库。
- 安全漏洞证明契约（#578）：为 profile `security.vulnerability` 增加可冻结策略 `security.vulnerability.proof` v1（静态/动态双路径）。TODO/注释/危险函数存在/单纯行号命中不能单独过门；可达/不可达、受保护/可绕过、已证实影响/仅假设影响成对样本有单测。缺工具/目标/设备 → inconclusive；要求动态复现的类型不能只用静态叙述过门，静态可成立类型不被强制动态 PoC 阻断。Verify 只消费 Fact；`requireVulnProof` 可选接入确认硬门（默认不回归 fact_first v1）。文档同步 DESIGN / RUNTIME_TEST_TOOLCHAINS。
- 上游 review/test 独立反证与有界假设修正闭环（#579）：新增 `research.hypothesis_loop` v1。「未找到反证」不能自动 confirmed；相同输入指纹停止重复派发；反驳后派生子假设须保留父命题链接且禁止原文复活；预算耗尽 → request_human（不回归 #575 paused_reason）；Hub 可回放下一步决策；Verify 仍只消费 Fact。
- 人工标注审计回归集与模型/策略变更质量门禁（#580）：新增 `audit.regression_gate` v1 与 `fixtures/audit-regression/samples.v1.json`。标签须含人工理由与适用修订；争议样本不进准确率分母；禁止用平台 confirmed 当独立真值；缺少 PoC 不得自动标误报。门禁相对冻结基线做逐样本对比，区分质量退化 / 环境失败 / 评估未完成，不以 confirmed 率或反驳数作为单一优化目标。
- 已知性/版本适用性与可解释审计覆盖（#581 首片）：`research.knownness_coverage` v1。命中公开问题且 pinned revision 仍受影响时禁止自动降为 hardening；HEAD 复查追加适用性不覆盖历史；检索失败标 unknown；CVSS 向量正确 ≠ 影响已证实；无解释分母则拒报覆盖率。
- 官方运行镜像工具说明书交付与验收门禁（#588）：13 个官方运行镜像由 `agent-harness/runtime-manuals/catalog.json` 生成完整离线说明书（使用场景、选型、前置、调用、输出、失败分类、组合、证据、版本限制），构建安装到 `/opt/deepsonar/manuals/` 并与最终工具清单及镜像版本绑定；静态、断网运行、准入与 provision 门禁缺一即拒收。Scheduler 对官方镜像注入 manuals 发现要求。

- 项目配置：CLI / Provider 白名单选型与 Hub 运行时组合（#568）。项目设置新增「CLI / Provider 启用与缺省」面板（对标镜像启用）；`config_json` 持久化 `enabled_agent_clis` / `enabled_credential_ids` 与可选软缺省。Hub 新增 `list_available_agent_clis` / `list_available_providers`，intent 可提案 `agent_cli` / `credential_id`（目录外 fail-closed）；省略时走项目软缺省或 RoleConfig 回退。并发仍归 Provider（`max_concurrent` / `model_concurrency`）。迁移：首次读设置时把现有 RoleConfig 绑定种子进白名单，避免静默丢配置。平台只做启用/配额/审计控制面，不在角色上锁死完整身份。
- 官方 `deepsonar-mobile` 钉入 Droid ASC（PyPI `droidasc==0.1.1`，Apache-2.0，MG1937/ASC）：与 JADX/apktool/androguard 互补的按需 `getclass`/`getmanifest`/`findrefs` CLI；禁止 `--gui`；不得把 ASC 叙述冒充设备/流量结果（#564）。
- Hub 运行镜像选型能力目录（#565）：`list_available_runtime_images` 每条返回 `purpose` / `tool_summary` / `not_included` / `suited_roles` / `suited_evidence` / `selection_hints` / `capabilities`，供 Hub 按任务匹配后原样复制 `image_key`（禁止猜 key）。平台工具说明与 Hub prompt/种子指令同步。Worker 侧对 chrome/clickhouse/OH/mobile 专项镜像在任意角色注入能力边界；矩阵文档 `docs/RUNTIME_ROLE_IMAGE_MATRIX.md` 与目录同源说明。

### 修复

- 登录页密码 / API Token 可一键显示或隐藏（默认仍隐藏）；限流 `429 LOGIN_RATE_LIMITED` 展示含重试时长的中文提示，不再只抛 `POST /auth/login -> 429: …`（#560）。Credential / Provider API Key 仍禁止浏览器内 reveal。服务端登录限流（5/5min 用户名+IP、20/5min IP）本已存在，本变更核对其 Web→Scheduler IP 转发与 migration，并补前端体验。

### 变更

- 控制面镜像多架构发布（#598）：`scheduler` / `web` / `image-admission` 与再发布 `assets-helper` / `silo` 的 Release 矩阵改为 `linux/amd64,linux/arm64`；控制面 Dockerfile 换用含 amd64+arm64 的 `node:24-alpine` OCI index digest；scheduler 继续按 `TARGETARCH` 校验 kubectl；文档补充控制面 vs 运行时平台矩阵；静态门禁 `pnpm ci:unit:control-plane-platforms`。
- 过程画布筛选坞、左下角图例与用量账本默认折叠，减少首屏占位（#572）。
- 合并项目侧「项目风险」与「项目报告」为统一「风险与报告」交付台（#561）：侧栏单一入口，主路径 `/projects/:id/findings`，`?panel=reports` 切报告区；旧 `/projects/:id/reports` redirect。全局 `/findings` 与任务工作台报告 tab 不变。

## [0.4.4] - 2026-09-15

### 新增

- Hub 阶段 1 有界只读 `graph_query`（#538 / #549）：按需读 overview / index / node / edges / findings / evidence / intents；scope 冻结到 Job 快照；预算 40 次 / 512KB，超限返回 `graph_query_budget_exceeded`；不改 48k YAML 注入，不发明 Job `blocked` 状态。`submit_hub_decision` 的 `from` 改为本 Job 已投影 id 并集。

### 变更

- 治理 CLI 升级（#540 / #547）：Pi `0.85.1`、Claude Code `2.1.258`、pi-web-access `0.29.0`（integrity 以 npm `dist.integrity` 为准）。会改 runtime fingerprint，需重建 `deepsonar-base` / `audit` / `kali-minimal`；chrome / openharmony / mobile 专项镜像不在本变更范围。
- CI 文件体量棘轮门禁（#544 / #552）：`file-size-gate.ts` + `file-size.manifest.json`，经 `ci:unit:authz` / `ci:unit:file-size` 执行；grandfathered 文件只许降 `maxLines`，相对 `origin/main` 抬天花板失败。

### 修复

- 平台可写 verify 终态 `refuted` / `inconclusive`（#537 / #550）：预算类 / conflict / rejected / no_progress 等不再落 `needs_human`；仅真需人时建 human blocker。Agent 不可提案 `inconclusive`；SARIF 仍只导出 `confirmed`。
- 专项镜像 provision 上传 500 / `UNEXPECTED_RESPONSE`（#548 / #551）：OpenSandbox `writeFiles` 对瞬态代理/上传失败有界重试；dispatcher 纳入 `isRetryableProvisionFailure`；Docker `deploy/opensandbox/config.toml` 默认 `[ingress] mode = "gateway"`。写库前清洗 NUL/控制字符，防止次生 `22P05`。
- provision 创建失败账本（#541 / #545）：观察到创建失败且从未绑 `sandbox_id` → `never_started` / `external_effect: false`，避免 RepairFeedback 误判需人工确认。
- RepairFeedback 未决效果语义（#542 / #546）：按 kind 聚合说明；全 settled 不再误报 `unknown_external_effect`；确认后重跑出口接到面板。
- 评审跟进（#553）：unknown provision 文案不再宣称「无外部后果 / 可放心重试」；provision 超时若见过 late sandbox handle（或 late destroy 失败）fail closed 留在 `unknown`，不得假 `never_started`。
- `waiting_human` 独立超时与 dangling human 投影收口（#536 部分 / #554）：默认 `DEEPSONAR_WAITING_HUMAN_TIMEOUT_SEC=1800`（`0` 关闭），超时 Job → `failed(human_timeout)` 并释放 Attempt/sandbox/lease/token；不改 Finding `verify_status`；只 expire 无处理入口的 dangling 节点。选项式提问 / `HUMAN_NOTIFY_URL` 未做。
- 任务工作台「总览」无法滚动（#539 / #543）：`TaskOverview` 与 `ReportPanel` 对齐 `h-full min-h-0 overflow-y-auto` 高度链。

### 部署 / 升级说明

- **须重建数据库**：schema v50 → **v51**（#550 verify 四终态）。先 `pnpm db:rebuild -- --plan`，再 `--apply`。Scheduler 启动不自动升级。部署后对 leftover `needs_human` 做一次 repair。
- OpenSandbox：Docker 部署确认 `[ingress] mode = "gateway"` 并重启服务；专项镜像（chrome-audit/fuzz/test、openharmony-test）回归 provision 上传。
- 重建官方 runtime 镜像 `deepsonar-base` / `audit` / `kali-minimal`（#547 CLI 指纹变更）；平台镜像打 `0.4.4` tag。
- 若现网 `.env` 未设 `DEEPSONAR_WAITING_HUMAN_TIMEOUT_SEC`，升级后默认 1800s。

## [0.4.3] - 2026-09-15

### 变更

- Hub 轮次预算默认改为 unlimited（#521）：未设置、`0` 或 `unlimited` 不再按轮次停（内部仍用 `0` 表示无限）；正整数才是可选 runaway 护栏，非法值不再静默换成 20。预算耗尽 reason 改为 `budget_exhausted:*`，与完成门、验证分类、`no_progress:*`、fact-first 常规终止可区分。Root 写入 `hub_rounds_used` / `hub_round_limit` / `blockers`，指标 `deepsonar_hub_budget_exhausted_total{limit=...}`。Settings PATCH 接受 `0` / `unlimited` / 1..10000。已有部署若显式写了 `DEEPSONAR_HUB_MAX_ROUNDS=20` 仍保持 20。

### 修复

- 收口 `waiting_evidence` 无进展与 Canvas-first 锁顺序（#516–#522 / #528）：
  - dispatcher / reaper / reconcile / cancel 写 `canvas_nodes` 改为 Canvas-first；ingest 对 `40P01` / `55P03` 有界重试（最多 3 次）。
  - `subject_revision` 别名不再把匹配的 supports 当 mismatch。
  - fact-first `conflict` / `rejected` 直接 `needs_human`，不再停在 `waiting_evidence`。
  - 门禁指纹 `gateFingerprint(result + sorted missing)`；证据签名变化且指纹变化才唤醒 Hub；`maxNoProgressRounds` 默认 2（`0` 关闭）。同指纹被 Hub 消费后 settle，避免画布停在 `waiting_evidence`。
  - `hub_reason` stall 地板 5400s；失败轮仍不占 `maxHubRounds`。
  - 空 `Error.message` 回落到 `name` / `code` / `exception`，失败可观测、可按针。
  - provision 自动重试分类补上 `SANDBOX_START_FAILED`、sidecar `did not become ready`、健康检查 30s 超时文案。
  - Gateway 认 Pi anthropic `x-api-key` / `anthropic-api-key`；物化 `anthropic-messages` 时写 `authHeader`。
- Report Job 终态失败后有界再派并收口 Root（#523）：自动再派预算为 1，不看 error 文本；预算耗尽后 Root 进入 `report_failed`（Web 投影为 failed）。人工 `POST /canvases/:id/report/retry` 接受该状态并重置自动重试计数；Hub 在 Root=`report_failed` 时不再空闲唤醒；迟到的旧 Job finalize 不再覆盖已换绑的新报告 Job。
- sidecar / `CONTAINER_START_FAILED` 自动重试预算改为按本 Job 已结算的 `provision_retry` 次数计，上限仍是 1（#524）。40P01 或人工 `rerun-current` 把下一轮变成 attempt 2 后，sidecar 仍可自动重试一次；非 provision 失败不占这笔预算。
- Pi + Anthropic Messages 流截断有界再入队新 Attempt（#525）：失败分类稳定为 `pi_stream_truncated`；沙箱已起来时走 `retryTruncatedExecution`（`running` + `started_at IS NOT NULL` → `pending`，新 Attempt、新 provision）。预算按已结算的 `pi_stream_truncated` 次数计，`MAX=1`。schema / 401 / `PI_EMPTY_MODEL_RESPONSE` / `aborted` 仍 fail closed；不复用同会话 CLI resume，不自动重放 `replay_policy=never` 的未知效果。
- lease Reaper 尊重心跳与语义事件（#529）：过期 lease 且 `heartbeat_at` 与最近 `events.created_at` 都早于 `lease_expires_at` 才 orphan。`emit_progress` 在 Job 仍 `running` 时同时刷新 `heartbeat_at` 和 `lease_expires_at`（TTL = `LEASE_TTL_SEC`），且不写 `jobs.status`。不改 `isAlive` 语义，不把 lease orphan 改成 stall failed。

### 部署 / 升级说明

- 无需重建数据库（仍为 schema v50）。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build。平台镜像仍打 `0.4.3` tag。
- Hub 轮次默认 unlimited。若现网 `.env` 已显式设置 `DEEPSONAR_HUB_MAX_ROUNDS`，升级后保持该值，不会被本版默认覆盖。

## [0.4.2] - 2026-09-13

### 新增

- 多 rig 支持（#505 后续，schema v50）：平台从"单一 broker URL"扩展为 rig 注册表 —— 默认 rig 仍是 `DEEPSONAR_DEVICE_BROKER_URL`（id `default`），其余由 `DEEPSONAR_DEVICE_RIGS`（`;` 分隔的 `id=http(s)://host:port|token`，非法条目整条丢弃并在管理面 `rig.invalid_entries` 暴露）声明。设备归属进新列 `devices.rig_id`（`CHECK` + 索引，定列只存标识；端点与入站凭据只来自平台配置，不进 evidence）。准入推送改为**按 rig 分组整集替换**：每个 rig 用自己的 token 推自己的集合（空集也显式推，否则下架/删除不生效），读回各自 broker 的 revision 后再 PUT，结果逐 rig 回报 `rig_pushes`（替代原 `rig_push`）——某个 rig 不可达不影响其它 rig，也不回滚平台侧写入。租约获取按需求里的 `rig_id`（缺省 `default`）选 broker，未配置的 rig 在授权阶段 fail closed，绝不回落其它 rig；`DeviceRequirement` / `DeviceRegistration` 相应新增可选 `rig_id`。Web 设备页显示 rig 列、登记时可选目标 rig、逐 rig 展示准入摘要与推送结果。

- 设备准入管理面板（#505 阶段 1 后续）：新增平台级 `/devices` 页面（`apps/web/src/pages/DevicesPage.tsx`）——展示 rig 准入摘要（未启用 / 未配置 / 不可达 / 已同步 四种状态如实呈现，不假装同步）、设备登记列表（key / transport / model / 状态 / 在途租约 / 更新时间）与设备租约列表，并支持登记、启用 / 转维护 / 下架、二次确认删除和强制释放租约。写操作仅 `admin` 可用（与后端 `ROUTE_SCOPES` 一致，只读角色只看列表），409 冲突按稳定错误码给补救提示（`DEVICE_HAS_ACTIVE_LEASE` → 先强制释放；`DEVICE_HAS_LEASE_HISTORY` → 改用下架，因为租约历史是 append-only 审计）。导航新增「设备」入口（scope `tasks:read`）。

## [0.4.1] - 2026-09-13

### 新增

- 设备接入支持 hdc（#504）：`packages/shared-types/src/device.ts` 增加 `IMPLEMENTED_DEVICE_TRANSPORTS`（`adb` / `hdc`）与 `isImplementedDeviceTransport()`，作为 broker 与调度器判断「已实现 / 未授权」的唯一事实来源（`serial` / `ssh` / `net` 仍在契约中保留，传入即 403 / 409 `device_not_authorized`）。broker 新增 hdc 枚举（`hdc list targets`，过滤 `[Empty]` / `Connect server failed` / `[Fail]` 等噪声，目标 key 必须是单 token）与独立端点配置（`DEVICE_BROKER_HDC_HOST` / `DEVICE_BROKER_HDC_PORT`（默认 8710）/ `DEVICE_BROKER_HDC_BIN`），租约绑定 transport 且不跨 transport 匹配，单路枚举失败只让该 transport 无设备。调度器按 `DEEPSONAR_DEVICE_TRANSPORTS`（默认仅 `adb`）逐 transport 开启，并校验 broker 返回的 transport 与冻结需求一致（不一致即退回租约并按 `device_not_available` 失败）。hdc 沙箱侧消费通用变量 `DEEPSONAR_DEVICE_ENDPOINT`（`hdc -s <endpoint>` / `hdc tconn <endpoint>`），原生变量映射待真机验证后另议。
- broker 新增平台准入（#505 阶段 1）：`PUT /rig/devices` 整集替换期望集合（revision 必须单调、同 revision 幂等重放、回退 409 `stale_revision`）、`GET /rig/devices` 返回生效集合与 `mode`，状态落 `DEVICE_BROKER_STATE_FILE` 供重启续用（缺失/损坏则空集合 fail closed）；默认 `trust platform`，显式设置 `DEVICE_BROKER_ALLOWED_KEYS` 时它作为硬上限（与平台集合取交集），从未 push 时沿用 #495 的 env 行为。平台侧管理面见下条。
- 平台侧设备准入与管理面（#505 阶段 1）：新增 7 个管理端点 —— `GET /devices`（登记列表 + 在途租约 + rig 准入状态）、`POST /devices`（登记/更新，`key` 为 broker 侧设备句柄，`UNIQUE(key)` 幂等 upsert）、`PATCH /devices/:id`（`enable` / `maintenance` / `revoke`）、`DELETE /devices/:id`、`GET /device-leases`、`POST /device-leases/:id/release`（人工抢回并同步 rig）、`GET /devices/:id/events`（append-only 时间线）。读操作 scope 为 `tasks:read`、写操作为 `admin`；项目主体只能管理本项目设备，`project_id` 为空的平台共享池仅平台主体可改。每次写操作后把期望集合**整集**推给 rig broker（先 `GET /rig/devices` 读回 revision 再 PUT；推送不参与事务，失败只作为 `rig_push` 上报，由操作者重试，不假装成功）。有在途租约时 `revoke` / `DELETE` 返回 409 `DEVICE_HAS_ACTIVE_LEASE`；有租约历史时 `DELETE` 返回 409 `DEVICE_HAS_LEASE_HISTORY`（租约历史是 append-only 审计且 `device_leases.device_id` 有外键，只能下架不能删除）。同时修正 `devices.broker_ref` 的语义：它是 broker 侧设备句柄（序列号），不是 rig 标识，因此删除 #509 中按 rig 分组的 `groupDesiredByRig` / `desiredForRig`（多 rig 需按 rig 配置 broker 端点，当前 `DEEPSONAR_DEVICE_BROKER_URL` 为单一 URL）。
- 设备管理面集成测试（#505）：`device-management.integration.test.ts` 在 scratch DB + 假 broker 上覆盖注册/重复登记、非法 transport 与项目（400）、跨项目与 scope 拒绝（403）、在途租约冲突（409）、租约列表与强制释放、维护态不进 rig 期望集合、事件链与删除规则。

### 修复

- 设备 Job 缺少 `allow_egress` 前置校验（#506）：此前授权链路（功能开关 + broker 配置、`transport`、`exclusive`、项目 opt-in）都不检查出网，而设备端点是沙箱**直连** rig（`restricted` 网络策略为 deny-by-default，只放行 Gateway 代理主机），于是「授权通过 → broker 发租约 → 沙箱内 `adb`/`hdc` 必然连不上」会晚失败，真机被白占到 TTL / Reaper 兜底，且错误不是两个稳定码之一。现按 fail closed 处理：新增 `assertDeviceEgressAllowed()`，在**建 Job（冻结画布设备需求）**与**申请租约（校验冻结快照）**两处生效，返回 409 `device_not_authorized`（不进重试链）；冻结策略缺失视为不允许。`docs/DEVICE_ACCESS.md` §3.3 同步标注「固定目标 sidecar 转发」与「租约 token 保护数据面」尚未落地，避免把设计目标当成 as-built。

## [0.4.0] - 2026-09-13

### 新增

- 真实设备接入 Phase 1（#494 / #495）：沙箱不直连物理设备，新增 device broker（独立服务，跑在可抛弃的 device rig 上）把物理设备暴露为可租借网络端点。Scheduler 在 provision 前申请**设备租约**（绑 Attempt、短期 token、TTL 过期可回收），把端点与 `ANDROID_ADB_SERVER_ADDRESS` / `ANDROID_ADB_SERVER_PORT` / `ANDROID_SERIAL` 注入沙箱，沙箱内 `adb devices` / `adb shell` 免改脚本可用。新增 `devices` / `device_leases` / `device_events` 三表与「一设备同刻最多一个未结束租约」的部分唯一索引（schema v49）；项目级 opt-in（`PATCH /projects/:id/settings` 的 `device_access_enabled`）+ 任务级 `device` 需求冻结进 Job 快照（按角色命中才占设备，Hub/report/verify 不占）；稳定错误码 `device_not_available`（可重试）/ `device_not_authorized`（不可重试）。设计见 `docs/DEVICE_ACCESS.md`。
- OpenAPI 覆盖补齐（#492）：`GET /openapi.json` 从 150 个 operation 补到 184 个，新增平台导入导出整族、Finding 评论/关联、任务归档/硬删除/活动 Job 批量取消、画布收敛控制、用户管理、`POST /runtime-images/registry/apply`、`POST /auth/ws-ticket`；并加上「已注册路由 ⊆ OpenAPI ∪ 显式内部清单」与「operation 的 `x-deepsonar-scope` 必须等于强制 scope」两条断言，防止再次漂移。`GET /schema.md` 在仓库契约不可用时回退为运行时端点摘要，不再返回 404 占位。

### 变更

- Credential 连接测试改判推理路径（#491）：`POST /credentials/:id/test` 先按 vendor 口径做最小推理调用（`POST /v1/chat/completions`，Anthropic 为 `POST /v1/messages`，`max_tokens=8`），`2xx` 与 `400` 视为账号可用，只有推理路径 `401/403` 才是认证失败；模型目录路径的 `401/403/404/405` 记为 `unknown` 并单独文案。`/readiness` 的 `CREDENTIAL_TEST_FAILED` 只在权威 category 下判 error，探测路径限制降级为 warning，不再把可用的第三方中转判成不可用。响应新增 `probe_path` 标明结论来源。
- 补齐若干端点的强制 scope（#492）：`GET /canvases/:id/convergence` 为 `tasks:read`，`pause` / `resume` / `stop-after-gate` / `drain-priority` / `run-hub-now` 为 `jobs:control`（此前未登记，非 GET 落到默认 `admin`，operator 会话在 Web UI 上会 403）；`POST /auth/logout` 登记为 `projects:read`（此前落到默认 `admin`，operator/viewer 无法注销）；`/metrics` 与 `/auth/me` 的文档 scope 对齐为任意已认证主体。

### 修复

- 统一输入校验与错误契约（#490）：非法 `limit` / `period` / `project_id` / `canvas_id` 一律返回 `400`（`invalid_payload` / `INVALID_ID` / `USAGE_PERIOD_INVALID`），不再静默按缺省范围返回另一个结果集；共享资产端点改用 `invalid_payload` 信封，不再回显原始 Zod issue 与 `x-asset-labels` 解析原文；终止 Job 的 cancel/priority 与归档任务的 retry/resume 补稳定 `error_code`（`JOB_NOT_CANCELLABLE` / `PRIORITY_FIXED` / `TASK_ARCHIVED`）。
- 管理端点不再把非 UUID 路径/查询参数交给 Postgres（#489）：`GET|PATCH /projects/:id`、`/credentials/:id`、`/skill-sources/:id`、`/runtime-images/:id` 等返回 `400` 与稳定 `error_code`，不回显 `22P02` 等数据库细节。
- 文档与实现对齐（#492）：`skills/deepsonar-management/references/api.md` 增加「OpenAPI 覆盖边界」与收敛控制条目，修正错误契约描述与若干表格渲染。

### 部署 / 升级说明

- **需要重建数据库**：schema v48 → v49（新增 `devices` / `device_leases` / `device_events`）。用 `pnpm db:rebuild -- --plan` / `--apply` 备份后按列交集回填；非空库版本或结构不符时 Scheduler fail closed，没有增量 ALTER 链。
- 设备接入**默认关闭**：未配置 `DEEPSONAR_DEVICE_*` 时设备需求 fail closed（`device_not_authorized`），既有项目与任务行为不变。启用需在 device rig 上部署 broker（`deploy/docker-compose.device-broker.yml` + `deploy/Dockerfile.device-broker`），配置 `DEEPSONAR_DEVICE_ENABLED` / `DEEPSONAR_DEVICE_BROKER_URL` / `DEEPSONAR_DEVICE_BROKER_TOKEN` / `DEEPSONAR_DEVICE_LEASE_SECRET`，并为项目打开 `device_access_enabled`；见 `.env.example` 与 `docs/DEVICE_ACCESS.md`。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build。平台镜像仍打 `0.4.0` tag。

## [0.3.3] - 2026-09-12

### 新增

- 项目报告页 Phase 1：统一交付物投影（#484 / #486）。从按任务默认展开的折叠列表改为交付物优先：任务总报告与 Finding 独立报告统一为 `ReportDeliverable`，状态映射为可阅读 / 生成中 / 失败 / 尚未生成 / 已过时；默认排序为失败 → 尚未生成 → 生成中 → 新近可阅读 → 已过时；任务仅作折叠上下文。不改报告实体、版本、下载接口和后端状态机。

### 变更

- 控制台品牌标与 favicon 改为紧凑鲸形剪影加高能声呐脉冲路径，并与蓝紫 / 白色视觉系统对齐（#487）。

### 修复

- RoleConfig 路径参数在进 SQL 前校验 UUID：`PUT /role-configs/global/:roleId` 等不再把 `explore` 这类角色名交给 Postgres；返回 `400` 与稳定 `error_code`（`INVALID_ROLE_ID` / `INVALID_ROLE_CONFIG_ID` / `INVALID_ID`），不回显数据库错误（#478 / #480）。
- 管理 API 全局将 `ZodError` 与 Fastify `FST_ERR_VALIDATION` 映射为 `400`：`error_code=invalid_payload`，人类可读 `error`，可选 `issues` 只含字段 `path` 与稳定 `code`；不回显堆栈、正则或枚举全集。已单独 catch 成 400 的路由保持原 `error_code`（#477 / #481）。
- Pi 真实 Job 冻结已认证 `models.json` 路由到 `pi_provider`，adapter 传 `--provider <route> --model <id>`，避免 `grok-4.6` 这类裸 id 在 Pi 内置多 provider 目录中歧义后 provision 才失败。无法唯一确定时在快照解析 / claim 启动以 `PI_MODEL_UNAVAILABLE` 失败，不进入沙箱 provision（#479 / #483）。
- Pi `message_end` 在 `stopReason` 为 `error` / `aborted` 时保留上游 `errorMessage`（及同级回退字段），写入脱敏后的 Job 失败短尾与 `agent_settled.errorDetail`，不再只显示 `Pi message ended: error`（#482 / #485）。

### 部署 / 升级说明

- 无需重建数据库（仍为 schema v48）。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build。上一份 catalog 已有该 digest 时复用 version 行且不打新的运行时 version tag；若 src-cache digest 从未入册，仍发布 version tag 并由 inspect 补记，平台镜像仍打 `0.3.3` tag。

## [0.3.2] - 2026-09-12

### 变更

- 将 v0.3.1 亮色主题 id/名称从 `open-kritt` 更名为内部语义 `coral` / `珊瑚纸台`（#470 / #473）。读取旧 `localStorage` 值会迁移为 `coral`，之后只写入新 id；视觉 token 不变。

### 修复

- Pi 真实 Job 不再把 `deepsonar/<model>` 原样传给 `--model`：快照冻结 CLI 目录 id，adapter 映射已冻结的 provider 前缀；目录中不存在的模型在创建/解析快照时以 `PI_MODEL_UNAVAILABLE` 失败，而不是 Agent CLI 启动后才退出（#468 / #469）。
- 亮色主题把表格、筛选、列表选中/hover/focus、抽屉和命令面板迁到独立语义 token（`surface-selected` / `surface-hover` / `surface-control` 等），Finding / Job 选中行不再复用近黑背景（#471 / #474）。
- 亮色主题为加载骨架、空状态、移动端壳层、选择器/模块选择、角色与凭据配置、intent launch 与 task handoff 补齐 `surface-control` / `surface-hover` / `surface-selected` / `surface-disabled` 等语义 token，不再复用近黑十六进制表面（#472 / #475）。

### 部署 / 升级说明

- 无需重建数据库（仍为 schema v48）。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build。上一份 catalog 已有该 digest 时复用 version 行且不打新的运行时 version tag；若 src-cache digest 从未入册，仍发布 version tag 并由 inspect 补记，平台镜像仍打 `0.3.2` tag。

## [0.3.1] - 2026-09-12

### 新增

- AI-native 可信执行内核第一阶段：模型通过 Plan、Capability Pack、Artifact、Fact、Finding、Verify、Research 与 Report 组合工作，Scheduler 继续独占沙箱、权限、预算、幂等和副作用。
- 模型主导执行协议 Phase 1（#443 / #458）：`packages/shared-types` 增加版本化 `Plan` / `PlanTask` / `CompletionPolicy` / `PlanResult`。Job 控制 API 新增 `submit_plan` / `submit_plan_result`（`continue|complete|blocked|needs_human`），经既有 capability token 与事件事务落库。Scheduler 在 `jobs.payload_json.plan_protocol` 审计计划原文、裁剪结果、执行结果和终止原因。Hub 行为不变；每个 Intent 适配为一个 PlanTask。本阶段不派发 Worker，也不改收敛门。
- Artifact 成为内部写入真相（#444 / #455 Phase 1）：新增版本化 `artifacts` / `artifact_claims` / `artifact_evidence` / `artifact_relations`（schema v47）；`emit_fact` 接受可选通用 Artifact 输入；`emit_finding` 先落 Artifact，再投影 `findings` 作为缓存。Verify / Report / SARIF 仍走既有 Finding 路径。
- 质量指标与 Hub 回放基线（#445 / #456 Phase 1）：只读 `GET /dashboard/quality`、`GET /projects/:id/quality`、`GET /canvases/:id/quality` 从 Job / Finding / Verify / Usage Ledger 派生确认率、误报率、Verify 分歧率、人工介入率与单 Finding 成本；`GET …/quality/replay` 固定 `hub_replay` schema_version=1。项目级 token 必须匹配路径 `:id`，跨项目读 quality/replay 返回 `PROJECT_MISMATCH`。不改变 Hub 决策，不写入经验。
- RepairFeedback 协议脚手架（#446 / #453 Phase 1）：`packages/shared-types` 增加版本化 `RepairFeedback`（`model_correctable` / `transient_retryable` / `unknown_external_effect` / `permanent_failure`）。Control API 对 schema 截断/校验与 256 KiB 语义 payload 超限返回字段级 `repair`（expected / observed_shape / remaining_budget / next_action），不再只回 `Platform operation was rejected`。Handler `details` 只保留白名单字段，且不得覆盖 `error` / `error_code` / `retryable` / `repair`。
- Capability Pack 第一刀（#447 / #459）：`deepsonar.capability-pack/v1` Manifest、Job 级 list/search/describe/validate/preview，以及 RoleConfig 快照冻结 selector/digest。发现失败复用 #453 版本化 `RepairFeedback`，不另建 envelope。
- 语义去重与相对优先级与漏洞确认分离（#448 / #460）：报告前有界批次聚类、canonical anchor 增量比较、canonical 集合 `priority_score`；写入 `finding_research*`（schema v48），不改 `verify_status` / severity / 报告门禁。失败显式记 run 并保留候选。只读 `GET /canvases/:id/finding-research`，列表/详情分列展示验证、严重度、重复关系与研究优先级。
- 任务工作台默认决策总览（#449 / #451 / #454 / #457）：任务详情从默认过程画布改为统一工作台壳层，六个一级视图（总览、研究地图、事实证据、任务发现、任务运行、报告），首次打开默认「总览」。Header 展示执行 / 认知 / 交付状态线；总览从前端投影结论、证据缺口、待决事项与下一步 Action。Job / Finding 错误串投影为只读 `RepairFeedback` 四类；过程画布保留为高级审计入口。
- 新增可持久化的 `open-kritt` 亮色主题（#450 / #452）：暖白画布 + 珊瑚橙强调色，写入 `localStorage`；沿用现有主题选择器与 CSS token，不改其他主题。Finding / Job 严重性与运行状态继续用独立语义色。

### 修复

- Capability Pack 发现以上界为 Job 冻结 selector + content hash；源目录在 Job 创建后变更不能扩大或改写可见集合。过长 selector 不再写入 `RepairFeedback.path`（#447 / #462）。
- Finding research 的 emit/report 挂钩用 savepoint 隔离持久化失败：研究 SQL 或失败账本写入出错只回滚 savepoint，外层 Finding / 报告事务继续提交（#448）。
- timeout / orphan 在没有效果账本、或账本仍有 `unknown` / `effect_pending` 时不再标成可安全重试：工作台投影为 `unknown_effect`，须确认；仅显式 `replay_safe: true` 且无未决效果才允许 `retry_same_session`（#461）。
- Worker 派发 claim 改为单事务选节点 + 预留 `worker_sandbox_leases` 占位，并写入 `last_dispatch_at`；并发 provision 不能超过节点 `max_sandboxes`。远端 create 失败释放占位，成功则把占位改成真实 sandbox id。去掉 claim 失败后再 `pickRoundRobinWorker` 且不记账的 fallback（#434 / #442）。
- Worker 沙箱租约在正常 destroy 时也会释放（#431 / #440）：`OpenSandboxRunner.destroyResource` 命中 sessions 缓存后仍调用 `client.destroy`；worker-plane `destroy` 在 `finally` 里释放租约。reaper / 启动 reconcile 按终态或缺失 Job 回收 `worker_sandbox_leases`，重启即可清掉已泄漏的容量占用。
- 项目导出在活动 Job 下不再撕裂快照（#436 / #439）：数据收集走 `REPEATABLE READ` 只读事务；`project_full` 拒绝 `allow_active_jobs`，仅证据归档 / 自定义事件模块可显式允许；`credentials.mode=excluded` 不再把凭据身份写入 role-configs；events 达上限时标记 `counts.events_truncated` 与 manifest warning；导入对缺少 Job 的 Finding 记 warning。
- 自定义项目导出模块校验：未知 / 原型链 selector（`constructor`/`toString` 等）返回 400 并列明 `rejected`，不再静默丢弃或 500；`reports`/`artifacts` 从未实现收集，已从导出契约移除（#435 / #438）。
- Release 指纹未变但 `src-<fingerprint>` digest 尚未写入上一份 catalog 时，不再 fail closed：先发布 version tag，再对已发布通道做真实 inspect 补记 catalog 行。

### 安全

- Worker 注册/心跳不再允许 bootstrap token 静默改写 endpoint 或抢占已有 `node_id`（含保留的 `local`）：远程注册拒绝保留 id 与同名接管，须管理员 `DELETE /workers/:id` 后才能 reclaim；远程 endpoint 拒绝 loopback / link-local / `169.254.0.0/16` / 不可路由地址，并可选用 CIDR/hostname allowlist；注册与拒绝的心跳写入审计并按 IP 限流；心跳不能改 kind/所有权。本地 seed 在 kind/endpoint 被改写后轮换 node token，劫持无法跨 Scheduler 重启存活（#433 / #441）。
- OpenSandbox 仅在 Kubernetes create 请求 `extensions["bootstrap.execd.isolation"]=enable`（#427 / #432 / #437）：Docker 不带该 extension，避免主沙箱容器被授予 `CAP_SYS_ADMIN` 与 unconfined seccomp/apparmor；K8s/Kata 仍需 execd uid gate 才能写 `/etc/hosts`。SDK client 不再强制覆盖该字段。相对 v0.2.11「始终带 isolation」收紧。

### 变更

- 回写 as-built 架构与 Agent 指南（#463）：`DESIGN.md` / `docs/ARCHITECTURE.md` / `AGENTS.md` 对齐 Plan、Artifact、质量指标、RepairFeedback、Capability Pack 与任务工作台；长期插件化方向见 `docs/AI_NATIVE_TRUSTED_KERNEL.md`（#446）。

### 部署 / 升级说明

- **须重建数据库**：schema v46 → v48。v47 新增 `artifacts` / `artifact_claims` / `artifact_evidence` / `artifact_relations` 与 `findings.artifact_id`；v48 新增 `finding_research_runs` / `finding_dedupe_clusters` / `finding_research`。先 `pnpm db:rebuild -- --plan`，再 `--apply`。Scheduler 启动不自动升级。
- Plan / Capability Pack / 质量指标 / RepairFeedback 均为 Phase 1：不改 Hub 收敛门，也不自动派发新 Worker。
- 任务工作台 timeout/orphan 默认须确认后再重试；无效果账本时不再给出无条件 `retry_same_session`。
- 相对 v0.2.11：Docker 路径不再请求 execd isolation；仅 Kubernetes/Kata 需要该 extension。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build。上一份 catalog 已有该 digest 时复用 version 行且不打新的运行时 version tag；若 src-cache digest 从未入册，仍发布 version tag 并由 inspect 补记，平台镜像仍打 `0.3.1` tag。

## [0.2.11] - 2026-09-11

### 新增

- 沙箱执行面节点化 P0（#415 / #416）：Scheduler 以 Postgres `worker_nodes` 为注册表（无 etcd），worker 持 bootstrap token 注册并心跳；派发按轮询 + 每节点 `max_sandboxes`。单机 compose 仍种子 `local` worker（`OPEN_SANDBOX_DOMAIN`）。沙箱流量继续走 `OPEN_SANDBOX_USE_SERVER_PROXY`。新增 `deploy/docker-compose.worker.yml` 与 `./deploy/deploy.sh up worker-join --control-plane …`。
- 项目导出支持自定义模块（#411 / #412）：可按模块组合导出；`ACTIVE_JOBS` 门槛收紧到真正需要一致性的路径（`project_full` / 含 events 的自定义），findings/tasks 等允许在活动 Job 下导出。

### 修复

- OpenSandbox server 在 Podman 下缺少 `/.dockerenv` 时，egress sidecar 探针不再误用 `127.0.0.1`：容器探测同时认 `/run/.containerenv`，compose 为官方 server 挂入 `/.dockerenv` 标记，使 `[docker].host_ip` 生效（#422）。
- Scheduler 内存缓存的 gateway sidecar `containerId` 在容器重建后会按名称重新发现并走原有 reuse/replace 判定，不再因 `no such object` 让后续 Job provision 全部失败（#426 / #429）。
- OpenSandbox 创建沙箱时始终带 `extensions["bootstrap.execd.isolation"]=enable`（#427）：execd 指定 uid/gid（含 Kubernetes Gateway `/etc/hosts` 注入）才能通过 bwrap gate；不再依赖 Job 快照或新的平台开关。
- Release 指纹未变时复用上一版 catalog 记录，不再拿 `src-*` 缓存 digest 去对已发布 index digest（build-push+provenance 的 index 与 imagetools 选出的干净 index 不同）。
- Windows Docker Desktop 上 OpenSandbox real Job 的 Gateway hostname 改为引擎 `docker exec -u 0` 写入沙箱 `/etc/hosts`（#423 / #424）：不再依赖 execd/bwrap 改 Docker 注入的 hosts 文件；Kubernetes/Kata 仍走 execd uid=0。失败文案固定带 `method`/`exit`/`uid`/`gid`，guest USER 不变。

### 变更

- 拆开平台版本与 Agent 运行时镜像版本（#417 / #418）：GitHub Release / `DEEPSONAR_IMAGE_TAG` / scheduler·web·admission 仍跟 `vX.Y.Z`；运行时产品只在指纹输入变化时升版本。指纹未变不新增 catalog version 行，也不对 ACR/GHCR/Docker Hub 打新的平台 version tag，继续指向已有不可变 digest。
- 平台清单声明 `min_runtime_image`（全局下限 + 可选 per-key）。选中的官方 trusted 版本低于下限时，预检 / 建任务 / Job 冻结前 fail closed，稳定错误码 `RUNTIME_IMAGE_BELOW_PLATFORM_MIN`；已冻结 Job 快照不改写。
- `deploy` 的平台镜像仍拉 `*:$IMAGE_TAG`（来自 catalog `platform_version`）；运行时镜像按 catalog 真实 version/digest 拉取，不再假设平台 `0.2.10` 等于 `kali:0.2.10`。
- 任务工作台「创建」改为本地日历日 `YYYY-MM-DD`，不再显示「N 分钟/天前」；完整时刻仍在 tooltip（#419 / #421）。
- 统一 OpenSandbox 宿主端点缺省为 `127.0.0.1:18081`（#413 / #414），与标准部署宿主端口一致；同步 `.env.example`、compose 映射与相关测试。

### 部署 / 升级说明

- **须重建数据库**：schema v45 → v46。v46 新增 `worker_nodes` 与 `worker_sandbox_leases`。先 `pnpm db:rebuild -- --plan`，再 `--apply`。Scheduler 启动不自动升级。
- 仍跑 `v0.2.10` 的调度器在 Windows Docker Desktop、Podman egress sidecar、gateway sidecar 重建后、以及 execd uid gate 上会继续踩上述 provision 失败。升级调度器 / web / image-admission 镜像后才会生效。
- OpenSandbox 宿主直连缺省端口从 `8080` 改为 `18081`。已有 `deploy/.env` 若仍写旧端口，需与 compose 映射一并改掉。
- 单机 `up real` 仍种子 `local` worker；远程执行面用 `./deploy/deploy.sh up worker-join --control-plane …`。心跳超时只停止新派发，不自动开新 attempt。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build，运行时 catalog 可复用已有不可变 digest，平台镜像仍打 `0.2.11` tag。

## [0.2.10] - 2026-09-07

### 新增

- 报告多级只读视图（#408 / #409）：任务工作台「报告」页签改为任务级聚合——上方任务总报告（可切换版本），下方本任务各已确认 Finding 的最新独立报告；新增 `GET /projects/:id/reports`（可选 `canvas_id`，`reports:read` 范围）按任务编组全部任务报告版本与各 Finding 独立报告，项目页 `/projects/:id/reports` 按任务分组展开。只补只读展示与导航，不改双轨生成、幂等版本化或 SARIF/Markdown 下载语义。

## [0.2.9] - 2026-09-06

### 新增

- Runtime image readiness 与拉取任务持久化：Hub 目录/`list_available_runtime_images` 返回 `readiness`（ready/preparing/unavailable/error）且不泄露 OCI/digest；`GET /runtime-images/registry` 附 `image_status`，`GET /runtime-images/registry/pull-status` 返回可关联 image_key 的结构化阶段。拉取任务落 `runtime_image_pull_tasks`（schema v44）；Scheduler 重启把 in-flight 标为 `interrupted`（`scheduler_restarted`），不自动 resume。Hub 提交未就绪镜像返回可重试 `runtime_image_not_ready` 且不创建 Job；管理 API 映射为 409 并可轮询 pull-status（#398）。
- `GET /dashboard/ops` 提供态势 P1/P2 服务端运营指标：Finding 分布与高风险未闭环、项目/任务覆盖、近 7 日成功率/耗时/角色对比、并发水位与失败原因；snapshot=current、throughput=history（#400 / #242 数据契约）。
- 读 API 标明查询平面：`current` / `history` / `live`；live 不是审计源。Job 详情与事件分页返回 `query_plane` 与导入 `provenance`（#400）。
- Finding 处置矩阵：`confirmed_vuln` 必须 `verify_status=confirmed`；高风险未闭环不含已确认漏洞（#400）。
- 取消/超时/孤儿后的迟到语义事件仍用 `job_not_running`，并附归属 `details`；`events.attempt_id` 记录摄入锁时的 Attempt（schema v45）（#400）。
- 导入 Job 默认 historical/readonly；导入时活动归档为 cancelled 的 Job 续跑返回 `409 JOB_IMPORTED_READONLY`（#400）。

### 变更

- Finding 确认改为 Fact-first 硬门：只认图上结构化 Fact（`finding_id` / `subject_revision` / ownership / `expected` / `actual` / `outcome`）。门禁通过则直接确认，或由只消费 Fact 的 `verify_finding` 提交收口提案；不再二次复核源码、原始制品或 maker 结论。不足、失败、冲突或版本不匹配保持未确认并回弹 Hub；审计记录所用 Fact 与门禁结果（#399）。
- 保留 Fact 证据信任态 `verification_status`，与 Finding `verify_status` 分界；报告数值门禁只认 verified Fact（#391 / #387）。
- 明确过程流三职责并收口补读（#388 / #359）：`events` 仍是语义账本，evidence NDJSON/manifest 是过程证据，`stream-bus` 只作非权威投递。HTTP/WS 补读只认本机 `BLOB_DIR`；未落盘标 `unpersisted`，本副本看不到文件标 `visibility=unavailable`。不从过程流重放控制副作用，不承诺零丢失。
- 收敛通用配置面（#386 / #359）：删除无决策作用的 Finding 协议模式 `agent_choice`（并入 `hybrid`）、`rules.finding_protocol` 双写，以及 RoleConfig `runtime_knobs` 的 snake_case 别名。三层协议合并、`runtime_knobs` 四层、`image_strategy` 与 `pin_policy` 保留；Job 仍只认冻结快照。启动/导入物理改写历史别名，新写入拒绝。
- DSH YAML 解析与 Gateway 运行时投影迁到 `@deepsonar/runtime-sandbox` adapter；Scheduler 管理面调用该 API 校验/冻结，executor 只经 `adapter.projectRuntime`。通用状态机不再持有 DSH wire schema（#390 / #359）。

### 修复

- 明确 DSH/Pi「解码」为三类契约（请求兼容投影 / 运行事件解码 / Session 归档与查看器），修正 DESIGN 误把 #320 当作完整解码的引用。DSH 未知 JSON-RPC 帧改为可诊断的 `unknown_runtime`，并解码独立 `tool/call` / `tool/result`；钉死 Pi `0.84.4` / DSH `0.1.1-rc.2` 脱敏夹具覆盖文本、工具、错误、usage、Session 身份与损坏帧。普通输出或伪造工具调用仍不变成控制语义事件（#389 / #359）。

### 安全

- 收紧 Token 提权与项目 / Transfer / 镜像治理：新 Token 的 scopes 必须是调用者有效 scopes 的子集，非 admin 不能授予 `admin`；项目 actor 只能管理本项目且不超过自身权限的 Token。`POST /jobs` 跨项目返回稳定 `PROJECT_MISMATCH` 且不建 Job。平台镜像治理（registry sync/apply/pull、digest、rescan 等）与平台 Transfer 对项目 actor 一律 `PROJECT_SCOPE_FORBIDDEN`；项目 Transfer 不能 `create_new` / `merge_platform`（#403）。

### 部署 / 升级说明

- **须重建数据库**：schema v43 → v45。v44 新增 `runtime_image_pull_tasks`；v45 为 `events.attempt_id`。先 `pnpm db:rebuild -- --plan`，再 `--apply`。Scheduler 启动不自动升级。
- Finding 确认已改为 Fact-first：旧的二次盲复核 / maker 结论路径不再存在。已有未确认 Finding 需按图上结构化 Fact 重新收口。
- Token / 项目边界收紧后，原先能创建全局或跨项目 Token、跨项目建 Job、或用项目 Token 做平台镜像治理 / 平台 Transfer 的调用会失败。
- 本版本未改官方 Agent Dockerfile；Release 若指纹未变会走 `src-<fingerprint>` 跳过 docker build，digest 可复用 v0.2.8。

## [0.2.8] - 2026-09-06

### 新增

- Hub 可按任务动态选择 Worker 运行镜像：intent 可选 `runtime_image_key`，只接受本轮 `list_available_runtime_images` 返回的市场 key；非法/未启用/CLI 不兼容使整次决策以 `invalid_runtime_image` 拒绝。省略时按角色缺省解析（#357）。
- Verify 盲验 Phase 1：`verify_finding` 只冻结主体 / location / `artifact_refs`，不下发 maker 的 title/summary/severity；Verify 先独立推导再逐项 DIFF，仅 exact match 可 confirm（#371）。
- Fact/Finding 可选 `quantities: [{value, unit, basis, ref?}]`（最多 20）。报告阶段机械核对已确认 Finding 与 verified/confirmed Fact 的值+口径（#368）。

### 变更

- Schema 升至 v43。v42 删除 Plane 列与 `credentials.kind=plane`；v43 删除 `findings.suggest_verify`。已有库须先 `pnpm db:rebuild -- --plan`，再 `--apply`。
- inherit_global 项目 RoleConfig 不再保留被忽略的行上 `model` / `runtime_image_key`。启动、切换策略、写入、导入导出与批量绑定会物理清空这些字段；批量绑定 impact 去掉 leftover 警告字段（#359 / #233 / #146）。
- 删除 Finding 兼容旋钮 `suggest_verify`。控制契约、落库、导入导出与工具说明不再接受该字段；是否派生 Verify 只认冻结规则（#359）。
- 删除过时 Plane 集成与假身份：`plane_project_id` / `plane_issue_id` / `projects.canvas_id` 回退、`CONTROL_MCP_SERVER` 与 `plane-client` 包一并删除（#359 / #363）。
- 删除控制 MCP 残留通道：adapter 不再声明 `controlMcp`；CLI 流中的伪造 `mcp__deepsonar-control__*` 只告警，不再默认映射为语义事件；冒烟入口改为 `ci:smoke:control-api`。缺少冻结 Finding 协议的画布 fail closed，不再现场回退当前全局/项目配置（#359）。
- 删除无决策作用的兼容别名：`false_positive` 不再作为 Verify verdict 输入（只认 `confirmed|rework|needs_human`）；Credential 写入拒绝 leftover `allowed_model_ids`；Job/WS 实时流信封只保留 `items`；公共 `POST /jobs` 不再把 `audit_module` 映射为 `audit`。历史 Finding `verify_status=false_positive` 与导入投影仍可读（#359）。
- 继续删除 leftover 第二真相：官方 audit 镜像不再回退 `DOCKER_IMAGE_AUDIT`；`BLOB_STORE` 只认 `fs|s3`；删除空 `docker-compose.online.yml`、空洞 verify/publish 转发函数，以及前端 `deepsonar_token` 静默迁移（#359）。
- 导入 RoleConfig 不再静默写入 leftover `agent_cli`（缺省仍 `claude-code`，`codex`/`open-code`/未知 fail closed）；前端凭据保存不再静默剥离 leftover `allowed_model_ids`（#359）。
- 规则 JSON 物理清扫已删除的 `autoVerifySeverities` / `hubWaitSeverities` / leftover CLI 并发键；PATCH 拒绝这些别名，`asCliLimits` 只忽略 leftover 键而不整表作废；路由 registrar 不再转发领域 schema（#359）。
- 删除 leftover 本机 Docker inspect 调度闸门：建 Job / Hub / Verify / Report / resume 不再因 Scheduler 本机缺层拒绝；readiness 不再报 `RUNTIME_IMAGE_NOT_LOCAL`。OpenSandbox 仍按冻结 digest 拉取并在 provision 后重验（#359 / #286）。
- 官方镜像不再安装 leftover `@openai/codex` / `opencode-ai`。新 Job 只认 `claude-code` / `pi` / `dsh`；历史 leftover Session 归档仍只读解析，路径守卫保留 `/.codex/` `/.opencode/`（#359 / #318）。
- leftover Job 身份别名不再映射为当前类型：`audit_module` 不再当作 `audit`，`hub` 不再当作 `hub_reason`。事件摄入 fail closed；测试夹具改用当前类型。`verify` 仍是 runtime-image smoke 通道（#359）。
- leftover Codex/OpenCode Session 解析函数迁出热路径；`*.poc.ts` 迁出生产 `src/`；verify/report 转发层删除，`core.ts` 只做组装（#359 / #366 / #369）。

### 修复

- Hub 选图后 resume / rerun 保留 Job 已冻结的 runtime image；CLI 不兼容改为 `invalid_runtime_image`，不再 500（#360）。
- 报告数值保真门禁不再因 Agent 改写口径或未确认 Fact 误炸：只核对 verified/confirmed Fact 与 confirmed Finding；覆盖足够的 Agent 稿数值失败时回退确定性模板，并明确要求报告原样保留 value/unit/basis（#374）。

### 部署 / 升级说明

- **须重建数据库**：schema v40 → v43。先 `pnpm db:rebuild -- --plan`，再 `--apply`。Scheduler 启动不自动升级。
- 凭据 `kind=plane` 已从基线删除；旧库重建时该行不会回填。
- 官方 Agent 镜像指纹变化（去掉 leftover Codex/OpenCode 安装），Release 会重建 base / kali-minimal 及依赖 base digest 的专项镜像。Scheduler 镜像因删除 `plane-client` 也会重建。
- Chrome Fuzz Release 构建在托管 runner 上先释放磁盘并加 swap，降低 V8 编译把 runner 打挂后整次发布 skip 的风险（v0.2.7 因 amd64 构建中途失联未产出 GitHub Release）。
- 新 RoleConfig / 新 Job 的 `agent_cli` 只接受 `claude-code` / `pi` / `dsh`；导入 leftover CLI 不再静默改写。

## [0.2.7] - 2026-09-04

### 新增

- Pi 第三方扩展走注册制准入：RoleConfig `pi_extensions` 只接受已注册 id，Job 创建冻结后经 `--no-extensions` + `-e` 注入镜像预置路径。pilot 为 `pi-web-access`（预置 audit / kali-minimal，不进 base；无长期密钥下发，出网服从 `allow_egress`）（#351）。
- 控制台「新建项目」只创建空项目，不铸画布、不派 Hub（#343）。快捷启动仍可一次完成「新项目 + 第一项任务」。
- 项目启用多个运行时镜像时按 digest 入队去重、串行拉取，不再因 in-flight 准备 409（#342）。

### 变更

- Schema 升至 v40（`role_configs.pi_extensions_json`）。已有库须先 `pnpm db:rebuild -- --plan`，再 `--apply`。

### 修复

- 非 root 专项镜像 OpenSandbox provision 以 execd `uid=0` 写入 Gateway `/etc/hosts`，guest `USER deepsonar` 不变；失败改为 `GatewayHostsBindError`，不再报 `failed to bind deepsonar-gateway-proxy in sandbox hosts`（#346 / #355）。
- 本机镜像准备不再抢占 `admin_bulk`；通道切换与项目启用共用同一队列，已入队项不会丢失。失败 digest 不占用去重锁，Web 在 inspect 未就绪时继续轮询后自动启用。
- OpenSandbox Docker 宿主端口池钉在 `40000–49000`，避开 Windows Hyper-V / WinNAT 排除区（#349）。
- ClickHouse 专项镜像环境检查与鸿蒙一样校验从 Base 继承的 Claude Code（`claude --version`）；Audit 此前未检查 CLI，Test/Fuzz 只做 `command -v`。缺 CLI 时镜像构建失败（#353）。

### 部署 / 升级说明

- **须重建数据库**：schema v39 → v40。先 `pnpm db:rebuild -- --plan`，再 `--apply`。Scheduler 启动不自动升级。
- 本版本含 #346 Gateway hosts bind 修复；仍跑 `v0.2.6` 的真实 Job 会在写沙箱 `/etc/hosts` 时于 provision 失败。升级调度器镜像后才会生效。
- Windows Docker Desktop 部署请使用本版本钉死的 OpenSandbox `port_range`；自定义 `40000–60000` 会落回排除区。
- ClickHouse 专项镜像指纹变化，Release 会重建；audit / kali-minimal 若含 `pi-web-access` 预置也可能重建。未改内容的镜像仍走 `src-<fingerprint>` 跳过 docker build。

## [0.2.6] - 2026-09-02

### Fixes

- Hardened provider routing and runtime adapters, including nested RPC failures and session progress rendering.
- Stabilized Pi job completion, failure reporting, and usage-ledger cache-hit display.

## [0.2.5] - 2026-09-02

### Fixes

- Added the latest scheduler, provider, and runtime hardening changes from the 0.2.x maintenance cycle.

## [0.2.4] - 2026-09-02

### Fixes

- Added bounded OpenSandbox provisioning retries and Pi system-prompt/session handling fixes.

## [0.2.3] - 2026-09-02

### 新增

- **ClickHouse audit/test/fuzz 专项运行时**：三个官方 project-opt-in 镜像对标 Chrome 三件套。Audit 提供 git / CMake / Ninja / Clang-LLVM / binutils；Test 钉死官方 LTS `clickhouse-common-static` `v26.3.28.5`，HTTP 冒烟走 `127.0.0.1`；Fuzz 装同一官方二进制加 Clang-16 / libFuzzer / AFL++，不从源码编 ClickHouse。Test server 与 Fuzz `clickhouse-local` 共用沙箱预算内 config（关 watchdog/mlock/crash report/page cache，限制线程池与 8GiB 级默认 cache）。专项 CI 在 `--network none` 下把 hostname 钉成 `localhost`，避免 ClickHouse DNSResolver 解析容器 id 时卡在 Docker DNS。三套均要求 `allow_egress=true`，stall 下限与 Chrome 相同。

### 变更

- **Agent CLI 新配置收敛为三类（#318）**：新 RoleConfig / 新 Job 只接受 `claude-code`（默认）、`pi`、`dsh`。leftover `codex` / `open-code` 历史快照与 Session 归档只读可看，不自动改写；下次保存 leftover 配置拒绝并提示迁移。运行时注册表与新增 CLI 接入流程保留。

### 部署 / 升级说明

- 本版本无 schema 变更（仍为 v39）。
- 首次正式发布 ClickHouse 三套专项镜像；Release 成功后会把 digest 回写 `deploy/runtime-image-registry.json`。此前 bundled catalog 的 ClickHouse 条目为 `versions: []`。
- 新 RoleConfig / 新 Job 的 `agent_cli` 只接受 `claude-code` / `pi` / `dsh`；历史 leftover CLI 快照仍只读可看。

## [0.2.2] - 2026-09-01

### 修复

- task retry / 唤醒 Hub 时当前 RoleConfig / Credential 无法解析，稳定返回 `409 SNAPSHOT_STALE`，不再 500（#315）。
- 角色 `agent_cli` 更新时，绑定 LLM 凭据在 Provider 兼容矩阵通过后跟随最新配置；Job 解析以角色为准，凭据 `agent_cli` 仅为软提示（#316）。
- Provider `/models` 探测失败不再阻塞凭据或角色保存；catalog 软降级为空，仍可写 health（#317）。
- pi / dsh adapter 解析上游错误里嵌入的 JSON `message`，Job `last_error` 展示短原因（#320）。
- dsh 在平台 system prompt 前投影英文 coding-assistant opener，对齐 pi 风格 `input[0]`，减少兼容网关按 system 帧全部 401（#321）。
- 控制台侧栏版本号链接到官方 GitHub `releases/tag/vX.Y.Z`；脏 tag 回退 releases 首页；空版本不渲染链接（#327）。

### 变更

- 刷新治理 Agent CLI pin（#319）：Claude Code `2.1.231` → `2.1.252`，Pi Coding Agent `0.84.1` → `0.84.4`，DSH 完整 package closure `0.1.0-rc.7` → `0.1.1-rc.2`（npm `latest` 标签仍指向过期的 `0.0.1-rc.*`，不以该标签为准）。adapter、Base/Kali Dockerfile 与 runtime 清单同步更新 `dist.integrity`。
- OpenSandbox server 宿主端口默认改为 `18081`（`docker-compose.opensandbox.prod.yml` / `.env.example`）。调度器仍经 compose 网络 `opensandbox:8080` 访问，不受宿主端口影响。

### 部署 / 升级说明

- 本版本无 schema 变更。
- CLI pin 变更会重建官方 Agent 运行时镜像（Base / Kali 等）；Release 指纹变化后才会 docker build。
- 已用 `OPEN_SANDBOX_HOST_PORT=18080` 的部署可继续显式覆盖；新默认是 `18081`。

## [0.2.1] - 2026-09-01

### 新增

- 用量账本记录并展示 Gateway 缓存读/写 token（`cache_read_input_tokens` / `cache_creation_input_tokens`）。CURRENT PROJECT 增加「项目账本」`/projects/:id/usage`，任务工作台不再内嵌项目账本。全局 / 项目 / 任务账本可折叠，偏好按用户 + 页面记忆，默认展开。Schema 升至 v39。
- **provider-neutral 沙箱运行时（#162 / #307）**：`RuntimeHost` / `ensureHost` 成为调度器与沙箱之间的唯一执行边界，五类 CLI adapter（claude-code / codex / open-code / pi / dsh）不再引用任何 provider SDK 类型；real 默认 `SANDBOX_PROVIDER=opensandbox`，`createRealRunner()` 只构造 `OpenSandboxRunner`。**删除 `agentbox-sdk` 与 `AgentboxRunner`**：real 模式下其它 provider 值启动即失败，不再有默认双轨。
- **OpenSandbox Docker adapter（Phase 2）**：绑定 `@alibaba-group/opensandbox@0.1.11`，server / execd / egress 只认 `name@sha256` 不可变 digest pin（禁止 `latest`，SDK 版本与安装版本强校验）；provision 后重验运行时合同（/workspace、/bin/sh、tool-manifest 与 sha256）；硬限制（cpu / memory / pids / cap-drop-all / no-new-privileges）缺失或不安全值 fail closed；架构平台（amd64 / arm64）不匹配 fail closed。
- **受限网络经路径过滤 Gateway sidecar**：restricted 沙箱只放行 `deepsonar-gateway-proxy`（/gateway 与 /control/v1 固定路径转发，拒绝 CONNECT 与任意代理），sidecar 容器受 DeepSonar 标签管理（非受管容器拒绝接管）；sandbox `/etc/hosts` 注入 sidecar IPv4 / K8s ClusterIP；模型请求经 Model Gateway 转发，沙箱只持短期 Job capability token，Provider 长期密钥不进沙箱。
- **OpenSandbox server 探针**：real 模式 `GET /readiness` 与 Dispatcher claim 以鉴权 `list()` 探测 server，缺 `OPEN_SANDBOX_API_KEY` / 不可达 fail closed（不 claim）；`GET /health` 暴露 `opensandbox.level/ready`；错误消息对 API key 脱敏。
- **Kubernetes + Kata 后端（Phase 3）**：BatchSandbox + `RuntimeClass=kata-qemu` overlay（namespace / ResourceQuota / LimitRange / Gateway Service 无 selector，ClusterIP 写入沙箱 /etc/hosts）；共享资产走 labeled PVC + seeder（`kubectl cp`，不挂 docker.sock）；`OPEN_SANDBOX_KUBERNETES=1` 时省略 Docker 专有 `pids` 资源字段但仍要求冻结 pidsLimit。
- **共享资产卷防呆**：Docker provision 在 create 前 `inspectPreparedSharedAssetsVolume`，缺 labeled volume 或 Job 所有权不匹配 fail closed，避免引擎自动建空卷；guest `/proc/mounts` 重验只读挂载。
- **重启对账与回收**：按持久 sandboxId `ensureHost` 重连；Reaper desired-state cleanup 覆盖任意 real provider；超时 / 孤儿回收 capability token、关闭 PTY、移除共享资产卷。
- **Session 查看器可切换归档（#314）**：`GET /jobs/:id/evidence/session` 返回 `artifacts`（main / subagent / vendor_export），`?path=` 切换与下载，默认最后一次主 Session / vendor export（按 manifest 写入顺序）；在线预览上限提升到 8 MiB（超限 `truncated`，完整字节走 download）。
- **Claude 会话解析改善（#314）**：跨行 `tool_use` id → name 回填工具名（`tool_result` 标题「结果 Read」）；检查器正文上限 32k；`progress` / `file-history-snapshot` / `compact` / `web_search` 归为系统行，快照只摘要文件数；Session 页多归档用 `SearchableSelect` 切换（标签带文件名与 attempt 前缀），切换请求丢弃过期响应。
- 生产 scheduler 镜像钉 `kubectl v1.36.4`（sha256，amd64 / arm64）。

### 修复

- 五类 CLI 在 OpenSandbox 上的会话归档 / 恢复链路：Codex 用 argv prompt + stdin EOF（`< /dev/null`）打出 `thread.started`，按 `sessions/YYYY/MM/DD/rollout-*.jsonl` 发现归档；execd 分行 log item 用换行拼接；Claude 无换行拼接 JSON 按 brace depth 拆分；DSH 在 initialize 前冻结确定性 session id，503 瞬态失败按各自契约恢复同会话（401 不恢复）。
- OpenSandbox destroy 对已删除沙箱幂等成功（404 / 409 / SANDBOX_NOT_FOUND / already in progress 视为已结算）；provision 取消不再空等 create 返回，迟到 session 与残留资源都会被回收。
- Dispatcher 冷宿主不再因本机缺镜像层拒绝 Job：OpenSandbox 由 server 按不可变 digest 拉取，合同 / digest 在 provision 后重验。
- CI：鉴权调度器（:3101）启动前停掉仍在写同一库的 :3100，避免 boot 期 `reconcileOwnedSequences` 与 INSERT 竞态（#314）。

### 变更

- 默认 real 沙箱从 Agentbox 切换为 OpenSandbox：生产部署默认叠加 `docker-compose.opensandbox.prod.yml`（server 发布在 `127.0.0.1:18080`）；`docker-compose.opensandbox.host.yml` / `k8s.yml` 为已有 server / Kata 集群的附加 overlay。
- 本机镜像 digest 预检闸门随 Agentbox 删除而不再触发：OpenSandbox 模式由 server 按不可变 digest 拉取并在 provision 后重验承担；`shouldInspectLocalRuntimeImage()` 相关死代码链与文案残留待后续清理。

### 部署 / 升级说明

- **Breaking（0.2.x）**：`SANDBOX_PROVIDER=local-docker` 已移除，real 模式只支持 `opensandbox`。升级须部署 OpenSandbox server（`deploy/opensandbox/config.toml` + digest pin）并配置 `OPEN_SANDBOX_API_KEY`；缺 key 时 readiness / Dispatcher claim fail closed。
- Schema 升至 v39（用量账本，见「新增」首条）。已有库须先 `pnpm db:rebuild -- --plan`，再 `--apply`。
- 官方运行时镜像内容未变（本版不含运行时镜像内容变更），Release 指纹未变时跳过 docker build，只打新版本 tag；scheduler 镜像因 `kubectl` 依赖会重建。

## [0.1.46] - 2026-08-31

### 新增

- 官方 `deepsonar-mobile` 专项镜像（project opt-in）：覆盖 Android（JADX CLI、apktool、bundletool、apkeep、androguard、官方 ADB、Frida/Objection；`.so` 用 binutils / radare2 / LIEF）、iOS Linux 宿主（libimobiledevice / plistutil / iproxy）与 OpenHarmony 应用/设备（HAP 静态检查 + 官方 hdc）。对照 [awesome-ai-reverse](https://github.com/DiscoverBox/awesome-ai-reverse) 只并入官方可钉死的基础 CLI；不预装 MobSF、jadx-gui、Burp、mitmproxy、IDA、Ghidra、DevEco、决策扫描器或 JADX-AI-MCP / apktool-mcp / FIRERPA 等 MCP。无 adb / hdc / idevice 目标时必须结构化 `needs_human` / `inconclusive`。现有 `deepsonar-openharmony-*` 仍负责源码构建/Clang/fuzz。
- `deepsonar-mobile` 钉入 [ApkCheckPack](https://github.com/moyuwa/ApkCheckPack) `20260618`（linux-amd64 静态二进制 + arm64 qemu）。Agent 可选用的加固/SDK 指纹 CLI，不是平台规定扫描入口，也不把输出当成 Finding。

### 修复

- 同一摄入先成功 `request_human` 再跟迟到 `mark_job_done` / `submit_hub_decision` 时，跳过后续终态并保住 `waiting_human`，不再因 `duplicate_tool_call` 整笔回滚（续 #298 / #300）。Executor 先落 human 再看 runner 错误；Dispatcher 已在人工门时不再把 Job / 画布刷成 failed。
- `request_human` 同时把对应 `job` / `intent` / `report` 画布节点标为 `waiting_human`。向等待人工的 Job 回复与忽略共用恢复路径（关 Attempt → `pending` → 唤醒调度），避免消息停在 `planned`。Job 账本仍为 `waiting_human` 时，即使画布节点已被刷成 failed 也可定向回复；解析不到活动 Job 仍不得默认发给 Hub。

## [0.1.45] - 2026-08-26

### 新增

- 项目风险台：进入项目后的「项目风险 / 风险发现」列出该项目全部任务 Finding；顶部用 `GET /projects/:id/findings/summary` 聚合严重度 / 验证 / 处置，避免列表 500 条窗口静默截断（#302）。
- Finding 处置新增 `human_reproducing`（人工复现中）。可作 compose 种子；`confirmed_vuln` 仍要求 Verify 已 confirmed。Schema 升至 v38。

### 修复

- Job 结果页「下发 Prompt」：运行时把去掉画布 YAML 的完整输入冻结到 `payload.dispatched_prompt`；既有 Hub 后续轮次从 canvas 任务正文 / 触发原因回填，不再空白。
- 过程画布筛选坞与图例放入 React Flow `Panel`，避免被 pane 盖住；去掉 `onlyRenderVisibleElements`，边 SVG 使用 1px + `overflow: visible`，平移后连线不再被裁掉。
- resume 已 `request_human` 的 Job 后，终态互斥只计当前 Attempt：旧 Attempt 的 human 不再把新会话 `mark_job_done` / `submit_hub_decision` 判成 `duplicate_tool_call`（#298）。
- Hub 人工收尾同一回合先 `submit_hub_decision` 再 `mark_job_done` 时，running 守卫用摄入加锁时的状态；迟到 done 幂等，不再 `job_not_running` 整笔回滚（#300）。

### 部署 / 升级说明

- Schema 升至 v38（`findings.disposition` 增加 `human_reproducing`）。已有库须先 `pnpm db:rebuild -- --plan`，再 `--apply`。
- 本版本不改官方运行时镜像内容。Release 指纹未变时跳过 docker build，只打新版本 tag。

## [0.1.44] - 2026-08-23

### 新增

- 官方 runtime catalog 提升后，自动把已过期的官方项目 pin 滚到最新 trusted（#284）。只改 `project_runtime_images.selected_version_id`，不改 Job 快照；`version_id=null` 仍跟随最新；`pin_ok` 显式旧版、第三方 pin 与 `pin_policy=hold` 不自动换 digest。每次滚动写 `runtime_image.official_pin_roll` 审计。市场行可显示「已随官方升到 x.y.z」。建任务前先解析 Hub 快照，避免 pin 过期留下无 Job 空壳画布；已有空壳可 `POST /tasks/:id/retry`。
- 任务 / Job 启动前对本机冻结 digest 做与 Dispatcher 相同的 inspect-only 校验（#286）。catalog trusted 不再当成「本机可跑」；缺图则拒绝插入 Job，返回可诊断错误（digest / 版本 / 准备入口），执行期仍禁止隐式 `docker pull`。resume 校验快照 digest，不改用 latest。
- 新建任务「指定时间」改为可点击月历与时刻表（#294），不再依赖浏览器原生 `date` / `time` 控件。调度语义不变：仍提交 `scheduled_start_at` UTC，本机墙钟显示，提交时拒绝过去时刻。

### 修复

- 人工介入请求可不回复直接隐藏，也可在“显示历史”中取消隐藏；回复成功后仍按用户与任务记为“已回复”并随已处理项隐藏。两者都只改变工作台展示偏好，不把请求误记为“忽略”，也不改写 Job 调度语义。
- 从未真正 `running`（`started_at` 为空）且唯一 Job 在 provision 失败的任务，不再被列表 / 工作台 / Dashboard 标成「已完成」（#292）。全部 Job 终态但从未开始时，失败 / timeout / orphan / cancelled 显示失败，不再只靠 `ended_at` 误判完成。
- 过程画布按稳定可见投影展示（#289 / #290）：默认深度 3、每父节点先揭开 12 个子节点、默认 24 个可见节点预算并以 24 为步长展开，180 节点硬上限仍在。主干边使用 ELK 实际路由，回到 root 的反馈边走外围收敛轨道，不再反向穿过源卡片。筛选 / 展开 / delta 布局保留用户平移缩放；PNG 导出标明当前可见投影。
- 项目设置镜像策略下拉不再截断产品名，触发器可换行显示完整镜像名。

### 变更

- 根 README 去掉重复的运行时镜像能力表、中国区 ACR 拉取示例及静态审计 / 动态验证说明；镜像发布与升级仍以 `docs/RELEASE_RUNTIME_IMAGES.md` 与 `DESIGN.md` 为准。

### 部署 / 升级说明

- Schema 升至 v37（`project_runtime_images.pin_policy`，默认 `follow`）。已有库须先 `pnpm db:rebuild -- --plan`，再 `--apply`。
- 本版本不改官方运行时镜像内容。Release 指纹未变时跳过 docker build，只打新版本 tag。升版后官方 stale pin 会自动滚到最新 trusted；本机仍须准备即将冻结的那条 digest，不会在执行期隐式拉取。

## [0.1.43] - 2026-08-21

### 修复

- `db:rebuild` 回填后只对 **public** 上的 owned sequence `setval(MAX(id))`，并在 rebuild 结束与 Scheduler 启动时校验 `last_value >= MAX`、下次 `nextval` 为 `MAX+1`。漂移会自动对齐，对不齐则 fail closed，避免 `audit_logs_pkey` / `events_pkey` 撞号（#281）。不改 append-only，也不把审计主键改成 UUID。
- 任务页人工介入默认折叠、可隐藏历史，并提供「忽略」以跳过等待（#277）。忽略会把 human 节点标为 `ignored`；若 Job 仍为 `waiting_human` 则恢复 pending，让 Agent 继续推进。折叠/隐藏按用户与任务写入 localStorage。
- 镜像市场切换官方仓库通道时，若已有准备/拉取任务，返回当前 `pull-status`（202）并展示进度，不再把 `409 runtime_image_preparation_busy` 当硬失败（#278）。同 digest 复用准备锁，通道切换可抢占当前通道的 `admin_bulk`。下拉保持待切换通道，完成后自动重试落库。准备任务异常退出会离开 `queued`/`running`。

### 部署 / 升级说明

- Schema 仍为 v36，升本版不必为结构重建库。若库曾 `db:rebuild` 后出现 `audit_logs_pkey` / `events_pkey` 撞号，Scheduler 启动会自动 `setval`；不齐则 fail closed。
- 本版本不改官方运行时镜像内容。Release 指纹未变时跳过 docker build，只打新版本 tag。

## [0.1.42] - 2026-08-20

### 新增

- 配置中心第一批运行时护栏落库并可热读（#263）：`stallSec`、`jobTokenMaxRequests`（0=不限制）、`auditTimeoutSec` / `verifyTimeoutSec`、`provisionTimeoutSec`。优先级 Job > 角色 RoleConfig > 项目规则 > 平台 `global_settings` > 部署 env 引导。Web「配置中心」与角色编辑器可改，保存有可见 toast 并写审计。已在跑的 Job 继续用冻结快照；下一 Job 无需重启调度器。
- 任务下发后可就地修改标题与内容（#253 / #251）：画布工作台直接改当前任务意图，调度器写入权威任务记录并保留过程画布；不另开任务、不改写已冻结 Job 快照。
- 组合续挖（`kind=compose`）可选择同项目未确认 Finding（pending / verifying / needs_human / confirmed），并禁止把新画布扩成新一轮资产扫描（#273 / #274）。Hub 不得下发未绑定种子的 explore/audit；`emit_finding` 拒收种子资产以外的新仓/新模块 Finding。重试仍在源 Finding 被删、跨项目或否定处置时 `COMPOSE_SEEDS_STALE`，不因仍未 confirmed 而拒绝。
- OpenHarmony Test 钉死官方 SDK `hdc` 作为设备协议（#268）；CI 只冒烟 `hdc version`，无设备时结构化 `needs_human`。

### 修复

- 大过程画布分层加载（#270）：默认每层先揭开 12 个后继、限制同时渲染节点数，筛选坞保持可点；超过 ELK 阈值改用列布局，不再叠在服务端 `(0,0)`。
- 拓扑边改为东出西进的层间正交总线，竖段贴在源节点右侧近层间隙并按同一父节点分车道；广播 overlay 默认不盖过程图，点选节点才画对应叠加层。
- 不再把每条边的 SVG 钉成画布一屏：平移/放大到右侧列时正交折线仍可见，端点扣到真实 handle。
- 过程画布筛选坞始终默认展开；折叠态「筛选节点」在亮/暗色与 <640px 下保持可点可读，不再被 `100%-176px` 裁成只剩导出。
- 拓扑连线把 `--deepsonar-edge-zoom-boost` 与 `--xy-edge-stroke-width` 写到 `.react-flow` 根节点，默认 fitView 下描边保持可读。
- 任务页人工介入可直接回复，不再静默只打 Hub（#272）。
- Reaper 不再把健康沙箱里的单条长工具调用判成产出停滞：`tool.call.started` 写入语义进度与 `runtime_activity`，在飞工具且 lease 仍有效时跳过 stall；`deepsonar-chrome-audit/test/fuzz` 另有 5400/10800s 下限。全局 `DEEPSONAR_JOB_STALL_SEC` 默认仍为 900s。
- 官方 runtime catalog 不再被 image-admission 周期复扫按 Debian/发行版 Trivy CRITICAL 或 secret 自动吊销；第三方仍保持 0 CRITICAL / 0 secret。仅有吊销版本时任务启动返回 `409 RUNTIME_IMAGE_REVOKED`，不再误报 `RUNTIME_IMAGE_PLATFORM_UNAVAILABLE`。`/health` 以 `official_trust_warnings` 暴露官方默认镜像已吊销。
- Pi Provider 编辑器接受官方 `llm-pi-ai` settings YAML/JSON，提取 `baseURL` / 模型 / API key，并物化到 `.pi/agent/models.json`（#255）。
- OpenHarmony arm64 冒烟接受 qemu 上拆开的 `Connect server failed` + `Ver:` 输出（#276）：合并 `hdc version` / `hdc -v` 后出现 `Ver:` 即通过，不再要求两条都带版本；hdc 缺失或完全无版本仍 fail closed。

### 变更

- 源码、测试与文档示例禁止写死公网第三方/中转域名；需要可运行 URL 夹具时只用 `127.0.0.1` 或内网地址。产品内置官方厂商默认端点与官方发行源除外（#258）。
- 官方运行时只保留基础工具，移除 Semgrep、gitleaks、shellcheck 与 chrome-audit-scan（#267 / #266）。Finding 质量走 harness + Verify；OpenHarmony Test 的 `hdc` 钉死仍保留。

### 部署 / 升级说明

- 本版本将 Schema 升至 v36（`role_configs.runtime_knobs_json`）。已有库须先 `pnpm db:rebuild -- --plan`，再 `--apply`。
- `DEEPSONAR_JOB_STALL_SEC` / `DEEPSONAR_JOB_TOKEN_MAX_REQUESTS` / `DEFAULT_AUDIT_TIMEOUT_SEC` / `DEFAULT_VERIFY_TIMEOUT_SEC` / `PROVISION_TIMEOUT_SEC` 现为引导值：库中有键则 UI/DB 优先。lease TTL、Reaper 间隔、Gateway 超时、镜像 registry/cosign/syft/trivy/clamav pins 与巡检间隔仍只走部署 env。
- 官方 Audit / Kali / Chrome 运行时工具清单有变，发版会重建相应镜像（指纹变化）；旧 pin 不会被静默改写。

## [0.1.41] - 2026-08-20

### 新增

- 态势页增加 P0 运营总览：`GET /dashboard/overview` 聚合项目 / 任务 / Job / Finding 总量与状态分布、今日与近 7 日（Asia/Shanghai）新建 / 完成任务与新增 Finding、活跃项目 Top 5 与最近活动；关注队列仍是处置入口。
- 发布矩阵纳入官方 `deepsonar-assets-helper` 与 `deepsonar-silo`；real `up` / `pull` 优先拉 `$IMAGE_REGISTRY/deepsonar-*:$IMAGE_TAG`，缺失时分别回退 busybox pin 与 pgsty/silo。

### 修复

- `inherit_global`（缺省 / 脏 `image_strategy`）下新 Job 不再被遗留项目 RoleConfig.model 覆盖；快照 `model` / `upstream_model` / 默认 CLI 跟全局 RoleConfig + 账号主模型。批量绑定仍可不改写行上模型，但 impact 与 Provider 流程标明这些值在 inherit 下不生效。
- 官方镜像升版并 registry sync 后，项目显式 `selected_version_id` 不再静默改写；pin 无法解析而最新 trusted 可用时，readiness / 建任务返回 `409 RUNTIME_IMAGE_PIN_STALE`（点名旧 pin 与最新版本，并给出一键升级或改为跟随最新），不再 HTTP 500。市场列表对过期 pin 显示 `pin_stale`。`version_id=null` 仍跟随最新 trusted。
- 过程画布默认能看清拓扑连线（含亮色主题）；深度或筛选藏边时提示「已隐藏 N 条边」。
- 过程画布在极低 `fitView` 缩放时连线仍保持可见，不再被压成看不见。
- 桌面端筛选坞默认展开，亮色主题下「筛选节点」入口对比度可读。
- 广播账本在 0 条时仍显示「广播账本 · 0 条」空态，不再整块卸载。
- 删除 Provider 账号不再被 `failed` / `timeout` / `orphan` 的可恢复 Job 永久拦住；仅待领取与运行中/冻结 Job 返回 409。
- 侧栏仅在 `auth_required === false` 时显示「开发模式」；`/auth/status` 未就绪或失败不再误当成鉴权关闭。
- Windows PowerShell 5.1 与 pwsh 可解析 `deploy.ps1`（UTF-8 BOM + 仅 ASCII）。
- `aliyun-acr` 启动 warmup 以冻结 digest 判定本地就绪，接受同 digest 的 Docker Hub / GHCR 本地图；选定通道 pull 超时后对已核实的同 digest 其它通道重试一次。共享资产 helper 纳入 startup warmup。

### 部署 / 升级说明

- 本版本不修改数据库 Schema（仍为 v35）。
- 官方 `deepsonar-assets-helper` / `deepsonar-silo` 镜像只在本版本正式发布后才存在；在制品尚未打出前，compose 仍回退 busybox pin 与 pgsty/silo。

## [0.1.40] - 2026-08-19

### 修复

- `db:rebuild` 回填后对全部 public 基表重置 serial/bigserial 与 IDENTITY 序列：空表下次 `nextval` 为 1，非空 `MAX=N` 则下次为 `N+1`，避免官方种子表或空 `events` 跳号后撞 `events_pkey`。
- 瓷白 / 雾白下项目镜像抽屉、确认框、终端外框和各页硬编码深色岛改走 `theme-*` token，避免深字叠深底。
- 新建任务「指定时间」改为日期 + 时刻选择器，触发器始终显示完整 `YYYY-MM-DD HH:mm`；未来时刻校验只在提交时进行，不再用轮询改 `min` 打断选择。
- 角色绑定镜像下拉以完整产品名为触发器主文案，种类放次行；悬停与展开列表均可读 OpenHarmony Audit / Test / Fuzz。
- 项目运行时镜像页与全局市场共用 `pull-status` 进度面板；启用返回 `202` 或 `409 busy` 时立刻展示当前拉取任务、来源、短 digest 与失败原因。
- 任务工作台切到本次运行 / 发现 / 事实 / 报告后，过程画布不再盖住列表与报告正文。
- 移除凭证层 `allowed_model_ids` 白名单，模型可用性只认 `settings_config`，避免 GLM / DeepSeek 任务被 Gateway 403。
- Model Gateway 出站把 Claude CLI 别名 `fable` / `sonnet` / `opus` / `haiku` 改写成 Job 快照冻结的 `upstream_model`。
- `image-admission` 在 Cosign 3 未配置 identity 时跳过非法 verify，合同扫描不再必然失败。

### 部署 / 升级说明

- 本版本不修改数据库 Schema。
- 若升级前已经 `db:rebuild` 且出现 `events_pkey` 冲突，升级后再跑一次 `pnpm db:rebuild -- --apply`，或把 `events_id_seq` `setval` 到 `MAX(id)`。

## [0.1.39] - 2026-08-18

### 新增

- 每个任务提供数据库权威的 drain pause/start：暂停只阻止新 Job 领取，已运行 Job 安全收尾；列表与画布统一显示暂停中/已暂停状态。
- 项目可通过 `maxConcurrentJobs` 独立收紧 claim 配额，支持 `0` 暂停项目调度且不放宽全局硬上限。
- 模块源同步结果区分“已更新”与“已是最新”。
- 新增 Job 级“按当前配置重新执行”：保留同一 Job、画布与历史 Attempt/effect，按当前 RoleConfig、Credential、项目策略和 runtime image 完整重冻快照。

### 修复

- 启动对账批量 orphan 的 sibling Worker 不再被新 Hub 抢占恢复入口；一次任务恢复按原 Job ID 批量重新入队并建立新 Attempt，旧 unknown effect 不自动重放。未 finalize 的 normalized stream 以有界 synthetic manifest 保持可见。
- 官方镜像清单不可达时 bundled fallback 只补缺失版本，不覆盖现有引用或信任；普通网络/拉取扫描失败不再撤销官方可信版本。
- Pi Gateway 运行时补齐 `auth.json`、`provider/model` 选择与空响应失败收口，并增加无语义产出的停滞 Reaper。
- DSH 完整 package closure 统一升级并固定到 `0.1.0-rc.7`，Cordis 使用合法的 agent-spine bash 配置、唯一工具注册和显式固定 integrity 的 subprocess implementation；Base 镜像新建或复用时均执行断网 JSON-RPC 启动冒烟。
- Agent stderr 以精确脱敏、总量有界的 normalized evidence 保存，Job 错误仍保持短摘要。
- 本地 Docker/vfs 宿主增加受管容器/卷周期 desired-state 清理、非强制 runtime image GC 和磁盘水位 claim 门禁；禁止 broad prune 和删除非 DeepSonar 资源。
- Job `resume` 现明确定义为使用旧冻结快照创建新 Attempt；当前 CLI/模型/凭据/runtime identity 漂移或无法解析时稳定返回 `409 SNAPSHOT_STALE`。任务级启动中断批次也会原子拒绝 stale 快照并返回 Job IDs，不再静默使用旧模型。

### 部署 / 升级说明

- 本版本不修改数据库 Schema。
- DSH runtime 依赖闭包变化会重建 Base/Audit/Kali 镜像；发布后应等待新 runtime catalog 回写再升级生产栈。
- rootless/vfs 部署须把 `DEEPSONAR_HOST_DISK_SOURCE` 指向 Docker data-root；达到 error 水位后暂停新 claim，清理和已运行 Job继续工作。

## [0.1.38] - 2026-08-17

### 修复

- Model Gateway 对 Anthropic 同时注入 `Authorization: Bearer` 与 `x-api-key`，并在凭据 `base_url` 已含 `/v1` 时避免拼成 `/v1/v1/messages`。
- Job token 模型白名单同时覆盖 Claude CLI 别名（如 `fable`）与 settings 解析出的上游模型 ID，避免网关 403。
- Windows 主机解析 Docker Engine 默认走 named pipe，不再误用 unix socket。

### 变更

- 保留 `pnpm db:up` 独立开发库；新增 `pnpm db:up:deploy` 可将开发态改连 deploy 栈 Postgres（`POSTGRES_BIND`，与独立库互斥占用 5432）。

## [0.1.37] - 2026-08-17

### 修复

- `image-admission` 的扫描器环境变量未设置或留空时默认使用官方不可变 `@sha256` digest；显式覆盖仍必须是完整 digest，非法值继续 fail closed。
- 修复 S33 启动门禁：`project_opt_in` 专项镜像不再阻塞 Dispatcher，官方 Base/Audit/Kali 仍需就绪；`/health` 的 readiness 同时反映 Dispatcher 是否启用，启动预热失败持续输出可诊断日志并按有界退避重试。
- Attempt outcome 不再持久化完整 summary，仅保留 `summary_sha256` 与 UTF-8 `summary_bytes`；超限输入改为稳定、可重试的控制错误。
- managed gateway 增加启动预热、`Created` 残留处理和独立的 `docker run` 超时；创建或健康检查失败时按受管标签、owner 与 inspect 得到的容器 ID 限定清理，避免误删其他容器。
- skill source 启动同步支持可取消超时，等待底层 clone/rev-parse 真正收口后再重试；单个来源失败会汇总但不阻塞同轮后续来源，Scheduler 停止时主动取消同步。

### 发布说明

- 不可变 `v0.1.36` 因缺少 CHANGELOG 章节在发布元数据门禁失败，未发布任何制品；`v0.1.37` 是首个包含以上变化的正式发布。

## [0.1.35] - 2026-08-16

### 变更

- 人类用户名/密码登录增加持久化暴力破解防护：任意校验（含成功）都占额；紧桶为用户名+IP 的 5 次/5 分钟，粗桶为 IP 的 20 次/5 分钟。Web 代理写入入站 TCP peer 的 `X-Forwarded-For`，Scheduler 只信任 1 跳。IP 超限不再插入 identity 行，过期窗口在占额事务内回收。超限返回 `429 LOGIN_RATE_LIMITED`。Schema 升至 v35（`login_rate_limits`）。
- 官方运行时镜像的默认同步只拉取每个产品在所选 registry 通道上的最新版本；历史可信 digest 继续服务显式 pin 与已冻结 Job 快照。
- Provider 角色绑定行采用固定 CLI/镜像列宽，并在右侧集中显示绑定状态与模型信息，长镜像标签不再挤压控件。

### 修复

- Scheduler 启动时先监听健康端口并暴露 readiness 详情，在有效 Base/Audit/Kali 镜像全部本地可用前不启用 Dispatcher；准备失败按有界退避持续重试，避免把镜像拉取故障推迟到任务运行期。
- 项目镜像策略、角色绑定与 registry 通道变更改为异步准备：新引用验证并拉取成功后才原子保存；准备期间返回 `202 saved:false`，旧配置继续生效。Job 遇到缺失镜像时以 `runtime_image_not_ready` 失败并记录可诊断原因。
- 修复 DSH Provider 设置在 Job 快照中按 TOML 错误解析的问题，现按 DSH 原生 YAML 冻结，同时保留凭据清理边界。

### 部署 / 升级说明

- 本版本包含 Schema v35；已有数据库须先运行 `pnpm db:rebuild -- --plan` 检查，再以 `pnpm db:rebuild -- --apply` 重建回填。

## [0.1.34] - 2026-08-16

### 变更

- 更新 `deepsonar-management` 项目 Skill：补齐 standard/compose/定时任务、provision 并发、画布 Fact、广播账本与人工消息命令，并移除失效的旧 Fact 验证路径。

### 修复

- 修复 Agent 可纠正的控制输入、schema、payload 与 summary 错误会终止 Agent/Job 的问题，改为返回稳定、可重试的控制错误；`mark_job_done` summary 按 8192 UTF-8 字节限制，Attempt outcome 仅保存摘要哈希与字节数；延迟执行的 Hub/Human 决策在接受前预检，并在最终事务中重新校验。修复 #166。

## [0.1.33] - 2026-08-15

### Added

- Added full-topology PNG export to Task Canvas.

### Changed

- Task Canvas node filters and the broadcast ledger now default to compact collapsed docks and expand independently without covering the graph.
- Production provisioning now defaults to a 900-second budget; rootless Docker `vfs` deployments are documented to serialize provisioning through the database setting.

### Fixed

- Managed Gateway sidecars now carry a proxy-script revision and are rebuilt when the route contract changes, preventing stale pre-`/control/v1` proxies from surviving upgrades.
- Provision timeouts now wait for external creation and cleanup to settle, with a final Job/Attempt-label sweep for containers created after cancellation.
- Image admission validates every scanner digest at startup instead of claiming scans before discovering an empty or mutable scanner configuration. Addresses #165.

### Deployment / Upgrade Notes

- The immutable `v0.1.32` tag failed the release metadata gate before any artifact was published. `v0.1.33` is the first published release containing these changes.

## [0.1.31] - 2026-08-15

### Added

- Added `pnpm db:rebuild` to back up an existing database, apply the current `database/schema.sql` baseline, and copy overlapping columns. Scheduler boot still fail-closes on version mismatch and does not run incremental ALTER statements.

### Fixed

- Fixed Task Canvas Fact polling so the one-second lifecycle clock no longer rebuilds the five-second polling interval and floods `/canvases/:id/facts`. Closes #163.
- Fixed Job-scoped Platform Control API provisioning so `DEEPSONAR_API_BASE_URL`, `DEEPSONAR_API_TOKEN`, and `DEEPSONAR_JOB_ID` are present in Worker `Config.Env`; authentication remains disabled until the Job reaches `running`, and terminal cleanup revokes the grant. Closes #164.

## [0.1.30] - 2026-08-15

### Added

- Added `standard | compose` task kinds with explicit confirmed-Finding seed selection, immutable seed snapshots, read-only Canvas projection, governed retry validation, and matching Tasks/Findings Web entry points. Closes #161.
- Added DeepSeek Harness Provider YAML for arbitrary Pi-AI routes, task/default execution modes, model-owned third-party reasoning mappings, and governed subagent routing through `dsh-reasoning-settings`.
- Added searchable multi-select filters and redesigned Canvas broadcast and Agent Session inspection surfaces.

### Changed

- Provider-owned reasoning now uses each CLI's native contract: Claude Code `effortLevel`, Codex `model_reasoning_effort`, OpenCode `--variant`, Pi `--thinking`, and canonical DSH effort IDs mapped by model YAML.
- Runtime and Scheduler session handling now preserve exact CLI session identity, bounded diagnostics, cancellation, provisioning reconciliation, and API-only control semantics across all governed Agent CLIs.

### Fixed

- Fixed Finding verification, human evidence priority, convergence, shared-asset cleanup, and project runtime-image policy boundaries.
- Fixed the runtime-image marketplace CI smoke after RoleConfig reasoning removal and made its Job cleanup retry PostgreSQL deadlocks without leaking active real-mode sandboxes.

### Deployment / Upgrade Notes

- This release is identified by the immutable `v0.1.30` tag; runtime image tags use `0.1.30` without the `v` prefix.
- Database schema is now v34. Existing databases must be rebuilt from `database/schema.sql`; the project intentionally provides no in-place migration path.

### Runtime Images

- Base, audit, and Kali images install the checksum-pinned `dsh-reasoning-settings@0.3.0` host plugin alongside the official DSH 0.1.0-rc.6 runtime; generated headless Cordis compositions mount its inheritance and subagent-routing controls.

## [0.1.29] - 2026-08-14

### Fixed

- Fixed Chrome runtime promotion to strip BuildKit provenance attestations before assembling the clean multi-architecture index copied to ACR and Docker Hub. The failed immutable `v0.1.28` tag is not reused.

## [0.1.28] - 2026-08-13

### Added

- 增加通用 CLI 客户端上下文预算：Credential 基准、RoleConfig 覆盖、Job 冻结展示、Agent 配置包和平台导入导出均使用 1024–10000000 的统一范围；Codex/OpenCode/Pi 物化到各自受支持落点，Claude Code 只冻结展示且不伪造绝对窗口设置。该预算不会提升 Provider、模型或账号的上游能力。Refs #144
- Added DeepSeek Harness as a governed fifth Agent CLI using the official unattended JSON-RPC server, deterministic multi-turn sessions, exact-session recovery, structured event streaming, completion gating, standard Skill registry/filesystem/tool support, and Job Session archival/viewing.

### Changed

- Pinned Claude Code 2.1.231, OpenCode 1.18.18, and the official DSH 0.1.0-rc.6 JSON-RPC package closure in governed runtime images.
- Database schema is now v30. Existing databases must be rebuilt from `database/schema.sql`; the project intentionally provides no in-place migration path.

### Fixed

- 修复 Job 控制能力元数据：Claude Code、Codex、OpenCode、Pi 与 DSH 现在均如实声明已注入的 HTTP Platform Control API；支持 MCP 的运行时仍保留过渡通道，由 Agent 对每次逻辑操作自行二选一。
- 修复 Anthropic 兼容子路径网关的模型发现与凭据健康检查：按有界有序候选探测模型端点，且仅在 HTTP 404/405 时回退。
- 修复项目镜像策略投影不一致：`inherit_global` 继续继承全局镜像，`project_managed` 只使用项目角色映射；项目 RoleConfig 的遗留 `runtime_image_key` 不再通过写入、导入导出、展示或 readiness 生效。

### Deployment / Upgrade Notes

- This release is identified by the immutable `v0.1.28` tag. Rebuild existing databases for schema v30 before starting the Scheduler.

### Runtime Images

- Base, audit, and Kali images include only the pinned DSH machine runtime and official JSON-RPC components; DSH TUI, Web UI, skins, and `dsh-cc-tui` are explicitly excluded.

## [0.1.27] - 2026-08-13

### Fixed

- Fixed registry release evidence by using the clean runnable GHCR version index as the canonical digest shared with ACR and Docker Hub, while retaining full provenance on immutable `src-*` tags.

## [0.1.26] - 2026-08-13

### Fixed

- Fixed ACR and Docker Hub promotion for attested BuildKit indexes by selecting exact runnable platform manifest digests before cross-registry assembly.

## [0.1.25] - 2026-08-13

### Fixed

- Fixed Chrome Fuzz arm64 builds by using static ELF and runtime-contract checks under QEMU while retaining executable smoke tests on native arm64 runners.
- Fixed ACR and Docker Hub image promotion by filtering to supported platforms so unsupported provenance-attestation descriptors are not copied, while GHCR promotion retains provenance.
- Added a hard gate to public `POST /jobs` that requires the requested project role to be enabled.

## [0.1.24] - 2026-08-12

### Added

- Added Scheduler-owned Job Attempt/effect persistence, cancellable and reconcilable provisioning, Canvas delivery and model-usage ledgers, and bounded runtime context identity/compaction diagnostics.
- Added Pi as a governed API-only RPC runtime with a fixed static control Skill, exact session-file recovery, approved Extension loading, immutable runtime-image packaging, and real Docker RPC smoke coverage.
- Added Job-scoped Platform Control API capabilities with inline operation schemas, short-lived allowlisted tokens, idempotent invocation, terminal revocation, and PostgreSQL integration coverage for Fact, Finding, Hub decision, and Job completion.
- Added project-managed runtime-image policy and governed provider/account configuration flows across Scheduler and Web surfaces.

### Changed

- Finding verification convergence now honors `minVerifySeverity`; task reports are versioned from their convergence input and can include lower-severity pending Findings as explicitly uncovered items.
- Gateway retries transient upstream failures only before response delivery, while supported Agent CLIs resume the exact captured session with bounded retries and fail closed on identity mismatch.
- Official runtime-image admission now selects an immutable reference from the configured deployment registry and re-scans a previously revoked official digest only when the trusted catalog moves it to a different proven registry reference.
- Database schema is now v27. Existing databases must be rebuilt from `database/schema.sql`; the project intentionally provides no in-place migration path.

### Fixed

- Fixed provisioning cancellation races, late sandbox creation cleanup, Attempt undefined-resource persistence, shared-asset helper residue, and ambiguous Canvas delivery settlement after process failures.
- Fixed missing task-level reports caused by all-severity convergence, stale report inputs, and report version reuse when the convergence snapshot changes.
- Fixed ACR-only deployments revoking official images after admission attempted unreachable GHCR references, including recovery for rows already revoked by the old reference.
- Fixed Pi RPC CI startup, writable bind mounts, hard-kill recovery, exact session reuse, and bounded diagnostics when the RPC process exits early.
- Fixed oversized Gateway request error handling and shared-asset conflict paths so transient failures remain recoverable without duplicating semantic side effects.

### Deployment / Upgrade Notes

- This release is identified by the immutable `v0.1.24` tag. Runtime image tags use `0.1.24` without the `v` prefix.
- Rebuild existing databases for schema v27 before starting the Scheduler. Configure `DEEPSONAR_IMAGE_REGISTRY` to the deployment registry/namespace so official admission and runtime pulls use the same published channel.

### Runtime Images

- Base and audit images now contain the pinned Pi RPC runtime alongside the existing governed CLIs. The release reuses unchanged fingerprinted images and rebuilds only presets whose Dockerfile, manifests, build arguments, platform set, or dependencies changed.

## [0.1.23] - 2026-08-10

### Fixed

- Fixed Chrome Fuzz arm64 V8 builds by using the pinned target LLVM/compiler-runtime toolchain and arm64 sysroot paths.
- Recovered Chrome Fuzz smoke validation on x64 runners by pulling and running the immutable image with an explicit `linux/arm64` platform.

### Deployment / Upgrade Notes

- This recovery release is identified by the immutable `v0.1.23` tag. Runtime image tags use `0.1.23` without the `v` prefix.

## [0.1.21] - 2026-08-08

### Added

- Added visible live-stream thinking/reasoning output, project-level sandbox resource overrides, and three project-opt-in Chrome specialist runtimes for audit, headless/CDP testing, and real V8 fuzzing.
- Added governed terminal copy and keyboard behavior, including selection-aware Ctrl/Cmd+C and Tab/Shift+Tab passthrough.

### Changed

- Job detail terminals now open on demand, live results keep a single vertical scroller, and runtime/report convergence paths retain their durable payload and completion state.
- Runtime image catalogs expanded from six to nine official multi-architecture images, with native Chrome child builds, immutable digest assembly, and smoke-gated release publication.
- Database schema is now v24. Existing databases must be rebuilt from `database/schema.sql`; there is no incremental migration path.

### Fixed

- Fixed Job-detail Escape handling and terminal lifecycle leakage when switching Jobs.
- Fixed missing Finding report payloads that left root-active work pending, and fixed successful completion-gate continuation after a 429 being recorded as failure.
- Fixed terminal copy feedback, prompt double-scrollbars, and real-time reasoning visibility in the Job detail UI.

### Deployment / Upgrade Notes

- This release is identified by the immutable `v0.1.21` tag. Runtime image tags use `0.1.21` without the `v` prefix and must not use `latest`.
- Rebuild existing databases for schema v24 before starting the Scheduler; the repository intentionally has no in-place migration path.

### Runtime Images

- The release publishes nine official multi-architecture runtime image catalogs: the existing six plus Chrome Audit, Chrome Test, and Chrome Fuzz. Chrome images remain project-opt-in and are recorded only after immutable digest and native-architecture smoke validation.

## [0.1.20] - 2026-08-08

### Added

- Governed runtime adapters now execute Claude Code, Codex, and OpenCode through a shared capability contract with frozen Job snapshots, normalized structured events, control MCP enforcement, and fail-closed readiness checks.
- Running local-docker Jobs now expose an authenticated, permission-gated PTY terminal beside the live event stream, with bounded traffic, resize support, audit metadata, and automatic sandbox cleanup.

### Changed

- Official runtime image selection now defaults to the Aliyun ACR channel, while jobs continue to freeze governed immutable image digests.
- Production deployment guidance and runtime configuration now reflect the current provider, gateway, object-storage, and image-channel behavior.
- GitHub Releases now publish the exact validated version section from this changelog and fail before image builds when tag or compare-link metadata is inconsistent.
- Runtime image size budgets now account for the governed Codex and OpenCode native payloads while retaining explicit CI-enforced limits for base, audit, and Kali images.

### Fixed

- Hardened runtime control, task observability, semantic event fixtures, fake-mode semantic output, agent completion idempotence, and isolated Agent CLI home directories.
- Canvas viewports now re-fit after durable graph additions or removals without timer races, while preserving trace and focused-node behavior.

### Deployment / Upgrade Notes

- This release is identified by the immutable `v0.1.20` tag. Runtime image tags omit the `v` prefix; deployment can instead consume the published digest registry.
- The release workflow updates the bundled runtime registry and `deploy/.env.example` after the image catalog passes validation.

### Runtime Images

- The release workflow publishes and records the six official multi-architecture runtime image catalogs with inspected immutable digests and channel evidence.

## [0.1.19] - 2026-08-07

### Added

- Provider account settings and production deployment alignment were added.

### Changed

- Runtime image metadata and deployment image tags were synchronized for the release.

### Deployment / Upgrade Notes

- Product version is the immutable `v0.1.19` tag; image tags use `0.1.19` without the `v` prefix.

### Runtime Images

- The six-image runtime registry was published with multi-architecture digest metadata and release assets.

### Fixed

- CI skipped duplicate runtime-image smoke tests where the release pipeline already covered the same checks.

## [0.1.18] - 2026-08-07

### Fixed

- Restored the OpenHarmony vendored repository launcher checksum required by the runtime image build.

### Runtime Images

- The bundled runtime registry was synchronized for the `v0.1.18` release.

[0.5.6]: https://github.com/SummerSec/DeepSonar/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/SummerSec/DeepSonar/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/SummerSec/DeepSonar/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/SummerSec/DeepSonar/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/SummerSec/DeepSonar/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/SummerSec/DeepSonar/compare/v0.4.11...v0.5.1
[0.4.11]: https://github.com/SummerSec/DeepSonar/compare/v0.4.10...v0.4.11
[0.4.10]: https://github.com/SummerSec/DeepSonar/compare/v0.4.9...v0.4.10
[0.4.9]: https://github.com/SummerSec/DeepSonar/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/SummerSec/DeepSonar/compare/v0.4.7...v0.4.8
[0.4.7]: https://github.com/SummerSec/DeepSonar/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/SummerSec/DeepSonar/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/SummerSec/DeepSonar/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/SummerSec/DeepSonar/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/SummerSec/DeepSonar/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/SummerSec/DeepSonar/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/SummerSec/DeepSonar/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/SummerSec/DeepSonar/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/SummerSec/DeepSonar/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/SummerSec/DeepSonar/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/SummerSec/DeepSonar/compare/v0.2.11...v0.3.1
[0.2.11]: https://github.com/SummerSec/DeepSonar/compare/v0.2.10...v0.2.11
[0.2.10]: https://github.com/SummerSec/DeepSonar/compare/v0.2.9...v0.2.10
[0.2.9]: https://github.com/SummerSec/DeepSonar/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/SummerSec/DeepSonar/compare/v0.2.7...v0.2.8
[0.2.3]: https://github.com/SummerSec/DeepSonar/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/SummerSec/DeepSonar/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/SummerSec/DeepSonar/compare/v0.1.46...v0.2.1
[0.2.4]: https://github.com/SummerSec/DeepSonar/compare/v0.2.3...v0.2.4
[0.2.5]: https://github.com/SummerSec/DeepSonar/compare/v0.2.4...v0.2.5
[0.2.7]: https://github.com/SummerSec/DeepSonar/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/SummerSec/DeepSonar/compare/v0.2.5...v0.2.6
[0.1.46]: https://github.com/SummerSec/DeepSonar/compare/v0.1.45...v0.1.46
[0.1.45]: https://github.com/SummerSec/DeepSonar/compare/v0.1.44...v0.1.45
[0.1.44]: https://github.com/SummerSec/DeepSonar/compare/v0.1.43...v0.1.44
[0.1.43]: https://github.com/SummerSec/DeepSonar/compare/v0.1.42...v0.1.43
[0.1.42]: https://github.com/SummerSec/DeepSonar/compare/v0.1.41...v0.1.42
[0.1.41]: https://github.com/SummerSec/DeepSonar/compare/v0.1.40...v0.1.41
[0.1.40]: https://github.com/SummerSec/DeepSonar/compare/v0.1.39...v0.1.40
[0.1.39]: https://github.com/SummerSec/DeepSonar/compare/v0.1.38...v0.1.39
[0.1.38]: https://github.com/SummerSec/DeepSonar/compare/v0.1.37...v0.1.38
[0.1.37]: https://github.com/SummerSec/DeepSonar/compare/v0.1.36...v0.1.37
[0.1.35]: https://github.com/SummerSec/DeepSonar/compare/v0.1.34...v0.1.35
[0.1.34]: https://github.com/SummerSec/DeepSonar/compare/v0.1.33...v0.1.34
[0.1.24]: https://github.com/SummerSec/DeepSonar/compare/v0.1.23...v0.1.24
[0.1.33]: https://github.com/SummerSec/DeepSonar/compare/v0.1.32...v0.1.33
[0.1.31]: https://github.com/SummerSec/DeepSonar/compare/v0.1.30...v0.1.31
[0.1.30]: https://github.com/SummerSec/DeepSonar/compare/v0.1.29...v0.1.30
[0.1.29]: https://github.com/SummerSec/DeepSonar/compare/v0.1.28...v0.1.29
[0.1.28]: https://github.com/SummerSec/DeepSonar/compare/v0.1.27...v0.1.28
[0.1.27]: https://github.com/SummerSec/DeepSonar/compare/v0.1.26...v0.1.27
[0.1.26]: https://github.com/SummerSec/DeepSonar/compare/v0.1.25...v0.1.26
[0.1.25]: https://github.com/SummerSec/DeepSonar/compare/v0.1.24...v0.1.25
[0.1.23]: https://github.com/SummerSec/DeepSonar/compare/v0.1.22...v0.1.23
[0.1.21]: https://github.com/SummerSec/DeepSonar/compare/v0.1.20...v0.1.21
[0.1.20]: https://github.com/SummerSec/DeepSonar/compare/v0.1.19...v0.1.20
[0.1.19]: https://github.com/SummerSec/DeepSonar/compare/v0.1.18...v0.1.19
[0.1.18]: https://github.com/SummerSec/DeepSonar/compare/v0.1.17...v0.1.18

[0.6.0]: https://github.com/SummerSec/DeepSonar/compare/v0.5.6...v0.6.0

[0.6.1]: https://github.com/SummerSec/DeepSonar/compare/v0.6.0...v0.6.1

[0.6.2]: https://github.com/SummerSec/DeepSonar/compare/v0.6.1...v0.6.2

[0.6.3]: https://github.com/SummerSec/DeepSonar/compare/v0.6.2...v0.6.3

[0.6.4]: https://github.com/SummerSec/DeepSonar/compare/v0.6.3...v0.6.4

[0.6.5]: https://github.com/SummerSec/DeepSonar/compare/v0.6.4...v0.6.5
[0.6.6]: https://github.com/SummerSec/DeepSonar/compare/v0.6.5...v0.6.6
[0.6.7]: https://github.com/SummerSec/DeepSonar/compare/v0.6.6...v0.6.7
[0.6.8]: https://github.com/SummerSec/DeepSonar/compare/v0.6.7...v0.6.8
[0.6.9]: https://github.com/SummerSec/DeepSonar/compare/v0.6.8...v0.6.9
[0.6.10]: https://github.com/SummerSec/DeepSonar/compare/v0.6.9...v0.6.10
[0.6.11]: https://github.com/SummerSec/DeepSonar/compare/v0.6.10...v0.6.11
[0.6.12]: https://github.com/SummerSec/DeepSonar/compare/v0.6.11...v0.6.12

[0.6.13]: https://github.com/SummerSec/DeepSonar/compare/v0.6.12...v0.6.13

[0.6.14]: https://github.com/SummerSec/DeepSonar/compare/v0.6.13...v0.6.14

[0.6.15]: https://github.com/SummerSec/DeepSonar/compare/v0.6.14...v0.6.15

[0.6.16]: https://github.com/SummerSec/DeepSonar/compare/v0.6.15...v0.6.16
[0.6.17]: https://github.com/SummerSec/DeepSonar/compare/v0.6.16...v0.6.17
[0.6.18]: https://github.com/SummerSec/DeepSonar/compare/v0.6.17...v0.6.18
[0.6.19]: https://github.com/SummerSec/DeepSonar/compare/v0.6.18...v0.6.19
[0.6.20]: https://github.com/SummerSec/DeepSonar/compare/v0.6.19...v0.6.20
[0.6.21]: https://github.com/SummerSec/DeepSonar/compare/v0.6.20...v0.6.21
[0.6.22]: https://github.com/SummerSec/DeepSonar/compare/v0.6.21...v0.6.22
[0.6.23]: https://github.com/SummerSec/DeepSonar/compare/v0.6.22...v0.6.23

[0.6.24]: https://github.com/SummerSec/DeepSonar/compare/v0.6.23...v0.6.24
[0.6.25]: https://github.com/SummerSec/DeepSonar/compare/v0.6.24...v0.6.25
[0.6.26]: https://github.com/SummerSec/DeepSonar/compare/v0.6.25...v0.6.26
[0.6.27]: https://github.com/SummerSec/DeepSonar/compare/v0.6.26...v0.6.27
[0.6.28]: https://github.com/SummerSec/DeepSonar/compare/v0.6.27...v0.6.28
[0.6.29]: https://github.com/SummerSec/DeepSonar/compare/v0.6.28...v0.6.29
[0.6.30]: https://github.com/SummerSec/DeepSonar/compare/v0.6.29...v0.6.30
[0.7.1]: https://github.com/SummerSec/DeepSonar/compare/v0.6.30...v0.7.1
[0.7.2]: https://github.com/SummerSec/DeepSonar/compare/v0.7.1...v0.7.2
[0.7.3]: https://github.com/SummerSec/DeepSonar/compare/v0.7.2...v0.7.3
[0.7.4]: https://github.com/SummerSec/DeepSonar/compare/v0.7.3...v0.7.4
[0.7.5]: https://github.com/SummerSec/DeepSonar/compare/v0.7.4...v0.7.5
[0.7.6]: https://github.com/SummerSec/DeepSonar/compare/v0.7.5...v0.7.6
[0.7.7]: https://github.com/SummerSec/DeepSonar/compare/v0.7.6...v0.7.7
[0.8.0]: https://github.com/SummerSec/DeepSonar/compare/v0.7.7...v0.8.0
[0.8.1]: https://github.com/SummerSec/DeepSonar/compare/v0.8.0...v0.8.1
[0.8.2]: https://github.com/SummerSec/DeepSonar/compare/v0.8.1...v0.8.2
[0.8.3]: https://github.com/SummerSec/DeepSonar/compare/v0.8.2...v0.8.3
[0.8.4]: https://github.com/SummerSec/DeepSonar/compare/v0.8.3...v0.8.4
[0.8.5]: https://github.com/SummerSec/DeepSonar/compare/v0.8.4...v0.8.5
[0.8.6]: https://github.com/SummerSec/DeepSonar/compare/v0.8.5...v0.8.6
[0.8.7]: https://github.com/SummerSec/DeepSonar/compare/v0.8.6...v0.8.7
[0.8.8]: https://github.com/SummerSec/DeepSonar/compare/v0.8.7...v0.8.8
[0.8.10]: https://github.com/SummerSec/DeepSonar/compare/v0.8.9...v0.8.10
[0.8.9]: https://github.com/SummerSec/DeepSonar/compare/v0.8.8...v0.8.9
[0.8.11]: https://github.com/SummerSec/DeepSonar/compare/v0.8.10...v0.8.11
[0.8.12]: https://github.com/SummerSec/DeepSonar/compare/v0.8.11...v0.8.12
[0.8.13]: https://github.com/SummerSec/DeepSonar/compare/v0.8.12...v0.8.13
[0.8.14]: https://github.com/SummerSec/DeepSonar/compare/v0.8.13...v0.8.14
[0.9.0]: https://github.com/SummerSec/DeepSonar/compare/v0.8.14...v0.9.0
[0.9.1]: https://github.com/SummerSec/DeepSonar/compare/v0.9.0...v0.9.1
[0.10.0]: https://github.com/SummerSec/DeepSonar/compare/v0.9.1...v0.10.0
[0.10.1]: https://github.com/SummerSec/DeepSonar/compare/v0.10.0...v0.10.1
[0.10.2]: https://github.com/SummerSec/DeepSonar/compare/v0.10.1...v0.10.2
[0.10.3]: https://github.com/SummerSec/DeepSonar/compare/v0.10.2...v0.10.3
[0.10.4]: https://github.com/SummerSec/DeepSonar/compare/v0.10.3...v0.10.4
[0.10.5]: https://github.com/SummerSec/DeepSonar/compare/v0.10.4...v0.10.5
[0.10.6]: https://github.com/SummerSec/DeepSonar/compare/v0.10.5...v0.10.6
[0.10.7]: https://github.com/SummerSec/DeepSonar/compare/v0.10.6...v0.10.7
[0.10.8]: https://github.com/SummerSec/DeepSonar/compare/v0.10.7...v0.10.8
[0.11.0]: https://github.com/SummerSec/DeepSonar/compare/v0.10.8...v0.11.0
[0.11.1]: https://github.com/SummerSec/DeepSonar/compare/v0.11.0...v0.11.1
[0.11.2]: https://github.com/SummerSec/DeepSonar/compare/v0.11.1...v0.11.2
[0.11.3]: https://github.com/SummerSec/DeepSonar/compare/v0.11.2...v0.11.3

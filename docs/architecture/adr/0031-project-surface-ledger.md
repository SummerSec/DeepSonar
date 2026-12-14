# 0031. 项目级目标对象台账采用对象观测分离、证据硬门槛与读时基线比对

> 状态：**提议**（2026-12-14 已在 #1631 锁定核心架构边界；尚未进入实现与工程验收，不得作为已落地能力引用）
> 决策日期：2026-12-14
> 同步日期：2026-12-14
> 来源：#1631 / #1579 / [`database/schema.sql`](../../../database/schema.sql) / [`coverage.ts`](../../../packages/shared-types/src/coverage.ts)
> 关联需求：FR-CANVAS-005、FR-CTRL-001、FR-CTRL-009、NFR-UX-001、CON-002、CON-003、CON-009

## 背景

1. 当前 DeepSonar 的三类持久化层之间存在空白——缺少**跨任务、结构化、按项目持续演进的受测对象台账**：
   - `canvas_nodes`（Fact）与 `canvas_coverage_items`（[ADR 0029](0029-coverage-frontier-and-convergence-mode.md)、[`schema.sql`](../../../database/schema.sql)）严格绑定单张画布；任务重试时 [`wipeCanvasRuntimeData`](../../../apps/scheduler/src/domains/project-task/routes.ts) 会清空 `canvas_coverage_items`、`canvas_nodes`、`events` 与 `jobs`，历史暴露面不会进入新任务工作面。
   - `project_knowledge`（[项目知识专题](../../PROJECT_KNOWLEDGE.md)）面向精炼规律与经验（单条上限 4 KiB），走渐进检索与用后评价，不适合存储成百上千条端点、代码单元、二进制符号或客户端组件记录。
   - `shared_assets`（[`schema.sql`](../../../database/schema.sql)）存储不可变版本化大文件，多 Worker 并发写零散清单文件时无法按对象原子去重、结构化筛选或追踪基线时效。
2. 现有代码中还存在 3 处前置架构约束必须在设计阶段显式收口：
   - `canvas_coverage_items.surface_kind`（[`coverage.ts`](../../../packages/shared-types/src/coverage.ts)）已定义 6 类枚举（`endpoint`、`module`、`boundary`、`role_matrix`、`asset`、`other`），项目台账不得另建第二套近义分类体系（CON-002）。
   - `events.job_id` 为 `NOT NULL` 且随 `wipeCanvasRuntimeData` 清空，长期不可变审计须使用带 `append-only` 触发器的 `audit_logs`；同理，观测表引用 `canvas_nodes` 与 `jobs` 时必须防御 `ON DELETE SET NULL` 与表级 `CHECK` 冲突。
   - Web 前端 [`ProjectDataPage.tsx`](../../../apps/web/src/pages/ProjectDataPage.tsx) 当前仅承载 `.deepsonarpack` 导入导出，共享资产面板 [`SharedAssetsPanel.tsx`](../../../apps/web/src/SharedAssetsPanel.tsx) 位于 [`SettingsPanel.tsx`](../../../apps/web/src/SettingsPanel.tsx) 的 `assets` 子页签，一级导航已有 7 个页签（[`ProjectLayout.tsx`](../../../apps/web/src/pages/ProjectLayout.tsx)）。

## 决策

我们决定把项目级目标对象台账建设为「**对象与观测分离 + 证据硬门槛 + 读时基线比对 + 复用既有内核设施**」的最小端到端领域子系统，严格遵守以下规则：

### 1. 四条不可妥协原则

- **身份与属性分离**：所有外键引用不可变内部主键 `project_surfaces.id`（UUID），不得引用 `canonical_key`。`canonical_key` 只承载规范化身份，由 `@deepsonar/shared-types` 规范化器确定性计算，不承载行号、地址等易变属性。
- **去重感知，不自动模糊合并**：跨视角对象不得凭弱名称或弱锚点自动合并；强标识冲突必须拒绝覆盖并写入冲突审计，不设人工审核队列。
- **证据是写入硬门槛**：每次写入必须在内核事务内验证当前项目/画布的合法 `Fact` 或 `shared_asset` 证据归属；缺证据或字段不合规直接返回 `RepairFeedback` 供 Agent 同会话修正（FR-CTRL-001），不建候选审核表。
- **测试结论永不回写台账**：`untested` / `in_progress` / `tested` / `blocked` / `ruled_out` 严格留在单画布 `canvas_coverage_items`（FR-CANVAS-005）。新画布从台账拉取对象初始化覆盖条目时，初始状态必须强制为 `untested`，不得绕过 `goal_review` 与独立技术 `Verify` 硬门。

### 2. 最小两表模型与可选二期关系表（唯一基线）

落地时直接修改 [`database/schema.sql`](../../../database/schema.sql) 唯一基线，并按 [ADR 0002](0002-schema-baseline.md)（CON-003）递增 [`SCHEMA_VERSION`](../../../apps/scheduler/src/schema-version.ts)（当前为 `91`）与执行受控 `pnpm db:rebuild`，不编写增量 migration。全表统一使用 `jobs` 与 `canvases` 命名体系：

1. **`project_surfaces`（稳定对象骨架）**：
   - 定列：`id`（UUID 主键）、`project_id`（`ON DELETE CASCADE`）、`object_kind`、`canonical_key`、`identity_strength`、`anchor_kind`、`title`、`tags_json`、`latest_observation_id`、`lifecycle_status`（`active` / `stale` / `retired`）、`first_seen_at`、`last_seen_at`、`created_by_job_id`（`REFERENCES jobs(id) ON DELETE SET NULL`）。
   - 唯一约束：`UNIQUE (project_id, object_kind, canonical_key)`，**不包含** `discovery_mode` 与 `baseline_ref`。
   - 主表仅执行插入与 `last_seen_at` / 投影字段（`title`、`tags_json`、`latest_observation_id`）维护，不得在冲突时静默覆盖 `canonical_key` 或降级 `identity_strength`。
2. **`project_surface_observations`（只追加观测、视角、基线与证据绑定）**：
   - 定列：`id`（UUID 主键）、`surface_id`（`REFERENCES project_surfaces(id) ON DELETE CASCADE`）、`project_id`（`ON DELETE CASCADE`）、`source_job_id`（`REFERENCES jobs(id) ON DELETE SET NULL`）、`canvas_id`（`text` 溯源）、`idempotency_key`（`NOT NULL`）、`created_by_role`、`discovery_mode`（`blackbox` / `whitebox` / `graybox`）、`baseline_ref`、`observation_kind`（`positive` / `negative`）、`evidence_kind`（`fact` / `shared_asset`，`NOT NULL`）、`evidence_ref_text`（不可变写入期引用快照，`NOT NULL`）、`evidence_fact_id`（`REFERENCES canvas_nodes(id) ON DELETE SET NULL`）、`evidence_shared_asset_id`（`REFERENCES shared_assets(id) ON DELETE SET NULL`）、`attributes_json`、`preconditions_json`、`observed_at`。
   - 索引与幂等：`(surface_id, observed_at DESC)`、`(project_id, baseline_ref)`，以及 `UNIQUE (source_job_id, idempotency_key) WHERE source_job_id IS NOT NULL`（FR-CTRL-009），防止传输重试重复追加。
   - **防御 `wipeCanvasRuntimeData` 级联违例**：不得设置会因 `ON DELETE SET NULL` 失败的表级 `CHECK (evidence_fact_id IS NOT NULL OR evidence_shared_asset_id IS NOT NULL)`；证据存在性与归属由写入事务强校验，并通过不可变 `evidence_kind` 与 `evidence_ref_text` 保留画布重试后的长期溯源（CON-009）。
3. **`project_surface_relations`（可选二期）**：
   - 仅存显式有向关联边（`same_as`、`maps_to`、`exposes`、`depends_on`），带 `confidence`、`evidence_kind`、`evidence_ref_text`、`evidence_fact_id`（`ON DELETE SET NULL`）与 `source_job_id`（`ON DELETE SET NULL`）。系统不得自动建立 `same_as`。

### 3. 统一分类、代码层规范化与分层锚点

- **统一 6 类 `object_kind`**：同步替换 `canvas_coverage_items.surface_kind` 为同一枚举（不保留旧枚举兼容层，遵循 [ADR 0001](0001-no-backward-compatibility.md)）：
  - `network_endpoint`：域名、主机、端口、服务、HTTP / RPC / GraphQL / WebSocket 端点；
  - `code_unit`：源码模块、文件、路由处理器、入口函数、高危 Sink（以仓库、相对路径与逻辑符号定键，行号放 `attributes_json`）；
  - `binary_symbol`：镜像段、导出函数、IOCTL、协议消息、IPC 入口；
  - `client_component`：Android / iOS / OpenHarmony / 桌面端 Ability、Activity、DeepLink、WebView、Bridge、权限配置面；
  - `trust_boundary`：角色 / 租户矩阵、跨进程 / 跨服务边界、凭证流转与鉴权检查点（按显式威胁模型声明建模，普通扫描器不得自动生成）；
  - `other`：承接暂时无法归入上述 5 类的受测对象。
- **代码层类型定义**：`object_kind`、按类型约束的结构化定位规范化器、`identity_strength` 规则与属性白名单全部定义在 `@deepsonar/shared-types` 代码层，不建数据库 `surface_type_registry` 表与离线回填器。
- **领域无关 `identity_strength` 三档枚举**：主表使用 `strong` / `baseline_bound` / `weak`，具体锚点机制写入 `anchor_kind`（如 `normalized_url`、`repo_symbol`、`content_fingerprint`、`export_symbol`、`binary_offset`、`component_id`、`explicit_boundary`、`custom`）。二进制领域不强求内核反汇编：有内容指纹或导出符号时标注 `strong`，仅具备 `binary_sha256` 加段偏移时标注 `baseline_bound` 照常落账。

### 4. 写入治理、冲突边界、读时比对与双路审计

- **授权工作角色直写**：授权侦察、白盒、逆向等 Worker 直接调用受治理 Control API `record_surface_observation`（经 shared Zod、宿主 handler、应用事务三层校验），不经 Orchestrator 收尾汇总，确保任务超时或预算耗尽时已写观测不丢失。`verify` 与 `report` 系统角色无写权限。
- **冲突与 `retired` 保护**：
  - 同一主键试图把 `identity_strength` 从 `strong` 降级为 `weak`，或同主键不可变指纹属性与原记录不兼容时，必须拒绝覆盖，写入冲突审计并返回 `RepairFeedback`。
  - `retired` 对象收到正向观测时，必须拒绝静默复活并返回 `RepairFeedback`；仅人工管理操作可恢复为 `active`。
- **读时三态比对（不建事件总线与后台 TTL）**：查询时比对对象最新观测 `baseline_ref` 与当前 Job 冻结 `target_environment` / 基线，动态返回 `matched` / `changed`（提示需复测）/ `unknown`，不得自动将数据库中的 `lifecycle_status` 改为 `stale`。仅在取得明确负向证据（`observation_kind = negative`）或人工操作时变更 `lifecycle_status`。
- **双路审计（不建 `surface_state_history`）**：
  - Job 内写入流与传输重试幂等复用 `events` 与 `event_dedup`（[ADR 0005](0005-event-evidence-stream.md)）；
  - 跨任务长期不可变审计（`surface.created`、`conflict.rejected`、`status.changed`、人工归档 / 恢复）写入带 `append-only` 触发器的 `audit_logs`，不受 `wipeCanvasRuntimeData` 清空影响。

### 5. 前端信息架构与分阶段落地

- **前端落点（NFR-UX-001）**：复用项目「数据」页（[`ProjectDataPage.tsx`](../../../apps/web/src/pages/ProjectDataPage.tsx)），拆分为三个子页签——**「目标台账」「共享资产」「导入导出」**（将原位于 [`SettingsPanel.tsx`](../../../apps/web/src/SettingsPanel.tsx) `assets` 子页签的 [`SharedAssetsPanel.tsx`](../../../apps/web/src/SharedAssetsPanel.tsx) 迁入），保持项目一级导航 7 个页签不变。
- **分阶段交付**：
  - **Phase 0**：本 ADR 评审定稿；`@deepsonar/shared-types` 统一 6 类 `object_kind` / `surface_kind` 与规范化器；更新 `database/schema.sql` 基线与 Control / Management API 契约。
  - **Phase 1**：黑盒 `network_endpoint` 单场景端到端闭环（Worker 直写、读时基线比对拉取候选、缺证据与冲突 `RepairFeedback`、`verify`/`report` 写拒绝、`events`/`audit_logs` 双路审计、项目「数据」页三子页签）。
  - **Phase 2**：多视角观测归并、`code_unit` 与 `binary_symbol`（含 `baseline_bound` 锚点）及可选 `project_surface_relations`。
  - **Phase 3**：`trust_boundary` 显式威胁模型声明治理，依据实测数据评估是否扩展。

## 状态

2026-12-14：**提议**。核心边界、5 项开放问题与 2 项收尾决策已在 #1631 由用户确认；尚未进入代码实现，待 Phase 0 随共享契约、Schema 基线与行为测试一并评审合入后转为「已采纳」。

## 后果

- **正面**：
  - 补齐多轮白盒、黑盒与灰盒任务的结构化对象基线，减少重复测绘与零散共享资产文件泛滥，且任务中断不丢失已落账观测；
  - 复用 `events`、`event_dedup`、`audit_logs` 与 `RepairFeedback`，零新增人工审核队列、零后台自动整理器、零数据库元模型，显著控制认知与维护成本（NFR-UX-001）；
  - 规避 `wipeCanvasRuntimeData` 级联约束违例与长期审计丢失风险。
- **负面 / 代价**：
  - 落地时需递增 `SCHEMA_VERSION` 并对非空旧库执行受控 `pnpm db:rebuild`（[ADR 0002](0002-schema-baseline.md)），同时同步切换 `canvas_coverage_items.surface_kind` 枚举；
  - 仅依赖 `binary_offset`（`baseline_bound`）的剥离二进制对象跨构建版本不会自动关联，需由适配器提供强指纹或人工 / 后续任务显式建立关系；
  - 真实模型在跨任务召回率与重复探索降本上的收益在独立基准实测前保持 `unknown`。
- **验收**：
  - 文档阶段：`pnpm ci:unit:docs-freshness` 验证 ADR 索引、状态头、相对链接与需求 ID 完整性；
  - 实现阶段必须覆盖以下隔离行为与集成回归（具体脚本随 Phase 0/1 接线）：授权 Worker 直写与 `verify`/`report` 拒绝、缺证据 / 弱降级 / 指纹冲突 / `retired` 静默复活的 `RepairFeedback` 修正闭环、传输重试 `idempotency_key` 幂等、同对象多视角单主表多观测、读时三态基线比对不写库、`wipeCanvasRuntimeData` 清空画布后既有台账观测与 `audit_logs` 完整保留、以及「数据」页三子页签前端测试。

## 替代方案

- **扩展 `canvas_coverage_items` 承载项目级对象**：与「画布运行态随重试清空」和「项目对象长期演进」两种生命周期冲突，容易导致测试结论污染后续任务，拒绝。
- **引入 6 表方案（含 `surface_candidates`、`surface_state_history`、`surface_type_registry`）与 `pending_review` 人工审核队列**：将弱锚点、缺证据与疑似重复全部推给人工审批，违背 NFR-UX-001 注意力原则与无人值守目标；数据库元模型与离线迁移回填违背 [ADR 0001](0001-no-backward-compatibility.md)；审计历史与事件流重复造轮子，拒绝。
- **仅允许 Orchestrator 在任务收尾汇总写入台账**：受 Hub 上下文预算限制且任务中途超时或预算耗尽时会丢失 Worker 已核实的测绘成果，拒绝。
- **将黑盒端点与白盒代码单元强行合并为单一主表行，或按纯时间 TTL / 事件总线自动标 `stale`**：跨视角对象属多对多关系且失效条件不同；局部定向审计未复现不代表目标下线，自动标旧易引入误判与后台运维负担，拒绝。
- **新增项目一级「资产」页签**：会使项目顶栏一级导航膨胀至 8 项且与「数据」页职能割裂，拒绝；改为复用「数据」页并拆分为三个子页签。

# 0031. 项目级目标对象台账采用对象观测分离、版本固定证据与读时基线比对

> 状态：**提议**（2026-12-15 已按 #1631 与 #1635 评审修订并同步 #1632 前端基线；2026-12-30 记录 #2016 项目数据三视图落地进展；尚未进入本 ADR 两表实现与工程验收，不得作为已落地能力引用）
> 决策日期：2026-12-14（2026-12-15 提议态修订）
> 同步日期：2026-12-30
> 来源：#1631 / #1635 / #1632 / #1579 / [`database/schema.sql`](../../../database/schema.sql) / [`coverage.ts`](../../../packages/shared-types/src/coverage.ts) / [`ProjectDataPage.tsx`](../../../apps/web/src/pages/ProjectDataPage.tsx)
> 关联需求：FR-CANVAS-005、FR-CTRL-001、FR-CTRL-009、FR-ASSET-001、FR-ASSET-003、NFR-UX-001、CON-002、CON-003、CON-009

## 背景

1. 当前 DeepSonar 的三类持久化层之间存在空白——缺少**跨任务、结构化、按项目持续演进的受测对象台账**：
   - `canvas_nodes`（Fact）与 `canvas_coverage_items`（[ADR 0029](0029-coverage-frontier-and-convergence-mode.md)、[`schema.sql`](../../../database/schema.sql)）严格绑定单张画布；任务重试时 [`wipeCanvasRuntimeData`](../../../apps/scheduler/src/domains/project-task/routes.ts) 会清空 `canvas_coverage_items`、`canvas_nodes`、`events` 与 `jobs`，历史暴露面不会进入新任务工作面。
   - `project_knowledge`（[项目知识专题](../../PROJECT_KNOWLEDGE.md)）面向精炼规律与经验（单条上限 4 KiB），走渐进检索与用后评价，不适合存储成百上千条端点、代码单元、二进制符号或客户端组件记录。
   - `shared_assets`（[`schema.sql`](../../../database/schema.sql)）存储不可变版本化大文件，多 Worker 并发写零散清单文件时无法按对象原子去重、结构化筛选或追踪基线时效。
2. 现有代码与 #1632 / #1635 之后的事实约束必须在设计阶段显式收口：
   - `canvas_coverage_items.surface_kind`（[`coverage.ts`](../../../packages/shared-types/src/coverage.ts)）已定义 6 类覆盖维度枚举（`endpoint`、`module`、`boundary`、`role_matrix`、`asset`、`other`），描述的是「本轮任务要覆盖什么维度」，与项目台账描述「受测对象是什么实体」属于不同建模层且呈多对多关系；强行替换既有枚举既混淆概念，也会对非空旧库覆盖记录引入不可逆映射风险。
   - `shared_assets` 与 `shared_asset_versions` / `shared_asset_blobs`（[`schema.sql`](../../../database/schema.sql)）采用逻辑资产与不可变版本分离模型，且 #1632 已支持 `PATCH` 追加新版本及归档 / 删除；仅保存 `shared_assets.id` 会随 `current_version` 漂移，无法证明观测当时依据的具体内容。
   - `events.job_id` 为 `NOT NULL` 且随 `wipeCanvasRuntimeData` 清空，长期不可变审计须使用带 `append-only` 触发器的 `audit_logs`；观测表引用 `canvas_nodes`、`shared_asset_versions` 与 `jobs` 时必须防御 `ON DELETE SET NULL` 与表级 `CHECK` 冲突，并参照 [`schema.sql`](../../../database/schema.sql) 中 `project_knowledge_versions` 的复合外键约束防止跨项目写入。
   - Web 前端在 #1632 合入后，[`ProjectDataPage.tsx`](../../../apps/web/src/pages/ProjectDataPage.tsx) 已直接承载项目共享资产（[`SharedAssetsPanel.tsx`](../../../apps/web/src/SharedAssetsPanel.tsx)），`.deepsonarpack` 导入导出已独立至 [`ProjectTransferPage.tsx`](../../../apps/web/src/pages/ProjectTransferPage.tsx)，项目一级导航（[`ProjectLayout.tsx`](../../../apps/web/src/pages/ProjectLayout.tsx)）当前共有 8 个页签（任务、账本、报告、审计、数据、知识、导入导出、设置）。

## 决策

我们决定把项目级目标对象台账建设为「**稳定对象 + 只追加观测 + 版本固定证据与独立判权 + 读时环境/基线筛选**」的最小端到端领域子系统，严格遵守以下规则：

### 1. 五条不可妥协原则

- **身份与属性分离**：所有外键引用不可变内部主键 `project_surfaces.id`（UUID），不得引用 `canonical_key`。`canonical_key` 只承载规范化身份，由 `@deepsonar/shared-types` 规范化器确定性计算，不承载行号、地址、基线哈希或证据摘要等观测期信息。
- **分类分别定义，按需关联**：台账 `project_surfaces.object_kind` 描述对象实体，画布 `canvas_coverage_items.surface_kind` 描述单轮覆盖维度；保留既有 `surface_kind` 枚举不变，不为新增台账改写旧画布或迁移旧覆盖记录。
- **去重感知，不自动模糊合并**：跨视角对象与缺乏稳定规范化标识的对象（含 `other` 与弱锚点）不得自动归并；强标识冲突必须拒绝覆盖并写入冲突审计，不设人工审核队列。
- **证据版本固定与可复查区分**：每次写入必须在内核事务内校验证据归属并固化不可变证据引用与内容摘要（共享资产必须固定到具体 `shared_asset_versions` 版本与 `content_sha256`，不得追随 `current_version`）；缺证据、跨项目或字段不合规直接返回 `RepairFeedback` 供 Agent 同会话修正（FR-CTRL-001），不建候选审核表。读取时必须按所引用版本独立判定可见性，明确区分「原证据可复查（`verifiable`）」与「仅留历史引用（`reference_only`）」。
- **测试结论永不回写台账**：`untested` / `in_progress` / `tested` / `blocked` / `ruled_out` 严格留在单画布 `canvas_coverage_items`（FR-CANVAS-005）。历史观测不得替新任务写入或关闭覆盖结论；新画布从台账拉取对象初始化覆盖条目时，初始状态必须强制为 `untested`，不得绕过 `goal_review` 与独立技术 `Verify` 硬门。

### 2. 最小两表模型与可选二期关系表（唯一基线）

落地时直接修改 [`database/schema.sql`](../../../database/schema.sql) 唯一基线，按 [ADR 0002](0002-schema-baseline.md)（CON-003）递增 [`SCHEMA_VERSION`](../../../apps/scheduler/src/schema-version.ts) 并通过 schema 版本守卫与受控 `pnpm db:rebuild`，不编写增量 migration。全表统一使用 `jobs` 与 `canvases` 命名体系：

1. **`project_surfaces`（稳定对象骨架）**：
   - 定列：`id`（UUID 主键）、`project_id`（`REFERENCES projects(id) ON DELETE CASCADE`）、`object_kind`、`canonical_key`、`identity_strength`、`anchor_kind`、`title`、`tags_json`、`lifecycle_status`（`active` / `stale` / `retired`）、`first_seen_at`、`last_seen_at`、`created_by_job_id`（`REFERENCES jobs(id) ON DELETE SET NULL`）。
   - **首版不设全局 `latest_observation_id` 指针**：多环境、多基线与版本级独立判权场景下，主表单一全局指针既引入并发写热点，也会在较新观测无权可见时遮蔽仍有权查看的旧版观测；最新有效观测改为读时在匹配范围与权限内筛选。
   - 唯一约束：`UNIQUE (project_id, id)`（供观测表复合外键引用防串项目）与 `UNIQUE (project_id, object_kind, canonical_key)`（**不包含** `discovery_mode`、`baseline_ref` 与 `evidence_digest`）。
   - 主表仅执行插入与 `last_seen_at` / 投影字段（`title`、`tags_json`）维护，不得在冲突时静默覆盖 `canonical_key` 或降级 `identity_strength`。
2. **`project_surface_observations`（只追加观测、基线与版本固定证据绑定）**：
   - 定列：`id`（UUID 主键）、`project_id`（`NOT NULL`）、`surface_id`（`NOT NULL`）、`source_job_id`（`REFERENCES jobs(id) ON DELETE SET NULL`）、`canvas_id`（`text` 溯源）、`idempotency_key`（`NOT NULL`）、`created_by_role`、`discovery_mode`（`blackbox` / `whitebox` / `graybox`）、`environment_ref`（可空目标环境标识，对应冻结 `target_environment`）、`baseline_ref`（可空目标基线标识，如源码 commit SHA、APK/HAP digest、镜像 digest 或观测批次；回答「在哪一版目标上观察到」）、`observation_kind`（`positive` / `negative`）、`evidence_kind`（`fact` / `shared_asset`，`NOT NULL`）、`evidence_ref_text`（不可变写入期引用快照，`NOT NULL`）、`evidence_digest`（不可变写入期内容摘要 SHA-256，`NOT NULL`；回答「依据的是哪一份证据内容」，与 `baseline_ref` 严格分离）、`evidence_fact_id`（`REFERENCES canvas_nodes(id) ON DELETE SET NULL`）、`evidence_shared_asset_version_id`（`REFERENCES shared_asset_versions(id) ON DELETE SET NULL`；固定指向具体不可变版本而非可变逻辑资产当前版）、`attributes_json`、`preconditions_json`、`observed_at`。
   - **跨项目数据库级约束**：声明复合外键 `FOREIGN KEY (project_id, surface_id) REFERENCES project_surfaces (project_id, id) ON DELETE CASCADE`（参照 `project_knowledge_versions` 的同构模式），从数据库层阻止观测串项目绑定；写入事务同时校验 `source_job_id`、证据 Fact 或共享资产版本归属当前项目与有效授权范围。
   - 索引与幂等：`(surface_id, observed_at DESC, id DESC)`、`(project_id, environment_ref, baseline_ref)`，以及 `UNIQUE (source_job_id, idempotency_key) WHERE source_job_id IS NOT NULL`（FR-CTRL-009），防止传输重试重复追加。
   - **防御 `wipeCanvasRuntimeData` 与资产清理级联违例**：不得设置会因 `ON DELETE SET NULL` 失败的表级 `CHECK (evidence_fact_id IS NOT NULL OR evidence_shared_asset_version_id IS NOT NULL)`；证据存在性与归属由写入事务强校验，并在原件清除后通过不可变 `evidence_kind`、`evidence_ref_text` 与 `evidence_digest` 保留受权历史引用（CON-009）。
3. **`project_surface_relations`（可选二期，非首版前置）**：
   - 仅存显式有向关联边（`same_as`、`maps_to`、`exposes`、`depends_on`），同样通过 `project_id` 复合外键防跨项目连边，并附 `confidence`、`evidence_kind`、`evidence_ref_text`、`evidence_digest`、`evidence_fact_id`（`ON DELETE SET NULL`）、`evidence_shared_asset_version_id`（`ON DELETE SET NULL`）与 `source_job_id`（`ON DELETE SET NULL`）。系统不得自动建立 `same_as`。

### 3. 分类分离、代码层规范化与分层锚点

- **独立定义 6 类 `object_kind`，保留既有 `surface_kind`**：
  - `project_surfaces.object_kind` 描述受测对象实体，定义在 `@deepsonar/shared-types`：
    - `code_unit`：源码模块、文件、路由处理器、入口函数、高危 Sink（以仓库、相对路径与逻辑符号定键，行号放 `attributes_json`）；
    - `client_component`：Android / iOS / OpenHarmony / 桌面端 Ability、Activity、DeepLink、WebView、Bridge、权限配置面；
    - `network_endpoint`：域名、主机、端口、服务、HTTP / RPC / GraphQL / WebSocket 端点；
    - `binary_symbol`：镜像段、导出函数、IOCTL、协议消息、IPC 入口；
    - `trust_boundary`：角色 / 租户矩阵、跨进程 / 跨服务边界、凭证流转与鉴权检查点（按显式威胁模型声明建模，普通扫描器不得自动生成）；
    - `other`：未知对象类型兜底；缺乏稳定规范化标识时不得自动归并。
  - `canvas_coverage_items.surface_kind`（[`coverage.ts`](../../../packages/shared-types/src/coverage.ts)）保持现有 6 类覆盖维度枚举（`endpoint`、`module`、`boundary`、`role_matrix`、`asset`、`other`）不变；单个对象可按需关联多个覆盖项（如一个 `client_component` 同时关联登录流程与 `role_matrix` 覆盖项），单个覆盖项也可关联多个对象。旧画布覆盖记录无须迁移。
- **代码层类型定义**：`object_kind`、按类型约束的结构化定位规范化器、`identity_strength` 规则与属性白名单全部定义在 `@deepsonar/shared-types` 代码层，不建数据库 `surface_type_registry` 表与离线回填器。
- **领域无关 `identity_strength` 三档枚举**：主表使用 `strong` / `baseline_bound` / `weak`，具体锚点机制写入 `anchor_kind`（如 `repo_symbol`、`component_id`、`normalized_url`、`content_fingerprint`、`export_symbol`、`binary_offset`、`explicit_boundary`、`custom`）。二进制领域不强求内核反汇编：有内容指纹或导出符号时标注 `strong`，仅具备 `binary_sha256` 加段偏移时标注 `baseline_bound` 照常落账。

### 4. 写入治理、权限独立判断、读时筛选与双路审计

- **授权工作角色直写**：授权工作角色直接调用受治理 Control API `record_surface_observation`（经 shared Zod、宿主 handler、应用事务三层校验），不经 Orchestrator 收尾汇总，确保任务超时或预算耗尽时已写观测不丢失。`verify` 与 `report` 系统角色无写权限。
- **冲突与 `retired` 保护**：
  - 同一主键试图把 `identity_strength` 从 `strong` 降级为 `weak`，或同主键不可变指纹属性与原记录不兼容时，必须拒绝覆盖，写入冲突审计并返回 `RepairFeedback`。
  - `retired` 对象收到正向观测时，必须拒绝静默复活并返回 `RepairFeedback`；仅人工管理操作可恢复为 `active`。
- **版本级独立可见性与证据复查状态投影**：
  - 查询观测时，必须按其所引用的具体证据版本（特定 `shared_asset_versions` 行或 `canvas_nodes` Fact）独立判定调用方可见性（遵循 FR-ASSET-001 / FR-ASSET-003 范围与状态边界）。
  - 较新观测因引用不可见或已隔离（`quarantined`）版本而对当前调用方不可见时，**不得**抹掉或遮蔽调用方仍有权查看的旧版观测。
  - 查询响应必须显式区分两类证据状态（`evidence_verification_state`）：
    - `verifiable`：引用的原 Fact 仍存在且有权访问，或引用的 `shared_asset_versions` 与对应 `shared_asset_blobs` 存在、内容匹配固定 `evidence_digest` 且当前调用方有权读取该版本；
    - `reference_only`：原 Fact 已被画布重试清除、原共享资产版本已删除 / 不可复查，或调用方无权读取原件；此时仅返回权限允许的不可变历史引用字段，明确标示无法复查原文，**不得**显示为可验证原证据，也**不得**拿共享资产的 `current_version` 冒充原观测版本。
- **读时环境与基线优先筛选（不建事件总线与后台 TTL）**：
  - 查询时先匹配目标环境（`environment_ref`）与目标基线（`baseline_ref`），再在同一匹配范围内取最新有效观测；
  - 动态返回基线适用状态：`matched`（匹配）、`changed`（基线变更，提示需复测）或 `unknown`（缺乏可靠版本，明确标示「基线未知」）；
  - 一次任务未出现不代表对象下架，不得按时间 TTL 或缺失观测自动将数据库中的 `lifecycle_status` 改为 `stale` 或 `retired`；仅在取得明确负向证据（`observation_kind = negative`）或人工操作时变更 `lifecycle_status`。
- **双路审计（不建 `surface_state_history`）**：
  - Job 内写入流与传输重试幂等复用 `events` 与 `event_dedup`（[ADR 0005](0005-event-evidence-stream.md)）；
  - 跨任务长期不可变审计（`surface.created`、`conflict.rejected`、`status.changed`、人工归档 / 恢复）写入带 `append-only` 触发器的 `audit_logs`，不受 `wipeCanvasRuntimeData` 清空影响。

### 5. 前端信息架构与最小验收分阶段落地

- **前端落点（NFR-UX-001）**：遵循 #1632 落地后的现有页面结构，在项目「数据」页（[`ProjectDataPage.tsx`](../../../apps/web/src/pages/ProjectDataPage.tsx)）内增加**只读「目标台账」视图**（与现有 [`SharedAssetsPanel.tsx`](../../../apps/web/src/SharedAssetsPanel.tsx) 并列切换），**不搬动**共享资产入口或独立「导入导出」页（[`ProjectTransferPage.tsx`](../../../apps/web/src/pages/ProjectTransferPage.tsx)），保持项目一级导航（[`ProjectLayout.tsx`](../../../apps/web/src/pages/ProjectLayout.tsx)）现有 8 个页签不变。
- **分阶段交付**：
  - **Phase 0（契约与 Schema 基线）**：本 ADR 评审定稿；`@deepsonar/shared-types` 定义独立的 6 类 `object_kind`、结构化规范化器、`identity_strength` 与 `evidence_verification_state`（保留 `CoverageSurfaceKind` 原枚举不变）；更新 `database/schema.sql` 两表基线与 Control / Management API 契约。
  - **Phase 1（首版最小端到端验收：静态双样本）**：先做授权录入、只读查询与「数据」页只读台账视图，以**源码模块（`code_unit`）与客户端组件（`client_component`）两种静态样本**完成核心不变量闭环验收；不把自动归并、自动过期清理或关系图作为首版前置。
  - **Phase 2（多领域与多视角扩展）**：扩展 `network_endpoint`（黑盒 / 灰盒直写与读时基线比对拉取候选）与 `binary_symbol`（含 `baseline_bound` 锚点），按实测需求评估是否启用可选 `project_surface_relations`。
  - **Phase 3（显式威胁边界治理）**：`trust_boundary` 显式威胁模型声明治理，依据实测数据评估扩展需求。

## 状态

- 2026-12-14：**提议**。初版草案随 #1635（`923a29c9`）落盘，确立对象与观测分离、证据门槛与读时比对边界。
- 2026-12-15：**提议（修订）**。在 #1631 采纳 #1635 评审与补充评审的 4 项修正并同步 #1632 前端现状：保留 `canvas_coverage_items.surface_kind` 独立枚举、区分 `baseline_ref` 与 `evidence_digest` 并固定 `shared_asset_versions` 版本、增加 `(project_id, surface_id)` 复合外键并移除首版全局 `latest_observation_id`、在既有「数据」页增加只读台账视图并以 `code_unit` 与 `client_component` 静态双样本作为首版最小验收。尚未进入代码实现，待 Phase 0/1 随共享契约、Schema 基线与行为测试一并评审合入后转为「已采纳」。
- 2026-12-30：**提议（关联进展 #2016）**。`ProjectDataPage.tsx` 已升级为「复用工件 / 工作区快照 / 项目覆盖面」三视图工作台（`?view=assets|snapshots|coverage`，零 schema 变更，保持 `ProjectLayout.tsx` 8 个一级页签不变）。本 ADR 的两表对象台账尚未落地；后续根据实际跨任务对象台账需求，在「重开 #1631 推进 Phase 0/1」与「将本 ADR 置为已取代」之间显式决策。

## 后果

- **正面**：
  - 补齐多轮白盒、黑盒与灰盒任务的结构化对象基线，减少重复测绘与零散共享资产文件泛滥，且任务中断不丢失已落账观测；
  - 保留 `canvas_coverage_items.surface_kind` 独立定义，消除非空旧库覆盖枚举迁移与静默丢弃风险，保持单画布覆盖语义清晰；
  - 通过版本固定证据、独立内容摘要与复合外键消除证据漂移、越权遮蔽与跨项目误绑定风险；
  - 复用 `events`、`event_dedup`、`audit_logs`、`RepairFeedback` 与既有「数据」页结构，零新增人工审核队列、零后台自动整理器、零数据库元模型，显著控制认知与维护成本（NFR-UX-001）。
- **负面 / 代价**：
  - 落地时需递增 `SCHEMA_VERSION` 并对非空旧库执行受控 `pnpm db:rebuild`（[ADR 0002](0002-schema-baseline.md)）；
  - 台账 `object_kind` 与画布 `surface_kind` 两套枚举并存，需在共享契约与提示词中清晰区分「对象实体分类」与「覆盖维度分类」；
  - 首版取消全局 `latest_observation_id` 后，列表与范围最新观测依赖 `(surface_id, observed_at DESC, id DESC)` 索引与有界分页查询；
  - 仅依赖 `binary_offset`（`baseline_bound`）的剥离二进制对象跨构建版本不会自动关联，需由适配器提供强指纹或后续显式建立关系；
  - 真实模型在跨任务召回率与重复探索降本上的收益在独立基准实测前保持 `unknown`。
- **验收**：
  - 文档阶段：`pnpm ci:unit:docs-freshness` 与 `pnpm ci:unit:ci-routing` 验证 ADR 索引、状态头、相对链接、需求 ID 与文档路由完整性；
  - 首版（Phase 0/1）最小实现验收必须以 `code_unit` 与 `client_component` 静态双样本覆盖以下隔离行为与集成回归（具体脚本随实现接线）：
    1. 跨项目误绑定被数据库 `(project_id, surface_id)` 复合外键与事务校验拒绝；
    2. 同一对象写入新基线或新证据版本观测后，旧基线与旧证据不被覆盖；查询先匹配环境与基线再取同范围最新观测，缺可靠版本时明确标示 `unknown`；
    3. 共享资产更新至新版本后，旧观测仍固定引用原 `shared_asset_versions` 版本与 `content_sha256`；原 Fact 被 `wipeCanvasRuntimeData` 清除或原共享资产版本删除 / 无权访问后，查询明确标示 `reference_only` 且不以当前版本冒充，较新版本不可见时不抹掉仍有权查看的旧版；
    4. 既有画布 `canvas_coverage_items` 枚举与记录保持原样无须迁移，历史观测不写覆盖结论；
    5. 授权 Worker 直写与 `verify`/`report` 拒绝、缺证据 / 弱降级 / 指纹冲突 / `retired` 静默复活的 `RepairFeedback` 修正闭环、传输重试 `idempotency_key` 幂等、`events`/`audit_logs` 双路审计，以及「数据」页只读台账视图前端测试（不搬动共享资产与导入导出入口）。

## 替代方案

- **将 `project_surfaces.object_kind` 与 `canvas_coverage_items.surface_kind` 合并为单一枚举**：两者分别表达「对象实体类型」与「本轮覆盖维度」，本质为多对多关系；强行替换既混淆语义（例如 `role_matrix` 覆盖项关联多个组件），又会给非空旧库覆盖记录带来不可逆映射或静默丢弃风险，拒绝。
- **仅存 `shared_assets.id` 与主表全局 `latest_observation_id` 指针**：`shared_assets.id` 会随 `current_version` 漂移而无法验证观测依据内容；单一全局最新指针在多基线并发写与版本级独立判权下既产生写热点又会导致新版不可见遮蔽旧版可见观测，拒绝。
- **扩展 `canvas_coverage_items` 承载项目级对象**：与「画布运行态随重试清空」和「项目对象长期演进」两种生命周期冲突，容易导致测试结论污染后续任务，拒绝。
- **引入 6 表方案（含 `surface_candidates`、`surface_state_history`、`surface_type_registry`）与 `pending_review` 人工审核队列**：将弱锚点、缺证据与疑似重复全部推给人工审批，违背 NFR-UX-001 注意力原则与无人值守目标；数据库元模型与离线迁移回填违背 [ADR 0001](0001-no-backward-compatibility.md)；审计历史与事件流重复造轮子，拒绝。
- **仅允许 Orchestrator 在任务收尾汇总写入台账**：受 Hub 上下文预算限制且任务中途超时或预算耗尽时会丢失 Worker 已核实的测绘成果，拒绝。
- **按纯时间 TTL / 事件总线自动标 `stale`，或首版前置自动归并、关系图与入口重排**：局部定向审计未复现不代表目标下线，自动标旧与自动归并易引入误判；#1632 已将共享资产置于「数据」页并将导入导出独立成页，无需再次搬动现有入口或把关系图作为首版前置，拒绝。

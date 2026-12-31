# 项目目标驱动与只读交付摘要（ADR-0034 / #1689 Phase 2）

> 状态：**as-built（单项目目标驱动 + Phase 2 只读交付基线核对摘要）**。旧 `#1689` Phase 1 人工触发规则（Cron / 事件过滤器 / 模板变量）已按 [ADR-0034](architecture/adr/0034-project-goal-autodispatch.md) 整套退役并删除；Phase 4 独立 RBAC 跨项目撤权未纳入本切片。
> 同步日期：2026-12-31

本专题记录项目级目标驱动与只读交付核对的已落地边界：零手工规则配置的单项目目标驱动、10 态任务槽位映射、可信内核 `goal_dispatcher` 受治理控制面、基于 OpenUI 的结构化评估卡片与长目标入口，以及分离材料版本与交付判据的只读交付基线摘要和共同平台阻塞归并。

## 1. 范围与排除红线

- **已落地（ADR-0034 目标驱动）**：
  - 用户可在新建项目表单（可选初始目标）、任务工作台顶部「项目目标条」、下达任务表单（`目标驱动` 模式）与首页 `IntentLaunchRail`（`目标驱动` 模式）填写多行长目标，保存后自动开启推进；`skills/deepsonar-management` CLI 提供 `goal.get/set/new-round/state/message` 并支持 `@file` 读取长文本；
  - 并发任务上限（`max_concurrent_tasks`，常量定义见 [`project-goal-autopilot.ts`](../packages/shared-types/src/project-goal-autopilot.ts)）在目标编辑交互内联配置，不进入项目设置页；仅限制同时在途的任务（画布）数（`allowed_dispatch_count = max(0, max_concurrent_tasks - occupied_slots)`），与 Agent 并发上限 `maxConcurrentJobs` / `maxJobsPerProject` 解耦；
  - 复用 PostgreSQL 持久状态表（`project_goal_rounds`、`project_goal_revisions`、`project_autodispatch_decisions`、`project_goal_messages`）+ `pg_notify('deepsonar_goal_autopilot')` 唤醒门铃 + 低频补扫兜底，不引入外部消息队列；
  - 10 态任务槽位映射：`waiting_human`（含 `#1759` 无开放 `human_requests` 的单任务平台恢复等待）不占项目并发槽位；`paused`、`pausing`、`scheduled`、`archived` 绝不被自动重启；
  - 平台阻塞零 LLM 熔断、状态指纹休眠零 LLM 去重、连续无进展停机、同错连续熔断自动暂停（当 `goal_dispatcher` 在同一 `(goal_round_id, goal_revision)` 下因同一不可自动恢复错误连续失败达到阈值时确定性暂停本轮 autopilot，人工 `resume`/`recheck` 或修订目标后写入 `circuit_breaker_reset` 重置计数，阈值常量与错误归一化见 [`circuit-breaker.ts`](../apps/scheduler/src/domains/project-goal-autopilot/circuit-breaker.ts)，#1819）与串行在途锁全部由 Scheduler 内核确定性执行；需要规划下一步任务时派生只读受治理系统 Job（`goal_dispatcher`，`canvas_id = NULL`），通过短期 Job Token 调用 `propose_next_tasks` 或 `enter_idle_sleep`；
  - `GET /projects/:id/goal-autopilot` 同步投影在途 `goal_dispatcher` 的实时运行阶段、耗时锚点与最新进度事件（`in_flight_decision_job`）、最近一次调度运行记录（`latest_decision_job`）、决策关联的真实任务标题与执行结果（`dispatched_tasks`、`decision_job_status`）以及本轮人工补充回复（`messages`）；当调用方具备 `findings:read` 时额外返回多维 `findings_summary`（含 `active_confirmed_distinct_clusters`、`archived_confirmed_distinct_clusters`、`active_confirmed_by_severity` 五桶计数与 `current_round` 增量进度）及 `recent_confirmed_findings`（含 `disposition` 与 `in_current_round`；缺失权限时为 `null` / `[]`）。前端「项目目标条」首屏通过确定性 OpenUI 卡片（`buildGoalEvaluationOpenUI`，复用白名单组件 `ReportDocument` / `MetricGrid` / `Callout` / `Section` / `FindingTable` / `MarkdownBlock`，异常回退 Markdown）呈现「有效高危/严重」「有效已确认簇」及本轮新增有效簇，长目标正文默认两行截断并支持展开 Markdown 视图；并支持就地打开 `JobDetailPanel` 查看实时流与日志；
  - `POST /projects/:id/goal-autopilot/messages` 支持人工面向当前目标轮次发送补充回复或指引（可选 `message_id` 幂等重放与 `goal_round_id` 轮次核对）；`goal_dispatcher` 保持无画布短周期规划边界（不接入 `request_human` 检查点），在 `waiting_human` / `insufficient_inputs` 休眠态下「项目目标条」直接展示内联回复框与「立即重评」按钮，非终态随时可通过顶部「发消息」入口或无画布 `goal_dispatcher` 的 `JobDetailPanel` 回复框追加回复，自动推进开启时清空旧休眠指纹并经 `human_replied`（绕过冷却）唤醒新 `goal_dispatcher` 携带最新只读项目摘要与 `goal_messages` 重新评估；全部 4 个写路由在调用方缺少 `tasks:read` 时仅返回最小回执（`view_omitted: true`），不泄露消息正文、发送者或历史视图，审计日志也不记录消息正文；前端收到 `401/403` 或最小回执时立即停止轮询并清空本地旧数据与草稿；
  - 建单与休眠写入均在 `project_goal_rounds` 行锁事务内复核轮次状态、自动推进开关与精确 `goal_revision`，旧修订或暂停后的迟到提案新增画布为 `0` 且不覆写新目标状态。
- **已落地（#1689 Phase 2 只读交付基线摘要）**：
  - `TaskContract.delivery` 冻结 `delivery_batch`、`object_key`、`target_asset_id`、`target_version`、`check_item_key`，并自动纳入 `task_contract_sha256` 与 `target_authorization` 绑定；
  - 确定性只读交付摘要（`GET /projects/:id/delivery-summary` 与 `GET /delivery-summary`）及共同平台阻塞归并，并识别 `trigger_source = 'goal_autodispatch'` 来源任务。
- **明确排除 / 后置**：
  - 不引入手工 Cron / 事件规则表单或跨项目大模型调度器；
  - 不允许 Scheduler 进程直接调用上游 LLM（所有模型推理经受治理 `goal_dispatcher` 系统 Job 与 Job-scoped Control API）；
  - 不替代独立 RBAC；只读摘要与目标接口严格沿用现有 `project-scope.ts` 鉴权与 `api_tokens` 单项目绑定/吊销边界；
  - 绝不改写历史报告、Artifact、Finding、冻结快照或 Plan v2 状态。

## 2. 受治理控制面与单事务原子建单

1. **事务外预检（零数据库行锁）**：`propose_next_tasks` 与 `supersede_blocked_task` 先校验 `goal_dispatcher` 身份、负载结构、任务数量不超过 `allowed_dispatch_count` 与越权扩网禁令（项目 `allow_egress=false` 时拒绝 `allow_egress=true`），并在 PostgreSQL 事务外执行 `taskContractPreflight` 与项目默认目标环境读取；任何可修正问题抛出 `ControlInputError` 返回结构化 `RepairFeedback`，允许同会话修正重提。
2. **配置披露与误配自愈（#1972、#2040）**：`project_summary` 提供项目出网规则、镜像目录和等待任务的自愈资格。有合规候选时，`task_blocked` 可绕过冷却唤醒调度。调用 `supersede_blocked_task` 时，内核执行以下检查：
   - 只接受本项目、本轮由 `goal_autodispatch` 派发的活跃画布。暂停、未来定时、有活跃作业或未决外部效果、达到血缘替换上限的画布均不得替换。
   - 所有等待作业都必须有开放的 `platform_blocker` 请求，且仅限 `subject.kind=authorization`。缺少请求、混有其他请求、已有人工回复或已有确认发现时，保留原画布和请求。
   - 调度 Job 的冻结摘要和锁内实时复核均须满足 `self_heal_eligible=true`。重建必须恢复项目允许而原画布禁用的出网，或补挂原画布未绑定的项目活跃资产。`immutable_task_contract_or_env_conflict` 还须实际改变契约或环境。
   - 拒绝时返回 `RepairFeedback`，允许同一调度 Job 修正重提或改调 `enter_idle_sleep`。通过后，在同一保存点内取消作业、由 `jobs_close_human_requests` 关闭请求、归档、重建并写入决策和不可变审计。审计失败则全部回滚。
3. **摘要口径与 `enter_idle_sleep(goal_achieved)` 确定性校验（#2004）**：`queryProjectFindingsSummary` 在簇聚合层严格区分活跃与整簇 `archived` 成员（混合簇归入活跃并取活跃成员最高严重度分桶），并按当前轮次（`MIN(created_at) >= roundStartedAt`）计算 `current_round` 增量，避免历史重复项被计为本轮新簇。`enter_idle_sleep` 在 `reason_code="goal_achieved"` 时强制要求结构化 `achievement_basis`（`finding_threshold` 或 `deliverable_completed`），`waiting_human` / `insufficient_inputs` 禁止携带；服务端在 `project_goal_rounds FOR UPDATE` 锁内重新执行实时 SQL 交叉核验，拦截虚假计数与新一轮零派发零新完成画布秒结并返回 `RepairFeedback`，允许同会话改调 `propose_next_tasks`。
4. **单事务行锁复核与原子提交**：进入单一 PostgreSQL 事务后锁 `project_goal_rounds`（`FOR UPDATE`），复核轮次活跃态、自动推进开关、目标修订号 `revision`、实时平台阻塞、实时空闲槽位与防重标题集合；随后在 `SAVEPOINT` 内依次执行画布创建（`ensureCanvasForTaskInTransaction`，`triggerSource = 'goal_autodispatch'`）、入口 `hub_reason` Job 创建（`createJobInTransaction`，支持 `contract_required` 共享资产绑定）与 `project_autodispatch_decisions` 决策写入。任一步抛错时全事务回滚，不留孤立画布或决策记录。

## 3. 只读基线核对、正交判据、按源鉴权与共同阻塞

- **按数据来源原有权限前置核对**：`GET /projects/:id/delivery-summary` 与 `GET /delivery-summary` 在读取与聚合前分别校验 `projects:read`、`assets:read`、`findings:read` 及平台级权限（项目限定 token 不读取全局 `platform.claims` / `worker_nodes` / `audit_logs`），返回 `source_access` 标记。未获授权的来源跳过 SQL 读取，不得通过文件名、编号、计数、分组或验收理由间接暴露，并在基线/判据说明中明确提示缺少对应权限而非暗示数据不存在。
- **材料版本核对（`baseline_status`）**：仅使用同时满足以下条件的固定版本报告引用（`report_asset_citations`，且 `asset_citations_recorded = true`）与任务冻结的 `expected_baseline` 对比：最新且绑定当前验收结果的成功 `task_reports`（含精确匹配的 `summary_json.task_outcome.task_contract_sha256`、`result_semantics`/`confirmed_count` 与验收时间顺序），或对应已确认 Finding 的最新成功 `finding_reports`（同时核验 `summary_json.finding_id`、`summary_json.fingerprint`、Finding 来源作业冻结契约摘要与报告 `task_contract_sha256` 一致）。全部作业工作区挂载（`job_shared_asset_versions`，含评审/执行/失败 Job）、缺少或格式错误/不匹配契约摘要的报告、未绑定本次验收的同画布旧报告引用（统一归入背景字段 `context_asset_bindings`）以及任务结果自述 `task.result.proposal.baseline`（`declared_baseline`）一律仅作背景展示，绝不参与 `matched` 或 `period_compliant` 判定。严格区分 `matched`（目录后续上传新版仍保持达标）、`version_mismatch`（同资产旧版缺口）、`object_mismatch`（跨资产同版本号不匹配）、`unverified_missing_version`（无绑定固定版本引用、缺资产身份或缺少 `assets:read`）与 `unverified_missing_baseline`（未声明基线不代填目录最新版且不阻塞其余条目）。
- **交付判据（`delivery_verdict`）**：与 `baseline_status` 严格正交，仅依据独立 `task.goal_evaluation`、Finding Verify、`task.result` 与人工等待状态分为 `accepted`、`insufficient_evidence`、`not_satisfied`、`needs_human`、`in_progress`；同版绝不自动计为已验收。
- **共同平台阻塞归并**：聚合全局暂停领取、Worker 停派、OpenSandbox 探针/熔断、镜像未就绪与磁盘压力等平台阻塞，平台恢复后按任务最新运行状态分列「已恢复推进」与「仍受阻任务」。

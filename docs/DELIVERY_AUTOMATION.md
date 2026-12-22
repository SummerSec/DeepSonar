# 项目交付自动化与只读基线摘要（#1689）

> 状态：**as-built（Phase 1 与 Phase 2）**。Phase 3 项目层对照实验与 Phase 4 独立 RBAC 跨项目撤权未纳入本切片。Web 仅保留只读交付基线核对面板，已移除前端人工规则配置界面（按注意力优先原则另行设计免配置机制）。
> 同步日期：2026-12-22

本专题记录项目交付自动化的已落地边界：服务端确定性周期/事件触发规则、同事务建单与双维度去重、规则防循环护栏，以及分离材料版本与交付判据的只读交付基线摘要和共同平台阻塞归并。

## 1. 范围与排除红线

- **已落地（Phase 1 & Phase 2）**：
  - 服务端确定性周期触发（标准 5 段 Cron + IANA 时区 + `misfire_grace_seconds` 不补发历史槽位）与事件触发（`shared_asset.version_published`、`project_task.converged`、`project_task.blocked`）；
  - 复用 PostgreSQL 持久状态/事件盒（`project_automation_events`）+ `pg_notify('deepsonar_automation')` 唤醒门铃 + 低频补扫兜底，不引入外部消息队列；
  - `TaskContract.delivery` 冻结 `delivery_batch`、`object_key`、`target_asset_id`、`target_version`、`check_item_key`，并自动纳入 `task_contract_sha256` 与 `target_authorization` 绑定；纯调度元数据仅留在不可变回执与画布触发来源；
  - 确定性只读交付摘要（`GET /projects/:id/delivery-summary` 与 `GET /delivery-summary`）及共同平台阻塞归并；Web 仅提供只读交付基线核对面板（`ProjectDeliverySummaryPanel`），不暴露人工规则配置表单；
- **明确排除 / 后置**：
  - 不引入大模型平台管家或运维自动恢复（故障探测、熔断与恢复仍归 Scheduler 内核）；
  - 不引入跨项目大模型调度器；
  - 不新增常驻项目 Agent、全站聊天浮窗或项目级编排层（Project Hub，待 Phase 3 对照实验决定）；
  - 不替代独立 RBAC（Phase 4）；只读摘要严格沿用现有 `project-scope.ts` 鉴权与 `api_tokens` 单项目绑定/吊销边界；
  - 绝不改写历史报告、Artifact、Finding 或 Plan v2 状态。

## 2. 两阶段事务边界与实时重验

1. **事务外前置探测与重验（零数据库行锁）**：外部前置探测（`external_probe`）与模板实时重验（`taskContractPreflight` 目标授权调用、角色能力与已准入镜像摘要、项目默认目标环境、项目并发配额）全部在 PostgreSQL 事务外完成；任一探测超时/失败或授权失效均 fail closed 记录 `skipped`/`blocked` 回执且不建单。
2. **单事务原子建单**：进入单一 PostgreSQL 事务后锁规则行（`FOR UPDATE`），复核规则启用状态、项目活跃状态、必需共享材料、窗口建单预算与因果链上限，并在 `SAVEPOINT` 内依次执行画布创建（`ensureCanvasForTaskInTransaction`）、入口 Hub Job 创建（`createJobInTransaction`）与 `created` 回执写入。任一步抛错时全事务回滚，不留孤立画布或成功回执。

## 3. 双维度去重、材料补齐与防循环

- **触发级去重与工作级去重分离**：
  - 周期触发按 `(rule_id, schedule_slot)` 去重；事件触发按 `(rule_id, project_id, delivery_batch, object_key, target_version, check_item_key)` 与 `(rule_id, source_event_key)` 去重；
  - 仅显式声明 `work_dedupe_mode='shared_delivery_unit'` 的规则共享跨规则交付单元去重键 `(project_id, work_dedupe_key)`，第二条命中规则记录 `deduplicated` 回执并指向已有 `canvas_id` 与 `job_id`；纯日历例行规则（`per_rule`）不受影响；
  - 缺材料导致的 `skipped`（`precondition_material_missing`）不占用建单唯一约束；材料补齐发布后自动重新核验并仅建单一次；
  - 人工显式放行重跑（`POST /projects/:id/automation-rules/:ruleId/trigger`）递增 `manual_override_seq` 并保留历史回执不可变，支持 `client_override_key` 失联重放查回。
- **循环阻断**：自动创建任务的画布记录因果链（`root_trigger_id`、`parent_receipt_id`、`trigger_depth`、`ancestor_rule_ids`）。`allow_automation_chain` 默认关闭；显式启用时强制校验无环、深度上限与因果链累计建单上限。

## 4. 只读基线核对、正交判据、按源鉴权与共同阻塞

- **按数据来源原有权限前置核对**：`GET /projects/:id/delivery-summary` 与 `GET /delivery-summary` 在读取与聚合前分别校验 `projects:read`、`assets:read`、`findings:read` 及平台级权限（项目限定 token 不读取全局 `platform.claims` / `worker_nodes` / `audit_logs`），返回 `source_access` 标记。未获授权的来源跳过 SQL 读取，不得通过文件名、编号、计数、分组或验收理由间接暴露，并在基线/判据说明中明确提示缺少对应权限而非暗示数据不存在。
- **材料版本核对（`baseline_status`）**：仅使用同时满足以下条件的固定版本报告引用（`report_asset_citations`，且 `asset_citations_recorded = true`）与任务冻结的 `expected_baseline` 对比：最新且绑定当前验收结果的成功 `task_reports`（含精确匹配的 `summary_json.task_outcome.task_contract_sha256`、`result_semantics`/`confirmed_count` 与验收时间顺序），或对应已确认 Finding 的最新成功 `finding_reports`（同时核验 `summary_json.finding_id`、`summary_json.fingerprint`、Finding 来源作业冻结契约摘要与报告 `task_contract_sha256` 一致）。全部作业工作区挂载（`job_shared_asset_versions`，含评审/执行/失败 Job）、缺少或格式错误/不匹配契约摘要的报告、未绑定本次验收的同画布旧报告引用（统一归入背景字段 `context_asset_bindings`）以及任务结果自述 `task.result.proposal.baseline`（`declared_baseline`）一律仅作背景展示，绝不参与 `matched` 或 `period_compliant` 判定。严格区分 `matched`（目录后续上传新版仍保持达标）、`version_mismatch`（同资产旧版缺口）、`object_mismatch`（跨资产同版本号不匹配）、`unverified_missing_version`（无绑定固定版本引用、缺资产身份或缺少 `assets:read`）与 `unverified_missing_baseline`（未声明基线不代填目录最新版且不阻塞其余条目）。
- **交付判据（`delivery_verdict`）**：与 `baseline_status` 严格正交，仅依据独立 `task.goal_evaluation`、Finding Verify、`task.result` 与人工等待状态分为 `accepted`、`insufficient_evidence`、`not_satisfied`、`needs_human`、`in_progress`；同版绝不自动计为已验收。
- **共同平台阻塞归并**：聚合全局暂停领取、Worker 停派、OpenSandbox 探针/熔断、镜像未就绪与磁盘压力等平台阻塞，平台恢复后按任务最新运行状态分列「已恢复推进」与「仍受阻任务」。

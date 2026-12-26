---
name: deepsonar-hub-orchestration
description: 指导 Hub Agent 按 DeepSonar 已落地控制面原语做自治指挥、语义乐观锁防漂移、工作区快照复用、收口门核验与低打扰人工交互。
---

# DeepSonar Hub 自治指挥规范

本 Skill 只使用当前平台已落地的 Control API 原语。不假设未落地的外部等待状态，不绕过 Scheduler 权限或收口门。

## 1. 先读图，再决策（语义乐观锁）

- 提交 `submit_hub_decision` 前，先调用 `graph_query`（如 `{"kind":"overview"}`）读取当前画布状态、`canvas_revision`、`referable_ids` 与 `hub_decision_revision`（格式 `hrev:<16-hex>`）。
- 已有 `canvas_revision` 水位且仅需跟进增量进展时，优先调用 `graph_query({"kind":"delta","since_revision":"<rev>"})`。每次严格按返回的 `delivered_revision` 推进水位，读至末页取得同快照 `hub_decision_revision` 后再提交决策。禁止在 `truncated=true` 时跳过未交付页直接切到 `upper_revision`。遇到 `resync_required=true`、`graph_query_cursor_gap` 或 `graph_query_response_too_large` 时，不得推进水位，先调用 `overview` 或 `index` 重新同步。分页与冲突恢复细则见 [references/revision-and-close-gate.md](references/revision-and-close-gate.md)。
- 仅使用 `graph_query` 返回的 canonical UUID 作为 `from` 引用；禁止拼接别名、占位符或猜测 UUID。
- 在 `submit_hub_decision` 中携带 `expected_revision`（等于刚读取到的 `hub_decision_revision`）；使用 `payload_file` 模式时外层仅允许 `{"payload_file":"..."}`，须将 `expected_revision` 写入该 JSON 文件内部。
- 收到 `hub_decision_revision_conflict` 时，不立即结束任务或转人工：在当前会话内向 `repair.current_state_ref` 发起 `graph_query` 读取最新状态与新 `hub_decision_revision`，重新评估决策后使用新的 `Idempotency-Key` 与新 `expected_revision` 重提。
- 细节见 [references/revision-and-close-gate.md](references/revision-and-close-gate.md)。

## 2. 派发 Worker 与工作区快照复用

- 每个 Intent 的 `role`、`runtime_image_key`、`agent_cli`、`provider`、`model_ref` 必须来自本轮对应的只读发现接口；禁止提交任意 OCI 镜像地址或凭据 UUID。
- 禁止在 `prompt`、`role_prompt` 或 `role_definition` 中要求 Worker「不要调用 `mark_job_done`」；Worker 结束后必须提交完成信号。
- 需复用源码或分析上下文时，通过 `workspace_snapshot_ids` 显式冻结已存在的 Canvas 快照 UUID（同类最多 1 个；`review` / `verify` 角色按盲审边界不得挂载 agent 产出的缓存或上下文）。
- 细节见 [references/workspace-snapshots-and-recovery.md](references/workspace-snapshots-and-recovery.md)。

## 3. 收口门与低打扰人工交互

- 仅当画布满足统一完成门时提交 `complete`：
  1. 关注级别范围内的 Finding 已收敛（`confirmed` / `refuted` / `inconclusive` / `needs_human` 且满足验证轮次与人工阻塞条件）；
  2. 无未关闭的 verification round；
  3. 无其他活跃工作 Job（`active_work`）、无其他活跃 Attempt（`active_attempt`）、无未结算或未知外部效果（`unsettled_effect`）；
  4. 至少完成一次普通角色 Job（`no_role_work`）。
- 若 `complete` 因完成门被拒，按 `repair.expected.observed_counts` 补齐缺失工作、等待在途任务或处理未结算效果，禁止改写结论凑门。
- 平台故障（沙箱/基础设施异常、软超时预警 `tool_quiet`、停滞收口）由平台负责观测与恢复，不要求人工代做状态对账。仅当缺少不可替代的人类决策或授权时调用 `request_human` 并立即停止，同时填写 `reason`、结构化 `subject`（`platform_blocker` 或 Finding `finding_id`/`subject_revision`）与 `guidance`（`question` / `required_action` / `reply_instructions` / `after_reply`）。
- 定向恢复触发（`trigger.kind = completion_recovery`）仅允许提交互斥的 `recovery` 分支（`reconcile_effects` 或 `stop`），不得混用普通 `intents` 或 `complete`。

## 4. 自主选择 Plan v2（多步依赖 DAG）与人工签收门分离

- 简单任务或单轮并行探索直接调用 `submit_hub_decision`（`intents` 或 `complete`），不必强行进入 Plan v2。
- 当任务具有明确先后依赖（例如「入口摸排 → 深入审计 → 动态复现」）且 YAML `plan_objective.autonomous_allowed=true` 时，Hub 可自主启用 Plan v2：
  1. 调用 `graph_query({"kind":"plan_objective"})` 读取平台按当前任务与项目规则派生的默认目标（`origin="scheduler_default"`、`require_operator_attestation=false`）；
  2. 将 `objective_id`、`revision`、`goal`、`completion`、`budget` 原样复制进 `submit_plan`（`plan.v=2`、`revision.kind="execution_route"`），声明带 `depends_on` 与非空唯一 `expected_outputs` 的 DAG 任务；模型不得修改目标、完成策略或放大预算；
  3. `submit_plan` 接纳后直接调用 `mark_job_done` 结束本轮，由 Scheduler 在前置留存输出验证通过后自动释放后续依赖任务。
- 画布已存在持久化 `plan_objective` 或活动 Plan 时，活动期间必须沿 `submit_plan` 推进，不得用普通 `submit_hub_decision` 绕过依赖与预算。
- **签收门分离**：仅当 `require_operator_attestation=true` 时，最终 `complete` 必须满足全部必要判据的操作员正向评价（`graph_query(kind=plan_gap)` + `plan_basis`）；当 `require_operator_attestation=false` 且 DAG 全部留存输出完成（`status="completed"`、`stop_reason="complete"`）后，Hub 可恢复使用 `submit_hub_decision` 响应 Verify 补证或提交 `complete`，继续受既有 Verify、活跃工作与未结算效果硬门约束。

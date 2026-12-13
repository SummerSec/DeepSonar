# 0029. Canvas 覆盖前沿采用定列骨架并与 Plan v2 收敛模式联动

> 状态：**已采纳**（不代表已生产部署；真实模型召回率收益保持 `unknown`）
> 决策日期：2026-12-13
> 同步日期：2026-12-13
> 来源：#1578 / #1579 / [`database/schema.sql`](../../../database/schema.sql) / [`coverage-frontier`](../../../apps/scheduler/src/domains/coverage-frontier/model.ts)
> 关联需求：FR-CANVAS-005、FR-CAP-006、FR-VERIFY-001

## 背景

1. 既有 `CompletionPolicy`（`packages/shared-types/src/plan.ts`）只区分任务级完成模式（`all_tasks` / `any_blocking_resolved` / `explicit_result`），无法表达「找到单条可达路径即可停机（`reachability`）」与「把显式暴露面盲区清零（`coverage`）」的停机语义差异。
2. 单靠步骤历史和自由文本 Fact，Hub 无法基于确定性状态计算剩余未测暴露面分母，也难以做单条状态行锁迁移、跨 Canvas 统计与服务端分页筛选。
3. 当 Worker 因单一身份 `403` 或环境限制提交负向 `Fact` 时，缺少结构化前提边界，摘要压缩后容易误导后续 Worker 跳过其他未测身份和维度。

## 决策

1. **定列骨架进 Schema 90（拒绝仅用零 Schema 投影替代）**：在 `database/schema.sql` 新增 `canvas_coverage_items` 表并递增 `SCHEMA_VERSION` 至 `90`。稳定骨架（`project_id`、`canvas_id`、`item_key`、`surface_kind`、`status`、`source_job_id`、`last_job_id`、`evidence_fact_id`、`updated_at`）进定列，配合 `CHECK`、`UNIQUE (canvas_id, item_key)` 和状态索引；领域扩展字段放入 `details_json`。
2. **`Plan v2` 收敛模式与注意力边界**：在 `CompletionPolicy` 增加 `convergence_mode: "reachability" | "coverage"`（默认 `reachability`）。普通任务零额外必填字段、零行为回退；显式开启 `coverage` 时随 `PlanObjective` 用户 CAS 锁定，模型不可篡改。
3. **带前提负向 Fact**：在 `FactPayload` / `EmitFactDirectPayload` / `EmitFactPayload` 新增可选严格字段 `preconditions`（`identity`、`role`、`environment`、`request_context`、`blocking_reason`、`untested_dimensions`），透传至 Artifact、`canvas_nodes.body_json` 与图投影，非法字段或空对象返回可修正 `RepairFeedback`。
4. **受治理 Control API 与收口门联动**：新增 `list_coverage_frontier`（只读）与 `upsert_coverage_items`（事务内行锁状态迁移、跨画布 `evidence_fact_id` 校验与语义事件记录），以及管理只读分页端点 `GET /canvases/:id/coverage`。仅 `coverage` 模式且预算未耗尽时，存在 `untested` / `in_progress` 条目会通过 `coverage_frontier_incomplete` 阻断 Hub `complete`；覆盖状态纳入 `hub_decision_revision` 计算。
5. **硬边界不变**：覆盖前沿只作规划与收口辅助视图，**绝不替代**操作员 `goal_review` 与独立技术 `Verify` 硬门；`verify` / `report` 系统角色无权写入覆盖前沿。

## 后果

- 正面：具备确定性暴露面分母、行锁并发安全、乐观锁防竞态与服务端分页能力；负向 Fact 保留未测维度，减少早停与误跳过。
- 代价：递增 `SCHEMA_VERSION` 至 `90`，非空旧库须按 [ADR 0002](0002-schema-baseline.md) 执行受控备份与 `db:rebuild`，不提供就地增量 ALTER。
- 风险与未验证边界：真实模型召回率与误报率收益在独立真洞基准实测前保持 `unknown`。

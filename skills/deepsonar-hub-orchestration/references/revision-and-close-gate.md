# 语义乐观锁与收口门细则

## 语义版本号 `hub_decision_revision`

- `graph_query` 返回的 `hub_decision_revision`（`hrev:<16-hex>`）只对影响 Hub 编排决策的事实做规范摘要：
  - 当前画布非 `report` Job 的状态与终态时间（排除当前正在执行的 Hub Job 自身）；
  - `root` / `fact` / `finding` 画布节点的状态、验证态与更新时间；
  - `findings` 的 `verify_status`、`disposition` 与更新时间；
  - `human_requests` 的状态、revision 与应答/恢复/关闭时间；
  - `canvas_workspace_snapshots` 的类型、版本、状态与撤销/归档时间。
- 常规进度日志（`emit_progress`）、节点画布坐标（`x`/`y`）以及当前 Hub Job 自身的写入不改变 `hub_decision_revision`，避免高频刷新导致活锁。

## 冲突恢复闭环（同会话修复）

1. Hub 提交 `submit_hub_decision` 携带 `expected_revision`（使用 `payload_file` 模式时外层仅保留 `payload_file`，将 `expected_revision` 放进文件内部）。
2. Scheduler 在 `preflight` 与最终 `apply` 事务中均校验 `expected_revision === current_revision`。
3. 不一致时返回 `error_code = hub_decision_revision_conflict`、`retryable = true`、`repair.category = model_correctable`，并在已授权 `graph_query` 时返回 `repair.current_state_ref` 与 `details.current_revision`。
4. Hub 在同一会话内重新调用 `graph_query`（例如携带上次已完整交付的 `delivered_revision` 调用 `{"kind":"delta","since_revision":"<rev>"}` 或调用 `{"kind":"overview"}`），确认新到达的 Worker 结果、Finding（含人工处置）或人工答复后调整决策，携带新 `expected_revision` 和新的 `Idempotency-Key` 重提。
5. `delta` 返回 `has_more=true` 时，本页不发放 `hub_decision_revision`。必须携带本页 `delivered_revision`（即 `next_cursor`）继续分页，读至末页拿到同快照 `hub_decision_revision` 后再提交决策。禁止在 `truncated=true` 时直接跳到 `upper_revision`。返回 `resync_required=true`、`graph_query_cursor_gap` 或 `graph_query_response_too_large` 时，不得推进水位，先调用 `{"kind":"overview"}` 或 `{"kind":"index"}` 同步最新全貌，再以返回的 `canvas_revision` 继续增量读取。

## 统一收口门检查项

| `observed_counts` 键 | 含义 | 建议动作 |
| --- | --- | --- |
| `active_work` | 仍有其他活跃 Job（角色/Hub/Verify） | 结束本轮或等待在途 Job 终态后再次评估 |
| `active_attempt` | 仍有其他 Job 的活跃 Attempt 未终结 | 等待或核对未终结 Attempt 收口后再提 `complete` |
| `unsettled_effect` | 存在 `effect_pending` 或 `unknown` 外部效果 | 不得自动重放未知效果；待对账或交定向恢复/人工处理 |
| `no_role_work` | 尚无普通角色 Job 成功执行 | 至少派发并完成一个普通角色 Job |
| `finding_not_converged` | 阈值内 Finding 尚未进入终结验证态 | 派发补证或等待 Verify 收敛 |
| `missing_verification_round` | Finding 缺少对应验证轮次证据 | 补齐结构化验证轮次 |
| `missing_human_blocker` | `needs_human` Finding 缺少有效人工阻塞请求 | 补提合法的 Finding 级 `request_human` |
| `open_round` | 仍有未关闭的 verification round | 等待当前验证轮次结束 |

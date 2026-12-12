# 工作区快照复用与平台故障隔离

## 工作区快照（`workspace_snapshot_ids`）

- Hub 可以在 Intent 中显式指定 `workspace_snapshot_ids`（同类最多 1 个；不自动隐式挑选最新快照）：
  - `source_baseline`：只读源码基线快照；
  - `build_and_index_cache`：构建产物或代码索引缓存快照；
  - `analysis_context`：结构化分析上下文快照。
- 盲审边界：派发 `review` 或 `verify` 角色时，不允许挂载 agent 产出的 `build_and_index_cache` 或 `analysis_context`，保持独立验证隔离。
- 所有快照在 Worker 沙箱内均以只读方式挂载；快照过期、撤销或不存在时由 Scheduler 拒绝，不回退到隐式最新快照。

## 软超时预警与平台故障隔离

- 运行中 Job 持有有效租约且存在可信在飞工具时，Scheduler 在软预警窗口 `[toolQuietAlertSec, inflightToolBudgetSec)` 内记录一次性 `tool_quiet` 预警（写入 `payload_json.runtime_activity.tool_quiet_alert`）：
  - 只做平台观测与日志告警；
  - 不刷新 `events` 活动时钟，不影响硬超时收口；
  - 不提前终止 Job，也不额外唤醒 Hub 或打扰人类。
- 只有超过硬超时预算 `inflightToolBudgetSec` 后才由 Reaper 按 `reaper_inflight_tool_stalled` 终止。
- 未知外部效果（`effect_pending` / `unknown`）和不可自动重放的终态由 `#951` `completion_recovery` 治理通道处理；普通 Hub 不自行重放未知副作用。

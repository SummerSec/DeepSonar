# ADR 0027 修复窗口内未知用量的对账路径

> 状态：提案（未采纳）。两条账务口径需要维护者选择后再实施，本文件不记录已落地行为。
> 决策日期：待定（维护者选择 A 或 B 后回填）
> 同步日期：2026-12-06
> 来源：#1475（一次未结算模型用量即让 Job 永久失败）、#1397（`REPAIR_USAGE_UNKNOWN` 类型稳定的既有契约）、DESIGN.md 平台责任原则。

## 背景

`mark_job_done` 被拒后开启修复窗口。窗口内如果某个模型请求在上游中途断连，效果行会停在 `job_attempt_effects.status = 'unknown'`、`settlement_json = {"result":"unknown_effect"}`，账本行是 `job_usage_ledger.settlement_status = 'unknown'`。

`apps/scheduler/src/domains/event-ingestion/repair-token-budget.ts` 的 `composeRepairTokenBudget` 把任一「非 settled/settled」行判成 `usage_status = 'unknown'`，`assertRepairTokenBudget` 随即抛 `REPAIR_USAGE_UNKNOWN`，gateway 返回 409。运行侧把这个 409 归到 `permanent_failure`，于是**一次上游抖动等于 Job 死刑**：回执里 `repair_token_limit` 与剩余请求额度都还有余量。

诊断不是问题：拒绝消息里的 `diagnostic.type` 已经是 `REPAIR_USAGE_UNKNOWN`，与额度真实拒绝（`*_EXHAUSTED`）可区分。缺的是「未知用量怎么变成 known，以及在这之前 Job 停在哪」。

约束：

- 不放宽幂等与预算校验，不重放未知外部效果，不把 `unknown` 当 0 token 静默通过；
- `REPAIR_USAGE_UNKNOWN` 的类型必须保持稳定、不可重试（#1397）；
- 原回执与 Attempt 是历史事实，保留不动；
- 账务口径涉及钱，不能由实现自行决定。

## 可选口径

### A. 按已知输入用量 + 输出上限封顶入账

把停在 `unknown` 的行按「已知输入 token + 该请求的输出上限（intent 里冻结的 max_tokens）」记账，标记为 `known` 并留一条对账注释；后续若拿到权威回执再调整。

- 好处：只改账本归集，不新增状态机；Job 可以继续。
- 代价：短期账目可能少记或多记，偏差上限就是那一个请求的未结算输出。
- 风险：如果上游其实没有执行（`not_started`），封顶入账会多记。

### B. 一次对账探测 + 预留回填

允许一次针对该行的对账探测请求：额度按「剩余全额预留」处理，探测结果回来后回填实际用量。

- 好处：账目更准。
- 代价：新增「预留」与「回填」两个状态、预留的并发与时序约束，以及探测本身的预算归属；状态机复杂度明显上升。

## 无论选哪条都要补的平台路径

1. `assertRepairTokenBudget` 对「未知用量」给出独立的待对账语义，不再与额度耗尽共用同一结局；`REPAIR_USAGE_UNKNOWN` 只保留在#1397 规定的稳定诊断位置。
2. Job 进入 `waiting_human`（或等价的对账态），Attempt 与回执原样保留，不结束执行。
3. 对账完成后回到原 Job：不创建新 Attempt、不回放未知效果、不重置预算与冻结快照。
4. 状态与文案如实区分「等对账」与「额度真实拒绝」，个人与管理员两侧口径一致。

## 后果与验证

- 验收需要非空库夹具：制造一次 `unknown_effect`，确认 Job 不被判永久失败、回执与 Attempt 不变；对账完成（或按 A 封顶）后 Job 能继续；额度真实耗尽仍按原码结束。
- 本 ADR 采纳前，`REPAIR_USAGE_UNKNOWN` 的行为保持现状（一次未知即拒绝）。#1480 曾尝试只改诊断码，因破坏 #1397 契约被关闭。

## 替代方案（未采纳）

- **只加诊断码**：与 #1397 契约冲突，已试过并撤回（#1480）。
- **无限等待对账**：平台没有对账消费者时只是把永久失败换成超时挂住，更糟。
- **把 unknown 记 0**：等于把未知当免费额度，违反预算权威。
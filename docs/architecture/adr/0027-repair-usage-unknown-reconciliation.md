# ADR 0027 修复窗口内未知用量的对账路径

> 状态：**已采纳（口径 A：封顶保守预留 + 显式无限预算放行新请求）**；本轮分支实现待最终 SHA GitHub Actions 验收，不表示已部署。
> 决策日期：2026-12-09（维护者 `SummerSec` 在 #1475 明确采纳口径 A）
> 同步日期：2026-12-09
> 来源：#1475（一次未结算模型用量即让 Job 永久失败）、#1397（`REPAIR_USAGE_UNKNOWN` 类型稳定的既有契约）、DESIGN.md 平台责任原则。

## 背景

`mark_job_done` 被拒后开启修复窗口。窗口内如果某个模型请求在上游中途断连或返回错误，效果行会停在 `job_attempt_effects.status = 'unknown'`、`settlement_json = {"result":"unknown_effect"}`，账本行是 `job_usage_ledger.settlement_status = 'unknown'`。

原 `apps/scheduler/src/domains/event-ingestion/repair-token-budget.ts` 的 `composeRepairTokenBudget` 把任一「非 settled/settled」行判成 `usage_status = 'unknown'`，`assertRepairTokenBudget` 随即抛 `REPAIR_USAGE_UNKNOWN`，gateway 返回 409。运行侧把这个 409 归到 `permanent_failure`，于是**一次上游抖动等于 Job 死刑**：回执里 `repair_token_limit` 与剩余请求额度都还有余量。

诊断不是问题：拒绝消息里的 `diagnostic.type` 已经是 `REPAIR_USAGE_UNKNOWN`，与额度真实拒绝（`*_EXHAUSTED`）可区分。缺的是「未知用量在拿到权威账单前如何封顶预留与准入，以及不误把预留写成结算」。

约束：

- 不放宽幂等与预算校验，不重放未知外部效果，不把 `unknown` 当 0 token 静默通过；
- `REPAIR_USAGE_UNKNOWN` 的类型必须保持稳定、不可重试（#1397）；
- 原回执与 Attempt 是历史事实，保留不动；
- 预留不是结算，不得改写原 `job_attempt_effects` / `job_usage_ledger` 为 `settled` 或 `usage_status = 'known'`。

## 已采纳决策（口径 A）

2026-12-09 维护者在 #1475 明确选择 **口径 A（封顶入账 / 保守预留）**：核心目标是不因 token 预算记账未结算而阻塞 Agent 修复行为，同时守住所有非预算安全边界。具体落地契约如下：

1. **可信上界冻结（fail closed）**：在 Gateway 准入事务持有 Job 锁写入 `gateway_model_request` effect 时，通过 `computeRepairReservationBound` 仅在冻结快照携带 **绑定实际端点 origin、provider、model 与协议的可核验计量上界契约**（`agent_snapshot_json.repair_billing_upper_bound`，`schema: "deepsonar.verified-billing-upper-bound/v1"`、`verification_source: "platform_verified_endpoint_contract"`、非 passthrough 模型）并具备请求显式输出上限（`max_tokens` / `max_completion_tokens` / `max_output_tokens`）时，才计算并冻结单请求保守上界写入 `intent_json.repair_reservation_bound_tokens` 与 `repair_reservation_basis`。
   - **仅有 `/models` 目录自报声明（`model_budget.context_window_tokens.declared`，即使非 passthrough）或纯客户端配置窗口（`cli_default` / `job` / `role_config` / `credential_settings`）均不构成端点执行的计费上界，必须返回 `null` 并维持 `REPAIR_USAGE_UNKNOWN`**；**严禁使用流式中间帧（如 Anthropic `message_start`）的部分计数**，也不得按模型名猜测上下文窗口。
   - 遇到绑定维度（`provider` / `model` / `protocol` / `endpoint_origin`）不匹配、非受支持协议、缺失/非法输出上限、`n > 1` / `best_of > 1`、批量 `prompt`、服务端工具（非客户端 `function`/`custom`）或服务端多轮状态字段（`mcp_servers`、`previous_response_id`、`conversation`、`container`）时一律返回 `null`（不记录可信上界）。
   - `assertGatewayUnambiguousPolicyJson` 同步拒绝顶层重复的 `tools`、`mcp_servers`、`previous_response_id`、`conversation`、`container` 键。
2. **三类准入分桶（`composeRepairTokenBudget` / `assertRepairTokenBudget` / `admitGatewayRepair` / `repairEffectIntent`）**：
   - **有限封顶（`limit_tokens > 0`）+ 全部未知行均属待核实网关请求且均有可信冻结上界**：`usage_status` 保持 `"unknown"`，`reserved_tokens` 汇总所有待核实行的 `repair_reservation_bound_tokens`，`remaining_tokens = max(0, limit_tokens - known_tokens - reserved_tokens)`。放行新请求前在同一 Job 锁事务校验**待发请求自身的可信上界 `<= remaining_tokens`**（否则在写 `used_requests` / `effect` 及出站前以 `REPAIR_TOKEN_EXHAUSTED` 或 `REPAIR_USAGE_UNKNOWN` 拒绝）；在途请求由 `REPAIR_USAGE_PENDING` 原子串行化，避免并发双花或单次超额。
   - **有限封顶但任一未知行缺少可核验上界（含仅有 `/models` 目录声明），或存在非待核实未知（如 `not_reported`）**：不编造数字、不写 `settled`，`remaining_tokens = null`，维持 `REPAIR_USAGE_UNKNOWN` 拒绝（不增加请求计数、不新建 effect、不发出新请求）。
   - **显式无限（`limit_tokens === 0`）与历史缺失/`null` 分开**：仅当冻结 `repair_token_limit === 0` 且所有未结算行均属待核实网关请求时，允许发起**新的**模型请求；原未知请求仍不可重放（`duplicate_gateway_request_id` / `gateway_recovery_effect_unresolved`）、`effect`/`ledger` 与 `usage_status` 保持 `unknown`；非待核实未知仍拒绝 `REPAIR_USAGE_UNKNOWN`；历史 `repair_token_limit = null` 或缺失仍拒绝 `REPAIR_TOKEN_LIMIT_UNCONFIGURED`；权限、有限 `job_tokens.max_tokens`、请求次数、Attempt、租约、取消与截止时间均不放宽。
3. **权威回填无重复计费**：原 `unknown` 行的 `job_attempt_effects.status` 与 `job_usage_ledger.settlement_status` 保持 `'unknown'`；后续权威账单回填为 `settled/settled` 时，投影直接把该行从 `reserved_tokens` 转为 `known_tokens`，迟到、乱序或重复读取均不双计。
4. **跨 Attempt / 恢复边界不变**：`readRepairRequeueAdmission` 在存在未结算效果时仍返回 `REPAIR_EFFECT_UNRESOLVED`，不会因保守预留而绕过原 Attempt 围栏或新代际准入。

## 可选口径对比（历史决策记录）

### A. 保守预留 + 显式无限放行新请求（已采纳）

- 关键边界：预留值**不是结算值**，不得写成 `known` 或 `settled`。写成已结算会让现有对账路径（#1443 以同项目、Job、Attempt、effect 的 `settled` 账本行为依据）误认原请求已经被核实。
- 好处：不新增状态机或 schema 变更，Job 在上游抖动后可以继续推进，预算占用偏保守且回填自动收敛。
- 代价：在拿到权威账单前，投影同时存在已结算 `known_tokens` 与保守预占 `reserved_tokens`，消费方需按 `usage_status === 'unknown'` 区分两者。
- 风险：如果上游其实没执行（`not_started`），预留会偏高；偏高只影响有限预算下的剩余额度占用，不影响最终结算口径。

### B. 只读凭证核对 + 回填（未采纳）

「对账」定义为**只读地查原请求的用量凭证**，在拿到同一请求的可信凭证前一直锁定剩余额度。因需要跨厂商账单查询接口并显著拉长修复阻塞时间，维护者未采纳作为当前主路径；后续如需异步回填仍可作为口径 A 之上的补充。

## 后果与验证

- 单测（`apps/scheduler/src/repair-token-budget.test.ts`、`apps/scheduler/src/gateway-transparent-policy.test.ts`）与 PostgreSQL 集成测试（`apps/scheduler/src/gateway-repair-budget.integration.test.ts`）覆盖：
  1. 有限封顶 + 可信冻结上界：断连后 `effect/ledger/usage_status` 均保持 `unknown`、`/gateway/_allowance` 与单/批读一致扣除预留、并发请求由 `REPAIR_USAGE_PENDING` 防双花、再次断连触发 `REPAIR_TOKEN_EXHAUSTED`、迟到回填后恢复准确 `known_tokens` 且不双计；
  2. 无可信上界与 Anthropic `message_start` 断连反例（剩余 `28`、`max_tokens: 8`）：绝不采信部分帧计数放行，缺失 `model_budget` 报 `REPAIR_USAGE_UNKNOWN`，冻结最小 `context_window_tokens` 时报 `REPAIR_TOKEN_EXHAUSTED`；
  3. 显式 `0` 无限与历史 `null`/缺失分验：`0` 放行新请求同时独立验证原未知请求不可重放（`duplicate_gateway_request_id` / `gateway_recovery_effect_unresolved`）、非待核实未知仍报 `REPAIR_USAGE_UNKNOWN`、历史 `null` 仍报 `REPAIR_TOKEN_LIMIT_UNCONFIGURED`。
- 最终工程验收以 PR 最终 head SHA 在 GitHub Actions 全绿为准。

## 替代方案（未采纳）

- **只加诊断码**：与 #1397 契约冲突，已试过并撤回（#1480）。
- **无限等待对账**：平台没有对账消费者时只是把永久失败换成超时挂住，更糟。
- **把 unknown 记 0 或直接标 settled**：违反预算与对账权威，会让既有对账路径误判已核实。
- **按流式 `message_start` 部分计数做上界**：Anthropic 后续 `message_delta` 可增大输入/缓存计数，存在漏扣反例，明确禁止。
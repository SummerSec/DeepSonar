# 0030. 解耦 Plan v2 DAG 编排与人工签收门，允许 Hub 按默认预算自主启用

> 状态：**已采纳**（扩展并细化 [0012](0012-plan-v2-execution.md)，不改写 0012 既有决策正文）
> 决策日期：2026-12-13
> 同步日期：2026-12-13
> 来源：#1589
> 关联需求：FR-CAP-006、FR-CANVAS-002、FR-RPT-001、NFR-UX-001

## 背景

[ADR 0012](0012-plan-v2-execution.md) 确立了执行型 Plan v2 复用现有 Hub Intent admission、留存输出核验与 lifetime 预算边界，但将两项不同职责绑定在同一前置开关上：

1. **编排方式与目标初始化耦合**：`graph_query(kind=plan_objective)` 与 `submit_plan` 均要求画布上已先由授权用户通过原始 HTTP 接口写入 `plan_objective`；Web 与管理 CLI 未提供该输入，导致日常任务无法由 Hub 按复杂度自主采用 DAG 依赖编排。
2. **DAG 依赖推进与操作员逐条签收门耦合**：`planCompletionBlockers`（[`decision.ts`](../../../apps/scheduler/src/domains/plan-protocol/decision.ts)）与 `evaluateAnalysisCompleteGate`（[`verify.ts`](../../../apps/scheduler/src/verify.ts)）对所有进入 Plan v2 的任务强制要求全判据 `authority=operator_attestation` 正向绑定，且 `validatePlanDecision` 在 DAG 完成后仍阻断普通 `submit_hub_decision`，导致自主启用 Plan v2 会破坏无人值守目标（#1182）与 Verify 补证闭环。

## 决策

- **分离 `origin` 与 `require_operator_attestation`，并通过 Schema v91 受控重建保全既有用户目标**：[`PlanObjective`](../../../packages/shared-types/src/plan.ts) 在运行期严格要求 `origin`（`"user" | "scheduler_default"`）与 `require_operator_attestation`（`boolean`），不留运行期双读兼容层（畸形记录 fail closed）。为保证非空旧库升级后既有用户目标、版本号、人工 `operator_attestation` 授权与 `audit_logs` 不丢失且不被降级，同步递增 [`SCHEMA_VERSION`](../../../apps/scheduler/src/schema-version.ts) 至 `91`：旧库升级必须经受控 `db:rebuild`，由 [`legacyPlanObjectiveBackfillSql`](../../../apps/scheduler/src/schema-rebuild-plan-objective.ts) 以单条原子 `DO $$` 块（不发额外 `COMMIT`）把严格符合 pre-v91 九键结构的合法记录补齐为 `origin="user"`、`require_operator_attestation=true`（同步 `canvases.target_json` 与 `root` 节点 `body_json.target`）；原有 `objective_id`/`revision`/`input_sha256`/`plan_execution`/`plan_bindings`/`audit_logs` 保持不变，畸形记录与已含新字段记录原样跳过。[`PlanObjectivePatch`](../../../packages/shared-types/src/plan.ts)（`POST /projects/:id/tasks` 与 `PATCH /tasks/:canvasId`）支持显式传入 `require_operator_attestation`（用户显式目标默认 `true`），持久化时固定标记 `origin="user"`，且授权用户可通过 CAS 接管 `scheduler_default` 目标而不重置 `plan_execution` lifetime 计数。
- **内核确定性派生默认目标与只读/原子落库分离**：无持久化 `plan_objective`、无损坏 `plan_objective` 键且无历史 v1 Plan 事件时，[`deriveDefaultPlanObjective`](../../../apps/scheduler/src/domains/plan-protocol/objective.ts) 按 Canvas 冻结输入（`task_contract.objective` / `goal` / `content` / `title` 与 `task_contract.acceptance`）和项目/全局有效规则（`rulesForProject`：`maxFollowupsPerJob`、`maxHubRounds`、`maxIntentsPerDecision`、`maxNoProgressRounds`）确定性派生 `origin="scheduler_default"`、`require_operator_attestation=false`、`revision="1"` 的默认目标。`graph_query(kind=plan_objective)` 保持纯只读返回该 tuple；Hub 调用 `submit_plan` 时，[`applySubmitPlan`](../../../apps/scheduler/src/domains/plan-protocol/application.ts) 在 Canvas 行锁内重算并逐字节校验 `goal`/`completion`/`budget` 恒等（模型不得自批预算或弱化目标），全路线准入通过后同事务原子持久化 `plan_objective` 并派发就绪任务，任一失败整事务回滚。
- **按 `require_operator_attestation` 解耦完成门与 Verify 补证**：
  - Plan 活动期间（`status="active"`）与停止态（`status="stopped"`）维持原硬边界：拒绝普通 `submit_hub_decision` 绕过依赖/预算，阻断提前完成与报告，`unknown_external_effect` 与 `staleObjective` 始终 fail closed。
  - `require_operator_attestation=true` 时维持 ADR 0012 的全判据操作员正向评价硬门（`operator_attestation` + `satisfies` + `plan_read` 读证明）。
  - `require_operator_attestation=false` 时，一旦 DAG 全部任务留存输出校验通过并写入 `status="completed"`、`stop_reason="complete"`，`planCompletionBlockers` 不再阻塞；Hub 可恢复调用普通 `submit_hub_decision` 执行 Verify 补证（`intents`）或提交 `complete`，最终收口仍由 `evaluateAnalysisCompleteGate`（独立 Verify、活跃工作、未结算效果）与 Report 门统一把关。
- **不向简单任务施加 Plan 负担**：任务无持久化 `plan_objective` 时，YAML handle 显式暴露 `available: false, autonomous_allowed: true`；简单任务或单轮并行探索继续直接走 `submit_hub_decision`，不产生任何 `plan_objective` 或 `plan_execution` 记录。

## 状态

2026-12-13 已接入共享契约、确定性默认目标派生、只读 `graph_query(plan_objective)`、事务原子落库与防篡改校验、解耦完成门、Hub 启动提示词、平台控制 Skill、官方编排 Skill（目录 v4）与 Web 总览「计划」投影。

## 后果

- Hub 可在多阶段依赖任务中自主启用 Plan v2 DAG，由 Scheduler 校验留存输出并自动释放后续任务，完成后无缝衔接 Verify 补证与自动报告，降低人类下单前配置成本与阻塞打扰。
- 预算上限、目标文本与完成策略仍 100% 由内核/项目规则或授权用户 CAS 持有，模型无法自批预算、绕过依赖或绕过未知效果与 Verify 硬门。
- 需要人工逐条判据验签的高治理任务仍可通过显式 `plan_objective`（默认 `require_operator_attestation=true`）或 CAS 接管强制启用。

## 替代方案

- **继续仅允许授权用户通过 HTTP/UI 手工声明 `plan_objective`**：把编排方式判断转嫁给下单用户，增加注意力负担，违背 NFR-UX-001，拒绝。
- **允许模型在 `submit_plan` 中自由填写 `goal`、`completion` 与 `budget`**：破坏 ADR 0012 的预算与目标护栏，允许模型自批高预算或降标，拒绝。
- **在 `graph_query(kind=plan_objective)` 读取时就落库 `plan_objective`**：令只读查询产生写副作用并引入并发竞态，且会让仅探索未提交 Plan 的任务被误锁定为 Plan 上下文，拒绝。

## 验证边界

- 单元回归覆盖默认目标确定性、预算界限、坏契约 fail closed、用户 CAS 接管、YAML handle、提示词/Skill 摘要、Web 总览投影与 pre-v91 升级回填 SQL 守卫（`pnpm ci:unit:plan-protocol`、`pnpm ci:unit:graph-references`、`pnpm ci:unit:canvas-facts`、`pnpm ci:unit:migrations`、`executor-real.test.ts`、`official-catalog.test.ts`、`task-trace.test.ts`）。
- 隔离 PostgreSQL 集成回归接入 `plan-bootstrap.integration.test.ts`、`plan-objective.integration.test.ts`（`pnpm ci:integration:plan-protocol`）与 `schema-rebuild.integration.test.ts` / `schema-rebuild-plan-objective-fixture.ts`（`pnpm ci:unit:migrations` / GitHub Actions `gate-db-core`），覆盖真实 `v0.8.3`（schema 89）与 `v0.8.4`（schema 90）非空隔离库受控升级至 schema 91 后原目标可读、正常 CAS、既有人工 `operator_attestation` 授权与审计保全、未签收旧任务仍严格阻断、无目标自主启用、篡改拒绝、活动期绕过拒绝、DAG 完成后 Verify 补证与自动收口、用户 CAS 接管及 `require_operator_attestation=true` 严格阻断。
- 真实模型在自主 Plan v2 下的漏洞召回率与 Token 成本收益在实测前保持 `unknown`。

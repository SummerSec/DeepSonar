# 0035. 镜像工具使用观测统一采用宿主机侧横切切面

> 状态：**已采纳**（#1957；工程实现已落地，工程验收以最终提交 Actions 全绿为准）
> 决策日期：2026-12-28
> 同步日期：2026-12-28
> 来源：#1957 / [tool-usage-observer.ts](../../../apps/scheduler/src/domains/runtime-image/tool-usage-observer.ts) / [executor-real.ts](../../../apps/scheduler/src/executor-real.ts)
> 关联需求：FR-IMG-005 / FR-IMG-001 / NFR-SEC-001 / NFR-REL-009

## 背景

运行镜像持续增加安全工具、语言运行时与专用脚本。过去平台只维护镜像目录与离线手册，没有统一渠道观测哪些工具被实际调用、哪些工具缺少采集证据。如果让每个镜像各自维护统计脚本或在容器内拦截命令，不仅会增加新镜像接入成本，还会破坏不可变镜像边界并引入原始命令泄密风险。

当前 Scheduler 已经通过 `executor-real.ts` 接收归一化的 `tool.call.started` 事件流，并由 `runtime_image_versions.tools_json` 冻结每个镜像版本的工具清单（参见 [ADR-0006](0006-runtime-image-admission.md)）。这为宿主机侧单点横切观测提供了稳定切入点。

## 决策

1. **统一宿主机切面接入**：所有新镜像与镜像新增工具必须由宿主机单一横切切面（`executor-real.ts` `tool.call.started` 切入点 → `apps/scheduler/src/domains/runtime-image/tool-usage-observer.ts` → `finally { flush() }`）统一观测。不得在容器镜像内埋点、注入 PATH wrapper 或按单工具硬编码统计。
2. **声明即接入**：以当前 Job 冻结版本的 `runtime_image_versions.tools_json` 为唯一白名单真相源。新镜像或新工具在 `/opt/deepsonar/tool-manifest.json`（及 `versions[].tools`）如实声明主命令名即可自动纳入观测，无需修改调度器业务代码；包名与可执行命令名不同时，必须在 `SAFE_COMMAND_ALIASES` 登记安全别名，不得越过冻结 `tools_json` 扩大白名单。
3. **三项不变量**：
   - 仅落库规范工具名、调用计数与运行覆盖账本，严禁保存原始命令、参数或环境变量。
   - 观测写入 fail-open（经 `warnSwallowedError` 记录），不得阻塞、失败或改变主任务状态。
   - 观测状态五态严格区分，`uncollected` 与 `no_runs` 的统计值返回 `null` / `—`，不得以 `0` 替代未知。
4. **新调用通道扩展**：未来若新增非 Shell 的受治理工具调用通道，必须在同一宿主机切面模块（`tool-usage-observer.ts`）扩展事件抽取逻辑，继续受冻结 `tools_json` 白名单约束，不得另建旁路统计表。

## 状态

已采纳（2026-12-28）。宿主机切面实现、`schema v112` 账本与 `/images` 管理页「工具观测」标签页已随 #1957 落地；PostgreSQL 集成测试与真实浏览器预览待具备对应环境后补验。

## 后果

- 正面：后续新增镜像与工具默认零代码接入观测；观测逻辑单点维护，零容器污染，零原始命令落库；主任务与观测故障彻底隔离。
- 负面 / 代价：仅能观测宿主机可见的顶层 Shell 白名单直接命令，脚本内部间接调用或子进程不在本切面覆盖范围内；包名与命令名差异需维护 `SAFE_COMMAND_ALIASES`。
- 验收：`pnpm ci:unit:runtime-images`（含 `tool-usage-observer.test.ts` 对未知自定义镜像与新工具的零硬编码切面回归）、`pnpm ci:unit:scheduler-characterization`、`pnpm ci:unit:web-facts`（含 `RuntimeImageToolsGovernance.dom.test.tsx`）与 `pnpm ci:integration:runtime-image-promotions`。

## 替代方案

- **容器内 PATH wrapper 或 shell hook**：污染不可变镜像层、易被绝对路径绕过且扩大攻击面，而且每个新镜像都需要重复维护构建逻辑，因此不选。
- **按镜像或工具分散硬编码统计**：接入新工具容易漏埋点，统计口径迅速漂移，且违背切面解耦原则，因此不选。
- **落库原始完整命令行再离线分析**：直接引入凭据、Token 与业务敏感信息泄密风险，违背最小采集与脱敏原则，因此不选。

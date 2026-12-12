# Agent 运行时配置快照（#613）

> 状态：**as-built（#613 / #958）**。记录 Job 快照运行时 Profile 与 `model_budget` 冻结契约。

Scheduler 在创建 Job 时，把账号、Provider、模型、角色配置和 CLI 适配器的最终选择写入运行时配置快照（Profile）。Profile 只描述输入，不新增网关或启动入口。机器契约见 [`deepsonar.agent-runtime-profile/v1`](../packages/shared-types/src/agent-runtime-profile.ts)。

Profile 包含：

- `agent_cli`：`claude-code`、`pi` 或 `dsh`；
- `provider_ref`：Credential id 与 Provider 名称，永不包含密文；
- `model_ref`、`reasoning_effort`、`context_window_tokens`；
- `extensions`：已冻结的扩展 id、版本和 integrity；
- `system_prompt_ref`：角色说明的版本与摘要 hash，不保存原文；
- `env_refs`：环境变量名称和来源，不保存变量值；
- `native_options`：严格分隔的 `claude_code` / `pi` / `dsh` 命名空间；
- `profile_fingerprint`：以上冻结内容的 SHA-256 摘要。

## 账号选择与冻结

配置按 Job、角色或项目、平台、环境变量的顺序解析。项目可以收紧权限，不能扩大平台授权。执行时使用冻结的配置，不用最新角色配置替换历史快照。Provider 长期密钥由 Scheduler 的 Model Gateway 使用，不写入快照或沙箱。

1. Hub 在派发 Intent 前通过 `list_available_providers` 读取可见目录。目录探测结果描述模型能力，不授予选用模型的权限。
2. Scheduler 在预检和创建事务中复核 `model_ref` 与 `model_requirements`。先按项目授权和账号配置筛选模型，再按账号独占的 `agent_cli` 确定执行器。角色配置不能改写账号绑定。见[账号与模型契约](PROVIDER_ADAPTER_MODEL_DESCRIPTOR.md)。
3. 创建任务时可以通过 `runtime_profile` 指定模型、推理等级和上下文预算。Scheduler 仅在创建 Job 时合并这些值，并冻结 Provider、模型描述和适配器版本。账号不可用、模型未获准、CLI 与镜像或扩展不兼容、原生选项不受支持时，拒绝创建，不忽略字段或改用其他 CLI。

在 #958 中，Job snapshot 顶层新增 `model_budget`，由同一创建边界逐字段记录上下文与输出的显式配置、Provider 声明、客户端选值及来源；不把未知 CLI 猜成统一默认值，也不把声明当实测容量。Pi 选定模型的 `contextWindow`/`maxTokens` 与该投影一致，运行观测只作诊断，不回写历史快照。输出显式配置沿用 Pi 原生 `maxTokens`，不新增 Role/Job API；完整优先级、缺失/非法值处理及回归范围见[预算专题](PI_MODEL_BUDGET_RECOVERY.md)。工程验收以最终 SHA 的 GitHub Actions 为准。

三种 adapter 的物化和启动仍由 [`packages/runtime-sandbox/src/runtime-adapters.ts`](../packages/runtime-sandbox/src/runtime-adapters.ts) 与 Scheduler executor 负责。Profile 只描述最终冻结输入，不能被 Agent、Hub 或运行中 Job 修改。

验证入口：

```bash
pnpm ci:unit:agent-runtime-profile
pnpm ci:unit:capability-pack
pnpm --filter @deepsonar/scheduler typecheck
```

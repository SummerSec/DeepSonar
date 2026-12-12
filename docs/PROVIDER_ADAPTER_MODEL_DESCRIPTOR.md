# Provider 适配器与模型描述（#614）

> 状态：**as-built（Phase 1，#614 / #658）**。记录 Provider Adapter、结构化 Model Descriptor 与账号独占 CLI 绑定契约。

## 定位

平台管理 Provider 的启用状态、配额和审计。Hub 根据模型描述提出选择，Scheduler 根据账号、模型和项目授权决定是否接受。角色不拥有账号。

## 契约

| Schema | 用途 |
| --- | --- |
| `deepsonar.provider-adapter/v1` | Adapter Registry 行：凭据校验钩子形状、目录发现、CLI 兼容、Gateway transform stub |
| `deepsonar.model-descriptor/v1` | 结构化模型能力（context / tools / streaming / structured_output / reasoning / modalities / cost / rate_limits / health / catalog_revision） |
| `deepsonar.provider-model-snapshot/v1` | Job 冻结：adapter 版本 + route + cli/upstream model id + descriptor + catalog revision |

## 健康态

`verified` | `stale` | `probe_failed` | `unsupported` | `passthrough_allowed`

默认 **不是** `passthrough_allowed`。透传须项目级 / 平台开关显式打开，并写入 Job 快照。

## 账号与角色的关系

`Credential.agent_cli` 指定账号唯一可用的 CLI（#658）。Scheduler 在筛选候选、校验白名单和创建 Job 快照时都检查该字段。字段缺失或非法时拒绝使用账号。

创建账号时可以按 Provider 协议筛选 CLI。协议支持某个 CLI，不代表已有账号可以使用它。保存 RoleConfig 不得改写账号绑定。

## 已交付与延期范围

已交付：契约、Registry 种子、选型 helper、Job `provider_model` 冻结、Gateway 仅允许冻结模型、单测；#658 账号 CLI 独占绑定。

延期：全量 Provider 接入、真实 probe 全部迁入 Adapter、Fallback / 并发限制集成测试扩面。

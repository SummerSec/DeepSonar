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

### 目录有效期与模型冷却（#2199）

- 只有连接正常且最近一次成功发现仍在有效期内，目录才标为 `verified`。到期即标为 `stale`，Hub 默认不能据此指定模型。项目授权、账号启用子集和原生配置仍独立校验。有效期由 [Scheduler 配置](../apps/scheduler/src/config.ts) 的 `DEEPSONAR_MODEL_CATALOG_TTL_SEC` 控制。
- Hub 列举或校验可用来源时，平台对已授权、连接正常且有发现时间的过期目录发起[后台发现](../apps/scheduler/src/domains/credential/catalog-refresh.ts)。同账号只保留一次在途请求，完成后短时去重。只读管理接口不触发探测。失败、空响应或凭据在探测期间变化时保留原数据，不延长有效期，也不修改连接健康。
- Gateway 只对完整推理响应中明确指向当前模型的 `404` 启动[冷却](../apps/scheduler/src/domains/provider-adapter/model-catalog-health.ts)，并触发同一刷新流程。冷却期间从 Hub 候选中移除该账号的对应模型；目录仍列出它、允许未验证模型或开启透传都不能解除冷却。到期后重新按当前目录和授权选择。去重与冷却保存在 Scheduler 进程内，重启后只保留数据库中的目录。

## 账号与角色的关系

`Credential.agent_cli` 非空时只允许指定的 CLI；为空时按 Provider 协议判断兼容性（#1554）。Scheduler 在筛选候选、校验白名单和创建 Job 快照时都检查该约束。

创建账号时可以按 Provider 协议筛选 CLI。协议支持某个 CLI，不代表已有账号可以使用它。保存 RoleConfig 不得改写账号绑定。

## 已交付与延期范围

已交付：契约、Registry 种子、选型 helper、Job `provider_model` 冻结、Gateway 仅允许冻结模型、单测；#658 账号 CLI 独占绑定。

延期：全量 Provider 接入、真实 probe 全部迁入 Adapter、Fallback / 并发限制集成测试扩面。

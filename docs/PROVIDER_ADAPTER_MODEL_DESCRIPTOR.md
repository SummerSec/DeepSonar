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

- **区分账号配置与发现结果。** 连接正常时，Hub、提案预检和新快照按账号选模规则识别显式默认模型、启用子集和原生配置模型。它们不依赖发现时间，但仍受项目授权、CLI、连接故障、绑定和冷却限制。仅靠发现的模型必须在有效期内才能标为 `verified`。到期即为 `stale`。有效期见 [Scheduler 配置](../apps/scheduler/src/config.ts) 的 `DEEPSONAR_MODEL_CATALOG_TTL_SEC`；小幅时钟领先按[时钟容差](../apps/scheduler/src/domains/provider-adapter/model-catalog-health.ts)处理，异常未来时间不可信。
- **按需刷新。** Hub 列举或校验可用来源时，平台对已授权且连接正常的过期目录发起[后台发现](../apps/scheduler/src/domains/credential/catalog-refresh.ts)。非空目录缺少发现时间时也刷新。同账号只保留一次在途请求，完成后短时去重。只读管理接口不触发探测。
- **就绪证据。** 目录更新与 `credential.models_discover` 成功审计在同一事务提交，`model_count` 取实际写入的模型数。后台请求失败、空响应或并发改写导致的冲突另记 `credential.models_refresh`，不覆盖既有发现证据，不延长有效期，也不修改连接健康。
- **选择顺序。** 未指定模型时，按配置顺序跳过冷却中的候选，显式选模和原绑定账号不能借此换模型或越权。账号解析器同时保留原生路由引用和上游模型 ID。前者用于生成 CLI 配置，后者用于核对同模型池、容量和冷却；不能把模型名本身的斜杠当作路由分隔符。
- **选模后复查。** 负载查询后、快照冻结前只复查已选账号和上游模型，不再选模。`submit_hub_decision` 在每个 Worker 写入前再次复查。命中冷却时拒绝创建，Hub 整批回滚。管理端和 Hub 都收到 `model_ref` 修正提示，可重新查询可用模型后提交；原请求不自动重放。
- **计划预检。** `submit_plan` 的事务外快照仍是候选。预检版本失效时，按当前配置整批重新准入，不沿用旧模型或账号池。仅因冷却重算时，保留原模型，同池替代仍须核对授权、绑定、路由和容量。无法替代或写入前再次冷却时，整批回滚并返回 `422 invalid_model`。计划按任务角色提示修正，不要求提交计划协议没有的 `model_ref`。
- Gateway 只对完整推理响应中明确指向当前模型的 `404` 启动[冷却](../apps/scheduler/src/domains/provider-adapter/model-catalog-health.ts)，并触发同一刷新流程。冷却期间从 Hub 候选中移除该账号的对应模型；目录仍列出它、允许未验证模型或开启透传都不能解除冷却。到期后重新按当前目录和授权选择。去重与冷却保存在 Scheduler 进程内，重启后只保留数据库中的目录。

## 账号与角色的关系

`Credential.agent_cli` 非空时只允许指定的 CLI；为空时按 Provider 协议判断兼容性（#1554）。Scheduler 在筛选候选、校验白名单和创建 Job 快照时都检查该约束。

创建账号时可以按 Provider 协议筛选 CLI。协议支持某个 CLI，不代表已有账号可以使用它。保存 RoleConfig 不得改写账号绑定。

## 已交付与延期范围

已交付：契约、Registry 种子、选型 helper、Job `provider_model` 冻结、Gateway 仅允许冻结模型、单测；#658 账号 CLI 独占绑定。

延期：全量 Provider 接入、真实 probe 全部迁入 Adapter、Fallback / 并发限制集成测试扩面。

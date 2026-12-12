> 状态：as-built（#767 只读目标授权；验证范围包括离线 HTTP/SQL 授权链）
> 同步日期：2026-10-31

<a name="trusted-target-authorization"></a>

# 可信目标授权

本文介绍任务派发流程中由 Scheduler 管理的目标授权适配器。授权检查只读，不会通过实际写入来探测目标。

生产代码中的模拟执行器（fake executor）只驱动现有的状态机模拟。只有隔离的测试夹具会执行目标操作，且绝不使用授权服务的凭据执行这些操作。

<a name="supported-contract"></a>

## 支持的契约

授权协议为 `deepsonar.target-authorization/v1`。第 1 版仅支持以下目标描述符：

```text
reference-http/v1:<tenant>/<resource>
```

授权契约规定的操作及其顺序固定如下：

```text
reference-http.save
reference-http.publish
reference-http.trigger
```

Scheduler 构造授权请求。请求包含项目 ID、目标描述符、经 Scheduler 认证的主体 ID、租户、角色、资源、完整且顺序固定的操作链，以及所有必需的前置条件 ID。请求还包含内容的 SHA-256、规范化后任务契约的 SHA-256、派生修订号，以及有上限的时效性要求。

授权服务必须在响应中原样返回项目、目标、主体、身份和绑定信息，并逐项返回请求中的每个操作，明确标记为 `allow`。所有必需的前置条件都必须为 `satisfied`。系统绝不会把宽泛的 `read` 授权转换为 `write` 授权。

授权服务由平台管理，提供只读 HTTP 端点。任务、Canvas、Job、Agent 或客户端均不得指定或替换端点 URL、授权服务 ID、操作列表或密钥引用。

<a name="platform-configuration"></a>

## 平台配置

Scheduler 只从宿主环境读取配置。取值范围和默认值见[配置解析器](../apps/scheduler/src/domains/target-authorization/contract.ts)。

| 变量 | 含义 |
| --- | --- |
| `DEEPSONAR_TARGET_AUTHORITY_URL` | 平台管理的 HTTP(S) 授权自省端点。未配置 URL 时，系统会阻止执行要求写入目标的契约。 |
| `DEEPSONAR_TARGET_AUTHORITY_ID` | 授权服务的稳定标识。 |
| `DEEPSONAR_TARGET_AUTHORITY_SECRET_REF` | 存放密钥的宿主环境变量名，必须使用大写字母。密钥值绝不写入请求体、快照、反馈或日志。 |
| `DEEPSONAR_TARGET_AUTHORITY_ACTIONS` | 可选，操作名以逗号分隔。若设置，必须恰好包含上述三个操作名，且顺序一致。 |
| `DEEPSONAR_TARGET_AUTHORITY_MAX_AGE_SECONDS` | 授权响应允许的最长有效时长（秒）。 |
| `DEEPSONAR_TARGET_AUTHORITY_TIMEOUT_MS` | HTTP 超时时间（毫秒）。 |
| `DEEPSONAR_TARGET_AUTHORITY_MAX_BODY_BYTES` | 授权响应体的大小上限（字节）。 |

不可变的 Job 快照保存协议、适配器、授权服务 ID、配置标识、项目、目标、主体、租户、角色、资源、确切的操作列表、前置条件 ID、内容和契约的哈希值、修订号、授权服务修订号及到期时间。

快照不保存端点或密钥。配置标识的计算涵盖平台端点和密钥引用。因此，平台授权服务发生变化时，系统会拒绝执行，不会静默切换。生产环境没有目标操作端点，也没有目标操作客户端配置项。

<a name="lifecycle-gates"></a>

## 生命周期各阶段的授权检查

1. `POST /projects/:id/tasks` 在创建 Canvas 或 Job 前向授权服务核验当前授权。核验成功后，Scheduler 将结果写入其管理的 Job 快照，并在创建事务中将授权记录写入系统审计账本。该记录的类型为 `task.target_authorization`，不含密钥。现有的创建请求 Schema 会移除根层级的未知字段，因此系统会忽略调用方提供的 `target_authorization`，绝不将其作为授权依据。
2. Dispatcher 在进入 `provisioning`、创建沙箱或准备能力之前，向授权服务实时复核。请求中的 `expected_authority_revision` 使用快照中冻结的授权服务修订号。
3. `resume-frozen` 和 `rerun-current` 在中断活跃的 Attempt、撤销授权、更改 Job 状态或将 Job 置为 `pending` 之前，都会重新核验授权。
4. 新建子 Job 和系统后续 Job 时，系统从 Scheduler 管理的审计账本中取出授权记录，按 Canvas 的权威内容与契约绑定关系冻结该记录。系统忽略写入可变 Canvas 元数据的授权记录。子 Job 的载荷可以不含原始内容。复核时使用已冻结的内容哈希和规范化契约哈希，不对空字符串计算哈希。
5. `PATCH /tasks/:id` 对拟修改的内容和契约重新请求授权，并在编辑事务中追加一条宿主授权记录。核验失败时，编辑和授权记录均不提交。已有 Job 快照保留原绑定关系；后续创建的 Job 使用与之匹配的当前宿主授权记录。
6. 宿主授权配置无效或发生变化时，系统返回不可重试的错误 `target_authorization_grant_invalid`。后续 Hub/Report 的准入检查在事务保存点内执行。若准入被拒，系统会回滚整批后续任务，保留前序任务的终态结果，并以该错误为由暂停 Canvas 收敛。Plan 依赖准入遇到同一错误时，会停止推进并持久化停止状态，不撤销前序任务已有证据支持的输出。

以下情况均按拒绝处理：授权被撤销或已过期，策略或修订号发生变化，身份或目标不匹配，前置条件不可用，响应格式错误或体积超限，请求超时或发生重定向，以及平台密钥缺失。

创建请求被拒时，系统不会创建根 Canvas 或根 Job。Dispatcher 实时复核被拒时，系统保留已有 Job，不置备沙箱。重跑请求被拒时，系统不中断现有 Attempt，也不改变 Job 状态。

<a name="reference-fixture-and-limits"></a>

## 参考测试夹具与适用范围

本地 HTTP/SQL 集成测试位于 `apps/scheduler/src/domains/target-authorization/target-authorization.integration.test.ts`。测试只接受测试租户、`editor` 角色、`save-publish-trigger` 资源、夹具指定的主体，以及严格按 save→publish→trigger 排列的操作列表。

夹具的授权端点对每个操作分别返回允许决定，也可以撤销该决定、更改策略或授权范围，或让某项前置条件不可用。授权请求只携带任务内容和契约的哈希值，不携带任务原文或密钥。

适配器仅支持上述参考描述符和授权契约，不能据此断定任意外部目标均可写入。`target-client.fixture.ts` 中的客户端仅供测试使用，必须显式提供以回环地址字面量指定的 HTTP 端点，以及一份独立、公开的模拟凭据。客户端只调用 `/save`、`/publish` 和 `/trigger`，限制请求时长和报文体大小，超时即停止，不重放。生产入口既不导入也不导出该客户端。

正向测试使用真实的 Fastify 任务路由、Job 能力令牌、Control `submit_hub_decision`、语义事件摄取、Intent 和子 Job。随后，仅供测试的 Worker 驱动程序创建真实的 Attempt，持有运行中的租约，复核当前授权和前置条件，再调用回环地址上的测试夹具。驱动程序将实际 HTTP 结果连同 SHA-256 和清单保存在该 Attempt 下，并通过 Control 提交 `emit_fact` 和 `mark_job_done`。

SQL 检查覆盖 Artifact/Evidence 投影、完成回执、子 Job 和系统后续 Job 的冻结授权，以及 PATCH 对已有快照不可变性的影响。该驱动程序沿用现有的 Plan 集成测试框架，不置备真实沙箱，也不调用产品模型。

撤销授权的测试使用真实的 `dispatchOnce` / `drainInFlight` 路径，检查以下行为：

- 置备副作用和 Runner 置备调用次数均为零，不创建沙箱，也不执行目标操作。
- 恢复和重跑请求被拒后，快照、Job 状态和 Attempt 数量保持不变。再次派发时，不重放已失败的 Job。
- 授权撤销后，创建请求不改变 Canvas 和 Job 数量，PATCH 请求不改变已保存的 Canvas 和宿主授权记录。

配置漂移回归测试还覆盖没有其他活跃 Hub 时真实 Dispatcher 拒绝派发的情形：Job 保持失败状态，不留下部分创建的后续 Job 或沙箱，Canvas 收敛暂停。每次运行 SQL 测试时，测试都会创建并在结束后删除专用的临时数据库，同时清理临时证据目录。

**离线验证范围（2026-10-31）**

- 契约、派发前检查和授权共 37 项测试，包括真实 SQL/HTTP 调用链。
- 集成 Plan v2 后运行了 4 组 SQL 测试，无跳过项。范围包括配置漂移回归、Plan 输出、依赖与停止行为，以及目标（objective）的 CAS 用例。
- 另有 28 项针对 Control、Hub 和快照的定向测试。上述测试集有重叠，数量不累加。
- Scheduler 类型检查和主动 LSP 检查。

仓库级脚本 `ci:unit:task-intent` 包含授权单元测试，`ci:integration:authz-boundaries` 包含对应的 SQL 测试。上述记录仅反映离线工程验证范围，不代表远程联合 CI 的最终结果，也不构成生产目标执行或模型质量的证据。

相关需求：[FR-TASK-006](architecture/01-system-specification.md#fr-task-006-版本化任务契约与派发前校验)、[FR-JOB-009](architecture/01-system-specification.md#fr-job-009-创建时冻结执行快照)、[CON-001](architecture/01-system-specification.md#con-001-四层真相和唯一副作用执行者) 和 [NFR-REL-008](architecture/01-system-specification.md#nfr-rel-008-未知外部效果禁止猜测重放)。

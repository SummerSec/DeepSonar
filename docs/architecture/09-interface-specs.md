# 09 接口与协议边界

> 状态：**as-built**（#741）。说明 Management、Control、Gateway、流和导入接口的认证、幂等、错误和修复反馈边界；字段细节以 OpenAPI 与 shared schema 为准。
> 同步日期：2027-01-03

管理接口的路由和字段见 [`openapi.ts`](../../apps/scheduler/src/openapi.ts)，Job Control API 的动态 OpenAPI 见 [`operations.ts`](../../apps/scheduler/src/domains/platform-api/operations.ts)。路由面与 OpenAPI 一致性由 [`route-surface.test.ts`](../../apps/scheduler/src/route-surface.test.ts) 与 [`openapi.test.ts`](../../apps/scheduler/src/openapi.test.ts) 覆盖。本文解释协议语义，不复制全部请求字段。

## Management API

Management API 面向用户、Web 与受信任自动化，覆盖项目/任务、Canvas、Job 控制、Finding/报告、设置、镜像、凭据、设备、Worker、导入导出、平台 claim、只读平台版本发现与审计等入口：

- **请求格式校验（#2079）**：设置与就绪检查、角色基线确认与重置、镜像通道与拉取对账、平台领取暂停与恢复、流量策略与删除的格式错误，统一通过[校验错误映射](../../apps/scheduler/src/http-validation-error.ts)返回 `400 invalid_payload`。`issues` 每项只含点分隔的 `path` 和 `code`，不返回原始报错、正则或枚举。路径保留固定字段和数组下标。并发字典的未知键只定位到父字段；路径段非法或超长时止于上一完整字段，长度上限见[校验错误映射](../../apps/scheduler/src/http-validation-error.ts)。相同路径与校验码只返回一次。内部流量采集的接入与批量上报在认证通过后沿用此格式。缺少角色基线摘要或重置版本时仍返回 `EXPECTED_BUILTIN_SHA256_REQUIRED` 或 `EXPECTED_VERSION_REQUIRED`，版本冲突仍返回 `409`。镜像工具治理、等待分类查询和任务意图编辑的格式错误沿用同一脱敏结构，分别保留 `INVALID_REQUEST`、`WAITING_CLASSIFICATION_INVALID` 和 `INVALID_TASK_INTENT`。
- **启动期访问（#1892）**：普通重启完成数据库、运行身份和认证初始化后，按[路由清单](../../apps/scheduler/src/platform-maintenance.ts)放行会话登录、退出、改密、健康与历史查询，继续执行原鉴权和项目检查。其余操作暂返 `503 RUNTIME_WARMING_UP`。公开 `GET /health` 仅给出启动概况。具备 `tasks:read` 的控制台用户轮询 `GET /health/startup`，仅无项目限制且拥有 `images:read` 的主体能看到镜像名称、版本与失败分类。维护、数据库不可用或身份失配时仍仅允许维护健康探针，其他请求返回 `503 PLATFORM_MAINTENANCE`。
- **管理面健康（#2236）**：`GET /health` 的 HTTP 200 表示存活，顶层 `ready` 汇总镜像准备、Dispatcher 启用和 OpenSandbox 就绪状态。`opensandbox.ready` 同时检查管理面和创建、上传熔断，不触发试派。在普通响应中，`opensandbox.error` 仅返回固定原因码，`checkedAt` 为最近一次检查的时间，未检查时为 `null`。`GET /health` 与 `GET /health/startup` 都不返回管理地址。控制台按 `opensandbox.ready` 显示就绪状态，管理面可达但熔断时显示暂停领取。详见 [OpenAPI](../../apps/scheduler/src/openapi.ts)。
- **全平台指标（#2061）**：`GET /metrics` 返回 Prometheus 文本（`text/plain; version=0.0.4`）。启用认证时，抓取端必须用 `Authorization: Bearer` 发送未绑定项目的 `admin` 凭据。缺少或无效的凭据返回 `401`；缺少 `admin` 返回 `403`；绑定项目的 `admin` 返回 `403 PROJECT_SCOPE_FORBIDDEN`。本地关闭认证时，无 Token 的请求沿用内部管理员身份；显式提供的有效 Token 仍受权限和项目限制。存活探针继续使用 `/health`。
- **认证与脱敏边界**：管理 API token 以 hash/prefix 存储，明文只在创建或轮换时返回，token scope 与路径 project scope 同时校验。管理认证入口仅对健康检查、schema、bootstrap、Worker 注册与 WS ticket 保留明确例外；`/gateway` 与 `/control/v1/jobs` 使用独立 Job-scoped 凭据。认证失败与授权拒绝均写审计，但不记录 token、Provider 原文或内部堆栈；旧配置不通过兼容转换继续运行，不能借另一认证面绕过契约。
- **凭据投影与项目角色约束**：Provider credential 与平台 API token 分离，密文以 nonce/auth tag 存储，常规 credential projection 不含 ciphertext；特定 `settings_config` 字段仍受管理 scope、审计与脱敏约束，Job snapshot 投影不携带长期 secret。项目 RoleConfig 写入拒绝 `agent_cli` / `model` 且读取不暴露，导出不含这两项、导入含这两项（即使为 `NULL`）亦拒绝；全局 CLI 接受 `NULL` 表示未指定偏好。项目 Agent 设置分别表达 CLI 与凭据白名单是否显式收紧，`credential_ids_configured` 区分未配置与空名单，读取不持久化凭据 ID。readiness 检查项携带与 Job 解析同源的 RepairFeedback，悬空或停用白名单须管理员修复（#757）。
- **只读版本发现与 Worker 探针状态**：管理员只读 `GET /platform/updates` 读取 catalog 同步最近一次写入的当前部署与 `platform` 比较结果，不触发新比较，也不执行升级、apply 或 rollback，项目 token 不可调用。管理员只读 `GET /workers/:id/probe-state`（#1339）返回指定宿主探针轮次状态（`worker_id`、`check_token`、`probe_started_at`、`probe_attempted_at`、`probe_unknown_at`、`paused_at`、`pause_reason`、`resume_passes`），仅未绑定项目的平台级 `admin` 可读：项目限定 token（即使持有 `admin` scope）返回 `403 PROJECT_SCOPE_FORBIDDEN` 并写 `worker.probe_state` 拒绝审计，宿主不存在返回 `404 WORKER_NOT_FOUND`。读取不解锁，也不返回凭据。
- **远端网关（#2036）**：`POST /workers/register` 与 `POST /workers/heartbeat` 沿用 `labels`。本轮 `gateway_ipv4` 仅报告网关健康的私网地址；缺失、与控制面节点绑定不符或节点失效时不授予网关能力。详见[部署视图](07-deployment-view.md)。
- **Worker 探针解锁（#2052）**：仅已认证且未绑定项目的 `admin` 可调用 `POST /workers/:id/probe-state/clear`。请求体只接受 `expected_token`，须原样传入已人工核对的 `check_token`（非负 bigint 十进制字符串）。格式错误返回 `400 WORKER_REQUEST_INVALID`，项目限定令牌返回 `403 PROJECT_SCOPE_FORBIDDEN`，节点不存在返回 `404 WORKER_NOT_FOUND`。轮次不符或没有未知、已发起未写回标记时，返回 `409 WORKER_PROBE_STATE_CONFLICT`，不改节点。成功返回 `200 {"cleared":true}`，允许后续复检，不直接恢复派发。

### 任务下发契约（#767）

`POST /projects/{id}/tasks` 可选提交 `task_contract`，类型或版本错误按既有校验错误处理；共享 [TaskContract schema](../../packages/shared-types/src/task-contract.ts) 为字段与模板唯一机器来源。

- **创建前校验与阻塞**：201 成功返回 `task_contract_warnings`；已提供契约的 objective/targets/scope/evidence/acceptance 基本完整性或必要条件阻塞返回 `409 task_contract_blocked`、`task_contract_blockers` 与 warnings，且不创建 Canvas/Job。每项含 `code/path/message/suggestion`，不作为完整度分数也不代表自然语言意图已被理解。未提交契约的自由文本任务继续接受并返回未评估提示，工程场景不强套审计模板。
- **写入边界与保密纪律**：`workspace_write` 仅指沙箱工作区变更，不含外部业务写入或代码推送（后者属需目标核验的 `write`）。客户端不得把 `allowed_actions`、身份字段或前置条件声明当作授权证明。服务端复核当前项目网络限制及凭据存在/启用/项目范围；真实目标身份、写权限与任意材料可用性在无核验结果时保持未知。契约与提示只能使用凭据引用，禁止写入密码、cookie 或 token。详见[任务下发指南](../../skills/deepsonar-management/references/task-dispatch.md)。
- **目标授权 authority**：`reference-http/v1` 的身份与动作正向判权由宿主配置的只读 `deepsonar.target-authorization/v1` authority 提供，核对 principal/scope/action/prerequisite/content/contract/config/authority revision 与 freshness。任务不能指定 authority URL/secret 或自带 grant；系统审计保存无密钥 grant，子/系统 Job 统一继承并在 provision/rerun 实时复核。缺失或变化 grant 返回不可重试的 `target_authorization_grant_invalid`，其他拒绝或传输错误按授权域稳定错误返回，均不执行目标动作。详见 [ADR 0011](adr/0011-trusted-target-authorization.md) 与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

### 清空重试的确认前检查（#1236）

`GET /tasks/:canvasId/retry-availability` 为使用 `jobs:control` 与项目范围校验的只读入口，检查归档、活动执行与历史保留引用：返回 `allowed`，阻塞时给出具体原因与保留分类。Web 列表和详情在清空确认前调用该接口，保留分类与下一步同时用于处理实际 POST 的 409；查询通过后，重试仍按原事务内的当前事实、设备与执行配置准入。通过任务工作台「下达任务」另建任务继续走原创建权限与设备授权。

`DELETE /tasks/:canvasId` 和 `POST /tasks/:canvasId/retry` 在取消执行或清理数据前检查保留引用（#2051）。命中时返回 `409 TASK_DELETE_KNOWLEDGE_RETAINED`，`retained` 只列非零计数，`retained_kinds` 列出全部分类，`retained_reason` 区分仅设备历史与其他保留记录，`next_action` 指向归档或另建任务。除知识、续做预算与设备历史外，还检查：

| `retained` 计数 | `retained_kinds` 分类 | 保留范围 |
| --- | --- | --- |
| `quality_observations` | `quality_observation` | 引用待删发现的不可变质量观测 |
| `external_duplicates` | `external_duplicate` | 清理范围外将待删发现标为重复目标的处置；同批删除的不计 |
| `external_jobs`、`external_reports` | `external_reference` | 外部执行的父级或预算引用、其他画布的报告来源 |

工作区快照不属于保留分类（#2042）。命中任一保留项时，挂载与快照都不变。检查通过后，硬删除一并清理画布的挂载与快照，清空重试只移除旧 Job 的挂载。`POST /tasks/:canvasId/archive` 同步归档活跃快照，取消归档不恢复快照。任务归档和单快照归档均释放活跃配额、回收运行只读卷。历史挂载、对应快照和内容保留供只读审计，只有无作业引用的快照才在宽限期后清理。硬删除任务才移除全部快照，并回收没有其他引用的内容。升级前已归档画布下的活跃快照不会自动归档或删除，回收运行卷后仍可按原权限下载。

只读预检与重试使用同一口径。Web 对保留冲突只展示中文原因和下一步，不显示请求路径、约束名或数据库错误。

Fact 列表、详情与人工动作响应的只读 `usage` 投影分别描述用途、当前 Finding 实际引用与待处理原因（#1019）：列表采用有界范围查询，详情再读取留存证据与当前 Plan 判据，截断与无法确认明确呈现未知。`GET /canvases/:id/facts/summary` 沿用 `tasks:read` 与项目范围校验，提供不受 50 条分页截断的任务级 Fact 状态分桶计数、canonical Finding 支持/反驳冲突数及最近事实更新时间，供任务工作台总览独立刷新（与 `GET /projects/:id/findings/summary?canvas_id=...` 配套；读取失败界面显示「暂不可用」，不回退假 0）。投影不授予写入权限，详见[证据追踪](../EVIDENCE_TRACE.md#事实用途与待处理投影1019)。

### 删除项目任务队列契约（#1180）

项目任务队列的读取、暂停/继续、追加与显式让位 API 已全部删除，不保留别名或兼容响应。创建请求的入队选项、任务/画布列表与详情的队列专属投影、共享类型、OpenAPI、权限及路由清单同步删除，旧字段不获兼容成功响应。UI 与管理 Skill 不再调用旧入口；普通创建、定时及任务自身暂停/取消/重试保留原契约，详情与历史按既有权限读取。详见[删除专题](../PROJECT_TASK_QUEUE.md)。

### 不限配额接口（#1123）

**模型协议并发（#2076）**：`PATCH /global-settings` 按协议合并 `rules.maxConcurrentByProvider`。例如 `{"rules":{"maxConcurrentByProvider":{"gateway":null}}}` 只删除统一网关的上限，省略的协议保持原值。正整数设限，`0` 暂停新领取，`null` 不入库。协议与数值上限见[共享定义](../../packages/shared-types/src/index.ts)和 [OpenAPI](../../apps/scheduler/src/openapi.ts)。GET 与 PATCH 都返回保存后的规则、生效规则和 `active_by_provider`；占用按 Job 冻结的协议统计，计入 `claimed`、`provisioning`、`running`。

`PATCH /global-settings` 的三个并发键接受 `null` 或 `1–1000` 整数；`0`、负数、小数、字符串和越界数返回 400 并指出字段。`rules` 表示已存声明，`effective_rules` 表示含环境变量与有限全局上限约束的生效投影：其中 `maxGlobalJobs` 与 `maxJobsPerProject` 未持久化且未配环境变量时为 `null`（不限），`maxConcurrentProvisioning` 未持久化且未配环境变量时默认 `2`（未落库覆盖的旧部署升级后同样按 `2` 生效；显式写入 `null` 或 `PROVISION_CONCURRENCY=unlimited` 维持不限）；未修改字段不回写生效值，显式 `null` 持久化并覆盖环境变量限制。全局/项目/角色/Job 运行时护栏同时支持 `shellCommandTimeoutSec` / `shell_command_timeout_sec`（`10–10800` 秒整数，默认 `300`，仅作用于受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用，非法值返回 400）。

项目设置 `maxConcurrentJobs=null` 清除项目覆盖并继承全局，`0` 暂停新 claim；全局不限时仍允许显式有限项目值。项目列表 `max_concurrent_jobs` 与 Dashboard `global_cap` 均可为 `null`（无有限分母时 `utilization` 为 `null`）；`/dashboard/ops` 的 `jobs.concurrency.active` 与 `utilization` 仅统计实际占用执行槽位的 `claimed`、`provisioning`、`running`，排除 `pending` 与 `waiting_human`。`GET /health` 的 `concurrency_limits` 暴露三项当前全局生效值（字段 `null` 为不限，整对象 `null` 表示读数不可用），权限与就绪条件不变。

Dashboard 汇总 `totals` 契约区分（#1995 / #2011 阶段 1）：`GET /dashboard/overview` 与 `GET /dashboard/ops` 均统一按所属项目有效 `minVerifySeverity` 收敛 Finding 统计并排除已驳回（`refuted`/`false_positive`）、归档（`archived`）与确认误报（`rejected_fp`），同时返回可选次级计数 `below_threshold_findings` 与 `excluded_or_archived_findings`。`GET /dashboard/overview` 的 `totals` 仍保留必填非负整数 `open_needs_human_findings`（开放处置集合 `open` / `accepted` / `human_reproducing`，`COALESCE(disposition, 'open')`），`distributions.findings` 保留原始 `verify_status` 分布键（含 `refuted`/`inconclusive` 以便与 `ops` 键集对称）；`GET /dashboard/ops` 的 `totals` 不包含 `open_needs_human_findings`，调用方不得将两个端点的 `totals` 共用同一类型。

### 运行扩展快照（#2071）

所选扩展沿用 `GET /jobs/:id` 的只读快照 `component_materialization_pack` 与准备记录 `runtime_evidence.prepared_component_pack`。Hub 的 `list_available_agent_clis` 同时返回 `pi_extensions`，列出扩展 ID、版本、最低镜像版本、兼容镜像及版本、出网要求和当前项目可用的镜像键，提案仍使用 `pi_extension_ids`。见[组件物化](../EXTENSION_MATERIALIZATION.md)。界面区分缺失快照、格式异常和明确无扩展。

### 退休运行镜像（#964）

运行镜像市场不返回[精确退休 key](../../packages/shared-types/src/runtime-image-retirement.ts) 的旧 DB 行；registry API 返回原目录完整校验后的当前产品投影，明确携带 `excluded_retired_image_keys`，不冒充原发布签名原文。对退休产品的 manual/import、官方登记/本地采用、启用/批准/复扫与定向拉取请求一律返回 `410` 与稳定 `error_code: RUNTIME_IMAGE_RETIRED`，直接版本 ID 解析亦不可绕过。历史 usage/Job、Evidence 与审计读取保留，不赋予新执行许可。排队 pull/scan 副作用前拒绝与运营边界见[下线专题](../DEPRECATIONS.md#软件拒绝边界9642026-11-07-核对)；HTTP/PG 回归接入 promotions CI。

### 镜像工具使用观测与需求审议接口（#1957）

- **Control API（非阻塞）**：`submit_runtime_tool_request` 允许业务与协调角色提交镜像工具需求（`tool_name`、`tool_kind`、可选 `target_image_key`、`reason`、可选 `suggested_source`）。参数可修正错误返回 `ControlInputError` / `RepairFeedback`，单次拒绝不中断主任务；按 `(target_image_key, normalized_tool_key)` 自动归并，按 `(request_id, job_id)` 去重认同。
- **管理端查询（`images:read`，项目级 token 强制隔离本项目）**：
  - `GET /runtime-images/tools/observability`：支持 `project_id`、`image_key`、`version_id`、`status`、`search`、`include_historical`；默认严格仅返回当前最新可信版本，查询历史非当前可信版本需显式传 `include_historical=true` 或指定 `version_id`（#2008）；返回五态观测状态，`uncollected` 与 `no_runs` 的统计值为 `null`。
  - `GET /runtime-images/tool-requests`：支持 `project_id`、`target_image_key`、`status`、`tool_kind`、`search`、`sort`（`jobs` / `projects` / `newest`）。默认和其他状态下，父需求汇总并去重子需求的认同。`status=merged` 只统计各子需求直接收到的认同和理由。项目视图只列本项目参与的需求，子需求数也只统计本项目参与的条目。展示和搜索建议来源时只使用本项目提交的来源。父需求优先取直接收到的来源，缺少时取已合并子需求中最早的来源。已合并视图只取各子需求自身的来源。不返回其他项目的理由、`job_id` 或 `project_id`。
- **管理端写入（拒绝项目级 token）**：
  - `POST /runtime-images/tool-requests`（`images:manage`）：维护者提报或自动归并工具需求。
  - `POST /runtime-images/tool-requests/:id/support`（`images:manage`）：维护者首次认同返回 `action: "supported"`。同一维护者已认同父需求或任一已合并子需求时，从父、子入口再次认同都返回 `action: "already_supported"`，不新增投票、认同审计或刷新更新时间。两者均返回 `request_id`、`support_job_count`、`support_project_count` 和 `human_support_count`，见[共享契约](../../packages/shared-types/src/runtime-image-tool-governance.ts)。
  - `POST /runtime-images/tool-requests/:id/review`（`images:approve`）：维护者更新审议状态（`open` / `under_review` / `planned` / `implemented` / `rejected` / `merged`）并写 `audit_logs`；绝不自动安装、删除或修改镜像、授权、角色或运行中任务。

### 管理 Skill 的当前契约（#996）

[Management Skill](../../skills/deepsonar-management/SKILL.md) 及 Python CLI 遵循现行 credential-first 契约：RoleConfig 不再写账号绑定或 `reasoning`，项目角色由 Hub/Job 在可见目录内选择且不设角色启用开关。旧 `project-settings update --roles` 在发请求前明确拒绝；项目 CLI/Provider 白名单仍是授权边界，不因删角色开关而放宽。

全局与项目 RoleConfig 全量 PUT 分别校验 `expected_config_id` 与 `expected_version`（正整数）。工作台首次创建项目覆盖时发送 `expected_config_id: null`，不传全局版本，要求目标记录不存在。更新时同时提交所读配置 UUID 和版本，避免误写删除后重建的同版本记录。两项均省略时按声明创建或覆盖。服务端在写事务内串行核对条件，由唯一索引保护并发插入；条件不符或另一请求抢先创建均返回 `409 ROLE_CONFIG_VERSION_CONFLICT`。PUT、知悉与重置均在写事务内投影本次完整结果，不在审计后回读。工作台仅接受同一配置递增一版的知悉或重置响应（#2041）。

RoleConfig 提示词层（#1888）支持 `instructions_mode`（`append` / `replace`，`replace` 正文不可为空，返回 `INSTRUCTIONS_REQUIRED_FOR_REPLACE`），视图同时投影只读内置基线、已确认基线、`builtin_baseline_status`（`current` / `updated` / `unacknowledged`，缺少历史确认记录归入 `unacknowledged` 而不误报已更新）、`has_builtin_update` 与组合后的 `effective_instructions_markdown`；原 `role-configs sync-builtin-prompts` 已移除，改为 `POST /role-configs/:id/acknowledge-builtin`（须传 `expected_builtin_sha256`，可选 `expected_version`）与 `POST /role-configs/:id/reset-instructions`（须传 `expected_version`），版本或基线不一致返回 `409`（`ROLE_CONFIG_VERSION_CONFLICT` / `BUILTIN_BASELINE_CHANGED`）并保留最新内容（管理 CLI 对应 `role-configs acknowledge-builtin` 与 `role-configs reset-instructions`），仅对内置角色开放并保留非提示词配置。`pnpm ci:unit:management-skill` 通过离线 CLI 请求与真实 `RoleConfigPutBody` 校验分层指令参数、新子命令与已删参数拒绝（工程验收以最终 SHA 的 GitHub Actions 为准）。

### 全局 Skill 源候选审批（#960）

平台源属于全局供应链控制面，源登记、同步、删除与信任/启用操作均要求全局管理授权，项目受限主体不能修改所有项目可见的源：

- **同步暂存与展示**：第三方 `POST /skill-sources/:id/sync` 仅核验并暂存候选，`force` 只要求重拉内容，不绕过 branch、CAS、取消、身份或审批门，返回 SHA/hash 与 `updated` 不代表发布。列表/详情分别展示已批准 live 与 nullable candidate 元数据、最近检查与安全错误分类，不把 B 的核验时间覆盖成 A 的新鲜度。
- **显式审批与实例防重放**：第三方 `POST /skill-sources/:id/trust` 的 trusted 请求必须显式携带 `candidate_hash`（SHA-256 hex）、字符串 `expected_epoch` 与调用方所见 `expected_instance_id`，禁止隐式采用最新或旧 live 目录。服务在 source 行锁内精确核对 hash、epoch、期望实例、描述符实例/repo/branch 与 CAS，删建同 ID/hash/epoch 不能消费旧审批；失败保持 live 与 RoleConfig 不变。`quarantined` / `disabled` 管理写入同样校验实例与 epoch；审批 actor 仅取认证主体。
- **登记复用与包导入约束**：登记按规范仓库/分支复用，不覆盖同名异源。平台包声明的源 UUID 若落到另一目标 UUID 而导入角色仍引用原 UUID，则拒绝整笔事务，不改写 selector raw 也不重绑旧 Job。项目 DTO 的 `project_enabled` 表示已保存选择（缺行继承默认），真实准入另取平台 trusted+enabled 与有效批准目录交集。批准默认启用（显式 `enabled` 按请求），发布、selector heal 与系统审计同事务提交，请求审计保留 HTTP 上下文。机器字段与错误映射见[源路由](../../apps/scheduler/src/domains/skill-source/routes.ts)与[审批服务](../../apps/scheduler/src/skill-source-catalog-lifecycle.ts)。
- **启用、撤销与官方源**：全局 `enabled` 影响所有未显式收紧项目；项目源绑定只能进一步禁用平台已批准源，不能批准候选或扩权。批准 B 后新 Job 冻结 B，旧 Job A 不切换 CAS 也不自动撤权；显式 disabled/撤信任沿 source/project epoch 撤销旧 Job 读取，重新启用不复活旧 epoch Job。第三方 disabled 源须先转回 `quarantined`（不启用）、同步生成当前 epoch 候选后再审批。官方源手动 `sync` 复用正式发行检查，列表投影 `official`、`official_catalog_version` 与最近检查结果；恢复官方源提交 `trust_status=trusted`、`enabled=true`、期望实例与 epoch，沿用发行验证，项目停用保持生效。对于由 `v0.8.2` 升级至 `v0.8.3` 漏种官方业务源 `f250...` 的受影响实例，提供平台级显式恢复接口 `POST /skill-sources/official-skills/recover`（`skills:write`，拒绝项目受限主体，须显式传 `confirm: true` 与 `reason`，支持 `dry_run`；校验 `audit_logs` 无 `f250...` 删除审计、`f150...` 指向 `DeepSonar.git` 且无 ID/名称/规范仓库冲突后同事务补建、继承停用策略并写审计，见[官方源恢复服务](../../apps/scheduler/src/domains/skill-source/official-skills-recovery.ts)，#1609 P1-3 / #1588）。

注意力成本上，明确区分「已批准可下发」与「候选待审批」，同 hash 健康检查不反复要求审批，缺损/失败/pending 不伪装为健康，Job/Canvas 陈旧与待审 warning 仅作创建期观察。验证入口为 `pnpm ci:unit:startup-gate`、`pnpm ci:unit:project-knowledge`、`pnpm ci:integration:platform-api`（工程验收以最终 SHA 的 GitHub Actions 为准）。

### 项目凭据引用保护（#914 切片）

- **凭据编辑（#2059）**：[连接管理](../../apps/web/src/ProviderAccountFlow.tsx) 保存时显式提交 `project_id`（全局为 `null`，项目管理员锁定本项目），由服务端校验任务引用。拒绝时保留草稿并展示原因。编辑不传 `agent_cli`，由下述迁移规则决定绑定。
- **地址来源（#2163）**：`POST /credentials` 创建模型凭据时，`metadata.base_url` 缺省且能从 `settings_config` 提取地址时，将该地址写入元数据。`PATCH /credentials/:id` 仅对 `gateway` 推导并保存缺省地址。其他协议只改原生配置时保留元数据原值或缺省状态，显式提交 `metadata` 时按整对象替换。
- **原生连接编辑（#2163）**：[简单表单](../../apps/web/src/credential-config-settings.ts) 优先显示 `metadata.base_url`，缺省时从原生配置提取。Pi 的自定义请求头写入 `providers.<route>.headers`，DSH 写入 `config` YAML 的 `llm-pi-ai.providers.<route>.headers`；清空只删除该路由的请求头。没有路由表的扁平配置仍使用顶层 `headers`。更改地址时，同一请求更新元数据与该路由已声明的 `baseUrl`、`baseURL` 或 `base_url`。只有原生字段变化时才提交完整 `settings_config`，保留其余字段。无法确定唯一路由、无法解析 `config` 或配置使用 `env`、`options` 等非扁平结构时，表单禁用地址、请求头和预览，提示改用原生配置，不影响改名。此时若缺少明确的连接地址，不能切换到统一网关。
- **保存校验（#2163）**：`POST /credentials` 和 `PATCH /credentials/:id` 在写入模型连接前，用[网关与探活共用的解析器](../../apps/scheduler/src/provider-custom-headers.ts)校验最终元数据和配置。地址冲突返回 `400 GATEWAY_PROVIDER_ENDPOINT_MISMATCH`。原生路由同时带顶层 `headers`，或路由、模型定义和模型覆盖中的请求头名称、值、数量或长度不合规时返回 `400`。判断只看目标配置，迁移到 `gateway` 时可以同时替换为含合法请求头的扁平配置。拒绝时不写库，不改变排队或等待人工处理任务的绑定指纹。
- **草稿预览（#2059）**：编辑时须重新填写密钥，才能以当前连接类型、地址、协议偏好和自定义请求头调用 `POST /credentials/models/preview`。未填时可保存其他修改，但不发预览请求。预览不读已存密钥，不调用会更新健康状态与模型目录的 `POST /credentials/:id/models`。保存后的连接测试与列表的「测试并同步」仍针对已保存配置。
- **凭据迁移（#2058）**：`PATCH /credentials/:id` 切换到 `gateway` 时清除旧 CLI 绑定。显式绑定单一 CLI 返回 `400 CREDENTIAL_CLI_INCOMPATIBLE`。`metadata` 按整对象替换，省略则沿用已存值。网关地址缺省时从本次生效的 `settings_config` 提取，仍无有效地址返回 400。
- **冻结快照保护**：变更协议或 CLI 绑定时，任何项目仍有 `pending`、`claimed`、`provisioning`、`running` 或 `waiting_human` Job 引用该凭据，接口返回 `409 CREDENTIAL_IN_USE_BY_RUNNING_JOBS`。`affected_jobs` 仅列出调用方可见的任务 ID 与状态。任务结束后再提交，成功时只返回凭据，不改写 Job 快照。

- **影响查询与作用域隔离**：`GET /credentials/:id` 的 `impact` 与 `GET /credentials/:id/impact` 仅返回 actor 可见项目的 `project_references`（`count` 为该作用域完整计数，`items` 按[引用查询](../../apps/scheduler/src/credential-project-references.ts)有界返回）；读全局凭据不授予跨项目查看权。DELETE 的完整性判定检查全部项目，存在 `enabled_credential_ids` 或 `default_credential_id` 引用时返回 `409 CREDENTIAL_PROJECT_REFERENCE` 及修复指引，响应仍只展示可见引用。
- **历史用量引用（#1002 P1-7）**：`usage_history` 返回 actor 范围内全部状态的 `token_generations` 与 `ledger_entries`，按同 Job/项目账本引用去重计数，不返回历史正文或扩权，见[历史预算契约](../MODEL_GATEWAY_TRANSPARENCY.md#删除凭据与历史预算1002-p1-7a)。
- **PATCH 与 DELETE 锁序互斥**：设置 PATCH 在项目 `FOR NO KEY UPDATE` 锁内合并配置，按 UUID 顺序取得与 DELETE 共用的凭据行锁并持锁至提交（允许凭据迁移外键 `KEY SHARE`，避免双向死锁）。设置写入重验新增与保留的全部引用是否 active 且属于全局或当前项目，失效返回 `400 provider_credential_allowlist_stale` 并保持原配置；模型/回退按缺省账号名单重验，清除或收窄缺省账号时清除配对模型，显式提交无账号模型则拒绝。缺失白名单键表示不收紧，显式 `[]` 禁止全部账号，不自动删键、换账号或改写历史 Job。
- **字段级写入防旧引用复活**：不修改凭据的配置入口不得回写整对象：Skill configured 标记与 convergence 快捷规则做 JSONB 字段级更新，启动清理用原配置 CAS，导入合并在事务锁项目后重读当前值。
- **终态历史凭据删除（#1002 P1-7A）**：同事务撤销全部 Gateway token、删除秘密凭据并置空 token 的 credential 外键，保留 token 与 usage ledger 身份、累计额度与精确用量；无凭据 token 仅允许 `revoked`，`revoked_job_token_count` 仅计本次原 active token，重复删除返 404，未结束 Job/扫描/项目引用仍返 409。
- **OCI 导入与删除互斥**：`POST /runtime-images/import` 在创建镜像、版本与扫描的同一事务内锁定并校验所选 OCI 凭据，持锁至扫描提交：导入先提交则 DELETE 返回 `409 CREDENTIAL_SCAN_IN_USE`，删除先提交则导入返回 400 且不留残余记录。公开镜像导入保持原契约。

行为回归接入 `pnpm ci:integration:credential-delete`（覆盖双项目 HTTP 负例及 PostgreSQL delete-first / write-first 并发屏障）。删除前直接展示阻塞与修复入口，不增加自动修复决策或扩权。

### 凭据容量与健康反馈（#1078）

**连接测试（#491、#2038）**：`POST /credentials/:id/test` 对 `anthropic` 和 `openai` 按 [Job 选模规则](../../apps/scheduler/src/domains/provider-adapter/unified-gateway.ts)取首个可用模型。显式选模模式下先取 `default_model`，再取 `enabled_models`，仅 `all_discovered` 补充目录；未指定模式时原生配置中的模型优先。原生协议声明优先，否则按 Provider、`wire_protocol` 和绑定的 CLI 选择协议。未绑定的 OpenAI 凭据默认用 Responses。推理成功即通过，推理返回 401 才判认证失败。目录返回 401、403、404、405 不判认证失败。`gateway` 仍按 [ADR-0028](adr/0028-unified-gateway-provider-model.md) 检查 `/api/hello` 和 `/v1/models`。

readiness 与严格 resolver 在全部候选满额时返回稳定 `provider_credential_all_at_capacity`（RepairFeedback `transient_retryable`，下一步 `wait_for_provider_capacity`，预检示 `CREDENTIAL_AT_CAPACITY` 警告）。临时健康排除后全部不可用或冻结账号不健康返回 `provider_credential_health_unavailable`（预检示 `CREDENTIAL_HEALTH_UNAVAILABLE`，下一步检查连接）；显式授权引用失效整次返回 stale 错误。Job 创建内部允许保存容量等待决定并保持 `pending`，领取按固定间隔重读，无最大排队时长或超时取消策略。

新快照可选 `credential_selection` 记录版本、观测时刻、选择理由与候选三层容量，`capacity_wait` 仅在创建期容量阻挡时出现，不含等待 deadline 或执行 timeout 预算。字段语义与跨 Provider 未交付边界见[运行时视图](06-runtime-view.md#凭据与-cli-解析757)，历史快照保持冻结。

### 项目默认 Provider 账号选择（#914）

项目 Provider 面板经既有 settings PATCH 显式设置、更换或清除 `default_credential_id`：候选须为 active、全局或当前项目可见且在项目凭据与 CLI 启用范围内（未配置白名单为未收紧，显式 `[]` 无候选，不自动选其他账号）。失效引用清理控件保留；默认账号不可用时须用户显式清除或更换，加载失败不得视作空名单清除配置。

- **配对模型与草稿保护**：更换默认账号时 Web 清除旧模型与备用模型引用；若同次为新账号显式选模型则同笔提交 `default_model_ref` 与 `fallback_model_refs: []`，否则提交 `default_model_ref: null`。候选只取账号 `settings_config_json` 已配置模型，空目录或多候选均不自动选；普通保存保留未编辑模型，失效模型保持可见并要求显式修复。健康检查返回等价设置时保留编辑草稿，真实配置变化才加载新值并提示重新确认。
- **单 Job 重跑诊断导航**：Job 详情、列表与画布单 Job 重跑保留原确认流程，读取 `SNAPSHOT_STALE` 的解析失败标记与结构化 `repair.code`（不按 `resolution_error` 自由文本猜测原因）：仅 `provider_credential_allowlist_stale` / `provider_credential_multi_match` 导向已知 Job 项目的 `settings?tab=roles` 与凭据页，普通身份漂移或其他权限/预算/租约拒绝不冒充账号失效。导航不触发重跑，请求身份隔离迟到响应，区分「已入队但刷新失败」与「入队被拒」。回归接入 `pnpm ci:unit:credential-compatibility`、`pnpm ci:unit:capability-pack` 与 `pnpm ci:integration:recovery`。

### 建单与唤醒的快照冲突（#2067）

管理接口创建任务、接收项目事件、直接建单或唤醒 Hub 时，角色与凭据不匹配会返回 `409 SNAPSHOT_STALE`。响应包含 `stale_fields: ["current_snapshot_unresolvable"]`、`resolution_error` 和 `next_action: "fix-current-configuration"`。有结构化修复建议时返回 `repair`。修复当前配置后再提交，不按冻结身份漂移执行 `rerun-current`。

建单失败时不保留新画布和根节点。启动、继续执行、清空重试与强制恢复失败时保留原任务和暂停状态。立即运行 Hub、发送人工消息或提交评论触发同一冲突时，不写入新 Job、人工节点、消息或评论。目标已停止时的[评论保存规则](#finding-评论的停止目标拒绝1002)不变。

### 项目默认模型与创建冲突（#966）

项目 CLI/凭据启用范围只约束候选，不自动确定模型。任务/Hub 显式提案优先于项目配对默认模型，再沿用全局角色模型，不恢复项目 RoleConfig 身份覆盖；入口 Hub 与后续 Worker 共用该解析路径，账号范围、健康、模型名单与镜像准入保持 fail closed。

任务创建 POST 失败在提交区复用 `SNAPSHOT_STALE`、`stale_fields` 与 `repair`；快捷创建同时读取 `ready=false` 预检失败 check 的同一 `repair`，拒绝时不调用创建 API。两者仅从已知模型冲突 `expected` 投影请求模型与有界候选（过滤非法标识/URL，不回显原始 `resolution_error`、Provider 文本或堆栈）；预检 scope 匹配当前项目，POST 拒绝绑定发起项目，切项目清旧反馈并隔离迟到响应。非模型冲突解析失败只示固定配置检查说明，提示保留至下次提交、切项目或关表并提供已知配置入口（不自动执行任务）。

| 注意力成本 | 处理方式 |
| --- | --- |
| 用户需要决定 | 显式选择项目默认账号/模型，或修正全局角色默认；不替用户任选候选 |
| 减少的负担 | 避免把「仅启用 Pi」误当作默认模型已配置，创建失败后可直接看到冲突与修复位置 |
| 新增代价与去重 | 沿用已有 settings 字段与可搜索选择器；提交区只投影可行动诊断，不重复输出完整错误链 |
| 工程验证证据 | 覆盖配置 PATCH/回显、空目录与多候选、Hub/Worker 优先级、诊断脱敏与两处创建接线；`pnpm ci:unit:web-quick-start` 组件回归覆盖失败预检不建任务、项目切换与迟到反馈隔离（工程验收以最终 SHA 的 GitHub Actions 为准） |

### 设备租约释放（#2033）

- Scheduler 把 Broker 签发的 `lease_id` 原样写入 `device_leases.id`。只接受规范小写 UUID。传输类型不符、ID 不合规或落库失败时，按回执原键归还。Job 终态、人工释放与 Reaper 回收都使用账本中的同一 ID。
- Broker `POST /lease/release` 返回 `{ok: true, released: boolean}`。`true` 表示命中租约（含幂等重放），`false` 表示账本没有该 ID，Scheduler 记录 `release_broker_lease_missing` 告警。非 2xx 或回执不合法按通知失败记录，不撤销平台已提交的释放。
- 管理员调用 `POST /device-leases/:id/release` 释放对应 Job 的在途租约。`released` 是平台结束的租约数。`rig_pushes` 是准入清单推送结果数组，每项包含 `rig`、`devices`、`ok`，成功附 `revision`、`mode`，失败附 `reason`。未配置时返回空数组。推送失败不回滚释放。

### Job 诊断、设备绑定与 PTY 续做许可

#### 按执行归因与恢复统计（#2092）

- `POST /jobs/:id/rerun` 和 `/resume` 使用冻结快照，`/rerun-current` 按当前配置重新冻结。三者都要求 `jobs:control`，沿用项目、终态、快照、断点、预算与权限检查。只有最新执行与作业同为对应失败终态时，入队事务才在操作审计中记录 `source_attempt_id` 和 `target_attempt_no`。审计失败回滚入队。内部自动续做不写人工来源，重跑不授予外部效果重放许可。
- `GET /jobs/:id` 的 `attempts[]` 和 `device_binding.attempts[]` 按执行返回 `failure_reason`、`recovery`。仅统计失败、超时、失联。失败码取调度器写入的 `outcome_json.reason`，去除首尾空白后为空或缺失时读同次 `state_json.outcome.reason`，按[有限枚举](../../packages/shared-types/src/index.ts)归类；缺失或无法识别时，超时、失联按终态分类，其余归入 `other`，界面显示「现有记录未确认具体原因」。仅展示分类，不回显错误原文。
- 只有同一作业的下一序号执行存在时，才判断重试来源。`provision_retry` 和 `provision_admission_deferred` 标为 `auto_provision_retry`，仅前者消耗自动准备重试预算。模型断流、上下文超限等须有布尔值 `retry_scheduled=true` 才标为 `auto_retry`。优先取终态记录，标记缺失且原因不冲突时才取同次状态记录。
- **验证交接**：同一失败执行的终态或状态记录须同时包含 `reason=deterministic_verify_fallback` 和布尔值 `handoff_to_llm_verify=true`，且两份记录的原因与交接标记均无冲突，才标为 `auto_retry`。仅有原因、通用调度标记或下一次执行都不能证明交接。
- **原生只读摘要续做**：首次执行失败后，只认调度器的成功系统审计 `job.recovery_resumed`。按 `deepsonar.pty-recovery/v1` 核对项目、作业资源与载荷中的作业 ID、原执行 ID 和实际直接后继序号。匹配时标为 `auto_retry`，重复审计只计一次。仅有声明或释放记录不计入。统计不授权执行。
- 人工重跑须有成功审计，且同项目、同作业的来源 ID 和实际紧接的执行序号都匹配，才标为 `manual_rerun`。尚未记录到后续执行为 `none`，不能据此断言没有重跑操作；有后续执行但来源未确认为 `unknown`。重复审计只计一次。非失败执行两字段均为 `null`。
- `GET /dashboard/ops` 按项目权限统计近七个上海日历日结束的失败执行（基线 2027-01-02）。`jobs.failure_reasons[].key` 为失败码，`count` 为次数；作业后来成功也保留先前失败。`jobs.manual_recovery.ratio` 的分子 `manual_rerun` 只计人工重跑且直接后继成功的次数；分母 `recovered` 仅计来源可确认为人工重跑或平台自动恢复（含验证交接和原生只读摘要续做），且直接后继成功的记录。来源不明、直接后继失败或结果未确认时，即使更晚的执行成功也不计入。分母为零时返回 `null`，看板显示「未记录」；仅当分母大于零且分子为零时显示 0%。统计只读，不触发重试。
- 全平台管理员抓取 `deepsonar_job_attempt_failures_7d`（Gauge），按 `failure_code`、`recovery`、`recovered` 分组，复用[同一聚合](../../apps/scheduler/src/attempt-failures.ts)。只汇总 `recovered="true"` 样本即得分母，再限定 `recovery="manual_rerun"` 即得分子。无分子样本按零计，无分母样本不显示比例。

#### Job provision 诊断读回（#1002 P2-10）

`GET /jobs/:id` 的 `provision_diagnostics` 沿用 `tasks:read` 与项目/Job scope：仅查询原 Attempt 首次 immutable audit 引用，以数据库规范 Job ID 比较文本归属（UUID 大小写不影响结果），复核 `system/scheduler`、项目/Job/Attempt、版本与固定字段，不赋予 audit 管理权限。

投影只返回来源、时间及固定阶段、HTTP 状态与布尔信号；未知或旧引用不回填，SDK/body/env/审计元数据与容器日志不进入响应。读取预算见[实现源码](../../apps/scheduler/src/provision-failure-evidence.ts)，正常无引用 Job 不查 audit。引用与审计同事务在正常清理前发布，不改 lifecycle/效果/预算；[SQL/HTTP 回归](../../apps/scheduler/src/provision-failure-evidence.integration.test.ts)接入 `pnpm ci:integration:platform-api`。

#### 设备绑定诊断（#1211）

设备任务的画布、根节点与首个 Job 在同一创建事务提交，冻结或设备准入失败全部回滚（项目未启用设备、未知设备组、禁止出网回归均核对记录数）；快捷创建在新建项目前提示设备任务需已有项目及独立设置。Web 任务工作台与快捷创建共用设备需求编辑器，将显式 adb/hdc、设备组、设备 key 与匹配角色提交至 `POST /projects/:id/tasks` 的 `device`（默认省略）；`verifyTaskDeviceCreation` 在真实 Management HTTP 与 PostgreSQL 上核对完整链路，回归接入既有 device-lease 工作流。

`GET /jobs/:id` 提供只读 `device_binding`（沿用 `tasks:read` 与项目/Job scope），仅投影平台已记录事实：需求是否冻结在 Job 快照（执行期唯一权威）、是否只写在画布 `target_json`、Job 角色是否命中 `roles`、以及是否真正获得过租约（设备 key、rig、授予/到期/释放时间与释放原因）。固定状态分档如下：

| 分档 | 含义与判定依据 |
| --- | --- |
| `not_declared` | 任务与画布均未声明设备需求，调度器不申请租约 |
| `not_attempted` | 已声明需求但尚无执行记录，不能判定申请失败 |
| `not_applying` | Attempt 角色不在 `roles` 范围内 |
| `attempted_no_lease` | 有执行记录但尚无租约，申请进度未确认 |
| `acquire_failed` | 仅当同次执行的结构化原因是 `device_not_available` / `device_not_authorized` 且无租约记录，不从普通失败反推申请失败 |
| `lease_unrecorded` | Attempt 已处于 `job_attempts_status_check` 中除 `active` 外的任意终态（`succeeded`/`failed`/`timeout`/`orphan`/`cancelled`/`interrupted`/`unknown`）且非设备失败码，平台未记录是否走到租约申请 |
| `lease_recorded_unverified` | 已有租约记录但尚无受治理连接结果 |

- **窗口上限与独立判定**：分档按 Attempt 独立给出（`attempts` 最多 20 条，按 `attempt_no` 倒序），判定依据该 Attempt 全量租约计数而非 32 条显示窗口；顶层 `state` 跟随最新 Attempt，避免重试被历史掩盖。租约列表最多 32 条并携带 `attempt_id`，截断时 `lease_count` 保留真实总数且 `leases_truncated` / `attempts_truncated` 为 `true`。
- **连接与恢复口径**：`connection_result_recorded` 当前恒为 `false`（尚无受治理连接结果写入口），不把沙箱内 `127.0.0.1:5555` 探测失败表述为「设备不可用」或「连接失败」。设备分档说明与本次失败原因和重试方式同时展示，不用一种诊断覆盖另一种。`device_binding.attempts[].recovery` 记录失败轮次恢复来源（已有后续轮次但缺按次证据为 `unknown`，未观察到后续轮次为 `none`，非失败轮次为 `null`，完整枚举见 OpenAPI）。投影不申请/释放租约、不改调度资格、不读 broker 凭据；回归见 [binding-diagnostics.test.ts](../../apps/scheduler/src/domains/device/binding-diagnostics.test.ts)（已接 `pnpm ci:unit:device-lease`）。

#### PTY 清理证据详情（#1143）

`GET /jobs/{id}` 提供可选 `process_diagnostics`（沿用 `tasks:read` 与项目归属，上限 64 条），经原 effect 宿主审计引用读取精确进程终止、DELETE 与 sandbox 销毁结果：

- `host_kill_caller` 表示实际宿主调用来源，退出码未知保持 `null`；
- `connection_lifetime_ms` 记录 WebSocket 真正建立至**首次终止**的毫秒数，create/connect 失败保持 `null`（不以 0 冒充），不计入终止后观察与清理等待，落库只接受非负安全整数（旧记录/脏值记 `null`，#1339）；
- `worker_id` 仅在持久化 `worker_sandbox_leases` 存在精确且格式合法归属时返回平台分配节点 ID，无租约或 Kubernetes 模式记 `null`（不从代理/API URL 反推）。同一已识别 worker 短窗内出现多任务 PTY 传输断连时，仅在内存登记 `pending_check` 触发独立健康检查，失败后才通过 `worker_nodes.dispatch_paused_at` 停派新任务，详见[运行时视图](06-runtime-view.md#opensandbox-pty-退出与传输中断1088)与 [PTY 清理专题](../AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)。

#### 创建期 PTY 续做许可（#1181）

`POST /jobs` 支持可选 `pty_continuation: "checkpoint_once"`，仅真实认证的 admin 用户可提交（内部调用、API token、其他角色、历史导入与任意 payload 字段均不授予许可）：

- **固定只读摘要入口**：`type: "platform_status_native_summary"` 只接受 `project_id`、`type`、许可与可选空 `payload`，禁止调用方提供提示、外部目标、模型、镜像、工具或运行预算；服务端从项目准入目录冻结 Pi、Anthropic 模型与可信 base 镜像，成功返 201（含 Job ID、项目、画布、类型、状态），权限不足返 401/403、输入不符返 400、准入缺失返 409（拒绝不建画布、Job 或许可）。验收入口见[隔离 HTTP 与 Dispatcher 验收](../../agent-harness/opensandbox/native-status-recovery.e2e.ts)。
- **常规候选约束**：仅限显式 `network_policy.allow_egress=false` 的 `explore` / `analyze` / `review` 新建候选；冻结 `shared_assets` 须明确为空数组；须冻结身份/版本匹配当前注册实现且支持持久会话捕获与恢复的 Pi adapter（DSH、停用 CLI、缺失或不匹配在创建事务内返 409，不留记录）；创建 payload 禁止含顶层 `runtime_evidence`、`dispatched_prompt`、`runtime_activity`（409，运行期宿主写入不影响原业务输入摘要）。不可变许可审计与新 Job 同事务提交，显式手动重跑作废原许可，adapter 升级后旧快照退出 PTY 续做准备；该字段仅记意图，不启动自动恢复，原 effect `never` 不变。

#### Pi RPC 完整归档回读（#990 切片）

`GET /jobs/:id/evidence/runtime` 为 Management 只读接口（沿用 `tasks:read` 与项目/Job 鉴权，不新增 Control operation）。严格校验 query 中的 `path` / `attempt_id` / `sha256`、可选 RFC 6901 `pointer` 与返回 `bytes`，仅读取该 Job manifest 对应 Attempt 的 RPC 文件：先校验不可变源长度与 hash，再完整脱敏并选值（`value` 保持类型，`source` 与返回值 hash/字节范围分离）。未知字段、源冲突、Pointer/字节/预算/本地可见性错误返回稳定 `PI_RPC_*`，忙时返可审查拒绝，不以预览降级成成功。字段见 [OpenAPI](../../apps/scheduler/src/openapi.ts) 与[Pi RPC 专题](../PI_RPC_PAYLOAD_LIMITS.md)。

#### 模型用量待确认投影（#1082）

FR-CRED-003 / NFR-OBS-001 复用 `GET /dashboard/usage` 的项目权限、画布过滤与时间窗口：`models` 增加 `settled`、`unknown`、`not_reported` 计数，`unconfirmed_models` 按未确认请求数降序返回最多 8 个 Provider/model/workload 项。原 Token 排名与总计独立返回，零 Token 项亦可入表；无数据库或写 API 变更，详见[模型用量待确认看板](../MODEL_GATEWAY_TRANSPARENCY.md#模型用量待确认看板1082)。

#1825 的 `series` 按观测日返回三种结算状态的笔数。`reconciliation` 包含本期已结算零用量笔数、未确认涉及的去重 Job 和任务数、按项目与任务归组的 `affected_tasks` 及期前仍未确认的 `prior`。两组使用同一项目和画布范围，取同一只读快照。期前数量不计入本期占比。

仅有 `projects:read` 时，`task_details_visible=false`，`tasks` 和 `reconciliation.affected_tasks` 均为空数组。另有 `tasks:read` 才提供本期任务明细，并允许传 `canvas_id` 查询单个任务及其 `task_context_trend`。期前只返回笔数，调整时间窗后可按同一授权查询对应账期。

#### 项目状态摘要审计只读接口（#1967）

`GET /dashboard/summary-audit` 复用 `GET /dashboard/usage` 的 `projects:read` 鉴权、项目归属隔离、维护期历史只读白名单与北京时间窗口（`period=day|week|month|custom`、`from`/`to`、`project_id`），仅在只读一致性快照中查询既有 `jobs`（`type='goal_dispatcher'`）、`project_autodispatch_decisions`、`job_usage_ledger` 与 `job_attempt_effects`。响应以 `read_only: true` 标明本端点为只读查询且不改写历史记录（不做超出查询范围的留存断言），不改动自动任务决策、执行 prompt 或模型取数工具。

- **四类计量分离**：分别返回持久化提示词字节/字符（`dispatched_prompt`，不证明模型提供方收到完整上下文）、持久化 `project_summary` 的确定性重序列化 JSON 字节/字符（`basis: "reserialized_persisted_project_summary"`，非原始请求字节或 token 数）及按权限裁剪的分段序列化字节、模型提供方报告的输入用量（`complete`/`partial`/`unknown`/`unavailable`）以及提供方费用（当前账本未记录时恒为 `status: "unavailable"`、`amount_usd: null`）。不可取得或未知状态一律返回 `null`，不显示为零。
- **完整性标识**：按记录显式标记截断（获 `findings:read` 授权时的发现上限、以及画布/等待人工/消息/决策说明上限或运行时上下文截断）、遗漏（缺失摘要/请求输入/未上报/未知/缺少账本行）、陈旧（状态指纹或目标修订陈旧、状态变更）及获取或执行失败。按项目和北京时间日历日提供历史聚合视图。
- **权限矩阵与内容脱敏**：响应不包含 `goal_text`、`dispatched_prompt`、消息正文、画布标题、Finding 标题或任何凭据。响应以 `integrity_scope`（`all_sections` / `visible_sections_only`）显式标明聚合截断与完整性计数的统计范围，仅由 `findings:read` 决定，不泄露受限分段状态。仅 `projects:read` 时返回聚合 `totals`/`series`/`projects`（不含发现截断计数），`run_details_visible=false` 且 `runs` 为空；另有 `tasks:read` 时返回单次运行元数据与非发现分段字节；另有 `findings:read` 时才返回 `findings_summary`/`recent_confirmed_findings` 分段（含字节与计数）及 `summary_findings_truncated` 标记与聚合截断计数。

### 人工投递与验证升级（#2098）

Verify 通过 `mark_job_done` 提交 `verdict=needs_human` 时必须同时给出 `category=risk_acceptance` 和一条非空、最多 500 字符的 `single_decision`。无明确取舍或非风险分类的请求被拒绝，当前会话按反馈修正。技术性证据缺口使用 `rework`。预算耗尽和未知失败原因收口为未得出结论。未知原因计入 `deepsonar_verify_policy_gap_total`。

人工消息列表给出 `delivery_blocked_reason`。未找到活动执行、运行端未就绪和等待恢复分别计为 `no_active_attempt`、`runtime_unavailable` 和 `resume_pending`。投递成功清除原因。Reaper 每轮最多回收 200 条超过十分钟且从未开始投递的本地消息，记为 `failed` 和 `planned_timeout`，同时更新节点并告警。按原因累加 `deepsonar_human_delivery_blocked_total`，不重发已开始的投递，不改变任务终态。

#### 证据绑定的元数据更正

Scheduler 在评估、补证或关闭验证轮次时，按当前 Finding 的归属项目与画布读取已成功的独立复核和测试事实。两种来源须来自不同作业，排除原始作业，要求非空预期与实际结果、测试步骤、相同修订及一致结论。拒绝来源不符、不可读、冲突、超出核对上限或与已冻结修订不一致的材料。更正仅写入 `findings.raw_json.verification_metadata`，详情接口可读，不能用来跳过原有确认门禁。

- `fields.subject_revision` 取一致的证据版本，`scope` 包含画布、来源作业与该作业冻结的资产版本 ID。范围仅描述来源，不表示全部资产均已验证。`anchors` 各绑定一条复核和测试事实，按创建时间、ID 选取。最多核对 100 条成功来源事实和 100 个资产版本。
- `POST /findings/:id/verification-metadata` 要求同项目的 `findings:read` 和 `findings:write`。更正传 `action=correct`、当前 `expected_change_id`（首次为 null）和完整 `fields`，平台重新计算并逐项比对。额外字段返回 400，过期、证据不一致或重复撤销返回 409。
- 撤销传 `action=revert` 和当前可撤销的 `expected_change_id`。核对原审计与当前值一致后恢复上一份字段，替换变更编号并暂停自动更正，直到操作者再次提交通过核验的更正。审计动作 `finding.verification_metadata.correct`、`finding.verification_metadata.revert` 与修改同事务，保留操作者、依据、前后值。只读原始证据、冻结修订和历史轮次，严重度、技术判定与人工处置不参与更正。

#### 验证升级统计

`PATCH /global-settings` 的 `rules.verification_escalation` 接受 `{"v":1,"policy_gap_promote_threshold":5}`，版本可省略，阈值为 1 到 1000 的整数，未配置默认 5。项目不能覆盖。按项目与类别在 UTC 自然日内独立计数，跨画布串行判定，变更阈值对下一次判定生效，不重置当日计数。

以 `finding.verification_escalation` 审计为准。自动升级按轮次和类别去重，无轮次时按 Finding 和类别去重。风险取舍、能力不足、缺少外部输入、补证无进展分开记录。未知原因直接记为策略缺口。达到阈值的当次及之后，同类新增请求收口为 `inconclusive`，不再建人工阻塞节点，不改以前的人工节点、人工操作或业务处置。已有轮次的 `requirements_json` 保留类别与升级结果。

`GET /projects/:id/findings/summary?include_verification_escalations=true` 附加 `verification_escalations`，给出整个项目的当日分类实例数、缺口数、最近五个样本 Finding ID。该部分不跟随列表筛选，不返回原始错误或人工问题。进程指标 `deepsonar_verify_policy_gap_by_category_total` 只使用固定类别。没有新增任务队列。

### 人工等待恢复、效果结清与运维接口

#### 历史 failed 新 Job 与预算归属

显式历史续做（#1074）以原 Job 为唯一预算 owner，新的实际执行、回执与用量归属新 Job；跨 Job 请求/token、修正次数/revision、原硬期限与累计有效执行时间均沿原账本累计。管理入口先幂等保存回复，交接与审计同事务提交，Plan 新派发额外占名额，缺证据返回稳定 409；锁序满足根锁先于执行 Job、Canvas 操作先锁 Canvas。契约与支持范围见[历史 failed 显式续做与原预算链](../HUMAN_CONTINUATION.md#历史-failed-显式续做与原预算链)。

#### 人工等待回复与普通续做（#1180）

FR-JOB-008 的手动恢复接口在人工等待期间优先返回当前请求准入错误，其次报告调度器上次续做失败；回复与断点均就绪且无续做失败记录时返回 `409 HUMAN_CONTINUATION_PENDING`，实际启动交由[人工续做流程](../HUMAN_CONTINUATION.md)。显式让位入口与队列分组已删除；回复经既有消息 API 持久保存（202 仅证明保存），唯一后继由原检查点、任务暂停/取消、授权与退出/效果/预算准入决定，升级保全为任务暂停的 `waiting_human` 仅保存回复不绕过执行门。

#### 管理员单条效果结清（#1002 P1-9）

`POST /jobs/{id}/effects/{effectId}/settlement` 属 Management API（非 Job Control），须同时满足 admin 主体与同项目 Job/Attempt/effect 归属，`jobs:control` 不升级为该权限。请求体由[严格 Zod 路由](../../apps/scheduler/src/domains/job-control/effect-settlement-routes.ts)与 OpenAPI 维护；重复 operation id 只重读相同规范化提交，变更/覆盖、排队/活动执行或原生锁忙返回 409 且不自动重试。成功仅确认 effect 持久人工见证，不写 usage、预算、恢复根、Job 状态或全局升级许可，历史已结清证据不可改写。详见[单条效果结清说明](../../deploy/README.md#管理-api-的单条效果结清1002-p1-9)。

#### 等待盘点与恢复诊断读取面（#1036 A/D）

`GET /jobs/waiting-classification` 与 `GET /jobs/{id}/recovery-diagnostics` 为两条 admin-only 只读投影（[路由](../../apps/scheduler/src/domains/job-control/recovery-diagnostics-routes.ts)、[核心分类](../../apps/scheduler/src/domains/job-control/recovery-diagnostics.ts)），服务于人工结清与人业决策取证分工：

- **跨 Job 分类（`waiting-classification`）**：将 `waiting_human` / `failed` / `timeout` / `orphan` 按内核可判事实归类为「未知效果（`unknown_effects`，最高优先级不变）/ 平台死路（`confirmed_platform_dead_end`：仅 `objective` 已停止、最新 Attempt 存在经内核核验的 `completion_recovery` 平台恢复停止失败 `platform_recovery_failed`，或被拒完成达上限、逐条核对派生事件 ID 与 `event_dedup`/Attempt 归属及 4xx/5xx `accepted:false` 且全部受控 `result.body.error_code` 属平台账本/生命周期阻塞白名单）/ 模型修正耗尽（`model_repair_exhausted`：达上限且身份核对通过、全部受控错误码属模型可修正白名单且无平台停止事实）/ 原因未确认的修正耗尽（`unconfirmed_repair_exhausted`：达上限且身份核对通过，但历史回执缺 `error_code`、含未识别码或平台/模型原因混合）/ 授权等待（`authorized_operator`）/ 业务决定（`human_decision`）/ 无信号（`no_signal`）」。**回执身份核对（`rejected_completion_verified`）不等于归因已确认**，受控归因与白名单错误码分别经 `rejected_completion_cause` 与 `rejected_completion_error_codes` 暴露；仅形状相似而身份核对不通过时不判死路或耗尽。人工等待主题先看 subject `type`（`finding` 整体投影，`platform_blocker` 按合法 kind，其余不猜）。`?project_id` 对每项校验权限，任一越界整体 403，项目限定 admin 未带参数也强制收敛至自身项目（#1752）。
- **单 Job 诊断（`recovery-diagnostics`）**：列出与 `waiting-classification` 同源的 `classification`、未结清效果（含账本结算态与用量已知性）、修正预算状态与既有动作入口引用，并单列 `settled_usage_unknown`（已人工结清但用量账本仍缺失/未知的效果，只提供读取入口，不建议重复结清、不补零、不放宽预算）。
- **脱敏与边界**：两端仅返回枚举、受控错误码白名单、UUID、计数与时间戳，不含 summary、message、未识别错误码原文或 effect error 原文（业务文本经证据端点人工读取）；投影不改 Gate 语义、修正额度或既有动作授权，不将无信号等待自动恢复为可执行。

#### 宿主维护升级接口

平台版本发现 API 保持只读，不触发 Compose 变更。宿主维护控制器使用固定目标、结构计划 hash、generation 与部署绑定推进：风险计划须明确批准，角色身份清除不是维护许可的隐含动作。目标 schema CLI 通过 stdin 接收连接与动作，`plan` 走只读事务，`apply` 仅接受归属明确的候选库，返回结构化错误且不泄驱动原文或秘密。

管理入口在 preparing 或身份不匹配时拒绝业务请求。宿主动作包括 `check`、`apply`、`rollback`、`resume-rollback`，风险批准用 `--approve-plan-hash`，受管清单用 `--nodes`；`--reset-role-identity` 已接 #758 目标重建，仅在明确选择并批准对应 hash 时清角色 CLI 与项目 model（保留全局 model 与历史快照）；`resume-rollback` 已接本地回执与维护源代受管节点恢复（旧源无维护契约且含远程节点保持隔离）。隔离演练范围见[升级演练](../../deploy/UPGRADE_REHEARSAL.md)（不等同于 Windows Docker 或真实模型验收），参数以[部署说明](../../deploy/README.md)为准，激活未知不得回旧边界见 [ADR 0008](adr/0008-maintenance-candidate-upgrade.md)。

## Finding、验证、研究与报告接口

### 任务发现的状态显示与筛选（#1199）

任务发现、项目发现和 Finding 详情复用[技术验证中文标签](../../apps/web/src/finding-verification.ts)，覆盖当前状态及历史可读的 `false_positive`。任务列表经既有 `GET /findings` 携带路由画布范围及 severity/profile/`verify_status` 筛选并在服务端过滤分页：同维度多选按 OR，跨维度按 AND；筛选与 cursor 写入 URL，改筛选清 cursor，翻页保留浏览器历史。切换筛选或画布后旧响应不覆盖当前结果，带筛选/游标查询离开发现视图后停用，加载失败显式报错并清空旧结果。

任务页未筛选首页由单份持续查询维护（供默认列表、页签计数与工作台投影复用），有筛选或游标时才启独立可见列表查询；关系索引进入任务时有界读取并合并刷新已见发现，Job 与发现刷新隔离并独立呈现失败。详情中人工处置与技术验证各自独立，`confirmed_vuln` 不再要求 `verify_status=confirmed`（#1264）。回归接入 `pnpm ci:unit:web-facts`（`findings-risk-desk.test.ts`、`findings-query-dom.test.tsx`、`task-finding-polling.dom.test.tsx`）；中文标签、禁用原因与分页重置降低状态对照与游标管理负担（收益未实测）。

### 项目列表日期筛选（#1747）

Web 将选中的首日零点和末日次日零点分别按浏览器本地时区换算为 UTC。查询参数 `time_from`（含）和 `time_before`（不含）使用带三位毫秒的 UTC 时间，必须成对提供且严格递增。缺一端、格式错误或倒序返回 400。两端都省略时不限日期。原有权限和项目范围不变。

| 管理接口 | 时间口径 |
| --- | --- |
| `GET /projects/:id/canvases` | 按画布创建时间，与任务状态及知识整理历史条件相交。 |
| `GET /findings` 和 `GET /projects/:id/findings/summary` | 按首次发现时间 `f.created_at` 筛选后分页、聚合；默认按所属项目有效 `minVerifySeverity` 收敛并排除 `refuted`/`false_positive`/`archived`/`rejected_fp`。支持 `attention_scope=default\|below_threshold\|excluded_or_archived\|all`（未显式传时尊重 `fingerprint`/`severity`/已驳回或归档筛选）。`project_total` 为默认活跃口径全量，另返回 `project_all_total`、`min_verify_severity`、`below_threshold_count`、`excluded_or_archived_count`。 |
| `GET /projects/:id/reports` | 仅匹配成功报告的 `summary_json.generated_at`，先筛时间再按版本归组，省略空组。返回匹配的总报告版本及各已确认发现的区间内最新版本。 |

项目与全局发现均通过 `risk_date` 生成首次发现时间范围，变更时回到第一页。清除时间筛选保留搜索词和其他筛选条件。

历史报告列表按每项区间内最新版本展示和计数，正文及下载绑定命中的报告 ID。历史日期视图不判断当前是否过时，按生成时间倒序排列（同时间按报告 ID 稳定排序）。没有生成时间的导入报告和未完成的生成请求保留在「全部时间」。

### Finding 项目查询（#770 切片 B）

项目交付页消费 `GET /findings` 的有界游标页（上限见[研究专题](../PROJECT_FINDING_RESEARCH.md)与机器契约），按创建时间与 UUID 降序且游标保留 PostgreSQL 微秒精度。项目/任务/严重度/profile/类别/验证/处置同维度 OR、跨维度 AND；`q` 为标题、位置、摘要、指纹的不区分大小写字面子串（保留中文并转义 SQL 通配符）。项目 token 在分页前约束全部项目与任务过滤项，列表与汇总共用条件及同项目来源 JOIN；汇总各桶在同一 SQL 快照计算（`total` 为匹配数，`project_total` 为项目全量），列表与汇总独立请求，不承诺跨请求一致。

任务/profile 选项取自未筛选授权汇总而非当前页推断；URL 保存筛选、游标、详情与交付视图，失败隐藏旧数据且重试保 URL；默认展示源 `updated_at`，启用日期筛选时显示首次发现时间。证据内容、任务详情与报告由各自 scope 校验，普通 Job 无新增查询通道。同项目跨 canvas 重复候选见[重复候选与重复处置](#finding-重复候选与重复处置1206)；本接口不提供资产/版本猜测筛选或语义同一性判断，默认无分页窗口仍供其他调用方使用。

### 人工确认漏洞存在（#1264）

人工在平台外复现成功即可确认漏洞存在，无需平台技术验证先通过；两项事实分开记录、互不改写：

| 事实 | 写入方 | 存储 | 展示 |
| --- | --- | --- | --- |
| 人工确认 | 持 `findings:write` 的人 | `disposition`、`disposition_by`、`disposition_at`、`disposition_note`、`evidence_refs_json`（同 UPDATE 合并去重，只追加） | 详情「状态」区就地展示：`confirmed_vuln` 显「人工确认」（含人、时间、累计证据条数与备注），其余处置显「最近人工处置」，无确认人显「尚未人工确认，当前为默认待处理」 |
| 平台技术验证 | Scheduler Verify | `verify_status`、验证轮次 | 详情侧栏「技术验证」 |

- `PATCH /findings/:id/disposition` 不再因 `verify_status != confirmed` 返回 409，响应中 `verify_status` 保持原值；越权仍由 `findings:write` 拒绝，不新增权限通道。
- 请求体可带 `evidence_refs`（≤10 个 UUID），须指向当前项目已存在的 `artifact_evidence`，否则返 400 `EVIDENCE_REF_NOT_FOUND`；合并去重在同条 `UPDATE` 内基于最新行完成，并发追加均保留，审计与处置同事务提交（审计失败整体回滚）。
- 审计 `finding.disposition` 的 `before` 取自事务内 `FOR UPDATE` 行，`after` 显式写 `disposition_source: "human"`、备注与证据引用。
- `GET /findings/:id` 仅向有 `tasks:read` 的调用方返回 `disposition_history[]`。时间轴展示最近 10 次 `finding.disposition` 审计（核对日期 2026-12-31）。每条记录的 `by`、`at` 分别取自该行 `actor_id` 和 `at`（UTC 时间），`disposition`、`note` 和该次追加的引用取自 `after_json`。证据目标含 `evidence_id`、`artifact_id`、`job_id`、`canvas_id`、`statement` 和 `kind`，不下发原始 `uri`。详情「状态」区按次展示并链接到来源画布。
- `GET /findings`（含分页）、`GET /findings/:id` 和 `PATCH /findings/:id/disposition` 共用[证据权限过滤](../../apps/scheduler/src/finding-evidence.ts)（#2057）。无 `tasks:read` 时，`evidence_refs_json` 与 `verification_jobs[].payload_json.finding.artifact_refs` 都按项目和 Finding 隐藏历次人工引用的证据；详情省略原始 `report_input_json`。同一 Finding 上原有证据被人工再次引用时也隐藏，其他 Finding 独立判断。撤权后下一次读取即生效。过滤不受时间轴条数限制，不删除证据、不改写历史 Job。
- 处置写入用数据库返回的规范 ID 同步审计及画布变更。历史审计按 UUID 忽略大小写匹配；`evidence_refs` 为空或非数组时不展开，缺失的 `disposition` 返回空字符串。独立 Verify 冻结主体、构建启动图与按需查询图时均排除人工处置引用。
- `GET /findings/:id` 支持可选 `?view=full|trace`（#1974，见 [finding-trace.integration.test.ts](../../apps/scheduler/src/finding-trace.integration.test.ts)）：缺省或 `full` 返回完整详情；`trace` 仅返回 `{ trace }`，非法值返回 `400 INVALID_FINDING_VIEW`。两种视图在进入处理器前均执行相同的 `findings:read` 与项目隔离校验。

### 人工结束技术验证（#1133）

`PATCH /findings/:id/verify-status` 的 `inconclusive` 分支沿用 `findings:write` 与项目隔离：原因必填，`expected` 必须包含用户实际所见的 `verify_status`、`subject_revision` 与 `latest_round_id`（未知或无轮次显式为 `null`）。共享严格契约位于 [finding-verification.ts](../../packages/shared-types/src/finding-verification.ts)，详情 `verification_control` 返回该组比较值；无画布历史详情可读但 `verification_control` 为 `null`，界面隐藏结束按钮，写操作返 `FINDING_CANVAS_INVALID`。

仅 `needs_human` 且无活动 Job/Attempt、未决效果与开放验证轮次允许结束。Canvas 锁内先识别持久 mutation 重试再查 CAS（同编号同操作者同决定返原结果，异内容或过期返 409）。成功新增 `attempt=max+1` 无 Verify Job 终结轮次，记录操作者、脱敏原因、对象修订与来源轮次，保留旧轮次与业务 disposition；状态、同 Finding verification blocker、轮次与审计同事务提交（审计失败整体回滚）。

界面仅对 `findings:write` 展示「以无定论结束」。原因必填，每次提交前均须确认。传输失败后保留原决定和 `mutation_id`，人工重试复用同一请求。409 时刷新详情，由人重新决定。Finding、对象修订、技术状态或最后轮次变化时，清除旧草稿、待确认请求与幂等号。收口不重排 Hub 或重置时钟，后续执行沿受治理人工/修复准入路径。回归接入 `ci:integration:verify-eligibility` 与 `ci:unit:web-facts`。

### 管理员记录形式化验证复核备注（#1809）

`POST /findings/:id/vulnology/override` 要求 `admin` 权限与项目隔离（普通 `findings:write` 返回 `403`），请求体复用严格共享契约 [VulnologyOverrideBody](../../packages/shared-types/src/vulnology.ts)（`reason` 与 `subject_revision` 均为必填非空字段；修订版缺失或不匹配返回 `409 FINDING_VERIFICATION_STALE`）。服务端在 Canvas → Finding 锁序内写入 `verification_state.vulnology_override` 与当前 `verification_state.vulnology.override`，同事务写入不可变审计 `finding.vulnology.override`（包含操作人、原因、时间、修订版与原状态）；该操作仅作为内部可审计人工复核备注，绝不清除 `blocking` 或绕过自动形式化/完整性门禁，绝不将 `formal_verified` 改为 `true`，不改写 `verify_status`，不修改历史 `finding_verification_rounds`，也不派生额外任务或对外操作。面向共享/导出的报告投影（[vulnology-report-projection.ts](../../apps/scheduler/src/vulnology-report-projection.ts)）仅展示已记录状态与「不等于 formal_verified / 不绕过门禁」边界声明，绝不披露内部 `actor_id` 或自由文本 `reason`。Web 详情仅对平台管理员且已知 `subject_revision` 时在 `blocking` 或 `would_block` 状态下提供带原因必填与二次确认的复核备注入口，并在取消确认时保留用户输入。

### Finding 重复候选与重复处置（#1206）

Finding 记录保持不可变历史真相：重复仅体现在查询与计数口径，不合并记录、不改写 `emit_finding` 冲突语义，也不把 `fingerprint` 升为跨任务问题身份。

Web 的「重复（已提交）」可用于处置筛选。核实当前身份的读权限后再显示详情，只读用户可查看处置状态。具备写权限的用户可在推荐候选之外按关键词分页查找同项目记录。已有原记录会预选，只有明确确认才提交。写入被拒但仍可读时保留选择和备注，写入成功后刷新失败只重读。更改为其他处置时不发送 `duplicate_of`。

同一身份和授权范围内，例行复核或重复设置同一非空令牌不重置草稿。权限确认暂时失败时卸载详情。当前抽屉只在内存中保留处置、普通评论、验证原因、关联链接和无定论原因，以及未决的无定论请求。重新确认同一授权范围并读回详情后才恢复输入，关联目标仍须在当前可选范围内。退出、切换凭据、身份、项目或记录，权限变化、明确拒绝读取或关闭抽屉时，清除草稿与未决请求。恢复输入不自动提交。

评论与处置独立保存。提交期间即使详情重新挂载，也禁止重复写入。当前抽屉接收原请求的结果，成功后只清除本次提交的草稿，刷新详情并提示结果；写入返回 401 或 403 时重新核实读取权限。评论明确遭拒时保留原文；网络中断、超时或服务端异常时提示先核对结果。已发布但刷新失败时明确提示发布成功，重试只读详情。

具备 `tasks:read` 才能读取 `disposition_history`。历史 `duplicate_of` 取自该次处置的审计记录，仅返回当前仍在同项目的非自身目标，其他情况返回 `null`。

| 方法和路径 | scope | 接口边界 |
| --- | --- | --- |
| `GET /findings/:id/duplicates` | `findings:read` | 同项目跨 canvas 三类候选并集：`fingerprint` 精确、`location` 双向 `starts_with` 前缀、同 canvas research cluster，逐条标 `match_reason`；只读不返证据正文或凭据，显式异项目 `project_id` 返 403 `CROSS_PROJECT_DUPLICATE_QUERY`，`limit` 1–200 |
| `GET /findings`（`fingerprint` 过滤） | `findings:read` | 逗号分隔精确匹配，用于跨 Job 同值查询，仍受项目 scope 与游标页约束 |
| `GET /findings?group=fingerprint`（#2102） | `findings:read` | 先应用项目授权和全部筛选，再按 `(project_id, fingerprint)` 分组。每组返回 `created_at DESC, id DESC` 的首条记录，附加整数 `group_count`（匹配记录数）。按代表记录同序截取窗口或游标页，响应仍为数组或原分页结构。省略或留空 `group` 时逐条返回，不含 `group_count`；其他分组值返回 400。项目汇总拒绝非空 `group` |
| `PATCH /findings/:id/disposition`（`duplicate`） | `findings:write` | `disposition=duplicate` 须提供同项目、存在且非自身的 `duplicate_of`（不可见返 400 `DUPLICATE_TARGET_NOT_FOUND`，非 duplicate 携带返 400 `DUPLICATE_TARGET_NOT_ALLOWED`）；`confirmed_vuln` 可独立于 `verify_status` 人工确认（#1264） |
| `GET /projects/:id/findings/summary` | `findings:read` | 除记录数外返回 `distinct_by_fingerprint` / `distinct_by_cluster`（未分组按记录计）；`duplicate` 在 disposition 桶单列，不与 `refuted` / `inconclusive` 混算 |
| `POST /projects/:id/finding-research/recluster` | `findings:write` | 项目级显式重聚类（#1725）；请求体 `{dry_run?, include_singletons?}`，缺省 `dry_run=true` 只读预览归组变化与簇内 `verify_status`/`disposition`/`severity` 冲突；显式 `dry_run=false` 在项目 advisory lock 内幂等重算 `finding_research*` 并写审计，对含相反结论（`has_opposing_verdict`）的冲突簇跳过归属改写以保留成员独立可见性，绝不修改 `findings` 表；配套离线运维脚本 `pnpm finding-research:recluster` |

数据库以复合外键 `(project_id, duplicate_of) → findings(project_id, id)`、成对约束 `duplicate ⟺ duplicate_of NOT NULL` 及防自指向 CHECK 兜底。Agent 控制面 `graph_query(kind="findings")` 同步支持可选 `scope="project"` 与 `query`/`location` 做项目内有界只读查重摘要（仍由当前 Job 绑定 `project_id`，禁止传 `project_id`/`canvas_id`，不含全文 `summary`，跨画布不进 `referable_ids`，盲审任务拒绝项目级查询），`emit_finding` 成功接受后返回非阻断 `duplicate_candidates` 提示（不因启发式命中硬阻断合法提交）。

### Finding 评论的停止目标拒绝（#1002）

`POST /findings/:id/comments` 的 `request_hub`（默认 `true`）仅按原准入请求唤醒，不授予 `run-hub-now` 手动权限。目标已停止时，在 Canvas 锁内且先于人工节点与 convergence 写入返回 `hub_queued=false`、`reason=plan_objective_stopped`，评论仍以 201 保存，停止/暂停原因、轮次与预算不变。真实 HTTP/SQL 回归复用 [Plan stops suite](../../apps/scheduler/src/plan-execution-stops.integration.test.ts)。

### Finding 特征元数据与词法检索（#770 C / D）

- **特征元数据（#770 C）**：`GET /findings/:id` 增加 `project_research_features` 状态与声明字段覆盖（沿用 `findings:read` 与项目授权）；失败或过期不返回旧特征正文，普通 Job 无新增接口，无关系写入或自动处置接口。详见[项目 Finding 特征研究](../PROJECT_FINDING_RESEARCH.md)。
- **声明文本词法检索（#770 D）**：`GET /findings/:id/lexical-search` 使用 `findings:read` 与项目鉴权，在[研究专题](../PROJECT_FINDING_RESEARCH.md#当前声明文本检索770-d-检索首片)规定的有界窗口内 seek 排名，返回游标、窗口/排名截断、声明摘要与规则版本；主体变更使游标 409 失效，不扩充 Evidence 或资产权限，仅作待核验词法候选而非全项目 top-K 或同问题判定。
- **持久词法候选（#770 D）**：`GET /findings/:id/candidates` 沿用 `findings:read` 与项目权限，按[持久候选协议](../PROJECT_FINDING_RESEARCH.md#持久词法候选与代际失效770-d-后续切片)读取当前有效候选；活动代或主体变更令游标 409 失效，失效记录不补扫（可能返回有下一页的空窗口）；Web 区分待计算、失败、过期、成功零项与重建，不写关系也不传播处置。

### 证据追踪诊断修复

`GET /findings/:id/evidence-trace` 与详情诊断逐 Fact 增加 `execution_assurance: not_attested`、`runtime_claim_structured`、`retained_bytes_verified`，且 `runtime_proof=false`、`replay.kind=evidence_integrity_check`（不执行命令），详见[证据追踪](../EVIDENCE_TRACE.md)。同时 `GET /findings/:id/evidence-trace`、`GET /findings/:id` 与 `GET /canvases/:id/facts/:nodeId` 返回纯人工只读三维诊断 `control_check_diagnosis`（拆分 `material_claim`、`retained_integrity` 与 `execution_assurance: "not_attested"`；首期不进 Verify Prompt、不改角色引导与确认硬门，无独立结论来源时结论恒保持 `insufficient_evidence`，详见[对照检查观察模式](../EVIDENCE_TRACE.md#对照检查观察模式1697)）。`plan_gap` 的 `supplementation_execution` 只读提供单次补证状态、来源与独立 `source_sha256`，不改判据授权摘要或已见引用，Agent 报告的 blocker 类别不认证环境条件，见[Plan 执行投影](../PLAN_GAP_PROJECTION.md#一次补证的执行投影)。

### Finding 操作员见证身份与强关系接口（#819）

以下八条 Management API 在根认证与项目 scope hook 后注册：读接口需 `findings:read`，身份 source/mapping 写接口需 `admin`；项目受限主体仅可访问己方 Finding/Canvas，Job capability token 不可调用。

完整字段、strict schema、OpenAPI 与错误码以 [relation routes](../../apps/scheduler/src/domains/project-finding-research/relation-routes.ts)、[relation OpenAPI](../../apps/scheduler/src/domains/project-finding-research/relation-openapi.ts)、[`auth.ts`](../../apps/scheduler/src/auth.ts) 与 [shared relation schema](../../apps/scheduler/src/domains/project-finding-research/relation-schemas.ts) 为准。

| 方法和路径 | scope | 接口边界 |
| --- | --- | --- |
| `GET /findings/:id/relations` | `findings:read` | 当前 Finding 有界强关系；opaque cursor 绑定 project、subject、generation 与 source/identity fingerprint，失配返冲突要求从首页重读 |
| `GET /canvases/:id/finding-relations` | `findings:read` | 同一 repeatable-read 快照内 Canvas 有界投影；不接查询参数，不代表完整项目图 |
| `POST /findings/:id/identity-sources` | `admin` | 登记 typed source manifest；server 生成 `source_id`、内容摘要与 `registered_by` |
| `POST /findings/:id/identity-sources/:sourceId/revisions` | `admin` | 以 `expected_source_revision` CAS 追加不可变 revision，旧 revision mapping 立即失效 |
| `POST /findings/:id/identity-sources/:sourceId/revoke` | `admin` | 以当前 source revision + reason 撤销；保留历史，重复同撤销可幂等读取 |
| `POST /findings/:id/identity-mappings` | `admin` | 首次按 `source_id`/field 绑定（`expected_mapping_version` 必为 `null`），server 从当前 source 解析 digest/metadata/freshness |
| `POST /findings/:id/identity-mappings/remap` | `admin` | 以最新 mapping version + reason 做 CAS remap，原 mapping 撤销并追加新版本，禁止静默覆盖 |
| `POST /findings/:id/identity-mappings/revoke` | `admin` | 以最新 mapping version + reason 撤销当前字段绑定，保留历史并触发关系重建 |

- **严格校验与错误码**：source body 仅允许 `authority_version`、受限 `source_kind`、无控制字符 `source_ref`、`freshness_until` 与非空 digest-only `identity_fields`；mapping body 不接受调用方自报 `identity_digest`、source 元数据或 provenance。事务内重验 revision、version、外键与当前状态，典型稳定错误包括 `IDENTITY_SOURCE_CAS_CONFLICT`、`IDENTITY_MAPPING_CAS_CONFLICT`、`IDENTITY_SOURCE_STALE`、`IDENTITY_SOURCE_REVOKED`、`IDENTITY_SOURCE_FIELD_MISSING`、`PROJECT_MISMATCH` / `PROJECT_SCOPE_MISMATCH`。
- **可信口径**：响应显式返回 `authority_basis=platform_admin_attestation`、`independent_external_verification=false`、`quality_gate_status=not_evaluated`、`published=false`，公开读路由省略 suppressed relations（strict schema 拒绝 `includeSuppressed` 等未知 query）。读侧按当前指纹、generation 与 rule version 重核，失效项标 `stale_results_omitted`，历史不完整则 `read_status=blocked`；完整性以 `read_status`/`read_reason`、`pair_truncated`、`next_cursor` 与 `query_budget` 为准。
- **读取与计算上限**：命名常量仅在源码维护（`RELATION_RESULT_LIMIT`、`CANVAS_FINDING_LIMIT`、`CANVAS_RELATION_LIMIT`、`CANVAS_RESPONSE_BYTES`、`RELATION_BATCH_SIZE`、`RELATION_PROJECT_SCAN_SIZE`、`RELATION_PAIR_LIMIT`、`IDENTITY_MAPPING_HISTORY_LIMIT`）。

  源码见 [`relation-read.ts`](../../apps/scheduler/src/domains/project-finding-research/relation-read.ts)、[`relation-computation.ts`](../../apps/scheduler/src/domains/project-finding-research/relation-computation.ts) 与 [`identity-mapping-store.ts`](../../apps/scheduler/src/domains/project-finding-research/identity-mapping-store.ts)。

### Finding 质量管理协议（#819）

`/projects/:id/finding-quality` 下注册 9 条路由：`GET /assets`、`POST /protocols`、`GET /protocols/:protocolId`、`GET /protocols/:protocolId/report`，以及 protocol 下的 `POST /freeze`、`/declarations`、`/declarations/:declarationId/payload`、`/reviews` 与 `/revoke`。

机器契约以[路由与严格请求体](../../apps/scheduler/src/domains/project-finding-research/quality-api.ts)和 [OpenAPI allowlist](../../apps/scheduler/src/domains/project-finding-research/quality-openapi.ts) 为准；2026-11-01 合入的 SQL/HTTP 工程切片在 `fdb55a01` 通过 Actions（见[验收证据](../PROJECT_FINDING_EVALUATION.md#819-sql-quality-engineering-2026-11-01-merged-engineering-slice)，不含后续修复或独立质量验收）。

- **质量资产**：`GET /assets` 返回的 `module_digests` 与 OpenAPI 共用[受治理模块清单](../../apps/scheduler/src/domains/project-finding-research/quality-assets.ts)。其中 `source_sql` 绑定强关系来源筛选，纳入 `code_digest`。未捕获该模块时禁止启动质量资产。
- **强认证与不可变 CAS**：全部路由在 body 处理前要求真实用户登录会话、admin/operator 角色、admin scope 及同项目归属；API token、bootstrap、internal 与 Job actor 不可担任评审人。拒绝未知 query/字段，响应 `no-store`；CAS `expected_version` 须为有符号 bigint 范围的规范十进制字符串（禁止 JSON number）；actor、时间戳、质量标记与报告摘要由服务端生成。
- **preParsing 暴露落盘**：payload 的 preParsing 在 JSON 解码、媒体拒收、body 上限与准入前独立提交 holdout 访问记录，后续拒绝不回滚；复用请求 key 但原始身份未知时在消费 body 前冲突且不追加二次暴露。迟到 freeze、回执/scope/已加载资产失配与过期 CAS 均 fail closed，稳定错误码含 `QUALITY_HEAD_VERSION_CONFLICT`，错误投影有界且不回显原始标签。
- **只读报告与评审快照**：Report GET 在单次 caller repeatable-read 快照内重建完成 work、不可变观测、实际评估与当前 source/identity 绑定并重算指标/摘要；显式 allowlist 只暴露绑定、聚合比率/计数与 blocker，不暴露 `report.input`、原始标签或 selector 轨迹。Review 在同一快照核查持久链与账号冲突及当前报告；两者均保持 `quality_status=not_evaluated`，结构评审/撤销不构成外部人工认证、证书、晋升或公开强关系授权。

### 独立程序资格管理接口（#822）

FR-FIND-008 新增 `/program-materials` 登记/读取、单材料读取/撤销，以及 `/findings/{id}/program-eligibility` 当前投影与 `/reviews` 写入/历史查询：

- **权限与严格校验**：`GET /program-materials` 与单材料读需 `projects:read`，登记/撤销需 `projects:write`（平台材料另要求未绑定项目管理员，项目材料受 actor 项目边界约束）；资格/历史读需 `findings:read`，评审写需 `findings:write` 并校验操作员与 maker 隔离，Job capability 不可写。输入由 [shared strict schema](../../packages/shared-types/src/program-eligibility.ts) 约束，主体/权限由宿主推导，幂等重放仍检项目范围，字段以[域 OpenAPI](../../apps/scheduler/src/domains/program-eligibility/openapi.ts)为准。
- **读侧重核与语义边界**：当前资格在 repeatable-read 快照中重核 Finding/Artifact/Verify Attempt、材料版本与可重读证据；来源/证据变化、材料替代/撤销、多条有效评审冲突、历史损坏/截断或预算不足均保持 `blocked`，不由最后写入覆盖。该评审为操作员见证，不认证外部官方规则或物理独立性，不改技术 Verify、任务判据或执行授权，见[程序资格专题](../PROGRAM_ELIGIBILITY.md)与 [ADR-0010](adr/0010-program-eligibility-authority.md)。

### 报告的共享资产引用（#1649）

报告作业的 `mark_job_done` 可带 `report_citations`。其中 `report_version` 必须等于本版，`assets` 为非空列表，每项只含 `version_id`、`content_sha256` 和 `section`。版本和摘要必须来自本作业的 `shared_asset_sources`。技术资料区使用 `technical_context`，仅作业正文使用 `summary`。同版文件只能列一次。没有引用时省略整个字段。可修正错误经原通道反馈，不从正文、链接或挂载清单推断引用。

- 单项报告的确定性生成和模型润色（`llm_polish=true`）在冻结输入前排除人工处置引用。下载 Markdown、OpenUI 或 HTML 时，若该 Finding 有人工引用，且该版冻结输入包含这些引用或无法核实，则在 `findings:read` 之外还要求 `tasks:read`，否则返回 403。其他版本按各自输入判断，原附件与摘要不变（#2057）。
- `GET /findings/:id/reports` 按版本倒序列出单项报告。`GET /reports/:id/citations` 按报告种类要求 `tasks:read` 或 `findings:read`，只返回已定稿报告的 `recorded` 和 `items`。`recorded=false` 表示旧报告没有记录。`reference_only=true` 时没有本地原件。
- `GET /reports/:id/citations/:versionId/preview` 和同路径的 `/content` 还要求 `assets:read`。平台来源另查本项目开关。只允许该报告实际列出的版本，读时约束与原消息相同。见[端点契约](../../apps/scheduler/src/openapi.ts)。

### 任务总报告的读者口径（#1250、#1251，2026-11-24）

任务总报告先给出平台结果与下一步。评审状态投影紧随结果摘要，计划审计投影紧随审计摘要。调度器将这些可信区块全部放在不可信正文之前。

**聚焦正文（#2097）**：任务报告页和项目报告列表只在渲染时收起评审状态与计划审计的 JSON。摘要、截断提示和技术证据继续显示。两处详情可以分别展开。空审计只显示说明。交互报告读取或渲染失败时，沿用同一套 Markdown 视图。「原文」「复制 Markdown 原文」「完整原文」和下载都使用冻结正文。

- **识别范围**：Web 核对所选版本的本地报告 Job、输入位置、定稿时的引用记录标记和评审摘要。评审报告只识别开头与摘要一致的评审数据，以及技术证据、数值与项目知识之后、共享资产引用之前的审计数据。无评审的确定性模板只识别「范围与覆盖」固定结尾和可选知识摘要之后的末尾审计数据。
- **摘要格式**：任务契约摘要使用 `sha256:` 前缀，计划与审计来源摘要使用不带前缀的十六进制。Web 分别复用[任务契约引用](../../packages/shared-types/src/task-outcome.ts)与[计划判定依据](../../packages/shared-types/src/plan.ts)的校验规则。空审计没有可折叠内容时，中文说明仍生效。
- **无法确认时保留**：导入报告、缺少定稿元数据的旧报告、带模型正文但无独立审计边界的报告均不收起这两类数据。目录、渲染和折叠共用围栏规则。围栏未闭合、来源不明或结构不匹配时，保留对应原文。

| 区块 | 内容 | 约束 |
| --- | --- | --- |
| 平台结果摘要 | 漏洞验证按状态计数、任务结果声明按 `kind` 计数、目标达成口径、下一步责任方 | 调度器生成、首屏可见；只写投影存在记录，不把「未知」写成失败 |
| 审计摘要 | 计划审计快照来源、任务/判据数量、整体完成 unknown 含义 | 位于结果之后、机器数据之前；冻结快照目标原文与结束理由按纯文本渲染（转义尖括号、反引号与行首标记），不参与 Markdown 结构 |
| 原始投影 | `canvas_plan_audits` 与 `TaskOutcomeReport` JSON | 围栏长度按内容最长反引号串计算；空审计不输出 JSON |
| 不可信正文 | 模型或外部输入产生的报告正文 | 恒排在全部可信区块之后，即使通过覆盖与数值校验也不前置 |

- **可信区块整体前置的原因**：不可信正文可能停在未闭合代码围栏、HTML 注释或块级标签中，吞掉其后内容；将全部可信区块置于其前即可根除该风险（#1251 复核前曾据此丢弃原始投影并附读取指引，已废弃）。
- **匿名知识引用**：任务报告在平台结论之后、审计摘要之前只写匿名读取摘要（读过知识版本数、累计读取次数、有显式反馈版本数）；标题、条目/版本 ID 与内容哈希**既不写入通用正文，也不写入报告 Job 的 `report_input_json`**。生成 `report.json` 时会展开 `...input`，因此不能只在页面隐藏这些字段（报告下载只需 `tasks:read`，知识目录需 `projects:read`）。受限、已撤权与评测私有版本不计入；有项目知识权限成员经知识页核对精确版本，历史报告字节不变。
- **截断口径**：`projection_truncated` 等提示表明报告与附件（JSON/SARIF）共享同一被截断投影，附件不补齐覆盖，也不因截断改变结论。

## 项目知识与历史工作台接口

### 项目知识接口（#752 与项目批次）

- **自动下架设置（#2086）**：`GET /projects/:id/settings`（`agents:read`）和 `PATCH /projects/:id/settings`（`agents:write`）返回 `knowledge_retirement`（项目覆盖，无覆盖时为 `null`）及 `effective_knowledge_retirement`（各项生效值和来源）。子字段只返回具体值。仅含存量空值时返回 `{}`，生效来源 `project_null` 表示沿用系统默认。存量损坏时仍返回其他设置，`knowledge_retirement_issue` 仅列安全问题标记和修正方法。省略策略或传 `{}` 保留原记录。非空策略更新会移除未知键，未修正所有非法字段则返回 `400` 并拒绝整次更新；非对象只能整项传 `null` 清空。沿用项目范围校验；策略前后值及清空项随 `settings.project_update` 在同一事务写入，不记录整份配置。项目不得覆盖宽限期。字段与判定见[按版本评价与自动下架](../PROJECT_KNOWLEDGE.md#按版本评价与自动下架13212026-12-02)。

- **知识文件包维护（#2120）**：全局、项目与任务的新建知识表单可切换到 Skill。可输入 SKILL.md、选择文本附件或导入目录，沿用共享文件包限制与既有人工写入接口。仅能基于当前生效版本修订，版本冲突保留本次草稿供对照。任务固定和当前内容按对应版本独立展示，不改变历史固定引用。
- **Management 与 Control 职责**：Management API 的 `/projects/:id/knowledge` 提供按项目授权的目录、版本、work、评测、usage/feedback、receipt 查询、来源项目管理者的精确 Skill 授权与不可逆撤销（grant 校验版本已审批，不能以授权激活 candidate），以及人工点赞/踩/评语接口（`GET /projects/:id/knowledge/:itemId/human-reviews`、`PUT /projects/:id/knowledge/:itemId/human-review`、`DELETE /projects/:id/knowledge/:itemId/human-review`；写操作要求 `projects:write` 且非 `viewer`，每条目每操作者一票并写审计，与 `project_knowledge_usages` 及自动淘汰完全隔离）；`GET /knowledge` 提供按当前身份项目作用域与版本来源可见性在分页前过滤的跨项目知识目录；两类目录接口均支持分页前 `sort=helpful|updated|human_up|human_down|adoptions|hits|reads|inapplicable|failure|unrated` 与 `order=desc|asc`（默认 `sort=helpful`、`order=desc` 按 Agent 有用评价倒序，可选按更新时间、人工赞踩或当前可见生效版本的采纳/命中/读取/不适用/无用/未评价计数升降序，同分按 `updated_at DESC, id DESC` 兜底）及 `keywords_json` 标签检索。Job-scoped Control 提供搜索/读取、请求整理、提案、评测、审查与反馈；平台推导 project/Job/Attempt/stage，只读输入受冻结 manifest、audience 与当前权限约束。
- **人工访问统计（#2120）**：管理端全局、项目、任务目录仅对已登录用户的非空查询记录返回页中的可见版本命中，任务计固定版本，其他计当前版本。零命中不产生版本计数。精确版本读取通过项目、来源与正文校验后记录，返回 `human_access.search_hits` 与 `human_access.reads`。计请求返回次数，自动刷新可重复计数，无法据此判断已读或采纳。API 令牌、内部调用和 Agent 不增加这两项计数。统计单独使用短事务，单条 SQL 限时 500ms，故障时检索页附 `human_access_unavailable=true`，版本返回 `human_access=null` 并提示统计不可用，不阻断正文或补记失败期间的数据。
- **任务关联知识（#2053）**：`GET /canvases/:id/knowledge` 按本轮创建、修订或使用的固定版本 `pinned_version_id` 校验来源。当前版本单独授权，无可见生效版时 `current_*`、`generation`、`updated_at` 为 `null`。固定原文缺失或不可读时 `pinned_content_missing=true`，`title`、`pinned_title`、`pinned_summary` 为 `null`。后续编辑不改写固定版本。`query` 仅对返回的 `pinned_title`、`current_title` 和 `logical_key` 做不区分大小写的字面子串匹配，再对命中行应用 `offset`、`limit` 并计算 `next_offset`。仅当带检索词的首屏无匹配，且通过来源和类型筛选的记录中有历史标题不可读时，返回 `search_incomplete=true`，不返回数量或标识。精确版本详情的 `item.title` 仅读取该版原文，未提供字符串标题时为 `null`。
- **版本来源（#2046）**：人类编辑、下架和恢复校验当前生效版本，没有生效版本时核对全部版本。版本详情、反馈、授权列表、新增授权和撤销版本均校验指定版本。私有送评候选或来源不可见时返回 `404`。授权人可读但来源受限时，跨项目授权返回 `409 KNOWLEDGE_GRANT_DENIED`。见[来源授权](../PROJECT_KNOWLEDGE.md#来源授权12862026-11-26)。
- **知识提案来源（#2087）**：`propose_project_knowledge` 区分可修正的冻结来源失配（`KNOWLEDGE_SOURCE_NOT_FROZEN`）与无有效 maker 分配或越权（`KNOWLEDGE_SCOPE_DENIED`）。仅前者提示可用的冻结候选，见[知识拒绝反馈](../PROJECT_KNOWLEDGE.md#knowledgeskill-拒绝反馈903-切片)。
- **幂等、回执与覆盖率**：mutation 经三层校验返回 `accepted`、operation 与 `receipt_ref`（同 Job 同 key 同输入返持久结果，异输入冲突）；当前 Job 查 `get_knowledge_receipt`，终态历史走项目管理入口。接口字段见 [OpenAPI](../../apps/scheduler/src/openapi.ts) 与[项目知识专题](../PROJECT_KNOWLEDGE.md)；领域 receipt 不等于全平台通用回执，知识页曾从 activity `usage_count` / `feedback_count` 派生覆盖率，未反馈时效果未知（#1193）。
- **反馈响应与评估双路径口径**：`read_project_knowledge`（含迁移窗口只读别名 `read_project_memory`）与 `pull_skill` 在当前 Job 已授权 `record_knowledge_feedback` 时，在 `usage_ref` 旁附带非阻塞 `feedback_hint`（未授权省略）；外部冻结 Skill 的 `SKILL.md` frontmatter 若声明同源 `requires` 或 `depends_on`，`pull_skill` 仅在同一未撤权 `SkillSourceCatalogView` 内按精确 `id` / `name` 解析并附带非阻塞 `required_skills` 元数据（不按 `plugin` 展开、`project:` Skill 省略、不自动拉取正文、不跨源泄露、不写入额外 `project_knowledge_usages`）；检索、读取与拉取均同时遵循 Job-scoped Control API 统一的顶层 `note` 下一步动作指引（`search_project_knowledge` / `search_skills` 不产生 `usage_ref`）。`record_knowledge_feedback` 仅持久化**运行期使用反馈**（缺评记未知、不阻塞主任务），返回 `{usage_ref, state: "recorded"}`，不返回 `work_ref`，也不入队或启动知识 work（旧持久回执保持历史原样，不为新调用提供返回旧 `work_ref` 的兼容分支）；`project_knowledge_evaluations` 仅记录 `submit_knowledge_evaluation` 与 `review_project_knowledge` 的**提案治理评估与审查**，二者口径分离、互不替代。显式 `request_project_knowledge` 保留原授权、来源、预算与幂等约束；自动来源登记与 `collector` 批量整理已于 #1219 第四阶段第 3 步退役，历史采集/停发规则见[项目知识专题](../PROJECT_KNOWLEDGE.md#来源登记与项目批量整理已退役)。

### 任务会话收尾（#1197）

`submit_task_knowledge_suggestion` 对普通业务角色默认启用（可通过全局/项目 `platform_tools` 收紧关闭，`hub`/`system` 角色不可用），要求当前 Attempt 冻结工具授权与幂等键，返回持久回执。`GET /projects/:id/knowledge/closeout/:rootId` 返回该任务汇总状态、分页建议与评测摘要，详情重验来源与修订目标访问权限（已送评候选无法重验时，有任务读取权者仅见来源不可用通用状态；通用知识活动页不返回该送评工作或计入专用草稿）。`POST /projects/:id/knowledge/closeout/:rootId/evaluate` 以 `candidate_ref` 送评，要求项目读写与任务读权限，同候选复用原评测工作并写审计（以 `reused` 区分新建与复用）。

### 项目知识来源与历史资格（#1035）

- **只读历史回看（`backfill`）**：`GET /projects/:id/knowledge/backfill` 为**只读历史入口**，需 `projects:read` 与项目作用域，每页默认 10、上限 20，按 Job 返回 `job_status`、`finished_at`、`status`（`collected` / `skipped` / `registered_retired` / `no_history`）与 `history: {registered_at, collected_at, skipped_at, collection}`；`reason` 仅回放调度器自有原因码，不返来源正文，不判定资格也不触发整理。
- **活动统计（`activity`）**：`GET /projects/:id/knowledge/activity?limit=10&offset=0` 需 `projects:read` 与严格项目 scope，默认 10、上限 50，拒绝未知字段，项目不存在返 404。保留 `summary`、分页 work `items`/`next_offset` 与最多 10 条去重 `skipped_sources`（不含来源正文、manifest、反馈正文或跨项目链接）。
- **业务 Skill 加载只读观测（`skill-observability`，#1850 / #1873 / #1944）**：提供全局跨项目 `GET /skill-observability` 与单项目 `GET /projects/:id/skill-observability`（均支持可选 `since`、`until`、`version`、`job_type`、`section=full|summary|core|details`，默认 `full`；需 `projects:read`；全局入口按 `actor.projectId` 限定可见项目集合，单项目入口严格校验项目 scope，均经独立封装 `@fastify/rate-limit` 限流）。`jobs` 查询仅投影观测所需的 `agent_snapshot_json` 子字段；`section=summary` 跳过高频 `platform_api.operation_called` 审计并返回完整 `funnel`、`project_summaries`、`skill_counts`（含 `attention_count`、`unused_count` 等）与 `loaded_sections`（置 `skill_items: []`、`platform_api_summary: []`）；`section=core` 跳过平台接口明细查询并返回 `skill_items` 与 `skill_counts`；`section=details` 仅返回匹配任务范围的 `platform_api_summary` 与 `data_notes`（不伪造 `job_counts` 零值）。无权/撤销返回 `403 SKILL_OBSERVABILITY_SCOPE_DENIED`，项目不存在返回 `404`，统计服务不可用返回 `503 SKILL_OBSERVABILITY_UNAVAILABLE`（绝不回填 0）。响应统一携带 Job 口径 `funnel`（授权 → 发现［拆分关键词搜索与目录浏览］→ 拉取 → 反馈/采用）、目录范围分列（`DeepSonar-Builtin` 归类为 `builtin`，实时目录零拉取条目保留为 `unused_in_catalog`）、观察组分子分母（`observed_group_pulled_jobs / observed_group_jobs`，`business_skill_pulled_jobs` 为含组外的项目拉取总数）、独立归档覆盖率、去重记录与请求次数（缺失请求级证据为 `null`/`"unknown"`），以及全局多项目活跃拉取率 4 档分桶（高 `≥50%`、中 `10–50%`、低 `<10%`、零拉取，2026-12-27 核对基线）与按未拉取数排序的项目摘要；`GET /jobs/:id` 附带只读 `skill_observability`（失败返回 `null`）。缺反馈保持 `"unknown"`，仅有授权或仅拉取但无反馈且无关键词搜索转化时标 `evidence_insufficient`（不误标 `healthy`）；仅有目录浏览命中而零拉取不触发 `high_drop_off`。运行态势页经 `DashboardSkillSummaryCard` 以 `section=summary` 展示全局摘要并支持 `/agents?tab=observability&project_id=...&signal=...` 深链下钻（`401/403` 静默隐藏，`503` 显式降级并提供重试）；观测工作台 `SkillObservabilityPanel` 首屏请求 `section=core`，折叠态不触发 `section=details`，仅在用户首次显式展开明细区时按需拉取并在展开区内隔离失败重试（`401/403` 清空整页）。实现见[skill-observability.ts](../../apps/scheduler/src/domains/project-knowledge/skill-observability.ts)、[skill-observability-global.ts](../../apps/scheduler/src/domains/project-knowledge/skill-observability-global.ts)与[runtime.ts](../../apps/scheduler/src/domains/project-knowledge/runtime.ts)。
- **Skill 观测完整性（#2045）**：项目和全局只把 `outcome = "failure"` 计为负评，`inapplicable` 单独表示不适用。首页和工作台统一校验观察组计数与拉取率，数据不一致时不展示比例或组外拆分。详见[项目知识的观测口径](../PROJECT_KNOWLEDGE.md#业务-skill-加载只读观测1850--1944)。
- **统计口径与机器入口**：`summary` 分计登记、已纳入整理、跳过、待采集（排除已采集/跳过并集）、active Memory/Skill、draft、completed/blocked work 及本项目自有且消费的 usage/feedback；`items` 含状态/安全原因、累计 Job/时间、当前 Job/Canvas、时间戳、最新提案状态与 `source_count`（无采集链接的显式 work 有 `originJob` 时回退 1）。

  知识页不再渲染这些计数、下线说明或手动回执查询。入口见[知识 OpenAPI](../../apps/scheduler/src/domains/project-knowledge/openapi.ts)、[路由](../../apps/scheduler/src/domains/project-knowledge/activity-routes.ts)、[Web 类型](../../apps/web/src/ProjectKnowledgeApi.ts)与[积累与复用可见性](../PROJECT_KNOWLEDGE.md#积累与复用可见性)。
- **已下线顶层 `collection` 历史口径**：活动接口已下线顶层 `collection`（与 `backfill` 的 `history.collection` 不同）。历史上该只读投影曾含 `state`（`idle|busy|accumulating|cooldown|ready|halted`）、`pending_sources`（两次独立只读查询，不承诺与 `summary` 同快照）、`consecutive_failures` 与 `next_collection_at`，按 [ADR 0024](adr/0024-project-knowledge-batching-admission.md) 的 4 来源/24 小时与两次无产出停发规则计算，仅保留作历史记录。 设计取舍见[注意力成本](../PROJECT_KNOWLEDGE.md#注意力成本)。
- **评测与隔离 Control 契约**：Control `evaluation_plan` 要求每例显式 `task_inputs`（校验已在 work 冻结），`assignment.source_mode=project_collection` 仅可收紧工具与网络隔离；trial 不收 rubric，evaluator/reviewer 读绑定 proposal 的 evaluation 输入。

  `publish_shared_asset` 返回真实 `version.id` / `content_sha256` 供 Evidence 引用（不可用 operation ID 替代）；容许 target comparator `fail` 不放宽 candidate/安全组 `pass` 门，禁止 `unexecuted` 激活。

  见[共享 schema](../../packages/shared-types/src/project-knowledge.ts)与[发布回执](../../apps/scheduler/src/shared-asset-publish-control.ts)。

### 任务工作台的知识整理历史与实际运行中画布投影（#1192 / #1761）

同项目 `tasks:read` 下，`GET /projects/:id/canvases` 的默认与 `status=active` 排除已收口知识整理，`status=knowledge_history` 仅返回其中仍为 `active` 的 Canvas。识别须核对平台来源标记、work ID 与 Canvas 关联（未回填关联仅接受双方标记一致且无 Job 记录）；含在途执行、人工续做、待审提案或未结算效果的 Canvas 仍留常用列表，`status=archived`、`status=all` 与详情保持原契约。

为准确区分画布内「实际执行中」与仅排队/等待/准备状态（#1761），`GET /projects/:id/canvases`、`GET /canvases/:id`、`GET /canvases/:id/summary` 与 `GET /canvases/:id/delta` 统一在原只读查询内按画布投影布尔字段 `has_running_job`（仅在该画布存在至少 1 项 `jobs.status = 'running'` 的工作时为 `true`；仅 `pending`、`claimed`、`provisioning`、`waiting_human` 时为 `false`；已请求暂停但仍有 `running` 工作时保持 `true`；字段缺失或非布尔时保留未知，严禁回退 `execution_active_count`、`execution_state` 或 `last_job_status` 推断）。原有 `execution_state`、`execution_active_count`、`pending_count` 及「正在推进」口径不变，不新增写操作或逐画布详情请求。

同一组只读接口还返回 `last_terminal_job_id` 和 `last_terminal_job_status`（#1821）。两者取自同一项目、同一画布中有结束时间的同一条终态 Job。取最近结束的工作。同刻按失联、失败、超时、取消、成功的顺序选取，仍相同再按创建时间和编号降序取首条。没有记录时两者都为 `null`。`last_job_status` 仍按创建时间取值。工作台分页、列表筛选和增量刷新都不从当前页推测最近结束的运行。

与上述四接口共有的最近结束记录不同，只读诊断对象 `unfinished_diagnostic`（#1822，`read_only: true`、`authorizes_retry: false`）**仅**由 `GET /projects/:id/canvases` 与 `GET /canvases/:id` 返回，不加入 `/canvases/:id/summary` 或 `/canvases/:id/delta`。内部用于派生诊断的 `waiting_human_count` 与 `has_unsettled_effect`（按 `gatewayUsageAwaitingVerification` 排除待核实网关用量）在对外响应前剔除，不暴露为未声明字段，也不会据此宣称所有账目或用量已结清。

对已启动、当前无活动工作且没有有效收尾的任务，若原状态为空闲，最近结束的运行是 `failed`、`timeout` 或 `orphan`，列表和工作台分别显示运行失败、超时或失联，仪表盘归入失败。中断详情链接指向对应的运行。最近运行成功但任务缺少根节点或报告成功记录、又无后续工作时，仪表盘和卡片单列为「未收尾」（`unfinished`）。列表的「未收尾」筛选（#2127）包含 `interrupted`、`unfinished`、`failed` 生命周期状态（含根节点/报告失败与 `root_status="succeeded" + report_status="failed"` 混合终态）以及阻断型 `unfinished_diagnostic`（`unsettled_effect`、`never_started_failed`、`cancelled_unreported`、`waiting_state_unattributed` 与 `kind="none"` 但 `blocker` 非空的过期阶段兜底），同时显式排除 `paused`（含 `pausing` 排空）、`waiting_human`、`answered_human_resuming`、`platform_recovery_wait` 及正常已完成/正常活跃运行（`kind="none"` 且 `blocker=null`）。归档、定时等待和已有正常报告均保留各自判据。状态展示不触发调度。

任务工作台按项目与列表状态绑定结果、计数、上次成功时间与错误：切换项目或视图后立即清除旧数据并丢弃迟到响应，首次加载显示占位、首次失败提供重试且不显示 `0`，成功取得完整数据且确认为零时才显示 `0`；同列表后续普通刷新失败保留上次成功结果并提示「刷新失败，显示上次结果」与上次成功时间，恢复后移除提示；遇到 `401`/`403` 鉴权失效或权限撤回时立即清空曾经可见的统计与明细。

### 共享资产预览、编辑、删除与发现增强

- **项目策略与保留期（#1807 / #2014 / #2147，2026-12-31 核对）**。`GET /projects/:id/shared-assets/policy` 和同路径的 `PATCH` 分别要求 `assets:read` 和 `assets:write`。两者均返回 `project_id`、`platform_enabled`、整数 `revision` 及项目两阶段清理策略字段 `retention_enabled`（默认 `true`）、`retention_days`（默认 `90`）、`canvas_artifact_retention_days`（默认 `7`，1..365）、`archived_purge_days`（默认 `30`，1..3650）、`retention_action`（仅 `archive`）。未设置时修订号为 `0`，首次保存为 `1`，此后每次保存递增。显式传 `retention_enabled=true` 与 `retention_days=null` 时拒绝（须提供 `retention_days`）；`purge_enabled` 默认为 `false`，仅显式授权后才允许后台永久删除及任务重试、删除时清理工件。关闭保留策略同时撤销授权。`PATCH /shared-assets/:id/review-hold`（`assets:write`）设置项目资产的 `review_hold`，保留时禁止永久删除。
- `POST /projects/:id/shared-assets/retention/sweep`（`assets:write`）默认预览。归档清单 `candidates` 和永久删除清单 `purge_candidates` 共用 `limit`，先归档。仅传 `dry_run=false` 不删除；传 `confirm_archive` 时只归档其中匹配的 `asset_id` 和 `current_version`。项目授权后，另传 `confirm_purge` 原样确认预览的删除项。事务内复核授权、状态、版本、逻辑键、生命周期、期限和保护条件。关闭策略拒绝执行（`409 asset_retention_disabled`），未授权永久删除拒绝确认请求（`409 asset_purge_disabled`）。`POST /shared-assets/:id/restore`（要求 `assets:write`，平台资产另须管理员）与创建共用作用域事务锁。事务内复核写权限、归属和归档状态。与活跃键同名或互为父子路径时返回 `409 asset_restore_key_conflict`，保留归档状态。同名冲突仅返回错误码。父子路径冲突且调用者同时有 `assets:read` 时，创建和恢复均附 `conflict_key`（活跃逻辑键）和 `conflict_direction`（相对请求键的 `ancestor` 或 `descendant`）。恢复成功才写持久审计和 `restored_at`，重新计算保留窗口，不增加访问次数。
- 共享资产写入命中仍待对账的原件时返回 `503 asset_blob_gc_pending`。由平台核实删除结果，不要求调用方修改内容。

- **目录**。项目、平台和 Finding 的目录支持 `status=active|archived`（默认 `active`），支持按逻辑键和标签搜索，返回 `metadata_etag`。通用 `GET /shared-assets/:id/preview` 和 `/content` 只读活跃资产的当前版本，要求 `assets:read`；归档资产仅沿 ADR-0032 报告引用与消息附件端点复查。
- **人用筛选（FR-ASSET-004 / #1806 / #2015）**。三个目录均接受 `kinds`、`platforms` 重复枚举参数、`origin`（`human`/`agent`/`system`）、`lifecycle`、`artifact_role`、`domain_tag`、`source_canvas_id`、`sort`（`heat` 默认 / `recent` / `key`），以及可选重复业务标签参数 `label=key=value`（仅对已授权作用域内 `labels_json` 精确匹配，与内容分类严格分离）。同维度取并集、不同维度、业务标签和关键词取交集。先按范围筛选，再分页。列表返回 `counts`（含 `total`、`kinds`、`platforms`、`roles`、`domain_tags`）、单轨生效分类与 `classification.source`（`auto`/`manual`），当前详情另给识别依据和 `manual_override`。双轨 `suggestions`/`pending`、`domains`、`unclassified`、`match=suggested` 与 `POST /platform/shared-assets/reclassify` 已退役。
- **分页修订**。三个目录都返回 `result_revision`。对授权范围内当前筛选和匹配组的全部结果，按版本创建时间降序、资产 ID 降序排列，将每个版本 UUID 的原始字节依次连接，取 SHA-256 小写十六进制摘要。空集合取空字节串的摘要。修订、计数和本页共用一次数据库查询，超出末页仍返回该组修订和计数。修订只用于核对结果成员和顺序，不授予权限，也不能校验文件内容或替代修改时的并发检查。
- **文件详情与使用统计（#1807）**。`GET /shared-assets/:id` 要求 `assets:read`，只查当前活跃版元数据、分类依据、整项资产 `usage` / `retention` 与按版本拆分的 `versions_usage`，不读取原件。列表接口同批次投影每项的只读 `usage` 与 `retention`。使用记录严格区分交付/引用、服务端预览/下载成功与拒绝/失败/不可预览，无记录以 `no_recorded_usage` 呈现且不等价于无价值。保留判断按整项资产全版本聚合，旧版无使用不会触发包含活跃/已交付新版的整项归档，且报告引用、人工消息附件与活跃作业候选始终受保护。`origin` 是资产创建来源，`version_origin` 是当前版本来源。平台文件受原有项目策略限制。
- **匹配方式**。默认只查有效集合，集合为空即未确定。`match=suggested` 至少要选一个具体分类。在范围、关键词及未确定条件不变的前提下，每个已选维度可由有效值或建议满足，但剔除所有维度均精确命中的文件。
- **新建文件**。三个目录的上传请求以 `X-Asset-Key` 传相对路径，层级用正斜杠分隔。中文路径须采用 UTF-8 百分号编码并提供 `X-Asset-Key-Encoding: percent`。
- **历史附件（#1649）**。`GET /canvases/:id/messages/:messageId/attachments/:versionId/preview` 和同路径的 `/content` 同时要求 `tasks:read` 与 `assets:read`。校验原消息、项目文件版本及完整原件后，允许从已有引用复查归档版。预览返回消息保存的文件名、版本、SHA-256 和有界文本或二进制提示。下载响应头 `X-Shared-Asset-Version-Id` 标明本次版本。提交响应前复核状态。读取名额已满时返回 `503 asset_read_busy` 和 `Retry-After`。详见[响应与失败语义](../SHARED_ASSET_BLOB_STORE.md#按原消息查阅附件1649)。
- **修改与删除**。`PATCH /shared-assets/:id` 同时核对 `expected_version` 和 `expected_metadata_etag`。仅改说明或标签不推进内容版本，修改内容时追加不可变版本并复核配额。过期写入返回 `409`。`DELETE /shared-assets/:id` 现要求必传请求头 `X-Expected-Version-Id`（已确认的 `version_id`）；旧页面、独立客户端或滚动更新期间缺头及格式非法请求返回 `400` 且零写入、零删除审计，服务端严禁自动重取最新版代删，调用方须刷新或升级后再带已确认的 `version_id` 提交；事务在行锁内复核写权限与当前版本，正文换版后旧确认返回 `409 asset_version_conflict`；无引用的资产移除元数据，有 Job 或消息引用则归档，响应返回确认的 `version_id`。隔离资产拒绝归档和删除。修改与删除要求 `assets:write`，平台资产还须管理员身份。编辑、更正、单独上传新版和 `POST /shared-assets/:id/promote` 均另要求 `assets:read`，缺少该权限时在比较内容前统一返回 `403 ASSETS_READ_REQUIRED`。编辑、归档、删除与各自审计同事务提交。
- **内容与覆盖（FR-ASSET-004 / #2015）**。`PATCH /shared-assets/:id/classification` 只传 `version_id`、`expected_classification_revision` 和 `classification_override`（传 `null` 清除人工覆盖并恢复自动判断），禁止与正文或标签混写。单独上传新版本用 `POST /shared-assets/:id/versions`，正文为 `application/octet-stream`，必传 `X-Expected-Version`，可传 `X-Asset-Content-Type`。在事务外识别并准备内容，提交时复核当前版并保留最新说明。详见[管理契约](../../apps/scheduler/src/domains/shared-assets/management-contract.ts)及[冲突处理](../SHARED_ASSET_BLOB_STORE.md#目录分类和更新)。
- **任务创建显式资产输入（FR-ASSET-003 / FR-ASSET-004）**。`POST /projects/:id/tasks` 与 `POST /jobs` 支持可选 `shared_asset_inputs[]`（单次上限见 [MAX_SHARED_ASSET_INPUTS](../../packages/shared-types/src/asset-classification.ts)，每项为 `{version_id, content_sha256}`），不给默认路径增加必填步骤。服务端在创建事务中校验读取权限、归属与当前活跃版本并去重；对执行 Worker（`role_kind === "role"`）将指定版本标记为 `initial_delivery=true`，对任务入口创建的 Hub（`role_kind === "hub"`）保持严格 `catalog_readonly`（零挂载）并将画布冻结的 `shared_asset_inputs` 透传给该画布派发的执行 Worker；提交前升版返回 `409 shared_asset_input_superseded`（`requires_user_confirmation=true`、`preserve_draft=true` 与 `superseded_detail`），前端保留草稿由用户显式确认采用新版或移除；越权版本拒绝且不披露存在性；独立复核与隔离作业不继承该数组。
- **Job Control API（ADR-0033 阶段 B + C + #2013）**：`publish_shared_asset` 支持可选 `summary`（1–200 字符，落入 `labels.summary`）、`lifecycle`（`canvas_artifact`/`project_reusable`；仅 `scope=project` 在画布内发布默认 `canvas_artifact`，`scope=finding` 与 `scope=platform` 禁止 `canvas_artifact` 且恒为 `project_reusable`）、`role`（工件角色，默认 `other`）与 `tags`（开放领域/环境标签，最多 16 个，自动继承画布环境与镜像标签）；`list_shared_assets` 复用 [selection-policy.ts](../../apps/scheduler/src/domains/shared-assets/selection-policy.ts) 与 [job-selection.ts](../../apps/scheduler/src/domains/shared-assets/job-selection.ts)（`phase-b.selection-policy/v2`），支持 `scope`、`prefix`、`query`、`labels`、`lifecycle`、`role`、`tags`、`kinds`、`platforms`、`prefer`、`sort`（`relevance` / `heat` / `key` / `newest`）及绑定 `shared_assets_revision` 与查询指纹的 `cursor`，并自动注入目标上下文偏好进行六层软排序（不硬隔离跨领域资产），管理端另提供 `POST /shared-assets/:id/promote` 将画布工件提升为 `project_reusable`，并同步在列表、上传头、PATCH 与详情契约透出 `lifecycle` / `source_canvas_id` / `artifact_role` / `domain_tags`；非法组合或游标失配返回 `model_correctable` `RepairFeedback`，每页实时重验当前权限、`platform_enabled` 与资产活跃状态，并合并当前 Attempt 已确认交付的 `job_attempt_effects`（`effect_kind='shared_asset_deliver' AND status='settled' AND settlement_json->>'outcome'='delivered'`），投影 `summary`、`updated_at`、`delivered`、`candidate_count` 与 `delivered_count`，**仅已确认交付项返回 `read_path` / `mount_path`**，未交付候选严禁返回可读路径；受控操作 `request_shared_asset`（仅 `role_kind=role` 普通 Worker 可用，Hub/Verify/Report/隔离作业一律拒绝）接受严格 `{version_id, content_sha256, reason?}` 与 UUID `Idempotency-Key`，经 `job_attempt_effects`（`effect_kind='shared_asset_deliver'`，`replay_policy='never'`）扣减单 Attempt 额度并原子硬链接发布到 `published/` 只读子树，可修正错误走 `RepairFeedback` 同会话闭环，`effect_pending` / `unknown` 仅允许 `GET /control/v1/jobs/:jobId/operations/request_shared_asset?receipt_key=<uuid>` 只读对账、严禁自动重放；`mark_job_done.report_citations` 核验所引来源均属于本 Attempt 已确认结算为 `delivered` 的版本。详见[共享资产专题](../SHARED_ASSET_BLOB_STORE.md)。

### Skill 条件建议接口（#778）

Job-scoped 新增只读 `suggest_project_skills` 与写事件及 durable receipt 的 `record_skill_choice`，采用 shared strict schema 与动态 OpenAPI。`target` 由调用方声明，策略/context/catalog 摘要绑定上下文且由宿主在选择时重算（摘要不授权限）；两项操作对普通业务角色默认启用（全局或项目角色配置可显式设为 `false` 收紧，`verify` / `report` 系统角色不可用），运行时仍须位于当前 Job 冻结 allowlist 中；候选完整有界过滤后分页，超限整次拒绝。详见[Skill 建议专题](../SKILL_SUGGESTIONS.md)。

## Job-scoped Control API

Control API 由 Scheduler 动态注册 operation、schema 与当前 Job 的 allowlist。平台提示、工作区指令、启动消息与完成门催促统一将冻结清单标为 **HTTP operation allowlist**（#1094），明确它们并非 CLI 原生工具（函数式角色示例仅描述 JSON payload），不得因同名原生工具缺失而推断 API 不可用或改走第二通道；Runtime Adapter 不代发 HTTP，详见[平台 operation HTTP bootstrap](../AGENT_CLI_RUNTIME_ADAPTERS.md#平台-operation-的-http-bootstrap1094)。

- **认证与逐层校验**：Agent 持短期 capability Bearer token 访问 `/control/v1/jobs/{jobId}/capabilities`、`/openapi.json` 与 `/control/v1/jobs/{jobId}/operations/{operationId}`。宿主依次校验 token hash、Job/project/canvas、Job active 状态、过期/撤销、snapshot hash、operation allowlist、共享 Zod schema、可见引用与业务状态；Job 终态后 token 失效，只读 graph/capability/Skill 查询同样受预算与脱敏约束。`/capabilities` 与 `/agent/capabilities_list` 支持可选 `?view=compact`（或 `?compact=true|1`）精简索引视图（省略内联 `input_schema`、长说明及逐项重复 URL，顶层返回 `operation_url_template` 与各项 `required_fields`，默认 `view=full` 保持兼容，非法视图返回 `400 INVALID_CAPABILITIES_VIEW`）；运行期宿主为非只读授权控制面 Job 注入轻量受治理 HTTP 包装命令 `deepsonar-ctl`（[`control-cli.ts`](../../packages/runtime-sandbox/src/control-cli.ts)，物化至 `/workspace/.deepsonar/bin/deepsonar-ctl` 并前置 `PATH`，仅在进程内经 `readPrivateCredential` 读取 `DEEPSONAR_CONTROL_TOKEN_FILE`、自动附带 UUID `Idempotency-Key` 与 `mark_job_done` 所需 `X-DeepSonar-Proposal-Revision`、采用最小化固定错误码并对已知令牌与常见凭据模式脱敏、严禁自动重放 `POST`，不构成第二通道）；完整 `PLATFORM_CONTROL_HTTP_BOOTSTRAP` 保持单处权威于系统提示词与静态 `deepsonar-control` Skill，启动提示词与运行期工作区指南复用精简引导（[`platform-tools.ts`](../../apps/scheduler/src/platform-tools.ts)）。
- **统一响应下一步 `note` 指引（#1774 / #1873）**：全部 Job Control API 接口（`/capabilities`、`/agent/capabilities_list`、`GET/POST /operations/:operationId` 含回执查询与全部 4xx/5xx 拒绝响应，以及 `/openapi.json` 的 `x-deepsonar-note`）统一返回顶层字符串字段 `note`，基于当前操作、冻结授权清单与返回状态提示下一步动作（含 `repair.next_action` 时与其保持单一真相一致）。`search_skills` 与 `list_available_skills` 复用中英文多词检索（覆盖 `selector`、`name`、`module_id`、`plugin`、`description`；同项目冻结 Skill 在 `description` 中附带受限 `summary`，跨项目授权继续省略 `summary`），命中时通过 `note` 指引 Agent 先阅读 `description` 判断相关性再决定是否 `pull_skill`，0 命中时明示改换关键词或跳过且不得猜测 `selector`；`pull_skill` 返回 `required_skills` 且当前 Job 获准 `pull_skill` 时，`note` 前置非阻塞提示，引导 Agent 先阅读 `description` 再按需使用对应 `selector` 与 `content_hash` 拉取。`note` 仅作操作指引，绝不回显模型自由输入或凭据，绝不扩大 Job 冻结权限，也不代替宿主门禁。
- **幂等键与两类操作**：全部 operation POST（含只读查询与 Skill 拉取）均要求 UUID `Idempotency-Key`。幂等键按 Job 隔离，不同 Job 可以复用同一键。同一 Job 在 Scheduler 进程内接口缓存存活时，同 key、同 operation、同输入返回已有结果，改变 operation 或输入返回冲突；只读 key 仅作进程内请求缓存/冲突检查，不生成 durable receipt 且不跨重启保证幂等；改变语义或外部效果的操作依赖领域事件 dedup、唯一键或 effect settlement。
- **读写分离**：能力发现、graph 查询与 Skill 拉取返回受治理只读结果；`emit_progress`、`emit_fact`、`emit_finding`、`submit_hub_decision`、`mark_job_done`、`request_human`、人工 ACK 与 Plan/PlanResult 为语义提交。其中 `emit_finding` 支持可选 `derived_from_finding_ids`（1–8 条去重 UUID，核对日期 2026-12-19，见 [finding-derivation.ts](../../packages/shared-types/src/finding-derivation.ts) 与 [finding-derivation.ts](../../apps/scheduler/src/finding-derivation.ts)，#1699），事务内强校验同项目与当前画布/compose 冻结种子作用域并拒绝悬空、重复、自引用与跨项目 UUID（返回可修正 `RepairFeedback`，绝不回显跨项目信息），写入 `artifact_relations('derived_from')` 与同画布 `canvas_edges('derived_from')` 而不改写来源 Finding，新复合 Finding 独立走 Fact-first Verify，并在 `GET /findings/:id` 只读投影 `derived_from_findings`（受 `findings:read` 与项目隔离约束）；`emit_finding` 同时支持可选域无关托管确定性复现规范 `deterministic_poc`（[deterministic-poc.ts](../../packages/shared-types/src/deterministic-poc.ts)，拦截恒真弱断言与缺阴性对照等非法规范），并对 `security.vulnerability` / `security.misconfig` / `security.secret` 候选实施可修正实证证据引用（`evidence_refs`/关联句柄/`deterministic_poc`）与必填已实证影响（`observed_impact`/`impact_flow`/`impact_waiver`，拒绝省略 `impact` 或仅填 `potential_impact`）门禁（[finding-impact.ts](../../apps/scheduler/src/finding-impact.ts)，核对日期 2026-12-26；可修正拒绝返回 `model_correctable` `RepairFeedback` 而不终止 Job，并在任务具备经完整性核验的冻结外部 Skill 且获准对应工具时可附带非阻塞纯计数发现指针，零自由文本；Verify Prompt 仅按白名单投影 `job_type="platform_verifier"` 事实客观字段并剥离伪造声明，#1818）；`emit_fact.verification.vulnology` 为独立复核/测试提交形式化验证的唯一权威通道，`emit_finding.vulnology` 仅作可选只读候选，两者共享严格有界 [VulnologyEvidenceRequest](../../packages/shared-types/src/vulnology.ts)（#1979：收紧 `rule`/`cwe` 为与 `DeepSonarVulnology/Runner/Registry.lean` 严格对齐的枚举，附 schema `.describe(...)`；未注册规则/CWE、未知字段、非法路径、空前提或超出键数/深度/16 KiB 体积上限在入站直接返回 `model_correctable` `RepairFeedback`，列出合法 `expected.values` 与最小必填字段；普通 `review`/`test` Fact 缺显式 `verification.vulnology` 时直接记 `skipped_no_request`，不再由平台从不存在字段拼装全 `false` 请求，仅 `platform_verifier` 确定性验证 Fact 保留 `host_auto_policy`）；`finding_reports.summary_json` 同步写入 `formal_verification`（缺失时为 `null`）；Verify Prompt 仅投影受限只读元数据而不暴露原始 `evidence` 值；仅独立成功、修订版匹配的支持 Fact 在完成源码 SHA-256 核验并匹配该选定 Fact 精确绑定的平台 CAS 权威冻结清单（按 `fact_id`、`source_job_id`、当前 `finding_id` 与 `subject_revision` 解析 `job_shared_asset_versions`，不跨其它复核 Job 合并，不采信提交方自报摘要字段）后才计入 `formal_verified=true`（无源码锚定或无权威清单记为 `deduction_only`，摘要与权威清单不符记为 `rejected`，创建方 `emit_finding.vulnology` 仅作只读候选，历史缺字段投影保持未知不推断）。v2 Plan/Result 在事件事务内复用 Hub Intent admission/materializer 派发依赖任务，complete/报告仍经全判据 authority 校验；v1 历史只读不作新执行输入。operation 不直接暴露数据库、容器、长期凭据、快照或终态修改。

- **Hub 决策文件与未知结果（#1659）**：`submit_hub_decision` 文件模式外层只允许 `payload_file`，`expected_revision` 放在 JSON 文件内。外层混传在读文件前返回可修正的 422。该拒绝仅针对本次输入。先前的 `HANDLER_FAILED` 仍按效果未知处理，回执查询 404、画布现状和后续 422 均不授权重放或重置额度。持久回执优先。无持久回执且同进程缓存仍在时，原 key 和原输入共享进行中的文件读取及决策执行，已有未知结果时返回原错误，不再次执行决策。

### 可行动人工请求（2026-11-09）

新的 `request_human` 必须在 `reason`（trim 后非空，8–2000）、`subject` 与适用 `plan_basis` 之外提供严格 `guidance` 对象，仅允许以下四个必填字符串字段（trim 后非空且满足长度范围）：`question`（8–240）、`required_action`（8–2000）、`reply_instructions`（8–2000）、`after_reply`（8–1000）。未知/缺失字段、超界或空值均拒绝，不为旧提案做兼容转换。

- **分层投影与缺失显示**：完整请求内容写入 human 节点 `body_json`；L0 Canvas 保持有界投影（`reason` 上限 500 字符），授权 Web 详情按需经 L1 节点读取完整 `guidance` 与 `reason`。任意缺少 `guidance` 的节点（含历史请求与平台自动等待项）显式展示「未提供处理指引」，不自动补写或据 reason 生成建议。
- **读取与回复契约（#1074 / #1629）**：`GET /jobs/:id` 独立读取完整 `human_request` 并返回 `human_continuation` 的请求版本、断点/回收/overdue、回复保存与准入 blocker。`POST /canvases/:id/messages` 支持 `target.kind=request` 与 `request_id`/`expected_revision`；202 仅证明回复已保存，后继执行另经 Scheduler 准入。`target.kind=hub` 在无活跃 Hub 且无法唤醒时返回明确 409 error_code（`HUB_WAKE_CANVAS_ARCHIVED` / `HUB_WAKE_TASK_FINISHED` / `HUB_WAKE_BUDGET_EXHAUSTED` / `HUB_WAKE_UNAVAILABLE`），任务暂停时在 202 响应中返回 `canvas_paused: true`；同时支持可选 `hub_mode`（`auto` / `fresh` / `resume`）与 `resume_from_job_id`（仅限同画布终态历史 `hub_reason` Job；画布已有活跃 Hub 时返回 409 `HUB_RESUME_CONFLICT_ACTIVE_HUB`，源无效返回 409 `HUB_RESUME_SOURCE_INVALID`），底层仍创建新 `hub_reason` Job 并保持历史只读不可变，导入范围严格限定于所选历史 Hub 自身记录（`scope=selected_hub_only`，不混入同画布其他成员私聊或其他轮次消息），符合 `projectNativeHumanSession` 边界的 Pi 旧 Hub 优先走 `restricted_native` 受限原生会话导入，DSH 或含压缩/OM 的旧 Hub 自动降级为 `structured_excerpt` 结构化摘录续接，并在 202 `hub_resume`、审计日志与 `HUB_RESUME_SESSION_MODE` 过程流诊断中如实标注；普通消息（`parallel_dispatch` 省略或 `false`）保持 `canvas_busy` 与 `waiting_human` 门禁不变，仅显式传入 `target.parallel_dispatch=true`（记入审计并参与 `message_id` 幂等检查，响应附带 `parallel_dispatch: true`）时授权目标 Hub 豁免 `canvas_busy` 并行增派新工作（仍严格遵守 `waiting_human` 与其余内核门禁）。忽略不能恢复等待，终态历史只读，原 `tasks:read`/`write`、项目与附件权限不变。详见[人工续做](../HUMAN_CONTINUATION.md)。
- **语义隔离与待办合并**：Hub 动态提示、固定 Control Skill 与内置角色示例均须写清四要素，凭据阻塞不得要求聊天粘贴凭据或杜撰入口。`request_human` 接纳、Web 回复/忽略、host message ledger、恢复准入、`ack_human_message` 与 Job 完成保持独立语义。Job 列表只为 `waiting_human` 项附加有界 `execution_state`（复用 `readCompletionExecutionState`，不授恢复权）；Web 将同 Job 的 human 节点与等待投影合并为一个人工待办，独立 unknown external effect 对账仍单独优先展示。
- **报告只读导出与 OpenUI 可选负载**：`GET /reports/{id}/openui` 与 `GET /reports/{id}/html` 复用 `tasks:read | findings:read` 权限与项目隔离，返回服务端已校验的 OpenUI Lang 源码或零外网 CDN 的单文件离线交互 HTML（实现见 [`routes.ts`](../../apps/scheduler/src/domains/report-convergence/routes.ts) 与 [`report-openui.ts`](../../apps/scheduler/src/report-openui.ts)）。`mark_job_done` 接受可选 `openui`（不合法时返回可修正 `RepairFeedback`，最终落盘仍由服务端复验并在失败时回退确定性模板），`request_human` 接受可选 `openui_form`（严格白名单组件与字段结构校验并拒绝明文凭据，不授予额外操作权限；契约见 [`openui-report.ts`](../../packages/shared-types/src/openui-report.ts) 与 [`openui-human-form.ts`](../../packages/shared-types/src/openui-human-form.ts)）。

### 完成恢复提案（#874）

`submit_hub_decision` 在既有 `complete` / `intents` / `payload_file` 外提供严格互斥的 `recovery` 分支（且与 `plan_basis` 互斥），字段仅定义于[共享 schema](../../packages/shared-types/src/completion-recovery.ts)。Scheduler 冻结的 `trigger.recovery_refs` 授予精确 target Job/Attempt、scope、快照、恢复 revision 与 evidence hash；普通 Hub、猜测 UUID 或只读图 metadata 不获此权。shared schema、宿主 handler 与最终语义事务三层复核同一契约及 token/lease/allowlist、原预算、授权与证据 CAS。

定向 Hub 初始输入由宿主渲染唯一、完整且匹配当前 project/Canvas 的冻结 grant（#1326，缺绑定或不匹配时不展示目标标识；该示例仅辅助构造提案，不授予权限）。隔离 PostgreSQL 回归将实际渲染 JSON 送入 Control HTTP 与语义摄入，覆盖无效/过期/跨 scope、证据变化与无持久回执绕行的拒绝及不变状态，并验证合法授权的精确账本对账、未知效果保留、幂等与无新执行（不等同于真实沙箱或模型试验）。

合法 action 为 `reconcile_effects` / `stop` / `release_stale`（后者在原 grant 下无目标效果退出），`reason` 不作证据；200 `persisted_deferred` 仅证明提案持久接纳，不代表对账执行、Job 成功或模型理解。稳定拒绝码 `recovery_not_authorized`、`recovery_paused`、`recovery_stale`、`recovery_inactive` 默认 fail closed；原 completion key 负回执不可变，活动原 Attempt 须在证据修复后用新 revision/key 重走完成门。详见 [ADR 0015](adr/0015-governed-completion-recovery.md) 与[专题](../REPAIR_FEEDBACK_DONE_REPAIR.md#completion-recovery-v1)。

### 完成的 commit 阶段与接受判定同源（#1457 / #1624）

`mark_job_done` 的接受判定、`done` 事件落地的 commit 门槛、画布收口门（[`close-gate.ts`](../../apps/scheduler/src/domains/hub-orchestration/close-gate.ts)）、Plan 协议与持久决策回执（`plan-receipt.ts` / `plan-protocol/*`）、跨画布恢复与完成恢复状态机（`recovery.ts`）、单 Job 执行态与恢复诊断面（`completion-state.ts` / `recovery-diagnostics.ts`）、画布知识收尾投影，以及平台排空与受控升级门禁（`GET /platform/claims` 的 `unknown_effect_attempts` / `drained`、[`platform-upgrade-schema-plan.ts`](../../apps/scheduler/src/platform-upgrade-schema-plan.ts) 的 `UNSETTLED_SOURCE_EFFECTS`、[`schema-rebuild.ts`](../../apps/scheduler/src/schema-rebuild.ts) 的 `waiting_human` v2 豁免与宿主排空复核 [`platform-upgrade.mjs`](../../deploy/platform-upgrade.mjs)）共享同一 `gatewayUsageAwaitingVerification` 谓词：当 `gateway_model_request` 满足 `settlement_json.result='unknown_effect'`、同作用域用量账本 `settlement_status='unknown'`、`source IN ('gateway_error','gateway_response','gateway_stream')` 且 token/`request_no`/workload 与效果资源身份一致时，属**用量待核实**而不阻塞业务完成、画布收口或平台排空/升级；不得按兄弟 Job 终态一刀切排除未知效果，其余 `status='unknown'`（含缺账本或跨作用域的孤立 `gateway_model_request` 与 `agent_run`）及全部 `effect_pending` 在平台排空与升级门禁继续阻塞。原效果与账本保持 `unknown`、`replay_policy='never'` 原样保留（含升级候选库重建），并在 `GET /jobs/{id}`（`effect_reconciliation`）、`GET /jobs/{id}/recovery-diagnostics`（`unresolved_effects` 与 `usage_awaiting_verification` 分列且不对待核实用量推荐 `settle_effect`）与 `GET /canvases/{id}/report/availability`（两组独立窗口查询输出 `blocking_effects` / `usage_awaiting_verification` 与对应 `*_truncated` 截断标记，阻塞原因显式区分为 `unsettled_effect` 而非 `findings_not_converged`）中作为独立只读清单呈现；人工回复唤醒 Hub 前执行纯证据自动对账（仅结算 provable 项，绝不触碰 `undecided`），未决阻塞项以确定性 `requires_admin_settlement` 反馈与对账状态告知调用方；前端（`JobDetailPanel` 与 `ReportPanel`）管理员单条见证表单初始不预选结论，仅由操作者按宿主证据主动选择并由服务端重验权限、非活跃状态与允许结论。

**准备阶段只调整展示，不放宽门禁（#2100）**。`GET /jobs/{id}` 的 `blocking_effects` 与恢复诊断的 `unresolved_effects`、分类计数和结清建议共用[展示谓词](../../apps/scheduler/src/domains/job-attempt/effect-status-predicates.ts)。`provisioning` 期间，当前活动且未取消的 Attempt 正常执行 `provision` 或 `shared_asset_deliver` 时，`effect_pending` 只保留在原始账本。运行租约在准备结束时签发，准备超时按 [Reaper 拷贝时钟](../../apps/scheduler/src/domains/job-lifecycle/provision-copy-clock.ts)判断。已过期的租约、故障、失联、终态残留或结果未知仍需对账。准备阶段的这两类操作仍阻塞排空与收口；运行态的在途豁免仍仅限 `agent_run`、`agent_resume`、`gateway_model_request`。

「只接受不落地」（回执 `persisted_deferred` 但无 `done` 事件）、「平台未决效果阻塞」（`rejected` 且为 `COMPLETION_EFFECT_UNKNOWN` / `REPAIR_USAGE_UNKNOWN` / `REPAIR_USAGE_PENDING` 或存在核验通过的 `completion_recovery`）、「业务/完成门拒绝」（其余 `rejected`）与「没有回执」须在诊断措辞与持久化记录中严格区分（#1498 / #1624 / #1749 / #1751）：「只接受不落地」仅表述「已接受完成回执，但未观察到 done 事件落地」并指向核对 commit 调用、`done` 事件与 Job 持久终态（不得断言 commit 未执行）；「平台未决效果阻塞」对外归因为 `PLATFORM_COMPLETION_BLOCKED`（透出脱敏的 `recovery_ref`、恢复状态、阻塞计数与 `effects[].effect_kind/status`），在满足画布绑定、冻结期限与活动 Attempt 守卫时通过不可变 `completion_recovery` `kind='handoff'` 宿主回执移交至受治理平台恢复等待态（不新增人工请求或人工待办，保持原 Attempt 为 `active` 供恢复泵唤醒并在到期/耗尽/显式停止时有界收口），绝不误报为 `AGENT_COMPLETION_UNOBSERVED` 或混入无关可选工具拒绝；业务拒绝与无回执场景将「完成回执/完成门拒绝」、「历史分析收口门阻塞（`analysis_gate_rejection`，独立保留早先的 `analysis_complete_gate` 白名单 `gate_blockers`，含 `unsettled_effect` 与 `plan_unknown_effect`）」与「最近一次核心工具 handler 拒绝（`last_host_rejection`，按真实发生顺序带 `sequence` 与 `observed_at` 记录，不再被更早的收口门拒绝覆盖，也不使用「结束前最后一次宿主拒绝」措辞）」严格分列，可选收尾/辅助工具拒绝（如 `submit_task_knowledge_suggestion` 的 `KNOWLEDGE_SCOPE_DENIED`）仅保存于独立辅助字段 `optional_tool_rejection`，不进入完成失败主因或完成拒绝消息。全部情形均保持脱敏白名单边界，禁止换幂等键重放未知效果或重置额度。

### 任务声明的前置条件反馈（#1245，2026-11-23）

普通任务可省略 `task_contract`，该契约仅在创建期由宿主冻结；`emit_fact` 的工具说明与拒绝反馈按前置条件分档：

| 情形 | 工具说明 | 拒绝码 | 反馈分类 | `next_action` |
| --- | --- | --- | --- | --- |
| 快照带冻结契约 | 相关交付/阴性结果走 `artifact.task_result` | 契约内校验失败 | `model_correctable` | 按 `expected` 修正 |
| 快照无冻结契约 | 明确不支持 `artifact.task_result`，改用普通 Fact 记录有界结果 | `task_result_contract_missing`（409） | `permanent_failure` | 停止提交 task_result，改用普通 Fact 并按完成协议收口 |
| 快照存在无效冻结契约 | 记录当前契约不可用的阻塞 | `task_result_contract_invalid`（409） | `permanent_failure` | 由创建方核对当前契约并创建有效新任务，保留本次事实与历史 |

`task_result_contract_missing` 不进入可修复集合，反馈不带 `expected`，也不建议换 payload 或换 `Idempotency-Key`。无契约 Job 声明被拒后仍可保存普通 Fact 并按原完成回执收口（目标评审保持 `not_assessed`）；合法契约声明继续绑定原始证据与摘要校验。端到端链路（创建、冻结、工具说明、Control HTTP、拒绝转换与事件入账）由 `task-result-review.integration.test.ts` 联合验证。

### Plan 协议、成果候选与目标评审

#### Plan v2 目标与路线 CAS（#775 / #1589）

- **创建、修改与自主默认目标**：`POST /projects/:id/tasks` 可带初始 `plan_objective`（`expected_revision` 为 `null` 或 `0`，可选 `require_operator_attestation` 默认 `true`），在 protocol/网络/compose 种子冻结后绑定最终输入 SHA 并与 Canvas/root 同事务持久化（`origin=user`，非法初始 revision 不留画布，见[用户目标与路线身份](../PLAN_GAP_PROJECTION.md#用户目标与路线身份)）。`PATCH /tasks/:canvasId`（Management `tasks:write`）在项目权限与 Canvas 行锁下校验 `plan_objective.expected_revision`，显式更新 goal、completion、`require_operator_attestation` 与有限 lifetime budget，也可接管 `origin=scheduler_default` 目标升级为 `origin=user`；不编辑活跃/历史快照、Attempt 或事件，模型不可调用。省略 `plan_objective` 时，Hub 可在多阶段任务中经 `graph_query(kind=plan_objective)` 读取内核按项目规则派生的默认目标（`origin=scheduler_default`、`require_operator_attestation=false`）并在 `submit_plan` 事务内原子落库。
- **路线提交、签收门分离与历史隔离**：Job-scoped `submit_plan` 严格要求 `{plan: PlanV2, revision: execution_route}`，`submit_plan_result` 仅收 v2；objective/revision、owner、route CAS、Plan SHA 与已派发 task 字节身份均须匹配，模型只可调整未派发路线且不能修改 goal/completion/budget 或重置 lifetime 计数。`require_operator_attestation=false` 且 DAG 完成后，Hub 可恢复普通 `submit_hub_decision` 响应 Verify 补证或提交 `complete`。

  v1 Plan/Result 只作历史读，普通 HubIntent 沿用原处理器，不生成 v1 `plan_protocol`。`hub_intent_adapter` 只作历史审计解析。接纳 receipt 查询仅恢复原响应而不证明执行或语义完成。机器字段见 [plan.ts](../../packages/shared-types/src/plan.ts)、[objective](../../apps/scheduler/src/domains/plan-protocol/objective.ts) 与[任务路由](../../apps/scheduler/src/domains/project-task/routes.ts)。

#### Plan 判据管理读取与人工绑定

Job 详情暴露 Plan 内容 SHA 与判据，Fact 详情暴露当前来源版本与有界绑定历史。Fact verification PATCH 可附 `plan_binding`，须满足 `verified` + `note` 与 `jobs:control`；`expected_binding_id` 与内容 SHA 冲突或不可用返 409，不改变 Agent 控制操作或派发契约。详见[Plan 专题](../PLAN_GAP_PROJECTION.md)与 OpenAPI。

#### Plan 决策元数据（#775 B 首片）

Control `graph_query` 支持分页只读 `plan_gap`，`submit_hub_decision` / `request_human` 可带严格版本化 `plan_basis`（OpenAPI schema 由 shared-types 派生，无新写入 API，见[Plan 协议范围](../PLAN_GAP_PROJECTION.md#b既有-intent-上的一次补证)）。带 `plan_basis` 的 `submit_hub_decision` / `request_human`（含 `payload_file`）返回 `persisted_deferred` 接纳回执，`GET receipt_key` 只读原响应，完全相同 POST 仅尝试恢复原活动 Attempt，改输入/操作返 409（见[持久化边界](../PLAN_BOUNDED_INTENT_DESIGN.md#持久化与原子性)）。

`graph_query(kind=plan_objective)` 为独立 Job-scoped 纯只读入口：初始 L0/overview 仅返有界 handle（含 `available`、`origin`、`require_operator_attestation` 或 `autonomous_allowed`），objective 查询独立于已接受 Plan 返回 `items[0]` 完整持久化 tuple 或无持久化目标时的内核确定性派生默认 tuple（损坏 `plan_objective` 与历史 v1 fail closed），不提供 selectors、cross-scope 或 wholeGraph；预算或 input hash 不满足时明确失败。

`graph_query(kind=delta, since_revision)`（#1580）为 Job-scoped 增量新息只读入口：在单个 `REPEATABLE READ READ ONLY` 事务快照内读取 `canvases.change_revision`、`canvas_changes`（含 `applyHumanDisposition` 写入的 `meta(kind="finding_disposition")` 处置变更及时间兜底）与同一快照的 `hub_decision_revision`，不再触发全量 `loadCanvas`；按 `revision` 原子递增顺序分页交付，返回 `delivered_revision` / `has_more` / `next_cursor` / `resync_required`，严格禁止在截断或响应超字节被拒时推进至 `upper_revision` 跳过未交付记录。未完整交付的增量页（`has_more=true` 或 `resync_required=true`）严禁返回 `hub_decision_revision` 且绝不回退到快照外二次读取，仅在读完末页（`has_more=false && resync_required=false`）时发放同快照 `hub_decision_revision` 供 Hub 提交决策。同时遵守 `GraphScope` 盲审隔离（`verify` scope 隐藏 maker 标题、摘要与严重度，所有 scope 排除内部 `job` 节点与敏感键）及字节预算；水位越界返回可修正 `graph_query_cursor_gap` 指引先经 `overview`/`index` 重同步。`overview` 与初始图快照附带 `canvas_revision` 供后续增量续读。

`graph_query` 的项目级 `findings` 和 `finding_detail` 与 `list_coverage_frontier` 共用 `isBlindCoverageScope`（#2055 / #2146）。作业类型为 `verify_finding` / `verify` / `review`、图作用域为 `verify`、角色为 `verify` / `review` 或冻结隔离模式为 `independent_review`，任一条件命中即拒绝项目级查询。

两种 Finding 查询在入口检查后，还从绑定当前画布的 `jobs` 行核对类型、冻结角色和隔离模式。快照无法解析、缺少判定信息或两处隔离模式冲突时，同样在读取项目数据前返回 `422 invalid_payload`（`path=scope`）。`repair.category=model_correctable` 与 `retryable=true` 允许在同一会话改参，不允许原样重试。`error`、`repair.next_action` 和 `note` 一致引导改用 `kind="findings"`、`scope="canvas"` 查询当前画布，或依据已授权材料继续独立复核。

`graph_query(kind=finding_detail, scope="project", finding_id)`（#2017）为 Job-scoped 单条跨画布 Finding 有界结构化详情只读入口：强制绑定当前 Job 所属 `project_id`（`.strict()` 拒绝外部 `project_id` / `canvas_id`），对齐 `task-compose` 字段白名单（优先读取经路径与 SHA-256 校验的最新成功报告 Markdown，失败回退 `findings.summary` 并按 `GRAPH_QUERY_LIMITS.findingDetailChars` 截断），剥离 7 类凭据键，不暴露 `raw_json`，不写入 `referable_ids`，计入既有次数与字节预算。

#### 成果候选入口（#767）

已提供 TaskContract 的 objective/targets/scope/evidence/acceptance 在创建与派发时检查基本完整性，不因 outcome 省略或 `task_defined` 绕过。`emit_finding` 的 `outcome_claim` 绑定整份冻结 `task_contract_sha256`、target、可选 baseline 与逐判据 Fact 引用；赏金 `rule_assessments` 仅为附加筛选。`objective`/`scope`/`evidence`/`exclusion:N` 必评，`acceptance:N` 至少一项 `matches` 表示贡献关联而非全任务完成；通过后仅记 `admitted_for_research` 与 `submission_eligibility: not_assessed`，无契约入口保持 `unassessed`。详见[通用标准与研究候选](../TASK_OUTCOME_ADMISSION.md)。

#### 目标结果与 Plan 显式关联（#767）

`emit_fact.artifact.task_result` 接收 `delivery` / `negative_result` / `blocked` / `not_executed`；`goal_review` 请求恰好选 `finding_id` 或 `fact_id`，均绑定 `candidate_artifact_id`。Plan verification PATCH 支持可选 `plan_binding.goal_review` 显式引用，不按索引映射，不替代 `verified` + `note`、`jobs:control` 或原绑定。详见[结果评审](../TASK_RESULT_REVIEW.md)、[Plan 关联](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

#### 程序规则附加评审（#767）

`goal_review` `criterion_ids` 支持 `program_rule:<ruleid>`，仅限 supplied bounty Finding 主体，禁止 `fact_id`。报告附加 `program_rule_review`（`status=not_assessed|partially_satisfied|rules_satisfied|blocked`），通用 criteria 不变，`exclusion satisfied` 表示未命中排除。

程序规则报告受[源码累计上限](../../apps/scheduler/src/task-program-rule-report.ts)约束 Finding×rule 判据：超限时全部 `program_rule_review` 置 `blocked`、`criteria` 为空、原因 `program_rule_projection_limit_exceeded`（可改读单 Finding 报告）；Plan `goal_review_options` 过滤程序规则 ID，不扩展通用 Plan 映射。详见[目标评审](../TASK_GOAL_REVIEW.md)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

## 稳定错误和 RepairFeedback

| 层 | 典型错误 | 调用方动作 |
| --- | --- | --- |
| 认证/作用域 | 未认证、项目越界、token 过期/撤销 | 停止调用并重走管理授权，不可用新输入绕过 scope |
| 操作/状态 | operation 不存在、不在 allowlist、Job 非运行态、状态冲突 | 读取当前 capability/Job 状态；权限与错误状态 fail closed |
| 请求体（#2075） | 操作 POST 返回 `413 CONTROL_BODY_TOO_LARGE`（`accepted: false`、`model_correctable`、`retryable: false`） | 不原样重试。缩短内联参数，或在操作支持时使用 `payload_file`、拆分事件。先前请求若效果未知，先对账；否则修正后用新的 `Idempotency-Key` 提交。 |
| 输入/引用 | 未知字段、坏 UUID、不可见节点/Finding、超字节/计数 | `model_correctable` 时按反馈重读有界状态并用新 key 修正 |
| 速率/瞬态 | 429、Provider/Handler 暂不可用、Gateway stream 截断 | 仅按反馈延迟与预算重试同语义，不重放未知效果 |
| 事务回滚（#2066） | Control API 返回 `503 DATABASE_CONFLICT_EXHAUSTED`（`transient_retryable`、`retryable: true`） | 本次事务已整体回滚，未产生外部副作用。稍后用原 `Idempotency-Key`、相同请求内容和提案版本重试。平台不缓存该错误，也不计入处理器连续失败次数。 |
| 外部效果 | effect 已发出但结果不明、清理回执缺失 | `unknown_external_effect`，保留 effect id 转对账或人工 |
| 永久失败 | 工具未准入、快照/权限不匹配、禁止的控制文件 | `permanent_failure`，停止自动重试并转失败/人工处理 |

- **请求体与事件分层限额（#2075，核对日期 2027-01-01）**：只有 `POST /control/v1/jobs/{jobId}/operations/{operationId}` 与 `deepsonar-ctl` 共用 [4 MiB 请求体上限](../../packages/shared-types/src/index.ts)。普通路由的默认上限仍为 1 MiB。请求体在限额内仍须通过操作校验。语义事件和 `payload_file` 各限 256 KiB；例如 `emit_fact` 通过字段校验后，语义载荷超限会收到 `422 invalid_payload` 和修正提示。CLI 对本地超限输入报 `payload_too_large`，不发请求。服务端在解析阶段拒绝超限请求，不调用操作处理器、不计入连续失败、不预留幂等键。返回的 `repair.expected` 标明字节上限，`note` 与 `repair.next_action` 一致。CLI 收到 413 时输出修正提示，退出码为 2。
- **规范包络**：规范要求 [`RepairFeedback`](../../packages/shared-types/src/repair-feedback.ts) 至少包含版本、`category`、`code`、`operation`、`path`、脱敏 `message`、`expected`、`observed_shape`（仅描述类型/长度/计数，不回显不可信正文、凭据、Provider 原文或堆栈）、`current_state_ref`、`accepted_effects`、`idempotency_key`、`proposal_revision`、`repair_attempt`、`remaining_budget` 与 `next_action`。
- **覆盖缺口与修复纪律**：当前仅部分 Control schema/语义校验路径构造完整 envelope，auth、allowlist、部分状态错误及 Hub/Verify/Completion Gate 尚未完全统一（登记于 [D-03 实现债务](12-risks-and-tech-debt.md#2-当前实现债务)，不反向缩小规范）。模型可修正错误须重读当前状态并换新 proposal revision 与 `Idempotency-Key`；瞬态错误遵守 retry delay；未知效果禁止自动重放。
- **本地缺 done 诊断（#951 / #1624）**：`executeReal` 运行结束后本地未观察到 done 时使用 `AGENT_COMPLETION_UNOBSERVED`，原 runner 或语义错误保留原分类。诊断写入现有 Job Evidence stream 并按项目/Job 权限读取，不新增公开 transcript 或恢复接口；原控制回执经 Job/Attempt/snapshot/receipt identity 校验后只投影元数据，结束前最近一次宿主控制面拒绝仅以脱敏操作名、错误码及白名单 `analysis_complete_gate` 阻塞键透传至用户可见消息，不透传自由文本；接纳或 done 事件不代表 Job 最终成功，读取不可用不代表零用量或可重放。终态 token 失效后由有权用户经 Job 详情/证据排查，见[完成失败诊断](../AGENT_REPAIR_LIFECYCLE.md#完成失败诊断候选951)。
- **领域反馈与幂等**：Knowledge/Skill runtime 拒绝保留领域分类与 `next_action`，生命周期失效与权限/撤销拒绝不得降级为可修正（见[知识拒绝反馈](../PROJECT_KNOWLEDGE.md#knowledgeskill-拒绝反馈903-切片)）。Control handler 返回稳定 code 与人类可读消息，不透传下游原文；限流与未建结果瞬态失败不缓存虚假成功，无跨重启通用 receipt 查询 API。
- **状态引用与完成门反馈**：`submit_hub_decision` 的可修正 `invalid_node_ref` 仅在 Canvas 存在且 token 允许 `graph_query` 时返回当前 Job principal 的 `current_state_ref`（GET 只读 schema，需按 `next_action` POST 有界查询，不授新权限或图版本锁，见 [C0 边界](../REPAIR_FEEDBACK_DONE_REPAIR.md)）。`graph_query` 返回决策态版本 `hub_decision_revision`（`hrev:<16-hex>`），排除进度、坐标和当前任务自写。其他任务、无归属记录、人工消息到达及后续验证、处置和撤销仍影响版本，见 [`decision-revision.ts`](../../apps/scheduler/src/domains/hub-orchestration/decision-revision.ts)。
- **决策版本冲突（#1543、#2197）**：携带 `expected_revision` 时，`submit_hub_decision` 预检与 `mark_job_done` 接收前均检查版本。冲突返回 `hub_decision_revision_conflict`、`model_correctable` 和 `current_revision`。完成提案被拒绝后，仅对应的旧决策失效，历史回执不可恢复该决策。授权允许时按 `current_state_ref` 调用 `graph_query`，重新评估并携带新版本重提决策，再按反馈递增完成提案版本。每份新提案使用新的幂等键。退出后仍可能发生[最终事务冲突](06-runtime-view.md#非正常路径)。Hub `complete` 被完成门拒绝时保 `invalid_payload` / `complete` 路径并通过 `repair.expected` 返回有界缺失项（含 `active_work`、`active_attempt`、`unsettled_effect`、`no_role_work`、Finding 收敛与未闭环验证轮次计数，不含自由文本或内部错误，见 [C1 边界](../REPAIR_FEEDBACK_DONE_REPAIR.md) 与 [`close-gate.ts`](../../apps/scheduler/src/domains/hub-orchestration/close-gate.ts)）。

## Gateway、流和导入接口

### Model Gateway

`GET /jobs/{id}/gateway-upstream-errors` 的 `gateway_upstream_queue_reported` 和 Job 详情 `gateway_stream_diagnostic.category` 的 `upstream_queue_reported` 仅表示上游提示排队。详情关联当前 Attempt 末次主请求，后续观察记忆请求不覆盖主会话观测。身份不明或审计不唯一时保留未知。HTTP 状态以网关实际收到的为准。匹配、脱敏与未确认处理见[网关诊断](../MODEL_GATEWAY_TRANSPARENCY.md#上游-4xx5xx-的平台稳定码审计)。

Provider 选择、凭据、网络、模型与用量归 Scheduler 所有。Gateway 上游请求/响应体不落库（usage 计数除外），Job 执行流由 Evidence writer 归档并对已登记运行时 secret 脱敏，Provider 错误不构成 Agent 可伪造语义事件。实现见 [`gateway.ts`](../../apps/scheduler/src/gateway.ts) 与 [`evidence.ts`](../../apps/scheduler/src/evidence.ts)。

- **透明数据面（#923）**：Model Gateway 转发原始方法、相对路径/query、未知端到端头与原始 body，保留上游状态、错误、头与 SSE，不隐式重试或重定向；Host、认证与必要逐跳/framing 在内核边界处理。预算准入可返 `GATEWAY_OUTPUT_BUDGET_REQUIRED` 要求显式提供受预算约束的输出参数；流缓冲、HEAD/OPTIONS、编码与升级限制见[透明传输契约](../MODEL_GATEWAY_TRANSPARENCY.md)。
- **逐跳代理与观测（#1097 / #1262）**：[managed proxy 逐跳隔离](../MODEL_GATEWAY_TRANSPARENCY.md#managed-proxy-的逐跳连接策略1097)消费 `Connection` 动态字段并按各跳生成连接寿命与 framing，保持业务内容、认证/控制字段与流式边界。代理与 Scheduler 分别记录[访问日志与 `deepsonar_gateway_settlement_total`](../MODEL_GATEWAY_TRANSPARENCY.md#managed-proxy-的访问日志1262)（代理记方法/路径模板/结果分类，Scheduler 记 `result` 与 `not_found` 的 job/活动 Attempt/workload，两层不做同请求关联）。
- **模型预算快照与发现（#958）**：不新增管理/Control 路由或 Role/Job 输出配置字段（`maxTokens` 由 Pi 选定模型原生配置提供）。发现目录补充逐字段来源/有效性，Job 快照冻结 `model_budget` 的 configured/declared/effective/source；发现不扩大配置名单，实际 CLI 限制仅作诊断，历史快照不回写。详见[预算与恢复契约](../PI_MODEL_BUDGET_RECOVERY.md)。
- **控制头与 scoped 结算查询（#1230 / #1260）**：
  - `x-deepsonar-request-id` 与 `x-deepsonar-retry-of` 由内核消费，后者仅在原 scoped no-start 证明、最新 live owner、冻结跨代际恢复许可与原累计预算全通过时准入新关联 main 调用，不授予重放（见[同 Job 模型恢复](../MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9)）。
  - `GET /gateway/_settlement/:id` 为当前 Job/token/workload 范围内不可缓存的只读结算查询（按同 Job、原 token、请求 ID、workload 与 `gateway_model_request` effect 唯一定位，原 Attempt 终态或有后续活动 Attempt 时仍可读），返回 `settled`、`not_started`、`policy_rejected`、`pending`、`unknown` 或 `not_found`（多条匹配返 `unknown`）。仅当前活动 Attempt 自身零用量错误结算回答 `not_started`，历史同类答 `settled`；配额或已回滚 DB admission 拒绝的 `not_started` 须来自同 scope `events.control_receipt`（`operation=gateway_admission`、`authority=kernel`），无持久回执为 `unknown` 且同 UUID 禁止重发。
  - `GET /gateway/_allowance` 接受当前有效 main 或 `observational_memory` token 与活动 Attempt，返回 `{ remaining_tokens: null | number, policy_required: boolean }`（禁缓存）。查询无锁只读（不取 Job/Attempt/`job_tokens` 行锁，仅投影 provider binding 与预算快照键），不预留也不加请求计数，最终出站仍须 Gateway 锁内重新准入；main 取 Job 总量或 OM main-workload 额度与修正链余额的交集，后台保持自身额度，pending/unknown 拒绝。主执行由沙箱请求生成适配器处理输出参数，OM 由受审 wrapper 处理。
- **跨 token 请求额度（#923 / #1618）**：请求次数额度在 Job 锁内跨 token/Attempt 累计，撤销/过期 token 仍参与用量与有限上限求交，普通 main 与 OM 均不能经恢复、换 token 或 0/未配置重置额度。真实 Job 在 Dispatcher 执行前首个检查点（任何 provision/runtime IO 之前，以及自动 provision 重试、启动 `reconcileProvisioning` 重排前和首次 mint 前）以内核 `control_receipt/gateway_request_budget` 幂等冻结全量 workload 策略（后续只可收紧），确保 provision 前置失败/重试不会在后继 Attempt 误触发 `GATEWAY_REQUEST_BUDGET_HISTORY_MISSING`，同时保留「无回执且多 Attempt」的 fail-closed 拒绝；缺失或损坏策略拒绝，`_allowance` 耗尽返 `JOB_REQUEST_EXHAUSTED`；策略无效或历史缺失拒绝落 `policy_rejected` settlement 回执，OM 据此判不可重试策略硬失败（见[预算与 OM 迁移](../MODEL_GATEWAY_TRANSPARENCY.md#预算与-om-迁移)）。
- **缺损快照恢复诊断（#943）**：缺损 runtime knobs 的普通 resume 拒绝保留 `GATEWAY_REQUEST_BUDGET_INVALID` / `missing_fields`，仅只读核验满足显式重跑条件时返 `next_action=rerun-current`（否则 `inspect-job-recovery`）；显式补冻缺可信策略或执行前证明返 `GATEWAY_REQUEST_BUDGET_HISTORY_MISSING`，交集耗尽沿用 `REPAIR_REQUESTS_EXHAUSTED`（见[可信显式恢复](../AGENT_REPAIR_LIFECYCLE.md#缺损快照的可信显式恢复943)）。
- **OM 配额异常与 waiting_human 交接边界（#903 / #1012）**：Hub Intent 冻结 OM 配额遇已知宿主配置错误返 `pi_om_configuration_invalid`（`retryable=false`、`permanent_failure`，`expected` 标明 `platform_administrator` owner）。当前 `execution_state` 与历史回执分离、恢复代际及 HTTP 分类见[生命周期契约](../AGENT_REPAIR_LIFECYCLE.md)。`POST /canvases/:id/messages` 的 waiting_human 回复与 ignore 入口统一先验原冻结请求策略与共享安全门（#1012）：仅存在修正根时建 `resume-frozen` 代际并原子撤销旧 grants 与入队，额度、期限、暂停与未结清效果拒绝返 409 error_code 并全事务回滚，202/200 仅表消息接受或忽略/入队，不代表新 Attempt 已执行或完成。

#### 修正模型请求额度（#776）

Gateway 在 Job 锁内按首个完成拒绝回执识别修正请求，并复用 Attempt effect 与 usage ledger 累计：`REPAIR_USAGE_PENDING`、`REPAIR_USAGE_UNKNOWN`、`REPAIR_TOKEN_LIMIT_UNCONFIGURED`、`REPAIR_TOKEN_EXHAUSTED` 均返回 409 与有界预算投影，不转发模型请求。

按 [ADR 0027 口径 A](adr/0027-repair-usage-unknown-reconciliation.md)（#1475），仅待核实未知用量在具备冻结可信上界时扣减 `reserved_tokens` 并返回 `remaining_tokens`（扣满报 `REPAIR_TOKEN_EXHAUSTED`），无上界或非待核实未知的 `remaining_tokens` 为 `null`（报 `REPAIR_USAGE_UNKNOWN`）；显式 `0` 无限预算允许新请求，但原未知请求不可重放且状态维持 `unknown`。详见[独立修正 token 用量与额度](../REPAIR_FEEDBACK_DONE_REPAIR.md#独立修正-token-用量与额度)。

### 过程流

WS 使用一次性 ticket、项目/Job scope 与本地 Evidence catch-up。`stream-bus` 仅作实时投递，本地副本不可见时返回 `visibility=unavailable`，不得从另一副本补造原始流。运行时在 `mapCliEvent` 按 `callId` 对 `tool.call.started` 去重（防止 Pi `toolcall_end`+`tool_execution_start` 或 DSH `assistant/message`+`tool/call` 发出双开始帧），执行器同步落盘并有界转发 `tool.call.progress` 与成功注入后的 `message.user`（人工消息 / 跨 Agent 广播）；过程流仅用于类 Pi 客户端对话展示，不替代 `human_messages` 投递/确认账本或语义 `events`，且在 Job 终态后对未闭合工具项诚实标注「未收到结束回执」或「待加载后续页」。终端 WS 另有更严格的 control/admin scope、lease、帧大小与空闲限制。

### 导入/导出与修复基线

transfer 域校验格式、hash、版本/计数、项目 scope、路径与 provenance。导入可保留历史 Job 终态、旧 Attempt/effect 与 provenance，但不能恢复历史 token、沙箱或 secret，也不直接授权新 active execution；重跑须按当前 admission 与 snapshot 重新治理，导入与导出均写审计。

`POST /platform/exports` 在入队前[校验模块](../../apps/scheduler/src/transfer/export-request.ts)。`custom` 必须至少选一个有效模块；默认的 `platform_full` 允许附带列表，但不按列表缩小范围。两种预设遇到未知模块都返回 400 `UNKNOWN_EXPORT_MODULES`，用 `rejected` 列出拒绝项，不创建导出任务。`credentials.mode=excluded` 排除凭据元数据。平台按白名单顺序去重，将同一份模块清单写入任务和审计。[后台打包](../../apps/scheduler/src/transfer/platform.ts)只使用已记录的清单，空列表或非法模块会使任务失败，不重新展开预设。

仅 `pending` 可认领导出。收集完再切换到 `packaging`。取消先完成时，即使文件已写完也不发布。导入预览和应用只能从 `uploaded`、`preview_ready` 或 `failed` 认领。项目导入成功后再次应用只读已有回执，平台导入拒绝重复应用。`POST /imports/:id/cancel` 也可取消 `applying`：取消先提交则业务写入回滚，应用先提交则取消返回 409。

[迁移租约](../../apps/scheduler/src/transfer/lease.ts)以 `attempts` 区分认领批次。执行者定期续租，推进或写回结果时须仍持有本次有效租约。导入的业务写入与成功回执在同一事务提交。[后台任务](../../apps/scheduler/src/transfer/worker.ts)独立执行导出和租约回收，慢导出不阻塞下一轮回收。租约过期或缺失的 `collecting`、`packaging`、`validating`、`applying` 记录会被标为 `failed`（`LEASE_EXPIRED`），不自动重放。失败状态写回出错时记录告警，保留原始导入错误，由后续回收处理。

[导出文件](../../apps/scheduler/src/transfer/export.ts)写盘中断时清理残片。发布回执写入报错时，按导出 ID 和认领批次复查，只在确认未成功发布时删除文件。若复查也失败，保留文件并记录告警。见[并发和故障注入测试](../../apps/scheduler/src/transfer/lease.integration.test.ts)。

项目 `POST /projects/:id/exports/preview` 和 `POST /projects/:id/exports` 使用同一请求。`include_blobs` 默认为假。`tasks` v3 迁移消息、成功任务报告和固定引用，选中 `findings` 还迁移成功的单项报告。预览的 `asset_history` 分列记录、未记录引用的报告、引用数、原件数和字节数，选项中没有任务时为空。列表和详情用实际导出结果及 `download_allowed` 描述当前可下载范围。

携带原件仅适用于任务记录，下载前重新核对权限和包摘要。导入预检与应用都校验包内声明。任务记录只能导入新项目。`asset_history.mode` 为 `references_only` 或 `with_originals`，承诺原件却缺件时报错。授权与复查规则见[迁移专题](../SHARED_ASSET_BLOB_STORE.md#跨实例带走引用或原件)。

[#776 A 基线](../REPAIR_FEEDBACK_BASELINE.md)冻结当前字段完整性与 operation/error/effect 恢复矩阵（进程内幂等缓存与广告预算不构成持久修正链）；[#776 B](../REPAIR_FEEDBACK_DONE_REPAIR.md) 为 `mark_job_done` 增加必填 proposal revision header、原 key 只读回执查询与持久拒绝计数（`accepted` / `persisted_deferred` 不是终态或效果结算）。

### Canvas 只读工作区快照接口（#1512 首切片 / #2016 项目级汇总）

- **管理 API**（`/projects/:id/workspace-snapshots` 与 `/projects/:id/canvases/:canvasId/workspace-snapshots`、`/:snapshotId`、`/:snapshotId/archive`、`/:snapshotId/revoke`）：
  - `GET /projects/{id}/workspace-snapshots`（`assets:read` 与同项目 `projectScopeAllows` 校验，#2016）跨项目内画布分页读取工作区快照清单（支持 `kind` / `status` / `canvas_id` / `limit` / `offset`），返回 `canvas_title`、`active_ref_count`、`total_ref_count`、`total` 与 `has_more` 并剥离 `blob_uri`；跨项目返回 `403`，项目不存在返回 `404`。Web「项目数据」页（`?view=assets|snapshots|coverage`）按单视图独立判权：「复用工件」与「工作区快照」需要 `assets:read`（归档/撤销另需 `assets:write` 且非 `viewer`），「项目覆盖面」需要 `tasks:read`；任一视图无权不阻塞其他有权限视图切换。
  - Canvas 级清单（支持 `kind`、`include_inactive` 并返回 `active_ref_count`/`total_ref_count`）、详情与归档下载共用 `authorizeCanvasWorkspaceSnapshotAccess`（强制 `project_id` + `canvas_id` 同源，`assets:read`/`assets:write` scope）；撤销立即阻止新冻结、provision 挂载与正文下载，响应如实标注 `existing_running_jobs_not_recalled=true`；单独归档快照时，存在活跃 Job/Attempt 引用则返回 `409 workspace_snapshot_active_refs`。发布时，画布字节配额与同类版本数只计 `active`；归档或撤销后立即释放额度，版本号继续递增。同摘要内容的删除结果未核清时返回 `503 workspace_snapshot_blob_gc_pending`，不复用或写入对象。Control API 的 `publish_workspace_snapshot` 同样返回 `503`，分类为 `transient_retryable`，保留原目录并使用相同幂等键稍后重试。
- **Control API**：`list_workspace_snapshots`（只读，[`ListWorkspaceSnapshotsPayload`](../../packages/shared-types/src/workspace-snapshots.ts)）按当前 Job 冻结画布分页返回活跃工作区快照元数据（含 `snapshot_id`、`kind`、`snapshot_version`、`content_sha256`、`mount_path`、`origin`、文件数与字节数，禁止传 `canvas_id`/`project_id`，绝不暴露 `blob_uri`），并自动按 `assertWorkspaceSnapshotAllowedForRole` 过滤独立复核角色（`review`/`verify`/`system`）不可见的 `analysis_context` 与 `agent` 来源 `build_and_index_cache`；`publish_workspace_snapshot` 支持 `source_baseline`、`build_and_index_cache`、`analysis_context` 三类提案（可选 `toolchain_digest`/`tool_version`），由宿主扫描并打包为确定性 `tar.gz`；命中路径穿越、`symlink`/`hardlink`、凭据文件/内嵌 token 或配额/版本数超限时返回脱敏可修正 `RepairFeedback`，零写入落盘。Hub Intent 通过 `workspace_snapshot_ids` / `workspace_snapshot_id`（及可选 `expected_workspace_snapshot_sha256`）显式冻结精确版本（同类最多 1 个，不自动选最新）；`review`/`verify` 禁止挂载 `analysis_context` 与 `agent` 产出的 `build_and_index_cache`。详见 [SHARED_ASSET_BLOB_STORE.md](../SHARED_ASSET_BLOB_STORE.md#canvas-级只读工作区快照1512)。

### 覆盖前沿与暴露面树只读接口（#1579 / #1698 / #1864）

- **管理只读 API**：
  - `GET /canvases/{id}/coverage`（`tasks:read` 与同项目 `projectScopeAllows` 校验）按 `status` / `surface_kind` 与 `limit` / `offset` 分页读取 `canvas_coverage_items` 及全画布五态计数汇总（含 `summary`、`filtered_total` 与当前页 `items`）。
  - `GET /projects/{id}/coverage`（`tasks:read` 与同项目 `projectScopeAllows` 校验，#1864）跨项目内画布只读汇总 `canvas_coverage_items` 与去重提示（`dedupe_hints`），支持 `status` / `surface_kind` / `canvas_id` / `exclude_canvas_id` / `q` / `limit`（上限见 [`COVERAGE_PROJECT_LIST_MAX_LIMIT`](../../packages/shared-types/src/coverage.ts)）/ `offset`；跨项目令牌返回 `403 PROJECT_MISMATCH`，项目不存在返回 `404 PROJECT_NOT_FOUND`；仅面向管理端读范围，不向独立盲审 Job 开放。撤权或 401/403 后前端不得保留已加载汇总或泄露未授权对象存在性。
  - `GET /canvases/{id}/surface-traffic`（`tasks:read` 与同项目校验，#1698）仅读取本画布同项目未软删除的 `traffic_class=target` 记录，仅消费具备显式公开依据的可信路由模板（普通 `canvas_coverage_items` 不赋予公开模板语义；缺少显式公开模板来源时仅返回粗粒度 `unmatched_observations` / `unmatched_summary` 合计）；HTTP 方法按固定标准枚举输出，未知方法一律合并为 `OTHER`；绝不展开未确认路径为叶节点、筛选值或分组键，绝不回写 `canvas_coverage_items` 或泄露原始 query/Header/Cookie/Token/正文。
- **Control API**：`list_coverage_frontier`（只读，支持默认 `canvas` 作用域与非盲审 `scope: "project"` 项目级只读去重提示；当 `isBlindCoverageScope` 命中独立盲审作用域——`jobType` 为 `verify_finding`/`verify`/`review`、`graphScope` 为 `verify`、`roleName` 为 `verify`/`review` 或 `isolationMode` 为 `independent_review`——直接拒绝 `scope: "project"` 并返回 `422 OPERATION_REJECTED` / `invalid_payload`，不泄露跨画布信息或对象存在性）与 `upsert_coverage_items`（仅限当前绑定 Canvas，事务内行锁迁移、跨画布 `evidence_fact_id` 校验并写 `coverage` 语义事件；均禁止携带 `canvas_id` / `project_id`，`verify`/`report` 系统角色不含写入权限）；`emit_fact` 支持可选严格字段 `preconditions`（身份、角色、环境、请求上下文、阻塞原因、未测维度），非法/空对象返回可修正 `RepairFeedback`，并在 Artifact 与图投影透传。
- **Plan v2 与完成门**：`CompletionPolicy.convergence_mode` 支持 `reachability`（默认）与 `coverage`（随用户 CAS 锁定）；`coverage` 模式下未清零且预算未耗尽时，Hub `complete` 返回 `coverage_frontier_incomplete` 与固定结构五态汇总（不泄露自由文本，不绕过 `goal_review` 与 `Verify`）。暴露面树视图（前端「研究地图」页签内 `?map=surface`）严格保持只读分层，细粒度权限分裂（仅有 `tasks:read` 无 `findings:read`）时隐藏 Finding 节点与数量，遇撤权或 401/403 立即清空已加载数据并丢弃晚到响应。

### 项目目标驱动与只读交付摘要接口（ADR-0034 / #1689 Phase 2）

- **项目目标驱动管理 API（单项目隔离）**：
  - `GET /projects/{id}/goal-autopilot`（`tasks:read`）：返回当前目标轮次、10 态槽位统计（`waiting_human` 与无开放 `human_requests` 的单任务恢复等待均不占并发槽位；仅真实开放 `human_requests` 进入 `waiting_human_tasks`）、在途 `goal_dispatcher` 运行态与最新进度事件（`in_flight_decision_job`）、最近调度运行摘要（`latest_decision_job`）、平台阻塞摘要、带真实任务标题与 Job 执行结果的调度决策流水、本轮人工补充回复（`messages`）及往期目标轮次；当调用方另具备 `findings:read` 时额外返回多维 `findings_summary`（含 `active_confirmed_distinct_clusters`、`archived_confirmed_distinct_clusters`、`active_confirmed_by_severity` 与 `current_round`）及 `recent_confirmed_findings`（含 `disposition`、`in_current_round`；缺失时为 `null` / `[]`）。查询先读取快照再将 `currentRound` 传入发现摘要以保证轮次口径严格一致。
  - `PUT /projects/{id}/goal-autopilot/goal`（`tasks:write`）：首次设定目标默认开启自动推进与默认并发任务上限（常量见 [`project-goal-autopilot.ts`](../../packages/shared-types/src/project-goal-autopilot.ts)）；修改当前轮次目标递增 `revision`、刷新状态指纹、保留在途任务且不覆写未修改的并发任务上限（`max_concurrent_tasks`，与 `maxConcurrentJobs` 解耦，#1970）。调用方不具备 `tasks:read` 时仅返回最小回执（`view_omitted: true`），不返回消息、目标正文、历史轮次、决策或槽位视图。
  - `POST /projects/{id}/goal-autopilot/rounds`（`tasks:write`）：开启第 `N+1` 轮目标，将上一轮保留为只读历史并默认开启新一轮推进；调用方不具备 `tasks:read` 时仅返回最小回执（`view_omitted: true`）。
  - `PATCH /projects/{id}/goal-autopilot/state`（`tasks:write`）：执行 `pause`、`resume` 或 `recheck`，不影响已在途任务；当 `goal_dispatcher` 在同一 `(goal_round_id, goal_revision)` 下因同一不可自动恢复错误连续失败达到阈值（常量见 [`GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD`](../../apps/scheduler/src/domains/project-goal-autopilot/circuit-breaker.ts)）时，内核在终态落库与评估门禁两层确定性触发同错连续熔断并自动暂停本轮 autopilot（写入清晰可行动的 `sleep_reason_detail` 禁止无限空转），人工执行 `resume` / `recheck` 或修订目标递增 `revision` 后写入 `circuit_breaker_reset` 边界重置连续计数；调用方不具备 `tasks:read` 时仅返回最小回执（`view_omitted: true`）。
  - `POST /projects/{id}/goal-autopilot/messages`（`tasks:write`）：向当前项目目标轮次追加人工补充回复或指引（支持可选 `message_id` 幂等重放与 `goal_round_id` 轮次防错校验，不改写原目标文本，不引入 `request_human` 检查点）；自动推进处于开启态时清空旧休眠状态与指纹、重置无进展计数并经 `human_replied`（绕过冷却）立即唤醒新 `goal_dispatcher` 携带最新只读项目摘要与 `goal_messages` 评估；暂停态下仅持久保存回复并清除休眠指纹，不擅自解除人工暂停。调用方不具备 `tasks:read` 时仅返回最小回执（`view_omitted: true`，含 `message_id`/`created`/`woke`），不回传消息正文、发送者或历史记录。审计日志不记录消息正文。
- **受治理 Control API（仅 `goal_dispatcher` 系统角色）**：
  - `propose_next_tasks`：按 `allowed_dispatch_count` 提案下一批互不重复的独立任务；可选 `kind`（`standard` 默认 | `compose`）与 `seed_finding_ids`（`compose` 必填 2..8 条去重 UUID，`standard` 禁止携带，#2017）。`goal_dispatcher` 摘要通过 `composable_primitive_groups` 提供按去重簇归并的低于 `minVerifySeverity` 原语组（剔除 `refuted` / `false_positive` / `rejected_fp` 与 `duplicate` 副本），派发 `compose` 时执行 3 道反空转护栏（单次最多 1 个 `compose`、同组件或相邻攻击面 ≥ 2 个不同去重簇、种子指纹活跃/冷却防重）并通过 `allowComposeSeeds: true` 复用 `task-compose` 冻结逻辑，违规返回可修正 `RepairFeedback`；`supersede_blocked_task` 不直接创建 `compose`。schema 与工具描述显式披露 `allow_egress` / `task_contract` / `environment` / `shared_asset_inputs` 的默认继承、创建期冻结与误配危害（#1972），摘要透传 `project_runtime_policy` 与可用镜像出网依赖；项目 `allow_egress=false` 时拒绝显式请求 `allow_egress=true`；在事务外完成 `taskContractPreflight`，在 `project_goal_rounds` 行锁事务内复核轮次活跃态、自动推进开关、目标修订号 `revision` 与实时空闲槽位，随后在 `SAVEPOINT` 内原子创建画布（`trigger_source='goal_autodispatch'`）、入口 `hub_reason` Job 与决策记录；旧修订或暂停后的迟到提案新增 `0` 个画布。
  - `supersede_blocked_task`（#1972、#2040）：仅 `goal_dispatcher` 可提案。按画布取消锁序（`DISPATCH_CLAIM_ADVISORY_KEY` → `canvases FOR UPDATE`）复核[授权和成果保护条件](../DELIVERY_AUTOMATION.md#2-受治理控制面与单事务原子建单)。跨轮次、非开放授权阻塞、人工回复、已确认发现分别返回 `supersede_round_mismatch`、`supersede_platform_blocker_required`、`supersede_human_reply`、`supersede_confirmed_finding`。无自愈资格或未修正实际冲突时返回 `supersede_not_eligible` 或 `supersede_conflict_unresolved`。按 `RepairFeedback` 使用新幂等键重提或停止替换。成功时，`JobLifecycle.cancelJobsOnCanvas`、归档重建、`reason_code='superseded_blocked_task'` 决策及 `audit_logs` 的 `goal_autopilot.supersede_blocked_task` 同事务提交。审计记录调度作业、轮次、原请求、新旧画布与作业、配置修正和判定依据。
  - `enter_idle_sleep`：记录 `goal_achieved`、`waiting_human` 或 `insufficient_inputs` 休眠与状态指纹；旧修订或暂停后的迟到休眠不得覆写当前目标状态。`reason_code="goal_achieved"` 必填结构化 `achievement_basis`（`finding_threshold` 或 `deliverable_completed`），`waiting_human` / `insufficient_inputs` 禁止携带；服务端在行锁事务内重新执行实时 SQL 交叉核验，`finding_threshold` 核对 `(scope, severities, include_archived)` 真实簇数，`deliverable_completed` 核验画布归属与完成态并在 `round_number > 1` 且本轮零派发时要求至少 1 项在本轮开启后完成，不通过则返回可修正 `RepairFeedback`（`ControlInputError`）阻止误标达成（#2004）。
- **只读交付摘要与权限隔离（#1689 Phase 2）**：
  - `GET /projects/{id}/delivery-summary` 与 `GET /delivery-summary`（`tasks:read`）严格零写操作、无跨身份共享缓存，并经 `projectScopeHook` 与 `resolveActorProjectId` 强制项目边界：单项目 `api_token` 请求 `/delivery-summary` 仅返回所属项目，跨项目请求返回 `403 PROJECT_MISMATCH`，吊销凭据返回 `401`。
  - 响应将 `baseline_status`（`matched` / `version_mismatch` / `object_mismatch` / `unverified_missing_version` / `unverified_missing_baseline`）与 `delivery_verdict`（`accepted` / `insufficient_evidence` / `not_satisfied` / `needs_human` / `in_progress`）正交返回，并聚合 `shared_blockers`（显式区分 `platform_status=active|recovered` 与各任务的 `still_blocked_tasks` / `resumed_tasks`）。详见[项目目标驱动与只读交付摘要专题](../DELIVERY_AUTOMATION.md)。

### 流量审计异步分面、流式下载与两级保留天数接口

- **异步分面与快路径查询**：`GET /traffic-audit`、`GET /projects/{id}/traffic` 与 `GET /canvases/{id}/traffic` 支持 `include_facets=false` 与 `include_total=false` 以跳过分面与全量计数，对应的分面、会话与总条数由 `GET /traffic-audit/facets`、`GET /projects/{id}/traffic/facets` 与 `GET /canvases/{id}/traffic/facets`（均要求 `tasks:read` 与同项目范围校验）独立异步返回。
- **大流量外置正文与流式下载**：内部回传面增加 `POST /internal/traffic-audit/v1/attempts/:attemptId/blobs`（独立 per-Attempt `ingestToken` 鉴权，不进管理面 OpenAPI），用于 O(1) 内存流式接收大流量正文；管理面 `GET /traffic-audit/{id}/raw` 对外置正文返回有界前段预览，`GET /traffic-audit/{id}/download?part=envelope|request|response`（`tasks:read` 与同项目边界）流式输出完整字节。
- **回传丢弃计数（#2082）**：内部 `/ingest` 成功回执的 `skipped` 是该批未通过校验的条数。侧车按本批条数扣除跳过数，下一轮提交累计 `dropped_total` 和 `shipper_dropped` 告警。空队列也要提交，调度器按同一运行尝试的累计值去重。外置文件失败只保留状态码和格式安全的错误码。
- **两级保留天数配置**：`PATCH /global-settings` 的 `rules.traffic_audit_retention_days` 配置全局默认保留天数（整数 `1–3650` 或 `null` 恢复默认，项目设置拒绝）；`PATCH /projects/{id}/traffic-audit-policy` 的 `retention_days` 支持整数单独覆盖或传 `null` 恢复继承全局默认，变更仅影响新采集记录。详见[审计范围与留存专题](../AUDIT_EVIDENCE_RETENTION.md#5-网络流量审计1484)。

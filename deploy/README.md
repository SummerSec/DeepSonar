# deploy/

生产与本地一键部署编排（Docker Compose + 脚本）。

## 平台矩阵

控制面镜像（`scheduler` / `web` / `image-admission`）与再发布依赖（`assets-helper` / `silo`）随 Release 发布 `linux/amd64` + `linux/arm64` 多架构 index；运行时镜像此前已多架构。详见 [`docs/ONE_CLICK_DEPLOYMENT.md`](../docs/ONE_CLICK_DEPLOYMENT.md) §3.1 与 [`docs/RELEASE_RUNTIME_IMAGES.md`](../docs/RELEASE_RUNTIME_IMAGES.md)。

## 平台镜像引用（#740）

`docker-compose.prod.yml` 与 `docker-compose.opensandbox.host.yml` 的平台镜像只接受完整不可变 digest 引用，
`/health.version` 只认显式 `DEEPSONAR_VERSION`；`DEEPSONAR_IMAGE_TAG` 已删除：

```dotenv
DEEPSONAR_VERSION=<release-version-without-v>
DEEPSONAR_SCHEDULER_IMAGE=<registry>/deepsonar-scheduler@sha256:<digest>
DEEPSONAR_WEB_IMAGE=<registry>/deepsonar-web@sha256:<digest>
DEEPSONAR_IMAGE_ADMISSION_IMAGE=<registry>/deepsonar-image-admission@sha256:<digest>
```

四行在 Release 构建并发布完成后，由 `release-writeback` 事后回写到默认分支 `.env.example`；按工作流维护约定，发布后不重打既有 `vX.Y.Z` tag、回写只进默认分支，因此 **tag 快照里的 `.env.example` 与 bundled 清单可能滞后于对应 Release**（如已核对 `v0.8.5` tag 内两者均为 `0.8.4`）。首次安装或查询某指定版本的平台不可变镜像引用时，必须在启动前以目标版本官方 GitHub Release 附件 `runtime-image-registry.json`（`platform.images.*.registry_refs`）确认四项并核对有效配置，不要直接采用 tag 快照中的 `.env.example`。`deploy.sh` / `deploy.ps1`（共享校验见 `platform-images.sh` 与
`Assert-PlatformImageContract`）仅检查旧变量、不可变 digest 语法、仓库名、重复/非规范平台变量与版本格式，**不会将四项绑定核对到目标 Release**——首次运行若直接复制滞后的 `.env.example`，格式合法的旧 pin 会通过校验并静默安装旧版；校验失败时脚本打印的参考四行同样来自本地 `.env.example`，切勿照抄其中的旧值。
脚本不自动补写、不回退 tag。`worker-join` 不运行平台镜像，只拒绝旧变量。`up real build` 临时把平台镜像标记为
`deepsonar-*:local-build`，不改写 `.env`。受控维护升级入口见下节。

## PostgreSQL 就绪检查（#1663）

生产 Compose、host 网络部署和两种部署脚本共用 [postgres-ready.sh](postgres-ready.sh)。PostgreSQL 16 容器需提供 Bash 和 TCP 回环监听。探针检查 `postmaster.pid` 中的就绪状态及端口，再向回环端口发送 [PostgreSQL SSLRequest](https://www.postgresql.org/docs/16/protocol-flow.html#PROTOCOL-FLOW-SSL)。服务端应答支持或不支持 SSL 均可确认协议响应，探针随后断开，全程不提交登录身份。业务库权限和可用性仍由应用就绪检查及维护升级流程验证。

部署时保留 Compose 文件旁的 `postgres-ready.sh`，以只读方式挂入容器。既有容器在按新配置重建后才采用新探针。只切换业务角色或重启旧容器不会替换检查命令。请在维护窗口核对数据卷和备份后安排重建，保留原数据卷及旧角色的 `NOLOGIN` 状态。升级或回滚进行中不要替换绑定的 Compose 文件。

**host 模式重建前先确认数据位置。** [独立 host 配置](docker-compose.opensandbox.host.yml) 默认只挂载探针脚本，未显式挂载 PostgreSQL 数据目录。没有额外覆盖文件时，数据可能在匿名卷上。生产 Compose 的命名卷演练不覆盖这种情况。[Docker Compose 文档](https://docs.docker.com/reference/cli/docker/compose/down/#description)说明，执行 `down` 后再 `up` 不会自动接回匿名卷。不要用这组命令直接替换容器，也不要改接空命名卷。先核对运行容器的 `PGDATA` 和 `Mounts`，记录原卷标识或宿主路径，验证备份可恢复。无法确认新容器会使用原数据时，停止重建。

验收时使用部署实际的项目名和全部 `-f` 文件核对合并配置中的脚本来源与数据卷。重建后对照运行容器的挂载和 `Healthcheck.Test`，确认仍使用原卷且已加载新探针。连续多轮健康检查后，核对数据库日志没有探针登录拒绝，应用能读到原有数据，新生成的备份也包含这些数据。维护升级控制器不会代为重建 PostgreSQL 容器。

## 受控升级与中断恢复（#740）

Shell 和 PowerShell 共用维护升级控制器 `platform-upgrade-maintenance-host.mjs`，宿主需 Node.js >=22、Docker Compose/buildx，以及进程环境中的 `DEEPSONAR_ADMIN_TOKEN`。目标必须是官方 Release 清单（`runtime-image-registry.json`）中的同版本不可变平台镜像和向前的稳定版本；更换镜像不会替换宿主机 Compose 文件，开始维护前必须对照目标版本更新并核对实际生效的 Compose（含所有 `-f` 覆盖文件，例如 #1604 对 `docker-compose.prod.yml` 中 `backup` 服务的修复），激活后须以受限运行角色产出新 `deepsonar-*.sql.gz` 归档并在独立空库恢复核验通过为准，不能以容器已启动代替。维护路径已接入数据库身份隔离、候选库 schema 重建、同目标续做和受管 SSH 节点；**真实单机/多节点成功场景已通过，选定 11 项中断、排空、备份损坏与多节点恢复场景已通过，最终组合基线镜像待验收；证据范围见 [隔离演练](UPGRADE_REHEARSAL.md)**。默认使用 prod + real + OpenSandbox overlay；其他布局由 Node CLI 重复 `--compose-file` 明确绑定。

Linux 使用 `flock` 和文件/目录 `fsync`；Windows 原生后端使用本地 NTFS 的独占内核句柄、受保护私有 DACL、write-through 替换及 flush。锁由宿主进程持有，写文件的子进程借用同一锁直到 I/O 结束，避免宿主崩溃后孤儿写入与下一代交错；不需手删锁文件。Windows 拒绝网络盘、非 NTFS 与 reparse 路径。原生 Windows CI 单独验证锁竞争、进程终止、ACL 与文件替换；Linux PowerShell 测试不代替原生证据，也不证明真实 Windows Docker 部署或断电恢复验收。

### release catalog 拉取与离线通道（#845）

`upgrade check|apply` 第一步要取官方 `runtime-image-registry.json`。默认从 GitHub Release 取，行为：

- 进程内启用 **IPv4 优先** DNS 排序（双栈但 AAAA 不通的出口，否则 undici 每次连接都会超时，而 `curl` 正常）；
- 瞬时错误（网络/超时、408、425、429、5xx）**指数退避重试 3 次**（2s / 5s / 10s）；`404`（版本不存在）与其他 4xx **立即失败**，不重试；
- 想绕开单次 GitHub 连接（内网、镜像、坏出口）时，显式指定 catalog 来源：

```bash
./deploy/deploy.sh upgrade check --to v0.6.4 --catalog /srv/mirror/runtime-image-registry.json
./deploy/deploy.sh upgrade apply --to v0.6.4 --catalog https://mirror.example/runtime-image-registry.json
# 或环境变量 DEEPSONAR_UPGRADE_CATALOG=<path|url>
```

`--catalog` 只改变**字节来源**，`verifyPlatformRelease` 仍会对结果做跨 registry digest 校验 —— 不因离线通道降低校验强度。
### 维护升级的前置断言与扫描租约（#845）

暂停领取后，维护升级在同一个等待时限内查询目标数据库的任务和镜像扫描状态。每次定位 PostgreSQL 容器、执行查询和等待下一轮都共用剩余时间。到期后不再发起下一次轮询，也不接受迟到的成功结果。超时保留暂停状态，待排空后可对同一目标续做。这里的时限只覆盖排空轮询，不包含前置暂停请求、后续复核或进程清理。

维护流程每一步都先运行 `checkClaims`：目标库必须已按 `platform_upgrade` 暂停领取、任务已排空、没有未结算的外部效果。镜像扫描按[租约](../apps/image-admission/src/scan-lease.ts)排空（#2049）：

- `active`：`claimed` 或 `running` 的扫描只要租约有效就阻断升级。已暂停领取的实例仍可完成在途扫描。等待超时后先检查心跳，不要按运行时长停止扫描。
- `stale`：租约已到期，不再阻断。旧实例不能写回。准入进程恢复工作后会把这类扫描标记为 `SCAN_LEASE_EXPIRED`，符合复扫条件的版本可重新排队。
- 源库未记录租约时无法确认扫描已停止，按活跃处理。先核对原准入实例和扫描容器，确认在途记录已结算，再续做同一升级。
### 平台镜像 registry 通道（#842）

`.env` 里三条平台镜像引用各自带完整 registry 前缀。**升级默认沿用当前部署已在用的通道，不静默迁移**：控制器按当前引用在目标 release 清单的 `registry_refs` 里做唯一匹配，命中恰好一个通道才继续；清单没有该通道时 fail closed（`UPGRADE_REGISTRY_CHANNEL_UNRESOLVED`），`.env` 一个字节都不会被改写。

- 通道定义只有一处权威：`deploy/platform-release-catalog.mjs`（`github` / `dockerhub` / `aliyun-acr`，Docker Hub 命名空间是 `sumsec`）。Release 侧的 `agent-harness/generate-runtime-image-registry.mjs` 也 import 这份定义，不再各存一份。
- 想主动换 registry 才用显式开关：

```bash
./deploy/deploy.sh upgrade apply --to vX.Y.Z --registry-channel github --approve-plan-hash <hash>
```

  三个平台服务必须同时发布在该通道，否则整单失败（不允许三个服务跨两个 registry）。
- **签名通道与部署通道是两件事**：cosign attestation 只发布在 GHCR，因此 `upgrade auto` 的签名验证恒用 `registry_refs.github`，即使部署在 ACR / Docker Hub 也如此。不要把签名验证改成跟随 `.env`。
- 回滚仍按源代记录的引用恢复（`state.current.values`），不会把通道写回成 GHCR。
### 引擎兼容：没有 docker buildx 也能升级（#845）

升级的第一步要按不可变 digest 校验发布清单（digest、平台集合、子 manifest、签名）。原先只能用 `docker buildx imagetools inspect --raw`，在 podman/buildah 宿主上直接报 `unknown flag: --raw`。现在自动选择可用实现：

| 引擎能力 | 校验路径 |
| --- | --- |
| 有 docker buildx | 直接校验。鉴权、网络或清单查询失败时保留原错误，不切换到 Registry v2 |
| 无 buildx（podman/buildah） | Registry v2 `GET /v2/<repo>/manifests/<digest>`，响应体自行 sha256 必须等于请求的 digest；只接受 OCI index / Docker manifest-list / 单 manifest 媒体类型 |

两条路径之后都走同一套平台集合与子 manifest 校验，cosign 签名验证恒用 GHCR 引用、不随之变化。**校验失败不会因回退而放行**：凭据缺失、HTTP 异常、内容类型不符、digest 不符都会 fail closed，并给出该配凭据还是该换宿主的具体说明。

部署目标依次取 `DOCKER_CONTEXT`、`DOCKER_HOST` 和当前 Docker 上下文。无上下文时读取 `docker info`。Docker 使用引擎 ID 或主机名。Podman 用主机名、存储目录、套接字路径和无根模式生成实例摘要，防止同一主机上的不同实例共用升级记录。缺少主机名，或存储目录和套接字路径都缺失时，拒绝升级。

### 管理 API 的单条效果结清（#1002 P1-9）

核对基线：2026-11-08。`POST /jobs/{id}/effects/{effectId}/settlement` 在 Management API 上复用下面的单条结清内核，不接受连接参数或批量目标。需要现有 `admin` 主体；项目限定管理员仍只能处理自己的 Job，普通 `jobs:control`、Gateway/Job capability token 不取得这项权限。Body 的严格机器契约以 [路由 Zod](../apps/scheduler/src/domains/job-control/effect-settlement-routes.ts) 和 [OpenAPI](../apps/scheduler/src/openapi.ts) 为准，只包含 `outcome`、有界书面 `evidence` 与稳定 `operation_id`；不要把秘密或 Provider 原文写入依据。

```json
{"outcome":"applied_run_terminated","evidence":"<管理员依据原宿主回执确认的结果>","operation_id":"operator.1002.1"}
```

服务端按 Dispatcher → Canvas → Job 取准入锁，重验同 Job/Attempt 的 effect；排队/活动 Job、任何 active Attempt、已结清或非 unknown/effect_pending 的目标都不能被新提案覆盖。原生结算锁忙返回 `409 EFFECT_SETTLEMENT_BUSY`，不持有 Job 锁等待原生写入。首次成功原子保存认证主体于 `settlement_json.operator_actor`，人工依据与 operation id 留在原效果行；审计只复制结构化标识，不复制任意依据正文。

同 effect、同 operation id、相同规范化内容的重试返回原持久结果并标 `replayed=true`；改内容返回 `409 OPERATOR_SETTLEMENT_CONFLICT`，另一 key 覆盖返回 `409 EFFECT_ALREADY_SETTLED`。路径目标不匹配不泄漏另一 Job 的效果；坏输入返回400，缺权限/跨项目拒绝。`GET /jobs/{id}` 仍是效果与用量的读取入口。200 / `effect_status=settled` 只确认这条管理员见证已保存，**不**证明计费已对账、Job 已恢复或全局 backlog 已清空。

该 API 不入队、不执行外部效果、不扩大 replay policy、不修改 Job/Attempt、token 用量/冻结额度、Repair 根/deadline 或 usage ledger。缺失/unknown 用量不能通过人工关闭 effect 变成零，也不会自动获得重跑许可。它不新增页面、通知或自动批量处置；只在需要补充一条外部事实时占用管理员注意力，相同提交重读已存结果而非反复改 key。

隔离 PostgreSQL/真实 HTTP 回归 `job-effect-settlement.integration.test.ts` 已接现有 `pnpm ci:integration:recovery`，覆盖权限/跨项目、活动/排队、精确重试/内容冲突/竞争、原生锁忙、真实 Gateway token 的管理拒绝、已耗额度与 unknown ledger 保持原值。最终 SHA 的完整 Actions 尚待执行；未执行生产人工结清，不宣称现场维修链已恢复。下方 CLI 的独立全局计数/退出契约保持不变，不能把单条 API 结果当作维护升级许可。

### 未知效果的人工结清（#899）

后台对账、人工续做和升级命令都保留缺少宿主回执的沙箱创建记录（`provision`）。有沙箱编号时核对对应容器的销毁回执。没有编号时核对宿主的创建终态，排除迟到创建后再逐条结清。批次内的阻塞数只扣除同批待核实的用量。

`scan` 和 `apply` 会多看一条记录，判断后面是否还有可能阻塞的效果。多读的记录不计入本批统计，也不会写入。若本批已发现缺少证据的记录，返回 `blocked_undecided`。后续仍可能有阻塞项时返回 `scan_incomplete`，退出码为 1。只有待核实用量时仍可继续。可自动结清的记录在实际写入前显示为 `pending_apply`。仅非活动尝试的未决记录为空时才报告 `all_settled`。

对账 CLI 的 `apply` 只结清能由平台证据判定的效果。`interrupted` 尝试上的 `agent_run` 在没有正面退出证据时不可自动判定，会让升级计划一直停在 `UNSETTLED_SOURCE_EFFECTS`。此时用一次性人工结清，而不是手改库：

```bash
node apps/scheduler/dist/platform-upgrade-reconcile-cli.js <<'JSON'
{"schema":"deepsonar.effect-reconcile/v1","action":"settle",
 "effect_id":"<effect uuid>","outcome":"not_applied",
 "evidence":"<为什么可以这样判定，原样留痕>","operation_id":"operator-899-1",
 "connection":{"host":"127.0.0.1","port":5432,"username":"…","password":"…","database":"…"}}
JSON
```

约束：一次只结清一个 effect（无批量入口）；`outcome` 仅限 `not_applied`、`applied_run_terminated`、`delivered`；`evidence` 必填并进 `settlement_json.operator_evidence`；重复调用返回未结清；**不会**改变 `replay_policy`，也不会自动重放。

`settle` 的机器结果（2026-11-05 核对）：

| 字段 / 退出码 | 含义 |
| --- | --- |
| `ok=true` / exit 0 | 本次单条结清成功，且已读到后续全局计数；不表示可以升级 |
| `settled` / `applied` | 本次是否写入 / 写入条数；重复、目标不存在、active 目标均为 false / 0，`ok=false` / exit 1 |
| `remaining_unknown` | 写入后单次查询的全库 `unknown` + `effect_pending` 数量，包含 active Attempt 且不受扫描 limit 限制 |
| `backlog_clear` | 上述计数是否为零；独立于单条结果，例如重复结清可为 `ok=false, backlog_clear=true` |
| 查询或输入失败 | `ok=false` / exit 1；未经核验的 `remaining_unknown`、`backlog_clear` 为 null，绝不假报零 |

若 UPDATE 已确认成功但后续计数失败，保留 `settled=true, applied=1`，整体 `ok=false`，须重新查询和执行升级 plan；若数据库写入结果本身未知，`applied=null`，不能据此假定没有写入。错误仅输出白名单码，凭据只经 stdin，证据说明不要包含秘密。人工证据保留于原效果行的 `settlement_json` 和 `evidence_ref`，重复请求或迟到内核结算不能覆盖；不创建另一套账本。

`scan` / `apply` 的 summary 是有限扫描、排除 active 的分类结果，不能当全局升级许可；`settle` 的全局计数也只是观察时点。升级控制器仍独立检查效果、Job、维护身份、暂停与审批，不得修改维护状态绕过门禁。active 拒绝与内核后续结算、双连接竞争、CLI 计数和 plan gate 回归接在 `pnpm ci:integration:platform-upgrade` 的隔离 PostgreSQL Actions 中；本地不执行。工程验收须以最终 SHA 的完整 Actions 成功为准；本变更没有执行 s66 人工结清或生产升级，也不证明现场已恢复。

默认关闭的 `upgrade auto`、维护窗口、签名准入和禁用调度模板见 [自动升级说明](UPGRADE_AUTOMATION.md)。正式 tag 的 keyless 签名机制已接线，仅签名 job 获得 OIDC 权限；每版真实正向签名与验签仍以对应 Release 证据单独核验，不能据临时密钥测试宣称生产无人值守升级已可用。

```bash
./deploy/deploy.sh upgrade check --to vX.Y.Z
# 查看 plan.risks / plan.blocking_errors 后，使用返回的 plan.plan_hash
./deploy/deploy.sh upgrade apply --to vX.Y.Z --approve-plan-hash <reviewed-plan-hash>
./deploy/deploy.sh upgrade rollback
# 回滚核验后显式恢复源代业务；不要绕过控制器直接调用 claims/resume
./deploy/deploy.sh upgrade resume-rollback
```

```powershell
.\deploy\deploy.ps1 upgrade check -UpgradeVersion vX.Y.Z
.\deploy\deploy.ps1 upgrade apply -UpgradeVersion vX.Y.Z -ApprovePlanHash <reviewed-plan-hash>
.\deploy\deploy.ps1 upgrade rollback
.\deploy\deploy.ps1 upgrade resume-rollback
```

API 默认 `http://127.0.0.1:8080/api/`，保留自定义路径前缀。Shell 使用 `--api` / `--web-url`，PowerShell 使用 `-ApiUrl` / `-WebUrl`。API 仅使用 HTTPS 或本机 HTTP。升级前清除进程环境中的平台镜像/版本、`OPENSANDBOX_SERVER_IMAGE`、`OPENSANDBOX_EXECD_IMAGE`、`OPENSANDBOX_EGRESS_IMAGE` 及数据库身份/generation 覆盖变量，避免覆盖 `.env`。token、数据库密码和主密钥不进入诊断输出或普通 journal。

`check` 拉取并核对官方 manifest/digest 后，读取数据库一致性只读配置快照和目标 Compose 环境。离线配置验证通过 stdin 交给无网络、只读且无宿主挂载的目标容器；schema 计划则使用受控 PostgreSQL 连接和只读事务。返回 `plan.plan_hash`、`plan.risks`、`plan.blocking_errors` 及 `plan.preflight` 的覆盖/未检报告。阻断在暂停前处理；普通运维暂停不应被升级覆盖。风险批准必须匹配本次固定目标与结构计划，不能复用其他计划 hash。

官方清单刷新间隔 `DEEPSONAR_RUNTIME_REGISTRY_SYNC_SEC` 的[有效范围](../docs/RUNTIME_IMAGE_REGISTRY_CONTRACT.md#scheduler-refresh-timing)以正整数秒和 Node 定时器上限为界。**普通启动**遇到无效值会回退默认间隔；**受控升级预检**则以 `INVALID_BOOTSTRAP_VALUE` 阻断，不能依赖启动兜底通过升级。`0` 原本就会被预检拒绝；此前可用的小数（如 `1.5`）或超大正数现在也会被拒绝。升级前应从部署和进程环境中移除该键以使用默认值，或改为有效整数，再重新运行 `check`。

离线预检检查 RoleConfig、Settings、Credential 配置结构与引用，以及已声明环境变量的数值、布尔、URL 协议/主机和枚举语义。必需 `DEEPSONAR_MASTER_KEY_FILE` 由宿主提供绑定到目标容器路径的文件元数据：存在、普通文件、可读与只读挂载；缺失/不符阻断。宿主在核验权限、只读绑定与文件身份后有界读取密钥内容，通过 stdin 送入断网目标容器；与运行时共用密钥解析及 AES-GCM 解密，认证全部已存凭据（含 disabled）。文件密钥优先于内联密钥。密钥和密文不进入 argv、日志或预检持久化产物，明文不返回。预检还复用 credential-first resolver，校验当前持久默认账号/模型及 fallback 与全局角色显式 model 组合的账号选择；仅 CLI 偏好或无默认模型的项目不被强行要求唯一账号；只有数据库版本差异时仍继续这些检查，由独立 schema plan 判断重建。仍**不验证**外部 Provider/服务认证、模型实际可用性、未来 Job 的 provider/model 约束、registry 可拉取性、历史 Job 快照语义、未知环境扩展、原生 Provider 扩展字段与 Skill 源内容。`ok=true` 不是全部配置或外部依赖可用性承诺。

#758 的旧角色 CLI 来源不明或项目 model 需要单独审核。只有明确选择 Shell `--reset-role-identity` / PowerShell `-ResetRoleIdentity`，并重新 `check`、批准该选项对应的 hash，才能清除所有角色 CLI 偏好和项目级 model；全局 model、其他配置及历史 Job 快照保留。普通维护授权不包含该清除动作。源配置预检只对明确计划中的重置作内存投影；候选完成重建后必须执行未经投影的目标配置验证。没有该选项时默认拒绝旧身份，不通过 force 绕过。

```bash
./deploy/deploy.sh upgrade check --to vX.Y.Z --reset-role-identity
./deploy/deploy.sh upgrade apply --to vX.Y.Z --reset-role-identity --approve-plan-hash <reviewed-reset-plan-hash>
```

通过预检后暂停领取并排空 Job 与全部 Attempt 的阻断性未结算/未知效果，不自动杀 Job。符合同源 `gatewayUsageAwaitingVerification` 谓词的 `gateway_model_request`（即 `usage_awaiting_verification`：已记录同作用域 `job_usage_ledger` 且待核实用量）不阻塞排空或 `UNSETTLED_SOURCE_EFFECTS`，在候选库重建期间保持原 `unknown` 与 `replay_policy='never'` 完整保留；其余 `unknown`（如 `agent_run` 或缺账本的孤立 `gateway_model_request`）及全部 `effect_pending` 继续阻断直到结清。排空超时返回 `MAINTENANCE_AWAITING_DRAIN`，保留原服务和暂停状态，结算后可对同一目标续做；此时尚未回滚或隔离旧数据库身份。独立维护身份禁止旧数据库运行角色登录并清退会话，建立备份切点；流式生成并校验 gzip custom dump（不再受 512 MiB 内存缓冲与 Windows Base64 字符串上限限制）后流式恢复到本操作的候选库，只重建候选，源库冻结保全。对于受管本地 Docker OpenSandbox（及受管远程 Worker 的 `opensandbox`），控制器同时从目标 `DEEPSONAR_SCHEDULER_IMAGE` 读取官方 `OPENSANDBOX_SERVER_IMAGE`、`OPENSANDBOX_EXECD_IMAGE` 与 `OPENSANDBOX_EGRESS_IMAGE` 摘要：维护主机在停领前先核验并预拉本机所需目标 Server、`execd` 与 Egress 镜像（无论配置摘要是否变更，已有缓存则跳过，缺失则提前拉齐），并在任意一项变化时只读校验受管远程 Worker 各自实际运行中的 `execd` / Egress 来源，停服前直接采集运行容器原始 `config.toml` 字节并核验与宿主机字节在 `[runtime].execd_image` 与 `[egress].image` 之外完全等价（绝不合成回滚备份），停服后确认无活动沙箱再停机按变更面打包校验 `/var/lib/opensandbox`（`.upgrade/opensandbox-data-<generation>.tar.gz`，仅 `execd` / Egress 变更时跳过）并备份原始 `config.toml`（`.upgrade/opensandbox-config-<generation>.toml`），通过 `.env` 与原子重写 `config.toml`（远程 Worker 写入只读 generation overlay 并绑定每节点实际原始字节备份）同步切换并执行 `opensandbox-resource-preflight`、`management-health.py` 与容器内实时 `/etc/opensandbox/config.toml` 校验；`fake` 模式与外置 Kubernetes（`OPEN_SANDBOX_KUBERNETES=1`）不改写，`.env` 或 `config.toml` 中非官方自定义镜像 pin、宿主机配置与运行容器存在非 `[runtime].execd_image` / `[egress].image` 差异及远程 Worker 配置不受支持均在停容器前阻断。目标 preparing 阶段关闭业务入口和后台执行，全部目标服务/节点验证后才激活。激活前失败回源（同步校验恢复 `/var/lib/opensandbox` 与原 `config.toml` 逐字节内容，远程 Worker 恢复各自实际升级前原始字节与摘要，并将 `.env` 写回原 `OPENSANDBOX_SERVER_IMAGE`）并保持暂停；激活已经发生或结果不明时，不回旧数据，保留当前代并对账/前向修复。

远端 Worker 停机后，先保存原配置和备份回执，Server 切换且有持久卷时还会备份数据库，再拉取目标 `execd` 和 Egress 镜像。若远端拉取失败，确认已经回滚且仍暂停领取后，使用原节点清单执行 `upgrade resume-rollback`。恢复时需要原镜像可用，并核对停机前记录的配置摘要。已有升级目录却缺少必要回执时，保留现场并保持停机。

远端 Worker 的 OpenSandbox 数据卷压缩备份最多 64 MiB，首次捕获、同代复核和回滚采用相同上限。配置文件和备份回执仍限 1 MiB。归档超限、不是普通文件、摘要不匹配或恢复失败时，保持节点停机，保留原归档和回执供核对。请勿删除回执或强制启动旧镜像。

`.upgrade/` 保存私有逐步记录、身份文件和备份，已排除 Git；恢复绑定 Compose 内容、PostgreSQL 存储、Docker 目标、节点清单、目标 digest、计划和 generation。中断后同目标 `apply` 根据实际回执续做，不能移植 journal 到另一部署。硬中断遗留锁时先确认无活跃升级进程，再处理 `.upgrade/lock`。回滚后通过 `resume-rollback` 明确激活源代的新受限身份；已激活后的响应丢失只能续验当前源代，不能再次恢复旧数据。

受管多节点使用 Shell `--nodes /path/to/nodes.json` / PowerShell `-Nodes`；check、apply 和后续恢复须提供同一份绑定清单。清单须准确列出全部登记 remote worker，并显式指定受管 control 节点、SSH 主机、规范目录、Compose 项目和文件；SSH 固定主机身份，缺节点或版本/generation 不符阻断。升级与恢复均先准备/核验全部节点，再激活。旧源版本没有维护状态契约且含受管节点时，`resume-rollback` 仍保持隔离并拒绝放行；支持维护契约的源代已有多节点恢复接线，实际 SSH 连续代故障恢复已通过隔离验收。

切换远端 Worker 的 OpenSandbox Server 且需要备份已有数据卷时，首次准备升级身份会在暂停领取前额外只读压缩一次。若预检失败，请核实 SSH、配置、缓存的辅助镜像和卷状态，确认压缩后归档不超过 64 MiB 再重试。检查期间原服务继续运行，卷可能继续增长，停机后仍以正式备份校验为准。若首次正式捕获失败，保留备份失败回执，按原节点清单执行标准回滚。只有未启动目标且原容器、配置与卷内容均核验通过时，才原样恢复源服务。证据不足时保持停机。

历史同 schema 演练不能覆盖本维护路径。新命令、证据要求和剩余项见 [升级演练](UPGRADE_REHEARSAL.md) 与 [ADR 0008](../docs/architecture/adr/0008-maintenance-candidate-upgrade.md)。

## 快速开始

```bash
./deploy/deploy.sh up              # 默认：real + 从阿里云 ACR pull
./deploy/deploy.sh up fake pull    # 仅状态机
./deploy/deploy.sh up real build   # 本地构建平台镜像
./deploy/deploy.sh pull             # 拉平台镜像与官方 Silo；real 默认同时预拉共享资产 helper
```

Windows 推荐 **PowerShell 7+（`pwsh`）**。`deploy.ps1` 以 **UTF-8 with BOM** 保存，正文仅 ASCII，避免 Windows PowerShell 5.1 按系统代码页误解析中文/全角标点（ParserError）。5.1 也可直接运行。

```powershell
# 推荐：pwsh。默认与 deploy.sh 相同：up real pull
pwsh -NoProfile -File .\deploy\deploy.ps1
# 等价显式参数（-NoBuild 仍映射为 -Source pull）
.\deploy\deploy.ps1 -Action up -Mode real -Source pull
.\deploy\deploy.ps1 -Action up -Mode fake -Source pull
.\deploy\deploy.ps1 -Action up -Mode real -Source build
.\deploy\deploy.ps1 -Action pull -Mode real
```

real 模式使用 `DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE` 写入共享资产只读卷。`up`/`pull`
优先拉取 `$IMAGE_REGISTRY/deepsonar-assets-helper:$DEEPSONAR_VERSION` 并导出 RepoDigest；
该官方标签在下一正式 Release 才存在，当前版本回退
`docker.io/library/busybox@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c`。
覆盖值必须仍是 immutable digest；失败即停止部署。fake 模式不使用 helper。

`SILO_IMAGE` 默认是 `docker.io/pgsty/silo:RELEASE.2026-12-16T00-00-00Z`。`up`/`pull` 优先拉取
`$IMAGE_REGISTRY/deepsonar-silo:$DEEPSONAR_VERSION` 并尽量写入 RepoDigest；该官方标签在下一正式
Release 才存在。已覆盖为其它镜像时不改写。Silo 的 command / healthcheck / `mcli` 契约不变。

real compose 将 `DEEPSONAR_HOST_DISK_SOURCE`（默认 `/var/lib/docker`）只读挂载为
Scheduler 的 `/host-disk`，仅供 Node `statfs` 水位检查。rootless Docker/vfs 必须把它改成
实际 data-root（例如 `/home/admin/.local/share/docker`）。达到 error 阈值会暂停新 Job claim，
恢复后自动唤醒；`DEEPSONAR_RUNTIME_IMAGE_GC_INTERVAL_SEC=0` 可关闭安全镜像 GC。GC 只删除 DB
已知且未被 promoted/回滚版/项目 pin/非终态 Job/容器保护的 immutable runtime ref，不执行 prune。

`image-admission` 的 `DEEPSONAR_{COSIGN,SYFT,TRIVY,CLAMAV}_IMAGE` 必须是 `@sha256:` digest。
未设或留空回退官方 pin（见 `deploy/.env.example`）；非法覆盖仍会 fail closed。

**沙箱资源默认与平台硬上限（#1534）**：`DEEPSONAR_SANDBOX_{CPU,MEMORY_MIB,PIDS}` 为平台默认值，`DEEPSONAR_SANDBOX_MAX_{CPU,MEMORY_MIB,PIDS}` 为平台硬上限；`MAX` 留空时与默认值相同（不自动放大既有 `.env` 上限），配置 `default > max` 或越界时 Scheduler 启动直接 fail closed。管理员可显式放开 `DEEPSONAR_SANDBOX_MAX_*` 并在全局/项目 `RoleConfig` 为 `test` 等重型角色升配（例如 `4 CPU / 4096 MiB / 1024 PIDs`）；调整前须按 `DEEPSONAR_SANDBOX_MAX_MEMORY_MIB × MAX_GLOBAL_JOBS`（或实际并发上限）核对宿主机内存与 CPU 预算，避免单容器不 OOM 但宿主机承压过载。

完整说明：**[`docs/ONE_CLICK_DEPLOYMENT.md`](../docs/ONE_CLICK_DEPLOYMENT.md)**  
根目录快速入口：[`README.md`](../README.md)  
运行时镜像发布：[`docs/RELEASE_RUNTIME_IMAGES.md`](../docs/RELEASE_RUNTIME_IMAGES.md)

## 文件索引

| 路径 | 说明 |
|------|------|
| `deploy.sh` / `deploy.ps1` | 一键 up/down/status/logs/pull |
| `docker-compose.prod.yml` | 生产栈（PG、Silo、scheduler、web、admission、backup） |
| `docker-compose.real.yml` | real：挂载 docker.sock |
| `docker-compose.yml` | 独立开发库（`pnpm db:up`） |
| `ensure-postgres.mjs` | `pnpm db:up:deploy`：开发态改连 prod Postgres |
| `Dockerfile.*` | 平台服务与 Agent 运行时 |
| `runtime-image-registry.json` | 官方 Agent 镜像清单（bundled fallback；不可变 `vX.Y.Z` tag 快照可能滞后于发版回写，预拉取优先使用同版本 GitHub Release 附件） |
| `.env.example` | 环境变量模板（勿提交真实 `.env` / `master.key`） |
| `pull-runtime-images.sh` | 批量 pull Agent 镜像 |
| `prepare-runtime-images.*` | 本机 detect / 可选 adopt |

行为以脚本与 Compose 为准；文档漂移时改文档，不改脚本语义迁就旧文。

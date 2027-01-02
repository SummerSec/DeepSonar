# 07 部署视图

> 状态：**as-built**（#741）。描述生产 Compose、运行时网络、镜像准入、远程 Worker/设备和多副本限制；地址与凭据由部署环境提供。
> 同步日期：2027-01-02

部署事实来自 `deploy/` 下的 Compose 文件、运行时包和镜像准入代码。下图省略环境变量值、镜像摘要和密钥，仅保留拓扑和连接方向。

- **维护升级排空（#1905、#2049）**：有效扫描租约阻断升级。旧源库没有租约列时，所有在途扫描都阻断升级，不能仅按启动时间放行。暂停后，[宿主轮询](../../deploy/platform-upgrade-maintenance-host.mjs)按单调时钟计算统一截止时间。定位容器、任务查询和扫描查询共用剩余时间，达到截止时间后不接受成功结果或开启新一轮。[部署说明](../../deploy/README.md#维护升级的前置断言与扫描租约845)列出超时后的续做方式。
- **普通重启（#1892）**：登录和历史查询可用时，部署仍须等 `/health.ready=true`。默认 Linux 本机 Docker 通过已挂载的引擎套接字读取分层下载进度。显式客户端配置和其他连接沿用 Docker CLI，缺少字节事件时只显示阶段。两条路径共用摘要校验和单次准备的重试预算，见[进度与排障](../runbooks/runtime-image-pull-partial-failure.md)。
- **不可变平台镜像**：Compose 的 Scheduler、Web、image-admission 服务分别由 Release 同步的完整不可变 digest 引用指定（`DEEPSONAR_SCHEDULER_IMAGE` / `DEEPSONAR_WEB_IMAGE` / `DEEPSONAR_IMAGE_ADMISSION_IMAGE=<registry>/<name>@sha256:...`，#740 P1），部署版本由 `DEEPSONAR_VERSION` 显式声明。`DEEPSONAR_IMAGE_TAG` 已删除，`deploy.sh` / `deploy.ps1` 对旧变量与非 digest 引用 fail closed。
- **沙箱与运行时镜像分离**：OpenSandbox/Worker 基础服务由 Compose 按摘要固定；Job 运行时镜像须经准入市场并在快照中保存解析后的不可变 digest，二者不可混用。
- **版本发现与通道绑定**：`platform` catalog（#745）用于版本发现，发布路径提供经 inspect 校验的平台 digest 供宿主升级选择目标。registry 通道由 `deploy/platform-release-catalog.mjs` 单点定义，升级沿用当前通道且不静默迁移，签名验证固定 GHCR（#842）。同 schema 升级路径继续保留；维护升级的身份隔离、候选库和受管节点路径已接线，但模块存在不等同于生产实测通过。

## Scheduler 内置 Vulnology 运行基线（#1581）

`deploy/Dockerfile.scheduler` 采用与运行时基础镜像一致的多架构 glibc 基底（`node:24-bookworm-slim` 固定 OCI digest，见 [`check-control-plane-platforms.mjs`](../../agent-harness/check-control-plane-platforms.mjs)），并在多阶段构建中按固定 SHA-256 校验安装 Lean 4.37.1 工具链与固定 SHA-256 提交的 `SummerSec/DeepSonar-Vulnology`，将编译产物安装至 `/usr/local/bin/deepsonar-vulnology`、`/usr/local/lib/lean` 与最小 `Init` sysroot `/usr/local/lib/lean-sysroot`（含 `Init.olean`、`Init.olean.server` 与 `Init.olean.private`，设置 `ENV LEAN_SYSROOT=/usr/local/lib/lean-sysroot`）。Scheduler 运行时通过 `--blob-dir` 透传 `DEEPSONAR_VULNOLOGY_BLOB_DIR`（未设置时回退至 `config.storage.blobDir`），支持受管 `cas_blob` 不可变证据锚定与 `platform.oracle` 确定性复现预言机校验；构建阶段同时执行一次性 `verify` 与基于真实 Scheduler 客户端的常驻 `serve` 冒烟（[`smoke-vulnology-serve.mjs`](../../agent-harness/smoke-vulnology-serve.mjs)，含 `CWE-125`、`CWE-362`、`platform.oracle` + `cas_blob` 与自报字段拒绝用例），并在 `.github/workflows/control-plane-image-versions.yml` 的原生 `linux/amd64` 与 `linux/arm64` 矩阵中对最终镜像执行同一离线 `serve` 客户端验证。`kubectl` 与静态 `docker` CLI 均按 `TARGETARCH`（`amd64`/`arm64`）校验 SHA-256。控制面仍保持 `scheduler`、`web`、`image-admission` 三镜像不可变发布契约，不新增独立平台服务；`web`、`image-admission`、`device-broker` 继续共享多架构 `node:24-alpine` 摘要。

## 官方 Skill 发行目录（#1478）

正式发布工作流核对[目录文件](../../agent-harness/official-skill-catalog.json)能从受审清单重建，并将同一份 JSON 放入冻结发布载荷。Scheduler 镜像将这一文件放入只读层。启动时用代码中的固定 SHA-256 校验该文件，并在对外接收 Job 前引导官方源。

在线检查只信任固定 GitHub 仓库及正式发布工作流。Scheduler 核对 Release 发布者、稳定 tag、成功的冻结和签名步骤及对应固定提交。它从固定提交读取目录，以发行附件摘要核对字节，再验证目录格式和单调版本。GitHub 不可达或校验失败时保留上版。文档型内容经过发布审核，只分发 `SKILL.md` 和限定路径的 Markdown 参考文件。

更新目录时必须递增版本，重新生成 JSON，并更新 Scheduler 内的随包 SHA-256。[目录生成器](../../agent-harness/generate-official-skill-catalog.mjs) 的 `--check-releases` 在 PR 和正式发布预检中按版本升序校验带目录稳定版标签的相邻单调性与当前目录一致性，拒绝版本回退和同版不同摘要（#1720，仅对已发布不可变历史标签 `v0.8.9`→`v0.8.10` 的冻结版本 4 跃迁在高版本下放行）。两种已发布的版本 4 快照均可由更高版本替换，既有 Job 保留原快照。

启动同步和周期刷新共享进程内的逐源限流窗口（#1721）。遇到上游限流时先记录失败原因，再按重置时间等待。时间不可表示时暂停该源自动检查。其他源仍可更新。重启进程会清空等待窗口，数据库仅记录错误码。生产镜像 CI 用无外网容器和隔离 PostgreSQL 验证首条合成 Job 读取目录。最终结果以 PR 对应提交的 Actions 为准。

## 生产 Compose 拓扑

### 健康探针与人工等待重建边界

- **Scheduler 就绪（#2236）**：[生产](../../deploy/docker-compose.prod.yml)和 [host](../../deploy/docker-compose.opensandbox.host.yml) 的健康检查解析 `/health`。普通运行要求 `ok` 和 `ready` 同为真；维护候选只检查 `ok` 和 `maintenance_ready`，仍禁止业务领取。Web 等待 Scheduler 进程启动，预热期间可访问控制台。部署成功仍须核验入口就绪。管理面故障不触发自动重启，见[诊断方法](../ONE_CLICK_DEPLOYMENT.md#opensandbox-管理接口就绪1046--1119--1176)。

- **PostgreSQL 就绪（#1663）**：生产 Compose 与部署脚本共用[无登录探针](../../deploy/postgres-ready.sh)，核对 PostgreSQL 16 的就绪状态、监听端口和 SSLRequest 协议响应。初装、维护身份隔离和回滚期间均无需启用已禁用角色。业务身份与数据访问仍由服务就绪门和 [ADR 0008](adr/0008-maintenance-candidate-upgrade.md) 的维护流程核验。见[部署说明](../../deploy/README.md#postgresql-就绪检查1663)与[隔离容器回归](../../deploy/platform-upgrade-database.integration.test.mjs)。
- **OpenSandbox 鉴权探针（#1119 / #1046 / #1176）**：生产、远程 Worker 及外置 Kubernetes 的 OpenSandbox healthcheck 共用只读 Python 脚本，以容器环境中的管理 key 请求 `/v1/sandboxes?page=1&pageSize=1`。`OPENSANDBOX_PROBE_PORT` 对齐各自 server TOML 的管理端口并核验范围；超时、认证、重定向及响应格式失败返回固定码，响应字节受限。隔离 smoke 复制该脚本，试运行包携带管理探针与资源预检脚本并绑定摘要。List 就绪与实际 create 成功分别观测；Podman `service_started` overlay 沿用原配置，部署成功仍受最终 readiness 检查约束。详见 [OpenSandbox 专题](../OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046)。
- **人工等待与数据库重建豁免（#1074）**：人工等待仅在断点未过期、原执行可信退出并已释放资源、最新 Attempt 为 `interrupted`、效果全部结清且旧 token 与设备/Worker 租约均已撤销时，才可从数据库重建的活动任务阻塞项中排除。预检直接检查过期时间，清理循环尚未把过期断点标为 `blocked` 时也拒绝豁免。隔离 PostgreSQL 回归接入 `pnpm ci:unit:migrations`（工程验收以最终 SHA 的 GitHub Actions 为准）。文件在目标副本的可读性仍由恢复前的 blob/hash 核验判断，详见[人工续做](../HUMAN_CONTINUATION.md)。

```mermaid
flowchart TB
    user[浏览器/管理客户端] --> web[web]
    web --> scheduler[scheduler]
    scheduler --> postgres[(postgres)]
    scheduler --> silo[(silo S3-compatible blob)]
    backup[backup] --> postgres
    backup --> silo
    silo_init[silo-init] --> silo
    admission[image-admission] --> postgres
    admission --> registry
    scheduler --> opensandbox[OpenSandbox overlay]
    scheduler --> gateway[managed gateway proxy / socket]
    release[Release] --> registry[(OCI Registry)]
    opensandbox --> registry
    worker[remote worker-agent] --> scheduler
    worker --> opensandbox
    scheduler --> broker[device-broker rig]
    broker --> device[受限设备]

    subgraph business[deepsonar bridge network]
        web
        scheduler
        postgres
        silo
        admission
    end
```

`docker-compose.prod.yml` 包含 `postgres`、`backup`、`silo`、`silo-init`、`scheduler`、`image-admission` 和 `web`；命名卷保存 PostgreSQL、Blob、Silo、备份和扫描数据。

- **维护期备份隔离**：维护升级在隔离原数据库时停止周期备份；候选验证期间备份卷保持原状，目标或回滚源激活并验证后才按已生效的连接配置恢复备份。
- **服务访问边界**：Web 仅通过 Scheduler 访问管理接口；Scheduler 连接 PostgreSQL、Silo 和网关代理；`image-admission` 作为独立 Worker 连接同一 PostgreSQL 写入镜像扫描与准入状态，Scheduler 不通过 HTTP 调用它。
- **沙箱与网络边界**：OpenSandbox 由 `docker-compose.opensandbox.prod.yml` overlay 加入，其管理 API 和凭据由部署环境注入。沙箱 `gateway` / `restricted` 网络由 Scheduler 创建，不能把 Compose 业务网络误当成任务 egress 策略。

远端 Worker 停服后，先保存源配置、适用的持久卷备份及回执，再检查或拉取目标 `execd` 与 Egress。拉取失败后即使还没有 `node.json`，同代重试也须先核对维护主机停机前记录的源配置字节摘要和两个镜像引用。标准回滚先确认源依赖可用，再按停机前绑定的配置摘要和该节点卷回执恢复。已准备的代次若缺失必要回执，同代重试不得重新采集现场作为原始备份（#1695）。[受管节点执行器](../../deploy/platform-upgrade-nodes.mjs)对首次写入、同代复核和回滚均使用 64 MiB 上限，配置与回执维持 1 MiB。读取归档时拒绝跟随符号链接，核对常规文件、长度、原代次和 SHA-256，再检查目录项与分阶段恢复结果。校验失败保持停机。

维护主机首次准备升级身份时，给远端 `inspect-source` 传入目标 Server 摘要。节点若需切换现有 Server 并备份持久卷，则在暂停领取前使用缓存的辅助镜像只读压缩一次并核验归档清单，禁用网络和镜像拉取。压缩包按标准输出单独计量，Docker 警告不占用归档额度，命令失败仍拒绝。压缩后超过 64 MiB 或检查失败时停止升级，保留运行中的服务。只读样本留在节点内存中，不返回维护主机，不写升级目录或备份回执。检查与停机之间卷仍可能变化，停机后的正式归档继续独立执行大小和完整性校验（#1695）。

若预检后卷增长导致正式捕获超限，或首次捕获出现其他错误，只有停机前绑定的原容器 ID、启动时间、原镜像与挂载匹配且仍处于退出状态时，才记录 `capture_failed` 回执。回执绑定节点清单、代次、源配置及失败后以只读方式计算的卷内容摘要。只有确实观测到压缩输出超过上限才记为 `over_limit`，其余为 `capture_error`。失败回执不能授权同代启动目标。标准回滚须再次核验原实例、原配置和卷摘要，并排除目标启动元数据、覆盖配置及已写归档；核实后保留现有卷原样启动源服务。摘要不可读、回执不完整或证据冲突时继续停机。

多节点回滚时，按失败回执恢复的节点在重建前持久化 `source-restore-intent.json`，在 OpenSandbox 容器写入回滚代次，完成容器检查后写入 `source-restored.json`。若重建后等待健康或写完成记录时中断，必须同时验证恢复意图、两个运行实例的代次与健康、卷挂载、配置和脚本后才能补记成功，仅有 `node.json` 不放行。重试时核对回滚代次、原代次、请求摘要、容器身份、启动时间和挂载，再复核运行中的服务、版本、登记令牌和只读配置。核实通过的节点不再停机重建，后续节点可以继续恢复。该记录不代替全局激活或恢复领取。

远程执行使用 `docker-compose.worker.yml`：Worker Agent 注册、心跳并按控制面安排运行时；Scheduler 仍拥有 Job/Attempt、token、快照和 settlement。设备使用 `docker-compose.device-broker.yml` 的独立 rig，Broker 通过短期租约和 allowlist 访问设备，Compose 不给容器 USB passthrough 或 privileged 权限。

## 镜像准入和运行时路径

同机实例各自使用[独立的扫描卷和 Trivy 缓存卷](../ONE_CLICK_DEPLOYMENT.md#42-image-admission-扫描器镜像)（#2108）。探测与扫描容器用 `deepsonar.instance` 标识实例，未通过 Compose 配置实例标识时默认使用扫描卷名。`deepsonar.worker` 记录工作进程，不决定重启后的清理范围。

[启动和定时清理](../../apps/image-admission/src/probe-cleanup.ts)只回收本实例已停止或尚未启动、且不属于在途扫描的容器。导出中的探测容器仍处于 `created`，所以列出容器后还要核对数据库里的 `claimed`、`running` 扫描。查询失败时保留容器，后台删除不强制停止容器。

Scheduler 官方清单刷新的间隔配置与定时器输入均受边界校验；无效值沿用安全默认值，`0` 不表示停用。规则及回归入口见[清单刷新时序](../RUNTIME_IMAGE_REGISTRY_CONTRACT.md#scheduler-refresh-timing)。这不改变部署网络、镜像信任或历史 Job 快照。

```mermaid
flowchart LR
    build[Release 构建] --> registry[Registry 制品]
    scan[image-admission 扫描/签名/工具手册契约] -->|pull/inspect| registry
    scan -->|trusted + immutable digest| catalog[运行时镜像目录]
    catalog --> snapshot[Job runtime snapshot]
    snapshot --> dispatcher[Scheduler Dispatcher]
    dispatcher --> sandbox[OpenSandbox]
```

镜像准入按 `DEEPSONAR_COSIGN_*` 配置检查签名或 keyless identity/issuer、扫描结果、不可变摘要和运行时工具手册契约；未启用签名策略时，官方 catalog 可记录 `signature: skipped`，这不等于已完成签名验证。

第三方镜像的 critical/secret 扫描失败会阻止信任；官方镜像的结果也会记录和告警。`image-admission` 直接拉取并检查 Registry，然后把 digest、扫描和 trust 状态写入 PostgreSQL；Scheduler 读取这些管理表，创建 Job 时把可用镜像选择冻结。

Agent、Hub、导入包和任意管理文本不能提交新的 OCI 源。实现参考 [`trust-policy.ts`](../../apps/image-admission/src/trust-policy.ts)、[`cosign-verify.ts`](../../apps/image-admission/src/cosign-verify.ts) 和 [`runtime-manual-contract`](../../packages/runtime-manual-contract/src/index.ts)。

在 #952 / #964 中，[退休镜像策略](../DEPRECATIONS.md#软件拒绝边界9642026-11-07-核对)由 Scheduler 目录/管理 API 和 admission Worker 共用精确 key 判定：旧 remote 与 trusted 数据库行不能回流当前市场；新登记、批准、启用、复扫、pull 和直接版本 ID 解析 fail closed；queued pull/scan 在外部 pull 前重验，tracked tags 与周期复扫不再生成工作。原发布目录先完整校验再作带 exclusions 的产品投影，历史快照、Evidence 与审计不删除或重绑。种子删除不改 schema 结构；运营清库/GC 未执行，不作为软件验收前置。相关回归已接入 CI（工程验收以最终 SHA 的 GitHub Actions 为准）。

OpenHarmony Fuzz 的工具链与发布检查（核对 2026-11-01）见[发布契约](<../RELEASE_RUNTIME_IMAGES.md#openharmony-specialist-ci-contract>)和[工具链边界](<../RUNTIME_TEST_TOOLCHAINS.md>)。镜像内 Clang/compiler-rt 与 AFL++ 插件匹配；专项 CI 和 Release 对 fresh 与 reused 候选均执行双架构原生 sanitizer 与真实 harness 编译回归，失败阻止后续发布。QEMU 的静态 ELF 检查不冒充动态执行，缓存命中不代表当前宿主可运行；合成回归不证明 OpenHarmony 产品、真机或生产质量。具体运行结果以对应 PR / Release 的精确 SHA 与镜像摘要证据为准。

## 远端 Worker 网关（IR-003 / #2036）

执行面不共享 Docker 引擎。当前远端 SDK 不提供容器权限回执，即使网关检查通过也不计入[业务沙箱可用容量](10-security-and-trust-boundaries.md#沙箱主容器权限核验2069)。不要把调度机的 Docker 套接字开放给远端。控制面用 `DEEPSONAR_WORKER_GATEWAYS` 绑定节点 ID 和私网 IPv4；远端 `worker-join` 用 `DEEPSONAR_WORKER_GATEWAY_IPV4` 探测该地址。默认不授予远端网关能力。远端沙箱通过受管 DNS 访问预先部署的路径过滤代理，来宾复核解析与健康状态。控制面的 Docker 网关绑定仅用于本机。接入与撤回见[一键部署](../ONE_CLICK_DEPLOYMENT.md#40-远程执行面-worker-join415-p0)。

## OpenSandbox 升级部署基线（IR-001 / IR-003）

**Kubernetes/Kata 交付阻塞（#2069）**：当前两份 Kubernetes 配置下，固定版会生成特权初始化容器，超出[宿主权限上限](10-security-and-trust-boundaries.md#沙箱主容器权限核验2069)。静态配置检查通过不能证明可交付。不得放行特权容器、关闭网络隔离或跳过安装器核验。

- **OpenSandbox 1.3.2 全组件成组同步升级（#1693）**：SDK（`@alibaba-group/opensandbox@1.3.2`）、Docker 与外置 Kubernetes Server、`execd` 及定制 `deepsonar-egress` 基底已按官方 `release-1.3.2` BOM 全部成组同步至不可变多架构摘要，并移除 `#1645` 冻结的过渡分裂基线；`opensandbox-version.ts` 通过 `RETIRED_UPSTREAM_DIGESTS` 拦截旧 `1.3.0` / `1.3.1` 摘要。`ipv6_support.py` 仍保留 `#1833` / `#1994` 兼容垫片与纯 IPv4 校验，`redirect.py` 仍保护纯 IPv4 重定向跳过逻辑。摘要、Egress 构建证据及未验证边界见 [全组件 1.3.2 升级与验收](../OPENSANDBOX_1_2_UPGRADE.md#全组件-132-成组同步升级与验收1693)；历史记录见 [1.3.1 升级验收](../OPENSANDBOX_1_2_UPGRADE.md#server-131-升级与-linux-宿主端口冲突验收1645) 与 [1.3.0 正式版验收](../OPENSANDBOX_1_2_UPGRADE.md#正式版-130-兼容性验收1485)。
- **维护升级自动同步 OpenSandbox Server、`execd` 与 Egress**：[维护升级控制器](../../deploy/platform-upgrade-opensandbox.mjs) 在执行 `upgrade apply` / `upgrade auto` 时，从目标 `DEEPSONAR_SCHEDULER_IMAGE` 读取固定官方 `OPENSANDBOX_SERVER_IMAGE`、`OPENSANDBOX_EXECD_IMAGE` 与 `OPENSANDBOX_EGRESS_IMAGE` 摘要并同步本地 Docker Compose（`.env` 与挂载的 `config.toml`）及受管远程 Worker（镜像与只读 `opensandbox-config.toml` overlay）的 `opensandbox` 服务（不改 `deepsonar.registry/v2` 目录结构，跳过 `fake` 模式与 `OPEN_SANDBOX_KUBERNETES=1` 外置 K8s）；维护主机在暂停领取前对 Server、`execd` 与 Egress 全部三类受管镜像检查本机缓存并补齐缺失预拉（#1838 / #1841），在创建超时或中断后执行晚到孤儿沙箱受控采纳与清理（租约记录失败时 fail closed 为 `unconfirmed`），在停服后核验无活动沙箱并按变更面停机打包校验 `/var/lib/opensandbox` 与备份 `config.toml`（仅 `execd` / Egress 变更时跳过 SQLite 打包），切换时执行 `opensandbox-resource-preflight`、`management-health.py` 与容器内实时 `/etc/opensandbox/config.toml` 校验，回滚时恢复已校验备份并将 `.env` 与 `config.toml` 写回原摘要。详见[维护升级自动同步边界](../OPENSANDBOX_1_2_UPGRADE.md#维护升级中的-opensandbox-server-自动同步与回滚)。
- **版本与网络基线**：已安装 SDK 与 server/execd/egress 镜像索引由 [版本定义](../../packages/runtime-sandbox/src/opensandbox-version.ts) 成组锁定，与 [`package.json`](../../packages/runtime-sandbox/package.json)、[`pnpm-lock.yaml`](../../pnpm-lock.yaml)、Compose/配置和夹具同步升级。

  所有 Docker、Kubernetes 及外部集群 TOML 均保持直连，版本锁定升级不会自动开启 gateway；未来切换 gateway 须先做嵌套 `ingress.gateway`/`route` 预检与目标后端独立验证。

  既有 capabilities、`no-new-privileges`、资源限制、create TTL null、`renew=false`、DNS/IPv6 与 Kata/PVC 策略保持不变；#1691 在 Docker Server 与 Egress 内共用[内核探测](../../deploy/opensandbox/ipv6_support.py)，只在 IPv6 目录整体缺失且内核明确不支持 IPv6 时按纯 IPv4 运行。Server 先向本机 Engine 核对自身身份，再使用容器内私有副本省略 IPv6 sysctl。双栈同样先执行探测，再按镜像原参数读取挂载配置。显式替代镜像必须通过[资源预检](../../deploy/opensandbox/resource-preflight.py)的固定摘要引用与入口契约检查。升级只按既有流程修改 `execd` 与 Egress 镜像引用，回滚恢复原始配置字节。Egress 只跳过特定 IPv6 重定向，保留 IPv4 与 inet 策略。未知态拒绝，参见[部署说明](../ONE_CLICK_DEPLOYMENT.md)。`#1843`（`#1833`）将 `ipv6_support.py` 改为进程内启动并安装 `put_archive` 归档尾部多余补零裁剪垫片以规避 Podman 4.9.4 tar EOF 校验失败；因脚本经宿主机挂载在容器启动时加载，若升级时 Server/`execd`/Egress 摘要均未变更，须在确认无活动沙箱的维护窗口显式重建 `opensandbox` 容器使脚本改动生效。制品 descriptor 检查与本地单测不代表固定 server 解析、原生/实机 PTY 或精确 SHA CI，详见 [OpenSandbox 升级记录](../OPENSANDBOX_1_2_UPGRADE.md)。

## 受管 Docker 资源声明预检（#1002 P2-11）

开发、生产 OpenSandbox overlay 和远程 Worker 的依赖链新增 `opensandbox-resource-preflight`。它用相同固定 server image、相同 Engine socket，只读检查 CPU/memory/PIDs 声明；unsupported/unknown 非零退出，普通 Compose 启动不得越过该 init。Podman 的 Scheduler healthcheck 兼容不解除此依赖。检查不是逐容器强制证明，也不持续覆盖复用的已完成 init、服务重启、`--no-deps`、外部 OpenSandbox 或 Kubernetes；实现与 Actions 边界见[权威专题](../OPENSANDBOX_1_2_UPGRADE.md#managed-docker-resource-preflight-1002-p2-11)，剩余缺口登记 D-10。

## Pi 扩展部署与观测内存准入（#815）

Pi 扩展不是沙箱在启动时从项目目录发现的插件。准入发布物预装在镜像的 `/opt/deepsonar/pi-extensions/node_modules`，Scheduler 从 Job 冻结的 registry row 物化 `.pi/agent/extensions/<id>.ts` stub，并以 `--no-extensions` 加显式 `-e` 启动。当前 OM wrapper 位于 `/opt/deepsonar/pi-extensions/deepsonar-observational-memory.ts`，只加载固定的 `pi-observational-memory/src/index.ts`；`package`、`version`、`integrity`、entry、workspace path、wrapper fingerprint 和兼容镜像在 Job snapshot/manifest 侧重新校验，不能由 mutable tag、任务文本或 Agent 下载脚本改变运行时。

当前根代码已注册并物化 `pi-observational-memory`：npm `3.1.4`、entry `src/index.ts`、integrity `sha512-jgQbFyLMs4wWhkf6F0voOgzMwtIXsb8+ks0MsPKpPxkdpyMX5E/el6Mk/vJ40m8GlKwBIsCKjL1r7Z2U8dCtmA==`，`requires_egress=false`、`requires_gateway=true`。包与 wrapper 已纳入 base/audit/Kali image inventory/Dockerfile 及 fingerprint 计算；镜像 key 兼容只表示候选，不证明旧 digest 含 OM，v0.6.2 的既有不可变镜像仍不能由 manifest key 推断含 OM。

OM 的 observer/reflector/dropper/recall 模型调用只能经 Scheduler-owned Model Gateway，使用独立且可归因的 `observational_memory` workload credential。冻结与计费约束如下：

- Job 快照冻结 route/provider/model、thinking、阈值、memory pool、worker turns/tokens、`passive=false`、通知/debug 关闭与有限预算；
- 无显式有限 Job 总额时保持不限；存在有限总额时必须显式分配 `total_requests`、`main_requests`、`background_requests`（另可选后台 request/token cap）；
- 请求数与 token/memory usage 分账，pending/unknown 按真实效果结算，终态撤销 token；仅已知额度不足或内核证实未启动的 transport 允许可见降级，provider 5xx/错误文本不构成未开始依据，协议/权限/未知外部效果硬失败。

新 Job 的 OM 专属版本下限由 [shared registry](../../packages/shared-types/src/pi-extensions.ts) 声明，`freezePiExtensions` 从 Scheduler 选定的 `runtimeImage.image_version` 校验；缺失、非法或过旧元数据 fail closed，非 OM/全局下限与历史快照不变。生产 [pi-memory-image-guard](../../packages/runtime-sandbox/src/pi-memory-image-guard.ts) 在 Pi 启动、恢复及首个 prompt 前独立检查 canonical package、entry 与 wrapper：

- #979 将 wrapper 检查升级为与当前源码精确 SHA-256 比对；OM 新 Job 下限保持 `0.6.3`，且不得高于随仓库 catalog 的 base 版本（由 `pi-extensions.test.ts` 回归守卫）；DSH 在使用受治理插件时同样在启动前核对 manifest、vendor/helper/artifact 与 SDK。旧冻结镜像不会被静默替换或降级为非治理路径，详见[诊断与恢复](../RUNTIME_IMAGE_GOVERNANCE_979.md)。
- 本地构建的 base 镜像已通过内容预检、已安装真实插件 RPC 与缺包/缺 wrapper Docker 拒绝测试（详情见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)）；该本地 image ID 不等于已发布 OCI manifest/catalog digest，也不覆盖所有镜像或平台。历史 Session HTTP 脱敏与 Gateway transport/结算各有定向证据；memory 不产生 Fact/Evidence authority 或跨 Job 读取，质量与成本收益保持 `unknown`。

## Mobile ASC 工具供应链（#754）

`deepsonar-mobile` 的 ASC 默认实现为固定源码与 submodule 的 rust_ASC v0.1.1，以锁定依赖、`--no-default-features` 构建 CLI。`rust-asc` 与 `droidasc` 兼容入口使用同一 Rust 实现；`droidasc-python` 显式选择保留的 Python 版本，不自动回退。JADX/apktool、其他工具需要的 Python 仍保留，未引入 MCP 服务或新的执行通道。来源和调用契约见 [运行时工具链](../RUNTIME_TEST_TOOLCHAINS.md)。

镜像定义、环境 smoke 与真实 APK 验收是不同证据。amd64/arm64 构建和执行须分别留证，arm64 QEMU smoke 不代表原生验收；当前真实兼容性和性能仍需专项证据，见 [风险登记](12-risks-and-tech-debt.md)。此变更不更新已准入或运行中的镜像 digest。

## 平台版本发现与部署状态

Scheduler 在 catalog 同步路径比较当前部署版本与 registry 的 `platform` 段（无该段时回退 `platform_version`），将结果写入 `platform_update_checks` 单例；管理员经只读 `GET /platform/updates` 读取，Web 仅显示版本提示。该域不执行 `upgrade`、`apply` 或 `rollback`。

- **不可变镜像与变量校验**：Release workflow 从平台镜像 descriptor 生成并 inspect 核对各通道真实 platform digests；Compose 只接受不可变 digest 引用，部署脚本拒绝重复或非规范平台变量。
- **宿主升级与回滚边界**：宿主升级在暂停、排空与备份校验后切换；恢复记录绑定项目、Compose 文件内容与 Docker 目标，身份变化即拒绝恢复。同 schema 回滚仅恢复镜像配置并保留期间数据库写入；维护升级保全冻结源库，仅在激活前回源且保持暂停，激活或恢复领取结果不明时拒绝自动回旧数据。
- **验证证据**：目标配置离线 preflight 覆盖声明的配置契约；跨 schema 候选重建、数据库身份隔离、受管 SSH 节点与显式回滚已接线，schema 61 → 62 的 16 项 Compose 演练及独立知识后台停写场景已通过并清理（见[升级演练](../../deploy/UPGRADE_REHEARSAL.md)与[部署脚本](../../deploy/README.md)）。后续演进见 [风险与技术债](12-risks-and-tech-debt.md)。

## 多副本和共享存储限制

**历史试运行参考（#752）**：早期 #752 分支的项目知识版本与 work 元数据基于 PostgreSQL v61 基线，候选正文、冻结输入和试验证据经内容寻址 Blob/共享资产路径保存，无独立知识服务、执行集群或自动 GC。部署须走基线重建并校验备份与列交集回填，不得由启动代码自动升级旧库。该独立分支试运行产物已从主线清理，现行知识方案见[项目知识专题](../PROJECT_KNOWLEDGE.md)。

PostgreSQL 是跨 Scheduler 副本的管理真相，Silo/S3 是生产 Blob 存储；副本不应依赖各自本地磁盘保存可见 Evidence。过程流的实时总线只做非权威投递。Evidence catch-up 读取当前副本的本地 `BLOB_DIR`；若请求落到没有同一文件的副本，响应必须标注 `visibility=unavailable` 并按协议关闭 WS（代码使用 4415），不能从另一副本猜测或伪造补读。

Compose 测试保证业务服务只加入 `deepsonar`、共享网关 socket 不被错误公开、DNS 不产生不明确的多宿主路径；见 [`compose-network-topology.test.ts`](../../packages/runtime-sandbox/src/compose-network-topology.test.ts)。多副本部署因此需要共享的对象存储和明确的 Worker/OpenSandbox 路由；不能把进程内 stream-bus、临时文件或本地 socket 当成跨副本一致性机制。没有共享卷时，系统应诚实显示不可见，而不是承诺强一致过程流。

设备 rig、OpenSandbox 管理端、Registry 和 Provider 都是边界外部效果。其网络地址、证书和凭据由部署环境配置，本文不写死个人域名、长期 token 或可变标签。

## 维护升级的部署边界

[ADR 0008](adr/0008-maintenance-candidate-upgrade.md) 扩展原同 schema 路径：官方目标镜像引用取自目标版本 GitHub Release 附件清单（`runtime-image-registry.json`；按发布维护约定，发布后不重打 tag、回写只进默认分支，不依赖可能滞后的 tag 快照 `deploy/.env.example`），首次启动与开始维护前须核对宿主机实际生效的 Compose 及覆盖文件（更换镜像不会更新宿主 Compose 变更），配置预检先于暂停，排空后以独立维护身份关闭旧数据库运行身份，验证备份并创建候选库。目标 Scheduler/ImageAdmission 的 generation、版本、运行角色和数据库 preparing/active 状态必须一致。受管节点清单记录固定 SSH 主机身份与部署路径，并与登记 worker 集合及本地部署绑定；不是任意 SSH 主机的远程执行入口。节点准备和版本验证在激活前完成；激活后须验证受限运行角色产出新的周期备份归档并可在独立空库恢复，不以容器已启动代替。

源库保全与候选目录需要额外存储。恢复 journal 绑定 Compose 内容、Docker 目标、固定镜像、plan hash 和 generation；秘密放独立私有文件，SQL/CLI连接参数经 stdin 传递。备份切点后的业务写入只应在激活代发生；激活后失败不再自动切旧库。显式回滚恢复领取及多节点编排已接线，最终 schema 61 → 62 组合镜像的 16 项 Compose 场景及独立知识后台停写场景已通过并清理，最终运行命令以 [部署说明](../../deploy/README.md) 为准。

宿主 P2 自动入口默认关闭，独立受管策略限制维护窗口及同 schema 的补丁上升；每次启动或续做都需要固定信任根的官方 workflow 签名。调度模板只输出禁用文件，不替管理员安装或启用任务。现有维护状态机仍负责排空、写入隔离和激活回执；版本发现域不取得宿主执行权。配置与证据边界见 [自动升级说明](../../deploy/UPGRADE_AUTOMATION.md)，对应需求 IR-012。

## 显式历史候选库回收（#1124）

IR-013 的[宿主回收](../../deploy/GENERATION_GC.md)复用 `upgrade.lock` 和独立管理员，两个 deploy 脚本路由同一实现。默认预览保存 cluster/部署/OID 计划，显式 apply 与 hash 校验通过后才执行删除。

保留范围包括：当前配置库、绑定项目运行中与已停止容器实际引用的数据库、最近完成当前升级的 `saved.source.database` 以及所有未决操作的 source/candidate。旧完成归档只证明归属，`source` 不永久全保留。容量大小为估算，生产收益未实测（工程验收以最终 SHA 的 GitHub Actions 为准）。

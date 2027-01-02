# DeepSonar 一键部署

> **状态：运维 as-built**。索引：[`README.md`](README.md)。
> 同步日期：2027-01-02

本文件与代码及 `deploy/deploy.sh`、`deploy/deploy.ps1` 对齐，作为生产与单机部署的操作手册；根目录 `README.md` 为快速入口，细节以本文件与部署脚本为准。

## 1. 组成

```text
浏览器 :8080
    ↓
Web Gateway（SPA + /api → Scheduler）
    ↓
Scheduler :3100  ←→  PostgreSQL 16
    ↓                 ↑
Image Admission       PGSTY Silo（共享资产 S3 API，默认 127.0.0.1:9000）
（docker.sock 扫描）  blob volume（证据/报告本地）
```

| 文件 | 用途 |
|------|------|
| `deploy/docker-compose.prod.yml` | PostgreSQL、Silo、Scheduler、Image Admission、Web、备份 |
| [deploy/postgres-ready.sh](../deploy/postgres-ready.sh) | PostgreSQL 无登录探针，须与生产及 host 网络 Compose 同版本、同目录，保留 LF 换行 |
| `deploy/docker-compose.real.yml` | real 模式：挂载 Docker Socket |
| `deploy/Dockerfile.scheduler` / `.web` / `.image-admission` / `.assets-helper` / `.silo` | 平台服务镜像 |
| `deploy/Dockerfile.agent*` | Agent 运行时（base / audit / Kali / Chrome / OpenHarmony / Android） |
| `deploy/.env.example` | 环境变量模板（按工作流维护约定，发布后不重打 tag、`release-writeback` 只回写默认分支，tag 快照内的该文件可能滞后于对应 Release；目标版本镜像引用以对应官方 Release 清单为准） |
| `deploy/runtime-image-registry.json` | 官方运行时清单（bundled fallback） |
| `deploy/deploy.sh` / `deploy.ps1` | 一键脚本（`up real` 单机；`up worker-join` 远程执行面） |
| `deploy/docker-compose.worker.yml` | 远程 worker：OpenSandbox + 注册/心跳 agent |
| `deploy/pull-runtime-images.sh` | 按清单批量拉取 Agent 运行时镜像 |
| `deploy/prepare-runtime-images.sh` / `.ps1` | 本地检测 / 可选 adopt 本机镜像 |

## 2. 前置要求

- Docker 24+、Compose v2（`docker compose`）
- 建议配置：≥ 4 CPU / 8 GB 内存 / 20 GB 磁盘
- `real` 模式需宿主机可运行 Agent 沙箱（挂载 `docker.sock`）

## 3. 默认路径：从 ACR 拉取后 real 启动

**默认模式为 `real` + `pull`，不是 `fake`，也不是本地 `build`。**

**首次安装前核对（不可跳过）**：

1. **先从目标官方 Release 清单获取并核对四项配置**：从目标版本官方 GitHub Release 附件 `runtime-image-registry.json`（`platform.version` 与 `platform.images.{scheduler,web,image-admission}.registry_refs.<channel>`）取得同版本的 `DEEPSONAR_VERSION` 与三条不可变 `@sha256:` 平台镜像引用。若当前检出的是某个 `vX.Y.Z` tag 快照，其 `deploy/.env.example` 与 `deploy/runtime-image-registry.json` 可能滞后于对应 Release（例如 `v0.8.5` tag 中均为 `0.8.4`）。
   - **空机首次安装（保留自动初始化）**：保持 `deploy/.env` **尚不存在**，先仅将 `deploy/.env.example` 中的上述四行更新为目标 Release 值（或使用已合入该版 `release-writeback` 的默认分支），再运行下方一键命令；这样脚本才会执行首次初始化（生成 `deploy/bootstrap-admin/password`、随机数据库口令与引导 Token、`deploy/master.key`）并写入目标版本镜像。**不要**先手抄 `cp deploy/.env.example deploy/.env` 再改四行（残留 `change-me-*` 会被脚本直接拒绝，且不会生成管理员初始密码文件），也**不要**为绕过初始化而删除已有部署的 `deploy/.env`。
   - **由外部秘密管理器预先提供完整 `deploy/.env`**：若运行脚本前 `deploy/.env` 已存在，必须一并写入目标 Release 的四项引用、替换全部 `change-me-*` 占位符并自行准备 `deploy/bootstrap-admin/password`（详见 [登录](#登录)）。
2. **首次启动前核对实际生效的宿主 Compose（含全部覆盖文件）**：使用 `docker compose -p deepsonar --env-file deploy/.env -f ... config`（若 `deploy/.env` 尚未生成，可先用已更新四行的 `--env-file deploy/.env.example` 预览合并结果）检查编排与镜像引用，确认与目标版本一致后再启动。
3. **不要依赖部署脚本校验来发现旧模板**：`deploy.sh` / `deploy.ps1` 在 `deploy/.env` 不存在时会直接复制 `deploy/.env.example`，且镜像契约校验（`platform-images.sh` / `Assert-PlatformImageContract`）仅检查仓库名、digest 语法与版本格式，**不会将四项绑定核对到目标 Release**；格式合法的旧版本 pin 会通过校验并静默安装旧版本。若校验报错，脚本打印的参考四行同样来自本地 `deploy/.env.example`，切勿照抄其中的旧值。

```bash
# Linux / macOS
chmod +x deploy/deploy.sh
./deploy/deploy.sh up              # 等价于 up real pull
./deploy/deploy.sh up fake pull    # 仅状态机联调
./deploy/deploy.sh up real build   # 本地 Dockerfile 构建平台镜像
```

```powershell
# Windows：建议使用 pwsh；deploy.ps1 采用 UTF-8 BOM + ASCII，兼容 Windows PowerShell 5.1
Set-ExecutionPolicy -Scope Process Bypass
pwsh -NoProfile -File .\deploy\deploy.ps1                  # 等价于 up real pull
.\deploy\deploy.ps1 -Action up -Mode real -Source pull
.\deploy\deploy.ps1 -Action up -Mode fake -Source pull
.\deploy\deploy.ps1 -Action up -Mode real -Source build
```

脚本按顺序执行以下步骤：

1. **初始化配置与密钥**：仅当 `deploy/.env` 尚不存在时，脚本执行首次初始化——生成 `deploy/bootstrap-admin/password`、复制 `deploy/.env.example` 为 `deploy/.env` 并自动替换其中的 `change-me-postgres-password` 与 `change-me-bootstrap-admin-token`，随后补齐 Silo / Worker 密钥并生成 `deploy/master.key`（凭据加密主密钥，勿提交 Git）。若 `deploy/.env` 已存在，脚本会跳过首次管理员密码文件生成与数据库口令/引导 Token 替换，仅补齐缺失的 Silo / Worker 密钥；文件若仍残留任何 `change-me-*` 占位符，`deploy.sh` 与 `deploy.ps1` 均直接拒绝继续。
2. **校验平台镜像契约（#740）**：检查 `DEEPSONAR_SCHEDULER_IMAGE`、`DEEPSONAR_WEB_IMAGE`、`DEEPSONAR_IMAGE_ADMISSION_IMAGE` 均为对应仓库的不可变引用 `<registry>/<name>@sha256:<64 位小写 hex>`，且显式声明无 `v` 前缀的 `DEEPSONAR_VERSION`。若 `deploy/.env` 或进程环境残留已删除的 `DEEPSONAR_IMAGE_TAG`、可变 tag、仓库名不符或缺版本，脚本会拒绝继续（fail closed）；但该校验不核对目标 Release 版本一致性，报错时打印的参考四行也可能来自滞后的本地 `.env.example`，不可直接采用其中的旧值，须以目标版本官方 GitHub Release 附件 `runtime-image-registry.json`（`platform` 段）为准。通过后按 digest 从选定通道（默认阿里云 ACR）拉取。
3. **拉取 Silo 镜像**：优先拉取同 registry、带 `DEEPSONAR_VERSION` 标签的 `deepsonar-silo`，将 RepoDigest（或 tag）写入 `SILO_IMAGE`；标签不存在时回退 `docker.io/pgsty/silo:RELEASE.2026-12-16T00-00-00Z`。若用户已覆盖为其它镜像，脚本不改写。
4. **拉取共享资产 helper（仅 real）**：优先拉取同 registry、`DEEPSONAR_VERSION` 标签的 `deepsonar-assets-helper`，将 RepoDigest 写入 `DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE`；标签不存在时回退 busybox pin。用户覆盖值必须是不可变 `sha256` digest，拉取失败即停止部署。
5. **启动 Compose 服务**：启动控制面栈，`real` 模式自动叠加 `docker-compose.real.yml`。
6. **就绪与后台预热**：Scheduler 先监听 `/health`（liveness，含 `runtime_images` 与 `dispatcher.enabled`），再后台准备当前通道的官方默认 digest（Base / Audit / Kali）；`project_opt_in` 专项镜像不阻塞 Dispatcher。预热未完成时不启用 Dispatcher，失败时保持服务存活并退避重试；`real` 模式在启用 Dispatcher 前预热受管网关（managed gateway）。运行中若 OpenSandbox 管理面不可用，Dispatcher 暂停领取新任务，进程保持存活。

就绪后访问：**http://127.0.0.1:8080**

### Windows `up real` 的 OpenSandbox 端口与挂载行为

- **复用既有挂载**：已存在 OpenSandbox 服务时，沿用 Docker 实际挂载的配置文件；若挂载无法确认或项目内残留旧名服务，脚本在启动 Compose 前直接停止。
- **远程 Docker 限制**：使用远程 Docker 守护进程时，现有 OpenSandbox 服务须在其宿主机执行部署。
- **端口范围选择**：首次创建本机服务时，脚本按 Windows 排除端口表选择可用端口段（段内个别端口仍可能被其他进程占用）。
- **变更端口段与普通发布**：需更换已有服务的端口范围时，请在维护窗口排空任务、移除旧服务后再部署。普通发布不会根据瞬时空闲租约数切换挂载；保留挂载仅避免端口探测误触发切换，其他 Compose 配置或镜像更新仍由 `docker compose up -d` 正常处理。

### 纯 IPv4 Linux 宿主机的 OpenSandbox 配置与 Egress 兼容（#1691）

Docker 默认、本地 real 和 Worker 的 [Server 启动入口](../deploy/opensandbox/ipv6_support.py)与 [Egress 入口](../deploy/opensandbox/egress/redirect.py)共用容器内核探测。仅当整个 IPv6 sysctl 目录缺失、IPv4 sysctl 可读、IPv4 数据报套接字可创建、IPv6 套接字明确返回地址族不支持时判为纯 IPv4。探测不向外发包。双栈、仅无 IPv6 公网路由或接口禁用仍保留 IPv6 防护。目录残缺、权限受限或证据冲突均报错停止。

这三种 Docker Compose 部署都会先执行探测入口，包括双栈。双栈仍以原参数启动固定的 `opensandbox-server`，读取原始配置。显式设置 `OPENSANDBOX_SERVER_IMAGE` 时，资源预检还会核对不可变镜像引用、原入口、默认参数和可执行文件路径。使用不同初始化脚本、非固定标签或无法核验的镜像会在启动前报 `OPENSANDBOX_SERVER_ENTRYPOINT_UNVERIFIED`，请恢复官方固定镜像。受控升级仍只接受官方 Server 摘要。

纯 IPv4 时，Server 还要求挂载的 Docker Socket 能核对自身容器身份，随后仅在容器内存目录生成私有配置副本，解析验证只改动 `[egress].disable_ipv6`。原始只读挂载、受控升级的镜像摘要校验和备份回滚路径不变。每次启动重新检测，无部署机探测或持久化开关。外部管理的 Server 与 Kubernetes 不使用该 Docker 启动入口。

定制 Egress 仅在上述纯 IPv4 条件下略过上游 DNS 的 IPv6 NAT 操作以及两张指定的 IPv6 重定向表。IPv4、inet 网络策略及其他调用仍交给原程序，失败继续上报。发现 `SERVICE_IPV6_UNAVAILABLE` 或 `OPENSANDBOX_IPV6_PROBE_FAILED` 时，先核实目标 Engine 的容器身份、内核协议栈、sysctl 可见性及 NAT 模块。若内核支持 IPv6 但缺少 IPv6 NAT，请补齐相应内核能力，勿手动关闭隔离。仅有通用启动错误不能判断为 IPv6 问题。

### Podman 与依赖就绪（#726）

部分 Podman / Compose 组合下，依赖服务的 healthcheck 可能长期停留在 `starting`，导致 `depends_on: service_healthy` 无限阻塞，`web` / `scheduler` 停在 `Created` 且入口端口不可达。部署脚本通过以下参数与门禁收口：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DEEPSONAR_COMPOSE_UP_TIMEOUT_SEC` | `600` | `compose up` 墙上时钟上限；超时后非零退出并输出脱敏诊断 |
| `DEEPSONAR_READY_TIMEOUT_SEC` | `180` | PostgreSQL / Silo 真实探测与入口 `/api/health` 等待上限 |
| `DEEPSONAR_COMPOSE_DEPENDS_ON` | `auto` | `auto`（检测到 Podman 时启用兼容层）/ `healthy` / `started` |

**就绪门禁与超时边界**：

- **成功判定**：PostgreSQL 与 Silo 须通过所属 Compose 服务内的真实探测，`web` 与 `scheduler` 容器均为 `running`，且入口端口（默认 `8080`）的 `/api/health` 返回 JSON 顶层同时满足 `ok: true` 与 `ready: true`。仅 HTTP 200、`ok: true` 或 `runtime_images.ready` 为真都不构成平台就绪；runtime warmup / OpenSandbox / Dispatcher 未就绪时继续等待，耗尽预算即非零退出。
- **计时范围与脱敏**：上述超时仅约束 `compose up`、就绪门禁与诊断，不含前置 config/pull 和已有桥接配置。单次依赖探测、容器状态查询及诊断命令各有独立上限；依赖循环按含 `exec` 耗时在内的墙上时钟 deadline 计算，超时清理最多另加 1 秒。入口 JSON 通过 `scheduler` 容器内 Node 解析，宿主无需额外 JSON 工具；日志中的凭据形态会自动脱敏。
- **Shell 与 PowerShell 恢复边界**：`deploy.sh` 对 `compose up` 普通失败保留原退出码，仅在超时（`124`）且基础依赖真实就绪时允许受控恢复——先等待 `silo-init` 成功退出，再启动 `scheduler`，最终仍须通过同一容器与入口门禁。`deploy.ps1` 在 `compose up` 失败时直接停止并输出有界诊断；两者都不会因 `service_started` 跳过依赖探测或误报成功。
- **回归范围**：`pnpm ci:unit:deploy-ps1` 覆盖 `deploy.sh` 行为回归及 PowerShell 函数与原生命令超时回归（CI 环境须具备 PowerShell）；测试夹具不替代 Docker / Podman 真机部署验收。

#### OpenSandbox 管理接口就绪（#1046 / #1119 / #1176）

Scheduler 的 `/health` 返回 HTTP 200 只表示进程存活。普通运行时，生产与 host 两种 Compose 都要求 `ok` 和 `ready` 为真。若 `opensandbox.ready=false`，先看 `opensandbox.checkedAt` 和 `opensandbox.error`：

- `OPENSANDBOX_MANAGEMENT_TIMEOUT`：核对 OpenSandbox 的 List 耗时和宿主 Docker / Podman 列表请求是否阻塞。引擎能响应 ping，也可能无法列出容器。不要用重启 Scheduler 代替排查。
- `OPENSANDBOX_MANAGEMENT_HTTP_<状态码>`：按状态码核对管理面鉴权或服务状态。`OPENSANDBOX_MANAGEMENT_INVALID_RESPONSE` 表示返回内容不符合 List 契约。
- `OPENSANDBOX_MANAGEMENT_KEY_MISSING` 表示未配置管理密钥。`OPENSANDBOX_MANAGEMENT_UNAVAILABLE` 表示连接等其他错误。检查网络及服务端日志，不要输出密钥。
- 若 `error` 为 `null`，检查 `opensandbox.create_circuit` 和 `opensandbox.upload_circuit`。管理接口正常时，创建或上传熔断仍可暂停领取。

生产 overlay、远程 Worker 与外置 Kubernetes overlay 的 healthcheck 共用 `deploy/opensandbox/management-health.py`，使用容器内 API key 请求 `/v1/sandboxes?page=1&pageSize=1`，校验响应体积、JSON 结构与 `items` 字段。

- `OPENSANDBOX_PROBE_PORT` 必须与所用 server TOML 的监听端口一致；缺省值与检查上限以脚本为准，官方 Compose 已显式绑定对应端口。
- 管理接口失败时输出固定诊断，脚本、key 与错误正文的安全边界见 [OpenSandbox 专题](OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046)。
- `list` 成功仅证明鉴权后的管理接口可达，沙箱创建故障由 Dispatcher 的 create 熔断独立观测；Podman `service_started` 与入口 readiness 门禁沿用上节契约。
- 隔离 smoke 与试运行包均携带同一探针脚本；GitHub Actions 工程验收与真实宿主机部署实测分别记录，不互相替代。

### 登录

空库首次启动时，系统创建唯一首个管理员账号，初始用户名为 `admin`：

- **秘密文件初始化**：空库首次启动读取 `deploy/bootstrap-admin/password`。全新初始化由一键脚本生成高强度密码文件、设置属主访问权限，且不在终端回显密码；也可由部署秘密管理器提前提供（直接 `docker compose up` 启动时须自行准备）。
- **文件格式与权限约束**：须为可读的普通 UTF-8 文件，长度 20–200 字符（允许末尾带一个换行符），只读挂载给 Scheduler；严禁提交 Git、复制到聊天记录或经命令行参数传递。缺失、不可读或不合规会阻断空库启动；系统不支持未认证 HTTP 注册首个管理员。
- **非空库行为**：已有用户的实例正常启动，不读取该文件，不改名、不重置密码、不吊销现有会话。旧版本安装若曾使用发行版内置密码，管理员须通过管理流程自行改密，系统不代为重置。

**特殊场景：保留了既有 `deploy/.env`，但连接的是空库**（例如迁移配置未迁移数据库）：

1. 一键脚本不会为既有 `.env` 自动生成管理员密码文件。
2. 首次启动前保留原 `deploy/.env`，通过部署秘密管理器将仅部署属主可读的密码文件写入 `deploy/bootstrap-admin/password`；也可参考 [本地开发的随机文件生成步骤](../README.md#本地开发)，将目标目录改为 `deploy/bootstrap-admin`（Windows 下使用 `Join-Path (Get-Location).Path 'deploy/bootstrap-admin'`）。
3. 无需额外设置本地开发环境变量，Compose 会固定只读挂载并配置容器内路径。目录已存在时先核对归属与权限，再写入缺失文件，切勿覆盖已有文件。
4. 已有用户的数据库升级不需要此步骤。

容器部署默认开启 `DEEPSONAR_AUTH_REQUIRED=true`。`DEEPSONAR_ADMIN_TOKEN` 为 API / 本机自动化调用的引导 Token，与人类会话账号相互独立。

### 平台镜像引用（#740 digest 契约）

- **仅接受不可变 digest**：平台镜像（`scheduler` / `web` / `image-admission`）仅按不可变 `@sha256:` digest 部署；`DEEPSONAR_IMAGE_TAG` 已删除且无兼容层。Compose 缺任一变量即启动失败，`deploy.sh` / `deploy.ps1` 额外拦截旧变量与非 digest 引用。
- **版本汇报口径**：`/health.version` 只读取 `DEEPSONAR_VERSION`，不再回退镜像 tag；未设置时返回空值。
- **官方 Release 清单为权威镜像入口（与 tag 模板的时序边界）**：按工作流维护约定，发布后不重打既有 `vX.Y.Z` tag，`release-writeback` 在镜像构建并发布之后才把新 digest 与清单回写到默认分支，因此 **tag 快照里的 `deploy/.env.example` 与 bundled 清单可能滞后于对应 Release**（例如已核对 `v0.8.5` tag 中两者均为 `0.8.4`，#1608 只回写了默认分支）。因此，获取指定版本的平台版本与三条不可变镜像引用，必须以该版本官方 GitHub Release 附件 `runtime-image-registry.json`（`platform.version` 与 `platform.images.{scheduler,web,image-admission}.registry_refs.<channel>`）为准，切勿手改为可变 tag，也不要直接采用 `vX.Y.Z` tag 快照中 `deploy/.env.example` 或脚本报错提示打印的旧值：

```dotenv
DEEPSONAR_VERSION=<release-version-without-v>
DEEPSONAR_SCHEDULER_IMAGE=<registry>/deepsonar-scheduler@sha256:<digest>
DEEPSONAR_WEB_IMAGE=<registry>/deepsonar-web@sha256:<digest>
DEEPSONAR_IMAGE_ADMISSION_IMAGE=<registry>/deepsonar-image-admission@sha256:<digest>
```

- **旧部署迁移与升级边界**：从旧 `DEEPSONAR_IMAGE_TAG` 迁移时，删除 `deploy/.env` 中的 `DEEPSONAR_IMAGE_TAG`，按目标版本官方 Release 清单 `runtime-image-registry.json`（或已合入该版 `release-writeback` 的默认分支 `deploy/.env.example`）填入上述四行（保留原 `deploy/.env` 里的数据库密码与加密密钥）。生产升级应走受控维护 `upgrade`（直接读取目标版本官方 Release 清单、完成审批、数据库身份隔离、备份校验及跨 schema 候选库重建，保留冻结源库），不要以手工改镜像替代维护流程；限制与中断恢复见 [部署脚本说明](../deploy/README.md)。
- **镜像源变量作用域**：`DEEPSONAR_IMAGE_REGISTRY` 仅用于按 `DEEPSONAR_VERSION` 解析官方 `deepsonar-assets-helper` / `deepsonar-silo` 并解析为 RepoDigest。
- **本地构建模式**：`up real build` 期间，脚本临时将三个平台镜像标记为 `deepsonar-*:local-build`（Compose 无法将构建产物直接打成 `name@sha256:`），不会改写 `deploy/.env` 中的 digest 引用；此时 `DEEPSONAR_VERSION` 仍须显式设置。

## 3.1 平台矩阵（控制面 vs 运行时）

正式 Release（`v*` 触发 `.github/workflows/release.yml`）按以下矩阵发布多架构 OCI index，并同步至 ACR / GHCR / Docker Hub（某通道缺少凭据时标记 `unavailable`，不编造 digest）：

| 类别 | 镜像 | 平台 |
| --- | --- | --- |
| 控制面 | `deepsonar-scheduler` / `deepsonar-web` / `deepsonar-image-admission` | `linux/amd64` + `linux/arm64` |
| 控制面依赖再发布 | `deepsonar-assets-helper`（busybox）/ `deepsonar-silo`（pgsty/silo） | `linux/amd64` + `linux/arm64`（上游 digest 已含双架构） |
| 运行时 | `deepsonar-base` / `audit` / `kali-minimal` 及多数专项 runtime | `linux/amd64` + `linux/arm64`（既有） |

- `deploy/Dockerfile.scheduler` 按 `TARGETARCH` 下载并校验 `amd64` / `arm64` 对应的 `kubectl` 校验和。
- 控制面 Node 基础镜像钉住 `node:24-alpine@sha256:…` 的**多架构 index**（须同时含 `amd64` 与 `arm64`，禁止回退到历史 amd64-only digest，见 #598）。
- Apple Silicon / Graviton 等 arm64 宿主机执行 `./deploy/deploy.sh up real pull` 时直接拉取原生 arm64 层，无需 `--platform linux/amd64`。
- `device-broker` 为 rig 侧可选镜像，与控制面共用同一 Node pin，但不纳入上述 Release 矩阵。

## 4. fake 与 real

| 模式 | 用途 | 要点 |
|------|------|------|
| `fake` | 验收状态机 / Hub / 画布 / 幂等 | 不启真实沙箱、不调用上游模型 |
| `real`（默认） | 真实 Agent 执行 | 挂载 `docker.sock`；Job 只认目录内不可变 digest |

CLI、模型与长期密钥**不在**部署环境变量中选择，而是由 Credentials 与 RoleConfig 管理，并在 Job 创建时冻结；`AGENT_MODE` 仅区分 `fake` / `real`。

### 4.0 远程执行面 worker-join（#415 P0）

单机 `up real` 行为不变：Scheduler 启动时自动将 `OPEN_SANDBOX_DOMAIN` 注册为 `local` worker。远端 Worker 仍可注册、上报心跳和清理原有租约。当前远端 SDK 不提供[宿主权限回执](architecture/10-security-and-trust-boundaries.md#沙箱主容器权限核验2069)，接入远端不会增加业务可用槽位。

1. 在控制面 `deploy/.env` 中取出 `DEEPSONAR_WORKER_BOOTSTRAP_TOKEN`（`up real` 自动生成）。
2. 在 worker 宿主机配置同一 token，并设置控制面可直达该节点 OpenSandbox 的 `host:port`。
3. 将 `DEEPSONAR_CONTROL_PLANE` 指向 Scheduler 基址（官方经 Web 反代路径为 `http://<control-host>:8080/api`）。
4. 执行：`./deploy/deploy.sh up worker-join --control-plane http://<control-host>:8080/api`。

**接入与运行边界**：

- **地址与身份约束**：`endpoint` 须为控制面可达的可路由 `host:port`，禁止 loopback、link-local、`169.254.0.0/16` 等不可路由地址。同名节点不可通过再次 register 接管；`worker-agent` 将 `node_token` 持久化在 `worker-agent-state` 卷中，换机或轮换身份须先在控制面执行 `DELETE /workers/:id`。可选配置 `DEEPSONAR_WORKER_ENDPOINT_CIDRS` / `DEEPSONAR_WORKER_ENDPOINT_HOSTS` 收紧允许的远端范围。
- **传输与 Ingress 基线（2026-11-01，#556）**：沙箱 create / exec / PTY 均走 `OPEN_SANDBOX_USE_SERVER_PROXY`，不组建 overlay 网络。

  [Docker](../deploy/opensandbox/config.toml)、[Kubernetes](../deploy/opensandbox/config.k8s.toml) 与 [external-cluster](../deploy/opensandbox/config.k8s.external.toml) 三份 TOML 均保持 `ingress.mode=direct`；升级镜像 pin 不会自动启用 gateway。

  任何 gateway 变更均须单独完成嵌套 `[ingress.gateway]` 地址与 `[ingress.gateway.route]` 模式预检，以及钉死版本服务端/后端/路由的独立验证，不从旧 1.1 声明推断 1.2 后端能力（详见 [升级记录](OPENSANDBOX_1_2_UPGRADE.md)）。

  #548 引入的 Scheduler 侧 upload 重试、provision 分类与 NUL 清洗在 `direct` 模式下持续生效。
- **派发与容错**：业务派发和预热只选能核验实际权限的宿主。没有本机容量时任务继续排队。领取前按任务需求核算可用槽位；创建时选节点与占位在同一事务内完成，创建失败释放占位。心跳超时停止新派发，不重放在途任务。
- **远端网关配置（#2036）**：网关只解决网络可达性，不能替代权限核验。以下为接入步骤（核对基线 2026-12-31），不是 OpenSandbox Ingress Gateway 配置。
  1. 在远端受信私网部署本版 [`GATEWAY_PROXY_SCRIPT`](../packages/runtime-sandbox/src/runtime-gateway.ts)，将 `DEEPSONAR_GATEWAY_UPSTREAM` 固定到本控制面的受保护 `/gateway` 上游。仅允许 Worker 及其沙箱网段访问代理。不得用暴露管理 API 的通用反向代理替代。
  2. 配置受管 DNS，使沙箱内 `deepsonar-gateway-proxy` 只解析到该代理的一个 RFC1918 IPv4。确认 Worker 与受限、出网两类沙箱都能访问代理的 `3100/_deepsonar_health` 并返回 `ok`。保留默认来宾 Gateway 与 Control 地址。不要把控制面的 Docker socket 挂入远端。
  3. 控制面设置 `DEEPSONAR_WORKER_GATEWAYS=worker-a=10.0.0.9`，多个映射用逗号分隔。远端设置 `DEEPSONAR_WORKER_NODE_ID=worker-a` 和 `DEEPSONAR_WORKER_GATEWAY_IPV4=10.0.0.9`。按各自部署流程应用配置。登记和每次心跳都重验代理，执行前来宾再次核对 DNS 与健康状态。
  4. 撤回时移除控制面映射并应用配置，或清除远端地址并等待新心跳。已运行的任务保留原租约。共享资产卷、工作区快照和需宿主注入审计配置的任务仍在本机运行；不得为了分流关闭项目审计。
- **官方镜像来源**：官方 Agent 镜像 digest 优先取自同版本 GitHub Release 附件 `runtime-image-registry.json`（tag checkout 内置的 `deploy/runtime-image-registry.json` 仅为 bundled fallback，因 Release 回写发生在打 tag 之后可能滞后于目标版本）；`DEEPSONAR_OFFICIAL_*_IMAGE` 仅在清单尚无版本时作启动兜底，不可使用可变 tag 绕过市场信任。发布与多通道规范见 [`RELEASE_RUNTIME_IMAGES.md`](./RELEASE_RUNTIME_IMAGES.md) 与 [`RUNTIME_IMAGE_REGISTRY_CONTRACT.md`](./RUNTIME_IMAGE_REGISTRY_CONTRACT.md)。

### 4.1 共享资产 helper 与 provision admission（#158）

**共享资产 helper 镜像解析**：

- `real` 模式写入共享资产只读卷时，`deploy.sh` / `deploy.ps1` 的 `up` / `pull` 优先拉取 `$IMAGE_REGISTRY/deepsonar-assets-helper:$DEEPSONAR_VERSION`（与 `scheduler` / `web` 同通道），通过 `docker image inspect` 提取 RepoDigest 并导出为 `DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE`。
- v0.1.40 及更旧版本（官方标签尚未发布时）回退 `docker.io/library/busybox@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c`；运行时在官方 digest 存在前沿用该 busybox pin，仓库内不硬编码未发布 digest。
- 任何覆盖值均须为带 64 位小写 `sha256` digest 的 OCI 引用，否则 fail closed。
- Job 运行时仅以 `--pull=never` 创建 helper，禁止单次 Job 触发隐式 registry 拉取；`fake` 模式不预拉也不使用 helper。

**Provision 并发门控与 Gateway 管理**：

- **数据库级 claim admission**：Provision 并发不是进程内信号量，超出 `global_settings.maxConcurrentProvisioning` 的 Job 保持 `pending` 且不消耗 `claimed_at`；槽位释放后由调度器显式唤醒 `pending` 队列，重新 claim 后再进入 `running`。全局配置缺失且未设 `PROVISION_CONCURRENCY` 时默认生效值为 `2`（未落库覆盖的旧部署升级后同样按 `2` 生效，避免大批任务并发冷启动冲击宿主）；`PROVISION_CONCURRENCY` 接受 `1–1000` 正整数或 `unlimited`（显式不限），数据库显式写入 `null` 或正整数优先。
- **VFS 存储驱动建议**：rootless Docker 使用 `vfs` 驱动时，GB 级镜像冷 `create` 会全量拷贝文件层；建议将数据库 `global_settings.maxConcurrentProvisioning` 设为 `1`，并保持生产默认 `PROVISION_TIMEOUT_SEC=900`。
- **环境变量生效方式**：仅修改 `deploy/.env` 后运行 `docker compose restart` 不会刷新容器环境，须执行 `docker compose up -d --force-recreate scheduler`（或重跑 `deploy.sh up real pull`）。
- **受管沙箱 Gateway**：由 Scheduler 动态创建并接入普通 bridge 与 restricted internal bridge，切勿手工 `docker run`，也不要将 upstream 改为无路径的 Scheduler 根 URL。受管代理仅开放 `/gateway` 与 `/control/v1`；代理脚本或 upstream 指纹变化时会在下一次 provision 前自动重建。

#### 网络拓扑与服务发现（#685）

rootless Podman 下容器每多挂一张启用 DNS 的网络，`/etc/resolv.conf` 便增加一个 aardvark nameserver；musl 并行查询全部 nameserver，任一网络解析不到域名即间歇抛出 `ENOTFOUND`。调整 nameserver 顺序无法根治，健康探测重试仅能兜底瞬态波动。因此系统约定「每个容器只有一个 DNS 视图」：

| 部署模式 | Scheduler / DB / S3 / OpenSandbox 管理端 | 沙箱 → Gateway / Control API |
| --- | --- | --- |
| bridge（`docker-compose.prod.yml` + `docker-compose.opensandbox.prod.yml`，`up real` 默认） | 全部只挂业务网 `deepsonar`，按服务名互相解析；DB / 对象存储绝不接入沙箱网 | 沙箱只解析 `deepsonar-gateway-proxy`（provision 时写入沙箱 `/etc/hosts`）。代理仅挂沙箱侧网络（`deepsonar-sandbox-gateway` / `deepsonar-restricted` / 沙箱所在网），经命名卷 `deepsonar-gateway-upstream` 的 Unix socket（`/run/deepsonar-gateway/scheduler.sock`，代理侧只读挂载）回连 Scheduler，**不做任何 DNS 解析** |
| host（`docker-compose.opensandbox.host.yml`） | `network_mode: host`，DB / S3 / OpenSandbox 走回环端口 | 代理上游为 `http://host.docker.internal:<SCHEDULER_HOST_PORT>/gateway`，经 `--add-host host.docker.internal:host-gateway` 写入代理 `/etc/hosts`，同样不依赖网络 DNS |

- **Socket 生命周期**：bridge 模式下 Scheduler 启动时创建 socket（容器重建时自动清理旧 socket 并重新监听），代理按请求现连，任一方重建或 IP 变更均无需改配置；Scheduler 不可达时代理返回 `502`，不回退其它路由。
- **访问隔离**：代理只放行 `/gateway` 与 `/control/v1`（沿用 Job token 鉴权），拒绝管理 API、任意路径与 `CONNECT`；代理不在业务网上，沙箱无法借道访问 PostgreSQL 或 Silo。
- **卷名一致性**：`DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME` 同时控制 Compose 卷名与代理挂载卷名，须保持一致；冒烟配置 `docker-compose.opensandbox.prod-isolated.yml` 使用独立卷，避免影响生产 socket。
- **拓扑自检**：`packages/runtime-sandbox/src/compose-network-topology.test.ts`（挂在 `pnpm ci:unit:runtime-sandbox`）渲染官方 Compose 组合，校验多网容器所解析的服务名存在于其全部网络、Scheduler 仅挂业务网、数据服务不接沙箱网。
- **旧版升级清理**：`deploy.sh up real pull` 自动将 Scheduler 与 `opensandbox` 从 `deepsonar-sandbox-gateway` 摘除，旧代理因 upstream 指纹变化在下次 provision 前自动重建；手工维护的 Compose 覆盖若仍为 Scheduler 挂载沙箱网，请删除。

### 4.2 Image Admission 扫描器镜像

**同机部署多个实例（#2108）**：每个实例使用不同的 Compose 项目名，并分别设置 `DEEPSONAR_IMAGE_SCAN_VOLUME` 和 `DEEPSONAR_TRIVY_CACHE_VOLUME`。两项都填独占的 Docker 命名卷名。Compose 和扫描子容器使用同一组卷名。生产栈默认用项目名标识实例；显式设置 `DEEPSONAR_IMAGE_ADMISSION_INSTANCE_ID` 时，同一实例的所有进程必须共用该值，重启后保持不变。

[冒烟覆盖文件](../deploy/docker-compose.opensandbox.prod-isolated.yml)使用独立的实例标识和卷。并行运行多套冒烟栈时，分别设置 `OPEN_SANDBOX_POC_ADMISSION_VOL` 和 `OPEN_SANDBOX_POC_TRIVY_CACHE_VOL`。

`image-admission` 启动时要求四个扫描器镜像均为不可变 `@sha256:<64 hex>` digest：

- `DEEPSONAR_COSIGN_IMAGE`
- `DEEPSONAR_SYFT_IMAGE`
- `DEEPSONAR_TRIVY_IMAGE`
- `DEEPSONAR_CLAMAV_IMAGE`

未设置或留空（含纯空白）时回退 `apps/image-admission` 内置官方 pin（与 `deploy/.env.example` 一致）。显式覆盖必须保持 digest 格式；传入 tag 或非法值会 fail closed 并阻止进程启动。Release 回写 `.env.example` 时仅更新 `DEEPSONAR_VERSION` 与三条平台镜像 digest，上述四行 scanner pin 原样保留。

**Cosign 3 验签开关**：默认不对官方 catalog digest 验签（`signature: skipped`）。启用强制验签须配置 `DEEPSONAR_COSIGN_KEY`，或按 Cosign 3 keyless 方式同时提供 `DEEPSONAR_COSIGN_CERTIFICATE_IDENTITY`（或 `_REGEXP`）与 `DEEPSONAR_COSIGN_CERTIFICATE_OIDC_ISSUER`（或 `_REGEXP`）；缺少 identity 或 `--key` 时不调用 `cosign verify`。

### 专项运行时（可选）

| image key | 用途 |
|-----------|------|
| `deepsonar-base` / `deepsonar-audit` | 默认角色底座 / 审计 |
| `deepsonar-kali-minimal` | Test 默认（无 metapackage / GUI） |
| `deepsonar-openharmony-*` | OpenHarmony 源码 test / audit / fuzz（`project_opt_in`） |
| `deepsonar-chrome-*` | Chrome audit / test / fuzz（双架构）与 `deepsonar-chrome-asan`（仅 `linux/amd64`，预编译 Chromium ASAN `1739884` + `llvm-symbolizer`，建议内存 `>=4096 MiB`，推荐 `4096–8192 MiB`，容器内使用 `--headless=new --no-sandbox` 与 `ASAN_OPTIONS=detect_leaks=0:abort_on_error=1:symbolize=1`；`project_opt_in`） |
| `deepsonar-mobile` | 移动端 Android / iOS / OpenHarmony（含 JADX、apktool、bundletool、apkeep、androguard、rust-asc（droidasc 兼容；droidasc-python 显式回退）、ApkCheckPack、ADB、Frida、binutils、radare2、LIEF、libimobiledevice、HAP / hdc；`project_opt_in`） |

Verify 系统角色默认使用 Base，不默认 Kali。完整工具链矩阵见 [`RUNTIME_TEST_TOOLCHAINS.md`](./RUNTIME_TEST_TOOLCHAINS.md)。

**本地批量拉取 Agent 镜像**：

> **版本核对（#1609 P1-1）**：Agent 镜像预拉取与控制面四行配置是两件独立事项。由于 Release 清单回写发生在不可变 `vX.Y.Z` tag 创建之后，直接从 tag checkout 读取 `deploy/runtime-image-registry.json` 可能读到旧版 Agent 条目（例如 `v0.8.6` tag 内置清单中的 11 个 Agent 镜像仍为 `0.8.3`，而同版本 Release 附件已更新为 `0.8.6`）。请显式下载并核对目标版本的 Release 附件清单后再传入 `--file`，仅将仓库内置 `deploy/runtime-image-registry.json` 作为离线后备。

```bash
# 推荐：下载同版本 GitHub Release 清单并核对 platform.version 与 Agent 版本后传入 --file
curl -fsSL -o /tmp/runtime-image-registry.json \
  https://github.com/SummerSec/DeepSonar/releases/download/v<VERSION>/runtime-image-registry.json
./deploy/pull-runtime-images.sh --file /tmp/runtime-image-registry.json

# 或通过已升级且运行中的 Scheduler 获取通道配置：
# DEEPSONAR_URL=http://127.0.0.1:8080/api DEEPSONAR_TOKEN=… ./deploy/pull-runtime-images.sh

# 仅离线后备（bundled fallback，使用前须核对清单内版本，勿把滞后的 tag 快照当作最新版）：
# ./deploy/pull-runtime-images.sh --file deploy/runtime-image-registry.json
```

- **通道与平台策略**：批量脚本严格遵守 API 返回的 `selected_channel`；读取静态清单时以 `DEEPSONAR_RUNTIME_REGISTRY_CHANNEL` 为准（默认 `aliyun-acr`）。脚本仅拉取当前宿主平台下各产品的最新版本，所选通道或平台缺失时直接失败，不跨 registry 回退。
- **项目配置与延迟拉取**：调用 `PUT /projects/:id/runtime-images/:imageId` 启用/排除项目镜像时（#691 拒绝钉版本），若 Scheduler 本地尚缺目标镜像，会立即返回 `202`（`preparing` / `saved: false`）并触发后台准备，配置暂不落库，准备完成后需显式重试。
- **Job 冻结与执行边界**：建任务、Hub 派生与 resume 仅冻结不可变 digest，不再因 Scheduler 本机缺层拒单；OpenSandbox server 按冻结 digest 拉取并在 provision 后复验契约，Scheduler 在 Job 执行期不执行隐式 `docker pull`。
- **本机镜像 adopt**：`prepare-runtime-images.*` 提供 `detect-local`（只读检测）与 `adopt-local`（须管理员显式确认，不写入导出清单）。

## 5. 数据库 schema

- **唯一基线**：`database/schema.sql` + `apps/scheduler/src/schema-version.ts` 的 `SCHEMA_VERSION`。
- **启动校验**：空库自动套用基线；非空库严格核对版本与表结构，不匹配直接 **fail closed**。
- **无增量 ALTER 链**：任何表结构变更均须修改基线、递增 `SCHEMA_VERSION` 并**重建库**。
- **生产数据升级**：须使用下文受控维护 `upgrade check/apply`，审核计划后冻结源库并重建候选库；独立命令 `pnpm db:rebuild` 仅作人工基线重建工具，不含宿主升级的身份隔离与激活恢复闭环，不应替代受控维护流程。PostgreSQL 默认不对外暴露端口，维护 CLI 绑定操作当前 Compose 内的 PostgreSQL。
- **手工初始化空库**：`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/schema.sql`。

## 6. 对象存储

生产 Compose 默认 `BLOB_STORE=s3`，指向内部 Silo（`http://silo:9000`）。`SILO_IMAGE` 优先采用官方 `deepsonar-silo`，在对应 Release 标签发布前回退 `docker.io/pgsty/silo:RELEASE.2026-12-16T00-00-00Z`。证据与报告仍写入本地 `BLOB_DIR` volume。切换外部 S3 见 [`SHARED_ASSET_BLOB_STORE.md`](./SHARED_ASSET_BLOB_STORE.md)，切换前须先迁移并校验对象完整性。

## 7. 运维命令

```bash
./deploy/deploy.sh status
./deploy/deploy.sh logs
./deploy/deploy.sh check
./deploy/deploy.sh pull          # 拉取平台镜像与官方 Silo；real 默认同时拉取 helper
./deploy/deploy.sh down          # 保留 postgres / blob / silo volume
```

```powershell
.\deploy\deploy.ps1 status
.\deploy\deploy.ps1 logs
.\deploy\deploy.ps1 pull          # 拉取平台镜像；real 默认同时拉取 helper
.\deploy\deploy.ps1 down
```

健康检查：

```bash
curl -s http://127.0.0.1:8080/api/health
# {"ok":true,"ts":…}
```

### 备份

- 维护升级开始前会先停止周期备份；候选库校验通过并激活后，平台核对备份服务账号与目标库再恢复备份。回滚恢复前同样先校验已激活源库；激活后若发生中断，该步骤支持重入。
- 仅完整导出的压缩 SQL 会以 `deepsonar-*.sql.gz` 写入备份卷并记录 `[backup] done`。日常备份限定导出 `public` 应用数据及安装在 `public` 内的扩展（如 `pg_trgm`），不会读取受控升级保留的 `deepsonar_rebuild_src` 暂存 schema，也不需要为运行角色扩权。
- **激活后的备份验收**：仅 `backup` 容器启动、`running` 或入口 `/api/health` 就绪均不证明备份链路正常。完成升级激活后，必须确认周期备份以当前受限运行角色生成新的 `deepsonar-*.sql.gz` 归档（日志出现 `[backup] done`），并将该新归档解压导入**独立空测试库**，核对业务样本、扩展（如 `pg_trgm`）与索引完整后，方可视为备份与恢复链路验收通过。除非明确接受数据清空，切勿执行 `down --volumes`。

手工导出命令：

```bash
docker compose -p deepsonar --env-file deploy/.env \
  -f deploy/docker-compose.prod.yml exec -T postgres \
  pg_dump -U deepsonar -d deepsonar -Fc > deepsonar.dump
```

### 升级

生产平台升级须指定固定官方版本，禁止以 `git pull` 后重启容器替代受控维护流程：

```bash
./deploy/deploy.sh upgrade check --to vX.Y.Z
# 审核计划输出的风险项，确认后传入对应 plan hash
./deploy/deploy.sh upgrade apply --to vX.Y.Z --approve-plan-hash <reviewed-plan-hash>
# 激活前失败后的安全回滚与显式恢复
./deploy/deploy.sh upgrade rollback
./deploy/deploy.sh upgrade resume-rollback
```

**维护前宿主文件与发布清单核对（不可跳过）**：

1. **镜像来源固定为官方 Release 清单**：受控维护 `upgrade check/apply --to vX.Y.Z`（或 `--catalog` 指定的同一份官方清单副本）直接读取目标版本 GitHub Release 附件 `runtime-image-registry.json` 中的同版本不可变平台镜像引用；切勿以 `vX.Y.Z` tag 里的 `deploy/.env.example` 作为版本真相源。
2. **开始维护前核对实际生效的宿主 Compose（含全部覆盖文件）**：更换镜像不会自动替换宿主机上的 Compose 文件。例如 #1604 对 `backup` 服务排除非 `public` schema 的修复位于宿主机 `deploy/docker-compose.prod.yml`；若宿主仍保留旧版 Compose 或自定义覆盖文件覆盖了 `backup` / `scheduler` / `postgres` 片段，升级后旧配置会继续生效。执行 `upgrade check` 前，先对照目标版本仓库中的 `deploy/docker-compose*.yml` 更新宿主机编排文件，并用 `docker compose -p deepsonar --env-file deploy/.env -f ... config` 核对最终合并结果（含所有 `-f` 覆盖文件）确已生效。
3. **同时同步 PostgreSQL 探针（#1663）**。把目标版本的 [postgres-ready.sh](../deploy/postgres-ready.sh) 与 Compose 一并复制到宿主机 `deploy/`。检查它是非空文件，并核对全部覆盖文件中探针来源和只读挂载，源配置须设 `create_host_path: false`。若该路径已是目录，先查明来源并妥善保留内容，再恢复正确文件。运行 `deploy.sh check` 或 `deploy.ps1 check` 核对，缺文件时先停止部署。既有容器需在维护窗口核对备份和数据卷后按新配置重建，单独重启或切换角色不会更换探针。**独立 host 模式可能使用匿名卷**，须先按[重建前的数据核对说明](../deploy/README.md#postgresql-就绪检查1663)确认原数据可接回，禁止直接 `down` 后 `up` 或挂接空卷。升级和回滚进行中不要替换已绑定的文件。
4. **激活后必须以「新归档产出且可独立恢复」收口**：升级激活完成后，除 `/api/health` 就绪外，必须确认生成新的 `deepsonar-*.sql.gz` 备份归档并在独立空库恢复核验通过，不能以容器已启动代替。

**受控维护边界**：

- **写入隔离与激活门禁**：普通 `/platform/claims/pause` 仅暂停领取且仍允许新任务入队，无法建立数据库备份的写入隔离。维护控制器在预检后先排空在途任务与未结算效果，再关闭旧数据库身份、校验备份并恢复/重建独立候选库（源库保持冻结）。目标服务与受管节点通过 preparing 校验后才激活；一旦激活或激活结果不明，禁止切回旧库。维护回滚后不得绕过 `resume-rollback` 直接调用 `claims/resume`。
- **可选参数与预检范围**：清理旧角色身份须显式附加 `--reset-role-identity`（PowerShell 为 `-ResetRoleIdentity`）并重新审批计划 hash；该操作仅清理角色 CLI 与项目 model，保留全局 model 与历史快照。`--nodes` / `-Nodes` 绑定受管 SSH 节点清单，旧源缺少维护契约时不能安全恢复远程节点。配置预检覆盖声明的 URL / 枚举、主密钥文件只读绑定与内容格式、已存凭据的 AES-GCM 认证，以及当前持久默认组合的 credential-first 选择，但不证明外部认证或上游模型可用性（详见部署说明）。
- **验证边界**：维护模块与入口已实现，单机/多节点常规升级及选定 11 项中断、排空、备份损坏与多节点恢复场景已通过演练；组合基线镜像的完整真机验收须按发布门禁单独记录，不能凭历史同 schema 测试或局部演练推定所有升级路径全量通过。完整参数、权限与恢复限制见 [受控升级](../deploy/README.md)，演练证据与命令见 [隔离演练](../deploy/UPGRADE_REHEARSAL.md)。
- **官方运行时镜像升版**：官方 runtime 镜像发布新版本（如 `0.1.38` → `0.1.39`）并完成 registry sync 后，镜像市场会展示新的 trusted digest。#691 起项目不再钉版本，新建 Job 自动按平台 channel 最新 trusted 解析并冻结 digest，已冻结的历史 Job 快照不受影响。

## 8. 常见问题

| 现象 | 排查与处理 |
|------|------|
| API 返回 401 | 开启鉴权后的预期行为；请配置控制台 API Token 或通过人类账号登录 |
| 登录 429 疑似全站共限 | 官方链路为浏览器 → Web（`:8080`）→ Scheduler。Web 以入站 TCP peer 覆写 `X-Forwarded-For`，Scheduler 默认只信 1 跳（`DEEPSONAR_TRUST_PROXY_HOPS=1`）。若在 Web 前新增未纳入 hop 策略的反代，所有浏览器会共用同一 IP 限流桶（20 次 / 5 分钟）。勿将 Scheduler HTTP 暴露公网；需真实客户端 IP 时应让 Web 直见浏览器，或由前级反代终止 TLS 后传递真实 peer |
| Silo healthcheck 长期 `starting` / `up` 卡住（多见于部分 Podman） | #726：`deploy.sh` / `deploy.ps1` 对 `compose up` 设有上限（`DEEPSONAR_COMPOSE_UP_TIMEOUT_SEC`，默认 `600` 秒），超时非零退出并打印脱敏后的容器状态、健康度、日志与版本。Podman 或 `DEEPSONAR_COMPOSE_DEPENDS_ON=started` 时附加 `docker-compose.podman-compat*.yml`（`service_started`），仍通过 PostgreSQL / Silo 真实探测与 `:8080/api/health` 门禁，不会误报成功；设 `healthy` 可强制沿用 `service_healthy`（与 #101 `silo-init` 拆词无关） |
| Scheduler 报 `BOOTSTRAP_ADMIN_PASSWORD_FILE_REQUIRED` / `BOOTSTRAP_ADMIN_PASSWORD_FILE_INVALID` / `BOOTSTRAP_ADMIN_PASSWORD_INVALID` | 空库缺少合规管理员密码文件；按 [登录](#登录) 准备秘密文件后重启，勿删 `deploy/.env` |
| Scheduler 不健康 | 运行 `./deploy/deploy.sh logs`，重点核查数据库密码、schema 版本、`change-me` 占位符与宿主机资源 |
| `real` 模式无 Docker 环境 | 核对 `docker-compose.real.yml` 覆盖层与 `docker.sock` 挂载 |
| 部署报 `DEEPSONAR_IMAGE_TAG` 或非 digest 平台镜像引用 | #740 已移除 tag 部署：删除 `DEEPSONAR_IMAGE_TAG`，从目标版本官方 GitHub Release 附件 `runtime-image-registry.json`（`platform` 段）或已合入该版 `release-writeback` 的默认分支 `deploy/.env.example` 填入 `DEEPSONAR_VERSION` 与三条 `DEEPSONAR_*_IMAGE` digest 引用（勿从滞后的 `vX.Y.Z` tag 快照 `.env.example` 或脚本报错提示打印的旧值复制）；保留原 `deploy/.env` 其余内容 |
| `real` 模式 helper 拉取失败 | 官方 `deepsonar-assets-helper:$DEEPSONAR_VERSION` 不存在时自动回退 busybox pin；自定义覆盖值必须是可达的不可变 digest，否则脚本 fail closed |
| Silo 拉取失败 | 官方 `deepsonar-silo:$DEEPSONAR_VERSION` 不存在时自动回退 `docker.io/pgsty/silo:RELEASE.2026-12-16T00-00-00Z`；自定义 `SILO_IMAGE` 覆盖仍有效 |
| `image-admission` 持续 `Restarting (1)` / 缺 scanner digest | 四个 `DEEPSONAR_{COSIGN,SYFT,TRIVY,CLAMAV}_IMAGE` 必须为 `@sha256:` digest；未设或留空使用官方默认 pin，填 tag 或非法值将拒绝启动 |
| `real` 模式无法新建 Job | 官方 digest 尚未准入或未拉取；前往镜像市场核对通道与版本状态 |
| 彻底清空所有数据 | 备份后手工执行 `docker compose … down --volumes`（操作不可恢复） |

## 9. 上线检查

- [ ] `deploy/.env` 与 `master.key` 无占位符且未提交 Git
- [ ] `DEEPSONAR_AUTH_REQUIRED=true`；空库使用部署密码文件初始化，曾用公开初始密码的旧账户已完成改密
- [ ] 已创建长期 API Token；外部事件 Token 限定单项目与 `tasks:write`
- [ ] `real` 模式：官方 base / audit 及所需专项镜像均为不可变 digest 且可拉取
- [ ] `real` 模式：`DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE` 为不可变 digest 且已由部署脚本预拉
- [ ] `SILO_IMAGE` 为官方 `deepsonar-silo` 或当前 pgsty 回退 tag，且已由部署脚本预拉
- [ ] 第三方准入扫描器均为 digest；未设时使用官方默认 pin，非法覆盖会阻止 `image-admission` 启动
- [ ] PostgreSQL / Silo / Scheduler / Image Admission / Web 均处于健康状态
- [ ] 升级或变更宿主编排前已用 `docker compose ... config` 核对实际生效的 Compose（含全部覆盖文件）与目标版本一致
- [ ] 已以当前受限运行角色产出新的 `deepsonar-*.sql.gz` 归档，并在独立空测试库完成恢复与样本/扩展/索引核验（不以容器已启动代替）

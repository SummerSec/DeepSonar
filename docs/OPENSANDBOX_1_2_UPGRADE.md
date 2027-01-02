<a name="opensandbox-12-upgrade-and-recovery-boundaries"></a>

# OpenSandbox 升级与恢复边界

> 状态：**源码已升级，受管资源声明预检、provision 失败诊断与 CI 日志分类已接入。当前全部 OpenSandbox 上游组件已成组同步至 `1.3.2`，见 [全组件 1.3.2 成组同步升级与验收](#全组件-132-成组同步升级与验收1693)；历史记录见 [1.3.1 升级与端口冲突验收](#server-131-升级与-linux-宿主端口冲突验收1645) 与 [1.3.0 兼容性验收](#正式版-130-兼容性验收1485)。** 历史验收、逐容器执行、远端、在线服务和原生平台的证据分别记录，不能据此推断现场故障原因。
> 同步日期：2027-01-02

**验证基线**：2026-11-01 的集成工作树（历史段），`1.3.2` 成组同步升级记录见下文（`2026-12-30`），不代表已发布或已在原生平台验证的部署。升级涉及 [IR-001](architecture/01-system-specification.md#ir-001-scheduler-runtime-adapter-与-model-gateway) 和 [IR-003](architecture/01-system-specification.md#ir-003-opensandbox-与-worker-node)，不改变 Scheduler 的恢复职责或执行权限。参见[运行时视图](architecture/06-runtime-view.md)、[部署视图](architecture/07-deployment-view.md)和[安全视图](architecture/10-security-and-trust-boundaries.md)。

## 全组件 1.3.2 成组同步升级与验收（#1693）

本单依据[官方 release-1.3.2 发布清单](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.2/docs/releases/1.3.2.yaml)（发布时间 `2026-12-30T05:53:12Z`，`gitCommit` `5a15f6d21dc4d1444f729fe10cd76146b1ba689f`，已包含纯 IPv4 宿主机修复提交 `0b51b7509e`），将 SDK、Docker Server、外置 Kubernetes Server、`execd` 与自定义 `deepsonar-egress` 基底全部成组同步至 `1.3.2`，并移除 [`opensandbox-version.ts`](../packages/runtime-sandbox/src/opensandbox-version.ts) 中 `#1645` 冻结的过渡分裂基线。

**已验证镜像摘要与依赖**（五项上游组件与定制 Egress 镜像均按不可变 digest 锁定）：

| 组件 | 引用 / 多架构 OCI 索引摘要 | `linux/amd64` manifest 摘要 | `linux/arm64` manifest 摘要 |
| --- | --- | --- | --- |
| SDK（npm） | `@alibaba-group/opensandbox@1.3.2`（锁文件新增 `jose@5.10.0`） | — | — |
| Docker / 外置 K8s Server | `docker.io/opensandbox/server@sha256:cff8e19f0c7ecc9af5e483fc913b311a238b907b5ff567f1a43a59bf84b4f4d9` | `sha256:f51989d52bf55b4546c548986bf0e29d660b5a84fd108d42406a093428e2aa5f` | `sha256:98f64b27d3bfe3c0f2c6b1fc6cd0f419c90023c718e719da6745152e50167520` |
| `execd` | `docker.io/opensandbox/execd@sha256:4272b5446dc12cf8a8911bc0cd9a412fe2b167bf57f3bfec6bb188f132b50d5e` | `sha256:24e27512cd4967c3f4f4da75497f0f58eba4f19239f1d83747c1c031375c2392` | `sha256:bd5a85e51cc4335ea8b353456ff82632c6cb9dfa623134bae85fbc4053f63aed` |
| `egress` 官方上游基底（`FROM`） | `docker.io/opensandbox/egress@sha256:7fb5d003d625bf2c6958c27a634ce4a958a3f330d62ff0d40028fec35d64e7dc` | `sha256:2aa390dc6ef791447255bea1c401c65d90a0bf59a9f492a1049df7a40e9aff10` | `sha256:5fc31c26df9bbe4877e02940df98f130de0d3e095836c24849015dde122daa94` |
| 定制 `deepsonar-egress`（[构建 52698888723](https://github.com/SummerSec/DeepSonar/actions/runs/52698888723)） | `ghcr.io/summersec/deepsonar-egress@sha256:c540e0ee555c60129be9d5ef5c6c905ec64eb931ee207d21cba2ba8724d1a71f` | `sha256:43db4ff90c2900b856cdf647e42d92fdee49553c4e9ce17c6043e254c80ee222` | `sha256:8da5ae3e8e05a9b85414ae06450c532ce655ff1aadd638e7a5f6114d140f7a87` |

**变更要点与兼容垫片保留结论**：

- **Egress 构建层适配**：上游 `opensandbox/egress` `1.3.2` 在镜像构建末尾移除了 `python3-pip`，[Dockerfile.opensandbox-egress](../deploy/Dockerfile.opensandbox-egress) 在 `--require-hashes` wheel 安装 `RUN` 层内临时安装并在同层清理 `python3-pip`。上游 `requirements-mitmproxy.txt` 仍固定 `mitmproxy==11.0.2`、`h2==4.1.0`、`hyperframe==6.0.1`（CPython 3.10/3.11），`requirements-egress-extra.txt` 维持现有版本（未顺带升级 `curl-cffi`）。
- **#1691 / #1692 垫片保留**：上游 `1.3.2` 的 `networking.py` 已在 `create_container` 与 `sidecar_container.start()` 捕获不支持的 IPv6 sysctl 错误并去掉 `sysctls` 重试；但 [ipv6_support.py](../deploy/opensandbox/ipv6_support.py) 仍承载 `#1833` 的 `put_archive` tar 尾部补零裁剪垫片、`#1994` 的 Podman `kill` 409 兼容垫片与纯 IPv4 内核校验（`ipv6-pinned.test.py` 回归覆盖），[redirect.py](../deploy/opensandbox/egress/redirect.py) 仍保护纯 IPv4 下的 `ip6tables` / `nft` 重定向跳过逻辑，因此本单保留上述两个垫片。
- **守卫收敛**：[`opensandbox-version.ts`](../packages/runtime-sandbox/src/opensandbox-version.ts) 移除 `FROZEN_ISSUE_1645_SPLIT` 与 `{ aligned: false; frozenBaseline: "issue-1645" }` 返回分支，并新增 `RETIRED_UPSTREAM_DIGESTS` 防止在统一新版本下残留 `1.3.0` / `1.3.1` 历史摘要。

**验证与未验证边界**：

- **已核实范围**：官方 `release-1.3.2` BOM、Docker Hub 多架构摘要、GHCR `deepsonar-egress` 多架构索引及构建 [52698888723](https://github.com/SummerSec/DeepSonar/actions/runs/52698888723) 已核实；三份部署 TOML 与四份测试夹具已同步为新 `execd` 与 `deepsonar-egress` 摘要；四份 Compose 文件共 7 处 Server 引用已统一为 `1.3.2`。[`platform-upgrade-opensandbox.integration.test.mjs`](../deploy/platform-upgrade-opensandbox.integration.test.mjs) 已新增 `main 1.3.1`（旧 `execd` 与 `egress`）→ `1.3.2` 三项真实锁定镜像 → 分阶段回退 `main 1.3.1` 非空 SQLite 卷用例，并在 `gate-db-core`（`linux/amd64`）执行；Linux CI 门禁以 PR `#2005` 最终 head SHA 的 GitHub Actions 结果为准。
- **未验证范围**：`linux/arm64` 非空 SQLite 卷升级与回退、独立双架构纯 IPv4 宿主对照矩阵、Kubernetes / Kata 实机集群、Windows、Podman 实机、生产部署及真实模型试验均未在本单实测；`#1693` 保持开放跟踪剩余验收，不得据此推断生产或外部平台已通过验证。

## Server 1.3.1 升级与 Linux 宿主端口冲突验收（#1645）

本单仅将 Docker 路径默认 OpenSandbox Server 不可变镜像引用升级至[官方 release-1.3.1 发布清单](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.1/docs/releases/1.3.1.yaml)（`gitCommit` `32f4a2d710abb3f07c7439281514cb2ee5bac5ee`，纳入上游 [#3424](https://github.com/opensandbox-group/OpenSandbox/pull/3424) 的 Docker egress sidecar 宿主端口发布冲突换端口重试修复）。外置 Kubernetes Compose（[docker-compose.opensandbox.k8s.yml](../deploy/docker-compose.opensandbox.k8s.yml)）因本单未验证真实 K8s / Kata 集群而继续固定在 1.3.0，另单验收后再升级。SDK（`1.3.0`）、`execd`（`1.3.0`）、自定义 `deepsonar-egress` 镜像、Scheduler 任务重试/重放/结算策略、`#1309` 范围与生产部署均不改动。

**已验证镜像摘要与上一镜像引用**（涉及四处 Docker 路径默认引用：[opensandbox-version.ts](../packages/runtime-sandbox/src/opensandbox-version.ts)、[docker-compose.opensandbox.yml](../deploy/docker-compose.opensandbox.yml)、[docker-compose.opensandbox.prod.yml](../deploy/docker-compose.opensandbox.prod.yml) 与 [docker-compose.worker.yml](../deploy/docker-compose.worker.yml)；[docker-compose.opensandbox.k8s.yml](../deploy/docker-compose.opensandbox.k8s.yml) 保持下表 1.3.0 引用不变；下表 1.3.0 摘要仅表示上一镜像引用，不代表带现有持久卷数据的已验证回退路径）：

| 角色 | 多架构 OCI 索引摘要 | `linux/amd64` manifest 摘要 | `linux/arm64` manifest 摘要 |
| --- | --- | --- | --- |
| 当前 Docker 默认（1.3.1） | `docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985` | `sha256:c34746cdd4abe7e8081d99f19adcf41469c45b8d3618891f90fa8bb952b7eda4` | `sha256:429170a3f2524b041e4cee993b1f00e3e50aa6a270fcfafd4696250ff7a3e7cc` |
| 上一镜像与外置 K8s 引用（1.3.0） | `docker.io/opensandbox/server@sha256:7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160` | `sha256:9ed70dca26d7872628683b650f614e5c44e927dcab5d242c2747d7848ff6608d` | `sha256:743f743d3f898f5bae6ca6df9c560d3f65e2e57332b99b59c33a904750d8f18b` |

**Linux 双架构隔离对照**：[Actions 对照 49494864291](https://github.com/SummerSec/DeepSonar/actions/runs/49494864291)（试验提交 `7a8a9a0d45f770bcc129ba4094956cb694e5ccb9`，原生 `ubuntu-24.04` `x86_64` 与 `ubuntu-24.04-arm` `aarch64`，各版本使用全新隔离卷，不含既有持久化 SQLite 数据）使用普通多架构测试容器（`docker.io/library/busybox@sha256:fc6dddc4c44b1bfe37f41cae8e67d1693828e8f42a91862816d7953e2c9d3f23`）、仓库固定 `execd` 与 `deepsonar-egress` 镜像及合成窄端口窗口（`43200–43300`），四组结果如下：

| 场景（amd64 / arm64 均实测） | 1.3.0 | 1.3.1 |
| --- | --- | --- |
| 三份部署 TOML `load_config`（仅静态解析，不代表 K8s/Kata 实机）、非法 gateway 拒绝、`resource-preflight.py`、`/health` 与 `management-health.py` | 通过 | 通过 |
| 基线 `busybox` + DNS `networkPolicy` 创建与删除清理 | HTTP 202 → `Running`，删除后 0 残留 | HTTP 202 → `Running`，删除后 0 残留 |
| 瞬态宿主端口冲突（占满 `43200–43300` 并在首次冲突日志后释放） | HTTP 500（`port_bind_conflict=1, retried=0`），0 残留 | HTTP 202 → `Running`（`port_bind_conflict=1, retried=1`），仅 1 个 sidecar，删除后 0 残留 |
| 持续宿主端口冲突耗尽（全程占满 `43200–43300`） | HTTP 500（`port_bind_conflict=1, retried=0`），0 残留 | HTTP 500（`port_bind_conflict=3, retried=2`），失败 sidecar 与受管卷均清理归零 |
| 镜像拉取失败（不可达回环 digest）与服务启动失败（坏配置）日志分类 | 分别命中 `image_pull_failed` / `service_startup_failed`，白名单输出无泄露 | 分别命中 `image_pull_failed` / `service_startup_failed`，白名单输出无泄露 |

**CI 日志白名单分类输出**：[日志分类脚本](../agent-harness/opensandbox/classify-opensandbox-logs.mjs)（单测 [classify-opensandbox-logs.test.mjs](../agent-harness/opensandbox/classify-opensandbox-logs.test.mjs) 接入 `ci.yml` 的 `docs-freshness`）明确区分 `port_bind_conflict`（含 `retried` 计数）、`image_pull_failed`（排除冷缓存 `action=inspect image` 404）与 `service_startup_failed`；文本与 JSON 两条输出均严格仅序列化白名单分类、受控固定错误码、有限计数与受控容器状态，不输出任何匹配原行、自由文本错误片段、原始 HTTP 流量或凭据（含结构化 JSON 引号键名与不透明错误字段合成回归）。已在 [ci.yml](../.github/workflows/ci.yml)、[reverse-runtime.yml](../.github/workflows/reverse-runtime.yml) 与 [release.yml](../.github/workflows/release.yml) 的 OpenSandbox 失败诊断步骤替换原始日志转储。

**上一镜像引用、持久化边界与回退条件**：上表 1.3.0 摘要是**上一镜像引用**，不是带现有数据的已验证回退路径。生产（`docker-compose.opensandbox.prod.yml`）与远程 Worker（`docker-compose.worker.yml`）均挂载 `opensandbox-data:/var/lib/opensandbox` 持久化 OpenSandbox SQLite，而本单双架构对照试验中各版本均使用全新隔离卷；1.3.1 纳入上游 [PR #3304](https://github.com/opensandbox-group/OpenSandbox/pull/3304) 的原子快照表迁移变更，属于持久状态边界。仅当 Docker Compose 配置、健康检查、清理或上游兼容出现回归时执行回退，并必须严格区分两条路径：（1）完整回退须先停领并排空在途工作、对账未知创建，**恢复升级前经验证的 SQLite 一致性备份状态**，再将四处 Docker 默认 Server 引用切回上表 1.3.0 不可变摘要（外置 K8s Compose 本身保持在 1.3.0）；（2）**严禁将「用 1.3.0 镜像直接读取已由 1.3.1 迁移的持久卷」、只换镜像、清库或改写历史 Job 快照当作回退方案**（1.3.0 读取 1.3.1 已迁移非空卷未验证）。若后续推荐生产或远程 Worker 采纳 1.3.1，必须先用携带既有 SQLite 状态的可丢弃副本独立验收升级与备份恢复流程。本轮未验证含既有 SQLite 状态的升级与备份恢复、生产升级、真实模型、Windows/Podman 实机及 Kubernetes/Kata 集群运行。

### 后续成组同步升级约束（#1693）

`#1693` 已将 SDK、Docker Server、外置 K8s Server、`execd` 与 `deepsonar-egress` 基底全部成组同步至官方 `1.3.2` 并移除 `#1645` 冻结过渡基线。由 [`opensandbox-version.ts`](../packages/runtime-sandbox/src/opensandbox-version.ts) 的 `assertOpenSandboxUpstreamVersionsAligned` 与 [`opensandbox-deploy.test.ts`](../packages/runtime-sandbox/src/opensandbox-deploy.test.ts)（接入 `pnpm ci:unit:runtime-sandbox`）继续强制执行全五项对齐：

- **禁止再次单升单个上游组件**：只要后续改动触及 SDK、Docker Server、外置 K8s Server、`execd` 或 `deploy/Dockerfile.opensandbox-egress` 的 `FROM` 基底（`OPENSANDBOX_EGRESS_BASE_IMAGE`）中的任意一项，CI 门禁即要求全部五项同步升级到同一官方 BOM 版本，并拒绝在统一新版下继续引用 `1.3.0` / `1.3.1` 历史摘要（`RETIRED_UPSTREAM_DIGESTS`）或让 Docker 与 K8s Server 摘要漂移。仅更新 `deepsonar-egress` 自研审计层而未改 `FROM` 基底的改动不受阻断。
- **后续升级前置**：后续升级上游 `OpenSandbox` 新正式版时，继续按官方 BOM 一次性成组升级全部组件、重构建并验收集成后的 `deepsonar-egress`，并在必要时扩充 `RETIRED_UPSTREAM_DIGESTS`。
- **维护升级控制器前置能力**：[`platform-upgrade-opensandbox.mjs`](../deploy/platform-upgrade-opensandbox.mjs)、[`platform-upgrade-maintenance-host.mjs`](../deploy/platform-upgrade-maintenance-host.mjs) 与 [`platform-upgrade-nodes.mjs`](../deploy/platform-upgrade-nodes.mjs) 已同步覆盖 `OPENSANDBOX_SERVER_IMAGE`、`[runtime].execd_image`（`OPENSANDBOX_EXECD_IMAGE`）与 `[egress].image`（`OPENSANDBOX_EGRESS_IMAGE`）的本地及远程 Worker 预拉、配置改写、容器内实时校验与逐字节回滚。

### 维护升级中的 OpenSandbox Server 自动同步与回滚

受控维护升级控制器（[platform-upgrade-opensandbox.mjs](../deploy/platform-upgrade-opensandbox.mjs)、[platform-upgrade-maintenance-host.mjs](../deploy/platform-upgrade-maintenance-host.mjs) 与 [platform-upgrade-nodes.mjs](../deploy/platform-upgrade-nodes.mjs)）现已纳入 Docker 受管 OpenSandbox Server、`[runtime].execd_image` 及 `[egress].image`（本地 Compose `opensandbox` 服务及其挂载的 `config.toml`，以及受管远程 Worker 的 `opensandbox` 服务与 generation overlay），无需额外手动执行全量 Compose 重建或修改 `deepsonar.registry/v2` 目录 schema：

- **权威目标来源与作用域**：`plan` 从已拉取并通过摘要校验的目标 `DEEPSONAR_SCHEDULER_IMAGE` 在无网只读容器内读取 `/app/packages/runtime-sandbox/dist/opensandbox-version.js` 导出的官方 `OPENSANDBOX_SERVER_IMAGE`（仅接受 `docker.io/opensandbox/server@sha256:<64 hex>`）、`OPENSANDBOX_EXECD_IMAGE`（仅接受 `docker.io/opensandbox/execd@sha256:<64 hex>`）与 `OPENSANDBOX_EGRESS_IMAGE`（仅接受 `docker.io/opensandbox/egress@sha256:<64 hex>` 或 `ghcr.io/summersec/deepsonar-egress@sha256:<64 hex>`），并与当前实际运行容器的 `Config.Image` 及容器内实时 `/etc/opensandbox/config.toml` 原文字节（含 `[runtime].execd_image`、`[egress].image` 与 SHA-256）比对（即使管理员升级前已 `git pull` 更新默认 Compose 模板或仅修改 `[runtime].execd_image` / `[egress].image` 的宿主机 `config.toml`，仍以运行容器镜像与实时挂载字节识别变更；若宿主机文件还修改了其他配置项而无法证明等价，直接拒绝切换）。`AGENT_MODE=fake`、非 `opensandbox` provider、未包含 `opensandbox` 服务的 Compose 布局及外置 Kubernetes（`OPEN_SANDBOX_KUBERNETES=1` / `docker-compose.opensandbox.k8s.yml`）显式不纳入自动同步。
- **配置边界与静默覆盖禁止**：进程环境中导出的 `OPENSANDBOX_SERVER_IMAGE`、`OPENSANDBOX_EXECD_IMAGE` 或 `OPENSANDBOX_EGRESS_IMAGE` 在升级前直接拒绝；`.env` 重复或非规范赋值拒绝；`.env` 或 `config.toml` 中自定义私有镜像、可变标签、运行容器与 `.env` 不一致、宿主机 `config.toml` 与运行容器字节在 `[runtime].execd_image` 与 `[egress].image` 之外存在任何差异（不合成回滚备份）、缺少唯一 `/var/lib/opensandbox` 持久化挂载或唯一非符号链接 `/etc/opensandbox/config.toml` bind 挂载、未参数化 `OPENSANDBOX_SERVER_IMAGE` 的 Compose、或受管远程 Worker 存在不受支持/与运行容器不一致的 `execd` / Egress 配置，均在停服前于 `plan.blocking_errors` 中 fail closed，不静默覆盖运维自定 pin。
- **预拉、停机备份、预检启动与回滚恢复**：分别跟踪 `serverChanged`、`execdChanged` 与 `egressChanged`（`configChanged = execdChanged || egressChanged`），当任意一项变更（`changed=true`）时执行变更流程；即使三者摘要均一致（`changed=false`），`prepareIdentity` 仍会在暂停领取前检查本机缓存并预拉缺失的 Server、`execd` 或 Egress 不可变摘要（`#1838` / `#1841`）；三者均一致时跳过停机、备份与容器重建，但若宿主机只读挂载的 `deploy/opensandbox/ipv6_support.py` 有更新（如 `#1843` / `#1833` 的进程内启动与 `put_archive` 尾部补零裁剪垫片），维护人员须在确认无活动沙箱的停机窗口显式 `--force-recreate` 重建 `opensandbox` 容器使其生效；同时在 `verifyPreparing` / `verifyActive` / `resumeRollback` 复核容器摘要、`management-health.py` 与容器内实时 `[runtime].execd_image` / `[egress].image`：
  1. `prepareIdentity` 在暂停领取前分别检查本地镜像缓存并按变更面预拉目标 Server、`execd` 与/或 Egress 不可变摘要，并对受管远程 Worker 执行只读 `inspect-source` 绑定每节点实际运行中的 Server / `execd` / Egress 摘要与配置 SHA-256（不假定节点使用旧 Scheduler 默认值），拉取或核验失败不打扰现网业务；
     远程 Worker 的现有 Server 与目标不同且有数据卷时，首次准备身份还会用本机缓存的辅助镜像只读试打包，检查压缩后 64 MiB 上限及归档清单。失败时不暂停领取或停服。试打包结果丢弃，不能替代停机后的实际备份。若正式捕获失败，按[部署视图](architecture/07-deployment-view.md)核验本代失败回执和未切换的原实例，不能根据缺少归档推断可以回滚。若部分节点已按失败回执恢复，同代重试要核验这些节点的恢复完成记录和运行实例，避免重复重建。
  2. `fence` 在停止平台业务服务后，在容器内复用鉴权只读 `GET /v1/sandboxes` 分页核查确认无活动/未知状态沙箱（仅忽略 `Terminated` / `Failed`，未知状态 fail closed），若 `configChanged=true` 则在停机前直接采集并持久化运行容器实际挂载的 `/etc/opensandbox/config.toml` 原始字节（核验 SHA-256 及与宿主机文件仅 `[runtime].execd_image` / `[egress].image` 差异等价），随后停止 `opensandbox`；
  3. `backup` 在确认 `opensandbox` 已停止后，若 `serverChanged=true` 则以无网只读容器只读挂载 `/var/lib/opensandbox` 打包至 `.upgrade/opensandbox-data-<generation>.tar.gz`（私有权限）并在 `verifyBackup` 校验 SHA-256、非符号链接与 `tar -tzf` 路径安全（拒绝绝对路径与 `..`）；若 `configChanged=true` 则直接备份未改动的原始宿主机 `config.toml` 字节或停机前从运行容器采集的原始字节至 `.upgrade/opensandbox-config-<generation>.toml` 并校验 SHA-256、`[runtime].execd_image` 与 `[egress].image`（仅 `execd` / Egress 配置变更时跳过 SQLite 卷打包，严禁从改动后的宿主机文件合成回滚备份）；
  4. `configurePreparing` / `startPreparing` 按变更面写入 `.env` 的 `OPENSANDBOX_SERVER_IMAGE` 并以原子临时文件替换（保留注释、权限与换行符，拒绝符号链接）重写宿主机 `config.toml` 的 `[runtime].execd_image` 与/或 `[egress].image`，不带 `--no-deps` 与 `--wait` 以 `--force-recreate` 启动 `opensandbox`（同步以目标镜像执行 `opensandbox-resource-preflight`、切入新 `config.toml` inode 并兼容 Podman），轮询核验 `Config.Image`、`management-health.py` 与容器内 `/etc/opensandbox/config.toml` 的实时 `[runtime].execd_image` 与 `[egress].image` 后再启动业务服务；
  5. `rollbackPreparing` 停止目标 `opensandbox`，按变更面分别恢复 `.upgrade/opensandbox-data-<generation>.tar.gz`（在目标卷同文件系统临时暂存目录完成解包、磁盘写权限实测与 SQLite `PRAGMA integrity_check` 校验后才执行同文件系统逐条切回；目标可能已启动但缺已验证备份，或暂存解包/SQLite 校验失败时 fail closed，保持原卷原样与停机；切回中途失败时回移原条目，仅在全部原条目确认移回后才以 `rmdir` 移除 `.deepsonar-restore-prev-*`，若回移同样失败则保留该目录与原文件字节并持续阻断后续启动与恢复）与 `.upgrade/opensandbox-config-<generation>.toml`（SHA-256 校验后原子写回原 `config.toml` 字节，缺已验证配置备份时 fail closed），随后将 `.env` 的 `OPENSANDBOX_SERVER_IMAGE` 显式写回 `sourceImage`（若变更）并以 `--no-start --force-recreate` 重建停机容器；`resume-rollback` 按 `sourceImage`、`sourceExecdImage` 与 `sourceEgressImage` 重启并核验就绪，源代激活后的前向修复若容器已按源摘要与源配置运行则不再覆盖现网卷数据或无故重建；
  6. 受管远程 Worker 停机前通过 `inspect-source` 核验每个节点实际运行的 Server、`execd`、Egress 摘要和原始配置字节。停机后，`prepare` 在 `.upgrade/<generation>/` 保存 `opensandbox-config-source.toml` 和 `opensandbox-config-backup.json`。卷回执区分 `backup`、`unchanged`、`no_volume`、`fresh`，Server 变更且有持久卷时保存 `opensandbox-data.tar.gz`。
  7. 上述备份和回执落盘后，远端才检查缓存并拉取目标 `execd` 与 Egress。拉取成功后为 `opensandbox` 和 `opensandbox-resource-preflight` 生成目标 Server 覆盖配置，只读挂载 `opensandbox-config.toml`，不改写原文件。先执行预检，再启动并核验运行镜像与挂载。
  8. 远端拉取失败后，同代重试按维护主机停机前保存的每节点配置摘要、`execd` 和 Egress 来源重新校验，拒绝与预检不符的本地备份。选择标准回滚时，先确认原依赖可用，再按每个节点停机前绑定的配置摘要恢复原始字节。卷恢复使用暂存目录校验 SQLite 后逐条切回，未完成时保留 `.deepsonar-restore-prev-*` 与原文件并停机。已有升级目录时缺少必要回执就拒绝恢复，已准备的代次不得从当前现场补造备份。未建立升级目录的节点仍须核实源镜像和配置。详见 [Worker 回滚说明](../deploy/README.md)。

| 注意力成本 | 自动处理 | 保留给人的判断 |
| --- | --- | --- |
| 升级后 OpenSandbox Server、`execd` 与 Egress 对齐与回滚 | 维护与自动补丁升级同步预拉 Server/`execd`/Egress 摘要、验活停机、按变更面打包 `/var/lib/opensandbox` 与备份 `config.toml`、切换 `OPENSANDBOX_SERVER_IMAGE`、`[runtime].execd_image` 与 `[egress].image`、执行资源预检/健康/容器内实时配置校验，失败按备份完整回退；不新增配置项、通知或人工确认步骤 | 自定义私有镜像 pin、宿主机 `config.toml` 三向漂移、外置 Kubernetes 集群升级与排空受阻时的运维处置 |

**验证范围与边界**：离线单测与受控生命周期回归见 [platform-upgrade-opensandbox.test.mjs](../deploy/platform-upgrade-opensandbox.test.mjs)、[platform-upgrade-opensandbox-host.test.mjs](../deploy/platform-upgrade-opensandbox-host.test.mjs) 与 [platform-upgrade-nodes.test.mjs](../deploy/platform-upgrade-nodes.test.mjs)（接入 `pnpm ci:unit:platform-upgrade-maintenance`），覆盖 `.env` 与 TOML 规范校验、作用域排除、`git pull` 后 Server/`execd`/Egress 版本差识别、仅 `execd` 与仅 Egress 变更路径（跳过 SQLite 打包并完成 `config.toml` 同步/回滚）、真实 `python3` 本机 HTTP 分页探针与脱敏、真实 `python3`/`sqlite3` 暂存恢复（中途截断/只读/损坏 SQLite/符号链接/未完成切回均保原卷不变）、回滚停机保护，以及远程 Worker 预检/备份恢复/`execd` 与 Egress overlay 同步与回滚/缺回执与缺目录阻断/镜像校验。真实 Docker 隔离非空 SQLite 卷 `1.3.0 → 1.3.1 + config.toml execd/Egress 同步 → 失败恢复保原卷 → 暂存回退 1.3.0 与原 config.toml` 回归见 [platform-upgrade-opensandbox.integration.test.mjs](../deploy/platform-upgrade-opensandbox.integration.test.mjs)（接入 `pnpm ci:integration:platform-upgrade`，在 `gate-db-core` 的 `DEEPSONAR_FENCE_PG_TEST=1` 隔离 Docker 中执行）。上述回归不代替 Windows、Podman 或生产实机升级与回滚验收，最终工程验收以对应 SHA 的 GitHub Actions 为准。

**独立 SDK 的历史来源**：同级工作树 `DeepSonar-opensandbox-1.2` 使用分支 `agent/opensandbox-1.2-upgrade`，基于 2026-11-01 的干净 main 提交 `e219b53f1e4101b1b64fc97537c15f8eb582d87f`。

该工作树仅从混合提交 `7f9241f2373bb25f73f230ab7580eab19803678d` 移植了 SDK、版本固定、配置、测试和 OpenSandbox 文档相关的改动。未引入更早的提交历史，也未引入 Plan、Finding 研究、授权或 Pi 打包方面的改动。此范围不适用于后续集成工作树。

## 正式版 1.3.0 兼容性验收（#1485）

[1.2.0 固定基线](https://github.com/SummerSec/DeepSonar/commit/33987c979e381979a3fc0cec83a2d7f0348f2d2c)和[正式版 1.3.0 发布清单](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/docs/releases/1.3.0.yaml)成组对照。

[SDK 依赖](../packages/runtime-sandbox/package.json)与[锁文件](../pnpm-lock.yaml)固定安装版本及完整性。[版本定义](../packages/runtime-sandbox/src/opensandbox-version.ts)固定 server、execd、egress 的 OCI 索引摘要。

[Actions 对照](https://github.com/SummerSec/DeepSonar/actions/runs/48560771026)绑定试验提交 `470cf944c161a8154d7269f779553d340a75b519`，作业日志记录实际架构、平台镜像摘要与结果。

| 独立对照 | Linux amd64 | Linux arm64 |
| --- | --- | --- |
| 1.2.0 | 通过 | 通过 |
| 1.3.0 | 通过 | 通过 |

四组均用隔离 Docker Compose、自有 HTTP 服务和合成域名，验证鉴权 List、创建与就绪、空 TTL、普通命令退出、PTY 正常退出与 Ctrl-C、2 MiB 文件往返、DNS 策略拒绝和销毁无残留。两版镜像均通过 Docker 与 Kubernetes 配置解析，但未运行 Kubernetes/Kata 集群。DNS 模式验收不证明 IP 层过滤。未验证 Windows、Podman、生产部署、真实模型、DNS sidecar 就绪超时边界及非空 SQLite 原地降级。

实际收益是 [SDK #2914](https://github.com/opensandbox-group/OpenSandbox/pull/2914)：合成服务只返回部分输出且无终态时，1.2.0 的前台调用误报成功，1.3.0 拒绝。两版各只发送一次命令；合成未确认创建请求也各发送一次。调度器仍不自动重做未知创建结果。默认部署没有启用 secure-access 签名、Fast Sandbox 或流量录制。#1309、#1432 的缺口仍未解决。#1473 的失败分类、重跑来源和恢复比例见[逐次诊断](architecture/09-interface-specs.md#按执行归因与恢复统计2092)；本项不改变既有安装的端口范围。

1.3.0 的上游默认值会让 execd 成为 init。三个部署配置显式设为 `execd_run_as_init = false`，保持原进程行为。现有 direct ingress、DNS egress、权限与历史 Job 快照不改写。

### 就绪超时对齐与私有凭据 PTY 探活

- **沙箱创建就绪超时**：`OpenSandboxSdkClient.create` 不再沿用 SDK 默认的 30 秒固定上限，改为传入由 `resolveOpenSandboxReadyTimeoutSeconds(provisionTimeoutSec)` 推导的有界 `readyTimeoutSeconds`（默认 90 秒，上界随冻结 `provisionTimeoutSec` 收口），避免多沙箱并发启动时因 30 秒健康检查窗口过窄触发 `READY_TIMEOUT`。
- **Egress 侧车就绪窗口**：三份部署模板（`deploy/opensandbox/config.toml`、`config.k8s.toml`、`config.k8s.external.toml`）将 `readiness_timeout_seconds` 从 `30.0` 放宽至 `60.0`，降低并发冷启动时 egress 侧车被过早判失败的概率。
- **私有文件协议 PTY 通道探活与握手重试**：`waitForSandboxReady` 在校验普通 `/command` 通道后额外执行只读 PTY 通道探活（`runAsync("true", { pty: false })`），确认 execd 双通道就绪再进入私有凭据写入；`runPrivateFileProtocol` 仅对 `host.runAsync` 进程握手建连阶段的瞬时传输失败执行有界退避重试（50/100/200/400/800ms），`process.write` 发出凭据后仍严格 fail closed、未知外部效果不自动重放（保持 `#1309` 边界不变）。回归覆盖 `packages/runtime-sandbox/src/private-job-files.test.ts` 与 `opensandbox-sdk-client.test.ts`（`pnpm ci:unit:runtime-sandbox`）。

**回退条件**：就绪、PTY、文件往返、DNS 策略、回收或未知效果守卫出现回归时，停止推进。回退前必须停领并排空受影响工作，单独对账未知创建；保留原配置、原 SDK 与三个原镜像摘要，并验证升级前 SQLite 一致性备份可以恢复。1.3.0 会给上游快照表增加 `mode` 字段。未验证 1.2.0 可以直接复用升级后的非空库。不得把只换镜像、清库或改写 Job 快照视为回退。对照试验不代替最终提交的全量门禁，也不授权部署。

## 创建熔断与鉴权管理探测（#1119 / #1046）

Dispatcher 在真实 provision 的失败出口独立记录服务故障。受控诊断中的 `stage=create`、未取消的 HTTP 5xx，以及 `Failed to create directory /opt/opensandbox in sandbox: 500 ...` 错误形状会计入现有 create 熔断。目录故障和结构化服务故障分别投影为固定码 `SANDBOX_CREATE_DIRECTORY_FAILED`、`SANDBOX_CREATE_SERVER_ERROR`，状态、指标与暂停日志只保存固定分类。正常 Job 错误和既有诊断审计继续通过原入口读取。

主线集成提交 `d6997ce3b13a65b6c000316da83bad9fef5d71a0` 合入后，半开恢复由观察到半开的进程在 claim 数据库锁内按全部 claimed/provisioning 工作计数，独立限制一个创建名额，全局配额不限时仍生效。出站创建前再次核验 episode，过期准入使用 `provision_admission_deferred` 重新等待，并保留原效果的 `never_started` 证明及真实创建失败重试额度。

当前 episode 的成功探针关闭熔断并恢复初始冷却。当前半开探针失败时重新打开，下一次冷却翻倍至配置上限，默认依次等待 30、60、120、240、300 秒，随后维持 300 秒。普通失败与旧 episode 的迟到结果计入窗口，但不触发半开冷却倍增。进程内状态的多副本与重启边界见[运行时视图](architecture/06-runtime-view.md#默认不限的调度配额1123)。

熔断策略由 Scheduler 的 `config.ts` 在启动时读取环境变量。空值采用默认值，其余值必须是范围内的正整数，最大冷却须大于等于初始冷却。非法显式输入阻止正常启动，报错只含字段名和范围。离线升级预检使用正值兜底并将字段加入现有 `configInputErrors`，由原预检入口报告阻塞错误。配置生效需要重新启动 Scheduler，进程状态随重启重建。

| 环境变量 | 默认值 | 允许范围 |
| --- | --- | --- |
| `OPENSANDBOX_CREATE_CIRCUIT_FAILURES` | 2 次 | 1–100 次 |
| `OPENSANDBOX_CREATE_CIRCUIT_WINDOW_SECS` | 300 秒 | 1–3600 秒 |
| `OPENSANDBOX_CREATE_CIRCUIT_COOLDOWN_SECS` | 30 秒 | 1–300 秒 |
| `OPENSANDBOX_CREATE_CIRCUIT_MAX_COOLDOWN_SECS` | 300 秒 | 1–300 秒，且不小于初始冷却 |

零值按非法配置拒绝。部署者通过现有 Scheduler 进程环境注入这些参数。

`opensandbox-create-circuit.test.ts` 覆盖连续失败退避上限、旧 episode、恢复后重置，以及既有单名额与出站拒绝。`usage-limit-config.test.ts` 覆盖默认/显式正值、零/负数/小数/越界输入、离线预检与冷却关系校验。

`job-rerun.integration.test.ts` 在隔离 PostgreSQL 内调用 `dispatch-create-circuit.fixture.ts` 的组合回归，以真实 Dispatcher → 真实 OpenSandboxRunner → 受控 client create 500 → 原 callback/审计/Attempt 引用/失败计数 → 停止后续 claim 的路径验证普通窗口和失败半开的退避，并核对健康 List 不关闭熔断、pending Job 无 Attempt、已尝试 create 的效果保持 `unknown` / `never`。该组合路径只替换上游 client 和既有 runner 实例的 provision 方法，失败通过实际出口记录。

Actions 实际调用 `pnpm ci:unit:runtime-cleanup`（`gate-runtime`）、`pnpm ci:unit:finding-protocol`（`gate-contract`，含 `usage-limit-config.test.ts`）和 `pnpm ci:integration:recovery`（`gate-db-core`）。配置回归也收录在现有 `pnpm ci:unit:dispatch-limits` 入口，另验文档、既有 dispatch-limits PG 组合与适用运行时专项。该项本地验证仅静态核对和 `git diff --check`，整合结果以对应提交的 Actions 记录为准。

熔断计数与重放权限分别判断。无会话、无句柄和 HTTP 500 均不构成无副作用证明。调用过 runner 的不确定结果继续记 `unknown`，自动重试仍要求当前 owner 和原有的显式 `never_started` / `external_effect=false` 证据。取消和普通配置错误不进入新增服务故障分类。

议题 #1119 的方案 A 已补齐平台工程缺口。

P1-3 要求的 OpenSandbox/execd 上游现场原始日志仍待外部提供，当前可读来源为正常 Job 错误及 `scheduler_audit` 的固定宿主诊断，现场根因仍待上游证据。

方案 B 的 gateway 迁移尚未选定。C/#1121 的诊断推断无效果与自动重放提案不满足既有内核的重放证据要求，未纳入实现。该提案的处置与工程验收分别记录，未知效果继续按内核规则处理。方案 A 的工程 Actions 不能证明上游根因已解决。

生产、远程 Worker 与外置 Kubernetes Compose 共用只读挂载的 `deploy/opensandbox/management-health.py`，由容器内固定 Python 路径执行。它与 Scheduler 探测同用 `GET /v1/sandboxes?page=1&pageSize=1` 和 `OPEN-SANDBOX-API-KEY`，只接受 HTTP 200 且包含 `items` 数组的有界 JSON。探针从 `OPENSANDBOX_PROBE_PORT` 读取端口并核验合法范围，缺省端口及超时/字节上限以脚本为准；三份 Compose 显式绑定各自 server TOML 的监听端口。超时、缺 key、非法端口、认证失败、重定向与坏响应按固定码拒绝，错误正文和 key 不输出。

管理 List 成功仅表示鉴权管理接口可用，实际 create 故障仍可独立暂停 claim，List 成功不会关闭 create 熔断。Podman 的 `service_started` overlay 与部署入口最终 readiness 检查继续按既有流程执行。

试运行包的 `referenceFiles` 同时包含生产 Compose 挂载的 `management-health.py` 和 `resource-preflight.py`，按源码原字节复制，并在包内 `SHA256SUMS` 记录摘要。两个隔离生产 smoke 入口在各自项目目录复制同一脚本；回归执行实际复制语句并核对字节。`ci:unit:runtime-sandbox` 中的离线试运行 CLI 回归用合成镜像归档调用真实打包入口，核对两份脚本和摘要，无须启动 Docker。原 `issue-752-trial` 工作流的专用分支准入保持原契约，工作流存在不代表已执行试运行包验收。

### #1176 覆盖与整合审计

早期本地实现以固定 main `c3549c141e790f7745dd9ae0b622fcc596135ccc` 为基线，按范围吸收 #1176 的外置 Kubernetes 覆盖。#1176 随后已由 SummerSec 合入 main，后续集成引入了合并提交 `ee375858194c779f6e29e458e246dbf9725415d2`，其第二父提交为 `8646305726b4b77c2011a62292f33ff2da10c7c4`。两者均保留在集成分支的祖先链，冲突处理继续使用 #1162 的统一探针、熔断与回归入口。

下表仅说明代码覆盖范围。#1177 的工程验收仍以最终 SHA 的 Actions 结果为准。

| #1176 改动面 | 集成实现与证据入口 |
| --- | --- |
| 生产和远程 Worker 的鉴权 List healthcheck | 共用 `management-health.py`，原 Compose/脚本及 HTTP 回归保留。 |
| 外置 Kubernetes 与管理端口 | Kubernetes overlay 挂载同一脚本，探针端口对应 `config.k8s.external.toml`，Compose 契约回归检查两者相等。 |
| 探针脚本 | 统一 `/v1/sandboxes`、API key、合法端口、响应字节/JSON/`items` 校验、重定向拒绝和固定诊断。新 HTTP 回归覆盖 403/404、慢响应及非法端口。 |
| 部署说明与契约断言 | 一键部署和部署视图覆盖三种拓扑，明确 List 与 Create 的证据边界，Kubernetes 的旧 `/health` 断言改为统一探针。 |
| 额外打包与 smoke 缺口 | 试运行清单包含两份必需脚本，核心 runtime-sandbox 回归验证真实打包 CLI 及隔离 smoke 的实际复制语句。 |

此实现保留 #1176 的真实提交历史及上述功能覆盖，当前运行入口统一为 `management-health.py`。合并带入的 `readiness-probe.py` 已移除，三种 Compose、部署说明和测试均使用正确的 `/v1/sandboxes` 与有界校验。试运行包及隔离 smoke 继续携带同一脚本，create 500 计数与未知效果重放边界保持原实现。来源 PR 的历史状态不能代替 #1177 汇总提交的 Actions 结果。

回归入口包括 `pnpm ci:unit:runtime-cleanup`（本机合成 HTTP、List 200/create 500 正交、半开与固定码）、`pnpm ci:unit:runtime-sandbox`（三种 Compose、隔离 harness 的复制接线及离线试运行打包 CLI）、`pnpm ci:integration:dispatch-limits`（真实 PostgreSQL 的 unknown/pending/无结果等拒绝与明确未开始证据准入）。

`gate-runtime` 还显式执行 `python3 deploy/opensandbox/management-health.test.py`，验证实际脚本的本机 HTTP 鉴权、端口、状态/慢响应、重定向拒绝和脱敏。`node --test deploy/issue752-package-trial.test.mjs` 是试运行包的额外 Actions 入口，需要 runner 提供 Docker Compose。上述回归全部仅在 GitHub Actions 执行，生产与目标 server 未执行。

<a name="managed-docker-resource-preflight-1002-p2-11"></a>

## 受管 Docker 资源预检（#1002 P2-11）

仓库提供的[开发](../deploy/docker-compose.opensandbox.yml)、[生产](../deploy/docker-compose.opensandbox.prod.yml)和 [Worker](../deploy/docker-compose.worker.yml) Compose 文件都将 `opensandbox-resource-preflight` 设为初始化依赖。预检与 OpenSandbox 服务使用同一不可变 server 镜像和同一 Engine 套接字来源，不使用 Scheduler 的本地 Docker 客户端，也不推测远端地址。

[专用读取脚本](../deploy/opensandbox/resource-preflight.py)只发起有超时和响应大小限制的 `GET /info` 请求。它不创建或删除容器，不更改控制器，也不输出 Engine 响应内容或驱动错误。预检容器不接收 Provider 或 Job 凭据，不使用网络，移除所有 Linux capabilities，并以只读方式挂载脚本和套接字。只读挂载套接字不能限制 HTTP 权限，实际限制来自脚本只执行固定操作。

预检区分两类失败：

- `SANDBOX_RESOURCE_LIMITS_UNSUPPORTED`：明确禁用了 CPU 配额、内存限制或 PIDs 限制，rootless 模式使用 cgroups v1，或 Engine 警告不支持资源限制。
- `SANDBOX_RESOURCE_LIMITS_UNKNOWN`：能力字段缺失或不是布尔值，无法确认 rootless 模式的 cgroup 版本，响应无效或过大，套接字不可用，或发生传输错误。

两类失败均返回非零退出码。按依赖关系正常启动时，Compose 会阻止 OpenSandbox 启动。Podman 为 Scheduler 提供的 `service_started` 兼容覆盖配置不会削弱这项 `service_completed_successfully` 依赖。运维人员必须配置支持相应限制的 Engine 和控制器委派，不能提高 Job 上限或绕过预检。没有新增跳过开关，也不由 Agent 决定是否跳过。

初始化容器只检查 Engine 声明的能力，不能证明限制在每个沙箱内实际生效。Compose 可能复用已完成的初始化容器。预检不持续覆盖守护进程或控制器变更、无人值守的服务重启、显式使用 `--no-deps` 启动、外置 OpenSandbox 或 Kubernetes。参见[尚未解决的资源可信性问题](architecture/12-risks-and-tech-debt.md#2-当前实现债务)。

原有资源上限和隔离要求不变。预检不能将历史 Job 改为 `succeeded`，也不能把未知效果标为可安全重放。

**注意力成本**：沿用现有部署失败提示，显示固定原因和针对 Engine 或控制器的具体处理措施。不增加定期通知、设置项或逐个 Job 的模型提示。资源限制和读取预算以代码为准，不在此重复列出运维默认值。

现有[运行时测试套件](../packages/runtime-sandbox/src/opensandbox-config-schema-gate.test.ts)在固定版本 server 镜像的实际 Python 环境中调用 6 项基于标准库的拒绝、传输和脱敏测试，另在托管环境读取真实 Engine，并验证缺少套接字时会拒绝启动。[Compose 回归测试](../packages/runtime-sandbox/src/opensandbox-deploy.test.ts)检查镜像和套接字来源是否一致，以及初始化依赖是否强制生效。

核心 CI 调用 `pnpm ci:unit:runtime-sandbox`。独立的 `load_config` 隔离解析器仍不使用套接字。预检源码和测试已编写，不能据此认定最终 SHA 的 Actions、原生平台或逐容器验证已通过。

<a name="official-sources-and-canonical-pins"></a>

## 官方来源与版本固定依据

- **选定版本**：[官方 release-1.2.0](https://github.com/opensandbox-group/OpenSandbox/releases/tag/release-1.2.0)。版本和镜像以[固定版本的官方物料清单（BOM）](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/docs/releases/1.2.0.yaml)为准，运行时不使用可变标签。2026-11-01 复核：releaseDate 为 2026-10-27，gitCommit 为 `25873227f60424bdc59bfa83b963bbc00e871297`；server、execd 和 egress 的固定版本与 BOM 一致。
- **版本与依赖**：[版本定义](../packages/runtime-sandbox/src/opensandbox-version.ts)指定 SDK 的精确版本和 server、execd、egress 的不可变 OCI 索引引用。安装版本和完整依赖关系以[运行时包](../packages/runtime-sandbox/package.json)和[锁文件](../pnpm-lock.yaml)为准，此处不重复列出摘要。升级时须同步更新 SDK、包声明、锁文件、配置、Compose、测试夹具和门禁，不能只改一个常量。
- **已安装包的元数据**：2026-11-01 检查结果为 SDK 1.2.0、Apache-2.0、Node >=20、ESM/CJS。SDK 要求 `undici ^7.30.1`，现有 undici 直接依赖声明不变。参见 [npm 固定版本](https://www.npmjs.com/package/@alibaba-group/opensandbox/v/1.2.0)。实际解析版本和完整性校验值以锁文件为准。这些元数据不代表安全审计或原生平台兼容性验证结果。
- **版本校验**：[SDK 绑定层](../packages/runtime-sandbox/src/opensandbox-sdk-client.ts)在安装版本与固定版本不一致时拒绝运行。Root 集成时核对了 BOM 摘要和可运行的 amd64/arm64 描述符，只能证明制品身份与可用性，不能证明已在原生平台执行。独立 SDK 工作树未重新验证镜像仓库描述符或原生平台执行情况。

<a name="unchanged-deployment-and-kernel-boundaries"></a>

## 保持不变的部署与内核边界

1. **入口模式**。仓库的 [Docker](../deploy/opensandbox/config.toml)、[Kubernetes](../deploy/opensandbox/config.k8s.toml) 和[外置集群](../deploy/opensandbox/config.k8s.external.toml)部署配置均保留 `ingress.mode=direct`。固定新版本不会启用 gateway。`OPEN_SANDBOX_USE_SERVER_PROXY` 控制现有 execd 访问路径，既不是 ingress gateway，也不是 Scheduler 管理的 Model Gateway。
2. **gateway 验证**。今后评估 gateway 时，须分别预检嵌套配置 `[ingress.gateway]` 的地址和 `[ingress.gateway.route]` 的模式，使用固定版本的 server 解析配置，并验证目标后端和路由。现有[结构与 schema 检查](../packages/runtime-sandbox/src/opensandbox-config-schema-gate.ts)不能证明所有后端都支持或能成功运行 gateway。此次升级不沿用 1.1 对后端不支持 gateway 的判断。
3. **隔离与资源**。Docker 保留桥接网络、`drop_capabilities=[ALL]`、`no_new_privileges=true` 和现有资源限制。Kubernetes 保留 Kata/BatchSandbox、PVC 策略和资源治理。配置仍使用 DNS egress、禁用 IPv6，保留存储策略和 `renew_intent.enabled=false`。不新增特权或宿主路径权限，也不启用全局创建时隔离。
4. **执行与恢复权限**。不改写历史 Job 固定的 SDK 1.1 版本，也不将其重新绑定到 1.2。安装版本不匹配时拒绝执行。数据库 schema 不变。创建时仍传递冻结的资源、网络和卷配置，并设置 `timeoutSeconds=null`。Scheduler 负责 Job 截止时间、Attempt 与效果、租约、取消、清理和未知效果处理。不新增 SDK 生命周期、autoPause 或 Vault 集成，也不新增配置项、会话复用或执行通道。
5. **重试与传输层归属**。收到带 `OpenSandbox-Wake: expired` 的 503 响应时，SDK 1.2 默认启用唤醒重试。该上游标记不能作为平台结算效果的依据。[连接构造逻辑](../packages/runtime-sandbox/src/opensandbox-sdk-client.ts)显式设置 `wakeRetryEnabled=false`，禁用指标，并保留原代理和 180 秒超时。创建、连接和上传时更换传输层均不得隐式启用重放。Scheduler 继续负责有界恢复和上传分类。

   对于未初始化的 ConnectionConfig，`withTransportIfMissing()` 会克隆配置并持有各操作的传输层。对于调用方已初始化的配置，SDK 只借用，所有权仍归调用方。客户端单例保持未初始化状态。

   回收上传连接时，先关闭原本地传输层，再向 `Sandbox.connect` 提供全新且未初始化的 ConnectionConfig。这样既保留上述连接策略，又不会终止或重建远端沙箱，也不会盲目调用 `withFreshTransport()` 预初始化。
6. **PTY 与主机名绑定**。2026-11-01 检查已安装 SDK 的公开声明时，未发现直接提供的 PTY 或 extraHosts/hostAliases API。[execd WebSocket PTY 映射](../packages/runtime-sandbox/src/opensandbox-pty.ts)和 [hosts 绑定](../packages/runtime-sandbox/src/opensandbox.ts)仍由 DeepSonar 负责。帧格式、端点与请求头、Docker Engine 注入和沙箱内的 USER 均不变。仅 Kubernetes/Kata 创建请求包含 `bootstrap.execd.isolation=enable`。上游可给主沙箱容器授予 `CAP_SYS_ADMIN` 并设置 `seccomp/apparmor=unconfined`。两条路径都要在交付前核对[宿主生效配置](architecture/10-security-and-trust-boundaries.md#沙箱主容器权限核验2069)，缺证即拒绝（#2069）。固定版 Kubernetes 安装器请求的特权不在授权内，当前不能交付。

## Provision 失败诊断（#1002）

[OpenSandbox adapter](../packages/runtime-sandbox/src/opensandbox.ts) 在正常失败清理前提供宿主 callback，阶段为 create、runtime contract、shared assets、runtime manual 或 gateway；[Dispatcher](../apps/scheduler/src/dispatcher.ts) 和[托管确定性建箱](../apps/scheduler/src/verify-deterministic.ts) 通过现有 [audit sink](../apps/scheduler/src/audit.ts) 追加 `job.provision_failed`，使用 `deepsonar.provision-failure/v1` 关联当前 Job/Attempt。只保存是否观察到会话、是否取消、合法 HTTP 状态及 execd distribution、broken pipe、connection reset、timeout 的固定布尔信号；不保存任意 provider code/message、响应 body、堆栈、Job env 或 capability token。

议题 #1002 P2-10 补清理前诊断的 Job 读面：在原 Job → Attempt 锁内，首次 `job.provision_failed` append-only 审计与 `state_json.provision_failure_audit_id` 引用同事务发布；重复 callback 保留第一份证据，不修改状态、phase、effect、快照、预算或 replay policy。

并发的单 Job 取消同样先锁 Job 再锁 Attempt；真实双连接/barrier 回归要求两条路径等待 Job 时尚不持有 Attempt，并验证两种先后均完成取消、只写一次诊断及 unknown/never 语义。

`GET /jobs/:id` 的 `provision_diagnostics` 仅按现有 `tasks:read` 项目/Job 权限读取，按引用做主键查询，再核 scheduler/system 来源、项目、Job、Attempt、schema 和固定形状。审计 text 归属比较使用数据库返回的规范 Job ID，大小写 UUID URL 读取相同诊断。只投影时间、来源、stage/status/布尔信号，不扩展审计权限，不返回 audit 元数据、SDK/body/env 或容器日志；预算见 [实现](../apps/scheduler/src/provision-failure-evidence.ts)。无引用或非法/外来引用不猜测回填，旧 audit 仍走原审计渠道。

审计引用只是诊断来源，不是第二个 effect/恢复状态。正常失败路径等待持久写入后再沿用现有清理；写入失败只记录固定宿主提示，继续清理并抛出原错误。

SDK 或取消路径可能已先清理资源，不能承诺取得 server/execd 原始日志，也不保留可能含凭据的失败容器。`session_observed=false` 不是 no-start；已经尝试 create 的未知效果、迟到资源和取消 fencing 仍按原生命周期处理，不扩大预算、重试 create 或推断降低并发已解决问题。

| 注意力成本 | 自动处理 | 保留给人的判断 |
| --- | --- | --- |
| 单次失败排障 | 在既有审计中保存固定诊断，随原 Job 详情提供有界读回，维持清理；不新增通知、设置或工作流 | 结合确切 Attempt、镜像、Engine/execd 证据确认现场根因；信号存在不等于因果已证实 |

回归接线：`pnpm ci:unit:runtime-sandbox` 覆盖非秘密信号、getter 拒绝、正常清理前 callback、审计失败不遮蔽原错误、成功不记录、取消及迟到资源；`pnpm ci:unit:scheduler-characterization` 核对 durable audit 与未知 create 的 源码调用关系。现有 `pnpm ci:integration:dispatch-limits` 保留真实持久 effect 的 no-start/unknown 区分。

[清理前 SQL/HTTP 读回回归](../apps/scheduler/src/provision-failure-evidence.integration.test.ts)接现有 `pnpm ci:integration:platform-api`，验证原 runner callback → audit/引用同事务 → cleanup 内实际 Job GET 可读、首次证据不覆盖、原 effect 不变、无 handle/取消、SQL rollback 与失败仍清理、外来/坏引用/非 scheduler 来源拒绝及固定投影脱敏。

Provider 是受控替身，不是实机 Engine。该项未在本机执行测试，最终候选提交仍待 Actions 验证；这些替身/源码检查不证明现场 Podman 并发因果、丢失的 execd 日志或容量收益。

<a name="verification-layers-and-remaining-proof"></a>

## 分层验证与待补证据

| 验证层次 | 源码与门禁入口 | 证据边界 |
| --- | --- | --- |
| SDK 与安装 | [SDK 回归](../packages/runtime-sandbox/src/opensandbox-sdk-client.test.ts)、[版本固定回归](../packages/runtime-sandbox/src/opensandbox-version.test.ts)；`pnpm ci:unit:runtime-sandbox` | 通过模拟 create/connect，在联网前捕获已安装 SDK 的实际 ConnectionConfig 构造器。检查 `wakeRetryEnabled=false`、指标、代理、180 秒超时、`withTransportIfMissing()` 的克隆与借用行为、所持有管理器的关闭，以及上传时是否换用全新配置。不证明在线服务行为。 |
| 配置与隔离 | [Schema 回归](../packages/runtime-sandbox/src/opensandbox-config-schema-gate.test.ts)、[部署回归](../packages/runtime-sandbox/src/opensandbox-deploy.test.ts)；同一运行时单测入口 | 轻量结构检查不同于在不可变 server 镜像中运行 `load_config`。因 Docker 确实不可用而跳过不算解析成功。CI 要求 Docker 可用。 |
| PTY 协议 | [PTY 回归](../packages/runtime-sandbox/src/opensandbox-pty.test.ts)；同一运行时单测入口 | 离线帧、管道、取消和背压检查不能证明新版 server/execd 的实际 PTY 行为、退出码或清理结果。 |
| 在线服务与原生平台 | [Reverse 原生平台工作流](../.github/workflows/reverse-runtime.yml) | 需要精确匹配的镜像、真实 Job 和各原生平台独立的执行日志。BOM、描述符检查和 QEMU 执行都不属于原生平台运行。 |
| 最终组合 | [核心 CI](../.github/workflows/ci.yml)、文档、文件体量及适用的原生平台门禁 | 接入门禁不代表最终 SHA 已通过验证，也不代表获准发布。 |

<a name="historical-root-integration-local-verification"></a>

### Root 集成本地验证（历史记录）

2026-11-01，集成负责人在仓库根目录执行完整运行时单测命令。**362 项通过，6 项 Docker schema 测试因守护进程不可用而跳过**。通过项包括针对已安装 SDK 构造器的 `wakeRetryEnabled=false` 回归。较早的定向测试（84 项通过、6 项跳过）是该套件的子集，不重复计数。完整类型检查、冻结锁文件安装、文档保鲜和文件体量门禁的退出码均为 0。

修正规范路径夹具后，本地 `ci:images` 通过了 Pi 身份与打包测试，并完成手册、目录、平台、OCI 和 hdc 结构检查。由于这台 macOS 主机缺少 `qemu-x86_64-static`，命令在 Mobile 帮助命令冒烟测试处停止，后续串联的镜像检查未执行。

此次本地镜像命令执行失败，检查未完成，既不属于允许的跳过，也不代表完整镜像门禁通过。当时仍待验证最终源码对应的 CI、固定版本 server 的配置解析和原生平台执行情况。

<a name="historical-independent-sdk-local-verification"></a>

### 独立 SDK 工作树本地验证（历史记录）

2026-11-01，独立 SDK 工作树使用主运行环境 Node v24.21.0 / pnpm@9.15.9 执行以下检查：

- 本地冻结锁文件安装使用 --ignore-scripts，退出码为 0，未改动移植的锁文件。Shared-types、runtime-manual-contract 和 runtime-sandbox 构建的退出码均为 0。
- 完整 `pnpm ci:unit:runtime-sandbox`：333 项通过，0 项失败，6 项 Docker 镜像 schema 测试因守护进程不可用而跳过。覆盖已安装 SDK 的克隆与借用归属、新上传配置、版本固定、离线 PTY、部署和资源策略。不代表原生平台或在线服务验证结果。
- `pnpm ci:unit:runtime-cleanup`：83 项通过，0 项失败，1 项依赖数据库的测试因未设置 TEST_DATABASE_URL 而跳过。
- 全工作区 `pnpm typecheck` 退出码为 0。完整 `pnpm build` 在 macOS Rollup 原生模块处失败，退出码为 1，原因是进程与模块的 Team ID 不同。未尝试移除签名或绕过工具链。
- `pnpm ci:images` 退出码为 1。runtime-manual、镜像一致性、控制面平台、OCI 体积和 hdc 检查通过后，Mobile apkcheckpack 帮助命令因缺少 qemu-x86_64-static 而无法运行。后续串联的 Reverse、原生平台和 Web 检查未执行。
- 文档保鲜和文件体量门禁各有 10 项通过、0 项失败。文档保鲜检查曾把纯数字的包管理器版本误判为脚本名，修正后已重跑。人工复核确认受影响的 IR-001/003 与源码事实、策略和证据边界一致，无需新增需求或 ADR，也无需更改 schema。

**首次独立 CI**。2026-11-01，核心运行 41240763331 和 Reverse 运行 41240763357 均在 SDK 和原生平台执行前失败。两者都使用了过时的 Reverse 静态版本断言：预期历史版本 v0.6.0，而 main 目录声明的已发布版本为 v0.6.2。

第一项前置修正仅涉及测试，沿用已有的 #831 修复：选择目录中已发布的平台版本，要求使用其规范的不可变摘要，并保留双平台、全渠道证据一致性校验。未改写目录、发布元数据、运行时或历史记录。新 HEAD 对应的托管运行结果仍需单独核验。

**第二次核心运行**。应用前置提交 `fd9e03ad` 后，核心运行 41242465411 通过了 `ci:images`，但在第 9 步运行时镜像注册表单测处停止。135 项通过，1 项失败，0 项跳过。内置 Reverse 准入夹具仍预期历史版本 v0.6.0，而非已发布的 v0.6.2。

第二项前置修正也仅涉及测试。[该夹具](../apps/scheduler/src/reverse-runtime-project-opt-in.test.ts)要求已发布版本恰好对应一行记录，并将规范引用、双平台和全渠道证据绑定到该行的规范摘要。固定的 ACR 命名空间以及所有就绪、项目显式启用、schema、手册、默认值和反例断言均不变。未修改生产目录或运行时。

**前置修正的本地验证（2026-11-01）**：

- 执行者直接运行已接入门禁的 12 个运行时镜像测试文件，未执行脚本中的预构建。136 项通过，0 项失败，0 项跳过。
- 集成负责人独立重跑原始入口 `pnpm ci:unit:runtime-images`，包括脚本中的全部构建。退出码为 0，136 项通过，0 项失败，0 项跳过。定向测试 8 项通过。Scheduler 类型检查、定义检查、文档和文件体量检查的退出码均为 0。
- 额外执行的 `pnpm ci:unit:runtime-registry` 退出码为 1。前面的生成器和复用检查通过，目录平台测试有 72 项通过、6 项失败。本地 Bash 3.2 缺少 `mapfile`，返回状态码 127，而非预期的 0 或 1。后续串联的发布和证据检查未执行。

未绕过工具链或断言。这些本地结果不能代替新 HEAD 对应的托管环境或原生平台验收。

**历史证据边界**。SDK 1.1 的历史结果（包括 [Reverse 运行 41221081653](https://github.com/SummerSec/DeepSonar/actions/runs/41221081653)）不能证明 SDK 1.2 的行为。Root 集成的 **362 项通过、6 项 Docker schema 测试跳过**与独立 SDK 的 **333 项通过、6 项 Docker schema 测试跳过**属于两次范围不同的本地验证。不能将跳过计为 Docker 验证通过，也不能合并两组统计。两者均不能证明在线服务、原生平台、真实 PTY 或最终组合 CI 的执行结果。

<a name="exact-checkout-hosted-pinned-server-parsing"></a>

### 托管环境中的配置解析：指定提交与固定版本 server

独立的托管环境证据来自 [SDK 核心运行 41261242118](https://github.com/SummerSec/DeepSonar/actions/runs/41261242118) 的[门禁作业 124714820191](https://github.com/SummerSec/DeepSonar/actions/runs/41261242118/job/124714820191)。实际检出提交为 `58c37966451344ff5476caaaf72bb338fa9a9242`，两个父提交分别为 main 的 `e219b53f1e4101b1b64fc97537c15f8eb582d87f` 和 SDK 的 `6f4cac99dd3ca3d9c1b258221693a1f8d3c1d2e6`。

2026-11-01 **01:42:54 UTC** 的执行日志记录了以下 6 个在 Docker 中运行的固定版本 server 解析用例。该次运行中，6 项均实际执行并通过，无跳过：

1. 接受 Docker direct 默认配置。
2. 拒绝缺少 gateway 配置块的 Docker gateway 配置。
3. 接受同时包含地址和 `route.mode` 的 Kubernetes gateway 测试夹具。
4. 拒绝缺少地址的 Kubernetes gateway 配置。
5. 拒绝缺少 `route.mode` 的 Kubernetes gateway 配置。
6. 在同一用例中接受两份已部署的 Kubernetes direct 配置。

[该提交的版本定义](https://github.com/SummerSec/DeepSonar/blob/58c37966451344ff5476caaaf72bb338fa9a9242/packages/runtime-sandbox/src/opensandbox-version.ts)（blob `2b804f2eb309dbf808d995815374c72ed46d9e2d`）已与 SDK 1.2.0 及所选官方发行版 BOM（`25873227f60424bdc59bfa83b963bbc00e871297`）中的不可变 server 摘要核对。

[源码门禁](../packages/runtime-sandbox/src/opensandbox-config-schema-gate.ts)以只读方式挂载 TOML，在禁用网络的环境中运行固定镜像内的 `load_config`。上述结果来自实际配置解析器，不只是轻量结构断言。

该证据仅确认指定检出提交与所选 server 镜像组合的配置解析结果。它不能证明 gateway 后端能力、在线 Sandbox 运行、真实 PTY 或原生平台执行情况，也不能证明生产或模型验收、最终发布或后续 Root/SDK 合并后 HEAD 的 CI 结果。各项结果须分别关联实际检出提交、不可变镜像和执行日志。

本文不授权生产环境或模型执行。现有生产执行豁免不意味着未知效果、非模型门禁或缺少独立质量输入的项目可视为验收通过。[发布就绪记录](RELEASE_READINESS_POST_v0.4.4.md)和[变更日志](../CHANGELOG.md)中的历史版本事实保持不变。

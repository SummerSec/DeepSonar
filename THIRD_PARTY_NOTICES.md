# 第三方开源产品、仓库引用与许可证声明（Third-Party Notices）

> 核对基准日期：2026-12-30

DeepSonar 的专有许可声明（见 [LICENSE](LICENSE)）仅适用于本仓库的原创源码。DeepSonar 依赖、打包、内嵌（vendored）或调用的所有第三方开源项目、命令行工具、基础容器镜像与其他外部组件，均继续适用各自上游的许可证与版权条款。DeepSonar 的书面授权不授予任何第三方组件的额外权利；分发者与运维方须自行遵守所有适用第三方许可证义务。

本文件汇总 DeepSonar **直接依赖与显式集成/引用** 的第三方开源产品、仓库地址、仓库内版本基线、用途及许可证标识符（SPDX / 上游声明）。以下清单仍以各上游项目随附的原始 `LICENSE` / `NOTICE` 文本为准；传递依赖（transitive dependencies）以锁文件（[`pnpm-lock.yaml`](pnpm-lock.yaml) 及 `agent-harness/*-runtime/package-lock.json`）、镜像构建期生成的组件清单与 `apps/image-admission` 产出的 CycloneDX SBOM 为准。

## 权威元数据与合规提示

- **运行时镜像组件真相源**：
  - 基础与审计运行时：[`agent-harness/runtime-images.json`](agent-harness/runtime-images.json)
  - Kali 最小工具链运行时：[`agent-harness/kali-minimal-runtime.json`](agent-harness/kali-minimal-runtime.json)
  - 移动端运行时：[`agent-harness/mobile-runtime.json`](agent-harness/mobile-runtime.json)
  - 二进制逆向运行时：[`agent-harness/reverse-runtime.json`](agent-harness/reverse-runtime.json)
  - Chrome / V8 运行时：[`agent-harness/chrome-audit-runtime.json`](agent-harness/chrome-audit-runtime.json)、[`agent-harness/chrome-test-runtime.json`](agent-harness/chrome-test-runtime.json)、[`agent-harness/chrome-fuzz-runtime.json`](agent-harness/chrome-fuzz-runtime.json)、[`deploy/chrome-runtime-sources.json`](deploy/chrome-runtime-sources.json)
  - OpenHarmony 运行时：[`agent-harness/openharmony-test-runtime.json`](agent-harness/openharmony-test-runtime.json) 及 `deploy/Dockerfile.agent-openharmony*`
  - 镜像准入扫描器：[`apps/image-admission/src/scanner-config.ts`](apps/image-admission/src/scanner-config.ts)
- **强著佐权（Copyleft）与特殊许可提醒**：
  - **AGPL-3.0-or-later**：`PGSTY Silo`（独立对象存储容器镜像，[`deploy/Dockerfile.silo`](deploy/Dockerfile.silo)）、`AFL++`（Fuzz 专项运行时，镜像内保留 `/opt/deepsonar/licenses/aflplusplus/LICENSE` 与源码提交号）。
  - **GPL / LGPL / EPL / MPL / wxWindows**：`BusyBox`、`ClamAV`、`radare2`、`objection`、`git`、`binutils`、`GDB`、`Cppcheck`、`Bear`、`ccache`、`QEMU user-static`、`socat`、`iproute2`、`procps`、`libimobiledevice` 系列、`Eclipse Temurin JDK`（含 Classpath Exception）、`elkjs`（`EPL-2.0 OR GPL-3.0-or-later`）、`jszip`（`MIT OR GPL-3.0-or-later`）、`certifi` 与 `bind9-dnsutils`（`MPL-2.0`）、`Frida`（`wxWindows Library Licence 3.1`）。
  - **非开源 / 专有或未声明许可证的第三方组件**（已于下表显式标注，不混作开源）：
    - `@anthropic-ai/claude-code`：Anthropic 商业专有条款（`Commercial`）。
    - `Android SDK platform-tools`：`Android SDK License`（专有条款）。
    - `ApkCheckPack`：`NOASSERTION`（上游仓库未声明许可证）。
    - `rust_ASC` 内 `MG1937/radguard` 子模块：`rust_ASC` 声明 `Apache-2.0`，但所钉 `radguard` 子模块无独立许可证声明（详见 [`agent-harness/mobile-runtime.json`](agent-harness/mobile-runtime.json)）。

---

## 一、平台基础设施、容器镜像与安全扫描服务

### 1.1 沙箱、存储、运行时与编排组件

| 组件 / 产品 | 上游仓库或来源 | 仓库内版本 / 钉选基线 | 在 DeepSonar 中的用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **OpenSandbox**（Server / Egress / SDK） | https://github.com/opensandbox-group/OpenSandbox | SDK `1.3.2`；Server / Egress 镜像按 digest 钉选（[`deploy/docker-compose.opensandbox.yml`](deploy/docker-compose.opensandbox.yml)、[`deploy/Dockerfile.opensandbox-egress`](deploy/Dockerfile.opensandbox-egress)） | Agent 一次性隔离沙箱调度、容器生命周期管理与 Egress 流量管控 | `Apache-2.0` |
| **PostgreSQL** | https://github.com/postgres/postgres | `postgres:16-alpine`（[`deploy/docker-compose.prod.yml`](deploy/docker-compose.prod.yml)） | 平台关系型数据库，承载项目、任务、状态与 append-only 审计账本 | `PostgreSQL` |
| **PGSTY Silo** | https://github.com/pgsty/silo | `RELEASE.2026-12-16T00-00-00Z`（[`deploy/Dockerfile.silo`](deploy/Dockerfile.silo)） | 共享资产与证据的 S3 兼容对象存储服务（独立容器运行） | `AGPL-3.0-or-later` |
| **Node.js** | https://github.com/nodejs/node | `>=24`；镜像基础 `node:24-alpine`（`24.24.0`）、`node:24-bookworm-slim`（`24.24.0`）、`24.22.3` | 平台服务（Scheduler / Web / Image Admission / Device Broker）及 Agent 运行时宿主 | `MIT` |
| **pnpm** | https://github.com/pnpm/pnpm | `9.15.9`（[`package.json`](package.json)） | Monorepo 依赖管理与工作区构建 | `MIT` |
| **BusyBox** | https://git.busybox.net/busybox | `docker.io/library/busybox:1.38.0-musl`（按 digest 钉选，[`deploy/Dockerfile.assets-helper`](deploy/Dockerfile.assets-helper)） | 共享资产卷写入辅助容器 | `GPL-2.0-only` |
| **Kubernetes `kubectl`** | https://github.com/kubernetes/kubernetes | `v1.38.0`（[`deploy/Dockerfile.scheduler`](deploy/Dockerfile.scheduler)） | OpenSandbox Kubernetes 模式下 Gateway 与 PVC 共享资产初始化 | `Apache-2.0` |
| **Docker Static CLI** | https://github.com/docker/cli | `29.10.2`（[`deploy/Dockerfile.scheduler`](deploy/Dockerfile.scheduler)） | OpenSandbox 受管 Docker 清理与共享资产卷生命周期控制 | `Apache-2.0` |
| **mitmproxy** | https://github.com/mitmproxy/mitmproxy | 随 `opensandbox/egress` 基础镜像内置（[`deploy/Dockerfile.opensandbox-egress`](deploy/Dockerfile.opensandbox-egress)） | 沙箱出口流量审计与透明代理扩展宿主 | `MIT` |
| **Alpine Linux / Debian / Kali Linux** | https://alpinelinux.org · https://www.debian.org · https://www.kali.org | `alpine`、`bookworm-slim`、`kalilinux/kali-last-release`（按 digest 钉选） | 服务镜像与 Agent 沙箱基础操作系统层 | 多许可证集合（以镜像内包元数据为准） |

### 1.2 镜像准入安全扫描器（`apps/image-admission`）

来源：[`apps/image-admission/src/scanner-config.ts`](apps/image-admission/src/scanner-config.ts)（全部以不可变 `@sha256:` digest 运行）。

| 组件 / 产品 | 上游仓库 | 默认钉选版本 | 在 DeepSonar 中的用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **Sigstore Cosign** | https://github.com/sigstore/cosign | `v3.1.7` | 第三方与发布 OCI 镜像签名校验 | `Apache-2.0` |
| **Anchore Syft** | https://github.com/anchore/syft | `v1.58.0` | 为准入 OCI 镜像生成 CycloneDX SBOM | `Apache-2.0` |
| **Aqua Security Trivy** | https://github.com/aquasecurity/trivy | `0.77.0` | OCI 镜像漏洞与配置扫描 | `Apache-2.0` |
| **ClamAV** | https://github.com/Cisco-Talos/clamav | `1.5.5` | OCI 镜像恶意文件扫描 | `GPL-2.0-only` |

### 1.3 自定义 OpenSandbox Egress Python 依赖

来源：[`deploy/opensandbox/mitmproxy/requirements-egress-extra.txt`](deploy/opensandbox/mitmproxy/requirements-egress-extra.txt)。

| Python 包 | 上游仓库 | 钉选版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **curl-cffi** | https://github.com/lexiforest/curl_cffi | `0.17.1` | Egress 上游 TLS ClientHello 仿真请求 | `MIT` |
| **cffi** | https://github.com/python-cffi/cffi | `2.1.1` | `curl-cffi` 的 C 外部函数接口 | `MIT` |
| **pycparser** | https://github.com/eliben/pycparser | `3.12` | `cffi` 的 C 语法解析依赖 | `BSD-3-Clause` |
| **certifi** | https://github.com/certifi/python-certifi | `2026.11.20` | CA 根证书包 | `MPL-2.0` |

---

## 二、核心应用直接依赖（Node.js / TypeScript 工作区）

以下包版本与许可证均核对自当前工作区各 `package.json` 及本地 `node_modules` 元数据。

### 2.1 后端、沙箱与共享契约运行时依赖

覆盖工作区：`apps/scheduler`、`apps/image-admission`、`apps/device-broker`、`packages/shared-types`、`packages/runtime-sandbox`。

| 包名 | 上游仓库 | 当前版本 | 使用位置与用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **@alibaba-group/opensandbox** | https://github.com/opensandbox-group/OpenSandbox | `1.3.2` | `runtime-sandbox`：OpenSandbox 客户端 SDK | `Apache-2.0` |
| **@aws-sdk/client-s3** | https://github.com/aws/aws-sdk-js-v3 | `3.1194.0` | `scheduler`：S3 兼容对象存储（Silo）读写客户端 | `Apache-2.0` |
| **fastify** | https://github.com/fastify/fastify | `5.12.10` | `scheduler`、`device-broker`：HTTP API 服务框架 | `MIT` |
| **@fastify/websocket** | https://github.com/fastify/fastify-websocket | `11.3.8` | `scheduler`：实时事件流与终端 WebSocket 支持 | `MIT` |
| **postgres** | https://github.com/porsager/postgres | `3.4.9` | `scheduler`、`image-admission`：PostgreSQL 驱动 | `Unlicense` |
| **undici** | https://github.com/nodejs/undici | `7.30.2` | `runtime-sandbox`：HTTP/1.1 与连接池传输客户端 | `MIT` |
| **zod** | https://github.com/colinhacks/zod | `4.6.7` | `shared-types`、`scheduler`、`device-broker`：运行时数据与契约校验 | `MIT` |
| **ae-cvss-calculator** | https://github.com/org-metaeffekt/metaeffekt-universal-cvss-calculator | `1.0.13` | `scheduler`：CVSS 向量解析与漏洞评分计算 | `Apache-2.0` |
| **jszip** | https://github.com/Stuk/jszip | `3.10.2` | `scheduler`：报告与产物归档 ZIP 打包/解包 | `MIT OR GPL-3.0-or-later` |
| **smol-toml** | https://github.com/squirrelchat/smol-toml | `1.9.1` | `scheduler`、`web`：TOML 配置解析与序列化 | `BSD-3-Clause` |
| **yaml** | https://github.com/eemeli/yaml | `2.9.1` | `scheduler`、`web`、`runtime-sandbox`：YAML 契约与清单解析 | `ISC` |

### 2.2 Web 前端运行时依赖（`apps/web`）

| 包名 | 上游仓库 | 当前版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **react** / **react-dom** | https://github.com/facebook/react | `19.3.1` | 前端 UI 组件与渲染引擎 | `MIT` |
| **react-router-dom** | https://github.com/remix-run/react-router | `7.18.8` | 客户端路由管理 | `MIT` |
| **@xyflow/react** | https://github.com/xyflow/xyflow | `12.11.2` | 任务研究地图（Canvas）节点与边可视化画布 | `MIT` |
| **elkjs** | https://github.com/kieler/elkjs | `0.12.2` | Canvas 流程图自动布局引擎 | `EPL-2.0 OR GPL-3.0-or-later` |
| **@xterm/xterm** / **@xterm/addon-fit** | https://github.com/xtermjs/xterm.js | `6.0.0` / `0.11.0` | Web 端沙箱 PTY 交互终端与尺寸自适应 | `MIT` |
| **tailwindcss** / **@tailwindcss/vite** | https://github.com/tailwindlabs/tailwindcss | `4.3.5` | 原子化样式系统与 Vite 集成插件 | `MIT` |
| **motion** | https://github.com/motiondivision/motion | `15.0.3` | 界面状态过渡动效 | `MIT` |
| **@phosphor-icons/react** | https://github.com/phosphor-icons/react | `2.1.10` | 界面矢量图标集 | `MIT` |
| **kubai-icons-react** | https://www.npmjs.com/package/kubai-icons-react | `0.28.2` | 界面动效矢量图标集 | `MIT` |
| **html-to-image** | https://github.com/bubkoo/html-to-image | `1.11.13` | Canvas / 视图导出为图片 | `MIT` |
| **@fontsource-variable/noto-sans-sc** / **@fontsource/noto-sans-mono** | https://github.com/fontsource/font-files | `5.3.2` / `5.3.1` | 内置思源黑体与等宽字体资源 | `OFL-1.1` |

### 2.3 构建、类型与测试开发依赖（`devDependencies`）

| 包名 | 上游仓库 | 当前版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **typescript** | https://github.com/microsoft/TypeScript | `5.9.3` | 全仓库静态类型检查与编译 | `Apache-2.0` |
| **vite** | https://github.com/vitejs/vite | `6.4.3` | `web` 开发服务器与生产构建打包 | `MIT` |
| **@vitejs/plugin-react** | https://github.com/vitejs/vite-plugin-react | `4.7.0` | Vite React 构建集成 | `MIT` |
| **@rollup/wasm-node** | https://github.com/rollup/rollup | `4.62.4` | Rollup WASM 回退支持 | `MIT` |
| **tsx** | https://github.com/privatenumber/tsx | `4.23.16` | TypeScript 直接运行与测试执行器 | `MIT` |
| **jsdom** | https://github.com/jsdom/jsdom | `26.1.0` | 前端 DOM 单元测试环境 | `MIT` |
| **@types/node** / **@types/react** / **@types/react-dom** / **@types/react-router-dom** / **@types/jsdom** | https://github.com/DefinitelyTyped/DefinitelyTyped | 见各 `package.json` | TypeScript 类型定义文件 | `MIT` |

---

## 三、受治理 Agent CLI 与扩展（沙箱运行时预装）

来源：[`agent-harness/runtime-images.json`](agent-harness/runtime-images.json)、[`agent-harness/kali-minimal-runtime.json`](agent-harness/kali-minimal-runtime.json) 及 `agent-harness/*-runtime/package-lock.json`。

| 组件 / 包名 | 上游仓库或发布页 | 钉选版本 | 在 DeepSonar 中的用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **Pi Coding Agent**（`@earendil-works/pi-coding-agent` 及 `@earendil-works/pi-*`） | https://github.com/earendil-works/pi | `1.12.0` | 受治理 Agent CLI 执行器（支持 RPC、Control API 与扩展） | `MIT` |
| **DeepSeek Harness (DSH)**（`@deepseek-ai/dsh` 及系列子包） | https://github.com/deepseek-ai/deepseek-harness | `0.2.2-rc.1` | 受治理 Agent CLI 执行器（JSON-RPC、Skill、PTC 与子代理运行时） | `MIT` |
| **pi-web-access** | https://github.com/nicobailon/pi-web-access | `0.49.0` | Pi 审计/Kali 运行时扩展（网页检索与内容抓取，需显式开启 egress） | `MIT` |
| **pi-observational-memory** | https://github.com/elpapi42/pi-observational-memory | `3.1.4` | Pi 观测记忆与上下文压缩扩展（经 DeepSonar 受审 wrapper 接入 Gateway） | `MIT` |
| **Claude Code**（`@anthropic-ai/claude-code`） | https://www.npmjs.com/package/@anthropic-ai/claude-code | `2.1.312` | 受治理 Agent CLI 执行器（**非开源，适用 Anthropic 商业许可条款**） | `Commercial`（`SEE LICENSE IN README.md`） |

---

## 四、专项安全研究与工程沙箱运行时工具

以下组件按需预装于 DeepSonar 发布的各专项沙箱镜像中（并非全部包含于基础平台服务镜像）。

### 4.1 基础、审计与 Kali 最小运行时（`deepsonar-base` / `deepsonar-audit` / `deepsonar-kali-minimal`）

| 组件 / 工具 | 上游仓库或官网 | 钉选版本 / 来源 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **fd** | https://github.com/sharkdp/fd | `10.5.2`（[`deploy/Dockerfile.agent`](deploy/Dockerfile.agent)） | 快速文件检索（供 Pi 等工具使用，镜像内保留 `LICENSE-MIT` / `LICENSE-APACHE`） | `MIT OR Apache-2.0` |
| **ripgrep (`rg`)** | https://github.com/BurntSushi/ripgrep | `13.0.0-4+b2` / Debian & Kali `dpkg` | 高性能代码全文正则搜索 | `MIT OR Unlicense` |
| **jq** | https://github.com/jqlang/jq | `1.6-2.1+deb12u3` / `dpkg` | 结构化 JSON 处理与协议校验 | `MIT` |
| **uv** | https://github.com/astral-sh/uv | `0.14.0` | Python 版本与包管理工具 | `Apache-2.0 OR MIT` |
| **Python & python-build-standalone** | https://github.com/python/cpython · https://github.com/astral-sh/python-build-standalone | `3.10`–`3.14` | 多版本 Python 脚本与测试运行时 | `PSF-2.0` |
| **Apache Maven** | https://github.com/apache/maven | `3.10.3` | Java 项目构建工具（`deepsonar-kali-minimal`） | `Apache-2.0` |
| **Eclipse Temurin JDK** | https://github.com/adoptium/temurin-build | JDK `8` / `11` / `17` / `25`（按 OCI digest 钉选） | Java 运行时与编译环境（含 Ghidra / JADX / Apktool 依赖） | `GPL-2.0-only WITH Classpath-exception-2.0` |
| **Git / curl / file / unzip / xz-utils / binutils / ca-certificates** | Debian Bookworm & Kali 官方包仓库 | 见 `runtime-images.json` 与 `kali-minimal-runtime.json` | 源码检出、HTTP 客户端、文件识别、归档与二进制基础检查 | `GPL-2.0-only`、`curl`、`BSD-2-Clause`、`Info-ZIP`、`0BSD/LGPL-2.1+/GPL-2.0+`、`GPL-3.0-or-later`、`MPL-2.0` |
| **Go / Rust & Cargo / build-essential / pkg-config** | Debian / Kali 官方包仓库 | `dpkg`（`deepsonar-kali-minimal`） | 常用多语言编译与 PoC 构建工具链 | `BSD-3-Clause`、`Apache-2.0 OR MIT`、`GPL-2.0-or-later` |
| **netcat-openbsd / socat / OpenSSL / bind9-dnsutils / iproute2 / procps / sqlite3** | Kali 官方包仓库 | `dpkg`（`deepsonar-kali-minimal`） | 网络探测、TLS/协议调试、DNS 查询、进程与本地 SQLite 验证 | `BSD-3-Clause`、`GPL-2.0-only`、`Apache-2.0`、`MPL-2.0`、`GPL-2.0-or-later AND LGPL-2.1-or-later`、`blessing` |

### 4.2 二进制逆向运行时（`deepsonar-reverse`）

来源：[`agent-harness/reverse-runtime.json`](agent-harness/reverse-runtime.json)、[`deploy/Dockerfile.agent-reverse`](deploy/Dockerfile.agent-reverse)。

| 组件 / 工具 | 上游仓库 | 钉选版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **Ghidra** | https://github.com/NationalSecurityAgency/ghidra | `12.2` | 无头二进制反编译、反汇编与交叉引用分析 | `Apache-2.0` |
| **REA CLI（`rea-agents`）** | https://github.com/morluto/rea | `7.2.0` | 面向 Agent 的本地二进制逆向 CLI（仅 CLI 模式，不启用 MCP） | `MIT`（并含其随包第三方声明） |

### 4.3 移动端安全审计运行时（`deepsonar-mobile`）

来源：[`agent-harness/mobile-runtime.json`](agent-harness/mobile-runtime.json)、[`deploy/Dockerfile.agent-mobile`](deploy/Dockerfile.agent-mobile)。

| 组件 / 工具 | 上游仓库或来源 | 钉选版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **JADX** | https://github.com/skylot/jadx | `1.5.7` | APK / DEX 反编译 CLI | `Apache-2.0` |
| **Apktool** | https://github.com/iBotPeaches/Apktool | `3.0.3` | APK 资源解码与反汇编 | `Apache-2.0` |
| **bundletool** | https://github.com/google/bundletool | `1.18.3` | Android App Bundle（AAB）解析工具 | `Apache-2.0` |
| **apkeep** | https://github.com/EFForg/apkeep | `1.0.0` | APK 样本获取工具 | `MIT` |
| **radare2** | https://github.com/radareorg/radare2 | `6.2.6` | 轻量级 ELF / `.so` 反汇编分析 | `LGPL-3.0-only` |
| **rust_ASC** | https://github.com/MG1937/rust_ASC | `v0.1.2-post1`（commit `0daddfb832b2`） | APK 类、Manifest 与交叉引用快速查询 CLI | `Apache-2.0`（注：内含 `MG1937/radguard` 子模块无独立许可证声明，覆盖范围未确认） |
| **droidasc（ASC）** | https://github.com/MG1937/ASC | `0.1.2.post6` | APK 静态查询 Python 回退 CLI | `Apache-2.0` |
| **Frida（`frida` / `frida-server` / `frida-tools`）** | https://github.com/frida/frida | `17.32.1` / `14.13.2` | 移动端动态插桩与设备伴随端 | `wxWindows Library Licence 3.1` |
| **objection** | https://github.com/sensepost/objection | `1.12.5` | 基于 Frida 的移动应用运行时探测工具 | `GPL-3.0-only` |
| **Androguard** | https://github.com/androguard/androguard | `4.1.4` | Android APK 静态分析 Python 库 | `Apache-2.0` |
| **LIEF** | https://github.com/lief-project/LIEF | `1.0.0` | ELF / Mach-O / PE 二进制格式解析库 | `Apache-2.0` |
| **libimobiledevice 工具集**（`libimobiledevice-utils`、`ideviceinstaller`、`libplist-utils`、`libusbmuxd-tools`） | https://github.com/libimobiledevice/libimobiledevice | Debian `apt` | iOS 设备通信、plist 解析与应用管理 | `LGPL-2.1-or-later` / `GPL-2.0-or-later` |
| **ApkCheckPack** | https://github.com/moyuwa/ApkCheckPack | `20260618` | APK 加固壳与 SDK 指纹识别 CLI | `NOASSERTION`（上游未声明许可证） |
| **Android SDK platform-tools (`adb`)** | https://dl.google.com/android/repository/platform-tools_r37.0.4-linux.zip | `37.0.4` | Android 设备调试协议客户端（**非开源**） | `Android SDK License` |

### 4.4 Chrome / V8 审计、测试与 Fuzz 运行时（`deepsonar-chrome-*`）

来源：[`agent-harness/chrome-audit-runtime.json`](agent-harness/chrome-audit-runtime.json)、[`agent-harness/chrome-test-runtime.json`](agent-harness/chrome-test-runtime.json)、[`agent-harness/chrome-fuzz-runtime.json`](agent-harness/chrome-fuzz-runtime.json)、[`agent-harness/chrome-asan-runtime.json`](agent-harness/chrome-asan-runtime.json)、[`deploy/chrome-runtime-sources.json`](deploy/chrome-runtime-sources.json)。

| 组件 / 工具 | 上游仓库或来源 | 钉选版本 / 提交 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **Chromium** | https://chromium.googlesource.com/chromium/src | `151.0.7922.71-1~deb12u1`（Debian security snapshot） | 无头浏览器与 CDP 复现验证环境 | `BSD-3-Clause`（含多第三方组件许可） |
| **V8** | https://chromium.googlesource.com/v8/v8.git | `15.1.206.10`（commit `792d9716fea4`） | 从源码构建 `d8` 与 `v8_json_libfuzzer` 验证目标 | `BSD-3-Clause` |
| **depot_tools** | https://chromium.googlesource.com/chromium/tools/depot_tools.git | commit `921e61b35fbc` | 构建期 V8 源码检出与 `gn` / `gclient` 引导 | `BSD-3-Clause` |
| **Playwright Core** | https://github.com/microsoft/playwright | `1.66.1` | CDP 浏览器自动化客户端 | `Apache-2.0` |
| **LLVM / Clang / LLD / compiler-rt / libFuzzer** | https://github.com/llvm/llvm-project | Debian `16.0.6` 与 `compiler-rt` commit `53d18800eda3` | C/C++ 静态分析、Sanitizer 与 libFuzzer 编译工具链 | `Apache-2.0 WITH LLVM-exception` |
| **AFL++** | https://github.com/AFLplusplus/AFLplusplus | Debian snapshot `afl++` | 覆盖率引导模糊测试工具链 | `AGPL-3.0-or-later`（部分文件 `Apache-2.0`） |
| **GDB** | https://sourceware.org/gdb/ | Debian snapshot `gdb` | Chrome ASAN 镜像离线符号 / core dump 与调试器支持（默认沙箱 `ptrace` 受限） | `GPL-3.0-or-later` |

### 4.5 OpenHarmony 审计、测试与 Fuzz 运行时（`deepsonar-openharmony-*`）

来源：[`agent-harness/openharmony-test-runtime.json`](agent-harness/openharmony-test-runtime.json)、[`deploy/Dockerfile.agent-openharmony`](deploy/Dockerfile.agent-openharmony)、[`deploy/Dockerfile.agent-openharmony-audit`](deploy/Dockerfile.agent-openharmony-audit)、[`deploy/Dockerfile.agent-openharmony-fuzz`](deploy/Dockerfile.agent-openharmony-fuzz)。

| 组件 / 工具 | 上游仓库或来源 | 钉选版本 / 提交 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| **OpenHarmony Public SDK `hdc` & `libusb_shared.so`** | https://gitcode.com/openharmony/manifest.git · OpenHarmony `6.0-Release` Public SDK | `hdc 3.2.0b`（SDK `6.0.0.47`） | OpenHarmony 设备连接与调试协议（同时用于 `deepsonar-mobile`） | `Apache-2.0` |
| **AFL++** | https://github.com/AFLplusplus/AFLplusplus | `v5.03c`（commit `dbaf11913c1b`，基于 LLVM 19 源码编译） | OpenHarmony 动态模糊测试与 SanitizerCoverage 插桩（镜像保留 `LICENSE`） | `AGPL-3.0-or-later`（部分文件 `Apache-2.0`） |
| **LLVM 19 / Clang 19 / LLD 19** | https://github.com/llvm/llvm-project | `1:19.1.7-3~deb12u1` | 内存安全静态分析（`clang-tidy` / `scan-build`）与 ASan/UBSan/libFuzzer 编译 | `Apache-2.0 WITH LLVM-exception` |
| **Sparse** | https://git.kernel.org/pub/scm/devel/sparse/sparse.git | Debian `apt` | C 语言语义与内核风格静态检查 | `MIT` |
| **Cppcheck** | https://github.com/danmar/cppcheck | Debian `apt` | C/C++ 静态缺陷分析 | `GPL-3.0-or-later` |
| **Bear** | https://github.com/rizsotto/Bear | Debian `apt` | 生成 `compile_commands.json` 编译数据库 | `GPL-3.0-or-later` |
| **CMake / Ninja / ccache / GDB / git-lfs / QEMU user-static** | Debian `apt` | Debian `apt` | 源码同步、交叉执行、编译缓存与崩溃调试 | `BSD-3-Clause`、`Apache-2.0`、`GPL-3.0-or-later`、`MIT`、`GPL-2.0-only` |

---

## 五、源码内嵌（Vendored）、代码改编与设计参考引用

本节严格区分「仓库内直接包含/改编」与「仅设计借鉴、未引入源码」的外部开源项目：

### 5.1 仓库内嵌文件（Vendored）

| 仓库内路径 | 上游项目与来源 | 说明 | 许可证 |
| --- | --- | --- | --- |
| [`deploy/vendor/gitcode-repo-py3`](deploy/vendor/gitcode-repo-py3) | Android Open Source Project `repo` / https://gitcode.com/gitcode-dev/repo.git | OpenHarmony 多仓检出启动器，保留上游 `Copyright (C) 2008 The Android Open Source Project` 与 Apache-2.0 版权头 | `Apache-2.0` |
| `deploy/vendor/openharmony-hdc/hdc` 与 `libusb_shared.so` | OpenHarmony `6.0-Release` Public SDK（`toolchains-linux-x64-6.0.0.47-Beta1.zip`） | 钉选校验的官方 `hdc 3.2.0b` 二进制及伴随共享库，注入 `openharmony-test` 与 `mobile` 镜像 | `Apache-2.0` |

### 5.2 代码改编（Adapted in Source）

| 上游项目 | 上游仓库 | 涉及文件 | 改编说明 | 许可证 |
| --- | --- | --- | --- | --- |
| **cc-switch-web** | https://github.com/Laliet/cc-switch-web | [`apps/web/src/CcSwitchClaudeFields.tsx`](apps/web/src/CcSwitchClaudeFields.tsx)、[`apps/web/src/styles.css`](apps/web/src/styles.css) | 改编 Claude Provider 配置表单字段与布局样式（保存与绑定逻辑由 DeepSonar 原创实现） | `MIT` |

### 5.3 仅设计参考（未引入或内嵌源码）

| 上游项目 | 上游仓库 | 对应文件 | 说明 |
| --- | --- | --- | --- |
| **agent-session-viewer** | https://github.com/cuteribs/agent-session-viewer | [`apps/web/src/session-viewer/parseAgentSession.ts`](apps/web/src/session-viewer/parseAgentSession.ts) | 仅作 Agent 会话查看器的交互体验灵感参考，未引入、复制或 vendor 其源码 |

---

## 六、维护约定

1. 新增、升级或移除核心 `package.json` 依赖、容器镜像、镜像准入扫描器、沙箱预装工具、vendored 文件或代码改编来源时，须同步更新本文件。
2. 运行时镜像组件的版本与许可证以 `agent-harness/*-runtime.json` 及发布时随镜像生成的组件清单 / SBOM 为准；如本文件与上述清单存在版本差异，请以最新锁文件与镜像元数据为准并尽快同步回写本文件。

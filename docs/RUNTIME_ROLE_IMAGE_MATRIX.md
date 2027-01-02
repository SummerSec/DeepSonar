# 角色 × 官方镜像能力矩阵

> **状态：as-built**（#565 / #611 CLI 能力标签）。索引：[`README.md`](README.md)。语言工具链细节见 [`RUNTIME_TEST_TOOLCHAINS.md`](RUNTIME_TEST_TOOLCHAINS.md)；镜像 OCI/catalog 契约见 [`RUNTIME_IMAGE_REGISTRY_CONTRACT.md`](RUNTIME_IMAGE_REGISTRY_CONTRACT.md)。

**主目标（#565）**：让运行时 AI（尤其 Hub）能决定给 Worker 提案哪张运行镜像。权威机器目录是 `list_available_runtime_images` 返回字段（`purpose` / `tool_summary` / `tools` / `not_included` / `suited_*` / `selection_hints` / `capabilities`），实现于 `apps/scheduler/src/hub-runtime-image-capability.ts` 与 `apps/scheduler/src/runtime-image-tools.ts`。本文是同源中文矩阵，便于人读；与 harness / Role 默认 / Worker AGENTS 边界漂移时以代码为准并回写本文。

## 注入规则（Scheduler）

`withRuntimeTestToolchainPolicy(role, instructions, resolved_image_key)`：

| 条件 | 注入内容 |
| --- | --- |
| **任意角色**，且冻结镜像属于 12 个官方 key | `### Runtime tool manuals (Scheduler policy)`：先读 `/opt/deepsonar/manuals/index.json`，再按任务读取具体章节；手册不授予权限 |
| 角色 `test`，或 `verify` 且镜像 ≠ `deepsonar-base` | `### Runtime test toolchain (Scheduler policy)`（禁止 Job 内 bootstrap JDK/Maven/…；缺工具按角色证据边界报告） |
| **任意角色**，且冻结镜像属于官方专项 key（见下表「Scheduler 边界」列） | 对应 chrome / openharmony / mobile / reverse 专项能力边界 |
| 角色走 `deepsonar-base` / `deepsonar-audit` / `deepsonar-kali-minimal` 且非上表 test/verify 动态路径 | 仍注入短索引提示，不注入整本手册或专项能力百科 |

专项 key 列表锁定在 `SPECIALTY_RUNTIME_IMAGE_POLICIES`（`apps/scheduler/src/domains/role-runtime-snapshot/runtime-image-boundary-policy.ts`）。

镜像手册和专项边界不直接指定证据写入工具，统一追加 `Runtime evidence submission (Scheduler policy)`，按当前角色选择协议：

- Verify 只读现有结构化证据；可修复缺口用 `mark_job_done` 的 `verdict=rework` 与非空 `missing_evidence`，必要人工授权/凭据/业务判断阻塞用 `verdict=needs_human`，不调用 `emit_fact` 或 `request_human`。
- 普通 Test/review 仅在绑定了目标 Finding 时提交 `emit_fact.verification`，缺工具/设备/服务用 `outcome=inconclusive`；没有目标 Finding 时提交普通 Fact，不编造 finding_id。人工阻塞用带显式 subject 的 `request_human`。
- Report 只投影冻结输入，在 summary 记录限制；Hub 通过受治理决策派发补证。镜像不会扩大任何角色的 operation allowlist。

## 内置角色 → 默认镜像

来源：`DEFAULT_RUNTIME_IMAGE_BY_ROLE` + `database/schema.sql` 全局 RoleConfig 种子（`runtime_image_key` 为 `NULL` 时解析为 Base）。

| 角色 | kind | 默认 `image_key` | 适用证据（意图） | 备注 |
| --- | --- | --- | --- | --- |
| `test` | role | `deepsonar-kali-minimal` | 动态 PoC / 小服务 runtime_test | 全局 RoleConfig 显式绑 Kali |
| `audit` | role | `deepsonar-audit` | 读仓 + Agent 自选启发式；产出 Finding | 全局 RoleConfig 显式绑 Audit |
| `verify` | system | `deepsonar-base` | Finding 验证终态提案 | 需动态复现时由项目 RoleConfig 覆盖为 Kali/专项 |
| `explore` / `analyze` / `review` / `code` | role | `deepsonar-base` | 事实收集 / 分析 / 复核 / 改代码 | RoleConfig `NULL` → Base |
| `hub_reason` | hub | `deepsonar-base` | 画布决策与派发 | 通常不需要专项工具链 |
| `report` | system | `deepsonar-base` | 任务总报告 | 通常不需要专项工具链 |

角色镜像来源只由平台决定（#674/#691）：Job 缺省取全局 RoleConfig `runtime_image_key`，为空落到角色官方默认；项目不再持有镜像策略、角色→镜像映射或版本钉死。官方镜像默认可用（`deepsonar-base` 永不可停用，其它官方可排除）；第三方须平台 `visible_project_ids` 绑定后再由项目启用。`project_opt_in` 仅作元数据（如启动 warmup 跳过重镜像），不作为 Hub/角色选图硬门。

## 官方镜像能力表

| `image_key` | 默认适用角色 | 工具摘要（预装） | 明确不包含 | 缺能力纪律 | Scheduler 边界 |
| --- | --- | --- | --- | --- | --- |
| `deepsonar-base` | explore / analyze / review / code / hub / verify / report | Node.js 与[受治理通用 CLI](CLI_CAPABILITIES.md)，包括文件查找 `file.discovery.fd` | JDK/Maven/Go/Rust 完整矩阵、Kali metapackage、专项浏览器/DB/设备协议、`yq` 和 `patch` | 缺命令 → 说明限制 / `capability_unavailable`；动态 verify 不得用静态叙述冒充 runtime | 无专项块（verify+非 base 才有 Runtime test 块） |
| `deepsonar-audit` | audit | Base 受治理 CLI 能力 + binutils 等审计辅助；**不**预装 Semgrep/gitleaks/shellcheck 决策扫描器 | SAST/密钥扫描器、Chrome/设备协议全家桶、`yq` 和 `patch` | 同左；Finding 仍须可复查证据；CLI 输出不得直接升格 Finding | 无专项块 |
| `deepsonar-kali-minimal` | test（默认） | Temurin 8/11/17 + Maven 3.10.3、Python 3.10–3.14+uv、Go、Rust，以及无特权动态调试工具（`netcat-openbsd`/`nc`、`socat`、`openssl`、`bind9-dnsutils`/`dig`、`iproute2`/`ip`/`ss`、`procps`/`ps`、`sqlite3`）；无预置 `.m2` | Kali metapackage/GUI、DinD、完整 DB/Compose、`fd` 和 `yq` | Runtime test 纪律；缺工具按角色证据边界报告 | Runtime test（test / 动态 verify） |
| `deepsonar-chrome-test` | 项目覆盖 test/verify/… | 钉死 Chromium + CDP（playwright-core connectOverCDP） | 第二套 Chromium、完整 Playwright browsers、Selenium Grid、桌面 GUI | CDP/浏览器不可用 → 按角色证据边界报告；禁止源码叙述冒充 DOM | **任意角色**注入 Chrome CDP |
| `deepsonar-chrome-audit` | 项目覆盖 audit/… | git + Clang/LLVM + binutils；Agent 自选检查 | 固定扫描脚本/规则包、Chromium 浏览器本体、决策扫描器 | 缺工具 → 按角色证据边界报告；禁止把静态 C++ 当浏览器结果 | **任意角色**注入 Chrome/C++ audit |
| `deepsonar-chrome-fuzz` | 项目覆盖 test/… | 钉死 V8 `d8` + libFuzzer/AFL++/sanitizer | toy d8、第二套 V8、完整 Chrome 浏览器 | 缺 d8/构建失败 → 按角色证据边界报告 | **任意角色**注入 Chrome/V8 fuzz |
| `deepsonar-chrome-asan` | 项目覆盖 test/verify/…（仅 `linux/amd64`） | 钉死预编译 Chromium ASAN（position `1739884`，`/opt/chromium-asan/chrome`）+ `llvm-symbolizer` + `clang`/`lld` + `gdb`（默认沙箱 `drop_capabilities=["ALL"]` + `no_new_privileges=true` 下支持离线二进制/符号/core dump 排查；在线 `ptrace` 启动/附加默认受限，须显式放开权限或仅在允许环境中执行）+ 包装脚本 `/opt/deepsonar/bin/chromium-asan`；默认 `ASAN_OPTIONS=detect_leaks=0:abort_on_error=1:symbolize=1`；容器内需 `--headless=new --no-sandbox`；建议沙箱内存 `>=4096 MiB`（推荐 `4096–8192 MiB`） | `linux/arm64` 构建、第二套 Chromium、V8 `d8` fuzzing、运行时下载或浮动 `latest`、默认在线 `ptrace` 附加 | 内存不足 4096 MiB 或非 amd64 宿主 → 按角色证据边界报告 `inconclusive` / `needs_human`；禁止静态叙述冒充 ASAN 栈 | **任意角色**注入 Chrome ASAN |
| `deepsonar-openharmony-test` | 项目覆盖 test/… | 源码同步/构建 + 官方 `hdc` 设备协议 | DevEco/完整 SDK、把 gdb/strace 当设备协议 | `hdc list targets` 空 → 按角色证据边界报告 | **任意角色**注入 OH hdc |
| `deepsonar-openharmony-audit` | 项目覆盖 audit/… | 主机 Clang/tidy/cppcheck/sparse + ASan/UBSan | 设备协议 hdc、密钥扫描器、DevEco | 缺主机工具 → 按角色证据边界报告；禁止把构建日志写成设备结果 | **任意角色**注入 OH host audit |
| `deepsonar-openharmony-fuzz` | 项目覆盖 test/… | 主机 libFuzzer/AFL++ + sanitizer | DevEco、toy harness | 缺工具链 → 按角色证据边界报告 | **任意角色**注入 OH host fuzz |
| `deepsonar-mobile` | 项目覆盖 audit/test/… | Android JADX/apktool/…/rust-asc（droidasc 兼容；droidasc-python 显式回退）/apkcheckpack/adb/Frida；iOS libimobiledevice；OH HAP/hdc；`.so` radare2/LIEF | MobSF/jadx-gui/Burp/IDA/Ghidra/DevEco/第三方 MCP/mitmproxy；禁止 droidasc `--gui` | 空 adb/hdc/idevice → 按角色证据边界报告；勿用 JADX/droidasc 叙述冒充设备/流量 | **任意角色**注入 Mobile protocols |
| `deepsonar-reverse` | 项目覆盖 audit/analyze/… | 钉死 REA CLI 7.2.0 + Ghidra 12.2 + 完整 JDK 25；能力 id `binary.rea.cli`；历史 amd64 实测见 `reverse-amd64-measurements.json`；压缩预算暂定 2800 MiB；Job 建议 ≥4 GiB；schema 官方目录种子（project_opt_in，#691 项目可排除）；v0.5.5 已发布 digest `sha256:45b53827…` 保持不可变登记 | MCP、常驻 REA、Hopper/IDA、动态调试；非全局默认；不进入 mobile；原生双架构 CI/真实 Job/三通道发布已实证（#718 关闭） | REA/Ghidra 不可用 → 按角色证据边界报告；勿用 binutils/radare2 冒充深度反编译 | **任意角色**注入 Reverse / REA+Ghidra |

Harness 出处：`agent-harness/chrome-*-runtime.json`、`mobile-runtime.json`、`reverse-runtime.json`、`openharmony-test-runtime.json`、`kali-minimal-runtime.json`、`runtime-images.json`；Dockerfile 头注释、`tool-manifest.json` 与 `runtime-manuals/catalog.json` 为构建期契约。完整手册在镜像内固定为 `/opt/deepsonar/manuals/`，Worker 按 `index.json` 定位当前镜像的工具章节。

## Hub 目录与操作者 UI

- Hub 通过 `list_available_runtime_images` 按需查询可用镜像和工具清单。启动环境保留内置摘要，首轮提示词不附加镜像索引。镜像标识必须来自本轮查询结果。
- 市场页仍主要展示 `description` / `tools_json`；RoleConfig 选择器 hint 对已知 key 附「不包含」一句话（`apps/web/src/runtime-image-boundary.ts`，与 Hub 目录同 key）。
- 镜像详情页更重的结构化展示可 follow-up，不以 UI 为 #565 验收主路径。

## 工具说明书（#588）

每个官方运行镜像（含 base）必须在镜像内提供完整工具说明书，路径统一为 `/opt/deepsonar/manuals/`（`INDEX.md` + `tools/*.md`）。

- 仓库源：`agent-harness/runtime-manuals/catalog.json`；每个镜像的继承工具在目录中完整展开。
- 构建：`materialize-runtime-manuals.mjs` 按最终 `tool-manifest.json` 生成 `index.json`、`INDEX.md` 与逐工具章节；标签固定为 `/opt/deepsonar/manuals/index.json`。
- 验收门禁：`test-runtime-manuals.mjs` 校验 12 个官方镜像、字段、覆盖、Dockerfile 与 fingerprint；`test-runtime-manuals-runtime.mjs` 在断网降权容器中重算摘要并核对实际文件。
- Worker 发现：`withRuntimeTestToolchainPolicy` 对任意已解析官方镜像注入 manuals 阅读要求；专项边界策略亦指向 `INDEX.md`。
- 说明书须覆盖 Agent 面向工具/包装入口（含继承工具），区分内部依赖；失败分类不得一律 `needs_human`。

## 校验

- `apps/scheduler/src/domains/role-runtime-snapshot/role-runtime-snapshot.characterization.test.ts` 锁定 policy 字符串、专项 key 集合与本文档关键锚点。
- 改默认角色镜像或专项边界时：同步改 `DEFAULT_RUNTIME_IMAGE_BY_ROLE` / schema 种子 / `SPECIALTY_RUNTIME_IMAGE_POLICIES` / 本文 / Web one-liner。

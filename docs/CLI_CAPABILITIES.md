# 通用 CLI 基础能力包（#611）

> **状态：as-built（phase 1）**。镜像工具手册见 [`RUNTIME_TOOL_MANUALS.md`](RUNTIME_TOOL_MANUALS.md)；镜像选型见 [`RUNTIME_ROLE_IMAGE_MATRIX.md`](RUNTIME_ROLE_IMAGE_MATRIX.md)。

DeepSonar 将通用命令行工具建模为**受治理、可插拔**的 Agent 能力模块，与 Capability Pack（Skill 契约信封）并列登记，但使用独立 schema `deepsonar.cli-capability/v1`。

## Phase 1 能力目录

| 能力 ID | 工具 | 默认可用 | 说明 |
| --- | --- | --- | --- |
| `text.search.rg` | `rg` | 是 | 源码/配置/日志文本搜索 |
| `file.discovery.fd` | `fd` | 是 | 按文件名或路径查找。适用于 base、audit 和继承基础层的镜像，不含独立构建的 `deepsonar-kali-minimal` |
| `json.query.jq` | `jq` | 是 | JSON 查询与转换 |
| `yaml.query.yq` | `yq` | **否** | 官方镜像未安装 `yq`，提案返回 `tool_missing` |
| `source.control.git` | `git` | 是 | 版本、提交、差异与历史 |
| `file.inspect.file` | `file` | 是 | 文件类型提示 |
| `evidence.hash.sha256sum` | `sha256sum` | 是 | 证据摘要（base 镜像 coreutils） |
| `patch.diff` | `diff` / `patch` | **否** | 基础镜像有 `diff`，没有 `patch`。两者组成的能力未开放，提案返回 `tool_missing` |
| `execution.timeout` | `timeout` | 是 | 限制命令墙钟时间（coreutils） |
| `archive.extract` | `tar` / `unzip` / `xz` | 是 | 解压与检查交付物 |

专项工具 `strings` / `readelf` / `objdump` / `nm` / `sqlite3` / `curl` **不**纳入本基础包；`curl` 继续受网络出口策略控制。

`binary.rea.cli`（REA/Ghidra 深度原生解析）登记在 CLI 目录中，但**仅**兼容 `deepsonar-reverse`；说明见 [`REA_CLI_CAPABILITIES.md`](REA_CLI_CAPABILITIES.md)。

## 镜像与手册边界

- [Dockerfile.agent](../deploy/Dockerfile.agent) 在 base 与 audit 分层前按架构校验下载包摘要，安装 `/usr/local/bin/fd` 并运行 `fd --no-require-git`。不依赖 `fdfind` 别名。Kali 不经过这一层，提案 `file.discovery.fd` 返回 `incompatible_image`。
- `sha256sum`、`timeout`、`tar` 和 `diff` 来自上游系统包。OpenHarmony 镜像显式安装 `patch`，Kali 通过 `build-essential` 的依赖安装。单个命令有手册，不会自动开放组合能力。
- `manual_paths` 用 `agent-harness/runtime-manuals/catalog.json#镜像键/条目 ID` 引用[手册目录](../agent-harness/runtime-manuals/catalog.json)。构建时为每个兼容镜像展开对应条目。Worker 从 `/opt/deepsonar/manuals/index.json` 查找本镜像的 `tools/*.md`。`yaml.query.yq` 和 `patch.diff` 未开放，`manual_paths` 为空。

## 控制面流程

1. **目录**：`list_capabilities` / `search_capabilities` / `describe_capability` 返回上表 id；`describe_capability` 额外附带完整 `cli_capability` 元数据。
2. **Hub**：只能引用目录中已登记能力；`list_available_runtime_images` 的 base/audit 条目 `capabilities` 含已默认可用的 CLI 能力 id。Intent 可通过 `cli_capability_ids: string[]` 提案。
3. **Scheduler 校验**：`admitCliCapability` / `admitCliCapabilities` 对未登记、镜像不兼容、工具未上架（`default_available=false`）、或运行时安装请求返回结构化 `capability_unavailable`（不得静默降级为未登记 shell）。
4. **Job 快照**：准入成功后冻结 `cli_capabilities: FrozenCliCapability[]` 与 `cli_capability_pack.pack_fingerprint`。
5. **证据语义**：结果 schema `deepsonar.cli-capability-result/v1` 固定 `is_finding: false`；CLI 输出只作 Evidence/Fact 输入，不可直接升格为安全 Finding，也不可替代 LSP/AST/污点分析。

## 用量限制

调用额度 `max_calls_per_job` 未配置或为 `0` 时不限，显式正整数才限制；非法值拒绝。内置能力包不再声明默认 token 额度，已冻结 Job 的显式额度保持原值。超时、单响应/输出字节限制、路径与权限校验仍保留。

CLI 调用额度目前是目录/冻结元数据，尚无统一执行计数器；此调整不声称补齐 CLI 正数额度的运行时执行。

## 非目标（本阶段）

- 不为全部镜像一次性安装全部工具；禁止 Job 内 `apt`/`npm`/`pip` 或网络下载工具。
- 不把浏览器 / 移动端 / Fuzz 专项工具并入本包。
- 运行镜像的重建和推送需另行安排，既有镜像不会自动获得新版手册。

## 测试

```bash
pnpm ci:unit:cli-capability
pnpm ci:unit:capability-pack
pnpm ci:unit:runtime-manuals
# 仅在已设置隔离测试库 TEST_DATABASE_URL 时运行
pnpm ci:integration:hub-runtime-image
```

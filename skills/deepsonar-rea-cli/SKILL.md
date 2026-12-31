---
name: deepsonar-rea-cli
description: 在 DeepSonar deepsonar-reverse 镜像内通过受治理 REA CLI（非 MCP）对 ELF/.so/PE 做有界深度静态分析，并按证据链归档结果。
---

# DeepSonar REA CLI（深度二进制解析）

仅在冻结镜像为 `deepsonar-reverse` 时使用。平台是控制面：能力由目录、准入与镜像 digest 约束。不得安装额外工具、不得注册 MCP、不得启动常驻 REA 服务。

## 钉死基线

- `rea-agents@7.2.0`（tag `rea-agents-7.2.0` / commit `b945c9c83362fc49e12082378d09f77b2a386544`）
- Ghidra `12.2`，`GHIDRA_INSTALL_DIR=/opt/deepsonar/ghidra`
- 完整 64 位 JDK 25：`JAVA_HOME=/opt/deepsonar/jdks/25`
- Node engines：`^22.23.4 || ^24.22.1 || >=26.12.1`（继承 `deepsonar-base`，构建期校验）
- `GHIDRA_HEADLESS_MAXMEM=1536m`；Job 建议至少 4096 MiB / 2 CPU / 600 s

## 发现与手册

1. 先读 `/opt/deepsonar/manuals/index.json`，再读 REA / Ghidra / Java 章节。
2. 通过平台 `list_capabilities` / `describe_capability` 确认 `binary.rea.cli` 已准入并冻结进 Job。
3. 调用前执行 `reverse-env.sh --check` 或 `rea doctor --provider ghidra --json`。

## 推荐 CLI（provider=ghidra）

对绝对路径样本使用 `--json`，优先复用一次 `function` dossier，限制追踪深度与返回体积：

```bash
mkdir -p /workspace/analysis
rea analyze /workspace/sample --provider ghidra --json > /workspace/analysis/analyze.json
rea search /workspace/sample "strcpy" --provider ghidra --json > /workspace/analysis/search.json
rea function /workspace/sample main --provider ghidra --json > /workspace/analysis/function.json
# 地址必须来自本次样本的分析结果，不复制示例地址。
rea decompile /workspace/sample main --provider ghidra --json > /workspace/analysis/decompile.json
rea instructions /workspace/sample main --provider ghidra --json > /workspace/analysis/instructions.json
rea xrefs /workspace/sample main --provider ghidra --json > /workspace/analysis/xrefs.json
rea trace-native-values /workspace/sample main --provider ghidra --max-depth 1 --max-functions 4 --max-call-sites 16 --max-nodes 128 --max-edges 256 --limit 32 --json > /workspace/analysis/trace.json
jq -c '{source:{kind:"inline",evidence:.},view:{kind:"native",facet:"value_flow_summary",offset:0,limit:32}}' /workspace/analysis/function.json > /workspace/analysis/view.json
rea inspect-analysis-view /workspace/analysis/view.json --json > /workspace/analysis/view-result.json
```

先保存完整原始文件，再按已返回的分页范围读取视图；不要把大段 JSON 直接塞入模型上下文。记录退出码、输出字节数和实际截断标记；超时、取消或部分 JSON 也必须在清理前归档。`main` 是公开样本的函数名，真实目标先用 `analyze` / `search` 取得有效符号或地址。

可用 `--snapshot /workspace/analysis/sample.json` 复用精确查询缓存（`trace-native-values` 不支持 `--snapshot`）；快照不是持久 Ghidra 工程数据库。

## 证据与语义边界

在沙箱清理前保留：原始 JSON、脱敏 stderr、退出码、截断/部分完成标记、分析限制、样本 SHA-256、Job/Attempt、工具版本、镜像 digest、脱敏 argv。失败、取消或超时也归档已取得片段；未完成结果不得解释为成功。

伪代码与静态值流 **不等于** 原始源码、动态证明或已验证漏洞。CLI 输出只作 Evidence/Fact 输入（`is_finding: false`），Finding 必须走独立 Verify。

## 归档后经 Control API 提交 Fact

`binary.rea-cli` 扩展只接受已发布的 `evidence_key`。不得把 CLI stdout 当语义事件，不得自行填写 verified 或 confirmed。先读取 `/workspace/.deepsonar/runtime-manifest.json` 的 `job_id`、`attempt_id`、`runtime_image.digest` 与 `cli_capabilities`，缺失或未冻结时立即停止。

打包与脱敏脚本示例见 [归档与上报脚本示例](references/archive-snippet.md)。生成 `evidence/publish.json` 与 `evidence/fact.json` 后，按强制注入的 `deepsonar-control` Skill，使用当前 Job 的 `DEEPSONAR_API_BASE_URL`、短期 token 与新 `Idempotency-Key`：

1. POST `/operations/publish_shared_asset`，JSON body 为 `evidence/publish.json`（推荐传 `role: "evidence"` 与 `tags`，如 `["rea", "binary", "static-analysis"]`；默认 `lifecycle: "canvas_artifact"`，跨画布长期复用时再显式设为 `project_reusable`）；确认 `accepted: true`。
2. POST `/operations/emit_fact`，JSON body 为 `evidence/fact.json`；确认 `accepted: true`，失败读 `RepairFeedback`，不得换控制通道。
3. Host 按同一项目、Job 与活动 Attempt 校验已归档 CAS 内容摘要及冻结镜像、能力与预算，生成 claim/evidence 均为 `unknown` 的 Fact/Artifact；这证明归档完整性与归属，不证明 agent-reported 输出真实执行，更不证明漏洞成立。独立 Verify 另行取证。

长任务在 Job 仍运行时主动发布前缀 checkpoint（`exit_code: null`、真实截断标记与限制），成功后再发布完整版本。Job 取消或超时后 token 会撤销，已归档前缀保持 `inconclusive`。命令级 `timeout` 只管单次调用；最终硬控制、取消与资源回收由 Scheduler/OpenSandbox 执行。归档前清除输出与 `argv` 中的敏感信息，不得将 token、凭据或完整进程环境写入 Evidence。

## 失败纪律

- 镜像未准入、能力未冻结或冻结快照不可解析 → 报告结构化 `capability_unavailable`，禁止临时 `npm i` 或扩大网络。
- 缺 native decompiler 或 `rea doctor` 失败 → 按角色证据边界报告，不得用 binutils/radare2 叙述冒充 REA/Ghidra 深度结果。
- 硬控制沿用 Job 沙箱 CPU/内存/PIDs、网络策略、deadline、取消与 Reaper；薄 launcher 不提供不可绕过的累计调用计数器。

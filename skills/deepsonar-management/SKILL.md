---
name: deepsonar-management
description: 通过 DeepSonar API 管理调度平台：先拉 OpenAPI/schema 再操作；项目、standard/compose/定时任务、项目目标驱动（goal_dispatcher）、只读交付摘要、Job 生命周期，画布 Fact/广播/人工消息、Finding/OpenUI 与离线 HTML 报告，RoleConfig、Provider、Skill 模块源、凭据、运行时镜像市场与平台导入导出。创建、拆分或重新下发平台任务前必须使用；普通仓库代码工作不套业务模板。当需要以程序化方式操作 DeepSonar 时使用。
---

# DeepSonar Management

让外部 Agent（Codex / Claude Code / CI）通过最小权限 API Token 管理 DeepSonar，不依赖浏览器。除报告下载与 Markdown schema 外，动作输出结构化 JSON（stdout）。

## 平台任务下发入口（必须执行）

创建、拆分、重新下发平台任务时，先读并执行 [任务下发流程](references/task-dispatch.md)，再按需选择白盒或黑盒检查表。该流程覆盖请求理解、有界上下文、方式选择、关键缺口、完整说明和统一复核；不能只填检查表或直接复制命令。生成说明使用其中模板，按需参考 [完整示例](references/task-dispatch-examples.md)；维护此 Skill 时运行 [场景验收](references/task-dispatch-acceptance.md)。普通仓库代码工作不触发此业务流程。

## 使用方式与先拉 Schema（豁免鉴权）

契约以**运行中调度器**为准，不要只依赖静态文档：

```bash
export DEEPSONAR_BASE_URL=http://localhost:3100
export DEEPSONAR_API_TOKEN=deepsonar_dev_xxxxxxxx_xxxxxxxx   # 见 references/permissions.md

python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" schema openapi    # GET /openapi.json
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" schema summary    # 端点 + scope 摘要
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" schema markdown   # GET /schema.md
```

复杂 JSON（`--data` / `--rules` / `--payload`）可内联或传 `@path/to/file.json`。Windows 下部分 `curl` 响应带 UTF-8 BOM，用 Python 读取时设 `encoding="utf-8-sig"`；无 `jq` 时用 `python -X utf8 -c "import json; ..."`。

## 命令分组速览

完整子命令清单、参数与未纳入 CLI 的 HTTP 端点见 [CLI 命令速查](references/cli-cheatsheet.md)。

| 命令组 | 主要用途 |
| --- | --- |
| `health` / `schema` / `readiness` | 健康检查、拉取运行时契约、核对全局与项目就绪状态 |
| `projects` / `tasks` / `goal` / `canvases` | 项目与任务画布创建、定时、暂停、启动、重试，以及项目目标驱动配置 |
| `delivery` | 只读交付基线核对摘要（全局或单项目，零写操作） |
| `jobs` / `facts` / `messages` / `findings` / `reports` | Job 观测与控制、Fact 复核、人工消息、Finding 处置与报告导出（含 `markdown` / `sarif` / `openui` / `html`） |
| `settings` / `project-settings` / `events` | 全局与项目并发/规则配置、幂等事件注入 |
| `roles` / `role-configs` / `credentials` / `skills` | 角色与指令偏好、Credential 账号与模型目录、Skill 源管理 |
| `runtime-images` / `assets` / `exports` / `imports` | 镜像准入与官方目录同步、共享资产、`.deepsonarpack` 迁移 |

## RoleConfig 与凭据先行约束

全量 PUT 前先读取当前全局配置并保留未改动字段，机器契约以运行中 `/openapi.json` 及仓库 `apps/scheduler/src/role-config-schema.ts`（`RoleConfigPutBody`）为准：

```json
{
  "agent_cli": null,
  "dsh_task_mode": "standard",
  "model": null,
  "context_window_tokens": null,
  "env_keys": [],
  "env_vars": {},
  "modules": [],
  "skills": [],
  "commands": [],
  "mcps": [],
  "subagents": [],
  "platform_tools": {},
  "instructions_markdown": null,
  "runtime_image_key": null,
  "runtime_knobs": {},
  "config_files": []
}
```

- **凭据先行（credential-first）**：Scheduler 按项目范围、CLI/Provider 白名单、Hub selector 与模型目录筛选 active Credential，再由账号决定 CLI。RoleConfig 不绑定账号，服务端拒绝 `credentials` 与 `reasoning` 字段。
- **全局与项目边界**：全局 `agent_cli: null` / `model: null` / `runtime_image_key: null` 表示不设全局覆写（系统底座）；`reasoning` 在 Credential `settings_config_json` 中配置。项目 RoleConfig 不接受 `agent_cli`、`model`、`runtime_image_key`，仅可通过非空 `sandbox_limits` 做受上限约束的资源覆盖。项目设置解析见 [接口契约](references/api.md#设置规则与项目-agent-授权)。
- **保留独立字段**：`dsh_task_mode` 为 `standard` 或 `ptc`；更新 Prompt 不得重置上下文窗口、runtime knobs、工具/能力与配置文件。`platform_tools` 未声明项默认启用，`mark_job_done` 不可关闭。
- **Finding 协议**：默认 CVSS 3.1（接受 3.1/4.0），UI 模式为 `hybrid` / `fixed`，`finding_protocol` 走设置顶层字段，不写进 `rules`。
- **内置提示词基线**：内置角色只读基线随代码发版自动演进；`role-configs acknowledge-builtin <roleConfigId> --expected-builtin-sha256 <sha256> [--expected-version <v>]` 标记已知悉基线更新（不改用户自定义），`role-configs reset-instructions <roleConfigId> --expected-version <v>` 将提示词层重置为默认 `append` 空值（保留工具、模块、模型等其他配置），版本或基线不一致时服务端返回 `409` 保护最新数据。

## 推荐工作流：核对授权 → 配多模型 → 下发审计

```bash
# 1) 健康与契约
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" health
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" schema summary

# 2) 核对或新建凭据与模型目录（仅支持当前受支持 CLI：pi / dsh）
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials list
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials create --name pi-proxy --provider openai --agent-cli pi --secret '...' --settings-config @pi-settings.json
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials models <credentialId>

# 3) 确认镜像市场已有 trusted 版本（real 模式硬门槛）
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images list
# 本地镜像采用分两步：先 detect-local，核对 image_id 后再 adopt-local（images:approve）。

# 4) 核对全局 RoleConfig（不绑定 Credential）
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs global

# 5) 建项目、启用 Hub/出网，按需开启目标驱动或下发单次任务（先执行 references/task-dispatch.md）
# - 持续围绕项目目标自动评估推进：用 goal set / goal new-round / goal state / goal message / goal get
# - 单次明确边界任务：用 tasks create（长说明支持 --content @task.md）
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" projects create --name "target-audit" --description "https://github.com/org/repo"
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" project-settings update <projectId> --rules '{"hubEnabled":true,"allowEgress":true}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal set <projectId> --goal @goal.md --max-concurrent-tasks 2
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal get <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks create <projectId> --title "全量审计" --content "目标仓库与边界说明" --allow-egress true

# 6) 观测与恢复：快照未漂移用 resume，配置已变更用 rerun-current
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs list --project <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs rerun-current <jobId>
```

## Real 模式前置清单（缺一不可）

| 项 | 说明 |
| --- | --- |
| `AGENT_MODE=real` | `.env` 配置；`fake` 只跑状态机 |
| 主密钥 | `DEEPSONAR_MASTER_KEY_FILE` 或 `DEEPSONAR_MASTER_KEY`（32 字节） |
| 活跃 Credential | 对项目可见、命中 CLI/Provider 白名单且模型目录兼容 |
| 可信镜像版本 | `runtime_image_versions.trust_status=trusted` 且 `image_ref` 含 `@sha256:`；官方 digest 由 `DEEPSONAR_OFFICIAL_*_IMAGE` 引导，本地 Docker 存在对应 digest |
| 并发配置 | `maxGlobalJobs` / `maxJobsPerProject` 未配置时不限（`null`），`maxConcurrentProvisioning` 默认值见 `apps/scheduler/src/config.ts` 与 `GET /global-settings`；库内显式 `null` 或正整数（1–1000）优先于 `.env` |
| Schema 基线 | 对照同一 checkout 的 `database/schema.sql` 与 `apps/scheduler/src/schema-version.ts` 及目标启动校验；`/schema` 只核对 HTTP 契约，非空库版本不符即 fail closed |
| 鉴权与存储 | `DEEPSONAR_AUTH_REQUIRED=true` 时需 Bearer（应急用 `DEEPSONAR_ADMIN_TOKEN`）；`BLOB_DIR` 可写，对象存储配置见 `BLOB_STORE=fs` 或 `s3` |

## 运维要点

1. **清业务数据禁用 `TRUNCATE projects CASCADE`**：会级联清空 `credentials` 与 `role_configs`。显式清理业务表并保留 `credentials`、`agent_roles`、`role_configs`、`skill_sources`、`runtime_images*`、`users`、`schema_meta`、`global_settings`。`.deepsonarpack` 不含凭据明文，删除后须重新创建。
2. **Schema 变更与升级**：先 `pg_dump -Fc` 备份，再按授权对空库重建基线并按需导入 `.deepsonarpack`；平台不做自动增量 migration。
3. **RoleConfig 镜像错误**：`runtime_image_key 没有可信版本` 表示缺少 `trusted` 版本；`PATCH .../runtime-image` 返回 `404` 表示调度器未重启加载新路由。第三方镜像须平台可见且项目启用，不支持项目钉版本。
4. **快照冻结与热重载**：Job 快照创建时冻结，修改 RoleConfig 不影响已创建 Job。`tsx watch` 重载会使运行中 Job 变为 `orphan`；身份未漂移时用 `jobs resume`，遇 `409 SNAPSHOT_STALE` 改用 `jobs rerun-current`。
5. **并发值未按 `.env` 生效**：库内 `global_settings.rules_json` 优先级高于 `.env`，须用 `settings update` 更新持久化规则。
6. **请求头与端口细节**：无 body 的 POST（`sync` / `test` / `resume` / `models-refresh`）不要带 `Content-Type: application/json`；调度端口变量为 `SCHEDULER_PORT`（默认 `3100`）；Windows 下 `Start-Process` 使用 `pnpm.cmd` 全路径。

## 边界

- 不读取 Credential 明文，不绕过 Scheduler 直改 Job 状态（只用 `cancel` / `resume` / `rerun-current` / `priority` / `retry`）。
- 除非用户明确要求并授权，不直接操作 Docker 或数据库，不创建/吊销 API Token，不查询审计日志。
- `tasks delete`、`exports delete`、`imports delete` 会删除持久化对象，仅在用户明确指定目标并确认后执行。
- AgentPack（`deepsonar.agentpack/v1`）仅由 Web 本地导入安装，无服务端 `/agent-packs` 端点。
- 镜像只能来自市场与 RoleConfig `runtime_image_key`，不得将任意镜像 ref 写入任务内容或 Hub prompt。

## 参考

- [CLI 命令速查](references/cli-cheatsheet.md) — 全量 CLI 子命令与未覆盖 HTTP 区域
- [端点契约](references/api.md) — 完整 HTTP 路径、参数与响应（与 `/schema.md` 同步）
- [权限与 Scope](references/permissions.md) — 最小权限对照（角色/凭据 `agents:*`、镜像 `images:*`）
- 运行时权威：`GET /openapi.json`、`GET /schema?format=summary`

已提供任务契约须满足通用完整性，按 [下发指南第 9 节](references/task-dispatch.md#9-通用任务标准与研究候选767--794-首片) 绑定整契约与逐判据 Fact；`task_defined` 不绕过，赏金只追加筛选，研究候选不代表高置信提交资格或目标完成。

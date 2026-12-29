# DeepSonar Management CLI 命令速查

执行前先设置目标地址与最小权限 Token：

```bash
export DEEPSONAR_BASE_URL=http://localhost:3100
export DEEPSONAR_API_TOKEN=deepsonar_dev_xxxxxxxx_xxxxxxxx   # 见 references/permissions.md
```

所有命令统一通过 `${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py` 调用。复杂 JSON（`--data` / `--rules` / `--payload`）可以内联，也可以传 `@path/to/file.json`。

## 健康与项目

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" health
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" projects list
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" projects create --name my-audit [--description ...]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" projects get <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" projects update <projectId> --data '{"description":"..."}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" projects archive <projectId>
```

## 任务（Canvas）

一次任务对应一个画布，Hub 会按项目规则自动跟进。创建、拆分或重新下发平台任务前，必须先执行 [任务下发流程](task-dispatch.md)，并按需使用 [白盒检查表](whitebox-checklist.md) 或 [黑盒检查表](blackbox-checklist.md)。材料、凭据引用、账号或构建入口未知时写「缺失」，不得补写成已确认。

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks create <projectId> --title "审计 auth 模块" --content "目标是 https://github.com/org/repo 的 src/auth，自行决定如何获取材料" --kind standard --allow-egress true
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks create <projectId> --title "长说明任务" --content @task.md --kind standard
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks create <projectId> --title "组合验证" --kind compose --seed-finding-ids '<findingId1>,<findingId2>'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks create <projectId> --title "明早执行" --kind standard --schedule-beijing-8am true
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks create <projectId> --title "定时执行" --kind standard --scheduled-start-at 2026-08-20T01:00:00.000Z
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks update <canvasId> --title "更正标题" --content "补充边界与完成标准"
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks pause <canvasId>   # drain pause；不强杀已运行 Job
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks start <canvasId>   # 不清 schedule、不重试失败 Job
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" tasks retry <canvasId>
```

## 项目目标驱动（`goal_dispatcher`）

长目标与长补充指引支持传 `@path/to/file.md` 从 UTF-8 文件读取：

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal get <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal set <projectId> --goal @goal.md --max-concurrent-tasks 2
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal new-round <projectId> --goal "第二轮目标" --max-concurrent-tasks 2
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal state <projectId> --action pause|resume|recheck
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" goal message <projectId> --body @reply.md [--message-id <id>] [--round-id <id>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" delivery summary [<projectId>] [--batch <id>] [--baseline-status <status>] [--verdict <verdict>] [--search <kw>] [--limit 50]
```

## Job 与证据

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs list [--project <projectId>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs get <jobId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs events <jobId> [--cursor ...] [--limit 100]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs evidence <jobId>   # evidence manifest
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs evidence-session <jobId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs evidence-session-download <jobId> --out session.ndjson
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs evidence-stream <jobId> [--cursor ...] [--limit 100] [--tail true]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs create --project-id <projectId> --type explore [--title ...] [--payload '{...}']
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs priority <jobId> --priority 10
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs cancel <jobId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs resume <jobId>   # 旧冻结快照重新执行；身份漂移时 409 SNAPSHOT_STALE
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" jobs rerun-current <jobId>   # 按当前 RoleConfig/Credential/运行时完整重冻后重新执行
```

## Finding、画布、人工消息与报告

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" findings list [--project <projectId>] [--canvas <canvasId>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" findings get <findingId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" findings disposition <findingId> --disposition confirmed_vuln [--note ...]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" findings comment <findingId> --body "..." [--request-hub false]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" findings link <findingId> --url https://tracker/item [--link-type ticket]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" canvases list <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" canvases get <canvasId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" canvases broadcasts <canvasId> [--limit 100]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" facts list <canvasId> [--verification-status needs_human] [--evidence-kind review,test]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" facts get <canvasId> <nodeId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" facts verify <canvasId> <nodeId> --status verified [--note "..."]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" messages list <canvasId> [--limit 100]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" messages send <canvasId> --message-id <uuid> --target-kind hub --body "请继续核查"
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" messages send <canvasId> --message-id <uuid> --target-kind job --target-node-id <nodeId> --body "请验证此路径" [--attachment-version-ids '<versionId1>,<versionId2>']
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" messages send <canvasId> --message-id <uuid> --target-kind request --request-id <requestId> --expected-revision 0 --body "请继续排查"
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports get <canvasId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports finding <findingId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports finding-create <findingId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports markdown <reportId>     # Markdown 原文
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports sarif <reportId>        # SARIF 原文
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports openui <reportId>       # OpenUI DSL 原文
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports html <reportId> --out report.html   # 离线 HTML 报告
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" reports retry <canvasId>
```

## 事件注入与设置

调度并发由数据库 `global_settings.rules_json` 优先控制，`.env` 仅在库未配置时提供启动默认。未显式配置时，`maxGlobalJobs` 与 `maxJobsPerProject` 不设上限（`null`），具体生效值以 `settings get` 与 `apps/scheduler/src/config.ts` 为准；`0` 仅暂停对应 CLI。角色由 Hub/Job 按项目可见目录选择，项目设置没有角色启用开关。

```bash
# 事件注入（幂等 source + event_id）
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" events push <projectId> --source ci --event-id build-123 --event-type build_done --content "..."

# 全局与项目设置（下方数字为按需限流示例）
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" settings get
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" settings update --rules '{"maxHubRounds": 8}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" settings update --rules '{"maxGlobalJobs": 20, "maxJobsPerProject": 5, "maxConcurrentProvisioning": 2, "maxConcurrentByAgentCli": {"pi": 4}}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" settings update --max-global-jobs 20 --max-jobs-per-project 5 --max-concurrent-provisioning 2 --cli-limits '{"pi": 4}'
# rootless Docker + vfs 主机建议将 maxConcurrentProvisioning 设为 1
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" settings update --max-concurrent-provisioning 1
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" project-settings get <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" project-settings update <projectId> --rules '{"hubEnabled": true, "allowEgress": true}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" project-settings update <projectId> --rules '{"maxConcurrentJobs": 2}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" project-settings update <projectId> --rules '{"maxConcurrentJobs": null}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" readiness
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" readiness project <projectId> [--allow-egress true] [--material-source declared]
```

## 共享资产

上传使用原始字节，`--file` 不会把文件内容打印到 stdout。

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" assets project-list <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" assets project-upload <projectId> --asset-key report.json --file report.json --content-type application/json
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" assets finding-list <findingId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" assets platform-list
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" assets download <assetId> --out evidence.bin
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" assets archive <assetId>
```

## 角色与 RoleConfig（`agents:read|write`）

Credential 管理 CLI 与模型；RoleConfig 管理指令、工具/能力与全局偏好，不绑定账号。`<roleId>` 是 `agent_roles.id` UUID（`GET /agent-roles` 或 `bindable.role_id`），不是角色名。

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" roles list
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" roles project <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" roles create --name security_review --description "适合处理的任务与能力边界" [--title ...]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" roles update <roleId> --data '{"description":"..."}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" roles delete <roleId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs global
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs global-put <roleId> --data @role-config.json
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs bindable
# 全局 RoleConfig 的 CLI/镜像轻量 PATCH；不改 Credential/config_files；<roleConfigId> 是 bindable.id
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs agent-cli <roleConfigId> --agent-cli pi
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs runtime-image <roleConfigId> --image-key deepsonar-audit
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs runtime-image <roleConfigId> --image-key null   # 系统底座
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs acknowledge-builtin <roleConfigId> --expected-builtin-sha256 <sha256> [--expected-version <v>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs reset-instructions <roleConfigId> --expected-version <v>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs list <projectId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs put <projectId> <roleId> --data @role-config.json
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" role-configs delete <projectId> <roleId>
```

## Skill 模块源与凭据

LLM provider 是协议 ID，不是厂商品牌；凭据明文不可回读。

```bash
# Skill 模块源
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" skills list
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" skills get <sourceId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" skills create --name my-skills --repo-url https://github.com/org/skills [--branch main]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" skills sync <sourceId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" skills trust <sourceId> --status trusted
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" skills delete <sourceId>

# 凭据
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials list
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials providers
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials get <id>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials impact <id>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials create --name pi-proxy --provider openai --agent-cli pi --secret '...' --settings-config @pi-settings.json [--base-url 'https://...']
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials models-preview --provider anthropic --agent-cli pi --secret '...' --base-url 'https://...' --settings-config @pi-settings.json
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials update <id> --data '{"metadata":{"base_url":"http://127.0.0.1/v1"}}'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials rotate <id> --secret '...'
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials status <id> --status active|disabled
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials delete <id>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials test <id>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials models <id>   # 已缓存模型目录
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials models-refresh <id>   # 连接 Provider 刷新目录
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" credentials compatibility <id> [--agent-cli pi] [--model ...]
```

## 运行时镜像市场（`images:*`）

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images list [--search <kw>] [--project <projectId>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images get <imageId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images import --data @import.json   # 202 入队扫描
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images rescan <versionId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images status <versionId> --status trusted [--reason "..."]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images usage <versionId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images project-enable <projectId> <imageId> --enabled true [--version-id <vid>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images detect-local <imageId> --image-ref deepsonar-base:local
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images adopt-local <imageId> --image-ref deepsonar-base:local --expected-image-id sha256:<64hex>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images registry
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images registry-channel --channel github
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images registry-sync
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images registry-apply --data @runtime-image-registry.json   # images:manage，项目限定 token 被拒
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images registry-pull
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images registry-pull-status
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images official-digest <imageId> --image-ref repo/image@sha256:... [--version 1.0.0]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" runtime-images manual-digest --image-key custom --name "Custom" --publisher team --image-ref repo/image@sha256:...
```

## 项目与平台导出导入（`.deepsonarpack`）

`--file` 上传，`--out` 下载。

```bash
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" exports create --project-id <projectId> --preset project_full --include-blobs true
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" exports create --preset platform_full
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" exports list [--project-id <projectId>]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" exports get <exportId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" exports download <exportId> --out project.deepsonarpack
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" exports cancel <exportId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" imports upload --file project.deepsonarpack
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" imports get <importId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" imports preview <importId>
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" imports apply <importId> --mode create_new [--project-name restored]
python "${CLAUDE_SKILL_DIR}/scripts/deepsonar-api.py" imports cancel <importId>
```

## 未纳入 CLI 的 HTTP 端点

下列区域没有 CLI 子命令，直接按 [references/api.md](api.md) 的 HTTP 契约使用 `curl`（同样受 scope 约束，不要自行拼接路径）：

- 真实设备与租约：`/devices`、`/device-leases`
- API Token 与用户：`/tokens`、`/users`
- 项目知识库：`/projects/:id/knowledge/*`
- 项目 Skill 白名单：`/projects/:id/skill-sources`
- Finding 编纂检索：`candidates`、`lexical-search`、`evidence-trace`
- 镜像目录对账与可见性：`/runtime-images/registry/reconcile`、`/runtime-images/:id/visibility`

# 审计范围、证据可见性与留存

> 状态：**as-built 摘要**（#1484 文档片）。只整理仓库里已经存在的事实，不扩大授权，也不启用任何采集。
> 同步日期：2026-12-09
> 权威来源：`database/schema.sql`、`apps/scheduler/src/openapi.ts`、[运行时视图](architecture/06-runtime-view.md)、[人工续做](HUMAN_CONTINUATION.md)、[ARCHITECTURE.md](ARCHITECTURE.md)。

## 1. 审计：写什么、写到哪

- **表与不可变语义**：`audit_logs`（`database/schema.sql` 的 `CREATE TABLE audit_logs`）带 `actor_type`、`actor_id`、`action`、`project_id`、`resource_type`、`resource_id`、`request_id`、`ip`、`user_agent`、`before_json`、`after_json`、`result`、`error_code`；`at` 有降序索引，`project_id` 有组合索引。
- **append-only 由数据库强制**：同文件里的 `audit_logs_append_only()` 触发器对 `UPDATE`/`DELETE` 直接 `RAISE EXCEPTION`。因此审计行不可改、不可删，也没有「保留期到期清理」的代码路径（本轮检索 `cleanupEvidence|purgeEvidence|evidence_retention` 无命中）。
- **审计与业务同事务**：多个写入点要求审计失败则整体回滚（例如 Finding 处置轮次、Skill 源审批；见[接口边界](architecture/09-interface-specs.md)）。这意味着「业务成功但审计缺失」在已覆盖路径上不会出现。

## 2. 证据：可见性与不可冒充

- **原始过程流不进 `events`**：`events` 只存语义事件；原始过程流落 evidence 冷存储，`stream-bus` 只作非权威实时投递（`apps/scheduler/src/query-planes.ts` 的 `multi_replica` 说明）。
- **补读只认本机可见的 `BLOB_DIR`**：`openapi.ts` 中对 evidence 补读端点的说明写明「只读本机 BLOB_DIR 上的 evidence NDJSON/manifest；游标 `attempt_id:seq`；本副本看不到文件时 `visibility=unavailable`，不把空页当成零丢失；WS 在 unavailable 时以 `4415 STREAM_UNAVAILABLE` 关闭」。未落盘窗口标 `unpersisted`。
- **字节存 BlobStore**：共享资产字节经可插拔 BlobStore（`BLOB_STORE=fs|s3`）存放，逻辑键 `shared-assets/sha256/<aa>/<sha256>`，不进 PostgreSQL JSONB、画布或 Graph YAML（见 [ARCHITECTURE.md](ARCHITECTURE.md) 的 Shared Assets 段）。`fs` 落在 `BLOB_DIR`（`apps/scheduler/src/config.ts` 的 `blobDir`）。
- **人工续做材料是受限封存**：只保存有界文件，先扫路径/大小/SHA-256；符号链接目录、硬链接、特殊文件、平台注入文件、控制目录、CLI 私有配置与凭据缓存不保存；与已知受管秘密匹配即阻断。上限 256 文件、单文件 8 MiB、总计 64 MiB、封存 60 秒超时；文件按 `human-checkpoints/request_id/hash` 落在 `BLOB_DIR`，读取重新校验，跨副本不可见不视为空恢复（见[人工续做](HUMAN_CONTINUATION.md)）。

## 3. 可见性：谁看得到

**审计列表与 Job 证据是两条不同的读取路径，权限不同，不能合并描述。**

- **审计列表 `GET /audit-logs`**：注册在 `admin` scope 下（`apps/scheduler/src/auth.ts`），`project_id` 是**可选筛选**而不是强制限制在调用者的某个项目（`apps/scheduler/src/domains/audit/routes.ts`）。现状是「管理员可跨项目查询、可按项目过滤去收窄」。
- **Job 证据与 Job 详情**：沿用 `tasks:read` 等项目/Job 范围校验（见[接口边界](architecture/09-interface-specs.md)），非项目成员的请求走既有项目范围拒绝。
- **管理端只读投影**：Job 详情、设备绑定诊断、探针状态等投影都只读平台已记录事实，不反推、不重放（例如 `device_binding` 的 `connection_result_recorded` 当前恒为 `false`）。
- **脱敏是分类模块的局部保证，不是全局落盘契约**：`audit_logs.before_json/after_json` 由各调用方自行构造；已知的稳定码与归属投影来自 `pg-input-error`、`credential-refusal` 等分类模块，读取端也只对 credential 类做特定投影（`domains/audit/routes.ts`）。因此本文只声明「已覆盖的路径」，不声称所有调用方都先脱敏。

## 4. 已知边界（不是缺陷声明，是当前事实）

- **未确认通用的到期清理策略或专用删除 API**：审计由触发器强制 append-only；本轮检索（`cleanupEvidence|purgeEvidence|evidence_retention`）没有命中，但这只说明**未找到**，不等于所有路径都不存在。要断言「无保留期」，需要按存储与表逐项核对。
- **跨副本证据可见性取决于共享卷**：多副本且无共享 `BLOB_DIR` 时，非持有副本返回 `visibility=unavailable`；共享卷已证明时才允许任意副本补读。
- **「未采集」不等于「没有」**：`unavailable` / `unpersisted` 必须如实呈现，不能显示为空列表。
- **审计不含业务正文副本**：`before_json`/`after_json` 只存投影后的字段，不是完整请求体；需要正文复核时读原始证据，且受上述可见性约束。

## 5. 与 #1484 的关系

本文件只做**现状整理**，不启用 mitmproxy 采集、不改部署、不改权限，也不关闭 #1484。

按 #1484 已更正的边界：受管且已授权环境内的出站连接应当可见，**不逐域名决定留不留痕**；平台调用不保存可用凭据，也不因此要求对已授权工程师默认遮蔽目标原文。

仍未交付：采集的具体实现、证据保留期与删除责任、以及 mitmproxy 材料在 `BLOB_DIR` 下的存取与可见性规则。
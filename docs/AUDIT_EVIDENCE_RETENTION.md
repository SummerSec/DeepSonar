# 审计范围、证据可见性与留存

> 状态：**as-built**（#1484 / #1546 / #1567）。记录平台审计、通用证据可见性，以及网络流量审计的采集、存储、权限、保留与删除契约。
> 同步日期：2026-12-14
> 权威来源：`database/schema.sql`、`apps/scheduler/src/openapi.ts`、[运行时视图](architecture/06-runtime-view.md)、[人工续做](HUMAN_CONTINUATION.md)、[共享资产与冷存储](SHARED_ASSET_BLOB_STORE.md)。

## 1. 审计：写什么、写到哪

- **表与不可变语义**：`audit_logs`（`database/schema.sql` 的 `CREATE TABLE audit_logs`）带 `actor_type`、`actor_id`、`action`、`project_id`、`resource_type`、`resource_id`、`request_id`、`ip`、`user_agent`、`before_json`、`after_json`、`result`、`error_code`；`at` 有降序索引，`project_id` 有组合索引。
- **append-only 由数据库强制**：同文件里的 `audit_logs_append_only()` 触发器对 `UPDATE`/`DELETE` 直接 `RAISE EXCEPTION`。因此审计行不可改、不可删，也没有「保留期到期清理」的代码路径（本轮检索 `cleanupEvidence|purgeEvidence|evidence_retention` 无命中）。
- **审计与业务同事务**：多个写入点要求审计失败则整体回滚（例如 Finding 处置轮次、Skill 源审批；见[接口边界](architecture/09-interface-specs.md)）。这意味着「业务成功但审计缺失」在已覆盖路径上不会出现。

## 2. 证据：可见性与不可冒充

- **原始过程流不进 `events`**：`events` 只存语义事件；原始过程流落 evidence 冷存储，`stream-bus` 只作非权威实时投递。
- **补读只认本机可见的 `BLOB_DIR`**：`openapi.ts` 中对 evidence 补读端点的说明写明「只读本机 BLOB_DIR 上的 evidence NDJSON/manifest；游标 `attempt_id:seq`；本副本看不到文件时 `visibility=unavailable`，不把空页当成零丢失；WS 在 unavailable 时以 `4415 STREAM_UNAVAILABLE` 关闭」。未落盘窗口标 `unpersisted`。
- **字节存 BlobStore**：共享资产字节经可插拔 BlobStore（`BLOB_STORE=fs|s3`）存放，逻辑键 `shared-assets/sha256/<aa>/<sha256>`，不进 PostgreSQL JSONB、画布或 Graph YAML（见 [SHARED_ASSET_BLOB_STORE.md](SHARED_ASSET_BLOB_STORE.md)）。`fs` 落在 `BLOB_DIR`（`apps/scheduler/src/config.ts` 的 `blobDir`）。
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

## 5. 网络流量审计（#1484）

- **策略与独立 TLS 解密边界（#1484 / #1567 / #1609）**：`project_traffic_audit_policies`（`GET/PATCH /projects/:id/traffic-audit-policy`）严格区分 `enabled`（启用受管流量审计）与 `allow_tls_decryption`（独立 TLS 解密开关）。缺少策略行时保持 fail-closed（两项均为 `false`），既不把旧项目静默纳入采集，也不把 `allow_egress=true` 当作审计或解密授权；`POST /projects` 省略 `traffic_audit` 时不建策略行并在 `project.create` 审计中记录 `traffic_audit_policy_provided: false` / `omitted_fail_closed`；传入严格校验的 `traffic_audit` 时与 `project.create`、`audit_logs` 同事务落库并如实标注 `caller_supplied_on_project_create`（区分服务端观察到的调用方提交与未验证 UI 交互）。Web 新建项目与快捷启动表单拆分为两枚独立复选框：基础流量审计清楚披露默认开启（创建前可取消），TLS 解密保持默认关闭且须独立勾选。开启后仍受 `allow_egress=true` 约束，不扩大出网权限；可按项目关闭 TLS 解密（退回 `metadata_only`）或关闭流量审计（同步关闭解密）。策略变更与 `audit_logs` 同事务提交。
- **OpenSandbox 被动采集接线、内存上限与阶段二回传闭环（#1484 / #1546 / #1609 P1-5）**：`Dispatcher` 在 `allow_egress=true` 且项目开启审计时，通过 `prepareAttemptTrafficAudit` 创建 `traffic_capture_sessions`、签发仅存 Scheduler 内存的短期 per-Attempt `ingestToken`，并将 `trafficAudit` 传入 `OpenSandboxRunner`。空 `canvasId` 直接返回，不开 sidecar 采集。仅在显式授权 TLS 解密时设置 `OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=true`，禁止设置 `OPENSANDBOX_EGRESS_MITMPROXY_SSL_INSECURE`；`ingestToken` 与 `ingestUrl` 严禁进入主沙箱环境变量或冻结快照。`deepsonar-egress-entrypoint.sh` 在启用透明审计或显式采集配置时加载 `deepsonar_traffic_audit_addon.py` 并配置 `--set stream_large_bodies=${DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES:-16m}`；Addon 在 `running()` 同步应用 `stream_large_bodies` 并在 `responseheaders()` 对大响应体启用流式分片采集以防止代理侧整包缓冲导致 OOM。`OpenSandboxRunner.provision()` 在创建后通过 `docker exec`（Docker）或 `kubectl exec -c egress`（Kubernetes）仅向隔离的 egress sidecar 写入 `0600` 的 `/run/deepsonar-traffic-audit/ingest.json`。Addon 启动后本地按条数与总字节双重上限（默认 2000 条 / 32 MiB，`DEEPSONAR_TRAFFIC_AUDIT_SHIPPER_MAX_QUEUE_BYTES`）有界缓冲并热发现该配置文件，穿过 `deepsonar-gateway-proxy` 窄白名单（仅放行 `POST /internal/traffic-audit/v1/attempts/:attemptId/(attach|ingest)`，其中 `ingest` 路由 `bodyLimit` 为 16 MiB）按字节预算（默认 4 MiB）分批发送 `attach` 握手与回传；客户端使用 `http.client` 分块发送以在连接早关时读回真实状态码，遇到 `413` 或大包 `502`/断连时对多条批次二分重传、对单条超限记录探测降级为元数据 `truncated`（`ingest_payload_too_large`），并对瞬时 `5xx`/传输故障做有界重入队，队列条数或字节上限溢出（`shipper_queue_full` / `shipper_queue_bytes_full`）或重试耗尽时显式上报 `dropped_delta`、单调累计 `dropped_total` 与 `incomplete`；Scheduler `ingest` 端点按 `(job_id, attempt_id, seq)` 做幂等确认：核对归属（`agent_instance_id`/`agent_role`/`attribution_status`）、显式 `observed_at`、请求/响应/DNS 元数据与正文摘要（配额截断行同步在 `summary_json.unpersisted_payload_sha256` 留存未落盘正文摘要），区分可证明的同输入（`duplicates`）、单条剥离正文后的降级探测确认（`degraded_duplicates`，保留已提交原文且不冒充已证明同一）与显式冲突（`409 TRAFFIC_SEQ_CONFLICT`），同时 `dropped_total` 按 Attempt 租约单调水位去重。`curl_cffi` 目标转发复用 `AsyncSession` 连接池，仅在零请求字节发出的 `SSL_connect` 握手断连（`curl: (35)`）做有限退避重试，并将证书校验失败（`tls_verify_failed`）、握手断连（`tls_handshake_failed`）与握手超时（`tls_handshake_timeout`）分别归类。仅当采集启用、从有效 per-Attempt sidecar `ingest.json`（或显式布尔授权参数）读到 `allow_tls_decryption: true`（仅存在 `OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=true`、配置尚未送达、JSON 无效或缺少布尔字段时一律 fail-closed 保持仅元数据）且流量类别为 `target` 时，上述三类上游 TLS 失败才在 `max_bytes` 字节上限内留存已脱敏平台凭据的沙箱请求原文（`response: null`，并剥离 `X-DeepSonar-*` 凭据头、运行时 `ingest_token` 及平台签发 Token 格式，`summary.platform_credentials_scrubbed=true`），超限时退化为 `truncated`（`storage_quota_exceeded`）；不放宽上游 TLS 证书校验。`closeTrafficAuditAttempt` 结合握手状态与可选本地共享目录信号收口会话，并立即吊销该 Attempt 的 `ingestToken`。
- **DNS 与非 HTTP 协议采集边界（#1546）**：Addon 具备 `dns_response`/`dns_error`（`dns_udp`/`dns_tcp`）、HTTP DoH（`application/dns-message` → `doh_dot`）、`tcp_end`/`udp_end`（`tcp`/`udp` 及端口 853 DoT → `doh_dot`）与 `egress-trace` 文本行解析能力；`addonLineToIngest` 校验并入库 `dns_evidence` 与 `raw_payload`，任务/项目/全局三入口按既有 DNS 与非 HTTP 协议筛选展示。当前默认 OpenSandbox 透明代理部署中，`deepsonar-egress-entrypoint.sh` 向官方 `mitmdump` 追加 `--set stream_large_bodies=...` 与 `-s`（未开启独立 DNS 监听，也未在生产入口拉起 `egress-trace`），且 `deepsonar-gateway-proxy` 监听在 3100 端口，因此实跑只自动采集经透明代理的 80/443 目标 HTTP/HTTPS 流量。
- **原文边界**：`platform_control`、`model_gateway` 与 `target` 都保留调用记录和类型。入库、索引和 BlobStore 不脱敏请求头、查询串、正文或 WebSocket 帧。原文字节按原样存放在可插拔 `BlobStore`（`traffic-evidence/<project_id>/<attempt_id>/<aa>/<sha256>`），并与日志、搜索索引分离。
- **三入口同一证据 ID、级联范围筛选、时间排序、稳定游标分页与项目隔离**：任务工作台一级「流量审计」页签（`tab=traffic`，`GET /canvases/:id/traffic`）、项目（`GET /projects/:id/traffic`）与全局（`GET /traffic-audit`）共用 `traffic_evidence_records` 与统一单条查询（`GET /traffic-audit/:id`、`/raw`）。三入口均支持多选范围参数（`project_ids`、`canvas_ids`、`job_ids`、`attempt_ids`）、`sort_dir=asc|desc`（默认 `desc`，非法值 fail-closed 返回 `400 INVALID_SORT_DIR`）与按 `(observed_at, seq, id)` 微秒级稳定 keyset 游标分页（`cursor` / `next_cursor`，非法游标、排序方向不匹配或与 `offset` 混用均返回 `400 INVALID_CURSOR`），并返回带项目名、任务标题与 Attempt 序号的级联分面（`facets.projects/canvases/jobs/attempts`）；Web 列表按每页 50 条通过 `cursor` 增量追加并按记录 ID 去重（不受 200 条单页上限截断），筛选、排序或刷新变更时自动重置游标并丢弃陈旧翻页响应，翻页期间总数漂移时显式提示「刷新重查」并声明当前滚动列表为实时视图而非冻结全量证据快照。项目作用域 Token 在列表、搜索、计数、范围分面、详情和原文下载中强制限制于所属项目，跨项目 `project_ids` 或 `canvas_ids` 均拒绝；Token 撤销后重读立即拒绝。
- **保留期、容量上限与删除责任**：单 Attempt 与单项目字节上限（默认 64 MiB / 1 GiB，可在项目策略配置）超限时标记 `truncated` 与会话 `storage_full`，不静默报完整。项目维护者（`projects:write`）可通过 `DELETE /traffic-audit/:id`（必填原因）删除原文并留存墓碑与 `audit_logs`；平台管理员（`admin`）可通过 `POST /traffic-audit/cleanup` 清理到期原文并标记 `expired`，过期或已删记录读取 `/raw` 返回 `410`。
- **已验证与未验证边界**：离线与隔离容器测试已覆盖 HTTPS 直连、上游 CONNECT 代理（未知目标 IP）、真实 `mitmdump --mode transparent`（`--cap-add NET_ADMIN` + `iptables` 透明重定向 + `--memory=512m --memory-swap=512m` 硬内存上限）下的 HTTP / 实时分段 SSE / WebSocket 文本与二进制帧 / 24 MiB 大响应流式截断与零 OOM、真实 `encryptSecret` + `Model Gateway` + `mintJobToken` Provider 凭据隔离、DNS（UDP/TCP/DoH/DoT）与非 HTTP TCP/UDP 及 `egress-trace` 解析、sidecar 热加载 `ingest.json` 与 `/internal/traffic-audit/v1` 鉴权回传闭环、队列条数/字节溢出丢包上报、并发/重试/未知归属、三入口同 ID、撤权、过期与删除（`pnpm ci:unit:traffic-audit`、`pnpm ci:integration:traffic-audit`）；真实外部目标与生产宿主机部署仍不纳入 CI 验收范围。
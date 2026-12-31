# Shared Asset BlobStore

> 状态：**as-built（#41/#158/#871/#1039/#1144/#1489/#1512/#1649/#1806/#1807）**；索引见 [`README.md`](README.md)。
> 同步日期 2026-12-26。FR-ASSET-003 / FR-ASSET-004 覆盖目录分类与更新、审计证据类规则与有界头部采样、业务标签筛选、按版本使用账本与默认开启（90 天）的可恢复保留期归档、阶段 B 作业选择接线与阶段 C 运行中 `request_shared_asset` 及双运行时 `published/` 按需只读子树交付。

共享资产采用**元数据存 PostgreSQL、字节存可插拔 BlobStore** 的分层存储方案：

- **数据库**：`shared_assets`、`shared_asset_versions`、`shared_asset_blobs`（记录 `content_sha256` 与逻辑路径 `blob_uri`）。
- `shared_asset_version_classifications` 按版本保存结构建议和人工更正。`shared_asset_usages` 按版本记录交付、报告引用与服务端预览/下载事实（区分 `ok` 与 `denied`/`error`/`unpreviewable`）。`shared_asset_uploads` 记录本次写入的预留、字节数和到期时间。`shared_asset_project_policies` 保存平台开关及默认开启的项目级保留期策略（默认 `retention_enabled=true`、`retention_days=90`、`retention_action='archive'`，常量见 [`usage-retention.ts`](../apps/scheduler/src/domains/shared-assets/usage-retention.ts)）。
- **字节数据**：不写入 Postgres JSONB、Canvas 或 Graph YAML。
- **逻辑键（与后端无关）**：

```text
shared-assets/sha256/<first-2-hex>/<64-hex-sha256>
shared-assets/sha256/<first-2-hex>/<64-hex-sha256>.<upload-uuid>
```

同一摘要只登记一个对象。读取以 `shared_asset_blobs.blob_uri` 为准，[校验逻辑](../apps/scheduler/src/blob-store/keys.ts)同时核对路径和摘要。新上传使用独占编号，发布时沿用已登记的同内容对象或登记本次对象。清理只处理预留指向且未发布的对象，不能按摘要批量删除。详见[上传预留](../apps/scheduler/src/domains/shared-assets/upload-storage.ts)。

Job 快照精确绑定 `version_id` 与 `content_sha256`，切换存储后端不会改变冻结 Job 的语义。

## 存储后端

| `BLOB_STORE` | 含义 | 多节点 Scheduler 支持 |
| --- | --- | --- |
| `fs`（默认） | `BLOB_DIR` 下的本地目录 | 需要共享磁盘或固定单写入节点 |
| `s3` | 任意 **S3 兼容** 对象存储 API | 推荐用于分布式部署 |

DeepSonar 不绑定 MinIO 或 AWS，只要支持标准 S3 接口（`PutObject` / `GetObject` / `HeadObject` / `DeleteObject`）即可接入：

- AWS S3
- MinIO（可选的自托管示例）
- Garage、SeaweedFS S3 gateway、Ceph RGW
- 阿里云 OSS / 腾讯云 COS / Cloudflare R2（S3 兼容模式）
- 其他私有 S3 兼容存储设备

> 说明：Evidence 与报告冷存储文件目前仍仅使用本地 `BLOB_DIR`；本节说明共享资产的字节存储。项目包另行校验并携带已交付的报告文件。

## 环境变量

```bash
# 默认：单节点本地磁盘
BLOB_STORE=fs
BLOB_DIR=./data/blobs

# 分布式：S3 兼容对象存储
BLOB_STORE=s3
BLOB_S3_BUCKET=deepsonar
BLOB_S3_REGION=us-east-1
# 自托管端点必填（如 MinIO、Garage 等）
BLOB_S3_ENDPOINT=http://minio:9000
# Path-style：设置 ENDPOINT 时默认为 true；AWS virtual-hosted 风格需设为 false
BLOB_S3_FORCE_PATH_STYLE=true
BLOB_S3_PREFIX=                  # 可选：桶内对象键前缀
BLOB_S3_ACCESS_KEY_ID=
BLOB_S3_SECRET_ACCESS_KEY=
# 可选：会话令牌；也接受 AWS_* 回退变量
BLOB_S3_SESSION_TOKEN=
# Job 卷物化的本地缓存目录（默认使用 BLOB_DIR）
BLOB_S3_CACHE_DIR=./data/blobs

# 仅 real local-docker：写入 Job 只读卷的 helper，必须是 immutable digest。
# 部署脚本优先解析官方 deepsonar-assets-helper 的 RepoDigest；未发布前用此 busybox pin。
DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE=docker.io/library/busybox@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c
# 仅在 global_settings.maxConcurrentProvisioning 缺失时使用的回退值。
PROVISION_CONCURRENCY=2
```

凭据回退规则：若 `BLOB_S3_ACCESS_KEY_ID` / `BLOB_S3_SECRET_ACCESS_KEY` 为空，客户端会继续读取 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`。

## 可选 MinIO 示例（非必需）

MinIO 仅作为便于演示的自托管 S3 API 示例，**不是** DeepSonar 的依赖，也未内置于产物二进制中。

通过 Compose overlay 启用（详见 `deploy/docker-compose.blob-s3.yml`）：

```bash
# 在 deploy/ 目录执行
docker compose -f docker-compose.prod.yml -f docker-compose.blob-s3.yml up -d
```

生产使用前请自行核对 MinIO 许可证与条款；替换为任意其他 S3 兼容存储时，只需修改 endpoint 与凭据。

### 最小单机 MinIO 启动示例

```bash
docker run -d --name deepsonar-minio \
  -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=deepsonar \
  -e MINIO_ROOT_PASSWORD=deepsonar-secret \
  minio/minio server /data --console-address ":9001"

# 使用 mc 或控制台创建桶后配置：
export BLOB_STORE=s3
export BLOB_S3_ENDPOINT=http://127.0.0.1:9000
export BLOB_S3_BUCKET=deepsonar
export BLOB_S3_ACCESS_KEY_ID=deepsonar
export BLOB_S3_SECRET_ACCESS_KEY=deepsonar-secret
export BLOB_S3_FORCE_PATH_STYLE=true
```

## 运行时行为

1. **上传与发布**。人工上传和已有发布流程共用版本写入。先预留配额，再准备原件。提交事务复核权限和配额，登记原件、版本与分类。失败后按独占编号回收，清理未确认的预留仍计入占用。发布的可选摘要保存到 `labels.summary`。
2. **人工查阅与修改**。项目「数据」页位于 `/projects/:projectId/data`。普通目录只列出活跃资产，`query` 可匹配逻辑键和标签。消息中可以直接打开原附件。
   - `PATCH /shared-assets/:id` 要求内容版本和元数据校验值同时匹配。只改说明和标签时原地更新，改正文时创建不可变新版本并复查配额。
   - `DELETE /shared-assets/:id` 现要求必传请求头 `X-Expected-Version-Id`（已确认的 `version_id`）。旧页面、独立客户端及滚动更新期间缺头或格式非法请求统一返回 `400`，不修改资产也不写删除审计；服务端严禁自动重取最新版代删，调用方须刷新页面或升级客户端后再携带已确认的 `version_id` 提交。事务在行锁内复核写权限与当前版本，正文换版导致旧确认过期时返回 `409 asset_version_conflict` 且不删除或归档。无引用时删除资产元数据并保留内容供后续回收，有作业或消息引用时转为归档。隔离资产拒绝归档和删除，无论是否存在历史引用。
   - [删除时](../apps/scheduler/src/domains/shared-assets/application.ts)还要检查作业快照中的候选目录。即使候选版本没有单独写入绑定表，快照引用的资产也只归档，保留原版本和内容摘要。
   - 项目包导入导出仍在 `/projects/:projectId/transfer`。本次未扩大原件导出范围。
3. **两阶段清理、画布工件回收与安全孤儿 Blob GC（#2014，schema 119）**：
   - `project_reusable` 逻辑归档（默认 90 天，`retention_days`）与物理删除解耦：滑动窗口取最新版本创建时间、`restored_at`、`last_used_at`（含消息附件时间）与最近成功访问时间；历史交付、报告引用与消息附件不再永久阻止逻辑归档，归档后仍可经 ADR-0032 报告引用与消息附件端点复查。活跃作业候选、隔离与非项目作用域仍受保护。
   - `archived` 物理清理（默认 30 天宽限，`archived_purge_days`）：仅清理已超过宽限期且无报告引用、无人工消息附件、无活跃作业候选的归档资产；普通已完成作业不再永久阻塞清理。
   - `canvas_artifact` 物理清理：任务重置或删除画布时（`wipeCanvasRuntimeData`）即时删除本画布未提升且无跨画布活跃作业/报告/消息引用的画布工件；定期巡检清理超过 `canvas_artifact_retention_days`（默认 7 天）且所属画布无活跃作业、无外部引用的工件。
   - 孤儿 Blob GC（[`blob-gc.ts`](../apps/scheduler/src/domains/shared-assets/blob-gc.ts)）：全集群检查 8 张根表（含 `shared_asset_uploads` 并发上传预留）；存在 `unresolved_roots > 0` 时 fail closed 终止全部删除；逐 `content_sha256` 持有与上传/知识/技能写入共用的 `pg_advisory_xact_lock` 并 `FOR UPDATE SKIP LOCKED` 复核后，先删数据库行再调 `store.delete(uri)`，存储删除失败时事务回滚。
   - 目录接口支持 `status=active|archived`，Web「共享文件」页提供「活跃 / 归档」切换与归档恢复（`POST /shared-assets/:id/restore` 事务内复核写权限、精确键与前缀路径冲突）。
4. **Job 准备与按需只读交付（ADR-0033 阶段 C）**：取消启动期全量预挂载。Job 仅对必需初始交付项（或显式绑定的报告来源）经 BlobStore `materializeLocal` 写入受管卷 `published/` 子树；无候选且无初始文件的作业不建空卷；有候选且获准按需交付的普通 Worker 仅挂载受管卷 `published/` 只读子树至 `/workspace/.deepsonar/shared`（同卷根兄弟目录 `staging/` 与 `host-meta/` 绝不暴露给来宾），运行中按需经 `request_shared_asset` 实时复核权限/完整性/租约/额度后硬链接原子发布并记入 `job_attempt_effects`（`effect_kind = 'shared_asset_deliver'`，`replay_policy = 'never'`）。`mark_job_done.report_citations` 仅接纳本 Attempt 在 `job_attempt_effects` 中已确认结算为 `delivered` 的共享资产来源。

数据库中的 `blob_uri` 始终保存逻辑 CAS 路径；设置 `BLOB_S3_PREFIX` 后，桶内实际对象键为 `BLOB_S3_PREFIX` 与该逻辑路径的拼接。

### 目录分类和更新

本分支实现[分类提案](https://github.com/SummerSec/DeepSonar/pull/1668)阶段 A 的人用目录后端接口与 Web 交互。项目、平台和 Finding 目录均支持下列筛选，`query` 可搜索逻辑路径、摘要和标签。上传传入相对路径即可，摘要和分类可省略。前端提供精确/建议切换、详情依据与人工更正/撤销/恢复、原资产上传新版本、待识别轮询与三页有界深页翻页窗口。

| 维度 | 例子 | 使用方法 |
| --- | --- | --- |
| 领域 | Web、移动端、桌面客户端、IoT、服务端、云平台 | 同一接口文件可同时归到 Web 与移动端，联合检索只显示一次 |
| 资料类型 | 源代码、接口定义、说明文档、安装包、固件、配置、数据集、日志 | 单独按类型查找，领域未确定也能命中 |
| 适用平台 | Android、iOS、HarmonyOS、Windows、macOS、Linux | 可多选。平台不能单独证明产品领域 |
| 未确定 | 领域、资料类型、适用平台中的一个 | 查找该维度仍为空的文件，含未完成识别且无人工值的版本 |

白盒、黑盒和灰盒描述任务的工作条件。它们不作为文件分类。分类只用于查找，不增加读写权限，不改变任何作业的冻结目录、任务挂载、消息附件、报告引用或项目包。带原件导入的历史引用继续按归档规则查阅。

**精确匹配和建议匹配**

精确匹配只查已确定的分类。首版的自动规则尚未通过独立质量评测，因此只有人工添加的值进入精确结果。有建议但没有确定值的维度仍属“未确定”。至少传入一个具体分类时，可用 `match=suggested` 查询建议匹配。同一文件不会同时出现在两组结果中。目录同时在同一读快照返回 `counts.pending`（授权范围内符合关键词和未确定条件的待识别数，不计入匹配总数）。规则升级导致版本待补算期间，读路径立即停用旧规则建议并保留人工更正。

例如，文件已经归到 Web，系统另有“接口定义”建议。只筛 Web 时，文件在精确结果中。再选“接口定义”时，文件在建议结果中。采纳建议后，同样的组合筛选就能在精确结果里找到它。无需先分类才能按名称查找或更新。

**如何判断两页能否接在一起**

目录响应中的 `result_revision` 对应本次匹配的完整有序版本列表。仅当访问范围、筛选、精确或建议分组均相同且修订一致，调用方才可以拼接两页。修订不同就重新读取所需范围。已失去访问权限时清空原结果。单改说明或分类且不改变当前结果成员和顺序时，修订保持不变。详情和更正仍使用各自的校验值。

**查文件信息时不加载原件**

`GET /shared-assets/:id` 返回当前版号、来源、摘要和分类依据。预览正文、编辑正文或下载时才读取原件。原件暂不可用时，有读写权限的成员仍可查看文件信息、更正分类、编辑摘要或上传新版本。归档或隔离后，普通详情和更新入口均不可用。

目录显示当前版本的提交来源。成员可以在原有权限内把作业创建的文件更新为人工版本。文件最初的来源和原发布规则保持不变，后续同路径的作业发布仍须通过既有资格校验。上传新版可变更文件类型，不能更换路径。

**自动建议如何产生**

文件创建和正文更新时，Scheduler 用本次提交的字节做本地判断。已通过原发布校验的文件走同一版本写入逻辑。列表接口返回结果，详情接口返回判断依据。数据库只保存结构代码、建议值和规则修订，不收录内部文件名、原文片段或模型判断。

- [识别规则](../apps/scheduler/src/domains/shared-assets/recognition-rules.ts)在[独立解析线程](../apps/scheduler/src/domains/shared-assets/recognition.ts)中串行处理受控输入，受独立内存、单次超时和队列上限约束。规则只读文件字节内容，不读取文件名后缀或用户可控标签，不展开压缩条目，不执行或外发文件、不跟随数据内路径或地址。规则覆盖 JSON/YAML 清单、Expo/Tauri/macOS 应用属性列表、SARIF 与结构化 JSON 记录集/测试结果、NDJSON/JSONL 结构化日志与记录集、OpenTelemetry 日志、结构化分隔表格与时间戳日志（含方括号与 Python 日志格式）、完整 HTML、多语句源码（Shebang/JS/TS/Python/C/C++/Go/Rust）、Markdown、PDF 标志、小型 ZIP 目录及 GZIP/POSIX TAR 归档头。超出 [ASSET_INSPECTION_MAX_BYTES](../apps/scheduler/src/domains/shared-assets/recognition.ts) 且不超过 [ASSET_HEAD_SAMPLE_MAX_FILE_BYTES](../apps/scheduler/src/domains/shared-assets/recognition.ts) 的文件仅将有界头部前缀传入解析线程做头部采样，仅对可由前缀确定验证的结构给出格式或建议，其余大文件保持独立 `limit` 语义。
- 接口定义本身不能证明产品领域。多种清单特征冲突、仅有文件后缀、超限、归档本身或依据不足时，对应维度保留为空。大安装包、固件和通用二进制不保证自动识别。独立标注质量尚未验收，所有自动值仅作为建议。
- [存量补算](../apps/scheduler/src/domains/shared-assets/classification-backfill.ts)随平台维护门启动，按版本创建时间从新到旧分批处理活跃资产的当前版；递增 [ASSET_RULE_REVISION](../apps/scheduler/src/domains/shared-assets/recognition.ts) 后自动触发重算，也可由具备 `assets:manage` 的管理员经 `POST /platform/shared-assets/reclassify` 只读预览（`dry_run: true`）或显式唤醒全局补算任务（审计如实记录 `scope: "global"`，不开放项目级写权限代触全局维护）。后台串行使用独立读取名额，交互读取满载时让行。超出头部采样上限的文件仅记录 `limit`；其余版本在流式核对完整字节数与摘要时仅保留有界前缀，再在资产行锁内核对活跃状态、版本、摘要和规则修订。缺件或读取失败保留待识别，有限重试后仍可按名称找到。补算不覆盖人工值，不修改旧版本、已归档资产、内容时间和分类之外的记录。
- **业务标签精确筛选（#1806）**：三个目录接口均支持可选重复参数 `label=key=value`（仅对已授权作用域内的 `labels_json` 做精确包含匹配，如 `round`、`finding_id`、`outcome`、`evidence_kind`），与文件内容分类严格分离，不反向参与或修改自动分类观察结果。

**如何更正**

具备读写权限时，向 `PATCH /shared-assets/:id/classification` 提交版本标识、预期分类修订号和各维度的更正。添加的值进入精确结果，已采纳或已排除的值退出建议。传 `null` 只清除指定维度的更正。系统拒绝过期版本或修订。客户端需重新读取最新详情，核对后提交。撤销也必须提交当前版本和修订号。

**如何更新正文**

更新已有文件要求同时具备 `assets:read` 和 `assets:write`。平台文件另要求管理员身份。无读取资格时，在比较内容前拒绝请求，不提示是否与某一版相同。

| 接口请求 | 后端结果 |
| --- | --- |
| 同一路径重复新建 | 返回 `409 immutable_asset_key_exists`。换版须显式提交到原文件的版本接口，另存须指定新路径 |
| 编辑完整文本或调用 `POST /shared-assets/:id/versions` | 新内容追加版本，路径和范围不变。每一版独立识别，旧版更正不传给新版。大文件和二进制可直接上传新版本 |
| 只改摘要、标签或分类 | 仅修改对应字段。内容不升版，现有引用不变。摘要变化不会阻止分类更正或单独上传新版 |
| 重复当前内容或历史内容 | 当前内容不升版。历史内容返回冲突，不自动切回。仅在获准查阅时显示重复的版号 |
| 预期版本或元数据校验值过期 | 返回冲突。连接中断后应先读取目录或详情核对结果，不能据此推断写入失败 |

管理接口见[接口规格](architecture/09-interface-specs.md#共享资产预览编辑删除与发现增强)和[契约](../apps/scheduler/src/domains/shared-assets/management-contract.ts)。复核时分别测试跨项目同名文件、同一版本多领域命中、更正与补算并发、更新后查阅旧版引用、审计失败回滚、只读和平台权限。后续网页交付须另测小屏筛选、输入法、取消、撤销、冲突时保留输入和空结果。

- **使用记录与保留期策略（#1807）**：目录列表与详情接口只读投影每项资产的 `usage`（`observation_state`、`candidate_count`、`delivered_count`、`cited_count`、`preview_ok_count`、`download_ok_count`、`access_failed_count`、`last_used_at`、`last_accessed_at`）与 `retention`（`enabled`、`retention_days`、`action`、`eligible`、`expires_at`、`hold_reasons`），详情另按版本拆分 `versions_usage`。无使用记录如实标示为 `no_recorded_usage`，不得将其等同于无价值或可删除。项目共享资产自动归档默认开启、保留天数默认为 `90` 天（2026-12-26 核对，常量见 [`usage-retention.ts`](../apps/scheduler/src/domains/shared-assets/usage-retention.ts) `DEFAULT_SHARED_ASSET_RETENTION_ENABLED` / `DEFAULT_SHARED_ASSET_RETENTION_DAYS`）；项目可调整天数或显式关闭（`retention_enabled=false`）。[保留巡检](../apps/scheduler/src/domains/shared-assets/usage-retention.ts)对未显式关闭的活跃项目按整项资产全版本评估：任一版本存在交付、报告引用、人工消息附件、任一活跃作业候选（`pending`/`claimed`/`provisioning`/`running`/`waiting_human`）或保留期内服务端访问时均受保护不归档；到期项仅执行可恢复归档（`status='archived'`，支持 `POST /shared-assets/:id/restore` 恢复；恢复会记录 `restored_at` 并按当前 `retention_days` 重新计算保留窗口，避免过期资产恢复后在未预览/未下载时被下次巡检立即再次归档，且不伪造访问统计），不改写冻结报告引用，且保留巡检不执行任何物理 CAS Blob 删除（保护项目知识与技能目录等共享 Blob 引用）。巡检周期见 [config.ts](../apps/scheduler/src/config.ts) `DEEPSONAR_SHARED_ASSET_RETENTION_INTERVAL_SEC`。

活跃作业的候选保护与删除引用检查均同时检查版本绑定表、历史内联 `agent_snapshot_json.shared_assets` 以及外置冻结目录表 `shared_asset_frozen_catalogs`（按 `(project_id, selection_revision)` 关联，#2013）。只要任一版本仍在活跃作业的冻结目录中，即使没有绑定行，也保留整项项目资产。两处引用按作业和版本去重。冻结目录只用于判断保留资格，不增加历史候选次数，也不算实际使用。跨实例 `.deepsonarpack` 导入导出同步携带被引用外置目录至 `data/shared_asset_frozen_catalogs.jsonl`（仅作历史范围证据，绝不写入目标活跃目录）；引用目录缺失时标记 `shared_assets_catalog_resolution: "unavailable"`，绝不伪造 0 项。

### 按原消息查阅附件（#1649）

消息附上第 1 版后，目录更新到第 2 版。点开原消息仍然看到第 1 版。用户不需要选版，查阅不改变投递、确认或业务状态。目录说明和标签可以修改，历史视图只展示消息保存的安全文件名、大小及版本事实。文件名经过发送流程规范化。

| 入口 | 读取资格 | 版本与状态 |
|---|---|---|
| `GET /shared-assets/:id/preview`、`/content` | `assets:read`。项目限定主体访问平台资产时须启用本项目的 `platform_enabled` | 仅活跃资产的当前版本 |
| `GET /canvases/:id/messages/:messageId/attachments/:versionId/preview`、同路径的 `/content` | 同时具备 `tasks:read`、`assets:read`，核实画布归属和原消息的项目附件 | 仅原引用的版本，允许已归档资产 |
| `GET /reports/:id/citations/:versionId/preview`、同路径的 `/content` | 任务报告需要 `tasks:read`，单项报告需要 `findings:read`。两类原件都要 `assets:read`，平台来源还要本项目允许使用平台资产 | 仅本版定稿列出的原件，允许已归档资产 |

每次请求先核对当前权限和归属，再检查隔离。隔离资产所有版本均不可读。消息或报告引用的长度和 SHA-256 必须与版本一致。以上入口从本地或 S3 读取完整字节，复核长度和 SHA-256，之后才允许截取预览或下载。预览上限以[预览实现](../apps/scheduler/src/domains/shared-assets/preview.ts)为准。二进制、压缩包或无效文本不作文本预览。浏览器按只读文本显示历史内容。

消息列表、发送和附件路径都沿用[管理端点校验](../apps/scheduler/src/project-scope-hook.ts)。尽管 `canvases.id` 存为文本，路径中的画布标识仍要求 UUID。非 UUID 画布在处理消息或读取附件前统一返回 `400 INVALID_ID`。

读取本地和 S3 原件时按块计算长度和 SHA-256。预览只保留有界前缀和判定 UTF-8 边界所需的一个字节。下载使用权限为 `0600` 的独占临时文件，打开后立即移除目录项，校验通过后从同一文件句柄发送。临时目录须可写且有足够的存储空间。满载时不排队。校验失败、请求中断或发送结束都会关闭句柄并释放名额。并发上限由[查阅实现](../apps/scheduler/src/domains/shared-assets/verified-read.ts)统一控制，目录、消息、报告及迁移原件校验共用，每个 Scheduler 进程单独计数。

**隔离何时生效。** 完整读取期间不持有数据库锁。在提交响应前再次查询原引用或当前版本，复核项目范围、适用的平台策略和资产状态。以这次查询可见的已提交状态为准。读取中已完成隔离的文件不返回任何正文。已经开始发送的响应不会因之后的状态变化被追溯撤销。

下载响应带 `X-Shared-Asset-Version-Id`。目录标题与返回版本不符时，Web 提示刷新，不混用两版内容。预览与下载使用 `Cache-Control: no-store`，下载会独立重新判权。已交付副本无法追回。

- 无权读取返回 `403`，未匹配原引用返回 `404`。前者不披露隔离状态。
- 已归档的通用读取返回 `409 asset_archived`，隔离返回 `409 asset_quarantined`。记录或原件校验失败返回 `409 asset_integrity_mismatch`，不提供正文片段。
- 目录读取期间换版返回 `409 asset_version_conflict`，须刷新后重新选择。已固定的消息附件和报告引用不随目录换版。
- 读取名额已满时返回 `503 asset_read_busy` 和 `Retry-After`。原件或暂存空间不可用时返回 `503 asset_unavailable`，可重试原请求。读取失败不记作撤回或删除，审计不复制文件内容。

用独立的 `TEST_DATABASE_URL` 运行 `pnpm ci:integration:shared-assets`，用 `pnpm ci:unit:web-facts` 检查浏览器交互逻辑。测试库预置隔离状态，不增加隔离管理接口。

### 按报告版本复查

在任务报告或单项报告中选中交付版本，从“引用的共享资产”直接打开或下载文件。看到“引用版本未记录”表示旧报告没有可核实的清单。已记录且清单为空，说明该版没有列出共享文件。目录更新、改名或更改标签均不改写交付版本。

- **提供**由当次作业快照与挂载清单证明。生成报告时，把可申报项的版本、摘要和挂载路径放入 `shared_asset_sources`。单项报告先保留原有业务输入，只加入剩余预算内的完整条目。
- **读取**需要独立证据。文件可用或出现在说明中，都不能证明报告引用过它。
- **引用**只能通过报告作业的 `mark_job_done.report_citations` 申报。Scheduler 核对冻结输入与作业清单，按最终交付区块生成引用。平台技术资料模板只保留 `technical_context`，保留作业正文时只保留 `summary`，因覆盖或数字校验失败而完整换用默认正文时不保留草稿引用。引用与报告版本一起写入。重跑作业不会重绑旧引用，清空任务历史也会删除对应报告与引用。

### 跨实例带走引用或原件

导出项目时选择任务会包含人工消息和已成功的任务报告。选择单项记录还会包含成功的单项报告。预览将消息、报告、未记录引用的报告、引用条数、原件数和原件字节数分开。一次引用指向一个版本，多条引用可以共用一份原件。预览只核对范围与元数据，以实际生成的包为准。

| 选择 | 导入新项目后 |
|---|---|
| 默认只带引用 | 显示“仅保留引用”。保留文件名、版本和校验值，不从目标目录挑选同名或同内容文件。 |
| 显式携带原件 | 按来源实例、项目和版本映射到独立的本地归档版本。原件不进入活跃目录。来源为平台资产时还受目标项目的平台开关约束。 |

选择任务记录即会带走消息正文和报告正文。选择原件还会复制对应的完整字节，请只向获准接收这些资料的实例交付。导出和下载分别需要相应操作权限及业务记录读权限，携带原件另需 `assets:read`，导入原件另需 `assets:write`。下载数据包时重新核对权限、原件状态及包摘要。下载后源实例无法撤回副本。

当前 `tasks` 模块使用 v3。导入预览与应用均核对包结构、来源映射、计数、报告文件和原件校验值。缺件、冲突、超限或摘要不符即停止，不自动降为仅保留引用。目标存储已有相同字节也要重新校验，不能复用另一项目的版本或授权。再次导出保留原始来源。导入不重发消息，不恢复执行状态。包内摘要验证内容一致性，接收方仍须确认包的来源可信。

参见[项目包校验](../apps/scheduler/src/transfer/history.ts)、[定稿校验](../apps/scheduler/src/report-citations.ts)和[决策 0032](architecture/adr/0032-shared-asset-version-references.md)。用独立测试库执行 `pnpm ci:integration:transfer-export`，覆盖两套数据库、独立原件目录、二次导出、失败与取消。

### 逻辑键不能「既当文件又当目录」（#1144）

共享资产在容器内挂载为普通目录树。若 `a/b.json` 与 `a/b.json/c.csv` 并存，`cp` 先写出文件后，再为子路径执行 `mkdir` 会触发 `EEXIST`；单条路径冲突即可导致整个 Job 在 provision 前失败（现场曾因单条冲突导致 2898 条资产整体挂载失败）。

- **发布期校验**：`createSharedAsset` 在 scope 级 advisory lock / transaction 内执行前缀检查。命名空间与挂载命名空间一致（`platform`、单个 `project` 或单个 `finding`），不同 Finding 下的同名前缀不构成冲突。命中冲突时返回 `shared_asset_path_conflict` 并给出**两个冲突键**：Agent 发布侧转为可重试的 `invalid_payload`（`path` 为 `key`），HTTP 上传返回 `409`。
- **物化侧纵深防御**：`assertSharedAssetManifestPaths` 在 staging 前检查同一挂载根下的清单前缀冲突及保留名 `catalog.json`，命中时抛出 `shared_assets_manifest_conflict`（附两个冲突键），避免原始 `EEXIST` 与随机 staging 路径暴露到 Job 终态。存量冲突数据需人工改名或归档后再重派。

### Agent 工具与存储后端边界

| 工具 | Agent 视角 | 存储后端（fs / S3） |
| --- | --- | --- |
| `list_shared_assets` | 按 `scope`、`prefix`、`query`、`labels`、`lifecycle`、`role`、`tags`、`domains`、`kinds`、`platforms`、`unclassified`、`match`、`prefer`（含中文别名）、`sort`（`relevance` / `key` / `newest`）与绑定修订的 `cursor` 分页查询冻结候选目录与当前 Attempt 交付状态（`delivered`、`candidate_count`、`delivered_count`、`summary`、`updated_at`）；每页实时重验当前权限与项目平台开关，**仅本 Attempt 已确认交付条目返回 `read_path` / `mount_path`** | 透明：元数据来自外置冻结目录表或历史内联快照（剥离 `blob_uri`）与实时数据库授权/交付账本，静态副本仅含初始交付文件 |
| `request_shared_asset` | 仅普通 Worker 角色（`role_kind=role`）可用；成对提交 `(version_id, content_sha256)` 与 UUID `Idempotency-Key` 申请单文件只读交付；可修正错误走 `RepairFeedback`，`effect_pending`/`unknown` 仅允许 `GET ?receipt_key=<uuid>` 只读对账、严禁自动重放 | Scheduler 事务外从 `shared_asset_blobs` 读取字节到同卷根 `staging/` 校验摘要，短临界区复核权限/租约/代际后硬链接原子曝光至 `published/` |
| `publish_shared_asset` | 提案工作区文件路径与可选 `summary` / `labels` / `lifecycle` / `role` / `tags`（仅 `scope=project` 在画布内发布默认 `canvas_artifact`，`scope=finding` 禁止 `canvas_artifact` 且默认 `project_reusable`） | Scheduler `createSharedAsset` → BlobStore `put` |

Agent 不会获得任何 S3 凭据，也不得直接访问对象存储。平台有意**不提供**直连对象存储的 `download_shared_asset` 控制工具：受控按需交付（`request_shared_asset`）与双运行时只读 `published/` 发布子树继续保持「Agent 只提案、Scheduler 拥有字节、权限校验与外部访问」的可信内核边界。

### Real 沙箱 helper

- **镜像钉死规则**：local-docker 卷写入器的运行时默认回退镜像为 `docker.io/library/busybox@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c`。`DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE` 仅允许覆盖为另一个以小写 64 位 `sha256` digest 结尾的不可变 OCI 引用。
- **部署与拉取策略**：real 模式下，`deploy.sh` 与 `deploy.ps1` 优先拉取同 registry/tag 的官方 `deepsonar-assets-helper`，并将其 RepoDigest 写入该环境变量；官方标签尚未发布时回退到 busybox pin；拉取失败即中止部署。运行时以 `--pull=never` 创建写入器，禁止 Job 触发隐式 registry 拉取。
- **按需发布与只读对账单卷隔离执行（#1773）**：容器化 Scheduler 仅持 Docker/Podman socket 而不挂载宿主机卷根目录，因此 `DockerSharedAssetsVolumeManager.publishOnDemand()` 与 `reconcileOnDemand()` 在未注入 `volumeRootResolver` 时统一经同一不可变 helper 镜像创建单卷隔离操作容器（`deepsonar-assets-op-g<gen>-<hex>`，`--pull=never --network none --cap-drop ALL --security-opt no-new-privileges --read-only`，并在其上仅附加单卷遍历/硬链接最小能力：`publish` 附 `DAC_OVERRIDE` 与 `FOWNER`，只读对账附 `DAC_READ_SEARCH`；存活上限自动覆盖 `DEEPSONAR_ASSET_COPY_TIMEOUT_MS` 与控制命令预算并在 `finally` 立即销毁；发布挂载 `-v <vol>:/assets` 经 `docker cp` 写入 `/assets/staging/`，先核验 `claims/` 再写 `attempts/` 并通过同文件系统不可覆盖硬链接 `ln` 首次曝光至 `/assets/published/`，对账以只读 `-v <vol>:/assets:ro` 校验，绝不直拷 `published/` 或调用 `mv`），`removeForJob` 同步按归属标签清理遗留 writer 与 op helper；Kubernetes 运行时若未注入 `volumeRootResolver` 仍保持 fail closed。
- **范围边界**：fake 模式不使用也不预拉该 helper。官方 helper 由 Release 流程随 scheduler/web 一并发布；仓库不内置容器 tar，也不手写尚未发布的官方 digest。

## 跨 Attempt 共享卷生命周期（#871）

### 生命周期锁与准备交接

[Scheduler 生命周期锁](../apps/scheduler/src/shared-asset-lifecycle.ts)使用独立 PostgreSQL session 串行化同一 Job 的 `prepare` 与 `cleanup`：

- 获取锁后重新读取最新 / active Attempt、phase、取消标记与 Canvas 归属。
- `prepare` 只接纳最新准备阶段，并持锁直至 runner 确认只读挂载，且在 Job → Attempt 事务中完成 effect settlement、sandbox 绑定与 `running` 状态 CAS。
- handoff 失败时先销毁本次 handle，再释放锁；新 Attempt 准备期间，旧 `finally` 或扫描器不得删除资源。

### 统一 Fence、分配回执与孤儿卷归属核验

Dispatcher、Reaper、reconcile 与受管资源清理共用同一套 fence 语义：

- **清理返回值与错误语义**：`cleanup` 返回 `false` 表示因旧归属、活跃归属或未登记卷而拒绝删除；回调完成且锁释放成功才返回 `true`。连接、锁、SQL、daemon、ownership/generation 与删除错误继续向上抛出，仅当精确匹配 daemon not-found 时按幂等不存在处理。扫描器调用时传入其观察到的 `generation`。
- **分配回执与自动回收**：Scheduler 创建 Docker 卷前写入 `shared_assets.allocate_docker_volume` 审计记录，并将回执编号写入卷标签。新分配的带回执卷在 Job 硬删除或重试重置后，启动与周期扫描仍可按本库 `audit_logs` 核对 `jobId` 与 `generation`，并在删除前再次核查 Job 状态及实际卷标签后自动回收。错配或伪造回执会触发 `unknown_owner` 冲突拒绝，计入 `deepsonar_cleanup_skipped_volumes`（与活跃 / 冲突跳过卷同口径）。
- **单 daemon 独占前提**：分配回执仅绑定本库 `audit_logs` 中的 `jobId` 与 `generation`，前提是单个 Docker daemon 由单一数据库谱系独占管理。与原库共享同一 Docker daemon 的克隆 / 恢复库不会被区分为独立安装；未额外绑定安装 / 宿主作用域前，禁止共享同一 daemon 自动回收。
- **历史卷与异库卷保护**：卷没有分配回执，且本库也没有对应 Job 时，系统按 `untracked` 保留，不自动删除。此类卷可能来自历史部署或其他数据库，须先人工核对归属。最近一次扫描的保留数量见 `deepsonar_cleanup_untracked_volumes`。
- **孤儿卷三分类告警指标**：启动对账的孤儿卷指标复用同一套本库 `audit_logs` / `jobs` 只读归属校验，避免历史卷或错配 / 换库回执卷顶高已核验回收告警：
  - 已核验可回收：`deepsonar_shared_assets_orphan_volumes_reclaimable`、`deepsonar_shared_assets_orphan_volume_age_seconds`
  - 无分配回执且本库无对应 Job，待人工核对：`deepsonar_shared_assets_orphan_volumes_untracked`、`deepsonar_shared_assets_orphan_volume_untracked_age_seconds`
  - 回执核验冲突：`deepsonar_shared_assets_orphan_volumes_conflict`、`deepsonar_shared_assets_orphan_volume_conflict_age_seconds`
- **Kubernetes 代际隔离与发布子树（ADR-0033 阶段 C）**：[Kubernetes 共享资产卷管理器](../packages/runtime-sandbox/src/kubernetes-shared-assets-volume.ts)已同步升级为代际隔离 PVC（`deepsonar-assets-g<32hex>`），与 Docker 共用 `allocationReceipt` 归属核验与 `published/` / `staging/` / `host-meta/` 分离布局，并强制向 Pod VolumeMount 注入 `subPath: "published"` + `readOnly: true`（未证实支持 `subPath` 时 fail closed 拒绝准入）。

### Docker 管理器 generation 隔离

[Docker manager](../packages/runtime-sandbox/src/shared-assets-volume.ts)严格校验 `managed` / `Job` / `generation` 标签，避免仅靠稳定 Job 名称与事后 PID 校验导致 `prepare` 在 staging 失锁后误删后继 generation：

- **命名独占**：每个 generation 独占实际的 volume 与 helper 名称，`prepare` 只创建与清理本 generation 资源。
- **先快照再验 permit**：`cleanup` 先快照严格匹配的资源再校验生命周期 permit，禁止失锁后重新列举并接纳新资源。
- **破坏性操作前重验**：关键破坏性操作及重试前重新校验生命周期许可；helper 仅按不可变容器 ID 清理，volume 采用非 force 删除，隐式无标签资源一律拒绝接纳。

### 回归入口与验证边界

回归套件入口如下（均已接入 GitHub Actions）：

- `pnpm ci:unit:job-lifecycle`
- `pnpm ci:integration:dispatch-limits`
- `pnpm ci:unit:runtime-sandbox`
- `pnpm ci:integration:shared-assets-volume`

历史提交 `9c7a8432` 补充了卷清理回归。测试覆盖 old-finally 与 new-prepare 交错、持锁 mount handoff、staging 失锁、快照后新增 generation、inspect 后 / 重试失锁、独立物理 backend 与业务池隔离、stale / cancelled / latest fence、严格 Docker 身份 / generation 校验、retry proof 以及真实 Docker 双 generation 挂载回归。

> 验证边界：独立 POC 不能作为跨进程 PostgreSQL fencing 的证明，也不应由替身测试或源码断言推导真实运行时成功。

### 历史 Docker 卷只读归属核对（#1489）

使用 real Docker 部署的 Compose 项目与配置，在现有 Scheduler 容器中运行归属核对（仅只读查询受管卷元数据与本库记录）：

```bash
docker compose exec -T scheduler node /app/apps/scheduler/dist/shared-asset-ownership-cli.js
```

命令输出 JSON，逐卷列出卷名、Job ID、generation、已有标签回执及 `ownership`；清单仅包含扫描时未关联活跃 Job 的受管卷。

| `ownership` | 当前归属证据 |
| --- | --- |
| `untracked` | 标签无回执且本库无 Job；卷待核实保留，可结合旧部署记录继续核对归属。 |
| `conflict` | 标签有回执，但本库核验不匹配。 |
| `reclaimable` | 回执匹配，或无回执且本库仍有 Job；删除前仍须持锁复核当前 Job/Attempt 与卷身份。 |

运行与指标口径：

- 数据库或 daemon 查询失败时，命令以非零状态退出。
- `unknown_owner` 为零不证明卷已被清理，回收结果以实际卷清单为准。
- 周期扫描通过 `deepsonar_cleanup_untracked_volumes` 报告待核实保留数量，通过 `deepsonar_cleanup_residual_volumes` 统计上轮逐卷报错；整轮扫描失败时不刷新这些计数。

### 精确不存在诊断（#1039）

2026-11-09 核对：共享 Docker / Podman 错误分类器补充识别 `Error response from daemon: no container with name or ID "<expected-name-or-id>" found: no such container`，同时保留原有 `Error:` 方言：

- **精确匹配规则**：整条诊断必须精确匹配本次操作的资源类型及名称 / 不可变 ID；存在 stderr 时优先核对 stderr。
- **幂等清理行为**：helper inspect 返回明确不存在时不退避；`removeHelper` 直接结束后继续重核并以非 force 方式删除遗留卷；inspect 后按旧 ID 删除时若目标已不存在同样保持幂等。后继扫描直接从 daemon 重新枚举卷，已清理成功的卷不会残留于枚举中，不新增也不维护第二张容器清单。
- **失败保护**：权限错误、daemon 不可达、超时、混合多行输出、资源类型或身份不匹配以及模糊缺失继续抛出原错误；Job / generation 标签、生命周期 permit、替身拒绝与原有有界重试不变。
- **测试与证据边界**：`pnpm ci:unit:runtime-sandbox` 覆盖上述原句匹配、按 ID 删除竞争、重复清理 / 再次枚举及错误负例，并保留原有 PostgreSQL fencing 与真实 Docker volume 回归。未执行生产或实际 Podman 实测；现场日志总量、每容器重试次数及噪音改善未独立实测，不能由单次 CLI 有界重试推断现场固定重试轮次。

## 安全说明

- 沙箱内的共享挂载始终保持**只读（`:ro`）**；Agent 发布仍必须经由 Job Control API 与 Scheduler 完成。
- Blob 逻辑键严格校验格式（仅允许 `shared-assets/sha256/…`），拒绝任何路径穿越。
- 禁止将长期云存储密钥写入 RoleConfig 或 Agent 环境变量；BlobStore 仅在 Scheduler 宿主配置。

## 后端迁移说明

- 使用 `BLOB_STORE=fs` 时，位于 `BLOB_DIR/shared-assets/sha256/…` 的既有本地文件继续有效。
- 迁移至 S3 时：将该目录树完整复制到目标桶（如有 `BLOB_S3_PREFIX` 则按前缀放置），配置 `BLOB_STORE=s3` 并重启 Scheduler。
- 切换存储后端无需任何数据库 schema 变更。

## Canvas 级只读工作区快照（#1512）

| 维度 | `shared_assets`（共享资产） | `workspace_snapshots`（工作区快照） |
| --- | --- | --- |
| 归属与粒度 | 平台/项目/Finding 级受治理单文件证据或业务材料 | Canvas 级三类只读工作区打包快照（`source_baseline` / `build_and_index_cache` / `analysis_context`） |
| CAS 键前缀 | `shared-assets/sha256/<first-2>/<64-hex>` | `workspace-snapshots/sha256/<first-2>/<64-hex>` |
| 交付路径 | 按需经 `request_shared_asset` 硬链接至 `/workspace/.deepsonar/shared`（`published/` 子树） | Job 冻结显式版本后只读挂载至 `/workspace/.deepsonar/snapshots/<kind>` |
| 报告引用与证据定位 | 允许进入报告冻结来源 `shared_asset_sources` 与 `report_citations`（必需来源遗漏必须披露） | 仅作工作区只读基线/缓存/上下文，不构成 Fact / Artifact / Finding，不改变 Verify 硬门 |
| 复核角色隔离 | 受项目/Finding 授权与活跃状态控制；撤销立即阻断新交付 | `review` / `verify` / `verify_finding` / `system` 禁挂 `analysis_context` 与 `agent` 产出的 `build_and_index_cache` |

与单文件 `shared_assets` 解耦，新增 `workspace_snapshot_blobs`、`canvas_workspace_snapshots`、`job_workspace_snapshots`（schema 88）及独立 CAS 键前缀 `workspace-snapshots/sha256/<first-2>/<64-hex>`（原生支持 `fs` 与 `s3`）：

- **三类只读快照与角色/来源边界**：开放 `source_baseline`（挂载 `/workspace/.deepsonar/snapshots/source_baseline`）、`build_and_index_cache`（挂载 `/workspace/.deepsonar/snapshots/build_and_index_cache`，支持 `toolchain_digest`/`tool_version` 元数据）与 `analysis_context`（挂载 `/workspace/.deepsonar/snapshots/analysis_context`）。固定四元组 `(project_id, canvas_id, snapshot_version, content_sha256)`，按类别分别施加体积/文件数/版本数配额；Job 创建或 Hub Intent 通过 `workspace_snapshot_ids` / `workspace_snapshot_id` 显式冻结（同类最多 1 个，不自动选最新），不构成 Fact / Artifact / Finding，也不改变 Verify 硬门。独立复核角色（`review` / `verify` / `verify_finding` / `system`）永远禁止挂载 `analysis_context`，且禁止挂载 `agent` 产出的 `build_and_index_cache`（仅允许 `source_baseline` 或 `human`/`system` 预置缓存）。
- **同一权限与撤销边界**：清单（含 `active_ref_count` / `total_ref_count` 与 `kind` 筛选）、详情、归档下载、Job 冻结与 provision 共用 `authorizeCanvasWorkspaceSnapshotAccess`（强制 `project_id` + `canvas_id` 同源）；`active → revoked` 立即阻止新冻结、待 provision 挂载（`workspace_snapshot_revoked`）与正文下载，同时如实声明不收回撤销前已运行 Job 的既有副本。
- **持久化前硬拒**：宿主归档器（[`archive.ts`](../apps/scheduler/src/domains/workspace-snapshots/archive.ts)）拒绝路径穿越、`symlink`/`hardlink`/设备节点/特殊权限位、`.deepsonar/`、`.env*`、常见凭据目录、`.git/config` 内嵌凭据、受管动态 token 以及超文件数/超解压字节/超膨胀比输入，命中即整次失败且零写入。
- **多卷共享 `:ro` 挂载与三层回收（含 CAS BlobStore GC）**：`local-docker` 模式下，[`DockerWorkspaceSnapshotVolumeManager`](../packages/runtime-sandbox/src/workspace-snapshot-volume.ts) 经 `deepsonar-ws-snap-g<gen>` 按类别并行只读挂载至 `/workspace/.deepsonar/snapshots/<kind>`，各 Job 保持独立可写 `/workspace`。卷回收须同时满足「零活跃 Job/Attempt 引用」与「`audit_logs` 分配回执匹配」，无回执或冲突卷按 `#1489` 三分类保护；Reaper 在确认零 `job_workspace_snapshots` 引用、零存活受管卷且过保留宽限期后清理无引用 `archived`/`revoked` 元数据（写 `workspace_snapshot.purge_metadata` 审计）并回收孤儿 `workspace_snapshot_blobs` 与底层 BlobStore 对象（`reapInactiveWorkspaceSnapshotsAndBlobs`）。Kubernetes 模式对工作区快照 fail closed（`workspace_snapshot_runtime_unsupported`）。
- **合成基准与验证边界**：[`agent-harness/workspace-snapshot-benchmark.mjs`](../agent-harness/workspace-snapshot-benchmark.mjs) 输出 `deepsonar.workspace-snapshot-benchmark/v1` 清单（`verification_boundary=synthetic_isolated`、`recall_effect=unknown`）；任务运行页提供「工作区快照」子视图查看版本/引用并执行归档或带边界确认的撤销；工程验收走 `pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets`、`pnpm ci:unit:runtime-sandbox`。

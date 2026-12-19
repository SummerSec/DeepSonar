# Shared Asset BlobStore

> 状态：**as-built（#41/#158/#871/#1039/#1144/#1489/#1512/#1649）**；索引见 [`README.md`](README.md)。
> 同步日期：2026-12-19

共享资产采用**元数据存 PostgreSQL、字节存可插拔 BlobStore** 的分层存储方案：

- **数据库**：`shared_assets`、`shared_asset_versions`、`shared_asset_blobs`（记录 `content_sha256` 与逻辑路径 `blob_uri`）。
- 目录另用 `shared_asset_version_classifications` 保存版本对应的自动建议和人工更正。`shared_asset_uploads` 记录本次上传的预留编号、归属范围、摘要、字节数和清理期限。
- **字节数据**：不写入 Postgres JSONB、Canvas 或 Graph YAML。
- **逻辑键（与后端无关）**：

```text
shared-assets/sha256/<first-2-hex>/<64-hex-sha256>
shared-assets/sha256/<first-2-hex>/<64-hex-sha256>.<upload-uuid>
```

共享文件的物理键由 `shared_asset_blobs.blob_uri` 决定。新上传的独占副本将完整摘要与预留编号放在同一键中。已有原件可直接复用登记的键。同内容只能登记一个索引，读取时不能用摘要拼出路径，也不在两种键之间试读。

Job 快照精确绑定 `version_id` 与 `content_sha256`，切换存储后端不会改变冻结 Job 的语义。

## 存储后端

| `BLOB_STORE` | 含义 | 多节点 Scheduler 支持 |
| --- | --- | --- |
| `fs`（默认） | `BLOB_DIR` 下的本地目录 | 需要共享磁盘或固定单写入节点 |
| `s3` | 任意 **S3 兼容** 对象存储 API | 推荐用于分布式部署 |

DeepSonar 不绑定 MinIO 或 AWS，只要支持标准 S3 接口（`PutObject` / `GetObject` / `HeadObject`）即可接入：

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
DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE=docker.io/library/busybox@sha256:fc6dddc4c44b1bfe37f41cae8e67d1693828e8f42a91862816d7953e2c9d3f23
# 仅在 global_settings.maxConcurrentProvisioning 缺失时使用的回退值。
PROVISION_CONCURRENCY=2
```

凭据回退规则：若 `BLOB_S3_ACCESS_KEY_ID` / `BLOB_S3_SECRET_ACCESS_KEY` 为空，客户端会继续读取 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`。

## 在本地复验对象存储

[项目包往返测试](../apps/scheduler/src/transfer/history.integration.test.ts)默认使用独立的本地文件目录。若要实测 S3 兼容存储，先准备隔离 PostgreSQL 和仅监听回环地址的测试服务。可使用 MinIO 等兼容服务。测试服务账号须能创建、列出和删除本轮测试桶，并能在桶内读写、列出和删除对象。

在同一终端中配置 `TEST_DATABASE_URL`、`TEST_HISTORY_S3_ENDPOINT`、`TEST_HISTORY_S3_ACCESS_KEY`、`TEST_HISTORY_S3_SECRET_KEY`。端点只接受 `http://127.0.0.1:端口`。请使用临时账号。测试不会采用生产桶或默认存储凭据。

```bash
pnpm --filter @deepsonar/scheduler exec tsx --test src/transfer/history.integration.test.ts
```

检查输出包含接收桶和回传桶的诊断行，确认本次确实使用了对象存储。测试分别为来源、接收、回传创建随机桶和独立缓存目录。只带引用时接收端原有文件保持不变，回传桶为空。携带原件时，按各项目在测试库登记的 `blob_uri` 和各桶前缀核对完整对象键清单与数量，逐键取回对象并核对长度与内容摘要。未被引用的新版只留在来源桶。额外写入一份内容相同的未登记副本时，核对必须失败。清理该副本后重新核对。结束后只清理本次创建的资源。该测试验证项目包往返。恢复完整实例还需要与数据库对应的对象备份。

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

1. **写入文件**。创建文件与更新内容共用[上传预留](../apps/scheduler/src/domains/shared-assets/upload-storage.ts)。先在预留事务内核对权限，再判断内容是否已有、核算已提交版本及在途字节。准备内容后，版本事务再次核对权限并发布。不可见的暂存副本没有下载入口。
2. **人工查阅与修改**。项目「数据」页位于 `/projects/:projectId/data`。普通目录只列出活跃资产，`query` 可匹配逻辑键和标签。消息中可以直接打开原附件。
   - 从只读详情取得 `metadata_etag`。它只覆盖内容版号和规范化标签（含摘要）。更正分类或后台重算不会使正在编辑的摘要失效。另一人先改摘要时返回 `409`，保留草稿供核对。
   - 保存后刷新已加载范围。同范围临时读取失败时保留原页和筛选，重试仅读取。权限撤销或目录消失时清除旧结果。关闭详情后若迟到的刷新移除了焦点所在行，焦点移到相邻文件或本目录搜索框。已移焦就不再切换。
   - `PATCH /shared-assets/:id` 要求内容版本和元数据校验值同时匹配。只改说明和标签时原地更新，改正文时创建不可变新版本并复查配额。
   - `DELETE /shared-assets/:id` 必须用 `X-Expected-Version-Id` 传入确认时的 `version_id`。事务锁定文件后重查写入资格和当前版本。无引用时删除资产元数据，保留内容供后续回收。有作业、消息或报告引用时转为归档。隔离资产拒绝归档和删除，无论是否存在历史引用。
   - 项目包导入导出仍在 `/projects/:projectId/transfer`。本次未扩大原件导出范围。
3. **Job 准备**：Job provision → BlobStore `materializeLocal`（S3 模式下载至 `BLOB_S3_CACHE_DIR`）→ 写入命名卷并以只读（`:ro`）挂载至 `/workspace/.deepsonar/shared`，同时在目录清单中投影 `summary` 与 `updated_at`。

数据库中的 `blob_uri` 始终保存逻辑 CAS 路径；设置 `BLOB_S3_PREFIX` 后，桶内实际对象键为 `BLOB_S3_PREFIX` 与该逻辑路径的拼接。

### 上传、提交与清理

- 在平台、项目或单项范围锁下，先重验用户权限。仅在需要新增版本时，才把同一范围所有版本和未释放预留的字节相加。配额不足时直接拒绝，不写入对象。预留完成后释放范围锁，存储读写只持有该条预留的行锁。共享同一份原件的不同版本各自计入配额。
- [授权复核](../apps/scheduler/src/domains/shared-assets/write-access.ts)按当前令牌或会话重验权限。创建要求写入权，修改已有内容、说明或分类要求同时可读可写。平台文件另查管理员身份和绑定项目的共享开关。授权行的共享锁保留到事务结束。若撤权先提交，拒绝变更，不透露内容或历史提示。
- 当前版本、分类和人工写入的成功审计在同一事务提交。索引按摘要唯一。并发写入同一内容时，后来的提交采用已登记原件，单独清理本次多余副本。失败或提交结果未知时先查账。清理仅针对预留对应且未被登记的独占键，未确认删除前继续占用配额。
- 维护门开启时检查超时预留，之后按[回收周期](../apps/scheduler/src/domains/shared-assets/upload-storage.ts)复查。过期时间见[表定义](../database/schema.sql)。清理跳过仍在写入的对象，单个错误不影响同轮其他文件。对象存储开启版本保留时，旧对象版本的物理占用仍按存储端策略处理。
- [并发与失败测试](../apps/scheduler/src/shared-asset-consistency.integration.test.ts)覆盖配额拒绝、并发更新、同摘要复用、审计失败、重连存储后回收及提交前撤权。测试均使用隔离数据库和合成文件。

### 目录分类和更新

[分类提案](https://github.com/SummerSec/DeepSonar/pull/1668)的 A 阶段只改变人用目录。**项目文件的分类建议、筛选、更正和更新默认开启。** 无需启用平台共享数据。项目能否访问平台文件仍由原有策略决定，上传和更正不会改动这个选择。项目成员从项目「数据」进入，平台管理员从配置中心「平台共享数据」进入。Finding 详情的工作包保持只读，也能使用相同筛选。普通上传可直接使用原文件名，摘要和分类均不必填。搜索框接受文件路径、摘要和自定义标签。展开“筛选”后可在同一列表组合以下条件。

| 维度 | 例子 | 使用方法 |
| --- | --- | --- |
| 领域 | Web、移动端、桌面客户端、IoT、服务端、云平台 | 同一接口文件可同时归到 Web 与移动端，联合检索只显示一次 |
| 资料类型 | 源代码、接口定义、说明文档、安装包、固件、配置、数据集、日志 | 单独按类型查找，领域未确定也能命中 |
| 适用平台 | Android、iOS、Windows、macOS、Linux | 可多选。平台不能单独证明产品领域 |
| 未确定 | 领域、资料类型、适用平台中的一个 | 查找该维度仍为空的文件，含未完成识别且无人工值的版本 |

白盒、黑盒和灰盒描述任务的工作条件。它们不作为文件分类。分类只用于查找，不增加读写权限，不改变任何作业的冻结目录、任务挂载、消息附件、报告引用或项目包。带原件导入的历史引用继续按归档规则查阅。

**精确匹配和建议匹配**

目录的 `counts.exact` 和 `counts.suggested` 分别表示两组在分页前的文件数，空页也保留计数。`counts.pending` 给出同一授权范围、关键词及未确定条件下的待识别数，忽略具体分类值。它可能与精确结果重叠，不能计入总数。`counts.domains`、`counts.kinds`、`counts.platforms` 分别统计领域、资料类型和适用平台的确定值。每一项保留其他条件并忽略本维度的具体多选。未列出的值为零。一个文件可以出现在多个领域，联合检索只返回一次。加载失败不会把数量显示为零。翻页暂时失败时在原处重试，确认失去权限时清空文件、数量与详情。

精确匹配只查已确定的分类。首版的自动规则尚未通过独立质量评测，因此只有人工添加的值进入精确结果。有建议但没有确定值的维度仍属“未确定”。选中至少一个具体分类后，可切换到“建议匹配”。同一文件不会同时出现在两组结果中。

例如，文件已经归到 Web，系统另有“接口定义”建议。只筛 Web 时，文件在精确结果中。再选“接口定义”时，文件在建议结果中。采纳建议后，同样的组合筛选就能在精确结果里找到它。无需先分类才能按名称查找或更新。

**查文件信息时不加载原件**

点文件名先查看当前版号、来源、摘要和分类依据。预览正文、编辑正文或下载时才读取原件。原件暂不可用时，有读写权限的成员仍可查看文件信息、更正分类、编辑摘要或上传新版本。归档或隔离后，普通详情和更新入口均不可用。

目录显示当前版本的提交来源。成员可以在原有权限内把作业创建的文件更新为人工版本。文件最初的来源和原发布规则保持不变，后续同路径的作业发布仍须通过既有资格校验。上传新版可变更文件类型，不能更换路径。

**自动建议如何产生**

文件创建和正文更新时，Scheduler 用本次提交的字节做本地判断。已通过原发布校验的文件走同一版本写入逻辑。目录页展示结果，详情的“判断依据”说明来源。数据库只保存结构代码、建议值和规则修订，不收录内部文件名、原文片段或模型判断。

- [识别线程](../apps/scheduler/src/domains/shared-assets/recognition.ts)只处理限定大小的完整字节副本。输入大小或解析线程内存超限、独占完整解析时间仍未完成时，保留超限原因，同一版规则不再重试。队列已满、线程暂时不可用，或排队占用了一部分时间且到期仍未完成时，原件照常保存，分类显示待补算。后台空闲后重算，无需用户重传。具体预算见该文件及[文本预览上限](../apps/scheduler/src/domains/shared-assets/preview.ts)。
- [结构规则](../apps/scheduler/src/domains/shared-assets/recognition-rules.ts)核对部分 JSON 与 YAML 清单、文本结构、PDF 标志和小型 ZIP 目录。接口定义、服务清单和云资源声明可按相同结构给出建议。YAML 只检查单份清单，含别名、重复键或未知标签时不给出清单建议。说明文档中出现 YAML 示例时，若全文无法作为单份清单解析，继续检查文档本身的结构。不读取压缩条目正文，不执行文件、不访问外部引用。
- 接口定义本身不能证明产品领域。同一个 JSON 或 YAML 同时符合多类清单，或同一个 ZIP 同时包含两种移动包结构时，详情显示“分类依据不一致”。依据不足会单独说明。两种情况都不会新增建议或清除人工分类。文件后缀或正文中的一段函数示例不足以判断类型。函数声明从文件开头起算，带前言或导入语句的源码可能没有建议。完整网页另按文档结构判断。大安装包、固件和通用二进制不保证自动识别。独立标注质量尚未验收，所有自动值仅作为建议。
- [存量补算](../apps/scheduler/src/domains/shared-assets/classification-backfill.ts)随平台维护门启动，按最近更新顺序分批处理活跃资产当前版。待补算的新版本提交后会唤醒维护服务，同批请求合并处理，扫描中途到达的请求由下一轮处理。服务重启后从数据库找回缺项。后台串行使用独立读取名额，交互读取满载时让行。超限文件仅记录超限。其余版本先复核字节数与摘要，再在资产行锁内核对活跃状态、版本、摘要和规则修订。缺件、单条读取失败、写入冲突或事务异常只增加跳过数，继续处理后面的版本。有限重试只补缺项，仍可按名称找到。补算不覆盖人工值，不修改内容时间和分类之外的记录。

**文件中的哪些依据可以支持分类建议**

| 文件本身提供的依据 | 目录给出的建议 | 保留的边界 |
|---|---|---|
| [Expo 应用配置](https://docs.expo.dev/versions/latest/config/app/#platforms)含名称、项目短名和明确的平台列表 | 配置。声明网页端时建议 Web，声明 Android 或 iOS 时建议移动端和对应系统 | 两个领域可以同时成立。省略列表、重复或含未知平台时不套用默认值 |
| [Tauri 桌面配置](https://v2.tauri.app/reference/config/#targets)含版本标识、非默认的[应用标识](https://v2.tauri.app/reference/config/#identifier)、带标题的窗口，且启用打包并逐项声明受支持的目标 | 配置、桌面客户端和对应系统。同一系统只显示一次 | 不按系统名推断桌面应用。只写“全部”时不猜系统 |
| [表格数据资源](https://specs.frictionlessdata.io/tabular-data-resource/)含字段定义和逐行对应的内联数据 | 数据集 | 只有链接或列名不一致时不判断 |
| [OpenTelemetry 结构化日志](https://github.com/open-telemetry/opentelemetry-proto/blob/main/examples/logs.json)按来源和范围分组，每条都有纳秒时间、级别和文本正文 | 日志 | 不从日志推断产品领域，不把正文写入分类 |
| [CSV 或制表符分隔的表格](https://csv.js.org/parse/api/sync/)含不重复的文字列名，至少两列、两条列数相同的完整记录，有一列均为数值 | 数据集 | 按引号规则读取换行和分隔符。残行、空单元格、重复表头或纯文字列表不给建议 |
| 每一行都包含有效日期、时间、受支持的日志级别和事件正文 | 日志 | 不从日志推断所属项目、系统或领域 |
| [网页解析](https://parse5.js.org/interfaces/parse5.ParserOptions.html)核实 HTML 文档声明、根元素、有内容的标题和正文，检查原文中的结束标签 | Web、源代码 | 解析器补出的正文和截断的标签不算依据，不执行页面脚本 |
| [桌面入口](https://specifications.freedesktop.org/desktop-entry/latest/basic-format.html)主组完整声明应用类型、名称和启动项 | 桌面客户端、配置 | 不从其他动作段落借用字段，不执行启动项 |
| Android 清单根元素声明对应命名空间，且仅有一个直属应用元素 | 移动端、Android、配置 | 只读完整 XML 结构。残缺、嵌套示例及外部声明不算依据 |
| [Apple 应用属性列表](https://developer.apple.com/documentation/BundleResources/Information-Property-List/NSPrincipalClass)的[根字典](https://developer.apple.com/library/archive/documentation/CoreFoundation/Conceptual/CFPropertyLists/Articles/XMLTags.html)把 `NSPrincipalClass` 直接设为字符串 `NSApplication` | 桌面客户端、macOS、配置 | 若声明[包类型](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundlepackagetype)，必须为 `APPL`。嵌套示例、重复键、缺值和文件名均不构成依据 |

表中的 Expo、Tauri、内联表格数据资源和 OpenTelemetry 日志要求完整的 JSON 文件。JSON 重复键即使转义后才相同，也按依据冲突处理。分隔表格、逐行日志、网页、桌面入口、Android 清单和 Apple 应用属性列表分别按各自的格式检查。一个应用列出多个明确的目标，与同一文件同时符合多种互斥清单分开处理。固件仍需可信来源，不根据扩展名或设备名称猜测。

Apple 应用属性列表只检查完整的 UTF-8 XML。标准 Apple 文档类型声明只作文字核对，不加载 DTD 或外部资源。二进制属性列表不据此分类。主类符合条件但文件同时[要求 iPhone 环境](https://developer.apple.com/documentation/bundleresources/information-property-list/lsrequiresiphoneos)，或明示的平台列表未能确认只支持 macOS 时，显示“分类依据不一致”。不根据 `UIApplication` 猜测具体移动平台。

**识别还没结束时**

识别规则升级后，所有旧规则的建议都要重新计算，包括这次规则未涉及的文件类型。补算前，目录保留旧观察，但不使用旧建议筛选、计数或提供采纳按钮。成员仍可按名称查找、按人工分类精确筛选和更正，原有人工排除继续生效。

选择具体分类后，[筛选栏](../apps/web/src/components/AssetDirectoryFilters.tsx)显示搜索范围内还有多少文件待识别。该数沿用[目录计数](architecture/09-interface-specs.md#共享资产预览编辑删除与发现增强)，包括已有人工分类的文件，不能当作新增匹配数。尚无可用建议时，保留“建议匹配”入口，不显示零条或无匹配。部分文件补算完成后，已有建议可以直接查阅，待识别提示保留到余数归零。无需重传文件。

[目录](../apps/web/src/SharedAssetsPanel.tsx)和[文件详情](../apps/web/src/components/SharedAssetDetailDrawer.tsx)在页面可见且有待识别项时[有限次重查](../apps/web/src/usePendingClassification.ts)。筛选后暂无结果，也可以等到建议出现。翻到下一页时，先前加载的待识别行也会参与复查。长列表或自动重查结束后，可在列表底部选择“刷新分类”。焦点仍在即将消失的“加载更多”上时，重查后转到最后一份文件，列表为空时转到搜索框，读取失败时转到错误提示。编辑时暂停，自动更新只改同一版的分类，不读取正文。遇到新版或摘要变动时，保留已打开的内容，由读者选择是否查看当前版。

**如何更正**

有读写权限时，在文件详情选择“更正分类”。采纳建议或自行添加的值进入精确结果。已采纳或已排除的值不再列为建议。恢复自动判断只清除所选维度的更正。保存后可以撤销刚才的操作。并发更正即使发生在条件写入时，也返回实际的当前修订，界面保留用户原有选择供核对。两人同时保存时，系统拒绝旧修订并保留本次选择，查看最新内容后由用户核对并再次提交。期间未修改的选项保留他人的更正。撤销也要核对版本和修订。

**如何更新正文**

更新已有文件要求同时具备 `assets:read` 和 `assets:write`。平台文件另要求管理员身份。无读取资格时，在比较内容前拒绝请求，不提示是否与某一版相同。

| 用户操作 | 结果 |
| --- | --- |
| 普通上传遇到重名 | 保留所选文件，明确选择“作为新版本上传”或“改名另存”。更新同一文件沿用原摘要 |
| 编辑完整文本或选择“上传新版本” | 新内容追加版本，路径和范围不变。每一版独立识别，旧版更正不传给新版。大文件和二进制可直接上传新版本 |
| 只改摘要、标签或分类 | 仅修改对应字段。内容不升版，现有引用不变。摘要变化不会阻止分类更正或单独上传新版 |
| 普通上传遇到同名文件 | 先看已有版号，再选择“作为新版本上传”或“改名另存”。焦点停在说明上，连续按回车不会直接换版。 |
| 同名文件已移出目录 | 取消这份文件的换版操作，保留本地文件、路径和摘要。稍后返回的旧版号或核对结果不会重新打开换版入口。 |
| 重复当前内容或历史内容 | 当前内容不升版。历史内容返回冲突，不自动切回。仅在获准查阅时显示重复的版号 |
| 文件或说明已变化 | 保留草稿或文件，先查看最新内容。连接中断时，新建会刷新目录，更新已有文件可在原处核对当前版。系统不自动重发 |

管理接口见[接口规格](architecture/09-interface-specs.md#共享资产预览编辑删除与发现增强)和[契约](../apps/scheduler/src/domains/shared-assets/management-contract.ts)。复核时分别测试跨项目同名文件、同一版本多领域命中、更正与补算并发、更新后查阅旧版引用、审计失败回滚、只读和平台权限。界面复核还要检查小屏筛选、输入法、取消、撤销和空结果。

#### 从目录查阅文件

点文件名先看分类和说明，按需读取正文。点“预览”会把正文放在分类之前。等候正文时可点“取消预览”，继续看文件信息。取消后到达的正文不会显示。

| 读取结果 | [页面处理](../apps/web/src/shared-asset-directory.dom.test.tsx) |
| --- | --- |
| 文件读取返回 401 或 403 | 关闭详情，清除目录、计数和同名文件的旧版号。先前发出的翻页请求即使成功，也不能恢复这些内容。 |
| 单份文件已移除、归档或隔离 | 关闭对应详情，按原条件重新查询可见目录。另一份文件仍可阅读。 |
| 原件校验不一致 | 停止预览，移除该次查阅中已显示的正文，保留可读的说明和分类。不会自动再读原件。 |
| 暂时读取失败 | 保留文件信息和已有草稿，可重试读取。只拒绝写入时也保留可读目录及草稿。 |

从列表或详情点“下载”后，关闭普通详情不会取消下载。离开目录或确认失去目录读取权限时，页面会取消尚未交给浏览器保存的全部下载。只有一份文件被移除、归档或隔离时，只取消这份文件的下载。写入返回登录失效或明确缺少读取权限时，按失去读取权限处理。临时故障或单独缺少写入权限不影响其他读取。

在列表点“删除”，当前行会显示完整文件名和删除后果。焦点先落在“取消”。按 Esc 或点“取消”回到文件名。只有点“确认删除”才发送请求。服务端确认删除或归档后，目录立即移除该行，暂时隐藏旧计数。焦点仍在该行时，优先移到相邻文件名。用户已转到其他位置或打开另一份文件时，保留当前位置。刷新失败仍可查阅其余文件，点“重试”只重读当前范围。

列表和详情都记住点“删除”时的文件和版本。目录刷新时若发现正文已换版，撤销旧确认，提示核对新版。只改说明或分类不影响确认。若在点击“确认删除”后、写入前换版，服务端返回 `409 asset_version_conflict`，文件仍在目录，历史引用也不变。原行仍在时，换版提示显示在该文件下面。刷新失败时，已失效的旧版删除按钮停用，点同一行的“重试”只重读目录。读到新版后，需重新确认才会删除整份文件。

列表和详情都要核对[删除回执](../apps/web/src/api.ts)中的文件标识、版本标识、确认标记以及删除或归档结果。连接中断或回执不符时会提示“删除结果尚未确认”，并重新查询目录一次。文件从当前筛选结果中消失，不能单独证明已永久删除。页面不会自动重发删除请求。

确认失权后，先前的上传、修改或删除即使返回成功，也不会把文件名带回页面或触发刷新。已提交的写入仍以服务端结果为准，页面不会重复提交。重新读取目录成功后，可以继续操作新结果。

历史消息和报告沿用各自的版本引用规则。关闭历史消息附件时会取消该次下载。页面在[原件读取完成时再次检查是否取消](../apps/web/src/message-attachments.dom.test.ts)，无法收回已交给浏览器保存的文件。

#### 共享文件删除接口升级说明

调用 `DELETE /shared-assets/:id` 的客户端需要同步升级。旧客户端缺少 `X-Expected-Version-Id`，或发送了版号、文件摘要等非 UUID 值时，服务端返回 `400`。新版页面会自动携带用户核对过的 `version_id`，无需手填。自建客户端应在用户确认时一起保存文件 `id` 与 `version_id`，并按[接口约定](architecture/09-interface-specs.md)发送。

**禁止自动重取最新版本后再删除。** 若用户确认的是第 7 版，提交时已换成第 8 版，服务端返回 `409 asset_version_conflict`。客户端只能自动刷新供查阅的目录。用户核对第 8 版并重新确认前，不得补发删除或改调归档。连接中断、回执缺失或版本不符时同样不得自动重发。

升级验收时，先让两个页面打开同一文件。在一个页面准备删除，在另一个页面上传新版本。旧确认应撤销或收到冲突。核对新版本仍可打开，原引用仍指向原件，且没有成功删除审计。只有明确再次确认后，才允许提交新版本对应的删除请求。

#### 翻页时目录有变化

目录显示当前范围和总数。连续点“加载更多”时，先追加新页。超过[页面保留范围](../apps/web/src/shared-asset-directory.ts)后，新页进入底部，最远的一页退出。列表上方可以向前查看。距离开头较远时还可选择“回到开头”。这些操作都保留筛选。

项目、平台和单项文件列表每次翻页只取新增的一页。读到一半有人上传、移除或更新文件时，页面按原筛选重读要显示的范围，完成核对后一次更新。原范围已消失时，回到仍有结果的最后一页。重读的第一页决定本次修订。后续页的修订不同或响应不完整时，页面保留上次完整结果并在原位置显示“重试”。重试只查列表，不会再次提交更正或上传文件。确认失权时清除先前的结果。

焦点仍在翻页按钮上时，向后从保留的末行之后继续，向前从保留的首行之前继续。原首行和末行都不在重读结果中时，页面列出新的起止位置，并从新范围的第一份文件继续。没有下一行时落在末行。列表清空时回到搜索框。已移到其他位置的焦点保持原位。

客户端只在相同查询和匹配组下比较 `result_revision`。每次读取重新核对权限。目录用一条查询在同一读快照中生成[结果修订](architecture/09-interface-specs.md#共享资产预览编辑删除与发现增强)、计数和当前页。数据库先按版本创建时间和资产标识降序排列匹配组，用这个顺序计算整组版本标识的摘要，并只收集落在本页的版本标识来读取详情。空页仍返回一份计数和整组修订。[分页回归](../apps/scheduler/src/shared-asset-consistency.integration.test.ts)覆盖创建时间相同的文件、任意偏移、末页和越界空页，分别核对精确结果和建议结果。同一修订内核对顺序和完整性。跨修订时，已浏览过的文件可能已被移除或换版。整组标识留在数据库中，不另存翻页会话，不读取原件。

[万条回归](../apps/web/src/shared-asset-directory.dom.test.tsx)按 2026-12-18 的页面基线验证。每页 50 份，保留相邻三页。到第 9,950 份时，目录不变只请求偏移 9,950。若页首等量替换，再读 9,850、9,900 和 9,950，合计四次。若第二次变化发生在重读途中，立即停止。重新查看前一页或回到开头各读一次。

#### 复跑目录分类评测

运行 `pnpm ci:unit:shared-assets`。测试直接调用[识别入口](../apps/scheduler/src/domains/shared-assets/recognition.ts)和[有效分类计算](../apps/scheduler/src/domains/shared-assets/classification.ts)。[模拟资料](../apps/scheduler/src/domains/shared-assets/classification-quality.fixture.ts)只含合成文本、合成二进制和目录占位。按项目、产品家族及字节摘要隔离校准组与留出组。[评测代码](../apps/scheduler/src/domains/shared-assets/classification-quality.test.ts)校验包含标签和分组的指纹，跨组复用会失败。更改样本需重新记录基线，已看过结果的样本今后只作回归。

- “结构”组标明文件本身可见的特征。“归属”组还包含模拟的产品背景。“边界”组包含反例、未知和相互冲突的特征。总表保留三组。未知维度（`null`）不参与该维计分，明确无适用值（`[]`）计作负例。同一文件可有多个正例。
- 每个类别分别列出建议和确定值。精确率是命中数除以给出该值的次数，召回率是命中数除以正例数。拒判率统计正例中该维度完全没有输出的比例。分母为零时显示“—”。模拟补改率是误报与漏报之和除以该维度有标签的文件数，表示理想对照下需添加或排除该值的比例。真实用户纠错率仍未知。
- 按文件另算完全匹配。每个维度只统计至少有一个正例的文件，只有全部预期值都命中且没有多选才计入匹配。多值文件单列，避免把只命中一个领域算成全部命中。明确无适用值仍参与逐类别误报统计。文件自己声明 Web 和移动端的补充用例只验证更正行为，不计入留出组得分。
- 设置隔离测试库的 `TEST_DATABASE_URL` 后运行 `pnpm ci:integration:shared-assets`。[目录集成回归](../apps/scheduler/src/shared-asset-consistency.integration.test.ts)把同一批留出文件分项目写入，模拟成员添加分类，按指定条件核对计数和版本标识，复查补算是否保留更正。测试不测量任务排序或传输量。

模拟结果仅供找出误报、漏报和回归。独立标注、真实纠错率和按领域质量验收仍然缺失，自动结果只作建议。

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

参见[项目包校验](../apps/scheduler/src/transfer/history.ts)、[定稿校验](../apps/scheduler/src/report-citations.ts)和[决策 0032](architecture/adr/0032-shared-asset-version-references.md)。用独立测试库执行 `pnpm ci:integration:transfer-export`，覆盖两套数据库、独立原件目录、二次导出、失败与取消。[回传到来源实例](../apps/scheduler/src/transfer/history-source.fixture.ts)时，分别复查原消息、任务报告和单项报告的来源版本与 SHA-256。只带引用时不能重新绑定原件。带原件时按新项目中的版本读取，返回的字节应与原摘要相符。未记录引用的旧报告保持未记录。

### 逻辑键不能「既当文件又当目录」（#1144）

共享资产在容器内挂载为普通目录树。若 `a/b.json` 与 `a/b.json/c.csv` 并存，`cp` 先写出文件后，再为子路径执行 `mkdir` 会触发 `EEXIST`；单条路径冲突即可导致整个 Job 在 provision 前失败（现场曾因单条冲突导致 2898 条资产整体挂载失败）。

- **发布期校验**：`createSharedAsset` 在 scope 级 advisory lock / transaction 内执行前缀检查。命名空间与挂载命名空间一致（`platform`、单个 `project` 或单个 `finding`），不同 Finding 下的同名前缀不构成冲突。命中冲突时返回 `shared_asset_path_conflict` 并给出**两个冲突键**：Agent 发布侧转为可重试的 `invalid_payload`（`path` 为 `key`），HTTP 上传返回 `409`。
- **物化侧纵深防御**：`assertSharedAssetManifestPaths` 在 staging 前检查同一挂载根下的清单前缀冲突及保留名 `catalog.json`，命中时抛出 `shared_assets_manifest_conflict`（附两个冲突键），避免原始 `EEXIST` 与随机 staging 路径暴露到 Job 终态。存量冲突数据需人工改名或归档后再重派。

### Agent 工具与存储后端边界

| 工具 | Agent 视角 | 存储后端（fs / S3） |
| --- | --- | --- |
| `list_shared_assets` | 查看冻结目录清单及 `mount_path` / `read_path` / `summary` / `updated_at`；支持按 `scope`、`prefix`、`query`、`labels` 筛选与 `sort`（`key` / `newest`）排序 | 透明：清单来自挂载卷或工作区副本 |
| *（无下载工具）* | 用常规 `Read` / `cat` 读取 `mount_path` 下的文件 | Scheduler 已预先将字节物化进只读卷 |
| `publish_shared_asset` | 提案工作区文件路径与可选 `summary` / `labels` | Scheduler `createSharedAsset` → BlobStore `put` |

Agent 不会获得任何 S3 凭据，也不得直接访问对象存储。平台有意**不提供** `download_shared_asset` 控制工具：预挂载保持「Agent 只提案、Scheduler 拥有字节与外部访问」的安全边界。

### Real 沙箱 helper

- **镜像钉死规则**：local-docker 卷写入器的运行时默认回退镜像为 `docker.io/library/busybox@sha256:fc6dddc4c44b1bfe37f41cae8e67d1693828e8f42a91862816d7953e2c9d3f23`。`DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE` 仅允许覆盖为另一个以小写 64 位 `sha256` digest 结尾的不可变 OCI 引用。
- **部署与拉取策略**：real 模式下，`deploy.sh` 与 `deploy.ps1` 优先拉取同 registry/tag 的官方 `deepsonar-assets-helper`，并将其 RepoDigest 写入该环境变量；官方标签尚未发布时回退到 busybox pin；拉取失败即中止部署。运行时以 `--pull=never` 创建写入器，禁止 Job 触发隐式 registry 拉取。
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
- **Kubernetes 边界**：Kubernetes PVC 清理仍依赖本库中存在对应 Job 记录，不扩展上述 generation 隔离语义。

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

与单文件 `shared_assets` 解耦，新增 `workspace_snapshot_blobs`、`canvas_workspace_snapshots`、`job_workspace_snapshots`（schema 88）及独立 CAS 键前缀 `workspace-snapshots/sha256/<first-2>/<64-hex>`（原生支持 `fs` 与 `s3`）：

- **三类只读快照与角色/来源边界**：开放 `source_baseline`（挂载 `/workspace/.deepsonar/snapshots/source_baseline`）、`build_and_index_cache`（挂载 `/workspace/.deepsonar/snapshots/build_and_index_cache`，支持 `toolchain_digest`/`tool_version` 元数据）与 `analysis_context`（挂载 `/workspace/.deepsonar/snapshots/analysis_context`）。固定四元组 `(project_id, canvas_id, snapshot_version, content_sha256)`，按类别分别施加体积/文件数/版本数配额；Job 创建或 Hub Intent 通过 `workspace_snapshot_ids` / `workspace_snapshot_id` 显式冻结（同类最多 1 个，不自动选最新），不构成 Fact / Artifact / Finding，也不改变 Verify 硬门。独立复核角色（`review` / `verify` / `verify_finding` / `system`）永远禁止挂载 `analysis_context`，且禁止挂载 `agent` 产出的 `build_and_index_cache`（仅允许 `source_baseline` 或 `human`/`system` 预置缓存）。
- **同一权限与撤销边界**：清单（含 `active_ref_count` / `total_ref_count` 与 `kind` 筛选）、详情、归档下载、Job 冻结与 provision 共用 `authorizeCanvasWorkspaceSnapshotAccess`（强制 `project_id` + `canvas_id` 同源）；`active → revoked` 立即阻止新冻结、待 provision 挂载（`workspace_snapshot_revoked`）与正文下载，同时如实声明不收回撤销前已运行 Job 的既有副本。
- **持久化前硬拒**：宿主归档器（[`archive.ts`](../apps/scheduler/src/domains/workspace-snapshots/archive.ts)）拒绝路径穿越、`symlink`/`hardlink`/设备节点/特殊权限位、`.deepsonar/`、`.env*`、常见凭据目录、`.git/config` 内嵌凭据、受管动态 token 以及超文件数/超解压字节/超膨胀比输入，命中即整次失败且零写入。
- **多卷共享 `:ro` 挂载与三层回收（含 CAS BlobStore GC）**：`local-docker` 模式下，[`DockerWorkspaceSnapshotVolumeManager`](../packages/runtime-sandbox/src/workspace-snapshot-volume.ts) 经 `deepsonar-ws-snap-g<gen>` 按类别并行只读挂载至 `/workspace/.deepsonar/snapshots/<kind>`，各 Job 保持独立可写 `/workspace`。卷回收须同时满足「零活跃 Job/Attempt 引用」与「`audit_logs` 分配回执匹配」，无回执或冲突卷按 `#1489` 三分类保护；Reaper 在确认零 `job_workspace_snapshots` 引用、零存活受管卷且过保留宽限期后清理无引用 `archived`/`revoked` 元数据（写 `workspace_snapshot.purge_metadata` 审计）并回收孤儿 `workspace_snapshot_blobs` 与底层 BlobStore 对象（`reapInactiveWorkspaceSnapshotsAndBlobs`）。Kubernetes 模式对工作区快照 fail closed（`workspace_snapshot_runtime_unsupported`）。
- **合成基准与验证边界**：[`agent-harness/workspace-snapshot-benchmark.mjs`](../agent-harness/workspace-snapshot-benchmark.mjs) 输出 `deepsonar.workspace-snapshot-benchmark/v1` 清单（`verification_boundary=synthetic_isolated`、`recall_effect=unknown`）；任务运行页提供「工作区快照」子视图查看版本/引用并执行归档或带边界确认的撤销；工程验收走 `pnpm ci:unit:shared-assets`、`pnpm ci:integration:shared-assets`、`pnpm ci:unit:runtime-sandbox`。

# 项目 Finding 特征与关系研究（#770 C）

> 状态：**C and D lexical/persistent candidates and the agreed #819 identity/relation/schema67 quality engineering slice are merged via #831 and accepted at fdb55a01 in Actions; #819 is closed only within that scope. Independent quality, current certificates/promotion and public strong suggestions remain deferred and not delivered.**
> 收口（2026-10-31）：**#770 按已交付切片关闭**，强关系（同问题 / 同根因不同实例）由 [#819](https://github.com/SummerSec/DeepSonar/issues/819) 独立实现。生产执行按 AGENTS.md「验收边界」豁免，但不覆盖本文「强关系验收最小外部输入」与各未验证项。
> 同步日期：2026-12-31
> **v0.6.3 本轮范围（2026-11-01）**：独立质量验证、人工标注与家族/资产分离调参/留出，以及后续质量门、Host 外部证据认证/当前证书、CAS 晋升和公开强关系建议均暂缓，不阻塞本轮 PR 合并、工程 issue 收口或发布。已实现工程及现有测试/权限/CAS/发布抑制边界保留；只认最终 SHA 的现有 GitHub Actions 适用检查实际全绿，全部测试/构建/typecheck 仅在 Actions 执行。质量仍 `unknown` / `not_evaluated`、强关系 `published=false`；历史质量前置要求不表示本轮追加卡点。完整口径见[本轮评估范围](<PROJECT_FINDING_EVALUATION.md>)。

此处依赖 #770 A 的独立 Job 来源身份，独立于 B 的项目查询增强。原 Finding、Artifact、Verify、人工处置和任务内 Research 都不由本投影改写。没有项目 Canvas、项目 Hub、模型调用、Job 跨任务接口或自动处置。

## 真实字段来源与质量门

| 特征 | 已核对来源 | v1 处理 |
| --- | --- | --- |
| Finding / Job / Canvas / Artifact 与修订 | `findings`、同项目 `jobs`/`canvases`、同 Job Artifact `revision` | 可追溯来源身份；不是问题身份 |
| profile / category / location | `FindingPayload` 与 Finding 投影 | 原始声明，保留 provenance，不升级成证据支持 |
| title / summary / location 文本 | Finding 字段 | Unicode NFKC 小写及词法线索；保留中文、路由和参数差异，不生成权威路由模板 |
| Evidence | `artifact_evidence` 的 ID、顺序、元信息及内容摘要 | 参与来源失效检测；不复制正文、URI 或证据引用到公开计算状态，不视为根因证明 |
| 资产 / 服务 / 环境 / 租户 / 权限边界 / 目标版本 / 参数 / 根因 | `project_finding_identity_sources` + 不可变 revisions，mapping 仅保存 source ID/field/CAS | 只有平台管理员准入的 typed manifest 摘要可进入强关系；FindingPayload、标题、task target、caller text 和普通 evidence 不得升级为 authority |

核查入口：`packages/shared-types/src/index.ts` 的 `FindingPayload`、`database/schema.sql` 的 Artifact/Evidence、`domains/role-runtime-snapshot/application.ts`、`core.ts` 与 `task-intent.integration.test.ts`。任务 `target` 是自由内容且执行中可编辑；冻结运行时配置描述 Provider、镜像和能力，不证明被测目标的历史 commit/部署环境。共享文件 ID、当前仓库 HEAD、文本标题都不能代替目标身份。

2026-10-30 复核 main `0841f827`：#767 新增冻结 `task_contract`，其中 targets 与 identity（tenant/role/resource）仍是用户声明；`task-contract-preflight.ts` 明确尚无可信应用身份探针。此切片不改任务契约，也不将这些声明提升为关联的权威身份。

以上为源码可获得性审查，不是用户历史数据抽样。合成夹具的权威身份覆盖率为 0，仅证明未知处理行为。未取得脱敏人工标注集、按问题家族/资产隔离的调参/留出集或预先确定的质量阈值，因此**不报告 recall@K、precision/recall、真实字段覆盖率或节省模型成本**。

## 持久投影与恢复

`project_finding_feature_scan` 保留项目注册扫描游标，每次最多 25 个项目；`project_finding_feature_work` 按项目持久保存 generation、活动代、Finding UUID 游标、状态、重试与到期时间；`project_finding_features` 保存输入摘要、提取器版本、provenance 和可重建特征。扫描使用 `(project_id,id)` 索引 seek，每批最多 20 条；Evidence 最多读取 129 条元数据，超过 128 条时明确失败，不默默发布截断来源。单 SQL 超时 3 秒，失败在 savepoint 外记账，最多 3 次、间隔 30 秒，之后停在 failed。

Scheduler 现有维护 gate 注册/停止 worker；事务持有维护行共享锁并校验 runtime 身份。没有进程内通知依赖或外部效果。批次与检查点原子提交，进程中断回滚后从持久游标重试；running 是事务内状态，对外通常看到 pending，不能推断模型正在工作。

相同输入摘要不重复写特征、不刷新 processed_at。完整扫描成功后原子切换活动 generation。特征、候选与强关系仅在有效来源数量偏离活动代检查点数时提前唤醒已完成的项目，另保留定期刷新以覆盖数量不变的内容变化。内部 `requestFeatureRebuild` 创建新代、清零失败预算，不暴露新的用户写 API；运维命令 `pnpm finding-features:rebuild -- --project-id <UUID>` 必须提供显式 DATABASE_URL，并复查维护身份、schema 和项目。

[来源筛选](../apps/scheduler/src/domains/project-finding-research/source-sql.ts)同时用于计数和加载。三条队列只接受同项目的 Job 和 Canvas。特征与词法候选还要求非空 Artifact 引用匹配项目、Job 和 Canvas。强关系只将 Artifact ID 计入 Finding 指纹，不读取 Artifact；身份缺失或历史截断仍记来源检查点。

规则版本变更也创建新代，回滚版本不直接复活旧代。旧提取器的 failed 工作由每次最多 25 项目的持久注册扫描恢复，不在执行队列选择条件中加入跨版本 OR；执行队列只读非 failed 的到期工作，以匹配既有部分索引。

当前版本 failed 工作不会被该扫描重置为无限重试；大量项目下版本恢复可能需要走完一轮注册游标。

来源读前后计算摘要，保存前重查；读取时再次核对当前 Finding、Artifact、Evidence 和提取器版本。源变更/Artifact Evidence 元数据删除立即呈 stale；Finding 删除级联移除投影。旧 worker 与重建通过项目 work 行锁串行化，不能覆盖新 generation。旧代投影保留作派生历史，当前读只认活动代且必须匹配当前来源；运维可加 `--prune-inactive` 显式清理非活动、非构建代，每次最多 500 行，由类型要求调用方提供事务，持续持有 work 行锁直到删除完成，防并发切换。没有自动无限保留承诺；达到 500 行时可再次执行清理。

`GET /findings/:id` 增加 `project_research_features` 元数据：pending/succeeded/failed/stale、重建中、提取器版本、处理时间、有限错误代码、声明字段覆盖、权威身份不足与 `quality_gate_not_evaluated`。沿用当前 `findings:read` 和项目范围，撤权由每次请求的现有鉴权立即拒绝；不返回证据正文或跨任务标题/计数。这只证明 Finding 与 Artifact Evidence 元数据的新鲜度；任意 evidence_refs 指向的冷文件字节、共享资产撤权或外部 URI 有效性尚未接入权威解析。它们不能作为当前关联证据，D 上线仍需单独完成该有效性边界。普通 Job 的 Control/graph scope 未改变。异步特征状态尚未添加 Web 面板；下述词法检索为独立的当前来源读取。

## D 的可验证范围与停止条件

`model.ts` 的候选排序限制最多扫描 1000 个**调用方已提供的候选**、返回 K≤50，并显式报告截断。这是离线词法排序函数，不是 PostgreSQL 召回实现，不能据此声称数据库候选扫描或召回率已验证。不兼容的提取器或规范化版本不参与排序，返回版本排除计数；词法逐对比较不把旧版特征解释为冲突或相似。词法策略仍只产生相似/冲突/信息不足；强关系由 `identity.ts` 的摘要身份比较单独判定。

D 的弱候选账本与 #819 的强关系派生账本已接线；强关系建议仍受质量门关闭。强关系质量门继续需要权威来源修订证据、独立标注样本、按问题家族与资产隔离的调参/留出集，以及查看留出结果前冻结的阈值；不把“未自动合并”作为质量指标。

## #819 强关系工程切片

`identity.ts` 只接受平台映射产生的 `sha256:` 摘要。六个强字段 `asset`、`tenant`、`environment`、`version`、`parameter`、`root_cause` 全部有效且相等时才是 `same_problem`；根因摘要及 authority version 相同、任一实例字段不同则是 `same_root_cause_different_instance`。根因 authority version 冲突、字段冲突、来源过期/撤销、缺失或跨项目输入均 fail closed。上下文字段 `service` 与 `permission_boundary` 若双方都已知且冲突，则拒绝关系。比较是逐对的，不生成传递分组。

`relation-store.ts` 使用平台授权写入的身份映射、不可变 source revision、显式 revoke/remap 和 freshness。相同 source revision 的内容变化拒绝；新 revision 必须走显式 remap，旧映射先撤销。`project_finding_relation_work`、`project_finding_relation_sources` 与 `project_finding_relations` 保存可重启 generation、检查点、两端来源指纹、身份指纹和规则版本。读端每次重读当前 Finding/身份快照并校验所有指纹，因此来源编辑、mapping remap/revocation/expiry、删除或规则漂移都会隐藏旧关系；历史派生行不会成为新的事实。

### 共用原始 SQL 选择器（2026-11-01）

[relation-computation.ts](../apps/scheduler/src/domains/project-finding-research/relation-computation.ts) 调用 [strong-candidate-selector.ts](../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.ts)，共用原部署 SQL，不新增检索算法。主体根因必须当前有效且有摘要；只选同项目、当前且未撤销的 mapping/source 及新鲜 revision 中匹配的根因摘要，DISTINCT 后按更大 Finding UUID 升序取得有界机会。详细连接条件、命名上限和内部哨兵 trace 见[数据架构](architecture/08-data-architecture.md#强关系计算与投影)。

原始选择不加词法/top25、标签、split、同 Job 或历史时间过滤；freshness 保持调用方事务的 SQL `now()`。有界选择中的无向规范对仅按 lower UUID → higher UUID 方向计一次，不采用离线词法窗口的双向分母；未进窗口不等于明确不同；离线标注器拒绝同 Job 对只是本地输入限制。Current [quality worker](<../apps/scheduler/src/domains/project-finding-research/quality-worker.ts>) already reuses deployed SQL and identity comparison in bounded RR observations. Truncation and unknown labels cannot be represented as complete quality conclusions.

For the current quality worker, admitted holdout subjects define evaluation work, not selector filtering: raw SQL can return peers outside that dataset, which stay in observation/unknown-label accounting. Every canonical admitted pair enters the denominator once; unselected positives remain misses, while unknown/insufficient labels cannot be guessed as negatives.

Selection is not a strong-relation judgement. The current [quality-worker.ts](<../apps/scheduler/src/domains/project-finding-research/quality-worker.ts>) reuses deployed selection and identity comparison, appends bounded immutable observations, and recomputes reports against actual current sources; [quality-state-store.ts](<../apps/scheduler/src/domains/project-finding-research/quality-state-store.ts>) adds exact-bigint CAS, exposure and durable receipt order.

 Protocol registration/freeze, protected report/review/revoke routes and structural account-conflict checks are implemented, but independent host verification, current certificates/CAS promotion and guarded publication are still missing.

 Genuine independent labels, family/asset-disjoint tuning/holdout and pre-access adopted thresholds remain unverified.

`quality_gate_status=not_evaluated`, `published=false` and empty public relation items are unchanged; [quality engineering and remaining inputs](<PROJECT_FINDING_EVALUATION.md>) are separate from the historical offline simulator.

### 管理 API 与读取边界

HTTP registrar 已在根 `registerRoutes` 的认证与项目 ownership hook 之后接线；`auth.ts`、路由清单和 OpenAPI 同步登记以下八条管理面契约。请求体使用同一组 strict Zod schema，OpenAPI 请求和响应由该模块的 JSON Schema 转换生成。身份 mapping 写入不能自行提供 identity digest、source metadata、principal 或 provenance；已认证 `req.actor` 才是写入身份。

| 路由 | scope / 结果 |
| --- | --- |
| `GET /findings/:id/relations` | `findings:read`；当前派生状态与受绑定游标 |
| `GET /canvases/:id/finding-relations` | `findings:read`；单快照有界投影 |
| `POST /findings/:id/identity-sources` | `admin`；201，注册操作员来源证明 |
| `POST /findings/:id/identity-sources/:sourceId/revisions` | `admin`；201，来源 revision CAS |
| `POST /findings/:id/identity-sources/:sourceId/revoke` | `admin`；200，来源撤销 CAS |
| `POST /findings/:id/identity-mappings` | `admin`；201，首次 mapping，expected version 必须为 null |
| `POST /findings/:id/identity-mappings/remap` | `admin`；201，mapping CAS 与显式理由 |
| `POST /findings/:id/identity-mappings/revoke` | `admin`；200，mapping 撤销 CAS |

每条路由均受资源所属项目约束，项目级 admin 不能操作别的项目。Job capability token 即使对 Control API 有效，也不能写这些管理路由。读响应明确返回 `authority_basis=platform_admin_attestation`、`independent_external_verification=false`；`identity_status=authoritative` 只表示所需摘要已由管理员证明准入且当前有效，不证明外部 inventory 真实性。当前 `published=false`、`quality_gate_status=not_evaluated`，公共 `items` 始终为空；`includeSuppressed` 仅供内部测试，不能作为公开查询参数。两条读端均拒绝未知查询字段并返回 `Cache-Control: no-store`。

无效路径 UUID 和 source ID 在进入领域 SQL 前拒绝；读取器也在开启事务前验证 cursor 内的 UUID，不再接受任意 36 字符的十六进制/连字符组合。HTTP 返回稳定 `INVALID_ID`、`INVALID_IDENTITY_SOURCE`、`INVALID_IDENTITY_MAPPING` 或 `INVALID_CURSOR`；游标 scope/快照变化返回 409 `CURSOR_SCOPE_MISMATCH` / `CURSOR_GAP`。此处不改 Verify、disposition、Report 或 FindingPayload 的自由文本语义，也不新增 timer 或执行通道；派生仍在已有 worker 维护 gate 内执行。

## 验证入口

- `pnpm ci:unit:finding-research`：合成行为夹具，覆盖中文、未知、冲突、版本、传递性反例、预算及新增 `identity.test.ts`、`relation-store.test.ts`、`relation-api.test.ts` 的判定、strict 输入、权限、UUID/cursor 在 SQL 前拒绝和 OpenAPI/scope 一致性；新增 [strong-candidate-selector.test.ts](../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.test.ts) 的 SQL/参数、不查询、边界和错误传播回归；不是实际 SQL 执行或人工标注数据。
- `pnpm ci:integration:finding-research`：显式 `TEST_DATABASE_URL`，覆盖持久检查点/并发、维护停止、重建切换、重试预算、来源与 Evidence 失效、权限与撤权；已包含 `relation.integration.test.ts` 的完整关系 SQL 场景，以及 `relation-http.integration.test.ts` 的根路由、真实 HTTP listener、数据库 API Token 和有效 Job capability token 场景。

  新增 [strong-candidate-selector.integration.test.ts](../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.integration.test.ts) 的原始语料/去重/失效/规范对与哨兵合成夹具。

  每个 suite 创建并删除自己的数据库，不打开业务目标库；历史本地结果中，新夹具因未设置 `TEST_DATABASE_URL` 而跳过，不是 SQL 通过。
- 以上两个脚本（2026-11-01 已核对根脚本的新选择器测试接线）已由 [CI workflow](../.github/workflows/ci.yml) 的 Finding research unit / PostgreSQL integration 步骤调用；`pnpm ci:unit:finding-offline-evaluation` 保持原评估入口。历史接线和本地结果不等于 Actions 验收；#831 合入工程的实际 Actions 结果见下方及评估专题，不能代替后续修复 SHA。

- Current quality engineering has separate `pnpm ci:unit:finding-quality` / `pnpm ci:integration:finding-quality` entrypoints, including source-capture/entrypoint, schema, receipts/state, worker and HTTP behavior.

   Genuine SQL requires TEST_DATABASE_URL. The agreed schema67 engineering slice passed at fdb55a01 in Actions, including real SQL/HTTP/worker suites; see [engineering acceptance](<PROJECT_FINDING_EVALUATION.md#819-sql-quality-engineering-2026-11-01-merged-engineering-slice>).

  Historical local skips and schema66 passes are not that evidence. No independent quality pass is asserted here.
- `pnpm ci:probe:project-finding-queue`：显式 `TEST_DATABASE_URL`，在独立库测 1k/10k/100k 项目的混合失败队列，比较旧/新执行选择与 25 项目注册扫描；不测候选关联质量。
- `pnpm ci:probe:project-finding-features`：显式 `TEST_DATABASE_URL`，自行创建/删除隔离库，对 1k/10k/100k 合成 Finding 的 20 条批次采样并输出 EXPLAIN、索引大小、运行环境。该探针不测真实关系质量或线上 SLA。
- schema64 遵守基线 + rebuild。[真实 v63 回归](../apps/scheduler/src/schema-rebuild-feature-fixture.ts) 从固定提交 `0841f8272ab1c9c64fdfeddba7aff53f2d5c856d` 读取完整 schema63，要求完整 Git 历史（CI fetch-depth: 0），不回退到当前 schema。升级前断言三张 feature 表及相关索引不存在；真实备份恢复和重建保留原 Finding UUID、来源摘要、Verify/disposition、节点/证据/事件；升级后验证扫描种子与派生删除后重建。它与 A 的 v62 Finding 形状夹具分别验证，不能互相替代。


## 本次合成规模探针（2026-10-29）

PostgreSQL 16 Alpine、本地容器、Node 24.19.0/x64；环境报告 Intel Xeon Platinum 8573C、5 个逻辑 CPU。1k/10k/100k 三个独立项目顺序写入同一临时库，三分之一 summary 缺失，无权威目标身份、无 Evidence。每规模 10 个 20 行批次，p50/p95 为 nearest-rank（n=10 的 p95 即最大值），包含提取/读写、不含两秒轮询等待；缓存与本机资源结果不能外推线上 SLA。源码 seek EXPLAIN 位于该项目接近末尾的游标。

| 项目 Finding 数 | 批次 p50 / p95 ms | seek 实际返回/过滤行 | 累计 scan 索引 bytes |
| --- | --- | --- | --- |
| 1,000 | 35.60 / 67.75 | 20 / 0 | 81,920 |
| 10,000 | 22.83 / 30.31 | 20 / 0 | 745,472 |
| 100,000 | 22.80 / 30.91 | 20 / 0 | 6,979,584 |

三个计划均为 findings_project_scan_idx 的 Index Only Scan。索引大小是累积库中所有规模的总值，不是单项目值。实际 worker 每两秒最多处理一个 20 行批次，单个 100k 项目完成一遍至少约 2.8 小时，另有查询/重试/多项目竞争；这不是候选召回或线上吞吐验收。原始探针样本可通过 `pnpm ci:probe:project-finding-features` 复现（历史 JSON 已从仓库清理）。


## 多项目工作队列探针（2026-10-30）

PostgreSQL16.15、本地容器、Node24.19.0/x64、Xeon8573C/5逻辑CPU。累计构造1k/10k/100k项目，1% pending、94%当前版本failed、5%旧版本failed，失败行比pending更早到期。每规模各一次 EXPLAIN ANALYZE BUFFERS，未禁用顺序扫描；这是计划反例与修复验证，不是p50/p95或线上吞吐承诺。

| 项目数 | 旧查询顺序扫描返回/过滤 | 新查询索引返回/过滤 | 旧/新执行ms | 新查询总 shared hit blocks |
| --- | --- | --- | --- | --- |
| 1,000 | 60 / 940 | 1 / 0 | 0.206 / 0.055 | 3 |
| 10,000 | 600 / 9,400 | 1 / 0 | 1.851 / 0.061 | 13 |
| 100,000 | 6,000 / 94,000 | 1 / 0 | 17.418 / 0.072 | 104 |

旧查询均 Seq Scan + Sort；新查询均使用 project_finding_feature_work_due，无 Sort。索引访问仍有MVCC/缓冲页成本，不能由返回1行声称物理扫描绝对恒定；锁争用和长期表膨胀尚未压测，生产选择保留3秒单SQL超时。队列索引大小分别16,384/16,384/65,536 bytes。

每次真实注册扫描返回25，窗口外恢复0，保留当前版本工作状态和重试预算，持久游标正确；窗口内分别恢复1/1/2个旧版本failed。late注册查询在1k规模使用projects_pkey Bitmap扫描49行后排序返回25，在10k/100k使用Index Only Scan返回25，不能把返回预算误写成所有计划只访问25行。原始分布与计划可通过 `pnpm ci:probe:project-finding-queue` 复现（历史 JSON 已从仓库清理）。

## 当前声明文本检索（#770 D 检索首片）

Finding 详情可主动请求 `GET /findings/:id/lexical-search`，在原详情中显示跨 Job 文本候选、匹配字段和来源 Finding/任务链接。只对真实声明文本计算词法相似，不确认资产、版本、环境、根因或证据有效性。不会保存关系边、生成组、传播 Verify/disposition 或自动触发任何 Job；现有异步特征 work 不承担这条同步检索。它不是 pg_trgm 全项目 top-K，也不是质量门已通过的关系建议。

查询先以 `(project_id,id)` seek 取得128条 Finding ID和1条lookahead，以 MATERIALIZED 窗口固定范围；再以 `LATERAL LIMIT 1 OFFSET 0` 按主键取得声明字段并核对同项目 Job/Canvas 来源链，避免普通 JOIN 展平为全表扫描、排除主体和同 Job、按 Unicode 词法线索返回最多25项。不会先排除无效/同 Job 再无限扫描补齐；全窗口无候选也能继续游标。每次仅排名本窗口，`rank_truncated` 明确窗口内25项截断，`next_cursor` 只前进来源窗口，未召回不等于明确不同。窗口内被截断的低排名项不是下一窗口；完整定位仍使用 B 的项目文本查询。128/25是工程预算，不是由人工标签选出的质量最优参数。

请求使用只读 repeatable-read 事务，每条SQL超时3秒；超时返回503 `SEARCH_BUDGET_EXCEEDED`，不返回部分候选。该超时不是整请求SLA；返回当前快照时刻和版本。只读取受限长度的 Finding title/location/summary/profile/category 等声明字段，全文、Evidence、raw_json和共享资产不进入候选响应。`lexical_digest` 是本次声明文本输入摘要，不等于 C 包含 Artifact/Evidence 的完整源摘要或证据完整性证明。cursor绑定项目、主体、主体摘要与规则版本；主体改变后返回409 `CURSOR_GAP`，客户端清除结果并提示从首窗口重查。候选自身改变会在下一请求按当前声明计算；这里没有持久关系新鲜度承诺。

| 读取内容 | 现有授权与限制 |
| --- | --- |
| 主体/候选声明、数量、匹配字段、UUID | 每次经过管理 Actor 的 `findings:read` 与项目限制；同项目完整来源链才参与排名，无新增任务级 ACL 假设 |
| 来源 Finding 跳转 | 原 Finding详情路由再次鉴权，不继承本次结果的授权快照 |
| 原任务链接 | 只含现有源ID；目标任务路由仍需原有 `tasks:read`，链接不授予读取权限 |
| Evidence / 共享资产 | 不读取、不复制，也不以摘要或匹配理由暴露；原入口分别复查其原有scope与授权 |
| 普通 Job | 不提供 Control operation，不扩展当前 Job/Canvas graph scope；Job capability不成为管理token |

Web只在主动检索后展示窗口；切主体、刷新、翻窗口和失败会清除旧结果，迟到请求不覆盖新主体。401/403不保留旧标题；409要求重新检索。来源跳转沿用现有URL中的finding选择，页面刷新会重新授权读取，不恢复缓存敏感结果。

强关系验收最小外部输入仍是：可证明的历史资产/租户/环境/版本映射与来源修订；脱敏、独立人工标注且按问题家族/资产分离的调参/留出样本；在查看留出结果前约定的质量阈值。已独立实现有界查询工程、读取状态、可重建候选账本及失效测试；不能用程序生成标签冒充独立真值。


## 词法检索规模探针（2026-10-30）

命令 `pnpm ci:probe:project-finding-lexical` 需要显式 `TEST_DATABASE_URL`，自动创建/删除独立临时库。PostgreSQL16.15、本地容器、Node24.19.0/x64、Xeon8573C/5逻辑CPU；1k/10k/100k来源项目累计写入同库，每条候选使用独立 Job/Canvas，另20%属于主体Job。中文/英文固定声明文本、无权威身份，没有人工标签。首窗口预热一次，每个首/末尾窗口各20次完整函数调用；p50/p95为nearest-rank第10/19项，包含事务、来源摘要和128窗口词法排名，但不含HTTP鉴权与传输。非冷缓存、非并发或线上SLA。

| 项目来源数 | 首窗口p50/p95 ms | 末尾窗口p50/p95 ms | 累计seek索引bytes |
| --- | --- | --- | --- |
| 1,000 | 9.138 / 13.115 | 8.157 / 8.641 | 90,112 |
| 10,000 | 7.814 / 9.843 | 7.838 / 10.375 | 925,696 |
| 100,000 | 10.151 / 17.153 | 10.383 / 14.482 | 9,216,000 |

六个完整查询计划均使用 `findings_project_scan_idx` Index Only Scan 返回129，声明读取主键查询129次，Job/Canvas在Memoize后95–111次索引查询，无Seq Scan，输出排序仅129行。总shared hit blocks依次1057/1039/1021/1033/1281/1370，read均0；不是只看CTE的LIMIT。早期普通JOIN和宽行CTE在1k下出现Seq Scan，最终采用ID窗口及禁止展平的有界主键查询。实际物理页数仍受MVCC、缓存、锁与分布影响，不能由行预算声称恒定资源。

Node整段探针（含建库/数据填充）的maxRSS为153,532KiB，用户/系统CPU约1.320/0.144秒；这是客户端资源，不是PostgreSQL峰值，数据库资源/冷缓存/并发压力尚未测量。完整样本可通过 `pnpm ci:probe:project-finding-lexical` 复现（历史 JSON 已从仓库清理）。此同步检索不新增后台积压；C worker既有吞吐限制仍适用。没有候选recall@K或关系precision/recall结论。


## 持久词法候选与代际失效（#770 D 后续切片）

schema65 新增 candidate_scan/work/sources/edges 四张派生表。注册扫描每次最多25项目，项目 work 行锁串行化 worker、重建和清理；每批最多5个来源，每个来源只排名项目最前128条来源窗口，最多选择25个跨 Job 候选。它没有权威分区，UUID 前窗口偏置明确存在，不是全项目 top-K；每批来源扫描检查点原子提交，完整项目扫描完成才切换活动代。双端 UUID canonical 排序及项目/代/双端主键消除反向重复，双端完整来源摘要、声明摘要和规则版本保留计算依据。只持久化 `similar` / `insufficient_information`，不输出同问题、同根因、传递分组或自动处置。

候选使用现有 Finding 与同项目 Job/Canvas 链、Artifact/Evidence 元数据来源协议。保存前对端点加共享锁并重查摘要；旧 worker 不能越过 work 行锁覆盖新代。每条 SQL 超时3秒，失败最多3次、间隔30秒；相同规则的失败预算不会自动重置。维护 gate 停止时批次回滚；版本更新由有界项目注册扫描恢复。Evidence 元数据超过128条明确失败，不能将截断来源当作完整来源。完整声明及内部输入摘要仍读取原文，行数限制和传输裁剪不是严格字节资源上限，也不是整批执行时限。

`GET /findings/:id/candidates` 及详情中的“已计算候选”沿用 `findings:read` 与项目授权。只读一致快照中重新核对双端当前来源、规则和来源链；来源或 Evidence 元数据变化立即隐藏旧候选，删除 Finding 级联删除派生记录。读端以双向端点索引各取26条，再合并最多26条；最多检查25条边，不因失效记录补扫。游标绑定主体完整输入、活动代、规则，变化返回409；读端只公开声明摘要，不公开内部 Evidence 摘要或证据引用。翻页可能得到空窗口但仍有下一页。主体自身计算状态和对端发现的有效边分别表达，stale 不代表所有 incoming 候选无效；成功零项与未计算、失败明确区分。Web 每次失败、撤权或切主体清空旧结果，来源跳转重新走原接口授权。

来源进度的128/25只描述主体自己的候选窗口；反向端点也可能发现该主体，故可见关系总量可以超过25。未召回不等于明确不同。冷文件字节、共享资产与外部 URI 的权威有效性未接入，此账本只使用声明文本作为匹配理由，不升级为证据支持。

[后台 worker](../apps/scheduler/src/domains/project-finding-research/worker.ts) 独立轮转项目，按主键范围查找非活动、非构建代。候选和强关系各按项目分事务回收旧边与来源检查点，每批各最多 500 行（2026-12-31 核对）。探测和删除都在独立短事务中限制语句耗时与锁等待，复核维护状态及运行身份后才访问派生表。删除前在 work 行锁下重新确认活动代与构建代。单批失败留待下轮，不回滚发布、不消耗重建重试次数。重启后从头轮转，已有积压也能回收。新代扫描期间继续返回旧活动代中仍有效的边。

运维 `pnpm finding-candidates:rebuild -- --project-id <UUID>` 要求显式 DATABASE_URL、当前 schema 与维护身份。`--prune-inactive` 可单独执行一批候选回收。后台有待算来源时连续处理，空闲才退避，不承诺低延迟全项目重算。

验证入口：`pnpm ci:integration:finding-research` 包含真实 PostgreSQL 混合来源多轮收敛、旧代自动回收、活动代与构建代保护、并发锁竞争、停止/回滚、三次重试、来源与证据失效、游标、撤权、CLI 与处置不变；`pnpm ci:unit:finding-candidates-web` 使用真实 React/DOM 验证状态、分页、失败清空和迟到请求。[真实 v64→65 夹具](../apps/scheduler/src/schema-rebuild-candidate-fixture.ts) 从固定提交 `6a8ab4ad777df0c727b82b34834f43c99fbd7843` 获取没有候选表的完整旧 baseline，执行备份/严格恢复与重建，保留来源和 C 特征，再删除派生候选验证新代可重建。它不替代已有真实 v63 和 A 的 v62 回归。

## 持久候选工程探针（2026-10-30）

`pnpm ci:probe:project-finding-candidates` 使用隔离 PostgreSQL16.15、Node24.19.0/x64、本地合成数据。每个1k/10k/100k项目只预热一次并采样20个真实5来源提交批次，实际每规模105来源/2000条边；没有跑完100k项目全扫描。批次p50/p95 ms分别375.368/444.037、339.752/533.538、385.415/430.169；实测13.397/13.263/13.099来源每秒不包含2秒 tick 等待或HTTP，不能当作线上持续吞吐。36来源项目实际完整计算后读取20次，p50/p95为22.051/26.556ms。

来源首/末尾查询使用 Index Only Scan 返回5条；双端均有真实边的中间端点分页计划使用两个索引 Merge Append 返回26条，无全表扫描或排序，下一页也返回26条。完整 SQL 计划与统计可通过 `pnpm ci:probe:project-finding-candidates` 复现（历史 JSON 已从仓库清理）。这里只验证工程行为，没有独立人工标签，不报告召回率或强关系质量；权威历史身份映射、独立标注/留出集及预先约定阈值仍是完整强关系验收缺口。


## 非模型验收工具

标注导入、留出隔离、离线报告口径与待审阅阈值建议见[离线评估专题](PROJECT_FINDING_EVALUATION.md)。工具与合成夹具不代替独立人工标签，不宣称质量门通过。
## #819 source registry and bounded read correction (2026-10-31)

The authoritative source boundary is now the platform-admin-admitted, typed identity-manifest registry in `project_finding_identity_sources` and its immutable `project_finding_identity_source_revisions` history.

 A registry row is an explicit operator/platform attestation. It does not independently authenticate or prove the truth of an external inventory, deployment, evidence store, or root-cause system.

The API returns this limitation as `authority_basis=platform_admin_attestation` and `independent_external_verification=false`.

Source registration, revision, and revocation are CAS operations. The server computes `content_sha256` from canonical source metadata and strict known-field `sha256:` digests.

 Mapping writes accept only `{source_id, field, expected_mapping_version}`; source kind, reference, revision, freshness, content digest, and identity digest are resolved from the admitted current source.

 Mapping history contains no arbitrary provenance JSON and no secret-string heuristic. A source revision change, revocation, or expiry invalidates mappings and derived relations on read without a manual remap.

Current snapshots cap mapping history at 64 rows per field and report `IDENTITY_MAPPING_HISTORY_LIMIT` as blocked when exceeded.

关系计算涉及以下模块：

- [identity-source-store.ts](<../apps/scheduler/src/domains/project-finding-research/identity-source-store.ts>)；
- [identity-mapping-store.ts](<../apps/scheduler/src/domains/project-finding-research/identity-mapping-store.ts>)；
- [relation-computation.ts](<../apps/scheduler/src/domains/project-finding-research/relation-computation.ts>)；
- [共享原始 SQL 选择器](<../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.ts>) 和 [relation-read.ts](<../apps/scheduler/src/domains/project-finding-research/relation-read.ts>)。

[relation-store.ts](<../apps/scheduler/src/domains/project-finding-research/relation-store.ts>) 是对外导出入口。

 Canvas reads use one RR snapshot with bounded finding/relation/query/response budgets and current-source fingerprint checks.

 The historical relation slice introduced schema66; the agreed schema67 quality engineering slice merged via #831 and passed at fdb55a01 in Actions.

Neither slice propagates Verify/disposition or creates a second Finding fact source.

Strong relation derivation is not public delivery. Current schema67 SQL permits only structurally bound certificate/pass publication tuples; runtime public schemas/read still suppress strong relations with published=false/not_evaluated.

 Protocol/freeze/exposure/admission, actual-SQL observations/recomputed reports and structural review/revoke are implemented engineering.

 Trusted external-fact verification, actual current certificates/CAS promotion and guarded publication remain missing; independent labels/aliases/provenance, verified disjoint tuning/holdout and pre-access adopted thresholds remain unverified.

 Supplying declarations or labels alone cannot enable publication. The historical offline identity/lexical simulation remains distinct from the current real-SQL engineering report; neither is independent human quality.

 The agreed engineering slice passed at fdb55a01 in Actions and #819 closed within this scope; see [engineering acceptance and deferred quality](<PROJECT_FINDING_EVALUATION.md#819-sql-quality-engineering-2026-11-01-merged-engineering-slice>).

Subsequent #838 repair checks and final-main acceptance are separate, not covered by that historical green SHA.

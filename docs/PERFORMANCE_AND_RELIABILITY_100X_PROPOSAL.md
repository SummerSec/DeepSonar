# DeepSonar 三大 100× 性能与可靠性架构优化提案

> 状态：**部分落地（`v0.9.0` 已合入首轮 6 项工程 PR，`v0.9.1` 续落 4 项目标 C 扫雷与门禁清库 PR，`v0.10.1` 续落控制面加速、预热池默认启用、镜像工具清单入库、共享资产绑定收敛与托管确定性复现原语/实证门禁，原 `v0.10.0` 标签未发布；在线 PoC 沙箱重放调度接线及生产/模型验证待续）**。本提案已在 `v0.9.0` 落地 Phase 0 止血及核心 Phase 1/2 工程切片（PR `#1791` 目标 B 首批、`#1795` 目标 A 数据面与 Schema 101、`#1794` 目标 C 结构守卫、`#1793` `Closes #1790` 跨任务复用、`#1796` 目标 A 控制面、`#1797` 目标 B Phase 2 原语与镜像分层），在 `v0.9.1` 续落目标 C 质量防线清库（PR `#1803` `#1800` 热修与双层全仓 SQL 门禁、`#1802` 高风险 SQL 路径真 PG 覆盖与 `db-types`/`json-record` 收敛、`#1804` 生产空 `catch` 清理/AST 守卫与前端零 `.json() as` 响应校验及异步竞态防护、`#1801` `ci-test-hook` 豁免清单清零），并在 `v0.10.1`（替代未发布标签 `v0.10.0`）续落 PR `#1819`（`deepsonar-ctl`、Hub 自动续接加固、`goal_dispatcher` 同错熔断、Pi 单命令截止保护与默认开启预热沙箱池）、`#1815` / `#1834`（官方镜像 `versions[].tools` 入库、零进程本地探测、`deepsonar-kali-minimal` 真实 `dpkg` 版本对齐与未变摘要校验加固）、`#1817`（消减 `job_shared_asset_versions` 写放大与快照删除保护）及 `#1818`（域无关确定性复现契约/预言机/`evaluateConfirmGate` `platform_verifier` 快车道宿主原语与 `emit_finding` 实证影响门禁；在线 OpenSandbox 自动重放调度尚未接线）；现行实现与权威边界见 [DESIGN.md](../DESIGN.md) 与 [架构总索引](architecture/README.md)。
> 同步日期：2026-12-25
>
> **核对基线**：初版代码与本地微基准核对于 `origin/main` `d82252036`（2026-12-23 核对，数据库基线见 [`schema-version.ts`](../apps/scheduler/src/schema-version.ts)，当时 `SCHEMA_VERSION = 100`）；Issue `#1790`（新建标准任务跨任务历史复用失效）根因已逐条对照 `origin/main` `0420f436a`（`v0.8.14`）核实确认；目标 B 首批实现已提交 PR `#1791`（`perf/sandbox-startup-acceleration`）；线上运行采样来自一套受限单机部署的只读观测（Windows 11 + Docker Desktop WSL2，6 vCPU / 7.76 GiB RAM 限额，运行 `v0.8.13`）；历史缺陷来自本仓全部 **598 条 GitHub Issue** 与 **4,120 条 Git 提交**（3,288 条非 merge 提交）。
>
> **证据口径声明**：文中严格区分「单机部署只读观测」「本地离线基准实测」与「架构推演目标（未在生产验证）」。任何真实模型召回率、端到端 Token 节省幅度与长期缺陷率降幅均保持 `unknown` / 待实测，须按第 5 节验证矩阵独立验收。

---

## 0. 第一性原理总判断：质疑「100×」前提与物理极限

本提案围绕三个核心目标，在不增加硬件资源、不牺牲功能完整性、不降低可信内核安全与可维护性红线的前提下，从第一性原理拆解全链路物理极限：

1. **目标 A**：漏洞发现与验证收敛效率提升 100 倍（Finding 检索与去重、Verify 闭环与单位 Token 产出）
2. **目标 B**：镜像与沙箱启动速度提升 100 倍（Job Claim → 首条模型请求/首条命令就绪）
3. **目标 C**：项目 Bug 出现率下降 100 倍（结合 GitHub Issue 与代码演化根因治理）

按 **Amdahl 定律** 与物理下限拆解，三项能力内部存在截然不同的加速天花板——部分子层仅靠算法/数据结构即可达 **100× ~ 1,000×**，而涉及容器冷建或 LLM 单次前向推理的环节受物理/算力上限约束，**必须通过架构范式切换绕过而非在旧路径上微调**：

```mermaid
flowchart LR
    subgraph A["目标 A：漏洞发现与验证收敛效率"]
        A1["数据面：检索/去重/候选/关系<br/>物理上限：100× ~ 1,000×（main 离线实测 81×~335×）"]
        A2["控制面：串行编排与沙箱次数<br/>架构上限：50× ~ 300×（砍掉 4N+2 串行沙箱）"]
        A3["模型面：单次 LLM 前向推理延迟<br/>物理上限：≈1×（实测网关单次 p50=5.13s）<br/>破局：砍 90%+ 无效轮次 + 托管确定性 PoC 复现"]
    end
    subgraph B["目标 B：镜像与沙箱启动速度"]
        B1["仅优化冷建 Docker 容器<br/>物理上限：15× ~ 30×（23.5s → ~0.8s~1.5s）"]
        B2["范式切换：无凭据纯净热池 + CAS 只读卷<br/>架构上限：100× ~ 190×（23.5s → <200ms）"]
    end
    subgraph C["目标 C：项目 Bug 出现率下降"]
        C1["结构性缺陷（契约/SQL/状态机/锁/前端竞态）<br/>工程上限：下降 20× ~ 100×（消灭 95%~99%）"]
        C2["上游外部突变（Pi 新事件/上游 406/限流）<br/>物理上限：无法清零<br/>破局：协议降级边界与录制回放，压低用户可见故障 100×"]
    end
```

### 现状实测与可达极限总表

| 目标维度 | 实测基线（2026-12-23，单机实测 + `main d82252036`） | 卡死系统的第一根因 | 旧路径微调上限 | 范式切换后可达上限 |
| --- | --- | --- | --- | --- |
| **A1. Finding 检索/去重/研究** | 18 条 Finding 堆积 **81,062 行**无用关系源（每分钟 +18 行活泄漏）；`main d82252036` 下 1,000 条全量聚类耗时 **7.12s**；100k 候选构建 11.1h | 四套系统各自重复分词扫描 + 每次比较调用 6 次 `researchTokens` + 候选单条 208 次 SQL + `relation_sources` 每 30s 无限换代 | 5× ~ 10×（补索引） | **100× ~ 1,000×**（`main d82252036` 离线实测增量查重 **334.5×**、候选 CPU **81.1×**、止血空转 **∞×**） |
| **A2. Verify 闭环与单位 Token 产出** | **8.17 亿 Tokens → 18 `pending` / 0 `confirmed`**；$N$ 条安全漏洞串行起 $4N+2$ 个沙箱；`main d82252036` 默认普通角色静态控制税 **164,375 B（~47k Tokens）** | 机械补证强走单漏洞串行 Hub；缺托管确定性 PoC 重放器；43 个工具指南与 99 KB capabilities 无差别灌注；快照与覆盖前沿未接通 | 2× ~ 3×（调并发） | 控制面 **100×+**；单位 Token 确认产出 **20× ~ 100×+**（待独立留出集验证） |
| **B. 镜像与沙箱启动速度** | 普通 Job `claimed→started` p50 = **`23.02s`**（p90 = `25.85s`）；无 MITM 的 `report` p50 = `5.96s` | `/opt/opensandbox/bootstrap.sh` **硬睡 15.0s** 等 MITM CA + 每容器拷 204MB `execd`（2.2s）+ 每 Job 建 busybox 卷拷资产 + 35~100 次串行上传 + 并发上限为 2 | **3.6×**（关 15s 死等）~ **25×**（极限冷建 ~0.8s） | **100×+**（`23.5s → 0.12s~0.22s`：纯净无凭据热池 + CAS 只读卷 + 预烘焙单次 tar 注入） |
| **C. 项目 Bug 出现率** | GitHub Issue Bug 率 **60.2%**（近两月 68.7%/62.6%）；Git `fix` 占比 **43.1%**；单机 Attempt 失败率 **43.3%** | 三轨手写契约（`openapi.ts` 4,961L + `api.ts` 3,449L）+ 2,556 条裸 SQL + 104 无 Codec JSONB + 49 状态列仅 1 守卫 + 292 手工锁序 + 45 allowlist / 4 幽灵测试 | 2× ~ 3×（加人工单测） | 结构性缺陷逃逸率下降 **20× ~ 100×**（编译期/类型锁/模型检验/简化拓扑整类消灭） |

### 与最新主线进展的对齐说明（核对 `main d82252036` / `0420f436a`）

近期主线已合入多项重要改进，本提案在以下既有进展之上继续推进，避免重复建设：

- **`#1725`（`61b89abcd`）**：已在 [`finding-research/policy.ts`](../apps/scheduler/src/domains/finding-research/policy.ts) 引入上游锚点、location 规范化、300 字符摘要防稀释及项目级 `graph_query` 查重。但因单对比较扩大到 **6 次 `researchTokens` + 2 次 `extractUpstreamAnchors`**，且仍同步在 `canvases FOR UPDATE` 事务内全项目扫描，CPU 与锁竞争反而进一步放大（1,000 条全量聚类已达 7.12s）。
- **`#1723` / `#1727–#1739`（[ADR 0033](architecture/adr/0033-shared-asset-on-demand-delivery.md)）与 `#1781`（`bfe7c2e4f`）**：已落地共享资产按需交付与 `goal_dispatcher` 的 `system_asset_free` 隔离模式。但 [`shared-assets-volume.ts`](../packages/runtime-sandbox/src/shared-assets-volume.ts#L448) 仍按每 Job 建一次性 Docker 卷与 busybox helper 拷贝，且 `hub_reason`、`report` 尚未纳入免全量挂载隔离；同时 `#1790` 实证显示默认零交付叠加整串检索与空分类过滤陷阱会导致历史资产实际 0 复用。
- **`#1774` / `#1776`（`eba68dbac`，随 `v0.8.14` `0420f436a` 发布）**：为全部 Agent 控制面接口补充了下一步 `note`，但其中 [`buildKnowledgeSearchNote`](../apps/scheduler/src/domains/platform-api/agent-note.ts#L45-L51) 文案写错请求字段名（`version_id`/`content_hash` vs. 契约 `item_ref`/`version`/`expected_hash`），已由 `#1790` 核实确认。
- **`#1771` / `#1772` / `#1773` / `#1783`（`#1786`）与 `0c4b62a58`**：已修复单点死锁与 `goal_dispatcher` 空转，但**产生同类缺陷的结构性温床**（裸 SQL、无类型锁序、手写三轨契约、多容器长链）仍原样存在。
- **目标 B 首批落地进展（PR `#1791`）**：已基于 `origin/main` `0420f436a` 提交首批目标 B 实现 PR `#1791`（消除 MITM CA 15s 死等、工作区批量物化与无凭据纯净预热池基础设施等），其余 Phase 0–2 项按第 4 节路线图分 PR 并行推进。

> [!CAUTION]
> **当前在单机实测环境与 `main d82252036` / `0420f436a` 上仍持续存在的 4 处 P0 级活隐患**
> 1. **表膨胀活故障（`#1124` 重演）**：实测实例中仅有 **18 条 Finding、0 条身份映射**，但 `project_finding_relation_sources` 已堆积 **`81,062` 行（31 MB）**，且在 4 分钟只读观测窗口内持续暴涨（`81,008 → 81,026 → 81,062`，每 30~60 秒空转写新代，产出 `0` 条强关系）。根因是 [`relation-computation.ts`](../apps/scheduler/src/domains/project-finding-research/relation-computation.ts#L198-L216) 在 `main d82252036` 上仍保持 `next_run_at = now() + 30s` 无条件换代重算，漏同步了 `#1122` 对 `candidate-store.ts` 的修复。
> 2. **每容器白睡 15 秒并压缩健康检查窗口**：实测容器日志显示 `/opt/opensandbox/bootstrap.sh` 打印 `mitm CA ready at /opt/opensandbox/mitmproxy-ca-cert.pem after 15s` 后才启动 `execd`（而 `execd` 自身启动仅需 **8 ms**）。因为一次性新容器启动时，前置启动的 `egress` 容器已写好全新 CA 文件，脚本为防“旧容器重用旧文件”硬睡满 `MITM_CA_STABILIZE_WINDOW=15` 秒，不仅白耗 **65% 启动时间**，还直接诱发 4 次 `Sandbox health check timed out after 30s` 线上失败；`main d82252036` 尚未透传 `MITM_CA_STABILIZE_WINDOW=0`（目标 B 首批修复已提交 PR `#1791`）。
> 3. **现行锁序与崩溃不一致漏洞**：[`core.ts`](../apps/scheduler/src/core.ts#L1741-L1782) 的 `drainNonGateVerifies` 在 `main d82252036` 中仍未先锁 `canvases` 即更新 `jobs`，且在**事务提交后**用裸 `db` 连续修改 `canvas_nodes` 与 `findings`（触发 `canvas_nodes_revision_change` 重入锁 `canvases`），留出崩溃永久卡在 `verifying` 的窗口；实测库中 `jobs`（353 行，单行平均 `agent_snapshot_json` 达 161 KB）累计 **`157,179` 次顺序扫描（4,044 万行）**，且控制升级残留的 `deepsonar_rebuild_src` 占用 163 MB（近半库体积）。
> 4. **新建标准任务跨任务历史复用失效（`#1790`，已对照 `origin/main` `0420f436a` 核实）**：实测活跃项目（6 历史任务 / 18 Finding / 27 活跃 Memory / 218 共享资产）新建未手工粘贴历史摘要的标准任务时，5 个 Job 发起 13 次 `search_project_knowledge` 中 **12 次返回 `items: []`**，218 个共享资产与 18 条历史 Finding 被 **0 次**复用，Hub 与 Worker 全部从零重跑基础测绘。四重根因：① [`project-knowledge/application.ts:142,164-166`](../apps/scheduler/src/domains/project-knowledge/application.ts#L142) 与 [`shared-assets/selection-policy.ts:899-903`](../apps/scheduler/src/domains/shared-assets/selection-policy.ts#L899) 对 `query` 做整串 `.includes(query)` 连续匹配且未分词，冻结知识目录（[`catalog-snapshot.ts:122-154`](../apps/scheduler/src/domains/project-knowledge/catalog-snapshot.ts#L122)）不含正文摘要；② [`task-knowledge-ingest.ts:148-150,184-210`](../apps/scheduler/src/domains/project-knowledge/task-knowledge-ingest.ts#L148) 将整句 `item.scope`（最多 80 字符）作为单个字符串塞入 `keywords_json`，且 `origin="agent"` 共享资产几乎无结构化分类却被默认提示按 facet 精确过滤；③ [`agent-note.ts:45-51`](../apps/scheduler/src/domains/platform-api/agent-note.ts#L45) `buildKnowledgeSearchNote` 误导复制 `version_id` 与 `content_hash` 调用 `read_project_knowledge`，与 [`packages/shared-types/src/project-knowledge.ts:93`](../packages/shared-types/src/project-knowledge.ts#L93) `ReadProjectKnowledgePayload`（`item_ref` / `version` / `expected_hash`）字段错配，直接触发 422 拒绝；④ [`executor-real.ts:900-1015`](../apps/scheduler/src/executor-real.ts#L900) 在 `user_task` 首轮仅注入空白画布 YAML，缺少项目已有历史基线计数与「先查后派」指引。

---

## 1. 目标 A：漏洞发现与验证收敛效率提升 100 倍

### 1.1 单机实测运行数据画像

在受限单机实测库中，201 个带模型调用的 Job 共发出 **9,181 次 LLM 请求**、消耗 **`816,771,055` Tokens（8.17 亿）**，运行结果高度失衡：

| 观测指标 | 单机实测值（v0.8.13） | 根因诊断 |
| --- | ---: | --- |
| 总 Finding / 已确认 (`confirmed`) | **18 / 0**（100% 停在 `pending`） | 串行验证闭环极难收敛，有效产出归零 |
| 单次模型请求平均 / 峰值 Token | **88,963 / 446,209** | 开局静态控制面重 + Pi 默认无主动压缩导致 $O(T^2)$ 膨胀 |
| `hub_reason` 单独消耗 | 63 Jobs / **33.3 次请求/Job** / **1.484 亿 Tokens (18.2%)** / 4.2 小时 | 常规自动轮次无 Session 复用，每轮冷启重拉全图与 capabilities |
| `audit` / `test` / `explore` 均请求数 | **64.3 / 46.7 / 42.5 次/Job** | p50 单 Job 跑 7~9 分钟（最长单 Job 达 **22.8 小时**） |
| `control_receipt` 异常/拒绝占比 | **212 / 590 (35.9%)** | 超三分之一控制面提交触发返工（修复预算未设默认硬顶） |
| `events` 表噪音占比 | `progress` 占 **21,769 / 23,379 (93.1%)** | 过程进度大量写入语义事件表，拖出 1,327 万行顺序扫描 |

### 1.2 子层一：Finding 检索、去重与研究数据面（**可达 100× ~ 1,000×**）

#### 真实代码与 `main d82252036` 本地离线基准实证

1. **`finding-research-v2` 同步热路径 $O(N \cdot A \cdot L)$ + 缺索引 + 全量重写**：
   - 每次 `emit_finding` 在持 `canvases FOR UPDATE` 排他锁的事务内同步调用 [`runFindingResearchBestEffort`](../apps/scheduler/src/domains/event-ingestion/side-effects.ts#L1729)。
   - [`finding-research/application.ts`](../apps/scheduler/src/domains/finding-research/application.ts#L206) 拉取全项目全部 `findings` 与 `finding_research`（[`database/schema.sql`](../database/schema.sql#L1029-L1052) 中 `finding_research` 缺 `project_id` 前导索引、`finding_dedupe_clusters` 缺 `(project_id, canonical_finding_id)` 索引），随后循环内 N+1 查组并对全项目所有 canonical 逐条 `UPDATE priority_score`。
   - [`finding-research/policy.ts`](../apps/scheduler/src/domains/finding-research/policy.ts#L149-L219) 在 `#1725` 后每对比较均从头调用 **6 次 `researchTokens` + 2 次 `extractUpstreamAnchors`**，无任何预分词缓存或倒排索引。
   - **`main d82252036`（Node 24.23.0）本地离线基准实测（100% 逐位等价，`exactDiffs = 0`）**：利用「共享上游锚点或文本交集非零」（[`policy.ts:160, 183`](../apps/scheduler/src/domains/finding-research/policy.ts#L160)）改用预分词 + 双倒排索引（token 倒排 + upstream anchor 倒排）：

| 规模（高多样性项目） | 现有 `clusterCandidates` 全量耗时 | 优化后全量耗时（`exactDiffs=0`） | 全量加速 | 单条 `emit_finding` 增量查重（基线 → 优化） | 增量加速 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `N = 200`（150 anchors） | 443.90 ms | 17.83 ms | **24.9×** | `3.63 ms → 0.0229 ms` | **158.8×** |
| `N = 500`（310 anchors） | 2,593.96 ms | 75.28 ms | **34.5×** | `7.03 ms → 0.0255 ms` | **276.0×** |
| `N = 1,000`（358 anchors） | **7,118.71 ms** | 196.83 ms | **36.2×** | `8.18 ms → 0.0245 ms` | **334.5×** |

2. **`project-finding-research` 极端 N+1 放大与空转死循环**：
   - [`candidate-store.ts`](../apps/scheduler/src/domains/project-finding-research/candidate-store.ts#L36) 单条 Finding 触发高达 **208 次 SQL**，且对同一批 128 条窗口重复查询与分词；`main d82252036` 离线基准实测 200 条 Finding 窗口 CPU 从 `309.31 ms → 3.81 ms`（**`81.1×`**，`exactDiffs = 0`），叠加批量 SQL（208 → 3 次）与去 2s 固定睡眠，构建吞吐可达 **200× ~ 500×**。
   - [`store.ts`](../apps/scheduler/src/domains/project-finding-research/store.ts#L58) 产出的 `project_finding_features.features_json` **全仓零消费者**，却每 30s 重扫全表并做 2 次 5 表读 + 3 次递归排序 SHA256。
   - [`relation-computation.ts`](../apps/scheduler/src/domains/project-finding-research/relation-computation.ts#L180-L216) 每 30s 无条件换代重扫，且 [`strong-candidate-selector.ts`](../apps/scheduler/src/domains/project-finding-research/strong-candidate-selector.ts#L30-L43) 缺 `root_cause` 表达式索引；[`relation-read.ts`](../apps/scheduler/src/domains/project-finding-research/relation-read.ts#L308) 在未发布恒返 `items: []` 状态下最坏仍发 **52,500 次 SQL**。

#### 重构举措（数据面）
- **A-D1（止血 + 删冗余写放大）**：消除 `relation-computation.ts` 与 `store.ts` 的 30s 无条件换代空转——0 条有效身份映射的项目直接短路，仅在 Finding 或身份映射写入时触发增量更新，并补齐过期 generation 清理；评估让下游直接消费物化特征或移除无人读取的 `features_json` 盲写（消除四套重复分词）。
- **A-D2（同步热路径降维 + 补全缺失索引）**：同步 `emit_finding` 仅查项目 canonical 锚点 + 进程内/PG 倒排索引写本条归属（本地实测 `0.025 ms`），全局 `priority_score` 重排与批量 `UNNEST` 更新移出 `canvases FOR UPDATE` 长事务；在 [`database/schema.sql`](../database/schema.sql) 补齐 `finding_research(project_id, is_canonical)`、`finding_dedupe_clusters(project_id, canonical_finding_id)`、`findings(project_id, created_at DESC, id DESC)`、`jobs(finding_id)`、`project_finding_identity_source_revisions(project_id, (identity_fields_json ->> 'root_cause'), finding_id)` 与 `project_finding_quality_work` 待办部分索引。
- **A-D3（批处理化 + 连续 drain）**：`candidate-store.ts` 批次内共享 128 窗解析结果并用 `ANY($ids)` 合并批量 `FOR SHARE` 与 `UNNEST` 写入；[`worker.ts`](../apps/scheduler/src/domains/project-finding-research/worker.ts#L6-L27) 在 `processed > 0` 时立即让出事件循环续批，空闲时才回退 2s 退避；`relation-read.ts` 将 `OR + ORDER BY CASE` 改写为双索引 `UNION ALL` 并在未发布态短路。

---

### 1.3 子层二：Verify 收敛控制面与确定性前置层（**控制面 50× ~ 300×**）

#### 代码证据
- 自动路径已不再为每条 Finding 起盲测 `verify_finding` LLM 沙箱（[`verify.ts`](../apps/scheduler/src/verify.ts#L530-L625)），但把瓶颈完整转移到了 **Canvas 级单漏洞严格串行循环**：
  - [`waitingEvidenceRound`](../apps/scheduler/src/domains/hub-orchestration/application.ts#L143) 只取最老 1 条待证 Finding；
  - [`side-effects.ts`](../apps/scheduler/src/domains/event-ingestion/side-effects.ts#L152-L174) 限制单个 Intent 最多绑定 1 条 Finding，且 `verify_rework` 触发态拒绝非当前目标 Finding 的任何派发；
  - [`verify-fact-gate.ts`](../apps/scheduler/src/verify-fact-gate.ts#L243-L251) 要求安全类 Finding 必须具备 `review` 与 `test` 两条不同 `job_id` 的独立 Fact；
  - 每条 Confirmed Finding 在 [`verify.ts:468, 1184`](../apps/scheduler/src/verify.ts#L468) 各自触发 1 个完整 LLM `finding_report` 沙箱，且 [`hasActiveRunnableJobs`](../apps/scheduler/src/domains/hub-orchestration/application.ts#L355) 未排除 `report`，在飞报告还会阻断 `idleWake`。
  - **放大结果**：$N$ 条安全 Finding 在 0 次 Rework 的理想情况下，仍被迫串行启动 **$4N+2$ 个完整沙箱**、经历 **$2N+2$ 个串行波次**。
- **确定性验证全部后置**：[`vulnology-gate.ts:714`](../apps/scheduler/src/vulnology-gate.ts#L714) 直到 `strategy.ok === true`（烧完前序 LLM 补证）才调用 Lean 4，且 [`vulnology-client.ts`](../apps/scheduler/src/vulnology-client.ts#L107) 单进程串行队列；[`fact-evidence-trace.ts:309`](../apps/scheduler/src/fact-evidence-trace.ts#L309) 显式标记 `execution_assurance: "not_attested"`，无平台托管 PoC 重放器；[`vuln-proof-contract.ts`](../apps/scheduler/src/vuln-proof-contract.ts#L270-L434) 强契约门默认关闭。

#### 重构举措（控制面与验证范式切换）
- **A-V1（确定性批量补证调度器，绕过 $N$ 轮机械 Hub）**：当 `createVerifyRound` 产生 `waiting_evidence` 或发现 Worker 收口时，由 Scheduler 确定性策略**一次性并发派发**首批待证 Finding 的独立 `review` 与 `test` Job，彻底省掉 $N$ 次机械 `hub_reason` 沙箱；仅在补证冲突、无进展或需跨域策略调整时唤醒 Hub。
- **A-V2（Batch Independent Reviewer / Tester）**：支持 1 个独立 `review` Job 批量盲审同画布 $K$ 条 Finding（如 $K \le 5$）并逐条 `emit_fact(verification)`，与另 1 个独立 `test` Job 交叉验证——仍严格满足 `source_job_id !== originJobId`、`r.job_id !== t.job_id` 与盲审隔离，将 $2N$ 个补证沙箱压至 $2\lceil N/K \rceil$ 个；对同精确代码锚点的重复候选在验证队列中归批共享核验。
- **A-V3（平台托管确定性 PoC Verifier — 零 LLM 秒级取证）**：对携带可执行结构化 `vuln-proof-contract` 的安全类 Finding，由可信内核直接在纯净受限沙箱（不启 Agent CLI、不走 Model Gateway、**0 LLM Token**）确定性重放命令与断言，生成 `execution_assurance: "attested"` 的独立平台 `test` Fact——比 LLM 文本自述更可信，将单条 `test` 耗时从实测 `p50 = 419s` 压至秒级；同时将弱信号结构预检与多进程池化 Vulnology 前置到 `emit_finding` 的 `RepairFeedback` 闭环。
- **A-V4（`finding_report` 确定性直出 + 解除 `idleWake` 阻塞）**：复用 [`report.ts`](../apps/scheduler/src/report.ts#L641-L870) 已有的确定性 Markdown 模板与 SARIF 导出直接生成单项报告（砍掉 25% 沙箱），仅最终 `task_report`（去掉 `findings` 双倍序列化并加体积上限）或显式按需润色走轻量无沙箱 LLM 调用；修复 `hasActiveRunnableJobs` 排除 `report`。

---

### 1.4 子层三：AI 编排与单位 Token 经济性（**有效产出 20× ~ 100×+**）

#### `main d82252036` 实测静态控制面启动税

| 角色配置（核对 2026-12-23，`main d82252036`） | 工具数 | `platformToolGuide` | `GET /capabilities` | `SKILL.md` | 静态控制总字节 | 估算启动 Token |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 现状普通 Worker（`audit`/`explore`/`review`/`test`） | **43** | 44,871 B | **98,940 B** | 20,564 B | **164,375 B** | **~46,964** |
| 现状 `hub_reason` | **42** | 41,306 B | **92,500 B** | 20,564 B | **154,370 B** | **~44,106** |
| 现状 `verify_finding` / `report` | 6 | 8,062 B | 6,498 B | 20,564 B | 35,124 B | ~10,035 |
| 提案按角色最小工具集 `audit`（配合按需拉 Schema） | 12 | 17,977 B | 精简目录 ~3 KB | 精简版 ~3 KB | **~24 KB** | **~6,850（-85%）** |
| 提案按角色最小工具集 `review` / `test`（配合按需拉 Schema） | 4 | 11,655 B | 精简目录 ~1.5 KB | 精简版 ~3 KB | **~16 KB** | **~4,600（-90%）** |

#### 重构举措（Token 与上下文效率）
- **A-T1（砍掉 85%+ 启动税 + 消除 4 次协议重复 + 全角色前缀缓存对齐）**：按角色收敛默认 `platform_tools`；`GET /capabilities` 仅返回轻量索引（去掉动态 `job_id`/`expires_at` 使其跨 Job 可缓存），完整 JSON Schema 走既有 `/operations/:id` 按需获取；消除 `PLATFORM_CONTROL_HTTP_BOOTSTRAP` 在 4 处的重复注入；将 [`composeStablePrompt`](../apps/scheduler/src/prompt-prefix-stability.ts#L44) 推广至全部角色，严格做到静态段全置顶、动态 `graph.yaml`/续跑段全置底。
- **A-T2（接通“只写无读”的 `workspace_snapshots` 与“后端悬空”的 `coverage_frontier`）**：补齐 `list_workspace_snapshots` 控制操作与 [`graph.ts`](../apps/scheduler/src/graph.ts) / [`graph-query.ts`](../apps/scheduler/src/graph-query.ts) 快照及覆盖前沿投影，增加平台级 `claim_coverage_item` 互斥认领，彻底消除多 Worker 重复 `git clone` 与重复审计；将 [`canvas-updates.ts`](../apps/scheduler/src/canvas-updates.ts#L110) 的 6,000 字符全量 JSON 实时 `steer` 广播改为回合间隙投递的 1 行结构化摘要，消除 $O(N(N-1)M)$ 上下文膨胀。
- **A-T3（常规 Hub 自动 Session 复用 + Pi 主动压缩）**：扩展 [`prepareHubResumeContext`](../apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts#L345) 使同画布自动 Hub 轮次默认续接脱敏会话并透传上次 `canvas_revision` 走 [`graph-query-delta.ts`](../apps/scheduler/src/graph-query-delta.ts)；为 Pi 补齐默认工具输出压缩并落地 [`planSameSessionContextCompactionResume`](../apps/scheduler/src/context-window-exceeded.ts#L209)（终结超窗整 Job 重跑），同时允许 Pi Observational Memory 后台摘要使用策略白名单内低价小模型；设置合理的修复预算默认护栏，前置消除 35.9% 控制面拒绝返工。
- **A-T4（`#1790` 跨任务历史知识、共享资产与历史 Finding 复用闭环）**：将 [`project-knowledge/application.ts`](../apps/scheduler/src/domains/project-knowledge/application.ts#L142) 的 `search_project_knowledge` 与 [`shared-assets/selection-policy.ts`](../apps/scheduler/src/domains/shared-assets/selection-policy.ts#L899) 的 `list_shared_assets` 统一升级为中英文分词检索 + 多词相关性排序（保留原有游标签名与权限/版本适用性过滤）；在冻结知识目录（[`catalog-snapshot.ts`](../apps/scheduler/src/domains/project-knowledge/catalog-snapshot.ts#L122)）纳入有界正文摘要，并在 [`task-knowledge-ingest.ts`](../apps/scheduler/src/domains/project-knowledge/task-knowledge-ingest.ts#L148) 分离结构化短标签与适用边界描述；更新 [`platform-skills.ts`](../apps/scheduler/src/domains/project-knowledge/platform-skills.ts#L137) 与 [`job-selection.ts`](../apps/scheduler/src/domains/shared-assets/job-selection.ts#L825) 引导（支持省略 `query` 分页浏览知识目录，未分类 `origin="agent"` 共享资产优先无过滤分页或按关键词检索）；修正 [`agent-note.ts`](../apps/scheduler/src/domains/platform-api/agent-note.ts#L45) `buildKnowledgeSearchNote` 字段指引与 [`ReadProjectKnowledgePayload`](../packages/shared-types/src/project-knowledge.ts#L93)（`item_id → item_ref`、`version`、`hash → expected_hash`）完全对齐；在 `hub_reason` 首轮（`trigger.kind === "user_task"`）且项目存在历史数据时，通过独立模块注入有界项目历史计数与「先查后派」指引（引导先查项目知识、调用 `graph_query({kind:"findings", scope:"project"})` 与按需查 `list_shared_assets`，并在派发 Worker prompt 中传递既有边界与可复用线索）。

---

## 2. 目标 B：镜像与沙箱启动速度提升 100 倍（`23.5s → <200ms`）

### 2.1 单机实测启动耗时毫秒级拆解

实测 348 个真实 Job 的 `claimed_at → started_at` 耗时呈明显双峰分布：普通角色 p50 = **`23.02s`**（p90 = `25.85s`，max = `64.07s`），无 MITM 的 `report` p50 = **`5.96s`**。另叠加位于 `started_at` 之后（**未被现行 `deepsonar_sandbox_provision_seconds` 计入**）的 `executeReal` 文件上传与 CLI 启动阶段，实际“Claim → 首条模型请求”耗时约 **26~32 秒**：

```mermaid
xychart-beta
    title "单机实测单次沙箱冷启动各阶段耗时拆解（总计 ~27s）"
    x-axis ["1.MITM CA死等", "2.上传与CLI冷启*", "3.execd包拷贝", "4.Egress+清理", "5.资产卷拷贝", "6.CA更新+探针", "7.execd启动"]
    y-axis "耗时（秒）" 0 --> 16
    bar [15.0, 5.5, 2.2, 1.8, 1.5, 1.0, 0.008]
```

#### 现场与源码共同锁定的 6 大耗时黑洞

1. **黑洞 #1（`15.0s` / 65%）**：`/opt/opensandbox/bootstrap.sh` 的 `MITM_CA_STABILIZE_WINDOW=15` 死等，导致 `execd` 延迟 15 秒监听，期间连打 146 次 `502` `/ping`；且 `hub_reason` 等无需外部 MITM 审计的角色同样启用了透明代理。
2. **黑洞 #2（`2.2s`）**：OpenSandbox 每容器创建都从 204 MB `opensandbox/execd` 镜像打包拷贝并解压（实测日志 `copy execd archive to sandbox = 1,821 ~ 2,485 ms`）。
3. **黑洞 #3（`1.8s` + 端口重试）**：[`opensandbox.ts:276, 430`](../packages/runtime-sandbox/src/opensandbox.ts#L276) 对 `restricted` 无外网模式仍传非空 `networkPolicy`，每次冷启 582 MB `deepsonar-egress` sidecar（含 `cleanup.sh` 1,143 ms 及 Windows Hyper-V 保留端口冲突重试）。
4. **黑洞 #4（`1~10s+`）**：[`shared-assets-volume.ts:448`](../packages/runtime-sandbox/src/shared-assets-volume.ts#L448) 未对齐 [`workspace-snapshot-volume.ts`](../packages/runtime-sandbox/src/workspace-snapshot-volume.ts) 的内容寻址只读卷复用——实测全库资产仅 36.6 MB，却触发 **201 次**新建 Docker 卷 + `busybox` 容器 + 双重拷贝（包括 63 次 `hub_reason`）。
5. **黑洞 #5（`4~8s`）**：[`opensandbox.ts:521`](../packages/runtime-sandbox/src/opensandbox.ts#L521) 与 [`runtime-agent.ts:398, 1134`](../packages/runtime-sandbox/src/runtime-agent.ts#L398) 叠加触发每文件 **双重 `mkdir -p` + 逐文件串行上传**（35~100+ 次 HTTP，实测每 250ms 一次）；[`runtime-agent.ts:1075-1076`](../packages/runtime-sandbox/src/runtime-agent.ts#L1075) 与 [`private-job-files.ts`](../packages/runtime-sandbox/src/private-job-files.ts) 连续 4 次 PTY WebSocket + 3 次 Python3 冷启 + 4×50ms 观察等待；[`opensandbox.ts:944`](../packages/runtime-sandbox/src/opensandbox.ts#L944) 对已读进内存的 `tool-manifest.json` 重复 `sha256sum`；[`runtime-gateway.ts`](../packages/runtime-sandbox/src/runtime-gateway.ts) 每次 spawn 6~8 次 `docker` CLI；最后还要嵌套冷启 `model-request-policy.mjs`（Node #1）→ `/bin/sh` → `pi`/`dsh`（Node #2 + 运行时转译 `.ts` 扩展）→ `get_state` → `/_allowance`。
6. **黑洞 #6（排队放大 3× + 镜像单层压扁失配 Page Cache）**：[`config.ts:59`](../apps/scheduler/src/config.ts#L59) `DEFAULT_PROVISION_CONCURRENCY = 2`（核对 2026-12-23，`main d82252036`）叠加 [`dispatcher.ts:527`](../apps/scheduler/src/dispatcher.ts#L527) 单事务最多领 1 个 Job，实测并发 `review`/`test` 排队 p50 达 **25~27 秒**；全系 10 个镜像用 `FROM scratch` 压扁为单层（[`Dockerfile.agent`](../deploy/Dockerfile.agent)），跨镜像零 Page Cache 共享，`deepsonar-kali-minimal`（5.55 GB，含 3 套 JDK）还在启动时触发 3 次 JVM `keytool` 导入 CA。

### 2.2 跨越 100× 的五级演进架构（`23.5s → <200ms`）

| 阶段 | 核心举措 | 预期耗时（叠加） | 安全不变量保障 |
| --- | --- | ---: | --- |
| **L0（1 天，3.6×）** | 一次性新容器注入 `MITM_CA_STABILIZE_WINDOW=0`；将 `hub_reason`、`report` 扩展纳入 `system_asset_free`（复用 `#1781` 机制）且免挂 MITM Egress；Windows 自动避开 Hyper-V 保留端口段 | `23.5s → ~6.5s` | 新容器独占全新卷，无旧代 CA 残留 |
| **L1（1 周，12×）** | 共享资产对齐 `workspace-snapshot-volume.ts` 改为不可变 CAS 只读卷复用（0 拷贝、0 busybox）；修复双重 `mkdir -p`，所有动态文件合并为 **1 次内存 tar 流上传解压**；平台脚本/控制 Skill/`execd` 预烘焙进镜像只读层并预编译 `.ts` 扩展为 `.mjs`；合并探针 + 私有凭据注入 + 进程基线为 **1 次受控 bootstrap stdin**；镜像构建期建好 `/workspace/.deepsonar` 权限 | `6.5s → ~2.0s` | 只读卷内容不可变且严格 `readOnly: true`；凭据仍仅走 stdin `0700/0600` `O_NOFOLLOW` |
| **L2（2 周，29×）** | `restricted` 模式直连既有 `--internal` 受管网桥与固定 `deepsonar-gateway-proxy` IP，**免启 582 MB `sandbox-egress` sidecar**；Docker Unix Socket API 替换每次 6~8 次 `docker` CLI；取消 `FROM scratch` 单层压扁，拆为 4 层恢复跨镜像 Page Cache 共享与增量拉取 | `2.0s → ~0.8s` | `--internal` 网桥物理断外网，`cap_drop=ALL` / `no_new_privileges=true` 全保留 |
| **L3（3–4 周，>100×）** | **无凭据纯净预热池（Clean Pre-warmed Pool）**：启用 OpenSandbox SDK 已内置的 `SandboxPool`，按不可变 `(image_digest, network_mode, limits)` 分桶在后台异步预热**零凭据、零租户数据**的纯净容器（仅占 ~20 MiB/容器，净内存消耗低于被砍掉的 64.7 MiB egress sidecar）；领取时 `<20ms` 弹出，单次 stdin 注入凭据与 tar 配置（`<120ms`），**用后即异步销毁，绝不放回池中**；以轻量静态 Go/Rust 二进制替换 Node 版 `model-request-policy.mjs`；解除单条 Claim 限制并弹性提升 Provision 并发 | **`0.8s → 0.12s~0.22s`**（**105× ~ 195×**） | 100% 严守一次性沙箱隔离（借出即焚）、不可变 digest 准入、零凭据预热、未知 Effect 不自动重放 |
| **L4（可观测补齐）** | [`metrics.ts`](../apps/scheduler/src/metrics.ts) 升级为真 Prometheus Histogram，分阶段记录 `queue_ms` / `volume_ms` / `container_acquire_ms` / `bootstrap_ms` / `cli_ready_ms` / `first_llm_request_ms`，取消 1 秒取整钳制 | 毫秒级可观测 | 只读指标，无安全风险 |

---

## 3. 目标 C：项目 Bug 出现率下降 100 倍

### 3.1 缺陷全景实证（598 Issues + 4,120 Commits + 单机故障账本）

```mermaid
flowchart TD
    Root["Git 非 merge 提交 43.1% 是 fix（1,417 / 3,288；refactor 仅 1.4%）<br/>GitHub 598 Issues 中 60.2% 为 Bug（2026-11 达 68.7%、12 达 62.6%）"]
    Root --> S1["1. 状态机/并发/锁/死锁/对账<br/>Issue 34.4% · 典型：#1771 #1772 #1671 #1664 #1624(7连修)"]
    Root --> S2["2. 网关/模型流/预算/凭据<br/>Issue 32.2% · 典型：#1677(6连修) #1674 #1753 #1618"]
    Root --> S3["3. OpenSandbox/卷/Egress/升级<br/>Issue 30.6% · 典型：#1783 #1773 #1691 #1643 #1597"]
    Root --> S4["4. 三轨手写契约/裸 SQL/JSONB 漂移<br/>openapi 4,961L · api.ts 3,449L · 2,556 条裸 SQL · 104 JSONB"]
    Root --> S5["5. Web 竞态/焦点/过期回调<br/>Issue 21.7% · 205 useEffect · 160 手写 ref 守卫 · 仅 13 AbortController"]
    Root --> S6["6. 静态与测试门禁漏洞<br/>零 Linter · 45 allowlist · 4 幽灵测试 · 64 假 SQL 替身 · .py/.css 逃逸门禁"]
```

核心病灶在于**防线停留在“事后补丁 + 人工记忆”**，同一类缺陷在多处重复爆发：
- **四轨契约漂移（含控制面提示文案脱节）**：[`openapi.ts`](../apps/scheduler/src/openapi.ts)（4,961L，仅 5 处 `z.toJSONSchema()`）、[`apps/web/src/api.ts`](../apps/web/src/api.ts)（3,449L，73 处 `res.json() as Promise<T>` 零校验）、后端 301 条路由与面向 Agent 的控制面提示文案/`note` 各自手写——`#1790` 实证显示 `v0.8.14` 新增的 [`buildKnowledgeSearchNote`](../apps/scheduler/src/domains/platform-api/agent-note.ts#L45) 将 `item_ref`/`expected_hash` 误写成 `version_id`/`content_hash`，直接导致 Agent 严格照指示调用时必发 422 拒绝。
- **裸 SQL 与碎片 JSONB**：2,556 条手写 SQL 零编译期列名校验；405 处 `as unknown as`（214 处因 `postgres.js` 事务类型不兼容导致脱敏）；104 个 JSONB 列散落 19 份手写 `asRecord`，引发 `#1624`（7 连修）与 `#1753` 同类漏改。
- **单表状态机漂移 + 手工锁序**：49 个 `*status*` 列仅 `jobs` 有守卫，且 [`transition-policy.ts`](../apps/scheduler/src/domains/job-lifecycle/transition-policy.ts#L39-L50) 已被 23 条手写 SQL 绕过；292 处 `FOR UPDATE` 无类型级锁序约束，直接产生 [`core.ts:1741-1782`](../apps/scheduler/src/core.ts#L1741-L1782) 现行违规与高频 `40P01` 死锁。
- **擦线 2000L 上帝文件与逃逸门禁**：`executor-real.ts`（1,999L）、`report.ts`（1,999L）、`gateway.ts`（1,977L）、`runtime-agent.ts`（2,000L）全部卡线；[`file-size-gate.ts:48`](../apps/scheduler/src/file-size-gate.ts#L48) 漏管 `.py`/`.css`，[`traffic_audit_addon.py`](../deploy/opensandbox/mitmproxy/traffic_audit_addon.py) 膨胀至 **3,357L**（近 500 提交 10 连修）。
- **测试盲区**：[`ci-test-hook.manifest.json`](../apps/scheduler/src/ci-test-hook.manifest.json) 积压 **45 个**未入 CI 的安全/鉴权/并发测试；[`ci-test-hook-gate.ts`](../apps/scheduler/src/ci-test-hook-gate.ts) 只查 `package.json` 字符串、不核对 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)，导致 26 个孤立 `ci:*` 脚本与 **4 个幽灵测试**从未在 CI 执行；64 份假 SQL 替身与真实 PG 反复脱节；全仓 **0 Linter、0 `noUncheckedIndexedAccess`、0 属性测试、0 状态机模型检验**。

### 3.2 整类消灭 Bug 的六大工程底座（Make Illegal States Unrepresentable）

| 底座 | 核心工程改造 | 整类消灭的故障源 | 硬门禁验收标准 |
| --- | --- | --- | --- |
| **C1. 单源契约代码生成与文案对齐守卫** | 以 `packages/shared-types` Zod Schema 为唯一真相，自动生成 `openapi.ts`、强类型 Web SDK 与接口文档；开发/测试态对前端响应强制 Zod 校验；为面向 Agent 的控制面提示文案、`agent-note.ts` 与 Skill 建立对比 Zod 运行时 Schema 字段名的自动化契约守卫（彻底拦截 `#1790` 类 `buildKnowledgeSearchNote` 字段错配） | 三轨契约漂移、提示文案 vs. 运行时 Schema 脱节、字段丢失与错误码错配（`#1790`, `#1782`, `#1659`, `#1754`） | 手写契约行数归 **0**；控制面 `note`/提示字段名守卫 100% 过检；CI 校验生成产物无漂移 |
| **C2. 类型化 SQL + 统一 JSONB Codec** | 引入轻量类型化 SQL（如 Kysely 结合 `schema.sql` 生成 `DB` 类型）替换 2,556 条裸 SQL 与 214 处事务强转；为高频 15 个 JSONB 列建单一权威 Zod Codec，删除 19 份 `asRecord`；核心业务谓词（如未决效果豁免）收口为单一纯函数 | 裸 SQL 列错、JSONB 解析分叉、谓词漏改（`#1598`, `#1624`, `#1753`, `#1677`） | `as unknown as` 压至 **<20**；重复 `asRecord` 归 **0** |
| **C3. 单一状态机 + 能力类型锁令牌** | 6 大核心状态表（`jobs` / `job_attempts` / `job_attempt_effects` / `findings` / `human_requests` / `canvas_nodes`）全建纯状态机与唯一 SQL 入口；引入 TypeScript 品牌锁令牌 `withCanvasLock(db, id, (tx: CanvasLockedTx) => ...)`，DAO 写函数签名强制要求 `CanvasLockedTx`，让违反 Canvas-first 锁序与事务外裸改**直接编译失败** | `40P01` 死锁、崩溃半写、状态机互锁（`#1771`, `#1772`, `#1664`, `#1671`, `core.ts:1741`） | 6 大表 `write-inventory` 100% 覆盖；违规锁序 `tsc --noEmit` 必败 |
| **C4. 并发模型检验 + 属性测试 + 真 PG 隔离** | 引入 `fast-check` + 轻量状态空间并发模型检验，对 `dispatcher` / `job-lifecycle` / `completion_recovery` / `waiting_evidence` / `gateway_settlement` 执行 ≥10,000 步随机交错不变量探索；以 per-test PG schema/template 隔离替换 64 份假 SQL 替身并解除 14 个集成套串行限制 | 深层并发竞态、尾段竞态与假测试漏网 | 每次状态机改动必过 ≥10,000 步交错不变量校验（零死锁/零非法终态） |
| **C5. 拓扑去复杂 + 声明式前端 + 上游边界降级** | 复用目标 B 去除 `restricted` 冗余 sidecar 与每 Job busybox 拷贝（直接砍掉 30% 基础设施故障面）；`apps/web` 引入 TanStack Query 取代 205 `useEffect` / 29 `setInterval` / 160 手写 ref 守卫；上游模型/Pi 流建立录制回放黄金语料与显式未知事件安全降级 | 沙箱/卷基础设施故障（`#1773`, `#1783`）、Web 焦点/过期回调（`#1670`, `#1690`）、上游协议抖动脆崩（`#1679`, `#1684`） | 上游协议异常 100% 分类降级；前端并发取消由框架统一接管 |
| **C6. 补齐静态与 CI 门禁漏洞** | 渐进开启 `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` / `noImplicitReturns`；接入 Biome/Oxlint（禁空 `catch {}`、禁未豁免强转）；清零 45 个测试 allowlist；修复 `ci-test-hook-gate.ts` 联合校验 `ci.yml` 彻底消灭 4 个幽灵测试并将 `pnpm audit:dead-code` 接入 CI；把 `.py`/`.css` 纳入 `file-size-gate.ts` 并拆分擦线 2000L 上帝文件与 3,357L `traffic_audit_addon.py` | 静态边界错、遗忘测试、死代码与上帝文件回归 | `allowlist = 0`、`ghost_tests = 0`、CI 新增分支覆盖率与静态规则门禁 |

---

## 4. 三大目标协同路线图

三大目标高度共振：砍掉多余容器与拷贝（目标 B）同步消除 30% 基础设施 Bug（目标 C）并压缩验证闭环延迟（目标 A）；压缩 $4N+2$ 串行沙箱（目标 A）同步降低沙箱负载与状态机竞态面积（目标 B/C）。

| 阶段 | 建议周期 | 交付清单 | 阶段预期（待实测验收） |
| --- | --- | --- | --- |
| **Phase 0：止血与零风险速赢** | 1–3 天 | ① **[目标 B 首批，已提交 PR `#1791`]** 一次性新沙箱注入 `MITM_CA_STABILIZE_WINDOW=0`、工作区批量物化、纯净预热池基础设施与毫秒级启动阶段观测，及后续 `hub_reason`/`report` 免挂不必要共享资产与 MITM Egress；② **[独立 PR `Closes #1790`]** 修复 `search_project_knowledge` / `list_shared_assets` 中英文分词检索、目录摘要与未分类资产可发现性、分离 `keywords_json` 短标签、对齐 `buildKnowledgeSearchNote` 字段契约并补齐 `hub_reason` 首轮跨任务复用基线；③ 修复 `relation-computation.ts` 与 `store.ts` 30s 无限换代空转；④ 修复 `core.ts:1741-1782` 锁序/事务外裸写、`hasActiveRunnableJobs` 排除 `report` 与 `ci-test-hook-gate.ts` 幽灵测试漏洞 | • 沙箱启动 **`23.5s → ~6.5s`（3.6×）**并开启热池通道<br>• 消除新建标准任务首轮 0 跨任务复用与 `buildKnowledgeSearchNote` 422 返工<br>• 100% 止住关系表活膨胀<br>• 消除 30s 健康检查超时主因 |
| **Phase 1：数据面与控制面去瓶颈** | 1–2 周 | ① `finding-research` 倒排索引 + 迁出长事务 + 补全缺失索引；`candidate-store` 批量 SQL + `worker.ts` 连续 drain；② 按角色最小工具集 + `GET /capabilities` 精简按需拉取 + 全角色 `composeStablePrompt` + 接通 `workspace_snapshots` & `coverage_frontier` + 轻量画布摘要替代 6K `steer`；③ 共享资产 CAS 只读卷复用 + 平台脚本预烘焙 + 单次 tar 上传 + 单次 bootstrap stdin；④ 接入 Biome + TS 严格选项 + 清零 45 allowlist + 统一 JSONB Codec 与单一谓词 | • Finding 数据面 **`50× ~ 335×`**<br>• 沙箱启动 **`6.5s → ~1.8s`（13×）**<br>• 静态控制面 Token 税 **-85%**<br>• 测试盲区清零 |
| **Phase 2：范式切换跨过 100×** | 3–6 周 | ① 确定性批量补证调度器 + Batch Review/Test + **平台托管确定性 PoC Verifier** + `finding_report` 确定性直出 + Hub 自动 Session 复用 + Pi 主动压缩/小模型 OM；② `restricted` 直连 `--internal` 网桥免 sidecar + **无凭据纯净热池（`SandboxPool`，借出即焚）** + 批量 Claim + 恢复 4 层镜像共享；③ 单源契约生成 + Kysely 类型化 SQL + 6 大状态机与 **Capability-Typed 锁令牌** + `fast-check` 并发模型检验 + Web TanStack Query 化 + 拆分上帝文件与 `.py` 门禁 | • 沙箱启动 **`23.5s → 0.12s~0.22s`（105×~195×）**<br>• Finding 计算与控制面收敛 **`>100×`**<br>• 单位 Token 确认产出 **`20×~100×+`**<br>• 结构性 Bug 逃逸率下降 **`20×~100×`** |

---

## 5. 量化验证体系与不可妥协红线

### 5.1 分层验证矩阵

1. **目标 A（数据面、收敛与 Token 经济性）**：
   - **数据面微基准与 PG 压测**：复用既有 `pnpm ci:probe:project-finding-features`、`pnpm ci:probe:project-finding-candidates`、`pnpm ci:probe:project-finding-lexical`、`pnpm ci:probe:project-finding-queue`，并补齐 `runFindingResearch`、`processStrongRelationBatch`、`readCanvasStrongRelations`、`GET /findings/:id/duplicates` 在 `1k / 10k / 100k` 规模的 `EXPLAIN (ANALYZE, BUFFERS)` 对比，硬断言 **100% 聚类与排序逐位等价（`exactDiffs = 0`）**。
   - **收敛闭环仿真压测**：在隔离 PG + `AGENT_MODE=fake` 上回放「单画布 15 条安全 Finding（含 5 条重复）」夹具，验收总沙箱启动数（`62 → ≤6`）、关键路径串行波次（`32 → ≤3`）、总墙钟时间与 PG 顺序扫描增量。
   - **Token 与独立模型质量**：离线脚本验证各角色静态字节与跨轮最长公共前缀占比（LCP ≥ 90%）；真实模型确认率与单位 Token 产出必须按 [`agent-harness/knowledge-live/STUDY.md`](../agent-harness/knowledge-live/STUDY.md) 冻结留出集协议独立评测，不得以工程单测替代质量证明。
   - **跨任务项目历史复用验收（`#1790` / A-T4）**：① `search_project_knowledge` 传入空格分隔的中英文多词 `query`（如 `"project-a web pre-auth 敏感信息"`）能按词项召回匹配项目 Memory，并保持游标与权限/版本适用性过滤不退化；② `buildKnowledgeSearchNote` 返回字段指引与 `ReadProjectKnowledgePayload`（`item_ref` / `version` / `expected_hash`）单测强对齐防回归；③ `list_shared_assets` 支持多词 `query` 词项召回且未分类 `origin="agent"` 资产不被默认提示误导漏检；④ 项目存在历史 Finding / Memory / Shared Assets 时，`hub_reason` 首轮（`user_task`）显式感知有界历史计数并引导「先查后派」，不突破既有权限隔离、盲审隔离与可信内核边界。
2. **目标 B（镜像与沙箱启动速度）**：
   - 在同构资源限制环境（6 vCPU / 8 GiB RAM）连续 50 次冷/热启动 `deepsonar-base` 与 `deepsonar-audit`（带 50 MB 共享资产与 5 个 Skill），记录全分段毫秒直方图，目标端到端 `Claim → CLI Ready` **p50 < 250 ms、p99 < 500 ms**。
   - 安全隔离必过项：热池借出前零凭据/零业务文件、借出后 100% 销毁无残留、`cap_drop=ALL`、`no_new_privileges=true`、只读 `/proc/mounts`、`restricted` 出网物理阻断、`effect=unknown` 严禁自动重放。
3. **目标 C（项目 Bug 率下降）**：
   - 静态与编译硬门：`allowlist = 0`、`ghost_tests = 0`、`as unknown as < 20`、手写契约行数 = 0、6 大表 `write-inventory` 100% 覆盖、违规锁序用例在 `tsc --noEmit` 阶段必败、`pnpm audit:dead-code` 全绿。
   - 并发模型检验：每次 PR 运行 ≥10,000 步 `fast-check` 随机交错测试（叠加随机 `40P01`、网络断连、迟到回调与取消竞态），断言零死锁、零非法终态、零孤儿阻塞。
   - 长期北极星跟踪（按版本周期实测，不以单次 CI 代替）：每 100 次提交的 `fix` 占比（基线 `43.1% → <5% → <1%`）、月度 Bug Issue 占比（基线 `60.2% → <5% → <1%`）与生产非用户取消 Attempt 失败率（基线 `43.3% → <0.5%`）。

### 5.2 不可妥协的二阶风险与强制护栏

| 架构变更 | 潜在二阶/三阶风险 | 强制护栏（零妥协） |
| --- | --- | --- |
| **无凭据纯净预热池（`SandboxPool`）** | 脏容器回池会造成跨项目凭据/数据泄漏；镜像升级后借出旧 digest | 严禁回收已借出容器（强制单次消费即焚）；严格按不可变 `image_digest + network_mode + limits` 建桶，渠道更新立即清空旧桶；预热态绝不接触任何 Token 或项目卷 |
| **Batch Review / Test 合并验证** | 单批过多 Finding 上下文过长可能引入确认偏误或互相干扰 | 单批硬限 $K \le 5$ 且严格盲审（只传冻结主题与事实证据，不传 maker 自述）；`review` 与 `test` 仍为两个独立 Job 满足 `r.job_id !== t.job_id` |
| **托管确定性 PoC Verifier** | 恶意或失控 PoC 消耗宿主机资源或越过目标授权范围 | 仅在目标授权 grant 有效且受冻结 `cpu/memory/pids/timeout` 约束的纯净沙箱运行；执行器归属可信内核，只采信真实退出码、观测响应与 CAS 留存字节 |
| **同步 `finding-research` 降维** | 若彻底异步，紧随 `emit_finding` 的查询可能短暂读不到去重簇 | 同步路径执行亚毫秒倒排查重只写本条归属（实测 `0.025 ms`），全局优先级重排异步批处理，兼顾即时可见性与零全表写锁 |
| **跨任务项目历史复用注入（`#1790` / A-T4）** | 若首轮直接灌注全量历史 Finding/Memory/共享资产正文，会撑爆 Hub 上下文与前缀缓存，或向盲审角色泄露 maker 自述 | 首轮仅向 `hub_reason`（`user_task` 入口）注入**有界项目历史计数与「先查后派」指引**，绝不内联历史全文；具体条目仍由 Agent 经受治理控制面按需分页检索；Verify 与独立复核/测试盲审角色严格保持冻结主题与事实证据隔离，不突破项目隔离与可信内核边界 |
| **强类型 SQL 与状态机迁移** | 一次性重写造成长期大分支合并阻塞与大面积回归 | 遵循 [AGENTS.md](../AGENTS.md) 不向后兼容与删除优先原则，按热点领域分波替换并同 PR 清理旧路径，严禁留双写 shim |

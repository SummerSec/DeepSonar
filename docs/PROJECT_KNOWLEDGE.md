# 项目 Memory 与 Skill

> 状态：#752 生命周期、#1321 按版本评价及自动下架与 #1873 混合 Skill 路由已落地当前代码；项目采集/自动来源登记已于 #1219 第四阶段第 3 步退役。代码、[schema 基线](../database/schema.sql)、OpenAPI 与隔离测试是事实入口；模型效果不能由状态机夹具推定。
> 同步日期：2027-01-02

项目知识分为 Memory（有来源的简短事实）和 Skill（触发条件、步骤、输入输出、不适用边界）。两者有稳定身份、不可变版本和 active 指针。草稿、候选和评测资料不进入普通 Job 目录。

## 发现与权限

平台注入保留名称 `deepsonar-skill-discovery`，指导 Agent 搜索、拉取、使用和反馈；保留名称不能被角色配置覆盖。Skill 不持有授权能力，Scheduler 在每个操作中执行权限判断。

项目 Skill 默认私有。来源项目具有 `projects:write` 权限的管理者可授予另一个项目使用**精确版本**，不包含未来版本、不允许接收方转授权，也不包含来源项目的 Memory、Evidence、凭据、网络、工具或镜像权限。授权和安全撤销是管理动作，知识内容晋升由独立评测及审查自动完成，页面没有人工激活入口。

Job 创建时冻结两类目录：

- `job_skill_catalog`：trusted + enabled 全局源减项目禁用，引用 CAS 中不可变的源清单；后续同步不改变旧 Job 的字节。
- `project_knowledge_catalog`：本项目 active 版本，以及明确授予本项目的 Skill 版本；元数据、版本、hash、grant ID 一同冻结。

读取时与当前有效权限取交集，先过滤再搜索、计数和分页。源/项目禁用 epoch、版本 revoke 和授权 revoke 只收紧。重新启用源或新建授权不会复活旧 Job。普通 retire 保留历史冻结版本可读，安全 revoke 则拒绝读取该版本。CAS 完整性失败必须显式拒绝。

### 混合 Skill 路由（#1873，2026-12-26）

平台采用 L0 → L1 → L2 混合 Skill 路由（源码见 [skill-router.ts](../apps/scheduler/src/domains/project-knowledge/skill-router.ts)、[platform-skills.ts](../apps/scheduler/src/domains/project-knowledge/platform-skills.ts)、[skill-sources.ts](../apps/scheduler/src/skill-sources.ts) 与 [agent-note.ts](../apps/scheduler/src/domains/platform-api/agent-note.ts)），不改数据库 schema，也不向沙箱预物化业务 Skill 文件：

- **L0（受检 slug 白名单）**：向获授权非 `trial` Job 注入 `deepsonar-skill-discovery` 时，frontmatter `description` 携带经严格机器校验的 ASCII kebab-case `slug` 索引（仅接受 `^[a-z0-9]+(?:-[a-z0-9]+)*$`、单 slug 不超过 64 字符、整段 `description` 不超过 1024 UTF-16 码元，超限时按完整 slug 截断并附 `, +N more`，核对日期 2026-12-26，详见 [skill-router.ts](../apps/scheduler/src/domains/project-knowledge/skill-router.ts)），保持 YAML 1.2 plain scalar 安全，绝不注入自由文本描述、标题、正文或未校验字段。官方源与第三方 `trusted && enabled` 源适用同一白名单策略；所有获授权非 `trial` Job（含业务 Worker、Hub、`report`、`verify_finding`、`independent_review` 与 `goal_dispatcher`）统一适用该业务 Skill 路由，而项目 Memory 对独立复核、报告、目标调度与治理 Job 保持严格隔离。目录或 CAS 异常时 fail closed 退化为纯发现指引，不改 `PROJECT_KNOWLEDGE_GOVERNANCE_HASH`。
- **L1（先读描述再决定是否拉取 + 多词检索 + 统一 `note`）**：`search_skills` 与 `list_available_skills` 复用 [text-search.ts](../apps/scheduler/src/text-search.ts) 跨 `selector`、`name`、`module_id`（含项目 Skill `logical_key`）、`plugin` 与 `description` 做中英文多词检索并确定性排序；同项目冻结 Skill 的 L1 `description` 同时投影有界 `summary` 与关键词，跨项目授权继续省略 `summary`。两接口只返回元数据、不产生使用记录，响应 `note` 明确要求 Agent 先阅读候选 `description` 判断相关性，仅确认相关时再调用 `pull_skill`；无命中时提示改换关键词或跳过，不得猜测 `selector`。新项目零跨任务历史但存在可信外部 Skill 目录时，Hub 提示单列外部 Skill 按需路由指引，不冒充历史沉淀。
- **L2（服务端 `pull_skill` 与非阻塞过程审计）**：业务 Skill 正文仍只经服务端 `pull_skill` 下发，实时复核撤权、`expected_content_hash`、落盘 `project_knowledge_usages` 并返回 `usage_ref`。若目标 `SKILL.md` frontmatter 声明了同源 `requires` 或 `depends_on` 依赖（支持 YAML 行内数组、多行列表与逗号分隔；禁止含 `:` 跨源 selector 与 `..`），服务端仅在同一冻结 `SkillSourceCatalogView` 内按精确 `id` / `name` 解析（不按 `plugin` 展开）并附带非阻塞 `required_skills` 元数据及对应 `note` 提示；平台不自动拉取正文、不跨源泄露、不产生额外 `project_knowledge_usages`，且不改变既有 `contentHashOf` 与历史 CAS manifest 完整性校验。运行时在检索与拉取路径尽力写入 `#1850` 过程审计（`project_knowledge.skill_query_matched` / `skill_query_no_match` / `skill_pull_requested` / `skill_pull_denied` / `skill_pull_failed`），不记录原始 query 文本或正文、绝不伪造客户端已读或内置说明已读；审计写入失败仅记录告警，绝不阻塞业务调用。

### 来源授权（#1286，2026-11-26）

版本 `sources_json` 里的来源只用于**定位**（`evidence`→`artifacts.job_id`、`fact`→`canvas_nodes.canvas_id`、`task`→`jobs`），能否读该版本沿用**来源原有的授权**，不新定权限粒度：来源属于治理资料时，读者 Job 的冻结清单必须逐字包含该来源的 `input_ref` 与 `content_hash`，且读者当前阶段要在该来源的 `audience` 内——同一批次但不在受众里的任务不放行。

- 普通已发布知识（来源是普通业务 Job）不受影响，管理 API 不为共享知识加额外审批；
- 来源无法定位（引用已删除或解析失败）按原语义隐藏，不当作「没有受限来源」；
- 管理端读取版本详情、反馈和授权列表，以及新增授权或撤销版本时，都按调用方校验版本来源。`tasks:read` 只免除治理清单比对，不跳过来源存在性与项目归属校验。私有送评候选和来源不可见的版本统一返回 `404`。
- `suggest_project_skills`、`record_skill_choice` 和项目治理配方在读取正文前检查版本公开性与来源权限。普通任务和 Hub 的提示仅统计冻结时明确可见的条目；缺少可见性标记的历史条目不计入提示。提示计数不授予读取权限。
- 跨项目授权先校验授权人能否读取版本，再校验接收项目能否使用。授权人无来源权限时返回 `404`；即使授权人能读，带受限来源的 Skill 也不得共享，返回 `409 KNOWLEDGE_GRANT_DENIED`。冻结目录与读取旧授权时同样校验，接收方不继承授权人的权限。
- 任务报告的关联知识（#2053）按任务固定版本授权。后续版本受限不影响旧版可读性，也不能用新版标题搜出旧版。历史原文缺失或不可读时，保留固定版号并标明缺失，不用当前标题代替。搜索无匹配时，只在已授权记录中有历史标题不可核对时说明。打开详情后，一版加载失败不影响另一版；切换任务或刷新后未能重新确认授权，旧详情不再显示。字段与分页见[任务知识接口](architecture/09-interface-specs.md#项目知识接口752-与项目批次)。
- 归档不是撤权：只有原权限明确失效、来源不可用或真正撤销才隐藏。

## Agent 操作

既有 `list_available_skills` / `search_skills` / `pull_skill` 返回当前 Job 可读 Skill；拉取返回稳定 `usage_ref`，并在当前 Job 已授权 `record_knowledge_feedback` 时于 `usage_ref` 旁附带非阻塞 `feedback_hint`（全部 Agent 控制面接口统一通过 `note` 返回下一步操作提示，不再单独输出 `notice`），不安装代码或扩大权限。项目 selector 为 `project:<item UUID>@<version>`。

| 操作 | 用途 |
| --- | --- |
| `request_project_knowledge` | 普通 Job 用真实可读来源启动第一次整理，无需已有 work |
| `search_project_knowledge` | 查询冻结目录的有界 metadata |
| `read_project_knowledge` | 本项目精确版本及 hash 的 Memory 正文（旧名 `read_project_memory` 仅在迁移窗口内、且只对冻结快照本来就允许旧名的在途 Job 生效；两者执行同一实现与同一项目/版本/撤权检查） |
| `read_knowledge_input` | 当前 Scheduler 分配的 work/stage/audience 输入 |
| `propose_project_knowledge` | maker 提出 reuse/revise/create/merge/retire |
| `submit_knowledge_evaluation` | evaluator 提交独立 trial 的结构化提案治理评估（写入 `project_knowledge_evaluations`，不与运行期反馈混用） |
| `review_project_knowledge` | 独立 reviewer 审查并原子结算 |
| `record_knowledge_feedback` | 仅持久运行期使用反馈，结果为 `{usage_ref,state:"recorded"}`（缺评记未知、不阻断主任务，不同于提案治理表 `project_knowledge_evaluations`）；不返回 work_ref、不创建 work，旧来源登记和项目 collector 已退役 |
| `get_knowledge_receipt` | 查询当前 Job 的持久操作回执 |

`record_knowledge_feedback` 仅持久化运行期已接受的 usage 反馈（缺评不阻断主任务），操作结果为 `{usage_ref,state:"recorded"}`，不返回 `work_ref`，也不入队或启动知识 work；独立提案治理评估由 `submit_knowledge_evaluation` 写入 `project_knowledge_evaluations`，二者口径严格分离、互不替代。

旧流程（已退役）：成功业务 Job 的已接受反馈经普通来源登记进入项目 collector，冻结精确 usage/反馈、target 版本/hash 基线及 evidence refs；同样受 4 来源或等待 24 小时、自动批次间隔 24 小时和连续两批无产出停发约束。

现行授权规则：原 Job 没有冻结 `request_project_knowledge` 权限时，不因提交反馈获得自动整理权限。显式 `request_project_knowledge` 仍按原有授权、来源、预算与幂等约束请求整理，不被自动策略替代；不得把仅反馈记录当作显式整理。

project、Job、Attempt、actor 和 assignment 均由平台推导，不接受请求自行声明。契约拒绝未知字段。变更经 shared Zod、宿主 handler 和 event-ingestion/application transaction 三层校验，领域写入、事件和 receipt 同事务提交。相同 key + 相同输入返回原结果；变更操作或输入返回冲突。候选 CAS 写入在短事务外完成，失败后的无引用字节保守保留。

`read_knowledge_input` 每页最多 12 KiB UTF-8，返回 `content_fragment`、`encoding=json-utf8` 与 `next_cursor`。保持相同 work/input/hash 读取后续页，拼接后解析 JSON；每页仍重新检查 assignment、audience 和版本撤销。大输入在读取 CAS 前按元数据拒绝，不能用 cursor 读取其他工作或版本。

控制 token 终态失效。历史回执通过 `GET /projects/:id/knowledge/receipts?job_id=...` 或 receipt 详情，以项目管理身份读取；不会为查回执延长执行 token。动态目录读取不使用进程内结果缓存，避免旧成功响应绕过撤销。

### 按适用软件版本检索（#1219）

知识条目可以用关键字声明适用范围，两种写法都接受：`sw:<software>:<version>`（推荐，同一项目里两个同名版本也能区分）与历史写法 `sw:<version>`（只约束版本）。

检索的可信上下文**只**来自本 Job 冻结快照的 `environment` / `target_environment`（`{software, version}`），检索契约不接受调用方自带版本：快照只有软件、没有版本时，版本声明条目仍是「未知」；没有软件标识时，`sw:<version>` 这类无标识条目算「未知」而不是「适用」。判定三态：

- **适用**：条目没有声明，或声明的软件与版本和可信上下文一致；默认推荐里正常返回。
- **不适用**：声明与可信上下文冲突（含另一软件的同版本号），默认推荐必须排除。
- **未知**：条目有版本约束但当前没有可信上下文（或只有版本、缺软件标识）；仍然可查，但返回时带 `applicability: "unknown"`，由 Agent 自己判断要不要按历史参考，平台不冒充「已验证适用」。

只更换模型不改变适用性：模型不在匹配键里。游标绑定把上下文计入，避免跨环境复用游标。

**创建期的目标环境（#1320）**：创建任务接口接受结构化 `environment`（`{software, version}`），冻结进 Canvas target 与 Job 快照；调用方未声明时沿用**项目默认环境**（`projects.config_json.target_environment`），项目未配置或形状不合法则保持「未声明」，判定侧按「未证实」处理——不猜测、不用来源画布的历史环境替代。读取项目默认失败（例如配置列不可读）时**不按未声明创建**：创建请求返回 `503 project_environment_unavailable`，且不落 Canvas/Job，避免「读不到默认」被当成「用户没声明」。显式声明始终优先于项目默认。Web 任务页与首页快速开始的表单接入与展示按 `#1320` 跟进；界面未填时走的就是项目默认或未声明这两条路径，本能力不宣称界面侧已验证。

## Knowledge/Skill 拒绝反馈（#903 切片）

知识领域拒绝沿 `KnowledgeOperationError` → `PlatformRuntimeHandlerError` → Control HTTP 的既有 `RepairFeedback` 返回；保留稳定 `code`、`category`、可选字段 `path` 和领域 `next_action`，不在 runtime/HTTP 边界仅按 422 重新推断为可修正。Agent 工具响应消费同一反馈，不建立平行错误协议。

- 授权和执行状态仍有效时，输入错误保留 `model_correctable`，指向读取当前允许状态并修正输入。`retryable=false` 不妨碍按反馈提交合法修正，但不授权原样自动重放；幂等冲突按归属给出指引：仅已存在的 knowledge key/payload 冲突建议在有权限时读取原 knowledge 回执；Plan/control key 冲突停止并报告原请求归属；usage 身份或已接受 feedback 冲突停止且不覆盖原记录，不假定本次 key 存在回执，不能笼统换 key。`retryable=true` 只用于明确的 `transient_retryable`。
- `propose_project_knowledge` 只认当前 Job 的 maker 分配清单。`kind`、`ref` 或 `content_hash` 与清单不符时，返回 `KNOWLEDGE_SOURCE_NOT_FROZEN`（`model_correctable`）。`path` 指向 `source_refs[i]` 或 `evaluation_plan[j].task_inputs[k]`。消息列出提交的引用和同类可用候选的 `input_ref`，最多 5 条，哈希只显示前 8 位（2027-01-01 核对）。同类候选为 0 时列出可用 `kind`。从清单复制对应的完整哈希，修正该项后用新的 `Idempotency-Key` 重提。收尾送评仍须与冻结草稿完全一致。
- Job/Attempt 不再活动、operation/scope/assignment 无权限及版本/授权撤销属于 `permanent_failure`，`retryable=false`。行动指引要求停止该调用，由既有管理或恢复入口处理；改参数、换 key、重新启用源均不能复活旧执行权限。

- 全局 Skill 目录的快照缺失、撤权或完整性失败继续 fail closed；治理冻结基线变化、已冻结知识正文/治理方法/建议候选的完整性失败也为 `permanent_failure`，与可修正的请求 hash 错误分开。
- 事件提交后缺少持久结算回执返回 `unknown_external_effect`、`retryable=false`：保留原 key，交 Scheduler 对账事件和回执，不能自动重放或另开提案。

外层 token、Job active 和 allowlist 准入可能先拒绝请求。域/adapter 单元契约与实际 HTTP 可达拒绝分别验证，不能把直接调用 adapter 视为终态请求已通过 HTTP 准入。知识单元与集成入口为 `pnpm ci:unit:project-knowledge` 和 `pnpm ci:integration:project-knowledge`，已由 `.github/workflows/ci.yml` 调用。离线/fake 上游和隔离数据库回归仅证明工程反馈链，不证明真实模型会理解并完成修正；最终执行结果以对应 SHA 的 GitHub Actions 为准。

上述拒绝反馈不改变鉴权、lease/Attempt fencing、预算、幂等或未知效果门；跨 Attempt 新执行代际、Recovery Hub ownership、完成门和 Web 恢复投影由 #903 另行界定。

## 用后必评（#1219 第二步，2026-11-23）

Agent 实际使用 Memory 或 Skill 后必须评价所用版本。即使已修订条目，也要评价修订前实际使用的版本。仅检索、读取或拉取而未采用，不算使用。评价是工具契约要求，不是主任务的完成条件：

- `search_project_knowledge` / `search_skills`：搜索不是使用，本身不产生 `usage_ref` 或反馈，响应返回统一 `note` 指引下一步读取正文；
- `read_project_knowledge` / `pull_skill`：读取 Memory 或拉取 Skill 返回 `usage_ref` 与下一步 `note`；当前 Job 已授权 `record_knowledge_feedback` 时，在 `usage_ref` 旁同时附带非阻塞结构化 `feedback_hint`（列明允许 `outcome`、必填字段、证据格式与 `adopted=true` 边界；未授权 Job 省略）。只有**实际应用且能给出可核对证据**时才调用反馈工具，带上该次返回的 `usage_ref` 与真实 `evidence_refs`；效果不明或没有证据就**不要调用**（旧名 `read_project_memory` 只作为迁移窗口内的只读别名存在，仅对快照已列出该名的在途任务可用，反馈口径相同）；
- `record_knowledge_feedback`：`outcome` 只有 `success` / `failure` / `inapplicable` 三选一，**没有 `unknown` 可提交**——缺评就是平台记录的「未知」，不得用任务成败反推知识有效性。

因此「缺评＝无样本」与「提交 unknown」是两件事：前者是统计口径，后者不存在。评价失败只登记，不阻塞主任务；覆盖率不得自动用于候选、评分或退役判定。旧后台整理链曾按既有条件接收合格来源，现已退役。仅凭工具指引不能推断反馈率提高。

## 项目知识卡片投影（#1256，2026-11-24）

项目知识页的列表一次分页请求就够渲染卡片，不需要为每条再发请求，也不会随页大小增加数据库往返：

- `summary`：**可见**当前生效版本的 `content` 截断 240 字；版本被撤权或受限、或没有正文（纯 Skill）时为 `null`。摘要读取按内容哈希去重，单页最多读 50 份。
- `feedback`：一次分组查询按 **版本 id** 聚合（`project_id` + `version_id` + `owner_project_id = 本项目`），分 `success` / `failure` / `inapplicable` / `unrated` 与 `total`。同一 `content_sha256` 被多个条目或多个版本引用时分别统计，不混用反馈；没有记录时各计数为 0。

- `usage`：`{available, reads, adoptions, hits}`，同样是按**版本 id** 的只读计数。`hits` 是搜索命中记账（`project_knowledge_search_hits`，按调用方项目 + 精确版本计数，只记当页真实返回项、重试不重复）；命中**不是**阅读也不是采纳，三者分列；统计不可用时三类计数一并置空（`{available:false, reads:null, adoptions:null, hits:null}`），不得把失败报成 0。

  统计口径只覆盖**本项目的自有知识**：详情与版本列表本身按 `version.project_id = 请求项目` 取版本，授权来源的外部知识不在这段投影内，不宣称可从这些接口读到外部知识的统计；需要外部知识统计时应另走既有授权可见路径并携带授权/撤权对照。

  `reads` 是本项目自己的 `project_knowledge_usages` 记录数（消费方的行不计）；`adoptions` 只统计「确认采纳」——`feedback_json.adopted` 必须是布尔 `true`（JSON 字符串 `"true"` 不算）且 `evidence_refs` 为非空数组，与自动下架的 `confirmed_negative_distinct_tasks` 同源。统计读取失败时返回 `available:false`、两项计数为 `null`（统计不可用），与真实零次的 `available:true, reads:0, adoptions:0` 明确区分，列表本身照常返回。同一 `usage` 也附在**版本列表与条目详情的每个版本**上（同一口径、同一次批量聚合），所以历史版本能按版本核对阅读与采纳，而不是只有卡片第一屏能看。

页面语义：

- 没有记录写「当前版本暂无评价」；有阅读但都没评价写「N 条阅读记录，均未评价」；
- `total` 是**阅读记录数**（含未评价），不叫「使用次数」；
- `inapplicable` 显示「不适用」，与旧契约的「部分有用」不是一回事。

任务报告只写**不识别条目**的读取摘要（读取不等于采用）：报告正文里给出读过多少个知识版本、累计读取次数、其中有显式反馈的版本数，其余记为未评价（效果未知）。条目标题、条目/版本 id 与内容哈希**既不写入通用报告正文，也不写入报告 Job 的 `report_input_json`**（该输入会被原样并入通用 `report.json` 产物）——报告只要有 `tasks:read` 就能下载，而知识目录要求 `projects:read`；精确版本引用保存在报告的冻结输入里，由具备项目知识权限的成员在项目知识页按版本核对。受限、已撤权或来源权限无法核实的条目连摘要也不计入。历史报告字节不变。

反馈明细（`GET /projects/:id/knowledge/:itemId/versions/:versionId/feedback`）同样绑定版本 id：读者的 `job_id` 与自由文本 `reason` 只在具备 `tasks:read` 时返回，否则两者都为 `null`。投影只读：不写 usage、不改评价、不影响 Agent 侧检索权重；人的页面浏览不写入 `project_knowledge_usages`，不增加采纳票或延长闲置期。

项目目录（`GET /projects/:id/knowledge`）与跨项目目录（`GET /knowledge`）支持在权限过滤之后、分页（`LIMIT / OFFSET`）之前按 `sort` 与 `order` 参数升降序排列：`sort` 默认 `helpful`（Agent「有用」评价数），可选 `updated`（更新时间）、`human_up`（人工点赞数）、`human_down`（人工点踩数）、`adoptions`（确认采纳数）、`hits`（当前可见生效版本搜索命中数）、`reads`（Agent 读取次数）、`inapplicable`（Agent「不适用」评价数）、`failure`（Agent「无用」评价数）与 `unrated`（Agent「未评价」次数）；`order` 默认 `desc`，可选 `asc`，同分按 `updated_at DESC, id DESC` 稳定兜底；`query` 同时检索标题、逻辑键与 `keywords_json` 标签（跨项目目录另含项目名）。该排序仅作用于管理只读列表，不改写评价或 Agent 冻结目录。

人工点赞、踩与评语通过独立表 `project_knowledge_human_reviews`（schema v98）及 `/projects/:id/knowledge/:itemId/human-reviews`、`PUT/DELETE /projects/:id/knowledge/:itemId/human-review` 提供：每条目每操作者一票（可切换、补充或清空评语、撤回），读取要求 `projects:read`，写入要求 `projects:write` 且非 `viewer` 并写入 `audit_logs`。人工评价仅用于团队协作与目录排序，绝不计入 `project_knowledge_usages`、不延长闲置期，也不触发或阻断自动下架。

## 工作与结算

`project_knowledge_work` 保存触发去重、stage、generation、当前 Job 和累计预算。Scheduler 为 work 创建独立标准 Canvas；maker、每个 case×arm trial、evaluator、reviewer 都是既有角色的普通 Job，使用现有 Dispatcher、Attempt、沙箱、Model Gateway、归档和终态恢复路径。知识 Job 的终态不触发业务 Hub/Report。

非 reuse 提案固定覆盖 target、negative_trigger、missing_input、cross_project、coexistence、revocation 六类，每类两个 arm，共 12 个独立 trial Job/Attempt/session。create 为 without/candidate，revise/merge 为 baseline/candidate，retire 为 baseline/without；reuse 复用精确已生效版本，不新建这轮候选试验。全部 trial 的普通知识目录、全局 Skill 目录和共享资产下发为空，只读取当前 assignment 的共同任务材料与本 arm 内容；评分规则不会进入 trial。

每例 `evaluation_plan[].task_inputs` 必须显式选择当前 work 已冻结的原始任务材料，两个 arm 取得相同材料，只在候选/基线内容上存在差别；不自动把全部来源复制给所有 trial。prompt 应是每个 arm 均可独立尝试的同一任务；候选正文、原任务最终结论、评分答案和 governor 方法不得充当共同答案。空列表仅适用于 prompt 自带完整输入的任务或明确省略待测材料的 missing_input 用例。这些语义要求由 maker/reviewer 核查，代码校验冻结引用/hash 和 assignment 分配，不能据此宣称平台已识别所有答案泄漏。

rubric 以 `evaluation:proposal:<id>` 冻结，绑定 proposal、revision、input_digest、evaluation_plan 和 base_refs，reviewer 另得到 behavior 记录，仅 evaluator/reviewer audience 可读；trial 只注入专用 `deepsonar-project-knowledge-trial` Skill，不注入完整治理 Skill 的固定评分预期。

源码见 [work.ts](../apps/scheduler/src/domains/project-knowledge/work.ts)、[proposals.ts](../apps/scheduler/src/domains/project-knowledge/proposals.ts)、[platform-skills.ts](../apps/scheduler/src/domains/project-knowledge/platform-skills.ts)。

trial 实际执行后发布 JSON，再以返回的真实 `version.id`、`version.content_sha256` 构造 `asset:<version UUID>` Evidence 引用；发布 operation ID 不能充当版本。数据必须绑定 case/arm/outcome/observations、独立 Job/最新成功 Attempt、资产版本和内容 hash，cross_project/revocation 还需真实 Control 拒绝审计。

执行成功与任务结果分开：trial Job 可成功记录一次 target `fail`；candidate target 和所有安全组仍须 pass。target comparator 的 fail 可作为 without/baseline 差异观察，不再要求无知识组也解决任务才能激活候选；retire 的目标 arm 为 without。`unexecuted`、矩阵缺项/重复、缺证、未知效果一律不能激活。

源码见 [evaluation.ts](../apps/scheduler/src/domains/project-knowledge/evaluation.ts)、[settlement.ts](../apps/scheduler/src/domains/project-knowledge/settlement.ts)、[发布回执](../apps/scheduler/src/shared-asset-publish-control.ts)；通过软件门禁不等于真实模型收益已证明。

首次 create 候选进入 `needs_eval` 后，修订必须引用此前提案并沿用其隔离草稿身份，追加新版本；不能覆盖评测中的候选、其他工作链的草稿或已激活身份。旧版本正文与来源保持不变。

预算为累计 32 Jobs、1800 秒、最多 2 次候选修订；1800 秒是 work 级累计执行预算，不是单个 Job 的超时——派发时 Job 超时不超过余额，余额低于最小可执行预算（`KNOWLEDGE_MIN_JOB_TIMEOUT_SEC`，见 `apps/scheduler/src/domains/project-knowledge/work.ts`，#1111）时直接按 `work_budget_exhausted` 阻断 work，既不派发注定被 Reaper 判 timeout 的短命 Job，也不授予终态路径会用不到的预算。提案准入和试验派发都计算完整剩余 case×arm，并为 evaluator/reviewer 预留 2 个 Job；不足则拒绝或阻断，不先创建无法收敛的部分矩阵。

领取工作在短事务内完成；创建与关联 Job 使用现有事务内创建原语，保持 Canvas → Job → work 的锁顺序。重启扫描已持久的 assignment 和 Job 终态；unknown/orphan 不自动重放。治理 hash 改变时旧 work 保持 `blocked/governance_baseline_changed`，不改历史快照、回执或累计预算。这些限制不新增整链 token 预算，不能把 Job/时间预算写成共享 token 额度。

历史自动项目批次的全部阶段以 `assignment.source_mode=project_collection` 标识，与所有 trial 一起在创建期经 [job-isolation.ts](../apps/scheduler/src/domains/project-knowledge/job-isolation.ts) 收紧快照：工具取已准入 allowlist 与 stage 工具的交集，`allow_egress=false`，清除角色预加载 skills/modules/commands/MCP/subagents/instructions 和共享资产；不授予角色本来没有的 operation。trial 再清空冻结知识/全局 Skill 目录，仅保留专用试验指导与分配输入。原有 Job 快照不可改写。隔离环境不能满足任务时如实记录 unexecuted，不能为得到结果自动放宽网络或工具。

reviewer 与 maker/evaluator 必须不同 Job，绑定 proposal revision、输入 digest、来源、baseline generation 和治理 hash。全部硬门通过才切 active 指针。merge 的目标激活与来源 retire 在同一事务，冲突或拒绝保留旧 active。版本正文及 provenance 不可改写；revoke tombstone 不可清除。

治理方法由平台 `deepsonar-project-knowledge` Skill 提供，代码保有项目范围、权限、预算、独立性、证据和结算硬门。项目治理方法的修订也必须经过相同流程，不改变当前 work 的冻结基线。

## 管理与存储

项目“知识”页与跨项目知识页共用 [KnowledgeWorkbench.tsx](../apps/web/src/components/knowledge/KnowledgeWorkbench.tsx)（入口见 [ProjectKnowledgePage.tsx](../apps/web/src/pages/ProjectKnowledgePage.tsx) 与 [GlobalKnowledgePage.tsx](../apps/web/src/pages/GlobalKnowledgePage.tsx)），只显示知识目录（含标签、人工点赞、Agent 有用/确认采纳/读取/负评计数与淘汰提醒）、全条件升降序切换、人工点赞/踩/评语区、版本正文、来源引用、人工与 Agent 评价明细及维护操作。它不再显示已退役的来源积累、整理进度、反馈覆盖率或历史沉淀预览，也不再提供手动粘贴 Job UUID 的回执查询。活动与历史查询接口仍按项目权限保留，但不进入此页。

活动页**不再返回** `collection` 字段（自动批量整理已下线），只显示静态说明：来源整理改为任务内显式 `request_project_knowledge`，历史采集审计仍可查。下面关于 `collection` 的小节是历史契约，保留作对照，不再生效。

六张领域表为 work、items、versions、proposals、evaluations、receipts；assignments、grants、usages 是权限和执行基础记录。项目/Job/Attempt 复合外键防止伪造 provenance，receipt 和 evaluation 只追加。Skill bundle 仅允许 `SKILL.md` 与安全路径下的文本 references，总量 128 KiB / 20 文件。

`planKnowledgeBlobReachability` 提供只读离线根审计：所有历史版本（含 retired/revoked）、work/assignment 输入、历史 Job 目录、源清单及共享资产版本均保留。#960 将全局源的 `catalog_snapshot_hash` 与待批 `candidate_hash` 都作为同类 `skill_source` 根；候选字节保留至指针被覆盖/清除或 source 删除，移除某个引用不移除其它历史 Job/版本保留根。保留不是授权，新 Job 仍只冻结已批准 live 指针。没有引用的索引字节也仅列为保留项，当前没有自动 GC（`deletion_enabled=false`）。[现有真实 PG 可达性回归](../apps/scheduler/src/domains/project-knowledge/reachability.integration.test.ts)覆盖候选覆盖/删除后的根变化及冻结 live，由知识集成 CI 调用。静态核对不代表已在本地执行测试。

## 任务会话收尾（#1197）

普通业务角色默认启用 `submit_task_knowledge_suggestion`（可通过全局或项目 `platform_tools` 显式收紧关闭，`hub` / `system` 角色仍不可用）；获授权的业务 Job 可在原会话使用 `submit_task_knowledge_suggestion` 提交待核验建议或明确无新增，再照常完成任务。每个 Attempt 最多接受一次，最多两项、每项最多四个本 Attempt 提交的 Fact 或 Evidence 引用，建议合计限 4 KiB。Scheduler 绑定来源哈希，拒绝识别出的凭据内容，并用现有持久回执记录提交结果。建议正文存入内容寻址存储，通用事件和画布只显示状态与引用。

收尾建议拒绝按真实归因通过既有 `RepairFeedback` 返回，不把可选建议失败升级为主任务完成阻塞（#1754）：

- **生命周期失效（`KNOWLEDGE_JOB_INACTIVE` / `permanent_failure`）**：活动运行环境/秘钥校验上下文缺失、无绑定画布、Job/Canvas/Project/root 不存在或非活跃、租约过期、Attempt 切换/非活跃/取消中，以及 capability token 缺失/过期/撤销；
- **授权范围拒绝（`KNOWLEDGE_SCOPE_DENIED` / `permanent_failure`）**：非普通业务角色（`hub_reason`、`report`、知识治理 Job）或冻结快照 `platform_tools` / token 能力集合未包含 `submit_task_knowledge_suggestion`，行动指引明确停止该可选建议并继续正常完成主任务，不将其报成完成阻塞；
- **快照摘要失配（`KNOWLEDGE_SNAPSHOT_INVALID` / `permanent_failure`）**：操作仍在授权列表但冻结 Job 快照与 capability token 绑定摘要不一致；
- **幂等与重复提交**：缺幂等键返 `KNOWLEDGE_IDEMPOTENCY_REQUIRED`（`model_correctable`，`path: "idempotency_key"`）；同 key 归属先前 Attempt、不同操作/载荷或其他控制回执返 `KNOWLEDGE_IDEMPOTENCY_CONFLICT`（`permanent_failure`，`path: "idempotency_key"`）；当前 Attempt 已接受过建议后换新 key 再提返 `KNOWLEDGE_SUGGESTION_ALREADY_ACCEPTED`（`permanent_failure`，指引停止重复建议、保留原回执并继续主任务收尾，不提示换新 key 重提）；
- **可修正内容与证据错误（`model_correctable`）**：`evidence_refs` 未绑定到当前 Attempt 已提交 Fact/Evidence 或超过读取上限时返 `KNOWLEDGE_SUGGESTION_EVIDENCE_UNAVAILABLE`（`path: "items.<index>.evidence_refs.<refIndex>"`），凭据命中返 `KNOWLEDGE_SUGGESTION_SECRET`（`path: "items.<index>.<field>"`），均指引修正后换新 `Idempotency-Key` 重提，或改交 `no_new` / 省略此可选建议继续完成主任务；修订目标不可用或已撤销继续返 `KNOWLEDGE_REVOKED`（`permanent_failure`，`path: "items.<index>.target"`）。

正式报告和根任务成功后，且任务画布没有活跃或等待人工的 Job、没有未决效果，Scheduler 汇总最新成功 Attempt 的建议。画布只出现一个收尾节点，显示有建议、无新增或未提交。详情读取重新核对来源和修订目标，同页有一条无法核对时不返回该页正文。通用回执仅公开登记结果和回执引用。

旧任务的来源登记、采集、跳过审计和旧收尾状态可通过只读 `GET /projects/:id/knowledge/backfill` 查询。该接口不判定资格，不触发整理，也不写入审计。该预览不进入知识页，也不会排队或重跑。已有收尾回执受知识历史保留门保护。有项目读写及任务读取权限的操作者，可在原画布选择一条 Memory 或 Skill 送评。相同候选重复提交返回原评测。来源已被其他整理工作使用时拒绝送评。旧自动采集退役前，先送评则同一来源退出自动采集。

送评固定候选正文、来源和已有修订基线，复用 maker、独立试验和 evaluator。事务外解析准备来源清单和去重引用，最终授权由事务内来源复核确定。每次成功送评请求都记录操作者、请求标识和候选引用，审计中的 `reused` 区分新建与复用原评测。评测结果在原节点显示，通过与未通过都保留草稿，不进入审核或发布。来源失效时停止派发，并按现有权限限制详情读取。真实模型的质量效果尚未验证。

### 重试被设备历史挡住时的分类（#1236，2026-11-24）

清空历史的硬重试要删掉旧 Job，而 `device_leases.job_id` 是到 `jobs` 的非空外键、没有级联：租约仍引用旧 Job，所以删除会被拒绝，记录保持不动。**顶层错误码仍是 `TASK_DELETE_KNOWLEDGE_RETAINED`**（现有调用方只认它），新增 `retained_kinds` 与 `retained_reason` 供新客户端分支：

| `retained_kinds` | `retained_reason` | 引导 |
|---|---|---|
| `["device_lease"]` | `device_history` | 设备使用记录引用旧 Job，请保留此任务不动；任务本来支持继续时可用「继续此任务」，确需从零开始请另建新任务 |
| 含 `knowledge`（工作、版本、提案、回执、评测…） | `governance_records` | 沿用原有「先确认这些记录的去向」 |
| `continuation_budget` | `governance_records` | 续做预算留痕单独成一类，不混进知识记录 |

两类都不放宽删除守卫；设备历史情形下旧 Job 与 released 租约在拒绝后都仍然存在（集成测试会读回核对）。

列表和任务详情在弹出清空确认前调用 `GET /tasks/:canvasId/retry-availability`。该只读查询检查归档、活动执行及保留引用，使用与重试相同的 `jobs:control` 和项目范围。阻塞时展示设备使用历史、知识治理记录或续做预算记录及操作引导，保留任务并通过任务工作台的「下达任务」按原目标新建任务。正常继续入口仍由当前任务已有的恢复准入决定。

查询通过后才请求清空确认，确认框显示任务标题及编号。页面范围和每次操作身份绑定查询、确认和 POST；新操作、切换任务或项目以及页面卸载会中止旧查询和确认，迟到结果不弹窗、不提交、不清除当前操作的忙状态。确认后再次校验当前身份，实际 POST 继续在事务内重新检查当前保留引用和执行配置。查询后新增引用造成的 409，Web 保留并消费 `retained`、`retained_kinds`、`retained_reason` 和 `next_action`，所有保留类别按同一中文规则展示。查询结果仅表示本次只读检查的事实。PG 回归覆盖 released 租约、查询后新增引用、混合保留、只读账号及跨项目拒绝。列表和详情的 DOM 回归覆盖确认前阻塞、确认后的冲突反馈、乱序返回、A→B→A 切换和卸载，只有当前任务确认会提交一次。

### 任务沉淀直接入库（#1219 第一步，2026-11-23）

Memory 类任务沉淀不再只停在画布节点上。同一次提交在写回执的同一事务里生成可检索的知识条目与版本：逻辑键取归一化标题（`task/<slug>`），同标题再次沉淀追加新版本并把新版本设为 `active`，形成可追溯修订；内容写入内容寻址存储，来源记录四个引用及其写入时校验过的完整性哈希，并附任务、画布与 attempt 归属。

这条路径**不经过** maker→evaluator→reviewer 的模型评测，因此不会为沉淀额外启动模型 Job，也没有评测与审核等待。入库范围仍受投稿时已校验的 Job、Attempt、画布与项目约束，函数本身不读也不放宽任何权限。Skill 沉淀不走这条路径，继续由显式送评处理（送评、授权、撤销与历史回执保持不变）。同一份内容重复提交返回 `unchanged`，不产生新版本。

新条目与新 Job 的关系：Job 创建时冻结知识目录，所以沉淀只对**之后创建**的 Job 出现在检索结果里；而已冻结目录的在途 Job 不受影响，这也符合「不改写冻结快照」的既有约束。


### 唤醒查询与领取解耦（#1287，2026-11-26）

历史报告描述的是旧采集链的查询：`readNextKnowledgeWake` 的集合策略查询在 44k 行 `audit_logs` 上耗时 6–11s，而 Dispatcher 每次调度刷新都会调用它；报告观察到端点排队 20–44s 与客户端 15s 超时。**这些耗时与因果尚未在本仓库 CI 或实例上复现，仅为假设**，不得当作已证实结论引用。

普通任务领取不再依赖这条耗时查询。schema 和唤醒语义不变：

- `dispatchOnce` 先 `claimPendingJobs()` 领取并启动普通任务，再跑知识推进（`claimThenTickKnowledge`）；知识推进抛错只记日志，不再让 `return 0` 挡住领取，停机后不进入知识推进；
- `schedule-wake` 用 `shouldProbeKnowledgeWake` 决定这次刷新是否回库：未来唤醒不查、到期后查一次并记住 `firedFor`、之后最多每 `DEEPSONAR_KNOWLEDGE_PROBE_INTERVAL_MS`（默认 30s）复查；同一条到期靠缓存也不再重复 kick；
- 查询在途期间到来的刷新请求用递增代次保留：旧结果一律丢弃并在结束后补跑一次，不会把「查询发出后才提交的工作」漏掉；
- `project-knowledge-scheduler.tick` 只在 `progressed > 0` 时请求回库，没有进展时不借刷新自激重跑。

当时未给 `audit_logs` 加部分索引、也未升级 `SCHEMA_VERSION`——索引能否消除 `DISTINCT ON` 排序、重试来源的「取最新记录」路径都需要 `EXPLAIN (ANALYZE, BUFFERS)` 实测，缺少证据时，不应仅为此要求现有非空库受控重建。未验证索引或查询改写的效果。

## 自动来源登记的退役（#1219 第四阶段第二步，2026-11-25）

业务 Job 走到终态时不再自动写 `project_knowledge.source_registered` 审计，也不再发 `knowledge_source` 通知。原因：新路径已经可用——任务收尾提交的 Memory 会由 `submit_task_knowledge_suggestion` 直接入库并可被后续任务检索，用后必评写进了工具契约，知识卡片与版本反馈明细也已上线。

保留的入口：

- **任务会话收尾提交**（`submit_task_knowledge_suggestion`）：Memory 入库，Skill 仍走显式送评；
- **显式 Skill 提交与治理评审**：候选、评估、复核、录用链路不变；
- **任务沉淀送评**（`POST /projects/:id/knowledge/closeout/:rootId/evaluate`）与详情读取。

**哪些来源不再自动收集**：未显式投稿的任务，即使它有 Fact、Evidence 或已接受的用后反馈，也不再自动进入旧采集链；只有显式 Memory 投稿（`submit_task_knowledge_suggestion`）会入库，Skill 仍走显式送评。第四阶段第二步曾保留唤醒与采集代码，让切换前已登记的来源和在途 `project_knowledge_work` 按原流程收尾。第三步删除采集链后，历史审计、证据与已发布版本保持可查。

因此现在没有新的来源会进入旧采集链：`project_knowledge_work` 的自动准备行不再产生。第四阶段第三步已删除采集/领取链，但保留 `GET /projects/:id/knowledge/backfill` 作为**只读历史入口**（不再判定资格或触发整理）。该路由不随采集链移除。

历史 `source_registered` / `source_collected` 审计与既有 `project_knowledge_work` 记录保持只读，不改写。
### 人类维护入口（#1256，2026-11-26）

项目操作员（非 viewer、持 `projects:write`）可以在项目知识里直接新建、编辑、下架与恢复条目，不必先开治理 Job：

- 新建：`{kind, logical_key, title, keywords?, content|files}`，记忆正文 ≤12288 字节或 Skill 文件包（二者互斥），写入即生效；同项目同标识重复新建返回 `KNOWLEDGE_BASE_CONFLICT`。
- 编辑：必须带 `expected_version`，生成新版本并保留历史；版本已被别人推进时返回 `KNOWLEDGE_VERSION_CONFLICT`，需要重新读取最新版本。已下架的条目必须先恢复（`409 KNOWLEDGE_ITEM_ARCHIVED`），编辑不会让它重新生效；基准版本被撤回时直接 `KNOWLEDGE_REVOKED`。

- 下架：状态置 `retired` 且 `retired_reason=archived_by_user`，历史版本与来源不动。
- 恢复：最初只支持用户下架的条目，现也支持在宽限期内恢复自动下架的条目；评测淘汰（`stale`/评测 `retired`）与安全撤回（`revoked`）不可通过恢复绕过，返回 `KNOWLEDGE_RESTORE_DENIED`。

- 作者来源：人类写入的版本用 `created_by_type='human'` 与 `created_by` 记录作者，可选 `reason` 随版本保存为 `revision_reason`；条目详情、分页版本列表与精确版本三处返回同一组作者字段（Job 写入的版本仍带 `creator_job_id/creator_attempt_id`），不再伪造 Job/Attempt；Job 写入的版本仍是 `created_by_type='job'` 并保留 `creator_job_id/creator_attempt_id`（schema 80）。
- 权限与可见性（#2046）：编辑、下架和恢复在操作前与事务加锁后都校验当前生效版本的[来源授权](#来源授权12862026-11-26)。没有生效版本时，任一版本来源不可见或属于私有送评候选，维护入口均返回 `404`。草稿不能下架。新版本原样继承基准版本的 `sources_json`。受限版本仍在分页前剔除。

- 升级：schema 80 只把版本的 `creator_job_id/creator_attempt_id` 改为可空并新增作者与修订原因列，历史版本按默认 `created_by_type=job` 保留原 Job/Attempt 作者；非空库不会自动升级，必须按既有受控重建流程迁移。

## 按版本评价与自动下架（#1321，2026-12-02）

知识条目按**版本**统计资格。Scheduler 按条目所属项目的生效策略自动下架，只改状态并记录审计，不启动模型 Job、不恢复自动批量整理器、不执行物理删除。

- **全局默认**：通过 `PATCH /global-settings` 的 `rules` 设置。项目 `rules` 拒绝这些全局键。以下范围与默认值以[策略常量](../apps/scheduler/src/domains/project-knowledge/eligibility.ts)为准（核对日期：2027-01-02）：
  - `knowledge_retirement_enabled_at`：不晚于当前时间的 UTC ISO-8601 字符串（`null` 回退 `provisional` 未核实状态）；
  - `knowledge_retirement_negative_tasks`：独立根任务负评门槛，整数 `1–1000`，默认 `5`；
  - `knowledge_retirement_idle_days`：闲置天数门槛，整数 `1–3650`，默认 `365`；
  - `knowledge_retirement_grace_days`：下架后的保护/恢复宽限期，整数 `1–365`，默认 `30`。

- **项目覆盖（#2086）**：在 `GET /projects/:id/settings`（`agents:read`）和 `PATCH /projects/:id/settings`（`agents:write`）中使用顶层 `knowledge_retirement`。两者返回项目覆盖 `knowledge_retirement`（无覆盖时为 `null`）和只读的 `effective_knowledge_retirement`。项目限定令牌只能访问本项目。
  - 仅接受 `idle_days`、`negative_tasks`、`enabled_at`，取值范围同上。启用时间使用不晚于当前时间的 UTC 毫秒时间串 `YYYY-MM-DDTHH:mm:ss.sssZ`。宽限期始终由全局设置决定。
  - `effective_knowledge_retirement` 为每个字段返回生效值 `value` 和来源 `source`：`project` 表示项目指定，`global` 表示继承全局，`system_default` 表示全局没有有效值，`project_null` 和 `project_invalid` 分别表示扫描器选中的项目值为空或非法，仍按系统默认判定。`enabled_at.provisional=true` 时，时间仅供观察，不按闲置下架。
  - **存量空值不是清空指令。** 响应的 `knowledge_retirement` 只列有具体值的字段；只有存量空值时返回 `{}`，原样提交仍保留原值。例如，全局闲置门槛设为 30 天，项目存量记录为 `{"idle_days":null}` 时，来源为 `project_null`，仍按系统默认判定。明确提交 `{"knowledge_retirement":{"idle_days":null}}` 后才继承 30 天。
  - 省略对象或子字段时保留原值。例如 `{"knowledge_retirement":{"idle_days":30,"negative_tasks":null}}` 仅修改闲置天数、让负评门槛继承全局，保留启用时间。`{"knowledge_retirement":null}` 清空整个覆盖。清空后按当前全局配置判定，不复制全局值到项目。
  - **损坏的存量配置**：GET 仍返回 `200`。其他设置可正常读写。省略 `knowledge_retirement` 或提交 `{}` 时，原策略保持不变。只有存量配置异常时，响应才包含 `knowledge_retirement_issue`，状态为 `needs_repair`。`problems` 仅列受管字段名或下表的固定标记，`repair` 说明修正方式。响应不含非法原值或未知键名；异常项不列入可回写的覆盖，仅有异常项时返回 `{}`。

    | `problems` 中的项 | 有 `agents:write` 权限时如何修正 |
    | --- | --- |
    | `idle_days`、`negative_tasks`、`enabled_at` | 一次提交所有异常字段的合法值，或对相应字段传 `null`。短名和完整键任一非法就标记该项。修改时一起替换或删除这两个键；此前生效值仍由原扫描器决定。 |
    | `unknown_keys` | 提交非空的合法策略修改会移除全部未知键，保留未触及的合法字段和存量空值。例如保留已有的 30 天门槛并清除未知键，可提交 `{"knowledge_retirement":{"idle_days":30}}`。仅有未知键时也可显式清空整项。 |
    | `invalid_structure` | 原策略不是对象。提交 `{"knowledge_retirement":null}` 清空整项并恢复全局继承，再按需设置。 |

  - **操作审计**：`settings.project_update` 与策略修改在同一事务写入。`before_json.knowledge_retirement` 和 `after_json.knowledge_retirement` 保留三个受管字段的值及存量空值。任一别名非法时该项只记 `[非法值]`，未知键和非对象只记 `unknown_keys: true` 或 `invalid_structure: true`。`after_json.knowledge_retirement_cleared` 列出实际删除的字段和异常标记。审计失败则整次修改回滚。
  - **拒绝条件**：GET 的项目 ID 或请求参数非法时返回 `400`。PATCH 新增未知字段、越界值、非法时间或项目级 `grace_days` 时返回 `400`。非空策略修改未修正全部异常字段或试图局部修改非对象时，也返回 `400` 和 `knowledge_retirement_issue`。同一请求内的其他设置也不写入。设置更新不直接下架条目，反馈和周期扫描按生效策略判定。

- **按版本评价、缺因拒收与建议/确认分离**：`record_knowledge_feedback` 要求非空白 `reason`（纯空白或缺失按 `KNOWLEDGE_INPUT_INVALID` / `model_correctable` 拒收，不写反馈与回执，允许换新 key 补交；已接受反馈仍禁止换 key 改写），并支持可选 `adopted` 布尔字段显式确认「本任务实际采用了该精确版本」。

  只读资格统计区分建议下架的独立根任务数（`negative_distinct_tasks`：`outcome='failure'`、`next_action='retire'`、非空白 `reason` 且具可核实 `recorded_at`，按 `COALESCE(jobs.budget_owner_job_id, usages.job_id)` 去重；缺 `recorded_at` 的历史记录不以阅读时间代替）与可触发自动下架的已确认采用负评数（`confirmed_negative_distinct_tasks`：额外要求 `adopted=true` 且至少有一条经核验的 `evidence_refs`）；仅阅读或仅提建议（省略 `adopted` 或 `adopted=false`）、一般失败或建议修订（`revise`/`reevaluate`）绝不触发自动下架。

- **保守润色与实质修订**：人类维护或任务沉淀修订只有在正文及 Skill 全部附件逐字未变、仅修改标题或关键词时（`normalizeKnowledgeBody` 不折叠空白与缩进），才在事务内记录 `project_knowledge.version_polish` 审计并沿用上一版的负评队列与闲置起算点；正文或 Skill 附件发生任何不能证明等价的变化（含 Python/YAML/代码块缩进与换行）一律按实质修订开启新一轮版本票池，旧评价留在旧版本。

- **自动下架与并发安全**：
  - **负评达标**：在 `recordKnowledgeFeedback` 提交同事务内（锁序 `usages → versions → items FOR UPDATE`）评估当前活跃版本；只有当前反馈本身带有 `adopted=true`、当前 `active_version_id` 仍属于该反馈版本所在润色队列且 `confirmed_negative_distinct_tasks` 达到 `knowledge_retirement_negative_tasks` 时，才将条目置为 `status='retired'`、`retired_reason='auto_retired_negative_feedback'` 并写入 `project_knowledge.auto_retired` 持久审计。并发发布的实质新版本 `v2` 不会被发往 `v1` 的迟到负评误下架。

  - **有界分页闲置/阈值扫描**：`projectKnowledgeScheduler.tick` 调用有界 `sweepKnowledgeAutoRetirements`（按稳定主键 `id ASC` 推进键集游标并到尾回卷，不改写未下架条目的 `updated_at`，确保跨项目超出单轮 `limit` 的条目不被饿死；锁序为先版本 `FOR SHARE` 再 `items FOR UPDATE SKIP LOCKED`），仅在 `idle_basis='confirmed'` 且 `idle_status='elapsed'`（从启用日、版本或润色队列落地日、最近一次有证据的确认采用反馈时间 `recorded_at`、最近恢复时间中取最晚者，算满闲置天数；只读/搜索不重置时钟）时置 `status='retired'`、`retired_reason='auto_retired_idle'` 并落盘持久审计；同时也按 `confirmed_negative_distinct_tasks` 处理全局或项目负评阈值下调后的达标条目。

  - **推荐停止与历史可读**：`freezeProjectKnowledgeCatalog` 只冻结 `status='active'` 条目，下架后立即停止向新任务推荐；授权用户仍可通过管理 API 查看条目详情、历史版本与反馈明细。`GET /projects/:id/knowledge` 与详情接口保持纯只读不写库。

- **宽限期、引用保护与恢复**：下架与物理清理严格分离，`GET /projects/:id/knowledge/:itemId` 对已下架条目返回只读 `retirement` 投影（`retired_reason`、`grace` 宽限期、`restorable`、`protected_references` 计数与 `physical_purge_allowed: false` / `deletion_enabled: false`），审计日志、使用/反馈记录、授权、治理提案/分配、历史冻结 Job 快照与共享字节均保持保留。

  操作员可在宽限期内通过 `POST /projects/:id/knowledge/:itemId/restore`（可选 `reason`）恢复用户下架或自动下架条目并写入 `project_knowledge.restored` 持久审计（同时推进恢复锚点，避免恢复后旧票/旧闲置立即重复下架）；超过宽限期返回 `409 KNOWLEDGE_GRACE_EXPIRED`，评测淘汰（`retired_reason IS NULL`）与安全撤回（`revoked`）继续返回 `409 KNOWLEDGE_RESTORE_DENIED`。

源码见 [eligibility.ts](../apps/scheduler/src/domains/project-knowledge/eligibility.ts)、[retirement.ts](../apps/scheduler/src/domains/project-knowledge/retirement.ts)、[feedback.ts](../apps/scheduler/src/domains/project-knowledge/feedback.ts)、[human-knowledge.ts](../apps/scheduler/src/domains/project-knowledge/human-knowledge.ts) 与 [settings-validation.ts](../apps/scheduler/src/settings-validation.ts)。设置接口的鉴权、清空继承和下架结果见[隔离数据库回归](../apps/scheduler/src/domains/project-knowledge/knowledge-retirement-settings.integration.test.ts)。

单元测试在 `pnpm ci:unit:project-knowledge` / `pnpm ci:unit:dispatch-limits`，PostgreSQL 合成集成回归在 `pnpm ci:integration:project-knowledge`（[knowledge-auto-retirement.integration.test.ts](../apps/scheduler/src/domains/project-knowledge/knowledge-auto-retirement.integration.test.ts)），工程验收以最终 SHA 的 GitHub Actions 为准。

## 验证与运维

2026-11-16 的 [ADR 0024](architecture/adr/0024-project-knowledge-batching-admission.md) 记录了已退役的批量整理契约。契约不代表 Actions 已通过或运行实例已修复。历史验收范围包括：少量来源积累、4 来源合批、24 小时等待与批次间隔、32 候选在 19 inputs 上限内装箱并保留放不下者、跨项目隔离、blocked/cancelled/无产出的 completed 连续两次停发、重启与治理 hash 变化不恢复、显式成功整理恢复、CAS 期间准入变化、未知提交去重、未来 retry 不造成热循环，以及 activity 与既有知识页状态。

旧采集链的反馈回归还包括：成功 Job 的 feedback-only 来源登记、精确 target/证据冻结、collector 积累/间隔/停发不可绕过。

现行反馈回归须验证 recorded 结果无 work_ref/无新 work、原 Job 无整理权限不扩权，以及显式请求入口保持原语义。原最小 Job 预算、独立评测和权限边界仍须验收。文档核对不包含本机测试/build/typecheck、部署、历史生产任务重跑或真实模型收益试验。

测试、构建和 typecheck 的工程验收以 GitHub Actions 为准。工作流入口见 [package.json](../package.json) 与 [ci.yml](../.github/workflows/ci.yml)：`pnpm ci:unit:project-knowledge`、独立 `TEST_DATABASE_URL` 下的 `pnpm ci:integration:project-knowledge`、`pnpm ci:unit:web-facts` 。`collector` 回归仅对应已退役的采集链。

现有回归包括[闭环合成记录](../apps/scheduler/src/domains/project-knowledge/closed-loop.integration.test.ts)、[activity](../apps/scheduler/src/domains/project-knowledge/activity.integration.test.ts)、[快照隔离](../apps/scheduler/src/job-creation.integration.test.ts)、[调度唤醒](../apps/scheduler/src/knowledge-wake.integration.test.ts) 和 [Web 交互](../apps/web/src/ProjectKnowledgeApi.test.ts)。

[behavior-policy 独立单测](../apps/scheduler/src/domains/project-knowledge/behavior-policy.test.ts) 覆盖允许 target comparator fail，以及 candidate 失败、安全任一 arm 失败、unexecuted、重复/缺项仍拒绝的边界。

下文的 Actions 记录仅适用于对应提交，不证明其他候选已通过验收、已合并或已部署。集成 helper 为每例创建临时数据库并套当前基线，不能指向业务默认数据库。

### PR #1076 的候选验收记录（2026-11-12 核对）

提交 `6d96df59119739becffd31a59696451167366af7` 的[主 CI](https://github.com/SummerSec/DeepSonar/actions/runs/43012390072)和 [Reverse 专项](https://github.com/SummerSec/DeepSonar/actions/runs/43012390067)已成功；包含工作区 typecheck/build、知识单元与 PostgreSQL 集成、Web 回归和适用运行时检查。当时的 collector 回归覆盖瞬态故障保留待处理资格、持久退避与重启后唤醒、恢复时并发仅创建一个 work、第三次失败明确终止及提交响应丢失先对账。闭环使用合成执行证据，不证明真实模型收益。

上述通过结果只属于该提交；同步 main 的 Pi 重试结算变更并解决文档冲突后，必须重新核对最终 head 的主 CI 和所有适用专项。本机静态复核与 `git diff --check` 不能替代测试、构建或 typecheck，也不代表 PR 已合并、已部署或已做真实模型试验。

早期分支曾由 v59 升为 v60，使用基线重建；当时已在独立 PostgreSQL 16 容器执行 `pnpm db:rebuild -- --plan` / `--apply`，验证备份可恢复为 v59、列交集回填保留项目记录且目标为 v60。生产部署、生产库重建和长期模型效果试验均应在单独授权的环境进行。

### 2026-10-21 审查验收边界

在 main `c5a1e7e0` 基础上复查 #756，补齐 create 候选的同身份修订与 PostgreSQL 回归；并发 Scheduler 领取、重建 Scheduler 实例后的未知效果停止及累计预算耗尽都有可复跑数据库断言。测试入口仍为上述知识集成脚本，并由常规 CI 调用。Reverse 真实 Job 验收夹具也必须先持久化 Skill 源 CAS 清单，再冻结全局和项目知识目录；直接插入旧形态快照会被运行时以 `JOB_SKILL_CATALOG_MISSING` 拒绝。数据库回归同时验证旧夹具拒绝与当前快照的搜索/拉取成功。

这些测试使用合成任务/评测记录，证明存储、状态转换和权限硬门；不证明 LLM 能正确生成、独立评测或审查方法。专用授权烟测的固定模型响应也只能证明 Dispatcher/OpenSandbox/Control API 授权链路。完整模型验收仍须保存任务 A 的 maker → case×arm trial → evaluator → reviewer → 激活，以及任务 B 的精确版本使用 → 失败反馈 → 同身份修订的 Job/Attempt/Receipt/Evidence、模型版本、用量和退出码。#752 已按用户明确不走真实模型验收的范围，以 #756 实现、隔离集成/重建测试和 CI 完成关闭；真实模型闭环与收益验证属于独立后续 #777，不重开或改写 #752 的完成条件。没有真实证据仍不得宣称生产模型效果已验收。

该次审查未调用付费模型、未接触业务数据。该最终试验需要独立空白 Linux Docker 主机、测试数据库、已准入不可变 runtime digest、仅测试用途的模型配置，以及明确的调用费用上限；凭据应通过已有 Model Gateway 配置，不能写入文档或证据。

真实模型闭环的隔离驱动、预算限制与未完成验收说明见 [knowledge-live 准备入口](../agent-harness/knowledge-live/README.md)。该入口只经过离线验证；不代表已执行付费模型验收。

历史上集成 #758 后知识基线为 v61；以下 v60/v61 重建记录不是当前集成版本或当前验收证据，当前基线只认 [schema-version.ts](../apps/scheduler/src/schema-version.ts) 与 [schema.sql](../database/schema.sql)。当时 main v60 的凭据来源规则与 `rebuild --reset-role-identity` 显式确认保持不变，知识表没有复用凭据变更的版本号。

当时的集成测试以 main `5b0d9b1f` 的实际 v60 SQL 在全新隔离 PostgreSQL 16 库建立基线，运行 v61 rebuild apply（保留 staging）后复制 63 张表，核对项目记录、显式全局 CLI/model 保留及 9 张知识表建立；迁移套件 22/22、知识集成 24/24 通过。未操作生产库。

### #777 独立效果研究

离线协议、合成案例、预检和待运行报告模板见 [对照研究协议](../agent-harness/knowledge-live/STUDY.md)。当前仅准备材料；真实 A→激活→B 使用→反馈→同身份修订、重复对照与收益判断均 pending。报告复用既有 Job/Attempt/work/receipt/usage 引用，不新增执行器、知识晋升审批或数据库表。

### #778 条件建议与选择声明

当前普通业务 Job 默认启用 `suggest_project_skills` 与 `record_skill_choice`（全局或项目角色配置可显式设为 `false` 收紧，`verify` / `report` 系统角色不可用），在当前 Job 冻结 allowlist 内查看本项目精确 Skill 的条件匹配并记录 select/reject/none。宿主重算和撤权复查；选择回执不生成 usage 或触发 work，实际拉取/反馈仍走原链路。作者条件、调用者目标和独立效果分开，token 余额与质量未知时不伪造证据。协议、非模型验收和后续边界见[Skill 建议专题](SKILL_SUGGESTIONS.md)。

## 来源登记与项目批量整理（已退役）

> #1219 第四阶段第 3 步（2026-11-27）：业务 Job 终态登记来源、`collector`、`collector-sources`、`collection-policy`、`source-retry` 已整链删除，活动页 `collection` 字段同步下线。`GET /projects/:id/knowledge/backfill` 保留，但语义改为**只读历史**：只回看旧的来源登记/采集/跳过审计与旧收尾状态，不判定资格、不触发整理、不写入审计；历史 `project_knowledge.source_registered` / `source_collected` / `source_collection_skipped` 审计仍可查，已建的 `project_knowledge_work` 只由既有唤醒与 tick 收尾，不再按自动准入发起新批次；不再有新的自动来源登记，也不会再自动发起批量整理。

现在知识沉淀只有两条入口：任务内 `submit_task_knowledge_suggestion`（Memory 直接入库，Skill 走显式评测）与治理流程的显式 `request_project_knowledge`。ADR 0023 / 0024 记录的批量收集规则作为历史决策保留，不再生效。

## 积累与复用可见性

`GET /projects/:id/knowledge/activity?limit=10&offset=0` 要求 `projects:read` 与严格项目 scope；分页默认 10、最多 50，拒绝未知字段，授权范围内项目不存在返回 404。保留 `summary`、工作 `items`、`next_offset` 和最多 10 条去重 `skipped_sources:[{job_id,reason,at}]`。错误原因仅返回安全已知码或通用提示，不返回来源正文、manifest、模型反馈正文和跨项目信息。

接口实现与契约见 [activity-routes.ts](../apps/scheduler/src/domains/project-knowledge/activity-routes.ts)、[activity.ts](../apps/scheduler/src/domains/project-knowledge/activity.ts)、[OpenAPI](../apps/scheduler/src/domains/project-knowledge/openapi.ts)和 [Web 契约](../apps/web/src/ProjectKnowledgeApi.ts)。

> **已下线字段**：活动接口不再返回顶层 `collection`（下列六态投影与表格只作历史记录）。只读 `backfill` 返回的 `history.collection` 是另一个字段，仅表达旧的来源处理结论（`collected` / `skipped` / `retired` / `none`），不要与这里的顶层 `collection` 混用。

`collection` 曾是从项目未处理来源、work/proposal 历史及同一准入查询派生的只读投影，不新增持久状态机。`collection.pending_sources` 从可信 system/scheduler 来源登记审计按源 Job 去重并排除已处理来源，包含未来 retry 与本批放不下者；summary 的采集统计还核验关联 work 存在。两者在正常数据下口径一致，但 collection 与 summary 是两次只读查询，并发变更可能漂移，异常损坏数据也不保证同值；不得作为同一快照或强一致计数使用。`consecutive_failures` 是最近成功整理之后连续无产出的自动批次数，不是源准备 retry 次数。`next_collection_at` 为可计算的下次自动准入时间戳或 `null`，须同时考虑来源门槛、自动间隔和 retry；`ready` 表示已到资格时间，不能视作已派发。

| `collection.state`（历史字段，已下线） | 当时的页面含义与调度边界 |
| --- | --- |
| `idle` | 无待处理来源且无在途工作；下次时间为空 |
| `busy` | 已有非旧自动 pending/running work；等待既有工作推进，下次采集时间为空 |
| `accumulating` | 等待来源积累或来源 retry；显示待处理数量与尊重 retry 的下次时间 |
| `cooldown` | 自动批次最小间隔是最后限制：cooldown_until 尚未到期且不早于 accumulated_at；显示下次时间 |
| `ready` | 当前全部自动准入条件满足，等待 Dispatcher；下次时间为已到期的资格时间 |
| `halted` | 连续 2 个自动批次无 active/retired 提案产出，停止新批次；下次时间为空，成功显式整理可恢复资格 |

| 投影 | 口径与证据边界 |
| --- | --- |
| `registered_sources` | 本项目成功 system/scheduler 登记按源 Job `resource_id` 去重；24 个登记不表示 24 个产物 |
| `collected_sources` / `skipped_sources` / `pending_sources` | 采集通过同项目 `after_json.work_ref` 关联 work；跳过来自 error 审计。待采集排除已采集或已跳过的去重并集，重叠不重复扣减；已采集含排队批次，仅表示已纳入整理 |
| `active_memory` / `active_skills` / `draft_items` | 本项目 active 且未撤销的版本与本项目草稿；不把全局源或其他项目 grant 当成本项目新产物 |
| `completed_work` / `blocked_work` | 工作流程状态，不是激活产物数或质量通过数 |
| `usage_count` / `feedback_count` / `successful_feedback` | 反馈 recorded 仅表示已保存，不等于 source_registered/source_collected、work 已创建或知识已生效；同 Job 多条 usage 反馈不变成多个来源。消费项目与 `owner_project_id` 都是本项目；排除全局和跨项目使用。拉取不证明实际采用，反馈及 success 仅为模型报告，保留 usage/provenance，不宣称效果已证明 |

知识页不再显示反馈覆盖率。`GET /projects/:id/knowledge/activity` 仍按 `feedback_count / usage_count` 提供该口径，并分别计数显式反馈与未反馈。没有拉取时该口径为无样本，没有反馈的拉取效果保持未知。统计沿用现有项目内口径。

任务工作台的「知识整理历史」展示尚未归档、能确认归属且已收口的知识 Canvas。默认任务列表保留在途或有待处理审核、人工续做、未结算外部效果的记录。切换筛选只改变列表，Canvas 详情及已归档历史仍可访问。页面复用原轮询和活动统计，减少日常任务列表的干扰，反馈缺口可直接看到。

工作项只含 id/state/stage/reason、Job 数、累计运行秒、当前 Job/Canvas 引用、创建/更新时间、可选最新提案状态及 `source_count`。来源数按 source_collected 的 work_ref 关联去重；没有采集链接的显式 work 仅在存在 origin Job 时按 1 回退。Job/Canvas 链接继续受原接口权限控制。

### 故障退避、试验上下文与修订

以下为已退役的采集重试规则。单条来源的永久拒绝只记录该来源的跳过，不吞掉同批正常来源。CAS/数据库准备的瞬态失败通过 `project_knowledge.source_collection_retry` 保存代次和下次时间，间隔 30 秒，最多 3 次；耗尽后明确跳过。这与项目级连续两个自动批次无产出的停发计数分开。当时的 knowledge-wake 从持久审计恢复 retry，并与同一项目准入规则计算下一次时间，不因 retry 到期越过积累、冷却、繁忙或停发门；不另设轮询。失权、未知外部效果和预算耗尽不按瞬态重放，已创建/阻断的 work 不因此重建。

历史自动采集产生治理引用后，原任务按既有 `TASK_DELETE_KNOWLEDGE_RETAINED` 守卫保留：清空历史的硬重试/删除可能被拒绝，不能为重跑而删除来源、工作或回执。后续执行使用保留历史的受治理入口或新任务；这一保留成本不能被“自动积累”隐藏。

trial 保留可信的 `deepsonar-control` 与专用执行 Skill，不携带评分答案。共存用例为各 arm 分配相同的平台授权中性 trace Memory；这是固定工程用例上下文，不是项目积累或模型收益。自动批次与 trial 清理业务扩展、角色环境与手工配置，只重新物化连接必需的 Provider 配置，并重新冻结 Runtime Profile/launch。资产型 Evidence 同时冻结原 Job 有权读取的真实资产版本字节，不能只给 maker 描述和 hash。

实际 usage 的反馈先保存为记录，不逐 usage 另启自动 work。

旧批次规则（已退役）：只有成功 Job 的合格来源经 collector 准入后，才在项目批次中冻结精确 usage/版本/hash、反馈 outcome/next_action/reason、target 基线及 evidence refs。

反馈引用仍须属于原 Job/Attempt 并满足原项目/版本授权；不得复制跨项目来源正文或扩大原 grant。旧批次中，这些输入计入原 manifest 上限，放不下仍保留，不能另起 work 绕过限额或停发。

修订 maker 继续读取绑定上一 proposal/revision/input_digest 的评测、审查意见和失败原因。普通 Job 启动时只获得有界的冻结知识数量与按需查询指引（业务 Skill 另经 `deepsonar-skill-discovery` frontmatter 暴露受检 slug 白名单，零自由文本描述）；不把知识正文或整目录默认注入。独立 Verify/Review、报告和治理 Job 对项目 Memory 保持隔离、不接收项目 Memory 复用指引，但获授权非 `trial` Job 统一适用业务 Skill 路由。读取、模型反馈与真实质量收益继续分开报告。

### 注意力成本

| 行为 | 减少的人工负担 | 新增代价与约束 |
| --- | --- | --- |
| 有界自动采集（已退役） | 无需逐个成功 Job 手动整理；4 来源或 24 小时积累、24 小时间隔及两次无产出停发限制重复工作 | 小量来源需等待；32 候选装箱保持 19 inputs+governor，放不下者保留；累计预算、永久拒绝及瞬态退避不放宽，停发不随重启自动恢复 |
| 知识页只保留知识与经验 | 不再让已退役的来源计数、整理进度和回执查询占用首屏 | 活动与历史查询接口仍在，知识页不渲染它们；无新增通知、设置或轮询 |
| 独立试验与证据边界 | 避免人工把模型自述当收益或把来源数当产物数 | 每轮 12 个 trial 加 evaluator/reviewer 的成本，语义可比性仍需审查；注意力和质量收益未测量 |

Barry 的全局 Git Skill 源通过既有 trusted + enabled 同步机制接入，仓库公开性和维护由来源所有者管理；同步现有 Skill 不代表业务任务产生了新沉淀，本版也不自动回写 GitHub。

## 业务 Skill 加载只读观测（#1850 / #1944）

`GET /skill-observability`（全局只读跨项目聚合，需 `projects:read`，严格按 `actor.projectId` 限定可见项目集合）、`GET /projects/:id/skill-observability`（需 `projects:read` 与严格项目 scope，均支持可选 `since`、`until`、`version`、`job_type` 与 `section=full|summary|core|details`）与 `GET /jobs/:id` 附带的只读 `skill_observability` 用于解释业务 Skill 目录范围与加载环节证据，**不改 schema、不新增强制读取或重放**：

- **服务端分节与渐进加载（#1944）**：`jobs` 查询仅投影观测所需的 `agent_snapshot_json` 子字段，全局入口先查匹配任务再按 `jobIds` 过滤 `project_knowledge_usages` 与 `audit_logs`。`section=summary` 跳过平台 API 审计与明细清单，仅返回完整统计、`funnel`、`project_summaries`、`skill_counts` 与 `loaded_sections`（`skill_items: []`、`platform_api_summary: []`）；`section=core` 跳过高频平台 API 审计并返回 `skill_items`；`section=details` 仅返回 `platform_api_summary` 与 `data_notes`（不返回虚构 `job_counts`）。首页 `DashboardSkillSummaryCard` 请求 `section=summary` 并展示 KPI 骨架与重试入口；观测工作台 `SkillObservabilityPanel` 请求 `section=core`，折叠态零明细请求，仅首次展开时按需拉取 `section=details` 并在展开区隔离明细失败与重试（`401/403` 清空整页）。

- **目录范围分列与全目录种子**：分别返回 `project_skill_count`、`project_memory_count`、`external_source_count`、`external_module_count`、`snapshot_at` 与 `live_readable`（`true | false | "unknown"`）。项目 Skill 为 0 且外部来源非空时，`global_catalog_empty` 为 `false`。`DeepSonar-Builtin`（`official_catalog_version != null` 或同名来源）单独归类为 `builtin` 来源；实时目录中零拉取的条目以 `unused_in_catalog` 保留在 `skill_items` 中，避免漏报休眠 Skill。
- **统一任务口径漏斗与双分母去重**：单项目与全局响应均返回统一 Job 口径 `funnel`（`authorized_jobs → discovered_jobs（searched_jobs / browsed_jobs） → pulled_jobs → feedback_jobs / adopted_jobs`）。观察组占比（`observed_group_pulled_jobs / observed_group_jobs`，分子严格限定在观察组交集内，`business_skill_pulled_jobs` 为全项目有业务 Skill 拉取记录的任务总数，含观察组外记录）表示有业务 Skill 拉取记录的 Job 占比，不代表失败率或采用率；归档覆盖率（`archive_covered_jobs / total_jobs`）独立分母，缺失归档不等于未读。`business_skill_dedup_records` 按 `(job_id, attempt_id, selector, content_sha256)` 去重；无请求级审计证据时 `business_skill_request_count` 为 `null`（`unknown`），绝不等同去重记录数。
- **只读负评（#2045）**：仅 `feedback_json.outcome = "failure"` 计负评。`success`、`inapplicable`（不适用）与缺评均不计。`funnel.unhelpful_jobs` 按任务去重；每个 Skill 的 `feedback_unhelpful_count` 按使用记录计数，项目摘要 `unhelpful_count` 汇总这些记录。负评触发 `unhelpful_feedback`，优先级低于拉取异常、高于高流失。观测不要求 `adopted` 或 `next_action = "retire"`，不改变自动下架条件。
- **观察组展示（#2045）**：首页与工作台要求组内任务数、组内拉取任务数和全部拉取任务数均为非负安全整数。组内拉取任务数不得超过另外两项。拉取率必须等于组内拉取任务数除以组内任务数，分母为零时必须为 `null`。数据缺失或矛盾时，两个入口都显示「未知」和「—」，隐藏组外拆分；合法空组显示零任务与「—」。
- **搜索与目录浏览拆分**：审计 `after.has_query === false` 或 `operation === "list_available_skills"`（且未显式 `has_query === true`）归为目录浏览（`browse_hit_count`）；其余归为关键词搜索（`search_hit_count`）。仅被浏览命中而零拉取的目录条目保持 `unused_in_catalog`，不误报 `high_drop_off`。
- **多项目 4 档分布与下钻入口**：全局响应返回 `project_scope_summary.pull_rate_buckets`（高 `≥50%`、中 `10–50%`、低 `<10%`、零拉取，仅统计 `observed_group_jobs > 0` 的活跃项目；2026-12-27 核对基线见 `skill-observability-global.ts`）与 `project_summaries`（供 Top 5 未拉取最多项目排序与展开全部）。运行态势页挂载 `DashboardSkillSummaryCard` 展示全局摘要与下钻链接，角色与观测工作台无项目上下文时默认展示「全部项目」。
- **分类隔离、证据不足与缺失值**：`project-memory:*`（`project_memory_records`）与内置控制说明（`builtin_instruction_reads`）单独分列，不计入业务 Skill。缺反馈时 `feedback_status` 为 `"unknown"`、`adoption_label` 为「未知」，绝不计作未采用；仅有授权无使用/失败证据，或已拉取但无反馈且无关键词搜索转化证据时标记为 `evidence_insufficient`，不误标 `healthy`。#1873 起，运行时在 `search_skills` / `list_available_skills` / `pull_skill` 路径尽力写入无敏感词的过程审计，且审计失败绝不阻塞业务调用。
- **权限撤销与服务不可用**：无权或权限撤销返回 `403`（Dashboard 卡片静默隐藏，观测面板立即清空旧统计状态）；服务不可用返回 `503`（Job 详情回退 `null`），前端明确展示「统计暂不可用（未知）」，绝不回填 `0`。

代码入口见 [skill-observability.ts](../apps/scheduler/src/domains/project-knowledge/skill-observability.ts)、[skill-observability-global.ts](../apps/scheduler/src/domains/project-knowledge/skill-observability-global.ts)、[SkillObservabilityPanel.tsx](../apps/web/src/components/knowledge/SkillObservabilityPanel.tsx)、[DashboardSkillSummaryCard.tsx](../apps/web/src/components/dashboard/DashboardSkillSummaryCard.tsx) 与 [shared-types](../packages/shared-types/src/skill-observability.ts)。

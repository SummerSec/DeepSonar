# DeepSonar Design

> 状态：**当前主线 as-built 执行摘要与演进边界**。实现、工程验收与独立质量分开记录。
> 同步日期：2027-01-02
> **事实入口**：本文为架构执行摘要；详细规格与专题按 [架构归属表](docs/architecture/README.md) 定位，专题状态见 [`docs/README.md`](docs/README.md)，长期 AI-native 演进方案见 [`docs/AI_NATIVE_TRUSTED_KERNEL.md`](docs/AI_NATIVE_TRUSTED_KERNEL.md)。实现事实以代码、[`database/schema.sql`](database/schema.sql)、OpenAPI 和测试为准；规范违约记录为缺陷，不改写规范迎合 bug。
>
> **质量验收与历史范围边界**：常规开发按 [`AGENTS.md#豁免范围`](AGENTS.md#豁免范围)不要求生产部署与真实模型试验，但非模型质量验收原则上不豁免。2026-11-01/02 的独立标注、留出集、后续质量门、Host 外部证据认证/当前证书、CAS 晋升和公开强关系暂缓决定仅限 **v0.6.3 / v0.6.4** 历史发布窗口，不作为后续 PR/发布的长期豁免。工程验收以最终 SHA 在 GitHub Actions 的全部适用检查实际全绿为准；质量效果如实保持 `unknown` / `not_evaluated`，强关系保持 `published=false`，**工程完成不等于质量通过**。

---

## 目录

1. [设计判断与核心理念](#1-设计判断)（含[核心理念：优化人的注意力](#核心理念优化人的注意力)、[新功能默认开启](#新功能默认开启)、[核心原则：平台负责平台故障](#核心原则平台负责平台故障)、[不向后兼容](#不向后兼容)）
2. [四层真相与职责](#2-四层真相与职责)（含任务契约、目标授权与成果评审分层）
3. [核心实体](#3-核心实体)
4. [AI-native 能力模型](#4-ai-native-能力模型)（Skill 控制面、Capability Pack、Runtime Profile、Pi OM、Plan v2、[4.3 失败反馈与修正](#43-失败反馈与修正)）
5. [当前执行闭环](#5-当前执行闭环)
6. [Finding、Verify、Research 与报告](#6-findingverifyresearch-和报告)
7. [Job、Attempt、调度与恢复](#7-jobattempt-和恢复)（含全局暂停、维护升级、历史库回收与 OpenSandbox 熔断）
8. [配置、快照与运行时](#8-配置快照和运行时)（含凭据先行解析、透明 Model Gateway、Pi/DSH 与镜像治理）
9. [读图、事件、过程流与人工续做](#9-读图事件与证据)
10. [前端信息架构](#10-前端信息架构)
11. [安全与授权硬门](#11-安全与授权硬门)
12. [当前状态与开放演进](#12-当前状态与开放演进)
13. [实现硬约束](#13-实现硬约束)
14. [仓库地图与事实入口](#14-仓库地图与事实入口)

---

## 1. 设计判断

DeepSonar 的产品形态是 **「可信执行内核 + 可组合能力」**：模型负责理解目标、选择能力、提出计划、读取状态、修正错误和判断业务收敛；内核负责把这些提案变成有权限、有预算、有证据、有账本的执行。

- **一切皆插件的边界**：插件化仅适用于业务能力、角色组合与交付投影。**沙箱、凭据、镜像准入、Job/Attempt、租约、并发、资源预算、幂等、副作用结算、审计与未知外部效果永远属于可信内核**；插件不得通过第二套控制通道绕过这些边界。
- **能力组合替代静态角色配置**：现有角色（`explore`、`analyze`、`review`、`test`、`code`、`audit`）是内置 Capability Pack 的默认组合；Pi 等 CLI 的已注册扩展属于受准入的角色能力插件，最终非敏感引用冻结进 Job 快照（`RoleConfig.pi_extensions` 已于 #690 删除）。
- **主执行环路**：`Canvas` 即任务；Hub 根据图状态提出 Intent，Scheduler 准入并创建 Job，Worker 在一次性沙箱中执行，结构化事实进入 Canvas，Verify、Research 与 Report 推动结果收敛。

### 核心理念：优化人的注意力

**在授权、安全、正确性与可追溯性成立的前提下，用尽可能少的人类注意力，交付尽可能多的有效成果。**

注意力成本包括理解状态、补充信息、切换任务、判断风险、作出决定和验收结果的总负担。需求与设计必须说明减少了什么人工负担，以及新增设置、通知、决策和维护的代价；已有能力足以满足时先复用，不为展示自主性增加概念、Agent 或流程。

界面与沟通优先呈现可行动的决定、实质阻塞、风险变化和可验收成果；正常运行与重复状态合并展示，证据和执行详情按需展开并保留审计。既有授权内可自行核实和完成的事项先自行处理；必须提问时说明缺失输入、影响和需要的具体决定，不机械重复索取有效授权。

少打扰不能靠隐瞒失败、把不确定性转嫁给用户、默认扩权、自动批准/合并或降低验证要求实现。执行结束、草稿、未知状态分别按其真实证据表达，不冒充目标达成、交付或通过。本节是原则的单一权威定义；[工程评审问题与正反例](docs/architecture/11-engineering-specs.md#11-注意力成本评审830)说明落实方式，[NFR-UX-001](docs/architecture/01-system-specification.md#nfr-ux-001-人的注意力与可行动交互)登记需求与验收。可行动人工请求用结构化指导减少用户猜测操作和反复澄清，同时增加请求填写与阅读成本，预期收益尚无实测数据。

### 新功能默认开启

**所有新功能默认开启。只有用户明确要求某项功能默认关闭，才对该项例外。** 这条规则也适用于已有功能新增的能力。功能交付后，未做过设置的用户和项目可在原有权限内直接使用，无需先找开关、设置环境变量或申请开通。保留用户已经明确作出的关闭选择。没有独立配置需求时，不增加开关。

**功能可用和具体操作的授权分别判断。** 用户能看到入口、角色有操作权限，均不能代替项目对具体动作和数据范围的授权。新增敏感数据采集、解密、外部写入或自动执行前，必须核对现有明确授权是否覆盖该项目、对象和动作。授权已覆盖时直接按原流程处理，无需重复确认。缺少授权、超出范围或授权已撤回时，不得启动相关动作。新老项目都不能把未配置或未回复当作同意。质量验收和发布条件保持不变。

例如，按共享文件分类方案，用户无需配置即可浏览、筛选已获准读取的项目文件。上传后自动给出有依据的分类建议，写入权限允许时可直接更正和换版。只有通过独立评测的规则才能自动确定分类。项目未获准访问平台文件或授权已撤回时，即使管理员能看到设置入口，也不能因此读取平台文件或触发后台采集。

### 核心原则：平台负责平台故障

**Agent 负责业务工作，平台负责自身故障的诊断、恢复和对账。** 平台必须保留有效结果，并让仍满足权限、预算和租约的工作继续。Agent 只能修正自己可以改变的提案或输入。平台不得要求 Agent 重复提交来修复平台状态，也不得仅因自身故障提前结束任务。缺少安全继续所需的证据时，平台必须指出受影响的动作和阻塞原因，并保留已确认的进展。

模型请求结束后，缺失的用量和费用保持「待核实」，由平台接手对账。仅该笔用量待核实时，符合既有完成条件的任务可以完成。新增模型调用仍受原预算准入约束，未知外部动作不得重放。Scheduler 从领取时就绑定 Job 和 Attempt；完成、停止、吊销凭证各自依据持久事实，迟到的异常或旧回调不能推进别人的执行。各入口的决定权、失效条件和故障测试见[平台故障隔离](docs/architecture/03-constraints-and-principles.md#平台故障隔离)。验收见 [NFR-REL-009](docs/architecture/01-system-specification.md#nfr-rel-009-平台故障隔离)。

### 不向后兼容

所有设计只支持当前目标契约，不为旧版本或旧设计保留向后兼容。删除旧设计时同步删除对应的 schema、API、UI 和运行时路径，不保留双读双写、fallback、shim、legacy 模式、旧配置转换或兼容窗口。旧配置无法满足新契约时 fail closed，要求按新契约重新配置，不得自动迁移以延续旧语义。

已创建 Job 的冻结快照、Evidence、审计记录和历史结果是不可变历史事实，不作为新运行时的兼容输入。代码中尚未删除的旧路径必须标为实现债务，不能写成受支持的设计（例如 Provider 账号到 RoleConfig 的旧绑定路径已在 #690 物理删除）。

---

## 2. 四层真相与职责

| 层 | 唯一职责 | 真相 | 不能做什么 |
| --- | --- | --- | --- |
| **PostgreSQL / API** | 管理与审计 | 项目、Canvas、Job、配置、权限、账本 | 不把模型文本当状态 |
| **Canvas** | 过程编排与观察 | root、Intent、Fact、Artifact、Finding、Job、边和广播 | 不由 Agent 提交坐标或直接改状态 |
| **Sandbox / Evidence** | 执行与原始证据 | 进程、工具、Session、产物、运行流 | 不保存长期凭据，不成为控制队列 |
| **Scheduler** | 副作用唯一执行者 | claim、状态迁移、派生 Verify/Report、结算、清理 | 不替模型做领域推理 |

**固定原则**：本地库是管理真相，画布是过程真相，沙箱是执行真相，调度器是唯一有副作用的执行者。Web 是管理平面，画布是只读投影；真实 Job 的语义写入只能来自按 Job 授权的 Control API。

### 任务契约、目标授权与成果评审分层（#767 / #822）

- **版本化任务契约（`task_contract`）**：共享 schema 与场景模板统一 API、Web 与管理 CLI 的结构化输入，Canvas 保存解析后契约与模板版本，同时继续支持自由文本输入。
- **目标授权（`deepsonar.target-authorization/v1`）**：由宿主配置的只读 authority 核验（当前适配器限定 `reference-http/v1`），精确绑定认证 principal、租户/角色/资源、动作、前提、任务契约与 authority revision。
  - 密钥仅留宿主；无密钥 grant 追加到系统 `audit_logs`，供子 Job 与系统 Job 继承，并在 provision 前及重跑时重验。
  - 缺失、过期、撤销或未知条件以不可重试 `target_authorization_grant_invalid` 拒绝，不执行目标写操作，不授予额外出网权限。详见 [FR-TASK-006](docs/architecture/01-system-specification.md#fr-task-006-版本化任务契约与派发前校验)、[ADR 0011](docs/architecture/adr/0011-trusted-target-authorization.md)、[目标授权专题](docs/TARGET_AUTHORIZATION.md) 与 [验收矩阵](docs/TASK_DISPATCH_ACCEPTANCE.md)。
- **成果与资格分层**：将研究候选（`admitted_for_research`）、技术验证（Verify）、任务判据评价（`goal_review`）、程序规则复核（`program_rule:<ruleid>`，仅复核 `operator_supplied` 材料）与操作员程序资格（[#822](docs/PROGRAM_ELIGIBILITY.md)）严格分层。
  - 各层保留独立 authority，互不替代，也不以 Finding 数量或 severity 计目标完成。
  - 工程交付与合法 `negative_result` 使用 Fact 的 `task.result` Artifact，无需强造 Finding；无契约任务保持 `unassessed`。详见[结果评审](docs/TASK_RESULT_REVIEW.md)、[研究候选准入](docs/TASK_OUTCOME_ADMISSION.md)、[评审边界](docs/TASK_GOAL_REVIEW.md)。

---

## 3. 核心实体

```text
Project 1 ── * Canvas（任务；没有独立 tasks 表）
Canvas  1 ── * Intent / canvas_nodes / canvas_edges / canvas_broadcasts
Canvas  1 ── * Job
Job     1 ── * Attempt / events / effects / artifacts / evidence
Finding * ── 1 Project + Job + optional Canvas node + optional Artifact
Finding 1 ── * verification rounds
Canvas  1 ── * task reports / finding research runs
Project 1 ── * finding dedupe clusters
```

| 实体 | 当前语义 |
| --- | --- |
| `Project` | 资产范围、配置、凭据绑定与项目级权限边界。 |
| `Canvas` | 一任务一画布；`kind=standard` 为普通任务，`kind=compose` 为带冻结 Finding 种子的组合任务（支持在任务发现与项目发现显式勾选多条发现按需预填串链组合表单，数量上下限见 [composeTaskModel.ts](apps/web/src/composeTaskModel.ts)，核对日期 2026-12-19 为 2–8 条，不自动执行且不阻断普通任务默认 `complete`，#1699）。 |
| `Intent` | Hub 对下一步工作的提案：角色/能力、完整 prompt、引用节点、预算与可选运行时镜像。 |
| `Job` | 一次受调度的沙箱执行（Hub、工作角色、Verify 或 Report）；状态由 Scheduler 判定。 |
| `Attempt` | Job 的一次领取与执行尝试；持有快照身份、沙箱身份、取消标记与效果账本。 |
| `Artifact` | 版本化内部写入真相，保存 kind、schema version、claims、evidence、relations 与 provenance。 |
| `Fact` | 工作角色提交的结构化观察或验证证据；拥有独立的 `verification_status`。 |
| `Finding` | Artifact 的可查询安全投影，保留 profile、category、severity、scoring、tags、`evidence_refs` 等领域字段；复合 Finding 可通过可选 `derived_from_finding_ids`（同画布或当前 compose 冻结种子去重 UUID，数量上下限见 [finding-derivation.ts](packages/shared-types/src/finding-derivation.ts)，核对日期 2026-12-19 为 1–8 条）在事务内写入 `artifact_relations('derived_from')` 与同画布 `canvas_edges('derived_from')`，绝不改写来源 Finding 状态，独立进入 Fact-first Verify（#1699）。 |
| `Finding research` | 对 Finding 做语义去重、canonical anchor 与相对优先级；不改变技术验证与报告门禁。 |
| `Report` | Task Report 与 Finding Report 均为冻结输入后的版本化 Projection；SARIF 仅作为人类交付导出投影。 |

**不可混写原则**：Artifact 是内部写入真相，Finding 是对外风险对象，Fact 是观察与证据。

---

## 4. AI-native 能力模型

### 4.0 Skill 与模块源控制面（#603 / #691 / #953 / #954 / #960）

- **平台控制面**：平台 `trusted + enabled` Skill 源默认进入项目 Job 快照可见集合；`project_skill_sources` 只保留显式停用这类收紧。CLI × Provider × 平台镜像 × Skill 从信任基线自由组合（已移除 `image_strategy` / `role_runtime_images`）。官方镜像平台默认可用（`deepsonar-base` 永不可停用）；第三方镜像经平台绑定 `visible_project_ids` 后项目可启用。
- **官方发行目录（#1478）**：Scheduler 从随生产镜像交付的固定摘要目录引导空库。启动和周期检查可原子发布经验证的正式发行版本。内容更新须递增目录版本。两种自动检查在同一进程内共享上游限流等待时间。停用、撤销、旧 Job 冻结版本和人工选择保持原样。见[发行目录](docs/architecture/07-deployment-view.md#官方-skill-发行目录1478)。
- **平台控制 Skill 隔离**：`deepsonar-control` 对真实 Job **强制注入**，不可被 RoleConfig 同名覆盖，不计入项目 Skill 白名单。
- **运行时自主拉取与快照冻结**：业务 Skill 不因 RoleConfig 为空而默认注入；Agent 在 Job 内调用 `list_available_skills` / `search_skills` / `pull_skill` 按需拉取，受当前 Job token、预算、网络和审计边界约束。已落地 L0→L1→L2 混合 Skill 路由（#1873 / #1875）：`deepsonar-skill-discovery` 注入受检 ASCII kebab-case `slug` 白名单，检索支持中英文多词排序与动态下一步 `note`（先读描述再拉取、0 命中禁猜 selector），并在检索与拉取路径尽力写入无敏感词的 `#1850` 过程审计（写入失败仅告警，不阻塞业务调用）；`pull_skill` 支持从同源冻结目录解析 `SKILL.md` frontmatter `requires`/`depends_on` 并返回非阻塞 `required_skills` 元数据提示（#1885，精确匹配、不自动拉取、不跨源泄露、不增写 usage、不改 CAS manifest hash）；统一覆盖所有非 `trial` 授权 Job，保持项目 Memory 隔离与零沙箱预物化，见[混合 Skill 路由](docs/PROJECT_KNOWLEDGE.md#混合-skill-路由18732026-12-26)。Job 创建时冻结 `module_selectors`、digest、模块内容 hash 与 missing；后续源同步不影响在途 Job。RoleConfig `modules_json` 为过渡态缺省建议，候选必须 ⊆ 项目白名单。
- **源保鲜、候选审批与就地登记（#953 / #954 / #960）**：
  - 手动/启动/周期同步共用跨实例 session advisory lock。第三方源 clone/scan/CAS 后仅暂存候选，不直接改 live 目录、trust/enabled、撤销 epoch 或 RoleConfig；仅当前 `trusted+enabled` 的同一 live hash 健康核验可前移 `synced_at`。
  - 全局管理员按精确候选 hash、expected epoch 与 source instance 审批后原子发布并写审计；批准并启用对所有未显式停用该源的项目生效。项目限定令牌仅可改本项目启停。
  - 新鲜度以已批准目录 `synced_at` 为准（[`skill-freshness.ts`](apps/scheduler/src/skill-freshness.ts)）；未成功核验时 API 为 `null`、Prometheus 为 `+Inf`。陈旧/候选提示与 `source_update_pending` 不进 `catalog_hash`，不改变权限。详见[数据](docs/architecture/08-data-architecture.md#skill-源已批准目录与候选960)、[接口](docs/architecture/09-interface-specs.md#全局-skill-源候选审批960)、[IR-007](docs/architecture/01-system-specification.md#ir-007-git-skill-source) 与[前端状态推导](apps/web/src/skill-source-readiness.ts)。

### 4.1 Capability Pack、工具模块与项目知识

- **Capability Pack（`deepsonar.capability-pack/v1`）**：定义于 [`packages/shared-types/src/capability-pack.ts`](packages/shared-types/src/capability-pack.ts)，声明 `id`/版本/scope/不可变 `sha256`、输入输出 schema、`platform_tools`、出网、预算、`correctable`/replay 策略与可选 evaluator。

  已落地只读目录投影与 Job 级发现操作（`list_capabilities` / `search_capabilities` / `describe_capability` / `validate_composition` / `preview_materialization`）；`deepsonar-management` 亦可被发现。

  **发现不是授权**，模型不得借 Manifest 或 `pull_skill` 扩大工具、凭据、镜像、`allow_egress` 或项目范围。task/session Pack 持久化生命周期、评估晋升与跨任务推荐尚未落地。
- **General CLI 模块（`deepsonar.cli-capability/v1`，#611 / #718）**：登记 `rg`/`fd`/`jq`/`git`/`file`/`sha256sum`/`timeout`/`archive.extract` 等[基础能力](docs/CLI_CAPABILITIES.md)（`fd` 仅在共享基础层的镜像可用，`yaml.query.yq` 和 `patch.diff` 未开放），以及 `deepsonar-reverse` 专属的 `binary.rea.cli`（钉死 REA CLI + Ghidra，CLI-only，见 [REA 专题](docs/REA_CLI_CAPABILITIES.md)）。Hub 通过 `cli_capability_ids` 提案，Scheduler 准入冻结；CLI 输出固定 `is_finding: false`，仅作 Evidence/Fact 输入。
- **项目知识 Memory / Skill**（[专题](docs/PROJECT_KNOWLEDGE.md)）：保存不可变版本和作者来源。独立试验、审查与持久回执管理候选。跨项目仅共享获准的精确 Skill 版本，不共享来源 Memory、Evidence 或未来版本。Job 冻结目录与实时撤销取交集；重新启用不恢复旧 Job 权限。
  - **显式沉淀与采集退役（#1197 / #1219）**：`submit_task_knowledge_suggestion` 对普通业务角色默认启用（可通过全局/项目 `platform_tools` 收紧关闭，`hub`/`system` 角色不可用），授权业务 Agent 在[任务收尾](docs/PROJECT_KNOWLEDGE.md#任务会话收尾1197)提交有证据的建议。Memory 直接入库；Skill 留在任务候选中，由有权限的操作员选送独立评测。业务 Job 不再自动登记来源，旧批量整理、领取与唤醒链已删除。`GET /projects/:id/knowledge/backfill` 只读历史记录，不判定资格、不触发整理。
  - **人类维护与卡片（#1256）**：持 `projects:write` 的操作员可直接新建、修订、下架与恢复符合条件的条目。版本记录真实作者和修订原因，不伪造 Job/Attempt。卡片接口投影版本摘要、反馈与资格，详见[维护入口](docs/PROJECT_KNOWLEDGE.md#人类维护入口12562026-11-26)与[卡片投影](docs/PROJECT_KNOWLEDGE.md#项目知识卡片投影12562026-11-24)。
  - **环境与用后必评（#1308 / #1321）**：按 Job 冻结的目标软件与版本检索。明确不适用的条目不返回；无法确认时标 `applicability: unknown`，不当作通用知识。`record_knowledge_feedback` 仅登记精确版本的反馈回执，不启动整理。卡片、版本列表与版本详情的接口区分阅读和有证据的显式采纳；统计不可用时不报零。
  - **可恢复自动下架（#1321 / #2086）**：Scheduler 按项目生效阈值处理闲置或有证据的已采纳负评。项目未覆盖的字段继承全局设置，恢复宽限期始终全局统一。仅阅读或建议下架不触发负评门。下架停止新任务推荐，保留历史和审计；符合条件的条目可在宽限期恢复。详见[按版本评价与自动下架](docs/PROJECT_KNOWLEDGE.md#按版本评价与自动下架13212026-12-02)。
  - **条件建议与离线工具**：`suggest_project_skills` / `record_skill_choice` 对普通业务角色默认启用（全局或项目角色配置可显式设为 `false` 收紧，`verify` / `report` 系统角色不可用），提供当前项目 Skill 精确版本条件匹配与选择声明（[Skill 建议专题](docs/SKILL_SUGGESTIONS.md)）；离线能力证据审计见 [`agent-harness/capability-evidence/README.md`](agent-harness/capability-evidence/README.md)，离线适用 preflight 见 [`agent-harness/capability-applicability/README.md`](agent-harness/capability-applicability/README.md)，独立研究协议见 [`agent-harness/knowledge-live/STUDY.md`](agent-harness/knowledge-live/STUDY.md)。

    真实模型知识收益仍为 `unknown` / 未实测。详见 [PROJECT_KNOWLEDGE.md](docs/PROJECT_KNOWLEDGE.md)（含 [拒绝反馈切片](docs/PROJECT_KNOWLEDGE.md#knowledgeskill-拒绝反馈903-切片)）。

### 4.1.3 Agent Runtime Profile（#613）与 Pi 会话观测记忆（#815）

- **Agent Runtime Profile（`deepsonar.agent-runtime-profile/v1`）**：定义于 [`packages/shared-types/src/agent-runtime-profile.ts`](packages/shared-types/src/agent-runtime-profile.ts)，作为只读无密钥 Job 快照部分统一投影 `provider_ref`、`model_ref`、`reasoning_effort`、`context_window_tokens`、`extensions`、`system_prompt_ref`、`env_refs`、`native_options`（仅 `claude_code` / `pi` / `dsh` 三命名空间）与 `profile_fingerprint`。不建第二 Gateway，不存凭据值或环境变量值；不支持配置在 snapshot 解析边界 fail closed。
- **Pi 扩展（#2071）**：Hub 经 `list_available_agent_clis` 读取项目可用的扩展与兼容镜像。执行器按[冻结组件包](docs/EXTENSION_MATERIALIZATION.md)核对注册表、版本、手册指纹和网络要求，再准备加载文件。配置页区分冻结与准备记录。
- **受治理 Pi 会话观测记忆（`pi-observational-memory`，#815）**：锁定 canonical npm 版本与受审 wrapper 指纹并进入镜像 fingerprint，校验镜像 OM 专属下限（[`pi-extensions.ts`](packages/shared-types/src/pi-extensions.ts)）。
  - 内核签发独立 workload 凭据；Gateway 区分主任务与 memory 归因、按显式总/主/后台限额记账，并在终态撤销全部 workload token。
  - 仅内核证实未启动且持久结算零用量/`never_started` 的 transient 错误允许可见降级（不退请求次数），协议、权限或未知效果硬失败。
  - 历史预览/下载在截断发送前脱敏；记忆仅作上下文，不构成 Fact、Evidence 或完成 authority。详见 [FR-CAP-009](docs/architecture/01-system-specification.md#fr-cap-009-受治理-pi-会话观测记忆)、[ADR 0013](docs/architecture/adr/0013-governed-pi-memory.md)、[Gateway 专题](docs/PI_OBSERVATIONAL_MEMORY_GATEWAY.md) 与 [RPC 专题](docs/PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。

### 4.2 Plan（v2）

- **严格 v2 契约与目标来源解耦（#775 / #1589）**：新执行仅接收 [`Plan v2`](packages/shared-types/src/plan.ts)；v1 与 `hub_intent_adapter` 仅保留于不可变历史审计只读解析，旧适配代码已物理删除。目标区分 `origin`（`user` | `scheduler_default`）与独立开关 `require_operator_attestation`：授权用户可通过 CAS 写入或接管 Canvas objective、完成策略、有限预算与签收要求（默认 `require_operator_attestation=true`，允许显式关闭）；无持久化目标且无损坏键/历史 v1 时，Hub 可在多阶段依赖场景下自主读取内核按项目规则派生的默认目标（`origin=scheduler_default`、`require_operator_attestation=false`）并在 `submit_plan` 事务内原子落库，简单任务继续直接走普通 `submit_hub_decision`。模型只能提出与当前 objective/revision 逐字节一致的路线，不能重写目标、放大预算或重置 lifetime 计数。
- **多轮推进、依赖核验与签收门分离**：在累计任务、轮次、并行与无进展护栏内支持多轮重规划；已消费的 continue 语义事件按绑定 owner/Canvas/Plan 身份的持久水位去重。普通自动 Hub 唤醒不复活 `status=stopped` 的 objective（Finding 评论 `request_hub` 亦明确拒绝唤醒）。PlanTask 复用既有 Hub Intent admission，依赖就绪须核对当前成功 Attempt、来源事件、未替代 Artifact、`plan.output` 关联与宿主留存字节/hash；`plan_execution.stop_reason=complete` 表示工程路线留存输出齐全。当 `require_operator_attestation=true` 时，最终完成仍要求操作员全判据正向授权；当 `require_operator_attestation=false` 时，DAG 完成后 Hub 可恢复常规 `submit_hub_decision` 响应 Verify 补证或提交 `complete`，最终仍受既有 Verify、活跃工作与未结算效果硬门约束。详见 [ADR 0012](docs/architecture/adr/0012-plan-v2-execution.md)、[ADR 0030](docs/architecture/adr/0030-plan-v2-autonomous-dag-and-attestation-gate.md)、[Plan 重建规则](docs/PLAN_GAP_PROJECTION.md#多轮推进重启与停止)。
- **按需读图与预算门控**：Hub 初始只读有界 L0/overview（暴露 `available` / `origin` / `require_operator_attestation` 或 `autonomous_allowed` handle），通过 `graph_query(kind=plan_objective)` 按需只读获取完整 objective tuple（持久化目标或内核派生默认目标；预算、损坏记录、历史 v1 或 hash 不满足直接失败）。用量额度采用显式配置（普通请求、修正 token、验证轮数与图查询未配置不限，显式正数生效，详见 [USAGE_LIMITS.md](docs/USAGE_LIMITS.md)）；Gateway 额度跨 token/Attempt 累计，OM 与主请求上限取历史与当前有限值最小值（[透明网关预算](docs/MODEL_GATEWAY_TRANSPARENCY.md#预算与-om-迁移)）。
- **内核平台门禁非成功出口（#1002 P0-3）**：Reaper 对内核证实的 stopped objective 或完成修正次数/已知 token/原 deadline 耗尽的活动 Hub 提供受控非成功终止出口，保留已接受人工等待与同伴/报告阶段共享状态，不把 unknown 用量或销毁当作成功。详见 [AGENT_REPAIR_LIFECYCLE.md](docs/AGENT_REPAIR_LIFECYCLE.md#kernel-平台门禁出口1002-p0-3)。

### 4.3 失败反馈与修正

**所有供 Agent 调用的平台 API 遵循同一原则**：请求违规且可修正时，平台拒绝本次调用，在工具响应中明确告知错因、约束与重提方式，允许当前 Agent 继续执行已授权步骤；单次可修正错误不得触发任务阻塞、终止或转人工，依赖该结果的步骤须等成功回执推进。

| 类别 | Scheduler 行为 | 模型能否修正 |
| --- | --- | --- |
| `model_correctable` | 返回字段级反馈，允许同 Session 用新 revision/Idempotency-Key 重新提案 | 可以 |
| `transient_retryable` | 按已证安全策略有界退避或恢复，保持幂等语义 | 通常可以 |
| `unknown_external_effect` | 停止自动重放，转对账、`orphan` 或人工处理 | 不能猜测 |
| `permanent_failure` | fail closed，要求权限、配置、版本或快照修复 | 需外部修复 |

- **契约与脱敏**：`RepairFeedback`（`packages/shared-types`）至少包含 `category`、`code`、`operation`、`path`、`message`、`expected`、形状化脱敏 `observed_shape`（禁回显凭据/Provider 原文/不可信输入）、`current_state_ref`、`accepted_effects`、`idempotency_key`、提案/修正次数、剩余预算与 `next_action`。预算耗尽明确进入 `blocked` 或 `needs_human`。
- **完成回执、修正预算与诊断（#776 / #951）**：`mark_job_done` 在原 Control 通道保留持久拒绝/接受回执与 revision（`persisted_deferred` ≠ 效果结算）；C0/C1 分别提供 Hub 无效引用 scoped 刷新指引与完成门缺失项有界投影；完成拒绝可冻结独立 repair-token 限额（未配置/0 不限，Gateway 在 Job 锁内预留并遇未知用量停止，见 [REPAIR_FEEDBACK_DONE_REPAIR.md](docs/REPAIR_FEEDBACK_DONE_REPAIR.md) 与[验收矩阵](docs/REPAIR_FEEDBACK_ACCEPTANCE.md)）。缺 done 诊断按受权限保护的 Evidence 记录当前可归属产出与原回执状态，不推定责任或授予成功/重放（[#951](docs/AGENT_REPAIR_LIFECYCLE.md#完成失败诊断候选951)）。
- **边界**：`accepted` 语义为 durable receipt；`effect_pending` / `unknown` / `replay_policy=never` 严禁自动重放。基线缺口见 [REPAIR_FEEDBACK_BASELINE.md](docs/REPAIR_FEEDBACK_BASELINE.md)。

---

## 5. 当前执行闭环

```text
创建 Project / Canvas（可选 task_contract / device requirements / initial objective）
        ↓
Hub 读取有界 graph scope 投影（按需 graph_query）并提交 Intent / Plan v2
        ↓
Scheduler 做目标授权、权限、引用、预算、凭据/CLI、镜像与能力 admission
        ↓
Job → Attempt → provision → running → 一次性沙箱（强注 deepsonar-control）
        ↓
Control API：progress / fact / artifact / finding / human / done（三层校验 + durable receipt）
        ↓
finalizeJob：Verify、Research、下一轮 Hub 或 Report（savepoint 保护）
        ↓
Task Report / Finding Report / SARIF 导出 / 人工处置
```

- Hub 仅能提出工作角色 Intent，`verify_finding` 与 `report` 为 Scheduler 派生系统 Job；单 Canvas 同时最多一个活跃 Hub。
- Hub 仅可引用当前画布已投影的 canonical UUID 与数据库 Finding UUID；字段名、别名、跨画布 ID 与占位符均拒绝。
- 当前治理新执行 CLI 为 **Pi（默认）、DSH**；历史 Claude Code/Codex/OpenCode 归档仅供只读查看。

---

## 6. Finding、Verify、Research 和报告

### 6.0 项目 Finding 来源身份、查询与检索（#770 / #819）

- **来源身份（#770 A）**：使用 `(job_id, fingerprint)`，独立于 Control 幂等键；不同 Job 相同文本保留独立 Finding/Artifact，不继承验证或处置，同来源内容冲突直接拒绝。见[数据架构](docs/architecture/08-data-architecture.md#finding-来源身份770-a)。
- **项目交付查询（#770 B）**：服务端多选/文本筛选与游标分页，汇总与列表共用筛选条件并同步 URL。见[接口规格](docs/architecture/09-interface-specs.md#finding-项目查询770-切片-b)。
- **特征、词法检索与离线评估（#770 C/D / #819）**：Scheduler 维护可重建特征与持久词法候选账本（读取时复查双端来源与权限，失效即隐藏，不确认同问题或传播处置）。
  - 离线评估工具见 [PROJECT_FINDING_EVALUATION.md](docs/PROJECT_FINDING_EVALUATION.md)，特征研究见 [PROJECT_FINDING_RESEARCH.md](docs/PROJECT_FINDING_RESEARCH.md)。
  - 独立人工标注/留出阈值、Host 外部验证证书与强关系公开均未交付（`STRONG_RELATIONS_PUBLISHED=false`），保留 [FR-FIND-007](docs/architecture/01-system-specification.md#fr-find-007-可重建特征与关联质量边界)、[FR-FIND-009](docs/architecture/01-system-specification.md#fr-find-009-操作员见证身份与跨任务关联) 与 [ADR 0014](docs/architecture/adr/0014-operator-finding-identity.md) 边界。

### 6.1 Verify

- **自动验证阈值、人类默认关注口径与结构化 Fact 门禁（#2011 阶段 1）**：自动派生独立 `verify_finding` 的默认 `minVerifySeverity` 为 `medium`（覆盖 `critical`/`high`/`medium`，按项目规则 > `global_settings` > `MIN_VERIFY_SEVERITY` 解析，核对日期 2026-12-30）。人类侧默认统计与展示（任务列表、`/dashboard/overview`、`/dashboard/ops`、默认 `Findings` 列表与汇总、任务总报告正文及默认 SARIF）统一按所属项目有效 `minVerifySeverity` 收敛并排除已驳回（`refuted`/`false_positive`）、归档（`archived`）与确认误报（`rejected_fp`）；低于门槛原语与已排除记录保留在独立次级入口（`view=below_threshold` / `view=excluded`、`attention_scope`、报告文末折叠附录与显式 `include_all=true` 全量导出）。review/test/worker 复核结果须作为结构化 Fact 提交（含 `finding_id`、`subject_revision`、`ownership`、`expected`、`actual`、`outcome`）；普通文本 verdict 不计入门禁，Verify 不读 maker 文本自述（#399）。
- **版本化 Fact-first 策略（`strategy_id=fact_first`，v1）**：直接确认与 `verify_finding` 共用同一门禁路径；一般/CTF 场景 review+test 配对缺口记为 `advisory`，不写进 `missing_evidence`；冲突、来源失败、错误 `finding_id`/`subject_revision` 为必需阻断；无版本历史记录标 `legacy/unversioned`。
- **安全 Profile 强制断言（#590 / #576 / #578）**：
  - `used_fact_ids` 须在确认前 EXISTS 解析到合法真实 Fact（归属、ownership、来源 Job ≠ Finding 原 Job）；悬空引用阻断并 rework。
  - `security.vulnerability` / `security.misconfig` / `security.secret` 的 `confirmed` 要求独立 review≥1、合格 test≥1（含 `artifact_refs`）、`missing_evidence == []`、`attempted_refutation` 及非空已实证影响（`impact.observed_impact` 或 `impact.impact_flow`，或显式 `impact_waiver`；`impact.potential_impact` 与仅引用潜在假设的 `severity_rationale` 不得单独过门）；location/summary 中的 TODO/crbug/CVE 自动打 `known_issue` 标签。`emit_finding` 入口对 `security.vulnerability` / `security.misconfig` / `security.secret` 候选执行可修正实证证据质量门禁（[finding-impact.ts](apps/scheduler/src/finding-impact.ts)，核对日期 2026-12-26）：要求至少 1 条可定位实证引用（`evidence_refs` / 关联实证句柄 / `deterministic_poc`）以及非空已实证影响（`impact.observed_impact`、已实证 `impact_flow` 或显式 `impact_waiver`，省略 `impact` 或仅填 `potential_impact` 同样拦截）；不合规时返回 `RepairFeedback` 同会话闭环修正，单次拒绝不中止当前 Job，并在任务具备经完整性核验的冻结外部 Skill 且获准对应工具时可附带非阻塞纯计数发现指针（零自由文本）。
  - **域无关托管确定性复现验证器（[deterministic-poc-verifier.ts](apps/scheduler/src/deterministic-poc-verifier.ts) / [deterministic-poc.ts](packages/shared-types/src/deterministic-poc.ts)）**：复用现存 `canvas_nodes` / `findings` / `finding_verification_rounds`（不改表、仅追加新 Fact 不改写历史记录），支持 `exit_code_crash`、`differential_response`、`oast_receipt`、`log_pattern` 四类域无关客观预言机；对恒真弱断言（如 `exit 0` / `.*`）、缺失独立阴性对照组、SHA-256 摘要不符、未通过冻结目标授权核验（`authorization_verified !== true`）、越权镜像/目标及 `effect_pending`/`unknown`/`replay_policy=never` 全部 fail closed，不自动重放。平台托管执行产出严格投影为 `source_role = "platform_verifier"` 的独立结构化 Fact；`isQualifiedPlatformVerifierFact` 与快车道判定硬性要求 `authorization_verified === true`、`control_baseline_verified === true`、不可变观测摘要一致且 `source_job_id !== originJobId`（缺失或为 false 一律 fail closed）。在 `evaluateConfirmGate` 中高危/严重继续强制独立 `review + test` 双证核验边界，中危/低危具备合格平台确定性复现 Fact 时支持免额外 LLM review 的快车道收口，但绝不豁免实证 `observed_impact`、`subject_revision` 一致性、`control_baseline_verified` 阴性对照与不可变历史证据完整性硬门。
  - 可选冻结证明契约 `security.vulnerability.proof` v1（[vuln-proof-contract.ts](apps/scheduler/src/vuln-proof-contract.ts)，默认关闭）：要求固定 revision、攻击者控制点、前置条件、可达路径及静态或动态证据，缺工具/目标/设备降为 `inconclusive`。
  - **DeepSonar-Vulnology Lean 4 形式化验证桥接（#1553 / #1581 / #1809）**：在 Verify 确认主路径（`strategy.ok === true`）挂载常驻 `deepsonar-vulnology serve` 校验（[vulnology-client.ts](apps/scheduler/src/vulnology-client.ts)、[vulnology-gate.ts](apps/scheduler/src/vulnology-gate.ts)），并默认启用平台侧只读自动组装（配置见 [config.ts](apps/scheduler/src/config.ts) `config.vulnology`，`DEEPSONAR_VULNOLOGY_ENABLED=true`、`DEEPSONAR_VULNOLOGY_AUTO_REQUEST=true`、`DEEPSONAR_VULNOLOGY_ENFORCE=false`，核对日期 2026-12-24）。Control API 通过严格有界 Zod 契约（[vulnology.ts](packages/shared-types/src/vulnology.ts)，限制 `evidence` 键数/深度/字符串与 16 KiB 体积）在 `emit_fact.verification.vulnology` 与 `emit_finding.vulnology` 接收结构化证明前提与安全相对路径 + SHA-256 源码锚定，非法载荷返回可修正 `RepairFeedback`，合法载荷沿 `canvas_nodes.body_json.verification`、`findings.raw_json` 与 Artifact 扩展透传；Verify Prompt 投影（[verify-evidence-projection.ts](apps/scheduler/src/verify-evidence-projection.ts)）仅向模型暴露受限只读元数据与内核审计白名单，不回传提交者原始 `evidence` 值。无显式请求且开启 `autoRequest` 时，宿主仅从已采纳独立 Fact 的完整结构化机理字段组装受支持 `CWE-*` 规则（`host_auto_mechanism`），不支持或字段不全显式落 `not_applicable`（绝不从 maker 文本猜测补全），其余有独立支持 Fact 的场景组装纯策略快照 `finding.gate`（`host_auto_policy`）。门禁拆分 `deduction_proved`、`independent_evidence_bound`、`sources_anchored`、`artifact_anchored` 与 `formal_verified`：仅独立成功且修订版匹配的支持 Fact 在完成源码 SHA-256 核验并命中该选定 Fact、其来源 Job、当前 Finding 与当前修订版精确绑定的平台 CAS 权威冻结清单（`job_shared_asset_versions`，不跨其它复核 Job 合并，不放宽空 Finding 共享资产，也不采信提交方自报 JSON 摘要）后才记为 `status="proved"` 与 `formal_verified=true`；无源码锚定或缺少平台权威清单时均记为 `status="deduction_only"`（`formal_verified=false`），摘要与权威清单不一致记为 `rejected`；创建方 `emit_finding.vulnology` 仅作只读候选检查；历史记录缺失新字段时在只读报告与 Web 投影中保持 `null` / 未知，绝不按旧 `formal_verified` 升级推断。阻断判定执行分级 fail-open 并支持按 profile 白名单渐进切硬门（`DEEPSONAR_VULNOLOGY_ENFORCE_PROFILES`）：`unavailable`、`not_applicable`、`deduction_only` 与未强制要求的 `skipped_no_request` 永不阻断（不误杀黑盒/无源码或平台故障场景），仅完整性/来源绑定冲突或锚定可信前提下的 `rejected`/`safe` 置 `would_block=true`（并在 `enforce` 生效时阻断）；持 `admin` 权限的管理员可通过 `POST /findings/:id/vulnology/override` 显式填写原因与必填 `subject_revision` 记录可审计人工复核备注并写不可变审计（`finding.vulnology.override`），普通 `findings:write` 不可调用，备注绝不清除 `blocking` 或自动绕过既有形式化/完整性门禁、绝不伪造 `formal_verified=true`、不改写历史验证轮次或 `verify_status`、不触发额外任务或对外操作，且导出报告只展示已记录状态而不披露内部 `actor_id` 或备注正文（详细原因仅留存内部审计与认证 Web 详情）。Lean 4 IPC 与权威摘要查询优先在 DB 事务外预评估或观察期事务外异步补齐，客户端带并发队列上限（`DEEPSONAR_VULNOLOGY_MAX_PENDING`）与背压超时降级为 `unavailable`；同时输出 `would_block` / `auto_request` / `override` 指标、可操作 `formatVulnologyCorrectionHint`、Web 只读/覆盖投影与报告只读章节（[vulnology-report-projection.ts](apps/scheduler/src/vulnology-report-projection.ts)）。形式化核验仅担保条件可靠性，不替代独立 Verify、动态复现或人工处置。
- **证据留存追踪与用途投影（#1019 / #1697）**：确认记录的 `fact_evidence_trace` 通过 Artifact `source_event` 精确绑定来源 Attempt 并核验留存真实字节（`execution_assurance:not_attested` / `retained_bytes_verified`，不执行命令，详见 [EVIDENCE_TRACE.md](docs/EVIDENCE_TRACE.md)）；Fact 展示区分过程观察、关联证据与实际采纳证据（[事实用途](docs/EVIDENCE_TRACE.md#事实用途与待处理投影1019)）。`VerificationEvidence` 可选附加 `control_check`（严格有界、不含 `proof_path`），首期仅提供纯人工只读三维诊断 `control_check_diagnosis`（不进入 Verify Prompt、不改变角色引导与确认硬门），在 `GET /findings/:id/evidence-trace` 与 `GET /canvases/:id/facts/:nodeId` 拆分材料声明、留存字节完整性与独立结论/执行保证；无独立结论来源时恒保持 `insufficient_evidence` 与 `execution_assurance=not_attested`，绝不将自报 `outcome` 升格为独立结论或改写历史不可变 Fact（详见 [对照检查观察模式](docs/EVIDENCE_TRACE.md#对照检查观察模式1697)）。
- **三独立状态机与收敛保护（#890 / #1133 / #1206）**：
  - Fact `verification_status`、Finding `verify_status` 与人工 `disposition` 相互独立；人工不可直接改 `confirmed` 或把 rejected Fact 升为 `verified`。人工 `disposition=duplicate` 须绑定同项目 `duplicate_of`，单列聚合不改写 `verify_status`（#1206）。
  - **人工确认漏洞存在（#1264）**：有 `findings:write` 的操作员可记录 `confirmed_vuln`，无需平台技术验证先通过，也不改写 `verify_status`。处置与追加证据同事务记入审计；有 `tasks:read` 的读者才能查看逐次处置与对应证据。[接口规格](docs/architecture/09-interface-specs.md#人工确认漏洞存在1264)。
  - 具有 `findings:write` 权限的操作者可对 `needs_human` 的 Finding 以 CAS 显式记录无定论技术收口（新增终结轮次并同事务写审计，见[人工结束技术验证](docs/architecture/09-interface-specs.md#人工结束技术验证1133)）；补证入口复用画布设备要求冻结，无进展刹车尊重配置开关（[运行时规则](docs/architecture/06-runtime-view.md#verify-补证无进展开关1133)）。
  - 调度器可按一致证据更正验证修订说明、范围和锚点，保留审计并支持撤销，不能改写冻结事实或人工处置。按项目和类别统计自动升级，UTC 当日达到阈值后转为策略缺口，详见[验证升级](docs/architecture/09-interface-specs.md#人工投递与验证升级2098)。
  - Verify 的人工提案仅用于风险取舍，必须给出 `category=risk_acceptance` 和唯一决定项 `single_decision`。未开始投递的人工消息在 10 分钟后标记投递失败，已开始但结果未知的消息仍按原有效果对账，禁止自动重发。详见[接口规格](docs/architecture/09-interface-specs.md)。
  - Hub 证据唤醒按门禁指纹边沿触发（从未有过证据的 pending 必唤醒）；停滞未收口按原因分类收敛（#890）：预算/取消/停滞/陈旧/未知原因归 `inconclusive`（未知计入 `deepsonar_verify_policy_gap_total`），仅能力边界升级 `needs_human`，并写入 `paused_reason=verify_unclosed:…`，禁止静默停机。

### 6.2 Research

- **已知性与覆盖前沿（#581 / #1579）**：「未找到反证」≠ `confirmed`。known issue 在 pinned revision 仍受影响时不得自动降级；覆盖率须有可解释分母（#1579 已落地 `canvas_coverage_items` 定列骨架、`CompletionPolicy.convergence_mode` 默认 `reachability` / 显式 `coverage` 收口门、受治理 `list_coverage_frontier` / `upsert_coverage_items` 与 `GET /canvases/:id/coverage`，以及带 `preconditions` 前提边界的负向 `Fact`；覆盖前沿只作规划与收口辅助视图，不替代 `goal_review` 与 `Verify` 硬门，真实模型召回率收益保持 `unknown`）。
- **项目级聚类、显式重聚类与提交前跨画布查重（#1294 / #1318 / #1725）**：同项目跨 Canvas 的重复 Finding 共用 canonical anchor，原始 Finding 与证据保留。画布接口 `GET /canvases/:id/finding-research` 只投影本画布成员引用的组。`finding-research-v2` 规则（[policy.ts](apps/scheduler/src/domains/finding-research/policy.ts)、[anchors.ts](apps/scheduler/src/domains/finding-research/anchors.ts)）在保留 CJK 双字切分与「无文本交集时同文件同类别不单独合并」约束的基础上，新增非权威启发式上游锚点（上游 Bug/crbug、CVE、GHSA、OSS-Fuzz 与显式修复 commit SHA，排除受检基线提交与否定/对比/参考语境，且不同上游 Bug 锚点冲突时不误合并）、`location` 仓库/提交前缀与版本括号后缀规范化，以及有界前段摘要防长文稀释。存量项目可通过显式幂等入口 `POST /projects/:id/finding-research/recluster`（或 `pnpm finding-research:recluster`，默认只读 `dry_run`）全量重聚类，仅更新 `finding_research*` 表并按成员真实 `canvas_id` 清理孤立组，同时单独报告簇内 `verify_status`/`disposition`/`severity` 冲突而不改写 `findings` 真相表；对含相反验证/处置结论（`has_opposing_verdict`）的冲突簇，`apply` 跳过归属改写并保留成员原有独立归属，供有权限人员单独裁决。Agent 侧 `graph_query(kind="findings", scope="project")`（可选 `query`/`location`）提供绑定当前 Job 项目的有界只读查重摘要（不含全文 `summary`、跨画布不进 `referable_ids`）；按需读取单条历史 Finding 详情使用 `graph_query(kind="finding_detail", scope="project", finding_id)`（#2017，对齐 `task-compose` 字段白名单、优先返回最新成功报告 Markdown 并剥离 7 类凭据键，不暴露 `raw_json`、不写入 `referable_ids`）。两种项目级查询均对验证任务、`review` 任务或角色及冻结为 `independent_review` 的任务返回 422。读取前复查持久化 Job，无法确认盲审范围时也拒绝，并提示改查当前画布（#2055 / #2146）。`emit_finding` 接受后返回非阻断 `duplicate_candidates` 提示。
- **只读辅助层**：`dedupe_reason` 和相对 `priority_score` 用于研究排序，带 `known_issue` 的条目在同一严重度内降档，列表和详情标注已知问题与上游标识，不改 severity、`verify_status` 或报告收敛。写失败须显式记录并用 savepoint 隔离，不回滚主 Finding/Report 写入。

### 6.3 Projection

Finding 变为 `confirmed` 后生成冻结输入的 Finding Report（单项 `finding_report` 默认走免 LLM 沙箱的确定性直出快速路径，见 [`deterministic-finding-report.ts`](apps/scheduler/src/deterministic-finding-report.ts)，经 `claimed→provisioning→running→succeeded` 状态机与 `lease_expires_at` 租约收口，仅 `task_report` 或显式 `llm_polish=true` 走模型，#1796），Canvas 收敛后生成版本化 Task Report（冻结输入经无损去重消除 `findings` 双倍序列化）；相同输入幂等、输入变化追加版本，失败不改写内部事实。Task Report 覆盖门逐项核对精确唯一 Finding ID 位于正确状态二级章节，缺项/错栏/重复/数值失真时由冻结输入生成确定性完整模板（不受模型 `summary` 字节上限限制）。

**任务总报告先给结论，再给依据（#1250 / #1251）**：平台结果摘要、审计摘要、原始投影全部置于模型或外部正文之前。未知不写成失败。Markdown 下载与网页按同一正文顺序读取。不可信正文尾部未闭合时，不会吞掉前面的可信区块。见[接口规格](docs/architecture/09-interface-specs.md#任务总报告的读者口径125012512026-11-24)。在此基础上，`task_reports` 与 `finding_reports` 可选保存经服务端严格白名单校验的只读 OpenUI Lang 交互报告引用（`openui_uri` / `openui_sha256`，schema 108，#1909），支持 `GET /reports/:id/openui` 与零外链单文件离线交互 `GET /reports/:id/html` 导出（共享渲染器见 [`openui-report-html.ts`](packages/shared-types/src/openui-report-html.ts)，#1911）；历史报告缺失或校验失败时自动回退 Markdown 与确定性模板。

---

## 7. Job、Attempt 和恢复

```text
pending → claimed → provisioning → running → succeeded
                         │             ├→ waiting_human → pending
                         └─────────────└→ failed / timeout / cancelled / orphan
```

### 7.1 调度、认领与配额（#1118 / #1123 / #1180）

- **统一调度（删除项目任务队列，#1180）**：已彻底移除项目任务队列（schema 79，无兼容分支），所有任务统一受 Scheduler 与六档并发控制（全局/项目/Provider/凭据/模型/Agent CLI）。详见 [PROJECT_TASK_QUEUE.md](docs/PROJECT_TASK_QUEUE.md) 与 [ADR 0026](docs/architecture/adr/0026-remove-project-task-queue.md)。
- **调度配额默认与跨项目公平领取（#1118 / #1123）**：全局 `maxGlobalJobs` / `maxJobsPerProject` 默认 `null`（不限），`maxConcurrentProvisioning` 默认 `2`（未落库覆盖的旧部署升级后同样按 `2` 生效；显式库值 `null` 或 `PROVISION_CONCURRENCY=unlimited` 维持不限），项目 `null` 继承、项目 `0` 暂停（显式正数与环境变量保留，见[调度配额](docs/architecture/06-runtime-view.md#默认不限的调度配额1123)）。跨项目采用项目服务序号与有界 keyset 候选页公平领取（[公平领取](docs/architecture/06-runtime-view.md#持久跨项目公平领取1118)），按 `advisory lock → 排序 Canvas → project → Job → Attempt` 取锁并重核暂停/scope/配额，忙锁候选不耗槽位。`pg_notify('deepsonar_jobs')` 为主唤醒，`SKIP LOCKED` 遇临时锁竞争时合并一次延后唤醒，不退化为轮询（[认领唤醒](docs/architecture/06-runtime-view.md#行锁竞争后的认领唤醒)）。

### 7.2 效果账本、对账、清理与完成恢复（#871 / #874 / #899 / #903 / #945 / #946 / #1002）

- **Attempt 与效果账本**：外部动作先写 `job_attempt_effects`（`effect_pending`），观察结果后写 settlement；`unknown` 或 `replay_policy=never` 禁止自动重放。仅明确宿主证据证明未调用外部创建才可结算为 `never_started`（缺少 `sandbox_id` 不足以证明）。
- **周期对账与人工等待保护（#874 / #946）**：内置周期对账仅自动结清有确凿账本/节点证据的在途效果（`gateway_model_request`、`canvas_delivery`），`undecided` 维持 `unknown`、绝不重放；`interrupted` 不入终态枚举，`agent_run` 保持未知。Reaper 判 `waiting_human` 超时前先定向对账，有未结清效果或本轮有进展时不记 `human_timeout`（[#946](docs/AGENT_REPAIR_LIFECYCLE.md#人工等待超时与未结清效果946)）。
- **历史效果人工结清（#899 / #1002 P1-9）**：CLI（[deploy/README.md](deploy/README.md#未知效果的人工结清899)）与管理 API `POST /jobs/:id/effects/:effectId/settlement`（[单条效果结清](deploy/README.md#管理-api-的单条效果结清1002-p1-9)）允许管理员以书面证据结清历史非活动 Attempt 效果；拒绝覆盖旧证据、不自动入队、不改 `replay_policy` 或预算。
- **终态撤销、共享卷锁与文件投影（#871 / #945）**：
  - `finalizeJob` 同事务撤销 Job/model/Control token 并写审计；终态后派生 Hub/Report 在 savepoint 内核验目标 grant，拒绝时暂停 Canvas 而不回滚前驱终态。
  - 共享卷受同 Job 独立 PG session 生命周期锁与最新 Attempt fence 保护，使用 generation 卷名，清理前重验所有权；Job 已删除时仅凭本库 `audit_logs` 分配回执回收新分配的精确 Docker 卷（前提为单数据库谱系独占 Docker daemon，未额外绑定安装/宿主作用域前禁止克隆/恢复库与原库共享同一 daemon 自动回收；无分配回执且本库无对应 Job 的历史存量卷永久保留、需人工核对后手动清理，绝不自动删除，见 [SHARED_ASSET_BLOB_STORE.md](docs/SHARED_ASSET_BLOB_STORE.md#跨-attempt-共享卷生命周期871)）。
  - Task/Finding Report 精确输入字节随 SQL 原子提交，领取后、runtime IO 前再投影文件；纯 DB 冲突重试保留原始 SQLSTATE，不含文件 IO 或未知效果重放（[#945](docs/architecture/08-data-architecture.md#report-输入与文件投影945)）。
- **完成恢复与重试前检（#874 / #903 / #1126 / #1236）**：完成恢复 v1 仅允许 Scheduler 冻结授权的精确对账/停止提案进入原事务（[REPAIR_FEEDBACK_DONE_REPAIR.md](docs/REPAIR_FEEDBACK_DONE_REPAIR.md#completion-recovery-v1)）；Web 恢复面板按当前动作与权限结论优先展示，技术诊断默认折叠（[#1126](docs/architecture/05-building-blocks.md#job-恢复提示1126)）。清空重试先做确认前检查展示历史保留原因，实际提交仍在事务内按当前状态重验（[#1236](docs/architecture/09-interface-specs.md#清空重试的确认前检查1236)）。Job `resume` 沿用冻结快照，`rerun-current` 才重解当前配置并重冻（身份漂移返回 `SNAPSHOT_STALE`）。
- **OpenSandbox 创建熔断与鉴权探针（#1046 / #1119）**：进程内熔断以真实 provision/create 5xx 驱动（窗口、半开单名额 canary、指数退避上限及 episode 归因隔离，日志仅留允许名单失败码，不截断保存错误原文）；生产/远程 Worker/K8s 共用同一鉴权 List 探针；熔断状态独立于重放权限，未知效果继续禁自动重放。详见 [OPENSANDBOX_1_2_UPGRADE.md](docs/OPENSANDBOX_1_2_UPGRADE.md#创建熔断与鉴权管理探测1119--1046) 与 [ADR 0015](docs/architecture/adr/0015-governed-completion-recovery.md)。

### 7.3 全局暂停、平台版本发现与维护升级（#740 / #842 / #1124 / #1899 / #1905）

- **全局暂停领取**：`POST /platform/claims/pause` 持久化到 `global_settings` 单例行（缺失 fail closed 视作暂停），仅阻断新 `pending → claimed` 不杀在途；`GET /platform/claims` 报告在途与全库阻断性 `effect_pending`/`unknown`（`unknown_effect_attempts` 与升级计划、`waiting_human` v2 校验及宿主机排空 SQL 统一复用同域账本 `gatewayUsageAwaitingVerification` 谓词排除仅待核实用量的网关记录，同时原样保留底层 `unknown` 与 `replay_policy='never'`，三者归零即排空，`waiting_human` 单列，#1899）。维护升级 `pauseAndDrain` 在暂停领取后直接按单调时钟统一截止时间轮询目标库权威 SQL 排空并拒绝到期后的迟到成功结果，避免受旧版 Scheduler 统计口径阻塞（#1905 / #1906）。
- **不可变平台镜像部署契约**：Compose 强制要求 `DEEPSONAR_SCHEDULER_IMAGE` / `DEEPSONAR_WEB_IMAGE` / `DEEPSONAR_IMAGE_ADMISSION_IMAGE=<registry>/<name>@sha256:<digest>` 与显式 `DEEPSONAR_VERSION`（`DEEPSONAR_IMAGE_TAG` 已物理删除）；registry 通道由 `deploy/platform-release-catalog.mjs` 单点定义（`github`/`dockerhub`/`aliyun-acr`），cosign 验签恒用 `registry_refs.github`（#842）。
- **维护模式候选库重建与历史库回收**：跨 schema 升级进入维护模式，停写排空、冻结源库并验证备份后重建候选库，配置离线预检从 [`settings-validation.ts`](apps/scheduler/src/settings-validation.ts) 单一真相源复用规则白名单与 `StoredProjectConfig` 并校验密钥与全量凭据 AES-GCM（#1899）；激活前/后恢复边界分明，无人值守默认关闭。历史候选库回收（#1124 B）提供默认预览与显式审批执行，保留当前库、最近恢复源及未决引用（[GENERATION_GC.md](deploy/GENERATION_GC.md)）。详见 [deploy/README.md](deploy/README.md)、[UPGRADE_REHEARSAL.md](deploy/UPGRADE_REHEARSAL.md) 与 [ADR 0008](docs/architecture/adr/0008-maintenance-candidate-upgrade.md)。
- **发布恢复边界**：仅复用绑定 GitHub 原运行/成功阶段/artifact 摘要的冻结载荷与原签名回执，默认分支恢复身份与原 tag 发布身份分离，不重建镜像、不移动 tag、不重签名（[恢复身份与原发布证据](docs/RELEASE_RUNTIME_IMAGES.md#恢复身份与原发布证据)）。

---

## 8. 配置、快照和运行时

### 8.1 配置优先级、提示词组合与凭据先行解析（#594 / #690 / #697 / #757 / #914 / #966 / #1002 / #1078）

- **优先级与只收紧**：固定 **Job > 角色/项目 > 平台 > env 引导**；`platform_tools` / `runtime_knobs` 只取 min/AND 收紧，不放宽安全硬门（#697）。其中单条 Shell 命令超时 `shellCommandTimeoutSec` / `shell_command_timeout_sec`（默认 `300s`，范围 `10–10800s`，核对日期 2026-12-14，Chrome 长工具镜像按 `CHROME_JOB_STALL_SEC` 兜底）作为跨 CLI 平台统一配置冻结到新快照，仅作用于受治理 CLI 的 bash/shell 命令（不覆盖文件读写、MCP 或子代理调用），并由全部受治理 Agent CLI 适配器执行（Pi 经受治理扩展注入并结合剩余 `DEEPSONAR_JOB_DEADLINE_AT` 动态封顶 `bash`/`powershell` 超时，且在超时 `tool_result` 附非控制面自愈提示，余量与下限常量见 [`pi-shell-timeout.ts`](packages/runtime-sandbox/src/pi-shell-timeout.ts)，#1819；DSH 经 `bash-local` 写入 `timeoutMs` / `maxTimeoutMs`）。沙箱资源（#1534）分离平台默认（`DEEPSONAR_SANDBOX_*`）与平台硬上限（`DEEPSONAR_SANDBOX_MAX_*`，未设置时等于默认且启动校验 `default <= max` 落于边界内，非法 fail closed）；全局与项目 `RoleConfig` 均可在平台硬上限内配置 `cpu` / `memoryMiB` / `pidsLimit`（越界返 `SANDBOX_LIMITS_EXCEED_PLATFORM`），`capDropAll` 与 `noNewPrivileges` 仍由服务端锁定。所有创建入口（含 retry、自动 Hub、Verify、补证、Report）统一冻结 `agent_snapshot_json`，缺损历史快照不自动回退当前配置，仅在可信无效果前提下允许显式 `rerun-current`（[#943/#948](docs/AGENT_REPAIR_LIFECYCLE.md#创建入口补齐与缺损快照诊断943--948)）。
- **目标环境（#1320）**：创建任务时可声明目标软件与版本；显式值优先，否则使用项目默认值。目标环境冻结到 Canvas 与 Job 快照，供知识检索使用。无默认值时保留未声明；项目默认读取失败时拒绝创建，不用历史环境猜测。见[目标环境读取](apps/scheduler/src/domains/project-task/project-environment.ts)与[知识过滤](docs/PROJECT_KNOWLEDGE.md#按适用软件版本检索1219)。
- **终态快照归档第一阶段（#1313）**：已接线的终态路径在状态事务内将 `jobs.agent_snapshot_json` 归档至 `job_snapshots`；仅在摘要变化时刷新归档。读路径仍使用 `jobs`，未回填历史终态。镜像自动撤销路径不写归档，归档不能当作完整终态历史。见[归档实现](apps/scheduler/src/domains/job-lifecycle/terminal-snapshot.ts)与[数据库基线](database/schema.sql)。
- **提示词组合（`prompt.composition` v1，#594 / #1888）**：平台必需协议恒纳入不可覆盖；内置角色默认提示词基线收敛于只读代码模块 [`builtin-instructions.ts`](apps/scheduler/src/domains/role-config/builtin-instructions.ts)，用户自定义层通过 `instructions_mode`（`append` / `replace`）叠加，按 **任务派发 → 项目 RoleConfig → 全局 RoleConfig → 平台内置基线** 组合生效（非内置角色无平台基线）；基线状态区分 `current` / `updated` / `unacknowledged`，确认与重置均绑定基线摘要或版本号防并发覆盖（#1888，schema 107）；记录各层版本、摘要与注入通道（CLI 不支持则拒绝），自然语言不扩权。
- **统一网关优先与 CLI 无关共享凭据（#690 / #757 / #1078 / #1554）**：
  - 新增首选 `gateway` Provider（支持 Magpie 等多协议统一网关，同时兼容 `pi` / `dsh`），并保留直连单协议 `anthropic` 与 `openai`。`llm_provider` 凭据默认 `agent_cli = null`（按协议兼容矩阵跨 CLI 共享；`gateway` 禁止限定单一 CLI，显式设置 `agent_cli` 时保留单 CLI 锁定，已退役值仍 fail closed）；`role_credentials` / `batch-bind` 已删。
  - Scheduler 先按项目作用域、active、Provider、模型与显式白名单筛选凭据，结合项目/Hub CLI 偏好确定目标 CLI（默认 `pi`），并在快照阶段按目标 CLI 自动合成 `.pi/agent/models.json` 或 DSH `llm-pi-ai` 配置；多账号池按三层（凭据/模型/Provider）最小余量比例降序、在途数升序等规则排序，全满则冻结等待并合并唤醒，不计排队时间为执行超时；无法消歧返 `provider_credential_multi_match`，失效白名单返 `provider_credential_allowlist_stale`。详见[运行时视图](docs/architecture/06-runtime-view.md#凭据与-cli-解析757)与 [ADR 0028](docs/architecture/adr/0028-unified-gateway-provider-model.md)。
  - 选模支持 `model_selection_mode`（`all_discovered` 默认同步 `/v1/models` 并优先展示 Magpie 路由组 ID 如 `group/*`，或 `allowlist` 仅启用已选子集）与 `default_model`；历史固定方言凭据仍按 `settings_config_json` 解析。未绑定共享凭据按最终有效 CLI 校验自动发现的结构化模型目录，默认 CLI 偏好仅用于打破平局；持久化旧目录读取边界归一化历史退役 CLI，新写入仍严格校验，并仅凭 PostgreSQL `42703` 识别 `SCHEMA_DRIFT`（#1598）。无论何种模式，Job 创建仍将单一模型/路由组与预算冻结进不可变快照；项目默认模型与创建诊断见 [#966](docs/architecture/09-interface-specs.md#项目默认模型与创建冲突966)。
- **凭据引用保护与安全删除（#914 / #925 / #1002 P1-7A）**：凭据删除与项目设置/OCI 扫描共用凭据行锁，活动引用与未结束 Job 阻止删除（[凭据引用保护](docs/architecture/09-interface-specs.md#项目凭据引用保护914-切片)）；删除事务先撤销全部 Gateway token 再删秘密，保留历史 token/usage ledger 身份与已用额度（[删除凭据与历史预算](docs/MODEL_GATEWAY_TRANSPARENCY.md#删除凭据与历史预算1002-p1-7a)）。
- **数据库重建身份与 ACL 保全（#757 / #1002 P1-6 & P2-13）**：旧库跨 v60 重建执行角色身份复核，仅管理员显式 `--reset-role-identity` 重置（[database/README.md](database/README.md#v60-角色身份复核757)）；直接重建同事务保存并恢复 `public` 有效 ACL、默认授权与列级 grant option（[重建授权保全](database/README.md#重建授权保全1002-p2-13)）；Canvas/Finding 级联外键补全前导列索引（[节点引用索引](database/README.md#canvas-节点引用索引1002-p1-6)）。

### 8.2 Model Gateway 透明传输与凭据防泄（#923 / #1032 / #1082 / #1097 / #1230 / #1252）

- **透明原字节传输（#923 / #1554 / ADR 0017 / ADR 0028）**：新 Job 冻结非秘密 provider 配置摘要（支持 secret-only 轮换与模型目录刷新，目标或业务头变更拒绝）；已授权请求保持原方法/路径/头/body，认证、目标、framing 与逐跳连接策略（[#1097](docs/MODEL_GATEWAY_TRANSPARENCY.md#managed-proxy-的逐跳连接策略1097)）由内核控制；`gateway` 凭据按请求路径（`/v1/messages*` vs OpenAI 路径）自动切换协议与鉴权头（Magpie 实例附带 `User-Agent: DeepSonar` 归因），响应/SSE 原字节流式转发，usage 旁路观察。Pi 与 DSH 通过原生/锁版本 SDK hook 逐次协商预算（历史 Claude Code 归档仅只读保留，不再用于新执行）。
- **额度咨询与结算探针（#1260 / #1262）**：`GET /gateway/_allowance` 只投影所需快照字段，不锁 Job/Attempt/token 行，也不预留额度。正式模型请求仍在锁内重新准入。Pi 结算探针收到 `404` 时按无证据处理：不得据此重试，也不将其转成 Job 终态错误。详见 [Gateway 接口](docs/architecture/09-interface-specs.md#gateway流和导入接口) 与 [探针与日志](docs/MODEL_GATEWAY_TRANSPARENCY.md#managed-proxy-的访问日志1262)。
- **结算时序、用量诊断与同 Job 恢复（#1002 P1-9 / #1082 / #1230 / #1252）**：
  - 结算回执按同 Job、原 token、请求 ID、workload 与 `gateway_model_request` 唯一持久身份查询（[#1230](docs/architecture/09-interface-specs.md#gateway流和导入接口)）；未压缩 Responses SSE 完成块有界暂存至上游结束与账本落盘（[#1252](docs/MODEL_GATEWAY_TRANSPARENCY.md#responses-完成尾部与结算时序1252)）；最终用量与安全形态诊断保留 ≤2 KiB 无秘密摘要（[#1082](docs/MODEL_GATEWAY_TRANSPARENCY.md#anthropic-最终用量与安全形态诊断1082)）。
  - Gateway 503 仅在内核证实未启动时允许降级；Pi 与 DSH 的同 Job 模型失败恢复仅对无内容且具 scoped Kernel `no-start` 证明的失败消费创建期冻结恢复许可，不退额度、不改 `never` replay policy（[Job-scoped 模型恢复](docs/MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9)）。
- **凭据出口替换（#1032）**：Pi 主执行/OM 与 DSH 在 SDK 出口及 Claude PostToolUse 对已登记受管凭据做精确替换，Gateway 原字节守卫与拒绝审计继续兜底（[普通文本凭据出口](docs/MODEL_GATEWAY_TRANSPARENCY.md#普通文本凭据出口1032)）。详见 [MODEL_GATEWAY_TRANSPARENCY.md](docs/MODEL_GATEWAY_TRANSPARENCY.md) 与 [ADR 0017](docs/architecture/adr/0017-transparent-gateway-settlement.md)。

### 8.3 运行时适配器、沙箱与镜像治理

- **受治理 CLI 适配器边界（Pi、DSH；历史 Claude Code / Codex / OpenCode 仅只读归档，[`packages/runtime-sandbox`](packages/runtime-sandbox)）**：
  - 平台控制操作采用 HTTP bootstrap 消除与 CLI 原生工具的提示歧义（[#1094](docs/AGENT_CLI_RUNTIME_ADAPTERS.md#平台-operation-的-http-bootstrap1094)），并为非只读授权控制面 Job 注入轻量受治理 HTTP 包装命令 `deepsonar-ctl`（[`control-cli.ts`](packages/runtime-sandbox/src/control-cli.ts)，进程内读私有令牌、自动附带幂等键与完成修订头、脱敏最小化错误码、严禁自动重放 `POST`，只读会话禁止物化，不构成第二通道，#1819）；运行器失败保留结构化终态与进程/传输来源，严禁因已接受完成吞掉真实非零失败（仅 #1045 精确完成拒绝退出码窄例外，见 [runner failure provenance](docs/AGENT_CLI_RUNTIME_ADAPTERS.md#runner-failure-provenance-919)）。
  - **Pi**：目录 ID 路由歧义在 provision 前以 `PI_MODEL_UNAVAILABLE` 失败；单次模型错误先等进程内部重试并按消息回滚失败输出（[#1072](docs/AGENT_CLI_RUNTIME_ADAPTERS.md#pi-单次模型失败与内部重试边界1072--1545)）；请求失败保留脱敏阶段/原因分类（[#1083](docs/AGENT_CLI_RUNTIME_ADAPTERS.md#pi-请求失败诊断与分类1083)）；截断恢复（`length`）走同 Session 有界查询/压缩/短反馈而非通用 nudge（[PI_MODEL_BUDGET_RECOVERY.md](docs/PI_MODEL_BUDGET_RECOVERY.md)）；大输出按预算脱敏落盘并在 manifest 确认后支持按 hash + JSON Pointer 回读（[PI_RPC_PAYLOAD_LIMITS.md](docs/PI_RPC_PAYLOAD_LIMITS.md)）。
  - **DSH**：锁定完整 npm 依赖闭包，版本以 [`agent-harness/runtime-images.json`](agent-harness/runtime-images.json) 为准，唯一入口 `dsh --profile`（`deepsonar` profile 禁用 spine/UI/遥测/外部发现，Standard 用 native tools，PTC 用 `run_code`）；仅归档 `session.v4.jsonl`（历史 v0–v3 只读兼容）；有活跃子代理时不提前触发完成门；跨进程持久 resume 不支持，返回 `CONTEXT_RESUME_UNSUPPORTED`。
  - **PTY 退出与清理（#1088 / #1092 / #1143 / #1339）**：仅有效退出帧证明退出码；在本地连接清理前冻结失败来源和连接时长，区分远端中断与宿主主动关闭。进度消费须给 WebSocket 保活让出事件循环。先撤销旧凭据，再按原 Job/Attempt/Sandbox 归属有界销毁和对账。诊断和清理成功都不构成续做授权。见[PTY 退出诊断](docs/AGENT_CLI_RUNTIME_ADAPTERS.md#opensandbox-pty-退出诊断1088)与[精确对账](docs/AGENT_CLI_RUNTIME_ADAPTERS.md#pty-清理事实与精确对账1143)。
- **OpenSandbox 版本与执行结果（#1485 / #1645）**：SDK、execd、定制 egress 基底与外置 Kubernetes Compose 固定为 1.3.0，Docker 路径默认 Server 镜像升级固定为官方 1.3.1 不可变摘要（纳入 Docker egress 宿主端口发布冲突换端口重试，#1645），无终态的前台命令不再报成功；入口、出站模式、Scheduler 恢复策略和权限不变。见 [1.3.1 端口冲突验收](docs/OPENSANDBOX_1_2_UPGRADE.md#server-131-升级与-linux-宿主端口冲突验收1645) 与 [1.3.0 兼容性验收](docs/OPENSANDBOX_1_2_UPGRADE.md#正式版-130-兼容性验收1485)。
- **沙箱交付前权限核验（#432 / #2069）**：冷创建、预热入池和移交均需[宿主回执](docs/architecture/10-security-and-trust-boundaries.md#沙箱主容器权限核验2069)。Docker 必须丢弃全部能力、禁止新增权限，不允许添加能力或关闭 seccomp/AppArmor。仅 Kubernetes/Kata 为 execd 指定用户请求 `bootstrap.execd.isolation=enable`，风险落在**主沙箱容器**：上游可授予 `CAP_SYS_ADMIN` 并设置 `seccomp/apparmor=unconfined`。主容器的例外不适用于初始化容器。固定版会生成超出授权的特权安装器，[Kata 交付受阻](docs/architecture/12-risks-and-tech-debt.md#2-当前实现债务)。越界或缺证拒绝交付。远端 Worker 当前不能出具宿主权限回执，领取和预留前即排除其容量。
- **OpenSandbox 准入与沙箱探活（#1002 / #1394 / #1791 / #1797）**：SDK 不自行重试唤醒，Scheduler 保有恢复权；`Sandbox.create` 按 `provisionTimeoutSec` 传入有界 `readyTimeoutSeconds`（默认 `90s`，核对日期 2026-12-14），部署模板 `readiness_timeout_seconds` 设为 `60.0s`（核对日期 2026-12-14）；受管一次性新沙箱在透明拦截且未显式覆写时自动注入 `MITM_CA_STABILIZE_WINDOW=0`，工作区支持批量物化与纯内存 USTAR tar 批量上传原语（[`runtime-tar-upload.ts`](packages/runtime-sandbox/src/runtime-tar-upload.ts)，严格阻断符号链接逃逸与路径冲突且对自定义权限/安全拦截 fail closed），并默认启用无凭据纯净预热沙箱池（[`sandbox-pool.ts`](packages/runtime-sandbox/src/sandbox-pool.ts)，默认 `DEEPSONAR_SANDBOX_WARM_POOL_SIZE=2`，设为 `0` 可关闭，配置见 [`config.ts`](apps/scheduler/src/config.ts)，核对日期 2026-12-24；严禁接触凭据/挂载/流量审计，借出即消费永不回池）；确定性只读共享资产支持独立命名空间不可变 CAS 卷复用原语（[`shared-assets-cas-volume.ts`](packages/runtime-sandbox/src/shared-assets-cas-volume.ts)，Scheduler 运行期默认接线并配定时空闲回收 [`shared-assets-cas-gc.ts`](apps/scheduler/src/shared-assets-cas-gc.ts)，按需动态交付强制绕过保持隔离），`hub_reason` 与无显式冻结来源 `report` 跳过冗余建卷；[`deploy/Dockerfile.agent`](deploy/Dockerfile.agent) 采用多层共享并显式声明 `ENTRYPOINT []` 以恢复跨镜像 Page Cache 共享。托管 Docker 资源由 init gate 核验，provision 失败先写脱敏 `job.provision_failed` 审计再清理。私有文件协议在进入凭据写入前先对 `/command` 与 PTY 通道做有界只读探活，并对进程启动握手阶段失败做有界退避重试；探活失败单列 `host_unavailable`，凭据写入发出后或结果未知时依然 fail closed、禁止自动重试。见 [OpenSandbox 专题](docs/OPENSANDBOX_1_2_UPGRADE.md)和[私有文件协议实现](packages/runtime-sandbox/src/private-job-files.ts)。
- **镜像准入、退休、手册与运维（#724 / #726 / #754 / #952 / #964 / #979 / #992）**：
  - [镜像扫描租约](apps/image-admission/src/scan-lease.ts)由准入进程领取和续期。维护排空看租约，不看扫描已运行多久。只有当前持有者能在同一事务内写入扫描结果和镜像版本（#2049）。
  - 镜像须来自已准入市场、按不可变 digest 执行；第三方经 `apps/image-admission` 扫描批准。基础镜像 CLI/OM npm closure、Debian 快照与原生资产按固定摘要冻结构建（[ADR 0018](docs/architecture/adr/0018-frozen-base-build-inputs.md)）；DSH/Pi OM 启动前核对镜像内治理代码（[#979](docs/RUNTIME_IMAGE_GOVERNANCE_979.md)）。官方目录 `versions[].tools` 同步写入 `runtime_image_versions.tools_json`（空输入不覆盖已有非空清单），本地采纳与本地官方登记采用零进程 `docker create/cp/rm` 有界 tar 提取与权威摘要校验（[`runtime-image-local-inspection.ts`](apps/scheduler/src/runtime-image-local-inspection.ts)），并经 `list_available_runtime_images` 按需透出工具名而不提前写入首轮提示词（#1815）。
  - 退休镜像由共享精确 key 策略阻断回流、登记、启用与新执行，历史快照不改写（[#952/#964](docs/DEPRECATIONS.md#软件拒绝边界9642026-11-07-核对)）。
  - 每个官方镜像须携带覆盖全部可见工具的离线手册 `/opt/deepsonar/manuals/index.json`（仅作操作资料，不扩权）；`deepsonar-mobile` 默认 `rust-asc` CLI（[RUNTIME_TEST_TOOLCHAINS.md](docs/RUNTIME_TEST_TOOLCHAINS.md)）。
  - 普通重启的登录、历史查询与调度分开就绪（[#1892 启动路径](docs/architecture/06-runtime-view.md#普通重启与维护启动nfr-ops-001)）。升级维护和身份失配时继续关闭业务入口。
  - `deploy.sh` / `deploy.ps1` 成功门须核对入口健康 JSON 的 `ok=true` 与 `ready=true`（#726）；镜像拉取与远端节点对账如实记录 `attempts` / `unsupported`（[runbook](docs/runbooks/runtime-image-pull-partial-failure.md)）。

**受治理断点续做（#1181）**：只写续做审计不能授权执行。Dispatcher 在分配凭据或启动沙箱前拒绝仅有审计的后继。

- [内部 SQL 摘要](docs/architecture/06-runtime-view.md#内部平台状态摘要的断点续做1181)由 Scheduler 注册，只统计当前项目的待处理与运行中 Job。启动对账核对审计断点与原预算，只登记一次后继。
- [内部只读原生摘要](docs/architecture/06-runtime-view.md#内部只读原生会话续做1181)支持 Pi，经 Management 由已认证管理员显式授权一次。创建时冻结项目准入的 CLI、模型、镜像与许可；没有工具或外部目标执行权限。仅在重验原生完整回合、封存字节、清理、撤权、效果与账本后，后继领取事务才消费许可。仍使用原预算与截止时间。
- 不自动重跑普通业务 Job，不从断点推断旧效果可重放。后继再次中断时保留证据并停止。

---

## 9. 读图、事件与证据

- **按需与分层读图（#1580 / #1790 / #1793 / #1796 / #1819）**：`buildGraphSnapshot` 按 `GraphScope`（`hub`/`agent`/`verify`/`report`）生成有字符预算的确定性 YAML（Job 节点不入 YAML；Verify scope 隐藏 maker title/summary/severity；规范化 JSON 键序与确定性排序并暴露 `canvas_revision`）；`hub`/`agent` 同步投影有界 `workspace_snapshots` 与 `coverage_frontier` 只读摘要（`verify`/`report` 零查询短路，`review` 经 `assertWorkspaceSnapshotAllowedForRole` 严格过滤）；全部角色统一经 [`role-prompt-prefix.ts`](apps/scheduler/src/role-prompt-prefix.ts) 将静态协议置顶、动态画布与续接输入置底，普通 `hub_reason` + `user_task` 首轮按隔离边界追加有界项目历史计数与「先查后派」指引（[`hub-project-reuse-baseline.ts`](apps/scheduler/src/hub-project-reuse-baseline.ts)），常规自动/默认人工唤醒（`hub_mode=auto`）Hub 在规范化模型匹配且通过来源安全门禁（无未决外部效果、未取消/强停、未撤权/收窄权限）时自动复用最近成功历史 Hub 并引导 `canvas_revision` 增量读图，支持 Pi 会话 CRLF/`reasoning` 兼容与未加引号凭据脱敏并写入 `runtime_evidence.hub_resume` 及 `deepsonar_hub_resume_total` 指标（[`hub-session-resume.ts`](apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts)）；Hub/Worker 可按需调用有预算、有 scope 的 `graph_query`（含 `kind="delta"` + `since_revision` 增量新息查询，越界返回可修正 `graph_query_cursor_gap`）、`list_workspace_snapshots` 与 `GET /capabilities?view=compact`；画布 `steer` 广播压缩为有界高信号摘要并排除 `review`/`verify`/`system` 接收 maker `finding` 广播；并在 `/dashboard/usage?canvas_id=` 中提供 `task_context_trend` 只读趋势。
- **语义事件 vs 过程流（#388）**：`events` 是唯一可触发控制副作用的账本；原始过程流写本机 evidence NDJSON/manifest，确认点为 `JobEvidenceWriter.appendNormalized` 落盘完成（排序/去重键 `attempt_id:seq`）；`stream-bus` 仅进程内实时投递。跨副本无共享 `BLOB_DIR` 时明确 `visibility=unavailable` / WS `4415`。
- **广播账本与 Session 查看器**：`canvas_broadcasts` 记录 `planned`/`injected`/`failed`/`unknown`；`injected` 仅证明写入 CLI 输入通道，ACK 必须来自显式受治理 operation。Session 查看器按 CLI 方言解析并保留原始归档下载；Session usage 与 Gateway `job_usage_ledger` 为独立口径，互不冒充。
- **人工消息、可行动请求与断点续做（#1011 / #1012 / #1074 / #1180 / #1182 / #1223）**：
  - **按原记录查阅共享资产（#1649）**。消息固定发送时的版本。报告作业通过 `mark_job_done.report_citations` 申报，Scheduler 只为定稿保留的区块生成引用。记录可见与原件可读分别判断。归档后可经原引用查阅，隔离后阻止所有版本交付。任务数据包默认带引用，显式选择才携带原件。跨实例保留来源身份，导入不重投消息、不重跑报告、不激活资产。见[查阅与迁移](docs/SHARED_ASSET_BLOB_STORE.md#按原消息查阅附件1649)和[决策 0032](docs/architecture/adr/0032-shared-asset-version-references.md)。
  - 人工消息进 durable inbox ledger，附件写共享资产后按 UUID 注入 `/workspace/.deepsonar/inbox/`；新 `request_human` 强制要求严格 `guidance` 对象（[可行动人工请求](docs/architecture/09-interface-specs.md#可行动人工请求2026-11-09)），Agent 提问前须先在已授权范围内有界核对资源并复用有效答案（[#1182](docs/HUMAN_CONTINUATION.md#提问前核对已授权资源1182)）。
  - `waiting_human` 与累计执行时钟分离等待、封存与执行：超时仅记 `overdue` 并经可信清理关闭旧 Attempt（`#1011` 由对账 loop 重入校验归属后收口）。
  - 晚回复先持久化，经原检查点、权限、任务暂停、预算与效果准入后恢复业务文件（清单 v2 仅 `0600`/`0700`）与已 ACK 决定，按能力矩阵使用 structured 或绑定受限原生会话续做（断点凭据来源按受管精确集合脱敏保护，[#1223](docs/HUMAN_CONTINUATION.md#断点凭据候选的来源1223)）。
  - 旧暂停队列中的已封存 `waiting_human` 在 schema 79 重建时保全为任务暂停。详见 [HUMAN_CONTINUATION.md](docs/HUMAN_CONTINUATION.md) 与 [人工等待修正链交接](docs/AGENT_REPAIR_LIFECYCLE.md#人工等待修正链交接1012)。

---

## 10. 前端信息架构

Web 设计与评审必须遵守[界面设计规范](docs/UI_DESIGN_SPEC.md)。外观支持跟随系统、浅色与深色。画布动效只表达已有状态和操作，不产生业务事件。

- **一级导航**：态势、项目、Agent、Agent 市场、镜像。治理域拆为 `/settings/credentials`（Provider 账号）与 `/agents?tab=roles`（角色职责/指令/工具）。项目工作区不单设镜像页签，由项目设置跳往平台 `/images?project_id=` 统一管理（#1020）；项目 Provider 默认账号显式选择、不重复建账号编辑器（[#914](docs/architecture/09-interface-specs.md#项目默认-provider-账号选择914)）。
- **任务工作台八个固定一级视图**（选中 `tab` / `panel` 写入 URL，后台刷新不得强制切换）：
  1. **总览**：目标、当前阶段、活跃工作、人工介入、质量与下一步动作；
  2. **群聊**：参考协调者-成员模式，左侧成员栏按 Hub 决策轮次聚合每轮 Hub（`Hub #1`、`Hub #2`…）与该轮经 `parent_job_id` 派生的各 Worker 成员（`@explore-1`、`@audit-2`… 按创建顺序数字编号），进行中轮次默认展开、全部结束的历史轮次默认整轮折叠（点成员切换至 Pi 客户端风格单聊并内联发消息），右侧主时间线汇聚人工消息、跨 Agent 广播、人工求助与关键产出；默认发给 Hub（无活跃 Hub 时可选择新开干净 Hub 或续接指定历史 Hub，群聊默认新开、终态 Hub 单聊默认续接，Pi 优先受限原生续接、DSH/压缩/OM 如实降级摘录续接；普通消息保持 `canvas_busy` 与 `waiting_human` 门禁不变，用户显式勾选「授权并行增派给 Hub」即 `parallel_dispatch: true` 时可豁免 `canvas_busy` 立即并发增派新方向，仍遵守 `waiting_human` 与既有内核门禁，#1629），`@活跃成员` 定向注入，拒绝 `@all` 群发打断；
  3. **研究地图**：提供「执行图 / 暴露面树（Surface Tree）」二级模式切换（URL `?map=surface`，不新增一级页签，嵌入任务视图栏右侧且不挤占画布垂直高度）：执行图展示 Finding cluster、canonical anchor、priority 与语义关系；暴露面树（#1698）为纯只读路径前缀拓扑视图，严格分层展示 `canvas_coverage_items`（规划分母，五态保真且区分画布总数/筛选数/当前页数）与经 `GET /canvases/:id/surface-traffic` 聚合的 `traffic_class=target` 流量观测（仅消费具显式公开依据的模板，普通覆盖条目不充当公开模板来源，尚无此类来源时仅返回粗粒度合计与固定枚举 HTTP 方法，未知方法合并为 `OTHER`，绝不展开未确认路径段、不写入覆盖前沿、不计入覆盖分母、不透出原始 query/Header/Cookie/Token），并在仅具 `tasks:read` 无 `findings:read` 时隐藏 Finding 层且在撤权/403 时立即清空受限状态；
  4. **事实证据**：Fact、Artifact、验证状态、证据边与来源；
  5. **任务发现**：服务端筛选与游标分页（URL 持久化）、中文技术验证状态、disposition 与追踪入口（[#1199](docs/architecture/09-interface-specs.md#任务发现的状态显示与筛选1199)）；
  6. **任务运行**：Job、Attempt、Session、Pi 风格对话过程流（含流式工具输出与内联发消息）、广播与用量；
  7. **流量审计**：任务级受管出站网络流量、多选范围筛选、SQL 下推、滚动懒加载、时间排序、受控正文预览（上限见 [`contract.ts`](apps/scheduler/src/domains/traffic-audit/contract.ts)）与大报文流式下载（`tab=traffic`，#1484 / #1606 / #1768）；
  8. **报告**：Finding Report 与 Task Report 版本、checksum 与正文。项目侧「风险与报告」统一台（`/projects/:id/findings`，`?panel=reports`）复用同一 `ReportDeliverable` 投影（旧 `/projects/:id/reports` 重定向）。
- **[项目列表日期筛选](docs/architecture/09-interface-specs.md#项目列表日期筛选1747)**：项目任务、报告与项目及全局发现共用日期控件，按各自的业务时间筛选，列表和汇总沿用同一日期范围。清除时间筛选保留其他条件。
- **Canvas 与列表约束**：Canvas 为只读高级审计视图，前端在 Web Worker 中运行 elkjs 布局并支持语义聚合簇、三档缩放 LOD、触控板操控与键盘导图导航（超阈值/失败退固定列；服务端 `x/y` 仅 hint，全图服务端布局按 #148 暂缓，见 [12-risks-and-tech-debt.md](docs/architecture/12-risks-and-tech-debt.md#31-全图服务端权威布局148)）。列表用服务端分页与可搜索多选（跨维度 AND、同维度 OR）。

---

## 11. 安全与授权硬门

- **不可信输入假定**：被审计代码、仓库内容、外部事件、物理设备与模型输入均不可信，防 prompt injection、路径越界与凭据外泄。
- **凭据与 Token 分离**：API Token、Job capability token、Model Gateway token、Provider 凭据四类分离；Token 仅存 hash，Job 终态同事务撤销。
- **三层严格校验**：Control API 经 shared Zod schema、宿主 handler、event-ingestion 事务三层校验；未知字段默认拒绝，不 strip 后部分写入；节点 UUID、Finding 绑定、镜像 key、项目 scope、状态与预算均在当前 Job/Canvas 重验。
- **单一受控通道**：不写 Agent 可写控制文件，不从普通 CLI 输出或伪造 MCP tool call 推断语义事件；镜像、sandbox、Gateway、Provider 与事件流均 fail closed；未知外部效果禁止自动重放。
- **沙箱清理与共享资产边界**：自动清理须以本库 Job/Attempt 与 sandbox 绑定证明归属；共享资产 guest 挂载唯一且显式只读（[运行时视图](docs/architecture/06-runtime-view.md#自动清理归属与共享资产只读探针307-评审补齐)）。历史 Docker 卷归属待核实时保留，可用[逐卷只读核对](docs/SHARED_ASSET_BLOB_STORE.md#历史-docker-卷只读归属核对1489)查看本库证据。
- **审计与脱敏**：审计日志 append-only；过程流、Session、产物与错误反馈禁泄长期密钥或完整 Provider 响应。
- **物理设备接入**：走 broker 网络端点（沙箱不直连设备），租约绑定 Attempt 并受 Reaper 回收；rig 端点与入站凭据仅来自平台配置（`DEEPSONAR_DEVICE_BROKER_URL` / `DEEPSONAR_DEVICE_RIGS`），`devices.rig_id` 仅存归属标识。任务工作台与快捷创建均复用设备需求冻结与按角色重授权（[#1211](docs/DEVICE_ACCESS.md#1-现状代码事实)）。详见 [DEVICE_ACCESS.md](docs/DEVICE_ACCESS.md)。

---

## 12. 当前状态与开放演进

| 方向 | 当前状态（as-built） | 开放演进 / 待补边界 |
| --- | --- | --- |
| 共享文件目录与按需供给（FR-ASSET-003 / FR-ASSET-004，#1668 / #1723 / #1727–#1734 / #1736–#1739 / #1790 / #1793 / #1797 / #1806 / #1807 / #1813 / #1814 / #1817 / #2013–#2015） | [共享资产专题](docs/SHARED_ASSET_BLOB_STORE.md#目录分类和更新)与 [ADR 0033](docs/architecture/adr/0033-shared-asset-on-demand-delivery.md) 工程落地：独立 `worker_threads` 强特征识别与单轨自动生效分类（规则修订号与字节采样上限见 [`recognition.ts`](apps/scheduler/src/domains/shared-assets/recognition.ts)，已收敛为 `kinds`/`platforms` 单轨分类、`source: auto/manual` 与 `manual_override_json` 人工覆盖，并退役 `POST /platform/shared-assets/reclassify` 与后台 `classification-backfill`，#2015，schema 120）、业务标签精确筛选 `label=key=value`、有序分页修订 `result_revision`、`DELETE` 版本锁 `X-Expected-Version-Id` 及冻结快照删除保护（#1817）、适用平台 `HarmonyOS`（`harmony`）、按版本使用账本 `shared_asset_usages` 与默认开启（90 天）的可恢复保留归档/恢复入口、Web 列表/目录树双视图、热度默认排序、上传角色与开放领域标签选择、详情单轨分类覆盖与「提升为复用」按钮、创建任务可选 `shared_asset_inputs[]`、全路径冻结候选上限、非消费角色零盲挂与普通 Worker 有界预绑定（上限见 [`job-selection.ts`](apps/scheduler/src/domains/shared-assets/job-selection.ts)，#1817）、`list_shared_assets` 六层软排序（`phase-b.selection-policy/v2`，注入目标上下文偏好且不硬隔离跨领域资产），阶段 C 按需只读交付控制面（`request_shared_asset`、`job_attempt_effects` 预留结算、`report_citations` 已交付核对与 Docker/Kubernetes `published/` 只读子树隔离挂载，#1734 / #1739），以及确定性只读集合不可变 CAS 卷复用原语（#1797）；并引入内容寻址外置冻结目录表 `shared_asset_frozen_catalogs`、精简快照引用、工件生命周期 `canvas_artifact` / `project_reusable`、`artifact_role` / `domain_tags` 与跨实例冻结目录迁移（#2013，schema 117），以及可恢复归档、显式授权的永久删除、审核保留、孤儿 Blob 删除对账和 CAS 卷准备租约与空闲回收（#2014 / #2147，schema 121）。 | 独立人工标注留出集未交付（分类质量与传输节省比例保持 `unknown`）；分类不授予读取权限；生产 `BLOB_STORE=s3`、多节点生产 Kubernetes 集群与真实模型效果未实测。 |
| 共享资产与工作区快照（#871 / #1489 / #1512 / #1796 / #2016） | 单文件 `shared_assets` 与 Canvas 级三类只读工作区快照（schema 88：`source_baseline`、`build_and_index_cache`、`analysis_context`；统一权限判定、撤销阻断新交付、持久化前凭据/路径硬拒、独立复核角色禁读 `analysis_context` 与 maker `build_and_index_cache`、多卷 `:ro` 挂载、三层回收含 CAS blob GC、只读控制面 `list_workspace_snapshots` 与图投影接入（#1796）、任务运行页 Web 管理面板、合成 benchmark manifest，以及项目级 `GET /projects/:id/workspace-snapshots` 分页清单与「项目数据」页复用工件/工作区快照/项目覆盖面三视图工作台（#2016，零 schema 变更，保持 8 个一级页签不变））已落地 | Kubernetes 只读多挂与真实模型/真实仓库召回收益未实测（`unknown`） |
| 形式化漏洞验证（#1493 / #1553 / #1581 / #1809 / #1816 / #1858 / #1863 / #1865 / #1870 / #1979 / #1984） | 常驻 `deepsonar-vulnology serve` 客户端（带排队背压上限，内嵌 Lean `4.37.1` 与 `cas_blob` / `--blob-dir` 接入，#1865 / #1870）、事务外预评估与观察期异步补齐、默认自动组装（`autoRequest`）与分级 fail-open（`not_applicable`/`deduction_only`/`unavailable` 不阻断）、profile 白名单渐进切硬门（`enforceProfiles`）、`emit_fact.verification.vulnology` 单一权威契约与受支持规则/CWE 枚举校验及 `RepairFeedback` 引导（枚举见 [`vulnology.ts`](packages/shared-types/src/vulnology.ts)，#1979 / #1984）、移除不可达 `host_auto_mechanism` 死代码并在 `finding_reports.summary_json` 落盘 `formal_verification`、`platform_verifier` 真证据派生与 `cas://sha256/<64hex>` 权威摘要锚定（#1863）、`POST /findings/:id/vulnology/override` 管理员只读复核备注与审计（`admin` 权限、必填 `subject_revision`、不绕过自动门禁、导出报告脱敏）、`would_block`/`auto_request`/`override` 指标、`Dockerfile.scheduler` 内置构建与 Web/Report 投影（含发现详情常显未执行与关闭状态，#1858）已落地 | 全局默认切硬门（`ENFORCE=true`）待真实任务观察期数据；独立复核内核（如 `nanoda`）、真实 CAS 隔离与真实误报拦截收益保持 `unknown` |
| 托管确定性复现与实证影响门禁（#1818 / #1849 / #1857 / #1860 / #1862 / #2056） | `emit_finding` 对 `security.vulnerability` / `security.misconfig` / `security.secret` 候选的可修正实证证据引用（`evidence_refs`/关联句柄/`deterministic_poc`）与必填已实证影响（`observed_impact`/`impact_flow`/`impact_waiver`，拒绝省略 `impact` 或仅填 `potential_impact`）门禁（[`finding-impact.ts`](apps/scheduler/src/finding-impact.ts)，拒绝响应可附带非阻塞纯计数外部 Skill 指针）、`findings.severity` 优先遵循显式策略定级而 CVSS 仅作参考分与缺省回填（[`finding-protocol.ts`](apps/scheduler/src/finding-protocol.ts) `resolveFindingSeverity`，#1857）、域无关确定性复现契约与四类预言机评估/宿主原语（[`deterministic-poc.ts`](packages/shared-types/src/deterministic-poc.ts)、[`deterministic-poc-verifier.ts`](apps/scheduler/src/deterministic-poc-verifier.ts)）、确定性 PoC 验证器调度器主循环接线与生产执行器启动注册（[`verify-deterministic.ts`](apps/scheduler/src/verify-deterministic.ts)、[`deterministic-verify-executor.ts`](apps/scheduler/src/deterministic-verify-executor.ts) 在 [`index.ts`](apps/scheduler/src/index.ts) `agentMode === "real"` 时注册，移除 [`dispatcher.ts`](apps/scheduler/src/dispatcher.ts) `getManagedDeterministicExecutor()` 短路，非重放/越权/未授权错误返回 `blocked` 不回退 LLM，非法 `task_contract` fail closed，不支持的预言机/命令子能力在 `runner.provision` 前预检回落 `D-11`，#1862 / #2056）、独立验证触发三分法与硬依赖三层状态边界（#1860）、`evaluateConfirmGate` `job_type="platform_verifier"` 独立身份核验与中/低危快车道（高/严重维持 `review+test` 双证）及 Verify Prompt 白名单投影隔离已落地 | 真实仓库/在线沙箱延迟与真实模型的收敛提速/误报拦截收益保持 `unknown` |
| 架构治理（#741） | 编号规格、十二视图、追溯矩阵、[ADR 索引](docs/architecture/adr/README.md)与文档同步 Skill 已接入 CI 门禁 | 语义一致性与可变数字仍须人工逐条复核 |
| Artifact-first（#444） | Phase 1 落地：Artifact 为内部写入真相，Finding 为投影 | 扩展 Claim/Evidence/Evaluation/Projection，清理双源 |
| RepairFeedback（#446/#776） | Control 严格拒绝、完成回执/revision、独立 repair-token 额度与 Web 只读四类投影已落地 | 通用 Completion Gate、完整 Proposal/Receipt/Settlement |
| Capability Pack（#447/#603/#611） | Manifest、Job 级发现、Skill 源候选审批、CLI 模块与快照冻结已落地 | live catalog 漂移门禁、task/session Pack 生命周期、评估晋升与推荐 |
| Pi 会话观测记忆（#815） | 受审 wrapper、独立 workload 凭据、Gateway 归因/额度与脱敏预览已合入主线 | 真实模型质量与成本收益 `unknown` |
| Plan v2（#443/#775/#1589/#1961/#1962） | 用户 objective CAS、Hub 自主默认预算 DAG、独立 `require_operator_attestation` 签收门、多轮推进、留存输出核验（含沙箱 `/workspace/...` 到 Attempt `outputs/` 原子留存、`emit_fact` 校验与 `mark_job_done` 前置 `RepairFeedback`，2026-12-28 核对）与 Reaper 非成功出口已落地 | 模型规划收益 `unknown`；Verify/报告硬门不变，开启人工验签时另受操作员判据门控；在线沙箱端到端实测待补 |
| 项目知识（#752 / #1219 / #1256 / #1308 / #1321 / #1735 / #1790 / #1793 / #1908 / #2010 / #2046） | 显式沉淀（结构化短标签拆分）、中英文分词相关性检索、同项目非受限条目有界目录摘要（跨项目授权与受限版本零 CAS 读取隔离）、`buildKnowledgeSearchNote` 字段契约对齐、`hub_reason` 首轮跨任务复用基线、人类维护、软件版本过滤、按版本反馈、可恢复下架，以及重构后的知识工作台十维升降序排序与团队人工点赞/踩评语（schema 98，与自动淘汰账本隔离）已落地；修复人类修订丢失来源与版本子路由授权不一致（#2046 / #2136）；全局跨项目与单项目 Skill 只读观测（`GET /skill-observability`、`GET /projects/:id/skill-observability`、统一任务口径漏斗、活跃项目四档拉取率分桶与运行态势卡片，#1908）及 `deepsonar_job_skill_observability_meta` 消除 `agent_snapshot_json` 全表 TOAST 解压（#2010，schema 115）已落地；旧批量整理已退役，只保留只读历史 | 真实模型闭环与知识复用收益未实测（`unknown`） |
| Finding Research（#448/#770/#819/#1794/#1795） | 项目级语义聚类（预分词双倒排索引与同步增量单条查重）、来源身份、项目筛选、可重建特征（长周期空闲刷新与计数偏差唤醒，常量见 [`store.ts`](apps/scheduler/src/domains/project-finding-research/store.ts) 与 [`relation-computation.ts`](apps/scheduler/src/domains/project-finding-research/relation-computation.ts)）、批量词法候选（共享候选窗口预分词与 `UNNEST` 批写，见 [`candidate-store.ts`](apps/scheduler/src/domains/project-finding-research/candidate-store.ts)）、未发布强关系读短路、有界过期关系清理（见 [`relation-computation.ts`](apps/scheduler/src/domains/project-finding-research/relation-computation.ts) `pruneInactiveRelationBatch`）与操作员身份/关系账本及关键数据面索引（schema 101）已落地 | 独立人工标注/留出质量门、Host 外部证据证书、CAS 晋升与公开强关系暂缓（`published=false`） |
| Quality / Replay（#445/#580） | 只读指标与 Hub replay 基线已落地；人工标签为质量真值 | Experience、成本感知计划与冻结基线对比 |
| 任务与报告工作台（#449/#561/#1606/#1768/#1909/#1911/#1912/#1936/#1940/#1944/#1955/#1959/#1960/#1962/#1974/#1978/#1980/#1982/#1983/#1988/#1990/#1995/#2003/#2007/#2011/#2018/#2019/#2055/#2057） | 八视图工作台（含群聊与一级流量审计页签）、「风险与报告」统一台、恢复面板与重试前检，OpenUI 交互式报告与零外链离线 HTML 导出（`GET /findings/:id/reports` 已补齐 `openui_uri`/`openui_sha256`，#1960）、人工介入确定性只读 OpenUI 简报与 `openui_form` 引导（#1959）、群聊/单聊 `waiting_human` 结构化表单、Finding 证据链 / 交付简报 / 目标推进三处 OpenUI 交互视图与单层液态玻璃规范（#1909 / #1910 / #1911 / #1912）、报告与任务注意力聚焦与正文折叠（#1940 / #1942）、统一风险展示口径/次级视图与报告三主章节及附录折叠（#2011 阶段 1 / #2020，schema 116）、发现清单默认核心 4 列与工作台信息密度精简（#2003 / #2007 / #2009，2026-12-31 核对）、Dashboard 高危与待人工开放处置口径下沉 `shared-types`（#1995 / #2000）、盲审任务跨画布隔离与人工处置历史恢复（#2055 / #2057 / #2133 / #2137）、GitHub 式只读角色提示词 Diff（#1936 / #1941）、技能观测服务端分节与统计/列表页渐进按需加载（#1944 / #1945 / #1955）、`GET /findings/:id` 只读无锁 `REPEATABLE READ READ ONLY` 快照与 `?view=trace` 轻量投影（#1980）、高频慢查询裁剪/并行与 `LEFT JOIN LATERAL` 合并、全站异步 `setInterval` 收口至 `startSequentialPolling` 与 `startUiClock`（含 AST 守卫 [`polling-policy.test.ts`](apps/web/src/polling-policy.test.ts)，#1982）、态势并发占用与利用率仅统计执行槽位状态（#1988 / #1990）、发现交接摘要消毒标题开头（#1978 / #1983）、等待态细分与未收尾诊断保留终态/缺失证据并展示中文停止原因（#1918 / #1931 / #1962），以及流量审计无大小上限流式采集/两级保留期（全局默认+项目覆盖、到期物理清理，schema 100）/三模块滚动懒加载、PG 写入 NUL 清洗/`http_500` 批次二分与 Reaper 90s 宽限期（2026-12-31 核对，#2018 / #2019 / #2022 / #2023）与高数据量索引优化已落地 | 研究地图增强、统一详情抽屉、服务端 overview 聚合；生产 S3 大载荷、百万级实库压测与真实模型生成 OpenUI 质量未实测（`unknown`） |
| 项目目标驱动与交付摘要（ADR-0034 / #1689 Phase 2 / #1819 / #1967 / #1968 / #1970 / #1971 / #1972 / #1973 / #2004 / #2017 / #2040） | 单项目目标驱动（`project_goal_rounds`/`project_goal_revisions`/`project_autodispatch_decisions`/`project_goal_messages`、`pg_notify('deepsonar_goal_autopilot')`、10 态槽位与解耦于 `maxConcurrentJobs` 的同时在途任务上限 `max_concurrent_tasks`（schema 113，范围常量见 [`database/schema.sql`](database/schema.sql)，#1970 / #1971）、`#1759` 恢复等待隔离、平台阻塞零 LLM 熔断、同错连续熔断自动暂停与人工恢复重置 [`circuit-breaker.ts`](apps/scheduler/src/domains/project-goal-autopilot/circuit-breaker.ts)、目标轮次人工补充回复 `POST /projects/:id/goal-autopilot/messages` 与 `goal_messages` 摘要注入、受治理 `goal_dispatcher` 与 `propose_next_tasks`/`supersede_blocked_task`（开放配置危害披露、授权内自愈替换及阻塞画布替换限制与同事务审计，#1972 / #1973 / #2040 / #2139）/受控 `compose` 串链闭环与跨画布单条详情查询（#2017 / #2026）/`enter_idle_sleep` 行锁修订复核与 `goal_achieved` `achievement_basis` 确定性校验及发现摘要多维口径（#2004 / #2006）、前端单表面「项目目标条」内联回复/重评与无画布 `JobDetailPanel` 目标回复框）、`GET /dashboard/summary-audit` 人类可读只读状态摘要审计视图（#1967 / #1968，三档权限裁剪与 Web `?view=summary-audit`）及 Phase 2 只读交付基线核对摘要已落地；旧 `#1689` 手工触发规则已整套退役 | 真实模型目标驱动与 `supersede_blocked_task` 自愈闭环质量收益 `unknown`；独立 RBAC 跨项目撤权待后续独立评估 |
| 平台升级、运行时治理与运维（#740/#1124/#1693/#1899/#1905/#1906/#1943/#1952/#1953/#1958/#1975/#1976/#1977/#1981/#1985/#1986/#1987/#1989/#1994/#1996/#1997/#2005/#2029/#2030/#2032/#2037/#2047/#2048/#2050/#2058） | 全局暂停、不可变 digest 契约、维护模式候选库重建、历史库回收、离线预检单一真相源、维护升级 6 项安全不变量前置断言与 PG16 集成门禁（#1977 / #1981）、五个升级/排空门禁 `gatewayUsageAwaitingVerification` 统一豁免、目标库权威 SQL 排空轮询与超时拒迟到结果、`deepsonar-chrome-asan` 专用运行时（schema 109）、画布触发器锁降级与关键事务有界重试（schema 110）、画布锁降级为 `FOR NO KEY UPDATE` 消除 `40P01` 死锁（#2029）、`event_dedup` 主键 `(job_id, event_id)` 按 Job 隔离（#2030 / #2135，schema 118）、Reaper 孤儿收紧与 `jobs_guard_terminal_status` 终态保护触发器（schema 111）、镜像工具切面观测/Agent 需求认同/人工审议（schema 112）、`job_attempt_effects` 状态语义与共享 SQL 契约收敛（#1975 / #1985）、`/gateway/_settlement/:id` 校验同任务未结清外部效果（#1987 / #1989）、`audit_logs` 写入收口至 `insertAuditLog` 与默认 `origin` 模式对象 JSONB 触发器（schema 114，2026-12-29 核对，#1976 / #1986）、OpenSandbox 成组升级至 `release-1.3.2` 与 `amd64`/`arm64` 双架构验收（#1693 / #2005 / #2021）、Podman 4.9.4 容器状态兼容与部署脚本拒绝超时备份/修正 buildx 与 Podman 目标识别（#1994 / #1998 / #2047 / #2048 / #2129）、Chrome egress 校验转 `422 ControlInputError`（#1996 / #1999）、`/gateway/_allowance` 观测与超时重试（#1997 / #2001）、上传熔断半开探测与超时会话回收（#2032 / #2138）、未决沙箱创建记录保留（#2050 / #2131）、终端审计操作者恢复与建连中断回收（#2037 / #2132）、统一网关迁移清理旧 CLI 绑定（#2058 / #2134）及受管 SSH 已落地 | P3 Web 发起升级未实现；正式发布签名以对应 Release 证据为准；`deepsonar-chrome-asan` 真实任务运行与镜像工具生产数据待实测 |
| 真实设备接入（#494/#505/#1211/#2034） | device broker 租约、多 rig 准入与统一设备准入（清空后拒发租约并跳过忙碌设备，#2034 / #2141）、任务创建冻结与补证继承已落地 | 真机 rig 验收、Phase 2 hdc/串口/电源、跨 rig 调度 |
| CI 治理与成本（#836/#972/#992/#1794/#1801–#1804/#1991/#2025/#2027） | Draft/Ready 分层、五片 gate、Reverse 子套件分流、构建输入冻结、只读成本观测、真实 CI 脚本调用核验（ratchet 豁免清单已清零，以 [`ci-test-hook.manifest.json`](apps/scheduler/src/ci-test-hook.manifest.json) 为准，#1801）、`.py` 行数 ratchet 治理、`CanvasLockedTx` 编译期锁令牌、核心状态写入盘点、状态机随机交错测试、双层全仓 SQL 门禁（静态 Schema 校验 [`sql-schema-gate.ts`](apps/scheduler/src/sql-schema-gate.ts) + 真 PG `PREPARE` 扫雷 [`sql-prepare-audit.integration.test.ts`](apps/scheduler/src/sql-prepare-audit.integration.test.ts)，#1803）、高风险 SQL 路径真 PG 覆盖与强类型工具收敛（[`db-types.ts`](apps/scheduler/src/db-types.ts)、[`json-record.ts`](apps/scheduler/src/json-record.ts)，#1802）、生产空 `catch` AST 守卫（[`silent-catch-gate.test.ts`](apps/scheduler/src/silent-catch-gate.test.ts)）、前端零 `.json() as` 响应校验守卫（[`api-response-guard.ts`](apps/web/src/api-response-guard.ts)，#1804）、`job_attempt_effects` 状态 SQL 守卫（[`effect-status-sql-gate.test.ts`](apps/scheduler/src/effect-status-sql-gate.test.ts)，#1985）、非测试代码 `setInterval` AST 守卫（[`polling-policy.test.ts`](apps/web/src/polling-policy.test.ts)，#1982）、UI 解释文案静态门禁扩充与按 `merge-base` 计算增量检查起点（#2025 / #2027）与 `typescript-best-practices` 仓库开发 Skill 精确 `docs-only` 加白（#1991）已落地 | PR→main 同 tree 结论复用未实现，详见 [CI 验收记录](docs/CI_COST_ACCEPTANCE_992.md) |

> 未来实现须先更新本表与专题文档，明确区分 as-built、进行中与提案；不得凭旧 Issue、历史 `*_PLAN.md` 或角色名称推断现状。

---

## 13. 实现硬约束

1. **先读本文、[架构归属表](docs/architecture/README.md)与相关专题，再读代码**；文档漂移回写文档，实现违约登记缺陷。功能与边界变更必须执行 [文档同步 Skill](.agents/skills/architecture-doc-sync/SKILL.md)。
2. **骨架进定列、内容进 JSONB**：状态机、幂等键、外键与权限骨架用定列，开放内容用 JSONB。改表只能修改 [`database/schema.sql`](database/schema.sql)、bump `SCHEMA_VERSION`、执行重建并验证，禁止增量 ALTER 链。
3. **共享 Zod 契约单源**：前后端与事件 payload 共用 `packages/shared-types`；新增 operation 必须配齐合法/非法夹具、宿主重验、事务回滚与冒烟测试。
4. **新增 CLI 五件套同步**：runtime adapter、Session archive adapter、Web Session viewer、测试与原始归档下载缺一不可。
5. **能力优先做 Capability Pack**：不新增固定角色分支，不建第二执行通道，必须复用既有 Job/Attempt/effect、Control API、沙箱与审计。
6. **统一失败反馈与不可重放底线**：可修正失败返回 `RepairFeedback`，`accepted` 具 durable receipt 语义，未知外部效果严禁自动猜测重放。
7. **模型零直权**：模型不可提交坐标、镜像 digest、凭据、终态或未授权项目引用；所有外部与模型输入按不可信处理。
8. **行为测试覆盖边界**：禁止以 `typecheck` 替代行为验证；按影响面补齐 `ci:unit:*`、`ci:integration:*`、`ci:smoke:*`、`ci:images` 与前端契约测试。
9. **发版前文档保鲜硬门**：改 `CHANGELOG.md` / 打 `v*` tag / 建 Release 前，必须通过 [`AGENTS.md`](AGENTS.md#发布前的文档保鲜发版硬门) 的全套文档保鲜清单（含可变数字核对基线）；未通过不得发版。展开见 [工程规范](docs/architecture/11-engineering-specs.md) 与 [发布流程](docs/RELEASE_RUNTIME_IMAGES.md)。

---

## 14. 仓库地图与事实入口

| 路径 | 职责 |
| --- | --- |
| `apps/scheduler` | Fastify API、Dispatcher、Hub、Job 生命周期、Verify、Research、Report、Model Gateway |
| `apps/web` | React 管理控制台、任务工作台、Canvas、Finding、Job 与 Session viewer |
| `apps/image-admission` | 第三方 OCI 镜像扫描与准入 |
| `packages/shared-types` | 共享 Zod 契约、Capability Pack、Plan v2、RepairFeedback、Runtime Profile |
| `packages/runtime-sandbox` | Noop/OpenSandbox 执行器、CLI adapter、Session 归档 |
| `database/schema.sql` | 唯一数据库 schema 基线（当前集成编号以 [`schema-version.ts`](apps/scheduler/src/schema-version.ts) 为准，不代表发布版本） |
| `deploy` / `agent-harness` | 生产部署、维护升级、镜像打包、冒烟与运行时契约验证 |

**延伸阅读**：

- [`docs/architecture/README.md`](docs/architecture/README.md)：系统规格、信任边界、十二架构视图、追溯矩阵与 ADR 索引；
- [`docs/README.md`](docs/README.md)：全部专题文档与 as-built 状态索引；
- [`docs/AI_NATIVE_TRUSTED_KERNEL.md`](docs/AI_NATIVE_TRUSTED_KERNEL.md)：长期可信内核协议、Crash Matrix 与演进路线；
- [`apps/scheduler/src/openapi.ts`](apps/scheduler/src/openapi.ts)（运行时 `/api/openapi.json`）：当前 HTTP API 契约；
- [`AGENTS.md`](AGENTS.md)：编码 Agent 协作、CI 与验证纪律。

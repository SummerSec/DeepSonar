# 意图 · 契约 · 前沿：DeepSonar 通用审计内核提案

> 状态：**待架构评审**（提案稿，不含实现；现行行为以 [docs/README.md](README.md) 与 [架构归属表](architecture/README.md) 为准）。
> 同步日期：2026-12-24
>
> **核对基线**：`main` `f64b71d`（2026-12-24），数据库结构版本见 [`schema-version.ts`](../apps/scheduler/src/schema-version.ts)（`SCHEMA_VERSION = 101`）。
> 文中的现状数字来自一次 0.9.0 单机实例（同结构版本）在 2026-12-24 的只读观测，仅用于说明问题量级，不是生产 SLA 或基准承诺。
>
> 本提案与[三大 100× 性能与可靠性优化提案](PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md)、[共享资产分类与按需获取提案](SHARED_ASSET_CLASSIFICATION_PROPOSAL.md) 互补：那两份分别解决「执行效率/稳定性」与「资产分类」，本稿解决**任务目标如何从人的宽泛意图变成可判定、可验收、可复用的工作单元与证据闭环**。三条约束贯穿全文：**做减法**（不为推理质量/交互可靠性/可控性服务的中间层不加）、**Context 治理优先**（有界投影、稳定前缀）、**评测集与 bad-case 闭环**（先用一组能打低分的样本集验证改进，再谈恢复覆盖率）。

**一句话**：DeepSonar 已经是通用安全平台，内核不应写死 Web 域名资产、代码符号、APK 或固件里任何一种；内核只保留**域无关的 `Intent → Contract → Entity/Scope → Frontier Cell → Evidence/Verifier → Gate → Verdict`**，白盒 / 黑盒 / 灰盒 / 移动 / IoT / 云 / fuzz 全部收敛为可插拔的 **Domain Pack**。人类给一句话意图，平台负责把它编译成带默认值的契约，人类只做确认、拍板与点提交。

---

## 1. 现状观测与问题

一次 0.9.0 单机实例（2026-12-24 只读观测）暴露的典型症状：

| 症状 | 观测事实 | 直接后果 |
| --- | --- | --- |
| 任务没有结构化契约 | 34 个画布中带 `task_contract` 的为 **0**；报告普遍 `task_contract_unavailable`、`goal_assessment=not_assessed` | 目标、范围、成功标准只存在于 prompt 文本 |
| 产出与目标错位 | 一次观测 181 条 Finding 中约 **98%** 为「上游已公开修复、基线未回合」型（n-day）；20 条 high 中仅 2 条可本地动态复现、**0 条可提交** | 大模型工作量换不到可提交成果 |
| 验证只看静态 | 平台 verify 轮次以源码静态事实复核为主，没有统一的「L3 动态证据」门槛 | confirmed 不含运行时证据，真假混在一起 |
| 没有覆盖前沿 | 无「哪些实体/风险类已测、哪些未测」的结构化台账；覆盖范围写在 prompt 的轮次摘要里 | 重复扫描、重复 Finding，无法判定何时完成 |
| 规则靠 prompt 自觉 | 「优先某方法」「成功标准=累计 N 条 confirmed」都写在任务说明里 | 目标一宽泛，Agent 就退化成最省力的凑数策略 |
| 状态机与数据面可靠性 | 同类死锁/列名错误/沙箱失败在 0.8.13→0.9.0 之间反复出现（详见[性能与可靠性提案](PERFORMANCE_AND_RELIABILITY_100X_PROPOSAL.md)） | 人工介入（取消、结清、补跑）消耗注意力 |
| 复用产物缺治理 | 共享资产没有使用记录、保留期与统一分类；项目知识 usage 的反馈长期为 0（0.9.0 起读取返回开始带提示） | 「有没有用、该不该留」无法判断 |
| 成本与产出失衡 | 一周 47,012 次模型请求、约 70 亿 tokens、731 个 Job，对应 0 条可提交 Finding | 无法以「每条可提交漏洞成本」衡量平台收益 |
| 前端口径漂移 | `/dashboard/ops` 的 `verify_status` 桶已包含 `refuted` / `inconclusive`，前端仪表盘标签映射未同步；severity 的后端键与前端映射也不一致 | 数据在、但「分类」缺失 |

| Context 无治理 | 轮次上下文靠拼接历史摘要；没有"常驻 / 当轮 / 按需"分层与字节上限；动态内容写入提示文本 | 重复尝试、忘记已排除项、长任务退化；修改前缀会击穿 prompt/KV 缓存 |
| 没有评测集与 bad-case 闭环 | 没有可复现的评测样本集与固定判据；没有"跑评测→取 bad case→归因→修复→复验"闭环 | 改了什么、变好还是变坏，无法客观判断 |
**结论**：问题不在模型，也不在某个领域模型（域名资产 / 代码符号）选得不对，而是**缺少域无关的三件基础设施**：可判定的工作单元、可验证的证据契约、机器执行的闸门。

---

## 2. 目标与非目标

**目标**

1. 人类只给宽泛意图（一句话目标，可粘规则原文）；平台编译为可确认、可修订的 **Task Contract**，并在派发与验收时**强制**生效。
2. 域无关内核：`Target/Baseline → Entity Graph → Scope/Policy → Frontier Cell → Evidence/Verifier → Gate → Verdict`，内核 schema 不出现任何领域名词。
3. 领域差异收敛进 **Domain Pack**（manifest + entity 枚举器 + cell 生成器 + 证据验证器 + 规则映射 + 提交规范）。
4. 机器闸门保证：**已公开修复/基线已解的候选不进 confirmed；只有静态证据不进 confirmed；重复根因不进 Finding；不满足可提交性不进 submit-ready**。
5. **人类注意力优先**：人类只承担「确认契约（一键）」「高风险/扩范围的单选题」「点提交」三类动作；其余自动执行并留痕。
6. 复用既有能力：`TaskContract`、`TaskOutcomeSpec`（含 `bounty_submission` 规则快照）、Job/Attempt/事件流、`artifacts`/`artifact_evidence`、`findings`、`finding_verification_rounds`、`human_requests`、`canvas_nodes/edges`、`shared_assets`、`project_knowledge_*`、`skills`、Control API/MCP、模型网关、OpenSandbox、自动补位（goal autopilot）。

**非目标**

- 不推倒重写 Runner / Sandbox / Gateway / 现有任务生命周期；本期只做**增量表与接口**，不改既有列语义。
- 不在内核里硬编码任何领域模型（域名资产、代码符号、APK 组件、固件寄存器都不进内核）。
- 不内置外部扫描器/爬虫；外部工具结果通过 pack 的 ingest 进入实体图。
- 不自动提交漏洞：提交按钮永远由人点。

---

## 3. 设计约束：做减法 + Context 治理优先

先立两条约束，避免这套内核自己变成新的负资产。

### 3.1 做减法：每个新增机制必须过三问

1. 是否直接提高推理质量（信息更准、上下文更干净、少走弯路）？
2. 是否提高目标交互的可靠性（环境稳定、工具齐备、证据可取）？
3. 是否提高安全可控性（范围、动作、预算、可切断）？

三问全否的机制（额外角色、复杂图谱协议、只为展示的状态层）**不加**。内核只保留最小角色集：`planner/coordinator → worker → verifier/reviewer`（可选 `reporter`），其余交由机器闸门与 Domain Pack 接口解决。**「不新增什么」和「新增什么」一样重要**，本提案的默认立场是：能用一个 Gate 解决的，不加一个角色；能用一个字段解决的，不加一张表。

### 3.2 Context 治理是一级能力

长程任务最常见的退化不是「不会做」，而是 Context 失衡：重复尝试、忘记已排除的结论、死磕死胡同、上下文爆炸、改写前缀导致 prompt/KV 缓存全部失效。因此：

- Context 固定分三层，任何注入必须有界：
  1. **常驻层（stable prefix）**：契约摘要（objective / scope / acceptance / 禁止项）+ 角色说明；**字节稳定**，运行中不改写（保护 prompt/KV cache）。
  2. **当轮层（per-step / per-cell 投影）**：当前工作单元 + 前沿摘要有界快照；硬字节上限，超限只给引用 / cursor，不给全文。
  3. **按需层（on-demand）**：历史 Fact / 证据 / 日志按 ID 分页读取；永不「整图灌入」。
- 动态状态只出现在 user/context 消息里，**不修改 system prompt**。
- 反重复与反死磕要结构化：`dead_end`（含已测范围与观测）、`supersedes`（新事实纠正旧事实）、`waived`（附理由）都是内核对象，不靠 Agent 记忆。
- 每条发现/实体必须有不依赖展示名的**稳定身份**（dedupe key / 标识），才能做去重、覆盖与回归。

---

## 4. 通用内核对象模型

### 4.1 对象表（域无关）

| 对象 | 定义 | 关键内容 |
| --- | --- | --- |
| **Intent** | 人类原话（不可变） | 原文、来源、时间 |
| **Contract Revision** | 可执行契约（版本化） | objective、targets、baseline、scope/exclusions、acceptance、evidence 要求、stop_conditions、budget、allowed/required/forbidden actions、outcome（含 bounty 规则快照）、pack 绑定、assumptions |
| **Target / Baseline** | 被测对象与不可变基线 | 由 pack 定义（仓库 commit、URL、APK sha、固件版本、云资源快照…） |
| **Entity / Relation** | 通用实体图 | `pack_id, entity_type, natural_key, attrs_json`；由 pack 声明类型与去重键；程序维护父子关系与去重 |
| **Scope / Policy** | 声明范围与边界 | 引用 Entity 或范围表达式；include/exclude；审批记录；不是「仅供统计的分母」而是**执行门禁的输入** |
| **Frontier Cell** | 最小可判定工作单元 | `(entity surface, risk_class, baseline)` + 状态机 `untested / running / needs_dynamic / reproduced / verified_clean / refuted / waived` + 带类型的 `evidence_refs`（存在性校验）+ `retire/supersede` |
| **Hypothesis / Finding** | 待验假设与结论 | 锚定 entity；severity、impact、dedupe_cluster、各 gate 结果 |
| **Evidence** | 不可变证据 | `kind`、`strength`（L1–L4）、`verifier`、`reproduce_cmd`、`controls`、`output_sha256`、`artifact_ref` |
| **Gate Decision** | 机器判定 | `contract_conformance / novelty / baseline_still_affected / severity_policy / evidence_strength / dedupe / submission_readiness`，附结果与理由 |
| **Usage / Feedback** | 产物治理 | 知识/技能/共享资产的使用记录、反馈、分类与保留期 |

### 4.2 证据强度（跨域统一档位，内容由 pack 定义）

| 档 | 含义 | 允许状态 |
| --- | --- | --- |
| L1 | 静态事实：file:line + baseline sha、配置片段、HTTP 头部等 | candidate |
| L2 | 隔离模型/单元复现（harness + 对照） | candidate（不可 confirmed） |
| **L3** | **真实现场可复现**：符号化 ASAN/MTE 栈、真实请求重放 + 对照、设备实测日志、固件/协议实测 | confirmed / submit-ready 最低线 |
| L4 | 影响闭环：默认配置、攻击者可达、越界/泄露/崩溃现场、修复建议 | submit-ready 要求 |

平台只认「能被 verifier 独立通过」的证据为 confirmed；**具体怎么验（栈 / 重放 / 设备实测 / 观测）由 pack 定义**，内核不感知。

每条 Verdict 同时带 **`assurance`**（`platform_verified` / `locally_verified` / `recorded` / `none`）：只有 `platform_verified`（平台侧独立回执或 verifier 通过）可作硬结论，`recorded`（Agent 自述）只作线索，不得进 confirmed / submit-ready。

### 4.3 Domain Pack 接口（manifest 草案）

```json
{
  "id": "web-bounty",
  "version": "1.0",
  "entity_types": ["root_domain", "subdomain", "service", "endpoint"],
  "entity_keys": {"endpoint": ["url", "method"]},
  "scope_kinds": ["root_domain", "subdomain", "ip", "cidr", "exact_host"],
  "risk_classes": ["idor_bola", "authn_bypass", "ssrf", "injection", "rce", "business_logic"],
  "cell_generator": "entity x risk_class x baseline",
  "severity_mapping": "pack-defined mapping to {low, medium, high, critical}",
  "evidence_verifiers": ["http_replay", "auth_control_diff"],
  "scope_matcher": "domain_cidr",
  "ingest_tools": ["bbot_ingest", "scopesentry_sync", "nuclei"],
  "submission_guide": "hackerone | bugcrowd | vrp | hbp"
}
```

内核只读 manifest 并调用标准接口；首批参考 pack：`web-bounty`（黑盒 Web/Bug Bounty 场景）与 `source-audit`（源码白盒审计，实体=文件/符号，证据验证器含符号化栈与最小复现）。

---

## 5. 关键流程

### 5.1 建任务：Intent → Contract 编译 → 3 行确认卡

1. 人类输入：一句话目标 +（可选）粘贴规则原文 / 上传规则文件。
2. `Contract Compiler`（LLM + 规则解析 + 模板默认值）输出 **Contract draft v1**：
   - 从原文抽取 scope / exclusions / severity policy / 提交规则；
   - 未声明的用**保守默认**补齐：只读自动、写操作需批、预算上限、默认验收（例如「至少 1 条通过全部 gate 的目标级 Finding」）；
   - 复用现有 `TaskContract` 1.0 结构（[`task-contract.ts`](../packages/shared-types/src/task-contract.ts)）与 `TaskOutcomeSpec` 的 `bounty_submission` 规则快照（[`task-outcome.ts`](../packages/shared-types/src/task-outcome.ts)）。
3. 页面只显示 **3–5 行摘要卡**（不是表单）：目标 / 范围 / 非目标 / 自动与需批边界 / 预算 / 完成条件 → `[开始] [改范围/预算] [取消]`。
4. 人确认后 `contract_revision = 1 (confirmed)`；未确认不进入派发（或显式标记 `uncontracted`，且禁止扩 scope、自动写操作与自动提交）。
5. **契约修订**：人随时改口 → 生成 `revision + 1`，**增量重排 frontier**，已完成 cell 与已有证据不重算。

### 5.2 Contract → Frontier → 派工

- Pack 从 Contract 枚举/接入 `Entity`，按 `entity × risk_class × baseline` 生成 Frontier Cell（risk 类受 outcome / severity policy 过滤）。
- Frontier Scheduler 按「风险 × 收益 × 预算」认领 cell，生成 job；job payload 带 `cell_id + contract_digest`。
- Worker 产出的事实/证据必须锚定到 entity；cell 状态随证据流转。
- 完成判定：`acceptance` 满足，或 frontier 无阻塞 `untested`，或预算耗尽 / `stop_conditions` 命中 → 结项报告逐条对 contract 评估（复用既有 goal review / `GoalCandidateClaim` 机制）。
- **覆盖门禁**：coverage 类目标不得在存在阻塞 `untested` 时宣布完成；`waived` 必须写明理由。

### 5.3 人类注意力优先：只在这些时刻打扰

| 触发 | 呈现（选择题 + 默认 + 影响） | 无回复时 |
| --- | --- | --- |
| 扩大 scope / 触及非目标 | 忽略 / 加入 scope / 只读观察 | 忽略 |
| 写操作 / 不可逆动作 / 动生产 | 沙箱内验证 / 只读证明 / 停 | 停 |
| 需要人类资产（登录态、MFA、验证码、设备） | 共享浏览器接管 / 提供凭据 / 跳过 | 跳过相关 cell |
| 预算 / 时间到达阈值 | 继续 / 只跑高优 cell / 收口 | 收口 |
| 契约编译歧义高（低置信） | 1–3 道选择题 | 不启动，等待确认 |

可逆、在 scope 内、只读的决策由平台自动执行，并写入 **Assumption Log**（可回看、可纠正）。

### 5.4 闸门（机器判定，写进 Finding 而非 prompt）

| Gate | 判定 |
| --- | --- |
| `contract_conformance` | 动作/目标是否在 contract 授权内（复用 [`validateTaskContractDispatch`](../packages/shared-types/src/task-contract.ts)） |
| `novelty` | 该问题是否在本 baseline 上仍成立、是否已被公开修复/公开披露（包内验证器给出证据 sha） |
| `baseline_still_affected` | 受影响的发布基线是否仍存在该缺陷（pack 定义检查方式） |
| `severity_policy` | 按 contract 的 outcome/规则快照或 pack 映射出的级别是否达到验收要求 |
| `evidence_strength` | 证据是否达到 contract 要求的最低档（例如提交型要求 L3+） |
| `dedupe` | 以根因身份归簇（`dedupe_cluster`）；重复不进 Finding |
| `submission_readiness` | 上述全通过 + 目标平台的格式/预检要求（如报告模板、复核附件） |

---

### 5.5 有界 Context 注入协议（含可选旁路观察者）

- **注入预算**：每个 Step 的投影有明确字节上限（由 pack / contract 配置）；超限部分只给 `ref` / `cursor`，由 Agent 按需查询。
- **不变量**：同一步骤的投影内容与顺序确定（前缀稳定、缓存友好）；未交付内容必须显式标记 `truncated` / `not_delivered` 并给出读取方式。
- **可选旁路观察者（Observer）**：只读**原始证据 / 日志**（不读某个 worker 的摘要），按**增量游标 / 水位线**（如事件字节位置 + 流量字节位置）只读窗口内的新证据，定时产出**有界** DAG / 攻击面摘要（已验证事实、未探索边界、矛盾证据、建议方向），作为下一轮投影的一部分注入。它不参与执行、不修改契约，频率与字节上限由 contract 约束；**非必需组件**，可在长程/多 worker 场景按需开启。
- **台账 schema 硬约束**：前沿/观察台账的状态集合固定；节点与边有硬上限（超限必须 `retire`/`supersede` 旧条目）；宣称「已试」的条目必须带 attempt 记录与**类型化证据引用**（如 `turn:N` / `receipt:<sha256>` / `input:task`），且引用必须真实存在；台账由确定性编译生成，**禁止模型自造因果边**。
- **脱敏**：进入摘要/注入前对凭证、令牌、flag 等做统一脱敏；平台回执（`receipt`）由 host 记录并拥有，Agent 不能伪造。
- **Steer 可执行**：观察者摘要在必要时产出确定性 steer（`now` / `later` / `forbid` 列表）交平台门禁执行（例如阻断某类命令直到前沿收敛），而非只把摘要给模型看；steer 只是策略输入，实际拦截由平台工具网关执行。
- **为什么不强制黑板**：主 Agent 的注意力应集中在审计/解题上，不应分心维护共享图谱；共享状态由平台根据证据自动落库，再由投影层注入下一轮。

### 5.6 运行环境与工具面（环境问题不得消耗 Agent Context）

- 基础镜像从干净的最小发行版起步，**同类工具只保留 1–2 个 CLI 化实现**（避免功能重复/已淘汰工具导致模型选择困难与镜像膨胀）。
- 预检由平台负责：readiness、工具可用性、网络/代理、沙箱入口在派发前自检；**工具与环境故障不应让 Agent 在 Context 里反复修环境**。
- 并发隔离由平台负责：多 worker 的端口、代理配置、会话与凭据按任务隔离，不靠 prompt 约束。
- 运行底座为「可复现」服务：每步产出可复核命令、产物 sha 与明确的失败分类。
- 会话续跑：检测会话失效（解析失败/进程中断/会话不存在）并重建；跨段交接物（handoff、前序摘要）有硬字节上限，超限丢弃低价值细节而不是无限增长。
- 防无效循环：连续「短回合 / 无产出」达到阈值触发退避（或暂停待人工/预算），避免 Agent 在死胡同里持续烧 token。

---

### 5.7 证据写法：已证影响与潜在影响分开

Finding 的影响字段拆成 `observed_impact`（只写本轮工具直接验证的请求/响应/状态变化与作用边界）与 `potential_impact`（尚未验证的利用链/其他身份或其他资产的影响，写明前提与未验证部分）；`severity_rationale` 只依据已验证的影响与前提定级，不把可能性写成已发生结果。

---

## 6. 评测集与 bad-case 闭环

没有评测集，前面的契约、前沿、门禁都只是纸面推演。

- **评测集不是验收终点，而是优化工具**：维护一组「能把当前 Agent 打到低分（例如 < 70%）」的样本集（按域分：源码审计 / Web / 移动 / IoT…），用来持续产出 bad case；一旦失去区分度（多数样本都过），就新建一套更难的集。
- **样本形态**：固定 baseline + 固定范围 + 机器可判定的成功判据（能否复现、是否达到 L3 证据、是否通过 novelty / severity / dedupe 门）；允许「没有漏洞也是正确结论」的负样本。
- **bad-case 闭环**：跑评测 → 取 bad case → 归因（契约编译错 / scope 错 / Context 失衡 / 证据门错 / 工具环境错 / 重复死磕）→ 修 pack / 门禁 / 提示 / 工具 → 复跑回归；每个 bad case 必须挂到契约、Gate 或 pack 的具体条目。
- **入库与版本化**：评测样本与评测脚本随仓库管理（不依赖线上私有数据），每次改动内核 / 门禁 / pack 先跑离线评测并按结果回归。

---

## 7. 与现有实现映射

### 7.1 可直接复用

- `TaskContract` 1.0 结构、`normalizeTaskContract`、`taskContractWarnings`、`validateTaskContractDispatch`（[`task-contract.ts`](../packages/shared-types/src/task-contract.ts)）。
- `TaskOutcomeSpec`（`bounty_submission` + `TaskOutcomeRuleSnapshot`）、`GoalCandidateClaim`（[`task-outcome.ts`](../packages/shared-types/src/task-outcome.ts)）。
- Job/Attempt/事件流、`artifacts` / `artifact_evidence`、`findings`、`finding_verification_rounds`、`human_requests`、`canvas_nodes` / `edges`。
- `shared_assets`、`project_knowledge_*`、`skills`、Control API/MCP、模型网关、OpenSandbox、goal autopilot。
- 既有去重/身份映射表（`project_finding_identity_*` 等），只需把 `emit_finding` 接上硬门。

### 7.2 新增表（additive，不改旧列语义）

```sql
task_contract_revisions(
  id uuid primary key, project_id uuid, canvas_id uuid, revision int,
  contract_json jsonb, contract_sha256 text, source text,
  status text check (status in ('draft','confirmed','superseded')),
  confirmed_by text, confirmed_at timestamptz, created_at timestamptz,
  unique (canvas_id, revision));

task_assumptions(id uuid primary key, canvas_id uuid, contract_revision int,
  key text, value jsonb, created_by_job uuid, created_at timestamptz);

entities(id bigserial primary key, project_id uuid, pack_id text, entity_type text,
  natural_key text, attrs_json jsonb, first_seen timestamptz, last_seen timestamptz,
  unique (project_id, pack_id, entity_type, natural_key));
entity_edges(project_id uuid, from_entity bigint, to_entity bigint, relation text,
  attrs_json jsonb, evidence_ref text);
task_entities(canvas_id uuid, entity_id bigint, in_scope boolean, source text,
  reason text, approved_by text, approved_at timestamptz,
  unique (canvas_id, entity_id));

frontier_cells(id bigserial primary key, canvas_id uuid, pack_id text, entity_id bigint,
  risk_class text, baseline text,
  status text check (status in ('untested','running','needs_dynamic','reproduced','verified_clean','refuted','waived')),
  attempts int default 0, last_job_id uuid, reason text, updated_at timestamptz,
  unique (canvas_id, entity_id, risk_class, baseline));

evidence_verifications(id uuid primary key, project_id uuid, canvas_id uuid, finding_id uuid,
  artifact_id uuid, kind text, strength text check (strength in ('L1','L2','L3','L4')),
  verifier text, reproduce_cmd text, controls_json jsonb, output_sha256 text,
  result text, created_at timestamptz);
finding_gates(finding_id uuid, gate text, result text, reasons_json jsonb, decided_at timestamptz,
  unique (finding_id, gate));

shared_asset_usages(id bigserial primary key, version_id uuid, job_id uuid, attempt_id uuid,
  kind text, created_at timestamptz);
shared_asset_retention_policies(project_id uuid primary key, retention_days int, action text);
```

### 7.3 改造点（按优先级）

1. **任务创建**：支持 `intent_text` / `rules_text` → 编译 draft → 确认接口；未确认不派发（可用开关兼容存量 `uncontracted`）。
2. **dispatcher**：接线 `validateTaskContractDispatch` 为硬前置；新增按 `frontier_cells` 认领 cell 的派工模式（与现有 hub/worker 并存、可开关）。
3. **`emit_finding`**：接 dedupe 硬门；计算并写入 `finding_gates`；`submit_ready` 由 gate 派生，不再手填。
4. **verify 流水线**：在既有 review/test 之上记录 `evidence_verifications`；confirmed 要求达到 contract 规定的最低证据档。
5. **报告与结项**：按 contract `acceptance` 逐条评估，不再自评。
6. **产物治理**：共享资产/知识补 usage、feedback、分类、保留期（先归档再清 blob）。
7. **小修**：`hub-session-resume` 查询 `jobs.summary` 不存在列（应取 `canvas_nodes.body_json->>'summary'`）；仪表盘标签补 `refuted`/`inconclusive` 与 `unset`；状态机与 Effect 记账收敛（列入后续阶段）。
8. **Context 投影**：在派发/续跑处统一生成三层上下文（常驻契约摘要 / 当轮 cell 投影 / 按需查询游标），投影带字节上限与 `truncated`/`not_delivered` 标记；动态内容仅进 user/context 消息，不改 system prompt。
9. **评测集入口**：为内核/门禁/pack 增加离线评测样本与脚本入口，并纳入 CI 回归。

---

## 8. 分阶段交付与验收

| 阶段 | 内容 | 验收标准 | 估算 |
| --- | --- | --- | --- |
| **P0 契约 + Context 治理** | 契约编译（意图+规则→draft）+ 确认 UI + `task_contract_revisions` / `task_assumptions`；dispatch 强制 contract；**三层有界 Context 投影**（常驻契约摘要 / 当轮 cell 投影 / 按需查询游标，硬字节上限 + `truncated`/`not_delivered` 标记，动态内容不改 system prompt）；报告按 acceptance 结项；`bounty_submission` 规则快照接线；**评测集 v0 + bad-case 清单** | 新任务 100% 有 confirmed contract（存量可显式豁免）；未确认不派发；结项报告逐条对照 acceptance；单步注入不超过配置上限且前缀稳定；评测集可离线复跑 | 3–4 人周 |
| **P1 前沿与去重（最小实现）** | `entities` / `task_entities` / `frontier_cells`（先做 cell ledger，不做大图谱）；首批两个 pack 的 entity/cell 生成器；dispatcher 按 cell 派工；frontier 覆盖门禁；`emit_finding` 去重硬门 + `finding_gates`；稳定身份 + 覆盖率报表 | 覆盖率可算可展示；coverage 任务不得在阻塞 `untested` 未清零时完成；同根因重复率 < 2%；环境预检不消耗 Agent 上下文 | 3–4 人周 |
| **P2 证据与 Pack SDK（含可选 Observer）** | `evidence_verifications` + verifier registry（动态复现 + 二次核验）；可选旁路 Observer（只读原始证据、有界摘要注入、不改契约）；`web-bounty` 与 `source-audit` 两个 E2E 参考案例；知识/共享资产的 usage、feedback、保留期 | 两个参考案例端到端跑通（人类只做确认、升级选择题、提交）；confirmed 全部带所需证据档与 gate 记录；Observer 只在开启的任务里出现且有界 | 4–6 人周 |
| **P3 简化与治理** | 状态机 / Effect 记账收敛；真 PostgreSQL 集成测试门禁；评测集按周跑 + bad-case 归因闭环；成本与质量看板（每条可提交漏洞成本、动态证据率、新鲜度率、人工介入数、Job 失败率、Context 注入字节、prompt cache 命中率） | 单任务人工介入 ≤ 3；失败率与成本指标可度量并按月下降；bad case 逐条归因到内核/门禁/pack 条目 | 2–3 人周 |

合计约 12–17 人周（1–2 人），全部走开关逐步启用，旧路径保留可回退。

---

## 9. 指标（上线后按月评估）

| 指标 | 观测基线（0.9.0 单机实例） | 目标 |
| --- | --- | --- |
| confirmed 中「已公开修复 / n-day」占比 | 约 98% | 0%（novelty gate 拦截） |
| confirmed 中达到 L3+ 动态证据占比 | 极低（动态复现靠人工补跑） | ≥ 80% |
| submit-ready / confirmed | 0 | ≥ 50% |
| 重复 Finding 率 | 存在成对重复 | < 2% |
| 单任务人工介入次数 | 多（取消死锁、逐条结清未知效果） | ≤ 3 |
| 单周模型用量 | 47,012 请求 / 约 70 亿 tokens / 731 Job | 同成本下产出 ≥ N 条 submit-ready |
| Job 失败率 | 12 小时 13 失败（列名错误、沙箱分发、健康检查） | < 0.5%，且 0 人工取消 |
| Context 注入字节 / 步（P95）与 prompt cache 命中率 | 无度量、常驻前缀会被改写 | 不超上限；前缀稳定、命中率可观测 |
| 同 cell 重复尝试次数、dead_end 复用率 | 无结构记录（靠记忆） | 重复尝试下降；dead_end 可被下一轮引用 |
| 评测集得分 / 每周新增 bad case 数 | 无评测集 | 持续产出有区分度的 bad case 并逐条关闭 |
| 环境类失败（预检前后分类） | 与业务失败混在一起计数 | 预检可拦截大部分；运行中环境故障显著下降 |

---

## 10. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 契约编译误判（过宽/过窄） | 3 行确认卡一键纠正；保守默认；`taskContractWarnings` 提示；revision 增量重排 |
| 强制契约影响存量与体验 | 开关 + 存量 `uncontracted` 仅只读/只报告；新任务默认要求 |
| prompt injection 扩大 scope | scope/action 门禁在平台代码（`validateTaskContractDispatch` + target gate），契约不由 Agent 写 |
| 新增复杂度 | 只加新表不改旧列；P3 收敛状态机；新 SQL 必须过真实 PostgreSQL 集成测试 |
| 人工打扰增加 | 默认不打扰；只保留 4 类触发；问题带默认值、无回复按默认执行 |
| 成本失控 | cell 级预算 + 无产出熔断 + 成本看板 |
| 内核自己变成新的「复杂中间层」 | 每个机制过「做减法三问」；最小角色集；先 cell ledger 再考虑图；Observer 可选、旁路只读 |
| Context 爆炸 / 缓存击穿 | 三层分界 + 硬字节上限；常驻前缀不改写；超限给 cursor 不灌全文 |
| 评测集失去区分度（都在 90 分） | 保留留出集；分数过高即换更难的集；bad case 逐条归因关闭 |
| 「跑了很多步」但覆盖不到 | frontier 覆盖门禁：阻塞 `untested` 未清零不得宣布完成；每个发现实体有稳定身份 |

---

## 11. 迁移、兼容与回滚

- 全部新增表与接口，不改既有列；`SCHEMA_VERSION` 随实现 PR 单独递增并更新本提案状态。
- `LEGACY_UNCONTRACTED` 开关：关闭时新任务无 confirmed contract 不得派发；开启时显式标记 `uncontracted`（仅只读/报告）。
- 每阶段可独立回滚（关开关即回旧派发路径）；数据清理均先归档后删除。

---

## 12. 待评审拍板的问题

1. 首批参考 pack 选 `web-bounty` + `source-audit` 是否足够，还是先只做一个？
2. 是否允许 `uncontracted` 存量任务继续运行（只读/只报告）？
3. 契约默认值由哪一层持有：项目级默认策略（project settings）还是模板（`TASK_CONTRACT_TEMPLATES` 扩展）？
4. Frontier 状态机是否收敛为 6 态（可接受 `waived` 需理由与审批）？
5. Evidence 强度 L1–L4 是否作为平台统一口径写入现有 `artifact_evidence` 扩展，还是新表独立？
6. 是否接受「coverage 模式默认启用」「平台默认禁止无证据 confirmed」这两个默认行为？
7. P0 是否需要同步把 `j.summary` 与仪表盘标签两处小修并入，还是拆独立 PR？
8. 是否引入可选旁路 Observer？默认关闭、按任务开启是否可接受？
9. 评测集放哪（例如 `evals/` 或 `agent-harness/`）、由谁维护、改动后的回归频率如何定？
10. 工具面基线（最小发行版镜像 + 同类工具 1–2 个 CLI 化）由谁牵头，是否纳入 P0/P1？
11. Context 投影字节上限、Observer 频率与观察者摘要字节上限的默认口径放契约还是平台全局默认？
12. Steer（now/later/forbid 列表）是否纳入平台工具网关强制拦截，还是仅作为提示内容（首期最小代价方案）？

---

## 13. 立即可做的独立小修（可拆 PR）

1. [`hub-session-resume.ts`](../apps/scheduler/src/domains/hub-orchestration/hub-session-resume.ts) 的 `SELECT ... j.summary ... FROM jobs j`：`jobs` 表无 `summary` 列，改为 `canvas_nodes.body_json->>'summary'`（或 `done` 事件 payload）。
2. [`dashboard-overview.ts`](../apps/web/src/dashboard-overview.ts) 补 `refuted` / `inconclusive` 标签与颜色；`SEVERITY_LABELS` 补 `unset`，与 [`ops.ts`](../apps/scheduler/src/domains/dashboard/ops.ts) 对齐。
3. 共享资产分类规则补审计证据类文件类型并递增 `ASSET_RULE_REVISION` 以触发回填。

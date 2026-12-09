# 架构决策记录（ADR）

> 状态：**历史回填与当前集成决策索引**。0001–0006 保留原回填；0009 仍提议，0010–0021 保留各自采纳/取代范围；0022 记录人工等待断点续做，0023 在用户授权内取代 0021 的项目批处理暂缓限制；0024 进一步替代 0023 的来源数量与自动准入并扩展重验/状态投影，旧决定段保留。0026 记录 #1180 完整删除队列及 schema 79 停止意图保全，取代 0019 和 0022 的 FIFO 部分。0027 已采纳口径 A（#1475，2026-12-09 维护者决定：修复窗口内未知用量按冻结上下文与输出上限保守预留，显式无限预算允许发起新请求，不重放也不改写结算）。决策采纳不代表最终 SHA 工程验收、合并或部署完成。
> 同步日期：2026-12-09

新增 [0022 人工等待断点续做](0022-human-continuation.md)：持久请求、有限封存与资源回收、先保存回复再受治理续做，以及原累计预算/硬期限不刷新。

[0025 受限原生会话导入](0025-restricted-human-session-import.md)扩展 0022 的 structured 范围，固定 Pi/Claude 仅导入经过滤的主会话文字，执行身份由新 Attempt 重建，DSH unsupported，最终 SHA Actions 单独验收。

ADR 记录**已定案**的架构决策及其理由，让「为什么这样建」不再只留在 issue 讨论和索引表格里。目录总览与维护流程见 [`../README.md`](../README.md)。事实仍以 [`docs/architecture/README.md`](../README.md)、相关架构视图、代码、schema、OpenAPI 和测试为准；`DESIGN.md` 与 [`docs/README.md`](../../README.md) 提供摘要和专题状态。

---

## 1. 何时需要 ADR

满足任一条即应新增 ADR（与改动在同一 PR 中）：

- 改变内核与插件 / Agent 的职责边界，或改变信任边界与跨边界校验点；
- 改变数据真相分层、schema 纪律、状态机或接口契约的基本形态；
- 刻意拒绝一个看似合理的方案（例如增量迁移链、兼容层），且该拒绝需要长期生效；
- 推翻或收窄既有 ADR。

纯实现细节、可在单个模块内逆转的选择、以及仍在讨论中的方案不写 ADR；讨论中的方案留在 issue。

---

## 2. 编号与文件名

- 文件名：`NNNN-kebab-case-title.md`，`NNNN` 为四位数字，从 `0001` 起全局递增。
- **编号不复用、不重排**；被取代或废弃的 ADR 保留原文件，只更新「状态」。
- 标题用一句话陈述决策本身（例如「schema 单一基线 + 重建，不做增量 ALTER 链」），而不是问题。
- 新增 ADR 时同步更新本文件 §4 索引；落地对应需求后在 `traceability.md` 中引用 ADR 编号。

---

## 3. 状态

| 状态 | 含义 |
|------|------|
| **提议** | 已起草，待评审；不得作为实现依据 |
| **已采纳** | 现行决策；实现与文档必须遵守 |
| **已废弃** | 不再适用，且没有替代决策；正文保留，写明废弃原因与日期 |
| **被 NNNN 取代** | 由更新的 ADR 替代；正文保留，链接到取代者，取代者反向链接本条 |

已采纳的 ADR 正文视为不可变记录：后续只允许更新「状态」、补充链接或修正笔误；决策内容变化必须新开一条 ADR 取代旧条目。

**回填纪律**：回填历史决策时只记录已定案的结论及其来源（issue / PR / 代码），不借回填新增或修改决策。

---

## 4. 索引

| 编号 | 决策 | 状态 | 来源 |
|------|------|------|------|
| [0001](0001-no-backward-compatibility.md) | 不向后兼容，废弃契约 fail closed | 已采纳（历史回填） | [`DESIGN.md`](../../../DESIGN.md) / #690 |
| [0002](0002-schema-baseline.md) | schema 单一基线 + 重建，不做增量 ALTER 链 | 已采纳（历史回填） | #34 / [`database/schema.sql`](../../../database/schema.sql) |
| [0003](0003-api-only-control.md) | 语义控制写入只走 Job-scoped Control API | 已采纳（历史回填） | #100 / #135 / #145 / #152 |
| [0004](0004-fact-and-finding-verification.md) | Fact 证据信任态与 Finding Verify 分责 | 已采纳（历史回填） | #387 / [`verify.ts`](../../../apps/scheduler/src/verify.ts) |
| [0005](0005-event-evidence-stream.md) | events / evidence / stream-bus 三职责，bus 非权威 | 已采纳（历史回填） | #388 / [`process-stream-policy.ts`](../../../apps/scheduler/src/process-stream-policy.ts) |
| [0006](0006-runtime-image-admission.md) | 运行镜像统一由平台目录准入，Job 冻结 digest | 已采纳（历史回填） | #674 / #676 / #691 / [`runtime-images.ts`](../../../apps/scheduler/src/runtime-images.ts) |
| [0007](0007-paused-upgrade-recovery.md) | 同 schema 升级回滚保留数据库并保持暂停 | 已采纳 | #740 / #747 |
| [0008](0008-maintenance-candidate-upgrade.md) | 维护升级以身份隔离、候选库和激活回执保护写入 | 已采纳；接线及隔离 Compose 演练已有证据，范围见 [升级演练](../../../deploy/UPGRADE_REHEARSAL.md)；扩展 0007 的适用限制 | #740 / #747 / 用户维护授权 |
| [0009](0009-finding-source-identity.md) | Finding 来源身份与跨任务关联分离 | 提议；未在本次资格变更中改写原决策 | #770 |
| [0010](0010-program-eligibility-authority.md) | 程序资格由授权操作员独立评审并绑定当前证据 | 已采纳 | #822 / FR-FIND-008 |
| [0011](0011-trusted-target-authorization.md) | 只读 authority 与不可变 grant 约束目标执行授权 | 已采纳；实际目标写操作不由授权适配器执行 | #767 / FR-TASK-006 |
| [0012](0012-plan-v2-execution.md) | 用户 objective CAS 与 lifetime 预算约束既有 Intent 的 Plan v2 执行 | 已采纳；v1 历史只读，writer 已于 2026-10-31 物理删除；根本地 normal→all7negative→normal replay 与七故障负例门禁已核验；历史 report provenance 为 dirty 的非 HEAD 提交；本轮工程已随 #831 Actions 验收，后续修复 SHA 另验 | #775 / FR-CAP-006 |
| [0013](0013-governed-pi-memory.md) | Pi 会话观测记忆受冻结策略、独立 Gateway workload 和有限额度治理 | 已采纳边界不变；实际本地 base 镜像 canonical RPC、独立生产 guard 与 OM 专属版本准入及 Gateway/Session 已验，集中见 [RPC 证据](../../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)；本轮工程已随 #831 Actions 验收，后续修复 SHA/正式发布另验，质量/成本收益 unknown | #815 / FR-CAP-009 |
| [0014](0014-operator-finding-identity.md) | 操作员见证身份以不可变 manifest、CAS 和失效检查支持关系计算 | 已采纳工程边界；外部官方真实性未认证，独立质量未交付，强关系不发布 | #819 / FR-FIND-009 |
| [0015](0015-governed-completion-recovery.md) | 完成未知效果由持久宿主事实、去重 Hub 与受治理对账/停止处理 | 已采纳；当前修复分支待最终 SHA Actions，退出会话/新 Attempt 的完整继续执行保留缺口 | #874 / FR-CTRL-010 / FR-JOB-006 |
| [0017](0017-transparent-gateway-settlement.md) | 透明模型数据面与原账本 scoped 持久结算确认分离 | 已采纳契约；#923 分支实现待最终 SHA Actions，不替代0013权限/未知效果边界 | #923 / FR-CRED-003/004 / FR-CAP-009 / NFR-PERF-004 |
| [0018](0018-frozen-base-build-inputs.md) | 基础镜像依赖使用固定来源与摘要，失败不回退 live | 已采纳构建边界；前置实现待最终 SHA 原生 Actions；跨运行复用未实现 | #992 / NFR-OPS-003 |
| [0019](0019-project-task-queue.md) | 项目队列通过既有领取事务授予执行资格 | 已被 [0026](0026-remove-project-task-queue.md) 取代；原决定保留历史 | #1180 调整 #1018 / FR-TASK-008；最终 SHA Actions 待验 |
| [0020](0020-scheduler-knowledge-triggers.md) | Scheduler 为成功业务 Job 幂等登记有界整理与精确历史补做 | 已收敛；自动整理部分由 0021 收窄为只登记成功来源 | 用户2026-11-09明确要求 / FR-KNOW-001 |
| [0021](0021-knowledge-source-preview.md) | 只登记成功来源并只读预览历史资格 | 项目批处理暂缓限制由 [0023](0023-project-knowledge-collection.md) 取代；历史正文保留 | #1035，FR-KNOW-001；来源登记、历史只读与其余范围边界仍保留 |
| [0022](0022-human-continuation.md) | 持久人工请求与有界结构化续做 | 人工续做保留；FIFO 占位/让位部分被 [0026](0026-remove-project-task-queue.md) 取代 | #1074，FR-JOB-008、FR-CTRL-006 |
| [0023](0023-project-knowledge-collection.md) | 持久来源审计驱动有界项目批次和隔离评测 | 来源数量及自动准入由 [0024](0024-project-knowledge-batching-admission.md) 替代，事务重验/投影扩展；历史决定段保留 | 用户 2026-11-11 明确授权 / FR-KNOW-001/002 / NFR-UX-001；来源、权限、预算及独立评测边界保留 |
| [0024](0024-project-knowledge-batching-admission.md) | 持久工作历史驱动项目合批、24 小时间隔与连续无产出停发 | 已采纳；最终 SHA Actions 待验，不表示已部署 | 用户授权修复自动整理，阈值为 2026-11-16 实现取舍 / FR-KNOW-001 / NFR-UX-001；4 来源或 24 小时、32 候选保持 19 inputs+governor、两次无产出停发及显式成功恢复；本轮评审追加反馈仅 recorded、不另启 work，自动反馈归 collector，显式请求保留 |
| [0026](0026-remove-project-task-queue.md) | 删除项目任务队列并统一普通调度 | 已采纳；取代 0019 及 0022 的 FIFO 部分，历史决定保留 | #1180 / FR-TASK-008；schema 79 停止意图保全，最终 SHA Actions 待验 |
| [0027](0027-repair-usage-unknown-reconciliation.md) | 修复窗口内未知用量按冻结上界保守预留与显式无限准入（口径 A） | 已采纳（口径 A）；最终 SHA Actions 待验，不表示已部署 | #1475 / #1397 / NFR-REL-009 |

---

## 5. 模板

复制下面的模板新建 `NNNN-kebab-case-title.md`，各节均为必填；不适用时写「无」并说明原因。

```markdown
# NNNN. <一句话陈述决策>

> 状态：**提议 | 已采纳 | 已废弃 | 被 NNNN 取代**
> 决策日期：YYYY-MM-DD
> 同步日期：YYYY-MM-DD
> 来源：#<issue> / #<PR> / <代码入口>
> 关联需求：FR-… / NFR-… / CON-…

## 背景

要解决的问题、约束条件与驱动力。只写事实与约束，不写结论；引用代码、schema、OpenAPI 或 issue 作为出处。

## 决策

我们决定 <做什么>。用「必须 / 不得」陈述可检验的规则，并写明适用范围与边界。

## 状态

当前状态及其变更历史（日期 + 原因）。被取代时链接到取代者。

## 后果

- 正面：<获得什么>
- 负面 / 代价：<放弃什么、引入什么约束或债务>
- 验收：<哪些测试、CI gate 或人工核查保证决策被遵守>

## 替代方案

逐条列出被考虑过的方案，以及不选的理由。
```

#770 A 的独立评审提议见 [0009 Finding 来源身份](0009-finding-source-identity.md)。

- [0016：Scheduler 修复执行代际与 stale Hub 退出](0016-repair-execution-generations.md)（扩展 0015 的 v1 继续执行边界）。

- [0020：成功任务自动整理](0020-scheduler-knowledge-triggers.md)（已被0021取代）。
- [0021：只登记成功来源并预览历史资格](0021-knowledge-source-preview.md)（历史决定保留；项目批处理暂缓限制由0023取代，其余边界保留）。
- [0023：持久来源审计驱动有界项目批次和隔离评测](0023-project-knowledge-collection.md)（来源数量/自动准入由 0024 替代，历史决定保留）。
- [0024：持久工作历史驱动项目合批、间隔与连续无产出停发](0024-project-knowledge-batching-admission.md)（已采纳；最终 SHA Actions 待验，无真实模型收益结论）。
- [0027：修复窗口内未知用量的对账路径](0027-repair-usage-unknown-reconciliation.md)（已采纳口径 A，#1475：冻结上下文与输出上限保守预留 + 显式 `0` 无限放行新请求，不重放原未知请求且不改写 `unknown` 为 `settled`；最终 SHA Actions 待验）。

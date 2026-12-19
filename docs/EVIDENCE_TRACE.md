# Finding 证据追踪与留存完整性（#767）

> 状态：as-built，既有追踪已有历史定向与组合验收，#1019 用途投影与 #1697 对照检查观察模式的验收结果以对应提交的 CI 记录为准；诊断范围见正文。
> 同步日期：2026-12-19

管理 `GET /findings/:id/evidence-trace` 及 Finding 详情诊断追踪确认记录引用的 Fact。用途是核验来源与当前留存字节，不执行复现命令，不改变 Verify verdict、Plan、提交资格或历史记录。

## 来源与字节核验

Artifact 的 source_event 精确绑定事件和来源 Attempt；不能用最新 Attempt 冒充产生证据的 Attempt。项目、Canvas、Job、Artifact 与事件身份必须匹配，并检查来源是当前最新成功执行、没有未知/未结算效果、Fact 未被 rejected。来源缺失或不一致明确为不可用，不猜测或拼接替代来源。

文件由既有 inspectCriterionEvidence 在宿主侧读取实际留存内容，共享 8MiB 读取预算。URI 必须精确匹配，不按路径后缀凑匹配；核对本 Attempt manifest、文件大小和实际摘要，拒绝符号链接及无效路径。manifest 声明的摘要只是期望值，不得伪装成 observed 摘要。缺失、篡改、超限或读取失败不降级为通过。

## 诊断字段与边界

每个 Fact 分开暴露：

- `execution_assurance: not_attested`：没有宿主命令 receipt，未证明实际执行语义；
- `runtime_claim_structured`：Agent 声明是否有结构化运行字段，不是执行已获认证；
- `retained_bytes_verified`：当前留存字节是否通过完整性核验，不能推出原命令确实执行或漏洞可复现。

trace 的 `runtime_proof` 保持 false；`replay.kind` 是 `evidence_integrity_check`，不是重跑命令。Verify 的结构化 runtimeProof 仍为 agent-declared 信息，不能与该只读诊断字段混为宿主认证。expected/actual、exit_code 或摘要声明齐全，都不自动建立独立复现和完整攻击链。

knownness helper 尚未接入运行时决策，不能当作 novel 权威。该修复既不证明未发现等于不存在，也不证明程序资格或奖励。

## 验收与剩余范围

本片已通过[真实路由/PostgreSQL 测试](../apps/scheduler/src/fact-evidence-trace.integration.test.ts) 11/11：包括跨 Finding/角色/Job Canvas、8MiB 多 Fact 共享预算、101/invalid refs、鉴权和历史不改写。`ci:integration:verify-eligibility` 合计 12/12；`ci:unit:verify-eligibility` 157/157 与 `ci:unit:authz` 78/78 合计 235 项单元通过；真实文件系统 helper 3 项已计入 157，不重复加总。完整构建已通过。最终 Scheduler TypeScript 检查、文档门禁 10/10、文件体量门禁 10/10 均通过；真实 FS helper 已实测拒绝 Job 内外符号链接，仍计 3 项，不增加总数。

真正独立复现、宿主命令 receipt、攻击链与 knownness 权威接线仍属未交付能力；不通过改诊断字段宣称完成，也不扩大本片为执行或资格系统。

宿主治理的命令执行 receipt 是支持可复核执行证据的一种后续工程方案，并非 #767 原文指定的机制，也不是所有通用任务的关闭硬门。当前 RuntimeHost 仅提供底层执行；普通任务尚无可直接复用的命令级授权/幂等/证明绑定 operation，不能把 Agent CLI 退出或工具日志升格为复现命令的宿主回执。新增该能力需单独明确受治理调用契约与操作范围，不能只增加 Agent 声明字段。knownness 查验需有明确来源、覆盖范围、查询时间及目标版本适用性；没有这些输入不能给出 novel/eligible。当前修复仅管理 evidence-trace/详情诊断，Verify 判决 consumer 未因此改接宿主执行证明。

## 事实用途与待处理投影（#1019）

Fact API 的 usage 是当前用途诊断。它区分普通过程观察、图上关联证据和当前确认记录中 used_fact_ids 实际采用的证据。人工已确认不自动等于技术结论成立，Finding 已确认也不写入 Fact 人工信任态。

列表按当前 Canvas/项目批量读取关联，在预算内展示实际采用范围，留存字节检查延至详情。无法完整读取引用时显示未知。详情复用现有来源、修订和留存内容核查，以及当前 Plan 判据投影展示有效、失效或缺口。历史绑定审计保留原值，当前投影独立计算。

Web 默认把 unverified 表达为已记录且未经人工确认，verifying 仅静态表达历史验证记录。列表将需要处理的数量标为已加载记录范围，普通内容按需展开。详情显示可行动原因、关联发现和来源执行入口、报告数量核对影响及完成判据入口。原有管理权限、报告数量保真、Plan 授权和终态门继续由各自权威路径判定。

此次编写回归并核对既有 Actions 测试入口，本地未执行测试、构建、typecheck 或浏览器验证。最终提交的 Actions 结果以 PR 为准。

## 对照检查观察模式（#1697）

`VerificationEvidence` 可选携带 `control_check`（[verification-control-check.ts](../packages/shared-types/src/verification-control-check.ts)，严格 `.strict()`，不接受 `proof_path`；非法载荷返回字段级可修正 `RepairFeedback`，不结束 Job）。首期保持纯人工只读诊断，不注入 Verify 模型上下文，也不修改角色提交引导或确认门禁行为。

`GET /findings/:id/evidence-trace`（逐 Fact）、`GET /findings/:id` 与 `GET /canvases/:id/facts/:nodeId` 在共享读取预算（[criterion-evidence.ts](../apps/scheduler/src/domains/plan-protocol/criterion-evidence.ts) `criterionEvidenceBudget`，核对日期 2026-12-19 为 8 MiB）内计算只读三维诊断 `control_check_diagnosis`（[verify-control-check.ts](../apps/scheduler/src/verify-control-check.ts)）：

1. **材料声明（`material_claim`）**：原样呈现 Agent 提交的 `subject_revision`、`steps`、`expected`、`actual`、`exit_code`、`expected_exit_code`、`artifact_refs`、`limitations` 与声称 `outcome`，不将其视为宿主实证。
2. **留存附件完整性（`retained_integrity`）**：复用 `inspectFactRetainedEvidence` 在宿主侧重读真实留存字节与 manifest SHA-256；校验来源 Job/Attempt/Artifact 有效且与 Finding 原始产出 Job 独立；校验 `subject_revision` 与冻结修订版一致；严格分离四项判定——已证实同记录复用（仅来源有效且两边均已定位到同一可信记录 URI 时置 `distinct_from_primary=false` 并报 `control_artifact_reused_from_primary`）、声明引用重复（双方声明同 URI 但来源未核验或记录未定位时，记入 `duplicate_declared_uris` 并报 `control_declared_uri_duplicated`，`distinct_from_primary` 保持 `null`）、不同可信记录独立性（仅来源有效且两边全部声明附件均已定位且无重叠时置 `distinct_from_primary=true`，缺主附件/来源失效/仅部分定位保持 `null`）、以及两边宿主实测字节差异性（`observed_content_distinct_from_primary` 与 `observed_byte_coverage`：`all` / `partial` / `none`）；检测退出码、HTTP 状态码、否定预期与主/对照结论的声明矛盾。
3. **独立结论与执行保证（`status` + `execution_assurance`）**：无可靠旧契约版本证据时一律标 `unrecorded`，不按时间或缺失字段猜测 `legacy_unrecorded`，绝不改写历史不可变 Fact。在缺少独立宿主执行结论来源前，即使留存字节核验通过且声明自洽，诊断结论恒保持 `insufficient_evidence` 且 `execution_assurance` 恒为 `not_attested`，绝不将提交方自报 `outcome` 升格为独立对照结论，也不阻断既有 `evaluateConfirmGate`。

本片在观察模式运行，真实模型假阳性下降率收益保持 `unknown`。

---
name: architecture-doc-sync
description: 在 DeepSonar 开发中，当功能域、API、schema、状态机、运行时、权限或安全边界变化时，核对并同步架构视图、追溯矩阵、ADR、专题文档和顶层索引。
---

> 状态：**as-built（仓库开发 Skill）**。仅服务仓库文档同步，不得注入生产 Job，不授予任何 PR、tag、release、部署或外部操作权限。
> 同步日期：2026-12-26

# Architecture Document Sync

## 适用边界

当改动影响功能域、API、schema、OpenAPI、配置、状态机、运行时镜像、权限或安全删除/收敛事实时使用本 Skill。纯局部实现未改变外部契约或 as-built 描述时可不改文档，但交付摘要必须写明核对过的文件与不更新理由。不得因文档同步请求擅自修改代码、schema、OpenAPI 或外部系统。

## 变更面 → 权威文档映射

只更新受影响的权威正文，避免多处复制同一事实：

| 变更面 | 权威文档 |
| --- | --- |
| 需求、功能域、质量属性、接口或约束 | `docs/architecture/01-system-specification.md` 与 `docs/architecture/traceability.md` 同一需求行 |
| 系统上下文、范围、原则、质量、安全 | `02-context-and-scope.md`、`03-constraints-and-principles.md`、`04-quality-attributes.md`、`10-security-and-trust-boundaries.md` |
| 构件、运行时、部署、数据、接口 | `05-building-blocks.md`、`06-runtime-view.md`、`07-deployment-view.md`、`08-data-architecture.md`、`09-interface-specs.md` |
| 工程规范或风险债务 | `11-engineering-specs.md`、`12-risks-and-tech-debt.md` |
| 已定案的长期内核/数据/控制/准入取舍 | `docs/architecture/adr/`（决策改变时新增 ADR，**不得改写已采纳 ADR 的决策段**） |
| 官方内置 Skill 目录变更 | `agent-harness/generate-official-skill-catalog.mjs`、`agent-harness/official-skill-catalog.json` 与 `apps/scheduler/src/domains/skill-source/official-catalog-release.ts` |
| 内置角色提示词与角色能力边界 | `database/schema.sql`（`role_configs` 种子）、`apps/scheduler/src/schema-version.ts` 与 `docs/architecture/08-data-architecture.md` |
| 顶层入口、索引与死代码收敛 | `docs/architecture/README.md`、`docs/README.md`、`DESIGN.md`（按边界同步 `AGENTS.md`） |

## 不可机检的语义规则

> 需求 ID 格式/唯一性/追溯覆盖、架构文首状态与同步日期、相对链接与章节锚点、脚本名、schema 版本及已删机制残留已由 `pnpm ci:unit:docs-freshness` 强制拦截；以下规则仍需人工判断：

1. **as-built 优先**：先记录代码与测试支持的当前事实，再写规范要求；实现违约登记到 `12-risks-and-tech-debt.md`，不得改弱规范迎合 bug。
2. **不机械刷新同步日期**：`> 同步日期：YYYY-MM-DD` 表示最近一次事实核对；仅改措辞、链接或排版时不改日期。
3. **ADR 如实溯源**：原决策日期未知时标注「原决策日期未核实」与回填日期；缺少历史讨论证据的替代方案标明为当前分析。
4. **已完成不回流待办**：已落地能力留在 as-built，仅真实缺口、风险与暂缓设计记入风险文档。
5. **内置角色提示词随新特性复审**：新增或调整特性、控制面工具或安全硬门时，必须评估 `database/schema.sql` 中全部 10 个内置角色提示词是否需要同步优化。无需修改时在交付摘要说明理由；确需修改时按 `/ste-zh` 与 `/humanizer-zh` 精炼（短句、无分号长链与过密顿号，保留全部契约与硬门），同步在当前基线上递增 `SCHEMA_VERSION` 并更新 `08-data-architecture.md` 与 `docs/architecture/README.md`，再运行 `pnpm ci:unit:verify-eligibility` / `pnpm ci:unit:migrations` / `pnpm ci:unit:management-skill` / `pnpm ci:unit:docs-freshness`。

## 验证与交付

按改动面运行 `pnpm ci:unit:docs-freshness`、`git diff --check` 及受影响的 `ci:unit:*` / `pnpm audit:dead-code`（官方 Skill 目录变更另跑 `node agent-harness/generate-official-skill-catalog.mjs --check`）。交付摘要写清「变更面 → 文档/需求/ADR → 命令与通过/跳过/未执行结果」，无证据不宣称未执行项已通过。

# 0028. 统一网关优先（Magpie 风格）与 CLI 无关共享凭据模型

> 状态：**已采纳**
> 决策日期：2026-12-12
> 同步日期：2026-12-12
> 来源：#1554 / [`unified-gateway.ts`](../../../apps/scheduler/src/domains/provider-adapter/unified-gateway.ts) / [`gateway-upstream-headers.ts`](../../../apps/scheduler/src/gateway-upstream-headers.ts)
> 关联需求：FR-CRED-002 / NFR-UX-001

## 背景

原有 Provider 凭据模型以历史 CC Switch 配置文件为核心（#658 / #707）：每条 `llm_provider` 凭据必须排他绑定单一 `agent_cli`，并将 CLI 专属 `settings_config_json` 作为选模唯一真相源。用户接入统一多协议网关（例如 Magpie）时，被迫为 `claude-code`、`pi`、`dsh` 创建三条重复凭据，手动填写 14 个环境变量或编辑方言 JSON/YAML，且无法直接使用 `/v1/models` 探测出的模型与路由组 ID。

## 决策

1. **新增首选 `gateway` Provider（统一多协议网关）**：兼容 `claude-code`、`pi`、`dsh` 全部治理 CLI，仅需网关地址与密钥，禁止限定单一 `agent_cli`。探测时同时检查 `GET /api/hello`（识别 Magpie 实例与版本）与 `GET /v1/models`（保留 `group/*` 路由组 ID 与 `context_window` / `max_output_tokens` / `reasoning_levels` 元数据）。
2. **默认 CLI 无关共享凭据（`agent_cli = null`）**：`gateway`、`anthropic` 与 `openai` 凭据均默认不绑定单一 CLI，按 Provider 协议兼容矩阵服务所有已启用 CLI；仅在显式设置 `agent_cli` 时保留单 CLI 锁定，已退役或非法值仍 fail closed。
3. **运行时按目标 CLI 自动合成方言配置**：Scheduler 在 Job 快照阶段按解析后的 `agent_cli` 自动合成 `.claude/settings.json`、`.pi/agent/models.json` 或 DSH `llm-pi-ai` 配置，前端彻底移除 CC Switch 方言编辑组件。
4. **选模与路由组支持**：`public_metadata_json` 增加受服务器白名单校验的 `model_selection_mode`（`all_discovered` / `allowlist`）、`default_model`（支持 Magpie 路由组 ID 如 `group/daily-coding`）、`enabled_models`、`gateway_vendor`、`gateway_version`、`wire_protocol`、`reasoning` 与 `context_window_tokens`。Job 创建时仍冻结单一模型/路由组与预算进不可变快照，Model Gateway 继续执行 `enforce_frozen_model` 与 `GatewayProviderBinding`。
5. **Model Gateway 路径感知协议头**：对 `provider = "gateway"` 按上游路径（`/v1/messages*` vs OpenAI `/v1/responses`、`/v1/chat/completions`）注入对应协议与鉴权头；识别为 Magpie 时携带 `User-Agent: DeepSonar` 以便用量归因。

## 权衡与后果

- **正面**：配置一次 Magpie 网关地址、密钥与路由组 ID 即可供全部 CLI 共享；Magpie 新增符合规则的上游 Provider 自动汇入路由组，零维护成本；复用现有 nullable `credentials.agent_cli` 与 JSONB 列，无需破坏性数据库重建。
- **代价与约束**：保留现有显式 `agent_cli` 绑定语义供历史/显式锁定场景使用，后续若进一步收敛需另开 ADR；沙箱仍强制经 DeepSonar Model Gateway 转发，不放宽任何密钥隔离或冻结模型门禁。

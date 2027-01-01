import { CliIcon } from "./components/CliBadge";
import { ArrowsClockwise, CaretRight, Eye, EyeSlash, Plus, PlugsConnected, X } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import type { Project, ProviderAccountCatalogItemView } from "./api";
import { SearchableMultiSelect, SearchableSelect } from "./SearchableSelect";
import { ModelConcurrencyFields } from "./ModelConcurrencyFields";
import type { ModelConcurrencyDraftRow } from "./provider-account-concurrency";
import {
  formatModelOptionLabel,
  isMagpieRoutingGroup,
  normalizeProviderBaseUrl,
  sortModelsWithGroupsFirst,
} from "./provider-account-helpers";
import { validateJsonObjectText } from "./json-text";
import {
  CREDENTIAL_CONCURRENCY_MAX,
  effectiveEditorSecret,
  MASKED_SECRET_PLACEHOLDER,
  parseContextWindowTokens,
  parseCredentialConcurrency,
} from "./credential-config-settings";

export type { AgentCli } from "./credential-config-settings";
export {
  CLAUDE_CODE_MODEL_KEYS,
  MASKED_SECRET_PLACEHOLDER,
  CONTEXT_WINDOW_TOKENS_MIN,
  CONTEXT_WINDOW_TOKENS_MAX,
  CREDENTIAL_CONCURRENCY_MAX,
  buildSettingsConfigFromEditor,
  claudeModelKeyMismatches,
  editorModelPatch,
  editorModelTextFromRaw,
  editorModelTextFromSettings,
  hasStructuredModelField,
  effectiveEditorSecret,
  extractBaseUrlFromSettingsClient,
  extractContextWindowTokens,
  extractModelsFromSettingsClient,
  extractModelIdFromSettings,
  extractPiModelIdsFromSettings,
  extractProviderReasoning,
  extractSecretFromSettings,
  isMaskedOrEmptySecret,
  parseContextWindowTokens,
  parseCredentialConcurrency,
  parsePiSettingsText,
  patchProviderModelId,
  patchProviderModelIds,
  providerProtocolLabel,
  redactSecretText,
  redactSecretValues,
  resolveCredentialBaseUrl,
  restoreRedactedSecretText,
  restoreRedactedSecrets,
} from "./credential-config-settings";

export type ProviderMode = "gateway" | "anthropic" | "openai";
export type ModelSelectionMode = "all_discovered" | "allowlist";

export interface ProbeStatusSummary {
  ok: boolean;
  message: string;
  vendor?: "magpie" | "generic";
  version?: string | null;
}

export const PROVIDER_MODES: ReadonlyArray<{
  value: ProviderMode;
  label: string;
  badge?: string;
  baseUrlPlaceholder: string;
  secretPlaceholder: string;
  compatibleClis: readonly ("pi" | "dsh")[];
  hint: string;
}> = [
  {
    value: "gateway",
    label: "统一网关",
    badge: "Magpie 推荐",
    baseUrlPlaceholder: "http://127.0.0.1:3425",
    secretPlaceholder: "magpie-deepsonar 或 Magpie Gateway Key",
    compatibleClis: ["pi", "dsh"],
    hint: "填一次网关地址与密钥，Pi 与 DSH 全部共用，自动适配路径（含 /v1 去重）。",
  },
  {
    value: "anthropic",
    label: "Anthropic 直连",
    baseUrlPlaceholder: "https://api.anthropic.com",
    secretPlaceholder: "sk-ant-...",
    compatibleClis: ["pi", "dsh"],
    hint: "Anthropic Messages 协议，兼容 Pi 与 DSH。",
  },
  {
    value: "openai",
    label: "OpenAI 兼容",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    secretPlaceholder: "sk-...",
    compatibleClis: ["pi", "dsh"],
    hint: "OpenAI Responses / Chat Completions 协议，兼容 Pi 与 DSH。",
  },
];

const WIRE_PROTOCOL_OPTIONS = [
  { value: "", label: "自动（Pi 走 Responses，DSH 走 Chat Completions）" },
  { value: "openai-responses", label: "OpenAI Responses（/v1/responses）" },
  { value: "openai-completions", label: "OpenAI Chat Completions（/v1/chat/completions）" },
];

const REASONING_OPTIONS = [
  { value: "", label: "不指定（沿用模型默认）" },
  { value: "low", label: "low（低）" },
  { value: "medium", label: "medium（中）" },
  { value: "high", label: "high（高）" },
];

export function CredentialConfigEditor({
  mode,
  name,
  onNameChange,
  provider,
  onProviderChange,
  projectId,
  onProjectIdChange,
  projects,
  actorProjectId,
  secret,
  onSecretChange,
  connectionLocked = false,
  baseUrl,
  onBaseUrlChange,
  defaultModel,
  onDefaultModelChange,
  modelSelectionMode,
  onModelSelectionModeChange,
  enabledModels,
  onEnabledModelsChange,
  discoveredModels,
  probeStatus,
  probing = false,
  onProbe,
  maxConcurrent,
  onMaxConcurrentChange,
  modelConcurrency,
  onModelConcurrencyChange,
  wireProtocol,
  onWireProtocolChange,
  contextWindowTokens,
  onContextWindowTokensChange,
  reasoning,
  onReasoningChange,
  customHeadersJson,
  onCustomHeadersJsonChange,
  onSubmit,
  onCancel,
  busy = false,
  submitLabel,
}: {
  mode: "create" | "edit";
  name: string;
  onNameChange: (v: string) => void;
  provider: string;
  onProviderChange: (v: ProviderMode) => void;
  projectId: string;
  onProjectIdChange: (v: string) => void;
  projects: Project[];
  actorProjectId: string | null;
  providerCatalog?: ProviderAccountCatalogItemView[];
  secret: string;
  onSecretChange: (v: string) => void;
  connectionLocked?: boolean;
  baseUrl: string;
  onBaseUrlChange: (v: string) => void;
  defaultModel: string;
  onDefaultModelChange: (v: string) => void;
  modelSelectionMode: ModelSelectionMode;
  onModelSelectionModeChange: (v: ModelSelectionMode) => void;
  enabledModels: string[];
  onEnabledModelsChange: (v: string[]) => void;
  discoveredModels: string[];
  probeStatus: ProbeStatusSummary | null;
  probing?: boolean;
  onProbe: () => void;
  maxConcurrent: string;
  onMaxConcurrentChange: (v: string) => void;
  modelConcurrency: ModelConcurrencyDraftRow[];
  onModelConcurrencyChange: (rows: ModelConcurrencyDraftRow[]) => void;
  wireProtocol: string;
  onWireProtocolChange: (v: string) => void;
  contextWindowTokens: string;
  onContextWindowTokensChange: (v: string) => void;
  reasoning: string;
  onReasoningChange: (v: string) => void;
  customHeadersJson: string;
  onCustomHeadersJsonChange: (v: string) => void;
  onSubmit: () => void;
  onCancel?: () => void;
  busy?: boolean;
  submitLabel?: string;
}) {
  const [showSecret, setShowSecret] = useState(false);
  const [manualModelInput, setManualModelInput] = useState("");

  const activeMode = PROVIDER_MODES.find((item) => item.value === provider) ?? PROVIDER_MODES[0]!;
  const allCandidates = useMemo(
    () => sortModelsWithGroupsFirst([...discoveredModels, ...enabledModels, defaultModel]),
    [discoveredModels, enabledModels, defaultModel],
  );
  const routingGroups = useMemo(
    () => allCandidates.filter((id) => isMagpieRoutingGroup(id)),
    [allCandidates],
  );
  const candidateSelectOptions = useMemo(
    () => allCandidates.map((id) => ({
      value: id,
      label: formatModelOptionLabel(id),
      keywords: isMagpieRoutingGroup(id) ? ["路由组", "group", "auto", id] : [id],
    })),
    [allCandidates],
  );

  const contextValid = useMemo(() => {
    try { parseContextWindowTokens(contextWindowTokens); return true; } catch { return false; }
  }, [contextWindowTokens]);
  const concurrencyValid = useMemo(() => {
    try { parseCredentialConcurrency(maxConcurrent); return true; } catch { return false; }
  }, [maxConcurrent]);
  const headersValidation = useMemo(() => validateJsonObjectText(customHeadersJson), [customHeadersJson]);

  const gatewayBlocked = connectionLocked && !baseUrl.trim();
  const hasBaseUrl = provider !== "gateway" || baseUrl.trim().length > 0;
  const hasSecret = Boolean(effectiveEditorSecret(secret));
  const hasModel = defaultModel.trim().length > 0 || enabledModels.length > 0 || discoveredModels.length > 0;
  const canProbe = !connectionLocked && hasBaseUrl && hasSecret && headersValidation.ok;
  const canSubmit = Boolean(
    name.trim()
    && hasBaseUrl
    && (mode === "edit" || hasSecret)
    && contextValid
    && concurrencyValid
    && headersValidation.ok,
  );

  const toggleEnabledModel = (id: string) => {
    if (enabledModels.includes(id)) {
      onEnabledModelsChange(enabledModels.filter((item) => item !== id));
    } else {
      onEnabledModelsChange([...enabledModels, id]);
    }
  };

  const addManualModel = () => {
    const id = manualModelInput.trim();
    if (!id) return;
    if (!enabledModels.includes(id)) onEnabledModelsChange([...enabledModels, id]);
    if (!defaultModel.trim()) onDefaultModelChange(id);
    setManualModelInput("");
  };

  return (
    <div className="provider-flow-create provider-editor-body">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="provider-segmented" role="group" aria-label="连接类型">
          {PROVIDER_MODES.map((item) => (
            <button
              key={item.value}
              type="button"
              className="provider-segmented-btn"
              aria-pressed={activeMode.value === item.value}
              disabled={item.value === "gateway" && gatewayBlocked}
              aria-describedby={item.value === "gateway" && gatewayBlocked ? "provider-route-hint" : undefined}
              onClick={() => onProviderChange(item.value)}
            >
              <span>{item.label}</span>
              {item.badge && <span className="provider-badge-pill">{item.badge}</span>}
            </button>
          ))}
        </div>
        <div className="provider-row-clis" aria-label="兼容的 Agent CLI">
          {activeMode.compatibleClis.map((cli) => (
            <span key={cli} className="provider-badge-pill is-muted">
              <CliIcon cli={cli} />
              <span>{cli === "pi" ? "Pi" : "DSH"}</span>
            </span>
          ))}
        </div>
      </div>

      <div className="provider-form-grid is-connection">
        <label className="provider-field">
          <span className="provider-field-label">
            <span>{activeMode.value === "gateway" ? "网关地址" : "Base URL"}</span>
          </span>
          <input
            value={baseUrl}
            disabled={connectionLocked}
            aria-describedby={connectionLocked ? "provider-route-hint" : undefined}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            onBlur={() => {
              const normalized = normalizeProviderBaseUrl(baseUrl);
              if (normalized !== baseUrl) onBaseUrlChange(normalized);
            }}
            className="theme-input-surface provider-input provider-input-mono"
            placeholder={activeMode.baseUrlPlaceholder}
            aria-label="Provider Base URL"
            spellCheck={false}
          />
          {connectionLocked && (
            <span id="provider-route-hint" className="provider-field-hint">
              {gatewayBlocked ? "请用原生配置编辑地址和请求头，缺少连接地址时无法切换到统一网关。" : "路由不明确，请在原生配置中修改地址和请求头。"}
            </span>
          )}
        </label>

        <div className="provider-field">
          <label className="provider-field-label" htmlFor="provider-api-key-input">
            <span>{activeMode.value === "gateway" ? "网关密钥" : "API Key"}</span>
          </label>
          <div className="provider-key-action-row">
            <div className="provider-secret-wrap min-w-0 flex-1">
              <input
                id="provider-api-key-input"
                type={showSecret ? "text" : "password"}
                value={secret}
                onChange={(e) => onSecretChange(e.target.value)}
                onFocus={() => { if (secret === MASKED_SECRET_PLACEHOLDER) onSecretChange(""); }}
                className="theme-input-surface provider-input provider-input-mono"
                autoComplete="off"
                placeholder={mode === "edit" ? "已加密保存（留空保持不变）" : activeMode.secretPlaceholder}
                aria-label="Provider API Key"
                aria-describedby={mode === "edit" && !hasSecret && !connectionLocked ? "provider-preview-hint" : undefined}
              />
              <button
                type="button"
                className="provider-secret-toggle"
                onClick={() => setShowSecret((v) => !v)}
                aria-label={showSecret ? "隐藏 API Key" : "查看 API Key"}
              >
                {showSecret ? <EyeSlash size={16} /> : <Eye size={16} />}
              </button>
            </div>
            <button
              type="button"
              className="secondary-button !min-h-[40px] shrink-0 !px-3.5"
              onClick={onProbe}
              disabled={probing || busy || !canProbe}
            >
              {probing ? <ArrowsClockwise size={15} className="animate-spin" /> : <PlugsConnected size={15} />}
              <span>{probing ? "探测中…" : "连接并拉取模型"}</span>
            </button>
          </div>
          {mode === "edit" && !hasSecret && !connectionLocked && (
            <span id="provider-preview-hint" className="provider-field-hint">预览需重新填写密钥，直接保存可留空。</span>
          )}
        </div>
      </div>

      {probeStatus && (
        <div
          role="status"
          className={`provider-probe-banner ${probeStatus.ok ? "" : "is-error"}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className={`provider-badge-pill ${probeStatus.ok ? "is-ok" : "is-error"}`}>
              {probeStatus.ok
                ? (probeStatus.vendor === "magpie" ? `Magpie${probeStatus.version ? ` v${probeStatus.version}` : ""}` : "已连接")
                : "连接失败"}
            </span>
            <span>{probeStatus.message}</span>
          </div>
          {probeStatus.ok && discoveredModels.length > 0 && (
            <span className="provider-field-hint">
              共 {discoveredModels.length} 项{routingGroups.length > 0 ? `（含 ${routingGroups.length} 个路由组）` : ""}
            </span>
          )}
        </div>
      )}

      <div className="provider-form-grid">
        <label className="provider-field">
          <span className="provider-field-label">
            <span>名称</span>
          </span>
          <input
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            className="theme-input-surface provider-input"
            placeholder={activeMode.value === "gateway" ? "例如 Magpie" : "例如 team-provider"}
            aria-label="账号名称"
          />
        </label>

        <div className="provider-field">
          <span className="provider-field-label">
            <span>默认模型 / 路由组 ID</span>
            {defaultModel.trim() && isMagpieRoutingGroup(defaultModel) && (
              <span className="provider-badge-pill">路由组</span>
            )}
          </span>
          <div className={`provider-model-row${allCandidates.length > 0 ? " has-picker" : ""}`}>
            <input
              value={defaultModel}
              onChange={(e) => onDefaultModelChange(e.target.value)}
              className="theme-input-surface provider-input provider-input-mono"
              placeholder={activeMode.value === "gateway"
                ? "group/daily-coding 或 anthropic/claude-sonnet-4-5"
                : activeMode.value === "anthropic"
                  ? "claude-sonnet-4-5"
                  : "gpt-5"}
              aria-label="Provider 模型"
              spellCheck={false}
            />
            {allCandidates.length > 0 && (
              <SearchableSelect
                value={allCandidates.includes(defaultModel.trim()) ? defaultModel.trim() : ""}
                onChange={(id) => { if (id) onDefaultModelChange(id); }}
                options={candidateSelectOptions}
                placeholder="从列表选择路由组或模型"
                ariaLabel="Provider 模型 从列表选择"
              />
            )}
          </div>
        </div>
      </div>

      {routingGroups.length > 0 && (
        <div className="provider-field">
          <span className="provider-field-label">快速选择 Magpie 路由组</span>
          <div className="provider-model-chips">
            {routingGroups.slice(0, 8).map((groupId) => (
              <button
                key={groupId}
                type="button"
                className={`provider-model-chip ${defaultModel.trim() === groupId ? "is-active" : ""}`}
                onClick={() => onDefaultModelChange(groupId)}
              >
                <span>{groupId}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="provider-field">
        <div className="flex flex-wrap items-center justify-start gap-4">
          <span className="provider-field-label">可用模型范围</span>
          <div className="provider-segmented" role="group" aria-label="可用模型范围">
            <button
              type="button"
              className="provider-segmented-btn"
              aria-pressed={modelSelectionMode === "all_discovered"}
              onClick={() => onModelSelectionModeChange("all_discovered")}
            >
              全部同步模型
            </button>
            <button
              type="button"
              className="provider-segmented-btn"
              aria-pressed={modelSelectionMode === "allowlist"}
              onClick={() => onModelSelectionModeChange("allowlist")}
            >
              仅启用已选模型（{enabledModels.length}）
            </button>
          </div>
        </div>

        {modelSelectionMode === "allowlist" && (
          <div className="provider-allowlist-box">
            <div className="provider-allowlist-toolbar">
              <div className="min-w-[240px] flex-1">
                <SearchableMultiSelect
                  value={enabledModels}
                  onChange={onEnabledModelsChange}
                  options={candidateSelectOptions}
                  placeholder={allCandidates.length > 0 ? "搜索并多选路由组或模型…" : "请先拉取模型或手动添加"}
                  ariaLabel="选择启用的模型与路由组"
                  className="w-full [&>button]:min-h-[40px] [&>button]:w-full [&>button]:rounded-xl [&>button]:text-[13px]"
                />
              </div>
              {allCandidates.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className="secondary-button !min-h-[36px] !px-3 !text-[12px]"
                    onClick={() => onEnabledModelsChange([...allCandidates])}
                    disabled={enabledModels.length === allCandidates.length}
                  >
                    全选（{allCandidates.length}）
                  </button>
                  {routingGroups.length > 0 && (
                    <button
                      type="button"
                      className="secondary-button !min-h-[36px] !px-3 !text-[12px]"
                      onClick={() => onEnabledModelsChange([...routingGroups])}
                    >
                      仅选路由组（{routingGroups.length}）
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary-button !min-h-[36px] !px-3 !text-[12px]"
                    onClick={() => onEnabledModelsChange(allCandidates.filter((id) => !enabledModels.includes(id)))}
                  >
                    反选
                  </button>
                  <button
                    type="button"
                    className="secondary-button !min-h-[36px] !px-3 !text-[12px]"
                    onClick={() => onEnabledModelsChange([])}
                    disabled={enabledModels.length === 0}
                  >
                    全不选
                  </button>
                </div>
              )}
            </div>

            {enabledModels.length > 0 ? (
              <div className="provider-selected-chips" aria-label="已启用的模型与路由组">
                {enabledModels.map((id) => (
                  <span key={id} className="provider-selected-chip" title={id}>
                    <span className="truncate font-mono">{formatModelOptionLabel(id)}</span>
                    <button
                      type="button"
                      className="provider-selected-chip-remove"
                      onClick={() => toggleEnabledModel(id)}
                      aria-label={`移除 ${id}`}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="provider-field-hint">
                {allCandidates.length > 0
                  ? "当前未选模型，请从上方下拉框搜索多选或点击快捷选择。"
                  : "点击「连接并拉取模型」同步目录，或在下方手动添加模型 ID。"}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <input
                value={manualModelInput}
                onChange={(e) => setManualModelInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualModel(); } }}
                className="theme-input-surface provider-input provider-input-mono flex-1"
                placeholder="手动添加自定义模型或路由组 ID"
                aria-label="手动添加模型 ID"
                spellCheck={false}
              />
              <button type="button" className="secondary-button !min-h-[40px] !px-3" onClick={addManualModel}>
                <Plus size={14} /> 添加
              </button>
            </div>
          </div>
        )}
      </div>

      <details className="provider-advanced">
        <summary>
          <CaretRight size={13} />
          <span>高级设置（并发配额、协议与请求头）</span>
        </summary>
        <div className="flex flex-col gap-4">
          <div className="provider-form-grid">
            <label className="provider-field">
              <span className="provider-field-label">并发上限</span>
              <input
                type="number"
                min={0}
                max={CREDENTIAL_CONCURRENCY_MAX}
                value={maxConcurrent}
                onChange={(e) => onMaxConcurrentChange(e.target.value)}
                className="theme-input-surface provider-input"
                placeholder="不限制"
                aria-label="并发上限"
                aria-invalid={!concurrencyValid}
              />
            </label>

            {!actorProjectId && projects.length > 0 && (
              <div className="provider-field">
                <span className="provider-field-label">作用域</span>
                <SearchableSelect
                  value={projectId}
                  onChange={onProjectIdChange}
                  options={[
                    { value: "", label: "全局（全部项目可用）" },
                    ...projects.map((project) => ({ value: project.id, label: `仅项目：${project.name}` })),
                  ]}
                  placeholder="全局（全部项目可用）"
                  ariaLabel="凭据作用域"
                />
              </div>
            )}

            {activeMode.value === "openai" && (
              <div className="provider-field">
                <span className="provider-field-label">OpenAI 协议偏好</span>
                <SearchableSelect
                  value={wireProtocol}
                  onChange={onWireProtocolChange}
                  options={WIRE_PROTOCOL_OPTIONS}
                  placeholder="自动选择"
                  ariaLabel="OpenAI 协议偏好"
                />
              </div>
            )}

            <div className="provider-field">
              <span className="provider-field-label">默认推理档位</span>
              <SearchableSelect
                value={reasoning}
                onChange={onReasoningChange}
                options={REASONING_OPTIONS}
                placeholder="不指定"
                ariaLabel="默认推理档位"
              />
            </div>

            <label className="provider-field">
              <span className="provider-field-label">上下文窗口覆盖（Tokens）</span>
              <input
                type="number"
                value={contextWindowTokens}
                onChange={(e) => onContextWindowTokensChange(e.target.value)}
                className="theme-input-surface provider-input"
                placeholder="留空则使用网关返回的上下文窗口"
                aria-label="上下文窗口覆盖"
                aria-invalid={!contextValid}
              />
            </label>
          </div>

          <ModelConcurrencyFields
            rows={modelConcurrency}
            modelOptions={allCandidates}
            onChange={onModelConcurrencyChange}
          />

          <label className="provider-field">
            <span className="provider-field-label">自定义请求头 JSON（可选）</span>
            <textarea
              value={customHeadersJson}
              disabled={connectionLocked}
              aria-describedby={connectionLocked ? "provider-route-hint" : undefined}
              onChange={(e) => onCustomHeadersJsonChange(e.target.value)}
              rows={3}
              className="theme-input-surface provider-input provider-input-mono"
              placeholder='例如 {"x-client-tag": "deepsonar"}'
              aria-label="自定义请求头 JSON"
              spellCheck={false}
            />
            {!headersValidation.ok && (
              <p className="provider-field-hint text-red-400">JSON 对象格式无效：{headersValidation.error}</p>
            )}
          </label>
        </div>
      </details>

      <div className="provider-actions-bar">
        <button
          type="button"
          onClick={onSubmit}
          disabled={busy || !canSubmit}
          className="primary-button !min-h-[40px] !px-5"
        >
          {busy ? "保存中…" : (submitLabel ?? (mode === "create" ? "保存连接" : "保存修改"))}
        </button>
        {onCancel && (
          <button
            type="button"
            className="secondary-button !min-h-[40px] !px-4"
            onClick={onCancel}
            disabled={busy}
          >
            取消
          </button>
        )}
        {!hasModel && (
          <span className="provider-field-hint">
            提示：保存后将自动探测连接并同步模型列表；也可先点击「连接并拉取模型」指定默认路由组或模型。
          </span>
        )}
      </div>
    </div>
  );
}

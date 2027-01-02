import { buildRepairFeedback, isCurrentAgentCli } from "@deepsonar/shared-types";
import { providerModelBudget } from "../../provider-settings.js";
import { ModelCatalogMismatchError } from "../../provider-effective-model.js";
import { resolveCredentialModelRef, type ResolvedProviderCredential } from "../provider-adapter/resolve-credential.js";
import { descriptorsWithClientBudgets, resolveModelTokenBudget } from "../provider-adapter/model-budget.js";
import { resolveModelDescriptorCatalog, selectModelsForRequirements } from "../provider-adapter/descriptors.js";
import { admitModelAgainstCatalog } from "../provider-adapter/model-catalog-admit.js";
import { catalogHealth, modelCoolingDown, ModelCoolingDownError } from "../provider-adapter/model-catalog-health.js";
import { resolveCredentialSelectableModels } from "../provider-adapter/unified-gateway.js";

/** Structured fail-closed when model is outside eligible catalog SSOT (#632). */
function throwModelCapabilityMismatch(selectedModel: string, eligibleModelIds: string[]): never {
  const admitted = admitModelAgainstCatalog({
    resolvedModel: selectedModel,
    catalogJson: eligibleModelIds.length > 0 ? eligibleModelIds : ["__empty_eligible__"],
    allowPassthrough: false,
    operation: "resolve_role_runtime_model_requirements",
    modelSourceHint: "hub",
    emphasizePassthrough: true,
  });
  if (!admitted.ok) {
    throw new ModelCatalogMismatchError(
      `模型 ${selectedModel} 不满足 Provider capability requirements / 不在账号已配置模型名单`,
      admitted.resolved,
      eligibleModelIds,
      {
        ...admitted.repair,
        message: `模型 ${selectedModel} 不满足 Provider capability requirements / 不在账号已配置模型名单`,
      },
      admitted.code,
    );
  }
  const repair = buildRepairFeedback({
    category: "model_correctable",
    code: "model_passthrough_disabled",
    operation: "resolve_role_runtime_model_requirements",
    path: "model_ref",
    message: `模型 ${selectedModel} 不满足 Provider capability requirements / 不在账号已配置模型名单`,
    expected: { kind: "catalog_model_id", sample: eligibleModelIds.slice(0, 12) },
    observed_shape: { resolved_model: selectedModel, eligible: false },
    next_action: "select_catalog_model_id_or_enable_emergency_passthrough",
  });
  throw new ModelCatalogMismatchError(repair.message, selectedModel, eligibleModelIds, repair, "model_passthrough_disabled");
}


/** Shared by candidate capacity evaluation and final snapshot materialization. */
export function selectCredentialSnapshotModel(input: {
  credential: ResolvedProviderCredential;
  agentCli?: string | null;
  modelRef?: string | null;
  explicitModelRef?: string | null;
  fallbackModelRefs?: readonly string[];
  preflightModel?: string | null;
  modelRequirements?: Record<string, unknown> | null;
  allowPassthrough?: boolean;
  contextWindowTokens?: unknown;
  contextSource?: "job" | "role_config";
}): string | null {
  const { credential } = input;
  const agentCli = (isCurrentAgentCli(input.agentCli) ? input.agentCli : null)
    ?? credential.resolved_agent_cli
    ?? (isCurrentAgentCli(credential.agent_cli) ? credential.agent_cli : "pi");
  const settingsConfig = credential.settings_config_json;
  const requestedModelRef = input.explicitModelRef;
  let selectedModel = input.modelRef ?? null;
  const account = {
    provider: credential.provider,
    agentCli: credential.agent_cli,
    effectiveAgentCli: agentCli,
    publicMetadata: credential.public_metadata_json,
    settingsConfig,
  };
  const configuredModelIds = resolveCredentialSelectableModels({ ...account, modelCatalog: credential.model_catalog_json });
  const normalizeRef = (ref: string): string | null => {
    const trimmed = ref.trim();
    if (configuredModelIds.includes(trimmed)) return trimmed;
    return resolveCredentialModelRef(settingsConfig, agentCli, trimmed);
  };
  if (!selectedModel && input.preflightModel) {
    // 计划重验只能选原上游模型。原生备选引用仍须保留路由，不能把同名模型交给 CLI 猜测。
    selectedModel = input.fallbackModelRefs?.find(ref => normalizeRef(ref) === input.preflightModel) ?? input.preflightModel;
  }
  const resolvedSelection = selectedModel ? normalizeRef(selectedModel) : null;
  // 已冷却的显式模型无需解析预算；同名 Pi 路由可能尚不能唯一确定。
  if (requestedModelRef && resolvedSelection && modelCoolingDown(credential.id, resolvedSelection)) {
    throw new ModelCoolingDownError(requestedModelRef);
  }
  const budgetInputs: { roleContextWindowTokens: unknown; contextSource: "job" | "role_config" } = {
    roleContextWindowTokens: input.contextWindowTokens,
    contextSource: input.contextSource ?? "role_config",
  };
  const catalog = descriptorsWithClientBudgets({
    descriptors: resolveModelDescriptorCatalog({
      provider: String(credential.provider ?? ""),
      catalogJson: configuredModelIds,
      catalogRevision: typeof credential.model_catalog_fetched_at === "string"
        ? credential.model_catalog_fetched_at
        : `credential:${String(credential.id)}`,
      compatibleAgentClis: agentCli === "pi" || agentCli === "dsh" ? [agentCli] : undefined,
    }),
    budgetForModel: (model) => model === resolvedSelection
      ? providerModelBudget({ agentCli, model: selectedModel, settingsConfig,
          credentialProvider: String(credential.provider), catalogJson: credential.model_catalog_json, ...budgetInputs })
      // An unselected bare id may exist on multiple Pi routes. Its observed
      // declarations can filter candidates, but must not choose a native route.
      : resolveModelTokenBudget({ provider: String(credential.provider), modelId: model,
          catalogJson: credential.model_catalog_json, ...budgetInputs,
          credentialContextWindowTokens: settingsConfig && typeof settingsConfig === "object"
            ? (settingsConfig as Record<string, unknown>).context_window_tokens : null }),
  });
  // #697: RoleConfig.allow_model_catalog_passthrough no longer authorizes; only
  // platform env + admin project Agent allowlist (#679 deviation 1 item 3).
  const allowPassthrough = input.allowPassthrough === true;
  const requirements = input.modelRequirements && typeof input.modelRequirements === "object"
    ? input.modelRequirements
    : null;
  const requirementsRecord = requirements ?? {};
  const normalizedRequirements = {
    agent_cli: agentCli === "pi" || agentCli === "dsh" ? agentCli : undefined,
    min_context_window: typeof requirementsRecord.min_context_window === "number"
      ? requirementsRecord.min_context_window
      : typeof requirementsRecord.context_window_tokens === "number" ? requirementsRecord.context_window_tokens : undefined,
    require_tools: requirementsRecord.require_tools === true || requirementsRecord.supports_tools === true ? true : undefined,
    require_streaming: requirementsRecord.require_streaming === true || requirementsRecord.supports_streaming === true ? true : undefined,
    require_structured_output: requirementsRecord.require_structured_output === true || requirementsRecord.supports_structured_output === true ? true : undefined,
    reasoning_effort: typeof requirementsRecord.reasoning_effort === "string" ? requirementsRecord.reasoning_effort : undefined,
    max_input_cost_per_1m_usd: typeof requirementsRecord.max_input_cost_per_1m_usd === "number"
      ? requirementsRecord.max_input_cost_per_1m_usd
      : typeof requirementsRecord.max_input_cost_per_million === "number" ? requirementsRecord.max_input_cost_per_million : undefined,
    max_output_cost_per_1m_usd: typeof requirementsRecord.max_output_cost_per_1m_usd === "number"
      ? requirementsRecord.max_output_cost_per_1m_usd
      : typeof requirementsRecord.max_output_cost_per_million === "number" ? requirementsRecord.max_output_cost_per_million : undefined,
    allow_unverified: requirementsRecord.allow_unverified === true,
    allow_passthrough: allowPassthrough || requirementsRecord.allow_passthrough === true,
  } as never;
  // 账号显式配置独立于发现缓存。只有依赖发现结果的模型才受其新鲜度限制。
  const health = catalogHealth(credential.health_status, credential.model_catalog_fetched_at);
  if (health !== "verified") {
    const declared = new Set(resolveCredentialSelectableModels(account));
    for (const model of catalog) {
      if (!declared.has(model.model_id)) model.health_status = health;
    }
  }
  const available = catalog.filter(model => !modelCoolingDown(credential.id, model.model_id));
  const eligible = selectModelsForRequirements(available, normalizedRequirements);
  const eligibleIds = new Set(eligible.map((row) => row.model_id));
  const isEligibleModelRef = (ref: string) => {
    const id = normalizeRef(ref);
    const descriptor = catalog.find((row) => row.model_id === id);
    if (!descriptor) return false;
    const budget = providerModelBudget({ agentCli, model: ref, settingsConfig,
      credentialProvider: String(credential.provider), catalogJson: credential.model_catalog_json, ...budgetInputs });
    return selectModelsForRequirements(descriptorsWithClientBudgets({ descriptors: [descriptor], budgetForModel: () => budget }), normalizedRequirements).length > 0;
  };
  const fallbackModelRef = () => (input.fallbackModelRefs ?? []).find(ref => {
    const id = normalizeRef(ref);
    return id && !modelCoolingDown(credential.id, id) && isEligibleModelRef(ref);
  });
  const firstAvailable = configuredModelIds.find(id => !modelCoolingDown(credential.id, id));
  if (!selectedModel) selectedModel = fallbackModelRef() ?? null;
  if (!selectedModel && requirements && eligible.length > 0) selectedModel = eligible[0]!.model_id;
  // Prefer first account-configured model when RoleConfig/project default is empty (#679).
  if (!selectedModel && configuredModelIds.length > 0) {
    if (!firstAvailable) throw new ModelCoolingDownError(configuredModelIds[0]!);
    selectedModel = firstAvailable;
  }
  if (selectedModel && catalog.length > 0 && !allowPassthrough && !isEligibleModelRef(selectedModel)) {
    if (requestedModelRef) {
      throwModelCapabilityMismatch(selectedModel, [...eligibleIds]);
    }
    const fallback = fallbackModelRef();
    if (fallback) selectedModel = fallback;
    // 只在引用未配置时采用账号缺省。原生路由的能力不满足时，不能静默改成其他模型。
    else if (firstAvailable && (!resolvedSelection || !configuredModelIds.includes(resolvedSelection))) {
      selectedModel = firstAvailable;
    }
  }
  if (requirements && selectedModel && !allowPassthrough && !isEligibleModelRef(selectedModel)) {
    throwModelCapabilityMismatch(selectedModel, [...eligibleIds]);
  }
  if (selectedModel && modelCoolingDown(credential.id, normalizeRef(selectedModel) ?? selectedModel)) {
    throw new ModelCoolingDownError(selectedModel);
  }
  return selectedModel;
}

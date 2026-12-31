import { ProjectCredentialRepairLinks } from "./components/ProjectCredentialRepairLinks";
import { CliIcon } from "./components/CliBadge";
import { useEffect, useState } from "react";
import { ArrowsClockwise, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import {
  api,
  type CredentialImpact,
  type Project,
  type ProviderAccountCatalogItemView,
  type ProviderCredential,
} from "./api";
import {
  CredentialConfigEditor,
  effectiveEditorSecret,
  parseContextWindowTokens,
  parseCredentialConcurrency,
  resolveCredentialBaseUrl,
  type ModelSelectionMode,
  type ProbeStatusSummary,
  type ProviderMode,
} from "./CredentialConfigEditor";
import { credentialConnectionProfile, patchCredentialConnection } from "./credential-config-settings";
import { ApiRequestError } from "./login-error";
import { useOperationFeedback } from "./use-operation-feedback";
import { FeedbackNotice } from "./FeedbackNotice";
import { useConfirmDialog } from "./components/ConfirmDialog";
import {
  compatibleClisForCredentialView,
  healthStatusLabel,
  isMagpieRoutingGroup,
  modelIds,
  normalizeProviderBaseUrl,
  providerDisplayLabel,
  sameLast4CredentialCount,
  sortModelsWithGroupsFirst,
} from "./provider-account-helpers";
import {
  formatActiveConcurrencyQuota,
  modelConcurrencyDraftFromMetadata,
  parseModelConcurrencyDraft,
  type ModelConcurrencyDraftRow,
} from "./provider-account-concurrency";
import { formatJsonObject, validateJsonObjectText } from "./json-text";

export {
  boundCredentialLabel,
  resolvedUpstreamModel,
  roleModelLabel,
  sameLast4CredentialCount,
} from "./provider-account-helpers";

interface CredentialDraft {
  name: string;
  provider: ProviderMode;
  secret: string;
  baseUrl: string;
  defaultModel: string;
  modelSelectionMode: ModelSelectionMode;
  enabledModels: string[];
  discoveredModels: string[];
  gatewayVendor?: "magpie" | "generic";
  gatewayVersion?: string | null;
  probeStatus: ProbeStatusSummary | null;
  maxConcurrent: string;
  modelConcurrency: ModelConcurrencyDraftRow[];
  wireProtocol: string;
  contextWindowTokens: string;
  reasoning: string;
  customHeadersJson: string;
  connectionLocked?: boolean;
  projectId: string;
}

function emptyDraft(projectId: string): CredentialDraft {
  return {
    name: "",
    provider: "gateway",
    secret: "",
    baseUrl: "",
    defaultModel: "",
    modelSelectionMode: "all_discovered",
    enabledModels: [],
    discoveredModels: [],
    probeStatus: null,
    maxConcurrent: "",
    modelConcurrency: [],
    wireProtocol: "",
    contextWindowTokens: "",
    reasoning: "",
    customHeadersJson: "",
    projectId,
  };
}

function suggestNameFromProbe(baseUrl: string, vendor?: "magpie" | "generic", provider?: string): string {
  if (vendor === "magpie") return "Magpie";
  try {
    const parsed = new URL(baseUrl);
    if (parsed.hostname) return parsed.hostname;
  } catch {
    // ignore malformed URL
  }
  return provider === "anthropic" ? "Anthropic" : provider === "openai" ? "OpenAI" : "统一网关";
}

function draftFromCredential(credential: ProviderCredential): CredentialDraft {
  const meta = (credential.public_metadata_json ?? {}) as Record<string, unknown>;
  const settings = (credential.settings_config_json ?? {}) as Record<string, unknown>;
  const provider: ProviderMode = credential.provider === "anthropic" || credential.provider === "openai"
    ? credential.provider
    : "gateway";
  const discovered = Array.isArray(credential.model_catalog_json) ? credential.model_catalog_json : [];
  const enabled = Array.isArray(meta.enabled_models)
    ? meta.enabled_models.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const selectable = modelIds(credential);
  const defaultModel = typeof meta.default_model === "string" && meta.default_model.trim()
    ? meta.default_model.trim()
    : selectable[0] ?? "";
  const mode: ModelSelectionMode = meta.model_selection_mode === "allowlist"
    ? "allowlist"
    : "all_discovered";
  const connection = credentialConnectionProfile(settings, credential.agent_cli);
  const headers = connection?.profile.headers;
  const contextVal = typeof meta.context_window_tokens === "number"
    ? String(meta.context_window_tokens)
    : typeof settings.context_window_tokens === "number"
      ? String(settings.context_window_tokens)
      : "";
  const reasoning = typeof meta.reasoning === "string"
    ? meta.reasoning
    : typeof settings.reasoning === "string"
      ? settings.reasoning
      : "";
  return {
    name: credential.name,
    provider,
    secret: "",
    connectionLocked: !connection,
    baseUrl: resolveCredentialBaseUrl(connection ? credential : { public_metadata_json: meta }),
    defaultModel,
    modelSelectionMode: mode,
    enabledModels: mode === "allowlist" ? enabled : [],
    discoveredModels: sortModelsWithGroupsFirst(discovered, defaultModel),
    gatewayVendor: meta.gateway_vendor === "magpie" ? "magpie" : meta.gateway_vendor === "generic" ? "generic" : undefined,
    gatewayVersion: typeof meta.gateway_version === "string" ? meta.gateway_version : null,
    probeStatus: null,
    maxConcurrent: typeof meta.max_concurrent === "number" ? String(meta.max_concurrent) : "",
    modelConcurrency: modelConcurrencyDraftFromMetadata(meta),
    wireProtocol: typeof meta.wire_protocol === "string" ? meta.wire_protocol : "",
    contextWindowTokens: contextVal,
    reasoning,
    customHeadersJson: headers && typeof headers === "object" && !Array.isArray(headers)
      ? formatJsonObject(headers as Record<string, unknown>) : "",
    projectId: credential.project_id ?? "",
  };
}

function connectionOptions(draft: CredentialDraft) {
  const headers = validateJsonObjectText(draft.customHeadersJson);
  if (!headers.ok) throw new Error(`自定义请求头 JSON 格式无效：${headers.error}`);
  return {
    metadata: draft.provider === "openai" && draft.wireProtocol ? { wire_protocol: draft.wireProtocol } : {},
    settings_config: !headers.empty && Object.keys(headers.value).length ? { headers: headers.value } : {},
  };
}

function buildPayloadFromDraft(draft: CredentialDraft) {
  const baseUrl = normalizeProviderBaseUrl(draft.baseUrl).replace(/\/+$/u, "");
  if (draft.modelSelectionMode === "allowlist" && draft.enabledModels.length === 0) {
    throw new Error("已选择「仅启用已选模型」，请至少选择 1 个模型或路由组。");
  }
  const maxConcurrent = parseCredentialConcurrency(draft.maxConcurrent);
  const allKnownModels = sortModelsWithGroupsFirst([
    ...draft.discoveredModels,
    ...draft.enabledModels,
    draft.defaultModel,
  ]);
  const modelConcurrency = parseModelConcurrencyDraft(draft.modelConcurrency, allKnownModels);
  const contextWindowTokens = parseContextWindowTokens(draft.contextWindowTokens);
  const connection = connectionOptions(draft);

  const metadata: Record<string, unknown> = {
    ...(baseUrl ? { base_url: baseUrl } : {}),
    model_selection_mode: draft.modelSelectionMode,
    ...(draft.defaultModel.trim() ? { default_model: draft.defaultModel.trim() } : {}),
    ...(draft.modelSelectionMode === "allowlist" && draft.enabledModels.length > 0
      ? { enabled_models: draft.enabledModels }
      : {}),
    ...(draft.gatewayVendor ? { gateway_vendor: draft.gatewayVendor } : {}),
    ...(draft.gatewayVersion ? { gateway_version: draft.gatewayVersion } : {}),
    ...(maxConcurrent == null ? {} : { max_concurrent: maxConcurrent }),
    ...(modelConcurrency == null ? {} : { model_concurrency: modelConcurrency }),
    ...connection.metadata,
    ...(draft.reasoning.trim() ? { reasoning: draft.reasoning.trim() } : {}),
    ...(contextWindowTokens == null ? {} : { context_window_tokens: contextWindowTokens }),
  };

  return { metadata, settingsConfig: connection.settings_config };
}

function editErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError && error.serverMessage) return error.serverMessage;
  return error instanceof Error ? error.message : String(error);
}

function buildEditPatch(credential: ProviderCredential, draft: CredentialDraft, actorProjectId: string | null) {
  const patch: Parameters<typeof api.updateCredential>[1] = {
    name: draft.name.trim() || credential.name,
    project_id: actorProjectId ?? (draft.projectId || null),
  };
  if (draft.provider !== credential.provider) patch.provider = draft.provider;
  const initial = draftFromCredential(credential);
  const { metadata, settingsConfig } = buildPayloadFromDraft(draft);
  // 显示时推导的地址、模型和默认选项不是用户填写的覆盖值。地址来源也参与冻结指纹。
  const baseUrl = normalizeProviderBaseUrl(draft.baseUrl);
  const addressChanged = baseUrl !== initial.baseUrl;
  if (!addressChanged) {
    if (Object.hasOwn(credential.public_metadata_json, "base_url")) metadata.base_url = credential.public_metadata_json.base_url;
    else delete metadata.base_url;
  }
  for (const [key, field] of [
    ["default_model", "defaultModel"], ["model_selection_mode", "modelSelectionMode"],
    ["context_window_tokens", "contextWindowTokens"], ["reasoning", "reasoning"],
  ] as const) {
    if (draft[field] === initial[field] && !(key in credential.public_metadata_json)) delete metadata[key];
  }
  const saved = credential.public_metadata_json;
  const keys = Object.keys(metadata);
  if (keys.length !== Object.keys(saved).length || keys.some(key => JSON.stringify(metadata[key]) !== JSON.stringify(saved[key]))) {
    patch.metadata = metadata;
  }
  const headersChanged = draft.customHeadersJson !== initial.customHeadersJson;
  if (headersChanged || addressChanged) {
    const settings = patchCredentialConnection({
      settings: credential.settings_config_json ?? {}, cli: credential.agent_cli,
      baseUrl: addressChanged ? baseUrl : undefined,
      headers: headersChanged ? settingsConfig.headers ?? null : undefined,
    });
    if (settings) patch.settings_config = settings;
  }
  return patch;
}

export function ProviderAccountFlow({
  credentials,
  projects,
  onChanged,
}: {
  credentials: ProviderCredential[];
  projects: Project[];
  onChanged: () => void;
}) {
  const confirm = useConfirmDialog();
  const [catalog, setCatalog] = useState<ProviderAccountCatalogItemView[]>([]);
  const [actorProjectId, setActorProjectId] = useState<string | null>(null);
  const [projectReferences, setProjectReferences] = useState<CredentialImpact["project_references"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [syncingId, setSyncingId] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState("");
  const [createDraft, setCreateDraft] = useState<CredentialDraft>(() => emptyDraft(""));
  const [editDraft, setEditDraft] = useState<CredentialDraft>(() => emptyDraft(""));

  const llmCredentials = credentials.filter((c) => c.kind === "llm_provider");
  const isEmpty = llmCredentials.length === 0;
  const createVisible = showCreate || isEmpty;

  const { flash, clear, message, kind } = useOperationFeedback(actorProjectId ?? "global-providers");

  useEffect(() => {
    const controller = new AbortController();
    api.authMe(controller.signal).then((me) => {
      if (controller.signal.aborted) return;
      const pid = me.actor?.project_id ?? null;
      setActorProjectId(pid);
      setCreateDraft((prev) => ({ ...prev, projectId: pid ?? prev.projectId }));
    }).catch(() => { if (!controller.signal.aborted) setActorProjectId(null); });
    api.credentialProviders(controller.signal).then((list) => { if (!controller.signal.aborted) setCatalog(list); }).catch(() => { /* best-effort: fallback catalog still usable */ });
    return () => controller.abort();
  }, []);

  const probeCreateDraft = async () => {
    clear();
    const secret = effectiveEditorSecret(createDraft.secret);
    if (!secret) {
      flash("请先填写密钥再测试连接。", "error");
      return;
    }
    const baseUrl = normalizeProviderBaseUrl(createDraft.baseUrl).replace(/\/+$/u, "");
    if (baseUrl !== createDraft.baseUrl) {
      setCreateDraft((prev) => ({ ...prev, baseUrl }));
    }
    if (createDraft.provider === "gateway" && !baseUrl) {
      flash("请先填写网关地址（例如 http://127.0.0.1:3425）。", "error");
      return;
    }
    setProbing(true);
    try {
      const result = await api.credentialModelsPreview({
        provider: createDraft.provider,
        secret,
        ...connectionOptions(createDraft),
        ...(baseUrl ? { base_url: baseUrl } : {}),
      });
      const ok = result.state === "verified";
      const sorted = sortModelsWithGroupsFirst(result.models ?? []);
      const firstGroup = sorted.find((id) => isMagpieRoutingGroup(id));
      const suggestedModel = firstGroup ?? sorted[0] ?? "";
      setCreateDraft((prev) => ({
        ...prev,
        baseUrl,
        name: prev.name.trim() || suggestNameFromProbe(baseUrl, result.gateway_vendor, prev.provider),
        discoveredModels: sorted,
        enabledModels: prev.enabledModels,
        defaultModel: prev.defaultModel.trim() || suggestedModel,
        gatewayVendor: result.gateway_vendor ?? prev.gatewayVendor,
        gatewayVersion: result.gateway_version ?? prev.gatewayVersion,
        probeStatus: {
          ok,
          vendor: result.gateway_vendor,
          version: result.gateway_version,
          message: ok
            ? `已拉取 ${sorted.length} 个模型${firstGroup ? `，推荐路由组：${firstGroup}` : ""}`
            : (result.detail ?? "无法获取模型目录，请检查网关地址与密钥"),
        },
      }));
      if (!ok) flash(result.detail ?? "连接探测失败，请检查地址与密钥。", "error");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setCreateDraft((prev) => ({ ...prev, probeStatus: { ok: false, message: msg } }));
      flash(msg, "error");
    } finally {
      setProbing(false);
    }
  };

  const probeEditDraft = async () => {
    clear();
    const secret = effectiveEditorSecret(editDraft.secret);
    if (!secret) return;
    const baseUrl = normalizeProviderBaseUrl(editDraft.baseUrl);
    setProbing(true);
    try {
      const result = await api.credentialModelsPreview({
        provider: editDraft.provider,
        secret,
        ...connectionOptions(editDraft),
        ...(baseUrl ? { base_url: baseUrl } : {}),
      });
      const ok = result.state === "verified";
      const sorted = sortModelsWithGroupsFirst(result.models ?? [], editDraft.defaultModel);
      setEditDraft((prev) => prev !== editDraft ? prev : ({
        ...prev,
        baseUrl,
        discoveredModels: sorted,
        gatewayVendor: result.gateway_vendor ?? prev.gatewayVendor,
        gatewayVersion: result.gateway_version ?? prev.gatewayVersion,
        probeStatus: {
          ok,
          vendor: result.gateway_vendor,
          version: result.gateway_version,
          message: ok
            ? `已拉取 ${sorted.length} 个模型`
            : (result.detail ?? "预览失败，请检查连接或密钥"),
        },
      }));
    } catch (error) {
      const msg = editErrorMessage(error);
      setEditDraft((prev) => prev !== editDraft ? prev : { ...prev, probeStatus: { ok: false, message: msg } });
    } finally {
      setProbing(false);
    }
  };

  const createAccount = async () => {
    clear();
    setProjectReferences(null);
    const secret = effectiveEditorSecret(createDraft.secret);
    if (!secret) {
      flash("请填写网关密钥或 API Key。", "error");
      return;
    }
    if (actorProjectId && createDraft.projectId && createDraft.projectId !== actorProjectId) {
      flash("项目作用域账号只能在本项目内创建 Provider 凭据。", "error");
      return;
    }
    let payload: { metadata: Record<string, unknown>; settingsConfig: Record<string, unknown> };
    try {
      payload = buildPayloadFromDraft(createDraft);
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error), "error");
      return;
    }
    setBusy(true);
    try {
      const created = await api.createCredential({
        name: createDraft.name.trim() || suggestNameFromProbe(createDraft.baseUrl, createDraft.gatewayVendor, createDraft.provider),
        kind: "llm_provider",
        provider: createDraft.provider,
        secret,
        project_id: actorProjectId ?? (createDraft.projectId || null),
        agent_cli: null,
        metadata: payload.metadata,
        settings_config: payload.settingsConfig,
        meta: {},
      });
      setCreateDraft(emptyDraft(actorProjectId ?? ""));
      setShowCreate(false);
      onChanged();
      setSyncingId(created.id);
      try {
        const health = await api.testCredential(created.id);
        if (health.ok) {
          flash(`连接已保存：${health.detail}`);
        } else {
          flash(`连接已保存，但探测失败：${health.detail}${health.category ? `（${health.category}）` : ""}`, "error");
        }
      } catch (healthError) {
        flash(`连接已保存，但自动测试失败：${String(healthError)}`, "error");
      } finally {
        setSyncingId("");
        onChanged();
      }
    } catch (error) {
      flash(String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const saveEditAccount = async (credential: ProviderCredential) => {
    clear();
    setProjectReferences(null);
    setBusy(true);
    try {
      await api.updateCredential(credential.id, buildEditPatch(credential, editDraft, actorProjectId));
      const newSecret = effectiveEditorSecret(editDraft.secret);
      if (newSecret) {
        try {
          await api.rotateCredential(credential.id, newSecret);
        } catch (error) {
          onChanged();
          flash(`配置已保存，但密钥更新失败：${editErrorMessage(error)}`, "error");
          return;
        }
      }
      setEditingId("");
      onChanged();
      setSyncingId(credential.id);
      try {
        const health = await api.testCredential(credential.id);
        if (health.ok) flash(`修改已保存：${health.detail}`);
        else flash(`修改已保存，但连接探测失败：${health.detail}`, "error");
      } catch (error) {
        flash(`修改已保存，但连接探测失败：${editErrorMessage(error)}`, "error");
      } finally {
        setSyncingId("");
        onChanged();
      }
    } catch (error) {
      flash(editErrorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const syncCredential = async (credential: ProviderCredential) => {
    clear();
    setProjectReferences(null);
    setSyncingId(credential.id);
    try {
      const result = await api.testCredential(credential.id);
      if (result.ok) flash(`同步完成：${result.detail}`);
      else flash(`连接失败：${result.detail}${result.category ? `（${result.category}）` : ""}`, "error");
      onChanged();
    } catch (error) {
      flash(String(error), "error");
    } finally {
      setSyncingId("");
    }
  };

  const deleteAccount = async (credential: ProviderCredential) => {
    clear();
    setProjectReferences(null);
    setBusy(true);
    try {
      const liveImpact = await api.credentialImpact(credential.id);
      const pending = liveImpact.jobs.pending_unclaimed.count;
      const active = liveImpact.jobs.active_frozen.count;
      const recoverable = liveImpact.jobs.recoverable.count;
      const activeScans = liveImpact.scans.active.count;
      if (pending > 0 || active > 0) {
        flash(`无法删除「${credential.name}」：仍有 ${pending} 个待领取 Job、${active} 个运行中/冻结 Job。请等待结束或取消后再删。`, "error");
        return;
      }
      if (activeScans > 0) {
        flash(`无法删除「${credential.name}」：仍有 ${activeScans} 个进行中的镜像准入扫描引用该凭据。`, "error");
        return;
      }
      const projectRefs = liveImpact.project_references.items;
      const projectRefCount = liveImpact.project_references.count;
      if (projectRefCount > 0) {
        setProjectReferences(liveImpact.project_references);
        const names = projectRefs
          .slice(0, 3)
          .map((ref) => `${ref.project_name ?? ref.project_id}${ref.default ? "（默认凭据）" : "（启用凭据）"}`)
          .join("、");
        flash(
          `无法删除「${credential.name}」：${projectRefCount} 个可见项目仍引用该凭据（${names}`
          + `${projectRefCount > 3 ? " 等" : ""}）。请先在项目 Agent 设置中移除或替换引用，再删除；`
          + `如需禁用全部凭据，保留显式空白名单，不要删除白名单键扩大授权。`,
          "error",
        );
        return;
      }
      const historical = liveImpact.jobs.terminal_historical.count;
      const confirmed = await confirm({
        title: `删除连接「${credential.name}」？`,
        description: [
          "将永久删除该 Provider 凭据及其加密密钥，不可撤销。",
          recoverable > 0 ? `有 ${recoverable} 条可恢复历史，删除后不能再按原快照 resume。` : "",
          historical > 0 ? `${historical} 条历史 Job 快照会保留，不会被改写。` : "",
        ].filter(Boolean).join("\n"),
        confirmLabel: "删除连接",
        tone: "danger",
      });
      if (!confirmed) return;
      await api.deleteCredential(credential.id);
      if (editingId === credential.id) setEditingId("");
      flash(`已删除「${credential.name}」。`);
      onChanged();
    } catch (error) {
      flash(String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="provider-page" aria-label="Provider 连接管理">
      <div className="provider-page-header">
        <div>
          <h2 className="provider-page-title">模型网关与 Provider</h2>
        </div>
        {!isEmpty && (
          <button
            type="button"
            className="primary-button !min-h-[38px] !px-4"
            onClick={() => {
              setEditingId("");
              setShowCreate((prev) => !prev);
            }}
          >
            <Plus size={15} />
            <span>{showCreate ? "收起新建" : "添加连接"}</span>
          </button>
        )}
      </div>

      <FeedbackNotice message={message} kind={kind} onDismiss={() => { clear(); setProjectReferences(null); }} />
      {projectReferences && <ProjectCredentialRepairLinks references={projectReferences} />}

      {createVisible && (
        <div className="provider-surface">
          <div className="provider-surface-head">
            <h3>{isEmpty ? "连接模型网关" : "添加新连接"}</h3>
          </div>
          <CredentialConfigEditor
            mode="create"
            name={createDraft.name}
            onNameChange={(name) => setCreateDraft((prev) => ({ ...prev, name }))}
            provider={createDraft.provider}
            onProviderChange={(provider) => setCreateDraft((prev) => ({ ...prev, provider, probeStatus: null }))}
            projectId={createDraft.projectId}
            onProjectIdChange={(projectId) => setCreateDraft((prev) => ({ ...prev, projectId }))}
            projects={projects}
            actorProjectId={actorProjectId}
            providerCatalog={catalog}
            secret={createDraft.secret}
            onSecretChange={(secret) => setCreateDraft((prev) => ({ ...prev, secret }))}
            baseUrl={createDraft.baseUrl}
            onBaseUrlChange={(baseUrl) => setCreateDraft((prev) => ({ ...prev, baseUrl }))}
            defaultModel={createDraft.defaultModel}
            onDefaultModelChange={(defaultModel) => setCreateDraft((prev) => ({ ...prev, defaultModel }))}
            modelSelectionMode={createDraft.modelSelectionMode}
            onModelSelectionModeChange={(modelSelectionMode) => setCreateDraft((prev) => ({ ...prev, modelSelectionMode }))}
            enabledModels={createDraft.enabledModels}
            onEnabledModelsChange={(enabledModels) => setCreateDraft((prev) => ({ ...prev, enabledModels }))}
            discoveredModels={createDraft.discoveredModels}
            probeStatus={createDraft.probeStatus}
            probing={probing}
            onProbe={() => void probeCreateDraft()}
            maxConcurrent={createDraft.maxConcurrent}
            onMaxConcurrentChange={(maxConcurrent) => setCreateDraft((prev) => ({ ...prev, maxConcurrent }))}
            modelConcurrency={createDraft.modelConcurrency}
            onModelConcurrencyChange={(modelConcurrency) => setCreateDraft((prev) => ({ ...prev, modelConcurrency }))}
            wireProtocol={createDraft.wireProtocol}
            onWireProtocolChange={(wireProtocol) => setCreateDraft((prev) => ({ ...prev, wireProtocol }))}
            contextWindowTokens={createDraft.contextWindowTokens}
            onContextWindowTokensChange={(contextWindowTokens) => setCreateDraft((prev) => ({ ...prev, contextWindowTokens }))}
            reasoning={createDraft.reasoning}
            onReasoningChange={(reasoning) => setCreateDraft((prev) => ({ ...prev, reasoning }))}
            customHeadersJson={createDraft.customHeadersJson}
            onCustomHeadersJsonChange={(customHeadersJson) => setCreateDraft((prev) => ({ ...prev, customHeadersJson }))}
            onSubmit={() => void createAccount()}
            onCancel={isEmpty ? undefined : () => setShowCreate(false)}
            busy={busy}
            submitLabel="保存并测试连接"
          />
        </div>
      )}

      {llmCredentials.length > 0 && (
        <div className="provider-surface">
          <div className="provider-surface-head">
            <h3>已保存的连接（{llmCredentials.length}）</h3>
          </div>
          <div className="provider-list" role="list">
            {llmCredentials.map((credential) => {
              const editing = editingId === credential.id;
              const syncing = syncingId === credential.id;
              const clis = compatibleClisForCredentialView(credential);
              const models = modelIds(credential);
              const meta = (credential.public_metadata_json ?? {}) as Record<string, unknown>;
              const defaultModel = typeof meta.default_model === "string" && meta.default_model.trim()
                ? meta.default_model.trim()
                : models[0] ?? "";
              const sameLast4Count = sameLast4CredentialCount(credential, llmCredentials);
              const projectName = credential.project_id
                ? projects.find((project) => project.id === credential.project_id)?.name ?? `#${credential.project_id.slice(0, 8)}`
                : null;
              return (
                <div key={credential.id} role="listitem" className={`provider-row ${editing ? "is-editing" : ""}`}>
                  <div className="provider-row-main">
                    <div className="provider-row-info">
                      <span
                        className={`provider-dot ${credential.health?.status ?? "unknown"}`}
                        aria-label={`连接状态：${healthStatusLabel(credential.health?.status)}`}
                      />
                      <div className="provider-row-copy">
                        <div className="provider-row-title-line">
                          <strong>{credential.name}</strong>
                          <span className="provider-badge-pill">{providerDisplayLabel(credential)}</span>
                          {defaultModel && (
                            <span className="provider-badge-pill is-muted font-mono">
                              {defaultModel}{isMagpieRoutingGroup(defaultModel) ? " · 路由组" : ""}
                            </span>
                          )}
                          {credential.scope === "project" && (
                            <span className="provider-badge-pill is-muted">项目 {projectName}</span>
                          )}
                        </div>
                        <div className="provider-row-meta">
                          <span>连接：{healthStatusLabel(credential.health?.status)}</span>
                          <span>可用模型：{models.length} 项</span>
                          <span>占用：{formatActiveConcurrencyQuota(credential)}</span>
                          <span className="font-mono">····{credential.last4}</span>
                          {sameLast4Count > 1 && <span className="text-amber-400">同末四位 {sameLast4Count} 个</span>}
                          <span className="provider-row-clis" aria-label="兼容 CLI">
                            {clis.map((cli) => (
                              <span key={cli} className="inline-flex items-center gap-1">
                                <CliIcon cli={cli} />
                                <span>{cli === "pi" ? "Pi" : "DSH"}</span>
                              </span>
                            ))}
                          </span>
                        </div>
                        {credential.health?.status === "error" && credential.health.detail && (
                          <div className="provider-field-hint text-red-400">{credential.health.detail}</div>
                        )}
                      </div>
                    </div>

                    <div className="provider-row-actions">
                      <button
                        type="button"
                        className="secondary-button !min-h-[34px] !px-3 !text-[12px]"
                        onClick={() => void syncCredential(credential)}
                        disabled={syncing || busy}
                      >
                        <ArrowsClockwise size={14} className={syncing ? "animate-spin" : ""} />
                        <span>{syncing ? "同步中…" : "测试并同步"}</span>
                      </button>
                      <button
                        type="button"
                        className="secondary-button !min-h-[34px] !px-3 !text-[12px]"
                        onClick={() => {
                          setShowCreate(false);
                          setProjectReferences(null);
                          if (editing) {
                            setEditingId("");
                            return;
                          }
                          setEditDraft(draftFromCredential(credential));
                          setEditingId(credential.id);
                        }}
                      >
                        <PencilSimple size={14} />
                        <span>{editing ? "收起" : "编辑"}</span>
                      </button>
                      <button
                        type="button"
                        className="secondary-button !min-h-[34px] !px-3 !text-[12px] text-red-400"
                        onClick={() => void deleteAccount(credential)}
                        disabled={busy || syncing}
                      >
                        <Trash size={14} />
                        <span>删除</span>
                      </button>
                    </div>
                  </div>

                  {editing && (
                    <div className="provider-row-editor">
                      <CredentialConfigEditor
                        mode="edit"
                        name={editDraft.name}
                        onNameChange={(name) => setEditDraft((prev) => ({ ...prev, name }))}
                        provider={editDraft.provider}
                        onProviderChange={(provider) => setEditDraft((prev) => ({ ...prev, provider, probeStatus: null }))}
                        projectId={editDraft.projectId}
                        onProjectIdChange={(projectId) => setEditDraft((prev) => ({ ...prev, projectId }))}
                        projects={projects}
                        actorProjectId={actorProjectId}
                        providerCatalog={catalog}
                        secret={editDraft.secret}
                        onSecretChange={(secret) => setEditDraft((prev) => ({ ...prev, secret, probeStatus: null }))}
                        connectionLocked={editDraft.connectionLocked}
                        baseUrl={editDraft.baseUrl}
                        onBaseUrlChange={(baseUrl) => setEditDraft((prev) => ({ ...prev, baseUrl, probeStatus: null }))}
                        defaultModel={editDraft.defaultModel}
                        onDefaultModelChange={(defaultModel) => setEditDraft((prev) => ({ ...prev, defaultModel }))}
                        modelSelectionMode={editDraft.modelSelectionMode}
                        onModelSelectionModeChange={(modelSelectionMode) => setEditDraft((prev) => ({ ...prev, modelSelectionMode }))}
                        enabledModels={editDraft.enabledModels}
                        onEnabledModelsChange={(enabledModels) => setEditDraft((prev) => ({ ...prev, enabledModels }))}
                        discoveredModels={editDraft.discoveredModels}
                        probeStatus={editDraft.probeStatus}
                        probing={probing}
                        onProbe={() => void probeEditDraft()}
                        maxConcurrent={editDraft.maxConcurrent}
                        onMaxConcurrentChange={(maxConcurrent) => setEditDraft((prev) => ({ ...prev, maxConcurrent }))}
                        modelConcurrency={editDraft.modelConcurrency}
                        onModelConcurrencyChange={(modelConcurrency) => setEditDraft((prev) => ({ ...prev, modelConcurrency }))}
                        wireProtocol={editDraft.wireProtocol}
                        onWireProtocolChange={(wireProtocol) => setEditDraft((prev) => ({ ...prev, wireProtocol, probeStatus: null }))}
                        contextWindowTokens={editDraft.contextWindowTokens}
                        onContextWindowTokensChange={(contextWindowTokens) => setEditDraft((prev) => ({ ...prev, contextWindowTokens }))}
                        reasoning={editDraft.reasoning}
                        onReasoningChange={(reasoning) => setEditDraft((prev) => ({ ...prev, reasoning }))}
                        customHeadersJson={editDraft.customHeadersJson}
                        onCustomHeadersJsonChange={(customHeadersJson) => setEditDraft((prev) => ({ ...prev, customHeadersJson, probeStatus: null }))}
                        onSubmit={() => void saveEditAccount(credential)}
                        onCancel={() => setEditingId("")}
                        busy={busy}
                        submitLabel="保存修改"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

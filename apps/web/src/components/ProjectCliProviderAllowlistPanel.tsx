import { FloppyDisk } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ProjectSettings, type ProviderCredential } from "../api";
import { isCurrentAgentCli } from "@deepsonar/shared-types";
import { formatActiveConcurrencyQuota } from "../provider-account-concurrency";
import { credentialSelectionPatch, defaultCredentialCandidates, defaultCredentialUnavailable } from "../project-provider-selection";
import { HelpTip } from "../ui";
import { useOperationFeedback } from "../use-operation-feedback";
import { FeedbackNotice } from "../FeedbackNotice";
import { SearchableSelect } from "../SearchableSelect";
import { CREDENTIAL_ACCOUNT_HREF } from "../settings-tabs";
import { compatibleClisForCredentialView, modelIds, providerDisplayLabel } from "../provider-account-helpers";
import { ProjectDefaultModelSelect } from "./ProjectDefaultModelSelect";
import { CliIcon } from "./CliBadge";

const AGENT_CLIS = ["claude-code", "pi", "dsh"] as const;
type AgentCli = (typeof AGENT_CLIS)[number];

/**
 * Credential CLI compatibility (#1554):
 * - CLI-agnostic credentials (`agent_cli = null`, including unified `gateway`) serve all
 *   current CLIs compatible with their provider protocol.
 * - Explicit `agent_cli` pins remain narrowed to that single CLI; retired/unknown pins fail closed.
 */
export function compatibleAgentClisForCredential(credential: ProviderCredential): AgentCli[] {
  return compatibleClisForCredentialView(credential);
}

export function credentialSupportsCli(credential: ProviderCredential, cli: AgentCli): boolean {
  return compatibleAgentClisForCredential(credential).includes(cli);
}

export function credentialHealthMessage(credential: ProviderCredential): string {
  if (credential.provider_valid === false) return "Provider 映射待修复";
  if (credential.status !== "active") return `账号状态：${credential.status}`;
  if (credential.health?.status === "error") {
    const detail = credential.health.detail?.trim();
    return `连接失败${credential.health.error_category ? `（${credential.health.error_category}）` : ""}${detail ? `：${detail}` : ""}`;
  }
  if (credential.health?.status === "ok") return "最近一次连接测试成功";
  return "尚未完成连接测试";
}

function concurrencySummary(credential: ProviderCredential): string {
  const meta = (credential.public_metadata_json ?? {}) as Record<string, unknown>;
  const models = meta.model_concurrency && typeof meta.model_concurrency === "object" && !Array.isArray(meta.model_concurrency)
    ? Object.keys(meta.model_concurrency as Record<string, unknown>).length
    : 0;
  const parts: string[] = [`占用 ${formatActiveConcurrencyQuota(credential)}`];
  if (models > 0) parts.push(`模型并发 ${models} 项`);
  if (isCurrentAgentCli(credential.agent_cli)) parts.push(`仅限 ${credential.agent_cli}`);
  else parts.push("多 CLI 共享");
  return parts.join(" · ");
}

function compatibleClis(credential: ProviderCredential): string {
  const clis = compatibleAgentClisForCredential(credential);
  return clis.length > 0 ? clis.join(" / ") : "无已注册 CLI 兼容能力";
}

export function ProjectCliProviderAllowlistPanel({
  projectId,
  credentials,
  credentialLoadState,
  enabledAgentClis,
  enabledCredentialIds,
  credentialIdsConfigured,
  defaultCredentialId,
  defaultModelRef,
  onSaved,
}: {
  projectId: string;
  credentials: ProviderCredential[];
  credentialLoadState: "loading" | "error" | "loaded";
  enabledAgentClis: AgentCli[];
  enabledCredentialIds: string[];
  credentialIdsConfigured: boolean;
  defaultCredentialId: string | null;
  defaultModelRef: string | null;
  onSaved: (settings?: ProjectSettings) => void;
}) {
  const { message, kind, flash, clear } = useOperationFeedback(projectId);
  const [clis, setClis] = useState<AgentCli[]>(enabledAgentClis.length ? enabledAgentClis : ["claude-code"]);
  const [credIds, setCredIds] = useState<string[]>(enabledCredentialIds);
  const [credentialSelectionChanged, setCredentialSelectionChanged] = useState(false);
  const [selectedDefaultCredentialId, setSelectedDefaultCredentialId] = useState(defaultCredentialId);
  const [selectedDefaultModelRef, setSelectedDefaultModelRef] = useState(defaultModelRef);
  const [modelSelectionChanged, setModelSelectionChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);
  const [configurationRefreshed, setConfigurationRefreshed] = useState(false);
  const [probeAction, setProbeAction] = useState<{ id: string; kind: "test" } | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const currentProject = useRef(projectId);
  currentProject.current = projectId;
  const mounted = useRef(false);
  const saveRequest = useRef<object | null>(null);
  const probeRequest = useRef<object | null>(null);
  useEffect(() => {
    mounted.current = true;
    setBusy(false);
    setProbeAction(null);
    setProbeError(null);
    return () => {
      mounted.current = false;
      saveRequest.current = null;
      probeRequest.current = null;
    };
  }, [projectId]);

  const resetDraft = () => {
    setClis(enabledAgentClis.length ? enabledAgentClis : ["claude-code"]);
    setCredIds(enabledCredentialIds);
    setCredentialSelectionChanged(false);
    setSelectedDefaultCredentialId(defaultCredentialId);
    setSelectedDefaultModelRef(defaultModelRef);
    setModelSelectionChanged(false);
    setSaved(false);
    setFailed(false);
    setConfigurationRefreshed(false);
  };
  // Health probes reload settings with new arrays. Only a semantic configuration
  // change (or project switch) may replace the draft; allowlist order is irrelevant.
  const configurationKey = JSON.stringify([projectId, [...enabledAgentClis].sort(),
    [...enabledCredentialIds].sort(), credentialIdsConfigured, defaultCredentialId, defaultModelRef]);
  const previousConfiguration = useRef({ projectId, key: configurationKey });
  useEffect(() => {
    const previous = previousConfiguration.current;
    if (previous.key === configurationKey) return;
    previousConfiguration.current = { projectId, key: configurationKey };
    resetDraft();
    setConfigurationRefreshed(previous.projectId === projectId && !saved);
  }, [projectId, configurationKey, enabledAgentClis, enabledCredentialIds, credentialIdsConfigured, defaultCredentialId, defaultModelRef]);

  const llmCredentials = useMemo(
    () => credentialLoadState === "loaded" ? credentials.filter((c) => c.kind === "llm_provider" && (c.project_id == null || c.project_id === projectId)) : [],
    [credentials, credentialLoadState, projectId],
  );

  const credentialListLoaded = credentialLoadState === "loaded";
  const defaultCandidates = defaultCredentialCandidates(llmCredentials, projectId, credentialIdsConfigured || credentialSelectionChanged ? credIds : undefined)
    .filter((credential) => clis.some((cli) => credentialSupportsCli(credential, cli)));
  const unavailableDefault = credentialListLoaded && defaultCredentialUnavailable(selectedDefaultCredentialId, defaultCandidates);
  const defaultChanged = selectedDefaultCredentialId !== defaultCredentialId;
  const unavailableIds = credIds.filter((id) => !llmCredentials.some((credential) => credential.id === id && credential.status === "active"));
  const defaultCredential = defaultCandidates.find((credential) => credential.id === selectedDefaultCredentialId) ?? null;
  const models = modelIds(defaultCredential);
  const unavailableModel = credentialListLoaded && Boolean(selectedDefaultModelRef && !models.includes(selectedDefaultModelRef));
  const markDraftEdited = () => { setSaved(false); };
  const selectDefaultCredential = (id: string | null) => {
    if (!credentialListLoaded || busy || id === selectedDefaultCredentialId) return;
    markDraftEdited();
    setSelectedDefaultCredentialId(id);
    setSelectedDefaultModelRef(null);
    setModelSelectionChanged(true);
  };
  const removeUnavailableReferences = () => {
    if (!credentialListLoaded) return;
    markDraftEdited();
    setCredIds((current) => current.filter((id) => !unavailableIds.includes(id)));
    setCredentialSelectionChanged(true);
  };

  const filteredByCli = useMemo(() => {
    if (clis.length === 0) return [];
    return llmCredentials.filter((credential) => clis.some((cli) => credentialSupportsCli(credential, cli)));
  }, [llmCredentials, clis]);

  const probeCredential = async (credential: ProviderCredential) => {
    if (probeRequest.current || saveRequest.current) return;
    const request = {};
    probeRequest.current = request;
    const isCurrent = () => mounted.current && currentProject.current === projectId && probeRequest.current === request;
    setProbeAction({ id: credential.id, kind: "test" });
    setProbeError(null);
    try {
      const result = await api.testCredential(credential.id);
      if (!isCurrent()) return;
      if (!result.ok) {
        setProbeError(`${credential.name || credential.provider}：连接测试失败${result.category ? `（${result.category}）` : ""}${result.detail ? `：${result.detail}` : ""}`);
      } else {
        flash(`${credential.name || credential.provider}：连接测试成功`, "ok");
      }
      onSaved();
    } catch (error) {
      if (!isCurrent()) return;
      setProbeError(`${credential.name || credential.provider}：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (isCurrent()) { probeRequest.current = null; setProbeAction(null); }
    }
  };

  const toggleCli = (cli: AgentCli) => {
    markDraftEdited();
    setClis((current) => {
      if (current.includes(cli)) {
        if (current.length === 1) return current;
        return current.filter((item) => item !== cli);
      }
      return [...current, cli];
    });
  };

  const toggleCred = (id: string) => {
    if (!credentialListLoaded) return;
    markDraftEdited();
    const current = credentialIdsConfigured || credentialSelectionChanged
      ? credIds : llmCredentials.filter((credential) => credential.status === "active").map((credential) => credential.id);
    setCredIds(current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
    setCredentialSelectionChanged(true);
  };

  const save = async () => {
    if (saveRequest.current || probeRequest.current) return;
    if (clis.length === 0) {
      flash("至少启用一种 Agent CLI", "error");
      return;
    }
    if (!credentialListLoaded) {
      flash("Provider 账号尚未加载成功，不能保存账号白名单或默认账号变更", "error");
      return;
    }
    if (unavailableDefault) {
      flash("请显式清除或更换不在可用范围内的默认账号", "error");
      return;
    }
    if (unavailableModel) {
      flash("请显式清除或更换默认账号中不可用的默认模型", "error");
      return;
    }
    const request = {};
    saveRequest.current = request;
    const isCurrent = () => mounted.current && currentProject.current === projectId && saveRequest.current === request;
    setBusy(true);
    setSaved(false);
    setFailed(false);
    try {
      const result = await api.patchSettings(projectId, {
        enabled_agent_clis: clis,
        ...credentialSelectionPatch({ credentialSelectionChanged, credIds, defaultCredentialId, selectedDefaultCredentialId, credentialListLoaded,
          modelSelectionChanged, selectedDefaultModelRef }),
      });
      if (!isCurrent()) return;
      flash("已保存，下一 Job 生效", "ok");
      setSaved(true);
      setCredIds(result.enabled_credential_ids);
      setSelectedDefaultCredentialId(result.default_credential_id);
      setSelectedDefaultModelRef(result.default_model_ref ?? null);
      setModelSelectionChanged(false);
      setCredentialSelectionChanged(false);
      onSaved(result);
    } catch (error) {
      if (!isCurrent()) return;
      setFailed(true);
      flash(`保存失败：${error instanceof Error ? error.message : error}`, "error");
    } finally {
      if (isCurrent()) { saveRequest.current = null; setBusy(false); }
    }
  };

  return (
    <section className="overflow-hidden rounded-[18px] bg-white/[.022] ring-1 ring-white/[.06]">
      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
      <div className="border-b border-white/[.055] px-4 py-3">
        <div className="flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.16em] text-acc-400">
          <span>CLI / Provider 启用</span>
          <HelpTip>
            启用边界；Hub 从已启用项组合 CLI×Provider×镜像。项目默认模型可在下方显式设置，不改变全局角色配置；账号并发在凭据页。
          </HelpTip>
        </div>
      </div>
      <div className="space-y-4 px-4 py-4">
        {configurationRefreshed && <p role="status" className="text-xs text-amber-300">项目账号配置已在服务端变更，已加载最新配置，请重新确认选择。</p>}
        <div>
          <div className="mb-2 text-[12px] text-zinc-400">启用 Agent 类型</div>
          <div className="flex flex-wrap gap-2">
            {AGENT_CLIS.map((cli) => {
              const on = clis.includes(cli);
              return (
                <label
                  key={cli}
                  className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-[13px] ${
                    on ? "border-acc-400/50 bg-acc-400/[.06] text-zinc-100" : "border-ink-700 text-zinc-400"
                  }`}
                >
                  <input type="checkbox" checked={on} disabled={busy} onChange={() => toggleCli(cli)} className="accent-emerald-500" />
                  <CliIcon cli={cli} />
                  <span className="font-mono">{cli}</span>
                </label>
              );
            })}
          </div>
          {clis.length === 0 && (
            <div className="mt-2 text-[12px] text-amber-400/90">请至少启用一种 CLI。</div>
          )}
        </div>

        <div>
          <div className="mb-2 text-[12px] text-zinc-400">启用 Provider 账号</div>
          {credentialLoadState === "loading" ? (
            <div role="status" className="rounded-md border border-dashed border-ink-700 px-3 py-4 text-[12px] text-zinc-500">正在加载 Provider 账号…</div>
          ) : credentialLoadState === "error" ? (
            <div role="alert" className="rounded-md border border-red-400/20 bg-red-400/[.06] px-3 py-4 text-[12px] text-red-200">Provider 账号加载失败，请使用上方“重试”重新加载。</div>
          ) : filteredByCli.length === 0 ? (
            <div className="rounded-md border border-dashed border-ink-700 px-3 py-4 text-[12px] text-zinc-500">
              暂无兼容的 LLM Provider，请先在「凭据」页配置。
            </div>
          ) : (
            <div className="space-y-2">
              {filteredByCli.map((credential) => {
                const on = credentialIdsConfigured || credentialSelectionChanged
                  ? credIds.includes(credential.id) : credential.status === "active";
                const action = probeAction?.id === credential.id ? probeAction.kind : null;
                return (
                  <div
                    key={credential.id}
                    className={`rounded-md border px-3 py-2 ${
                      on ? "border-acc-400/50 bg-acc-400/[.06]" : "border-ink-700"
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                        <input type="checkbox" checked={on} disabled={busy} onChange={() => toggleCred(credential.id)} className="mt-1 accent-emerald-500" />
                        <span className="min-w-0 flex-1">
                          <strong className="block text-[13px] text-zinc-200">
                            {credential.name || "未命名"} · {providerDisplayLabel(credential)}
                          </strong>
                          <small className="block font-mono text-[11px] leading-5 text-zinc-500">
                            #{credential.id.slice(0, 8)} · 兼容 {compatibleClis(credential)} · {concurrencySummary(credential)}
                            {credential.status !== "active" ? ` · 状态 ${credential.status}` : ""}
                          </small>
                          <small className="mt-0.5 block text-[11px] leading-5 text-zinc-500">{credentialHealthMessage(credential)}</small>
                        </span>
                      </label>
                      <div className="flex shrink-0 gap-1">
                        <button
                          type="button"
                          className="rounded border border-ink-700 px-2 py-1 text-[10px] text-zinc-400 hover:border-acc-400/40 hover:text-acc-300 disabled:opacity-50"
                          disabled={probeAction !== null || busy}
                          onClick={() => void probeCredential(credential)}
                        >
                          {action === "test" ? "测试中…" : "测试"}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {credentialListLoaded && (credentialIdsConfigured || credentialSelectionChanged) && unavailableIds.length > 0 && (
            <div role="alert" className="mt-2 text-[12px] text-amber-400/90">
              白名单中有 {unavailableIds.length} 个账号已删除、停用或不再可访问；请修复引用后保存。
              <button type="button" onClick={removeUnavailableReferences} disabled={busy}
                className="ml-2 underline">移除失效引用</button>
            </div>
          )}
          {unavailableDefault && (
            <div role="alert" className="mt-2 text-[12px] text-amber-400/90">
              默认账号已删除、停用、不再可访问，或不在当前账号 / CLI 启用范围内。
              <button type="button" onClick={() => selectDefaultCredential(null)} disabled={busy}
                className="ml-2 underline">清除失效默认引用</button>
            </div>
          )}
          {probeError && <div role="alert" className="mt-2 rounded-md border border-red-400/20 bg-red-400/[.06] px-3 py-2 text-[11px] leading-5 text-red-200">{probeError}</div>}
          {credentialListLoaded && !credentialIdsConfigured && !credentialSelectionChanged && (
            <p className="mt-2 text-[12px] text-zinc-400">未收紧凭据范围：自动使用项目可访问的有效账号。勾选变更后保存会建立显式白名单。</p>
          )}
          {credentialListLoaded && (credentialIdsConfigured || credentialSelectionChanged) && credIds.length === 0 && (
            <div className="mt-2 text-[12px] text-amber-400/90">未启用可用账号：保存空白名单将禁止此项目使用任何 Provider，不会自动选择其他账号。</div>
          )}
        </div>

        <fieldset disabled={busy || !credentialListLoaded} className="space-y-2 disabled:opacity-60">
          <legend className="mb-2 text-[12px] text-zinc-400">项目默认账号</legend>
          <SearchableSelect
            key={`${credentialLoadState}:${busy}`}
            value={selectedDefaultCredentialId ?? ""}
            onChange={(id) => selectDefaultCredential(id || null)}
            options={defaultCandidates.map((credential) => ({ value: credential.id, label: `${credential.name || "未命名"} · ${credential.provider} · #${credential.id.slice(0, 8)}` }))}
            placeholder={!credentialListLoaded ? "账号尚未加载，保留原默认引用" : selectedDefaultCredentialId ? "当前默认账号不可用，请清除或更换" : "未设置默认账号"}
            ariaLabel="项目默认账号"
            emptyText="当前启用范围内没有可用账号"
          />
          <p className="text-[12px] text-zinc-400">多个账号同时满足执行条件时，可明确选择默认账号消除歧义。更换或清除默认账号会同时清除项目模型及备用模型引用；可为新账号显式选择新的默认模型，下一 Job 生效。</p>
          {defaultChanged && <p role="status" className="text-[12px] text-amber-400/90">默认账号变更将在保存后生效；原模型及备用模型引用将清除，仅保存为新账号显式选择的默认模型。</p>}
        </fieldset>
        <ProjectDefaultModelSelect value={selectedDefaultModelRef} models={models} hasDefaultCredential={defaultCredential !== null}
          loaded={credentialListLoaded} busy={busy} unavailable={unavailableModel}
          onChange={(model) => { markDraftEdited(); setSelectedDefaultModelRef(model); setModelSelectionChanged(true); }} />
        <a href={CREDENTIAL_ACCOUNT_HREF} className="block text-[12px] text-acc-300 underline">前往凭据页配置 Provider 连接与模型</a>

        <button type="button" onClick={resetDraft} disabled={busy}
          className="text-[12px] text-zinc-400 underline disabled:opacity-50">取消未保存变更</button>
        <button
          type="button"
          onClick={save}
          disabled={busy || probeAction !== null || unavailableDefault || unavailableModel || !credentialListLoaded}
          className="flex w-fit items-center gap-1.5 rounded-md bg-acc-500 px-3 py-1.5 text-[14px] font-medium text-ink-950 transition-colors hover:bg-acc-400 disabled:cursor-wait disabled:opacity-60"
        >
          <FloppyDisk size={13} /> {busy ? "保存中…" : saved ? "已保存" : failed ? "保存失败" : "保存"}
        </button>
      </div>
    </section>
  );
}

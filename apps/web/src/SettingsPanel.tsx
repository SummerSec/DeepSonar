import { LLM_PROVIDER_PROTOCOLS, MAX_PROVIDER_CONCURRENCY, ProviderConcurrencyLimit, type LlmProvider } from "@deepsonar/shared-types";
import { providerDisplayLabel } from "./provider-account-helpers";
import { ProjectRuntimeImageAuthority } from "./components/ProjectRuntimeImageAuthority";
import { FloppyDisk, Plus, X } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  api,
  type EffectiveRules,
  type GlobalRoleConfigEntry,
  type GlobalSettings,
  type ProjectRole,
  type ProjectRoleConfigEntry,
  type ProviderCredential,
  type ProjectSettings,
  type FindingProtocolConfig,
  type EffectiveFindingProtocol,
  type RoleConfigInput,
  type SkillSource,
  type SkillSourceDetail,
} from "./api";
import { useAuth } from "./auth";
import { ApiRequestError } from "./login-error";
import { roleConfigErrorMessage } from "./role-config-form";
import { canAccessAnyScope } from "./permissions";

import { TokensPanel } from "./TokensPanel";
import { CredentialsPanel } from "./CredentialsPanel";
import { RoleWorkbench } from "./components/RoleWorkbench";
import {
  type GlobalSettingsSection,
  type SettingsTab as Tab,
  resolveSettingsSectionTab,
  resolveSettingsTab,
  settingsSectionDataNeeds,
  settingsTabsForActor,
} from "./settings-tabs";
import { TransferPanel } from "./TransferPanel";
import { UsersPanel } from "./UsersPanel";
import { AccountPanel } from "./AccountPanel";
import { FindingProtocolEditor } from "./FindingProtocolEditor";
import { SharedAssetsPanel } from "./SharedAssetsPanel";
import { SearchableSelect } from "./SearchableSelect";
import { HelpTip } from "./ui";
import { ProjectCliProviderAllowlistPanel } from "./components/ProjectCliProviderAllowlistPanel";
import { ProjectSkillSourceAllowlistPanel } from "./components/ProjectSkillSourceAllowlistPanel";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";
import { SkillSourceCatalogActions } from "./components/SkillSourceCatalogActions";
import { formatSkillSourceRegistrationFlash } from "./skill-source-sync-flash";
import { GlobalJobQuotaSection } from "./components/GlobalJobQuotaSection";
import { GlobalTrafficRetentionRow, useGlobalTrafficRetention } from "./components/GlobalTrafficRetentionRow";
import { ProjectJobQuotaSection } from "./components/ProjectJobQuotaSection";

/**
 * 设置面板（§8.1/§8.2/§8.3 + 角色即配置 §4.2）：
 * 角色注册表 + 角色运行配置（全局缺省 / 项目覆盖）+ 规则配置 + 模块源管理。
 * 生效语义：下一 job 生效 —— job 创建时冻结快照，改配置不影响已建 job
 */

export type { GlobalSettingsSection, SettingsTab } from "./settings-tabs";
export { resolveSettingsSectionTab, resolveSettingsTab, settingsSectionDataNeeds, settingsTabsForActor } from "./settings-tabs";

export function nextEnabledRoleNames(roles: ProjectRole[], targetName: string): string[] {
  return roles
    .filter((role) => role.name === targetName ? !role.enabled : role.enabled)
    .map((role) => role.name);
}

const inputCls = "theme-input-surface ds-input ds-input-mono";
const labelCls = "ds-field-label";

const invalidProviderLimit = (limit: number | null | undefined) =>
  limit != null && !ProviderConcurrencyLimit.safeParse(limit).success;

const isAuthRevokedError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "status" in error && (error.status === 401 || error.status === 403);

export function SettingsPanel({
  projectId,
  onClose,
  variant = "drawer",
  globalSection = "agents",
}: {
  /** null = 全局 Agent 管理模式（无项目级绑定/规则/角色启用） */
  projectId: string | null;
  onClose?: () => void;
  /** drawer=浮层侧栏；page=独立设置页 */
  variant?: "drawer" | "page";
  /** 全局页按产品职责限制可见 tab；项目页忽略此参数。 */
  globalSection?: GlobalSettingsSection;
}) {
  const { me } = useAuth();
  const visibleGlobalTabs = useMemo(() => settingsTabsForActor(globalSection, me), [globalSection, me]);
  const [tab, setTab] = useState<Tab>(() => projectId ? "roles" : resolveSettingsSectionTab(globalSection, null));
  const [searchParams, setSearchParams] = useSearchParams();
  const [settings, setSettings] = useState<ProjectSettings | null>(null);
  const [storedGlobalRules, setStoredGlobalRules] = useState<Record<string, unknown>>({});
  const [rules, setRules] = useState<EffectiveRules | null>(null);
  const [findingProtocol, setFindingProtocol] = useState<FindingProtocolConfig | null>(null);
  const [effectiveFindingProtocol, setEffectiveFindingProtocol] = useState<EffectiveFindingProtocol | null>(null);
  const [rulesBusy, setRulesBusy] = useState(false);
  const savingRules = useRef(false);
  const [rulesSaved, setRulesSaved] = useState(false);
  const [rulesFailed, setRulesFailed] = useState(false);
  const [configSaved, setConfigSaved] = useState(false);
  const [globalReadRevoked, setGlobalReadRevoked] = useState(false);
  const [revokedProjectId, setRevokedProjectId] = useState<string | null>(null);
  const [removedConfigId, setRemovedConfigId] = useState<string | null>(null);
  const [cliActive, setCliActive] = useState<Record<string, number>>({});
  const [providerActive, setProviderActive] = useState<Record<string, number>>({});
  const [providerPatch, setProviderPatch] = useState<Partial<Record<LlmProvider, number | null>>>({});
  const trafficRetention = useGlobalTrafficRetention();
  const [sources, setSources] = useState<SkillSource[]>([]);
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [credentialLoad, setCredentialLoad] = useState<{ projectId: string; status: "loading" | "loaded" | "error" } | null>(null);
  const credentialRequestId = useRef(0);
  const [projectSettingsLoad, setProjectSettingsLoad] = useState<{ projectId: string; status: "loading" | "loaded" | "error" } | null>(null);
  const [sourceDetails, setSourceDetails] = useState<Record<string, SkillSourceDetail>>({});
  const [newSource, setNewSource] = useState({ name: "", repo_url: "", branch: "main" });
  const [roles, setRoles] = useState<ProjectRole[]>([]);
  // 角色即配置：全局缺省清单 + 项目视角清单
  const [globalConfigs, setGlobalConfigs] = useState<GlobalRoleConfigEntry[]>([]);
  const [projConfigs, setProjConfigs] = useState<ProjectRoleConfigEntry[]>([]);
  const [configWrite, setConfigWrite] = useState<"save" | "remove" | null>(null);
  const removingConfig = useRef(false);
  const canManageSources = canAccessAnyScope(me, ["skills:write"]) && !me?.actor?.project_id;
  const feedbackScope = `${projectId ?? "global"}:${globalSection}`;
  const { message, kind, flash, clear } = useOperationFeedback(feedbackScope);
  const { message: agentLoadError, kind: loadKind, flash: flashLoadError, clear: clearLoadError } = useOperationFeedback(feedbackScope);

  const syncGlobalSettings = (g: GlobalSettings) => {
    setStoredGlobalRules(g.rules);
    setRules(g.effective_rules);
    setFindingProtocol(g.finding_protocol);
    setEffectiveFindingProtocol(g.effective_finding_protocol);
    setCliActive(g.active_by_agent_cli ?? {});
    setProviderActive(g.active_by_provider ?? {});
    setProviderPatch({});
    trafficRetention.syncFromGlobalSettings(g);
  };

  const reload = () => {
    const credentialRequest = ++credentialRequestId.current;
    if (!projectId && visibleGlobalTabs.length === 0) {
      setCredentials([]);
      setCredentialLoad(null);
      setRoles([]);
      setGlobalConfigs([]);
      setProjConfigs([]);
      clearLoadError();
      return;
    }
    const requests: Promise<unknown>[] = [];
    let loadFailed = false;
    const showAgentLoadError = (label: string, error: unknown) => {
      if (credentialRequest !== credentialRequestId.current) return;
      loadFailed = true;
      const detail = isAuthRevokedError(error) ? "当前账号无权读取。" : error instanceof Error ? error.message : String(error);
      flashLoadError(`${label}加载失败：${detail}`, "error");
    };
    const dataNeeds = settingsSectionDataNeeds(projectId, globalSection);
    const canLoadTab = (key: Tab) => Boolean(projectId || visibleGlobalTabs.includes(key));
    if (dataNeeds.agent && canLoadTab("roles")) {
      requests.push(api.globalRoleConfigs()
        .then((list) => {
          if (credentialRequest !== credentialRequestId.current) return;
          setGlobalConfigs(list);
          setGlobalReadRevoked(false);
        })
        .catch((error) => {
          if (credentialRequest !== credentialRequestId.current) return;
          if (isAuthRevokedError(error)) {
            setGlobalConfigs([]);
            setGlobalReadRevoked(true);
          }
          showAgentLoadError("全局 Agent 配置", error);
        }));
    }
    if (projectId) {
      setProjectSettingsLoad({ projectId, status: "loading" });
      // 项目模式：角色带启用态 + 角色配置来源（项目覆盖/全局缺省/未配置）
      requests.push(api.projectRoles(projectId)
        .then((list) => {
          if (credentialRequest !== credentialRequestId.current) return;
          setRoles(list);
        })
        .catch((error) => {
          if (credentialRequest !== credentialRequestId.current) return;
          if (isAuthRevokedError(error)) setRoles([]);
          showAgentLoadError("项目角色", error);
        }));
      requests.push(api.projectRoleConfigs(projectId)
        .then((list) => {
          if (credentialRequest !== credentialRequestId.current) return;
          setProjConfigs(list);
          setRevokedProjectId(null);
        })
        .catch((error) => {
          if (credentialRequest !== credentialRequestId.current) return;
          if (isAuthRevokedError(error)) {
            setProjConfigs([]);
            setRevokedProjectId(projectId);
          }
          showAgentLoadError("项目 Agent 配置", error);
        }));
      requests.push(api
        .settings(projectId)
        .then((s) => {
          if (credentialRequest !== credentialRequestId.current) return;
          setProjectSettingsLoad({ projectId, status: "loaded" });
          setSettings(s);
          setRules(s.effective_rules);
          setFindingProtocol(s.finding_protocol);
          setEffectiveFindingProtocol(s.effective_finding_protocol);
        })
        .catch((error) => {
          if (credentialRequest !== credentialRequestId.current) return;
          setProjectSettingsLoad({ projectId, status: "error" });
          showAgentLoadError("项目账号设置", error);
        }));
    } else if (globalSection === "agents" && canLoadTab("roles")) {
      // 全局模式：纯角色注册表（无启用态/绑定）+ 全局规则默认值
      requests.push(api
        .agentRoles()
        .then((list) => {
          if (credentialRequest !== credentialRequestId.current) return;
          setRoles(
            list.map((r) => ({ ...r, enabled: false, default_enabled: false })),
          );
        })
        .catch((error) => {
          if (credentialRequest !== credentialRequestId.current) return;
          if (isAuthRevokedError(error)) setRoles([]);
          showAgentLoadError("内置 Agent", error);
        }));
    } else if (globalSection === "platform" && canLoadTab("rules")) {
      requests.push(api.globalSettings().then((g) => {
        if (credentialRequest !== credentialRequestId.current) return;
        syncGlobalSettings(g);
      }).catch((error) => showAgentLoadError("平台调度设置", error)));
    }
    if (projectId && dataNeeds.providerCredentials && canLoadTab("roles")) {
      setCredentialLoad({ projectId, status: "loading" });
      requests.push(api.credentials().then((list) => {
        if (credentialRequest !== credentialRequestId.current) return;
        setCredentials(list);
        setCredentialLoad({ projectId, status: "loaded" });
      }).catch((error) => {
        if (credentialRequest !== credentialRequestId.current) return;
        setCredentials([]);
        setCredentialLoad({ projectId, status: "error" });
        showAgentLoadError("Provider 凭据", error);
      }));
    } else {
      setCredentials([]);
      setCredentialLoad(null);
    }
    if (dataNeeds.modules && canAccessAnyScope(me, ["skills:read"]) && (canLoadTab("roles") || canLoadTab("sources"))) requests.push(api.skillSources()
      .then(async (list) => {
        if (credentialRequest !== credentialRequestId.current) return;
        setSources(list);
        // 拉各源目录（模块勾选列表用）
        const details: Record<string, SkillSourceDetail> = {};
        await Promise.all(
          list.map((s) =>
            api
              .skillSource(s.id)
              .then((d) => {
                details[s.id] = d;
              })
              .catch((error) => showAgentLoadError(`模块源「${s.name}」目录`, error)),
          ),
        );
        if (credentialRequest === credentialRequestId.current) setSourceDetails(details);
      })
      .catch((error) => showAgentLoadError("模块源", error)));
    void Promise.allSettled(requests).then(() => {
      if (credentialRequest === credentialRequestId.current && !loadFailed) clearLoadError();
    });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    reload();
    return () => { credentialRequestId.current += 1; };
  }, [globalSection, projectId, visibleGlobalTabs]);

  useEffect(() => {
    setTab(projectId
      ? resolveSettingsTab(projectId, searchParams.get("tab"))
      : visibleGlobalTabs.includes(searchParams.get("tab") as Tab)
        ? searchParams.get("tab") as Tab
        : visibleGlobalTabs[0] ?? resolveSettingsSectionTab(globalSection, null));
  }, [globalSection, projectId, searchParams, visibleGlobalTabs]);

  const providerInvalid = !projectId && Object.values(providerPatch).some(invalidProviderLimit);
  const saveRules = async () => {
    if (!rules || providerInvalid || savingRules.current) return;
    const ruleBody: Record<string, unknown> = {
      minVerifySeverity: rules.minVerifySeverity,
      maxFollowupsPerJob: rules.maxFollowupsPerJob,
      maxFollowupDepth: rules.maxFollowupDepth,
      maxAutoRetries: rules.maxAutoRetries,
      maxNoProgressRounds: rules.maxNoProgressRounds,
      auditTimeoutSec: rules.auditTimeoutSec,
      verifyTimeoutSec: rules.verifyTimeoutSec,
      stallSec: rules.stallSec,
      jobTokenMaxRequests: rules.jobTokenMaxRequests,
      shellCommandTimeoutSec: rules.shellCommandTimeoutSec,
      hubEnabled: rules.hubEnabled,
      maxHubRounds: rules.maxHubRounds,
      maxIntentsPerDecision: rules.maxIntentsPerDecision,
      allowEgress: rules.allowEgress,
    };
    // CLI / Provider 协议并发与流量审计默认保留天数仅全局可写
    if (!projectId) {
      ruleBody.provisionTimeoutSec = rules.provisionTimeoutSec;
      ruleBody.maxConcurrentByAgentCli = rules.maxConcurrentByAgentCli ?? {};
      if (Object.keys(providerPatch).length) ruleBody.maxConcurrentByProvider = providerPatch;
      const retentionError = trafficRetention.applyToRuleBody(ruleBody);
      if (retentionError) {
        setRulesFailed(true);
        flash(retentionError, "error");
        return;
      }
    }
    // 项目调度配额由 ProjectJobQuotaSection 独立保存（#644），此处不捎带
    savingRules.current = true;
    setRulesBusy(true);
    setRulesSaved(false);
    setRulesFailed(false);
    try {
      if (projectId) {
        await api.patchSettings(projectId, { rules: ruleBody, finding_protocol: findingProtocol });
        reload();
      } else {
        const request = credentialRequestId.current;
        const saved = await api.patchGlobalSettings({ rules: ruleBody, finding_protocol: findingProtocol });
        if (request !== credentialRequestId.current) return;
        syncGlobalSettings(saved);
      }
      flash("规则已保存（下一 job 生效）");
      setRulesSaved(true);
      window.setTimeout(() => setRulesSaved(false), 2000);
    } catch (e) {
      setRulesFailed(true);
      flash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      savingRules.current = false;
      setRulesBusy(false);
    }
  };

  // ---------- 角色（hub 可下发清单 + 运行配置） ----------

  /** 保存角色运行配置（全局缺省 / 项目覆盖共用；全量声明式 PUT） */
  const saveRoleConfig = async (roleId: string, body: RoleConfigInput) => {
    setConfigWrite("save");
    setConfigSaved(false);
    try {
      const updated = projectId
        ? await api.putProjectRoleConfig(projectId, roleId, body)
        : await api.putGlobalRoleConfig(roleId, body);
      flash(projectId ? "项目覆盖已保存（下一 job 生效）" : "全局缺省已保存（下一 job 生效）");
      setConfigSaved(true);
      window.setTimeout(() => {
        setConfigSaved(false);
      }, 1600);
      reload();
      return updated;
    } catch (e) {
      if (isAuthRevokedError(e)) {
        reload();
        throw new Error("当前账号无权修改角色配置。");
      }
      if (e instanceof ApiRequestError && e.errorCode === "ROLE_CONFIG_VERSION_CONFLICT") reload();
      throw e;
    } finally {
      setConfigWrite(null);
    }
  };

  /** 移除项目覆盖（回落到全局缺省） */
  const removeProjectConfig = async (roleId: string) => {
    if (!projectId || configWrite || removingConfig.current) return;
    removingConfig.current = true;
    setConfigWrite("remove");
    try {
      const removedId = projConfigs.find((row) => row.role_id === roleId)?.project_config_id;
      await api.deleteProjectRoleConfig(projectId, roleId);
      if (removedId) {
        setRemovedConfigId(removedId);
        setProjConfigs((rows) => rows.filter((row) => row.project_config_id !== removedId));
      }
      flash("已移除项目覆盖（回落全局缺省）");
      reload();
    } catch (e) {
      if (isAuthRevokedError(e)) {
        flash("移除失败：当前账号无权移除项目覆盖。", "error");
        reload();
      } else if (e instanceof ApiRequestError && e.status === 404) {
        flash("该项目覆盖已不存在。", "warn");
        reload();
      } else {
        flash(`移除失败：${roleConfigErrorMessage(e)}`, "error");
      }
    } finally {
      removingConfig.current = false;
      setConfigWrite(null);
    }
  };

  const numField = (key: keyof EffectiveRules, label: string, help?: string) => (
    <div key={key} className="ds-field">
      <label className={labelCls}>
        {label}
        {help ? <HelpTip>{help}</HelpTip> : null}
      </label>
      <input
        type="number"
        value={String(rules?.[key] ?? "")}
        onChange={(e) =>
          setRules((r) => (r ? { ...r, [key]: Number(e.target.value) } : r))
        }
        className={inputCls}
      />
    </div>
  );

  const setCliLimit = (cli: "pi" | "dsh", raw: string) => {
    setRules((current) => {
      if (!current) return current;
      const next = { ...(current.maxConcurrentByAgentCli ?? {}) };
      if (raw === "") delete next[cli];
      else next[cli] = Math.max(0, Number(raw));
      return { ...current, maxConcurrentByAgentCli: next };
    });
  };

  const setProviderLimit = (provider: LlmProvider, input: HTMLInputElement) => {
    // 浏览器也会把未输入完整的数字读成空串，不能把它当作取消上限。
    const limit = input.value === "" && !input.validity.badInput ? null : input.valueAsNumber;
    setRulesSaved(false);
    setProviderPatch(current => ({ ...current, [provider]: limit }));
  };

  const shellCls =
    variant === "page"
      ? "settings-panel flex h-full w-full flex-col bg-transparent"
      : "theme-drawer deepsonar-sidebar absolute inset-y-2 right-2 z-30 flex w-[calc(100%-1rem)] max-w-[440px] flex-col overflow-hidden rounded-[22px] ring-1 ring-[var(--line-strong)]";

  // 全局模式：角色注册表（含运行配置）/ 模块源 / 全局规则 / 平台共享数据 / 平台导入导出；项目模式：规则覆盖 / 角色启用与覆盖
  // 项目共享数据在项目模块「数据」页，项目数据包在「导入导出」页；此处项目设置只做策略。
  const globalTabList: { key: Tab; label: string }[] = [
    { key: "roles", label: "角色注册表" },
    { key: "sources", label: "模块源" },
    { key: "rules", label: "调度策略" },
    { key: "account", label: "我的账号" },
    { key: "users", label: "用户" },
    { key: "transfer", label: "导入导出" },
    { key: "credentials", label: "Provider 凭据" },
    { key: "tokens", label: "API Token" },
    { key: "assets", label: "平台共享数据" },
  ];
  const tabList: { key: Tab; label: string }[] = projectId
    ? [
        { key: "rules", label: "规则配置" },
        { key: "roles", label: "角色配置" },
      ]
    : globalTabList.filter((item) => visibleGlobalTabs.includes(item.key));
  const activeTab = projectId
    ? resolveSettingsTab(projectId, searchParams.get("tab") ?? tab)
    : tabList.find((item) => item.key === (searchParams.get("tab") ?? tab))?.key ?? tabList[0]?.key ?? null;

  return (
    <aside className={shellCls}>
      {variant === "drawer" && (
        <div className="flex items-center gap-2 border-b border-ink-800 px-4 py-3">
          <span className="text-[15px] font-semibold text-zinc-100">设置</span>
          <span className="font-mono text-[12px] text-zinc-600">下一 job 生效</span>
          {onClose && (
            <button
              onClick={onClose}
              aria-label="关闭"
              className="ml-auto rounded-md p-1 text-zinc-500 transition-colors hover:bg-ink-800 hover:text-zinc-200"
            >
              <X size={16} />
            </button>
          )}
        </div>
      )}

      {(variant !== "page" || tabList.length > 1) && (
        <div className={`settings-tabs flex shrink-0 gap-1 overflow-x-auto overflow-y-hidden ${variant === "page" ? "is-segmented" : "px-3 py-1.5"}`}>
          {tabList.map((t) => (
            <button
              key={t.key}
              onClick={() => {
                setTab(t.key);
                const next = new URLSearchParams(searchParams);
                next.set("tab", t.key);
                setSearchParams(next, { replace: true });
              }}
              aria-current={activeTab === t.key ? "page" : undefined}
              className={`shrink-0 px-3 py-2 text-[12px] transition-colors ${
                activeTab === t.key ? "is-active text-zinc-100" : "text-zinc-600 hover:text-zinc-300"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      <div className={`max-h-[40%] min-w-0 shrink-0 space-y-2 overflow-y-auto whitespace-pre-wrap break-words ${variant === "page" ? "ds-settings-feedback" : "px-4"}`}>
        <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
        <FeedbackNotice message={agentLoadError} kind={loadKind} onDismiss={clearLoadError} action={{ label: "重试", onClick: reload }} />
      </div>

      <div className={`settings-content flex-1 overflow-y-auto py-5 ${variant === "page" ? "ds-settings-content" : "px-4"}`}>
        {!projectId && tabList.length === 0 && (
          <div role="alert" className="ds-inline-warn">当前身份没有访问此配置域的权限。</div>
        )}
        {activeTab === "rules" && rules && (!projectId || settings) && (
          <div className="ds-settings-column">
            {!projectId && rules && (
              <GlobalJobQuotaSection storedRules={storedGlobalRules} rules={rules}
                activeJobs={Object.values(cliActive).reduce((sum, value) => sum + Number(value || 0), 0)}
                onFlash={flash} onSaved={(saved) => {
                  setStoredGlobalRules(saved.rules);
                  setRules(current => current ? {
                    ...current,
                    maxGlobalJobs: saved.effective_rules.maxGlobalJobs,
                    maxJobsPerProject: saved.effective_rules.maxJobsPerProject,
                    maxConcurrentJobs: saved.effective_rules.maxConcurrentJobs,
                    maxConcurrentJobsSource: saved.effective_rules.maxConcurrentJobsSource,
                    maxConcurrentProvisioning: saved.effective_rules.maxConcurrentProvisioning,
                  } : current);
                }} />
            )}

            {projectId && settings && rules && (
              <ProjectJobQuotaSection key={projectId}
                projectId={projectId}
                settings={settings}
                rules={rules}
                storedQuota={(settings.rules as { maxConcurrentJobs?: unknown }).maxConcurrentJobs}
                onFlash={flash}
                onSettingsSaved={(saved) => {
                  setSettings(saved);
                  setRules(saved.effective_rules);
                  setFindingProtocol(saved.finding_protocol);
                  setEffectiveFindingProtocol(saved.effective_finding_protocol);
                }}
              />
            )}

            {projectId && (
              <>
                <ProjectRuntimeImageAuthority projectId={projectId} me={me} />
                <ProjectCliProviderAllowlistPanel
                  key={projectId}
                  projectId={projectId}
                  credentials={credentials}
                  credentialLoadState={projectSettingsLoad?.projectId !== projectId ? "loading"
                    : projectSettingsLoad.status !== "loaded" ? projectSettingsLoad.status
                    : credentialLoad?.projectId === projectId ? credentialLoad.status : "loading"}
                  enabledAgentClis={settings?.enabled_agent_clis ?? ["pi"]}
                  enabledCredentialIds={settings?.enabled_credential_ids ?? []}
                  credentialIdsConfigured={settings?.credential_ids_configured ?? false}
                  defaultCredentialId={settings?.default_credential_id ?? null}
                  defaultModelRef={settings?.default_model_ref ?? null}
                  onSaved={(saved) => {
                    if (saved) setSettings(saved);
                    reload();
                  }}
                />
                <ProjectSkillSourceAllowlistPanel projectId={projectId} onSaved={reload} />
              </>
            )}

            {!projectId && (
              <div className="ds-surface">
                <section className="ds-surface-section">
                  <div className="ds-surface-section-head">
                    <h3 className="ds-surface-title">
                      Agent CLI 全局并发
                      <HelpTip>
                        留空不限，0 暂停该 CLI 新任务。仅影响后续领取，不终止已运行 Job。
                      </HelpTip>
                    </h3>
                  </div>
                  <div className="ds-grid-2">
                    {(["pi", "dsh"] as const).map((cli) => (
                      <div key={cli} className="ds-field">
                        <div className="ds-field-head">
                          <label className="ds-field-label font-mono">{cli}</label>
                          <span className="ds-field-meta">运行 {cliActive[cli] ?? 0}</span>
                        </div>
                        <input
                          type="number"
                          min={0}
                          placeholder="不限"
                          value={rules?.maxConcurrentByAgentCli?.[cli] ?? ""}
                          onChange={(event) => setCliLimit(cli, event.target.value)}
                          className={inputCls}
                        />
                      </div>
                    ))}
                  </div>
                </section>

                <section className="ds-surface-section">
                  <div className="ds-surface-section-head">
                    <h3 className="ds-surface-title">
                      Provider 协议全局并发
                      <HelpTip>
                        同协议所有账号共享此上限，留空不限，0 暂停该协议新任务。仅影响后续领取。
                      </HelpTip>
                    </h3>
                  </div>
                  <div className="ds-grid-3">
                    {LLM_PROVIDER_PROTOCOLS.map((provider) => {
                      const label = providerDisplayLabel({ provider, public_metadata_json: {} });
                      const id = `provider-limit-${provider}`;
                      const draft = providerPatch[provider];
                      const limit = draft === undefined ? rules?.maxConcurrentByProvider?.[provider] : draft;
                      const invalid = invalidProviderLimit(limit);
                      return (
                        <div key={provider} className="ds-field">
                          <div className="ds-field-head">
                            <label htmlFor={id} className="ds-field-label">{label}</label>
                            <span id={`${id}-active`} className="ds-field-meta">运行 {providerActive[provider] ?? 0}</span>
                          </div>
                          <input
                            id={id}
                            name={provider}
                            aria-label={`${label}并发上限`}
                            aria-invalid={invalid}
                            aria-describedby={invalid ? `${id}-active ${id}-error` : `${id}-active`}
                            type="number"
                            min={0}
                            max={MAX_PROVIDER_CONCURRENCY}
                            placeholder="不限"
                            disabled={rulesBusy}
                            value={Number.isNaN(limit) ? "" : limit ?? ""}
                            onChange={(event) => setProviderLimit(provider, event.currentTarget)}
                            className={inputCls}
                          />
                          {invalid && <p id={`${id}-error`} role="alert" className="ds-field-error">请输入 0–{MAX_PROVIDER_CONCURRENCY} 的整数，或留空表示不限。</p>}
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            )}

            <div className="ds-surface">
              <div className="ds-surface-head">
                <h3 className="ds-surface-title">执行边界与策略</h3>
              </div>

              <section className="ds-setting-row">
                <div className="ds-setting-row-copy">
                  <span className="ds-field-label">
                    网络边界
                    <HelpTip>
                      {projectId ? "项目" : "全局"}默认值，可在创建任务时覆盖。
                    </HelpTip>
                  </span>
                </div>
                <div className="ds-setting-row-control">
                  <label className="ds-check-label">
                    <input
                      type="checkbox"
                      checked={rules.allowEgress}
                      onChange={(e) => setRules({ ...rules, allowEgress: e.target.checked })}
                    />
                    <span>允许 Worker 访问外部网络</span>
                  </label>
                </div>
              </section>

              {!projectId && <GlobalTrafficRetentionRow state={trafficRetention} inputClassName={inputCls} />}

              <section className="ds-setting-row">
                <div className="ds-setting-row-copy">
                  <span className="ds-field-label">
                    最低关注级别
                    <HelpTip>
                      自动验证、默认列表与报告的最低严重度门槛。
                    </HelpTip>
                  </span>
                </div>
                <div className="ds-setting-row-control">
                  <SearchableSelect
                    value={rules.minVerifySeverity ?? "medium"}
                    onChange={(next) =>
                      setRules({
                        ...rules,
                        minVerifySeverity: next as EffectiveRules["minVerifySeverity"],
                      })
                    }
                    options={[
                      { value: "critical", label: "critical · 仅严重" },
                      { value: "high", label: "high · 高危及以上" },
                      { value: "medium", label: "medium · 中危及以上（推荐）" },
                      { value: "low", label: "low · 低危及以上" },
                      { value: "info", label: "info · 全部" },
                    ]}
                    placeholder="选择最低关注级别…"
                    ariaLabel="最低关注级别"
                    clearable={false}
                    className="block w-full [&>button]:w-full"
                  />
                </div>
              </section>

              {effectiveFindingProtocol && (
                <FindingProtocolEditor
                  value={findingProtocol}
                  effective={effectiveFindingProtocol}
                  onChange={setFindingProtocol}
                  allowInherit={Boolean(projectId)}
                  embedded
                />
              )}
            </div>

            <section className="ds-surface">
              <div className="ds-surface-head">
                <h3 className="ds-surface-title">
                  Hub 自驱与护栏
                  <HelpTip>
                    {projectId ? "未覆盖项继承全局，任务页可随时暂停或恢复。" : "全局默认值，项目可覆盖。"}
                  </HelpTip>
                </h3>
                <label className="ds-check-label">
                  <input
                    type="checkbox"
                    checked={rules.hubEnabled}
                    onChange={(e) => setRules({ ...rules, hubEnabled: e.target.checked })}
                  />
                  <span>启用 Hub 自驱</span>
                </label>
              </div>
              <div className="ds-surface-body">
                <div className="ds-grid-4">
                  {numField("maxHubRounds", "Hub 轮次上限", "0 表示不限")}
                  {numField("maxIntentsPerDecision", "单次派发上限")}
                  {numField("maxFollowupsPerJob", "每 Job 派生上限", "单个任务的最大自动验证数")}
                  {numField("maxFollowupDepth", "派生最大深度", "0 为直接任务，验证一般为 1")}
                  {numField("maxAutoRetries", "失败重试上限")}
                  {numField("maxNoProgressRounds", "无进展轮次上限", "连续无进展达到此次数后转人工，0 关闭")}
                  {numField("auditTimeoutSec", "审计超时（秒）")}
                  {numField("verifyTimeoutSec", "验证超时（秒）")}
                </div>
              </div>
            </section>

            <section className="ds-surface">
              <div className="ds-surface-head">
                <h3 className="ds-surface-title">
                  <span>配置中心 · 运行时护栏</span>
                  <HelpTip>
                    优先级：任务覆盖 &gt; 角色配置 &gt; 项目策略 &gt; 平台默认。修改立即写入数据库，下一 Job 生效；填 0 表示不限制或关闭检测。
                  </HelpTip>
                </h3>
              </div>
              <div className="ds-surface-body">
                <div className={projectId ? "ds-grid-3" : "ds-grid-4"}>
                  {numField("stallSec", "产出停滞窗口（秒）", "运行中任务超过此时长无有效输出则判失败，0 关闭。")}
                  {numField("shellCommandTimeoutSec", "单条 Shell 命令超时（秒）", "仅限制受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用（10–10800 秒）。")}
                  {numField("jobTokenMaxRequests", "Job Token 请求上限", "单个 Job 经模型网关的请求上限，0 不限。")}
                  {!projectId && numField("provisionTimeoutSec", "起沙箱超时（秒）", "准备沙箱超过此时长判失败，仅平台可配。")}
                </div>
              </div>
            </section>

            <div className="ds-save-bar">
              <span className="ds-surface-meta">下一 Job 生效，不影响运行中任务</span>
              <button
                onClick={saveRules}
                disabled={rulesBusy || providerInvalid}
                className="ds-primary-btn"
              >
                <FloppyDisk size={14} /> {rulesBusy ? "保存中…" : rulesSaved ? "已保存" : rulesFailed ? "保存失败" : "保存规则"}
              </button>
            </div>
          </div>
        )}
        {activeTab === "assets" && !projectId && <SharedAssetsPanel projectId={null} />}

        {activeTab === "roles" && (
          <RoleWorkbench
            projectId={projectId}
            defaultView={searchParams.get("tab") === "observability" ? "observability" : "roles"}
            initialObservabilityProjectId={searchParams.get("project_id")}
            initialObservabilitySignal={searchParams.get("signal") === "attention" ? "attention" : undefined}
            roles={roles}
            globalConfigs={globalConfigs}
            projConfigs={projConfigs}
            credentials={credentials}
            sources={sources}
            sourceDetails={sourceDetails}
            loadError={agentLoadError}
            busy={configWrite === "save"}
            removing={configWrite === "remove"}
            saved={configSaved}
            readRevoked={globalReadRevoked || (projectId !== null && revokedProjectId === projectId)}
            removedConfigId={removedConfigId}
            onSaveConfig={saveRoleConfig}
            onInstructionsSynced={reload}
            onRemoveProjectConfig={projectId ? (roleId) => void removeProjectConfig(roleId) : undefined}
            onCreateRole={!projectId ? async (body) => {
              await api.createRole(body);
              flash("角色已创建（默认可用，由 Hub 决定是否派发）");
              reload();
            } : undefined}
            onUpdateRole={!projectId ? async (roleId, body) => {
              await api.updateRole(roleId, body);
              flash("角色已保存（下一 job 生效）");
              reload();
            } : undefined}
            onDeleteRole={!projectId ? async (roleId) => {
              try {
                await api.deleteRole(roleId);
                flash("已删除");
                reload();
              } catch (e) {
                flash(`删除失败：${e instanceof Error ? e.message : String(e)}`, "error");
                throw e;
              }
            } : undefined}
          />
        )}

        {activeTab === "users" && !projectId && <UsersPanel />}
        {activeTab === "account" && !projectId && <AccountPanel />}
        {activeTab === "transfer" && !projectId && <TransferPanel projectId={null} scope="platform" />}
        {activeTab === "credentials" && !projectId && <CredentialsPanel />}

        {activeTab === "tokens" && !projectId && <TokensPanel />}

        {activeTab === "sources" && (
          <div className="ds-settings-column">
            <section className="ds-surface">
              <div className="ds-surface-head">
                <h3 className="ds-surface-title">
                  模块源
                  <HelpTip>
                    集中托管 Agent 插件与 Skill 的 Git 仓库；批准启用后对后续新 Job 生效。
                  </HelpTip>
                </h3>
                <span className="ds-pill">{sources.length} 个源</span>
              </div>

              {sources.length === 0 ? (
                <div className="ds-surface-body">
                  <p className="ds-field-hint">暂无已登记的平台模块源。</p>
                </div>
              ) : (
                <div>
                  {sources.map((s) => (
                    <div key={s.id} className="ds-surface-section">
                      <div className="flex flex-col gap-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-semibold text-[var(--text)]">{s.name}</span>
                          <span className="rounded bg-[var(--surface-tint-strong)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--muted)]">
                            {s.branch}
                          </span>
                          {s.official && (
                            <span className="rounded-full border border-[var(--line-strong)] bg-[var(--surface-tint-strong)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                              内置离线目录
                            </span>
                          )}
                          {(() => {
                            const trust = s.trust_status;
                            const badge =
                              trust === "trusted" && s.enabled
                                ? { text: "已信任", cls: "border-[var(--toast-ok-border)] bg-[var(--toast-ok-bg)] text-[var(--toast-ok-fg)]" }
                                : trust === "disabled"
                                  ? { text: "已禁用", cls: "border-[var(--toast-error-border)] bg-[var(--toast-error-bg)] text-[var(--toast-error-fg)]" }
                                  : { text: trust ? "待审批" : "状态未知", cls: "border-[var(--toast-warn-border)] bg-[var(--toast-warn-bg)] text-[var(--toast-warn-fg)]" };
                            return (
                              <span className={`rounded-full border px-2 py-0.5 font-mono text-[11px] ${badge.cls}`}>
                                {badge.text}
                              </span>
                            );
                          })()}
                          <span className="ml-auto font-mono text-[12px] text-[var(--muted)]">
                            {s.module_count ?? sourceDetails[s.id]?.catalog_json.length ?? "未知"} 模块
                          </span>
                        </div>
                        {s.official && (
                          <p className="text-[12px] text-[var(--muted)]">
                            随 DeepSonar 镜像离线内置，提供 Hub 编排与结果摘要基础能力，不依赖外网克隆。
                          </p>
                        )}
                        <div className="truncate font-mono text-[12px] text-[var(--muted)]" title={s.repo_url}>
                          {s.repo_url}
                        </div>
                        {!s.official && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[var(--muted)]">
                            <span>
                              {s.last_commit_sha ? `commit ${s.last_commit_sha.slice(0, 10)}` : "无 commit 记录"}
                              {s.last_content_hash ? ` · hash ${s.last_content_hash.slice(0, 10)}` : ""}
                              {s.synced_by ? ` · by ${s.synced_by}` : ""}
                            </span>
                            <span>
                              最近检查：{s.last_checked_at ? new Date(s.last_checked_at).toLocaleString() : "未知"}
                              {s.last_sync_error && <span className="text-[var(--toast-warn-fg)]"> · {s.last_sync_error}</span>}
                            </span>
                            <span>
                              {`${s.synced_at ? `live 核验于 ${new Date(s.synced_at).toLocaleString()}` : "live 未核验"}${s.age_seconds === undefined ? " · 新鲜度未知" : s.age_seconds === null ? " · 从未成功核验" : ` · ${s.stale === undefined ? "状态未知" : s.stale ? "陈旧" : "新鲜"}（${Math.floor(s.age_seconds / 3600)}h）`}`}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="border-t border-[var(--line)] pt-2.5">
                        <SkillSourceCatalogActions
                          source={s}
                          scopeKey={projectId ?? globalSection}
                          onChanged={async () => {
                            const request = credentialRequestId.current;
                            const list = await api.skillSources();
                            if (request === credentialRequestId.current) setSources(list);
                          }}
                          onDelete={
                            canManageSources
                              ? async () => {
                                  await api.deleteSkillSource(s.id);
                                  flash("已删除平台源");
                                  reload();
                                }
                              : undefined
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {canManageSources && (
              <section className="ds-surface">
                <div className="ds-surface-head">
                  <h3 className="ds-surface-title">登记平台模块源</h3>
                </div>
                <div className="ds-surface-body">
                  <div className="ds-grid-3">
                    <label className="ds-field">
                      <span className="ds-field-label">名称</span>
                      <input
                        value={newSource.name}
                        onChange={(e) => setNewSource({ ...newSource, name: e.target.value })}
                        className={inputCls}
                        placeholder="如 team-agent-skills"
                      />
                    </label>
                    <label className="ds-field">
                      <span className="ds-field-label">仓库地址</span>
                      <input
                        value={newSource.repo_url}
                        onChange={(e) => setNewSource({ ...newSource, repo_url: e.target.value })}
                        className={inputCls}
                        placeholder="https://github.com/example/team-agent-skills"
                      />
                    </label>
                    <label className="ds-field">
                      <span className="ds-field-label">分支</span>
                      <input
                        value={newSource.branch}
                        onChange={(e) => setNewSource({ ...newSource, branch: e.target.value })}
                        className={inputCls}
                        placeholder="默认 main"
                      />
                    </label>
                  </div>
                </div>
                <div className="ds-surface-footer">
                  <span className="ds-surface-meta">仅支持 https Git 地址</span>
                  <button
                    onClick={async () => {
                      if (!newSource.name.trim() || !newSource.repo_url.trim()) return flash("名称与仓库地址必填", "error");
                      try {
                        const registered = await api.createSkillSource({
                          name: newSource.name.trim(),
                          repo_url: newSource.repo_url.trim(),
                          branch: newSource.branch.trim() || "main",
                        });
                        setNewSource({ name: "", repo_url: "", branch: "main" });
                        flash(formatSkillSourceRegistrationFlash(registered));
                        reload();
                      } catch (e) {
                        flash(`添加失败：${e instanceof Error ? e.message : e}`, "error");
                      }
                    }}
                    className="ds-primary-btn"
                  >
                    <Plus size={14} weight="bold" className="block" />登记
                  </button>
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

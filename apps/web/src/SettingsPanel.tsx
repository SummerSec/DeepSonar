import { ProjectRuntimeImageAuthority } from "./components/ProjectRuntimeImageAuthority";
import { FloppyDisk, GearSix, PencilSimple, Plus, Trash, X } from "@phosphor-icons/react";
import { ROLE_UI_COLOR_PATTERN } from "@deepsonar/shared-types";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  api,
  type EffectiveRules,
  type GlobalRoleConfigEntry,
  type ProjectRole,
  type ProjectRoleConfigEntry,
  type ProviderCredential,
  type ProjectSettings,
  type FindingProtocolConfig,
  type EffectiveFindingProtocol,
  type RoleConfigInput,
  type RoleConfigView,
  type SkillSource,
  type SkillSourceDetail,
} from "./api";
import { useAuth } from "./auth";
import { canAccessAnyScope } from "./permissions";

import { TokensPanel } from "./TokensPanel";
import { CredentialsPanel } from "./CredentialsPanel";
import { RoleConfigEditor } from "./RoleConfigEditor";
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
import { MarkdownView } from "./MarkdownView";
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

// ---------- 角色表单状态（§8.3） ----------

interface RoleForm {
  id: string | null;
  name: string;
  title: string;
  description: string;
  builtin: boolean;
  kind: "hub" | "system" | "role";
}

const EMPTY_ROLE: RoleForm = {
  id: null,
  name: "",
  title: "",
  description: "",
  builtin: false,
  kind: "role",
};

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
  const [rulesSaved, setRulesSaved] = useState(false);
  const [rulesFailed, setRulesFailed] = useState(false);
  const [configSaved, setConfigSaved] = useState(false);
  const [configFailed, setConfigFailed] = useState(false);
  const [cliActive, setCliActive] = useState<Record<string, number>>({});
  const [providerActive, setProviderActive] = useState<Record<string, number>>({});
  const [trafficRetentionInput, setTrafficRetentionInput] = useState("");
  const [storedTrafficRetention, setStoredTrafficRetention] = useState<number | null>(null);
  const [effectiveTrafficRetention, setEffectiveTrafficRetention] = useState(30);
  const [sources, setSources] = useState<SkillSource[]>([]);
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [credentialLoad, setCredentialLoad] = useState<{ projectId: string; status: "loading" | "loaded" | "error" } | null>(null);
  const credentialRequestId = useRef(0);
  const [projectSettingsLoad, setProjectSettingsLoad] = useState<{ projectId: string; status: "loading" | "loaded" | "error" } | null>(null);
  const [sourceDetails, setSourceDetails] = useState<Record<string, SkillSourceDetail>>({});
  const [newSource, setNewSource] = useState({ name: "", repo_url: "", branch: "main" });
  const [roles, setRoles] = useState<ProjectRole[]>([]);
  const [roleForm, setRoleForm] = useState<RoleForm>(EMPTY_ROLE);
  // 角色即配置：全局缺省清单 + 项目视角清单 + 正在编辑运行配置的角色 id
  const [globalConfigs, setGlobalConfigs] = useState<GlobalRoleConfigEntry[]>([]);
  const [projConfigs, setProjConfigs] = useState<ProjectRoleConfigEntry[]>([]);
  const [configRoleId, setConfigRoleId] = useState<string | null>(null);
  const [configBusy, setConfigBusy] = useState(false);
  const canManageSources = canAccessAnyScope(me, ["skills:write"]) && !me?.actor?.project_id;
  const feedbackScope = `${projectId ?? "global"}:${globalSection}`;
  const { message, kind, flash, clear } = useOperationFeedback(feedbackScope);
  const { message: agentLoadError, kind: loadKind, flash: flashLoadError, clear: clearLoadError } = useOperationFeedback(feedbackScope);

  const reload = () => {
    const credentialRequest = ++credentialRequestId.current;
    if (!projectId && visibleGlobalTabs.length === 0) {
      setCredentials([]);
      setCredentialLoad(null);
      clearLoadError();
      return;
    }
    const requests: Promise<unknown>[] = [];
    let loadFailed = false;
    const showAgentLoadError = (label: string, error: unknown) => {
      if (credentialRequest !== credentialRequestId.current) return;
      loadFailed = true;
      const detail = error instanceof Error ? error.message : String(error);
      flashLoadError(`${label}加载失败：${detail}`, "error");
    };
    const dataNeeds = settingsSectionDataNeeds(projectId, globalSection);
    const canLoadTab = (key: Tab) => Boolean(projectId || visibleGlobalTabs.includes(key));
    if (dataNeeds.agent && canLoadTab("roles")) {
      requests.push(api.globalRoleConfigs().then(setGlobalConfigs).catch((error) => showAgentLoadError("全局 Agent 配置", error)));
    }
    if (projectId) {
      setProjectSettingsLoad({ projectId, status: "loading" });
      // 项目模式：角色带启用态 + 角色配置来源（项目覆盖/全局缺省/未配置）
      requests.push(api.projectRoles(projectId).then(setRoles).catch((error) => showAgentLoadError("项目角色", error)));
      requests.push(api.projectRoleConfigs(projectId).then(setProjConfigs).catch((error) => showAgentLoadError("项目 Agent 配置", error)));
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
        .then((list) =>
          setRoles(
            list.map((r) => ({ ...r, enabled: false, default_enabled: false })),
          ),
        )
        .catch((error) => showAgentLoadError("内置 Agent", error)));
    } else if (globalSection === "platform" && canLoadTab("rules")) {
      requests.push(api.globalSettings().then((g) => {
        if (credentialRequest !== credentialRequestId.current) return;
        setStoredGlobalRules(g.rules);
        setRules(g.effective_rules);
        setFindingProtocol(g.finding_protocol);
        setEffectiveFindingProtocol(g.effective_finding_protocol);
        setCliActive(g.active_by_agent_cli ?? {});
        setProviderActive(g.active_by_provider ?? {});
        const storedRetention = typeof g.rules?.traffic_audit_retention_days === "number"
          ? g.rules.traffic_audit_retention_days
          : null;
        setStoredTrafficRetention(storedRetention);
        setTrafficRetentionInput(storedRetention !== null ? String(storedRetention) : "");
        setEffectiveTrafficRetention(
          typeof g.effective_traffic_audit_retention_days === "number"
            ? g.effective_traffic_audit_retention_days
            : (storedRetention ?? g.default_traffic_audit_retention_days ?? 30),
        );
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

  const saveRules = async () => {
    if (!rules) return;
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
      ruleBody.maxConcurrentByProvider = rules.maxConcurrentByProvider ?? {};
      const trimmedRetention = trafficRetentionInput.trim();
      let parsedRetention: number | null = null;
      if (trimmedRetention !== "") {
        const parsed = Number(trimmedRetention);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
          setRulesFailed(true);
          flash("流量审计默认保留天数须为 1–3650 的整数，或留空恢复默认 30 天", "error");
          return;
        }
        parsedRetention = parsed;
      }
      if (parsedRetention !== storedTrafficRetention) {
        ruleBody.traffic_audit_retention_days = parsedRetention;
      }
    }
    // 项目调度配额由 ProjectJobQuotaSection 独立保存（#644），此处不捎带
    setRulesBusy(true);
    setRulesSaved(false);
    setRulesFailed(false);
    try {
      if (projectId) {
        await api.patchSettings(projectId, { rules: ruleBody, finding_protocol: findingProtocol });
      } else {
        // 全局模式：写入 global_settings（项目未覆盖时的默认值）
        await api.patchGlobalSettings({ rules: ruleBody, finding_protocol: findingProtocol });
      }
      flash("规则已保存（下一 job 生效）");
      setRulesSaved(true);
      window.setTimeout(() => setRulesSaved(false), 2000);
      reload();
    } catch (e) {
      setRulesFailed(true);
      flash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setRulesBusy(false);
    }
  };

  // ---------- 角色（hub 可下发清单 + 运行配置） ----------

  /** 保存角色运行配置（全局缺省 / 项目覆盖共用；全量声明式 PUT） */
  const saveRoleConfig = async (roleId: string, body: RoleConfigInput) => {
    setConfigBusy(true);
    setConfigSaved(false);
    setConfigFailed(false);
    try {
      if (projectId) await api.putProjectRoleConfig(projectId, roleId, body);
      else await api.putGlobalRoleConfig(roleId, body);
      flash(projectId ? "项目覆盖已保存（下一 job 生效）" : "全局缺省已保存（下一 job 生效）");
      setConfigSaved(true);
      window.setTimeout(() => {
        setConfigRoleId(null);
        setConfigSaved(false);
      }, 1200);
      reload();
    } catch (e) {
      setConfigFailed(true);
      flash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setConfigBusy(false);
    }
  };

  /** 移除项目覆盖（回落到全局缺省） */
  const removeProjectConfig = async (roleId: string) => {
    if (!projectId) return;
    try {
      await api.deleteProjectRoleConfig(projectId, roleId);
      flash("已移除项目覆盖（回落全局缺省）");
      reload();
    } catch (e) {
      flash(`移除失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const saveRole = async () => {
    try {
      const body = {
        title: roleForm.title.trim(),
        description: roleForm.description.trim(),
      };
      if (roleForm.id) {
        await api.updateRole(roleForm.id, body);
        flash("角色已保存（下一 job 生效）");
      } else {
        if (!roleForm.name.trim()) return flash("角色标识必填", "error");
        await api.createRole({ name: roleForm.name.trim(), ...body });
        flash("角色已创建（默认可用，由 Hub 决定是否派发）");
      }
      setRoleForm(EMPTY_ROLE);
      reload();
    } catch (e) {
      flash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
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

  const setProviderLimit = (provider: "anthropic" | "openai", raw: string) => {
    setRules((current) => {
      if (!current) return current;
      const next = { ...(current.maxConcurrentByProvider ?? {}) };
      if (raw === "") delete next[provider];
      else next[provider] = Math.max(0, Number(raw));
      return { ...current, maxConcurrentByProvider: next };
    });
  };

  // ---------- 角色行（运行配置入口 + 配置来源徽标） ----------

  const globalConfigOf = (roleId: string): RoleConfigView | null =>
    globalConfigs.find((c) => c.role_id === roleId) ?? null;
  const projConfigOf = (roleId: string) => projConfigs.find((c) => c.role_id === roleId) ?? null;
  /** kind 只读徽标：Hub / 系统角色；普通角色不展示 */
  const kindBadge = (kind: string) =>
    kind === "hub" ? (
      <span className="kind-badge kind-badge-hub">
        Hub 中枢
      </span>
    ) : kind === "system" ? (
      <span className="kind-badge kind-badge-system">
        系统角色
      </span>
    ) : null;

  /** 项目模式：配置来源徽标（项目覆盖 / 全局缺省 / 未配置） */
  const sourceBadge = (roleId: string) => {
    const src = projConfigOf(roleId)?.config_source;
    if (src === "project")
      return (
        <span className="rounded-full bg-acc-500/[.07] px-2 py-1 font-mono text-[9px] text-acc-400 ring-1 ring-acc-400/15">项目覆盖</span>
      );
    if (src === "global")
      return (
        <span className="rounded-full bg-white/[.035] px-2 py-1 font-mono text-[9px] text-zinc-500 ring-1 ring-white/[.06]">全局缺省</span>
      );
    return (
      <span className="theme-chip rounded-full px-2 py-1 font-mono text-[9px] text-zinc-600 ring-1">未配置</span>
    );
  };

  /** 单个角色行：启用勾选（项目）+ 模板编辑入口（全局）+ 运行配置编辑器 */
  const renderRoleRow = (r: ProjectRole) => {
    const globalCfg = globalConfigOf(r.id);
    const projEntry = projConfigOf(r.id);
    const editing = configRoleId === r.id;
    const kindTone =
      r.kind === "system"
        ? "bg-amber-400/[.06] ring-amber-400/30 hover:bg-amber-400/[.09] hover:ring-amber-400/45"
        : r.kind === "hub"
          ? "bg-violet-400/[.06] ring-violet-400/30 hover:bg-violet-400/[.09] hover:ring-violet-400/45"
          : "bg-white/[.022] ring-white/[.055] hover:bg-white/[.038] hover:ring-white/[.09]";
    const editingTone =
      r.kind === "system"
        ? "bg-amber-400/[.1] ring-amber-400/45"
        : r.kind === "hub"
          ? "bg-violet-400/[.1] ring-violet-400/45"
          : "bg-acc-500/[.045] ring-acc-400/25";
    return (
      <div
        key={r.id}
        className={`role-card min-w-0 rounded-[22px] p-4 ring-1 transition-all ${editing ? "sm:col-span-2 xl:col-span-3" : ""} ${
          roleForm.id === r.id || editing ? editingTone : kindTone
        } ${r.kind === "system" ? "shadow-[inset_3px_0_0_#f0a35e]" : r.kind === "hub" ? "shadow-[inset_3px_0_0_#c084fc]" : ""}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1.5">
          {projectId ? (
            <span className="flex items-center gap-1.5">
              {r.kind === "role" && typeof r.ui_color === "string" && ROLE_UI_COLOR_PATTERN.test(r.ui_color) && (
                <span
                  className="inline-block size-2.5 rounded-full ring-1 ring-white/20"
                  style={{ background: r.ui_color }}
                  title={`工作角色专色 ${r.ui_color}`}
                  aria-label={`工作角色专色 ${r.ui_color}`}
                />
              )}
              <span className="font-mono text-[13px] font-medium text-zinc-100">{r.name}</span>
              <span className="text-[11px] text-zinc-500">{r.title}</span>
            </span>
          ) : (
            <button
              onClick={() =>
                setRoleForm({
                  id: r.id,
                  name: r.name,
                  title: r.title,
                  description: r.description,
                  builtin: r.builtin,
                  kind: r.kind,
                })
              }
              className="flex items-center gap-1.5 text-left"
              title="编辑角色职责"
            >
              {r.kind === "role" && typeof r.ui_color === "string" && ROLE_UI_COLOR_PATTERN.test(r.ui_color) && (
                <span
                  className="inline-block size-2.5 rounded-full ring-1 ring-white/20"
                  style={{ background: r.ui_color }}
                  title={`工作角色专色 ${r.ui_color}`}
                  aria-label={`工作角色专色 ${r.ui_color}`}
                />
              )}
              <span className="font-mono text-[13px] font-medium text-zinc-100">{r.name}</span>
              <span className="text-[11px] text-zinc-500">{r.title}</span>
              <PencilSimple size={12} className="text-zinc-600" />
            </button>
          )}
          {kindBadge(r.kind)}
          {r.builtin && r.kind === "role" && (
            <span className="rounded-full bg-white/[.03] px-2 py-1 font-mono text-[9px] text-zinc-600 ring-1 ring-white/[.05]">内置</span>
          )}
          {projectId && sourceBadge(r.id)}
          {!projectId && (
            <span className="font-mono text-[9px] text-zinc-600">
              {globalCfg
                ? `职责配置 · v${globalCfg.version}`
                : "未配置"}
            </span>
          )}
          </div>
          {/* 运行配置入口：全局=编辑缺省；项目=添加/编辑覆盖 */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            onClick={() => setConfigRoleId(editing ? null : r.id)}
            className="flex items-center gap-1 whitespace-nowrap rounded-full bg-white/[.035] px-3 py-1.5 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.06] transition-colors hover:bg-acc-500/[.07] hover:text-acc-300 hover:ring-acc-400/20"
            title={projectId ? "项目覆盖：指令 / 平台工具 / 模块" : "全局缺省：指令 / 平台工具 / 模块"}
          >
            <GearSix size={12} />
            {projectId ? (projEntry?.project_config_id ? "编辑覆盖" : "添加覆盖") : "角色配置"}
          </button>
          {projectId && projEntry?.project_config_id && (
            <button
              onClick={() => removeProjectConfig(r.id)}
              className="flex items-center gap-1 whitespace-nowrap rounded-full bg-red-400/[.05] px-3 py-1.5 font-mono text-[10px] text-red-300 ring-1 ring-red-300/15 transition-colors hover:bg-red-400/[.09]"
              title="删除项目覆盖，回落全局缺省"
            >
              <Trash size={11} /> 移除覆盖
            </button>
          )}
          </div>
        </div>
        {r.description && (
          <div className={`mt-3 text-[11px] leading-5 text-zinc-600 ${projectId && r.kind === "role" ? "pl-6" : ""}`}>
            <MarkdownView markdown={r.description} controls={false} />
          </div>
        )}
        {editing && (
          <div className="mt-4 border-t border-white/[.05] pt-4">
            <RoleConfigEditor
              title={`${projectId ? "项目覆盖" : "全局缺省配置"} · ${r.name}`}
              roleName={r.name}
              roleKind={r.kind}
              projectId={projectId ?? undefined}
              initial={projectId ? (projEntry?.project_config ?? globalCfg) : globalCfg}
              credentials={
                projectId
                  ? credentials.filter((c) => c.project_id === null || c.project_id === projectId)
                  : credentials.filter((c) => c.project_id === null)
              }
              sources={sources}
              sourceDetails={sourceDetails}
              busy={configBusy}
              saved={configSaved}
              failed={configFailed}
              onSave={(body) => saveRoleConfig(r.id, body)}
              onCancel={() => setConfigRoleId(null)}
            />
            {projectId && projEntry?.project_config_id && (
              <div className="mt-1 font-mono text-[12px] text-zinc-600">
                已有项目覆盖（v{projEntry.project_config_version}）：表单已载入项目实时配置，保存将整体替换现有覆盖。
              </div>
            )}
          </div>
        )}
      </div>
    );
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
                  <div className="ds-grid-2">
                    {(["anthropic", "openai"] as const).map((provider) => (
                      <div key={provider} className="ds-field">
                        <div className="ds-field-head">
                          <label className="ds-field-label font-mono">{provider}</label>
                          <span className="ds-field-meta">运行 {providerActive[provider] ?? 0}</span>
                        </div>
                        <input
                          type="number"
                          min={0}
                          placeholder="不限"
                          value={rules?.maxConcurrentByProvider?.[provider] ?? ""}
                          onChange={(event) => setProviderLimit(provider, event.target.value)}
                          className={inputCls}
                        />
                      </div>
                    ))}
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

              {!projectId && (
                <section className="ds-setting-row">
                  <div className="ds-setting-row-copy">
                    <label htmlFor="global-traffic-retention-days" className="ds-field-label">
                      流量审计默认保留天数
                      <HelpTip>
                        保留期内无论大小全量保存，到期后自动物理清理。留空恢复默认 30 天，各项目可在流量审计页单独覆盖；仅影响新采集记录。
                      </HelpTip>
                    </label>
                    <span className="ds-field-hint">
                      当前生效：{effectiveTrafficRetention} 天（保留期内不限流量大小）
                    </span>
                  </div>
                  <div className="ds-setting-row-control">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        id="global-traffic-retention-days"
                        type="number"
                        min={1}
                        max={3650}
                        placeholder="默认 30 天"
                        value={trafficRetentionInput}
                        onChange={(e) => setTrafficRetentionInput(e.target.value)}
                        className={`${inputCls} max-w-[180px]`}
                      />
                      {trafficRetentionInput.trim() !== "" && (
                        <button
                          type="button"
                          onClick={() => setTrafficRetentionInput("")}
                          className="ds-chip-btn"
                        >
                          恢复默认 30 天
                        </button>
                      )}
                    </div>
                  </div>
                </section>
              )}

              <section className="ds-setting-row">
                <div className="ds-setting-row-copy">
                  <span className="ds-field-label">
                    最低关注级别
                    <HelpTip>
                      达到该级别的 Finding 会自动验证，队列按高危优先。更低级别可在画布手动处理。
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
                disabled={rulesBusy}
                className="ds-primary-btn"
              >
                <FloppyDisk size={14} /> {rulesBusy ? "保存中…" : rulesSaved ? "已保存" : rulesFailed ? "保存失败" : "保存规则"}
              </button>
            </div>
          </div>
        )}
        {activeTab === "assets" && !projectId && <SharedAssetsPanel projectId={null} />}

        {activeTab === "roles" && (
          <div className="flex flex-col gap-3">
            <div className="settings-role-intro flex items-center gap-1 text-[13px] text-zinc-400">
              {projectId ? "项目角色启用与覆盖" : "角色注册与全局运行缺省"}
              <HelpTip>
                {projectId ? (
                  <>
                    本项目只声明与全局缺省的差异：<strong>启用 Hub 可派发的角色，并在确有需要时覆盖运行配置</strong>。
                    未覆盖项继续继承全局值，避免项目配置漂移。
                  </>
                ) : (
                  <>
                    系统角色由调度器调用，工作角色由 Hub 按意图派发。先为需要使用的角色设置<strong>可信的全局运行配置</strong>，
                    再由各项目决定启用范围或少量覆盖。点击角色名称编辑 Hub 可见的职责描述。
                  </>
                )}
              </HelpTip>
            </div>

            {/* Hub 与 系统角色分开展示，颜色显著不同 */}
            {roles.some((r) => r.kind === "hub") && (
              <>
                <div className="mt-1 flex flex-wrap items-baseline gap-2">
                  <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.14em] text-violet-300">
                    Hub 中枢
                    <HelpTip>决策与派发；与调度内核系统角色不同色</HelpTip>
                  </span>
                </div>
                <div className="ds-role-card-grid">
                  {roles.filter((r) => r.kind === "hub").map(renderRoleRow)}
                </div>
              </>
            )}
            {roles.some((r) => r.kind === "system") && (
              <>
                <div className="mt-1 flex flex-wrap items-baseline gap-2">
                  <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.14em] text-amber-300">
                    系统角色（调度内核）
                    <HelpTip>verify / report 等由调度器调用，非 Hub 派发</HelpTip>
                  </span>
                </div>
                <div className="ds-role-card-grid">
                  {roles.filter((r) => r.kind === "system").map(renderRoleRow)}
                </div>
              </>
            )}

            {/* 普通角色分组：全局=注册表；项目=启用勾选 + 项目覆盖 */}
            <div className="mt-1 font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">
              {projectId ? "工作角色（Hub 可下发）" : "工作角色注册表（Hub 可下发）"}
            </div>
            <div className="ds-role-card-grid">
              {roles.filter((r) => r.kind === "role").map(renderRoleRow)}
              {!agentLoadError && roles.filter((r) => r.kind === "role").length === 0 && (
                <div className="col-span-full py-2 font-mono text-[13px] text-zinc-600">角色注册表为空，请检查当前 schema 基线数据</div>
              )}
            </div>

            {/* 角色/模板编辑表单：仅全局模式（项目设置只负责启用与覆盖） */}
            {!projectId && (
            <div className="role-form-panel surface-shell mt-4"><div className="surface-core flex flex-col gap-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">
                  {roleForm.id ? `编辑 ${roleForm.name}` : "新建自定义角色"}
                  {roleForm.id && roleForm.kind !== "role" && (
                    <span className={`ml-2 rounded px-1.5 text-[11px] normal-case ${
                      roleForm.kind === "hub"
                        ? "border border-violet-400/35 bg-violet-400/10 text-violet-200"
                        : "border border-amber-400/35 bg-amber-400/10 text-amber-200"
                    }`}>
                      {roleForm.kind === "hub" ? "Hub 中枢" : "系统角色（调度内核）"}
                      ：可改展示名、职责与角色配置，不可删除或修改 kind
                    </span>
                  )}
                </span>
                <button
                  onClick={() => setRoleForm(EMPTY_ROLE)}
                  className="flex items-center gap-1 rounded-md border border-ink-700 px-2 py-0.5 font-mono text-[12px] text-zinc-400 hover:border-ink-600 hover:text-zinc-200"
                >
                  <Plus size={12} weight="bold" className="block" />新建
                </button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>标识（job 类型名）</label>
                  <input
                    value={roleForm.name}
                    onChange={(e) => setRoleForm({ ...roleForm, name: e.target.value })}
                    disabled={Boolean(roleForm.id)}
                    className={`${inputCls} disabled:opacity-50`}
                    placeholder="如 threat_model"
                  />
                </div>
                <div>
                  <label className={labelCls}>展示名</label>
                  <input
                    value={roleForm.title}
                    onChange={(e) => setRoleForm({ ...roleForm, title: e.target.value })}
                    className={`${inputCls} disabled:opacity-50`}
                    placeholder="如 威胁建模"
                  />
                </div>
              </div>
              <div>
                <label className={labelCls}>能力描述（hub 决策时看到的角色说明）</label>
                <textarea
                  value={roleForm.description}
                  onChange={(e) => setRoleForm({ ...roleForm, description: e.target.value })}
                  rows={2}
                  className={`${inputCls} resize-y`}
                  placeholder="这个角色擅长什么、适合接什么意图"
                />
              </div>
              <div className="mt-1 flex gap-2">
                <button
                  onClick={saveRole}
                  className="flex items-center gap-1.5 rounded-md bg-acc-500 px-3 py-1.5 text-[14px] font-medium text-ink-950 transition-colors hover:bg-acc-400"
                >
                  <FloppyDisk size={13} /> {roleForm.id ? "保存" : "创建"}
                </button>
                {roleForm.id && roleForm.kind === "role" && (
                  <button
                    onClick={async () => {
                      try {
                        await api.deleteRole(roleForm.id!);
                      } catch (e) {
                        flash(`删除失败：${e instanceof Error ? e.message : e}`, "error");
                        return;
                      }
                      setRoleForm(EMPTY_ROLE);
                      flash("已删除");
                      reload();
                    }}
                    className="flex items-center gap-1.5 rounded-md border border-red-900/60 px-3 py-1.5 text-[14px] text-red-300 transition-colors hover:bg-red-950/40"
                  >
                    <Trash size={13} /> 删除
                  </button>
                )}
              </div>
            </div></div>
            )}
          </div>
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

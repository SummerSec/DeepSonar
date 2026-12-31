import { X } from "@phosphor-icons/react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Layers,
  Lock,
  RotateCw,
  Save,
  Search,
  Settings,
  Wrench,
} from "kubai-icons-react";
import {
  allowedPlatformTools,
  requiredPlatformTools,
  resolvePlatformTools,
  type PlatformToolConfig,
  type PlatformToolName,
} from "@deepsonar/shared-types";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  api,
  roleConfigUpdateFields,
  type ProviderCredential,
  type RoleConfigInput,
  type RoleConfigView,
  type SkillSource,
  type SkillSourceDetail,
} from "./api";
import { ApiRequestError } from "./login-error";
import { RoleInstructionsSection } from "./components/RoleInstructionsSection";
import { CliIcon } from "./components/CliBadge";
import { SearchableSelect } from "./SearchableSelect";
import { RoleModulePicker } from "./components/RoleModulePicker";
import { HelpTip } from "./ui";
import {
  PLATFORM_TOOL_GROUPS,
  PLATFORM_TOOL_META,
  countChangedPlatformTools,
  groupAllowedPlatformTools,
  toggleToolGroup,
  type PlatformToolFilterStatus,
  type PlatformToolGroupId,
} from "./platform-tool-groups";

/**
 * 角色配置编辑器（单屏分段工作台）：运行偏好 / 平台工具 / 长期指令 / 模块目录。
 * 运行时 CLI/Provider/模型/扩展由项目授权与 Hub 组合；账号 CRUD 在 Provider 凭据页。
 */

export type RoleEditorSection = "tools" | "general" | "instructions" | "modules";

interface ConfigForm {
  agent_cli: string;
  dsh_task_mode: "standard" | "ptc";
  model: string;
  env_keys: string[];
  env_vars: Record<string, string>;
  config_files: Array<{ path: string; content: string }>;
  instructions_mode: "append" | "replace";
  instructions_markdown: string;
  runtime_image_key: string;
  modules: string[];
  skills: string;
  commands: string;
  mcps: string;
  subagents: string;
  platform_tools: PlatformToolConfig;
}

const EMPTY: ConfigForm = {
  agent_cli: "",
  dsh_task_mode: "standard",
  model: "",
  env_keys: [],
  env_vars: {},
  config_files: [],
  instructions_mode: "append",
  instructions_markdown: "",
  runtime_image_key: "",
  modules: [],
  skills: "[]",
  commands: "[]",
  mcps: "[]",
  subagents: "[]",
  platform_tools: {},
};

function formOf(cfg: RoleConfigView | null | undefined, isNewProjectOverride = false): ConfigForm {
  if (!cfg) return EMPTY;
  return {
    agent_cli: cfg.agent_cli ?? "",
    dsh_task_mode: cfg.dsh_task_mode ?? "standard",
    model: cfg.model ?? "",
    env_keys: cfg.env_keys ?? [],
    env_vars: cfg.env_vars_json ?? {},
    config_files: (cfg.config_files ?? []).map((file) => ({ path: file.path, content: file.content })),
    instructions_mode: isNewProjectOverride ? "append" : (cfg.instructions_mode ?? "append"),
    instructions_markdown: isNewProjectOverride ? "" : (cfg.instructions_markdown ?? ""),
    runtime_image_key: cfg.runtime_image_key ?? "",
    modules: cfg.modules_json ?? [],
    skills: JSON.stringify(cfg.skills_json ?? [], null, 2),
    commands: JSON.stringify(cfg.commands_json ?? [], null, 2),
    mcps: JSON.stringify(cfg.mcps_json ?? [], null, 2),
    subagents: JSON.stringify(cfg.subagents_json ?? [], null, 2),
    platform_tools: cfg.platform_tools_json ?? {},
  };
}

function parseJsonArray(text: string): Record<string, unknown>[] {
  const v = JSON.parse(text || "[]") as unknown;
  if (!Array.isArray(v)) throw new Error("必须是 JSON 数组");
  return v as Record<string, unknown>[];
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** 轻量主题化开关，严格使用 semantic token，不依赖硬编码色板。 */
function ToolSwitch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled: boolean;
  label: string;
  onToggle: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onToggle(!checked);
      }}
      className={`rw-switch${checked ? " is-on" : ""}${disabled ? " is-locked" : ""}`}
    >
      <span className="rw-switch-thumb" />
    </button>
  );
}

export function RoleConfigEditor({
  title,
  roleName,
  roleKind,
  isBuiltin = false,
  globalEffectiveInstructions = null,
  projectId,
  initial,
  credentials,
  sources,
  sourceDetails,
  enabledSkillSourceIds = null,
  busy,
  saved = false,
  failed = false,
  onSave,
  onInstructionsSynced,
  onCancel,
  onDirtyChange,
  headerExtra,
  defaultSection = "tools",
  activeSection: controlledSection,
  onSectionChange,
}: {
  title: string;
  roleName: string;
  roleKind: "role" | "hub" | "system";
  isBuiltin?: boolean;
  globalEffectiveInstructions?: string | null;
  projectId?: string;
  initial: RoleConfigView | null | undefined;
  credentials: ProviderCredential[];
  sources: SkillSource[];
  sourceDetails: Record<string, SkillSourceDetail>;
  enabledSkillSourceIds?: string[] | null;
  busy: boolean;
  saved?: boolean;
  failed?: boolean;
  onSave: (body: RoleConfigInput) => Promise<RoleConfigView | undefined>;
  onInstructionsSynced?: () => void;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean, changeCount: number) => void;
  headerExtra?: ReactNode;
  defaultSection?: RoleEditorSection;
  activeSection?: RoleEditorSection;
  onSectionChange?: (section: RoleEditorSection) => void;
}) {
  const [lastInitial, setLastInitial] = useState(initial);
  const [activeView, setActiveView] = useState(initial);
  const isNewProjectOverride = Boolean(projectId && activeView?.project_id !== projectId);
  const [form, setForm] = useState<ConfigForm>(() => formOf(initial, isNewProjectOverride));
  const [internalSection, setInternalSection] = useState<RoleEditorSection>(defaultSection);
  const [toolQuery, setToolQuery] = useState("");
  const [toolFilter, setToolFilter] = useState<PlatformToolFilterStatus>("all");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<PlatformToolGroupId>>(() => new Set());
  const [expandedTools, setExpandedTools] = useState<Set<PlatformToolName>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [baselineBusy, setBaselineBusy] = useState(false);
  const [baselineError, setBaselineError] = useState<string | null>(null);
  const [authRevoked, setAuthRevoked] = useState(false);

  const section = controlledSection ?? internalSection;
  const setSection = (next: RoleEditorSection) => {
    if (onSectionChange) onSectionChange(next);
    else setInternalSection(next);
  };

  void credentials; // 保留签名兼容；运行时凭据由项目授权解析
  const baseline = useMemo(() => formOf(activeView, isNewProjectOverride), [activeView, isNewProjectOverride]);
  const pickerSources = useMemo(() => {
    if (!enabledSkillSourceIds) return sources;
    const allow = new Set(enabledSkillSourceIds);
    return sources.filter((source) => allow.has(source.id));
  }, [sources, enabledSkillSourceIds]);

  const availablePlatformTools = useMemo(() => allowedPlatformTools(roleName, roleKind), [roleName, roleKind]);
  const requiredPlatformToolSet = useMemo(() => new Set(requiredPlatformTools(roleKind)), [roleKind]);
  const initialPlatformToolSet = useMemo(
    () => new Set(resolvePlatformTools(roleName, roleKind, baseline.platform_tools)),
    [roleName, roleKind, baseline.platform_tools],
  );
  const configuredPlatformToolSet = useMemo(
    () => new Set(resolvePlatformTools(roleName, roleKind, form.platform_tools)),
    [roleName, roleKind, form.platform_tools],
  );

  const changedToolCount = useMemo(
    () => countChangedPlatformTools(availablePlatformTools, initialPlatformToolSet, configuredPlatformToolSet),
    [availablePlatformTools, initialPlatformToolSet, configuredPlatformToolSet],
  );
  const generalDirty =
    (!projectId && (form.agent_cli !== baseline.agent_cli || form.model.trim() !== baseline.model.trim())) ||
    form.dsh_task_mode !== baseline.dsh_task_mode;
  const instructionsDirty =
    form.instructions_mode !== baseline.instructions_mode
    || form.instructions_markdown.trim() !== baseline.instructions_markdown.trim();
  const modulesDirty = !arraysEqual(form.modules, baseline.modules);
  const dirtyCount =
    changedToolCount + (generalDirty ? 1 : 0) + (instructionsDirty ? 1 : 0) + (modulesDirty ? 1 : 0);
  const isDirty = dirtyCount > 0;

  // 切换配置来源时重建表单。原记录有草稿时保留读版本，避免用外部新版本覆盖并发修改。
  const incoming = initial !== lastInitial && !(failed && isDirty);
  if (incoming) setLastInitial(initial);
  // 新建项目覆盖后，全局清单可能先于项目清单返回，旧来源的刷新不能撤销刚创建的覆盖。
  const sourceChanged = incoming && initial?.id !== activeView?.id
    && (initial?.id !== lastInitial?.id || authRevoked);
  const canRefresh = !isDirty && initial && activeView && initial.id === activeView.id
    && initial !== activeView && initial.version >= activeView.version;
  if (sourceChanged || canRefresh) {
    setActiveView(initial);
    setForm(formOf(initial, Boolean(projectId && initial?.project_id !== projectId)));
    setAuthRevoked(false);
    setError(null);
    setBaselineError(null);
  }

  useEffect(() => {
    onDirtyChange?.(isDirty, dirtyCount);
  }, [isDirty, dirtyCount, onDirtyChange]);

  const groupedTools = useMemo(
    () =>
      groupAllowedPlatformTools(availablePlatformTools, {
        query: toolQuery,
        statusFilter: toolFilter,
        enabledSet: configuredPlatformToolSet,
        initialEnabledSet: initialPlatformToolSet,
        requiredSet: requiredPlatformToolSet,
      }),
    [availablePlatformTools, toolQuery, toolFilter, configuredPlatformToolSet, initialPlatformToolSet, requiredPlatformToolSet],
  );

  const allGroupIds = useMemo(
    () =>
      PLATFORM_TOOL_GROUPS.filter((g) =>
        availablePlatformTools.some((t) => PLATFORM_TOOL_META[t].group === g.id),
      ).map((g) => g.id),
    [availablePlatformTools],
  );
  const allCollapsed = allGroupIds.length > 0 && allGroupIds.every((id) => collapsedGroups.has(id));
  const disabledToolCount = availablePlatformTools.length - configuredPlatformToolSet.size;
  const instructionLength = form.instructions_markdown.trim().length;

  const toggleGroupCollapse = (groupId: PlatformToolGroupId) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const toggleToolDetail = (tool: PlatformToolName) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(tool)) next.delete(tool);
      else next.add(tool);
      return next;
    });
  };

  const setToolEnabled = (tool: PlatformToolName, nextEnabled: boolean) => {
    if (requiredPlatformToolSet.has(tool)) return;
    setForm((current) => ({
      ...current,
      platform_tools: { ...current.platform_tools, [tool]: nextEnabled },
    }));
  };

  const handleGroupBulkToggle = (groupTools: readonly PlatformToolName[], nextEnabled: boolean) => {
    setForm((current) => ({
      ...current,
      platform_tools: toggleToolGroup(current.platform_tools, groupTools, requiredPlatformToolSet, nextEnabled),
    }));
  };

  const resetChanges = () => {
    setForm(baseline);
    setError(null);
  };

  const submit = async () => {
    try {
      if (isBuiltin && form.instructions_mode === "replace" && form.instructions_markdown.trim().length === 0) {
        setError("替换模式下指令正文不能为空；如需恢复默认请切回追加并留空。");
        setSection("instructions");
        return;
      }
      // RoleConfig 只保存职责/指令/工具；运行时凭据由项目授权解析。
      const body: RoleConfigInput = {
        ...(activeView && !isNewProjectOverride ? roleConfigUpdateFields(activeView) : {}),
        ...(!projectId ? {
          agent_cli: (form.agent_cli || null) as RoleConfigInput["agent_cli"],
          model: form.model.trim() || null,
        } : {}),
        dsh_task_mode: form.dsh_task_mode,
        env_keys: form.env_keys,
        env_vars: form.env_vars,
        modules: form.modules,
        skills: parseJsonArray(form.skills),
        commands: parseJsonArray(form.commands),
        mcps: parseJsonArray(form.mcps),
        subagents: parseJsonArray(form.subagents),
        platform_tools: form.platform_tools,
        instructions_mode: form.instructions_mode,
        instructions_markdown: form.instructions_markdown.trim() || null,
        runtime_image_key: projectId ? null : form.runtime_image_key.trim() || null,
        config_files: form.config_files,
      };
      setError(null);
      const updated = await onSave(body);
      if (updated) {
        setActiveView(updated);
        setForm((current) => current === form ? formOf(updated) : current);
        setBaselineError(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const syncInstructions = async (action: "acknowledge" | "reset") => {
    if (!activeView?.id) return;
    const { id, version: expected_version, builtin_instructions_sha256: expected_builtin_sha256 } = activeView;
    setBaselineBusy(true);
    setBaselineError(null);
    try {
      if (typeof expected_version !== "number") throw new Error("缺少当前配置版本号，请刷新页面后重试。");
      let updated: RoleConfigView;
      if (action === "acknowledge") {
        if (!expected_builtin_sha256) throw new Error("缺少当前内置基线摘要，请刷新页面后重试。");
        updated = await api.acknowledgeRoleConfigBuiltin(id, { expected_builtin_sha256, expected_version });
      } else {
        updated = await api.resetRoleConfigInstructions(id, { expected_version });
        setForm((current) => ({
          ...current,
          instructions_mode: updated.instructions_mode ?? "append",
          instructions_markdown: updated.instructions_markdown ?? "",
        }));
        setError(null);
      }
      setActiveView(updated);
      onInstructionsSynced?.();
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 401 || e.status === 403)) {
        setActiveView(null);
        setAuthRevoked(true);
        setForm((current) => ({ ...current, instructions_mode: "append", instructions_markdown: "" }));
        onInstructionsSynced?.();
      }
      setBaselineError(e instanceof Error ? e.message : String(e));
    } finally {
      setBaselineBusy(false);
    }
  };

  const baselineStatus: "current" | "updated" | "unacknowledged" = isNewProjectOverride
    ? "current"
    : (activeView?.builtin_baseline_status ?? (activeView?.has_builtin_update ? "updated" : "current"));
  const hasBuiltinUpdate = baselineStatus === "updated";

  const tabs: Array<{
    id: RoleEditorSection;
    label: string;
    meta: string;
    dirty: boolean;
    icon: typeof Wrench;
  }> = [
    {
      id: "tools",
      label: "平台工具",
      meta: `${configuredPlatformToolSet.size}/${availablePlatformTools.length}`,
      dirty: changedToolCount > 0,
      icon: Wrench,
    },
    {
      id: "general",
      label: "运行偏好",
      meta: form.agent_cli ? form.agent_cli.toUpperCase() : "默认",
      dirty: generalDirty,
      icon: Settings,
    },
    {
      id: "instructions",
      label: "长期指令",
      meta: baselineStatus === "updated"
        ? "有更新"
        : baselineStatus === "unacknowledged"
          ? "待确认"
          : (instructionLength > 0 ? `${instructionLength} 字` : (isBuiltin ? "默认" : "空")),
      dirty: instructionsDirty,
      icon: FileText,
    },
    {
      id: "modules",
      label: "模块目录",
      meta: form.modules.length > 0 ? `${form.modules.length} 项` : "未选",
      dirty: modulesDirty,
      icon: Layers,
    },
  ];

  const filterOptions: Array<{ value: PlatformToolFilterStatus; label: string; count: number }> = [
    { value: "all", label: "全部", count: availablePlatformTools.length },
    { value: "enabled", label: "已启用", count: configuredPlatformToolSet.size },
    { value: "disabled", label: "已关闭", count: disabledToolCount },
    { value: "changed", label: "未保存", count: changedToolCount },
  ];

  return (
    <div className="role-config-editor rw-editor min-w-0">
      <header className="rw-editor-head">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="rw-editor-title">{title}</h2>
            <span className="rw-badge">{projectId ? "项目覆盖" : "全局缺省"}</span>
            {activeView?.version && !isNewProjectOverride ? <span className="rw-meta-mono">v{activeView.version}</span> : null}
            {isDirty && <span className="rw-dirty-pill">{dirtyCount} 项未保存</span>}
          </div>
        </div>

        <div className="rw-editor-actions">
          {headerExtra}
          {isDirty && (
            <button type="button" onClick={resetChanges} disabled={busy || baselineBusy || authRevoked} className="rw-btn-ghost">
              <RotateCw size={13} trigger="auto" />
              <span>重置</span>
            </button>
          )}
          <button type="button" onClick={onCancel} className="rw-btn-ghost rw-close-btn" aria-label="收起">
            <X size={14} />
          </button>
          <button type="button" onClick={submit} disabled={busy || baselineBusy || authRevoked} className="rw-btn-primary">
            <Save size={13} trigger="auto" />
            <span>{busy ? "保存中…" : saved ? "已保存" : failed && isDirty ? "保存失败" : "保存配置"}</span>
          </button>
        </div>
      </header>

      <div className="rw-tabs" role="tablist" aria-label="角色配置分区">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSection(tab.id)}
              className={`rw-tab${active ? " is-active" : ""}`}
            >
              <Icon size={14} trigger="auto" />
              <span>{tab.label}</span>
              <span className="rw-tab-meta">{tab.meta}</span>
              {tab.dirty && <span className="rw-tab-dot" aria-label="有未保存改动" />}
            </button>
          );
        })}
      </div>

      {error && (
        <div role="alert" className="rw-inline-error">
          {error}
        </div>
      )}

      <div className="rw-editor-body">
        {section === "tools" && (
          <div className="rw-tools-pane">
            <div className="rw-tools-toolbar">
              <div className="rw-search-box">
                <Search size={14} trigger="none" />
                <input
                  type="search"
                  value={toolQuery}
                  onChange={(event) => setToolQuery(event.target.value)}
                  placeholder="搜索中文名、工具名或用途"
                  aria-label="搜索平台工具"
                />
              </div>

              <div className="rw-segmented" role="group" aria-label="按状态筛选平台工具">
                {filterOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={toolFilter === opt.value}
                    onClick={() => setToolFilter(opt.value)}
                    className={`rw-seg-btn${toolFilter === opt.value ? " is-active" : ""}`}
                  >
                    <span>{opt.label}</span>
                    <span className="rw-seg-count">{opt.count}</span>
                  </button>
                ))}
              </div>

              <button
                type="button"
                className="rw-btn-ghost shrink-0"
                onClick={() => setCollapsedGroups(allCollapsed ? new Set() : new Set(allGroupIds))}
              >
                {allCollapsed ? "展开全部" : "折叠全部"}
              </button>
            </div>

            {groupedTools.length === 0 ? (
              <div className="rw-empty-state">
                <p>没有匹配的平台工具。</p>
                {(toolQuery || toolFilter !== "all") && (
                  <button
                    type="button"
                    className="rw-btn-ghost"
                    onClick={() => {
                      setToolQuery("");
                      setToolFilter("all");
                    }}
                  >
                    清空筛选
                  </button>
                )}
              </div>
            ) : (
              <div className="rw-tool-groups">
                {groupedTools.map(({ group, tools, totalInGroup, enabledInGroup, toggleableTools }) => {
                  const collapsed = !toolQuery.trim() && collapsedGroups.has(group.id);
                  const allToggleableOn =
                    toggleableTools.length > 0 && toggleableTools.every((t) => configuredPlatformToolSet.has(t));
                  return (
                    <section key={group.id} className="rw-tool-group" aria-label={group.label}>
                      <div className="rw-tool-group-head">
                        <button
                          type="button"
                          className="rw-tool-group-toggle"
                          aria-expanded={!collapsed}
                          onClick={() => toggleGroupCollapse(group.id)}
                        >
                          {collapsed ? (
                            <ChevronRight size={14} trigger="none" />
                          ) : (
                            <ChevronDown size={14} trigger="none" />
                          )}
                          <strong>{group.label}</strong>
                        </button>
                        <div className="rw-tool-group-ops">
                          <span className="rw-meta-mono">
                            {enabledInGroup}/{totalInGroup}
                          </span>
                          {toggleableTools.length > 0 && (
                            <button
                              type="button"
                              className="rw-mini-btn"
                              onClick={() => handleGroupBulkToggle(toggleableTools, !allToggleableOn)}
                            >
                              {allToggleableOn ? "全关" : "全开"}
                            </button>
                          )}
                        </div>
                      </div>

                      {!collapsed && (
                        <div className="rw-tool-grid">
                          {tools.map((tool) => {
                            const required = requiredPlatformToolSet.has(tool);
                            const enabled = configuredPlatformToolSet.has(tool);
                            const changed = initialPlatformToolSet.has(tool) !== enabled;
                            const expanded = expandedTools.has(tool);
                            const meta = PLATFORM_TOOL_META[tool];
                            return (
                              <div
                                key={tool}
                                className={`rw-tool-row${enabled ? "" : " is-off"}${changed ? " is-changed" : ""}`}
                              >
                                <div className="rw-tool-row-main">
                                  <button
                                    type="button"
                                    className="rw-tool-info"
                                    aria-expanded={expanded}
                                    title={`${tool} · ${meta.summary}`}
                                    onClick={() => toggleToolDetail(tool)}
                                  >
                                    <div className="rw-tool-title-line">
                                      <span className="rw-tool-title">{meta.title}</span>
                                      {required && (
                                        <span className="rw-tag is-locked">
                                          <Lock size={10} trigger="none" />
                                          终态必需
                                        </span>
                                      )}
                                      {!required && !enabled && <span className="rw-tag is-off">已关闭</span>}
                                      {changed && <span className="rw-tag is-changed">已修改</span>}
                                    </div>
                                  </button>
                                  <ToolSwitch
                                    checked={enabled}
                                    disabled={required}
                                    label={`${meta.title}（${tool}）`}
                                    onToggle={(next) => setToolEnabled(tool, next)}
                                  />
                                </div>
                                {expanded && (
                                  <div className="rw-tool-detail">
                                    <code>{tool}</code> · {meta.summary}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {section === "general" && (
          <div className="rw-general-pane">
            {!projectId ? (
              <div className="rw-form-grid">
                <div className="rw-field">
                  <label className="rw-label">全局 CLI 偏好</label>
                  <SearchableSelect
                    className="w-full"
                    value={form.agent_cli}
                    onChange={(agent_cli) => setForm({ ...form, agent_cli })}
                    options={[
                      { value: "pi", label: "Pi" },
                      { value: "dsh", label: "DSH" },
                    ]}
                    optionIcon={(cli) => <CliIcon cli={cli} />}
                    placeholder="未指定（由可用凭据决定）"
                    ariaLabel="全局 CLI 偏好" clearable
                  />
                </div>

                <div className="rw-field">
                  <label className="rw-label">全局模型偏好</label>
                  <input
                    className="rw-input"
                    value={form.model}
                    onChange={(event) => setForm({ ...form, model: event.target.value })}
                    placeholder="未指定（使用凭据配置）"
                  />
                </div>
              </div>
            ) : (
              <div className="rw-note-card">
                <Database size={15} trigger="none" />
                <span>CLI 与模型在项目设置管理。</span>
              </div>
            )}

            {form.agent_cli === "dsh" && (
              <div className="rw-field">
                <label className="rw-label">
                  DSH 任务模式
                  <HelpTip>
                    Standard 直接暴露原生工具；PTC 通过 Code Mode SDK 组合多步 TypeScript 调用。
                  </HelpTip>
                </label>
                <div className="rw-segmented" role="group" aria-label="DSH 任务模式">
                  {(["standard", "ptc"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={form.dsh_task_mode === mode}
                      className={`rw-seg-btn${form.dsh_task_mode === mode ? " is-active" : ""}`}
                      onClick={() => setForm((current) => ({ ...current, dsh_task_mode: mode }))}
                    >
                      {mode === "standard" ? "Standard" : "PTC"}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {section === "instructions" && (
          <div className="rw-instructions-pane">
            <div className="rw-instructions-head">
              <div>
                <strong>长期指令</strong>
                <HelpTip>
                  平台会自动补充工作区、环境变量名称、网络边界和结果工具；这里只维护该角色长期稳定的职责与方法。
                </HelpTip>
              </div>
              <span className="rw-meta-mono">
                {authRevoked
                  ? "权限已失效"
                  : instructionLength > 0
                    ? `${form.instructions_mode === "replace" ? "替换" : "追加"} · ${instructionLength} 字`
                    : (isBuiltin && form.instructions_mode === "append" ? "使用内置默认" : "未填写")}
              </span>
            </div>
            {authRevoked ? (
              <div className="ds-attachment-alert" role="alert">
                {baselineError ?? "当前会话已无权查看该角色的长期指令。"}
              </div>
            ) : (
              <RoleInstructionsSection
                alwaysOpen
                isBuiltin={isBuiltin}
                isProjectOverride={Boolean(projectId)}
                mode={form.instructions_mode}
                markdown={form.instructions_markdown}
                builtinMarkdown={activeView?.builtin_instructions_markdown ?? null}
                acknowledgedBuiltinMarkdown={activeView?.acknowledged_builtin_markdown ?? null}
                baseLayerMarkdown={authRevoked ? null : (projectId ? globalEffectiveInstructions : (activeView?.builtin_instructions_markdown ?? null))}
                baselineStatus={baselineStatus}
                hasBuiltinUpdate={hasBuiltinUpdate}
                key={activeView?.id}
                actionBusy={baselineBusy || busy}
                actionError={baselineError}
                canManageBaselineActions={Boolean(activeView?.id && !isNewProjectOverride)}
                onModeChange={(nextMode) => setForm((current) => ({ ...current, instructions_mode: nextMode }))}
                onMarkdownChange={(value) => setForm((current) => ({ ...current, instructions_markdown: value }))}
                onAcknowledgeBuiltin={() => syncInstructions("acknowledge")}
                onResetInstructions={() => syncInstructions("reset")}
              />
            )}
          </div>
        )}

        {section === "modules" && (
          <div className="rw-modules-pane">
            {/* #603 过渡态模块勾选，受项目 Skill 源白名单过滤 */}
            <RoleModulePicker
              sources={pickerSources}
              sourceDetails={sourceDetails}
              selected={form.modules}
              onChange={(modules) => setForm({ ...form, modules })}
            />
          </div>
        )}
      </div>
    </div>
  );
}

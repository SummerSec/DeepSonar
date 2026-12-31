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
  type PlatformToolName,
} from "@deepsonar/shared-types";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  api,
  roleConfigUpdateFields,
  type ProviderCredential,
  type RoleConfigInput,
  type RoleConfigView,
  type SkillSource,
  type SkillSourceDetail,
} from "./api";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";
import { ApiRequestError } from "./login-error";
import { formOf, roleConfigErrorMessage, type ConfigForm } from "./role-config-form";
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

interface RoleConfigEditorProps {
  title: string;
  roleName: string;
  roleKind: "role" | "hub" | "system";
  isBuiltin?: boolean;
  globalEffectiveInstructions?: string | null;
  projectId?: string;
  initial: RoleConfigView | null | undefined;
  configListRevision: symbol;
  credentials: ProviderCredential[];
  sources: SkillSource[];
  sourceDetails: Record<string, SkillSourceDetail>;
  enabledSkillSourceIds?: string[] | null;
  busy: boolean;
  removing: boolean;
  saved?: boolean;
  readRevoked?: boolean;
  removedConfigId?: string | null;
  onSave: (body: RoleConfigInput) => Promise<RoleConfigView | undefined>;
  onInstructionsSynced?: () => void;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean, changeCount: number) => void;
  headerExtra?: ReactNode;
  defaultSection?: RoleEditorSection;
  activeSection?: RoleEditorSection;
  onSectionChange?: (section: RoleEditorSection) => void;
}

export function RoleConfigEditor(props: RoleConfigEditorProps) {
  // 确认读权失效时卸载表单，旧请求的回调不能再写入恢复后的编辑会话。
  if (props.readRevoked) return <div role="alert" className="rw-inline-error">当前账号无权查看角色配置。</div>;
  return <RoleConfigForm {...props} />;
}

function RoleConfigForm({
  title,
  roleName,
  roleKind,
  isBuiltin = false,
  globalEffectiveInstructions = null,
  projectId,
  initial,
  configListRevision,
  credentials,
  sources,
  sourceDetails,
  enabledSkillSourceIds = null,
  busy,
  removing,
  saved = false,
  removedConfigId,
  onSave,
  onInstructionsSynced,
  onCancel,
  onDirtyChange,
  headerExtra,
  defaultSection = "tools",
  activeSection: controlledSection,
  onSectionChange,
}: RoleConfigEditorProps) {
  const [createdAgainst, setCreatedAgainst] = useState<symbol | null>(null);
  const [activeView, setActiveView] = useState(initial);
  const isNewProjectOverride = Boolean(projectId && activeView?.project_id !== projectId);
  const [form, setForm] = useState<ConfigForm>(() => formOf(initial, isNewProjectOverride));
  const [internalSection, setInternalSection] = useState<RoleEditorSection>(defaultSection);
  const [toolQuery, setToolQuery] = useState("");
  const [toolFilter, setToolFilter] = useState<PlatformToolFilterStatus>("all");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<PlatformToolGroupId>>(() => new Set());
  const [expandedTools, setExpandedTools] = useState<Set<PlatformToolName>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  // 反馈跟随用户编辑轮次，不跟随后台刷新生成的表单对象。
  const [editRevision, setEditRevision] = useState(0);
  const { flash, clear, message } = useOperationFeedback(String(editRevision));
  const [baselineBusy, setBaselineBusy] = useState(false);
  const [baselineError, setBaselineError] = useState<string | null>(null);
  const editForm: typeof setForm = (next) => {
    setEditRevision((revision) => revision + 1);
    setBaselineError(null);
    setForm(next);
  };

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

  const writing = busy || removing || baselineBusy;
  const configListRevisionRef = useRef(configListRevision);
  const flashRef = useRef(flash);
  const isDirtyRef = useRef(isDirty);
  // 写入期间仍可编辑，回执需要使用当前表单的反馈入口与草稿状态。
  useLayoutEffect(() => {
    configListRevisionRef.current = configListRevision;
    flashRef.current = flash;
    isDirtyRef.current = isDirty;
  }, [configListRevision, flash, isDirty]);

  const conflictMessage = () => isDirtyRef.current
    ? "角色配置已变更。请先复制要保留的草稿，再点「重置」载入最新配置。"
    : "角色配置已变更，请核对最新配置后重试。";
  // 只忽略新建前那份列表。全局列表先返回不能撤销项目覆盖，新的项目列表则能确认它已被删除。
  const sourceChanged = initial?.id !== activeView?.id && createdAgainst !== configListRevision;
  const removed = removedConfigId && removedConfigId === activeView?.id && removedConfigId !== initial?.id;
  const sourceConflict = sourceChanged && isDirty && !removed;
  const canRefresh = initial && activeView && initial.id === activeView.id
    && initial !== activeView && initial.version >= activeView.version;
  if (removed || (!isDirty && (sourceChanged || canRefresh))) {
    setActiveView(initial);
    const next = formOf(initial, Boolean(projectId && initial?.project_id !== projectId));
    if (removed) editForm(next);
    else setForm(next);
    setError(null);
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
    editForm((current) => ({
      ...current,
      platform_tools: { ...current.platform_tools, [tool]: nextEnabled },
    }));
  };

  const handleGroupBulkToggle = (groupTools: readonly PlatformToolName[], nextEnabled: boolean) => {
    editForm((current) => ({
      ...current,
      platform_tools: toggleToolGroup(current.platform_tools, groupTools, requiredPlatformToolSet, nextEnabled),
    }));
  };

  const resetChanges = () => {
    editForm(baseline);
    setError(null);
  };

  const submit = async () => {
    clear();
    setBaselineError(null);
    try {
      if (isBuiltin && form.instructions_mode === "replace" && form.instructions_markdown.trim().length === 0) {
        setError("替换模式下指令正文不能为空；如需恢复默认请切回追加并留空。");
        setSection("instructions");
        return;
      }
      // RoleConfig 只保存职责/指令/工具；运行时凭据由项目授权解析。
      const body: RoleConfigInput = {
        ...(activeView && !isNewProjectOverride ? roleConfigUpdateFields(activeView) : { expected_config_id: null }),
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
        // 提交期间旧 GET 可能已回填，以写入成功时的列表为准。
        if (body.expected_config_id === null) setCreatedAgainst(configListRevisionRef.current);
        setActiveView(updated);
        setForm((current) => current === form ? formOf(updated) : current);
      }
    } catch (e) {
      const conflict = e instanceof ApiRequestError && e.errorCode === "ROLE_CONFIG_VERSION_CONFLICT";
      if (conflict) setCreatedAgainst(null);
      flashRef.current(`保存失败：${conflict ? conflictMessage() : roleConfigErrorMessage(e)}`, "error");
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
      }
      if (updated.id !== id || updated.version !== expected_version + 1) {
        onInstructionsSynced?.();
        throw new Error("角色配置冲突，草稿已保留。请核对最新配置后重试。");
      }
      if (action === "reset") {
        editForm((current) => ({
          ...current,
          instructions_mode: updated.instructions_mode ?? "append",
          instructions_markdown: updated.instructions_markdown ?? "",
        }));
        setError(null);
      }
      setActiveView(updated);
      onInstructionsSynced?.();
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 409)) {
        setCreatedAgainst(null);
        setBaselineError(e.status === 404 ? "角色配置已不存在，请核对最新配置。" : conflictMessage());
        onInstructionsSynced?.();
      } else if (e instanceof ApiRequestError && (e.status === 401 || e.status === 403)) {
        setBaselineError(e.status === 403 ? "当前账号无权修改提示词。" : "身份验证失败，未能修改提示词。");
        onInstructionsSynced?.();
      } else {
        setBaselineError(roleConfigErrorMessage(e));
      }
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
            <button type="button" onClick={resetChanges} disabled={writing} className="rw-btn-ghost">
              <RotateCw size={13} trigger="auto" />
              <span>重置</span>
            </button>
          )}
          <button type="button" onClick={onCancel} className="rw-btn-ghost rw-close-btn" aria-label="收起">
            <X size={14} />
          </button>
          <button type="button" onClick={submit} disabled={writing || sourceConflict} className="rw-btn-primary">
            <Save size={13} trigger="auto" />
            <span>{busy ? "保存中…" : saved ? "已保存" : message && isDirty ? "保存失败" : "保存配置"}</span>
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

      <FeedbackNotice kind="error" message={message} onDismiss={clear} />
      {!message && (sourceConflict || error) && (
        <div role="alert" className="rw-inline-error">
          {sourceConflict ? "角色配置来源已变更。请先复制要保留的草稿，再点「重置」载入最新配置。" : error}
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
                    onChange={(agent_cli) => editForm({ ...form, agent_cli })}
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
                    onChange={(event) => editForm({ ...form, model: event.target.value })}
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
                      onClick={() => editForm((current) => ({ ...current, dsh_task_mode: mode }))}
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
                {instructionLength > 0
                  ? `${form.instructions_mode === "replace" ? "替换" : "追加"} · ${instructionLength} 字`
                  : (isBuiltin && form.instructions_mode === "append" ? "使用内置默认" : "未填写")}
              </span>
            </div>
            <RoleInstructionsSection
              alwaysOpen
              isBuiltin={isBuiltin}
              isProjectOverride={Boolean(projectId)}
              mode={form.instructions_mode}
              markdown={form.instructions_markdown}
              builtinMarkdown={activeView?.builtin_instructions_markdown ?? null}
              acknowledgedBuiltinMarkdown={activeView?.acknowledged_builtin_markdown ?? null}
              baseLayerMarkdown={projectId ? globalEffectiveInstructions : (activeView?.builtin_instructions_markdown ?? null)}
              baselineStatus={baselineStatus}
              hasBuiltinUpdate={hasBuiltinUpdate}
              key={activeView?.id}
              actionBusy={writing || sourceConflict}
              actionError={baselineError}
              canManageBaselineActions={Boolean(activeView?.id && !isNewProjectOverride)}
              onModeChange={(nextMode) => editForm((current) => ({ ...current, instructions_mode: nextMode }))}
              onMarkdownChange={(value) => editForm((current) => ({ ...current, instructions_markdown: value }))}
              onAcknowledgeBuiltin={() => syncInstructions("acknowledge")}
              onResetInstructions={() => syncInstructions("reset")}
            />
          </div>
        )}

        {section === "modules" && (
          <div className="rw-modules-pane">
            {/* #603 过渡态模块勾选，受项目 Skill 源白名单过滤 */}
            <RoleModulePicker
              sources={pickerSources}
              sourceDetails={sourceDetails}
              selected={form.modules}
              onChange={(modules) => editForm({ ...form, modules })}
            />
          </div>
        )}
      </div>
    </div>
  );
}

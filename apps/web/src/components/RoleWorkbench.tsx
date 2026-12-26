import { X } from "@phosphor-icons/react";
import {
  ALL_PLATFORM_TOOLS,
  ROLE_UI_COLOR_PATTERN,
  allowedPlatformTools,
  requiredPlatformTools,
  resolvePlatformTools,
  type PlatformToolName,
} from "@deepsonar/shared-types";
import {
  ArrowLeft,
  Ban,
  ChartBar,
  CircleCheck,
  Grid,
  Lock,
  Pencil,
  Search,
  Settings,
  Trash,
  Users,
} from "kubai-icons-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type GlobalRoleConfigEntry,
  type Project,
  type ProjectRole,
  type ProjectRoleConfigEntry,
  type ProviderCredential,
  type RoleConfigInput,
  type RoleConfigView,
  type SkillSource,
  type SkillSourceDetail,
} from "../api";
import type { SkillObservabilityQuery, SkillObservabilitySummary } from "../ProjectKnowledgeApi";
import { RoleConfigEditor, type RoleEditorSection } from "../RoleConfigEditor";
import { PLATFORM_TOOL_GROUPS, PLATFORM_TOOL_META } from "../platform-tool-groups";
import { SearchableSelect } from "../SearchableSelect";
import { SkillObservabilityPanel } from "./knowledge/SkillObservabilityPanel";

type WorkbenchView = "roles" | "matrix" | "observability";

interface RoleFormState {
  id: string | null;
  name: string;
  title: string;
  description: string;
  builtin: boolean;
  kind: "hub" | "system" | "role";
}

const EMPTY_ROLE_FORM: RoleFormState = {
  id: null,
  name: "",
  title: "",
  description: "",
  builtin: false,
  kind: "role",
};

const KIND_ORDER: Record<ProjectRole["kind"], number> = {
  hub: 0,
  system: 1,
  role: 2,
};

const KIND_GROUP_META: ReadonlyArray<{ kind: ProjectRole["kind"]; label: string }> = [
  { kind: "hub", label: "Hub 中枢" },
  { kind: "system", label: "系统角色" },
  { kind: "role", label: "工作角色" },
];

type MatrixCellState = "required" | "enabled" | "disabled" | "unavailable";

function cellStateFor(
  role: ProjectRole,
  tool: PlatformToolName,
  cfg: RoleConfigView | null,
): MatrixCellState {
  const allowed = new Set(allowedPlatformTools(role.name, role.kind));
  if (!allowed.has(tool)) return "unavailable";
  const required = new Set(requiredPlatformTools(role.kind));
  if (required.has(tool)) return "required";
  const enabled = new Set(resolvePlatformTools(role.name, role.kind, cfg?.platform_tools_json ?? {}));
  return enabled.has(tool) ? "enabled" : "disabled";
}

export interface RoleWorkbenchProps {
  projectId: string | null;
  roles: ProjectRole[];
  globalConfigs: GlobalRoleConfigEntry[];
  projConfigs: ProjectRoleConfigEntry[];
  credentials: ProviderCredential[];
  sources: SkillSource[];
  sourceDetails: Record<string, SkillSourceDetail>;
  loadError?: string | null;
  busy: boolean;
  saved: boolean;
  failed: boolean;
  onSaveConfig: (roleId: string, body: RoleConfigInput) => void;
  onRemoveProjectConfig?: (roleId: string) => void;
  onCreateRole?: (body: { name: string; title: string; description: string }) => Promise<void>;
  onUpdateRole?: (roleId: string, body: { title: string; description: string }) => Promise<void>;
  onDeleteRole?: (roleId: string) => Promise<void>;
  /** 兼容测试或外层预选视图。 */
  defaultView?: WorkbenchView;
  /** 可选注入，默认在全局「使用观测」视图中按需调用 api.projects。 */
  projectsLoader?: () => Promise<Project[]>;
  /** 可选注入，透传给 SkillObservabilityPanel。 */
  loadObservabilityFn?: (
    projectId: string,
    query: SkillObservabilityQuery,
    signal: AbortSignal,
  ) => Promise<SkillObservabilitySummary>;
}

export function RoleWorkbench({
  projectId,
  roles,
  globalConfigs,
  projConfigs,
  credentials,
  sources,
  sourceDetails,
  loadError = null,
  busy,
  saved,
  failed,
  onSaveConfig,
  onRemoveProjectConfig,
  onCreateRole,
  onUpdateRole,
  onDeleteRole,
  defaultView = "roles",
  projectsLoader,
  loadObservabilityFn,
}: RoleWorkbenchProps) {
  const [view, setView] = useState<WorkbenchView>(defaultView);
  const [roleQuery, setRoleQuery] = useState("");
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [editorSection, setEditorSection] = useState<RoleEditorSection>("tools");
  const [editorDirty, setEditorDirty] = useState(false);
  const [dirtyCount, setDirtyCount] = useState(0);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);

  const [roleModalOpen, setRoleModalOpen] = useState(false);
  const [roleForm, setRoleForm] = useState<RoleFormState>(EMPTY_ROLE_FORM);
  const [roleModalBusy, setRoleModalBusy] = useState(false);
  const [roleModalError, setRoleModalError] = useState<string | null>(null);

  const [matrixQuery, setMatrixQuery] = useState("");
  const [matrixOnlyDiff, setMatrixOnlyDiff] = useState(false);

  const [obsProjects, setObsProjects] = useState<Project[] | null>(null);
  const [obsProjectId, setObsProjectId] = useState<string | null>(projectId);
  const [obsProjectsError, setObsProjectsError] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (projectId) {
      setObsProjectId(projectId);
      return;
    }
    if (view !== "observability" || obsProjects !== null) return;
    let active = true;
    const loader = projectsLoader ?? (() => api.projects());
    loader()
      .then((list) => {
        if (!active) return;
        setObsProjects(list);
        setObsProjectsError(null);
        setObsProjectId((prev) => prev && list.some((p) => p.id === prev) ? prev : (list[0]?.id ?? null));
      })
      .catch(() => {
        if (!active) return;
        setObsProjects([]);
        setObsProjectsError("暂时无法读取项目列表");
      });
    return () => {
      active = false;
    };
  }, [projectId, view, obsProjects, projectsLoader]);

  const sortedRoles = useMemo(
    () =>
      [...roles].sort((a, b) => {
        const kd = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
        return kd !== 0 ? kd : a.name.localeCompare(b.name);
      }),
    [roles],
  );

  useEffect(() => {
    if (sortedRoles.length === 0) {
      setSelectedRoleId(null);
      return;
    }
    if (!selectedRoleId || !sortedRoles.some((r) => r.id === selectedRoleId)) {
      setSelectedRoleId(sortedRoles[0]!.id);
    }
  }, [sortedRoles, selectedRoleId]);

  const filteredRoles = useMemo(() => {
    const needle = roleQuery.trim().toLowerCase();
    if (!needle) return sortedRoles;
    return sortedRoles.filter((r) => `${r.name} ${r.title} ${r.description}`.toLowerCase().includes(needle));
  }, [sortedRoles, roleQuery]);

  const globalConfigOf = (roleId: string): RoleConfigView | null =>
    globalConfigs.find((c) => c.role_id === roleId) ?? null;
  const projConfigOf = (roleId: string): ProjectRoleConfigEntry | null =>
    projConfigs.find((c) => c.role_id === roleId) ?? null;
  const effectiveConfigOf = (roleId: string): RoleConfigView | null => {
    if (projectId) return projConfigOf(roleId)?.project_config ?? globalConfigOf(roleId);
    return globalConfigOf(roleId);
  };

  const selectedRole = useMemo(
    () => sortedRoles.find((r) => r.id === selectedRoleId) ?? null,
    [sortedRoles, selectedRoleId],
  );

  const guardUnsaved = (action: () => void) => {
    if (editorDirty && view === "roles") {
      setPendingAction(() => action);
      return;
    }
    action();
  };

  const selectRole = (roleId: string, section?: RoleEditorSection) => {
    if (roleId === selectedRoleId && (!section || section === editorSection) && view === "roles") {
      setMobileShowDetail(true);
      return;
    }
    guardUnsaved(() => {
      setSelectedRoleId(roleId);
      setView("roles");
      setMobileShowDetail(true);
      setEditorDirty(false);
      setDirtyCount(0);
      if (section) setEditorSection(section);
    });
  };

  const switchView = (next: WorkbenchView) => {
    if (next === view) return;
    guardUnsaved(() => {
      setView(next);
      setEditorDirty(false);
      setDirtyCount(0);
    });
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (filteredRoles.length === 0) return;
    event.preventDefault();
    const currentIndex = filteredRoles.findIndex((r) => r.id === selectedRoleId);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + filteredRoles.length) % filteredRoles.length;
    const nextRole = filteredRoles[nextIndex];
    if (nextRole) selectRole(nextRole.id);
  };

  const openCreateRoleModal = () => {
    setRoleForm(EMPTY_ROLE_FORM);
    setRoleModalError(null);
    setRoleModalOpen(true);
  };

  const openEditRoleModal = (role: ProjectRole) => {
    setRoleForm({
      id: role.id,
      name: role.name,
      title: role.title,
      description: role.description,
      builtin: role.builtin,
      kind: role.kind,
    });
    setRoleModalError(null);
    setRoleModalOpen(true);
  };

  const submitRoleModal = async () => {
    setRoleModalError(null);
    const body = {
      title: roleForm.title.trim(),
      description: roleForm.description.trim(),
    };
    if (!roleForm.id && !roleForm.name.trim()) {
      setRoleModalError("角色标识必填");
      return;
    }
    setRoleModalBusy(true);
    try {
      if (roleForm.id) await onUpdateRole?.(roleForm.id, body);
      else await onCreateRole?.({ name: roleForm.name.trim(), ...body });
      setRoleModalOpen(false);
      setRoleForm(EMPTY_ROLE_FORM);
    } catch (e) {
      setRoleModalError(e instanceof Error ? e.message : String(e));
    } finally {
      setRoleModalBusy(false);
    }
  };

  const handleDeleteRole = async () => {
    if (!roleForm.id || roleForm.kind !== "role" || !onDeleteRole) return;
    setRoleModalBusy(true);
    setRoleModalError(null);
    try {
      await onDeleteRole(roleForm.id);
      setRoleModalOpen(false);
      setRoleForm(EMPTY_ROLE_FORM);
    } catch (e) {
      setRoleModalError(e instanceof Error ? e.message : String(e));
    } finally {
      setRoleModalBusy(false);
    }
  };

  const matrixGroups = useMemo(() => {
    const needle = matrixQuery.trim().toLowerCase();
    const groups = [];
    for (const group of PLATFORM_TOOL_GROUPS) {
      const tools = ALL_PLATFORM_TOOLS.filter((tool) => {
        if (PLATFORM_TOOL_META[tool].group !== group.id) return false;
        if (needle) {
          const meta = PLATFORM_TOOL_META[tool];
          if (!`${tool} ${meta.title} ${meta.summary} ${group.label}`.toLowerCase().includes(needle)) return false;
        }
        if (matrixOnlyDiff && sortedRoles.length > 1) {
          const states = new Set(sortedRoles.map((role) => cellStateFor(role, tool, effectiveConfigOf(role.id))));
          if (states.size <= 1) return false;
        }
        return true;
      });
      if (tools.length > 0) groups.push({ group, tools });
    }
    return groups;
  }, [matrixQuery, matrixOnlyDiff, sortedRoles, globalConfigs, projConfigs, projectId]);

  const roleToolCounts = (role: ProjectRole) => {
    const allowed = allowedPlatformTools(role.name, role.kind);
    const cfg = effectiveConfigOf(role.id);
    const enabled = resolvePlatformTools(role.name, role.kind, cfg?.platform_tools_json ?? {});
    const modules = cfg?.modules_json?.length ?? 0;
    return { enabled: enabled.length, total: allowed.length, modules, version: cfg?.version ?? null };
  };

  return (
    <div className="rw-shell" data-view={view}>
      <div className="rw-topbar">
        <div className="rw-segmented" role="tablist" aria-label="Agent 视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={view === "roles"}
            onClick={() => switchView("roles")}
            className={`rw-seg-btn${view === "roles" ? " is-active" : ""}`}
          >
            <Users size={14} trigger="auto" />
            <span>角色配置</span>
            <span className="rw-seg-count">{sortedRoles.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "matrix"}
            onClick={() => switchView("matrix")}
            className={`rw-seg-btn${view === "matrix" ? " is-active" : ""}`}
          >
            <Grid size={14} trigger="auto" />
            <span>权限矩阵</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "observability"}
            onClick={() => switchView("observability")}
            className={`rw-seg-btn${view === "observability" ? " is-active" : ""}`}
          >
            <ChartBar size={14} trigger="auto" />
            <span>使用观测</span>
          </button>
        </div>

        <div className="rw-topbar-right">
          {projectId ? (
            <span className="rw-meta-text">项目差异覆盖</span>
          ) : (
            onCreateRole && (
              <button type="button" onClick={openCreateRoleModal} className="rw-btn-ghost">
                <span>新建角色</span>
              </button>
            )
          )}
        </div>
      </div>

      {pendingAction && (
        <div role="alertdialog" aria-label="未保存改动确认" className="rw-unsaved-banner">
          <span>当前角色有 {dirtyCount} 项未保存改动，切换后会丢失这些改动。</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="rw-btn-ghost"
              onClick={() => setPendingAction(null)}
            >
              继续编辑
            </button>
            <button
              type="button"
              className="rw-btn-danger"
              onClick={() => {
                const fn = pendingAction;
                setPendingAction(null);
                fn();
              }}
            >
              放弃并切换
            </button>
          </div>
        </div>
      )}

      {view === "roles" ? (
        <div className={`rw-split${mobileShowDetail ? " is-mobile-detail" : ""}`}>
          <aside className="rw-sidebar" aria-label="角色目录">
            <div className="rw-sidebar-search">
              <div className="rw-search-box">
                <Search size={14} trigger="none" />
                <input
                  type="search"
                  value={roleQuery}
                  onChange={(event) => setRoleQuery(event.target.value)}
                  placeholder="搜索角色或职责"
                  aria-label="搜索角色"
                />
              </div>
            </div>

            <div
              ref={listRef}
              className="rw-role-list"
              role="listbox"
              aria-label="角色列表"
              onKeyDown={handleListKeyDown}
            >
              {KIND_GROUP_META.map(({ kind, label }) => {
                const groupRoles = filteredRoles.filter((r) => r.kind === kind);
                if (groupRoles.length === 0) return null;
                return (
                  <div key={kind} className="rw-role-group">
                    <div className="rw-role-group-label">
                      <span>{label}</span>
                      <span className="rw-meta-mono">{groupRoles.length}</span>
                    </div>
                    {groupRoles.map((role) => {
                      const active = role.id === selectedRoleId;
                      const stats = roleToolCounts(role);
                      const src = projectId ? projConfigOf(role.id)?.config_source : null;
                      return (
                        <button
                          key={role.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => selectRole(role.id)}
                          className={`rw-role-item is-kind-${role.kind}${active ? " is-active" : ""}`}
                        >
                          <div className="rw-role-item-head">
                            {role.kind === "role" &&
                            typeof role.ui_color === "string" &&
                            ROLE_UI_COLOR_PATTERN.test(role.ui_color) ? (
                              <span
                                className="rw-role-dot"
                                style={{ background: role.ui_color }}
                                aria-hidden="true"
                              />
                            ) : (
                              <span className={`rw-role-dot is-${role.kind}`} aria-hidden="true" />
                            )}
                            <span className="rw-role-name">{role.name}</span>
                            <span className="rw-role-title">{role.title}</span>
                          </div>
                          <div className="rw-role-item-meta">
                            <span>
                              工具 {stats.enabled}/{stats.total}
                            </span>
                            <span>模块 {stats.modules}</span>
                            {projectId ? (
                              <span className={`rw-src-tag is-${src ?? "none"}`}>
                                {src === "project" ? "覆盖" : src === "global" ? "继承" : "未配"}
                              </span>
                            ) : stats.version ? (
                              <span>v{stats.version}</span>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                );
              })}

              {filteredRoles.length === 0 && (
                <div className="rw-empty-state">
                  <p>{loadError ? "角色目录加载失败。" : "没有匹配的角色。"}</p>
                </div>
              )}
            </div>
          </aside>

          <section className="rw-detail" aria-label="角色配置详情">
            {mobileShowDetail && selectedRole && (
              <div className="rw-mobile-back">
                <button
                  type="button"
                  onClick={() => guardUnsaved(() => setMobileShowDetail(false))}
                  className="rw-btn-ghost"
                >
                  <ArrowLeft size={14} trigger="auto" />
                  <span>返回角色列表</span>
                </button>
              </div>
            )}

            {selectedRole ? (
              <div className="rw-detail-inner">
                <RoleConfigEditor
                  key={`${projectId ?? "global"}:${selectedRole.id}:${effectiveConfigOf(selectedRole.id)?.version ?? 0}`}
                  title={`${selectedRole.title || selectedRole.name} · ${selectedRole.name}`}
                  roleName={selectedRole.name}
                  roleKind={selectedRole.kind}
                  projectId={projectId ?? undefined}
                  initial={
                    projectId
                      ? projConfigOf(selectedRole.id)?.project_config ?? globalConfigOf(selectedRole.id)
                      : globalConfigOf(selectedRole.id)
                  }
                  credentials={
                    projectId
                      ? credentials.filter((c) => c.project_id === null || c.project_id === projectId)
                      : credentials.filter((c) => c.project_id === null)
                  }
                  sources={sources}
                  sourceDetails={sourceDetails}
                  busy={busy}
                  saved={saved}
                  failed={failed}
                  activeSection={editorSection}
                  onSectionChange={setEditorSection}
                  onDirtyChange={(dirty, count) => {
                    setEditorDirty(dirty);
                    setDirtyCount(count);
                  }}
                  onSave={(body) => onSaveConfig(selectedRole.id, body)}
                  onCancel={() => {
                    if (mobileShowDetail) setMobileShowDetail(false);
                  }}
                  headerExtra={
                    <div className="flex items-center gap-1.5">
                      {!projectId && onUpdateRole && (
                        <button
                          type="button"
                          title="编辑角色职责"
                          onClick={() => openEditRoleModal(selectedRole)}
                          className="rw-btn-ghost"
                        >
                          <Pencil size={13} trigger="auto" />
                          <span>编辑职责</span>
                        </button>
                      )}
                      {projectId && projConfigOf(selectedRole.id)?.project_config_id && onRemoveProjectConfig && (
                        <button
                          type="button"
                          onClick={() => onRemoveProjectConfig(selectedRole.id)}
                          className="rw-btn-danger-ghost"
                        >
                          <Trash size={13} trigger="auto" />
                          <span>移除覆盖</span>
                        </button>
                      )}
                    </div>
                  }
                />
              </div>
            ) : (
              <div className="rw-empty-state">
                <Settings size={18} trigger="none" />
                <p>从左侧选择一个角色开始配置。</p>
              </div>
            )}
          </section>
        </div>
      ) : view === "observability" ? (
        <div className="rw-obs-pane" aria-label="Skill 使用与平台 API 观测视图">
          {!projectId && (
            <div className="rw-obs-toolbar">
              <span className="rw-meta-text">所属项目</span>
              <div className="rw-obs-picker">
                <SearchableSelect
                  ariaLabel="选择观测项目"
                  value={obsProjectId ?? ""}
                  onChange={(value) => setObsProjectId(value || null)}
                  options={(obsProjects ?? []).map((p) => ({ value: p.id, label: p.name }))}
                  placeholder={obsProjects === null ? "正在加载项目…" : "选择项目"}
                  className="w-full"
                />
              </div>
            </div>
          )}
          {obsProjectsError ? (
            <div className="rw-empty-state">
              <ChartBar size={18} trigger="none" />
              <p>{obsProjectsError}</p>
            </div>
          ) : obsProjectId ? (
            <SkillObservabilityPanel
              projectId={obsProjectId}
              loadFn={loadObservabilityFn}
            />
          ) : (
            <div className="rw-empty-state">
              <ChartBar size={18} trigger="none" />
              <p>{obsProjects === null ? "正在加载可观测项目…" : "暂无可查看的项目。"}</p>
            </div>
          )}
        </div>
      ) : (
        <div className="rw-matrix-pane" aria-label="跨角色权限矩阵">
          <div className="rw-matrix-toolbar">
            <div className="rw-search-box">
              <Search size={14} trigger="none" />
              <input
                type="search"
                value={matrixQuery}
                onChange={(event) => setMatrixQuery(event.target.value)}
                placeholder="筛选工具名、中文名或能力域"
                aria-label="筛选权限矩阵工具"
              />
            </div>
            <label className="rw-check-pill">
              <input
                type="checkbox"
                checked={matrixOnlyDiff}
                onChange={(event) => setMatrixOnlyDiff(event.target.checked)}
              />
              <span>仅看存在差异</span>
            </label>
            <div className="rw-matrix-legend" aria-label="图例">
              <span><CircleCheck size={13} trigger="none" /> 启用</span>
              <span><Lock size={12} trigger="none" /> 必需</span>
              <span><Ban size={12} trigger="none" /> 关闭</span>
              <span>— 不可用</span>
            </div>
          </div>

          <div className="rw-matrix-scroll">
            <table className="rw-matrix-table">
              <thead>
                <tr>
                  <th className="rw-matrix-sticky-col">平台工具</th>
                  {sortedRoles.map((role) => (
                    <th key={role.id}>
                      <button
                        type="button"
                        className={`rw-matrix-role-btn is-kind-${role.kind}`}
                        onClick={() => selectRole(role.id, "tools")}
                      >
                        <span>{role.title || role.name}</span>
                        <code>{role.name}</code>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrixGroups.map(({ group, tools }) => (
                  <MatrixGroupRows
                    key={group.id}
                    groupLabel={group.label}
                    tools={tools}
                    roles={sortedRoles}
                    getConfig={effectiveConfigOf}
                  />
                ))}
                {matrixGroups.length === 0 && (
                  <tr>
                    <td colSpan={sortedRoles.length + 1} className="rw-matrix-empty">
                      没有匹配的平台工具。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {roleModalOpen && (
        <div
          className="rw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={roleForm.id ? `编辑 ${roleForm.name}` : "新建自定义角色"}
        >
          <div className="rw-modal" data-glass="thick">
            <header className="rw-modal-head">
              <h3>{roleForm.id ? `编辑角色职责 · ${roleForm.name}` : "新建自定义角色"}</h3>
              <button
                type="button"
                aria-label="关闭"
                className="rw-btn-ghost rw-close-btn"
                onClick={() => setRoleModalOpen(false)}
              >
                <X size={14} />
              </button>
            </header>

            <div className="rw-modal-body">
              <div className="rw-form-grid">
                <label className="rw-field">
                  <span className="rw-label">标识</span>
                  <input
                    className="rw-input"
                    value={roleForm.name}
                    onChange={(e) => setRoleForm({ ...roleForm, name: e.target.value })}
                    disabled={Boolean(roleForm.id)}
                    placeholder="如 threat_model"
                  />
                </label>
                <label className="rw-field">
                  <span className="rw-label">展示名</span>
                  <input
                    className="rw-input"
                    value={roleForm.title}
                    onChange={(e) => setRoleForm({ ...roleForm, title: e.target.value })}
                    placeholder="如 威胁建模"
                  />
                </label>
              </div>
              <label className="rw-field">
                <span className="rw-label">能力描述</span>
                <textarea
                  className="rw-input rw-textarea"
                  rows={4}
                  value={roleForm.description}
                  onChange={(e) => setRoleForm({ ...roleForm, description: e.target.value })}
                  placeholder="说明这个角色擅长什么、适合接什么任务意图"
                />
              </label>
              {roleModalError && (
                <div role="alert" className="app-feedback is-error rw-inline-error">
                  {roleModalError}
                </div>
              )}
            </div>

            <footer className="rw-modal-foot">
              {roleForm.id && roleForm.kind === "role" && onDeleteRole && (
                <button
                  type="button"
                  disabled={roleModalBusy}
                  onClick={() => void handleDeleteRole()}
                  className="rw-btn-danger-ghost mr-auto"
                >
                  <Trash size={13} trigger="auto" />
                  <span>删除角色</span>
                </button>
              )}
              <button
                type="button"
                className="rw-btn-ghost"
                onClick={() => setRoleModalOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={roleModalBusy}
                className="rw-btn-primary"
                onClick={() => void submitRoleModal()}
              >
                <span>{roleModalBusy ? "保存中…" : roleForm.id ? "保存" : "创建"}</span>
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}

function MatrixGroupRows({
  groupLabel,
  tools,
  roles,
  getConfig,
}: {
  groupLabel: string;
  tools: PlatformToolName[];
  roles: ProjectRole[];
  getConfig: (roleId: string) => RoleConfigView | null;
}) {
  return (
    <>
      <tr className="rw-matrix-group-row">
        <td colSpan={roles.length + 1}>{groupLabel}</td>
      </tr>
      {tools.map((tool) => {
        const meta = PLATFORM_TOOL_META[tool];
        return (
          <tr key={tool}>
            <th scope="row" className="rw-matrix-sticky-col" title={tool}>
              <div className="rw-matrix-tool-name">{meta.title}</div>
            </th>
            {roles.map((role) => {
              const state = cellStateFor(role, tool, getConfig(role.id));
              return (
                <td key={role.id} className={`rw-matrix-cell is-${state}`}>
                  {state === "required" ? (
                    <span className="rw-matrix-state" title="终态必需">
                      <Lock size={13} trigger="none" />
                    </span>
                  ) : state === "enabled" ? (
                    <span className="rw-matrix-state" title="已启用">
                      <CircleCheck size={14} trigger="none" />
                    </span>
                  ) : state === "disabled" ? (
                    <span className="rw-matrix-state" title="已关闭">
                      <Ban size={13} trigger="none" />
                    </span>
                  ) : (
                    <span className="rw-matrix-state" title="角色不可用">—</span>
                  )}
                </td>
              );
            })}
          </tr>
        );
      })}
    </>
  );
}

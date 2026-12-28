import { DEFAULT_MAX_DISPATCH_PER_WAKE } from "@deepsonar/shared-types";
import { TaskContractEditor, TaskContractFeedbackView } from "./TaskContractEditor";
import { EMPTY_TASK_DEVICE, parseTaskDevice, TaskDeviceEditor } from "./TaskDeviceEditor";
import { TaskEnvironmentFields } from "../pages/TaskEnvironmentFields.js";
import { taskEnvironmentPayload } from "../pages/task-environment-payload.js";
import { useProjectDefault } from "../pages/use-project-default.js";
import { SnapshotConfigurationNotice } from "./SnapshotConfigurationNotice";
import { parseTaskContractDraft, taskFeedbackItems, type TaskContractFeedback } from "../task-contract-editor";
import { ApiRequestError } from "../login-error";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  CircleNotch,
  LockKey,
  ShieldWarning,
  Target,
  WarningCircle,
} from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type Project } from "../api";
import { useAuth } from "../auth";
import { SearchableSelect } from "../SearchableSelect";
import {
  buildNewProjectTrafficAuditPayload,
  DEFAULT_NEW_PROJECT_TRAFFIC_AUDIT,
  errorMessage,
  hasLaunchWritePermission,
  isPermissionError,
  LAST_PROJECT_STORAGE_KEY,
  networkOverrideLabel,
  NEW_PROJECT,
  QUICK_START_PRESETS,
  readinessFailures,
  resolveReadinessFix,
  runGoalQuickStart,
  runQuickStart,
  type NetworkOverride,
} from "../dashboard-quick-start";
import { goalAutopilotApi } from "./goal-autopilot/goal-autopilot-api";
import { TaskCountStepper } from "./goal-autopilot/ProjectGoalBarPanels";
import { PrimaryButton } from "../ui";

interface IntentLaunchRailProps {
  projects: Project[];
  /** Keep the new-project choice explicit when opened from ProjectsPage. */
  forcedNewProject?: boolean;
  initialMode?: "goal" | "task";
  onProjectCreated?: (project: Project) => void;
  onCancel?: () => void;
  /** Cold-start has no existing project to return to. */
  canCancel?: boolean;
}

type LaunchStage = "describe" | "preflight" | "handoff";

function readLastProjectId(): string {
  try {
    return window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberProject(projectId: string): void {
  try {
    window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
  } catch {
    /* private mode / blocked storage */
  }
}

function isExternalHref(href: string): boolean {
  return /^(?:https?:|mailto:)/i.test(href);
}

function StepRail({ stage }: { stage: LaunchStage }) {
  const current = stage === "describe" ? 0 : stage === "preflight" ? 1 : 2;
  const steps = ["描述目标", "预检", "进入画布"];
  return (
    <ol className="intent-launch-steps" aria-label="开始任务进度">
      {steps.map((label, index) => (
        <li key={label} className={index < current ? "is-complete" : index === current ? "is-current" : ""} aria-current={index === current ? "step" : undefined}>
          <span className="intent-launch-step-mark" aria-hidden="true">{index < current ? <Check size={11} weight="bold" /> : `0${index + 1}`}</span>
          <span>{label}</span>
          {index < steps.length - 1 && <span className="intent-launch-step-line" aria-hidden="true" />}
        </li>
      ))}
    </ol>
  );
}

export function IntentLaunchRail({ projects, forcedNewProject = true, initialMode = "task", onProjectCreated, onCancel, canCancel = false }: IntentLaunchRailProps) {
  const navigate = useNavigate();
  const { status, me } = useAuth();
  const instanceId = useId().replace(/:/g, "");
  const titleInputRef = useRef<HTMLInputElement>(null);
  const goalInputRef = useRef<HTMLTextAreaElement>(null);
  const selectionTouchedRef = useRef(false);
  const previousForcedRef = useRef(forcedNewProject);
  const [launchMode, setLaunchMode] = useState<"goal" | "task">(initialMode);
  const [goalTaskCount, setGoalTaskCount] = useState<number>(DEFAULT_MAX_DISPATCH_PER_WAKE);
  const activeProjects = useMemo(() => projects.filter((project) => project.status === "active"), [projects]);
  const [selectedProjectId, setSelectedProjectId] = useState(forcedNewProject ? NEW_PROJECT : "");
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const [contractDraft, setContractDraft] = useState("");
  const [deviceDraft, setDeviceDraft] = useState(EMPTY_TASK_DEVICE);
  // #1320：首页入口也支持声明目标环境；留空表示不声明（检索按「未证实」处理）。
  const [targetSoftware, setTargetSoftware] = useState("");
  const [targetVersion, setTargetVersion] = useState("");
  const parsedDevice = parseTaskDevice(deviceDraft);
  const [contractFeedback, setContractFeedback] = useState<TaskContractFeedback>({});
  const [failedProjectId, setFailedProjectId] = useState<string | null>(null);
  const [createdTaskHref, setCreatedTaskHref] = useState<string | null>(null);
  const parsedContract = parseTaskContractDraft(contractDraft);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [preset, setPreset] = useState<(typeof QUICK_START_PRESETS)[number]["id"]>("custom");
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectDescription, setNewProjectDescription] = useState("");
  const [newProjectTrafficAudit, setNewProjectTrafficAudit] = useState<boolean>(DEFAULT_NEW_PROJECT_TRAFFIC_AUDIT.enabled);
  const [newProjectTrafficTlsDecrypt, setNewProjectTrafficTlsDecrypt] = useState<boolean>(DEFAULT_NEW_PROJECT_TRAFFIC_AUDIT.allowTlsDecryption);
  const [networkOverride, setNetworkOverride] = useState<NetworkOverride>("inherit");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [stage, setStage] = useState<LaunchStage>("describe");
  const [busy, setBusy] = useState(false);
  const [readiness, setReadiness] = useState<Awaited<ReturnType<typeof api.readiness>> | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [technicalError, setTechnicalError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);

  const selectedProject = activeProjects.find((project) => project.id === selectedProjectId) ?? null;
  const configurationProjectId = selectedProject?.id ?? createdProjectId;
  const isCreatingProject = selectedProjectId === NEW_PROJECT || !activeProjects.length;
  const projectDefault = useProjectDefault(isCreatingProject ? undefined : selectedProject?.id);
  const canStart = hasLaunchWritePermission(status, me, isCreatingProject);
  const permissionLoading = status === null && me === null;

  useEffect(() => {
    if (forcedNewProject && !previousForcedRef.current) selectionTouchedRef.current = false;
    previousForcedRef.current = forcedNewProject;
    if (forcedNewProject && !selectionTouchedRef.current && !createdProjectId) {
      setSelectedProjectId(NEW_PROJECT);
      return;
    }
    if (createdProjectId && activeProjects.some((project) => project.id === createdProjectId)) {
      setSelectedProjectId(createdProjectId);
      return;
    }
    if (selectedProjectId === NEW_PROJECT && !activeProjects.length) return;
    if (selectedProjectId && (selectedProjectId === NEW_PROJECT || activeProjects.some((project) => project.id === selectedProjectId))) return;
    const remembered = readLastProjectId();
    const preferred = activeProjects.find((project) => project.id === remembered) ?? activeProjects[0];
    setSelectedProjectId(preferred?.id ?? NEW_PROJECT);
  }, [activeProjects, createdProjectId, forcedNewProject, selectedProjectId]);

  useEffect(() => {
    if (!permissionLoading && canStart) titleInputRef.current?.focus();
  }, [canStart, permissionLoading]);

  const selectProject = (id: string) => {
    selectionTouchedRef.current = true;
    setSelectedProjectId(id);
    setTargetSoftware("");
    setTargetVersion("");
    setReadiness(null);
    setContractFeedback({});
    setFailedProjectId(null);
    setOperationError(null);
    setTechnicalError(null);
    setPermissionDenied(false);
  };

  const choosePreset = (id: (typeof QUICK_START_PRESETS)[number]["id"]) => {
    const selected = QUICK_START_PRESETS.find((item) => item.id === id);
    if (!selected) return;
    setPreset(id);
    if (launchMode === "task") setTitle(selected.title);
    setGoal(selected.goal);
    setOperationError(null);
    setTechnicalError(null);
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || createdTaskHref) return;
    if (launchMode === "goal") {
      setContractFeedback({});
      setFailedProjectId(null);
      if (!canStart) {
        setPermissionDenied(true);
        return;
      }
      setBusy(true);
      setReadiness(null);
      setOperationError(null);
      setTechnicalError(null);
      setPermissionDenied(false);
      const creatingProject = isCreatingProject && !createdProjectId;
      let createdProject: Project | null = null;
      try {
        const result = await runGoalQuickStart(
          {
            goalText: goal,
            maxDispatchPerWake: goalTaskCount !== DEFAULT_MAX_DISPATCH_PER_WAKE ? goalTaskCount : undefined,
            project: creatingProject ? null : selectedProject,
            newProject: creatingProject
              ? {
                  name: newProjectName,
                  description: newProjectDescription,
                  trafficAudit: buildNewProjectTrafficAuditPayload({
                    enabled: newProjectTrafficAudit,
                    allowTlsDecryption: newProjectTrafficTlsDecrypt,
                  }),
                }
              : null,
          },
          {
            createProject: async (input) => {
              const project = await api.createProject(input);
              createdProject = project;
              setCreatedProjectId(project.id);
              onProjectCreated?.(project);
              selectionTouchedRef.current = true;
              setSelectedProjectId(project.id);
              return project;
            },
            saveGoal: (projectId, body) => goalAutopilotApi.saveGoal(projectId, body),
          },
        );
        if (result.kind === "invalid") {
          setOperationError(result.message);
          return;
        }
        rememberProject(result.project.id);
        navigate(`/projects/${result.project.id}/tasks`);
      } catch (error) {
        if (isPermissionError(error)) {
          setPermissionDenied(true);
        } else {
          setOperationError(
            createdProject || createdProjectId
              ? "项目已创建，但目标驱动未开启，可修复后重试。"
              : creatingProject
                ? "项目尚未创建，目标驱动也未开启，请修复后重试。"
                : "开启目标驱动失败，请稍后重试。",
          );
          setTechnicalError(errorMessage(error));
        }
      } finally {
        setBusy(false);
      }
      return;
    }
    if (parsedContract.error) return setOperationError(parsedContract.error);
    if (parsedDevice.error) return setOperationError(parsedDevice.error);
    setContractFeedback({});
    setFailedProjectId(null);
    if (!canStart) {
      setPermissionDenied(true);
      return;
    }
    setBusy(true);
    setStage("preflight");
    setReadiness(null);
    setOperationError(null);
    setTechnicalError(null);
    setPermissionDenied(false);
    const creatingProject = isCreatingProject && !createdProjectId;
    let createdProject: Project | null = null;
    let requestProjectId = selectedProject?.id ?? null;
    try {
      const result = await runQuickStart(
        {
          title,
          goal,
          project: creatingProject ? null : selectedProject,
          newProject: creatingProject
            ? {
                name: newProjectName,
                description: newProjectDescription,
                trafficAudit: buildNewProjectTrafficAuditPayload({
                  enabled: newProjectTrafficAudit,
                  allowTlsDecryption: newProjectTrafficTlsDecrypt,
                }),
              }
            : null,
          networkOverride,
          task_contract: parsedContract.contract,
          device: parsedDevice.device,
          ...taskEnvironmentPayload(targetSoftware, targetVersion),
        },
        {
          createProject: async (input) => {
            const project = await api.createProject(input);
            createdProject = project;
            requestProjectId = project.id;
            setCreatedProjectId(project.id);
            onProjectCreated?.(project);
            selectionTouchedRef.current = true;
            setSelectedProjectId(project.id);
            return project;
          },
          readiness: api.readiness,
          createTask: api.createTask,
        },
      );

      if (result.kind === "invalid") {
        setOperationError(result.message);
        setTechnicalError(null);
        setStage("describe");
        return;
      }
      if (result.kind === "readiness_failed") {
        setReadiness(result.readiness);
        return;
      }
      rememberProject(result.project.id);
      setStage("handoff");
      const href = `/projects/${result.project.id}/tasks/${result.task.canvas_id}?handoff=1`;
      if (taskFeedbackItems(result.task).length) {
        setContractFeedback(result.task);
        setCreatedTaskHref(href);
      } else navigate(href);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        setContractFeedback(error.taskContractFeedback);
        setFailedProjectId(requestProjectId);
      }
      if (isPermissionError(error)) {
        setPermissionDenied(true);
      } else {
        setOperationError(
          createdProject
            ? "任务未创建，刚创建的项目已保留，可修复后重试。"
            : creatingProject
              ? "项目尚未创建，任务也未创建，请修复后重试。"
              : "任务未创建，请稍后重试。",
        );
        setTechnicalError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  };

  const currentReadiness = readiness?.scope.kind === "project" && readiness.scope.project_id === configurationProjectId ? readiness : null;
  const failures = currentReadiness ? readinessFailures(currentReadiness) : [];

  return (
    <section className="intent-launch-rail surface-shell deepsonar-reveal" aria-labelledby={`intent-launch-title-${instanceId}`}>
      <div className="intent-launch-core surface-core">
        <div className="intent-launch-header">
          <div>
            <h2 id={`intent-launch-title-${instanceId}`}>{launchMode === "goal" ? "开启目标驱动" : "快速下达任务"}</h2>
          </div>
          <div className="ds-segmented" role="radiogroup" aria-label="发起模式">
            <button
              type="button"
              role="radio"
              aria-checked={launchMode === "goal"}
              className="ds-segmented-btn"
              onClick={() => {
                setLaunchMode("goal");
                setOperationError(null);
                setTechnicalError(null);
              }}
            >
              目标驱动
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={launchMode === "task"}
              className="ds-segmented-btn"
              onClick={() => {
                setLaunchMode("task");
                setOperationError(null);
                setTechnicalError(null);
              }}
            >
              单次任务
            </button>
          </div>
        </div>

        {canCancel && onCancel && <button type="button" className="intent-launch-cancel" onClick={onCancel} disabled={busy}>
          取消快捷启动
        </button>}

        {launchMode === "task" && <StepRail stage={stage} />}

        {permissionLoading ? (
          <div className="intent-launch-permission" role="status"><CircleNotch size={17} className="animate-spin" /><span>正在确认当前账号的任务权限…</span></div>
        ) : permissionDenied || !canStart ? (
          <div className="intent-launch-permission is-denied" role="alert">
            <span className="intent-launch-permission-icon"><LockKey size={18} weight="light" /></span>
            <div><strong>当前账号不能开始任务</strong><p>需要项目写入与任务写入权限。请切换到 operator/admin 账号，或让管理员调整访问范围。</p><Link to="/agents?tab=roles" className="intent-launch-inline-link">查看设置 <ArrowUpRight size={13} /></Link></div>
          </div>
        ) : (
          <form className="intent-launch-form" onSubmit={submit}>
            <div className="intent-launch-form-grid">
              {launchMode === "task" && (
                <div className="intent-launch-field intent-launch-field-wide">
                  <label htmlFor={`quick-start-title-${instanceId}`}>任务标题 <span>必填</span></label>
                  <input ref={titleInputRef} id={`quick-start-title-${instanceId}`} value={title} onChange={(event) => { setTitle(event.target.value); setPreset("custom"); }} maxLength={200} placeholder="例如：确认登录边界是否存在越权路径" required autoComplete="off" />
                </div>
              )}
              <div className="intent-launch-field intent-launch-field-wide">
                <label htmlFor={`quick-start-goal-${instanceId}`}>{launchMode === "goal" ? "项目目标与达成标准" : "任务描述"} <span>必填</span></label>
                <textarea ref={goalInputRef} id={`quick-start-goal-${instanceId}`} value={goal} onChange={(event) => { setGoal(event.target.value); setPreset("custom"); }} maxLength={launchMode === "goal" ? 4_000 : 20_000} rows={4} placeholder={launchMode === "goal" ? "输入项目目标、范围边界与达成标准，系统将持续评估并自动推进任务…" : "填写目标范围、已知边界与期望证据"} required />
              </div>
            </div>

            <div className="intent-launch-presets" aria-label="目标预设">
              <span className="intent-launch-field-caption">快速填入</span>
              <div className="intent-launch-preset-list">
                {QUICK_START_PRESETS.map((item) => <button key={item.id} type="button" className={preset === item.id ? "is-selected" : ""} aria-pressed={preset === item.id} onClick={() => choosePreset(item.id)}>{item.label}</button>)}
              </div>
            </div>

            <div className="intent-launch-form-grid intent-launch-context-grid">
              <div className="intent-launch-field">
                <label>项目空间 <span>默认归属</span></label>
                <SearchableSelect
                  value={selectedProjectId}
                  onChange={selectProject}
                  options={[
                    ...activeProjects.map((project) => ({ value: project.id, label: project.name })),
                    { value: NEW_PROJECT, label: activeProjects.length ? "＋ 新建一个项目空间" : "＋ 现在创建第一个项目空间" },
                  ]}
                  placeholder="选择项目空间"
                  ariaLabel="项目空间"
                  clearable={false}
                  className="block [&>button]:min-h-[42px] [&>button]:w-full"
                />
                <small>
                  {selectedProject
                    ? `上次使用或当前默认 · ${selectedProject.name}`
                    : activeProjects.length > 0
                      ? "将在提交任务时新建一个项目空间"
                      : "没有可用项目，将在这里创建一个本地项目空间"}
                </small>
              </div>
              {isCreatingProject && <div className="intent-launch-field">
                <label htmlFor={`quick-start-new-project-${instanceId}`}>新项目名称 <span>必填</span></label>
                <input id={`quick-start-new-project-${instanceId}`} value={newProjectName} onChange={(event) => setNewProjectName(event.target.value)} maxLength={120} placeholder="例如：登录边界复核" required autoComplete="off" />
                <input className="intent-launch-secondary-input" value={newProjectDescription} onChange={(event) => setNewProjectDescription(event.target.value)} maxLength={500} placeholder="一句话说明（可选）" autoComplete="off" aria-label="项目说明，可选" />
                <div className="intent-launch-checkbox-group is-compact">
                  <label className="intent-launch-checkbox">
                    <input
                      type="checkbox"
                      checked={newProjectTrafficAudit}
                      onChange={(event) => {
                        const next = event.target.checked;
                        setNewProjectTrafficAudit(next);
                        if (!next) setNewProjectTrafficTlsDecrypt(false);
                      }}
                      disabled={busy}
                    />
                    <span className="intent-launch-checkbox-copy">
                      <strong className="intent-launch-checkbox-title">默认开启网络流量审计（创建前可取消；仅在允许外部网络时生效）</strong>
                    </span>
                  </label>
                  <label className={`intent-launch-checkbox is-nested${newProjectTrafficAudit ? "" : " is-disabled"}`}>
                    <input
                      type="checkbox"
                      checked={newProjectTrafficAudit && newProjectTrafficTlsDecrypt}
                      onChange={(event) => setNewProjectTrafficTlsDecrypt(event.target.checked)}
                      disabled={busy || !newProjectTrafficAudit}
                    />
                    <span className="intent-launch-checkbox-copy">
                      <strong className="intent-launch-checkbox-title">默认开启 TLS 解密（创建前可取消；取消勾选时仅采集元信息与明文）</strong>
                    </span>
                  </label>
                </div>
              </div>}
            </div>

            {launchMode === "goal" ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TaskCountStepper
                  value={goalTaskCount}
                  disabled={busy}
                  onChange={setGoalTaskCount}
                />
              </div>
            ) : (
            <details className="intent-launch-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
              <summary><span><Target size={15} weight="light" />执行选项</span><strong>网络 · {networkOverrideLabel(networkOverride)}</strong></summary>
              <div className="intent-launch-advanced-body">
                <fieldset>
                  <legend>外部网络</legend>
                  {(["inherit", "allow", "deny"] as NetworkOverride[]).map((value) => <label key={value} className={networkOverride === value ? "is-selected" : ""}><input type="radio" name={`quick-start-network-${instanceId}`} value={value} checked={networkOverride === value} onChange={() => setNetworkOverride(value)} /><span>{networkOverrideLabel(value)}</span></label>)}
                </fieldset>
                <div className="intent-launch-advanced-section">
                  <TaskEnvironmentFields
                    software={targetSoftware}
                    version={targetVersion}
                    onSoftware={setTargetSoftware}
                    onVersion={setTargetVersion}
                    projectDefault={projectDefault}
                    disabled={busy || Boolean(createdTaskHref)}
                  />
                </div>
                <div className="intent-launch-advanced-section">
                  <TaskDeviceEditor value={deviceDraft} onChange={setDeviceDraft} />
                </div>
                <div className="intent-launch-advanced-section">
                  <TaskContractEditor value={contractDraft} onChange={setContractDraft} disabled={busy || Boolean(createdTaskHref)} />
                </div>
                {isCreatingProject && <p>设备任务需先选择已有项目并在项目设置中启用设备接入。</p>}
              </div>
            </details>
            )}
            <TaskContractFeedbackView feedback={contractFeedback} />

            {currentReadiness && !currentReadiness.ready && <div className="intent-launch-readiness" role="alert">
              <div className="intent-launch-alert-title"><ShieldWarning size={18} weight="light" /><div><strong>平台暂时不能启动这个任务</strong><span>预检发现 {failures.length} 项需要处理，项目已保留，你可以修复后重试。</span></div></div>
              <ul>{failures.slice(0, 5).map((check) => {
                const repair = resolveReadinessFix(check.fix, currentReadiness.scope, configurationProjectId);
                return (
                  <li key={check.code}>
                    <WarningCircle size={14} weight="light" />
                    <span>
                      <b>{check.message}</b>
                      {repair && (isExternalHref(repair.href)
                        ? <a href={repair.href} target="_blank" rel="noreferrer">{repair.target}<ArrowUpRight size={12} /></a>
                        : <Link to={repair.href}>{repair.target}<ArrowUpRight size={12} /></Link>)}
                      {check.code === "RUNTIME_IMAGE_PIN_STALE"
                        && currentReadiness.scope.project_id
                        && check.runtime_image?.runtime_image_id
                        && check.runtime_image.latest_version_id && (
                        <button
                          type="button"
                          className="intent-launch-image-enable"
                          disabled={busy}
                          onClick={async () => {
                            if (!currentReadiness.scope.project_id || !check.runtime_image?.runtime_image_id || !check.runtime_image.latest_version_id) return;
                            setBusy(true);
                            try {
                              await api.bindProjectRuntimeImage(
                                currentReadiness.scope.project_id,
                                check.runtime_image.runtime_image_id,
                                true,
                              );
                              setReadiness(null);
                              setOperationError(null);
                            } catch (error) {
                              setOperationError(error instanceof Error ? error.message : String(error));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          升级 pin 到 {check.runtime_image.latest_version ?? "最新 trusted"}
                        </button>
                      )}
                    </span>
                  </li>
                );
              })}</ul>
              {failures.length > 5 && <small>还有 {failures.length - 5} 项，请先处理上面的关键问题。</small>}
            </div>}

            {operationError && <div className="intent-launch-operation-error" role="alert"><WarningCircle size={16} weight="light" /><div><span>{operationError}</span>{technicalError && <details><summary>技术详情</summary><code>{technicalError}</code></details>}</div></div>}

            <SnapshotConfigurationNotice feedback={failedProjectId === configurationProjectId ? contractFeedback : {}}
              projectId={configurationProjectId} readiness={currentReadiness} />
            <div className="intent-launch-submit-row">
              <div><span className="intent-launch-submit-note">{launchMode === "goal" ? `目标驱动 · 每次最多派发 ${goalTaskCount} 项` : networkOverrideLabel(networkOverride)}</span></div>
              {launchMode === "goal" ? (
                <PrimaryButton type="submit" busy={busy} disabled={!canStart || permissionLoading}>
                  {busy ? "正在开启目标驱动" : <><span>开启目标驱动</span><ArrowRight size={15} weight="light" /></>}
                </PrimaryButton>
              ) : createdTaskHref ? (
                <PrimaryButton type="button" onClick={() => navigate(createdTaskHref)}>进入已创建任务</PrimaryButton>
              ) : (
                <PrimaryButton type="submit" busy={busy} disabled={!canStart || permissionLoading || Boolean(parsedContract.error || parsedDevice.error)}>
                  {busy ? "检查并进入画布" : <><span>开始任务</span><ArrowRight size={15} weight="light" /></>}
                </PrimaryButton>
              )}
            </div>
          </form>
        )}
      </div>
    </section>
  );
}

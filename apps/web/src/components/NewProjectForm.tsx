import { DEFAULT_MAX_DISPATCH_PER_WAKE } from "@deepsonar/shared-types";
import { LockKey, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type Project } from "../api";
import { useAuth } from "../auth";
import {
  buildNewProjectTrafficAuditPayload,
  createProjectSpace,
  DEFAULT_NEW_PROJECT_TRAFFIC_AUDIT,
  errorMessage,
  hasProjectWritePermission,
  hasTaskWritePermission,
  isPermissionError,
} from "../dashboard-quick-start";
import { goalAutopilotApi } from "./goal-autopilot/goal-autopilot-api";
import { TaskCountStepper } from "./goal-autopilot/ProjectGoalBarPanels";
import { PrimaryButton } from "../ui";

interface NewProjectFormProps {
  onProjectCreated?: (project: Project) => void;
  onCancel?: () => void;
  canCancel?: boolean;
}

export function NewProjectForm({ onProjectCreated, onCancel, canCancel = false }: NewProjectFormProps) {
  const navigate = useNavigate();
  const { status, me } = useAuth();
  const instanceId = useId().replace(/:/g, "");
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [initialGoal, setInitialGoal] = useState("");
  const [goalTaskCount, setGoalTaskCount] = useState<number>(DEFAULT_MAX_DISPATCH_PER_WAKE);
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const [trafficAuditEnabled, setTrafficAuditEnabled] = useState<boolean>(DEFAULT_NEW_PROJECT_TRAFFIC_AUDIT.enabled);
  const [trafficAuditTlsDecrypt, setTrafficAuditTlsDecrypt] = useState<boolean>(DEFAULT_NEW_PROJECT_TRAFFIC_AUDIT.allowTlsDecryption);
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [technicalError, setTechnicalError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);

  const canCreate = hasProjectWritePermission(status, me);
  const canWriteTasks = hasTaskWritePermission(status, me);
  const permissionLoading = status === null && me === null;

  useEffect(() => {
    if (!permissionLoading && canCreate) nameInputRef.current?.focus();
  }, [canCreate, permissionLoading]);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!canCreate) {
      setPermissionDenied(true);
      return;
    }
    const trimmedGoal = initialGoal.trim();
    if (trimmedGoal && !canWriteTasks) {
      setOperationError("设定初始目标需要任务写入权限；清空目标后仍可仅创建项目。");
      setTechnicalError(null);
      return;
    }
    setBusy(true);
    setOperationError(null);
    setTechnicalError(null);
    setPermissionDenied(false);
    let projectId = createdProjectId;
    try {
      if (!projectId) {
        const result = await createProjectSpace(
          {
            name,
            description,
            trafficAudit: buildNewProjectTrafficAuditPayload({
              enabled: trafficAuditEnabled,
              allowTlsDecryption: trafficAuditTlsDecrypt,
            }),
          },
          { createProject: api.createProject },
        );
        if (result.kind === "invalid") {
          setOperationError(result.message);
          return;
        }
        projectId = result.project.id;
        setCreatedProjectId(projectId);
        onProjectCreated?.(result.project);
      }
      if (trimmedGoal) {
        await goalAutopilotApi.saveGoal(projectId, {
          goal_text: trimmedGoal,
          ...(goalTaskCount !== DEFAULT_MAX_DISPATCH_PER_WAKE ? { max_dispatch_per_wake: goalTaskCount } : {}),
        });
      }
      navigate(`/projects/${projectId}/tasks`);
    } catch (error) {
      if (projectId) {
        setOperationError("项目已创建，但目标驱动未开启，可进入项目后重试。");
        setTechnicalError(errorMessage(error));
      } else if (isPermissionError(error)) {
        setPermissionDenied(true);
      } else {
        setOperationError("项目尚未创建，请修复后重试。");
        setTechnicalError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="intent-launch-rail surface-shell deepsonar-reveal" aria-labelledby={`new-project-title-${instanceId}`}>
      <div className="intent-launch-core surface-core">
        <div className="intent-launch-header">
          <div>
            <h2 id={`new-project-title-${instanceId}`}>新建项目</h2>
          </div>
        </div>

        {canCancel && onCancel && (
          <button type="button" className="intent-launch-cancel" onClick={onCancel} disabled={busy}>
            取消
          </button>
        )}

        {permissionLoading ? (
          <div className="intent-launch-permission" role="status">正在确认当前账号的项目权限…</div>
        ) : permissionDenied || !canCreate ? (
          <div className="intent-launch-permission is-denied" role="alert">
            <span className="intent-launch-permission-icon"><LockKey size={18} weight="light" /></span>
            <div>
              <strong>当前账号不能创建项目</strong>
              <p>只需要项目写入权限。下达任务仍需要任务写入权限。</p>
              <Link to="/agents?tab=roles" className="intent-launch-inline-link">查看设置</Link>
            </div>
          </div>
        ) : (
          <form className="intent-launch-form" onSubmit={submit}>
            <div className="intent-launch-form-grid">
              <div className="intent-launch-field intent-launch-field-wide">
                <label htmlFor={`new-project-name-${instanceId}`}>项目名称 <span>必填</span></label>
                <input
                  ref={nameInputRef}
                  id={`new-project-name-${instanceId}`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={120}
                  placeholder="例如：登录边界复核"
                  required
                  autoComplete="off"
                />
              </div>
              <div className="intent-launch-field intent-launch-field-wide">
                <label htmlFor={`new-project-description-${instanceId}`}>项目说明 <span>可选</span></label>
                <textarea
                  id={`new-project-description-${instanceId}`}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  maxLength={500}
                  rows={3}
                  placeholder="简述项目范围或背景（可选）"
                />
              </div>
              <div className="intent-launch-field intent-launch-field-wide">
                <label htmlFor={`new-project-goal-${instanceId}`}>初始项目目标 <span>可选，填写后自动开启目标驱动</span></label>
                <textarea
                  id={`new-project-goal-${instanceId}`}
                  value={initialGoal}
                  onChange={(event) => setInitialGoal(event.target.value)}
                  maxLength={4_000}
                  rows={3}
                  disabled={busy}
                  placeholder="填写项目目标、范围边界与达成标准，创建后自动开启目标驱动（可选）"
                />
                {initialGoal.trim() && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <TaskCountStepper
                      value={goalTaskCount}
                      disabled={busy}
                      onChange={setGoalTaskCount}
                    />
                  </div>
                )}
              </div>
              <div className="intent-launch-field intent-launch-field-wide">
                <div className="intent-launch-checkbox-group">
                  <label className="intent-launch-checkbox">
                    <input
                      type="checkbox"
                      checked={trafficAuditEnabled}
                      onChange={(event) => {
                        const next = event.target.checked;
                        setTrafficAuditEnabled(next);
                        if (!next) setTrafficAuditTlsDecrypt(false);
                      }}
                      disabled={busy}
                    />
                    <span className="intent-launch-checkbox-copy">
                      <strong className="intent-launch-checkbox-title">默认开启网络流量审计（创建前可取消）</strong>
                      <small className="intent-launch-checkbox-hint">
                        未取消时开启基础流量审计；仅在任务允许外部网络时生效，创建后可在项目流量页随时关闭。
                      </small>
                    </span>
                  </label>
                  <label className={`intent-launch-checkbox is-nested${trafficAuditEnabled ? "" : " is-disabled"}`}>
                    <input
                      type="checkbox"
                      checked={trafficAuditEnabled && trafficAuditTlsDecrypt}
                      onChange={(event) => setTrafficAuditTlsDecrypt(event.target.checked)}
                      disabled={busy || !trafficAuditEnabled}
                    />
                    <span className="intent-launch-checkbox-copy">
                      <strong className="intent-launch-checkbox-title">默认开启 TLS 解密（创建前可取消）</strong>
                      <small className="intent-launch-checkbox-hint">
                        未取消时解密加密流量；取消勾选时仅采集元信息与明文，禁止外部网络时不启动采集。
                      </small>
                    </span>
                  </label>
                </div>
              </div>
            </div>

            {operationError && (
              <div className="intent-launch-operation-error" role="alert">
                <WarningCircle size={16} weight="light" />
                <div>
                  <span>{operationError}</span>
                  {createdProjectId && (
                    <div className="mt-1">
                      <Link to={`/projects/${createdProjectId}/tasks`} className="intent-launch-inline-link">
                        进入已创建项目
                      </Link>
                    </div>
                  )}
                  {technicalError && <details><summary>技术详情</summary><code>{technicalError}</code></details>}
                </div>
              </div>
            )}

            <div className="intent-launch-submit-row">
              <div />
              <PrimaryButton type="submit" busy={busy} disabled={!canCreate || permissionLoading}>
                {busy ? (createdProjectId ? "正在开启目标驱动" : "正在创建项目") : (createdProjectId ? "重试开启目标驱动" : "创建项目")}
              </PrimaryButton>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}

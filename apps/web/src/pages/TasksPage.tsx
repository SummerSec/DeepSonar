import { TaskContractEditor, TaskContractFeedbackView } from "../components/TaskContractEditor";
import { taskEnvironmentPayload } from "./task-environment-payload.js";
import { EMPTY_TASK_DEVICE, parseTaskDevice, TaskDeviceEditor } from "../components/TaskDeviceEditor";
import { TaskNetworkEditor } from "../components/TaskNetworkEditor";
import { SnapshotConfigurationNotice } from "../components/SnapshotConfigurationNotice";
import { parseTaskContractDraft, taskFeedbackItems, type TaskContractFeedback } from "../task-contract-editor";
import { ApiRequestError } from "../login-error";
import { CaretRight, Plus, WarningCircle, X } from "@phosphor-icons/react";
import { GitMerge } from "kubai-icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { SharedAssetInputErrorDetail } from "@deepsonar/shared-types";
import { TaskSharedAssetInputsEditor } from "../components/TaskSharedAssetInputsEditor";
import {
  applySupersededVersionUpdate,
  parseInitialTaskSharedAssetInputs,
  removeTaskSharedAssetInput,
  toCreateTaskSharedAssetInputsPayload,
  type TaskSharedAssetInputDraft,
} from "../task-shared-asset-inputs";
import { api, type CanvasSummary, type EffectiveFindingProtocol, type FindingProtocolConfig, type FindingSummary, type Project } from "../api";
import { ProjectDateFilter } from "../components/ProjectDateFilter";
import { readDates, timeQuery } from "../project-dates";
import { useTaskCanvasList } from "./useTaskCanvasList";
import { useOperationFeedback } from "../use-operation-feedback";
import { FeedbackNotice } from "../FeedbackNotice";
import { DatetimeLocalPicker } from "../DatetimeLocalPicker";
import { FindingProtocolEditor } from "../FindingProtocolEditor";
import { SearchableMultiSelect } from "../SearchableSelect";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { deriveCanvasLifecycle } from "../task-lifecycle";
import { formatBeijingTime, nextBeijing8amLocalValue, parseDatetimeLocalToIso, scheduleTimeIssue } from "../task-schedule";
import { SEED_SEVERITY_OPTIONS, composeRetryErrorMessage, COMPOSE_SEED_VERIFY_OPTIONS, defaultComposeTaskTemplate, filterComposeSeedCandidates, isComposeChainMode, MAX_COMPOSE_SEEDS, parseComposeSeedQuery } from "../composeTaskModel";
import { useTaskRetry } from "../use-task-retry";
import { DISPOSITION_OPTIONS, EmptyState, FilterSelect, PageHeader, PageSkeleton, PrimaryButton, SecondaryButton, SeverityBadge, formatTime } from "../ui";
import { TaskEnvironmentFields } from "./TaskEnvironmentFields.js";
import { TaskListCard } from "./TaskListCard";
import { TaskListStatsBar } from "./TaskListStatsBar";
import { TaskAttentionSection } from "../components/TaskAttentionSection";
import {
  applyTaskAttentionUrlState,
  partitionTasksByAttention,
  readTaskAttentionUrlState,
  shouldAutoBypassTaskFocus,
  type TaskFoldBucketId,
} from "../task-attention-view";
import {
  filterActualRunningCanvases,
  summarizeRunningCanvases,
  type TaskListFilter,
  type TaskListStatus,
} from "../task-running-summary";
import { useProjectDefault } from "./use-project-default.js";
import { ProjectGoalBar } from "../components/goal-autopilot/ProjectGoalBar";

/** 立即开始，或指定墙钟时间（按浏览器本地时区选择，提交为 ISO UTC）。 */
type ScheduleMode = "immediate" | "at";

function NewTaskForm({ projectId, initialSeedIds = [], initialChainMode = false, initialAssetInputs = [], onDone, onCancel, flash }: { projectId: string; initialSeedIds?: string[]; initialChainMode?: boolean; initialAssetInputs?: TaskSharedAssetInputDraft[]; onDone: (canvasId: string) => void; onCancel: () => void; flash: ReturnType<typeof useOperationFeedback>["flash"] }) {
  const projectDefault = useProjectDefault(projectId);
  const initialTemplate = defaultComposeTaskTemplate(initialSeedIds.length, initialChainMode);
  const [form, setForm] = useState<{ title: string; content: string; kind: "standard" | "compose"; network: "project" | "allow" | "deny"; schedule: ScheduleMode; startAtLocal: string; targetSoftware: string; targetVersion: string }>({
    title: initialTemplate.title,
    content: initialTemplate.content,
    kind: initialSeedIds.length ? "compose" : "standard",
    network: "project",
    schedule: "immediate",
    startAtLocal: nextBeijing8amLocalValue(),
    targetSoftware: "",
    targetVersion: "",
  });
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [contractDraft, setContractDraft] = useState("");
  const [deviceDraft, setDeviceDraft] = useState(EMPTY_TASK_DEVICE);
  const parsedDevice = parseTaskDevice(deviceDraft);
  const [contractFeedback, setContractFeedback] = useState<TaskContractFeedback>({});
  const [selectedAssetInputs, setSelectedAssetInputs] = useState<TaskSharedAssetInputDraft[]>(() => initialAssetInputs);
  const [assetInputErrors, setAssetInputErrors] = useState<SharedAssetInputErrorDetail[]>([]);
  const [createdCanvasId, setCreatedCanvasId] = useState<string | null>(null);
  const parsedContract = parseTaskContractDraft(contractDraft);
  const [findingProtocol, setFindingProtocol] = useState<FindingProtocolConfig | null>(null);
  const [effectiveFindingProtocol, setEffectiveFindingProtocol] = useState<EffectiveFindingProtocol | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [seedCandidates, setSeedCandidates] = useState<FindingSummary[]>([]);
  const [selectedSeedIds, setSelectedSeedIds] = useState(() => new Set(initialSeedIds));
  const [seedSearch, setSeedSearch] = useState("");
  const [seedSeverities, setSeedSeverities] = useState<string[]>([]);
  const [seedProfiles, setSeedProfiles] = useState<string[]>([]);
  const [seedDispositions, setSeedDispositions] = useState<string[]>([]);
  const [seedVerifyStatuses, setSeedVerifyStatuses] = useState<string[]>([]);
  const [seedCanvases, setSeedCanvases] = useState<string[]>([]);
  const [seedLoading, setSeedLoading] = useState(initialSeedIds.length > 0);
  /** Tick so past-time warnings update if the form stays open across a boundary. */
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    let active = true;
    api.settings(projectId).then((settings) => {
      if (active) setEffectiveFindingProtocol(settings.effective_finding_protocol);
    }).catch(() => {});
    return () => { active = false; };
  }, [projectId]);
  useEffect(() => {
    if (form.kind !== "compose") return;
    let active = true;
    setSeedLoading(true);
    api.findings({ project_id: projectId })
      .then((items) => {
        if (!active) return;
        const eligible = filterComposeSeedCandidates(items);
        setSeedCandidates(eligible);
        setSelectedSeedIds((current) => new Set([...current].filter((id) => eligible.some((item) => item.id === id))));
      })
      .catch((error) => {
        if (active) flash(`加载可代入 Finding 失败：${error instanceof Error ? error.message : error}`, "error");
      })
      .finally(() => active && setSeedLoading(false));
    return () => { active = false; };
  }, [form.kind, projectId]);
  useEffect(() => {
    if (form.schedule !== "at") return;
    const timer = window.setInterval(() => setClock(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [form.schedule]);

  const scheduleIssue = form.schedule === "at" ? scheduleTimeIssue(form.startAtLocal, clock) : null;
  const filteredSeedCandidates = useMemo(() => {
    return filterComposeSeedCandidates(seedCandidates, {
      search: seedSearch,
      severities: seedSeverities,
      profiles: seedProfiles,
      dispositions: seedDispositions,
      verifyStatuses: seedVerifyStatuses,
      canvasIds: seedCanvases,
    });
  }, [seedCandidates, seedSearch, seedSeverities, seedProfiles, seedDispositions, seedVerifyStatuses, seedCanvases]);
  const seedCanvasOptions = useMemo(() => {
    const labels = new Map<string, string>();
    for (const finding of seedCandidates) {
      if (!finding.canvas_id) continue;
      labels.set(finding.canvas_id, finding.canvas_title ?? finding.canvas_id.slice(0, 8));
    }
    return [...labels.entries()].map(([value, label]) => ({ value, label }));
  }, [seedCandidates]);
  const scheduledPreview = useMemo(() => {
    if (form.schedule !== "at" || scheduleIssue) return null;
    const iso = parseDatetimeLocalToIso(form.startAtLocal);
    return iso ? formatBeijingTime(iso) : null;
  }, [form.schedule, form.startAtLocal, scheduleIssue]);

  const customEnvLabel = [form.targetSoftware.trim(), form.targetVersion.trim()].filter(Boolean).join(" ");
  const defaultEnvLabel = projectDefault.state === "default"
    ? [projectDefault.value.software, projectDefault.value.version].filter(Boolean).join(" ")
    : "";
  const hasCustomOptions = form.schedule === "at"
    || form.network !== "project"
    || Boolean(deviceDraft.transport)
    || Boolean(customEnvLabel)
    || findingProtocol !== null
    || Boolean(contractDraft.trim());
  const optionSummaryParts = [
    form.schedule === "at" ? (scheduledPreview ? `定时 ${scheduledPreview}` : "指定时间") : "立即开始",
    form.network === "allow" ? "允许出网" : form.network === "deny" ? "禁止出网" : "网络继承项目",
    deviceDraft.transport ? `设备 ${deviceDraft.transport}` : "无需设备",
    ...(customEnvLabel ? [`环境 ${customEnvLabel}`] : defaultEnvLabel ? [`环境 ${defaultEnvLabel}`] : []),
    ...(findingProtocol !== null ? ["自定义协议"] : []),
    ...(contractDraft.trim() ? ["含契约"] : []),
  ];
  const blockingError = scheduleIssue ?? parsedDevice.error ?? parsedContract.error ?? null;

  return (
    <div className="ds-composer-shell deepsonar-reveal">
      <form
        className="ds-surface"
        onSubmit={async (e) => {
          e.preventDefault();
          if (submitting || createdCanvasId) return;
          if (parsedContract.error) { setOptionsOpen(true); return flash(parsedContract.error, "error"); }
          if (parsedDevice.error) { setOptionsOpen(true); return flash(parsedDevice.error, "error"); }
          setContractFeedback({});
          setAssetInputErrors([]);
          if (!form.title.trim()) return flash("请填写任务标题", "error");
          if (!form.content.trim()) return flash("请填写任务描述", "error");
          if (form.kind === "compose" && selectedSeedIds.size === 0) {
            return flash("组合续挖任务至少选择 1 条可代入 Finding", "error");
          }
          if (selectedSeedIds.size > MAX_COMPOSE_SEEDS) return flash(`组合续挖任务最多选择 ${MAX_COMPOSE_SEEDS} 条 Finding`, "error");
          let scheduledStartAt: string | undefined;
          if (form.schedule === "at") {
            const issue = scheduleTimeIssue(form.startAtLocal);
            if (issue) { setOptionsOpen(true); return flash(issue, "error"); }
            const iso = parseDatetimeLocalToIso(form.startAtLocal);
            if (!iso) { setOptionsOpen(true); return flash("请选择合法的开始时间", "error"); }
            scheduledStartAt = iso;
          }
          setSubmitting(true);
          try {
            const sharedAssetInputsPayload = toCreateTaskSharedAssetInputsPayload(selectedAssetInputs);
            const result = await api.createTask(projectId, {
              ...(parsedContract.contract ? { task_contract: parsedContract.contract } : {}),
              ...(parsedDevice.device ? { device: parsedDevice.device } : {}),
              title: form.title.trim(),
              content: form.content.trim(),
              kind: form.kind,
              ...(form.kind === "compose" ? { seed_finding_ids: [...selectedSeedIds] } : {}),
              ...(form.network === "project" ? {} : { allow_egress: form.network === "allow" }),
              ...(findingProtocol ? { finding_protocol: findingProtocol } : {}),
              ...(scheduledStartAt ? { scheduled_start_at: scheduledStartAt } : {}),
              ...(sharedAssetInputsPayload ? { shared_asset_inputs: sharedAssetInputsPayload } : {}),
              // #1320：目标环境随创建一起提交，服务端冻结进 Job 快照；留空则不声明。
              ...taskEnvironmentPayload(form.targetSoftware, form.targetVersion),
            });
            flash(
              result.scheduled_start_at
                ? `任务已创建，将于 ${formatBeijingTime(result.scheduled_start_at) ?? "计划时间"} 开始执行`
                : "任务已创建，等待调度执行",
              taskFeedbackItems(result).length > 0 ? "warn" : "ok",
            );
            if (taskFeedbackItems(result).length) {
              setContractFeedback(result);
              setCreatedCanvasId(result.canvas_id);
            } else onDone(result.canvas_id);
          } catch (error) {
            if (error instanceof ApiRequestError) {
              setContractFeedback(error.taskContractFeedback);
              const inputErrs = error.sharedAssetInputFeedback.shared_asset_input_errors;
              if (inputErrs?.length) {
                setAssetInputErrors(inputErrs);
                return;
              }
            }
            flash(`创建失败：${error instanceof Error ? error.message : error}`, "error");
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="ds-surface-head">
          <h2 className="ds-surface-title ds-surface-title-lg">下达任务</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="ds-segmented" role="radiogroup" aria-label="任务类型">
              <button
                type="button"
                role="radio"
                aria-checked={form.kind === "standard"}
                onClick={() => {
                  setForm({ ...form, kind: "standard" });
                  setSelectedSeedIds(new Set());
                }}
                className="ds-segmented-btn"
              >
                普通任务
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={form.kind === "compose"}
                onClick={() => setForm({ ...form, kind: "compose" })}
                className="ds-segmented-btn"
              >
                <GitMerge size={14} trigger="auto" />
                组合续挖
              </button>
            </div>
            <button type="button" onClick={onCancel} className="ds-close-btn" aria-label="关闭">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="ds-surface-body">
          <label className="ds-field">
            <span className="ds-field-label">任务标题 <span className="ds-field-required">*</span></span>
            <input
              id="task-title"
              autoFocus
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              className="theme-input-surface ds-input"
              placeholder="例如：确认登录与权限链路是否存在越权绕过"
              maxLength={200}
            />
          </label>

          <label className="ds-field">
            <span className="ds-field-label">任务描述 <span className="ds-field-required">*</span></span>
            <textarea
              id="task-content"
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
              className="theme-input-surface ds-input ds-textarea"
              placeholder="填写目标范围、已知边界与期望证据"
              maxLength={20_000}
              rows={5}
            />
          </label>

          {form.kind === "compose" && (
            <section className="ds-divider-top flex flex-col gap-3" aria-labelledby="compose-seeds-heading">
              {initialChainMode && (
                <p className="ds-field-hint">
                  已按勾选发现预填串链组合种子与任务模板；请确认后手动点击「创建任务」，系统不会自动触发执行。
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 id="compose-seeds-heading" className="ds-surface-title">选择要深挖的 Finding（含未确认）</h3>
                  <span className={`ds-pill ${selectedSeedIds.size ? "is-accent" : ""}`}>{selectedSeedIds.size} / {MAX_COMPOSE_SEEDS}</span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="ds-field-meta">筛选 {filteredSeedCandidates.length} 条</span>
                  <button
                    type="button"
                    className="ds-field-link"
                    disabled={!filteredSeedCandidates.length}
                    onClick={() => setSelectedSeedIds((current) => {
                      const next = new Set(current);
                      for (const finding of filteredSeedCandidates) {
                        if (next.size >= MAX_COMPOSE_SEEDS) break;
                        next.add(finding.id);
                      }
                      return next;
                    })}
                  >
                    全选当前结果
                  </button>
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                <input value={seedSearch} onChange={(event) => setSeedSearch(event.target.value)} className="theme-input-surface ds-input" placeholder="搜索标题、位置、标签…" aria-label="搜索可代入 Finding" />
                <SearchableMultiSelect value={seedSeverities} onChange={setSeedSeverities} options={SEED_SEVERITY_OPTIONS} placeholder="全部风险" ariaLabel="按风险筛选种子" className="block [&>button]:w-full" />
                <SearchableMultiSelect value={seedProfiles} onChange={setSeedProfiles} options={[...new Set(seedCandidates.map((finding) => finding.profile))].sort().map((value) => ({ value, label: value }))} placeholder="全部 profile" ariaLabel="按 profile 筛选种子" className="block [&>button]:w-full" />
                <SearchableMultiSelect value={seedVerifyStatuses} onChange={setSeedVerifyStatuses} options={COMPOSE_SEED_VERIFY_OPTIONS.map((option) => ({ value: option.value, label: option.label }))} placeholder="全部验证" ariaLabel="按验证状态筛选种子" className="block [&>button]:w-full" />
                <SearchableMultiSelect value={seedDispositions} onChange={setSeedDispositions} options={DISPOSITION_OPTIONS.filter((option) => ["open", "accepted", "human_reproducing", "confirmed_vuln"].includes(option.value))} placeholder="全部处置" ariaLabel="按处置状态筛选种子" className="block [&>button]:w-full" />
                <SearchableMultiSelect value={seedCanvases} onChange={setSeedCanvases} options={seedCanvasOptions} placeholder="全部原任务" ariaLabel="按原任务筛选种子" className="block [&>button]:w-full" />
              </div>
              <div className="ds-seed-list">
                {seedLoading ? (
                  <div className="py-6 text-center text-[12px] text-[var(--muted)]">正在加载候选…</div>
                ) : filteredSeedCandidates.length === 0 ? (
                  <div className="py-6 text-center text-[12px] text-[var(--muted)]">没有符合当前筛选的可代入 Finding</div>
                ) : filteredSeedCandidates.map((finding) => {
                  const checked = selectedSeedIds.has(finding.id);
                  const disabled = !checked && selectedSeedIds.size >= MAX_COMPOSE_SEEDS;
                  return (
                    <label key={finding.id} className={`ds-seed-row ${disabled ? "opacity-45" : ""}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => setSelectedSeedIds((current) => {
                          const next = new Set(current);
                          if (next.has(finding.id)) next.delete(finding.id);
                          else if (next.size < MAX_COMPOSE_SEEDS) next.add(finding.id);
                          return next;
                        })}
                        className="mt-1"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-medium text-[var(--text)]">{finding.title}</span>
                          <SeverityBadge severity={finding.severity} />
                          <span className="ds-pill">{COMPOSE_SEED_VERIFY_OPTIONS.find((option) => option.value === String(finding.verify_status ?? "pending"))?.label ?? finding.verify_status ?? "待验证"}</span>
                          <span className="ds-pill">{DISPOSITION_OPTIONS.find((option) => option.value === String(finding.disposition ?? "open"))?.label ?? finding.disposition}</span>
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[11px] text-[var(--muted)]">{finding.profile} · {finding.canvas_title ?? "原任务未知"} · {finding.location ?? "无位置"}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </section>
          )}

          <TaskSharedAssetInputsEditor
            projectId={projectId}
            value={selectedAssetInputs}
            onChange={(next) => { setSelectedAssetInputs(next); setAssetInputErrors([]); }}
            errors={assetInputErrors}
            onAcceptSuperseded={(detail) => {
              setSelectedAssetInputs((current) => applySupersededVersionUpdate(current, detail));
              setAssetInputErrors((current) => current.filter((err) => err.superseded_detail?.selected_version_id !== detail.selected_version_id));
            }}
            onRemoveVersion={(versionId) => {
              setSelectedAssetInputs((current) => removeTaskSharedAssetInput(current, versionId));
              setAssetInputErrors((current) => current.filter((err) => err.superseded_detail?.selected_version_id !== versionId));
            }}
            disabled={submitting || Boolean(createdCanvasId)}
          />

          <TaskContractFeedbackView feedback={contractFeedback} />
          <SnapshotConfigurationNotice feedback={contractFeedback} projectId={projectId} />
        </div>

        <details
          className="ds-disclosure"
          open={optionsOpen}
          onToggle={(event) => setOptionsOpen(event.currentTarget.open)}
        >
          <summary>
            <span className="ds-disclosure-lead">
              <CaretRight size={14} className="ds-disclosure-caret" aria-hidden="true" />
              <span>执行选项</span>
            </span>
            <span className={`ds-disclosure-summary-meta ${hasCustomOptions ? "is-customized" : ""}`}>
              {optionSummaryParts.join(" · ")}
            </span>
          </summary>
          <div className="ds-disclosure-body">
            <div className="ds-grid-2">
              <fieldset className="ds-field m-0 border-0 p-0">
                <legend className="ds-field-label px-0">执行时间</legend>
                <div className="ds-segmented is-block" role="radiogroup" aria-label="执行时间">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.schedule === "immediate"}
                    onClick={() => setForm({ ...form, schedule: "immediate" })}
                    className="ds-segmented-btn"
                  >
                    立即开始
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.schedule === "at"}
                    onClick={() => setForm({
                      ...form,
                      schedule: "at",
                      startAtLocal: form.startAtLocal || nextBeijing8amLocalValue(),
                    })}
                    className="ds-segmented-btn"
                  >
                    指定时间
                  </button>
                </div>
              </fieldset>
              <TaskNetworkEditor value={form.network} onChange={(network) => setForm({ ...form, network })} />
            </div>

            {form.schedule === "at" && (
              <div className="ds-field">
                <div className="ds-field-head">
                  <span className="ds-field-meta">开始时刻（本机时区）</span>
                  <button
                    type="button"
                    onClick={() => setForm({ ...form, startAtLocal: nextBeijing8amLocalValue() })}
                    className="ds-field-link"
                  >
                    下一北京时间 08:00
                  </button>
                </div>
                <DatetimeLocalPicker
                  value={form.startAtLocal}
                  onChange={(next) => setForm({ ...form, startAtLocal: next })}
                  invalid={Boolean(scheduleIssue)}
                  describedBy={scheduleIssue ? "task-schedule-error" : "task-schedule-hint"}
                  required
                />
                {scheduleIssue ? (
                  <div id="task-schedule-error" role="alert" className="ds-inline-alert">
                    <WarningCircle size={14} className="mt-0.5 shrink-0" weight="fill" />
                    <span>{scheduleIssue}</span>
                  </div>
                ) : (
                  <p id="task-schedule-hint" className="ds-field-hint">
                    {scheduledPreview ? `将于 ${scheduledPreview} 自动开始，到点前可在列表提前启动。` : "请选择未来时刻。"}
                  </p>
                )}
              </div>
            )}

            <div className="ds-divider-top">
              <TaskEnvironmentFields
                software={form.targetSoftware}
                version={form.targetVersion}
                onSoftware={(value) => setForm((prev) => ({ ...prev, targetSoftware: value }))}
                onVersion={(value) => setForm((prev) => ({ ...prev, targetVersion: value }))}
                projectDefault={projectDefault}
                disabled={submitting || Boolean(createdCanvasId)}
              />
            </div>

            <div className="ds-divider-top">
              <TaskDeviceEditor value={deviceDraft} onChange={setDeviceDraft} />
            </div>

            {effectiveFindingProtocol && (
              <div className="ds-divider-top">
                <FindingProtocolEditor
                  value={findingProtocol}
                  effective={effectiveFindingProtocol}
                  onChange={setFindingProtocol}
                  allowInherit
                />
              </div>
            )}

            <TaskContractEditor value={contractDraft} onChange={setContractDraft} disabled={submitting || Boolean(createdCanvasId)} />
          </div>
        </details>

        <div className="ds-surface-footer">
          <div className="min-w-0 flex-1">
            {blockingError ? (
              <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--badge-failed)]">
                <WarningCircle size={14} className="shrink-0" weight="fill" />
                {blockingError}
              </span>
            ) : form.schedule === "at" && scheduledPreview ? (
              <span className="ds-surface-meta">将于 {scheduledPreview} 自动开始</span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <SecondaryButton type="button" onClick={onCancel}>取消</SecondaryButton>
            {createdCanvasId ? (
              <PrimaryButton type="button" onClick={() => onDone(createdCanvasId)}>进入已创建任务</PrimaryButton>
            ) : (
              <PrimaryButton type="submit" busy={submitting} disabled={Boolean(blockingError)}>
                创建任务
              </PrimaryButton>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

export function TasksPage() {
  const confirm = useConfirmDialog();
  const { projectId } = useParams<{ projectId: string }>();
  const retryAction = useTaskRetry(projectId, confirm);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialSeedIds = useMemo(
    () => parseComposeSeedQuery(searchParams.get("compose")),
    [searchParams],
  );
  const initialChainMode = useMemo(
    () => isComposeChainMode(searchParams.get("mode")),
    [searchParams],
  );
  const initialAssetInputs = useMemo(
    () => parseInitialTaskSharedAssetInputs(searchParams, location.state),
    [searchParams, location.state],
  );
  const [project, setProject] = useState<Project | undefined>();
  const [filter, setFilter] = useState<TaskListFilter>("");
  const filterControl = useRef<HTMLDivElement>(null);
  const focusFilter = () => filterControl.current?.querySelector<HTMLButtonElement>('[role="combobox"]')?.focus();
  const clearFilter = () => {
    setFilter("");
    focusFilter();
  };
  const { message, kind, flash, clear } = useOperationFeedback(projectId);
  const [creating, setCreating] = useState(initialSeedIds.length > 0 || initialAssetInputs.length > 0);
  const [clock, setClock] = useState(() => Date.now());

  const listStatus: TaskListStatus = filter === "archived" || filter === "knowledge_history" ? filter : "active";
  const dateValue = searchParams.get("task_date");
  const range = useMemo(() => timeQuery(readDates(dateValue)), [dateValue]);
  const attentionUrl = useMemo(() => readTaskAttentionUrlState(searchParams), [searchParams]);
  const focusBypassed = shouldAutoBypassTaskFocus({ listStatus, filter, hasDateRange: Boolean(range) });
  const updateAttentionUrl = (patch: Parameters<typeof applyTaskAttentionUrlState>[1]) => setSearchParams((prev) => applyTaskAttentionUrlState(prev, patch), { replace: true });
  const toggleTaskBucket = (bucketId: TaskFoldBucketId) => {
    const next = new Set(attentionUrl.expandedBuckets);
    if (next.has(bucketId)) next.delete(bucketId); else next.add(bucketId);
    updateAttentionUrl({ task_expanded: next });
  };
  const listLabel = listStatus === "knowledge_history" ? "知识整理历史" : listStatus === "archived" ? "已归档" : "全部任务";
  const { canvases, setCanvases, error, accessDenied, lastSuccessAt, loading, hasData, reload } = useTaskCanvasList(projectId, listStatus, range);

  // Keep active and total lifecycle counters moving between the five-second API polls.
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let stop = false;
    setProject(undefined);
    api.projects().then((list) => { if (!stop) setProject(list.find((item) => item.id === projectId)); }).catch(() => {});
    return () => { stop = true; };
  }, [projectId]);

  const runningSummary = useMemo(() => summarizeRunningCanvases(canvases), [canvases]);

  const filtered = useMemo(() => {
    if (filter === "active") return canvases.filter(c => deriveCanvasLifecycle(c, clock).isActive);
    if (filter === "unfinished") return canvases.filter(c => {
      const state = deriveCanvasLifecycle(c, clock);
      return state.interrupted || state.status === "unfinished";
    });
    if (filter === "running") return filterActualRunningCanvases(canvases);
    if (filter === "findings") return canvases.filter((c) => c.finding_count > 0);
    return canvases;
  }, [canvases, filter, clock]);
  const attentionPartition = useMemo(() => partitionTasksByAttention(filtered, clock), [filtered, clock]);
  if (!projectId) return null;
  const activeCount = canvases.filter(c => deriveCanvasLifecycle(c, clock).isActive).length;
  const findingCount = canvases.reduce((total, canvas) => total + canvas.finding_count, 0);
  const visibleCount = canvases.length;

  const handleToggleExecution = async (canvas: CanvasSummary, executionPaused: boolean) => {
    try {
      const result = executionPaused
        ? await api.startTask(canvas.id)
        : await api.pauseTask(canvas.id);
      setCanvases((list) => list.map((item) => item.id === canvas.id ? {
        ...item,
        execution_state: result.execution_state,
        execution_active_count: result.active_count,
        pending_count: result.pending_count,
        ...(result.active_count === 0 && typeof item.has_running_job === "boolean"
          ? { has_running_job: false }
          : {}),
      } : item));
      if (result.execution_state === "pausing") {
        flash(`暂停中，尚有 ${result.active_count} 个 Job 安全收尾`, "warn");
      } else {
        flash(result.execution_state === "paused" ? "任务已暂停" : "任务已开始");
      }
    } catch (e) {
      flash(`任务控制失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleCancelLastJob = async (jobId: string) => {
    try {
      await api.cancelJob(jobId);
      flash("已提交取消请求");
    } catch (e) {
      flash(`取消失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleStartNow = async (canvasId: string) => {
    try {
      const r = await api.resumeTaskSession(canvasId);
      if (r.action === "start_now") flash(r.message ?? "已立即开始");
      else if (r.action === "already_running") flash(r.message ?? "任务已在执行");
      else flash("已提交启动请求");
    } catch (e) {
      flash(`立即开始失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleResume = async (canvasId: string) => {
    try {
      const r = await api.resumeTaskSession(canvasId);
      if (r.action === "already_running") flash(r.message ?? "任务已在执行");
      else if (r.action === "rerun_interrupted_jobs") {
        flash(r.message ?? `已重新入队 ${r.jobs?.length ?? 0} 个中断 Worker（同 Job ID、新 Attempt）`);
      }
      else if (r.action === "resume_job") flash("已恢复单个可恢复 Job");
      else if (r.action === "start_now") flash(r.message ?? "已立即开始");
      else flash("没有中断 Worker；已唤醒 Hub 继续决策");
    } catch (e) {
      flash(`继续执行失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleRetry = async (canvas: CanvasSummary, isCompose: boolean) => {
    try {
      if (!await retryAction.run(canvas.id, {
        title: `清空「${canvas.title}」的历史并重新执行？`,
        description: isCompose
          ? "将清空本画布的运行数据，并按冻结种子重新投影后执行。项目历史 Finding 库存不会删除；若种子已失效，系统会拒绝重试。"
          : "将删除本任务的全部运行历史和本轮 Finding，并按原意图从零重跑。此操作不可撤销。",
        confirmLabel: "清空并重试",
        tone: "danger",
      })) return;
      flash("已清空历史并重新开始执行");
    } catch (e) {
      flash(composeRetryErrorMessage(e), "error");
    }
  };

  const handleArchive = async (canvasId: string) => {
    if (!await confirm({
      title: "归档该任务？",
      description: "任务将停止调度并从默认列表隐藏，历史数据会保留。",
      confirmLabel: "归档任务",
      tone: "danger",
    })) return;
    try {
      const r = await api.archiveTask(canvasId);
      flash(r.cancelled_jobs > 0 ? `已归档（取消 ${r.cancelled_jobs} 个活动 Job）` : "已归档");
      setCanvases((list) =>
        filter === "archived"
          ? list
          : list.filter((c) => c.id !== canvasId),
      );
    } catch (e) {
      flash(`归档失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleUnarchive = async (canvasId: string) => {
    try {
      await api.unarchiveTask(canvasId);
      flash("已取消归档");
      setCanvases((list) =>
        filter === "archived"
          ? list.filter((c) => c.id !== canvasId)
          : list.map((c) => (c.id === canvasId ? { ...c, status: "active" as const, archived_at: null } : c)),
      );
    } catch (e) {
      flash(`取消归档失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleDelete = async (canvas: CanvasSummary) => {
    if (!await confirm({
      title: `永久删除任务「${canvas.title}」？`,
      description: "该任务及其全部 Job、Finding、画布与报告都会被永久删除，无法恢复。",
      confirmLabel: "永久删除",
      tone: "danger",
    })) return;
    try {
      await api.deleteTask(canvas.id);
      flash("任务已永久删除");
      setCanvases((list) => list.filter((c) => c.id !== canvas.id));
    } catch (e) {
      flash(`删除失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  return (
    <div className="page-scroll">
      <PageHeader
        title="任务工作台"
        actions={
          <>
            <div ref={filterControl} className="flex min-h-10 items-center">
              <FilterSelect
                value={filter}
                onChange={(value) => setFilter(value as TaskListFilter)}
                placeholder="全部任务"
                options={[
                  { value: "active", label: "正在推进" },
                  { value: "running", label: "实际运行中" },
                  { value: "unfinished", label: "未收尾" },
                  { value: "findings", label: "已有发现" },
                  { value: "knowledge_history", label: "知识整理历史" },
                  { value: "archived", label: "已归档" },
                ]}
              />
            </div>
            {filter !== "" && (
              <SecondaryButton type="button" onClick={clearFilter}>
                清除筛选
              </SecondaryButton>
            )}
            {project?.status === "active" && <PrimaryButton onClick={() => setCreating(true)}><Plus size={15} weight="bold" />下达任务</PrimaryButton>}
          </>
        }
      />

      {projectId && (
        <ProjectGoalBar
          projectId={projectId}
          projectActive={project?.status === "active"}
          onTaskDispatched={reload}
        />
      )}

      <ProjectDateFilter dateKey="task_date" />
      <TaskListStatsBar
        listStatus={listStatus}
        listLabel={listLabel}
        filter={filter}
        loading={loading}
        hasData={hasData}
        visibleCount={visibleCount}
        activeCount={activeCount}
        runningSummary={runningSummary}
        findingCount={findingCount}
        onSelectFilter={setFilter}
      />
      {error && (
        <div
          role="alert"
          className={`ds-task-list-alert ${hasData && !accessDenied ? "is-stale" : "is-error"}`}
        >
          <div className="ds-task-list-alert-copy">
            <strong>
              {accessDenied
                ? "无权查看当前项目的任务列表，已停止展示历史数据。"
                : hasData
                  ? "刷新失败，显示上次结果"
                  : "任务列表加载失败"}
            </strong>
            {hasData && !accessDenied && lastSuccessAt && (
              <span className="ds-task-list-alert-meta">
                上次成功时间：{formatTime(lastSuccessAt)}
              </span>
            )}
            <span className="ds-task-list-alert-detail">{error}</span>
          </div>
          <SecondaryButton type="button" onClick={() => { focusFilter(); reload(); }}>重试</SecondaryButton>
        </div>
      )}
          <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
          {creating && <NewTaskForm projectId={projectId} initialSeedIds={initialSeedIds} initialChainMode={initialChainMode} initialAssetInputs={initialAssetInputs} flash={flash} onCancel={() => { setCreating(false); setSearchParams(dateValue ? { task_date: dateValue } : {}, { replace: true }); }} onDone={(canvasId) => navigate(`/projects/${projectId}/tasks/${canvasId}`)} />}

          {loading ? (
            <div role="status" aria-label="正在加载任务列表"><PageSkeleton rows={3} /></div>
          ) : !hasData ? null : filtered.length === 0 ? (
            canvases.length === 0 && range ? (
              <EmptyState
                title="当前时间范围内没有匹配的任务"
                hint="选择「全部时间」可取消日期限制。"
              />
            ) : filter === "unfinished" ? (
              <EmptyState
                title="当前没有未收尾的任务"
                action={<SecondaryButton type="button" onClick={clearFilter}>查看全部任务</SecondaryButton>}
              />
            ) : filter === "running" ? (
              runningSummary.status === "unknown" ? (
                <EmptyState
                  title="当前无法确认实际运行中的画布"
                  hint="列表数据缺少实际执行状态，暂不能确认是否为 0；请刷新重试或查看全部任务。"
                  action={<SecondaryButton type="button" onClick={clearFilter}>查看全部任务</SecondaryButton>}
                />
              ) : (
                <EmptyState
                  title="当前没有实际运行中的画布"
                  hint="正在排队、等待人工回复或准备环境的画布不计入实际运行中。"
                  action={<SecondaryButton type="button" onClick={clearFilter}>查看全部任务</SecondaryButton>}
                />
              )
            ) : listStatus === "knowledge_history" ? (
              <EmptyState
                title="暂无知识整理历史"
                hint="切换筛选条件查看其它任务。"
                action={<SecondaryButton type="button" onClick={clearFilter}>查看全部任务</SecondaryButton>}
              />
            ) : listStatus === "archived" ? (
              <EmptyState
                title="暂无已归档任务"
                hint="切换筛选条件查看其它任务。"
                action={<SecondaryButton type="button" onClick={clearFilter}>查看全部任务</SecondaryButton>}
              />
            ) : canvases.length > 0 ? (
              <EmptyState
                title="没有匹配当前筛选的任务"
                hint="切换筛选条件查看其它任务。"
                action={<SecondaryButton type="button" onClick={clearFilter}>查看全部任务</SecondaryButton>}
              />
            ) : (
              <EmptyState
                title="下达第一项任务"
                hint="新建任务后将在这里展示进度与发现。"
                action={project?.status === "active" && <PrimaryButton onClick={() => setCreating(true)}>下达任务</PrimaryButton>}
              />
            )
          ) : (
            <>
              {filter === "running" && runningSummary.status === "unknown" && (
                <div role="status" className="ds-task-partial-unknown">
                  部分画布缺少实际执行状态（{runningSummary.unknownCount} 个未确认），当前仅展示已确认实际运行中的画布，总数暂未确认。
                </div>
              )}
              <TaskAttentionSection
                viewMode={attentionUrl.viewMode}
                bypassed={focusBypassed}
                partition={attentionPartition}
                expandedBuckets={attentionUrl.expandedBuckets}
                onViewModeChange={(next) => updateAttentionUrl({ task_view: next })}
                onToggleBucket={toggleTaskBucket}
                onExpandAll={() => updateAttentionUrl({ task_view: "all" })}
                renderGrid={(items, offset = 0) => (
                  <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
                    {items.map((canvas, index) => (
                      <TaskListCard
                        key={canvas.id}
                        projectId={projectId}
                        canvas={canvas}
                        index={offset + index}
                        clock={clock}
                        onToggleExecution={(item, paused) => void handleToggleExecution(item, paused)}
                        onCancelLastJob={(jobId) => void handleCancelLastJob(jobId)}
                        onStartNow={(id) => void handleStartNow(id)}
                        onResume={(id) => void handleResume(id)}
                        onRetry={(item, isCompose) => void handleRetry(item, isCompose)}
                        onArchive={(id) => void handleArchive(id)}
                        onUnarchive={(id) => void handleUnarchive(id)}
                        onDelete={(item) => void handleDelete(item)}
                      />
                    ))}
                  </div>
                )}
              />
            </>
          )}
    </div>
  );
}

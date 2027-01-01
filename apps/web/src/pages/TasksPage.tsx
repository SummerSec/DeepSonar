import { TaskContractEditor, TaskContractFeedbackView } from "../components/TaskContractEditor";
import { taskEnvironmentPayload } from "./task-environment-payload.js";
import { EMPTY_TASK_DEVICE, parseTaskDevice, TaskDeviceEditor } from "../components/TaskDeviceEditor";
import { TaskNetworkEditor } from "../components/TaskNetworkEditor";
import { SnapshotConfigurationNotice } from "../components/SnapshotConfigurationNotice";
import { parseTaskContractDraft, taskFeedbackItems, type TaskContractFeedback } from "../task-contract-editor";
import { ApiRequestError } from "../login-error";
import { CaretRight, Plus, WarningCircle, X } from "@phosphor-icons/react";
import { GitMerge, Target } from "kubai-icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { DEFAULT_MAX_CONCURRENT_TASKS, type SharedAssetInputErrorDetail } from "@deepsonar/shared-types";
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
import { startUiClock } from "../polling";
import { FeedbackNotice } from "../FeedbackNotice";
import { DatetimeLocalPicker } from "../DatetimeLocalPicker";
import { FindingProtocolEditor } from "../FindingProtocolEditor";
import { SearchableMultiSelect } from "../SearchableSelect";
import { deriveCanvasLifecycle } from "../task-lifecycle";
import { formatBeijingTime, nextBeijing8amLocalValue, parseDatetimeLocalToIso, scheduleTimeIssue } from "../task-schedule";
import { SEED_SEVERITY_OPTIONS, COMPOSE_SEED_DISPOSITIONS, COMPOSE_SEED_VERIFY_OPTIONS, defaultComposeTaskTemplate, filterComposeSeedCandidates, isComposeChainMode, MAX_COMPOSE_SEEDS, parseComposeSeedQuery } from "../composeTaskModel";
import { FINDING_VERIFY_LABELS, normalizeFindingVerifyKey } from "../finding-verification";
import { DISPOSITION_OPTIONS, FilterSelect, PageHeader, PageSkeleton, PrimaryButton, SecondaryButton, SeverityBadge, formatTime } from "../ui";
import { TaskEnvironmentFields } from "./TaskEnvironmentFields.js";
import { TaskListCard } from "./TaskListCard";
import { TaskListEmptyState } from "./TaskListEmptyState";
import { TaskListStatsBar } from "./TaskListStatsBar";
import { useTaskListActions } from "./useTaskListActions";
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
import { goalAutopilotApi } from "../components/goal-autopilot/goal-autopilot-api";
import { TaskCountStepper } from "../components/goal-autopilot/ProjectGoalBarPanels";

/** 立即开始，或指定墙钟时间（按浏览器本地时区选择，提交为 ISO UTC）。 */
type ScheduleMode = "immediate" | "at";
type CreateTaskKind = "goal" | "standard" | "compose";

function NewTaskForm({
  projectId,
  initialKind,
  initialSeedIds = [],
  initialChainMode = false,
  initialAssetInputs = [],
  onDone,
  onGoalStarted,
  onCancel,
  flash,
}: {
  projectId: string;
  initialKind?: CreateTaskKind;
  initialSeedIds?: string[];
  initialChainMode?: boolean;
  initialAssetInputs?: TaskSharedAssetInputDraft[];
  onDone: (canvasId: string) => void;
  onGoalStarted: () => void;
  onCancel: () => void;
  flash: ReturnType<typeof useOperationFeedback>["flash"];
}) {
  const projectDefault = useProjectDefault(projectId);
  const initialTemplate = defaultComposeTaskTemplate(initialSeedIds.length, initialChainMode);
  const resolvedInitialKind: CreateTaskKind = initialSeedIds.length
    ? "compose"
    : (initialKind ?? "standard");
  const [form, setForm] = useState<{ title: string; content: string; kind: CreateTaskKind; network: "project" | "allow" | "deny"; schedule: ScheduleMode; startAtLocal: string; targetSoftware: string; targetVersion: string }>({
    title: initialTemplate.title,
    content: initialTemplate.content,
    kind: resolvedInitialKind,
    network: "project",
    schedule: "immediate",
    startAtLocal: nextBeijing8amLocalValue(),
    targetSoftware: "",
    targetVersion: "",
  });
  const [goalText, setGoalText] = useState("");
  const [goalTaskCount, setGoalTaskCount] = useState<number>(DEFAULT_MAX_CONCURRENT_TASKS);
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
    api.findings({
      project_id: projectId,
      attention_scope: "all",
      disposition: [...COMPOSE_SEED_DISPOSITIONS].join(","),
    })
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
    return startUiClock(() => setClock(Date.now()), 15_000);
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
  const blockingError = form.kind === "goal" ? null : (scheduleIssue ?? parsedDevice.error ?? parsedContract.error ?? null);

  return (
    <div className="ds-composer-shell deepsonar-reveal">
      <form
        className="ds-surface"
        onSubmit={async (e) => {
          e.preventDefault();
          if (submitting || createdCanvasId) return;
          if (form.kind === "goal") {
            const trimmedGoal = goalText.trim();
            if (!trimmedGoal) return flash("请填写项目目标与达成标准", "error");
            setSubmitting(true);
            try {
              await goalAutopilotApi.saveGoal(projectId, {
                goal_text: trimmedGoal,
                ...(goalTaskCount !== DEFAULT_MAX_CONCURRENT_TASKS ? { max_concurrent_tasks: goalTaskCount } : {}),
              });
              flash("已开启项目目标驱动", "ok");
              onGoalStarted();
            } catch (error) {
              flash(`开启目标驱动失败：${error instanceof Error ? error.message : error}`, "error");
            } finally {
              setSubmitting(false);
            }
            return;
          }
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
                aria-checked={form.kind === "goal"}
                onClick={() => {
                  setForm({ ...form, kind: "goal" });
                  setSelectedSeedIds(new Set());
                }}
                className="ds-segmented-btn"
              >
                <Target size={14} trigger="auto" />
                目标驱动
              </button>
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

        {form.kind === "goal" ? (
          <div className="ds-surface-body">
            <label className="ds-field">
              <span className="ds-field-label">项目目标与达成标准 <span className="ds-field-required">*</span></span>
              <textarea
                id="task-goal-text"
                autoFocus
                value={goalText}
                onChange={(e) => setGoalText(e.target.value)}
                className="theme-input-surface ds-input ds-textarea"
                placeholder="输入项目目标、范围边界与达成标准，系统将持续评估并自动推进任务…"
                maxLength={4_000}
                rows={5}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TaskCountStepper
                value={goalTaskCount}
                disabled={submitting}
                onChange={setGoalTaskCount}
              />
            </div>
          </div>
        ) : (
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
                          <span className="ds-pill">{FINDING_VERIFY_LABELS[normalizeFindingVerifyKey(finding.verify_status)] ?? finding.verify_status ?? "待验证"}</span>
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
        )}

        {form.kind !== "goal" && (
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
        )}

        <div className="ds-surface-footer">
          <div className="min-w-0 flex-1">
            {blockingError ? (
              <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--badge-failed)]">
                <WarningCircle size={14} className="shrink-0" weight="fill" />
                {blockingError}
              </span>
            ) : form.kind !== "goal" && form.schedule === "at" && scheduledPreview ? (
              <span className="ds-surface-meta">将于 {scheduledPreview} 自动开始</span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <SecondaryButton type="button" onClick={onCancel}>取消</SecondaryButton>
            {createdCanvasId ? (
              <PrimaryButton type="button" onClick={() => onDone(createdCanvasId)}>进入已创建任务</PrimaryButton>
            ) : (
              <PrimaryButton type="submit" busy={submitting} disabled={form.kind === "goal" ? !goalText.trim() : Boolean(blockingError)}>
                {form.kind === "goal" ? "开启目标驱动" : "创建任务"}
              </PrimaryButton>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

export function TasksPage() {
  const { projectId } = useParams<{ projectId: string }>();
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
  const initialModeParam = searchParams.get("mode");
  const initialCreateKind: CreateTaskKind = initialSeedIds.length > 0
    ? "compose"
    : initialModeParam === "goal"
      ? "goal"
      : "standard";
  const [project, setProject] = useState<Project | undefined>();
  const attentionUrl = useMemo(() => readTaskAttentionUrlState(searchParams), [searchParams]);
  const updateAttentionUrl = (patch: Parameters<typeof applyTaskAttentionUrlState>[1]) => setSearchParams((prev) => applyTaskAttentionUrlState(prev, patch), { replace: true });
  const { filter } = attentionUrl;
  const setFilter = (next: TaskListFilter) => updateAttentionUrl({ task_filter: next });
  const filterControl = useRef<HTMLDivElement>(null);
  const focusFilter = () => filterControl.current?.querySelector<HTMLButtonElement>('[role="combobox"]')?.focus();
  const clearFilter = () => {
    setFilter("");
    focusFilter();
  };
  const { message, kind, flash, clear } = useOperationFeedback(projectId);
  const [createKind, setCreateKind] = useState<CreateTaskKind>(initialCreateKind);
  const [creating, setCreating] = useState(
    initialSeedIds.length > 0 || initialAssetInputs.length > 0 || initialModeParam === "goal",
  );
  const closeCreation = () => {
    setCreating(false);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const key of ["compose", "mode", "asset_version", "asset_sha256", "asset_id", "asset_ver", "asset_key"]) {
        next.delete(key);
      }
      return next;
    }, { replace: true });
  };
  const [goalRefreshKey, setGoalRefreshKey] = useState(0);
  const [clock, setClock] = useState(() => Date.now());

  const listStatus: TaskListStatus = filter === "archived" || filter === "knowledge_history" ? filter : "active";
  const dateValue = searchParams.get("task_date");
  const range = useMemo(() => timeQuery(readDates(dateValue)), [dateValue]);
  const focusBypassed = shouldAutoBypassTaskFocus({ listStatus, filter, hasDateRange: Boolean(range) });
  const toggleTaskBucket = (bucketId: TaskFoldBucketId) => {
    const next = new Set(attentionUrl.expandedBuckets);
    if (next.has(bucketId)) next.delete(bucketId); else next.add(bucketId);
    updateAttentionUrl({ task_expanded: next });
  };
  const listLabel = listStatus === "knowledge_history" ? "知识整理历史" : listStatus === "archived" ? "已归档" : "全部任务";
  const { canvases, setCanvases, error, accessDenied, lastSuccessAt, loading, hasData, reload } = useTaskCanvasList(projectId, listStatus, range);

  // Keep active and total lifecycle counters moving between the five-second API polls.
  useEffect(() => startUiClock(() => setClock(Date.now()), 1000), []);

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
    if (filter === "unfinished") return canvases.filter((c) => {
      const state = deriveCanvasLifecycle(c, clock);
      const diagnostic = c.unfinished_diagnostic;
      const excludedDiagnostic = diagnostic != null && (
        diagnostic.kind === "paused"
        || diagnostic.kind === "waiting_human"
        || diagnostic.kind === "answered_human_resuming"
        || diagnostic.kind === "platform_recovery_wait"
      );
      const hasBlockingDiagnostic = Boolean(
        diagnostic && !excludedDiagnostic && (diagnostic.kind !== "none" || Boolean(diagnostic.blocker)),
      );
      return (
        state.interrupted
        || state.status === "unfinished"
        || state.status === "failed"
        || hasBlockingDiagnostic
      );
    });
    if (filter === "running") return filterActualRunningCanvases(canvases);
    if (filter === "findings") return canvases.filter((c) => c.finding_count > 0);
    return canvases;
  }, [canvases, filter, clock]);
  const attentionPartition = useMemo(() => partitionTasksByAttention(filtered, clock), [filtered, clock]);
  const {
    handleToggleExecution,
    handleCancelLastJob,
    handleStartNow,
    handleResume,
    handleRetry,
    handleArchive,
    handleUnarchive,
    handleDelete,
  } = useTaskListActions({ projectId, filter, setCanvases, flash });
  if (!projectId) return null;
  const activeCount = canvases.filter(c => deriveCanvasLifecycle(c, clock).isActive).length;
  const findingCount = canvases.reduce((total, canvas) => total + canvas.finding_count, 0);
  const visibleCount = canvases.length;
  const isViewScopeFilter = filter === "" || filter === "unfinished" || filter === "knowledge_history" || filter === "archived";

  return (
    <div className="page-scroll">
      <PageHeader
        title="任务工作台"
        actions={
          <>
            <div ref={filterControl} className="flex min-h-10 items-center">
              <FilterSelect
                value={isViewScopeFilter ? filter : ""}
                onChange={(value) => setFilter(value as TaskListFilter)}
                placeholder="活跃任务"
                options={[
                  { value: "unfinished", label: "未收尾" },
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
            {project?.status === "active" && <PrimaryButton onClick={() => { setCreateKind("standard"); setCreating(true); }}><Plus size={15} weight="bold" />下达任务</PrimaryButton>}
          </>
        }
      />

      {projectId && (
        <ProjectGoalBar
          projectId={projectId}
          projectActive={project?.status === "active"}
          refreshKey={goalRefreshKey}
          onTaskDispatched={reload}
        />
      )}

      <div className="ds-tasks-toolbar">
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
        <ProjectDateFilter dateKey="task_date" compact />
      </div>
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
          {creating && (
            <NewTaskForm
              projectId={projectId}
              initialKind={createKind}
              initialSeedIds={initialSeedIds}
              initialChainMode={initialChainMode}
              initialAssetInputs={initialAssetInputs}
              flash={flash}
              onCancel={closeCreation}
              onGoalStarted={() => {
                closeCreation();
                setGoalRefreshKey((key) => key + 1);
              }}
              onDone={(canvasId) => navigate(`/projects/${projectId}/tasks/${canvasId}`)}
            />
          )}

          {loading ? (
            <div role="status" aria-label="正在加载任务列表"><PageSkeleton rows={3} /></div>
          ) : !hasData ? null : filtered.length === 0 ? (
            <TaskListEmptyState
              canvasesCount={canvases.length}
              hasRange={Boolean(range)}
              filter={filter}
              listStatus={listStatus}
              runningSummaryStatus={runningSummary.status}
              projectActive={project?.status === "active"}
              onClearFilter={clearFilter}
              onStartGoal={() => { setCreateKind("goal"); setCreating(true); }}
              onCreateStandardTask={() => { setCreateKind("standard"); setCreating(true); }}
            />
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

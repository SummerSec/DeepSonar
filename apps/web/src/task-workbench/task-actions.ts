import { effectKindLabel } from "../effect-labels";
import { projectRepairFeedback, type RepairFeedback } from "./repair-feedback";
import { conflictFindingIds, findingVerifyStatus, type OutcomeFact, type OutcomeFinding } from "./task-outcome";
import type { TaskAction, TaskActionKind, TaskActionPriority } from "./types";
import { isOpenDisposition, isOpenHighRiskFinding, type HumanRequestGuidance } from "@deepsonar/shared-types";

const NON_OPEN_RISK_VERIFY_STATUSES = new Set(["confirmed", "refuted", "false_positive"]);

const PRIORITY_RANK: Record<TaskActionPriority, number> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
};

const KIND_RANK: Record<TaskActionKind, number> = {
  platform_blocker: 4,
  human_decision: 0,
  unknown_effect: 1,
  model_repair: 2,
  transient_retry: 3,
};

const ACTIVE_JOB_STATUSES = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed", "timeout", "cancelled", "orphan"]);

export type ActionJobAttempt = {
  id: string;
  status?: string | null;
  finished_at?: string | null;
  cancel_requested?: boolean;
  error?: string | null;
};

export type ActionJobEffect = {
  id?: string;
  effect_row_id?: string;
  attempt_id?: string | null;
  attempt_status?: string | null;
  attempt_finished_at?: string | null;
  effect_id: string;
  effect_kind?: string | null;
  status?: string | null;
  usage_awaiting_verification?: boolean;
};

export type ActionJob = {
  id: string;
  type?: string | null;
  status?: string | null;
  error?: string | null;
  role_name?: string | null;
  project_id?: string | null;
  canvas_id?: string | null;
  canvas_title?: string | null;
  /** Only true when an effect ledger proves every effect is settled. Missing means unproven. */
  replay_safe?: boolean;
  execution_state?: {
    authority: "scheduler";
    status: string;
    allowed_actions: readonly string[];
    blocker: string | null;
    accepted_terminal?: string | null;
    accepted_history_ref?: string | null;
  } | null;
  attempts?: readonly ActionJobAttempt[];
  unknown_effects?: readonly ActionJobEffect[];
  blocking_effects?: readonly ActionJobEffect[];
  usage_awaiting_verification?: readonly ActionJobEffect[];
};

export type ActionIntervention = {
  id: string;
  reason: string;
  findingId?: string | null;
  jobId?: string | null;
  pending: boolean;
  guidance?: HumanRequestGuidance | null;
  guidanceStatus?: "loading" | "error" | "available" | "missing";
  detailStatus?: "loading" | "error" | "loaded";
  detailVersionMatches?: boolean;
  detailError?: string;
  subjectLabel?: string;
  subjectKind?: string | null;
};

export type TaskActionInput = {
  findings?: readonly OutcomeFinding[];
  facts?: readonly OutcomeFact[];
  jobs?: readonly ActionJob[];
  interventions?: readonly ActionIntervention[];
  reportStale?: boolean;
};

export function sortTaskActions(actions: readonly TaskAction[]): TaskAction[] {
  return [...actions].sort((left, right) => {
    const priority = PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority];
    if (priority !== 0) return priority;
    return KIND_RANK[left.kind] - KIND_RANK[right.kind] || left.id.localeCompare(right.id);
  });
}

export function dedupeTaskActions(actions: readonly TaskAction[]): TaskAction[] {
  const seen = new Set<string>();
  const rows: TaskAction[] = [];
  for (const action of actions) {
    const key = `${action.kind}:${action.evidence_refs.join(",") || action.id}`;
    if (seen.has(key) || seen.has(action.id)) continue;
    seen.add(key);
    seen.add(action.id);
    rows.push(action);
  }
  return rows;
}

export function projectUnknownEffectAction(input: {
  jobId: string;
  effectId: string;
  effectKind?: string | null;
}): TaskAction {
  return {
    id: `effect:${input.effectId}`,
    kind: "unknown_effect",
    title: "外部效果需要确认，不能无条件重放",
    reason: input.effectKind
      ? `运行留下了未决外部效果（${effectKindLabel(input.effectKind)}）`
      : "运行留下了未决外部效果",
    impact: "无条件重试可能重复产生外部副作用",
    evidence_refs: [`job:${input.jobId}`, `effect:${input.effectId}`],
    recommended_action: "confirm_unknown_effect",
    reversible: false,
    next_state: "needs_confirmation",
    priority: "critical",
  };
}

function findingRef(id: string): string {
  return `finding:${id}`;
}

function isUnknownEffect(effect: ActionJobEffect): boolean {
  return effect.status === "unknown" || effect.status === "effect_pending";
}

function isActiveInFlightEffect(
  effect: ActionJobEffect,
  jobStatus?: string | null,
  attempts?: readonly ActionJobAttempt[],
): boolean {
  if (effect.status !== "effect_pending") return false;
  if (!jobStatus || !ACTIVE_JOB_STATUSES.has(jobStatus.toLowerCase())) return false;
  // 与 Scheduler canvas/routes.ts 口径对齐：必须有明确的活跃未结束 Attempt 证据，缺失一律 fail closed。
  if (attempts) {
    if (!effect.attempt_id) return false;
    const attempt = attempts.find((row) => row.id === effect.attempt_id);
    if (!attempt) return false;
    return (attempt.status ?? "").toLowerCase() === "active" && !attempt.finished_at;
  }
  if (effect.attempt_status !== undefined || effect.attempt_finished_at !== undefined) {
    return (effect.attempt_status ?? "").toLowerCase() === "active" && !effect.attempt_finished_at;
  }
  return false;
}

function isBlockingUnknownEffect(
  effect: ActionJobEffect,
  jobStatus?: string | null,
  attempts?: readonly ActionJobAttempt[],
): boolean {
  if (!isUnknownEffect(effect) || effect.usage_awaiting_verification === true) return false;
  if (isActiveInFlightEffect(effect, jobStatus, attempts)) return false;
  return true;
}

export function jobUnknownEffects(
  effects: readonly ActionJobEffect[] | undefined,
  jobStatus?: string | null,
  attempts?: readonly ActionJobAttempt[],
): ActionJobEffect[] {
  return (effects ?? []).filter((effect) => isBlockingUnknownEffect(effect, jobStatus, attempts));
}

function effectRowId(effect: ActionJobEffect): string {
  return effect.id ?? effect.effect_row_id ?? effect.effect_id;
}

function blockingEffects(job: ActionJob): readonly ActionJobEffect[] {
  return job.blocking_effects ?? jobUnknownEffects(job.unknown_effects, job.status, job.attempts);
}

// 详情按执行序号倒序返回；历史失败不能覆盖新一轮正常准备。
function preparationIssue(job: ActionJob): string | null {
  const latest = job.attempts?.[0];
  if (job.error) return "准备运行环境时出错，请查看执行记录。";
  if (!latest) return null;
  if (latest.cancel_requested) return "本次执行已请求取消，请核对清理进度。";
  // 准备操作已写入，但执行列表还只返回上一轮的记录。
  const pending = job.unknown_effects?.find(effect => effect.status === "effect_pending"
    && (effect.effect_kind === "provision" || effect.effect_kind === "shared_asset_deliver"));
  if (latest.status !== "active" && pending?.attempt_id && !job.attempts?.some(attempt => attempt.id === pending.attempt_id)) return null;
  if (latest.error != null) return "准备运行环境时出错，请查看执行记录。";
  if (latest.status !== "active" || latest.finished_at) return "本次执行已停止，请核对运行状态。";
  return null;
}

/** Replay is allowed only when a ledger exists and proves no unknown/pending effects. */
export function isInterruptedJobReplaySafe(job: ActionJob): boolean {
  if (job.replay_safe !== true || job.blocking_effects?.length) return false;
  return !(job.unknown_effects ?? []).some(isUnknownEffect);
}

function interruptedJobLabel(job: ActionJob): string {
  return job.role_name || job.type || "运行";
}

function projectInterruptedJobAction(job: ActionJob, status: "timeout" | "orphan", unknown: readonly ActionJobEffect[]): TaskAction {
  if (!isInterruptedJobReplaySafe(job)) {
    return {
      id: `job:${job.id}:${status}`,
      kind: "unknown_effect",
      title: `「${interruptedJobLabel(job)}」需要确认后才能继续`,
      reason: unknown.length
        ? `${status === "timeout" ? "运行超时" : "运行失联"}，并留下了未决外部效果`
        : `${status === "timeout" ? "运行超时" : "运行失联"}，没有效果账本证明可以安全重放`,
      impact: "无条件重试可能重复产生外部副作用",
      evidence_refs: [`job:${job.id}`, ...unknown.map(effect => `effect:${effectRowId(effect)}`)],
      recommended_action: "needs_confirmation",
      reversible: false,
      next_state: "needs_confirmation",
      priority: "high",
    };
  }
  return {
    id: `job:${job.id}:${status}`,
    kind: "transient_retry",
    title: `「${interruptedJobLabel(job)}」需要恢复准入`,
    reason: status === "timeout" ? "运行超时，效果账本证明没有未决外部效果" : "运行失联，效果账本证明没有未决外部效果",
    impact: "不处理则该分支不会继续产出证据",
    evidence_refs: [`job:${job.id}`],
    recommended_action: "inspect_recovery",
    reversible: true,
    next_state: status,
    priority: "normal",
  };
}

export function projectTaskActions(input: TaskActionInput): TaskAction[] {
  const findings = input.findings ?? [];
  const facts = input.facts ?? [];
  const jobs = input.jobs ?? [];
  const terminalJobs = new Set(jobs.filter((job) => TERMINAL_JOB_STATUSES.has((job.status ?? "").toLowerCase())).map((job) => job.id));
  const interventions = (input.interventions ?? []).filter((item) => item.pending && !terminalJobs.has(item.jobId ?? ""));
  const humanRequestJobs = new Set(interventions.filter((item) => item.jobId).map((item) => item.jobId!));
  const humanRequestFindings = new Set(interventions.filter((item) => item.findingId).map((item) => item.findingId!));
  const actions: TaskAction[] = [];
  const conflicts = conflictFindingIds(facts);
  const findingTitle = new Map(findings.map((finding) => [finding.id, finding.title?.trim() || finding.id]));

  for (const findingId of conflicts) {
    actions.push({
      id: `finding:${findingId}:conflict`,
      kind: "human_decision",
      title: `需要判断「${findingTitle.get(findingId) ?? findingId}」的冲突证据`,
      reason: "两条验证路径分别给出支持与反驳",
      impact: "冲突未裁决前，报告无法把该结论写成已确认",
      evidence_refs: [findingRef(findingId)],
      recommended_action: "review_evidence",
      reversible: true,
      next_state: "needs_human",
      priority: "critical",
    });
  }

  for (const finding of findings) {
    if (findingVerifyStatus(finding) !== "needs_human") continue;
    // confirmed_vuln 既不在 CLOSED_DISPOSITIONS 也不在 OPEN_DISPOSITIONS，必须按开放处置白名单过滤。
    if (!isOpenDisposition(String(finding.disposition ?? "open"))) continue;
    if (humanRequestFindings.has(finding.id)) continue;
    actions.push({
      id: `finding:${finding.id}:needs_human`,
      kind: "human_decision",
      title: `需要确认「${finding.title?.trim() || finding.id}」`,
      reason: "技术验证已停在待人工，系统不能自行收口为已确认",
      impact: "不处理则该发现会一直挡住任务收敛",
      evidence_refs: [findingRef(finding.id)],
      recommended_action: "review_evidence",
      reversible: true,
      next_state: "needs_human",
      priority: "high",
    });
  }

  for (const fact of facts) {
    if (fact.verification_status !== "needs_human") continue;
    const findingId = fact.verification?.finding_id ?? fact.finding?.id;
    actions.push({
      id: `fact:${fact.id}:needs_human`,
      kind: "human_decision",
      title: "有一条事实需要人工判定真伪",
      reason: "该观察被标为待人工，不能当成已验证证据",
      impact: "相关发现会继续停在未确认",
      evidence_refs: [`fact:${fact.id}`, ...(findingId ? [findingRef(findingId)] : [])],
      recommended_action: "review_evidence",
      reversible: true,
      next_state: "needs_human",
      priority: "high",
    });
  }

  for (const item of interventions) {
    const platformRequest = ["credential", "authorization", "high_risk_action"].includes(item.subjectKind ?? "");
    actions.push({
      id: `human:${item.id}`,
      kind: platformRequest ? "platform_blocker" : "human_decision",
      title: "人工请求等待处理",
      reason: "请核对请求原文与关联证据",
      impact: item.guidance
        ? "不回复则当前运行会保持等待，无法继续"
        : item.guidanceStatus === "missing"
          ? "此请求没有完整操作指引；请查看完整原因或关联证据，不要推测缺失步骤"
          : "需要读取完整人工请求后，再核对所需操作与关联证据",
      evidence_refs: [
        ...(item.findingId ? [findingRef(item.findingId)] : []),
        ...(item.jobId ? [`job:${item.jobId}`] : []),
        `human:${item.id}`,
      ],
      recommended_action: item.jobId ? "reply_to_agent" : "review_evidence",
      reversible: true,
      next_state: "needs_human",
      priority: "high",
      human_request: {
        reason: item.reason,
        guidance: item.guidance ?? null,
        guidanceStatus: item.guidance ? "available" : item.guidanceStatus ?? (item.detailStatus === "loaded" ? "missing" : item.detailStatus === "error" ? "error" : "loading"),
        detailStatus: item.detailStatus ?? "loading",
        detailVersionMatches: item.detailVersionMatches === true,
        detailError: item.detailError,
        subjectLabel: item.subjectLabel ?? "人工请求",
        subjectKind: item.subjectKind,
      },
    });
  }

  for (const job of jobs) {
    const status = (job.status ?? "").toLowerCase();
    const current = job.execution_state?.authority === "scheduler" && job.execution_state.status === status
      ? job.execution_state : null;
    const blocking = blockingEffects(job);
    const reconcile = current?.allowed_actions.includes("reconcile_effects") || current?.blocker === "effects_require_reconciliation";
    // 准备期间内核仍会拒绝收口。执行异常和修复预算对账不属于正常在途。
    if (job.blocking_effects?.length === 0) {
      const usage = reconcile && Boolean(job.usage_awaiting_verification?.length);
      const issue = usage ? "模型用量待核实，请平台管理员核对账单。" : status === "provisioning" ? preparationIssue(job) : null;
      if (issue) {
        actions.push({ id: `job:${job.id}:current`, kind: "platform_blocker", title: usage ? "核对模型用量" : "核对运行准备状态",
          reason: issue, impact: usage ? "核实用量后才能确认剩余预算" : "准备完成前无法开始运行",
          evidence_refs: [`job:${job.id}`], recommended_action: "inspect_recovery", reversible: false, next_state: status, priority: "high" });
        continue;
      }
      if (status === "provisioning" && (current?.blocker === "execution_inactive" || current?.blocker === "effects_require_reconciliation")) continue;
    }
    if (current && (current.blocker || current.allowed_actions.includes("correct_proposal") || reconcile
      || current.allowed_actions.includes("request_recovery") || blocking.length > 0)) {
      const terminal = TERMINAL_JOB_STATUSES.has(status);
      const effectKind = blocking[0]?.effect_kind;
      const unknown = blocking.length > 0 || (job.blocking_effects === undefined && reconcile);
      const closedHuman = current.blocker === "human_request_closed"
        || (terminal && current.allowed_actions.some((action) => action === "wait_for_human" || action === "wait_for_platform"));
      const human = !terminal && !closedHuman && current.allowed_actions.includes("wait_for_human");
      const platformWait = !terminal && !closedHuman && current.allowed_actions.includes("wait_for_platform");
      const correct = !terminal && !closedHuman && current.allowed_actions.includes("correct_proposal") && Boolean(job.error);
      const humanRequestExists = humanRequestJobs.has(job.id);
      if (humanRequestExists && (human || platformWait) && !unknown && !correct) continue;
      if (terminal && current.blocker === "execution_inactive" && !unknown
        && !current.allowed_actions.includes("request_recovery")) continue;
      if (current.blocker || correct || unknown || current.allowed_actions.includes("request_recovery")) actions.push({
        id: `job:${job.id}:current`, kind: unknown ? "unknown_effect" : human ? "human_decision" : correct ? "model_repair" : "platform_blocker",
        title: unknown ? "运行存在未决效果，需先对账" : closedHuman ? "历史人工请求已关闭，仅供查看"
          : human ? humanRequestExists ? "已接受人工请求，等待处理" : "需要读取人工请求详情" : platformWait ? "已接受平台阻塞，等待配置或授权修复" : correct ? "当前执行可修正提案" : "按宿主当前恢复状态处理",
        reason: effectKind ? `${effectKindLabel(effectKind)}结果待核实，请核对执行账本。`
          : unknown ? "运行仍有未结清或结果未知的外部效果，需先核对执行账本"
          : closedHuman ? "运行已结束，历史请求不再等待回复；查看详情不会恢复原会话"
          : human ? "已受理人工请求；请查看已保存的原问题和完整操作指引"
          : correct ? "当前执行可提交修正。" : "请核对执行记录和恢复条件。",
        impact: unknown ? "未决效果必须先对账" : "历史回执不授予继续执行权限",
        evidence_refs: [`job:${job.id}`, ...blocking.map(effect => `effect:${effectRowId(effect)}`)],
        recommended_action: unknown ? "confirm_unknown_effect" : closedHuman ? "inspect_recovery" : human ? humanRequestExists ? "reply_to_agent" : "inspect_recovery" : correct ? "correct_proposal"
          : platformWait ? "inspect_recovery" : current.allowed_actions.includes("request_recovery") ? "request_recovery" : "inspect_recovery",
        reversible: !unknown, next_state: unknown ? "needs_confirmation" : status, priority: unknown ? "critical" : "high",
      });
      continue;
    }
    if (current) continue;
    if (status === "waiting_human" && !job.blocking_effects?.length) {
      if (humanRequestJobs.has(job.id)) continue;
      actions.push({ id: `job:${job.id}:waiting_human`, kind: "platform_blocker",
        title: "运行等待原因需由宿主确认", reason: "缺少当前恢复投影，不能仅凭 waiting_human 推断需要人的决策",
        impact: "读取当前状态，区分平台对账和已接受的人工请求", evidence_refs: [`job:${job.id}`],
        recommended_action: "inspect_recovery", reversible: true, next_state: status, priority: "high" });
      continue;
    }
    if (status === "timeout" || status === "orphan") {
      actions.push(projectInterruptedJobAction(job, status, blocking));
      continue;
    }
    const first = blocking[0];
    if (first) {
      actions.push(projectUnknownEffectAction({ jobId: job.id, effectId: effectRowId(first), effectKind: first.effect_kind }));
      continue;
    }
    if (status === "failed") {
      actions.push({
        id: `job:${job.id}:failed`,
        kind: "platform_blocker",
        title: `「${job.role_name || job.type || "运行"}」失败，需要检查恢复条件`,
        reason: job.error?.trim() || "运行已结束；缺少未决效果不等于会话仍可继续",
        impact: "该分支的证据不会更新，后续结论可能不完整",
        evidence_refs: [`job:${job.id}`],
        recommended_action: "inspect_recovery",
        reversible: true,
        next_state: status,
        priority: "high",
      });
    }
  }

  if (input.reportStale) {
    actions.push({
      id: "report:stale",
      kind: "human_decision",
      title: "报告已被新证据标为过时",
      reason: "已交付报告之后又出现了新的发现或事实",
      impact: "继续引用旧报告会和当前结论不一致",
      evidence_refs: ["report:current"],
      recommended_action: "review_report",
      reversible: true,
      next_state: "reporting",
      priority: "normal",
    });
  }

  return sortTaskActions(dedupeTaskActions(actions));
}

function taskHref(projectId: string | null | undefined, canvasId: string | null | undefined, query = ""): string | undefined {
  if (!projectId || !canvasId) return undefined;
  return `/projects/${projectId}/tasks/${canvasId}${query}`;
}

export function projectDashboardActions(input: {
  jobs: readonly ActionJob[];
  findings: readonly (OutcomeFinding & {
    project_id?: string | null;
    canvas_id?: string | null;
    severity?: string | null;
  })[];
}): TaskAction[] {
  const actions = projectTaskActions({
    jobs: input.jobs,
    findings: input.findings,
  });
  for (const finding of input.findings) {
    if (!isOpenHighRiskFinding(finding)) continue;
    const verifyStatus = findingVerifyStatus(finding);
    if (NON_OPEN_RISK_VERIFY_STATUSES.has(verifyStatus)) continue;
    actions.push({
      id: `finding:${finding.id}:risk`,
      kind: "human_decision",
      title: finding.title?.trim() || finding.id,
      reason: verifyStatus === "needs_human" ? "高风险发现已标为待人工" : "高风险发现尚未确认",
      impact: "不处理则风险台无法闭环，报告不能把该条写成已确认结论",
      evidence_refs: [findingRef(finding.id)],
      recommended_action: "review_evidence",
      reversible: true,
      next_state: "needs_human",
      priority: String(finding.severity ?? "").toLowerCase() === "critical" ? "critical" : "high",
      href: taskHref(finding.project_id, finding.canvas_id, `?finding=${finding.id}`)
        ?? (finding.project_id ? `/projects/${finding.project_id}/findings?finding=${encodeURIComponent(finding.id)}` : undefined),
    });
  }
  const jobsById = new Map(input.jobs.map((job) => [job.id, job]));
  return sortTaskActions(dedupeTaskActions(actions)).map((action) => {
    if (action.href) return action;
    const jobId = action.evidence_refs.find((ref) => ref.startsWith("job:"))?.slice(4);
    const job = jobId ? jobsById.get(jobId) : undefined;
    const findingId = action.evidence_refs.find((ref) => ref.startsWith("finding:"))?.slice(8);
    const finding = findingId ? input.findings.find((row) => row.id === findingId) : undefined;
    return {
      ...action,
      href: job
        ? taskHref(job.project_id, job.canvas_id, `?tab=jobs&job=${job.id}`)
        : finding
          ? taskHref(finding.project_id, finding.canvas_id, `?finding=${finding.id}`)
          : action.href,
    };
  });
}

export function projectFindingActions(input: {
  finding: OutcomeFinding & {
    severity?: string | null;
    has_waiting_human?: boolean;
    project_id?: string | null;
    canvas_id?: string | null;
    evidence_refs_json?: unknown[];
  };
  missing?: readonly string[];
  jobError?: string | null;
  jobStatus?: string | null;
}): TaskAction[] {
  const finding = input.finding;
  const href = taskHref(finding.project_id, finding.canvas_id, `?finding=${finding.id}`);
  const actions: TaskAction[] = [];
  const missing = input.missing ?? [];
  if (findingVerifyStatus(finding) === "needs_human" || finding.has_waiting_human || missing.includes("unresolved_conflict")) {
    actions.push({
      id: `finding:${finding.id}:needs_human`,
      kind: "human_decision",
      title: finding.title?.trim() || finding.id,
      reason: missing.includes("unresolved_conflict") ? "存在未解决的冲突证据" : "该发现需要人工判断",
      impact: "不决定则不能确认，报告无法引用这条结论",
      evidence_refs: [findingRef(finding.id)],
      recommended_action: "review_evidence",
      reversible: true,
      next_state: "needs_human",
      priority: finding.severity === "critical" ? "critical" : "high",
      href,
    });
  }
  if (input.jobError) {
    const repair = projectRepairFeedback({ status: input.jobStatus, error: input.jobError });
    actions.push({
      id: `finding:${finding.id}:repair`,
      kind: repair.category === "unknown_external_effect"
        ? "unknown_effect"
        : repair.category === "model_correctable"
          ? "model_repair"
          : repair.category === "transient_retryable"
            ? "transient_retry"
            : "human_decision",
      title: finding.title?.trim() || finding.id,
      reason: repair.observed ?? repair.source_error ?? "最近一次验证未能按预期结束",
      impact: repair.category === "unknown_external_effect"
        ? "未确认前不能当作普通失败，也不能无条件重放"
        : "该发现的验证结论还不能收口",
      evidence_refs: [findingRef(finding.id)],
      recommended_action: repair.category === "unknown_external_effect" ? "needs_confirmation" : "review_evidence",
      reversible: repair.category !== "unknown_external_effect",
      next_state: repair.category === "unknown_external_effect" ? "needs_confirmation" : "needs_human",
      priority: "high",
      href,
    });
  }
  return sortTaskActions(dedupeTaskActions(actions));
}

export function projectJobActions(input: {
  job: ActionJob;
  effects?: readonly ActionJobEffect[];
  blockingEffects?: readonly ActionJobEffect[];
  usageAwaitingVerification?: readonly ActionJobEffect[];
  attempts?: readonly ActionJobAttempt[];
  gatewayDiagnostic?: import("../GatewayStreamDiagnosticView").GatewayStreamFailureDiagnostic | null;
}): { actions: TaskAction[]; repair: RepairFeedback | null } {
  const status = (input.job.status ?? "").toLowerCase();
  const isActive = ACTIVE_JOB_STATUSES.has(status);
  const ledger = input.effects;
  const hasLedger = Array.isArray(ledger);
  const rawEffects = ledger ?? input.job.unknown_effects;
  const attempts = input.attempts ?? input.job.attempts;
  // replay_safe 必须基于未过滤的原始账本，绝不能把「活跃在途无需告警」混同为「已证明可安全重放」。
  const hasAnyUnsettledForReplay = (rawEffects ?? []).some(isUnknownEffect);
  const settled = (ledger ?? []).filter((effect) => effect.status === "settled");
  const job: ActionJob = {
    ...input.job,
    attempts,
    replay_safe: hasLedger ? !hasAnyUnsettledForReplay : input.job.replay_safe,
    unknown_effects: rawEffects,
    blocking_effects: input.blockingEffects ?? input.job.blocking_effects,
    usage_awaiting_verification: input.usageAwaitingVerification ?? input.job.usage_awaiting_verification,
  };
  const blockingUnknown = blockingEffects(job);
  const current = job.execution_state?.authority === "scheduler" && job.execution_state.status === status
    ? job.execution_state : null;
  const hasActiveIssue = Boolean(job.error) || blockingUnknown.length > 0 || Boolean(current?.blocker)
    || current?.allowed_actions.includes("reconcile_effects") === true;
  if (isActive && !hasActiveIssue && status !== "provisioning") {
    return { actions: [], repair: null };
  }
  const failed = ["failed", "timeout", "orphan"].includes(status) || Boolean(job.error) || blockingUnknown.length > 0;
  const repair = failed
    ? projectRepairFeedback({
      status: job.status,
      error: job.error,
      unknownEffects: job.blocking_effects ?? (blockingUnknown.length ? blockingUnknown : undefined),
      acceptedEffects: settled,
      hasEffectLedger: hasLedger,
      currentState: job.execution_state,
      gatewayDiagnostic: input.gatewayDiagnostic,
    })
    : null;
  return { actions: projectTaskActions({ jobs: [job] }), repair };
}

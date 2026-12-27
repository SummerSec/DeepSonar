import { useState } from "react";
import {
  api,
  type EffectReconciliationItem,
  type JobDetail,
  type JobEffectReconciliationSummary,
  type OperatorEffectSettlementOutcome,
} from "../api";
import { SearchableSelect } from "../SearchableSelect";

const ACTIVE_JOB_STATUSES = new Set(["pending", "claimed", "provisioning", "running"]);

const OUTCOME_OPTIONS: ReadonlyArray<{ value: OperatorEffectSettlementOutcome; label: string }> = [
  { value: "not_applied", label: "not_applied（已确认未产生外部副作用）" },
  { value: "applied_run_terminated", label: "applied_run_terminated（已确认运行已终止）" },
  { value: "delivered", label: "delivered（已确认投递送达）" },
];

export function missingEvidenceLabel(code: string): string {
  switch (code) {
    case "job_usage_ledger_settled":
      return "待上游核实用量账本";
    case "effect_settlement_receipt":
      return "待外部效果结算回执";
    case "exact_host_destroy_receipt":
      return "待宿主销毁回执";
    case "job_usage_ledger_row":
      return "待网关用量账本记录";
    case "sandbox_identity_evidence":
      return "待沙箱资源回执";
    case "canvas_delivery_receipt":
      return "待画布投递回执";
    default:
      return code;
  }
}

export function ownerRoleLabel(role: EffectReconciliationItem["owner_role"]): string {
  return role === "platform_administrator" ? "平台管理员" : "管理员";
}

export function effectKindLabel(kind: string): string {
  switch (kind) {
    case "agent_run":
      return "Agent 运行";
    case "agent_resume":
      return "Agent 续跑";
    case "gateway_model_request":
      return "模型网关请求";
    case "sandbox_provision":
      return "沙箱准备";
    case "canvas_delivery":
      return "画布投递";
    default:
      return kind;
  }
}

export function effectStatusLabel(status: string): string {
  switch (status) {
    case "unknown":
      return "结果未知";
    case "effect_pending":
      return "执行中";
    default:
      return status;
  }
}

/**
 * 优先采用后端权威分列投影；老响应缺字段时按 fail-closed 仅在显式标记
 * `usage_awaiting_verification === true` 时归入待核实用量，其余均归为阻塞外部效果；
 * 活跃 Job 下仍在活跃 Attempt 中执行的 `effect_pending` 属于正常在途执行，不得误报为阻塞异常。
 */
export function splitJobUnsettledEffects(detail: JobDetail): JobEffectReconciliationSummary {
  if (detail.effect_reconciliation) {
    return detail.effect_reconciliation;
  }
  const jobIsActive = ACTIVE_JOB_STATUSES.has(detail.job.status);
  const activeAttemptIds = new Set(
    detail.attempts.filter((attempt) => attempt.status === "active").map((attempt) => attempt.id),
  );
  const blocking_effects: EffectReconciliationItem[] = [];
  const usage_awaiting_verification: EffectReconciliationItem[] = [];
  for (const effect of detail.effects) {
    if (effect.status !== "unknown" && effect.status !== "effect_pending") continue;
    if (jobIsActive && effect.status === "effect_pending" && activeAttemptIds.has(effect.attempt_id)) continue;
    const awaiting = effect.usage_awaiting_verification === true;
    const item: EffectReconciliationItem = {
      effect_row_id: effect.id,
      effect_id: effect.effect_id,
      job_id: detail.job.id,
      job_type: detail.job.type,
      job_status: detail.job.status,
      attempt_id: effect.attempt_id,
      effect_kind: effect.effect_kind,
      status: effect.status,
      replay_policy: effect.replay_policy ?? "never",
      ledger_settlement_status: effect.ledger_settlement_status ?? null,
      missing_evidence: awaiting
        ? "job_usage_ledger_settled"
        : effect.status === "effect_pending"
          ? "effect_settlement_receipt"
          : effect.effect_kind === "agent_run" || effect.effect_kind === "agent_resume"
            ? "exact_host_destroy_receipt"
            : effect.effect_kind === "gateway_model_request"
              ? "job_usage_ledger_row"
              : `evidence_rule_for:${effect.effect_kind}`,
      owner_role: awaiting ? "platform_administrator" : "admin",
      diagnostics_path: `/jobs/${detail.job.id}/recovery-diagnostics`,
      settlement_path: awaiting ? null : `/jobs/${detail.job.id}/effects/${effect.id}/settlement`,
    };
    if (awaiting) usage_awaiting_verification.push(item);
    else blocking_effects.push(item);
  }
  return { blocking_effects, usage_awaiting_verification };
}

const ALLOWED_OUTCOMES = new Set<OperatorEffectSettlementOutcome>([
  "not_applied",
  "applied_run_terminated",
  "delivered",
]);

function OperatorSettlementRow({
  item,
  onSettled,
}: {
  item: EffectReconciliationItem;
  onSettled?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // 不可覆盖的管理员见证不得预选结论；必须由操作者按宿主证据主动选择。
  const [outcome, setOutcome] = useState<OperatorEffectSettlementOutcome | "">("");
  const [evidence, setEvidence] = useState("");
  const [operationId, setOperationId] = useState(() => `operator.${item.effect_row_id.slice(0, 8)}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const validOutcome = outcome !== "" && ALLOWED_OUTCOMES.has(outcome);

  const submit = async () => {
    if (!validOutcome) {
      setError("请先按核验依据主动选择结清结论（outcome），不得凭默认值提交。");
      return;
    }
    setBusy(true);
    setError(null);
    setDoneMsg(null);
    try {
      const res = await api.settleJobEffect(item.job_id, item.effect_row_id, {
        outcome,
        evidence: evidence.trim(),
        operation_id: operationId.trim(),
      });
      setDoneMsg(
        res.replayed
          ? `已重读原见证结果（${res.outcome}，operation_id=${res.operation_id}）`
          : `已记录管理员单条见证（${res.outcome}）；未重放效果、未改写用量、未重跑 Job。`,
      );
      setOpen(false);
      onSettled?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="rounded-full px-2.5 py-1 font-mono text-[10px] text-amber-200 ring-1 ring-amber-400/30 hover:bg-amber-400/10"
      >
        {open ? "收起人工核销" : "人工核销"}
      </button>
      {doneMsg && <p className="mt-1.5 text-[11px] text-emerald-300">{doneMsg}</p>}
      {open && (
        <div className="theme-surface mt-2 space-y-2 rounded-xl border border-amber-400/25 p-3 text-[12px] text-zinc-300">
          <p className="text-[11px] leading-5 text-amber-200/90">
            记录单条核销（提交后不可覆盖），不重放外部操作。
          </p>
          <SearchableSelect
            label="结清结论（outcome，必选）"
            ariaLabel="结清结论"
            placeholder="请按核验依据主动选择结清结论"
            searchable={false}
            value={outcome}
            onChange={(next) => setOutcome(next as OperatorEffectSettlementOutcome | "")}
            options={OUTCOME_OPTIONS}
            clearable
          />
          <div>
            <label className="block text-[11px] text-zinc-400">
              书面依据（evidence，8–512 字符，勿填凭据或原文）
              <input
                type="text"
                value={evidence}
                onChange={(e) => setEvidence(e.target.value)}
                placeholder="例如：已核对宿主容器销毁日志与回执，确认无残留外部副作用"
                className="theme-input-surface mt-1 w-full rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-zinc-200 ring-1"
              />
            </label>
          </div>
          <div>
            <label className="block text-[11px] text-zinc-400">
              幂等操作 ID（operation_id）
              <input
                type="text"
                value={operationId}
                onChange={(e) => setOperationId(e.target.value)}
                className="theme-input-surface mt-1 w-full rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-zinc-200 ring-1"
              />
            </label>
          </div>
          {error && <p className="font-mono text-[11px] text-red-300">{error}</p>}
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              disabled={busy || !validOutcome || evidence.trim().length < 8 || !operationId.trim()}
              onClick={() => void submit()}
              className="rounded-full bg-amber-500/20 px-3 py-1.5 font-mono text-[11px] text-amber-100 ring-1 ring-amber-400/40 hover:bg-amber-500/30 disabled:opacity-50"
            >
              {busy ? "提交中…" : "确认提交管理员见证"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setOpen(false)}
              className="rounded-full px-3 py-1.5 font-mono text-[11px] text-zinc-400 ring-1 ring-white/10 hover:text-zinc-200"
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function EffectReconciliationView({
  blockingEffects,
  blockingEffectsTruncated = false,
  usageAwaitingVerification,
  usageAwaitingVerificationTruncated = false,
  showJobMeta = false,
  canAdminSettle = false,
  onSettled,
}: {
  blockingEffects: readonly EffectReconciliationItem[];
  blockingEffectsTruncated?: boolean;
  usageAwaitingVerification: readonly EffectReconciliationItem[];
  usageAwaitingVerificationTruncated?: boolean;
  showJobMeta?: boolean;
  canAdminSettle?: boolean;
  onSettled?: () => void;
}) {
  if (blockingEffects.length === 0 && usageAwaitingVerification.length === 0) return null;
  return (
    <div className="space-y-3">
      {blockingEffects.length > 0 && (
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px] font-medium" style={{ color: "var(--badge-warn)" }}>
            <span>未决外部操作（{blockingEffectsTruncated ? `前 ${blockingEffects.length} 条` : blockingEffects.length}）</span>
            <span className="rpt-mini-badge is-warn">阻塞收口</span>
          </div>
          <ol className="space-y-2 text-[11px]" style={{ color: "var(--muted)" }}>
            {blockingEffects.map((item) => {
              const settleable = canAdminSettle && Boolean(item.settlement_path) && !ACTIVE_JOB_STATUSES.has(item.job_status);
              const metaTitle = `${item.effect_kind} · ${item.status} · replay=${item.replay_policy} · ${item.effect_id}`;
              return (
                <li key={item.effect_row_id} className="rpt-effect-row is-warn" title={metaTitle}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
                    <span className="font-medium" style={{ color: "var(--text)" }}>{effectKindLabel(item.effect_kind)}</span>
                    <span className="rpt-mini-badge is-warn">{effectStatusLabel(item.status)}</span>
                    {showJobMeta && (
                      <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                        {item.job_type} ({item.job_status}) · {item.job_id.slice(0, 8)}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11px]" style={{ color: "var(--muted)" }}>
                    {missingEvidenceLabel(item.missing_evidence)} · {ownerRoleLabel(item.owner_role)}
                  </div>
                  {settleable && <OperatorSettlementRow item={item} onSettled={onSettled} />}
                </li>
              );
            })}
          </ol>
          {blockingEffectsTruncated && (
            <p className="mt-1.5 text-[11px]" style={{ color: "var(--badge-warn)" }}>
              已按上限截断，请以单 Job 恢复诊断为准。
            </p>
          )}
        </div>
      )}

      {usageAwaitingVerification.length > 0 && (
        <details className="rpt-usage-details">
          <summary>
            <span>待核实用量（{usageAwaitingVerificationTruncated ? `前 ${usageAwaitingVerification.length} 条` : `${usageAwaitingVerification.length} 条`}）</span>
          </summary>
          <ol className="mt-2 space-y-2 text-[11px]" style={{ color: "var(--muted)" }}>
            {usageAwaitingVerification.map((item) => {
              const metaTitle = `${item.effect_kind} · effect=${item.status} · ledger=${item.ledger_settlement_status ?? "unknown"} · replay=${item.replay_policy} · ${item.effect_id}`;
              return (
                <li key={item.effect_row_id} className="rpt-effect-row" title={metaTitle}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
                    <span className="font-medium" style={{ color: "var(--text)" }}>{effectKindLabel(item.effect_kind)}</span>
                    <span className="rpt-mini-badge">{effectStatusLabel(item.status)}</span>
                    {showJobMeta && (
                      <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                        {item.job_type} ({item.job_status}) · {item.job_id.slice(0, 8)}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11px]" style={{ color: "var(--muted)" }}>
                    {missingEvidenceLabel(item.missing_evidence)} · {ownerRoleLabel(item.owner_role)}
                  </div>
                </li>
              );
            })}
          </ol>
          {usageAwaitingVerificationTruncated && (
            <p className="mt-1.5 text-[11px]" style={{ color: "var(--muted)" }}>
              已按上限截断。
            </p>
          )}
        </details>
      )}
    </div>
  );
}

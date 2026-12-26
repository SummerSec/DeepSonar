import { useState } from "react";
import { api, type FindingDetail } from "./api";
import { useOptionalAuth } from "./auth";
import type { ConfirmDialogOptions } from "./components/ConfirmDialog";
import { projectFindingVulnologyPanelState, type VulnologyStatus } from "./finding-vulnology";

const BADGE_CLASS: Record<VulnologyStatus, string> = {
  proved: "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30",
  deduction_only: "bg-indigo-500/15 text-indigo-200 ring-indigo-400/30",
  safe: "bg-sky-500/15 text-sky-300 ring-sky-400/30",
  rejected: "bg-amber-500/15 text-amber-200 ring-amber-400/30",
  not_applicable: "bg-slate-500/15 text-slate-300 ring-slate-400/30",
  skipped_no_request: "bg-zinc-500/15 text-zinc-300 ring-zinc-400/25",
  unavailable: "bg-red-500/15 text-red-300 ring-red-400/30",
  unknown: "bg-zinc-500/15 text-zinc-300 ring-zinc-400/25",
};

export function FindingVulnologyPanel({
  detail,
  onOverride,
  confirm,
  onNoteRecorded,
}: {
  detail: FindingDetail;
  onOverride?: (reason: string, subjectRevision: string) => Promise<boolean | void>;
  confirm?: (options: ConfirmDialogOptions) => Promise<boolean>;
  onNoteRecorded?: () => void;
}) {
  const auth = useOptionalAuth();
  const isAdmin = Boolean(
    auth?.me &&
      (!auth.me.auth_required ||
        auth.me.actor?.role === "admin" ||
        auth.me.actor?.scopes.includes("admin") === true),
  );
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideReason, setOverrideReason] = useState("");
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const panel = projectFindingVulnologyPanelState(detail);
  if (!panel) return null;

  if (panel.kind === "idle") {
    return (
      <section
        className="theme-surface mt-4 rounded-xl px-4 py-4 ring-1"
        aria-label="形式化验证结果"
        data-vulnology-status={panel.status}
      >
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[14px] font-medium text-zinc-200">形式化验证</h2>
          <span className="inline-flex items-center rounded-full bg-zinc-500/15 px-2.5 py-0.5 font-mono text-[11px] text-zinc-300 ring-1 ring-zinc-400/25">
            {panel.status_label}
          </span>
          <span className="rounded-full bg-white/[.035] px-2.5 py-0.5 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.07]">
            {panel.mode_label}
          </span>
        </div>
        <p className="mt-2 text-[13px] leading-5 text-zinc-300">{panel.summary}</p>
        {panel.reason && (
          <p className="mt-1.5 break-words text-[12px] leading-5 text-zinc-400">说明：{panel.reason}</p>
        )}
        <p className="mt-2 text-[11px] leading-4 text-zinc-500">{panel.boundary_note}</p>
      </section>
    );
  }

  const view = panel.view;

  const effectiveRevision = view.subject_revision ?? detail.verification_control?.subject_revision ?? null;
  const effectiveHandler =
    onOverride ??
    (isAdmin && confirm
      ? async (reason: string, subjectRevision: string) => {
          if (
            !(await confirm({
              title: "记录形式化验证管理员复核备注？",
              description:
                "本次仅写入内部不可变审计与详情复核备注，绝不解除自动形式化/完整性门禁，formal_verified 保持 false，不改写历史验证轮次或 verify_status，且不向导出报告披露内部标识或备注正文。",
              confirmLabel: "确认记录备注",
            }))
          ) {
            return false;
          }
          await api.overrideFindingVulnology(detail.finding.id, {
            reason,
            subject_revision: subjectRevision,
          });
          onNoteRecorded?.();
          return true;
        }
      : undefined);
  const canShowOverride =
    Boolean(effectiveHandler) && Boolean(effectiveRevision) && !view.override && (view.blocking || view.would_block);

  const submitOverride = async () => {
    const trimmed = overrideReason.trim();
    if (!trimmed || !effectiveHandler || !effectiveRevision) {
      setOverrideError("请填写具体的管理员复核备注。");
      return;
    }
    setOverrideBusy(true);
    setOverrideError(null);
    try {
      const committed = await effectiveHandler(trimmed, effectiveRevision);
      if (committed !== false) {
        setOverrideReason("");
        setOverrideOpen(false);
      }
    } catch (cause) {
      setOverrideError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setOverrideBusy(false);
    }
  };

  const hasDetails =
    view.axioms.length > 0 ||
    view.verified_sources.length > 0 ||
    view.failed_gates.length > 0 ||
    view.lifted_parents.length > 0 ||
    Boolean(view.reason) ||
    Boolean(view.correction_hint);

  return (
    <section
      className="theme-surface mt-4 rounded-xl px-4 py-4 ring-1"
      aria-label="形式化验证结果"
      data-vulnology-status={view.status}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[14px] font-medium text-zinc-200">形式化验证</h2>
        <span
          className={`inline-flex items-center rounded-full px-2.5 py-0.5 font-mono text-[11px] ring-1 ${BADGE_CLASS[view.status]}`}
        >
          {view.status_label}
        </span>
        <span className="rounded-full bg-white/[.035] px-2.5 py-0.5 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.07]">
          {view.mode_label}
        </span>
        <span className="rounded-full bg-white/[.035] px-2.5 py-0.5 text-[11px] text-zinc-300 ring-1 ring-white/[.07]">
          {view.grounding_label}
        </span>
        {view.blocking && (
          <span className="rounded-full bg-red-500/15 px-2 py-0.5 font-mono text-[10px] text-red-300 ring-1 ring-red-400/30">
            已阻断确认
          </span>
        )}
        {!view.blocking && view.would_block && (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] text-amber-200 ring-1 ring-amber-400/30">
            shadow 预拦
          </span>
        )}
        {view.override && (
          <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-200 ring-1 ring-sky-400/30">
            已记管理员复核备注
          </span>
        )}
        {view.rule && (
          <span className="font-mono text-[11px] text-zinc-400">规则 {view.rule}</span>
        )}
        {view.elapsed_ms !== null && (
          <span className="ml-auto font-mono text-[10px] tabular-nums text-zinc-500">
            Lean 4 · {view.elapsed_ms} ms
          </span>
        )}
      </div>

      <p className="mt-2 text-[13px] leading-5 text-zinc-300">{view.summary}</p>
      {view.failed_gates.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {view.failed_gates.map((gate) => (
            <code
              key={gate}
              className="rounded bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-200 ring-1 ring-amber-400/20"
            >
              {gate}
            </code>
          ))}
        </div>
      )}
      {view.correction_hint && (
        <p className="mt-2 break-words text-[12px] leading-5 text-zinc-400">
          {view.is_platform_fault ? "平台提示：" : "修正建议："}
          {view.correction_hint}
        </p>
      )}
      {view.override && (
        <div className="mt-2 rounded-lg bg-sky-500/10 px-3 py-2 text-[12px] text-sky-100 ring-1 ring-sky-400/25">
          <div>
            管理员复核备注：记录人 <span className="font-mono">{view.override.actor_id}</span> · 说明：{view.override.reason}
          </div>
          <div className="mt-0.5 text-[11px] text-sky-200/80">
            备注仅留存内部审计与详情视图，不绕过自动形式化/完整性门禁，formal_verified 仍保持 false，且导出报告不披露内部标识或备注正文。
          </div>
        </div>
      )}
      {canShowOverride && (
        <div className="mt-2.5">
          {!overrideOpen ? (
            <button
              type="button"
              onClick={() => {
                setOverrideError(null);
                setOverrideOpen(true);
              }}
              className="rounded-lg bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 ring-1 ring-amber-400/30 hover:bg-amber-500/20"
            >
              记录管理员复核备注
            </button>
          ) : (
            <div className="theme-surface rounded-lg p-3 ring-1 ring-amber-400/25">
              <label className="block text-[11px] font-medium text-zinc-300" htmlFor="vulnology-override-reason">
                管理员复核备注（必填，绑定当前修订版并写入不可变审计，不解除自动门禁、不伪造 formal_verified=true）
              </label>
              <textarea
                id="vulnology-override-reason"
                rows={2}
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                placeholder="说明人工复核依据（仅内部审计可见，不向导出报告披露）"
                className="theme-input-surface mt-1.5 w-full rounded-md px-2.5 py-1.5 text-[12px] text-zinc-100 ring-1 ring-white/10 focus:outline-none focus:ring-amber-400/50"
              />
              {overrideError && <p className="mt-1 text-[11px] text-red-300">{overrideError}</p>}
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  disabled={overrideBusy}
                  onClick={() => void submitOverride()}
                  className="rounded-md bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-100 ring-1 ring-amber-400/40 hover:bg-amber-500/30 disabled:opacity-50"
                >
                  {overrideBusy ? "提交中…" : "确认记录备注"}
                </button>
                <button
                  type="button"
                  disabled={overrideBusy}
                  onClick={() => {
                    setOverrideOpen(false);
                    setOverrideError(null);
                  }}
                  className="rounded-md px-2.5 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      <p className="mt-2 text-[11px] leading-4 text-zinc-500">{view.boundary_note}</p>

      {hasDetails && (
        <details className="theme-divider mt-3 border-t pt-2.5 text-[12px] text-zinc-400">
          <summary className="cursor-pointer select-none font-mono text-[11px] text-zinc-400 hover:text-zinc-200">
            展开内核证明摘要（公理 {view.axioms.length} · 锚定源码 {view.verified_sources.length}）
          </summary>
          <div className="mt-2.5 space-y-2">
            {view.reason && (
              <div>
                <div className="font-mono text-[10px] text-zinc-500">结论详情</div>
                <div className="mt-0.5 break-words text-zinc-300">{view.reason}</div>
              </div>
            )}
            {view.lifted_parents.length > 0 && (
              <div>
                <div className="font-mono text-[10px] text-zinc-500">父级 CWE 提升链</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {view.lifted_parents.map((parent) => (
                    <code key={parent} className="theme-input-surface rounded px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                      {parent}
                    </code>
                  ))}
                </div>
              </div>
            )}
            {view.axioms.length > 0 && (
              <div>
                <div className="font-mono text-[10px] text-zinc-500">内核公理足迹</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {view.axioms.map((axiom) => (
                    <code key={axiom} className="theme-input-surface rounded px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                      {axiom}
                    </code>
                  ))}
                </div>
              </div>
            )}
            {view.verified_sources.length > 0 && (
              <div>
                <div className="font-mono text-[10px] text-zinc-500">锚定源码区间</div>
                <ul className="mt-1 space-y-1">
                  {view.verified_sources.map((src) => (
                    <li key={`${src.path}:${src.start_byte}-${src.end_byte}:${src.sha256}`} className="font-mono text-[11px] text-zinc-300 break-all">
                      {src.path} [{src.start_byte}..{src.end_byte}] ({src.byte_count} B) · sha256 {src.sha256.slice(0, 16)}…
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </details>
      )}
    </section>
  );
}

import type { FindingDetail } from "./api";
import { projectFindingVulnology, type VulnologyStatus } from "./finding-vulnology";

const BADGE_CLASS: Record<VulnologyStatus, string> = {
  proved: "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30",
  deduction_only: "bg-indigo-500/15 text-indigo-200 ring-indigo-400/30",
  safe: "bg-sky-500/15 text-sky-300 ring-sky-400/30",
  rejected: "bg-amber-500/15 text-amber-200 ring-amber-400/30",
  skipped_no_request: "bg-zinc-500/15 text-zinc-300 ring-zinc-400/25",
  unavailable: "bg-red-500/15 text-red-300 ring-red-400/30",
  unknown: "bg-zinc-500/15 text-zinc-300 ring-zinc-400/25",
};

export function FindingVulnologyPanel({ detail }: { detail: FindingDetail }) {
  const view = projectFindingVulnology(detail);
  if (!view) return null;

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

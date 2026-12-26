import type { FactSummary } from "./api";
import { factUsageAttention, factUsageLabel } from "./fact-usage-model";
import { VERIFICATION_META } from "./semantics";
import { DataTable, StatusBadge, formatTime, tdCls, thCls } from "./ui";

export function FactEvidenceTable({ facts, onOpenFact, onOpenFinding, onOpenJob }: {
  facts: FactSummary[];
  onOpenFact: (id: string) => void;
  onOpenFinding: (id: string) => void;
  onOpenJob: (id: string) => void;
}) {
  const attentionCount = facts.filter((fact) => factUsageAttention(fact.usage) === "action").length;
  const inspectionCount = facts.filter((fact) => factUsageAttention(fact.usage) === "inspection").length;
  const statusSummary = [
    attentionCount > 0 ? `${attentionCount} 条需处理` : null,
    inspectionCount > 0 ? `${inspectionCount} 条待核查` : null,
  ].filter(Boolean).join(" · ");
  return (
    <>
      {statusSummary && (
        <p className="theme-muted mb-3 text-[12px] leading-6" role="status">
          {statusSummary}
        </p>
      )}
      <div className="hidden min-w-0 md:block">
        <DataTable>
          <table className="w-full min-w-[760px]">
            <thead>
              <tr>
                <th className={`${thCls} whitespace-nowrap`}>人工信任状态</th>
                <th className={`${thCls} whitespace-nowrap`}>用途 / 处理</th>
                <th className={thCls}>事实记录</th>
                <th className={`${thCls} whitespace-nowrap`}>关联发现</th>
                <th className={`${thCls} whitespace-nowrap`}>产出 Job</th>
                <th className={`${thCls} whitespace-nowrap`}>时间</th>
              </tr>
            </thead>
            <tbody>
              {facts.map((fact) => (
                <tr key={fact.id}>
                  <td className={`${tdCls} whitespace-nowrap`}>
                    <StatusBadge status={fact.verification_status} label={VERIFICATION_META[fact.verification_status]?.label} live={false} />
                  </td>
                  <td className={`${tdCls} whitespace-nowrap text-[12px]`}>
                    <div>{factUsageLabel(fact.usage)}</div>
                    <button className="mt-1 text-acc-400 underline underline-offset-4" onClick={() => onOpenFact(fact.id)}>
                      {factUsageAttention(fact.usage) === "action" ? "查看待处理原因" : "查看用途与证据"}
                    </button>
                  </td>
                  <td className={`${tdCls} max-w-[360px]`}>
                    <button className="break-words text-left font-medium text-acc-400" onClick={() => onOpenFact(fact.id)}>{fact.title}</button>
                    {fact.description && (
                      <details className="theme-muted mt-1 text-[12px]">
                        <summary className="cursor-pointer">过程内容</summary>
                        <p className="whitespace-pre-wrap break-words">{fact.description}</p>
                      </details>
                    )}
                  </td>
                  <td className={tdCls}>
                    {fact.finding ? (
                      <button className="max-w-[220px] text-left text-[12px] text-acc-400" onClick={() => onOpenFinding(fact.finding!.id)}>
                        <span className="block truncate">{fact.finding.title}</span>
                        <StatusBadge status={fact.finding.verify_status} />
                      </button>
                    ) : "—"}
                  </td>
                  <td className={`${tdCls} whitespace-nowrap`}>
                    {fact.job ? (
                      <button className="text-[12px] text-acc-400" onClick={() => onOpenJob(fact.job!.id)}>
                        {fact.job.type} · {fact.job.id.slice(0, 8)}
                      </button>
                    ) : "—"}
                  </td>
                  <td className={`${tdCls} whitespace-nowrap text-[11px]`}>{formatTime(fact.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </DataTable>
      </div>
      <div className="grid grid-cols-1 gap-3 md:hidden">
        {facts.map((fact) => (
          <article key={fact.id} className="surface-shell min-w-0">
            <div className="surface-core space-y-2.5 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <StatusBadge status={fact.verification_status} label={VERIFICATION_META[fact.verification_status]?.label} live={false} />
                <span className="font-mono text-[10px] text-zinc-600">{formatTime(fact.created_at)}</span>
              </div>
              <button className="block max-w-full break-words text-left text-[13px] font-medium leading-5 text-acc-400" onClick={() => onOpenFact(fact.id)}>
                {fact.title}
              </button>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                <span>{factUsageLabel(fact.usage)}</span>
                <button className="text-acc-400 underline underline-offset-4" onClick={() => onOpenFact(fact.id)}>
                  {factUsageAttention(fact.usage) === "action" ? "查看待处理原因" : "查看用途与证据"}
                </button>
              </div>
              {fact.description && (
                <details className="theme-muted text-[12px]">
                  <summary className="cursor-pointer">过程内容</summary>
                  <p className="mt-1 whitespace-pre-wrap break-words">{fact.description}</p>
                </details>
              )}
              {(fact.finding || fact.job) && (
                <div className="flex flex-wrap items-center gap-2 border-t border-white/[.05] pt-2 text-[11px]">
                  {fact.finding && (
                    <button className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-left text-acc-400" onClick={() => onOpenFinding(fact.finding!.id)}>
                      <span className="truncate">{fact.finding.title}</span>
                      <StatusBadge status={fact.finding.verify_status} />
                    </button>
                  )}
                  {fact.job && (
                    <button className="ml-auto shrink-0 font-mono text-[11px] text-acc-400" onClick={() => onOpenJob(fact.job!.id)}>
                      {fact.job.type} · {fact.job.id.slice(0, 8)}
                    </button>
                  )}
                </div>
              )}
            </div>
          </article>
        ))}
      </div>
    </>
  );
}

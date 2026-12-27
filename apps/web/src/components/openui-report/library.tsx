import {
  OpenUIAttackPathProps,
  OpenUICalloutProps,
  OpenUIEvidenceMatrixProps,
  OpenUIFindingTableProps,
  OpenUIMarkdownBlockProps,
  OpenUIMetricGridProps,
  OpenUIRemediationChecklistProps,
  OpenUIReportDocumentProps,
  OpenUISectionProps,
} from "@deepsonar/shared-types";
import { createLibrary, defineComponent, useTriggerAction } from "@openuidev/react-lang";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Code,
  Globe,
  Info,
  Search,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from "kubai-icons-react";
import { useMemo, useState } from "react";
import { z } from "zod/v4";
import { MarkdownView } from "../../MarkdownView";
import { SearchableSelect } from "../../SearchableSelect";
import { SEVERITY_COLOR } from "../../semantics";
import { CopyMorphButton } from "../interactions/CopyMorphButton";

const SEVERITY_LABEL: Record<string, string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "提示",
  clean: "无已确认漏洞",
  needs_review: "待人工确认",
};

const VERIFY_LABEL: Record<string, string> = {
  confirmed: "已确认",
  needs_human: "待人工确认",
  inconclusive: "未证实",
  refuted: "已排除",
  excluded: "未自动验证",
  pending: "待验证",
};

const TONE_BORDER: Record<string, string> = {
  danger: "border-[var(--badge-err,#f87171)]/40",
  warn: "border-[var(--badge-warn,#fbbf24)]/40",
  success: "border-[var(--badge-ok,#34d399)]/40",
  info: "border-[var(--accent)]/40",
  neutral: "border-[var(--line)]",
};

const TONE_TEXT: Record<string, string> = {
  danger: "var(--badge-err, #f87171)",
  warn: "var(--badge-warn, #fbbf24)",
  success: "var(--badge-ok, #34d399)",
  info: "var(--accent)",
  neutral: "var(--text)",
};

const VERDICT_META: Record<string, { label: string; color: string }> = {
  critical: { label: "严重风险", color: "var(--badge-err, #f87171)" },
  high: { label: "高危风险", color: "var(--badge-err, #f87171)" },
  medium: { label: "中危风险", color: "var(--badge-warn, #fbbf24)" },
  low: { label: "低危风险", color: "var(--accent)" },
  clean: { label: "无已确认漏洞", color: "var(--badge-ok, #34d399)" },
  needs_review: { label: "待人工复核", color: "var(--badge-warn, #fbbf24)" },
};

function severityColor(severity?: string | null): string {
  const key = (severity ?? "").toLowerCase();
  return SEVERITY_COLOR[key] ?? "var(--muted)";
}

function MetricGridView({ props }: { props: z.infer<typeof OpenUIMetricGridProps> }) {
  return (
    <div className="rpt-kpi-strip is-static" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
      {props.items.map((item, idx) => {
        const tone = item.tone ?? "neutral";
        return (
          <div
            key={`${item.label}-${idx}`}
            className={`rpt-kpi-card is-static border ${TONE_BORDER[tone] ?? TONE_BORDER.neutral}`}
          >
            <span className="rpt-kpi-label">{item.label}</span>
            <span
              className="rpt-kpi-value tabular-nums"
              style={{ color: TONE_TEXT[tone] ?? TONE_TEXT.neutral }}
            >
              {item.value}
            </span>
            {item.hint && (
              <span className="mt-0.5 text-[11px] leading-snug" style={{ color: "var(--muted)" }}>
                {item.hint}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function CalloutView({ props }: { props: z.infer<typeof OpenUICalloutProps> }) {
  const color = TONE_TEXT[props.tone] ?? "var(--accent)";
  const Icon =
    props.tone === "danger"
      ? ShieldAlert
      : props.tone === "warn"
        ? TriangleAlert
        : props.tone === "success"
          ? CircleCheck
          : Info;
  return (
    <div
      className="openui-report-card flex items-start gap-3 rounded-2xl border border-l-4 px-4 py-3"
      style={{ borderLeftColor: color }}
      role={props.tone === "danger" ? "alert" : "note"}
    >
      <span className="mt-0.5 shrink-0" style={{ color }}>
        <Icon size={16} trigger="none" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold" style={{ color: "var(--text)" }}>
          {props.title}
        </div>
        <p className="mt-0.5 break-words text-[13px] leading-relaxed" style={{ color: "var(--muted)" }}>
          {props.body}
        </p>
      </div>
    </div>
  );
}

function FindingTableView({ props }: { props: z.infer<typeof OpenUIFindingTableProps> }) {
  const triggerAction = useTriggerAction();
  const [severityFilter, setSeverityFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [keyword, setKeyword] = useState<string>("");

  const availableSeverities = useMemo(() => {
    const present = new Set(props.items.map((item) => item.severity.toLowerCase()));
    const ordered = ["critical", "high", "medium", "low", "info"].filter((key) => present.has(key));
    return ["all", ...ordered];
  }, [props.items]);

  const availableStatuses = useMemo(() => {
    const present = new Set(props.items.map((item) => item.verifyStatus.toLowerCase()));
    const ordered = ["confirmed", "needs_human", "inconclusive", "refuted", "excluded"].filter((key) => present.has(key));
    return ["all", ...ordered];
  }, [props.items]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return props.items.filter((item) => {
      if (severityFilter !== "all" && item.severity.toLowerCase() !== severityFilter) return false;
      if (statusFilter !== "all" && item.verifyStatus.toLowerCase() !== statusFilter) return false;
      if (!kw) return true;
      return [item.id, item.title, item.location ?? "", item.summary ?? ""].some((field) =>
        field.toLowerCase().includes(kw),
      );
    });
  }, [props.items, severityFilter, statusFilter, keyword]);

  const hasFilters = severityFilter !== "all" || statusFilter !== "all" || keyword.trim() !== "";
  const resetFilters = () => {
    setSeverityFilter("all");
    setStatusFilter("all");
    setKeyword("");
  };

  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        {props.title && (
          <div className="text-[14px] font-semibold" style={{ color: "var(--text)" }}>
            {props.title}
          </div>
        )}
        <span className="font-mono text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
          显示 {filtered.length} / {props.items.length} 项
        </span>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按严重度筛选">
          {availableSeverities.map((sev) => {
            const active = severityFilter === sev;
            return (
              <button
                key={sev}
                type="button"
                aria-pressed={active}
                onClick={() => setSeverityFilter(sev)}
                className={`rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  active
                    ? "border-[var(--accent)] bg-[var(--surface-selected)] text-[var(--text)]"
                    : "border-[var(--line)] text-[var(--muted)] hover:text-[var(--text)]"
                }`}
              >
                {sev === "all" ? "全部级别" : (SEVERITY_LABEL[sev] ?? sev)}
              </button>
            );
          })}
        </div>

        {availableStatuses.length > 2 && (
          <SearchableSelect
            ariaLabel="按验证状态筛选"
            value={statusFilter === "all" ? "" : statusFilter}
            onChange={(next) => setStatusFilter(next || "all")}
            options={availableStatuses
              .filter((status) => status !== "all")
              .map((status) => ({
                value: status,
                label: VERIFY_LABEL[status] ?? status,
              }))}
            placeholder="全部状态"
            searchable={false}
            clearable
            className="min-w-[118px]"
          />
        )}

        <label className="relative flex min-w-[180px] flex-1 items-center sm:max-w-[260px]">
          <span className="pointer-events-none absolute left-2.5 flex items-center" style={{ color: "var(--muted)" }}>
            <Search size={13} trigger="none" />
          </span>
          <input
            type="search"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索标题、ID 或位置"
            aria-label="搜索漏洞发现"
            className="theme-input-surface w-full rounded-full border py-1 pl-8 pr-3 text-[12px]"
            style={{ color: "var(--text)", borderColor: "var(--line)" }}
          />
        </label>

        {hasFilters && (
          <button type="button" onClick={resetFilters} className="ds-chip-btn">
            重置筛选
          </button>
        )}
      </div>

      <div className="openui-report-subcard min-w-0 overflow-x-auto rounded-2xl border">
        <table className="w-full min-w-[620px] border-collapse text-left text-[13px]">
          <thead>
            <tr style={{ background: "var(--surface-selected)", color: "var(--muted)" }}>
              <th className="px-3 py-2 text-[11px] font-medium">级别</th>
              <th className="px-3 py-2 text-[11px] font-medium">发现与影响</th>
              <th className="px-3 py-2 text-[11px] font-medium">状态</th>
              <th className="px-3 py-2 text-[11px] font-medium">位置</th>
              <th className="px-3 py-2 text-right text-[11px] font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((item) => {
              const sev = item.severity.toLowerCase();
              const statusKey = item.verifyStatus.toLowerCase();
              return (
                <tr
                  key={item.id}
                  className="border-t transition-colors hover:bg-[var(--surface-selected)]/60"
                  style={{ borderColor: "var(--line)" }}
                >
                  <td className="px-3 py-2.5 align-top">
                    <span
                      className="inline-flex rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold uppercase"
                      style={{ color: severityColor(sev), borderColor: "var(--line)" }}
                    >
                      {SEVERITY_LABEL[sev] ?? sev}
                    </span>
                    {item.cvss && (
                      <div className="mt-1 font-mono text-[10px] tabular-nums" style={{ color: "var(--muted)" }}>
                        CVSS {item.cvss}
                      </div>
                    )}
                  </td>
                  <td className="max-w-[340px] px-3 py-2.5 align-top">
                    <div className="break-words font-medium" style={{ color: "var(--text)" }}>
                      {item.title}
                    </div>
                    {item.summary && (
                      <div className="mt-0.5 break-words text-[12px]" style={{ color: "var(--muted)" }}>
                        {item.summary}
                      </div>
                    )}
                    <div className="mt-1 font-mono text-[10px]" style={{ color: "var(--muted)" }}>
                      {item.id}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 align-top text-[12px]" style={{ color: "var(--muted)" }}>
                    {VERIFY_LABEL[statusKey] ?? item.verifyStatus}
                  </td>
                  <td className="max-w-[200px] break-all px-3 py-2.5 align-top font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                    {item.location || "—"}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right align-top">
                    <button
                      type="button"
                      className="ds-chip-btn"
                      onClick={() =>
                        void triggerAction(`打开漏洞 ${item.id}`, undefined, {
                          type: "open_finding",
                          params: { findingId: item.id },
                        })
                      }
                    >
                      查看详情
                    </button>
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>
                  没有符合当前筛选条件的发现。
                  {hasFilters && (
                    <button type="button" onClick={resetFilters} className="ds-chip-btn ml-2">
                      重置筛选
                    </button>
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AttackPathView({ props }: { props: z.infer<typeof OpenUIAttackPathProps> }) {
  const triggerAction = useTriggerAction();
  const [expandedSteps, setExpandedSteps] = useState<Record<number, boolean>>({});
  const toggleStep = (idx: number) =>
    setExpandedSteps((prev) => ({ ...prev, [idx]: !prev[idx] }));

  return (
    <div className="openui-report-subcard min-w-0 rounded-2xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {props.severity && (
            <span
              className="rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase"
              style={{ color: severityColor(props.severity), borderColor: "var(--line)" }}
            >
              {SEVERITY_LABEL[props.severity.toLowerCase()] ?? props.severity}
            </span>
          )}
          <span className="break-words text-[14px] font-semibold" style={{ color: "var(--text)" }}>
            {props.title}
          </span>
        </div>
        {props.findingId && (
          <button
            type="button"
            className="ds-chip-btn"
            onClick={() =>
              void triggerAction(`打开漏洞 ${props.findingId}`, undefined, {
                type: "open_finding",
                params: { findingId: props.findingId },
              })
            }
          >
            打开漏洞
          </button>
        )}
      </div>

      <ol className="mt-3 space-y-3 border-l-2 pl-4" style={{ borderColor: "var(--line)" }}>
        {props.steps.map((step, idx) => {
          const isFactRef = Boolean(step.evidenceRef && step.evidenceRef.toLowerCase().startsWith("fact"));
          const snippetOpen = Boolean(expandedSteps[idx]);
          return (
            <li key={`${step.phase}-${idx}`} className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{ background: "var(--surface-selected)", color: "var(--accent)" }}
                >
                  {step.phase}
                </span>
                <span className="break-words text-[13px] font-medium" style={{ color: "var(--text)" }}>
                  {step.title}
                </span>
                {step.evidenceRef && (
                  <button
                    type="button"
                    className="rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors hover:border-[var(--accent)]"
                    style={{ borderColor: "var(--line)", color: "var(--muted)" }}
                    onClick={() =>
                      void triggerAction(
                        `查看证据 ${step.evidenceRef}`,
                        undefined,
                        isFactRef
                          ? { type: "open_fact", params: { factId: step.evidenceRef } }
                          : { type: "open_finding", params: { findingId: step.evidenceRef } },
                      )
                    }
                  >
                    <Globe size={10} trigger="none" className="mr-1 inline" />
                    {step.evidenceRef}
                  </button>
                )}
              </div>
              <p className="mt-1 break-words text-[12px] leading-relaxed" style={{ color: "var(--muted)" }}>
                {step.detail}
              </p>
              {step.codeSnippet && (
                <div className="mt-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="ds-chip-btn"
                      aria-expanded={snippetOpen}
                      onClick={() => toggleStep(idx)}
                    >
                      <Code size={12} trigger="none" />
                      {snippetOpen ? "收起代码片段" : "展开代码片段"}
                    </button>
                    <CopyMorphButton text={step.codeSnippet} label="复制片段" ariaLabel="复制代码片段" />
                  </div>
                  {snippetOpen && (
                    <pre
                      className="theme-input-surface mt-2 overflow-x-auto rounded-xl border px-3 py-2 font-mono text-[12px] leading-relaxed"
                      style={{ borderColor: "var(--line)", color: "var(--text)" }}
                    >
                      {step.codeSnippet}
                    </pre>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function EvidenceMatrixView({ props }: { props: z.infer<typeof OpenUIEvidenceMatrixProps> }) {
  return (
    <div className="min-w-0">
      {props.title && (
        <div className="mb-2 text-[14px] font-semibold" style={{ color: "var(--text)" }}>
          {props.title}
        </div>
      )}
      <div className="openui-report-subcard min-w-0 overflow-x-auto rounded-2xl border">
        <table className="w-full min-w-[460px] border-collapse text-left text-[13px]">
          <thead>
            <tr style={{ background: "var(--surface-selected)", color: "var(--muted)" }}>
              {props.columns.map((col, idx) => (
                <th key={`${col}-${idx}`} className="whitespace-nowrap px-3 py-2 text-[11px] font-medium">
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="border-t" style={{ borderColor: "var(--line)" }}>
                {row.map((cell, cellIdx) => (
                  <td
                    key={cellIdx}
                    className="break-words px-3 py-2 font-mono text-[12px] tabular-nums"
                    style={{ color: cellIdx === 0 ? "var(--text)" : "var(--muted)" }}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {props.caption && (
        <p className="mt-1.5 text-[12px]" style={{ color: "var(--muted)" }}>
          {props.caption}
        </p>
      )}
    </div>
  );
}

function RemediationChecklistView({ props }: { props: z.infer<typeof OpenUIRemediationChecklistProps> }) {
  const triggerAction = useTriggerAction();
  const [checked, setChecked] = useState<Record<number, boolean>>({});
  const doneCount = useMemo(
    () => props.items.filter((_, idx) => checked[idx]).length,
    [props.items, checked],
  );
  const progressPct = props.items.length > 0 ? Math.round((doneCount / props.items.length) * 100) : 0;

  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck size={15} trigger="none" />
          <span className="text-[14px] font-semibold" style={{ color: "var(--text)" }}>
            {props.title || "修复建议清单"}
          </span>
        </div>
        <span className="font-mono text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
          已复核 {doneCount} / {props.items.length} 项
        </span>
      </div>
      <div className="mb-3 h-1.5 w-full overflow-hidden rounded-full" style={{ background: "var(--line)" }}>
        <div
          className="h-full rounded-full transition-[width] duration-150 motion-reduce:transition-none"
          style={{ width: `${progressPct}%`, background: "var(--accent)" }}
        />
      </div>
      <ul className="space-y-2.5">
        {props.items.map((item, idx) => {
          const isDone = Boolean(checked[idx]);
          const badgeColor =
            item.priority === "p0"
              ? "var(--badge-err, #f87171)"
              : item.priority === "p1"
                ? "var(--badge-warn, #fbbf24)"
                : "var(--accent)";
          return (
            <li
              key={`${item.title}-${idx}`}
              className={`openui-report-subcard flex items-start gap-3 rounded-2xl border px-3.5 py-3 transition-opacity ${
                isDone ? "opacity-70" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={isDone}
                aria-label={`标记已复核：${item.title}`}
                onChange={() => setChecked((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase"
                    style={{ color: badgeColor, borderColor: "var(--line)" }}
                  >
                    {item.priority.toUpperCase()}
                  </span>
                  <span
                    className={`break-words text-[13px] font-medium ${isDone ? "line-through" : ""}`}
                    style={{ color: "var(--text)" }}
                  >
                    {item.title}
                  </span>
                  {item.effort && (
                    <span className="text-[11px]" style={{ color: "var(--muted)" }}>
                      工作量：{item.effort}
                    </span>
                  )}
                  {item.findingId && (
                    <button
                      type="button"
                      className="ds-chip-btn ml-auto"
                      onClick={() =>
                        void triggerAction(`打开漏洞 ${item.findingId}`, undefined, {
                          type: "open_finding",
                          params: { findingId: item.findingId },
                        })
                      }
                    >
                      查看漏洞
                    </button>
                  )}
                </div>
                <div className="mt-1 break-all font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                  {item.target}
                </div>
                <p className="mt-1 break-words text-[12px] leading-relaxed" style={{ color: "var(--text)" }}>
                  {item.action}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MarkdownBlockView({ props }: { props: z.infer<typeof OpenUIMarkdownBlockProps> }) {
  return <MarkdownView markdown={props.content} controls={false} scrollable={false} />;
}

const MetricGridComponent = defineComponent({
  name: "MetricGrid",
  description: "展示关键统计指标卡片",
  props: OpenUIMetricGridProps,
  component: ({ props }) => <MetricGridView props={props} />,
});

const CalloutComponent = defineComponent({
  name: "Callout",
  description: "展示风险提示或结论边界提示条",
  props: OpenUICalloutProps,
  component: ({ props }) => <CalloutView props={props} />,
});

const FindingTableComponent = defineComponent({
  name: "FindingTable",
  description: "展示可筛选与搜索的漏洞清单表格",
  props: OpenUIFindingTableProps,
  component: ({ props }) => <FindingTableView props={props} />,
});

const AttackPathComponent = defineComponent({
  name: "AttackPath",
  description: "按阶段时间线展示攻击路径",
  props: OpenUIAttackPathProps,
  component: ({ props }) => <AttackPathView props={props} />,
});

const EvidenceMatrixComponent = defineComponent({
  name: "EvidenceMatrix",
  description: "展示证据与数值口径对照表",
  props: OpenUIEvidenceMatrixProps,
  component: ({ props }) => <EvidenceMatrixView props={props} />,
});

const RemediationChecklistComponent = defineComponent({
  name: "RemediationChecklist",
  description: "展示可本地勾选复核的修复清单",
  props: OpenUIRemediationChecklistProps,
  component: ({ props }) => <RemediationChecklistView props={props} />,
});

const MarkdownBlockComponent = defineComponent({
  name: "MarkdownBlock",
  description: "展示补充叙述 Markdown 文本",
  props: OpenUIMarkdownBlockProps,
  component: ({ props }) => <MarkdownBlockView props={props} />,
});

const SectionComponent = defineComponent({
  name: "Section",
  description: "可折叠报告章节容器",
  props: OpenUISectionProps,
  component: ({ props, renderNode }) => {
    const [open, setOpen] = useState(props.defaultOpen ?? true);
    return (
      <section className="openui-report-card min-w-0 overflow-hidden rounded-[22px] border">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-[var(--surface-selected)]/50"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0" style={{ color: "var(--muted)" }}>
              {open ? <ChevronDown size={15} trigger="none" /> : <ChevronRight size={15} trigger="none" />}
            </span>
            <span className="break-words text-[15px] font-semibold" style={{ color: "var(--text)" }}>
              {props.title}
            </span>
            {props.badge && (
              <span
                className="rounded-full border px-2 py-0.5 font-mono text-[11px] tabular-nums"
                style={{ borderColor: "var(--line)", color: "var(--muted)" }}
              >
                {props.badge}
              </span>
            )}
          </span>
        </button>
        {open && (
          <div className="flex min-w-0 flex-col gap-4 border-t px-5 py-4" style={{ borderColor: "var(--line)" }}>
            {props.children.map((child, idx) => (
              <div key={idx} className="min-w-0">
                {renderNode(child)}
              </div>
            ))}
          </div>
        )}
      </section>
    );
  },
});

const ReportDocumentComponent = defineComponent({
  name: "ReportDocument",
  description: "DeepSonar 交互报告根节点",
  props: OpenUIReportDocumentProps,
  component: ({ props, renderNode }) => {
    const meta = VERDICT_META[props.verdict] ?? VERDICT_META.needs_review;
    return (
      <article className="flex min-w-0 flex-col gap-4">
        <header className="openui-report-hero min-w-0 rounded-[22px] border px-5 py-4 sm:px-6 sm:py-5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-semibold"
              style={{ color: meta.color, borderColor: "var(--line)" }}
            >
              {props.verdictLabel || meta.label}
            </span>
            <h3 className="break-words text-[18px] font-semibold leading-snug" style={{ color: "var(--text)" }}>
              {props.title}
            </h3>
          </div>
          {props.subtitle && (
            <div className="mt-1 break-words font-mono text-[12px]" style={{ color: "var(--muted)" }}>
              {props.subtitle}
            </div>
          )}
          <p className="mt-2.5 break-words text-[14px] leading-relaxed" style={{ color: "var(--text)" }}>
            {props.executiveSummary}
          </p>
        </header>
        {props.sections.map((section, idx) => (
          <div key={idx} className="min-w-0">
            {renderNode(section)}
          </div>
        ))}
      </article>
    );
  },
});

export const openuiReportWebLibrary = createLibrary({
  root: "ReportDocument",
  components: [
    ReportDocumentComponent,
    SectionComponent,
    MetricGridComponent,
    CalloutComponent,
    FindingTableComponent,
    AttackPathComponent,
    EvidenceMatrixComponent,
    RemediationChecklistComponent,
    MarkdownBlockComponent,
  ],
});

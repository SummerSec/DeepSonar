import { X } from "@phosphor-icons/react";
import {
  Activity,
  ActivityAlert,
  ArrowRight,
  ArrowUpRight,
  CircleCheck,
  Folder,
  RotateCw,
  ShieldAlert,
  TriangleAlert,
  UserAlert,
  Wrench,
  type KubaiIconComponent,
} from "kubai-icons-react";
import { useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type {
  DashboardActivityItem,
  DashboardOps,
  FindingSummary,
  JobSummary,
} from "../../api";
import {
  activityHref,
  activityKindLabel,
  formatDurationMs,
  type DashboardSignalTab,
  type DashboardWindowSummary,
} from "../../dashboard-overview";
import {
  FINDING_SEVERITY_LABELS,
  FINDING_VERIFY_LABELS,
  normalizeFindingSeverityKey,
  normalizeFindingVerifyKey,
} from "../../finding-verification";
import type { TaskAction } from "../../task-workbench/types";
import { EmptyState, STATUS_LABEL, relativeTime } from "../../ui";
import { toInspectedFinding, type DashboardInspectedItem, type InspectedFinding } from "./DashboardSignalDrawer";

export interface DashboardSliceFilter {
  group: "severity" | "findings" | "jobs" | "role";
  key: string;
  label: string;
}

export interface UnifiedProjectRow {
  id: string;
  name: string;
  activeJobs: number;
  failedJobs: number;
  taskCount: number | null;
  findingCount: number;
  lastAt: string;
}

const DEFAULT_FOCUS_VISIBLE = 6;
const FAILURE_STATUSES = new Set(["failed", "timeout", "orphan"]);
const ACTIVE_STATUSES = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

const SEVERITY_TONE: Record<string, "down" | "high" | "warn" | "neutral"> = {
  critical: "down",
  high: "high",
  medium: "warn",
  low: "neutral",
  info: "neutral",
  unset: "neutral",
};

const VERIFY_TONE: Record<string, "live" | "accent" | "warn" | "down" | "neutral"> = {
  confirmed: "live",
  verifying: "accent",
  pending: "neutral",
  needs_human: "warn",
  inconclusive: "warn",
  refuted: "down",
  false_positive: "neutral",
};

const ACTION_KIND_META: Record<
  TaskAction["kind"],
  { label: string; cta: string; tone: "warn" | "down" | "accent"; icon: KubaiIconComponent }
> = {
  human_decision: { label: "待人工", cta: "去答复", tone: "warn", icon: UserAlert },
  unknown_effect: { label: "未决效果", cta: "确认效果", tone: "down", icon: TriangleAlert },
  platform_blocker: { label: "异常阻塞", cta: "看异常", tone: "down", icon: ActivityAlert },
  transient_retry: { label: "待恢复", cta: "去恢复", tone: "accent", icon: RotateCw },
  model_repair: { label: "待修正", cta: "去查看", tone: "accent", icon: Wrench },
};

function jobTone(status: string): "down" | "warn" | "accent" | "live" | "neutral" {
  if (FAILURE_STATUSES.has(status)) return "down";
  if (status === "waiting_human") return "warn";
  if (ACTIVE_STATUSES.has(status)) return "accent";
  if (status === "succeeded" || status === "completed") return "live";
  return "neutral";
}

function jobDurationMs(job: JobSummary): number | null {
  if (!job.started_at) return null;
  const start = Date.parse(job.started_at);
  const end = job.finished_at ? Date.parse(job.finished_at) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function formatEvidenceRef(ref: string): string {
  const match = /^(finding|job|fact):([0-9a-f-]{8,})$/i.exec(ref);
  if (!match) return ref;
  const prefix = match[1].toLowerCase() === "finding" ? "发现" : match[1].toLowerCase() === "job" ? "运行" : "事实";
  return `${prefix} #${match[2].slice(0, 8)}`;
}

function PanelLink({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <Link to={to} className="ds-sb-inline-link group">
      <span>{children}</span>
      <ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

const TABPANEL_FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]";

function SignalTabPanel(props: {
  active: boolean;
  id: string;
  labelledBy: string;
  className: string;
  children: React.ReactNode;
}) {
  const { active, id, labelledBy, className, children } = props;
  return (
    <div
      id={id}
      role="tabpanel"
      aria-labelledby={labelledBy}
      hidden={!active}
      tabIndex={active ? 0 : undefined}
      className={active ? `${className} ${TABPANEL_FOCUS}` : "hidden"}
    >
      {active ? children : null}
    </div>
  );
}

/** 保持悬停中的列表排序稳定：悬停时冻结行序，待移开或用户手动点刷新后再应用新排序。 */
function useStableHoverOrder<T extends { id: string }>(items: readonly T[]) {
  const [hovered, setHovered] = useState(false);
  const frozenIdsRef = useRef<string[] | null>(null);
  const liveIds = useMemo(() => items.map((item) => item.id), [items]);
  const liveMap = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);

  const ordered = useMemo(() => {
    if (!hovered || !frozenIdsRef.current) return items;
    const result: T[] = [];
    for (const id of frozenIdsRef.current) {
      const hit = liveMap.get(id);
      if (hit) result.push(hit);
    }
    return result;
  }, [hovered, items, liveMap]);

  const pendingNewCount = useMemo(() => {
    if (!hovered || !frozenIdsRef.current) return 0;
    const frozen = new Set(frozenIdsRef.current);
    return liveIds.filter((id) => !frozen.has(id)).length;
  }, [hovered, liveIds]);

  return {
    ordered,
    pendingNewCount,
    onEnter: () => {
      if (!hovered) {
        frozenIdsRef.current = liveIds;
        setHovered(true);
      }
    },
    onLeave: () => {
      frozenIdsRef.current = null;
      setHovered(false);
    },
    flushOrder: () => {
      frozenIdsRef.current = liveIds;
    },
  };
}

export function DashboardKeySignals({
  activeTab,
  onSelectTab,
  sliceFilter,
  onClearSliceFilter,
  ops,
  windowSummary,
  findings,
  jobs,
  focusItems,
  projects,
  recentActivity,
  inspected,
  onInspect,
}: {
  activeTab: DashboardSignalTab;
  onSelectTab: (tab: DashboardSignalTab) => void;
  sliceFilter: DashboardSliceFilter | null;
  onClearSliceFilter: () => void;
  ops: DashboardOps | null;
  windowSummary: DashboardWindowSummary;
  findings: readonly FindingSummary[];
  jobs: readonly JobSummary[];
  focusItems: readonly TaskAction[];
  projects: readonly UnifiedProjectRow[];
  recentActivity: readonly DashboardActivityItem[];
  inspected: DashboardInspectedItem | null;
  onInspect: (item: DashboardInspectedItem) => void;
}) {
  const [showAllFocus, setShowAllFocus] = useState(false);

  const findingById = useMemo(
    () => new Map(findings.map((finding) => [finding.id, finding])),
    [findings],
  );
  const jobById = useMemo(
    () => new Map(jobs.map((job) => [job.id, job])),
    [jobs],
  );

  // 合并服务端 open_high_risk 与当前发现列表，保证高危/待人工/已确认关键发现全部可下钻检视。
  const rankedFindings = useMemo<InspectedFinding[]>(() => {
    const map = new Map<string, InspectedFinding>();
    for (const item of ops?.findings.open_high_risk.items ?? []) {
      map.set(item.id, toInspectedFinding(item, findingById.get(item.id)));
    }
    for (const item of findings) {
      if (!map.has(item.id)) map.set(item.id, toInspectedFinding(item, item));
    }
    const list = Array.from(map.values());
    list.sort((a, b) => {
      const sevDiff = (SEVERITY_RANK[(b.severity ?? "").toLowerCase()] ?? -1) - (SEVERITY_RANK[(a.severity ?? "").toLowerCase()] ?? -1);
      if (sevDiff !== 0) return sevDiff;
      const aNeeds = a.verify_status === "needs_human" ? 2 : a.verify_status === "confirmed" ? 1 : 0;
      const bNeeds = b.verify_status === "needs_human" ? 2 : b.verify_status === "confirmed" ? 1 : 0;
      if (bNeeds !== aNeeds) return bNeeds - aNeeds;
      return b.created_at.localeCompare(a.created_at);
    });
    return list;
  }, [findingById, findings, ops?.findings.open_high_risk.items]);

  const visibleFindings = useMemo(() => {
    if (sliceFilter?.group === "severity") {
      const target = sliceFilter.key.trim().toLowerCase();
      return rankedFindings.filter((item) => normalizeFindingSeverityKey(item.severity) === target);
    }
    if (sliceFilter?.group === "findings") {
      const target = sliceFilter.key.trim().toLowerCase();
      return rankedFindings.filter((item) => normalizeFindingVerifyKey(item.verify_status) === target);
    }
    return rankedFindings;
  }, [rankedFindings, sliceFilter]);

  const selectedFindingSliceTotal = useMemo(() => {
    if (!sliceFilter) return null;
    const target = sliceFilter.key.trim().toLowerCase();
    if (sliceFilter.group === "severity") {
      return (ops?.findings.severity ?? [])
        .filter((item) => normalizeFindingSeverityKey(item.key) === target)
        .reduce((sum, item) => sum + item.count, 0);
    }
    if (sliceFilter.group === "findings") {
      return (ops?.findings.verify_status ?? [])
        .filter((item) => normalizeFindingVerifyKey(item.key) === target)
        .reduce((sum, item) => sum + item.count, 0);
    }
    return null;
  }, [ops?.findings.severity, ops?.findings.verify_status, sliceFilter]);
  const hasOutsideWindowFindings =
    selectedFindingSliceTotal !== null && selectedFindingSliceTotal > visibleFindings.length;

  const notableJobs = useMemo(() => {
    const filtered = sliceFilter?.group === "jobs"
      ? sliceFilter.key === "failed"
        ? jobs.filter((job) => FAILURE_STATUSES.has(job.status))
        : jobs.filter((job) => job.status === sliceFilter.key)
      : sliceFilter?.group === "role"
        ? jobs.filter((job) => (job.role_name || job.type) === sliceFilter.key)
        : jobs.filter((job) => FAILURE_STATUSES.has(job.status) || ACTIVE_STATUSES.has(job.status));
    const list = filtered.length > 0 || sliceFilter?.group === "jobs" || sliceFilter?.group === "role" ? filtered : jobs;
    return [...list].sort((a, b) => {
      const rank = (status: string) => (
        FAILURE_STATUSES.has(status) ? 3 : status === "waiting_human" ? 2 : ACTIVE_STATUSES.has(status) ? 1 : 0
      );
      return rank(b.status) - rank(a.status) || b.created_at.localeCompare(a.created_at);
    });
  }, [jobs, sliceFilter]);

  const stableFocus = useStableHoverOrder(focusItems);
  const stableFindings = useStableHoverOrder(visibleFindings);
  const stableJobs = useStableHoverOrder(notableJobs);

  const activeHoverPending = activeTab === "attention"
    ? stableFocus.pendingNewCount
    : activeTab === "high_risk"
      ? stableFindings.pendingNewCount
      : activeTab === "jobs"
        ? stableJobs.pendingNewCount
        : 0;

  const visibleFocusItems = showAllFocus
    ? stableFocus.ordered
    : stableFocus.ordered.slice(0, DEFAULT_FOCUS_VISIBLE);

  const highRiskCount = ops?.findings.open_high_risk.total
    ?? rankedFindings.filter((f) => ["critical", "high"].includes((f.severity ?? "").toLowerCase())).length;
  const humanFocusCount = focusItems.filter((item) => item.kind === "human_decision").length;
  const blockerFocusCount = focusItems.filter((item) => item.kind === "platform_blocker" || item.kind === "unknown_effect").length;

  const tabs: Array<{ key: DashboardSignalTab; label: string; short: string; count: string | number; alert?: "down" | "warn" }> = [
    {
      key: "attention",
      label: "待人工与阻塞",
      short: "待办",
      count: windowSummary.attentionDisplayValue,
      alert: blockerFocusCount > 0 || windowSummary.outsideWindowFailedJobs > 0
        ? "down"
        : humanFocusCount > 0 || windowSummary.hasOutsideWindowAttention
          ? "warn"
          : undefined,
    },
    {
      key: "high_risk",
      label: "高危未闭环",
      short: "高危",
      count: sliceFilter?.group === "severity" || sliceFilter?.group === "findings"
        ? visibleFindings.length
        : windowSummary.openHighRisk.exact
          ? highRiskCount || rankedFindings.length
          : windowSummary.openHighRisk.displayValue,
      alert: highRiskCount > 0 || windowSummary.openHighRisk.windowPartial ? "down" : undefined,
    },
    {
      key: "jobs",
      label: "异常与活跃运行",
      short: "运行",
      count: windowSummary.jobsTruncated ? `${notableJobs.length}/${windowSummary.jobsLoaded}` : notableJobs.length,
      alert: jobs.some((j) => FAILURE_STATUSES.has(j.status)) || windowSummary.outsideWindowFailedJobs > 0 ? "down" : undefined,
    },
    {
      key: "projects",
      label: "项目与活动",
      short: "项目",
      count: projects.length,
    },
  ];

  function resolveActionInspect(action: TaskAction): DashboardInspectedItem | null {
    for (const ref of action.evidence_refs) {
      if (ref.startsWith("job:")) {
        const hit = jobById.get(ref.slice(4));
        if (hit) return { kind: "job", item: hit };
      }
      if (ref.startsWith("finding:")) {
        const hit = findingById.get(ref.slice(8));
        if (hit) return { kind: "finding", item: toInspectedFinding(hit, hit) };
      }
    }
    return null;
  }

  const tabsBaseId = useId();
  const tabRefs = useRef<Map<DashboardSignalTab, HTMLButtonElement>>(new Map());
  const tabId = (key: DashboardSignalTab) => `${tabsBaseId}-tab-${key}`;
  const panelId = (key: DashboardSignalTab) => `${tabsBaseId}-panel-${key}`;

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = tabs[nextIndex]!;
    onSelectTab(target.key);
    tabRefs.current.get(target.key)?.focus();
  }

  return (
    <section id="key-signals" className="ds-sb-card ds-sb-queue" tabIndex={-1} aria-label="优先待处理队列">
      <div className="ds-sb-queue-head">
        <div className="ds-sb-seg-tabs" role="tablist" aria-label="关键内容维度">
          {tabs.map((tab, index) => {
            const selected = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                ref={(node) => {
                  if (node) tabRefs.current.set(tab.key, node);
                  else tabRefs.current.delete(tab.key);
                }}
                id={tabId(tab.key)}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                aria-controls={panelId(tab.key)}
                title={tab.label}
                className="ds-sb-seg-tab has-short"
                onClick={() => onSelectTab(tab.key)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {tab.alert && <i className={`ds-sb-seg-dot is-${tab.alert}`} aria-hidden="true" />}
                <span className="ds-sb-tlabel">{tab.label}</span>
                <span className="ds-sb-tshort">{tab.short}</span>
                <span className="ds-sb-seg-cnt">{tab.count}</span>
              </button>
            );
          })}
        </div>

        <div className="ds-sb-queue-tools">
          {activeHoverPending > 0 && (
            <button
              type="button"
              className="ds-sb-new-pill"
              onClick={() => {
                stableFocus.flushOrder();
                stableFindings.flushOrder();
                stableJobs.flushOrder();
              }}
            >
              {activeHoverPending} 条新动态
            </button>
          )}
          {sliceFilter && (
            <button type="button" className="ds-sb-filter-chip" onClick={onClearSliceFilter}>
              <span>
                {sliceFilter.group === "severity"
                  ? "严重度"
                  : sliceFilter.group === "findings"
                    ? "验证状态"
                    : sliceFilter.group === "role"
                      ? "角色"
                      : "运行状态"}
                {" · "}
                <b>{sliceFilter.label}</b>
              </span>
              <X size={12} />
            </button>
          )}
          <PanelLink to={activeTab === "high_risk" ? "/findings" : activeTab === "projects" ? "/projects" : "/jobs"}>
            {activeTab === "high_risk" ? "全部发现" : activeTab === "projects" ? "全部项目" : "全部运行"}
          </PanelLink>
        </div>
      </div>

      <SignalTabPanel active={activeTab === "attention"} id={panelId("attention")} labelledBy={tabId("attention")} className="space-y-2.5">
          {windowSummary.hasOutsideWindowAttention && (
            <div className="ds-sb-alert-bar is-warn" role="status">
              <span className="ds-sb-alert-l">
                <TriangleAlert size={15} trigger="none" className="shrink-0 text-[var(--badge-warn)]" />
                <span className="font-mono text-[12px]">
                  窗口外 +{windowSummary.outsideWindowAttentionCount}：待人工 {windowSummary.outsideWindowWaitingHuman} · 异常 {windowSummary.outsideWindowFailedJobs} · 发现 {windowSummary.outsideWindowNeedsHumanFindings}（近 {windowSummary.jobsLoaded}/{windowSummary.jobsTotal} 条运行）
                </span>
              </span>
              <span className="ds-sb-alert-r">
                <PanelLink to="/jobs">全部运行</PanelLink>
                <PanelLink to="/findings">全部发现</PanelLink>
              </span>
            </div>
          )}

          {visibleFocusItems.length > 0 ? (
            <>
              <ul
                className="ds-sb-qlist"
                onPointerEnter={stableFocus.onEnter}
                onPointerLeave={stableFocus.onLeave}
              >
                {visibleFocusItems.map((item) => {
                  const meta = ACTION_KIND_META[item.kind];
                  const KindIcon = meta.icon;
                  const target = resolveActionInspect(item);
                  const isSelected = Boolean(
                    target && inspected && target.kind === inspected.kind && target.item.id === inspected.item.id,
                  );
                  const ctaLabel = item.recommended_action === "reply_to_agent" ? "去答复" : meta.cta;
                  const metaLine = [
                    item.human_request?.subjectLabel,
                    item.reason,
                    item.evidence_refs.slice(0, 2).map(formatEvidenceRef).join(" · "),
                  ].filter(Boolean).join(" · ");
                  const rowContent = (
                    <>
                      <span className={`ds-sb-qico is-${meta.tone}`} aria-hidden="true">
                        <KindIcon size={15} trigger="none" />
                      </span>
                      <span className="ds-sb-qmain">
                        <span className="ds-sb-qtitle">{item.title}</span>
                        <span className="ds-sb-qmeta">{metaLine}</span>
                      </span>
                    </>
                  );

                  return (
                    <li key={item.id} className={`ds-sb-qrow${isSelected ? " is-selected" : ""}`}>
                      {target ? (
                        <button type="button" className="ds-sb-qrow-hit" title={item.impact} onClick={() => onInspect(target)}>
                          {rowContent}
                        </button>
                      ) : item.href ? (
                        <Link to={item.href} className="ds-sb-qrow-hit" title={item.impact}>
                          {rowContent}
                        </Link>
                      ) : (
                        <div className="ds-sb-qrow-hit" title={item.impact}>{rowContent}</div>
                      )}

                      <span className="ds-sb-qtags">
                        <span className={`ds-sb-tag is-${meta.tone}`}>{item.human_request?.subjectLabel ?? meta.label}</span>
                        {!item.reversible && <span className="ds-sb-tag is-outline">不可撤销</span>}
                      </span>

                      {item.href ? (
                        <Link to={item.href} className={`ds-sb-qact is-${meta.tone}`}>
                          {ctaLabel}
                        </Link>
                      ) : target ? (
                        <button type="button" className={`ds-sb-qact is-${meta.tone}`} onClick={() => onInspect(target)}>
                          速览
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {focusItems.length > DEFAULT_FOCUS_VISIBLE && (
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    className="ds-sb-inline-link"
                    aria-expanded={showAllFocus}
                    onClick={() => setShowAllFocus((current) => !current)}
                  >
                    {showAllFocus ? "收起其余事项" : `展开其余 ${focusItems.length - DEFAULT_FOCUS_VISIBLE} 项`}
                  </button>
                </div>
              )}
            </>
          ) : !windowSummary.hasOutsideWindowAttention ? (
            <div className="ds-sb-calm-bar" role="status">
              <span className="inline-flex items-center gap-2">
                <CircleCheck size={15} trigger="none" className="shrink-0 text-[var(--live)]" />
                <span>当前 0 项待人工与阻塞</span>
              </span>
              <span className="font-mono text-[12px] text-[var(--text-muted)]">
                近 {windowSummary.jobsLoaded} 条运行正常
              </span>
            </div>
          ) : null}
      </SignalTabPanel>

      <SignalTabPanel active={activeTab === "high_risk"} id={panelId("high_risk")} labelledBy={tabId("high_risk")} className="space-y-2">
          {ops?.findings.open_high_risk.truncated && !sliceFilter && (
            <div className="ds-sb-alert-bar is-warn" role="status">
              <span className="font-mono text-[12px]">
                高危未闭环共 {ops.findings.open_high_risk.total} 条 · 显示前 {ops.findings.open_high_risk.items.length} 条
              </span>
              <PanelLink to="/findings">全部发现</PanelLink>
            </div>
          )}
          {hasOutsideWindowFindings && visibleFindings.length > 0 && (
            <div className="ds-sb-alert-bar is-warn" role="status">
              <span className="font-mono text-[12px]">
                已加载 {visibleFindings.length} / {selectedFindingSliceTotal} 条（仅筛选最近已加载窗口）
              </span>
              <PanelLink to="/findings">全部发现</PanelLink>
            </div>
          )}
          {stableFindings.ordered.length > 0 ? (
            <ul
              className="ds-sb-qlist"
              onPointerEnter={stableFindings.onEnter}
              onPointerLeave={stableFindings.onLeave}
            >
              {stableFindings.ordered.slice(0, 12).map((finding) => {
                const sevKey = normalizeFindingSeverityKey(finding.severity);
                const sev = {
                  label: FINDING_SEVERITY_LABELS[sevKey] ?? finding.severity?.trim() ?? "未分级",
                  tone: SEVERITY_TONE[sevKey] ?? ("neutral" as const),
                };
                const verKey = normalizeFindingVerifyKey(finding.verify_status);
                const ver = {
                  label: FINDING_VERIFY_LABELS[verKey] ?? finding.verify_status,
                  tone: VERIFY_TONE[verKey] ?? ("neutral" as const),
                };
                const directHref = finding.canvas_id
                  ? `/projects/${finding.project_id}/tasks/${finding.canvas_id}`
                  : `/projects/${finding.project_id}/findings`;
                const isSelected = inspected?.kind === "finding" && inspected.item.id === finding.id;
                const metaLine = [
                  finding.project_name || finding.project_id.slice(0, 8),
                  finding.location,
                  relativeTime(finding.created_at),
                ].filter(Boolean).join(" · ");

                return (
                  <li key={finding.id} className={`ds-sb-qrow${isSelected ? " is-selected" : ""}`}>
                    <button
                      type="button"
                      className="ds-sb-qrow-hit"
                      onClick={() => onInspect({ kind: "finding", item: finding })}
                    >
                      <span className={`ds-sb-qico is-${sev.tone}`} aria-hidden="true">
                        <ShieldAlert size={15} trigger="none" />
                      </span>
                      <span className="ds-sb-qmain">
                        <span className="ds-sb-qtitle">{finding.title}</span>
                        <span className="ds-sb-qmeta">{metaLine}</span>
                      </span>
                    </button>
                    <span className="ds-sb-qtags">
                      <span className={`ds-sb-tag is-${sev.tone}`}>{sev.label}</span>
                      <span className={`ds-sb-tag is-${ver.tone}`}>{ver.label}</span>
                    </span>
                    <span className="ds-sb-qact-pair">
                      <button
                        type="button"
                        className="ds-sb-qact"
                        onClick={() => onInspect({ kind: "finding", item: finding })}
                      >
                        速览
                      </button>
                      <Link
                        to={directHref}
                        title="进入所属任务"
                        aria-label={`进入 ${finding.title} 所属任务`}
                        className="ds-sb-jump-btn"
                      >
                        <ArrowUpRight size={14} trigger="auto" />
                      </Link>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState
              title={
                hasOutsideWindowFindings
                  ? `已加载 0 / ${selectedFindingSliceTotal} 条发现`
                  : sliceFilter
                    ? "当前筛选下 0 条发现"
                    : "暂无高危未闭环发现"
              }
              hint={
                hasOutsideWindowFindings
                  ? "仪表盘仅加载最近 500 条发现，该分类记录位于当前窗口外；可前往「发现」页查看全部，或清除筛选。"
                  : sliceFilter
                    ? "清除筛选后显示全部发现。"
                    : "任务产出高危发现后会按严重度排在此处。"
              }
            />
          )}
      </SignalTabPanel>

      <SignalTabPanel active={activeTab === "jobs"} id={panelId("jobs")} labelledBy={tabId("jobs")} className="space-y-2.5">
          {ops && ops.jobs.failure_reasons.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" aria-label="高频失败原因">
              {ops.jobs.failure_reasons.slice(0, 4).map((reason) => (
                <span key={reason.key} className="ds-sb-tag is-down font-mono">
                  {reason.key} · {reason.count}
                </span>
              ))}
            </div>
          )}

          {stableJobs.ordered.length > 0 ? (
            <ul
              className="ds-sb-qlist"
              onPointerEnter={stableJobs.onEnter}
              onPointerLeave={stableJobs.onLeave}
            >
              {stableJobs.ordered.slice(0, 12).map((job) => {
                const tone = jobTone(job.status);
                const directHref = job.canvas_id
                  ? `/projects/${job.project_id}/tasks/${job.canvas_id}`
                  : `/projects/${job.project_id}/tasks`;
                const isSelected = inspected?.kind === "job" && inspected.item.id === job.id;
                const IconComp = tone === "down" ? TriangleAlert : tone === "warn" ? UserAlert : Activity;
                const metaLine = [
                  job.project_name || job.project_id.slice(0, 8),
                  job.role_name || job.type,
                  job.model,
                  relativeTime(job.finished_at ?? job.started_at ?? job.created_at),
                ].filter(Boolean).join(" · ");

                return (
                  <li key={job.id} className={`ds-sb-qrow${isSelected ? " is-selected" : ""}`}>
                    <button
                      type="button"
                      className="ds-sb-qrow-hit"
                      title={job.error ?? undefined}
                      onClick={() => onInspect({ kind: "job", item: job })}
                    >
                      <span className={`ds-sb-qico is-${tone}`} aria-hidden="true">
                        <IconComp size={15} trigger="none" />
                      </span>
                      <span className="ds-sb-qmain">
                        <span className="ds-sb-qtitle">{job.canvas_title || `#${job.id.slice(0, 8)}`}</span>
                        <span className={`ds-sb-qmeta${job.error ? " is-err" : ""}`}>
                          {job.error ? `${metaLine} · ${job.error}` : metaLine}
                        </span>
                      </span>
                    </button>
                    <span className="ds-sb-qtags">
                      <span className={`ds-sb-tag is-${tone}`}>{STATUS_LABEL[job.status] ?? job.status}</span>
                      <span className="ds-sb-tag is-outline font-mono">{formatDurationMs(jobDurationMs(job))}</span>
                    </span>
                    <span className="ds-sb-qact-pair">
                      <button
                        type="button"
                        className="ds-sb-qact"
                        onClick={() => onInspect({ kind: "job", item: job })}
                      >
                        速览
                      </button>
                      <Link
                        to={directHref}
                        title="进入所属任务"
                        aria-label={`进入 ${job.canvas_title || job.id} 所属任务`}
                        className="ds-sb-jump-btn"
                      >
                        <ArrowUpRight size={14} trigger="auto" />
                      </Link>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState
              title="当前筛选下 0 条运行"
              hint="清除筛选或前往全部运行查看完整记录。"
            />
          )}
      </SignalTabPanel>

      <SignalTabPanel active={activeTab === "projects"} id={panelId("projects")} labelledBy={tabId("projects")} className="ds-sb-proj-split">
          <div className="min-w-0" aria-label="项目工作区">
            <div className="ds-sb-proj-col-head">
              <span>项目工作区</span>
              <span className="font-mono">{projects.length} 项目</span>
            </div>
            {projects.length > 0 ? (
              <ul className="ds-sb-qlist">
                {projects.map((project) => (
                  <li key={project.id} className="ds-sb-qrow">
                    <Link to={`/projects/${project.id}/tasks`} className="ds-sb-qrow-hit">
                      <span className="ds-sb-qico is-accent" aria-hidden="true">
                        <Folder size={15} trigger="none" />
                      </span>
                      <span className="ds-sb-qmain">
                        <span className="ds-sb-qtitle">{project.name}</span>
                        <span className="ds-sb-qmeta">
                          {[
                            project.taskCount !== null ? `${project.taskCount} 任务` : null,
                            `${project.findingCount} 发现`,
                            relativeTime(project.lastAt),
                          ].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                    </Link>
                    <span className="ds-sb-qtags">
                      {project.activeJobs > 0 && <span className="ds-sb-tag is-accent">{project.activeJobs} 运行</span>}
                      {project.failedJobs > 0 && <span className="ds-sb-tag is-down">{project.failedJobs} 异常</span>}
                    </span>
                    <Link to={`/projects/${project.id}/tasks`} className="ds-sb-jump-btn" aria-label={`进入 ${project.name}`}>
                      <ArrowUpRight size={14} trigger="auto" />
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="暂无项目" hint="创建项目后即可发起审计任务。" />
            )}
          </div>

          <div className="min-w-0" aria-label="最近活动">
            <div className="ds-sb-proj-col-head">
              <span>最近活动</span>
              <span className="font-mono">{recentActivity.length} 条</span>
            </div>
            {recentActivity.length > 0 ? (
              <ul className="ds-sb-qlist">
                {recentActivity.slice(0, 8).map((item) => {
                  const tone = item.status ? jobTone(item.status) : "neutral";
                  const IconComp = tone === "down" ? TriangleAlert : tone === "warn" ? UserAlert : tone === "live" ? CircleCheck : Activity;
                  return (
                    <li key={`${item.kind}-${item.id}`} className="ds-sb-qrow">
                      <Link to={activityHref(item)} className="ds-sb-qrow-hit">
                        <span className={`ds-sb-qico is-${tone}`} aria-hidden="true">
                          <IconComp size={15} trigger="none" />
                        </span>
                        <span className="ds-sb-qmain">
                          <span className="ds-sb-qtitle">{item.title}</span>
                          <span className="ds-sb-qmeta">
                            {activityKindLabel(item.kind)} · {item.project_name} · {relativeTime(item.at)}
                          </span>
                        </span>
                      </Link>
                      <span className="ds-sb-qtags">
                        <span className={`ds-sb-tag is-${tone}`}>
                          {item.status ? (STATUS_LABEL[item.status] ?? item.status) : activityKindLabel(item.kind)}
                        </span>
                      </span>
                      <Link to={activityHref(item)} className="ds-sb-jump-btn" aria-label={`打开 ${item.title}`}>
                        <ArrowUpRight size={14} trigger="auto" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="py-6 text-[13px] text-[var(--text-muted)]">暂无活动记录</p>
            )}
          </div>
      </SignalTabPanel>
    </section>
  );
}

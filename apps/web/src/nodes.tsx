import { memo, type CSSProperties, type ReactNode } from "react";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Brain,
  CaretDown,
  CaretUp,
  CheckCircle,
  Compass,
  FileX,
  Note,
  SealCheck,
  Stack,
  Target,
  UserCircle,
} from "@phosphor-icons/react";
import { ROLE_UI_COLOR_PATTERN } from "@deepsonar/shared-types";
import type { CanvasNode } from "./api";
import type { BroadcastNodeStats } from "./canvas-broadcasts";
import type { CanvasClusterGroup } from "./canvas/canvas-clusters";
import { useCanvasNodeActions } from "./canvas/canvas-node-context";
import { nodeTierFor } from "./canvas/elk-graph";
import { Agent, Evidence, Finding, Report } from "./components/BusinessIcons";
import { STATUS_LABEL } from "./ui";
import { SEVERITY_COLOR, STATUS_COLOR, VERIFICATION_META } from "./semantics";

export type DEEPSONARNodeData = {
  canvas: CanvasNode;
  /** 从 root 起算的图深度（root=1） */
  depth?: number;
  /** 直接后继数量（>0 时显示展开/收起） */
  childCount?: number;
  /** 因分层加载尚未揭开的直接后继 */
  hiddenChildren?: number;
  /** 当前是否有效展开（后继可见） */
  isExpanded?: boolean;
  /** 展开本节点的直接后继 */
  onExpandNode?: () => void;
  /** 收起本节点后继 */
  onCollapseNode?: () => void;
  /** 再揭开一批被分层截取的后继 */
  onRevealMoreChildren?: () => void;
  /** 广播账本派生统计；不属于画布拓扑数据。 */
  broadcastSource?: BroadcastNodeStats;
  broadcastTarget?: BroadcastNodeStats;
};

export type ClusterNodeData = {
  cluster: CanvasClusterGroup;
};

export type DEEPSONARNode = Node<DEEPSONARNodeData, string>;
export type DEEPSONARClusterNode = Node<ClusterNodeData, "cluster">;

export type SemanticNodeKind =
  | "task"
  | "intent"
  | "hub"
  | "finding"
  | "subagent"
  | "verify"
  | "fact"
  | "report"
  | "human"
  | "note";

export function semanticNodeKind(n: CanvasNode): SemanticNodeKind {
  const jobType = String(n.body_json?.type ?? "");
  if (n.node_type === "root") return "task";
  if (n.node_type === "intent") return "intent";
  if (n.node_type === "finding") return "finding";
  if (n.node_type === "fact") return "fact";
  if (n.node_type === "report") return "report";
  if (n.node_type === "human") return "human";
  if (n.node_type === "note" || n.node_type === "knowledge_closeout") return "note";
  if (jobType === "hub_reason") return "hub";
  if (jobType === "verify_finding" || jobType === "verify") return "verify";
  return "subagent";
}

/** 语义样式：色 + 中文标签 + 短码（图例/卡片共用） */
export const SEMANTIC_STYLE: Record<
  SemanticNodeKind,
  { label: string; short: string; color: string; hint: string }
> = {
  task: { label: "任务", short: "TASK", color: "#2dd4bf", hint: "任务根节点" },
  intent: { label: "意图", short: "INTENT", color: "#38bdf8", hint: "Hub 下发的角色意图" },
  hub: { label: "中枢", short: "HUB", color: "#a78bfa", hint: "Hub 决策 Agent" },
  finding: { label: "发现", short: "FIND", color: "#fb7185", hint: "审计发现 Finding" },
  subagent: { label: "Agent", short: "AGENT", color: "#f59e0b", hint: "工作角色 Agent" },
  verify: { label: "验证", short: "VERIFY", color: "#34d399", hint: "验证 Agent" },
  fact: { label: "事实", short: "FACT", color: "#22d3ee", hint: "已提交事实" },
  report: { label: "报告", short: "REPORT", color: "#818cf8", hint: "任务报告" },
  human: { label: "人工", short: "HUMAN", color: "#f97316", hint: "需人工介入" },
  note: { label: "说明", short: "NOTE", color: "#94a3b8", hint: "过程说明" },
};

const FINDING_VERIFY_META: Record<string, { label: string; color: string }> = {
  confirmed: { label: "已确认", color: "#34d399" },
  needs_human: { label: "待人工", color: "#f97316" },
  refuted: { label: "已证伪", color: "#94a3b8" },
  inconclusive: { label: "无定论", color: "#fbbf24" },
  pending: { label: "待验证", color: "#38bdf8" },
};

/** Frozen role color wins over the semantic fallback for role intent/job
 * nodes. Unknown/legacy nodes intentionally fall back to the fixed semantic
 * color rather than reading mutable role configuration from the client. */
export function nodeDisplayColor(n: CanvasNode): string {
  const semantic = semanticNodeKind(n);
  const frozen = n.body_json?.ui_color;
  if ((semantic === "subagent" || semantic === "intent") &&
      typeof frozen === "string" && ROLE_UI_COLOR_PATTERN.test(frozen)) {
    return frozen.toLowerCase();
  }
  return SEMANTIC_STYLE[semantic].color;
}

export const LIVE_STATUS = new Set(["running", "claimed", "provisioning", "active", "generating"]);

function kindIcon(semantic: SemanticNodeKind, size = 16): ReactNode {
  switch (semantic) {
    case "task":
      return <Target size={size} weight="fill" />;
    case "intent":
      return <Compass size={size} weight="fill" />;
    case "hub":
      return <Brain size={size} weight="fill" />;
    case "finding":
      return <Finding size={size} />;
    case "subagent":
      return <Agent size={size} />;
    case "verify":
      return <SealCheck size={size} weight="fill" />;
    case "fact":
      return <Evidence size={size} />;
    case "human":
      return <UserCircle size={size} weight="fill" />;
    case "note":
      return <Note size={size} weight="fill" />;
    case "report":
      return <Report size={size} />;
    default:
      return null;
  }
}

function broadcastStatsTitle(stats: BroadcastNodeStats, direction: "发出" | "接收"): string {
  return `${direction} ${stats.total} 条广播账本记录：已注入 ${stats.injected}，计划 ${stats.planned}，未知 ${stats.unknown}，失败 ${stats.failed}。已注入仅表示写入 Agent 会话，不表示模型已读。`;
}

const closeoutStatus: Record<string, string> = { suggestions_available: "有建议", no_new: "无新增", not_submitted: "未提交" };

const BaseNode = memo(function BaseNode({ data }: NodeProps<DEEPSONARNode>) {
  const actions = useCanvasNodeActions();
  const n = data.canvas;
  const semantic = semanticNodeKind(n);
  const tier = nodeTierFor(n);
  const isCompact = tier === "compact";
  const style = SEMANTIC_STYLE[semantic];
  const displayColor = nodeDisplayColor(n);
  const status = n.status ?? "";
  const statusColor = n.node_type === "fact"
    ? (VERIFICATION_META[n.verification_status ?? status]?.color ?? "#7f8796")
    : (STATUS_COLOR[status] ?? "#71717a");
  const severity = (n.body_json?.severity as string) ?? null;
  const sevColor = severity ? (SEVERITY_COLOR[severity] ?? "#71717a") : null;
  const findingVerifyKey = semantic === "finding" ? String(n.body_json?.verify_status ?? "") : "";
  const findingVerify = findingVerifyKey ? FINDING_VERIFY_META[findingVerifyKey] ?? null : null;
  const jobType = (n.body_json?.type as string) ?? null;
  const role = (n.body_json?.role as string) ?? null;
  const location = (n.body_json?.location as string) ?? null;
  const lastAction =
    (n.body_json?.last_progress as { message?: string } | undefined)?.message ?? null;
  const target = n.body_json?.target as Record<string, unknown> | undefined;
  const targetText = target ? String(target.content ?? "") : null;
  const sourceBroadcasts = data.broadcastSource;
  const targetBroadcasts = data.broadcastTarget;
  const importedSeed = semantic === "finding" && n.body_json?.origin === "seed" && n.body_json?.readonly === true;
  const isLive = LIVE_STATUS.has(status);
  const childCount = data.childCount ?? 0;
  const hiddenChildren = data.hiddenChildren ?? 0;
  const isExpanded = Boolean(data.isExpanded);
  const hasChildren = childCount > 0;

  const verification =
    n.node_type === "fact" && n.verification_status
      ? (VERIFICATION_META[n.verification_status] ?? {
          label: n.verification_status,
          color: "#71717a",
        })
      : null;

  const typeBorder = semantic === "intent" && status === "pending" ? "border-dashed" : "";
  const glow =
    LIVE_STATUS.has(status) && (semantic === "intent" || semantic === "subagent" || semantic === "hub" || semantic === "verify")
      ? `0 0 18px color-mix(in srgb, ${displayColor} 28%, transparent)`
      : undefined;

  let reportStatusIcon = null;
  if (n.node_type === "report") {
    if (status === "succeeded") reportStatusIcon = <CheckCircle size={16} className="text-emerald-400" />;
    else if (status === "failed") reportStatusIcon = <FileX size={16} className="text-red-400" />;
    else reportStatusIcon = <Report size={18} className="text-sky-400" />;
  }
  const agentRole = ["subagent", "verify", "hub"].includes(semantic) ? role || jobType : null;
  const roleOrType = semantic === "intent" ? role : agentRole;

  return (
    <div
      className={`deepsonar-node deepsonar-node--${semantic} deepsonar-node--tier-${tier}${isLive ? " deepsonar-node--live" : ""} relative w-full overflow-hidden rounded-[16px] ${typeBorder}`}
      style={{
        "--deepsonar-node-color": displayColor,
        border: `1.5px solid color-mix(in srgb, ${displayColor} ${isCompact ? "38%" : "55%"}, transparent)`,
        boxShadow: glow ?? `0 0 0 1px color-mix(in srgb, ${displayColor} 18%, transparent)`,
        background: `linear-gradient(135deg, color-mix(in srgb, ${displayColor} ${isCompact ? "11%" : "16%"}, var(--surface-node)) 0%, var(--surface-node) 48%)`,
      } as CSSProperties}
      data-kind={semantic}
      data-tier={tier}
      data-active={isLive ? "true" : "false"}
      title={`${style.label} · ${style.hint}`}
      role="group" aria-label={`${style.label}：${n.title}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />

      {/* 左侧类型色条：扫一眼就能分类型 */}
      <div
        className="node-accent-bar absolute inset-y-0 left-0 w-[5px]"
        style={{ background: displayColor }}
        aria-hidden
      />

      <div className="relative pl-[5px]">
        <div className={`rounded-[12px] ${isCompact ? "px-2.5 py-2" : "px-3 py-2.5"}`}>
          <div className="flex items-center gap-2">
            <span className="node-symbol" aria-hidden="true">
              {reportStatusIcon ?? kindIcon(semantic, isCompact ? 17 : 21)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`node-kind font-semibold ${isCompact ? "text-[11px]" : "text-[13px]"}`}>{style.label}</span>
                {importedSeed && (
                  <span className="node-lod-detail rounded border border-amber-400/25 bg-amber-400/[.08] px-1.5 py-0.5 font-mono text-[9px] text-amber-300" title="从项目 Finding 冻结的只读种子（含未确认，不是本画布可确认正本）">
                    SEED · 只读
                  </span>
                )}
                {roleOrType && (
                  <span
                    className="node-lod-medium max-w-[7.5rem] truncate rounded border px-1 py-0.5 font-mono text-[10px] uppercase tracking-wider"
                    style={{
                      color: displayColor,
                      borderColor: `${displayColor}55`,
                      background: `color-mix(in srgb, ${displayColor} 10%, transparent)`,
                    }}
                    title={roleOrType}
                  >
                    {roleOrType}
                  </span>
                )}
                {findingVerify && (
                  <span
                    className="node-lod-medium rounded border px-1 font-mono text-[10px]"
                    style={{ color: findingVerify.color, borderColor: `${findingVerify.color}66` }}
                  >
                    {findingVerify.label}
                  </span>
                )}
                {verification && (
                  <span
                    className="node-lod-medium rounded border px-1 font-mono text-[10px]"
                    style={{ color: verification.color, borderColor: `${verification.color}66` }}
                  >
                    {verification.label}
                  </span>
                )}
                {(semantic === "fact" || semantic === "finding") && Boolean(sourceBroadcasts?.total) && (
                  <span
                    className={`node-lod-detail broadcast-node-badge is-source${sourceBroadcasts?.failed ? " has-failure" : ""}`}
                    title={sourceBroadcasts ? broadcastStatsTitle(sourceBroadcasts, "发出") : undefined}
                  >
                    <ArrowUpRight size={11} weight="bold" aria-hidden="true" />
                    <span>发出</span>
                    <strong>{sourceBroadcasts?.total}</strong>
                  </span>
                )}
                {Boolean(targetBroadcasts?.total) && (
                  <span
                    className={`node-lod-detail broadcast-node-badge is-target${targetBroadcasts?.failed ? " has-failure" : ""}`}
                    title={targetBroadcasts ? broadcastStatsTitle(targetBroadcasts, "接收") : undefined}
                  >
                    <ArrowDownLeft size={11} weight="bold" aria-hidden="true" />
                    <span>接收</span>
                    <strong>{targetBroadcasts?.total}</strong>
                  </span>
                )}
              </div>
            </div>
            {status && !(n.node_type === "fact" && verification) && (
              <span className="ml-auto flex shrink-0 items-center gap-1">
                <span
                  className={`node-status-dot inline-block size-1.5 rounded-full ${n.node_type !== "fact" && LIVE_STATUS.has(status) ? "deepsonar-live-dot" : ""}`}
                  style={{ background: statusColor }}
                />
                <span className="node-state node-lod-medium text-[10px]" style={{ color: statusColor }}>
                  {n.node_type === "knowledge_closeout"
                    ? closeoutStatus[status] ?? "待查看"
                    : n.node_type === "fact"
                      ? (VERIFICATION_META[status]?.label ?? "已记录 · 未经人工确认")
                      : STATUS_LABEL[status] ?? status}
                </span>
              </span>
            )}
          </div>

          {/* 标题 */}
          <div
            className={`node-title font-medium leading-snug text-zinc-100 ${isCompact ? "mt-1.5 text-[12.5px]" : "mt-2 text-[14px]"}`}
            style={{
              display: "-webkit-box",
              WebkitLineClamp: isCompact ? 1 : 2,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
            }}
          >
            {n.node_type === "human" ? "人工请求" : n.title}
          </div>

          {/* #954：Skill 目录陈旧时，在 Job 节点留一条 warning 级记录 */}
          {typeof n.body_json?.skill_catalog_warning === "string" && (
            <div className="node-lod-detail mt-1.5 rounded border border-amber-400/30 bg-amber-400/[.08] px-1.5 py-1 font-mono text-[10px] leading-snug text-amber-300">
              {n.body_json.skill_catalog_warning}
            </div>
          )}

          {/* 底栏元信息 */}
          {(!isCompact || severity) && (
            <div className="node-lod-detail mt-1.5 flex items-center gap-2">
              {location && (
                <span className="truncate font-mono text-[11px] text-zinc-500">{location}</span>
              )}
              {!location && (lastAction || targetText || (semantic === "subagent" && jobType)) && (
                <span className="truncate font-mono text-[11px] text-zinc-500">
                  {lastAction ?? targetText ?? jobType ?? ""}
                </span>
              )}
              {severity && (
                <span
                  className="ml-auto shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider"
                  style={{
                    color: sevColor ?? undefined,
                    background: sevColor ? `color-mix(in srgb, ${sevColor} 16%, transparent)` : undefined,
                  }}
                >
                  {severity}
                </span>
              )}
            </div>
          )}

          {hasChildren && (
            <div className="node-lod-detail mt-2 flex flex-col gap-1">
              <button
                type="button"
                className={`flex w-full items-center justify-center gap-1 rounded-md py-1 font-mono text-[10px] transition-colors ${
                  isExpanded
                    ? "text-zinc-500 ring-1 ring-white/[.08] hover:bg-white/[.04] hover:text-zinc-300"
                    : "text-acc-400/90 ring-1 ring-acc-400/20 hover:bg-acc-400/[.08] hover:text-acc-300"
                }`}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  if (isExpanded) {
                    if (actions) actions.collapseNode(n.id);
                    else data.onCollapseNode?.();
                  } else if (actions) {
                    actions.expandNode(n.id);
                  } else {
                    data.onExpandNode?.();
                  }
                }}
                onMouseDown={(e) => e.stopPropagation()}
                aria-expanded={isExpanded}
              >
                {isExpanded ? (
                  <>
                    <CaretUp size={11} /> 收起 · {childCount}
                  </>
                ) : (
                  <>
                    <CaretDown size={11} /> 展开 · {childCount}
                  </>
                )}
              </button>
              {isExpanded && hiddenChildren > 0 && (
                <button
                  type="button"
                  className="flex w-full items-center justify-center gap-1 rounded-md py-1 font-mono text-[10px] text-acc-400/90 ring-1 ring-acc-400/20 hover:bg-acc-400/[.08]"
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (actions) actions.revealMoreChildren(n.id);
                    else data.onRevealMoreChildren?.();
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <CaretDown size={11} /> 再显示 · 余 {hiddenChildren}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
});

const CLUSTER_BADGE_COLORS: Record<string, string> = {
  critical: "#f43f5e",
  high: "#fb7185",
  medium: "#fbbf24",
  low: "#38bdf8",
  verified: "#34d399",
  muted: "#94a3b8",
};

const ClusterNode = memo(function ClusterNode({ data }: NodeProps<DEEPSONARClusterNode>) {
  const actions = useCanvasNodeActions();
  const { cluster } = data;
  const meta = SEMANTIC_STYLE[cluster.groupKind];
  const color = meta.color;
  const extraDescendants = cluster.hiddenDescendantIds.length;
  return (
    <div
      className="deepsonar-node deepsonar-cluster-node relative w-full overflow-hidden rounded-[16px] border-dashed"
      style={{
        "--deepsonar-node-color": color,
        border: `1.5px dashed color-mix(in srgb, ${color} 60%, transparent)`,
        background: `linear-gradient(135deg, color-mix(in srgb, ${color} 12%, var(--surface-node)) 0%, var(--surface-node) 55%)`,
      } as CSSProperties}
      data-kind="cluster"
      data-tier="cluster"
      role="group"
      aria-label={`收拢分组：其余${meta.label} ${cluster.memberIds.length} 条`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="node-accent-bar absolute inset-y-0 left-0 w-[5px]" style={{ background: color }} aria-hidden />
      <div className="relative pl-[5px]">
        <div className="px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span className="node-symbol" style={{ color }} aria-hidden="true">
              <Stack size={18} weight="duotone" />
            </span>
            <span className="node-title text-[13px] font-semibold text-zinc-100">
              其余{meta.label} · {cluster.memberIds.length} 条
            </span>
          </div>
          <div className="node-lod-medium mt-1.5 flex flex-wrap items-center gap-1">
            {cluster.badges.map((badge) => {
              const badgeColor = CLUSTER_BADGE_COLORS[badge.tone] ?? "#94a3b8";
              return (
                <span
                  key={badge.label}
                  className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                  style={{
                    color: badgeColor,
                    background: `color-mix(in srgb, ${badgeColor} 14%, transparent)`,
                  }}
                >
                  {badge.label} {badge.count}
                </span>
              );
            })}
            {extraDescendants > 0 && (
              <span className="font-mono text-[10px] text-zinc-500">含 {extraDescendants} 关联项</span>
            )}
          </div>
          <button
            type="button"
            className="node-lod-detail mt-2 flex w-full items-center justify-center gap-1 rounded-md py-1 font-mono text-[10px] text-acc-400/90 ring-1 ring-acc-400/25 transition-colors hover:bg-acc-400/[.08] hover:text-acc-300"
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              actions?.expandCluster?.(cluster.id);
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <CaretDown size={11} /> 展开分组 · {cluster.totalHiddenCount}
          </button>
        </div>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
});

// 每种 node_type 一个组件（§3.2 固定节点类型 + §8.3 图语义节点 + §8.4 报告节点 + 纯 UI 聚合簇）
export const nodeTypes = {
  root: BaseNode,
  job: BaseNode,
  finding: BaseNode,
  note: BaseNode,
  human: BaseNode,
  intent: BaseNode,
  fact: BaseNode,
  report: BaseNode,
  knowledge_closeout: BaseNode,
  cluster: ClusterNode,
};

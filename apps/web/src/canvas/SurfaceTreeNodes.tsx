/**
 * #1698 暴露面树（Surface Tree）节点渲染、研究地图模式切换栏与只读详情抽屉。
 */
import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { X } from "@phosphor-icons/react";
import {
  ActivitySearch,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Lock,
  Network,
  ShieldAlert,
  Target,
} from "kubai-icons-react";
import type { CoverageItemStatus } from "@deepsonar/shared-types";
import { FINDING_VERIFY_LABELS } from "../finding-verification";
import { formatTime } from "../ui";
import {
  COVERAGE_STATUS_LABELS,
  COVERAGE_SURFACE_KIND_LABELS,
  TRAFFIC_CAPTURE_STATE_LABELS,
  formatFiveStateBreakdown,
  sanitizeSurfaceDisplayPath,
  type ResearchMapMode,
  type SurfaceFindingFlowData,
  type SurfaceFlowData,
  type SurfaceGoalFlowData,
  type SurfacePathFlowData,
} from "./surface-tree-model";

/**
 * 研究地图顶部分段切换栏：保持既有任务一级导航不变，在「研究地图」页签内切换「执行图 / 暴露面树」。
 */
export function ResearchMapModeBar({
  mode,
  onChange,
}: {
  mode: ResearchMapMode;
  onChange: (next: ResearchMapMode) => void;
}) {
  return (
    <div className="research-map-mode-bar" data-testid="research-map-mode-bar">
      <div className="research-map-segmented" role="tablist" aria-label="研究地图视图模式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "execution"}
          onClick={() => onChange("execution")}
          className={`research-map-segment${mode === "execution" ? " is-active" : ""}`}
        >
          <Network size={15} trigger="auto" />
          执行图
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "surface"}
          onClick={() => onChange("surface")}
          className={`research-map-segment${mode === "surface" ? " is-active" : ""}`}
        >
          <GitBranch size={15} trigger="auto" />
          暴露面树
        </button>
      </div>
      <span className="research-map-mode-hint">
        {mode === "surface"
          ? "只读暴露面树：分层展示覆盖前沿与脱敏目标流量观测，不改写覆盖分母与收口门"
          : "执行图：展示任务推演拓扑、证据脉络与协作过程"}
      </span>
    </div>
  );
}

function primaryCoverageStatus(data: SurfacePathFlowData): CoverageItemStatus | null {
  if (data.ownCoverageItems.length > 0) {
    // 优先突出进行中/受阻/未测状态，避免掩盖未完成风险
    const priority: CoverageItemStatus[] = ["in_progress", "blocked", "untested", "tested", "ruled_out"];
    for (const status of priority) {
      if (data.ownCoverageItems.some((item) => item.status === status)) return status;
    }
    return data.ownCoverageItems[0]!.status;
  }
  return null;
}

export const SurfaceGoalNode = memo(function SurfaceGoalNode({
  data,
}: NodeProps<Node<SurfaceGoalFlowData>>) {
  const breakdown = formatFiveStateBreakdown(data.summary);
  const captureText = data.captureState
    ? TRAFFIC_CAPTURE_STATE_LABELS[data.captureState]
    : "流量采集状态未知";
  return (
    <div
      className="st-node-goal"
      data-testid="surface-goal-node"
      title={data.collapsed ? "点击展开暴露面树" : "点击收起暴露面树"}
    >
      <span className="st-node-kicker">
        {data.collapsed ? <ChevronRight size={12} trigger="none" /> : <ChevronDown size={12} trigger="none" />}
        <Target size={13} trigger="none" />
        <span>任务目标</span>
      </span>
      <strong className="st-node-goal-title">{data.label}</strong>
      <span className="st-node-meta">覆盖前沿：{breakdown}</span>
      <span className="st-node-meta">
        流量观测：{data.trafficPathCount > 0
          ? `${data.trafficPathCount} 条路径 · ${data.trafficObservationCount} 次`
          : captureText}
      </span>
      {data.findingsAccess === "allowed" && data.findingCount !== null ? (
        <span className="st-node-meta">关联发现：{data.findingCount} 条</span>
      ) : data.findingsAccess === "forbidden" ? (
        <span className="st-node-meta">发现：无权限查看</span>
      ) : null}
      <Handle type="source" position={Position.Right} />
      <Handle type="target" id="findings" position={Position.Right} />
    </div>
  );
});

export const SurfacePathNode = memo(function SurfacePathNode({
  data,
}: NodeProps<Node<SurfacePathFlowData>>) {
  const isGroup = data.children > 0;
  const ownStatus = primaryCoverageStatus(data);
  const statusClass = ownStatus ? ` is-status-${ownStatus}` : "";

  const tooltipLines = [
    data.fullPath,
    data.host ? `主机：${data.host}` : null,
    data.layer === "traffic_only"
      ? "仅流量观测（未定列，不计入覆盖分母，不代表未测或安全）"
      : data.subtreeSummary.total > 0
        ? `覆盖前沿：${formatFiveStateBreakdown(data.subtreeSummary)}`
        : null,
    data.ownTraffic
      ? `流量观测：${data.ownTraffic.observation_count} 次 · ${data.ownTraffic.methods.join("/") || "未知方法"}`
      : data.subtreeTrafficObservations > 0
        ? `子树流量观测：${data.subtreeTrafficObservations} 次`
        : "无流量观测（不代表未测或安全）",
    isGroup ? (data.collapsed ? "点击展开子节点" : "点击收起子节点") : "点击高亮关联链路与详情",
  ].filter(Boolean);

  return (
    <div
      className={`st-node-path is-layer-${data.layer}${statusClass}`}
      data-testid="surface-path-node"
      data-layer={data.layer}
      data-tree-key={data.treeKey}
      title={tooltipLines.join("\n")}
    >
      <Handle type="target" position={Position.Left} />
      {isGroup && (
        <span aria-hidden="true" className="shrink-0 text-[var(--muted)]">
          {data.collapsed ? <ChevronRight size={12} trigger="none" /> : <ChevronDown size={12} trigger="none" />}
        </span>
      )}
      <code className="st-node-path-code">{data.label}</code>
      {ownStatus && (
        <span className={`st-node-badge is-${ownStatus}`}>
          {COVERAGE_STATUS_LABELS[ownStatus]}
        </span>
      )}
      {!ownStatus && data.layer === "prefix_group" && data.subtreeSummary.total > 0 && (
        <span className="st-node-badge">
          {formatFiveStateBreakdown(data.subtreeSummary)}
        </span>
      )}
      {data.layer === "traffic_only" && (
        <span className="st-node-badge is-traffic">
          仅观测 {data.ownTraffic?.observation_count ?? data.subtreeTrafficObservations}
        </span>
      )}
      {data.layer === "coverage_with_traffic" && data.ownTraffic && (
        <span className="st-node-badge is-traffic">
          观测 {data.ownTraffic.observation_count}
        </span>
      )}
      {isGroup && data.collapsed && (
        <span className="st-node-badge">+{data.children}</span>
      )}
      <Handle type="source" position={Position.Right} />
      <Handle type="target" id="findings" position={Position.Right} />
    </div>
  );
});

export const SurfaceFindingNode = memo(function SurfaceFindingNode({
  data,
}: NodeProps<Node<SurfaceFindingFlowData>>) {
  const verifyLabel = FINDING_VERIFY_LABELS[data.verifyStatus] ?? data.verifyStatus;
  return (
    <div
      className={`st-node-finding sev-${data.severity}`}
      data-testid="surface-finding-node"
      data-finding-id={data.findingId}
      title={`${data.label}\n验证状态：${verifyLabel}${data.location ? `\n路径：${data.location}` : ""}`}
    >
      <Handle type="source" position={Position.Left} />
      <span className="st-finding-title">{data.label}</span>
      <span className="st-finding-meta">
        <span className={`st-sev-label sev-${data.severity}`}>{data.severity}</span>
        <span>{verifyLabel}</span>
        {data.location && <code className="truncate font-mono text-[10px]">{data.location}</code>}
      </span>
    </div>
  );
});

export const SURFACE_NODE_TYPES = {
  surfaceGoal: SurfaceGoalNode,
  surfacePath: SurfacePathNode,
  surfaceFinding: SurfaceFindingNode,
};

/**
 * 暴露面树只读节点详情抽屉：点击节点按需展开，不展示任何原始 query / header / token。
 */
export function SurfaceDetailDrawer({
  node,
  onClose,
  onOpenFinding,
}: {
  node: Node<SurfaceFlowData>;
  onClose: () => void;
  onOpenFinding?: (findingId: string) => void;
}) {
  const data = node.data;

  return (
    <aside
      className="st-detail-drawer theme-drawer"
      role="region"
      aria-label="暴露面节点详情"
      data-testid="surface-detail-drawer"
    >
      <div className="st-detail-header theme-drawer-header">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex items-center gap-1.5 text-[11px] text-[var(--muted)]">
            {data.kind === "goal" ? (
              <>
                <Target size={13} trigger="none" />
                <span>任务目标根</span>
              </>
            ) : data.kind === "finding" ? (
              <>
                <ShieldAlert size={13} trigger="none" />
                <span>关联发现</span>
              </>
            ) : data.layer === "traffic_only" ? (
              <>
                <ActivitySearch size={13} trigger="none" />
                <span>流量观测路径（只读·未定列）</span>
              </>
            ) : (
              <>
                <GitBranch size={13} trigger="none" />
                <span>暴露面路径节点</span>
              </>
            )}
          </div>
          <div className="break-all font-mono text-[13px] font-semibold text-[var(--text-strong)]">
            {data.kind === "surface" ? data.fullPath : data.label}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭节点详情"
          className="st-btn shrink-0"
        >
          <X size={14} />
        </button>
      </div>

      <div className="st-detail-body">
        {data.kind === "goal" && (
          <>
            <div className="st-detail-section">
              <span className="st-detail-label">画布覆盖前沿五态汇总</span>
              <div className="text-[var(--text)]">{formatFiveStateBreakdown(data.summary)}</div>
              <div className="text-[11px] text-[var(--muted)]">
                已测 {data.summary.tested} · 测试中 {data.summary.in_progress} · 未测 {data.summary.untested} · 受阻 {data.summary.blocked} · 已排除 {data.summary.ruled_out}
              </div>
            </div>
            <div className="st-detail-section">
              <span className="st-detail-label">流量观测（只读，不计入覆盖分母）</span>
              <div className="text-[var(--text)]">
                脱敏路径 {data.trafficPathCount} 条，累计观测 {data.trafficObservationCount} 次
              </div>
              {data.captureState && (
                <div className="text-[11px] text-[var(--muted)]">
                  采集状态：{TRAFFIC_CAPTURE_STATE_LABELS[data.captureState]}
                </div>
              )}
            </div>
            {data.findingsAccess === "forbidden" && (
              <div className="st-detail-section">
                <span className="st-detail-label flex items-center gap-1">
                  <Lock size={12} trigger="none" />
                  发现权限受限
                </span>
                <div className="text-[var(--muted)]">
                  当前凭据缺少发现读取权限，已隐藏发现节点、数量与关联连线。
                </div>
              </div>
            )}
          </>
        )}

        {data.kind === "surface" && (
          <>
            {data.host && (
              <div className="st-detail-section">
                <span className="st-detail-label">目标主机</span>
                <code className="font-mono text-[var(--text-strong)]">{data.host}</code>
              </div>
            )}

            <div className="st-detail-section">
              <span className="st-detail-label">覆盖前沿定列层（规划分母）</span>
              {data.ownCoverageItems.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {data.ownCoverageItems.map((item) => (
                    <li
                      key={item.id}
                      className="rounded-lg border border-[var(--line)] bg-[var(--surface-tint)] p-2"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`st-node-badge is-${item.status}`}>
                          {COVERAGE_STATUS_LABELS[item.status]}
                        </span>
                        <span className="st-node-badge">
                          {COVERAGE_SURFACE_KIND_LABELS[item.surface_kind] ?? item.surface_kind}
                        </span>
                        <span className="font-mono text-[11px] text-[var(--text-strong)]">
                          {sanitizeSurfaceDisplayPath(item.item_key)}
                        </span>
                      </div>
                      {item.title && (
                        <div className="mt-1 text-[12px] text-[var(--text)]">{item.title}</div>
                      )}
                      {item.updated_at && (
                        <div className="mt-1 text-[11px] text-[var(--muted)]">
                          更新时间：{formatTime(item.updated_at)}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              ) : data.layer === "traffic_only" ? (
                <div className="text-[var(--muted)]">
                  尚未在覆盖前沿中定列；此处仅展示只读流量观测，不计入覆盖分母，也不代表未测或安全。
                </div>
              ) : (
                <div className="text-[var(--text)]">
                  子树汇总：{formatFiveStateBreakdown(data.subtreeSummary)}
                </div>
              )}
            </div>

            <div className="st-detail-section">
              <span className="st-detail-label">流量观测层（只读·脱敏聚合）</span>
              {data.ownTraffic ? (
                <div className="flex flex-col gap-1 text-[var(--text)]">
                  <div>观测次数：{data.ownTraffic.observation_count} 次</div>
                  <div>HTTP 方法：{data.ownTraffic.methods.join(" / ") || "未记录"}</div>
                  <div>
                    状态码分类：
                    {data.ownTraffic.status_classes
                      .map((cls) => `${cls} (${data.ownTraffic?.status_counts[cls] ?? 0})`)
                      .join(" · ") || "未记录"}
                  </div>
                  {data.ownTraffic.last_observed_at && (
                    <div className="text-[11px] text-[var(--muted)]">
                      最近观测：{formatTime(data.ownTraffic.last_observed_at)}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-[var(--muted)]">
                  无目标流量观测记录（无流量观测不代表未测或安全）。
                </div>
              )}
            </div>
          </>
        )}

        {data.kind === "finding" && (
          <>
            <div className="st-detail-section">
              <span className="st-detail-label">风险与验证状态</span>
              <div className="flex items-center gap-2">
                <span className={`st-sev-label sev-${data.severity}`}>{data.severity}</span>
                <span>{FINDING_VERIFY_LABELS[data.verifyStatus] ?? data.verifyStatus}</span>
              </div>
              {data.location && (
                <div className="text-[11px] text-[var(--muted)]">
                  脱敏位置：<code className="font-mono">{data.location}</code>
                </div>
              )}
            </div>
            {data.summary && (
              <div className="st-detail-section">
                <span className="st-detail-label">摘要</span>
                <div className="whitespace-pre-wrap text-[var(--text)]">{data.summary}</div>
              </div>
            )}
            {onOpenFinding && (
              <div>
                <button
                  type="button"
                  onClick={() => onOpenFinding(data.findingId)}
                  className="st-btn"
                >
                  打开完整发现详情
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

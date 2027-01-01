import { hasOpenPopup } from "../components/interactions/drawer-escape";
/**
 * #1698 暴露面树（Surface Tree）纯只读拓扑视图。
 *
 * 严格落实全部 6 项硬验收场景：
 * 1. 同项目细粒度权限分裂（有 tasks:read 无 findings:read）：保留覆盖树与流量观测，隐藏 Finding 节点/数量/连线，绝不显示「0 条发现」；
 * 2. 撤权与晚到响应竞态：请求代际 + AbortController，遇 401/403 或权限移除立即清空旧数据，晚到响应绝不恢复；
 * 3. 首屏脱敏与隔离：二次脱敏展示路径，严格按当前 canvasId / projectId 隔离；
 * 4. 五态保真：严格分别展示 未测 / 测试中 / 已测 / 受阻 / 已排除，绝不合并写成「全部已测」；
 * 5. 三类计数区分：明确展示 画布总数 / 筛选结果数 / 当前页条数；
 * 6. 主题、图标、键盘、拖拽让权与 prefers-reduced-motion 降级。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  useReactFlow,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { CoverageItemStatus, CoverageSurfaceKind } from "@deepsonar/shared-types";
import { Lock, TriangleAlert } from "kubai-icons-react";
import type { AuthMe, FindingSummary } from "../api";
import { useAuth } from "../auth";
import {
  isAbortError,
  isAuthRejectedError,
  resolveSurfacePermissions,
  surfaceTreeApi,
  type CanvasCoverageResponse,
  type CanvasSurfaceTrafficResponse,
} from "./surface-tree-api";
import {
  SURFACE_TARGET_KEY,
  applySurfaceFocus,
  buildSurfaceTreeModel,
  emptyCoverageSummary,
  readResearchMapMode,
  writeResearchMapMode,
  type ResearchMapMode,
  type SurfaceFindingsAccess,
  type SurfaceFlowData,
} from "./surface-tree-model";
import { ResearchMapModeBar, SURFACE_NODE_TYPES, SurfaceDetailDrawer } from "./SurfaceTreeNodes";
import { SurfaceTreeToolbar } from "./SurfaceTreeToolbar";
import "./surface-tree.css";

export { ResearchMapModeBar, readResearchMapMode, writeResearchMapMode, type ResearchMapMode };

const COVERAGE_PAGE_LIMIT = 50;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const handler = (event: MediaQueryListEvent) => setReduced(event.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
    return undefined;
  }, []);

  return reduced;
}

function SurfaceViewportFit({
  nodeCount,
  userMovedRef,
  fitRequestSeq,
  reduceMotion,
}: {
  nodeCount: number;
  userMovedRef: { current: boolean };
  fitRequestSeq: number;
  reduceMotion: boolean;
}) {
  const flow = useReactFlow();
  const lastFitSeqRef = useRef(fitRequestSeq);

  useEffect(() => {
    if (!nodeCount) return;
    const isExplicit = fitRequestSeq !== lastFitSeqRef.current;
    lastFitSeqRef.current = fitRequestSeq;
    if (!isExplicit && userMovedRef.current) return;
    const frame = requestAnimationFrame(() => {
      void flow.fitView({
        duration: reduceMotion ? 0 : 220,
        padding: 0.16,
        maxZoom: 1.15,
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitRequestSeq, flow, nodeCount, reduceMotion, userMovedRef]);

  return null;
}

export interface SurfaceTreeApiClient {
  getCoverage: typeof surfaceTreeApi.getCoverage;
  getSurfaceTraffic: typeof surfaceTreeApi.getSurfaceTraffic;
  listCanvasFindings: typeof surfaceTreeApi.listCanvasFindings;
}

export interface SurfaceTreeViewProps {
  canvasId: string;
  projectId?: string | null;
  taskTitle?: string;
  active?: boolean;
  onOpenFinding?: (findingId: string) => void;
  /** 仅用于单测覆盖 AuthContext（运行时默认读 useAuth().me） */
  authOverride?: AuthMe | null;
  /** 仅用于单测注入可控异步接口 */
  apiClient?: SurfaceTreeApiClient;
}

function useResolvedAuthMe(override?: AuthMe | null): AuthMe | null {
  try {
    const auth = useAuth();
    return override !== undefined ? override : auth.me;
  } catch {
    return override ?? null;
  }
}

export function SurfaceTreeView({
  canvasId,
  projectId,
  taskTitle = "任务目标",
  active = true,
  onOpenFinding,
  authOverride,
  apiClient = surfaceTreeApi,
}: SurfaceTreeViewProps) {
  const me = useResolvedAuthMe(authOverride);
  const permissions = useMemo(() => resolveSurfacePermissions(me), [me]);
  const permissionsRef = useRef(permissions);
  permissionsRef.current = permissions;

  const reduceMotion = usePrefersReducedMotion();

  // 筛选与分页状态
  const [statusFilter, setStatusFilter] = useState<CoverageItemStatus | "">("");
  const [kindFilter, setKindFilter] = useState<CoverageSurfaceKind | "">("");
  const [offset, setOffset] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [showTrafficOnly, setShowTrafficOnly] = useState(true);
  const [showFindings, setShowFindings] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  // 服务端数据与状态机
  const [coverageData, setCoverageData] = useState<CanvasCoverageResponse | null>(null);
  const [trafficData, setTrafficData] = useState<CanvasSurfaceTrafficResponse | null>(null);
  const [findings, setFindings] = useState<FindingSummary[]>([]);
  const [findingsTruncated, setFindingsTruncated] = useState(false);
  const [findingsAccess, setFindingsAccess] = useState<SurfaceFindingsAccess>(
    permissions.canReadFindings ? "allowed" : "forbidden",
  );
  const [loading, setLoading] = useState(false);
  const [accessDenied, setAccessDenied] = useState(!permissions.canReadTasks);
  const [accessDeniedMessage, setAccessDeniedMessage] = useState<string | null>(
    permissions.canReadTasks ? null : "当前凭据缺少任务读取权限，无法查看暴露面树。",
  );
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [findingsNetworkError, setFindingsNetworkError] = useState<string | null>(null);

  // 视图交互状态（焦点、折叠、详情抽屉、拖拽让权）
  const [focusId, setFocusId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [toggledKeys, setToggledKeys] = useState<Set<string>>(() => new Set());
  const [fitRequestSeq, setFitRequestSeq] = useState(0);

  const generationRef = useRef(0);
  const findingsGenRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const userMovedRef = useRef(false);

  const clearAllSensitiveData = useCallback((reason: string) => {
    abortControllerRef.current?.abort();
    generationRef.current += 1;
    findingsGenRef.current += 1;
    setCoverageData(null);
    setTrafficData(null);
    setFindings([]);
    setFindingsTruncated(false);
    setFindingsAccess("forbidden");
    setFocusId(null);
    setSelectedNodeId(null);
    setToggledKeys(new Set());
    setNetworkError(null);
    setFindingsNetworkError(null);
    setAccessDenied(true);
    setAccessDeniedMessage(reason);
    setLoading(false);
  }, []);

  const clearFindingsOnly = useCallback(() => {
    findingsGenRef.current += 1;
    setFindings([]);
    setFindingsTruncated(false);
    setFindingsAccess("forbidden");
    setFindingsNetworkError(null);
    setFocusId((prev) => (prev?.startsWith("finding:") ? null : prev));
    setSelectedNodeId((prev) => (prev?.startsWith("finding:") ? null : prev));
  }, []);

  // 切换任务画布时重置分页、折叠、焦点与拖拽状态
  useEffect(() => {
    userMovedRef.current = false;
    setOffset(0);
    setStatusFilter("");
    setKindFilter("");
    setSearchQuery("");
    setFocusId(null);
    setSelectedNodeId(null);
    setToggledKeys(new Set());
    setCoverageData(null);
    setTrafficData(null);
    setFindings([]);
    setFindingsTruncated(false);
    setNetworkError(null);
    setFindingsNetworkError(null);
  }, [canvasId, projectId]);

  // 权限变化即时清空受限状态（防止撤权瞬间旧内容停留）
  useEffect(() => {
    if (!permissions.canReadTasks) {
      clearAllSensitiveData("当前凭据缺少任务读取权限，已清空暴露面视图。");
      return;
    }
    setAccessDenied(false);
    setAccessDeniedMessage(null);
    if (!permissions.canReadFindings) {
      clearFindingsOnly();
    } else {
      setFindingsAccess("allowed");
    }
  }, [permissions.canReadTasks, permissions.canReadFindings, permissions.signature, clearAllSensitiveData, clearFindingsOnly]);

  // 核心加载效应：带请求代际与 AbortController
  useEffect(() => {
    if (!active || !canvasId) return;
    if (!permissions.canReadTasks) {
      clearAllSensitiveData("当前凭据缺少任务读取权限，已清空暴露面视图。");
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const gen = ++generationRef.current;
    const findingsGen = ++findingsGenRef.current;

    setLoading(true);
    setNetworkError(null);
    setFindingsNetworkError(null);

    const coveragePromise = apiClient.getCoverage(
      canvasId,
      {
        status: statusFilter || undefined,
        surface_kind: kindFilter || undefined,
        limit: COVERAGE_PAGE_LIMIT,
        offset,
      },
      controller.signal,
    );

    const trafficPromise = apiClient.getSurfaceTraffic(
      canvasId,
      { limit: 500 },
      controller.signal,
    );

    const canFetchFindings = permissions.canReadFindings;
    if (!canFetchFindings) {
      clearFindingsOnly();
    }

    const findingsPromise = canFetchFindings
      ? apiClient.listCanvasFindings(canvasId, controller.signal)
      : null;

    let corePending = 2;
    const finishCoreStep = () => {
      corePending -= 1;
      if (corePending <= 0 && !controller.signal.aborted && gen === generationRef.current) {
        setLoading(false);
      }
    };

    coveragePromise.then(
      (res) => {
        if (controller.signal.aborted || gen !== generationRef.current) return;
        if (!permissionsRef.current.canReadTasks) return;
        setCoverageData(res);
        setAccessDenied(false);
        setAccessDeniedMessage(null);
        finishCoreStep();
      },
      (err: unknown) => {
        if (isAbortError(err) || controller.signal.aborted || gen !== generationRef.current) return;
        if (isAuthRejectedError(err)) {
          clearAllSensitiveData("访问覆盖前沿被拒绝（权限不足或已撤权），已立即清空视图数据。");
          return;
        }
        setNetworkError(err instanceof Error ? err.message : "覆盖前沿加载失败");
        finishCoreStep();
      },
    );

    trafficPromise.then(
      (res) => {
        if (controller.signal.aborted || gen !== generationRef.current) return;
        if (!permissionsRef.current.canReadTasks) return;
        setTrafficData(res);
        finishCoreStep();
      },
      (err: unknown) => {
        if (isAbortError(err) || controller.signal.aborted || gen !== generationRef.current) return;
        if (isAuthRejectedError(err)) {
          clearAllSensitiveData("访问脱敏流量观测被拒绝（权限不足或已撤权），已立即清空视图数据。");
          return;
        }
        setNetworkError((prev) => prev ?? (err instanceof Error ? err.message : "流量观测加载失败"));
        finishCoreStep();
      },
    );

    if (findingsPromise) {
      findingsPromise.then(
        (res) => {
          if (
            controller.signal.aborted
            || gen !== generationRef.current
            || findingsGen !== findingsGenRef.current
            || !permissionsRef.current.canReadFindings
          ) {
            return;
          }
          setFindings(res.items);
          setFindingsTruncated(res.truncated);
          setFindingsAccess("allowed");
          setFindingsNetworkError(null);
        },
        (err: unknown) => {
          if (
            isAbortError(err)
            || controller.signal.aborted
            || gen !== generationRef.current
            || findingsGen !== findingsGenRef.current
          ) {
            return;
          }
          if (isAuthRejectedError(err)) {
            // 细粒度权限分裂：仅清空发现层，保留覆盖前沿与流量观测层
            clearFindingsOnly();
            return;
          }
          setFindingsAccess("unavailable");
          setFindingsNetworkError(err instanceof Error ? err.message : "发现关联加载失败");
        },
      );
    }

    return () => {
      controller.abort();
    };
  }, [
    active,
    apiClient,
    canvasId,
    clearAllSensitiveData,
    clearFindingsOnly,
    kindFilter,
    offset,
    permissions.canReadFindings,
    permissions.canReadTasks,
    permissions.signature,
    refreshTick,
    statusFilter,
  ]);

  // Escape 键清除焦点高亮与详情抽屉（顶层模态或已消费事件时让位）
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]') || hasOpenPopup(document)) return;
      setFocusId(null);
      setSelectedNodeId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);

  const effectiveSummary = coverageData?.summary ?? emptyCoverageSummary();

  const built = useMemo(
    () =>
      buildSurfaceTreeModel({
        canvasId,
        projectId,
        taskTitle,
        coverageItems: coverageData?.items ?? [],
        coverageSummary: effectiveSummary,
        trafficItems: trafficData?.items ?? [],
        trafficTotalObservations: trafficData?.total_observations,
        captureState: trafficData?.capture_state ?? null,
        findings,
        findingsAccess,
        showTrafficOnly,
        toggledKeys,
        searchQuery,
      }),
    [
      canvasId,
      coverageData?.items,
      effectiveSummary,
      findings,
      findingsAccess,
      projectId,
      searchQuery,
      showTrafficOnly,
      taskTitle,
      toggledKeys,
      trafficData?.capture_state,
      trafficData?.items,
      trafficData?.total_observations,
    ],
  );

  const flow = useMemo(
    () =>
      applySurfaceFocus(
        built,
        focusId,
        findingsAccess === "allowed" && showFindings,
        reduceMotion,
      ),
    [built, findingsAccess, focusId, reduceMotion, showFindings],
  );

  const selectedNode = useMemo(
    () => (selectedNodeId ? flow.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [flow.nodes, selectedNodeId],
  );

  const handleNodeClick = useCallback((_: unknown, node: Node<SurfaceFlowData>) => {
    const data = node.data;
    if (data.kind === "goal") {
      setToggledKeys((current) => {
        const next = new Set(current);
        if (next.has(SURFACE_TARGET_KEY)) next.delete(SURFACE_TARGET_KEY);
        else next.add(SURFACE_TARGET_KEY);
        return next;
      });
      setSelectedNodeId(node.id);
      return;
    }
    if (data.kind === "surface" && data.children > 0) {
      const key = data.treeKey;
      setToggledKeys((current) => {
        const next = new Set(current);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    }
    setFocusId((current) => (current === node.id && (data.kind !== "surface" || data.children === 0) ? null : node.id));
    setSelectedNodeId(node.id);
  }, []);

  const hasFilters = Boolean(statusFilter || kindFilter || searchQuery.trim());
  const clearFilters = useCallback(() => {
    setStatusFilter("");
    setKindFilter("");
    setSearchQuery("");
    setOffset(0);
  }, []);

  const hasAnyEffectiveData = Boolean(coverageData || trafficData);
  const canPrevPage = offset > 0;
  const canNextPage = Boolean(coverageData?.has_more);

  // 权限被拒绝态（已清空全部数据）
  if (accessDenied) {
    return (
      <div className="surface-tree-root" data-testid="surface-tree-root">
        <div className="st-empty-panel" role="alert" data-testid="surface-tree-access-denied">
          <Lock size={24} trigger="none" />
          <h3>无法访问暴露面树</h3>
          <p>{accessDeniedMessage ?? "当前凭据无权查看该任务的暴露面数据。"}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="surface-tree-root" data-testid="surface-tree-root">
      <SurfaceTreeToolbar
        coverageData={coverageData}
        trafficData={trafficData}
        effectiveSummary={effectiveSummary}
        statusFilter={statusFilter}
        kindFilter={kindFilter}
        searchQuery={searchQuery}
        showTrafficOnly={showTrafficOnly}
        showFindings={showFindings}
        findingsAccess={findingsAccess}
        findingsCount={findings.length}
        findingsTruncated={findingsTruncated}
        loading={loading}
        hasFilters={hasFilters}
        hasFocus={Boolean(focusId)}
        canPrevPage={canPrevPage}
        canNextPage={canNextPage}
        onToggleStatus={(status) => {
          setStatusFilter((prev) => (prev === status ? "" : status));
          setOffset(0);
        }}
        onKindChange={(kind) => {
          setKindFilter(kind);
          setOffset(0);
        }}
        onSearchChange={setSearchQuery}
        onToggleTrafficOnly={setShowTrafficOnly}
        onToggleFindings={setShowFindings}
        onPrevPage={() => setOffset((prev) => Math.max(0, prev - COVERAGE_PAGE_LIMIT))}
        onNextPage={() => setOffset((prev) => prev + COVERAGE_PAGE_LIMIT)}
        onClearFilters={clearFilters}
        onClearFocus={() => {
          setFocusId(null);
          setSelectedNodeId(null);
        }}
        onFitView={() => {
          userMovedRef.current = false;
          setFitRequestSeq((seq) => seq + 1);
        }}
        onRefresh={() => setRefreshTick((t) => t + 1)}
      />

      {/* 普通网络刷新失败提示（保留上一次有效结果） */}
      {networkError && hasAnyEffectiveData && (
        <div className="st-banner is-error" role="alert" data-testid="surface-tree-refresh-error">
          <span>刷新失败（已保留上次有效结果）：{networkError}</span>
          <button type="button" className="st-btn" onClick={() => setRefreshTick((t) => t + 1)}>
            重试
          </button>
        </div>
      )}

      {/* 权限分裂说明横幅 */}
      {findingsAccess === "forbidden" && (
        <div className="st-banner is-warn" role="status" data-testid="surface-findings-forbidden-banner">
          <span>
            当前凭据缺少发现读取权限，已隐藏右列发现节点、数量与关联连线；覆盖前沿与流量观测层不受影响。
          </span>
        </div>
      )}

      {findingsNetworkError && findingsAccess === "unavailable" && (
        <div className="st-banner is-warn" role="status">
          <span>发现关联加载失败：{findingsNetworkError}</span>
        </div>
      )}

      {/* 主拓扑画布或空态/首屏错误态 */}
      {networkError && !hasAnyEffectiveData ? (
        <div className="st-empty-panel" role="alert" data-testid="surface-tree-error">
          <TriangleAlert size={24} trigger="none" />
          <h3>暴露面树加载失败</h3>
          <p>{networkError}</p>
          <button type="button" className="st-btn" onClick={() => setRefreshTick((t) => t + 1)}>
            重试加载
          </button>
        </div>
      ) : loading && !hasAnyEffectiveData ? (
        <div className="st-empty-panel" role="status" data-testid="surface-tree-loading">
          <h3>正在加载暴露面树…</h3>
          <p>正在读取画布覆盖前沿与脱敏目标流量观测。</p>
        </div>
      ) : flow.nodes.length <= 1 ? (
        <div className="st-empty-panel" data-testid="surface-tree-empty">
          <h3>{hasFilters ? "当前筛选没有匹配的暴露面节点" : "暂无暴露面数据"}</h3>
          <p>
            {hasFilters
              ? "可以清空当前筛选条件或翻回上一页，查看本任务的其他覆盖前沿与流量观测路径。"
              : "当任务记录覆盖前沿条目或采集到脱敏目标流量后，暴露面树会按路径前缀自动汇总展示。"}
          </p>
          {hasFilters && (
            <button type="button" className="st-btn" onClick={clearFilters}>
              清空筛选
            </button>
          )}
        </div>
      ) : (
        <div className="st-stage" data-testid="surface-tree-stage">
          <ReactFlow
            nodes={flow.nodes}
            edges={flow.edges}
            nodeTypes={SURFACE_NODE_TYPES}
            minZoom={0.08}
            maxZoom={2}
            panOnScroll
            zoomOnScroll={false}
            zoomOnPinch
            nodesDraggable={false}
            nodesConnectable={false}
            onMoveStart={(event) => {
              if (event) userMovedRef.current = true;
            }}
            onNodeClick={handleNodeClick}
            onPaneClick={() => {
              setFocusId(null);
              setSelectedNodeId(null);
            }}
            proOptions={{ hideAttribution: true }}
          >
            <SurfaceViewportFit
              nodeCount={flow.nodes.length}
              userMovedRef={userMovedRef}
              fitRequestSeq={fitRequestSeq}
              reduceMotion={reduceMotion}
            />
            <Background
              variant={BackgroundVariant.Dots}
              gap={24}
              size={1.2}
              color="var(--deepsonar-canvas-grid-dot, var(--line-strong))"
            />
            <MiniMap pannable zoomable />
            <Controls showInteractive={false} position="bottom-right" />
            <Panel position="bottom-left">
              <div className="st-legend" data-glass="thin" aria-label="暴露面树图例">
                <span className="st-legend-item">
                  <span className="st-legend-swatch is-coverage" aria-hidden="true" />
                  覆盖前沿（规划分母）
                </span>
                <span className="st-legend-item">
                  <span className="st-legend-swatch is-traffic" aria-hidden="true" />
                  仅流量观测（只读·未定列）
                </span>
                {findingsAccess === "allowed" && (
                  <span className="st-legend-item">
                    <span className="st-legend-swatch is-finding" aria-hidden="true" />
                    关联发现
                  </span>
                )}
              </div>
            </Panel>
          </ReactFlow>

          {selectedNode && (
            <SurfaceDetailDrawer
              node={selectedNode}
              onClose={() => setSelectedNodeId(null)}
              onOpenFinding={onOpenFinding}
            />
          )}
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { api, type CanvasBroadcastPage, type CanvasData, type CanvasHumanMessagePage, type CanvasNode } from "../api";
import { isAbortError, startSequentialPolling } from "../polling";
import {
  applyCanvasDelta,
  CANVAS_SKELETON_REFRESH_MS,
  mergeHydratedCanvasData,
  mergeHydratedNodeData,
  shouldApplyCanvasDelta,
  shouldApplyCanvasSummary,
  shouldApplyHydratedNode,
  syncSelectedNode,
} from "../canvas-sync";

export const CANVAS_DELTA_POLL_MS = 3_000;
export const CANVAS_BROADCAST_POLL_MS = 3_000;
export const CANVAS_MESSAGE_POLL_MS = 3_000;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

export function shouldPollCanvasAuxiliary(active: boolean, documentHidden: boolean): boolean {
  return active && !documentHidden;
}

export function useCanvasSync({
  canvasId,
  active = true,
  canvasRootRef,
  focusNodeId,
  onData,
  onLoadError,
  retryKey = 0,
  onResetCanvas,
}: {
  canvasId: string;
  active?: boolean;
  canvasRootRef?: RefObject<HTMLDivElement | null>;
  focusNodeId?: string | null;
  onData?: (data: CanvasData) => void;
  onLoadError?: (error: string | null) => void;
  retryKey?: number;
  onResetCanvas?: () => void;
}) {
  const [data, setData] = useState<CanvasData | null>(null);
  const [selected, setSelected] = useState<CanvasNode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [broadcastPage, setBroadcastPage] = useState<CanvasBroadcastPage | null>(null);
  const [broadcastError, setBroadcastError] = useState<string | null>(null);
  const [messagePage, setMessagePage] = useState<CanvasHumanMessagePage | null>(null);
  const [messageError, setMessageError] = useState<string | null>(null);

  const hydratedNodesRef = useRef(new Map<string, CanvasNode>());
  const nodeRequestRef = useRef(0);
  const revisionRef = useRef("0");
  const syncGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const focusedNodeRef = useRef("");
  const activeRef = useRef(active);
  activeRef.current = active;
  const onResetCanvasRef = useRef(onResetCanvas);
  onResetCanvasRef.current = onResetCanvas;
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;
  const retrySummaryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearSelected = useCallback(() => {
    nodeRequestRef.current += 1;
    setSelected(null);
  }, []);

  const hydrateAndSelectNode = useCallback(
    (found: CanvasNode, mergeIntoGraph: boolean) => {
      setSelected(found);
      const requestId = ++nodeRequestRef.current;
      const requestGeneration = syncGenerationRef.current;
      const requestRevision = revisionRef.current;
      void api.canvasNode(canvasId, found.id).then((result) => {
        if (!result?.node?.id) return;
        if (!shouldApplyHydratedNode(
          requestGeneration,
          syncGenerationRef.current,
          requestRevision,
          revisionRef.current,
          requestId,
          nodeRequestRef.current,
        )) return;
        if (!mergeIntoGraph) {
          const hydrated = mergeHydratedNodeData(found, result.node);
          hydratedNodesRef.current.set(found.id, hydrated);
          setSelected(hydrated);
          return;
        }
        setData((before) => {
          if (!before) return before;
          if (!shouldApplyHydratedNode(
            requestGeneration,
            syncGenerationRef.current,
            requestRevision,
            revisionRef.current,
            requestId,
            nodeRequestRef.current,
          )) return before;
          const latest = before.nodes.find((item) => item.id === result.node.id);
          if (!latest) return before;
          const hydrated = mergeHydratedNodeData(latest, result.node);
          hydratedNodesRef.current.set(result.node.id, hydrated);
          const nodes = before.nodes.map((item) => item.id === result.node.id ? hydrated : item);
          const next = { ...before, nodes };
          setSelected(hydrated);
          return next;
        });
      }).catch(() => {
        // L0 summary remains usable when an optional L1 hydration races a deleted node.
      });
    },
    [canvasId],
  );

  useEffect(() => {
    if (!active || !selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      const canvasRoot = canvasRootRef?.current ?? null;
      // 详情抽屉的 Escape 仅消费属于本抽屉（aside）的事件；外部按钮聚焦不关闭抽屉也不抢占 Escape (#1601 / #1609)。
      if (canvasRoot && !canvasRoot.contains(target)) return;
      if (!target.closest("aside")) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      if (target.closest("input, textarea, select, [contenteditable=\"true\"], [role=\"dialog\"], [role=\"alertdialog\"], [role=\"listbox\"], [role=\"menu\"]")) return;
      event.preventDefault();
      clearSelected();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, canvasRootRef, clearSelected, selected]);

  useEffect(() => {
    if (!focusNodeId || !data) return;
    const found = data.nodes.find((node) => node.id === focusNodeId);
    if (!found) return;
    const focusKey = `${canvasId}:${focusNodeId}`;
    if (focusedNodeRef.current === focusKey) return;
    focusedNodeRef.current = focusKey;
    hydrateAndSelectNode(found, false);
  }, [canvasId, data, focusNodeId, hydrateAndSelectNode]);

  useEffect(() => {
    if (!focusNodeId) {
      focusedNodeRef.current = "";
    }
  }, [focusNodeId]);

  // Load L0 once, then apply durable revision-bounded deltas. A slow summary
  // refresh is retained only as a consistency fallback (for example after a
  // retention gap); normal active updates never retransmit the full body set.
  useEffect(() => {
    let alive = true;
    const generation = ++syncGenerationRef.current;
    const initController = new AbortController();
    const loadSummary = async (signal: AbortSignal) => {
      try {
        const summary = await api.canvasSummary(canvasId, signal);
        if (!alive || signal.aborted || generation !== syncGenerationRef.current) return;
        const responseRevision = summary.revision ?? summary.watermark ?? "0";
        if (!shouldApplyCanvasSummary(generation, syncGenerationRef.current, responseRevision, revisionRef.current)) return;
        const next = mergeHydratedCanvasData(summary, hydratedNodesRef.current);
        revisionRef.current = responseRevision;
        setData(next);
        setSelected((previous) => syncSelectedNode(next, previous, hydratedNodesRef.current));
        setError(null);
        onLoadErrorRef.current?.(null);
      } catch (e) {
        if (alive && !isAbortError(e, signal)) {
          const message = String(e);
          setError(message);
          onLoadErrorRef.current?.(message);
        }
      }
    };
    const loadDelta = async (signal: AbortSignal) => {
      const since = revisionRef.current;
      try {
        const delta = await api.canvasDelta(canvasId, since, signal);
        if (!alive || signal.aborted || !shouldApplyCanvasDelta(
          generation,
          syncGenerationRef.current,
          since,
          revisionRef.current,
          delta.upper_revision,
        )) return;
        setData((before) => {
          if (!before) return before;
          const next = applyCanvasDelta(before, delta, hydratedNodesRef.current);
          revisionRef.current = delta.upper_revision;
          if (next !== before) {
            setSelected((previous) => syncSelectedNode(next, previous, hydratedNodesRef.current));
          }
          return next;
        });
        setError(null);
      } catch (e) {
        if (isAbortError(e, signal)) return;
        const message = String(e);
        if (/CURSOR_GAP|DELTA_CHANGELOG_REQUIRED|-> 410/u.test(message)) {
          await loadSummary(signal);
          return;
        }
        if (alive) setError(message);
      }
    };
    setData(null);
    setError(null);
    onLoadErrorRef.current?.(null);
    clearSelected();
    focusedNodeRef.current = "";
    onResetCanvasRef.current?.();
    hydratedNodesRef.current.clear();
    revisionRef.current = "0";
    const deltaPoller = startSequentialPolling((signal) => loadDelta(signal), CANVAS_DELTA_POLL_MS, {
      immediate: false,
      pauseWhenHidden: true,
    });
    const summaryPoller = startSequentialPolling((signal) => loadSummary(signal), CANVAS_SKELETON_REFRESH_MS, {
      immediate: false,
      pauseWhenHidden: true,
    });
    retrySummaryRef.current = () => {
      if (!alive) return;
      setError(null);
      onLoadErrorRef.current?.(null);
      summaryPoller.trigger();
    };
    void loadSummary(initController.signal).then(() => {
      if (alive) deltaPoller.trigger();
    });
    return () => {
      alive = false;
      retrySummaryRef.current = null;
      syncGenerationRef.current += 1;
      initController.abort();
      deltaPoller.stop();
      summaryPoller.stop();
    };
  }, [canvasId, clearSelected, onData]);

  useEffect(() => {
    if (retryKey > 0) retrySummaryRef.current?.();
  }, [retryKey]);

  useEffect(() => {
    setBroadcastPage(null);
    setBroadcastError(null);
    setMessagePage(null);
    setMessageError(null);
  }, [canvasId]);

  // 广播账本独立于 topology delta 轮询；仅在画布活跃且页面可见时轮询。
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const generation = syncGenerationRef.current;
    const stop = startSequentialPolling(async (signal) => {
      try {
        const next = await api.canvasBroadcasts(canvasId, 500, signal);
        if (!alive || !mountedRef.current || signal.aborted || generation !== syncGenerationRef.current) return;
        setBroadcastPage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        setBroadcastError(null);
      } catch (cause) {
        if (!alive || !mountedRef.current || isAbortError(cause, signal) || generation !== syncGenerationRef.current) return;
        setBroadcastError(String(cause));
      }
    }, CANVAS_BROADCAST_POLL_MS, {
      pauseWhenHidden: true,
      shouldRun: () => shouldPollCanvasAuxiliary(activeRef.current, isDocumentHidden()),
    });
    return () => {
      alive = false;
      stop();
    };
  }, [canvasId, active]);

  // 人工消息账本与 topology/broadcast 各自轮询；仅在画布活跃且页面可见时轮询。
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const generation = syncGenerationRef.current;
    const stop = startSequentialPolling(async (signal) => {
      try {
        const next = await api.canvasMessages(canvasId, 100, signal);
        if (!alive || !mountedRef.current || signal.aborted || generation !== syncGenerationRef.current) return;
        setMessagePage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        setMessageError(null);
      } catch (cause) {
        if (!alive || !mountedRef.current || isAbortError(cause, signal) || generation !== syncGenerationRef.current) return;
        setMessageError(String(cause));
      }
    }, CANVAS_MESSAGE_POLL_MS, {
      pauseWhenHidden: true,
      shouldRun: () => shouldPollCanvasAuxiliary(activeRef.current, isDocumentHidden()),
    });
    return () => {
      alive = false;
      stop();
    };
  }, [canvasId, active]);

  useEffect(() => {
    if (data && data.canvas_id === canvasId) onData?.(data);
  }, [canvasId, data, onData]);

  return {
    data,
    selected,
    setSelected,
    clearSelected,
    hydrateAndSelectNode,
    error,
    broadcastPage,
    broadcastError,
    messagePage,
    messageError,
  };
}

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type CanvasBroadcastPage, type CanvasData, type CanvasHumanMessagePage, type CanvasNode } from "../api";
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
  focusNodeId,
  onData,
  onResetCanvas,
}: {
  canvasId: string;
  active?: boolean;
  focusNodeId?: string | null;
  onData?: (data: CanvasData) => void;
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
  const deltaInFlightRef = useRef<number | null>(null);
  const summaryInFlightRef = useRef<number | null>(null);
  const broadcastInFlightRef = useRef<number | null>(null);
  const messageInFlightRef = useRef<number | null>(null);
  const focusedNodeRef = useRef("");
  const activeRef = useRef(active);
  activeRef.current = active;
  const onResetCanvasRef = useRef(onResetCanvas);
  onResetCanvasRef.current = onResetCanvas;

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
    if (!selected) return;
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
      if (target?.closest("input, textarea, select, [contenteditable=\"true\"]")) return;
      clearSelected();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clearSelected, selected]);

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
    summaryInFlightRef.current = null;
    deltaInFlightRef.current = null;
    const loadSummary = async () => {
      if (summaryInFlightRef.current === generation) return;
      summaryInFlightRef.current = generation;
      try {
        const summary = await api.canvasSummary(canvasId);
        if (!alive || generation !== syncGenerationRef.current) return;
        const responseRevision = summary.revision ?? summary.watermark ?? "0";
        if (!shouldApplyCanvasSummary(generation, syncGenerationRef.current, responseRevision, revisionRef.current)) return;
        const next = mergeHydratedCanvasData(summary, hydratedNodesRef.current);
        revisionRef.current = responseRevision;
        setData(next);
        setSelected((previous) => syncSelectedNode(next, previous, hydratedNodesRef.current));
        setError(null);
      } catch (e) {
        if (alive) setError(String(e));
      } finally {
        if (summaryInFlightRef.current === generation) summaryInFlightRef.current = null;
      }
    };
    const loadDelta = async () => {
      if (deltaInFlightRef.current === generation) return;
      deltaInFlightRef.current = generation;
      const since = revisionRef.current;
      try {
        const delta = await api.canvasDelta(canvasId, since);
        if (!alive || !shouldApplyCanvasDelta(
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
        const message = String(e);
        if (/CURSOR_GAP|DELTA_CHANGELOG_REQUIRED|-> 410/u.test(message)) {
          await loadSummary();
          return;
        }
        if (alive) setError(message);
      } finally {
        if (deltaInFlightRef.current === generation) deltaInFlightRef.current = null;
      }
    };
    setData(null);
    clearSelected();
    focusedNodeRef.current = "";
    onResetCanvasRef.current?.();
    hydratedNodesRef.current.clear();
    revisionRef.current = "0";
    void loadSummary().then(() => {
      if (alive) void loadDelta();
    });
    const deltaTimer = setInterval(() => {
      if (!isDocumentHidden()) void loadDelta();
    }, CANVAS_DELTA_POLL_MS);
    const summaryTimer = setInterval(() => {
      if (!isDocumentHidden()) void loadSummary();
    }, CANVAS_SKELETON_REFRESH_MS);
    const onVisibility = () => {
      if (!isDocumentHidden()) void loadDelta();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      alive = false;
      syncGenerationRef.current += 1;
      clearInterval(deltaTimer);
      clearInterval(summaryTimer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [canvasId, clearSelected, onData]);

  // 广播账本独立于 topology delta 轮询；仅在画布活跃且页面可见时轮询。
  useEffect(() => {
    let alive = true;
    const generation = syncGenerationRef.current;
    broadcastInFlightRef.current = null;
    const loadBroadcasts = async () => {
      if (broadcastInFlightRef.current === generation) return;
      broadcastInFlightRef.current = generation;
      try {
        const next = await api.canvasBroadcasts(canvasId);
        if (!alive || generation !== syncGenerationRef.current) return;
        setBroadcastPage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        setBroadcastError(null);
      } catch (cause) {
        if (alive) setBroadcastError(String(cause));
      } finally {
        if (broadcastInFlightRef.current === generation) broadcastInFlightRef.current = null;
      }
    };
    setBroadcastPage(null);
    setBroadcastError(null);
    if (!isDocumentHidden()) {
      void loadBroadcasts();
    }
    const timer = setInterval(() => {
      if (shouldPollCanvasAuxiliary(activeRef.current, isDocumentHidden())) {
        void loadBroadcasts();
      }
    }, CANVAS_BROADCAST_POLL_MS);
    const onVisibility = () => {
      if (shouldPollCanvasAuxiliary(activeRef.current, isDocumentHidden())) {
        void loadBroadcasts();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      alive = false;
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [canvasId]);

  // 人工消息账本与 topology/broadcast 各自轮询；仅在画布活跃且页面可见时轮询。
  useEffect(() => {
    let alive = true;
    const generation = syncGenerationRef.current;
    messageInFlightRef.current = null;
    const loadMessages = async () => {
      if (messageInFlightRef.current === generation) return;
      messageInFlightRef.current = generation;
      try {
        const next = await api.canvasMessages(canvasId, 100);
        if (!alive || generation !== syncGenerationRef.current) return;
        setMessagePage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        setMessageError(null);
      } catch (cause) {
        if (alive) setMessageError(String(cause));
      } finally {
        if (messageInFlightRef.current === generation) messageInFlightRef.current = null;
      }
    };
    setMessagePage(null);
    setMessageError(null);
    if (!isDocumentHidden()) {
      void loadMessages();
    }
    const timer = setInterval(() => {
      if (shouldPollCanvasAuxiliary(activeRef.current, isDocumentHidden())) {
        void loadMessages();
      }
    }, CANVAS_MESSAGE_POLL_MS);
    const onVisibility = () => {
      if (shouldPollCanvasAuxiliary(activeRef.current, isDocumentHidden())) {
        void loadMessages();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      alive = false;
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [canvasId]);

  // 从非画布 Tab 切回过程画布时，立即刷新广播与人工消息账本，避免最多 3 秒空态延迟。
  useEffect(() => {
    if (!active || isDocumentHidden()) return;
    let alive = true;
    const generation = syncGenerationRef.current;
    if (broadcastInFlightRef.current !== generation) {
      broadcastInFlightRef.current = generation;
      void api.canvasBroadcasts(canvasId)
        .then((next) => {
          if (!alive || generation !== syncGenerationRef.current) return;
          setBroadcastPage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
          setBroadcastError(null);
        })
        .catch((cause) => {
          if (alive) setBroadcastError(String(cause));
        })
        .finally(() => {
          if (broadcastInFlightRef.current === generation) broadcastInFlightRef.current = null;
        });
    }
    if (messageInFlightRef.current !== generation) {
      messageInFlightRef.current = generation;
      void api.canvasMessages(canvasId, 100)
        .then((next) => {
          if (!alive || generation !== syncGenerationRef.current) return;
          setMessagePage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
          setMessageError(null);
        })
        .catch((cause) => {
          if (alive) setMessageError(String(cause));
        })
        .finally(() => {
          if (messageInFlightRef.current === generation) messageInFlightRef.current = null;
        });
    }
    return () => {
      alive = false;
    };
  }, [active, canvasId]);

  useEffect(() => {
    if (data) onData?.(data);
  }, [data, onData]);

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

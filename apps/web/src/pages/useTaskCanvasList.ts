import { useCallback, useEffect, useState, type SetStateAction } from "react";
import { api, type CanvasSummary, type ListTimeRange } from "../api";

type ListStatus = "active" | "archived" | "knowledge_history";
type ListResult = {
  projectId: string;
  status: ListStatus;
  range?: ListTimeRange;
  canvases: CanvasSummary[] | null;
  error: string | null;
};
const EMPTY_CANVASES: CanvasSummary[] = [];

export function useTaskCanvasList(projectId: string | undefined, status: ListStatus, range?: ListTimeRange) {
  const [result, setResult] = useState<ListResult | null>(null);
  const current = result && result.projectId === projectId && result.status === status && result.range === range ? result : null;

  useEffect(() => {
    if (!projectId) return;
    let stop = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const canvases = await api.canvases(projectId, { status, range });
        if (!stop) setResult({ projectId, status, range, canvases, error: null });
      } catch (error) {
        if (!stop) setResult(previous => ({
          projectId, status, range, error: String(error),
          canvases: previous?.projectId === projectId && previous.status === status && previous.range === range ? previous.canvases : null,
        }));
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 5000);
    return () => { stop = true; clearInterval(timer); };
  }, [projectId, status, range]);

  // An action started in another list must not update the current list on completion.
  const setCanvases = useCallback((update: SetStateAction<CanvasSummary[]>) => {
    setResult(previous => {
      if (!previous || previous.projectId !== projectId || previous.status !== status || previous.range !== range || !previous.canvases) return previous;
      return { ...previous, canvases: typeof update === "function" ? update(previous.canvases) : update };
    });
  }, [projectId, status, range]);

  return {
    canvases: current?.canvases ?? EMPTY_CANVASES,
    hasData: current?.canvases != null,
    loading: current === null,
    error: current?.error ?? null,
    setCanvases,
  };
}

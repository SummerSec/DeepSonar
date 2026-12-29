import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { api, type CanvasSummary, type ListTimeRange } from "../api";
import { isAbortError, startSequentialPolling } from "../polling";
import { isTaskListAccessDeniedError, type TaskListStatus } from "../task-running-summary";

type ListResult = {
  projectId: string;
  status: TaskListStatus;
  range?: ListTimeRange;
  canvases: CanvasSummary[] | null;
  lastSuccessAt: string | null;
  error: string | null;
  accessDenied: boolean;
};

const EMPTY_CANVASES: CanvasSummary[] = [];

function sameTimeRange(left?: ListTimeRange, right?: ListTimeRange): boolean {
  return left?.time_from === right?.time_from && left?.time_before === right?.time_before;
}

export function useTaskCanvasList(projectId: string | undefined, status: TaskListStatus, range?: ListTimeRange) {
  const [result, setResult] = useState<ListResult | null>(null);
  const current = result?.projectId === projectId
    && result?.status === status
    && sameTimeRange(result.range, range)
    ? result
    : null;
  const reloadRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!projectId) {
      reloadRef.current = () => {};
      return;
    }
    let stop = false;
    const poller = startSequentialPolling(async (signal) => {
      try {
        const canvases = await api.canvases(projectId, { status, range }, signal);
        if (!stop && !signal.aborted) {
          setResult({
            projectId,
            status,
            range,
            canvases,
            lastSuccessAt: new Date().toISOString(),
            error: null,
            accessDenied: false,
          });
        }
      } catch (error) {
        if (!stop && !isAbortError(error, signal)) {
          const denied = isTaskListAccessDeniedError(error);
          const errorMessage = error instanceof Error ? error.message : String(error);
          setResult((previous) => {
            const sameScope = previous?.projectId === projectId
              && previous.status === status
              && sameTimeRange(previous.range, range);
            // 失去权限或鉴权失效时立即清空曾可见的数据，防止越权残留。
            const retainPrevious = !denied && sameScope && previous.canvases !== null;
            return {
              projectId,
              status,
              range,
              error: errorMessage,
              accessDenied: denied,
              canvases: retainPrevious ? previous.canvases : null,
              lastSuccessAt: retainPrevious ? previous.lastSuccessAt : null,
            };
          });
        }
      }
    }, 5_000, { pauseWhenHidden: true });
    reloadRef.current = () => {
      poller.trigger();
    };
    return () => {
      stop = true;
      reloadRef.current = () => {};
      poller.stop();
    };
  }, [projectId, status, range]);

  // An action started in another list must not update the current list on completion.
  const setCanvases = useCallback((update: SetStateAction<CanvasSummary[]>) => {
    setResult((previous) => {
      if (
        previous?.projectId !== projectId
        || previous?.status !== status
        || !sameTimeRange(previous?.range, range)
        || !previous.canvases
      ) {
        return previous;
      }
      return { ...previous, canvases: typeof update === "function" ? update(previous.canvases) : update };
    });
  }, [projectId, status, range]);

  const reload = useCallback(() => {
    reloadRef.current();
  }, []);

  return {
    canvases: current?.canvases ?? EMPTY_CANVASES,
    hasData: current?.canvases != null,
    loading: current === null,
    error: current?.error ?? null,
    accessDenied: current?.accessDenied ?? false,
    lastSuccessAt: current?.lastSuccessAt ?? null,
    setCanvases,
    reload,
  };
}

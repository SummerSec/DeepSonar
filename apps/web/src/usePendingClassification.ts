import { useEffect, useEffectEvent, useState } from "react";

// 覆盖正常补算和一次维护重试。离开当前目录或进入编辑时停止，不在后台反复拉取。
const delays = [1500, 5000, 30000];

export function usePendingClassification(active: boolean, check: (signal: AbortSignal) => Promise<void>) {
  const read = useEffectEvent(check);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    setPaused(false);
    if (!active) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let running = false;
    let next = 0;
    function schedule() {
      window.clearTimeout(timer);
      if (controller.signal.aborted || running) return;
      if (next === delays.length) { setPaused(true); return; }
      if (!document.hidden) timer = window.setTimeout(run, delays[next]);
    }
    async function run() {
      if (controller.signal.aborted || document.hidden) return;
      running = true;
      next++;
      try { await read(controller.signal); }
      finally { running = false; schedule(); }
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
      controller.abort();
    };
  }, [active]);
  return active && paused;
}

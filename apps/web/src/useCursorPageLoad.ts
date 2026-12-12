import { useLayoutEffect, useRef, useState } from "react";

export function useCursorPageLoad(scope: string) {
  const pending = useRef<symbol | null>(null);
  const [loading, setLoading] = useState(false);
  useLayoutEffect(() => {
    setLoading(false);
    return () => { pending.current = null; };
  }, [scope]);

  const run = async (load: (isCurrent: () => boolean) => Promise<unknown>) => {
    if (pending.current) return;
    const request = Symbol();
    pending.current = request;
    const isCurrent = () => pending.current === request;
    setLoading(true);
    try {
      await load(isCurrent);
    } finally {
      if (isCurrent()) {
        pending.current = null;
        setLoading(false);
      }
    }
  };
  return { loading, run };
}

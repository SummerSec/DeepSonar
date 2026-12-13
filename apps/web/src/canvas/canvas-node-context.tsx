import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";

export type CanvasNodeActions = {
  expandNode: (id: string) => void;
  collapseNode: (id: string) => void;
  revealMoreChildren: (id: string) => void;
  expandCluster?: (clusterId: string) => void;
};

const CanvasNodeActionsContext = createContext<CanvasNodeActions | null>(null);

/**
 * 提供引用永久稳定的节点操作派发器，避免每个节点 data 中塞入新闭包破坏 React.memo。
 */
export function CanvasNodeActionsProvider({
  actions,
  children,
}: {
  actions: CanvasNodeActions;
  children: ReactNode;
}) {
  const latestRef = useRef(actions);
  latestRef.current = actions;
  const stableActions = useMemo<CanvasNodeActions>(
    () => ({
      expandNode: (id: string) => latestRef.current.expandNode(id),
      collapseNode: (id: string) => latestRef.current.collapseNode(id),
      revealMoreChildren: (id: string) => latestRef.current.revealMoreChildren(id),
      expandCluster: (clusterId: string) => latestRef.current.expandCluster?.(clusterId),
    }),
    [],
  );
  return (
    <CanvasNodeActionsContext.Provider value={stableActions}>
      {children}
    </CanvasNodeActionsContext.Provider>
  );
}

export function useCanvasNodeActions(): CanvasNodeActions | null {
  return useContext(CanvasNodeActionsContext);
}

export type CanvasLod = "macro" | "medium" | "detail";

/** 缩放低于该值时切换为宏观态，只保留高可读标题、类型色条与核心状态。 */
export const LOD_MACRO_MAX_ZOOM = 0.45;
/** 缩放低于该值时切换为摘要态，隐藏底栏与次要微徽章。 */
export const LOD_MEDIUM_MAX_ZOOM = 0.8;

export function resolveCanvasLod(zoom: number): CanvasLod {
  if (!Number.isFinite(zoom) || zoom <= 0) return "detail";
  if (zoom < LOD_MACRO_MAX_ZOOM) return "macro";
  if (zoom < LOD_MEDIUM_MAX_ZOOM) return "medium";
  return "detail";
}

type LodTarget = {
  getAttribute?: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  closest?: (selector: string) => LodTarget | null;
};

/**
 * 仅在缩放跨档位时写入 `data-lod` 属性，配合 CSS 控制节点信息密度，零 React 重渲染。
 */
export function applyCanvasLodAttr(
  pane: LodTarget | null | undefined,
  zoom: number,
): CanvasLod {
  const lod = resolveCanvasLod(zoom);
  if (!pane) return lod;
  const target = pane.closest?.(".react-flow") ?? pane;
  if (target.getAttribute?.("data-lod") !== lod) {
    target.setAttribute("data-lod", lod);
  }
  return lod;
}

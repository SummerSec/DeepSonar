import { useCallback, useState, type RefObject } from "react";
import { getNodesBounds, getViewportForBounds, type Node } from "@xyflow/react";
import { toPng } from "html-to-image";

export function useCanvasExportImage({
  canvasId,
  canvasRootRef,
  visibleNodes,
}: {
  canvasId: string;
  canvasRootRef: RefObject<HTMLDivElement | null>;
  visibleNodes: Node[];
}) {
  const [exportingImage, setExportingImage] = useState(false);
  const [exportImageError, setExportImageError] = useState<string | null>(null);

  const exportCanvasImage = useCallback(async () => {
    if (exportingImage || visibleNodes.length === 0) return;
    const viewport = canvasRootRef.current?.querySelector<HTMLElement>(".react-flow__viewport");
    const flow = canvasRootRef.current?.querySelector<HTMLElement>(".react-flow");
    if (!viewport || !flow) {
      setExportImageError("画布尚未准备好");
      return;
    }
    setExportingImage(true);
    setExportImageError(null);
    try {
      const bounds = getNodesBounds(visibleNodes);
      const imageWidth = Math.min(4096, Math.max(1600, Math.ceil(bounds.width + 240)));
      const imageHeight = Math.min(4096, Math.max(900, Math.ceil(bounds.height + 240)));
      const exportViewport = getViewportForBounds(bounds, imageWidth, imageHeight, 0.2, 1.5, 0.08);
      const dataUrl = await toPng(viewport, {
        backgroundColor: getComputedStyle(flow).backgroundColor || "#080a0b",
        cacheBust: true,
        height: imageHeight,
        pixelRatio: 1,
        style: {
          height: `${imageHeight}px`,
          transform: `translate(${exportViewport.x}px, ${exportViewport.y}px) scale(${exportViewport.zoom})`,
          width: `${imageWidth}px`,
        },
        width: imageWidth,
      });
      const link = document.createElement("a");
      link.download = `deepsonar-canvas-${canvasId.slice(0, 8)}.png`;
      link.href = dataUrl;
      link.click();
    } catch (cause) {
      setExportImageError(`导出失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setExportingImage(false);
    }
  }, [canvasId, canvasRootRef, exportingImage, visibleNodes]);

  return { exportingImage, exportImageError, exportCanvasImage };
}

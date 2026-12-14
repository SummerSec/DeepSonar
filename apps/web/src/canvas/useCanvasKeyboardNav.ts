import { useEffect, useRef, type RefObject } from "react";
import type { Edge, Node } from "@xyflow/react";
import { resolveTreeNavTarget, type TreeNavDirection } from "./canvas-navigation";

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === "function") {
    return Boolean(el.closest('[contenteditable="true"], [role="combobox"], [role="textbox"]'));
  }
  return false;
}

export function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== "function") return false;
  return Boolean(
    el.closest(
      "button, a, [role='button'], [role='menuitem'], [role='option'], .canvas-filter-panel, .canvas-ledger-stack, .canvas-nav-bar",
    ),
  );
}

const OVERLAY_OR_DRAWER_SELECTOR =
  ".canvas-filter-panel, .canvas-ledger-stack, .canvas-nav-bar, .canvas-legend-panel, .react-flow__controls, [role='dialog'], [role='alertdialog'], [role='listbox'], [role='menu'], aside";

const MODAL_OR_POPUP_SELECTOR =
  "[role='dialog'], [role='alertdialog'], [role='listbox'], [role='menu']";

export function isInsideOverlayPanel(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== "function") return false;
  return Boolean(el.closest(OVERLAY_OR_DRAWER_SELECTOR));
}

export function isInsideModalOrPopup(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== "function") return false;
  return Boolean(el.closest(MODAL_OR_POPUP_SELECTOR));
}

/**
 * 判断键盘事件是否发生在「聚焦的画布导图交互区」内：
 * - 必须位于 canvasRoot 之内（不抢占画布外围页面导航、顶栏按钮或挂载在 body 上的弹层）；
 * - 排除详情抽屉（aside）、筛选/账本/图例面板、Controls 与任意 dialog/listbox/menu。
 */
export function isTargetInCanvasGraphRegion(
  target: EventTarget | null,
  canvasRoot: HTMLElement | null,
): boolean {
  if (!canvasRoot || !target || typeof target !== "object") return false;
  const node = target as globalThis.Node;
  if (typeof canvasRoot.contains === "function" && !canvasRoot.contains(node)) return false;
  if (isInsideOverlayPanel(target)) return false;
  return true;
}

function focusedCanvasNodeId(target: EventTarget | null): string | null {
  if (!target || typeof target !== "object") return null;
  const el = target as { closest?: (selector: string) => Element | null };
  if (typeof el.closest !== "function") return null;
  return el.closest(".react-flow__node")?.getAttribute("data-id") || null;
}

const ARROW_TO_DIR: Record<string, TreeNavDirection> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export function useCanvasKeyboardNav({
  active,
  canvasRootRef,
  currentNodeId,
  visibleNodes,
  visibleEdges,
  onNavigateNode,
  onToggleExpandNode,
  onOpenNode,
  onFitAll,
  onCenterCurrent,
  onFocusSearch,
  onEscape,
}: {
  active: boolean;
  canvasRootRef?: RefObject<HTMLDivElement | null>;
  currentNodeId: string | null;
  visibleNodes: readonly Node[];
  visibleEdges: readonly Edge[];
  onNavigateNode: (nodeId: string) => void;
  onToggleExpandNode: (nodeId: string) => void;
  onOpenNode: (nodeId: string) => void;
  onFitAll: () => void;
  onCenterCurrent: () => void;
  onFocusSearch: () => void;
  onEscape: () => void;
}) {
  const stateRef = useRef({
    currentNodeId,
    visibleNodes,
    visibleEdges,
    onNavigateNode,
    onToggleExpandNode,
    onOpenNode,
    onFitAll,
    onCenterCurrent,
    onFocusSearch,
    onEscape,
  });
  stateRef.current = {
    currentNodeId,
    visibleNodes,
    visibleEdges,
    onNavigateNode,
    onToggleExpandNode,
    onOpenNode,
    onFitAll,
    onCenterCurrent,
    onFocusSearch,
    onEscape,
  };

  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    let spaceDown = false;
    let spaceDragged = false;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const s = stateRef.current;
      const canvasRoot = canvasRootRef?.current ?? null;
      const inCanvasRoot = !canvasRoot || (
        event.target !== null
        && typeof event.target === "object"
        && typeof canvasRoot.contains === "function"
        && canvasRoot.contains(event.target as globalThis.Node)
      );

      if (event.key === "Escape") {
        // 先尊重已消费事件、编辑框、弹层与下拉菜单；焦点在画布之外时不干预 (#1601 / #1609)。
        if (!inCanvasRoot) return;
        if (isEditableEventTarget(event.target) || isInsideModalOrPopup(event.target)) return;
        if (document.querySelector('[role="listbox"], [role="dialog"], [role="alertdialog"]')) return;
        // 详情抽屉内的 Escape 仅交由详情抽屉自身关闭逻辑，不连带关闭画布上一层。
        const el = event.target as { closest?: (selector: string) => unknown } | null;
        if (el && typeof el.closest === "function" && el.closest("aside")) return;
        event.preventDefault();
        s.onEscape();
        return;
      }

      if (isEditableEventTarget(event.target)) return;
      if (canvasRoot) {
        if (!isTargetInCanvasGraphRegion(event.target, canvasRoot)) return;
      } else if (isInsideOverlayPanel(event.target)) {
        return;
      }

      if (event.key === "/" && !event.shiftKey) {
        event.preventDefault();
        s.onFocusSearch();
        return;
      }

      if (
        (event.shiftKey && (event.code === "Digit1" || event.key === "!")) ||
        (!event.shiftKey && event.key === "0")
      ) {
        event.preventDefault();
        s.onFitAll();
        return;
      }

      if (!event.shiftKey && (event.key === "f" || event.key === "F")) {
        event.preventDefault();
        s.onCenterCurrent();
        return;
      }

      const anchorNodeId = focusedCanvasNodeId(event.target) ?? s.currentNodeId;
      const direction = ARROW_TO_DIR[event.key];
      if (direction) {
        const targetId = resolveTreeNavTarget(anchorNodeId, direction, s.visibleNodes, s.visibleEdges);
        if (targetId) {
          event.preventDefault();
          s.onNavigateNode(targetId);
        }
        return;
      }

      if (event.key === "Enter" && !isInteractiveControlTarget(event.target)) {
        if (anchorNodeId) {
          event.preventDefault();
          s.onOpenNode(anchorNodeId);
        }
        return;
      }

      if ((event.key === " " || event.code === "Space") && !isInteractiveControlTarget(event.target)) {
        event.preventDefault();
        if (!event.repeat) {
          spaceDown = true;
          spaceDragged = false;
        }
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (spaceDown && event.buttons > 0) spaceDragged = true;
    };

    const onWheel = () => {
      if (spaceDown) spaceDragged = true;
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== " " && event.code !== "Space") return;
      const shouldToggle = spaceDown && !spaceDragged;
      spaceDown = false;
      spaceDragged = false;
      const s = stateRef.current;
      const canvasRoot = canvasRootRef?.current ?? null;
      const inRegion = canvasRoot
        ? isTargetInCanvasGraphRegion(event.target, canvasRoot)
        : !isInsideOverlayPanel(event.target);
      const toggleNodeId = focusedCanvasNodeId(event.target) ?? s.currentNodeId;
      if (
        shouldToggle
        && toggleNodeId
        && inRegion
        && !isEditableEventTarget(event.target)
        && !isInteractiveControlTarget(event.target)
      ) {
        s.onToggleExpandNode(toggleNodeId);
      }
    };

    const onBlur = () => {
      spaceDown = false;
      spaceDragged = false;
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("blur", onBlur);
    };
  }, [active, canvasRootRef]);
}

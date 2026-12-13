import { useEffect, useRef } from "react";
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

function isInsideOverlayPanel(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== "function") return false;
  return Boolean(
    el.closest(".canvas-filter-panel, .canvas-ledger-stack, [role='dialog'], [role='listbox'], aside"),
  );
}

const ARROW_TO_DIR: Record<string, TreeNavDirection> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export function useCanvasKeyboardNav({
  active,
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
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const s = stateRef.current;

      if (event.key === "Escape") {
        // 下拉菜单开启时优先交给菜单自身关闭，避免连带退出画布焦点
        if (document.querySelector('[role="listbox"]')) return;
        s.onEscape();
        return;
      }

      if (isEditableEventTarget(event.target)) return;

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

      const direction = ARROW_TO_DIR[event.key];
      if (direction) {
        if (isInsideOverlayPanel(event.target)) return;
        const targetId = resolveTreeNavTarget(s.currentNodeId, direction, s.visibleNodes, s.visibleEdges);
        if (targetId) {
          event.preventDefault();
          s.onNavigateNode(targetId);
        }
        return;
      }

      if (event.key === "Enter" && !isInteractiveControlTarget(event.target)) {
        if (s.currentNodeId) {
          event.preventDefault();
          s.onOpenNode(s.currentNodeId);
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
      if (shouldToggle && s.currentNodeId && !isEditableEventTarget(event.target) && !isInteractiveControlTarget(event.target)) {
        s.onToggleExpandNode(s.currentNodeId);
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
  }, [active]);
}

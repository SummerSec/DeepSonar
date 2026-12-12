export const EFFECTS = { auto: "自适应", strong: "强", balanced: "均衡", weak: "弱" } as const;
export const EFFECT_ORDER = ["auto", "strong", "balanced", "weak"] as const;
export type Effect = keyof typeof EFFECTS;
const key = "deepsonar:material";

export function nextEffect(mode: Effect): Effect {
  return EFFECT_ORDER[(EFFECT_ORDER.indexOf(mode) + 1) % EFFECT_ORDER.length];
}

export function readEffect(): Effect {
  const saved = localStorage.getItem(key);
  return Object.keys(EFFECTS).find((mode): mode is Effect => mode === saved) ?? "auto";
}

// 浏览器只提供粗略的资源提示，不据此推断实际帧率。
export function resolveEffect(mode: Effect, cores: number, blur: boolean) {
  if (!blur) return "weak";
  if (mode !== "auto") return mode;
  if (!Number.isFinite(cores) || cores <= 4) return "weak";
  return cores >= 8 ? "strong" : "balanced";
}

export function applyEffect(mode: Effect) {
  document.documentElement.dataset.effect = resolveEffect(mode, navigator.hardwareConcurrency,
    CSS.supports("backdrop-filter", "blur(1px)") || CSS.supports("-webkit-backdrop-filter", "blur(1px)"));
}

export function chooseEffect(mode: Effect) {
  localStorage.setItem(key, mode);
  applyEffect(mode);
}

/** 光只跟随当前控件，位置更新不触发 React 渲染。 */
export function installTouchLight() {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const selector = ".nav-item, .command-trigger, .primary-button, .secondary-button, .searchable-select-trigger, .trend-measures button, .run-action-trigger, .run-primary-action, [data-glass] button";
  let frame = 0;
  let pressTimer = 0;
  let previous: HTMLElement | null = null;
  function clear() {
    cancelAnimationFrame(frame);
    window.clearTimeout(pressTimer);
    previous?.removeAttribute("data-press");
    previous?.removeAttribute("data-lit");
    previous = null;
  }
  function update(event: PointerEvent) {
    if (!event.isPrimary) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(selector) : null;
    if (!target || target.matches(":disabled") || reduce.matches || document.documentElement.dataset.effect === "weak") {
      if (previous) clear();
      return;
    }
    if (previous !== target) clear();
    previous = target;
    cancelAnimationFrame(frame);
    const paint = () => {
      const rect = target.getBoundingClientRect();
      target.style.setProperty("--light-x", `${event.clientX - rect.left}px`);
      target.style.setProperty("--light-y", `${event.clientY - rect.top}px`);
      target.dataset.lit = "";
    };
    if (event.type === "pointerdown") {
      window.clearTimeout(pressTimer);
      target.removeAttribute("data-press");
      paint();
      target.dataset.press = "";
      pressTimer = window.setTimeout(() => {
        target.removeAttribute("data-press");
        if (event.pointerType !== "mouse") clear();
      }, 320);
    } else {
      frame = requestAnimationFrame(paint);
    }
  }
  const events = { passive: true, capture: true };
  document.addEventListener("pointermove", update, events);
  document.addEventListener("pointerdown", update, events);
  document.addEventListener("pointercancel", clear, events);
  document.addEventListener("pointerup", event => {
    if (event.pointerType !== "mouse" && !previous?.hasAttribute("data-press")) clear();
  }, events);
  document.documentElement.addEventListener("pointerleave", clear);
  window.addEventListener("blur", clear);
}

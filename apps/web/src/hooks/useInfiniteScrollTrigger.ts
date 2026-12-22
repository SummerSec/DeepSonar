import { useEffect, useRef, useState } from "react";

export interface UseInfiniteScrollTriggerOptions {
  /** 是否允许在哨兵进入视口时自动加载下一页。 */
  enabled: boolean;
  /** 触发加载下一页的回调；调用方需自行保证幂等或配合 enabled 门控。 */
  onLoadMore: () => void;
  /** 可选滚动容器；不传或为 null 时使用浏览器视口。 */
  root?: Element | null;
  /** 提前预加载的距离，默认提前 240px 触发。 */
  rootMargin?: string;
}

/**
 * 统一的滚动懒加载哨兵 Hook（基于 IntersectionObserver）。
 * 在 JSDOM 或不支持 IntersectionObserver 的环境下安全退化为空操作，
 * 由配套的「加载更多」按钮承担键盘与回退翻页。
 */
export function useInfiniteScrollTrigger({
  enabled,
  onLoadMore,
  root = null,
  rootMargin = "240px 0px",
}: UseInfiniteScrollTriggerOptions): (node: HTMLElement | null) => void {
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  useEffect(() => {
    if (!enabled || !sentinel) return;
    if (typeof IntersectionObserver !== "function") return;

    let triggered = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (triggered) return;
        if (entries.some((entry) => entry.isIntersecting)) {
          triggered = true;
          onLoadMoreRef.current();
        }
      },
      { root, rootMargin },
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
    };
  }, [enabled, sentinel, root, rootMargin]);

  return setSentinel;
}

import { ListBullets } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { markdownFences } from "../../markdown-fences";

export interface TocHeading {
  id: string;
  level: 1 | 2 | 3;
  text: string;
}

/** 与 MarkdownView 标题锚点共用同一生成规则。 */
export function extractMarkdownHeadings(markdown: string, prefix = "md-h"): TocHeading[] {
  const out: TocHeading[] = [];
  const lines = markdown.split(/\r?\n/);
  const fences = markdownFences(lines);
  let index = 0;
  for (let i = 0; i < lines.length; i++) {
    const end = fences.get(i);
    if (end !== undefined) {
      i = end;
      continue;
    }
    const match = /^(#{1,3})\s+(.*)$/.exec(lines[i]);
    if (!match) continue;
    const level = match[1].length as 1 | 2 | 3;
    const text = match[2].replace(/\*\*|`|~~/g, "").trim();
    if (!text) continue;
    out.push({ id: `${prefix}-${index++}`, level, text });
  }
  return out;
}

export interface ScrollSpyTocProps {
  markdown: string;
  anchorPrefix?: string;
  scrollContainer?: HTMLElement | null;
}

/** 阅读目录动态高亮轨：提取报告章节标题，随滚动高亮当前章节并支持一键跳转。 */
export function ScrollSpyToc({ markdown, anchorPrefix = "md-h", scrollContainer }: ScrollSpyTocProps) {
  const headings = useMemo(() => extractMarkdownHeadings(markdown, anchorPrefix), [markdown, anchorPrefix]);
  const [activeId, setActiveId] = useState<string>(() => headings[0]?.id ?? "");
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    setActiveId(headings[0]?.id ?? "");
  }, [headings]);

  useEffect(() => {
    if (headings.length === 0 || typeof document === "undefined") return;
    const root = scrollContainer ?? null;
    const targets = headings
      .map((heading) => document.getElementById(heading.id))
      .filter((el): el is HTMLElement => el !== null);
    if (targets.length === 0) return;

    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((entry) => entry.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible[0]?.target.id) setActiveId(visible[0].target.id);
        },
        { root, rootMargin: "-10% 0px -70% 0px", threshold: 0.05 },
      );
      targets.forEach((el) => observer.observe(el));
      return () => observer.disconnect();
    }
    return undefined;
  }, [headings, scrollContainer]);

  if (headings.length < 2) return null;

  const jumpTo = (id: string) => {
    setActiveId(id);
    setMobileOpen(false);
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <>
      <div className="mb-3 lg:hidden">
        <button
          type="button"
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((current) => !current)}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface-control)] px-3 py-1.5 font-mono text-[11px] text-[var(--text)]"
        >
          <ListBullets size={14} />
          章节目录（{headings.length}）
        </button>
        {mobileOpen && (
          <nav aria-label="报告章节目录" className="mt-2 rounded-xl border border-[var(--line)] bg-[var(--panel-raised)] p-2.5">
            <div className="ds-toc-list">
              {headings.map((heading) => (
                <button
                  key={heading.id}
                  type="button"
                  onClick={() => jumpTo(heading.id)}
                  className={`ds-toc-item depth-${heading.level}${activeId === heading.id ? " is-active" : ""}`}
                >
                  {heading.text}
                </button>
              ))}
            </div>
          </nav>
        )}
      </div>

      <aside className="hidden w-56 shrink-0 lg:block" aria-label="报告章节目录">
        <nav className="ds-toc-rail">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">
              章节目录
            </span>
            <span className="font-mono text-[10px] text-[var(--muted)]">{headings.length} 节</span>
          </div>
          <div className="ds-toc-list">
            {headings.map((heading) => (
              <button
                key={heading.id}
                type="button"
                onClick={() => jumpTo(heading.id)}
                className={`ds-toc-item depth-${heading.level}${activeId === heading.id ? " is-active" : ""}`}
              >
                {heading.text}
              </button>
            ))}
          </div>
        </nav>
      </aside>
    </>
  );
}

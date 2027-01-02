import { Eye, FileCode } from "@phosphor-icons/react";
import { useState, type ReactElement, type ReactNode } from "react";
import { markdownFences } from "./markdown-fences";
import { CopyMorphButton } from "./components/interactions/CopyMorphButton";

/**
 * 极简 Markdown 渲染（报告专用）：
 * 不引入第三方依赖、不使用 dangerouslySetInnerHTML —— 按行解析成 React 元素，天然免疫注入。
 * 支持：# ~ #### 标题 / ``` 代码块 / - 与 1. 列表 / > 引用 / --- 分隔线 / 段落；
 * 行内支持 **加粗**、`行内代码`、~~删除线~~、[链接](http/https)。
 */

function safeHttpHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** 行内解析：**bold** / `code` / ~~strike~~ / [text](url) */
function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  // 依次匹配四种行内语法；顺序即优先级
  const re = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(~~([^~]+)~~)|(\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2] !== undefined) {
      out.push(
        <strong key={key++} className="font-semibold text-zinc-100">
          {m[2]}
        </strong>,
      );
    } else if (m[4] !== undefined) {
      out.push(
        <code key={key++} className="rounded bg-ink-800 px-1 py-0.5 font-mono text-[13px] text-acc-300">
          {m[4]}
        </code>,
      );
    } else if (m[6] !== undefined) {
      out.push(
        <del key={key++} className="text-zinc-500">
          {m[6]}
        </del>,
      );
    } else if (m[8] !== undefined) {
      const href = m[9] ? safeHttpHref(m[9]) : null;
      if (href) {
        out.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-acc-400 underline decoration-acc-500/40 hover:text-acc-300"
          >
            {m[8]}
          </a>,
        );
      } else {
        out.push(m[8]);
      }
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const HEADING_CLS: Record<number, string> = {
  1: "mt-5 mb-3 text-[20px] font-semibold text-zinc-100 first:mt-0",
  2: "mt-5 mb-2 border-b border-ink-800 pb-1.5 text-[17px] font-semibold text-zinc-100 first:mt-0",
  3: "mt-4 mb-1.5 text-[15px] font-semibold text-zinc-200",
  4: "mt-3 mb-1 text-[14px] font-semibold text-zinc-200",
};

export function MarkdownView({
  markdown,
  sourceMarkdown = markdown,
  controls = true,
  className = "",
  editable = false,
  onChange,
  placeholder,
  rows = 12,
  scrollable = true,
  headingAnchorPrefix,
  headingSlots,
}: {
  markdown: string;
  sourceMarkdown?: string;
  controls?: boolean;
  className?: string;
  /** 可编辑时：工具栏为「渲染 / 编辑 / 复制」，编辑态为 textarea，与预览合并同一块 */
  editable?: boolean;
  onChange?: (value: string) => void;
  placeholder?: string;
  rows?: number;
  /** Keep vertical scrolling in the caller when this view is inside a larger result pane. */
  scrollable?: boolean;
  /** 为 # ~ ### 标题生成稳定锚点 id，配合 ScrollSpyToc 联动高亮。 */
  headingAnchorPrefix?: string;
  /** 标题行号从 0 开始，替换内容时保留目录锚点 */
  headingSlots?: ReadonlyMap<number, ReactElement>;
}) {
  const [mode, setMode] = useState<"rendered" | "source">(editable ? "source" : "rendered");
  const lines = markdown.split(/\r?\n/);
  const fences = markdownFences(lines);
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  let headingIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 代码围栏
    const end = fences.get(i);
    if (end !== undefined) {
      const buf = lines.slice(i + 1, end);
      i = end + 1;
      blocks.push(
        <pre
          key={key++}
          className="my-2 overflow-x-auto break-normal rounded-lg border border-ink-800 bg-ink-950 px-3 py-2.5 font-mono text-[13px] leading-relaxed text-zinc-300"
        >
          {buf.join("\n")}
        </pre>,
      );
      continue;
    }

    // 标题
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const anchorId = headingAnchorPrefix && level <= 3 ? `${headingAnchorPrefix}-${headingIdx++}` : undefined;
      const slot = headingSlots?.get(i);
      blocks.push(
        <div key={slot?.key ?? key++} id={anchorId} className={`${slot ? "my-2" : HEADING_CLS[level]} scroll-mt-4`}>
          {slot ?? renderInline(h[2])}
        </div>,
      );
      i++;
      continue;
    }

    // 分隔线
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="my-3 border-ink-800" />);
      i++;
      continue;
    }

    // 无序列表（连续行聚合）
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={key++} className="my-1.5 list-disc space-y-1 pl-5 text-[14px] leading-relaxed text-zinc-300">
          {items.map((it, j) => (
            <li key={j}>{renderInline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // 有序列表
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={key++} className="my-1.5 list-decimal space-y-1 pl-5 text-[14px] leading-relaxed text-zinc-300">
          {items.map((it, j) => (
            <li key={j}>{renderInline(it)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={key++}
          className="my-2 border-l-2 border-ink-600 pl-3 text-[14px] leading-relaxed text-zinc-400"
        >
          {renderInline(buf.join(" "))}
        </blockquote>,
      );
      continue;
    }

    // GFM 表格（表头行 + 分隔行 + 数据行）
    const isTableSep = (raw: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(raw);
    const splitRow = (raw: string) =>
      raw
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim());
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = splitRow(line);
      const alignments = splitRow(lines[i + 1]).map((cell) => {
        if (cell.startsWith(":") && cell.endsWith(":")) return "center" as const;
        if (cell.endsWith(":")) return "right" as const;
        return "left" as const;
      });
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && !fences.has(i) && lines[i].trim() !== "" && lines[i].includes("|")) {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push(
        <div
          key={key++}
          className="my-3 overflow-x-auto rounded-xl border"
          style={{ borderColor: "var(--line)" }}
        >
          <table className="w-full min-w-[420px] border-collapse text-[13px]">
            <thead>
              <tr style={{ background: "var(--surface-selected)", color: "var(--muted)" }}>
                {header.map((cell, colIdx) => (
                  <th
                    key={colIdx}
                    className="whitespace-nowrap border-b px-3 py-2 text-[12px] font-semibold"
                    style={{ borderColor: "var(--line)", textAlign: alignments[colIdx] ?? "left" }}
                  >
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rowIdx) => (
                <tr key={rowIdx} className="border-t" style={{ borderColor: "var(--line)" }}>
                  {header.map((_, colIdx) => (
                    <td
                      key={colIdx}
                      className="break-words px-3 py-2 align-top leading-relaxed"
                      style={{ color: "var(--text)", textAlign: alignments[colIdx] ?? "left" }}
                    >
                      {renderInline(row[colIdx] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 空行
    if (line.trim() === "") {
      i++;
      continue;
    }

    // 普通段落（连续非空行聚合为一段）
    const buf: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) &&
      !fences.has(i) &&
      !/^(#{1,4}\s|\s*[-*]\s|\s*\d+[.)]\s|\s*>\s?|\s*(-{3,}|\*{3,})\s*$)/.test(lines[i])
    ) {
      buf.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={key++} className="my-1.5 text-[14px] leading-relaxed text-zinc-300">
        {renderInline(buf.join(" "))}
      </p>,
    );
  }

  const empty = !markdown.trim();
  const showControls = controls || editable;

  return (
    <div className={`markdown-view min-w-0 ${editable ? "markdown-view-editable" : ""} ${className}`}>
      {showControls && (
        <div className="mb-2 flex items-center gap-1 border-b border-white/[.055] pb-2">
          <button
            type="button"
            onClick={() => setMode("rendered")}
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 font-mono text-[10px] ${mode === "rendered" ? "bg-white/[.08] text-zinc-200" : "text-zinc-600 hover:text-zinc-300"}`}
          >
            <Eye size={12} /> 渲染
          </button>
          <button
            type="button"
            onClick={() => setMode("source")}
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 font-mono text-[10px] ${mode === "source" ? "bg-white/[.08] text-zinc-200" : "text-zinc-600 hover:text-zinc-300"}`}
          >
            <FileCode size={12} /> {editable ? "编辑" : "原文"}
          </button>
          <CopyMorphButton
            text={sourceMarkdown}
            label="复制"
            copiedLabel="已复制"
            ariaLabel="复制 Markdown 原文"
            className="ml-auto"
          />
        </div>
      )}
      {mode === "rendered" ? (
        empty ? (
          <p className="py-6 text-center font-mono text-[11px] text-zinc-600">
            {editable ? "暂无内容，切换到「编辑」开始编写 Markdown。" : "（空）"}
          </p>
        ) : (
          <div className={`markdown-view-body break-words ${scrollable ? "max-h-[65vh] overflow-auto" : "overflow-visible"}`}>{blocks}</div>
        )
      ) : editable ? (
        <textarea
          value={markdown}
          onChange={(event) => onChange?.(event.target.value)}
          rows={rows}
          spellCheck={false}
          placeholder={placeholder}
          className="theme-input-surface markdown-view-editor w-full resize-y rounded-xl border px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-200 outline-none placeholder:text-zinc-600 focus:border-acc-500/50"
        />
      ) : (
        <pre className={`${scrollable ? "max-h-[65vh] overflow-auto" : "overflow-visible"} theme-input-surface whitespace-pre-wrap break-words rounded-xl p-4 font-mono text-[11px] leading-5 text-zinc-400 ring-1`}>
          {sourceMarkdown}
        </pre>
      )}
    </div>
  );
}

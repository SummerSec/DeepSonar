/** #741 文档身份与需求追溯校验；不从源码推断规范是否已满足。 */
export function normalizeDocPath(relative: string): string {
  return relative.replaceAll("\\", "/");
}

const ID_SOURCE = "(?:(?:FR|NFR)-[A-Z][A-Z0-9]*-[0-9]{3}|(?:IR|CON)-[0-9]{3})";
const ID = new RegExp(`^${ID_SOURCE}$`);

/** 示例不是定义或引用，支持 Markdown 的两种围栏与 CRLF。 */
export function stripMarkdownFences(markdown: string): string {
  const lines: string[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of markdown.replaceAll("\r\n", "\n").split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence && marker) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
    } else if (fence) {
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
}

function stripInlineHtmlTags(input: string): string {
  let text = input;
  for (;;) {
    const start = text.indexOf("<");
    if (start === -1) break;
    const end = text.indexOf(">", start + 1);
    if (end === -1) break;
    text = text.slice(0, start) + text.slice(end + 1);
  }
  return text;
}

/** 按 Markdown 行内渲染语义提取标题纯文本：保留代码片段与标识符内的下划线，只剥离链接壳与成对强调标记。 */
function renderHeadingInlineText(heading: string): string {
  const codeSpans: string[] = [];
  const withPlaceholders = heading.replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks: string, code: string) => {
    const index = codeSpans.push(code) - 1;
    return `\u0000CODE${index}\u0000`;
  });

  let text = stripInlineHtmlTags(withPlaceholders)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/~~([\s\S]+?)~~/g, "$1")
    .replace(/(\*\*|\*)([^\s*](?:[\s\S]*?[^\s*])?)\1/g, "$2");

  // 仅剥离词边界处的 _em_ / __strong__，保留标识符内部下划线（如 observed_shape）。
  const underscoreEmphasis = /(^|[^\p{L}\p{N}_])(__?)(?=\S)(.+?)(?<=\S)\2(?=[^\p{L}\p{N}_]|$)/gu;
  for (let prev = ""; prev !== text; ) {
    prev = text;
    text = text.replace(underscoreEmphasis, "$1$3");
  }

  return text.replace(/\u0000CODE(\d+)\u0000/g, (_match, idx: string) => codeSpans[Number(idx)] ?? "");
}

/** 按 GitHub 标题锚点规则生成片段标识（保留中英文、标识符下划线与空格一一对应短横线）。 */
export function githubHeadingSlug(heading: string): string {
  return renderHeadingInlineText(heading)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/** 提取文档所有可跳转的标题锚点与显式 HTML id/name 锚点（排除代码块，按已占用完整锚点集合去重）。 */
export function extractMarkdownAnchors(markdown: string): Set<string> {
  const body = stripMarkdownFences(markdown);
  const occurrences = new Map<string, number>();
  const anchors = new Set<string>();
  for (const line of body.split("\n")) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const base = githubHeadingSlug(heading[1]!);
      if (base) {
        let suffix = occurrences.get(base) ?? 0;
        let candidate = suffix === 0 ? base : `${base}-${suffix}`;
        while (anchors.has(candidate)) {
          suffix += 1;
          candidate = `${base}-${suffix}`;
        }
        occurrences.set(base, suffix + 1);
        anchors.add(candidate);
      }
    }
    for (const explicit of line.matchAll(/<a\s+[^>]*(?:id|name)=["']([^"']+)["']/gi)) {
      anchors.add(explicit[1]!);
    }
  }
  return anchors;
}

const UNATTRIBUTED_DEFAULT_RE = /(?:本\s*PR\s*基线默认|当前默认)\s*\d+/g;
const BASELINE_ATTRIBUTION_RE = /(?:\b\d{4}-\d{2}-\d{2}\b|\bmain\s+`?[0-9a-f]{7,40}`?)/i;
const QUOTED_EXAMPLE_SPAN_RE = /(?:禁止(?:使用|写)|(?:正|反|引用)?示例|反例|引用原文)\s*[:：]?\s*(?:(?:「[^」\n]*」|“[^”\n]*”|"[^"\n]*")(?:[、,，/\s]*(?:或|与|和)?\s*)?)+/g;

/**
 * 检出缺少核对基线（日期或 main SHA）的「本 PR 基线默认 N / 当前默认 N」写法。
 * 与 docs/architecture/11-engineering-specs.md §5 保持一致：
 * 写出具体可变数字时同句必须注明 YYYY-MM-DD 或 main <sha>；不复制数字时才可仅链接代码或权威文档。
 * 按标点拆分子句前，先剥离整行中显式标注的完整带引号示例/禁写片段，
 * 既避免引号内分号/句号截断示例造成误报，也不跳过同一行或同一句中的正常正文；
 * 匹配前剥离行内反引号与星号强调，避免 `5` 或 **5** 绕过检出。
 */
export function findUnattributedDefaultNumbers(markdown: string): string[] {
  const hits: string[] = [];
  for (const line of stripMarkdownFences(markdown).split("\n")) {
    const withoutExamples = line.replace(QUOTED_EXAMPLE_SPAN_RE, " ");
    for (const clause of withoutExamples.split(/[。！？；;]/)) {
      const normalized = clause.replace(/[`*]/g, "");
      const matches = [...normalized.matchAll(UNATTRIBUTED_DEFAULT_RE)];
      if (!matches.length) continue;
      if (BASELINE_ATTRIBUTION_RE.test(clause)) continue;
      for (const match of matches) hits.push(match[0]);
    }
  }
  return hits;
}

export function auditRequirements(spec: string, trace: string, references: readonly string[] = [], deprecatedIds: readonly string[] = []): string[] {
  const errors: string[] = [];
  const definitions = new Set<string>();
  const specBody = stripMarkdownFences(spec);
  for (const match of specBody.matchAll(/^###\s+((?:FR|NFR|IR|CON)-\S+)(?:\s|$)/gm)) {
    const id = match[1]!;
    if (!ID.test(id)) errors.push(`无效定义: ${id}`);
    else if (definitions.has(id)) errors.push(`重复定义: ${id}`);
    else definitions.add(id);
  }
  if (!definitions.size) errors.push("没有需求定义");
  for (const id of deprecatedIds) {
    const block = specBody.split(/^###\s+/m).find((section) => section.startsWith(`${id}\n`) || section.startsWith(`${id} `));
    if (!block || !/\*\*实现状态\*\*[：:]\s*已废弃/.test(block)) errors.push(`已废弃 ID 必须保留废弃条目，不得复用: ${id}`);
  }

  const rows = new Set<string>();
  const traceBody = stripMarkdownFences(trace);
  for (const line of traceBody.split("\n")) {
    if (!/^\|\s*(?:FR|NFR|IR|CON)-/.test(line)) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    const id = cells[0]!;
    if (!ID.test(id)) errors.push(`无效追溯 ID: ${id}`);
    if (!definitions.has(id)) errors.push(`未定义需求: ${id}`);
    if (rows.has(id)) errors.push(`重复追溯: ${id}`);
    rows.add(id);
    if (cells.length !== 5 || cells.some((cell) => !cell)) errors.push(`追溯空字段或列数错误: ${id}`);
  }
  for (const id of definitions) if (!rows.has(id)) errors.push(`缺少追溯: ${id}`);

  for (const body of [specBody, traceBody, ...references.map(stripMarkdownFences)]) {
    for (const match of body.matchAll(new RegExp(`\\b${ID_SOURCE}\\b`, "g"))) {
      if (!definitions.has(match[0])) errors.push(`未定义引用: ${match[0]}`);
    }
  }
  return [...new Set(errors)];
}

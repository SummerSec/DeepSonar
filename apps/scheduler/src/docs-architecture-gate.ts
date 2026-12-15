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

/** 按 GitHub 标题锚点规则生成片段标识（保留中英文与空格一一对应短横线）。 */
export function githubHeadingSlug(heading: string): string {
  return heading
    .replace(/<[^>]+>/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/** 提取文档所有可跳转的标题锚点与显式 HTML id/name 锚点（排除代码块）。 */
export function extractMarkdownAnchors(markdown: string): Set<string> {
  const body = stripMarkdownFences(markdown);
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const line of body.split("\n")) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const base = githubHeadingSlug(heading[1]!);
      if (base) {
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        anchors.add(count === 0 ? base : `${base}-${count}`);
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
const CODE_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sql|json|ya?ml|toml|sh|ps1)$/i;

/** 判断同一分句是否直接链接或引用了仓库代码/配置源文件（排除外部 URL、HTTP 路径、页内锚点与普通 .md 文档）。 */
function hasCodeConstantReference(clause: string): boolean {
  for (const match of clause.matchAll(/\[[^\]]+\]\((?:<([^>\r\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g)) {
    const rawTarget = (match[1] ?? match[2] ?? "").trim();
    if (!rawTarget || rawTarget.startsWith("#") || rawTarget.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) continue;
    const filePart = rawTarget.split(/[?#]/)[0] ?? "";
    if (CODE_SOURCE_EXT_RE.test(filePart)) return true;
  }
  for (const match of clause.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1]!.trim();
    if (!token.includes("/") || token.startsWith("/") || /\s/.test(token) || token.includes("://")) continue;
    const filePart = token.split(/[?#]/)[0]!.replace(/:[0-9]+(?::[0-9]+)?$/, "");
    if (CODE_SOURCE_EXT_RE.test(filePart)) return true;
  }
  return false;
}

/** 检出缺少核对基线（日期 / main SHA）且未同句引用仓库代码常量文件的「本 PR 基线默认 N / 当前默认 N」写法。 */
export function findUnattributedDefaultNumbers(markdown: string): string[] {
  const hits: string[] = [];
  for (const line of stripMarkdownFences(markdown).split("\n")) {
    if (/禁止写|「[^」]*(?:本\s*PR\s*基线默认|当前默认)/.test(line)) continue;
    for (const clause of line.split(/[。！？；;]/)) {
      const matches = [...clause.matchAll(UNATTRIBUTED_DEFAULT_RE)];
      if (!matches.length) continue;
      if (BASELINE_ATTRIBUTION_RE.test(clause) || hasCodeConstantReference(clause)) continue;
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

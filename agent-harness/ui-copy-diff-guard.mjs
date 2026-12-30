import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BANNED_DEFENSIVE_PATTERNS = [
  { label: "免责辩解词（不代表/不等同/不构成…授权）", pattern: /不代表|不等同|不构成[^\n"']{0,8}授权/u },
  { label: "反向指标辩解（非失败率/非未读/非未采用/非概率/非证据摘要）", pattern: /非失败率|非未读|非未采用|非概率|非证据摘要/u },
  { label: "冗长字段前缀（责任方：/缺失证据：/缺证：）", pattern: /责任方：|缺失证据：|缺证：/u },
  { label: "系统免责套话", pattern: /必须保留原状态|前端按钮不代表|不影响原任务状态|待核实网关用量未计入/u },
  { label: "配置页冗长规则说教", pattern: /仅作.*软偏好|下一次运行生效.*冻结到快照|只能进一步收紧|始终必需（/u },
  { label: "Skill 源登记免责套话", pattern: /登记成功不等于已可运行|首次读取将种子化历史引用/u },
  {
    label: "发现/任务/报告/账本冗长防御文案",
    pattern:
      /筛选覆盖本任务的全部发现|技术 confirmed 只能由|研究排序不改写|本条 profile 已冻结|该 profile 不强制使用|来源 Finding 与证据均保留|人工确认与发现的技术验证分别记录|期前只计笔数|禁止自动重放/u,
  },
  {
    label: "同义防御免责套话（不会自动安装/修改、不填 0、仅供决策/维护者参考、不证明安全）",
    pattern:
      /不会自动安装|不会自动修改|不会将失败结果显示为\s*0|不使用\s*0\s*代替未知|不填\s*0|不能据此判定未使用|仅供决策参考|仅供维护者参考|不证明工具安全/u,
  },
  {
    label: "空态/视图解释套话（会汇总/收存在这里、仅展示汇总/最近 N 条、当前为项目只读视角等）",
    pattern:
      /会汇总到这里|会收存在这里|当前不展示缓存结果|仅展示项目与按日汇总|仅展示最近\s*\d+\s*条|当前为项目只读视角；|当前仅显示[^\n"']{0,16}；/u,
  },
];

const SENTENCE_PUNCT_RE = /[。；]/gu;
const ZH_CHAR_RE = /[\u4e00-\u9fff]/gu;
const MAX_HINT_ZH_CHARS = 36;
const MAX_HEADING_SUBTITLE_ZH_CHARS = 10;

function countMatches(text, re) {
  return (text.match(re) ?? []).length;
}

/** 剥离 TS/JS 注释（保留换行与字符串内容），避免注释触发误报。 */
function stripComments(source) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function rangeTouchesAdded(startLine, endLine, addedSet) {
  for (let ln = startLine; ln <= endLine; ln += 1) {
    if (addedSet.has(ln)) return true;
  }
  return false;
}

function buildDetailsDepthByLine(lines) {
  const depths = new Array(lines.length + 1).fill(0);
  let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const opens = (line.match(/<details\b(?![^>]*\/>)/gu) ?? []).length;
    const closes = (line.match(/<\/details>/gu) ?? []).length;
    depths[i + 1] = depth + (opens > 0 && closes === 0 ? 1 : 0);
    depth = Math.max(0, depth + opens - closes);
  }
  return depths;
}

function extractStringLiterals(clean) {
  const out = [];
  let i = 0;
  let line = 1;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const startLine = line;
      const quote = ch;
      let text = "";
      i += 1;
      while (i < clean.length && clean[i] !== quote) {
        if (clean[i] === "\\" && i + 1 < clean.length) {
          text += clean[i] + clean[i + 1];
          if (clean[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (clean[i] === "\n") line += 1;
        text += clean[i];
        i += 1;
      }
      i += 1;
      if (text.trim()) out.push({ startLine, endLine: line, text });
      continue;
    }
    if (ch === "`") {
      let chunkStartLine = line;
      let text = "";
      i += 1;
      while (i < clean.length && clean[i] !== "`") {
        if (clean[i] === "\\" && i + 1 < clean.length) {
          text += clean[i] + clean[i + 1];
          if (clean[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (clean[i] === "$" && clean[i + 1] === "{") {
          if (text.trim()) out.push({ startLine: chunkStartLine, endLine: line, text });
          text = "";
          i += 2;
          let depth = 1;
          let innerQuote = null;
          while (i < clean.length && depth > 0) {
            const c = clean[i];
            if (c === "\n") line += 1;
            if (innerQuote) {
              if (c === "\\" && i + 1 < clean.length) {
                if (clean[i + 1] === "\n") line += 1;
                i += 2;
                continue;
              }
              if (c === innerQuote) innerQuote = null;
              i += 1;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") {
              innerQuote = c;
              i += 1;
              continue;
            }
            if (c === "{") depth += 1;
            else if (c === "}") depth -= 1;
            i += 1;
          }
          chunkStartLine = line;
          continue;
        }
        if (clean[i] === "\n") line += 1;
        text += clean[i];
        i += 1;
      }
      i += 1;
      if (text.trim()) out.push({ startLine: chunkStartLine, endLine: line, text });
      continue;
    }
    i += 1;
  }
  return out;
}

function extractJsxTextNodes(clean) {
  const out = [];
  for (const match of clean.matchAll(/>([^<>{}]+)</gu)) {
    const raw = match[1];
    const text = raw.trim();
    if (!text) continue;
    const startIdx = (match.index ?? 0) + 1 + raw.indexOf(text);
    const startLine = lineNumberAt(clean, startIdx);
    const endLine = lineNumberAt(clean, startIdx + text.length);
    out.push({ startLine, endLine, text });
  }
  return out;
}

function extractBalancedBraces(source, openBraceIdx) {
  let depth = 1;
  let i = openBraceIdx + 1;
  let quote = null;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return { endIdx: i, inner: source.slice(openBraceIdx + 1, i - 1) };
}

function stripAngleTagText(input) {
  let out = "";
  let inTag = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "<") {
      inTag = true;
      continue;
    }
    if (ch === ">" && inTag) {
      inTag = false;
      continue;
    }
    if (!inTag) out += ch;
  }
  return out;
}

function checkVerboseSnippet(filePath, line, kind, text, violations) {
  const trimmed = text.replace(/\s+/gu, " ").trim();
  if (!trimmed) return;
  const sentences = countMatches(trimmed, SENTENCE_PUNCT_RE);
  const zhCount = countMatches(trimmed, ZH_CHAR_RE);
  if (sentences >= 2 || zhCount > MAX_HINT_ZH_CHARS) {
    violations.push({
      filePath,
      line,
      rule: "verbose_hint_or_helptip",
      detail: `${kind} 含 ${sentences} 处句末标点、${zhCount} 个汉字：${trimmed.slice(0, 80)}`,
    });
  }
}

function isTargetWebFile(filePath) {
  const normalized = filePath.replace(/\\/gu, "/");
  return (
    normalized.startsWith("apps/web/src/")
    && /\.(?:ts|tsx)$/u.test(normalized)
    && !normalized.includes(".test.")
  );
}

/**
 * 检查单个 Web 源码文件中指定新增行的解释性/防御性文案。
 */
export function auditAddedWebCopy({ filePath, content, addedLineNumbers }) {
  if (!isTargetWebFile(filePath)) return [];
  const addedSet = new Set(addedLineNumbers);
  if (addedSet.size === 0) return [];

  const clean = stripComments(content);
  const lines = clean.split("\n");
  const detailsDepth = buildDetailsDepthByLine(lines);
  const violations = [];
  const seen = new Set();
  const pushViolation = (item) => {
    const key = `${item.filePath}:${item.line}:${item.rule}:${item.detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push(item);
  };

  // 规则 1：禁止防御/解释性套话（字符串字面量与 JSX 可见文本）。
  const literals = extractStringLiterals(clean);
  const jsxNodes = extractJsxTextNodes(clean);
  for (const entry of [...literals, ...jsxNodes]) {
    if (!rangeTouchesAdded(entry.startLine, entry.endLine, addedSet)) continue;
    for (const rule of BANNED_DEFENSIVE_PATTERNS) {
      if (rule.pattern.test(entry.text)) {
        pushViolation({
          filePath,
          line: entry.startLine,
          rule: "banned_pattern",
          detail: `[${rule.label}] ${entry.text.trim().slice(0, 80)}`,
        });
      }
    }
  }

  // 规则 2：新增 hint= 或 <HelpTip>...</HelpTip> 不得多句（≥2 个句号/分号）或超长（>36 个汉字）。
  for (const match of clean.matchAll(/\bhint\s*=\s*/gu)) {
    const startIdx = match.index ?? 0;
    const afterIdx = startIdx + match[0].length;
    const startLine = lineNumberAt(clean, startIdx);
    const ch = clean[afterIdx];
    if (ch === '"' || ch === "'") {
      let endIdx = afterIdx + 1;
      while (endIdx < clean.length && clean[endIdx] !== ch) {
        if (clean[endIdx] === "\\" && endIdx + 1 < clean.length) endIdx += 2;
        else endIdx += 1;
      }
      const endLine = lineNumberAt(clean, endIdx);
      if (!rangeTouchesAdded(startLine, endLine, addedSet)) continue;
      checkVerboseSnippet(filePath, startLine, "hint", clean.slice(afterIdx + 1, endIdx), violations);
    } else if (ch === "{") {
      const { endIdx, inner } = extractBalancedBraces(clean, afterIdx);
      const endLine = lineNumberAt(clean, endIdx);
      if (!rangeTouchesAdded(startLine, endLine, addedSet)) continue;
      for (const lit of extractStringLiterals(inner)) {
        const litLine = startLine + lit.startLine - 1;
        checkVerboseSnippet(filePath, litLine, "hint", lit.text, violations);
      }
    }
  }

  const helpTipRanges = [];
  for (const match of clean.matchAll(/<HelpTip\b[^>]*>([\s\S]*?)<\/HelpTip>/gu)) {
    const startIdx = match.index ?? 0;
    const startLine = lineNumberAt(clean, startIdx);
    const endLine = lineNumberAt(clean, startIdx + match[0].length);
    helpTipRanges.push([startLine, endLine]);
    if (!rangeTouchesAdded(startLine, endLine, addedSet)) continue;
    const visible = stripAngleTagText(match[1].replace(/\{[^{}]*\}/gu, ""));
    checkVerboseSnippet(filePath, startLine, "HelpTip", visible, violations);
  }

  // 规则 3：新增紧邻 </h1>/</h2>/</h3> 之后 2 行内且不在 <details> 内的平铺 <p> 副标题（≥10 个汉字）。
  const headingCloseLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/<\/h[123]>/iu.test(lines[i])) headingCloseLines.push(i + 1);
  }
  for (const match of clean.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gu)) {
    const startIdx = match.index ?? 0;
    const startLine = lineNumberAt(clean, startIdx);
    const endLine = lineNumberAt(clean, startIdx + match[0].length);
    if (!rangeTouchesAdded(startLine, endLine, addedSet)) continue;
    if ((detailsDepth[startLine] ?? 0) > 0) continue;
    const nearHeading = headingCloseLines.some((hl) => startLine >= hl && startLine - hl <= 2);
    if (!nearHeading) continue;
    const visible = stripAngleTagText(match[1].replace(/\{[^{}]*\}/gu, "")).replace(/\s+/gu, " ").trim();
    const zhCount = countMatches(visible, ZH_CHAR_RE);
    if (zhCount >= MAX_HEADING_SUBTITLE_ZH_CHARS) {
      pushViolation({
        filePath,
        line: startLine,
        rule: "heading_paragraph_subtitle",
        detail: `标题后平铺 <p> 副标题（${zhCount} 个汉字）：${visible.slice(0, 80)}`,
      });
    }
  }

  // 规则 4：新增位于 <details> 之外、含 ≥2 个句末标点的多句平铺 JSX 可见文案。
  for (const node of jsxNodes) {
    if (!rangeTouchesAdded(node.startLine, node.endLine, addedSet)) continue;
    if ((detailsDepth[node.startLine] ?? 0) > 0) continue;
    const inHelpTip = helpTipRanges.some(([s, e]) => node.startLine >= s && node.endLine <= e);
    if (inHelpTip) continue;
    const sentences = countMatches(node.text, SENTENCE_PUNCT_RE);
    if (sentences >= 2) {
      pushViolation({
        filePath,
        line: node.startLine,
        rule: "multiline_jsx_prose",
        detail: `平铺多句 JSX 文案（${sentences} 处句末标点）：${node.text.slice(0, 80)}`,
      });
    }
  }

  return violations;
}

export function parseAddedLinesByFile(diffText) {
  const byFile = new Map();
  let currentFile = null;
  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).replace(/\t$/u, "");
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (!currentFile || !line.startsWith("@@ ")) continue;
    const match = line.match(/\+(\d+)(?:,(\d+))?/u);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(count) || count <= 0) continue;
    const list = byFile.get(currentFile);
    for (let offset = 0; offset < count; offset += 1) {
      list.push(start + offset);
    }
  }
  return byFile;
}

export function runUiCopyDiffGuard({ root = process.cwd(), base, head }) {
  if (!base || !head) {
    throw new Error("必须指定 --base 与 --head");
  }
  const effectiveBase = execFileSync("git", ["merge-base", base, head], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
  if (!effectiveBase) {
    throw new Error(`无法计算 --base (${base}) 与 --head (${head}) 的 merge-base`);
  }
  const diffText = execFileSync(
    "git",
    [
      "-c",
      "core.quotepath=false",
      "diff",
      "--unified=0",
      "--no-color",
      "-M",
      "--diff-filter=AMR",
      effectiveBase,
      head,
      "--",
      "apps/web/src/",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const addedByFile = parseAddedLinesByFile(diffText);
  let checkedFiles = 0;
  const violations = [];
  for (const [filePath, addedLineNumbers] of addedByFile.entries()) {
    if (!isTargetWebFile(filePath) || addedLineNumbers.length === 0) continue;
    const content = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "show", `${head}:${filePath}`],
      { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    checkedFiles += 1;
    violations.push(...auditAddedWebCopy({ filePath, content, addedLineNumbers }));
  }
  return { checkedFiles, violations };
}

function parseCliArgs(argv) {
  const args = { root: process.cwd(), base: "", head: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--base") args.base = argv[++i] ?? "";
    else if (token === "--head") args.head = argv[++i] ?? "";
    else if (token === "--root") args.root = argv[++i] ?? process.cwd();
    else throw new Error(`未知参数：${token}`);
  }
  return args;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2));
  const { checkedFiles, violations } = runUiCopyDiffGuard(args);
  if (violations.length > 0) {
    console.error(`UI 文案增量守卫失败：检测到 ${violations.length} 处违规（检查 ${checkedFiles} 个文件）：`);
    for (const v of violations) {
      console.error(`  ${v.filePath}:${v.line} [${v.rule}] ${v.detail}`);
    }
    process.exit(1);
  }
  console.log(`UI 文案增量守卫通过（检查 ${checkedFiles} 个 Web 源码文件，0 处违规）。`);
}

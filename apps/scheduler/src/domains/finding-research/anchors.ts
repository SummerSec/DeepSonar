/**
 * 非权威启发式去重特征：上游锚点抽取与 location 规范化（#1725）。
 *
 * 注意边界：
 * - 声明文本（title / summary）不提升为平台签发的强身份字段（见 project-finding-research/identity.ts）。
 * - 仅服务于 finding-research 聚类、项目级查重与 emit_finding 非阻断提示，绝不修改 findings 真相表。
 */

export type UpstreamAnchorKind = "bug" | "cve" | "ghsa" | "ossfuzz" | "fix_commit";

export interface UpstreamAnchor {
  kind: UpstreamAnchorKind;
  value: string;
  key: string;
}

const NEGATIVE_OR_REFERENCE_CONTEXT =
  /(?:不同于|区别于|非同源|并非|不是|无关|排除|不涉及|参考|参见|另见|类似|相近|unlike|distinct\s+from|different\s+from|unrelated\s+to|not\s+(?:a\s+)?dup(?:licate)?\s+of|not\s+related\s+to|see\s+also|similar\s+to|cf\.?|ref(?:erence)?\s*[:：])/iu;

/** 显式重申当前记录归属的强转折语，允许覆盖前文的对比句。 */
const REASSERT_CONTEXT = /(?:实际为|实为|根因同|对应上游|即|actually\s+is|same\s+as|tracked\s+as)\s*[:：]?\s*$/iu;

/** 受检基线/目标版本提交上下文：绝不能把整项目共享的审计基线 commit 当成修复锚点。 */
const BASELINE_COMMIT_CONTEXT =
  /(?:基线|受检|审计版本|目标版本|当前版本|检出|checkout|audited\s+at|baseline|base\s+commit|checked\s+out|head\s+at|target\s+rev(?:ision)?|subject_revision|chromium\/src@|@\s*$|\(\s*m\d{2,4}\s+$)/iu;

/** 紧跟在编号之后的否定/无关后缀，覆盖中文「与 crbug 123456 无关」等语序。 */
const TRAILING_NEGATIVE_CONTEXT =
  /^\s*[)）]?\s*(?:无关|不同|非同源|不是同一|并非同一|仅供参考|仅作参考|is\s+unrelated|is\s+distinct|is\s+different|for\s+reference\s+only)/iu;

const TRIVIAL_HEX = /^([0-9a-f])\1+$/u;

function localClauseBefore(text: string, index: number): string {
  const windowStart = Math.max(0, index - 64);
  const snippet = text.slice(windowStart, index);
  const parts = snippet.split(/[\r\n。！？；;]/u);
  return parts[parts.length - 1] ?? snippet;
}

function localClauseAfter(text: string, endIndex: number): string {
  const snippet = text.slice(endIndex, Math.min(text.length, endIndex + 32));
  const parts = snippet.split(/[\r\n。！？；;]/u);
  return parts[0] ?? snippet;
}

function isExcludedContext(text: string, index: number, endIndex: number, kind: UpstreamAnchorKind): boolean {
  const clause = localClauseBefore(text, index);
  if (NEGATIVE_OR_REFERENCE_CONTEXT.test(clause) && !REASSERT_CONTEXT.test(clause)) {
    return true;
  }
  if (TRAILING_NEGATIVE_CONTEXT.test(localClauseAfter(text, endIndex))) {
    return true;
  }
  if (kind === "fix_commit" && BASELINE_COMMIT_CONTEXT.test(clause)) {
    return true;
  }
  return false;
}

function isPlausibleCommitSha(raw: string): boolean {
  const hex = raw.toLowerCase();
  if (hex.length < 7 || hex.length > 40) return false;
  if (!/^[0-9a-f]+$/u.test(hex)) return false;
  if (TRIVIAL_HEX.test(hex)) return false;
  // 纯数字短串容易撞到 bug id / 时间戳 / 行号；>= 12 位才容许全数字，短 SHA 需至少含一位 a-f。
  if (hex.length < 12 && !/[a-f]/u.test(hex)) return false;
  return true;
}

/**
 * 从 title / summary 抽取上游 Bug 号、CVE、GHSA、OSS-Fuzz ID 与显式修复 commit SHA。
 * 不从 location 抽 commit（location 中的 `@<sha>` / `(M159 <sha>)` 通常是整项目共用的受检基线提交）。
 */
export function extractUpstreamAnchors(...parts: Array<string | null | undefined>): UpstreamAnchor[] {
  const byKey = new Map<string, UpstreamAnchor>();
  const add = (kind: UpstreamAnchorKind, rawValue: string) => {
    const value = rawValue.trim().toLowerCase();
    if (!value) return;
    const key = `${kind}:${value}`;
    if (!byKey.has(key)) byKey.set(key, { kind, value, key });
  };

  for (const part of parts) {
    const text = String(part ?? "");
    if (!text.trim()) continue;

    // 1. CVE
    for (const match of text.matchAll(/\b(CVE-\d{4}-\d{4,7})\b/giu)) {
      const start = match.index ?? 0;
      if (isExcludedContext(text, start, start + match[0].length, "cve")) continue;
      add("cve", match[1]!);
    }

    // 2. GHSA
    for (const match of text.matchAll(/\b(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/giu)) {
      const start = match.index ?? 0;
      if (isExcludedContext(text, start, start + match[0].length, "ghsa")) continue;
      add("ghsa", match[1]!);
    }

    // 3. OSS-Fuzz
    for (const match of text.matchAll(/\boss[\s_-]?fuzz[\s#:/=-]*(?:issue[\s#:/=-]*)?(\d{4,10})\b/giu)) {
      const start = match.index ?? 0;
      if (isExcludedContext(text, start, start + match[0].length, "ossfuzz")) continue;
      add("ossfuzz", match[1]!);
    }

    // 4. Chromium / 上游 Bug URL（支持带或不带 https://；明确域名允许 4-10 位数字）
    const bugUrlPatterns = [
      /(?:https?:\/\/)?crbug\.com\/(\d{4,10})\b/giu,
      /(?:https?:\/\/)?issues\.chromium\.org\/issues\/(\d{4,10})\b/giu,
      /(?:https?:\/\/)?bugs\.chromium\.org\/p\/[^/\s]+\/issues\/detail\?[^\s#]*?\bid=(\d{4,10})\b/giu,
    ];
    for (const pattern of bugUrlPatterns) {
      for (const match of text.matchAll(pattern)) {
        const start = match.index ?? 0;
        if (isExcludedContext(text, start, start + match[0].length, "bug")) continue;
        add("bug", match[1]!);
      }
    }

    // 5. b/<digits>（Google/Chromium/Android Issue Tracker 简写，避开文件路径 a/b/123456）
    for (const match of text.matchAll(/(?:^|[\s([（【,:;，；])b\/(\d{6,10})\b/giu)) {
      const start = match.index ?? 0;
      if (isExcludedContext(text, start, start + match[0].length, "bug")) continue;
      add("bug", match[1]!);
    }

    // 6. 文本声明的上游 Bug / Crbug / Issue 号（要求 5-10 位数字，避免命中 CWE-79 / M159 / issue #2 等短号）
    const bugTextPattern =
      /(?:crbug|chromium[\s_-]*(?:bug|issue)|upstream[\s_-]*(?:bug|issue)|上游\s*(?:bug|漏洞|缺陷|issue)(?:\s*号|编号|id)?|(?<![a-z0-9_-])bugzilla|(?<![a-z0-9_-])bug(?:\s*id|\s*号|编号)?|(?<![a-z0-9_-])issue(?:\s*id|\s*号|编号)?)\s*(?:id\s*)?[#：:=\-/\s]{1,3}(\d{5,10})\b/giu;
    for (const match of text.matchAll(bugTextPattern)) {
      const start = match.index ?? 0;
      if (isExcludedContext(text, start, start + match[0].length, "bug")) continue;
      add("bug", match[1]!);
    }

    // 7. 显式修复 commit SHA（带修复语境前缀，或 commit URL）
    const fixCommitPatterns = [
      /(?:(?:fix(?:ed)?|patch(?:ed)?|upstream\s*fix)(?:\s+(?:in|by))?(?:\s+(?:commit|rev(?:ision)?|cl))?|修复\s*(?:commit|提交)|上游修复\s*(?:commit|提交)?|补丁\s*(?:commit|提交))\s*[:：#@=\s-]{1,3}([0-9a-f]{7,40})\b/giu,
      /(?:https?:\/\/)?(?:chromium\.googlesource\.com\/[^\s)]+?\/\+\/|github\.com\/[^\s)]+?\/commit\/)([0-9a-f]{7,40})\b/giu,
    ];
    for (const pattern of fixCommitPatterns) {
      for (const match of text.matchAll(pattern)) {
        const sha = match[1]!;
        if (!isPlausibleCommitSha(sha)) continue;
        const start = match.index ?? 0;
        if (isExcludedContext(text, start, start + match[0].length, "fix_commit")) continue;
        add("fix_commit", sha);
      }
    }
  }

  return [...byKey.values()].sort((left, right) => left.key.localeCompare(right.key));
}

function sameCommitSha(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.min(left.length, right.length) < 7) return false;
  return left.startsWith(right) || right.startsWith(left);
}

/** 返回两组上游锚点命中的规范键；fix_commit 支持短/长 SHA 前缀匹配。 */
export function matchUpstreamAnchors(
  left: readonly UpstreamAnchor[],
  right: readonly UpstreamAnchor[],
): string[] {
  if (left.length === 0 || right.length === 0) return [];
  const matched = new Set<string>();
  const rightExact = new Set(right.map((anchor) => anchor.key));
  const rightCommits = right.filter((anchor) => anchor.kind === "fix_commit");

  for (const anchor of left) {
    if (anchor.kind === "fix_commit") {
      const peer = rightCommits.find((candidate) => sameCommitSha(anchor.value, candidate.value));
      if (peer) {
        const canonicalValue = anchor.value.length <= peer.value.length ? anchor.value : peer.value;
        matched.add(`fix_commit:${canonicalValue}`);
      }
      continue;
    }
    if (rightExact.has(anchor.key)) matched.add(anchor.key);
  }
  return [...matched].sort();
}

const CONFLICT_CHECK_KINDS: readonly UpstreamAnchorKind[] = ["bug", "cve", "ghsa", "ossfuzz"];

/**
 * 双方均在同一种上游漏洞标识（bug/cve/ghsa/ossfuzz）上声明了主锚点且完全无交集时，
 * 判定存在明确的上游编号冲突，防止同文件相似描述误合并。
 */
export function hasConflictingUpstreamAnchors(
  left: readonly UpstreamAnchor[],
  right: readonly UpstreamAnchor[],
): boolean {
  if (left.length === 0 || right.length === 0) return false;
  if (matchUpstreamAnchors(left, right).length > 0) return false;
  for (const kind of CONFLICT_CHECK_KINDS) {
    const leftKind = left.filter((anchor) => anchor.kind === kind);
    const rightKind = right.filter((anchor) => anchor.kind === kind);
    if (leftKind.length > 0 && rightKind.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 清理 location 中的仓库/提交前缀与版本括号后缀，产出用于精确匹配和文件级匹配的规范路径。
 * 示例：
 * - `chromium/src@abc1234def:third_party/blink/node.cc:120` → exact=`third_party/blink/node.cc:120`, file=`third_party/blink/node.cc`
 * - `third_party/blink/node.cc:120 (M159 abc1234def)` → exact=`third_party/blink/node.cc:120`, file=`third_party/blink/node.cc`
 * - `./third_party/blink/node.cc#L120-L135` → exact=`third_party/blink/node.cc:120-135`, file=`third_party/blink/node.cc`
 */
export function stripLocationDecorations(location: string | null | undefined): {
  exactRaw: string;
  fileRaw: string;
} {
  let cleaned = String(location ?? "").trim().replaceAll("\\", "/");
  if (!cleaned) return { exactRaw: "", fileRaw: "" };

  // 1. 循环剥离尾部括号备注，例如 `(M159 abc1234)`、`（commit deadbeef）`、`(Foo::Bar)`
  while (true) {
    const next = cleaned.replace(/\s*(?:\([^()]*\)|（[^（）]*）)\s*$/u, "").trim();
    if (!next || next === cleaned) break;
    cleaned = next;
  }

  // 2. 剥离仓库@提交/分支前缀，如 `chromium/src@abc1234:`、`repo@refs/heads/main:`、`chromium/src@abc1234/`（不碰 http(s):// URL）
  if (!/^https?:\/\//iu.test(cleaned)) {
    cleaned = cleaned.replace(/^[a-z0-9._-]+(?:\/[a-z0-9._-]+){0,3}@[a-z0-9._/-]+:\s*/iu, "").trim();
    cleaned = cleaned.replace(/^[a-z0-9._-]+(?:\/[a-z0-9._-]+){0,3}@[0-9a-f]{7,40}\//iu, "").trim();
  }

  // 3. 剥离路径中嵌入的 `@<commit-sha>` 或 `@M159` / `@v1.2.3` 版本标记（保留 npm `@scope/pkg`）
  cleaned = cleaned.replace(/@(?:[0-9a-f]{7,40}|[mv]\d[a-z0-9._-]*)(?=(?::|#|$|\s))/giu, "");

  // 4. 统一 GitHub/Gitiles 风格行号 `#L120` / `#L120-L145` 为 `:120` / `:120-145`
  cleaned = cleaned.replace(/#L(\d+)(?:-L?(\d+))?$/iu, (_m, start: string, end?: string) =>
    end ? `:${start}-${end}` : `:${start}`,
  );

  // 5. 去掉多余前导 `./` 与 `/`（仅对非 URL 路径）
  if (!/^https?:\/\//iu.test(cleaned)) {
    cleaned = cleaned.replace(/^(?:\.\/)+/u, "").replace(/^\/+/u, "");
  }

  // 6. 去掉尾部行号/行范围/列号，得到文件级路径
  const fileRaw = cleaned.replace(/:\d+(?:-\d+)?(?::\d+)?$/u, "").trim();
  return { exactRaw: cleaned.trim(), fileRaw };
}

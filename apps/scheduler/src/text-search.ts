/**
 * 中英文（CJK + ASCII/Unicode）分词检索与确定性相关性打分工具（#1790）。
 *
 * 供 `search_project_knowledge` 与 `list_shared_assets` 共用：
 * - 按空白、标点及 CJK/非 CJK 边界拆词，避免空格分隔的多词查询因整串 `.includes()` 退化为 0 命中。
 * - 支持连字符/下划线/点/冒号等标识符宽松归一化（如 `pre-auth` 兼容 `pre_auth` / `pre auth`）。
 * - 对 4 字及以上的连续中文短语（如「网关鉴权绕过」）保留完整词项优先，同时提供 ≥2 个不同二元组的次级召回，避免单字或单二元组误命中。
 * - 全部打分项均为纯整数，配合调用方稳定 tie-breaker 保证跨页游标翻页 100% 确定性。
 */

const CJK_RUN_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/u;
// 使用贪婪量词确保 `pre-auth`、`sw:openharmony:16.0`、`v1.2.3` 保持完整词项。
const QUERY_TOKEN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|(?:(?![\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[\p{L}\p{N}])+(?:[-_.:](?:(?![\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[\p{L}\p{N}])+)+|(?:(?![\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[\p{L}\p{N}])+/gu;
const RELAXED_SEPARATOR_RE = /[-_.:/\\]+/gu;
const WHITESPACE_RE = /\s+/gu;

export const MAX_SEARCH_QUERY_TERMS = 24;

export interface SearchQueryTerm {
  readonly raw: string;
  readonly relaxed: string;
  readonly isCjk: boolean;
  /** 仅针对长度 ≥ 4 的中文词项生成去重二元组，用于无空格中文长短语的次级召回。 */
  readonly bigrams: readonly string[];
}

export interface ParsedSearchQuery {
  readonly normalized: string;
  readonly relaxed: string;
  readonly terms: readonly SearchQueryTerm[];
}

export interface NormalizedSearchField {
  readonly normalized: string;
  readonly relaxed: string;
}

export interface SearchTermMatchDetail {
  readonly matched: boolean;
  /** 完整命中的词项数（精确或分隔符宽松匹配）。 */
  readonly matchedTerms: number;
  /** 整串查询连续命中的标记（1 或 0）。 */
  readonly fullPhraseHit: 0 | 1;
  /** 未完整命中但命中 ≥ 2 个不同二元组的长中文词项数。 */
  readonly partialTerms: number;
}

export function normalizeSearchText(value: string | null | undefined): string {
  return String(value ?? "").normalize("NFKC").toLocaleLowerCase().replace(WHITESPACE_RE, " ").trim();
}

export function relaxSearchText(normalized: string): string {
  return normalized.replace(RELAXED_SEPARATOR_RE, " ").replace(WHITESPACE_RE, " ").trim();
}

export function prepareSearchField(value: string | null | undefined): NormalizedSearchField {
  const normalized = normalizeSearchText(value);
  return { normalized, relaxed: relaxSearchText(normalized) };
}

function buildCjkBigrams(value: string): readonly string[] {
  const chars = [...value];
  if (chars.length < 4) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i + 1 < chars.length; i += 1) {
    const bigram = `${chars[i]!}${chars[i + 1]!}`;
    if (!seen.has(bigram)) {
      seen.add(bigram);
      out.push(bigram);
    }
  }
  return out;
}

function makeTerm(raw: string): SearchQueryTerm {
  const isCjk = CJK_RUN_RE.test(raw);
  return {
    raw,
    relaxed: relaxSearchText(raw),
    isCjk,
    bigrams: isCjk ? buildCjkBigrams(raw) : [],
  };
}

/** 将自由文本检索串拆分为去重后的中英文词项集合。 */
export function parseSearchQuery(rawQuery: string | null | undefined): ParsedSearchQuery {
  const normalized = normalizeSearchText(rawQuery);
  if (!normalized) return { normalized: "", relaxed: "", terms: [] };
  const relaxed = relaxSearchText(normalized);
  const seen = new Set<string>();
  const terms: SearchQueryTerm[] = [];
  for (const match of normalized.match(QUERY_TOKEN_RE) ?? []) {
    if (!match || seen.has(match)) continue;
    seen.add(match);
    terms.push(makeTerm(match));
    if (terms.length >= MAX_SEARCH_QUERY_TERMS) break;
  }
  if (terms.length === 0) {
    terms.push(makeTerm(normalized));
  }
  return { normalized, relaxed, terms };
}

/** 判断单个词项是否精确/宽松命中目标字段。 */
export function matchesSearchTermDirect(
  field: NormalizedSearchField,
  term: SearchQueryTerm,
  extraTokens: readonly string[] = [],
): boolean {
  if (!field.normalized) return false;
  if (field.normalized.includes(term.raw)) return true;
  if (term.relaxed && term.relaxed !== term.raw && field.relaxed.includes(term.relaxed)) return true;
  for (const extra of extraTokens) {
    if (!extra) continue;
    if (field.normalized.includes(extra) || field.relaxed.includes(extra)) return true;
  }
  return false;
}

/** 判断长中文词项是否满足次级二元组召回（至少 2 个不同二元组命中）。 */
export function matchesSearchTermCjkPartial(field: NormalizedSearchField, term: SearchQueryTerm): boolean {
  if (!field.normalized || term.bigrams.length < 2) return false;
  let hits = 0;
  for (const bigram of term.bigrams) {
    if (field.normalized.includes(bigram)) {
      hits += 1;
      if (hits >= 2) return true;
    }
  }
  return false;
}

/** 评估已解析查询与目标字段的匹配结果与确定性整数相关性指标。 */
export function matchParsedSearchQuery(
  field: NormalizedSearchField,
  parsed: ParsedSearchQuery,
  extraTokensForTerm?: (term: SearchQueryTerm) => readonly string[],
): SearchTermMatchDetail {
  if (!parsed.normalized) {
    return { matched: true, matchedTerms: 0, fullPhraseHit: 0, partialTerms: 0 };
  }
  if (!field.normalized) {
    return { matched: false, matchedTerms: 0, fullPhraseHit: 0, partialTerms: 0 };
  }
  let matchedTerms = 0;
  let partialTerms = 0;
  for (const term of parsed.terms) {
    const extras = extraTokensForTerm ? extraTokensForTerm(term) : [];
    if (matchesSearchTermDirect(field, term, extras)) {
      matchedTerms += 1;
    } else if (matchesSearchTermCjkPartial(field, term)) {
      partialTerms += 1;
    }
  }
  const fullPhraseHit: 0 | 1 =
    field.normalized.includes(parsed.normalized)
    || (parsed.relaxed.length > 0 && field.relaxed.includes(parsed.relaxed))
      ? 1
      : 0;
  const matched = matchedTerms > 0 || partialTerms > 0 || fullPhraseHit === 1;
  return { matched, matchedTerms, fullPhraseHit, partialTerms };
}

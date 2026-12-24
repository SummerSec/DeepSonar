import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export type SchemaTableMap = Map<string, Set<string>>;

export type SqlExprKind =
  | "value"
  | "sql_json"
  | "sql_array"
  | "sql_helper"
  | "sql_unsafe"
  | "sql_fragment";

export interface ExtractedSqlExpr {
  index: number;
  text: string;
  kind: SqlExprKind;
  /** 当表达式为对象字面量或对象数组字面量的 postgres.js helper（如 tx({ col: val })）时记录静态键名。 */
  helperObjectKeys?: string[];
}

export interface ExtractedSqlTemplate {
  filePath: string;
  line: number;
  tag: string;
  rawQuasis: string[];
  expressions: ExtractedSqlExpr[];
  /** 用 `$1`/`$2` 替换普通值与 `sql.json`，用占位标记替换 helper/fragment 后的可解析 SQL。 */
  normalizedSql: string;
  /** 是否嵌套在另一条 SQL 模板插值内（如条件拼接子句 `cond ? sql\`AND ...\` : sql\`\``）。 */
  isNestedFragment: boolean;
}

export type TokenKind = "word" | "quoted" | "string" | "number" | "placeholder" | "op" | "punct";

export interface SqlToken {
  kind: TokenKind;
  raw: string;
  /** 小写化标识符/关键字值（对 quoted 去掉外层双引号并还原 `""`）。 */
  value: string;
}

export const NON_SQL_TAGS = new Set([
  "String.raw", "css", "html", "gql", "graphql", "dedent", "md", "yaml", "regex", "re",
]);

export const PG_SYSTEM_COLUMNS = new Set([
  "ctid", "xmin", "xmax", "cmin", "cmax", "tableoid",
]);

export const PG_SYSTEM_SCHEMAS = new Set([
  "pg_catalog", "information_schema", "pg_toast", "pg_temp",
]);

const TABLE_CONSTRAINT_STARTERS = new Set([
  "constraint", "primary", "unique", "check", "foreign", "exclude", "like",
]);

export const SQL_NON_ALIAS_KEYWORDS = new Set([
  "where", "join", "inner", "left", "right", "full", "cross", "natural", "on", "using",
  "group", "having", "window", "order", "limit", "offset", "fetch", "for", "union",
  "intersect", "except", "set", "returning", "values", "into", "as", "lateral", "only",
  "outer", "and", "or", "not", "when", "then", "else", "end", "do", "conflict", "select",
  "from", "with", "over", "filter", "distinct", "all", "case", "cast", "default", "null",
  "true", "false", "is", "in", "between", "like", "ilike", "exists", "any", "some", "lock",
  "wait", "nowait", "skip", "of", "asc", "desc", "nulls", "first", "last", "rows", "range",
  "groups", "partition", "by", "to", "at", "time", "zone", "collate",
]);

export const SQL_EXPRESSION_KEYWORDS = new Set([
  ...SQL_NON_ALIAS_KEYWORDS,
  "current_timestamp", "current_date", "current_time", "localtime", "localtimestamp",
  "current_user", "session_user", "user", "interval", "epoch", "similar", "escape", "array",
  "row", "extract", "coalesce", "nullif", "greatest", "least", "pg_catalog",
  "information_schema", "public", "excluded", "unknown", "both", "leading", "trailing",
  "symmetric", "asymmetric", "ordinality", "materialized", "recursive", "nothing", "update",
  "delete", "insert", "create", "alter", "drop", "table", "index", "view", "text", "int",
  "integer", "bigint", "smallint", "boolean", "bool", "json", "jsonb", "uuid", "timestamptz",
  "timestamp", "numeric", "real", "double", "precision", "bytea", "varchar", "char", "date",
]);

export const COMPARISON_OPS = new Set([
  "=", "<>", "!=", "<", "<=", ">", ">=", "~", "~*", "!~", "!~*", "@>", "<@", "?", "?|", "?&",
]);

export const DEFAULT_SCAN_ROOTS = [
  "apps/scheduler/src",
  "apps/image-admission/src",
  "packages",
] as const;

export function repoRootFromModuleUrl(metaUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), "../../..");
}

export function tokenizeSql(sqlText: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = sqlText.length;
  let i = 0;

  while (i < len) {
    const ch = sqlText[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "-" && sqlText[i + 1] === "-") {
      i += 2;
      while (i < len && sqlText[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sqlText[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sqlText[i] === "/" && sqlText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sqlText[i] === "*" && sqlText[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if ((ch === "E" || ch === "e") && sqlText[i + 1] === "'") {
      let j = i + 2;
      while (j < len) {
        if (sqlText[j] === "\\") {
          j += 2;
          continue;
        }
        if (sqlText[j] === "'") {
          if (sqlText[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      const raw = sqlText.slice(i, j);
      tokens.push({ kind: "string", raw, value: raw });
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sqlText[j] === "'") {
          if (sqlText[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      const raw = sqlText.slice(i, j);
      tokens.push({ kind: "string", raw, value: raw });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let inner = "";
      while (j < len) {
        if (sqlText[j] === '"') {
          if (sqlText[j + 1] === '"') {
            inner += '"';
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        inner += sqlText[j];
        j += 1;
      }
      const raw = sqlText.slice(i, j);
      tokens.push({ kind: "quoted", raw, value: inner.toLowerCase() });
      i = j;
      continue;
    }
    if (ch === "$") {
      const rest = sqlText.slice(i);
      const markerMatch = rest.match(/^\$__(?:HELPER|FRAGMENT)_\d+__/);
      if (markerMatch) {
        const raw = markerMatch[0];
        tokens.push({ kind: "placeholder", raw, value: raw });
        i += raw.length;
        continue;
      }
      const paramMatch = rest.match(/^\$\d+/);
      if (paramMatch) {
        const raw = paramMatch[0];
        tokens.push({ kind: "placeholder", raw, value: raw });
        i += raw.length;
        continue;
      }
      const dollarTagMatch = rest.match(/^\$[A-Za-z_]?[A-Za-z0-9_]*\$/);
      if (dollarTagMatch) {
        const tag = dollarTagMatch[0];
        const endIdx = sqlText.indexOf(tag, i + tag.length);
        const endPos = endIdx === -1 ? len : endIdx + tag.length;
        const raw = sqlText.slice(i, endPos);
        tokens.push({ kind: "string", raw, value: raw });
        i = endPos;
        continue;
      }
    }
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < len && /[0-9_]/.test(sqlText[j]!)) j += 1;
      if (sqlText[j] === "." && j + 1 < len && /[0-9]/.test(sqlText[j + 1]!)) {
        j += 1;
        while (j < len && /[0-9_]/.test(sqlText[j]!)) j += 1;
      }
      if ((sqlText[j] === "e" || sqlText[j] === "E") && j + 1 < len) {
        let k = j + 1;
        if (sqlText[k] === "+" || sqlText[k] === "-") k += 1;
        if (k < len && /[0-9]/.test(sqlText[k]!)) {
          j = k + 1;
          while (j < len && /[0-9_]/.test(sqlText[j]!)) j += 1;
        }
      }
      const raw = sqlText.slice(i, j);
      tokens.push({ kind: "number", raw, value: raw });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(sqlText[j]!)) j += 1;
      const raw = sqlText.slice(i, j);
      tokens.push({ kind: "word", raw, value: raw.toLowerCase() });
      i = j;
      continue;
    }
    if ("(),.;[]".includes(ch)) {
      tokens.push({ kind: "punct", raw: ch, value: ch });
      i += 1;
      continue;
    }
    const three = sqlText.slice(i, i + 3);
    if (three === "->>" || three === "#>>" || three === "!~*") {
      tokens.push({ kind: "op", raw: three, value: three });
      i += 3;
      continue;
    }
    const two = sqlText.slice(i, i + 2);
    if (
      two === "->" || two === "#>" || two === "::" || two === "||" || two === "<>" ||
      two === "!=" || two === "<=" || two === ">=" || two === "@>" || two === "<@" ||
      two === "?|" || two === "?&" || two === "~*" || two === "!~" || two === ":=" || two === "=>"
    ) {
      tokens.push({ kind: "op", raw: two, value: two });
      i += 2;
      continue;
    }
    tokens.push({ kind: "op", raw: ch, value: ch });
    i += 1;
  }

  return tokens;
}

export function isIdentToken(tok: SqlToken | undefined): boolean {
  return Boolean(tok && (tok.kind === "word" || tok.kind === "quoted"));
}

export function isUnquotedWord(tok: SqlToken | undefined, word: string): boolean {
  return Boolean(tok && tok.kind === "word" && tok.value === word);
}

export function findMatchingParen(tokens: readonly SqlToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind === "punct" && t.value === "(") depth += 1;
    else if (t.kind === "punct" && t.value === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

export function splitTopLevelCommas(tokens: readonly SqlToken[]): SqlToken[][] {
  const parts: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.kind === "punct" && (tok.value === "(" || tok.value === "[")) {
      depth += 1;
      current.push(tok);
    } else if (tok.kind === "punct" && (tok.value === ")" || tok.value === "]")) {
      depth = Math.max(0, depth - 1);
      current.push(tok);
    } else if (depth === 0 && tok.kind === "punct" && tok.value === ",") {
      parts.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

export function readQualifiedName(
  tokens: readonly SqlToken[],
  startIdx: number,
): { schema: string | null; name: string; nextIdx: number } | null {
  const first = tokens[startIdx];
  if (!isIdentToken(first)) return null;
  if (
    tokens[startIdx + 1]?.kind === "punct" &&
    tokens[startIdx + 1]!.value === "." &&
    isIdentToken(tokens[startIdx + 2])
  ) {
    return { schema: first!.value, name: tokens[startIdx + 2]!.value, nextIdx: startIdx + 3 };
  }
  return { schema: null, name: first!.value, nextIdx: startIdx + 1 };
}

/**
 * 解析 schema.sql 中的全部 `CREATE TABLE` 与 `ALTER TABLE ... ADD/DROP/RENAME COLUMN`。
 */
export function parseSchemaSql(schemaSql: string): SchemaTableMap {
  const tokens = tokenizeSql(schemaSql);
  const tables: SchemaTableMap = new Map();

  let i = 0;
  while (i < tokens.length) {
    if (isUnquotedWord(tokens[i], "create")) {
      let j = i + 1;
      while (
        isUnquotedWord(tokens[j], "unlogged") ||
        isUnquotedWord(tokens[j], "temp") ||
        isUnquotedWord(tokens[j], "temporary")
      ) {
        j += 1;
      }
      if (isUnquotedWord(tokens[j], "table")) {
        j += 1;
        if (
          isUnquotedWord(tokens[j], "if") &&
          isUnquotedWord(tokens[j + 1], "not") &&
          isUnquotedWord(tokens[j + 2], "exists")
        ) {
          j += 3;
        }
        const qname = readQualifiedName(tokens, j);
        if (qname) {
          j = qname.nextIdx;
          if (tokens[j]?.kind === "punct" && tokens[j]!.value === "(") {
            const closeIdx = findMatchingParen(tokens, j);
            const cols = tables.get(qname.name) ?? new Set<string>();
            for (const entry of splitTopLevelCommas(tokens.slice(j + 1, closeIdx))) {
              const first = entry[0];
              if (!isIdentToken(first)) continue;
              if (first!.kind === "word" && TABLE_CONSTRAINT_STARTERS.has(first!.value)) continue;
              cols.add(first!.value);
            }
            tables.set(qname.name, cols);
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    if (isUnquotedWord(tokens[i], "alter") && isUnquotedWord(tokens[i + 1], "table")) {
      let j = i + 2;
      if (isUnquotedWord(tokens[j], "if") && isUnquotedWord(tokens[j + 1], "exists")) j += 2;
      if (isUnquotedWord(tokens[j], "only")) j += 1;
      const qname = readQualifiedName(tokens, j);
      if (qname) {
        j = qname.nextIdx;
        let semi = j;
        let depth = 0;
        while (semi < tokens.length) {
          const tok = tokens[semi]!;
          if (tok.kind === "punct" && tok.value === "(") depth += 1;
          else if (tok.kind === "punct" && tok.value === ")") depth = Math.max(0, depth - 1);
          else if (depth === 0 && tok.kind === "punct" && tok.value === ";") break;
          semi += 1;
        }
        for (const action of splitTopLevelCommas(tokens.slice(j, semi))) {
          if (action.length === 0) continue;
          if (isUnquotedWord(action[0], "add")) {
            let k = 1;
            const explicitColumn = isUnquotedWord(action[k], "column");
            if (explicitColumn) k += 1;
            if (
              isUnquotedWord(action[k], "if") &&
              isUnquotedWord(action[k + 1], "not") &&
              isUnquotedWord(action[k + 2], "exists")
            ) {
              k += 3;
            }
            const colTok = action[k];
            if (
              isIdentToken(colTok) &&
              (explicitColumn || !(colTok!.kind === "word" && TABLE_CONSTRAINT_STARTERS.has(colTok!.value)))
            ) {
              const cols = tables.get(qname.name) ?? new Set<string>();
              cols.add(colTok!.value);
              tables.set(qname.name, cols);
            }
          } else if (isUnquotedWord(action[0], "drop") && isUnquotedWord(action[1], "column")) {
            let k = 2;
            if (isUnquotedWord(action[k], "if") && isUnquotedWord(action[k + 1], "exists")) k += 2;
            if (isIdentToken(action[k])) tables.get(qname.name)?.delete(action[k]!.value);
          } else if (isUnquotedWord(action[0], "rename")) {
            let k = 1;
            if (isUnquotedWord(action[k], "column")) k += 1;
            if (
              isIdentToken(action[k]) &&
              isUnquotedWord(action[k + 1], "to") &&
              isIdentToken(action[k + 2])
            ) {
              const cols = tables.get(qname.name);
              if (cols?.has(action[k]!.value)) {
                cols.delete(action[k]!.value);
                cols.add(action[k + 2]!.value);
              }
            }
          }
        }
        i = semi + 1;
        continue;
      }
    }

    i += 1;
  }

  return tables;
}

function unwrapParensAndCasts(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else break;
  }
  return cur;
}

function containsNestedTaggedTemplate(node: ts.Node): boolean {
  let found = false;
  function walk(n: ts.Node) {
    if (found) return;
    if (ts.isTaggedTemplateExpression(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function extractStaticObjectKeys(expr: ts.Expression): string[] | undefined {
  const unwrapped = unwrapParensAndCasts(expr);
  const extractFromObj = (obj: ts.ObjectLiteralExpression): string[] => {
    const keys: string[] = [];
    for (const prop of obj.properties) {
      if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
        if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
          keys.push(prop.name.text.toLowerCase());
        }
      }
    }
    return keys;
  };
  if (ts.isObjectLiteralExpression(unwrapped)) {
    const keys = extractFromObj(unwrapped);
    return keys.length > 0 ? keys : undefined;
  }
  if (ts.isArrayLiteralExpression(unwrapped) && unwrapped.elements.length > 0) {
    const first = unwrapped.elements[0];
    if (first && ts.isExpression(first)) {
      const inner = unwrapParensAndCasts(first);
      if (ts.isObjectLiteralExpression(inner)) {
        const keys = extractFromObj(inner);
        return keys.length > 0 ? keys : undefined;
      }
    }
  }
  return undefined;
}

function normalizeTagName(tagExpr: ts.LeftHandSideExpression, sf: ts.SourceFile): string {
  const unwrapped = ts.isExpression(tagExpr) ? unwrapParensAndCasts(tagExpr) : tagExpr;
  return unwrapped.getText(sf).replace(/\s+/g, " ").trim();
}

function containsSqlJsonCall(node: ts.Node): boolean {
  let found = false;
  function walk(n: ts.Node) {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "json"
    ) {
      found = true;
      return;
    }
    if (ts.isFunctionLike(n)) return;
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function containsUnawaitedSqlTemplate(node: ts.Node, sf: ts.SourceFile): boolean {
  let found = false;
  function walk(n: ts.Node) {
    if (found || ts.isAwaitExpression(n) || ts.isFunctionLike(n)) return;
    if (ts.isTaggedTemplateExpression(n) && !NON_SQL_TAGS.has(normalizeTagName(n.tag, sf))) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function functionReturnsSqlTemplate(fn: ts.FunctionLikeDeclaration, sf: ts.SourceFile): boolean {
  if (!fn.body) return false;
  if (!ts.isBlock(fn.body)) return containsUnawaitedSqlTemplate(fn.body, sf);
  let found = false;
  function walk(n: ts.Node) {
    if (found || (ts.isFunctionLike(n) && n !== fn)) return;
    if (ts.isReturnStatement(n) && n.expression && containsUnawaitedSqlTemplate(n.expression, sf)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(fn.body);
  return found;
}

function collectFileSqlFragmentSymbols(sf: ts.SourceFile): {
  fragmentVars: Set<string>;
  fragmentFns: Set<string>;
} {
  const fragmentVars = new Set<string>();
  const fragmentFns = new Set<string>();

  function visit(n: ts.Node) {
    if (ts.isFunctionDeclaration(n) && n.name && functionReturnsSqlTemplate(n, sf)) {
      fragmentFns.add(n.name.text);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrapParensAndCasts(n.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        if (functionReturnsSqlTemplate(init, sf)) fragmentFns.add(n.name.text);
      } else if (containsUnawaitedSqlTemplate(init, sf)) {
        fragmentVars.add(n.name.text);
      }
    } else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(n.left) &&
      containsUnawaitedSqlTemplate(n.right, sf)
    ) {
      fragmentVars.add(n.left.text);
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);

  if (fragmentFns.size > 0) {
    function visitDerived(n: ts.Node) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrapParensAndCasts(n.initializer);
        if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && fragmentFns.has(init.expression.text)) {
          fragmentVars.add(n.name.text);
        }
      }
      ts.forEachChild(n, visitDerived);
    }
    visitDerived(sf);
  }

  return { fragmentVars, fragmentFns };
}

function isSqlDbTagIdentifier(expr: ts.Expression, tagName: string, sf: ts.SourceFile): boolean {
  const unwrapped = unwrapParensAndCasts(expr);
  if (
    ts.isCallExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    unwrapped.expression.text === "asSqlExecutor" &&
    unwrapped.arguments.length >= 1 &&
    ts.isExpression(unwrapped.arguments[0]!)
  ) {
    return isSqlDbTagIdentifier(unwrapped.arguments[0]!, tagName, sf);
  }
  const text = normalizeTagName(unwrapped as ts.LeftHandSideExpression, sf);
  return (
    text === tagName ||
    /^(?:sql|tx|db|conn|client|database|query|batch|batchTx|rowTx|spSql|nested|executor)$/.test(text) ||
    /\.(?:sql|tx|db)$/.test(text)
  );
}

function classifySqlExpression(
  expr: ts.Expression,
  tagName: string,
  sf: ts.SourceFile,
  symbols: { fragmentVars: Set<string>; fragmentFns: Set<string> },
): { kind: SqlExprKind; helperObjectKeys?: string[] } {
  const unwrapped = unwrapParensAndCasts(expr);
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapped.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      if (callee.name.text === "json") return { kind: "sql_json" };
      if (callee.name.text === "array") return { kind: "sql_array" };
      if (callee.name.text === "unsafe") return { kind: "sql_unsafe" };
    }
    const calleeText = normalizeTagName(callee as ts.LeftHandSideExpression, sf);
    if (
      calleeText === tagName ||
      /^(?:sql|tx|db|conn|client|database|query|batch|batchTx|rowTx|spSql|nested|executor)$/.test(calleeText) ||
      /\.(?:sql|tx|db)$/.test(calleeText)
    ) {
      const firstArg = unwrapped.arguments[0];
      const helperObjectKeys =
        firstArg && ts.isExpression(firstArg) ? extractStaticObjectKeys(firstArg) : undefined;
      return { kind: "sql_helper", helperObjectKeys };
    }
    if (ts.isIdentifier(callee) && symbols.fragmentFns.has(callee.text)) {
      return { kind: "sql_fragment" };
    }
    if (unwrapped.arguments.some((arg) => isSqlDbTagIdentifier(arg, tagName, sf))) {
      return { kind: "sql_fragment" };
    }
  }
  if (containsNestedTaggedTemplate(unwrapped)) return { kind: "sql_fragment" };
  if (containsSqlJsonCall(unwrapped)) return { kind: "sql_json" };
  if (ts.isIdentifier(unwrapped) && symbols.fragmentVars.has(unwrapped.text)) return { kind: "sql_fragment" };
  const text = unwrapped.getText(sf).trim();
  if (
    /^(?:[A-Za-z_][A-Za-z0-9_]*\.)*(?:[a-z][A-Za-z0-9_]*(?:Sql|Clause|Fragment|Filter|Condition|Conditions|OrderBy|Predicate|Patch|Where|Joins|Columns|Returning))$/.test(
      text,
    )
  ) {
    return { kind: "sql_fragment" };
  }
  return { kind: "value" };
}

/**
 * 使用 TypeScript AST 提取单文件中的全部 SQL 模板字面量。
 */
export function extractSqlTemplatesFromSource(
  filePath: string,
  sourceText: string,
): ExtractedSqlTemplate[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const symbols = collectFileSqlFragmentSymbols(sf);
  const templates: ExtractedSqlTemplate[] = [];

  function visit(node: ts.Node, insideSqlTemplate: boolean) {
    if (ts.isTaggedTemplateExpression(node)) {
      const tag = normalizeTagName(node.tag, sf);
      if (!NON_SQL_TAGS.has(tag)) {
        const rawQuasis: string[] = [];
        const expressions: ExtractedSqlExpr[] = [];
        if (ts.isNoSubstitutionTemplateLiteral(node.template)) {
          rawQuasis.push(node.template.text);
        } else {
          rawQuasis.push(node.template.head.text);
          node.template.templateSpans.forEach((span, idx) => {
            const classified = classifySqlExpression(span.expression, tag, sf, symbols);
            expressions.push({
              index: idx,
              text: span.expression.getText(sf),
              kind: classified.kind,
              helperObjectKeys: classified.helperObjectKeys,
            });
            rawQuasis.push(span.literal.text);
          });
        }
        let normalizedSql = rawQuasis[0] ?? "";
        let paramNum = 1;
        for (let idx = 0; idx < expressions.length; idx += 1) {
          const expr = expressions[idx]!;
          if (expr.kind === "sql_helper") normalizedSql += ` $__HELPER_${idx}__ `;
          else if (expr.kind === "sql_fragment" || expr.kind === "sql_unsafe") normalizedSql += ` $__FRAGMENT_${idx}__ `;
          else {
            normalizedSql += ` $${paramNum} `;
            paramNum += 1;
          }
          normalizedSql += rawQuasis[idx + 1] ?? "";
        }
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        templates.push({
          filePath,
          line,
          tag,
          rawQuasis,
          expressions,
          normalizedSql,
          isNestedFragment: insideSqlTemplate,
        });
        ts.forEachChild(node, (child) => visit(child, true));
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, insideSqlTemplate));
  }

  visit(sf, false);
  return templates;
}

/** 枚举目标目录下全部生产 TypeScript 文件（排除测试、夹具、声明文件与构建产物）。 */
export function listProductionTsFiles(
  repoRoot: string,
  scanRoots: readonly string[] = DEFAULT_SCAN_ROOTS,
): string[] {
  const results: string[] = [];
  const excludedDirs = new Set(["node_modules", "dist", "build", ".git", "coverage"]);

  function walk(absDir: string) {
    if (!existsSync(absDir)) return;
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (excludedDirs.has(entry.name)) continue;
        walk(absPath);
      } else if (
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".d.ts") &&
        !entry.name.endsWith(".fixture.ts") &&
        !entry.name.endsWith("-fixture.ts")
      ) {
        results.push(path.relative(repoRoot, absPath).split(path.sep).join("/"));
      }
    }
  }

  for (const relRoot of scanRoots) walk(path.join(repoRoot, relRoot));
  return results;
}

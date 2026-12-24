import { readFileSync } from "node:fs";
import path from "node:path";
import {
  COMPARISON_OPS,
  DEFAULT_SCAN_ROOTS,
  PG_SYSTEM_COLUMNS,
  PG_SYSTEM_SCHEMAS,
  SQL_EXPRESSION_KEYWORDS,
  SQL_NON_ALIAS_KEYWORDS,
  extractSqlTemplatesFromSource,
  findMatchingParen,
  isIdentToken,
  isUnquotedWord,
  listProductionTsFiles,
  parseSchemaSql,
  readQualifiedName,
  repoRootFromModuleUrl,
  splitTopLevelCommas,
  tokenizeSql,
  type ExtractedSqlExpr,
  type ExtractedSqlTemplate,
  type SchemaTableMap,
  type SqlExprKind,
  type SqlToken,
} from "./sql-template-extract-gate.js";

export {
  DEFAULT_SCAN_ROOTS,
  extractSqlTemplatesFromSource,
  listProductionTsFiles,
  parseSchemaSql,
  repoRootFromModuleUrl,
  type ExtractedSqlExpr,
  type ExtractedSqlTemplate,
  type SchemaTableMap,
  type SqlExprKind,
};

export type SqlViolationKind =
  | "insert_column"
  | "update_column"
  | "on_conflict_column"
  | "returning_column"
  | "qualified_column"
  | "where_column"
  | "helper_column";

export interface SqlSchemaViolation {
  filePath: string;
  line: number;
  kind: SqlViolationKind;
  table: string;
  column: string;
  qualifier?: string;
  message: string;
  sqlPreview: string;
}

export interface SqlGateScanSummary {
  tablesCount: number;
  filesScanned: number;
  templatesScanned: number;
  violations: SqlSchemaViolation[];
}

type AliasTarget =
  | { kind: "table"; tableName: string }
  | { kind: "cte"; cteName: string; columns: Set<string> | null }
  | { kind: "subquery"; columns: Set<string> | null }
  | { kind: "function"; columns: Set<string> | null }
  | { kind: "system" };

interface QueryScope {
  parent: QueryScope | null;
  ctes: Map<string, Set<string> | null>;
  aliases: Map<string, AliasTarget>;
  primaryDmlTable: string | null;
  hasOtherTablesInDml: boolean;
}

const POST_FROM_CLAUSES = new Set([
  "group", "having", "window", "order", "limit", "offset", "fetch", "for",
]);

const JOIN_STARTERS = new Set([
  "join", "inner", "left", "right", "full", "cross", "natural",
]);

const JOIN_MODIFIERS = new Set([
  "natural", "inner", "left", "right", "full", "outer", "cross", "join",
]);

const ON_CLAUSE_STOPS = new Set([
  ...JOIN_STARTERS, ...POST_FROM_CLAUSES, "where", "returning", "union", "intersect", "except",
]);

const WHERE_RHS_STOPS = new Set([
  "and", "or", ...POST_FROM_CLAUSES, "returning",
]);

const TABLE_POSITION_PREV = new Set([
  "from", "join", "into", "update", "only", "references", "table",
]);

function createScope(parent: QueryScope | null): QueryScope {
  return {
    parent,
    ctes: new Map(),
    aliases: new Map(),
    primaryDmlTable: null,
    hasOtherTablesInDml: false,
  };
}

function resolveCte(scope: QueryScope | null, name: string): Set<string> | null | undefined {
  let cur = scope;
  while (cur) {
    if (cur.ctes.has(name)) return cur.ctes.get(name);
    cur = cur.parent;
  }
  return undefined;
}

function resolveAlias(scope: QueryScope | null, name: string): AliasTarget | undefined {
  let cur = scope;
  while (cur) {
    const hit = cur.aliases.get(name);
    if (hit) return hit;
    cur = cur.parent;
  }
  return undefined;
}

function collectKnownColumnsInScopeChain(
  scope: QueryScope,
  schema: SchemaTableMap,
): { singleLocalTable: string | null; visibleColumns: Set<string> | null } {
  const localTargets = [...scope.aliases.entries()].filter(([alias]) => alias !== "excluded");
  const distinctLocalTables = new Set<string>();
  for (const [, target] of localTargets) {
    if (target.kind !== "table") return { singleLocalTable: null, visibleColumns: null };
    distinctLocalTables.add(target.tableName);
  }
  if (distinctLocalTables.size !== 1) return { singleLocalTable: null, visibleColumns: null };
  const singleLocalTable = [...distinctLocalTables][0]!;
  const localCols = schema.get(singleLocalTable);
  if (!localCols) return { singleLocalTable: null, visibleColumns: null };

  const visible = new Set<string>(localCols);
  let cur = scope.parent;
  while (cur) {
    for (const [alias, target] of cur.aliases.entries()) {
      if (alias === "excluded") continue;
      if (target.kind === "table") {
        const cols = schema.get(target.tableName);
        if (!cols) return { singleLocalTable: null, visibleColumns: null };
        for (const c of cols) visible.add(c);
      } else if ((target.kind === "cte" || target.kind === "subquery" || target.kind === "function") && target.columns) {
        for (const c of target.columns) visible.add(c);
      } else {
        return { singleLocalTable: null, visibleColumns: null };
      }
    }
    cur = cur.parent;
  }
  return { singleLocalTable, visibleColumns: visible };
}

function isPlaceholderFragment(tok: SqlToken | undefined): boolean {
  return Boolean(tok && tok.kind === "placeholder" && tok.value.startsWith("$__FRAGMENT_"));
}

function isPlaceholderHelper(tok: SqlToken | undefined): number | null {
  if (!tok || tok.kind !== "placeholder") return null;
  const m = tok.value.match(/^\$__HELPER_(\d+)__$/);
  return m ? Number(m[1]) : null;
}

function looksLikeSelectOrDml(tokens: readonly SqlToken[]): boolean {
  const first = tokens[0];
  if (!first || first.kind !== "word") return false;
  return (
    first.value === "select" ||
    first.value === "with" ||
    first.value === "insert" ||
    first.value === "update" ||
    first.value === "delete" ||
    first.value === "values"
  );
}

/** 尝试推断 SELECT 列表的确定性输出列名；出现 `*` 或无法唯一确定的表达式时返回 `null`。 */
function inferSelectOutputColumns(tokens: readonly SqlToken[]): Set<string> | null {
  let idx = 0;
  if (isUnquotedWord(tokens[idx], "with")) {
    let depth = 0;
    while (idx < tokens.length) {
      const t = tokens[idx]!;
      if (t.kind === "punct" && t.value === "(") depth += 1;
      else if (t.kind === "punct" && t.value === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && isUnquotedWord(t, "select")) break;
      idx += 1;
    }
  }
  if (!isUnquotedWord(tokens[idx], "select")) return null;
  idx += 1;
  if (isUnquotedWord(tokens[idx], "distinct")) {
    idx += 1;
    if (isUnquotedWord(tokens[idx], "on") && tokens[idx + 1]?.value === "(") {
      idx = findMatchingParen(tokens, idx + 1) + 1;
    }
  } else if (isUnquotedWord(tokens[idx], "all")) {
    idx += 1;
  }

  let endIdx = idx;
  let depth = 0;
  while (endIdx < tokens.length) {
    const t = tokens[endIdx]!;
    if (t.kind === "punct" && (t.value === "(" || t.value === "[")) depth += 1;
    else if (t.kind === "punct" && (t.value === ")" || t.value === "]")) depth = Math.max(0, depth - 1);
    else if (
      depth === 0 &&
      t.kind === "word" &&
      (t.value === "from" || t.value === "where" || t.value === "union" ||
        t.value === "intersect" || t.value === "except" || t.value === "group" ||
        t.value === "order" || t.value === "limit")
    ) {
      break;
    }
    endIdx += 1;
  }

  const selectItems = splitTopLevelCommas(tokens.slice(idx, endIdx));
  if (selectItems.length === 0) return null;
  const cols = new Set<string>();
  for (const item of selectItems) {
    if (item.length === 0) return null;
    if (item.some((t) => (t.kind === "op" && t.value === "*") || isPlaceholderFragment(t))) return null;
    if (item.length >= 2 && isUnquotedWord(item[item.length - 2], "as") && isIdentToken(item[item.length - 1])) {
      cols.add(item[item.length - 1]!.value);
      continue;
    }
    let coreEnd = item.length;
    for (let k = 0; k < item.length; k += 1) {
      if (item[k]!.kind === "op" && item[k]!.value === "::") {
        coreEnd = k;
        break;
      }
    }
    const core = item.slice(0, coreEnd);
    if (core.length === 1 && isIdentToken(core[0])) {
      cols.add(core[0]!.value);
      continue;
    }
    if (core.length === 3 && isIdentToken(core[0]) && core[1]!.value === "." && isIdentToken(core[2])) {
      cols.add(core[2]!.value);
      continue;
    }
    const last = item[item.length - 1]!;
    const prev = item[item.length - 2];
    if (
      isIdentToken(last) &&
      !(last.kind === "word" && SQL_NON_ALIAS_KEYWORDS.has(last.value)) &&
      prev &&
      (prev.value === ")" || isIdentToken(prev) || prev.kind === "string" || prev.kind === "number")
    ) {
      cols.add(last.value);
      continue;
    }
    return null;
  }
  return cols;
}

function previewSql(sqlText: string): string {
  return sqlText.replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * 对单条 SQL 模板执行静态 schema 校验，返回所有违例。
 */
export function validateSqlAgainstSchema(
  template: ExtractedSqlTemplate,
  schema: SchemaTableMap,
): SqlSchemaViolation[] {
  const tokens = tokenizeSql(template.normalizedSql);
  if (tokens.length === 0) return [];
  const violations: SqlSchemaViolation[] = [];
  const seenKeys = new Set<string>();
  const sqlPreview = previewSql(template.normalizedSql);

  const report = (
    kind: SqlViolationKind,
    table: string,
    column: string,
    message: string,
    qualifier?: string,
  ) => {
    const key = `${kind}:${table}:${qualifier ?? ""}:${column}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({
      filePath: template.filePath,
      line: template.line,
      kind,
      table,
      column,
      qualifier,
      message,
      sqlPreview,
    });
  };

  const checkColumnExists = (
    kind: SqlViolationKind,
    table: string,
    column: string,
    qualifier?: string,
  ) => {
    if (PG_SYSTEM_COLUMNS.has(column)) return;
    const cols = schema.get(table);
    if (!cols || cols.has(column)) return;
    report(
      kind,
      table,
      column,
      qualifier ? `列 ${qualifier}.${column} 在表 ${table} 中不存在` : `列 ${column} 在表 ${table} 中不存在`,
      qualifier,
    );
  };

  const validateHelperObjectKeys = (table: string, helperIdx: number) => {
    const expr = template.expressions[helperIdx];
    if (!expr?.helperObjectKeys) return;
    for (const col of expr.helperObjectKeys) checkColumnExists("helper_column", table, col);
  };

  const statements: SqlToken[][] = [];
  let curStmt: SqlToken[] = [];
  let parenDepth = 0;
  for (const tok of tokens) {
    if (tok.kind === "punct" && tok.value === "(") parenDepth += 1;
    else if (tok.kind === "punct" && tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
    if (parenDepth === 0 && tok.kind === "punct" && tok.value === ";") {
      if (curStmt.length > 0) statements.push(curStmt);
      curStmt = [];
    } else {
      curStmt.push(tok);
    }
  }
  if (curStmt.length > 0) statements.push(curStmt);

  function splitSetOperations(stmtTokens: readonly SqlToken[]): SqlToken[][] {
    const branches: SqlToken[][] = [];
    let start = 0;
    let depth = 0;
    for (let i = 0; i < stmtTokens.length; i += 1) {
      const t = stmtTokens[i]!;
      if (t.kind === "punct" && t.value === "(") depth += 1;
      else if (t.kind === "punct" && t.value === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && t.kind === "word" && (t.value === "union" || t.value === "intersect" || t.value === "except")) {
        branches.push(stmtTokens.slice(start, i));
        let next = i + 1;
        if (isUnquotedWord(stmtTokens[next], "all") || isUnquotedWord(stmtTokens[next], "distinct")) next += 1;
        start = next;
        i = next - 1;
      }
    }
    branches.push(stmtTokens.slice(start));
    return branches;
  }

  function readOptionalAlias(
    stmtTokens: readonly SqlToken[],
    startIdx: number,
  ): { alias: string | null; columnList: Set<string> | null; nextIdx: number } {
    let idx = startIdx;
    let hadAs = false;
    if (isUnquotedWord(stmtTokens[idx], "as")) {
      hadAs = true;
      idx += 1;
    }
    const cand = stmtTokens[idx];
    if (isIdentToken(cand) && (hadAs || !(cand!.kind === "word" && SQL_NON_ALIAS_KEYWORDS.has(cand!.value)))) {
      const alias = cand!.value;
      idx += 1;
      let columnList: Set<string> | null = null;
      if (stmtTokens[idx]?.kind === "punct" && stmtTokens[idx]!.value === "(") {
        const close = findMatchingParen(stmtTokens, idx);
        const parts = splitTopLevelCommas(stmtTokens.slice(idx + 1, close));
        if (parts.length > 0 && parts.every((p) => p.length === 1 && isIdentToken(p[0]))) {
          columnList = new Set(parts.map((p) => p[0]!.value));
          idx = close + 1;
        }
      }
      return { alias, columnList, nextIdx: idx };
    }
    return { alias: null, columnList: null, nextIdx: startIdx };
  }

  function collectSubqueriesInRange(
    stmtTokens: readonly SqlToken[],
    startIdx: number,
    endIdx: number,
    scope: QueryScope,
    deferredSubqueries: Array<{ tokens: SqlToken[]; scope: QueryScope }>,
  ) {
    let i = startIdx;
    while (i < endIdx) {
      if (stmtTokens[i]!.kind === "punct" && stmtTokens[i]!.value === "(") {
        const close = Math.min(findMatchingParen(stmtTokens, i), endIdx - 1);
        const inner = stmtTokens.slice(i + 1, close);
        if (looksLikeSelectOrDml(inner)) deferredSubqueries.push({ tokens: inner, scope });
        else collectSubqueriesInRange(stmtTokens, i + 1, close, scope, deferredSubqueries);
        i = close + 1;
        continue;
      }
      i += 1;
    }
  }

  function parseTableSource(
    stmtTokens: readonly SqlToken[],
    startIdx: number,
    scope: QueryScope,
    deferredSubqueries: Array<{ tokens: SqlToken[]; scope: QueryScope }>,
  ): { nextIdx: number; tableRegistered: boolean } {
    let idx = startIdx;
    if (isUnquotedWord(stmtTokens[idx], "lateral")) idx += 1;
    if (isUnquotedWord(stmtTokens[idx], "only")) idx += 1;

    if (stmtTokens[idx]?.kind === "punct" && stmtTokens[idx]!.value === "(") {
      const closeIdx = findMatchingParen(stmtTokens, idx);
      const inner = stmtTokens.slice(idx + 1, closeIdx);
      const aliasInfo = readOptionalAlias(stmtTokens, closeIdx + 1);
      if (looksLikeSelectOrDml(inner)) {
        const inferredCols = aliasInfo.columnList ?? inferSelectOutputColumns(inner);
        if (aliasInfo.alias) scope.aliases.set(aliasInfo.alias, { kind: "subquery", columns: inferredCols });
        deferredSubqueries.push({ tokens: inner, scope });
      } else {
        parseFromClause(inner, 0, inner.length, scope, deferredSubqueries);
      }
      return { nextIdx: aliasInfo.nextIdx, tableRegistered: true };
    }

    const qname = readQualifiedName(stmtTokens, idx);
    if (!qname) return { nextIdx: idx, tableRegistered: false };
    idx = qname.nextIdx;

    if (stmtTokens[idx]?.kind === "punct" && stmtTokens[idx]!.value === "(") {
      const closeIdx = findMatchingParen(stmtTokens, idx);
      collectSubqueriesInRange(stmtTokens, idx + 1, closeIdx, scope, deferredSubqueries);
      idx = closeIdx + 1;
      if (isUnquotedWord(stmtTokens[idx], "with") && isUnquotedWord(stmtTokens[idx + 1], "ordinality")) idx += 2;
      const aliasInfo = readOptionalAlias(stmtTokens, idx);
      scope.aliases.set(aliasInfo.alias ?? qname.name, { kind: "function", columns: aliasInfo.columnList });
      return { nextIdx: aliasInfo.nextIdx, tableRegistered: true };
    }

    const aliasInfo = readOptionalAlias(stmtTokens, idx);
    const aliasName = aliasInfo.alias ?? qname.name;
    const cteCols = qname.schema === null ? resolveCte(scope, qname.name) : undefined;
    if (cteCols !== undefined) {
      scope.aliases.set(aliasName, { kind: "cte", cteName: qname.name, columns: aliasInfo.columnList ?? cteCols });
    } else if ((qname.schema !== null && PG_SYSTEM_SCHEMAS.has(qname.schema)) || qname.name.startsWith("pg_")) {
      scope.aliases.set(aliasName, { kind: "system" });
    } else if (schema.has(qname.name)) {
      scope.aliases.set(aliasName, { kind: "table", tableName: qname.name });
    } else {
      scope.aliases.set(aliasName, { kind: "system" });
    }
    return { nextIdx: aliasInfo.nextIdx, tableRegistered: true };
  }

  function parseFromClause(
    stmtTokens: readonly SqlToken[],
    startIdx: number,
    endIdx: number,
    scope: QueryScope,
    deferredSubqueries: Array<{ tokens: SqlToken[]; scope: QueryScope }>,
  ): number {
    let idx = startIdx;
    while (idx < endIdx) {
      const src = parseTableSource(stmtTokens, idx, scope, deferredSubqueries);
      if (!src.tableRegistered) break;
      idx = src.nextIdx;

      while (idx < endIdx) {
        const tok = stmtTokens[idx]!;
        if (tok.kind === "punct" && tok.value === ",") {
          idx += 1;
          break;
        }
        if (isUnquotedWord(tok, "on")) {
          idx += 1;
          while (idx < endIdx) {
            const t = stmtTokens[idx]!;
            if (t.kind === "punct" && t.value === "(") {
              const close = findMatchingParen(stmtTokens, idx);
              const inner = stmtTokens.slice(idx + 1, close);
              if (looksLikeSelectOrDml(inner)) deferredSubqueries.push({ tokens: inner, scope });
              else collectSubqueriesInRange(stmtTokens, idx + 1, close, scope, deferredSubqueries);
              idx = close + 1;
              continue;
            }
            if ((t.kind === "punct" && t.value === ",") || (t.kind === "word" && ON_CLAUSE_STOPS.has(t.value))) {
              break;
            }
            idx += 1;
          }
          continue;
        }
        if (isUnquotedWord(tok, "using") && stmtTokens[idx + 1]?.value === "(") {
          idx = findMatchingParen(stmtTokens, idx + 1) + 1;
          continue;
        }
        if (tok.kind === "word" && JOIN_STARTERS.has(tok.value)) {
          while (idx < endIdx && stmtTokens[idx]!.kind === "word" && JOIN_MODIFIERS.has(stmtTokens[idx]!.value)) {
            const isJoin = stmtTokens[idx]!.value === "join";
            idx += 1;
            if (isJoin) break;
          }
          break;
        }
        return idx;
      }
    }
    return idx;
  }

  function validateSetClause(
    stmtTokens: readonly SqlToken[],
    setStart: number,
    setEnd: number,
    targetTable: string,
  ) {
    const helperIdx = isPlaceholderHelper(stmtTokens[setStart]);
    if (helperIdx !== null) {
      validateHelperObjectKeys(targetTable, helperIdx);
      return;
    }
    for (const assign of splitTopLevelCommas(stmtTokens.slice(setStart, setEnd))) {
      if (assign.length === 0 || isPlaceholderFragment(assign[0])) continue;
      const itemHelper = isPlaceholderHelper(assign[0]);
      if (itemHelper !== null) {
        validateHelperObjectKeys(targetTable, itemHelper);
        continue;
      }
      if (assign[0]!.kind === "punct" && assign[0]!.value === "(") {
        const close = findMatchingParen(assign, 0);
        if (assign[close + 1]?.kind === "op" && assign[close + 1]!.value === "=") {
          for (const colPart of splitTopLevelCommas(assign.slice(1, close))) {
            if (colPart.length === 1 && isIdentToken(colPart[0])) {
              checkColumnExists("update_column", targetTable, colPart[0]!.value);
            }
          }
        }
        continue;
      }
      if (isIdentToken(assign[0])) {
        let eqIdx = 1;
        while (eqIdx < assign.length && assign[eqIdx]!.kind === "punct" && assign[eqIdx]!.value === "[") {
          while (eqIdx < assign.length && !(assign[eqIdx]!.kind === "punct" && assign[eqIdx]!.value === "]")) {
            eqIdx += 1;
          }
          eqIdx += 1;
        }
        if (assign[eqIdx]?.kind === "op" && assign[eqIdx]!.value === "=") {
          checkColumnExists("update_column", targetTable, assign[0]!.value);
        }
      }
    }
  }

  function validateSingleTableReturning(
    stmtTokens: readonly SqlToken[],
    retStart: number,
    retEnd: number,
    targetTable: string,
  ) {
    for (const item of splitTopLevelCommas(stmtTokens.slice(retStart, retEnd))) {
      if (item.length === 0) continue;
      if (item[0]!.kind === "op" && item[0]!.value === "*") continue;
      if (isPlaceholderFragment(item[0]) || isPlaceholderHelper(item[0]) !== null) continue;
      if (item[1]?.kind === "punct" && (item[1]!.value === "." || item[1]!.value === "(")) continue;
      const first = item[0]!;
      if (!isIdentToken(first) || (first.kind === "word" && SQL_EXPRESSION_KEYWORDS.has(first.value))) continue;
      const next = item[1];
      if (
        !next ||
        isUnquotedWord(next, "as") ||
        (next.kind === "op" && (next.value === "::" || next.value === "->" || next.value === "->>" || next.value === "#>" || next.value === "#>>")) ||
        isIdentToken(next)
      ) {
        checkColumnExists("returning_column", targetTable, first.value);
      }
    }
  }

  function validateSingleTableWhere(
    stmtTokens: readonly SqlToken[],
    whereStart: number,
    whereEnd: number,
    scope: QueryScope,
  ) {
    const { singleLocalTable, visibleColumns } = collectKnownColumnsInScopeChain(scope, schema);
    if (!singleLocalTable || !visibleColumns) return;

    let i = whereStart;
    while (i < whereEnd) {
      const tok = stmtTokens[i]!;
      if (tok.kind === "punct" && tok.value === "(") {
        const close = Math.min(findMatchingParen(stmtTokens, i), whereEnd - 1);
        const inner = stmtTokens.slice(i + 1, close);
        if (!looksLikeSelectOrDml(inner)) validateSingleTableWhere(stmtTokens, i + 1, close, scope);
        i = close + 1;
        continue;
      }
      if (!isIdentToken(tok) || (tok.kind === "word" && SQL_EXPRESSION_KEYWORDS.has(tok.value))) {
        i += 1;
        continue;
      }
      const prev = i > whereStart ? stmtTokens[i - 1] : undefined;
      if (prev && ((prev.kind === "punct" && prev.value === ".") || (prev.kind === "op" && prev.value === "::"))) {
        i += 1;
        continue;
      }
      const next = stmtTokens[i + 1];
      if (next && next.kind === "punct" && (next.value === "(" || next.value === ".")) {
        i += 1;
        continue;
      }

      let after = i + 1;
      while (after < whereEnd) {
        const t = stmtTokens[after]!;
        if (t.kind === "op" && t.value === "::") {
          after += 1;
          if (isIdentToken(stmtTokens[after])) after += 1;
          if (stmtTokens[after]?.value === "[" && stmtTokens[after + 1]?.value === "]") after += 2;
          continue;
        }
        if (t.kind === "op" && (t.value === "->" || t.value === "->>" || t.value === "#>" || t.value === "#>>")) {
          after += 2;
          continue;
        }
        break;
      }

      const opTok = stmtTokens[after];
      const nextAfter = stmtTokens[after + 1];
      const isNegatedPredicate =
        isUnquotedWord(opTok, "not") &&
        Boolean(nextAfter && (isUnquotedWord(nextAfter, "in") || isUnquotedWord(nextAfter, "between") ||
          isUnquotedWord(nextAfter, "like") || isUnquotedWord(nextAfter, "ilike") || isUnquotedWord(nextAfter, "similar")));
      const isComparisonLhs = Boolean(
        opTok && (
          (opTok.kind === "op" && COMPARISON_OPS.has(opTok.value)) ||
          isUnquotedWord(opTok, "is") || isUnquotedWord(opTok, "in") || isUnquotedWord(opTok, "between") ||
          isUnquotedWord(opTok, "like") || isUnquotedWord(opTok, "ilike") || isUnquotedWord(opTok, "similar") ||
          isNegatedPredicate
        ),
      );
      const isComparisonRhs = Boolean(
        !isComparisonLhs &&
        prev && prev.kind === "op" && COMPARISON_OPS.has(prev.value) &&
        (!opTok || (opTok.kind === "word" && WHERE_RHS_STOPS.has(opTok.value)) ||
          (opTok.kind === "punct" && (opTok.value === ")" || opTok.value === ";"))),
      );

      if ((isComparisonLhs || isComparisonRhs) && !PG_SYSTEM_COLUMNS.has(tok.value) && !visibleColumns.has(tok.value)) {
        report("where_column", singleLocalTable, tok.value, `WHERE 条件中的未限定列 ${tok.value} 在表 ${singleLocalTable} 中不存在`);
      }
      i += 1;
    }
  }

  function validateQualifiedRefs(stmtTokens: readonly SqlToken[], scope: QueryScope) {
    let i = 0;
    while (i < stmtTokens.length) {
      const tok = stmtTokens[i]!;
      if (tok.kind === "punct" && tok.value === "(") {
        const close = findMatchingParen(stmtTokens, i);
        if (looksLikeSelectOrDml(stmtTokens.slice(i + 1, close))) {
          i = close + 1;
          continue;
        }
      }
      if (isIdentToken(tok) && stmtTokens[i + 1]?.value === "." && isIdentToken(stmtTokens[i + 2])) {
        const qualifier = tok.value;
        const col = stmtTokens[i + 2]!.value;
        const prev = i > 0 ? stmtTokens[i - 1] : undefined;
        const afterCol = stmtTokens[i + 3];
        const skip =
          (prev?.kind === "word" && TABLE_POSITION_PREV.has(prev.value)) ||
          (afterCol?.kind === "punct" && (afterCol.value === "(" || afterCol.value === ".")) ||
          qualifier === "public" ||
          PG_SYSTEM_SCHEMAS.has(qualifier);

        if (!skip) {
          const target = resolveAlias(scope, qualifier);
          if (target?.kind === "table") {
            checkColumnExists("qualified_column", target.tableName, col, qualifier);
          } else if (
            target &&
            (target.kind === "cte" || target.kind === "subquery" || target.kind === "function") &&
            target.columns !== null &&
            !target.columns.has(col) &&
            !PG_SYSTEM_COLUMNS.has(col)
          ) {
            const label = target.kind === "cte" ? `CTE ${target.cteName}` : `子查询别名 ${qualifier}`;
            report(
              "qualified_column",
              target.kind === "cte" ? target.cteName : qualifier,
              col,
              `列 ${qualifier}.${col} 在${label}的投影列中不存在`,
              qualifier,
            );
          }
        }
        i += 3;
        continue;
      }
      i += 1;
    }
  }

  function analyzeStatement(stmtTokens: readonly SqlToken[], parentScope: QueryScope | null) {
    if (stmtTokens.length === 0) return;
    const cteScope = createScope(parentScope);
    let bodyStart = 0;

    if (isUnquotedWord(stmtTokens[0], "with")) {
      let idx = isUnquotedWord(stmtTokens[1], "recursive") ? 2 : 1;
      while (idx < stmtTokens.length) {
        const cteNameTok = stmtTokens[idx];
        if (!isIdentToken(cteNameTok)) break;
        const cteName = cteNameTok!.value;
        idx += 1;

        let explicitCols: Set<string> | null = null;
        if (stmtTokens[idx]?.kind === "punct" && stmtTokens[idx]!.value === "(") {
          const close = findMatchingParen(stmtTokens, idx);
          const colParts = splitTopLevelCommas(stmtTokens.slice(idx + 1, close));
          if (colParts.length > 0 && colParts.every((p) => p.length === 1 && isIdentToken(p[0]))) {
            explicitCols = new Set(colParts.map((p) => p[0]!.value));
          }
          idx = close + 1;
        }
        if (!isUnquotedWord(stmtTokens[idx], "as")) break;
        idx += 1;
        if (isUnquotedWord(stmtTokens[idx], "not")) idx += 1;
        if (isUnquotedWord(stmtTokens[idx], "materialized")) idx += 1;
        if (stmtTokens[idx]?.value !== "(") break;

        const closeBody = findMatchingParen(stmtTokens, idx);
        const cteBody = stmtTokens.slice(idx + 1, closeBody);
        cteScope.ctes.set(cteName, explicitCols ?? inferSelectOutputColumns(cteBody));
        analyzeStatement(cteBody, cteScope);

        idx = closeBody + 1;
        if (stmtTokens[idx]?.value === ",") {
          idx += 1;
          continue;
        }
        break;
      }
      bodyStart = idx;
    }

    const mainTokens = stmtTokens.slice(bodyStart);
    if (mainTokens.length === 0) return;
    for (const branch of splitSetOperations(mainTokens)) {
      if (branch.length === 0) continue;
      if (branch[0]!.value === "(" && findMatchingParen(branch, 0) === branch.length - 1) {
        analyzeStatement(branch.slice(1, branch.length - 1), cteScope);
        continue;
      }
      analyzeSingleBranch(branch, cteScope);
    }
  }

  function analyzeSingleBranch(branchTokens: readonly SqlToken[], parentScope: QueryScope) {
    const scope = createScope(parentScope);
    const deferredSubqueries: Array<{ tokens: SqlToken[]; scope: QueryScope }> = [];
    const head = branchTokens[0];
    if (!head || head.kind !== "word") {
      collectSubqueriesInRange(branchTokens, 0, branchTokens.length, scope, deferredSubqueries);
      for (const sub of deferredSubqueries) analyzeStatement(sub.tokens, sub.scope);
      return;
    }

    if (head.value === "insert" && isUnquotedWord(branchTokens[1], "into")) {
      const qname = readQualifiedName(branchTokens, 2);
      if (!qname) return;
      let idx = qname.nextIdx;
      const targetTable = qname.name;
      scope.primaryDmlTable = targetTable;

      let tableAlias = targetTable;
      if (isUnquotedWord(branchTokens[idx], "as") && isIdentToken(branchTokens[idx + 1])) {
        tableAlias = branchTokens[idx + 1]!.value;
        idx += 2;
      }
      if (schema.has(targetTable)) {
        scope.aliases.set(tableAlias, { kind: "table", tableName: targetTable });
        scope.aliases.set("excluded", { kind: "table", tableName: targetTable });
      }

      const directHelper = isPlaceholderHelper(branchTokens[idx]);
      if (directHelper !== null) {
        validateHelperObjectKeys(targetTable, directHelper);
        idx += 1;
      } else if (branchTokens[idx]?.value === "(") {
        const close = findMatchingParen(branchTokens, idx);
        for (const part of splitTopLevelCommas(branchTokens.slice(idx + 1, close))) {
          if (part.length === 1 && isIdentToken(part[0])) {
            checkColumnExists("insert_column", targetTable, part[0]!.value);
          }
        }
        idx = close + 1;
      }

      let onConflictIdx = -1;
      let returningIdx = -1;
      let depth = 0;
      for (let k = idx; k < branchTokens.length; k += 1) {
        const t = branchTokens[k]!;
        if (t.value === "(") depth += 1;
        else if (t.value === ")") depth = Math.max(0, depth - 1);
        else if (depth === 0) {
          if (onConflictIdx === -1 && isUnquotedWord(t, "on") && isUnquotedWord(branchTokens[k + 1], "conflict")) onConflictIdx = k;
          else if (returningIdx === -1 && isUnquotedWord(t, "returning")) returningIdx = k;
        }
      }

      const sourceEnd = onConflictIdx !== -1 ? onConflictIdx : returningIdx !== -1 ? returningIdx : branchTokens.length;
      const sourceTokens = branchTokens.slice(idx, sourceEnd);
      if (isUnquotedWord(sourceTokens[0], "select") || isUnquotedWord(sourceTokens[0], "with")) {
        analyzeStatement(sourceTokens, parentScope);
      } else {
        collectSubqueriesInRange(branchTokens, idx, sourceEnd, scope, deferredSubqueries);
      }

      if (onConflictIdx !== -1) {
        const conflictEnd = returningIdx !== -1 ? returningIdx : branchTokens.length;
        let cIdx = onConflictIdx + 2;
        if (branchTokens[cIdx]?.value === "(") {
          const close = findMatchingParen(branchTokens, cIdx);
          for (const part of splitTopLevelCommas(branchTokens.slice(cIdx + 1, close))) {
            if (
              part.length > 0 &&
              isIdentToken(part[0]) &&
              !(part[1]?.value === "(") &&
              !(part[0]!.kind === "word" && SQL_EXPRESSION_KEYWORDS.has(part[0]!.value))
            ) {
              checkColumnExists("on_conflict_column", targetTable, part[0]!.value);
            }
          }
          cIdx = close + 1;
        }
        let dDepth = 0;
        let conflictTargetWhereStart = -1;
        let doIdx = -1;
        for (let k = cIdx; k < conflictEnd; k += 1) {
          const t = branchTokens[k]!;
          if (t.value === "(") dDepth += 1;
          else if (t.value === ")") dDepth = Math.max(0, dDepth - 1);
          else if (dDepth === 0) {
            if (conflictTargetWhereStart === -1 && isUnquotedWord(t, "where")) conflictTargetWhereStart = k + 1;
            else if (isUnquotedWord(t, "do")) {
              doIdx = k;
              break;
            }
          }
        }
        if (conflictTargetWhereStart !== -1 && doIdx !== -1) {
          validateSingleTableWhere(branchTokens, conflictTargetWhereStart, doIdx, scope);
        }
        if (doIdx !== -1 && isUnquotedWord(branchTokens[doIdx + 1], "update") && isUnquotedWord(branchTokens[doIdx + 2], "set")) {
          const setStart = doIdx + 3;
          let doWhereIdx = -1;
          let sDepth = 0;
          for (let k = setStart; k < conflictEnd; k += 1) {
            const t = branchTokens[k]!;
            if (t.value === "(") sDepth += 1;
            else if (t.value === ")") sDepth = Math.max(0, sDepth - 1);
            else if (sDepth === 0 && isUnquotedWord(t, "where")) {
              doWhereIdx = k;
              break;
            }
          }
          validateSetClause(branchTokens, setStart, doWhereIdx !== -1 ? doWhereIdx : conflictEnd, targetTable);
          collectSubqueriesInRange(branchTokens, setStart, conflictEnd, scope, deferredSubqueries);
          if (doWhereIdx !== -1) validateSingleTableWhere(branchTokens, doWhereIdx + 1, conflictEnd, scope);
        }
        validateQualifiedRefs(branchTokens.slice(onConflictIdx, conflictEnd), scope);
      }

      if (returningIdx !== -1) {
        validateSingleTableReturning(branchTokens, returningIdx + 1, branchTokens.length, targetTable);
        validateQualifiedRefs(branchTokens.slice(returningIdx), scope);
        collectSubqueriesInRange(branchTokens, returningIdx + 1, branchTokens.length, scope, deferredSubqueries);
      }
      for (const sub of deferredSubqueries) analyzeStatement(sub.tokens, sub.scope);
      return;
    }

    if (head.value === "update") {
      let idx = isUnquotedWord(branchTokens[1], "only") ? 2 : 1;
      const qname = readQualifiedName(branchTokens, idx);
      if (!qname) return;
      const targetTable = qname.name;
      scope.primaryDmlTable = targetTable;
      const aliasInfo = readOptionalAlias(branchTokens, qname.nextIdx);
      idx = aliasInfo.nextIdx;
      if (schema.has(targetTable)) scope.aliases.set(aliasInfo.alias ?? targetTable, { kind: "table", tableName: targetTable });

      let setIdx = -1;
      let fromIdx = -1;
      let whereIdx = -1;
      let returningIdx = -1;
      let depth = 0;
      for (let k = idx; k < branchTokens.length; k += 1) {
        const t = branchTokens[k]!;
        if (t.value === "(") depth += 1;
        else if (t.value === ")") depth = Math.max(0, depth - 1);
        else if (depth === 0 && t.kind === "word") {
          if (setIdx === -1 && t.value === "set") setIdx = k;
          else if (fromIdx === -1 && setIdx !== -1 && t.value === "from" && !isUnquotedWord(branchTokens[k - 1], "distinct")) fromIdx = k;
          else if (whereIdx === -1 && t.value === "where") whereIdx = k;
          else if (returningIdx === -1 && t.value === "returning") returningIdx = k;
        }
      }

      if (fromIdx !== -1) {
        scope.hasOtherTablesInDml = true;
        parseFromClause(branchTokens, fromIdx + 1, whereIdx !== -1 ? whereIdx : returningIdx !== -1 ? returningIdx : branchTokens.length, scope, deferredSubqueries);
      }
      if (setIdx !== -1) {
        const setEnd = fromIdx !== -1 ? fromIdx : whereIdx !== -1 ? whereIdx : returningIdx !== -1 ? returningIdx : branchTokens.length;
        validateSetClause(branchTokens, setIdx + 1, setEnd, targetTable);
        collectSubqueriesInRange(branchTokens, setIdx + 1, setEnd, scope, deferredSubqueries);
      }
      if (whereIdx !== -1) {
        const whereEnd = returningIdx !== -1 ? returningIdx : branchTokens.length;
        collectSubqueriesInRange(branchTokens, whereIdx + 1, whereEnd, scope, deferredSubqueries);
        validateSingleTableWhere(branchTokens, whereIdx + 1, whereEnd, scope);
      }
      if (returningIdx !== -1) {
        collectSubqueriesInRange(branchTokens, returningIdx + 1, branchTokens.length, scope, deferredSubqueries);
        if (!scope.hasOtherTablesInDml) validateSingleTableReturning(branchTokens, returningIdx + 1, branchTokens.length, targetTable);
      }
      validateQualifiedRefs(branchTokens, scope);
      for (const sub of deferredSubqueries) analyzeStatement(sub.tokens, sub.scope);
      return;
    }

    if (head.value === "delete") {
      let idx = 1;
      if (isUnquotedWord(branchTokens[idx], "from")) idx += 1;
      if (isUnquotedWord(branchTokens[idx], "only")) idx += 1;
      const qname = readQualifiedName(branchTokens, idx);
      if (!qname) return;
      const targetTable = qname.name;
      scope.primaryDmlTable = targetTable;
      const aliasInfo = readOptionalAlias(branchTokens, qname.nextIdx);
      idx = aliasInfo.nextIdx;
      if (schema.has(targetTable)) scope.aliases.set(aliasInfo.alias ?? targetTable, { kind: "table", tableName: targetTable });

      let usingIdx = -1;
      let whereIdx = -1;
      let returningIdx = -1;
      let depth = 0;
      for (let k = idx; k < branchTokens.length; k += 1) {
        const t = branchTokens[k]!;
        if (t.value === "(") depth += 1;
        else if (t.value === ")") depth = Math.max(0, depth - 1);
        else if (depth === 0 && t.kind === "word") {
          if (usingIdx === -1 && t.value === "using") usingIdx = k;
          else if (whereIdx === -1 && t.value === "where") whereIdx = k;
          else if (returningIdx === -1 && t.value === "returning") returningIdx = k;
        }
      }
      if (usingIdx !== -1) {
        scope.hasOtherTablesInDml = true;
        parseFromClause(branchTokens, usingIdx + 1, whereIdx !== -1 ? whereIdx : returningIdx !== -1 ? returningIdx : branchTokens.length, scope, deferredSubqueries);
      }
      if (whereIdx !== -1) {
        const whereEnd = returningIdx !== -1 ? returningIdx : branchTokens.length;
        collectSubqueriesInRange(branchTokens, whereIdx + 1, whereEnd, scope, deferredSubqueries);
        validateSingleTableWhere(branchTokens, whereIdx + 1, whereEnd, scope);
      }
      if (returningIdx !== -1) {
        collectSubqueriesInRange(branchTokens, returningIdx + 1, branchTokens.length, scope, deferredSubqueries);
        if (!scope.hasOtherTablesInDml) validateSingleTableReturning(branchTokens, returningIdx + 1, branchTokens.length, targetTable);
      }
      validateQualifiedRefs(branchTokens, scope);
      for (const sub of deferredSubqueries) analyzeStatement(sub.tokens, sub.scope);
      return;
    }

    if (head.value === "select") {
      let fromIdx = -1;
      let whereIdx = -1;
      let postWhereIdx = branchTokens.length;
      let depth = 0;
      for (let k = 1; k < branchTokens.length; k += 1) {
        const t = branchTokens[k]!;
        if (t.value === "(") depth += 1;
        else if (t.value === ")") depth = Math.max(0, depth - 1);
        else if (depth === 0 && t.kind === "word") {
          if (fromIdx === -1 && t.value === "from" && !isUnquotedWord(branchTokens[k - 1], "distinct")) fromIdx = k;
          else if (whereIdx === -1 && fromIdx !== -1 && t.value === "where") whereIdx = k;
          else if (whereIdx !== -1 && postWhereIdx === branchTokens.length && POST_FROM_CLAUSES.has(t.value)) postWhereIdx = k;
        }
      }

      if (fromIdx !== -1) {
        let fromEnd = whereIdx !== -1 ? whereIdx : branchTokens.length;
        if (whereIdx === -1) {
          let d = 0;
          for (let k = fromIdx + 1; k < branchTokens.length; k += 1) {
            const t = branchTokens[k]!;
            if (t.value === "(") d += 1;
            else if (t.value === ")") d = Math.max(0, d - 1);
            else if (d === 0 && t.kind === "word" && POST_FROM_CLAUSES.has(t.value)) {
              fromEnd = k;
              break;
            }
          }
        }
        parseFromClause(branchTokens, fromIdx + 1, fromEnd, scope, deferredSubqueries);
        collectSubqueriesInRange(branchTokens, 1, fromIdx, scope, deferredSubqueries);
        if (whereIdx !== -1) {
          collectSubqueriesInRange(branchTokens, whereIdx + 1, branchTokens.length, scope, deferredSubqueries);
          validateSingleTableWhere(branchTokens, whereIdx + 1, postWhereIdx, scope);
        } else {
          collectSubqueriesInRange(branchTokens, fromEnd, branchTokens.length, scope, deferredSubqueries);
        }
      } else {
        collectSubqueriesInRange(branchTokens, 1, branchTokens.length, scope, deferredSubqueries);
      }
      validateQualifiedRefs(branchTokens, scope);
      for (const sub of deferredSubqueries) analyzeStatement(sub.tokens, sub.scope);
      return;
    }

    collectSubqueriesInRange(branchTokens, 0, branchTokens.length, scope, deferredSubqueries);
    for (const sub of deferredSubqueries) analyzeStatement(sub.tokens, sub.scope);
  }

  for (const stmt of statements) analyzeStatement(stmt, null);
  return violations;
}

/** 运行全仓静态 SQL Schema 门禁扫描。 */
export function runRepoSqlSchemaGate(
  repoRoot: string = repoRootFromModuleUrl(),
  scanRoots: readonly string[] = DEFAULT_SCAN_ROOTS,
): SqlGateScanSummary {
  const schemaPath = path.join(repoRoot, "database", "schema.sql");
  const schema = parseSchemaSql(readFileSync(schemaPath, "utf8"));
  const files = listProductionTsFiles(repoRoot, scanRoots);
  const violations: SqlSchemaViolation[] = [];
  let templatesScanned = 0;

  for (const relPath of files) {
    const absPath = path.join(repoRoot, relPath);
    const templates = extractSqlTemplatesFromSource(relPath, readFileSync(absPath, "utf8"));
    templatesScanned += templates.length;
    for (const tpl of templates) violations.push(...validateSqlAgainstSchema(tpl, schema));
  }

  return {
    tablesCount: schema.size,
    filesScanned: files.length,
    templatesScanned,
    violations,
  };
}

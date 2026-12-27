import {
  BUILTIN_ROLE_INSTRUCTIONS,
  BUILTIN_ROLE_INSTRUCTION_SHA256,
  BUILTIN_ROLE_NAMES,
  HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION,
} from "./domains/role-config/builtin-instructions.js";

/** PostgreSQL 单行规范化文本（CRLF -> LF 并去首尾空白），与 JS normalizeInstructionText 对齐。 */
const PG_NORMALIZED_TEXT_EXPR =
  "btrim(replace(coalesce(rc.instructions_markdown, ''), E'\\r\\n', E'\\n'), E' \\t\\r\\n')";

/** PostgreSQL 规范化文本 SHA-256 十六进制摘要（PG 11+ 内置 sha256()，无需 pgcrypto）。 */
const PG_NORMALIZED_SHA256_EXPR =
  `encode(sha256(convert_to(${PG_NORMALIZED_TEXT_EXPR}, 'UTF8')), 'hex')`;

function sqlTextLiteral(value: string): string {
  let tag = "$ds_instr$";
  let suffix = 0;
  while (value.includes(tag)) {
    suffix += 1;
    tag = `$ds_instr_${suffix}$`;
  }
  return `${tag}${value}${tag}`;
}

function currentBaselineValuesSql(): string {
  return BUILTIN_ROLE_NAMES.map(
    (name) =>
      `(${sqlTextLiteral(name)}, ${sqlTextLiteral(BUILTIN_ROLE_INSTRUCTION_SHA256[name])}, ${sqlTextLiteral(BUILTIN_ROLE_INSTRUCTIONS[name])})`,
  ).join(",\n    ");
}

/** 为缺失全局 role_configs 行的内置角色补齐默认 append / NULL 层。 */
export function roleConfigInsertMissingSql(): string {
  return `INSERT INTO role_configs (role_id, agent_cli, instructions_mode, instructions_markdown, runtime_image_key)
SELECT r.id, NULL, 'append', NULL,
       CASE
         WHEN r.name = 'test' THEN 'deepsonar-kali-minimal'
         WHEN r.name = 'audit' THEN 'deepsonar-audit'
         ELSE NULL
       END
FROM agent_roles r
WHERE r.builtin = true
  AND r.name IN (${BUILTIN_ROLE_NAMES.map(sqlTextLiteral).join(", ")})
  AND NOT EXISTS (
    SELECT 1 FROM role_configs rc
    WHERE rc.role_id = r.id AND rc.project_id IS NULL
  );`;
}

/**
 * 幂等对齐所有「未自定义全局内置角色」的 acknowledged_builtin_* 为当前代码基线。
 * 绝不触碰 replace 模式或非空 append 自定义层，也绝不触碰项目级或非内置角色。
 */
export function alignUncustomizedBuiltinRoleConfigsSql(): string {
  return `UPDATE role_configs rc
SET acknowledged_builtin_sha256 = baseline.sha256,
    acknowledged_builtin_markdown = baseline.markdown
FROM agent_roles r
JOIN (VALUES
    ${currentBaselineValuesSql()}
) AS baseline(name, sha256, markdown) ON baseline.name = r.name
WHERE rc.role_id = r.id
  AND rc.project_id IS NULL
  AND r.builtin = true
  AND rc.instructions_mode = 'append'
  AND ${PG_NORMALIZED_TEXT_EXPR} = ''
  AND (
    rc.acknowledged_builtin_sha256 IS DISTINCT FROM baseline.sha256
    OR rc.acknowledged_builtin_markdown IS DISTINCT FROM baseline.markdown
  );`;
}

/**
 * 仅在首次从无 instructions_mode 列的旧库（pre-v107）重建升至 v107 时执行。
 * 严格按 (sourceSchemaVersion, roleName) 精确比对历史内置基线 SHA-256；
 * 来源版本未知、不在核实表、哈希不匹配、项目级覆盖或非内置角色的非空正文一律保守转为 replace 并原样保留。
 */
export function firstHopBuiltinRoleInstructionsBackfillSql(
  sourceSchemaVersion: number | null,
): string[] {
  const exactMap =
    sourceSchemaVersion !== null && Number.isInteger(sourceSchemaVersion)
      ? HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[sourceSchemaVersion] ?? null
      : null;

  const statements: string[] = [];

  // 1. 先将空/纯空白行规范为 append + NULL（非内置角色保持 acknowledged_builtin_* = NULL），
  // 这样后续语句只处理非空行，且不会清掉步骤 2 对精确匹配内置基线写入的 acknowledged_builtin_*。
  statements.push(`UPDATE role_configs rc
SET instructions_mode = 'append',
    instructions_markdown = NULL,
    acknowledged_builtin_sha256 = NULL,
    acknowledged_builtin_markdown = NULL
WHERE ${PG_NORMALIZED_TEXT_EXPR} = '';`);

  if (exactMap) {
    const exactValues = BUILTIN_ROLE_NAMES.map(
      (name) =>
        `(${sqlTextLiteral(name)}, ${sqlTextLiteral(exactMap[name])}, ${sqlTextLiteral(BUILTIN_ROLE_INSTRUCTION_SHA256[name])}, ${sqlTextLiteral(BUILTIN_ROLE_INSTRUCTIONS[name])})`,
    ).join(",\n    ");

    // 2. 全局内置行且规范化 SHA-256 严格等于精确源版本内置基线 -> 转为纯默认 append + NULL，并对齐当前基线。
    statements.push(`UPDATE role_configs rc
SET instructions_mode = 'append',
    instructions_markdown = NULL,
    acknowledged_builtin_sha256 = expected.current_sha256,
    acknowledged_builtin_markdown = expected.current_markdown
FROM agent_roles r
JOIN (VALUES
    ${exactValues}
) AS expected(name, source_sha256, current_sha256, current_markdown) ON expected.name = r.name
WHERE rc.role_id = r.id
  AND rc.project_id IS NULL
  AND r.builtin = true
  AND ${PG_NORMALIZED_TEXT_EXPR} <> ''
  AND ${PG_NORMALIZED_SHA256_EXPR} = expected.source_sha256;`);

    // 3. 其余仍非空的行（哈希不匹配、如 v106 手工回退到 v103 文本；或项目级覆盖；或非内置角色）-> 保守转为 replace，原样保留正文。
    statements.push(`UPDATE role_configs rc
SET instructions_mode = 'replace',
    acknowledged_builtin_sha256 = NULL,
    acknowledged_builtin_markdown = NULL
WHERE ${PG_NORMALIZED_TEXT_EXPR} <> '';`);
  } else {
    // 源版本未知或不在核实表：所有非空行一律保守转为 replace，原样保留正文，不伪造已确认基线。
    statements.push(`UPDATE role_configs rc
SET instructions_mode = 'replace',
    acknowledged_builtin_sha256 = NULL,
    acknowledged_builtin_markdown = NULL
WHERE ${PG_NORMALIZED_TEXT_EXPR} <> '';`);
  }

  return statements;
}

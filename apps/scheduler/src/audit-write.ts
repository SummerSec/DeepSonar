/**
 * 零依赖 `audit_logs` 底层写入原语与运行时 JSONB 对象断言（#1976）。
 *
 * 刻意不导入 `db.ts`、`config.ts` 或 `credentials.ts`，避免离线预检依赖图
 * （`platform-upgrade-preflight`）或 `config.ts -> sandbox-limits.ts -> grant.ts`
 * 链路引入数据库池初始化或 ESM 循环依赖。
 */

export type AuditJsonObject = Record<string, unknown>;

export type AuditActorType = "system" | "user" | "internal" | "agent" | "job" | "anonymous" | (string & {});

export interface AuditEntry {
  action: string;
  projectId?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  before?: AuditJsonObject | null;
  after?: AuditJsonObject | null;
  result?: "ok" | "denied" | "error";
  errorCode?: string | null;
}

export interface InsertAuditLogEntry extends AuditEntry {
  actorType?: AuditActorType;
  actorId?: string;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  bestEffort?: boolean;
  onError?: (error: unknown) => void;
}

export interface InsertAuditLogResult {
  id: string;
  at: string;
}

export interface AuditSqlClient {
  (strings: TemplateStringsArray, ...values: never[]): unknown;
  json?: (value: never) => unknown;
}

/**
 * 运行时断言 `before_json` / `after_json` 只能为 `null`/`undefined` 或纯 JSON 对象，
 * 拦截 `string`、数组、数字、布尔等非对象值（防止 `as never` 绕过类型检查引发双编码）。
 */
export function assertAuditJsonObject(
  value: unknown,
  field: "before" | "after",
): AuditJsonObject | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "object"
    || Array.isArray(value)
    || Object.prototype.toString.call(value) !== "[object Object]"
  ) {
    const observed = Array.isArray(value) ? "array" : typeof value;
    throw new TypeError(`audit_logs.${field}_json must be a plain JSON object or null, got ${observed}`);
  }
  return value as AuditJsonObject;
}

function encodeAuditJson(db: AuditSqlClient, value: AuditJsonObject | null): unknown {
  if (value === null) return null;
  if (typeof db.json === "function") return db.json(value as never);
  return value;
}

/** 统一底层 `audit_logs` 写入原语：兼容窄 `db` 接口与单测 mock，写入前强制校验对象 JSONB。 */
export async function insertAuditLog(
  db: AuditSqlClient,
  entry: InsertAuditLogEntry,
): Promise<InsertAuditLogResult> {
  const before = assertAuditJsonObject(entry.before, "before");
  const after = assertAuditJsonObject(entry.after, "after");
  const actorType = entry.actorType ?? "system";
  const actorId = entry.actorId ?? "scheduler";

  const execute = async (): Promise<InsertAuditLogResult> => {
    const query = db as (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => Promise<Array<Record<string, unknown>> | undefined>;
    const rows = await query`
      INSERT INTO audit_logs (
        actor_type,
        actor_id,
        action,
        project_id,
        resource_type,
        resource_id,
        request_id,
        ip,
        user_agent,
        before_json,
        after_json,
        result,
        error_code
      ) VALUES (
        ${actorType},
        ${actorId},
        ${entry.action},
        ${entry.projectId ?? null},
        ${entry.resourceType ?? null},
        ${entry.resourceId ?? null},
        ${entry.requestId ?? null},
        ${entry.ip ?? null},
        ${entry.userAgent ?? null},
        ${encodeAuditJson(db, before)},
        ${encodeAuditJson(db, after)},
        ${entry.result ?? "ok"},
        ${entry.errorCode ?? null}
      )
      RETURNING id, at`;
    const row = Array.isArray(rows) ? rows[0] : undefined;
    const rawAt = row?.at;
    let at = "";
    if (rawAt instanceof Date) {
      at = rawAt.toISOString();
    } else if (rawAt !== undefined && rawAt !== null) {
      const parsed = new Date(String(rawAt));
      at = Number.isNaN(parsed.getTime()) ? String(rawAt) : parsed.toISOString();
    }
    return {
      id: row?.id !== undefined && row?.id !== null ? String(row.id) : "",
      at,
    };
  };

  if (!entry.bestEffort) {
    return execute();
  }
  try {
    return await execute();
  } catch (error) {
    if (entry.onError) {
      entry.onError(error);
    } else {
      console.error("[audit] 写入失败 %s:", entry.action, error instanceof Error ? error.message : error);
    }
    return { id: "", at: "" };
  }
}

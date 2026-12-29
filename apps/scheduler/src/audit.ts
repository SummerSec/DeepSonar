/**
 * 审计日志（§7.2）：管理动作统一入口，append-only（0015 触发器兜底）。
 *
 * 红线（文档原文）：Credential 明文、Authorization Header、Cookie、
 * 模型 API Key 永远不进入审计日志 —— 调用方只传安全字段（id/名称/状态/指纹）。
 */
import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { projectCredentialProvider } from "./credentials.js";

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

function requestAuditContext(req: FastifyRequest) {
  const actor = req.actor;
  return {
    actorType: actor?.type ?? "anonymous",
    actorId: actor?.name ?? "anonymous",
    requestId: (req.id as string) ?? null,
    ip: req.ip ?? null,
    userAgent: (req.headers["user-agent"] as string)?.slice(0, 300) ?? null,
  };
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

function canonicalizeMetadata(input: unknown): unknown {
  if (Array.isArray(input)) return { type: "array", length: input.length, items: input.map(canonicalizeMetadata) };
  if (input && typeof input === "object") {
    const object = input as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object).sort().map((key) => [key, canonicalizeMetadata(object[key])]),
    );
  }
  if (typeof input === "string") return { type: "string", length: input.length };
  if (typeof input === "number") return { type: "number", integer: Number.isInteger(input) };
  if (typeof input === "boolean") return { type: "boolean" };
  if (input === null) return { type: "null" };
  return { type: typeof input };
}

/**
 * Return only bounded, non-secret evidence for a Credential metadata change.
 *
 * public_metadata_json is intentionally extensible and user-controlled, so
 * neither its keys nor values may be copied into an audit entry.  Keep only
 * fixed-shape counts/presence flags and a SHA-256 fingerprint of value shapes
 * as change evidence.  This makes the summary useful without allowing a
 * secret to be smuggled through a metadata key, model id, URL, or arbitrary value.
 */
export function summarizeCredentialMetadata(input: unknown): Record<string, unknown> {
  const record = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const allKeys = Object.keys(record);
  const metadataSha256 = createHash("sha256")
    .update(JSON.stringify(canonicalizeMetadata(record)), "utf8")
    .digest("hex");
  const rawConcurrency = record.model_concurrency;
  const modelConcurrencyCount = rawConcurrency && typeof rawConcurrency === "object" && !Array.isArray(rawConcurrency)
    ? Object.keys(rawConcurrency).length
    : 0;
  const summary: Record<string, unknown> = {
    metadata_key_count: allKeys.length,
    metadata_shape_sha256: metadataSha256,
    base_url_present: Object.prototype.hasOwnProperty.call(record, "base_url"),
    model_concurrency_present: Object.prototype.hasOwnProperty.call(record, "model_concurrency"),
    model_concurrency_count: modelConcurrencyCount,
    max_concurrent_present: Object.prototype.hasOwnProperty.call(record, "max_concurrent"),
  };

  if (typeof record.max_concurrent === "number" && Number.isInteger(record.max_concurrent)
    && record.max_concurrent >= 0 && record.max_concurrent <= 1000) {
    summary.max_concurrent = record.max_concurrent;
  }
  return summary;
}

/** Safe before/after shape used by credential.update audit entries. */
export function credentialAuditState(input: {
  name: unknown;
  provider: unknown;
  kind?: unknown;
  projectId: unknown;
  metadata: unknown;
}): Record<string, unknown> {
  const providerProjection = typeof input.provider === "string" && input.provider !== ""
    ? projectCredentialProvider(input.kind ?? "llm_provider", input.provider)
    : {
        provider: typeof input.provider === "string" ? input.provider : null,
        provider_valid: false,
      };
  return {
    name: typeof input.name === "string" ? input.name : null,
    ...providerProjection,
    project_id: typeof input.projectId === "string" ? input.projectId : null,
    metadata: summarizeCredentialMetadata(input.metadata),
  };
}

async function defaultSql(): Promise<AuditSqlClient> {
  const { sql } = await import("./db.js");
  return sql;
}

/** 从请求上下文写审计（actor 由 authHook 放置；无 actor 记 anonymous，如认证失败） */
export async function audit(req: FastifyRequest, entry: AuditEntry): Promise<void> {
  assertAuditJsonObject(entry.before, "before");
  assertAuditJsonObject(entry.after, "after");
  await insertAuditLog(await defaultSql(), {
    ...requestAuditContext(req),
    ...entry,
    bestEffort: true,
  });
}

/** 人工决策与审计使用同一事务，写入失败必须回滚决策。 */
export async function recordDurableAudit(req: FastifyRequest, entry: AuditEntry, db: AuditSqlClient): Promise<void> {
  await insertAuditLog(db, {
    ...requestAuditContext(req),
    ...entry,
  });
}

type SystemAuditEntry = AuditEntry & { actorId?: string };

/** A scoped reference into the existing append-only audit, not a second evidence ledger. */
export async function recordDurableSystemAudit(entry: SystemAuditEntry, db: AuditSqlClient): Promise<string> {
  const written = await insertAuditLog(db, {
    ...entry,
    actorType: "system",
    actorId: entry.actorId ?? "scheduler",
  });
  return written.id;
}

/** Explicit DB/transaction callers require a durable audit; background callers remain best-effort. */
export async function recordSystemAudit(entry: SystemAuditEntry, db?: AuditSqlClient): Promise<void> {
  if (db) {
    await insertAuditLog(db, {
      ...entry,
      actorType: "system",
      actorId: entry.actorId ?? "scheduler",
    });
    return;
  }
  assertAuditJsonObject(entry.before, "before");
  assertAuditJsonObject(entry.after, "after");
  await insertAuditLog(await defaultSql(), {
    ...entry,
    actorType: "system",
    actorId: entry.actorId ?? "scheduler",
    bestEffort: true,
    onError: (e) => {
      console.error(`[audit] 系统审计写入失败 ${entry.action}:`, e instanceof Error ? e.message : e);
    },
  });
}

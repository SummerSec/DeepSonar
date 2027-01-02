import type { FastifyReply } from "fastify";
import { z } from "zod";
import { QueryParameterError } from "./pagination.js";

export const INVALID_PAYLOAD = "invalid_payload";

const MAX_ISSUES = 20;
export const MAX_ISSUE_PATH_LENGTH = 256;

/** Postgres parameter/data errors that mean "the caller sent a value the column
 * type cannot represent" (e.g. a non-UUID id reaching a uuid parameter). These
 * are client errors, not 500s; the raw pg code/message must not leak. */
const PG_PARAMETER_ERROR_CODES = new Set([
  "22P02", // invalid_text_representation (e.g. malformed uuid)
  "22P03", // invalid_binary_representation
  "22007", // invalid_datetime_format
  "22008", // datetime_field_overflow
  "22023", // invalid_parameter_value
  "42804", // datatype_mismatch
]);

/** True when the error is a Postgres value/type error caused by request input. */
export function isPostgresParameterError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "code" in error
    && PG_PARAMETER_ERROR_CODES.has(String((error as { code?: unknown }).code)),
  );
}

export type ValidationIssue = {
  path: string;
  code: string;
};

export function validationHttpError(
  error: unknown,
): { statusCode: number; body: Record<string, unknown> } | null {
  if (error instanceof z.ZodError) {
    const issues = sanitizeZodIssues(error);
    return {
      statusCode: 400,
      body: {
        error: "invalid request",
        error_code: INVALID_PAYLOAD,
        issues,
      },
    };
  }
  if (isFastifyValidationError(error)) {
    return {
      statusCode: 400,
      body: {
        error: "invalid request",
        error_code: INVALID_PAYLOAD,
      },
    };
  }
  if (isPostgresParameterError(error)) {
    // Defense in depth: a malformed path/query/body value that slipped past a
    // per-route check still returns 400 instead of 500 + pg error text.
    return {
      statusCode: 400,
      body: {
        error: "invalid request",
        error_code: INVALID_PAYLOAD,
      },
    };
  }
  if (error instanceof QueryParameterError) {
    return {
      statusCode: 400,
      body: {
        error: "invalid request",
        error_code: INVALID_PAYLOAD,
        issues: [{ path: safeIssuePath([error.path]), code: "invalid_query" }],
      },
    };
  }
  return null;
}

export function sendValidationError(reply: FastifyReply, error: z.ZodError, errorCode?: string) {
  const mapped = validationHttpError(error);
  if (!mapped) throw error;
  if (errorCode) mapped.body.error_code = errorCode;
  return reply.code(mapped.statusCode).send(mapped.body);
}

// 动态键由各自的协议白名单判断；路径遇到非法段或超长段时只保留完整父路径。
function safeIssuePath(parts: readonly PropertyKey[]): string {
  let path = "";
  for (const part of parts) {
    const segment = String(part);
    if (!/^(?:[a-zA-Z_][\w-]{0,63}|\d{1,10})$/u.test(segment)) break;
    const next = path ? `${path}.${segment}` : segment;
    if (next.length > MAX_ISSUE_PATH_LENGTH) break;
    path = next;
  }
  return path;
}

function sanitizeZodIssues(error: z.ZodError): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const issue of error.issues.slice(0, MAX_ISSUES)) {
    const path = safeIssuePath(issue.path);
    if (!issues.some((item) => item.path === path && item.code === issue.code)) {
      issues.push({ path, code: issue.code });
    }
  }
  return issues;
}

function isFastifyValidationError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "code" in error
    && (error as { code?: string }).code === "FST_ERR_VALIDATION",
  );
}

/**
 * 前端 HTTP JSON 响应运行时解析与基础结构守卫。
 * 消除无校验 `res.json() as T` 在网关返回 HTML、截断正文、null、原始值或缺失必需字段时引发的前端白屏崩溃。
 */

export type ApiResponseFormatReason = "invalid_json" | "invalid_shape";

export class ApiResponseFormatError extends Error {
  readonly status: number;
  readonly path: string;
  readonly reason: ApiResponseFormatReason;

  constructor(input: { status: number; path: string; reason: ApiResponseFormatReason; message: string }) {
    super(input.message);
    this.name = "ApiResponseFormatError";
    this.status = input.status;
    this.path = input.path;
    this.reason = input.reason;
  }
}

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 安全读取错误响应体 JSON；非 JSON、空体或非对象均返回 null，不抛异常。 */
export async function readOptionalJsonRecord(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await res.json();
    return isJsonRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function extractJsonErrorDetail(body: Record<string, unknown> | null): {
  errorCode: string | null;
  message: string | null;
  detail: string;
} {
  if (!body) return { errorCode: null, message: null, detail: "" };
  const errorCode = typeof body.error_code === "string" && body.error_code.trim() ? body.error_code : null;
  const rawError = typeof body.error === "string" && body.error.trim() ? body.error : null;
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : null;
  const message = rawError ?? rawMessage;
  const detail = [errorCode, message].filter(Boolean).join(": ");
  return { errorCode, message, detail };
}

/** 安全解析响应 JSON，将非 JSON 或损坏正文转为可读错误。 */
export async function parseJsonResponse(res: Response, path: string): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new ApiResponseFormatError({
      status: res.status,
      path,
      reason: "invalid_json",
      message: `${path} 返回了非有效 JSON 响应（HTTP ${res.status}）`,
    });
  }
}

/**
 * 解析并校验成功响应的运行时基础形状。
 * 未提供自定义校验器时，至少校验响应为非 null 对象或数组，拒绝 null 与原始值。
 */
export async function parseValidatedJson<T>(
  res: Response,
  path: string,
  validate?: (value: unknown) => value is T,
  shapeHint?: string,
): Promise<T> {
  const raw = await parseJsonResponse(res, path);
  if (validate) {
    if (!validate(raw)) {
      throw new ApiResponseFormatError({
        status: res.status,
        path,
        reason: "invalid_shape",
        message: `${path} 返回了异常响应结构${shapeHint ? `（期望 ${shapeHint}）` : ""}（HTTP ${res.status}）`,
      });
    }
    return raw;
  }
  if (!isJsonRecord(raw) && !Array.isArray(raw)) {
    throw new ApiResponseFormatError({
      status: res.status,
      path,
      reason: "invalid_shape",
      message: `${path} 返回了异常响应结构（期望 JSON 对象或数组）（HTTP ${res.status}）`,
    });
  }
  return raw as T;
}

export async function parseValidatedJsonRecord<T extends object>(
  res: Response,
  path: string,
  validate?: (value: Record<string, unknown>) => boolean,
  shapeHint = "JSON 对象",
): Promise<T> {
  return parseValidatedJson<T>(
    res,
    path,
    (value): value is T => isJsonRecord(value) && (validate ? validate(value) : true),
    shapeHint,
  );
}

export function unwrapPageItems<T>(payload: unknown, path: string): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (isJsonRecord(payload) && Array.isArray(payload.items)) return payload.items as T[];
  throw new ApiResponseFormatError({
    status: 200,
    path,
    reason: "invalid_shape",
    message: `${path} 返回了异常列表结构（期望数组或含 items 数组的分页对象）`,
  });
}

export function hasStringField(record: Record<string, unknown>, key: string): boolean {
  return typeof record[key] === "string";
}

export function hasBooleanField(record: Record<string, unknown>, key: string): boolean {
  return typeof record[key] === "boolean";
}

export function hasNumberField(record: Record<string, unknown>, key: string): boolean {
  return typeof record[key] === "number" && Number.isFinite(record[key]);
}

export function hasArrayField(record: Record<string, unknown>, key: string): boolean {
  return Array.isArray(record[key]);
}

export function isTaskReportShape(record: Record<string, unknown>): boolean {
  return hasStringField(record, "id") && hasStringField(record, "status");
}

export function isSharedAssetPageShape(record: Record<string, unknown>): boolean {
  return hasArrayField(record, "items") && hasStringField(record, "result_revision");
}

export function isSavedAssetShape(record: Record<string, unknown>): boolean {
  return hasStringField(record, "id");
}

export function isSharedAssetPreviewShape(record: Record<string, unknown>): boolean {
  return (
    hasStringField(record, "version_id")
    && hasNumberField(record, "version")
    && hasStringField(record, "content_sha256")
    && hasStringField(record, "metadata_etag")
  );
}

export function isMessageAttachmentPreviewShape(record: Record<string, unknown>): boolean {
  return hasStringField(record, "version_id") && hasBooleanField(record, "previewable");
}

export function isFindingCandidatePageShape(record: Record<string, unknown>): boolean {
  return hasStringField(record, "subject_id") && hasArrayField(record, "items");
}

export function isFindingLexicalSearchShape(record: Record<string, unknown>): boolean {
  return hasStringField(record, "subject_id") && hasArrayField(record, "items");
}

export function isReportCitationsShape(record: Record<string, unknown>): boolean {
  return hasBooleanField(record, "recorded") && hasArrayField(record, "items");
}

export function isDataImportRowShape(record: Record<string, unknown>): boolean {
  return hasStringField(record, "id") && hasStringField(record, "status");
}

export function isWorkspaceSnapshotListShape(record: Record<string, unknown>): boolean {
  return hasArrayField(record, "items");
}

export function isProjectWorkspaceSnapshotListShape(record: Record<string, unknown>): boolean {
  return (
    hasStringField(record, "project_id")
    && hasArrayField(record, "items")
    && hasNumberField(record, "total")
    && hasNumberField(record, "limit")
    && hasNumberField(record, "offset")
    && hasBooleanField(record, "has_more")
  );
}

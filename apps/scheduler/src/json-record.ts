/**
 * JSONB 与弱类型行字段边界解析单一权威工具模块。
 *
 * 统一替代各模块重复定义的 `asRecord` / `asObj` / `asTrimmed` 样板，
 * 对 `null`、数组、`Buffer`、`Date` 与非有限数值执行 fail-closed 防护。
 */

/** 判断值是否为非空、非数组、非二进制/日期的 JSON 对象记录。 */
export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && !(value instanceof Date)
    && !ArrayBuffer.isView(value)
  );
}

/** 将未知 JSONB 值收窄为普通键值对象；非对象值一律返回空对象 `{}`。 */
export function asJsonRecord(value: unknown): Record<string, unknown> {
  return isJsonRecord(value) ? value : {};
}

/** 将未知 JSONB 值收窄为普通键值对象；非对象值一律返回 `null`。 */
export function asJsonRecordOrNull(value: unknown): Record<string, unknown> | null {
  return isJsonRecord(value) ? value : null;
}

/** 提取非空去首尾空白字符串；非字符串或纯空白返回 `null`。 */
export function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 从未知 JSONB 对象安全读取字符串字段。
 * 默认去除首尾空白并在为空时返回 `null`；传 `{ trim: false }` 时保留原始非空字符串（如结构化签名）。
 */
export function readStringField(
  source: unknown,
  key: string,
  options?: { trim?: boolean },
): string | null {
  const value = asJsonRecord(source)[key];
  if (typeof value !== "string") return null;
  if (options?.trim === false) {
    return value.length > 0 ? value : null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 将未知标量安全收窄为非负截断整数；非有限数（NaN / Infinity / 不可解析字符串）一律返回回退值。 */
export function readNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
  }
  return fallback;
}

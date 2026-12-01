/**
 * #1320：多个来源给出的目标环境是否可继承。
 *
 * 纯判定，不碰数据库：逐字段比较，只在**全部来源一致且每个字段都合法**时返回该环境；
 * 缺失、非法（有值但不是字符串）或互相矛盾一律返回 null（判定侧继续得到 unknown）。
 */
export type MergedEnvironment = { software?: string; version?: string };

type Field = { ok: true; value?: string } | { ok: false };

function field(record: Record<string, unknown>, key: "software" | "version"): Field {
  if (!Object.hasOwn(record, key)) return { ok: true };
  const raw = record[key];
  // 显式 null/undefined 视为未声明；有值但不是字符串则整条记录不合法，不做静默丢弃。
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  return { ok: true, value: trimmed.slice(0, 80) };
}

export function normalizeEnvironment(value: unknown): MergedEnvironment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const software = field(record, "software");
  if (!software.ok) return null;
  const version = field(record, "version");
  if (!version.ok) return null;
  if (!software.value && !version.value) return null;
  return { ...(software.value ? { software: software.value } : {}), ...(version.value ? { version: version.value } : {}) };
}

export function sameEnvironment(values: readonly unknown[]): MergedEnvironment | null {
  const normalized: MergedEnvironment[] = [];
  for (const value of values) {
    const item = normalizeEnvironment(value);
    if (!item) return null;
    normalized.push(item);
  }
  const [first] = normalized;
  if (!first) return null;
  // 逐字段比较：字段值里允许出现分隔符，不能拼字符串当键。
  const same = (left: MergedEnvironment, right: MergedEnvironment): boolean =>
    (left.software ?? null) === (right.software ?? null) && (left.version ?? null) === (right.version ?? null);
  return normalized.every((item) => same(item, first)) ? first : null;
}

export type ProjectEnvironmentLookup =
  | { state: "configured"; value: MergedEnvironment }
  | { state: "absent" }
  | { state: "unavailable" };

/** #1320：把配置值判成三态；读不到（未配置/形状非法）与读取失败必须分开。 */
export function classifyProjectEnvironment(value: unknown): { state: "configured"; value: MergedEnvironment } | { state: "absent" } {
  const normalized = normalizeEnvironment(value);
  return normalized ? { state: "configured", value: normalized } : { state: "absent" };
}

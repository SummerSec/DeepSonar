/**
 * #1320：多个来源给出的目标环境是否可继承。
 *
 * 纯判定，不碰数据库：只在**全部来源一致且形状合法**时返回该环境，
 * 缺失、非法或互相矛盾一律返回 null（判定侧继续得到 unknown）。
 */
export type MergedEnvironment = { software?: string; version?: string };

function scalar(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 80) : undefined;
}

export function normalizeEnvironment(value: unknown): MergedEnvironment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const software = scalar(record.software);
  const version = scalar(record.version);
  if (!software && !version) return null;
  return { ...(software ? { software } : {}), ...(version ? { version } : {}) };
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
  const key = `${first.software ?? ""}|${first.version ?? ""}`;
  const consistent = normalized.every((item) => `${item.software ?? ""}|${item.version ?? ""}` === key);
  return consistent ? first : null;
}

import { sql } from "./db.js";

/**
 * #1219：Job 创建时把画布上的目标环境（software/version）冻结进快照。
 *
 * 与 device_requirement、network_policy 同模式：只在创建期读一次画布，之后执行期
 * 只认快照。缺失或非法时不附加（判定侧因此得到 unknown，而不是冒充适用）。
 */
export type FrozenEnvironment = { software?: string; version?: string };

function scalar(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 80) : undefined;
}

export function readFrozenEnvironment(value: unknown): FrozenEnvironment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const software = scalar(record.software);
  const version = scalar(record.version);
  if (!software && !version) return null;
  return { ...(software ? { software } : {}), ...(version ? { version } : {}) };
}

export async function freezeSnapshotEnvironment<T extends object>(
  db: typeof sql,
  canvasId: string | null | undefined,
  snapshot: T,
): Promise<T & { environment?: FrozenEnvironment }> {
  if (!canvasId) return snapshot;
  const [canvas] = await db<[{ target_json?: unknown }?]>`
    SELECT target_json FROM canvases WHERE id = ${canvasId} FOR SHARE`;
  const target = canvas?.target_json;
  if (!target || typeof target !== "object" || Array.isArray(target)) return snapshot;
  const record = target as Record<string, unknown>;
  const environment =
    readFrozenEnvironment(record.target_environment) ?? readFrozenEnvironment(record.environment);
  return environment ? { ...snapshot, environment } : snapshot;
}

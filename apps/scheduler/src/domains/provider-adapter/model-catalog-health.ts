import { ModelDescriptor, type ModelCatalogHealthStatus } from "@deepsonar/shared-types";
import { config } from "../../config.js";

export function catalogHealth(health: unknown, fetchedAt: unknown): ModelCatalogHealthStatus {
  if (health === "error") return "probe_failed";
  if (health !== "ok" && !fetchedAt) return "unsupported";
  const timestamp = fetchedAt instanceof Date ? fetchedAt.getTime()
    : typeof fetchedAt === "string" ? Date.parse(fetchedAt) : NaN;
  const age = Date.now() - timestamp;
  return health === "ok" && age >= 0 && age < config.modelCatalogTtlMs ? "verified" : "stale";
}

// 推理明确拒绝的模型可能仍在上游目录中；刷新目录不能提前解除冷却。
const cooldownMs = 5 * 60_000;
const unavailableUntil = new Map<string, number>();

export function modelCoolingDown(credentialId: string, model: string): boolean {
  return (unavailableUntil.get(`${credentialId}:${model}`) ?? 0) > Date.now();
}

export function coolDownModel(credentialId: string, model: string): void {
  if (!ModelDescriptor.shape.model_id.safeParse(model).success || modelCoolingDown(credentialId, model)) return;
  const key = `${credentialId}:${model}`;
  const until = Date.now() + cooldownMs;
  unavailableUntil.set(key, until);
  setTimeout(() => {
    if (unavailableUntil.get(key) === until) unavailableUntil.delete(key);
  }, cooldownMs).unref();
}

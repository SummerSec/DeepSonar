import { buildRepairFeedback, ModelDescriptor, type ModelCatalogHealthStatus } from "@deepsonar/shared-types";
import { config } from "../../config.js";

const clockSkewMs = 60_000;

export function catalogHealth(health: unknown, fetchedAt: unknown, declared = false): ModelCatalogHealthStatus {
  if (health === "error") return "probe_failed";
  if (health === "ok" && declared) return "verified";
  if (health !== "ok" && !fetchedAt) return "unsupported";
  const timestamp = fetchedAt instanceof Date ? fetchedAt.getTime()
    : typeof fetchedAt === "string" ? Date.parse(fetchedAt) : NaN;
  const age = Date.now() - timestamp;
  return health === "ok" && age >= -clockSkewMs && age < config.modelCatalogTtlMs ? "verified" : "stale";
}

// 推理明确拒绝的模型可能仍在上游目录中；刷新目录不能提前解除冷却。
const cooldownMs = 5 * 60_000;
const unavailableUntil = new Map<string, number>();

export function modelCoolingDownRepair(unavailableCount: number) {
  return buildRepairFeedback({
    code: "provider_credential_health_unavailable", category: "model_correctable",
    operation: "resolve_provider_credential", path: "model_ref",
    message: "指定模型正在冷却。请重新查询可用模型后再提交，或等待冷却结束。",
    expected: { kind: "available_provider_model" }, observed_shape: { unavailable_count: unavailableCount },
    next_action: "list_available_providers_and_resubmit",
  });
}

export class ModelCoolingDownError extends Error {
  readonly repair;
  readonly code;

  constructor(readonly modelRef: string) {
    const repair = modelCoolingDownRepair(1);
    super(repair.message);
    this.name = "ModelCoolingDownError";
    this.repair = repair;
    this.code = repair.code;
  }
}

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

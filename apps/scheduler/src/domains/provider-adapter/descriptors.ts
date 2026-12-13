import {
  DEFAULT_MODEL_CATALOG_HEALTH,
  MODEL_DESCRIPTOR_SCHEMA,
  ModelDescriptor,
  freezeModelDescriptor,
  selectModelDescriptors,
  type FrozenModelDescriptor,
  type ModelCatalogHealthStatus,
  type ModelDescriptor as Descriptor,
  type ModelSelectionRequirements,
} from "@deepsonar/shared-types";
import { normalizeModelCatalog, normalizePersistedModelDescriptorRow } from "../../credentials.js";

export { normalizePersistedModelDescriptorRow, selectModelDescriptors, freezeModelDescriptor };

/**
 * Lift legacy string model_catalog_json rows into structured descriptors.
 * Unknown capability fields stay conservative (tools/streaming true for LLM
 * catalogs; health defaults to verified only when explicitly marked).
 */
export function descriptorsFromStringCatalog(input: {
  provider: string;
  catalogJson: unknown;
  catalogRevision: string;
  compatibleAgentClis?: Array<"pi" | "dsh">;
  healthStatus?: ModelCatalogHealthStatus;
  contextWindow?: number | null;
}): Descriptor[] {
  const models = normalizeModelCatalog(input.catalogJson);
  const health = input.healthStatus ?? "verified";
  const clis = input.compatibleAgentClis ?? (["pi", "dsh"] as const);
  const revision = input.catalogRevision.trim() || `legacy:${input.provider}`;
  return models.map((modelId) =>
    ModelDescriptor.parse({
      schema: MODEL_DESCRIPTOR_SCHEMA,
      provider: input.provider,
      model_id: modelId,
      display_name: modelId,
      context_window: input.contextWindow ?? null,
      max_output_tokens: null,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: false,
      reasoning_efforts: [],
      input_modalities: ["text"],
      output_modalities: ["text"],
      cost: null,
      rate_limits: null,
      compatible_agent_clis: [...clis],
      health_status: health,
      catalog_revision: revision,
    }),
  );
}

export function validateModelDescriptor(value: unknown): Descriptor {
  return ModelDescriptor.parse(value);
}

export type ResolveModelDescriptorCatalogInput = {
  provider: string;
  catalogJson: unknown;
  descriptorsJson?: unknown;
  catalogRevision?: string | null;
  compatibleAgentClis?: Array<"pi" | "dsh">;
  healthStatus?: ModelCatalogHealthStatus;
  contextWindow?: number | null;
};

function parseDescriptorCatalog(input: ResolveModelDescriptorCatalogInput, normalizeLegacyCachedClis: boolean): Descriptor[] {
  const structured = input.descriptorsJson ?? input.catalogJson;
  if (Array.isArray(structured) && structured.some((row) => row && typeof row === "object")) {
    const descriptors = structured.map((row) =>
      ModelDescriptor.parse(normalizeLegacyCachedClis ? normalizePersistedModelDescriptorRow(row) : row),
    );
    if (descriptors.some((row) => row.provider !== input.provider)) throw new Error("model descriptor provider mismatch");
    return descriptors.map((row) => ({ ...row, ...(input.healthStatus ? { health_status: input.healthStatus } : {}) }));
  }
  return descriptorsFromStringCatalog({
    provider: input.provider,
    catalogJson: input.catalogJson,
    catalogRevision: input.catalogRevision?.trim() || `legacy:${input.provider}:string-catalog`,
    compatibleAgentClis: input.compatibleAgentClis,
    healthStatus: input.healthStatus,
    contextWindow: input.contextWindow,
  });
}

/** Prefer structured descriptors; fall back to lifting string catalogs. Strict for fresh probes/writes. */
export function resolveModelDescriptorCatalog(input: ResolveModelDescriptorCatalogInput): Descriptor[] {
  return parseDescriptorCatalog(input, false);
}

/**
 * Persisted DB cache read boundary (#1598): strips retired historical CLIs
 * (`claude-code` / `codex` / `open-code`) before strict ModelDescriptor parsing.
 */
export function resolvePersistedModelDescriptorCatalog(input: ResolveModelDescriptorCatalogInput): Descriptor[] {
  return parseDescriptorCatalog(input, true);
}

export function selectModelsForRequirements(
  catalog: readonly Descriptor[],
  requirements: ModelSelectionRequirements,
): Descriptor[] {
  return selectModelDescriptors(catalog, requirements);
}

export function findDescriptorForModel(
  catalog: readonly Descriptor[],
  modelId: string | null | undefined,
): Descriptor | null {
  const bare = typeof modelId === "string" ? modelId.trim() : "";
  if (!bare) return null;
  return catalog.find((row) => row.model_id === bare) ?? null;
}

export function freezeDescriptorOrNull(row: Descriptor | null): FrozenModelDescriptor | null {
  return row ? freezeModelDescriptor(row) : null;
}

export function defaultHealthWhenMissing(): ModelCatalogHealthStatus {
  return DEFAULT_MODEL_CATALOG_HEALTH;
}

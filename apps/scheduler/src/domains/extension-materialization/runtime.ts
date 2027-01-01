import { isDeepStrictEqual } from "node:util";
import { COMPONENT_MATERIALIZATION_FAILED, FrozenMaterializationPack, PI_EXTENSION_REGISTRY } from "@deepsonar/shared-types";
import { assertPiExtensionRuntimeImageVersion, parseFrozenPiExtensions } from "../../pi-extensions.js";
import { freezeMaterializationPackAtJobCreate, materializeDeclaredComponents } from "./admit.js";
import { componentManual, listMaterializationComponents } from "./catalog.js";

type Image = { image_key: string; compatible_agent_clis: readonly string[]; readiness: string; image_version?: string | null };

export function availablePiExtensions(enabled: boolean, images: readonly Image[], allowEgress: boolean) {
  if (!enabled) return [];
  return listMaterializationComponents().filter(row => row.type === "pi_extension").map(row => {
    const id = row.component_id.slice("pi.extension.".length);
    const registration = PI_EXTENSION_REGISTRY[id as keyof typeof PI_EXTENSION_REGISTRY];
    const compatible = images.filter(image => {
      if (!row.compatible_image_keys.includes(image.image_key) || !image.compatible_agent_clis.includes("pi")) return false;
      try { assertPiExtensionRuntimeImageVersion(registration, image.image_version); return true; }
      catch { return false; }
    });
    const availableImages = compatible.filter(image => image.readiness === "ready" && (!row.allow_network || allowEgress));
    return {
      id, agent_cli: "pi", version: row.version, requires_egress: row.allow_network,
      min_runtime_image_version: "min_runtime_image_version" in registration ? registration.min_runtime_image_version : null,
      compatible_images: compatible.map(image => ({ image_key: image.image_key, version: image.image_version })),
      available_image_keys: availableImages.map(image => image.image_key), available: availableImages.length > 0,
    };
  });
}

export function validateRuntimeComponents(input: {
  extensions: unknown; pack: unknown; agentCli: "pi" | "dsh"; imageKey: string;
  imageVersion?: string | null; allowEgress: boolean;
}) {
  try {
    const extensions = parseFrozenPiExtensions(input.extensions);
    const ids = extensions.map(ext => ext.id);
    const manuals: Record<string, string> = {};
    if (!ids.length && input.pack === undefined) return { extensions, manuals };
    const pack = FrozenMaterializationPack.parse(input.pack);
    const expected = freezeMaterializationPackAtJobCreate({
      piExtensionIds: ids, imageKey: input.imageKey, agentCli: input.agentCli,
    });
    if (!expected.ok || !isDeepStrictEqual(pack, expected.pack)) throw new Error("pack differs");
    const selected = materializeDeclaredComponents({ frozenPack: pack, requestedIds: ids });
    if (!selected.ok || selected.frozen.length !== pack.components.length) throw new Error("undeclared component");
    for (const ext of extensions) {
      assertPiExtensionRuntimeImageVersion(PI_EXTENSION_REGISTRY[ext.id as keyof typeof PI_EXTENSION_REGISTRY], input.imageVersion);
    }
    for (const component of selected.frozen) {
      if (!component.manuals_path || (component.allow_network && !input.allowEgress)) throw new Error("not allowed");
      manuals[component.manuals_path] = componentManual(component);
    }
    return { extensions, manuals };
  } catch {
    throw Object.assign(new Error(COMPONENT_MATERIALIZATION_FAILED), { code: COMPONENT_MATERIALIZATION_FAILED });
  }
}

import { z } from "zod";
import { validationHttpError } from "../http-validation-error.js";
import {
  CUSTOM_EXPORT_MODULES,
  rejectUnknownProjectExportModules,
  unknownExportModulesError,
} from "./modules.js";

export const ProjectExportBody = z.object({
  preset: z.enum(["configuration", "project_full", "evidence_archive", "custom"]).default("configuration"),
  modules: z.array(z.enum(CUSTOM_EXPORT_MODULES)).optional(),
  include_blobs: z.boolean().optional(),
  allow_active_jobs: z.boolean().optional(),
  credentials: z.object({ mode: z.enum(["excluded", "metadata"]).optional() }).optional(),
});

export type ProjectExportBody = z.infer<typeof ProjectExportBody>;

export function parseProjectExportRequest(
  input: unknown,
):
  | { ok: true; body: ProjectExportBody }
  | { ok: false; status: 400; body: NonNullable<ReturnType<typeof rejectUnknownProjectExportModules>> } {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const rejected = rejectUnknownProjectExportModules(raw.preset, raw.modules);
  if (rejected) return { ok: false, status: 400, body: rejected };
  return { ok: true, body: ProjectExportBody.parse(raw) };
}

export const PLATFORM_EXPORT_MODULES = [
  "global_rules", "agent_roles", "global_role_configs", "skill_sources", "credentials",
] as const;
export const PlatformExportPreset = z.enum(["platform_full", "custom"]);

export const PlatformExportBody = z.object({
  preset: PlatformExportPreset.default("platform_full"),
  modules: z.array(z.enum(PLATFORM_EXPORT_MODULES)).optional(),
  credentials: ProjectExportBody.shape.credentials,
}).transform(body => {
  const selected = new Set(body.preset === "custom" ? body.modules : PLATFORM_EXPORT_MODULES);
  if (body.credentials?.mode === "excluded") selected.delete("credentials");
  return { ...body, modules: PLATFORM_EXPORT_MODULES.filter(name => selected.has(name)) };
}).refine(body => body.modules.length > 0, { path: ["modules"], message: "请至少选择一个平台导出模块" });

export type PlatformExportBody = z.infer<typeof PlatformExportBody>;

export function parsePlatformExportRequest(input: unknown = {}) {
  const parsed = PlatformExportBody.safeParse(input, { reportInput: true });
  if (parsed.success) return { ok: true, body: parsed.data } as const;

  const rejected = new Set<string>();
  for (const issue of parsed.error.issues) {
    if (issue.code === "invalid_value" && issue.path[0] === "modules" && typeof issue.input === "string") {
      rejected.add(issue.input);
    }
  }
  if (rejected.size) return { ok: false, status: 400, body: unknownExportModulesError([...rejected]) } as const;
  const invalid = validationHttpError(parsed.error);
  if (!invalid) throw parsed.error;
  return { ok: false, status: invalid.statusCode, body: invalid.body } as const;
}

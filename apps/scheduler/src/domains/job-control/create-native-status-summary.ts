import {
  buildAgentRuntimeLaunchSpecification, freezeAgentCliRuntime, requireAgentCliRuntimeAdapter,
} from "@deepsonar/runtime-sandbox";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { freezeAgentRuntimeProfile } from "../../agent-runtime-profile.js";
import { config } from "../../config.js";
import { ensureCanvasForTaskInTransaction } from "../../core.js";
import { withOperationConflictRetry } from "../../db-conflict-retry.js";
import { sql } from "../../db.js";
import { freezeGatewayProviderBinding } from "../../gateway-provider-binding.js";
import { freezeJobSkillCatalog } from "../../job-skill-catalog.js";
import { inc } from "../../metrics.js";
import { ModelCatalogMismatchError } from "../../provider-effective-model.js";
import { extractModelsFromSettings } from "../../provider-settings.js";
import { resolveRuntimeImageForJob } from "../../runtime-images.js";
import { persistNativeStatusSummary } from "../job-lifecycle/native-status-recovery.js";
import { PTY_CONSENT_MODE, ptyConsentActorId, PtyContinuationConsentError } from "../job-lifecycle/pty-continuation-consent.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "../job-lifecycle/replay-licence.js";
import { parseProjectAgentAllowlist } from "../project-agent-allowlist/index.js";
import { modelCoolingDown, ModelCoolingDownError } from "../provider-adapter/model-catalog-health.js";
import { ProviderCredentialResolveError, resolveProviderCredentialForJob } from "../provider-adapter/resolve-credential.js";
import { selectCredentialSnapshotModel } from "../role-runtime-snapshot/credential-model.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import type { RoleRuntimeSnapshotTransaction } from "../role-runtime-snapshot/ports.js";
import { resolveEffectiveSandboxLimits } from "../role-runtime-snapshot/sandbox-limits.js";
import { emptyIsolatedSharedAssetsSnapshot } from "../shared-assets/job-selection.js";

const type = NATIVE_PLATFORM_STATUS_SUMMARY;
const bodySchema = z.strictObject({
  project_id: z.string().uuid(),
  type: z.literal(type),
  pty_continuation: z.literal(PTY_CONSENT_MODE),
  payload: z.strictObject({}).optional(),
});

/** 直接冻结固定配置。项目目录提供模型和镜像，不提供指令或工具。 */
async function freezeSnapshot(tx: typeof sql, projectId: string): Promise<AgentRuntimeSnapshot | null> {
  // 此事务只创建新画布和 Job。冻结前锁定项目，避免并发修改白名单。
  const [project] = await tx`SELECT config_json FROM projects WHERE id=${projectId} AND status='active' FOR SHARE`;
  if (!project) return null;
  const allowlist = parseProjectAgentAllowlist(project.config_json);
  allowlist.enabled_agent_clis = allowlist.enabled_agent_clis.filter(cli => cli === "pi");
  const snapshotDb = tx as unknown as RoleRuntimeSnapshotTransaction;
  const credential = await resolveProviderCredentialForJob({
    db: snapshotDb, projectId, allowlist, provider: "anthropic", allowCapacityWait: true, modelRef: allowlist.default_model_ref,
    selectModel: credential => selectCredentialSnapshotModel({
      credential, modelRef: allowlist.default_model_ref, explicitModelRef: allowlist.default_model_ref,
      fallbackModelRefs: allowlist.fallback_model_refs,
    }),
  });
  const cli = credential?.agent_cli;
  if (!credential || cli !== "pi") return null;
  const model = credential.resolved_upstream_model;
  if (!model || !extractModelsFromSettings(credential.settings_config_json, cli).includes(model)) return null;

  const image = await resolveRuntimeImageForJob(tx, projectId, type, "deepsonar-base");
  const job_skill_catalog = await freezeJobSkillCatalog(snapshotDb, projectId);
  // 读取镜像与技能期间可能收到上游下线信号。只复查已选模型，不重新选派。
  if (modelCoolingDown(credential.id, model)) throw new ModelCoolingDownError(model);
  const profile = freezeAgentRuntimeProfile({
    schema: "deepsonar.agent-runtime-profile/v1", profile_version: 1, agent_cli: cli,
    provider_ref: { credential_id: credential.id, provider: credential.provider }, model_ref: model,
    reasoning_effort: null, context_window_tokens: null, extensions: [], system_prompt_ref: null,
    env_refs: [{ name: "DEEPSONAR_GATEWAY_TOKEN_FILE", source: "gateway" }],
    native_options: {
      pi: { model, provider: "anthropic", extensions: [], observational_memory: null },
      dsh: null,
    },
    resolution_order: ["global", "project", "role", "task", "job"],
  });
  return {
    name: type, role_kind: "system", ui_color: null, agent_cli: cli, dsh_task_mode: "standard",
    agent_runtime: freezeAgentCliRuntime(requireAgentCliRuntimeAdapter(cli, image.image_key)),
    runtime_profile: profile, agent_runtime_launch: buildAgentRuntimeLaunchSpecification(profile, image.image_key),
    model, upstream_model: model, pi_provider: cli === "pi" ? "anthropic" : null, reasoning: null,
    credential_id: credential.id, credential_name: credential.name, credential_provider: credential.provider,
    gateway_provider_binding: freezeGatewayProviderBinding(credential),
    ...(credential.selection ? { credential_selection: credential.selection } : {}),
    env_vars: {}, env_keys: [], modules: [], module_selectors: [], expanded_modules: [], missing_modules: [],
    module_content_hash: "", skill_revisions: [], job_skill_catalog,
    skills: [], commands: [], mcps: [], subagents: [], role_description: "内部只读状态摘要", instructions_markdown: null,
    platform_tools: [], context_window_tokens: null, settings_config_json: {}, config_files: [], pi_extensions: [],
    role_config_id: null, role_config_version: null, runtime_image_key: image.image_key, runtime_image: image,
    sandbox_limits: resolveEffectiveSandboxLimits(undefined, config.runtime.sandboxLimits),
    network_policy: { allow_egress: false },
    ...emptyIsolatedSharedAssetsSnapshot("system_asset_free"),
  };
}

export async function createNativeStatusSummary(req: FastifyRequest, reply: FastifyReply, projectId: string) {
  const actorId = ptyConsentActorId(req.actor, projectId);
  if (!actorId) return reply.code(403).send({
    error: "固定只读摘要要求已认证管理员用户", error_code: "PTY_CONTINUATION_CONSENT_DENIED",
  });
  if (!bodySchema.safeParse(req.body).success) return reply.code(400).send({
    error: "固定只读摘要仅接受项目、任务类型、checkpoint_once 和可选空 payload",
    error_code: "NATIVE_STATUS_SUMMARY_INPUT_INVALID",
  });
  if (config.runtime.agentMode !== "real") return reply.code(409).send({
    error: "固定只读摘要要求启用真实沙箱", error_code: "NATIVE_STATUS_SUMMARY_UNAVAILABLE",
  });
  try {
    const job = await withOperationConflictRetry("create_job", () => sql.begin(async raw => {
      const tx = raw as unknown as typeof sql;
      const snapshot = await freezeSnapshot(tx, projectId);
      if (!snapshot) return null;
      const canvasId = await ensureCanvasForTaskInTransaction(raw as unknown as Parameters<typeof ensureCanvasForTaskInTransaction>[0], {
        projectId, title: snapshot.role_description, target: {
          type, network_policy: { allow_egress: false }, convergence: { hub_paused: true },
        },
      });
      return persistNativeStatusSummary(tx, { projectId, canvasId, actorId, snapshot, timeoutSec: 240 });
    }));
    if (job) {
      inc("deepsonar_jobs_created_total", { type });
      return reply.code(201).send({ id: job.id, project_id: projectId, canvas_id: job.canvas_id, type, status: job.status });
    }
  } catch (error) {
    if (error instanceof PtyContinuationConsentError) return reply.code(409).send({
      error: "创建期续做许可无法确认，任务未创建", error_code: error.message,
    });
    if (!(error instanceof ProviderCredentialResolveError || error instanceof ModelCatalogMismatchError || error instanceof ModelCoolingDownError)) throw error;
  }
  return reply.code(409).send({
    error: "固定只读摘要要求启用的项目与已准入的 Pi Anthropic 模型",
    error_code: "NATIVE_STATUS_SUMMARY_UNAVAILABLE",
  });
}

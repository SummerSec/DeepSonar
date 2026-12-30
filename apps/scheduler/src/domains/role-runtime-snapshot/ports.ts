import type { GatewayProviderBinding } from "../../gateway-provider-binding.js";
import type { RuntimeImageSnapshot } from "../../runtime-images.js";
import type { MissingModule } from "../../skill-sources.js";
import type { FrozenCapabilityPack } from "../capability-pack/catalog.js";
import type { FrozenAgentRuntimeProfile,
  FrozenLanguageServerCapability,
  FrozenCliCapability,
  FrozenCliCapabilityPack,
  FrozenMaterializationPack,
  FrozenProviderModelSnapshot } from "@deepsonar/shared-types";
import type { PlatformToolName, ReasoningValue, RuntimeProfileOverridePayload } from "@deepsonar/shared-types";
import type { SharedAssetSelection } from "../shared-assets/application.js";
import type { FrozenJobSkillCatalog } from "../../job-skill-catalog.js";
import type { AgentCliRuntimeSnapshot, AgentRuntimeLaunchSpecification } from "@deepsonar/runtime-sandbox";
import type { EffectiveSandboxLimits, FrozenNetworkPolicy } from "./sandbox-limits.js";
import type { FrozenRuntimeKnobs, RuntimeKnobOverride } from "../../runtime-knobs.js";

/** Minimal transaction-shaped client accepted by the snapshot application. */
export type RoleRuntimeSnapshotTransaction = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) & {
  json?: (value: unknown) => unknown;
};

export interface RoleRuntimeSnapshotResult {
  credential_selection?: import("../provider-adapter/resolve-credential.js").CredentialSelection;
  task_contract?: import("@deepsonar/shared-types").TaskContract;
  name: string;
  role_kind: "role" | "hub" | "system";
  ui_color: string | null;
  agent_cli: string;
  /** DSH tool presentation preset frozen for this Job; ignored by other CLIs. */
  dsh_task_mode: "standard" | "ptc";
  /** Immutable adapter implementation/capability contract captured at Job creation. */
  agent_runtime: AgentCliRuntimeSnapshot;
  /** Unified provider/CLI/profile projection frozen with this Job (#613). */
  runtime_profile: FrozenAgentRuntimeProfile;
  /** Adapter-owned launch contract derived from the frozen Runtime Profile (#617). */
  agent_runtime_launch: AgentRuntimeLaunchSpecification;
  model: string | null;
  /** Actual upstream model ID after resolving CLI aliases such as fable. */
  upstream_model: string | null;
  /** Frozen Pi models.json route for `--provider`. Null for non-Pi CLIs. */
  pi_provider: string | null;
  reasoning: ReasoningValue | null;
  env_vars: Record<string, string>;
  env_keys: string[];
  credential_id: string | null;
  credential_name: string | null;
  credential_provider: string | null;
  /** Nonsecret credential configuration binding; absent legacy Jobs must be regenerated. */
  gateway_provider_binding?: GatewayProviderBinding;
  modules: string[];
  module_selectors: string[];
  expanded_modules: {
    source_id: string;
    module_id: string;
    kind: "skill" | "command";
    plugin: string;
    name: string;
    description: string;
    content_hash: string;
  }[];
  missing_modules: MissingModule[];
  module_content_hash: string;
  /** Frozen Capability Pack envelope for this Job; selectors/digest do not follow later source sync. */
  capability_pack?: FrozenCapabilityPack;
  /** Frozen language-server capability selected for this Job (#604); absent when Hub did not admit one. */
  language_server?: FrozenLanguageServerCapability;
  /** Frozen CLI capabilities selected for this Job (#611); absent when Hub did not propose any. */
  cli_capabilities?: FrozenCliCapability[];
  /** Pack fingerprint over the selected CLI capability set (#611). */
  cli_capability_pack?: FrozenCliCapabilityPack;
  /** Frozen Extension/Tool materialization pack (#615); components + digests at Job create. */
  component_materialization_pack?: FrozenMaterializationPack;
  /** Frozen Provider Adapter + Model Descriptor snapshot (#614). */
  provider_model?: FrozenProviderModelSnapshot;
  skill_revisions: { source_id: string; commit_sha: string | null; content_hash: string | null }[];
  /** Immutable Job-wide Skill inventory; source bytes live in CAS. */
  job_skill_catalog: FrozenJobSkillCatalog;
  project_knowledge_catalog?: import("../project-knowledge/catalog-snapshot.js").FrozenKnowledgeCatalog;
  knowledge_assignment?: import("@deepsonar/shared-types").KnowledgeJobAssignment;
  skills: unknown[];
  commands: unknown[];
  mcps: unknown[];
  subagents: unknown[];
  role_description: string;
  instructions_markdown: string | null;
  /** Builtin prompt baseline digest frozen when this Job was created (omitted for non-builtin roles). */
  builtin_instructions_sha256?: string | null;
  /** Optional Hub-composed role profile frozen into this Job. */
  role_profile?: import("@deepsonar/shared-types").HubRoleDefinitionPayload;
  platform_tools: PlatformToolName[];
  /** 最终冻结的通用客户端上下文预算；null 表示 Provider/CLI 默认值。 */
  context_window_tokens: number | null;
  /** Creation-time client budget; absent immutable historical Jobs remain unknown. */
  model_budget?: import("@deepsonar/shared-types").ModelTokenBudget;
  /** Full provider settings profile frozen with the Job and materialized verbatim for the CLI. */
  settings_config_json: unknown;
  config_files: { path: string; content: string; content_sha256: string }[];
  /** Registered Pi extensions frozen at Job create; empty for non-Pi CLIs. */
  pi_extensions: {
    id: string;
    package: string;
    version: string;
    integrity: string;
    entry_path: string;
    workspace_path: string;
    requires_egress: boolean;
    compatible_image_keys: string[];
  }[];
  role_config_id: string | null;
  role_config_version: number | null;
  runtime_image_key: string | null;
  runtime_image: RuntimeImageSnapshot;
  /** Complete, immutable resource contract consumed by Dispatcher. */
  sandbox_limits: EffectiveSandboxLimits;
  /** Project RoleConfig overlay on global RoleConfig; consumed at Job create then dropped. */
  role_runtime_knobs?: { global?: RuntimeKnobOverride; project?: RuntimeKnobOverride };
  /** Frozen batch-1 runtime knobs. Next Job reads current DB; running Job keeps this snapshot. */
  runtime_knobs?: FrozenRuntimeKnobs;
  /** Scheduler-owned type ceiling and effective denial; absent historical snapshots are not authorized. */
  job_replay_policy?: import("../job-lifecycle/replay-licence.js").FrozenJobReplayPolicy;
  /** Added by the Job creation boundary from the canvas target. */
  network_policy?: FrozenNetworkPolicy;
  /** Exact immutable shared-asset candidate versions frozen when this Job is created (compact subset when catalog_ref is set). */
  shared_assets?: SharedAssetSelection[];
  shared_assets_revision?: string;
  /** External content-addressed frozen catalog key (`shared_asset_frozen_catalogs.selection_revision`, #2013). */
  shared_assets_catalog_ref?: string | null;
  shared_assets_catalog_summary?: import("@deepsonar/shared-types").FrozenSharedAssetsCatalogSummary | null;
  shared_assets_isolation_mode?: import("@deepsonar/shared-types").SharedAssetIsolationMode;
  shared_assets_policy?: import("@deepsonar/shared-types").FrozenSharedAssetsPolicy;
  /** Exact immutable Canvas workspace snapshots frozen at Job creation (#1512; source_baseline only). */
  workspace_snapshots?: import("@deepsonar/shared-types").WorkspaceSnapshotFrozenRef[];
}

export interface RoleRuntimeSnapshotApplication {
  resolveAgentSnapshotForJob(
    db: RoleRuntimeSnapshotTransaction,
    projectId: string,
    jobType: string,
    options?: {
      runtimeImageKey?: string | null;
      /** Kernel-only original credential preference during existing-Job recovery. */
      existingCredentialId?: string | null; existingJobId?: string | null;
      /** Hub 提案的 agent_cli；省略时走项目软缺省 / RoleConfig。 */
      agentCli?: string | null;
      /** Hub 提案的 Provider 插件 id（credentials.provider）；禁止提交账号 UUID。Scheduler 在授权目录内解析凭据。 */
      provider?: string | null;
      /** Hub/Task model proposal; resolved against the selected Provider catalog. */
      modelRef?: string | null;
      /** Hub task-level business-instruction override; frozen into this Job only. */
      taskPromptOverride?: string | null;
      /** Hub-composed role profile identity/instructions; permissions still come from the base role. */
      roleDefinition?: import("@deepsonar/shared-types").HubRoleDefinitionPayload | null;
      /** Governed platform role whose permissions/runtime policy back a composed role. */
      baseRoleName?: string | null;
      /** Capability requirements rechecked before the Job snapshot is frozen. */
      modelRequirements?: Record<string, unknown> | null;
      runtimeProfile?: RuntimeProfileOverridePayload | null;
      /** Hub 提案的 language-server capability id（#604）；省略则不冻结。 */
      languageServerCapabilityId?: string | null;
      /** Hub 提案的通用 CLI 能力 id 列表（#611）；省略则不冻结。 */
      cliCapabilityIds?: readonly string[] | null;
      /** Hub 提案的已注册 Pi 扩展 id（#690）；仅能力组合，不来自 RoleConfig.pi_extensions。 */
      piExtensionIds?: readonly string[] | null;
    },
  ): Promise<RoleRuntimeSnapshotResult>;
}

import assert from "node:assert/strict";
import test from "node:test";
import { PI_EXTENSION_REGISTRY } from "@deepsonar/shared-types";

process.env.AGENT_MODE = "fake";
const OM_MIN_IMAGE_VERSION = PI_EXTENSION_REGISTRY["pi-observational-memory"].min_runtime_image_version!;

type SnapshotDb = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) & {
  json?: (value: unknown) => unknown;
};

const {
  resolveAgentSnapshotForJob,
  SnapshotUnresolvableError,
  persistableProjectRoleConfigModel,
  parseProjectImagePolicy,
  scrubIgnoredProjectRoleConfigIdentity,
  scrubStoredProjectImagePolicy,
} = await import("./application.js");
const { config } = await import("../../config.js");

function snapshotDb(input: {
  projectConfig?: unknown;
  role?: Record<string, unknown>;
  projectCfg: Record<string, unknown> | undefined;
  globalCfg: Record<string, unknown> | undefined;
  credential?: Record<string, unknown>;
  runtimeImage?: { version?: string | null; digest?: string };
  queries?: string[];
}): SnapshotDb {
  const query = async (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    input.queries?.push(sql);
    if (sql.includes("FROM agent_roles")) {
      return [input.role ?? { id: "role-audit", name: "audit", description: "audit", kind: "role", builtin: true, ui_color: "#f59e0b" }];
    }
    if (sql.includes("FROM projects")) {
      return [{ config_json: input.projectConfig }];
    }
    if (sql.includes("FROM role_configs") && sql.includes("project_id IS NULL")) {
      return input.globalCfg ? [input.globalCfg] : [];
    }
    if (sql.includes("FROM role_configs")) {
      return input.projectCfg ? [input.projectCfg] : [];
    }
    if (sql.includes("FROM credentials") && (sql.includes("kind") || sql.includes("llm_provider"))) {
      if (!input.credential) return [];
      const row = input.credential;
      return [{
        ...row,
        project_id: row.cred_project_id ?? row.project_id ?? null,
        health_status: row.health_status ?? "ok",
      }];
    }
    if (sql.includes("FROM role_config_files")) return [];
    if (input.runtimeImage && sql.includes("runtime_registry_channel")) {
      return [{ runtime_registry_channel: "github" }];
    }
    if (input.runtimeImage && sql.includes("SELECT ri.id, ri.image_key, ri.official")) {
      return [{
        id: "runtime-image-base",
        image_key: "deepsonar-base",
        official: true,
        enabled: true,
        project_opt_in: false,
        visible_project_ids: [],
        project_enabled: null,
      }];
    }
    if (input.runtimeImage && sql.includes("SELECT ri.id AS runtime_image_id")) {
      const digest = input.runtimeImage.digest ?? `sha256:${"b".repeat(64)}`;
      return [{
        runtime_image_id: "runtime-image-base",
        image_key: "deepsonar-base",
        source_kind: "official",
        official: true,
        runtime_image_version_id: "runtime-image-version-base",
        version: input.runtimeImage.version ?? null,
        resolved_ref: `ghcr.io/summersec/deepsonar-base@${digest}`,
        digest,
        registry_channel: "github",
        tools_manifest_sha256: null,
        contract_version: "deepsonar.runtime.contract/v1",
        scan_summary_json: {
          manual: {
            contract: "deepsonar.runtime.manuals/v1",
            path: "/opt/deepsonar/manuals/index.json",
            version: "2026.09.17",
            sha256: "a".repeat(64),
            count: 1,
          },
        },
        admission_scan_id: "runtime-image-scan-base",
      }];
    }
    return [];
  };
  return Object.assign(query, { json: (value: unknown) => value });
}

test("#674 scrubIgnoredProjectRoleConfigIdentity 清空项目遗留镜像与 model", async () => {
  const seen: string[] = [];
  const db = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    seen.push(sql);
    if (sql.includes("SET runtime_image_key = NULL") && sql.includes("project_id = ?")) {
      assert.equal(values[0], "project-1");
      return [{ id: "cfg-image" }];
    }
    if (sql.includes("SET model = NULL") && sql.includes("project_id = ?") && !sql.includes("FROM projects")) {
      assert.equal(values[0], "project-1");
      return [{ id: "cfg-model" }];
    }
    throw new Error(`unexpected scrub sql: ${sql}`);
  }, { json: (value: unknown) => value });
  const result = await scrubIgnoredProjectRoleConfigIdentity(db, "project-1");
  assert.deepEqual(result, { runtime_image_keys: 1, inherit_global_models: 1 });
  assert.equal(seen.length, 2);
  assert.match(seen[1]!, /agent_cli = NULL/);
  assert.equal(persistableProjectRoleConfigModel(parseProjectImagePolicy({}), "kept"), null);
});

test("#674 image_strategy and role_runtime_images are physically removed", () => {
  const dirty = { image_strategy: "whatever", role_runtime_images: { audit: "deepsonar-audit" }, rules: { hubEnabled: true } };
  assert.equal(scrubStoredProjectImagePolicy(dirty), true);
  assert.deepEqual(dirty, { rules: { hubEnabled: true } });
  assert.equal(parseProjectImagePolicy(dirty).image_strategy, "inherit_global");

  const inherit = { image_strategy: "inherit_global", role_runtime_images: { audit: "deepsonar-audit" } };
  assert.equal(scrubStoredProjectImagePolicy(inherit), true);
  assert.deepEqual(inherit, {});

  const managed = { image_strategy: "project_managed", role_runtime_images: { audit: "deepsonar-audit" } };
  assert.equal(scrubStoredProjectImagePolicy(managed), true);
  assert.deepEqual(managed, {});
  assert.deepEqual(parseProjectImagePolicy(managed), { image_strategy: "inherit_global", role_runtime_images: {} });
});


test("Hub taskPromptOverride replaces business instructions only in the new snapshot", async () => {
  const globalCfg = {
    id: "global-audit-cfg",
    project_id: null,
    agent_cli: "pi",
    model: null,
    version: 4,
    instructions_markdown: "Base role instructions",
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const snapshot = await resolveAgentSnapshotForJob(
    snapshotDb({ projectCfg: undefined, globalCfg }),
    "project-1",
    "audit",
    { taskPromptOverride: "Hub-specific role instructions for this Job" },
  );
  assert.match(snapshot.instructions_markdown ?? "", /Hub-specific role instructions for this Job/);
  assert.equal(snapshot.role_config_id, "global-audit-cfg");
  assert.equal(snapshot.role_config_version, 4);
  assert.match(snapshot.runtime_profile.system_prompt_ref?.sha256 ?? "", /^sha256:[a-f0-9]{64}$/);
  assert.equal(snapshot.platform_tools.includes("emit_finding"), true);
});

test("inherit_global leftover project RoleConfig.model does not steal snapshot model", async () => {
  const leftoverProject = {
    id: "project-audit-cfg",
    project_id: "project-1",
    agent_cli: "pi",
    model: "grok-4.5",
    version: 3,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const globalCfg = {
    id: "global-audit-cfg",
    project_id: null,
    agent_cli: "pi",
    model: "grok-4.6",
    version: 8,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "anthropic",
    status: "active",
    cred_project_id: null,
    agent_cli: "pi",
    settings_config_json: { provider: "anthropic", models: [{ id: "grok-4.6" }] },
    meta_json: {},
    public_metadata_json: {},
  };

  for (const projectConfig of [undefined, {}, { image_strategy: "inherit_global" }, { image_strategy: "dirty" }]) {
    const snapshot = await resolveAgentSnapshotForJob(
      snapshotDb({ projectConfig, projectCfg: leftoverProject, globalCfg, credential }),
      "project-1",
      "audit",
    );
    assert.equal(snapshot.model, "grok-4.6", `model under ${JSON.stringify(projectConfig)}`);
    assert.equal(snapshot.upstream_model, "grok-4.6", `upstream_model under ${JSON.stringify(projectConfig)}`);
    assert.equal(snapshot.agent_cli, "pi");
    assert.equal(snapshot.capability_pack?.id, "role.audit");
    assert.equal(snapshot.capability_pack?.scope, "task");
    assert.match(snapshot.capability_pack?.digest ?? "", /^sha256:[a-f0-9]{64}$/);
  }
});

test("#757 单凭据覆盖软偏好，Hub 显式 CLI 冲突仍 fail-closed", async () => {
  const projectCfg = {
    id: "project-hub-cfg",
    project_id: "project-1",
    agent_cli: "pi",
    model: "grok-4.6",
    version: 1,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "anthropic",
    status: "active",
    cred_project_id: null,
    agent_cli: "dsh",
    settings_config_json: {
      config: `llm-pi-ai:
  providers:
    anthropic:
      api: anthropic-messages
      baseURL: http://127.0.0.1
      models:
        - id: grok-4.6
agent-default-model:
  provider: anthropic
  model: grok-4.6
`,
    },
    meta_json: {},
    public_metadata_json: {},
  };
  const snapshot = await resolveAgentSnapshotForJob(
    snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg: projectCfg, credential }),
    "project-1", "audit",
  );
  assert.equal(snapshot.agent_cli, "dsh");
  const unconfigured = await resolveAgentSnapshotForJob(
    snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg: { ...projectCfg, agent_cli: null }, credential }),
    "project-1", "audit",
  );
  assert.equal(unconfigured.agent_cli, "dsh");
  await assert.rejects(
    () => resolveAgentSnapshotForJob(
      snapshotDb({
        projectConfig: {},
        projectCfg: undefined,
        globalCfg: projectCfg,
        credential,
      }),
      "project-1",
      "audit",
      { agentCli: "pi" },
    ),
    (error: unknown) => {
      assert.ok(error instanceof SnapshotUnresolvableError);
      assert.match(error.message, /独占绑定|agent_cli=dsh.*pi/);
      return true;
    },
  );
});

test("Pi snapshot freezes the CLI model id when RoleConfig stores a deepsonar/ prefix", async () => {
  const projectCfg = {
    id: "project-hub-cfg",
    project_id: "project-1",
    agent_cli: "pi",
    model: "deepsonar/grok-4.6",
    version: 1,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "openai",
    status: "active",
    cred_project_id: null,
    agent_cli: "pi",
    settings_config_json: {
      provider: "openai",
      baseUrl: "http://127.0.0.1/v1",
      api: "openai-responses",
      models: [{ id: "grok-4.6" }],
    },
    meta_json: {},
    public_metadata_json: {},
  };
  const snapshot = await resolveAgentSnapshotForJob(
    snapshotDb({
      projectConfig: {},
      projectCfg: undefined,
      globalCfg: projectCfg,
      credential,
    }),
    "project-1",
    "audit",
  );
  assert.equal(snapshot.agent_cli, "pi");
  assert.equal(snapshot.model, "grok-4.6");
  assert.equal(snapshot.upstream_model, "grok-4.6");
  assert.equal(snapshot.pi_provider, "deepsonar");
  assert.notEqual(snapshot.model, "deepsonar/grok-4.6");
});

test("Hub pi_extension_ids 冻结已注册扩展，未注册 id 使快照不可解析", async () => {
  const projectCfg = {
    id: "project-hub-cfg",
    project_id: "project-1",
    agent_cli: "pi",
    model: "grok-4.6",
    version: 1,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "anthropic",
    status: "active",
    cred_project_id: null,
    agent_cli: "pi",
    // #679: Pi dialect allowlist is models[].id (not Claude Code ANTHROPIC_MODEL env).
    settings_config_json: {
      provider: "anthropic",
      models: [{ id: "grok-4.6" }],
    },
    meta_json: {},
    public_metadata_json: {},
  };
  const snapshot = await resolveAgentSnapshotForJob(
    snapshotDb({
      projectConfig: {},
      projectCfg: undefined,
      globalCfg: projectCfg,
      credential,
    }),
    "project-1",
    "audit",
    { piExtensionIds: ["pi-web-access"] },
  );
  assert.equal(snapshot.pi_extensions.length, 1);
  assert.equal(snapshot.pi_extensions[0]?.id, "pi-web-access");
  assert.equal(snapshot.pi_extensions[0]?.workspace_path, ".pi/agent/extensions/pi-web-access.ts");
  const { validateRuntimeComponents } = await import("../extension-materialization/runtime.js");
  const checked = validateRuntimeComponents({
    extensions: snapshot.pi_extensions, pack: snapshot.component_materialization_pack, agentCli: "pi",
    imageKey: snapshot.runtime_image.image_key, imageVersion: snapshot.runtime_image.image_version, allowEgress: true,
  });
  assert.equal(checked.extensions[0]?.id, "pi-web-access");

  // pi-web-access 不兼容 base；显式 base 时应 fail-closed。
  await assert.rejects(
    () => resolveAgentSnapshotForJob(
      snapshotDb({
        projectConfig: {},
        projectCfg: undefined,
        globalCfg: { ...projectCfg, runtime_image_key: "deepsonar-base" },
        credential,
      }),
      "project-1",
      "audit",
      { piExtensionIds: ["pi-web-access"] },
    ),
    (error: unknown) => error instanceof SnapshotUnresolvableError && /不兼容|扩展/.test(error.message),
  );
  await assert.rejects(
    () => resolveAgentSnapshotForJob(
      snapshotDb({
        projectConfig: {},
        projectCfg: undefined,
        globalCfg: projectCfg,
        credential,
      }),
      "project-1",
      "audit",
      { piExtensionIds: ["not-registered"] },
    ),
    (error: unknown) => error instanceof SnapshotUnresolvableError && /未注册/.test(error.message),
  );
});

test("OM freeze caller admits only the selected immutable image version", async () => {
  const globalCfg = {
    id: "fixture-role-config", project_id: null, agent_cli: "pi", model: "fixture-model", version: 1,
    runtime_image_key: "deepsonar-base", env_vars_json: {}, env_keys: [], modules_json: [],
    skills_json: [], commands_json: [], mcps_json: [], subagents_json: [],
  };
  const credential = {
    id: "fixture-credential", name: "fixture", provider: "openai", status: "active",
    cred_project_id: null, agent_cli: "pi", meta_json: {}, public_metadata_json: {},
    settings_config_json: {
      provider: "openai", baseUrl: "http://127.0.0.1/v1", api: "openai-responses",
      models: [{ id: "fixture-model" }],
    },
  };
  const previousAgentMode = config.runtime.agentMode;
  Reflect.set(config.runtime, "agentMode", "real");
  try {
    // #979 review P1: the floor is 0.6.3 again, so only versions below it (and
    // malformed ones) are rejected; 0.6.3/0.6.4/0.6.14 are admitted.
    for (const version of [null, "configured-local", "0.6.2", "0.6.3garbage"]) {
      const queries: string[] = [];
      await assert.rejects(
        () => resolveAgentSnapshotForJob(snapshotDb({
          projectConfig: {}, projectCfg: undefined, globalCfg, credential,
          runtimeImage: { version }, queries,
        }), "project-1", "audit", {
          piExtensionIds: ["pi-observational-memory"],
          // Untrusted task metadata is intentionally ignored by the resolver.
          ...({
            runtimeImageVersion: OM_MIN_IMAGE_VERSION,
            runtimeImageDigest: `sha256:${"c".repeat(64)}`,
          } as unknown as Parameters<typeof resolveAgentSnapshotForJob>[3]),
        }),
        (error: unknown) => error instanceof SnapshotUnresolvableError
          && /PI_EXTENSION_RUNTIME_IMAGE_VERSION_(INVALID|UNSUPPORTED)/.test(error.message),
      );
      assert.equal(queries.some((query) => /\b(?:INSERT|UPDATE|DELETE)\b/i.test(query)), false);
    }

    const queries: string[] = [];
    const admitted = await resolveAgentSnapshotForJob(snapshotDb({
      projectConfig: {}, projectCfg: undefined, globalCfg, credential,
      runtimeImage: { version: OM_MIN_IMAGE_VERSION, digest: `sha256:${"d".repeat(64)}` }, queries,
    }), "project-1", "audit", {
      piExtensionIds: ["pi-observational-memory"],
      ...({
        runtimeImageVersion: "0.6.2",
        runtimeImageDigest: `sha256:${"e".repeat(64)}`,
      } as unknown as Parameters<typeof resolveAgentSnapshotForJob>[3]),
    });
    assert.equal(admitted.runtime_image.image_version, OM_MIN_IMAGE_VERSION);
    assert.equal(admitted.runtime_image.image_digest, `sha256:${"d".repeat(64)}`);
    assert.equal(admitted.pi_extensions[0]?.id, "pi-observational-memory");
    assert.equal(queries.some((query) => /\b(?:INSERT|UPDATE|DELETE)\b/i.test(query)), false);
  } finally {
    Reflect.set(config.runtime, "agentMode", previousAgentMode);
  }
});

test("OM Job persistence freezes platform quotas into matching snapshot/profile/launch copies", async () => {
  const { persistPreparedJob } = await import("../../job-creation.js");
  const { parseFrozenPiExtensions } = await import("../../pi-extensions.js");
  const previousAgentMode = config.runtime.agentMode;
  Reflect.set(config.runtime, "agentMode", "real");
  let snapshot;
  try {
    snapshot = await resolveAgentSnapshotForJob(snapshotDb({
      projectConfig: {}, projectCfg: undefined,
      globalCfg: {
        id: "fixture-role-config", project_id: null, agent_cli: "pi", model: "fixture-model", version: 1,
        runtime_image_key: "deepsonar-base", env_vars_json: {}, env_keys: [], modules_json: [],
        skills_json: [], commands_json: [], mcps_json: [], subagents_json: [],
      },
      credential: {
        id: "fixture-credential", name: "fixture", provider: "openai", status: "active",
        cred_project_id: null, agent_cli: "pi", meta_json: {}, public_metadata_json: {},
        settings_config_json: {
          provider: "openai", baseUrl: "http://127.0.0.1/v1", api: "openai-responses",
          models: [{ id: "fixture-model" }],
        },
      },
      runtimeImage: { version: OM_MIN_IMAGE_VERSION },
    }), "project-1", "audit", { piExtensionIds: ["pi-observational-memory"] });
  } finally {
    Reflect.set(config.runtime, "agentMode", previousAgentMode);
  }
  const before = structuredClone(snapshot);
  const frozenConfig = parseFrozenPiExtensions(snapshot.pi_extensions)[0]?.observational_memory;
  assert.ok(frozenConfig);
  assert.equal(frozenConfig.source_provider, snapshot.pi_provider);
  assert.equal(frozenConfig.source_model, snapshot.model);
  let inserts = 0;
  const tx = ((strings: TemplateStringsArray | Record<string, unknown>) => {
    if (!Array.isArray(strings)) return strings;
    const query = strings.join("?");
    if (query.includes("FROM projects")) return Promise.resolve([{ config_json: {} }]);
    if (query.includes("FROM global_settings")) return Promise.resolve([{ rules_json: {} }]);
    if (query.includes("INSERT INTO jobs")) { inserts += 1; return Promise.resolve([{ id: "fixture-job" }]); }
    throw new Error(`unexpected fixture query: ${query}`);
  }) as unknown as Parameters<typeof persistPreparedJob>[0];
  const quotaNames = [
    "DEEPSONAR_PI_OM_MAIN_MAX_REQUESTS", "DEEPSONAR_PI_OM_BACKGROUND_MAX_REQUESTS",
    "DEEPSONAR_PI_OM_BACKGROUND_REQUEST_LIMIT", "DEEPSONAR_PI_OM_BACKGROUND_TOKEN_LIMIT",
  ];
  const saved = quotaNames.map((name) => [name, process.env[name]] as const);
  try {
    for (const name of quotaNames) delete process.env[name];
    process.env.DEEPSONAR_PI_OM_MAIN_MAX_REQUESTS = "7";
    process.env.DEEPSONAR_PI_OM_BACKGROUND_MAX_REQUESTS = "3";
    const prepared = { snapshot, payload: {}, priority: 1 };
    const result = await persistPreparedJob(tx, { projectId: "project-1", type: "audit", maxRequests: 10 }, prepared);
    const frozen = result.snapshotWithKnobs;
    const memory = frozen.pi_extensions[0]?.observational_memory;
    assert.deepEqual(memory?.request_budget, { total_requests: 10, main_requests: 7, background_requests: 3 });
    assert.equal(frozen.runtime_knobs.job_token_max_requests, 10);
    assert.deepEqual(frozen.runtime_profile.native_options.pi?.observational_memory, memory);
    assert.deepEqual(frozen.agent_runtime_launch?.native_options.observational_memory, memory);
    assert.equal(frozen.agent_runtime_launch?.profile_fingerprint, frozen.runtime_profile.profile_fingerprint);
    assert.notEqual(frozen.runtime_profile.profile_fingerprint, before.runtime_profile.profile_fingerprint);
    assert.deepEqual(snapshot, before);
    assert.equal(inserts, 1);
    process.env.DEEPSONAR_PI_OM_BACKGROUND_MAX_REQUESTS = "4";
    await assert.rejects(() => persistPreparedJob(tx,
      { projectId: "project-1", type: "audit", maxRequests: 10 }, prepared), /PI_OM_ALLOCATION_EXCEEDS_TOTAL/);
    assert.equal(inserts, 1);
    const unlimited = await persistPreparedJob(tx, { projectId: "project-1", type: "audit", maxRequests: 0 }, prepared);
    assert.equal(unlimited.snapshotWithKnobs.pi_extensions[0]?.observational_memory?.request_budget, undefined);
    assert.equal(unlimited.snapshotWithKnobs.runtime_knobs.job_token_max_requests, 0);
    assert.deepEqual(snapshot, before);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("#681 模型不在账号名单时 SnapshotUnresolvableError 保留可用的模型列表", async () => {
  const globalCfg = {
    id: "global-hub-cfg",
    project_id: null,
    agent_cli: "pi",
    model: null,
    version: 1,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "anthropic",
    status: "active",
    cred_project_id: null,
    agent_cli: "pi",
    settings_config_json: { provider: "anthropic", models: [{ id: "model-a" }] },
    meta_json: {},
    public_metadata_json: {},
  };
  await assert.rejects(
    () => resolveAgentSnapshotForJob(
      snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg, credential }),
      "project-1",
      "audit",
      // Hub-proposed model outside the account list: must fail before dispatch.
      { modelRef: "model-unchosen" },
    ),
    (error: unknown) => {
      assert.ok(error instanceof SnapshotUnresolvableError);
      // 结构化 repair 必须穿过 snapshot 包装，否则 HTTP 层只剩 500 字符的中文串。
      assert.equal(error.repair?.category, "model_correctable");
      assert.equal(error.repair?.path, "model_ref");
      assert.match(JSON.stringify(error.repair), /model-a/);
      assert.equal(typeof error.repair?.next_action, "string");
      return true;
    },
  );
});

test("停用 CLI 的存量凭据无法解析新快照，返回 SnapshotUnresolvableError", async () => {
  const projectCfg = {
    id: "project-hub-cfg",
    project_id: "project-1",
    agent_cli: "claude-code",
    model: "grok-4.6",
    version: 1,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "openai",
    status: "active",
    cred_project_id: null,
    agent_cli: "claude-code",
    settings_config_json: {
      env: { ANTHROPIC_MODEL: "grok-4.6" },
    },
    meta_json: {},
    public_metadata_json: {},
  };
  await assert.rejects(
    () => resolveAgentSnapshotForJob(
      snapshotDb({
        projectConfig: { image_strategy: "project_managed" },
        projectCfg,
        globalCfg: undefined,
        credential,
      }),
      "project-1",
      "audit",
    ),
    (error: unknown) => {
      assert.ok(error instanceof SnapshotUnresolvableError);
      assert.match(
        error.message,
        /没有兼容当前已启用 Agent CLI 的凭据|不再支持新配置/,
      );
      return true;
    },
  );
});

test("Hub runtime_image_key 提案压过角色缺省，省略时跟随平台/全局 RoleConfig", async () => {
  const globalCfg = {
    id: "global-audit-cfg",
    project_id: null,
    agent_cli: "pi",
    model: "grok-4.6",
    version: 8,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "anthropic",
    status: "active",
    cred_project_id: null,
    agent_cli: "pi",
    settings_config_json: { provider: "anthropic", models: [{ id: "grok-4.6" }] },
    meta_json: {},
    public_metadata_json: {},
  };
  // #674: 无项目策略后缺省跟随全局；Hub 提案必须能压过它。
  const overridden = await resolveAgentSnapshotForJob(
    snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg, credential }),
    "project-1",
    "audit",
    { runtimeImageKey: "deepsonar-kali-minimal" },
  );
  assert.equal(overridden.runtime_image_key, "deepsonar-kali-minimal");
  assert.equal(overridden.runtime_image.image_key, "deepsonar-kali-minimal");

  const fallback = await resolveAgentSnapshotForJob(
    snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg, credential }),
    "project-1",
    "audit",
  );
  // #674: 无项目策略时跟随平台/全局解析（audit 官方缺省为 deepsonar-audit）。
  assert.equal(fallback.runtime_image.image_key, "deepsonar-audit");

  const nullOverride = await resolveAgentSnapshotForJob(
    snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg, credential }),
    "project-1",
    "audit",
    { runtimeImageKey: null },
  );
  assert.equal(nullOverride.runtime_image.image_key, "deepsonar-audit");
});

test("dsh cannot freeze a Hub chrome-fuzz override", async () => {
  const globalCfg = {
    id: "global-audit-cfg",
    project_id: null,
    agent_cli: "dsh",
    model: null,
    version: 8,
    env_vars_json: {},
    env_keys: [],
    modules_json: [],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  await assert.rejects(
    () => resolveAgentSnapshotForJob(
      snapshotDb({ projectConfig: {}, projectCfg: undefined, globalCfg }),
      "project-1",
      "audit",
      { runtimeImageKey: "deepsonar-chrome-fuzz" },
    ),
    (error: unknown) => error instanceof SnapshotUnresolvableError
      && (/AGENT_CLI_IMAGE_INCOMPATIBLE|DSH |不兼容|chrome-fuzz/.test(error.message)),
  );
});

const TRUSTED_SOURCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UNTRUSTED_SOURCE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

test("empty modules_json leaves business skills empty; explicit list unchanged", async () => {
  const catalog = [
    {
      id: "whitebox/authz",
      plugin: "whitebox",
      kind: "skill",
      name: "authz",
      description: "authz skill",
      files: { "SKILL.md": "# authz" },
    },
  ];
  const projectCfg = {
    id: "project-audit-cfg",
    project_id: "project-1",
    agent_cli: "pi",
    model: "grok-4.6",
    version: 1,
    env_vars_json: {},
    env_keys: [],
    modules_json: [] as string[],
    skills_json: [],
    commands_json: [],
    mcps_json: [],
    subagents_json: [],
  };
  const credential = {
    id: "cred-local",
    name: "local",
    provider: "anthropic",
    status: "active",
    cred_project_id: null,
    agent_cli: "pi",
    settings_config_json: { provider: "anthropic", models: [{ id: "grok-4.6" }] },
    meta_json: {},
    public_metadata_json: {},
  };
  let projectConfig: Record<string, unknown> = {};
  const projectSkillSources = new Map<string, boolean>();

  const query = async (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
    // postgres.js helper form: sql({ col: value }) used inside INSERT fragments
    if (!Array.isArray(strings)) return strings;
    const sql = strings.join("?");
    if (sql.includes("FROM agent_roles")) {
      return [{ id: "role-audit", name: "audit", description: "audit", kind: "role", ui_color: "#f59e0b" }];
    }
    if (sql.includes("UPDATE projects SET config_json")) {
      // SAFETY: this fake handles only the known JSON config update statements.
      const patch = values[0] as Record<string, unknown>;
      projectConfig = sql.includes("config_json = config_json ||") ? { ...projectConfig, ...patch } : { ...patch };
      return [];
    }
    if (sql.includes("FROM projects")) {
      return [{ config_json: projectConfig }];
    }
    if (sql.includes("FROM role_configs") && sql.includes("project_id IS NULL")) return [];
    if (sql.includes("FROM role_configs")) return [projectCfg];
    if (sql.includes("FROM credentials") && (sql.includes("kind") || sql.includes("llm_provider"))) {
      return [{ ...credential, project_id: null, health_status: "ok" }];
    }
    if (sql.includes("FROM role_config_files")) return [];
    if (sql.includes("FROM project_skill_sources") && sql.includes("LIMIT 1")) {
      return projectSkillSources.size > 0 ? [{ ok: 1 }] : [];
    }
    // #691: availability = trusted baseline minus explicit disables
    if (sql.includes("FROM project_skill_sources") && sql.includes("enabled = false")) {
      return [...projectSkillSources.entries()]
        .filter(([, enabled]) => enabled === false)
        .map(([skill_source_id]) => ({ skill_source_id }));
    }
    if (sql.includes("INSERT INTO project_skill_sources")) {
      const row = values[0] as { skill_source_id?: string; enabled?: boolean } | undefined;
      if (row?.skill_source_id) projectSkillSources.set(String(row.skill_source_id), row.enabled !== false);
      return [];
    }
    if (sql.includes("FROM skill_sources") && sql.includes("WHERE enabled = true") && sql.includes("trust_status")) {
      return [{ id: TRUSTED_SOURCE }];
    }
    if (sql.includes("FROM skill_sources") && sql.includes("WHERE id")) {
      const id = String(values[0] ?? "");
      if (id === TRUSTED_SOURCE) {
        return [{
          catalog_json: catalog,
          trust_status: "trusted",
          enabled: true,
          last_commit_sha: "abc",
          last_content_hash: "hash-1",
        }];
      }
      if (id === UNTRUSTED_SOURCE) {
        return [{
          catalog_json: catalog,
          trust_status: "quarantined",
          enabled: true,
          last_commit_sha: "abc",
          last_content_hash: "hash-2",
        }];
      }
      return [];
    }
    return [];
  };
  const db = Object.assign(query, { json: (value: unknown) => value });

  const defaulted = await resolveAgentSnapshotForJob(db as never, "project-1", "audit");
  assert.deepEqual(defaulted.modules, []);
  assert.equal(defaulted.skills.some((s) => (s as { name?: string }).name === "authz"), false);

  // #691: trusted sources need no project opt-in row
  projectConfig = { skill_source_allowlist_configured: false };
  projectSkillSources.clear();
  projectCfg.modules_json = [`${TRUSTED_SOURCE}:whitebox/authz`];
  const explicit = await resolveAgentSnapshotForJob(db as never, "project-1", "audit");
  assert.deepEqual(explicit.modules, [`${TRUSTED_SOURCE}:whitebox/authz`]);
  assert.equal(explicit.skills.some((s) => (s as { name?: string }).name === "authz"), true);

  // Explicit project disable of a trusted source fail-closes RoleConfig selectors
  projectSkillSources.set(TRUSTED_SOURCE, false);
  await assert.rejects(
    () => resolveAgentSnapshotForJob(db as never, "project-1", "audit"),
    (error: unknown) => error instanceof SnapshotUnresolvableError
      && /不在本项目可用 Skill 源集合内/.test(String((error as Error).message)),
  );

  // Non-trusted sources are outside the trust baseline even if a project row enables them
  projectSkillSources.clear();
  projectSkillSources.set(UNTRUSTED_SOURCE, true);
  projectCfg.modules_json = [`${UNTRUSTED_SOURCE}:whitebox/authz`];
  await assert.rejects(
    () => resolveAgentSnapshotForJob(db as never, "project-1", "audit"),
    (error: unknown) => error instanceof SnapshotUnresolvableError
      && /不在本项目可用 Skill 源集合内/.test(String((error as Error).message)),
  );
});

test("#757 Hub model selectors use the same normalization for credential and capability admission", async () => {
  const globalCfg = { id: "global-audit-cfg", version: 1, agent_cli: null, model: null, modules_json: [] };
  for (const [cli, modelRef, settings] of [
    ["dsh", "model-a", {
      config: `llm-pi-ai:
  providers:
    anthropic:
      api: anthropic-messages
      baseURL: http://127.0.0.1
      models:
        - id: model-a
agent-default-model:
  provider: anthropic
  model: model-a
`,
    }],
    ["pi", "deepsonar/model-a", { provider: "anthropic", models: [{ id: "model-a" }] }],
  ] as const) {
    const credential = {
      id: "cred-model", name: "model", provider: "anthropic", status: "active",
      project_id: null, agent_cli: cli, settings_config_json: settings,
      meta_json: {}, public_metadata_json: {},
    };
    const result = await resolveAgentSnapshotForJob(
      snapshotDb({ projectCfg: undefined, globalCfg, credential }),
      "project-1", "audit", { modelRef },
    );
    assert.equal(result.agent_cli, cli);
    assert.equal(result.credential_id, "cred-model");
  }
});

test("project Pi default model with a slash passes the full snapshot admission", async () => {
  const modelId = "vendor/model-a";
  const credentialId = "edc9a7b5-51bf-40e8-aef2-e96e91aa4750";
  const credential = {
    id: credentialId, name: "local", provider: "openai", status: "active",
    project_id: null, agent_cli: "pi", meta_json: {}, public_metadata_json: {},
    settings_config_json: {
      providers: { custom: { api: "openai-completions", models: [{ id: modelId }] } },
    },
  };
  const result = await resolveAgentSnapshotForJob(
    snapshotDb({
      projectConfig: {
        enabled_agent_clis: ["pi"], default_agent_cli: "pi",
        default_credential_id: credentialId, default_model_ref: modelId,
      },
      projectCfg: undefined,
      globalCfg: { id: "global-audit", version: 1, agent_cli: "pi", model: "fable", modules_json: [] },
      credential,
    }),
    "project-1", "audit",
  );
  assert.equal(result.model, modelId);
  assert.equal(result.upstream_model, modelId);
  assert.equal(result.pi_provider, "custom");
  assert.equal(result.credential_id, credentialId);
});

test("#966 CLI enablement never chooses a model; explicit project defaults and proposals work for Hub and Worker", async () => {
  const credentialId = "edc9a7b5-51bf-40e8-aef2-e96e91aa4750";
  const model = "vendor/model-a", proposedModel = "vendor/model-b";
  const credential = {
    id: credentialId, name: "project Pi", provider: "openai", status: "active", project_id: null,
    agent_cli: "pi", meta_json: {}, public_metadata_json: {},
    settings_config_json: { providers: { custom: { api: "openai-completions", models: [{ id: model }, { id: proposedModel }] } } },
  };
  for (const jobType of ["hub_reason", "audit"]) {
    const fixture = {
      projectConfig: { enabled_agent_clis: ["pi"] }, projectCfg: undefined,
      role: { id: `role-${jobType}`, name: jobType, description: jobType, kind: jobType === "hub_reason" ? "hub" : "role", ui_color: "#f59e0b" },
      globalCfg: { id: `global-${jobType}`, version: 1, agent_cli: "pi", model: "role-default", modules_json: [] }, credential,
    };
    await assert.rejects(resolveAgentSnapshotForJob(snapshotDb(fixture), "project-1", jobType), (error: unknown) => {
      assert.ok(error instanceof SnapshotUnresolvableError);
      assert.equal(error.repair?.code, "provider_credential_no_match");
      assert.equal(error.repair?.path, "model_ref");
      assert.deepEqual(error.repair?.expected, { kind: "project_authorized_model", model_ref: "role-default", sample: [model, proposedModel] });
      return true;
    });
    const configured = { ...fixture, projectConfig: { ...fixture.projectConfig, default_credential_id: credentialId, default_model_ref: model } };
    const snapshot = await resolveAgentSnapshotForJob(snapshotDb(configured), "project-1", jobType);
    assert.equal(snapshot.model, model);
    assert.equal(snapshot.agent_cli, "pi");
    assert.equal(snapshot.credential_id, credentialId);
    const proposed = await resolveAgentSnapshotForJob(snapshotDb(configured), "project-1", jobType, { modelRef: proposedModel });
    assert.equal(proposed.model, proposedModel, "an explicit governed proposal precedes the project default");
  }
});

test("Job freezes raw credential binding independently of the selected role model", async () => {
  const { freezeGatewayProviderBinding } = await import("../../gateway-provider-binding.js");
  const credential = {
    id: "cred-bound", name: "synthetic", provider: "anthropic", status: "active", project_id: null,
    agent_cli: "pi", public_metadata_json: {}, meta_json: {},
    settings_config_json: { provider: "anthropic", models: [{ id: "model-a" }, { id: "model-b" }] },
  };
  const bindings = [];
  for (const model of ["model-a", "model-b"]) {
    const snapshot = await resolveAgentSnapshotForJob(snapshotDb({ projectCfg: undefined,
      globalCfg: { id: "global-bound", version: 1, agent_cli: "pi", model, modules_json: [] }, credential }),
    "project-1", "audit", { modelRef: model });
    assert.deepEqual(snapshot.gateway_provider_binding, freezeGatewayProviderBinding(credential));
    bindings.push(snapshot.gateway_provider_binding);
  }
  assert.deepEqual(bindings[0], bindings[1]);
});

test("#1888 snapshot composes builtin baseline with global and project instruction layers", async () => {
  const { BUILTIN_ROLE_INSTRUCTION_SHA256, BUILTIN_ROLE_INSTRUCTIONS } = await import("../role-config/builtin-instructions.js");
  const baseGlobal = { id: "g-1", version: 2, agent_cli: "pi", model: null, modules_json: [] };
  const cred = {
    id: "cred-1888", name: "syn", provider: "anthropic", status: "active", project_id: null,
    agent_cli: "pi", public_metadata_json: {}, meta_json: {},
    settings_config_json: { provider: "anthropic", models: [{ id: "m-1" }] },
  };

  // 默认未自定义：自动使用代码内置基线并记录 builtin_instructions_sha256
  const defaultSnap = await resolveAgentSnapshotForJob(
    snapshotDb({
      globalCfg: { ...baseGlobal, instructions_mode: "append", instructions_markdown: null },
      projectCfg: undefined,
      credential: cred,
    }),
    "project-1",
    "audit",
  );
  assert.ok((defaultSnap.instructions_markdown ?? "").includes(BUILTIN_ROLE_INSTRUCTIONS.audit));
  assert.equal(defaultSnap.builtin_instructions_sha256, BUILTIN_ROLE_INSTRUCTION_SHA256.audit);

  // 全局 append + 项目 append：顺序叠加
  const appendAppend = await resolveAgentSnapshotForJob(
    snapshotDb({
      globalCfg: { ...baseGlobal, instructions_mode: "append", instructions_markdown: "GLOBAL_EXTRA" },
      projectCfg: { id: "p-1", version: 3, instructions_mode: "append", instructions_markdown: "PROJECT_EXTRA", modules_json: [] },
      credential: cred,
    }),
    "project-1",
    "audit",
  );
  const textAA = appendAppend.instructions_markdown ?? "";
  assert.ok(textAA.indexOf("### 长期职责") >= 0);
  assert.ok(textAA.indexOf("GLOBAL_EXTRA") > textAA.indexOf("### 长期职责"));
  assert.ok(textAA.indexOf("PROJECT_EXTRA") > textAA.indexOf("GLOBAL_EXTRA"));

  // 项目 replace：仅保留项目层
  const projectReplace = await resolveAgentSnapshotForJob(
    snapshotDb({
      globalCfg: { ...baseGlobal, instructions_mode: "append", instructions_markdown: "GLOBAL_EXTRA" },
      projectCfg: { id: "p-1", version: 4, instructions_mode: "replace", instructions_markdown: "ONLY_PROJECT", modules_json: [] },
      credential: cred,
    }),
    "project-1",
    "audit",
  );
  const textPR = projectReplace.instructions_markdown ?? "";
  assert.ok(textPR.includes("ONLY_PROJECT"));
  assert.equal(textPR.includes("GLOBAL_EXTRA"), false);
  assert.equal(textPR.includes("### 长期职责"), false);

  // 非内置角色：无 builtin_instructions_sha256，仅使用自定义正文
  const nonBuiltin = await resolveAgentSnapshotForJob(
    snapshotDb({
      role: { id: "role-custom", name: "custom_role", description: "custom", kind: "role", builtin: false, ui_color: "#f59e0b" },
      globalCfg: { ...baseGlobal, instructions_mode: "replace", instructions_markdown: "CUSTOM_ONLY" },
      projectCfg: undefined,
      credential: cred,
    }),
    "project-1",
    "custom_role",
  );
  assert.ok((nonBuiltin.instructions_markdown ?? "").includes("CUSTOM_ONLY"));
  assert.equal(nonBuiltin.builtin_instructions_sha256, undefined);
});

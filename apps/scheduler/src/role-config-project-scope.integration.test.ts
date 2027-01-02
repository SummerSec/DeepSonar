import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

type ScopeHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type InjectResponse = { statusCode: number; payload: string };

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("RoleConfig project scope integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("project-scoped RoleConfig reads hide malformed bindings and writes stay scoped", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_role_scope_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";

      const [fastifyModule, websocketModule, dbModule, routesModule, authModule, credentialsModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./auth.js"),
        import("./credentials.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { generateToken } = authModule;
      const { encryptSecret } = credentialsModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const ownProjectId = randomUUID();
      const otherProjectId = randomUUID();
      const roleId = randomUUID();
      const roleName = `scope-role-${roleId}`;
      await sql`
        INSERT INTO projects (id, name)
        VALUES (${ownProjectId}, 'scope own'),
               (${otherProjectId}, 'scope other')`;
      await sql`
        INSERT INTO agent_roles (id, name, title, description, kind, ui_color)
        VALUES (${roleId}, ${roleName}, 'scope role', 'before', 'role', '#c084fc')`;
      await sql`
        UPDATE projects
        SET config_json = ${sql.json({ roles: { enabled: [roleName] } } as never)}
        WHERE id = ${ownProjectId}`;

      const globalRoleConfigId = randomUUID();
      const ownRoleConfigId = randomUUID();
      const otherRoleConfigId = randomUUID();
      await sql`
        INSERT INTO role_configs (id, role_id, project_id, agent_cli, model)
        VALUES (${globalRoleConfigId}, ${roleId}, NULL, 'claude-code', 'claude-sonnet-4-5'),
               (${ownRoleConfigId}, ${roleId}, ${ownProjectId}, 'claude-code', 'claude-sonnet-4-5'),
               (${otherRoleConfigId}, ${roleId}, ${otherProjectId}, 'claude-code', 'claude-sonnet-4-5')`;
      // 策略迁移后列中可能残留旧项目镜像/模型；清扫必须物理清空，而不是只在投影层隐藏。
      // runtime_image_key 受 runtime_images(image_key) 外键约束，使用种子官方镜像键模拟历史残留。
      await sql`
        UPDATE role_configs
        SET runtime_image_key = 'deepsonar-chrome-audit', model = 'legacy-project-model'
        WHERE id = ${ownRoleConfigId}`;
      const { scrubIgnoredProjectRoleConfigIdentity } = await import("./domains/role-runtime-snapshot/application.js");
      const scrubbed = await scrubIgnoredProjectRoleConfigIdentity(sql, ownProjectId);
      assert.equal(scrubbed.runtime_image_keys, 1);
      assert.equal(scrubbed.inherit_global_models, 1);
      const [afterScrub] = await sql`
        SELECT runtime_image_key, model FROM role_configs WHERE id = ${ownRoleConfigId}`;
      assert.equal(afterScrub.runtime_image_key, null);
      assert.equal(afterScrub.model, null);

      const createCredential = async (name: string, projectId: string | null) => {
        const id = randomUUID();
        const encrypted = encryptSecret(`${name}-secret`);
        await sql`
          INSERT INTO credentials (
            id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4,
            status, last_tested_at, health_status, model_catalog_json, model_catalog_fetched_at
          )
          VALUES (
            ${id}, ${name}, 'llm_provider', 'anthropic', ${projectId}, ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.auth_tag},
            ${id.slice(0, 16)}, 'cret', 'active', now(), 'ok', ${sql.json(["claude-sonnet-4-5"] as never)}, now()
          )`;
        return id;
      };
      await createCredential("scope-global", null);
      const ownCredentialId = await createCredential("scope-own", ownProjectId);
      const otherCredentialId = await createCredential("scope-other", otherProjectId);

      // Deliberately malformed legacy bindings.  The project token must not
      // learn any metadata from the other project's credential row.
      await sql`SELECT 1`; // #690


      const scopedToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('role-scope-project-token', ${ownProjectId}, ${scopedToken.prefix}, ${scopedToken.hash}, ${["agents:read", "agents:write"]})`;
      const scopedHeaders = { authorization: `Bearer ${scopedToken.plaintext}` };
      const adminToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, token_prefix, token_hash, scopes)
        VALUES ('role-scope-unscoped-token', ${adminToken.prefix}, ${adminToken.hash}, ${["agents:read", "agents:write"]})`;
      const adminHeaders = { authorization: `Bearer ${adminToken.plaintext}` };
      const inject = async (
        method: ScopeHttpMethod,
        url: string,
        payload?: unknown,
        headers = scopedHeaders,
      ): Promise<InjectResponse> => {
        const options: Record<string, unknown> = { method, url, headers };
        if (payload !== undefined) options.payload = payload;
        return app.inject(options as never) as unknown as Promise<InjectResponse>;
      };

      const rolesResponse = await inject("GET", "/agent-roles");
      assert.equal(rolesResponse.statusCode, 200, rolesResponse.payload);
      assert.equal(JSON.parse(rolesResponse.payload).some((row: { id: string }) => row.id === roleId), true);

      const globalResponse = await inject("GET", "/role-configs/global");
      assert.equal(globalResponse.statusCode, 200, globalResponse.payload);
      const globalView = JSON.parse(globalResponse.payload).find((row: { id: string }) => row.id === globalRoleConfigId);
      assert.ok(globalView);
      assert.equal(globalView.credentials, undefined, "#690: RoleConfig view has no credentials field");
      assert.equal(JSON.stringify(globalView).includes(otherCredentialId), false);
      assert.equal(JSON.stringify(globalView).includes("scope-other"), false);

      const projectResponse = await inject("GET", `/projects/${ownProjectId}/role-configs`);
      assert.equal(projectResponse.statusCode, 200, projectResponse.payload);
      const projectView = JSON.parse(projectResponse.payload).find((row: { role_id: string }) => row.role_id === roleId);
      assert.ok(projectView?.project_config);
      assert.equal(projectView.project_config.credentials, undefined, "#690: RoleConfig view has no credentials field");
      assert.equal(projectView.project_config.runtime_image_key, null);
      assert.equal(JSON.stringify(projectView).includes(otherCredentialId), false);
      assert.equal(JSON.stringify(projectView).includes("scope-other"), false);
      const crossProjectRead = await inject("GET", `/projects/${otherProjectId}/role-configs`);
      assert.equal(crossProjectRead.statusCode, 403, crossProjectRead.payload);

      const bindableResponse = await inject("GET", "/role-configs/bindable");
      assert.equal(bindableResponse.statusCode, 200, bindableResponse.payload);
      const bindable = JSON.parse(bindableResponse.payload) as Array<Record<string, unknown>>;
      const bindableGlobal = bindable.find((row) => row.id === globalRoleConfigId);
      const bindableOwn = bindable.find((row) => row.id === ownRoleConfigId);
      assert.ok(bindableGlobal && bindableOwn);
      for (const row of [bindableGlobal, bindableOwn]) {
        assert.equal(row.credential_id, null);
        assert.equal(row.credential_name, null);
        assert.equal(row.credential_provider, null);
        assert.equal(row.credential_status, null);
        assert.equal(JSON.stringify(row).includes(otherCredentialId), false);
        assert.equal(JSON.stringify(row).includes("scope-other"), false);
      }
      assert.equal(bindableOwn.runtime_image_key, null);
      assert.equal(bindable.some((row) => row.id === otherRoleConfigId), false);

      const [globalBefore] = await sql`SELECT version FROM role_configs WHERE id = ${globalRoleConfigId}`;
      for (const [method, url, payload] of [
        ["PUT", `/role-configs/global/${roleId}`, {}],
        ["POST", "/agent-roles", { name: `forbidden-${roleId}` }],
        ["PATCH", `/agent-roles/${roleId}`, { description: "forbidden" }],
        ["DELETE", `/agent-roles/${roleId}`, undefined],
      ] as const) {
        const response = await inject(method, url, payload);
        assert.equal(response.statusCode, 403, `${method} ${url}: ${response.payload}`);
        assert.equal(JSON.parse(response.payload).error_code, "PROJECT_SCOPE_FORBIDDEN");
      }
      const [globalAfter] = await sql`SELECT version FROM role_configs WHERE id = ${globalRoleConfigId}`;
      assert.equal(globalAfter.version, globalBefore.version);
      const [roleAfterDeniedMutation] = await sql`SELECT description FROM agent_roles WHERE id = ${roleId}`;
      assert.equal(roleAfterDeniedMutation.description, "before");

      // #757：项目 RoleConfig 不再接受 agent_cli / model，必须被 schema 严格拒绝。
      const rejectedCliPut = await inject("PUT", `/projects/${ownProjectId}/role-configs/${roleId}`, {
        agent_cli: "pi",
      });
      assert.equal(rejectedCliPut.statusCode, 400, rejectedCliPut.payload);

      const rejectedImagePut = await inject("PUT", `/projects/${ownProjectId}/role-configs/${roleId}`, {
        runtime_image_key: "deepsonar-chrome-audit",
      });
      assert.equal(rejectedImagePut.statusCode, 400, rejectedImagePut.payload);
      assert.match(JSON.parse(rejectedImagePut.payload).error, /不接受 runtime_image_key/);
      const [legacyAfterRejectedPut] = await sql`
        SELECT runtime_image_key, model FROM role_configs WHERE id = ${ownRoleConfigId}`;
      assert.equal(legacyAfterRejectedPut.runtime_image_key, null);
      assert.equal(legacyAfterRejectedPut.model, null);
      const rejectedImagePatch = await inject("PATCH", `/role-configs/${ownRoleConfigId}/runtime-image`, {
        runtime_image_key: "deepsonar-chrome-audit",
      });
      assert.equal(rejectedImagePatch.statusCode, 400, rejectedImagePatch.payload);
      assert.match(JSON.parse(rejectedImagePatch.payload).error, /不接受 runtime_image_key/);

      const ownPut = await inject("PUT", `/projects/${ownProjectId}/role-configs/${roleId}`, {
        instructions_markdown: "project scoped instructions",
      });
      assert.equal(ownPut.statusCode, 200, ownPut.payload);
      const ownPutView = JSON.parse(ownPut.payload);
      assert.equal(ownPutView.project_id, ownProjectId);
      assert.equal(ownPutView.runtime_image_key, null);
      assert.deepEqual(ownPutView.dropped_fields, []);
      assert.equal(ownPutView.upsert_warnings, undefined);
      const [legacyAfterClear] = await sql`
        SELECT runtime_image_key FROM role_configs WHERE id = ${ownRoleConfigId}`;
      assert.equal(legacyAfterClear.runtime_image_key, null);
      const projectUpdate = await inject("PUT", `/projects/${ownProjectId}/role-configs/${roleId}`, {
        expected_version: ownPutView.version,
        instructions_markdown: "项目更新",
        allow_model_catalog_passthrough: true,
      });
      assert.equal(projectUpdate.statusCode, 200, projectUpdate.payload);
      const projectUpdateBody = JSON.parse(projectUpdate.payload);
      assert.deepEqual(projectUpdateBody.dropped_fields, [{
        field: "allow_model_catalog_passthrough",
        reason: "role_config_passthrough_retired_use_project_allowlist_or_env",
      }]);
      assert.equal(projectUpdateBody.upsert_warnings?.length, 1);
      assert.equal(projectUpdateBody.upsert_warnings[0].field, "allow_model_catalog_passthrough");
      assert.equal(projectUpdateBody.upsert_warnings[0].code, "ROLE_CONFIG_PASSTHROUGH_RETIRED");
      assert.doesNotMatch(JSON.stringify(projectUpdateBody.upsert_warnings), /inherit_global|ROLE_CONFIG_MODEL_DROPPED_INHERIT_GLOBAL|project_managed/);
      const ownDelete = await inject("DELETE", `/projects/${ownProjectId}/role-configs/${roleId}`);
      assert.equal(ownDelete.statusCode, 200, ownDelete.payload);
      const staleProjectPut = await inject("PUT", `/projects/${ownProjectId}/role-configs/${roleId}`, {
        expected_version: JSON.parse(projectUpdate.payload).version,
      });
      assert.equal(staleProjectPut.statusCode, 409, staleProjectPut.payload);
      assert.equal(JSON.parse(staleProjectPut.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const [ownAfterDelete] = await sql`SELECT id FROM role_configs WHERE id = ${ownRoleConfigId}`;
      assert.equal(ownAfterDelete, undefined);

      // 同一个角色的两次新建都是 v1，旧编辑器不能凭碰巧相同的版本覆盖新记录。
      const projectPath = `/projects/${ownProjectId}/role-configs/${roleId}`;
      const first = await inject("PUT", projectPath, { instructions_markdown: "覆盖甲" });
      assert.equal(first.statusCode, 200, first.payload);
      const a = JSON.parse(first.payload);
      assert.equal(a.version, 1);
      assert.equal((await inject("DELETE", projectPath)).statusCode, 200);
      // 两人都读到无覆盖。先创建的乙保留 v1，甲未刷新就保存也不能把乙改成 v2。
      const createOverride = (text: string) => inject("PUT", projectPath, {
        expected_config_id: null, instructions_markdown: text,
      });
      const second = await createOverride("覆盖乙");
      assert.equal(second.statusCode, 200, second.payload);
      const staleCreate = await createOverride("甲的首次草稿");
      assert.equal(staleCreate.statusCode, 409, staleCreate.payload);
      assert.equal(JSON.parse(staleCreate.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const b = JSON.parse(second.payload);
      assert.notEqual(a.id, b.id);
      assert.equal(b.version, a.version);
      for (const guard of [{ expected_config_id: a.id, expected_version: a.version }, { expected_config_id: a.id }]) {
        const response = await inject("PUT", projectPath, { ...guard, instructions_markdown: "过期草稿" });
        assert.equal(response.statusCode, 409, response.payload);
        assert.equal(JSON.parse(response.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      }
      const [intact] = await sql`SELECT version, instructions_markdown FROM role_configs WHERE id = ${b.id}`;
      assert.equal(intact.version, 1);
      assert.equal(intact.instructions_markdown, "覆盖乙");
      assert.equal((await inject("PUT", projectPath, { expected_config_id: "非法标识" })).statusCode, 400);
      assert.equal((await inject("PUT", projectPath, { expected_config_id: b.id })).statusCode, 200);

      // 等所有请求实际排队再提交屏障事务，分别覆盖调度咨询锁与未提交记录的唯一索引等待。
      const { DISPATCH_CLAIM_ADVISORY_KEY } = await import("./core.js");
      const raceCreates = async (barrier: "咨询锁" | "唯一索引") => {
        const { requests } = await sql.begin(async (tx) => {
          if (barrier === "咨询锁") {
            await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
          } else {
            await tx`INSERT INTO role_configs (role_id, project_id, instructions_markdown)
              VALUES (${roleId}, ${ownProjectId}, '并发写入')`;
          }
          const requests = barrier === "咨询锁"
            ? [createOverride("并行甲"), createOverride("并行乙")]
            : [createOverride("不可覆盖")];
          const deadline = Date.now() + 5000;
          for (;;) {
            const [blocked] = await tx`SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks
              WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
            if (blocked.waiting === requests.length) return { requests };
            assert.ok(Date.now() < deadline, `首次创建未进入${barrier}等待`);
          }
        });
        return Promise.all(requests);
      };
      assert.equal((await inject("DELETE", projectPath)).statusCode, 200);
      const parallel = await raceCreates("咨询锁");
      assert.deepEqual(parallel.map((r) => r.statusCode).sort(), [200, 409]);
      const winner = JSON.parse(parallel.find((r) => r.statusCode === 200)!.payload);
      assert.equal(JSON.parse(parallel.find((r) => r.statusCode === 409)!.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const rows = await sql`SELECT id, version, instructions_markdown FROM role_configs
        WHERE project_id = ${ownProjectId} AND role_id = ${roleId}`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, winner.id);
      assert.equal(rows[0].version, 1);
      assert.equal(rows[0].instructions_markdown, winner.instructions_markdown);

      assert.equal((await inject("DELETE", projectPath)).statusCode, 200);
      const [raced] = await raceCreates("唯一索引");
      assert.equal(raced.statusCode, 409, raced.payload);
      assert.equal(JSON.parse(raced.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const [unchanged] = await sql`SELECT version, instructions_markdown FROM role_configs
        WHERE project_id = ${ownProjectId} AND role_id = ${roleId}`;
      assert.equal(unchanged.version, 1);
      assert.equal(unchanged.instructions_markdown, "并发写入");
      const ownCredentialStillThere = await sql`SELECT id FROM credentials WHERE id IN (${ownCredentialId}, ${otherCredentialId})`;
      assert.equal(ownCredentialStillThere.length, 2);

      // Unscoped token can mutate global RoleConfig; #690 rejects credentials field.
      const unscopedGlobalResponse = await inject("GET", "/role-configs/global", undefined, adminHeaders);
      assert.equal(unscopedGlobalResponse.statusCode, 200, unscopedGlobalResponse.payload);
      const unscopedGlobalView = JSON.parse(unscopedGlobalResponse.payload).find((row: { id: string }) => row.id === globalRoleConfigId);
      assert.equal(unscopedGlobalView.credentials, undefined);
      const rejectedCredentials = await inject("PUT", `/role-configs/global/${roleId}`, { credentials: [] }, adminHeaders);
      assert.equal(rejectedCredentials.statusCode, 400, rejectedCredentials.payload);
      const unscopedPut = await inject("PUT", `/role-configs/global/${roleId}`, { agent_cli: "pi" }, adminHeaders);
      assert.equal(unscopedPut.statusCode, 200, unscopedPut.payload);
      const unscopedPutBody = JSON.parse(unscopedPut.payload);
      assert.deepEqual(unscopedPutBody.dropped_fields, []);
      assert.equal(unscopedPutBody.upsert_warnings, undefined);
      const globalPassthroughPut = await inject("PUT", `/role-configs/global/${roleId}`, {
        agent_cli: "pi",
        allow_model_catalog_passthrough: true,
      }, adminHeaders);
      assert.equal(globalPassthroughPut.statusCode, 200, globalPassthroughPut.payload);
      const globalPassthroughBody = JSON.parse(globalPassthroughPut.payload);
      assert.deepEqual(globalPassthroughBody.dropped_fields, [{
        field: "allow_model_catalog_passthrough",
        reason: "role_config_passthrough_retired_use_project_allowlist_or_env",
      }]);
      assert.equal(globalPassthroughBody.upsert_warnings?.length, 1);
      assert.equal(globalPassthroughBody.upsert_warnings[0].field, "allow_model_catalog_passthrough");
      assert.equal(globalPassthroughBody.upsert_warnings[0].code, "ROLE_CONFIG_PASSTHROUGH_RETIRED");
      assert.doesNotMatch(JSON.stringify(globalPassthroughBody.upsert_warnings), /inherit_global|ROLE_CONFIG_MODEL_DROPPED_INHERIT_GLOBAL|project_managed/);
      // #1888: 使用内置角色 audit 校验基线分层、replace 非空校验、三态与并发确认/重置。
      const [builtinAuditCfg] = await sql`
        SELECT rc.id AS config_id, rc.role_id
        FROM role_configs rc
        JOIN agent_roles r ON r.id = rc.role_id
        WHERE r.name = 'audit' AND r.builtin = true AND rc.project_id IS NULL`;
      assert.ok(builtinAuditCfg, "seeded global audit role_config must exist");
      const builtinRoleId = String(builtinAuditCfg.role_id);
      const builtinGlobalConfigId = String(builtinAuditCfg.config_id);

      const blankReplace = await inject("PUT", `/role-configs/global/${builtinRoleId}`, {
        instructions_mode: "replace",
        instructions_markdown: "   ",
      }, adminHeaders);
      assert.equal(blankReplace.statusCode, 400, blankReplace.payload);
      assert.equal(JSON.parse(blankReplace.payload).error_code, "INSTRUCTIONS_REQUIRED_FOR_REPLACE");

      const appendCustom = await inject("PUT", `/role-configs/global/${builtinRoleId}`, {
        agent_cli: "pi",
        instructions_mode: "append",
        instructions_markdown: "自定义追加段落",
      }, adminHeaders);
      assert.equal(appendCustom.statusCode, 200, appendCustom.payload);
      const appendView = JSON.parse(appendCustom.payload);
      assert.equal(appendView.instructions_mode, "append");
      assert.equal(appendView.instructions_markdown, "自定义追加段落");
      assert.ok(typeof appendView.builtin_instructions_markdown === "string" && appendView.builtin_instructions_markdown.length > 0);
      assert.equal(appendView.builtin_baseline_status, "current");
      assert.equal(appendView.has_builtin_update, false);
      assert.ok(String(appendView.effective_instructions_markdown).includes("自定义追加段落"));
      assert.ok(String(appendView.effective_instructions_markdown).includes(String(appendView.builtin_instructions_markdown)));

      // 历史确认记录缺失（NULL）不得被误报为「已更新」，应为 unacknowledged
      await sql`UPDATE role_configs SET acknowledged_builtin_sha256 = NULL, acknowledged_builtin_markdown = NULL WHERE id = ${builtinGlobalConfigId}`;
      const listNullAck = await inject("GET", "/role-configs/global", undefined, adminHeaders);
      assert.equal(listNullAck.statusCode, 200, listNullAck.payload);
      const nullAckView = JSON.parse(listNullAck.payload).find((row: { id: string }) => row.id === builtinGlobalConfigId);
      assert.equal(nullAckView.builtin_baseline_status, "unacknowledged");
      assert.equal(nullAckView.has_builtin_update, false);

      // 模拟旧已确认哈希后编辑自定义内容不得静默吞掉更新提醒，只有 acknowledge-builtin 才清零
      await sql`UPDATE role_configs SET acknowledged_builtin_sha256 = 'outdated-sha', acknowledged_builtin_markdown = 'old baseline' WHERE id = ${builtinGlobalConfigId}`;
      const editWithStaleAck = await inject("PUT", `/role-configs/global/${builtinRoleId}`, {
        agent_cli: "pi",
        instructions_mode: "append",
        instructions_markdown: "再次编辑附加段落",
      }, adminHeaders);
      assert.equal(editWithStaleAck.statusCode, 200, editWithStaleAck.payload);
      const staleView = JSON.parse(editWithStaleAck.payload);
      assert.equal(staleView.builtin_baseline_status, "updated");
      assert.equal(staleView.has_builtin_update, true);
      assert.equal(staleView.acknowledged_builtin_sha256, "outdated-sha");

      // acknowledge-builtin 绑定 expected_builtin_sha256 / expected_version；不匹配时 409 拒绝
      const ackMissingBody = await inject("POST", `/role-configs/${builtinGlobalConfigId}/acknowledge-builtin`, {}, adminHeaders);
      assert.equal(ackMissingBody.statusCode, 400, ackMissingBody.payload);
      assert.deepEqual(JSON.parse(ackMissingBody.payload), {
        error: "请先读取最新角色配置，再传入 expected_builtin_sha256 确认基线。",
        error_code: "EXPECTED_BUILTIN_SHA256_REQUIRED",
      });

      const ackWrongSha = await inject("POST", `/role-configs/${builtinGlobalConfigId}/acknowledge-builtin`, {
        expected_builtin_sha256: "0".repeat(64),
        expected_version: staleView.version,
      }, adminHeaders);
      assert.equal(ackWrongSha.statusCode, 409, ackWrongSha.payload);
      assert.equal(JSON.parse(ackWrongSha.payload).error_code, "BUILTIN_BASELINE_CHANGED");

      const ackStaleVersion = await inject("POST", `/role-configs/${builtinGlobalConfigId}/acknowledge-builtin`, {
        expected_builtin_sha256: staleView.builtin_instructions_sha256,
        expected_version: staleView.version - 1,
      }, adminHeaders);
      assert.equal(ackStaleVersion.statusCode, 409, ackStaleVersion.payload);
      assert.equal(JSON.parse(ackStaleVersion.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");

      const ackResp = await inject("POST", `/role-configs/${builtinGlobalConfigId}/acknowledge-builtin`, {
        expected_builtin_sha256: staleView.builtin_instructions_sha256,
        expected_version: staleView.version,
      }, adminHeaders);
      assert.equal(ackResp.statusCode, 200, ackResp.payload);
      const ackView = JSON.parse(ackResp.payload);
      assert.equal(ackView.builtin_baseline_status, "current");
      assert.equal(ackView.has_builtin_update, false);
      assert.equal(ackView.instructions_markdown, "再次编辑附加段落");

      const stalePut = await inject("PUT", `/role-configs/global/${builtinRoleId}`, {
        expected_version: staleView.version, instructions_markdown: "过时版本不得写入",
      }, adminHeaders);
      assert.equal(stalePut.statusCode, 409, stalePut.payload);
      assert.equal(JSON.parse(stalePut.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const saveAfterAck = await inject("PUT", `/role-configs/global/${builtinRoleId}`, {
        expected_version: ackView.version, agent_cli: "pi", instructions_markdown: "知悉后保存的指令",
      }, adminHeaders);
      assert.equal(saveAfterAck.statusCode, 200, saveAfterAck.payload);
      const saved = JSON.parse(saveAfterAck.payload);
      assert.equal(saved.version, ackView.version + 1);
      assert.equal(saved.builtin_baseline_status, "current");

      // reset-instructions 必须绑定 expected_version；过时版本 409 拒绝且保留最新保存的用户正文
      const resetMissingBody = await inject("POST", `/role-configs/${builtinGlobalConfigId}/reset-instructions`, {}, adminHeaders);
      assert.equal(resetMissingBody.statusCode, 400, resetMissingBody.payload);
      assert.deepEqual(JSON.parse(resetMissingBody.payload), {
        error: "请先读取最新角色配置，再传入 expected_version 重置提示词。",
        error_code: "EXPECTED_VERSION_REQUIRED",
      });

      const resetStaleVersion = await inject("POST", `/role-configs/${builtinGlobalConfigId}/reset-instructions`, {
        expected_version: ackView.version,
      }, adminHeaders);
      assert.equal(resetStaleVersion.statusCode, 409, resetStaleVersion.payload);
      assert.equal(JSON.parse(resetStaleVersion.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const [preservedAfterConflict] = await sql`SELECT instructions_markdown FROM role_configs WHERE id = ${builtinGlobalConfigId}`;
      assert.equal(preservedAfterConflict.instructions_markdown, "知悉后保存的指令");

      const resetResp = await inject("POST", `/role-configs/${builtinGlobalConfigId}/reset-instructions`, {
        expected_version: saved.version,
      }, adminHeaders);
      assert.equal(resetResp.statusCode, 200, resetResp.payload);
      const resetView = JSON.parse(resetResp.payload);
      assert.equal(resetView.instructions_mode, "append");
      assert.equal(resetView.instructions_markdown, null);
      assert.equal(resetView.has_builtin_update, false);
      assert.equal(resetView.agent_cli, "pi", "reset-instructions must preserve non-instruction fields");
      const saveAfterReset = await inject("PUT", `/role-configs/global/${builtinRoleId}`, {
        expected_version: resetView.version, agent_cli: "pi", model: "model-test", context_window_tokens: 8192,
      }, adminHeaders);
      assert.equal(saveAfterReset.statusCode, 200, saveAfterReset.payload);
      const [persisted] = await sql`SELECT version, model, context_window_tokens, instructions_markdown FROM role_configs WHERE id = ${builtinGlobalConfigId}`;
      assert.equal(persisted.version, resetView.version + 1);
      assert.equal(persisted.model, "model-test");
      assert.equal(persisted.context_window_tokens, 8192);
      assert.equal(persisted.instructions_markdown, null);

      // 阻塞审计，不阻塞配置提交。每个请求到达屏障后再发下一个，不靠固定延迟猜测顺序。
      const globalPath = `/role-configs/global/${builtinRoleId}`;
      await sql`UPDATE role_configs SET version = 7, instructions_markdown = '甲的正文' WHERE id = ${builtinGlobalConfigId}`;
      const writeBeforeAudit = async (...writes: Array<() => Promise<InjectResponse>>) => {
        const pending: Promise<InjectResponse>[] = [];
        await sql.begin(async (tx) => {
          await tx`LOCK TABLE audit_logs IN SHARE MODE`;
          for (const write of writes) {
            pending.push(write());
            const deadline = Date.now() + 5000;
            for (;;) {
              const [locks] = await tx`SELECT count(*)::int AS waiting FROM pg_locks
                WHERE relation = 'audit_logs'::regclass AND mode = 'RowExclusiveLock' AND NOT granted
                  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
              if (locks.waiting === pending.length) break;
              assert.ok(Date.now() < deadline, `第 ${pending.length} 个写请求未到达审计屏障`);
            }
          }
        });
        return (await Promise.all(pending)).map((response) => {
          assert.equal(response.statusCode, 200, response.payload);
          return JSON.parse(response.payload);
        });
      };
      const [snapshot, edit] = await writeBeforeAudit(
        () => inject("POST", `/role-configs/${builtinGlobalConfigId}/acknowledge-builtin`, {
          expected_builtin_sha256: staleView.builtin_instructions_sha256, expected_version: 7,
        }, adminHeaders),
        () => inject("PUT", globalPath, { expected_version: 8, instructions_markdown: "乙的正文" }, adminHeaders),
      );
      assert.equal(snapshot.version, 8);
      assert.equal(snapshot.instructions_markdown, "甲的正文");
      assert.equal(edit.version, 9);
      const afterRace = await inject("PUT", globalPath, {
        expected_config_id: snapshot.id, expected_version: snapshot.version, instructions_markdown: "甲的草稿",
      }, adminHeaders);
      assert.equal(afterRace.statusCode, 409, afterRace.payload);
      assert.equal(JSON.parse(afterRace.payload).error_code, "ROLE_CONFIG_VERSION_CONFLICT");
      const [latest] = await sql`SELECT version, instructions_markdown FROM role_configs WHERE id = ${builtinGlobalConfigId}`;
      assert.equal(latest.version, 9);
      assert.equal(latest.instructions_markdown, "乙的正文");

      const [putSnapshot, resetSnapshot, lastWrite] = await writeBeforeAudit(
        () => inject("PUT", globalPath, { expected_version: 9, instructions_markdown: "重置前" }, adminHeaders),
        () => inject("POST", `/role-configs/${builtinGlobalConfigId}/reset-instructions`, { expected_version: 10 }, adminHeaders),
        () => inject("PUT", globalPath, { expected_version: 11, instructions_markdown: "重置后" }, adminHeaders),
      );
      assert.deepEqual([putSnapshot.version, putSnapshot.instructions_markdown], [10, "重置前"]);
      assert.deepEqual([resetSnapshot.version, resetSnapshot.instructions_markdown], [11, null]);
      assert.deepEqual([lastWrite.version, lastWrite.instructions_markdown], [12, "重置后"]);

      const createdRole = await inject("POST", "/agent-roles", {
        name: `unscoped_${roleId.replaceAll("-", "").slice(0, 20)}`,
        title: "unscoped",
      }, adminHeaders);
      assert.equal(createdRole.statusCode, 200, createdRole.payload);
      const createdRoleId = JSON.parse(createdRole.payload).id as string;
      const customPut = await inject("PUT", `/role-configs/global/${createdRoleId}`, {
        instructions_mode: "replace",
        instructions_markdown: "自定义角色指令",
      }, adminHeaders);
      assert.equal(customPut.statusCode, 200, customPut.payload);
      const customView = JSON.parse(customPut.payload);
      assert.equal(customView.builtin_instructions_markdown, null);
      assert.equal(customView.has_builtin_update, false);
      const rejectNonBuiltinAck = await inject("POST", `/role-configs/${customView.id}/acknowledge-builtin`, {
        expected_builtin_sha256: "0".repeat(64),
      }, adminHeaders);
      assert.equal(rejectNonBuiltinAck.statusCode, 400, rejectNonBuiltinAck.payload);
      assert.equal(JSON.parse(rejectNonBuiltinAck.payload).error_code, "BUILTIN_BASELINE_NOT_FOUND");
      const rejectNonBuiltinReset = await inject("POST", `/role-configs/${customView.id}/reset-instructions`, {
        expected_version: customView.version,
      }, adminHeaders);
      assert.equal(rejectNonBuiltinReset.statusCode, 400, rejectNonBuiltinReset.payload);
      assert.equal(JSON.parse(rejectNonBuiltinReset.payload).error_code, "BUILTIN_BASELINE_NOT_FOUND");
      const updatedRole = await inject("PATCH", `/agent-roles/${createdRoleId}`, { description: "updated" }, adminHeaders);
      assert.equal(updatedRole.statusCode, 200, updatedRole.payload);
      const deletedRole = await inject("DELETE", `/agent-roles/${createdRoleId}`, undefined, adminHeaders);
      assert.equal(deletedRole.statusCode, 200, deletedRole.payload);
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });
}

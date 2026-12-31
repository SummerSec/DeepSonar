import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { defaultDshPiAiSettings } from "@deepsonar/runtime-sandbox";

type ScopeHttpMethod = "GET" | "POST" | "PATCH";
type InjectResponse = { statusCode: number; payload: string };

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("credential project scope integration requires TEST_DATABASE_URL (skipped)", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("credential project scope and active-job agent_cli guards", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_credential_scope_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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

      const [fastifyModule, websocketModule, dbModule, routesModule, credentialsModule, authModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./credentials.js"),
        import("./auth.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { encryptSecret } = credentialsModule;
      const { generateToken } = authModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const ownProjectId = randomUUID();
      const otherProjectId = randomUUID();
      await sql`
        INSERT INTO projects (id, name)
        VALUES (${ownProjectId}, 'scope own'),
               (${otherProjectId}, 'scope other')`;

      const roleId = randomUUID();
      await sql`
        INSERT INTO agent_roles (id, name, title, kind, ui_color)
        VALUES (${roleId}, ${`scope-role-${roleId}`}, 'scope role', 'role', '#c084fc')`;
      const globalRoleConfigId = randomUUID();
      const ownRoleConfigId = randomUUID();
      const otherRoleConfigId = randomUUID();
      await sql`
        INSERT INTO role_configs (id, role_id, project_id, agent_cli, model)
        VALUES (${globalRoleConfigId}, ${roleId}, NULL, 'pi', 'claude-sonnet-4-5'),
               (${ownRoleConfigId}, ${roleId}, ${ownProjectId}, 'pi', 'claude-sonnet-4-5'),
               (${otherRoleConfigId}, ${roleId}, ${otherProjectId}, 'pi', 'claude-sonnet-4-5')`;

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
      const globalCredentialId = await createCredential("scope-global", null);
      const ownCredentialId = await createCredential("scope-own", ownProjectId);
      const otherCredentialId = await createCredential("scope-other", otherProjectId);
      await sql`SELECT 1`; // #690

      await sql`
        INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json)
        VALUES (${randomUUID()}, ${otherProjectId}, 'scope-audit', 'running', ${sql.json({
          role_config_id: otherRoleConfigId,
          credential_id: globalCredentialId,
          credential_provider: 'anthropic',
          model: 'claude-sonnet-4-5',
        } as never)})`;

      const token = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('scope-project-token', ${ownProjectId}, ${token.prefix}, ${token.hash}, ${["projects:read", "agents:read", "agents:write"]})`;
      const headers = { authorization: `Bearer ${token.plaintext}` };
      const readOnlyToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('scope-read-token', ${ownProjectId}, ${readOnlyToken.prefix}, ${readOnlyToken.hash}, ${["projects:read", "agents:read"]})`;
      const readOnlyHeaders = { authorization: `Bearer ${readOnlyToken.plaintext}` };
      const adminToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('scope-admin-token', NULL, ${adminToken.prefix}, ${adminToken.hash}, ${["admin"]})`;
      const adminHeaders = { authorization: `Bearer ${adminToken.plaintext}` };
      const inject = async (method: ScopeHttpMethod, url: string, payload?: unknown, requestHeaders = headers): Promise<InjectResponse> => {
        const options: Record<string, unknown> = { method, url, headers: requestHeaders };
        if (payload !== undefined) options.payload = payload;
        return app.inject(options as never) as unknown as Promise<InjectResponse>;
      };

      await t.test("project-scoped credential actors see global+own data and mutate only own project", async () => {

      const projectsResponse = await inject("GET", "/projects");
      assert.equal(projectsResponse.statusCode, 200, projectsResponse.payload);
      assert.deepEqual(JSON.parse(projectsResponse.payload).map((row: { id: string }) => row.id), [ownProjectId]);

      const credentialsResponse = await inject("GET", "/credentials");
      assert.equal(credentialsResponse.statusCode, 200, credentialsResponse.payload);
      const visibleCredentialIds = JSON.parse(credentialsResponse.payload).map((row: { id: string }) => row.id);
      assert.deepEqual(new Set(visibleCredentialIds), new Set([globalCredentialId, ownCredentialId]));

      for (const suffix of ["", "/impact", "/models", "/compatibility?agent_cli=pi"]) {
        const globalRead = await inject("GET", `/credentials/${globalCredentialId}${suffix}`);
        assert.equal(globalRead.statusCode, 200, `global read ${suffix}: ${globalRead.payload}`);
        if (suffix === "" || suffix === "/impact") {
          const impact = suffix === "" ? JSON.parse(globalRead.payload).impact : JSON.parse(globalRead.payload);
          assert.equal(impact.role_configs.items.some((item: { project_id: string | null }) => item.project_id === otherProjectId), false);
          assert.equal(impact.jobs.active_frozen.items.some((item: { project_id: string | null }) => item.project_id === otherProjectId), false);
        }
      }

      const bindableResponse = await inject("GET", "/role-configs/bindable");
      assert.equal(bindableResponse.statusCode, 200, bindableResponse.payload);
      const bindable = JSON.parse(bindableResponse.payload) as Array<{ id: string; can_bind: boolean }>;
      const fixtureRoleConfigIds = new Set<string>([globalRoleConfigId, ownRoleConfigId, otherRoleConfigId]);
      const fixtureBindable = bindable.filter((row) => fixtureRoleConfigIds.has(row.id));
      assert.equal(fixtureBindable.length, 2, "global and own RoleConfigs are visible; other project is hidden");
      // #690 已移除 RoleConfig 直接绑定 Credential，can_bind 恒为 false；仍校验项目作用域可见性。
      assert.equal(fixtureBindable.find((row) => row.id === globalRoleConfigId)?.can_bind, false);
      assert.equal(fixtureBindable.find((row) => row.id === ownRoleConfigId)?.can_bind, false);
      assert.equal(bindable.some((row) => row.id === otherRoleConfigId), false);

      for (const pathAndPayload of [
        [`/credentials/${globalCredentialId}`, { name: "cannot-global" }],
        [`/credentials/${otherCredentialId}`, { name: "cannot-other" }],
      ] as const) {
        const response = await inject("PATCH", pathAndPayload[0], pathAndPayload[1]);
        assert.equal(response.statusCode, 403, response.payload);
        assert.equal(JSON.parse(response.payload).error_code, "PROJECT_MISMATCH");
      }
      for (const id of [globalCredentialId, otherCredentialId]) {
        for (const [method, suffix, payload] of [
          ["POST", "/rotate", { secret: "replacement-secret" }],
          ["POST", "/status", { status: "disabled" }],
          ["POST", "/test", undefined],
          ["POST", "/models", undefined],
        ] as const) {
          const response = await inject(method, `/credentials/${id}${suffix}`, payload);
          assert.equal(response.statusCode, 403, `${method} ${suffix}: ${response.payload}`);
          assert.equal(JSON.parse(response.payload).error_code, "PROJECT_MISMATCH");
        }
      }
      for (const suffix of ["", "/impact", "/models", "/compatibility?agent_cli=pi"]) {
        const response = await inject("GET", `/credentials/${otherCredentialId}${suffix}`);
        assert.equal(response.statusCode, 404, `GET ${suffix}: ${response.payload}`);
      }

      const forcedOwnResponse = await inject("POST", "/credentials", {
        name: "forced-own",
        kind: "llm_provider",
        provider: "anthropic",
        agent_cli: "pi",
        secret: "forced-own-secret",
        project_id: null,
      });
      assert.equal(forcedOwnResponse.statusCode, 201, forcedOwnResponse.payload);
      assert.equal(JSON.parse(forcedOwnResponse.payload).project_id, ownProjectId);

      const omittedProjectResponse = await inject("POST", "/credentials", {
        name: "omitted-own",
        kind: "llm_provider",
        provider: "anthropic",
        agent_cli: "pi",
        secret: "omitted-own-secret",
      });
      assert.equal(omittedProjectResponse.statusCode, 201, omittedProjectResponse.payload);
      assert.equal(JSON.parse(omittedProjectResponse.payload).project_id, ownProjectId);

      {
        const response = await inject("POST", "/credentials", {
          name: "forbidden-other",
          kind: "llm_provider",
          provider: "anthropic",
          agent_cli: "pi",
          secret: "forbidden-secret",
          project_id: otherProjectId,
        });
        assert.equal(response.statusCode, 403, response.payload);
        assert.equal(JSON.parse(response.payload).error_code, "PROJECT_MISMATCH");
      }
      const ownCreateResponse = await inject("POST", "/credentials", {
        name: "created-own",
        kind: "llm_provider",
        provider: "anthropic",
        agent_cli: "pi",
        secret: "own-secret",
        project_id: ownProjectId,
      });
      assert.equal(ownCreateResponse.statusCode, 201, ownCreateResponse.payload);

      const ownPatchResponse = await inject("PATCH", `/credentials/${ownCredentialId}`, { name: "scope-own-renamed" });
      assert.equal(ownPatchResponse.statusCode, 200, ownPatchResponse.payload);
      const ownRotateResponse = await inject("POST", `/credentials/${ownCredentialId}/rotate`, { secret: "scope-own-rotated" });
      assert.equal(ownRotateResponse.statusCode, 200, ownRotateResponse.payload);
      const ownStatusResponse = await inject("POST", `/credentials/${ownCredentialId}/status`, { status: "active" });
      assert.equal(ownStatusResponse.statusCode, 200, ownStatusResponse.payload);
      await sql`
        UPDATE credentials
        SET last_tested_at = now(), health_status = 'ok', model_catalog_json = ${sql.json(["claude-sonnet-4-5"] as never)}, model_catalog_fetched_at = now()
        WHERE id = ${ownCredentialId}`;

      for (const suffix of ["/test", "/models"]) {
        const readOnlyResponse = await inject("POST", `/credentials/${ownCredentialId}${suffix}`, undefined, readOnlyHeaders);
        assert.equal(readOnlyResponse.statusCode, 403, `read-only token ${suffix}: ${readOnlyResponse.payload}`);
      }

      // #690: batch-bind removed; non-admin hits fail-closed default admin scope (403) and admin sees 404.
      const batchBindPayload = {
        credential_id: globalCredentialId,
        role_config_ids: [ownRoleConfigId],
        mode: "bind",
        idempotency_key: "scope-removed-1",
      };
      const removedScoped = await inject("POST", "/credentials/batch-bind", batchBindPayload);
      assert.equal(removedScoped.statusCode, 403, removedScoped.payload);
      const removedAdmin = await inject("POST", "/credentials/batch-bind", batchBindPayload, adminHeaders);
      assert.equal(removedAdmin.statusCode, 404, removedAdmin.payload);
      });

      await t.test("#2058 迁移到统一网关必须解除 CLI 绑定、保留有效地址并通过升级预检", async () => {
        const created = await inject("POST", "/credentials", {
          name: "gateway-migration", kind: "llm_provider", provider: "anthropic", agent_cli: "pi", secret: randomUUID(),
        });
        assert.equal(created.statusCode, 201, created.payload);
        const id = JSON.parse(created.payload).id;
        const url = `/credentials/${id}`;
        const metadata = { base_url: "http://127.0.0.1/v1" };
        const pinned = await inject("PATCH", url, { provider: "gateway", agent_cli: "pi", metadata });
        assert.equal(pinned.statusCode, 400, pinned.payload);
        assert.equal(JSON.parse(pinned.payload).error_code, "CREDENTIAL_CLI_INCOMPATIBLE");
        const missing = await inject("PATCH", url, { provider: "gateway" });
        assert.equal(missing.statusCode, 400, missing.payload);
        assert.match(JSON.parse(missing.payload).error, /base_url/);

        const migrated = await inject("PATCH", url, { provider: "gateway", metadata });
        assert.equal(migrated.statusCode, 200, migrated.payload);
        assert.equal(JSON.parse(migrated.payload).impact, undefined);
        const cleared = await inject("PATCH", url, { metadata: {} });
        assert.equal(cleared.statusCode, 400, cleared.payload);
        assert.match(JSON.parse(cleared.payload).error, /base_url/);
        const [stored] = await sql`
          SELECT id, kind, provider, project_id, status, agent_cli, public_metadata_json, settings_config_json, meta_json,
                 ciphertext, nonce, auth_tag FROM credentials WHERE id = ${id}`;
        assert.equal(stored.provider, "gateway");
        assert.equal(stored.agent_cli, null);
        assert.deepEqual(stored.public_metadata_json, metadata);
        const { validatePlatformUpgradeConfiguration } = await import("./platform-upgrade-preflight.js");
        const { PREFLIGHT_SCHEMA } = await import("./platform-upgrade-preflight-contract.js");
        const { SCHEMA_VERSION } = await import("./schema-version.js");
        const preflight = await validatePlatformUpgradeConfiguration({
          schema: PREFLIGHT_SCHEMA, database_schema_version: SCHEMA_VERSION, target_schema_version: SCHEMA_VERSION,
          environment: { AGENT_MODE: "fake", DEEPSONAR_MASTER_KEY: process.env.DEEPSONAR_MASTER_KEY },
          global_settings: [{ id: "global", rules_json: {}, runtime_registry_channel: "github" }],
          projects: [{ id: ownProjectId, config_json: {} }], credentials: [stored],
          agent_roles: [], role_configs: [], role_config_files: [], runtime_images: [], runtime_image_versions: [],
        });
        assert.equal(preflight.ok, true, JSON.stringify(preflight.blocking_errors));

        const fromSettings = await inject("PATCH", url, {
          metadata: {}, settings_config: { baseUrl: "http://127.0.0.1/v2/" },
        });
        assert.equal(fromSettings.statusCode, 200, fromSettings.payload);
        const [updated] = await sql`SELECT public_metadata_json FROM credentials WHERE id = ${id}`;
        assert.equal(updated.public_metadata_json.base_url, "http://127.0.0.1/v2");
      });

      await t.test("#2058 等待人工处理的任务阻止迁移，结束后可以从已存设置补齐网关地址", async () => {
        const id = await createCredential("waiting-migration", ownProjectId);
        const url = `/credentials/${id}`;
        const baseUrl = "http://127.0.0.1/v1";
        await sql`UPDATE credentials SET agent_cli = 'pi', settings_config_json = ${sql.json({ baseUrl })} WHERE id = ${id}`;
        const waiting = randomUUID();
        const hidden = randomUUID();
        const snapshot = { credential_id: id, credential_provider: "anthropic", agent_cli: "pi" };
        await sql`INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json)
          VALUES (${waiting}, ${ownProjectId}, 'audit', 'waiting_human', ${sql.json(snapshot)})`;
        const sameBinding = await inject("PATCH", url, { agent_cli: "pi" });
        assert.equal(sameBinding.statusCode, 200, sameBinding.payload);
        const unpin = await inject("PATCH", url, { agent_cli: null });
        assert.equal(unpin.statusCode, 409, unpin.payload);
        const blocked = await inject("PATCH", url, { provider: "gateway" });
        assert.equal(blocked.statusCode, 409, blocked.payload);
        assert.deepEqual(JSON.parse(blocked.payload).affected_jobs, [{ id: waiting, status: "waiting_human" }]);
        // 其他项目的旧引用同样阻止迁移，但任务标识不得返回给当前项目。
        await sql`INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json)
          VALUES (${hidden}, ${otherProjectId}, 'audit', 'pending', ${sql.json(snapshot)})`;
        const scoped = await inject("PATCH", `/credentials/${id.toUpperCase()}`, { provider: "gateway" });
        assert.equal(scoped.statusCode, 409, scoped.payload);
        assert.deepEqual(JSON.parse(scoped.payload).affected_jobs, [{ id: waiting, status: "waiting_human" }]);
        const [unchanged] = await sql`SELECT provider, agent_cli FROM credentials WHERE id = ${id}`;
        assert.equal(unchanged.provider, "anthropic");
        assert.equal(unchanged.agent_cli, "pi");
        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${waiting}`;
        const hiddenOnly = await inject("PATCH", url, { provider: "gateway" });
        assert.equal(hiddenOnly.statusCode, 409, hiddenOnly.payload);
        assert.deepEqual(JSON.parse(hiddenOnly.payload).affected_jobs, []);
        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${hidden}`;
        const migrated = await inject("PATCH", url, { provider: "gateway" });
        assert.equal(migrated.statusCode, 200, migrated.payload);
        const [stored] = await sql`SELECT agent_cli, public_metadata_json FROM credentials WHERE id = ${id}`;
        assert.equal(stored.agent_cli, null);
        assert.equal(stored.public_metadata_json.base_url, baseUrl);
        const [historical] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${waiting}`;
        assert.deepEqual(historical.agent_snapshot_json, snapshot);
      });

      // Reuse the process-scoped isolated DB and Fastify app because ESM caches ./db.js and ./config.js.
      await t.test("#707 Phase 1: PATCH agent_cli refused while credential held by running job", async () => {
        const projectId = randomUUID();
        await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'inuse')`;
        const credId = randomUUID();
        const enc = encryptSecret("inuse-secret");
        await sql`
          INSERT INTO credentials (
            id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4,
            status, agent_cli
          ) VALUES (
            ${credId}, 'inuse-account', 'llm_provider', 'anthropic', ${projectId},
            ${enc.ciphertext}, ${enc.nonce}, ${enc.auth_tag}, 'fp-inuse', 'cret',
            'active', 'pi'
          )`;
        const runningJobId = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json)
          VALUES (${runningJobId}, ${projectId}, 'inuse', 'running', ${sql.json({
            credential_id: credId,
            agent_cli: 'pi',
            credential_provider: 'anthropic',
          } as never)})`;

        const patch = await inject("PATCH", `/credentials/${credId}`, {
          agent_cli: "dsh",
          settings_config: defaultDshPiAiSettings({
            route: "anthropic",
            protocol: "anthropic-messages",
            baseURL: "http://127.0.0.1/v1",
            model: "claude-sonnet-4-5",
          }),
        }, adminHeaders);
        assert.equal(patch.statusCode, 409, patch.payload);
        const body = JSON.parse(patch.payload) as Record<string, unknown>;
        assert.equal(body.error_code, "CREDENTIAL_IN_USE_BY_RUNNING_JOBS");

        // #707 + #1554：在跑任务期间解除 agent_cli 绑定同样必须被 409 拦截；任务终态后可切换为共享凭据（agent_cli=null）。
        const blockedNullPatch = await inject("PATCH", `/credentials/${credId}`, { agent_cli: null }, adminHeaders);
        assert.equal(blockedNullPatch.statusCode, 409, blockedNullPatch.payload);
        assert.equal(JSON.parse(blockedNullPatch.payload).error_code, "CREDENTIAL_IN_USE_BY_RUNNING_JOBS");

        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${runningJobId}`;
        const allowedNullPatch = await inject("PATCH", `/credentials/${credId}`, { agent_cli: null }, adminHeaders);
        assert.equal(allowedNullPatch.statusCode, 200, allowedNullPatch.payload);
        assert.equal(JSON.parse(allowedNullPatch.payload).agent_cli, null);

        // #1554：未指定 agent_cli 时默认创建 CLI 无关共享凭据（agent_cli=null）；统一网关显式限定单一 CLI 则拒绝。
        const createShared = await inject("POST", "/credentials", {
          name: "shared-default-cli",
          kind: "llm_provider",
          provider: "anthropic",
          secret: "secret-shared-cli",
        }, adminHeaders);
        assert.equal(createShared.statusCode, 201, createShared.payload);
        assert.equal(JSON.parse(createShared.payload).agent_cli, null);

        const gatewayPinned = await inject("POST", "/credentials", {
          name: "gateway-pinned-rejected",
          kind: "llm_provider",
          provider: "gateway",
          agent_cli: "pi",
          secret: "secret-gateway-pinned",
          metadata: { base_url: "http://127.0.0.1/v1" },
        }, adminHeaders);
        assert.equal(gatewayPinned.statusCode, 400, gatewayPinned.payload);
        assert.equal(JSON.parse(gatewayPinned.payload).error_code, "CREDENTIAL_CLI_INCOMPATIBLE");
      });
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  });

}

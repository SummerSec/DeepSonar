import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { normalizeTaskContract } from "@deepsonar/shared-types";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("task contract SQL and HTTP integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("contract preflight rechecks project and credentials; HTTP rejection creates no task", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_contract_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | undefined;
    let endSql: (() => Promise<unknown>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      const [{ default: Fastify }, { default: websocket }, { migrate, sql }, { registerRoutes }, { generateToken }, { encryptSecret }, { taskContractPreflight }] = await Promise.all([
        import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./routes.js"),
        import("./auth.js"), import("./credentials.js"), import("./task-contract-preflight.js"),
      ]);
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false });
      closeApp = () => app.close();
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();

      const projectId = randomUUID();
      const otherProjectId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'contract fixture'), (${otherProjectId}, 'other contract fixture')`;
      const createCredential = async (kind: "git" | "llm_provider", owner: string | null) => {
        const id = randomUUID();
        const encrypted = encryptSecret("task-contract-test-fixture");
        await sql`INSERT INTO credentials (id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4, status, health_status)
          VALUES (${id}, ${`contract-${id}`}, ${kind}, ${kind === "git" ? "github" : "anthropic"}, ${owner},
            ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.auth_tag}, ${id}, 'ture', 'active', 'ok')`;
        return id;
      };
      const gitId = await createCredential("git", projectId);
      const otherGitId = await createCredential("git", otherProjectId);
      const globalGitId = await createCredential("git", null);
      const providerId = await createCredential("llm_provider", projectId);
      const contract = (credentialRefs: string[] = []) => normalizeTaskContract({
        schema_version: 1, template_id: "engineering", template_version: 1,
        objective: "Inspect fixture source", targets: ["repository:fixture"], scope: ["parser"],
        allowed_actions: ["read"], required_actions: ["read"], credential_refs: credentialRefs,
        acceptance: ["Report evidence and unverified limitations"], evidence: ["File and line references"],
        stop_conditions: ["Stop when a required resource is unavailable"], budget: { max_minutes: 30, max_steps: 10 },
      });
      const preflight = (refs: string[]) => taskContractPreflight(sql, projectId, contract(refs), false);
      const denied = async (refs: string[]) => {
        const blockers = await preflight(refs);
        assert.ok(blockers.some((item) => item.code === "task_contract_credential_unavailable"), JSON.stringify(blockers));
      };

      await t.test("own and global active Git references work, but another project's references do not", async () => {
        assert.deepEqual(await preflight([gitId, globalGitId]), []);
        await denied([otherGitId]);
        await denied([randomUUID()]);
      });
      await t.test("disable, health failure and revocation are observed on the same frozen reference", async () => {
        const frozen = contract([gitId]);
        assert.deepEqual(await taskContractPreflight(sql, projectId, frozen, false), []);
        await sql`UPDATE credentials SET status = 'disabled' WHERE id = ${gitId}`;
        assert.ok((await taskContractPreflight(sql, projectId, frozen, false)).some((item) => item.code === "task_contract_credential_unavailable"));
        await sql`UPDATE credentials SET status = 'active', health_status = 'error' WHERE id = ${gitId}`;
        await denied([gitId]);
        await sql`UPDATE credentials SET health_status = 'ok' WHERE id = ${gitId}`;
        assert.deepEqual(await preflight([gitId]), []);
        assert.deepEqual(frozen.credential_refs, [gitId]);
      });
      await t.test("current LLM allowlist is enforced without applying the LLM-only restriction to Git", async () => {
        assert.deepEqual(await preflight([providerId]), []);
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [providerId] })} WHERE id = ${projectId}`;
        assert.deepEqual(await preflight([providerId]), []);
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [] })} WHERE id = ${projectId}`;
        await denied([providerId]);
        assert.deepEqual(await preflight([gitId]), []);
        await sql`UPDATE projects SET config_json = '{}'::jsonb WHERE id = ${projectId}`;
      });
      await t.test("archived or nonexistent projects are rejected before resource checks", async () => {
        await sql`UPDATE projects SET status = 'archived' WHERE id = ${projectId}`;
        assert.equal((await preflight([]))[0]?.code, "task_contract_project_unavailable");
        assert.equal((await taskContractPreflight(sql, randomUUID(), contract(), false))[0]?.code, "task_contract_project_unavailable");
        await sql`UPDATE projects SET status = 'active' WHERE id = ${projectId}`;
      });

      const token = generateToken();
      await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('contract writer', ${projectId}, ${token.prefix}, ${token.hash}, ${["projects:read", "tasks:read", "tasks:write"]})`;
      const headers = { authorization: `Bearer ${token.plaintext}` };
      const counts = async () => {
        const [row] = await sql`SELECT (SELECT count(*)::int FROM canvases WHERE project_id = ${projectId}) AS canvases,
          (SELECT count(*)::int FROM jobs WHERE project_id = ${projectId}) AS jobs`;
        return { canvases: row.canvases, jobs: row.jobs };
      };
      await t.test("unsupported contract version returns 400 without creating canvas or job", async () => {
        const before = await counts();
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "Invalid contract", content: "Review fixture", task_contract: { ...contract(), schema_version: 9 } } });
        assert.equal(response.statusCode, 400, response.payload);
        const body = response.json();
        assert.equal(body.error_code, "invalid_payload");
        assert.ok(body.issues.some((item: { path: string }) => item.path === "task_contract.schema_version"));
        assert.deepEqual(await counts(), before);
      });
      await t.test("client-authorized target writing returns 409 with actionable blockers and no task side effects", async () => {
        const before = await counts();
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "Write test", content: "save then publish then trigger", task_contract: {
            ...contract(), template_id: "blackbox", allowed_actions: ["read", "write"], required_actions: ["read", "write"],
            identity: { tenant: "test", role: "editor", resource: "fixture-flow" },
          } } });
        assert.equal(response.statusCode, 409, response.payload);
        const body = response.json();
        assert.equal(body.error_code, "task_contract_blocked");
        assert.ok(body.task_contract_blockers.some((item: { code: string }) => item.code === "task_contract_write_unverified"));
        assert.ok(body.task_contract_blockers.every((item: { path: string; suggestion: string }) => item.path && item.suggestion));
        assert.deepEqual(await counts(), before);
      });
      await t.test("all contracted modes require generic goal fields before creating any task", async () => {
        for (const mode of ["task_defined", "bounty_submission", undefined] as const) {
          for (const field of ["objective", "targets", "scope", "acceptance", "evidence"] as const) {
            const submitted = { ...contract(), ...(mode === "bounty_submission"
              ? { outcome: { mode, rules_status: "unknown" } }
              : mode ? { outcome: { mode } } : {}) } as Record<string, unknown>;
            delete submitted[field];
            const before = await counts();
            const dispatchBlockers = await taskContractPreflight(sql, projectId, normalizeTaskContract(submitted), false);
            assert.ok(dispatchBlockers.some((item) => item.code === "task_contract_goal_field_missing"
              && item.path === `task_contract.${field}`));
            const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
              payload: { title: "Incomplete generic task", content: "目标范围完成标准证据均在标题中，但不能凭此假设已完整", task_contract: submitted } });
            assert.equal(response.statusCode, 409, `${mode ?? "omitted"}.${field}: ${response.payload}`);
            const body = response.json();
            assert.equal(body.error_code, "task_contract_blocked");
            assert.ok(body.task_contract_blockers.some((item: { code: string; path: string }) =>
              item.code === "task_contract_goal_field_missing" && item.path === `task_contract.${field}`), response.payload);
            assert.deepEqual(await counts(), before, "missing task goal fields must not create a canvas or Job");
          }
        }
      });
      await t.test("#1219 普通建任务把目标环境冻结进 Canvas target 与 Job 快照", async () => {
        // 只看创建期冻结：不需要模型、调度或真实凭据。
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [] })} WHERE id = ${projectId}`;
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "环境冻结任务", content: "把目标环境冻结进快照，供知识检索判定适用版本使用。",
            environment: { software: "openharmony", version: "16.0" } } });
        assert.equal(response.statusCode, 201, response.payload);
        const created = response.json();
        const [canvas] = await sql`SELECT target_json FROM canvases WHERE id = ${created.canvas_id}`;
        const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${created.job.id}`;
        assert.deepEqual(canvas.target_json.target_environment, { software: "openharmony", version: "16.0" },
          "创建期必须把目标环境写进 Canvas target");
        assert.deepEqual(job.agent_snapshot_json.environment, { software: "openharmony", version: "16.0" },
          "创建期必须把目标环境冻结进 Job 快照，普通任务才能拿到可信版本");
      });
      await t.test("#1320 未声明目标环境时沿用源 Finding 画布的可信环境", async () => {
        // 创建期一次判定：源画布给出唯一合法环境才继承；显式声明优先；来源矛盾不继承。
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [] })} WHERE id = ${projectId}`;
        const seedSource = async (version: string) => {
          const canvasId = randomUUID();
          const jobId = randomUUID();
          const findingId = randomUUID();
          await sql`INSERT INTO canvases (id, project_id, title, target_json)
            VALUES (${canvasId}, ${projectId}, ${`源画布 ${version}`}, ${sql.json({ target_environment: { software: "openharmony", version } })})`;
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
            VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded', '{}'::jsonb, '{}'::jsonb)`;
          await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity)
            VALUES (${findingId}, ${projectId}, ${jobId}, ${`fp-inherit-1320-${version}`}, ${`继承用例 ${version}`}, 'high')`;
          return findingId;
        };
        const createWith = async (payload: Record<string, unknown>) => {
          const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
            payload: { title: "继承目标环境任务", content: "验证未声明时是否沿用源画布的可信目标环境。", ...payload } });
          assert.equal(response.statusCode, 201, response.payload);
          const created = response.json();
          const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${created.job.id}`;
          return job.agent_snapshot_json.environment;
        };

        const onlyTwo = await seedSource("2.0");
        assert.deepEqual(await createWith({ kind: "compose", seed_finding_ids: [onlyTwo] }),
          { software: "openharmony", version: "2.0" }, "未声明时应沿用源画布的可信环境");
        assert.deepEqual(await createWith({ kind: "compose", seed_finding_ids: [onlyTwo],
          environment: { software: "openharmony", version: "1.0" } }),
          { software: "openharmony", version: "1.0" }, "显式声明必须优先于继承");
        const onlyOne = await seedSource("1.0");
        assert.equal(await createWith({ kind: "compose", seed_finding_ids: [onlyTwo, onlyOne] }), undefined,
          "源画布环境互相矛盾时不得继承，判定侧仍应是未证实");
        // 负例：跨项目来源必须在读取环境之前就被拒绝，不得因为同一次请求里给了它而继承。
        const otherProjectId = randomUUID();
        await sql`INSERT INTO projects (id, name) VALUES (${otherProjectId}, ${`other-${otherProjectId.slice(0, 8)}`})`;
        const foreignCanvas = randomUUID();
        const foreignJob = randomUUID();
        const foreignFinding = randomUUID();
        await sql`INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${foreignCanvas}, ${otherProjectId}, '外部画布', ${sql.json({ target_environment: { software: "android", version: "9" } })})`;
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
          VALUES (${foreignJob}, ${otherProjectId}, ${foreignCanvas}, 'audit', 'succeeded', '{}'::jsonb, '{}'::jsonb)`;
        await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity)
          VALUES (${foreignFinding}, ${otherProjectId}, ${foreignJob}, 'fp-inherit-foreign', '外部来源', 'high')`;
        // 跨项目来源在创建入口就被拒绝（不是"读不到环境"，而是根本不允许用它建任务），
        // 因此这里断言被拒绝且没有落库，而不是断言 201 + 无继承。
        const [beforeCount] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId} AND canvas_id IS NOT NULL`;
        const crossProject = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "跨项目来源", content: "跨项目 Finding 不得用于创建任务。", kind: "compose",
            seed_finding_ids: [onlyTwo, foreignFinding] } });
        assert.notEqual(crossProject.statusCode, 201, crossProject.payload);
        assert.match(String(crossProject.json()?.message ?? crossProject.payload), /asset_finding_not_in_project/u,
          "跨项目来源必须被明确拒绝");
        const [afterCount] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId} AND canvas_id IS NOT NULL`;
        assert.equal(Number(afterCount.n), Number(beforeCount.n), "被拒绝的跨项目来源不得留下任务");

        // 缺失来源同样在创建入口被拒绝（不存在的 Finding 不属于本项目），所以也按"拒绝"断言；
        // 继承侧的完整性校验保留作防御：即便将来入口放宽，也不会把缺项当成"全部一致"。
        const missing = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "缺失来源", content: "不存在的 Finding 不得用于创建任务。", kind: "compose",
            seed_finding_ids: [onlyTwo, randomUUID()] } });
        assert.notEqual(missing.statusCode, 201, missing.payload);
        assert.match(String(missing.json()?.message ?? missing.payload), /asset_finding_not_in_project/u,
          "缺失来源必须被明确拒绝");
      });
      await t.test("successful engineering creation freezes canonical contracts and preserves original prose", async () => {
        // Fake mode supports an explicitly empty provider allowlist. No model request,
        // dispatcher, runtime provisioning or real credential is needed for creation.
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [] })} WHERE id = ${projectId}`;
        const originalContent = "请修改解析器并提供测试结果。\nThis original request must remain intact.";
        const submitted = { ...contract([gitId]), outcome: { mode: "task_defined" }, scope: [" parser ", "parser"],
          allowed_actions: ["workspace_write", "read"], required_actions: ["workspace_write", "read"] };
        const expected = normalizeTaskContract(submitted);
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "Contracted engineering", content: originalContent, task_contract: submitted } });
        assert.equal(response.statusCode, 201, response.payload);
        const body = response.json();
        assert.deepEqual(body.task_contract_warnings, []);
        const [canvas] = await sql`SELECT target_json FROM canvases WHERE id = ${body.canvas_id}`;
        const [job] = await sql`SELECT status, payload_json, agent_snapshot_json FROM jobs WHERE id = ${body.job.id}`;
        assert.equal(canvas.target_json.content, originalContent);
        assert.equal(job.payload_json.content, originalContent);
        assert.equal(job.status, "pending");
        assert.deepEqual(canvas.target_json.task_contract, expected);
        assert.deepEqual(job.agent_snapshot_json.task_contract, expected);
        assert.equal(job.agent_snapshot_json.task_contract.template_version, 1);
        assert.deepEqual(job.agent_snapshot_json.task_contract.outcome, { mode: "task_defined" });
        const edited = await app.inject({ method: "PATCH", url: `/tasks/${body.canvas_id}`, headers,
          payload: { content: "Later task text" } });
        assert.equal(edited.statusCode, 200, edited.payload);
        const [frozen] = await sql`SELECT payload_json, agent_snapshot_json FROM jobs WHERE id = ${body.job.id}`;
        assert.equal(frozen.payload_json.content, originalContent);
        assert.deepEqual(frozen.agent_snapshot_json.task_contract, expected);
      });
      await t.test("successful legacy creation without contract needs no Markdown headings or audit template", async () => {
        const content = "Fix the parser";
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "Plain engineering request", content } });
        assert.equal(response.statusCode, 201, response.payload);
        const body = response.json();
        assert.equal(body.task_contract_warnings[0].code, "task_contract_not_assessed");
        const [canvas] = await sql`SELECT target_json FROM canvases WHERE id = ${body.canvas_id}`;
        const [job] = await sql`SELECT payload_json, agent_snapshot_json FROM jobs WHERE id = ${body.job.id}`;
        assert.equal(canvas.target_json.content, content);
        assert.equal(job.payload_json.content, content);
        assert.equal(canvas.target_json.task_contract, undefined);
        assert.equal(job.agent_snapshot_json.task_contract, undefined);
      });
      await t.test("#1362 跨项目 seed Finding 返回 4xx 稳定错误码且不落库", async () => {
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [] })} WHERE id = ${projectId}`;
        const otherProjectId = randomUUID();
        await sql`INSERT INTO projects (id, name) VALUES (${otherProjectId}, ${`scope-${otherProjectId.slice(0, 8)}`})`;
        const foreignCanvas = randomUUID();
        const foreignJob = randomUUID();
        const foreignFinding = randomUUID();
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${foreignCanvas}, ${otherProjectId}, '外部画布')`;
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
          VALUES (${foreignJob}, ${otherProjectId}, ${foreignCanvas}, 'audit', 'succeeded', '{}'::jsonb, '{}'::jsonb)`;
        await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity)
          VALUES (${foreignFinding}, ${otherProjectId}, ${foreignJob}, 'fp-scope-1362', '外部来源', 'high')`;
        const [before] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId}`;
        const [beforeCanvas] = await sql`SELECT count(*)::int AS n FROM canvases WHERE project_id = ${projectId}`;
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "跨项目种子", content: "跨项目 Finding 不得用于创建任务。", kind: "compose",
            seed_finding_ids: [foreignFinding] } });
        assert.equal(response.statusCode, 409, response.payload);
        assert.equal(response.json().error_code, "asset_finding_not_in_project", "必须给出稳定错误码");
        const [after] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId}`;
        const [afterCanvas] = await sql`SELECT count(*)::int AS n FROM canvases WHERE project_id = ${projectId}`;
        assert.equal(Number(after.n), Number(before.n), "被拒绝的请求不得留下任务");
        assert.equal(Number(afterCanvas.n), Number(beforeCanvas.n), "被拒绝的请求也不得留下画布");
      });
      await t.test("explicit bounty mode freezes across the API and warns that unknown rules only permit observations", async () => {
        const submitted = { ...contract(), outcome: { mode: "bounty_submission", rules_status: "unknown" } };
        const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
          payload: { title: "Collect authorized program materials", content: "Read the supplied local fixture and identify missing rules", task_contract: submitted } });
        assert.equal(response.statusCode, 201, response.payload);
        const body = response.json();
        assert.ok(body.task_contract_warnings.some((item: { code: string }) => item.code === "task_outcome_rules_unknown"));
        const [canvas] = await sql`SELECT target_json FROM canvases WHERE id = ${body.canvas_id}`;
        const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${body.job.id}`;
        assert.deepEqual(canvas.target_json.task_contract.outcome, submitted.outcome);
        assert.deepEqual(job.agent_snapshot_json.task_contract.outcome, submitted.outcome);
      });
      await t.test("read-only contracts cannot leave an orphan canvas when the Hub runtime requires egress", async () => {
        await sql`UPDATE projects SET config_json = ${sql.json({ enabled_credential_ids: [], rules: { allowEgress: true } })} WHERE id = ${projectId}`;
        const [hub] = await sql`SELECT id, runtime_image_key FROM role_configs WHERE project_id IS NULL
          AND role_id = (SELECT id FROM agent_roles WHERE name = 'hub_reason' AND project_id IS NULL)`;
        try {
          for (const imageKey of ["deepsonar-chrome-audit"]) {
            await sql`UPDATE role_configs SET runtime_image_key = ${imageKey} WHERE id = ${hub.id}`;
            const legacy = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
              payload: { title: `Legacy ${imageKey}`, content: "Inspect target", allow_egress: true } });
            assert.equal(legacy.statusCode, 201, legacy.payload);
            assert.equal(legacy.json().job.agent_snapshot_json.network_policy.allow_egress, true);
            const before = await counts();
            const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
              payload: { title: `Read-only ${imageKey}`, content: "Read fixture only", allow_egress: true, task_contract: contract() } });
            assert.equal(response.statusCode, 409, response.payload);
            assert.deepEqual(await counts(), before);
          }
        } finally {
          await sql`UPDATE role_configs SET runtime_image_key = ${hub.runtime_image_key} WHERE id = ${hub.id}`;
        }
      });
      await t.test("cross-project management submission is still forbidden before contract handling", async () => {
        const response = await app.inject({ method: "POST", url: `/projects/${otherProjectId}/tasks`, headers,
          payload: { title: "Other project", content: "Review fixture", task_contract: contract() } });
        assert.equal(response.statusCode, 403, response.payload);
        assert.equal(response.json().error_code, "PROJECT_MISMATCH");
      });
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  });
}

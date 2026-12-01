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
      const [{ default: Fastify }, { default: websocket }, { migrate, sql }, { registerRoutes }, { generateToken }, { encryptSecret }, { taskContractPreflight }, { setProjectEnvironmentReaderForTests }] = await Promise.all([
        import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./routes.js"),
        import("./auth.js"), import("./credentials.js"), import("./task-contract-preflight.js"),
        import("./domains/project-task/project-environment.js"),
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
        VALUES ('contract writer', ${projectId}, ${token.prefix}, ${token.hash}, ${["projects:read", "projects:write", "tasks:read", "tasks:write"]})`;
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
      await t.test("#1320 未声明目标环境时沿用项目默认环境", async () => {
        // 项目默认环境经 PATCH 项目接口设置；显式声明优先；未配置或清除后保持"未声明"。
        const setDefault = async (targetProjectId: string, target_environment: unknown) =>
          app.inject({ method: "PATCH", url: `/projects/${targetProjectId}`, headers,
            payload: { target_environment } });
        const createWith = async (targetProjectId: string, payload: Record<string, unknown>, useHeaders: Record<string, string> = headers) => {
          const response = await app.inject({ method: "POST", url: `/projects/${targetProjectId}/tasks`, headers: useHeaders,
            payload: { title: "继承目标环境任务", content: "验证未声明时是否沿用项目默认的目标环境。", ...payload } });
          assert.equal(response.statusCode, 201, response.payload);
          const created = response.json();
          const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${created.job.id}`;
          return job.agent_snapshot_json.environment;
        };

        const set = await setDefault(projectId, { software: "openharmony", version: "2.0" });
        assert.equal(set.statusCode, 200, set.payload);
        // 读侧投影：创建页要能显示"沿用：项目默认 …"。
        const read = await app.inject({ method: "GET", url: `/projects/${projectId}`, headers });
        assert.equal(read.statusCode, 200, read.payload);
        assert.deepEqual(read.json().target_environment, { software: "openharmony", version: "2.0" },
          "项目详情必须带出默认目标环境，供创建页显示沿用");
        assert.deepEqual(await createWith(projectId, {}),
          { software: "openharmony", version: "2.0" }, "未声明时应沿用项目默认环境");
        assert.deepEqual(await createWith(projectId, { environment: { software: "openharmony", version: "1.0" } }),
          { software: "openharmony", version: "1.0" }, "显式声明必须优先于项目默认");

        // 非法形状在配置接口就被拒绝，脏值不可能被冻结进快照。
        const invalid = await setDefault(projectId, { software: 16 });
        assert.equal(invalid.statusCode, 400, invalid.payload);
        assert.deepEqual(await createWith(projectId, {}),
          { software: "openharmony", version: "2.0" }, "被拒绝的配置不得覆盖既有默认值");

        // 串联：项目默认后来改变，既有 Job 的冻结快照不得被改写；新任务取新默认。
        const createAndFrozen = async () => {
          const response = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
            payload: { title: "默认改变前后对照", content: "验证项目默认变化不会改写既有快照。" } });
          assert.equal(response.statusCode, 201, response.payload);
          const created = response.json();
          const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${created.job.id}`;
          return { jobId: String(created.job.id), environment: job.agent_snapshot_json.environment };
        };
        const beforeDefaultChange = await createAndFrozen();
        assert.deepEqual(beforeDefaultChange.environment,
          { software: "openharmony", version: "2.0" }, "默认改变前创建的任务应冻结 2.0");
        const updated = await setDefault(projectId, { software: "openharmony", version: "1.0" });
        assert.equal(updated.statusCode, 200, updated.payload);
        const [oldJob] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${beforeDefaultChange.jobId}`;
        assert.deepEqual(oldJob.agent_snapshot_json.environment,
          { software: "openharmony", version: "2.0" }, "改项目默认不得改写既有 Job 的冻结快照");
        assert.deepEqual(await createWith(projectId, {}),
          { software: "openharmony", version: "1.0" }, "默认改变后创建的任务应取新默认");

        // 显式清除后回到"未声明"，判定侧仍应是未证实。
        const cleared = await setDefault(projectId, null);
        assert.equal(cleared.statusCode, 200, cleared.payload);
        const readCleared = await app.inject({ method: "GET", url: `/projects/${projectId}`, headers });
        assert.equal(readCleared.json().target_environment, null, "清除后读侧必须回到未声明");
        assert.equal(await createWith(projectId, {}), undefined, "清除默认环境后必须按未声明处理");

        // 只让默认环境读取失败：不改表结构、不动权限，路由与其余检查保持真实。
        const [canvasBefore] = await sql`SELECT count(*)::int AS n FROM canvases WHERE project_id = ${projectId}`;
        const [jobsBeforeSeam] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId} AND canvas_id IS NOT NULL`;
        setProjectEnvironmentReaderForTests(async () => ({ state: "unavailable" }));
        try {
          const failed = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
            payload: { title: "读取失败（注入）", content: "默认环境读取失败时不得按未声明创建任务。" } });
          assert.equal(failed.statusCode, 503, failed.payload);
          assert.match(failed.payload, /project_environment_unavailable/u, "读取失败必须给出稳定错误码");
        } finally {
          setProjectEnvironmentReaderForTests(null);
        }
        const [canvasAfter] = await sql`SELECT count(*)::int AS n FROM canvases WHERE project_id = ${projectId}`;
        const [jobsAfterSeam] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId} AND canvas_id IS NOT NULL`;
        assert.equal(Number(canvasAfter.n), Number(canvasBefore.n), "读取失败不得新增 Canvas");
        assert.equal(Number(jobsAfterSeam.n), Number(jobsBeforeSeam.n), "读取失败不得新增 Job");

        // 读取失败必须 fail closed：临时让 config_json 读不到，断言 503 而不是按未声明创建。
        const [jobsBefore] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId} AND canvas_id IS NOT NULL`;
        await sql`ALTER TABLE projects RENAME COLUMN config_json TO config_json_probe_hidden`;
        try {
          const blocked = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`, headers,
            payload: { title: "读取失败", content: "项目默认环境读不到时不得按未声明创建任务。" } });
          // 列改名会让所有读 config_json 的路径一起失败，先撞上的可能是运行配置解析
          // （409 SNAPSHOT_STALE）。核心断言是「读取失败必须明确拒绝、绝不静默按未声明创建」。
          assert.notEqual(blocked.statusCode, 201, blocked.payload);
          assert.match(blocked.payload, /project_environment_unavailable|SNAPSHOT_STALE/u,
            "读取失败必须给出稳定错误码，不能当未声明继续");
          const [jobsAfter] = await sql`SELECT count(*)::int AS n FROM jobs WHERE project_id = ${projectId} AND canvas_id IS NOT NULL`;
          assert.equal(Number(jobsAfter.n), Number(jobsBefore.n), "读取失败不得留下任务");
        } finally {
          await sql`ALTER TABLE projects RENAME COLUMN config_json_probe_hidden TO config_json`;
        }

        const bareProjectId = randomUUID();
        await sql`INSERT INTO projects (id, name, config_json)
          VALUES (${bareProjectId}, ${`bare-${bareProjectId.slice(0, 8)}`}, ${sql.json({ enabled_credential_ids: [] })})`;
        // token 是按项目限定的，第二个项目必须用它自己的 token，否则会 403 PROJECT_MISMATCH。
        const bareToken = generateToken();
        await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
          VALUES ('bare writer', ${bareProjectId}, ${bareToken.prefix}, ${bareToken.hash},
            ${["projects:read", "projects:write", "tasks:read", "tasks:write"]})`;
        assert.equal(await createWith(bareProjectId, {}, { authorization: `Bearer ${bareToken.plaintext}` }), undefined,
          "项目未配置默认环境时保持未声明，判定侧仍是未证实");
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

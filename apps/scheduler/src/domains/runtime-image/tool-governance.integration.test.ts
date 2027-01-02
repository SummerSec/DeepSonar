import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { SupportToolRequestResponse, type RuntimeImageToolRequestsResponse } from "@deepsonar/shared-types";
import { ControlInputError } from "../../control-input.js";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("runtime image tool observability and requests integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("#2090 HTTP 认同幂等，已合并需求按原票归属统计，项目令牌仅见本项目参与的条目", async (t) => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    process.env.DEEPSONAR_AUTH_REQUIRED = "true";
    const { migrate, sql } = await import("../../db.js");
    const { default: Fastify } = await import("fastify");
    const { authHook, generateToken } = await import("../../auth.js");
    const { registerRuntimeImageToolGovernanceRoutes } = await import("./tool-governance-routes.js");
    const { executeAgentSubmitRuntimeToolRequest } = await import("./tool-requests.js");
    await migrate();
    const app = Fastify();
    app.addHook("onRequest", authHook);
    registerRuntimeImageToolGovernanceRoutes(app);

    const projectA = randomUUID(), projectB = randomUUID();
    const jobA = randomUUID(), jobA2 = randomUUID(), jobB = randomUUID();
    const imageKey = `deepsonar-tools-${randomUUID()}`;
    const platformToken = generateToken(), projectToken = generateToken();
    const headers = { authorization: `Bearer ${platformToken.plaintext}` };
    const projectHeaders = { authorization: `Bearer ${projectToken.plaintext}` };
    const base = "/runtime-images/tool-requests";
    const list = async (auth: typeof headers, status?: "merged" | "open", search?: string) => {
      const query = new URLSearchParams({ target_image_key: imageKey });
      if (status) query.set("status", status);
      if (search) query.set("search", search);
      const res = await app.inject({ method: "GET", headers: auth, url: `${base}?${query}` });
      assert.equal(res.statusCode, 200, res.payload);
      return res.json<RuntimeImageToolRequestsResponse>();
    };
    const support = async (id: string) => {
      const res = await app.inject({ method: "POST", headers, url: `${base}/${id}/support`, payload: { reason: "人工理由" } });
      assert.equal(res.statusCode, 200, res.payload);
      return SupportToolRequestResponse.parse(res.json());
    };
    const merge = async (id: string, parentId: string) => {
      const res = await app.inject({
        method: "POST", headers, url: `${base}/${id}/review`, payload: { status: "merged", merged_into_id: parentId },
      });
      assert.equal(res.statusCode, 200, res.payload);
    };
    const submit = (projectId: string, jobId: string, toolName: string, reason: string, source = `来源-${projectId}`) =>
      executeAgentSubmitRuntimeToolRequest(sql, {
        projectId, jobId, attemptId: null, frozenImageKey: imageKey, frozenImageVersionId: null,
        idempotencyKey: randomUUID(), rawInput: { tool_name: toolName, reason, suggested_source: source },
      });
    try {
      await sql`INSERT INTO projects (id, name) VALUES (${projectA}, '项目 A'), (${projectB}, '项目 B')`;
      await sql`INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json) VALUES
        (${jobA}, ${projectA}, 'explore', 'succeeded', '{}'), (${jobA2}, ${projectA}, 'explore', 'succeeded', '{}'),
        (${jobB}, ${projectB}, 'explore', 'succeeded', '{}')`;
      await sql`INSERT INTO runtime_images (image_key, name, publisher, source_kind, official, enabled)
        VALUES (${imageKey}, '测试镜像', 'SummerSec', 'official', true, true)`;
      await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes) VALUES
        ('维护者', NULL, ${platformToken.prefix}, ${platformToken.hash}, ARRAY['images:read', 'images:manage', 'images:approve']),
        ('项目 A', ${projectA}, ${projectToken.prefix}, ${projectToken.hash}, ARRAY['images:read'])`;
      const parent = await submit(projectA, jobA2, "parent", "父需求理由");
      const shared = await submit(projectB, jobB, "shared", "项目 B 的理由");
      await submit(projectA, jobA, "shared", "项目 A 的理由");
      const other = await submit(projectB, jobB, "only-b", "项目 B 独有");

      const original = await support(shared.request_id);
      assert.deepEqual(original, {
        action: "supported", request_id: shared.request_id, support_job_count: 2, support_project_count: 2, human_support_count: 1,
      });
      await t.test("合并前重复认同不改变更新时间", async () => {
        const updated = async () => {
          const [row] = await sql`SELECT updated_at::text FROM runtime_image_tool_requests WHERE id = ${shared.request_id}`;
          return row.updated_at;
        };
        const before = await updated();
        assert.deepEqual(await support(shared.request_id), { ...original, action: "already_supported" });
        assert.equal(await updated(), before);
      });
      for (const child of [shared, other]) await merge(child.request_id, parent.request_id);

      const merged = await list(headers, "merged");
      assert.equal(merged.scope, "global");
      assert.equal(merged.items.length, 2);
      const first = merged.items.find((item) => item.id === shared.request_id);
      const second = merged.items.find((item) => item.id === other.request_id);
      assert.ok(first && second);
      assert.partialDeepStrictEqual(first, {
        merged_into_id: parent.request_id, support_job_count: 2, support_project_count: 2, human_support_count: 1,
        total_support_count: 3, current_actor_supported: true,
      });
      assert.equal(first.suggested_source, `来源-${projectB}`);
      assert.deepEqual(first.recent_reasons.map((r) => r.reason).sort(), ["人工理由", "项目 A 的理由", "项目 B 的理由"]);
      assert.equal(second.total_support_count, 1);
      assert.deepEqual(second.recent_reasons.map((r) => r.reason), ["项目 B 独有"]);

      const scopedMerged = await list(projectHeaders, "merged");
      assert.equal(scopedMerged.project_id, projectA);
      assert.equal(scopedMerged.summary.total_count, 1);
      assert.deepEqual(scopedMerged.items.map((item) => item.id), [shared.request_id]);
      assert.partialDeepStrictEqual(scopedMerged.items[0], {
        support_job_count: 1, support_project_count: 1, human_support_count: 0, total_support_count: 1,
      });
      assert.equal(scopedMerged.items[0].suggested_source, `来源-${projectA}`);
      assert.deepEqual(scopedMerged.items[0].recent_reasons.map((r) => r.reason), ["项目 A 的理由"]);
      for (const hidden of [projectB, jobB, other.request_id, "only-b", "项目 B", "人工理由"]) {
        assert.ok(!JSON.stringify(scopedMerged).includes(hidden));
      }
      assert.deepEqual((await list(projectHeaders, "merged", projectB)).items, []);

      // 同一任务认同两个子需求，父需求只计一次，但保留两条理由。
      const all = await list(headers);
      assert.equal(all.items.length, 1);
      assert.partialDeepStrictEqual(all.items[0], {
        id: parent.request_id, merged_children_count: 2, support_job_count: 3, support_project_count: 2,
        human_support_count: 1, total_support_count: 4,
      });
      assert.equal(all.items[0].recent_reasons.length, 5);
      const own = await list(projectHeaders, "open");
      assert.partialDeepStrictEqual(own.items[0], {
        id: parent.request_id, merged_children_count: 1, support_job_count: 2, support_project_count: 1, human_support_count: 0,
      });
      assert.deepEqual(own.items[0].recent_reasons.map((r) => r.reason).sort(), ["父需求理由", "项目 A 的理由"]);

      await t.test("子需求已有认同时，父、子入口均不重复写票、理由或新增认同审计", async () => {
        for (const id of [parent.request_id, shared.request_id]) {
          assert.deepEqual(await support(id), {
            action: "already_supported", request_id: parent.request_id, support_job_count: 3, support_project_count: 2, human_support_count: 1,
          });
        }
        const votes = await sql`SELECT v.request_id FROM runtime_image_tool_request_votes v
          JOIN runtime_image_tool_requests r ON r.id = v.request_id
          WHERE r.target_image_key = ${imageKey} AND v.voter_kind = 'human'`;
        assert.deepEqual(votes.map((v) => v.request_id), [shared.request_id]);
        const audits = await sql`SELECT resource_id, after_json->>'action' AS outcome FROM audit_logs
          WHERE action = 'runtime_image.tool_request_supported' AND resource_id IN (${shared.request_id}, ${parent.request_id})`;
        assert.deepEqual([...audits], [{ resource_id: shared.request_id, outcome: "supported" }]);
        assert.deepEqual((await list(headers)).items, all.items);
      });

      await t.test("只认同子需求的项目可从父需求查看和搜索本项目来源，父需求直接来源优先", async () => {
        const target = await submit(projectB, jobB, "source-parent", "项目 B 创建父需求", "乙的私有来源");
        const child = await submit(projectA, jobA, "source-child", "项目 A 提交子需求", "甲的子来源");
        await merge(child.request_id, target.request_id);
        for (const status of [undefined, "open"] as const) {
          const visible = (await list(projectHeaders, status)).items.find((item) => item.id === target.request_id);
          assert.equal(visible?.suggested_source, "甲的子来源");
          assert.deepEqual((await list(projectHeaders, status, "甲的子来源")).items, [visible]);
          assert.deepEqual((await list(projectHeaders, status, "乙的私有来源")).items, []);
        }
        await submit(projectA, jobA2, "source-parent", "项目 A 认同父需求", "甲的父来源");
        assert.equal((await list(projectHeaders, "open", "甲的父来源")).items[0]?.id, target.request_id);
        assert.equal((await list(projectHeaders, "merged", "甲的子来源")).items[0]?.id, child.request_id);
      });

      await t.test("等待认同行锁期间发生合并，重新锁定父需求并识别已有的认同", async () => {
        const pending = await submit(projectA, jobA, "locking-child", "等待合并的需求");
        const { response } = await sql.begin(async (tx) => {
          await tx`UPDATE runtime_image_tool_requests SET status = 'merged', merged_into_id = ${parent.request_id}
            WHERE id = ${pending.request_id}`;
          const response = support(pending.request_id);
          const deadline = Date.now() + 5_000;
          for (;;) {
            const blocked = await tx`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
            if (blocked.length) return { response };
            assert.ok(Date.now() < deadline, "认同请求未等待正在合并的需求行");
          }
        });
        assert.deepEqual(await response, {
          action: "already_supported", request_id: parent.request_id, support_job_count: 3, support_project_count: 2, human_support_count: 1,
        });
      });
    } finally {
      await app.close();
      await sql`DELETE FROM api_tokens WHERE token_prefix IN (${platformToken.prefix}, ${projectToken.prefix})`;
      await sql`DELETE FROM runtime_images WHERE image_key = ${imageKey}`;
      await sql`DELETE FROM jobs WHERE id IN (${jobA}, ${jobA2}, ${jobB})`;
      await deleteProjectsLeavingAuditShells(sql, [projectA, projectB]);
    }
  });

  test("observability 5 states, RepairFeedback loop, upvote dedup, privacy isolation and non-mutating review", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const { createRuntimeImageToolUsageObserver } = await import("./tool-usage-observer.js");
    const { queryRuntimeImageToolsObservability } = await import("./tool-observability.js");
    const {
      executeAgentSubmitRuntimeToolRequest,
      listRuntimeImageToolRequests,
      reviewRuntimeImageToolRequest,
    } = await import("./tool-requests.js");
    await migrate();

    const suffix = randomUUID().slice(0, 8);
    const projectA = randomUUID();
    const projectB = randomUUID();
    const canvasA = randomUUID();
    const canvasB = randomUUID();
    const jobA1 = randomUUID();
    const jobA2 = randomUUID();
    const jobB1 = randomUUID();
    const attemptA1 = randomUUID();
    const attemptA2 = randomUUID();
    const imageId = randomUUID();
    const imageKey = `deepsonar-toolgov-${suffix}`;
    const versionId = randomUUID();
    const digest = `sha256:${"c".repeat(64)}`;
    let reqIdA = "";

    try {
      await sql`
        INSERT INTO projects (id, name, description)
        VALUES
          (${projectA}, ${`ToolGov A ${suffix}`}, 'fixture'),
          (${projectB}, ${`ToolGov B ${suffix}`}, 'fixture')
      `;
      await sql`
        INSERT INTO canvases (id, project_id, title)
        VALUES
          (${canvasA}, ${projectA}, 'Canvas A'),
          (${canvasB}, ${projectB}, 'Canvas B')
      `;
      await sql`
        INSERT INTO runtime_images (id, image_key, name, description, publisher, source_kind, official, enabled)
        VALUES (${imageId}, ${imageKey}, 'ToolGov Fixture', 'fixture', 'SummerSec', 'official', true, true)
      `;
      await sql`
        INSERT INTO runtime_image_versions (
          id, runtime_image_id, version, image_ref, resolved_ref, digest,
          platforms_json, trust_status, tools_json, promoted_at
        ) VALUES (
          ${versionId}, ${imageId}, '1.0.0',
          ${`ghcr.io/summersec/${imageKey}@${digest}`},
          ${`ghcr.io/summersec/${imageKey}@${digest}`},
          ${digest},
          ${sql.json(["linux/amd64"] as never)},
          'trusted',
          ${sql.json([{ name: "jq", version: "1.7" }, { name: "ripgrep", version: "14.1.0" }] as never)},
          now()
        )
      `;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES
          (${jobA1}, ${projectA}, ${canvasA}, 'explore', 'succeeded', ${sql.json({ runtime_image: { runtime_image_id: imageId, runtime_image_version_id: versionId, image_key: imageKey } } as never)}),
          (${jobA2}, ${projectA}, ${canvasA}, 'explore', 'succeeded', ${sql.json({ runtime_image: { runtime_image_id: imageId, runtime_image_version_id: versionId, image_key: imageKey } } as never)}),
          (${jobB1}, ${projectB}, ${canvasB}, 'explore', 'succeeded', ${sql.json({ runtime_image: { runtime_image_id: imageId, runtime_image_version_id: versionId, image_key: imageKey } } as never)})
      `;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status)
        VALUES
          (${attemptA1}, ${jobA1}, 1, 'succeeded'),
          (${attemptA2}, ${jobA2}, 1, 'succeeded')
      `;

      // 1. uncollected before any observer flush
      const beforeObs = await queryRuntimeImageToolsObservability(sql, {}, { imageKey });
      const jqBefore = beforeObs.items.find((i) => i.tool_name === "jq");
      assert.ok(jqBefore);
      assert.equal(jqBefore.observation_status, "uncollected");
      assert.equal(jqBefore.invocation_count, null);
      assert.equal(jqBefore.used_jobs, null);

      // 2. flush observer on attemptA1 (uses jq only)
      const observerA1 = createRuntimeImageToolUsageObserver({
        db: sql,
        projectId: projectA,
        jobId: jobA1,
        attemptId: attemptA1,
        runtimeImageId: imageId,
        runtimeImageVersionId: versionId,
        imageKey,
        toolsManifestSha256: null,
        flushIntervalMs: 60_000,
      });
      observerA1.observeStreamEvent("bash", { command: "jq '.a' file.json" });
      await observerA1.flush();

      const partialObs = await queryRuntimeImageToolsObservability(sql, {}, { imageKey });
      assert.equal(partialObs.items.find((i) => i.tool_name === "jq")?.observation_status, "observed_used");
      assert.equal(partialObs.items.find((i) => i.tool_name === "jq")?.invocation_count, 1);
      assert.equal(partialObs.items.find((i) => i.tool_name === "ripgrep")?.observation_status, "partial_no_usage_observed");

      // #2091 一个项目只有两次运行。失真的第二次观测不能把 1/2 覆盖变成 2/2。
      const attempt = {
        jobId: jobA2, projectId: projectA, attemptId: attemptA2,
        runtimeImageId: imageId, runtimeImageVersionId: versionId, imageKey, flushIntervalMs: 60_000,
      };
      const assertGap = async () => {
        const obs = await queryRuntimeImageToolsObservability(sql, { projectId: projectA }, { imageKey });
        assert.equal(obs.summary.total_jobs, 2);
        assert.equal(obs.summary.observed_jobs, 1);
        assert.equal(obs.items.find(i => i.tool_name === "ripgrep")?.observation_status, "partial_no_usage_observed");
      };
      const offline = createRuntimeImageToolUsageObserver({
        ...attempt,
        db: new Proxy(sql, { apply() { throw new Error("synthetic manifest failure"); } }),
      });
      offline.observeStreamEvent("bash", { command: "jq" });
      await offline.flush();
      await assertGap();

      const overflow = createRuntimeImageToolUsageObserver({ ...attempt, db: sql });
      for (let i = 0; i < 300; i++) overflow.observeStreamEvent("bash", { command: "echo" });
      await Promise.all([overflow.flush(), overflow.flush()]);
      await assertGap();

      // 在真实事务内仅让第二条明细失败。第一条必须回滚，下一次刷新可补齐且不重复。
      let inserts = 0;
      const interrupted = createRuntimeImageToolUsageObserver({
        ...attempt,
        db: new Proxy(sql, {
          get(target, key, receiver) {
            if (key !== "begin") return Reflect.get(target, key, receiver);
            return (write: (tx: typeof sql) => Promise<void>) => sql.begin(async tx => {
              await write(new Proxy(tx, {
                apply(query, context, args) {
                  if (args[0].join("").includes("INSERT INTO runtime_image_tool_usages") && ++inserts === 2) {
                    throw new Error("synthetic usage write failure");
                  }
                  return Reflect.apply(query, context, args);
                },
              }) as unknown as typeof sql);
            });
          },
        }),
      });
      interrupted.observeStreamEvent("bash", { command: "jq" });
      interrupted.observeStreamEvent("bash", { command: "rg" });
      await interrupted.flush();
      assert.equal(inserts, 2);
      assert.equal((await sql`SELECT 1 FROM runtime_image_tool_usages WHERE attempt_id = ${attemptA2}`).length, 0);
      await assertGap();
      interrupted.observeStreamEvent("bash", { command: "jq" });
      await Promise.all([interrupted.flush(), interrupted.flush()]);
      const [recovered] = await sql`
        SELECT shell_commands_seen, matched_tool_invocations
        FROM runtime_image_tool_usage_runs WHERE attempt_id = ${attemptA2}`;
      assert.equal(recovered.shell_commands_seen, 3);
      assert.equal(recovered.matched_tool_invocations, 3);
      const counts = await sql`
        SELECT tool_name, invocation_count FROM runtime_image_tool_usages WHERE attempt_id = ${attemptA2} ORDER BY tool_name`;
      assert.deepEqual(counts.map(row => [row.tool_name, row.invocation_count]), [["jq", 2], ["ripgrep", 1]]);

      // 3. Control API RepairFeedback reject -> fix -> accept loop
      await assert.rejects(
        () =>
          executeAgentSubmitRuntimeToolRequest(sql, {
            projectId: projectA,
            jobId: jobA1,
            attemptId: attemptA1,
            frozenImageKey: imageKey,
            frozenImageVersionId: versionId,
            idempotencyKey: "bad-key",
            rawInput: { tool_name: "python-docx", reason: "短" },
          }),
        (err: unknown) => err instanceof ControlInputError && err.retryable === true,
      );

      const first = await executeAgentSubmitRuntimeToolRequest(sql, {
        projectId: projectA,
        jobId: jobA1,
        attemptId: attemptA1,
        frozenImageKey: imageKey,
        frozenImageVersionId: versionId,
        idempotencyKey: "ok-1",
        rawInput: { tool_name: "Python_Docx", tool_kind: "python_package", reason: "项目A私有理由：解析 docx 报告" },
      });
      reqIdA = first.request_id;
      assert.equal(first.action, "created");
      assert.equal(first.support_job_count, 1);

      // Same job dedup
      const dup = await executeAgentSubmitRuntimeToolRequest(sql, {
        projectId: projectA,
        jobId: jobA1,
        attemptId: attemptA1,
        frozenImageKey: imageKey,
        frozenImageVersionId: versionId,
        idempotencyKey: "ok-2",
        rawInput: { tool_name: "python-docx", tool_kind: "python_package", reason: "重复提报" },
      });
      assert.equal(dup.action, "already_supported");
      assert.equal(dup.support_job_count, 1);

      // Cross-project upvote merges and stays isolated
      const second = await executeAgentSubmitRuntimeToolRequest(sql, {
        projectId: projectB,
        jobId: jobB1,
        attemptId: null,
        frozenImageKey: imageKey,
        frozenImageVersionId: versionId,
        idempotencyKey: "ok-3",
        rawInput: { tool_name: "python docx", tool_kind: "python_package", reason: "项目B私有理由：生成证据摘要" },
      });
      assert.equal(second.action, "supported");
      assert.equal(second.request_id, reqIdA);
      assert.equal(second.support_job_count, 2);
      assert.equal(second.support_project_count, 2);

      // Project A scoped list only sees Project A's own counts and reasons (no cross-project leakage)
      const scopedListA = await listRuntimeImageToolRequests(sql, { projectId: projectA }, { targetImageKey: imageKey });
      assert.equal(scopedListA.items.length, 1);
      const itemA = scopedListA.items[0]!;
      assert.equal(itemA.support_job_count, 1);
      assert.equal(itemA.support_project_count, 1);
      assert.equal(itemA.recent_reasons.some((r) => r.reason.includes("项目B私有理由")), false);
      assert.equal(itemA.recent_reasons.some((r) => r.job_id === jobB1), false);

      // Platform-level global list aggregates deduplicated votes across both projects
      const globalList = await listRuntimeImageToolRequests(sql, {}, { targetImageKey: imageKey });
      assert.equal(globalList.items.length, 1);
      assert.equal(globalList.items[0]?.support_job_count, 2);
      assert.equal(globalList.items[0]?.support_project_count, 2);

      // Review decision never mutates runtime_images or runtime_image_versions
      const [imgBefore] = await sql`SELECT updated_at, enabled FROM runtime_images WHERE id = ${imageId}`;
      const [verBefore] = await sql`SELECT trust_status, tools_json FROM runtime_image_versions WHERE id = ${versionId}`;

      const reviewed = await reviewRuntimeImageToolRequest(
        sql,
        { actor: { type: "user", name: "admin-test" }, ip: "127.0.0.1", headers: {} } as never,
        reqIdA,
        { status: "planned", decision_reason: "纳入下个迭代评审" },
      );
      assert.equal(reviewed.status, "planned");
      assert.equal(reviewed.reviewed_by, "admin-test");

      const [imgAfter] = await sql`SELECT updated_at, enabled FROM runtime_images WHERE id = ${imageId}`;
      const [verAfter] = await sql`SELECT trust_status, tools_json FROM runtime_image_versions WHERE id = ${versionId}`;
      assert.equal(imgAfter?.enabled, imgBefore?.enabled);
      assert.equal(verAfter?.trust_status, verBefore?.trust_status);
      assert.deepEqual(verAfter?.tools_json, verBefore?.tools_json);
    } finally {
      await sql`DELETE FROM runtime_image_tool_requests WHERE target_image_key = ${imageKey}`;
      await sql`DELETE FROM jobs WHERE id IN (${jobA1}, ${jobA2}, ${jobB1})`;
      await sql`DELETE FROM canvases WHERE id IN (${canvasA}, ${canvasB})`;
      await sql`DELETE FROM runtime_images WHERE id = ${imageId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectA, projectB]);
    }
  });

  test("#2008 observability defaults strictly to latest trusted version and uses jobs_runtime_image_version_idx", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const { createRuntimeImageToolUsageObserver } = await import("./tool-usage-observer.js");
    const { queryRuntimeImageToolsObservability } = await import("./tool-observability.js");
    await migrate();

    const suffix = randomUUID().slice(0, 8);
    const projectId = randomUUID();
    const canvasId = randomUUID();
    const imageId = randomUUID();
    const imageKey = `deepsonar-latest-${suffix}`;
    const oldVersionId = randomUUID();
    const newVersionId = randomUUID();
    const oldJobId = randomUUID();
    const newJobId = randomUUID();
    const oldAttemptId = randomUUID();
    const newAttemptId = randomUUID();
    const digestOld = `sha256:${"1".repeat(64)}`;
    const digestNew = `sha256:${"2".repeat(64)}`;

    try {
      await sql`INSERT INTO projects (id, name, description) VALUES (${projectId}, ${`ObsLatest ${suffix}`}, 'fixture')`;
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'Canvas')`;
      await sql`
        INSERT INTO runtime_images (id, image_key, name, description, publisher, source_kind, official, enabled)
        VALUES (${imageId}, ${imageKey}, 'ObsLatest Fixture', 'fixture', 'SummerSec', 'official', true, true)
      `;
      await sql`
        INSERT INTO runtime_image_versions (
          id, runtime_image_id, version, image_ref, resolved_ref, digest,
          platforms_json, trust_status, tools_json, promoted_at
        ) VALUES
          (
            ${oldVersionId}, ${imageId}, '1.0.0',
            ${`ghcr.io/summersec/${imageKey}@${digestOld}`},
            ${`ghcr.io/summersec/${imageKey}@${digestOld}`},
            ${digestOld}, ${sql.json(["linux/amd64"] as never)}, 'trusted',
            ${sql.json([{ name: "curl", version: "8.0" }] as never)},
            now() - interval '2 days'
          ),
          (
            ${newVersionId}, ${imageId}, '2.0.0',
            ${`ghcr.io/summersec/${imageKey}@${digestNew}`},
            ${`ghcr.io/summersec/${imageKey}@${digestNew}`},
            ${digestNew}, ${sql.json(["linux/amd64"] as never)}, 'trusted',
            ${sql.json([{ name: "jq", version: "1.7" }] as never)},
            now()
          )
      `;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES
          (${oldJobId}, ${projectId}, ${canvasId}, 'explore', 'succeeded', ${sql.json({ runtime_image: { runtime_image_id: imageId, runtime_image_version_id: oldVersionId, image_key: imageKey } } as never)}),
          (${newJobId}, ${projectId}, ${canvasId}, 'explore', 'succeeded', ${sql.json({ runtime_image: { runtime_image_id: imageId, runtime_image_version_id: newVersionId, image_key: imageKey } } as never)})
      `;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status)
        VALUES
          (${oldAttemptId}, ${oldJobId}, 1, 'succeeded'),
          (${newAttemptId}, ${newJobId}, 1, 'succeeded')
      `;
      const oldObserver = createRuntimeImageToolUsageObserver({
        db: sql,
        projectId,
        jobId: oldJobId,
        attemptId: oldAttemptId,
        runtimeImageId: imageId,
        runtimeImageVersionId: oldVersionId,
        imageKey,
        toolsManifestSha256: null,
        flushIntervalMs: 60_000,
      });
      oldObserver.observeStreamEvent("bash", { command: "curl http://127.0.0.1" });
      await oldObserver.flush();

      const newObserver = createRuntimeImageToolUsageObserver({
        db: sql,
        projectId,
        jobId: newJobId,
        attemptId: newAttemptId,
        runtimeImageId: imageId,
        runtimeImageVersionId: newVersionId,
        imageKey,
        toolsManifestSha256: null,
        flushIntervalMs: 60_000,
      });
      newObserver.observeStreamEvent("bash", { command: "jq '.' file.json" });
      await newObserver.flush();

      // 默认 includeHistorical=false 严格仅返回最新可信版本，不混入旧版本与旧版本 total_jobs。
      const latestOnly = await queryRuntimeImageToolsObservability(sql, {}, { imageKey });
      assert.deepEqual(latestOnly.versions.map((v) => v.runtime_image_version_id), [newVersionId]);
      assert.equal(latestOnly.versions[0]?.is_current_latest_trusted, true);
      assert.equal(latestOnly.summary.version_count, 1);
      assert.equal(latestOnly.summary.total_jobs, 1);
      assert.equal(latestOnly.summary.observed_jobs, 1);
      assert.equal(latestOnly.items.some((i) => i.runtime_image_version_id === oldVersionId), false);
      assert.equal(latestOnly.items.find((i) => i.tool_name === "jq")?.runtime_image_version_id, newVersionId);

      // 显式 includeHistorical=true 返回两个版本。
      const withHistorical = await queryRuntimeImageToolsObservability(sql, {}, { imageKey, includeHistorical: true });
      assert.deepEqual(
        withHistorical.versions.map((v) => v.runtime_image_version_id).sort(),
        [oldVersionId, newVersionId].sort(),
      );
      assert.equal(withHistorical.summary.total_jobs, 2);

      // 显式指定旧版本 versionId 时返回旧版本，且 is_current_latest_trusted 仍为 false（先按可见范围排名再按 ID 筛选）。
      const explicitOld = await queryRuntimeImageToolsObservability(sql, {}, { imageKey, versionId: oldVersionId });
      assert.deepEqual(explicitOld.versions.map((v) => v.runtime_image_version_id), [oldVersionId]);
      assert.equal(explicitOld.versions[0]?.is_current_latest_trusted, false);
      assert.equal(explicitOld.summary.total_jobs, 1);

      // EXPLAIN 验证走 jobs_runtime_image_version_idx 索引扫描。
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL enable_seqscan = off");
        const explainRows = await tx`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT j.runtime_image_version_id AS version_id_text, count(*)::int AS total_jobs
          FROM jobs j
          WHERE j.runtime_image_version_id IS NOT NULL
            AND j.runtime_image_version_id = ANY(${[newVersionId]}::text[])
          GROUP BY j.runtime_image_version_id
        `;
        const planText = JSON.stringify(explainRows);
        assert.match(planText, /jobs_runtime_image_version_idx/);
      });
    } finally {
      await sql`DELETE FROM jobs WHERE id IN (${oldJobId}, ${newJobId})`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      await sql`DELETE FROM runtime_images WHERE id = ${imageId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
    }
  });

  after(async () => {
    const { sql } = await import("../../db.js");
    await sql.end({ timeout: 5 });
  });
}

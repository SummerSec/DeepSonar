import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { ControlInputError } from "../../control-input.js";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("runtime image tool observability and requests integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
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

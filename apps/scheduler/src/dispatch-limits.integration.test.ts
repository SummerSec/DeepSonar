import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("dispatcher claim integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("dispatcher claim enforces global/project caps and scans past an ineligible page", async (t) => {
    // This file intentionally has no static scheduler imports. The explicit
    // test URL must be installed before config.ts/db.ts are evaluated so a
    // local .env can never redirect the integration run to a default DB.
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    delete process.env.DEEPSONAR_DISPATCH_POLL_SEC; // 使用默认事件驱动配置，不启用兜底轮询。

    const { migrate, sql } = await import("./db.js");
    const { claimPendingJobs, dispatchOnce, drainInFlight } = await import("./dispatcher.js");
    await migrate();

    const projectIds = [randomUUID(), randomUUID()];
    const canvasIds = [`dispatch-limits-${randomUUID()}`, `dispatch-limits-${randomUUID()}`];
    type ProjectId = (typeof projectIds)[number];
    const credentialId = randomUUID();
    const jobIds: string[] = [];
    let databaseClosed = false;
    const rulesBefore = await sql`SELECT rules_json FROM global_settings WHERE id = 'global'`;
    const originalRules = rulesBefore[0]?.rules_json ?? {};

    const snapshot = {
      agent_cli: "pi",
      credential_provider: "anthropic",
      credential_id: credentialId,
      model: "dispatch-limits-test-model",
    };

    const insertJob = async (projectId: ProjectId, options: {
      snapshot?: typeof snapshot;
      status?: string;
      createdAt?: Date;
      priority?: number;
    } = {}): Promise<string> => {
      const id = randomUUID();
      await sql`
        INSERT INTO jobs (
          id, project_id, canvas_id, type, status, priority, agent_snapshot_json, created_at
        ) VALUES (
          ${id}, ${projectId}, ${canvasIds[projectIds.indexOf(projectId)]}, 'audit',
          ${options.status ?? "pending"}, ${options.priority ?? 0}, ${sql.json((options.snapshot ?? snapshot) as never)},
          ${options.createdAt ?? new Date()}
        )`;
      jobIds.push(id);
      return id;
    };

    const insertPendingBatch = async (
      projectId: ProjectId,
      count: number,
      firstCreatedAt: Date,
      options: { samePreciseCreatedAt?: boolean } = {},
    ): Promise<string[]> => {
      const ids = Array.from({ length: count }, () => randomUUID());
      const rows = ids.map((id, index) => {
        jobIds.push(id);
        const createdAt = options.samePreciseCreatedAt
          ? sql`statement_timestamp() - interval '120 seconds'`
          : sql`${new Date(firstCreatedAt.getTime() + index)}`;
        return sql`(
          ${id}, ${projectId}, ${canvasIds[projectIds.indexOf(projectId)]}, 'audit', 'pending', 0,
          ${sql.json(snapshot as never)}, ${createdAt}
        )`;
      });
      for (let offset = 0; offset < rows.length; offset += 100) {
        const batch = rows.slice(offset, offset + 100);
        let values = batch[0];
        for (const row of batch.slice(1)) values = sql`${values},${row}`;
        await sql`
          INSERT INTO jobs (
            id, project_id, canvas_id, type, status, priority, agent_snapshot_json, created_at
          ) VALUES ${values}`;
      }
      return ids;
    };

    const setRules = async (rules: Record<string, unknown>) => {
      await sql`
        UPDATE global_settings
        SET rules_json = ${sql.json(rules as never)}, updated_at = now()
        WHERE id = 'global'`;
    };

    const claimWithTimeout = async (timeoutMs: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const claim = claimPendingJobs();
      try {
        return await Promise.race([
          claim,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new Error(`claimPendingJobs exceeded ${timeoutMs}ms`));
            }, timeoutMs);
          }),
        ]);
      } catch (error) {
        if (timedOut) {
          // The pre-fix cursor loop never resolves; close the explicit test
          // pool so the timed-out transaction cannot keep the test process
          // alive or block cleanup. The rejection is observed to avoid an
          // unhandled promise after the connection closes.
          claim.catch(() => undefined);
          databaseClosed = true;
          await sql.end({ timeout: 1 }).catch(() => undefined);
        }
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      for (let index = 0; index < projectIds.length; index += 1) {
        await sql`
          INSERT INTO projects (id, name)
          VALUES (${projectIds[index]}, ${`dispatch-limits-${index}-${randomUUID()}`})`;
        await sql`
          INSERT INTO canvases (id, project_id, title)
          VALUES (${canvasIds[index]}, ${projectIds[index]}, ${`Dispatch limits ${index}`})`;
      }
      await sql`
        INSERT INTO credentials (
          id, name, kind, provider, ciphertext, nonce, auth_tag,
          public_metadata_json, fingerprint, last4
        ) VALUES (
          ${credentialId}, 'dispatch-limits-test', 'llm_provider', 'anthropic',
          'ciphertext', 'nonce', 'auth-tag', ${sql.json({ max_concurrent: 100 } as never)},
          ${`dispatch-limits-${credentialId}`}, 'test'
        )`;

      // Management HTTP writes and the normal SQL dispatcher share the null
      // contract. Synthetic Jobs only replace sandbox work, never claim.
      const app = (await import("fastify")).default();
      const { registerSettingsRoutes } = await import("./domains/settings/routes.js");
      registerSettingsRoutes(app);
      const { registerSystemRoutes } = await import("./domains/system/routes.js");
      registerSystemRoutes(app, {
        officialImageWarnings: () => [],
        openSandboxStatus: () => ({ level: "skipped", domain: "", checkedAt: null, error: null }),
      });
      try {
        const patch = async (url: string, rules: Record<string, unknown>) => {
          const response = await app.inject({ method: "PATCH", url, payload: { rules } });
          assert.equal(response.statusCode, 200, response.body);
          return response.json();
        };
        // #2076：按冻结协议统计占用，清空仅删除该协议，不改其他限额和在途任务。
        await setRules({ maxConcurrentByProvider: { openai: 0 } });
        const gatewayJob = await insertJob(projectIds[0], { status: "running", snapshot: { ...snapshot, credential_provider: "gateway" } });
        for (const gateway of [5, null]) {
          const saved = await patch("/global-settings", { maxConcurrentByProvider: { gateway } });
          const read = await app.inject({ method: "GET", url: "/global-settings" });
          assert.equal(read.statusCode, 200, read.body);
          const expected = gateway === null ? { openai: 0 } : { openai: 0, gateway };
          for (const settings of [saved, read.json()]) {
            assert.deepEqual(settings.rules.maxConcurrentByProvider, expected);
            assert.deepEqual(settings.effective_rules.maxConcurrentByProvider, expected);
            assert.equal(settings.active_by_provider.gateway, 1);
          }
        }
        await sql`DELETE FROM jobs WHERE id = ${gatewayJob}`;

        // 非空旧库三种存量状态验收：未存覆盖按默认 2 生效、已配正数保留、显式 null 保持不限。
        await setRules({});
        const legacyEmptyRead = await app.inject({ method: "GET", url: "/global-settings" });
        assert.equal(legacyEmptyRead.statusCode, 200, legacyEmptyRead.body);
        assert.equal(legacyEmptyRead.json().effective_rules.maxGlobalJobs, null);
        assert.equal(legacyEmptyRead.json().effective_rules.maxJobsPerProject, null);
        assert.equal(legacyEmptyRead.json().effective_rules.maxConcurrentProvisioning, 2);
        const legacyHealth = await app.inject({ method: "GET", url: "/health" });
        assert.deepEqual(legacyHealth.json().concurrency_limits, {
          maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: 2,
        });
        const defaultCapIds = await Promise.all(Array.from({ length: 3 }, () => insertJob(projectIds[0])));
        assert.equal((await claimPendingJobs()).filter(job => defaultCapIds.includes(job.id)).length, 2,
          "未落库覆盖的旧库按默认沙箱启动并发 2 领取");
        await sql`DELETE FROM jobs WHERE id = ANY(${defaultCapIds}::uuid[])`;

        await setRules({ maxConcurrentProvisioning: 4 });
        const legacyConfiguredRead = await app.inject({ method: "GET", url: "/global-settings" });
        assert.equal(legacyConfiguredRead.json().effective_rules.maxConcurrentProvisioning, 4);
        const configuredCapIds = await Promise.all(Array.from({ length: 5 }, () => insertJob(projectIds[0])));
        assert.equal((await claimPendingJobs()).filter(job => configuredCapIds.includes(job.id)).length, 4,
          "旧库显式正整数沙箱启动并发保持不变");
        await sql`DELETE FROM jobs WHERE id = ANY(${configuredCapIds}::uuid[])`;

        const unlimited = { maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: null };
        const saved = await patch("/global-settings", unlimited);
        for (const key of Object.keys(unlimited)) {
          assert.equal(saved.rules[key], null);
          assert.equal(saved.effective_rules[key], null);
        }
        const health = await app.inject({ method: "GET", url: "/health" });
        assert.equal(health.statusCode, 200, health.body);
        assert.deepEqual(health.json().concurrency_limits, unlimited);
        // #1260：/health 的咨询耗时视图在没有任何样本时只能给 null / 0，不得冒充延迟数字；
        // 有 11s / 27s 样本时在响应层给出 30s 桶近似与精确 over_15s；目标分位落入 +Inf 时显式报 overflow 且 bucket 为 null。
        assert.deepEqual(
          (health.json() as { gateway: unknown }).gateway,
          { allowance_p95_bucket_ms: null, allowance_p95_overflow: false, allowance_samples: 0, allowance_over_15s: null },
          "无样本时 /health 不得报出任何延迟数字",
        );
        const { observe } = await import("./metrics.js");
        observe("deepsonar_gateway_allowance_duration_seconds", 11, { result: "ok" });
        observe("deepsonar_gateway_allowance_duration_seconds", 27, { result: "ok" });
        const healthWithSamples = await app.inject({ method: "GET", url: "/health" });
        assert.equal(healthWithSamples.statusCode, 200, healthWithSamples.body);
        assert.deepEqual(
          (healthWithSamples.json() as { gateway: unknown }).gateway,
          { allowance_p95_bucket_ms: 30000, allowance_p95_overflow: false, allowance_samples: 2, allowance_over_15s: 1 },
          "11s 与 27s 样本在 /health 响应层应返回 30s 桶近似与精确的 over_15s=1",
        );
        for (let i = 0; i < 40; i += 1) {
          observe("deepsonar_gateway_allowance_duration_seconds", 400, { result: "ok" });
        }
        const healthOverflow = await app.inject({ method: "GET", url: "/health" });
        assert.equal(healthOverflow.statusCode, 200, healthOverflow.body);
        assert.deepEqual(
          (healthOverflow.json() as { gateway: unknown }).gateway,
          { allowance_p95_bucket_ms: null, allowance_p95_overflow: true, allowance_samples: 42, allowance_over_15s: 41 },
          "分位落入 +Inf 时 /health 响应层必须报 overflow=true 且 bucket_ms=null，不得用 300000 低报尾部",
        );
        for (const key of Object.keys(unlimited)) {
          const rejected = await app.inject({ method: "PATCH", url: "/global-settings", payload: { rules: { [key]: 0 } } });
          assert.equal(rejected.statusCode, 400, rejected.body);
        }
        const read = await app.inject({ method: "GET", url: "/global-settings" });
        for (const key of Object.keys(unlimited)) assert.equal(read.json().rules[key], null);
        await patch(`/projects/${projectIds[0]}/settings`, { maxConcurrentJobs: 3 });
        const ids = await Promise.all(Array.from({ length: 4 }, () => insertJob(projectIds[0])));
        const limited = await claimPendingJobs();
        assert.equal(limited.filter(job => ids.includes(job.id)).length, 3);
        await sql`DELETE FROM jobs WHERE id = ANY(${ids}::uuid[])`;
        const paused = await patch(`/projects/${projectIds[0]}/settings`, { maxConcurrentJobs: 0 });
        assert.equal(paused.effective_rules.maxConcurrentJobs, 0);
        const resumeIds = await Promise.all(Array.from({ length: 6 }, () => insertJob(projectIds[0])));
        assert.equal((await claimPendingJobs()).length, 0);
        const inherited = await patch(`/projects/${projectIds[0]}/settings`, { maxConcurrentJobs: null });
        assert.equal(inherited.effective_rules.maxConcurrentJobs, null);
        assert.equal((await claimPendingJobs()).filter(job => resumeIds.includes(job.id)).length, 6,
          "null removes both former per-project and provisioning defaults");
        await sql`DELETE FROM jobs WHERE id = ANY(${resumeIds}::uuid[])`;
        await patch("/global-settings", { ...unlimited, maxConcurrentProvisioning: 1 });
        const provisionIds = await Promise.all(Array.from({ length: 2 }, () => insertJob(projectIds[0])));
        assert.equal((await claimPendingJobs()).filter(job => provisionIds.includes(job.id)).length, 1);
        await patch("/global-settings", unlimited);
        assert.equal((await claimPendingJobs()).filter(job => provisionIds.includes(job.id)).length, 1);
        await sql`DELETE FROM jobs WHERE id = ANY(${provisionIds}::uuid[])`;
        await patch("/global-settings", { ...unlimited, maxConcurrentByAgentCli: { pi: 1 } });
        const cliIds = await Promise.all(Array.from({ length: 2 }, () => insertJob(projectIds[0])));
        assert.equal((await claimPendingJobs()).filter(job => cliIds.includes(job.id)).length, 1,
          "global unlimited still enforces CLI admission");
        await sql`DELETE FROM jobs WHERE id = ANY(${cliIds}::uuid[])`;
      } finally { await app.close(); }

      // Effective global=4: four pending jobs must be claimed by the real SQL
      // transaction, rather than merely accepted by the pure quota helpers.
      await setRules({
        maxGlobalJobs: 4,
        maxJobsPerProject: 4,
        maxConcurrentProvisioning: 4,
        maxConcurrentByAgentCli: { pi: 4 },
      });
      const firstIds = await Promise.all(Array.from({ length: 4 }, () => insertJob(projectIds[0])));
      const firstClaim = await claimPendingJobs();
      assert.deepEqual(new Set(firstClaim.map((job) => job.id)), new Set(firstIds));
      assert.equal(firstClaim.length, 4);
      const [firstStatus] = await sql`
        SELECT COUNT(*)::int AS count FROM jobs
        WHERE id = ANY(${firstIds}::uuid[]) AND status = 'claimed'`;
      assert.equal(Number(firstStatus.count), 4);

      // Project cap=2: with no active jobs left from the previous scenario,
      // only two of three same-project pending jobs may be claimed.
      await sql`DELETE FROM jobs WHERE id = ANY(${firstIds}::uuid[])`;
      await setRules({
        maxGlobalJobs: 4,
        maxJobsPerProject: 2,
        maxConcurrentProvisioning: 4,
        maxConcurrentByAgentCli: { pi: 4 },
      });
      const secondIds = await Promise.all(Array.from({ length: 3 }, () => insertJob(projectIds[0])));
      const secondClaim = await claimPendingJobs();
      assert.equal(secondClaim.length, 2);
      const [secondStatus] = await sql`
        SELECT COUNT(*)::int AS count FROM jobs
        WHERE id = ANY(${secondIds}::uuid[]) AND status = 'claimed'`;
      assert.equal(Number(secondStatus.count), 2);

      // Remove the first scenarios before creating the paging fixture so
      // their claimed/pending rows cannot consume the global or project caps.
      await sql`DELETE FROM jobs WHERE id = ANY(${secondIds}::uuid[])`;

      // One active head-project job makes 501 pending head rows ineligible
      // under project cap=1. The tail project is eligible and must still be
      // claimed after the dispatcher advances past the first LIMIT 500 page.
      await setRules({
        maxGlobalJobs: 3,
        maxJobsPerProject: 1,
        maxConcurrentProvisioning: 3,
        maxConcurrentByAgentCli: { pi: 4 },
      });
      await insertJob(projectIds[0], { status: "claimed" });
      const headIds = await insertPendingBatch(
        projectIds[0],
        501,
        new Date(Date.now() - 120_000),
        { samePreciseCreatedAt: true },
      );
      const tailId = await insertJob(projectIds[1], { createdAt: new Date(Date.now() + 120_000) });
      const pagedClaim = await claimPendingJobs();
      assert.equal(pagedClaim.length, 1);
      assert.equal(pagedClaim[0]?.id, tailId);
      const [headStatus] = await sql`
        SELECT COUNT(*)::int AS count FROM jobs
        WHERE id = ANY(${headIds}::uuid[]) AND status = 'claimed'`;
      assert.equal(Number(headStatus.count), 0);

      // The head project remains at its cap while one global slot is free.
      // This forces a second keyset scan over an entirely ineligible tail and
      // guards the timestamp+id cursor, including equal created_at values.
      const noEligibleClaim = await claimWithTimeout(2_000);
      assert.deepEqual(noEligibleClaim, []);

      // Provisioning admission 独立于活跃总量上限，同时统计 claimed 和
      // provisioning 行。槽位已满时 pending Job 保持不变，避免等待期间
      // 消耗 claimed_at 租约。
      await sql`DELETE FROM jobs WHERE id = ANY(${[...jobIds]}::uuid[])`;
      jobIds.length = 0;
      await setRules({
        maxGlobalJobs: 8,
        maxJobsPerProject: 8,
        maxConcurrentProvisioning: 2,
        maxConcurrentByAgentCli: { pi: 8 },
      });
      await insertJob(projectIds[0], { status: "claimed" });
      await insertJob(projectIds[0], { status: "provisioning" });
      const blockedPendingId = await insertJob(projectIds[0]);
      const blockedClaim = await claimPendingJobs();
      assert.deepEqual(blockedClaim, []);
      const [blockedStatus] = await sql`
        SELECT status, claimed_at FROM jobs WHERE id = ${blockedPendingId}`;
      assert.equal(blockedStatus.status, "pending");
      assert.equal(blockedStatus.claimed_at, null);

      await sql`DELETE FROM jobs WHERE id = ANY(${[...jobIds]}::uuid[])`;
      jobIds.length = 0;
      await setRules({
        maxGlobalJobs: 8,
        maxJobsPerProject: 4,
        maxConcurrentProvisioning: 8,
        maxConcurrentByAgentCli: { pi: 8 },
      });
      await sql`
        UPDATE projects
        SET config_json = ${sql.json({ rules: { maxConcurrentJobs: 1 } } as never)}
        WHERE id = ${projectIds[0]}`;
      const tightIds = await Promise.all(Array.from({ length: 3 }, () => insertJob(projectIds[0])));
      const inheritedIds = await Promise.all(Array.from({ length: 2 }, () => insertJob(projectIds[1])));
      const isolatedClaim = await claimPendingJobs();
      assert.equal(isolatedClaim.filter((job) => tightIds.includes(job.id)).length, 1);
      assert.equal(isolatedClaim.filter((job) => inheritedIds.includes(job.id)).length, 2);

      const { rulesForProject } = await import("./core.js");
      const tightRules = await rulesForProject(sql, projectIds[0]);
      const inheritedRules = await rulesForProject(sql, projectIds[1]);
      assert.equal(tightRules.maxJobsPerProject, 4);
      assert.equal(tightRules.maxConcurrentJobs, 1);
      assert.equal(tightRules.maxConcurrentJobsSource, "project");
      assert.equal(inheritedRules.maxConcurrentJobs, 4);
      assert.equal(inheritedRules.maxConcurrentJobsSource, "global");

      await sql`
        UPDATE projects
        SET config_json = ${sql.json({ rules: { maxConcurrentJobs: 0 } } as never)}
        WHERE id = ${projectIds[0]}`;
      const pausedId = await insertJob(projectIds[0]);
      const pausedClaim = await claimPendingJobs();
      assert.equal(pausedClaim.some((job) => job.id === pausedId), false);
      const [pausedStatus] = await sql`SELECT status FROM jobs WHERE id = ${pausedId}`;
      assert.equal(pausedStatus.status, "pending");
      const [stillRunning] = await sql`
        SELECT COUNT(*)::int AS count FROM jobs
        WHERE id = ANY(${tightIds}::uuid[]) AND status = 'claimed'`;
      assert.equal(Number(stillRunning.count), 1);

      await sql`UPDATE projects SET config_json = '{}'::jsonb WHERE id = ${projectIds[0]}`;
      const clearedClaim = await claimPendingJobs();
      assert.equal(clearedClaim.some((job) => job.id === pausedId), true);

      await sql`DELETE FROM jobs WHERE id = ANY(${jobIds}::uuid[])`;
      jobIds.length = 0;
      const { bindScheduleWake, unbindScheduleWake } = await import("./schedule-wake.js");
      // Old pending time is not execution time. Each quota gate retries without cancelling.
      for (const gate of ["provider", "credential", "model"] as const) {
        await setRules({ maxGlobalJobs: 8, maxJobsPerProject: 8, maxConcurrentProvisioning: 8,
          maxConcurrentByAgentCli: { pi: 8 },
          maxConcurrentByProvider: gate === "provider" ? { anthropic: 0 } : {} });
        await sql`UPDATE credentials SET public_metadata_json=${sql.json(gate === "credential"
          ? { max_concurrent: 0 } : gate === "model"
            ? { model_concurrency: { "dispatch-limits-test-model": 0 } } : {})} WHERE id=${credentialId}`;
        const pendingId = await insertJob(projectIds[0], { createdAt: new Date("2020-01-01T00:00:00Z") });
        const decision = { schema: "deepsonar.credential-selection/v1", reason: "capacity_wait",
          error_code: "provider_credential_all_at_capacity", selected_credential_id: credentialId };
        await sql`UPDATE jobs SET timeout_sec=1,
          agent_snapshot_json=agent_snapshot_json || ${sql.json({ credential_selection: decision })} WHERE id=${pendingId}`;
        const retries: Promise<unknown>[] = [];
        let awakened = false;
        let retryError: unknown;
        bindScheduleWake(() => {
          retries.push(claimPendingJobs().then(rows => {
            awakened ||= rows.some(row => row.id === pendingId);
          }).catch(error => { retryError = error; }));
        });
        try {
          assert.deepEqual(await claimPendingJobs(), [], `${gate} capacity blocks claim`);
          const [waiting] = await sql`SELECT status,started_at,claimed_at,agent_snapshot_json FROM jobs WHERE id=${pendingId}`;
          assert.equal(waiting.status, "pending");
          assert.equal(waiting.started_at, null);
          assert.equal(waiting.claimed_at, null);
          assert.deepEqual(waiting.agent_snapshot_json.credential_selection, decision);
          // No jobs UPDATE/NOTIFY: only the quota changes. The observed wait must re-read it.
          await setRules({ maxGlobalJobs: 8, maxJobsPerProject: 8, maxConcurrentProvisioning: 8 });
          await sql`UPDATE credentials SET public_metadata_json='{}'::jsonb WHERE id=${credentialId}`;
          const deadline = Date.now() + 8_000;
          while (!awakened && !retryError && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
          assert.ifError(retryError);
          assert.ok(awakened, `${gate} release wakes the old pending Job without a jobs notification`);
          const [claimed] = await sql`SELECT status,agent_snapshot_json FROM jobs WHERE id=${pendingId}`;
          assert.equal(claimed.status, "claimed");
          assert.deepEqual(claimed.agent_snapshot_json.credential_selection, decision, "claim preserves the historical observation");
        } finally {
          unbindScheduleWake();
          await Promise.all(retries);
          await sql`DELETE FROM jobs WHERE id=${pendingId}`;
        }
      }
      // Two independent claim calls serialize on the existing advisory lock.
      await setRules({ maxGlobalJobs: 8, maxJobsPerProject: 8, maxConcurrentProvisioning: 8,
        maxConcurrentByProvider: { anthropic: 1 } });
      const competingIds = await Promise.all([insertJob(projectIds[0]), insertJob(projectIds[1])]);
      const competingClaims = await Promise.all([claimPendingJobs(), claimPendingJobs()]);
      assert.equal(competingClaims.flat().length, 1, "Provider capacity cannot be oversubscribed by concurrent claimers");
      await sql`DELETE FROM jobs WHERE id=ANY(${competingIds}::uuid[])`;
      await setRules({ maxGlobalJobs: 8, maxJobsPerProject: 8, maxConcurrentProvisioning: 8 });
      for (const lockTarget of ["canvas", "job", "project"] as const) {
        const lockedId = await insertJob(projectIds[0]);
        const unrelatedId = await insertJob(projectIds[1]);
        let release!: () => void;
        let locked!: () => void;
        const holding = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { locked = resolve; });
        // Independent transaction: releasing a read-only row lock emits no jobs NOTIFY.
        const locker = sql.begin(async tx => {
          if (lockTarget === "canvas") await tx`SELECT id FROM canvases WHERE id=${canvasIds[0]} FOR UPDATE`;
          else if (lockTarget === "job") await tx`SELECT id FROM jobs WHERE id=${lockedId} FOR UPDATE`;
          else await tx`SELECT id FROM projects WHERE id=${projectIds[0]} FOR UPDATE`;
          locked();
          await holding;
        });
        const retries: Promise<unknown>[] = [];
        const automaticallyClaimed = new Set<string>();
        let retryError: unknown;
        bindScheduleWake(() => {
          retries.push(claimPendingJobs().then(rows => {
            for (const row of rows) automaticallyClaimed.add(row.id);
          }).catch(error => { retryError = error; }));
        });
        // 可选的 settled 句柄必须在 try 之前声明：外层 finally 也要等它收尾（评审 r3）。
        let firstSettled: Promise<void> | undefined;
        try {
          await ready;
          // 首次领取必须自己带超时：若回归后它反过来等这把锁，用例要明确报「一个项目持锁拖住
          // 另一个项目」，而不是一直挂到 CI 外层超时（评审 r1）。超时也走 finally 释放锁并等清理。
          // 保留首次领取的 Promise：Promise.race 超时并不会取消它，必须在释放锁后等它收尾，
          // 否则它可能在锁释放后继续写库，与下面的 DELETE / 关闭连接交错（评审 r2）。
          const firstClaim = claimPendingJobs();
          firstSettled = firstClaim.then(() => undefined, () => undefined);
          let claimTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            // 成功路径直接用 race 的结果断言，不必再等一次 firstClaim（评审 r3）。
            const first = await Promise.race([
              firstClaim,
              new Promise<never>((_, reject) => { claimTimer = setTimeout(() => reject(new Error(
                `${lockTarget} 行被外部事务持锁时，首次领取必须在超时前跳过该 Job（5s 内未返回）`)), 5_000); }),
            ]);
            assert.deepEqual(first.map(row => row.id), [unrelatedId], `${lockTarget} lock must not block another canvas`);
          } finally {
            if (claimTimer) clearTimeout(claimTimer);
          }
          release();
          await locker;
          const deadline = Date.now() + 3_000;
          while (!automaticallyClaimed.has(lockedId) && !retryError && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.ifError(retryError);
          assert.ok(automaticallyClaimed.has(lockedId), `${lockTarget} lock released without NOTIFY: skipped pending Job must wake automatically`);
          const [claimed] = await sql`SELECT status FROM jobs WHERE id=${lockedId}`;
          assert.equal(claimed.status, "claimed");
        } finally {
          release();
          await locker;
          unbindScheduleWake();
          await Promise.all(retries);
          if (firstSettled) await firstSettled;
          await sql`DELETE FROM jobs WHERE id = ANY(${[lockedId, unrelatedId]}::uuid[])`;
        }
      }
      // #1314 评审（12-02 03:00）：项目锁被他人持有 ⇒ 本轮不得领取该项目任务；释放后必须能领取且只建一个 Attempt。
      {
        const ownId = await insertJob(projectIds[0]);
        // 锁事务若在 locked() 之前失败，等待方必须立刻失败，而不是把 ready 等到 CI 超时。
        let lockerError: unknown = null;
        let release!: () => void;
        let locked!: () => void;
        const holding = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { locked = resolve; });
        const locker = sql.begin(async tx => {
          await tx`SELECT id FROM projects WHERE id=${projectIds[0]} FOR UPDATE`;
          locked();
          await holding;
        }).then(() => undefined, error => { lockerError = error; });
        try {
          const readyOrLocked = await Promise.race([
            ready.then(() => "ready" as const),
            (async () => {
              const deadline = Date.now() + 5_000;
              while (Date.now() < deadline) {
                if (lockerError !== null) throw lockerError;
                await new Promise(resolve => setTimeout(resolve, 20));
              }
              return "ready-timeout" as const;
            })(),
          ]);
          if (readyOrLocked === "ready-timeout" && lockerError !== null) throw lockerError;
          assert.equal(readyOrLocked, "ready", "持有项目锁的独立事务必须成功");
          // 领取必须跳过而不是等锁：给 claimPendingJobs() 5s 有界时钟，超时即判回归。
          const blocked = await Promise.race([
            claimPendingJobs(),
            new Promise<"claim-timeout">(resolve => setTimeout(() => resolve("claim-timeout"), 5_000)),
          ]);
          const blockedRows = blocked === "claim-timeout" ? null : blocked;
          assert.ok(blockedRows !== null, "项目锁被占用时领取必须跳过，而不是等到锁释放（回归）");
          assert.ok(!blockedRows.some((row) => row.id === ownId), "项目锁被他人持有时不得领取该项目任务");
          const [stillPending] = await sql`SELECT status FROM jobs WHERE id=${ownId}`;
          assert.equal(stillPending.status, "pending", "被项目锁挡住的 Job 必须保持 pending");
          const [whileLocked] = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${ownId}`;
          assert.equal(whileLocked.n, 0, "未领取的 Job 不得创建 Attempt");
          release();
          await locker;
          const claimed = await claimPendingJobs();
          assert.ok(claimed.some(row => row.id === ownId), "释放项目锁后必须能领取该项目任务");
          const [afterClaim] = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${ownId}`;
          assert.equal(afterClaim.n, 1, "领取后只能存在一个 Attempt");
        } finally {
          release();
          await locker;
          await sql`DELETE FROM jobs WHERE id=${ownId}`;
        }
      }
      await sql`DELETE FROM jobs WHERE id = ANY(${jobIds}::uuid[])`;
      const { runMultiCanvasDispatchFixture } = await import("./dispatch-multi-canvas.fixture.test.js");
      await runMultiCanvasDispatchFixture(sql, claimPendingJobs, credentialId);
      const { runDispatchFairnessFixture } = await import("./dispatch-fairness.fixture.js");
      await runDispatchFairnessFixture(sql, claimPendingJobs, credentialId);

      await setRules({ maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: null });
      await t.test("#2236 关闭轮询后管理面恢复自动领取，探针和部署检查一致", async (context) => {
        const { checkManagementClaimGate } = await import("./dispatch-opensandbox-health.fixture.js");
        const { deleteDispatchFixtureRows } = await import("./dispatch-create-circuit.fixture.js");
        const id = await insertJob(projectIds[0]);
        try {
          await checkManagementClaimGate(context, id);
        } finally {
          await deleteDispatchFixtureRows(sql, [id], []);
        }
      });
      await t.test("#2032 上传熔断冷却后单次探测，失败重新冷却，成功恢复真实认领", async () => {
        const { config } = await import("./config.js");
        const { refreshOpenSandboxServerStatus, resetOpenSandboxServerStatusForTests } = await import("./opensandbox-health.js");
        const {
          UPLOAD_CIRCUIT_COOLDOWN_MS, UPLOAD_CIRCUIT_JOBS_TO_TRIP, openSandboxUploadCircuitStatus,
          openSandboxUploadCircuitAllowsDispatch, isOpenSandboxUploadTrial,
          recordOpenSandboxJobOutcome, resetOpenSandboxUploadCircuitForTests, setOpenSandboxUploadCircuitTestHooks,
        } = await import("./opensandbox-upload-circuit.js");
        const runtime = { ...config.runtime };
        const id = await insertJob(projectIds[0]);
        const trialIds: string[] = [];
        const error = Object.assign(new Error("Upload failed (status=500)"), { statusCode: 500 });
        const trip = async () => {
          for (let i = 0; i < UPLOAD_CIRCUIT_JOBS_TO_TRIP; i++) {
            await recordOpenSandboxJobOutcome({ projectId: projectIds[0], canvasId: canvasIds[0], ok: false, error });
          }
          assert.equal(openSandboxUploadCircuitStatus().state, "open");
        };
        let now = 1_000_000;
        const probes: string[] = [];
        resetOpenSandboxUploadCircuitForTests();
        resetOpenSandboxServerStatusForTests();
        try {
          Object.assign(config.runtime, { agentMode: "real", provider: "opensandbox",
            openSandbox: { ...runtime.openSandbox, kubernetes: true, apiKey: randomUUID(), uploadProbeImage: "" } });
          await refreshOpenSandboxServerStatus(async () => {});
          setOpenSandboxUploadCircuitTestHooks({ now: () => now, autoRestart: false, uploadProbe: async () => {
            probes.push(openSandboxUploadCircuitStatus().state);
            if (probes.length === 1) throw error;
          } });
          await trip();
          now += UPLOAD_CIRCUIT_COOLDOWN_MS - 1;
          assert.deepEqual(await claimPendingJobs(), []);
          assert.equal(probes.length, 0);
          now += 2;
          assert.deepEqual(await claimPendingJobs(), []);
          assert.deepEqual(probes, ["half_open"]);
          assert.equal(openSandboxUploadCircuitStatus().state, "open");
          assert.equal(openSandboxUploadCircuitStatus().openedAt, new Date(now).toISOString());
          now += UPLOAD_CIRCUIT_COOLDOWN_MS - 1;
          assert.deepEqual(await claimPendingJobs(), []);
          assert.equal(probes.length, 1);
          assert.equal((await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${id}`)[0]?.n, 0);
          now += 1;
          const claims = await claimPendingJobs();
          assert.deepEqual(probes, ["half_open", "half_open"]);
          assert.equal(openSandboxUploadCircuitStatus().state, "closed");
          assert.deepEqual(claims.map(row => row.id), [id]);
          assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${id}`)[0]?.id, claims[0]?.attemptId);

          // 无探针镜像时，空扫描不占租约；提交失败必须归还事务中绑定的试派租约。
          await sql`DELETE FROM jobs WHERE id=${id}`;
          setOpenSandboxUploadCircuitTestHooks({ uploadProbe: null });
          await trip();
          now += UPLOAD_CIRCUIT_COOLDOWN_MS;
          assert.deepEqual(await claimPendingJobs(), []);
          assert.equal(openSandboxUploadCircuitAllowsDispatch(), true);
          trialIds.push(await insertJob(projectIds[0]), await insertJob(projectIds[0]));
          await sql`CREATE FUNCTION fail_upload_trial_commit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'upload_trial_commit_rollback'; END $$`;
          try {
            await sql`CREATE CONSTRAINT TRIGGER fail_upload_trial AFTER INSERT ON job_attempts
              DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_upload_trial_commit()`;
            await assert.rejects(claimPendingJobs(), /upload_trial_commit_rollback/);
          } finally {
            await sql`DROP TRIGGER IF EXISTS fail_upload_trial ON job_attempts`;
            await sql`DROP FUNCTION fail_upload_trial_commit()`;
          }
          assert.equal(openSandboxUploadCircuitAllowsDispatch(), true);
          assert.equal((await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=ANY(${trialIds}::uuid[])`)[0]?.n, 0);
          const trials = (await Promise.all([claimPendingJobs(), claimPendingJobs()])).flat();
          assert.equal(trials.length, 1);
          const [trial] = trials;
          assert.ok(trial && trialIds.includes(trial.id));
          assert.equal(isOpenSandboxUploadTrial(trial.attemptId), true);
          assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
          await sql`UPDATE jobs SET status='provisioning' WHERE id=${trial.id} AND status='claimed'`;
          const running = await sql`UPDATE jobs SET status='running' WHERE id=${trial.id} AND status='provisioning' RETURNING id`;
          assert.equal(running[0]?.id, trial.id);
          assert.deepEqual(await claimPendingJobs(), [], "试派进入 running 后仍独占租约");
          await recordOpenSandboxJobOutcome({ ok: true, attemptId: claims[0]?.attemptId });
          assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
          assert.deepEqual(await claimPendingJobs(), [], "旧任务成功不能放行第二个试派");
          await recordOpenSandboxJobOutcome({ ok: false, error, attemptId: trial.attemptId });
          assert.equal(openSandboxUploadCircuitStatus().state, "open");

          // 实际执行 dispatchOnce → runJob；已有取消请求的 Attempt 在入口直接返回，仍须释放租约。
          const cancelledId = trialIds.find(candidate => candidate !== trial.id);
          assert.ok(cancelledId);
          const { createAttempt, requestAttemptCancel } = await import("./domains/job-attempt/index.js");
          const cancelled = await createAttempt(sql, cancelledId);
          assert.equal((await requestAttemptCancel(sql, cancelledId))?.id, cancelled.id);
          now += UPLOAD_CIRCUIT_COOLDOWN_MS;
          assert.equal(await dispatchOnce(), 1);
          await drainInFlight();
          assert.equal((await sql`SELECT status FROM jobs WHERE id=${cancelledId}`)[0]?.status, "claimed");
          assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
          assert.equal(openSandboxUploadCircuitAllowsDispatch(), true);
          await sql`DELETE FROM jobs WHERE id=${cancelledId}`;
          const nextId = await insertJob(projectIds[0]);
          trialIds.push(nextId);
          const [next] = await claimPendingJobs();
          assert.ok(next && next.id === nextId && isOpenSandboxUploadTrial(next.attemptId));
          await recordOpenSandboxJobOutcome({ ok: true, attemptId: next.attemptId });
          assert.equal(openSandboxUploadCircuitStatus().state, "closed");
        } finally {
          Object.assign(config.runtime, runtime);
          resetOpenSandboxUploadCircuitForTests();
          resetOpenSandboxServerStatusForTests();
          await sql`DELETE FROM jobs WHERE id=ANY(${[id, ...trialIds]}::uuid[])`;
        }
      });
      const recoveryPending = await Promise.all(Array.from({ length: 6 }, () => insertJob(projectIds[0])));
      const { runUnlimitedCreateCircuitFixture } = await import("./dispatch-create-circuit.fixture.js");
      await runUnlimitedCreateCircuitFixture(sql, claimPendingJobs, recoveryPending);
    } finally {
      if (!databaseClosed) {
        await sql`UPDATE global_settings SET rules_json = ${sql.json(originalRules as never)}, updated_at = now() WHERE id = 'global'`;
        if (jobIds.length > 0) {
          await sql`DELETE FROM jobs WHERE id = ANY(${jobIds}::uuid[])`;
        }
        await sql`DELETE FROM credentials WHERE id = ${credentialId}`;
        await sql`DELETE FROM canvases WHERE id = ANY(${canvasIds})`;
        await deleteProjectsLeavingAuditShells(sql, projectIds);
        await sql.end({ timeout: 5 });
      }
    }
  });
}

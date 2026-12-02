// #1314：把「建单侧可能持有 global_settings 的共享锁」与「fake 模式绕过」分开验证。
// ① 建单快照解析走 readRuntimeRegistryChannel(share) → 对 global_settings 取 FOR SHARE；
//    另一连接的同表 FOR UPDATE（扫描游标写入走的就是这类写锁）必须等待，这对锁才可能成环。
// ② fake 模式直接返回快照、完全不查库，因此只测 fake 创建的用例看不到这对锁。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withKnowledgeDatabase } from "./domains/project-knowledge/test-support.js";
import type { sql } from "./db.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
// withKnowledgeDatabase 不设置 AGENT_MODE，配置默认是 real；这里必须在导入前显式设 fake。
process.env.AGENT_MODE = "fake";

test("#1314 单行共享锁与写锁互斥（只证明锁对存在，不证明真实 resolver 取锁）",
  { skip: !databaseUrl, timeout: 60_000 }, async () => {
    await withKnowledgeDatabase(async (db) => {
      // SAFETY: withKnowledgeDatabase 的句柄与 db.js 的 sql 标签接口一致，仅用于本用例的连接操作。
      const pg = db as unknown as typeof sql;
      // 合法通道只有 github/dockerhub/aliyun-acr（schema CHECK），'stable' 会触发 23514。
      await pg`UPDATE global_settings SET runtime_registry_channel = 'github' WHERE id = 'global'`;
      const holder = await pg.reserve();
      const probe = await pg.reserve();
      try {
        await holder.unsafe("BEGIN");
        // 建单路径（resolveRuntimeImageForJob → readRuntimeRegistryChannel）取的就是这条共享锁。
        await holder`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR SHARE`;
        await probe.unsafe("BEGIN");
        await probe.unsafe("SET LOCAL lock_timeout = '500ms'");
        await assert.rejects(
          () => probe`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR UPDATE`,
          (error: unknown) => /lock timeout|canceling statement due to lock timeout/u.test(String((error as Error).message))
            || String((error as { code?: unknown }).code ?? "") === "55P03",
          "共享锁必须让另一连接的写锁等待，否则建单侧与游标写入不可能成环",
        );
      } finally {
        await holder.unsafe("ROLLBACK").catch(() => undefined);
        await probe.unsafe("ROLLBACK").catch(() => undefined);
        holder.release();
        probe.release();
      }
    });
  });

test("#1314 fake 模式的镜像解析完全不触库（因此看不到该锁）",
  { skip: !databaseUrl, timeout: 30_000 }, async () => {
    await withKnowledgeDatabase(async () => {
      const { resolveRuntimeImageForJob, defaultRuntimeImageKey } = await import("./runtime-images.js");
      let touched: string | null = null;
      // SAFETY: 替身只在断言「是否查库」时使用，任何真实查询都会立刻抛错。
      const stub = ((strings: TemplateStringsArray) => {
        touched = strings.join("?");
        throw new Error("fake 模式不应查询数据库");
      }) as unknown as typeof sql;
      const snapshot = await resolveRuntimeImageForJob(
        stub, randomUUID(), "audit", defaultRuntimeImageKey("audit"),
      );
      assert.equal(touched, null, "fake 模式不得读取 global_settings（否则会取共享锁）");
      assert.equal(typeof snapshot.image_key, "string");
    });
  });

test("#1314 真实锁对对照：FOR UPDATE 必现 40P01，FOR NO KEY UPDATE 与建单外键 FOR KEY SHARE 兼容且无死锁",
  { skip: !databaseUrl, timeout: 60_000 }, async () => {
    await withKnowledgeDatabase(async (db) => {
      // SAFETY: withKnowledgeDatabase 的句柄与 db.js 的 sql 标签接口一致，仅用于本用例的隔离双连接演练。
      const pg = db as unknown as typeof sql;
      const { readRuntimeRegistryChannel } = await import("./runtime-images.js");
      const { finishFairProjectVisit, advanceFairProjectScan } = await import("./dispatch-fairness.js");
      await pg`UPDATE global_settings SET runtime_registry_channel = 'github',
        dispatch_scan_served = NULL, dispatch_scan_project_id = NULL WHERE id = 'global'`;

      const projectId = randomUUID();
      const canvasId = `lock-cycle-${randomUUID()}`;
      await pg`INSERT INTO projects (id, name) VALUES (${projectId}, 'deadlock-repro-project')`;
      await pg`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'deadlock-repro-canvas')`;

      // Part 1: 复现旧行为（projects FOR UPDATE + 拿到项目锁但未领取任务分支推进游标 vs 建单侧 global_settings FOR SHARE + INSERT INTO jobs）必现 40P01。
      const runCycle = async (projectLockClause: "FOR UPDATE" | "FOR NO KEY UPDATE", branch: "locked_unclaimed" | "skipped_project") => {
        const claimer = await pg.reserve();
        const creator = await pg.reserve();
        try {
          await claimer.unsafe("BEGIN");
          await claimer.unsafe("SET LOCAL deadlock_timeout = '50ms'");
          await creator.unsafe("BEGIN");
          await creator.unsafe("SET LOCAL deadlock_timeout = '50ms'");

          // Step A: 建单事务先通过真实 readRuntimeRegistryChannel(db, "share") 持有 global_settings FOR SHARE。
          await readRuntimeRegistryChannel(creator as unknown as typeof sql, "share");

          // Step B: 派发事务按对应分支获取项目行锁（或跳过项目锁）。
          const fairProject = {
            id: projectId,
            last_served: "0",
            scan_priority: null,
            scan_created_at: null,
            scan_job_id: null,
          };
          if (branch === "locked_unclaimed") {
            const [locked] = await claimer.unsafe(
              `SELECT id FROM projects WHERE id = $1::uuid AND status = 'active' ${projectLockClause} SKIP LOCKED`,
              [projectId],
            );
            assert.ok(locked, "派发事务必须成功拿到项目行锁");
          }

          // Step C: 两侧交叉推进——派发侧走真实游标更新，建单侧执行真实 INSERT INTO jobs（触发 FK SELECT ... FOR KEY SHARE OF projects）。
          const newJobId = randomUUID();
          const claimAdvance = branch === "locked_unclaimed"
            ? finishFairProjectVisit(
                claimer as unknown as typeof sql,
                fairProject,
                undefined,
                false,
                false,
              )
            : advanceFairProjectScan(claimer as unknown as typeof sql, fairProject);

          // 等待派发事务确实进入 global_settings 写锁等待后再发 INSERT，确保确定性复现而非靠运气竞态。
          await new Promise((resolve) => setTimeout(resolve, 80));

          const insertJob = creator`
            INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${newJobId}, ${projectId}::uuid, ${canvasId}, 'audit', 'pending', '{}'::jsonb)
            RETURNING id`;

          const [insertRes, claimRes] = await Promise.allSettled([
            insertJob.then(async (rows) => {
              await creator.unsafe("COMMIT");
              return rows;
            }),
            claimAdvance.then(async () => {
              await claimer.unsafe("COMMIT");
              return "committed";
            }),
          ]);
          return { newJobId, insertRes, claimRes };
        } finally {
          await claimer.unsafe("ROLLBACK").catch(() => undefined);
          await creator.unsafe("ROLLBACK").catch(() => undefined);
          claimer.release();
          creator.release();
        }
      };

      // 对照 1：旧 FOR UPDATE + 拿到项目锁未领取任务 → 必现 40P01 死锁。
      const legacyLocked = await runCycle("FOR UPDATE", "locked_unclaimed");
      const legacyErrors = [legacyLocked.insertRes, legacyLocked.claimRes]
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => String((r.reason as { code?: unknown })?.code ?? ""));
      assert.ok(
        legacyErrors.includes("40P01"),
        `旧 FOR UPDATE + 持项目锁未领取分支必须复现 40P01，实际: ${JSON.stringify(legacyErrors)}`,
      );

      // 对照 2：跳过项目锁分支（未持有项目锁）只推进 global_settings 游标，不与 INSERT INTO jobs 成环。
      const skippedRes = await runCycle("FOR NO KEY UPDATE", "skipped_project");
      assert.equal(skippedRes.insertRes.status, "fulfilled", "跳过项目锁分支不应与建单 INSERT 成环");
      assert.equal(skippedRes.claimRes.status, "fulfilled", "跳过项目锁分支在建单提交后应顺利推进游标");

      // 修复验证：FOR NO KEY UPDATE + 拿到项目锁但本轮未领取任务 → 建单与游标推进两侧均成功、无 40P01、无重复 Job、游标已推进。
      const fixedLocked = await runCycle("FOR NO KEY UPDATE", "locked_unclaimed");
      assert.equal(fixedLocked.insertRes.status, "fulfilled", "修复后建单 INSERT 必须直接完成，不被派发项目锁阻塞");
      assert.equal(fixedLocked.claimRes.status, "fulfilled", "修复后派发游标推进在建单提交后必须完成");

      const [settings] = await pg`SELECT dispatch_scan_project_id::text AS project_id FROM global_settings WHERE id = 'global'`;
      assert.equal(settings?.project_id, projectId, "扫描游标必须成功推进到当前项目且不倒退");
      const insertedJobs = await pg`SELECT id::text FROM jobs WHERE id = ${fixedLocked.newJobId}::uuid`;
      assert.equal(insertedJobs.length, 1, "建单结果必须恰好落库一次、无重复");

      // 源码守卫：确认 dispatcher 真实入口使用 FOR NO KEY UPDATE SKIP LOCKED 而非 FOR UPDATE SKIP LOCKED。
      const { readFileSync } = await import("node:fs");
      const dispatcherSource = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
      assert.match(
        dispatcherSource,
        /FROM projects WHERE id = \$\{project\.id\}::uuid AND status = 'active'\s+FOR NO KEY UPDATE SKIP LOCKED/u,
        "dispatcher.ts 必须对 projects 使用 FOR NO KEY UPDATE SKIP LOCKED 以避免阻塞外键 FOR KEY SHARE",
      );
    });
  });

test("#1314 源码守卫：dispatcher 与 closeout-evaluation 对 projects 行锁采用 FOR NO KEY UPDATE（与外键 FOR KEY SHARE 兼容）", async () => {
  const { readFileSync } = await import("node:fs");
  const dispatcherSource = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const closeoutSource = readFileSync(new URL("./domains/project-knowledge/closeout-evaluation.ts", import.meta.url), "utf8");
  assert.match(
    dispatcherSource,
    /FROM projects WHERE id = \$\{project\.id\}::uuid AND status = 'active'\s+FOR NO KEY UPDATE SKIP LOCKED/u,
  );
  assert.doesNotMatch(
    dispatcherSource,
    /FROM projects WHERE id = \$\{project\.id\}::uuid AND status = 'active'\s+FOR UPDATE SKIP LOCKED/u,
  );
  assert.match(
    closeoutSource,
    /FROM projects WHERE id=\$\{projectId\} AND status='active' FOR NO KEY UPDATE/u,
  );
});

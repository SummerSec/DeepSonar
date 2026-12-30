import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("#2017 goal_dispatcher 受控 compose 串链闭环 SQL/HTTP 集成测试 requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("#2017 composable_primitive_groups 聚合 + goal_dispatcher 受控 compose 派发 3 道防空转硬门 + 冷却解除 + 组合发现入独立 Verify", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_compose_loop_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "compose-loop-"));
    let databaseCreated = false;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      process.env.BLOB_DIR = blobDir;

      const [{ migrate, sql }, { ingestEvent }, goalAutopilot] = await Promise.all([
        import("../../db.js"),
        import("../../core.js"),
        import("./index.js"),
      ]);
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const project2017 = randomUUID();
      const canvas2017Src = `canvas-src-2017-${randomUUID().slice(0, 8)}`;
      const job2017Src = randomUUID();
      const pLowA = randomUUID();
      const pLowADup = randomUUID();
      const pMedB = randomUUID();
      const pRefuted = randomUUID();
      const pHigh = randomUUID();
      const pUnrelated = randomUUID();
      const clusterA = randomUUID();
      const clusterB = randomUUID();
      const clusterRefuted = randomUUID();
      const clusterHigh = randomUUID();
      const clusterUnrelated = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${project2017}::uuid, 'Compose Loop 2017', ${sql.json({ rules: { maxConcurrentJobs: 3, minVerifySeverity: "high" } } as never)})`;
      try {
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json, created_at)
          VALUES (${canvas2017Src}, ${project2017}::uuid, '源码原语扫描画布', ${sql.json({} as never)}, now() - interval '3 hours')`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json, updated_at)
          VALUES (${canvas2017Src}, 'root', '源码原语扫描画布', 'succeeded', ${sql.json({} as never)}, now() - interval '3 hours')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, finished_at)
          VALUES (${job2017Src}::uuid, ${project2017}::uuid, ${canvas2017Src}, 'audit', 'succeeded', ${sql.json({} as never)}, now() - interval '3 hours', now() - interval '3 hours')`;
        await sql`
          INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, verify_status, disposition, created_at)
          VALUES
            (${pLowA}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-a1', 'Session cookie lacks SameSite', 'low', 'acme/api:src/auth/session.ts:20', 'cookie primitive A', 'pending', 'open', now() - interval '2 hours'),
            (${pLowADup}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-a2', 'Session cookie SameSite duplicate', 'low', 'acme/api:src/auth/session.ts:22', 'duplicate of A', 'pending', 'open', now() - interval '110 minutes'),
            (${pMedB}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-b1', 'Open redirect on auth callback', 'medium', 'acme/api:src/auth/callback.ts:45', 'redirect primitive B', 'pending', 'open', now() - interval '100 minutes'),
            (${pRefuted}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-r1', 'Refuted auth header issue', 'low', 'acme/api:src/auth/header.ts:10', 'already refuted', 'refuted', 'rejected_fp', now() - interval '95 minutes'),
            (${pHigh}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-h1', 'Auth bypass high finding', 'high', 'acme/api:src/auth/token.ts:12', 'already meets threshold', 'pending', 'open', now() - interval '90 minutes'),
            (${pUnrelated}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-u1', 'Billing log leak', 'low', 'acme/billing:src/invoice/pdf.ts:88', 'unrelated surface', 'pending', 'open', now() - interval '85 minutes')`;
        await sql`
          INSERT INTO finding_dedupe_clusters (id, project_id, canvas_id, canonical_finding_id)
          VALUES
            (${clusterA}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pLowA}::uuid),
            (${clusterB}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pMedB}::uuid),
            (${clusterRefuted}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pRefuted}::uuid),
            (${clusterHigh}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pHigh}::uuid),
            (${clusterUnrelated}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pUnrelated}::uuid)`;
        await sql`
          INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical)
          VALUES
            (${pLowA}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterA}::uuid, ${pLowA}::uuid, true),
            (${pLowADup}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterA}::uuid, ${pLowA}::uuid, false),
            (${pMedB}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterB}::uuid, ${pMedB}::uuid, true),
            (${pRefuted}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterRefuted}::uuid, ${pRefuted}::uuid, true),
            (${pHigh}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterHigh}::uuid, ${pHigh}::uuid, true),
            (${pUnrelated}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterUnrelated}::uuid, ${pUnrelated}::uuid, true)`;

        await goalAutopilot.upsertProjectGoal(sql, project2017, { goal_text: "串链低中危认证原语产出高危组合漏洞", max_concurrent_tasks: 3 }, "operator");
        const eval1 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, project2017, "goal_updated", null);
        assert.equal(eval1.action, "spawned");
        const [dispJob1] = await sql<{ payload_json: Record<string, unknown> }[]>`
          SELECT payload_json FROM jobs WHERE id = ${eval1.jobId!}::uuid`;
        const summary1 = (dispJob1?.payload_json?.project_summary ?? {}) as {
          min_verify_severity?: string;
          composable_primitive_groups?: Array<{
            asset_key: string;
            distinct_cluster_count: number;
            suggested_seed_finding_ids: string[];
          }>;
        };
        assert.equal(summary1.min_verify_severity, "high");
        const groups1 = summary1.composable_primitive_groups ?? [];
        assert.equal(groups1.length, 1, "仅同攻击面 acme/api:src/auth 形成 1 组可串链原语");
        assert.equal(groups1[0]?.distinct_cluster_count, 2);
        assert.deepEqual(groups1[0]?.suggested_seed_finding_ids, [pLowA, pMedB].sort());

        await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval1.jobId!}::uuid`;

        // 硬门 1a：同 cluster 种子拒绝（可修正 ControlInputError）
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval1.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "同簇串链错误尝试",
                content: "尝试仅用同簇重复原语发起 compose",
                dedupe_rationale: "test same cluster rejection",
                kind: "compose",
                seed_finding_ids: [pLowA, pLowADup],
              }],
              summary: "same cluster test",
            },
          }),
          (err: unknown) => err instanceof Error && /distinct_clusters=1/.test(err.message),
        );

        // 硬门 1b：不连通攻击面拒绝
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval1.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "无关面串链错误尝试",
                content: "尝试用不连通攻击面发起 compose",
                dedupe_rationale: "test disconnected rejection",
                kind: "compose",
                seed_finding_ids: [pLowA, pUnrelated],
              }],
              summary: "disconnected test",
            },
          }),
          (err: unknown) => err instanceof Error && /connected=false/.test(err.message),
        );

        // 硬门 2：单次唤醒提案 2 个 compose 任务拒绝
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval1.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [
                {
                  title: "组合链 1",
                  content: "尝试并发派发第 1 个 compose",
                  dedupe_rationale: "test two compose 1",
                  kind: "compose",
                  seed_finding_ids: [pLowA, pMedB],
                },
                {
                  title: "组合链 2",
                  content: "尝试并发派发第 2 个 compose",
                  dedupe_rationale: "test two compose 2",
                  kind: "compose",
                  seed_finding_ids: [pLowA, pMedB],
                },
              ],
              summary: "two compose test",
            },
          }),
          (err: unknown) => err instanceof Error && /最多.*1.*compose/.test(err.message),
        );

        // 合法 1 个 compose 任务通过，冻结 target_json.kind=compose、seed_finding_ids、seed_findings 并写入只读 imported seed 节点
        const composeDispatch = await goalAutopilot.executeAgentProposeNextTasks({
          jobId: eval1.jobId!,
          projectId: project2017,
          rawPayload: {
            tasks: [{
              title: "串链认证 Cookie 与回调跳转构造账号接管",
              content: "验证 pLowA 与 pMedB 组合是否形成高危账号接管链。",
              dedupe_rationale: "2017 compose happy path",
              kind: "compose",
              seed_finding_ids: [pLowA, pMedB],
            }],
            summary: "dispatch one compose task",
          },
        });
        assert.equal(composeDispatch.dispatched_count, 1);
        const composeCanvasId = (composeDispatch.dispatched_canvas_ids as string[])[0];
        const composeJobId = (composeDispatch.dispatched_job_ids as string[])[0];
        const [composeCanvasRow] = await sql<{ target_json: Record<string, unknown> }[]>`
          SELECT target_json FROM canvases WHERE id = ${composeCanvasId}`;
        assert.equal(composeCanvasRow?.target_json?.kind, "compose");
        assert.deepEqual(composeCanvasRow?.target_json?.seed_finding_ids, [pLowA, pMedB].sort());
        assert.equal((composeCanvasRow?.target_json?.seed_findings as unknown[])?.length, 2);
        const importedSeedNodes = await sql`
          SELECT id, title, body_json FROM canvas_nodes
          WHERE canvas_id = ${composeCanvasId}
            AND node_type = 'finding'
            AND status = 'imported'
            AND body_json->>'origin' = 'seed'
            AND body_json->>'readonly' = 'true'`;
        assert.equal(importedSeedNodes.length, 2, "compose 新画布必须写入 2 个只读 imported seed 节点");

        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${eval1.jobId!}::uuid`;

        // 硬门 3a：活跃 compose 画布存在期间，再次派发同种子指纹拒绝（使用 manual_recheck 绕过默认唤醒冷却）
        const eval2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, project2017, "manual_recheck", null);
        assert.equal(eval2.action, "spawned");
        await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval2.jobId!}::uuid`;
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval2.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "活跃期重复串链",
                content: "活跃期不得重派相同种子组合",
                dedupe_rationale: "active duplicate test",
                kind: "compose",
                seed_finding_ids: [pLowA, pMedB],
              }],
              summary: "active dup test",
            },
          }),
          (err: unknown) => err instanceof Error && /已存在活跃.*compose/.test(err.message),
        );

        // compose 画布终态未产出达标 confirmed 发现 -> 进入冷却期
        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${composeJobId}::uuid`;
        await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE canvas_id = ${composeCanvasId} AND node_type = 'root'`;
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval2.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "冷却期重复串链",
                content: "无新原语时不得重派相同种子组合",
                dedupe_rationale: "cooldown test",
                kind: "compose",
                seed_finding_ids: [pLowA, pMedB],
              }],
              summary: "cooldown test",
            },
          }),
          (err: unknown) => err instanceof Error && /冷却期/.test(err.message),
        );

        // 在同一攻击面新增 1 条更新的非否定原语 -> 解除冷却并允许再次派发 compose
        const pMedC = randomUUID();
        const clusterC = randomUUID();
        await sql`
          INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, verify_status, disposition, created_at)
          VALUES (${pMedC}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-c1', 'CSRF token missing on auth bind', 'medium', 'acme/api:src/auth/bind.ts:31', 'new primitive breaks cooldown', 'pending', 'open', now() + interval '1 minute')`;
        await sql`
          INSERT INTO finding_dedupe_clusters (id, project_id, canvas_id, canonical_finding_id)
          VALUES (${clusterC}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pMedC}::uuid)`;
        await sql`
          INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical)
          VALUES (${pMedC}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterC}::uuid, ${pMedC}::uuid, true)`;

        const composeReDispatch = await goalAutopilot.executeAgentProposeNextTasks({
          jobId: eval2.jobId!,
          projectId: project2017,
          rawPayload: {
            tasks: [{
              title: "新原语到账后重新串链认证组合",
              content: "同攻击面出现新原语后解除冷却重新验证。",
              dedupe_rationale: "cooldown lifted test",
              kind: "compose",
              seed_finding_ids: [pLowA, pMedB],
            }],
            summary: "re-dispatch after new primitive",
          },
        });
        assert.equal(composeReDispatch.dispatched_count, 1);
        const composeCanvas2Id = (composeReDispatch.dispatched_canvas_ids as string[])[0];

        // 在 composeCanvas2Id 上挂载 audit Worker Job，通过标准 ingestEvent 提交带 derived_from_finding_ids 指向冻结种子的高危组合发现
        const composeAuditJobId = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          VALUES (${composeAuditJobId}::uuid, ${project2017}::uuid, ${composeCanvas2Id}, 'audit', 'running', ${sql.json({ role_name: "audit", role_kind: "role" } as never)}, '{}'::jsonb)`;
        await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${randomUUID()}::uuid, ${composeAuditJobId}::uuid, 1, 'active', 'agent.ready')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status) VALUES (${composeCanvas2Id}, ${composeAuditJobId}::uuid, 'intent', 'compose-audit-node', 'running')`;
        await ingestEvent(composeAuditJobId, {
          v: 1,
          event_id: randomUUID(),
          type: "finding",
          payload: {
            title: "Composed Account Takeover via Cookie + Redirect",
            summary: "Combining missing SameSite on session cookie and open redirect on auth callback yields a high severity account takeover chain.",
            severity: "high",
            location: "acme/api:src/auth/account-takeover.ts:10",
            profile: "general",
            derived_from_finding_ids: [pLowA, pMedB].sort(),
          },
        } as never);
        const [composedFinding] = await sql<{ id: string; severity: string; verify_status: string; raw_json: { derived_from_finding_ids?: string[] } }[]>`
          SELECT id::text AS id, severity, verify_status, raw_json
          FROM findings
          WHERE job_id = ${composeAuditJobId}::uuid
          LIMIT 1`;
        assert.ok(composedFinding, "compose 画布应成功落库组合发现");
        assert.equal(composedFinding.severity, "high");
        assert.equal(composedFinding.verify_status, "pending", "达到 minVerifySeverity=high 的组合发现必须进入独立 Verify 作用域");
        assert.deepEqual(composedFinding.raw_json?.derived_from_finding_ids, [pLowA, pMedB].sort());

        const sourcePrimitivesAfter = await sql<{ id: string; severity: string; verify_status: string; disposition: string }[]>`
          SELECT id::text AS id, severity, verify_status, disposition
          FROM findings
          WHERE id = ANY(${[pLowA, pMedB]}::uuid[])
          ORDER BY id`;
        assert.equal(sourcePrimitivesAfter.length, 2);
        const sourceById = new Map(sourcePrimitivesAfter.map((r) => [r.id, r]));
        assert.equal(sourceById.get(pLowA)?.severity, "low", "来源低危原语 severity 不得被改写");
        assert.equal(sourceById.get(pLowA)?.verify_status, "pending", "来源低危原语 verify_status 不得被改写");
        assert.equal(sourceById.get(pMedB)?.severity, "medium", "来源中危原语 severity 不得被改写");
        assert.equal(sourceById.get(pMedB)?.verify_status, "pending", "来源中危原语 verify_status 不得被改写");
      } finally {
        await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM findings WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM finding_research WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM finding_dedupe_clusters WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM canvas_edges WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM canvas_nodes WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM jobs WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM project_autodispatch_decisions WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM project_goal_rounds WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM canvases WHERE project_id = ${project2017}::uuid`;
        const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
        await deleteProjectsLeavingAuditShells(sql, [project2017]);
      }
    } finally {
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`).catch(() => {});
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
      await rm(blobDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

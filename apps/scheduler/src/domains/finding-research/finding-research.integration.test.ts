import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { FindingResearchJudgeError } from "./policy.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("finding research integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("semantic research merges, grows anchors, isolates verify, and records failures", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_finding_research_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let endSql: (() => Promise<unknown>) | null = null;
    let closeApp: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";

      const [{ sql, migrate }, research, verifyModule, reportModule, { default: Fastify }, { default: websocket }, { registerRoutes }] = await Promise.all([
        import("../../db.js"),
        import("./application.js"),
        import("../../verify.js"),
        import("../../report.js"),
        import("fastify"),
        import("@fastify/websocket"),
        import("../../routes.js"),
      ]);
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const projectId = randomUUID();
      const canvasId = randomUUID();
      const jobId = randomUUID();
      const firstId = randomUUID();
      const dupId = randomUUID();
      const xssId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'research')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'research task', ${sql.json({})})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'root', 'root', 'analysis_complete', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})})`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status, created_at)
        VALUES
          (${firstId}, ${projectId}, ${jobId}, 'fp-sql-1', 'SQL injection in login handler', 'high', 'src/auth/login.ts:42', 'query concatenates input', 'injection', 'pending', ${"2026-09-11T00:00:00.000Z"}),
          (${dupId}, ${projectId}, ${jobId}, 'fp-sql-2', 'SQLi in the login form', 'medium', 'src/auth/login.ts:42', 'login form reaches the same query', 'injection', 'pending', ${"2026-09-11T00:01:00.000Z"}),
          (${xssId}, ${projectId}, ${jobId}, 'fp-xss-1', 'Reflected XSS in search', 'critical', 'src/search/view.ts:8', 'search term rendered raw', 'xss', 'pending', ${"2026-09-11T00:02:00.000Z"})`;

      const first = await research.runFindingResearch(sql, {
        canvasId,
        projectId,
        kind: "dedupe",
        batchLimit: 1,
      });
      assert.equal(first.status, "succeeded");
      const afterFirst = await sql`
        SELECT finding_id, is_canonical, canonical_finding_id, verify_status, severity
        FROM finding_research r
        JOIN findings f ON f.id = r.finding_id
        WHERE r.canvas_id = ${canvasId}`;
      assert.equal(afterFirst.length, 1);
      assert.equal(afterFirst[0]?.is_canonical, true);
      assert.equal(afterFirst[0]?.finding_id, firstId);

      const grown = await research.runFindingResearch(sql, {
        canvasId,
        projectId,
        kind: "pipeline",
        batchLimit: 8,
      });
      assert.equal(grown.status, "succeeded");
      const rows = await sql`
        SELECT r.finding_id, r.is_canonical, r.canonical_finding_id, r.dedupe_cluster_id,
               r.dedupe_reason, r.priority_score, r.priority_reason, f.verify_status, f.severity
        FROM finding_research r
        JOIN findings f ON f.id = r.finding_id
        WHERE r.canvas_id = ${canvasId}
        ORDER BY f.created_at`;
      assert.equal(rows.length, 3);
      const byId = Object.fromEntries(rows.map((row) => [String(row.finding_id), row]));
      assert.equal(byId[firstId]?.is_canonical, true);
      assert.equal(byId[dupId]?.is_canonical, false);
      assert.equal(byId[dupId]?.canonical_finding_id, firstId);
      assert.equal(byId[dupId]?.dedupe_cluster_id, byId[firstId]?.dedupe_cluster_id);
      assert.ok(String(byId[dupId]?.dedupe_reason ?? "").length > 0);
      assert.equal(byId[xssId]?.is_canonical, true);
      assert.notEqual(byId[xssId]?.dedupe_cluster_id, byId[firstId]?.dedupe_cluster_id);
      assert.ok(Number(byId[xssId]?.priority_score) >= Number(byId[firstId]?.priority_score));
      assert.equal(byId[firstId]?.verify_status, "pending");
      assert.equal(byId[dupId]?.verify_status, "pending");
      assert.equal(byId[xssId]?.verify_status, "pending");
      assert.equal(byId[firstId]?.severity, "high");
      assert.equal(byId[dupId]?.severity, "medium");
      assert.equal(byId[xssId]?.severity, "critical");

      // 跨 canvas 的同一条漏洞必须合并到同一 canonical：去重是项目作用域，不是画布作用域（#1294）。
      const otherCanvasId = randomUUID();
      const otherJobId = randomUUID();
      const crossId = randomUUID();
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${otherCanvasId}, ${projectId}, 'second audit', ${sql.json({})})`;
      await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${otherCanvasId}, 'root', 'root', 'analysis_complete', ${sql.json({})})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${otherJobId}, ${projectId}, ${otherCanvasId}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})})`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status, created_at)
        VALUES (${crossId}, ${projectId}, ${otherJobId}, 'fp-sql-cross', 'SQL injection in login handler (second audit)',
          'high', 'src/auth/login.ts:42', 'same sink reported from another canvas', 'injection', 'pending', ${"2026-09-11T00:03:00.000Z"})`;
      const crossRun = await research.runFindingResearch(sql, { canvasId: otherCanvasId, projectId, kind: "dedupe" });
      assert.ok(crossRun.processed >= 0);
      const [crossRow] = await sql`
        SELECT canonical_finding_id, dedupe_cluster_id, is_canonical FROM finding_research WHERE finding_id = ${crossId}`;
      const crossClusterId = String(crossRow?.dedupe_cluster_id);
      assert.equal(crossRow?.canonical_finding_id, firstId, "另一个 canvas 上的同一条漏洞必须合并到原 canonical");
      assert.equal(crossRow?.dedupe_cluster_id, byId[firstId]?.dedupe_cluster_id, "跨 canvas 必须共用同一个去重 cluster");
      assert.equal(crossRow?.is_canonical, false);

      const gate = await verifyModule.evaluateAnalysisCompleteGate(sql, canvasId);
      assert.equal(gate.ok, false, "unconfirmed findings still block report after research");

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();
      const list = await app.inject({ method: "GET", url: `/findings?canvas_id=${canvasId}` });
      assert.equal(list.statusCode, 200);
      const listed = list.json() as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      const items = Array.isArray(listed) ? listed : listed.items ?? [];
      assert.equal(items.length, 3);
      const listedDup = items.find((item) => item.id === dupId);
      assert.equal(listedDup?.canonical_finding_id, firstId);
      assert.equal(listedDup?.verify_status, "pending");

      const detail = await app.inject({ method: "GET", url: `/findings/${dupId}` });
      assert.equal(detail.statusCode, 200);
      const body = detail.json() as {
        finding: { verify_status: string; severity: string };
        research: { canonical_finding_id: string; is_canonical: boolean };
        cluster_members: Array<{ finding_id: string }>;
      };
      assert.equal(body.finding.verify_status, "pending");
      assert.equal(body.finding.severity, "medium");
      assert.equal(body.research.canonical_finding_id, firstId);
      assert.equal(body.research.is_canonical, false);
      assert.ok(body.cluster_members.some((member) => member.finding_id === firstId));

      const ledger = await app.inject({ method: "GET", url: `/canvases/${canvasId}/finding-research` });
      assert.equal(ledger.statusCode, 200);
      assert.ok((ledger.json() as { runs: unknown[] }).runs.length >= 1);

      // 组由 A 画布创建、成员属于 B 画布：打开 B 仍要看到 B 自己的成员，且组不因创建画布不同而消失（#1294）。
      const otherLedger = await app.inject({ method: "GET", url: `/canvases/${otherCanvasId}/finding-research` });
      assert.equal(otherLedger.statusCode, 200);
      const otherView = otherLedger.json() as {
        clusters: Array<{ id: string }>;
        members: Array<{ finding_id: string }>;
      };
      assert.ok(otherView.members.some((member) => member.finding_id === crossId), "B 自己的成员必须可见");
      assert.ok(otherView.clusters.some((cluster) => cluster.id === crossClusterId), "去重组按项目读取");
      assert.ok(!otherView.members.some((member) => member.finding_id === firstId), "A 的成员不得出现在 B 的成员列表");
      assert.equal(otherView.members.length, 1, "只返回本画布成员，不跨项目/跨画布扩散");
      // 同项目里与本画布无关的第三个组不得出现在 B 的响应里（含 canonical 标题）。
      const thirdCanvasId = randomUUID();
      const thirdJobId = randomUUID();
      const thirdId = randomUUID();
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${thirdCanvasId}, ${projectId}, 'third audit', ${sql.json({})})`;
      await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${thirdCanvasId}, 'root', 'root', 'analysis_complete', ${sql.json({})})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${thirdJobId}, ${projectId}, ${thirdCanvasId}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})})`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status, created_at)
        VALUES (${thirdId}, ${projectId}, ${thirdJobId}, 'fp-unrelated', 'Unrelated hardcoded secret in tool', 'low',
          'tool/other.ts:7', 'unrelated to login or search', 'secret', 'pending', ${"2026-09-11T00:04:00.000Z"})`;
      await research.runFindingResearch(sql, { canvasId: thirdCanvasId, projectId, kind: "dedupe" });
      const afterThird = await app.inject({ method: "GET", url: `/canvases/${otherCanvasId}/finding-research` });
      const afterThirdView = afterThird.json() as { clusters: Array<{ id: string; canonical_title: string }> };
      assert.ok(!afterThirdView.clusters.some((cluster) => cluster.canonical_title.includes("hardcoded secret")),
        "与本画布无关的组（含标题）不得出现");
      const emptyCanvasId = randomUUID();
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${emptyCanvasId}, ${projectId}, 'empty audit', ${sql.json({})})`;
      const emptyView = await app.inject({ method: "GET", url: `/canvases/${emptyCanvasId}/finding-research` });
      assert.equal(emptyView.statusCode, 200);
      assert.deepEqual((emptyView.json() as { clusters: unknown[] }).clusters, [], "空画布不得返回全项目组");

      const lateId = randomUUID();
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status)
        VALUES (${lateId}, ${projectId}, ${jobId}, 'fp-late', 'Late candidate kept on failure', 'high', 'src/late.ts:1', 'must remain', 'other', 'pending')`;
      const failed = await research.runFindingResearch(sql, {
        canvasId,
        projectId,
        kind: "dedupe",
        judge: {
          compare() {
            throw new FindingResearchJudgeError("anchor compare unavailable");
          },
        },
      });
      assert.equal(failed.status, "failed");
      assert.match(failed.error ?? "", /anchor compare unavailable/);
      const afterFail = await sql`SELECT id, verify_status, severity FROM findings WHERE project_id = ${projectId} ORDER BY created_at`;
      assert.equal(afterFail.length, 6);
      assert.ok(afterFail.some((row) => row.id === lateId));
      assert.deepEqual(afterFail.map((row) => row.verify_status), ["pending", "pending", "pending", "pending", "pending", "pending"]);
      const lateResearch = await sql`SELECT finding_id FROM finding_research WHERE finding_id = ${lateId}`;
      assert.equal(lateResearch.length, 0, "failed compare must not drop or auto-cluster the candidate");
      const failedRuns = await sql`SELECT status, error FROM finding_research_runs WHERE canvas_id = ${canvasId} AND status = 'failed'`;
      assert.ok(failedRuns.some((row) => String(row.error).includes("anchor compare unavailable")));

      const isolatedFindingId = randomUUID();
      const isolatedReportId = randomUUID();
      await sql`
        ALTER TABLE finding_research
        ADD CONSTRAINT finding_research_force_failure CHECK (false) NOT VALID`;
      try {
        const isolated = await sql.begin(async (tx) => {
          await tx`
            INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status)
            VALUES (
              ${isolatedFindingId}, ${projectId}, ${jobId}, 'fp-research-savepoint',
              'Persistence failure must not roll back the finding', 'high', 'src/savepoint.ts:1',
              'outer writes stay committed', 'other', 'pending'
            )`;
          await tx`
            INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json)
            VALUES (
              ${isolatedReportId}, ${canvasId}, ${projectId}, 1, 'pending',
              'reports/research-savepoint/input.json', ${"a".repeat(64)}, ${tx.json({})}
            )`;
          const result = await research.runFindingResearchBestEffort(tx as unknown as typeof sql, {
            canvasId,
            projectId,
            kind: "pipeline",
          });
          return result;
        });
        assert.equal(isolated.status, "failed");
        assert.match(isolated.error ?? "", /finding_research_force_failure|check constraint/i);
      } finally {
        await sql`ALTER TABLE finding_research DROP CONSTRAINT IF EXISTS finding_research_force_failure`;
      }
      const [keptFinding] = await sql`SELECT id, verify_status, severity FROM findings WHERE id = ${isolatedFindingId}`;
      const [keptReport] = await sql`SELECT id, status FROM task_reports WHERE id = ${isolatedReportId}`;
      assert.equal(keptFinding?.id, isolatedFindingId, "Finding insert must commit after research SQL failure");
      assert.equal(keptFinding?.verify_status, "pending");
      assert.equal(keptFinding?.severity, "high");
      assert.equal(keptReport?.id, isolatedReportId, "task report insert must commit after research SQL failure");
      assert.equal(keptReport?.status, "pending");
      const isolatedCluster = await sql`SELECT finding_id FROM finding_research WHERE finding_id = ${isolatedFindingId}`;
      assert.equal(isolatedCluster.length, 0, "failed research persistence must not assign the candidate");
      const isolatedFailedRuns = await sql`
        SELECT status, error FROM finding_research_runs
        WHERE canvas_id = ${canvasId} AND status = 'failed'
        ORDER BY created_at DESC`;
      assert.ok(
        isolatedFailedRuns.some((row) => String(row.error).includes("finding_research_force_failure")
          || /check constraint/i.test(String(row.error))),
        "failed run ledger should still record after savepoint rollback",
      );

      // #1609 P2-9：独立隔离项目合成夹具验证历史单成员组、跨任务新候选、相似但不同候选、
      // 成员与汇总口径（total / distinct_by_fingerprint / distinct_by_cluster），并确认常规报告重跑不改写历史。
      const p29ProjectId = randomUUID();
      const canvasHist1 = randomUUID();
      const canvasHist2 = randomUUID();
      const canvasNew = randomUUID();
      const jobHist1 = randomUUID();
      const jobHist2 = randomUUID();
      const jobNew = randomUUID();
      const histAId = randomUUID();
      const histBId = randomUUID();
      const clusterHistAId = randomUUID();
      const clusterHistBId = randomUUID();
      const newCrossDupId = randomUUID();
      const newSimilarDiffId = randomUUID();
      const newSameFileDiffId = randomUUID();

      await sql`INSERT INTO projects (id, name) VALUES (${p29ProjectId}, 'research-history-p29')`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json) VALUES
          (${canvasHist1}, ${p29ProjectId}, 'historical task 1', ${sql.json({ network_policy: { allow_egress: false } })}),
          (${canvasHist2}, ${p29ProjectId}, 'historical task 2', ${sql.json({ network_policy: { allow_egress: false } })}),
          (${canvasNew}, ${p29ProjectId}, 'new cross-task audit', ${sql.json({ network_policy: { allow_egress: false } })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json) VALUES
          (${canvasHist1}, 'root', 'root', 'analysis_complete', ${sql.json({})}),
          (${canvasHist2}, 'root', 'root', 'analysis_complete', ${sql.json({})}),
          (${canvasNew}, 'root', 'root', 'analysis_complete', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json) VALUES
          (${jobHist1}, ${p29ProjectId}, ${canvasHist1}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})}),
          (${jobHist2}, ${p29ProjectId}, ${canvasHist2}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})}),
          (${jobNew}, ${p29ProjectId}, ${canvasNew}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})})`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status, created_at) VALUES
          (${histAId}, ${p29ProjectId}, ${jobHist1}, 'fp-p29-hist-a', 'SQL injection in login handler',
            'high', 'src/auth/login.ts:42', 'login handler concatenates username input into sql query', 'injection', 'confirmed', ${"2026-09-01T00:00:00.000Z"}),
          (${histBId}, ${p29ProjectId}, ${jobHist2}, 'fp-p29-hist-b', 'SQL injection in login query',
            'medium', 'src/auth/login.ts:42', 'login handler concatenates username input directly', 'injection', 'confirmed', ${"2026-09-02T00:00:00.000Z"})`;
      await sql`
        INSERT INTO finding_verification_rounds (finding_id, attempt, status, final_outcome, finished_at) VALUES
          (${histAId}, 1, 'confirmed', 'confirmed', now()),
          (${histBId}, 1, 'confirmed', 'confirmed', now())`;
      // 模拟历史阶段各自已成组的两个相似单成员组（不得被后续增量或常规报告重跑默认合并/改写）。
      await sql`
        INSERT INTO finding_dedupe_clusters (id, project_id, canvas_id, canonical_finding_id) VALUES
          (${clusterHistAId}, ${p29ProjectId}, ${canvasHist1}, ${histAId}),
          (${clusterHistBId}, ${p29ProjectId}, ${canvasHist2}, ${histBId})`;
      await sql`
        INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason) VALUES
          (${histAId}, ${p29ProjectId}, ${canvasHist1}, ${clusterHistAId}, ${histAId}, true, 'historical singleton A'),
          (${histBId}, ${p29ProjectId}, ${canvasHist2}, ${clusterHistBId}, ${histBId}, true, 'historical singleton B')`;

      // 1) 无新候选时：dedupe 返回 noop；真实常规报告派发入口 maybeDispatchReport 仅重排锚点，绝不合并或改写历史单成员组。
      const noopDedupe = await research.runFindingResearch(sql, {
        canvasId: canvasHist1,
        projectId: p29ProjectId,
        kind: "dedupe",
      });
      assert.equal(noopDedupe.status, "noop");
      assert.equal(noopDedupe.processed, 0);
      assert.equal(noopDedupe.runIds.length, 0);

      const reportRerun1 = await sql.begin((tx) =>
        reportModule.maybeDispatchReport(tx as unknown as typeof sql, canvasHist1),
      );
      assert.notEqual(reportRerun1.bounced, true, "已收敛画布常规报告重跑不应被 verify gate 回弹");
      assert.notEqual(reportRerun1.reason, "findings_not_converged");
      const rerun1Runs = await sql`
        SELECT kind, status, input_json, result_json
        FROM finding_research_runs
        WHERE canvas_id = ${canvasHist1} AND kind = 'pipeline'
        ORDER BY created_at DESC`;
      assert.ok(rerun1Runs.length >= 1, "常规报告重跑应通过 report 路径执行一次 pipeline best-effort 运行");
      assert.equal(rerun1Runs[0]?.status, "succeeded");
      assert.deepEqual((rerun1Runs[0]?.input_json as { candidate_ids?: string[] })?.candidate_ids ?? [], []);
      assert.deepEqual((rerun1Runs[0]?.result_json as { processed_ids?: string[] })?.processed_ids ?? [], []);

      const histAfterReportRerun = await sql`
        SELECT finding_id, dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason
        FROM finding_research
        WHERE project_id = ${p29ProjectId}
        ORDER BY finding_id`;
      const histMap1 = Object.fromEntries(histAfterReportRerun.map((row) => [String(row.finding_id), row]));
      assert.equal(histMap1[histAId]?.dedupe_cluster_id, clusterHistAId);
      assert.equal(histMap1[histAId]?.canonical_finding_id, histAId);
      assert.equal(histMap1[histAId]?.is_canonical, true);
      assert.equal(histMap1[histAId]?.dedupe_reason, "historical singleton A");
      assert.equal(histMap1[histBId]?.dedupe_cluster_id, clusterHistBId);
      assert.equal(histMap1[histBId]?.canonical_finding_id, histBId);
      assert.equal(histMap1[histBId]?.is_canonical, true);
      assert.equal(histMap1[histBId]?.dedupe_reason, "historical singleton B");

      const summaryBeforeNew = await app.inject({
        method: "GET",
        url: `/projects/${p29ProjectId}/findings/summary`,
      });
      assert.equal(summaryBeforeNew.statusCode, 200);
      const summaryBeforeBody = summaryBeforeNew.json() as {
        total: number;
        project_total: number;
        distinct_by_fingerprint: number;
        distinct_by_cluster: number;
      };
      assert.equal(summaryBeforeBody.total, 2);
      assert.equal(summaryBeforeBody.project_total, 2);
      assert.equal(summaryBeforeBody.distinct_by_fingerprint, 2);
      assert.equal(summaryBeforeBody.distinct_by_cluster, 2);

      // 2) 写入跨任务新重复候选 + 同文件部分重词但不同根因候选 + 同文件零文本交集候选，执行增量 pipeline。
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, category, verify_status, created_at) VALUES
          (${newCrossDupId}, ${p29ProjectId}, ${jobNew}, 'fp-p29-new-dup', 'SQL injection in login handler (repeat scan)',
            'high', 'src/auth/login.ts:42', 'login handler concatenates username input into sql query', 'injection', 'confirmed', ${"2026-09-12T00:00:00.000Z"}),
          (${newSimilarDiffId}, ${p29ProjectId}, ${jobNew}, 'fp-p29-sim-diff', 'Login password reset lacks brute-force rate limit',
            'medium', 'src/auth/login.ts:185', 'password reset handler allows unlimited attempts without lockout', 'auth', 'confirmed', ${"2026-09-12T00:01:00.000Z"}),
          (${newSameFileDiffId}, ${p29ProjectId}, ${jobNew}, 'fp-p29-samefile-diff', 'Predictable CSRF nonce in cookie store',
            'low', 'src/auth/login.ts:42', 'static seed reused across sessions', 'injection', 'confirmed', ${"2026-09-12T00:02:00.000Z"})`;
      await sql`
        INSERT INTO finding_verification_rounds (finding_id, attempt, status, final_outcome, finished_at) VALUES
          (${newCrossDupId}, 1, 'confirmed', 'confirmed', now()),
          (${newSimilarDiffId}, 1, 'confirmed', 'confirmed', now()),
          (${newSameFileDiffId}, 1, 'confirmed', 'confirmed', now())`;

      const incRun = await research.runFindingResearch(sql, {
        canvasId: canvasNew,
        projectId: p29ProjectId,
        kind: "pipeline",
      });
      assert.equal(incRun.status, "succeeded");
      assert.equal(incRun.processed, 3);
      assert.equal(incRun.remaining, 0);

      const allP29Rows = await sql`
        SELECT finding_id, dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason
        FROM finding_research
        WHERE project_id = ${p29ProjectId}`;
      const p29Map = Object.fromEntries(allP29Rows.map((row) => [String(row.finding_id), row]));
      // 两个历史单成员组保持原样不改写
      assert.equal(p29Map[histAId]?.dedupe_cluster_id, clusterHistAId);
      assert.equal(p29Map[histAId]?.is_canonical, true);
      assert.equal(p29Map[histAId]?.dedupe_reason, "historical singleton A");
      assert.equal(p29Map[histBId]?.dedupe_cluster_id, clusterHistBId);
      assert.equal(p29Map[histBId]?.is_canonical, true);
      assert.equal(p29Map[histBId]?.dedupe_reason, "historical singleton B");
      // 跨任务新重复候选并入 histA 的既有组
      assert.equal(p29Map[newCrossDupId]?.dedupe_cluster_id, clusterHistAId);
      assert.equal(p29Map[newCrossDupId]?.canonical_finding_id, histAId);
      assert.equal(p29Map[newCrossDupId]?.is_canonical, false);
      // 两条相似但不同候选各自形成独立 canonical 组
      const clusterSimDiffId = String(p29Map[newSimilarDiffId]?.dedupe_cluster_id ?? "");
      const clusterSameFileDiffId = String(p29Map[newSameFileDiffId]?.dedupe_cluster_id ?? "");
      assert.equal(p29Map[newSimilarDiffId]?.is_canonical, true);
      assert.equal(p29Map[newSimilarDiffId]?.canonical_finding_id, newSimilarDiffId);
      assert.notEqual(clusterSimDiffId, clusterHistAId);
      assert.notEqual(clusterSimDiffId, clusterHistBId);
      assert.equal(p29Map[newSameFileDiffId]?.is_canonical, true);
      assert.equal(p29Map[newSameFileDiffId]?.canonical_finding_id, newSameFileDiffId);
      assert.notEqual(clusterSameFileDiffId, clusterHistAId);
      assert.notEqual(clusterSameFileDiffId, clusterHistBId);
      assert.notEqual(clusterSameFileDiffId, clusterSimDiffId);

      // 3) 核对接口成员列表与汇总口径（原始总数 vs 指纹去重数 vs 聚类去重数）
      const dupDetailRes = await app.inject({ method: "GET", url: `/findings/${newCrossDupId}` });
      assert.equal(dupDetailRes.statusCode, 200);
      const dupMembers = (dupDetailRes.json() as { cluster_members: Array<{ finding_id: string }> }).cluster_members.map((m) => m.finding_id);
      assert.deepEqual(dupMembers, [histAId, newCrossDupId], "合并组成员应只包含 histA 与跨任务重复候选 newCrossDup");

      const histBDetailRes = await app.inject({ method: "GET", url: `/findings/${histBId}` });
      assert.equal(histBDetailRes.statusCode, 200);
      const histBMembers = (histBDetailRes.json() as { cluster_members: Array<{ finding_id: string }> }).cluster_members.map((m) => m.finding_id);
      assert.deepEqual(histBMembers, [histBId], "历史单成员组 histB 应保持单成员，不与 histA 混并");

      const newCanvasResearch = await app.inject({ method: "GET", url: `/canvases/${canvasNew}/finding-research` });
      assert.equal(newCanvasResearch.statusCode, 200);
      const newCanvasBody = newCanvasResearch.json() as {
        clusters: Array<{ id: string }>;
        members: Array<{ finding_id: string }>;
      };
      assert.deepEqual(
        newCanvasBody.members.map((m) => m.finding_id).sort(),
        [newCrossDupId, newSameFileDiffId, newSimilarDiffId].sort(),
      );
      const visibleClusterIds = newCanvasBody.clusters.map((c) => c.id);
      assert.ok(visibleClusterIds.includes(clusterHistAId));
      assert.ok(visibleClusterIds.includes(clusterSimDiffId));
      assert.ok(visibleClusterIds.includes(clusterSameFileDiffId));
      assert.ok(!visibleClusterIds.includes(clusterHistBId), "与新画布无关的历史单成员组不得泄漏到新画布响应");

      const summaryAfterNew = await app.inject({
        method: "GET",
        url: `/projects/${p29ProjectId}/findings/summary`,
      });
      assert.equal(summaryAfterNew.statusCode, 200);
      const summaryAfterBody = summaryAfterNew.json() as {
        total: number;
        project_total: number;
        distinct_by_fingerprint: number;
        distinct_by_cluster: number;
        canvases: Array<{ id: string; count: number }>;
      };
      assert.equal(summaryAfterBody.total, 5, "原始记录数必须保持 5 条");
      assert.equal(summaryAfterBody.project_total, 5);
      assert.equal(summaryAfterBody.distinct_by_fingerprint, 5, "5 条不同 fingerprint 保持 5");
      assert.equal(summaryAfterBody.distinct_by_cluster, 4, "5 条合并 1 组后独立聚类口径应为 4");
      const canvasCounts = Object.fromEntries(summaryAfterBody.canvases.map((c) => [c.id, c.count]));
      assert.equal(canvasCounts[canvasHist1], 1);
      assert.equal(canvasCounts[canvasHist2], 1);
      assert.equal(canvasCounts[canvasNew], 3);

      const summaryCanvasNew = await app.inject({
        method: "GET",
        url: `/projects/${p29ProjectId}/findings/summary?canvas_id=${canvasNew}`,
      });
      assert.equal(summaryCanvasNew.statusCode, 200);
      const summaryCanvasNewBody = summaryCanvasNew.json() as {
        total: number;
        project_total: number;
        distinct_by_cluster: number;
      };
      assert.equal(summaryCanvasNewBody.total, 3);
      assert.equal(summaryCanvasNewBody.project_total, 5);
      assert.equal(summaryCanvasNewBody.distinct_by_cluster, 3);

      // 4) 再次通过常规报告入口重跑新画布：历史与增量成员均保持不变
      await sql.begin((tx) => reportModule.maybeDispatchReport(tx as unknown as typeof sql, canvasNew));
      const rowsAfterSecondReport = await sql`
        SELECT finding_id, dedupe_cluster_id, canonical_finding_id, is_canonical
        FROM finding_research
        WHERE project_id = ${p29ProjectId}`;
      const afterSecondMap = Object.fromEntries(rowsAfterSecondReport.map((row) => [String(row.finding_id), row]));
      for (const fid of [histAId, histBId, newCrossDupId, newSimilarDiffId, newSameFileDiffId]) {
        assert.equal(afterSecondMap[fid]?.dedupe_cluster_id, p29Map[fid]?.dedupe_cluster_id);
        assert.equal(afterSecondMap[fid]?.canonical_finding_id, p29Map[fid]?.canonical_finding_id);
        assert.equal(afterSecondMap[fid]?.is_canonical, p29Map[fid]?.is_canonical);
      }
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
      await admin.end({ timeout: 5 });
    }
  });
}

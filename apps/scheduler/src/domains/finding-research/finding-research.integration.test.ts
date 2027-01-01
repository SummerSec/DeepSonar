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
      process.env.DEEPSONAR_MASTER_KEY = "22".repeat(32);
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

      // #2073 使用正式提案规范化逻辑，检验初次登记、重新读取与显式重聚类。
      const { normalizeFindingProposal, DEFAULT_FINDING_PROTOCOL } = await import("../../finding-protocol.js");
      const normalized = normalizeFindingProposal({
        title: "Existing issue", location: "sample.ts:8", summary: "TODO(crbug.com/123456)",
      }, DEFAULT_FINDING_PROTOCOL);
      assert.ok(normalized.tags?.includes("known_issue"));
      const taggedId = randomUUID();
      await sql`INSERT INTO findings (id,project_id,job_id,fingerprint,title,location,summary,severity,tags_json,verify_status)
        VALUES (${taggedId},${projectId},${jobId},'known-2073',${normalized.title},'sample.ts:8',
          'TODO(crbug.com/123456)','high',${sql.json(normalized.tags ?? [])},'pending')`;
      const checkKnown = async () => {
        const [known] = await sql`SELECT f.tags_json,f.severity,f.verify_status,r.priority_reason,r.priority_score
          FROM findings f JOIN finding_research r ON r.finding_id = f.id WHERE f.id = ${taggedId}`;
        const [other] = await sql`SELECT priority_score FROM finding_research WHERE finding_id = ${firstId}`;
        assert.ok(known.tags_json.includes("crbug.com/123456"));
        assert.equal(known.severity, "high");
        assert.equal(known.verify_status, "pending");
        assert.match(known.priority_reason, /已知问题/);
        assert.ok(Number(known.priority_score) < Number(other.priority_score));
      };
      await research.runFindingResearch(sql, { projectId, canvasId, kind: "pipeline" });
      await checkKnown();
      await research.runFindingResearch(sql, { projectId, canvasId, kind: "priority" });
      await checkKnown();
      const { reclusterProjectFindings } = await import("./recluster.js");
      await reclusterProjectFindings(sql, { projectId, dryRun: false });
      await checkKnown();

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
        url: `/projects/${p29ProjectId}/findings/summary?attention_scope=all`,
      });
      assert.equal(summaryAfterNew.statusCode, 200);
      const summaryAfterBody = summaryAfterNew.json() as {
        total: number;
        project_total: number;
        project_all_total: number;
        below_threshold_count: number;
        distinct_by_fingerprint: number;
        distinct_by_cluster: number;
        canvases: Array<{ id: string; count: number }>;
      };
      assert.equal(summaryAfterBody.total, 5, "attention_scope=all 下原始记录数必须保持 5 条");
      assert.equal(summaryAfterBody.project_total, 4, "默认活跃口径项目总量应排除 low 记录");
      assert.equal(summaryAfterBody.below_threshold_count, 1, "low 记录应计入 below_threshold_count");
      assert.equal(summaryAfterBody.project_all_total, 5);
      assert.equal(summaryAfterBody.distinct_by_fingerprint, 5, "5 条不同 fingerprint 保持 5");
      assert.equal(summaryAfterBody.distinct_by_cluster, 4, "5 条合并 1 组后独立聚类口径应为 4");
      const canvasCounts = Object.fromEntries(summaryAfterBody.canvases.map((c) => [c.id, c.count]));
      assert.equal(canvasCounts[canvasHist1], 1);
      assert.equal(canvasCounts[canvasHist2], 1);
      assert.equal(canvasCounts[canvasNew], 3);

      const summaryAfterActive = await app.inject({
        method: "GET",
        url: `/projects/${p29ProjectId}/findings/summary`,
      });
      assert.equal(summaryAfterActive.statusCode, 200);
      const summaryActiveBody = summaryAfterActive.json() as {
        total: number;
        project_total: number;
        project_all_total: number;
        below_threshold_count: number;
        distinct_by_cluster: number;
      };
      assert.equal(summaryActiveBody.total, 4, "默认活跃口径应排除 low 记录");
      assert.equal(summaryActiveBody.project_total, 4);
      assert.equal(summaryActiveBody.below_threshold_count, 1);
      assert.equal(summaryActiveBody.project_all_total, 5);
      assert.equal(summaryActiveBody.distinct_by_cluster, 3);

      const summaryCanvasNew = await app.inject({
        method: "GET",
        url: `/projects/${p29ProjectId}/findings/summary?canvas_id=${canvasNew}&attention_scope=all`,
      });
      assert.equal(summaryCanvasNew.statusCode, 200);
      const summaryCanvasNewBody = summaryCanvasNew.json() as {
        total: number;
        project_total: number;
        project_all_total: number;
        distinct_by_cluster: number;
      };
      assert.equal(summaryCanvasNewBody.total, 3);
      assert.equal(summaryCanvasNewBody.project_total, 4);
      assert.equal(summaryCanvasNewBody.project_all_total, 5);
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

      // #1725：项目级显式重聚类（dry-run / apply / 幂等 / 冲突保留原始结论）+ 跨画布查重 + 跨项目隔离 + emit_finding 重复候选回执
      const [lookupModule, graphQueryModule, reclusterModule] = await Promise.all([
        import("./lookup.js"),
        import("../../graph-query.js"),
        import("./recluster.js"),
      ]);
      const p1725 = randomUUID();
      const pOther = randomUUID();
      const cRound1 = randomUUID();
      const cRound2 = randomUUID();
      const cOther = randomUUID();
      const jRound1 = randomUUID();
      const jRound2 = randomUUID();
      const jOther = randomUUID();
      const nRound1 = randomUUID();
      const nRound2 = randomUUID();
      const nOther = randomUUID();
      const fRound1 = randomUUID();
      const fRound2 = randomUUID();
      const fClean1 = randomUUID();
      const fClean2 = randomUUID();
      const fDistinct = randomUUID();
      const fOtherProj = randomUUID();
      const artRound2 = randomUUID();
      const emitEventRound2 = randomUUID();
      const clOld1 = randomUUID();
      const clOld2 = randomUUID();
      const clOldClean1 = randomUUID();
      const clOldClean2 = randomUUID();
      const clOld3 = randomUUID();

      await sql`INSERT INTO projects (id, name) VALUES (${p1725}, 'chromium-1725'), (${pOther}, 'other-project-1725')`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json) VALUES
          (${cRound1}, ${p1725}, 'round 1', ${sql.json({})}),
          (${cRound2}, ${p1725}, 'round 2', ${sql.json({ network_policy: { allow_egress: false } })}),
          (${cOther}, ${pOther}, 'other proj canvas', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json) VALUES
          (${jRound1}, ${p1725}, ${cRound1}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})}),
          (${jRound2}, ${p1725}, ${cRound2}, 'audit', 'running', ${sql.json({})}, ${sql.json({ name: "audit", shared_assets_isolation_mode: "standard" })}),
          (${jOther}, ${pOther}, ${cOther}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})})`;
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status) VALUES
          (${nRound1}, ${cRound1}, ${jRound1}, 'finding', 'Round1 UAF', ${sql.json({})}, 'open'),
          (${nRound2}, ${cRound2}, ${jRound2}, 'finding', 'Round2 UAF', ${sql.json({})}, 'open'),
          (${nOther}, ${cOther}, ${jOther}, 'finding', 'Other Project UAF', ${sql.json({})}, 'open')`;
      await sql`
        INSERT INTO artifacts (id, project_id, canvas_id, job_id, node_id, artifact_key, kind, source_event_id, source_operation) VALUES
          (${artRound2}, ${p1725}, ${cRound2}, ${jRound2}, ${nRound2}, 'finding:1725-round2-uaf', 'security.vulnerability', ${emitEventRound2}, 'emit_finding')`;
      const longNoiseA = "第一轮调用栈跟踪与分析上下文记录：".repeat(70);
      const longNoiseB = "第二轮从不同入口复核并整理的细节描述：".repeat(70);
      await sql`
        INSERT INTO findings (id, project_id, job_id, artifact_id, node_id, fingerprint, title, severity, location, summary, category, verify_status, disposition, created_at) VALUES
          (${fRound1}, ${p1725}, ${jRound1}, NULL, ${nRound1}, 'fp-1725-1',
            'Blink DOM 节点销毁期间触发释放后使用（crbug.com/40068234）', 'medium',
            'chromium/src@9f8e7d6c5b4a:third_party/blink/renderer/core/dom/node.cc:120',
            ${`上游修复提交 fixed in commit a1b2c3d4e5f67890。${longNoiseA}`},
            NULL, 'confirmed', 'accepted', ${"2026-12-01T00:00:00.000Z"}),
          (${fRound2}, ${p1725}, ${jRound2}, ${artRound2}, ${nRound2}, 'fp-1725-2',
            '渲染进程元素生命周期异常导致悬空指针访问', 'high',
            'third_party/blink/renderer/core/dom/node.cc:120 (M159 9f8e7d6c5b4a)',
            ${`确认对应上游 Bug #40068234（修复提交 a1b2c3d4e5f6）。${longNoiseB}`},
            NULL, 'refuted', 'rejected_fp', ${"2026-12-02T00:00:00.000Z"}),
          (${fClean1}, ${p1725}, ${jRound1}, NULL, NULL, 'fp-1725-clean-1',
            'WebGPU 命令编码器并发释放越界（crbug.com/40077777）', 'medium',
            'chromium/src@9f8e7d6c5b4a:third_party/dawn/src/dawn/native/CommandEncoder.cpp:240',
            ${`第一轮确认上游 Bug 40077777。${longNoiseA}`},
            NULL, 'pending', 'open', ${"2026-12-02T12:00:00.000Z"}),
          (${fClean2}, ${p1725}, ${jRound2}, NULL, NULL, 'fp-1725-clean-2',
            'Dawn 命令缓冲区悬空指针解引用', 'medium',
            'third_party/dawn/src/dawn/native/CommandEncoder.cpp:240 (M159 9f8e7d6c5b4a)',
            ${`第二轮复核同源缺陷 crbug 40077777。${longNoiseB}`},
            NULL, 'pending', 'open', ${"2026-12-02T13:00:00.000Z"}),
          (${fDistinct}, ${p1725}, ${jRound1}, NULL, NULL, 'fp-1725-3',
            '同文件但不同上游 Bug 缺陷（crbug 40099999）', 'low',
            'third_party/blink/renderer/core/dom/node.cc:120',
            '不同于 crbug 40068234，本记录对应上游 Bug 40099999。',
            NULL, 'pending', 'open', ${"2026-12-03T00:00:00.000Z"}),
          (${fOtherProj}, ${pOther}, ${jOther}, NULL, ${nOther}, 'fp-1725-other',
            '其他项目的同上游 Bug 40068234 记录', 'critical',
            'third_party/blink/renderer/core/dom/node.cc:120',
            '跨项目隔离测试记录，对应 crbug 40068234，绝不得泄漏到项目 A。',
            NULL, 'confirmed', 'accepted', ${"2026-12-01T00:00:00.000Z"})`;
      // 模拟旧 v1 规则下全部各自 canonical，并预置非空 priority_score 以验证冲突保护不清空原优先级
      await sql`
        INSERT INTO finding_dedupe_clusters (id, project_id, canvas_id, canonical_finding_id) VALUES
          (${clOld1}, ${p1725}, ${cRound1}, ${fRound1}),
          (${clOld2}, ${p1725}, ${cRound2}, ${fRound2}),
          (${clOldClean1}, ${p1725}, ${cRound1}, ${fClean1}),
          (${clOldClean2}, ${p1725}, ${cRound2}, ${fClean2}),
          (${clOld3}, ${p1725}, ${cRound1}, ${fDistinct})`;
      await sql`
        INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason, priority_score) VALUES
          (${fRound1}, ${p1725}, ${cRound1}, ${clOld1}, ${fRound1}, true, 'legacy v1 singleton', 80),
          (${fRound2}, ${p1725}, ${cRound2}, ${clOld2}, ${fRound2}, true, 'legacy v1 singleton', 77),
          (${fClean1}, ${p1725}, ${cRound1}, ${clOldClean1}, ${fClean1}, true, 'legacy v1 singleton', 60),
          (${fClean2}, ${p1725}, ${cRound2}, ${clOldClean2}, ${fClean2}, true, 'legacy v1 singleton', 55),
          (${fDistinct}, ${p1725}, ${cRound1}, ${clOld3}, ${fDistinct}, true, 'legacy v1 singleton', 30)`;

      // 1) HTTP dry-run 重聚类：检出全部 2 组重复，标出冲突簇 apply_blocked，且绝不落库修改 finding_research 或 findings
      const dryRes = await app.inject({
        method: "POST",
        url: `/projects/${p1725}/finding-research/recluster`,
        payload: { dry_run: true },
      });
      assert.equal(dryRes.statusCode, 200, dryRes.payload);
      const dryBody = dryRes.json() as {
        dry_run: boolean;
        run_id: string | null;
        prompt_revision: string;
        summary: {
          total_findings: number;
          canonical_count: number;
          duplicate_count: number;
          cluster_count: number;
          duplicate_cluster_count: number;
          changed_count: number;
          conflict_cluster_count: number;
          opposing_verdict_cluster_count: number;
          skipped_opposing_verdict_cluster_count: number;
          skipped_opposing_verdict_finding_count: number;
        };
        conflicts: Array<{ conflict_dimensions: string[]; has_opposing_verdict: boolean; apply_blocked: boolean }>;
        skipped_finding_ids: string[];
      };
      assert.equal(dryBody.dry_run, true);
      assert.equal(dryBody.run_id, null);
      assert.equal(dryBody.prompt_revision, "finding-research-v2");
      assert.equal(dryBody.summary.total_findings, 5);
      assert.equal(dryBody.summary.canonical_count, 4);
      assert.equal(dryBody.summary.duplicate_count, 1);
      assert.equal(dryBody.summary.cluster_count, 4);
      assert.equal(dryBody.summary.duplicate_cluster_count, 2);
      assert.equal(dryBody.summary.changed_count, 1);
      assert.equal(dryBody.summary.conflict_cluster_count, 1);
      assert.equal(dryBody.summary.opposing_verdict_cluster_count, 1);
      assert.equal(dryBody.summary.skipped_opposing_verdict_cluster_count, 1);
      assert.equal(dryBody.summary.skipped_opposing_verdict_finding_count, 2);
      assert.equal(dryBody.conflicts[0]?.has_opposing_verdict, true);
      assert.equal(dryBody.conflicts[0]?.apply_blocked, true);
      assert.deepEqual(dryBody.skipped_finding_ids, [fRound1, fRound2].sort());
      const [stillOldCleanAfterDry] = await sql`SELECT is_canonical, canonical_finding_id FROM finding_research WHERE finding_id = ${fClean2}`;
      assert.equal(stillOldCleanAfterDry?.is_canonical, true, "dry-run 绝不得改写数据库");

      // 2) HTTP apply 重聚类：无相反结论簇正常落库合并；confirmed / rejected_fp 冲突对保持原归属与独立可见性
      const applyRes = await app.inject({
        method: "POST",
        url: `/projects/${p1725}/finding-research/recluster`,
        payload: { dry_run: false },
      });
      assert.equal(applyRes.statusCode, 200, applyRes.payload);
      const applyBody = applyRes.json() as {
        dry_run: boolean;
        run_id: string | null;
        summary: {
          changed_count: number;
          skipped_opposing_verdict_cluster_count: number;
          skipped_opposing_verdict_finding_count: number;
        };
        skipped_finding_ids: string[];
      };
      assert.equal(applyBody.dry_run, false);
      assert.ok(applyBody.run_id);
      assert.equal(applyBody.summary.changed_count, 1);
      assert.equal(applyBody.summary.skipped_opposing_verdict_cluster_count, 1);
      assert.equal(applyBody.summary.skipped_opposing_verdict_finding_count, 2);
      assert.deepEqual(applyBody.skipped_finding_ids, [fRound1, fRound2].sort());

      // 2a) 冲突对（confirmed vs rejected_fp）：两条记录保持各自原归属、原 cluster 与原 priority_score，保留独立可见性
      const conflictRowsAfterApply = await sql`
        SELECT r.finding_id, r.is_canonical, r.canonical_finding_id, r.dedupe_cluster_id,
               r.canvas_id, r.priority_score, r.dedupe_reason,
               f.verify_status, f.disposition, f.severity
        FROM finding_research r
        JOIN findings f ON f.id = r.finding_id
        WHERE r.finding_id IN (${fRound1}, ${fRound2})`;
      const conflictById = Object.fromEntries(conflictRowsAfterApply.map((row) => [String(row.finding_id), row]));
      assert.equal(conflictById[fRound1]?.is_canonical, true, "冲突对 confirmed 记录必须保持独立 canonical");
      assert.equal(conflictById[fRound1]?.canonical_finding_id, fRound1);
      assert.equal(conflictById[fRound1]?.dedupe_cluster_id, clOld1);
      assert.equal(Number(conflictById[fRound1]?.priority_score), 80);
      assert.equal(conflictById[fRound1]?.dedupe_reason, "legacy v1 singleton");
      assert.equal(conflictById[fRound1]?.verify_status, "confirmed");
      assert.equal(conflictById[fRound1]?.disposition, "accepted");

      assert.equal(conflictById[fRound2]?.is_canonical, true, "冲突对 rejected_fp 记录必须保持独立 canonical，不得折叠");
      assert.equal(conflictById[fRound2]?.canonical_finding_id, fRound2);
      assert.equal(conflictById[fRound2]?.dedupe_cluster_id, clOld2);
      assert.equal(conflictById[fRound2]?.canvas_id, cRound2);
      assert.equal(Number(conflictById[fRound2]?.priority_score), 77, "跳过的冲突成员不得清空原 priority_score");
      assert.equal(conflictById[fRound2]?.dedupe_reason, "legacy v1 singleton");
      assert.equal(conflictById[fRound2]?.verify_status, "refuted", "重聚类绝不得改写原始 verify_status");
      assert.equal(conflictById[fRound2]?.disposition, "rejected_fp", "重聚类绝不得改写原始 disposition");
      assert.equal(conflictById[fRound2]?.severity, "high", "重聚类绝不得改写原始 severity");

      const [fRound1Detail, fRound2Detail] = await Promise.all([
        app.inject({ method: "GET", url: `/findings/${fRound1}` }),
        app.inject({ method: "GET", url: `/findings/${fRound2}` }),
      ]);
      assert.equal(fRound1Detail.statusCode, 200);
      assert.equal(fRound2Detail.statusCode, 200);
      assert.deepEqual(
        (fRound1Detail.json() as { cluster_members: Array<{ finding_id: string }> }).cluster_members.map((m) => m.finding_id),
        [fRound1],
        "冲突对 confirmed 记录详情视图保持独立单成员",
      );
      assert.deepEqual(
        (fRound2Detail.json() as { cluster_members: Array<{ finding_id: string }> }).cluster_members.map((m) => m.finding_id),
        [fRound2],
        "冲突对 rejected_fp 记录详情视图保持独立单成员",
      );

      // 2b) 无相反结论重复对：正常合并，保留成员自身 canvas_id、清空旧 priority_score、清理孤立旧 cluster
      const [clean2AfterApply] = await sql`
        SELECT r.is_canonical, r.canonical_finding_id, r.canvas_id, r.priority_score
        FROM finding_research r
        WHERE r.finding_id = ${fClean2}`;
      assert.equal(clean2AfterApply?.is_canonical, false);
      assert.equal(clean2AfterApply?.canonical_finding_id, fClean1);
      assert.equal(clean2AfterApply?.canvas_id, cRound2, "重聚类必须保留成员自身所属 canvas_id");
      assert.equal(clean2AfterApply?.priority_score, null, "转为非 canonical 后必须清空旧 priority_score");

      const remainingClusters = await sql`
        SELECT id FROM finding_dedupe_clusters WHERE project_id = ${p1725}`;
      assert.equal(remainingClusters.length, 4, "无冲突合并后孤立旧 cluster 必须清理干净，且冲突对原 cluster 必须保留");
      const summaryAfterRecluster = await app.inject({
        method: "GET",
        url: `/projects/${p1725}/findings/summary?attention_scope=all`,
      });
      assert.equal(summaryAfterRecluster.statusCode, 200);
      assert.equal((summaryAfterRecluster.json() as { distinct_by_cluster: number }).distinct_by_cluster, 4);

      // 3) 幂等性验证：连续第二次执行重聚类 changed_count 必须为 0
      const secondApply = await reclusterModule.reclusterProjectFindings(sql, { projectId: p1725, dryRun: false });
      assert.equal(secondApply.summary.changed_count, 0, "连续执行重聚类必须幂等");
      assert.equal(secondApply.summary.canonical_count, 4);
      assert.equal(secondApply.summary.skipped_opposing_verdict_finding_count, 2);

      // 4) 跨画布查重与跨项目隔离：画布 2 的 Job 通过 graph_query(kind=findings, scope=project) 可看到画布 1 的同源记录，绝不看到其他项目
      const crossLookup = await graphQueryModule.executeGraphQuery({
        jobId: jRound2,
        canvasId: cRound2,
        payload: {
          kind: "findings",
          scope: "project",
          query: "crbug 40068234",
          location: "third_party/blink/renderer/core/dom/node.cc:120 (M159 9f8e7d6c5b4a)",
          limit: 10,
        },
        scope: "agent",
      });
      assert.equal(crossLookup.accepted, true);
      const lookupItems = crossLookup.items as Array<Record<string, unknown>>;
      assert.ok(lookupItems.some((item) => item.finding_id === fRound1 && item.same_canvas === false), "画布 2 Job 必须看到画布 1 同源记录");
      assert.ok(!lookupItems.some((item) => item.finding_id === fOtherProj), "跨项目隔离：项目 A 查重绝不得返回项目 B 的同 Bug 记录");
      assert.ok(!lookupItems.some((item) => item.finding_id === fDistinct), "明确不同上游 Bug 的记录不得命中查重");
      assert.ok(lookupItems.every((item) => !("summary" in item)), "查重只读摘要不得泄出全文 summary");
      assert.ok(!crossLookup.referable_ids.includes(nRound1), "跨画布节点不得进入 referable_ids");
      assert.ok(crossLookup.referable_ids.includes(nRound2), "当前画布命中节点保留在 referable_ids");

      // 5) emit_finding 重复候选非阻断回执：按 source_event_id 精确定位 fRound2（即使同 Job 有更新记录），并验证兜底回落至最新 fClean2
      const receipt = await lookupModule.readEmitFindingDuplicateReceipt(sql, {
        jobId: jRound2,
        projectId: p1725,
        canvasId: cRound2,
        eventId: emitEventRound2,
      });
      assert.equal(receipt.finding_id, fRound2);
      assert.equal(receipt.canonical_finding_id, fRound2);
      assert.equal(receipt.is_canonical, true);
      assert.ok((receipt.duplicate_candidates ?? []).some((item) => item.finding_id === fRound1 && item.same_canvas === false));
      assert.ok(!(receipt.duplicate_candidates ?? []).some((item) => item.finding_id === fOtherProj), "emit_finding 重复提示必须严格项目隔离");
      assert.match(receipt.duplicate_warning ?? "", /疑似重复 Finding/);

      const fallbackReceipt = await lookupModule.readEmitFindingDuplicateReceipt(sql, {
        jobId: jRound2,
        projectId: p1725,
        canvasId: cRound2,
        eventId: randomUUID(),
      });
      assert.equal(fallbackReceipt.finding_id, fClean2);
      assert.equal(fallbackReceipt.canonical_finding_id, fClean1);
      assert.equal(fallbackReceipt.is_canonical, false);
      assert.ok((fallbackReceipt.duplicate_candidates ?? []).some((item) => item.finding_id === fClean1 && item.same_canvas === false));

      // 6) #2017 阶段 2：graph_query(kind="finding_detail", scope="project", finding_id)
      //    同项目跨画布只读详情（优先最新 succeeded 报告 + 密钥脱敏 + 无 raw_json + 空 referable_ids + 扣预算）
      //    以及跨项目/verify 盲审作用域硬拒绝
      const [{ createHash }, { mkdir, writeFile, rm }, nodePath, { config }] = await Promise.all([
        import("node:crypto"),
        import("node:fs/promises"),
        import("node:path"),
        import("../../config.js"),
      ]);
      const detailReportRelUri = `reports/test-2017-${fRound1}.md`;
      const detailReportAbs = nodePath.resolve(config.storage.blobDir, detailReportRelUri);
      const detailReportMarkdown = "# 跨画布原语报告\n\n通过对象析构顺序差异可获得受控释放原语。";
      const detailReportSha = createHash("sha256").update(detailReportMarkdown).digest("hex");
      await mkdir(nodePath.dirname(detailReportAbs), { recursive: true });
      await writeFile(detailReportAbs, detailReportMarkdown, "utf8");
      try {
        await sql`
          UPDATE findings
          SET evidence_refs_json = ${sql.json([
            {
              kind: "http_request",
              path: "/api/dom/free",
              token: "secret-tok",
              secret: "secret-val",
              password: "secret-pw",
              authorization: "Bearer xyz",
              credential: "cred-val",
              api_key: "key-val",
              cookie: "sid=abc",
              nested: { safe: "keep", apiKey: "nested-key" },
            },
          ] as never)}
          WHERE id = ${fRound1}`;
        await sql`
          INSERT INTO finding_reports (
            finding_id, canvas_id, project_id, version, status,
            input_uri, input_sha256, markdown_uri, markdown_sha256
          ) VALUES (
            ${fRound1}, ${cRound1}, ${p1725}, 1, 'succeeded',
            'reports/input-1.json', ${detailReportSha}, ${detailReportRelUri}, ${detailReportSha}
          )`;
        const maxCalls = 5;
        const maxBytes = 65_536;
        const detailRes = await graphQueryModule.executeGraphQuery({
          jobId: jRound2,
          canvasId: cRound2,
          payload: {
            kind: "finding_detail",
            scope: "project",
            finding_id: fRound1,
          },
          scope: "agent",
          maxCalls,
          maxBytes,
        });
        assert.equal(detailRes.accepted, true);
        assert.equal(detailRes.kind, "finding_detail");
        assert.deepEqual(detailRes.referable_ids, [], "跨画布单条详情不得污染 referable_ids");
        assert.ok(detailRes.budget.calls_left !== null && detailRes.budget.calls_left < maxCalls, "finding_detail 必须扣减 graph_query 调用预算");
        assert.ok((detailRes.budget.bytes_left ?? 0) < maxBytes, "finding_detail 必须扣减字节预算");
        const detailItem = detailRes.items[0] as Record<string, unknown>;
        assert.equal(detailItem.id, fRound1);
        assert.equal(detailItem.origin_canvas_id, cRound1);
        assert.equal(detailItem.origin_job_id, jRound1);
        assert.equal(detailItem.same_canvas, false);
        assert.equal(detailItem.content_source, "finding_report");
        assert.equal(detailItem.report_version, 1);
        assert.equal(detailItem.report_markdown_sha256, detailReportSha);
        assert.equal(detailItem.summary, detailReportMarkdown);
        assert.ok(!("raw_json" in detailItem), "不得透出 raw_json");
        assert.ok(!("node_id" in detailItem), "不得透出原画布 node_id");
        const evidenceStr = JSON.stringify(detailItem.evidence_refs);
        for (const forbidden of ["secret-tok", "secret-val", "secret-pw", "Bearer xyz", "cred-val", "key-val", "sid=abc", "nested-key"]) {
          assert.ok(!evidenceStr.includes(forbidden), `脱敏后不得泄露敏感值 ${forbidden}`);
        }
        assert.ok(evidenceStr.includes("/api/dom/free") && evidenceStr.includes("keep"));

        // #2055 在同一份可读报告上区分角色盲审、冻结模式盲审和普通 Job。
        const { createJob } = await import("../../core.js");
        const { PlatformRuntimeHandlerError } = await import("../platform-api/registry.js");
        const list = { kind: "findings", scope: "project" };
        const detail = { kind: "finding_detail", scope: "project", finding_id: fRound1 };
        const isScopeRejection = (error: unknown) => {
          assert.ok(error instanceof PlatformRuntimeHandlerError);
          assert.equal(error.code, "OPERATION_REJECTED");
          assert.deepEqual(error.rejection, {
            statusCode: 422, errorCode: "invalid_payload", retryable: true, path: "scope", next_action: error.message,
          });
          for (const marker of [fRound1, cRound1, "Blink DOM", "上游修复提交", "跨画布原语报告"]) {
            assert.ok(!error.message.includes(marker));
          }
          return true;
        };

        // #2146 不传运行时角色或隔离信息，单独验证数据库中的每个盲审信号和损坏快照。
        const standard = { name: "audit", shared_assets_isolation_mode: "standard" };
        for (const [type, snapshot] of [
          ["verify_finding", standard],
          ["verify", standard],
          ["review", standard],
          ["audit", { ...standard, name: "verify" }],
          ["audit", { ...standard, name: "review" }],
          ["audit", { name: "audit", shared_assets_isolation_mode: "independent_review" }],
          ["audit", { name: "audit", shared_assets_policy: { isolation_mode: "independent_review" } }],
          ["audit", { ...standard, shared_assets_policy: { isolation_mode: "independent_review" } }],
          ["audit", { ...standard, shared_assets_isolation_mode: "invalid" }],
          ["audit", { ...standard, shared_assets_policy: null }],
          ["audit", { ...standard, name: null }],
          ["audit", { name: "audit" }],
          ["audit", {}],
          ["audit", "损坏的快照"],
        ] as const) {
          const jobId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${jobId}, ${p1725}, ${cRound2}, ${type}, 'running', ${sql.json(snapshot)})`;
          for (const payload of [list, detail]) {
            await assert.rejects(graphQueryModule.executeGraphQuery({ jobId, canvasId: cRound2, payload }), isScopeRejection);
          }
        }
        for (const [type, sharedAssetIsolationMode, blind] of [
          ["review", "standard", true],
          ["review", "independent_review", true],
          ["audit", "independent_review", true],
          ["audit", "standard", false],
          ["hub_reason", "catalog_readonly", false],
        ] as const) {
          const { job } = await createJob({ projectId: p1725, canvasId: cRound2, type, sharedAssetIsolationMode });
          assert.ok(job);
          const frozen = job.agent_snapshot_json;
          assert.equal(frozen.name, type);
          assert.ok(frozen.platform_tools.includes("graph_query"));
          assert.equal(frozen.shared_assets_isolation_mode, sharedAssetIsolationMode);
          const query = (payload: unknown) => graphQueryModule.executeGraphQuery({
            jobId: job.id,
            jobType: job.type,
            canvasId: cRound2,
            scope: frozen.role_kind === "hub" ? "hub" : "agent",
            roleKind: frozen.role_kind,
            roleName: frozen.name,
            isolationMode: frozen.shared_assets_isolation_mode,
            payload,
          });
          if (blind) {
            for (const payload of [list, detail]) {
              await assert.rejects(query(payload), isScopeRejection);
              await assert.rejects(graphQueryModule.executeGraphQuery({ jobId: job.id, canvasId: cRound2, payload }), isScopeRejection);
            }
            const local = await query({ kind: "findings", scope: "canvas" });
            assert.ok(local.referable_ids.includes(nRound2));
            assert.ok(!JSON.stringify(local).includes(fRound1));
          } else {
            assert.partialDeepStrictEqual((await query(list)).items, [{ finding_id: fRound1, same_canvas: false }]);
            assert.partialDeepStrictEqual((await query(detail)).items, [{ id: fRound1, summary: detailReportMarkdown }]);
          }
        }

        // 最新 succeeded 报告文件不可读时安全回退到 findings.summary 并标记 omitted.report_fallback
        await sql`
          INSERT INTO finding_reports (
            finding_id, canvas_id, project_id, version, status,
            input_uri, input_sha256, markdown_uri, markdown_sha256
          ) VALUES (
            ${fRound1}, ${cRound1}, ${p1725}, 2, 'succeeded',
            'reports/input-2.json', ${detailReportSha}, ${`reports/missing-2017-${fRound1}.md`}, ${detailReportSha}
          )`;
        const fallbackDetail = await graphQueryModule.executeGraphQuery({
          jobId: jRound2,
          canvasId: cRound2,
          payload: {
            kind: "finding_detail",
            scope: "project",
            finding_id: fRound1,
          },
          scope: "agent",
          maxCalls: 5,
          maxBytes: 65_536,
        });
        assert.equal(fallbackDetail.accepted, true);
        assert.equal((fallbackDetail.items[0] as Record<string, unknown>).content_source, "finding_summary");
        assert.equal(fallbackDetail.omitted.report_fallback, 1);
        assert.equal(fallbackDetail.budget.calls_left, (detailRes.budget.calls_left ?? 0) - 1, "连续调用 finding_detail 必须逐次扣减调用预算");
        assert.ok((fallbackDetail.budget.bytes_left ?? 0) < (detailRes.budget.bytes_left ?? 0), "连续调用 finding_detail 必须逐次扣减字节预算");

        // 跨项目 Finding UUID 硬拒绝（422 invalid_payload）
        await assert.rejects(
          () => graphQueryModule.executeGraphQuery({
            jobId: jRound2,
            canvasId: cRound2,
            payload: { kind: "finding_detail", scope: "project", finding_id: fOtherProj },
            scope: "agent",
          }),
          (err: unknown) => {
            const rejection = (err as { rejection?: { statusCode?: number; errorCode?: string } })?.rejection;
            return rejection?.statusCode === 422 && rejection?.errorCode === "invalid_payload";
          },
        );

        // verify 盲审作用域硬拒绝（422 invalid_payload）
        await assert.rejects(
          () => graphQueryModule.executeGraphQuery({
            jobId: jRound2,
            canvasId: cRound2,
            payload: { kind: "finding_detail", scope: "project", finding_id: fRound1 },
            scope: "verify",
          }),
          (err: unknown) => {
            const rejection = (err as { rejection?: { statusCode?: number; errorCode?: string } })?.rejection;
            return rejection?.statusCode === 422 && rejection?.errorCode === "invalid_payload";
          },
        );
      } finally {
        await rm(detailReportAbs, { force: true }).catch(() => {});
      }
      // #2101 独立项目，两画布并发建簇，删除主记录后移交并重新排序。
      for (const retry of [false, true]) {
        const project = randomUUID();
        const source = randomUUID(), survivor = randomUUID();
        const left = randomUUID(), right = randomUUID();
        const primary = randomUUID(), member = randomUUID();
        const credentialId = randomUUID();
        const modelId = "vendor/model-a";
        const encrypted = (await import("../../credentials.js")).encryptSecret(randomUUID());

        await sql`
          INSERT INTO credentials (
            id, name, kind, provider, project_id, ciphertext, nonce, auth_tag,
            fingerprint, last4, status, agent_cli, settings_config_json
          ) VALUES (
            ${credentialId}, 'cluster fixture', 'llm_provider', 'openai', NULL,
            ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.auth_tag},
            ${credentialId.slice(0, 16)}, 'test', 'active', 'pi',
            ${sql.json({ providers: { custom: { api: "openai-completions", models: [{ id: modelId }] } } })}
          )`;
        await sql`
          UPDATE role_configs SET agent_cli = 'pi', model = ${modelId}, version = version + 1
          WHERE project_id IS NULL
            AND role_id = (SELECT id FROM agent_roles WHERE name = 'hub_reason')`;
        await sql`
          INSERT INTO projects (id, name, config_json)
          VALUES (${project}, 'cluster ownership', ${sql.json({
            enabled_agent_clis: ["pi"],
            default_agent_cli: "pi",
            default_credential_id: credentialId,
            default_model_ref: modelId,
          })})`;
        await sql`INSERT INTO canvases (id,project_id,title,target_json) VALUES
          (${source},${project},'A','{"network_policy":{"allow_egress":false}}'),(${survivor},${project},'B','{}')`;
        await sql`INSERT INTO jobs (id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES
          (${left},${project},${source},'audit','succeeded','{}'),(${right},${project},${survivor},'audit','succeeded','{}')`;
        await sql`INSERT INTO findings (id,project_id,job_id,fingerprint,title,location,category,severity,created_at) VALUES
          (${primary},${project},${left},'a','Repeated report','demo.ts:1','other','low',now()-interval '1 hour'),
          (${member},${project},${right},'b','Repeated report','demo.ts:1','other','low',now())`;
        const run = (id: string) => research.runFindingResearch(sql, { canvasId: id, projectId: project, kind: "pipeline" });
        const concurrent = await Promise.all([run(source), run(survivor)]);
        assert.ok(concurrent.every(result => result.status !== "failed"), JSON.stringify(concurrent));
        const groups = await sql`SELECT id FROM finding_dedupe_clusters WHERE project_id = ${project}`;
        assert.equal(groups.length, 1);
        if (!retry) {
          const { rebuildSchemaToLatest } = await import("../../schema-rebuild.js");
          await sql.begin(async tx => {
            await tx`DROP INDEX finding_dedupe_clusters_canonical_uniq`;
            await tx`INSERT INTO finding_dedupe_clusters(project_id,canvas_id,canonical_finding_id)
              VALUES (${project},${survivor},${primary})`;
            await assert.rejects(rebuildSchemaToLatest(tx as never, { mode: "plan", force: true }),
              /finding_cluster_review_required/);
            assert.equal((await tx`SELECT id FROM finding_dedupe_clusters WHERE project_id=${project}`).length, 2);
            await tx`DELETE FROM finding_dedupe_clusters WHERE project_id=${project} AND canvas_id=${survivor}`;
            await tx`CREATE UNIQUE INDEX finding_dedupe_clusters_canonical_uniq
              ON finding_dedupe_clusters(project_id,canonical_finding_id)`;
          });
        }
        const deleted = await app.inject(retry
          ? { method: "POST", url: `/tasks/${source}/retry` }
          : { method: "DELETE", url: `/tasks/${source}` });
        assert.equal(deleted.statusCode, retry ? 201 : 200, deleted.payload);
        const [moved] = await sql`SELECT * FROM finding_research WHERE finding_id = ${member}`;
        assert.equal(moved.is_canonical, true);
        assert.equal(moved.canonical_finding_id, member);
        assert.equal(moved.dedupe_cluster_id, groups[0].id);
        await run(survivor);
        const [ranked] = await sql`SELECT priority_score FROM finding_research WHERE finding_id = ${member}`;
        assert.ok(ranked.priority_score != null);
        await sql`DELETE FROM finding_dedupe_clusters WHERE id = ${groups[0].id}`;
        await sql`UPDATE finding_research SET is_canonical=false, canonical_finding_id=null WHERE finding_id = ${member}`;
        await run(survivor);
        const [restored] = await sql`SELECT * FROM finding_research WHERE finding_id = ${member}`;
        assert.ok(restored.is_canonical && restored.dedupe_cluster_id && restored.canonical_finding_id === member);
      }
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
      await admin.end({ timeout: 5 });
    }
  });
}

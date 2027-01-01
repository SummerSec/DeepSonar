import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("Verify eligibility integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("waiting evidence round wakes Hub for never-verified pending then progresses after review/test evidence", async (t) => {
    // Install the explicit URL before importing scheduler modules so a local
    // .env can never redirect this test to an existing database.
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("./db.js");
    const { fixedPriorityForJob, maybeTriggerHub, patchCanvasConvergence, readCanvasConvergence } = await import("./core.js");
    const { buildReportInput, maybeDispatchReport, refreshTaskReport } = await import("./report.js");
    const {
      canvasFindingsConverged,
      closeVerifyRound,
      createVerifyRound,
      evaluateAnalysisCompleteGate,
      evaluateFollowup,
      settleCanvasFindingsAtGuardrail,
    } = await import("./verify.js");
    await migrate();
    const createRound = (opts: Parameters<typeof createVerifyRound>[1]) => sql.begin((tx) => {
      // SAFETY: this is a real TransactionSql; verification uses its Job/Canvas
      // locks and nested report savepoint, matching the production callers.
      return createVerifyRound(tx as unknown as typeof sql, opts);
    });

    const projectId = randomUUID();
    const canvasId = `verify-eligibility-${randomUUID()}`;
    const originJobId = randomUUID();
    const findingId = randomUUID();
    let lowCanvasId: string | null = null;
    let lowFindingId: string | null = null;
    const thresholdFindingIds: string[] = [];
    const noProgressFindingIds: string[] = [];
    const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };
    try {
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, ${`verify-eligibility-${projectId}`}, ${sql.json({ rules: { minVerifySeverity: "high" } })})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'Verify eligibility integration', ${sql.json({ network_policy: { allow_egress: false } })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, payload_json, agent_snapshot_json)
        VALUES (${originJobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded',
          ${fixedPriorityForJob({ type: 'audit', purpose: 'discovery' })}, ${sql.json({})}, ${sql.json(snapshot)})`;
      const [findingNode] = await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'finding', 'missing evidence finding', 'pending', ${sql.json({})})
        RETURNING id`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, summary, profile)
        VALUES (${findingId}, ${projectId}, ${originJobId}, ${findingNode.id as string},
          ${`verify-eligibility-${findingId}`}, 'missing evidence finding', 'high', 'integration finding', 'security.vulnerability')`;

      const finding = (await sql`SELECT * FROM findings WHERE id = ${findingId}`)[0] as Record<string, unknown>;
      const first = await createRound({
        projectId,
        canvasId,
        finding,
        parentJobId: originJobId,
        followupDepth: 0,
        priorityBase: 0,
      });
      assert.equal(first, null);
      const [waiting] = await sql`
        SELECT verify_job_id, status, requirements_json
        FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
      assert.equal(waiting.verify_job_id, null);
      assert.equal(waiting.status, "pending");
      assert.equal((waiting.requirements_json as Record<string, unknown>).eligibility, "waiting_evidence");
      assert.equal((await canvasFindingsConverged(sql, canvasId, { projectId })).ok, false);

      const dummyJob = {
        id: originJobId,
        project_id: projectId,
        canvas_id: canvasId,
        type: "audit",
        priority: fixedPriorityForJob({ type: "audit", purpose: "discovery" }),
      };
      await sql.begin(async (tx) => maybeTriggerHub(tx as unknown as typeof sql, dummyJob));
      const [{ first_hub_count }] = await sql`
        SELECT COUNT(*)::int AS first_hub_count FROM jobs
        WHERE canvas_id = ${canvasId} AND type = 'hub_reason'`;
      assert.equal(first_hub_count, 1);
      await sql`
        UPDATE jobs SET status = 'succeeded', finished_at = now()
        WHERE canvas_id = ${canvasId} AND type = 'hub_reason'`;
      // #574: never-verified pending may re-wake up to N hub attempts even when
      // the evidence signature is unchanged (signature gate alone must not stall).
      await sql.begin(async (tx) => maybeTriggerHub(tx as unknown as typeof sql, dummyJob));
      const [{ second_hub_count }] = await sql`
        SELECT COUNT(*)::int AS second_hub_count FROM jobs
        WHERE canvas_id = ${canvasId} AND type = 'hub_reason'`;
      assert.equal(second_hub_count, 2);
      await sql`
        UPDATE jobs SET status = 'succeeded', finished_at = now()
        WHERE canvas_id = ${canvasId} AND type = 'hub_reason' AND status = 'pending'`;
      // Past escalate floor: no third Hub; canvas stops with paused_reason instead.
      await sql.begin(async (tx) => maybeTriggerHub(tx as unknown as typeof sql, dummyJob));
      const [{ stalled_hub_count }] = await sql`
        SELECT COUNT(*)::int AS stalled_hub_count FROM jobs
        WHERE canvas_id = ${canvasId} AND type = 'hub_reason'`;
      assert.equal(stalled_hub_count, 2);
      const conv = await readCanvasConvergence(sql, canvasId);
      assert.equal(conv.auto_stopped, true);
      assert.match(String(conv.paused_reason ?? ""), /^verify_unclosed:/);
      // Resume for the evidence-progress path below (manual/force clears stop).
      await patchCanvasConvergence(sql, canvasId, {
        auto_stopped: false,
        paused_reason: undefined,
        paused_at: undefined,
      });
      // Finding was escalated to needs_human on stall — reopen as pending waiting_evidence
      // so the rest of this fixture can still exercise evidence → verify progress.
      await sql`
        UPDATE findings SET verify_status = 'pending', updated_at = now()
        WHERE id = ${findingId}`;
      await sql`
        UPDATE finding_verification_rounds
        SET status = 'pending', final_outcome = NULL, error = NULL, finished_at = NULL,
            requirements_json = (requirements_json - 'hub_evidence_signature') - 'hub_gate_fingerprint' - 'hub_wake_attempts'
              || ${sql.json({ eligibility: "waiting_evidence" } as never)}
        WHERE finding_id = ${findingId}`;

      const reviewJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, payload_json, agent_snapshot_json)
        VALUES (${reviewJobId}, ${projectId}, ${canvasId}, 'review', 'succeeded',
          ${fixedPriorityForJob({ type: 'review', purpose: 'convergence_evidence' })}, ${sql.json({})}, ${sql.json(snapshot)})`;
      const [reviewNode] = await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json, verification_status)
        VALUES (${canvasId}, ${reviewJobId}, 'fact', 'review evidence', 'succeeded', ${sql.json({
          verification: {
            finding_id: findingId, evidence_kind: "review", outcome: "supports",
            subject_revision: "integration-revision",
            expected: "Cross-user requests are denied by the ownership check",
            actual: "The request handler reaches victim data without checking ownership",
          },
        })}, 'unverified')
        RETURNING id`;
      const [afterReviewFinding] = await sql`SELECT * FROM findings WHERE id = ${findingId}`;
      const afterReview = await createRound({
        projectId,
        canvasId,
        finding: afterReviewFinding as Record<string, unknown>,
        parentJobId: reviewJobId,
        followupDepth: 1,
        priorityBase: 0,
      });
      assert.equal(afterReview, null);

      const testJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, payload_json, agent_snapshot_json)
        VALUES (${testJobId}, ${projectId}, ${canvasId}, 'test', 'succeeded',
          ${fixedPriorityForJob({ type: 'test', purpose: 'convergence_evidence' })}, ${sql.json({})}, ${sql.json(snapshot)})`;
      const [testNode] = await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json, verification_status)
        VALUES (${canvasId}, ${testJobId}, 'fact', 'runtime evidence', 'succeeded', ${sql.json({
          verification: {
            finding_id: findingId,
            evidence_kind: "test",
            outcome: "supports",
            subject_revision: "integration-revision",
            steps: ["Request another user's record with an authenticated test account"],
            expected: "403 Forbidden",
            actual: "200 OK with the other user's record",
          },
        })}, 'unverified')
        RETURNING id`;
      // A structured review/test pair can pass the inner Fact gate while the
      // full security confirmation contract is still incomplete.
      const [incompleteFinding] = await sql`SELECT * FROM findings WHERE id = ${findingId}`;
      assert.equal(await createRound({
        projectId, canvasId, finding: incompleteFinding as Record<string, unknown>,
        parentJobId: testJobId, followupDepth: 2, priorityBase: 0,
      }), null);
      await t.test("#2098 independent facts bind observable metadata, preserve decisions and support audited rollback", async () => {
        const { default: Fastify } = await import("fastify");
        const { registerFindingVerificationRoutes } = await import("./domains/finding-verification/routes.js");
        const app = Fastify();
        let allowed = projectId;
        app.addHook("onRequest", async request => {
          request.actor = { type: "user", id: "reviewer", name: "reviewer", projectId: allowed,
            scopes: ["findings:read", "findings:write"] };
        });
        registerFindingVerificationRoutes(app);
        const read = async () => (await sql`SELECT severity, disposition, verify_status,
          raw_json->'verification_metadata' AS metadata FROM findings WHERE id=${findingId}`)[0];
        const post = (payload: Record<string, unknown>) => app.inject({
          method: "POST", url: "/findings/" + findingId + "/verification-metadata", payload,
        });
        try {
          const before = await read();
          const fields = {
            subject_revision: "integration-revision",
            scope: { canvas_id: canvasId, source_job_id: originJobId, asset_version_ids: [] },
            anchors: { review_fact_id: reviewNode.id, test_fact_id: testNode.id },
          };
          assert.deepEqual(before.metadata.fields, fields);
          assert.equal(before.metadata.reversible, true);
          const undo = { action: "revert", expected_change_id: before.metadata.change_id };
          allowed = randomUUID();
          assert.equal((await post(undo)).statusCode, 404);
          allowed = projectId;
          const reverted = await post(undo);
          assert.equal(reverted.statusCode, 200, reverted.body);
          assert.equal(reverted.json().fields, null);
          assert.equal((await post(undo)).statusCode, 409);
          const correct = { action: "correct", expected_change_id: reverted.json().change_id, fields };
          for (const patch of [{ severity: "low" }, { disposition: "resolved" }]) {
            assert.equal((await post({ ...correct, fields: { ...fields, ...patch } })).statusCode, 400);
          }
          for (const patch of [{ subject_revision: "other" }, { anchors: { ...fields.anchors, test_fact_id: randomUUID() } },
            { scope: { ...fields.scope, source_job_id: randomUUID() } }]) {
            assert.equal((await post({ ...correct, fields: { ...fields, ...patch } })).statusCode, 409);
          }
          await sql`UPDATE canvas_nodes SET body_json=jsonb_set(body_json,'{verification,outcome}','"refutes"') WHERE id=${reviewNode.id}`;
          assert.equal((await post(correct)).statusCode, 409, "conflicting evidence must not authorize a correction");
          await sql`UPDATE canvas_nodes SET body_json=jsonb_set(body_json,'{verification,outcome}','"supports"') WHERE id=${reviewNode.id}`;
          assert.equal((await post(correct)).statusCode, 200);
          assert.equal((await post(correct)).statusCode, 409, "old version cannot be replayed");
          const after = await read();
          assert.deepEqual(after.metadata.fields, fields);
          assert.deepEqual([after.severity, after.disposition, after.verify_status],
            [before.severity, before.disposition, before.verify_status]);
          const history = await sql`SELECT actor_id,before_json,after_json FROM audit_logs WHERE project_id=${projectId}
            AND resource_id=${findingId} AND action LIKE 'finding.verification_metadata.%' ORDER BY id`;
          assert.equal(history.length, 3);
          assert.equal(history[0].actor_id, "scheduler");
          assert.deepEqual(history[0].after_json, history[1].before_json);
          assert.equal(history[1].actor_id, "reviewer");
          assert.deepEqual(history[1].after_json, history[2].before_json);
          assert.deepEqual(history[2].after_json, after.metadata);
        } finally { await app.close(); }
      });
      const [incomplete] = await sql`
        SELECT status, verify_job_id, final_outcome, requirements_json, evidence_snapshot_json
        FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
      assert.equal(incomplete.status, "pending");
      assert.equal(incomplete.verify_job_id, null);
      assert.equal(incomplete.final_outcome, null);
      const missing = (incomplete.requirements_json as Record<string, unknown>).required_missing as string[];
      for (const field of ["impact_flow", "attempted_refutation", "qualified_test_artifact_refs"]) {
        assert.ok(missing.includes(field), `expected security requirement: ${field}`);
      }
      const incompleteStrategy = (incomplete.evidence_snapshot_json as Record<string, unknown>).strategy as Record<string, unknown>;
      assert.equal((incompleteStrategy.gate as Record<string, unknown>).result, "passed");
      assert.equal(incompleteStrategy.ok, false);
      assert.equal((await sql`SELECT verify_status FROM findings WHERE id = ${findingId}`)[0].verify_status, "pending");
      assert.equal((await canvasFindingsConverged(sql, canvasId, { projectId })).ok, false);

      await sql`
        UPDATE findings SET raw_json = raw_json || ${sql.json({ impact: {
          attacker_entry: "Authenticated cross-user record request",
          victim_resource: "Another user's private record",
          impact_flow: "Attacker-supplied record ID reaches victim data without an ownership check",
        } })} WHERE id = ${findingId}`;
      await sql`
        UPDATE canvas_nodes SET body_json = jsonb_set(body_json, '{verification}',
          body_json->'verification' || ${sql.json({
            artifact_refs: [{ uri: "shared://verify-eligibility/cross-user-response.log", sha256: "ab".repeat(32) }],
            attempted_refutation: ["Unauthenticated control returned 401; switching between two authenticated owners still exposed the other owner's record"],
          })})
        WHERE id = ${testNode.id as string}`;
      const [qualifiedFinding] = await sql`SELECT * FROM findings WHERE id = ${findingId}`;
      const qualified = await createRound({
        projectId,
        canvasId,
        finding: qualifiedFinding as Record<string, unknown>,
        parentJobId: testJobId,
        followupDepth: 2,
        priorityBase: 0,
      });
      assert.equal(qualified, null);
      const [closed] = await sql`
        SELECT verify_job_id, status, final_outcome, requirements_json
        FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
      assert.equal(closed.verify_job_id, null);
      assert.equal(closed.status, "confirmed");
      assert.equal(closed.final_outcome, "confirmed");
      assert.equal((closed.requirements_json as Record<string, unknown>).close_path, "fact_first");
      const [confirmedFinding] = await sql`SELECT verify_status, raw_json FROM findings WHERE id = ${findingId}`;
      assert.equal(confirmedFinding.verify_status, "confirmed");
      const [findingReport] = await sql`
        SELECT r.status, r.input_sha256, j.status AS job_status, j.payload_json->>'kind' AS kind
        FROM finding_reports r JOIN jobs j ON j.id=r.report_job_id
        WHERE r.finding_id=${findingId} ORDER BY r.version DESC LIMIT 1`;
      assert.ok(findingReport, "fact-first confirmation must actually dispatch its derivative report");
      assert.equal(findingReport.status, "pending");
      assert.equal(findingReport.job_status, "pending");
      assert.equal(findingReport.kind, "finding_report");
      assert.match(String(findingReport.input_sha256), /^[0-9a-f]{64}$/);
      const gate = ((confirmedFinding.raw_json as Record<string, unknown>).verification_state as Record<string, unknown>).gate as Record<string, unknown>;
      assert.equal(gate.result, "passed");
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM jobs WHERE finding_id = ${findingId} AND type = 'verify_finding'`)[0].n, 0);
      const [audit] = await sql`
        SELECT action, result, after_json FROM audit_logs
        WHERE resource_id = ${findingId} AND action = 'finding.verify_gate'
        ORDER BY id DESC LIMIT 1`;
      assert.equal(audit.result, "ok");
      assert.equal((audit.after_json as Record<string, unknown>).result, "passed");

      lowCanvasId = `verify-eligibility-low-${randomUUID()}`;
      const lowOriginJobId = randomUUID();
      lowFindingId = randomUUID();
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${lowCanvasId}, ${projectId}, 'Below threshold finding', ${sql.json({
          network_policy: { allow_egress: false },
        })})`;
      const [lowCanvas] = await sql`SELECT target_json FROM canvases WHERE id = ${lowCanvasId}`;
      assert.deepEqual((lowCanvas.target_json as Record<string, unknown>).network_policy, { allow_egress: false });
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${lowCanvasId}, 'root', 'root', 'active', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, payload_json, agent_snapshot_json)
        VALUES (${lowOriginJobId}, ${projectId}, ${lowCanvasId}, 'audit', 'succeeded',
          ${fixedPriorityForJob({ type: 'audit', purpose: 'discovery' })}, ${sql.json({})}, ${sql.json(snapshot)})`;
      const [lowFindingNode] = await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${lowCanvasId}, 'finding', 'below threshold finding', 'open', ${sql.json({})})
        RETURNING id`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, summary)
        VALUES (${lowFindingId}, ${projectId}, ${lowOriginJobId}, ${lowFindingNode.id as string},
          ${`verify-eligibility-low-${lowFindingId}`}, 'below threshold finding', 'medium', 'policy skip fixture')`;
      thresholdFindingIds.push(lowFindingId);

      const criticalFindingId = randomUUID();
      const highFindingId = randomUUID();
      const lowSeverityFindingId = randomUUID();
      const thresholdFixtures = [
        { id: criticalFindingId, title: "已收敛严重 Finding", severity: "critical", verifyStatus: "confirmed" },
        { id: highFindingId, title: "已收敛高危 Finding", severity: "high", verifyStatus: "confirmed" },
        { id: lowSeverityFindingId, title: "阈值外低危 Finding", severity: "low", verifyStatus: "pending" },
      ] as const;
      for (const fixture of thresholdFixtures) {
        const [node] = await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
          VALUES (${lowCanvasId}, 'finding', ${fixture.title}, ${fixture.verifyStatus === "confirmed" ? "succeeded" : "pending"}, ${sql.json({})})
          RETURNING id`;
        await sql`
          INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, summary, verify_status, raw_json)
          VALUES (
            ${fixture.id}, ${projectId}, ${lowOriginJobId}, ${node.id as string},
            ${`verify-eligibility-${fixture.id}`}, ${fixture.title}, ${fixture.severity},
            ${fixture.verifyStatus === "confirmed" ? "已确认集成夹具" : "策略排除集成夹具"},
            ${fixture.verifyStatus},
            ${sql.json(fixture.verifyStatus === "pending" ? {
              verification_state: { eligibility: "below_min_verify_severity", min_verify_severity: "high" },
            } : {})})`;
        thresholdFindingIds.push(fixture.id);
        if (fixture.verifyStatus === "confirmed") {
          await sql`
            INSERT INTO finding_verification_rounds (finding_id, attempt, status, final_outcome, summary, finished_at)
            VALUES (${fixture.id}, 1, 'confirmed', 'confirmed', '集成夹具已确认', now())`;
        }
      }

      const [lowFinding] = await sql`SELECT * FROM findings WHERE id = ${lowFindingId}`;
      await evaluateFollowup(sql, {
        id: lowOriginJobId,
        project_id: projectId,
        canvas_id: lowCanvasId,
        type: "audit",
        followup_depth: 999,
        priority: fixedPriorityForJob({ type: "audit", purpose: "discovery" }),
      }, lowFinding as Record<string, unknown>);
      assert.deepEqual(
        await settleCanvasFindingsAtGuardrail(sql, lowCanvasId, "max_hub_rounds"),
        { settled: 0 },
      );
      const [{ verify_jobs: lowVerifyJobs, rounds: lowRounds, human_nodes: lowHumanNodes }] = await sql`
        SELECT
          (SELECT COUNT(*)::int FROM jobs WHERE canvas_id = ${lowCanvasId} AND type = 'verify_finding') AS verify_jobs,
          (SELECT COUNT(*)::int FROM finding_verification_rounds WHERE finding_id = ANY(${thresholdFindingIds}::uuid[])) AS rounds,
          (SELECT COUNT(*)::int FROM canvas_nodes WHERE canvas_id = ${lowCanvasId} AND node_type = 'human') AS human_nodes`;
      assert.equal(lowVerifyJobs, 0);
      assert.equal(lowRounds, 2);
      assert.equal(lowHumanNodes, 0);
      const [lowState] = await sql`SELECT verify_status, raw_json FROM findings WHERE id = ${lowFindingId}`;
      assert.equal(lowState.verify_status, "pending");
      assert.equal(
        (lowState.raw_json as Record<string, unknown>).verification_state &&
          ((lowState.raw_json as Record<string, unknown>).verification_state as Record<string, unknown>).eligibility,
        "below_min_verify_severity",
      );
      assert.equal((await canvasFindingsConverged(sql, lowCanvasId, { projectId })).ok, true);
      assert.equal((await evaluateAnalysisCompleteGate(sql, lowCanvasId)).ok, true);
      const lowReportInput = await buildReportInput(lowCanvasId, sql);
      assert.equal(lowReportInput.statistics.findings_total, 2);
      assert.equal(lowReportInput.statistics.all_findings_total, 4);
      assert.equal(lowReportInput.statistics.confirmed_count, 2);
      assert.equal(lowReportInput.statistics.excluded_count, 2);
      assert.equal(lowReportInput.statistics.needs_human_count, 0);
      assert.deepEqual(
        lowReportInput.excluded_findings.map((finding) => finding.severity).sort(),
        ["low", "medium"],
      );
      assert.deepEqual(
        lowReportInput.confirmed_findings.map((finding) => finding.severity).sort(),
        ["critical", "high"],
      );

      await sql`
        UPDATE canvas_nodes SET status = 'analysis_complete'
        WHERE canvas_id = ${lowCanvasId} AND node_type = 'root'`;
      const lowReportDispatch = await sql.begin((tx) =>
        maybeDispatchReport(tx as unknown as typeof sql, lowCanvasId as string),
      );
      assert.equal(lowReportDispatch.dispatched, true);
      const [lowReportJob] = await sql`
        SELECT id, type, payload_json FROM jobs
        WHERE canvas_id = ${lowCanvasId} AND type = 'report'
        ORDER BY created_at DESC LIMIT 1`;
      assert.equal(lowReportJob.type, "report");
      assert.equal((lowReportJob.payload_json as Record<string, unknown>).excluded_count, 2);
      const [firstTaskReport] = await sql`
        SELECT id, version, status, input_sha256, report_job_id
        FROM task_reports WHERE canvas_id = ${lowCanvasId}`;
      assert.equal(Number(firstTaskReport.version), 1);
      assert.equal(firstTaskReport.status, "generating");
      assert.equal(firstTaskReport.report_job_id, lowReportJob.id);

      await sql`
        UPDATE jobs SET status = 'succeeded', finished_at = now()
        WHERE id = ${lowReportJob.id}`;
      await sql`
        UPDATE task_reports SET status = 'succeeded', updated_at = now()
        WHERE id = ${firstTaskReport.id}`;
      await sql`
        UPDATE findings SET summary = '输入变化后仍保留在下一版报告' WHERE id = ${criticalFindingId}`;
      const refreshed = await refreshTaskReport(lowCanvasId);
      assert.equal(refreshed.ok, true);
      assert.ok(refreshed.report_id);
      const taskReports = await sql`
        SELECT version, status, input_sha256
        FROM task_reports WHERE canvas_id = ${lowCanvasId} ORDER BY version`;
      assert.deepEqual(taskReports.map((report) => Number(report.version)), [1, 2]);
      assert.equal(taskReports[0]?.status, "succeeded");
      assert.equal(taskReports[1]?.status, "generating");
      assert.notEqual(taskReports[0]?.input_sha256, taskReports[1]?.input_sha256);
      const [{ lowTaskReports }] = await sql`
        SELECT COUNT(*)::int AS "lowTaskReports" FROM task_reports WHERE canvas_id = ${lowCanvasId}`;
      assert.equal(Number(lowTaskReports), 2);

      // #1133：从项目配置经真实 closeVerifyRound/SQL 验证关闭开关，正值仍用独立阈值 2。
      for (const { maxNoProgressRounds, outcomes } of [
        { maxNoProgressRounds: 0, outcomes: ["rework", "rework", "rework"] },
        { maxNoProgressRounds: 1, outcomes: ["rework", "needs_human"] },
        { maxNoProgressRounds: 5, outcomes: ["rework", "needs_human"] },
      ]) {
        await t.test(`closeVerifyRound respects maxNoProgressRounds=${maxNoProgressRounds}`, async () => {
          await sql`UPDATE projects SET config_json = ${sql.json({ rules: {
            minVerifySeverity: "high", maxVerificationRounds: 0, maxNoProgressRounds,
          } })} WHERE id = ${projectId}`;
          const subjectId = randomUUID();
          noProgressFindingIds.push(subjectId);
          const [node] = await sql`
            INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
            VALUES (${canvasId}, 'finding', 'No-progress regression', 'pending', '{}') RETURNING id`;
          await sql`
            INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, profile)
            VALUES (${subjectId}, ${projectId}, ${originJobId}, ${node.id as string},
              ${`no-progress-${subjectId}`}, 'No-progress regression', 'high', 'security.vulnerability')`;
          let firstMissing: unknown;
          for (const [index, expectedOutcome] of outcomes.entries()) {
            const verifyJobId = randomUUID();
            const result = await sql.begin(async (tx) => {
              await tx`
                INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, agent_snapshot_json)
                VALUES (${verifyJobId}, ${projectId}, ${canvasId}, ${subjectId}, 'verify_finding', 'succeeded', ${tx.json(snapshot)})`;
              await tx`
                INSERT INTO finding_verification_rounds (finding_id, attempt, verify_job_id, status)
                VALUES (${subjectId}, ${index + 1}, ${verifyJobId}, 'running')`;
              await tx`UPDATE findings SET verify_status = 'verifying' WHERE id = ${subjectId}`;
              return closeVerifyRound(tx as unknown as typeof sql, verifyJobId, {
                jobStatus: "succeeded", proposedVerdict: "confirmed",
              });
            });
            assert.equal(result.outcome, expectedOutcome);
            assert.equal(result.forceHub, expectedOutcome === "rework");
            const [round] = await sql`
              SELECT status, final_outcome, finished_at, evidence_snapshot_json->'decision_missing' AS missing
              FROM finding_verification_rounds WHERE verify_job_id = ${verifyJobId}`;
            assert.equal(round.status, expectedOutcome);
            assert.equal(round.final_outcome, expectedOutcome);
            assert.ok(round.finished_at);
            assert.ok(Array.isArray(round.missing) && round.missing.length > 0);
            if (index === 0) firstMissing = round.missing;
            assert.deepEqual(round.missing, firstMissing, "连续轮次的门禁缺项保持相同并真实落库");
            const [subject] = await sql`SELECT verify_status FROM findings WHERE id = ${subjectId}`;
            assert.equal(subject.verify_status, expectedOutcome === "rework" ? "pending" : "needs_human");
            const blockers = await sql`
              SELECT status, body_json FROM canvas_nodes WHERE canvas_id = ${canvasId}
                AND node_type = 'human' AND body_json->>'kind' = 'verification_blocker'
                AND body_json->>'finding_id' = ${subjectId}`;
            assert.equal(blockers.length, expectedOutcome === "needs_human" ? 1 : 0);
            if (expectedOutcome === "needs_human") {
              assert.equal(blockers[0]!.status, "open");
              assert.equal((blockers[0]!.body_json as Record<string, unknown>).reason, "verify_no_progress");
            }
          }
        });
      }

    } finally {
      await sql.begin(async (tx) => {
        if (lowFindingId && lowCanvasId) {
          await tx`DELETE FROM finding_verification_rounds WHERE finding_id = ANY(${thresholdFindingIds}::uuid[])`;
          await tx`DELETE FROM findings WHERE id = ANY(${thresholdFindingIds}::uuid[])`;
          await tx`DELETE FROM task_reports WHERE canvas_id = ${lowCanvasId}`;
          await tx`DELETE FROM canvas_edges WHERE canvas_id = ${lowCanvasId}`;
          await tx`DELETE FROM canvas_nodes WHERE canvas_id = ${lowCanvasId}`;
          await tx`DELETE FROM jobs WHERE canvas_id = ${lowCanvasId}`;
          await tx`DELETE FROM canvases WHERE id = ${lowCanvasId}`;
        }
        await tx`DELETE FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
        await tx`DELETE FROM finding_verification_rounds WHERE finding_id = ANY(${noProgressFindingIds}::uuid[])`;
        await tx`UPDATE jobs SET parent_job_id = NULL, finding_id = NULL WHERE canvas_id = ${canvasId}`;
        await tx`DELETE FROM findings WHERE id = ANY(${noProgressFindingIds}::uuid[])`;
        await tx`DELETE FROM findings WHERE id = ${findingId}`;
        await tx`DELETE FROM canvas_edges WHERE canvas_id = ${canvasId}`;
        await tx`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
        await tx`DELETE FROM jobs WHERE canvas_id = ${canvasId}`;
        await tx`DELETE FROM canvases WHERE id = ${canvasId}`;
        // createVerifyRound 写 append-only finding.verify_gate 审计，项目壳必须保留。
      });
    }
    await sql.end({ timeout: 5 });
  });
}

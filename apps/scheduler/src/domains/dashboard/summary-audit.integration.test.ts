import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("#1967 GET /dashboard/summary-audit (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("#1967 GET /dashboard/summary-audit 一致性、权限隔离、未知不为零且不修改原始历史", async (t) => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const [{ default: Fastify }, { migrate, sql }, { registerDashboardRoutes }, { projectScopeHook }] = await Promise.all([
      import("fastify"),
      import("../../db.js"),
      import("./routes.js"),
      import("../../project-scope-hook.js"),
    ]);
    await migrate();

    const projectA = randomUUID();
    const projectB = randomUUID();
    const roundA = randomUUID();
    const jobComplete = randomUUID();
    const jobUnknown = randomUUID();
    const jobOther = randomUUID();
    const attempt1 = randomUUID();
    const attempt2 = randomUUID();
    const secretPromptText = `PROMPT_SECRET_${randomUUID()}`;
    const secretGoalText = `GOAL_SECRET_${randomUUID()}`;

    let scopes = ["projects:read", "tasks:read", "findings:read"];
    let actorProjectId: string | null = projectA;

    const app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      req.actor = { type: "api_token", id: null, name: "摘要审计测试", projectId: actorProjectId, scopes };
    });
    app.addHook("preHandler", projectScopeHook);
    registerDashboardRoutes(app);
    await app.ready();

    t.after(async () => {
      await app.close();
      await sql`DELETE FROM jobs WHERE project_id IN (${projectA}::uuid, ${projectB}::uuid)`;
      await deleteProjectsLeavingAuditShells(sql, [projectA, projectB]);
    });

    await sql`INSERT INTO projects (id, name, status) VALUES (${projectA}, '项目甲', 'active'), (${projectB}, '项目乙', 'active')`;
    await sql`
      INSERT INTO project_goal_rounds (id, project_id, round_number, revision, status, autopilot_enabled, goal_text)
      VALUES (${roundA}::uuid, ${projectA}::uuid, 1, 2, 'active', false, ${secretGoalText})`;

    const completePayload = {
      goal_round_number: 1,
      goal_revision: 2,
      goal_text: secretGoalText,
      trigger_signal: "project_idle",
      dispatched_prompt: secretPromptText,
      project_summary: {
        slots: { running_count: 1, waiting_human_count: 0, idle_count: 0, completed_count: 0, failed_count: 0, paused_count: 0, scheduled_count: 0 },
        canvases: [{ canvas_id: "c1", title: "秘密任务名" }],
        findings_summary: { truncated: true, confirmed_distinct_clusters: 25 },
        recent_confirmed_findings: [{ id: "f1", title: "秘密发现名" }],
      },
    };

    await sql`
      INSERT INTO jobs (id, project_id, type, status, payload_json, agent_snapshot_json, created_at, started_at, finished_at)
      VALUES
        (${jobComplete}::uuid, ${projectA}::uuid, 'goal_dispatcher', 'succeeded', ${sql.json(completePayload)}, ${sql.json({})},
          '2026-12-28T09:00:00.000Z', '2026-12-28T09:01:00.000Z', '2026-12-28T09:02:00.000Z'),
        (${jobUnknown}::uuid, ${projectA}::uuid, 'goal_dispatcher', 'failed', ${sql.json({})}, ${sql.json({})},
          '2026-12-28T10:00:00.000Z', '2026-12-28T10:01:00.000Z', '2026-12-28T10:02:00.000Z'),
        (${jobOther}::uuid, ${projectB}::uuid, 'goal_dispatcher', 'succeeded', ${sql.json({ dispatched_prompt: "other" })}, ${sql.json({})},
          '2026-12-28T11:00:00.000Z', '2026-12-28T11:01:00.000Z', '2026-12-28T11:02:00.000Z')`;

    await sql`INSERT INTO job_attempts (id, job_id, attempt_no) VALUES (${attempt1}::uuid, ${jobComplete}::uuid, 1), (${attempt2}::uuid, ${jobUnknown}::uuid, 1)`;
    await sql`
      INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status)
      VALUES (${attempt2}::uuid, ${jobUnknown}::uuid, 'gw.req.missing', 'gateway_model_request', 'unknown')`;
    await sql`
      INSERT INTO job_usage_ledger
        (job_id, project_id, attempt_id, effect_id, request_no, provider, model, input_tokens, output_tokens, total_tokens, settlement_status, source, observed_at)
      VALUES
        (${jobComplete}::uuid, ${projectA}::uuid, ${attempt1}::uuid, 'gw.req.1', 1, 'sample', 'model-a', 1200, 300, 1500, 'settled', 'gateway_response', '2026-12-28T09:01:10.000Z')`;
    await sql`
      INSERT INTO project_autodispatch_decisions
        (project_id, goal_round_id, goal_revision, trigger_signal, state_fingerprint, decision_job_id, outcome, reason_code, created_at)
      VALUES
        (${projectA}::uuid, ${roundA}::uuid, 2, 'project_idle', 'fp-1', ${jobUnknown}::uuid, 'failed', 'stale_state_fingerprint', '2026-12-28T10:02:00.000Z')`;

    const beforeRows = await sql`
      SELECT id, payload_json FROM jobs WHERE id IN (${jobComplete}::uuid, ${jobUnknown}::uuid, ${jobOther}::uuid) ORDER BY id`;

    const okRes = await app.inject({
      method: "GET",
      url: "/dashboard/summary-audit?period=custom&from=2026-12-28&to=2026-12-28",
    });
    assert.equal(okRes.statusCode, 200, okRes.payload);
    const body = okRes.json<import("./summary-audit.js").DashboardSummaryAudit>();
    assert.equal(body.totals.runs, 2);
    assert.equal(body.projects.length, 1);
    assert.equal(body.projects[0]?.id, projectA);
    assert.equal(body.read_only, true);
    assert.equal(body.totals.provider_cost.status, "unavailable");
    assert.equal(body.totals.provider_cost.amount_usd, null);
    assert.equal(okRes.payload.includes(secretPromptText), false);
    assert.equal(okRes.payload.includes(secretGoalText), false);
    assert.equal(okRes.payload.includes("秘密任务名"), false);
    assert.equal(okRes.payload.includes("秘密发现名"), false);

    const runComplete = body.runs.find((r) => r.job_id === jobComplete)!;
    assert.equal(runComplete.request_input.bytes, Buffer.byteLength(secretPromptText, "utf8"));
    assert.equal(runComplete.provider_usage.status, "complete");
    assert.equal(runComplete.provider_usage.input_tokens, 1200);
    assert.ok(runComplete.integrity.flags.some((f) => f.code === "summary_findings_truncated"));

    const runUnknown = body.runs.find((r) => r.job_id === jobUnknown)!;
    assert.equal(runUnknown.request_input.status, "unavailable");
    assert.equal(runUnknown.request_input.bytes, null);
    assert.equal(runUnknown.summary_size.status, "unavailable");
    assert.equal(runUnknown.provider_usage.status, "unknown");
    assert.equal(runUnknown.provider_usage.input_tokens, null);
    assert.ok(runUnknown.integrity.flags.some((f) => f.code === "stale_state_fingerprint"));
    assert.ok(runUnknown.integrity.flags.some((f) => f.code === "usage_ledger_missing"));
    assert.ok(runUnknown.integrity.flags.some((f) => f.code === "job_failed"));

    // 原始审计记录不被删除或改写。
    const afterRows = await sql`
      SELECT id, payload_json FROM jobs WHERE id IN (${jobComplete}::uuid, ${jobUnknown}::uuid, ${jobOther}::uuid) ORDER BY id`;
    assert.deepEqual(afterRows, beforeRows);

    // 越权项目返回 403；非法参数返回 400。
    assert.equal(
      (await app.inject({ method: "GET", url: `/dashboard/summary-audit?project_id=${projectB}` })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: "GET", url: "/dashboard/summary-audit?project_id=not-a-uuid" })).statusCode,
      400,
    );
    assert.equal(
      (await app.inject({ method: "GET", url: "/dashboard/summary-audit?period=custom&from=2026-12-28&to=2026-12-20" })).statusCode,
      400,
    );

    // 撤销 findings:read（保留 tasks:read）时隐藏发现分段与发现截断标记/计数。
    scopes = ["projects:read", "tasks:read"];
    const noFindingsRes = await app.inject({
      method: "GET",
      url: "/dashboard/summary-audit?period=custom&from=2026-12-28&to=2026-12-28",
    });
    assert.equal(noFindingsRes.statusCode, 200);
    const noFindings = noFindingsRes.json<import("./summary-audit.js").DashboardSummaryAudit>();
    assert.equal(noFindings.run_details_visible, true);
    assert.equal(noFindings.integrity_scope, "visible_sections_only");
    const noFindingsRunComplete = noFindings.runs.find((r) => r.job_id === jobComplete)!;
    assert.equal(
      noFindingsRunComplete.summary_size.sections.some((s) => s.key === "findings_summary" || s.key === "recent_confirmed_findings"),
      false,
    );
    assert.equal(
      noFindingsRunComplete.integrity.flags.some((f) => f.code === "summary_findings_truncated"),
      false,
    );
    assert.equal(noFindings.totals.integrity_counts.truncated_runs, 0);
    for (const forbidden of ["findings_summary", "recent_confirmed_findings", "summary_findings_truncated"]) {
      assert.equal(noFindingsRes.payload.includes(forbidden), false, `revoked findings:read leaked ${forbidden}`);
    }

    // 仅 projects:read 时不返回单次运行明细、job_id 与发现截断计数。
    scopes = ["projects:read"];
    const summaryOnlyRes = await app.inject({
      method: "GET",
      url: "/dashboard/summary-audit?period=custom&from=2026-12-28&to=2026-12-28",
    });
    assert.equal(summaryOnlyRes.statusCode, 200);
    const summaryOnly = summaryOnlyRes.json<import("./summary-audit.js").DashboardSummaryAudit>();
    assert.equal(summaryOnly.run_details_visible, false);
    assert.equal(summaryOnly.integrity_scope, "visible_sections_only");
    assert.deepEqual(summaryOnly.runs, []);
    assert.equal(summaryOnly.totals.integrity_counts.truncated_runs, 0);
    assert.equal(summaryOnlyRes.payload.includes(jobComplete), false);
    assert.equal(summaryOnlyRes.payload.includes(jobUnknown), false);

    // 无 projects:read 返回 403 SUMMARY_AUDIT_SCOPE_DENIED。
    scopes = ["tasks:read"];
    const deniedRes = await app.inject({ method: "GET", url: "/dashboard/summary-audit" });
    assert.equal(deniedRes.statusCode, 403);
    assert.equal(deniedRes.json().error_code, "SUMMARY_AUDIT_SCOPE_DENIED");

    // 平台级视角可见两个项目。
    actorProjectId = null;
    scopes = ["admin"];
    const globalRes = await app.inject({
      method: "GET",
      url: "/dashboard/summary-audit?period=custom&from=2026-12-28&to=2026-12-28",
    });
    assert.equal(globalRes.statusCode, 200);
    const globalBody = globalRes.json<import("./summary-audit.js").DashboardSummaryAudit>();
    assert.equal(globalBody.integrity_scope, "all_sections");
    assert.equal(globalBody.totals.runs, 3);
  });

  after(async () => {
    const { sql } = await import("../../db.js");
    await sql.end({ timeout: 5 });
  });
}

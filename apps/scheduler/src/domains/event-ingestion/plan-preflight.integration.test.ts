import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPlanExecutionFixture } from "../../plan-execution-test-fixture.js";

test(
  "#1997 submit_plan preflight reuses fresh snapshots with 0 tx-local prepares, rejects tail index, and falls back on drift",
  { skip: process.env.TEST_DATABASE_URL?.trim() ? false : "TEST_DATABASE_URL is not set; refusing to use the scheduler default database" },
  async (t) => {
    // Create the isolated fixture database BEFORE importing any module that touches db.ts.
    const h = await createPlanExecutionFixture();
    try {
      const [
        { createEventIngestionApplication },
        { createEventIngestionSideEffectApplication },
        { ControlInputError },
        findingVerification,
        { recordJobSharedAssets },
      ] = await Promise.all([
        import("./application.js"),
        import("./side-effects.js"),
        import("../../control-input.js"),
        import("../../verify.js"),
        import("../shared-assets/index.js"),
      ]);
      const { sql, core } = h;

      const f = await h.fixture();
      const base = h.proposal(f);
      const tasks = Array.from({ length: 6 }, (_, i) => ({
        ...base.plan.tasks[0]!,
        id: `t${i + 1}`,
        description: `Preflight reuse task ${i + 1}`,
        depends_on: i === 0 ? [] : [`t${i}`],
      }));
      const multiProposal = {
        ...base,
        plan: { ...base.plan, tasks, budget: { ...base.plan.budget, max_tasks: 8, max_parallel_tasks: 1 } },
      };

      const outsideCalls: string[] = [];
      const insideTxCalls: string[] = [];
      let inTx = false;
      const sideEffects: ReturnType<typeof createEventIngestionSideEffectApplication> = createEventIngestionSideEffectApplication({
        findingVerification,
        rulesForProject: (tx, pid) => core.rulesForProject(tx as never, pid),
        rolesForProject: (tx, pid) => core.rolesForProject(tx as never, pid),
        resolveAgentSnapshotForJob: async (tx, pid, type, findingIds, opts) => {
          (inTx ? insideTxCalls : outsideCalls).push(type);
          return core.resolveAgentSnapshotForJob(tx as never, pid, type, findingIds, opts);
        },
        recordJobSharedAssets: (tx, jid, assets, opts) => recordJobSharedAssets(tx as never, jid, assets, opts),
        fixedPriorityForJob: core.fixedPriorityForJob,
        insertEdgeIfAbsent: async () => undefined,
        insertEdgesIfAbsentBatch: (tx, edges) => core.insertEdgesIfAbsentBatch(tx as never, edges),
        findingProtocolForJob: async () => { throw new Error("unexpected findingProtocolForJob in plan test"); },
        finalizeJob: (tx, jid, status, result) => core.finalizeJob(tx as never, jid, status, result),
        planExecution: { materializePlanTask: (tx, input) => sideEffects.materializePlanTask(tx, input) },
      });

      const app = createEventIngestionApplication(
        sql,
        async (tx, jid, envelope, ingest) => {
          inTx = true;
          try {
            await sideEffects.applySideEffects(tx, jid, envelope.type, envelope.payload, {
              jobStatusAtLock: ingest?.jobStatusAtLock,
              attemptId: ingest?.attemptId,
              eventId: envelope.event_id,
              ...(ingest?.preflightedPlan ? { preflightedPlan: ingest.preflightedPlan } : {}),
            });
          } finally { inTx = false; }
        },
        {
          preflightPlan: async (db, jid, envelope) =>
            sideEffects.preflightPlanSideEffects(db, jid, envelope.payload, { eventId: envelope.event_id }),
        },
      );

      // 1. Tail task forbidden role: rejected before write tx (and direct apply rolls back) with plan.tasks.5.role.
      const badTail = {
        ...multiProposal,
        plan: { ...multiProposal.plan, tasks: tasks.map((t, i) => (i === 5 ? { ...t, role: "hub_reason" } : t)) },
      };
      await assert.rejects(
        () => app.ingestEvent(f.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: badTail } as never),
        (err: unknown) => err instanceof ControlInputError && err.path === "plan.tasks.5.role",
      );
      assert.equal(insideTxCalls.length, 0, "tail rejection must happen before entering write tx");
      assert.equal((await h.children(f.hub)).length, 0);

      await assert.rejects(
        () => sql.begin((tx) => sideEffects.applySideEffects(tx as never, f.hub, "plan", badTail, { eventId: randomUUID() })),
        (err: unknown) => err instanceof ControlInputError && err.path === "plan.tasks.5.role",
      );
      assert.equal((await h.children(f.hub)).length, 0);

      // 2. Fresh 6-task single-root plan: 6 prepares outside tx, 0 inside write tx, 1 root dispatched.
      outsideCalls.length = 0;
      insideTxCalls.length = 0;
      const sharedId = randomUUID();
      await app.ingestEvent(f.hub, { v: 1, event_id: sharedId, type: "plan", payload: multiProposal } as never);
      assert.equal(outsideCalls.length, 6, "all 6 tasks must prepare outside the write tx");
      assert.equal(insideTxCalls.length, 0, "fresh preflight must result in 0 prepares inside write tx");
      assert.equal((await h.children(f.hub)).length, 1, "only root task t1 is dispatched immediately");

      // 3. Stale stamp (canvas.change_revision mutated between preflight and apply) falls back to tx-local prepare.
      const f2 = await h.fixture();
      const base2 = h.proposal(f2);
      const driftTasks = Array.from({ length: 3 }, (_, i) => ({
        ...base2.plan.tasks[0]!,
        id: `d${i + 1}`,
        description: `Drift fallback task ${i + 1}`,
        depends_on: i === 0 ? [] : [`d${i}`],
      }));
      const driftProposal = {
        ...base2,
        plan: { ...base2.plan, tasks: driftTasks },
      };
      outsideCalls.length = 0;
      insideTxCalls.length = 0;
      const driftApp = createEventIngestionApplication(
        sql,
        async (tx, jid, envelope, ingest) => {
          inTx = true;
          try {
            await sideEffects.applySideEffects(tx, jid, envelope.type, envelope.payload, {
              jobStatusAtLock: ingest?.jobStatusAtLock,
              attemptId: ingest?.attemptId,
              eventId: envelope.event_id,
              ...(ingest?.preflightedPlan ? { preflightedPlan: ingest.preflightedPlan } : {}),
            });
          } finally { inTx = false; }
        },
        {
          preflightPlan: async (db, jid, envelope) => {
            const res = await sideEffects.preflightPlanSideEffects(db, jid, envelope.payload, { eventId: envelope.event_id });
            await db`UPDATE canvases SET change_revision = change_revision + 1 WHERE id = ${f2.canvas}`;
            return res;
          },
        },
      );
      // 另一个 Job 复用同一 ID 时仍需预检，重放时只比较本 Job 的提案。
      const secondPlan = { v: 1, event_id: sharedId, type: "plan", payload: driftProposal } as const;
      assert.equal((await driftApp.ingestEvent(f2.hub, secondPlan)).deduped, false);
      assert.equal((await driftApp.ingestEvent(f2.hub, secondPlan)).deduped, true);
      const receipt = await h.invoke(f2.hub, "submit_plan", driftProposal, sharedId);
      assert.equal(receipt.statusCode, 200, receipt.payload);
      assert.equal(receipt.json().plan_job_id, f2.hub);
      assert.equal(outsideCalls.length, 3);
      assert.equal(insideTxCalls.length, 3, "stale stamp must fall back to tx-local prepare");
      assert.equal((await h.children(f2.hub)).length, 1);

      // 4. Unprojected/cross-project node ref: preflight returns null so authoritative validation reports plan_source_unavailable.
      const f3 = await h.fixture();
      const base3 = h.proposal(f3);
      const foreignProposal = {
        ...base3,
        plan: { ...base3.plan, tasks: [{ ...base3.plan.tasks[0]!, id: "x1", from: [randomUUID()] }] },
      };
      outsideCalls.length = 0;
      insideTxCalls.length = 0;
      assert.equal(
        await sideEffects.preflightPlanSideEffects(sql as never, f3.hub, foreignProposal, { eventId: randomUUID() }),
        null,
        "unprojected node ref must skip preflight so validateAndPreparePlanV2 owns rejection order",
      );
      await assert.rejects(
        () => app.ingestEvent(f3.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: foreignProposal } as never),
        (err: unknown) => err instanceof ControlInputError && err.code === "plan_source_unavailable",
      );
      assert.equal(outsideCalls.length, 0);
      assert.equal(insideTxCalls.length, 0);
      assert.equal((await h.children(f3.hub)).length, 0);

      await t.test("#2054 Control API 预检含空字符的 Intent，同键重试只创建一个任务", async () => {
        // 独立普通画布不带 Plan 目标，走 submit_hub_decision 的常规幂等缓存。
        const canvas = await core.ensureCanvasForTask({ projectId: f.project, title: "普通预检样本", target: {} });
        const [root] = await sql<{ id: string }[]>`SELECT id FROM canvas_nodes WHERE canvas_id = ${canvas} AND node_type = 'root'`;
        const hub = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          SELECT ${hub}, project_id, ${canvas}, type, 'pending', agent_snapshot_json,
            ${sql.json({ graph_query: { projected_node_ids: [root.id] } })} FROM jobs WHERE id = ${f.hub}`;
        await h.start(hub);
        const key = randomUUID();
        const payload = { intents: [{ role: "review", from: [root.id], description: "核对样本\u0000导出的字段",
          prompt: "请核对样本导出的每个字段，逐条比对输入和输出记录，说明是否有内容缺失。" }] };
        const first = await h.invoke(hub, "submit_hub_decision", payload, key);
        const replay = await h.invoke(hub, "submit_hub_decision", payload, key);
        assert.equal(first.statusCode, 200, first.payload);
        assert.equal(replay.statusCode, 200, replay.payload);
        assert.deepEqual(replay.json(), first.json());
        assert.equal((await h.children(hub)).length, 1);
        const nodes = await sql`SELECT title FROM canvas_nodes WHERE canvas_id = ${canvas} AND node_type = 'intent'`;
        assert.deepEqual(nodes.map((node) => node.title), ["核对样本\\0导出的字段"]);
      });
    } finally {
      await h.close();
    }
  },
);

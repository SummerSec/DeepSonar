import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { TransactionSql } from "postgres";
import { createPlanExecutionFixture, executionObjective } from "../../plan-execution-test-fixture.js";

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
      let afterWorkerInsert: (() => void) | undefined;
      let duringRecheck: (() => void) | undefined;
      const sideEffects: ReturnType<typeof createEventIngestionSideEffectApplication> = createEventIngestionSideEffectApplication({
        findingVerification,
        rulesForProject: (tx, pid) => core.rulesForProject(tx as never, pid),
        rolesForProject: (tx, pid) => core.rolesForProject(tx as never, pid),
        resolveAgentSnapshotForJob: async (tx, pid, type, findingIds, opts) => {
          (inTx ? insideTxCalls : outsideCalls).push(type);
          const snapshot = await core.resolveAgentSnapshotForJob(tx as never, pid, type, findingIds, opts);
          if (inTx) duringRecheck?.();
          return snapshot;
        },
        recordJobSharedAssets: async (tx, jid, assets, opts) => {
          await recordJobSharedAssets(tx as never, jid, assets, opts);
          afterWorkerInsert?.();
        },
        fixedPriorityForJob: core.fixedPriorityForJob,
        insertEdgeIfAbsent: async () => undefined,
        insertEdgesIfAbsentBatch: (tx, edges) => core.insertEdgesIfAbsentBatch(tx as never, edges),
        findingProtocolForJob: async () => { throw new Error("unexpected findingProtocolForJob in plan test"); },
        finalizeJob: (tx, jid, status, result) => core.finalizeJob(tx as never, jid, status, result),
        planExecution: { materializePlanTask: (tx, input) => sideEffects.materializePlanTask(tx, input) },
      });

      let afterPreflight: (() => void | Promise<void>) | undefined;
      let onConflict: (() => void) | undefined;
      const app = createEventIngestionApplication(
        sql,
        async (tx, jid, envelope, ingest) => {
          inTx = true;
          try {
            if (onConflict) await tx`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='55P03', MESSAGE='合成锁冲突'; END $$`;
            await sideEffects.applySideEffects(tx, jid, envelope.type, envelope.payload, {
              jobStatusAtLock: ingest?.jobStatusAtLock,
              attemptId: ingest?.attemptId,
              eventId: envelope.event_id,
              ...(ingest?.preflightedPlan ? { preflightedPlan: ingest.preflightedPlan } : {}),
            });
          } finally { inTx = false; }
        },
        {
          conflictSleep: async () => { onConflict?.(); onConflict = undefined; },
          preflightPlan: async (db, jid, envelope) => {
            const plan = await sideEffects.preflightPlanSideEffects(db, jid, envelope.payload, { eventId: envelope.event_id });
            if (plan) await afterPreflight?.();
            return plan;
          },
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

      await t.test("#2199 写事务复用前按选中账号和上游模型复查冷却", async (t) => {
        const { coolDownModel } = await import("../provider-adapter/model-catalog-health.js");
        const { encryptSecret } = await import("../../credentials.js");
        const model = "group/primary";
        const setup = async (pool: boolean, bindModel = true, parallel = 1) => {
          const objective = executionObjective();
          objective.budget.max_parallel_tasks = parallel;
          const fx = await h.fixture(objective);
          const [first, peer] = [randomUUID(), randomUUID()];
          const secret = encryptSecret("offline-plan-fixture");
          const settings = { providers: { route: { api: "anthropic-messages", baseUrl: "http://127.0.0.1:9",
            models: [{ id: model }, { id: "other" }] } } };
          for (const id of [first, peer]) {
            await sql`INSERT INTO credentials (id,name,kind,provider,project_id,ciphertext,nonce,auth_tag,fingerprint,last4,agent_cli,settings_config_json)
              VALUES (${id},${id},'llm_provider','anthropic',${fx.project},${secret.ciphertext},${secret.nonce},${secret.auth_tag},
                ${id},'mock','pi',${sql.json(settings)})`;
          }
          const policy = { enabled_agent_clis: ["pi"], enabled_credential_ids: pool ? [first, peer] : [first],
            default_credential_id: first, ...(bindModel ? { default_model_ref: `route/${model}` } : {}) };
          await sql`UPDATE projects SET config_json=config_json || ${sql.json(policy)} WHERE id=${fx.project}`;
          outsideCalls.length = insideTxCalls.length = 0;
          return { ...fx, first, peer, payload: h.proposal(fx) };
        };
        for (const phase of ["无关冷却", "预检后", "未指定模型的同池替代", "保留同名模型的原生备选路由", "锁冲突重试"] as const) await t.test(phase, async (t) => {
          const routed = phase === "保留同名模型的原生备选路由";
          const fx = await setup(true, !routed && phase !== "未指定模型的同池替代");
          if (routed) {
            await sql`UPDATE credentials SET settings_config_json=jsonb_set(settings_config_json,'{providers,second}',
              settings_config_json #> '{providers,route}') WHERE project_id=${fx.project}`;
            await sql`UPDATE projects SET config_json=config_json || ${sql.json({ fallback_model_refs: [`route/${model}`] })} WHERE id=${fx.project}`;
          }
          t.after(() => { afterPreflight = onConflict = undefined; });
          let injected = false;
          const inject = () => {
            injected = true;
            if (phase === "无关冷却") {
              coolDownModel(fx.first, "other");
              coolDownModel(fx.peer, model);
            } else coolDownModel(fx.first, model);
          };
          if (phase === "锁冲突重试") onConflict = inject;
          else afterPreflight = inject;
          const event = { v: 1, event_id: randomUUID(), type: "plan", payload: fx.payload } as const;
          assert.equal((await app.ingestEvent(fx.hub, event)).deduped, false);
          assert.ok(injected);
          assert.equal(outsideCalls.length, fx.payload.plan.tasks.length);
          const [child] = await h.children(fx.hub);
          const frozen = child.agent_snapshot_json;
          assert.equal(frozen.credential_id, phase === "无关冷却" ? fx.first : fx.peer);
          assert.equal(frozen.upstream_model, model);
          assert.equal(frozen.pi_provider, "route");
          assert.equal(insideTxCalls.length, phase === "无关冷却" ? 0 : fx.payload.plan.tasks.length);
          if (phase !== "无关冷却") {
            const candidates = frozen.credential_selection.candidates;
            assert.equal(candidates.find((c: { credential_id: string }) => c.credential_id === fx.first).skipped, "model_incompatible");
            assert.equal(candidates.find((c: { credential_id: string }) => c.credential_id === fx.peer).capacity.model.id, model);
          }
          assert.equal((await app.ingestEvent(fx.hub, event)).deduped, true);
          assert.equal((await h.children(fx.hub)).length, 1);
        });

        await t.test("冷却后同池账号的模型额度为零，不能借替代越过容量限制", async (t) => {
          const fx = await setup(true);
          await sql`UPDATE credentials SET public_metadata_json=${sql.json({ model_concurrency: { [model]: 0 } })}
            WHERE id=${fx.peer}`;
          afterPreflight = () => coolDownModel(fx.first, model);
          t.after(() => { afterPreflight = undefined; });
          await assert.rejects(app.ingestEvent(fx.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: fx.payload }),
            (err: unknown) => err instanceof ControlInputError && err.code === "invalid_model" && err.retryable);
          assert.equal((await h.children(fx.hub)).length, 0);
        });

        await t.test("复用后第二个并行任务冷却，回滚已写入的第一个任务", async (t) => {
          const fx = await setup(false, true, 2);
          const payload = h.proposal(fx, [h.task("first", fx.root), h.task("second", fx.root)]);
          const event_id = randomUUID();
          let inserted = 0;
          afterWorkerInsert = () => { inserted++; coolDownModel(fx.first, model); };
          t.after(() => { afterWorkerInsert = undefined; });
          await assert.rejects(app.ingestEvent(fx.hub, { v: 1, event_id, type: "plan", payload }),
            (err: unknown) => err instanceof ControlInputError && err.code === "invalid_model" && err.retryable
              && err.path === "plan.tasks.1.role" && err.repairCategory === "model_correctable" && Boolean(err.nextAction));
          assert.equal(inserted, 1);
          assert.equal(insideTxCalls.length, 0);
          assert.equal((await h.children(fx.hub)).length, 0);
          assert.equal((await sql`SELECT 1 FROM events WHERE job_id=${fx.hub} AND event_id=${event_id}`).length, 0);
          assert.equal((await sql`SELECT 1 FROM canvas_nodes WHERE canvas_id=${fx.canvas} AND node_type<>'root'`).length, 0);
        });

        const waitForWrite = (tx: TransactionSql, statement: RegExp) => t.waitFor(async () => {
          await tx`SELECT pg_stat_clear_snapshot()`;
          const locks = await tx`SELECT query FROM pg_stat_activity WHERE datname=current_database()
            AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`;
          assert.ok(locks.length);
          assert.match(String(locks[0].query), statement);
        }, { timeout: 5000 });
        const submitAfterPreflight = async (fx: Awaited<ReturnType<typeof setup>>, key: ReturnType<typeof randomUUID>,
          change: (tx: TransactionSql) => void | Promise<void>) => {
          const { pending } = await sql.begin(async tx => {
            await tx`SELECT id FROM canvases WHERE id=${fx.canvas} FOR SHARE`;
            const pending = Promise.resolve(h.invoke(fx.hub, "submit_plan", fx.payload, key));
            await waitForWrite(tx, /FROM canvases WHERE id.*FOR NO KEY UPDATE/);
            await change(tx);
            return { pending };
          });
          return pending;
        };
        for (const change of ["切换默认模型", "仅保留新备选模型", "启用同池账号", "恢复故障账号"] as const) await t.test(change, async () => {
          const fx = await setup(change === "恢复故障账号");
          const switchModel = change === "切换默认模型" || change === "仅保留新备选模型";
          if (change === "恢复故障账号") {
            await sql`UPDATE credentials SET health_status='error', health_error_category='network' WHERE id=${fx.peer}`;
          }
          const accepted = await submitAfterPreflight(fx, randomUUID(), async tx => {
            coolDownModel(fx.first, model);
            if (change === "恢复故障账号") {
              await tx`UPDATE credentials SET health_status='ok', health_error_category=NULL WHERE id=${fx.peer}`;
            } else {
              const policy = change === "切换默认模型" ? { default_model_ref: "route/other" }
                : change === "仅保留新备选模型" ? { fallback_model_refs: ["route/other"] }
                : { default_model_ref: `route/${model}`, enabled_credential_ids: [fx.first, fx.peer] };
              await tx`UPDATE projects SET config_json=(config_json - 'default_model_ref') || ${tx.json(policy)} WHERE id=${fx.project}`;
            }
          });
          assert.equal(accepted.statusCode, 200, accepted.payload);
          const children = await h.children(fx.hub);
          assert.equal(children.length, 1);
          const frozen = children[0].agent_snapshot_json;
          assert.equal(frozen.credential_id, switchModel ? fx.first : fx.peer);
          assert.equal(frozen.upstream_model, switchModel ? "other" : model);
          assert.equal(frozen.pi_provider, "route");
        });

        await t.test("配置更新后不得使用已撤回授权的同池账号", async () => {
          const fx = await setup(true);
          const rejected = await submitAfterPreflight(fx, randomUUID(), async tx => {
            await tx`UPDATE projects SET config_json=config_json || ${tx.json({ enabled_credential_ids: [fx.first] })} WHERE id=${fx.project}`;
            coolDownModel(fx.first, model);
          });
          assert.equal(rejected.statusCode, 422, rejected.payload);
          assert.equal(rejected.json().error_code, "invalid_model");
          assert.equal((await h.children(fx.hub)).length, 0);
        });

        await t.test("配置变化后整批重算，期间旧模型冷却不影响新模型", async (t) => {
          const fx = await setup(false);
          afterPreflight = async () => {
            await sql`UPDATE projects SET config_json=config_json || ${sql.json({ default_model_ref: "route/other" })} WHERE id=${fx.project}`;
          };
          duringRecheck = () => coolDownModel(fx.first, model);
          t.after(() => { afterPreflight = duringRecheck = undefined; });
          await app.ingestEvent(fx.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: fx.payload });
          assert.equal(outsideCalls.length, fx.payload.plan.tasks.length);
          assert.equal(insideTxCalls.length, fx.payload.plan.tasks.length);
          const [child] = await h.children(fx.hub);
          assert.equal(child.agent_snapshot_json.upstream_model, "other");
        });

        for (const bindModel of [true, false]) await t.test(bindModel ? "指定模型无合规账号" : "不得直接改选其他模型", async () => {
          const fx = await setup(false, bindModel);
          const key = randomUUID();
          const before = await h.state(fx.canvas);
          const rejected = await submitAfterPreflight(fx, key, () => coolDownModel(fx.first, model));
          assert.equal(rejected.statusCode, 422, rejected.payload);
          assert.equal(rejected.json().error_code, "invalid_model");
          assert.equal(rejected.json().repair.category, "model_correctable");
          assert.equal(rejected.json().path, "plan.tasks.0.role");
          assert.equal(rejected.json().retryable, true);
          assert.ok(rejected.json().repair.next_action);
          assert.deepEqual(await h.state(fx.canvas), before);
          assert.equal((await h.children(fx.hub)).length, 0);
          assert.equal((await sql`SELECT 1 FROM events WHERE job_id=${fx.hub} AND event_id=${key}`).length, 0);
          assert.equal((await sql`SELECT 1 FROM event_dedup WHERE job_id=${fx.hub} AND event_id=${key}`).length, 0);
          assert.equal((await sql`SELECT 1 FROM jobs WHERE id=${fx.hub} AND payload_json ? 'plan_protocol'`).length, 0);
          assert.equal((await sql`SELECT 1 FROM canvas_nodes WHERE canvas_id=${fx.canvas} AND node_type<>'root'`).length, 0);
          await sql`UPDATE projects SET config_json=config_json || ${sql.json({ default_model_ref: "route/other" })} WHERE id=${fx.project}`;
          const fixed = await h.invoke(fx.hub, "submit_plan", fx.payload);
          assert.equal(fixed.statusCode, 200, fixed.payload);
          const children = await h.children(fx.hub);
          assert.equal(children.length, 1);
          assert.equal(children[0].agent_snapshot_json.credential_id, fx.first);
          assert.equal(children[0].agent_snapshot_json.model, "other");
        });

        await t.test("普通 Hub 在首个任务写入后冷却：整批回滚，修正后用新键提交，重放只写一次", async () => {
          const fx = await setup(false);
          await sql`UPDATE canvases SET target_json=target_json - 'plan_objective' WHERE id=${fx.canvas}`;
          await sql`UPDATE credentials SET health_status='ok', model_catalog_json=${sql.json([model, "other"])},
            model_catalog_fetched_at=now() WHERE id=${fx.first}`;
          const intent = { role: "review", from: [fx.root], description: "核对合成样本的字段",
            prompt: "请核对合成样本中的字段，逐条比对输入和输出，记录缺失的字段与格式差异。" };
          const first = { ...intent, description: "核对合成样本的格式", provider: "anthropic", model_ref: "route/other" };
          const key = randomUUID();
          const noWrites = async () => {
            assert.equal((await h.children(fx.hub)).length, 0);
            assert.equal((await sql`SELECT 1 FROM canvas_nodes WHERE canvas_id=${fx.canvas} AND node_type<>'root'`).length, 0);
            assert.equal((await sql`SELECT 1 FROM events WHERE job_id=${fx.hub} AND type='hub_decision'`).length, 0);
            assert.equal((await sql`SELECT 1 FROM event_dedup WHERE job_id=${fx.hub}`).length, 0);
          };
          const invalid = await h.invoke(fx.hub, "submit_hub_decision", { intents: [first, { ...intent, from: [randomUUID()] }] });
          assert.equal(invalid.statusCode, 422, invalid.payload);
          assert.equal(invalid.json().error_code, "invalid_node_ref", invalid.payload);
          await noWrites();

          // 第一个 Job 已写入，首个节点等待锁时，第二个任务的模型进入冷却。
          const { pending } = await sql.begin(async tx => {
            await tx`LOCK TABLE canvas_nodes IN SHARE MODE`;
            const pending = Promise.resolve(h.invoke(fx.hub, "submit_hub_decision", { intents: [first, intent] }, key));
            await waitForWrite(tx, /INSERT INTO canvas_nodes/);
            coolDownModel(fx.first, model);
            return { pending };
          });
          const rejected = await pending;
          assert.equal(rejected.statusCode, 422, rejected.payload);
          assert.equal(rejected.json().error_code, "invalid_model");
          assert.equal(rejected.json().path, "intents.1.model_ref");
          assert.equal(rejected.json().repair.category, "model_correctable");
          assert.equal(rejected.json().retryable, true);
          assert.ok(rejected.json().repair.next_action);
          await noWrites();

          coolDownModel(fx.peer, "other");
          const corrected = { intents: [first, { ...intent, model_ref: "route/other" }] };
          const newKey = randomUUID();
          const accepted = await h.invoke(fx.hub, "submit_hub_decision", corrected, newKey);
          assert.equal(accepted.statusCode, 200, accepted.payload);
          const replay = await h.invoke(fx.hub, "submit_hub_decision", corrected, newKey);
          assert.equal(replay.statusCode, 200, replay.payload);
          assert.deepEqual(replay.json(), accepted.json());
          const children = await h.children(fx.hub);
          assert.equal(children.length, 2);
          for (const child of children) {
            assert.equal(child.agent_snapshot_json.credential_id, fx.first);
            assert.equal(child.agent_snapshot_json.upstream_model, "other");
          }
          assert.equal((await sql`SELECT 1 FROM canvas_nodes WHERE canvas_id=${fx.canvas} AND node_type='intent'`).length, 2);
          assert.equal((await sql`SELECT 1 FROM events WHERE job_id=${fx.hub} AND type='hub_decision'`).length, 1);
        });
      });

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

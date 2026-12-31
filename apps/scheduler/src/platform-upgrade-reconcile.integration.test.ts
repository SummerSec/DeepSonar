import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import postgres from "postgres";
import { SCHEMA_FILE, type MigrationConnection } from "./migration-runner.js";
import { readUpgradePlan } from "./platform-upgrade-schema-plan.js";
import { beginEffect, createAttempt, markAttemptInterrupted, settleAttemptTerminal, settleEffect, settleInterruptedEffects, type AttemptDatabase } from "./domains/job-attempt/application.js";
import { countUnsettledEffects, DEFAULT_RECONCILE_LIMIT, runEffectReconcile, settleEffectByOperator } from "./domains/job-attempt/reconcile-effects-runner.js";
import { RECONCILE_INPUT_SCHEMA, RECONCILE_RESULT_SCHEMA } from "./domains/job-attempt/reconcile-effects.js";
import type { EffectKind } from "./domains/job-attempt/model.js";

const url = process.env.UPGRADE_SCHEMA_TEST_DATABASE_URL;
test("operator settlement: real PostgreSQL, kernel ownership, CLI and upgrade gate", { timeout: 120_000 }, async (t) => {
  // This suite is wired into the Actions PG job; missing configuration is a failure,
  // never a green skip. Only a freshly created database is changed or removed.
  assert.ok(url, "UPGRADE_SCHEMA_TEST_DATABASE_URL is required");
  const name = `ds_settle_test_${randomBytes(12).toString("hex")}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const parsed = new URL(url); parsed.pathname = `/${name}`;
  const db = postgres(parsed.toString(), { max: 3, onnotice: () => {} });
  const contender = postgres(parsed.toString(), { max: 1, onnotice: () => {}, connection: { application_name: name, statement_timeout: 10000 } });
  const migration = db as unknown as MigrationConnection;
  const operator = (id: string, operation = "operator-899") => ({ effect_id: id, outcome: "applied_run_terminated" as const, evidence: "fixture operator inspected positive runner exit evidence", operation_id: operation });
  let created = false;
  let roleCreated = false;
  const countRole = `${name}_count`;
  const project = randomUUID();
  async function fixture(kind: EffectKind = "agent_run", status = "effect_pending", active = true) {
    const job = randomUUID();
    await db`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json) VALUES(${job},${project},'explore','failed','{}')`;
    const attempt = await db.begin(async (tx) => {
      const kernel = tx as unknown as AttemptDatabase;
      const row = await createAttempt(kernel, job);
      await beginEffect(kernel, String(row.id), { effectId: "fixture-effect", kind });
      return String(row.id);
    });
    if (!active) await db.begin(tx => markAttemptInterrupted(tx as unknown as AttemptDatabase, job, "fixture interrupted"));
    await db`UPDATE job_attempt_effects SET status=${status} WHERE attempt_id=${attempt}`;
    const [row] = await db`SELECT id FROM job_attempt_effects WHERE attempt_id=${attempt}`;
    return { id: String(row.id), attempt, job };
  }
  const effect = async (id: string) => ({ ...(await db`SELECT * FROM job_attempt_effects WHERE id=${id}`)[0] });
  const attemptRow = async (id: string) => ({ ...(await db`SELECT * FROM job_attempts WHERE id=${id}`)[0] });
  async function reset() {
    // 反例夹具会把节点归属到本 Job（canvas_nodes.job_id），先解开引用再删 Job，避免外键阻塞清理。
    await db`UPDATE canvas_nodes SET job_id=NULL WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id=${project})`;
    await db`DELETE FROM jobs WHERE project_id=${project}`;
  }
  const kernelSettle = (connection: AttemptDatabase, attempt: string) => settleEffect(connection, attempt, "fixture-effect", {
    status: "settled", outcome: { result: "kernel-observed-exit" }, evidenceRef: "fixture:kernel-evidence",
  });
  const connection = { host: parsed.hostname, port: Number(parsed.port || 5432), username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), database: name };
  function cli(fields: Record<string, unknown>) {
    const loader = new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href;
    const entry = fileURLToPath(new URL("./platform-upgrade-reconcile-cli.ts", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", loader, entry], {
      input: JSON.stringify({ schema: RECONCILE_INPUT_SCHEMA, action: "settle", connection, ...fields }), encoding: "utf8", timeout: 20000,
    });
    assert.equal(run.error, undefined);
    assert.equal(run.stderr, "");
    assert.ok(run.status === 0 || run.status === 1);
    const output = JSON.parse(run.stdout);
    assert.equal(output.schema, RECONCILE_RESULT_SCHEMA);
    assert.equal(output.ok, run.status === 0, "ok and exit status agree");
    assert.equal(run.stdout.includes("fixture-secret-never-echo"), false);
    assert.equal(run.stdout.includes('"password"'), false);
    return output;
  }
  try {
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`); created = true;
    const bootstrap = await db.reserve();
    try { await bootstrap.unsafe(readFileSync(SCHEMA_FILE, "utf8")); } finally { bootstrap.release(); }
    await db`INSERT INTO projects(id,name) VALUES(${project},'operator settlement fixture')`;

    for (const kind of ["provision", "agent_run", "gateway_model_request"] as const) {
      for (const status of ["effect_pending", "unknown"]) await t.test(`active ${kind}/${status}: no mutation, pending remains kernel-owned`, async () => {
        await reset();
        const f = await fixture(kind, status);
        const beforeEffect = await effect(f.id), beforeAttempt = await attemptRow(f.attempt);
        assert.equal((await settleEffectByOperator(migration, operator(f.id))).settled, false);
        assert.deepEqual(await effect(f.id), beforeEffect);
        assert.deepEqual(await attemptRow(f.attempt), beforeAttempt);
        const output = cli(operator(f.id));
        assert.equal(output.ok, false); assert.equal(output.applied, 0);
        assert.equal(output.settled, false); assert.equal(output.remaining_unknown, 1); assert.equal(output.backlog_clear, false);
        assert.deepEqual(await effect(f.id), beforeEffect);
        assert.deepEqual(await attemptRow(f.attempt), beforeAttempt);
        if (status === "effect_pending") {
          await db.begin(tx => kernelSettle(tx as unknown as AttemptDatabase, f.attempt));
          const after = await effect(f.id), state = await attemptRow(f.attempt);
          assert.equal(after.evidence_ref, "fixture:kernel-evidence");
          assert.deepEqual(after.settlement_json, { result: "kernel-observed-exit" });
          assert.equal(state.phase, kind === "provision" ? "provisioned" : kind === "agent_run" ? "settling" : beforeAttempt.phase);
          assert.equal(state.state_json.current_effect_id, null);
          assert.equal((await settleEffectByOperator(migration, operator(f.id))).settled, false);
          assert.deepEqual(await effect(f.id), after);
        }
      });
    }

    await t.test("#2050 对账命令保留未知创建结果，只有单条人工证据能结清", async () => {
      await reset();
      for (const sandboxId of [null, "sandbox-2050"]) {
        const f = await fixture("provision", "unknown", false);
        await db`UPDATE job_attempts SET sandbox_id=${sandboxId} WHERE id=${f.attempt}`;
        const before = await effect(f.id);
        for (const action of ["scan", "apply"]) {
          const output = cli({ action, operation_id: "reconcile-2050" });
          assert.equal(output.ok, false);
          assert.equal(output.applied, 0);
          assert.equal(output.settlement_state, "blocked_undecided");
          assert.deepEqual(output.summary.undecided, [{
            effect_id: f.id, effect_kind: "provision",
            missing: [sandboxId ? "exact_host_destroy_receipt" : "host_provision_terminal_receipt"],
          }]);
          assert.deepEqual(await effect(f.id), before);
        }
        const evidence = sandboxId ? "宿主回执确认对应容器已销毁" : "宿主回执确认未创建且请求已终止";
        const outcome = sandboxId ? "applied_run_terminated" : "not_applied";
        const output = cli({ ...operator(f.id, "operator-2050"), outcome, evidence });
        assert.equal(output.settled, true);
        const after = await effect(f.id);
        assert.equal(after.status, "settled");
        assert.equal(after.replay_policy, before.replay_policy);
        assert.equal(after.settlement_json.operator_evidence, evidence);
        assert.equal(after.evidence_ref, "operator:operator-2050");
      }
    });

    await t.test("#2050 限量对账不会把后续批次的未知创建报告为全部结清", async () => {
      for (const limit of [1, 3]) {
        await reset();
        const canvas = `batch-${randomUUID()}`;
        await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'批次对账')`;
        for (let i = 0; i < 2; i++) {
          const { job, attempt } = await fixture("canvas_delivery", "unknown", false);
          const node = randomUUID();
          await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,verification_status) VALUES(${node},${canvas},'fact','事实','unverified')`;
          await db`INSERT INTO canvas_broadcasts(id,canvas_id,source_job_id,source_node_id,target_job_id,attempt_id,effect_id,source_node_type,delivery_status,delivered_at,payload_sha256)
            VALUES(${randomUUID()},${canvas},${job},${node},${job},${attempt},'fixture-effect','fact','injected',now(),repeat('a',64))`;
        }
        const provision = await fixture("provision", "unknown", false);
        const before = await effect(provision.id);
        for (const action of ["scan", "apply"]) {
          const result = cli({ action, operation_id: "limited-2050", limit });
          assert.equal(result.ok, false);
          assert.equal(result.backlog_clear, false);
          assert.equal(result.settlement_state, limit === 1 ? "scan_incomplete" : "blocked_undecided");
          assert.equal(result.applied, action === "scan" ? 0 : Math.min(2, limit));
          assert.ok(result.summary.unknown_total <= limit);
          assert.deepEqual(await effect(provision.id), before);
        }
        const final = cli({ action: "apply", operation_id: "remaining-2050", limit });
        assert.equal(final.applied, limit === 1 ? 1 : 0);
        assert.equal(final.settlement_state, "blocked_undecided");
        assert.equal(final.summary.undecided[0]?.effect_id, provision.id);
        assert.deepEqual(await effect(provision.id), before);
      }
    });

    await t.test("中断、单 Job 对账和全局对账只采用当前作用域内的已结算用量", async () => {
      const foreignProject = randomUUID();
      await db`INSERT INTO projects(id,name) VALUES(${foreignProject},'foreign usage fixture')`;
      for (const path of ["interrupt", "global"] as const) {
        await reset();
        for (const scenario of ["unknown", "not_reported", "settled", "foreign_job", "foreign_project"] as const) {
          const f = await fixture("gateway_model_request", "effect_pending", path === "interrupt");
          const ledgerJob = scenario === "foreign_job" ? (await fixture("gateway_model_request", "settled")).job : f.job;
          const ledgerProject = scenario === "foreign_project" ? foreignProject : project;
          const status = scenario === "unknown" || scenario === "not_reported" ? scenario : "settled";
          const [ledger] = await db`INSERT INTO job_usage_ledger(job_id,project_id,attempt_id,effect_id,request_no,provider,settlement_status)
            VALUES(${ledgerJob},${ledgerProject},${f.attempt},'fixture-effect',1,'offline',${status}) RETURNING *`;
          if (path === "interrupt") await db.begin(tx => markAttemptInterrupted(tx as unknown as AttemptDatabase, f.job, "fixture interrupted"));
          else await runEffectReconcile(migration, { action: "apply", operation_id: "fixture:global" });
          const after = await effect(f.id);
          if (scenario === "settled") {
            assert.equal(after.status, "settled", path);
            assert.equal(after.settlement_json.outcome, "applied_with_usage", path);
          } else {
            assert.equal(after.status, path === "interrupt" ? "unknown" : "effect_pending", `${path}/${scenario}`);
            assert.deepEqual(after.settlement_json, {}, `${path}/${scenario}`);
          }
          assert.deepEqual((await db`SELECT * FROM job_usage_ledger WHERE id=${ledger.id}`)[0], ledger);
        }
      }
    });

    await t.test("#1446 人类消息回执只认投递时绑定的 Attempt", async () => {
      const job = randomUUID();
      const canvas = `msg-${job.slice(0, 8)}`;
      await db`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json) VALUES(${job},${project},'explore','failed','{}')`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'fixture message canvas')`;
      const [node] = await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title) VALUES(${randomUUID()},${canvas},'human','人类消息') RETURNING id`;
      const endAttempt = async (attempt: string, offset: string) => {
        await db`UPDATE job_attempts SET started_at=now() - ${offset}::interval WHERE id=${attempt}`;
        await db.begin(tx => settleAttemptTerminal(tx as unknown as AttemptDatabase, job, "failed", { reason: "fixture terminal" }));
      };
      const oldAttempt = await db.begin(async (tx) => {
        const kernel = tx as unknown as AttemptDatabase;
        return String((await createAttempt(kernel, job)).id);
      });
      await endAttempt(oldAttempt, "2 hours");
      const message = randomUUID();
      const effectId = `human_message:${message}`;
      const currentAttempt = await db.begin(async (tx) => {
        const kernel = tx as unknown as AttemptDatabase;
        const row = await createAttempt(kernel, job);
        await tx`UPDATE job_attempts SET started_at=now() - interval '5 minutes' WHERE id=${String(row.id)}`;
        // 先在 active 期间登记投递效果，再走真实终态；终态会把未结算投递标成 unknown。
        assert.ok(await beginEffect(kernel, String(row.id), { effectId, kind: "canvas_delivery" }), "投递效果必须登记成功");
        await settleAttemptTerminal(kernel, job, "failed", { reason: "fixture terminal" });
        return String(row.id);
      });
      const [effectRow] = await db`SELECT id FROM job_attempt_effects WHERE attempt_id=${currentAttempt} AND effect_id=${effectId}`;
      assert.ok(effectRow?.id, "本轮必须存在待查的投递效果");
      const effectIdRow = String(effectRow.id);
      const apply = async () => {
        await runEffectReconcile(db as unknown as MigrationConnection, { action: "apply", operation_id: `fixture-1446-${message.slice(0, 8)}` });
        return effect(effectIdRow);
      };
      const scanned = async () => {
        const result = await runEffectReconcile(db as unknown as MigrationConnection, { action: "scan", operation_id: `fixture-1446-scan-${message.slice(0, 8)}` });
        assert.ok(result.summary.unknown_total >= 1, "反例必须真的参与扫描");
      };
      await db`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body,delivery_status,delivered_at,attempt_id)
        VALUES(${message},${canvas},${String(node.id)},'job',${job},'fixture body','injected',now(),${oldAttempt})`;
      await scanned();
      assert.equal((await apply()).status, "unknown", "旧轮次回执不得结算本轮");
      await db`UPDATE human_messages SET attempt_id=NULL WHERE id=${message}`;
      await scanned();
      assert.equal((await apply()).status, "unknown", "缺少归属证据时保持未知");
      await db`UPDATE human_messages SET attempt_id=${currentAttempt} WHERE id=${message}`;
      assert.equal((await effect(effectIdRow)).status, "unknown", "对账入口前必须仍为未结算");
      const settled = await apply();
      assert.equal(settled.status, "settled", "全局对账入口必须按本轮回执结算");
      assert.equal(String(settled.settlement_json?.outcome), "delivered");
    });

    await t.test("#1446 广播回执要求本次 Attempt 绑定与送达证据", async () => {
      const job = randomUUID();
      const canvas = `bc-${job.slice(0, 8)}`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'fixture broadcast canvas')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${job},${project},${canvas},'explore','failed','{}')`;
      const [factNode] = await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,verification_status) VALUES(${randomUUID()},${canvas},'fact','事实','unverified') RETURNING id`;
      const effectId = `n${String(factNode.id)}:${job}:1`;
      const attemptId = await db.begin(async (tx) => {
        const kernel = tx as unknown as AttemptDatabase;
        const row = await createAttempt(kernel, job);
        await tx`UPDATE job_attempts SET started_at=now() - interval '5 minutes' WHERE id=${String(row.id)}`;
        assert.ok(await beginEffect(kernel, String(row.id), { effectId, kind: "canvas_delivery" }), "广播效果必须登记成功");
        await settleAttemptTerminal(kernel, job, "failed", { reason: "fixture terminal" });
        return String(row.id);
      });
      // 旧判定前提：本 Job 自己的节点确实存在（这样旧规则才会判成已送达）
      await db`UPDATE canvas_nodes SET job_id=${job} WHERE id=${factNode.id}`;
      const [effectRow] = await db`SELECT id FROM job_attempt_effects WHERE attempt_id=${attemptId} AND effect_id=${effectId}`;
      assert.ok(effectRow?.id, "本轮必须存在待查的广播效果");
      const effectPk = String(effectRow.id);
      const apply = async () => {
        await runEffectReconcile(db as unknown as MigrationConnection, { action: "apply", operation_id: `fixture-1446-bc-${job.slice(0, 8)}` });
        return effect(effectPk);
      };
      // 节点还在，但这轮广播尚未送达：不得结算
      await db`INSERT INTO canvas_broadcasts(id,canvas_id,source_job_id,source_node_id,target_job_id,attempt_id,effect_id,source_node_type,delivery_status,payload_sha256)
        VALUES(${randomUUID()},${canvas},${job},${String(factNode.id)},${job},${attemptId},${effectId},'fact','planned',repeat('a',64))`;
      assert.equal((await apply()).status, "unknown", "节点存在但本次广播未送达不得结算");
      // 送达证据到位（injected + delivered_at）才结算      // 在线中断入口用「另建的仍 active 的 pending 投递」验证 pending → unknown，
      // 不能用上面终态后的记录串验（那样即使中断入口什么都没处理也会通过）。
      const interruptJob = randomUUID();
      const interruptCanvas = `ic-${interruptJob.slice(0, 8)}`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${interruptCanvas},${project},'interrupt canvas')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${interruptJob},${project},${interruptCanvas},'explore','running','{}')`;
      const [interruptNode] = await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,verification_status,job_id)
        VALUES(${randomUUID()},${interruptCanvas},'fact','事实','unverified',${interruptJob}) RETURNING id`;
      const interruptEffectId = `n${String(interruptNode.id)}:${interruptJob}:1`;
      let interruptEffectPk = "";
      const interruptAttempt = await db.begin(async (tx) => {
        const kernel = tx as unknown as AttemptDatabase;
        const row = await createAttempt(kernel, interruptJob);
        assert.ok(
          await beginEffect(kernel, String(row.id), { effectId: interruptEffectId, kind: "canvas_delivery" }),
          "中断用例的投递效果必须登记成功",
        );
        const [pending] = await tx`SELECT id, status FROM job_attempt_effects WHERE attempt_id=${String(row.id)} AND effect_id=${interruptEffectId}`;
        assert.equal(String(pending?.status), "effect_pending", "调用中断入口之前必须仍未结算");
        interruptEffectPk = String(pending.id);
        return String(row.id);
      });
      const interrupted = await settleInterruptedEffects(
        migration as unknown as AttemptDatabase,
        interruptAttempt,
        { preservePendingGatewayRequests: true },
      );
      assert.ok(interrupted.unknown >= 1, "中断入口必须实际处理到这条待结算投递");
      assert.equal((await effect(interruptEffectPk)).status, "unknown", "中断入口不得凭节点存在性结算");

      // 对照：同一条中断入口，在有本轮送达回执时必须结算为 delivered。
      const deliveredJob = randomUUID();
      const deliveredCanvas = `dc-${deliveredJob.slice(0, 8)}`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${deliveredCanvas},${project},'delivered canvas')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${deliveredJob},${project},${deliveredCanvas},'explore','running','{}')`;
      const [deliveredNode] = await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,verification_status,job_id)
        VALUES(${randomUUID()},${deliveredCanvas},'fact','事实','unverified',${deliveredJob}) RETURNING id`;
      const deliveredEffectId = `n${String(deliveredNode.id)}:${deliveredJob}:1`;
      let deliveredEffectPk = "";
      const deliveredAttempt = await db.begin(async (tx) => {
        const kernel = tx as unknown as AttemptDatabase;
        const row = await createAttempt(kernel, deliveredJob);
        assert.ok(
          await beginEffect(kernel, String(row.id), { effectId: deliveredEffectId, kind: "canvas_delivery" }),
          "对照用例的投递效果必须登记成功",
        );
        const [pending] = await tx`SELECT id FROM job_attempt_effects WHERE attempt_id=${String(row.id)} AND effect_id=${deliveredEffectId}`;
        deliveredEffectPk = String(pending.id);
        await tx`INSERT INTO canvas_broadcasts(id,canvas_id,source_job_id,source_node_id,target_job_id,attempt_id,effect_id,source_node_type,delivery_status,delivered_at,payload_sha256)
          VALUES(${randomUUID()},${deliveredCanvas},${deliveredJob},${String(deliveredNode.id)},${deliveredJob},${String(row.id)},${deliveredEffectId},'fact','injected',now(),${"a".repeat(64)})`;
        return String(row.id);
      });
      const delivered = await settleInterruptedEffects(
        migration as unknown as AttemptDatabase,
        deliveredAttempt,
        { preservePendingGatewayRequests: true },
      );
      assert.ok(delivered.settled >= 1, "有本轮回执时中断入口必须结算");
      const deliveredAfter = await effect(deliveredEffectPk);
      assert.equal(deliveredAfter.status, "settled", "有回执的投递必须结算为 settled");
      assert.equal(String(deliveredAfter.settlement_json?.outcome), "delivered");

      await db`UPDATE canvas_broadcasts SET delivery_status='injected', delivered_at=now() WHERE effect_id=${effectId} AND attempt_id=${attemptId}`;
      const settled = await apply();
      assert.equal(settled.status, "settled", "本次广播已送达必须结算");
      assert.equal(String(settled.settlement_json?.outcome), "delivered");
    });

    // #1446 r26：直接消息（human_message:<id>）也要有独立的在线中断真库用例——
    // 本轮回执才结算，缺回执或跨轮回执都保持未知（injected ≠ 已读，也不能跨轮串验）。
    await t.test("#1446 直接消息：本轮回执才结算，缺回执或跨轮回执保持未知", async () => {
      const seedMessage = async (status: string, bindOtherAttempt: string | null) => {
        const job = randomUUID();
        const canvas = `hm-${job.slice(0, 8)}`;
        await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'human message canvas')`;
        await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${job},${project},${canvas},'explore','running','{}')`;
        const [node] = await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,job_id)
          VALUES(${randomUUID()},${canvas},'human','人工消息',${job}) RETURNING id`;
        // 跨轮用例需要一个真实存在的旧 Attempt（attempt_id 有外键）
        let boundAttempt = bindOtherAttempt;
        if (bindOtherAttempt === "other") {
          const otherJob = randomUUID();
          await db`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json) VALUES(${otherJob},${project},'explore','failed','{}')`;
          const otherAttempt = randomUUID();
          await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase) VALUES(${otherAttempt},${otherJob},1,'failed','terminal')`;
          boundAttempt = otherAttempt;
        }
        const message = randomUUID();
        await db`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body,delivery_status,delivered_at,attempt_id)
          VALUES(${message},${canvas},${String(node.id)},'job',${job},'直接消息正文',${status},
            ${status === "planned" ? null : new Date()},${boundAttempt})`;
        const effectId = `human_message:${message}`;
        let effectPk = "";
        const attemptId = await db.begin(async (tx) => {
          const kernel = tx as unknown as AttemptDatabase;
          const row = await createAttempt(kernel, job);
          assert.ok(await beginEffect(kernel, String(row.id), { effectId, kind: "canvas_delivery" }), "直接消息效果必须登记成功");
          const [pending] = await tx`SELECT id, status FROM job_attempt_effects WHERE attempt_id=${String(row.id)} AND effect_id=${effectId}`;
          assert.equal(String(pending?.status), "effect_pending", "调用中断入口之前必须仍未结算");
          effectPk = String(pending.id);
          if (status !== "planned" && bindOtherAttempt === null) {
            await tx`UPDATE human_messages SET attempt_id=${String(row.id)} WHERE id=${message}`;
          }
          return String(row.id);
        });
        return { attemptId, effectPk };
      };

      const bound = await seedMessage("injected", null);
      const boundResult = await settleInterruptedEffects(migration as unknown as AttemptDatabase, bound.attemptId, {
        preservePendingGatewayRequests: true,
      });
      assert.ok(boundResult.settled >= 1, "本轮已送达的直接消息必须结算");
      const boundAfter = await effect(bound.effectPk);
      assert.equal(boundAfter.status, "settled", "有回执的直接消息必须 settled");
      assert.equal(String(boundAfter.settlement_json?.outcome), "delivered");

      const overdue = await seedMessage("planned", null);
      const overdueResult = await settleInterruptedEffects(migration as unknown as AttemptDatabase, overdue.attemptId, {
        preservePendingGatewayRequests: true,
      });
      assert.equal(overdueResult.settled, 0, "没有回执的直接消息不得结算");
      assert.equal((await effect(overdue.effectPk)).status, "unknown", "缺回执必须保持未知");

      const cross = await seedMessage("injected", "other");
      const crossResult = await settleInterruptedEffects(migration as unknown as AttemptDatabase, cross.attemptId, {
        preservePendingGatewayRequests: true,
      });
      assert.equal(crossResult.settled, 0, "跨轮回执不得结算本轮投递");
      assert.equal((await effect(cross.effectPk)).status, "unknown", "跨轮回执必须保持未知");
    });

    await t.test("interrupted unknown stays blocked until one audited attestation; repeat and late kernel preserve evidence", async () => {
      await reset();
      const f = await fixture("agent_run", "unknown", false);
      const before = await effect(f.id), state = await attemptRow(f.attempt);
      const maintenance = await db`SELECT * FROM platform_upgrade_state`;
      const settings = await db`SELECT * FROM global_settings`;
      const scan = await runEffectReconcile(migration, { action: "apply", operation_id: "auto-899" });
      assert.equal(scan.applied, 0); assert.equal(scan.ok, false);
      const reserved = await db.reserve();
      try {
        const plan = () => readUpgradePlan(reserved as unknown as MigrationConnection, { source_schema_sha256: createHash("sha256").update(readFileSync(SCHEMA_FILE)).digest("hex") });
        const blocked = await plan();
        assert.ok(blocked.blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"));
        const output = cli(operator(f.id));
        assert.equal(output.ok, true); assert.equal(output.remaining_unknown, 0); assert.equal(output.backlog_clear, true);
        const after = await effect(f.id);
        assert.equal(after.replay_policy, before.replay_policy);
        assert.equal(after.evidence_ref, "operator:operator-899");
        assert.deepEqual(after.settlement_json, { outcome: "applied_run_terminated", reconciled_by: "operator-settlement", reconcile_operation_id: "operator-899", operator_evidence: operator(f.id).evidence });
        assert.ok(after.settled_at);
        const clear = await plan();
        assert.equal(clear.blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), false);
        assert.deepEqual(clear.blocking_errors, blocked.blocking_errors.filter(e => e.code !== "UNSETTLED_SOURCE_EFFECTS"));
        assert.equal(clear.plan_hash, blocked.plan_hash);
        assert.equal(clear.claims_paused, blocked.claims_paused);
        const duplicate = cli(operator(f.id, "operator-repeat"));
        assert.equal(duplicate.ok, false); assert.equal(duplicate.applied, 0); assert.equal(duplicate.remaining_unknown, 0); assert.equal(duplicate.backlog_clear, true);
        await db.begin(tx => kernelSettle(tx as unknown as AttemptDatabase, f.attempt));
        assert.deepEqual(await effect(f.id), after);
        assert.deepEqual(await attemptRow(f.attempt), state);
        assert.deepEqual(await db`SELECT * FROM platform_upgrade_state`, maintenance);
        assert.deepEqual(await db`SELECT * FROM global_settings`, settings);
      } finally { reserved.release(); }
    });

    for (const winner of ["operator", "kernel"] as const) await t.test(`${winner} wins overlapping settlement; loser cannot overwrite evidence`, async () => {
      await reset();
      const f = await fixture("agent_run", "effect_pending", false);
      const first = await db.reserve();
      let pending: Promise<unknown> | undefined;
      try {
        await first.unsafe("BEGIN");
        if (winner === "operator") await settleEffectByOperator(first as unknown as MigrationConnection, operator(f.id));
        else await kernelSettle(first as unknown as AttemptDatabase, f.attempt);
        const recorded = (await first`SELECT * FROM job_attempt_effects WHERE id=${f.id}`)[0];
        pending = winner === "operator"
          ? contender.begin(tx => kernelSettle(tx as unknown as AttemptDatabase, f.attempt))
          : settleEffectByOperator(contender as unknown as MigrationConnection, operator(f.id));
        // Observe a real PG lock wait before releasing the winner, not a timing guess.
        pending.catch(() => {});
        let blocked = false;
        for (let n = 0; n < 100; n++) {
          const rows = await db`SELECT 1 FROM pg_stat_activity WHERE application_name=${name} AND cardinality(pg_blocking_pids(pid)) > 0`;
          if (rows.length) { blocked = true; break; }
          await delay(20);
        }
        assert.equal(blocked, true, "the second connection actually competed for the row");
        await first.unsafe("COMMIT");
        const result = await pending;
        if (winner === "kernel") assert.equal((result as { settled: boolean }).settled, false);
        assert.deepEqual(await effect(f.id), { ...recorded });
      } finally {
        await first.unsafe("ROLLBACK"); first.release();
        await pending?.catch(() => {});
      }
    });

    await t.test("CLI separates single-row success from the global backlog, including beyond scan limit", async () => {
      await reset();
      const one = await fixture("agent_run", "unknown", false), two = await fixture("agent_run", "unknown", false);
      const partial = cli(operator(one.id));
      assert.equal(partial.ok, true); assert.equal(partial.applied, 1); assert.equal(partial.remaining_unknown, 1); assert.equal(partial.backlog_clear, false);
      assert.equal(cli(operator(two.id)).remaining_unknown, 0);
      const missing = cli(operator(randomUUID()));
      assert.equal(missing.ok, false); assert.equal(missing.applied, 0); assert.equal(missing.backlog_clear, true);
      const active = await fixture("gateway_model_request", "effect_pending", true);
      await db`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status)
        SELECT ${active.attempt},${active.job},'bulk-' || n,'gateway_model_request',CASE WHEN n % 2=0 THEN 'unknown' ELSE 'effect_pending' END FROM generate_series(1,${DEFAULT_RECONCILE_LIMIT + 1}) n`;
      const last = await fixture("agent_run", "unknown", false);
      const output = cli(operator(last.id));
      assert.equal(output.ok, true); assert.equal(output.remaining_unknown, DEFAULT_RECONCILE_LIMIT + 2);
      assert.equal(output.backlog_clear, false);
      assert.deepEqual(await countUnsettledEffects(migration), {
        total: DEFAULT_RECONCILE_LIMIT + 2,
        blocking: DEFAULT_RECONCILE_LIMIT + 2,
        usage_awaiting_verification: 0,
      });
    });

    await t.test("invalid CLI input and SQL failure never claim a verified empty backlog or echo secrets", async () => {
      await reset();
      const f = await fixture("agent_run", "unknown", false), before = await effect(f.id);
      for (const invalid of [{ effect_id: "bad" }, { outcome: "guessed" }, { evidence: "short" }, { evidence: "x".repeat(513) }, { operation_id: "bad operation" }]) {
        const output = cli({ ...operator(f.id), ...invalid });
        assert.equal(output.ok, false); assert.equal(output.remaining_unknown, null); assert.equal(output.backlog_clear, null);
        assert.deepEqual(await effect(f.id), before);
      }
      const badConnection = cli({ ...operator(f.id), connection: { ...connection, database: "fixture-secret-never-echo" } });
      assert.equal(badConnection.ok, false); assert.equal(badConnection.remaining_unknown, null);
      // An isolated role loses SELECT after its UPDATE commits. The real next
      // query fails, exercising partial success without a fake PostgreSQL driver.
      await admin.unsafe(`CREATE ROLE "${countRole}" LOGIN PASSWORD 'fixture-secret-never-echo'`);
      roleCreated = true;
      await db.unsafe(`GRANT USAGE ON SCHEMA public TO "${countRole}";
        GRANT SELECT, UPDATE ON job_attempt_effects TO "${countRole}";
        GRANT SELECT ON job_attempts TO "${countRole}";
        CREATE FUNCTION fixture_break_count() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          REVOKE SELECT ON job_attempt_effects FROM "${countRole}";
          RETURN NULL; END $$;
        CREATE TRIGGER fixture_break_count AFTER UPDATE ON job_attempt_effects FOR EACH STATEMENT EXECUTE FUNCTION fixture_break_count()`);
      const failedCount = cli({ ...operator(f.id), connection: { ...connection, username: countRole, password: "fixture-secret-never-echo" } });
      assert.equal(failedCount.ok, false); assert.equal(failedCount.settled, true); assert.equal(failedCount.applied, 1);
      assert.equal(failedCount.remaining_unknown, null); assert.equal(failedCount.backlog_clear, null);
      await db.unsafe("DROP TRIGGER fixture_break_count ON job_attempt_effects; DROP FUNCTION fixture_break_count()");
      assert.equal((await effect(f.id)).status, "settled");
    });

    await t.test("upgrade schema plan and host drain SQL exempt gatewayUsageAwaitingVerification while failing closed on blocking effects", async () => {
      await reset();
      const deployUpgrade = await import(new URL("../../../deploy/platform-upgrade.mjs", import.meta.url).href) as {
        PLATFORM_CLAIMS_SNAPSHOT_SQL: string;
      };
      const sourceSchemaHash = createHash("sha256").update(readFileSync(SCHEMA_FILE)).digest("hex");
      const foreignProject = randomUUID();
      await db`INSERT INTO projects(id,name) VALUES(${foreignProject},'foreign awaiting fixture')`;
      const queryHostClaims = async () => {
        const [row] = (await db.unsafe(deployUpgrade.PLATFORM_CLAIMS_SNAPSHOT_SQL)) as { json_build_object: Record<string, unknown> }[];
        return row.json_build_object;
      };

      const seededIds: { effectId: string; ledgerId: string }[] = [];
      for (const [index, source] of (["gateway_error", "gateway_response", "gateway_stream"] as const).entries()) {
        const job = randomUUID();
        const tokenId = randomUUID();
        const effectKey = `gateway_model_request:${source}:${index + 1}`;
        await db`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json) VALUES(${job},${project},'explore','succeeded','{}')`;
        await db`INSERT INTO job_tokens(id,job_id,project_id,token_prefix,token_hash,max_requests,workload,status,expires_at)
          VALUES(${tokenId},${job},${project},${`tok_up_${tokenId.slice(0, 8)}`},'fixture-hash',100,'main','revoked',now()+interval '1 hour')`;
        const attempt = await db.begin(async (tx) => {
          const kernel = tx as unknown as AttemptDatabase;
          const row = await createAttempt(kernel, job);
          return String(row.id);
        });
        await db`UPDATE job_attempts SET status='succeeded', finished_at=now() WHERE id=${attempt}`;
        const [eff] = await db`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status,replay_policy,intent_json,resource_identity_json,settlement_json)
          VALUES(${attempt},${job},${effectKey},'gateway_model_request','unknown','never',
            ${db.json({ workload: "main" })},
            ${db.json({ job_token_id: tokenId, request_no: index + 1 })},
            ${db.json({ result: "unknown_effect" })}) RETURNING id`;
        const [led] = await db`INSERT INTO job_usage_ledger(job_id,project_id,attempt_id,job_token_id,effect_id,request_no,provider,settlement_status,source,workload)
          VALUES(${job},${project},${attempt},${tokenId},${effectKey},${index + 1},'openai','unknown',${source},'main') RETURNING id`;
        seededIds.push({ effectId: String(eff.id), ledgerId: String(led.id) });
      }

      const reserved = await db.reserve();
      try {
        const plan = () => readUpgradePlan(reserved as unknown as MigrationConnection, { source_schema_sha256: sourceSchemaHash });
        const clear = await plan();
        assert.equal(clear.blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), false, "awaiting-usage rows must not block schema plan");
        const claimsClear = await queryHostClaims();
        assert.equal(claimsClear.effect_pending_attempts, 0);
        assert.equal(claimsClear.unknown_effect_attempts, 0, "awaiting-usage rows must not block host drain SQL");

        // Original rows stay unknown + replay_policy='never' + ledger unknown.
        for (const item of seededIds) {
          const eff = await effect(item.effectId);
          assert.equal(eff.status, "unknown");
          assert.equal(eff.replay_policy, "never");
          const [led] = await db`SELECT settlement_status FROM job_usage_ledger WHERE id=${item.ledgerId}`;
          assert.equal(led.settlement_status, "unknown");
        }

        // 只有待核实用量时，限量扫描仍允许继续，但不能报告全部结清。
        const limited = await runEffectReconcile(migration, { action: "scan", operation_id: "usage-2050", limit: 1 });
        assert.equal(limited.ok, true);
        assert.equal(limited.backlog_clear, false);
        assert.equal(limited.settlement_state, "unblocked_awaiting_usage");

        // #2050 只扫一条时，批次外待核实的用量不能抵消未知创建结果。
        const provision = await fixture("provision", "unknown", false);
        for (const action of ["scan", "apply"] as const) {
          const batch = await runEffectReconcile(migration, { action, operation_id: "batch-2050", limit: 1 });
          assert.equal(batch.settlement_state, "blocked_undecided");
          assert.equal(batch.blocking_undecided_count, 1);
          assert.equal(batch.summary.undecided[0]?.effect_id, provision.id);
        }
        await db`DELETE FROM jobs WHERE id=${provision.job}`;

        // Negative guard 1: foreign project ledger fails closed.
        await db`UPDATE job_usage_ledger SET project_id=${foreignProject} WHERE id=${seededIds[0].ledgerId}`;
        assert.equal((await plan()).blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), true);
        assert.equal((await queryHostClaims()).unknown_effect_attempts, 1);
        await db`UPDATE job_usage_ledger SET project_id=${project} WHERE id=${seededIds[0].ledgerId}`;

        // Negative guard 2: not_reported ledger status fails closed.
        await db`UPDATE job_usage_ledger SET settlement_status='not_reported' WHERE id=${seededIds[0].ledgerId}`;
        assert.equal((await plan()).blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), true);
        assert.equal((await queryHostClaims()).unknown_effect_attempts, 1);
        await db`UPDATE job_usage_ledger SET settlement_status='unknown' WHERE id=${seededIds[0].ledgerId}`;

        // Negative guard 3: orphan gateway_model_request (no ledger row) fails closed.
        const orphan = await fixture("gateway_model_request", "unknown", false);
        assert.equal((await plan()).blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), true);
        assert.equal((await queryHostClaims()).unknown_effect_attempts, 1);
        await db`DELETE FROM jobs WHERE id=${orphan.job}`;

        // Negative guard 4: effect_pending fails closed.
        const pending = await fixture("gateway_model_request", "effect_pending", false);
        assert.equal((await plan()).blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), true);
        assert.equal((await queryHostClaims()).effect_pending_attempts, 1);
        await db`DELETE FROM jobs WHERE id=${pending.job}`;

        // Negative guard 5: agent_run unknown fails closed.
        const run = await fixture("agent_run", "unknown", false);
        assert.equal((await plan()).blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), true);
        assert.equal((await queryHostClaims()).unknown_effect_attempts, 1);
        await db`DELETE FROM jobs WHERE id=${run.job}`;

        // Back to clear when only awaiting-usage rows remain.
        assert.equal((await plan()).blocking_errors.some(e => e.code === "UNSETTLED_SOURCE_EFFECTS"), false);
        assert.equal((await queryHostClaims()).unknown_effect_attempts, 0);
      } finally { reserved.release(); }
    });
  } finally {
    await contender.end({ timeout: 5 }); await db.end({ timeout: 5 });
    if (created) await admin.unsafe(`DROP DATABASE "${name}"`);
    if (roleCreated) await admin.unsafe(`DROP ROLE "${countRole}"`);
    await admin.end({ timeout: 5 });
  }
});

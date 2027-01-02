import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { isolatedPostgres, waitForBlockedQueries } from "./isolated-postgres.fixture.js";

async function start(t: TestContext, mode: "gateway" | "executor" | "restart", jobId: string) {
  const child = fork(new URL("./effect-crash.fixture.ts", import.meta.url), [mode, jobId], {
    execArgv: ["--import", "tsx"],
    env: {
      PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, BLOB_DIR: process.env.BLOB_DIR, TMPDIR: process.env.BLOB_DIR,
      DEEPSONAR_MASTER_KEY: process.env.DEEPSONAR_MASTER_KEY, AGENT_MODE: "fake", DEEPSONAR_VULNOLOGY_ENABLED: "false",
    },
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    const result = await exited;
    if (mode === "restart") assert.deepEqual(result, [0, null], "重启进程必须正常关闭");
  });
  const [message] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(60_000) }),
    exited.then(([code, signal]) => assert.fail(`子进程提前退出：${code ?? signal}`)),
  ]);
  const ready = z.object({
    pid: z.number().int().positive(), address: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/), claimed: z.number(),
    budget: z.object({ totalUsed: z.number(), workloadUsed: z.number(), totalLimit: z.number(), workloadLimit: z.number(), exhausted: z.boolean() }),
  }).parse(message);
  assert.equal(ready.pid, child.pid);
  t.diagnostic(`${mode} 子进程 ${ready.pid}，领取 ${ready.claimed}，累计请求 ${ready.budget.totalUsed}`);
  return { ...ready, async crash() {
    // 只向本次 fork 持有且通过专属 IPC 确认身份的活动子进程发送信号。
    assert.ok(child.connected && !child.killed && child.exitCode === null && child.signalCode === null && child.pid === ready.pid);
    assert.ok(child.kill("SIGKILL"));
    assert.deepEqual(await exited, [null, "SIGKILL"]);
  } };
}

test("#2104 跨进程恢复只认持久化效果和预算", { timeout: 180_000 }, async t => {
  process.env.DEEPSONAR_MASTER_KEY = randomBytes(32).toString("hex");
  const sql = await isolatedPostgres(t);
  const { createAttempt, beginEffect } = await import("./domains/job-attempt/index.js");
  const { asSqlExecutor } = await import("./db-types.js");
  const { mintJobToken } = await import("./gateway.js");
  const { mintJobCapabilityToken } = await import("./domains/platform-api/index.js");
  const { completionReceiptId } = await import("./domains/event-ingestion/completion-receipt.js");
  const { readHistoricalRequestBudget } = await import("./gateway-request-budget.js");
  const { encryptSecret } = await import("./credentials.js");
  const { freezeGatewayProviderBinding } = await import("./gateway-provider-binding.js");
  const { resolveRuntimeKnobs, freezeRuntimeKnobs } = await import("./runtime-knobs.js");
  async function project() {
    const id = randomUUID();
    await sql`INSERT INTO projects(id,name) VALUES(${id},${id})`;
    return id;
  }

  async function state(jobId: string) {
    const [job] = await sql`SELECT status,lease_expires_at,
      (SELECT count(*)::int FROM events WHERE job_id=jobs.id AND type='done') AS done,
      (SELECT count(*)::int FROM job_snapshots WHERE job_id=jobs.id) AS snapshots,
      (SELECT count(*)::int FROM jobs child WHERE child.parent_job_id=jobs.id) AS children
      FROM jobs WHERE id=${jobId}`;
    const attempts = await sql`SELECT id,status,phase,replay_policy,outcome_json FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no`;
    const effects = await sql`SELECT id,attempt_id,effect_id,effect_kind,status,replay_policy FROM job_attempt_effects
      WHERE job_id=${jobId} ORDER BY effect_kind,effect_id`;
    return { job, attempts: [...attempts], effects: [...effects] };
  }
  async function checkInterrupted(jobId: string, before: Awaited<ReturnType<typeof state>>) {
    assert.ok(before.job.lease_expires_at);
    assert.ok(before.effects.every(e => e.attempt_id === before.attempts[0].id));
    const after = await state(jobId);
    assert.deepEqual(after.job, { status: "orphan", lease_expires_at: null, done: 0, snapshots: 1, children: 0 });
    assert.deepEqual(after.attempts.map(a => [a.id, a.status, a.phase, a.replay_policy]),
      [[before.attempts[0].id, "orphan", "terminal", "never"]]);
    assert.deepEqual(after.effects, before.effects.map(e => e.status === "effect_pending" ? { ...e, status: "unknown" } : e));
    return after.attempts[0].outcome_json;
  }

  for (const window of ["effect_pending", "settlement", "settled"]) {
    await t.test(`${window} 时终止调度器，重启后不重放、不重置预算、不错误推进`, async ctx => {
      const projectId = await project();
      const settled = window === "settled";
      let calls = 0;
      const reply = (res: ServerResponse) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "合成响应" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      const upstream = createServer((req, res) => {
        req.resume();
        if (++calls !== 2) reply(res);
      });
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      ctx.after(async () => {
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
      });
      const address = upstream.address();
      assert.ok(address && typeof address !== "string");
      const jobId = randomUUID(), credentialId = randomUUID();
      const secret = encryptSecret(randomUUID());
      const settings = { providers: { openai: { api: "openai-completions", models: [{ id: "synthetic" }] } } };
      const [credential] = await sql`INSERT INTO credentials(id,project_id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,public_metadata_json,settings_config_json)
        VALUES(${credentialId},${projectId},${window},'llm_provider','openai',${secret.ciphertext},${secret.nonce},${secret.auth_tag},
          ${credentialId},'test',${sql.json({ base_url: `http://127.0.0.1:${address.port}` })},${sql.json(settings)}) RETURNING *`;
      const snapshot = {
        agent_cli: "pi", name: "audit", model: "synthetic", pi_provider: "openai", credential_id: credentialId,
        platform_tools: ["mark_job_done"], settings_config_json: settings, config_files: [], pi_extensions: [],
        gateway_provider_binding: freezeGatewayProviderBinding({ ...credential, id: credentialId, provider: "openai" }),
        runtime_knobs: freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "audit", job: { jobTokenMaxRequests: 2, timeoutSec: 3600 } })),
      };
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${jobId},${projectId},'audit','running',${JSON.stringify(snapshot)}::text::jsonb,now(),3600,now()+interval '1 hour')`;
      const attemptId = await sql.begin(async tx => {
        const db = asSqlExecutor(tx);
        const attempt = await createAttempt(db, jobId);
        await beginEffect(db, String(attempt.id), { kind: "agent_run", effectId: "agent_run:1", replayPolicy: "never" });
        return String(attempt.id);
      });
      const token = await mintJobToken({ jobId, projectId, credentialId, workload: "main", maxRequests: 2, ttlSec: 3600 });
      const capability = await mintJobCapabilityToken(jobId);
      const key = randomUUID(), requestId = randomUUID();
      const send = (base: string, id: string) => fetch(`${base}/gateway/v1/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json", "x-deepsonar-request-id": id },
        body: JSON.stringify({ model: "synthetic", messages: [], max_tokens: 1 }), signal: AbortSignal.timeout(60_000),
      });
      const complete = (base: string) => fetch(`${base}/control/v1/jobs/${jobId}/operations/mark_job_done`, {
        method: "POST", headers: { authorization: `Bearer ${capability.token}`, "idempotency-key": key,
          "x-deepsonar-proposal-revision": "0", "content-type": "application/json" },
        body: JSON.stringify({ summary: "本地合成任务请求完成" }), signal: AbortSignal.timeout(60_000),
      });
      const first = await start(ctx, "gateway", jobId);
      assert.equal(first.claimed, 0);
      const initial = await send(first.address, randomUUID());
      assert.equal(initial.status, 200, await initial.text());
      const arrival = once(upstream, "request", { signal: AbortSignal.timeout(30_000) });
      const pending = send(first.address, requestId).then(async res => { await res.text(); return res.status; }).catch((error: unknown) => error);
      const [, response] = await arrival;
      if (settled) {
        reply(response);
        assert.equal(await pending, 200);
      }
      const completion = await complete(first.address);
      const receipt = completionReceiptId(jobId, key);
      assert.equal(completion.status, settled ? 200 : 409);
      assert.partialDeepStrictEqual(await completion.json(), settled
        ? { accepted: true, receipt_ref: receipt, receipt_status: "persisted_deferred" }
        : { accepted: false, error_code: "COMPLETION_GATEWAY_REQUEST_INFLIGHT", retryable: true });
      const journal = async () => {
        const tokens = await sql`SELECT id,used_requests,used_tokens::int FROM job_tokens WHERE job_id=${jobId}`;
        const ledger = await sql`SELECT attempt_id,effect_id,request_no,total_tokens::int,settlement_status FROM job_usage_ledger WHERE job_id=${jobId} ORDER BY request_no`;
        const receipts = await sql`SELECT event_id,attempt_id,payload_json->>'operation' AS operation FROM events
          WHERE job_id=${jobId} AND type='control_receipt' ORDER BY job_seq`;
        return { tokens: [...tokens], ledger: [...ledger], receipts: [...receipts] };
      };
      const budget = await readHistoricalRequestBudget(sql, jobId, "main");
      assert.deepEqual(budget, { totalUsed: 2, workloadUsed: 2, totalLimit: 2, workloadLimit: 2, exhausted: true });
      const charged = await journal();
      const requestNos = settled ? [1, 2] : [1];
      assert.deepEqual(charged.tokens, [{ id: token.id, used_requests: 2, used_tokens: 2 * requestNos.length }]);
      assert.deepEqual(charged.ledger, requestNos.map(n => ({ attempt_id: attemptId, effect_id: `gateway_model_request:${token.id}:${n}`,
        request_no: n, total_tokens: 2, settlement_status: "settled" })));
      assert.equal(charged.receipts[0].operation, "gateway_request_budget");
      assert.deepEqual(charged.receipts.slice(1), settled ? [{ event_id: receipt, attempt_id: attemptId, operation: "mark_job_done" }] : []);
      const before = await state(jobId);
      assert.equal(before.job.status, "running");
      assert.equal(before.job.done, 0);
      assert.deepEqual(before.attempts.map(a => [a.id, a.status, a.phase]), [[attemptId, "active", "agent.effect_pending"]]);
      assert.deepEqual(before.effects.map(e => [e.effect_kind, e.status, e.replay_policy]), [
        ["agent_run", "effect_pending", "never"], ["gateway_model_request", "settled", "never"],
        ["gateway_model_request", settled ? "settled" : "effect_pending", "never"],
      ]);
      if (window === "settlement") {
        await sql.begin(async lock => {
          // 上游返回后，结算事务已插入账本，但尚未更新效果；断开连接必须整笔回滚。
          await lock`SELECT id FROM job_attempt_effects WHERE id=${before.effects[2].id} FOR UPDATE`;
          reply(response);
          await waitForBlockedQueries(lock, "UPDATE job_attempt_effects SET");
          await first.crash();
        });
      } else await first.crash();
      if (!settled) assert.ok((await pending) instanceof TypeError, "中断的响应不得完整交付");
      assert.deepEqual(await state(jobId), before);
      assert.deepEqual(await journal(), charged);
      const restarted = await start(ctx, "restart", jobId);
      assert.equal(restarted.claimed, 0);
      assert.deepEqual(restarted.budget, budget);
      assert.equal((await send(restarted.address, requestId)).status, 401);
      assert.equal((await complete(restarted.address)).status, 401);
      const outcome = await checkInterrupted(jobId, before);
      assert.equal(outcome.accepted_completion_receipt_ref, settled ? receipt : undefined);
      assert.equal(outcome.completion_settlement_status, settled ? "unsettled" : undefined);
      assert.deepEqual(await journal(), charged);
      assert.equal(calls, 2);
      ctx.diagnostic(`${window}：上游 ${calls} 次，已结算 ${charged.ledger.length} 条，完成回执 ${charged.receipts.length - 1} 条，完成事件 0 条，预算 2/2`);
    });
  }

  await t.test("执行子进程中断后，只有未开始外部效果的任务可重新领取", async ctx => {
    const projectId = await project();
    const { claimPendingJobs } = await import("./dispatcher.js");
    const { resolveAgentSnapshotForJob } = await import("./core.js");
    const { freezeAgentSnapshotNetworkPolicy } = await import("./domains/role-runtime-snapshot/index.js");
    const { freezeJobRuntimeConfiguration } = await import("./job-runtime-freeze.js");
    async function enqueue() {
      const id = randomUUID(), canvas = randomUUID();
      await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvas},${projectId},'执行器',
        ${sql.json({ network_policy: { allow_egress: false } })})`;
      const resolved = await freezeAgentSnapshotNetworkPolicy(sql, canvas, await resolveAgentSnapshotForJob(sql, projectId, "review"));
      const { snapshotWithKnobs } = await freezeJobRuntimeConfiguration(sql, { projectId, type: "review" }, resolved);
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${id},${projectId},${canvas},'review','pending',${JSON.stringify(snapshotWithKnobs)}::text::jsonb)`;
      return id;
    }
    async function interrupt(run: TestContext, duringRun: boolean) {
      const jobId = await enqueue();
      const before = await sql.begin(async lock => {
        if (duringRun) await lock`LOCK TABLE artifacts IN SHARE MODE`;
        else await lock`LOCK TABLE job_snapshots IN SHARE MODE`;
        const executor = await start(run, "executor", jobId);
        assert.equal(executor.claimed, 1);
        await waitForBlockedQueries(lock, duringRun ? "INSERT INTO artifacts" : "INSERT INTO job_snapshots");
        const running = await state(jobId);
        assert.equal(running.job.status, "running");
        assert.equal(running.job.done, 0);
        assert.equal(running.job.snapshots, 0);
        assert.deepEqual(running.attempts.map(a => [a.status, a.phase]), [["active", "agent.effect_pending"]]);
        assert.deepEqual(running.effects.map(e => [e.effect_kind, e.status, e.replay_policy]),
          [["agent_run", "effect_pending", "never"], ["provision", "settled", "never"]]);
        await executor.crash();
        return running;
      });
      assert.deepEqual(await state(jobId), before);
      const restarted = await start(run, "restart", jobId);
      assert.equal(restarted.claimed, duringRun ? 0 : 1);
      await checkInterrupted(jobId, before);
      const events = await sql`SELECT type FROM events WHERE job_id=${jobId} ORDER BY job_seq`;
      assert.deepEqual(events.map(row => row.type), duringRun ? ["progress"] : ["progress", "fact"]);
    }
    await ctx.test("执行中写入合成记录时终止，未提交的记录不保留", async run => interrupt(run, true));
    const safe = await enqueue();
    assert.equal((await claimPendingJobs()).length, 1);
    const unstarted = await state(safe);
    assert.equal(unstarted.attempts[0].phase, "preparing");
    assert.deepEqual(unstarted.effects, []);
    await ctx.test("完成快照写入时终止，执行记录保留而完成事务回滚", async run => interrupt(run, false));
    const recovered = await state(safe);
    const hubs = await sql`SELECT canvas_id=(SELECT canvas_id FROM jobs WHERE id=${safe}) AS on_safe_canvas, status
      FROM jobs WHERE project_id=${projectId} AND type='hub_reason'`;
    assert.deepEqual([...hubs], [{ on_safe_canvas: true, status: "pending" }], "只有正常完成的画布推进一次");
    assert.deepEqual(recovered.job, { status: "succeeded", lease_expires_at: null, done: 1, snapshots: 1, children: 0 });
    assert.equal(recovered.attempts[0].id, unstarted.attempts[0].id);
    assert.deepEqual(recovered.attempts.map(a => a.status), ["interrupted", "succeeded"]);
    assert.deepEqual(recovered.effects.map(e => [e.attempt_id, e.effect_kind, e.status]), [
      [recovered.attempts[1].id, "agent_run", "settled"], [recovered.attempts[1].id, "provision", "settled"],
    ]);
  });
});

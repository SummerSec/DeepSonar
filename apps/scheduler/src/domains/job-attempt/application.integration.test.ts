import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("Job Attempt integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL 未设置" }, () => {});
} else {
  test("Attempt active 唯一、终态收口和效果未知窗口在同一事务中成立", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const {
      createAttempt,
      beginEffect,
      settleEffect,
      updateAttemptResource,
      settleAttemptTerminal,
      requestAttemptCancel,
      updateAttemptSession,
    } = await import("./application.js");
    const {
      applyRuntimeContextEvent,
      createJobRuntimeContext,
      persistJobRuntimeContext,
    } = await import("../context/index.js");
    const { assertContextResume, contextIdentity, validateContextState } = await import("@deepsonar/runtime-sandbox");
    await migrate();
    const projectId = randomUUID();
    const canvasId = `attempt-${randomUUID()}`;
    const jobId = randomUUID();
    try {
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'Attempt 测试')`;
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'Attempt 测试')`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({ agent_cli: 'claude-code' } as never)})`;
      const first = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, jobId, { agent_cli: "claude-code" }));
      const firstAttemptId = String(first.id);
      const second = await Promise.all([
        sql.begin((tx) => createAttempt(tx as unknown as typeof sql, jobId, { agent_cli: "claude-code" })),
        sql.begin((tx) => createAttempt(tx as unknown as typeof sql, jobId, { agent_cli: "claude-code" })),
      ]);
      const concurrentIds = new Set(second.map((row) => String(row.id)));
      assert.equal(concurrentIds.size, 1);
      assert.equal([...concurrentIds][0], firstAttemptId, "并发 createAttempt 必须复用同一 active Attempt");
      const [activeBeforeContext] = await sql`
        SELECT id, status FROM job_attempts WHERE job_id = ${jobId} AND status = 'active'`;
      assert.equal(String(activeBeforeContext?.id ?? ""), firstAttemptId);
      const initialContext = createJobRuntimeContext({
        attemptId: firstAttemptId,
        adapterId: "pi",
        adapterVersion: "1.0.0",
        runtimeIdentity: `sha256:${"c".repeat(64)}`,
        compactionPolicy: "automatic",
        initialInput: "集成测试上下文",
      });
      const compactedContext = applyRuntimeContextEvent(initialContext, {
        type: "context.compacted",
        event_id: "integration-compaction-1",
        context_id: initialContext.context_id,
        context_revision: 1,
        adapter_id: initialContext.adapter_id,
        adapter_version: initialContext.adapter_version,
        runtime_identity: initialContext.runtime_identity,
        transform_chain_digest: initialContext.transform_chain_digest,
        policy: initialContext.policy,
        boundary: {
          kind: "tail",
          retained_tail_count: 8,
          retained_tail_digest: `sha256:${"d".repeat(64)}`,
        },
        input_digest: initialContext.transforms.at(-1)!.output_digest,
        output_digest: `sha256:${"e".repeat(64)}`,
        budget: { unit: "tokens", limit: 4096, observed: 3900 },
        omission: { kind: "history", count: 12, reason: "自动压缩", truncated: true },
        source: "adapter",
      });
      await persistJobRuntimeContext(sql as unknown as Parameters<typeof persistJobRuntimeContext>[0], jobId, compactedContext);
      const [persistedCompaction] = await sql`SELECT state_json FROM job_attempts WHERE id = ${firstAttemptId}`;
      const restoredCompaction = persistedCompaction.state_json.runtime_context;
      validateContextState(restoredCompaction);
      assertContextResume(contextIdentity(compactedContext), contextIdentity(restoredCompaction));
      assert.equal(restoredCompaction.compactions.at(-1).boundary.retained_tail_count, 8);
      assert.equal(restoredCompaction.compactions.at(-1).boundary.retained_tail_digest, `sha256:${"d".repeat(64)}`);
      assert.equal(restoredCompaction.compactions.at(-1).omission.count, 12);

      const overflowContext = applyRuntimeContextEvent(compactedContext, {
        type: "context.compaction_unknown",
        source: "provider",
        reason: "provider overflow 未暴露压缩边界",
      });
      await persistJobRuntimeContext(sql as unknown as Parameters<typeof persistJobRuntimeContext>[0], jobId, overflowContext);
      const [persistedBeforeRestart] = await sql`SELECT state_json FROM job_attempts WHERE id = ${firstAttemptId}`;
      const restoredContext = persistedBeforeRestart.state_json.runtime_context;
      validateContextState(restoredContext);
      assertContextResume(contextIdentity(overflowContext), contextIdentity(restoredContext));
      assert.equal(restoredContext.compaction.observation, "unknown");
      assert.equal(restoredContext.context_revision, 1);
      assert.equal(restoredContext.compactions.at(-1).boundary.retained_tail_count, 8);
      assert.throws(
        () => assertContextResume(contextIdentity(overflowContext), {
          ...contextIdentity(restoredContext),
          context_revision: 2,
        }),
        /CONTEXT_RESUME_IDENTITY_MISMATCH:context_revision/,
      );
      await sql.begin(async (tx) => {
        await updateAttemptSession(tx as unknown as typeof sql, firstAttemptId, {
          sessionId: "integration-session-1",
          sessionFile: "/workspace/.deepsonar-home/.pi/agent/integration-session-1.jsonl",
        });
        await beginEffect(tx as unknown as typeof sql, firstAttemptId, {
          effectId: "provision:1",
          kind: "provision",
          inputDigest: "a".repeat(64),
          resourceIdentity: { job_id: jobId },
          intent: { image: "test" },
        });
        await requestAttemptCancel(tx as unknown as typeof sql, jobId, "测试取消");
        await settleAttemptTerminal(tx as unknown as typeof sql, jobId, "cancelled", { reason: "测试取消" }, "测试取消");
      });
      const [attempt] = await sql`SELECT status, cancel_requested, phase, state_json FROM job_attempts WHERE id = ${firstAttemptId}`;
      const [effect] = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id = ${firstAttemptId} AND effect_id = 'provision:1'`;
      assert.deepEqual({ status: attempt.status, cancel_requested: attempt.cancel_requested, phase: attempt.phase, effect: effect.status }, { status: "cancelled", cancel_requested: true, phase: "terminal", effect: "unknown" });
      assert.equal(attempt.state_json.session_id, "integration-session-1");
      assert.equal(attempt.state_json.session_file, "/workspace/.deepsonar-home/.pi/agent/integration-session-1.jsonl");

      const failedJobId = randomUUID();
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES (${failedJobId}, ${projectId}, ${canvasId}, 'audit', 'provisioning', ${sql.json({ agent_cli: 'claude-code' } as never)})`;
      const failedAttempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, failedJobId, { agent_cli: "claude-code" }));
      await sql.begin(async (tx) => {
        await beginEffect(tx as unknown as typeof sql, String(failedAttempt.id), {
          effectId: "provision:sandbox-start",
          kind: "provision",
          inputDigest: "b".repeat(64),
          resourceIdentity: { job_id: failedJobId },
          intent: { image: "test" },
        });
        await settleAttemptTerminal(
          tx as unknown as typeof sql,
          failedJobId,
          "failed",
          { reason: "sandbox_start_failed" },
          "DOCKER::SANDBOX_START_FAILED",
        );
      });
      const [failedAttemptRow] = await sql`SELECT status, sandbox_id FROM job_attempts WHERE id = ${String(failedAttempt.id)}`;
      const [failedEffect] = await sql`SELECT status, settlement_json FROM job_attempt_effects WHERE attempt_id = ${String(failedAttempt.id)} AND effect_id = 'provision:sandbox-start'`;
      assert.equal(failedAttemptRow.status, "failed");
      assert.equal(failedAttemptRow.sandbox_id, null);
      assert.equal(failedEffect.status, "unknown", "absent sandbox identity is not never-started evidence");
      assert.equal(failedEffect.settlement_json.result, undefined);
      assert.equal(failedEffect.settlement_json.external_effect, undefined);
      await sql`DELETE FROM jobs WHERE id = ${failedJobId}`;
      for (const explicitSettlement of [false, true]) {
        const id = randomUUID();
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
          VALUES(${id},${projectId},${canvasId},'audit','provisioning',${sql.json({ agent_cli: 'claude-code' } as never)})`;
        const row = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, id, { agent_cli: "claude-code" }));
        await sql.begin(async tx => {
          const db = tx as unknown as typeof sql;
          await beginEffect(db, String(row.id), { effectId: "provision:explicit-evidence", kind: "provision", inputDigest: "b".repeat(64) });
          if (explicitSettlement) await settleEffect(db, String(row.id), "provision:explicit-evidence", {
            status: "settled", outcome: { result: "never_started", external_effect: false, evidence: "host_observed_no_creation" },
          });
          else await updateAttemptResource(db, String(row.id), { sandboxId: "test-observed-resource" });
          await settleAttemptTerminal(db, id, "failed", { reason: "recovery_stop" });
        });
        const [observed] = await sql`SELECT status,settlement_json FROM job_attempt_effects WHERE attempt_id=${String(row.id)} AND effect_id='provision:explicit-evidence'`;
        assert.equal(observed.status, explicitSettlement ? "settled" : "unknown");
        if (explicitSettlement) assert.deepEqual(observed.settlement_json, { result: "never_started", external_effect: false, evidence: "host_observed_no_creation" });
        else assert.equal(observed.settlement_json.result, undefined, "a bound resource is not exit evidence either");
        await sql`DELETE FROM jobs WHERE id=${id}`;
      }
      // #1339：PTY 传输失败收口时补一次宿主归属；非 PTY 失败不写。
      // 与主用例同一个连接与库：另一个 test 收尾会 sql.end()，分成两个用例会撞 CONNECTION_ENDED。
      const ptyWorkerId = `w${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      await sql`INSERT INTO worker_nodes (id, endpoint, api_key_fingerprint, node_token_hash, node_token_prefix)
        VALUES (${ptyWorkerId}, 'worker-pty-attribution.example', 'fp', 'hash', 'prefix')`;
      const ptyJob = async (sandboxId: string) => {
        const ptyJobId = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${ptyJobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({ agent_cli: "claude-code" } as never)})`;
        const ptyAttempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, ptyJobId, { agent_cli: "claude-code" }));
        await sql.begin((tx) => updateAttemptResource(tx as unknown as typeof sql, String(ptyAttempt.id), { sandboxId }));
        return { jobId: ptyJobId, attemptId: String(ptyAttempt.id) };
      };
      const linked = await ptyJob(`sbx-${randomUUID()}`);
      const [linkedRow] = await sql`SELECT sandbox_id FROM job_attempts WHERE id = ${linked.attemptId}`;
      await sql`INSERT INTO worker_sandbox_leases (sandbox_id, worker_id, job_id, attempt_id)
        VALUES (${String(linkedRow.sandbox_id)}, ${ptyWorkerId}, ${linked.jobId}, ${linked.attemptId})`;
      await sql.begin((tx) => settleAttemptTerminal(tx as unknown as typeof sql, linked.jobId, "failed",
        { reason: "OPENSANDBOX_PTY_TRANSPORT_ERROR" }, "OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset"));
      const [attributed] = await sql`SELECT outcome_json FROM job_attempts WHERE id = ${linked.attemptId}`;
      assert.equal(attributed.outcome_json.worker_id, ptyWorkerId, "失败当时有租约就必须留下宿主归属");

      const unlinked = await ptyJob(`sbx-${randomUUID()}`);
      await sql.begin((tx) => settleAttemptTerminal(tx as unknown as typeof sql, unlinked.jobId, "failed",
        { reason: "OPENSANDBOX_PTY_TRANSPORT_ERROR" }, "OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset"));
      const [unknownWorker] = await sql`SELECT outcome_json FROM job_attempts WHERE id = ${unlinked.attemptId}`;
      assert.equal(unknownWorker.outcome_json.worker_id, null, "没有租约就记 null，不从地址或文本反推");

      // 错绑反例：同 sandbox 的租约指向另一轮 Attempt 时不得归到那台宿主。
      const misbound = await ptyJob(`sbx-${randomUUID()}`);
      const [misboundRow] = await sql`SELECT sandbox_id FROM job_attempts WHERE id = ${misbound.attemptId}`;
      await sql`INSERT INTO worker_sandbox_leases (sandbox_id, worker_id, job_id, attempt_id)
        VALUES (${String(misboundRow.sandbox_id)}, ${ptyWorkerId}, ${misbound.jobId}, ${randomUUID()})`;
      await sql.begin((tx) => settleAttemptTerminal(tx as unknown as typeof sql, misbound.jobId, "failed",
        { reason: "OPENSANDBOX_PTY_TRANSPORT_ERROR" }, "OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset"));
      const [misboundOutcome] = await sql`SELECT outcome_json FROM job_attempts WHERE id = ${misbound.attemptId}`;
      assert.equal(misboundOutcome.outcome_json.worker_id, null, "租约属于另一轮 Attempt 时不得写宿主归属");

      const otherFailure = await ptyJob(`sbx-${randomUUID()}`);
      await sql.begin((tx) => settleAttemptTerminal(tx as unknown as typeof sql, otherFailure.jobId, "failed",
        { reason: "sandbox_start_failed" }, "DOCKER::SANDBOX_START_FAILED"));
      const [other] = await sql`SELECT outcome_json FROM job_attempts WHERE id = ${otherFailure.attemptId}`;
      assert.equal("worker_id" in (other.outcome_json as Record<string, unknown>), false, "非 PTY 传输失败不写宿主归属");
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id = ${ptyWorkerId}`;
      await sql`DELETE FROM worker_nodes WHERE id = ${ptyWorkerId}`;
    } finally {
      await sql`DELETE FROM jobs WHERE project_id=${projectId} AND canvas_id=${canvasId}`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  });
}

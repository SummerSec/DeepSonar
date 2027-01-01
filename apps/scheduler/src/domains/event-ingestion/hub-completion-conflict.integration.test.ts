import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("hub completion conflict integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("#1498 与完成协议冲突的 Worker 提示词在派发前被拒绝，正常句照常创建 Worker", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);

    const { migrate, sql } = await import("../../db.js");
    const { ingestEvent, preflightDeferredSemanticEvent } = await import("../../core.js");
    const { ControlInputError } = await import("../../control-input.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `hub-completion-conflict-${randomUUID()}`;
    try {
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'hub-completion-conflict', ${sql.json({ rules: { hubEnabled: false } })})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'hub-completion-conflict', ${sql.json({ network_policy: { allow_egress: false } })})`;
      const [root] = await sql<{ id: string }[]>`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({})})
        RETURNING id`;

      const hubSnapshot = {
        name: "hub_reason",
        role_kind: "hub",
        platform_tools: ["list_available_roles", "list_available_runtime_images", "emit_progress", "submit_hub_decision", "mark_job_done"],
      };
      const makeHubJob = async () => {
        const id = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          VALUES (${id}, ${projectId}, ${canvasId}, 'hub_reason', 'running', ${sql.json(hubSnapshot)}, ${sql.json({})})`;
        return id;
      };
      const intent = (prompt: string, extra: Record<string, unknown> = {}) => ({
        from: [root.id],
        role: "review",
        description: "Review the referenced root goal and report durable evidence for this fixture.",
        prompt,
        ...extra,
      });
      const workerCount = async (hubJobId: string) => {
        const [row] = await sql<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM jobs
          WHERE canvas_id = ${canvasId} AND parent_job_id = ${hubJobId}`;
        return row?.count ?? 0;
      };

      // 1) 业务指令要求「不要提交完成信号」：preflight 与 apply 都必须拒绝，且不创建 Worker。
      const conflicted = await makeHubJob();
      const conflictedPayload = {
        intents: [intent("只做只读核对，逐条记录证据位置与版本；不要提交 Hub 决策或完成信号，由 Hub 收敛本轮判断。")],
      };
      await assert.rejects(
        preflightDeferredSemanticEvent(conflicted, "hub_decision", conflictedPayload),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "invalid_payload"
          && error.path === "intents.0.prompt"
          && /完成信号/u.test(error.message),
      );
      await assert.rejects(
        ingestEvent(conflicted, {
          v: 1, event_id: randomUUID(), type: "hub_decision", payload: conflictedPayload,
        }),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "invalid_payload"
          // apply 阶段和其他 intent 校验一致，用 intents.<field>（preflight 才带下标）。
          && error.path === "intents.prompt"
          && /完成信号/u.test(error.message),
      );
      assert.equal(await workerCount(conflicted), 0, "拒绝冲突指令后不得创建 Worker");

      // 2) role_prompt 命中时，反馈要指向 role_prompt 而不是 prompt。
      const roleConflicted = await makeHubJob();
      await assert.rejects(
        preflightDeferredSemanticEvent(roleConflicted, "hub_decision", {
          intents: [intent("按业务要求执行本轮复核：读取目标材料、记录证据位置，并在完成后按平台协议收尾。", { role_prompt: "执行结束后不要调用 mark_job_done，由平台统一收敛。" })],
        }),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "invalid_payload"
          && error.path === "intents.0.role_prompt",
      );
      assert.equal(await workerCount(roleConflicted), 0, "role_prompt 冲突同样不得创建 Worker");

      // 2b) Hub 合成的角色定义指令命中时，反馈指向 role_definition.instructions_markdown。
      const roleDefConflicted = await makeHubJob();
      await assert.rejects(
        preflightDeferredSemanticEvent(roleDefConflicted, "hub_decision", {
          intents: [intent("按业务要求执行本轮复核：读取目标材料、记录证据位置，并在完成后按平台协议收尾。", {
            role_definition: {
              scope: "job",
              name: "reviewer_fixture",
              title: "复核",
              description: "合成角色，用于验证角色定义指令也纳入冲突校验。",
              instructions_markdown: "完成核对后不要提交完成信号，由 Hub 统一收敛。",
            },
          })],
        }),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "invalid_payload"
          && error.path === "intents.0.role_definition.instructions_markdown",
      );
      assert.equal(await workerCount(roleDefConflicted), 0, "角色定义指令冲突同样不得创建 Worker");

      // 3) 正常指令（包括「禁止跳过完成信号」这类要求正常完成的句子）照常创建 Worker。
      const normal = await makeHubJob();
      await ingestEvent(normal, {
        v: 1,
        event_id: randomUUID(),
        type: "hub_decision",
        payload: {
          intents: [intent("禁止跳过完成信号；逐条记录证据后，执行结束后提交 mark_job_done 作为本轮摘要。")],
        },
      });
      assert.equal(await workerCount(normal), 1, "正常指令必须创建 Worker");

      // 4) 普通预检失败仍走原分类，不能被当成指令冲突。
      const invalidRole = await makeHubJob();
      await assert.rejects(
        preflightDeferredSemanticEvent(invalidRole, "hub_decision", {
          intents: [{
            from: [root.id],
            role: "no-such-role",
            // description ≥8、prompt ≥32：先过 shape 校验，才轮到角色校验。
            description: "验证未知角色仍走原有分类，而不是被当成指令冲突。",
            prompt: "按业务要求执行本轮复核：读取目标材料、记录证据位置，并在完成后按平台协议收尾。",
          }],
        }),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "invalid_role"
          && error.path === "intents.0.role"
          && !/完成信号|完成协议/u.test(error.message),
      );
      // 5) #1498：同 Attempt 合成回执在真实 PostgreSQL 中验证用户可见诊断能区分
      //    「未观察到持久回执」「提交被拒绝」「已接受但未结算」以及「不可信回执未知兜底」，且只读不改主状态。
      const { createCompletionFailureDiagnostics } = await import("../../completion-failure-diagnostic.js");
      const { completionInputDigest, completionReceiptId } = await import("./completion-receipt.js");
      const { createAttempt } = await import("../job-attempt/index.js");
      const diagSnapshot = { agent_cli: "pi", name: "review", role_kind: "worker" };
      const diagJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${diagJobId}, ${projectId}, ${canvasId}, 'review', 'running', ${sql.json(diagSnapshot)}, ${sql.json({})})`;
      const diagAttempt = await createAttempt(sql, diagJobId, {
        agent_cli: "pi",
        runtime_image_ref: "ghcr.io/example/agent@sha256:0000000000000000000000000000000000000000000000000000000000000000",
        snapshot_sha256: completionInputDigest(diagSnapshot),
      });
      const diagAttemptId = String(diagAttempt.id);
      const beforeDiagJob = [...await sql`SELECT * FROM jobs WHERE id = ${diagJobId}`];
      const beforeDiagAttempts = [...await sql`SELECT * FROM job_attempts WHERE job_id = ${diagJobId}`];
      const captureUserMessage = async () => {
        const evidenceRows: Record<string, unknown>[] = [];
        const recorder = createCompletionFailureDiagnostics({
          jobId: diagJobId,
          attemptId: diagAttemptId,
          snapshot: diagSnapshot,
          database: sql,
          writer: { async appendNormalized(row) { evidenceRows.push(row); return evidenceRows.length; } },
        });
        await recorder.capture({ phase: "completion_missing", host_done_observed: false });
        return { evidence: evidenceRows[0], message: recorder.missingCompletionError().message };
      };
      const appendReceipt = async (key: string, payload: Record<string, unknown>) => {
        const [{ seq }] = await sql<{ seq: number }[]>`SELECT COALESCE(MAX(job_seq), 0)::int + 1 AS seq FROM events WHERE job_id = ${diagJobId}`;
        await sql`
          INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
          VALUES (${diagJobId}, ${diagAttemptId}, ${completionReceiptId(diagJobId, key)}, ${seq}, 'control_receipt', ${sql.json(payload as never)})`;
      };

      const noReceipt = await captureUserMessage();
      assert.equal(noReceipt.evidence.completion_state, "no_durable_receipt_observed");
      assert.match(noReceipt.message, /Scheduler 未观察到已接受的完成提交/);
      assert.match(noReceipt.message, /completion_state=no_durable_receipt_observed/);
      assert.doesNotMatch(noReceipt.message, /receipt_event=|已收到完成提交但已拒绝|已接受完成回执/);

      const rejectedKey = randomUUID();
      await appendReceipt(rejectedKey, {
        v: 1, operation: "mark_job_done", idempotency_key: rejectedKey, proposal_revision: 0,
        attempt_id: diagAttemptId, snapshot_digest: completionInputDigest(diagSnapshot), status: "rejected",
        result: { statusCode: 409, body: { accepted: false, error_code: "invalid_done", summary: "private-summary-must-not-leak" } },
      });
      const rejectedDiag = await captureUserMessage();
      assert.equal(rejectedDiag.evidence.completion_state, "rejected");
      assert.match(rejectedDiag.message, /Scheduler 已收到完成提交但已拒绝/);
      assert.match(rejectedDiag.message, /completion_state=rejected/);
      assert.match(rejectedDiag.message, new RegExp(`receipt_event=${completionReceiptId(diagJobId, rejectedKey)}`));
      assert.match(rejectedDiag.message, /rejection_code=invalid_done/);
      assert.doesNotMatch(rejectedDiag.message, /private-summary-must-not-leak|已接受完成回执|未观察到已接受的完成提交/);

      const acceptedKey = randomUUID();
      await appendReceipt(acceptedKey, {
        v: 1, operation: "mark_job_done", idempotency_key: acceptedKey, proposal_revision: 1,
        attempt_id: diagAttemptId, snapshot_digest: completionInputDigest(diagSnapshot), status: "persisted_deferred",
        result: { statusCode: 200, body: { accepted: true, summary: "private-summary-must-not-leak" } },
      });
      const awaitingDiag = await captureUserMessage();
      assert.equal(awaitingDiag.evidence.completion_state, "accepted_awaiting_settlement");
      assert.match(awaitingDiag.message, /Scheduler 已接受完成回执，但未观察到 done 事件落地/);
      assert.match(awaitingDiag.message, /completion_state=accepted_awaiting_settlement/);
      assert.match(awaitingDiag.message, new RegExp(`receipt_event=${completionReceiptId(diagJobId, acceptedKey)}`));
      assert.doesNotMatch(awaitingDiag.message, /private-summary-must-not-leak|已收到完成提交但已拒绝|未观察到已接受的完成提交/);

      const forgedKey = randomUUID();
      await appendReceipt(forgedKey, {
        v: 1, operation: "mark_job_done", idempotency_key: forgedKey, proposal_revision: 2,
        attempt_id: diagAttemptId, snapshot_digest: "forged-digest", status: "persisted_deferred",
        result: { statusCode: 200, body: { accepted: true } },
      });
      const unknownDiag = await captureUserMessage();
      assert.equal(unknownDiag.evidence.completion_state, "unknown");
      assert.match(unknownDiag.message, /Scheduler 未能核验完成回执状态/);
      assert.match(unknownDiag.message, /completion_state=unknown/);
      assert.doesNotMatch(unknownDiag.message, /receipt_event=|已接受完成回执|已收到完成提交但已拒绝/);

      assert.deepEqual([...await sql`SELECT * FROM jobs WHERE id = ${diagJobId}`], beforeDiagJob, "诊断读取不得改写 jobs");
      assert.deepEqual([...await sql`SELECT * FROM job_attempts WHERE job_id = ${diagJobId}`], beforeDiagAttempts, "诊断读取不得改写 job_attempts");
    } finally {
      // canvas_nodes 与 events 都用外键引用 jobs，必须先清；attempts/effects 随 jobs 级联。
      // canvas_edges 与 canvas_nodes、events 之间都有引用：edges 必须最先清。
      await sql`DELETE FROM canvas_edges WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
      await sql`DELETE FROM jobs WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      // 集成测试不得硬删项目：audit_logs 可能仍引用它（#1211 的守卫用例）。
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
    }
  });

  after(async () => {
    const { sql } = await import("../../db.js");
    await sql.end({ timeout: 5 });
  });
}

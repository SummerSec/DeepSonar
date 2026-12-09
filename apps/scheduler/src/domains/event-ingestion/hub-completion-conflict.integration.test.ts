import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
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
}

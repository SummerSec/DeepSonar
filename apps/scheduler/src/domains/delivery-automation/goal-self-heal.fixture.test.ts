import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { sql as SchedulerSql } from "../../db.js";
import type * as JobAttemptsModule from "../job-attempt/index.js";
import type * as GoalAutopilotModule from "../project-goal-autopilot/index.js";

export async function runGoalSelfHealIntegrationScenarios(deps: {
  sql: typeof SchedulerSql;
  goalAutopilot: typeof GoalAutopilotModule;
  jobAttempts: typeof JobAttemptsModule;
}): Promise<void> {
  const { sql, goalAutopilot, jobAttempts } = deps;

  // #1972: 开放配置披露与授权内自愈替换 supersede_blocked_task（PG 触发器自动关闭 human_requests + 单血缘熔断 + 禁越权扩网）
  const projectSelfHeal = randomUUID();
  const projectNoEgress = randomUUID();
  try {
    await sql`
      INSERT INTO projects (id, name, config_json)
      VALUES
        (${projectSelfHeal}::uuid, 'Project SelfHeal Egress Allowed', ${sql.json({ rules: { maxConcurrentJobs: 2, allowEgress: true } } as never)}),
        (${projectNoEgress}::uuid, 'Project SelfHeal Egress Forbidden', ${sql.json({ rules: { maxConcurrentJobs: 2, allowEgress: false } } as never)})`;

    const insertOpenHumanRequest = async (opts: {
      projectId: string;
      canvasId: string;
      jobId: string;
      reason: string;
      subject: string;
    }): Promise<{ id: string }> => {
      const reqId = randomUUID();
      const reqEventId = `evt-${randomUUID()}`;
      const payload = { reason: opts.reason, subject: opts.subject };
      const attempt = await jobAttempts.createAttempt(sql, opts.jobId);
      const attemptId = String(attempt.id);
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, attempt_id, type, payload_json)
        VALUES (
          ${opts.jobId}::uuid, ${reqEventId}, 1, ${attemptId}::uuid,
          'human_request', ${sql.json(payload as never)}
        )`;
      const [row] = await sql<{ id: string }[]>`
        INSERT INTO human_requests (
          id, source_event_id, project_id, canvas_id, job_id, attempt_id, payload_json, status
        ) VALUES (
          ${reqId}::uuid, ${reqEventId}, ${opts.projectId}::uuid, ${opts.canvasId}, ${opts.jobId}::uuid,
          ${attemptId}::uuid, ${sql.json(payload as never)}, 'open'
        )
        RETURNING id::text AS id`;
      return row;
    };

    await goalAutopilot.upsertProjectGoal(sql, projectSelfHeal, {
      goal_text: "验证 #1972 误配 allow_egress=false 阻塞后的授权内自愈替换",
      max_concurrent_tasks: 2,
    }, "operator");

    // 1. 首次唤醒 goal_dispatcher，模拟误配 allow_egress=false 创建画布 A
    const shEval1 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectSelfHeal, "goal_round_started", null);
    assert.equal(shEval1.action, "spawned");
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${shEval1.jobId!}::uuid`;

    const shDispatchA = await goalAutopilot.executeAgentProposeNextTasks({
      jobId: shEval1.jobId!,
      projectId: projectSelfHeal,
      rawPayload: {
        tasks: [{
          title: "审计目标仓库登录链路（误配不出网）",
          content: "审计目标仓库登录链路。",
          dedupe_rationale: "首次覆盖登录链路",
          allow_egress: false,
        }],
        summary: "首次派发（模拟误配 allow_egress=false）",
      },
    });
    const canvasA = (shDispatchA.dispatched_canvas_ids as string[])[0]!;
    const jobA = (shDispatchA.dispatched_job_ids as string[])[0]!;
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${shEval1.jobId!}::uuid`;

    // 将画布 A 入口 Job 置为 waiting_human 并插入 open human_requests
    await sql`UPDATE jobs SET status = 'waiting_human' WHERE id = ${jobA}::uuid`;
    const hrA = await insertOpenHumanRequest({
      projectId: projectSelfHeal,
      canvasId: canvasA,
      jobId: jobA,
      reason: "镜像无本地源码且禁用出网，无法拉取仓库",
      subject: "缺少源码或出网",
    });

    // 2. task_blocked 立即绕过冷却唤醒新 goal_dispatcher，校验 project_runtime_policy 与 self_heal_eligible
    const shEval2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectSelfHeal, "task_blocked", canvasA);
    assert.equal(shEval2.action, "spawned", "存在自愈候选时 task_blocked 必须绕过冷却立即唤醒");
    const [shDispatcher2] = await sql<{
      payload_json: {
        project_summary?: {
          project_runtime_policy?: { allow_egress?: boolean; default_runtime_image_key?: string };
          waiting_human_tasks?: Array<{ canvas_id?: string; self_heal_eligible?: boolean; can_self_heal_egress_conflict?: boolean }>;
        };
      };
    }[]>`SELECT payload_json FROM jobs WHERE id = ${shEval2.jobId!}::uuid`;
    assert.equal(shDispatcher2?.payload_json?.project_summary?.project_runtime_policy?.allow_egress, true);
    assert.equal(shDispatcher2?.payload_json?.project_summary?.project_runtime_policy?.default_runtime_image_key, "deepsonar-base");
    const waitingA = shDispatcher2?.payload_json?.project_summary?.waiting_human_tasks?.find((item) => item.canvas_id === canvasA);
    assert.equal(waitingA?.self_heal_eligible, true);
    assert.equal(waitingA?.can_self_heal_egress_conflict, true);

    // 3. 调用 supersede_blocked_task：画布 A 归档、Job A 取消、PG 触发器自动关闭 hrA、重建画布 B 冻结 allow_egress=true
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${shEval2.jobId!}::uuid`;
    const superseded = await goalAutopilot.executeAgentSupersedeBlockedTask({
      jobId: shEval2.jobId!,
      projectId: projectSelfHeal,
      rawPayload: {
        blocked_canvas_id: canvasA,
        conflict_kind: "egress_disabled_conflict",
        reason: "画布 A 创建时误冻结 allow_egress=false，项目允许出网，省略该字段重建以继承项目规则。",
        replacement_task: {
          title: "审计目标仓库登录链路（继承项目出网）",
          content: "继承项目出网规则后完成目标仓库登录链路安全审计。",
          dedupe_rationale: "替换因误冻结不出网阻塞的自身派发画布 A",
        },
      },
    });
    assert.equal(superseded.superseded_canvas_id, canvasA);
    assert.equal(superseded.supersede_count, 1);
    const canvasB = (superseded.dispatched_canvas_ids as string[])[0]!;
    const jobB = (superseded.dispatched_job_ids as string[])[0]!;
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${shEval2.jobId!}::uuid`;

    const [canvasARow] = await sql<{ status: string; target_json: Record<string, unknown> }[]>`
      SELECT status, target_json FROM canvases WHERE id = ${canvasA}`;
    assert.equal(canvasARow?.status, "archived");
    assert.equal(
      (canvasARow?.target_json?.goal_autopilot_superseded as { superseded_by_canvas_id?: string } | undefined)?.superseded_by_canvas_id,
      canvasB,
    );
    const [jobARow] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${jobA}::uuid`;
    assert.equal(jobARow?.status, "cancelled");
    const [hrARow] = await sql<{ status: string }[]>`SELECT status FROM human_requests WHERE id = ${hrA.id}::uuid`;
    assert.equal(hrARow?.status, "closed", "PG 触发器 jobs_close_human_requests 必须自动关闭原人工请求");

    const [canvasBRow] = await sql<{ target_json: { network_policy?: { allow_egress?: boolean }; goal_autopilot_origin?: { supersede_count?: number } } }[]>`
      SELECT target_json FROM canvases WHERE id = ${canvasB}`;
    assert.equal(canvasBRow?.target_json?.network_policy?.allow_egress, true);
    assert.equal(canvasBRow?.target_json?.goal_autopilot_origin?.supersede_count, 1);

    const [supersedeDecision] = await sql<{ reason_code: string; outcome: string }[]>`
      SELECT reason_code, outcome FROM project_autodispatch_decisions WHERE decision_job_id = ${shEval2.jobId!}::uuid`;
    assert.equal(supersedeDecision?.outcome, "dispatched");
    assert.equal(supersedeDecision?.reason_code, "superseded_blocked_task");

    // 4. 画布 B 再次进入 waiting_human 时，二次自愈替换被硬熔断上限拒绝，human_requests 保持 open
    await sql`UPDATE jobs SET status = 'waiting_human' WHERE id = ${jobB}::uuid`;
    const hrB = await insertOpenHumanRequest({
      projectId: projectSelfHeal,
      canvasId: canvasB,
      jobId: jobB,
      reason: "第二次仍等待人工输入",
      subject: "需人工介入",
    });

    const shEval3 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectSelfHeal, "manual_recheck", canvasB);
    assert.equal(shEval3.action, "spawned");
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${shEval3.jobId!}::uuid`;
    await assert.rejects(
      () => goalAutopilot.executeAgentSupersedeBlockedTask({
        jobId: shEval3.jobId!,
        projectId: projectSelfHeal,
        rawPayload: {
          blocked_canvas_id: canvasB,
          conflict_kind: "immutable_task_contract_or_env_conflict",
          reason: "尝试二次替换触发熔断",
          replacement_task: {
            title: "审计目标仓库登录链路（第三次尝试）",
            content: "尝试再次重建。",
            dedupe_rationale: "测试熔断上限",
            environment: { software: "demo", version: "2.0" },
          },
        },
      }),
      (err: unknown) => Boolean((err as { retryable?: boolean })?.retryable === true),
    );
    const [hrBRow] = await sql<{ status: string }[]>`SELECT status FROM human_requests WHERE id = ${hrB.id}::uuid`;
    assert.equal(hrBRow?.status, "open", "触发熔断拒绝后原 human_requests 必须保持 open");
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${shEval3.jobId!}::uuid`;

    // 5. 项目 allowEgress=false 时，propose_next_tasks 与 supersede_blocked_task 均拒绝越权扩网
    await goalAutopilot.upsertProjectGoal(sql, projectNoEgress, {
      goal_text: "验证项目禁出网时拒绝越权扩网",
      max_concurrent_tasks: 1,
    }, "operator");
    const neEval = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectNoEgress, "goal_round_started", null);
    assert.equal(neEval.action, "spawned");
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${neEval.jobId!}::uuid`;

    await assert.rejects(
      () => goalAutopilot.executeAgentProposeNextTasks({
        jobId: neEval.jobId!,
        projectId: projectNoEgress,
        rawPayload: {
          tasks: [{
            title: "越权出网测试",
            content: "不应被接纳。",
            dedupe_rationale: "越权测试",
            allow_egress: true,
          }],
          summary: "越权出网提案",
        },
      }),
      (err: unknown) => Boolean((err as { retryable?: boolean })?.retryable === true),
    );

    const neValidDispatch = await goalAutopilot.executeAgentProposeNextTasks({
      jobId: neEval.jobId!,
      projectId: projectNoEgress,
      rawPayload: {
        tasks: [{
          title: "离线基线核查",
          content: "遵守项目禁出网规则。",
          dedupe_rationale: "合规基线任务",
        }],
        summary: "合规离线派发",
      },
    });
    const neCanvas = (neValidDispatch.dispatched_canvas_ids as string[])[0]!;
    const neJob = (neValidDispatch.dispatched_job_ids as string[])[0]!;
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${neEval.jobId!}::uuid`;

    await sql`UPDATE jobs SET status = 'waiting_human' WHERE id = ${neJob}::uuid`;
    await insertOpenHumanRequest({
      projectId: projectNoEgress,
      canvasId: neCanvas,
      jobId: neJob,
      reason: "项目禁出网需要人工提供离线源码",
      subject: "缺少离线源码",
    });

    const neEval2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectNoEgress, "manual_recheck", neCanvas);
    assert.equal(neEval2.action, "spawned");
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${neEval2.jobId!}::uuid`;
    await assert.rejects(
      () => goalAutopilot.executeAgentSupersedeBlockedTask({
        jobId: neEval2.jobId!,
        projectId: projectNoEgress,
        rawPayload: {
          blocked_canvas_id: neCanvas,
          conflict_kind: "egress_disabled_conflict",
          reason: "尝试越权开启出网",
          replacement_task: {
            title: "越权重建任务",
            content: "不应通过。",
            dedupe_rationale: "越权测试",
            allow_egress: true,
          },
        },
      }),
      (err: unknown) => Boolean((err as { retryable?: boolean })?.retryable === true),
    );
    const [neCanvasCount] = await sql<{ cnt: number }[]>`
      SELECT COUNT(*)::int AS cnt FROM canvases WHERE project_id = ${projectNoEgress}::uuid`;
    assert.equal(neCanvasCount.cnt, 1, "项目禁出网时拒绝越权扩网不得创建任何新画布");
  } finally {
    await sql`DELETE FROM human_requests WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[])`;
    await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[]))`;
    await sql`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[]))`;
    await sql`DELETE FROM canvas_nodes WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[]))`;
    await sql`DELETE FROM project_autodispatch_decisions WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[])`;
    await sql`DELETE FROM jobs WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[])`;
    await sql`DELETE FROM canvases WHERE project_id = ANY(${[projectSelfHeal, projectNoEgress]}::uuid[])`;
    const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
    await deleteProjectsLeavingAuditShells(sql, [projectSelfHeal, projectNoEgress]);
  }
}

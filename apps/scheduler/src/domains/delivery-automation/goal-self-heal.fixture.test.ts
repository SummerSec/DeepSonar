import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { HumanPayload } from "@deepsonar/shared-types";
import type { sql as SchedulerSql } from "../../db.js";
import type * as JobAttemptsModule from "../job-attempt/index.js";
import type * as GoalAutopilotModule from "../project-goal-autopilot/index.js";

export async function runGoalSelfHealIntegrationScenarios(deps: {
  sql: typeof SchedulerSql;
  goalAutopilot: typeof GoalAutopilotModule;
  jobAttempts: typeof JobAttemptsModule;
}): Promise<void> {
  const { sql, goalAutopilot, jobAttempts } = deps;
  const { ControlInputError, controlInputRejectionFields } = await import("../../control-input.js");
  const { controlRuntimeRejection } = await import("../platform-api/repair.js");
  const authorization = { type: "platform_blocker", kind: "authorization" } as const;
  const auditAction = "goal_autopilot.supersede_blocked_task";

  const expectRepair = async (propose: () => Promise<unknown>, code: string) => {
    await assert.rejects(propose, (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      const fields = controlInputRejectionFields(error);
      const feedback = controlRuntimeRejection({
        operation: "supersede_blocked_task", code: fields.errorCode, message: error.message, ...fields,
      });
      assert.equal(feedback.accepted, false);
      assert.equal(feedback.retryable, true);
      assert.equal(feedback.repair.category, "model_correctable");
      assert.equal(feedback.repair.code, code);
      assert.ok(feedback.repair.path);
      assert.ok(feedback.repair.next_action);
      assert.match(feedback.repair.next_action, /Idempotency-Key/);
      assert.match(feedback.repair.next_action, /enter_idle_sleep/);
      return true;
    });
  };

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
      subject: HumanPayload["subject"];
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
      subject: authorization,
    });

    // 2. task_blocked 立即绕过冷却唤醒新 goal_dispatcher，校验 project_runtime_policy 与 self_heal_eligible
    const shEval2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectSelfHeal, "task_blocked", canvasA);
    assert.equal(shEval2.action, "spawned", "存在自愈候选时 task_blocked 必须绕过冷却立即唤醒");
    const [shDispatcher2] = await sql<{
      payload_json: {
        goal_round_id: string;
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
    const roundId = shDispatcher2.payload_json.goal_round_id;
    const replacement = {
      title: "审计目标仓库登录链路（继承项目出网）",
      content: "继承项目出网规则后完成目标仓库登录链路安全审计。",
      dedupe_rationale: "替换因误冻结不出网阻塞的自身派发画布 A",
    };
    const proposal = {
      blocked_canvas_id: canvasA,
      conflict_kind: "egress_disabled_conflict",
      reason: "画布 A 创建时误冻结 allow_egress=false，项目允许出网，省略该字段重建以继承项目规则。",
      replacement_task: replacement,
    };
    const propose = (rawPayload: unknown = proposal) => goalAutopilot.executeAgentSupersedeBlockedTask({
      jobId: shEval2.jobId!, projectId: projectSelfHeal, rawPayload,
    });
    const assertUnchanged = async () => {
      const [state] = await sql`
        SELECT c.status AS canvas, j.status AS job, d.status AS dispatcher, hr.status AS request,
          (SELECT count(*)::int FROM canvases WHERE project_id = c.project_id) AS canvases,
          (SELECT count(*)::int FROM project_autodispatch_decisions WHERE decision_job_id = d.id) AS decisions,
          (SELECT count(*)::int FROM audit_logs WHERE project_id = c.project_id AND action = ${auditAction}) AS audits
        FROM canvases c JOIN jobs j ON j.canvas_id = c.id JOIN human_requests hr ON hr.job_id = j.id
        JOIN jobs d ON d.id = ${shEval2.jobId!} WHERE hr.id = ${hrA.id}`;
      assert.deepEqual({ ...state }, {
        canvas: "active", job: "waiting_human", dispatcher: "running", request: "open", canvases: 1, decisions: 0, audits: 0,
      });
    };

    // #2040：冻结摘要允许自愈后，提交时仍须复核实时状态；拒绝不消耗调度决策。
    await sql`UPDATE canvases SET target_json = jsonb_set(target_json, '{goal_autopilot_origin,goal_round_id}',
      to_jsonb(${randomUUID()}::text)) WHERE id = ${canvasA}`;
    await expectRepair(propose, "supersede_round_mismatch");
    await assertUnchanged();
    await sql`UPDATE canvases SET target_json = jsonb_set(target_json, '{goal_autopilot_origin,goal_round_id}',
      to_jsonb(${roundId}::text)) WHERE id = ${canvasA}`;

    const review = { type: "finding", finding_id: randomUUID(), subject_revision: "1" } as const;
    for (const subject of [review, { type: "platform_blocker", kind: "credential" },
      { type: "platform_blocker", kind: "business_decision" }, { type: "platform_blocker", kind: "high_risk_action" },
      { type: "source_request" }, { type: "platform_blocker" }]) {
      await sql`UPDATE human_requests SET payload_json = jsonb_set(payload_json, '{subject}', ${sql.json(subject)}) WHERE id = ${hrA.id}`;
      await expectRepair(propose, "supersede_platform_blocker_required");
      await assertUnchanged();
    }
    await sql`UPDATE human_requests SET payload_json = jsonb_set(payload_json, '{subject}', ${sql.json(authorization)}),
      status = 'closed' WHERE id = ${hrA.id}`;
    await expectRepair(propose, "supersede_platform_blocker_required");
    await sql`UPDATE human_requests SET status = 'open' WHERE id = ${hrA.id}`;

    // 同画布另一作业的普通请求或确认成果也不能随画布一起作废。
    const sibling = randomUUID();
    await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${sibling}, ${projectSelfHeal}, ${canvasA}, 'review', 'waiting_human', '{}'::jsonb)`;
    const siblingRequest = await insertOpenHumanRequest({
      projectId: projectSelfHeal, canvasId: canvasA, jobId: sibling, subject: review, reason: "请人工复核此发现",
    });
    await expectRepair(propose, "supersede_platform_blocker_required");
    await assertUnchanged();
    const [otherRequest] = await sql`SELECT status FROM human_requests WHERE id = ${siblingRequest.id}`;
    assert.equal(otherRequest.status, "open");
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${sibling}`;
    await sql`INSERT INTO findings (project_id, job_id, fingerprint, title, verify_status)
      VALUES (${projectSelfHeal}, ${sibling}, ${randomUUID()}, '人工成果保护', 'confirmed')`;
    await expectRepair(propose, "supersede_confirmed_finding");
    await assertUnchanged();
    await sql`DELETE FROM findings WHERE job_id = ${sibling}`;

    const humanNode = randomUUID();
    await sql`INSERT INTO canvas_nodes (id, canvas_id, node_type, title) VALUES (${humanNode}, ${canvasA}, 'human', '人工回复')`;
    await sql`INSERT INTO human_messages (id, canvas_id, human_node_id, target_kind, target_job_id, body)
      VALUES (${randomUUID()}, ${canvasA}, ${humanNode}, 'job', ${jobA}, '保留当前任务')`;
    await expectRepair(propose, "supersede_human_reply");
    await assertUnchanged();
    await sql`DELETE FROM canvas_nodes WHERE id = ${humanNode}`;

    const immutableProposal = {
      ...proposal, conflict_kind: "immutable_task_contract_or_env_conflict",
      replacement_task: { ...replacement, environment: { software: "demo", version: "2.0" } },
    };
    await expectRepair(() => propose({
      ...immutableProposal, replacement_task: { ...immutableProposal.replacement_task, allow_egress: false },
    }), "supersede_conflict_unresolved");
    await expectRepair(() => propose({ ...immutableProposal, replacement_task: replacement }), "supersede_conflict_unresolved");
    await sql`UPDATE projects SET config_json = jsonb_set(config_json, '{rules,allowEgress}', 'false') WHERE id = ${projectSelfHeal}`;
    await expectRepair(() => propose(immutableProposal), "supersede_not_eligible");
    await assertUnchanged();
    await sql`UPDATE projects SET config_json = jsonb_set(config_json, '{rules,allowEgress}', 'true') WHERE id = ${projectSelfHeal}`;

    // 真实数据库拒绝本操作审计时，取消、请求关闭、归档、重建与决策必须一同回滚。
    await sql`ALTER TABLE audit_logs ADD CONSTRAINT fail_supersede_audit
      CHECK (action <> 'goal_autopilot.supersede_blocked_task')`;
    try {
      await assert.rejects(propose, /fail_supersede_audit/);
      await assertUnchanged();
    } finally {
      await sql`ALTER TABLE audit_logs DROP CONSTRAINT fail_supersede_audit`;
    }
    const superseded = await propose();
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
    const audits = await sql`
      SELECT a.actor_id, a.resource_id, a.before_json, a.after_json, a.xmin = d.xmin AS same_transaction
      FROM audit_logs a JOIN project_autodispatch_decisions d ON d.id = ${String(superseded.decision_id)}
      WHERE a.project_id = ${projectSelfHeal} AND a.action = ${auditAction}`;
    assert.equal(audits.length, 1);
    const [audit] = audits;
    assert.equal(audit.same_transaction, true);
    assert.equal(audit.actor_id, shEval2.jobId);
    assert.equal(audit.resource_id, canvasA);
    assert.equal(audit.before_json.canvas_id, canvasA);
    assert.deepEqual(audit.before_json.job_ids, [jobA]);
    assert.deepEqual(audit.before_json.human_request_ids, [hrA.id]);
    assert.equal(audit.before_json.allow_egress, false);
    assert.equal(audit.after_json.canvas_id, canvasB);
    assert.equal(audit.after_json.job_id, jobB);
    assert.equal(audit.after_json.allow_egress, true);
    assert.equal(audit.after_json.goal_round_id, roundId);
    assert.equal(audit.after_json.decision_id, superseded.decision_id);
    assert.equal(audit.after_json.conflict_kind, proposal.conflict_kind);
    assert.equal(audit.after_json.reason, proposal.reason);
    assert.equal(audit.after_json.self_heal_eligible, true);
    assert.equal(audit.after_json.restored_egress, true);
    assert.equal(audit.after_json.bound_missing_asset, false);
    await assert.rejects(async () => sql`UPDATE audit_logs SET after_json = '{}'::jsonb
      WHERE action = ${auditAction} AND resource_id = ${canvasA}`, /audit_logs is append-only/);
    await assert.rejects(async () => sql`DELETE FROM audit_logs
      WHERE action = ${auditAction} AND resource_id = ${canvasA}`, /audit_logs is append-only/);

    // 4. 画布 B 再次进入 waiting_human 时，二次自愈替换被硬熔断上限拒绝，human_requests 保持 open
    await sql`UPDATE jobs SET status = 'waiting_human' WHERE id = ${jobB}::uuid`;
    const hrB = await insertOpenHumanRequest({
      projectId: projectSelfHeal,
      canvasId: canvasB,
      jobId: jobB,
      reason: "第二次仍等待人工输入",
      subject: authorization,
    });

    const shEval3 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectSelfHeal, "manual_recheck", canvasB);
    assert.equal(shEval3.action, "spawned");
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${shEval3.jobId!}::uuid`;
    await expectRepair(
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
      "invalid_reference_budget",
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
      subject: authorization,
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
    const [neDispatcher] = await sql`SELECT payload_json FROM jobs WHERE id = ${neEval2.jobId!}`;
    assert.equal(neDispatcher.payload_json.project_summary.waiting_human_tasks[0].self_heal_eligible, false);
    const correctEnvironment = (jobId: string) => goalAutopilot.executeAgentSupersedeBlockedTask({
      jobId, projectId: projectNoEgress, rawPayload: { ...immutableProposal, blocked_canvas_id: neCanvas },
    });
    await expectRepair(() => correctEnvironment(neEval2.jobId!), "supersede_not_eligible");
    // 新授权不能追认旧摘要；旧调度停止替换，只有重新评估后才允许按修正配置重建。
    await sql`UPDATE projects SET config_json = jsonb_set(config_json, '{rules,allowEgress}', 'true') WHERE id = ${projectNoEgress}`;
    await expectRepair(() => correctEnvironment(neEval2.jobId!), "supersede_not_eligible");
    const sleep = await goalAutopilot.executeAgentEnterIdleSleep({
      jobId: neEval2.jobId!, projectId: projectNoEgress,
      rawPayload: { reason_code: "waiting_human", reason_detail: "本次调度未确认可自愈，保留人工请求。" },
    });
    assert.equal(sleep.sleep_reason_code, "waiting_human");
    const [pending] = await sql`SELECT status FROM human_requests WHERE job_id = ${neJob}`;
    assert.equal(pending.status, "open");
    const [neCanvasCount] = await sql<{ cnt: number }[]>`
      SELECT COUNT(*)::int AS cnt FROM canvases WHERE project_id = ${projectNoEgress}::uuid`;
    assert.equal(neCanvasCount.cnt, 1, "项目禁出网时拒绝越权扩网不得创建任何新画布");
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${neEval2.jobId!}`;
    const neEval3 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectNoEgress, "manual_recheck", neCanvas);
    assert.equal(neEval3.action, "spawned");
    await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${neEval3.jobId!}`;
    const corrected = await correctEnvironment(neEval3.jobId!);
    assert.equal(corrected.superseded_canvas_id, neCanvas);
    const [rebuilt] = await sql`SELECT c.target_json FROM audit_logs a JOIN canvases c ON c.id = a.after_json->>'canvas_id'
      WHERE a.action = ${auditAction} AND a.resource_id = ${neCanvas}`;
    assert.equal(rebuilt.target_json.network_policy.allow_egress, true);
    assert.deepEqual(rebuilt.target_json.target_environment, immutableProposal.replacement_task.environment);
  } finally {
    await sql`DELETE FROM findings WHERE project_id = ${projectSelfHeal}`;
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

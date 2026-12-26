import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("hub session resume integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("Issue #1800 真实 PG 回归：显式 hub_mode=resume、same_canvas_auto 与空历史均经 canvas_nodes 读取摘要且零 42703", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_hub_resume_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let endSql: (() => Promise<unknown>) | null = null;
    let cleanupEvidence: (() => Promise<void>) | null = null;
    const evidenceJobIds: string[] = [];

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.AGENT_MODE = "fake";

      const [dbModule, configModule, evidenceModule, resumeModule] = await Promise.all([
        import("../../db.js"),
        import("../../config.js"),
        import("../../evidence.js"),
        import("./hub-session-resume.js"),
      ]);
      const { migrate, sql } = dbModule;
      const { config } = configModule;
      const { clearJobEvidenceWritersForTests, JobEvidenceWriter } = evidenceModule;
      const {
        AUTO_HUB_RESUME_ELIGIBLE_TRIGGERS,
        prepareHubResumeContext,
        previewHubResumeForTarget,
      } = resumeModule;
      endSql = () => sql.end({ timeout: 5 });
      cleanupEvidence = async () => {
        clearJobEvidenceWritersForTests();
        for (const id of evidenceJobIds) {
          await rm(path.join(config.storage.blobDir, "jobs", id), { recursive: true, force: true });
        }
      };
      await migrate();

      const projectId = randomUUID();
      const emptyCanvasId = `canvas-empty-${randomUUID()}`;
      const canvasId = `canvas-resume-${randomUUID()}`;
      const otherCanvasId = `canvas-other-${randomUUID()}`;
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'Hub resume PG integration', ${sql.json({})})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES
          (${emptyCanvasId}, ${projectId}, 'Empty canvas', ${sql.json({})}),
          (${canvasId}, ${projectId}, 'Resume canvas', ${sql.json({})}),
          (${otherCanvasId}, ${projectId}, 'Other canvas', ${sql.json({})})`;

      const piSnapshot = {
        agent_cli: "pi",
        model: "claude-sonnet",
        agent_runtime: { adapter_version: "1.12.0" },
      };
      const dshSnapshot = {
        agent_cli: "dsh",
        model: "claude-sonnet",
        agent_runtime: { adapter_version: "1.0.0" },
      };

      // 1. 无历史 Hub 场景：所有自动触发类型均应安全返回 null，显式不存在 UUID 返回 source_hub_not_terminal（绝不报 42703）
      const missingHubId = randomUUID();
      for (const triggerKind of AUTO_HUB_RESUME_ELIGIBLE_TRIGGERS) {
        const autoEmpty = await prepareHubResumeContext(sql, {
          jobId: randomUUID(),
          canvasId: emptyCanvasId,
          payloadJson: { trigger: { kind: triggerKind } },
          snapshot: piSnapshot,
          managedSecrets: [],
        });
        assert.equal(autoEmpty, null, `空历史自动触发 ${triggerKind} 应返回 null`);
      }

      const explicitMissing = await prepareHubResumeContext(sql, {
        jobId: randomUUID(),
        canvasId: emptyCanvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: missingHubId } },
        snapshot: piSnapshot,
        managedSecrets: [],
      });
      assert.ok(explicitMissing);
      assert.equal(explicitMissing.status, "rejected");
      assert.equal(explicitMissing.reason, "source_hub_not_terminal");
      assert.equal(explicitMissing.scope, "selected_hub_only");

      const previewMissing = await previewHubResumeForTarget(sql, {
        canvasId: emptyCanvasId,
        sourceJobId: missingHubId,
        targetSnapshot: piSnapshot,
      });
      assert.equal(previewMissing.status, "rejected");
      assert.equal(previewMissing.reason, "source_hub_not_terminal");

      // 2. 构造完整真实表数据：历史 Hub（较旧 + 最新 + 运行中 + 跨画布）、attempts、canvas_nodes 与 human_messages
      const olderHubId = randomUUID();
      const explicitHubId = randomUUID();
      const latestAutoHubId = randomUUID();
      const runningHubId = randomUUID();
      const otherCanvasHubId = randomUUID();
      const workerJobId = randomUUID();
      const newHubJobId = randomUUID();
      const explicitAttemptId = randomUUID();
      const explicitSessionId = randomUUID();
      const latestAttemptId = randomUUID();
      const latestSessionId = randomUUID();
      evidenceJobIds.push(explicitHubId, latestAutoHubId);

      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json, finished_at, created_at)
        VALUES
          (
            ${olderHubId}, ${projectId}, ${canvasId}, 'hub_reason', 'succeeded',
            ${sql.json({ runtime_evidence: { canvas_revision: "3" } })},
            ${sql.json(dshSnapshot)},
            '2026-12-20T09:00:00.000Z', '2026-12-20T08:50:00.000Z'
          ),
          (
            ${explicitHubId}, ${projectId}, ${canvasId}, 'hub_reason', 'succeeded',
            ${sql.json({ runtime_evidence: { canvas_revision: "12" } })},
            ${sql.json(piSnapshot)},
            '2026-12-20T10:00:00.000Z', '2026-12-20T09:50:00.000Z'
          ),
          (
            ${latestAutoHubId}, ${projectId}, ${canvasId}, 'hub_reason', 'succeeded',
            ${sql.json({ runtime_evidence: { canvas_revision: "18" } })},
            ${sql.json(dshSnapshot)},
            '2026-12-20T11:00:00.000Z', '2026-12-20T10:50:00.000Z'
          ),
          (
            ${runningHubId}, ${projectId}, ${canvasId}, 'hub_reason', 'running',
            ${sql.json({ runtime_evidence: { canvas_revision: "19" } })},
            ${sql.json(piSnapshot)},
            NULL, '2026-12-20T11:10:00.000Z'
          ),
          (
            ${otherCanvasHubId}, ${projectId}, ${otherCanvasId}, 'hub_reason', 'succeeded',
            ${sql.json({ runtime_evidence: { canvas_revision: "7" } })},
            ${sql.json(piSnapshot)},
            '2026-12-20T11:20:00.000Z', '2026-12-20T11:15:00.000Z'
          ),
          (
            ${workerJobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded',
            ${sql.json({})},
            ${sql.json({ agent_cli: "pi" })},
            '2026-12-20T10:05:00.000Z', '2026-12-20T10:01:00.000Z'
          )`;

      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, session_id)
        VALUES
          (${explicitAttemptId}, ${explicitHubId}, 1, 'succeeded', 'terminal', ${explicitSessionId}),
          (${latestAttemptId}, ${latestAutoHubId}, 1, 'succeeded', 'terminal', ${latestSessionId})`;

      // canvas_nodes：模拟 finalizeJob 写入 body_json.summary，并加入同 job 的 fact 节点验证 node_type 过滤
      await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, verification_status, body_json, created_at)
        VALUES
          (
            ${canvasId}, ${explicitHubId}, 'job', 'Explicit Hub Old Node', 'succeeded', NULL,
            ${sql.json({ type: "hub_reason", summary: "旧节点摘要不应被选中" })},
            '2026-12-20T09:50:00.000Z'
          ),
          (
            ${canvasId}, ${explicitHubId}, 'job', 'Explicit Hub Node', 'succeeded', NULL,
            ${sql.json({ type: "hub_reason", summary: "显式续接真实摘要：已锁定 /api/v2/admin 越权疑点" })},
            '2026-12-20T10:00:00.000Z'
          ),
          (
            ${canvasId}, ${explicitHubId}, 'fact', 'Explicit Hub Fact', 'open', 'unverified',
            ${sql.json({ summary: "fact 节点摘要不得覆盖 job 节点摘要" })},
            '2026-12-20T10:01:00.000Z'
          ),
          (
            ${canvasId}, ${latestAutoHubId}, 'job', 'Latest Auto Hub Node', 'succeeded', NULL,
            ${sql.json({ type: "hub_reason", summary: "自动续接真实摘要：已完成 SSRF 链路初筛" })},
            '2026-12-20T11:00:00.000Z'
          ),
          (
            ${canvasId}, ${olderHubId}, 'job', 'Older Hub Null Summary', 'succeeded', NULL,
            ${sql.json({ type: "hub_reason", summary: null })},
            '2026-12-20T09:00:00.000Z'
          )`;

      const [humanNode] = await sql<{ id: string }[]>`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
        VALUES (${canvasId}, NULL, 'human', '人工指令', 'open', ${sql.json({})})
        RETURNING id`;
      await sql`
        INSERT INTO human_messages (
          id, canvas_id, human_node_id, target_kind, target_job_id, body,
          delivery_status, acknowledged_at, ack_summary, planned_at
        ) VALUES
          (
            ${randomUUID()}, ${canvasId}, ${humanNode.id}, 'hub', ${explicitHubId},
            '请继续深挖 /api/v2/admin 鉴权边界', 'acknowledged',
            '2026-12-20T10:02:00.000Z', '已纳入本轮排查', '2026-12-20T10:01:00.000Z'
          ),
          (
            ${randomUUID()}, ${canvasId}, ${humanNode.id}, 'job', ${workerJobId},
            '仅发给 Worker 的私聊 LEAK_GUARD_WORKER', 'acknowledged',
            '2026-12-20T10:03:00.000Z', 'worker ack', '2026-12-20T10:02:00.000Z'
          ),
          (
            ${randomUUID()}, ${canvasId}, ${humanNode.id}, 'hub', ${latestAutoHubId},
            '给另一轮自动 Hub 的指令 LEAK_GUARD_OTHER_HUB', 'acknowledged',
            '2026-12-20T11:02:00.000Z', 'auto hub ack', '2026-12-20T11:01:00.000Z'
          )`;

      // 3. 显式 hub_mode=resume 降级到 structured_excerpt（无原生归档时必须真实读回 canvas_nodes.body_json->>'summary'）
      const previewBeforeArchive = await previewHubResumeForTarget(sql, {
        canvasId,
        sourceJobId: explicitHubId,
        targetSnapshot: piSnapshot,
      });
      assert.equal(previewBeforeArchive.scope, "selected_hub_only");
      assert.equal(previewBeforeArchive.mode, "structured_excerpt");
      assert.equal(previewBeforeArchive.status, "rejected");
      assert.equal(previewBeforeArchive.reason, "source_archive_unavailable");

      const explicitExcerpt = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: explicitHubId } },
        snapshot: piSnapshot,
        currentCanvasRevision: "20",
        managedSecrets: [],
      });
      assert.ok(explicitExcerpt);
      assert.equal(explicitExcerpt.scope, "selected_hub_only");
      assert.equal(explicitExcerpt.mode, "structured_excerpt");
      assert.equal(explicitExcerpt.sourceJobId, explicitHubId);
      assert.equal(explicitExcerpt.sinceCanvasRevision, "12");
      assert.match(explicitExcerpt.continuationInput, /显式续接真实摘要：已锁定 \/api\/v2\/admin 越权疑点/);
      assert.doesNotMatch(explicitExcerpt.continuationInput, /旧节点摘要不应被选中/);
      assert.doesNotMatch(explicitExcerpt.continuationInput, /fact 节点摘要不得覆盖/);
      assert.match(explicitExcerpt.continuationInput, /请继续深挖 \/api\/v2\/admin 鉴权边界/);
      assert.doesNotMatch(explicitExcerpt.continuationInput, /LEAK_GUARD_WORKER/);
      assert.doesNotMatch(explicitExcerpt.continuationInput, /LEAK_GUARD_OTHER_HUB/);

      // 4. 显式 hub_mode=resume 具备合法 Pi 归档时，preview 与 prepare 均进入 restricted_native
      const piSessionContent = [
        JSON.stringify({ type: "session", version: 3, id: explicitSessionId, cwd: "/workspace", timestamp: "2026-12-20T10:00:00.000Z" }),
        JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "核查管理员接口" } }),
        JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "已定位 /api/v2/admin 缺少角色校验。" }] } }),
      ].join("\n") + "\n";
      const writer = new JobEvidenceWriter(explicitHubId, "pi", explicitAttemptId);
      writer.setSession({
        cli: "pi",
        sessionId: explicitSessionId,
        artifacts: [{ name: `${explicitSessionId}.jsonl`, sourcePath: "/unused", kind: "main", content: piSessionContent }],
      });
      await writer.finalize();

      const previewNative = await previewHubResumeForTarget(sql, {
        canvasId,
        sourceJobId: explicitHubId,
        targetSnapshot: piSnapshot,
      });
      assert.equal(previewNative.mode, "restricted_native");
      assert.equal(previewNative.status, "supported");
      assert.equal(previewNative.scope, "selected_hub_only");

      const explicitNative = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: explicitHubId } },
        snapshot: piSnapshot,
        currentCanvasRevision: "20",
        managedSecrets: [],
      });
      assert.ok(explicitNative);
      assert.equal(explicitNative.mode, "restricted_native");
      assert.equal(explicitNative.status, "supported");
      assert.ok(explicitNative.nativeSession);
      assert.match(explicitNative.nativeSession.content, /\/api\/v2\/admin/);

      // 5. same_canvas_auto 自动续接路径：命中最新终态 Hub 并真实读回 canvas_nodes.body_json->>'summary'
      const autoExcerpt = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "graph_progress" } },
        snapshot: dshSnapshot,
        currentCanvasRevision: "21",
        managedSecrets: [],
      });
      assert.ok(autoExcerpt);
      assert.equal(autoExcerpt.scope, "same_canvas_auto");
      assert.equal(autoExcerpt.mode, "structured_excerpt");
      assert.equal(autoExcerpt.sourceJobId, latestAutoHubId);
      assert.equal(autoExcerpt.sinceCanvasRevision, "18");
      assert.match(autoExcerpt.continuationInput, /自动续接真实摘要：已完成 SSRF 链路初筛/);
      assert.match(autoExcerpt.continuationInput, /"kind":"delta","since_revision":"18","limit":50/);
      assert.match(autoExcerpt.continuationInput, /LEAK_GUARD_OTHER_HUB/);

      // 6. 边界检验：summary 为 null 时安全降级为空字符串；运行中 Hub 与跨画布 Hub 被拒绝
      const nullSummaryResumed = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: olderHubId } },
        snapshot: dshSnapshot,
        managedSecrets: [],
      });
      assert.ok(nullSummaryResumed);
      assert.equal(nullSummaryResumed.mode, "structured_excerpt");
      assert.doesNotMatch(nullSummaryResumed.continuationInput, /上一轮 Hub 结束摘要/);

      const runningRejected = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: runningHubId } },
        snapshot: piSnapshot,
        managedSecrets: [],
      });
      assert.ok(runningRejected);
      assert.equal(runningRejected.status, "rejected");
      assert.equal(runningRejected.reason, "source_hub_not_terminal");

      const crossCanvasRejected = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: otherCanvasHubId } },
        snapshot: piSnapshot,
        managedSecrets: [],
      });
      assert.ok(crossCanvasRejected);
      assert.equal(crossCanvasRejected.status, "rejected");
      assert.equal(crossCanvasRejected.reason, "source_hub_not_terminal");

      // 7. 真实 PG 停机/未决效果/撤权边界：来源存在 effect_pending、或最新终态 Hub 已 cancelled 时，严禁自动续接或原生导入
      await sql`
        INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status)
        VALUES (${explicitAttemptId}, ${explicitHubId}, 'eff-pending-guard', 'agent_run', 'effect_pending')`;
      const pendingBlocked = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "human_message", resume_from_job_id: explicitHubId } },
        snapshot: piSnapshot,
        managedSecrets: [],
      });
      assert.ok(pendingBlocked);
      assert.equal(pendingBlocked.status, "rejected");
      assert.equal(pendingBlocked.reason, "source_unsettled_effects");
      assert.equal(pendingBlocked.nativeSession, undefined);

      const cancelledHubId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json, finished_at, created_at)
        VALUES (
          ${cancelledHubId}, ${projectId}, ${canvasId}, 'hub_reason', 'cancelled',
          ${sql.json({ runtime_evidence: { canvas_revision: "22" } })},
          ${sql.json(dshSnapshot)},
          '2026-12-20T12:00:00.000Z', '2026-12-20T11:55:00.000Z'
        )`;
      const autoBlockedByCancelled = await prepareHubResumeContext(sql, {
        jobId: newHubJobId,
        canvasId,
        payloadJson: { trigger: { kind: "graph_progress" } },
        snapshot: dshSnapshot,
        managedSecrets: [],
      });
      assert.equal(autoBlockedByCancelled, null, "最新终态 Hub 被取消时不得静默回退续接更早的成功轮次");

    } finally {
      try {
        if (cleanupEvidence) await cleanupEvidence();
      } finally {
        try {
          if (endSql) await endSql();
        } finally {
          if (databaseCreated) {
            await admin.unsafe(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`,
            );
            await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
          }
          await admin.end({ timeout: 5 });
        }
      }
    }
  });
}

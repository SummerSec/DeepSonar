import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import postgres from "postgres";
import { normalizeTaskContract } from "@deepsonar/shared-types";
import { z } from "zod";
import { asSqlExecutor } from "./db-types.js";
import { canonical, sha256 } from "./domains/project-knowledge/types.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeDeliveryContract(deliveryBatch: string) {
  return normalizeTaskContract({
    schema_version: 1,
    template_id: "whitebox",
    template_version: 1,
    objective: "核对指定批次只读基线",
    targets: ["service-auth"],
    delivery: {
      delivery_batch: deliveryBatch,
      object_key: "release/auth-spec.md",
      target_version: "v1",
      check_item_key: "auth-baseline",
    },
    scope: ["只读基线核对"],
    exclusions: [],
    acceptance: ["确认只读基线证据"],
    evidence: ["共享资产版本引用"],
    stop_conditions: [],
    cleanup: [],
    materials: [],
    hypotheses: [],
    allowed_actions: ["read"],
    required_actions: ["read"],
    forbidden_actions: ["write"],
    credential_refs: [],
    prerequisites: [],
  });
}

if (!testDatabaseUrl) {
  test("高风险未测 SQL 路径真 PG 集成覆盖（设置 TEST_DATABASE_URL 后运行）", {
    skip: "未设置 TEST_DATABASE_URL，拒绝使用调度器默认数据库",
  }, () => {});
} else {
  test("高风险 SQL 路径真 PG 16 集成覆盖与回归门禁", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_hrsql_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-high-risk-sql-"));
    let databaseCreated = false;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      process.env.BLOB_DIR = blobDir;

      const [
        { sql, migrate },
        { loadHubProjectReuseBaselinePrompt },
        {
          compactTaskReportInputForFreeze,
          executeDeterministicFindingReportJob,
          hydrateTaskReportInput,
        },
        {
          loadCanvasCoverageFrontierForGraph,
          loadCanvasWorkspaceSnapshotsForGraph,
        },
        {
          buildWaitingEvidenceBatchTrigger,
          resolveVerifyFollowupMissingEvidence,
          selectWaitingEvidenceBatch,
        },
        {
          graphEligibilityReasonFromDb,
          loadGraphEligibilityBatch,
        },
        { stopPlatformBlockedHubs },
        { applyPlanObjectivePatch },
        { controlInputDigest },
        { COMPLETION_REPAIR_LIMIT, completionReceiptId },
        { closeFindingInconclusive, readFindingVerificationSnapshot },
        { readDeliverySummary },
        { createAttempt, requestAttemptCancel, updateAttemptResource },
      ] = await Promise.all([
        import("./db.js"),
        import("./hub-project-reuse-baseline.js"),
        import("./deterministic-finding-report.js"),
        import("./graph-context-projections.js"),
        import("./domains/hub-orchestration/waiting-evidence-batch.js"),
        import("./dispatcher-graph-eligibility.js"),
        import("./domains/job-lifecycle/hub-platform-stop.js"),
        import("./domains/plan-protocol/objective.js"),
        import("./domains/event-ingestion/control-receipt.js"),
        import("./domains/event-ingestion/completion-receipt.js"),
        import("./domains/finding-verification/operator-verification.js"),
        import("./domains/delivery-automation/summary-store.js"),
        import("./domains/job-attempt/index.js"),
      ]);

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      // 1. hub-project-reuse-baseline.ts：真 PG 跨画布历史 Finding 计数与隔离边界
      await t.test("loadHubProjectReuseBaselinePrompt 真 PG 计数、当前画布与跨项目隔离及冻结快照合并", async () => {
        const projectA = randomUUID();
        const projectB = randomUUID();
        const canvasPrior1 = randomUUID();
        const canvasPrior2 = randomUUID();
        const canvasCurrent = randomUUID();
        const canvasOther = randomUUID();
        const jobPrior1 = randomUUID();
        const jobPrior2 = randomUUID();
        const jobCurrent = randomUUID();
        const jobOther = randomUUID();

        await sql`
          INSERT INTO projects (id, name) VALUES
            (${projectA}::uuid, 'Reuse Baseline Alpha'),
            (${projectB}::uuid, 'Reuse Baseline Beta')`;
        await sql`
          INSERT INTO canvases (id, project_id, title) VALUES
            (${canvasPrior1}, ${projectA}::uuid, 'Prior Canvas 1'),
            (${canvasPrior2}, ${projectA}::uuid, 'Prior Canvas 2'),
            (${canvasCurrent}, ${projectA}::uuid, 'Current Canvas'),
            (${canvasOther}, ${projectB}::uuid, 'Other Project Canvas')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
            (${jobPrior1}::uuid, ${projectA}::uuid, ${canvasPrior1}, 'audit', 'succeeded', '{}'::jsonb),
            (${jobPrior2}::uuid, ${projectA}::uuid, ${canvasPrior2}, 'audit', 'succeeded', '{}'::jsonb),
            (${jobCurrent}::uuid, ${projectA}::uuid, ${canvasCurrent}, 'audit', 'succeeded', '{}'::jsonb),
            (${jobOther}::uuid, ${projectB}::uuid, ${canvasOther}, 'audit', 'succeeded', '{}'::jsonb)`;

        await sql`
          INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status, disposition) VALUES
            (${projectA}::uuid, ${jobPrior1}::uuid, 'fp-1', 'Prior Confirmed Finding', 'high', 'confirmed', 'open'),
            (${projectA}::uuid, ${jobPrior1}::uuid, 'fp-2', 'Prior Refuted Finding', 'medium', 'refuted', 'open'),
            (${projectA}::uuid, ${jobPrior2}::uuid, 'fp-3', 'Prior False Positive', 'medium', 'false_positive', 'open'),
            (${projectA}::uuid, ${jobPrior2}::uuid, 'fp-4', 'Prior Rejected FP Disposition', 'low', 'pending', 'rejected_fp'),
            (${projectA}::uuid, ${jobPrior2}::uuid, 'fp-5', 'Prior Pending Finding', 'high', 'pending', 'open'),
            (${projectA}::uuid, ${jobCurrent}::uuid, 'fp-cur', 'Current Canvas Finding Excluded', 'critical', 'confirmed', 'open'),
            (${projectB}::uuid, ${jobOther}::uuid, 'fp-other', 'Foreign Project Finding Excluded', 'critical', 'confirmed', 'open')`;

        const catalogEntries = [
          { kind: "memory", title: "PRIVATE_MEMORY_SECRET_TITLE", prompt_visible: true },
          { kind: "skill", title: "PRIVATE_SKILL_SECRET_TITLE", prompt_visible: true },
          // 受限条目和未标记的历史条目均不计入提示。
          { kind: "memory", prompt_visible: false },
          { kind: "skill" },
        ];
        const snapshot = {
          role_kind: "hub",
          project_knowledge_catalog: {
            entries: catalogEntries,
            hash: sha256(canonical(catalogEntries)),
          },
          shared_assets_isolation_mode: "catalog_readonly",
          shared_assets_policy: {
            isolation_mode: "catalog_readonly",
            can_list_catalog: true,
            expose_prompt_hint: true,
          },
          shared_assets: [
            {
              origin: "agent",
              key: "internal/do-not-leak-agent.bin",
              classification: { domains: [], kinds: [], platforms: [] },
            },
            {
              origin: "human",
              key: "docs/classified.md",
              classification: { domains: ["web"], kinds: ["document"], platforms: [] },
            },
          ],
        };
        const tools = [
          "graph_query",
          "search_project_knowledge",
          "read_project_knowledge",
          "search_skills",
          "list_shared_assets",
        ];

        const prompt = await loadHubProjectReuseBaselinePrompt(sql, {
          jobType: "hub_reason",
          roleKind: "hub",
          triggerKind: "user_task",
          projectId: projectA,
          canvasId: canvasCurrent,
          snapshot,
          controlToolNames: tools,
        });
        assert.match(prompt, /历史 Finding 5 条（跨 2 个历史任务，已确认 1 条，已排除\/误报 3 条）/);
        assert.match(prompt, /项目 Memory 1 条、项目 Skill 1 条/);
        assert.match(prompt, /授权共享资产候选 2 个。/);
        assert.match(prompt, /默认按任务上下文与复用热度软排序/);
        assert.equal(prompt.includes("PRIVATE_MEMORY_SECRET_TITLE"), false);
        assert.equal(prompt.includes("PRIVATE_SKILL_SECRET_TITLE"), false);
        assert.equal(prompt.includes("do-not-leak-agent.bin"), false);

        // canvasId=null 计入同项目全部 3 个历史画布的 6 条 Finding
        const allProjectPrompt = await loadHubProjectReuseBaselinePrompt(sql, {
          jobType: "hub_reason",
          roleKind: "hub",
          triggerKind: "user_task",
          projectId: projectA,
          canvasId: null,
          snapshot: { role_kind: "hub" },
          controlToolNames: ["graph_query"],
        });
        assert.match(allProjectPrompt, /历史 Finding 6 条（跨 3 个历史任务，已确认 2 条，已排除\/误报 3 条）/);

        // 盲审角色绝不注入
        const blindPrompt = await loadHubProjectReuseBaselinePrompt(sql, {
          jobType: "verify_finding",
          roleKind: "system",
          triggerKind: "user_task",
          projectId: projectA,
          canvasId: canvasCurrent,
          snapshot,
          controlToolNames: tools,
        });
        assert.equal(blindPrompt, "");
      });

      // 2. deterministic-finding-report.ts：真 PG 端到端免 LLM 确定性单 Finding 报告 + 取消 Attempt fail-closed
      await t.test("executeDeterministicFindingReportJob 真 PG 全链路收口并落盘 report.md，取消 Attempt 拒绝执行", async () => {
        const projectId = randomUUID();
        const canvasId = randomUUID();
        const sourceJobId = randomUUID();
        const findingId = randomUUID();
        const reportJobId = randomUUID();
        const reportRowId = randomUUID();

        await sql`INSERT INTO projects (id, name) VALUES (${projectId}::uuid, 'Deterministic Report Project')`;
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}::uuid, 'Deterministic Report Canvas')`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status)
          VALUES (${canvasId}, 'root', 'Deterministic Report Root', 'running')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${sourceJobId}::uuid, ${projectId}::uuid, ${canvasId}, 'audit', 'succeeded', '{}'::jsonb)`;
        await sql`
          INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, verify_status)
          VALUES (${findingId}::uuid, ${projectId}::uuid, ${sourceJobId}::uuid, ${`fp-${findingId}`}, '重放漏洞确定性报告验证', 'high', 'confirmed')`;

        const frozenInput = {
          scope: "finding" as const,
          report_version: 1,
          frozen_at: "2026-12-24T00:00:00.000Z",
          input_budget_chars: 64_000,
          input_truncated: false,
          project: { id: projectId, name: "Deterministic Report Project" },
          task: { canvas_id: canvasId, title: "Deterministic Report Canvas", effective_finding_protocol: null },
          finding: {
            id: findingId,
            fingerprint: `fp-${findingId}`,
            title: "重放漏洞确定性报告验证",
            severity: "high",
            profile: "security.vulnerability",
            category: "authentication",
            tags: ["replay"],
            evidence_refs: ["fact-1"],
            scoring: { standard: "CVSS", version: "3.1", base_score: 8.1, vector: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H" },
            location: "src/auth/reset.ts:88",
            summary: "令牌在密码重置成功后未失效，可重放修改密码。",
            verify_status: "confirmed",
            source_job_id: sourceJobId,
            details: { rule_id: "AUTH-REPLAY" },
            quantities: [{ value: 2, unit: "requests", basis: "实测同一令牌连续两次提交均成功" }],
          },
          verification_rounds: [
            {
              attempt: 1,
              status: "confirmed",
              proposed_verdict: "confirmed",
              final_outcome: "confirmed",
              summary: "独立复核与动态测试均支持",
              error: null,
              created_at: "2026-12-24T00:00:00.000Z",
              finished_at: "2026-12-24T00:01:00.000Z",
            },
          ],
          evidence: {
            review: [{ id: "rev-1", outcome: "supports" }],
            test: [{ id: "tst-1", outcome: "supports" }],
            missing: [],
            omitted: { review: 0, test: 0, rounds: 0 },
          },
          limitations: ["隔离环境验证"],
        };
        const inputJson = JSON.stringify(frozenInput);
        const inputSha = sha256Hex(Buffer.from(inputJson, "utf8"));
        const inputUri = `finding-reports/${findingId}/v1/report-input.json`;

        const reportPayload = {
          kind: "finding_report",
          report_mode: "deterministic",
          finding_id: findingId,
          report_version: 1,
          report_input_uri: inputUri,
          report_input_sha256: inputSha,
          report_input_json: inputJson,
        };
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
          VALUES (
            ${reportJobId}::uuid, ${projectId}::uuid, ${canvasId}, ${findingId}::uuid,
            'report', 'claimed', ${sql.json(reportPayload as never)}, '{}'::jsonb
          )`;
        const attempt = await createAttempt(sql, reportJobId);
        const attemptId = String(attempt.id);
        await sql`
          INSERT INTO finding_reports (id, finding_id, canvas_id, project_id, version, report_job_id, status, input_uri, input_sha256)
          VALUES (
            ${reportRowId}::uuid, ${findingId}::uuid, ${canvasId}, ${projectId}::uuid,
            1, ${reportJobId}::uuid, 'pending', ${inputUri}, ${inputSha}
          )`;

        const [jobRow] = await sql`SELECT * FROM jobs WHERE id = ${reportJobId}::uuid`;
        const outcome = await executeDeterministicFindingReportJob(jobRow as Record<string, unknown>, attemptId);
        assert.deepEqual(outcome, { settled: true, findingId });

        const [afterJob] = await sql`SELECT status, started_at, finished_at, lease_expires_at FROM jobs WHERE id = ${reportJobId}::uuid`;
        assert.equal(afterJob.status, "succeeded");
        assert.ok(afterJob.started_at);
        assert.ok(afterJob.finished_at);
        assert.equal(afterJob.lease_expires_at, null, "succeeded 终态必须清空 lease_expires_at，防止 Reaper 误判");

        const [afterAttempt] = await sql`SELECT status, phase FROM job_attempts WHERE id = ${attemptId}::uuid`;
        assert.equal(afterAttempt.status, "succeeded");
        assert.equal(afterAttempt.phase, "terminal");

        const [afterReport] = await sql`
          SELECT status, summary_json, markdown_uri, markdown_sha256, error
          FROM finding_reports WHERE id = ${reportRowId}::uuid`;
        assert.equal(afterReport.status, "succeeded", String(afterReport.error ?? ""));
        assert.equal((afterReport.summary_json as Record<string, unknown>).generation_mode, "deterministic");
        assert.equal(afterReport.markdown_uri, `finding-reports/${findingId}/v1/report.md`);
        const mdText = await readFile(path.join(blobDir, String(afterReport.markdown_uri)), "utf8");
        assert.match(mdText, /重放漏洞确定性报告验证/);
        assert.match(mdText, /2 requests/);
        assert.equal(sha256Hex(mdText), afterReport.markdown_sha256);

        // 已请求取消的 Attempt 必须 fail-closed 退出，不得推进 Job 或报告
        const cancelledJobId = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
          VALUES (
            ${cancelledJobId}::uuid, ${projectId}::uuid, ${canvasId}, ${findingId}::uuid,
            'report', 'claimed', ${sql.json(reportPayload as never)}, '{}'::jsonb
          )`;
        const cancelledAttempt = await createAttempt(sql, cancelledJobId);
        const cancelledAttemptId = String(cancelledAttempt.id);
        await requestAttemptCancel(sql, cancelledJobId, "test_cancel");
        const [cancelledJobRow] = await sql`SELECT * FROM jobs WHERE id = ${cancelledJobId}::uuid`;
        const skipped = await executeDeterministicFindingReportJob(cancelledJobRow as Record<string, unknown>, cancelledAttemptId);
        assert.deepEqual(skipped, { settled: false, findingId });
        const [stillClaimed] = await sql`SELECT status FROM jobs WHERE id = ${cancelledJobId}::uuid`;
        assert.equal(stillClaimed.status, "claimed");

        // 附带校验紧凑冻结与无损还原不变量
        const compact = compactTaskReportInputForFreeze({
          task: { canvas_id: canvasId, title: "t", goal: "g", project_id: projectId, kind: "standard", effective_finding_protocol: null },
          statistics: { findings_total: 0, confirmed_count: 0, needs_human_count: 0, refuted_count: 0, inconclusive_count: 0, excluded_count: 0, confirmed_by_severity: {} },
          findings: [],
          confirmed_findings: [],
          needs_human_findings: [],
          refuted_findings: [],
          inconclusive_findings: [],
          excluded_findings: [],
          seed_findings: [],
          scope_and_coverage: {},
          evidence: [],
        });
        assert.deepEqual(hydrateTaskReportInput(compact as unknown as Record<string, unknown>).confirmed_findings, []);
      });

      // 3. graph-context-projections.ts：真 PG 工作区快照角色盲审隔离 + 覆盖前沿五态优先级投影
      await t.test("loadCanvasWorkspaceSnapshotsForGraph 与 loadCanvasCoverageFrontierForGraph 真 PG 投影与隔离", async () => {
        const projectId = randomUUID();
        const canvasId = randomUUID();
        const emptyCanvasId = randomUUID();
        const activeAgentJobId = randomUUID();

        await sql`INSERT INTO projects (id, name) VALUES (${projectId}::uuid, 'Graph Projections Project')`;
        await sql`
          INSERT INTO canvases (id, project_id, title) VALUES
            (${canvasId}, ${projectId}::uuid, 'Graph Projections Canvas'),
            (${emptyCanvasId}, ${projectId}::uuid, 'Empty Canvas')`;
        // origin='agent' 快照触发器要求同项目同画布存在租约有效的 running Job
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
          VALUES (
            ${activeAgentJobId}::uuid, ${projectId}::uuid, ${canvasId},
            'explore', 'running', 'sbx-snapshot-publisher', now() + interval '1 hour', '{}'::jsonb
          )`;

        const shaBase = "1".repeat(64);
        const shaSysCache = "2".repeat(64);
        const shaAgentCache = "3".repeat(64);
        const shaNotes = "4".repeat(64);
        const shaRevoked = "5".repeat(64);
        for (const [sha, files, bytes] of [
          [shaBase, 42, 4096],
          [shaSysCache, 12, 2048],
          [shaAgentCache, 9, 1024],
          [shaNotes, 3, 512],
          [shaRevoked, 1, 256],
        ] as const) {
          await sql`
            INSERT INTO workspace_snapshot_blobs (content_sha256, archive_bytes, unpacked_bytes, file_count, blob_uri)
            VALUES (${sha}, ${bytes}, ${bytes * 2}, ${files}, ${`workspace-snapshots/sha256/${sha.slice(0, 2)}/${sha}`})`;
        }

        await sql`
          INSERT INTO canvas_workspace_snapshots (
            project_id, canvas_id, kind, snapshot_version, content_sha256, manifest_sha256,
            source_meta_json, origin, status, revoked_at, created_by, created_by_job_id
          ) VALUES
            (${projectId}::uuid, ${canvasId}, 'source_baseline', 1, ${shaBase}, ${shaBase},
             ${sql.json({ source_revision: "commit-abc123", tool_version: "git-2.45" } as never)}, 'human', 'active', NULL, 'operator', NULL),
            (${projectId}::uuid, ${canvasId}, 'build_and_index_cache', 1, ${shaSysCache}, ${shaSysCache},
             '{}'::jsonb, 'system', 'active', NULL, 'scheduler', NULL),
            (${projectId}::uuid, ${canvasId}, 'build_and_index_cache', 2, ${shaAgentCache}, ${shaAgentCache},
             '{}'::jsonb, 'agent', 'active', NULL, 'explore', ${activeAgentJobId}::uuid),
            (${projectId}::uuid, ${canvasId}, 'analysis_context', 1, ${shaNotes}, ${shaNotes},
             '{}'::jsonb, 'agent', 'active', NULL, 'explore', ${activeAgentJobId}::uuid),
            (${projectId}::uuid, ${canvasId}, 'source_baseline', 2, ${shaRevoked}, ${shaRevoked},
             '{}'::jsonb, 'human', 'revoked', now(), 'operator', NULL)`;

        const hubSnapshots = await loadCanvasWorkspaceSnapshotsForGraph(sql, canvasId, "hub");
        assert.equal(hubSnapshots.length, 4, "仅投影 active 快照，排除 revoked");
        assert.ok(hubSnapshots.every((item) => !("blob_uri" in item)), "严禁暴露 blob_uri");
        const baseSnap = hubSnapshots.find((item) => item.content_sha256 === shaBase);
        assert.equal(baseSnap?.source_revision, "commit-abc123");
        assert.equal(baseSnap?.tool_version, "git-2.45");
        assert.equal(baseSnap?.file_count, 42);
        assert.equal(baseSnap?.archive_bytes, 4096);

        // 独立复核角色 review 必须屏蔽 analysis_context 与 agent 产出的 build_and_index_cache
        const reviewSnapshots = await loadCanvasWorkspaceSnapshotsForGraph(sql, canvasId, "agent", 8, {
          roleKind: "role",
          roleName: "review",
        });
        assert.deepEqual(
          reviewSnapshots.map((item) => item.content_sha256).sort(),
          [shaBase, shaSysCache].sort(),
        );
        assert.deepEqual(await loadCanvasWorkspaceSnapshotsForGraph(sql, canvasId, "verify"), []);
        assert.deepEqual(await loadCanvasWorkspaceSnapshotsForGraph(sql, canvasId, "report"), []);

        // 覆盖前沿五态投影与开放项排序截断
        await sql`
          INSERT INTO canvas_coverage_items (project_id, canvas_id, item_key, surface_kind, title, status) VALUES
            (${projectId}::uuid, ${canvasId}, 'ep:blocked', 'endpoint', '被阻塞接口', 'blocked'),
            (${projectId}::uuid, ${canvasId}, 'ep:untested', 'endpoint', '未测接口', 'untested'),
            (${projectId}::uuid, ${canvasId}, 'ep:progress', 'endpoint', '测试中接口', 'in_progress'),
            (${projectId}::uuid, ${canvasId}, 'ep:tested', 'endpoint', '已测接口', 'tested'),
            (${projectId}::uuid, ${canvasId}, 'ep:ruled', 'boundary', '已排除边界', 'ruled_out')`;

        const frontier = await loadCanvasCoverageFrontierForGraph(sql, canvasId, "hub", 2);
        assert.ok(frontier);
        assert.deepEqual(frontier.counts, {
          total: 5,
          untested: 1,
          in_progress: 1,
          tested: 1,
          blocked: 1,
          ruled_out: 1,
        });
        assert.deepEqual(
          frontier.open_items.map((item) => item.item_key),
          ["ep:progress", "ep:untested"],
        );
        assert.equal(frontier.omitted_open_items, 1);
        assert.equal(await loadCanvasCoverageFrontierForGraph(sql, canvasId, "verify"), null);
        assert.equal(await loadCanvasCoverageFrontierForGraph(sql, emptyCanvasId, "hub"), null);
      });

      // 4. waiting-evidence-batch.ts + hub-orchestration 真 PG FIFO 批量补证查询
      await t.test("waiting_evidence 真 PG FOR UPDATE FIFO 查询与 selectWaitingEvidenceBatch 硬上限 K<=5 去重", async () => {
        const projectId = randomUUID();
        const canvasId = randomUUID();
        const originJobId = randomUUID();
        await sql`INSERT INTO projects (id, name) VALUES (${projectId}::uuid, 'Waiting Evidence Batch Project')`;
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}::uuid, 'Waiting Evidence Batch Canvas')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${originJobId}::uuid, ${projectId}::uuid, ${canvasId}, 'audit', 'succeeded', '{}'::jsonb)`;

        const findingIds = Array.from({ length: 8 }, () => randomUUID());
        for (let i = 0; i < findingIds.length; i++) {
          await sql`
            INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, verify_status)
            VALUES (${findingIds[i]}::uuid, ${projectId}::uuid, ${originJobId}::uuid, ${`fp-we-${i}`}, ${`Waiting Finding ${i}`}, 'high', 'pending')`;
        }

        const baseTimeMs = Date.parse("2026-12-24T01:00:00.000Z");
        const stalledSig = JSON.stringify({ review: ["rev-node-0"], test: [], missing: ["runtime_test"] });
        // Finding 0: 签名未变化且非 never_verified -> 跳过且不饿死后续
        await sql`
          INSERT INTO finding_verification_rounds (finding_id, attempt, status, requirements_json, evidence_snapshot_json, created_at)
          VALUES (
            ${findingIds[0]}::uuid, 1, 'pending',
            ${sql.json({ eligibility: "waiting_evidence", missing: ["runtime_test"], hub_evidence_signature: stalledSig } as never)},
            ${sql.json({ review: [{ node_id: "rev-node-0" }], test: [] } as never)},
            ${new Date(baseTimeMs + 1000)}
          )`;
        // Finding 1: never_verified 但已达唤醒上限 hub_wake_attempts=2 -> 跳过
        await sql`
          INSERT INTO finding_verification_rounds (finding_id, attempt, status, requirements_json, evidence_snapshot_json, created_at)
          VALUES (
            ${findingIds[1]}::uuid, 1, 'pending',
            ${sql.json({
              eligibility: "waiting_evidence",
              missing: ["independent_review", "runtime_test"],
              hub_wake_attempts: 2,
              hub_evidence_signature: JSON.stringify({ review: [], test: [], missing: ["independent_review", "runtime_test"] }),
            } as never)},
            ${sql.json({ review: [], test: [] } as never)},
            ${new Date(baseTimeMs + 2000)}
          )`;
        // Findings 2..7 可唤醒（另为 Finding 2 插一条更晚重复轮次验证按 finding_id 去重）
        for (let i = 2; i < 8; i++) {
          await sql`
            INSERT INTO finding_verification_rounds (finding_id, attempt, status, requirements_json, evidence_snapshot_json, created_at)
            VALUES (
              ${findingIds[i]}::uuid, 1, 'pending',
              ${sql.json({ eligibility: "waiting_evidence", missing: i % 2 === 0 ? ["independent_review"] : ["runtime_test"] } as never)},
              ${sql.json({ review: [], test: [] } as never)},
              ${new Date(baseTimeMs + (i + 1) * 1000)}
            )`;
        }
        await sql`
          INSERT INTO finding_verification_rounds (finding_id, attempt, status, requirements_json, evidence_snapshot_json, created_at)
          VALUES (
            ${findingIds[2]}::uuid, 2, 'pending',
            ${sql.json({ eligibility: "waiting_evidence", missing: ["runtime_test"] } as never)},
            ${sql.json({ review: [], test: [] } as never)},
            ${new Date(baseTimeMs + 3500)}
          )`;

        const batch = await sql.begin(async (txRaw) => {
          const tx = asSqlExecutor(txRaw);
          const rows = await tx`
            SELECT r.id, r.finding_id, r.requirements_json, r.evidence_snapshot_json,
                   f.job_id AS origin_job_id, f.node_id
            FROM finding_verification_rounds r
            JOIN findings f ON f.id = r.finding_id
            JOIN jobs origin ON origin.id = f.job_id
            WHERE origin.canvas_id = ${canvasId}
              AND r.status = 'pending'
              AND r.verify_job_id IS NULL
              AND r.requirements_json->>'eligibility' = 'waiting_evidence'
            ORDER BY r.created_at ASC, r.id ASC
            FOR UPDATE OF r`;
          return selectWaitingEvidenceBatch(rows, 10);
        });

        assert.equal(batch.length, 5, "硬上限必须钳制为 K <= 5");
        assert.deepEqual(
          batch.map((item) => item.finding_id),
          findingIds.slice(2, 7),
        );
        const trigger = buildWaitingEvidenceBatchTrigger(batch);
        assert.equal(trigger.kind, "verify_rework");
        assert.deepEqual(resolveVerifyFollowupMissingEvidence(trigger, findingIds[2]), ["independent_review"]);
        assert.deepEqual(resolveVerifyFollowupMissingEvidence(trigger, findingIds[3]), ["runtime_test"]);
      });

      // 5. dispatcher-graph-eligibility.ts：真 PG 批查询与单查等价覆盖（13 条 SQL 路径）
      await t.test("loadGraphEligibilityBatch 与 graphEligibilityReasonFromDb 真 PG 全路径一致性", async () => {
        const projectId = randomUUID();
        const canvasBusy = randomUUID();
        const canvasReports = randomUUID();
        const canvasFinished = randomUUID();
        const canvasVerify = randomUUID();

        await sql`INSERT INTO projects (id, name) VALUES (${projectId}::uuid, 'Graph Eligibility Project')`;
        await sql`
          INSERT INTO canvases (id, project_id, title) VALUES
            (${canvasBusy}, ${projectId}::uuid, 'Busy Canvas'),
            (${canvasReports}, ${projectId}::uuid, 'Reports Canvas'),
            (${canvasFinished}, ${projectId}::uuid, 'Finished Canvas'),
            (${canvasVerify}, ${projectId}::uuid, 'Verify Canvas')`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status) VALUES
            (${canvasBusy}, 'root', 'Busy Root', 'running'),
            (${canvasReports}, 'root', 'Reports Root', 'analysis_complete'),
            (${canvasFinished}, 'root', 'Finished Root', 'analysis_complete'),
            (${canvasVerify}, 'root', 'Verify Root', 'running')`;

        const activeAuditJob = randomUUID();
        const hubOlder = randomUUID();
        const hubNewer = randomUUID();
        const hubParallel = randomUUID();
        const hubFinished = randomUUID();
        const taskReportOlder = randomUUID();
        const taskReportNewer = randomUUID();
        const findingReportOlder = randomUUID();
        const findingReportNewer = randomUUID();
        const verifyOriginJob = randomUUID();
        const verifyFindingBlocked = randomUUID();
        const verifyFindingReady = randomUUID();
        const verifyJobBlocked = randomUUID();
        const verifyJobReady = randomUUID();

        const t0 = new Date("2026-12-24T02:00:00.000Z");
        const t1 = new Date("2026-12-24T02:00:10.000Z");

        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json, created_at) VALUES
            (${activeAuditJob}::uuid, ${projectId}::uuid, ${canvasBusy}, 'audit', 'running', '{}'::jsonb, '{}'::jsonb, ${t0}),
            (${hubOlder}::uuid, ${projectId}::uuid, ${canvasBusy}, 'hub_reason', 'pending', '{}'::jsonb, '{}'::jsonb, ${t0}),
            (${hubNewer}::uuid, ${projectId}::uuid, ${canvasBusy}, 'hub_reason', 'pending', '{}'::jsonb, '{}'::jsonb, ${t1}),
            (${hubParallel}::uuid, ${projectId}::uuid, ${canvasBusy}, 'hub_reason', 'pending',
             ${sql.json({ trigger: { kind: "human_message", parallel_dispatch: true } } as never)}, '{}'::jsonb, ${new Date("2026-12-24T01:59:50.000Z")}),
            (${hubFinished}::uuid, ${projectId}::uuid, ${canvasFinished}, 'hub_reason', 'pending', '{}'::jsonb, '{}'::jsonb, ${t0}),
            (${taskReportOlder}::uuid, ${projectId}::uuid, ${canvasReports}, 'report', 'pending',
             ${sql.json({ kind: "task_report" } as never)}, '{}'::jsonb, ${t0}),
            (${taskReportNewer}::uuid, ${projectId}::uuid, ${canvasReports}, 'report', 'pending',
             ${sql.json({ kind: "task_report" } as never)}, '{}'::jsonb, ${t1}),
            (${findingReportOlder}::uuid, ${projectId}::uuid, ${canvasReports}, 'report', 'pending',
             ${sql.json({ kind: "finding_report" } as never)}, '{}'::jsonb, ${t0}),
            (${findingReportNewer}::uuid, ${projectId}::uuid, ${canvasReports}, 'report', 'pending',
             ${sql.json({ kind: "finding_report" } as never)}, '{}'::jsonb, ${t1}),
            (${verifyOriginJob}::uuid, ${projectId}::uuid, ${canvasVerify}, 'audit', 'succeeded', '{}'::jsonb, '{}'::jsonb, ${t0})`;

        await sql`
          INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, verify_status) VALUES
            (${verifyFindingBlocked}::uuid, ${projectId}::uuid, ${verifyOriginJob}::uuid, 'fp-vb', 'Blocked Verify Finding', 'high', 'pending'),
            (${verifyFindingReady}::uuid, ${projectId}::uuid, ${verifyOriginJob}::uuid, 'fp-vr', 'Ready Verify Finding', 'high', 'pending')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json, created_at) VALUES
            (${verifyJobBlocked}::uuid, ${projectId}::uuid, ${canvasVerify}, ${verifyFindingBlocked}::uuid, 'verify_finding', 'pending', '{}'::jsonb, '{}'::jsonb, ${t0}),
            (${verifyJobReady}::uuid, ${projectId}::uuid, ${canvasVerify}, ${verifyFindingReady}::uuid, 'verify_finding', 'pending', '{}'::jsonb, '{}'::jsonb, ${t0})`;
        await sql`
          INSERT INTO finding_verification_rounds (finding_id, attempt, verify_job_id, status, requirements_json) VALUES
            (${verifyFindingBlocked}::uuid, 1, ${verifyJobBlocked}::uuid, 'pending', ${sql.json({ eligibility: "waiting_evidence" } as never)}),
            (${verifyFindingReady}::uuid, 1, ${verifyJobReady}::uuid, 'pending', ${sql.json({ eligibility: "eligible" } as never)})`;

        const candidateRows = await sql<Array<{
          id: string;
          project_id: string;
          canvas_id: string | null;
          type: string;
          finding_id: string | null;
          payload_json: unknown;
        }>>`
          SELECT id::text AS id, project_id::text AS project_id, canvas_id, type, finding_id::text AS finding_id, payload_json
          FROM jobs
          WHERE id = ANY(${[
            hubParallel,
            hubOlder,
            hubNewer,
            hubFinished,
            taskReportOlder,
            taskReportNewer,
            findingReportOlder,
            findingReportNewer,
            verifyJobBlocked,
            verifyJobReady,
          ]}::uuid[])`;

        const candidates = candidateRows.map((row) => ({
          ...row,
          agent_cli: null,
          credential_provider: null,
          credential_id: null,
          model: null,
          credential_metadata: null,
        }));
        const byId = new Map(candidates.map((row) => [row.id, row]));
        const batch = await loadGraphEligibilityBatch(sql, candidates);

        const expectedReasons: Array<[string, string | null]> = [
          // hubParallel 最早且被授权 parallel_dispatch，不受 activeAuditJob canvas_busy 阻塞
          [hubParallel, null],
          // hubOlder 晚于 hubParallel -> hub_pending_older
          [hubOlder, "hub_pending_older"],
          [hubNewer, "hub_pending_older"],
          [hubFinished, "root_finished"],
          [taskReportOlder, null],
          [taskReportNewer, "report_pending_older"],
          [findingReportOlder, null],
          [findingReportNewer, "report_pending_older"],
          [verifyJobBlocked, "waiting_evidence"],
          [verifyJobReady, null],
        ];

        for (const [jobId, expected] of expectedReasons) {
          const job = byId.get(jobId)!;
          const batched = await graphEligibilityReasonFromDb(sql, job, batch);
          const direct = await graphEligibilityReasonFromDb(sql, job);
          assert.equal(batched, expected, `batched mismatch for ${jobId}`);
          assert.equal(direct, expected, `direct mismatch for ${jobId}`);
        }

        // 将 hubParallel 改为 succeeded 后，hubOlder 暴露出普通 Hub 的 canvas_busy 门禁
        await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${hubParallel}::uuid`;
        const batchAfter = await loadGraphEligibilityBatch(sql, [byId.get(hubOlder)!]);
        assert.equal(await graphEligibilityReasonFromDb(sql, byId.get(hubOlder)!, batchAfter), "canvas_busy");
        assert.equal(await graphEligibilityReasonFromDb(sql, byId.get(hubOlder)!), "canvas_busy");
      });

      // 6. hub-platform-stop.ts & operator-verification.ts：真 PG 停机闭环 + JSONB null 损坏回归门禁
      await t.test("stopPlatformBlockedHubs 租约边界/回执耗尽停机 与 closeFindingInconclusive JSONB null 防护回归", async () => {
        const projectId = randomUUID();
        const canvasId = randomUUID();
        const hubJobId = randomUUID();
        const workerId = `worker-hrsql-${randomUUID().slice(0, 8)}`;
        const sandboxId = `sbx-stop-${randomUUID().slice(0, 8)}`;

        await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}::uuid, 'Platform Stop Project', '{"rules":{"hubEnabled":false}}'::jsonb)`;
        const { target, objective } = applyPlanObjectivePatch({
          title: "Platform Stop Canvas",
          target: {},
          patch: {
            expected_revision: null,
            goal: "验证平台停机闭环",
            completion: { mode: "all_tasks", description: "验证平台停机闭环收口条件", required_outputs: [] },
            budget: { max_tasks: 1, max_rounds: 1, max_no_progress_rounds: 1, max_parallel_tasks: 1 },
          },
        });
        const stoppedTarget = { ...target, plan_objective: { ...objective, status: "stopped" } };
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${canvasId}, ${projectId}::uuid, 'Platform Stop Canvas', ${sql.json(z.json().parse(stoppedTarget))})`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
          VALUES (${canvasId}, 'root', 'Platform Stop Root', 'running', '{}'::jsonb)`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, agent_snapshot_json)
          VALUES (${hubJobId}::uuid, ${projectId}::uuid, ${canvasId}, 'hub_reason', 'running', ${sandboxId}, '{"name":"hub_reason","role_kind":"hub"}'::jsonb)`;
        const hubAttempt = await createAttempt(sql, hubJobId);
        const hubAttemptId = String(hubAttempt.id);
        await updateAttemptResource(sql, hubAttemptId, { sandboxId, phase: "agent.ready" });
        await sql`
          INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvasId}, ${hubJobId}::uuid, 'job', 'Running Hub', 'running', '{}'::jsonb)`;
        await sql`
          INSERT INTO worker_nodes (id, endpoint, api_key_fingerprint, node_token_hash, node_token_prefix)
          VALUES (${workerId}, '127.0.0.1:18080', 'fp-1', 'hash-1', 'pref-1')`;

        // 租约归属另一 Job 时必须拒绝停机
        await sql`
          INSERT INTO worker_sandbox_leases (sandbox_id, worker_id, job_id, attempt_id)
          VALUES (${sandboxId}, ${workerId}, ${randomUUID()}, ${hubAttemptId})`;
        const skippedLease = await stopPlatformBlockedHubs({ db: sql });
        assert.equal(skippedLease.stoppedJobs.some((row) => row.id === hubJobId), false);

        // 修正租约归属后必须成功停机，并写入 platform_stop 与 reaper_terminal_closeout
        await sql`UPDATE worker_sandbox_leases SET job_id = ${hubJobId} WHERE sandbox_id = ${sandboxId}`;
        const stoppedPlan = await stopPlatformBlockedHubs({ db: sql });
        assert.equal(stoppedPlan.stoppedJobs.some((row) => row.id === hubJobId && row.error === "plan_objective_stopped"), true);
        const [stoppedHubRow] = await sql`SELECT status, error, payload_json FROM jobs WHERE id = ${hubJobId}::uuid`;
        assert.equal(stoppedHubRow.status, "failed");
        assert.equal(stoppedHubRow.error, "plan_objective_stopped");
        assert.equal(
          ((stoppedHubRow.payload_json as Record<string, unknown>).reaper_terminal_closeout as Record<string, unknown>)?.reason,
          "platform_stop",
        );

        // 另测 completion_repair_exhausted 路径
        const canvasRepair = randomUUID();
        const repairHubId = randomUUID();
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasRepair}, ${projectId}::uuid, 'Repair Exhausted Canvas')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status) VALUES (${canvasRepair}, 'root', 'Root', 'running')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${repairHubId}::uuid, ${projectId}::uuid, ${canvasRepair}, 'hub_reason', 'running', '{"name":"hub_reason","role_kind":"hub"}'::jsonb)`;
        const repairAttempt = await createAttempt(sql, repairHubId);
        const repairAttemptId = String(repairAttempt.id);
        await updateAttemptResource(sql, repairAttemptId, { phase: "agent.ready" });
        await sql`
          INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status)
          VALUES (${canvasRepair}, ${repairHubId}::uuid, 'job', 'Repair Hub', 'running')`;
        for (let i = 0; i < COMPLETION_REPAIR_LIMIT; i++) {
          const idem = randomUUID();
          const evId = completionReceiptId(repairHubId, idem);
          await sql`INSERT INTO event_dedup (event_id, job_id) VALUES (${evId}, ${repairHubId}::uuid)`;
          await sql`
            INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
            VALUES (
              ${repairHubId}::uuid, ${repairAttemptId}::uuid, ${evId}, ${i + 1}, 'control_receipt',
              ${sql.json({
                v: 1,
                operation: "mark_job_done",
                status: "rejected",
                idempotency_key: idem,
                proposal_revision: i,
                input_digest: controlInputDigest({ i }),
                snapshot_digest: controlInputDigest("snapshot"),
                attempt_id: repairAttemptId,
                result: { statusCode: 422, body: { accepted: false } },
                repair_token_limit: null,
              } as never)}
            )`;
        }
        const stoppedRepair = await stopPlatformBlockedHubs({ db: sql });
        assert.equal(
          stoppedRepair.stoppedJobs.some((row) => row.id === repairHubId && row.error === "completion_repair_exhausted"),
          true,
        );

        // operator-verification.ts：raw_json = {"verification_state": null} 回归测试（严防 JSONB null || object 变成数组！）
        const opCanvasId = randomUUID();
        const opSourceJobId = randomUUID();
        const opFindingId = randomUUID();
        const opFindingNodeId = randomUUID();
        const opBlockerNodeId = randomUUID();
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${opCanvasId}, ${projectId}::uuid, 'Operator Verify Canvas')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status) VALUES (${opCanvasId}, 'root', 'Root', 'running')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${opSourceJobId}::uuid, ${projectId}::uuid, ${opCanvasId}, 'audit', 'succeeded', '{}'::jsonb)`;
        await sql`
          INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status)
          VALUES (${opFindingNodeId}::uuid, ${opCanvasId}, 'finding', 'Null Verification State Finding', 'needs_human')`;
        await sql`
          INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, verify_status, raw_json)
          VALUES (
            ${opFindingId}::uuid, ${projectId}::uuid, ${opSourceJobId}::uuid, ${opFindingNodeId}::uuid,
            ${`fp-${opFindingId}`}, 'Null Verification State Finding', 'high', 'needs_human',
            '{"verification_state": null}'::jsonb
          )`;
        await sql`
          INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
          VALUES (
            ${opBlockerNodeId}::uuid, ${opCanvasId}, 'human', '验证阻塞', 'open',
            ${sql.json({ kind: "verification_blocker", finding_id: opFindingId } as never)}
          )`;

        let markLocked!: () => void;
        let releaseLock!: () => void;
        const lockedReady = new Promise<void>((resolve) => { markLocked = resolve; });
        const lockReleased = new Promise<void>((resolve) => { releaseLock = resolve; });
        const lockHolder = sql.begin(async (tx) => {
          await tx`SELECT id FROM canvases WHERE id = ${opCanvasId} FOR UPDATE`;
          await tx`SELECT id FROM findings WHERE id = ${opFindingId}::uuid FOR UPDATE`;
          markLocked();
          await lockReleased;
        });
        let snapshot: Awaited<ReturnType<typeof readFindingVerificationSnapshot>>;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          await lockedReady;
          snapshot = await Promise.race([
            readFindingVerificationSnapshot(opFindingId),
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => reject(new Error("readFindingVerificationSnapshot blocked by FOR UPDATE locks")), 2000);
            }),
          ]);
        } finally {
          if (timeoutId !== undefined) clearTimeout(timeoutId);
          releaseLock();
          await lockHolder;
        }
        assert.ok(snapshot?.control);
        assert.equal(snapshot.control.verify_status, "needs_human");

        const fakeReq = {
          id: randomUUID(),
          ip: "127.0.0.1",
          headers: { "user-agent": "high-risk-sql-integration" },
          actor: {
            type: "api_token",
            id: "tok-op-1",
            name: "operator-tester",
            projectId,
            scopes: ["findings:read", "findings:write"],
          },
        } as unknown as FastifyRequest;
        const mutationId = randomUUID();
        const closed = await closeFindingInconclusive(fakeReq, opFindingId, {
          verify_status: "inconclusive",
          reason: "测试设备离线，人工结案为无定论",
          mutation_id: mutationId,
          expected: snapshot.control,
        });
        assert.equal(closed.status, 200);

        const [afterOpFinding] = await sql<{
          verify_status: string;
          vs_type: string;
          raw_json: { verification_state?: { eligibility?: string; operator_round_id?: string } };
        }[]>`
          SELECT verify_status, jsonb_typeof(raw_json->'verification_state') AS vs_type, raw_json
          FROM findings WHERE id = ${opFindingId}::uuid`;
        assert.equal(afterOpFinding.verify_status, "inconclusive");
        assert.equal(afterOpFinding.vs_type, "object", "JSONB null 不得被拼接成数组");
        assert.equal(afterOpFinding.raw_json.verification_state?.eligibility, "inconclusive");
        assert.equal(afterOpFinding.raw_json.verification_state?.operator_round_id, (closed.body as { round_id: string }).round_id);

        const [afterBlocker] = await sql`SELECT status FROM canvas_nodes WHERE id = ${opBlockerNodeId}::uuid`;
        assert.equal(afterBlocker.status, "closed");

        // 同 mutation_id 幂等重试返回 200，不同 reason 返回 409 FINDING_MUTATION_CONFLICT
        const replay = await closeFindingInconclusive(fakeReq, opFindingId, {
          verify_status: "inconclusive",
          reason: "测试设备离线，人工结案为无定论",
          mutation_id: mutationId,
          expected: snapshot.control,
        });
        assert.equal(replay.status, 200);
        assert.deepEqual(replay.body, closed.body);

        const conflictRes = await closeFindingInconclusive(fakeReq, opFindingId, {
          verify_status: "inconclusive",
          reason: "不同的理由应触发幂等冲突",
          mutation_id: mutationId,
          expected: snapshot.control,
        });
        assert.equal(conflictRes.status, 409);
        assert.equal((conflictRes.body as { error_code: string }).error_code, "FINDING_MUTATION_CONFLICT");
      });

      // 7. summary-store.ts：4 项真实生产 Bug 的真 PG 回归覆盖
      await t.test("readDeliverySummary 真 PG 回归：platform.claims_pause/resume 审计窗口、outcome_json.reason、批次去空白与可空 severity", async () => {
        const projectId = randomUUID();
        const canvasPausedWindow = randomUUID();
        const canvasCircuitFail = randomUUID();
        const canvasNullSeverity = randomUUID();
        const jobPaused = randomUUID();
        const jobCircuit = randomUUID();
        const jobNullSev = randomUUID();

        await sql`INSERT INTO projects (id, name) VALUES (${projectId}::uuid, 'Delivery Summary Regression Project')`;
        const batchContract = makeDeliveryContract("2026-W52");
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json) VALUES
            (${canvasPausedWindow}, ${projectId}::uuid, '受全局暂停窗口影响任务', ${sql.json({ task_contract: batchContract } as never)}),
            (${canvasCircuitFail}, ${projectId}::uuid, '沙箱熔断仅写中文 error 任务', ${sql.json({ task_contract: batchContract } as never)}),
            (${canvasNullSeverity}, ${projectId}::uuid, '可空 severity Finding 任务', '{}'::jsonb)`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status) VALUES
            (${canvasPausedWindow}, 'root', 'Root 1', 'running'),
            (${canvasCircuitFail}, 'root', 'Root 2', 'running'),
            (${canvasNullSeverity}, 'root', 'Root 3', 'succeeded')`;

        // 真实 platform-claims/routes.ts 写入的审计动作名：platform.claims_pause / platform.claims_resume
        await sql`
          INSERT INTO audit_logs (actor_type, actor_id, action, at) VALUES
            ('api_token', 'admin', 'platform.claims_pause', now() - interval '20 minutes'),
            ('api_token', 'admin', 'platform.claims_resume', now() - interval '5 minutes')`;

        // 暂停期间存在且恢复后未推进的失败作业
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, error, created_at, finished_at, agent_snapshot_json)
          VALUES (
            ${jobPaused}::uuid, ${projectId}::uuid, ${canvasPausedWindow},
            'audit', 'failed', '暂停期间滞留失败', now() - interval '15 minutes', now() - interval '10 minutes', '{}'::jsonb
          )`;

        // jobs.error 仅中文，真实失败码仅在 job_attempts.outcome_json.reason 中
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, error, created_at, finished_at, agent_snapshot_json)
          VALUES (
            ${jobCircuit}::uuid, ${projectId}::uuid, ${canvasCircuitFail},
            'audit', 'failed', '沙箱启动失败', now() - interval '2 minutes', now() - interval '1 minute', '{}'::jsonb
          )`;
        await sql`
          INSERT INTO job_attempts (job_id, attempt_no, status, phase, outcome_json, finished_at)
          VALUES (
            ${jobCircuit}::uuid, 1, 'failed', 'terminal',
            ${sql.json({ reason: "opensandbox_create_circuit_open" } as never)}, now() - interval '1 minute'
          )`;

        // severity 为 NULL 的已确认 Finding
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${jobNullSev}::uuid, ${projectId}::uuid, ${canvasNullSeverity}, 'audit', 'succeeded', '{}'::jsonb)`;
        await sql`
          INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status)
          VALUES (${projectId}::uuid, ${jobNullSev}::uuid, 'fp-null-sev', '无严重度已确认发现', NULL, 'confirmed')`;

        const fullRes = await readDeliverySummary(sql, {
          actorProjectId: null,
          requestedProjectId: projectId,
          actorPermissions: {
            canReadProjects: true,
            canReadAssets: true,
            canReadFindings: true,
            canReadPlatformClaims: true,
            canReadPlatformAdmin: true,
          },
        });
        assert.equal(fullRes.ok, true);
        if (!fullRes.ok) throw new Error("unreachable");

        // 1) platform.claims_pause/resume 恢复窗口必须被识别
        const claimsGroup = fullRes.summary.shared_blockers.find((g) => g.cause_code === "platform_claims_paused");
        assert.ok(claimsGroup, "必须识别 platform.claims_pause/resume 审计日志对应的恢复窗口");
        assert.equal(claimsGroup.platform_status, "recovered");
        assert.equal(
          claimsGroup.still_blocked_tasks.some((task) => task.canvas_id === canvasPausedWindow),
          true,
        );

        // 2) job_attempts.outcome_json->>'reason' 必须被识别为 opensandbox_create_circuit_open
        const circuitGroup = fullRes.summary.shared_blockers.find((g) => g.cause_code === "opensandbox_create_circuit_open");
        assert.ok(circuitGroup, "必须从 job_attempts.outcome_json.reason 识别沙箱创建熔断");
        assert.equal(
          circuitGroup.still_blocked_tasks.some((task) => task.canvas_id === canvasCircuitFail),
          true,
        );

        // 3) severity=NULL 的 confirmed Finding 渲染不得出现 "null"
        const nullSevItem = fullRes.summary.items.find((item) => item.canvas_id === canvasNullSeverity);
        assert.ok(nullSevItem);
        assert.equal(nullSevItem.delivery_verdict, "accepted");
        const findingSource = nullSevItem.verdict_sources.find((s) => s.kind === "finding_verify");
        assert.ok(findingSource);
        assert.equal(findingSource.label.includes("null"), false);
        assert.match(findingSource.label, /unscored/);

        // 4) 带首尾空格的 deliveryBatch 筛选参数必须与 SQL 口径一致返回匹配任务
        const trimmedBatchRes = await readDeliverySummary(sql, {
          actorProjectId: null,
          requestedProjectId: projectId,
          deliveryBatch: "  2026-W52  ",
          actorPermissions: {
            canReadProjects: true,
            canReadAssets: true,
            canReadFindings: true,
            canReadPlatformClaims: false,
            canReadPlatformAdmin: false,
          },
        });
        assert.equal(trimmedBatchRes.ok, true);
        if (!trimmedBatchRes.ok) throw new Error("unreachable");
        assert.equal(trimmedBatchRes.summary.scope.delivery_batch, "2026-W52");
        assert.equal(trimmedBatchRes.summary.items.length, 2);
      });
    } finally {
      if (endSql) {
        await endSql().catch((error: unknown) => {
          console.warn("[high-risk-sql-paths.integration.test] sql.end failed", error);
        });
      }
      if (databaseCreated) {
        await admin.unsafe(`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`).catch((error: unknown) => {
          console.warn("[high-risk-sql-paths.integration.test] terminate backend failed", error);
        });
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`).catch((error: unknown) => {
          console.warn("[high-risk-sql-paths.integration.test] drop database failed", error);
        });
      }
      await admin.end({ timeout: 5 }).catch((error: unknown) => {
        console.warn("[high-risk-sql-paths.integration.test] admin.end failed", error);
      });
      await rm(blobDir, { recursive: true, force: true }).catch((error: unknown) => {
        console.warn("[high-risk-sql-paths.integration.test] rm blobDir failed", error);
      });
    }
  });
}

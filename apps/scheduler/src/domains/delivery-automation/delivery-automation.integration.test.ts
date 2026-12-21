import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveTaskGoalCriteria, normalizeTaskContract, type DeliverySummaryResponse } from "@deepsonar/shared-types";
import { taskContractDigest } from "../../task-outcome-snapshot.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

function makeReadOnlyContract(delivery?: {
  delivery_batch?: string;
  object_key?: string;
  target_asset_id?: string;
  target_version?: string;
  check_item_key?: string;
}) {
  return normalizeTaskContract({
    schema_version: 1,
    template_id: "whitebox",
    template_version: 1,
    objective: "按本期基线执行只读交付核对",
    targets: ["project-release-spec"],
    ...(delivery ? { delivery } : {}),
    scope: ["只读基线核对"],
    exclusions: [],
    acceptance: ["核对指定基线版本并保留可追溯证据"],
    evidence: ["共享资产版本引用与独立评审"],
    stop_conditions: ["遇到权限不足或前置缺失停止"],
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
  test("#1689 delivery automation SQL/HTTP integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("#1689 Phase 1 & Phase 2：服务端触发防重、同事务回滚、循环阻断、基线五态与项目权限隔离", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_da_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "delivery-automation-"));
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      process.env.BLOB_DIR = blobDir;

      const [
        { default: Fastify },
        { default: websocket },
        { migrate, sql },
        { registerRoutes },
        { generateToken },
        { ingestEvent },
        { freezeGoalReviewAssignment },
        sharedAssets,
        automation,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../auth.js"),
        import("../../core.js"),
        import("../../task-goal-review-source.js"),
        import("../shared-assets/application.js"),
        import("./index.js"),
      ]);

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      // Seed Project A & Project B + global admin token + Project-B-scoped api_token.
      const projectA = randomUUID();
      const projectB = randomUUID();
      await sql`
        INSERT INTO projects (id, name) VALUES
          (${projectA}, 'Project Alpha Delivery'),
          (${projectB}, 'Project Beta Delivery')`;

      const globalTok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('global-admin', NULL, ${globalTok.prefix}, ${globalTok.hash}, ${["admin", "tasks:read", "tasks:write", "assets:read", "assets:write"]})`;
      const globalHeaders = { authorization: `Bearer ${globalTok.plaintext}` };

      const projBTok = generateToken();
      const [projBTokenRow] = await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('project-b-only', ${projectB}, ${projBTok.prefix}, ${projBTok.hash}, ${["tasks:read"]})
        RETURNING id`;
      const projBHeaders = { authorization: `Bearer ${projBTok.plaintext}` };

      // -----------------------------------------------------------------------
      // 1. Schedule rule + misfire no-burst + concurrency/restart dedup
      // -----------------------------------------------------------------------
      const createSchedRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules`,
        headers: globalHeaders,
        payload: {
          name: "周一基线例行核对",
          trigger_kind: "schedule",
          cron_expr: "0 9 * * 1",
          timezone: "Asia/Shanghai",
          misfire_grace_seconds: 300,
          work_dedupe_mode: "shared_delivery_unit",
          template: {
            title_template: "周一核对 {{delivery_batch}} {{object_key}} {{target_version}}",
            content_template: "按周期执行只读基线核对",
            allow_egress: false,
            task_contract: makeReadOnlyContract(),
            delivery_defaults: {
              delivery_batch_mode: "static",
              delivery_batch: "2026-W51",
              object_key: "release/spec.md",
              target_version: "v2",
              check_item_key: "sec-check",
            },
          },
        },
      });
      assert.equal(createSchedRes.statusCode, 201, createSchedRes.payload);
      const schedRule = createSchedRes.json() as { id: string };

      // Simulate downtime across 2 Mondays (2026-12-14 01:00Z missed, 2026-12-21 01:00Z within 300s grace at 01:02Z).
      await sql`
        UPDATE project_automation_rules
        SET last_evaluated_slot_at = '2026-12-13T00:00:00Z',
            next_fire_at = '2026-12-14T01:00:00Z'
        WHERE id = ${schedRule.id}::uuid`;

      const sweep1 = await automation.sweepDueScheduleRules(sql, new Date("2026-12-21T01:02:00Z"));
      assert.equal(sweep1.createdCount, 1);
      assert.equal(sweep1.missedCount, 1, "历史过期周期必须记为 missed_slot 而非集中补发");

      const [schedRuleRow] = await sql`SELECT * FROM project_automation_rules WHERE id = ${schedRule.id}::uuid`;
      // Duplicate evaluation of the exact same slot must deduplicate cleanly.
      const dupSlotRes = await automation.evaluateAndDispatchRule(sql, schedRuleRow as never, {
        triggerKind: "schedule",
        triggeredBy: "scheduler",
        scheduleSlot: new Date("2026-12-21T01:00:00Z"),
        now: new Date("2026-12-21T01:02:00Z"),
      });
      assert.equal(dupSlotRes.receipt.outcome, "deduplicated");
      assert.equal(dupSlotRes.receipt.reason_code, "duplicate_schedule_slot");
      assert.ok(dupSlotRes.canvasId);
      assert.ok(dupSlotRes.jobId);
      const sharedCanvasId = dupSlotRes.canvasId!;
      const sharedJobId = dupSlotRes.jobId!;

      // -----------------------------------------------------------------------
      // 2. Cross-rule shared delivery unit dedup (Comment 3 #1 Scenario 1)
      // -----------------------------------------------------------------------
      const createEvtSharedRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules`,
        headers: globalHeaders,
        payload: {
          name: "材料到齐事件核对（同交付单元去重）",
          trigger_kind: "event",
          event_type: "shared_asset.version_published",
          event_filter: { object_key: "release/spec.md" },
          work_dedupe_mode: "shared_delivery_unit",
          template: {
            title_template: "事件核对 {{delivery_batch}} {{object_key}} {{target_version}}",
            content_template: "材料到齐后触发核对",
            allow_egress: false,
            task_contract: makeReadOnlyContract(),
            delivery_defaults: {
              delivery_batch_mode: "static",
              delivery_batch: "2026-W51",
              object_key: "release/spec.md",
              check_item_key: "sec-check",
            },
          },
        },
      });
      assert.equal(createEvtSharedRes.statusCode, 201, createEvtSharedRes.payload);
      const evtSharedRule = createEvtSharedRes.json() as { id: string };

      // Upload release/spec.md v1 then v2 -> triggers shared_asset.version_published events.
      const assetA = await sharedAssets.createSharedAsset({
        scope: "project",
        projectId: projectA,
        key: "release/spec.md",
        bytes: Buffer.from("spec v1 content"),
        contentType: "text/markdown",
        origin: "human",
        actor: "operator",
      });
      const assetAv2 = await sharedAssets.updateSharedAsset({
        id: String(assetA.id),
        expectedVersion: 1,
        expectedMetadataEtag: String(assetA.metadata_etag),
        content: "spec v2 content",
        contentType: "text/markdown",
        actor: "operator",
      });
      await automation.sweepPendingAutomationEvents(sql);

      // For v2, evtSharedRule MUST deduplicate to schedRule's exact same Canvas & entry Job!
      const [evtV2Receipt] = await sql`
        SELECT * FROM project_automation_receipts
        WHERE rule_id = ${evtSharedRule.id}::uuid AND target_version = 'v2'
        ORDER BY created_at DESC LIMIT 1`;
      assert.ok(evtV2Receipt, "事件规则应产生 v2 回执");
      assert.equal(evtV2Receipt.outcome, "deduplicated");
      assert.equal(evtV2Receipt.reason_code, "duplicate_shared_delivery_unit");
      assert.equal(evtV2Receipt.canvas_id, sharedCanvasId);
      assert.equal(evtV2Receipt.job_id, sharedJobId);

      // -----------------------------------------------------------------------
      // 3. Missing material skipped -> material arrives -> creates ONCE (Comment 3 #1 Scenario 2)
      // -----------------------------------------------------------------------
      const createMatRuleRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules`,
        headers: globalHeaders,
        payload: {
          name: "缺材料等待补齐再建单",
          trigger_kind: "event",
          event_type: "shared_asset.version_published",
          event_filter: { object_key: "release/bundle.md" },
          precondition: { kind: "required_shared_assets", logical_keys: ["release/prereq.json"], asset_ids: [] },
          template: {
            title_template: "材料就绪核对 {{object_key}} {{target_version}}",
            content_template: "等待前置材料补齐后建单",
            allow_egress: false,
            task_contract: makeReadOnlyContract(),
            delivery_defaults: {
              delivery_batch_mode: "static",
              delivery_batch: "2026-W51",
              check_item_key: "bundle-check",
            },
          },
        },
      });
      assert.equal(createMatRuleRes.statusCode, 201, createMatRuleRes.payload);
      const matRule = createMatRuleRes.json() as { id: string };

      await sharedAssets.createSharedAsset({
        scope: "project",
        projectId: projectA,
        key: "release/bundle.md",
        bytes: Buffer.from("bundle v1"),
        contentType: "text/markdown",
        origin: "human",
        actor: "operator",
      });
      await automation.sweepPendingAutomationEvents(sql);

      const skippedReceipts = await sql`
        SELECT * FROM project_automation_receipts WHERE rule_id = ${matRule.id}::uuid`;
      assert.equal(skippedReceipts.length, 1);
      assert.equal(skippedReceipts[0].outcome, "skipped");
      assert.equal(skippedReceipts[0].reason_code, "precondition_material_missing");
      assert.equal(skippedReceipts[0].canvas_id, null);

      // Now publish missing prerequisite -> skipped receipt did NOT lock creation; creates ONCE!
      await sharedAssets.createSharedAsset({
        scope: "project",
        projectId: projectA,
        key: "release/prereq.json",
        bytes: Buffer.from('{"ready":true}'),
        contentType: "application/json",
        origin: "human",
        actor: "operator",
      });
      await automation.sweepPendingAutomationEvents(sql);

      const matCreated = await sql`
        SELECT * FROM project_automation_receipts
        WHERE rule_id = ${matRule.id}::uuid AND outcome = 'created'`;
      assert.equal(matCreated.length, 1, "缺材料补齐后应仅建单一次");
      assert.ok(matCreated[0].canvas_id);

      // -----------------------------------------------------------------------
      // 4. External probe timeout outside tx (fail closed) + Single-tx rollback fault injection + Manual override lost-ack
      // -----------------------------------------------------------------------
      const createProbeRuleRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules`,
        headers: globalHeaders,
        payload: {
          name: "外部探针与原子回滚校验",
          trigger_kind: "event",
          event_type: "project_task.blocked",
          precondition: { kind: "external_probe", probe_key: "ci.ready", timeout_ms: 500 },
          template: {
            title_template: "探针核对 {{target_version}}",
            content_template: "外部探针就绪后建单",
            allow_egress: false,
            task_contract: makeReadOnlyContract(),
          },
        },
      });
      assert.equal(createProbeRuleRes.statusCode, 201);
      const probeRule = createProbeRuleRes.json() as { id: string };
      const [probeRuleRow] = await sql`SELECT * FROM project_automation_rules WHERE id = ${probeRule.id}::uuid`;

      const timeoutRes = await automation.evaluateAndDispatchRule(
        sql,
        probeRuleRow as never,
        { triggerKind: "event", triggeredBy: "scheduler", sourceEventKey: "probe-timeout-1" },
        {
          externalProbe: async () => ({
            ok: false,
            reasonCode: "precondition_probe_timeout",
            detail: "simulated external probe timeout",
          }),
        },
      );
      assert.equal(timeoutRes.receipt.outcome, "skipped");
      assert.equal(timeoutRes.receipt.reason_code, "precondition_probe_timeout");
      assert.equal(timeoutRes.canvasId, null);

      // Fault injection: throw RIGHT AFTER canvas insert and BEFORE entry job insert (Comment 3 #3)!
      const [beforeCount] = await sql`SELECT COUNT(*)::int AS cnt FROM canvases WHERE project_id = ${projectA}::uuid`;
      let injectedCanvasId: string | null = null;
      await assert.rejects(
        () => automation.evaluateAndDispatchRule(
          sql,
          probeRuleRow as never,
          { triggerKind: "event", triggeredBy: "scheduler", sourceEventKey: "fault-inject-1" },
          {
            externalProbe: async () => ({ ok: true }),
            afterCanvasCreated: (cid) => {
              injectedCanvasId = cid;
              throw new Error("INJECTED_JOB_INSERT_FAILURE");
            },
          },
        ),
        /INJECTED_JOB_INSERT_FAILURE/,
      );
      assert.ok(injectedCanvasId, "故障注入钩子应已触发");
      const [afterCount] = await sql`SELECT COUNT(*)::int AS cnt FROM canvases WHERE project_id = ${projectA}::uuid`;
      assert.equal(afterCount.cnt, beforeCount.cnt, "画布后抛错必须整事务回滚，不留孤立画布");
      const orphanCanvas = await sql`SELECT id FROM canvases WHERE id = ${injectedCanvasId!}`;
      assert.equal(orphanCanvas.length, 0);
      const faultReceipts = await sql`
        SELECT outcome FROM project_automation_receipts
        WHERE rule_id = ${probeRule.id}::uuid AND source_event_key = 'fault-inject-1'`;
      assert.deepEqual(faultReceipts.map((r) => r.outcome), ["failed"]);

      // Manual override rerun + lost-ack replay with client_override_key (Comment 1 #2 & Comment 3 #3).
      const manual1 = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules/${schedRule.id}/trigger`,
        headers: globalHeaders,
        payload: {
          reason: "平台瞬态故障后人工显式放行重跑",
          client_override_key: "override-ack-1",
          target_version: "v2",
        },
      });
      assert.equal(manual1.statusCode, 201, manual1.payload);
      const manual1Body = manual1.json() as { receipt: { manual_override_seq: number; id: string }; canvas_id: string; job_id: string; idempotent_replay: boolean };
      assert.equal(manual1Body.receipt.manual_override_seq, 1);
      assert.equal(manual1Body.idempotent_replay, false);
      assert.notEqual(manual1Body.canvas_id, sharedCanvasId);

      // Re-sending the exact same client_override_key (lost ack recovery) returns the EXACT same canvas/job!
      const manual1Replay = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules/${schedRule.id}/trigger`,
        headers: globalHeaders,
        payload: {
          reason: "平台瞬态故障后人工显式放行重跑",
          client_override_key: "override-ack-1",
          target_version: "v2",
        },
      });
      assert.equal(manual1Replay.statusCode, 200, manual1Replay.payload);
      const replayBody = manual1Replay.json() as { canvas_id: string; job_id: string; idempotent_replay: boolean };
      assert.equal(replayBody.idempotent_replay, true);
      assert.equal(replayBody.canvas_id, manual1Body.canvas_id);
      assert.equal(replayBody.job_id, manual1Body.job_id);

      // -----------------------------------------------------------------------
      // 5. Mutual cycle rules A <-> B stop deterministically (Comment 3 #2)
      // -----------------------------------------------------------------------
      const ruleARes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules`,
        headers: globalHeaders,
        payload: {
          name: "循环验证规则 A",
          trigger_kind: "event",
          event_type: "project_task.converged",
          allow_automation_chain: true,
          max_chain_depth: 5,
          template: {
            title_template: "规则 A 派生任务",
            content_template: "核对周报",
            allow_egress: false,
            task_contract: makeReadOnlyContract(),
          },
        },
      });
      const ruleBRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/automation-rules`,
        headers: globalHeaders,
        payload: {
          name: "循环验证规则 B",
          trigger_kind: "event",
          event_type: "project_task.converged",
          allow_automation_chain: true,
          max_chain_depth: 5,
          template: {
            title_template: "规则 B 派生任务",
            content_template: "重生成周报",
            allow_egress: false,
            task_contract: makeReadOnlyContract(),
          },
        },
      });
      assert.equal(ruleARes.statusCode, 201);
      assert.equal(ruleBRes.statusCode, 201);
      const ruleA = ruleARes.json() as { id: string };
      const ruleB = ruleBRes.json() as { id: string };
      const [ruleARow] = await sql`SELECT * FROM project_automation_rules WHERE id = ${ruleA.id}::uuid`;
      const [ruleBRow] = await sql`SELECT * FROM project_automation_rules WHERE id = ${ruleB.id}::uuid`;

      const stepA = await automation.evaluateAndDispatchRule(sql, ruleARow as never, {
        triggerKind: "event",
        triggeredBy: "scheduler",
        sourceEventKey: "cycle-seed-1",
      });
      assert.equal(stepA.receipt.outcome, "created");

      const originFromA = await automation.readCausalOriginForCanvas(sql, stepA.canvasId);
      const stepB = await automation.evaluateAndDispatchRule(sql, ruleBRow as never, {
        triggerKind: "event",
        triggeredBy: "scheduler",
        sourceEventKey: "cycle-hop-b",
        causalOrigin: originFromA,
      });
      assert.equal(stepB.receipt.outcome, "created");

      // Hop back to Rule A MUST be blocked by automation_cycle_detected!
      const originFromB = await automation.readCausalOriginForCanvas(sql, stepB.canvasId);
      const cycleBackA = await automation.evaluateAndDispatchRule(sql, ruleARow as never, {
        triggerKind: "event",
        triggeredBy: "scheduler",
        sourceEventKey: "cycle-hop-a-again",
        causalOrigin: originFromB,
      });
      assert.equal(cycleBackA.receipt.outcome, "blocked");
      assert.equal(cycleBackA.receipt.reason_code, "automation_cycle_detected");
      assert.equal(cycleBackA.canvasId, null);

      // -----------------------------------------------------------------------
      // 6. Phase 2: Read-only delivery summary, baseline v2 vs catalog v3,
      //    object_mismatch (B/v2 vs A/v2), project-scope isolation & token revocation
      // -----------------------------------------------------------------------
      // Advance spec.md catalog to v3!
      await sharedAssets.updateSharedAsset({
        id: String(assetA.id),
        expectedVersion: 2,
        expectedMetadataEtag: String(assetAv2.metadata_etag),
        content: "spec v3 newer catalog content",
        contentType: "text/markdown",
        actor: "operator",
      });
      // Create asset B (other.md) up to v2!
      const assetB = await sharedAssets.createSharedAsset({
        scope: "project",
        projectId: projectA,
        key: "release/other.md",
        bytes: Buffer.from("other v1"),
        contentType: "text/markdown",
        origin: "human",
        actor: "operator",
      });
      const assetBv2 = await sharedAssets.updateSharedAsset({
        id: String(assetB.id),
        expectedVersion: 1,
        expectedMetadataEtag: String(assetB.metadata_etag),
        content: "other v2",
        contentType: "text/markdown",
        actor: "operator",
      });

      const assetAId = String(assetA.id);
      const assetBId = String(assetB.id);
      const [verA1] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetAId}::uuid AND version = 1`;
      const [verA2] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetAId}::uuid AND version = 2`;
      const [verA3] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetAId}::uuid AND version = 3`;
      const [verB2] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetBId}::uuid AND version = 2`;

      const fixtureProtocol = {
        mode: "hybrid",
        default_profile: "general",
        allowed_profiles: ["general", "security.vulnerability"],
        scoring: {
          default_standard: "CVSS",
          default_version: "3.1",
          accepted_versions: ["3.1", "4.0"],
          require_scoring_for_profiles: [],
        },
        display_name: "fixture",
        source: "task",
      };

      const createSyntheticTask = async (opts: {
        projectId: string;
        title: string;
        delivery?: { delivery_batch?: string; object_key?: string; target_asset_id?: string; target_version?: string; check_item_key?: string };
        legacyBaseline?: string;
        goalReviewed?: boolean;
        declaredResultBaseline?: string;
        findingVerifyStatus?: "confirmed" | "needs_human";
        mountedVersion?: { versionId: string; sha256: string; mountPath: string; alsoOnReviewer?: boolean };
        extraFailedJobMount?: { versionId: string; sha256: string; mountPath: string };
        extraOldContractFindingReport?: { versionId: string; sha256: string; bytes: number; version: number; filename: string };
        citedTaskReport?: {
          versionId: string;
          sha256: string;
          bytes: number;
          version: number;
          filename: string;
          summaryJson?: Record<string, unknown> | ((ctx: { contractDigest: string | null; criteriaCount: number }) => Record<string, unknown>);
          createdAt?: string;
        };
        citedFindingReport?: {
          versionId: string;
          sha256: string;
          bytes: number;
          version: number;
          filename: string;
          summaryJson?: Record<string, unknown> | ((ctx: { findingId: string; fingerprint: string; contractDigest: string | null }) => Record<string, unknown>);
          createdAt?: string;
        };
        jobStatus?: string;
      }) => {
        const cid = randomUUID();
        const jid = randomUUID();
        const contract = opts.delivery || opts.legacyBaseline
          ? normalizeTaskContract({
              ...makeReadOnlyContract(opts.delivery),
              ...(opts.legacyBaseline ? { baseline: opts.legacyBaseline } : {}),
            })
          : null;
        const contractDigest = contract ? taskContractDigest(contract) : null;
        const criteriaIds = contract ? deriveTaskGoalCriteria(contract).map((c) => c.id) : [];
        const baseSnapshot = {
          name: "audit",
          role_kind: "role",
          ...(contract ? { task_contract: contract } : {}),
          platform_tools: ["emit_fact", "emit_finding", "mark_job_done"],
          network_policy: { allow_egress: false },
        };
        const target = contract
          ? { title: opts.title, task_contract: contract, effective_finding_protocol: fixtureProtocol, network_policy: { allow_egress: false } }
          : { title: opts.title };
        await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${cid}, ${opts.projectId}::uuid, ${opts.title}, ${sql.json(target as never)})`;
        await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json) VALUES (${cid}, 'root', ${opts.title}, 'succeeded', '{}'::jsonb)`;

        let findingId: string | null = null;
        let findingFp = `fp-${cid}`;
        let reviewerJobId: string | null = null;
        let failedJobId: string | null = null;

        if (opts.goalReviewed && contract && contractDigest) {
          // Run the REAL cryptographic independent goal_review pipeline (maker -> finding -> freezeGoalReviewAssignment -> reviewer evidence -> goal_review).
          const makerAttemptId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
            VALUES (${jid}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'running', ${sql.json(baseSnapshot as never)}, '{}'::jsonb)`;
          await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
            VALUES (${makerAttemptId}::uuid, ${jid}::uuid, 1, 'active', 'agent.ready')`;
          await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status)
            VALUES (${cid}, ${jid}::uuid, 'intent', 'maker fixture', 'running')`;

          const obsEventId = randomUUID();
          await ingestEvent(jid, {
            v: 1,
            event_id: obsEventId,
            type: "fact",
            payload: {
              title: "Observed delivery baseline fixture",
              description: "The delivery baseline fixture returned the measured behavior recorded by this isolated test.",
            },
          } as never);
          const [obsRow] = await sql`SELECT node_id FROM artifacts WHERE source_event_id = ${obsEventId} AND job_id = ${jid}::uuid`;
          assert.ok(obsRow?.node_id);
          const obsFactId = String(obsRow.node_id);

          const claim = {
            schema_version: 1,
            task_contract_sha256: contractDigest,
            target: "project-release-spec",
            ...(contract.baseline ? { baseline: contract.baseline } : {}),
            evidence_refs: [obsFactId],
            criterion_assessments: criteriaIds.map((criterion_id) => ({
              criterion_id,
              result: "matches",
              evidence_refs: [obsFactId],
            })),
          };
          await ingestEvent(jid, {
            v: 1,
            event_id: randomUUID(),
            type: "finding",
            payload: {
              title: `Secret Finding ${cid}`,
              summary: "The delivery baseline fixture returned a measurable verified finding in this isolated integration test.",
              profile: "general",
              outcome_claim: claim,
            },
          } as never);
          await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${makerAttemptId}::uuid`;
          await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${jid}::uuid`;
          await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE job_id = ${jid}::uuid AND node_type = 'intent'`;

          const [fRow] = await sql<{ id: string; artifact_id: string; fingerprint: string }[]>`
            SELECT id::text AS id, artifact_id::text AS artifact_id, fingerprint FROM findings WHERE job_id = ${jid}::uuid`;
          assert.ok(fRow);
          findingId = fRow.id;
          findingFp = fRow.fingerprint;
          await sql`UPDATE findings SET verify_status = 'confirmed' WHERE id = ${findingId}::uuid`;

          const reviewRequest = {
            schema_version: 1 as const,
            finding_id: findingId,
            candidate_artifact_id: fRow.artifact_id,
            task_contract_sha256: contractDigest,
            criterion_ids: criteriaIds,
          };
          const frozenReviewer = await freezeGoalReviewAssignment(sql, opts.projectId, cid, baseSnapshot, reviewRequest);
          reviewerJobId = randomUUID();
          const revAttemptId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
            VALUES (${reviewerJobId}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'running', ${sql.json(frozenReviewer as never)}, '{}'::jsonb)`;
          await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
            VALUES (${revAttemptId}::uuid, ${reviewerJobId}::uuid, 1, 'active', 'agent.ready')`;
          await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status)
            VALUES (${cid}, ${reviewerJobId}::uuid, 'intent', 'reviewer fixture', 'running')`;

          const relative = `attempts/${revAttemptId}/result.txt`;
          const bytes = Buffer.from("independent delivery review retained output: all criteria satisfied\n");
          const hash = createHash("sha256").update(bytes).digest("hex");
          const dir = path.join(blobDir, "jobs", reviewerJobId);
          const file = path.join(dir, relative);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, bytes);
          await writeFile(
            path.join(dir, "manifest.json"),
            JSON.stringify({ v: 1, job_id: reviewerJobId, finalized_at: new Date().toISOString(), files: [{ path: relative, bytes: bytes.length, sha256: hash }] }),
          );

          const proofEventId = randomUUID();
          await ingestEvent(reviewerJobId, {
            v: 1,
            event_id: proofEventId,
            type: "fact",
            payload: {
              title: "Independent delivery review observation",
              description: "Independent reviewer observed and retained the full delivery output in this isolated test.",
              artifact: {
                evidence: [{ kind: "runtime.result", statement: "Retained independent delivery output", uri: `jobs/${reviewerJobId}/${relative}`, sha256: hash }],
              },
            },
          } as never);
          const [proofRow] = await sql`SELECT node_id FROM artifacts WHERE source_event_id = ${proofEventId} AND job_id = ${reviewerJobId}::uuid`;
          assert.ok(proofRow?.node_id);
          const proofFactId = String(proofRow.node_id);

          await ingestEvent(reviewerJobId, {
            v: 1,
            event_id: randomUUID(),
            type: "fact",
            payload: {
              title: "Independent criterion evaluation",
              description: "This independent evaluator compares every frozen contract criterion with its own retained evidence.",
              artifact: {
                goal_review: {
                  schema_version: 1,
                  assignment_sha256: frozenReviewer.task_goal_review.assignment_sha256,
                  criteria: criteriaIds.map((criterion_id) => ({
                    criterion_id,
                    scope: "entire_criterion",
                    assessment: "satisfied",
                    expected: "Frozen delivery criterion is satisfied",
                    actual: "Retained independent delivery review output",
                    rationale: "Compared complete frozen criterion against retained independent observation",
                    limitations: [],
                    evidence_refs: [proofFactId],
                  })),
                },
              },
            },
          } as never);

          await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${revAttemptId}::uuid`;
          await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${reviewerJobId}::uuid`;
          await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE job_id = ${reviewerJobId}::uuid AND node_type = 'intent'`;
        } else {
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${jid}::uuid, ${opts.projectId}::uuid, ${cid}, 'hub_reason', ${opts.jobStatus ?? "succeeded"}, ${sql.json(baseSnapshot as never)})`;
          if (opts.findingVerifyStatus) {
            const [fRow] = await sql<{ id: string }[]>`
              INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status)
              VALUES (${opts.projectId}::uuid, ${jid}::uuid, ${findingFp}, ${`Secret Finding ${cid}`}, 'high', ${opts.findingVerifyStatus})
              RETURNING id::text AS id`;
            findingId = fRow.id;
          }
        }

        if (opts.mountedVersion) {
          await sql`
            INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
            VALUES (${jid}::uuid, ${opts.mountedVersion.versionId}::uuid, ${opts.mountedVersion.mountPath}, ${opts.mountedVersion.sha256})`;
          if (opts.mountedVersion.alsoOnReviewer && reviewerJobId) {
            await sql`
              INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
              VALUES (${reviewerJobId}::uuid, ${opts.mountedVersion.versionId}::uuid, ${opts.mountedVersion.mountPath}, ${opts.mountedVersion.sha256})`;
          }
        }
        if (opts.extraFailedJobMount) {
          failedJobId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, error, agent_snapshot_json)
            VALUES (${failedJobId}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'failed', 'job failed before delivery', '{}'::jsonb)`;
          await sql`
            INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
            VALUES (${failedJobId}::uuid, ${opts.extraFailedJobMount.versionId}::uuid, ${opts.extraFailedJobMount.mountPath}, ${opts.extraFailedJobMount.sha256})`;
        }
        if (opts.extraOldContractFindingReport) {
          const oldJobId = randomUUID();
          const oldContract = makeReadOnlyContract({ delivery_batch: "2026-W50", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-old" });
          const oldDigest = taskContractDigest(oldContract);
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${oldJobId}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'succeeded', ${sql.json({ task_contract: oldContract } as never)})`;
          const oldFp = `fp-old-${cid}`;
          const [oldFinding] = await sql<{ id: string }[]>`
            INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status)
            VALUES (${opts.projectId}::uuid, ${oldJobId}::uuid, ${oldFp}, 'Old Contract Finding', 'high', 'confirmed')
            RETURNING id::text AS id`;
          const oldFrId = randomUUID();
          await sql`
            INSERT INTO finding_reports (id, finding_id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, created_at)
            VALUES (
              ${oldFrId}::uuid, ${oldFinding.id}::uuid, ${cid}, ${opts.projectId}::uuid, 1, 'succeeded',
              ${`finding-reports/${oldFinding.id}/v1/input.json`}, ${"c".repeat(64)},
              ${sql.json({
                asset_citations_recorded: true,
                finding_id: oldFinding.id,
                fingerprint: oldFp,
                task_outcome: { task_contract_sha256: oldDigest },
              } as never)},
              now() + interval '5 seconds'
            )`;
          await sql`
            INSERT INTO report_asset_citations (finding_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
            VALUES (
              ${oldFrId}::uuid, 'summary', ${opts.extraOldContractFindingReport.versionId}::uuid, 'project',
              ${opts.extraOldContractFindingReport.version}, ${opts.extraOldContractFindingReport.filename},
              ${opts.extraOldContractFindingReport.sha256}, ${opts.extraOldContractFindingReport.bytes}, 0
            )`;
        }
        if (opts.declaredResultBaseline) {
          await sql`
            INSERT INTO artifacts (project_id, canvas_id, job_id, artifact_key, kind, source_operation, extensions_json)
            VALUES (
              ${opts.projectId}::uuid, ${cid}, ${jid}::uuid, ${`task-result:${jid}`}, 'task.result', 'emit_fact',
              ${sql.json({
                task_result: {
                  proposal: { kind: "delivery", target: "legacy-target", baseline: opts.declaredResultBaseline },
                },
              } as never)}
            )`;
        }
        if (opts.citedTaskReport) {
          const reportId = randomUUID();
          const summaryJson = typeof opts.citedTaskReport.summaryJson === "function"
            ? opts.citedTaskReport.summaryJson({ contractDigest, criteriaCount: criteriaIds.length })
            : (opts.citedTaskReport.summaryJson ?? {
                asset_citations_recorded: true,
                ...(contractDigest
                  ? {
                      task_outcome: {
                        ...(opts.goalReviewed
                          ? { result_semantics: "task_outcome_review", satisfied_criterion_count: criteriaIds.length }
                          : {}),
                        task_contract_sha256: contractDigest,
                      },
                    }
                  : {}),
              });
          await sql`
            INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, created_at)
            VALUES (
              ${reportId}::uuid, ${cid}, ${opts.projectId}::uuid, 1, 'succeeded',
              ${`reports/${cid}/v1/input.json`}, ${"a".repeat(64)},
              ${sql.json(summaryJson as never)},
              ${opts.citedTaskReport.createdAt ? sql`${new Date(opts.citedTaskReport.createdAt).toISOString()}::timestamptz` : sql`now() + interval '5 seconds'`}
            )`;
          await sql`
            INSERT INTO report_asset_citations (task_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
            VALUES (
              ${reportId}::uuid, 'summary', ${opts.citedTaskReport.versionId}::uuid, 'project',
              ${opts.citedTaskReport.version}, ${opts.citedTaskReport.filename},
              ${opts.citedTaskReport.sha256}, ${opts.citedTaskReport.bytes}, 0
            )`;
        }
        if (opts.citedFindingReport && findingId) {
          const frId = randomUUID();
          const frSummaryJson = typeof opts.citedFindingReport.summaryJson === "function"
            ? opts.citedFindingReport.summaryJson({ findingId, fingerprint: findingFp, contractDigest })
            : (opts.citedFindingReport.summaryJson ?? {
                asset_citations_recorded: true,
                finding_id: findingId,
                fingerprint: findingFp,
                ...(contractDigest ? { task_outcome: { task_contract_sha256: contractDigest } } : {}),
              });
          await sql`
            INSERT INTO finding_reports (id, finding_id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, created_at)
            VALUES (
              ${frId}::uuid, ${findingId}::uuid, ${cid}, ${opts.projectId}::uuid, 1, 'succeeded',
              ${`finding-reports/${findingId}/v1/input.json`}, ${"b".repeat(64)},
              ${sql.json(frSummaryJson as never)},
              ${opts.citedFindingReport.createdAt ? sql`${new Date(opts.citedFindingReport.createdAt).toISOString()}::timestamptz` : sql`now() + interval '5 seconds'`}
            )`;
          await sql`
            INSERT INTO report_asset_citations (finding_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
            VALUES (
              ${frId}::uuid, 'summary', ${opts.citedFindingReport.versionId}::uuid, 'project',
              ${opts.citedFindingReport.version}, ${opts.citedFindingReport.filename},
              ${opts.citedFindingReport.sha256}, ${opts.citedFindingReport.bytes}, 0
            )`;
        }
        return { cid, jid, findingId, findingFp, contractDigest, reviewerJobId, failedJobId };
      };

      const taskMatched = await createSyntheticTask({
        projectId: projectA,
        title: "A-合规v2-缺独立评审",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: String(assetA.id), target_version: "v2", check_item_key: "item-1" },
        citedTaskReport: { versionId: String(verA2.id), sha256: String(verA2.content_sha256), bytes: Number(verA2.bytes), version: 2, filename: "spec.md" },
      });
      const taskVersionMismatch = await createSyntheticTask({
        projectId: projectA,
        title: "A-旧版v1缺口",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: String(assetA.id), target_version: "v2", check_item_key: "item-2" },
        citedTaskReport: { versionId: String(verA1.id), sha256: String(verA1.content_sha256), bytes: Number(verA1.bytes), version: 1, filename: "spec.md" },
      });
      const taskObjectMismatch = await createSyntheticTask({
        projectId: projectA,
        title: "A-错引资产B的v2",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: String(assetA.id), target_version: "v2", check_item_key: "item-3" },
        citedTaskReport: { versionId: String(verB2.id), sha256: String(verB2.content_sha256), bytes: Number(verB2.bytes), version: 2, filename: "other.md" },
      });
      const taskNoBaseline = await createSyntheticTask({
        projectId: projectA,
        title: "A-未声明基线任务",
      });
      // Review #2 P1 negative case: frozen legacy v3 + real independent goal_review acceptance,
      // ONLY self-declared proposal.baseline="v3" and ZERO bound report citations -> MUST stay unverified & NOT period_compliant!
      const taskSelfDeclaredOnlyV3 = await createSyntheticTask({
        projectId: projectA,
        title: "A-仅自述v3无实际引用",
        legacyBaseline: "v3",
        goalReviewed: true,
        declaredResultBaseline: "v3",
      });
      // Review #2 & #4 & #5 positive case: frozen legacy v3 + real independent goal_review on Finding + bound finding_report explicit citation v3 -> matched & period_compliant!
      const taskVerifiedV3 = await createSyntheticTask({
        projectId: projectA,
        title: "A-真实引用v3且已验收",
        legacyBaseline: "v3",
        goalReviewed: true,
        declaredResultBaseline: "v3",
        citedFindingReport: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), bytes: Number(verA3.bytes), version: 3, filename: "spec.md" },
      });
      // Review #4 negative case 1: accepted maker & reviewer Jobs mounted v3 in workspace (job_shared_asset_versions)
      // WITHOUT citing it in a bound report -> MUST stay unverified & NOT period_compliant (mounts are background only)!
      const taskMountedOnlyWithoutCitation = await createSyntheticTask({
        projectId: projectA,
        title: "A-作业仅挂载v3未引用",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r4-mount" },
        goalReviewed: true,
        mountedVersion: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), mountPath: "/workspace/.deepsonar/shared/project/release/spec.md", alsoOnReviewer: true },
      });
      // Review #4 negative case 2: same Canvas has an UNBOUND earlier completed task_report (predates goal_review)
      // citing v3 while current acceptance has NO post-review bound report -> MUST stay unverified & NOT period_compliant!
      const taskUnboundEarlierReport = await createSyntheticTask({
        projectId: projectA,
        title: "A-旧报告引v3但未绑定本次验收",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r4-stale-report" },
        goalReviewed: true,
        citedTaskReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          summaryJson: ({ contractDigest, criteriaCount }) => ({
            asset_citations_recorded: true,
            task_outcome: {
              result_semantics: "task_outcome_review",
              satisfied_criterion_count: criteriaCount,
              task_contract_sha256: contractDigest,
            },
          }),
          createdAt: "2026-12-01T00:00:00Z",
        },
      });
      // Review #5 negative case 1: finding_report omits task_contract_sha256 -> MUST stay unverified & NOT period_compliant!
      const taskFindingReportMissingDigest = await createSyntheticTask({
        projectId: projectA,
        title: "A-Finding报告缺契约摘要",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-missing-digest" },
        goalReviewed: true,
        citedFindingReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          summaryJson: ({ findingId: fid, fingerprint }) => ({
            asset_citations_recorded: true,
            finding_id: fid,
            fingerprint,
            task_outcome: {},
          }),
        },
      });
      // Review #5 negative case 2: finding_report carries wrong/old contract digest citing same v3 -> MUST stay unverified!
      const oldContractSha = `sha256:${"e".repeat(64)}`;
      const taskFindingReportWrongDigest = await createSyntheticTask({
        projectId: projectA,
        title: "A-Finding报告旧契约同版本v3",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-wrong-digest" },
        goalReviewed: true,
        citedFindingReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          summaryJson: ({ findingId: fid, fingerprint }) => ({
            asset_citations_recorded: true,
            finding_id: fid,
            fingerprint,
            task_outcome: { task_contract_sha256: oldContractSha },
          }),
        },
      });
      // Review #5 negative case 3: Goal Review task_report with result_semantics & satisfied_criterion_count BUT missing digest -> MUST stay unverified!
      const taskReportMissingDigest = await createSyntheticTask({
        projectId: projectA,
        title: "A-任务报告缺契约摘要",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-tr-missing-digest" },
        goalReviewed: true,
        citedTaskReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          summaryJson: ({ criteriaCount }) => ({
            asset_citations_recorded: true,
            task_outcome: {
              result_semantics: "task_outcome_review",
              satisfied_criterion_count: criteriaCount,
            },
          }),
        },
      });
      // Review #5 negative case 4: Goal Review task_report with malformed digest -> MUST stay unverified!
      const taskReportMalformedDigest = await createSyntheticTask({
        projectId: projectA,
        title: "A-任务报告契约摘要格式错误",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-tr-malformed" },
        goalReviewed: true,
        citedTaskReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          summaryJson: ({ criteriaCount }) => ({
            asset_citations_recorded: true,
            task_outcome: {
              result_semantics: "task_outcome_review",
              satisfied_criterion_count: criteriaCount,
              task_contract_sha256: "sha256:invalid",
            },
          }),
        },
      });
      // Review #5 negative case 5: same Canvas has a second Finding from an OLD contract with a finding_report citing v3 -> MUST NOT bind!
      const taskFindingOldJobContract = await createSyntheticTask({
        projectId: projectA,
        title: "A-Finding来源作业为旧契约",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-old-job-contract" },
        goalReviewed: true,
        extraOldContractFindingReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
        },
      });
      // Review #5 positive case: real independent goal_review + bound task_report carrying exact task_contract_sha256 & result_semantics -> matched & period_compliant!
      const taskVerifiedTaskReportV3 = await createSyntheticTask({
        projectId: projectA,
        title: "A-任务报告契约指纹与引用v3均匹配",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-tr-positive" },
        goalReviewed: true,
        citedTaskReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
        },
      });
      // Task with needs_human finding to verify tasks:read-only identity never learns about Finding status.
      const taskFindingNeedsHuman = await createSyntheticTask({
        projectId: projectA,
        title: "A-含待人工Finding任务",
        findingVerifyStatus: "needs_human",
      });
      // Review #3 negative case: same Canvas has a failed Job mounting v3 AND independent accepted goal_review with ZERO report citations -> MUST stay unverified & NOT period_compliant!
      const taskFailedJobMountedAcceptedOther = await createSyntheticTask({
        projectId: projectA,
        title: "A-失败Job绑v3但验收Job无引用",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r3-neg" },
        goalReviewed: true,
        extraFailedJobMount: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          mountPath: "/workspace/.deepsonar/shared/project/release/spec.md",
        },
      });
      const taskProjB = await createSyntheticTask({
        projectId: projectB,
        title: "B-专属任务",
        delivery: { delivery_batch: "2026-W51", object_key: "beta/doc.md", target_version: "v1" },
      });
      assert.ok(assetBv2);

      // Snapshot DB mutation guard before reading delivery summary.
      const beforeSummaryHash = createHash("sha256")
        .update(JSON.stringify(await sql`SELECT id, target_json, change_revision FROM canvases ORDER BY id`))
        .digest("hex");

      // Global identity (admin) reads A + B delivery summary with all source scopes.
      const globalSummaryRes = await app.inject({
        method: "GET",
        url: "/delivery-summary",
        headers: globalHeaders,
      });
      assert.equal(globalSummaryRes.statusCode, 200, globalSummaryRes.payload);
      const globalSummary = globalSummaryRes.json() as DeliverySummaryResponse;
      assert.deepEqual(globalSummary.source_access, {
        assets_readable: true,
        findings_readable: true,
        platform_ops_readable: true,
      });
      const byCanvas = new Map(globalSummary.items.map((i) => [i.canvas_id, i]));

      const mItem = byCanvas.get(taskMatched.cid)!;
      assert.equal(mItem.baseline_status, "matched", "目录升到 v3 后引用 v2 仍符合本期冻结基线");
      assert.equal(mItem.catalog_latest.current_version, 3);
      assert.equal(mItem.catalog_latest.newer_than_expected, true);
      assert.equal(mItem.delivery_verdict, "insufficient_evidence", "同版但无独立评审绝不能计为已验收");

      assert.equal(byCanvas.get(taskVersionMismatch.cid)!.baseline_status, "version_mismatch");
      assert.equal(byCanvas.get(taskObjectMismatch.cid)!.baseline_status, "object_mismatch");
      assert.equal(byCanvas.get(taskNoBaseline.cid)!.baseline_status, "unverified_missing_baseline");

      // Review #2 P1 assertions: self-declared v3 NEVER yields matched / period_compliant; verifiable v3 DOES!
      const selfDeclItem = byCanvas.get(taskSelfDeclaredOnlyV3.cid)!;
      assert.equal(selfDeclItem.declared_baseline, "v3");
      assert.equal(selfDeclItem.baseline_status, "unverified_missing_version", "仅自述 v3 无实际引用必须保持未核实");
      assert.equal(selfDeclItem.delivery_verdict, "accepted");
      assert.equal(selfDeclItem.period_compliant, false, "仅自述 v3 绝不能计入本期达标");

      const verifiedV3Item = byCanvas.get(taskVerifiedV3.cid)!;
      assert.equal(verifiedV3Item.baseline_status, "matched", "绑定到验收结果的固定版本报告引用 v3 应匹配冻结基线");
      assert.equal(verifiedV3Item.delivery_verdict, "accepted");
      assert.equal(verifiedV3Item.period_compliant, true);

      // Review #4 negative assertion 1: accepted maker & reviewer Jobs' workspace mounts (without bound report citation) MUST stay unverified & NOT period_compliant!
      const mountOnlyItem = byCanvas.get(taskMountedOnlyWithoutCitation.cid)!;
      assert.equal(mountOnlyItem.delivery_verdict, "accepted");
      assert.equal(mountOnlyItem.baseline_status, "unverified_missing_version", "作业挂载 v3 但未写入绑定报告引用必须保持未核实");
      assert.equal(mountOnlyItem.period_compliant, false);
      assert.equal(mountOnlyItem.actual_citation.citations.length, 0);
      assert.equal(mountOnlyItem.context_asset_bindings.length, 2);
      assert.ok(mountOnlyItem.context_asset_bindings.every((b) => b.source === "job_shared_asset" && b.version === 3));

      // Review #4 negative assertion 2: unbound earlier completed report citing v3 MUST NOT auto-attribute to current acceptance!
      const staleReportItem = byCanvas.get(taskUnboundEarlierReport.cid)!;
      assert.equal(staleReportItem.delivery_verdict, "accepted");
      assert.equal(staleReportItem.baseline_status, "unverified_missing_version", "未绑定本次验收的同画布旧报告引用不得自动归属");
      assert.equal(staleReportItem.period_compliant, false);
      assert.equal(staleReportItem.actual_citation.citations.length, 0);
      assert.equal(staleReportItem.context_asset_bindings.length, 1);
      assert.equal(staleReportItem.context_asset_bindings[0].source, "report_citation");
      assert.equal(staleReportItem.context_asset_bindings[0].version, 3);

      // Review #5 negative assertions: missing digest, malformed digest, old contract digest, and old Finding job contract
      // MUST all move citations to background context_asset_bindings and NEVER become matched/period_compliant!
      for (const [label, cid] of [
        ["finding_report 缺 digest", taskFindingReportMissingDigest.cid],
        ["finding_report 旧契约同版本 v3", taskFindingReportWrongDigest.cid],
        ["task_report 缺 digest", taskReportMissingDigest.cid],
        ["task_report 错格式 digest", taskReportMalformedDigest.cid],
        ["Finding 来源作业为旧契约", taskFindingOldJobContract.cid],
      ] as const) {
        const item = byCanvas.get(cid)!;
        assert.equal(item.delivery_verdict, "accepted", `${label} 验收结论应保持 accepted`);
        assert.equal(item.baseline_status, "unverified_missing_version", `${label} 必须保持 unverified_missing_version`);
        assert.equal(item.period_compliant, false, `${label} 绝不能计入本期达标`);
        assert.equal(item.actual_citation.citations.length, 0, `${label} 不得进入结果引用`);
        assert.equal(item.context_asset_bindings.length, 1, `${label} 应降级进入背景挂载/未绑定列表`);
        assert.equal(item.context_asset_bindings[0].source, "report_citation");
        assert.equal(item.context_asset_bindings[0].version, 3);
      }

      // Review #5 positive assertion: bound task_report with exact contract digest + confirmed_count=1 yields matched & period_compliant!
      const verifiedTrItem = byCanvas.get(taskVerifiedTaskReportV3.cid)!;
      assert.equal(verifiedTrItem.delivery_verdict, "accepted");
      assert.equal(verifiedTrItem.baseline_status, "matched", "任务报告含精确契约摘要与确认计数应匹配冻结基线");
      assert.equal(verifiedTrItem.period_compliant, true);
      assert.equal(verifiedTrItem.actual_citation.citations.length, 1);
      assert.equal(verifiedTrItem.context_asset_bindings.length, 0);

      // Review #3 negative assertion: failed job's v3 mount MUST NOT make another accepted job period_compliant!
      const crossJobItem = byCanvas.get(taskFailedJobMountedAcceptedOther.cid)!;
      assert.equal(crossJobItem.delivery_verdict, "accepted");
      assert.equal(crossJobItem.baseline_status, "unverified_missing_version", "同画布失败 Job 绑定的 v3 不得归属给无引用的验收 Job");
      assert.equal(crossJobItem.period_compliant, false, "非归属 Job 资产绑定绝不能合成「本期达标」");
      assert.equal(crossJobItem.actual_citation.citations.length, 0);
      assert.equal(crossJobItem.context_asset_bindings.length, 1);
      assert.equal(crossJobItem.context_asset_bindings[0].version, 3);
      assert.equal(crossJobItem.context_asset_bindings[0].job_id, taskFailedJobMountedAcceptedOther.failedJobId);

      assert.equal(byCanvas.get(taskFindingNeedsHuman.cid)!.delivery_verdict, "needs_human");
      assert.ok(byCanvas.has(taskProjB.cid), "全局身份应同时可见项目 A 与项目 B");

      // Zero writes verified!
      const afterSummaryHash = createHash("sha256")
        .update(JSON.stringify(await sql`SELECT id, target_json, change_revision FROM canvases ORDER BY id`))
        .digest("hex");
      assert.equal(afterSummaryHash, beforeSummaryHash, "只读交付摘要严禁改写任何画布或历史记录");

      // Review #1: Same-project synthetic identity with ONLY tasks:read (NO assets:read, findings:read, projects:read, admin)
      // MUST NOT leak asset citations, catalog versions, findings, project display names, or platform ops state on EITHER route!
      const projATasksOnlyTok = generateToken();
      const [projATasksOnlyRow] = await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('project-a-tasks-only', ${projectA}, ${projATasksOnlyTok.prefix}, ${projATasksOnlyTok.hash}, ${["tasks:read"]})
        RETURNING id`;
      const projATasksOnlyHeaders = { authorization: `Bearer ${projATasksOnlyTok.plaintext}` };

      for (const routeUrl of [`/projects/${projectA}/delivery-summary`, "/delivery-summary"]) {
        const res = await app.inject({ method: "GET", url: routeUrl, headers: projATasksOnlyHeaders });
        assert.equal(res.statusCode, 200, `${routeUrl}: ${res.payload}`);
        const body = res.json() as DeliverySummaryResponse;
        assert.deepEqual(body.source_access, {
          assets_readable: false,
          findings_readable: false,
          platform_ops_readable: false,
        });
        assert.equal(body.shared_blockers.length, 0);
        assert.ok(body.items.every((item) => item.project_id === projectA));
        assert.ok(body.items.every((item) => item.actual_citation.citations.length === 0));
        assert.ok(body.items.every((item) => item.actual_citation.logical_key === null && item.actual_citation.version === null));
        assert.ok(body.items.every((item) => item.catalog_latest.current_version === null && item.catalog_latest.logical_key === null));
        assert.ok(body.items.every((item) => item.verdict_sources.every((s) => s.kind !== "finding_verify")));
        const serialized = JSON.stringify(body);
        assert.equal(serialized.includes("Project Alpha Delivery"), false, "缺 projects:read 不得暴露项目名称");
        assert.equal(serialized.includes("release/other.md"), false, "缺 assets:read 不得暴露未声明的引用文件名");
        assert.equal(serialized.includes("Secret Finding"), false, "缺 findings:read 不得暴露 Finding 信息");

        const map = new Map(body.items.map((i) => [i.canvas_id, i]));
        assert.equal(map.get(taskMatched.cid)!.baseline_status, "unverified_missing_version");
        assert.match(map.get(taskMatched.cid)!.baseline_reason, /assets:read/);
        assert.equal(map.get(taskVerifiedV3.cid)!.baseline_status, "unverified_missing_version");
        assert.equal(map.get(taskVerifiedV3.cid)!.delivery_verdict, "insufficient_evidence", "缺 findings:read 不得通过 Finding 暴露 accepted");
        assert.equal(map.get(taskVerifiedV3.cid)!.period_compliant, false);
        assert.equal(map.get(taskFindingNeedsHuman.cid)!.delivery_verdict, "insufficient_evidence", "缺 findings:read 不得暴露 needs_human Finding");
        assert.match(map.get(taskFindingNeedsHuman.cid)!.verdict_reason, /findings:read/);
      }

      // Revoking the tasks:read-only token MUST return 401 on BOTH routes!
      await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${projATasksOnlyRow.id}::uuid`;
      assert.equal((await app.inject({ method: "GET", url: `/projects/${projectA}/delivery-summary`, headers: projATasksOnlyHeaders })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/delivery-summary", headers: projATasksOnlyHeaders })).statusCode, 401);

      // Project-B-only api_token requests the EXACT SAME /delivery-summary URL -> MUST ONLY return Project B!
      const projBSummaryRes = await app.inject({
        method: "GET",
        url: "/delivery-summary",
        headers: projBHeaders,
      });
      assert.equal(projBSummaryRes.statusCode, 200, projBSummaryRes.payload);
      const projBSummary = projBSummaryRes.json() as DeliverySummaryResponse;
      assert.equal(projBSummary.scope.project_id, projectB);
      assert.ok(projBSummary.items.every((item) => item.project_id === projectB));
      assert.equal(JSON.stringify(projBSummary).includes("Project Alpha Delivery"), false, "不得泄露项目 A 标题或任何信息");
      assert.equal(JSON.stringify(projBSummary).includes("A-合规v2"), false);

      // Project-B token requesting Project A explicitly -> 403 PROJECT_MISMATCH!
      const crossProjectRes1 = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/delivery-summary`,
        headers: projBHeaders,
      });
      assert.equal(crossProjectRes1.statusCode, 403);
      const crossProjectRes2 = await app.inject({
        method: "GET",
        url: `/delivery-summary?project_id=${projectA}`,
        headers: projBHeaders,
      });
      assert.equal(crossProjectRes2.statusCode, 403);

      // Revoke Project-B token -> old links MUST return 401!
      await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${projBTokenRow.id}::uuid`;
      const revokedRes1 = await app.inject({ method: "GET", url: "/delivery-summary", headers: projBHeaders });
      const revokedRes2 = await app.inject({ method: "GET", url: `/projects/${projectB}/delivery-summary`, headers: projBHeaders });
      assert.equal(revokedRes1.statusCode, 401);
      assert.equal(revokedRes2.statusCode, 401);
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
      await rm(blobDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

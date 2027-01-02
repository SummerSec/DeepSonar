import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { NoopRunner, OpenSandboxRunner, type ProvisionInput, type RuntimeHost, type SandboxLimits, type SandboxRunner } from "@deepsonar/runtime-sandbox";
import type { DeterministicPocSpec } from "@deepsonar/shared-types";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

function createTypedStubRunner(run: RuntimeHost["run"]): SandboxRunner {
  const host: RuntimeHost = {
    run,
    async runAsync() {
      throw new Error("unsupported in deterministic verify test");
    },
    async uploadFile() {},
    async readWorkspaceFile() {
      return Buffer.alloc(0);
    },
    async writeHumanInboxFile() {},
  };
  const stub = new NoopRunner();
  stub.provision = async ({ jobId }) => ({ sandboxId: `sb-${jobId}` });
  stub.ensureHost = async () => host;
  return stub;
}

if (!testDatabaseUrl) {
  test("Deterministic verify PostgreSQL integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("确定性验证：调度、回落和证据追踪", async (suite) => {
    // dispatchOnce 会领取全库任务，必须在独立数据库内运行。
    const url = new URL(testDatabaseUrl);
    url.pathname = "/postgres";
    url.search = "";
    const admin = postgres(url.toString(), { max: 1 });
    const database = `verify_${randomUUID().replaceAll("-", "")}`;
    const blobDir = await mkdtemp(join(tmpdir(), "verify-blobs-"));
    url.pathname = `/${database}`;
    process.env.DATABASE_URL = url.toString();
    process.env.AGENT_MODE = "fake";
    process.env.SANDBOX_PROVIDER = "noop";
    process.env.BLOB_STORE = "fs";
    process.env.BLOB_DIR = blobDir;

    const { migrate, sql } = await import("./db.js");
    suite.after(async () => {
      await sql.end({ timeout: 5 });
      try {
        await admin`DROP DATABASE IF EXISTS ${admin(database)} WITH (FORCE)`;
      } finally {
        await admin.end();
        await rm(blobDir, { recursive: true, force: true });
      }
    });
    await admin`CREATE DATABASE ${admin(database)}`;
    await migrate();

    const { ensureCanvasForTask, resolveAgentSnapshotForJob } = await import("./core.js");
    const { registerProductionDeterministicVerifyExecutor } = await import("./deterministic-verify-executor.js");
    const { setManagedDeterministicExecutor } = await import("./verify-deterministic.js");
    const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/index.js");
    const { requestAttemptCancel, interruptProvision } = await import("./domains/job-attempt/index.js");
    const { dispatchOnce, drainInFlight } = await import("./dispatcher.js");
    const { runner } = await import("./runtime.js");
    const { config } = await import("./config.js");
    const { freezeRuntimeKnobs, resolveRuntimeKnobs } = await import("./runtime-knobs.js");
    const { deterministicVerifyBlobUri, getSharedAssetBlobStore } = await import("./blob-store/index.js");
    const { loadFactEvidenceTrace } = await import("./fact-evidence-trace.js");
    suite.afterEach(() => setManagedDeterministicExecutor(null));

    async function enqueueVerify(t: TestContext, options: {
      spec?: Partial<DeterministicPocSpec>;
      invalidAuthorization?: boolean;
      allowEgress?: boolean;
      continuation?: boolean;
    } = {}) {
      const projectId = randomUUID();
      const originJobId = randomUUID();
      const verifyJobId = randomUUID();
      const findingId = randomUUID();
      const imageRef =
        "registry.example/deepsonar-base@sha256:0000000000000000000000000000000000000000000000000000000000000002";
      const limits = {
        cpu: 1,
        memoryMiB: 512,
        pidsLimit: 128,
        capDropAll: true,
        noNewPrivileges: true,
      } satisfies SandboxLimits;

      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'det-verify-int', ${sql.json({ rules: { hubEnabled: false } })})`;

      // 验证终态会派生 Hub，归档本例项目，防止下一轮领取无关任务。
      t.after(async () => { await sql`UPDATE projects SET status = 'archived' WHERE id = ${projectId}`; });

      const canvasId = await ensureCanvasForTask({
        projectId,
        title: "det-verify-canvas",
        target: { goal: "verify deterministic executor integration" },
      });

      // canvas_nodes_canvas_job_fk 要求 originJobId 的 jobs 行先于 canvas_nodes 插入。
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${originJobId}, ${projectId}, ${canvasId}, 'recon', 'succeeded', ${sql.json({})}, ${sql.json({})})`;

      // canvas_nodes_fact_verification_status_check 要求 finding 节点 verification_status 为 NULL。
      const [findingNode] = await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (${canvasId}, ${originJobId}, 'finding', 'det-verify-finding', ${sql.json({})}, 'open', NULL)
        RETURNING id`;

      await sql`
        INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, raw_json)
        VALUES (
          ${findingId}, ${projectId}, ${originJobId}, ${findingNode.id},
          ${`fp-${findingId}`}, 'det-verify-finding', 'medium',
          ${sql.json({
            severity: "medium",
            verification_state: { subject_revision: "rev-int" },
            impact: {
              attacker_entry: "普通已登录用户",
              victim_resource: "受保护接口",
              observed_impact: "受控确定性复现已实测触发目标差异输出与授权边界突破",
              severity_rationale: "依据本轮受控复现的实测影响定级",
            },
          })}
        )`;

      const spec = {
        schema_version: 1,
        runtime_image_key: "deepsonar-base",
        subject_revision: "rev-int",
        target_scope: "http://127.0.0.1/api",
        replay_command: { argv: ["echo", "attack"] },
        expected_oracle: {
          kind: "differential_response",
          attack_must_contain: "MARKER_PG_INT_HIT",
          require_distinct_body_digest: true,
        },
        control_baseline: {
          description: "clean baseline",
          replay_command: { argv: ["echo", "control"] },
        },
        replay_policy: "safe_replay",
        effect_state: "read_only",
        ...options.spec,
      } satisfies DeterministicPocSpec;

      const snapshot = {
        name: "verify",
        agent_cli: "dsh",
        agent_runtime: { capabilities: { platformControlApi: true } },
        platform_tools: ["emit_progress", "mark_job_done"],
        runtime_knobs: { ...freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "verify_finding" })) },
        network_policy: { allow_egress: options.allowEgress ?? false },
        ...(options.invalidAuthorization ? { target_authorization: {} } : {}),
        ...(spec.expected_oracle.kind === "oast_receipt"
          ? { managed_oast_tokens: [spec.expected_oracle.correlation_token] }
          : {}),
        runtime_image: { image_key: "deepsonar-base", image_ref: imageRef },
        task_contract: {
          schema_version: 1,
          template_id: "blackbox",
          template_version: 1,
          objective: "Verify finding deterministically",
          targets: ["http://127.0.0.1"],
          scope: ["Authorized test target only"],
          acceptance: ["Differential oracle satisfied"],
          evidence: ["Deterministic replay observation"],
          baseline: "rev-int",
          required_actions: ["read"],
          allowed_actions: ["read"],
        },
        sandbox_limits: limits,
      };

      // 续做预检会重算当前身份，使用真实的角色、适配器与镜像快照。
      if (options.continuation) {
        const resolved = await resolveAgentSnapshotForJob(sql, projectId, "verify_finding", [findingId]);
        Object.assign(snapshot, resolved, { task_contract: snapshot.task_contract });
      }
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
        VALUES (
          ${verifyJobId}, ${projectId}, ${canvasId}, ${findingId},
          'verify_finding', 'pending',
          ${sql.json({ deterministic_poc: spec })},
          ${sql.json(snapshot)}
        )`;

      return { projectId, canvasId, verifyJobId, findingId, findingNodeId: findingNode.id };
    }

    async function dispatch(verifyJobId: string) {
      const claimed = await dispatchOnce();
      await drainInFlight();
      assert.equal(claimed, 1);
      const [job] = await sql`SELECT status, error, sandbox_id FROM jobs WHERE id = ${verifyJobId}`;
      return job;
    }

    async function dispatchSupported(t: TestContext) {
      const fixture = await enqueueVerify(t);
      let runCount = 0;
      const stubRunner = createTypedStubRunner(async () => ({
        exitCode: 0, stdout: ++runCount === 1 ? "clean control" : "MARKER_PG_INT_HIT", stderr: "",
      }));
      const destroy = t.mock.method(stubRunner, "destroy");
      const provision = t.mock.method(runner, "provision");
      registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stubRunner });
      const job = await dispatch(fixture.verifyJobId);
      assert.equal(job.status, "succeeded", job.error);
      assert.equal(job.sandbox_id, null);
      assert.equal(runCount, 2);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(provision.mock.callCount(), 0);

      const [fact] = await sql`
        SELECT n.id, n.job_id, n.body_json->'verification' AS verification
        FROM canvas_nodes n JOIN jobs j ON j.id = n.job_id
        WHERE n.node_type = 'fact' AND j.type = 'platform_verifier'
          AND j.parent_job_id = ${fixture.verifyJobId} AND j.status = 'succeeded'`;
      assert.ok(fact);
      assert.equal(fact.verification.outcome, "supports");
      return { ...fixture, fact };
    }

    await suite.test("确定性 PoC 验证器 PG 集成：落库 platform_verifier Job、Fact、tested_by 边、CAS BlobStore 并收口 verify_finding", async (t) => {
      const { canvasId, findingNodeId, verifyJobId, findingId, fact } = await dispatchSupported(t);
      const attackUri = fact.verification.artifact_refs[0].uri;
      assert.match(attackUri, /^cas:\/\/sha256\/[0-9a-f]{64}$/);
      const sha256 = attackUri.slice("cas://sha256/".length);
      const storedBytes = await getSharedAssetBlobStore().get(deterministicVerifyBlobUri(sha256));
      assert.equal(createHash("sha256").update(storedBytes).digest("hex"), sha256);

      const [edge] = await sql`
        SELECT edge_type FROM canvas_edges
        WHERE canvas_id = ${canvasId}
          AND from_node_id = ${findingNodeId}
          AND to_node_id = ${fact.id}
          AND edge_type = 'tested_by'`;
      assert.equal(edge?.edge_type, "tested_by");

      const [finalFinding] = await sql`SELECT verify_status FROM findings WHERE id = ${findingId}`;
      assert.equal(finalFinding?.verify_status, "confirmed");

      const [effectRow] = await sql`
        SELECT effect_kind, status FROM job_attempt_effects
        WHERE job_id = ${verifyJobId} AND effect_kind = 'provision'`;
      assert.equal(effectRow?.effect_kind, "provision");
      assert.equal(effectRow?.status, "settled");

      const [roundRow] = await sql`
        SELECT final_outcome FROM finding_verification_rounds
        WHERE finding_id = ${findingId} AND verify_job_id = ${verifyJobId}
        ORDER BY created_at DESC
        LIMIT 1`;
      assert.ok(roundRow, "必须生成并落盘 finding_verification_rounds 轮次记录");
      assert.equal(roundRow.final_outcome, "confirmed");
    });

    for (const [label, code, options] of [
      ["外部效果未知", "replay_forbidden_effect_unknown", { spec: { effect_state: "unknown" } }],
      ["外部效果未结算", "replay_forbidden_effect_unknown", { spec: { effect_state: "effect_pending" } }],
      ["禁止重放", "replay_policy_never", { spec: { replay_policy: "never" } }],
      ["目标越界", "target_scope_out_of_bounds", { spec: { target_scope: "http://10.0.0.1/api" } }],
      ["授权快照无效", "authorization_not_verified", { invalidAuthorization: true }],
    ] as const) {
      await suite.test(`调度器：无执行器时阻断${label}，不建箱`, async (t) => {
        setManagedDeterministicExecutor(null);
        const provision = t.mock.method(runner, "provision");
        const { verifyJobId } = await enqueueVerify(t, options);
        const job = await dispatch(verifyJobId);
        assert.equal(job.status, "failed");
        assert.match(job.error, /DETERMINISTIC_VERIFY_BLOCKED/);
        assert.ok(job.error.includes(code), job.error);
        assert.equal(provision.mock.callCount(), 0);
      });
    }

    await suite.test("调度器：无执行器时合格规范回落常规验证", async (t) => {
      setManagedDeterministicExecutor(null);
      const provision = t.mock.method(runner, "provision");
      const { verifyJobId } = await enqueueVerify(t);
      const job = await dispatch(verifyJobId);
      assert.equal(job.status, "succeeded", job.error);
      assert.equal(job.error, null);
      assert.deepEqual(provision.mock.calls.map(call => call.arguments[0].jobId), [verifyJobId]);
    });

    for (const beforeProvision of [false, true]) {
      const label = beforeProvision ? "不支持回执时原轮次回落，不预写审计" : "建箱后反驳时交接新轮次，两条审计各自结束";
      await suite.test(`调度器：${label}`, async (t) => {
        const { verifyJobId } = await enqueueVerify(t, {
          allowEgress: true,
          spec: beforeProvision ? {
            expected_oracle: {
              kind: "oast_receipt", channel: "http", correlation_token: randomUUID(),
              min_receipts: 1, require_zero_control_receipts: true,
            },
          } : {},
        });
        // 只替换沙箱命令输出，保留确定性执行器的建箱、审计、销毁和回调顺序。
        const stubRunner = createTypedStubRunner(async command => ({ exitCode: 0, stdout: command, stderr: "" }));
        const deterministicProvision = t.mock.method(stubRunner, "provision");
        const destroy = t.mock.method(stubRunner, "destroy");
        const executor = registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stubRunner });
        assert.ok(executor);
        const execute = t.mock.method(executor, "execute");

        // NoopRunner 已在 fake 模式装配。走真实的审计准备，在常规建箱边界切回内置假 Agent。
        const regularDestroy = t.mock.method(runner, "destroy");
        const original = runner.provision.bind(runner);
        const mode = config.runtime.agentMode;
        const restore = () => { Object.assign(config.runtime, { agentMode: mode }); };
        t.after(restore);
        Object.assign(config.runtime, { agentMode: "real" });
        const provision = t.mock.method(runner, "provision", async (input: ProvisionInput) => {
          restore();
          const open = await sql`
            SELECT attempt_id FROM traffic_capture_sessions
            WHERE job_id = ${verifyJobId} AND status = 'active' AND ended_at IS NULL`;
          assert.deepEqual(open.map(row => row.attempt_id), [input.attemptId]);
          return original(input);
        });
        const job = await dispatch(verifyJobId);
        assert.equal(job.status, "succeeded", job.error);
        assert.equal(job.error, null);
        assert.deepEqual(regularDestroy.mock.calls.map(call => call.arguments[0].sandboxId), [job.sandbox_id]);
        assert.equal(execute.mock.callCount(), 1);
        assert.equal(deterministicProvision.mock.callCount(), beforeProvision ? 0 : 1);
        assert.equal(destroy.mock.callCount(), beforeProvision ? 0 : 1);

        const attempts = await sql`
          SELECT id, attempt_no, status, phase, outcome_json, snapshot_identity_json, resource_labels_json FROM job_attempts
          WHERE job_id = ${verifyJobId} ORDER BY attempt_no`;
        assert.deepEqual(attempts.map(a => [a.attempt_no, a.status, a.phase]), beforeProvision
          ? [[1, "succeeded", "terminal"]]
          : [[1, "failed", "terminal"], [2, "succeeded", "terminal"]]);
        if (beforeProvision) {
          const result = execute.mock.calls[0].result;
          assert.ok(result);
          await assert.rejects(result, { name: "DeterministicExecutorUnsupportedError" });
        } else {
          assert.equal(attempts[0].outcome_json.reason, "deterministic_verify_fallback");
          assert.equal(attempts[0].outcome_json.outcome, "refutes");
          assert.match(attempts[0].snapshot_identity_json.snapshot_sha256, /^[a-f0-9]{64}$/);
          assert.equal(attempts[0].resource_labels_json["deepsonar.job"], verifyJobId);
          assert.deepEqual(attempts[1].snapshot_identity_json, attempts[0].snapshot_identity_json);
          assert.deepEqual(attempts[1].resource_labels_json, attempts[0].resource_labels_json);
          const input = deterministicProvision.mock.calls[0].arguments[0];
          assert.equal(input.attemptId, attempts[0].id);
          assert.equal(input.trafficAudit?.enabled, true);
        }
        const current = attempts[attempts.length - 1];
        assert.deepEqual(provision.mock.calls.map(call => call.arguments[0].attemptId), [current.id]);
        assert.equal(provision.mock.calls[0].arguments[0].trafficAudit?.enabled, true);
        // 宿主按 Attempt 序号查找执行记录，交接后不得沿用上一轮的效果编号。
        const effects = await sql`
          SELECT effect_id, status, input_digest FROM job_attempt_effects
          WHERE attempt_id = ${current.id} AND effect_kind IN ('provision', 'agent_run') ORDER BY effect_kind`;
        assert.deepEqual(effects.map(effect => [effect.effect_id, effect.status]), [
          [`agent_run:${current.attempt_no}`, "settled"],
          [`provision:${current.attempt_no}`, "settled"],
        ]);

        for (const effect of effects) assert.equal(effect.input_digest, current.snapshot_identity_json.snapshot_sha256);

        // 会话按 Job/Attempt 冲突更新，单看最终条数会漏掉前置回落误写的旧会话。
        const sessions = await sql`
          SELECT s.attempt_id, s.status, s.ended_at, s.started_at >= e.created_at AS opened_after_admission
          FROM traffic_capture_sessions s
          JOIN job_attempts a ON a.id = s.attempt_id
          LEFT JOIN job_attempt_effects e ON e.attempt_id = a.id AND e.effect_kind = 'provision'
          WHERE s.job_id = ${verifyJobId} ORDER BY a.attempt_no`;
        assert.deepEqual(sessions.map(s => s.attempt_id), attempts.map(a => a.id));
        for (const session of sessions) {
          assert.equal(session.opened_after_admission, true);
          assert.ok(session.ended_at);
          assert.notEqual(session.status, "active");
        }
      });
    }

    await suite.test("调度器：交接后常规建箱在外部调用前失败，按新归属安排重试", async (t) => {
      const { verifyJobId } = await enqueueVerify(t);
      const stub = createTypedStubRunner(async command => ({ exitCode: 0, stdout: command, stderr: "" }));
      registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stub });
      // 走真实预算预检；建箱替身保证尚未发起任何外部创建。
      const mode = config.runtime.agentMode;
      t.after(() => {
        Object.assign(config.runtime, { agentMode: mode });
        Reflect.deleteProperty(runner, "supportsExternalCreateFence");
      });
      Object.assign(config.runtime, { agentMode: "real" });
      Object.assign(runner, { supportsExternalCreateFence: true });
      const provision = t.mock.method(runner, "provision", async (input: ProvisionInput) => {
        assert.equal(input.jobId, verifyJobId);
        throw new Error("SANDBOX_START_FAILED: 建箱前检查失败");
      });

      const job = await dispatch(verifyJobId);
      assert.equal(job.status, "pending", job.error);
      const attempts = await sql`
        SELECT id, attempt_no, status, phase, outcome_json, snapshot_identity_json, resource_labels_json
        FROM job_attempts WHERE job_id = ${verifyJobId} ORDER BY attempt_no`;
      assert.deepEqual(attempts.map(a => [a.attempt_no, a.status, a.outcome_json.reason]), [
        [1, "failed", "deterministic_verify_fallback"], [2, "failed", "provision_retry"], [3, "active", undefined],
      ]);
      assert.equal(attempts[2].phase, "preparing");
      assert.deepEqual(attempts[2].snapshot_identity_json, attempts[0].snapshot_identity_json);
      assert.deepEqual(attempts[2].resource_labels_json, attempts[0].resource_labels_json);
      assert.deepEqual(provision.mock.calls.map(call => call.arguments[0].attemptId), [attempts[1].id]);
      const [effect] = await sql`
        SELECT status, settlement_json FROM job_attempt_effects
        WHERE attempt_id = ${attempts[1].id} AND effect_id = 'provision:2'`;
      assert.equal(effect.status, "settled");
      assert.equal(effect.settlement_json.result, "never_started");
      assert.equal(effect.settlement_json.external_effect, false);
    });

    await suite.test("调度器：绑定人工断点的验证在首轮走常规路径，不进入确定性建箱", async (t) => {
      const { humanSnapshotDigest } = await import("./domains/job-control/human-continuation-store.js");
      const { HUMAN_CHECKPOINT_MANIFEST_VERSION } = await import("./domains/job-control/human-checkpoint-files.js");
      const { projectId, canvasId, verifyJobId } = await enqueueVerify(t, { continuation: true });
      const source = randomUUID(), attempt = randomUUID(), request = randomUUID();
      const reply = randomUUID(), received = randomUUID(), node = randomUUID();
      const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${verifyJobId}`;
      const manifest = {
        v: HUMAN_CHECKPOINT_MANIFEST_VERSION, job_id: source, attempt_id: attempt, request_id: request,
        snapshot_sha256: humanSnapshotDigest(job.agent_snapshot_json), mode: "structured", files: [],
      };
      // 直接构造数据库中已有的跨任务断点，检查消费端，不改变续做创建权限。
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, budget_execution_job_id)
        VALUES (${source}, ${projectId}, ${canvasId}, 'verify_finding', 'failed', ${sql.json(job.agent_snapshot_json)}, ${verifyJobId})`;
      await sql`UPDATE jobs SET budget_owner_job_id = ${source} WHERE id = ${verifyJobId}`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
        VALUES (${attempt}, ${source}, 1, 'failed', 'terminal')`;
      await sql`INSERT INTO job_execution_clocks (job_id, budget_ms, attempt_id) VALUES (${source}, 600000, ${attempt})`;
      await sql`INSERT INTO events (job_id, event_id, job_seq, attempt_id, type)
        VALUES (${source}, ${request}, 1, ${attempt}, 'human')`;
      await sql`INSERT INTO human_requests (id, source_event_id, project_id, canvas_id, job_id, attempt_id, status,
          payload_json, checkpoint_status, manifest_json, process_exited_at, resources_released_at, reply_message_id, close_reason)
        VALUES (${request}, ${request}, ${projectId}, ${canvasId}, ${source}, ${attempt}, 'closed',
          '{}', 'ready', ${sql.json(manifest)}, now(), now(), ${reply}, 'failed')`;
      await sql`INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status)
        VALUES (${node}, ${canvasId}, 'human', '断点回复', 'planned')`;
      await sql`INSERT INTO human_messages (id, canvas_id, human_node_id, target_kind, target_job_id, body, delivery_status, acknowledged_at)
        VALUES (${reply}, ${canvasId}, ${node}, 'job', ${source}, '继续', 'acknowledged', now()),
               (${received}, ${canvasId}, ${node}, 'job', ${verifyJobId}, '继续', 'acknowledged', now())`;
      await sql`INSERT INTO job_continuations (target_job_id, source_job_id, source_attempt_id, budget_owner_job_id,
          request_id, request_revision, mutation_id, input_sha256, checkpoint_sha256, reply_message_id, execution_reply_id)
        VALUES (${verifyJobId}, ${source}, ${attempt}, ${source}, ${request}, 0, ${randomUUID()},
          ${humanSnapshotDigest({ request })}, ${humanSnapshotDigest(manifest)}, ${reply}, ${received})`;

      const stub = createTypedStubRunner(async command => ({ exitCode: 0, stdout: command, stderr: "" }));
      const deterministic = t.mock.method(stub, "provision");
      const regular = t.mock.method(runner, "provision");
      const executor = registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stub });
      assert.ok(executor);
      const execute = t.mock.method(executor, "execute");
      const final = await dispatch(verifyJobId);
      assert.equal(final.status, "succeeded", final.error);
      assert.equal(execute.mock.callCount(), 0);
      assert.equal(deterministic.mock.callCount(), 0);
      const attempts = await sql`SELECT id, attempt_no FROM job_attempts WHERE job_id = ${verifyJobId}`;
      assert.deepEqual(attempts.map(a => a.attempt_no), [1]);
      assert.deepEqual(regular.mock.calls.map(call => call.arguments[0].attemptId), [attempts[0].id]);
    });

    await suite.test("#2069 托管建箱权限拒绝在清理前记录一次脱敏诊断，不执行命令", async t => {
      const { verifyJobId, projectId } = await enqueueVerify(t);
      const { readProvisionFailureEvidence } = await import("./provision-failure-evidence.js");
      const audit = async () => readProvisionFailureEvidence(sql, verifyJobId, projectId,
        [...await sql`SELECT id,state_json FROM job_attempts WHERE job_id=${verifyJobId}`]);
      const calls: string[] = [];
      const refused = new OpenSandboxRunner({
        async create() {
          return {
            id: "synthetic-rejected",
            async inspectSecurity() { throw new Error("private-inspect-data"); },
            async run() { assert.fail("不得运行来宾命令"); },
            async runAsync() { assert.fail("不得打开终端"); },
            async readFile() { assert.fail(); },
            async writeFile() { assert.fail(); },
            async getState() { return "Running"; },
            async kill() { calls.push(`kill:${(await audit()).length}`); },
            async close() { calls.push("close"); },
          };
        },
        async list() { assert.fail("不得按标签清理"); },
        async connect() { assert.fail(); },
      });
      registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: refused });
      const regular = t.mock.method(runner, "provision");
      const job = await dispatch(verifyJobId);
      assert.equal(job.sandbox_id, null);
      assert.equal(regular.mock.callCount(), 0);
      assert.deepEqual(calls, ["kill:1", "close"]);
      const evidence = await audit();
      assert.equal(evidence.length, 1);
      assert.equal(evidence[0]?.stage, "runtime_contract");
      assert.equal(evidence[0]?.session_observed, true);
      assert.doesNotMatch(JSON.stringify(evidence), /private-inspect-data/);
    });

    for (const reason of ["取消请求", "效果归属丢失"] as const) {
      await suite.test(`调度器：确定性建箱期间${reason}，销毁沙箱且不执行命令`, async (t) => {
        const { verifyJobId } = await enqueueVerify(t);
        const run = t.mock.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
        const stub = createTypedStubRunner(run);
        stub.provision = async input => {
          if (reason === "取消请求") {
            await requestAttemptCancel(sql, input.jobId, "建箱期间取消");
          } else {
            await sql`UPDATE job_attempt_effects SET status = 'unknown'
              WHERE attempt_id = ${input.attemptId} AND effect_kind = 'provision'`;
          }
          return { sandboxId: "late-sandbox" };
        };
        const destroy = t.mock.method(stub, "destroy");
        const regular = t.mock.method(runner, "provision");
        const executor = registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stub });
        assert.ok(executor);
        const execute = t.mock.method(executor, "execute");
        const job = await dispatch(verifyJobId);
        assert.equal(run.mock.callCount(), 0);
        assert.deepEqual(destroy.mock.calls.map(call => call.arguments[0].sandboxId), ["late-sandbox"]);
        assert.equal(regular.mock.callCount(), 0);
        const result = execute.mock.calls[0].result;
        assert.ok(result);
        await assert.rejects(result, { name: "DeterministicExecutorCancelledError", message: "verify_job_not_claimed_or_cancelled" });
        assert.equal(job.sandbox_id, null);
        assert.equal(await interruptProvision(verifyJobId), false);
        await createSqlJobLifecycleApplication(sql).cancelJob(verifyJobId, "收口测试取消请求");
      });
    }

    await suite.test("调度器：销毁期间取消导致交接落空，保留取消终态且不再建箱", async (t) => {
      const { verifyJobId } = await enqueueVerify(t, { allowEgress: true });
      const stub = createTypedStubRunner(async command => ({ exitCode: 0, stdout: command, stderr: "" }));
      stub.destroy = async () => {
        await createSqlJobLifecycleApplication(sql).cancelJob(verifyJobId, "交接前取消");
      };
      registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stub });
      const provision = t.mock.method(runner, "provision");
      const job = await dispatch(verifyJobId);
      assert.equal(job.status, "cancelled");
      assert.equal(job.error, "交接前取消");
      assert.equal(provision.mock.callCount(), 0);
      const attempts = await sql`SELECT attempt_no, status FROM job_attempts WHERE job_id = ${verifyJobId}`;
      assert.deepEqual(attempts.map(a => [a.attempt_no, a.status]), [[1, "cancelled"]]);
      const [session] = await sql`SELECT ended_at FROM traffic_capture_sessions WHERE job_id = ${verifyJobId}`;
      assert.ok(session.ended_at);
    });

    await suite.test("调度器：销毁失败时保留成功验证的沙箱归属供回收", async (t) => {
      const { verifyJobId } = await enqueueVerify(t);
      let calls = 0;
      const stub = createTypedStubRunner(async () => ({
        exitCode: 0, stdout: ++calls === 1 ? "clean control" : "MARKER_PG_INT_HIT", stderr: "",
      }));
      stub.destroy = async () => { throw new Error("模拟回收失败"); };
      registerProductionDeterministicVerifyExecutor({ agentMode: "real", runner: stub });
      const job = await dispatch(verifyJobId);
      assert.equal(job.status, "succeeded", job.error);
      const [attempt] = await sql`SELECT sandbox_id FROM job_attempts WHERE job_id = ${verifyJobId}`;
      assert.equal(attempt.sandbox_id, `sb-${verifyJobId}`);
    });

    await suite.test("证据追踪：仅接受平台验证记录绑定的 CAS 字节，拒绝无关摘要和普通角色引用", async (t) => {
      const { projectId, canvasId, findingId, fact } = await dispatchSupported(t);
      const verification = fact.verification;
      const det = verification.deterministic_verification;
      assert.equal(det.passed, true);
      assert.equal(det.control_baseline_verified, true);
      assert.equal(det.authorization_verified, true);
      assert.ok(det.attack_sha256 && det.control_sha256);

      // 无关字节也真实落盘，排除因对象不存在或 URI 与摘要不符而拒绝。
      const bytes = Buffer.from("另一份留存证据");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await getSharedAssetBlobStore().put(deterministicVerifyBlobUri(sha256), bytes);
      const forged = { ...verification, artifact_refs: [{ uri: `cas://sha256/${sha256}`, sha256 }] };
      const [other] = await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (${canvasId}, ${fact.job_id}, 'fact', '未绑定的摘要',
          ${sql.json({ verification: forged })}, 'open', 'unverified') RETURNING id`;

      // 补全普通角色的 Attempt、事件和 Artifact，确保拒绝点是 CAS 作用域而非来源缺失。
      const roleJobId = randomUUID();
      const attemptId = randomUUID();
      const artifactId = randomUUID();
      const roleFactId = randomUUID();
      const eventId = randomUUID();
      const roleFact = { verification: { ...verification, source_job_id: roleJobId, source_role: "test" }, artifact_id: artifactId };
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${roleJobId}, ${projectId}, ${canvasId}, 'test', 'succeeded', '{}')`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
        VALUES (${attemptId}, ${roleJobId}, 1, 'succeeded', 'terminal')`;
      await sql`INSERT INTO events (job_id, event_id, job_seq, attempt_id, type, payload_json)
        VALUES (${roleJobId}, ${eventId}, 1, ${attemptId}, 'fact', ${sql.json(roleFact)})`;
      await sql`INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (${roleFactId}, ${canvasId}, ${roleJobId}, 'fact', '普通角色引用', ${sql.json(roleFact)}, 'open', 'unverified')`;
      await sql`INSERT INTO artifacts (id, project_id, canvas_id, job_id, node_id, artifact_key, kind, source_event_id, source_operation)
        VALUES (${artifactId}, ${projectId}, ${canvasId}, ${roleJobId}, ${roleFactId}, ${artifactId}, 'fact', ${eventId}, 'emit_fact')`;

      const [finding] = await sql`SELECT * FROM findings WHERE id = ${findingId}`;
      const trace = await loadFactEvidenceTrace(sql, {
        ...finding, canvas_id: canvasId,
        raw_json: { verification_state: { subject_revision: verification.subject_revision, used_fact_ids: [fact.id, other.id, roleFactId] } },
      });
      assert.deepEqual(trace.facts.map(row => row.ref_id), [fact.id, other.id, roleFactId]);
      assert.equal(trace.facts[0].retained_bytes_verified, true);
      assert.equal(trace.facts[0].error_code, null);
      for (const index of [1, 2]) {
        assert.equal(trace.facts[index].retained_bytes_verified, false);
        assert.equal(trace.facts[index].recheckability_reason, "evidence_scope_mismatch");
      }
    });
  });
}

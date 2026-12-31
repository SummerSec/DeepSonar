import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { NoopRunner, type ProvisionInput, type RuntimeHost, type SandboxLimits, type SandboxRunner } from "@deepsonar/runtime-sandbox";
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

    const { ensureCanvasForTask } = await import("./core.js");
    const { registerProductionDeterministicVerifyExecutor } = await import("./deterministic-verify-executor.js");
    const { setManagedDeterministicExecutor } = await import("./verify-deterministic.js");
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
          SELECT id, attempt_no, status, phase, outcome_json FROM job_attempts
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
          const input = deterministicProvision.mock.calls[0].arguments[0];
          assert.equal(input.attemptId, attempts[0].id);
          assert.equal(input.trafficAudit?.enabled, true);
        }
        const current = attempts[attempts.length - 1];
        assert.deepEqual(provision.mock.calls.map(call => call.arguments[0].attemptId), [current.id]);
        assert.equal(provision.mock.calls[0].arguments[0].trafficAudit?.enabled, true);
        // 宿主按 Attempt 序号查找执行记录，交接后不得沿用上一轮的效果编号。
        const effects = await sql`
          SELECT effect_id, status FROM job_attempt_effects
          WHERE attempt_id = ${current.id} AND effect_kind IN ('provision', 'agent_run') ORDER BY effect_kind`;
        assert.deepEqual(effects.map(effect => [effect.effect_id, effect.status]), [
          [`agent_run:${current.attempt_no}`, "settled"],
          [`provision:${current.attempt_no}`, "settled"],
        ]);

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

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type {
  RuntimeHost,
  SandboxLimits,
  SandboxRunner,
} from "@deepsonar/runtime-sandbox";
import type { BlobStore } from "./blob-store/index.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

function createMemoryBlobStore(): BlobStore & { data: Map<string, Buffer> } {
  const data = new Map<string, Buffer>();
  return {
    kind: "fs",
    data,
    async put(key, bytes) {
      data.set(key, Buffer.from(bytes));
    },
    async get(key) {
      const value = data.get(key);
      if (!value) throw new Error(`blob not found: ${key}`);
      return value;
    },
    async exists(key) {
      return data.has(key);
    },
    async delete(key) {
      return data.delete(key);
    },
    async materializeLocal(key) {
      return `/virtual/${key}`;
    },
  };
}

function createTypedStubRunner(options: {
  onProvision?: (jobId: string) => void;
  onDestroy?: () => void;
  runImpl: (command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}): SandboxRunner {
  const host: RuntimeHost = {
    async run(command) {
      return options.runImpl(command);
    },
    async runAsync() {
      throw new Error("unsupported in deterministic verify test");
    },
    async uploadFile() {},
    async readWorkspaceFile() {
      return Buffer.alloc(0);
    },
    async writeHumanInboxFile() {},
  };
  return {
    async provision(input) {
      options.onProvision?.(input.jobId);
      const handle = { sandboxId: `sb-${input.jobId}` };
      return handle;
    },
    async cancelProvision() {},
    async destroy() {
      options.onDestroy?.();
    },
    async isAlive() {
      return true;
    },
    async openTerminal() {
      throw new Error("unsupported in deterministic verify test");
    },
    hostOf() {
      return host;
    },
    async ensureHost() {
      return host;
    },
    async listResources() {
      return [];
    },
    async destroyResource() {},
  };
}

if (!testDatabaseUrl) {
  test("Deterministic verify PostgreSQL integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("确定性 PoC 验证器 PG 集成：落库 platform_verifier Job、Fact、tested_by 边、CAS BlobStore 并收口 verify_finding", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("./db.js");
    const { ensureCanvasForTask } = await import("./core.js");
    const { registerProductionDeterministicVerifyExecutor } = await import("./deterministic-verify-executor.js");
    const { executeDeterministicVerifyJob, setManagedDeterministicExecutor } = await import("./verify-deterministic.js");
    await migrate();

    const projectId = randomUUID();
    const originJobId = randomUUID();
    const verifyJobId = randomUUID();
    const attemptId = randomUUID();
    const findingId = randomUUID();
    const imageRef =
      "registry.example/deepsonar-base@sha256:0000000000000000000000000000000000000000000000000000000000000002";
    const limits: SandboxLimits = {
      cpu: 1,
      memoryMiB: 512,
      pidsLimit: 128,
      capDropAll: true,
      noNewPrivileges: true,
    };

    try {
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'det-verify-int', ${sql.json({ rules: { hubEnabled: false } })})`;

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
        target_scope: "https://target.example/api",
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
      };

      const snapshot = {
        network_policy: { allow_egress: false },
        runtime_image: { image_key: "deepsonar-base", image_ref: imageRef },
        task_contract: {
          schema_version: 1,
          template_id: "blackbox",
          template_version: 1,
          objective: "Verify finding deterministically",
          targets: ["https://target.example"],
          scope: ["Authorized test target only"],
          acceptance: ["Differential oracle satisfied"],
          evidence: ["Deterministic replay observation"],
          baseline: "rev-int",
          required_actions: ["read"],
          allowed_actions: ["read"],
        },
        sandbox_limits: {
          cpu: limits.cpu,
          memoryMiB: limits.memoryMiB,
          pidsLimit: limits.pidsLimit,
          capDropAll: limits.capDropAll,
          noNewPrivileges: limits.noNewPrivileges,
        },
      };

      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
        VALUES (
          ${verifyJobId}, ${projectId}, ${canvasId}, ${findingId},
          'verify_finding', 'claimed',
          ${sql.json({ deterministic_poc: spec })},
          ${sql.json(snapshot)}
        )`;

      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, state_json)
        VALUES (
          ${attemptId}, ${verifyJobId}, 1, 'active', 'preparing',
          ${sql.json({
            version: 1,
            attempt_id: attemptId,
            job_id: verifyJobId,
            status: "active",
            phase: "preparing",
            cancel_requested: false,
            sandbox_id: null,
            session_id: null,
            session_file: null,
          })}
        )`;

      const [jobRow] = await sql`SELECT * FROM jobs WHERE id = ${verifyJobId}`;
      const blobStore = createMemoryBlobStore();

      let runCount = 0;
      let destroyed = 0;
      const stubRunner = createTypedStubRunner({
        onDestroy: () => {
          destroyed += 1;
        },
        async runImpl() {
          runCount += 1;
          return runCount === 1
            ? { exitCode: 0, stdout: "clean control", stderr: "" }
            : { exitCode: 0, stdout: "MARKER_PG_INT_HIT", stderr: "" };
        },
      });

      registerProductionDeterministicVerifyExecutor({
        agentMode: "real",
        runner: stubRunner,
        blobStore,
      });

      const result = await executeDeterministicVerifyJob(jobRow as Record<string, unknown>, attemptId);
      assert.equal(result.settled, true);
      assert.equal(result.status, "succeeded");
      assert.equal(result.outcome, "supports");
      assert.ok(result.verifierJobId);
      assert.ok(result.factNodeId);
      assert.equal(destroyed, 1);

      const attackUri = result.fact?.artifact_refs[0]?.uri ?? "";
      assert.match(attackUri, /^cas:\/\/sha256\/[0-9a-f]{64}$/);
      const sha256 = attackUri.slice("cas://sha256/".length);
      const storedBytes = await blobStore.get(`deterministic-verify/sha256/${sha256.slice(0, 2)}/${sha256}`);
      assert.equal(createHash("sha256").update(storedBytes).digest("hex"), sha256);

      const [verifierJob] = await sql`SELECT type, status, parent_job_id FROM jobs WHERE id = ${result.verifierJobId}`;
      assert.equal(verifierJob?.type, "platform_verifier");
      assert.equal(verifierJob?.status, "succeeded");
      assert.equal(verifierJob?.parent_job_id, verifyJobId);

      const [factNode] = await sql`SELECT node_type, job_id FROM canvas_nodes WHERE id = ${result.factNodeId}`;
      assert.equal(factNode?.node_type, "fact");
      assert.equal(factNode?.job_id, result.verifierJobId);

      const [edge] = await sql`
        SELECT edge_type FROM canvas_edges
        WHERE canvas_id = ${canvasId}
          AND from_node_id = ${findingNode.id}
          AND to_node_id = ${result.factNodeId}
          AND edge_type = 'tested_by'`;
      assert.equal(edge?.edge_type, "tested_by");

      const [finalVerifyJob] = await sql`SELECT status, sandbox_id FROM jobs WHERE id = ${verifyJobId}`;
      assert.equal(finalVerifyJob?.status, "succeeded");
      assert.equal(finalVerifyJob?.sandbox_id, null);

      const [finalFinding] = await sql`SELECT verify_status FROM findings WHERE id = ${findingId}`;
      assert.equal(finalFinding?.verify_status, "confirmed");

      const [effectRow] = await sql`
        SELECT effect_kind, status FROM job_attempt_effects
        WHERE attempt_id = ${attemptId} AND effect_kind = 'provision'
        ORDER BY created_at DESC
        LIMIT 1`;
      assert.equal(effectRow?.effect_kind, "provision");
      assert.equal(effectRow?.status, "settled");

      const [roundRow] = await sql`
        SELECT final_outcome FROM finding_verification_rounds
        WHERE finding_id = ${findingId} AND verify_job_id = ${verifyJobId}
        ORDER BY created_at DESC
        LIMIT 1`;
      assert.ok(roundRow, "必须生成并落盘 finding_verification_rounds 轮次记录");
      assert.equal(roundRow.final_outcome, "confirmed");
    } finally {
      setManagedDeterministicExecutor(null);
      await sql.end({ timeout: 5 });
    }
  });
}

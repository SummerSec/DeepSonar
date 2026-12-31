import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { SandboxLimits } from "@deepsonar/runtime-sandbox";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("Deterministic verify PostgreSQL integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("确定性 PoC 验证器 PG 集成：落库 platform_verifier Job、Fact、tested_by 边并收口 verify_finding", async () => {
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

    let canvasId: string | null = null;
    try {
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'det-verify-int', ${sql.json({ rules: { hubEnabled: false } })})`;

      canvasId = await ensureCanvasForTask({
        projectId,
        title: "det-verify-canvas",
        target: { goal: "verify deterministic executor integration" },
      });

      const [findingNode] = await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (${canvasId}, ${originJobId}, 'finding', 'det-verify-finding', ${sql.json({})}, 'open', 'unverified')
        RETURNING id`;

      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${originJobId}, ${projectId}, ${canvasId}, 'recon', 'succeeded', ${sql.json({})}, ${sql.json({})})`;

      await sql`
        INSERT INTO findings (id, project_id, canvas_id, job_id, node_id, title, severity, status, raw_json)
        VALUES (
          ${findingId}, ${projectId}, ${canvasId}, ${originJobId}, ${findingNode.id},
          'det-verify-finding', 'medium', 'open',
          ${sql.json({ severity: "medium", verification_state: { subject_revision: "rev-int" } })}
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
        allow_egress: false,
        runtime_image: { image_key: "deepsonar-base", image_ref: imageRef },
        task_contract: {
          targets: ["https://target.example"],
          required_actions: ["read"],
          allowed_actions: ["read"],
        },
        sandbox_limits: limits,
      };

      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
        VALUES (
          ${verifyJobId}, ${projectId}, ${canvasId}, ${findingId},
          'verify_finding', 'claimed',
          ${sql.json({ deterministic_poc: spec })},
          ${sql.json(snapshot as never)}
        )`;

      await sql`
        INSERT INTO job_attempts (id, job_id, project_id, status)
        VALUES (${attemptId}, ${verifyJobId}, ${projectId}, 'claiming')`;

      const [jobRow] = await sql`SELECT * FROM jobs WHERE id = ${verifyJobId}`;

      let runCount = 0;
      let destroyed = 0;
      const fakeRunner = {
        async provision(input: { jobId: string }) {
          return { sandboxId: `sb-${input.jobId}` };
        },
        async cancelProvision() {},
        async destroy() {
          destroyed += 1;
        },
        async isAlive() {
          return true;
        },
        async openTerminal() {
          throw new Error("unsupported");
        },
        hostOf() {
          return undefined;
        },
        async ensureHost() {
          return {
            async run() {
              runCount += 1;
              return runCount === 1
                ? { exitCode: 0, stdout: "clean control", stderr: "" }
                : { exitCode: 0, stdout: "MARKER_PG_INT_HIT", stderr: "" };
            },
            async runAsync() {
              throw new Error("unsupported");
            },
            async uploadFile() {},
            async readWorkspaceFile() {
              return Buffer.alloc(0);
            },
            async writeHumanInboxFile() {},
          };
        },
        async listResources() {
          return [];
        },
        async destroyResource() {},
      };

      registerProductionDeterministicVerifyExecutor({
        agentMode: "real",
        runner: fakeRunner as never,
      });

      const result = await executeDeterministicVerifyJob(jobRow as Record<string, unknown>, attemptId);
      assert.equal(result.settled, true);
      assert.equal(result.status, "succeeded");
      assert.equal(result.outcome, "supports");
      assert.ok(result.verifierJobId);
      assert.ok(result.factNodeId);
      assert.equal(destroyed, 1);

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

      const [finalVerifyJob] = await sql`SELECT status FROM jobs WHERE id = ${verifyJobId}`;
      assert.equal(finalVerifyJob?.status, "succeeded");
    } finally {
      setManagedDeterministicExecutor(null);
      await sql.end({ timeout: 5 });
    }
  });
}

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createSandboxManagedDeterministicExecutor,
  registerProductionDeterministicVerifyExecutor,
} from "./deterministic-verify-executor.js";
import {
  executeDeterministicVerifyJob,
  getManagedDeterministicExecutor,
  setManagedDeterministicExecutor,
} from "./verify-deterministic.js";

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const ORIGIN_JOB_ID = "00000000-0000-4000-8000-000000000010";
const VERIFY_JOB_ID = "00000000-0000-4000-8000-000000000020";
const VERIFIER_JOB_ID = "00000000-0000-4000-8000-000000000030";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000000040";
const FINDING_ID = "00000000-0000-4000-8000-000000000050";
const IMAGE_REF =
  "registry.example/deepsonar-base@sha256:0000000000000000000000000000000000000000000000000000000000000001";

function makeSpec(overrides?: Record<string, unknown>) {
  return {
    schema_version: 1,
    runtime_image_key: "deepsonar-base",
    subject_revision: "rev-2056",
    target_scope: "https://target.example/api",
    replay_command: { argv: ["echo", "attack-marker"] },
    expected_oracle: {
      kind: "differential_response",
      attack_must_contain: "MARKER_PROD_EXECUTOR_HIT",
      require_distinct_body_digest: true,
    },
    control_baseline: {
      description: "clean baseline",
      replay_command: { argv: ["echo", "clean-baseline"] },
    },
    replay_policy: "safe_replay",
    effect_state: "read_only",
    ...overrides,
  };
}

function makeFinding(overrides?: Record<string, unknown>) {
  return {
    id: FINDING_ID,
    project_id: PROJECT_ID,
    job_id: ORIGIN_JOB_ID,
    node_id: "node-finding-2056",
    raw_json: {
      severity: "medium",
      verification_state: { subject_revision: "rev-2056" },
    },
    ...overrides,
  };
}

function makeJob(overrides?: Record<string, unknown>) {
  return {
    id: VERIFY_JOB_ID,
    project_id: PROJECT_ID,
    canvas_id: "canvas-2056",
    finding_id: FINDING_ID,
    type: "verify_finding",
    payload_json: { deterministic_poc: makeSpec() },
    agent_snapshot_json: {
      allow_egress: false,
      runtime_image: {
        image_key: "deepsonar-base",
        image_ref: IMAGE_REF,
      },
      task_contract: { targets: ["https://target.example"] },
      target_authorization: {
        target_id: "https://target.example",
        verified: true,
      },
      sandbox_limits: { cpus: 1, memory_mb: 512, timeout_sec: 30 },
    },
    ...overrides,
  };
}

test("生产启动装配路径：index.ts 调用 registerProductionDeterministicVerifyExecutor", () => {
  const indexSource = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.ok(
    indexSource.includes("registerProductionDeterministicVerifyExecutor()"),
    "apps/scheduler/src/index.ts 必须在启动装配路径调用 registerProductionDeterministicVerifyExecutor()",
  );
});

test("执行器不可用时：不可回退错误仍触发 blocked，普通合格规范才 fallback", async () => {
  try {
    setManagedDeterministicExecutor(null);
    assert.equal(getManagedDeterministicExecutor(), null);

    const neverRes = await executeDeterministicVerifyJob(
      makeJob({ payload_json: { deterministic_poc: makeSpec({ replay_policy: "never" }) } }),
      ATTEMPT_ID,
      { loadFinding: async () => makeFinding() },
    );
    assert.equal(neverRes.status, "blocked");
    assert.ok(neverRes.error_codes.includes("replay_policy_never"));

    const effectRes = await executeDeterministicVerifyJob(
      makeJob({ payload_json: { deterministic_poc: makeSpec({ effect_state: "effect_pending" }) } }),
      ATTEMPT_ID,
      { loadFinding: async () => makeFinding() },
    );
    assert.equal(effectRes.status, "blocked");
    assert.ok(effectRes.error_codes.includes("replay_forbidden_effect_unknown"));

    const scopeRes = await executeDeterministicVerifyJob(
      makeJob({ payload_json: { deterministic_poc: makeSpec({ target_scope: "https://evil.example/api" }) } }),
      ATTEMPT_ID,
      { loadFinding: async () => makeFinding() },
    );
    assert.equal(scopeRes.status, "blocked");
    assert.ok(scopeRes.error_codes.includes("target_scope_out_of_bounds"));

    const fallbackRes = await executeDeterministicVerifyJob(makeJob(), ATTEMPT_ID, {
      loadFinding: async () => makeFinding(),
    });
    assert.equal(fallbackRes.status, "fallback");
    assert.ok(fallbackRes.error_codes.includes("executor_unavailable"));
  } finally {
    setManagedDeterministicExecutor(null);
  }
});

test("生产注册路径：real 模式注册受管沙箱执行器、运行触发/对照、落库并销毁沙箱", async () => {
  const executedCommands: string[] = [];
  const provisionedInputs: Array<{ image: string; network: string }> = [];
  let destroyedCount = 0;

  const fakeRunner = {
    async provision(input: { jobId: string; attemptId: string; image: string; network: string }) {
      provisionedInputs.push({ image: input.image, network: input.network });
      return { sandboxId: `sb-${input.jobId}` };
    },
    async cancelProvision() {},
    async destroy() {
      destroyedCount += 1;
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
        async run(command: string) {
          executedCommands.push(command);
          return executedCommands.length === 1
            ? { exitCode: 0, stdout: "MARKER_PROD_EXECUTOR_HIT", stderr: "" }
            : { exitCode: 0, stdout: "clean baseline output", stderr: "" };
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

  try {
    const registered = registerProductionDeterministicVerifyExecutor({
      agentMode: "real",
      runner: fakeRunner as never,
    });
    assert.ok(registered !== null);
    assert.equal(getManagedDeterministicExecutor(), registered);

    let persistedCount = 0;
    const res = await executeDeterministicVerifyJob(makeJob(), ATTEMPT_ID, {
      verifierJobId: VERIFIER_JOB_ID,
      loadFinding: async () => makeFinding(),
      enterRunning: async () => true,
      persistAndFinalize: async () => {
        persistedCount += 1;
        return { settled: true, factNodeId: "fact-prod-2056" };
      },
    });
    assert.equal(res.settled, true);
    assert.equal(res.status, "succeeded");
    assert.equal(res.outcome, "supports");
    assert.equal(res.factNodeId, "fact-prod-2056");
    assert.equal(persistedCount, 1);
    assert.equal(provisionedInputs.length, 1);
    assert.equal(provisionedInputs[0]?.image, IMAGE_REF);
    assert.equal(provisionedInputs[0]?.network, "none");
    assert.equal(destroyedCount, 1);
    assert.equal(executedCommands.length, 2);

    // 未授权上下文必须 fail closed 且不启动沙箱
    const deniedExec = createSandboxManagedDeterministicExecutor({ runner: fakeRunner as never });
    const deniedPair = await deniedExec.execute({
      spec: makeSpec() as never,
      findingId: FINDING_ID,
      verifierJobId: "verifier-denied",
      context: {
        runtimeImageKey: "deepsonar-base",
        runtimeImageRef: IMAGE_REF,
        allowEgress: false,
        authorizationVerified: false,
      },
    });
    assert.equal(deniedPair.attack.authorization_verified, false);
    assert.equal(provisionedInputs.length, 1, "未授权上下文严禁调用 runner.provision");
  } finally {
    setManagedDeterministicExecutor(null);
  }
});

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NoopRunner, requireOpenSandboxLimits, type ProvisionInput, type RuntimeHost, type SandboxLimits, type SandboxRunner, type TrafficAuditProvisionConfig } from "@deepsonar/runtime-sandbox";
import type { DeterministicPocSpec } from "@deepsonar/shared-types";
import { TaskContract } from "@deepsonar/shared-types";
import {
  createSandboxManagedDeterministicExecutor,
  registerProductionDeterministicVerifyExecutor,
} from "./deterministic-verify-executor.js";
import {
  REFERENCE_TARGET_ADAPTER,
  TARGET_AUTHORIZATION_PROTOCOL,
} from "./domains/target-authorization/contract.js";
import { taskContractDigest } from "./task-outcome-snapshot.js";
import {
  executeDeterministicVerifyJob,
  getManagedDeterministicExecutor,
  setManagedDeterministicExecutor,
} from "./verify-deterministic.js";
import { runManagedDeterministicVerification } from "./deterministic-poc-verifier.js";
import { interruptProvision } from "./domains/job-attempt/provision-cancellation.js";

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const ORIGIN_JOB_ID = "00000000-0000-4000-8000-000000000010";
const VERIFY_JOB_ID = "00000000-0000-4000-8000-000000000020";
const VERIFIER_JOB_ID = "00000000-0000-4000-8000-000000000030";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000000040";
const FINDING_ID = "00000000-0000-4000-8000-000000000050";
const IMAGE_REF =
  "registry.example/deepsonar-base@sha256:0000000000000000000000000000000000000000000000000000000000000001";
const SHA256_A = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const VALID_LIMITS: SandboxLimits = {
  cpu: 1,
  memoryMiB: 512,
  pidsLimit: 128,
  capDropAll: true,
  noNewPrivileges: true,
};

const DEFAULT_TASK_CONTRACT = TaskContract.parse({
  schema_version: 1,
  template_id: "blackbox",
  template_version: 1,
  objective: "Verify finding deterministically",
  targets: ["https://target.example"],
  scope: ["Authorized test target only"],
  acceptance: ["Differential oracle satisfied"],
  evidence: ["Deterministic replay observation"],
  baseline: "rev-2056",
  required_actions: ["read"],
  allowed_actions: ["read"],
});

function makeTargetAuthSnapshot(overrides?: Record<string, unknown>) {
  return {
    protocol: TARGET_AUTHORIZATION_PROTOCOL,
    authority_id: "auth-1",
    config_identity: SHA256_A,
    adapter: REFERENCE_TARGET_ADAPTER,
    project_id: PROJECT_ID,
    target_id: "target-2056",
    principal_id: "principal-1",
    tenant: "tenant-1",
    role: "tester",
    resource: "https://target.example",
    requested_actions: ["read"],
    prerequisite_ids: [],
    content_sha256: SHA256_A,
    task_contract_sha256: taskContractDigest(DEFAULT_TASK_CONTRACT),
    revision: SHA256_A,
    authority_revision: "rev-1",
    decision_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function makeSpec(overrides?: Partial<DeterministicPocSpec>): DeterministicPocSpec {
  return {
    schema_version: 1,
    runtime_image_key: "deepsonar-base",
    subject_revision: "rev-2056",
    target_scope: "https://target.example/api",
    replay_command: { argv: ["echo", "attack-marker"], workdir: "sub/attack" },
    expected_oracle: {
      kind: "differential_response",
      attack_must_contain: "MARKER_PROD_EXECUTOR_HIT",
      require_distinct_body_digest: true,
    },
    control_baseline: {
      description: "clean baseline",
      replay_command: { argv: ["echo", "clean-baseline"], workdir: "sub/control" },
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
      network_policy: { allow_egress: false },
      runtime_image: {
        image_key: "deepsonar-base",
        image_ref: IMAGE_REF,
        contract_version: "2026-01",
        tools_manifest_sha256: SHA256_A,
      },
      runtime_knobs: { provision_timeout_sec: 45 },
      task_contract: DEFAULT_TASK_CONTRACT,
      target_authorization: makeTargetAuthSnapshot(),
      sandbox_limits: VALID_LIMITS,
    },
    ...overrides,
  };
}

test("生产启动装配路径：index.ts 调用 registerProductionDeterministicVerifyExecutor", () => {
  const indexSource = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(indexSource, /registerProductionDeterministicVerifyExecutor\(\{\s*runner\s*\}\);/);
});

test("执行器不可用时：全部 4 类不可回退错误均返回 blocked，普通合格规范才 fallback", async () => {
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

    // 过期 target_authorization 也必须在检查 executor 前返回 blocked
    const expiredAuthJob = makeJob({
      agent_snapshot_json: {
        ...(makeJob().agent_snapshot_json as Record<string, unknown>),
        target_authorization: makeTargetAuthSnapshot({
          decision_expires_at: new Date(Date.now() - 60_000).toISOString(),
        }),
      },
    });
    const authRes = await executeDeterministicVerifyJob(expiredAuthJob, ATTEMPT_ID, {
      loadFinding: async () => makeFinding(),
    });
    assert.equal(authRes.status, "blocked");
    assert.ok(authRes.error_codes.includes("authorization_not_verified"));

    // 畸形 task_contract 必须 fail closed 返回 blocked
    const badContractJob = makeJob({
      agent_snapshot_json: {
        ...(makeJob().agent_snapshot_json as Record<string, unknown>),
        task_contract: { targets: ["https://target.example"] },
        target_authorization: undefined,
      },
    });
    const badContractRes = await executeDeterministicVerifyJob(badContractJob, ATTEMPT_ID, {
      loadFinding: async () => makeFinding(),
    });
    assert.equal(badContractRes.status, "blocked");
    assert.ok(badContractRes.error_codes.includes("authorization_not_verified"));

    // target_authorization.task_contract_sha256 与冻结 task_contract 失配必须返回 blocked
    const mismatchedAuthJob = makeJob({
      agent_snapshot_json: {
        ...(makeJob().agent_snapshot_json as Record<string, unknown>),
        target_authorization: makeTargetAuthSnapshot({
          task_contract_sha256: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        }),
      },
    });
    const mismatchedAuthRes = await executeDeterministicVerifyJob(mismatchedAuthJob, ATTEMPT_ID, {
      loadFinding: async () => makeFinding(),
    });
    assert.equal(mismatchedAuthRes.status, "blocked");
    assert.ok(mismatchedAuthRes.error_codes.includes("authorization_not_verified"));

    // 无 task_contract 且无 target_authorization 的普通任务回落常规 verify_finding，不阻断
    const noContractJob = makeJob({
      agent_snapshot_json: {
        ...(makeJob().agent_snapshot_json as Record<string, unknown>),
        task_contract: undefined,
        target_authorization: undefined,
      },
    });
    const noContractRes = await executeDeterministicVerifyJob(noContractJob, ATTEMPT_ID, {
      loadFinding: async () => makeFinding(),
    });
    assert.equal(noContractRes.status, "fallback");

    const fallbackRes = await executeDeterministicVerifyJob(makeJob(), ATTEMPT_ID, {
      loadFinding: async () => makeFinding(),
    });
    assert.equal(fallbackRes.status, "fallback");
    assert.ok(fallbackRes.error_codes.includes("executor_unavailable"));
  } finally {
    setManagedDeterministicExecutor(null);
  }
});

test("生产注册路径：control 先于 attack、真实 SandboxLimits/归属标签/workdir 透传、异常仍销毁沙箱", async () => {
  const calls: Array<{ command: string; cwd?: string }> = [];
  const provisionedInputs: ProvisionInput[] = [];
  let destroyedCount = 0;

  const host: RuntimeHost = {
    async run(command: string, options?: { cwd?: string }) {
      calls.push({ command, ...(options?.cwd ? { cwd: options.cwd } : {}) });
      // 第 1 次必须是 control，第 2 次才是 attack
      return calls.length === 1
        ? { exitCode: 0, stdout: "clean baseline output", stderr: "" }
        : { exitCode: 0, stdout: "MARKER_PROD_EXECUTOR_HIT", stderr: "" };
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

  const fakeRunner: SandboxRunner = {
    async provision(input: ProvisionInput) {
      // 直接复用 OpenSandbox 真实限制校验函数，确保缺失 pidsLimit 等会被拦截
      requireOpenSandboxLimits(input.limits);
      provisionedInputs.push(input);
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
      return host;
    },
    async listResources() {
      return [];
    },
    async destroyResource() {},
  };

  try {
    const registered = registerProductionDeterministicVerifyExecutor({
      agentMode: "real",
      runner: fakeRunner,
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
    assert.equal(persistedCount, 1);
    assert.equal(provisionedInputs.length, 1);
    assert.equal(provisionedInputs[0]?.jobId, VERIFY_JOB_ID);
    assert.equal(provisionedInputs[0]?.attemptId, ATTEMPT_ID);
    assert.equal(provisionedInputs[0]?.resourceLabels?.["deepsonar.job"], VERIFY_JOB_ID);
    assert.equal(provisionedInputs[0]?.resourceLabels?.["deepsonar.attempt"], ATTEMPT_ID);
    assert.equal(provisionedInputs[0]?.provisionTimeoutSec, 45);
    assert.equal(provisionedInputs[0]?.expectedContract, "2026-01");
    assert.equal(provisionedInputs[0]?.expectedToolsManifestSha256, SHA256_A);
    assert.equal(provisionedInputs[0]?.limits?.pidsLimit, 128);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.cwd, "/workspace/sub/control");
    assert.equal(calls[1]?.cwd, "/workspace/sub/attack");
    assert.equal(destroyedCount, 1);

    // 缺少 pidsLimit 必须在调用 provision 前 fail closed
    const exec = createSandboxManagedDeterministicExecutor({ runner: fakeRunner });
    const missingPids = await exec.execute({
      spec: makeSpec(),
      findingId: FINDING_ID,
      verifierJobId: "verifier-missing-pids",
      context: {
        verifyJobId: VERIFY_JOB_ID,
        attemptId: ATTEMPT_ID,
        runtimeImageKey: "deepsonar-base",
        runtimeImageRef: IMAGE_REF,
        allowEgress: false,
        authorizationVerified: true,
        sandboxLimits: { ...VALID_LIMITS, pidsLimit: 0 },
      },
    });
    assert.equal(missingPids.attack.exit_code, 126);
    assert.match(missingPids.attack.stderr, /pidsLimit/);
    assert.equal(provisionedInputs.length, 1);

    // 4 类不支持的子能力必须在调用 provision 前 fail closed（provision 调用次数保持为 1）
    const unsupportedSpecs: DeterministicPocSpec[] = [
      makeSpec({
        expected_oracle: {
          kind: "oast_receipt",
          channel: "http",
          correlation_token: "ds-oast-token-9876543210",
          min_receipts: 1,
          require_zero_control_receipts: true,
        },
      }),
      makeSpec({
        expected_oracle: {
          kind: "differential_response",
          attack_must_contain: "MARKER",
          attack_status_code: 200,
          require_distinct_body_digest: true,
        },
      }),
      makeSpec({
        expected_oracle: {
          kind: "log_pattern",
          stream: "logcat",
          pattern: "BOOM",
          match_mode: "literal",
          must_not_match_control: true,
        },
      }),
      makeSpec({
        replay_command: { argv: ["echo", "hi"], env_keys: ["API_KEY"] },
      }),
    ];
    for (const unsupportedSpec of unsupportedSpecs) {
      const denied = await executeDeterministicVerifyJob(
        makeJob({ payload_json: { deterministic_poc: unsupportedSpec } }),
        ATTEMPT_ID,
        {
          executor: exec,
          loadFinding: async () => makeFinding(),
          persistAndFinalize: async () => assert.fail("不支持的子能力不得落库"),
        },
      );
      assert.equal(denied.status, "fallback");
      assert.equal(denied.outcome, "inconclusive");
      assert.ok(denied.error_codes.includes("executor_unavailable"));
    }
    assert.equal(provisionedInputs.length, 1, "不支持的子能力不得调用 runner.provision");

    // 沙箱执行抛错时仍必须 destroy
    const throwingHost: RuntimeHost = {
      ...host,
      async run() {
        throw new Error("boom");
      },
    };
    const throwingRunner: SandboxRunner = {
      ...fakeRunner,
      async ensureHost() {
        return throwingHost;
      },
    };
    const throwingExec = createSandboxManagedDeterministicExecutor({ runner: throwingRunner });
    await assert.rejects(() =>
      throwingExec.execute({
        spec: makeSpec(),
        findingId: FINDING_ID,
        verifierJobId: "verifier-throw",
        context: {
          verifyJobId: VERIFY_JOB_ID,
          attemptId: ATTEMPT_ID,
          runtimeImageKey: "deepsonar-base",
          runtimeImageRef: IMAGE_REF,
          allowEgress: false,
          authorizationVerified: true,
          sandboxLimits: VALID_LIMITS,
        },
      }),
    );
    assert.equal(destroyedCount, 2, "run 抛错时 finally 仍必须调用 destroy");
  } finally {
    setManagedDeterministicExecutor(null);
  }
});

test("allow_egress=true 透传 egress 与 trafficAudit、destroy 失败保留 sandbox_id、只读卷前置回落零建箱", async () => {
  const provisionedInputs: ProvisionInput[] = [];
  let onDestroyedCalls = 0;

  const host: RuntimeHost = {
    async run() {
      return { exitCode: 0, stdout: "MARKER_EGRESS_HIT", stderr: "" };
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

  const runner: SandboxRunner = {
    async provision(input: ProvisionInput) {
      provisionedInputs.push(input);
      return { sandboxId: `sb-egress-${input.jobId}` };
    },
    async cancelProvision() {},
    async destroy() {
      throw new Error("destroy failed intentionally");
    },
    async isAlive() {
      return true;
    },
    async openTerminal() {
      throw new Error("unsupported");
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

  const trafficAudit: TrafficAuditProvisionConfig = {
    enabled: true,
    allowTlsDecryption: false,
  };

  const exec = createSandboxManagedDeterministicExecutor({ runner });
  const runResult = await exec.execute({
    spec: makeSpec(),
    findingId: FINDING_ID,
    verifierJobId: "verifier-egress",
    context: {
      verifyJobId: VERIFY_JOB_ID,
      attemptId: ATTEMPT_ID,
      runtimeImageKey: "deepsonar-base",
      runtimeImageRef: IMAGE_REF,
      allowEgress: true,
      authorizationVerified: true,
      requireRuntimeManual: true,
      sandboxLimits: VALID_LIMITS,
      trafficAudit,
      onDestroyed: async () => {
        onDestroyedCalls += 1;
      },
    },
  });

  assert.ok(runResult.attack);
  assert.equal(provisionedInputs.length, 1);
  assert.equal(provisionedInputs[0]?.network, "egress");
  assert.equal(provisionedInputs[0]?.requireRuntimeManual, true);
  assert.ok(provisionedInputs[0]?.trafficAudit, "allow_egress=true 时必须透传 trafficAudit");
  assert.equal(onDestroyedCalls, 0, "destroy 抛错时不得调用 onDestroyed，须保留 sandbox_id");

  // workspace_snapshots 冻结快照必须在 beforeProvision / runner.provision 之前 fallback
  const wsJob = makeJob({
    agent_snapshot_json: {
      ...(makeJob().agent_snapshot_json as Record<string, unknown>),
      workspace_snapshots: [{ snapshot_id: "ws-1", mount_path: "/workspace/snap" }],
    },
  });
  const wsRes = await executeDeterministicVerifyJob(wsJob, ATTEMPT_ID, {
    executor: exec,
    loadFinding: async () => makeFinding(),
  });
  assert.equal(wsRes.status, "fallback");
  assert.equal(wsRes.outcome, "inconclusive");
  assert.ok(wsRes.error_codes.includes("executor_unavailable"));

  // shared_assets 初始交付卷必须在 beforeProvision / runner.provision 之前 fallback
  const saJob = makeJob({
    agent_snapshot_json: {
      ...(makeJob().agent_snapshot_json as Record<string, unknown>),
      shared_assets_isolation_mode: "independent_review",
      shared_assets: [
        {
          asset_id: "asset-1",
          version_id: "ver-1",
          logical_path: "poc/input.bin",
          sha256: SHA256_A,
          size_bytes: 16,
          initial_delivery: true,
          delivery_mode: "initial",
        },
      ],
    },
  });
  const saRes = await executeDeterministicVerifyJob(saJob, ATTEMPT_ID, {
    executor: exec,
    loadFinding: async () => makeFinding(),
  });
  assert.equal(saRes.status, "fallback");
  assert.equal(saRes.outcome, "inconclusive");
  assert.ok(saRes.error_codes.includes("executor_unavailable"));
  assert.equal(provisionedInputs.length, 1, "只读卷回落不得调用 runner.provision");
});

test("流量审计准备失败时释放建箱取消句柄和父信号监听器", async (t) => {
  const runner = new NoopRunner();
  const provision = t.mock.method(runner, "provision");
  const { signal } = new AbortController();
  const executor = createSandboxManagedDeterministicExecutor({ runner });
  await assert.rejects(executor.execute({
    spec: makeSpec(), findingId: FINDING_ID, verifierJobId: VERIFIER_JOB_ID,
    context: {
      verifyJobId: VERIFY_JOB_ID, attemptId: ATTEMPT_ID, signal,
      runtimeImageKey: "deepsonar-base", runtimeImageRef: IMAGE_REF,
      allowEgress: true, authorizationVerified: true, sandboxLimits: VALID_LIMITS,
      beforeProvision: async () => true,
      prepareTrafficAudit: async () => { throw new Error("审计准备失败"); },
    },
  }), /审计准备失败/);
  assert.equal(provision.mock.callCount(), 0);
  assert.equal(await interruptProvision(VERIFY_JOB_ID, ATTEMPT_ID), false);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("workdir 逃逸出 /workspace 时在 beforeProvision 与 runner.provision 之前拒绝", async () => {
  let provisionCalls = 0;
  let beforeProvisionCalls = 0;
  const runner: SandboxRunner = {
    async provision(input: ProvisionInput) {
      provisionCalls += 1;
      return { sandboxId: `sb-never-${input.jobId}` };
    },
    async cancelProvision() {},
    async destroy() {},
    async isAlive() {
      return false;
    },
    async openTerminal() {
      throw new Error("unsupported");
    },
    hostOf() {
      throw new Error("hostOf must not be called");
    },
    async ensureHost() {
      throw new Error("ensureHost must not be called");
    },
    async listResources() {
      return [];
    },
    async destroyResource() {},
  };
  const exec = createSandboxManagedDeterministicExecutor({ runner });
  const baseSpec = makeSpec();
  const res = await exec.execute({
    spec: {
      ...baseSpec,
      replay_command: {
        ...baseSpec.replay_command,
        workdir: "../../etc",
      },
    },
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    context: {
      verifyJobId: VERIFY_JOB_ID,
      attemptId: ATTEMPT_ID,
      runtimeImageRef: IMAGE_REF,
      runtimeImageKey: "deepsonar-base",
      allowEgress: false,
      authorizationVerified: true,
      sandboxLimits: VALID_LIMITS,
      beforeProvision: async () => {
        beforeProvisionCalls += 1;
        return true;
      },
    },
  });
  assert.equal(provisionCalls, 0, "workdir 逃逸不得调用 runner.provision");
  assert.equal(beforeProvisionCalls, 0, "workdir 逃逸不得调用 beforeProvision");
  assert.equal(res.attack.exit_code, 126);
  assert.match(res.attack.stderr, /workdir 逃逸出 \/workspace/);
});

test("authorizationVerified=false 经 runManagedDeterministicVerification 返回 authorization_not_verified 且不含 observation_invalid", async () => {
  const runner: SandboxRunner = {
    async provision(input: ProvisionInput) {
      return { sandboxId: `sb-never-${input.jobId}` };
    },
    async cancelProvision() {},
    async destroy() {},
    async isAlive() {
      return false;
    },
    async openTerminal() {
      throw new Error("unsupported");
    },
    hostOf() {
      throw new Error("hostOf must not be called");
    },
    async ensureHost() {
      throw new Error("ensureHost must not be called");
    },
    async listResources() {
      return [];
    },
    async destroyResource() {},
  };
  const exec = createSandboxManagedDeterministicExecutor({ runner });
  const spec = makeSpec();
  const res = await runManagedDeterministicVerification({
    nodeId: "fact-node-1",
    verifierJobId: VERIFIER_JOB_ID,
    rawSpec: spec,
    policy: {
      findingId: FINDING_ID,
      subjectRevision: spec.subject_revision,
      allowedTargetScopes: ["https://target.example"],
      allowedRuntimeImageKeys: ["deepsonar-base"],
    },
    executor: exec,
    context: {
      verifyJobId: VERIFY_JOB_ID,
      attemptId: ATTEMPT_ID,
      runtimeImageRef: IMAGE_REF,
      runtimeImageKey: "deepsonar-base",
      allowEgress: false,
      authorizationVerified: false,
      sandboxLimits: VALID_LIMITS,
    },
  });
  assert.equal(res.ok, false);
  assert.ok(
    res.evaluation.error_codes.includes("authorization_not_verified"),
    `expected authorization_not_verified, got ${JSON.stringify(res.evaluation.error_codes)}`,
  );
  assert.ok(
    !res.evaluation.error_codes.includes("observation_invalid"),
    `must not contain observation_invalid, got ${JSON.stringify(res.evaluation.error_codes)}`,
  );
});

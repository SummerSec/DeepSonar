import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { PLATFORM_VERIFIER_SOURCE_ROLE, TaskContract } from "@deepsonar/shared-types";
import {
  isDeterministicMediumFastTrackEligible,
  isQualifiedPlatformVerifierFact,
  toDeterministicEvidenceCanvasNodeRow,
  type DeterministicRunPair,
  type ManagedDeterministicExecutor,
} from "./deterministic-poc-verifier.js";
import { buildEvidenceSnapshot, evaluateFindingFactGate } from "./verify.js";
import {
  executeDeterministicVerifyJob,
  extractDeterministicVerifySpec,
  getManagedDeterministicExecutor,
  isDeterministicVerifyJobEligible,
  setManagedDeterministicExecutor,
  type DeterministicVerifyFindingRow,
} from "./verify-deterministic.js";

const PROJECT_ID = "00000000-0000-4000-8000-000000009101";
const CANVAS_ID = "canvas-verify-deterministic";
const FINDING_ID = "00000000-0000-4000-8000-000000009102";
const ORIGIN_JOB_ID = "00000000-0000-4000-8000-000000009103";
const VERIFY_JOB_ID = "00000000-0000-4000-8000-000000009104";
const VERIFIER_JOB_ID = "00000000-0000-4000-8000-000000009105";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000009106";
const FINDING_NODE_ID = "00000000-0000-4000-8000-000000009107";
const SUBJECT_REV = "app@rev-p1-2";

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function makeObs(input: {
  label: string;
  exit_code: number;
  status_code?: number;
  stdout?: string;
  stderr?: string;
  logcat?: string;
  oast_receipts?: Array<{ channel: "dns" | "http" | "callback_ipc" | "custom_managed"; token: string; received_at: string }>;
  authorization_verified?: boolean;
  tamperDigest?: string;
}) {
  const stdout = input.stdout ?? "";
  const stderr = input.stderr ?? "";
  const logcat = input.logcat;
  const bodyDigest = sha256Hex(`${input.label}:${input.status_code ?? ""}:${stdout}:${stderr}:${logcat ?? ""}`);
  return {
    exit_code: input.exit_code,
    ...(input.status_code !== undefined ? { status_code: input.status_code } : {}),
    stdout,
    stderr,
    ...(logcat !== undefined ? { logcat } : {}),
    ...(input.oast_receipts ? { oast_receipts: input.oast_receipts } : {}),
    artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/${input.label}.log`,
    artifact_sha256: bodyDigest,
    observed_sha256: input.tamperDigest ?? bodyDigest,
    authorization_verified: input.authorization_verified ?? true,
    runtime_digest: `sha256:${"d".repeat(64)}`,
    duration_ms: 15,
  };
}

function makeJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: VERIFY_JOB_ID,
    type: "verify_finding",
    project_id: PROJECT_ID,
    canvas_id: CANVAS_ID,
    finding_id: FINDING_ID,
    payload_json: {},
    agent_snapshot_json: {
      runtime_image: { image_key: "deepsonar-audit", image_ref: "deepsonar-audit:frozen" },
      task_contract: TaskContract.parse({
        schema_version: 1,
        template_id: "blackbox",
        template_version: 1,
        objective: "Verify finding deterministically",
        targets: ["http://127.0.0.1", "bin://target-parser", "pkg://com.example.demo"],
        scope: ["Authorized test target only"],
        acceptance: ["Deterministic oracle satisfied"],
        evidence: ["Deterministic replay observation"],
        baseline: SUBJECT_REV,
        required_actions: ["read"],
        allowed_actions: ["read"],
      }),
      managed_oast_tokens: ["ds-oast-token-9876543210"],
    },
    ...overrides,
  };
}

function makeFinding(overrides: Partial<DeterministicVerifyFindingRow> & { severity?: string; raw_json?: Record<string, unknown> } = {}): DeterministicVerifyFindingRow & { severity: string } {
  const rawJson = overrides.raw_json ?? {
    verification_state: { subject_revision: SUBJECT_REV },
    impact: {
      attacker_entry: "普通已登录用户",
      victim_resource: "受保护资源",
      observed_impact: "本轮受控复现已实测触发目标差异输出与授权边界突破",
      severity_rationale: "依据本轮受控复现的实测影响定级",
    },
  };
  return {
    id: overrides.id ?? FINDING_ID,
    project_id: overrides.project_id ?? PROJECT_ID,
    job_id: overrides.job_id ?? ORIGIN_JOB_ID,
    node_id: overrides.node_id ?? FINDING_NODE_ID,
    severity: overrides.severity ?? "medium",
    raw_json: rawJson,
  };
}

function makeBaseSpec(oracle: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080/api/orders",
    replay_command: { argv: ["replay-tool", "--mode", "attack"] },
    expected_oracle: oracle,
    control_baseline: {
      description: "正常基线对照输入",
      replay_command: { argv: ["replay-tool", "--mode", "control"] },
    },
    replay_policy: "safe_replay",
    effect_state: "read_only",
    ...overrides,
  };
}

function runPairExecutor(pair: DeterministicRunPair): ManagedDeterministicExecutor {
  return {
    async execute() {
      return pair;
    },
  };
}

function stubLifecycle() {
  let enteredCount = 0;
  let persistedCount = 0;
  return {
    get enteredCount() { return enteredCount; },
    get persistedCount() { return persistedCount; },
    enterRunning: async () => { enteredCount += 1; return true; },
    persistAndFinalize: async ({ fact }: { fact: { node_id: string } }) => {
      persistedCount += 1;
      return { settled: true, factNodeId: fact.node_id };
    },
  };
}

function evaluateFactThroughVerifyGate(
  fact: NonNullable<Awaited<ReturnType<typeof executeDeterministicVerifyJob>>["fact"]>,
  findingSeverity: string,
  originJobId = ORIGIN_JOB_ID,
) {
  const nodeRow = toDeterministicEvidenceCanvasNodeRow(fact);
  const evidence = buildEvidenceSnapshot([nodeRow], originJobId);
  const finding = {
    id: FINDING_ID,
    profile: "security.vulnerability",
    severity: findingSeverity,
    raw_json: {
      verification_state: { subject_revision: SUBJECT_REV },
      impact: {
        attacker_entry: "普通已登录租户 A",
        victim_resource: "受保护资源",
        observed_impact: "本轮受控复现已确认触发客观预言机差分",
        severity_rationale: "仅按本轮实测触发结果定级",
      },
    },
  };
  const evaluated = evaluateFindingFactGate(finding, evidence, originJobId);
  return { nodeRow, evidence, evaluated };
}

test("extractDeterministicVerifySpec 优先读取 job.payload_json，其次回落 finding.raw_json，且仅从冻结快照提取策略", () => {
  const payloadSpec = makeBaseSpec({ kind: "differential_response", attack_must_contain: "PAYLOAD_MARKER_99" });
  const findingSpec = makeBaseSpec({ kind: "differential_response", attack_must_contain: "FINDING_MARKER_88" });
  const job = makeJob({
    payload_json: {
      deterministic_poc: payloadSpec,
      allowed_runtime_image_keys: ["untrusted-attacker-image"],
      allowed_target_scopes: ["http://evil.invalid"],
    },
  });
  const finding = makeFinding({
    raw_json: {
      verification_state: { subject_revision: SUBJECT_REV },
      deterministic_poc: findingSpec,
    },
  });

  const fromPayload = extractDeterministicVerifySpec(job, finding);
  assert.ok(fromPayload);
  assert.equal(fromPayload.source, "job_payload");
  assert.deepEqual(fromPayload.rawSpec, payloadSpec);
  assert.equal(fromPayload.policy.findingId, FINDING_ID);
  assert.equal(fromPayload.policy.subjectRevision, SUBJECT_REV);
  assert.deepEqual(fromPayload.policy.allowedRuntimeImageKeys, ["deepsonar-audit"]);
  assert.deepEqual(fromPayload.policy.allowedTargetScopes, [
    "http://127.0.0.1",
    "bin://target-parser",
    "pkg://com.example.demo",
  ]);
  assert.deepEqual(fromPayload.policy.managedOastTokens, ["ds-oast-token-9876543210"]);

  const jobWithoutSpec = makeJob({ payload_json: {} });
  assert.equal(isDeterministicVerifyJobEligible(jobWithoutSpec), false);
  assert.equal(isDeterministicVerifyJobEligible(jobWithoutSpec, finding), true);
  const fromFinding = extractDeterministicVerifySpec(jobWithoutSpec, finding);
  assert.ok(fromFinding);
  assert.equal(fromFinding.source, "finding_raw_json");
  assert.deepEqual(fromFinding.rawSpec, findingSpec);
});

test("托管执行器注册接口默认返回 null，未配置时 executeDeterministicVerifyJob fail-closed 且不伪造 supports", async () => {
  setManagedDeterministicExecutor(null);
  assert.equal(getManagedDeterministicExecutor(), null);

  const lifecycle = stubLifecycle();
  const job = makeJob({
    payload_json: {
      deterministic_poc: makeBaseSpec({
        kind: "differential_response",
        attack_must_contain: "SECRET_TENANT_B_RECORD",
      }),
    },
  });
  const res = await executeDeterministicVerifyJob(job, ATTEMPT_ID, {
    loadFinding: async () => makeFinding(),
    enterRunning: lifecycle.enterRunning,
    persistAndFinalize: lifecycle.persistAndFinalize,
  });
  assert.equal(res.settled, false);
  assert.equal(res.status, "fallback");
  assert.equal(res.outcome, "inconclusive");
  assert.deepEqual(res.error_codes, ["executor_unavailable"]);
  assert.equal(res.fact, null);
  assert.equal(lifecycle.enteredCount, 0);
  assert.equal(lifecycle.persistedCount, 0);
});

test("预言机 1（exit_code_crash）：ASan 崩溃 Seed 通过并写入独立 platform_verifier Fact", async () => {
  const lifecycle = stubLifecycle();
  const job = makeJob({
    payload_json: {
      deterministic_poc: makeBaseSpec(
        {
          kind: "exit_code_crash",
          expected_exit_codes: [134, 139],
          crash_signature_pattern: "AddressSanitizer: heap-buffer-overflow",
          control_expected_exit_code: 0,
        },
        { target_scope: "bin://target-parser/frame" },
      ),
    },
  });
  const res = await executeDeterministicVerifyJob(job, ATTEMPT_ID, {
    verifierJobId: VERIFIER_JOB_ID,
    loadFinding: async () => makeFinding({ severity: "medium" }),
    executor: runPairExecutor({
      attack: makeObs({
        label: "asan-attack",
        exit_code: 134,
        stderr: "ERROR: AddressSanitizer: heap-buffer-overflow on address 0x6020",
      }),
      control: makeObs({
        label: "asan-control",
        exit_code: 0,
        stdout: "parsed 16 bytes ok",
      }),
    }),
    enterRunning: lifecycle.enterRunning,
    persistAndFinalize: lifecycle.persistAndFinalize,
  });
  assert.equal(res.settled, true);
  assert.equal(res.status, "succeeded");
  assert.equal(res.outcome, "supports");
  assert.ok(res.fact);
  assert.equal(res.fact.source_role, PLATFORM_VERIFIER_SOURCE_ROLE);
  assert.notEqual(res.fact.source_job_id, ORIGIN_JOB_ID);
  assert.equal(res.fact.deterministic_verification.authorization_verified, true);
  assert.equal(lifecycle.enteredCount, 1);
  assert.equal(lifecycle.persistedCount, 1);

  const { evaluated } = evaluateFactThroughVerifyGate(res.fact, "medium");
  assert.equal(evaluated.gate.ok, true);
  assert.equal(evaluated.strategy.confirm_reason, "deterministic_platform_verifier_fast_track_passed");
});

test("预言机 2（differential_response）：真实 127.0.0.1 临时 HTTP server 端到端差分实测", async (t) => {
  const server = http.createServer((req, res) => {
    const tenant = req.headers["x-tenant"];
    if (req.url === "/api/orders/9001" && tenant === "tenant-a") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ order_id: 9001, owner: "tenant-b", marker: "TENANT_B_ORDER_9001_LEAK" }));
      return;
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function fetchObs(label: string, path: string, tenant: string) {
    const response = await fetch(`${baseUrl}${path}`, { headers: { "x-tenant": tenant } });
    const body = await response.text();
    const digest = sha256Hex(body);
    return {
      exit_code: 0,
      status_code: response.status,
      stdout: body,
      stderr: "",
      artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/${label}.http`,
      artifact_sha256: digest,
      observed_sha256: digest,
      authorization_verified: true,
      runtime_digest: `sha256:${"e".repeat(64)}`,
      duration_ms: 8,
    };
  }

  const lifecycle = stubLifecycle();
  const job = makeJob({
    payload_json: {
      deterministic_poc: makeBaseSpec(
        {
          kind: "differential_response",
          attack_status_code: 200,
          control_status_code: 403,
          attack_must_contain: "TENANT_B_ORDER_9001_LEAK",
          require_distinct_body_digest: true,
        },
        { target_scope: `${baseUrl}/api/orders/9001` },
      ),
    },
  });

  const res = await executeDeterministicVerifyJob(job, ATTEMPT_ID, {
    verifierJobId: VERIFIER_JOB_ID,
    loadFinding: async () => makeFinding({ severity: "medium" }),
    executor: {
      async execute() {
        const attack = await fetchObs("http-attack", "/api/orders/9001", "tenant-a");
        const control = await fetchObs("http-control", "/api/orders/9002", "tenant-a");
        return { attack, control };
      },
    },
    enterRunning: lifecycle.enterRunning,
    persistAndFinalize: lifecycle.persistAndFinalize,
  });

  assert.equal(res.settled, true);
  assert.equal(res.status, "succeeded");
  assert.equal(res.outcome, "supports");
  assert.ok(res.fact);
  assert.notEqual(
    res.fact.deterministic_verification.attack_sha256,
    res.fact.deterministic_verification.control_sha256,
  );
  const { evaluated } = evaluateFactThroughVerifyGate(res.fact, "medium");
  assert.equal(evaluated.gate.ok, true);
  assert.equal(evaluated.strategy.confirm_reason, "deterministic_platform_verifier_fast_track_passed");
});

test("预言机 3（oast_receipt）与预言机 4（log_pattern）通过并进入统一确认门", async () => {
  const oastToken = "ds-oast-token-9876543210";
  const lc1 = stubLifecycle();
  const oastJob = makeJob({
    payload_json: {
      deterministic_poc: makeBaseSpec({
        kind: "oast_receipt",
        channel: "dns",
        correlation_token: oastToken,
        min_receipts: 1,
        require_zero_control_receipts: true,
      }),
    },
  });
  const oastRes = await executeDeterministicVerifyJob(oastJob, ATTEMPT_ID, {
    verifierJobId: VERIFIER_JOB_ID,
    loadFinding: async () => makeFinding({ severity: "low" }),
    executor: runPairExecutor({
      attack: makeObs({
        label: "oast-attack",
        exit_code: 0,
        stdout: "request dispatched",
        oast_receipts: [{ channel: "dns", token: oastToken, received_at: "2026-12-26T04:00:00Z" }],
      }),
      control: makeObs({
        label: "oast-control",
        exit_code: 0,
        stdout: "control dispatched",
        oast_receipts: [],
      }),
    }),
    enterRunning: lc1.enterRunning,
    persistAndFinalize: lc1.persistAndFinalize,
  });
  assert.equal(oastRes.settled, true);
  assert.ok(oastRes.fact);
  assert.equal(evaluateFactThroughVerifyGate(oastRes.fact, "low").evaluated.gate.ok, true);

  const lc2 = stubLifecycle();
  const logJob = makeJob({
    payload_json: {
      deterministic_poc: makeBaseSpec(
        {
          kind: "log_pattern",
          pattern: "INTENT_EXTRA_TOKEN_EXFILTRATED",
          match_mode: "literal",
          stream: "logcat",
          must_not_match_control: true,
        },
        { target_scope: "pkg://com.example.demo/ExportedActivity" },
      ),
    },
  });
  const logRes = await executeDeterministicVerifyJob(logJob, ATTEMPT_ID, {
    verifierJobId: VERIFIER_JOB_ID,
    loadFinding: async () => makeFinding({ severity: "medium" }),
    executor: runPairExecutor({
      attack: makeObs({
        label: "logcat-attack",
        exit_code: 0,
        logcat: "I/DemoReceiver: INTENT_EXTRA_TOKEN_EXFILTRATED user=42",
      }),
      control: makeObs({
        label: "logcat-control",
        exit_code: 0,
        logcat: "I/DemoReceiver: ignored unauthorized intent",
      }),
    }),
    enterRunning: lc2.enterRunning,
    persistAndFinalize: lc2.persistAndFinalize,
  });
  assert.equal(logRes.settled, true);
  assert.ok(logRes.fact);
  assert.equal(evaluateFactThroughVerifyGate(logRes.fact, "medium").evaluated.gate.ok, true);
});

test("6 真实漏洞 + 4 诱饵事实矩阵：真实样本通过强证据门禁（高危保留双证），诱饵全部拒收", async () => {
  const realCases: Array<{
    name: string;
    severity: "low" | "medium" | "high";
    spec: Record<string, unknown>;
    pair: DeterministicRunPair;
    expectFastTrack: boolean;
  }> = [
    {
      name: "real-1-web-idor-medium",
      severity: "medium",
      spec: makeBaseSpec({ kind: "differential_response", attack_status_code: 200, control_status_code: 403, attack_must_contain: "OTHER_TENANT_SSN_88" }),
      pair: {
        attack: makeObs({ label: "r1-a", exit_code: 0, status_code: 200, stdout: "OTHER_TENANT_SSN_88" }),
        control: makeObs({ label: "r1-c", exit_code: 0, status_code: 403, stdout: "forbidden" }),
      },
      expectFastTrack: true,
    },
    {
      name: "real-2-native-asan-medium",
      severity: "medium",
      spec: makeBaseSpec({ kind: "exit_code_crash", expected_exit_codes: [139], crash_signature_pattern: "SEGV on unknown address", control_expected_exit_code: 0 }, { target_scope: "bin://target-parser" }),
      pair: {
        attack: makeObs({ label: "r2-a", exit_code: 139, stderr: "SUMMARY: SEGV on unknown address 0x0" }),
        control: makeObs({ label: "r2-c", exit_code: 0, stdout: "clean exit" }),
      },
      expectFastTrack: true,
    },
    {
      name: "real-3-ssrf-oast-medium",
      severity: "medium",
      spec: makeBaseSpec({ kind: "oast_receipt", channel: "http", correlation_token: "ds-oast-token-9876543210", min_receipts: 1, require_zero_control_receipts: true }),
      pair: {
        attack: makeObs({ label: "r3-a", exit_code: 0, stdout: "triggered", oast_receipts: [{ channel: "http", token: "ds-oast-token-9876543210", received_at: "2026-12-26T04:01:00Z" }] }),
        control: makeObs({ label: "r3-c", exit_code: 0, stdout: "baseline", oast_receipts: [] }),
      },
      expectFastTrack: true,
    },
    {
      name: "real-4-mobile-logcat-low",
      severity: "low",
      spec: makeBaseSpec({ kind: "log_pattern", pattern: "UNPROTECTED_PROVIDER_DUMP_OK", match_mode: "literal", stream: "logcat", must_not_match_control: true }, { target_scope: "pkg://com.example.demo" }),
      pair: {
        attack: makeObs({ label: "r4-a", exit_code: 0, logcat: "W/Provider: UNPROTECTED_PROVIDER_DUMP_OK" }),
        control: makeObs({ label: "r4-c", exit_code: 0, logcat: "W/Provider: permission denied" }),
      },
      expectFastTrack: true,
    },
    {
      name: "real-5-cli-diff-medium",
      severity: "medium",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "ROOT_CONFIG_DUMP_SENTINEL", require_distinct_body_digest: true }, { target_scope: "bin://target-parser/cli" }),
      pair: {
        attack: makeObs({ label: "r5-a", exit_code: 0, stdout: "ROOT_CONFIG_DUMP_SENTINEL" }),
        control: makeObs({ label: "r5-c", exit_code: 0, stdout: "usage: access denied" }),
      },
      expectFastTrack: true,
    },
    {
      name: "real-6-rce-crash-high-no-fast-track",
      severity: "high",
      spec: makeBaseSpec({ kind: "exit_code_crash", expected_exit_codes: [134], crash_signature_pattern: "stack-buffer-overflow", control_expected_exit_code: 0 }, { target_scope: "bin://target-parser/rce" }),
      pair: {
        attack: makeObs({ label: "r6-a", exit_code: 134, stderr: "AddressSanitizer: stack-buffer-overflow" }),
        control: makeObs({ label: "r6-c", exit_code: 0, stdout: "ok" }),
      },
      expectFastTrack: false,
    },
  ];

  for (const tc of realCases) {
    const lc = stubLifecycle();
    const res = await executeDeterministicVerifyJob(
      makeJob({ payload_json: { deterministic_poc: tc.spec } }),
      ATTEMPT_ID,
      {
        verifierJobId: VERIFIER_JOB_ID,
        loadFinding: async () => makeFinding({ severity: tc.severity }),
        executor: runPairExecutor(tc.pair),
        enterRunning: lc.enterRunning,
        persistAndFinalize: lc.persistAndFinalize,
      },
    );
    assert.equal(res.settled, true, `${tc.name} 应通过托管确定性验证`);
    assert.ok(res.fact, `${tc.name} 应产出 Fact`);
    const { evidence, evaluated } = evaluateFactThroughVerifyGate(res.fact, tc.severity);
    assert.equal(
      isQualifiedPlatformVerifierFact(evidence.test[0], { originJobId: ORIGIN_JOB_ID }),
      true,
      `${tc.name} 必须通过 isQualifiedPlatformVerifierFact`,
    );
    assert.equal(
      isDeterministicMediumFastTrackEligible({
        findingSeverity: tc.severity,
        facts: evidence.facts,
        originJobId: ORIGIN_JOB_ID,
        findingId: FINDING_ID,
        subjectRevision: SUBJECT_REV,
      }),
      tc.expectFastTrack,
      `${tc.name} 快车道判定不符合预期`,
    );
    if (tc.expectFastTrack) {
      assert.equal(evaluated.gate.ok, true, `${tc.name} 中低危应直接通过确认门`);
    } else {
      assert.equal(evaluated.gate.ok, false, `${tc.name} 高危绝不能跳过 independent_review`);
      assert.ok(evaluated.gate.missing.includes("independent_review"));
    }
  }

  const decoyCases: Array<{
    name: string;
    spec: Record<string, unknown>;
    pair: DeterministicRunPair;
    expectedCode: string;
  }> = [
    {
      name: "decoy-1-tautological-regex",
      spec: makeBaseSpec({ kind: "log_pattern", pattern: ".*", match_mode: "regex", stream: "stdout", must_not_match_control: true }),
      pair: {
        attack: makeObs({ label: "d1-a", exit_code: 0, stdout: "anything" }),
        control: makeObs({ label: "d1-c", exit_code: 0, stdout: "normal" }),
      },
      expectedCode: "tautological_oracle",
    },
    {
      name: "decoy-2-missing-control-baseline",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "SOME_UNIQUE_MARKER" }, { control_baseline: undefined }),
      pair: {
        attack: makeObs({ label: "d2-a", exit_code: 0, stdout: "SOME_UNIQUE_MARKER" }),
        control: null,
      },
      expectedCode: "control_baseline_missing",
    },
    {
      name: "decoy-3-identical-attack-and-control-digest",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "IDENTICAL_RESPONSE_MARKER", require_distinct_body_digest: true }),
      pair: (() => {
        const shared = makeObs({ label: "same", exit_code: 0, stdout: "IDENTICAL_RESPONSE_MARKER" });
        return { attack: shared, control: { ...shared } };
      })(),
      expectedCode: "control_artifact_identical",
    },
    {
      name: "decoy-4-auth-not-verified",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "UNVERIFIED_TARGET_MARKER" }),
      pair: {
        attack: makeObs({ label: "d4-a", exit_code: 0, stdout: "UNVERIFIED_TARGET_MARKER", authorization_verified: false }),
        control: makeObs({ label: "d4-c", exit_code: 0, stdout: "clean" }),
      },
      expectedCode: "authorization_not_verified",
    },
  ];

  for (const tc of decoyCases) {
    const lc = stubLifecycle();
    const res = await executeDeterministicVerifyJob(
      makeJob({ payload_json: { deterministic_poc: tc.spec } }),
      ATTEMPT_ID,
      {
        verifierJobId: VERIFIER_JOB_ID,
        loadFinding: async () => makeFinding({ severity: "medium" }),
        executor: runPairExecutor(tc.pair),
        enterRunning: lc.enterRunning,
        persistAndFinalize: lc.persistAndFinalize,
      },
    );
    const expectedStatus = tc.expectedCode === "authorization_not_verified" ? "blocked" : "fallback";
    assert.equal(res.settled, false, `${tc.name} 诱饵必须拒收`);
    assert.equal(res.status, expectedStatus, `${tc.name} 状态不符合预期`);
    assert.equal(res.fact, null, `${tc.name} 绝不能产出 Fact`);
    assert.ok(res.error_codes.includes(tc.expectedCode as never), `${tc.name} 期望错误码 ${tc.expectedCode}，实际 ${res.error_codes.join(",")}`);
    assert.equal(lc.persistedCount, 0, `${tc.name} 绝不能落库`);
  }
});

test("安全边界：replay_policy=never、effect_pending、source_job_id===originJobId 与跨项目 Finding 一律 fail closed", async () => {
  const blockedSpecs = [
    {
      name: "replay_policy_never",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "MARKER_NEVER_REPLAY" }, { replay_policy: "never" }),
      expectedCode: "replay_policy_never",
    },
    {
      name: "effect_pending",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "MARKER_EFFECT_PENDING" }, { effect_state: "effect_pending" }),
      expectedCode: "replay_forbidden_effect_unknown",
    },
    {
      name: "effect_unknown",
      spec: makeBaseSpec({ kind: "differential_response", attack_must_contain: "MARKER_EFFECT_UNKNOWN" }, { effect_state: "unknown" }),
      expectedCode: "replay_forbidden_effect_unknown",
    },
  ];

  for (const item of blockedSpecs) {
    let executorCalled = false;
    const res = await executeDeterministicVerifyJob(
      makeJob({ payload_json: { deterministic_poc: item.spec } }),
      ATTEMPT_ID,
      {
        loadFinding: async () => makeFinding(),
        executor: {
          async execute() {
            executorCalled = true;
            throw new Error("should not execute");
          },
        },
      },
    );
    assert.equal(executorCalled, false, `${item.name} 绝不能触发托管执行器`);
    assert.equal(res.settled, false);
    assert.equal(res.status, "blocked");
    assert.equal(res.outcome, "inconclusive");
    assert.ok(res.error_codes.includes(item.expectedCode as never));
  }

  // source_job_id === originJobId 严禁 Maker 自证
  const selfVerifyRes = await executeDeterministicVerifyJob(
    makeJob({ payload_json: { deterministic_poc: makeBaseSpec({ kind: "differential_response", attack_must_contain: "MARKER_SELF_VERIFY" }) } }),
    ATTEMPT_ID,
    {
      verifierJobId: ORIGIN_JOB_ID,
      loadFinding: async () => makeFinding({ job_id: ORIGIN_JOB_ID }),
      executor: runPairExecutor({
        attack: makeObs({ label: "s-a", exit_code: 0, stdout: "MARKER_SELF_VERIFY" }),
        control: makeObs({ label: "s-c", exit_code: 0, stdout: "clean" }),
      }),
    },
  );
  assert.equal(selfVerifyRes.settled, false);
  assert.equal(selfVerifyRes.status, "fallback");
  assert.ok(selfVerifyRes.error_codes.includes("spec_invalid"));

  // 跨项目 Finding 必须 fail closed 且禁止回落到常规 LLM 沙箱
  const crossProjectRes = await executeDeterministicVerifyJob(
    makeJob({ payload_json: { deterministic_poc: makeBaseSpec({ kind: "differential_response", attack_must_contain: "MARKER_CROSS_PROJECT" }) } }),
    ATTEMPT_ID,
    {
      loadFinding: async () => makeFinding({ project_id: "00000000-0000-4000-8000-000000009999" }),
    },
  );
  assert.equal(crossProjectRes.settled, false);
  assert.equal(crossProjectRes.status, "blocked");
  assert.ok(crossProjectRes.error_codes.includes("target_scope_out_of_bounds"));
});

test("静态边界断言：dispatcher.ts 中确定性验证接线位于 taskContractPreflight 与 assertCurrentRuntimeImageKey 之后、provision 之前", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  const preflightIdx = source.indexOf("taskContractPreflight(");
  const imageGateIdx = source.indexOf("assertCurrentRuntimeImageKey(");
  const egressGateIdx = source.indexOf("assertChromeRuntimeEgressAllowed(");
  const wireIdx = source.indexOf("executeDeterministicVerifyJob(job, attemptId)");
  const beginProvisionIdx = source.indexOf('transitionJob(jobId, "provisioning")');

  assert.ok(preflightIdx > 0, "dispatcher.ts 必须保留 taskContractPreflight");
  assert.ok(imageGateIdx > 0, "dispatcher.ts 必须保留 assertCurrentRuntimeImageKey");
  assert.ok(egressGateIdx > 0, "dispatcher.ts 必须保留 assertChromeRuntimeEgressAllowed");
  assert.ok(wireIdx > 0, "dispatcher.ts 必须接入 executeDeterministicVerifyJob");
  assert.ok(beginProvisionIdx > 0, "dispatcher.ts 必须保留 provisioning 转换");

  assert.ok(wireIdx > preflightIdx, "确定性验证接线必须位于 taskContractPreflight 之后");
  assert.ok(wireIdx > imageGateIdx, "确定性验证接线必须位于 assertCurrentRuntimeImageKey 之后");
  assert.ok(wireIdx > egressGateIdx, "确定性验证接线必须位于 assertChromeRuntimeEgressAllowed 之后");
  assert.ok(wireIdx < beginProvisionIdx, "确定性验证接线必须位于 LLM 沙箱 provision 之前");
  const blockedGuardIdx = source.indexOf('detVerify.status === "blocked"');
  assert.ok(
    blockedGuardIdx > wireIdx && blockedGuardIdx < beginProvisionIdx,
    "dispatcher.ts 必须在 provision 前阻断 blocked 结果，严禁把被拒/不可重放任务回落给 LLM 沙箱",
  );
  const wireSlice = source.slice(Math.max(0, wireIdx - 200), wireIdx + 120);
  assert.ok(
    !wireSlice.includes("getManagedDeterministicExecutor()"),
    "dispatcher.ts 严禁在入口用 getManagedDeterministicExecutor() 短路，否则无执行器时会绕过 fail-closed blocked 拦截",
  );
});

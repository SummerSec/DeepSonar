import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import {
  CREATE_CIRCUIT_COOLDOWN_MS,
  CREATE_CIRCUIT_MAX_COOLDOWN_MS,
  CREATE_CIRCUIT_FAILURES_TO_TRIP,
  CREATE_CIRCUIT_WINDOW_MS,
  openSandboxCreateCircuitAllowsClaim,
  openSandboxCreateCircuitRetryDelayMs,
  openSandboxCreateCircuitStatus,
  recordOpenSandboxProvisionFailure,
  recordOpenSandboxProvisionSuccess,
  resetOpenSandboxCreateCircuitForTests,
  shouldLogCreateCircuitPause,
  classifyProvisionFailure,
  recordOpenSandboxProvisionError,
  createCircuitProbeFor,
  createCircuitClaimSlots,
  assertOpenSandboxCreateAdmission,
  OpenSandboxCreateAdmissionExpiredError,
} from "./opensandbox-create-circuit.js";
import { bindScheduleWake, noteCreateCircuitCooldownWake, unbindScheduleWake } from "./schedule-wake.js";
import { openSandboxAllowsDispatch, refreshOpenSandboxServerStatus, resetOpenSandboxServerStatusForTests } from "./opensandbox-health.js";
import { claimSkipCacheSizeForTests, logClaimSkip, logClaimStarved, resetClaimDiagnosticsForTests } from "./dispatch-claim-diagnostics.js";

function clockAt(start = 1_000_000) {
  let now = start;
  const advance = (ms: number) => { now += ms; };
  return { clock: () => now, advance };
}

test("unlimited quotas retain a single half-open creation seat", () => {
  const probe = { canary: true, episode: 1 };
  assert.equal(createCircuitClaimSlots(probe, 0), 1);
  assert.equal(createCircuitClaimSlots(probe, 1), 0);
  assert.equal(createCircuitClaimSlots(probe, 500), 0);
  assert.equal(createCircuitClaimSlots(null, 0), Infinity);
});

test("outbound create rejects old episodes, including after a new cooldown", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  assert.doesNotThrow(() => assertOpenSandboxCreateAdmission(null));
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_COOLDOWN_MS);
  const admitted = openSandboxCreateCircuitAllowsClaim();
  const probe = { canary: true, episode: admitted.episode };
  assert.doesNotThrow(() => assertOpenSandboxCreateAdmission(probe));
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED", probe);
  assert.throws(() => assertOpenSandboxCreateAdmission(probe), OpenSandboxCreateAdmissionExpiredError);
  advance(Math.min(CREATE_CIRCUIT_COOLDOWN_MS * 2, CREATE_CIRCUIT_MAX_COOLDOWN_MS));
  const current = openSandboxCreateCircuitAllowsClaim();
  assert.throws(() => assertOpenSandboxCreateAdmission(probe), OpenSandboxCreateAdmissionExpiredError);
  assert.throws(() => assertOpenSandboxCreateAdmission(null), OpenSandboxCreateAdmissionExpiredError);
  assert.doesNotThrow(() => assertOpenSandboxCreateAdmission({ canary: true, episode: current.episode }));
});

test("#1046 create circuit stays closed below the failure threshold and admits claims", () => {
  resetOpenSandboxCreateCircuitForTests(() => 1_000_000);
  // #1046: the trip threshold is the dispatcher-observed failure count in the window.
  assert.ok(CREATE_CIRCUIT_FAILURES_TO_TRIP >= 2);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  const status = openSandboxCreateCircuitStatus();
  assert.equal(status.state, "closed");
  assert.deepEqual(openSandboxCreateCircuitAllowsClaim(status), { allowed: true, canary: false, episode: null });
});

test("#1046 create circuit pauses claims after the configured 5xx burst and holds them during cooldown", () => {
  const { clock } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  recordOpenSandboxProvisionFailure("Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED)");
  recordOpenSandboxProvisionFailure("Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED)");
  const status = openSandboxCreateCircuitStatus();
  assert.equal(status.state, "open");
  assert.match(status.lastTripReason ?? "", /SANDBOX_START_FAILED/);
  assert.deepEqual(openSandboxCreateCircuitAllowsClaim(status), { allowed: false, canary: false, episode: null });
});

test("#1046 open circuit admits half-open canary claims after the cooldown without reserving a seat", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_COOLDOWN_MS - 1);
  assert.equal(openSandboxCreateCircuitAllowsClaim().allowed, false, "cooldown must still hold claims");
  advance(1);
  const admitted = openSandboxCreateCircuitAllowsClaim();
  assert.equal(admitted.allowed, true);
  assert.equal(admitted.canary, true);
  assert.equal(typeof admitted.episode, "number", "the probe carries its episode, not a sampled state");
  // An admitted claim that finds no work must not deadlock the gate.
  const second = openSandboxCreateCircuitAllowsClaim();
  assert.equal(second.allowed, true);
  assert.equal(second.episode, admitted.episode, "every claim in the same half-open window shares one episode");
  assert.equal(openSandboxCreateCircuitStatus().state, "half_open");
});

test("#1046 failed canary reopens; successful provision closes and clears the failure window", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_COOLDOWN_MS);
  const firstProbe = openSandboxCreateCircuitAllowsClaim();
  assert.equal(firstProbe.canary, true);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED",
    { canary: true, episode: firstProbe.episode });
  const reopened = openSandboxCreateCircuitStatus();
  assert.equal(reopened.state, "open");
  advance(Math.min(CREATE_CIRCUIT_COOLDOWN_MS * 2, CREATE_CIRCUIT_MAX_COOLDOWN_MS));
  const secondProbe = openSandboxCreateCircuitAllowsClaim();
  assert.equal(secondProbe.canary, true);
  assert.notEqual(secondProbe.episode, firstProbe.episode, "each trip opens a new episode");
  recordOpenSandboxProvisionSuccess({ canary: true, episode: secondProbe.episode });
  const closed = openSandboxCreateCircuitStatus();
  assert.equal(closed.state, "closed");
  assert.equal(closed.recentFailures, 0);
  assert.equal(closed.lastTripReason, null);
});

test("#1119 only failed current half-open probes double cooldown, capped and reset by recovery", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  for (let i = 0; i < CREATE_CIRCUIT_FAILURES_TO_TRIP; i++) recordOpenSandboxProvisionError("DOCKER::SANDBOX_START_FAILED");
  let delay = CREATE_CIRCUIT_COOLDOWN_MS;
  for (let turn = 0; turn < 8; turn++) {
    advance(delay - 1);
    assert.equal(openSandboxCreateCircuitAllowsClaim().allowed, false);
    advance(1);
    const probe = createCircuitProbeFor(openSandboxCreateCircuitAllowsClaim());
    assert.ok(probe);
    recordOpenSandboxProvisionError("DOCKER::SANDBOX_START_FAILED", undefined, probe);
    // An outcome from the old episode still counts, but cannot double the next wait.
    recordOpenSandboxProvisionError("DOCKER::SANDBOX_START_FAILED", undefined, probe);
    assert.throws(() => assertOpenSandboxCreateAdmission(probe), OpenSandboxCreateAdmissionExpiredError);
    delay = Math.min(delay * 2, CREATE_CIRCUIT_MAX_COOLDOWN_MS);
  }
  advance(delay);
  const recovered = createCircuitProbeFor(openSandboxCreateCircuitAllowsClaim());
  assert.ok(recovered);
  recordOpenSandboxProvisionSuccess(recovered);
  for (let i = 0; i < CREATE_CIRCUIT_FAILURES_TO_TRIP; i++) recordOpenSandboxProvisionError("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_COOLDOWN_MS - 1);
  assert.equal(openSandboxCreateCircuitAllowsClaim().allowed, false);
  advance(1);
  assert.equal(openSandboxCreateCircuitAllowsClaim().canary, true);
});

test("#1046 failures older than the window no longer trip the circuit", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_WINDOW_MS + 1);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  assert.equal(openSandboxCreateCircuitStatus().state, "closed");
});

test("#1046 a failed half-open canary is counted like any other failure", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_COOLDOWN_MS);
  const probe = openSandboxCreateCircuitAllowsClaim();
  assert.equal(probe.canary, true);
  const reopened = recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED",
    { canary: true, episode: probe.episode });
  assert.equal(reopened.state, "open");
  assert.equal(reopened.recentFailures, 3,
    "the canary failure is counted too: the two original failures are still inside the 5-minute window");
  assert.equal(reopened.lastTripReason, "DOCKER::SANDBOX_START_FAILED");
});

test("#1046 circuit state and logs keep only a fixed failure code, never dispatcher error text", () => {
  const { clock } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  const secret = "deepsonarjob_live_" + "a".repeat(40);
  const opened = recordOpenSandboxProvisionFailure(
    `Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED) authorization=Bearer ${secret}`,
  );
  assert.equal(opened.state, "closed", "a single failure stays below the trip threshold");
  assert.equal(opened.lastTripReason, null);
  recordOpenSandboxProvisionFailure(
    `Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED) authorization=Bearer ${secret}`,
  );
  const tripped = openSandboxCreateCircuitStatus();
  assert.equal(tripped.state, "open");
  assert.equal(tripped.lastTripReason, "DOCKER::SANDBOX_START_FAILED", "only the protocol code survives");
  assert.ok(!JSON.stringify(tripped).includes(secret), "no credential fragment may be retained in state");
  assert.equal(classifyProvisionFailure("socket hang up for up_9f due to provider body"), "unclassified",
    "free text is not promoted into a code");
  assert.equal(classifyProvisionFailure("SANDBOX_START_FAILED"), "SANDBOX_START_FAILED");
  assert.equal(classifyProvisionFailure("docker::sandbox_start_failed"), "unclassified", "codes are upper-case only");
  assert.equal(classifyProvisionFailure("CONTAINER_START_FAILED"), "CONTAINER_START_FAILED", "known bare codes are allowlisted");
  assert.equal(classifyProvisionFailure("UNEXPECTED_RESPONSE"), "UNEXPECTED_RESPONSE", "known bare codes are allowlisted");
  // 评审 #1054：合成错误里的任意大写形状 / 私有标签 / 超长尾部不得被记录为失败码。
  assert.equal(
    classifyProvisionFailure("SANDBOX_START_FAILED details=DOCKER::TENANT_PRIVATE_VALUE"),
    "SANDBOX_START_FAILED",
    "private namespace values cannot promote; the known bare code still wins",
  );
  assert.equal(classifyProvisionFailure("DOCKER::TENANT_PRIVATE_VALUE"), "unclassified",
    "namespace shape without a known code is unclassified");
  assert.equal(
    classifyProvisionFailure("Egress sidecar container failed to start. body=PRIVATE_VALUE"),
    "unclassified",
    "synthetic upper-case payload text is not a known code",
  );
  assert.equal(
    classifyProvisionFailure(`A_${"B".repeat(1000)}`),
    "unclassified",
    "arbitrary long identifiers are not recorded",
  );
  assert.equal(classifyProvisionFailure(""), "unclassified");
});

test("#1046 claim-pause logging is throttled instead of once per claim call", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  assert.equal(shouldLogCreateCircuitPause(), true);
  assert.equal(shouldLogCreateCircuitPause(), false);
  advance(60 * 1000);
  assert.equal(shouldLogCreateCircuitPause(), true);
});

test("#1046 dispatcher wires the circuit into claims, provision failures and recovery", () => {
  const source = readDispatcher();
  assert.ok(source.includes("OPENSANDBOX_CREATE_CIRCUIT_OPEN"), "claim pause must log the circuit code");
  const gate = source.indexOf("openSandboxCreateCircuitAllowsClaim(createCircuit)");
  const claimScan = source.indexOf("type ClaimPage");
  assert.ok(gate > 0 && gate < claimScan, "the gate must run before claim scanning");
  assert.ok(source.includes("recordOpenSandboxProvisionError("), "provision failures must feed the circuit");
  assert.ok(source.includes("recordOpenSandboxProvisionSuccess(createProbe)"),
    "successful provision must close it only through the claim-time probe");
  assert.ok(source.includes("recordOpenSandboxProvisionError(formatDispatcherFailureMessage(error), provisionDiagnostic, createProbe)"),
    "service failure accounting is independent of replay candidacy");
  assert.ok(source.includes("shouldLogCreateCircuitPause()"), "the pause log must be throttled at the circuit");
  assert.ok(source.includes("createProbe = createCircuitProbeFor(createAdmission)"),
    "probe identity must be bound at admission time");
  assert.ok(!source.includes('openSandboxCreateCircuitStatus().state === "half_open",'),
    "the outcome must not sample the global circuit state when it is recorded");
});

test("#1119 List success cannot clear a create 500 burst or grant a replay", async () => {
  resetOpenSandboxCreateCircuitForTests(() => 1_000_000);
  resetOpenSandboxServerStatusForTests();
  const reason = "Failed to create directory /opt/opensandbox in sandbox: 500 Server Error secret-fixture";
  for (let i = 0; i < 2; i++) recordOpenSandboxProvisionError(reason);
  const list = await refreshOpenSandboxServerStatus(async () => {}, {
    agentMode: "real", provider: "opensandbox", domain: "fixture", apiKey: "secret-fixture",
  });
  assert.equal(openSandboxAllowsDispatch(list), true);
  assert.equal(openSandboxCreateCircuitStatus().state, "open");
  assert.equal(openSandboxCreateCircuitStatus().lastTripReason, "SANDBOX_CREATE_DIRECTORY_FAILED");
  assert.equal(openSandboxCreateCircuitAllowsClaim().allowed, false);
  assert.equal(JSON.stringify(openSandboxCreateCircuitStatus()).includes("secret-fixture"), false);
});

test("#1119 create diagnostics count server failures independently of session observation and replay", () => {
  const diagnostic = { stage: "create" as const, session_observed: false, cancelled: false, http_status: 503,
    signals: { execd_distribution_failed: false, broken_pipe: false, connection_reset: false, timeout: false } };
  resetOpenSandboxCreateCircuitForTests(() => 1_000_000);
  recordOpenSandboxProvisionError("opaque service body", diagnostic);
  recordOpenSandboxProvisionError("opaque service body", { ...diagnostic, session_observed: true });
  assert.equal(openSandboxCreateCircuitStatus().state, "open");
  assert.equal(openSandboxCreateCircuitStatus().lastTripReason, "SANDBOX_CREATE_SERVER_ERROR");
  for (const excluded of [{ ...diagnostic, http_status: 401 }, { ...diagnostic, stage: "runtime_contract" as const },
    { ...diagnostic, cancelled: true }]) {
    resetOpenSandboxCreateCircuitForTests();
    recordOpenSandboxProvisionError("opaque service body", excluded);
    assert.equal(openSandboxCreateCircuitStatus().recentFailures, 0);
  }
  recordOpenSandboxProvisionError("Failed to create directory /opt/opensandbox in sandbox: 400 Server Error");
  recordOpenSandboxProvisionError("ordinary runtime image contract mismatch");
  assert.equal(openSandboxCreateCircuitStatus().recentFailures, 0);
});

test("#1119 directory failure trips a half-open probe again without recording provider text", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  const error = "Failed to create directory /opt/opensandbox in sandbox: 500 Server Error private-body";
  recordOpenSandboxProvisionError(error);
  recordOpenSandboxProvisionError(error);
  advance(CREATE_CIRCUIT_COOLDOWN_MS);
  const admission = openSandboxCreateCircuitAllowsClaim();
  assert.equal(admission.canary, true);
  const probe = { canary: true, episode: admission.episode };
  assert.equal(createCircuitClaimSlots(probe, 0), 1);
  assert.equal(createCircuitClaimSlots(probe, 1), 0);
  assert.doesNotThrow(() => assertOpenSandboxCreateAdmission(probe));
  recordOpenSandboxProvisionError(error, undefined, probe);
  assert.equal(openSandboxCreateCircuitStatus().state, "open");
  assert.equal(openSandboxCreateCircuitStatus().recentFailures, 3);
  assert.equal(openSandboxCreateCircuitStatus().lastTripReason, "SANDBOX_CREATE_DIRECTORY_FAILED");
  assert.throws(() => assertOpenSandboxCreateAdmission(probe), OpenSandboxCreateAdmissionExpiredError);
  advance(Math.min(CREATE_CIRCUIT_COOLDOWN_MS * 2, CREATE_CIRCUIT_MAX_COOLDOWN_MS));
  const next = openSandboxCreateCircuitAllowsClaim();
  assert.throws(() => assertOpenSandboxCreateAdmission(probe), OpenSandboxCreateAdmissionExpiredError);
  assert.doesNotThrow(() => assertOpenSandboxCreateAdmission({ canary: true, episode: next.episode }));
});

test("#1046 an outcome from a claim admitted before the trip cannot close or own the new episode", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  advance(CREATE_CIRCUIT_COOLDOWN_MS);
  const probe = openSandboxCreateCircuitAllowsClaim();
  assert.equal(probe.canary, true);
  // A provision that was claimed while the circuit was closed carries no probe.
  recordOpenSandboxProvisionSuccess(null);
  assert.equal(openSandboxCreateCircuitStatus().state, "half_open",
    "an earlier ordinary provision cannot prove the probe recovered the backend");
  // An outcome from a previous episode is equally unable to close the current one.
  recordOpenSandboxProvisionSuccess({ canary: true, episode: (probe.episode ?? 0) - 1 });
  assert.equal(openSandboxCreateCircuitStatus().state, "half_open");
  recordOpenSandboxProvisionSuccess({ canary: true, episode: probe.episode });
  assert.equal(openSandboxCreateCircuitStatus().state, "closed",
    "only the probe of the current episode closes the circuit");
});

function readDispatcher(): string {
  return readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
}

test("#1114 claim starvation log is throttled per signature", () => {
  const calls: string[] = [];
  const spy = mock.method(console, "error", (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  });
  try {
    logClaimStarved({ totalActive: 5, activeProvisioning: 2, maxGlobalJobs: 20, maxConcurrentProvisioning: 2, now: 1_000_000 });
    logClaimStarved({ totalActive: 5, activeProvisioning: 2, maxGlobalJobs: 20, maxConcurrentProvisioning: 2, now: 1_030_000 });
    assert.equal(calls.length, 1, "同一签名 60 秒内只打印一次");
    logClaimStarved({ totalActive: 6, activeProvisioning: 2, maxGlobalJobs: 20, maxConcurrentProvisioning: 2, now: 1_035_000 });
    assert.equal(calls.length, 2, "签名变化立即再次打印");
    logClaimStarved({ totalActive: 6, activeProvisioning: 2, maxGlobalJobs: 20, maxConcurrentProvisioning: 2, now: 1_100_000 });
    assert.equal(calls.length, 3, "同一签名超过 60 秒再次打印");
    assert.match(calls[0]!, /CLAIM_STARVED active=5\/20 provisioning=2\/2/);
    logClaimStarved({ totalActive: 7, activeProvisioning: 2, maxGlobalJobs: 20, maxConcurrentProvisioning: 2, now: 1_200_000, holders: ["2026-11-14:provisioning:abcd1234"] });
    assert.match(calls[calls.length - 1]!, /holders=2026-11-14:provisioning:abcd1234/, "饥饿日志必须点名占位 Job");
  } finally {
    spy.mock.restore();
  }
});

test("#1114 dispatcher logs starvation where slots run out before claiming", () => {
  const source = readDispatcher();
  assert.match(source, /logClaimStarved\(\{ totalActive, activeProvisioning/);
  const gate = source.indexOf("if (slots <= 0)");
  const log = source.indexOf("logClaimStarved({");
  assert.ok(gate >= 0 && log > gate, "日志必须挂在 slots<=0 分支上");
});

test("#1114 claim skip log names the blocked Job and reason once per minute", () => {
  const calls: string[] = [];
  const spy = mock.method(console, "error", (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  });
  try {
    logClaimSkip("job-a", "project_concurrency", 2_000_000);
    logClaimSkip("job-a", "project_concurrency", 2_030_000);
    assert.equal(calls.length, 1, "同一 Job 同一原因 60 秒内只打印一次");
    logClaimSkip("job-a", "graph_ineligible", 2_035_000);
    assert.equal(calls.length, 2, "同一 Job 不同原因立即打印");
    logClaimSkip("job-b", "project_concurrency", 2_036_000);
    assert.equal(calls.length, 3, "不同 Job 互不影响");
    assert.match(calls[0]!, /CLAIM_SKIP job=job-a reason=project_concurrency/);
  } finally {
    spy.mock.restore();
  }
});

test("#1114 claim skip logging keeps throttle and a bounded log volume under backlog scans", () => {
  const calls: string[] = [];
  const spy = mock.method(console, "error", (...args: unknown[]) => { calls.push(args.map(String).join(" ")); });
  try {
    resetClaimDiagnosticsForTests();
    // 1025 个持续不合格 Job、同 9ms 内连扫 10 轮：60 秒窗口内明细必须有上限，不能逐轮重打印。
    for (let round = 0; round < 10; round += 1) {
      for (let index = 0; index < 1_025; index += 1) logClaimSkip(`job-${index}`, "project_concurrency", 3_000_000 + round);
    }
    assert.ok(calls.length <= 20, `同一窗口明细上限 20，实际 ${calls.length}`);
    assert.ok(claimSkipCacheSizeForTests() <= 20, `缓存必须与预算同阶，实际 ${claimSkipCacheSizeForTests()}`);
    // 同一 Job/原因仍在窗口内：即使预算已用尽，也不得重复打印。
    const beforeSecondRound = calls.length;
    logClaimSkip("job-0", "project_concurrency", 3_000_030);
    assert.equal(calls.length, beforeSecondRound);
    // 窗口推进后输出一条被压制的汇总，而不是把积压全部重打。
    logClaimSkip("job-later", "graph_ineligible", 3_000_000 + 60_001);
    const suppressed = calls.filter((line) => /CLAIM_SKIP suppressed=\d+/.test(line));
    assert.equal(suppressed.length, 1, "跨窗口必须给出一条 suppressed 汇总");
    assert.ok(calls.length <= 22, `跨窗口后总量仍应有界，实际 ${calls.length}`);
  } finally {
    spy.mock.resetCalls();
    spy.mock.restore();
    resetClaimDiagnosticsForTests();
  }
});

test("openSandboxCreateCircuitRetryDelayMs tracks remaining cooldown and doubled backoff", () => {
  const { clock, advance } = clockAt();
  resetOpenSandboxCreateCircuitForTests(clock);
  assert.equal(openSandboxCreateCircuitRetryDelayMs(), null);

  for (let i = 0; i < CREATE_CIRCUIT_FAILURES_TO_TRIP; i++) {
    recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED");
  }
  assert.equal(openSandboxCreateCircuitRetryDelayMs(), CREATE_CIRCUIT_COOLDOWN_MS);
  advance(12_500);
  assert.equal(openSandboxCreateCircuitRetryDelayMs(), Math.max(0, CREATE_CIRCUIT_COOLDOWN_MS - 12_500));

  advance(CREATE_CIRCUIT_COOLDOWN_MS);
  assert.equal(openSandboxCreateCircuitRetryDelayMs(), 0);
  const admitted = openSandboxCreateCircuitAllowsClaim();
  assert.equal(admitted.canary, true);
  assert.equal(openSandboxCreateCircuitRetryDelayMs(), null, "half_open does not wait on a cooldown");

  recordOpenSandboxProvisionFailure("DOCKER::SANDBOX_START_FAILED", { canary: true, episode: admitted.episode });
  assert.equal(
    openSandboxCreateCircuitRetryDelayMs(),
    Math.min(CREATE_CIRCUIT_COOLDOWN_MS * 2, CREATE_CIRCUIT_MAX_COOLDOWN_MS),
  );

  advance(Math.min(CREATE_CIRCUIT_COOLDOWN_MS * 2, CREATE_CIRCUIT_MAX_COOLDOWN_MS));
  const second = openSandboxCreateCircuitAllowsClaim();
  recordOpenSandboxProvisionSuccess({ canary: true, episode: second.episode });
  assert.equal(openSandboxCreateCircuitRetryDelayMs(), null);
});

test("noteCreateCircuitCooldownWake coalesces denials, fires after cooldown, and cancels on unbind", async () => {
  // 未绑定调度器时调用必须安全无副作用。
  unbindScheduleWake();
  noteCreateCircuitCooldownWake(20);

  let kicks = 0;
  bindScheduleWake(() => { kicks += 1; });
  try {
    // 同一冷却窗口内重复拒绝只挂一个定时器。
    noteCreateCircuitCooldownWake(40);
    noteCreateCircuitCooldownWake(40);
    noteCreateCircuitCooldownWake(45);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(kicks, 0, "冷却期未满前不得提前唤醒");
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(kicks, 1, "冷却到期后必须只唤醒一次");

    // 更早的冷却截止时间必须能覆盖较晚的已挂载定时器。
    noteCreateCircuitCooldownWake(300);
    noteCreateCircuitCooldownWake(30);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(kicks, 2, "更早截止时间必须及时触发唤醒");

    // 停机解绑必须撤销已挂起的冷却唤醒定时器。
    noteCreateCircuitCooldownWake(40);
    unbindScheduleWake();
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(kicks, 2, "unbindScheduleWake 后不得再触发唤醒");
  } finally {
    unbindScheduleWake();
  }
});

test("dispatcher arms create-circuit cooldown wake on claim denial and provision trip", () => {
  const source = readDispatcher();
  assert.ok(source.includes("openSandboxCreateCircuitRetryDelayMs"), "dispatcher 必须读取熔断剩余冷却时间");
  assert.ok(source.includes("noteCreateCircuitCooldownWake"), "dispatcher 必须挂载冷却自动唤醒");
  const preTxDenial = source.indexOf("if (!createAdmission.allowed)");
  const preTxWake = source.indexOf("scheduleCreateCircuitCooldownWake()", preTxDenial);
  assert.ok(preTxDenial > 0 && preTxWake > preTxDenial && preTxWake < preTxDenial + 160,
    "认领门禁拒绝时必须挂载冷却唤醒");
  const txDenial = source.indexOf("if (!admission.allowed)");
  const txWake = source.indexOf("scheduleCreateCircuitCooldownWake()", txDenial);
  assert.ok(txDenial > 0 && txWake > txDenial && txWake < txDenial + 160,
    "事务内熔断拒绝时必须挂载冷却唤醒");
  const errRecord = source.indexOf("recordOpenSandboxProvisionError(formatDispatcherFailureMessage(error)");
  const errWake = source.indexOf("scheduleCreateCircuitCooldownWake()", errRecord);
  assert.ok(errRecord > 0 && errWake > errRecord && errWake < errRecord + 240,
    "创建失败触发熔断后必须立即挂载冷却唤醒");
});

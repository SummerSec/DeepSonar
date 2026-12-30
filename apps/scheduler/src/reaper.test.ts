import assert from "node:assert/strict";
import test from "node:test";
import { createJobLifecycleApplication } from "./domains/job-lifecycle/application.js";
import { getProcessGauge } from "./metrics.js";
import {
  REAPER_TRAFFIC_SESSION_GRACE_SEC,
  classifyReaperError,
  reapOnce,
  reaperRuntimeStatus,
  resetReaperRuntimeStatusForTest,
  startReaper,
  type ReaperDependencies,
} from "./reaper.js";
import {
  clearTrafficAuditIngestTokensForTests,
  issueTrafficAuditIngestToken,
  markTrafficAuditAttemptDraining,
} from "./domains/traffic-audit/ingest-auth.js";

function noopLifecycle(overrides: Partial<Parameters<typeof createJobLifecycleApplication>[0]> = {}) {
  return createJobLifecycleApplication({
    transitionJob: async () => null,
    reapExecutionTimeout: async () => [],
    reapProvisionTimeout: async () => [],
    reapLeaseOrphans: async () => [],
    reapStalledExecution: async () => [],
    reapWaitingHumanTimeout: async () => [],
    ...overrides,
  });
}

function baseDeps(overrides: Partial<ReaperDependencies> = {}): ReaperDependencies {
  return {
    pumpCompletionRecoveries: async () => ({ cursor: null, scanned: 0, woken: 0, failed: 0, stoppedJobs: [] }),
    createLifecycle: () => noopLifecycle(),
    loadGlobalRules: async () => ({ provisionTimeoutSec: 300, stallSec: 900 }),
    stopPlatformBlockedHubs: async () => ({ stoppedJobs: [], nextJobId: null }),
    listPendingCloseouts: async () => [],
    destroySandbox: async () => {},
    cleanupSharedAssets: async () => {},
    convergeTerminalJob: async () => {},
    releaseOrphanSandboxLeases: async () => 0,
    reconcileTerminatedTrafficSessions: async () => 0,
    reapExpiredDeviceLeases: async () => 0,
    reapExpiredHumanNodes: async () => 0,
    recoverNativeStatusSummaries: async () => {},
    agentMode: "fake",
    waitingHumanSec: 1800,
    cleanupTimeoutMs: 500,
    postReapBudgetMs: 5_000,
    ...overrides,
  };
}

test("#1508 classifyReaperError maps lock, statement timeout, deadlock, and pool errors to low-cardinality reasons", () => {
  assert.equal(classifyReaperError(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })), "lock_timeout");
  assert.equal(classifyReaperError(new Error("could not obtain lock on row in relation jobs")), "lock_timeout");
  assert.equal(classifyReaperError(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })), "statement_timeout");
  assert.equal(classifyReaperError(Object.assign(new Error("deadlock detected"), { code: "40P01" })), "deadlock");
  assert.equal(classifyReaperError(Object.assign(new Error("too many clients already"), { code: "53300" })), "pool_or_connection");
  assert.equal(classifyReaperError(Object.assign(new Error("connection lost"), { code: "08006" })), "pool_or_connection");
  assert.equal(classifyReaperError(Object.assign(new Error("connect failed"), { code: "CONNECT_TIMEOUT" })), "pool_or_connection");
  assert.equal(classifyReaperError(new Error("unexpected domain error")), "error");
});

test("#1508 step failures in other phases do not starve execution timeout, lease orphan, or stall reaping and track per-scan freshness", async () => {
  resetReaperRuntimeStatusForTest();
  let tickTime = 1_700_000_000_000;
  const converged: Array<{ id: string; status: string }> = [];

  const first = await reapOnce(
    "42",
    "cursor-1",
    baseDeps({
      now: () => tickTime,
      pumpCompletionRecoveries: async () => {
        throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
      },
      createLifecycle: () => noopLifecycle({
        reapExecutionTimeout: async () => [{ id: "job-timeout", sandbox_id: null, terminal_at: "1" }],
        reapProvisionTimeout: async () => {
          throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        },
        reapLeaseOrphans: async () => [{ id: "job-orphan", sandbox_id: null, terminal_at: "2" }],
        reapStalledExecution: async () => [{ id: "job-stalled", sandbox_id: null, terminal_at: "3" }],
      }),
      convergeTerminalJob: async (job, status) => {
        converged.push({ id: String(job.id), status });
      },
    }),
  );

  assert.equal(first.timeouts, 1);
  assert.equal(first.orphans, 1);
  assert.equal(first.stalled, 1);
  assert.equal(first.provisionStuck, 0);
  assert.equal(first.recoveryCursor, "42", "failed recovery pump preserves prior cursor");
  assert.deepEqual(first.failedSteps, [
    { step: "completion_recovery", reason: "statement_timeout" },
    { step: "provision_timeout", reason: "lock_timeout" },
  ]);
  assert.deepEqual(converged, [
    { id: "job-timeout", status: "timeout" },
    { id: "job-orphan", status: "orphan" },
    { id: "job-stalled", status: "failed" },
  ]);
  assert.equal(getProcessGauge("deepsonar_reaper_consecutive_failures"), 1);
  assert.equal(getProcessGauge("deepsonar_reaper_in_flight"), 0);
  assert.equal(getProcessGauge("deepsonar_reaper_last_tick_timestamp_seconds"), 1_700_000_000);
  assert.equal(getProcessGauge("deepsonar_reaper_last_success_timestamp_seconds"), 0);
  // Succeeded scans record freshness; failed provision scan remains 0.
  assert.equal(getProcessGauge("deepsonar_reaper_execution_timeout_last_success_timestamp_seconds"), 1_700_000_000);
  assert.equal(getProcessGauge("deepsonar_reaper_lease_orphans_last_success_timestamp_seconds"), 1_700_000_000);
  assert.equal(getProcessGauge("deepsonar_reaper_stalled_execution_last_success_timestamp_seconds"), 1_700_000_000);
  assert.equal(getProcessGauge("deepsonar_reaper_provision_timeout_last_success_timestamp_seconds"), 0);
  assert.equal(reaperRuntimeStatus().lastFailure?.step, "provision_timeout");
  assert.equal(reaperRuntimeStatus().lastFailure?.reason, "lock_timeout");

  // Empty successful tick advances all per-scan freshness timestamps and resets consecutive failures.
  tickTime = 1_700_000_030_000;
  const second = await reapOnce(null, null, baseDeps({ now: () => tickTime }));
  assert.deepEqual(second.failedSteps, []);
  assert.equal(getProcessGauge("deepsonar_reaper_consecutive_failures"), 0);
  assert.equal(getProcessGauge("deepsonar_reaper_last_success_timestamp_seconds"), 1_700_000_030);
  assert.equal(getProcessGauge("deepsonar_reaper_execution_timeout_last_success_timestamp_seconds"), 1_700_000_030);
  assert.equal(getProcessGauge("deepsonar_reaper_lease_orphans_last_success_timestamp_seconds"), 1_700_000_030);
  assert.equal(getProcessGauge("deepsonar_reaper_stalled_execution_last_success_timestamp_seconds"), 1_700_000_030);
  assert.equal(getProcessGauge("deepsonar_reaper_provision_timeout_last_success_timestamp_seconds"), 1_700_000_030);
});

test("#1508 global_rules failure fails closed for rule-dependent steps while still reaping timeouts and lease orphans", async () => {
  resetReaperRuntimeStatusForTest();
  const tickTime = 1_700_000_100_000;
  let provisionCalled = false;
  let stallCalled = false;
  let timeoutCalled = false;
  let orphanCalled = false;

  const result = await reapOnce(
    null,
    null,
    baseDeps({
      now: () => tickTime,
      loadGlobalRules: async () => {
        throw Object.assign(new Error("too many clients already"), { code: "53300" });
      },
      createLifecycle: () => noopLifecycle({
        reapExecutionTimeout: async () => { timeoutCalled = true; return [{ id: "job-t", sandbox_id: null, terminal_at: "1" }]; },
        reapProvisionTimeout: async () => { provisionCalled = true; return []; },
        reapLeaseOrphans: async () => { orphanCalled = true; return [{ id: "job-o", sandbox_id: null, terminal_at: "2" }]; },
        reapStalledExecution: async () => { stallCalled = true; return []; },
      }),
    }),
  );

  assert.equal(timeoutCalled, true);
  assert.equal(orphanCalled, true);
  assert.equal(provisionCalled, false, "must fail closed when persisted global_settings cannot be read");
  assert.equal(stallCalled, false, "must not invent a fallback stallSec when persisted stallSec may be 0");
  assert.deepEqual(result.failedSteps, [{ step: "global_rules", reason: "pool_or_connection" }]);
  assert.equal(result.timeouts, 1);
  assert.equal(result.orphans, 1);
  assert.equal(getProcessGauge("deepsonar_reaper_execution_timeout_last_success_timestamp_seconds"), 1_700_000_100);
  assert.equal(getProcessGauge("deepsonar_reaper_lease_orphans_last_success_timestamp_seconds"), 1_700_000_100);
  assert.equal(getProcessGauge("deepsonar_reaper_provision_timeout_last_success_timestamp_seconds"), 0, "skipped scan must not report fresh");
  assert.equal(getProcessGauge("deepsonar_reaper_stalled_execution_last_success_timestamp_seconds"), 0, "skipped scan must not report fresh");
});

test("#1508 hung sandbox destroy times out within cleanupTimeoutMs and still converges terminal jobs", async () => {
  resetReaperRuntimeStatusForTest();
  const converged: string[] = [];

  const startedAt = Date.now();
  const result = await reapOnce(
    null,
    null,
    baseDeps({
      cleanupTimeoutMs: 25,
      createLifecycle: () => noopLifecycle({
        reapLeaseOrphans: async () => [{ id: "job-hung-destroy", sandbox_id: "sbx-hung", terminal_at: "10" }],
      }),
      destroySandbox: () => new Promise<void>(() => {
        // Deliberately never resolves to simulate a stalled worker/OpenSandbox API call.
      }),
      convergeTerminalJob: async (job) => {
        converged.push(String(job.id));
      },
    }),
  );

  assert.equal(result.orphans, 1);
  assert.deepEqual(converged, ["job-hung-destroy"]);
  assert.equal(getProcessGauge("deepsonar_reaper_in_flight"), 0);
  assert.ok(Date.now() - startedAt < 2_000, "reapOnce must return promptly when sandbox destroy hangs");
});

test("#1508 startReaper keeps core deadline/lease scans running when recovery pump, knowledge closeout, and resource cleanup hang without re-entering hung lanes", async () => {
  resetReaperRuntimeStatusForTest();
  let timeoutScanCalls = 0;
  let leaseScanCalls = 0;
  let recoveryPumpCalls = 0;
  let knowledgeCloseoutCalls = 0;
  let cleanupCalls = 0;
  const converged: string[] = [];

  const stop = startReaper({
    ...baseDeps({
      createLifecycle: () => noopLifecycle({
        reapExecutionTimeout: async () => {
          timeoutScanCalls += 1;
          return timeoutScanCalls <= 3
            ? [{ id: `job-timeout-${timeoutScanCalls}`, sandbox_id: null, terminal_at: String(timeoutScanCalls) }]
            : [];
        },
        reapLeaseOrphans: async () => {
          leaseScanCalls += 1;
          return [];
        },
      }),
      pumpCompletionRecoveries: () => {
        recoveryPumpCalls += 1;
        return new Promise(() => {
          // Deliberately hung recovery pump; must neither block core scans nor re-enter.
        });
      },
      convergeTerminalJob: async (job) => {
        converged.push(String(job.id));
      },
    }),
    intervalMs: 15,
    recoverKnowledgeCloseouts: () => {
      knowledgeCloseoutCalls += 1;
      return new Promise(() => {
        // Deliberately hung knowledge closeout; must neither block core scans nor re-enter.
      });
    },
    shouldCleanup: () => true,
    cleanupResources: () => {
      cleanupCalls += 1;
      return new Promise(() => {
        // Deliberately hung managed resource cleanup.
      });
    },
  });

  try {
    for (let i = 0; i < 60 && converged.length < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(timeoutScanCalls >= 3, `expected >= 3 timeout scans while auxiliary lanes hang, got ${timeoutScanCalls}`);
    assert.ok(leaseScanCalls >= 3, `expected >= 3 lease scans while auxiliary lanes hang, got ${leaseScanCalls}`);
    assert.equal(recoveryPumpCalls, 1, "hung recovery pump must remain guarded against re-entry");
    assert.equal(knowledgeCloseoutCalls, 1, "hung knowledge closeout must remain guarded against re-entry");
    assert.equal(cleanupCalls, 1, "hung resource cleanup must remain guarded against re-entry");
    assert.deepEqual(converged, ["job-timeout-1", "job-timeout-2", "job-timeout-3"]);
  } finally {
    stop();
  }
});

test("#1508 startReaper drains slow post-reap batches across ticks under postReapBudgetMs while reaping later expired jobs without duplicate settlement", async () => {
  resetReaperRuntimeStatusForTest();
  let scanRound = 0;
  const converged: string[] = [];
  const destroyed: string[] = [];

  const stop = startReaper({
    ...baseDeps({
      cleanupTimeoutMs: 500,
      postReapBudgetMs: 25,
      createLifecycle: () => noopLifecycle({
        reapExecutionTimeout: async () => {
          scanRound += 1;
          if (scanRound === 1) {
            return [
              { id: "slow-1", sandbox_id: "sbx-1", terminal_at: "101" },
              { id: "slow-2", sandbox_id: "sbx-2", terminal_at: "102" },
              { id: "slow-3", sandbox_id: "sbx-3", terminal_at: "103" },
            ];
          }
          if (scanRound === 2) {
            return [{ id: "later-4", sandbox_id: "sbx-4", terminal_at: "104" }];
          }
          return [];
        },
      }),
      destroySandbox: async (sandboxId) => {
        destroyed.push(sandboxId);
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      convergeTerminalJob: async (job) => {
        converged.push(String(job.id));
      },
    }),
    intervalMs: 15,
    recoverKnowledgeCloseouts: async (cursor) => ({ nextCursor: cursor }),
    shouldCleanup: () => false,
  });

  try {
    for (let i = 0; i < 80 && converged.length < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(scanRound >= 2, `subsequent core scan must run even while earlier slow batch drains, got ${scanRound}`);
    assert.equal(converged.length, 4, `expected all 4 jobs converged once, got ${JSON.stringify(converged)}`);
    assert.equal(new Set(converged).size, 4, "no reaped job may be converged twice");
    assert.deepEqual([...converged].sort(), ["later-4", "slow-1", "slow-2", "slow-3"]);
    assert.equal(new Set(destroyed).size, 4, "each sandbox destroy runs at most once");
  } finally {
    stop();
  }
});

test("#1508 startReaper isolates hung global_rules and hung core scans so remaining due scans keep advancing without re-entering hung transactions", async () => {
  resetReaperRuntimeStatusForTest();
  let rulesCalls = 0;
  let timeoutScanCalls = 0;
  let leaseScanCalls = 0;
  let waitingHumanCalls = 0;
  let provisionScanCalls = 0;
  let stallScanCalls = 0;

  // Scenario A: global_rules + execution_timeout both hang; lease_orphans & waiting_human_timeout keep running without re-entering either hung lane.
  const stopA = startReaper({
    ...baseDeps({
      loadGlobalRules: () => {
        rulesCalls += 1;
        return new Promise(() => {
          // Deliberately hung rules query; must neither re-enter nor block lease/waiting_human scans.
        });
      },
      createLifecycle: () => noopLifecycle({
        reapExecutionTimeout: () => {
          timeoutScanCalls += 1;
          return new Promise(() => {
            // Deliberately hung execution_timeout scan; must not re-enter or block peer core scans.
          });
        },
        reapLeaseOrphans: async () => {
          leaseScanCalls += 1;
          return [];
        },
        reapWaitingHumanTimeout: async () => {
          waitingHumanCalls += 1;
          return [];
        },
        reapProvisionTimeout: async () => {
          provisionScanCalls += 1;
          return [];
        },
        reapStalledExecution: async () => {
          stallScanCalls += 1;
          return [];
        },
      }),
    }),
    intervalMs: 15,
    recoverKnowledgeCloseouts: async (cursor) => ({ nextCursor: cursor }),
    shouldCleanup: () => false,
  });

  try {
    for (let i = 0; i < 40 && leaseScanCalls < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(leaseScanCalls >= 3, `lease_orphans must keep advancing while global_rules & execution_timeout hang, got ${leaseScanCalls}`);
    assert.ok(waitingHumanCalls >= 3, `waiting_human_timeout must keep advancing, got ${waitingHumanCalls}`);
    assert.equal(rulesCalls, 1, "hung global_rules must not re-enter");
    assert.equal(timeoutScanCalls, 1, "hung execution_timeout must not re-enter");
    assert.equal(provisionScanCalls, 0, "provision_timeout stays fail-closed while global_rules hangs");
    assert.equal(stallScanCalls, 0, "stalled_execution stays fail-closed while global_rules hangs");
  } finally {
    stopA();
  }

  // Scenario B: provision_timeout hangs while global_rules succeeds; stalled_execution & execution_timeout keep advancing and provision_timeout does not re-enter.
  let bProvisionCalls = 0;
  let bStallCalls = 0;
  let bTimeoutCalls = 0;
  const stopB = startReaper({
    ...baseDeps({
      createLifecycle: () => noopLifecycle({
        reapProvisionTimeout: () => {
          bProvisionCalls += 1;
          return new Promise(() => {
            // Deliberately hung provision scan (e.g., waiting on row lock).
          });
        },
        reapStalledExecution: async () => {
          bStallCalls += 1;
          return [];
        },
        reapExecutionTimeout: async () => {
          bTimeoutCalls += 1;
          return [];
        },
      }),
    }),
    intervalMs: 15,
    recoverKnowledgeCloseouts: async (cursor) => ({ nextCursor: cursor }),
    shouldCleanup: () => false,
  });

  try {
    for (let i = 0; i < 40 && bStallCalls < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(bStallCalls >= 3, `stalled_execution must keep advancing while provision_timeout hangs, got ${bStallCalls}`);
    assert.ok(bTimeoutCalls >= 3, `execution_timeout must keep advancing while provision_timeout hangs, got ${bTimeoutCalls}`);
    assert.equal(bProvisionCalls, 1, "hung provision_timeout must not re-enter");
  } finally {
    stopB();
  }
});

test("#1508 startReaper retries failed terminal closeout transactions and recovers persisted closeouts after restart without dropping work", async () => {
  resetReaperRuntimeStatusForTest();
  // Simulated durable store of pending closeout receipts that survives scheduler restart.
  const durablePending = new Map<string, {
    jobId: string;
    terminalStatus: "timeout" | "failed" | "orphan";
    terminalAt: string;
    reason: "timeout" | "orphan";
    isPlatformStop: boolean;
    sandboxId: string | null;
  }>();
  const completed: string[] = [];

  // Process 1: commits terminal timeout + pending closeout receipt, then restarts BEFORE drain can run.
  durablePending.set("restart-job:timeout:500", {
    jobId: "restart-job",
    terminalStatus: "timeout",
    terminalAt: "500",
    reason: "timeout",
    isPlatformStop: false,
    sandboxId: null,
  });

  // Process 2 (fresh startReaper with empty in-memory queue):
  // - rebuilds restart-job from durable store;
  // - first convergence attempt fails transiently, MUST NOT drop or mark completed;
  // - subsequent tick retries and succeeds, marking durable receipt completed once.
  let attempts = 0;
  const stop = startReaper({
    ...baseDeps({
      listPendingCloseouts: async () => [...durablePending.values()],
      markCloseoutCompleted: async (record) => {
        durablePending.delete(`${record.jobId}:${record.terminalStatus}:${record.terminalAt}`);
      },
      convergeTerminalJob: async (job) => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        }
        completed.push(String(job.id));
      },
    }),
    intervalMs: 15,
    recoverKnowledgeCloseouts: async (cursor) => ({ nextCursor: cursor }),
    shouldCleanup: () => false,
  });

  try {
    for (let i = 0; i < 50 && completed.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    // Wait two more ticks to confirm completed closeout is not re-executed.
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(attempts, 2, "first failed closeout transaction must be retried on a later tick and succeed once");
    assert.deepEqual(completed, ["restart-job"]);
    assert.equal(durablePending.size, 0, "durable closeout receipt is cleared only after convergence succeeds");
  } finally {
    stop();
  }
});

test("#1920 reapOnce closes traffic capture sessions per reaped job and via stale_traffic_sessions sweep without blocking convergence on errors", async () => {
  resetReaperRuntimeStatusForTest();
  clearTrafficAuditIngestTokensForTests();
  const drainingAttemptId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  issueTrafficAuditIngestToken({
    projectId: "11111111-1111-4111-8111-111111111111",
    canvasId: "canvas-grace",
    jobId: "22222222-2222-4222-8222-222222222222",
    attemptId: drainingAttemptId,
  });
  markTrafficAuditAttemptDraining(drainingAttemptId, true);
  const reconcileCalls: Array<{
    reason: string;
    jobIds?: readonly string[];
    minTerminatedAgeSec?: number;
    excludeAttemptIds?: readonly string[];
  }> = [];
  const converged: string[] = [];

  try {
    const result = await reapOnce(
      null,
      null,
      baseDeps({
        createLifecycle: () => noopLifecycle({
          reapExecutionTimeout: async () => [{ id: "job-timeout-ta", sandbox_id: null, terminal_at: "1" }],
        }),
        reconcileTerminatedTrafficSessions: async (opts) => {
          reconcileCalls.push(opts);
          if (!opts.jobIds) {
            throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
          }
          return 1;
        },
        convergeTerminalJob: async (job) => {
          converged.push(String(job.id));
        },
      }),
    );

    assert.deepEqual(reconcileCalls, [
      { reason: "reaper", jobIds: ["job-timeout-ta"] },
      {
        reason: "reaper",
        minTerminatedAgeSec: REAPER_TRAFFIC_SESSION_GRACE_SEC,
        excludeAttemptIds: [drainingAttemptId],
      },
    ]);
    assert.deepEqual(converged, ["job-timeout-ta"]);
    assert.deepEqual(result.failedSteps, [{ step: "stale_traffic_sessions", reason: "lock_timeout" }]);
  } finally {
    clearTrafficAuditIngestTokensForTests();
  }
});

test("#1920 startReaper runs stale_traffic_sessions sweep in the auxiliary lane", async () => {
  resetReaperRuntimeStatusForTest();
  let sweepCalls = 0;
  const sweepOpts: Array<{
    reason: string;
    jobIds?: readonly string[];
    minTerminatedAgeSec?: number;
    excludeAttemptIds?: readonly string[];
  }> = [];
  const stop = startReaper({
    ...baseDeps({
      reconcileTerminatedTrafficSessions: async (opts) => {
        if (!opts.jobIds && opts.reason === "reaper") {
          sweepCalls += 1;
          sweepOpts.push(opts);
        }
        return 0;
      },
    }),
    intervalMs: 15,
    recoverKnowledgeCloseouts: async (cursor) => ({ nextCursor: cursor }),
    shouldCleanup: () => false,
  });

  try {
    for (let i = 0; i < 40 && sweepCalls < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(sweepCalls >= 1, "startReaper must execute stale_traffic_sessions sweep");
    assert.equal(sweepOpts[0]?.minTerminatedAgeSec, REAPER_TRAFFIC_SESSION_GRACE_SEC);
  } finally {
    stop();
  }
});

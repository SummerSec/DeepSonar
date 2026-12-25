import assert from "node:assert/strict";
import test from "node:test";
import { getProcessGauge } from "./metrics.js";
import {
  cleanupManagedResourcesOnce,
  loadProtectedWarmPoolSandboxIds,
  removeOrAdoptLateOrphanContainer,
  resetResourceCleanupStateForTests,
  shouldCleanupManagedResources,
  type DesiredStateCleanupDependencies,
} from "./resource-cleanup.js";
import { canAdoptLateOrphanEffect } from "./provision-adoption.js";
import { refreshSharedAssetsOrphanMetrics } from "./reconcile.js";

const activeJob = "11111111-1111-4111-8111-111111111111";
const activeAttempt = "22222222-2222-4222-8222-222222222222";
const oldAttempt = "33333333-3333-4333-8333-333333333333";
const terminalJob = "44444444-4444-4444-8444-444444444444";

function dependencies(overrides: Partial<DesiredStateCleanupDependencies> = {}): DesiredStateCleanupDependencies {
  return {
    loadActiveResources: async () => [{ jobId: activeJob, attemptId: activeAttempt }],
    listContainers: async () => [
      { containerId: "active", jobId: activeJob, attemptId: activeAttempt, state: "running" },
      { containerId: "old-attempt", jobId: activeJob, attemptId: oldAttempt, state: "exited" },
      { containerId: "terminal", jobId: terminalJob, attemptId: oldAttempt, state: "exited" },
    ],
    removeContainer: async () => {},
    listVolumes: async () => [
      { volumeName: `deepsonar-assets-${activeJob}`, jobId: activeJob },
      { volumeName: `deepsonar-assets-${terminalJob}`, jobId: terminalJob },
    ],
    removeVolumeForJob: async () => {},
    ...overrides,
  };
}

test("desired-state cleanup runs for real OpenSandbox and skips fake", () => {
  assert.equal(shouldCleanupManagedResources({ agentMode: "real", provider: "opensandbox" }), true);
  assert.equal(shouldCleanupManagedResources({ agentMode: "fake", provider: "opensandbox" }), false);
});

test("desired-state cleanup preserves only exact active Job/Attempt resources", async () => {
  resetResourceCleanupStateForTests();
  const removedContainers: string[] = [];
  const removedVolumes: string[] = [];
  const result = await cleanupManagedResourcesOnce(dependencies({
    removeContainer: async (containerId) => {
      removedContainers.push(containerId);
    },
    removeVolumeForJob: async (jobId) => {
      removedVolumes.push(jobId);
    },
  }));
  assert.deepEqual(removedContainers, ["old-attempt", "terminal"]);
  assert.deepEqual(removedVolumes, [terminalJob]);
  assert.deepEqual(result, {
    skipped: false,
    removedContainers: 2,
    removedVolumes: 1,
    skippedContainers: 0,
    skippedVolumes: 0,
    untrackedVolumes: 0,
    residualContainers: 0,
    residualVolumes: 0,
    failures: 0,
  });
});

test("desired-state cleanup ignores sandboxes without dual canonical UUIDs", async () => {
  resetResourceCleanupStateForTests();
  const removedContainers: string[] = [];
  const result = await cleanupManagedResourcesOnce(dependencies({
    listContainers: async () => [
      { containerId: "foreign", jobId: "", attemptId: "", state: "running" },
      { containerId: "partial", jobId: terminalJob, attemptId: "not-a-uuid", state: "exited" },
      { containerId: "managed-orphan", jobId: terminalJob, attemptId: oldAttempt, state: "exited" },
    ],
    listVolumes: async () => [],
    removeContainer: async (containerId) => {
      removedContainers.push(containerId);
    },
  }));
  assert.deepEqual(removedContainers, ["managed-orphan"]);
  assert.equal(result.removedContainers, 1);
});

test("desired-state cleanup reports residual resources and retries them next cycle", async () => {
  resetResourceCleanupStateForTests();
  let attempts = 0;
  const deps = dependencies({
    listContainers: async () => [
      { containerId: "terminal", jobId: terminalJob, attemptId: oldAttempt, state: "exited" },
    ],
    listVolumes: async () => [],
    removeContainer: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("daemon busy");
    },
  });
  const first = await cleanupManagedResourcesOnce(deps);
  const second = await cleanupManagedResourcesOnce(deps);
  assert.equal(first.residualContainers, 1);
  assert.equal(first.failures, 1);
  assert.equal(second.removedContainers, 1);
  assert.equal(second.residualContainers, 0);
  assert.equal(attempts, 2);
});

test("desired-state cleanup reports ownership-fenced skips rather than removals", async () => {
  resetResourceCleanupStateForTests();
  const generation = "55555555-5555-4555-8555-555555555555";
  const result = await cleanupManagedResourcesOnce(dependencies({
    loadActiveResources: async () => [],
    listContainers: async () => [{ containerId: "became-active", jobId: terminalJob, attemptId: oldAttempt, state: "running" }],
    listVolumes: async () => [{ volumeName: `deepsonar-assets-${terminalJob}`, jobId: terminalJob, generation }],
    removeContainer: async (id, jobId, attemptId) => {
      assert.deepEqual([id, jobId, attemptId], ["became-active", terminalJob, oldAttempt]);
      return false;
    },
    removeVolumeForJob: async (jobId, expectedGeneration) => {
      assert.equal(jobId, terminalJob);
      assert.equal(expectedGeneration, generation);
      return false;
    },
  }));
  assert.equal(result.removedContainers + result.removedVolumes, 0);
  assert.equal(result.skippedContainers, 1);
  assert.equal(result.skippedVolumes, 1);
  assert.equal(result.untrackedVolumes, 0);
  assert.equal(result.failures + result.residualContainers + result.residualVolumes, 0);
});

test("desired-state cleanup forwards allocationReceipt and separates skipped vs untracked volume gauges", async () => {
  resetResourceCleanupStateForTests();
  const removedGen = "55555555-5555-4555-8555-555555555551";
  const conflictGen = "55555555-5555-4555-8555-555555555552";
  const legacyGen = "55555555-5555-4555-8555-555555555553";
  const foreignJob = "66666666-6666-4666-8666-666666666666";
  const seen: Array<[string, string | undefined, string | undefined]> = [];
  const result = await cleanupManagedResourcesOnce(dependencies({
    loadActiveResources: async () => [],
    listContainers: async () => [],
    listVolumes: async () => [
      { volumeName: `deepsonar-assets-g${removedGen.replaceAll("-", "")}`, jobId: terminalJob, generation: removedGen, allocationReceipt: "101" },
      { volumeName: `deepsonar-assets-g${conflictGen.replaceAll("-", "")}`, jobId: terminalJob, generation: conflictGen, allocationReceipt: "999" },
      { volumeName: `deepsonar-assets-g${legacyGen.replaceAll("-", "")}`, jobId: foreignJob, generation: legacyGen },
      { volumeName: `deepsonar-assets-${foreignJob}`, jobId: foreignJob },
    ],
    removeVolumeForJob: async (jobId, expectedGeneration, allocationReceipt) => {
      seen.push([jobId, expectedGeneration, allocationReceipt]);
      if (allocationReceipt === "101") return "removed";
      if (allocationReceipt === "999") return "skipped";
      return "untracked";
    },
  }));
  assert.deepEqual(seen, [
    [terminalJob, removedGen, "101"],
    [terminalJob, conflictGen, "999"],
    [foreignJob, legacyGen, undefined],
    [foreignJob, undefined, undefined],
  ]);
  assert.equal(result.removedVolumes, 1);
  assert.equal(result.skippedVolumes, 1);
  assert.equal(result.untrackedVolumes, 2);
  assert.equal(result.failures, 0);
  assert.equal(getProcessGauge("deepsonar_cleanup_skipped_volumes"), 1);
  assert.equal(getProcessGauge("deepsonar_cleanup_untracked_volumes"), 2);
});

test("desired-state cleanup preserves volume failures and the observed generation", async () => {
  resetResourceCleanupStateForTests();
  const generation = "55555555-5555-4555-8555-555555555555";
  let calls = 0;
  const deps = dependencies({
    listContainers: async () => [],
    listVolumes: async () => [{ volumeName: `deepsonar-assets-${terminalJob}`, jobId: terminalJob, generation }],
    removeVolumeForJob: async (jobId, expectedGeneration) => {
      assert.equal(jobId, terminalJob);
      assert.equal(expectedGeneration, generation);
      calls += 1;
      if (calls === 1) throw new Error("volume generation mismatch");
    },
  });
  const first = await cleanupManagedResourcesOnce(deps);
  assert.equal(first.removedVolumes + first.skippedVolumes, 0);
  assert.equal(first.failures, 1);
  assert.equal(first.residualVolumes, 1);
  const second = await cleanupManagedResourcesOnce(deps);
  assert.equal(second.removedVolumes, 1);
  assert.equal(second.failures, 0);
  assert.equal(calls, 2);
});

test("desired-state cleanup is non-reentrant", async () => {
  resetResourceCleanupStateForTests();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = cleanupManagedResourcesOnce(dependencies({
    loadActiveResources: async () => {
      await blocked;
      return [];
    },
    listContainers: async () => [],
    listVolumes: async () => [],
  }));
  const overlapping = await cleanupManagedResourcesOnce(dependencies());
  assert.equal(overlapping.skipped, true);
  release();
  await first;
});

test("#1489 orphan volume metrics separate DB-verified reclaimable, untracked, and mismatched receipt conflicts", async () => {
  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const deletedVerifiedJob = "55555555-5555-4555-8555-555555555551";
  const terminalExistingJob = "55555555-5555-4555-8555-555555555552";
  const mismatchedReceiptJob = "55555555-5555-4555-8555-555555555553";
  const legacyDeletedJob = "55555555-5555-4555-8555-555555555554";
  const verifiedGen = "66666666-6666-4666-8666-666666666661";
  const conflictGen = "66666666-6666-4666-8666-666666666662";

  const summary = await refreshSharedAssetsOrphanMetrics({
    loadActiveJobIds: async () => new Set([activeJob]),
    listManagedVolumes: async () => [
      // Active job volume: ignored by orphan metrics
      {
        volumeName: `deepsonar-assets-${activeJob}`,
        jobId: activeJob,
        createdAt: new Date(nowMs - 999_000).toISOString(),
      },
      // Verified local receipt for deleted job: reclaimable (120s)
      {
        volumeName: `deepsonar-assets-g${verifiedGen.replaceAll("-", "")}`,
        jobId: deletedVerifiedJob,
        generation: verifiedGen,
        allocationReceipt: "101",
        createdAt: new Date(nowMs - 120_000).toISOString(),
      },
      // Existing terminal job without receipt: reclaimable via local jobs row (60s)
      {
        volumeName: `deepsonar-assets-${terminalExistingJob}`,
        jobId: terminalExistingJob,
        createdAt: new Date(nowMs - 60_000).toISOString(),
      },
      // Very old (24h) volume with receipt label that fails local DB verification: conflict, MUST NOT inflate reclaimable age
      {
        volumeName: `deepsonar-assets-g${conflictGen.replaceAll("-", "")}`,
        jobId: mismatchedReceiptJob,
        generation: conflictGen,
        allocationReceipt: "999",
        createdAt: new Date(nowMs - 86_400_000).toISOString(),
      },
      // Very old (48h) legacy volume without receipt and absent job: untracked, MUST NOT inflate reclaimable age
      {
        volumeName: `deepsonar-assets-${legacyDeletedJob}`,
        jobId: legacyDeletedJob,
        createdAt: new Date(nowMs - 172_800_000).toISOString(),
      },
    ],
    hasJobRow: async (jobId) => jobId.toLowerCase() === terminalExistingJob,
    verifyVolumeReceipt: async (volume) =>
      volume.jobId.toLowerCase() === deletedVerifiedJob
      && volume.generation?.toLowerCase() === verifiedGen
      && volume.allocationReceipt === "101",
  }, () => nowMs);

  assert.deepEqual(summary, {
    total: 4,
    reclaimable: 2,
    untracked: 1,
    conflict: 1,
    reclaimableAgeSeconds: 120,
    untrackedAgeSeconds: 172_800,
    conflictAgeSeconds: 86_400,
  });
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes"), 4);
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes_reclaimable"), 2);
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes_untracked"), 1);
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes_conflict"), 1);
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volume_age_seconds"), 120);
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_untracked_age_seconds"), 172_800);
  assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_conflict_age_seconds"), 86_400);
});

test("desired-state cleanup integrates warm-pool orphan sweep and surfaces failures without swallowing", async () => {
  resetResourceCleanupStateForTests();
  const okResult = await cleanupManagedResourcesOnce(dependencies({
    loadActiveResources: async () => [],
    listContainers: async () => [],
    listVolumes: async () => [],
    cleanupWarmPoolOrphans: async () => ({ removed: 2, failed: 1 }),
  }));
  assert.equal(okResult.removedContainers, 2);
  assert.equal(okResult.residualContainers, 1);
  assert.equal(okResult.failures, 1);

  const errResult = await cleanupManagedResourcesOnce(dependencies({
    loadActiveResources: async () => [],
    listContainers: async () => [],
    listVolumes: async () => [],
    cleanupWarmPoolOrphans: async () => { throw new Error("warm-pool list failed"); },
  }));
  assert.equal(errResult.removedContainers, 0);
  assert.equal(errResult.residualContainers, 1);
  assert.equal(errResult.failures, 1);
});

test("loadProtectedWarmPoolSandboxIds includes active worker_sandbox_leases during rebindLease-to-DB window", async () => {
  const queries: string[] = [];
  const fakeDb = (async (strings: TemplateStringsArray) => {
    const queryText = strings.join("?");
    queries.push(queryText);
    if (queryText.includes("FROM worker_sandbox_leases")) {
      return [{ sandbox_id: "sbx-lease-provisioning" }];
    }
    if (queryText.includes("FROM job_attempt_effects")) {
      return [{ sandbox_id: "sbx-pending-host-cleanup" }];
    }
    return [{ sandbox_id: "sbx-running-job" }];
  }) as unknown as Parameters<typeof loadProtectedWarmPoolSandboxIds>[0];

  const protectedIds = await loadProtectedWarmPoolSandboxIds(fakeDb);
  assert.equal(queries.length, 3);
  assert.ok(queries.some((q) => q.includes("FROM worker_sandbox_leases l") && q.includes("JOIN jobs j ON j.id::text = l.job_id")));
  assert.deepEqual([...protectedIds].sort(), [
    "sbx-lease-provisioning",
    "sbx-pending-host-cleanup",
    "sbx-running-job",
  ]);
});

test("#1838 canAdoptLateOrphanEffect accepts unknown/pending/not_applied and rejects never_started/planned", () => {
  assert.equal(canAdoptLateOrphanEffect(null), false);
  assert.equal(canAdoptLateOrphanEffect(undefined), false);
  assert.equal(canAdoptLateOrphanEffect({ status: "planned", settlement_json: {} }), false);
  assert.equal(canAdoptLateOrphanEffect({ status: "settled", settlement_json: { result: "never_started", external_effect: false } }), false);
  assert.equal(canAdoptLateOrphanEffect({ status: "settled", settlement_json: { external_effect: false } }), false);
  assert.equal(canAdoptLateOrphanEffect({ status: "effect_pending", settlement_json: {} }), true);
  assert.equal(canAdoptLateOrphanEffect({ status: "unknown", settlement_json: { result: "unknown_effect" } }), true);
  assert.equal(canAdoptLateOrphanEffect({ status: "settled", settlement_json: { outcome: "not_applied" } }), true);
});

test("#1838 removeOrAdoptLateOrphanContainer retries removal only after adopted_late_orphan", async () => {
  let removeCalls = 0;
  let adoptCalls = 0;
  // Normal removal succeeds immediately without invoking adoption.
  assert.equal(await removeOrAdoptLateOrphanContainer({
    removeOnce: async () => { removeCalls += 1; return true; },
    adoptLateOrphan: async () => { adoptCalls += 1; return "adopted_late_orphan"; },
  }), true);
  assert.equal(removeCalls, 1);
  assert.equal(adoptCalls, 0);

  // Late orphan adopted -> retries removal once and succeeds.
  removeCalls = 0;
  adoptCalls = 0;
  assert.equal(await removeOrAdoptLateOrphanContainer({
    removeOnce: async () => { removeCalls += 1; return removeCalls === 2; },
    adoptLateOrphan: async () => { adoptCalls += 1; return "adopted_late_orphan"; },
  }), true);
  assert.equal(removeCalls, 2);
  assert.equal(adoptCalls, 1);

  // Unconfirmed / absent / duplicate / not_recorded -> never retries removal.
  for (const outcome of ["unconfirmed", "absent", "duplicate", "not_recorded"] as const) {
    removeCalls = 0;
    adoptCalls = 0;
    assert.equal(await removeOrAdoptLateOrphanContainer({
      removeOnce: async () => { removeCalls += 1; return false; },
      adoptLateOrphan: async () => { adoptCalls += 1; return outcome; },
    }), false);
    assert.equal(removeCalls, 1, outcome);
    assert.equal(adoptCalls, 1, outcome);
  }
});

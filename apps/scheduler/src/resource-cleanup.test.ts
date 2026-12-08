import assert from "node:assert/strict";
import test from "node:test";
import { getProcessGauge } from "./metrics.js";
import {
  cleanupManagedResourcesOnce,
  resetResourceCleanupStateForTests,
  shouldCleanupManagedResources,
  type DesiredStateCleanupDependencies,
} from "./resource-cleanup.js";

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

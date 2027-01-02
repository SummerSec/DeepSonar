import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import postgres from "postgres";
import type { SharedAssetLifecycleSession } from "./shared-asset-lifecycle.js";
import type { SharedAssetSelection } from "./domains/shared-assets/index.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function captureOutcome<T>(work: Promise<T>, release: () => void): Promise<PromiseSettledResult<T>> {
  return work.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason) => { release(); return { status: "rejected" as const, reason }; },
  );
}

async function bounded<T>(promise: PromiseLike<T>, message: string, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

if (!testDatabaseUrl) {
  test("shared-asset lifecycle integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("isolated PostgreSQL: cross-process asset lifecycle and Dispatcher lock ordering", { timeout: 60_000 }, async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_shared_assets_${process.pid}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const previousEnv = new Map(["DATABASE_URL", "AGENT_MODE", "DEEPSONAR_DB_POOL_MAX"].map((key) => [key, process.env[key]]));
    const actorClients: ReturnType<typeof postgres>[] = [];
    let business: typeof import("./db.js").sql | undefined;
    let controlClient: ReturnType<typeof postgres> | undefined;
    let createdDatabase = false;
    let failed = false;
    let failure: unknown;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      createdDatabase = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_DB_POOL_MAX = "1";
      // No value imports of Scheduler modules may precede the explicit isolated URL.
      const database = await import("./db.js");
      const { migrate, sql } = database;
      business = sql;
      const { config } = await import("./config.js");
      const recovery = await import("./domains/job-attempt/recovery.js");
      const { renewCurrentAttemptLease } = await import("./attempt-lease.js");
      const { jobVolumeAllocation, claimPendingJobs, lockCurrentProvisioningAttempt, retryProvisioningJob } = await import("./dispatcher.js");
      const { recordProvisionFailureEvidence } = await import("./provision-failure-evidence.js");
      const { acquireSharedAssetPreparation, cleanupSharedAssetsForJob, cleanupSandboxResourceForJob,
        recordDockerVolumeAllocation, cleanupScannedSharedAssetsForJob, SharedAssetLifecycleConflictError } = await import("./shared-asset-lifecycle.js");
      const { beginEffect, createAttempt, markEffectUnknown, requestAttemptCancel, settleAttemptTerminal,
        settleEffect, settleUnstartedProvisionEffect, updateAttemptResource } = await import("./domains/job-attempt/index.js");
      const control = postgres(targetUrl.toString(), { max: 2, connection: { statement_timeout: 10_000 } });
      controlClient = control;
      const projectId = randomUUID();
      const canvasId = randomUUID();
      const snapshot = { agent_cli: "claude-code", credential_provider: "anthropic", model: "shared-assets-test-model" };

      function actor(name: string) {
        const opened = barrier();
        let pid = 0;
        return {
          opened: opened.promise,
          pid: () => pid,
          connect: async (): Promise<SharedAssetLifecycleSession> => {
            const client = postgres(targetUrl.toString(), {
              max: 1, connection: { application_name: `test-shared-assets-${name}`, statement_timeout: 10_000 },
            });
            actorClients.push(client);
            const session = await client.reserve();
            const [backend] = await session`SELECT pg_backend_pid() AS pid`;
            pid = Number(backend!.pid);
            opened.resolve();
            return {
              // SAFETY: a reserved postgres.js session is the production tagged-template query interface.
              query: session as unknown as SharedAssetLifecycleSession["query"],
              close: async () => { session.release(); await client.end({ timeout: 0 }); },
            };
          },
        };
      }

      async function waitBlocked(pid: number) {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const [row] = await control`SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0 AS blocked`;
          if (row?.blocked === true) return;
          await delay(10); // Poll an observed PostgreSQL lock state, not an assumed scheduling delay.
        }
        assert.fail(`backend ${pid} never reached its expected blocked state`);
      }

      async function fixture(current = true) {
        const jobId = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', ${current ? "provisioning" : "failed"}, ${sql.json(snapshot as never)})`;
        return sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          const old = await createAttempt(tx, jobId);
          await settleAttemptTerminal(tx, jobId, "failed", { reason: "fixture_terminal" });
          const next = current ? await createAttempt(tx, jobId) : null;
          return { jobId, oldAttempt: String(old.id), newAttempt: next ? String(next.id) : "" };
        });
      }

      assert.equal(config.db.poolMax, 1);
      assert.equal(config.databaseUrl, targetUrl.toString());
      await migrate();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'shared-asset serialization integration')`;
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'shared-asset serialization')`;

      await t.test("#2160 调度器按需分配 PVC，回执贯穿清单、交付核验和孤儿扫描", async () => {
        const { KubernetesSharedAssetsVolumeManager, DEFAULT_SHARED_ASSETS_HELPER_IMAGE } = await import("@deepsonar/runtime-sandbox");
        const { verifyRecordedVolumeAllocation } = await import("./shared-asset-lifecycle.js");
        const { jobId, newAttempt } = await fixture();
        const lease = await acquireSharedAssetPreparation({ jobId, attemptId: newAttempt, canvasId });
        const volume = jobVolumeAllocation(jobId, newAttempt, randomUUID());
        const label = "deepsonar.shared_assets.allocation_receipt";
        const manifests: { kind: string; metadata: { name: string; labels: Record<string, string> } }[] = [];
        let deleted = 0;
        const manager = new KubernetesSharedAssetsVolumeManager({
          helperImage: DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
          kubectl: async args => {
            if (args[0] === "apply") manifests.push(parse(await readFile(args[2]!, "utf8")));
            if (args[0] === "get" && args[1] === "storageclass") return JSON.stringify({ items: [{ metadata: { name: "local" } }] });
            if (args[0] === "get" && args[1] === "pod") return JSON.stringify({ status: { phase: "Running" } });
            if (args[0] === "get" && args[1] === "pvc") {
              const pvc = manifests[0];
              return JSON.stringify(args.includes("-l") ? { items: [pvc] } : pvc);
            }
            if (args[0] === "delete" && args[1] === "pvc") deleted++;
            return "{}";
          },
        });
        try {
          const name = await manager.prepare({
            ...volume, candidateCount: 1, onDemandEnabled: true, assertCurrent: lease.assertCurrent, files: [], catalog: {},
          });
          const receipt = volume.allocationReceipt;
          assert.ok(receipt && name);
          assert.deepEqual(manifests.map(m => [m.kind, m.metadata.labels[label]]), [["PersistentVolumeClaim", receipt], ["Pod", receipt]]);
          const [entry] = await manager.listManaged();
          assert.ok(entry);
          assert.equal(entry.volumeName, name);
          assert.equal(entry.allocationReceipt, receipt);
          assert.equal(await verifyRecordedVolumeAllocation(entry), true);
          manifests[0]!.metadata.labels[label] = "999999999";
          const [changed] = await manager.listManaged();
          assert.ok(changed);
          assert.equal(await verifyRecordedVolumeAllocation(changed), false);
          const result = await manager.reconcileOnDemand({
            jobId, attemptId: newAttempt, generation: volume.generation, allocationReceipt: receipt,
            versionId: randomUUID(), relativePath: "project/a.txt", expectedSha256: "a".repeat(64), expectedByteLength: 1,
          });
          assert.equal(result.status, "unknown");
          assert.equal(result.reason, "volume_ownership_mismatch");
          await assert.rejects(manager.removeForJob(jobId, volume.generation, lease.assertCurrent, receipt), /receipt changed/);
          assert.equal(deleted, 0);
          manifests[0]!.metadata.labels[label] = receipt;
          await manager.removeForJob(jobId, volume.generation, lease.assertCurrent, receipt);
          assert.equal(deleted, 1);
        } finally { await lease.release(); }
      });

      await t.test("#2147 CAS 准备租约、挂载和删除前复核均重置空闲窗口", async () => {
        const { runSharedAssetsCasVolumeGcPass } = await import("./shared-assets-cas-gc.js");
        const scope = await fixture();
        const volumeName = "deepsonar-assets-cas-g" + "a".repeat(32);
        const digest = "a".repeat(64);
        let removed = 0;
        const gc = (seconds: number, mountedAfter = Infinity) => {
          let checks = 0;
          return runSharedAssetsCasVolumeGcPass({
            now: new Date(1_800_000_000_000 + seconds * 1000), maxIdleSec: 10,
            listMountedVolumes: async () => new Set(++checks >= mountedAfter ? [volumeName] : []),
            casManager: {
              ensure: async () => { throw new Error("不应创建卷"); },
              listManaged: async () => [{ volumeName, digest, scopeHash: digest, catalogSha256: digest,
                fileCount: 1, createdAt: "2020-01-01T00:00:00Z" }],
              removeVolume: async (_, permit) => { await permit?.(); removed++; },
            },
          });
        };
        assert.equal((await gc(0)).skippedFresh, 1);
        const lease = await acquireSharedAssetPreparation({ jobId: scope.jobId, attemptId: scope.newAttempt, canvasId });
        try {
          await lease.reserveCasVolume(volumeName);
          assert.equal((await gc(15)).skippedInUse, 1);
        } finally { await lease.release(); }
        assert.equal((await gc(20)).skippedFresh, 1);
        assert.equal((await gc(31, 1)).skippedInUse, 1);
        assert.equal((await gc(32)).skippedFresh, 1);
        assert.equal((await gc(45, 2)).skippedInUse, 1);
        assert.equal((await gc(46)).skippedFresh, 1);
        assert.equal((await gc(55)).skippedFresh, 1);
        assert.equal(removed, 0);
        assert.equal((await gc(56)).removedCount, 1);
        assert.equal(removed, 1);
      });

      await t.test("boot and periodic cleanup reject foreign UUIDs and copied labels, but remove DB-bound terminal and old resources", async () => {
        const scope = await fixture(false);
        await sql`UPDATE job_attempts SET sandbox_id='owned-terminal' WHERE id=${scope.oldAttempt}`;
        const older = await fixture(false);
        await sql`UPDATE job_attempts SET sandbox_id='owned-old' WHERE id=${older.oldAttempt}`;
        const next = await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          const attempt = await createAttempt(tx, older.jobId);
          await updateAttemptResource(tx, String(attempt.id), { sandboxId: "owned-next" });
          await settleAttemptTerminal(tx, older.jobId, "failed");
          return String(attempt.id);
        });
        const { runner, sharedAssetsVolumeManager } = await import("./runtime.js");
        const { reconcileOnBoot } = await import("./reconcile.js");
        const { cleanupManagedResourcesOnce } = await import("./resource-cleanup.js");
        const original = { list: runner.listResources, destroy: runner.destroyResource,
          volumes: sharedAssetsVolumeManager.listManaged, remove: sharedAssetsVolumeManager.removeForJob,
          mode: config.runtime.agentMode };
        const foreignJob = randomUUID();
        const wiped = await fixture();
        const generation = randomUUID();
        const allocationReceipt = await recordDockerVolumeAllocation(wiped.jobId, wiped.newAttempt, generation);
        await sql`DELETE FROM jobs WHERE id = ${wiped.jobId}`;
        try {
          assert.equal(Reflect.set(config.runtime, "agentMode", "real"), true);
          for (const run of [() => cleanupManagedResourcesOnce(), reconcileOnBoot]) {
            let resources = [
              { resourceId: "foreign", jobId: foreignJob, attemptId: randomUUID() },
              { resourceId: "copied-labels", jobId: scope.jobId, attemptId: scope.oldAttempt },
              { resourceId: "wrong-attempt", jobId: scope.jobId, attemptId: next },
              { resourceId: "owned-terminal", jobId: scope.jobId, attemptId: scope.oldAttempt },
              { resourceId: "owned-old", jobId: older.jobId, attemptId: older.oldAttempt },
              { resourceId: "owned-next", jobId: older.jobId, attemptId: next },
            ];
            const destroyed: string[] = [], removedVolumes: string[] = [];
            runner.listResources = async () => resources;
            runner.destroyResource = async (resource) => {
              destroyed.push(resource.resourceId);
              resources = resources.filter(item => item.resourceId !== resource.resourceId);
            };
            let inventory = [
              { volumeName: "wiped-owned", jobId: wiped.jobId, generation, allocationReceipt },
              { volumeName: "wrong-generation", jobId: wiped.jobId, generation: randomUUID(), allocationReceipt },
              { volumeName: "wrong-job", jobId: foreignJob, generation, allocationReceipt },
              { volumeName: "foreign-receipt", jobId: scope.jobId, generation, allocationReceipt },
              { volumeName: `deepsonar-assets-${foreignJob}`, jobId: foreignJob },
              { volumeName: `deepsonar-assets-${scope.jobId}`, jobId: scope.jobId },
            ];
            sharedAssetsVolumeManager.listManaged = async () => inventory;
            sharedAssetsVolumeManager.removeForJob = async (id, gen, assertCurrent, receipt) => {
              await assertCurrent?.();
              const matches = inventory.filter(v => v.jobId === id && v.generation === gen && v.allocationReceipt === receipt);
              removedVolumes.push(...matches.map(v => v.volumeName));
              inventory = inventory.filter(v => !matches.includes(v));
            };
            const outcome = await run();
            if (outcome) {
              assert.equal(outcome.removedVolumes, 2);
              assert.equal(outcome.skippedVolumes, 3);
              assert.equal(outcome.untrackedVolumes, 1);
            }
            assert.deepEqual([...new Set(destroyed)].sort(), ["owned-next", "owned-old", "owned-terminal"]);
            assert.deepEqual(removedVolumes.sort(), [`deepsonar-assets-${scope.jobId}`, "wiped-owned"]);
            assert.equal(inventory.length, 4);
            assert.ok(!destroyed.some(id => ["foreign", "copied-labels", "wrong-attempt"].includes(id)));
          }
        } finally {
          runner.listResources = original.list;
          runner.destroyResource = original.destroy;
          sharedAssetsVolumeManager.listManaged = original.volumes;
          sharedAssetsVolumeManager.removeForJob = original.remove;
          assert.equal(Reflect.set(config.runtime, "agentMode", original.mode), true);
        }
      });

      await t.test("deleted Job receipt cannot override a returning owner or an active Attempt", async () => {
        const scope = await fixture();
        const generation = randomUUID();
        await assert.rejects(recordDockerVolumeAllocation(scope.jobId, scope.oldAttempt, generation), /stale_attempt/);
        const allocationReceipt = await recordDockerVolumeAllocation(scope.jobId, scope.newAttempt, generation);
        const volume = { jobId: scope.jobId, generation, allocationReceipt };
        const unexpected = async () => assert.fail("must not remove");
        assert.equal(await cleanupScannedSharedAssetsForJob(volume, unexpected), false);
        await sql`DELETE FROM jobs WHERE id = ${scope.jobId}`;
        for (const invalid of ["-1", "9223372036854775808", "bogus", undefined]) {
          assert.equal(await cleanupScannedSharedAssetsForJob({ ...volume, allocationReceipt: invalid }, unexpected), false);
        }
        await assert.rejects(cleanupScannedSharedAssetsForJob(volume, async assertCurrent => {
          await sql`INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json)
            VALUES (${scope.jobId}, ${projectId}, 'audit', 'failed', ${sql.json(snapshot as never)})`;
          await assertCurrent();
          assert.fail("must not remove after Job reappeared");
        }), /stale_attempt/);
      });

      await t.test("settled provision proves the exact leftover even before Attempt sandbox binding", async () => {
        const scope = await fixture(false);
        await sql`INSERT INTO job_attempt_effects (attempt_id,job_id,effect_id,effect_kind,status,settlement_json)
          VALUES (${scope.oldAttempt},${scope.jobId},'provision:1','provision','settled','{"sandbox_id":"settled-leftover"}')`;
        const removed: string[] = [];
        for (const id of ["settled-leftover", "copied-labels"]) {
          const accepted = await cleanupSandboxResourceForJob({ jobId: scope.jobId, attemptId: scope.oldAttempt, resourceId: id },
            async (assertCurrent) => { await assertCurrent(); removed.push(id); });
          assert.equal(accepted, id === "settled-leftover");
        }
        assert.deepEqual(removed, ["settled-leftover"]);
        await sql`UPDATE job_attempt_effects SET status='unknown' WHERE attempt_id=${scope.oldAttempt}`;
        assert.equal(await cleanupSandboxResourceForJob({ jobId: scope.jobId, resourceId: "settled-leftover" },
          async () => { assert.fail("an unknown provision is not resource ownership proof"); }), false);
      });

      await t.test("old bound sandbox can be reclaimed while a different current Attempt stays active", async () => {
        const scope = await fixture();
        await sql`UPDATE job_attempts SET sandbox_id='old-bound' WHERE id=${scope.oldAttempt}`;
        await sql`UPDATE job_attempts SET sandbox_id='current-bound' WHERE id=${scope.newAttempt}`;
        await sql`UPDATE jobs SET status='running',sandbox_id='current-bound' WHERE id=${scope.jobId}`;
        const removed: string[] = [];
        for (const [attemptId, resourceId] of [[scope.oldAttempt, "old-bound"], [scope.newAttempt, "current-bound"]] as const) {
          assert.equal(await cleanupSandboxResourceForJob({ jobId: scope.jobId, attemptId, resourceId },
            async (assertCurrent) => { await assertCurrent(); removed.push(resourceId); }), attemptId === scope.oldAttempt);
        }
        assert.deepEqual(removed, ["old-bound"]);
        await sql.begin(tx => settleAttemptTerminal(tx as unknown as typeof sql, scope.jobId, "failed"));
        await sql`UPDATE jobs SET status='failed' WHERE id=${scope.jobId}`;
      });

      await t.test("the latest Attempt can use the persisted Job sandbox pointer, but not a foreign Attempt", async () => {
        const scope = await fixture(false);
        await sql`UPDATE jobs SET sandbox_id='job-bound-only' WHERE id=${scope.jobId}`;
        let removed = 0;
        assert.equal(await cleanupSandboxResourceForJob({ jobId: scope.jobId, resourceId: "job-bound-only" },
          async (assertCurrent) => { await assertCurrent(); removed += 1; }), true);
        assert.equal(await cleanupSandboxResourceForJob({ jobId: scope.jobId, attemptId: randomUUID(), resourceId: "job-bound-only" },
          async () => { assert.fail("the pointer does not authorize an unrelated Attempt"); }), false);
        assert.equal(removed, 1);
      });

      await t.test("sandbox cleanup waits for preparation and checks the binding after acquiring the Job lock", async () => {
        const scope = await fixture();
        await sql`UPDATE job_attempts SET sandbox_id='old-scanned' WHERE id=${scope.oldAttempt}`;
        const preparingActor = actor("sandbox-prepare");
        const cleanupActor = actor("sandbox-inventory");
        const lease = await acquireSharedAssetPreparation({ jobId: scope.jobId, attemptId: scope.newAttempt }, preparingActor.connect);
        let removed = false;
        const cleanup = cleanupSandboxResourceForJob({ jobId: scope.jobId, attemptId: scope.oldAttempt, resourceId: "old-scanned" },
          async (assertCurrent) => { await assertCurrent(); removed = true; }, cleanupActor.connect);
        void cleanup.catch(() => {});
        try {
          await bounded(cleanupActor.opened, "sandbox cleanup session did not open");
          await waitBlocked(cleanupActor.pid());
          assert.equal(removed, false);
          await control`UPDATE job_attempts SET sandbox_id='replaced-before-lock' WHERE id=${scope.oldAttempt}`;
          await lease.release();
          assert.equal(await cleanup, false);
          assert.equal(removed, false);
        } finally {
          await lease.release();
          await cleanup.catch(() => {});
          await sql.begin(tx => settleAttemptTerminal(tx as unknown as typeof sql, scope.jobId, "failed"));
          await sql`UPDATE jobs SET status='failed' WHERE id=${scope.jobId}`;
        }
      });

      await t.test("sandbox permit re-reads the DB binding and backend before destruction", async () => {
        const scope = await fixture(false);
        await sql`UPDATE job_attempts SET sandbox_id='before-rebind' WHERE id=${scope.oldAttempt}`;
        let destroyed = false;
        await assert.rejects(cleanupSandboxResourceForJob({ jobId: scope.jobId, attemptId: scope.oldAttempt, resourceId: "before-rebind" },
          async (assertCurrent) => {
            await control`UPDATE job_attempts SET sandbox_id='after-rebind' WHERE id=${scope.oldAttempt}`;
            await assertCurrent();
            destroyed = true;
          }), (error: unknown) => error instanceof SharedAssetLifecycleConflictError);
        assert.equal(destroyed, false);
      });

      await t.test("old finally is blocked during new prepare + runner handoff, then stale cleanup skips", async () => {
        const scope = await fixture();
        const prepareActor = actor("prepare-new");
        const cleanupActor = actor("finally-old");
        const mountStarted = barrier();
        const mountMayFinish = barrier();
        const generation = randomUUID();
        let volumeGeneration: string | null = generation;
        let removes = 0;
        const events = ["new-prepare"];
        const lease = await acquireSharedAssetPreparation({ jobId: scope.jobId, attemptId: scope.newAttempt, canvasId }, prepareActor.connect);
        let cleanup: Promise<boolean> | undefined;
        try {
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await lockCurrentProvisioningAttempt(tx, scope.jobId, scope.newAttempt, "preparing");
            await beginEffect(tx, scope.newAttempt, {
              effectId: "provision:2", kind: "provision",
              resourceIdentity: { job_id: scope.jobId, attempt_id: scope.newAttempt, shared_assets_generation: generation },
              intent: { runner: "barrier-stub" },
            });
          });
          const runnerProvision = (async () => {
            events.push("runner-mount-start");
            mountStarted.resolve();
            await mountMayFinish.promise;
            assert.equal(volumeGeneration, generation, "old cleanup must not delete the in-flight mount");
            events.push("runner-readonly-mount-handoff");
            return { sandboxId: "new-attempt-sandbox" };
          })();
          await mountStarted.promise;
          cleanup = cleanupSharedAssetsForJob({ jobId: scope.jobId, attemptId: scope.oldAttempt }, async () => {
            removes += 1;
            volumeGeneration = null;
          }, cleanupActor.connect);
          void cleanup.catch(() => {});
          await bounded(cleanupActor.opened, "cleanup session did not open");
          assert.notEqual(prepareActor.pid(), cleanupActor.pid());
          await waitBlocked(cleanupActor.pid());
          assert.equal(removes, 0);
          assert.equal(volumeGeneration, generation);
          mountMayFinish.resolve();
          const handle = await runnerProvision;
          await lease.assertCurrent();
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await lockCurrentProvisioningAttempt(tx, scope.jobId, scope.newAttempt, "provision.effect_pending");
            await settleEffect(tx, scope.newAttempt, "provision:2", { status: "settled", outcome: { sandbox_id: handle.sandboxId } });
            await updateAttemptResource(tx, scope.newAttempt, { sandboxId: handle.sandboxId, phase: "provisioned" });
            await tx`UPDATE jobs SET sandbox_id = ${handle.sandboxId}, status = 'running' WHERE id = ${scope.jobId}`;
          });
          events.push("attempt-job-binding");
          await lease.release();
          assert.equal(await cleanup, false);
          assert.equal(removes, 0);
          assert.equal(volumeGeneration, generation);
          assert.deepEqual(events, ["new-prepare", "runner-mount-start", "runner-readonly-mount-handoff", "attempt-job-binding"]);
        } finally {
          mountMayFinish.resolve();
          await lease.release();
          await cleanup?.catch(() => {});
        }
      });

      await t.test("old cleanup first; new prepare waits on a different backend and creates only after removal", async () => {
        const scope = await fixture(false);
        const cleanupActor = actor("cleanup-first");
        const prepareActor = actor("prepare-second");
        const removeStarted = barrier();
        const finishRemove = barrier();
        const events: string[] = [];
        let volumeGeneration: string | null = "old-generation";
        const cleanup = cleanupSharedAssetsForJob({ jobId: scope.jobId, attemptId: scope.oldAttempt }, async () => {
          events.push("old-remove-start");
          removeStarted.resolve();
          await finishRemove.promise;
          volumeGeneration = null;
          events.push("old-remove-finish");
        }, cleanupActor.connect);
        void cleanup.catch(() => {});
        let preparingLease: ReturnType<typeof acquireSharedAssetPreparation> | undefined;
        try {
          await bounded(removeStarted.promise, "cleanup did not reach removal");
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await tx`UPDATE jobs SET status = 'provisioning' WHERE id = ${scope.jobId}`;
            scope.newAttempt = String((await createAttempt(tx, scope.jobId)).id);
          });
          preparingLease = acquireSharedAssetPreparation({ jobId: scope.jobId, attemptId: scope.newAttempt }, prepareActor.connect);
          void preparingLease.catch(() => {});
          await bounded(prepareActor.opened, "prepare session did not open");
          await waitBlocked(prepareActor.pid());
          assert.notEqual(prepareActor.pid(), cleanupActor.pid());
          assert.equal(volumeGeneration, "old-generation");
          finishRemove.resolve();
          assert.equal(await cleanup, true);
          const lease = await preparingLease;
          try {
            volumeGeneration = "new-generation";
            events.push("new-prepare", "new-mount-handoff");
            await lease.assertCurrent();
          } finally { await lease.release(); }
          assert.equal(volumeGeneration, "new-generation");
          assert.deepEqual(events, ["old-remove-start", "old-remove-finish", "new-prepare", "new-mount-handoff"]);
        } finally {
          finishRemove.resolve();
          await cleanup.catch(() => {});
          if (preparingLease) await preparingLease.then((lease) => lease.release()).catch(() => {});
        }
      });

      await t.test("production lifecycle connection is independent even with a fully reserved max=1 business pool", async () => {
        const scope = await fixture();
        await sql.begin(async (tx) => {
          await tx`SELECT 1 AS business_connection_is_reserved`;
          const preparingLease = acquireSharedAssetPreparation({ jobId: scope.jobId, attemptId: scope.newAttempt });
          const lease = await bounded(preparingLease, "asset lock consumed the max=1 business pool").catch((error) => {
            void preparingLease.then((lateLease) => lateLease.release()).catch(() => {});
            throw error;
          });
          try {
            await lease.assertCurrent();
            const [row] = await tx`SELECT 1 AS business_query_still_works`;
            assert.equal(row!.business_query_still_works, 1);
          } finally { await lease.release(); }
        });
      });

      await t.test("provision settlement waits for Job before acquiring Attempt; no Attempt → Job cycle", async () => {
        const scope = await fixture();
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          await lockCurrentProvisioningAttempt(tx, scope.jobId, scope.newAttempt, "preparing");
          await beginEffect(tx, scope.newAttempt, {
            effectId: "provision:2", kind: "provision",
            resourceIdentity: { job_id: scope.jobId, attempt_id: scope.newAttempt }, intent: { runner: "lock-order-stub" },
          });
        });
        const [backend] = await sql`SELECT pg_backend_pid() AS pid`;
        let settlement: Promise<unknown> | undefined;
        await control.begin(async (tx) => {
          await tx`SELECT id FROM jobs WHERE id = ${scope.jobId} FOR UPDATE`;
          settlement = sql.begin(async (bindingTx) => {
            await lockCurrentProvisioningAttempt(bindingTx as unknown as typeof sql, scope.jobId, scope.newAttempt, "provision.effect_pending");
          });
          void settlement.catch(() => {});
          await waitBlocked(Number(backend!.pid));
          const [attempt] = await tx`SELECT id FROM job_attempts WHERE id = ${scope.newAttempt} FOR UPDATE NOWAIT`;
          assert.equal(attempt!.id, scope.newAttempt, "a blocked settlement must not already own the Attempt");
        });
        await bounded(settlement!, "ordered settlement did not resume after releasing Job");
      });

      await t.test("late old provision callback cannot bind/promote the new Attempt's Job", async () => {
        const scope = await fixture();
        await assert.rejects(sql.begin(async (tx) => {
          await lockCurrentProvisioningAttempt(tx as unknown as typeof sql, scope.jobId, scope.oldAttempt, "provision.effect_pending");
          await tx`UPDATE jobs SET sandbox_id = 'old-late-sandbox', status = 'running' WHERE id = ${scope.jobId}`;
        }), (error: unknown) => error instanceof SharedAssetLifecycleConflictError && error.reason === "stale_attempt");
        const [job] = await sql`SELECT status, sandbox_id FROM jobs WHERE id = ${scope.jobId}`;
        assert.equal(job!.status, "provisioning");
        assert.equal(job!.sandbox_id, null);
        const [attempt] = await sql`SELECT status, phase FROM job_attempts WHERE id = ${scope.newAttempt}`;
        assert.equal(attempt!.status, "active");
        assert.equal(attempt!.phase, "preparing");
      });

      for (const evidence of ["unknown", "pending", "settled-created", "settled-no-result", "not_applied", "result-only", "external-true", "external-null", "external-string-false", "never_started", "none"] as const) {
        await t.test(`actual retry wrapper admits only explicit no-create evidence: ${evidence}`, async () => {
          const scope = await fixture();
          if (evidence !== "none") await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await lockCurrentProvisioningAttempt(tx, scope.jobId, scope.newAttempt, "preparing");
            await beginEffect(tx, scope.newAttempt, {
              effectId: "provision:2", kind: "provision",
              resourceIdentity: { job_id: scope.jobId, attempt_id: scope.newAttempt }, intent: { runner: "evidence-stub" },
            });
            if (evidence === "unknown") await markEffectUnknown(tx, scope.newAttempt, "provision:2", new Error("opaque runner create failure"));
            else if (evidence === "never_started") await settleUnstartedProvisionEffect(tx, scope.newAttempt, "provision:2", "explicit pre-call failure");
            else if (evidence !== "pending") await settleEffect(tx, scope.newAttempt, "provision:2", {
              status: "settled", outcome: evidence === "settled-created" ? { sandbox_id: "known-created-sandbox" }
                : evidence === "settled-no-result" ? {}
                : evidence === "not_applied" ? { outcome: "not_applied", reconciled_by: "reconcile-effects" }
                : { result: "never_started", ...(evidence === "result-only" ? {} : {
                  external_effect: evidence === "external-true" ? true : evidence === "external-null" ? null : "false",
                }) },
            });
          });
          await recordProvisionFailureEvidence(sql, { jobId: scope.jobId, projectId, attemptId: scope.newAttempt,
            diagnostic: { stage: "create", session_observed: false, cancelled: false, http_status: 500,
              signals: { execd_distribution_failed: false, broken_pipe: false, connection_reset: false, timeout: false } } });
          const [attempt] = await sql`SELECT * FROM job_attempts WHERE id = ${scope.newAttempt}`;
          // #1309 评审 r2：宿主当日实查只作观测，不构成结算值，也不构成自动重跑授权。
          const admitted = evidence === "never_started" || evidence === "none";
          assert.equal(await retryProvisioningJob(scope.jobId, attempt!,
            "Failed to create directory /opt/opensandbox in sandbox: 500 Server Error"), admitted);
          const [job] = await sql`SELECT status FROM jobs WHERE id = ${scope.jobId}`;
          const [active] = await sql`SELECT id, phase FROM job_attempts WHERE job_id = ${scope.jobId} AND status = 'active'`;
          const [count] = await sql`SELECT count(*)::int AS attempts FROM job_attempts WHERE job_id = ${scope.jobId}`;
          assert.equal(job!.status, admitted ? "pending" : "provisioning");
          assert.equal(count!.attempts, admitted ? 3 : 2);
          if (admitted) {
            assert.notEqual(active!.id, scope.newAttempt);
            assert.equal(active!.phase, "preparing");
          } else {
            assert.equal(active!.id, scope.newAttempt, "refusal must not replace the active Attempt");
            const [effect] = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id = ${scope.newAttempt}`;
            assert.equal(effect!.status, evidence === "unknown" ? "unknown" : evidence === "pending" ? "effect_pending" : "settled");
          }
        });
      }

      for (const owner of ["stale", "cancelled"] as const) {
        await t.test(`actual retry wrapper rejects ${owner} caller even with no provision effect`, async () => {
          const scope = await fixture();
          if (owner === "cancelled") await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await tx`SELECT id FROM jobs WHERE id = ${scope.jobId} FOR UPDATE`;
            await requestAttemptCancel(tx, scope.jobId, "fixture_cancel");
          });
          const [attempt] = await sql`SELECT * FROM job_attempts WHERE id = ${owner === "stale" ? scope.oldAttempt : scope.newAttempt}`;
          assert.equal(await retryProvisioningJob(scope.jobId, attempt!, "transient startup failure"), false);
          const [job] = await sql`SELECT status FROM jobs WHERE id = ${scope.jobId}`;
          const [active] = await sql`SELECT id FROM job_attempts WHERE job_id = ${scope.jobId} AND status = 'active'`;
          assert.equal(job!.status, "provisioning");
          assert.equal(active!.id, scope.newAttempt);
        });
      }

      await t.test("expired create admission defers after consumed retry without replenishing or consuming its budget", async () => {
        const scope = await fixture();
        await sql`UPDATE job_attempts SET outcome_json='{"reason":"provision_retry"}' WHERE id=${scope.oldAttempt}`;
        const { countConsumedProvisionRetries } = await import("./provision-retry-budget.js");
        for (let turn = 0; turn < 2; turn += 1) {
          const [attempt] = await sql`SELECT * FROM job_attempts WHERE job_id=${scope.jobId} AND status='active'`;
          await sql.begin(async txRaw => {
            const tx = txRaw as unknown as typeof sql;
            await tx`UPDATE jobs SET status='provisioning' WHERE id=${scope.jobId}`;
            await lockCurrentProvisioningAttempt(tx, scope.jobId, String(attempt!.id), "preparing");
            const effectId = `provision:${attempt!.attempt_no}`;
            await beginEffect(tx, String(attempt!.id), { effectId, kind: "provision", intent: { runner: "not-invoked" } });
            await settleUnstartedProvisionEffect(tx, String(attempt!.id), effectId, "create admission expired before outbound");
          });
          assert.equal(await retryProvisioningJob(scope.jobId, attempt!, "expired admission", "provision_admission_deferred"), true);
          assert.equal((await sql`SELECT status FROM jobs WHERE id=${scope.jobId}`)[0]!.status, "pending");
          const history = await sql`SELECT status,outcome_json,state_json FROM job_attempts WHERE job_id=${scope.jobId}`;
          assert.equal(countConsumedProvisionRetries(history), 1, "defer does not consume or reset the one actual provision retry");
        }
        const [current] = await sql`SELECT * FROM job_attempts WHERE job_id=${scope.jobId} AND status='active'`;
        assert.equal(await retryProvisioningJob(scope.jobId, current!, "real provision failure"), false, "actual retry stays exhausted");
        const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/application.js");
        await createSqlJobLifecycleApplication().cancelJob(scope.jobId, "fixture_cancel");
        assert.equal(await retryProvisioningJob(scope.jobId, current!, "expired admission", "provision_admission_deferred"), false);
        assert.equal((await sql`SELECT status FROM jobs WHERE id=${scope.jobId}`)[0]!.status, "cancelled");
      });

      await t.test("create admission deferral preserves unknown effects and terminal timeout fencing", async () => {
        const scope = await fixture();
        const [attempt] = await sql`SELECT * FROM job_attempts WHERE id=${scope.newAttempt}`;
        await sql.begin(async txRaw => {
          const tx = txRaw as unknown as typeof sql;
          await beginEffect(tx, scope.newAttempt, { effectId: "provision:2", kind: "provision", intent: { runner: "unknown" } });
          await markEffectUnknown(tx, scope.newAttempt, "provision:2", "opaque create");
        });
        assert.equal(await retryProvisioningJob(scope.jobId, attempt!, "expired admission", "provision_admission_deferred"), false);
        const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/application.js");
        await sql`UPDATE jobs SET claimed_at=now()-interval '1 hour' WHERE id=${scope.jobId}`;
        await createSqlJobLifecycleApplication().reapProvisionTimeout(1);
        assert.equal((await sql`SELECT status FROM jobs WHERE id=${scope.jobId}`)[0]!.status, "failed");
        assert.equal(await retryProvisioningJob(scope.jobId, attempt!, "expired admission", "provision_admission_deferred"), false);
      });

      for (const fence of ["current", "old-attempt", "cancelled", "job-sandbox", "attempt-sandbox", "stopped-registration"] as const) {
        await t.test(`real lease SQL renews only the current exact Attempt and double sandbox binding: ${fence}`, async () => {
          const scope = await fixture();
          const sandboxId = `lease-${randomUUID()}`;
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await tx`SELECT id FROM jobs WHERE id=${scope.jobId} FOR UPDATE`;
            await updateAttemptResource(tx, scope.newAttempt, { sandboxId: fence === "attempt-sandbox" ? "other-sandbox" : sandboxId });
            if (fence === "cancelled") await requestAttemptCancel(tx, scope.jobId, "lease_fixture_cancel");
            await tx`UPDATE jobs SET status='running', sandbox_id=${fence === "job-sandbox" ? "other-sandbox" : sandboxId},
              lease_expires_at=clock_timestamp()+interval '1 minute', heartbeat_at='2000-01-01T00:00:00Z' WHERE id=${scope.jobId}`;
          });
          const [before] = await sql`SELECT lease_expires_at::text AS lease,heartbeat_at::text AS heartbeat FROM jobs WHERE id=${scope.jobId}`;
          assert.equal(await renewCurrentAttemptLease(sql, { jobId: scope.jobId,
            attemptId: fence === "old-attempt" ? scope.oldAttempt : scope.newAttempt, sandboxId }, 3600,
          () => fence !== "stopped-registration"), fence === "current");
          const [after] = await sql`SELECT lease_expires_at::text AS lease,heartbeat_at::text AS heartbeat FROM jobs WHERE id=${scope.jobId}`;
          if (fence === "current") {
            assert.notEqual(after!.lease, before!.lease);
            assert.notEqual(after!.heartbeat, before!.heartbeat);
          } else assert.deepEqual(after, before);
        });
      }

      await t.test("lease tick waiting on Job cannot lock old Attempt or renew a replacement after the Job lock releases", async () => {
        const scope = await fixture();
        const sandboxId = `lease-${randomUUID()}`;
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          await tx`SELECT id FROM jobs WHERE id=${scope.jobId} FOR UPDATE`;
          await updateAttemptResource(tx, scope.newAttempt, { sandboxId });
          await tx`UPDATE jobs SET status='running',sandbox_id=${sandboxId},heartbeat_at='2000-01-01T00:00:00Z',
            lease_expires_at=clock_timestamp()+interval '1 minute' WHERE id=${scope.jobId}`;
        });
        const [backend] = await sql`SELECT pg_backend_pid() AS pid`;
        let renewal: Promise<boolean> | undefined;
        let replacementLease: Record<string, unknown> | undefined;
        await control.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          await tx`SELECT id FROM jobs WHERE id=${scope.jobId} FOR UPDATE`;
          renewal = renewCurrentAttemptLease(sql, { jobId: scope.jobId, attemptId: scope.newAttempt, sandboxId }, 3600);
          void renewal.catch(() => {});
          await waitBlocked(Number(backend!.pid));
          await tx`SELECT id FROM job_attempts WHERE id=${scope.newAttempt} FOR UPDATE NOWAIT`;
          await settleAttemptTerminal(tx, scope.jobId, "failed", { reason: "lease_owner_replaced" });
          const next = await createAttempt(tx, scope.jobId);
          await updateAttemptResource(tx, String(next.id), { sandboxId: "replacement-sandbox" });
          await tx`UPDATE jobs SET sandbox_id='replacement-sandbox' WHERE id=${scope.jobId}`;
          [replacementLease] = await tx`SELECT lease_expires_at::text AS lease,heartbeat_at::text AS heartbeat FROM jobs WHERE id=${scope.jobId}`;
        });
        assert.equal(await bounded(renewal!, "lease renewal did not resume after owner replacement"), false);
        const [after] = await sql`SELECT lease_expires_at::text AS lease,heartbeat_at::text AS heartbeat FROM jobs WHERE id=${scope.jobId}`;
        assert.deepEqual(after, replacementLease);
      });

      for (const mode of ["directed", "platform-blocker", "busy-directed", "ordinary", "forged-wake", "other-role", "genuine-human", "other-human", "root-finished", "quota"] as const) {
        await t.test(`production claim keeps every gate except the authorized exact recovery target: ${mode}`, async () => {
          await sql`UPDATE global_settings SET rules_json = ${sql.json({ maxGlobalJobs: mode === "quota" ? 1 : 1000,
            maxJobsPerProject: 1000, maxConcurrentProvisioning: 1000 } as never)} WHERE id = 'global'`;
          const directedCanvas = randomUUID(), targetId = randomUUID(), hubId = randomUUID();
          const frozen = { ...snapshot, network_policy: { allow_egress: false } };
          await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES
            (${directedCanvas}, ${projectId}, 'directed claim', '{"network_policy":{"allow_egress":false},"content":"integration"}')`;
          await sql`INSERT INTO canvas_nodes (canvas_id,node_type,title,status) VALUES
            (${directedCanvas},'root','root',${mode === "root-finished" ? "succeeded" : "active"})`;
          const human = mode === "platform-blocker" || mode === "genuine-human";
          await sql`INSERT INTO jobs (id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at) VALUES
            (${targetId},${projectId},${directedCanvas},'audit',${human ? "waiting_human" : "running"},${sql.json(frozen as never)},
              clock_timestamp(),3600,clock_timestamp()+interval '1 hour')`;
          const state = await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await tx`SELECT id FROM canvases WHERE id=${directedCanvas} FOR UPDATE`;
            const [target] = await tx`SELECT * FROM jobs WHERE id=${targetId} FOR UPDATE`;
            const attempt = await createAttempt(tx, targetId);
            await beginEffect(tx, String(attempt.id), { effectId: "gateway:claim", kind: "gateway_model_request", intent: {} });
            await markEffectUnknown(tx, String(attempt.id), "gateway:claim", new Error("unknown for directed claim"));
            return recovery.recordCompletionRecovery(tx, target!, String(attempt.id), randomUUID(), "COMPLETION_EFFECT_UNKNOWN",
              await recovery.readCompletionRecoveryEvidence(tx, target!, String(attempt.id)));
          });
          const grant = { recovery_ref: state.recovery_ref, target_job_id: targetId, target_attempt_id: state.target_attempt_id,
            project_id: projectId, canvas_id: directedCanvas, snapshot_sha256: state.snapshot_sha256,
            recovery_revision: state.recovery_revision, evidence_sha256: state.evidence_sha256 };
          await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json) VALUES
            (${hubId},${projectId},${directedCanvas},'hub_reason','pending',${sql.json(frozen as never)},
              ${sql.json({ trigger: mode === "ordinary" ? { kind: "graph_progress" } : { kind: "completion_recovery", recovery_refs: [grant] } } as never)})`;
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await tx`SELECT id FROM canvases WHERE id=${directedCanvas} FOR UPDATE`;
            await tx`SELECT id FROM jobs WHERE id=${targetId} FOR UPDATE`;
            await recovery.recordCompletionRecoveryWake(tx, state, mode === "forged-wake" ? randomUUID() : hubId);
            if (human) {
              const [{ next }] = await tx`SELECT COALESCE(MAX(job_seq),0)+1 AS next FROM events WHERE job_id=${targetId}`;
              await tx`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json) VALUES
                (${targetId},${randomUUID()},${next},${state.target_attempt_id},'human',
                 ${tx.json({ subject: { type: mode === "platform-blocker" ? "platform_blocker" : "human_decision" } } as never)})`;
            }
          });
          if (mode === "other-role" || mode === "other-human") await sql`
            INSERT INTO jobs(project_id,canvas_id,type,status,agent_snapshot_json) VALUES
              (${projectId},${directedCanvas},'audit',${mode === "other-human" ? "waiting_human" : "running"},${sql.json(frozen as never)})`;
          if (mode === "busy-directed") {
            const readyCanvas = randomUUID(), readyJob = randomUUID();
            await sql`INSERT INTO canvases(id,project_id,title) VALUES(${readyCanvas},${projectId},'ready beside busy directed recovery')`;
            await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES
              (${readyJob},${projectId},${readyCanvas},'audit','pending',${sql.json(frozen as never)})`;
            await control.begin(async (tx) => {
              await tx`SELECT id FROM canvases WHERE id=${directedCanvas} FOR UPDATE`;
              assert.equal(await bounded(recovery.pendingCompletionRecoveryClaimTarget(sql, { id: hubId }),
                "directed helper waited for a busy Canvas"), null);
              const whileBusy = await bounded(claimPendingJobs(), "busy directed Canvas starved independent work");
              assert.equal(whileBusy.some((job) => job.id === hubId), false);
              assert.equal(whileBusy.some((job) => job.id === readyJob), true);
              const [unlockedHub] = await tx`SELECT id FROM jobs WHERE id=${hubId} FOR UPDATE NOWAIT`;
              assert.equal(unlockedHub!.id, hubId, "skipped busy Canvas must not hold its Hub Job lock");
            });
            assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id: hubId }), targetId);
          }
          const claimed = await claimPendingJobs();
          const allowed = mode === "directed" || mode === "platform-blocker" || mode === "busy-directed";
          assert.equal(claimed.some((job) => job.id === hubId), allowed);
          const [hub] = await sql`SELECT status FROM jobs WHERE id=${hubId}`;
          const [attempts] = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${hubId}`;
          assert.equal(hub!.status, allowed ? "claimed" : "pending");
          assert.equal(attempts!.n, allowed ? 1 : 0);
          const [target] = await sql`SELECT status FROM jobs WHERE id=${targetId}`;
          assert.equal(target!.status, human ? "waiting_human" : "running");
        });
      }

      await t.test("actual claim skips a busy Canvas without owning its Job, and still claims another Canvas", async () => {
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          const jobs = await tx`SELECT id FROM jobs
            WHERE project_id = ${projectId} AND status NOT IN ('succeeded', 'cancelled') ORDER BY id FOR UPDATE`;
          for (const job of jobs) await settleAttemptTerminal(tx, String(job.id), "failed", { reason: "fixture_cleanup" });
          await tx`UPDATE jobs SET status = 'failed' WHERE project_id = ${projectId} AND status NOT IN ('succeeded', 'cancelled')`;
        });
        await sql`UPDATE global_settings SET rules_json = ${sql.json({ maxGlobalJobs: 2, maxJobsPerProject: 8, maxConcurrentProvisioning: 2 } as never)} WHERE id = 'global'`;
        const readyCanvasId = randomUUID();
        const lockedJobId = randomUUID();
        const readyJobId = randomUUID();
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${readyCanvasId}, ${projectId}, 'independent claim')`;
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json) VALUES
          (${lockedJobId}, ${projectId}, ${canvasId}, 'audit', 'pending', 10, ${sql.json(snapshot as never)}),
          (${readyJobId}, ${projectId}, ${readyCanvasId}, 'audit', 'pending', 1, ${sql.json(snapshot as never)})`;
        await control.begin(async (tx) => {
          await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
          const claimed = await bounded(claimPendingJobs(), "claim waited for Canvas while holding Jobs");
          assert.deepEqual(claimed.map((job) => job.id), [readyJobId]);
          const [unlockedJob] = await tx`SELECT id FROM jobs WHERE id = ${lockedJobId} FOR UPDATE NOWAIT`;
          assert.equal(unlockedJob!.id, lockedJobId);
        });
        const claimed = await bounded(claimPendingJobs(), "previously busy Canvas did not become claimable");
        assert.deepEqual(claimed.map((job) => job.id), [lockedJobId]);
      });

      type OrdinaryFixture = { projectId: string; canvasId: string; jobId: string; nodeId: string };
      async function resetClaimFixtures(maxGlobalJobs = 1) {
        // This is the database created above, not TEST_DATABASE_URL's database.
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          await tx`SELECT id FROM canvases ORDER BY id FOR UPDATE`;
          const jobs = await tx`SELECT id FROM jobs
            WHERE status IN ('pending','claimed','provisioning','running','waiting_human') ORDER BY id FOR UPDATE`;
          const ids = jobs.map((job) => String(job.id));
          for (const id of ids) await settleAttemptTerminal(tx, id, "failed", { reason: "claim_fixture_reset" });
          await tx`UPDATE jobs SET status='failed', finished_at=now() WHERE id=ANY(${ids}::uuid[])`;
          await tx`UPDATE canvas_nodes SET status='failed' WHERE job_id=ANY(${ids}::uuid[])
            AND node_type=ANY(${["job", "intent", "report"]})`;
        });
        await sql`UPDATE global_settings SET rules_json=${sql.json({ maxGlobalJobs, maxJobsPerProject: maxGlobalJobs,
          maxConcurrentProvisioning: maxGlobalJobs, maxConcurrentByProvider: {}, maxConcurrentByAgentCli: {} } as never)} WHERE id='global'`;
      }

      async function ordinaryFixture(priority: number): Promise<OrdinaryFixture> {
        const scope = { projectId: randomUUID(), canvasId: randomUUID(), jobId: randomUUID(), nodeId: randomUUID() };
        await sql.begin(async (tx) => {
          await tx`INSERT INTO projects(id,name) VALUES(${scope.projectId},'ordinary claim fixture')`;
          await tx`INSERT INTO canvases(id,project_id,title,target_json) VALUES
            (${scope.canvasId},${scope.projectId},'ordinary claim','{"network_policy":{"allow_egress":false},"content":"integration"}')`;
          await tx`INSERT INTO jobs(id,project_id,canvas_id,type,status,priority,agent_snapshot_json,payload_json) VALUES
            (${scope.jobId},${scope.projectId},${scope.canvasId},'audit','pending',${priority},${sql.json(snapshot as never)},
              '{"trigger":{"kind":"graph_progress"}}')`;
          await tx`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,status,body_json) VALUES
            (${randomUUID()},${scope.canvasId},NULL,'root','root','active','{}'),
            (${scope.nodeId},${scope.canvasId},${scope.jobId},'job','ordinary job','pending','{"ordinary_fixture":true}')`;
        });
        return scope;
      }

      async function orderProjectVisits(...scopes: OrdinaryFixture[]) {
        // Control the persistent fairness input independently of Job priority.
        // Every Job still enters through the normal advisory-locked claim.
        await sql`UPDATE global_settings SET dispatch_scan_served=NULL, dispatch_scan_project_id=NULL,
          dispatch_service_sequence=greatest(dispatch_service_sequence,${scopes.length}::bigint) WHERE id='global'`;
        for (const [index, scope] of scopes.entries()) {
          await sql`UPDATE projects SET dispatch_last_served=${index} WHERE id=${scope.projectId}`;
        }
      }

      async function readOrdinary(scope: OrdinaryFixture) {
        const rows = await sql`SELECT j.status,j.claimed_at,j.finished_at,j.payload_json,
          n.status AS node_status,n.body_json,c.change_revision::text AS revision,
          (SELECT count(*)::int FROM job_attempts WHERE job_id=j.id) AS attempts,
          a.id AS attempt_id,a.status AS attempt_status,a.phase,a.state_json
          FROM jobs j JOIN canvases c ON c.id=j.canvas_id
          JOIN canvas_nodes n ON n.id=${scope.nodeId} AND n.job_id=j.id
          LEFT JOIN job_attempts a ON a.job_id=j.id WHERE j.id=${scope.jobId}`;
        assert.equal(rows.length, 1, "each fresh ordinary Job has at most one Attempt");
        return rows[0]!;
      }

      async function assertOrdinary(scope: OrdinaryFixture, status: "pending" | "claimed" | "cancelled") {
        const row = await readOrdinary(scope);
        assert.equal(row.status, status);
        assert.deepEqual(row.payload_json, { trigger: { kind: "graph_progress" } }, "ordinary Jobs carry no recovery grant");
        assert.deepEqual(row.body_json, { ordinary_fixture: true });
        // Claim does not advertise a running node before provision/execution.
        assert.equal(row.node_status, status === "cancelled" ? "cancelled" : "pending");
        assert.equal(row.attempts, status === "pending" ? 0 : 1);
        assert.equal(row.claimed_at === null, status === "pending");
        assert.equal(row.finished_at === null, status !== "cancelled");
        if (status !== "pending") {
          assert.equal(row.attempt_status, status === "cancelled" ? "cancelled" : "active");
          assert.equal(row.phase, status === "cancelled" ? "terminal" : "preparing");
          assert.equal(row.state_json.job_id, scope.jobId);
          assert.equal(row.state_json.attempt_id, row.attempt_id);
        }
        return row;
      }

      async function finishOrdinary(scope: OrdinaryFixture) {
        // A real terminal Attempt and matching Job/node release the hard slot;
        // do not merely erase a claimed Job's status while its Attempt is active.
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          await tx`SELECT id FROM canvases WHERE id=${scope.canvasId} FOR UPDATE`;
          await tx`SELECT id FROM jobs WHERE id=${scope.jobId} FOR UPDATE`;
          assert.ok(await settleAttemptTerminal(tx, scope.jobId, "cancelled", { reason: "claim_fixture_slot_release" }));
          await tx`UPDATE jobs SET status='cancelled',finished_at=now() WHERE id=${scope.jobId} AND status='claimed'`;
          await tx`UPDATE canvas_nodes SET status='cancelled' WHERE id=${scope.nodeId}`;
        });
        await assertOrdinary(scope, "cancelled");
      }

      async function withBusyOrdinary(
        scope: OrdinaryFixture & { jobIds: string[] }, lock: "job" | "canvas",
        run: (claim: () => Promise<{ id: string }[]>) => Promise<void>,
      ) {
        const holderDb = postgres(targetUrl.toString(), { max: 1, max_lifetime: 0, connect_timeout: 5,
          connection: { application_name: "ordinary-claim-holder", statement_timeout: 30_000, lock_timeout: 0 } });
        const probeDb = postgres(targetUrl.toString(), { max: 1, max_lifetime: 0, connect_timeout: 5,
          connection: { application_name: "ordinary-claim-probe", statement_timeout: 30_000, lock_timeout: 0 } });
        actorClients.push(holderDb, probeDb);
        const held = barrier(), releaseHolder = barrier();
        const release = () => { held.resolve(); releaseHolder.resolve(); };
        const outcomes: Promise<PromiseSettledResult<unknown>>[] = [];
        try {
          const [[holder], [probe], [scheduler]] = await Promise.all([
            holderDb`SELECT pg_backend_pid() AS pid`, probeDb`SELECT pg_backend_pid() AS pid`, sql`SELECT pg_backend_pid() AS pid`,
          ]);
          const holderPid = Number(holder!.pid), probePid = Number(probe!.pid), schedulerPid = Number(scheduler!.pid);
          assert.equal(new Set([holderPid, probePid, schedulerPid]).size, 3, "holder, exact-row probe and Scheduler are independent sessions");
          let lockAcquired = false;
          const holding = captureOutcome(holderDb.begin(async (tx) => {
            assert.equal(Number((await tx`SELECT pg_backend_pid() AS pid`)[0]!.pid), holderPid);
            const locked = lock === "job"
              ? await tx`SELECT id FROM jobs WHERE id=ANY(${scope.jobIds}::uuid[]) ORDER BY id FOR UPDATE`
              : await tx`SELECT id FROM canvases WHERE id=${scope.canvasId} FOR UPDATE`;
            assert.deepEqual(locked.map((row) => String(row.id)), lock === "job" ? [...scope.jobIds].sort() : [scope.canvasId]);
            lockAcquired = true;
            held.resolve();
            await releaseHolder.promise;
          }), release);
          outcomes.push(holding);
          await bounded(held.promise, "ordinary lock holder did not reach the exact fixture rows");
          assert.equal(lockAcquired, true);
          const probing = captureOutcome(probeDb.begin(async (tx) => {
            assert.equal(Number((await tx`SELECT pg_backend_pid() AS pid`)[0]!.pid), probePid);
            const rows = lock === "job"
              ? await tx`SELECT id FROM jobs WHERE id=${scope.jobIds[0]!} FOR UPDATE`
              : await tx`SELECT id FROM canvases WHERE id=${scope.canvasId} FOR UPDATE`;
            assert.equal(rows[0]!.id, lock === "job" ? scope.jobIds[0]! : scope.canvasId);
          }), release);
          outcomes.push(probing);
          const observe = async (wait = false) => {
            const deadline = Date.now() + 5_000;
            do {
              const [row] = await control`SELECT pg_blocking_pids(pid) AS blockers,wait_event_type,query,
                EXISTS(SELECT 1 FROM pg_locks WHERE pid=${holderPid} AND locktype='transactionid' AND granted) AS holder_transaction
                FROM pg_stat_activity WHERE pid=${probePid}`;
              if (row?.blockers.includes(holderPid)) {
                assert.deepEqual(row.blockers, [holderPid]);
                // #881 follow-up: a single pg_stat_activity sample can name the blocker
                // while wait_event_type is still null. Require every predicate on the same
                // sample before returning; the expected end state is unchanged.
                if (row.wait_event_type === "Lock") {
                  assert.equal(row.holder_transaction, true);
                  assert.match(row.query, lock === "job" ? /\bFROM jobs\b.*\bFOR UPDATE\b/is : /\bFROM canvases\b.*\bFOR UPDATE\b/is);
                  return;
                }
              } else if (!wait) break;
              // Each round trips to PostgreSQL; no elapsed sleep proves the lock.
            } while (Date.now() < deadline);
            assert.fail("the exact ordinary row probe must still wait on the same holder");
          };
          await observe(true);
          const claim = async () => {
            await observe();
            const work = captureOutcome(claimPendingJobs(), release);
            outcomes.push(work);
            const result = await bounded(work, "busy ordinary candidates starved the available hard slot");
            if (result.status === "rejected") throw result.reason;
            await observe();
            return result.value;
          };
          const checking = captureOutcome(run(claim), release);
          outcomes.push(checking);
          const result = await bounded(checking, "ordinary claims did not finish while the lock remained held", 15_000);
          if (result.status === "rejected") throw result.reason;
          await observe();
          assert.equal(Number((await sql`SELECT pg_backend_pid() AS pid`)[0]!.pid), schedulerPid);
        } finally {
          release();
          try {
            const joined = await Promise.allSettled(outcomes);
            for (const result of joined) {
              if (result.status === "rejected") throw result.reason;
              if (result.value.status === "rejected") throw result.value.reason;
            }
          } finally {
            const closed = await Promise.allSettled([holderDb.end({ timeout: 0 }), probeDb.end({ timeout: 0 })]);
            for (const result of closed) if (result.status === "rejected") throw result.reason;
          }
        }
      }

      async function busyOrdinaryPage(count: number) {
        const scope = await ordinaryFixture(100);
        const extraIds = Array.from({ length: count - 1 }, () => randomUUID());
        await sql.begin(async (tx) => {
          await tx`SELECT id FROM canvases WHERE id=${scope.canvasId} FOR UPDATE`;
          await tx`INSERT INTO jobs(id,project_id,canvas_id,type,status,priority,agent_snapshot_json,payload_json)
            SELECT id,${scope.projectId}::uuid,${scope.canvasId}::text,'audit','pending',100,${sql.json(snapshot as never)}::jsonb,
              '{"trigger":{"kind":"graph_progress"}}'::jsonb FROM unnest(${extraIds}::uuid[]) AS candidate(id)`;
          await tx`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title,status,body_json)
            SELECT ${scope.canvasId},id,'job','ordinary busy page','pending','{"ordinary_fixture":true}'::jsonb
              FROM unnest(${extraIds}::uuid[]) AS candidate(id)`;
        });
        return { ...scope, jobIds: [scope.jobId, ...extraIds] };
      }

      async function assertBusyPage(scope: OrdinaryFixture & { jobIds: string[] }) {
        const [row] = await sql`SELECT
          (SELECT count(*)::int FROM jobs WHERE id=ANY(${scope.jobIds}::uuid[]) AND status='pending'
            AND type='audit' AND payload_json='{"trigger":{"kind":"graph_progress"}}'::jsonb AND claimed_at IS NULL) AS pending,
          (SELECT count(*)::int FROM job_attempts WHERE job_id=ANY(${scope.jobIds}::uuid[])) AS attempts,
          (SELECT count(*)::int FROM canvas_nodes WHERE job_id=ANY(${scope.jobIds}::uuid[]) AND node_type='job'
            AND status='pending' AND body_json='{"ordinary_fixture":true}'::jsonb) AS nodes`;
        assert.equal(row!.pending, scope.jobIds.length);
        assert.equal(row!.attempts, 0);
        assert.equal(row!.nodes, scope.jobIds.length);
      }

      for (const lock of ["job", "canvas"] as const) {
        await t.test(`ordinary max-slot=1: busy A ${lock} does not starve B then C while the same lock stays held`, async () => {
          await resetClaimFixtures();
          const a = await ordinaryFixture(100), b = await ordinaryFixture(50), c = await ordinaryFixture(1);
          await orderProjectVisits(a, b, c);
          assert.equal(new Set([a.projectId, b.projectId, c.projectId]).size, 3);
          assert.equal(new Set([a.canvasId, b.canvasId, c.canvasId]).size, 3);
          const beforeA = await assertOrdinary(a, "pending");
          await withBusyOrdinary({ ...a, jobIds: [a.jobId] }, lock, async (claim) => {
            assert.deepEqual((await claim()).map((job) => job.id), [b.jobId]);
            await assertOrdinary(b, "claimed");
            await assertOrdinary(c, "pending");
            assert.deepEqual(await readOrdinary(a), beforeA, "skipping A cannot partially claim it or mutate its node");
            await finishOrdinary(b);
            assert.deepEqual((await claim()).map((job) => job.id), [c.jobId]);
            await assertOrdinary(c, "claimed");
            assert.deepEqual(await readOrdinary(a), beforeA);
          });
        });
      }

      await t.test("one real claim call fills a hard slot from candidate 501 after all first 500 eligible ordinary Jobs stay locked", async () => {
        await resetClaimFixtures();
        const busy = await busyOrdinaryPage(500), ready = await ordinaryFixture(1);
        await orderProjectVisits(busy, ready);
        assert.notEqual(busy.projectId, ready.projectId);
        assert.notEqual(busy.canvasId, ready.canvasId);
        const ordered = await sql`SELECT id FROM jobs WHERE status='pending' ORDER BY priority DESC,created_at ASC,id ASC`;
        assert.equal(ordered.length, 501);
        assert.deepEqual(ordered.slice(0, 500).map((row) => String(row.id)).sort(), [...busy.jobIds].sort());
        assert.equal(ordered[500]!.id, ready.jobId);
        const before = await readOrdinary(busy);
        await withBusyOrdinary(busy, "job", async (claim) => {
          assert.deepEqual((await claim()).map((job) => job.id), [ready.jobId], "refill must cross the 500-row page in this invocation");
          await assertOrdinary(ready, "claimed");
          await assertBusyPage(busy);
          assert.deepEqual(await readOrdinary(busy), before);
        });
      });

      async function withClaimFault(jobId: string, run: (message: string) => Promise<void>) {
        assert.match(jobId, /^[0-9a-f-]{36}$/);
        const message = `ordinary-claim-sentinel-${jobId}`;
        // Scoped test-only PostgreSQL fault, not a fake SQL client/production hook.
        await sql.unsafe(`CREATE FUNCTION test_ordinary_claim_fault() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='${message}'; END; $$`);
        let installed = false;
        try {
          await sql.unsafe(`CREATE TRIGGER test_ordinary_claim_fault BEFORE UPDATE OF status ON jobs
            FOR EACH ROW WHEN (NEW.id='${jobId}'::uuid AND NEW.status='claimed') EXECUTE FUNCTION test_ordinary_claim_fault()`);
          installed = true;
          await run(message);
        } finally {
          try { if (installed) await sql.unsafe("DROP TRIGGER test_ordinary_claim_fault ON jobs"); }
          finally { await sql.unsafe("DROP FUNCTION test_ordinary_claim_fault()"); }
        }
      }

      await t.test("a first-visit claim fault throws its PostgreSQL error and leaves every Job/Attempt unclaimed", async () => {
        await resetClaimFixtures(2);
        const first = await ordinaryFixture(50), broken = await ordinaryFixture(1);
        await orderProjectVisits(broken, first);
        const before = await Promise.all([readOrdinary(first), readOrdinary(broken)]);
        await withClaimFault(broken.jobId, async (message) => {
          const work = captureOutcome(claimPendingJobs(), () => {});
          try {
            const result = await bounded(work, "first-page PostgreSQL fault did not settle");
            assert.equal(result.status, "rejected", "no claims from an aborted page may be returned as committed");
            if (result.status === "rejected") {
              assert.equal(result.reason.code, "P0001");
              assert.equal(result.reason.message, message);
            }
            assert.deepEqual(await Promise.all([readOrdinary(first), readOrdinary(broken)]), before);
          } finally { await Promise.allSettled([work]); }
        });
        const retry = captureOutcome(claimPendingJobs(), () => {});
        try {
          const result = await bounded(retry, "first-page rollback leaked its claim lock");
          if (result.status === "rejected") throw result.reason;
          assert.deepEqual(result.value.map((job) => job.id), [broken.jobId, first.jobId]);
          await assertOrdinary(first, "claimed");
          await assertOrdinary(broken, "claimed");
        } finally { await Promise.allSettled([retry]); }
      });

      await t.test("a later-page claim fault returns committed earlier-page work and rolls back only the failing page", async () => {
        await resetClaimFixtures(2);
        const busy = await busyOrdinaryPage(499), first = await ordinaryFixture(50), broken = await ordinaryFixture(1);
        await orderProjectVisits(busy, first, broken);
        const ordered = await sql`SELECT id FROM jobs WHERE status='pending' ORDER BY priority DESC,created_at ASC,id ASC`;
        assert.equal(ordered.length, 501);
        assert.equal(ordered[499]!.id, first.jobId);
        assert.equal(ordered[500]!.id, broken.jobId);
        const beforeBroken = await readOrdinary(broken);
        await withClaimFault(broken.jobId, async (message) => {
          const errors: unknown[][] = [];
          const previousError = console.error;
          console.error = (...values: unknown[]) => { errors.push(values); previousError(...values); };
          try {
            await withBusyOrdinary(busy, "job", async (claim) => {
              assert.deepEqual((await claim()).map((job) => job.id), [first.jobId], "a later failed page cannot strand committed dispatch work");
              await assertOrdinary(first, "claimed");
              assert.deepEqual(await readOrdinary(broken), beforeBroken);
              await assertOrdinary(broken, "pending");
              await assertBusyPage(busy);
            });
            assert.ok(errors.some((values) => values.some((value) => String(value).includes(message))), "partial-page failure must be logged explicitly");
          } finally { console.error = previousError; }
        });
        await assertOrdinary(first, "claimed");
        assert.deepEqual(await readOrdinary(broken), beforeBroken);
        // #1431 评审：前一页已提交的工作「仍且仅派发一次」——再次领取不得把已 claimed 的那条再交出去。
        // 但忙 Job 的锁在 withBusyOrdinary 退出后就释放、名额可被合法拿走，所以第二次领取必须
        // 在同样的争用条件下进行，否则断言「只返回 broken」会把合法结果判错。
        const attemptsBefore = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${first.jobId}`;
        await withBusyOrdinary(busy, "job", async (claim) => {
          const ids = (await claim()).map((job) => job.id);
          assert.ok(!ids.includes(first.jobId),
            "已提交且已 claimed 的前一页任务不得在再次领取时被重新交出（否则会派发两次）");
          assert.deepEqual(ids, [broken.jobId], "再次领取只应交回尚未领取的那条");
        });
        const attemptsAfter = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${first.jobId}`;
        assert.equal(Number(attemptsAfter[0]?.n ?? 0), Number(attemptsBefore[0]?.n ?? 0),
          "前一页任务的 Attempt 数不得因再次领取而变化");
        await assertOrdinary(broken, "claimed");
      });

      await t.test("#1489 只读核对逐卷归属，连续清理仅累计回执冲突", async (caseTest) => {
        const { recordDockerVolumeAllocation } = await import("./shared-asset-lifecycle.js");
        const { inspectSharedAssetsOrphanVolumes, refreshSharedAssetsOrphanMetrics } = await import("./reconcile.js");
        const { cleanupManagedResourcesOnce } = await import("./resource-cleanup.js");
        const { getProcessGauge, renderMetrics } = await import("./metrics.js");
        const { runner, sharedAssetsVolumeManager } = await import("./runtime.js");
        const countConflicts = async () => Number((await renderMetrics()).match(
          /^deepsonar_shared_assets_lifecycle_conflicts_total\{operation="cleanup",reason="unknown_owner"\} (\d+)$/m,
        )?.[1] ?? 0);

        const scope = await fixture(true);
        const verifiedGen = randomUUID();
        const wrongGen = randomUUID();
        const receipt = await recordDockerVolumeAllocation(scope.jobId, scope.newAttempt, verifiedGen);
        await sql`DELETE FROM jobs WHERE id = ${scope.jobId}`;

        const terminalScope = await fixture(false);
        const absentLegacyJob = randomUUID();
        const crossDbJob = randomUUID();
        const crossDbGen = randomUUID();
        const nowMs = Date.parse("2026-12-08T12:00:00.000Z");

        const legacyGen = randomUUID();
        const inventory = [
          {
            volumeName: `deepsonar-assets-g${verifiedGen.replaceAll("-", "")}`,
            jobId: scope.jobId,
            generation: verifiedGen,
            allocationReceipt: receipt,
            createdAt: new Date(nowMs - 120_000).toISOString(),
          },
          {
            volumeName: `deepsonar-assets-${terminalScope.jobId}`,
            jobId: terminalScope.jobId,
            createdAt: new Date(nowMs - 60_000).toISOString(),
          },
          {
            volumeName: `deepsonar-assets-g${wrongGen.replaceAll("-", "")}`,
            jobId: scope.jobId,
            generation: wrongGen,
            allocationReceipt: receipt,
            createdAt: new Date(nowMs - 172_800_000).toISOString(),
          },
          {
            volumeName: `deepsonar-assets-g${crossDbGen.replaceAll("-", "")}`,
            jobId: crossDbJob,
            generation: crossDbGen,
            allocationReceipt: "999999999",
            createdAt: new Date(nowMs - 259_200_000).toISOString(),
          },
          {
            volumeName: `deepsonar-assets-g${legacyGen.replaceAll("-", "")}`,
            jobId: absentLegacyJob,
            generation: legacyGen,
            createdAt: new Date(nowMs - 345_600_000).toISOString(),
          },
        ];
        let volumes = inventory.slice();
        caseTest.mock.method(runner, "listResources", async () => []);
        caseTest.mock.method(sharedAssetsVolumeManager, "listManaged", async () => volumes);
        const remove = caseTest.mock.method(sharedAssetsVolumeManager, "removeForJob", async (
          jobId: string, generation?: string, assertCurrent?: () => Promise<void>, allocationReceipt?: string,
        ) => {
          await assertCurrent?.();
          const matches = volumes.filter(v => v.jobId === jobId && v.generation === generation && v.allocationReceipt === allocationReceipt);
          assert.equal(matches.length, 1);
          volumes = volumes.filter(v => !matches.includes(v));
        });

        const before = await countConflicts();
        assert.deepEqual(await inspectSharedAssetsOrphanVolumes(), [
          { ...inventory[0], ownership: "reclaimable" },
          { ...inventory[1], ownership: "reclaimable" },
          { ...inventory[2], ownership: "conflict" },
          { ...inventory[3], ownership: "conflict" },
          { ...inventory[4], ownership: "untracked" },
        ]);
        assert.equal(remove.mock.callCount(), 0);
        assert.equal(await countConflicts(), before);
        const summary = await refreshSharedAssetsOrphanMetrics(undefined, () => nowMs);

        assert.deepEqual(summary, {
          total: 5,
          reclaimable: 2,
          untracked: 1,
          conflict: 2,
          reclaimableAgeSeconds: 120,
          untrackedAgeSeconds: 345_600,
          conflictAgeSeconds: 259_200,
        });
        assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volume_age_seconds"), 120);
        assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes_reclaimable"), 2);
        assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes_conflict"), 2);
        assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_conflict_age_seconds"), 259_200);
        assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_volumes_untracked"), 1);
        assert.equal(getProcessGauge("deepsonar_shared_assets_orphan_untracked_age_seconds"), 345_600);

        for (let cycle = 1; cycle <= 2; cycle += 1) {
          const result = await cleanupManagedResourcesOnce();
          assert.equal(result.untrackedVolumes, 1);
          assert.equal(getProcessGauge("deepsonar_cleanup_untracked_volumes"), 1);
          assert.equal(result.skippedVolumes, 2);
          assert.equal(result.removedVolumes, cycle === 1 ? 2 : 0);
          assert.equal(result.failures, 0);
          assert.deepEqual(volumes, inventory.slice(2));
          assert.equal(await countConflicts(), before + cycle * 2);
          assert.equal(remove.mock.callCount(), 2);
        }
      });

      await t.test("#2121 real PostgreSQL: single runWithCopyMarkers retry preserves copy marker, settles shared_asset_deliver, and persists host-disk warning/error diagnostics", async () => {
        const { createHash } = await import("node:crypto");
        const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
        const os = await import("node:os");
        const path = await import("node:path");
        const {
          DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
          DockerCommandTimeoutError,
          DockerSharedAssetsVolumeManager,
        } = await import("@deepsonar/runtime-sandbox");
        const { runWithCopyMarkers } = await import("./copy-progress-wiring.js");
        const { noteCopyMarker } = await import("./copy-progress-marker.js");
        const { decorateCopyTimeoutWithHostDisk } = await import("./shared-assets-copy-diagnostic.js");
        const { hostDiskPressureStatus, setHostDiskPressureStatusForTests } = await import("./host-disk.js");
        const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/application.js");
        const {
          settleInitialSharedAssetDeliveries,
          sharedAssetDeliveryEffectId,
        } = await import("./domains/shared-assets/index.js");
        const { settleFailedInitialSharedAssetsPreparation } = await import("./shared-asset-request-control.js");

        const tmpDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-2121-int-"));
        const sourcePath = path.join(tmpDir, "asset.txt");
        const payload = Buffer.from("integration shared asset payload", "utf8");
        await writeFile(sourcePath, payload);
        const sha256 = createHash("sha256").update(payload).digest("hex");

        const prevDisk = hostDiskPressureStatus();
        const makeDocker = (failCpAttempts: number[], onSleep?: (ms: number) => Promise<void>) => {
          const volumes = new Map<string, Record<string, unknown>>();
          const containers = new Map<string, { id: string; name: string; labels: Record<string, string> }>();
          let cpCalls = 0;
          let seq = 0;
          const sleeps: number[] = [];
          const executeDocker = async (...args: string[]): Promise<string> => {
            if (args[0] === "image" && args[1] === "inspect") return "{}";
            if (args[0] === "volume" && args[1] === "create") {
              const name = args[args.length - 1]!;
              const labels: Record<string, string> = {};
              for (let i = 0; i < args.length - 1; i += 1) {
                if (args[i] === "--label") {
                  const [k, v] = args[i + 1]!.split("=");
                  labels[k!] = v ?? "";
                }
              }
              volumes.set(name, { Name: name, Driver: "local", Scope: "local", Labels: labels });
              return `${name}\n`;
            }
            if (args[0] === "volume" && args[1] === "inspect") {
              const name = args[2]!;
              const vol = volumes.get(name);
              if (!vol) throw new Error(`Error: No such volume: ${name}`);
              return args.includes("--format") ? JSON.stringify(vol) : JSON.stringify([vol]);
            }
            if (args[0] === "volume" && args[1] === "rm") {
              volumes.delete(args[args.length - 1]!);
              return "\n";
            }
            if (args[0] === "create") {
              seq += 1;
              const name = args[args.indexOf("--name") + 1]!;
              const labels: Record<string, string> = {};
              for (let i = 0; i < args.length - 1; i += 1) {
                if (args[i] === "--label") {
                  const [k, v] = args[i + 1]!.split("=");
                  labels[k!] = v ?? "";
                }
              }
              const id = createHash("sha256").update(`${name}-${seq}`).digest("hex");
              containers.set(name, { id, name, labels });
              return `${id}\n`;
            }
            if (args[0] === "ps") return [...containers.values()].map((c) => c.id).join("\n");
            if ((args[0] === "container" && args[1] === "inspect") || args[0] === "inspect") {
              const target = args[0] === "container" ? args[2]! : args[1]!;
              const hit = [...containers.values()].find((c) => c.id === target || c.name === target);
              if (!hit) throw new Error(`No such container: ${target}`);
              const obj = {
                Id: hit.id,
                Name: `/${hit.name}`,
                Config: { Labels: hit.labels },
                HostConfig: { ReadonlyRootfs: true, NetworkMode: "none" },
                State: { Running: false },
                Mounts: [],
              };
              return args.includes("--format") ? JSON.stringify(obj) : JSON.stringify([obj]);
            }
            if (args[0] === "rm") {
              const target = args[args.length - 1]!;
              for (const [k, v] of containers) {
                if (k === target || v.id === target) containers.delete(k);
              }
              return "\n";
            }
            throw new Error(`unexpected docker command: ${args.join(" ")}`);
          };
          const executeCopy = async (...args: string[]): Promise<string> => {
            cpCalls += 1;
            if (failCpAttempts.includes(cpCalls)) {
              throw new DockerCommandTimeoutError(args, 300_000);
            }
            return "";
          };
          const manager = new DockerSharedAssetsVolumeManager(
            DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
            executeDocker,
            async (ms) => {
              sleeps.push(ms);
              await onSleep?.(ms);
            },
            executeCopy,
          );
          return { manager, volumes, containers, sleeps, cpCalls: () => cpCalls };
        };

        const makeSelection = async (label: string): Promise<{
          asset: SharedAssetSelection;
          relativePath: string;
          effectId: string;
          blobUri: string;
        }> => {
          const assetId = randomUUID();
          const versionId = randomUUID();
          const key = `asset-${label}`;
          const relativePath = `project/${label}.txt`;
          const blobUri = `file://${sourcePath}`;
          await sql`
            INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri)
            VALUES (${sha256}, ${payload.byteLength}, 'text/plain', ${blobUri})
            ON CONFLICT (content_sha256) DO NOTHING`;
          await sql`
            INSERT INTO shared_assets (id, scope_type, project_id, logical_key, origin, created_by)
            VALUES (${assetId}, 'project', ${projectId}, ${key}, 'human', 'test')`;
          await sql`
            INSERT INTO shared_asset_versions (id, asset_id, version, content_sha256, bytes, content_type, origin, created_by)
            VALUES (${versionId}, ${assetId}, 1, ${sha256}, ${payload.byteLength}, 'text/plain', 'human', 'test')`;
          const asset: SharedAssetSelection = {
            asset_id: assetId,
            version_id: versionId,
            version: 1,
            scope: "project",
            project_id: projectId,
            finding_id: null,
            key,
            sha256,
            bytes: payload.byteLength,
            content_type: "text/plain",
            origin: "human",
            labels: {},
            mount_path: `/assets/${relativePath}`,
            classification: { kinds: ["document"], platforms: [], source: "auto", revision: 1 },
            classification_revision: 1,
            initial_delivery: true,
            delivery_mode: "delivered",
            selection_reason: "contract_required",
            selection_basis: ["contract_required"],
          };
          return {
            asset,
            relativePath,
            effectId: sharedAssetDeliveryEffectId(versionId),
            blobUri,
          };
        };

        try {
          // 1) 首次 docker cp 超时 -> 单次 runWithCopyMarkers 内退避重试成功 -> delivered + 0 孤儿
          const scope1 = await fixture();
          const item1 = await makeSelection("retry-ok");
          const gen1 = randomUUID();
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await beginEffect(tx, scope1.newAttempt, {
              effectId: item1.effectId,
              kind: "shared_asset_deliver",
              intent: { volume_generation: gen1, version_id: item1.asset.version_id },
            });
          });
          let markerActiveDuringSleep: unknown = null;
          const d1 = makeDocker([1], async () => {
            const [att] = await sql<{ state_json: Record<string, unknown> }[]>`
              SELECT state_json FROM job_attempts WHERE id = ${scope1.newAttempt}`;
            markerActiveDuringSleep = att?.state_json?.provision_copy_active_at ?? null;
          });
          await runWithCopyMarkers({
            note: (phase) => noteCopyMarker(sql, { jobId: scope1.jobId, attemptId: scope1.newAttempt, phase }),
            run: (onProgress) => d1.manager.prepare({
              ...jobVolumeAllocation(scope1.jobId, scope1.newAttempt, gen1),
              onDemandEnabled: true,
              candidateCount: 1,
              files: [{ sourcePath, relativePath: item1.relativePath, versionId: item1.asset.version_id, sha256, byteLength: payload.byteLength }],
              catalog: { rev: 1 },
              onProgress,
            }),
          });
          assert.equal(d1.cpCalls(), 2);
          assert.deepEqual(d1.sleeps, [1_500]);
          assert.equal(d1.containers.size, 0);
          assert.equal(d1.volumes.size, 1);
          assert.equal(typeof markerActiveDuringSleep, "string", "1.5s 退避期间 provision_copy_active_at 必须保持非空");
          await settleInitialSharedAssetDeliveries({
            db: sql, jobId: scope1.jobId, attemptId: scope1.newAttempt, volumeGeneration: gen1, items: [item1], outcome: "delivered",
          });
          const [eff1] = await sql<{ status: string; settlement_json: Record<string, unknown> }[]>`
            SELECT status, settlement_json FROM job_attempt_effects
            WHERE attempt_id = ${scope1.newAttempt} AND effect_kind = 'shared_asset_deliver'`;
          assert.equal(eff1?.status, "settled");
          assert.equal(eff1?.settlement_json?.outcome, "delivered");

          // 2) 连续 2 次 docker cp 超时 + host-disk warning 水位 -> failed + not_delivered + 持久化磁盘诊断
          const scope2 = await fixture();
          const item2 = await makeSelection("retry-fail");
          const gen2 = randomUUID();
          const vol2 = jobVolumeAllocation(scope2.jobId, scope2.newAttempt, gen2);
          await sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await beginEffect(tx, scope2.newAttempt, {
              effectId: item2.effectId,
              kind: "shared_asset_deliver",
              intent: { volume_generation: gen2, version_id: item2.asset.version_id },
            });
          });
          const d2 = makeDocker([1, 2]);
          setHostDiskPressureStatusForTests({
            level: "warning",
            path: "/var/lib/docker",
            usedPercent: 87.3,
            warningPercent: 85,
            errorPercent: 95,
            checkedAt: new Date().toISOString(),
            error: null,
          });
          let caught: unknown;
          try {
            await runWithCopyMarkers({
              note: (phase) => noteCopyMarker(sql, { jobId: scope2.jobId, attemptId: scope2.newAttempt, phase }),
              run: (onProgress) => d2.manager.prepare({
                ...vol2,
                onDemandEnabled: true,
                candidateCount: 1,
                files: [{ sourcePath, relativePath: item2.relativePath, versionId: item2.asset.version_id, sha256, byteLength: payload.byteLength }],
                catalog: { rev: 1 },
                onProgress,
              }),
            });
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof DockerCommandTimeoutError && caught.subcommand === "cp");
          assert.equal(d2.cpCalls(), 2);
          assert.deepEqual(d2.sleeps, [1_500]);
          assert.equal(d2.containers.size, 0);
          assert.equal(d2.volumes.size, 0);

          await settleFailedInitialSharedAssetsPreparation({
            db: sql,
            jobId: scope2.jobId,
            attemptId: scope2.newAttempt,
            volumeGeneration: gen2,
            casPreparation: false,
            allocationReceipt: vol2.allocationReceipt,
            items: [item2],
            copyStarted: true,
            prepareError: caught,
            volumeManager: d2.manager,
          });
          const formatted = await decorateCopyTimeoutWithHostDisk(
            (caught as Error).message,
            caught,
            { isHostDockerRuntime: false },
          );
          assert.match(formatted, /host-disk warning: 87\.3% >= 85%, path=\/var\/lib\/docker/);
          await createSqlJobLifecycleApplication().failExecution(
            scope2.jobId,
            scope2.newAttempt,
            formatted,
            { reason: "docker_command_timeout" },
          );
          const [job2] = await sql<{ status: string; error: string }[]>`
            SELECT status, error FROM jobs WHERE id = ${scope2.jobId}`;
          assert.equal(job2?.status, "failed");
          assert.match(job2?.error ?? "", /host-disk warning: 87\.3% >= 85%, path=\/var\/lib\/docker/);
          const [eff2] = await sql<{ status: string; settlement_json: Record<string, unknown> }[]>`
            SELECT status, settlement_json FROM job_attempt_effects
            WHERE attempt_id = ${scope2.newAttempt} AND effect_kind = 'shared_asset_deliver'`;
          assert.equal(eff2?.status, "settled");
          assert.equal(eff2?.settlement_json?.outcome, "not_delivered");
        } finally {
          setHostDiskPressureStatusForTests(prevDisk);
          await rm(tmpDir, { recursive: true, force: true });
        }
      });
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      const clients = [...actorClients, ...(controlClient ? [controlClient] : []), ...(business ? [business] : [])];
      await Promise.all(clients.map((client) => client.end({ timeout: 0 }).catch((error) => { cleanupErrors.push(error); })));
      try {
        if (createdDatabase) {
          // Only the database this test created is removed; never TEST_DATABASE_URL's database.
          assert.match(databaseName, /^deepsonar_shared_assets_\d+_[0-9a-f]{8}$/);
          await admin.unsafe(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
        }
      } catch (error) { cleanupErrors.push(error); }
      try { await admin.end({ timeout: 0 }); }
      catch (error) { cleanupErrors.push(error); }
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (cleanupErrors.length) throw new AggregateError(failed ? [failure, ...cleanupErrors] : cleanupErrors,
        "shared asset integration cleanup failed", { cause: failed ? failure : cleanupErrors[0] });
    }
  });
}

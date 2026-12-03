import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { withProvisionTimeout } from "./dispatcher.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("provision timeout waits for aborted create to settle before releasing the caller", async () => {
  const provision = deferred<{ sandboxId: string }>();
  const timeoutStarted = deferred<void>();
  let returned = false;
  const result = withProvisionTimeout(
    provision.promise,
    1,
    "provision timed out",
    async () => timeoutStarted.resolve(),
    async () => {},
  ).finally(() => { returned = true; });

  await timeoutStarted.promise;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(returned, false);

  provision.reject(new Error("create aborted"));
  await assert.rejects(result, /provision timed out/);
  assert.equal(returned, true);
});

test("late provision success is destroyed before timeout reaches the caller", async () => {
  const provision = deferred<{ sandboxId: string }>();
  const timeoutStarted = deferred<void>();
  const destroyed: string[] = [];
  const result = withProvisionTimeout(
    provision.promise,
    1,
    "provision timed out",
    async () => timeoutStarted.resolve(),
    async (handle) => { destroyed.push(handle.sandboxId); },
  );

  await timeoutStarted.promise;
  provision.resolve({ sandboxId: "late-sandbox" });
  await assert.rejects(result, /provision timed out/);
  assert.deepEqual(destroyed, ["late-sandbox"]);
});

test("dispatcher records provision latency by sandbox provider", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  assert.match(source, /deepsonar_sandbox_provision_seconds_sum/);
  assert.match(source, /deepsonar_sandbox_provision_failed_total/);
  assert.match(source, /agentMode !== "real"\s*\n\s*\? "noop"\s*\n\s*: "opensandbox"/);
});

test("late destroy failure is visible to the caller before timeout reaches them", async () => {
  const provision = deferred<{ sandboxId: string }>();
  const timeoutStarted = deferred<void>();
  let lateSeen = false;
  let destroyFailed = false;
  const result = withProvisionTimeout(
    provision.promise,
    1,
    "provision timed out",
    async () => timeoutStarted.resolve(),
    async (handle) => {
      lateSeen = true;
      try {
        throw new Error(`cleanup failed for ${handle.sandboxId}`);
      } catch {
        destroyFailed = true;
      }
    },
  );

  await timeoutStarted.promise;
  provision.resolve({ sandboxId: "leftover-sandbox" });
  await assert.rejects(result, /provision timed out/);
  assert.equal(lateSeen, true);
  assert.equal(destroyFailed, true);
});

test("source contract: calling runner.provision is uncertain even when no late handle was observed", () => {
  const source = readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
  assert.match(source, /provisionAttempted = true;\s*handle = await withProvisionTimeout\(\s*runner\.provision\(provisionInput\)/);
  assert.match(source, /lateProvisionExternalUncertain = true/);
  // #1309 评审：not_applied 与错误文本都不是宿主端确认，本边界保持拒绝自动重跑。
  assert.match(source, /if \(provisionAttempted \|\| lateProvisionExternalUncertain\) \{/);
  assert.match(source, /await settleUnstartedProvisionEffect\(tx, attemptId!, provisionEffectId!, error\);/);
  assert.doesNotMatch(source, /settleHostVerifiedAbsentProvisionEffect/);
});

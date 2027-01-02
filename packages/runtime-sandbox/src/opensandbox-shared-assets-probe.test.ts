import assert from "node:assert/strict";
import test from "node:test";
import {
  OpenSandboxRunner,
  sharedAssetsPublishedSubtreeProbeCommand,
  type OpenSandboxClient,
  type OpenSandboxRunOptions,
  type OpenSandboxSession,
} from "./opensandbox.js";
import { kubernetesSecurity } from "./opensandbox-session.fixture.js";
import { RuntimeImageContractError } from "./runtime-shared.js";
import { SHARED_ASSETS_PUBLISHED_SUBDIR } from "./shared-assets-on-demand-volume.js";

const limits = { cpu: 2, memoryMiB: 2048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true };

const sharedProvisionInput = {
  jobId: "11111111-1111-4111-8111-111111111111",
  attemptId: "22222222-2222-4222-8222-222222222222",
  image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  network: "none" as const,
  limits,
  sharedAssetsMount: {
    volumeName: "deepsonar-assets-11111111-1111-4111-8111-111111111111",
    subPath: SHARED_ASSETS_PUBLISHED_SUBDIR as "published",
  },
};

function fakeSession(id = "sbx-1"): OpenSandboxSession {
  return {
    id,
    inspectSecurity: async () => kubernetesSecurity(id),
    async run(command: string, _options?: OpenSandboxRunOptions) {
      if (command.includes("tool-manifest.json") && command.includes("cat ")) {
        return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runAsync() {
      throw new Error("unused");
    },
    async writeFile() {},
    async readFile() {
      return Buffer.from("ok");
    },
    async getState() {
      return "Running";
    },
    async kill() {},
    async close() {},
  };
}

function fakeClient(session: OpenSandboxSession): OpenSandboxClient {
  return {
    async create() {
      return session;
    },
    async connect(id) {
      return id === session.id ? session : undefined;
    },
    async list() {
      return [];
    },
  };
}

test("OpenSandbox provision runs shared_assets mount and subtree probes serially with idempotent flag", async () => {
  const session = fakeSession();
  const base = session.run.bind(session);
  let inFlight = 0;
  let maxInFlight = 0;
  const order: Array<{ step: string; idempotent?: boolean }> = [];
  session.run = async (command, runOptions) => {
    const isMounts = command === "cat /proc/mounts";
    const isSubtree = command === sharedAssetsPublishedSubtreeProbeCommand();
    if (isMounts || isSubtree) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const step = isMounts ? "mounts" : "subtree";
      order.push({ step: `${step}:start`, idempotent: runOptions?.idempotent });
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push({ step: `${step}:end`, idempotent: runOptions?.idempotent });
      inFlight -= 1;
      if (isMounts) {
        return { exitCode: 0, stdout: "/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return base(command, runOptions);
  };
  const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
    kubernetesResources: true,
  });
  await runner.provision(sharedProvisionInput);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(order, [
    { step: "mounts:start", idempotent: true },
    { step: "mounts:end", idempotent: true },
    { step: "subtree:start", idempotent: true },
    { step: "subtree:end", idempotent: true },
  ]);
});

test("OpenSandbox provision skips subtree probe when mount probe fails or reports unsafe mount", async () => {
  for (const scenario of [
    {
      name: "non-zero mount probe",
      result: { exitCode: 1, stdout: "", stderr: "boom" },
      assertError: (error: unknown) => error instanceof RuntimeImageContractError && /mount probe failed/i.test(error.message),
    },
    {
      name: "unsafe mount line",
      result: { exitCode: 0, stdout: "overlay / overlay rw 0 0\n", stderr: "" },
      assertError: (error: unknown) => error instanceof Error,
    },
  ]) {
    const session = fakeSession();
    const base = session.run.bind(session);
    let subtreeCalled = false;
    let killed = 0;
    let closed = 0;
    session.kill = async () => { killed += 1; };
    session.close = async () => { closed += 1; };
    session.run = async (command, runOptions) => {
      if (command === "cat /proc/mounts") return scenario.result;
      if (command === sharedAssetsPublishedSubtreeProbeCommand()) {
        subtreeCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return base(command, runOptions);
    };
    const runner = new OpenSandboxRunner(fakeClient(session), undefined, {
      kubernetesResources: true,
    });
    await assert.rejects(runner.provision(sharedProvisionInput), scenario.assertError, scenario.name);
    assert.equal(subtreeCalled, false, scenario.name);
    assert.equal(killed, 1, scenario.name);
    assert.equal(closed, 1, scenario.name);
  }
});

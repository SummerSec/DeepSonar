import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META, OpenSandboxRunner, isManagedRuntimeResource,
  type OpenSandboxCreateInput, type OpenSandboxSession,
} from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import { inspectDockerSecurity } from "./opensandbox-security.fixture.js";
import { defaultOpenSandboxUploadProbe, retryUploadProbeCleanup } from "./opensandbox-upload-probe.js";
import { cleanupManagedResourcesOnce } from "./resource-cleanup.js";

function probeSession(calls: string[]): OpenSandboxSession {
  return {
    id: randomUUID(),
    inspectSecurity: inspectDockerSecurity,
    async writeFile(_path, data) { calls.push(`write:${data.length}`); },
    async kill() { calls.push("kill"); },
    async close() { calls.push("close"); },
    async run() { assert.fail(); },
    async runAsync() { assert.fail(); },
    async readFile() { assert.fail(); },
    async getState() { assert.fail(); },
  };
}

test("#2069 上传探针无效句柄既不写入也不销毁或登记补偿", async () => {
  const calls: string[] = [];
  const session = probeSession(calls);
  session.id = "bad/id";
  await assert.rejects(defaultOpenSandboxUploadProbe(() => ({
    create: async () => session, destroy: async () => { calls.push("destroy"); },
  })), /OPENSANDBOX_SECURITY_REJECTED.*cleanup_failed/);
  assert.deepEqual(calls, ["close"]);
});

test("#2069 上传探针未获权限回执时不写文件并回收本次句柄", async () => {
  const calls: string[] = [];
  const session = probeSession(calls);
  delete session.inspectSecurity;
  await assert.rejects(defaultOpenSandboxUploadProbe(() => ({ create: async () => session })), /OPENSANDBOX_SECURITY_REJECTED/);
  assert.deepEqual(calls, ["kill", "close"]);
});

const original = { ...config.runtime };
test.before(() => {
  Object.assign(config.runtime, { agentMode: "real", provider: "opensandbox",
    openSandbox: { ...original.openSandbox, uploadProbeImage: "upload-probe", apiKey: randomUUID() } });
});
test.after(() => { Object.assign(config.runtime, original); });

for (const outcome of ["成功", "写入失败", "创建迟到成功", "创建迟到失败", "写入超时"] as const) {
  test(`#2032 上传探针${outcome}：有限租期、取消和句柄回收`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    t.after(() => { process.off("unhandledRejection", onUnhandled); });
    const calls: string[] = [];
    const session = probeSession(calls);
    let resolveCreate!: (session: OpenSandboxSession) => void;
    let rejectCreate!: (reason: Error) => void;
    const creating = new Promise<OpenSandboxSession>((resolve, reject) => {
      resolveCreate = resolve;
      rejectCreate = reject;
    });
    let signal: AbortSignal | undefined;
    const probe = defaultOpenSandboxUploadProbe(() => ({
      create(input) {
        assert.ok(input.timeoutSeconds && Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds > 0);
        assert.equal(input.readyTimeoutSeconds, 20);
        signal = input.signal;
        return creating;
      },
    }));
    assert.ok(signal && !signal.aborted);
    if (outcome === "成功" || outcome === "写入失败") {
      if (outcome === "写入失败") session.writeFile = async () => { throw new Error("写入失败"); };
      resolveCreate(session);
      if (outcome === "成功") await probe;
      else await assert.rejects(probe, /写入失败/);
      t.mock.timers.tick(20_000);
      assert.equal(signal.aborted, false);
      assert.deepEqual(calls, outcome === "成功" ? ["write:1024", "kill", "close"] : ["kill", "close"]);
    } else {
      let rejectWrite!: (reason: Error) => void;
      if (outcome === "写入超时") {
        session.writeFile = () => new Promise((_, reject) => { rejectWrite = reject; });
        resolveCreate(session);
        await setImmediate();
      }
      const timedOut = assert.rejects(probe, /timed out/);
      t.mock.timers.tick(19_999);
      assert.equal(signal.aborted, false);
      t.mock.timers.tick(1);
      await timedOut;
      assert.equal(signal.aborted, true);
      if (outcome === "创建迟到成功") {
        session.kill = async () => { calls.push("kill"); throw new Error("销毁失败"); };
        session.close = async () => { calls.push("close"); throw new Error("关闭失败"); };
        resolveCreate(session);
      } else if (outcome === "创建迟到失败") rejectCreate(new Error("创建失败"));
      else rejectWrite(new Error("写入迟到失败"));
      await setImmediate();
      assert.deepEqual(calls, outcome === "创建迟到失败" ? [] : ["kill", "close"]);
    }
    await setImmediate();
    assert.deepEqual(unhandled, []);
  });
}

test("#2032 平台扫描能识别探针，只有本进程销毁失败的精确句柄可以补偿删除", async () => {
  const calls: string[] = [];
  const session = probeSession(calls);
  session.kill = async () => { throw new Error("销毁失败"); };
  const destroyed: string[] = [];
  let metadata: OpenSandboxCreateInput["metadata"] = {};
  const client = {
    async create(input: OpenSandboxCreateInput) { metadata = input.metadata; return session; },
    async destroy(id: string) { destroyed.push(id); },
    async connect() { return undefined; },
    async list() {
      return [{ resourceId: session.id, jobId: metadata[OPENSANDBOX_JOB_META], attemptId: metadata[OPENSANDBOX_ATTEMPT_META] }];
    },
  };
  await defaultOpenSandboxUploadProbe(() => client);
  assert.deepEqual(calls, ["write:1024", "close"]);
  assert.equal(metadata["deepsonar.probe"], "upload-circuit");
  const runner = new OpenSandboxRunner(client);
  const [probe] = await runner.listResources();
  assert.ok(probe && isManagedRuntimeResource(probe));
  assert.equal(await retryUploadProbeCleanup(randomUUID(), probe.jobId, probe.attemptId), false);
  assert.equal(await retryUploadProbeCleanup(session.id, randomUUID(), probe.attemptId), false);
  assert.equal(await retryUploadProbeCleanup(session.id, probe.jobId, randomUUID()), false);
  const result = await cleanupManagedResourcesOnce({
    loadActiveResources: async () => [],
    listContainers: async () => [{ ...probe, containerId: probe.resourceId, state: "running" }],
    removeContainer: async () => assert.fail("探针没有业务 Job 绑定，不得走业务沙箱删除"),
    listVolumes: async () => [],
    removeVolumeForJob: async () => assert.fail(),
  });
  assert.equal(result.removedContainers, 1);
  assert.deepEqual(destroyed, [session.id]);
  assert.equal(await retryUploadProbeCleanup(session.id, probe.jobId, probe.attemptId), false);
});

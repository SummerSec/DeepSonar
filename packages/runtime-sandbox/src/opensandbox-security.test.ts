import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readOpenSandboxSecurity } from "./opensandbox-security.js";
import { OpenSandboxRunner } from "./opensandbox.js";
import { dockerSecurity, fakeClient, fakeSession, kubernetesSecurity } from "./opensandbox-session.fixture.js";
import { CleanSandboxPool } from "./sandbox-pool.js";

const limits = { cpu: 2, memoryMiB: 2048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true };
const securityInput = {
  jobId: "11111111-1111-4111-8111-111111111111", attemptId: "22222222-2222-4222-8222-222222222222",
  image: `img@sha256:${"a".repeat(64)}`, network: "none", limits,
} as const;

test("#2069 Docker 的请求不能切换到 Kubernetes 隔离例外", async () => {
  const client = fakeClient();
  const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: false });
  await assert.rejects(runner.provision({ ...securityInput, kubernetesResources: true }), /OPENSANDBOX_BACKEND_MISMATCH/);
  assert.equal(client.created.length, 0);
});

test("#2069 直接操作预热池不能指定其他后端或申请错误的隔离扩展", async () => {
  for (const kubernetesResources of [false, true]) {
    const client = fakeClient();
    const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, kubernetesResources });
    const mismatch = { ...securityInput, kubernetesResources: !kubernetesResources };
    try {
      await assert.rejects(pool.warm(mismatch), /OPENSANDBOX_BACKEND_MISMATCH/);
      await assert.rejects(pool.acquire(mismatch), /OPENSANDBOX_BACKEND_MISMATCH/);
      assert.equal(client.created.length, 0);
      assert.equal(await pool.warm(securityInput), 1);
      assert.equal(client.created[0]?.extensions?.["bootstrap.execd.isolation"], kubernetesResources ? "enable" : undefined);
    } finally {
      await pool.close();
    }
  }
});

test("#2069 创建后先读受管主容器配置，再交付冷沙箱", async () => {
  for (const kubernetesResources of [false, true]) {
    const client = fakeClient();
    const session = client.session;
    let inspections = 0;
    session.inspectSecurity = async () => {
      assert.equal(client.created.length, 1);
      assert.equal(session.commands.length, 0);
      inspections++;
      return kubernetesResources ? kubernetesSecurity(session.id) : dockerSecurity(session.id);
    };
    const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources });
    assert.deepEqual(await runner.provision(securityInput), { sandboxId: session.id });
    assert.equal(inspections, 1);
  }
});

test("#2069 通过受控 CLI 读取并解析 Docker、Kubernetes 主容器的合并丢弃集合", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-inspect-"));
  const overrides = { PATH: dir, OPEN_SANDBOX_K8S_NAMESPACE: "fixture", OPEN_SANDBOX_KUBECONFIG: join(dir, "config"), TEST_RECEIPT: "" };
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = "sbx-1";
  for (const backend of ["docker", "kubernetes"] as const) {
    const binary = backend === "docker" ? "docker" : "kubectl";
    const args = backend === "docker"
      ? `assert.deepEqual(args.slice(0, 3), ["container", "inspect", "--format"]);
         if (args[3] === "{{.Id}}") {
           assert.deepEqual(args.slice(4), ["sandbox-egress-${id}"]);
           process.stdout.write("a".repeat(64));
           process.exit(0);
         }
         assert.match(args[3], /HostConfig/); assert.deepEqual(args.slice(4), ["sandbox-${id}"]);`
      : `assert.deepEqual(args, ["get", "pods", "-n", "fixture", "-l", "opensandbox.io/id=${id}", "-o", "json"]);`;
    await writeFile(join(dir, binary), `#!${process.execPath}\nconst assert = require("node:assert/strict");
      const args = process.argv.slice(2); ${args}
      process.stdout.write(process.env.TEST_RECEIPT);`, { mode: 0o700 });
    for (const drop of [["ALL", "NET_ADMIN"], ["NET_ADMIN", "ALL"], ["ALL", "NET_ADMIN", "NET_RAW"],
      ...(backend === "docker" ? [["ALL", "CAP_NET_ADMIN"], ["CAP_NET_RAW", "ALL", "CAP_NET_ADMIN"]] : [])]) {
      const docker = dockerSecurity(id);
      docker.HostConfig.CapDrop = drop;
      docker.HostConfig.SecurityOpt = ["no-new-privileges=true"];
      docker.AppArmorProfile = "";
      const receipt = backend === "docker" ? docker : kubernetesSecurity(id, { capabilities: { drop } });
      process.env.TEST_RECEIPT = JSON.stringify(receipt);
      const client = fakeClient();
      client.session.inspectSecurity = (chosen, signal) => readOpenSandboxSecurity(id, chosen, signal);
      const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: backend === "kubernetes" });
      assert.deepEqual(await runner.provision(securityInput), { sandboxId: id });
    }
    if (backend === "docker") {
      for (const peer of ["a", "b"]) {
        const docker = dockerSecurity(id);
        docker.HostConfig.NetworkMode = `container:${peer.repeat(64)}`;
        process.env.TEST_RECEIPT = JSON.stringify(docker);
        const client = fakeClient();
        client.session.inspectSecurity = chosen => readOpenSandboxSecurity(id, chosen);
        const attempt = new OpenSandboxRunner(client).provision(securityInput);
        if (peer === "a") assert.deepEqual(await attempt, { sandboxId: id });
        else await assert.rejects(attempt, /docker NetworkMode/);
      }
    }
    await assert.rejects(readOpenSandboxSecurity(id, backend, AbortSignal.abort()));
    process.env.TEST_RECEIPT = "invalid-json";
    await assert.rejects(readOpenSandboxSecurity(id, backend), SyntaxError);
  }
});

test("#2069 取消信号随宿主核验传递，取消时不交付或执行来宾命令", async () => {
  const client = fakeClient();
  const abort = new AbortController();
  let received: AbortSignal | undefined;
  client.session.inspectSecurity = async (_backend, signal) => {
    received = signal;
    abort.abort();
    throw new Error("private-data");
  };
  await assert.rejects(new OpenSandboxRunner(client).provision({ ...securityInput, signal: abort.signal }), /OPENSANDBOX_SECURITY_REJECTED/);
  assert.equal(received?.aborted, true);
  assert.deepEqual(client.session.commands, []);
  assert.equal(client.listed, 0);
});

test("#2069 允许更严的 Kubernetes 配置，不要求增加管理能力", async () => {
  const client = fakeClient();
  client.session.inspectSecurity = async () => kubernetesSecurity(client.session.id, {
    capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" }, appArmorProfile: { type: "RuntimeDefault" },
  });
  const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: true });
  assert.deepEqual(await runner.provision(securityInput), { sandboxId: client.session.id });
});

test("#2069 创建句柄身份不可用时只关闭连接，不用模糊标识查询或销毁", async () => {
  const client = fakeClient(fakeSession(""));
  const calls: string[] = [];
  client.session.inspectSecurity = async () => { calls.push("inspect"); };
  client.session.kill = async () => { calls.push("kill"); };
  client.session.close = async () => { calls.push("close"); };
  client.destroy = async () => { calls.push("destroy"); };
  await assert.rejects(new OpenSandboxRunner(client).provision(securityInput), {
    message: "OPENSANDBOX_SECURITY_REJECTED: docker identity; cleanup_failed",
  });
  assert.deepEqual(calls, ["close"]);
  assert.equal(client.listed, 0);
});

test("#2069 标签核对只处理唯一且有效的本轮句柄，其他任务、空集和歧义均不删除", async () => {
  const exact = { jobId: securityInput.jobId, attemptId: securityInput.attemptId, resourceId: "owned" };
  const foreign = { ...exact, jobId: "other", resourceId: "foreign" };
  for (const items of [[], [foreign], [{ ...exact, resourceId: "bad/id" }],
    [exact, { ...exact, resourceId: "other" }], [exact, exact], [exact, { ...foreign, resourceId: exact.resourceId }], [foreign, exact]]) {
    const client = fakeClient();
    const destroyed: string[] = [];
    client.list = async () => items;
    client.destroy = async id => { destroyed.push(id); };
    await new OpenSandboxRunner(client).cancelProvision(securityInput);
    assert.deepEqual(destroyed, items.length === 2 && items[0] === foreign ? ["owned"] : []);
  }
});

test("#2069 网络共享只接受本次沙箱对应的 egress 侧车", async () => {
  const client = fakeClient();
  const receipt = dockerSecurity(client.session.id);
  receipt.HostConfig.NetworkMode = `container:sandbox-egress-${client.session.id}`;
  client.session.inspectSecurity = async () => receipt;
  assert.deepEqual(await new OpenSandboxRunner(client).provision(securityInput), { sandboxId: client.session.id });
});

test("#2069 Docker 实际权限越界或缺证即拒绝，只销毁本次会话且不扫描同标签资源", async () => {
  const good = dockerSecurity("sbx-1");
  const host = (override: object) => ({ ...good, HostConfig: { ...good.HostConfig, ...override } });
  for (const [field, receipt] of [
    ["CapDrop", host({ CapDrop: [] })], ["CapDrop", host({ CapDrop: ["CHOWN"] })],
    ["CapDrop", host({ CapDrop: ["ALL", null] })], ["CapDrop", host({ CapDrop: ["ALL", ""] })],
    ["CapDrop", host({ CapDrop: ["ALL", "bad name"] })], ["CapDrop", host({ CapDrop: ["NET_ADMIN", "NET_RAW"] })],
    ["MaskedPaths", host({ MaskedPaths: [] })], ["ReadonlyPaths", host({ ReadonlyPaths: [] })],
    ["PidMode", host({ PidMode: "container:other" })], ["IpcMode", host({ IpcMode: "container:other" })],
    ["IpcMode", host({ IpcMode: "shareable" })], ["NetworkMode", host({ NetworkMode: "container:other" })],
    ["NetworkMode", host({ NetworkMode: "host" })], ["PidMode", host({ PidMode: "host" })], ["IpcMode", host({ IpcMode: "host" })],
    ["CapAdd", host({ CapDrop: ["ALL", "NET_ADMIN"], CapAdd: ["NET_ADMIN"] })],
    ["CapAdd", host({ CapAdd: ["CAP_SYS_ADMIN"] })], ["CapAdd", host({ CapAdd: ["NET_RAW"] })],
    ["CapAdd", host({ CapAdd: undefined })], ["Privileged", host({ Privileged: true })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges", "seccomp=unconfined"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges:true", "apparmor:unconfined"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges=false"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges", "label=disable"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges", "label=type:spc_t"] })],
    ["SecurityOpt", host({ SecurityOpt: ["label=type:container_t"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges", "unknown=private-data"] })],
    ["SecurityOpt", host({ SecurityOpt: null })], ["AppArmorProfile", { ...good, AppArmorProfile: "unconfined" }],
    ["identity", { ...good, Name: "/sandbox-other" }], ["identity", { ...good, State: { Running: false } }],
    ["inspect", undefined], ["inspect", new Error("private-data")],
  ] as const) {
    const client = fakeClient();
    const session = client.session;
    const cleanup: string[] = [];
    session.inspectSecurity = async () => { if (receipt instanceof Error) throw receipt; return receipt; };
    session.kill = async () => { cleanup.push("kill"); };
    session.close = async () => { cleanup.push("close"); };
    client.destroy = async id => { cleanup.push(id); };
    client.list = async () => { cleanup.push("list"); return [{ resourceId: "other", ...securityInput }]; };
    const runner = new OpenSandboxRunner(client);
    await assert.rejects(runner.provision({ ...securityInput, onFailure: async diagnostic => {
      cleanup.push(`${diagnostic.stage}:${diagnostic.session_observed}`);
    } }), { message: `OPENSANDBOX_SECURITY_REJECTED: docker ${field}` });
    assert.deepEqual(cleanup, ["runtime_contract:true", "kill", "close", session.id]);
    assert.equal(runner.hostOf({ sandboxId: session.id }), undefined);
    assert.deepEqual(session.commands, []);
  }
});

function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, wait: () => { enter(); return held; } };
}

for (const external of [false, true]) {
  test(`#2069 ${external ? "外部中止后" : "主动"}取消等待冷创建与迟到句柄清理`, async () => {
    const client = fakeClient();
    const create = gate();
    const destroy = gate();
    const abort = external ? new AbortController() : undefined;
    const calls: string[] = [];
    client.create = async input => { client.created.push(input); await create.wait(); return client.session; };
    client.session.inspectSecurity = async () => undefined;
    client.session.kill = async () => { calls.push("kill"); };
    client.session.close = async () => { calls.push("close"); };
    client.destroy = async id => { calls.push(id); await destroy.wait(); };
    const runner = new OpenSandboxRunner(client);
    const rejected = assert.rejects(runner.provision({ ...securityInput, signal: abort?.signal }),
      external ? /取消/ : /取消|SECURITY_REJECTED/);
    await create.entered;
    abort?.abort();
    if (external) await rejected;
    let done = false;
    const cancellation = runner.cancelProvision(securityInput).then(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false, "创建返回前不能完成取消");
    assert.equal(client.created[0]?.signal?.aborted, true);
    create.release();
    await destroy.entered;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false, "迟到句柄仍在清理");
    destroy.release();
    await Promise.all([cancellation, rejected]);
    assert.deepEqual(calls, ["kill", "close", client.session.id]);
    assert.equal(client.listed, 0);
  });
}

test("#2069 预热未命中返回前取消，不转冷创建也不按标签扫描", async () => {
  const client = fakeClient();
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1 });
  try {
    const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
    const provisioning = runner.provision(securityInput);
    await Promise.all([runner.cancelProvision(securityInput), assert.rejects(provisioning, /取消/)]);
    assert.equal(client.created.length, 0);
    assert.equal(client.listed, 0);
  } finally {
    await pool.close();
  }
});

for (const warm of [false, true]) {
  test(`#2069 ${warm ? "预热移交" : "冷建"}取消等待核验、终止和属主回收，只清理一次`, async t => {
    const client = fakeClient();
    const pool = warm ? new CleanSandboxPool(client, { maxSizePerBucket: 1, sweepIntervalMs: 0 }) : undefined;
    if (pool) {
      t.after(() => pool.close());
      assert.equal(await pool.warm(securityInput), 1);
    }
    const inspect = gate(), kill = gate(), destroy = gate();
    let received: AbortSignal | undefined;
    client.session.inspectSecurity = (_backend, signal) => { received = signal; return inspect.wait(); };
    const cleanup: string[] = [];
    client.session.kill = async () => { cleanup.push("kill"); await kill.wait(); throw new Error("gone"); };
    client.session.close = async () => { cleanup.push("close"); throw new Error("closed"); };
    client.destroy = async id => { cleanup.push(id); await destroy.wait(); };
    const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
    const rejected = assert.rejects(runner.provision(securityInput), { message: "OPENSANDBOX_SECURITY_REJECTED: docker inspect" });
    await inspect.entered;
    let returned = 0;
    const cancellations = [1, 2].map(() => runner.cancelProvision(securityInput).then(() => { returned++; }));
    for (const step of [inspect, kill, destroy]) {
      await step.entered;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(returned, 0, `取消提前返回，清理进度：${cleanup.join(",")}`);
      assert.equal(received?.aborted, true);
      assert.equal(runner.hostOf({ sandboxId: client.session.id }), undefined);
      step.release();
    }
    await Promise.all([...cancellations, rejected]);
    assert.deepEqual(cleanup, ["kill", "close", client.session.id]);
    assert.deepEqual(client.session.commands, []);
    assert.equal(client.listed, 0);
  });
}

test("#2069 Podman 名称与默认受限 SELinux 类型不改变最小权限要求", async () => {
  const client = fakeClient();
  const data = dockerSecurity(client.session.id);
  data.Name = data.Name.slice(1);
  data.HostConfig.SecurityOpt.push("label=type:container_t");
  client.session.inspectSecurity = async () => data;
  assert.deepEqual(await new OpenSandboxRunner(client).provision(securityInput), { sandboxId: client.session.id });
});

test("#2069 无宿主回执且清理失败时保留拒绝原因，不泄露后端原文", async () => {
  const client = fakeClient();
  delete client.session.inspectSecurity;
  let closed = false;
  client.session.kill = async () => { throw new Error("private-data"); };
  client.session.close = async () => { closed = true; };
  client.destroy = async () => { throw new Error("private-data"); };
  await assert.rejects(new OpenSandboxRunner(client).provision(securityInput), {
    message: "OPENSANDBOX_SECURITY_REJECTED: docker inspect; cleanup_failed",
  });
  assert.equal(closed, true);
  assert.equal(client.listed, 0);
});

test("#2069 固定安装器也不能越权、缺证、换镜像或额外挂载", async () => {
  const [pod] = kubernetesSecurity("sbx-1").items;
  const [init] = pod.spec.initContainers;
  for (const initContainers of [
    [{ ...init, securityContext: { privileged: true } }],
    [{ ...init, securityContext: undefined }],
    undefined, [], [init, init], [{ ...init, image: "other" }], [{ ...init, name: "other" }],
    [{ ...init, volumeMounts: [...init.volumeMounts, { name: "other", mountPath: "/extra" }] }],
  ]) {
    const client = fakeClient();
    client.session.inspectSecurity = async () => ({ items: [{ ...pod, spec: { ...pod.spec, initContainers } }] });
    const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: true });
    await assert.rejects(runner.provision(securityInput), /kubernetes initContainers/);
    assert.deepEqual(client.session.commands, []);
  }
});

test("#2069 Kubernetes 只接受唯一在运行的主容器和声明的隔离例外", async () => {
  const [pod] = kubernetesSecurity("sbx-1").items;
  assert.ok(pod);
  for (const receipt of [
    kubernetesSecurity("other"), { items: [pod, pod] }, { items: [{ ...pod, status: {} }] },
    ...[{ privileged: true }, { capabilities: { add: ["SYS_ADMIN"] } }, { allowPrivilegeEscalation: true }]
      .map(securityContext => ({ items: [{ ...pod, spec: { ...pod.spec, initContainers: [{ name: "init", securityContext }] } }] })),
    { items: [{ ...pod, spec: { ...pod.spec, runtimeClassName: undefined } }] },
    { items: [{ ...pod, spec: { ...pod.spec, runtimeClassName: "other" } }] },
    kubernetesSecurity("sbx-1", { procMount: "Unmasked" }),
    ...["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"].map(key => ({ items: [{ ...pod, spec: { ...pod.spec, [key]: true } }] })),
    { items: [{ ...pod, spec: { ...pod.spec, ephemeralContainers: [{ name: "extra" }] } }] },
    { items: [{ ...pod, metadata: { ...pod.metadata, annotations: {
      "container.apparmor.security.beta.kubernetes.io/sandbox": "localhost/not-approved",
    } } }] },
    kubernetesSecurity("sbx-1", { capabilities: { drop: ["ALL", 0] } }),
    kubernetesSecurity("sbx-1", { capabilities: { drop: ["NET_ADMIN"] } }),
    kubernetesSecurity("sbx-1", { capabilities: { drop: ["ALL"], add: ["SYS_ADMIN", "NET_ADMIN"] } }),
    kubernetesSecurity("sbx-1", { capabilities: {} }), kubernetesSecurity("sbx-1", { privileged: true }),
    kubernetesSecurity("sbx-1", { allowPrivilegeEscalation: true }),
    kubernetesSecurity("sbx-1", { seccompProfile: { type: "Localhost" } }),
  ]) {
    const client = fakeClient();
    client.session.inspectSecurity = async () => receipt;
    let killed = 0;
    client.session.kill = async () => { killed++; };
    const runner = new OpenSandboxRunner(client, undefined, { kubernetesResources: true });
    await assert.rejects(runner.provision(securityInput), /OPENSANDBOX_SECURITY_REJECTED: kubernetes/);
    assert.equal(killed, 1);
    assert.deepEqual(client.session.commands, []);
  }
});

test("#2069 补池拒绝且回收失败只记一次脱敏告警", async () => {
  const client = fakeClient();
  client.session.inspectSecurity = async () => undefined;
  client.destroy = async () => { throw new Error("private-data"); };
  const failures: string[] = [];
  const pool = new CleanSandboxPool(client, {
    maxSizePerBucket: 1, onCleanupFailure: (id, error) => failures.push(`${id}: ${String(error)}`),
  });
  try {
    assert.equal(await pool.warm({ ...securityInput, network: "egress" }), 0);
    assert.deepEqual(failures, ["sbx-1: Error: OPENSANDBOX_SECURITY_REJECTED: docker inspect; cleanup_failed"]);
    assert.deepEqual(pool.listProtectedLeaseHandles().sandboxIds, [client.session.id]);
  } finally {
    await pool.close();
  }
});

test("#2069 预热入池与移交分别核验，不能沿用旧回执", async () => {
  const client = fakeClient();
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1 });
  const input = { ...securityInput, network: "egress" } as const;
  let allowed = false;
  client.session.inspectSecurity = async () => allowed ? dockerSecurity(client.session.id) : undefined;
  let killed = 0;
  client.session.kill = async () => { killed++; };
  try {
    assert.equal(await pool.warm(input), 0);
    assert.equal(killed, 1);
    allowed = true;
    assert.equal(await pool.warm(input), 1);
    allowed = false;
    const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
    await assert.rejects(runner.provision(input), /OPENSANDBOX_SECURITY_REJECTED/);
    assert.equal(runner.hostOf({ sandboxId: client.session.id }), undefined);
    assert.equal(killed, 2);
    assert.deepEqual(client.session.commands, []);
    assert.deepEqual(pool.listProtectedLeaseHandles().sandboxIds, []);
  } finally {
    await pool.close();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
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

test("#2069 Docker 实际权限越界或缺证即拒绝，只销毁本次会话且不扫描同标签资源", async () => {
  const good = dockerSecurity("sbx-1");
  const host = (override: object) => ({ ...good, HostConfig: { ...good.HostConfig, ...override } });
  for (const [field, receipt] of [
    ["CapDrop", host({ CapDrop: [] })], ["CapDrop", host({ CapDrop: ["CHOWN"] })],
    ["CapAdd", host({ CapAdd: ["CAP_SYS_ADMIN"] })], ["CapAdd", host({ CapAdd: ["NET_RAW"] })],
    ["CapAdd", host({ CapAdd: undefined })], ["Privileged", host({ Privileged: true })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges", "seccomp=unconfined"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges:true", "apparmor:unconfined"] })],
    ["SecurityOpt", host({ SecurityOpt: ["no-new-privileges=false"] })],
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

test("#2069 Kubernetes 只接受唯一在运行的主容器和声明的隔离例外", async () => {
  const [pod] = kubernetesSecurity("sbx-1").items;
  assert.ok(pod);
  for (const receipt of [
    kubernetesSecurity("other"), { items: [pod, pod] }, { items: [{ ...pod, status: {} }] },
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

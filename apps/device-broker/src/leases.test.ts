import assert from "node:assert/strict";
import test from "node:test";
import { verifyDeviceLeaseToken } from "@deepsonar/shared-types";
import type { BrokerDevice } from "./device.js";
import { LeaseStore } from "./leases.js";
import { DeviceRegistry } from "./registry.js";

const SECRET = "broker-lease-secret-0123456789abcdef";
const device: BrokerDevice = {
  key: "rig-1",
  model: "Pixel-7",
  state: "device",
  transport: "adb",
};
/** hdc 目标 key 是 `host:port` 或 USB 序列号（#504）；与 adb 共用同一张设备表。 */
const hdcDevice: BrokerDevice = {
  key: "127.0.0.1:8710",
  model: null,
  state: "device",
  transport: "hdc",
};

const shared = { key: device.key, transport: device.transport, project_id: null };

function makeRegistry(ceilingKeys: string[], trustPlatform = true) {
  return new DeviceRegistry({ ceilingKeys, trustPlatform, statePath: null });
}

function store(
  options: {
    registry?: DeviceRegistry;
    now?: () => number;
    ttlMaxSec?: number;
  } = {},
) {
  return new LeaseStore({
    registry: options.registry ?? makeRegistry([device.key]),
    leaseSecret: SECRET,
    ttlDefaultSec: 900,
    ttlMaxSec: options.ttlMaxSec ?? 3600,
    now: options.now,
  });
}

const acquireInput = {
  jobId: "job-1",
  attemptId: "attempt-1",
  projectId: "project-1",
  transport: "adb",
  deviceKey: null,
  model: null,
  exclusive: true,
  ttlSec: 900,
};

test("hdc leases bind their transport and never cross-match adb devices", async () => {
  const s = store({ registry: makeRegistry([hdcDevice.key]) });
  // adb 请求拿不到 hdc 设备。
  const crossMatch = await s.acquire(acquireInput, [hdcDevice]);
  assert.equal(crossMatch.ok, false);
  if (!crossMatch.ok) assert.equal(crossMatch.reason, "no_device");

  const granted = await s.acquire({ ...acquireInput, transport: "hdc" }, [
    device,
    hdcDevice,
  ]);
  assert.equal(granted.ok, true);
  if (!granted.ok) return;
  assert.equal(granted.lease.transport, "hdc");
  assert.equal(granted.lease.deviceKey, hdcDevice.key);

  // 未实现的 transport 仍 fail closed（未授权，不可重试）。
  const unsupported = await s.acquire(
    { ...acquireInput, transport: "serial" },
    [device, hdcDevice],
  );
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok)
    assert.equal(unsupported.reason, "unsupported_transport");
});

test("acquire only grants whitelisted devices and mints a verifiable short-lived token", async () => {
  const s = store();
  const granted = await s.acquire(acquireInput, [device]);
  assert.equal(granted.ok, true);
  if (!granted.ok) return;
  assert.equal(granted.lease.deviceKey, "rig-1");

  // token 是 broker 自己签发、两侧同一实现可验证的短期凭据。
  const payload = await verifyDeviceLeaseToken(granted.lease.token, SECRET);
  assert.equal(payload?.lease_id, granted.lease.leaseId);
  assert.equal(payload?.device_key, "rig-1");
  assert.equal(payload?.job_id, "job-1");
  assert.equal(
    await verifyDeviceLeaseToken(
      granted.lease.token,
      "wrong-secret-0123456789abcdefghij",
    ),
    null,
  );
  assert.equal(
    await verifyDeviceLeaseToken(`${granted.lease.token}x`, SECRET),
    null,
  );

  // 名单外的设备与未实现的传输都不发租约（fail closed）。
  const notWhitelisted = await store({ registry: makeRegistry([]) }).acquire(
    acquireInput,
    [device],
  );
  assert.deepEqual(notWhitelisted, { ok: false, reason: "not_whitelisted" });
  const unsupported = await s.acquire(
    { ...acquireInput, transport: "serial" },
    [device],
  );
  assert.deepEqual(unsupported, { ok: false, reason: "unsupported_transport" });
  const shared = await s.acquire({ ...acquireInput, exclusive: false }, [
    device,
  ]);
  assert.deepEqual(shared, { ok: false, reason: "unsupported_transport" });
});

test("one device holds at most one live lease and re-acquire is refused", async () => {
  const s = store();
  assert.equal((await s.acquire(acquireInput, [device])).ok, true);
  const second = await s.acquire({ ...acquireInput, jobId: "job-2" }, [device]);
  assert.deepEqual(second, { ok: false, reason: "device_busy" });

  // 释放后可以再租；重复释放幂等。
  const first = s.list()[0]!;
  assert.equal(
    s.release(first.leaseId, "released").lease?.releaseReason,
    "released",
  );
  assert.equal(
    (await s.acquire({ ...acquireInput, jobId: "job-2" }, [device])).ok,
    true,
  );
  assert.equal(s.release("unknown-lease", "released").lease, null);
});

test("首次同步即为空集合时，环境名单不能重新放行设备", () => {
  const registry = makeRegistry([device.key]);
  assert.equal(registry.mode(), "env-legacy");
  assert.equal(registry.isUsable(device), true);
  registry.apply({ revision: 0, devices: [] });
  assert.equal(registry.reconciled(), true);
  assert.equal(registry.mode(), "platform-and-ceiling");
  assert.equal(registry.isUsable(device), false);
});

test("同一设备组跳过忙碌设备，指定设备时不改租其他设备", async () => {
  const second = { ...device, key: "rig-2" };
  const pool = [device, second];
  const s = store({ registry: makeRegistry([device.key, second.key]) });
  const first = await s.acquire(acquireInput, pool);
  assert.ok(first.ok);
  assert.equal(first.lease.deviceKey, device.key);
  assert.deepEqual(
    await s.acquire({ ...acquireInput, deviceKey: device.key }, pool),
    { ok: false, reason: "device_busy" },
  );
  const next = await s.acquire(
    { ...acquireInput, jobId: "job-2", model: device.model },
    pool,
  );
  assert.ok(next.ok);
  assert.equal(next.lease.deviceKey, second.key);
  assert.deepEqual(await s.acquire(acquireInput, pool), {
    ok: false,
    reason: "device_busy",
  });
});

for (const mode of ["env-legacy", "platform", "platform-and-ceiling"]) {
  test(`${mode}：仅在准入范围内并发分配，不重复签发`, async () => {
    const pair = [device, { ...device, key: "rig-2" }];
    const pool = [{ ...device, key: "rig-3" }, ...pair];
    const registry = makeRegistry(
      mode === "platform" ? [] : ["rig-1", "rig-2"],
    );
    if (mode !== "env-legacy") {
      registry.apply({
        revision: 1,
        devices: (mode === "platform" ? pair : pool).map(({ key }) => ({ ...shared, key })),
      });
    }
    assert.equal(registry.mode(), mode);
    const s = store({ registry });
    const [first, second] = await Promise.all([
      s.acquire(acquireInput, pool),
      s.acquire({ ...acquireInput, jobId: "job-2" }, pool),
    ]);
    assert.ok(first.ok && second.ok);
    assert.equal(first.lease.deviceKey, "rig-1");
    assert.equal(second.lease.deviceKey, "rig-2");
    assert.deepEqual(await s.acquire(acquireInput, pool), {
      ok: false,
      reason: "device_busy",
    });
  });
}

test("签发期间撤销准入时不发租约，重新准入后可再租", async () => {
  const registry = makeRegistry([]);
  registry.apply({ revision: 1, devices: [shared] });
  const s = store({ registry });
  const pending = s.acquire(acquireInput, [device]);
  registry.apply({ revision: 2, devices: [] });
  assert.deepEqual(await pending, { ok: false, reason: "not_whitelisted" });
  assert.deepEqual(s.list(), []);
  registry.apply({ revision: 3, devices: [shared] });
  assert.ok((await s.acquire(acquireInput, [device])).ok);
});

test("签发期间设备转入其他项目时拒绝租约，原签发预留可释放", async () => {
  const registry = makeRegistry([]);
  registry.apply({ revision: 1, devices: [shared] });
  const s = store({ registry });
  const pending = s.acquire(acquireInput, [device]);
  registry.apply({ revision: 2, devices: [{ ...shared, project_id: "other" }] });
  assert.deepEqual(await pending, { ok: false, reason: "not_whitelisted" });
  assert.deepEqual(s.list(), []);
  assert.ok((await s.acquire({ ...acquireInput, projectId: "other" }, [device])).ok);
});

test("未授权平台或同名设备传输类型不符时不发租约", async () => {
  const untrusted = makeRegistry([], false);
  untrusted.apply({ revision: 1, devices: [shared] });
  assert.equal(untrusted.mode(), "deny-all");
  const mismatched = makeRegistry([]);
  mismatched.apply({ revision: 1, devices: [{ ...shared, transport: "hdc" }] });
  for (const registry of [untrusted, mismatched]) {
    const result = await store({ registry }).acquire(acquireInput, [device]);
    assert.deepEqual(result, { ok: false, reason: "not_whitelisted" });
  }
});

test("ttl is bounded by the broker ceiling and expiry frees the device", async () => {
  let now = 1_000_000;
  const s = store({ now: () => now, ttlMaxSec: 120 });
  const granted = await s.acquire({ ...acquireInput, ttlSec: 86_400 }, [
    device,
  ]);
  assert.equal(granted.ok, true);
  if (!granted.ok) return;
  assert.equal((granted.lease.expiresAt - now) / 1000, 120);
  assert.equal(await s.session(granted.lease.token), granted.lease);

  now += 121_000;
  assert.equal(await s.session(granted.lease.token), null);
  // 过期由任何一次状态访问收敛：租约标记 expired，设备回到可用池。
  const expired = s.list()[0]!;
  assert.equal(expired.releaseReason, "expired");
  assert.equal(s.purgeExpired(), 0);
  assert.equal(
    (await s.acquire({ ...acquireInput, jobId: "job-3" }, [device])).ok,
    true,
  );
});

test("session resolves an active lease token and rejects a released one", async () => {
  const s = store();
  const granted = await s.acquire(acquireInput, [device]);
  assert.equal(granted.ok, true);
  if (!granted.ok) return;
  s.release(granted.lease.leaseId, "job_done");
  assert.equal(await s.session(granted.lease.token), null);
  assert.equal(await s.session("not-a-token"), null);
});

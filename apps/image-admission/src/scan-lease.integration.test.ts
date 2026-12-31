import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import postgres from "postgres";
import { reapExpiredScans, renewScan, settleScan, type ClaimedScan } from "./scan-lease.js";

const repo = new URL("../../../", import.meta.url);
const { unsettledScansSql, scanBlockMessage } = await import(new URL("deploy/platform-upgrade-maintenance-host.mjs", repo).href);
const expired = { code: "SCAN_LEASE_EXPIRED" };

test("#2049 准入实例与维护宿主共用 PostgreSQL 扫描租约", async (t) => {
  const url = process.env.TEST_DATABASE_URL?.trim();
  assert.ok(url, "必须提供隔离的 TEST_DATABASE_URL");
  const target = new URL(url);
  target.pathname = "/postgres";
  const admin = postgres(target.href, { max: 1 });
  const name = `scan_lease_${randomUUID().replaceAll("-", "")}`;
  t.after(() => admin.end());
  await admin`CREATE DATABASE ${admin(name)}`;
  target.pathname = `/${name}`;
  const db = postgres(target.href, { max: 1, onnotice: () => {} });
  const locks = postgres(target.href, { max: 1 });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = target.href;
  try {
    await db.unsafe(await readFile(new URL("database/schema.sql", repo), "utf8"));
    const worker = await import("./index.js");
    const claim = async () => {
      const row = await worker.claimScan();
      assert.ok(row);
      return row;
    };
    const heartbeat = (row: ClaimedScan) => db.begin(tx => renewScan(tx, row));
    const renewBehindLock = async (row: ClaimedScan) => {
      const { beat } = await locks.begin(async (lock) => {
        await lock`SELECT id FROM runtime_image_scans WHERE id = ${row.scan_id} FOR UPDATE`;
        const beat = heartbeat(row);
        const first = await Promise.race([beat.then(() => "续期"), lock`SELECT pg_sleep(0.2)`.then(() => "解锁")]);
        assert.equal(first, "解锁");
        return { beat };
      });
      await beat;
    };
    const counts = async () => {
      const [row] = await db.unsafe(unsettledScansSql);
      return JSON.parse(row.json_build_object);
    };
    const facts: Parameters<typeof worker.succeed>[1] = {
      resolvedRef: `127.0.0.1/fixture@sha256:${"a".repeat(64)}`, digest: `sha256:${"a".repeat(64)}`,
      platforms: ["linux/arm64"], normalizedTools: [], toolsManifestSha256: "a".repeat(64), sbom: {},
      signatureScan: { status: "verified", signature: {} }, sizeBytes: 42, restoreOfficialTrust: false,
      scanSummary: { contract: "passed", signature: "verified", malware: "clean", licenses: "captured-in-sbom",
        critical: 0, secrets: 0, setuid: [], worker_id: "fixture" },
    };
    try {
      await t.test("旧源库没有租约列时拒绝按年龄放行", async () => {
        await db.begin(async tx => {
          await tx`CREATE TEMP TABLE runtime_image_scans(status text, started_at timestamptz) ON COMMIT DROP`;
          await tx`INSERT INTO runtime_image_scans VALUES ('running', now() - interval '30 minutes')`;
          const [row] = await tx.unsafe(unsettledScansSql);
          assert.deepEqual(JSON.parse(row.json_build_object), { active: 1, stale: 0 });
        });
      });
      const [image] = await db`INSERT INTO runtime_images (image_key, name, publisher)
        VALUES ('scan-lease', '租约测试', 'local') RETURNING id`;
      const [version] = await db`INSERT INTO runtime_image_versions (runtime_image_id, version, image_ref, trust_status, promoted_at)
        VALUES (${image.id}, '1', '127.0.0.1/fixture:1', 'trusted', now()) RETURNING id`;
      await worker.queueContinuousRescans();
      const owner = await claim();
      const state = async () => (await db`SELECT s.status, s.lease_token, s.error, s.result_json, v.trust_status, v.digest,
        v.status_reason, s.lease_expires_at > now() AS live, s.heartbeat_at IS NOT NULL AS heartbeat
        FROM runtime_image_scans s JOIN runtime_image_versions v ON v.id = s.runtime_image_version_id
        WHERE s.id = ${owner.scan_id}`)[0];
      await t.test("领取后续期，已运行 15 分钟仍阻断排空，暂停只拦新领取", async () => {
        assert.equal(owner.id, version.id);
        assert.ok(owner.lease_token);
        const initial = await state();
        assert.equal(initial.status, "claimed");
        assert.equal(initial.live && initial.heartbeat, true);
        await db`UPDATE runtime_image_scans SET started_at = now() - interval '15 minutes',
          heartbeat_at = now() - interval '1 minute', lease_expires_at = now() + interval '10 seconds' WHERE id = ${owner.scan_id}`;
        await db`UPDATE global_settings SET claims_paused = true, claims_pause_reason = 'platform_upgrade',
          claims_paused_by = 'test', claims_paused_at = now() WHERE id = 'global'`;
        await assert.rejects(heartbeat({ ...owner, worker_id: "other" }), expired);
        await heartbeat(owner);
        assert.equal((await state()).status, "running");
        const [fresh] = await db`SELECT heartbeat_at > now() - interval '10 seconds' AS renewed,
          lease_expires_at > now() + interval '10 seconds' AS extended FROM runtime_image_scans WHERE id = ${owner.scan_id}`;
        assert.ok(fresh.renewed && fresh.extended);
        assert.match(scanBlockMessage(await counts()), /1 active, 0 stale/);
        const [queued] = await db`INSERT INTO runtime_image_scans (runtime_image_version_id) VALUES (${version.id}) RETURNING id`;
        assert.equal(await worker.claimScan(), null);
        await db`DELETE FROM runtime_image_scans WHERE id = ${queued.id}`;
        await db`UPDATE global_settings SET claims_paused = false, claims_pause_reason = NULL,
          claims_paused_by = NULL, claims_paused_at = NULL WHERE id = 'global'`;
        await worker.queueContinuousRescans();
        assert.equal(await worker.claimScan(), null);
      });
      await t.test("凭据删除检查短暂锁行时，心跳等待解锁再续期", async () => {
        await db`UPDATE runtime_image_scans SET lease_expires_at = now() + interval '10 seconds' WHERE id = ${owner.scan_id}`;
        await renewBehindLock(owner);
        const [fresh] = await db`SELECT lease_expires_at > now() + interval '10 seconds' AS extended
          FROM runtime_image_scans WHERE id = ${owner.scan_id}`;
        assert.ok(fresh.extended);
      });
      await t.test("等待凭据检查解锁时租约已过期，不得恢复心跳", async () => {
        await db`UPDATE runtime_image_scans SET lease_expires_at = clock_timestamp() + interval '100 milliseconds'
          WHERE id = ${owner.scan_id}`;
        await assert.rejects(renewBehindLock(owner), expired);
        assert.equal((await state()).live, false);
      });
      await t.test("过期后不能续期、成功写回或失败吊销；被接管后也不能覆盖新结果", async () => {
        await db`UPDATE runtime_image_scans SET lease_expires_at = now() WHERE id = ${owner.scan_id}`;
        assert.deepEqual(await counts(), { active: 0, stale: 1 });
        assert.equal(scanBlockMessage(await counts()), null);
        await assert.rejects(heartbeat(owner), expired);
        await assert.rejects(worker.succeed(owner, facts), expired);
        await assert.rejects(worker.fail(owner, new Error("旧实例失败")), expired);
        const [takeover] = await db`UPDATE runtime_image_scans SET lease_token = gen_random_uuid(),
          heartbeat_at = now(), lease_expires_at = now() + interval '1 minute' WHERE id = ${owner.scan_id} RETURNING lease_token`;
        await assert.rejects(worker.fail(owner, new Error("旧实例迟到")), expired);
        await assert.rejects(worker.succeed(owner, facts), expired);
        const before = await state();
        assert.equal(before.lease_token, takeover.lease_token);
        assert.equal(before.trust_status, "trusted");
        assert.equal(before.digest, null);
        const current = { ...owner, lease_token: takeover.lease_token };
        await worker.succeed(current, facts);
        const after = await state();
        assert.equal(after.status, "succeeded");
        assert.equal(after.lease_token, null);
        assert.equal(after.digest, facts.digest);
        await assert.rejects(worker.fail(current, new Error("重复结算")), expired);
        await assert.rejects(worker.fail(owner, new Error("旧实例迟到")), expired);
        assert.deepEqual(await state(), after);
      });
      await t.test("过期和缺失租约回收后可立即复扫，真正的失败仍退避", async () => {
        await db`UPDATE runtime_image_versions SET scanned_at = NULL WHERE id = ${version.id}`;
        await db`INSERT INTO runtime_image_scans (runtime_image_version_id, status, worker_id, started_at, lease_token, heartbeat_at, lease_expires_at)
          VALUES (${version.id}, 'claimed', 'old', now() - interval '1 day', NULL, NULL, NULL),
                 (${version.id}, 'running', 'old', now(), gen_random_uuid(), now(), now())`;
        await worker.queueContinuousRescans();
        const stale = await db`SELECT id FROM runtime_image_scans WHERE status = 'failed' AND error = 'SCAN_LEASE_EXPIRED'
          AND result_json->>'error_code' = 'SCAN_LEASE_EXPIRED' AND finished_at IS NOT NULL AND lease_token IS NULL`;
        assert.equal(stale.length, 2);
        const next = await claim();
        assert.notEqual(next.lease_token, owner.lease_token);
        assert.equal(next.id, version.id);
        assert.equal(await worker.claimScan(), null);
        await db`UPDATE runtime_image_scans SET status = 'failed', finished_at = now(), lease_token = NULL,
          heartbeat_at = NULL, lease_expires_at = NULL, error = '普通失败' WHERE id = ${next.scan_id}`;
        await worker.queueContinuousRescans();
        assert.equal(await worker.claimScan(), null);
      });
      await t.test("写版本时失去租约，整个事务回滚", async () => {
        await db`INSERT INTO runtime_image_scans (runtime_image_version_id) VALUES (${version.id})`;
        const next = await claim();
        await assert.rejects(db.begin(tx => settleScan(tx, next, { status: "failed", error: "迟到" }, async () => {
          await tx`UPDATE runtime_image_versions SET status_reason = '不应提交' WHERE id = ${version.id}`;
          await tx`UPDATE runtime_image_scans SET lease_expires_at = clock_timestamp() WHERE id = ${next.scan_id}`;
        })), expired);
        assert.equal((await state()).status_reason, null);
        await worker.fail(next, new Error("本次扫描失败"));
        assert.equal((await state()).trust_status, "revoked");
      });

      for (const other of [null, "queued", "running"]) {
        await t.test(`失租时${other ? `另有 ${other} 扫描仍保持扫描中` : "孤立版本退回隔离并保留原因"}`, async () => {
          const [pending] = await db`INSERT INTO runtime_image_versions (runtime_image_id, version, status_reason)
            VALUES (${image.id}, ${randomUUID()}, '等待重新准入') RETURNING id`;
          await db`INSERT INTO runtime_image_scans (runtime_image_version_id) VALUES (${pending.id})`;
          const row = await claim();
          assert.equal(row.id, pending.id);
          const readVersion = async () => (await db`SELECT trust_status, status_reason FROM runtime_image_versions WHERE id = ${row.id}`)[0];
          assert.equal((await readVersion()).trust_status, "scanning");
          await db`UPDATE runtime_image_scans SET lease_expires_at = now() WHERE id = ${row.scan_id}`;
          if (other === "queued") await db`INSERT INTO runtime_image_scans (runtime_image_version_id) VALUES (${row.id})`;
          if (other === "running") {
            await db`INSERT INTO runtime_image_scans (runtime_image_version_id, status, worker_id, lease_token, heartbeat_at, lease_expires_at)
              VALUES (${row.id}, 'running', 'peer', gen_random_uuid(), now(), now() + interval '1 minute')`;
          }
          await db.begin(reapExpiredScans);
          assert.deepEqual({ ...await readVersion() }, {
            trust_status: other ? "scanning" : "quarantined", status_reason: "等待重新准入",
          });
          const [old] = await db`SELECT status, error FROM runtime_image_scans WHERE id = ${row.scan_id}`;
          assert.deepEqual({ ...old }, { status: "failed", error: "SCAN_LEASE_EXPIRED" });
          await db`DELETE FROM runtime_image_versions WHERE id = ${row.id}`;
        });
      }

      await t.test("批量回收跳过被锁扫描，解锁后再回收，不改动已有信任决定", async () => {
        const versions = await db`INSERT INTO runtime_image_versions (runtime_image_id, version, trust_status)
          SELECT ${image.id}, decision, decision FROM unnest(ARRAY['trusted','revoked','rejected','disabled']) decision
          RETURNING id, trust_status`;
        const ids = versions.map(v => v.id);
        const [locked] = await db`INSERT INTO runtime_image_scans (runtime_image_version_id, status, started_at)
          SELECT id, 'running', now() - interval '1 day' FROM runtime_image_versions WHERE id = ANY(${ids}::uuid[]) RETURNING id`;
        await locks.begin(async (lock) => {
          await lock`SELECT id FROM runtime_image_scans WHERE id = ${locked.id} FOR UPDATE`;
          await db.begin(async (tx) => {
            await tx`SET LOCAL lock_timeout = '500ms'`;
            await reapExpiredScans(tx);
          });
          const pending = await db`SELECT id FROM runtime_image_scans WHERE runtime_image_version_id = ANY(${ids}::uuid[])
            AND status = 'running'`;
          assert.deepEqual(pending.map(s => s.id), [locked.id]);
        });
        await db.begin(reapExpiredScans);
        const failed = await db`SELECT id FROM runtime_image_scans WHERE runtime_image_version_id = ANY(${ids}::uuid[])
          AND status = 'failed' AND error = 'SCAN_LEASE_EXPIRED'`;
        assert.equal(failed.length, ids.length);
        const changed = await db`SELECT id FROM runtime_image_versions WHERE id = ANY(${ids}::uuid[]) AND trust_status <> version`;
        assert.equal(changed.length, 0);
      });
    } finally {
      await worker.shutdown();
    }
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    await locks.end();
    await db.end();
    await admin`DROP DATABASE ${admin(name)}`;
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import postgres from "postgres";

const base = process.env.TEST_DATABASE_URL;

test("迁移任务的并发认领、取消、原子提交与崩溃恢复", { skip: !base && "需要 TEST_DATABASE_URL" }, async t => {
  const admin = postgres(base!, { max: 1 });
  const db = "transfer_" + randomUUID().replaceAll("-", "");
  const dir = await mkdtemp(join(tmpdir(), "transfer-lease-"));
  await admin`CREATE DATABASE ${admin(db)}`;
  let closeTarget = async () => {};
  t.after(async () => {
    await closeTarget();
    await admin`DROP DATABASE ${admin(db)}`;
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  process.env.DATABASE_URL = new URL("/" + db, base).href;
  process.env.AGENT_MODE = "fake";
  const { sql, migrate } = await import("../db.js");
  const { default: Fastify } = await import("fastify");
  const { registerTransferRoutes } = await import("../domains/transfer/routes.js");
  const { applyPlatformImport, buildPlatformManifest, buildPlatformPreview, runPlatformExport } = await import("./platform.js");
  const { applyImport } = await import("./import.js");
  const { buildProjectManifest } = await import("./export.js");
  const { processExportRow, startTransferWorker } = await import("./worker.js");
  const { readImport, withExportLease, withImportLease } = await import("./lease.js");
  const { openDeepsonarPack, removeFileSafe, transferRoot, writeDeepsonarPack } = await import("./pack.js");
  const app = Fastify();
  app.addHook("onRequest", async req => {
    req.actor = { type: "internal", id: null, name: "迁移测试", projectId: null, scopes: ["admin"] };
  });
  registerTransferRoutes(app);
  await migrate();
  closeTarget = async () => {
    const exports = await sql`SELECT artifact_uri FROM data_exports`;
    for (const row of exports) await removeFileSafe(row.artifact_uri);
    await app.close();
    await sql.end();
  };

  await sql`CREATE FUNCTION reject_transfer_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '注入状态写入故障: %', NEW.status; END $$`;
  const [project] = await sql`INSERT INTO projects(name) VALUES ('迁移目标') RETURNING id`;
  const options = { preset: "custom", counts: {}, credentialsMode: "excluded", instanceId: "source" } as const;
  const packs = {
    project: buildProjectManifest({ ...options, projectId: project.id, projectName: "来源", modules: ["rules"] }),
    platform: buildPlatformManifest({ ...options, modules: ["global_rules"] }),
  };
  async function upload(scope: keyof typeof packs = "platform") {
    const file = join(dir, randomUUID() + ".deepsonarpack");
    const path = scope === "platform" ? "data/global-rules.json" : "data/rules.json";
    const { sha256 } = await writeDeepsonarPack([{ path, content: JSON.stringify({ rules: { probe: true } }) }], packs[scope], file);
    const [row] = await sql`INSERT INTO data_imports(scope,source_artifact_uri,source_sha256)
      VALUES (${scope},${file},${sha256}) RETURNING id`;
    return String(row.id);
  }
  async function enqueue() {
    const [row] = await sql`INSERT INTO data_exports(scope,preset,modules_json)
      VALUES ('platform','custom','["global_rules"]') RETURNING id`;
    return String(row.id);
  }
  async function waitFor(check: () => Promise<boolean>) {
    const deadline = Date.now() + 5000;
    while (!await check()) {
      assert.ok(Date.now() < deadline, "未观察到预期的数据库状态");
      await delay(10);
    }
  }
  // 用真实表锁停住读取或写入规则的执行者，不靠延时猜测取消时机。
  async function whileBlocked<T>(run: () => Promise<T>, inspect: () => Promise<void>, target: "global" | "project" = "global") {
    const lock = await sql.reserve();
    await lock`BEGIN`;
    if (target === "project") await lock`SELECT id FROM projects WHERE id=${project.id} FOR UPDATE`;
    else await lock`LOCK TABLE global_settings IN ACCESS EXCLUSIVE MODE`;
    const [holder] = await lock`SELECT pg_backend_pid() AS pid`;
    async function observe() {
      try {
        await waitFor(async () => (await sql`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND ${holder.pid}=ANY(pg_blocking_pids(pid))`).length > 0);
        await inspect();
      } finally {
        await lock`ROLLBACK`;
        lock.release();
      }
    }
    const [result, observation] = await Promise.allSettled([run(), observe()]);
    if (observation.status === "rejected") throw observation.reason;
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }
  const cancel = async (url: string) => {
    const res = await app.inject({ method: "POST", url: url + "/cancel" });
    assert.equal(res.statusCode, 200, res.payload);
  };

  const exportPlatform = (payload: object) => app.inject({ method: "POST", url: "/platform/exports", payload });

  await t.test("平台导出在入队和审计前拒绝整份非法请求", async () => {
    for (const [payload, rejected] of [
      [{ preset: "custom", modules: ["bogus"] }, ["bogus"]],
      [{ preset: "custom", modules: ["global_rules", "bad", "bogus", "bad"] }, ["bad", "bogus"]],
      [{ preset: "platform_full", modules: ["bad"] }, ["bad"]],
      [{ modules: ["bogus"] }, ["bogus"]],
      ...["constructor", "toString", "__proto__", "valueOf"].map(name => [{ preset: "custom", modules: [name] }, [name]] as const),
    ] as const) {
      const res = await exportPlatform(payload);
      assert.equal(res.statusCode, 400, res.payload);
      assert.equal(res.json().error_code, "UNKNOWN_EXPORT_MODULES");
      assert.deepEqual(res.json().rejected, rejected);
    }
    for (const modules of [undefined, [], null, "global_rules", [null], ["global_rules", 1]]) {
      const res = await exportPlatform({ preset: "custom", modules });
      assert.equal(res.statusCode, 400, res.payload);
      assert.equal(res.json().error_code, "invalid_payload");
    }
    assert.equal((await sql`SELECT id FROM data_exports WHERE scope='platform'`).length, 0);
    assert.equal((await sql`SELECT id FROM audit_logs WHERE action='export.platform_create'`).length, 0);
  });

  await t.test("自定义平台导出只打包所选模块，响应、入库、审计和下载清单一致", async () => {
    const res = await exportPlatform({ preset: "custom", modules: ["global_rules", "global_rules"] });
    assert.equal(res.statusCode, 201, res.payload);
    const { id, modules_json } = res.json();
    assert.deepEqual(modules_json, ["global_rules"]);
    await waitFor(async () => (await sql`SELECT id FROM data_exports WHERE id=${id} AND finished_at IS NOT NULL`).length > 0);
    const [row] = await sql`SELECT status, error, modules_json FROM data_exports WHERE id=${id}`;
    assert.equal(row.status, "succeeded", row.error);
    assert.deepEqual(row.modules_json, modules_json);
    const [audit] = await sql`SELECT after_json FROM audit_logs WHERE action='export.platform_create' AND resource_id=${id}`;
    assert.deepEqual(audit.after_json.modules, modules_json);
    const download = await app.inject({ method: "GET", url: `/exports/${id}/download` });
    assert.equal(download.statusCode, 200);
    const pack = await openDeepsonarPack(download.rawPayload);
    assert.deepEqual(pack.manifest.modules, modules_json);
    assert.equal(pack.manifest.secrets.mode, "excluded");
    assert.deepEqual([...pack.files.keys()].sort(), ["checksums.sha256", "data/global-rules.json", "data/platform.json", "manifest.json"]);
  });

  await t.test("后台拒绝已入队的空列表或非法模块，不生成数据包", async () => {
    for (const modules of [[], ["global_rules", "bogus"]]) {
      const [job] = await sql`INSERT INTO data_exports(scope,preset,modules_json)
        VALUES ('platform','custom',${sql.json(modules)}) RETURNING id`;
      await runPlatformExport(job.id);
      const [row] = await sql`SELECT status, artifact_uri FROM data_exports WHERE id=${job.id}`;
      assert.equal(row.status, "failed");
      assert.equal(row.artifact_uri, null);
    }
  });

  await t.test("平台导出只认领 pending，入口和轮询并发只发布一次", async () => {
    const id = await enqueue();
    await Promise.all([runPlatformExport(id), processExportRow(id, "platform")]);
    const [row] = await sql`SELECT * FROM data_exports WHERE id=${id}`;
    assert.equal(row.status, "succeeded", row.error);
    assert.equal(row.attempts, 1);
    assert.ok(row.artifact_uri);
    assert.equal(row.lease_expires_at, null);
    const busy = await enqueue();
    await sql`UPDATE data_exports SET status='collecting', attempts=1, lease_expires_at=now()+interval '1 minute' WHERE id=${busy}`;
    await runPlatformExport(busy);
    const [same] = await sql`SELECT attempts,status FROM data_exports WHERE id=${busy}`;
    assert.equal(same.attempts, 1);
    assert.equal(same.status, "collecting");
  });

  await t.test("并发平台应用仅一个成功；已完成、已取消和处理中均拒绝应用或预览", async () => {
    const id = await upload();
    await buildPlatformPreview(id);
    const results = await Promise.allSettled([applyPlatformImport(id), applyPlatformImport(id)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const [receipt] = await sql`SELECT * FROM data_imports WHERE id=${id}`;
    assert.equal(receipt.status, "succeeded");
    assert.equal(receipt.id_map_json.summary.global_rules, 1);
    assert.equal(receipt.lease_expires_at, null);
    for (const status of ["succeeded", "cancelled", "applying", "validating"]) {
      await sql`UPDATE data_imports SET status=${status} WHERE id=${id}`;
      await assert.rejects(applyPlatformImport(id), { code: "BAD_STATUS" });
      await assert.rejects(buildPlatformPreview(id), { code: "BAD_STATUS" });
      const [row] = await sql`SELECT status,attempts FROM data_imports WHERE id=${id}`;
      assert.equal(row.status, status);
      assert.equal(row.attempts, receipt.attempts);
    }
  });

  await t.test("平台导出在收集时续租；取消后不能打包或发布", async t => {
    const id = await enqueue();
    t.mock.timers.enable({ apis: ["setInterval"] });
    await whileBlocked(() => runPlatformExport(id), async () => {
      const [active] = await sql`SELECT status,lease_expires_at>clock_timestamp() AS live FROM data_exports WHERE id=${id}`;
      assert.equal(active.status, "collecting");
      assert.equal(active.live, true);
      await sql`UPDATE data_exports SET lease_expires_at=now()+interval '10 seconds' WHERE id=${id}`;
      t.mock.timers.tick(60_000);
      await waitFor(async () => (await sql`SELECT 1 FROM data_exports WHERE id=${id} AND lease_expires_at>now()+interval '10 seconds'`).length > 0);
      await cancel("/exports/" + id);
    });
    const [row] = await sql`SELECT * FROM data_exports WHERE id=${id}`;
    assert.equal(row.status, "cancelled");
    assert.equal(row.artifact_uri, null);
    assert.equal(row.lease_expires_at, null);
  });

  await t.test("失败回写再报错时，导出正常返回，导入仍抛出原始错误", async t => {
    const warnings = t.mock.method(console, "warn", () => {});
    const exportId = await enqueue();
    const row = await readImport(await upload(), "platform");
    const original = new Error("原始业务故障");
    const fail = async () => { throw original; };
    await sql`CREATE TRIGGER reject_failed BEFORE UPDATE ON data_exports
      FOR EACH ROW WHEN (NEW.status='failed') EXECUTE FUNCTION reject_transfer_update()`;
    await sql`CREATE TRIGGER reject_failed BEFORE UPDATE ON data_imports
      FOR EACH ROW WHEN (NEW.status='failed') EXECUTE FUNCTION reject_transfer_update()`;
    try {
      await assert.rejects(withImportLease(row, "merge_platform", fail), error => error === original);
      await withExportLease(exportId, "platform", fail);
      assert.equal(warnings.mock.callCount(), 2);
      assert.equal((await sql`SELECT status FROM data_imports WHERE id=${row.id}`)[0].status, "applying");
      assert.equal((await sql`SELECT status FROM data_exports WHERE id=${exportId}`)[0].status, "collecting");
    } finally {
      await sql`DROP TRIGGER reject_failed ON data_imports`;
      await sql`DROP TRIGGER reject_failed ON data_exports`;
    }
  });

  await t.test("两种即时导出认领失败只记录告警，不产生未处理的拒绝", async t => {
    const warnings = t.mock.method(console, "warn", () => {});
    await sql`CREATE TRIGGER reject_claim BEFORE UPDATE ON data_exports
      FOR EACH ROW WHEN (NEW.status='collecting') EXECUTE FUNCTION reject_transfer_update()`;
    try {
      for (const url of ["/platform/exports", `/projects/${project.id}/exports`]) {
        const res = await app.inject({ method: "POST", url, payload: {} });
        assert.equal(res.statusCode, 201, res.payload);
        const { id } = res.json();
        await waitFor(async () => warnings.mock.calls.some(call => call.arguments.join(" ").includes(id)));
        assert.equal((await sql`SELECT status FROM data_exports WHERE id=${id}`)[0].status, "pending");
        await cancel("/exports/" + id);
      }
    } finally {
      await sql`DROP TRIGGER reject_claim ON data_exports`;
    }
  });

  await t.test("发布回执回滚时删除已经写完的文件", async t => {
    const id = await enqueue();
    const path = join(transferRoot(), "exports", id + ".deepsonarpack");
    t.after(() => removeFileSafe(path));
    await sql`CREATE TRIGGER reject_publish BEFORE UPDATE ON data_exports
      FOR EACH ROW WHEN (NEW.status='succeeded') EXECUTE FUNCTION reject_transfer_update()`;
    try {
      await runPlatformExport(id);
      const [row] = await sql`SELECT status,error,artifact_uri FROM data_exports WHERE id=${id}`;
      assert.equal(row.status, "failed");
      assert.match(row.error, /注入状态写入故障: succeeded/);
      assert.equal(row.artifact_uri, null);
      await assert.rejects(fs.access(path), { code: "ENOENT" });
    } finally {
      await sql`DROP TRIGGER reject_publish ON data_exports`;
    }
  });

  await t.test("打包中取消后不发布文件，写盘中断也删除残片", async t => {
    const write = fs.writeFile;
    for (const failure of ["cancel", "cancel_and_fail", "partial"]) {
      const id = await enqueue();
      let outPath = "";
      fs.writeFile = async (file, data, options) => {
        outPath = String(file);
        if (failure !== "partial") await cancel("/exports/" + id);
        if (failure !== "cancel") {
          await write(file, "只写入了部分数据");
          throw Object.assign(new Error("注入文件写入故障"), { code: "ENOSPC" });
        }
        await write(file, data, options);
      };
      syncBuiltinESMExports();
      try {
        await runPlatformExport(id);
      } finally {
        fs.writeFile = write;
        syncBuiltinESMExports();
      }
      const [row] = await sql`SELECT * FROM data_exports WHERE id=${id}`;
      assert.ok(outPath);
      t.after(() => removeFileSafe(outPath));
      assert.equal(row.status, failure === "partial" ? "failed" : "cancelled");
      if (failure === "partial") assert.equal(row.error_code, "ENOSPC");
      assert.equal(row.artifact_uri, null);
      await assert.rejects(fs.access(outPath), { code: "ENOENT" });
    }
  });

  await t.test("平台导入在应用时续租；取消后回滚规则，失败处理不能覆盖取消", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    await sql`UPDATE global_settings SET rules_json='{}'`;
    const id = await upload();
    await whileBlocked(() => assert.rejects(applyPlatformImport(id), { code: "BAD_STATUS" }), async () => {
      const [row] = await sql`SELECT lease_expires_at>now() AS live FROM data_imports WHERE id=${id}`;
      assert.equal(row.live, true);
      await sql`UPDATE data_imports SET lease_expires_at=now()+interval '10 seconds' WHERE id=${id}`;
      t.mock.timers.tick(60_000);
      await waitFor(async () => (await sql`SELECT 1 FROM data_imports WHERE id=${id} AND lease_expires_at>now()+interval '10 seconds'`).length > 0);
      await cancel("/imports/" + id);
    });
    const [row] = await sql`SELECT * FROM data_imports WHERE id=${id}`;
    assert.equal(row.status, "cancelled");
    assert.equal(row.lease_expires_at, null);
    assert.deepEqual((await sql`SELECT rules_json FROM global_settings`)[0].rules_json, {});
  });

  await t.test("项目配置正在合并时取消，项目配置和成功回执都不提交", async () => {
    const id = await upload("project");
    const merge = () => applyImport(id, { mode: "merge_configuration", target_project_id: project.id }, false);
    await whileBlocked(() => assert.rejects(merge(), { code: "BAD_STATUS" }), async () => {
      assert.equal((await sql`SELECT status FROM data_imports WHERE id=${id}`)[0].status, "applying");
      await cancel("/imports/" + id);
    }, "project");
    const [row] = await sql`SELECT * FROM data_imports WHERE id=${id}`;
    assert.equal(row.status, "cancelled");
    assert.equal(row.lease_expires_at, null);
    assert.equal(row.id_map_json, null);
    assert.deepEqual((await sql`SELECT config_json FROM projects WHERE id=${project.id}`)[0].config_json, {});
  });

  await t.test("写成功回执时抛错，两类合并都回滚；显式重试可以一并提交", async () => {
    const platformId = await upload();
    const projectId = await upload("project");
    const merge = () => applyImport(projectId, { mode: "merge_configuration", target_project_id: project.id }, false);
    await sql`UPDATE global_settings SET rules_json='{}'`;
    await sql`CREATE TRIGGER reject_receipt BEFORE UPDATE OF status ON data_imports
      FOR EACH ROW WHEN (NEW.status='succeeded') EXECUTE FUNCTION reject_transfer_update()`;
    try {
      await assert.rejects(merge(), /注入状态写入故障: succeeded/);
      await assert.rejects(applyPlatformImport(platformId), /注入状态写入故障: succeeded/);
      assert.deepEqual((await sql`SELECT rules_json FROM global_settings`)[0].rules_json, {});
      assert.deepEqual((await sql`SELECT config_json FROM projects WHERE id=${project.id}`)[0].config_json, {});
      const failed = await sql`SELECT id FROM data_imports WHERE id IN (${platformId},${projectId}) AND status='failed' AND lease_expires_at IS NULL`;
      assert.equal(failed.length, 2);
    } finally {
      await sql`DROP TRIGGER reject_receipt ON data_imports`;
    }
    await merge();
    await applyPlatformImport(platformId);
    assert.equal((await sql`SELECT rules_json FROM global_settings`)[0].rules_json.probe, true);
    assert.equal((await sql`SELECT config_json FROM projects WHERE id=${project.id}`)[0].config_json.rules.probe, true);
    for (const id of [projectId, platformId]) {
      const res = await app.inject({ method: "POST", url: `/imports/${id}/cancel` });
      assert.equal(res.statusCode, 409, res.payload);
    }
    const done = await sql`SELECT id FROM data_imports WHERE id IN (${platformId},${projectId}) AND status='succeeded' AND lease_expires_at IS NULL`;
    assert.equal(done.length, 2);
  });

  await t.test("后台先认领慢导出，再到期的预览也在导出返回前被回收", async t => {
    const slow = await enqueue();
    const preview = await upload();
    const oldImport = await upload(), oldExport = await enqueue();
    await sql`UPDATE data_imports SET status='applying', lease_expires_at=null WHERE id=${oldImport}`;
    await sql`UPDATE data_exports SET status='packaging', lease_expires_at=null WHERE id=${oldExport}`;
    await sql`UPDATE data_imports SET status='validating', lease_expires_at=now()+interval '1 minute' WHERE id=${preview}`;
    await whileBlocked(async () => { t.after(startTransferWorker()); }, async () => {
      // 首轮回收完成后再使预览到期，必须由下一轮处理。
      await waitFor(async () => (await sql`SELECT 1 FROM data_imports WHERE id=${oldImport}
        AND status='failed' AND error_code='LEASE_EXPIRED'`).length > 0);
      const [old] = await sql`SELECT * FROM data_exports WHERE id=${oldExport}`;
      assert.equal(old.status, "failed");
      assert.equal(old.error_code, "LEASE_EXPIRED");
      assert.equal(old.lease_expires_at, null);
      const changed = await sql`UPDATE data_imports SET lease_expires_at=now()-interval '1 second'
        WHERE id=${preview} AND status='validating'`;
      assert.equal(changed.count, 1);
      await waitFor(async () => (await sql`SELECT 1 FROM data_imports WHERE id=${preview} AND status='failed'
        AND error_code='LEASE_EXPIRED' AND lease_expires_at IS NULL`).length > 0);
      const [active] = await sql`SELECT status,attempts,lease_expires_at>now() AS live FROM data_exports WHERE id=${slow}`;
      assert.equal(active.status, "collecting");
      assert.equal(active.attempts, 1);
      assert.equal(active.live, true);
    });
    await waitFor(async () => (await sql`SELECT 1 FROM data_exports WHERE id=${slow} AND status='succeeded'`).length > 0);
  });

  await t.test("后台只回收过期任务，旧执行者不能写入重试中的同一导入", async () => {
    const id = await upload();
    const collecting = await enqueue(), packaging = await enqueue(), live = await enqueue();
    await sql`UPDATE data_exports SET status='collecting',lease_expires_at=now()-interval '1 second' WHERE id=${collecting}`;
    await sql`UPDATE data_exports SET status='packaging',lease_expires_at=now()-interval '1 second' WHERE id=${packaging}`;
    await sql`UPDATE data_exports SET status='packaging',lease_expires_at=now()+interval '1 minute' WHERE id=${live}`;
    await whileBlocked(() => assert.rejects(applyPlatformImport(id), { code: "BAD_STATUS" }), async () => {
      await sql`UPDATE data_imports SET lease_expires_at=now()-interval '1 second' WHERE id=${id}`;
      const stop = startTransferWorker();
      try {
        await waitFor(async () => (await sql`SELECT 1 FROM data_imports WHERE id=${id} AND status='failed'
          AND error_code='LEASE_EXPIRED' AND lease_expires_at IS NULL AND finished_at IS NOT NULL`).length > 0);
        const expired = await sql`SELECT id FROM data_exports WHERE id IN (${collecting},${packaging})
          AND status='failed' AND lease_expires_at IS NULL AND finished_at IS NOT NULL`;
        assert.equal(expired.length, 2);
        assert.equal((await sql`SELECT status FROM data_exports WHERE id=${live}`)[0].status, "packaging");
        await sql`UPDATE data_imports SET status='applying',attempts=attempts+1,lease_expires_at=now()+interval '1 minute' WHERE id=${id}`;
      } finally {
        stop();
      }
    });
    const [row] = await sql`SELECT * FROM data_imports WHERE id=${id}`;
    assert.equal(row.status, "applying");
    assert.equal(row.attempts, 2);
  });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assertSharedAssetManifestPaths } from "@deepsonar/runtime-sandbox";
import postgres, { type ISql } from "postgres";

const base = process.env.TEST_DATABASE_URL;
test("#2043 创建和恢复共用活跃资产的路径命名空间", { skip: !base && "需要 TEST_DATABASE_URL" }, async t => {
  const admin = postgres(base!, { max: 1 });
  const db = `asset_paths_${randomUUID().replaceAll("-", "")}`;
  const dir = await mkdtemp(join(tmpdir(), "asset-paths-"));
  const url = new URL(base!);
  url.pathname = `/${db}`;
  await admin`CREATE DATABASE ${admin(db)}`;
  const secret = randomUUID();
  Object.assign(process.env, {
    DATABASE_URL: url.href, AGENT_MODE: "fake", BLOB_DIR: dir, BLOB_STORE: "fs",
    DEEPSONAR_AUTH_REQUIRED: "true", DEEPSONAR_ADMIN_TOKEN: secret,
  });
  const { sql, migrate } = await import("./db.js");
  const { default: Fastify } = await import("fastify");
  const { authHook, generateToken } = await import("./auth.js");
  const { registerSharedAssetRoutes } = await import("./domains/shared-assets/routes.js");
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await sql.end({ timeout: 5 });
    await admin`DROP DATABASE ${admin(db)}`;
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate();
  app.addHook("onRequest", authHook);
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, data, done) => done(null, data));
  registerSharedAssetRoutes(app);
  await app.ready();

  const headers = { authorization: `Bearer ${secret}` };
  const restore = async (id: string, auth = headers) => app.inject({ method: "POST", url: `/shared-assets/${id}/restore`, headers: auth });
  function directory(url: string) {
    const upload = async (key: string, auth = headers) => app.inject({
      method: "POST", url, payload: Buffer.from(key),
      headers: { ...auth, "content-type": "application/octet-stream", "x-asset-key": encodeURIComponent(key), "x-asset-key-encoding": "percent" },
    });
    async function publish(key: string) {
      const res = await upload(key);
      assert.equal(res.statusCode, 201, res.payload);
      return String(res.json().id);
    }
    async function archive(key: string) {
      const asset = await publish(key);
      const res = await app.inject({ method: "POST", url: `/shared-assets/${asset}/archive`, headers });
      assert.equal(res.statusCode, 200, res.payload);
      return asset;
    }
    return { upload, publish, archive };
  }

  async function project(id: string = randomUUID()) {
    await sql`INSERT INTO projects (id, name) VALUES (${id}, ${id})`;
    async function active(...expected: string[]) {
      const rows = await sql`SELECT logical_key FROM shared_assets WHERE scope_type='project' AND project_id=${id} AND status='active'`;
      const keys = rows.map(row => String(row.logical_key));
      assertSharedAssetManifestPaths(keys.map(key => `project/${key}`));
      assert.deepEqual(keys.sort(), expected.sort());
    }
    return { id, ...directory(`/projects/${id}/shared-assets`), active };
  }

  for (const [parent, child] of [["a/b.json", "a/b.json/c.csv"], ["a/🔥", "a/🔥/b.txt"], ["a/𠮷", "a/𠮷/c.txt"]] as const) {
    for (const [key, conflict, direction] of [[parent, child, "descendant"], [child, parent, "ancestor"]] as const) {
      await t.test(`恢复 ${key} 拒绝与 ${conflict} 共存`, async () => {
        const p = await project();
        const asset = await p.archive(key);
        await p.publish(conflict);
        const res = await restore(asset);
        assert.equal(res.statusCode, 409, res.payload);
        assert.deepEqual(res.json(), { error: "asset_restore_key_conflict", conflict_key: conflict, conflict_direction: direction });
        await p.active(conflict);
        const [row] = await sql`SELECT status, restored_at FROM shared_assets WHERE id=${asset}`;
        assert.equal(row.status, "archived");
        assert.equal(row.restored_at, null);
        assert.equal((await sql`SELECT 1 FROM audit_logs WHERE resource_id=${asset} AND action='shared_asset.restore'`).length, 0);
      });
      await t.test(`创建 ${key} 拒绝与 ${conflict} 共存`, async () => {
        const p = await project();
        await p.publish(conflict);
        const res = await p.upload(key);
        assert.equal(res.statusCode, 409, res.payload);
        assert.match(res.json().error, /^shared_asset_path_conflict:/);
        assert.ok(res.json().error.includes(conflict));
        assert.equal(res.json().conflict_key, conflict);
        assert.equal(res.json().conflict_direction, direction);
        await p.active(conflict);
      });
    }
    await t.test(`${parent} 与相似前缀的兄弟路径可以创建和恢复`, async () => {
      const p = await project();
      const sibling = `${parent}2/b.txt`;
      await p.publish(sibling);
      const asset = await p.archive(parent);
      const res = await restore(asset);
      assert.equal(res.statusCode, 200, res.payload);
      await p.active(parent, sibling);
    });
  }

  await t.test("跨项目、只读请求拒绝恢复，只有写权限时不返回冲突键", async () => {
    const p = await project();
    const asset = await p.archive("a/b.json");
    await p.publish("a/b.json/c.csv");
    for (const [owner, scopes, status] of [
      [(await project()).id, ["assets:read", "assets:write"], 403],
      [p.id, ["assets:read"], 403], [p.id, ["assets:write"], 409],
    ] as const) {
      const token = generateToken();
      await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
        VALUES (${randomUUID()},${owner},${token.prefix},${token.hash},${[...scopes]})`;
      const auth = { authorization: `Bearer ${token.plaintext}` };
      const res = await restore(asset, auth);
      assert.equal(res.statusCode, status, res.payload);
      if (status === 409) {
        assert.deepEqual(res.json(), { error: "asset_restore_key_conflict" });
        const upload = await p.upload("a/b.json", auth);
        assert.equal(upload.statusCode, 409);
        assert.deepEqual(upload.json(), { error: "shared_asset_path_conflict" });
      }
      assert.doesNotMatch(res.payload, /c\.csv|conflict_key|blob_uri|stack/);
    }
    await p.active("a/b.json/c.csv");
  });

  await t.test("平台、项目和不同 Finding 独立检查路径，恢复不覆盖同名文件", async () => {
    const p = await project();
    const job = randomUUID(), finding = randomUUID(), other = randomUUID();
    await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json)
      VALUES (${job},${p.id},'audit','succeeded',${sql.json({})})`;
    await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title) VALUES
      (${finding},${p.id},${job},'a','甲'), (${other},${p.id},${job},'b','乙')`;
    const key = "资料/🔥";
    const archived = await p.archive(key);
    for (const scope of ["platform", `findings/${finding}`, `findings/${other}`]) {
      const dir = directory(`/${scope}/shared-assets`);
      const asset = await dir.archive(key);
      await dir.publish(`${key}/b.txt`);
      const conflict = await restore(asset);
      assert.equal(conflict.statusCode, 409, conflict.payload);
      assert.equal(conflict.json().conflict_key, `${key}/b.txt`);
    }
    const ok = await restore(archived);
    assert.equal(ok.statusCode, 200, ok.payload);
    const copy = await p.archive("同名");
    await p.publish("同名");
    const exact = await restore(copy);
    assert.equal(exact.statusCode, 409);
    assert.deepEqual(exact.json(), { error: "asset_restore_key_conflict" });
    await p.active(key, "同名");
  });

  // 第一笔写入停在提交前的审计；第二笔必须等它的作用域锁，不能也到达审计。
  async function waitingWriter(tx: ISql, first = 0) {
    for (let n = 0; n < 200; n++) {
      const [wait] = await tx`SELECT pid, locktype FROM pg_locks WHERE NOT granted AND pid <> ${first}
        AND (locktype='advisory' OR relation='audit_logs'::regclass)
        AND (pg_backend_pid()=ANY(pg_blocking_pids(pid)) OR ${first}=ANY(pg_blocking_pids(pid)))`;
      if (wait) return wait;
      await delay(10);
    }
    assert.fail("未观察到并发写入等待锁");
  }
  for (const [archived, fresh] of [["a/b.json", "a/b.json/c.csv"], ["a/b.json/c.csv", "a/b.json"]] as const) {
    for (const createFirst of [true, false]) await t.test(`并发创建 ${fresh} 和恢复 ${archived}，${createFirst ? "创建" : "恢复"}先提交`, async () => {
      // PostgreSQL 返回小写 UUID；请求中等价的大写 UUID 也必须争用同一把锁。
      const p = await project(createFirst ? randomUUID().toUpperCase() : randomUUID());
      const asset = await p.archive(archived);
      const { first, second, lock } = await sql.begin(async tx => {
        await tx`LOCK TABLE audit_logs IN SHARE MODE`;
        const first = createFirst ? p.upload(fresh) : restore(asset);
        const { pid } = await waitingWriter(tx);
        const second = createFirst ? restore(asset) : p.upload(fresh);
        const { locktype } = await waitingWriter(tx, pid);
        return { first, second, lock: locktype };
      });
      const [winner, loser] = await Promise.all([first, second]);
      assert.equal(winner.statusCode, createFirst ? 201 : 200, winner.payload);
      assert.equal(loser.statusCode, 409, loser.payload);
      assert.equal(loser.json().conflict_key, createFirst ? fresh : archived);
      assert.equal(lock, "advisory");
      await p.active(createFirst ? fresh : archived);
    });
  }
});

// #1314：把「建单侧可能持有 global_settings 的共享锁」与「fake 模式绕过」分开验证。
// ① 建单快照解析走 readRuntimeRegistryChannel(share) → 对 global_settings 取 FOR SHARE；
//    另一连接的同表 FOR UPDATE（扫描游标写入走的就是这类写锁）必须等待，这对锁才可能成环。
// ② fake 模式直接返回快照、完全不查库，因此只测 fake 创建的用例看不到这对锁。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withKnowledgeDatabase } from "./domains/project-knowledge/test-support.js";
import type { sql } from "./db.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
// withKnowledgeDatabase 不设置 AGENT_MODE，配置默认是 real；这里必须在导入前显式设 fake。
process.env.AGENT_MODE = "fake";

test("#1314 单行共享锁与写锁互斥（只证明锁对存在，不证明真实 resolver 取锁）",
  { skip: !databaseUrl, timeout: 60_000 }, async () => {
    await withKnowledgeDatabase(async (db) => {
      // SAFETY: withKnowledgeDatabase 的句柄与 db.js 的 sql 标签接口一致，仅用于本用例的连接操作。
      const pg = db as unknown as typeof sql;
      // 合法通道只有 github/dockerhub/aliyun-acr（schema CHECK），'stable' 会触发 23514。
      await pg`UPDATE global_settings SET runtime_registry_channel = 'github' WHERE id = 'global'`;
      const holder = await pg.reserve();
      const probe = await pg.reserve();
      try {
        await holder.unsafe("BEGIN");
        // 建单路径（resolveRuntimeImageForJob → readRuntimeRegistryChannel）取的就是这条共享锁。
        await holder`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR SHARE`;
        await probe.unsafe("BEGIN");
        await probe.unsafe("SET LOCAL lock_timeout = '500ms'");
        await assert.rejects(
          () => probe`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR UPDATE`,
          (error: unknown) => /lock timeout|canceling statement due to lock timeout/u.test(String((error as Error).message))
            || String((error as { code?: unknown }).code ?? "") === "55P03",
          "共享锁必须让另一连接的写锁等待，否则建单侧与游标写入不可能成环",
        );
      } finally {
        await holder.unsafe("ROLLBACK").catch(() => undefined);
        await probe.unsafe("ROLLBACK").catch(() => undefined);
        holder.release();
        probe.release();
      }
    });
  });

test("#1314 fake 模式的镜像解析完全不触库（因此看不到该锁）",
  { skip: !databaseUrl, timeout: 30_000 }, async () => {
    await withKnowledgeDatabase(async () => {
      const { resolveRuntimeImageForJob, defaultRuntimeImageKey } = await import("./runtime-images.js");
      let touched: string | null = null;
      // SAFETY: 替身只在断言「是否查库」时使用，任何真实查询都会立刻抛错。
      const stub = ((strings: TemplateStringsArray) => {
        touched = strings.join("?");
        throw new Error("fake 模式不应查询数据库");
      }) as unknown as typeof sql;
      const snapshot = await resolveRuntimeImageForJob(
        stub, randomUUID(), "audit", defaultRuntimeImageKey("audit"),
      );
      assert.equal(touched, null, "fake 模式不得读取 global_settings（否则会取共享锁）");
      assert.equal(typeof snapshot.image_key, "string");
    });
  });

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { OpenSandboxRunner } from "@deepsonar/runtime-sandbox";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import type { TransactionSql } from "postgres";
import { issueWsTicket } from "../../ws-tickets.js";
import { withKnowledgeDatabase } from "../project-knowledge/test-support.js";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test("/terminal-ws 审计与终端回收", { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 }, async t => {
  await withKnowledgeDatabase(async db => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${db.options.database}`;
    process.env.DATABASE_URL = url.toString();
    // 让测试的后续查询排在路由查询之后，避免靠延时猜测断连时序。
    process.env.DEEPSONAR_DB_POOL_MAX = "1";
    process.env.AGENT_MODE = "fake";
    process.env.DEEPSONAR_AUTH_REQUIRED = "true";
    const [{ sql }, { authHook }, { runner }, { registerStreamRoutes }] = await Promise.all([
      import("../../db.js"), import("../../auth.js"), import("../../runtime.js"), import("./routes.js"),
    ]);
    const app = Fastify();
    await app.register(websocket);
    app.addHook("onRequest", authHook);
    registerStreamRoutes(app);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const projectId = randomUUID();
    const actor = { type: "user" as const, id: randomUUID(), name: "终端操作员", projectId, scopes: ["jobs:control"] };
    await db`INSERT INTO projects(id, name) VALUES(${projectId}, '终端审计')`;

    async function fixture(ctx: TestContext, resize = async () => {}) {
      const jobId = randomUUID();
      await db`INSERT INTO jobs(id, project_id, type, status, sandbox_id, agent_snapshot_json)
        VALUES(${jobId}, ${projectId}, 'audit', 'running', ${jobId},
          ${db.json({ agent_runtime: { capabilities: { interactiveTerminal: true } } })})`;
      // 保留真实的会话登记、并发上限和释放逻辑，只替换容器连接。
      const killed = ctx.mock.fn();
      const sandbox = new OpenSandboxRunner({
        create: async () => { throw new Error("不应新建沙箱"); },
        list: async () => [],
        connect: async id => ({
          id, getState: async () => "Running", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          readFile: async () => Buffer.alloc(0), writeFile: async () => {}, kill: async () => {}, close: async () => {},
          runAsync: async () => {
            const stopped = barrier();
            return {
              id: randomUUID(), resize, write: async () => {}, closeStdin: async () => {},
              kill: async () => { killed(); stopped.release(); },
              async *[Symbol.asyncIterator]() { await stopped.promise; },
            };
          },
        }),
      });
      const openTerminal = ctx.mock.method(runner, "openTerminal", sandbox.openTerminal.bind(sandbox));
      const connect = () => {
        const { ticket } = issueWsTicket(jobId, actor, "terminal");
        return new WebSocket(`${address.replace(/^http/, "ws")}/terminal-ws?job_id=${jobId}&ticket=${ticket}`);
      };
      const disconnectWhileBlocked = async (tx: TransactionSql) => {
        const socket = connect();
        await once(socket, "open");
        await ctx.waitFor(async () => {
          const [waiting] = await tx`SELECT 1 FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          assert.ok(waiting);
        }, { timeout: 5000 });
        socket.close();
        await once(socket, "close");
      };
      const auditRows = () => db`SELECT actor_type, actor_id, project_id, action, result, error_code,
          after_json->>'session_id' AS session_id, after_json->>'close_reason' AS reason
        FROM audit_logs WHERE resource_id=${jobId} ORDER BY id`;
      const identity = { actor_type: actor.type, actor_id: actor.name, project_id: projectId };
      const assertClosed = async (reason: string) => {
        const rows = await ctx.waitFor(async () => {
          const logs = await auditRows();
          assert.equal(logs.length, 2);
          return logs;
        }, { timeout: 5000 });
        const session_id = rows[0].session_id;
        assert.ok(session_id);
        assert.deepEqual([...rows], [
          { ...identity, action: "terminal.open", result: "ok", error_code: null, session_id, reason: null },
          { ...identity, action: "terminal.close", result: "ok", error_code: null, session_id, reason },
        ]);
        assert.equal(killed.mock.callCount(), 1);
      };
      const open = () => sandbox.openTerminal({ sandboxId: jobId }, { cols: 80, rows: 24 });
      return { connect, disconnectWhileBlocked, auditRows, identity, assertClosed, open, openTerminal, killed };
    }

    try {
      await t.test("有效票据打开和关闭终端，审计保留操作者和项目", async ctx => {
        const f = await fixture(ctx);
        const socket = f.connect();
        const [frame] = await once(socket, "message");
        assert.equal(JSON.parse(frame.data).type, "ready");
        socket.send(JSON.stringify({ type: "close" }));
        await once(socket, "close");
        await f.assertClosed("client_close");
      });

      await t.test("打开失败时只记录一次真实主体的失败审计", async ctx => {
        const f = await fixture(ctx);
        const sessions = await Promise.all(Array.from({ length: 4 }, f.open));
        ctx.after(() => Promise.all(sessions.map(session => session.close())));
        const socket = f.connect();
        const [event] = await once(socket, "close");
        assert.equal(event.code, 4411);
        assert.deepEqual([...await f.auditRows()], [{
          ...f.identity, action: "terminal.open", result: "error", error_code: "TERMINAL_SESSION_LIMIT",
          session_id: null, reason: null,
        }]);
      });

      await t.test("查库时断连，停止探测和打开终端", async ctx => {
        const f = await fixture(ctx);
        const probe = ctx.mock.method(runner, "isAlive");
        await db.begin(async tx => {
          await tx`LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE`;
          await f.disconnectWhileBlocked(tx);
        });
        await sql`SELECT 1`;
        assert.equal(probe.mock.callCount(), 0);
        assert.equal(f.openTerminal.mock.callCount(), 0);
      });

      await t.test("存活探针等待时断连，探测成功也不再打开终端", async ctx => {
        const f = await fixture(ctx);
        const probing = barrier(), resume = barrier();
        ctx.mock.method(runner, "isAlive", async () => { probing.release(); await resume.promise; return true; });
        const socket = f.connect();
        await Promise.all([once(socket, "open"), probing.promise]);
        socket.close();
        await once(socket, "close");
        resume.release();
        await sql`SELECT 1`;
        assert.equal(f.openTerminal.mock.callCount(), 0);
      });

      await t.test("打开中断连，迟到的 PTY 立即关闭，四个槽位全部可用", async ctx => {
        const resizing = barrier(), resume = barrier();
        const f = await fixture(ctx, async () => { resizing.release(); await resume.promise; });
        const socket = f.connect();
        await Promise.all([once(socket, "open"), resizing.promise]);
        socket.close();
        await once(socket, "close");
        resume.release();
        await f.assertClosed("client_disconnect");
        const sessions = await Promise.all(Array.from({ length: 4 }, f.open));
        await Promise.all(sessions.map(session => session.close()));
      });

      await t.test("打开审计等待写入时断连，无需等数据库解锁即可回收 PTY", async ctx => {
        const f = await fixture(ctx);
        await db.begin(async tx => {
          await tx`LOCK TABLE audit_logs IN SHARE MODE`;
          await f.disconnectWhileBlocked(tx);
          await ctx.waitFor(() => assert.equal(f.killed.mock.callCount(), 1), { timeout: 5000 });
        });
        await f.assertClosed("client_disconnect");
      });
    } finally {
      await app.close();
      await sql.end({ timeout: 5 });
    }
  });
});

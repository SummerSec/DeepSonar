import assert from "node:assert/strict";
import Fastify from "fastify";

const [mode, jobId] = process.argv.slice(2);
assert.ok(process.send && process.connected && ["gateway", "executor", "restart"].includes(mode));
assert.equal(process.env.AGENT_MODE, "fake");
const target = new URL(process.env.DATABASE_URL ?? "");
assert.equal(target.hostname, "127.0.0.1");
assert.match(target.pathname, /^\/reliability_[0-9a-f]{32}$/);
assert.equal(target.search, "");

const { sql } = await import("./db.js");
const { registerGateway } = await import("./gateway.js");
const { registerPlatformControlRoutes, registerRuntimeHandler } = await import("./domains/platform-api/index.js");
const { dispatchOnce, drainInFlight } = await import("./dispatcher.js");
const app = Fastify();
registerGateway(app);
registerPlatformControlRoutes(app);
if (mode === "gateway") {
  registerRuntimeHandler(jobId, context => context.completionPhase === "prepare" ? { completion_prepared: true } : {}, ["mark_job_done"]);
}
const address = await app.listen({ host: "127.0.0.1", port: 0 });
process.once("disconnect", async () => {
  app.server.closeAllConnections();
  await app.close();
  // dispatchOnce 不等待知识调度，关闭连接池前等本轮后台查询结束。
  const { requestKnowledgeAdvance } = await import("./dispatcher-knowledge-gate.js");
  await requestKnowledgeAdvance(() => false, async () => (await import("./project-knowledge-scheduler.js")).projectKnowledgeScheduler);
  await sql.end({ timeout: 5 });
});

// 生产中调度和执行同进程。执行故障用真实 dispatchOnce 驱动内置合成执行器。
if (mode === "restart") {
  const { reconcileOnBoot } = await import("./reconcile.js");
  await reconcileOnBoot();
  await reconcileOnBoot(); // 已结算的中断不能再次重排或推进画布。
}
const claimed = await dispatchOnce();
if (mode === "restart") await drainInFlight();
const { readHistoricalRequestBudget } = await import("./gateway-request-budget.js");
const budget = await readHistoricalRequestBudget(sql, jobId, "main");
process.send({ pid: process.pid, address, claimed, budget });

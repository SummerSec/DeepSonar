import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { createPlatformMaintenanceGate, registerPlatformMaintenanceGuard } from "./platform-maintenance.js";
import { registerRoutes } from "./routes.js";

// Use the integration suite's isolated database and real routes. Only the
// upgrade state and outstanding warmup are simulated. No dispatcher is started.
export async function startupConsoleFixture() {
  const app = Fastify();
  const identity = { generation: "restarted", version: "fixture" };
  const gate = createPlatformMaintenanceGate({
    identity,
    readState: async () => ({ phase: "active", generation: identity.generation, target_version: identity.version,
      runtime_role: "fixture", current_role: "fixture" }),
    start: () => { throw new Error("unexpected service startup"); },
  });
  await gate.refresh();
  gate.enableWarmupConsole();
  registerPlatformMaintenanceGuard(app, gate, identity.version);
  await app.register(websocket);
  registerRoutes(app);
  app.addHook("onClose", async () => gate.close());
  await app.ready();
  return app;
}

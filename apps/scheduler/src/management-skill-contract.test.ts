import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { FindingProtocolConfig } from "@deepsonar/shared-types";
import { RoleConfigPutBody } from "./role-config-schema.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const cli = fileURLToPath(new URL("../../../skills/deepsonar-management/scripts/deepsonar-api.py", import.meta.url));

type Request = { method: string | undefined; path: string | undefined; body: unknown };

async function mockApi(t: TestContext) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : null;
      requests.push({ method: req.method, path: req.url, body });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && /^\/role-configs\/[^/]+\/(acknowledge-builtin|reset-instructions)$/.test(req.url ?? "")) {
        res.end(JSON.stringify({ ok: true, path: req.url }));
      } else if (req.method === "PUT" && /^\/role-configs\/global\/[^/]+$/.test(req.url ?? "")) {
        const parsed = RoleConfigPutBody.parse(body);
        res.end(JSON.stringify(parsed));
      } else if (req.method === "PATCH" && req.url === "/projects/project-id/settings") {
        if (body.finding_protocol) FindingProtocolConfig.parse(body.finding_protocol);
        res.end(JSON.stringify(body));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "unexpected fixture request" }));
      }
    } catch (error) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const run = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile("python3", [cli, ...args], {
      cwd: root, timeout: 15_000,
      env: { ...process.env, DEEPSONAR_BASE_URL: url, DEEPSONAR_API_TOKEN: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
  return { requests, run };
}

test("role-configs acknowledge-builtin and reset-instructions hit expected POST endpoints", async (t) => {
  const api = await mockApi(t);
  const roleConfigId = "22222222-2222-4222-8222-000000000001";
  const sha = "a".repeat(64);
  const ack = await api.run([
    "role-configs", "acknowledge-builtin", roleConfigId,
    "--expected-builtin-sha256", sha, "--expected-version", "3",
  ]);
  assert.equal(ack.code, 0, ack.stderr);
  const reset = await api.run([
    "role-configs", "reset-instructions", roleConfigId,
    "--expected-version", "4",
  ]);
  assert.equal(reset.code, 0, reset.stderr);
  assert.deepEqual(api.requests, [
    {
      method: "POST",
      path: `/role-configs/${roleConfigId}/acknowledge-builtin`,
      body: { expected_builtin_sha256: sha, expected_version: 3 },
    },
    {
      method: "POST",
      path: `/role-configs/${roleConfigId}/reset-instructions`,
      body: { expected_version: 4 },
    },
  ]);

  const missingSha = await api.run(["role-configs", "acknowledge-builtin", roleConfigId]);
  assert.notEqual(missingSha.code, 0, "acknowledge-builtin must require --expected-builtin-sha256");
  const missingVer = await api.run(["role-configs", "reset-instructions", roleConfigId]);
  assert.notEqual(missingVer.code, 0, "reset-instructions must require --expected-version");
});

test("role-configs global-put validates instructions_mode through strict RoleConfigPutBody", async (t) => {
  const api = await mockApi(t);
  const roleId = "33333333-3333-4333-8333-000000000001";
  const ok = await api.run([
    "role-configs", "global-put", roleId,
    "--data", JSON.stringify({ instructions_mode: "append", instructions_markdown: "补充规则" }),
  ]);
  assert.equal(ok.code, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout) as Record<string, unknown>;
  assert.equal(parsed.instructions_mode, "append");
  assert.equal(parsed.instructions_markdown, "补充规则");

  const removed = await api.run(["role-configs", "sync-builtin-prompts"]);
  assert.notEqual(removed.code, 0, "legacy sync-builtin-prompts command must be removed");
});

import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import {
  buildRoleConfigUpsertWarnings,
  INVALID_ROLE_CONFIG_ID,
  INVALID_ROLE_ID,
  registerRoleConfigRoutes,
} from "./routes.js";

const INVALID_NAME = "explore";
const VALID_UUID = "11111111-1111-4111-8111-111111111111";

async function withApp(run: (app: ReturnType<typeof Fastify>) => Promise<void>): Promise<void> {
  const app = Fastify({ logger: false });
  registerRoleConfigRoutes(app);
  await app.ready();
  try {
    await run(app);
  } finally {
    await app.close();
  }
}

function assertClientError(
  response: { statusCode: number; payload: string },
  errorCode: string,
): void {
  assert.equal(response.statusCode, 400, response.payload);
  const body = JSON.parse(response.payload) as { error?: string; error_code?: string; message?: string };
  assert.equal(body.error_code, errorCode);
  assert.equal(typeof body.error, "string");
  assert.doesNotMatch(JSON.stringify(body), /invalid input syntax|PostgresError|22P02/i);
}

test("RoleConfig path params reject non-UUID values before SQL", async () => {
  await withApp(async (app) => {
    const cases: Array<{ method: "POST" | "PUT" | "PATCH" | "DELETE" | "GET"; url: string; payload?: unknown; errorCode: string }> = [
      { method: "PUT", url: `/role-configs/global/${INVALID_NAME}`, payload: {}, errorCode: INVALID_ROLE_ID.error_code },
      { method: "PUT", url: `/projects/${VALID_UUID}/role-configs/${INVALID_NAME}`, payload: {}, errorCode: INVALID_ROLE_ID.error_code },
      { method: "PUT", url: `/projects/${INVALID_NAME}/role-configs/${VALID_UUID}`, payload: {}, errorCode: "INVALID_ID" },
      { method: "DELETE", url: `/projects/${VALID_UUID}/role-configs/${INVALID_NAME}`, errorCode: INVALID_ROLE_ID.error_code },
      { method: "DELETE", url: `/projects/${INVALID_NAME}/role-configs/${VALID_UUID}`, errorCode: "INVALID_ID" },
      { method: "PATCH", url: `/role-configs/${INVALID_NAME}/agent-cli`, payload: { agent_cli: "claude-code" }, errorCode: INVALID_ROLE_CONFIG_ID.error_code },
      { method: "PATCH", url: `/role-configs/${INVALID_NAME}/runtime-image`, payload: { runtime_image_key: null }, errorCode: INVALID_ROLE_CONFIG_ID.error_code },
      { method: "POST", url: `/role-configs/${INVALID_NAME}/acknowledge-builtin`, errorCode: INVALID_ROLE_CONFIG_ID.error_code },
      { method: "POST", url: `/role-configs/${INVALID_NAME}/reset-instructions`, errorCode: INVALID_ROLE_CONFIG_ID.error_code },
      { method: "GET", url: `/projects/${INVALID_NAME}/role-configs`, errorCode: "INVALID_ID" },
      { method: "PATCH", url: `/agent-roles/${INVALID_NAME}`, payload: { title: "x" }, errorCode: INVALID_ROLE_ID.error_code },
      { method: "DELETE", url: `/agent-roles/${INVALID_NAME}`, errorCode: INVALID_ROLE_ID.error_code },
      { method: "GET", url: `/projects/${INVALID_NAME}/roles`, errorCode: "INVALID_ID" },
    ];

    for (const item of cases) {
      const response = await app.inject({
        method: item.method,
        url: item.url,
        payload: item.payload,
      });
      assertClientError(response, item.errorCode);
    }
  });
});

test("buildRoleConfigUpsertWarnings maps dropped_fields by actual field and reason (#2078)", () => {
  assert.deepEqual(buildRoleConfigUpsertWarnings({ dropped_fields: [] }), []);

  const passthroughWarnings = buildRoleConfigUpsertWarnings({
    dropped_fields: [{
      field: "allow_model_catalog_passthrough",
      reason: "role_config_passthrough_retired_use_project_allowlist_or_env",
    }],
  });
  assert.equal(passthroughWarnings.length, 1);
  assert.equal(passthroughWarnings[0].category, "model_correctable");
  assert.equal(passthroughWarnings[0].code, "ROLE_CONFIG_PASSTHROUGH_RETIRED");
  assert.equal(passthroughWarnings[0].field, "allow_model_catalog_passthrough");
  assert.match(passthroughWarnings[0].message, /allow_model_catalog_passthrough/);
  assert.doesNotMatch(JSON.stringify(passthroughWarnings), /inherit_global|ROLE_CONFIG_MODEL_DROPPED_INHERIT_GLOBAL|project_managed/);

  const genericWarnings = buildRoleConfigUpsertWarnings({
    dropped_fields: [{ field: "custom_field", reason: "custom_reason" }],
  });
  assert.deepEqual(genericWarnings, [{
    category: "model_correctable",
    code: "ROLE_CONFIG_FIELD_DROPPED",
    field: "custom_field",
    message: "字段 custom_field 未落库（原因：custom_reason）。",
  }]);
});

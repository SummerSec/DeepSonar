import assert from "node:assert/strict";
import test from "node:test";
import { requiredScopeForRoute } from "../../auth.js";
import { buildOpenApiDocument } from "../../openapi.js";
import { StrongRelationStoreError } from "./relation-errors.js";
import { readCanvasStrongRelations, readStrongRelationPage, relationWindowQuery } from "./relation-read.js";
import {
  CanvasRelationsQuery, FindingRelationsQuery, IdentityMappingBody, IdentityMappingRemapBody,
  IdentitySourceBody, IdentitySourceRevisionBody, IdentitySourceRevokeBody, relationJsonSchema,
} from "./relation-schemas.js";
import { FINDING_RELATION_OPERATIONS } from "./relation-openapi.js";

const id = "11111111-1111-4111-8111-111111111111";
const source = {
  authority_version: "inventory/v1", source_kind: "platform_inventory",
  source_ref: "attestation://fixture/asset", freshness_until: "2099-01-01T00:00:00.000Z",
  identity_fields: { asset: `sha256:${"a".repeat(64)}` },
};

test("source request schemas reject caller provenance and non-digest or unknown identity fields", () => {
  assert.equal(IdentitySourceBody.safeParse(source).success, true);
  for (const extra of [{ registered_by: id }, { actor: { scopes: ["admin"] } }, { content_sha256: "caller" }, { provenance_json: {} }]) {
    assert.equal(IdentitySourceBody.safeParse({ ...source, ...extra }).success, false);
  }
  for (const fields of [{}, { asset: "raw asset" }, { arbitrary: source.identity_fields.asset }]) {
    assert.equal(IdentitySourceBody.safeParse({ ...source, identity_fields: fields }).success, false);
  }
  for (const patch of [{ source_ref: "a\nb" }, { source_ref: " " }, { source_kind: "external_verified" }, { freshness_until: "tomorrow" }]) {
    assert.equal(IdentitySourceBody.safeParse({ ...source, ...patch }).success, false);
  }
  assert.equal(IdentitySourceRevisionBody.safeParse({ ...source, expected_source_revision: 1 }).success, true);
  assert.equal(IdentitySourceRevisionBody.safeParse({ ...source, expected_source_revision: Number.MAX_SAFE_INTEGER + 1 }).success, false);
  assert.equal(IdentitySourceRevokeBody.safeParse({ expected_source_revision: 1, reason: "withdrawn" }).success, true);
  assert.equal(IdentitySourceRevokeBody.safeParse({ expected_source_revision: 0, reason: " " }).success, false);
  const json = relationJsonSchema(IdentitySourceBody) as { properties: { identity_fields: { minProperties: number } }; additionalProperties: boolean };
  assert.equal(json.additionalProperties, false);
  assert.equal(json.properties.identity_fields.minProperties, 1);
});

test("mapping writes select only an admitted source and explicit CAS; public queries cannot reveal suppressed results", () => {
  const mapping = { source_id: id, field: "asset", expected_mapping_version: null };
  assert.equal(IdentityMappingBody.safeParse(mapping).success, true);
  for (const extra of [{ identity_digest: source.identity_fields.asset }, { source_kind: "platform_inventory" }, { source_ref: "caller" }, { source_revision: 1 }, { source_digest: "caller" }]) {
    assert.equal(IdentityMappingBody.safeParse({ ...mapping, ...extra }).success, false);
  }
  assert.equal(IdentityMappingBody.safeParse({ ...mapping, expected_mapping_version: 1 }).success, false);
  assert.equal(IdentityMappingRemapBody.safeParse({ ...mapping, expected_mapping_version: 1, reason: "new source" }).success, true);
  assert.equal(IdentityMappingRemapBody.safeParse({ ...mapping, reason: "new source" }).success, false);
  for (const query of [{ includeSuppressed: "true" }, { include_suppressed: "true" }, { project_id: id }]) {
    assert.equal(FindingRelationsQuery.safeParse(query).success, false);
    assert.equal(CanvasRelationsQuery.safeParse(query).success, false);
  }
});

test("malformed UUIDs in reader IDs and cursor contents fail before any SQL or transaction", async () => {
  const db = { begin: () => { assert.fail("invalid input reached SQL"); } } as never;
  const invalid = "-".repeat(36);
  const hasCode = (code: string) => (error: unknown) => error instanceof StrongRelationStoreError && error.code === code;
  await assert.rejects(readStrongRelationPage(invalid, undefined, db), hasCode("INVALID_ID"));
  await assert.rejects(readCanvasStrongRelations(invalid, db), hasCode("INVALID_ID"));
  const cursor = { v: 1, kind: "finding_strong_relations", project: id, subject: id, after: id, binding: "a".repeat(64) };
  for (const key of ["project", "subject", "after"]) {
    const encoded = Buffer.from(JSON.stringify({ ...cursor, [key]: invalid })).toString("base64url");
    await assert.rejects(readStrongRelationPage(id, encoded, db), hasCode("INVALID_CURSOR"));
  }
  for (const value of ["%%", [], Buffer.from("{}").toString("base64url")]) {
    await assert.rejects(readStrongRelationPage(id, value, db), hasCode("INVALID_CURSOR"));
  }
});

test("all eight Management operations publish the enforced scope, actual strict requests and closed-gate responses", () => {
  const doc = buildOpenApiDocument() as { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, any> } };
  assert.equal(FINDING_RELATION_OPERATIONS.length, 8);
  for (const op of FINDING_RELATION_OPERATIONS) {
    const route = op.path.replace(/\{(\w+)\}/gu, ":$1");
    const operation = doc.paths[op.path][op.method];
    assert.equal(operation["x-deepsonar-scope"], op.method === "get" ? "findings:read" : "admin");
    assert.equal(requiredScopeForRoute(op.method.toUpperCase(), route), operation["x-deepsonar-scope"]);
    assert.equal(typeof operation.operationId, "string");
    assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
    assert.ok(operation.responses[op.successStatus ?? "200"].content["application/json"].schema);
    for (const status of ["400", "401", "403", "404", "409"]) assert.ok(operation.responses[status]);
    if (op.body) assert.deepEqual(operation.requestBody.content["application/json"].schema, op.body);
    assert.ok(operation.parameters.every((param: any) => param.in !== "path" || param.schema.format === "uuid"));
  }
  for (const name of ["FindingRelations", "CanvasFindingRelations"]) {
    const schema = doc.components.schemas[name];
    assert.deepEqual(schema.properties.published.enum, [false]);
    assert.deepEqual(schema.properties.quality_gate_status.enum, ["not_evaluated"]);
    assert.deepEqual(schema.properties.authority_basis.enum, ["platform_admin_attestation"]);
    assert.deepEqual(schema.properties.independent_external_verification.enum, [false]);
    assert.equal(schema.properties.items.maxItems, 0);
  }
});

test("relationWindowQuery rewrites OR + ORDER BY CASE into dual-index UNION ALL", async () => {
  const captured: string[] = [];
  const fakeTx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const joined = strings.reduce((acc, part, idx) => {
      const val = values[idx];
      return acc + part + (typeof val === "string" && val.startsWith("AND ") ? val : idx < values.length ? "?" : "");
    }, "");
    captured.push(joined);
    return joined;
  }) as never;

  const project = "11111111-1111-4111-8111-111111111111";
  const generation = "22222222-2222-4222-8222-222222222222";
  const finding = "33333333-3333-4333-8333-333333333333";
  const after = "44444444-4444-4444-8444-444444444444";

  const sql = String(relationWindowQuery(fakeTx, project, generation, finding, after));
  assert.match(sql, /UNION ALL/u);
  assert.match(sql, /left_id = \?::uuid[\s\S]*ORDER BY right_id LIMIT/u);
  assert.match(sql, /right_id = \?::uuid[\s\S]*ORDER BY left_id LIMIT/u);
  assert.match(sql, /ORDER BY peer_id\s+LIMIT/u);
  assert.doesNotMatch(sql, /ORDER BY CASE/u);
});

test("unpublished strong relation reads short-circuit before scanning project_finding_relations or 500 findings", async () => {
  const project = "11111111-1111-4111-8111-111111111111";
  const canvas = "22222222-2222-4222-8222-222222222222";
  const finding = "33333333-3333-4333-8333-333333333333";
  const generation = "44444444-4444-4444-8444-444444444444";

  // 1. Canvas 读路径：501 条 Finding 下未发布态直接短路，仅查 canvases 与 findings 窗口（2 次业务 SQL）
  const canvasQueries: string[] = [];
  const canvasTx = (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    canvasQueries.push(query);
    if (query.startsWith("SET LOCAL")) return Promise.resolve([]);
    if (query.includes("FROM canvases")) return Promise.resolve([{ id: canvas, project_id: project }]);
    if (query.includes("FROM findings f JOIN jobs j")) {
      return Promise.resolve(
        Array.from({ length: 501 }, (_, idx) => ({ id: `55000000-0000-4000-8000-${String(idx).padStart(12, "0")}` })),
      );
    }
    assert.fail(`unexpected SQL after unpublished canvas short-circuit: ${query}`);
  };
  const canvasDb = { begin: async (_mode: string, fn: (tx: typeof canvasTx) => Promise<unknown>) => fn(canvasTx) };
  const canvasPage = await readCanvasStrongRelations(canvas, canvasDb as never, project);
  assert.ok(canvasPage);
  assert.equal(canvasPage.published, false);
  assert.equal(canvasPage.finding_count, 500);
  assert.equal(canvasPage.truncated, true);
  assert.equal(canvasPage.read_reason, "CANVAS_FINDING_LIMIT");
  assert.equal(canvasPage.query_budget.used_findings, 0);
  assert.deepEqual(canvasPage.items, []);
  assert.equal(
    canvasQueries.filter((q) => !q.startsWith("SET LOCAL")).length,
    2,
    "未发布态画布读只发 2 条 SQL，绝不展开 500×105 循环",
  );

  // 2. 单 Finding 读路径：未发布态保留状态元数据，绝不扫描 project_finding_relations
  const findingQueries: string[] = [];
  const findingTx = (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    findingQueries.push(query);
    if (query.startsWith("SET LOCAL")) return Promise.resolve([]);
    if (query.includes("AS source_fingerprint") && query.includes("FROM findings f")) {
      return Promise.resolve([{
        id: finding,
        project_id: project,
        canvas_id: canvas,
        source_fingerprint: "sha256:" + "0".repeat(64),
      }]);
    }
    if (query.includes("FROM project_finding_identity_mappings")) return Promise.resolve([]);
    if (query.includes("FROM project_finding_relation_work")) {
      return Promise.resolve([{ status: "succeeded", generation, active_generation: generation, error_code: null, attempts: 0 }]);
    }
    if (query.includes("FROM project_finding_relation_sources")) {
      return Promise.resolve([{
        processed_at: "2026-12-24T00:00:00.000Z",
        source_fingerprint: "sha256:" + "0".repeat(64),
        identity_fingerprint: "sha256:" + "0".repeat(64),
        rule_version: "strong-relations/v1",
        examined: 12,
        pair_truncated: false,
        read_status: "complete",
        read_reason: null,
      }]);
    }
    if (query.includes("FROM project_finding_relations")) {
      assert.fail("unpublished readStrongRelationPage must not query project_finding_relations");
    }
    return Promise.resolve([]);
  };
  const findingDb = { begin: async (_mode: string, fn: (tx: typeof findingTx) => Promise<unknown>) => fn(findingTx) };
  const page = await readStrongRelationPage(finding, undefined, findingDb as never, project);
  assert.ok(page);
  assert.equal(page.published, false);
  assert.deepEqual(page.items, []);
  assert.equal(findingQueries.some((q) => q.includes("FROM project_finding_relations")), false);
});

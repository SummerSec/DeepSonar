import assert from "node:assert/strict";
import test from "node:test";
import {
  DerivedFromFindingIds,
  EmitFindingDirectPayload,
  EmitFindingPayload,
  FindingPayload,
} from "@deepsonar/shared-types";
import { ControlInputError, CONTROL_INPUT_ERROR_CODES } from "./control-input.js";
import { findingProposalToArtifact } from "./domains/artifacts/model.js";
import { controlSchemaRejection } from "./domains/platform-api/repair.js";
import {
  actorCanReadDerivedFromFindings,
  readDerivedFromFindingIdsFromRaw,
  resolveDerivedFromFindings,
  sameCanvasDerivedFromTargetNodeIds,
} from "./finding-derivation.js";
import { normalizeFindingProposal } from "./finding-protocol.js";

const PROJ_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJ_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CANVAS_1 = "11111111-1111-4111-8111-111111111111";
const CANVAS_2 = "22222222-2222-4222-8222-222222222222";
const FINDING_1 = "f1111111-1111-4111-8111-111111111111";
const FINDING_2 = "f2222222-2222-4222-8222-222222222222";
const FINDING_3 = "f3333333-3333-4333-8333-333333333333";
const ART_1 = "a1111111-1111-4111-8111-111111111111";
const ART_2 = "a2222222-2222-4222-8222-222222222222";
const NODE_1 = "c1111111-1111-4111-8111-111111111111";
const NODE_2 = "c2222222-2222-4222-8222-222222222222";

function mockTx(rows: Array<Record<string, unknown>>) {
  return (async () => rows) as unknown as Parameters<typeof resolveDerivedFromFindings>[0];
}

test("DerivedFromFindingIds 契约：拒绝空数组、超 8 条、非 UUID 与重复项，并产出可修正 RepairFeedback，修正后全部契约接受", () => {
  assert.equal(DerivedFromFindingIds.safeParse([]).success, false);
  assert.equal(
    DerivedFromFindingIds.safeParse(
      Array.from({ length: 9 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`),
    ).success,
    false,
  );
  assert.equal(DerivedFromFindingIds.safeParse(["not-a-uuid"]).success, false);

  const dupInput = {
    title: "组合链：信息泄露串联越权接管",
    summary: "攻击者先通过调试端点读取未脱敏内部签名盐值，再利用弱签名校验管理接口伪造合法令牌，从而完成高权限数据导出与接管。",
    derived_from_finding_ids: [FINDING_1, FINDING_1.toUpperCase()],
  };
  const rejected = EmitFindingPayload.safeParse(dupInput);
  assert.equal(rejected.success, false);
  const feedback = controlSchemaRejection({
    operation: "emit_finding",
    code: "invalid_payload",
    issues: rejected.error.issues,
    rawInput: dupInput,
    idempotencyKey: "k-dup-1",
  });
  assert.equal(feedback.accepted, false);
  assert.equal(feedback.retryable, true);
  assert.equal(feedback.repair.category, "model_correctable");
  assert.equal(feedback.repair.operation, "emit_finding");
  assert.match(feedback.repair.path ?? "", /^derived_from_finding_ids/);
  assert.match(feedback.repair.message, /重复 UUID/);

  // 修正为去重 2 条后，三套共享 schema 与 normalizeFindingProposal / findingProposalToArtifact 全通
  const fixedInput = {
    ...dupInput,
    derived_from_finding_ids: [FINDING_1, FINDING_2],
  };
  for (const schema of [EmitFindingPayload, EmitFindingDirectPayload, FindingPayload]) {
    assert.equal(schema.safeParse(fixedInput).success, true);
  }
  const normalized = normalizeFindingProposal(FindingPayload.parse(fixedInput), {
    mode: "hybrid",
    default_profile: "general",
    allowed_profiles: ["general"],
    scoring: { default_standard: "CVSS", default_version: "3.1", accepted_versions: ["3.1"], require_scoring_for_profiles: [] },
    display_name: "test",
    source: "task",
  });
  assert.deepEqual(normalized.derived_from_finding_ids, [FINDING_1, FINDING_2]);
  const artifact = findingProposalToArtifact(normalized, undefined, [
    { to_artifact_id: ART_1, relation_type: "derived_from" },
  ]);
  assert.deepEqual(artifact.relations, [{ to_artifact_id: ART_1, relation_type: "derived_from" }]);
  assert.deepEqual(
    (artifact.extensions["general"] as { derived_from_finding_ids?: string[] }).derived_from_finding_ids,
    [FINDING_1, FINDING_2],
  );
});

test("resolveDerivedFromFindings 放行同画布与 compose 冻结种子，严格拦截悬空/跨项目/超作用域/自引用", async () => {
  // 正例：F1 来自同画布，F2 来自跨画布的 compose 冻结种子
  const resolved = await resolveDerivedFromFindings(
    mockTx([
      {
        id: FINDING_1,
        project_id: PROJ_A,
        artifact_id: ART_1,
        node_id: NODE_1,
        origin_canvas_id: CANVAS_1,
        node_canvas_id: CANVAS_1,
      },
      {
        id: FINDING_2,
        project_id: PROJ_A,
        artifact_id: ART_2,
        node_id: NODE_2,
        origin_canvas_id: CANVAS_2,
        node_canvas_id: CANVAS_2,
      },
    ]),
    {
      projectId: PROJ_A,
      canvasId: CANVAS_1,
      composeSeedFindingIds: new Set([FINDING_2]),
      rawIds: [FINDING_1, FINDING_2],
    },
  );
  assert.deepEqual(resolved.ids, [FINDING_1, FINDING_2]);
  assert.deepEqual(resolved.artifactRelations, [
    { to_artifact_id: ART_1, relation_type: "derived_from" },
    { to_artifact_id: ART_2, relation_type: "derived_from" },
  ]);
  // canvas_edges 只写入同画布存在的节点（NODE_1），跨画布的 NODE_2 仅落 artifact_relations
  assert.deepEqual(sameCanvasDerivedFromTargetNodeIds(resolved.targets, CANVAS_1), [NODE_1]);

  // 悬空引用
  await assert.rejects(
    () =>
      resolveDerivedFromFindings(mockTx([]), {
        projectId: PROJ_A,
        canvasId: CANVAS_1,
        rawIds: [FINDING_3],
      }),
    (err: unknown) =>
      err instanceof ControlInputError
      && err.code === CONTROL_INPUT_ERROR_CODES.invalidFindingRef
      && err.path === "derived_from_finding_ids.0",
  );

  // 跨项目引用：严禁回显跨项目敏感信息
  await assert.rejects(
    () =>
      resolveDerivedFromFindings(
        mockTx([
          {
            id: FINDING_3,
            project_id: PROJ_B,
            artifact_id: ART_1,
            node_id: NODE_1,
            origin_canvas_id: CANVAS_2,
            node_canvas_id: CANVAS_2,
          },
        ]),
        {
          projectId: PROJ_A,
          canvasId: CANVAS_1,
          composeSeedFindingIds: new Set([FINDING_3]),
          rawIds: [FINDING_3],
        },
      ),
    (err: unknown) =>
      err instanceof ControlInputError
      && err.code === CONTROL_INPUT_ERROR_CODES.invalidFindingRef
      && !err.message.includes(PROJ_B),
  );

  // 同项目但既不在同画布也不在 compose 冻结种子内：拒绝
  await assert.rejects(
    () =>
      resolveDerivedFromFindings(
        mockTx([
          {
            id: FINDING_2,
            project_id: PROJ_A,
            artifact_id: ART_2,
            node_id: NODE_2,
            origin_canvas_id: CANVAS_2,
            node_canvas_id: CANVAS_2,
          },
        ]),
        {
          projectId: PROJ_A,
          canvasId: CANVAS_1,
          composeSeedFindingIds: new Set(),
          rawIds: [FINDING_2],
        },
      ),
    (err: unknown) => err instanceof ControlInputError && err.code === CONTROL_INPUT_ERROR_CODES.invalidFindingRef,
  );

  // 自引用：拒绝
  await assert.rejects(
    () =>
      resolveDerivedFromFindings(mockTx([]), {
        projectId: PROJ_A,
        canvasId: CANVAS_1,
        rawIds: [FINDING_1],
        selfFindingId: FINDING_1,
      }),
    (err: unknown) => err instanceof ControlInputError && err.code === CONTROL_INPUT_ERROR_CODES.invalidFindingRef,
  );
});

test("readDerivedFromFindingIdsFromRaw 与 actorCanReadDerivedFromFindings 边界", () => {
  assert.deepEqual(
    readDerivedFromFindingIdsFromRaw(
      { derived_from_finding_ids: [FINDING_1, FINDING_2, FINDING_1, "bad"] },
      FINDING_2,
    ),
    [FINDING_1],
  );
  assert.equal(
    actorCanReadDerivedFromFindings(
      { type: "token", name: "reader", projectId: PROJ_A, scopes: ["findings:read"] } as never,
      PROJ_A,
    ),
    true,
  );
  assert.equal(
    actorCanReadDerivedFromFindings(
      { type: "token", name: "reader", projectId: PROJ_A, scopes: ["tasks:read"] } as never,
      PROJ_A,
    ),
    false,
  );
  assert.equal(
    actorCanReadDerivedFromFindings(
      { type: "token", name: "reader", projectId: PROJ_B, scopes: ["findings:read"] } as never,
      PROJ_A,
    ),
    false,
  );
});

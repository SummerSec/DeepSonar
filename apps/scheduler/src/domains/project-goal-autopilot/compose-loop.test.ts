import assert from "node:assert/strict";
import test from "node:test";
import { ProposeNextTasksPayload } from "@deepsonar/shared-types";
import {
  buildComposablePrimitiveGroups,
  checkSurfaceConnectedClusters,
  computeComposeSeedFingerprint,
  isEligibleComposablePrimitive,
  type ComposablePrimitiveCandidateRow,
} from "./findings-summary.js";
import { buildGoalDispatcherPromptParts } from "./runtime-bridge.js";

test("#2017 propose_next_tasks compose schema、去重原语池、连通门槛与冷却护栏", () => {
  const s1 = "00000000-0000-4000-8000-000000000011";
  const s2 = "00000000-0000-4000-8000-000000000012";
  const s3 = "00000000-0000-4000-8000-000000000013";
  const s4 = "00000000-0000-4000-8000-000000000014";
  const s5 = "00000000-0000-4000-8000-000000000015";
  const s6 = "00000000-0000-4000-8000-000000000016";

  // 1. ProposeNextTasksPayload compose 契约校验（单次最多 1 个 compose、2..8 条去重 UUID）
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [{ title: "普通任务", content: "内容", dedupe_rationale: "新切面", seed_finding_ids: [s1, s2] }],
      summary: "bad",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [{ title: "单种子组合", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1] }],
      summary: "bad",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [{ title: "重复种子组合", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1, s1.toUpperCase()] }],
      summary: "bad",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [
        { title: "组合1", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1, s2] },
        { title: "组合2", content: "内容", dedupe_rationale: "新切面2", kind: "compose", seed_finding_ids: [s3, s4] },
      ],
      summary: "two compose",
    }).success,
    false,
  );
  assert.equal(
    ProposeNextTasksPayload.safeParse({
      tasks: [
        { title: "组合1", content: "内容", dedupe_rationale: "新切面", kind: "compose", seed_finding_ids: [s1, s2] },
        { title: "普通任务", content: "内容", dedupe_rationale: "新切面2", kind: "standard" },
      ],
      summary: "mixed ok",
    }).success,
    true,
  );

  // 2. 可组合原语过滤（排除 refuted/false_positive/rejected_fp/duplicate/达标/缺失严重度）
  const baseRow = (id: string, overrides: Partial<ComposablePrimitiveCandidateRow> = {}): ComposablePrimitiveCandidateRow => ({
    id,
    title: `原语 ${id}`,
    location: "acme/api:src/auth/login.ts:10",
    severity: "low",
    verify_status: "pending",
    disposition: "open",
    duplicate_of: null,
    duplicate_target_disposition: null,
    dedupe_cluster_id: null,
    canonical_finding_id: null,
    is_canonical: false,
    canvas_id: "c-1",
    created_at: "2026-12-30T01:00:00.000Z",
    ...overrides,
  });
  assert.equal(isEligibleComposablePrimitive(baseRow(s1), "high"), true);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { severity: "medium" }), "high"), true);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { severity: "high" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { severity: null }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { verify_status: "refuted" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { verify_status: "false_positive" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { disposition: "rejected_fp" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { disposition: "duplicate" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { duplicate_target_disposition: "rejected_fp" }), "high"), false);
  assert.equal(isEligibleComposablePrimitive(baseRow(s1, { disposition: "resolved" }), "high"), false);

  // 3. 按聚类簇归并每簇选 1 代表，仅保留 >=2 簇同攻击面分组
  const rows: ComposablePrimitiveCandidateRow[] = [
    baseRow(s1, { dedupe_cluster_id: "cluster-a", is_canonical: false, created_at: "2026-12-30T01:00:00.000Z" }),
    baseRow(s2, { dedupe_cluster_id: "cluster-a", is_canonical: true, created_at: "2026-12-30T02:00:00.000Z" }),
    baseRow(s3, { dedupe_cluster_id: "cluster-b", severity: "medium", location: "acme/api:src/auth/reset.ts:20", created_at: "2026-12-30T03:00:00.000Z" }),
    baseRow(s4, { location: "other/repo:src/main.ts:1", created_at: "2026-12-30T04:00:00.000Z" }),
    baseRow(s5, { verify_status: "refuted", location: "other/repo:src/main.ts:2" }),
    baseRow(s6, { disposition: "duplicate", duplicate_of: s3, location: "acme/api:src/auth/reset.ts:21" }),
  ];
  const groups = buildComposablePrimitiveGroups({ rows, minVerifySeverity: "high" });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].asset_key, "acme/api");
  assert.equal(groups[0].distinct_cluster_count, 2);
  assert.deepEqual(groups[0].suggested_seed_finding_ids, [s2, s3]);
  assert.equal(groups[0].active_canvas_id, null);
  assert.equal(groups[0].cooldown_canvas_id, null);

  // 4. 连通性检查：同簇拒绝、不相关资产拒绝、多跳相邻资产放行
  assert.equal(checkSurfaceConnectedClusters([rows[0], rows[1]]).distinctClusters, 1);
  assert.equal(checkSurfaceConnectedClusters([rows[1], rows[3]]).connected, false);
  assert.equal(checkSurfaceConnectedClusters([rows[1], rows[2]]).connected, true);

  // 5. 冷却状态：无达标 confirmed 且无新原语 -> 冷却；出现新原语 -> 解除冷却；活跃画布 -> active_canvas_id
  const cooled = buildComposablePrimitiveGroups({
    rows,
    minVerifySeverity: "high",
    composeCanvases: [{
      canvas_id: "c-compose-old",
      seed_finding_ids: [s3, s2],
      created_at: "2026-12-30T05:00:00.000Z",
      active: false,
      succeeded_with_qualified_confirmed: false,
    }],
  });
  assert.equal(cooled[0].cooldown_canvas_id, "c-compose-old");
  assert.equal(
    computeComposeSeedFingerprint([s3.toUpperCase(), s2]),
    computeComposeSeedFingerprint([s2, s3]),
  );

  const uncooledByNewPrimitive = buildComposablePrimitiveGroups({
    rows: [
      ...rows,
      baseRow("00000000-0000-4000-8000-000000000017", {
        location: "acme/api:src/auth/mfa.ts:30",
        created_at: "2026-12-30T06:00:00.000Z",
      }),
    ],
    minVerifySeverity: "high",
    composeCanvases: [{
      canvas_id: "c-compose-old",
      seed_finding_ids: [s2, s3],
      created_at: "2026-12-30T05:00:00.000Z",
      active: false,
      succeeded_with_qualified_confirmed: false,
    }],
  });
  assert.equal(uncooledByNewPrimitive[0].cooldown_canvas_id, null);

  const activeBlocked = buildComposablePrimitiveGroups({
    rows,
    minVerifySeverity: "high",
    composeCanvases: [{
      canvas_id: "c-compose-active",
      seed_finding_ids: [s2, s3],
      created_at: "2026-12-30T05:00:00.000Z",
      active: true,
      succeeded_with_qualified_confirmed: false,
    }],
  });
  assert.equal(activeBlocked[0].active_canvas_id, "c-compose-active");

  // 6. 动态提示词包含 composable_primitive_groups 与 compose 规则
  const promptParts = buildGoalDispatcherPromptParts({
    goal_text: "测试组合闭环",
    allowed_dispatch_count: 2,
    project_summary: { composable_primitive_groups: groups },
  });
  assert.match(promptParts.staticPrefix.join("\n"), /composable_primitive_groups/);
  assert.match(promptParts.staticPrefix.join("\n"), /kind="compose"/);
});

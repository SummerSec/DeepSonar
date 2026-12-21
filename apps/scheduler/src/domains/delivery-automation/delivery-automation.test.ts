import assert from "node:assert/strict";
import test from "node:test";
import {
  CreateAutomationRuleBodySchema,
  TaskContract,
  canonicalDeliveryVersionKey,
  canonicalTaskContract,
  normalizeTaskContract,
  type DeliveryCitationEvidence,
} from "@deepsonar/shared-types";
import { taskContractDigest } from "../../task-outcome-snapshot.js";
import { targetBinding } from "../target-authorization/contract.js";
import {
  assertValidTimeZone,
  enumerateDueCronSlots,
  formatDeliveryBatch,
  nextCronOccurrence,
  parseCronExpression,
  renderAutomationTemplate,
} from "./cron.js";
import {
  buildFrozenTaskContract,
  computeWorkDedupeKey,
  eventMatchesRuleFilter,
} from "./dispatch.js";
import {
  aggregateSharedPlatformBlockers,
  evaluateTaskBaselineStatus,
  evaluateTaskDeliveryVerdict,
  isFindingReportBoundToDelivery,
  isTaskReportBoundToDelivery,
  type AcceptedFindingBindingMeta,
  type CatalogAssetSnapshot,
  type PlatformStateSnapshot,
  type TaskBlockerInput,
} from "./summary-model.js";

function baseContract(extra: Record<string, unknown> = {}) {
  return {
    schema_version: 1 as const,
    template_id: "whitebox" as const,
    template_version: 1 as const,
    objective: "核对本期发布基线",
    targets: ["reference-http/v1:acme/release-api"],
    scope: ["只读基线核对"],
    exclusions: [],
    acceptance: ["验证材料版本与独立评审"],
    evidence: ["共享资产版本引用"],
    stop_conditions: [],
    cleanup: [],
    materials: [],
    hypotheses: [],
    allowed_actions: ["read" as const],
    required_actions: ["read" as const],
    forbidden_actions: ["write" as const],
    credential_refs: [],
    prerequisites: [],
    ...extra,
  };
}

test("#1689 TaskContract.delivery 规范化并纳入目标授权契约摘要，且不改变旧契约摘要", () => {
  const withoutDelivery = normalizeTaskContract(baseContract());
  assert.equal(withoutDelivery.delivery, undefined);
  const oldCanonical = canonicalTaskContract(baseContract());
  assert.equal(oldCanonical.includes("delivery"), false);

  const assetUuidUpper = "11111111-2222-4333-8444-555555555555".toUpperCase();
  const cV2 = normalizeTaskContract(baseContract({
    delivery: {
      delivery_batch: "  2026-W51  ",
      object_key: "release/spec.md",
      target_asset_id: assetUuidUpper,
      target_version: "v2",
      check_item_key: "security-baseline",
    },
  }));
  assert.equal(cV2.delivery?.delivery_batch, "2026-W51");
  assert.equal(cV2.delivery?.target_asset_id, assetUuidUpper.toLowerCase());

  const cV3 = normalizeTaskContract(baseContract({
    delivery: {
      delivery_batch: "2026-W51",
      object_key: "release/spec.md",
      target_asset_id: assetUuidUpper.toLowerCase(),
      target_version: "v3",
      check_item_key: "security-baseline",
    },
  }));
  assert.notEqual(taskContractDigest(cV2), taskContractDigest(cV3));
  assert.notEqual(
    targetBinding("check content", cV2).revision,
    targetBinding("check content", cV3).revision,
  );

  // Empty delivery object or unknown fields must fail closed.
  assert.throws(() => TaskContract.parse(baseContract({ delivery: {} })));
  assert.throws(() => TaskContract.parse(baseContract({ delivery: { rule_id: "should-reject" } })));

  // buildFrozenTaskContract merges resolved delivery without injecting scheduling metadata.
  const frozen = buildFrozenTaskContract(withoutDelivery, {
    delivery_batch: "2026-W51",
    object_key: "release/spec.md",
    target_asset_id: assetUuidUpper.toLowerCase(),
    target_version: "v2",
    check_item_key: "sec-1",
  });
  assert.deepEqual(frozen.delivery, {
    delivery_batch: "2026-W51",
    object_key: "release/spec.md",
    target_asset_id: assetUuidUpper.toLowerCase(),
    target_version: "v2",
    check_item_key: "sec-1",
  });
});

test("#1689 Cron 表达式校验、时区换算与 misfire 宽限窗口绝不集中补发历史槽位", () => {
  assert.throws(() => parseCronExpression("0 8 * *"));
  assert.throws(() => parseCronExpression("60 8 * * *"));
  assert.throws(() => parseCronExpression("*/0 8 * * *"));
  assert.throws(() => assertValidTimeZone("Mars/Olympus"));

  // Asia/Shanghai (UTC+8): Monday 09:00 CST == Monday 01:00 UTC.
  const beforeMon = new Date("2026-12-20T12:00:00Z"); // Sunday
  const nextMon = nextCronOccurrence("0 9 * * 1", "Asia/Shanghai", beforeMon);
  assert.equal(nextMon.toISOString(), "2026-12-21T01:00:00.000Z");

  // Server offline across 4 hourly slots (01:00, 02:00, 03:00, 04:00), wakes at 04:03 with 300s grace:
  // Earlier 3 slots -> missedSlots; latest 04:00 within 180s <= 300s -> single dueSlot.
  const outageWithGrace = enumerateDueCronSlots({
    cronExpr: "0 * * * *",
    timezone: "UTC",
    sinceExclusive: new Date("2026-12-21T00:00:00Z"),
    now: new Date("2026-12-21T04:03:00Z"),
    misfireGraceSeconds: 300,
  });
  assert.equal(outageWithGrace.dueSlot?.toISOString(), "2026-12-21T04:00:00.000Z");
  assert.deepEqual(
    outageWithGrace.missedSlots.map((d) => d.toISOString()),
    ["2026-12-21T01:00:00.000Z", "2026-12-21T02:00:00.000Z", "2026-12-21T03:00:00.000Z"],
  );
  assert.equal(outageWithGrace.totalMissedCount, 3);
  assert.equal(outageWithGrace.nextFireAt.toISOString(), "2026-12-21T05:00:00.000Z");

  // Same outage with strict 0s grace window: even latest 04:00 (3min late) is strictly skipped as missed_slot!
  const strictSkip = enumerateDueCronSlots({
    cronExpr: "0 * * * *",
    timezone: "UTC",
    sinceExclusive: new Date("2026-12-21T00:00:00Z"),
    now: new Date("2026-12-21T04:03:00Z"),
    misfireGraceSeconds: 0,
  });
  assert.equal(strictSkip.dueSlot, null);
  assert.equal(strictSkip.totalMissedCount, 4);
  assert.equal(strictSkip.missedSlots.at(-1)?.toISOString(), "2026-12-21T04:00:00.000Z");

  // ISO week delivery batches separate consecutive weeks cleanly.
  const week1 = formatDeliveryBatch("iso_week", undefined, new Date("2026-12-21T01:00:00Z"), "Asia/Shanghai");
  const week2 = formatDeliveryBatch("iso_week", undefined, new Date("2026-12-28T01:00:00Z"), "Asia/Shanghai");
  assert.equal(week1, "2026-W52");
  assert.equal(week2, "2026-W53");
  assert.notEqual(week1, week2);

  assert.equal(
    renderAutomationTemplate("核对 {{delivery_batch}} {{object_key}} {{target_version}}", {
      delivery_batch: "2026-W52",
      object_key: "spec.md",
      target_version: "v2",
    }, 200),
    "核对 2026-W52 spec.md v2",
  );
});

test("#1689 工作去重键分离按规则独立模式与跨规则共享交付单元，并区分下周或独立核对项", () => {
  const projectId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const deliveryWeek1 = {
    delivery_batch: "2026-W51",
    object_key: "spec.md",
    target_asset_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    target_version: "2",
    check_item_key: "sec-check",
  };
  assert.equal(computeWorkDedupeKey(projectId, "per_rule", deliveryWeek1), null);

  const keyA = computeWorkDedupeKey(projectId, "shared_delivery_unit", deliveryWeek1);
  const keyB = computeWorkDedupeKey(projectId, "shared_delivery_unit", {
    ...deliveryWeek1,
    target_version: "v2",
  });
  const keyScheduleKeyOnly = computeWorkDedupeKey(projectId, "shared_delivery_unit", {
    ...deliveryWeek1,
    target_asset_id: null,
    target_version: "v2",
  });
  assert.ok(keyA);
  assert.equal(keyA, keyB, "2 与 v2 规范化为同一工作去重键");
  assert.equal(keyA, keyScheduleKeyOnly, "周期规则仅填 object_key 与事件规则携带 target_asset_id 必须落到同一工作去重键");
  assert.equal(canonicalDeliveryVersionKey("2"), "v2");
  assert.equal(canonicalDeliveryVersionKey("V2"), "v2");

  // Next week or another check_item_key must produce distinct keys.
  const keyNextWeek = computeWorkDedupeKey(projectId, "shared_delivery_unit", {
    ...deliveryWeek1,
    delivery_batch: "2026-W52",
  });
  const keyOtherCheck = computeWorkDedupeKey(projectId, "shared_delivery_unit", {
    ...deliveryWeek1,
    check_item_key: "compliance-check",
  });
  assert.notEqual(keyA, keyNextWeek);
  assert.notEqual(keyA, keyOtherCheck);

  assert.equal(
    eventMatchesRuleFilter(
      { logical_key_prefix: "release/", check_item_key: "sec" },
      { object_key: "release/spec.md", target_asset_id: null, payload_json: { check_item_key: "sec" } },
    ),
    true,
  );
  assert.equal(
    eventMatchesRuleFilter(
      { logical_key_prefix: "release/" },
      { object_key: "draft/spec.md", target_asset_id: null, payload_json: {} },
    ),
    false,
  );

  // Rule body schema enforces schedule vs event mutual exclusion.
  assert.throws(() => CreateAutomationRuleBodySchema.parse({
    name: "bad",
    trigger_kind: "schedule",
    event_type: "shared_asset.version_published",
    template: { title_template: "t", content_template: "c", task_contract: baseContract() },
  }));
});

test("#1689 Phase 2 基线冻结反例：目录上传 v3 不影响 v2 达标，区分版本不符、对象不符与两类未核实", () => {
  const assetA = "11111111-1111-1111-1111-111111111111";
  const assetB = "22222222-2222-2222-2222-222222222222";
  const catalogById = new Map<string, CatalogAssetSnapshot>([
    [assetA, { id: assetA, logical_key: "spec-A.md", current_version: 3 }],
    [assetB, { id: assetB, logical_key: "spec-B.md", current_version: 2 }],
  ]);
  const catalogByKey = new Map<string, CatalogAssetSnapshot>([
    ["spec-A.md", { id: assetA, logical_key: "spec-A.md", current_version: 3 }],
    ["spec-B.md", { id: assetB, logical_key: "spec-B.md", current_version: 2 }],
  ]);
  const expectedA2 = {
    declared: true,
    target_asset_id: assetA,
    object_key: "spec-A.md",
    target_version: "v2",
    source: "task_contract_delivery" as const,
  };

  // 1. Cites A/v2 while catalog moved to A/v3 -> matched!
  const matched = evaluateTaskBaselineStatus({
    expected: expectedA2,
    citations: [{
      source: "report_citation", asset_id: assetA, logical_key: "spec-A.md",
      version: 2, version_label: "v2", source_id: "cit-1", job_id: null, created_at: "2026-12-19T10:00:00Z",
    }],
    catalogById,
    catalogByKey,
  });
  assert.equal(matched.baseline_status, "matched");
  assert.equal(matched.catalog_latest.current_version, 3);
  assert.equal(matched.catalog_latest.newer_than_expected, true);

  // 2. Cites A/v1 when expected A/v2 -> version_mismatch!
  const versionMismatch = evaluateTaskBaselineStatus({
    expected: expectedA2,
    citations: [{
      source: "report_citation", asset_id: assetA, logical_key: "spec-A.md",
      version: 1, version_label: "v1", source_id: "cit-v1", job_id: null, created_at: "2026-12-19T10:00:00Z",
    }],
    catalogById,
    catalogByKey,
  });
  assert.equal(versionMismatch.baseline_status, "version_mismatch");
  assert.equal(versionMismatch.actual_citation.version, 1);

  // 3. Cites B/v2 when expected A/v2 -> object_mismatch (Comment 3)!
  const objectMismatch = evaluateTaskBaselineStatus({
    expected: expectedA2,
    citations: [{
      source: "report_citation", asset_id: assetB, logical_key: "spec-B.md",
      version: 2, version_label: "v2", source_id: "cit-b", job_id: null, created_at: "2026-12-19T10:00:00Z",
    }],
    catalogById,
    catalogByKey,
  });
  assert.equal(objectMismatch.baseline_status, "object_mismatch");

  // 4. Historical entry with no asset identity -> unverified_missing_version (Comment 3)!
  const missingAssetIdentity = evaluateTaskBaselineStatus({
    expected: expectedA2,
    citations: [{
      source: "report_citation", asset_id: null, logical_key: null,
      version: 2, version_label: "v2", source_id: "cit-legacy", job_id: null, created_at: "2026-12-18T10:00:00Z",
    }],
    catalogById,
    catalogByKey,
  });
  assert.equal(missingAssetIdentity.baseline_status, "unverified_missing_version");

  // 5. Historical entry with zero citations -> unverified_missing_version!
  const noCitation = evaluateTaskBaselineStatus({
    expected: expectedA2,
    citations: [] as DeliveryCitationEvidence[],
    catalogById,
    catalogByKey,
  });
  assert.equal(noCitation.baseline_status, "unverified_missing_version");

  // 6. Undeclared baseline -> unverified_missing_baseline (never substitutes catalog v3)!
  const noBaseline = evaluateTaskBaselineStatus({
    expected: { declared: false, target_asset_id: assetA, object_key: "spec-A.md", target_version: null, source: "none" },
    citations: [{
      source: "job_shared_asset", asset_id: assetA, logical_key: "spec-A.md",
      version: 3, version_label: "v3", source_id: "jsa-3", job_id: "job-3", created_at: "2026-12-19T10:00:00Z",
    }],
    catalogById,
    catalogByKey,
  });
  assert.equal(noBaseline.baseline_status, "unverified_missing_baseline");

  // 7. Review #2 P1 negative case: legacy baseline "v3" + self-declared "v3" ONLY (no verifiable citation)
  //    MUST stay unverified_missing_version and MUST NOT count as matched/period_compliant!
  const expectedLegacyV3 = {
    declared: true,
    target_asset_id: null,
    object_key: null,
    target_version: "v3",
    source: "task_contract_baseline" as const,
  };
  const selfDeclaredOnly = evaluateTaskBaselineStatus({
    expected: expectedLegacyV3,
    citations: [],
    catalogById,
    catalogByKey,
    declaredBaseline: "v3",
  });
  assert.equal(selfDeclaredOnly.baseline_status, "unverified_missing_version");
  assert.match(selfDeclaredOnly.baseline_reason, /自述版本不参与基线匹配/);

  // 8. Review #2 positive case: legacy baseline "v3" + real verifiable fixed-version citation v3 -> matched!
  const realVerifiableV3 = evaluateTaskBaselineStatus({
    expected: expectedLegacyV3,
    citations: [{
      source: "report_citation", asset_id: assetA, logical_key: "spec-A.md",
      version: 3, version_label: "v3", source_id: "cit-v3", job_id: null, created_at: "2026-12-19T11:00:00Z",
    }],
    catalogById,
    catalogByKey,
    declaredBaseline: "v3",
  });
  assert.equal(realVerifiableV3.baseline_status, "matched");

  // 9. Review #1 scope gating: assetsReadable=false MUST NOT leak catalog or citation details.
  const withoutAssetsScope = evaluateTaskBaselineStatus({
    expected: expectedA2,
    citations: [{
      source: "report_citation", asset_id: assetA, logical_key: "spec-A.md",
      version: 2, version_label: "v2", source_id: "cit-1", job_id: null, created_at: "2026-12-19T10:00:00Z",
    }],
    catalogById,
    catalogByKey,
    assetsReadable: false,
  });
  assert.equal(withoutAssetsScope.baseline_status, "unverified_missing_version");
  assert.equal(withoutAssetsScope.actual_citation.citations.length, 0);
  assert.equal(withoutAssetsScope.actual_citation.logical_key, null);
  assert.equal(withoutAssetsScope.catalog_latest.current_version, null);
  // 10. Review #4 negative case: workspace job mount (job_shared_asset, e.g. reviewer or maker Job mounting v3)
  //     MUST NEVER qualify for baseline_status='matched' even if passed into citations!
  const mountOnlyNeverMatches = evaluateTaskBaselineStatus({
    expected: expectedLegacyV3,
    citations: [{
      source: "job_shared_asset", asset_id: assetA, logical_key: "spec-A.md",
      version: 3, version_label: "v3", source_id: "job-rev:ver-3", job_id: "job-rev", created_at: "2026-12-19T11:00:00Z",
    }],
    catalogById,
    catalogByKey,
    hasContextAssetBindings: true,
  });
  assert.equal(mountOnlyNeverMatches.baseline_status, "unverified_missing_version");
  assert.equal(mountOnlyNeverMatches.actual_citation.citations.length, 0);
  assert.match(mountOnlyNeverMatches.baseline_reason, /作业挂载或未绑定本次验收的报告/);
});

test("#1689 Comment 2 合成验收：同批 v2 三项分别显示「已验收」「证据不足」「不满足」", () => {
  // Item 1: v2 matched + independent goal_review all satisfied -> accepted
  const accepted = evaluateTaskDeliveryVerdict({
    expectedCriteriaIds: ["acceptance:0"],
    goalReviews: [{
      artifactId: "gr-1",
      jobId: "job-rev-1",
      blockedReasons: [],
      criteria: [{ criterion_id: "acceptance:0", assessment: "satisfied", evidence_refs: ["f1"], limitations: [] }],
    }],
    goalReviewBlockedReasons: [],
    taskResults: [{ artifactId: "tr-1", jobId: "job-1", kind: "delivery", target: "t", baseline: "v2" }],
    findings: [],
    jobs: [{ id: "job-1", type: "hub_reason", status: "succeeded", error: null }],
    rootStatus: "succeeded",
    hubPaused: false,
    hubPausedReason: null,
    planAttestationPending: false,
  });
  assert.equal(accepted.delivery_verdict, "accepted");

  // Item 2: v2 matched + delivery declaration, but NO independent review (or insufficient) -> insufficient_evidence
  const insufficient = evaluateTaskDeliveryVerdict({
    expectedCriteriaIds: ["acceptance:0"],
    goalReviews: [{
      artifactId: "gr-2",
      jobId: "job-rev-2",
      blockedReasons: [],
      criteria: [{ criterion_id: "acceptance:0", assessment: "insufficient", evidence_refs: ["f2"], limitations: ["缺少复现步骤"] }],
    }],
    goalReviewBlockedReasons: [],
    taskResults: [{ artifactId: "tr-2", jobId: "job-2", kind: "delivery", target: "t", baseline: "v2" }],
    findings: [],
    jobs: [{ id: "job-2", type: "hub_reason", status: "succeeded", error: null }],
    rootStatus: "succeeded",
    hubPaused: false,
    hubPausedReason: null,
    planAttestationPending: false,
  });
  assert.equal(insufficient.delivery_verdict, "insufficient_evidence");

  // Item 3: v2 matched + independent goal_review contradicted -> not_satisfied
  const contradicted = evaluateTaskDeliveryVerdict({
    expectedCriteriaIds: ["acceptance:0"],
    goalReviews: [{
      artifactId: "gr-3",
      jobId: "job-rev-3",
      blockedReasons: [],
      criteria: [{ criterion_id: "acceptance:0", assessment: "contradicted", evidence_refs: ["f3"], limitations: [] }],
    }],
    goalReviewBlockedReasons: [],
    taskResults: [{ artifactId: "tr-3", jobId: "job-3", kind: "delivery", target: "t", baseline: "v2" }],
    findings: [],
    jobs: [{ id: "job-3", type: "hub_reason", status: "succeeded", error: null }],
    rootStatus: "succeeded",
    hubPaused: false,
    hubPausedReason: null,
    planAttestationPending: false,
  });
  assert.equal(contradicted.delivery_verdict, "not_satisfied");

  // Finding confirmed MUST NOT bypass missing goal_review when explicit acceptance criteria exist!
  const findingWithoutGoalReview = evaluateTaskDeliveryVerdict({
    expectedCriteriaIds: ["acceptance:0"],
    goalReviews: [],
    goalReviewBlockedReasons: [],
    taskResults: [],
    findings: [{ id: "f-1", verify_status: "confirmed", severity: "high" }],
    jobs: [{ id: "job-4", type: "hub_reason", status: "succeeded", error: null }],
    rootStatus: "succeeded",
    hubPaused: false,
    hubPausedReason: null,
    planAttestationPending: false,
  });
  assert.equal(findingWithoutGoalReview.delivery_verdict, "insufficient_evidence");

  // Review #1 scope gating: findingsReadable=false MUST NOT leak confirmed or needs_human findings.
  const withoutFindingsScope = evaluateTaskDeliveryVerdict({
    expectedCriteriaIds: [],
    goalReviews: [],
    goalReviewBlockedReasons: [],
    taskResults: [],
    findings: [
      { id: "f-secret-1", verify_status: "needs_human", severity: "critical" },
      { id: "f-secret-2", verify_status: "confirmed", severity: "high" },
    ],
    jobs: [{ id: "job-5", type: "hub_reason", status: "succeeded", error: null }],
    rootStatus: "succeeded",
    hubPaused: false,
    hubPausedReason: null,
    planAttestationPending: false,
    findingsReadable: false,
  });
  assert.equal(withoutFindingsScope.delivery_verdict, "insufficient_evidence");
  assert.equal(withoutFindingsScope.needs_human_reason, null);
  assert.equal(withoutFindingsScope.verdict_sources.some((s) => s.kind === "finding_verify"), false);
  assert.match(withoutFindingsScope.verdict_reason, /findings:read/);

  // Review #4 negative case: reviewer Job mounts v3 in its workspace without citing it in a bound report ->
  // verdict stays accepted (acceptance_basis='goal_review'), while baseline MUST stay unverified & period_compliant=false!
  const reviewerAccepted = evaluateTaskDeliveryVerdict({
    expectedCriteriaIds: ["acceptance:0"],
    goalReviews: [{
      artifactId: "gr-rev-mount",
      jobId: "job-reviewer-mounted-v3",
      sourceJobIds: ["job-maker-1"],
      blockedReasons: [],
      criteria: [{ criterion_id: "acceptance:0", assessment: "satisfied", evidence_refs: ["f1"], limitations: [] }],
    }],
    goalReviewBlockedReasons: [],
    taskResults: [],
    findings: [],
    jobs: [
      { id: "job-maker-1", type: "audit", status: "succeeded", error: null },
      { id: "job-reviewer-mounted-v3", type: "verify", status: "succeeded", error: null },
    ],
    rootStatus: "succeeded",
    hubPaused: false,
    hubPausedReason: null,
    planAttestationPending: false,
  });
  assert.equal(reviewerAccepted.delivery_verdict, "accepted");
  assert.equal(reviewerAccepted.acceptance_basis, "goal_review");
  assert.deepEqual(reviewerAccepted.accepted_review_artifact_ids, ["gr-rev-mount"]);
  const contextOnlyBaseline = evaluateTaskBaselineStatus({
    expected: { declared: true, target_asset_id: null, object_key: "spec-A.md", target_version: "v3", source: "task_contract_delivery" },
    citations: [{
      source: "job_shared_asset", asset_id: "11111111-1111-1111-1111-111111111111", logical_key: "spec-A.md",
      version: 3, version_label: "v3", source_id: "job-reviewer-mounted-v3:ver-3", job_id: "job-reviewer-mounted-v3", created_at: "2026-12-19T11:00:00Z",
    }],
    catalogById: new Map(),
    catalogByKey: new Map(),
    hasContextAssetBindings: true,
  });
  assert.equal(contextOnlyBaseline.baseline_status, "unverified_missing_version");
  assert.equal(contextOnlyBaseline.actual_citation.citations.length, 0);
  assert.match(contextOnlyBaseline.baseline_reason, /作业挂载或未绑定本次验收的报告/);
});

test("#1689 Phase 2 共同平台阻塞归并：平台恢复后明确区分已恢复推进与仍受阻任务", () => {
  const basePlatform: PlatformStateSnapshot = {
    claimsPaused: false,
    claimsPauseReason: null,
    claimsPausedAt: null,
    lastPauseWindowStart: "2026-12-19T08:00:00.000Z",
    lastPauseWindowEnd: "2026-12-19T09:00:00.000Z",
    pausedWorkerCount: 0,
    pausedWorkerNames: [],
    opensandboxHealthLevel: "ok",
    opensandboxHealthError: null,
    opensandboxCreateCircuitState: "closed",
    opensandboxUploadCircuitState: "closed",
    hostDiskLevel: "ok",
  };
  const tasks: TaskBlockerInput[] = [
    {
      canvas_id: "c-resumed",
      project_id: "p1",
      project_name: "Alpha",
      title: "恢复后已继续推进的任务",
      canvas_paused: false,
      hub_paused: false,
      hub_paused_reason: null,
      jobs: [{
        id: "j-resumed",
        status: "running",
        error: null,
        created_at: "2026-12-19T08:15:00.000Z",
        claimed_at: "2026-12-19T09:02:00.000Z",
        started_at: "2026-12-19T09:02:30.000Z",
        finished_at: null,
        attempt_error_code: null,
      }],
    },
    {
      canvas_id: "c-still-blocked",
      project_id: "p1",
      project_name: "Alpha",
      title: "平台恢复后仍停滞的任务",
      canvas_paused: false,
      hub_paused: true,
      hub_paused_reason: "verify_unclosed",
      jobs: [{
        id: "j-stuck",
        status: "waiting_human",
        error: null,
        created_at: "2026-12-19T08:20:00.000Z",
        claimed_at: null,
        started_at: null,
        finished_at: null,
        attempt_error_code: null,
      }],
    },
  ];

  const groups = aggregateSharedPlatformBlockers(basePlatform, tasks);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].cause_code, "platform_claims_paused");
  assert.equal(groups[0].platform_status, "recovered");
  assert.equal(groups[0].resumed_count, 1);
  assert.equal(groups[0].still_blocked_count, 1);
  assert.equal(groups[0].resumed_tasks[0].canvas_id, "c-resumed");
  assert.equal(groups[0].still_blocked_tasks[0].canvas_id, "c-still-blocked");
});

test("#1689 Review #5 报告契约指纹与 Finding 结果身份绑定：缺 digest/错格式/旧契约均不得绑定，正例绑定通过", () => {
  const validSha = `sha256:${"a".repeat(64)}`;
  const oldContractSha = `sha256:${"b".repeat(64)}`;
  const malformedSha = "sha256:not-64-hex";

  const boundFinding: AcceptedFindingBindingMeta = {
    id: "finding-1",
    fingerprint: "fp-finding-1",
    created_at: "2026-12-19T10:00:00.000Z",
    confirmed_at: "2026-12-19T10:05:00.000Z",
    source_contract_sha256: validSha,
    source_contract_invalid: false,
    admission_contract_sha256: validSha,
  };

  // 1. Goal Review task_report positive & negative cases
  assert.equal(
    isTaskReportBoundToDelivery({
      report: {
        status: "succeeded",
        created_at: "2026-12-19T10:10:00.000Z",
        summary_json: {
          asset_citations_recorded: true,
          task_outcome: {
            result_semantics: "task_outcome_review",
            satisfied_criterion_count: 1,
            task_contract_sha256: validSha,
          },
        },
      },
      contractSha256: validSha,
      contractInvalid: false,
      acceptanceBasis: "goal_review",
      satisfiedCriteriaCount: 1,
      latestReviewMs: Date.parse("2026-12-19T10:05:00.000Z"),
      acceptedFindings: [],
    }),
    true,
    "Goal Review 报告含精确契约摘要且晚于评审应绑定",
  );

  for (const [label, taskOutcome] of [
    ["缺 task_contract_sha256", { result_semantics: "task_outcome_review", satisfied_criterion_count: 1 }],
    ["格式错误 digest", { result_semantics: "task_outcome_review", satisfied_criterion_count: 1, task_contract_sha256: malformedSha }],
    ["旧契约同版本报告", { result_semantics: "task_outcome_review", satisfied_criterion_count: 1, task_contract_sha256: oldContractSha }],
  ] as const) {
    assert.equal(
      isTaskReportBoundToDelivery({
        report: {
          status: "succeeded",
          created_at: "2026-12-19T10:10:00.000Z",
          summary_json: { asset_citations_recorded: true, task_outcome: taskOutcome },
        },
        contractSha256: validSha,
        contractInvalid: false,
        acceptanceBasis: "goal_review",
        satisfiedCriteriaCount: 1,
        latestReviewMs: Date.parse("2026-12-19T10:05:00.000Z"),
        acceptedFindings: [],
      }),
      false,
      `Goal Review 报告（${label}）必须退回背景不得绑定`,
    );
  }

  // 2. finding_verify task_report positive & negative cases
  assert.equal(
    isTaskReportBoundToDelivery({
      report: {
        status: "succeeded",
        created_at: "2026-12-19T10:10:00.000Z",
        summary_json: {
          asset_citations_recorded: true,
          confirmed_count: 1,
          task_outcome: { task_contract_sha256: validSha },
        },
      },
      contractSha256: validSha,
      contractInvalid: false,
      acceptanceBasis: "finding_verify",
      satisfiedCriteriaCount: 0,
      latestReviewMs: 0,
      acceptedFindings: [boundFinding],
    }),
    true,
    "finding_verify 任务报告含精确契约摘要与确认计数应绑定",
  );

  assert.equal(
    isTaskReportBoundToDelivery({
      report: {
        status: "succeeded",
        created_at: "2026-12-19T10:10:00.000Z",
        summary_json: {
          asset_citations_recorded: true,
          confirmed_count: 1,
        },
      },
      contractSha256: validSha,
      contractInvalid: false,
      acceptanceBasis: "finding_verify",
      satisfiedCriteriaCount: 0,
      latestReviewMs: 0,
      acceptedFindings: [boundFinding],
    }),
    false,
    "finding_verify 任务报告缺少 task_contract_sha256 必须退回背景",
  );

  // 3. finding_report positive & negative cases (must bind result identity + frozen contract digest)
  assert.equal(
    isFindingReportBoundToDelivery({
      report: {
        finding_id: "finding-1",
        status: "succeeded",
        created_at: "2026-12-19T10:10:00.000Z",
        summary_json: {
          asset_citations_recorded: true,
          finding_id: "finding-1",
          fingerprint: "fp-finding-1",
          task_outcome: { task_contract_sha256: validSha },
        },
      },
      contractSha256: validSha,
      contractInvalid: false,
      acceptanceBasis: "finding_verify",
      acceptedFinding: boundFinding,
    }),
    true,
    "finding_report 同时绑定 finding_id + fingerprint + 冻结契约摘要应通过",
  );

  for (const [label, summaryJson, findingOverride] of [
    [
      "finding_report 缺 digest",
      { asset_citations_recorded: true, finding_id: "finding-1", fingerprint: "fp-finding-1" },
      boundFinding,
    ],
    [
      "finding_report 格式错误 digest",
      { asset_citations_recorded: true, finding_id: "finding-1", fingerprint: "fp-finding-1", task_outcome: { task_contract_sha256: malformedSha } },
      boundFinding,
    ],
    [
      "finding_report 旧契约 digest",
      { asset_citations_recorded: true, finding_id: "finding-1", fingerprint: "fp-finding-1", task_outcome: { task_contract_sha256: oldContractSha } },
      boundFinding,
    ],
    [
      "finding_report 缺或错 fingerprint 结果身份",
      { asset_citations_recorded: true, finding_id: "finding-1", fingerprint: "fp-other", task_outcome: { task_contract_sha256: validSha } },
      boundFinding,
    ],
    [
      "已接受 Finding 来源作业冻结的是旧契约",
      { asset_citations_recorded: true, finding_id: "finding-1", fingerprint: "fp-finding-1", task_outcome: { task_contract_sha256: validSha } },
      { ...boundFinding, source_contract_sha256: oldContractSha },
    ],
    [
      "已接受 Finding 来源作业缺少冻结契约",
      { asset_citations_recorded: true, finding_id: "finding-1", fingerprint: "fp-finding-1", task_outcome: { task_contract_sha256: validSha } },
      { ...boundFinding, source_contract_sha256: null },
    ],
  ] as const) {
    assert.equal(
      isFindingReportBoundToDelivery({
        report: {
          finding_id: "finding-1",
          status: "succeeded",
          created_at: "2026-12-19T10:10:00.000Z",
          summary_json: summaryJson as Record<string, unknown>,
        },
        contractSha256: validSha,
        contractInvalid: false,
        acceptanceBasis: "finding_verify",
        acceptedFinding: findingOverride,
      }),
      false,
      `finding_report（${label}）必须退回背景不得计入本期达标`,
    );
  }

  // 4. goal_review finding-bound finding_report requires report timestamp >= latestReviewMs
  assert.equal(
    isFindingReportBoundToDelivery({
      report: {
        finding_id: "finding-1",
        status: "succeeded",
        created_at: "2026-12-19T10:10:00.000Z",
        summary_json: {
          asset_citations_recorded: true,
          finding_id: "finding-1",
          fingerprint: "fp-finding-1",
          task_outcome: { task_contract_sha256: validSha },
        },
      },
      contractSha256: validSha,
      contractInvalid: false,
      acceptanceBasis: "goal_review",
      latestReviewMs: Date.parse("2026-12-19T10:08:00.000Z"),
      acceptedFinding: boundFinding,
    }),
    true,
    "goal_review 显式验收该 Finding 且报告晚于评审并含精确契约摘要应绑定",
  );
  assert.equal(
    isFindingReportBoundToDelivery({
      report: {
        finding_id: "finding-1",
        status: "succeeded",
        created_at: "2026-12-19T10:06:00.000Z",
        summary_json: {
          asset_citations_recorded: true,
          finding_id: "finding-1",
          fingerprint: "fp-finding-1",
          task_outcome: { task_contract_sha256: validSha },
        },
      },
      contractSha256: validSha,
      contractInvalid: false,
      acceptanceBasis: "goal_review",
      latestReviewMs: Date.parse("2026-12-19T10:08:00.000Z"),
      acceptedFinding: boundFinding,
    }),
    false,
    "goal_review 之前的旧 finding_report 不得自动归属给本次评审",
  );

  // 5. Invalid canvas contract always fails closed
  assert.equal(
    isTaskReportBoundToDelivery({
      report: {
        status: "succeeded",
        created_at: "2026-12-19T10:10:00.000Z",
        summary_json: { asset_citations_recorded: true, task_outcome: { task_contract_sha256: validSha } },
      },
      contractSha256: null,
      contractInvalid: true,
      acceptanceBasis: "none",
      satisfiedCriteriaCount: 0,
      latestReviewMs: 0,
      acceptedFindings: [],
    }),
    false,
    "画布契约无效时报告必须 fail closed",
  );
});

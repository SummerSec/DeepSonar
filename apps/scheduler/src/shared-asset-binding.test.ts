import assert from "node:assert/strict";
import test from "node:test";
import { ListCoverageFrontierPayload } from "@deepsonar/shared-types";
import {
  DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT,
  queryJobSharedAssetsCatalog,
  selectSharedAssetsForJobVersionBinding,
} from "./domains/shared-assets/job-selection.js";
import type { SharedAssetSelection } from "./domains/shared-assets/application.js";
import { SHARED_ASSETS_READONLY_ROOT } from "./domains/shared-assets/catalog.js";
import { recordJobSharedAssets, recordSnapshotSharedAssets } from "./domains/shared-assets/application.js";
import type { sql } from "./db.js";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "33333333-3333-4333-8333-333333333333";

function makeAsset(index: number, overrides: Partial<SharedAssetSelection> = {}): SharedAssetSelection {
  const hex = index.toString(16).padStart(12, "0");
  const versionId = `44444444-4444-4444-8444-${hex}`;
  const key = `assets/item-${String(index).padStart(3, "0")}.txt`;
  return {
    asset_id: `55555555-5555-4555-8555-${hex}`,
    version_id: versionId,
    version: 1,
    scope: "project",
    project_id: PROJECT_A,
    finding_id: null,
    key,
    sha256: hex.padEnd(64, "a"),
    bytes: 512,
    content_type: "text/plain",
    origin: "agent",
    labels: {},
    summary: `合成共享资产 ${index}`,
    updated_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    version_created_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/${key}`,
    classification: {
      domains: [],
      kinds: [],
      platforms: [],
      suggestions: { domains: [], kinds: [], platforms: [] },
      revision: 0,
    },
    classification_revision: 0,
    initial_delivery: false,
    delivery_mode: "candidate",
    selection_reason: "scope_candidate",
    selection_basis: ["scope_candidate"],
    ...overrides,
  };
}

test("P5: 消除 job_shared_asset_versions 盲挂写放大（非消费角色零盲挂、显式输入保留、Worker 有界裁剪且不破坏目录查询）", async () => {
  const catalog210: SharedAssetSelection[] = [];
  for (let i = 1; i <= 210; i++) {
    catalog210.push(makeAsset(i, {
      origin: i <= 10 ? "human" : "agent",
      scope: i <= 5 ? "platform" : "project",
    }));
  }
  const explicitAsset = makeAsset(999, {
    key: "inputs/explicit-target.bin",
    origin: "human",
    initial_delivery: false,
    selection_reason: "explicit_user_input",
    selection_basis: ["explicit_user_input"],
  });
  const findingAsset = makeAsset(998, {
    key: "poc/finding-evidence.bin",
    scope: "finding",
    finding_id: "66666666-6666-4666-8666-666666666666",
    origin: "agent",
    initial_delivery: true,
    delivery_mode: "delivered",
    selection_reason: "finding_association",
    selection_basis: ["finding_association"],
  });

  // 1. hub_reason (catalog_readonly) 无显式输入：0 行写入 job_shared_asset_versions
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(catalog210, { isolationMode: "catalog_readonly" }),
    [],
  );

  // 2. hub_reason 携带显式 shared_asset_inputs：仅写入显式输入那 1 行，绝不盲挂其余 210 行
  const hubWithExplicit = selectSharedAssetsForJobVersionBinding(
    [...catalog210, explicitAsset],
    { isolationMode: "catalog_readonly" },
  );
  assert.deepEqual(hubWithExplicit.map((item) => item.version_id), [explicitAsset.version_id]);

  // 3. goal_dispatcher (system_asset_free) 与 verify_finding (independent_review 无核准归档)：0 行写入
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(catalog210, { isolationMode: "system_asset_free" }),
    [],
  );
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(catalog210, { isolationMode: "independent_review" }),
    [],
  );
  // verify_finding 仅写入经独立性核准的初始交付/Finding 归档，不盲挂其余候选
  const verifyApproved = selectSharedAssetsForJobVersionBinding(
    [...catalog210, findingAsset],
    { isolationMode: "independent_review" },
  );
  assert.deepEqual(verifyApproved.map((item) => item.version_id), [findingAsset.version_id]);

  // report 隔离模式仅写入显式绑定/初始交付来源（report_bound_source / initial_delivery），不写被裁剪为 scope_candidate 的候选
  const reportBoundAsset = makeAsset(997, {
    key: "reports/bound.txt",
    origin: "human",
    initial_delivery: true,
    delivery_mode: "delivered",
    selection_reason: "report_bound_source",
    selection_basis: ["report_bound_source"],
  });
  const reportTrimmedCandidate = makeAsset(996, {
    key: "reports/trimmed.txt",
    origin: "human",
    initial_delivery: false,
    delivery_mode: "candidate",
    selection_reason: "scope_candidate",
    selection_basis: ["scope_candidate"],
  });
  assert.deepEqual(
    selectSharedAssetsForJobVersionBinding(
      [reportBoundAsset, reportTrimmedCandidate],
      { isolationMode: "report" },
    ).map((item) => item.version_id),
    [reportBoundAsset.version_id],
  );

  // 4. 业务 Worker (standard) 未显式指定时：有界裁剪至 DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT (32)，
  // 且人工/系统资产优先于 Agent 产出、最近版本优先；同时显式输入与 Finding 关联不受上限裁剪。
  const workerBound = selectSharedAssetsForJobVersionBinding(
    [...catalog210, explicitAsset, findingAsset],
    { isolationMode: "standard" },
  );
  assert.equal(workerBound.length, 2 + DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT);
  assert.equal(workerBound[0]?.version_id, explicitAsset.version_id);
  assert.equal(workerBound[1]?.version_id, findingAsset.version_id);
  const workerScopeOnly = workerBound.slice(2);
  // 10 个 human 资产全部优先于 agent 资产保留
  assert.equal(workerScopeOnly.filter((item) => item.origin === "human").length, 10);
  // 剩余 22 个取最新 agent 资产（编号 210..189）
  assert.equal(workerScopeOnly.some((item) => item.key === "assets/item-210.txt"), true);
  assert.equal(workerScopeOnly.some((item) => item.key === "assets/item-011.txt"), false);

  // 5. Hub/Worker 冻结快照仍保留完整目录供 list_shared_assets 按需检索（不破坏 ADR-0033 目录发现）
  const catalogResult = queryJobSharedAssetsCatalog({
    snapshot: {
      shared_assets: catalog210,
      shared_assets_revision: "rev-210",
      shared_assets_isolation_mode: "catalog_readonly",
      shared_assets_policy: {
        policy_version: "phase-b.selection-policy/v1",
        isolation_mode: "catalog_readonly",
        can_list_catalog: true,
        can_request_assets: false,
        allow_initial_delivery: false,
        expose_prompt_hint: true,
        initial_delivery_version_ids: [],
        explicitly_associated_version_ids: [],
      },
      platform_tools: ["list_shared_assets"],
    },
    rawInput: { limit: 10 },
  });
  assert.equal(catalogResult.total, 210);
  assert.equal(catalogResult.assets.length, 10);
  assert.ok(catalogResult.assets.every((item) => !("read_path" in item)));

  // 6. recordSnapshotSharedAssets 与 recordJobSharedAssets 批量单次 INSERT，且 catalog_readonly 零写库
  let insertCalls = 0;
  let insertedRowCount = 0;
  const mockDb = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs")) {
        return [{ type: "hub_reason", isolation_mode: "catalog_readonly" }];
      }
      if (text.includes("INSERT INTO job_shared_asset_versions")) {
        insertCalls += 1;
        const rows = values[0];
        if (Array.isArray(rows)) insertedRowCount += rows.length;
      }
      return [];
    },
    {
      // 模拟 postgres.js `db(rows, ...cols)` 批量 helper
    },
  );
  const taggedDb = new Proxy(mockDb, {
    apply(_target, _thisArg, argArray) {
      if (Array.isArray(argArray[0]) && !("raw" in argArray[0])) {
        return argArray[0];
      }
      return (mockDb as (...args: unknown[]) => unknown)(...argArray);
    },
  }) as unknown as typeof sql;

  await recordSnapshotSharedAssets(taggedDb, JOB_ID, {
    shared_assets: catalog210,
    shared_assets_isolation_mode: "catalog_readonly",
  });
  assert.equal(insertCalls, 0, "catalog_readonly 无显式输入时应 0 次 INSERT");

  await recordJobSharedAssets(taggedDb, JOB_ID, catalog210);
  assert.equal(insertCalls, 0, "recordJobSharedAssets 兜底识别 jobs.isolation_mode=catalog_readonly 时亦应 0 次 INSERT");

  await recordSnapshotSharedAssets(taggedDb, JOB_ID, {
    shared_assets: catalog210,
    shared_assets_isolation_mode: "standard",
  });
  assert.equal(insertCalls, 1, "standard Worker 应单次批量 INSERT");
  assert.equal(insertedRowCount, DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT);
});

test("覆盖前沿默认限定当前画布，仅允许受控 scope=project，禁止覆盖 project_id/canvas_id", () => {
  const page = { status: "untested", surface_kind: "module", limit: 10, offset: 0 };
  assert.deepEqual(ListCoverageFrontierPayload.parse(page), page);
  assert.deepEqual(
    ListCoverageFrontierPayload.parse({ ...page, scope: "project", q: "auth" }),
    { ...page, scope: "project", q: "auth" },
  );
  for (const extra of [{ scope: "global" }, { project_id: PROJECT_A }, { canvas_id: "other" }, { q: "auth" }]) {
    assert.equal(ListCoverageFrontierPayload.safeParse({ ...page, ...extra }).success, false);
  }
});

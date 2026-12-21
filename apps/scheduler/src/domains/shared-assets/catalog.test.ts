import assert from "node:assert/strict";
import test from "node:test";
import { filterFrozenSharedAssets } from "../../platform-control-skill.js";
import {
  SHARED_ASSETS_READONLY_ROOT,
  SHARED_ASSETS_WORKSPACE_CATALOG,
  buildJobSharedAssetCatalog,
} from "./catalog.js";

test("buildJobSharedAssetCatalog strips blob_uri and adds read_path + summary + updated_at + access guide", () => {
  const catalog = buildJobSharedAssetCatalog({
    revision: "abc",
    assets: [{
      key: "scripts/repro.sh",
      mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/repro.sh`,
      blob_uri: "shared-assets/sha256/aa/" + "a".repeat(64),
      sha256: "a".repeat(64),
      scope: "project",
      summary: "复现支付越权脚本",
      updated_at: "2026-12-14T10:00:00.000Z",
    }],
  });
  assert.equal(catalog.version, 1);
  assert.equal(catalog.revision, "abc");
  assert.equal(catalog.readonly, true);
  assert.equal(catalog.readonly_root, SHARED_ASSETS_READONLY_ROOT);
  assert.equal(catalog.access.how, "list_then_request_or_read_delivered");
  assert.equal(catalog.assets.length, 1);
  assert.equal(catalog.assets[0]?.key, "scripts/repro.sh");
  assert.equal(catalog.assets[0]?.read_path, catalog.assets[0]?.mount_path);
  assert.equal(catalog.assets[0]?.summary, "复现支付越权脚本");
  assert.equal(catalog.assets[0]?.updated_at, "2026-12-14T10:00:00.000Z");
  assert.equal("blob_uri" in (catalog.assets[0] as object), false);
  assert.match(SHARED_ASSETS_WORKSPACE_CATALOG, /\.deepsonar\/shared-assets-catalog\.json$/);
});

test("filterFrozenSharedAssets omits read_path and mount_path for undelivered candidates and reports counts", () => {
  const deliveredVersion = "11111111-1111-4111-8111-111111111111";
  const pendingVersion = "22222222-2222-4222-8222-222222222222";
  const catalog = buildJobSharedAssetCatalog({
    revision: "rev-2",
    candidateCount: 2,
    onDemandEnabled: true,
    assets: [
      {
        version_id: deliveredVersion,
        key: "scripts/delivered.sh",
        mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/delivered.sh`,
        sha256: "a".repeat(64),
        scope: "project",
      },
      {
        version_id: pendingVersion,
        key: "scripts/pending.sh",
        mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/pending.sh`,
        sha256: "b".repeat(64),
        scope: "project",
      },
    ],
  });
  const result = filterFrozenSharedAssets(catalog as unknown as Record<string, unknown>, {}, {
    deliveredVersionIds: new Set([deliveredVersion]),
    deliveredReadPaths: new Map([[deliveredVersion, `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/delivered.sh`]]),
    canRequestAssets: true,
  });
  assert.equal(result.candidate_count, 2);
  assert.equal(result.delivered_count, 1);
  assert.equal(result.can_request_assets, true);
  const assets = result.assets as Array<Record<string, unknown>>;
  const delivered = assets.find((item) => item.version_id === deliveredVersion)!;
  const pending = assets.find((item) => item.version_id === pendingVersion)!;
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.read_path, `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/delivered.sh`);
  assert.equal(delivered.mount_path, `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/delivered.sh`);
  assert.equal(pending.delivered, false);
  assert.equal("read_path" in pending, false);
  assert.equal("mount_path" in pending, false);
});

test("buildJobSharedAssetCatalog initialDeliveryOnly excludes undelivered candidates from static catalog", () => {
  const catalog = buildJobSharedAssetCatalog({
    revision: "rev-b",
    initialDeliveryOnly: true,
    assets: [
      {
        version_id: "11111111-1111-4111-8111-111111111111",
        key: "delivered/input.apk",
        mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/delivered/input.apk`,
        sha256: "a".repeat(64),
        scope: "project",
        initial_delivery: true,
        delivery_mode: "delivered",
      },
      {
        version_id: "22222222-2222-4222-8222-222222222222",
        key: "candidate/other.apk",
        mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/candidate/other.apk`,
        sha256: "b".repeat(64),
        scope: "project",
        initial_delivery: false,
        delivery_mode: "candidate",
      },
    ],
  });
  assert.equal(catalog.scope, "initial_delivery_only");
  assert.deepEqual(catalog.assets.map((item) => item.key), ["delivered/input.apk"]);
  assert.equal(catalog.assets[0]?.read_path, `${SHARED_ASSETS_READONLY_ROOT}/project/delivered/input.apk`);
});

test("filterFrozenSharedAssets filters by query and labels and supports newest sorting", () => {
  const catalog: Record<string, unknown> = {
    version: 1,
    assets: [
      {
        key: "recon/a-domains.json",
        scope: "project",
        summary: "子域名全量清单",
        labels: { kind: "recon", domain: "api" },
        updated_at: "2026-12-10T08:00:00.000Z",
      },
      {
        key: "recon/b-auth.md",
        scope: "project",
        summary: "登录与 OAuth 认证入口",
        labels: { kind: "auth", domain: "sso" },
        updated_at: "2026-12-14T09:00:00.000Z",
      },
      {
        key: "platform/wordlist.txt",
        scope: "platform",
        summary: "通用字典",
        labels: { kind: "wordlist" },
        updated_at: "2026-12-12T08:00:00.000Z",
      },
    ],
  };

  const keysOf = (result: Record<string, unknown>) =>
    (result.assets as Array<{ key: string }>).map((item) => item.key);

  const byQuery = filterFrozenSharedAssets(catalog, { query: "oauth" });
  assert.equal(byQuery.total, 1);
  assert.deepEqual(keysOf(byQuery), ["recon/b-auth.md"]);

  const byLabel = filterFrozenSharedAssets(catalog, { labels: { kind: "recon", domain: "api" } });
  assert.equal(byLabel.total, 1);
  assert.deepEqual(keysOf(byLabel), ["recon/a-domains.json"]);

  const newest = filterFrozenSharedAssets(catalog, { sort: "newest" });
  assert.deepEqual(keysOf(newest), [
    "recon/b-auth.md",
    "platform/wordlist.txt",
    "recon/a-domains.json",
  ]);

  const byKey = filterFrozenSharedAssets(catalog, { sort: "key", limit: 2, offset: 1 });
  assert.equal(byKey.total, 3);
  assert.equal(byKey.next_offset, null);
  assert.deepEqual(keysOf(byKey), [
    "recon/a-domains.json",
    "recon/b-auth.md",
  ]);
});

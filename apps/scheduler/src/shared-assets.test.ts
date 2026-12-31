import assert from "node:assert/strict";
import test from "node:test";
import {
  ListSharedAssetsPayload,
  PublishSharedAssetPayload,
  SharedAssetInputRef,
  SharedAssetInputsList,
} from "@deepsonar/shared-types";
import {
  SHARED_ASSET_PREVIEW_MAX_BYTES,
  buildSharedAssetPreview,
  findSharedAssetPathConflict,
  mountPathFor,
  normalizeAssetKey,
  sharedAssetMetadataEtag,
  sharedAssetPathConflictMessage,
  validateAssetContentType,
} from "./domains/shared-assets/index.js";
import { quotaKey } from "./domains/shared-assets/upload-storage.js";
import { MAX_RELATED_FINDING_IDS, parseRelatedFindingIds } from "./core.js";

test("shared asset keys and mount paths reject traversal and host paths", () => {
  assert.equal(normalizeAssetKey("scripts/reproduce.sh"), "scripts/reproduce.sh");
  assert.equal(normalizeAssetKey("/docs/range.md"), "docs/range.md");
  for (const value of ["../secret", "a/../b", "a//b", ".", "C:\\secret", "a\0b"]) {
    assert.throws(() => normalizeAssetKey(value), /invalid_asset_key/);
  }
  assert.equal(
    mountPathFor("finding", "123e4567-e89b-12d3-a456-426614174000", "poc/run.sh"),
    "/workspace/.deepsonar/shared/finding/123e4567-e89b-12d3-a456-426614174000/poc/run.sh",
  );
});

test("#1144 同一挂载命名空间内的文件/目录前缀冲突在发布期即可判定", () => {
  // 子路径先到：`a/b.json/c.csv` 命中已发布文件 `a/b.json`。
  const descendant = findSharedAssetPathConflict("a/b.json/c.csv", ["a/b.json", "other/x.csv"]);
  assert.deepEqual(descendant, { key: "a/b.json", direction: "ancestor" });
  assert.match(sharedAssetPathConflictMessage("a/b.json/c.csv", descendant!), /shared_asset_path_conflict/);
  assert.match(sharedAssetPathConflictMessage("a/b.json/c.csv", descendant!), /a\/b\.json/);

  // 文件后到：新键 `a/b.json` 会成为既有 `a/b.json/c.csv` 的目录。
  const ancestor = findSharedAssetPathConflict("a/b.json", ["a/b.json/c.csv"]);
  assert.deepEqual(ancestor, { key: "a/b.json/c.csv", direction: "descendant" });
  assert.match(sharedAssetPathConflictMessage("a/b.json", ancestor!), /a\/b\.json\/c\.csv/);

  // 同键（版本追加场景）、仅仅共享字符串前缀、以及不同命名空间的同名前缀都不算冲突。
  assert.equal(findSharedAssetPathConflict("a/b.json", ["a/b.json"]), null);
  assert.equal(findSharedAssetPathConflict("a/b.json", ["a/b.json2", "a/b.json.bak"]), null);
  assert.equal(findSharedAssetPathConflict("project/a/b.json", ["finding/x/a/b.json"]), null);
  assert.equal(findSharedAssetPathConflict("a", ["b/c"]), null);
});

test("#2043 父子路径按完整目录段匹配，作用域锁按 UUID 归一", () => {
  for (const key of ["a/🔥", "a/𠮷"]) {
    const child = `${key}/dir/file.txt`;
    assert.deepEqual(findSharedAssetPathConflict(child, [key]), { key, direction: "ancestor" });
    assert.deepEqual(findSharedAssetPathConflict(key, [child]), { key: child, direction: "descendant" });
    assert.equal(findSharedAssetPathConflict(key, [`${key}2/file.txt`]), null);
  }
  const id = "123e4567-e89b-12d3-a456-426614174000";
  assert.equal(quotaKey({ type: "project", projectId: id.toUpperCase() }), `project:${id}`);
  assert.equal(quotaKey({ type: "finding", findingId: id.toUpperCase() }), `finding:${id}`);
});

test("Agent publish schema is strict and cannot publish platform-owned runtime files", () => {
  assert.equal(PublishSharedAssetPayload.parse({ scope: "project", source_path: "/workspace/dist/app.jar", key: "dist/app.jar" }).scope, "project");
  assert.equal(
    PublishSharedAssetPayload.parse({
      scope: "project",
      source_path: "/workspace/recon/apis.json",
      key: "recon/apis.json",
      summary: " 支付接口清单 ",
    }).summary,
    "支付接口清单",
  );
  assert.throws(() => PublishSharedAssetPayload.parse({ scope: "project", source_path: "/workspace/a", key: "a", summary: "   " }));
  assert.throws(() => PublishSharedAssetPayload.parse({ scope: "project", source_path: "/workspace/a", key: "a", summary: "x".repeat(201) }));
  assert.throws(() => PublishSharedAssetPayload.parse({ scope: "platform", source_path: "/workspace/a", key: "a" }));
  for (const source_path of [
    "/workspace/.deepsonar/runtime-manifest.json",
    "/workspace/.deepsonar-home/.claude/session.jsonl",
    "/workspace/.deepsonar/shared/project/a",
    "/workspace/.claude/settings.json",
    "/workspace/.codex/config.toml",
    "/workspace/.opencode/config.json",
  ]) {
    assert.throws(() => PublishSharedAssetPayload.parse({ scope: "project", source_path, key: "a" }));
  }
  assert.throws(() => PublishSharedAssetPayload.parse({ scope: "project", source_path: "/etc/passwd", key: "a" }));
  assert.throws(() => PublishSharedAssetPayload.parse({ scope: "project", source_path: "/workspace/a", key: "a", extra: true }));
});

test("shared asset content_type is format-agnostic and only normalizes the MIME token", () => {
  assert.equal(validateAssetContentType("application/x-sh", "scripts/run.sh"), "application/x-sh");
  assert.equal(validateAssetContentType("text/x-shellscript", "scripts/run.sh"), "text/x-shellscript");
  assert.equal(validateAssetContentType("text/x-python; charset=utf-8", "poc/reproduce.py"), "text/x-python");
  assert.equal(validateAssetContentType("text/x-c++", "poc/harness.cpp"), "text/x-c++");
  assert.equal(validateAssetContentType("application/octet-stream", "payload.exe"), "application/octet-stream");
  assert.equal(validateAssetContentType("application/zip", "payload.txt"), "application/zip");
  assert.equal(validateAssetContentType("application/vnd.android.package-archive", "app.apk"), "application/vnd.android.package-archive");
  assert.equal(validateAssetContentType("", "no-type.bin"), "application/octet-stream");
  assert.throws(() => validateAssetContentType("not a mime", "a.bin"), /invalid_asset_content_type/);
  assert.throws(() => validateAssetContentType("text/plain\n", "a.txt"), /invalid_asset_content_type/);
});

test("shared asset catalog queries are explicitly paginated and accept bounded filters", () => {
  assert.deepEqual(ListSharedAssetsPayload.parse({ limit: 25, offset: 50 }), { limit: 25, offset: 50 });
  assert.deepEqual(
    ListSharedAssetsPayload.parse({
      scope: "project",
      query: " auth ",
      labels: { kind: "api", env: "prod" },
      sort: "newest",
      limit: 10,
      offset: 0,
    }),
    {
      scope: "project",
      query: "auth",
      labels: { kind: "api", env: "prod" },
      sort: "newest",
      limit: 10,
      offset: 0,
    },
  );
  assert.deepEqual(
    ListSharedAssetsPayload.parse({
      scope: "project",
      kinds: ["package", "api"],
      platforms: ["android", "ios"],
      prefer: {
        kinds: ["安装包"],
        platforms: ["安卓"],
        keywords: ["支付", "apk"],
        prefer_newest: true,
      },
      sort: "relevance",
      cursor: "eyJ2IjoxfQ",
      limit: 20,
      offset: 0,
    }),
    {
      scope: "project",
      kinds: ["package", "api"],
      platforms: ["android", "ios"],
      prefer: {
        kinds: ["安装包"],
        platforms: ["安卓"],
        keywords: ["支付", "apk"],
        prefer_newest: true,
      },
      sort: "relevance",
      cursor: "eyJ2IjoxfQ",
      limit: 20,
      offset: 0,
    },
  );
  assert.throws(() => ListSharedAssetsPayload.parse({ kinds: ["unknown_kind"] }));
  assert.throws(() => ListSharedAssetsPayload.parse({ domains: ["web"] }));
  assert.throws(() => ListSharedAssetsPayload.parse({ unclassified: ["platforms"] }));
  assert.throws(() => ListSharedAssetsPayload.parse({ match: "suggested" }));
  assert.throws(() => ListSharedAssetsPayload.parse({ prefer: { extra: true } }));
  assert.throws(() => ListSharedAssetsPayload.parse({ project_id: "123e4567-e89b-12d3-a456-426614174000" }));
  assert.throws(() => ListSharedAssetsPayload.parse({ limit: 101 }));
  assert.throws(() => ListSharedAssetsPayload.parse({ offset: -1 }));
  assert.throws(() => ListSharedAssetsPayload.parse({ sort: "size" }));
  assert.throws(() => ListSharedAssetsPayload.parse({ query: "x".repeat(201) }));
  assert.throws(() => ListSharedAssetsPayload.parse({ unexpected: true }));
});

test("shared_asset_inputs schema requires version_id + 64-hex sha256 and enforces upper bound of 50", () => {
  const validItem = {
    version_id: "123e4567-e89b-12d3-a456-426614174000",
    content_sha256: "A".repeat(64),
  };
  assert.deepEqual(SharedAssetInputRef.parse(validItem), {
    version_id: "123e4567-e89b-12d3-a456-426614174000",
    content_sha256: "a".repeat(64),
  });
  assert.equal(SharedAssetInputsList.parse([validItem]).length, 1);
  assert.throws(() => SharedAssetInputRef.parse({ version_id: "not-a-uuid", content_sha256: "a".repeat(64) }));
  assert.throws(() => SharedAssetInputRef.parse({ version_id: validItem.version_id, content_sha256: "short" }));
  assert.throws(() => SharedAssetInputRef.parse({ ...validItem, extra: 1 }));
  assert.throws(() => SharedAssetInputsList.parse(Array.from({ length: 51 }, () => validItem)));
});

test("buildSharedAssetPreview classifies text/markdown/json, truncates on UTF-8 boundary, and rejects binaries", () => {
  const metaFor = (logical_key: string, content_type: string, bytes: Buffer) => ({
    id: "11111111-1111-4111-8111-111111111111",
    logical_key,
    version: 1,
    metadata_etag: sharedAssetMetadataEtag(1, {}),
    content_sha256: "a".repeat(64),
    content_type,
    total_bytes: bytes.byteLength,
  });

  const mdBytes = Buffer.from("# 标题\n正文", "utf8");
  const md = buildSharedAssetPreview(metaFor("docs/summary.md", "text/markdown", mdBytes), mdBytes);
  assert.equal(md.previewable, true);
  assert.equal(md.format, "markdown");
  assert.equal(md.truncated, false);
  assert.equal(md.content, "# 标题\n正文");

  const jsonBytes = Buffer.from('{"ok":true}', "utf8");
  const json = buildSharedAssetPreview(metaFor("recon/endpoints.json", "application/json", jsonBytes), jsonBytes);
  assert.equal(json.previewable, true);
  assert.equal(json.format, "json");

  const pyBytes = Buffer.from("print(1)\n", "utf8");
  const py = buildSharedAssetPreview(metaFor("poc/run.py", "application/octet-stream", pyBytes), pyBytes);
  assert.equal(py.previewable, true);
  assert.equal(py.format, "text");

  const emptyBytes = Buffer.alloc(0);
  const empty = buildSharedAssetPreview(metaFor("empty.txt", "text/plain", emptyBytes), emptyBytes);
  assert.equal(empty.previewable, true);
  assert.equal(empty.content, "");
  assert.equal(empty.truncated, false);

  const big = Buffer.from("中".repeat(50_000), "utf8");
  const clipped = buildSharedAssetPreview(metaFor("big/notes.md", "text/markdown", big), big);
  assert.equal(clipped.previewable, true);
  assert.equal(clipped.format, "markdown");
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.total_bytes, big.length);
  assert.ok(clipped.preview_bytes <= SHARED_ASSET_PREVIEW_MAX_BYTES);
  assert.ok(clipped.preview_bytes % 3 === 0);
  assert.equal(clipped.content?.includes("\uFFFD"), false);

  const archiveBytes = Buffer.from("fake", "utf8");
  const archive = buildSharedAssetPreview(metaFor("bundle/app.tar.gz", "application/gzip", archiveBytes), archiveBytes);
  assert.equal(archive.previewable, false);
  assert.equal(archive.format, "binary");
  assert.ok(archive.reason);

  const nulBuf = Buffer.from([0x61, 0x00, 0x62]);
  const nulBytes = buildSharedAssetPreview(metaFor("fake.txt", "text/plain", nulBuf), nulBuf);
  assert.equal(nulBytes.previewable, false);
  assert.equal(nulBytes.format, "binary");

  const badUtf8Buf = Buffer.from([0xff, 0xfe, 0x80]);
  const invalidUtf8 = buildSharedAssetPreview(metaFor("bad.txt", "text/plain", badUtf8Buf), badUtf8Buf);
  assert.equal(invalidUtf8.previewable, false);
  assert.equal(invalidUtf8.format, "binary");
});

test("related Finding declarations are bounded, canonical, and normalized before snapshot selection", () => {
  const ids = [
    "123E4567-E89B-12D3-A456-426614174000",
    "223e4567-e89b-12d3-a456-426614174000",
  ];
  assert.deepEqual(parseRelatedFindingIds({ related_finding_ids: ids }), ids.map((id) => id.toLowerCase()));
  assert.deepEqual(parseRelatedFindingIds({}), []);
  assert.throws(() => parseRelatedFindingIds({ related_finding_ids: "not-an-array" }), /related_finding_ids_invalid/);
  assert.throws(
    () => parseRelatedFindingIds({ related_finding_ids: Array.from({ length: MAX_RELATED_FINDING_IDS + 1 }, () => ids[0]) }),
    /related_finding_ids_invalid/,
  );
  assert.throws(() => parseRelatedFindingIds({ related_finding_ids: [ids[0], ids[0].toLowerCase()] }), /related_finding_ids_duplicate/);
  assert.throws(() => parseRelatedFindingIds({ related_finding_ids: [" 123e4567-e89b-12d3-a456-426614174000"] }), /related_finding_ids_invalid/);
});

test("sharedAssetMetadataEtag canonicalizes label keys and changes on summary, label, metadata, or version mutation", () => {
  const base = sharedAssetMetadataEtag(1, { b: "2", a: "1" });
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(base, sharedAssetMetadataEtag(1, { a: "1", b: "2" }));
  assert.equal(
    sharedAssetMetadataEtag(1, { a: "1" }, { lifecycle: "canvas_artifact", artifactRole: "evidence", domainTags: ["Web", "api", "web"] }),
    sharedAssetMetadataEtag(1, { a: "1" }, { lifecycle: "canvas_artifact", artifactRole: "evidence", domainTags: ["api", "web"] }),
  );
  assert.notEqual(base, sharedAssetMetadataEtag(1, { a: "1", b: "2", summary: "新摘要" }));
  assert.notEqual(base, sharedAssetMetadataEtag(1, { a: "1", b: "3" }));
  assert.notEqual(base, sharedAssetMetadataEtag(2, { a: "1", b: "2" }));
  assert.notEqual(base, sharedAssetMetadataEtag(1, { b: "2", a: "1" }, { lifecycle: "canvas_artifact" }));
  assert.notEqual(base, sharedAssetMetadataEtag(1, { b: "2", a: "1" }, { artifactRole: "harness" }));
  assert.notEqual(base, sharedAssetMetadataEtag(1, { b: "2", a: "1" }, { domainTags: ["harmony"] }));
});

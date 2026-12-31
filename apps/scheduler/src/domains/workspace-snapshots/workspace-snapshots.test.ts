import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  ANALYSIS_CONTEXT_MOUNT_PATH,
  BUILD_AND_INDEX_CACHE_MOUNT_PATH,
  ListWorkspaceSnapshotsPayload,
  ProjectWorkspaceSnapshotListQuerySchema,
  SOURCE_BASELINE_MOUNT_PATH,
  WorkspaceSnapshotBenchmarkManifest,
  WorkspaceSnapshotFrozenRef,
} from "@deepsonar/shared-types";
import { listProjectWorkspaceSnapshots } from "./application.js";
import { NoopWorkspaceSnapshotVolumeManager } from "@deepsonar/runtime-sandbox";
import { registerWorkspaceSnapshotRoutes } from "./routes.js";
import { controlInputRejectionFields } from "../../control-input.js";
import { controlRuntimeRejection } from "../platform-api/repair.js";
import {
  collectRoleVisibleWorkspaceSnapshotsPage,
  workspaceSnapshotControlError,
  filterWorkspaceSnapshotsForRole,
  type WorkspaceSnapshotFilterRow,
} from "./runtime-bridge.js";
import {
  assertWorkspaceSnapshotBlobUri,
  LocalBlobStore,
  workspaceSnapshotBlobUri,
} from "../../blob-store/index.js";
import {
  inspectAndNormalizeWorkspaceSnapshotArchive,
  packDirectoryToWorkspaceSnapshotArchive,
  packFilesToWorkspaceSnapshotArchive,
} from "./archive.js";
import {
  cleanupWorkspaceSnapshotVolume,
  withWorkspaceSnapshotMountLock,
  WorkspaceSnapshotLifecycleConflictError,
  type WorkspaceSnapshotLifecycleSession,
} from "./lifecycle.js";
import {
  assertSnapshotAccessAllowed,
  assertWorkspaceSnapshotAllowedForRole,
  detectEmbeddedCredentialsInContent,
  detectForbiddenSnapshotPath,
  mountPathForWorkspaceSnapshot,
  normalizeSnapshotEntryPath,
  WorkspaceSnapshotError,
  type WorkspaceSnapshotLimits,
} from "./policy.js";

const DEFAULT_LIMITS: WorkspaceSnapshotLimits = {
  maxArchiveBytes: 4 * 1024 * 1024,
  maxUnpackedBytes: 16 * 1024 * 1024,
  maxFileCount: 500,
  maxPathDepth: 16,
  maxCompressionRatio: 20,
};

function makeFakeSession(handler: (sqlText: string, values: unknown[]) => Array<Record<string, unknown>>): WorkspaceSnapshotLifecycleSession {
  return {
    query: async (strings, ...values) => handler(strings.join("?"), values),
    close: async () => undefined,
  };
}

test("#2042 publish_workspace_snapshot 清理隔离返回 503，同一请求可重试，无需修改目录", () => {
  const error = workspaceSnapshotControlError(new WorkspaceSnapshotError(
    "workspace_snapshot_blob_gc_pending", "清理结果待核实", { statusCode: 503 },
  ));
  const fields = controlInputRejectionFields(error);
  const body = controlRuntimeRejection({
    operation: "publish_workspace_snapshot", code: fields.errorCode, message: error.message, ...fields,
  });
  assert.equal(fields.statusCode, 503);
  assert.equal(fields.path, undefined);
  assert.equal(body.error_code, "workspace_snapshot_blob_gc_pending");
  assert.equal(body.retryable, true);
  assert.equal(body.repair.category, "transient_retryable");
  assert.doesNotMatch(JSON.stringify(body), /source_dir|invalid_payload|model_correctable/);
});

test("unified access policy enforces project+canvas scope and blocks revoked content/freeze/provision", () => {
  const projectA = randomUUID();
  const projectB = randomUUID();
  const snapshot = {
    project_id: projectA,
    canvas_id: "canvas-a",
    kind: "source_baseline",
    status: "active" as const,
    content_sha256: "a".repeat(64),
  };

  assert.doesNotThrow(() =>
    assertSnapshotAccessAllowed({
      snapshot,
      expectedProjectId: projectA,
      expectedCanvasId: "canvas-a",
      mode: "content",
      expectedSha256: "a".repeat(64),
      actorProjectScope: projectA,
    }),
  );

  // 同项目跨 Canvas 越权拒绝
  assert.throws(
    () =>
      assertSnapshotAccessAllowed({
        snapshot,
        expectedProjectId: projectA,
        expectedCanvasId: "canvas-b",
        mode: "metadata",
      }),
    (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_scope_forbidden",
  );

  // 跨项目拒绝
  assert.throws(
    () =>
      assertSnapshotAccessAllowed({
        snapshot,
        expectedProjectId: projectB,
        expectedCanvasId: "canvas-a",
        mode: "freeze",
      }),
    (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_scope_forbidden",
  );

  // 撤销后允许元数据审计，但阻止 content / freeze / provision 新字节交付
  const revoked = { ...snapshot, status: "revoked" as const };
  assert.doesNotThrow(() =>
    assertSnapshotAccessAllowed({
      snapshot: revoked,
      expectedProjectId: projectA,
      expectedCanvasId: "canvas-a",
      mode: "metadata",
    }),
  );
  for (const mode of ["content", "freeze", "provision"] as const) {
    assert.throws(
      () =>
        assertSnapshotAccessAllowed({
          snapshot: revoked,
          expectedProjectId: projectA,
          expectedCanvasId: "canvas-a",
          mode,
        }),
      (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_revoked",
    );
  }
});

test("role and provenance boundaries admit all 3 kinds for workers, block analysis_context and agent caches for review/verify", () => {
  // Worker 角色允许三类只读快照
  assert.equal(assertWorkspaceSnapshotAllowedForRole("role", "explore", "source_baseline", "agent"), "source_baseline");
  assert.equal(assertWorkspaceSnapshotAllowedForRole("role", "analyze", "build_and_index_cache", "agent"), "build_and_index_cache");
  assert.equal(assertWorkspaceSnapshotAllowedForRole("role", "audit", "analysis_context", "agent"), "analysis_context");

  // 独立复核角色（review / verify）允许 source_baseline 与受控预处理来源（human/system）的缓存
  assert.equal(assertWorkspaceSnapshotAllowedForRole("role", "review", "source_baseline", "agent"), "source_baseline");
  assert.equal(assertWorkspaceSnapshotAllowedForRole("system", "verify", "source_baseline", "human"), "source_baseline");
  assert.equal(assertWorkspaceSnapshotAllowedForRole("role", "review", "build_and_index_cache", "human"), "build_and_index_cache");
  assert.equal(assertWorkspaceSnapshotAllowedForRole("system", "verify", "build_and_index_cache", "system"), "build_and_index_cache");

  // 独立复核角色永远禁止 analysis_context（无论来源）
  for (const origin of ["human", "agent", "system"] as const) {
    assert.throws(
      () => assertWorkspaceSnapshotAllowedForRole("role", "review", "analysis_context", origin),
      (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_role_forbidden",
    );
    assert.throws(
      () => assertWorkspaceSnapshotAllowedForRole("system", "verify", "analysis_context", origin),
      (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_role_forbidden",
    );
  }

  // 独立复核角色禁止 maker（agent）产出的 build_and_index_cache
  assert.throws(
    () => assertWorkspaceSnapshotAllowedForRole("system", "verify", "build_and_index_cache", "agent"),
    (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_cache_provenance_forbidden",
  );
  assert.throws(
    () => assertWorkspaceSnapshotAllowedForRole("role", "review", "build_and_index_cache"),
    (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_cache_provenance_forbidden",
  );

  // 未知类别拒绝
  assert.throws(
    () => assertWorkspaceSnapshotAllowedForRole("role", "audit", "unknown_kind"),
    (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_kind_unsupported",
  );

  // 挂载路径严格对应三类，且冻结引用校验 kind 与 mount_path 一致性
  assert.equal(mountPathForWorkspaceSnapshot("source_baseline"), SOURCE_BASELINE_MOUNT_PATH);
  assert.equal(mountPathForWorkspaceSnapshot("build_and_index_cache"), BUILD_AND_INDEX_CACHE_MOUNT_PATH);
  assert.equal(mountPathForWorkspaceSnapshot("analysis_context"), ANALYSIS_CONTEXT_MOUNT_PATH);
  assert.equal(
    WorkspaceSnapshotFrozenRef.safeParse({
      snapshot_id: randomUUID(),
      project_id: randomUUID(),
      canvas_id: "c1",
      kind: "analysis_context",
      snapshot_version: 1,
      content_sha256: "a".repeat(64),
      manifest_sha256: "b".repeat(64),
      archive_bytes: 10,
      unpacked_bytes: 20,
      file_count: 1,
      mount_path: SOURCE_BASELINE_MOUNT_PATH,
    }).success,
    false,
  );
});

test("deterministic packaging produces identical sha256 regardless of input order and extracts cleanly", async () => {
  const filesA = [
    { path: "src/b.ts", bytes: Buffer.from("export const b = 2;\n") },
    { path: "src/a.ts", bytes: Buffer.from("export const a = 1;\n") },
  ];
  const filesB = [filesA[1]!, filesA[0]!];

  const packedA = packFilesToWorkspaceSnapshotArchive(filesA, DEFAULT_LIMITS);
  const packedB = packFilesToWorkspaceSnapshotArchive(filesB, DEFAULT_LIMITS);
  assert.equal(packedA.contentSha256, packedB.contentSha256);
  assert.equal(packedA.manifestSha256, packedB.manifestSha256);
  assert.equal(packedA.fileCount, 2);

  const outDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-extract-"));
  try {
    const inspected = await inspectAndNormalizeWorkspaceSnapshotArchive(packedA.archiveBytes, DEFAULT_LIMITS, {
      expectedContentSha256: packedA.contentSha256,
      extractToDir: outDir,
    });
    assert.equal(inspected.manifestSha256, packedA.manifestSha256);
    assert.equal(await readFile(path.join(outDir, "src/a.ts"), "utf8"), "export const a = 1;\n");
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("archive packer and validator fail closed on traversal, forbidden dirs, credentials, symlink, hardlink, and tar bomb", async () => {
  assert.throws(() => normalizeSnapshotEntryPath("../secret.txt", 16), /workspace_snapshot_path_traversal|路径段/);
  assert.throws(() => normalizeSnapshotEntryPath("/etc/passwd", 16), /绝对路径/);
  assert.equal(detectForbiddenSnapshotPath(".deepsonar/token.json"), "forbidden_platform_dir");
  assert.equal(detectForbiddenSnapshotPath("app/.env.production"), "forbidden_credential_file");
  assert.equal(detectForbiddenSnapshotPath(".ssh/id_ed25519"), "forbidden_credential_dir");

  const secretToken = "ghp_1234567890ABCDEFGHIJKLMNOPQRSTUV";
  assert.equal(
    detectEmbeddedCredentialsInContent(".git/config", Buffer.from(`[remote "origin"]\n  url = https://user:pass@github.com/org/repo.git\n`)),
    "git_config_embedded_url_credentials",
  );
  assert.throws(
    () =>
      packFilesToWorkspaceSnapshotArchive(
        [{ path: "config.txt", bytes: Buffer.from(`token=${secretToken}\n`) }],
        DEFAULT_LIMITS,
      ),
    (err: unknown) =>
      err instanceof WorkspaceSnapshotError
      && err.code === "workspace_snapshot_credential_detected"
      && !err.message.includes(secretToken),
  );

  // 受管动态凭据精确阻断，且错误信息不回显凭据值
  const dynamicSecret = "ds-live-job-token-9876543210";
  assert.throws(
    () =>
      packFilesToWorkspaceSnapshotArchive(
        [{ path: "notes.txt", bytes: Buffer.from(`leaked ${dynamicSecret}`) }],
        DEFAULT_LIMITS,
        [dynamicSecret],
      ),
    (err: unknown) =>
      err instanceof WorkspaceSnapshotError
      && err.code === "workspace_snapshot_credential_detected"
      && !err.message.includes(dynamicSecret),
  );

  // 目录扫描：symlink 与 hardlink 均硬拒绝
  const dir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-dir-"));
  try {
    await writeFile(path.join(dir, "ok.txt"), "hello\n");
    await symlink("/etc/hosts", path.join(dir, "evil-link"));
    await assert.rejects(
      () => packDirectoryToWorkspaceSnapshotArchive(dir, DEFAULT_LIMITS),
      (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_symlink_forbidden",
    );
    await rm(path.join(dir, "evil-link"));

    await link(path.join(dir, "ok.txt"), path.join(dir, "hardlink.txt"));
    await assert.rejects(
      () => packDirectoryToWorkspaceSnapshotArchive(dir, DEFAULT_LIMITS),
      (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_hardlink_forbidden",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // tar bomb（高膨胀比全零文件）拒绝
  const zeroPayload = Buffer.alloc(512 * 1024, 0);
  const fakeHeader = Buffer.alloc(512, 0);
  fakeHeader.write("bomb.bin", 0, 100, "utf8");
  fakeHeader.write("0000644\0", 100, 8, "ascii");
  fakeHeader.write("0000000\0", 108, 8, "ascii");
  fakeHeader.write("0000000\0", 116, 8, "ascii");
  fakeHeader.write(zeroPayload.byteLength.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  fakeHeader.write("00000000000\0", 136, 12, "ascii");
  fakeHeader.fill(0x20, 148, 156);
  fakeHeader[156] = 0x30;
  fakeHeader.write("ustar\0", 257, 6, "ascii");
  fakeHeader.write("00", 263, 2, "ascii");
  let csum = 0;
  for (let i = 0; i < 512; i += 1) csum += fakeHeader[i]!;
  fakeHeader.write(csum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  fakeHeader[154] = 0;
  fakeHeader[155] = 0x20;
  const bombArchive = gzipSync(Buffer.concat([fakeHeader, zeroPayload, Buffer.alloc(1024, 0)]));
  await assert.rejects(
    () => inspectAndNormalizeWorkspaceSnapshotArchive(bombArchive, { ...DEFAULT_LIMITS, maxCompressionRatio: 10 }),
    (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_compression_ratio_exceeded",
  );
});

test("dual-gate lifecycle blocks volume cleanup on active refs and enforces receipt ownership + revoke check", async () => {
  const snapshotId = randomUUID();
  const generation = randomUUID();
  const volumeName = `deepsonar-ws-snap-g${generation.replaceAll("-", "")}`;

  // 1. 存在活跃内容引用时禁止回收（即便分配回执合法）
  let removeCalled = false;
  const activeOutcome = await cleanupWorkspaceSnapshotVolume(
    { snapshotId, volumeName, generation, allocationReceipt: "42" },
    async () => {
      removeCalled = true;
    },
    async () =>
      makeFakeSession((sqlText) => {
        if (sqlText.includes("pg_advisory_lock")) return [{ backend_pid: 101 }];
        if (sqlText.includes("pg_advisory_unlock")) return [{}];
        if (sqlText.includes("FROM audit_logs")) return [{ owned: true }];
        if (sqlText.includes("active_refs")) return [{ active_refs: 2 }];
        if (sqlText.includes("SELECT pg_backend_pid")) return [{ backend_pid: 101 }];
        return [];
      }),
  );
  assert.equal(activeOutcome, "skipped_active_refs");
  assert.equal(removeCalled, false);

  // 2. 回执错配 -> conflict，不删卷
  const conflictOutcome = await cleanupWorkspaceSnapshotVolume(
    { snapshotId, volumeName, generation, allocationReceipt: "99" },
    async () => {
      removeCalled = true;
    },
    async () =>
      makeFakeSession((sqlText) => {
        if (sqlText.includes("pg_advisory_lock")) return [{ backend_pid: 102 }];
        if (sqlText.includes("pg_advisory_unlock")) return [{}];
        if (sqlText.includes("FROM audit_logs")) return [{ owned: false }];
        if (sqlText.includes("SELECT pg_backend_pid")) return [{ backend_pid: 102 }];
        return [];
      }),
  );
  assert.equal(conflictOutcome, "skipped_conflict");
  assert.equal(removeCalled, false);

  // 3. 无回执且无本地记录 -> untracked 保留
  const untrackedOutcome = await cleanupWorkspaceSnapshotVolume(
    { snapshotId, volumeName, generation },
    async () => {
      removeCalled = true;
    },
    async () =>
      makeFakeSession((sqlText) => {
        if (sqlText.includes("pg_advisory_lock")) return [{ backend_pid: 103 }];
        if (sqlText.includes("pg_advisory_unlock")) return [{}];
        if (sqlText.includes("FROM canvas_workspace_snapshots")) return [];
        if (sqlText.includes("SELECT pg_backend_pid")) return [{ backend_pid: 103 }];
        return [];
      }),
  );
  assert.equal(untrackedOutcome, "untracked");
  assert.equal(removeCalled, false);

  // 4. 零活跃引用 + 有效回执 -> 删除成功
  const removedOutcome = await cleanupWorkspaceSnapshotVolume(
    { snapshotId, volumeName, generation, allocationReceipt: "42" },
    async (assertPermitted) => {
      await assertPermitted();
      removeCalled = true;
    },
    async () =>
      makeFakeSession((sqlText) => {
        if (sqlText.includes("pg_advisory_lock")) return [{ backend_pid: 104 }];
        if (sqlText.includes("pg_advisory_unlock")) return [{}];
        if (sqlText.includes("FROM audit_logs")) return [{ owned: true }];
        if (sqlText.includes("active_refs")) return [{ active_refs: 0 }];
        if (sqlText.includes("SELECT pg_backend_pid")) return [{ backend_pid: 104 }];
        return [];
      }),
  );
  assert.equal(removedOutcome, "removed");
  assert.equal(removeCalled, true);

  // 5. 挂载锁在快照被撤销后立即拒绝
  await assert.rejects(
    () =>
      withWorkspaceSnapshotMountLock(
        snapshotId,
        "a".repeat(64),
        async () => "should-not-run",
        async () =>
          makeFakeSession((sqlText) => {
            if (sqlText.includes("pg_advisory_lock")) return [{ backend_pid: 105 }];
            if (sqlText.includes("pg_advisory_unlock")) return [{}];
            if (sqlText.includes("FROM canvas_workspace_snapshots")) {
              return [{ status: "revoked", content_sha256: "a".repeat(64) }];
            }
            if (sqlText.includes("SELECT pg_backend_pid")) return [{ backend_pid: 105 }];
            return [];
          }),
      ),
    (err: unknown) => err instanceof WorkspaceSnapshotLifecycleConflictError && err.reason === "snapshot_revoked",
  );
});

test("LocalBlobStore supports workspace-snapshots CAS keys and synthetic benchmark conforms to schema", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-blob-"));
  try {
    const store = new LocalBlobStore(dir);
    const packed = packFilesToWorkspaceSnapshotArchive(
      [{ path: "README.md", bytes: Buffer.from("# baseline\n") }],
      DEFAULT_LIMITS,
    );
    const uri = workspaceSnapshotBlobUri(packed.contentSha256);
    assert.equal(assertWorkspaceSnapshotBlobUri(uri), uri);
    await store.put(uri, packed.archiveBytes);
    assert.equal(await store.exists(uri), true);
    assert.deepEqual(await store.get(uri), packed.archiveBytes);
    assert.throws(() => assertWorkspaceSnapshotBlobUri("workspace-snapshots/../escape"), /invalid_workspace_snapshot_blob_uri/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const benchmarkUrl = new URL("../../../../../agent-harness/workspace-snapshot-benchmark.mjs", import.meta.url).href;
  const benchmarkModule = (await import(benchmarkUrl)) as {
    runSyntheticWorkspaceSnapshotBenchmark: (opts?: { fileCount?: number; workerRuns?: number }) => Promise<unknown>;
  };
  const manifest = await benchmarkModule.runSyntheticWorkspaceSnapshotBenchmark({ fileCount: 8, workerRuns: 2 });
  const parsed = WorkspaceSnapshotBenchmarkManifest.parse(manifest);
  assert.equal(parsed.entries.length, 2);
  assert.ok(parsed.entries.every((entry) => entry.recall_effect === "unknown"));
});

test("A-T2: list_workspace_snapshots schema rejects foreign scope fields and enforces blind-reviewer role boundary", () => {
  assert.deepEqual(ListWorkspaceSnapshotsPayload.parse({}), {});
  assert.deepEqual(ListWorkspaceSnapshotsPayload.parse({ kind: "source_baseline", limit: 10, offset: 0 }), {
    kind: "source_baseline",
    limit: 10,
    offset: 0,
  });
  assert.equal(ListWorkspaceSnapshotsPayload.safeParse({ canvas_id: "c-1" }).success, false);
  assert.equal(ListWorkspaceSnapshotsPayload.safeParse({ project_id: "p-1" }).success, false);
  assert.equal(ListWorkspaceSnapshotsPayload.safeParse({ limit: 51 }).success, false);

  const sampleItems = [
    {
      id: randomUUID(),
      kind: "source_baseline" as const,
      snapshot_version: 1,
      content_sha256: "1".repeat(64),
      mount_path: SOURCE_BASELINE_MOUNT_PATH,
      origin: "agent" as const,
      status: "active",
      file_count: 10,
      archive_bytes: 1024,
      unpacked_bytes: 4096,
      source_meta_json: { source_revision: "abc123" },
      labels_json: { repo: "main" },
      created_at: "2026-12-23T00:00:00.000Z",
    },
    {
      id: randomUUID(),
      kind: "build_and_index_cache" as const,
      snapshot_version: 1,
      content_sha256: "2".repeat(64),
      mount_path: BUILD_AND_INDEX_CACHE_MOUNT_PATH,
      origin: "agent" as const,
      status: "active",
      file_count: 20,
      archive_bytes: 2048,
      unpacked_bytes: 8192,
      created_at: "2026-12-23T00:01:00.000Z",
    },
    {
      id: randomUUID(),
      kind: "build_and_index_cache" as const,
      snapshot_version: 2,
      content_sha256: "3".repeat(64),
      mount_path: BUILD_AND_INDEX_CACHE_MOUNT_PATH,
      origin: "system" as const,
      status: "active",
      file_count: 25,
      archive_bytes: 3072,
      unpacked_bytes: 9000,
      created_at: "2026-12-23T00:02:00.000Z",
    },
    {
      id: randomUUID(),
      kind: "analysis_context" as const,
      snapshot_version: 1,
      content_sha256: "4".repeat(64),
      mount_path: ANALYSIS_CONTEXT_MOUNT_PATH,
      origin: "agent" as const,
      status: "active",
      file_count: 3,
      archive_bytes: 512,
      unpacked_bytes: 1024,
      created_at: "2026-12-23T00:03:00.000Z",
    },
  ];

  // 普通审计 / Hub 可见全部活跃快照
  const auditView = filterWorkspaceSnapshotsForRole(sampleItems, { roleKind: "role", roleName: "audit" });
  assert.equal(auditView.items.length, 4);
  assert.equal(auditView.omittedByRoleBoundary, 0);
  assert.equal("blob_uri" in (auditView.items[0] as unknown as Record<string, unknown>), false);

  // 独立复核角色（review / verify）严禁看到 analysis_context 与 agent 来源的 build_and_index_cache
  for (const reviewer of [
    { roleKind: "role", roleName: "review" },
    { roleKind: "system", roleName: "verify" },
  ]) {
    const view = filterWorkspaceSnapshotsForRole(sampleItems, reviewer);
    assert.equal(view.omittedByRoleBoundary, 2);
    assert.equal(view.items.length, 2);
    assert.ok(view.items.every((item) => item.kind !== "analysis_context"));
    assert.ok(view.items.every((item) => !(item.kind === "build_and_index_cache" && item.origin === "agent")));
  }
});

test("A-T2 P1: list_workspace_snapshots bounded batch scan terminates cleanly on 100-row boundary and role-filtered tail pages", async () => {
  const makeRow = (
    idx: number,
    kind: WorkspaceSnapshotFilterRow["kind"],
    origin: WorkspaceSnapshotFilterRow["origin"] = "agent",
  ): WorkspaceSnapshotFilterRow => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    kind,
    snapshot_version: idx + 1,
    content_sha256: String(idx % 10).repeat(64),
    mount_path:
      kind === "source_baseline"
        ? SOURCE_BASELINE_MOUNT_PATH
        : kind === "build_and_index_cache"
          ? BUILD_AND_INDEX_CACHE_MOUNT_PATH
          : ANALYSIS_CONTEXT_MOUNT_PATH,
    origin,
    status: "active",
    file_count: 10,
    archive_bytes: 512,
    unpacked_bytes: 1024,
    created_at: "2026-12-23T00:00:00.000Z",
  });

  // 1. 恰好 100 条全部可见快照：offset=80, limit=20 必须返回 20 条且 hasMore=false（不再恒真）
  const exact100 = Array.from({ length: 100 }, (_, i) => makeRow(i, "source_baseline"));
  const tailExact100 = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => exact100.slice(batchOffset, batchOffset + batchLimit),
    role: { roleKind: "role", roleName: "audit" },
    offset: 80,
    limit: 20,
  });
  assert.equal(tailExact100.items.length, 20);
  assert.equal(tailExact100.hasMore, false);
  assert.equal(tailExact100.scanTruncated, false);

  // 2. 101 条可见快照：offset=80, limit=20 必须 hasMore=true，下一页 offset=100 返回最后 1 条且 hasMore=false
  const rows101 = Array.from({ length: 101 }, (_, i) => makeRow(i, "source_baseline"));
  const pageBeforeEnd = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => rows101.slice(batchOffset, batchOffset + batchLimit),
    role: { roleKind: "role", roleName: "audit" },
    offset: 80,
    limit: 20,
  });
  assert.equal(pageBeforeEnd.items.length, 20);
  assert.equal(pageBeforeEnd.hasMore, true);
  const lastSingle = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => rows101.slice(batchOffset, batchOffset + batchLimit),
    role: { roleKind: "role", roleName: "audit" },
    offset: 100,
    limit: 20,
  });
  assert.equal(lastSingle.items.length, 1);
  assert.equal(lastSingle.hasMore, false);

  // 3. 100 条快照含 40 条 analysis_context，review 仅可见 60 条：
  //    offset=40, limit=20 满尾页 hasMore=false；offset=60, limit=20 返回空页且 hasMore=false（彻底杜绝死循环）
  const mixed100 = [
    ...Array.from({ length: 40 }, (_, i) => makeRow(i, "analysis_context", "agent")),
    ...Array.from({ length: 60 }, (_, i) => makeRow(40 + i, "source_baseline", "agent")),
  ];
  const reviewTail = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => mixed100.slice(batchOffset, batchOffset + batchLimit),
    role: { roleKind: "role", roleName: "review" },
    offset: 40,
    limit: 20,
  });
  assert.equal(reviewTail.items.length, 20);
  assert.equal(reviewTail.hasMore, false);
  assert.equal(reviewTail.omittedByRoleBoundary, 40);

  const reviewPastEnd = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => mixed100.slice(batchOffset, batchOffset + batchLimit),
    role: { roleKind: "role", roleName: "review" },
    offset: 60,
    limit: 20,
  });
  assert.equal(reviewPastEnd.items.length, 0);
  assert.equal(reviewPastEnd.hasMore, false);
  assert.equal(reviewPastEnd.omittedByRoleBoundary, 40);

  // 4. 跨批次顺扫：前 100 条全是 analysis_context，后 15 条是 source_baseline，review 首屏仍能拿到全部 15 条
  const hiddenFront115 = [
    ...Array.from({ length: 100 }, (_, i) => makeRow(i, "analysis_context", "agent")),
    ...Array.from({ length: 15 }, (_, i) => makeRow(100 + i, "source_baseline", "agent")),
  ];
  const reviewCrossBatch = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => hiddenFront115.slice(batchOffset, batchOffset + batchLimit),
    role: { roleKind: "role", roleName: "review" },
    offset: 0,
    limit: 20,
  });
  assert.equal(reviewCrossBatch.items.length, 15);
  assert.equal(reviewCrossBatch.omittedByRoleBoundary, 100);
  assert.equal(reviewCrossBatch.hasMore, false);

  // 5. 硬扫描上限：超深 offset 不会无界全表扫描，且返回 hasMore=false + scanTruncated=true 保证翻页终止
  let batchesFetched = 0;
  const hugeRows = Array.from({ length: 500 }, (_, i) => makeRow(i, "source_baseline"));
  const capped = await collectRoleVisibleWorkspaceSnapshotsPage({
    fetchBatch: async (batchOffset, batchLimit) => {
      batchesFetched += 1;
      return hugeRows.slice(batchOffset, batchOffset + batchLimit);
    },
    role: { roleKind: "role", roleName: "audit" },
    offset: 300,
    limit: 20,
    batchSize: 50,
    maxScanRows: 150,
  });
  assert.equal(batchesFetched, 3);
  assert.equal(capped.items.length, 0);
  assert.equal(capped.hasMore, false);
  assert.equal(capped.scanTruncated, true);
});

test("project workspace snapshots query schema and route authz/validation boundaries (#2016)", async () => {
  const { default: Fastify } = await import("fastify");
  const { requiredScopeForRoute } = await import("../../auth.js");

  assert.equal(requiredScopeForRoute("GET", "/projects/:id/workspace-snapshots"), "assets:read");

  const valid = ProjectWorkspaceSnapshotListQuerySchema.parse({
    kind: "source_baseline",
    status: "active",
    canvas_id: "canvas-1",
    limit: "20",
    offset: "10",
  });
  assert.deepEqual(valid, {
    kind: "source_baseline",
    status: "active",
    canvas_id: "canvas-1",
    limit: 20,
    offset: 10,
  });
  const trimmed = ProjectWorkspaceSnapshotListQuerySchema.parse({ canvas_id: " canvas-1 " });
  assert.equal(trimmed.canvas_id, "canvas-1");
  assert.throws(() => ProjectWorkspaceSnapshotListQuerySchema.parse({ canvas_id: "   " }));
  assert.throws(() => ProjectWorkspaceSnapshotListQuerySchema.parse({ limit: 101 }));
  assert.throws(() => ProjectWorkspaceSnapshotListQuerySchema.parse({ offset: -1 }));
  assert.throws(() => ProjectWorkspaceSnapshotListQuerySchema.parse({ kind: "invalid" }));
  assert.throws(() => ProjectWorkspaceSnapshotListQuerySchema.parse({ unknown_key: "x" }));

  const app = Fastify();
  app.addHook("preHandler", async (req) => {
    const scopeProject = req.headers["x-test-project-scope"];
    req.actor = {
      type: "api_token",
      id: null,
      name: "test-actor",
      role: "viewer",
      scopes: ["assets:read"],
      projectId: typeof scopeProject === "string" ? scopeProject : null,
    };
  });
  registerWorkspaceSnapshotRoutes(app, new NoopWorkspaceSnapshotVolumeManager());

  const projectA = randomUUID();
  const projectB = randomUUID();

  // 非法 UUID 返回 400
  const badIdRes = await app.inject({ method: "GET", url: "/projects/not-a-uuid/workspace-snapshots" });
  assert.equal(badIdRes.statusCode, 400);

  // 非法查询参数返回 400
  const badQueryRes = await app.inject({
    method: "GET",
    url: `/projects/${projectA}/workspace-snapshots?limit=999`,
  });
  assert.equal(badQueryRes.statusCode, 400);

  const unknownQueryRes = await app.inject({
    method: "GET",
    url: `/projects/${projectA}/workspace-snapshots?extra=1`,
  });
  assert.equal(unknownQueryRes.statusCode, 400);

  const blankCanvasQueryRes = await app.inject({
    method: "GET",
    url: `/projects/${projectA}/workspace-snapshots?canvas_id=%20`,
  });
  assert.equal(blankCanvasQueryRes.statusCode, 400);

  // 跨项目作用域返回 403
  const crossRes = await app.inject({
    method: "GET",
    url: `/projects/${projectA}/workspace-snapshots`,
    headers: { "x-test-project-scope": projectB },
  });
  assert.equal(crossRes.statusCode, 403);

  await app.close();

  // 应用层跨项目与不存在项目边界
  const emptyDb = (async () => []) as unknown as Parameters<typeof listProjectWorkspaceSnapshots>[0];
  await assert.rejects(
    () => listProjectWorkspaceSnapshots(emptyDb, { projectId: projectA, actorProjectScope: projectB }),
    (err: unknown) =>
      err instanceof Error
      && "statusCode" in err
      && (err as { statusCode?: number }).statusCode === 403,
  );
  await assert.rejects(
    () => listProjectWorkspaceSnapshots(emptyDb, { projectId: projectA }),
    (err: unknown) =>
      err instanceof Error
      && "statusCode" in err
      && (err as { statusCode?: number }).statusCode === 404,
  );
});

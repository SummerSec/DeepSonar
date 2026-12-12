import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sql } from "../../db.js";
import { LocalBlobStore, setSharedAssetBlobStoreForTests } from "../../blob-store/index.js";
import {
  archiveCanvasWorkspaceSnapshot,
  authorizeCanvasWorkspaceSnapshotAccess,
  downloadCanvasWorkspaceSnapshotArchive,
  packFilesToWorkspaceSnapshotArchive,
  publishWorkspaceSnapshot,
  recordJobWorkspaceSnapshots,
  resolveAndFreezeWorkspaceSnapshotForJob,
  revokeCanvasWorkspaceSnapshot,
  workspaceSnapshotLimitsFromConfig,
  WorkspaceSnapshotError,
} from "./index.js";

const HAS_TEST_DB = Boolean(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);

test(
  "workspace snapshots PG integration: freeze isolation, cross-canvas block, revoke, active-ref guard, and quota",
  { skip: !HAS_TEST_DB },
  async () => {
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-pg-blob-"));
    setSharedAssetBlobStoreForTests(new LocalBlobStore(blobDir));

    const projectA = randomUUID();
    const projectB = randomUUID();
    const canvasA = `ws-canvas-a-${randomUUID()}`;
    const canvasB = `ws-canvas-b-${randomUUID()}`;
    const job1 = randomUUID();
    const job2 = randomUUID();
    const attempt1 = randomUUID();
    const limits = workspaceSnapshotLimitsFromConfig();

    try {
      await sql`INSERT INTO projects (id, name, scope_json) VALUES (${projectA}, 'ws-proj-a', '{}'::jsonb), (${projectB}, 'ws-proj-b', '{}'::jsonb)`;
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasA}, ${projectA}, 'Canvas A'), (${canvasB}, ${projectA}, 'Canvas B')`;

      const archiveV1 = packFilesToWorkspaceSnapshotArchive(
        [{ path: "src/app.ts", bytes: Buffer.from("export const version = 1;\n") }],
        limits,
      );
      const v1 = await publishWorkspaceSnapshot({
        projectId: projectA,
        canvasId: canvasA,
        rawArchive: archiveV1.archiveBytes,
        origin: "human",
        actor: "tester",
        sourceRevision: "rev-1",
      });
      assert.equal(v1.snapshot_version, 1);

      // 冻结 v1 到 job1（独立快照引用）
      const frozenV1 = await resolveAndFreezeWorkspaceSnapshotForJob(sql, {
        projectId: projectA,
        canvasId: canvasA,
        snapshotId: v1.id,
        expectedSha256: v1.content_sha256,
        roleKind: "role",
        roleName: "audit",
      });
      assert.equal(frozenV1.snapshot_version, 1);

      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${job1}, ${projectA}, ${canvasA}, 'audit', 'running', ${sql.json({ workspace_snapshots: [frozenV1] } as never)})`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${attempt1}, ${job1}, 1, 'active', 'agent.ready')`;
      await recordJobWorkspaceSnapshots(sql, job1, [frozenV1]);

      // 发布 v2 不影响已冻结 v1
      const archiveV2 = packFilesToWorkspaceSnapshotArchive(
        [{ path: "src/app.ts", bytes: Buffer.from("export const version = 2;\n") }],
        limits,
      );
      const v2 = await publishWorkspaceSnapshot({
        projectId: projectA,
        canvasId: canvasA,
        rawArchive: archiveV2.archiveBytes,
        origin: "human",
        actor: "tester",
        sourceRevision: "rev-2",
      });
      assert.equal(v2.snapshot_version, 2);

      // 跨 Canvas 与跨项目越权硬拒
      await assert.rejects(
        () =>
          authorizeCanvasWorkspaceSnapshotAccess(sql, {
            projectId: projectA,
            canvasId: canvasB,
            snapshotId: v1.id,
            mode: "metadata",
          }),
        (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_scope_forbidden",
      );
      await assert.rejects(
        () =>
          authorizeCanvasWorkspaceSnapshotAccess(sql, {
            projectId: projectB,
            canvasId: canvasA,
            snapshotId: v1.id,
            mode: "content",
          }),
        (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_scope_forbidden",
      );

      // review / verify 可以冻结只读 source_baseline，且不会写入 findings/facts
      const reviewFrozen = await resolveAndFreezeWorkspaceSnapshotForJob(sql, {
        projectId: projectA,
        canvasId: canvasA,
        snapshotId: v1.id,
        roleKind: "system",
        roleName: "verify",
      });
      assert.equal(reviewFrozen.kind, "source_baseline");
      const [{ count: findingCount }] = await sql`SELECT COUNT(*)::int AS count FROM findings WHERE project_id = ${projectA}`;
      assert.equal(Number(findingCount), 0);

      // 活跃引用未结束时禁止归档与裸删除
      await assert.rejects(
        () => archiveCanvasWorkspaceSnapshot(sql, { projectId: projectA, canvasId: canvasA, snapshotId: v1.id }),
        (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_active_refs",
      );
      await assert.rejects(() => sql`DELETE FROM canvas_workspace_snapshots WHERE id = ${v1.id}`);

      // 撤销后立即阻断新冻结、新 provision 与正文下载，但如实返回不收回已运行 Job 副本
      const revoked = await revokeCanvasWorkspaceSnapshot(sql, {
        projectId: projectA,
        canvasId: canvasA,
        snapshotId: v1.id,
        reason: "leak_check",
      });
      assert.equal(revoked.new_delivery_blocked, true);
      assert.equal(revoked.existing_running_jobs_not_recalled, true);
      assert.equal(revoked.active_ref_count, 1);

      await assert.rejects(
        () =>
          downloadCanvasWorkspaceSnapshotArchive(sql, {
            projectId: projectA,
            canvasId: canvasA,
            snapshotId: v1.id,
          }),
        (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_revoked",
      );
      await assert.rejects(
        () =>
          resolveAndFreezeWorkspaceSnapshotForJob(sql, {
            projectId: projectA,
            canvasId: canvasA,
            snapshotId: v1.id,
            roleKind: "role",
            roleName: "audit",
          }),
        (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_revoked",
      );

      // job1 终态后，v2 归档成功；Canvas 配额超限返回 413
      await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${attempt1}`;
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${job1}`;
      const archivedV2 = await archiveCanvasWorkspaceSnapshot(sql, {
        projectId: projectA,
        canvasId: canvasA,
        snapshotId: v2.id,
      });
      assert.equal(archivedV2.snapshot.status, "archived");

      await assert.rejects(
        () =>
          publishWorkspaceSnapshot({
            projectId: projectA,
            canvasId: canvasA,
            rawArchive: archiveV2.archiveBytes,
            origin: "human",
            actor: "tester",
            canvasQuotaBytes: 1,
          }),
        (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_quota_exceeded",
      );

      // job2 引用清理
      void job2;
    } finally {
      await sql`DELETE FROM job_workspace_snapshots WHERE project_id IN (${projectA}, ${projectB})`.catch(() => undefined);
      await sql`DELETE FROM jobs WHERE project_id IN (${projectA}, ${projectB})`.catch(() => undefined);
      await sql`DELETE FROM canvas_workspace_snapshots WHERE project_id IN (${projectA}, ${projectB})`.catch(() => undefined);
      await sql`DELETE FROM canvases WHERE project_id IN (${projectA}, ${projectB})`.catch(() => undefined);
      await sql`DELETE FROM projects WHERE id IN (${projectA}, ${projectB})`.catch(() => undefined);
      setSharedAssetBlobStoreForTests(null);
      await rm(blobDir, { recursive: true, force: true });
    }
  },
);

import { SCHEMA_VERSION } from "./schema-version.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import type { MigrationConnection } from "./migration-runner.js";
import { restoreFindingSourceBackup } from "./schema-rebuild-finding-fixture.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";

const baseUrl = process.env.UPGRADE_SCHEMA_TEST_DATABASE_URL;

// #1446 收口③ / #1321 评审 r9：用正式版基线（v0.7.1 的 v81、v0.7.2 的 v82）各自演练受控重建，
// 确认历史消息、时间戳与附件都保留，且重建后基线等于当前 SCHEMA_VERSION（不写死版本号）。
async function runControlledRebuildDrill(baselineTag: string, baselineVersion: number) {
    // 缺失测试库地址必须失败而不是跳过：#1446 收口③ 不允许静默不跑。
    assert.ok(baseUrl, "UPGRADE_SCHEMA_TEST_DATABASE_URL 未设置，重建演练不得跳过");
    const name = `ds_rebuild_drill_${randomBytes(8).toString("hex")}`;
    const admin = postgres(baseUrl!, { max: 1 });
    await admin`CREATE DATABASE ${admin(name)}`;
    const url = new URL(baseUrl!);
    url.pathname = `/${name}`;
    // rebuildSchemaOnReservedSession 会持有保留连接，池上限必须是 1（否则 postgres.js 抛 UNSAFE_TRANSACTION）。
    const legacy = postgres(url.toString(), { max: 1 });
    // 还原到第二个临时库：真实 dump 必须能 pg_restore --exit-on-error 成功，
    // 且还原副本仍是演练用的正式版基线（未重建前的历史状态）。
    const backupName = `ds_rebuild_restore_${randomBytes(8).toString("hex")}`;
    await admin`CREATE DATABASE ${admin(backupName)}`;
    const backupUrl = new URL(baseUrl!);
    backupUrl.pathname = `/${backupName}`;
    const backup = postgres(backupUrl.toString(), { max: 1 });
    // finally 里要恢复，所以必须在 try 之外声明
    const previousDatabaseUrl = process.env.DATABASE_URL;
    try {
      const legacySql = execFileSync("git", ["show", `${baselineTag}:database/schema.sql`], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      await legacy.unsafe(legacySql);
      const [before] = await legacy`SELECT version FROM schema_meta WHERE id='global'`;
      assert.equal(Number(before?.version), baselineVersion, `标签基线必须是 v${baselineVersion}`);

      const project = randomUUID();
      const job = randomUUID();
      const canvas = `drill-${job.slice(0, 8)}`;
      const attempt = randomUUID();
      const message = randomUUID();
      const attachmentVersion = randomUUID();
      const deliveredAt = "2026-12-03T01:02:03.000Z";
      const acknowledgedAt = "2026-12-03T01:05:00.000Z";
      await legacy`INSERT INTO projects(id,name) VALUES(${project},'drill project') ON CONFLICT (id) DO NOTHING`;
      await legacy`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json) VALUES(${job},${project},'explore','failed','{}')`;
      await legacy`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'drill canvas')`;
      const [node] = await legacy`INSERT INTO canvas_nodes(id,canvas_id,node_type,title)
        VALUES(${randomUUID()},${canvas},'human','人类消息') RETURNING id`;
      await legacy`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
        VALUES(${attempt},${job},1,'failed','terminal',${legacy.json({ version: 1, attempt_id: attempt, job_id: job }) as never})`;
      await legacy`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body,delivery_status,delivered_at,acknowledged_at,ack_summary)
        VALUES(${message},${canvas},${String(node.id)},'job',${job},'历史正文','acknowledged',${deliveredAt}::timestamptz,${acknowledgedAt}::timestamptz,'已读')`;
      const sha = "b".repeat(64);
      const asset = randomUUID();
      await legacy`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${sha},12,'text/plain',${`test://${sha}`}::text)`;
      await legacy`INSERT INTO shared_assets(id,scope_type,logical_key,origin,project_id)
        VALUES(${asset},'project','drill-asset','human',${project})`;
      await legacy`INSERT INTO shared_asset_versions(id,asset_id,version,content_sha256,bytes,content_type,origin)
        VALUES(${attachmentVersion},${asset},1,${sha},12,'text/plain','human')`;
      await legacy`INSERT INTO human_message_attachments(message_id,version_id,filename,workspace_path,content_sha256,bytes)
        VALUES(${message},${attachmentVersion},'a.txt',${`/workspace/.deepsonar/inbox/${message}/a.txt`}::text,${sha},12)`;

      // pg_dump 走 DATABASE_URL（见 #770 演练），必须指向本次演练库，否则备份会是外层库（已是最新基线）
      process.env.DATABASE_URL = url.toString();
      const result = await rebuildSchemaOnReservedSession(
        () => legacy.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
        // dumpDir 只决定备份文件放哪里，不改变备份时间与来源：maybeDump 在移动旧表、重建之前先跑，
        // 备份源是 process.env.DATABASE_URL（上面已指向本演练的 v81 库）。
        { mode: "apply", dumpDir: mkdtempSync(join(tmpdir(), "ds-v82-dump-")), keepStaging: true },
      );
      assert.equal(result.applied, true, "受控重建必须真正执行");
      // 备份/还原证据：真实 pg_dump 产物必须存在，并能原样还原到第二个临时库（仍是演练基线）。
      assert.ok(result.dumpPath, "受控重建必须产出真实备份文件");
      assert.equal(readFileSync(result.dumpPath).subarray(0, 5).toString(), "PGDMP", "备份文件必须是 pg_dump 归档");
      restoreFindingSourceBackup(backupUrl, result.dumpPath);
      const [restoredMeta] = await backup`SELECT version FROM schema_meta WHERE id='global'`;
      assert.equal(Number(restoredMeta?.version), baselineVersion, `还原副本必须仍是 v${baselineVersion} 历史基线（实际 ${restoredMeta?.version ?? "无 schema_meta 行"}）`);
      const [restored] = await backup`
        SELECT id::text, body, delivery_status, ack_summary, delivered_at, acknowledged_at
        FROM human_messages WHERE id=${message}`;
      assert.equal(String(restored?.body), "历史正文", "还原副本必须保留正文");
      assert.equal(String(restored?.delivery_status), "acknowledged", "还原副本必须保留送达状态");
      assert.equal(String(restored?.ack_summary), "已读", "还原副本必须保留确认摘要");
      assert.equal(new Date(String(restored?.delivered_at)).toISOString(), deliveredAt, "还原副本必须保留送达时间");
      assert.equal(new Date(String(restored?.acknowledged_at)).toISOString(), acknowledgedAt, "还原副本必须保留确认时间");
      const [restoredAttachment] = await backup`
        SELECT version_id::text FROM human_message_attachments WHERE message_id=${message}`;
      assert.equal(String(restoredAttachment?.version_id), attachmentVersion, "还原副本必须保留附件引用");

      const [after] = await legacy`SELECT version FROM schema_meta WHERE id='global'`;
      // 基线随主线移动：断言 SCHEMA_VERSION，而不是把某个版本号写死。
      assert.equal(Number(after?.version), SCHEMA_VERSION, "重建后基线必须是当前 SCHEMA_VERSION");
      const [row] = await legacy`
        SELECT id::text, body, delivery_status, ack_summary, attempt_id,
               delivered_at::text AS delivered_at, acknowledged_at::text AS acknowledged_at
        FROM human_messages WHERE id=${message}`;
      assert.equal(String(row?.id), message, "历史消息必须保留");
      assert.equal(String(row?.body), "历史正文", "正文必须保留");
      assert.equal(String(row?.delivery_status), "acknowledged", "送达状态必须保留");
      assert.equal(String(row?.ack_summary), "已读", "确认摘要必须保留");
      assert.equal(row?.attempt_id ?? null, null, "历史行不得被补猜轮次归属");
      assert.equal(new Date(String(row?.delivered_at)).toISOString(), deliveredAt, "送达时间必须保留");
      assert.equal(
        new Date(String(row?.acknowledged_at)).toISOString(),
        acknowledgedAt,
        "确认时间必须保留",
      );
      const [attachment] = await legacy`
        SELECT version_id::text FROM human_message_attachments WHERE message_id=${message}`;
      assert.equal(String(attachment?.version_id), attachmentVersion, "附件行必须保留");
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      await backup.end({ timeout: 5 }).catch(() => undefined);
      await legacy.end({ timeout: 5 }).catch(() => undefined);
      await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
      await admin`DROP DATABASE ${admin(backupName)} WITH (FORCE)`;
      await admin.end({ timeout: 5 });
    }
}

// 两条正式基线各跑一次：v0.7.1 是 v81，v0.7.2 是 v82，都必须能受控重建到当前 SCHEMA_VERSION。
test("controlled rebuild from the v0.7.1 v81 baseline preserves human message history", async () => {
  await runControlledRebuildDrill("v0.7.1", 81);
});

test("controlled rebuild from the v0.7.2 v82 baseline preserves human message history", async () => {
  await runControlledRebuildDrill("v0.7.2", 82);
});

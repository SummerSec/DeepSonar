import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import type { MigrationConnection } from "./migration-runner.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";

const baseUrl = process.env.UPGRADE_SCHEMA_TEST_DATABASE_URL;

// #1446 收口③：用 v0.7.1 正式版的非空 v81 库演练受控重建到 v82，
// 确认历史消息、时间戳与附件都保留，且新列只对后续写入生效。
test(
  "controlled rebuild from the v0.7.1 v81 baseline preserves human message history",
  { skip: baseUrl ? false : "UPGRADE_SCHEMA_TEST_DATABASE_URL unset" },
  async () => {
    const name = `ds_v82_drill_${randomBytes(8).toString("hex")}`;
    const admin = postgres(baseUrl!, { max: 1 });
    await admin`CREATE DATABASE ${admin(name)}`;
    const url = new URL(baseUrl!);
    url.pathname = `/${name}`;
    const legacy = postgres(url.toString(), { max: 2 });
    let reserved: Awaited<ReturnType<typeof legacy.reserve>> | null = null;
    try {
      const legacySql = execFileSync("git", ["show", "v0.7.1:database/schema.sql"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      await legacy.unsafe(legacySql);
      const [before] = await legacy`SELECT version FROM schema_meta WHERE id='global'`;
      assert.equal(Number(before?.version), 81, "标签基线必须是 v81");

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

      const result = await rebuildSchemaOnReservedSession(
        () => legacy.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
        { dump: false },
      );
      assert.equal(result.applied, true, "受控重建必须真正执行");

      const [after] = await legacy`SELECT version FROM schema_meta WHERE id='global'`;
      assert.equal(Number(after?.version), 82, "重建后基线必须是 v82");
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
      if (reserved) await reserved.release().catch(() => undefined);
      await legacy.end({ timeout: 5 }).catch(() => undefined);
      await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
      await admin.end({ timeout: 5 });
    }
  },
);
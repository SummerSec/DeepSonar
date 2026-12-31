import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { SCHEMA_FILE } from "./migration-runner.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

async function isolatedDatabase(t: TestContext, connection: string) {
  const url = new URL(connection);
  url.pathname = "/postgres";
  const admin = postgres(url.toString(), { max: 1 });
  const name = `canvas_ownership_${randomUUID()}`;
  await admin`CREATE DATABASE ${admin(name)}`;
  url.pathname = `/${name}`;
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
  t.after(async () => {
    await sql.end();
    try { await admin`DROP DATABASE ${admin(name)}`; } finally { await admin.end(); }
  });
  return { sql, url };
}

test("#2063 从 v121 重建时拒绝旧的跨项目引用，保留来源且不发布新版本", async (t) => {
  if (!testDatabaseUrl) return t.skip("未设置 TEST_DATABASE_URL");
  const { sql, url } = await isolatedDatabase(t, testDatabaseUrl);
  const v121 = "09212a018817edac7a544a2d2345fc3772a6ab53";
  await sql.unsafe(execFileSync("git", ["show", `${v121}:database/schema.sql`], { encoding: "utf8" }));
  const project = randomUUID(), other = randomUUID(), job = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES (${project},'甲'),(${other},'乙')`;
  await sql`INSERT INTO canvases(id,project_id,title) VALUES ('a',${project},'甲一')`;
  await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
    VALUES (${job},${other},'a','audit','succeeded','{}')`;
  const cli = fileURLToPath(new URL("./schema-rebuild-cli.ts", import.meta.url));
  assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", cli, "--apply", "--no-dump"], {
    env: { ...process.env, DATABASE_URL: url.toString() }, stdio: "pipe",
  }), /jobs_project_canvas_fk/);
  assert.equal((await sql`SELECT version FROM schema_meta`).length, 0);
  assert.equal((await sql`SELECT project_id FROM deepsonar_rebuild_src.jobs WHERE id=${job}`)[0].project_id, other);
});

test("#2063 PostgreSQL 强制 Job、节点和边的归属", async (t) => {
  if (!testDatabaseUrl) return t.skip("未设置 TEST_DATABASE_URL");
  const { sql } = await isolatedDatabase(t, testDatabaseUrl);
  await sql.unsafe(await readFile(SCHEMA_FILE, "utf8"));

  const project = randomUUID(), otherProject = randomUUID();
  const canvas = randomUUID(), sibling = randomUUID(), foreign = randomUUID(), missing = randomUUID();
  const job = randomUUID(), siblingJob = randomUUID(), foreignJob = randomUUID();
  const finding = randomUUID(), foreignFinding = randomUUID();
  const root = randomUUID(), node = randomUUID(), siblingNode = randomUUID(), edge = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES (${project},'甲'),(${otherProject},'乙')`;
  await sql`INSERT INTO canvases(id,project_id,title) VALUES
    (${canvas},${project},'甲一'),(${sibling},${project},'甲二'),(${foreign},${otherProject},'乙一')`;
  await sql`INSERT INTO jobs(id,project_id,canvas_id,type,agent_snapshot_json) VALUES
    (${job},${project},${canvas},'audit','{}'),(${siblingJob},${project},${sibling},'audit','{}'),
    (${foreignJob},${otherProject},${foreign},'audit','{}')`;
  await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title) VALUES
    (${finding},${project},${job},'a','甲'),(${foreignFinding},${otherProject},${foreignJob},'b','乙')`;
  const [consumer] = await sql`INSERT INTO jobs(project_id,canvas_id,finding_id,type,agent_snapshot_json)
    VALUES (${project},${canvas},${finding},'report','{}') RETURNING id`;
  await sql`UPDATE jobs SET finding_id=NULL WHERE id=${consumer.id}`;
  await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title) VALUES
    (${root},${canvas},NULL,'root','根'),(${node},${canvas},${job},'job','甲一'),
    (${siblingNode},${sibling},${siblingJob},'job','甲二')`;
  await sql`UPDATE canvas_nodes SET job_id=NULL WHERE id=${node}`;
  await sql`INSERT INTO canvas_edges(id,canvas_id,from_node_id,to_node_id,edge_type)
    VALUES (${edge},${canvas},${root},${node},'contains')`;

  // 逐条校验约束名，防止其他外键或投影触发器偶然拒绝了同一条写入。
  for (const [constraint, insert, update] of [
    ["jobs_project_canvas_fk",
      sql`INSERT INTO jobs(project_id,canvas_id,type,agent_snapshot_json) VALUES (${project},${foreign},'audit','{}')`,
      sql`UPDATE jobs SET canvas_id=${foreign} WHERE id=${consumer.id}`],
    ["jobs_project_finding_fk",
      sql`INSERT INTO jobs(project_id,finding_id,type,agent_snapshot_json) VALUES (${project},${foreignFinding},'report','{}')`,
      sql`UPDATE jobs SET finding_id=${foreignFinding} WHERE id=${consumer.id}`],
    ["canvas_nodes_canvas_id_fkey",
      sql`INSERT INTO canvas_nodes(canvas_id,node_type,title) VALUES (${missing},'job','无画布')`],
    ["canvas_nodes_canvas_job_fk",
      sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title) VALUES (${canvas},${siblingJob},'job','跨画布')`,
      sql`UPDATE canvas_nodes SET job_id=${siblingJob} WHERE id=${node}`],
    ["canvas_edges_canvas_id_fkey",
      sql`INSERT INTO canvas_edges(canvas_id,from_node_id,to_node_id,edge_type) VALUES (${missing},${root},${node},'contains')`],
    ["canvas_edges_canvas_from_node_fk",
      sql`INSERT INTO canvas_edges(canvas_id,from_node_id,to_node_id,edge_type) VALUES (${canvas},${siblingNode},${node},'contains')`,
      sql`UPDATE canvas_edges SET from_node_id=${siblingNode} WHERE id=${edge}`],
    ["canvas_edges_canvas_to_node_fk",
      sql`INSERT INTO canvas_edges(canvas_id,from_node_id,to_node_id,edge_type) VALUES (${canvas},${root},${siblingNode},'contains')`,
      sql`UPDATE canvas_edges SET to_node_id=${siblingNode} WHERE id=${edge}`],
  ] as const) {
    const violation = { code: "23503", constraint_name: constraint };
    await t.test(`${constraint} 拒绝插入`, () => assert.rejects(insert, violation));
    if (update) await t.test(`${constraint} 拒绝更新`, () => assert.rejects(update, violation));
  }
});

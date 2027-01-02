import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isolatedPostgres, waitForBlockedQueries } from "../../isolated-postgres.fixture.js";

test("#2104 多项目积压并发计算、读取与查询超时", { timeout: 120_000 }, async t => {
  const { default: Fastify } = await import("fastify");
  const app = Fastify();
  t.after(() => app.close());
  process.env.DEEPSONAR_AUTH_REQUIRED = "true";
  const sql = await isolatedPostgres(t);
  const { readCandidatePage } = await import("./candidate-read.js");
  const { processCandidateBatch, requestCandidateRebuild } = await import("./candidate-store.js");
  const { CANDIDATE_BATCH_SIZE } = await import("./candidate-source.js");
  const { searchFindingLexical } = await import("./lexical-search.js");

  async function seed(prefix: string, size: number) {
    const project = randomUUID(), canvas = randomUUID();
    await sql`INSERT INTO projects(id,name) VALUES (${project},${prefix})`;
    await sql`INSERT INTO canvases(id,project_id,title) VALUES (${canvas},${project},'合成积压')`;
    // 跨项目复用相同热点文本，每条记录来自不同任务；长队列跨过词法扫描上限。
    const rows = await sql`WITH jobs_seed AS (
      INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
      SELECT (${prefix} || lpad(n::text,12,'0'))::uuid,${project},${canvas},'audit','succeeded','{}'
      FROM generate_series(1,${size}) n RETURNING id
    ) INSERT INTO findings(id,project_id,job_id,fingerprint,title,summary,profile)
      SELECT id,${project},id,id::text,
        CASE WHEN right(id::text,1)='8' THEN id::text ELSE '共享 合成 样本' END,
        CASE WHEN right(id::text,1)='9' THEN NULL ELSE '共同文字 热点样本' END,'security.vulnerability'
      FROM jobs_seed RETURNING id`;
    const ids = rows.map(row => String(row.id)).sort();
    return { project, canvas, ids, subject: ids[0], size };
  }
  const small = await seed("21040001-0000-4000-8000-", 43);
  const large = await seed("21040002-0000-4000-8000-", 157);
  const projects = [small, large];
  const read = ({ subject, project }: typeof small) => readCandidatePage(subject, undefined, sql, project);
  const rebuild = () => Promise.all(projects.map(({ project }) => sql.begin(tx => requestCandidateRebuild(project, tx))));
  const batch = () => processCandidateBatch(sql);
  async function drain() {
    for (let left = Math.ceil((small.size + large.size) / CANDIDATE_BATCH_SIZE) + 2; left > 0; left--) {
      const counts = await Promise.all([batch(), batch()]);
      assert.ok(counts.every(n => n >= 0 && n <= CANDIDATE_BATCH_SIZE));
      if (counts.every(n => n === 0)) break;
    }
    for (const { project, ids } of projects) {
      const sources = await sql`SELECT s.finding_id, s.examined FROM project_finding_candidate_work w
        JOIN project_finding_candidate_sources s ON s.project_id=w.project_id AND s.generation=w.active_generation
        WHERE w.project_id=${project} AND w.status='succeeded' AND w.generation=w.active_generation ORDER BY s.finding_id`;
      assert.deepEqual(sources.map(s => s.finding_id), ids, "必须完成整代，不能用已处理前缀外推");
      assert.ok(sources.every(s => s.examined === Math.min(128, ids.length)));
    }
  }
  await rebuild();
  await drain();
  const [a, b] = await Promise.all(projects.map(read));
  assert.ok(a?.active_generation && b?.active_generation && b.next_cursor);

  await t.test("两项目同时写新代时并发读旧代，来源变更立即失效，换代拒绝旧游标", async () => {
    await sql`UPDATE findings SET title='新版本 共享 合成 样本' WHERE id=${small.subject}`;
    await rebuild();
    const { operations } = await sql.begin(async lock => {
      // 队列已显式创建，锁住扫描游标使两个 worker 直接分领。读写都到达边表后立即放行。
      await lock`SELECT id FROM project_finding_candidate_scan WHERE id='global' FOR UPDATE`;
      await lock`LOCK TABLE project_finding_candidate_edges IN ACCESS EXCLUSIVE MODE`;
      const readers = Array.from({ length: 4 }, async () => {
        const [stale, current] = await Promise.all(projects.map(read));
        assert.equal(stale?.active_generation, a.active_generation);
        assert.equal(stale?.rebuilding, true);
        assert.equal(stale?.status, "stale");
        assert.deepEqual(stale?.items, []);
        assert.equal(current?.active_generation, b.active_generation);
        assert.equal(current?.rebuilding, true);
        assert.equal(current?.status, "succeeded");
        assert.deepEqual(current?.items, b.items);
      });
      const operations = Promise.allSettled([batch(), batch(), ...readers]);
      await waitForBlockedQueries(lock, "project_finding_candidate_edges", projects.length * (readers.length + 1));
      return { operations };
    });
    for (const result of await operations) {
      if (result.status === "rejected") throw result.reason;
      if (typeof result.value === "number") assert.equal(result.value, CANDIDATE_BATCH_SIZE);
    }
    await drain();
    await assert.rejects(readCandidatePage(large.subject, b.next_cursor, sql, large.project), { code: "CURSOR_GAP" });
    for (const [index, project] of projects.entries()) {
      const page = await read(project);
      assert.equal(page?.status, "succeeded");
      assert.notEqual(page.active_generation, [a, b][index].active_generation);
      assert.equal(page.examined, 25);
      assert.equal(page.items.length, 25);
      assert.ok(page.items.every(item => project.ids.includes(item.finding_id) && item.canvas_id === project.canvas));
      assert.equal(await readCandidatePage(project.subject, undefined, sql, projects[1 - index].project), null);
    }
  });

  const [{ default: websocket }, { registerRoutes }, { generateToken }] = await Promise.all([
    import("@fastify/websocket"), import("../../routes.js"), import("../../auth.js"),
  ]);
  await app.register(websocket);
  registerRoutes(app);
  const token = generateToken();
  await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
    VALUES('合成只读',${large.project},${token.prefix},${token.hash},ARRAY['findings:read'])`;
  for (const plane of ["候选", "词法"] as const) {
    await t.test(`${plane}查询由 PostgreSQL statement_timeout 中止，解锁后原查询返回完整页`, async () => {
      const candidate = plane === "候选";
      const query = () => candidate ? read(large) : searchFindingLexical(large.subject, undefined, sql, large.project);
      const get = (id: string) => app.inject({ method: "GET", url: `/findings/${id}/${candidate ? "candidates" : "lexical-search"}`,
        headers: { authorization: `Bearer ${token.plaintext}` } });
      assert.equal((await get(small.subject)).statusCode, 403);
      const before = await query();
      assert.equal(before?.items.length, 25);
      await sql.begin(async lock => {
        // 项目鉴权先读 findings；只拦截鉴权后的业务查询，不修改生产超时设置。
        if (candidate) await lock`LOCK TABLE project_finding_candidate_edges IN ACCESS EXCLUSIVE MODE`;
        else await lock`LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE`;
        const [response] = await Promise.all([get(large.subject), assert.rejects(query(), { code: "57014", message: /statement timeout/i })]);
        assert.equal(response.statusCode, 503);
        const error = response.json();
        assert.equal(error.error_code, candidate ? "CANDIDATE_QUERY_BUDGET_EXCEEDED" : "SEARCH_BUDGET_EXCEEDED");
        assert.ok(!("items" in error) && !("next_cursor" in error));
      });
      const after = await get(large.subject);
      assert.equal(after.statusCode, 200);
      assert.equal(after.json().examined, candidate ? 25 : 128);
      assert.deepEqual(after.json().items, before.items);
    });
  }
});

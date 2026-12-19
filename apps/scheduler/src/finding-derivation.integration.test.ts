import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("#1699 derived_from_finding_ids integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("#1699 emit_finding derived_from_finding_ids 落库、RepairFeedback 修正闭环、来源不可变、跨项目拒绝与详情投影", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_derive_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";

      const [fastifyMod, wsMod, dbMod, coreMod, routesMod, authMod, controlInputMod] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./core.js"),
        import("./routes.js"),
        import("./auth.js"),
        import("./control-input.js"),
      ]);

      const { default: Fastify } = fastifyMod;
      const { default: websocket } = wsMod;
      const { migrate, sql } = dbMod;
      const { ingestEvent } = coreMod;
      const { registerRoutes } = routesMod;
      const { generateToken } = authMod;
      const { ControlInputError } = controlInputMod;

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectA = randomUUID();
      const projectB = randomUUID();
      const canvasOrigin = randomUUID();
      const canvasCompose = randomUUID();
      const canvasOtherProj = randomUUID();
      const jobOrigin = randomUUID();
      const jobCompose = randomUUID();
      const jobOtherProj = randomUUID();
      const snapshot = {
        name: "audit",
        role_kind: "role",
        platform_tools: ["emit_finding", "emit_fact", "mark_job_done"],
        network_policy: { allow_egress: false },
      };
      const protocol = {
        mode: "hybrid",
        default_profile: "general",
        allowed_profiles: ["general"],
        scoring: { default_standard: "CVSS", default_version: "3.1", accepted_versions: ["3.1"], require_scoring_for_profiles: [] },
        display_name: "derive-test",
        source: "task",
      };

      await sql`
        INSERT INTO projects (id, name, config_json) VALUES
          (${projectA}, 'Derive Project A', '{"rules":{"hubEnabled":false}}'::jsonb),
          (${projectB}, 'Derive Project B', '{"rules":{"hubEnabled":false}}'::jsonb)`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json) VALUES
          (${canvasOrigin}, ${projectA}, 'Origin Canvas', ${sql.json({ effective_finding_protocol: protocol })}),
          (${canvasOtherProj}, ${projectB}, 'Other Project Canvas', ${sql.json({ effective_finding_protocol: protocol })})`;

      const addJob = async (jobId: string, projectId: string, canvasId: string) => {
        const attId = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json(snapshot)}, '{}'::jsonb)`;
        await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${attId}, ${jobId}, 1, 'active', 'agent.ready')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status) VALUES (${canvasId}, ${jobId}, 'intent', 'job-node', 'running')`;
      };

      await addJob(jobOrigin, projectA, canvasOrigin);
      await addJob(jobOtherProj, projectB, canvasOtherProj);

      // 1. 在源画布产出 2 条原始 Finding，以及在项目 B 产出 1 条跨项目 Finding（summary 满足 >= 32 非空字符硬契约）
      await ingestEvent(jobOrigin, {
        v: 1,
        event_id: randomUUID(),
        type: "finding",
        payload: {
          title: "源发现 1：调试接口泄露签名盐值",
          summary: "调试接口在未鉴权状态下返回了未脱敏的内部签名盐值与配置参数，攻击者可直接利用该盐值离线伪造管理令牌。",
          severity: "medium",
          location: "/api/debug/config",
          profile: "general",
        },
      } as never);
      await ingestEvent(jobOrigin, {
        v: 1,
        event_id: randomUUID(),
        type: "finding",
        payload: {
          title: "源发现 2：管理端点仅校验本地签名",
          summary: "管理导出端点未校验登录会话来源与租户上下文，仅校验基于共享盐值计算的本地 HMAC 签名即可放行。",
          severity: "low",
          location: "/api/admin/export",
          profile: "general",
        },
      } as never);
      await ingestEvent(jobOtherProj, {
        v: 1,
        event_id: randomUUID(),
        type: "finding",
        payload: {
          title: "跨项目发现（严禁泄露）",
          summary: "该条发现隶属于独立项目 B 的私有审计上下文，任何项目 A 的任务或复合发现都不得跨项目引用或读取它。",
          severity: "high",
          location: "/secret/b",
          profile: "general",
        },
      } as never);

      const originFindings = await sql`
        SELECT id, title, severity, verify_status, disposition, raw_json, artifact_id, node_id
        FROM findings WHERE project_id = ${projectA} ORDER BY created_at ASC`;
      assert.equal(originFindings.length, 2);
      const [src1, src2] = originFindings;
      const [otherFinding] = await sql`SELECT id FROM findings WHERE project_id = ${projectB}`;
      assert.ok(otherFinding);

      // 快照两条源 Finding 的全部关键状态，后续断言绝对不可变
      const src1Before = { severity: src1.severity, verify_status: src1.verify_status, disposition: src1.disposition };
      const src2Before = { severity: src2.severity, verify_status: src2.verify_status, disposition: src2.disposition };

      // 2. 同画布提交复合 Finding（关联 src1, src2）→ 写入 artifact_relations + canvas_edges('derived_from')，且不改写 src1/src2
      await ingestEvent(jobOrigin, {
        v: 1,
        event_id: randomUUID(),
        type: "finding",
        payload: {
          title: "同画布复合发现：伪造签名接管管理导出",
          summary: "组合源发现 1 泄露的内部签名盐值与源发现 2 的弱本地签名校验，攻击者可构造有效签名并直接导出管理员敏感数据。",
          severity: "high",
          location: "/api/admin/export",
          profile: "general",
          derived_from_finding_ids: [String(src1.id), String(src2.id)],
        },
      } as never);

      const [sameCanvasComposite] = await sql`
        SELECT id, artifact_id, node_id, raw_json, verify_status
        FROM findings WHERE project_id = ${projectA} AND title LIKE '同画布复合发现%'`;
      assert.ok(sameCanvasComposite);
      assert.deepEqual(sameCanvasComposite.raw_json.derived_from_finding_ids, [String(src1.id), String(src2.id)]);
      const sameCanvasRels = await sql`
        SELECT to_artifact_id::text, relation_type FROM artifact_relations
        WHERE from_artifact_id = ${sameCanvasComposite.artifact_id} AND relation_type = 'derived_from'`;
      assert.equal(sameCanvasRels.length, 2);
      const sameCanvasEdges = await sql`
        SELECT to_node_id::text, edge_type FROM canvas_edges
        WHERE canvas_id = ${canvasOrigin} AND from_node_id = ${sameCanvasComposite.node_id} AND edge_type = 'derived_from'`;
      assert.equal(sameCanvasEdges.length, 2);

      // 3. compose 画布（冻结 src1, src2 种子）：先传跨项目 Finding 被拒（可修正 ControlInputError），修正后接受且跨画布不建伪边
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json) VALUES (
          ${canvasCompose}, ${projectA}, 'Compose Chain Canvas',
          ${sql.json({
            kind: "compose",
            effective_finding_protocol: protocol,
            compose: {
              seeds: [
                { id: String(src1.id), title: String(src1.title), location: "/api/debug/config", canvas_id: canvasOrigin },
                { id: String(src2.id), title: String(src2.title), location: "/api/admin/export", canvas_id: canvasOrigin },
              ],
            },
          })}
        )`;
      await addJob(jobCompose, projectA, canvasCompose);

      // 拒绝跨项目引用（精确断言 invalid_finding_ref 且 path 指向 derived_from_finding_ids，而非被 summary 长度拦截）
      await assert.rejects(
        () =>
          ingestEvent(jobCompose, {
            v: 1,
            event_id: randomUUID(),
            type: "finding",
            payload: {
              title: "非法跨项目复合发现",
              summary: "该合成测试载荷故意尝试在项目 A 的 compose 任务中跨项目引用项目 B 的私有发现，以验证强制隔离拒绝。",
              location: "/api/admin/export",
              profile: "general",
              derived_from_finding_ids: [String(otherFinding.id)],
            },
          } as never),
        (err: unknown) =>
          err instanceof ControlInputError
          && err.code === "invalid_finding_ref"
          && String(err.path ?? "").startsWith("derived_from_finding_ids"),
      );

      // 修正为冻结种子 src1 + src2 后接受
      await ingestEvent(jobCompose, {
        v: 1,
        event_id: randomUUID(),
        type: "finding",
        payload: {
          title: "Compose 复合发现：跨任务串链利用",
          summary: "基于 compose 任务冻结的种子源发现 src1 与 src2，完整复现泄露签名盐值与弱管理端点校验的跨任务串链利用。",
          severity: "critical",
          location: "/api/admin/export",
          profile: "general",
          derived_from_finding_ids: [String(src1.id), String(src2.id)],
        },
      } as never);

      const [composeComposite] = await sql`
        SELECT id, artifact_id, node_id, raw_json FROM findings WHERE job_id = ${jobCompose}`;
      assert.ok(composeComposite);
      const composeRels = await sql`
        SELECT to_artifact_id::text FROM artifact_relations
        WHERE from_artifact_id = ${composeComposite.artifact_id} AND relation_type = 'derived_from'`;
      assert.equal(composeRels.length, 2);
      // 跨画布来源节点不在 canvasCompose 中，绝不建悬空/跨画布 canvas_edges
      const composeEdges = await sql`
        SELECT id FROM canvas_edges WHERE canvas_id = ${canvasCompose} AND edge_type = 'derived_from'`;
      assert.equal(composeEdges.length, 0);

      // 4. 校验源 Finding 状态绝对未被改写
      const [src1After] = await sql`SELECT severity, verify_status, disposition FROM findings WHERE id = ${src1.id}`;
      const [src2After] = await sql`SELECT severity, verify_status, disposition FROM findings WHERE id = ${src2.id}`;
      assert.deepEqual(src1After, src1Before);
      assert.deepEqual(src2After, src2Before);

      // 5. GET /findings/:id 返回只读 derived_from_findings 摘要且遵循同项目鉴权
      const tokA = generateToken();
      await sql`INSERT INTO api_tokens (name, token_prefix, token_hash, project_id, scopes) VALUES ('a-read', ${tokA.prefix}, ${tokA.hash}, ${projectA}, ${["findings:read"]})`;
      const detailRes = await app.inject({
        method: "GET",
        url: `/findings/${composeComposite.id}`,
        headers: { authorization: `Bearer ${tokA.plaintext}` },
      });
      assert.equal(detailRes.statusCode, 200, detailRes.payload);
      const derivedList = detailRes.json().derived_from_findings as Array<{ id: string; title: string; canvas_id: string }>;
      assert.equal(derivedList.length, 2);
      assert.deepEqual(derivedList.map((item) => item.id), [String(src1.id), String(src2.id)]);
      assert.equal(derivedList[0].canvas_id, canvasOrigin);
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 });
    }
  });
}

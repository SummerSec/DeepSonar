import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (!databaseUrl) {
  test("source management HTTP/PG requires an explicit test database", { skip: true }, () => {});
} else {
  test("global source management reuses identity and requires precise approval while project choices stay separate", async () => {
    const adminUrl = new URL(databaseUrl); adminUrl.pathname = "/postgres"; adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const name = `source_api_${process.pid}_${randomUUID().replaceAll("-", "")}`;
    const target = new URL(databaseUrl); target.pathname = `/${name}`; target.search = "";
    const blobDir = await mkdtemp(path.join(tmpdir(), "deepsonar-source-api-"));
    let created = false;
    let closeApp: (() => Promise<unknown>) | undefined;
    let closeSql: (() => Promise<unknown>) | undefined;
    const previous = { database: process.env.DATABASE_URL, blob: process.env.BLOB_DIR, mode: process.env.AGENT_MODE };
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`); created = true;
      process.env.DATABASE_URL = target.toString(); process.env.BLOB_DIR = blobDir; process.env.AGENT_MODE = "fake";
      const [{ sql, migrate }, { registerSkillSourceRoutes }, { validationHttpError }, { freezeJobSkillCatalog },
        { syncSkillSource }, { default: Fastify }] = await Promise.all([
        import("./db.js"), import("./domains/skill-source/routes.js"), import("./http-validation-error.js"),
        import("./job-skill-catalog.js"), import("./skill-sources.js"), import("fastify"),
      ]);
      closeSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false }); closeApp = () => app.close();
      let projectScope: string | null = null;
      app.addHook("onRequest", async (req) => {
        req.actor = { type: "api_token", id: null, name: "source-fixture", projectId: projectScope, scopes: ["skills:read", "skills:write"] };
      });
      app.setErrorHandler((error, _req, reply) => {
        const mapped = validationHttpError(error);
        reply.code(mapped?.statusCode ?? 500).send(mapped?.body ?? { error: "fixture unexpected error" });
      });
      const commit = "a".repeat(40);
      registerSkillSourceRoutes(app, (id, actor, signal, options) => syncSkillSource(id, actor, signal, {
        ...options, db: sql, databaseUrl: target.toString(),
        execFile: async (_command, args) => {
          if (args[0] === "clone") {
            const directory = path.join(String(args.at(-1)), "stable-id");
            await mkdir(directory, { recursive: true });
            await writeFile(path.join(directory, "SKILL.md"), "---\nname: fixture\ndescription: fixture\n---\nrouted candidate content");
            return { stdout: "" };
          }
          assert.equal(args.at(-1), "HEAD"); return { stdout: commit };
        },
      }));
      await app.ready();
      const requests = await Promise.all([
        app.inject({ method: "POST", url: "/skill-sources", payload: { name: `source-${randomUUID()}`, repo_url: "https://github.com/Fixture-Org/Source.git", branch: "main" } }),
        app.inject({ method: "POST", url: "/skill-sources", payload: { name: `source-${randomUUID()}`, repo_url: "https://github.com/fixture-org/source/", branch: "refs/heads/main" } }),
      ]);
      assert.deepEqual(requests.map((r) => r.statusCode).sort(), [200, 201]);
      const source = requests[0]!.json();
      const { assertImportedSourceIdentities } = await import("./domains/skill-source/registration.js");
      for (const suffix of ["fixture/greet", "plugin:fixture", "source:*"]) {
        const raw = `${source.id}:${suffix}`;
        assert.doesNotThrow(() => assertImportedSourceIdentities([raw], new Map([[source.id, source.id]])));
        assert.throws(() => assertImportedSourceIdentities([raw], new Map([[source.id, randomUUID()]])),
          (error: unknown) => error instanceof Error && "error_code" in error && error.error_code === "SKILL_SOURCE_SELECTOR_IDENTITY_MISMATCH");
        assert.equal(raw, `${source.id}:${suffix}`, "import validation never rewrites source-scoped selector history");
      }
      assert.equal(source.id, requests[1]!.json().id);
      assert.equal(source.trust_status, "quarantined"); assert.equal(source.enabled, false);
      const conflict = await app.inject({ method: "POST", url: "/skill-sources", payload: { name: source.name, repo_url: "https://github.com/fixture-org/other.git" } });
      assert.equal(conflict.statusCode, 409); assert.equal(conflict.json().error_code, "SKILL_SOURCE_NAME_CONFLICT");
      const invalid = await app.inject({ method: "POST", url: "/skill-sources", payload: { name: "unsafe", repo_url: "https://github.com/fixture-org/source.git?token=synthetic-must-not-echo" } });
      assert.equal(invalid.statusCode, 400); assert.doesNotMatch(invalid.payload, /synthetic-must-not-echo/);
      const projectA = randomUUID(), projectB = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES(${projectA},'source project A'),(${projectB},'source project B')`;
      projectScope = projectA;
      for (const request of [
        { method: "POST" as const, url: "/skill-sources", payload: { name: "denied", repo_url: "https://github.com/fixture-org/denied.git" } },
        { method: "POST" as const, url: `/skill-sources/${source.id}/sync` },
        { method: "POST" as const, url: `/skill-sources/${source.id}/trust`, payload: { trust_status: "trusted" } },
        { method: "DELETE" as const, url: `/skill-sources/${source.id}` },
      ]) {
        const denied = await app.inject(request);
        assert.equal(denied.statusCode, 403, denied.payload); assert.equal(denied.json().error_code, "PLATFORM_SCOPE_REQUIRED");
      }
      const saved = await app.inject({ method: "PUT", url: `/projects/${projectA}/skill-sources/${source.id}`, payload: { enabled: false } });
      assert.equal(saved.statusCode, 200, saved.payload); assert.equal(saved.json().project_enabled, false);
      projectScope = null;
      const synced = await app.inject({ method: "POST", url: `/skill-sources/${source.id}/sync?force=1` });
      assert.equal(synced.statusCode, 200, synced.payload);
      const hash = synced.json().candidate_hash;
      assert.match(hash, /^[0-9a-f]{64}$/);
      const [current] = await sql`SELECT * FROM skill_sources WHERE id=${source.id}`;
      assert.equal(current!.catalog_snapshot_hash, null, "HTTP sync cannot publish unapproved content");
      assert.equal(current!.enabled, false);
      await sql`UPDATE skill_sources SET candidate_json = candidate_json || ${sql.json({ files: { secret: "synthetic-candidate-body-must-not-leak" } })} WHERE id=${source.id}`;
      const detail = await app.inject({ method: "GET", url: `/skill-sources/${source.id}` });
      assert.equal(detail.json().candidate_hash, hash);
      assert.doesNotMatch(detail.payload, /synthetic-candidate-body-must-not-leak/);
      const nonce = { trust_status: "trusted", candidate_hash: hash, expected_epoch: String(current!.revocation_epoch), expected_instance_id: current!.source_instance_id };
      assert.equal((await app.inject({ method: "POST", url: `/skill-sources/${source.id}/trust`, payload: { trust_status: "trusted" } })).statusCode, 400);
      for (const patch of [{ candidate_hash: "f".repeat(64) }, { expected_instance_id: randomUUID() }, { expected_epoch: "999" }]) {
        const stale = await app.inject({ method: "POST", url: `/skill-sources/${source.id}/trust`, payload: { ...nonce, ...patch } });
        assert.equal(stale.statusCode, 409, stale.payload);
        const [unchanged] = await sql`SELECT catalog_snapshot_hash, trust_status, enabled FROM skill_sources WHERE id=${source.id}`;
        assert.equal(unchanged!.catalog_snapshot_hash, null); assert.equal(unchanged!.trust_status, "quarantined"); assert.equal(unchanged!.enabled, false);
      }
      const beforeApproval = await freezeJobSkillCatalog(sql as never, projectB);
      assert.equal(beforeApproval.sources.some((entry) => entry.source_id === source.id), false);
      const approved = await app.inject({ method: "POST", url: `/skill-sources/${source.id}/trust`, payload: nonce });
      assert.equal(approved.statusCode, 200, approved.payload); assert.equal(approved.json().catalog_snapshot_hash, hash);
      assert.equal(approved.json().candidate_hash, null); assert.equal(approved.json().enabled, true);
      const afterApproval = await freezeJobSkillCatalog(sql as never, projectB);
      assert.equal(afterApproval.sources.find((entry) => entry.source_id === source.id)?.manifest_hash, hash);
      assert.equal(beforeApproval.sources.some((entry) => entry.source_id === source.id), false, "old frozen catalog stays unchanged");
      for (const [id, expected] of [[projectA, false], [projectB, true]] as const) {
        const response = await app.inject({ method: "GET", url: `/projects/${id}/skill-sources` });
        assert.equal(response.statusCode, 200, response.payload);
        const bound = response.json().sources.find((s: { skill_source_id: string }) => s.skill_source_id === source.id);
        assert.equal(bound.project_enabled, expected); assert.equal(bound.catalog_snapshot_hash, hash);
        assert.equal(bound.source_instance_id, current!.source_instance_id);
      }

      // #1609 P1-3 / #1588：v0.8.3 漏种 DeepSonar-Skills（f250...）显式可审计恢复全边界回归
      const { DEEPSONAR_SKILLS_SOURCE_ID, OFFICIAL_SKILL_SOURCE_ID } = await import("./domains/skill-source/official-catalog.js");
      const { recoverOfficialSkillsSource } = await import("./domains/skill-source/official-skills-recovery.js");

      // 1) 已存在时拒绝重复恢复；项目限定令牌拒绝访问
      projectScope = projectA;
      const deniedRecover = await app.inject({
        method: "POST",
        url: "/skill-sources/official-skills/recover",
        payload: { confirm: true, reason: "project token must be denied" },
      });
      assert.equal(deniedRecover.statusCode, 403);
      assert.equal(deniedRecover.json().error_code, "PLATFORM_SCOPE_REQUIRED");
      projectScope = null;

      const alreadyPresent = await app.inject({
        method: "POST",
        url: "/skill-sources/official-skills/recover",
        payload: { confirm: true, reason: "check already present error" },
      });
      assert.equal(alreadyPresent.statusCode, 409);
      assert.equal(alreadyPresent.json().error_code, "OFFICIAL_SKILLS_ALREADY_PRESENT");

      // 2) 模拟 v0.8.2 -> v0.8.3 漏种（无删除审计，仅缺失 f250...），且项目 A 停用了 f150...
      await sql`DELETE FROM skill_sources WHERE id = ${DEEPSONAR_SKILLS_SOURCE_ID}`;
      await sql`INSERT INTO project_skill_sources (project_id, skill_source_id, enabled) VALUES (${projectA}, ${OFFICIAL_SKILL_SOURCE_ID}, false) ON CONFLICT (project_id, skill_source_id) DO UPDATE SET enabled = false`;

      // 3) 冲突保护：手工登记了同规范仓库地址的随机 UUID 行 -> 必须显式报告冲突拒绝，不制造歧义
      const manualConflict = await app.inject({
        method: "POST",
        url: "/skill-sources",
        payload: { name: "Manual-Skills-Alias", repo_url: "https://github.com/summersec/deepsonar-skills/", branch: "refs/heads/main" },
      });
      assert.equal(manualConflict.statusCode, 201, manualConflict.payload);
      const manualId = manualConflict.json().id;
      const conflictResp = await app.inject({
        method: "POST",
        url: "/skill-sources/official-skills/recover",
        payload: { confirm: true, reason: "recover with canonical repo alias conflict" },
      });
      assert.equal(conflictResp.statusCode, 409, conflictResp.payload);
      assert.equal(conflictResp.json().error_code, "OFFICIAL_SKILLS_RECOVERY_CONFLICT");
      assert.equal(conflictResp.json().details.conflict_kind, "canonical_repo");
      assert.equal(conflictResp.json().details.conflict_source_id, manualId);
      await sql`DELETE FROM skill_sources WHERE id = ${manualId}`;

      // 4) 写入审计失败必须整笔回滚，不能留下半写出的 f250... 行
      await assert.rejects(
        recoverOfficialSkillsSource(
          sql,
          { confirm: true, reason: "simulated audit write failure rollback" },
          { name: "source-fixture" },
          { recordAudit: async () => { throw new Error("SIMULATED_AUDIT_FAILURE"); } },
        ),
        /SIMULATED_AUDIT_FAILURE/,
      );
      assert.equal((await sql`SELECT id FROM skill_sources WHERE id = ${DEEPSONAR_SKILLS_SOURCE_ID}`).length, 0);

      // 5) 平台停用/隔离保留 + dry_run + 正常恢复与审计同事务落库
      await sql`UPDATE skill_sources SET trust_status = 'disabled', enabled = false WHERE id = ${OFFICIAL_SKILL_SOURCE_ID}`;
      const dryRunResp = await app.inject({
        method: "POST",
        url: "/skill-sources/official-skills/recover",
        payload: { confirm: true, reason: "dry run check disabled inheritance", dry_run: true },
      });
      assert.equal(dryRunResp.statusCode, 200, dryRunResp.payload);
      assert.equal(dryRunResp.json().dry_run, true);
      assert.equal(dryRunResp.json().recovered, false);
      assert.deepEqual(dryRunResp.json().inherited, {
        trust_status: "disabled",
        enabled: false,
        auto_update: "default",
        copied_project_disables: 1,
      });
      assert.equal((await sql`SELECT id FROM skill_sources WHERE id = ${DEEPSONAR_SKILLS_SOURCE_ID}`).length, 0);

      const recoveredDisabled = await app.inject({
        method: "POST",
        url: "/skill-sources/official-skills/recover",
        payload: { confirm: true, reason: "recover missed v0.8.3 seed preserving disabled state" },
      });
      assert.equal(recoveredDisabled.statusCode, 201, recoveredDisabled.payload);
      assert.equal(recoveredDisabled.json().recovered, true);
      assert.equal(recoveredDisabled.json().source.id, DEEPSONAR_SKILLS_SOURCE_ID);
      assert.equal(recoveredDisabled.json().source.trust_status, "disabled");
      assert.equal(recoveredDisabled.json().source.enabled, false);
      assert.equal(recoveredDisabled.json().source.auto_update, "default");
      const [copiedDisable] = await sql`SELECT enabled FROM project_skill_sources WHERE project_id = ${projectA} AND skill_source_id = ${DEEPSONAR_SKILLS_SOURCE_ID}`;
      assert.equal(copiedDisable?.enabled, false, "project-level disable must be inherited onto recovered f250...");
      const [recoverAudit] = await sql`SELECT action, actor_id, after_json FROM audit_logs WHERE action = 'skill_source.official_skills_recover' AND resource_id = ${DEEPSONAR_SKILLS_SOURCE_ID} ORDER BY id DESC LIMIT 1`;
      assert.equal(recoverAudit?.actor_id, "source-fixture");
      assert.equal(recoverAudit?.after_json?.copied_project_disables, 1);

      // 6) 通过管理 API 显式删除 f250...（同事务写入 skill_source.delete 审计）后，再次恢复必须被 fail-closed 拒绝
      const deletedResp = await app.inject({ method: "DELETE", url: `/skill-sources/${DEEPSONAR_SKILLS_SOURCE_ID}` });
      assert.equal(deletedResp.statusCode, 200, deletedResp.payload);
      const resurrectResp = await app.inject({
        method: "POST",
        url: "/skill-sources/official-skills/recover",
        payload: { confirm: true, reason: "must refuse resurrecting explicitly deleted source" },
      });
      assert.equal(resurrectResp.statusCode, 409, resurrectResp.payload);
      assert.equal(resurrectResp.json().error_code, "OFFICIAL_SKILLS_EXPLICITLY_DELETED");
      assert.equal((await sql`SELECT id FROM skill_sources WHERE id = ${DEEPSONAR_SKILLS_SOURCE_ID}`).length, 0);
    } finally {
      await closeApp?.(); await closeSql?.();
      if (created) await admin.unsafe(`DROP DATABASE "${name}"`);
      await admin.end();
      for (const [key, value] of [["DATABASE_URL", previous.database], ["BLOB_DIR", previous.blob], ["AGENT_MODE", previous.mode]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      assert.equal(path.dirname(path.resolve(blobDir)), path.resolve(tmpdir()));
      assert.ok(path.basename(blobDir).startsWith("deepsonar-source-api-"));
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}

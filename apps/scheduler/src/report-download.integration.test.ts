import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
type InjectResponse = { statusCode: number; payload: string; headers: Record<string, string | undefined> };

if (!testDatabaseUrl) {
  test("report download auth integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("report downloads enforce auth/scope/project ownership and preserve attachment bytes", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_report_download_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = path.resolve(process.cwd(), `data/report-download-test-${process.pid}-${Date.now()}`);
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;
    let sql: typeof import("./db.js").sql;
    let config: typeof import("./config.js").config;
    const ownProjectId = randomUUID();
    const otherProjectId = randomUUID();
    const ownCanvasId = randomUUID();
    const otherCanvasId = randomUUID();
    const ownReportId = randomUUID();
    const otherReportId = randomUUID();
    const sourceJobId = randomUUID();
    const findingId = randomUUID();
    const findingReportId = randomUUID();

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.BLOB_DIR = blobDir;
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";

      const [fastifyModule, websocketModule, dbModule, routesModule, authModule, configModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./auth.js"),
        import("./config.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      ({ sql } = dbModule);
      config = configModule.config;
      const { migrate } = dbModule;
      const { registerRoutes } = routesModule;
      const { generateToken } = authModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      await mkdir(path.join(blobDir, "reports", ownCanvasId), { recursive: true });
      await mkdir(path.join(blobDir, "reports", otherCanvasId), { recursive: true });
      await mkdir(path.join(blobDir, "finding-reports", findingId, "v1"), { recursive: true });
      const markdown = "# own report\n\nbytes must remain markdown\n";
      const findingMarkdown = "# finding report\n\nrequires findings read scope\n";
      const findingOpenUI = "root = ReportDocument(\"Finding report\", \"v1\", \"high\", \"summary\")\n";
      const findingOpenUISha256 = createHash("sha256").update(findingOpenUI, "utf8").digest("hex");
      const sarif = '{"version":"2.1.0","runs":[]}\n';
      await writeFile(path.join(blobDir, "reports", ownCanvasId, "report.md"), markdown, "utf8");
      await writeFile(path.join(blobDir, "reports", ownCanvasId, "report.sarif.json"), sarif, "utf8");
      await writeFile(path.join(blobDir, "reports", otherCanvasId, "report.md"), "# other\n", "utf8");
      await writeFile(path.join(blobDir, "finding-reports", findingId, "v1", "report.md"), findingMarkdown, "utf8");
      await writeFile(path.join(blobDir, "finding-reports", findingId, "v1", "report.openui"), findingOpenUI, "utf8");

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      await sql`
        INSERT INTO projects (id, name)
        VALUES (${ownProjectId}, 'report own'), (${otherProjectId}, 'report other')`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${ownCanvasId}, ${ownProjectId}, 'Own report task', ${sql.json({})}),
               (${otherCanvasId}, ${otherProjectId}, 'Other report task', ${sql.json({})})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${ownCanvasId}, 'root', 'root', 'analysis_complete', ${sql.json({})}),
               (${otherCanvasId}, 'root', 'root', 'analysis_complete', ${sql.json({})})`;
      await sql`
        INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, markdown_uri, sarif_uri)
        VALUES
          (${ownReportId}, ${ownCanvasId}, ${ownProjectId}, 1, 'succeeded', 'reports/test/v1/report-input.json', ${"0".repeat(64)}, ${sql.json({ confirmed_count: 1 })},
            ${path.posix.join("reports", ownCanvasId, "report.md")},
            ${path.posix.join("reports", ownCanvasId, "report.sarif.json")}),
          (${otherReportId}, ${otherCanvasId}, ${otherProjectId}, 1, 'succeeded', 'reports/test/v1/report-input.json', ${"0".repeat(64)}, ${sql.json({})},
            ${path.posix.join("reports", otherCanvasId, "report.md")}, NULL)`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${sourceJobId}, ${ownProjectId}, ${ownCanvasId}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json({})})`;
      await sql`
        INSERT INTO findings (
          id, project_id, job_id, fingerprint, title, severity, verify_status, raw_json
        ) VALUES (
          ${findingId}, ${ownProjectId}, ${sourceJobId}, 'report-download-finding',
          'Finding report scope', 'high', 'confirmed', ${sql.json({})}
        )`;
      await sql`
        INSERT INTO finding_reports (
          id, finding_id, canvas_id, project_id, version, status,
          input_uri, input_sha256, summary_json, markdown_uri, markdown_sha256,
          openui_uri, openui_sha256
        ) VALUES (
          ${findingReportId}, ${findingId}, ${ownCanvasId}, ${ownProjectId}, 1, 'succeeded',
          ${path.posix.join("finding-reports", findingId, "v1", "report-input.json")}, ${"0".repeat(64)},
          ${sql.json({ openui_source: "deterministic" })},
          ${path.posix.join("finding-reports", findingId, "v1", "report.md")}, ${"0".repeat(64)},
          ${path.posix.join("finding-reports", findingId, "v1", "report.openui")}, ${findingOpenUISha256}
        )`;

      const insertTokenWithMeta = async (name: string, scopes: string[], projectId?: string) => {
        const token = generateToken();
        await sql`
          INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
          VALUES (${name}, ${projectId ?? null}, ${token.prefix}, ${token.hash}, ${scopes})`;
        return { prefix: token.prefix, headers: { authorization: `Bearer ${token.plaintext}` } };
      };
      const insertToken = async (name: string, scopes: string[], projectId?: string) =>
        (await insertTokenWithMeta(name, scopes, projectId)).headers;
      const ownRead = await insertToken("report-own-read", ["tasks:read"], ownProjectId);
      const ownControl = await insertToken("report-own-control", ["tasks:read", "jobs:control"], ownProjectId);
      const ownFindingRead = await insertToken("report-own-finding-read", ["findings:read"], ownProjectId);
      const otherFindingRead = await insertToken("report-other-finding-read", ["findings:read"], otherProjectId);
      const revocableFindingRead = await insertTokenWithMeta("report-revocable-finding-read", ["findings:read"], ownProjectId);
      const ownWrongScope = await insertToken("report-own-wrong-scope", ["projects:read"], ownProjectId);

      const inject = (method: "GET" | "POST", url: string, headers?: Record<string, string>) =>
        app.inject({ method, url, headers } as never) as unknown as Promise<InjectResponse>;

      assert.equal((await inject("GET", `/reports/${ownReportId}/markdown`)).statusCode, 401, "no token must be 401");
      assert.equal((await inject("GET", `/reports/${ownReportId}/markdown`, ownWrongScope)).statusCode, 403, "wrong scope must be 403");

      const markdownResponse = await inject("GET", `/reports/${ownReportId}/markdown`, ownRead);
      assert.equal(markdownResponse.statusCode, 200, markdownResponse.payload);
      assert.match(markdownResponse.headers["content-type"] ?? "", /^text\/markdown/);
      assert.equal(markdownResponse.headers["content-disposition"], `attachment; filename="report-${ownReportId}.md"`);
      assert.equal(markdownResponse.payload, markdown);

      assert.equal(
        (await inject("GET", `/reports/${findingReportId}/markdown`, ownRead)).statusCode,
        403,
        "tasks:read must not download a Finding report",
      );
      const findingMarkdownResponse = await inject("GET", `/reports/${findingReportId}/markdown`, ownFindingRead);
      assert.equal(findingMarkdownResponse.statusCode, 200, findingMarkdownResponse.payload);
      assert.equal(findingMarkdownResponse.payload, findingMarkdown);
      const expectedFindingOpenUIUri = path.posix.join("finding-reports", findingId, "v1", "report.openui");
      for (const [label, headers, expectedStatus] of [
        ["no token", undefined, 401],
        ["tasks:read without findings:read", ownRead, 403],
        ["wrong scope projects:read", ownWrongScope, 403],
        ["cross-project findings:read", otherFindingRead, 403],
      ] as const) {
        const denied = await inject("GET", `/findings/${findingId}/reports`, headers);
        assert.equal(denied.statusCode, expectedStatus, `GET /findings/:id/reports (${label}) must be ${expectedStatus}`);
        assert.equal(denied.payload.includes(expectedFindingOpenUIUri), false, `${label} must not leak openui_uri`);
        assert.equal(denied.payload.includes(findingOpenUISha256), false, `${label} must not leak openui_sha256`);
      }
      assert.equal(
        (await inject("GET", `/findings/${findingId}/reports`, revocableFindingRead.headers)).statusCode,
        200,
        "active findings:read token must access Finding reports list",
      );
      await sql`UPDATE api_tokens SET revoked_at = now() WHERE token_prefix = ${revocableFindingRead.prefix}`;
      const revokedList = await inject("GET", `/findings/${findingId}/reports`, revocableFindingRead.headers);
      assert.equal(revokedList.statusCode, 401, "revoked token must be rejected on GET /findings/:id/reports");
      assert.equal(revokedList.payload.includes(expectedFindingOpenUIUri), false, "revoked token must not leak openui_uri");
      assert.equal(revokedList.payload.includes(findingOpenUISha256), false, "revoked token must not leak openui_sha256");

      const findingReportsListResponse = await inject("GET", `/findings/${findingId}/reports`, ownFindingRead);
      assert.equal(findingReportsListResponse.statusCode, 200, findingReportsListResponse.payload);
      const findingReportsList = JSON.parse(findingReportsListResponse.payload) as Array<{
        id: string;
        openui_uri?: string | null;
        openui_sha256?: string | null;
        summary_json?: { openui_source?: string };
      }>;
      assert.equal(findingReportsList[0]?.id, findingReportId);
      assert.equal(findingReportsList[0]?.openui_uri, expectedFindingOpenUIUri);
      assert.equal(findingReportsList[0]?.openui_sha256, findingOpenUISha256);
      assert.equal(findingReportsList[0]?.summary_json?.openui_source, "deterministic");
      assert.equal(
        (await inject("GET", `/reports/${findingReportId}/openui`, ownRead)).statusCode,
        403,
        "tasks:read must not download a Finding report OpenUI",
      );
      const findingOpenUIResponse = await inject("GET", `/reports/${findingReportId}/openui`, ownFindingRead);
      assert.equal(findingOpenUIResponse.statusCode, 200, findingOpenUIResponse.payload);
      assert.equal(findingOpenUIResponse.payload, findingOpenUI);
      assert.equal(
        createHash("sha256").update(findingOpenUIResponse.payload, "utf8").digest("hex"),
        findingReportsList[0]?.openui_sha256,
        "openui_sha256 in list must match actual downloaded report bytes",
      );
      assert.equal(
        (await inject("GET", `/reports/${ownReportId}/markdown`, ownFindingRead)).statusCode,
        403,
        "findings:read must not download a task report",
      );

      // 旧版模型报告可能把当时冻结的人工引用写入正文。下载时按当前权限核对原输入。
      const oldReportJob = randomUUID();
      const oldRef = randomUUID();
      const frozen = JSON.stringify({
        scope: "finding", report_version: 1, project: { id: ownProjectId }, task: { canvas_id: ownCanvasId },
        finding: { id: findingId, evidence_refs: [oldRef] },
      });
      const inputSha = createHash("sha256").update(frozen).digest("hex");
      const inputUri = `finding-reports/${findingId}/v1/report-input.json`;
      await sql`INSERT INTO jobs(id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${oldReportJob}, ${ownProjectId}, ${ownCanvasId}, ${findingId}, 'report', 'succeeded', ${sql.json({
          kind: "finding_report", report_mode: "llm_polish", finding_id: findingId, report_version: 1,
          report_input_json: frozen, report_input_uri: inputUri, report_input_sha256: inputSha,
        })}, '{}')`;
      await sql`UPDATE finding_reports SET report_job_id = ${oldReportJob}, input_sha256 = ${inputSha}
        WHERE id = ${findingReportId}`;
      const both = await insertToken("报告与任务可读", ["findings:read", "tasks:read"], ownProjectId);
      for (const ref of [randomUUID(), oldRef]) {
        await sql`INSERT INTO audit_logs(actor_type, actor_id, action, project_id, resource_type, resource_id, after_json)
          VALUES ('user', '人工确认', 'finding.disposition', ${ownProjectId}, 'finding', ${findingId},
            ${sql.json({ evidence_refs: [ref] })})`;
        for (const format of ["markdown", "openui", "html"]) {
          const url = `/reports/${findingReportId}/${format}`;
          const download = await inject("GET", url, ownFindingRead);
          assert.equal(download.statusCode, ref === oldRef ? 403 : 200, format);
          assert.equal((await inject("GET", url, both)).statusCode, 200, format);
        }
      }

      await sql`UPDATE finding_reports SET report_job_id = NULL WHERE id = ${findingReportId}`;
      const historyUrl = `/reports/${findingReportId}/markdown`;
      assert.equal((await inject("GET", historyUrl, ownFindingRead)).statusCode, 403, "有人工引用但无法核实历史输入时拒绝下载");
      assert.equal((await inject("GET", historyUrl, both)).payload, findingMarkdown, "授权读取仍保留原报告字节");

      const sarifResponse = await inject("GET", `/reports/${ownReportId}/sarif`, ownRead);
      assert.equal(sarifResponse.statusCode, 200, sarifResponse.payload);
      assert.match(sarifResponse.headers["content-type"] ?? "", /^application\/sarif\+json/);
      assert.equal(sarifResponse.headers["content-disposition"], `attachment; filename="report-${ownReportId}.sarif"`);
      assert.equal(sarifResponse.payload, sarif);

      const ownMetadata = await inject("GET", `/canvases/${ownCanvasId}/report`, ownRead);
      assert.equal(ownMetadata.statusCode, 200, ownMetadata.payload);
      assert.equal(JSON.parse(ownMetadata.payload).id, ownReportId);
      assert.equal((await inject("GET", `/reports/${otherReportId}/markdown`, ownRead)).statusCode, 403, "cross-project report must be denied");
      assert.equal((await inject("GET", `/canvases/${otherCanvasId}/report`, ownRead)).statusCode, 403, "canvas ownership remains enforced");

      const { startupConsoleFixture } = await import("./startup-console.fixture.js");
      const warming = await startupConsoleFixture();
      try {
        const url = `/reports/${ownReportId}/markdown`;
        assert.equal((await warming.inject({ url })).statusCode, 401);
        assert.equal((await warming.inject({ url, headers: ownWrongScope })).statusCode, 403);
        assert.equal((await warming.inject({ url, headers: ownRead })).payload, markdown);
        const cross = await warming.inject({ url: `/reports/${otherReportId}/markdown`, headers: ownRead });
        assert.equal(cross.statusCode, 403);
        assert.doesNotMatch(cross.payload, /# other/);
      } finally { await warming.close(); }

      const noAuthRetry = await inject("POST", `/canvases/${ownCanvasId}/report/retry`, ownRead);
      assert.equal(noAuthRetry.statusCode, 403, "tasks:read cannot retry");
      const controlRetry = await inject("POST", `/canvases/${ownCanvasId}/report/retry`, ownControl);
      assert.notEqual(controlRetry.statusCode, 403, controlRetry.payload);

      // Auth-off compatibility: no Bearer is accepted, while the same
      // attachment contract remains in force.
      (config.auth as { required: boolean }).required = false;
      const authOff = await inject("GET", `/reports/${ownReportId}/markdown`);
      assert.equal(authOff.statusCode, 200, authOff.payload);
      assert.equal(authOff.payload, markdown);
      (config.auth as { required: boolean }).required = true;
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      await rm(blobDir, { recursive: true, force: true }).catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });
}

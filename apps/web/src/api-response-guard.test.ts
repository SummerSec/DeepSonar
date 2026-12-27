import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { afterEach } from "node:test";
import { fileURLToPath } from "node:url";
import { api, ApiResponseFormatError, AssetReadError } from "./api";
import {
  extractJsonErrorDetail,
  parseValidatedJson,
  parseValidatedJsonRecord,
  readOptionalJsonRecord,
  unwrapPageItems,
} from "./api-response-guard";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("health requests select the public or authenticated endpoint and avoid cached progress", async () => {
  const calls: Array<[string, RequestCache | undefined]> = [];
  globalThis.fetch = async (input, init) => {
    calls.push([String(input), init?.cache]);
    return jsonResponse({ ok: true, ready: false, version: "fixture" });
  };
  await api.health();
  await api.health(true);
  await api.health(false);
  assert.deepEqual(calls, [
    ["/api/health", "no-store"],
    ["/api/health/startup", "no-store"],
    ["/api/health", "no-store"],
  ]);
});

function htmlOkResponse(): Response {
  return new Response("<html><body>502 Bad Gateway</body></html>", {
    status: 200,
    headers: { "content-type": "text/html" },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("api-response-guard rejects invalid JSON, null, primitives, and malformed shapes with readable errors", async () => {
  await assert.rejects(
    () => parseValidatedJson(htmlOkResponse(), "/projects"),
    (err: unknown) =>
      err instanceof ApiResponseFormatError
      && err.reason === "invalid_json"
      && err.status === 200
      && err.message.includes("非有效 JSON"),
  );

  for (const invalid of [null, "ok", 42, true]) {
    await assert.rejects(
      () => parseValidatedJson(jsonResponse(invalid), "/projects"),
      (err: unknown) =>
        err instanceof ApiResponseFormatError
        && err.reason === "invalid_shape"
        && err.message.includes("异常响应结构"),
    );
  }

  await assert.rejects(
    () => parseValidatedJsonRecord(jsonResponse([1, 2, 3]), "/jobs/1"),
    (err: unknown) => err instanceof ApiResponseFormatError && err.reason === "invalid_shape",
  );

  assert.deepEqual(unwrapPageItems<{ id: string }>([{ id: "a" }], "/jobs"), [{ id: "a" }]);
  assert.deepEqual(unwrapPageItems<{ id: string }>({ items: [{ id: "b" }] }, "/jobs"), [{ id: "b" }]);
  assert.throws(
    () => unwrapPageItems({ items: "not-an-array" }, "/jobs"),
    (err: unknown) => err instanceof ApiResponseFormatError && err.reason === "invalid_shape",
  );

  assert.equal(await readOptionalJsonRecord(htmlOkResponse()), null);
  assert.equal(await readOptionalJsonRecord(jsonResponse(null, 500)), null);
  assert.equal(await readOptionalJsonRecord(jsonResponse(["bad"], 500)), null);
  assert.deepEqual(
    extractJsonErrorDetail(await readOptionalJsonRecord(jsonResponse({ error_code: "BAD_INPUT", error: "字段缺失" }, 400))),
    { errorCode: "BAD_INPUT", message: "字段缺失", detail: "BAD_INPUT: 字段缺失" },
  );
});

test("api.ts hardened endpoints reject HTML/null/malformed responses instead of crashing on cast", async () => {
  globalThis.fetch = (async () => htmlOkResponse()) as typeof fetch;
  await assert.rejects(() => api.projects(), ApiResponseFormatError);
  await assert.rejects(() => api.canvasReport("canvas-1"), ApiResponseFormatError);
  await assert.rejects(() => api.findingCandidates("finding-1"), ApiResponseFormatError);
  await assert.rejects(() => api.findingLexicalSearch("finding-1"), ApiResponseFormatError);
  await assert.rejects(() => api.uploadImport(new Blob(["pack"])), ApiResponseFormatError);
  await assert.rejects(() => api.projectSharedAssets("proj-1"), AssetReadError);

  globalThis.fetch = (async () => jsonResponse({ unexpected: true })) as typeof fetch;
  await assert.rejects(() => api.canvasReport("canvas-1"), ApiResponseFormatError);
  await assert.rejects(() => api.findingCandidates("finding-1"), ApiResponseFormatError);
  await assert.rejects(() => api.findingLexicalSearch("finding-1"), ApiResponseFormatError);
  await assert.rejects(() => api.sharedAssetDetails("asset-1"), ApiResponseFormatError);
  await assert.rejects(() => api.reportCitations("rep-1", new AbortController().signal), ApiResponseFormatError);
  await assert.rejects(() => api.uploadImport(new Blob(["pack"])), ApiResponseFormatError);
  await assert.rejects(() => api.jobs({}), ApiResponseFormatError);
  await assert.rejects(() => api.previewAttachment("/attachments/1", new AbortController().signal), ApiResponseFormatError);
  await assert.rejects(
    () => api.previewSharedAsset({
      id: "asset-1",
      version_id: "ver-1",
      version: 1,
      content_sha256: "a".repeat(64),
      metadata_etag: "etag-1",
    } as never, new AbortController().signal),
    AssetReadError,
  );

  // 非 JSON 或 null 错误体也不得崩溃
  globalThis.fetch = (async () => jsonResponse(null, 502)) as typeof fetch;
  await assert.rejects(() => api.projects(), /\/projects -> 502/);
  await assert.rejects(() => api.uploadImport(new Blob(["pack"])), /upload -> 502/);
});

test("api.ts hardened endpoints accept valid runtime shapes", async () => {
  const revision = "a".repeat(64);
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith("/canvases/c1/report")) {
      return jsonResponse({ id: "rep-1", canvas_id: "c1", status: "succeeded" });
    }
    if (url.includes("/candidates")) {
      return jsonResponse({ subject_id: "f1", status: "succeeded", items: [] });
    }
    if (url.includes("/lexical-search")) {
      return jsonResponse({ subject_id: "f1", items: [] });
    }
    if (url.includes("/citations")) {
      return jsonResponse({ recorded: true, items: [] });
    }
    if (url.endsWith("/imports")) {
      return jsonResponse({ id: "imp-1", status: "uploaded" });
    }
    if (url.includes("/shared-assets")) {
      return jsonResponse({ items: [], limit: 20, offset: 0, result_revision: revision, counts: {} });
    }
    return jsonResponse({ items: [{ id: "job-1" }] });
  }) as typeof fetch;

  const report = await api.canvasReport("c1");
  assert.equal(report.id, "rep-1");
  const candidates = await api.findingCandidates("f1");
  assert.deepEqual(candidates.items, []);
  const lexical = await api.findingLexicalSearch("f1");
  assert.deepEqual(lexical.items, []);
  const citations = await api.reportCitations("rep-1", new AbortController().signal);
  assert.equal(citations.recorded, true);
  const imp = await api.uploadImport(new Blob(["pack"]));
  assert.equal(imp.id, "imp-1");
  const dir = await api.projectSharedAssets("p1");
  assert.equal(dir.result_revision, revision);
  const jobs = await api.jobs({});
  assert.equal(jobs.length, 1);
});

test("apps/web/src production code contains zero unvalidated .json() as casts", () => {
  const srcRoot = path.dirname(fileURLToPath(import.meta.url));
  const violations: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !/\.test\.(?:ts|tsx)$/.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!;
          if (/^\s*(?:\/\/|\*)/.test(line)) continue;
          if (/\.json\(\)\)?\s+as\b/.test(line)) {
            violations.push(`${path.relative(srcRoot, full)}:${i + 1}: ${line.trim()}`);
          }
        }
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(violations, [], violations.join("\n"));
});

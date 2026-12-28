import assert from "node:assert/strict";
import test from "node:test";
import { buildOpenApiDocument } from "./openapi.js";

test("report download OpenAPI advertises scopes, attachment headers, and binary MIME", () => {
  const document = buildOpenApiDocument() as {
    paths: Record<string, Record<string, { [key: string]: any }>>;
  };
  const markdown = document.paths["/reports/{id}/markdown"].get;
  const sarif = document.paths["/reports/{id}/sarif"].get;
  const openui = document.paths["/reports/{id}/openui"].get;
  const html = document.paths["/reports/{id}/html"].get;
  const retry = document.paths["/canvases/{id}/report/retry"].post;
  const findingReport = document.paths["/findings/{id}/report"];
  const projectReports = document.paths["/projects/{id}/reports"].get;
  assert.equal(markdown["x-deepsonar-scope"], "tasks:read | findings:read");
  assert.ok(markdown.responses["200"].content["text/markdown"]);
  assert.ok(markdown.responses["200"].headers["Content-Disposition"]);
  assert.equal(sarif["x-deepsonar-scope"], "tasks:read");
  assert.ok(sarif.responses["200"].content["application/sarif+json"]);
  assert.ok(sarif.responses["200"].headers["Content-Disposition"]);
  assert.equal(openui["x-deepsonar-scope"], "tasks:read | findings:read");
  assert.ok(openui.responses["200"].content["text/plain"]);
  assert.ok(openui.responses["200"].headers["Content-Disposition"]);
  assert.equal(html["x-deepsonar-scope"], "tasks:read | findings:read");
  assert.ok(html.responses["200"].content["text/html"]);
  assert.ok(html.responses["200"].headers["Content-Disposition"]);
  assert.equal(retry["x-deepsonar-scope"], "jobs:control");
  assert.equal(findingReport.get["x-deepsonar-scope"], "findings:read");
  assert.equal(findingReport.post["x-deepsonar-scope"], "jobs:control");
  const findingReports = document.paths["/findings/{id}/reports"].get;
  assert.equal(findingReports["x-deepsonar-scope"], "findings:read");
  const findingReportItemProps = findingReports.responses["200"].content["application/json"].schema.items.properties;
  assert.deepEqual(findingReportItemProps.openui_uri, { type: "string", nullable: true });
  assert.deepEqual(findingReportItemProps.openui_sha256, { type: "string", nullable: true });
  for (const path of ["/projects/{id}/canvases", "/projects/{id}/reports", "/findings", "/projects/{id}/findings/summary"]) {
    const query = document.paths[path].get.parameters;
    for (const name of ["time_from", "time_before"]) {
      assert.equal(query.find((p: { name: string }) => p.name === name)?.schema.format, "date-time", path);
    }
  }
  assert.equal(projectReports["x-deepsonar-scope"], "tasks:read");
  assert.ok(projectReports.parameters?.some((parameter: { name?: string }) => parameter.name === "canvas_id"));
});

test("schema responses remain JSON schemas instead of being mistaken for response objects", () => {
  const document = buildOpenApiDocument() as {
    paths: Record<string, Record<string, { [key: string]: any }>>;
  };
  const readiness = document.paths["/readiness"].get.responses["200"];
  assert.equal(readiness.content["application/json"].schema.$ref, "#/components/schemas/ReadinessResponse");
});

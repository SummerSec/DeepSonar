import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRuntimeImageToolWhitelist,
  createRuntimeImageToolUsageObserver,
  extractMatchedToolsFromShellCommand,
  extractShellCommandFromToolEvent,
} from "./tool-usage-observer.js";
import { deriveObservationStatus } from "./tool-observability.js";

function transactionDb<T extends object>(query: T) {
  return Object.assign(query, { begin: (run: (tx: T) => Promise<void>) => run(query) }) as never;
}

test("whitelist only registers tools from frozen tools_json and safe aliases", () => {
  const whitelist = buildRuntimeImageToolWhitelist([
    { name: "ripgrep", version: "14.1.0", capabilities: [] },
    { name: "jq", version: "1.7", capabilities: [] },
  ]);
  assert.equal(whitelist.get("ripgrep"), "ripgrep");
  assert.equal(whitelist.get("rg"), "ripgrep");
  assert.equal(whitelist.get("jq"), "jq");
  assert.equal(whitelist.has("curl"), false);
  assert.equal(whitelist.has("fd"), false);
});

test("shell lexer extracts whitelisted tools across segments, wrappers, env vars and paths", () => {
  const whitelist = buildRuntimeImageToolWhitelist([
    { name: "ripgrep", version: "14.1.0", capabilities: [] },
    { name: "jq", version: "1.7", capabilities: [] },
    { name: "python3", version: "3.11", capabilities: [] },
  ]);
  const cmd = `FOO=bar timeout 30 env -u SECRET /usr/bin/rg "token=abc" | jq '.items[]' && python3 -c "print('curl')"`;
  const matched = extractMatchedToolsFromShellCommand(cmd, whitelist);
  assert.deepEqual(matched, ["ripgrep", "jq", "python3"]);
});

test("shell lexer ignores non-whitelisted tools, quoted pipes, and raw arguments", () => {
  const whitelist = buildRuntimeImageToolWhitelist([
    { name: "jq", version: "1.7", capabilities: [] },
  ]);
  const cmd = `echo "rg foo | jq bar" && curl -H "Authorization: Bearer super-secret" https://example.invalid`;
  assert.deepEqual(extractMatchedToolsFromShellCommand(cmd, whitelist), []);
});

test("extractShellCommandFromToolEvent handles bash/shell/run_command and rejects non-shell tools", () => {
  assert.equal(extractShellCommandFromToolEvent("bash", { command: "jq ." }), "jq .");
  assert.equal(extractShellCommandFromToolEvent("run_command", { cmd: "rg foo" }), "rg foo");
  assert.equal(extractShellCommandFromToolEvent("read_file", { path: "/tmp/a" }), null);
});

test("observer flushes counts without persisting raw command text or secrets", async () => {
  const capturedQueries: Array<{ sql: string; values: unknown[] }> = [];
  const fakeDb = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?");
    capturedQueries.push({ sql: sqlText, values });
    if (sqlText.includes("SELECT tools_json")) {
      return Promise.resolve([{ tools_json: [{ name: "jq", version: "1.7" }] }]);
    }
    return Promise.resolve([]);
  };

  const observer = createRuntimeImageToolUsageObserver({
    db: transactionDb(fakeDb),
    projectId: "00000000-0000-4000-8000-000000000001",
    jobId: "00000000-0000-4000-8000-000000000002",
    attemptId: "00000000-0000-4000-8000-000000000003",
    runtimeImageId: "00000000-0000-4000-8000-000000000004",
    runtimeImageVersionId: "00000000-0000-4000-8000-000000000005",
    imageKey: "deepsonar-base",
    toolsManifestSha256: "a".repeat(64),
    flushIntervalMs: 60_000,
  });

  observer.observeStreamEvent("bash", { command: `jq '.token' --arg secret TOP_SECRET_VALUE` });
  await observer.flush();

  const serialized = JSON.stringify(capturedQueries);
  assert.equal(serialized.includes("TOP_SECRET_VALUE"), false);
  assert.equal(serialized.includes("--arg"), false);
  assert.ok(capturedQueries.some((q) => q.sql.includes("INSERT INTO runtime_image_tool_usage_runs")));
  assert.ok(capturedQueries.some((q) => q.sql.includes("INSERT INTO runtime_image_tool_usages") && q.values.includes("jq")));
});

test("observer records covered run row even when zero whitelisted commands occurred", async () => {
  const capturedQueries: string[] = [];
  const fakeDb = (strings: TemplateStringsArray) => {
    const sqlText = strings.join("?");
    capturedQueries.push(sqlText);
    if (sqlText.includes("SELECT tools_json")) {
      return Promise.resolve([{ tools_json: [{ name: "jq", version: "1.7" }] }]);
    }
    return Promise.resolve([]);
  };

  const observer = createRuntimeImageToolUsageObserver({
    db: transactionDb(fakeDb),
    projectId: "00000000-0000-4000-8000-000000000001",
    jobId: "00000000-0000-4000-8000-000000000002",
    attemptId: "00000000-0000-4000-8000-000000000003",
    runtimeImageId: "00000000-0000-4000-8000-000000000004",
    runtimeImageVersionId: "00000000-0000-4000-8000-000000000005",
    imageKey: "deepsonar-base",
    toolsManifestSha256: null,
    flushIntervalMs: 60_000,
  });

  await observer.flush();
  assert.ok(capturedQueries.some((q) => q.includes("INSERT INTO runtime_image_tool_usage_runs")));
  assert.equal(capturedQueries.some((q) => q.includes("INSERT INTO runtime_image_tool_usages")), false);
});

test("deriveObservationStatus cleanly separates all 5 states", () => {
  assert.equal(deriveObservationStatus({ totalJobs: 0, observedJobs: 0, invocationCount: 0 }), "no_runs");
  assert.equal(deriveObservationStatus({ totalJobs: 3, observedJobs: 0, invocationCount: 0 }), "uncollected");
  assert.equal(deriveObservationStatus({ totalJobs: 3, observedJobs: 2, invocationCount: 0 }), "partial_no_usage_observed");
  assert.equal(deriveObservationStatus({ totalJobs: 3, observedJobs: 3, invocationCount: 0 }), "no_direct_usage_observed");
  assert.equal(deriveObservationStatus({ totalJobs: 3, observedJobs: 2, invocationCount: 5 }), "observed_used");
});

test("aspect automatically observes future custom image tools from frozen tools_json without hardcoding", async () => {
  const capturedQueries: Array<{ sql: string; values: unknown[] }> = [];
  const fakeDb = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?");
    capturedQueries.push({ sql: sqlText, values });
    if (sqlText.includes("SELECT tools_json")) {
      return Promise.resolve([{ tools_json: [{ name: "fn-scanner", version: "2.1.0" }] }]);
    }
    return Promise.resolve([]);
  };

  const aspect = createRuntimeImageToolUsageObserver({
    db: transactionDb(fakeDb),
    projectId: "00000000-0000-4000-8000-000000000011",
    jobId: "00000000-0000-4000-8000-000000000012",
    attemptId: "00000000-0000-4000-8000-000000000013",
    runtimeImageId: "00000000-0000-4000-8000-000000000014",
    runtimeImageVersionId: "00000000-0000-4000-8000-000000000015",
    imageKey: "deepsonar-future-custom",
    toolsManifestSha256: "b".repeat(64),
    flushIntervalMs: 60_000,
  });

  aspect.observeStreamEvent("bash", { command: "fn-scanner --token SECRET_FUTURE_TOKEN --target app.internal" });
  await aspect.flush();

  const serialized = JSON.stringify(capturedQueries);
  assert.equal(serialized.includes("SECRET_FUTURE_TOKEN"), false);
  assert.equal(serialized.includes("app.internal"), false);
  assert.ok(
    capturedQueries.some(
      (q) =>
        q.sql.includes("INSERT INTO runtime_image_tool_usage_runs")
        && q.values.includes("deepsonar-future-custom"),
    ),
  );
  assert.ok(
    capturedQueries.some(
      (q) =>
        q.sql.includes("INSERT INTO runtime_image_tool_usages")
        && q.values.includes("fn-scanner")
        && q.values.includes(1),
    ),
  );
});

test("#2091 清单加载失败不登记零调用，恢复后只写一次缓冲计数", async () => {
  let offline = true;
  const writes: unknown[][] = [];
  const db = transactionDb(async (parts: TemplateStringsArray, ...values: unknown[]) => {
    if (parts.join("").includes("SELECT tools_json")) {
      if (offline) throw new Error("synthetic lookup failure");
      return [{ tools_json: [{ name: "jq", version: "1" }] }];
    }
    writes.push(values);
    return [];
  });
  const observer = createRuntimeImageToolUsageObserver({
    db, jobId: "j", attemptId: "a", projectId: "p", runtimeImageId: "i", runtimeImageVersionId: "v", imageKey: "base",
  });
  observer.observeStreamEvent("bash", { command: "jq" });
  await observer.flush();
  assert.equal(writes.length, 0);
  offline = false;
  await Promise.all([observer.flush(), observer.flush()]);
  assert.equal(writes.filter(row => row.includes("jq")).length, 1);
  assert.equal(writes[0]?.at(-1), 1);
});

test("#2091 预热队列超限保留已知调用，不登记完整覆盖", async () => {
  const queries: string[] = [];
  const db = transactionDb(async (parts: TemplateStringsArray) => {
    const query = parts.join("");
    queries.push(query);
    return [{ tools_json: [{ name: "jq", version: "1" }] }];
  });
  const observer = createRuntimeImageToolUsageObserver({
    db, jobId: "j", attemptId: "a", projectId: "p", runtimeImageId: "i", runtimeImageVersionId: "v", imageKey: "base",
  });
  for (let i = 0; i < 300; i++) observer.observeStreamEvent("bash", { command: "jq" });
  await observer.flush();
  assert.ok(queries.some(q => q.includes("INSERT INTO runtime_image_tool_usages")));
  assert.ok(!queries.some(q => q.includes("INSERT INTO runtime_image_tool_usage_runs")));
});

test("#2091 周期写入只保留已知调用，收尾补齐并发到达的计数后才登记覆盖", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes: string[] = [];
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  const db = transactionDb(async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = parts.join("");
    if (query.includes("SELECT tools_json")) return [{ tools_json: [{ name: "jq", version: "1" }] }];
    if (query.includes("INSERT INTO runtime_image_tool_usages")) {
      writes.push("tool:" + String(values.at(-1)));
      await pending;
    } else if (query.includes("INSERT INTO runtime_image_tool_usage_runs")) {
      writes.push("run:" + String(values.at(-1)));
    }
    return [];
  });
  const observer = createRuntimeImageToolUsageObserver({
    db, jobId: "j", attemptId: "a", projectId: "p", runtimeImageId: "i", runtimeImageVersionId: "v",
    imageKey: "base", flushIntervalMs: 100,
  });
  observer.observeStreamEvent("bash", { command: "jq" });
  t.mock.timers.tick(101);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(writes, ["tool:1"]);
  observer.observeStreamEvent("bash", { command: "jq" });
  const final = observer.flush();
  resume();
  await final;
  assert.deepEqual(writes, ["tool:1", "tool:2", "run:2"]);
});

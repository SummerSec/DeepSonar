import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import test from "node:test";
import {
  JobEvidenceWriter,
  readSessionArtifact,
  MAX_STREAM_RETAINED_BYTES,
  appendOtlpEnvelope,
  clearJobEvidenceSecrets,
  parseStreamFile,
  readEvidenceManifest,
  readEvidenceManifestOrInflight,
  readGzipTail,
  readNormalizedStream,
  readNormalizedStreamPage,
  registerJobEvidenceSecrets,
} from "./evidence.js";
import { config } from "./config.js";
import { encodeCursor } from "./pagination.js";
import { readRuntimeArtifact } from "./runtime-evidence.js";
import { runRealAgent, type OpenSandboxSession } from "@deepsonar/runtime-sandbox";

const gzipP = promisify(gzip);
const gunzipP = promisify(gunzip);

test("PTY transport diagnosis survives wrapper, runner and finalized Evidence without replay", async () => {
  // Exercise the built private adapters without exposing test-only package API.
  const { openOpenSandboxPty } = await import(new URL("../../../packages/runtime-sandbox/dist/opensandbox-pty.js", import.meta.url).href);
  const { createOpenSandboxRuntimeHost } = await import(new URL("../../../packages/runtime-sandbox/dist/opensandbox.js", import.meta.url).href);
  const jobId = "00000000-0000-4000-8000-000000001088";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const writer = new JobEvidenceWriter(jobId, "test", "attempt-pty");
  const pending: Promise<unknown>[] = [];
  const endpointSecret = "pty-endpoint-sensitive";
  const jobSecret = "pty-job-sensitive";
  let starts = 0;
  const observations: import("@deepsonar/runtime-sandbox").RuntimeProcessObservation[] = [];
  const session: OpenSandboxSession = {
    id: "sandbox-pty-test",
    async run() { return { exitCode: 0, stdout: "", stderr: "" }; },
    async runAsync() {
      starts++;
      const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
      const emit = (type: string, event: Record<string, unknown> = {}) => listeners.get(type)?.forEach(listener => listener(event));
      let prompted = false;
      return openOpenSandboxPty(
        { httpUrl: "http://localhost:44772", headers: { "OPEN-SANDBOX-API-KEY": endpointSecret } },
        { command: "claude", pty: false },
        {
          fetchImpl: async () => new Response(JSON.stringify({ session_id: "pty-evidence" })),
          openWebSocket: () => ({
            readyState: 1, binaryType: "arraybuffer",
            addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
              listeners.set(type, [...(listeners.get(type) ?? []), listener]);
              if (type === "open") queueMicrotask(() => emit("open"));
            },
            send(data: unknown) {
              if (!(data instanceof Uint8Array)) return;
              const payload = data[0] === 0 ? data.subarray(1) : data;
              for (const rawLine of Buffer.from(payload).toString("utf8").split("\n")) {
                const line = rawLine.trim();
                if (!line.startsWith("{")) continue;
                let frame: { id?: string; type?: string };
                try { frame = JSON.parse(line); } catch { continue; }
                if (frame.type === "get_state") {
                  const resp = JSON.stringify({ id: frame.id, type: "response", command: "get_state", success: true, data: { sessionId: "session-pty", sessionFile: "/workspace/.deepsonar-home/.pi/agent/session-pty.jsonl" } }) + "\n";
                  emit("message", { data: Buffer.concat([Buffer.from([1]), Buffer.from(resp)]) });
                } else if (frame.type === "prompt" && !prompted) {
                  prompted = true;
                  const resp = JSON.stringify({ id: frame.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\n"
                    + JSON.stringify({ type: "agent_start" }) + "\n";
                  emit("message", { data: Buffer.concat([Buffer.from([1]), Buffer.from(resp)]) });
                  emit("error", { error: Object.assign(new Error(`network timeout ${endpointSecret} ${jobSecret} https://host/?token=private`), { code: "ECONNRESET" }) });
                  emit("close", { code: 1006, reason: `${endpointSecret} ${jobSecret}`, wasClean: false });
                }
              }
            },
            close() {},
          }),
        },
      );
    },
    async writeFile() {}, async readFile() { return Buffer.from(""); },
    async getState() { return "Running"; }, async kill() {}, async close() {},
  };
  try {
    const result = await runRealAgent(createOpenSandboxRuntimeHost(session), {
      provider: "pi", env: {}, input: "test", secretValues: [jobSecret],
      onProcessDiagnostic: async observation => { observations.push(observation); },
      onEvent: event => { pending.push(writer.appendNormalized(event)); },
    });
    assert.equal(result.terminalOutcome, "failure");
    assert.equal(result.runnerErrorSource, "process");
    assert.match(result.error ?? "", /OPENSANDBOX_PTY_/);
    assert.equal(starts, 1, "diagnostic network/timeout must not reopen a CLI");
    assert.equal(observations.length, 1);
    assert.equal(observations[0].process_id, "pty-evidence");
    assert.equal(observations[0].cleanup?.outcome, "confirmed");
    await Promise.all(pending);
    await writer.finalize();
    const records = await readNormalizedStream(jobId);
    const diagnostic = records.find(record => record.type === "runtime.diagnostic" && record.code === "OPENSANDBOX_PTY_TERMINATION");
    assert.ok(diagnostic, "diagnostic must be readable after finalization");
    assert.equal(diagnostic.process_sequence, 1);
    assert.equal(diagnostic.termination, "transport_error");
    assert.equal((diagnostic.websocket_close as Record<string, unknown>).code, 1006);
    assert.equal(diagnostic.exit_frame, null);
    assert.equal(records.some(record => record.type === "run.retrying"), false);
    assert.doesNotMatch(JSON.stringify(records), /pty-endpoint-sensitive|pty-job-sensitive|https:|token=private/);
  } finally {
    await Promise.allSettled(pending);
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime capability secrets are redacted from normalized and OTLP evidence", async () => {
  const jobId = "00000000-0000-0000-0000-000000000091";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const secret = "deepsonarcap_deadbeef_exact-runtime-secret-value";
  const writer = new JobEvidenceWriter(jobId, "test", "attempt-secret");
  registerJobEvidenceSecrets(jobId, [secret]);
  try {
    await writer.appendNormalized({ type: "text.delta", delta: `leak=${secret}` });
    await appendOtlpEnvelope(jobId, "logs", "application/json", { body: `Bearer ${secret}` });
    const { manifest } = await writer.finalize();
    const contents = await Promise.all(manifest.files.map(async (file) => {
      const raw = await readFile(path.join(root, file.path));
      return file.path.endsWith(".gz") ? (await gunzipP(raw)).toString("utf8") : raw.toString("utf8");
    }));
    assert.equal(contents.some((content) => content.includes(secret)), false);
    assert.equal(contents.some((content) => content.includes("[REDACTED]")), true);
  } finally {
    clearJobEvidenceSecrets(jobId);
    await rm(root, { recursive: true, force: true });
  }
});

test("JobEvidenceWriter scrubs NUL from CLI stream frames before append (#548)", async () => {
  const jobId = "00000000-0000-4000-8000-000000000548";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const writer = new JobEvidenceWriter(jobId, "test", "attempt-nul");
  try {
    await writer.appendNormalized({ type: "text.delta", delta: "before\u0000after" });
    const raw = await readFile(path.join(root, "attempts", "attempt-nul", "stream.ndjson"), "utf8");
    assert.equal(raw.includes("\u0000"), false);
    assert.match(raw, /before after/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("gzip evidence tail stops at decompression budget instead of inflating a bomb", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deepsonar-evidence-"));
  const archive = path.join(dir, "stream.ndjson.gz");
  try {
    const compressed = await gzipP(Buffer.alloc(65 * 1024 * 1024, 0x78));
    await writeFile(archive, compressed);
    const result = await readGzipTail(archive);
    assert.equal(result.truncated, true);
    assert.ok(result.raw.byteLength <= 8 * 1024 * 1024);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("raw tail alignment is trimmed exactly once so the first complete record survives", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deepsonar-evidence-"));
  const archive = path.join(dir, "stream.ndjson");
  const max = 8 * 1024 * 1024;
  const first = `${JSON.stringify({ attempt_id: "attempt", seq: 1, type: "text.delta", delta: "first" })}\n`;
  const second = `${JSON.stringify({ attempt_id: "attempt", seq: 2, type: "text.delta", delta: "second" })}\n`;
  try {
    await writeFile(archive, Buffer.concat([
      Buffer.alloc(max - 500, 0x78),
      Buffer.from(first),
      Buffer.from(second),
      Buffer.alloc(1000, 0x79),
    ]));
    const parsed = await parseStreamFile(archive, "attempt", false);
    assert.ok(parsed.records.some((record) => record.seq === 2), "first aligned record should remain visible");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("normalized stream publication can wait for delayed evidence persistence", async () => {
  const jobId = "00000000-0000-0000-0000-000000000099";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const writer = new JobEvidenceWriter(jobId, "test", "attempt-delay");
  (writer as unknown as { queue: Promise<void> }).queue = delayed;
  let published = false;
  const persisted = writer.appendNormalized({ type: "text.delta", delta: "delayed" }).then(() => { published = true; });
  await Promise.resolve();
  assert.equal(published, false);
  release();
  await persisted;
  assert.equal(published, true);
  const streamPath = path.join(root, "attempts", "attempt-delay", "stream.ndjson");
  assert.match((await readFile(streamPath, "utf8")), /"seq":1/);
  await rm(root, { recursive: true, force: true });
});

test("missing finalized manifest exposes a bounded synthetic inflight manifest without a fake Session", async () => {
  const jobId = "00000000-0000-0000-0000-000000000093";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  try {
    for (let index = 0; index < 33; index += 1) {
      const attempt = `attempt-${String(index).padStart(2, "0")}`;
      const dir = path.join(root, "attempts", attempt);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "stream.ndjson"),
        `${JSON.stringify({ attempt_id: attempt, seq: 1, type: "text.delta", delta: attempt })}\n`,
      );
    }
    const manifest = await readEvidenceManifestOrInflight(jobId, {
      cli: "claude-code",
      captureError: "sandbox destroyed; Session unavailable",
    });
    assert.ok(manifest);
    assert.equal(manifest.synthetic, true);
    assert.equal(manifest.inflight, true);
    assert.equal(manifest.truncated, true);
    assert.equal(manifest.files.length, 32);
    assert.equal(manifest.finalized_at, null);
    assert.equal(manifest.session_id, null);
    assert.equal(manifest.capture_error, "sandbox destroyed; Session unavailable");
    assert.ok(manifest.files.every((file) => file.kind === "stream" && file.sha256 === null && file.inflight));

    const stream = await readNormalizedStreamPage(jobId, { tail: true, limit: 1 });
    assert.equal(stream.items.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence request applies a total decompression budget across archives", async () => {
  const jobId = "00000000-0000-0000-0000-000000000098";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  try {
    const files = ["attempt-a", "attempt-b"];
    for (const attempt of files) {
      const dir = path.join(root, "attempts", attempt);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "stream.ndjson.gz"), await gzipP(Buffer.alloc(64 * 1024 * 1024, 0x78)));
    }
    await writeFile(path.join(root, "manifest.json"), JSON.stringify({
      v: 1,
      job_id: jobId,
      cli: "test",
      session_id: null,
      created_at: new Date().toISOString(),
      finalized_at: new Date().toISOString(),
      files: files.map((attempt) => ({
        name: attempt,
        path: `attempts/${attempt}/stream.ndjson.gz`,
        kind: "stream",
        bytes: 1,
        sha256: "",
      })),
    }));
    const result = await readNormalizedStreamPage(jobId, { limit: 1 });
    assert.equal(result.truncated, true);
    assert.equal(result.gap, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tail prioritizes the current raw attempt over an exhausted archive budget", async () => {
  const jobId = "00000000-0000-0000-0000-000000000097";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const attempts = Array.from({ length: 32 }, (_, index) => `archive-${String(index).padStart(2, "0")}`);
  try {
    const files = [];
    for (const [index, attempt] of attempts.entries()) {
      const dir = path.join(root, "attempts", attempt);
      await mkdir(dir, { recursive: true });
      const streamPath = path.join(dir, "stream.ndjson.gz");
      await writeFile(streamPath, await gzipP(Buffer.from(JSON.stringify({ attempt_id: attempt, seq: 1, at: index + 1 }) + "\n")));
      files.push({
        name: attempt,
        path: `attempts/${attempt}/stream.ndjson.gz`,
        kind: "stream" as const,
        bytes: 1,
        sha256: "",
      });
    }
    const current = path.join(root, "attempts", "attempt-current");
    await mkdir(current, { recursive: true });
    await writeFile(
      path.join(current, "stream.ndjson"),
      `${JSON.stringify({ attempt_id: "attempt-current", seq: 1, at: 1000 })}\n`,
    );
    await writeFile(path.join(root, "manifest.json"), JSON.stringify({
      v: 1,
      job_id: jobId,
      cli: "test",
      session_id: null,
      created_at: new Date().toISOString(),
      finalized_at: new Date().toISOString(),
      files,
    }));

    const result = await readNormalizedStreamPage(jobId, { tail: true, limit: 1 });
    assert.equal(result.items[0]?.attempt_id, "attempt-current");
    assert.equal(result.truncated, true);
    assert.equal(result.gap, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cursor attempts beyond early archives are read before the archive budget is spent", async () => {
  const jobId = "00000000-0000-0000-0000-000000000096";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const attempts = Array.from({ length: 32 }, (_, index) => `archive-${String(index).padStart(2, "0")}`);
  try {
    const files = [];
    for (const [index, attempt] of attempts.entries()) {
      const dir = path.join(root, "attempts", attempt);
      await mkdir(dir, { recursive: true });
      const streamPath = path.join(dir, "stream.ndjson.gz");
      await writeFile(streamPath, await gzipP(Buffer.from(JSON.stringify({ attempt_id: attempt, seq: 1, at: index + 1 }) + "\n")));
      files.push({
        name: attempt,
        path: `attempts/${attempt}/stream.ndjson.gz`,
        kind: "stream" as const,
        bytes: 1,
        sha256: "",
      });
    }
    const current = path.join(root, "attempts", "attempt-current");
    await mkdir(current, { recursive: true });
    await writeFile(
      path.join(current, "stream.ndjson"),
      `${JSON.stringify({ attempt_id: "attempt-current", seq: 1, at: 1000 })}\n${JSON.stringify({ attempt_id: "attempt-current", seq: 2, at: 1001 })}\n`,
    );
    await writeFile(path.join(root, "manifest.json"), JSON.stringify({
      v: 1,
      job_id: jobId,
      cli: "test",
      session_id: null,
      created_at: new Date().toISOString(),
      finalized_at: new Date().toISOString(),
      files,
    }));

    const result = await readNormalizedStreamPage(jobId, {
      after: encodeCursor({ kind: "stream", attempt_id: "attempt-current", seq: 1 }),
      limit: 1,
    });
    assert.equal(result.items[0]?.attempt_id, "attempt-current");
    assert.equal(result.items[0]?.seq, 2);
    assert.equal(result.gap, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retained records stay byte-bounded while tail and cursor prioritize current attempts", async () => {
  const jobId = "00000000-0000-0000-0000-000000000095";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const attempts = ["archive-a", "archive-b", "archive-c"];
  const payload = "x".repeat(240 * 1024);
  try {
    const files = [];
    for (const [index, attempt] of attempts.entries()) {
      const dir = path.join(root, "attempts", attempt);
      await mkdir(dir, { recursive: true });
      const lines = Array.from({ length: 30 }, (_, seq) => JSON.stringify({
        attempt_id: attempt,
        seq: seq + 1,
        at: index + 1,
        payload,
      })).join("\n") + "\n";
      const streamPath = path.join(dir, "stream.ndjson.gz");
      await writeFile(streamPath, await gzipP(Buffer.from(lines)));
      files.push({
        name: attempt,
        path: `attempts/${attempt}/stream.ndjson.gz`,
        kind: "stream" as const,
        bytes: Buffer.byteLength(lines),
        sha256: "",
      });
    }
    const current = path.join(root, "attempts", "attempt-current");
    await mkdir(current, { recursive: true });
    await writeFile(
      path.join(current, "stream.ndjson"),
      `${JSON.stringify({ attempt_id: "attempt-current", seq: 1, at: 1000, payload: "current" })}\n${JSON.stringify({ attempt_id: "attempt-current", seq: 2, at: 1001, payload: "current-next" })}\n`,
    );
    await writeFile(path.join(root, "manifest.json"), JSON.stringify({
      v: 1,
      job_id: jobId,
      cli: "test",
      session_id: null,
      created_at: new Date().toISOString(),
      finalized_at: new Date().toISOString(),
      files,
    }));

    const retained = await readNormalizedStream(jobId, { tail: true });
    const retainedBytes = retained.reduce((total, record) => total + Buffer.byteLength(JSON.stringify(record), "utf8"), 0);
    assert.ok(retainedBytes <= MAX_STREAM_RETAINED_BYTES);
    assert.ok(retained.some((record) => record.attempt_id === "attempt-current"));

    const after = encodeCursor({ kind: "stream", attempt_id: "attempt-current", seq: 1 });
    const cursorPage = await readNormalizedStreamPage(jobId, { after, limit: 1 });
    assert.equal(cursorPage.items[0]?.attempt_id, "attempt-current");
    assert.equal(cursorPage.items[0]?.seq, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tail keeps the newest records when one file exceeds the record cap", async () => {
  const jobId = "00000000-0000-0000-0000-000000000094";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const attempt = "attempt-many";
  try {
    const dir = path.join(root, "attempts", attempt);
    await mkdir(dir, { recursive: true });
    const lines = Array.from({ length: 20_050 }, (_, index) => JSON.stringify({
      attempt_id: attempt,
      seq: index + 1,
      at: index + 1,
      type: "text.delta",
    })).join("\n") + "\n";
    await writeFile(path.join(dir, "stream.ndjson"), lines);

    const tail = await readNormalizedStreamPage(jobId, { tail: true, limit: 1 });
    assert.equal(tail.items[0]?.seq, 20_050);
    assert.equal(tail.truncated, true);
    assert.equal(tail.gap, true);

    const cursor = encodeCursor({ kind: "stream", attempt_id: attempt, seq: 20_040 });
    const suffix = await readNormalizedStreamPage(jobId, { after: cursor, limit: 1 });
    assert.equal(suffix.items[0]?.seq, 20_041);
    assert.equal(suffix.truncated, undefined);
    assert.equal(suffix.gap, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#765 large RPC artifact survives finalization with an attempt-scoped hash and path", async () => {
  const jobId = "00000000-0000-4000-8000-000000000765";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const writer = new JobEvidenceWriter(jobId, "pi", "rpc-capture");
  const artifact = { name: "pi-rpc-12345678-1234-4000-8000-123456789012-1.json", content: JSON.stringify({ type: "message_update", text: "中".repeat(400_000) }) };
  try {
    const reference = await writer.appendRuntimeArtifact(artifact);
    assert.equal(await readFile(path.join(root, reference), "utf8"), artifact.content);
    const sourceHash = createHash("sha256").update(artifact.content).digest("hex");
    const beforeFinalize = await readRuntimeArtifact(jobId, { path: reference, attempt_id: "rpc-capture", sha256: sourceHash, pointer: "/text", bytes: 1_200_000 });
    assert.equal(beforeFinalize.value, "中".repeat(400_000), "read full UTF-8 text before finalize, not an inline preview");
    assert.equal(beforeFinalize.source.sha256, sourceHash);
    assert.notEqual(beforeFinalize.sha256, sourceHash, "payload and archive hashes have different scopes");
    const { manifest } = await writer.finalize();
    const entry = manifest.files.find(f => f.path === reference)!;
    assert.equal(entry.bytes, Buffer.byteLength(artifact.content));
    assert.equal(entry.sha256, createHash("sha256").update(artifact.content).digest("hex"));
    assert.equal(entry.kind, "vendor_export");
    assert.equal((await readSessionArtifact(jobId, reference))?.content.toString("utf8"), artifact.content);
    assert.equal(await readSessionArtifact(jobId, "attempts/other/runtime/unknown.json"), null);
    await assert.rejects(writer.appendRuntimeArtifact({ ...artifact, name: "../other-attempt/secret.json" }), /Invalid runtime artifact name/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#990 RPC read verifies source, pointers, typed arrays and missing local bytes after restart", async () => {
  const jobId = "00000000-0000-4000-8000-000000000990";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const writer = new JobEvidenceWriter(jobId, "pi", "rpc-read");
  const name = "pi-rpc-12345678-1234-4000-8000-123456789012-1.json";
  const value = { message: { content: Array.from({ length: 160 }, (_, i) => ({ type: "text", text: `block-${i}` })) }, "a/b~c": { "": "完整正文" } };
  const content = JSON.stringify(value);
  try {
    const ref = await writer.appendRuntimeArtifact({ name, content });
    const input = { path: ref, attempt_id: "rpc-read", sha256: createHash("sha256").update(content).digest("hex") };
    const resumed = new JobEvidenceWriter(jobId, "pi", "rpc-read");
    const array = await readRuntimeArtifact(jobId, { ...input, pointer: "/message/content" });
    assert.deepEqual(array.value, value.message.content);
    assert.equal(array.encoding, "json");
    assert.equal(array.bytes, Buffer.byteLength(JSON.stringify(value.message.content)));
    assert.equal((await readRuntimeArtifact(jobId, { ...input, pointer: "/a~1b~0c/", bytes: 12 })).value, "完整正文");
    assert.deepEqual((await readRuntimeArtifact(jobId, input)).value, value);
    for (const [change, code] of [
      [{ attempt_id: "other-attempt" }, "PI_RPC_ARCHIVE_NOT_FOUND"],
      [{ path: "../outside.json" }, "PI_RPC_ARCHIVE_NOT_FOUND"],
      [{ sha256: "0".repeat(64) }, "PI_RPC_ARCHIVE_HASH_MISMATCH"],
      [{ pointer: "/message/content/160" }, "PI_RPC_POINTER_NOT_FOUND"],
      [{ pointer: "/message/content/01" }, "PI_RPC_POINTER_NOT_FOUND"],
      [{ pointer: "/__proto__" }, "PI_RPC_POINTER_NOT_FOUND"],
      [{ pointer: "/bad~2escape" }, "PI_RPC_POINTER_INVALID"],
      [{ pointer: "/a~1b~0c/", bytes: 4 }, "PI_RPC_PAYLOAD_SIZE_MISMATCH"],
    ] as const) await assert.rejects(readRuntimeArtifact(jobId, { ...input, ...change }), new RegExp(code));
    const pending = readRuntimeArtifact(jobId, input);
    await assert.rejects(readRuntimeArtifact(jobId, input), /PI_RPC_READ_BUSY/);
    await pending;
    await resumed.finalize();
    assert.deepEqual((await readRuntimeArtifact(jobId, input)).value, value);
    await writeFile(path.join(root, ref), content.replace("block-159", "wrong-159"));
    await assert.rejects(readRuntimeArtifact(jobId, input), /PI_RPC_ARCHIVE_HASH_MISMATCH/);
    await rm(path.join(root, ref));
    await assert.rejects(readRuntimeArtifact(jobId, input), /PI_RPC_ARCHIVE_UNAVAILABLE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#990 partial RPC manifests preserve inflight streams and restart capture warnings", async () => {
  const jobId = "00000000-0000-4000-8000-000000000996";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const writer = new JobEvidenceWriter(jobId, "pi", "rpc-partial");
  try {
    await writer.appendNormalized({ type: "text.delta", delta: "persisted before RPC" });
    const warning = "Session cannot be recovered after restart";
    const before = await readEvidenceManifestOrInflight(jobId, { captureError: warning });
    assert.equal(before?.synthetic, true);
    const ref = await writer.appendRuntimeArtifact({ name: "pi-rpc-abcd-1.json", content: "{}" });
    const resumed = new JobEvidenceWriter(jobId, "pi", "rpc-partial");
    const partial = await readEvidenceManifestOrInflight(jobId, { captureError: warning });
    assert.equal(partial?.inflight, true);
    assert.equal(partial?.synthetic, undefined, "the durable archive index is not fabricated");
    assert.equal(partial?.capture_error, warning);
    assert.ok(partial?.files.some(file => file.path === ref && file.sha256 !== null));
    const stream = partial?.files.find(file => file.path === "attempts/rpc-partial/stream.ndjson");
    assert.equal(stream?.kind, "stream");
    assert.equal(stream?.inflight, true);
    assert.equal(stream?.sha256, null);
    assert.ok(stream!.bytes > 0);
    assert.equal(partial?.files.length, 2);
    await resumed.finalize();
    const finished = await readEvidenceManifestOrInflight(jobId);
    assert.ok(finished?.finalized_at);
    assert.equal(finished?.inflight, undefined);
    assert.ok(finished?.files.some(file => file.path.endsWith("stream.ndjson.gz") && file.sha256 !== null));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#990 historical RPC reads redact OM before selecting pointers and preserve source identity", async () => {
  const jobId = "00000000-0000-4000-8000-000000000993";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const writer = new JobEvidenceWriter(jobId, "claude-code", "rpc-history");
  const content = JSON.stringify({ type: "response", success: false, state: { customType: "om.observations.recorded",
    data: { content: "RPC_PRIVATE_OM_CANARY" } } });
  try {
    const ref = await writer.appendRuntimeArtifact({ name: "pi-rpc-abcd-1.json", content });
    const input = { path: ref, attempt_id: "rpc-history", sha256: createHash("sha256").update(content).digest("hex") };
    const selected = await readRuntimeArtifact(jobId, { ...input, pointer: "/state/data/content" });
    assert.equal(selected.value, "[REDACTED: observational-memory]");
    assert.equal(selected.source.sha256, input.sha256);
    assert.equal(selected.sha256, createHash("sha256").update(String(selected.value)).digest("hex"));
    assert.equal((await readRuntimeArtifact(jobId, { ...input, pointer: "/success", bytes: 5 })).value, false);
    const session = await readSessionArtifact(jobId, ref);
    assert.ok(session);
    assert.ok(!session.content.toString("utf8").includes("RPC_PRIVATE_OM_CANARY"), "mixed CLI manifests still redact runtime RPC files");
    assert.equal(await readFile(path.join(root, ref), "utf8"), content, "projection never rewrites source");
    const manifestPath = path.join(root, "manifest.json");
    const manifestText = await readFile(manifestPath, "utf8");
    const oversized = JSON.parse(manifestText);
    oversized.files[0].bytes = 128 * 1024 * 1024 + 1;
    await writeFile(manifestPath, JSON.stringify(oversized));
    await assert.rejects(readRuntimeArtifact(jobId, input), /PI_RPC_READ_BUDGET_EXCEEDED/);
    await writeFile(manifestPath, manifestText);
    assert.equal((await readRuntimeArtifact(jobId, input)).source.sha256, input.sha256, "budget rejection releases the read slot");
    const invalid = "{invalid json";
    const invalidPath = await writer.appendRuntimeArtifact({ name: "pi-rpc-abcd-2.json", content: invalid });
    await assert.rejects(readRuntimeArtifact(jobId, { ...input, path: invalidPath, sha256: createHash("sha256").update(invalid).digest("hex") }), /PI_RPC_ARCHIVE_INVALID_JSON/);
    await writer.finalize();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#990 RPC archive count budget and immutability survive a new writer for the same Attempt", async () => {
  const jobId = "00000000-0000-4000-8000-000000000991";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const prefix = "pi-rpc-12345678-1234-4000-8000-123456789012-";
  try {
    const writer = new JobEvidenceWriter(jobId, "pi", "rpc-budget");
    for (let i = 1; i <= 128; i++) await writer.appendRuntimeArtifact({ name: `${prefix}${i}.json`, content: "{}" });
    const resumed = new JobEvidenceWriter(jobId, "pi", "rpc-budget");
    await assert.rejects(resumed.appendRuntimeArtifact({ name: `${prefix}129.json`, content: "{}" }), /Runtime artifact budget exceeded/);
    const another = new JobEvidenceWriter(jobId, "pi", "rpc-budget");
    await assert.rejects(another.appendRuntimeArtifact({ name: `${prefix}1.json`, content: "{\"replacement\":true}" }), /Runtime artifact already exists/);
    const ref = `attempts/rpc-budget/runtime/${prefix}1.json`;
    assert.equal(await readFile(path.join(root, ref), "utf8"), "{}");
    await another.appendNormalized({ type: "runtime.diagnostic", code: "PI_RPC_CAPTURE_WRITE_FAILED" });
    const finalized = await another.finalize();
    assert.equal(finalized.manifest.capture_error, "Runtime artifact capture failed");
    assert.ok(finalized.manifest.files.some(file => file.kind === "stream"), "rejected capture does not poison finalization");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#990 unindexed archives and interrupted temporary writes consume restart budgets without becoming references", async () => {
  const jobId = "00000000-0000-4000-8000-000000000994";
  const root = path.join(config.storage.blobDir, "jobs", jobId);
  const runtimeDir = path.join(root, "attempts", "rpc-unindexed", "runtime");
  try {
    await mkdir(runtimeDir, { recursive: true });
    await Promise.all(Array.from({ length: 126 }, (_, index) => writeFile(path.join(runtimeDir, `pi-rpc-abcd-${index}.json`), "{}")));
    await writeFile(path.join(runtimeDir, "pi-rpc-abcd-127.json.1.1.tmp"), "{}");
    await writeFile(path.join(runtimeDir, "pi-rpc-abcd-128.json.1.1.tmp"), "{}");
    const writer = new JobEvidenceWriter(jobId, "pi", "rpc-unindexed");
    await assert.rejects(writer.appendRuntimeArtifact({ name: "pi-rpc-abcd-129.json", content: "{}" }), /Runtime artifact budget exceeded/);
    await writer.appendNormalized({ type: "runtime.diagnostic", code: "PI_RPC_CAPTURE_WRITE_FAILED" });
    const finalized = await writer.finalize();
    assert.ok(finalized.manifest.files.every(file => file.kind !== "vendor_export"), "unindexed captures never become trusted references");
    assert.equal(finalized.manifest.capture_error, "Runtime artifact capture failed");
    const ref = "attempts/rpc-unindexed/runtime/pi-rpc-abcd-0.json";
    await assert.rejects(readRuntimeArtifact(jobId, { path: ref, attempt_id: "rpc-unindexed", sha256: createHash("sha256").update("{}").digest("hex") }), /PI_RPC_ARCHIVE_NOT_FOUND/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("path traversal jobId is rejected by evidence and runtime artifact readers", async () => {
  const traversalJobId = "../../etc/passwd";
  await assert.rejects(readEvidenceManifest(traversalJobId), /非法 job id/);
  await assert.rejects(readEvidenceManifestOrInflight(traversalJobId), /非法 job id/);
  await assert.rejects(readNormalizedStreamPage(traversalJobId), /非法 job id/);
  await assert.rejects(
    readRuntimeArtifact(traversalJobId, {
      path: "attempts/a1/runtime/pi-rpc-abcd-0.json",
      attempt_id: "a1",
      sha256: createHash("sha256").update("{}").digest("hex"),
    }),
    /PI_RPC_READ_INVALID/,
  );
});

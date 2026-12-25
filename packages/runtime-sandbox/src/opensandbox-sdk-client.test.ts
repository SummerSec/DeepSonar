import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ConnectionConfig, Sandbox, SandboxManager } from "@alibaba-group/opensandbox";
import { createSdkOpenSandboxClient, assertOpenSandboxSdkPin, commandWithEnv, installedOpenSandboxSdkVersion, isOpenSandboxGoneError, classifyOpenSandboxUploadFault, isOpenSandboxUploadFailureMessage, isTransientOpenSandboxUploadError, joinCommandLogText, normalizeOpenSandboxSdkError, writeFilesWithRetry } from "./opensandbox-sdk-client.js";
import { OPENSANDBOX_SDK_VERSION } from "./opensandbox-version.js";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "./runtime-adapters.js";

test("OpenSandbox SDK pin matches the installed package and rejects drift", () => {
  assert.equal(installedOpenSandboxSdkVersion(), OPENSANDBOX_SDK_VERSION);
  assert.equal(assertOpenSandboxSdkPin(OPENSANDBOX_SDK_VERSION), OPENSANDBOX_SDK_VERSION);
  assert.throws(() => assertOpenSandboxSdkPin("0.0.1"), /OPENSANDBOX_SDK_PIN_MISMATCH/);
  assert.throws(() => assertOpenSandboxSdkPin("latest"), /OPENSANDBOX_SDK_UNPINNED/);
});

test("OpenSandbox SDK connections disable implicit wake retry on create and reconnect", async (t) => {
  const configs: ConnectionConfig[] = [];
  const capture = (config?: ConnectionConfig) => {
    assert.ok(config instanceof ConnectionConfig, "exercise the installed SDK constructor");
    configs.push(config);
    throw new Error("unit SDK operation stopped before network");
  };
  t.mock.method(Sandbox, "create", async (options: { connectionConfig?: ConnectionConfig }) => capture(options.connectionConfig));
  t.mock.method(Sandbox, "connect", async (options: { connectionConfig?: ConnectionConfig }) => capture(options.connectionConfig));
  const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
  try {
    await assert.rejects(client.create({
      image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
      env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
      timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
    }), /unit SDK operation stopped before network/);
    assert.equal(await client.connect("unit-sandbox"), undefined);
    assert.equal(configs.length, 2);
    assert.equal(configs[0], configs[1], "client shares only the uninitialized base");
    for (const config of configs) {
      assert.equal(config.wakeRetry.enabled, false);
      assert.equal(config.disableMetrics, true);
      assert.equal(config.useServerProxy, true);
      assert.equal(config.requestTimeoutSeconds, 180);
      assert.equal(config.ownsTransport, false, "singleton stays uninitialized");
      const fresh = config.withTransportIfMissing();
      assert.notEqual(fresh, config, "installed SDK clones uninitialized inputs");
      assert.equal(fresh.ownsTransport, true);
      assert.equal(fresh.withTransportIfMissing(), fresh, "initialized inputs are borrowed");
      assert.equal(fresh.wakeRetry.enabled, false, "transport replacement cannot opt into replay");
      await fresh.closeTransport();
    }
  } finally {
    for (const config of configs) await config.closeTransport();
  }
});

test("OpenSandbox destroy treats already-gone sandboxes as success", () => {
  assert.equal(isOpenSandboxGoneError({ statusCode: 404, message: "gone" }), true);
  assert.equal(isOpenSandboxGoneError({ error: { code: "DOCKER::SANDBOX_NOT_FOUND" } }), true);
  assert.equal(isOpenSandboxGoneError({
    statusCode: 500,
    message: 'Conflict ("removal of container abc is already in progress")',
  }), true);
  assert.equal(isOpenSandboxGoneError(new Error("ready timeout")), false);
});

test("OpenSandbox command logs join line items with newlines", () => {
  assert.equal(joinCommandLogText([{ text: "/tmp/a.jsonl" }, { text: "/tmp/b.jsonl" }]), "/tmp/a.jsonl\n/tmp/b.jsonl");
  assert.equal(joinCommandLogText([{ text: "chunk-one\nchunk-two\n" }]), "chunk-one\nchunk-two\n");
});

test("OpenSandbox runAsync env wrapping always uses a shell so compound commands stay intact", () => {
  assert.equal(commandWithEnv("true"), "true");
  assert.match(commandWithEnv("if true; then exec bash -il; fi", { TERM: "xterm" }), /env TERM='xterm' sh -c /);
});

test("OpenSandbox SDK create forwards an explicit linux/arm64 platform", () => {
  const source = readFileSync(new URL("./opensandbox-sdk-client.ts", import.meta.url), "utf8");
  assert.match(source, /input\.platform \? \{ platform: input\.platform \}/);
});

test("OpenSandbox SDK create forwards extensions and does not force execd isolation", () => {
  const source = readFileSync(new URL("./opensandbox-sdk-client.ts", import.meta.url), "utf8");
  assert.match(source, /input\.extensions \? \{ extensions: input\.extensions \}/);
  assert.doesNotMatch(source, /"bootstrap\.execd\.isolation": "enable"/);
});

test("OpenSandbox execd run forwards uid/gid for privileged provision writes", () => {
  const source = readFileSync(new URL("./opensandbox-sdk-client.ts", import.meta.url), "utf8");
  assert.match(source, /options\?\.uid != null \? \{ uid: options\.uid, gid: options\.gid \?\? 0 \}/);
});

test("Pi and DSH stay on the same OpenSandbox RuntimeHost path", () => {
  for (const id of ["pi", "dsh"] as const) {
    assert.equal(AGENT_CLI_RUNTIME_ADAPTERS[id].capabilities.incrementalMessages, true);
    assert.equal(AGENT_CLI_RUNTIME_ADAPTERS[id].capabilities.platformControlApi, true);
    assert.equal(AGENT_CLI_RUNTIME_ADAPTERS[id].capabilities.interactiveTerminal, true);
  }
});

test("OpenSandbox upload errors classify transient proxy 500s and keep auth failures fail-closed", () => {
  assert.equal(
    isTransientOpenSandboxUploadError(Object.assign(new Error("Upload failed (status=500)"), {
      statusCode: 500,
      code: "UNEXPECTED_RESPONSE",
    })),
    true,
  );
  assert.equal(
    isTransientOpenSandboxUploadError(new Error("An internal error occurred in the proxy: Server disconnected without sending a response")),
    true,
  );
  assert.equal(
    isTransientOpenSandboxUploadError(Object.assign(new Error("forbidden"), { statusCode: 403 })),
    false,
  );
  assert.equal(
    isTransientOpenSandboxUploadError(Object.assign(new Error("SANDBOX_NOT_FOUND"), { statusCode: 404 })),
    false,
  );
});

test("writeFilesWithRetry retries transient upload 500 then succeeds", async () => {
  const calls: number[] = [];
  const delays: number[] = [];
  await writeFilesWithRetry(
    async () => {
      calls.push(1);
      if (calls.length < 3) {
        throw Object.assign(new Error("Upload failed (status=500)"), {
          statusCode: 500,
          code: "UNEXPECTED_RESPONSE",
        });
      }
    },
    [{ path: "/workspace/a.txt", data: "x" }],
    { baseDelayMs: 1, sleep: async (ms) => { delays.push(ms); } },
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [1, 2]);
});

test("writeFilesWithRetry invokes onTransientRetry between transient failure and success", async () => {
  const sequence: string[] = [];
  await writeFilesWithRetry(
    async () => {
      sequence.push("write");
      if (sequence.filter((s) => s === "write").length < 2) {
        throw Object.assign(new Error("Upload failed (status=500)"), {
          statusCode: 500,
          code: "UNEXPECTED_RESPONSE",
        });
      }
    },
    [{ path: "/workspace/a.txt", data: "x" }],
    {
      baseDelayMs: 1,
      sleep: async () => { sequence.push("sleep"); },
      onTransientRetry: async () => { sequence.push("recycle"); },
    },
  );
  assert.deepEqual(sequence, ["write", "recycle", "sleep", "write"]);
});

test("writeFilesWithRetry does not retry permanent failures", async () => {
  let calls = 0;
  await assert.rejects(
    () => writeFilesWithRetry(
      async () => {
        calls += 1;
        throw Object.assign(new Error("forbidden"), { statusCode: 403 });
      },
      [{ path: "/workspace/a.txt", data: "x" }],
      { attempts: 3, baseDelayMs: 1, sleep: async () => undefined },
    ),
    /forbidden/,
  );
  assert.equal(calls, 1);
});

test("OpenSandbox SDK client routes writeFile and stdin uploads through writeFilesWithRetry", () => {
  const source = readFileSync(new URL("./opensandbox-sdk-client.ts", import.meta.url), "utf8");
  assert.match(source, /writeFilesWithRetry/);
  assert.match(source, /isTransientOpenSandboxUploadError/);
  assert.equal((source.match(/writeFilesWithRetry\(/g) ?? []).length >= 3, true);
});

test("wrapSandbox recycles undici transport via closeTransport + fresh ConnectionConfig reconnect on transient upload (#609)", () => {
  const source = readFileSync(new URL("./opensandbox-sdk-client.ts", import.meta.url), "utf8");
  assert.match(source, /recycleSandboxTransport/);
  assert.match(source, /closeTransport\(\)/);
  assert.match(source, /Sandbox\.connect\(/);
  assert.match(source, /connectionConfig\(connection\)/);
  assert.match(source, /onTransientRetry:\s*onTransientUploadRetry/);
  // Must not only closeTransport and reuse the same ConnectionConfig.
  assert.match(source, /brand-new `ConnectionConfig`|fresh ConnectionConfig|connectionConfig\(connection\)/);
});

test("classifyOpenSandboxUploadFault distinguishes transient vs persistent_signal after retries", () => {
  const err = Object.assign(new Error("Upload failed (status=500)"), {
    statusCode: 500,
    code: "UNEXPECTED_RESPONSE",
  });
  assert.equal(classifyOpenSandboxUploadFault(err), "transient");
  assert.equal(classifyOpenSandboxUploadFault(err, { retriesExhausted: true }), "persistent_signal");
  assert.equal(classifyOpenSandboxUploadFault(new Error("forbidden")), "none");
  assert.equal(isOpenSandboxUploadFailureMessage("Upload failed (status=503) UNEXPECTED_RESPONSE"), true);
  assert.equal(isOpenSandboxUploadFailureMessage("model 401 unauthorized"), false);
});

test("OpenSandbox SDK upload recycle supplies a genuinely new uninitialized config", async (t) => {
  let base: ConnectionConfig | undefined;
  const previous = new ConnectionConfig({ domain: "127.0.0.1:1", wakeRetryEnabled: false }).withTransportIfMissing();
  const closed = t.mock.method(previous, "closeTransport", async () => {});
  let replacement: ConnectionConfig | undefined;
  t.mock.method(Sandbox, "create", async (options: { connectionConfig?: ConnectionConfig }) => {
    base = options.connectionConfig;
    return { id: "unit-sandbox", connectionConfig: previous, files: {
      writeFiles: async () => { throw Object.assign(new Error("Upload failed (status=500)"), { statusCode: 500 }); },
    } } as unknown as Sandbox;
  });
  t.mock.method(Sandbox, "connect", async (options: { connectionConfig?: ConnectionConfig }) => {
    replacement = options.connectionConfig;
    return { id: "unit-sandbox", files: { writeFiles: async () => {} } } as unknown as Sandbox;
  });
  try {
    const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
    const session = await client.create({
      image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
      env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
      timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
    });
    await session.writeFile("/workspace/unit", "unit");
    assert.equal(closed.mock.callCount(), 1);
    assert.ok(replacement instanceof ConnectionConfig);
    assert.notEqual(replacement, base);
    assert.notEqual(replacement, previous);
    assert.equal(replacement.ownsTransport, false);
    assert.equal(replacement.wakeRetry.enabled, false);
    assert.equal(replacement.disableMetrics, true);
    assert.equal(replacement.requestTimeoutSeconds, 180);
  } finally {
    closed.mock.restore();
    await previous.closeTransport();
  }
});

test("installed SDK managers close owned clones but not caller-initialized transports", async (t) => {
  const base = new ConnectionConfig({ domain: "127.0.0.1:1", wakeRetryEnabled: false, disableMetrics: true });
  const clone = base.withTransportIfMissing();
  const transportClone = t.mock.method(base, "withTransportIfMissing", () => clone);
  const owned = SandboxManager.create({ connectionConfig: base });
  assert.notEqual(clone, base);
  assert.equal(base.ownsTransport, false);
  const ownedClose = t.mock.method(clone, "closeTransport");
  await owned.close();
  assert.equal(ownedClose.mock.callCount(), 1);
  transportClone.mock.restore();
  const initialized = base.withTransportIfMissing();
  const borrowed = SandboxManager.create({ connectionConfig: initialized });
  const borrowedClose = t.mock.method(initialized, "closeTransport");
  try {
    assert.equal(initialized.withTransportIfMissing(), initialized);
    await borrowed.close();
    assert.equal(borrowedClose.mock.callCount(), 0);
  } finally {
    await initialized.closeTransport();
  }
});

test("OpenSandbox SDK create forwards bounded readyTimeoutSeconds instead of SDK 30s default", async (t) => {
  const { DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS, mapOpenSandboxCreateInput, resolveOpenSandboxReadyTimeoutSeconds } = await import("./opensandbox.js");
  assert.equal(DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS, 90);
  assert.equal(resolveOpenSandboxReadyTimeoutSeconds(undefined), 90);
  assert.equal(resolveOpenSandboxReadyTimeoutSeconds(300), 90);
  assert.equal(resolveOpenSandboxReadyTimeoutSeconds(45), 45);
  assert.equal(resolveOpenSandboxReadyTimeoutSeconds(5), 15);

  const mapped = mapOpenSandboxCreateInput({
    jobId: "j-ready",
    attemptId: "a-ready",
    image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
    network: "egress",
    limits: { cpu: 1, memoryMiB: 256, pidsLimit: 64 },
    provisionTimeoutSec: 60,
  });
  assert.equal(mapped.readyTimeoutSeconds, 60);

  const seenTimeouts: Array<number | undefined> = [];
  t.mock.method(Sandbox, "create", async (options: { readyTimeoutSeconds?: number }) => {
    seenTimeouts.push(options.readyTimeoutSeconds);
    throw new Error("stop before network");
  });
  const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
  await assert.rejects(client.create({
    image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
    env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
    timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
  }), /stop before network/);
  await assert.rejects(client.create({
    image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
    env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
    timeoutSeconds: null, readyTimeoutSeconds: 45, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
  }), /stop before network/);
  assert.deepEqual(seenTimeouts, [90, 45]);
});

test("normalizeOpenSandboxSdkError rewrites misleading redirect timeout while keeping unconfirmed semantics and cause (#1838)", async (t) => {
  const { describeProvisionFailure } = await import("./opensandbox.js");
  const rawCreateErr = Object.assign(new Error("Redirect chain timed out (overallTimeoutMs=180000)"), {
    name: "TimeoutError",
    code: "ETIMEDOUT",
    statusCode: 504,
  });
  const normalized = normalizeOpenSandboxSdkError(rawCreateErr, "create") as Error & {
    code?: string;
    statusCode?: number;
    cause?: unknown;
  };
  assert.notEqual(normalized, rawCreateErr);
  assert.equal(normalized.cause, rawCreateErr);
  assert.equal(normalized.name, "TimeoutError");
  assert.equal(normalized.code, "ETIMEDOUT");
  assert.equal(normalized.statusCode, 504);
  assert.match(normalized.message, /timed out/i);
  assert.match(normalized.message, /overallTimeoutMs=180000/);
  assert.match(normalized.message, /unconfirmed/i);
  assert.match(normalized.message, /pulling an uncached image/i);
  assert.match(normalized.message, /do not assume sandbox was not created or is safe to retry\/delete/i);
  assert.equal(describeProvisionFailure(normalized, "create", false, false).signals.timeout, true);

  // Never leak URLs or credentials embedded in upstream messages.
  const leakyErr = new Error("Redirect chain timed out (overallTimeoutMs=180000) https://user:secret@host.invalid/path");
  const sanitized = normalizeOpenSandboxSdkError(leakyErr, "list") as Error;
  assert.match(sanitized.message, /OpenSandbox list request timed out \(overallTimeoutMs=180000\)/);
  assert.doesNotMatch(sanitized.message, /secret|host\.invalid/);

  // Non-matching errors pass through untouched.
  const unrelated = new Error("SANDBOX_START_FAILED");
  assert.equal(normalizeOpenSandboxSdkError(unrelated, "create"), unrelated);

  // createSdkOpenSandboxClient.create surfaces the normalized error.
  t.mock.method(Sandbox, "create", async () => {
    throw new Error("Redirect chain timed out (overallTimeoutMs=180000)");
  });
  const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
  await assert.rejects(
    client.create({
      image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
      env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
      timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
    }),
    (err: unknown) => err instanceof Error
      && /OpenSandbox create request timed out \(overallTimeoutMs=180000\)/.test(err.message)
      && err.cause instanceof Error
      && err.cause.message === "Redirect chain timed out (overallTimeoutMs=180000)",
  );
});

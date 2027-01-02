import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ConnectionConfig, Sandbox, SandboxManager } from "@alibaba-group/opensandbox";
import { createSdkOpenSandboxClient, assertOpenSandboxSdkPin, commandTransportTimeoutMs, commandWithEnv, installedOpenSandboxSdkVersion, isOpenSandboxGoneError, classifyOpenSandboxUploadFault, isOpenSandboxUploadFailureMessage, isTransientOpenSandboxProxyError, isTransientOpenSandboxUploadError, joinCommandLogText, normalizeOpenSandboxSdkError, recycleSandboxTransport, runCommandWithRetry, writeFilesWithRetry, type RecycleSandboxTransportState } from "./opensandbox-sdk-client.js";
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

test("#2069 SDK 不借用本机引擎为远端或不匹配的后端出具回执", async t => {
  t.mock.method(Sandbox, "create", async () => ({ id: "unit-sandbox" }));
  for (const securityBackend of [undefined, "kubernetes"] as const) {
    const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "", securityBackend });
    const session = await client.create({
      image: `img@sha256:${"a".repeat(64)}`, env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
      timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
    });
    assert.ok(session.inspectSecurity);
    assert.equal(await session.inspectSecurity("docker"), undefined);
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

test("#1838 OpenSandbox SDK normalizes misleading Redirect chain timed out errors while preserving cause", async (t) => {
  const raw = new Error("Redirect chain timed out (overallTimeoutMs=180000)");
  const createErr = normalizeOpenSandboxSdkError(raw, "create") as Error;
  assert.ok(createErr instanceof Error);
  assert.match(createErr.message, /OpenSandbox create request timed out after 180s/);
  assert.match(createErr.message, /SDK overallTimeoutMs=180000; not an HTTP redirect/);
  assert.match(createErr.message, /synchronously pulling an uncached sandbox\/execd\/egress image/);
  assert.equal(createErr.cause, raw);

  const wrapped = new Error("fetch failed", { cause: raw });
  const listErr = normalizeOpenSandboxSdkError(wrapped, "list") as Error;
  assert.match(listErr.message, /OpenSandbox list request timed out after 180s/);
  assert.doesNotMatch(listErr.message, /synchronously pulling/);
  assert.equal(listErr.cause, wrapped);

  const unrelated = new Error("connection refused");
  assert.equal(normalizeOpenSandboxSdkError(unrelated, "create"), unrelated);

  t.mock.method(Sandbox, "create", async () => { throw raw; });
  const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
  await assert.rejects(client.create({
    image: `registry.invalid/unit@sha256:${"a".repeat(64)}`,
    env: {}, metadata: {}, resource: { cpu: "1", memory: "128Mi" },
    timeoutSeconds: null, networkPolicy: { defaultAction: "deny", egress: [] }, volumes: [],
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /OpenSandbox create request timed out after 180s/);
    assert.equal(error.cause, raw);
    return true;
  });

  t.mock.method(SandboxManager, "create", () => ({
    listSandboxInfos: async () => { throw raw; },
    killSandbox: async () => { throw raw; },
    close: async () => {},
  }) as unknown as SandboxManager);
  await assert.rejects(client.list(), /OpenSandbox list request timed out after 180s/);
  await assert.rejects(client.destroy!("sbx-1"), /OpenSandbox destroy request timed out after 180s/);
});

test("OpenSandbox proxy errors match BACKEND_RESPONSE_FAILED and BACKEND_CONNECTION_FAILED", () => {
  assert.equal(
    isTransientOpenSandboxProxyError(
      Object.assign(new Error("The backend sandbox host.docker.internal:40211/proxy/44772 dropped the connection"), {
        statusCode: 502,
        code: "BACKEND_RESPONSE_FAILED",
      }),
    ),
    true,
  );
  assert.equal(
    isTransientOpenSandboxProxyError(new Error("BACKEND_CONNECTION_FAILED: Could not connect to backend")),
    true,
  );
  assert.equal(
    isTransientOpenSandboxProxyError(Object.assign(new Error("bad request"), { statusCode: 400 })),
    false,
  );
});

test("runCommandWithRetry retries transient 502 with transport recycle, caps attempts, and skips permanent errors", async () => {
  const events: string[] = [];
  let calls = 0;
  const result = await runCommandWithRetry(
    async () => {
      calls += 1;
      events.push(`run:${calls}`);
      if (calls < 3) {
        throw Object.assign(new Error("BACKEND_RESPONSE_FAILED"), { statusCode: 502 });
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    {
      attempts: 3,
      baseDelayMs: 1,
      onTransientRetry: async () => { events.push("recycle"); },
      sleep: async (ms) => { events.push(`sleep:${ms}`); },
    },
  );
  assert.deepEqual(result, { exitCode: 0, stdout: "ok", stderr: "" });
  assert.deepEqual(events, ["run:1", "recycle", "sleep:1", "run:2", "recycle", "sleep:2", "run:3"]);

  let exhaustedCalls = 0;
  await assert.rejects(
    runCommandWithRetry(
      async () => {
        exhaustedCalls += 1;
        throw Object.assign(new Error("Server disconnected without sending a response"), { statusCode: 502 });
      },
      { attempts: 3, baseDelayMs: 1, sleep: async () => undefined },
    ),
    /Server disconnected without sending a response/,
  );
  assert.equal(exhaustedCalls, 3);

  let permanentCalls = 0;
  await assert.rejects(
    runCommandWithRetry(
      async () => {
        permanentCalls += 1;
        throw Object.assign(new Error("invalid command"), { statusCode: 400 });
      },
      { attempts: 3, baseDelayMs: 1, sleep: async () => undefined },
    ),
    /invalid command/,
  );
  assert.equal(permanentCalls, 1);
});

test("wrapSandbox.run retries transient 502 only when idempotent is true", async (t) => {
  let connectCalls = 0;
  let closeTransportCalls = 0;
  let runCalls = 0;
  const makeFakeSandbox = (shouldFail: () => boolean) => ({
    id: "sbx-retry",
    connectionConfig: {
      protocol: "http",
      closeTransport: async () => { closeTransportCalls += 1; },
    },
    commands: {
      run: async () => {
        runCalls += 1;
        if (shouldFail()) {
          throw Object.assign(new Error("Server disconnected without sending a response"), {
            statusCode: 502,
            code: "BACKEND_RESPONSE_FAILED",
          });
        }
        return { exitCode: 0, logs: { stdout: [{ text: "ok" }], stderr: [] } };
      },
    },
    files: { writeFiles: async () => {}, readBytes: async () => new Uint8Array() },
    getInfo: async () => ({ status: { state: "Running" } }),
    getEndpoint: async () => ({ endpoint: "127.0.0.1:44772", headers: {} }),
    kill: async () => {},
    close: async () => {},
  });

  t.mock.method(Sandbox, "connect", async () => {
    connectCalls += 1;
    // First connect is initial connect (fails once on run #1); second connect is recycled transport (succeeds on run #2).
    return makeFakeSandbox(() => runCalls === 1) as unknown as Sandbox;
  });

  const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
  const session = await client.connect("sbx-retry");
  assert.ok(session);
  const res = await session.run("true", { idempotent: true });
  assert.deepEqual(res, { exitCode: 0, stdout: "ok", stderr: "" });
  assert.equal(runCalls, 2);
  assert.equal(closeTransportCalls, 1);
  assert.equal(connectCalls, 2);

  // Non-idempotent (default) call must fail closed on single 502 without recycling or retrying.
  let nonIdempotentRuns = 0;
  let nonIdempotentCloses = 0;
  t.mock.method(Sandbox, "connect", async () => ({
    ...makeFakeSandbox(() => true),
    connectionConfig: {
      protocol: "http",
      closeTransport: async () => { nonIdempotentCloses += 1; },
    },
    commands: {
      run: async () => {
        nonIdempotentRuns += 1;
        throw Object.assign(new Error("Server disconnected without sending a response"), {
          statusCode: 502,
          code: "BACKEND_RESPONSE_FAILED",
        });
      },
    },
  }) as unknown as Sandbox);
  const session2 = await client.connect("sbx-retry");
  assert.ok(session2);
  await assert.rejects(session2.run("touch /tmp/side-effect"), /Server disconnected without sending a response/);
  assert.equal(nonIdempotentRuns, 1);
  assert.equal(nonIdempotentCloses, 0);
});

test("recycleSandboxTransport keeps previous transport intact on connect failure", async () => {
  let closeCalls = 0;
  const previous = {
    id: "sbx-keep",
    connectionConfig: {
      closeTransport: async () => { closeCalls += 1; },
    },
  } as unknown as Sandbox;
  const state: RecycleSandboxTransportState = { sandbox: previous };

  await assert.rejects(
    recycleSandboxTransport(
      state,
      { domain: "127.0.0.1:1", apiKey: "" },
      async () => { throw new Error("proxy temporarily unavailable"); },
    ),
    /proxy temporarily unavailable/,
  );

  assert.equal(state.sandbox, previous, "failed reconnect must keep the existing sandbox handle");
  assert.equal(closeCalls, 0, "must never close the previous transport when reconnect fails");
  assert.equal(state.recycling, undefined, "recycling latch must clear after rejection");
});

test("recycleSandboxTransport connects with skipHealthCheck, swaps before closing, and coalesces concurrent calls", async () => {
  const sequence: string[] = [];
  let connectCalls = 0;
  let releaseConnect!: () => void;
  const connectGate = new Promise<void>((resolve) => { releaseConnect = resolve; });
  const previous = {
    id: "sbx-swap",
    connectionConfig: {
      closeTransport: async () => {
        assert.equal(state.sandbox, next, "previous transport must only close after swap");
        sequence.push("close-previous");
      },
    },
  } as unknown as Sandbox;
  const next = { id: "sbx-swap", connectionConfig: { closeTransport: async () => {} } } as unknown as Sandbox;
  const state: RecycleSandboxTransportState = { sandbox: previous };

  const fakeConnect = async (opts: { sandboxId: string; skipHealthCheck?: boolean }) => {
    connectCalls += 1;
    assert.equal(opts.sandboxId, "sbx-swap");
    assert.equal(opts.skipHealthCheck, true);
    sequence.push("connect-start");
    await connectGate;
    sequence.push("connect-done");
    return next;
  };

  const p1 = recycleSandboxTransport(state, { domain: "127.0.0.1:1", apiKey: "" }, fakeConnect as unknown as typeof Sandbox.connect);
  const p2 = recycleSandboxTransport(state, { domain: "127.0.0.1:1", apiKey: "" }, fakeConnect as unknown as typeof Sandbox.connect);
  releaseConnect();
  await Promise.all([p1, p2]);

  assert.equal(connectCalls, 1, "concurrent callers must share one in-flight reconnect");
  assert.equal(state.sandbox, next);
  assert.equal(state.recycling, undefined);
  assert.deepEqual(sequence, ["connect-start", "connect-done", "close-previous"]);
});

test("wrapSandbox.run passes an AbortSignal when timeoutMs is set and recycles idempotent hung commands", async (t) => {
  assert.equal(commandTransportTimeoutMs(undefined), undefined);
  assert.equal(commandTransportTimeoutMs(0), undefined);
  assert.equal(commandTransportTimeoutMs(5_000), 10_000);
  assert.equal(commandTransportTimeoutMs(1_200), 7_000);

  let attempt = 0;
  let closeCalls = 0;
  let abortedSignals = 0;
  const observedSignals: Array<AbortSignal | undefined> = [];

  const makeSandbox = () => ({
    id: "sbx-sse-timeout",
    connectionConfig: {
      protocol: "http",
      closeTransport: async () => { closeCalls += 1; },
    },
    commands: {
      run: async (_cmd: string, _opts: unknown, _handlers: unknown, signal?: AbortSignal) => {
        attempt += 1;
        observedSignals.push(signal);
        if (attempt === 1) {
          assert.ok(signal instanceof AbortSignal, "timeoutMs must attach an AbortSignal to commands.run");
          return await new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              abortedSignals += 1;
              reject(signal.reason ?? new Error("aborted"));
            }, { once: true });
          });
        }
        return { exitCode: 0, logs: { stdout: [{ text: "recovered" }], stderr: [] } };
      },
    },
    files: { writeFiles: async () => {}, readBytes: async () => new Uint8Array() },
    getInfo: async () => ({ status: { state: "Running" } }),
    getEndpoint: async () => ({ endpoint: "127.0.0.1:44772", headers: {} }),
    kill: async () => {},
    close: async () => {},
  });

  t.mock.method(Sandbox, "connect", async () => makeSandbox() as unknown as Sandbox);
  const client = createSdkOpenSandboxClient({ domain: "127.0.0.1:1", apiKey: "" });
  const session = await client.connect("sbx-sse-timeout");
  assert.ok(session);

  // Use mock setTimeout for deterministic fast test: immediately fire timeout for the 6000ms transport deadline.
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 6_000) return realSetTimeout(fn, 5, ...args);
    return realSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout);

  const ok = await session.run("true", { timeoutMs: 1_000, idempotent: true });
  assert.deepEqual(ok, { exitCode: 0, stdout: "recovered", stderr: "" });
  assert.equal(attempt, 2);
  assert.equal(abortedSignals, 1);
  assert.equal(closeCalls, 1);
  assert.ok(observedSignals[0] instanceof AbortSignal);
  assert.ok(observedSignals[1] instanceof AbortSignal);

  // Non-idempotent command must fail closed on transport timeout without retrying or recycling.
  let nonIdemAttempts = 0;
  let nonIdemCloses = 0;
  t.mock.method(Sandbox, "connect", async () => ({
    ...makeSandbox(),
    connectionConfig: {
      protocol: "http",
      closeTransport: async () => { nonIdemCloses += 1; },
    },
    commands: {
      run: async (_cmd: string, _opts: unknown, _handlers: unknown, signal?: AbortSignal) => {
        nonIdemAttempts += 1;
        assert.ok(signal instanceof AbortSignal);
        return await new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    },
  }) as unknown as Sandbox);
  const session2 = await client.connect("sbx-sse-timeout");
  assert.ok(session2);
  await assert.rejects(session2.run("touch /tmp/once", { timeoutMs: 1_000 }), /OPENSANDBOX_COMMAND_TRANSPORT_TIMEOUT/);
  assert.equal(nonIdemAttempts, 1);
  assert.equal(nonIdemCloses, 0);
});
